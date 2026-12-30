import type { DiagnosticFields } from "#contracts/telemetry.ts";

export interface BrowserPerfObserverOptions {
  report: (error: Error, context: DiagnosticFields) => void;
  longTaskWarnMs?: number;
  tbtWindowMs?: number;
  tbtWarnMs?: number;
  /** Ignore cold-boot long tasks before this navigation timestamp (covered by slow_boot). */
  startupGraceMs?: number;
  bootWarnMs?: number;
  storageKeyWarnCount?: number;
  warningCooldownMs?: number;
}

interface RecordedLongTask {
  startTime: number;
  endTime: number;
  duration: number;
}

const SUSPEND_WALL_DRIFT_MS = 2_000;

/**
 * Lightweight browser performance observer.
 * Captures high-signal UI stalls (Long Tasks / burst TBT), slow cold boots, and localStorage bloat,
 * emitting cooldown-throttled privacy-scrubbed `stage: "perf"` warnings via the existing telemetry reporter.
 * Produces zero outbound network traffic when diagnostics are disabled.
 */
export function installBrowserPerfObserver(options: BrowserPerfObserverOptions): () => void {
  if (typeof window === "undefined" || typeof performance === "undefined") {
    return () => {};
  }

  const longTaskWarnMs = options.longTaskWarnMs ?? 350;
  const tbtWindowMs = options.tbtWindowMs ?? 5_000;
  const tbtWarnMs = options.tbtWarnMs ?? 600;
  const startupGraceMs = options.startupGraceMs ?? 5_000;
  const bootWarnMs = options.bootWarnMs ?? 3_000;
  const storageKeyWarnCount = options.storageKeyWarnCount ?? 300;
  const warningCooldownMs = options.warningCooldownMs ?? 10 * 60 * 1000;

  const isDocumentVisible = () => typeof document === "undefined" || document.visibilityState === "visible";

  const lastReported = new Map<string, number>();
  const emit = (perfKind: string, message: string, fields: DiagnosticFields) => {
    const now = Date.now();
    const prev = lastReported.get(perfKind) ?? 0;
    if (now - prev < warningCooldownMs) return;
    lastReported.set(perfKind, now);
    options.report(new Error(message), {
      ...fields,
      stage: "perf",
      level: "warning",
      perfKind,
    });
  };

  let observer: PerformanceObserver | null = null;
  const recentLongTasks: RecordedLongTask[] = [];
  let visibleSincePerfMs = isDocumentVisible() ? 0 : Number.POSITIVE_INFINITY;
  let lastWallMs = Date.now();
  let lastPerfMs = performance.now();

  const markHidden = () => {
    recentLongTasks.length = 0;
    visibleSincePerfMs = Number.POSITIVE_INFINITY;
  };
  const markVisible = () => {
    recentLongTasks.length = 0;
    lastWallMs = Date.now();
    lastPerfMs = performance.now();
    visibleSincePerfMs = lastPerfMs;
  };
  const onVisibilityChange = () => {
    if (isDocumentVisible()) markVisible();
    else markHidden();
  };

  const hasDocumentEvents = typeof document !== "undefined" && typeof document.addEventListener === "function";
  const hasWindowEvents = typeof window.addEventListener === "function";
  if (hasDocumentEvents) {
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("freeze", markHidden);
    document.addEventListener("resume", markVisible);
  }
  if (hasWindowEvents) {
    window.addEventListener("pagehide", markHidden);
    window.addEventListener("pageshow", markVisible);
  }

  if (typeof PerformanceObserver !== "undefined") {
    const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
      ? PerformanceObserver.supportedEntryTypes
      : [];
    if (supported.includes("longtask")) {
      try {
        observer = new PerformanceObserver((list) => {
          const nowWall = Date.now();
          const nowPerf = performance.now();
          const wallDelta = nowWall - lastWallMs;
          const perfDelta = nowPerf - lastPerfMs;
          lastWallMs = nowWall;
          lastPerfMs = nowPerf;

          if (!isDocumentVisible()) {
            recentLongTasks.length = 0;
            return;
          }
          if (wallDelta - perfDelta > SUSPEND_WALL_DRIFT_MS) {
            // System sleep / process suspension while the tab stayed visible; ignore wake-up flush.
            recentLongTasks.length = 0;
            visibleSincePerfMs = nowPerf;
            return;
          }

          const validEntries: RecordedLongTask[] = [];
          let maxEntryEnd = nowPerf;
          for (const entry of list.getEntries()) {
            const duration = entry.duration;
            const startTime = entry.startTime;
            if (!Number.isFinite(duration) || duration <= 50 || !Number.isFinite(startTime) || startTime < 0) continue;
            if (startTime < startupGraceMs || startTime < visibleSincePerfMs) continue;
            const endTime = startTime + duration;
            if (endTime > maxEntryEnd) maxEntryEnd = endTime;
            validEntries.push({ startTime, endTime, duration });
          }
          if (validEntries.length === 0) return;

          const windowEnd = maxEntryEnd;
          const windowStart = windowEnd - tbtWindowMs;
          let maxTaskMs = 0;
          for (const item of validEntries) {
            if (item.endTime <= windowStart) continue;
            if (item.duration > maxTaskMs) maxTaskMs = item.duration;
            recentLongTasks.push(item);
          }

          let writeIdx = 0;
          for (let i = 0; i < recentLongTasks.length; i++) {
            const item = recentLongTasks[i]!;
            if (item.endTime > windowStart) {
              recentLongTasks[writeIdx++] = item;
            }
          }
          recentLongTasks.length = writeIdx;
          if (recentLongTasks.length === 0) return;

          let totalTbtMs = 0;
          let burstTbtMs = 0;
          let burstCount = 0;
          for (const item of recentLongTasks) {
            const blockStart = Math.max(item.startTime + 50, windowStart);
            const blockEnd = Math.min(item.endTime, windowEnd);
            if (blockEnd <= blockStart) continue;
            const blockingMs = blockEnd - blockStart;
            totalTbtMs += blockingMs;
            if (item.duration < longTaskWarnMs) {
              burstTbtMs += blockingMs;
              burstCount++;
            }
          }
          const clampedTotalTbtMs = Math.min(tbtWindowMs, totalTbtMs);
          const clampedBurstTbtMs = Math.min(tbtWindowMs, burstTbtMs);

          if (maxTaskMs >= longTaskWarnMs) {
            emit("long_task", "Browser main-thread long task exceeded threshold", {
              longTaskMs: Math.round(maxTaskMs),
              tbtMs: Math.round(clampedTotalTbtMs),
            });
          } else if (burstCount >= 2 && clampedBurstTbtMs >= tbtWarnMs) {
            emit("long_task_burst", "Browser main-thread blocking burst exceeded threshold", {
              tbtMs: Math.round(clampedBurstTbtMs),
              repeats: burstCount,
            });
          }
        });
        observer.observe({ type: "longtask" });
      } catch {
        observer = null;
      }
    }
  }

  const checkStorage = () => {
    try {
      if (typeof localStorage === "undefined") return;
      const count = localStorage.length;
      if (count >= storageKeyWarnCount) {
        emit("storage_bloat", "Browser localStorage key count exceeded threshold", {
          storageKeys: count,
        });
      }
    } catch {
      /* ignore restricted storage */
    }
  };

  const bootTimer = globalThis.setTimeout(() => {
    try {
      const nav = performance.getEntriesByType?.("navigation")?.[0] as PerformanceNavigationTiming | undefined;
      const bootMs = nav ? Math.round(nav.domInteractive || nav.loadEventEnd || 0) : 0;
      if (bootMs >= bootWarnMs) {
        emit("slow_boot", "Workbench initial boot duration exceeded threshold", { bootMs });
      }
    } catch {
      /* ignore */
    }
    checkStorage();
  }, 2_000);
  if (typeof bootTimer === "object" && bootTimer !== null && "unref" in bootTimer && typeof bootTimer.unref === "function") {
    bootTimer.unref();
  }

  const storageTimer = globalThis.setInterval(checkStorage, 5 * 60 * 1000);
  if (typeof storageTimer === "object" && storageTimer !== null && "unref" in storageTimer && typeof storageTimer.unref === "function") {
    storageTimer.unref();
  }

  return () => {
    globalThis.clearTimeout(bootTimer);
    globalThis.clearInterval(storageTimer);
    if (hasDocumentEvents) {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("freeze", markHidden);
      document.removeEventListener("resume", markVisible);
    }
    if (hasWindowEvents) {
      window.removeEventListener("pagehide", markHidden);
      window.removeEventListener("pageshow", markVisible);
    }
    try {
      observer?.disconnect();
    } catch {
      /* ignore */
    }
  };
}
