import type { DiagnosticFields } from "#contracts/telemetry.ts";

export interface BrowserPerfObserverOptions {
  report: (error: Error, context: DiagnosticFields) => void;
  longTaskWarnMs?: number;
  tbtWindowMs?: number;
  tbtWarnMs?: number;
  bootWarnMs?: number;
  storageKeyWarnCount?: number;
  warningCooldownMs?: number;
}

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

  const longTaskWarnMs = options.longTaskWarnMs ?? 250;
  const tbtWindowMs = options.tbtWindowMs ?? 5_000;
  const tbtWarnMs = options.tbtWarnMs ?? 600;
  const bootWarnMs = options.bootWarnMs ?? 3_000;
  const storageKeyWarnCount = options.storageKeyWarnCount ?? 300;
  const warningCooldownMs = options.warningCooldownMs ?? 10 * 60 * 1000;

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
  const recentLongTasks: Array<{ at: number; blockingMs: number }> = [];
  if (typeof PerformanceObserver !== "undefined") {
    const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
      ? PerformanceObserver.supportedEntryTypes
      : [];
    if (supported.includes("longtask")) {
      try {
        observer = new PerformanceObserver((list) => {
          const now = Date.now();
          let maxTaskMs = 0;
          for (const entry of list.getEntries()) {
            const duration = entry.duration;
            if (!Number.isFinite(duration) || duration <= 50) continue;
            if (duration > maxTaskMs) maxTaskMs = duration;
            recentLongTasks.push({ at: now, blockingMs: duration - 50 });
          }
          const cutoff = now - tbtWindowMs;
          while (recentLongTasks.length > 0 && recentLongTasks[0]!.at < cutoff) {
            recentLongTasks.shift();
          }
          let tbtMs = 0;
          for (const item of recentLongTasks) tbtMs += item.blockingMs;

          if (maxTaskMs >= longTaskWarnMs) {
            emit("long_task", "Browser main-thread long task exceeded threshold", {
              longTaskMs: Math.round(maxTaskMs),
              tbtMs: Math.round(tbtMs),
            });
          } else if (tbtMs >= tbtWarnMs) {
            emit("long_task_burst", "Browser main-thread blocking burst exceeded threshold", {
              tbtMs: Math.round(tbtMs),
              repeats: recentLongTasks.length,
            });
          }
        });
        observer.observe({ type: "longtask", buffered: true });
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
    try {
      observer?.disconnect();
    } catch {
      /* ignore */
    }
  };
}
