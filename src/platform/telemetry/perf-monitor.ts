import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import type { DiagnosticFields } from "#contracts/telemetry.ts";

export interface RoutePerfStats {
  route: string;
  count: number;
  slowCount: number;
  avgMs: number;
  p95Ms: number;
  maxMs: number;
  totalBytes: number;
}

export interface PerfWarningEntry {
  at: string;
  perfKind: string;
  message: string;
  fields: DiagnosticFields;
}

export interface RuntimePerfSnapshot {
  schemaVersion: 1;
  uptimeSec: number;
  capturedAt: string;
  eventLoop: {
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
  };
  memory: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
    monotonicGrowthStreak: number;
  };
  http: {
    totalRequests: number;
    slowRequests: number;
    slowThresholdMs: number;
    topSlowRoutes: RoutePerfStats[];
  };
  streams: {
    activeSubscribers: number;
    totalEvents: number;
    totalBytes: number;
    maxPayloadBytes: number;
    largeBroadcasts: number;
    byType: Record<string, number>;
  };
  warnings: PerfWarningEntry[];
}

export interface ServerPerfMonitorOptions {
  /** Threshold above which a non-streaming /api/* request is counted as slow. */
  slowRouteMs?: number;
  /** Threshold above which a slow route emits a perf warning diagnostic. */
  warnRouteMs?: number;
  /** Threshold above which a single SSE broadcast is flagged as large. */
  largeBroadcastBytes?: number;
  /** Threshold above which event loop p99 delay triggers a warning. */
  eventLoopLagWarnMs?: number;
  /** Heap threshold (MB) combined with consecutive growth streak to warn about potential leaks. */
  heapWarnMb?: number;
  /** Minimum cooldown between identical (perfKind, key) telemetry warnings. */
  warningCooldownMs?: number;
  /** Disable background timers (useful in deterministic unit tests). */
  enableTimers?: boolean;
  onWarning?: (error: Error, fields: DiagnosticFields) => void;
}

interface RouteBucket {
  count: number;
  slowCount: number;
  totalMs: number;
  maxMs: number;
  totalBytes: number;
  recentMs: number[];
}

const MAX_ROUTE_BUCKETS = 128;
const RECENT_SAMPLES_PER_ROUTE = 24;
const MAX_WARNING_HISTORY = 20;
const LONG_LIVED_ROUTES = new Set([
  "/api/events",
  "/api/terminal/stream",
  "/api/hosted-plugins/views",
  "/api/provider/login",
]);

/**
 * Routes whose latency is inherently governed by external network I/O
 * (npm registry, Pi Hub, remote peers, LLM providers), agent prompt
 * preflight (extension hooks, pre-run compaction, OAuth refresh, image
 * worker resizing, Git worktree leases), package-manager subprocesses,
 * large binary uploads/blob transfers, or blocking OS dialogs.
 * Their timing stays observable in /api/runtime/perf snapshots without
 * triggering local-API slow_route warnings.
 */
const EXTERNAL_LATENCY_ROUTES = new Set([
  "/api/update",
  "/api/update/cancel",
  "/api/directory/pick",
  "/api/message",
  "/api/side-chat/send",
  "/api/resume",
  "/api/prompt-queue",
  "/api/attachment",
  "/api/compact",
  "/api/session/tree/navigate",
  "/api/hosted-plugins/discover",
  "/api/hosted-plugins/manage",
  "/api/hosted-plugins/action",
  "/api/plugin-action",
]);

const EXTERNAL_LATENCY_METHOD_ROUTES = new Set([
  "POST /api/config",
]);

const EXTERNAL_LATENCY_ROUTE_PREFIXES = [
  "/api/peers/",
  "/api/workflow-jobs/",
  "/api/hub/",
  "/api/workspace-assets/blobs/",
] as const;

function isExternalLatencyRoute(method: string, route: string): boolean {
  const pathname = route.split("?", 1)[0] ?? route;
  return EXTERNAL_LATENCY_ROUTES.has(pathname)
    || EXTERNAL_LATENCY_METHOD_ROUTES.has(`${method.toUpperCase()} ${pathname}`)
    || EXTERNAL_LATENCY_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function bytesToMb(bytes: number): number {
  return round1(bytes / (1024 * 1024));
}

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns < 0) return 0;
  return round1(ns / 1_000_000);
}

function computeP95(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95));
  return round1(sorted[idx]!);
}

/**
 * Lightweight zero-dependency Node runtime performance monitor.
 * Tracks Event Loop Delay, slow /api/* routes, SSE broadcast size, and memory trends,
 * surfacing live metrics via GET /api/runtime/perf and emitting cooldown-throttled
 * privacy-scrubbed `stage: "perf"` warnings into the existing telemetry pipeline.
 */
export class ServerPerfMonitor {
  private readonly startedAt = Date.now();
  private readonly slowRouteMs: number;
  private readonly warnRouteMs: number;
  private readonly largeBroadcastBytes: number;
  private readonly eventLoopLagWarnMs: number;
  private readonly heapWarnMb: number;
  private readonly warningCooldownMs: number;
  private readonly onWarning?: (error: Error, fields: DiagnosticFields) => void;

  private readonly eld: IntervalHistogram | null;
  private readonly routes = new Map<string, RouteBucket>();
  private readonly warningCooldowns = new Map<string, number>();
  private readonly warnings: PerfWarningEntry[] = [];

  private totalRequests = 0;
  private slowRequests = 0;

  private totalEvents = 0;
  private totalBroadcastBytes = 0;
  private maxPayloadBytes = 0;
  private largeBroadcasts = 0;
  private readonly byType = new Map<string, number>();

  private lastHeapUsedMb = 0;
  private monotonicGrowthStreak = 0;
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: ServerPerfMonitorOptions = {}) {
    this.slowRouteMs = options.slowRouteMs ?? 500;
    this.warnRouteMs = options.warnRouteMs ?? 1_500;
    this.largeBroadcastBytes = options.largeBroadcastBytes ?? 1_048_576;
    this.eventLoopLagWarnMs = options.eventLoopLagWarnMs ?? 150;
    this.heapWarnMb = options.heapWarnMb ?? 512;
    this.warningCooldownMs = options.warningCooldownMs ?? 10 * 60 * 1000;
    this.onWarning = options.onWarning;

    let histogram: IntervalHistogram | null = null;
    try {
      histogram = monitorEventLoopDelay({ resolution: 20 });
      histogram.enable();
    } catch {
      histogram = null;
    }
    this.eld = histogram;
    this.lastHeapUsedMb = bytesToMb(process.memoryUsage().heapUsed);

    if (options.enableTimers !== false) {
      this.sampleTimer = setInterval(() => this.samplePeriodic(), 60_000);
      this.sampleTimer.unref();
    }
  }

  private emitWarning(perfKind: string, dedupeKey: string, message: string, fields: DiagnosticFields): void {
    const now = Date.now();
    const fullKey = `${perfKind}:${dedupeKey}`;
    const last = this.warningCooldowns.get(fullKey) ?? 0;
    if (now - last < this.warningCooldownMs) return;
    if (this.warningCooldowns.size >= 128) {
      const oldest = this.warningCooldowns.keys().next().value;
      if (oldest !== undefined) this.warningCooldowns.delete(oldest);
    }
    this.warningCooldowns.set(fullKey, now);

    const payloadFields: DiagnosticFields = {
      ...fields,
      stage: "perf",
      level: "warning",
      perfKind,
    };
    this.warnings.push({
      at: new Date(now).toISOString(),
      perfKind,
      message,
      fields: payloadFields,
    });
    if (this.warnings.length > MAX_WARNING_HISTORY) {
      this.warnings.splice(0, this.warnings.length - MAX_WARNING_HISTORY);
    }
    this.onWarning?.(new Error(message), payloadFields);
  }

  recordHttp(method: string, route: string, status: number, durationMs: number, responseBytes: number): void {
    if (this.disposed) return;
    if (!route.startsWith("/api/") || LONG_LIVED_ROUTES.has(route)) return;
    const ms = Math.max(0, round1(durationMs));
    const bytes = Math.max(0, Math.round(responseBytes));
    const key = `${method.toUpperCase()} ${route}`;

    this.totalRequests++;
    let bucket = this.routes.get(key);
    if (!bucket) {
      if (this.routes.size >= MAX_ROUTE_BUCKETS) {
        const oldest = this.routes.keys().next().value;
        if (oldest !== undefined) this.routes.delete(oldest);
      }
      bucket = { count: 0, slowCount: 0, totalMs: 0, maxMs: 0, totalBytes: 0, recentMs: [] };
      this.routes.set(key, bucket);
    }
    bucket.count++;
    bucket.totalMs += ms;
    bucket.totalBytes += bytes;
    if (ms > bucket.maxMs) bucket.maxMs = ms;
    bucket.recentMs.push(ms);
    if (bucket.recentMs.length > RECENT_SAMPLES_PER_ROUTE) bucket.recentMs.shift();

    if (!isExternalLatencyRoute(method, route)) {
      if (ms >= this.slowRouteMs) {
        this.slowRequests++;
        bucket.slowCount++;
      }
      if (ms >= this.warnRouteMs) {
        this.emitWarning("slow_route", key, `Slow API route: ${key}`, {
          route,
          method: method.toUpperCase(),
          status,
          durationMs: Math.round(ms),
          payloadBytes: bytes,
        });
      }
    }
  }

  recordBroadcast(eventType: string, byteLength: number, subscriberCount: number): void {
    if (this.disposed) return;
    const bytes = Math.max(0, Math.round(byteLength));
    this.totalEvents++;
    this.totalBroadcastBytes += bytes;
    if (bytes > this.maxPayloadBytes) this.maxPayloadBytes = bytes;
    this.byType.set(eventType, (this.byType.get(eventType) ?? 0) + 1);

    if (bytes >= this.largeBroadcastBytes) {
      this.largeBroadcasts++;
      this.emitWarning("large_broadcast", eventType, `Large SSE broadcast (${eventType})`, {
        eventType,
        payloadBytes: bytes,
        repeats: subscriberCount,
      });
    }
  }

  samplePeriodic(): void {
    if (this.disposed) return;
    const eldP99 = this.eld ? nsToMs(this.eld.percentile(99)) : 0;
    if (eldP99 >= this.eventLoopLagWarnMs) {
      this.emitWarning("event_loop_lag", "node", "Node event loop lag exceeded threshold", {
        eventLoopLagMs: Math.round(eldP99),
      });
    }

    const mem = process.memoryUsage();
    const heapUsedMb = bytesToMb(mem.heapUsed);
    const rssMb = bytesToMb(mem.rss);
    if (heapUsedMb >= this.lastHeapUsedMb + 16) {
      this.monotonicGrowthStreak++;
    } else if (heapUsedMb < this.lastHeapUsedMb) {
      this.monotonicGrowthStreak = 0;
    }
    this.lastHeapUsedMb = heapUsedMb;

    if (this.monotonicGrowthStreak >= 3 && heapUsedMb >= this.heapWarnMb) {
      this.emitWarning("heap_growth", "node", "Sustained Node heap growth detected", {
        heapMb: Math.round(heapUsedMb),
        rssMb: Math.round(rssMb),
        repeats: this.monotonicGrowthStreak,
      });
    }
  }

  snapshot(runtime: { activeSubscribers?: number } = {}): RuntimePerfSnapshot {
    const mem = process.memoryUsage();
    const topSlowRoutes: RoutePerfStats[] = [...this.routes.entries()]
      .map(([route, bucket]) => ({
        route,
        count: bucket.count,
        slowCount: bucket.slowCount,
        avgMs: bucket.count > 0 ? round1(bucket.totalMs / bucket.count) : 0,
        p95Ms: computeP95(bucket.recentMs),
        maxMs: round1(bucket.maxMs),
        totalBytes: bucket.totalBytes,
      }))
      .sort((a, b) => b.p95Ms - a.p95Ms || b.maxMs - a.maxMs)
      .slice(0, 10);

    return {
      schemaVersion: 1,
      uptimeSec: Math.max(0, Math.round((Date.now() - this.startedAt) / 1000)),
      capturedAt: new Date().toISOString(),
      eventLoop: {
        p50Ms: this.eld ? nsToMs(this.eld.percentile(50)) : 0,
        p95Ms: this.eld ? nsToMs(this.eld.percentile(95)) : 0,
        p99Ms: this.eld ? nsToMs(this.eld.percentile(99)) : 0,
        maxMs: this.eld ? nsToMs(this.eld.max) : 0,
      },
      memory: {
        rssMb: bytesToMb(mem.rss),
        heapUsedMb: bytesToMb(mem.heapUsed),
        heapTotalMb: bytesToMb(mem.heapTotal),
        externalMb: bytesToMb(mem.external),
        monotonicGrowthStreak: this.monotonicGrowthStreak,
      },
      http: {
        totalRequests: this.totalRequests,
        slowRequests: this.slowRequests,
        slowThresholdMs: this.slowRouteMs,
        topSlowRoutes,
      },
      streams: {
        activeSubscribers: runtime.activeSubscribers ?? 0,
        totalEvents: this.totalEvents,
        totalBytes: this.totalBroadcastBytes,
        maxPayloadBytes: this.maxPayloadBytes,
        largeBroadcasts: this.largeBroadcasts,
        byType: Object.fromEntries(this.byType),
      },
      warnings: [...this.warnings],
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
    try {
      this.eld?.disable();
    } catch {
      /* ignore */
    }
  }
}
