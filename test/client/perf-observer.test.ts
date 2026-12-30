import assert from "node:assert/strict";
import test from "node:test";
import type { DiagnosticFields } from "../../src/contracts/telemetry.ts";
import { installBrowserPerfObserver } from "../../src/client/app/telemetry/perf-observer.ts";

interface FakeLongTaskEntry {
  startTime: number;
  duration: number;
  entryType?: string;
  name?: string;
}

interface FakePerfHarness {
  observeOptions: Array<Record<string, unknown>>;
  disconnected: () => boolean;
  setVisibility: (state: "visible" | "hidden") => void;
  setNow: (ms: number) => void;
  emitLongTasks: (entries: FakeLongTaskEntry[]) => void;
  restore: () => void;
}

function setupFakePerfEnvironment(): FakePerfHarness {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance");
  const prevObserver = Object.getOwnPropertyDescriptor(globalThis, "PerformanceObserver");

  let visibilityState: "visible" | "hidden" = "visible";
  let perfNow = 0;
  let observerCallback: ((list: { getEntries: () => FakeLongTaskEntry[] }) => void) | null = null;
  let isDisconnected = false;
  const observeOptions: Array<Record<string, unknown>> = [];

  const docTarget = new EventTarget();
  const fakeDocument = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
  };

  class FakePerformanceObserver {
    static supportedEntryTypes = ["longtask"];
    constructor(cb: (list: { getEntries: () => FakeLongTaskEntry[] }) => void) {
      observerCallback = cb;
    }
    observe(options: Record<string, unknown>) {
      observeOptions.push(options);
    }
    disconnect() {
      isDisconnected = true;
      observerCallback = null;
    }
  }

  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: fakeDocument });
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    writable: true,
    value: {
      now: () => perfNow,
      getEntriesByType: () => [],
    },
  });
  Object.defineProperty(globalThis, "PerformanceObserver", {
    configurable: true,
    writable: true,
    value: FakePerformanceObserver,
  });

  const restoreProp = (name: string, desc: PropertyDescriptor | undefined) => {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else delete (globalThis as Record<string, unknown>)[name];
  };

  return {
    observeOptions,
    disconnected: () => isDisconnected,
    setVisibility(state) {
      visibilityState = state;
      docTarget.dispatchEvent(new Event("visibilitychange"));
    },
    setNow(ms) {
      perfNow = ms;
    },
    emitLongTasks(entries) {
      assert.ok(observerCallback, "expected PerformanceObserver to be registered");
      observerCallback({ getEntries: () => entries });
    },
    restore() {
      restoreProp("window", prevWindow);
      restoreProp("document", prevDocument);
      restoreProp("performance", prevPerformance);
      restoreProp("PerformanceObserver", prevObserver);
    },
  };
}

test("perf-observer ignores cold-boot long tasks and does not replay buffered startup entries", () => {
  const env = setupFakePerfEnvironment();
  const reports: Array<{ message: string; fields: DiagnosticFields }> = [];
  const dispose = installBrowserPerfObserver({
    report: (error, fields) => reports.push({ message: error.message, fields }),
  });
  try {
    assert.equal(env.observeOptions.length, 1);
    assert.equal(env.observeOptions[0]?.type, "longtask");
    assert.notEqual(
      env.observeOptions[0]?.buffered,
      true,
      "observer must not replay buffered pre-bootstrap longtask entries",
    );

    // Reproduces the reported Linux aarch64 cold-boot sequence (99ms + 251ms => tbtMs 250)
    // and heavier cold-boot script evaluation within the startup grace period.
    env.setNow(450);
    env.emitLongTasks([
      { startTime: 220, duration: 99 },
      { startTime: 400, duration: 251 },
    ]);
    env.setNow(1_200);
    env.emitLongTasks([{ startTime: 900, duration: 620 }]);

    assert.equal(
      reports.length,
      0,
      `expected zero long_task warnings during initial startup grace window, got ${JSON.stringify(reports)}`,
    );
  } finally {
    dispose();
    assert.equal(env.disconnected(), true);
    env.restore();
  }
});

test("perf-observer ignores hidden-tab and wake-from-hidden long tasks", () => {
  const env = setupFakePerfEnvironment();
  const reports: Array<{ message: string; fields: DiagnosticFields }> = [];
  const dispose = installBrowserPerfObserver({
    report: (error, fields) => reports.push({ message: error.message, fields }),
  });
  try {
    // Task delivered while tab is hidden.
    env.setNow(10_000);
    env.setVisibility("hidden");
    env.emitLongTasks([{ startTime: 10_100, duration: 800 }]);
    assert.equal(reports.length, 0);

    // Task that started while hidden and was delivered right after resuming visibility.
    env.setNow(20_000);
    env.setVisibility("visible");
    env.setNow(20_050);
    env.emitLongTasks([{ startTime: 19_500, duration: 750 }]);
    assert.equal(
      reports.length,
      0,
      `expected hidden/resume long task to be ignored, got ${JSON.stringify(reports)}`,
    );

    // Genuine visible steady-state stall after resuming IS reported.
    env.setNow(25_000);
    env.emitLongTasks([{ startTime: 24_300, duration: 620 }]);
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.message, "Browser main-thread long task exceeded threshold");
    assert.equal(reports[0]?.fields.perfKind, "long_task");
    assert.equal(reports[0]?.fields.longTaskMs, 620);
    assert.equal(reports[0]?.fields.stage, "perf");
    assert.equal(reports[0]?.fields.level, "warning");
  } finally {
    dispose();
    env.restore();
  }
});

test("perf-observer requires severe steady-state stalls (>= 500ms) or sustained blocking bursts (>= 1000ms) and respects cooldown", () => {
  const env = setupFakePerfEnvironment();
  const reports: Array<{ message: string; fields: DiagnosticFields }> = [];
  const dispose = installBrowserPerfObserver({
    report: (error, fields) => reports.push({ message: error.message, fields }),
  });
  try {
    // A single 251ms steady-state task (e.g. GC or dynamic chunk eval on ARM64) should not warn.
    env.setNow(10_000);
    env.emitLongTasks([{ startTime: 9_700, duration: 251 }]);
    assert.equal(reports.length, 0);

    // Sustained burst of moderate stalls exceeding 1000ms blocking time in 5s warns via long_task_burst.
    env.emitLongTasks([
      { startTime: 10_200, duration: 350 },
      { startTime: 10_600, duration: 350 },
      { startTime: 11_000, duration: 350 },
    ]);
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.fields.perfKind, "long_task_burst");
    assert.equal(reports[0]?.fields.tbtMs, 1101);

    // Severe steady-state stall (>= 500ms) warns once and is cooldown-throttled on repeat.
    env.emitLongTasks([{ startTime: 12_000, duration: 540 }]);
    env.emitLongTasks([{ startTime: 12_700, duration: 700 }]);
    assert.equal(reports.length, 2);
    assert.equal(reports[1]?.fields.perfKind, "long_task");
    assert.equal(reports[1]?.fields.longTaskMs, 540);
  } finally {
    dispose();
    env.restore();
  }
});

test("perf-observer respects custom thresholds and startupGraceMs overrides", () => {
  const env = setupFakePerfEnvironment();
  const reports: Array<{ message: string; fields: DiagnosticFields }> = [];
  const dispose = installBrowserPerfObserver({
    report: (error, fields) => reports.push({ message: error.message, fields }),
    startupGraceMs: 1_000,
    longTaskWarnMs: 300,
  });
  try {
    env.emitLongTasks([{ startTime: 800, duration: 400 }]);
    assert.equal(reports.length, 0);

    env.emitLongTasks([{ startTime: 1_200, duration: 310 }]);
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.fields.perfKind, "long_task");
    assert.equal(reports[0]?.fields.longTaskMs, 310);
  } finally {
    dispose();
    env.restore();
  }
});
