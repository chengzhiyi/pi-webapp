import assert from "node:assert/strict";
import test from "node:test";
import type { DiagnosticFields } from "../../src/contracts/telemetry.ts";
import { installBrowserPerfObserver } from "../../src/client/app/telemetry/perf-observer.ts";

interface SyntheticLongTask {
  startTime: number;
  duration: number;
}

interface PerfObserverHarness {
  observeOptions: Array<{ type: string; buffered?: boolean }>;
  reports: Array<{ message: string; context: DiagnosticFields }>;
  setVisibility: (state: "visible" | "hidden") => void;
  advance: (ms: number) => void;
  advanceWallOnly: (ms: number) => void;
  emitLongTasks: (entries: SyntheticLongTask[]) => void;
  dispatchWindowEvent: (type: string) => void;
  dispatchDocumentEvent: (type: string) => void;
  dispose: () => void;
}

function createPerfObserverHarness(options: {
  initialVisibility?: "visible" | "hidden";
  initialPerfMs?: number;
  initialWallMs?: number;
  longTaskWarnMs?: number;
  tbtWindowMs?: number;
  tbtWarnMs?: number;
  startupGraceMs?: number;
  warningCooldownMs?: number;
} = {}): PerfObserverHarness {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const originalPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance");
  const originalPerformanceObserver = Object.getOwnPropertyDescriptor(globalThis, "PerformanceObserver");
  const originalDateNow = Date.now;

  const windowTarget = new EventTarget();
  const documentTarget = new EventTarget();
  let visibilityState: "visible" | "hidden" = options.initialVisibility ?? "visible";
  Object.defineProperty(documentTarget, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });

  let perfNowMs = options.initialPerfMs ?? 10_000;
  let wallNowMs = options.initialWallMs ?? 1_700_000_010_000;

  let observerCallback: ((list: { getEntries: () => SyntheticLongTask[] }) => void) | null = null;
  const observeOptions: Array<{ type: string; buffered?: boolean }> = [];
  class FakePerformanceObserver {
    static supportedEntryTypes = ["longtask"];
    private readonly cb: (list: { getEntries: () => SyntheticLongTask[] }) => void;
    constructor(cb: (list: { getEntries: () => SyntheticLongTask[] }) => void) {
      this.cb = cb;
    }
    observe(opts: { type: string; buffered?: boolean }): void {
      observeOptions.push(opts);
      observerCallback = this.cb;
    }
    disconnect(): void {
      if (observerCallback === this.cb) observerCallback = null;
    }
  }

  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: windowTarget });
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: documentTarget });
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    writable: true,
    value: {
      now: () => perfNowMs,
      getEntriesByType: () => [],
    },
  });
  Object.defineProperty(globalThis, "PerformanceObserver", {
    configurable: true,
    writable: true,
    value: FakePerformanceObserver,
  });
  Date.now = () => wallNowMs;

  const reports: Array<{ message: string; context: DiagnosticFields }> = [];
  const cleanup = installBrowserPerfObserver({
    report: (error, context) => {
      reports.push({ message: error.message, context });
    },
    ...(options.longTaskWarnMs !== undefined ? { longTaskWarnMs: options.longTaskWarnMs } : {}),
    ...(options.tbtWindowMs !== undefined ? { tbtWindowMs: options.tbtWindowMs } : {}),
    ...(options.tbtWarnMs !== undefined ? { tbtWarnMs: options.tbtWarnMs } : {}),
    ...(options.startupGraceMs !== undefined ? { startupGraceMs: options.startupGraceMs } : {}),
    ...(options.warningCooldownMs !== undefined ? { warningCooldownMs: options.warningCooldownMs } : {}),
  });

  const restoreProp = (key: string, desc: PropertyDescriptor | undefined) => {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  };

  return {
    observeOptions,
    reports,
    setVisibility(state) {
      visibilityState = state;
      documentTarget.dispatchEvent(new Event("visibilitychange"));
    },
    advance(ms) {
      perfNowMs += ms;
      wallNowMs += ms;
    },
    advanceWallOnly(ms) {
      wallNowMs += ms;
    },
    emitLongTasks(entries) {
      assert.ok(observerCallback, "expected longtask PerformanceObserver to be registered");
      observerCallback({ getEntries: () => entries });
    },
    dispatchWindowEvent(type) {
      windowTarget.dispatchEvent(new Event(type));
    },
    dispatchDocumentEvent(type) {
      documentTarget.dispatchEvent(new Event(type));
    },
    dispose() {
      cleanup();
      Date.now = originalDateNow;
      restoreProp("window", originalWindow);
      restoreProp("document", originalDocument);
      restoreProp("performance", originalPerformance);
      restoreProp("PerformanceObserver", originalPerformanceObserver);
    },
  };
}

test("perf-observer does not replay buffered startup entries and ignores cold-boot long tasks within startupGraceMs", () => {
  const harness = createPerfObserverHarness({ initialPerfMs: 450, initialWallMs: 1_700_000_000_450 });
  try {
    assert.equal(harness.observeOptions.length, 1);
    assert.equal(harness.observeOptions[0]?.type, "longtask");
    assert.notEqual(
      harness.observeOptions[0]?.buffered,
      true,
      "observer must not replay buffered pre-bootstrap longtask entries",
    );

    // Reproduces the Linux aarch64 cold-boot sequence (99ms + 251ms) and heavier startup chunk eval.
    harness.emitLongTasks([
      { startTime: 220, duration: 99 },
      { startTime: 400, duration: 251 },
    ]);
    harness.advance(750);
    harness.emitLongTasks([{ startTime: 900, duration: 620 }]);
    assert.equal(
      harness.reports.length,
      0,
      `expected zero long_task warnings during initial startup grace window, got ${JSON.stringify(harness.reports)}`,
    );
  } finally {
    harness.dispose();
  }
});

test("buffered or queued historical longtask entries outside the sliding window do not inflate tbtMs into a false long_task_burst", () => {
  const harness = createPerfObserverHarness({ initialPerfMs: 900_000, initialWallMs: 1_700_000_900_000 });
  try {
    // 150 historical sub-threshold tasks spaced 6s apart (over 15 minutes), delivered together in one batch.
    // Naive summing with Date.now() produces tbtMs = 21_000ms (> 4x the 5s window).
    const historical: SyntheticLongTask[] = Array.from({ length: 150 }, (_, index) => ({
      startTime: index * 6_000,
      duration: 190,
    }));
    harness.emitLongTasks(historical);
    assert.equal(
      harness.reports.length,
      0,
      `expected zero warnings for stale historical entries outside the 5s window, got ${JSON.stringify(harness.reports)}`,
    );
  } finally {
    harness.dispose();
  }
});

test("a single long_task spike does not leak into a subsequent small task to emit a spurious long_task_burst", () => {
  const harness = createPerfObserverHarness({ initialPerfMs: 26_850, initialWallMs: 1_700_000_026_850 });
  try {
    // Single 20.8s steady-state blocking task reports long_task with windowed tbtMs bounded to tbtWindowMs (5000ms).
    harness.emitLongTasks([{ startTime: 6_000, duration: 20_800 }]);
    assert.equal(harness.reports.length, 1);
    assert.equal(harness.reports[0]?.context.perfKind, "long_task");
    assert.equal(harness.reports[0]?.context.longTaskMs, 20_800);
    assert.ok(
      typeof harness.reports[0]?.context.tbtMs === "number" && harness.reports[0].context.tbtMs <= 5_000,
      `expected windowed tbtMs <= 5000, got ${String(harness.reports[0]?.context.tbtMs)}`,
    );

    // One small 186ms follow-up task 100ms later must NOT trigger long_task_burst with the prior 20.8s spike.
    harness.advance(100);
    harness.emitLongTasks([{ startTime: 26_750, duration: 186 }]);
    assert.equal(
      harness.reports.filter((item) => item.context.perfKind === "long_task_burst").length,
      0,
      `expected no spurious long_task_burst after single long_task, got ${JSON.stringify(harness.reports)}`,
    );
  } finally {
    harness.dispose();
  }
});

test("long tasks while hidden or queued across a hidden-to-visible transition are ignored", () => {
  const harness = createPerfObserverHarness({ initialPerfMs: 10_000, initialWallMs: 1_700_000_010_000 });
  try {
    harness.setVisibility("hidden");
    harness.advance(2_000);
    harness.emitLongTasks(
      Array.from({ length: 10 }, (_, index) => ({ startTime: 10_100 + index * 180, duration: 180 })),
    );
    assert.equal(harness.reports.length, 0);

    // Returning to visible at perfNow=50_000 and flushing tasks that started while hidden must not report.
    harness.advance(38_000);
    harness.setVisibility("visible");
    harness.advance(100);
    harness.emitLongTasks(
      Array.from({ length: 10 }, (_, index) => ({ startTime: 48_000 + index * 180, duration: 180 })),
    );
    assert.equal(harness.reports.length, 0);
  } finally {
    harness.dispose();
  }
});

test("OS suspend wall-clock jump while tab stays visible suppresses wake-up longtask bursts", () => {
  const harness = createPerfObserverHarness({ initialPerfMs: 10_000, initialWallMs: 1_700_000_010_000 });
  try {
    // Simulate a 22.4s system suspend where wall clock jumps while monotonic performance.now pauses.
    harness.advanceWallOnly(22_400);
    harness.advance(50);
    harness.emitLongTasks(
      Array.from({ length: 6 }, (_, index) => ({ startTime: 9_000 + index * 150, duration: 200 })),
    );
    assert.equal(
      harness.reports.length,
      0,
      `expected suspend wake-up batch to be ignored, got ${JSON.stringify(harness.reports)}`,
    );
  } finally {
    harness.dispose();
  }
});

test("genuine visible main-thread blocking burst and single long task still report accurately while filtering 251ms jitter", () => {
  const harness = createPerfObserverHarness({ initialPerfMs: 10_000, initialWallMs: 1_700_000_010_000 });
  try {
    // A single 251ms steady-state task (e.g. ARM64 GC or dynamic chunk eval) should not warn.
    harness.emitLongTasks([{ startTime: 9_700, duration: 251 }]);
    assert.equal(harness.reports.length, 0);

    // Move past the 5s window before exercising a clean blocking burst.
    harness.advance(6_000);

    // 4 genuine sub-threshold 200ms tasks (150ms blocking each = 600ms >= 600ms) inside a 2s window while visible.
    for (let i = 0; i < 4; i++) {
      const startTime = 16_000 + i * 400;
      harness.advance(400);
      harness.emitLongTasks([{ startTime, duration: 200 }]);
    }
    assert.equal(harness.reports.length, 1);
    assert.equal(harness.reports[0]?.context.perfKind, "long_task_burst");
    assert.equal(harness.reports[0]?.context.tbtMs, 600);

    // Genuine single 400ms long task still reports long_task and respects cooldown on repeat.
    harness.advance(500);
    harness.emitLongTasks([{ startTime: 18_100, duration: 400 }]);
    harness.advance(600);
    harness.emitLongTasks([{ startTime: 18_600, duration: 700 }]);
    assert.equal(harness.reports.length, 2);
    assert.equal(harness.reports[1]?.context.perfKind, "long_task");
    assert.equal(harness.reports[1]?.context.longTaskMs, 400);
    assert.ok(
      typeof harness.reports[1]?.context.tbtMs === "number"
        && harness.reports[1].context.tbtMs >= 350
        && harness.reports[1].context.tbtMs <= 5_000,
    );
  } finally {
    harness.dispose();
  }
});

test("perf-observer respects custom startupGraceMs and longTaskWarnMs overrides", () => {
  const harness = createPerfObserverHarness({
    initialPerfMs: 1_500,
    initialWallMs: 1_700_000_001_500,
    startupGraceMs: 1_000,
    longTaskWarnMs: 300,
  });
  try {
    harness.emitLongTasks([{ startTime: 800, duration: 400 }]);
    assert.equal(harness.reports.length, 0);

    harness.emitLongTasks([{ startTime: 1_200, duration: 310 }]);
    assert.equal(harness.reports.length, 1);
    assert.equal(harness.reports[0]?.context.perfKind, "long_task");
    assert.equal(harness.reports[0]?.context.longTaskMs, 310);
  } finally {
    harness.dispose();
  }
});
