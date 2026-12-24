import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildId, release } from "../../contracts/build-info.ts";
import {
  BreadcrumbBuffer,
  ErrorReporter,
  isExpectedError,
  safeFields,
  sanitizeDiagnosticEvent,
  type DiagnosticEventPayload,
  type DiagnosticFields,
  type TelemetryConfig,
} from "../../contracts/telemetry.ts";

export interface HubDiagnosticsTarget {
  hubUrl: string;
  deviceToken: string;
}

export type DiagnosticsTransport = (
  events: DiagnosticEventPayload[],
  target: HubDiagnosticsTarget,
) => Promise<boolean>;

interface ResolvedDiagnosticsSettings {
  browser: TelemetryConfig;
  node: TelemetryConfig;
  target: HubDiagnosticsTarget | null;
}

const MAX_QUEUE_SIZE = 40;
const MAX_BATCH_SIZE = 20;
const FLUSH_DEBOUNCE_MS = 250;
const HUB_CONFIG_CACHE_MS = 500;

function isHardDisabled(env: Record<string, string | undefined>): boolean {
  const flag = (env.PI_WEB_TELEMETRY_ENABLED ?? env.PI_WEB_SENTRY_ENABLED)?.trim().toLowerCase();
  return flag === "false" || flag === "0";
}

function isExplicitlyEnabled(env: Record<string, string | undefined>): boolean {
  const flag = (env.PI_WEB_TELEMETRY_ENABLED ?? env.PI_WEB_SENTRY_ENABLED)?.trim().toLowerCase();
  return flag === "true" || flag === "1";
}

function isTestRunnerRuntime(env: Record<string, string | undefined>): boolean {
  if (env.NODE_TEST_CONTEXT || env.VITEST || env.JEST_WORKER_ID || env.PLAYWRIGHT_TEST) {
    return true;
  }
  return process.execArgv.includes("--test");
}

function readJsonSync(filePath: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function validateHubUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) {
      return null;
    }
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Resolve Hub-backed telemetry configuration.
 * - Strictly disabled (zero outbound requests) unless signed in to Pi Hub (`pi-link.json` present)
 *   AND `hub-state.json`'s `diagnosticsEnabled` is not `false` AND env has not disabled telemetry.
 */
export function resolveHubDiagnosticsSettings(
  env: Record<string, string | undefined> = process.env,
): ResolvedDiagnosticsSettings {
  const environment = env.PI_WEB_TELEMETRY_ENVIRONMENT || env.PI_WEB_SENTRY_ENVIRONMENT || "production";
  const disabledConfig: TelemetryConfig = { enabled: false, environment, release, buildId };
  if (isHardDisabled(env)) {
    return { browser: disabledConfig, node: disabledConfig, target: null };
  }

  const explicitHubDir = env.PI_HUB_DIR?.trim();
  if (!explicitHubDir && !isExplicitlyEnabled(env) && (buildId === "development" || isTestRunnerRuntime(env))) {
    return { browser: disabledConfig, node: disabledConfig, target: null };
  }

  const hubDir = explicitHubDir || join(homedir(), ".pi-hub");
  const piLink = readJsonSync(join(hubDir, "pi-link.json"));
  if (!piLink) {
    return { browser: disabledConfig, node: disabledConfig, target: null };
  }

  const rawUrl = typeof piLink.hub_url === "string" ? piLink.hub_url : "";
  const deviceToken = typeof piLink.device_token === "string" ? piLink.device_token.trim() : "";
  const hubUrl = validateHubUrl(rawUrl);
  if (!hubUrl || !deviceToken) {
    return { browser: disabledConfig, node: disabledConfig, target: null };
  }

  const hubState = readJsonSync(join(hubDir, "hub-state.json"));
  if (hubState && hubState.diagnosticsEnabled === false) {
    return { browser: disabledConfig, node: disabledConfig, target: null };
  }

  const enabledConfig: TelemetryConfig = { enabled: true, environment, release, buildId };
  return {
    browser: enabledConfig,
    node: enabledConfig,
    target: { hubUrl, deviceToken },
  };
}

export function readTelemetryConfig(
  env: Record<string, string | undefined> = process.env,
): { browser: TelemetryConfig; node: TelemetryConfig } {
  const resolved = resolveHubDiagnosticsSettings(env);
  return { browser: resolved.browser, node: resolved.node };
}

async function defaultHubTransport(
  events: DiagnosticEventPayload[],
  target: HubDiagnosticsTarget,
): Promise<boolean> {
  if (events.length === 0) return true;
  const endpoint = `${target.hubUrl.replace(/\/+$/, "")}/api/v1/diagnostics/events`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Device ${target.deviceToken}`,
    },
    body: JSON.stringify({ events }),
    signal: AbortSignal.timeout(3000),
    redirect: "error",
  });
  return response.ok;
}

export interface NodeTelemetryOptions {
  env?: Record<string, string | undefined>;
  transport?: DiagnosticsTransport;
  monitor?: boolean;
  /** Override Hub target in tests without touching ~/.pi-hub. */
  target?: HubDiagnosticsTarget | null;
}

export class NodeTelemetry {
  readonly ready: Promise<void> = Promise.resolve();
  readonly reporter: ErrorReporter;
  private readonly env: Record<string, string | undefined>;
  private readonly transport: DiagnosticsTransport;
  private readonly explicitTarget: HubDiagnosticsTarget | null | undefined;
  private readonly salt = randomBytes(16);
  private readonly breadcrumbs = new BreadcrumbBuffer();
  private state: DiagnosticFields = { nodeVersion: process.version, platform: process.platform };
  private queue: DiagnosticEventPayload[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<boolean> | null = null;
  private fatal?: (error: Error) => void;
  private closed = false;
  private cachedSettings: ResolvedDiagnosticsSettings;
  private cachedAt = 0;

  constructor(options: NodeTelemetryOptions = {}) {
    this.env = options.env ?? process.env;
    this.transport = options.transport ?? defaultHubTransport;
    this.explicitTarget = options.target;
    this.cachedSettings = this.computeSettings();
    this.cachedAt = Date.now();

    this.reporter = new ErrorReporter(
      "node",
      release,
      buildId,
      (event) => {
        this.enqueue(event);
      },
      this.breadcrumbs,
    );
    this.reporter.setState(this.state);

    if (options.monitor !== false) {
      const filename = fileURLToPath(import.meta.url).replace(/\\/g, "/");
      const sourceIndex = filename.lastIndexOf("/src/");
      const extensionRoot =
        sourceIndex >= 0
          ? filename.slice(0, sourceIndex + 5)
          : filename.slice(0, filename.lastIndexOf("/") + 1);
      this.fatal = (error) => {
        if (error.stack?.replace(/\\/g, "/").includes(filename.endsWith("extension.js") ? filename : extensionRoot)) {
          this.capture(error, { stage: "fatal" });
        }
      };
      process.on("uncaughtExceptionMonitor", this.fatal);
    }
  }

  private computeSettings(): ResolvedDiagnosticsSettings {
    if (this.explicitTarget !== undefined) {
      const environment = this.env.PI_WEB_TELEMETRY_ENVIRONMENT || this.env.PI_WEB_SENTRY_ENVIRONMENT || "production";
      const enabled = !isHardDisabled(this.env) && this.explicitTarget !== null;
      const cfg: TelemetryConfig = { enabled, environment, release, buildId };
      return { browser: cfg, node: cfg, target: enabled ? this.explicitTarget : null };
    }
    return resolveHubDiagnosticsSettings(this.env);
  }

  private currentSettings(forceRefresh = false): ResolvedDiagnosticsSettings {
    const now = Date.now();
    if (forceRefresh || now - this.cachedAt >= HUB_CONFIG_CACHE_MS) {
      this.cachedSettings = this.computeSettings();
      this.cachedAt = now;
    }
    return this.cachedSettings;
  }

  get config(): { browser: TelemetryConfig; node: TelemetryConfig } {
    const s = this.currentSettings();
    return { browser: s.browser, node: s.node };
  }

  browserConfig(): TelemetryConfig {
    return this.currentSettings(true).browser;
  }

  get enabled(): boolean {
    return !this.closed && this.currentSettings().node.enabled;
  }

  private enqueue(event: DiagnosticEventPayload): void {
    if (this.closed) return;
    if (this.queue.length >= MAX_QUEUE_SIZE) this.queue.shift();
    this.queue.push(event);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, FLUSH_DEBOUNCE_MS);
      this.flushTimer.unref?.();
    }
  }

  capture(cause: unknown, context: DiagnosticFields = {}): string | undefined {
    try {
      if (!this.enabled || isExpectedError(cause)) return;
      return this.reporter.capture(cause, context);
    } catch {
      return;
    }
  }

  /** Re-sanitizes and queues a browser diagnostic payload received via loopback POST /api/telemetry/report. */
  captureBrowserReport(raw: unknown): string | undefined {
    try {
      if (!this.enabled) return;
      const sanitized = sanitizeDiagnosticEvent(raw, { side: "browser", release, buildId });
      if (!sanitized) return;
      this.enqueue(sanitized);
      return sanitized.event_id;
    } catch {
      return;
    }
  }

  setState(state: DiagnosticFields): void {
    this.state = safeFields({ ...this.state, ...state });
    this.reporter.setState(this.state);
  }

  breadcrumb(category: string, context: DiagnosticFields = {}): void {
    if (this.enabled) this.breadcrumbs.add(category, context);
  }

  session(id: string): string {
    return createHash("sha256").update(this.salt).update(id).digest("hex").slice(0, 16);
  }

  async flush(timeoutMs = 3000): Promise<boolean> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const settings = this.currentSettings(true);
    if (!settings.node.enabled || !settings.target) {
      this.queue = [];
      return false;
    }
    if (this.queue.length === 0) {
      return this.inFlight ? await this.inFlight : true;
    }
    const target = settings.target;
    const drain = async (): Promise<boolean> => {
      let ok = true;
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, MAX_BATCH_SIZE);
        try {
          const delivered = await this.transport(batch, target);
          if (!delivered) ok = false;
        } catch {
          ok = false;
        }
      }
      return ok;
    };
    const job = (this.inFlight ? this.inFlight.then(() => drain(), () => drain()) : drain());
    this.inFlight = job;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        job,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(1, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (this.inFlight === job) this.inFlight = null;
    }
  }

  async close(): Promise<void> {
    if (this.fatal) {
      process.off("uncaughtExceptionMonitor", this.fatal);
      this.fatal = undefined;
    }
    try {
      if (!this.closed && this.queue.length > 0) {
        await this.flush(500);
      }
    } catch {
      /* Do not affect shutdown. */
    } finally {
      this.closed = true;
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      this.queue = [];
    }
  }
}
