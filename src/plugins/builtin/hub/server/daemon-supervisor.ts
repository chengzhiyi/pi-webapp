import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { LocalExposureState } from "../contract/types.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_BRIDGE_PORT = 47920;
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_OPEN_TIMEOUT_MS = 30_000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_READY_POLL_INTERVAL_MS = 100;
const DEFAULT_STOP_GRACE_MS = 2_000;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_STABILITY_MS = 30_000;
const MAX_STDERR_TAIL_BYTES = 2_048;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DaemonMode = "none" | "managed" | "external";
export type DaemonSupervisorState = "stopped" | "starting" | "running" | "port_conflict" | "error";

export interface DaemonSupervisorSnapshot {
  state: DaemonSupervisorState;
  mode: DaemonMode;
  pid: number | null;
  bridgePort: number;
  bridgeReachable: boolean;
  exposure: LocalExposureState;
  error: string | null;
}

export interface DaemonStartTarget {
  binaryPath: string;
  configPath: string;
  machineId: string;
}

export interface RemoteMachineOpenResult {
  url: string;
  linkType: string;
  targetMachineName: string;
}

export interface HubDaemonSupervisorOptions {
  agentDir?: string;
  bridgePort?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof spawn;
  probeTimeoutMs?: number;
  openTimeoutMs?: number;
  readyTimeoutMs?: number;
  readyPollIntervalMs?: number;
  stopGraceMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxRestarts?: number;
  stabilityMs?: number;
  isPidAlive?: (pid: number) => boolean;
  inspectProcessCommand?: (pid: number) => Promise<string | null>;
  killPid?: (pid: number, signal: NodeJS.Signals) => void;
  getSecrets?: () => readonly string[];
}

interface BridgeDiscoveryRecord {
  url: string;
  token: string | null;
  pid: number | null;
  configPath: string | null;
}

type BridgeProbeResult =
  | { kind: "free" }
  | { kind: "pi_link"; machineId: string; machineName: string; irohNodeId: string; hubUrl: string }
  | { kind: "auth_rejected"; detail: string | null }
  | { kind: "occupied" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveBridgePort(env: NodeJS.ProcessEnv, explicit?: number): number {
  if (explicit !== undefined) return explicit;
  const raw = env.PI_HUB_BRIDGE_PORT?.trim();
  const parsed = raw ? Number(raw) : DEFAULT_BRIDGE_PORT;
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : DEFAULT_BRIDGE_PORT;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

async function defaultInspectProcessCommand(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === "win32") return null;
  try {
    const { stdout } = await execFileAsync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      timeout: 1_500,
    });
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function defaultKillPid(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal);
}

async function normalizeComparablePath(filePath: string): Promise<string> {
  const abs = resolve(filePath);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

function extractConfigFlagFromCommand(commandLine: string): string | null {
  const eqMatch = commandLine.match(/(?:^|\s)--config=("([^"]+)"|'([^']+)'|(\S+))/);
  if (eqMatch) return (eqMatch[2] ?? eqMatch[3] ?? eqMatch[4] ?? "").trim() || null;
  const spMatch = commandLine.match(/(?:^|\s)--config\s+("([^"]+)"|'([^']+)'|(.+?))(?=\s+--|\s*$)/);
  if (spMatch) return (spMatch[2] ?? spMatch[3] ?? spMatch[4] ?? "").trim() || null;
  return null;
}

async function isPiLinkDaemonCommandForConfig(
  commandLine: string,
  targetConfigPath: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const trimmed = commandLine.trim();
  if (!trimmed) return false;
  // Require `daemon` subcommand and a `pi-link` executable (direct binary or node script).
  if (!/(?:^|\s)daemon(?:\s|$)/.test(trimmed)) return false;
  const tokens = trimmed.match(/"[^"]+"|'[^']+'|\S+/g) ?? [];
  const headTokens = tokens.slice(0, 3).map((tok) => basename(tok.replace(/^["']|["']$/g, "")).toLowerCase());
  const hasPiLinkBin = headTokens.some((name) => name === "pi-link" || name === "pi-link.exe");
  if (!hasPiLinkBin) return false;

  const explicitConfig = extractConfigFlagFromCommand(trimmed);
  const candidateConfig = explicitConfig
    ?? join(env.PI_HUB_DIR?.trim() || join(homedir(), ".pi-hub"), "pi-link.json");
  const [normCandidate, normTarget] = await Promise.all([
    normalizeComparablePath(candidateConfig),
    normalizeComparablePath(targetConfigPath),
  ]);
  return normCandidate === normTarget;
}

function isConnectionRefused(error: unknown, seen = new Set<unknown>()): boolean {
  if (typeof error !== "object" || error === null || seen.has(error)) return false;
  seen.add(error);
  const candidate = error as NodeJS.ErrnoException & { cause?: unknown; errors?: unknown[] };
  if (candidate.code === "ECONNREFUSED") return true;
  if (candidate.cause !== undefined && isConnectionRefused(candidate.cause, seen)) return true;
  if (Array.isArray(candidate.errors)) {
    return candidate.errors.some((entry) => isConnectionRefused(entry, seen));
  }
  return false;
}

export function redactHubSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let result = input;
  for (const secret of extraSecrets) {
    if (secret) result = result.split(secret).join("[REDACTED]");
  }
  result = result.replace(/("device_token"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
  result = result.replace(/("iroh_secret_key_hex"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
  result = result.replace(/\b(Device|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]");
  result = result.replace(/\b[0-9a-f]{64}\b/gi, "[REDACTED_KEY]");
  return result;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const onExit = () => {
      cleanup();
      resolve(true);
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
    };
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

export class HubDaemonSupervisor {
  readonly bridgePort: number;
  private readonly explicitAgentDir?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn: typeof fetch;
  private readonly spawnFn: typeof spawn;
  private readonly probeTimeoutMs: number;
  private readonly openTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly readyPollIntervalMs: number;
  private readonly stopGraceMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRestarts: number;
  private readonly stabilityMs: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly inspectProcessCommand: (pid: number) => Promise<string | null>;
  private readonly killPid: (pid: number, signal: NodeJS.Signals) => void;
  private readonly getSecrets?: () => readonly string[];

  private opChain: Promise<void> = Promise.resolve();
  private generation = 0;
  private desired: DaemonStartTarget | null = null;
  private state: DaemonSupervisorState = "stopped";
  private mode: DaemonMode = "none";
  private bridgeReachable = false;
  private exposure: LocalExposureState = "unsupported_launch_mode";
  private error: string | null = null;
  private child: ChildProcess | null = null;
  private childStarting = false;
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private stderrTail = "";

  constructor(options: HubDaemonSupervisorOptions = {}) {
    this.env = options.env ?? process.env;
    this.explicitAgentDir = options.agentDir;
    this.bridgePort = resolveBridgePort(this.env, options.bridgePort);
    this.fetchFn = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.spawnFn = options.spawnImpl ?? spawn;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.readyPollIntervalMs = options.readyPollIntervalMs ?? DEFAULT_READY_POLL_INTERVAL_MS;
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.stabilityMs = options.stabilityMs ?? DEFAULT_STABILITY_MS;
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.inspectProcessCommand = options.inspectProcessCommand ?? defaultInspectProcessCommand;
    this.killPid = options.killPid ?? defaultKillPid;
    this.getSecrets = options.getSecrets;
  }

  snapshot(): DaemonSupervisorSnapshot {
    return {
      state: this.state,
      mode: this.mode,
      pid: this.mode === "managed" ? (this.child?.pid ?? null) : null,
      bridgePort: this.bridgePort,
      bridgeReachable: this.bridgeReachable,
      exposure: this.exposure,
      error: this.error,
    };
  }

  async checkLocalExposure(): Promise<LocalExposureState> {
    const launcherPath = join(this.resolveAgentDir(), "pi-web", "launcher.json");
    let raw: string;
    try {
      raw = await readFile(launcherPath, "utf8");
    } catch {
      this.exposure = "unsupported_launch_mode";
      return this.exposure;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.exposure = "unsupported_launch_mode";
      return this.exposure;
    }
    const pid = isRecord(parsed) && typeof parsed.pid === "number" ? parsed.pid : -1;
    this.exposure = this.isPidAlive(pid) ? "ready" : "unsupported_launch_mode";
    return this.exposure;
  }

  /** Probes bridge port and attaches external daemon, reclaims stale same-config pi-link, or records conflict without spawning. */
  attachOrDetectConflict(
    expectedMachineId: string,
    options: { configPath?: string } = {},
  ): Promise<DaemonSupervisorSnapshot | null> {
    return this.runExclusive(async () => {
      await this.checkLocalExposure();
      if (this.mode === "managed" && this.isManagedChildAlive()) {
        return this.snapshot();
      }
      const probe = await this.probeBridge();
      if (probe.kind === "free") {
        if (this.mode === "external") {
          this.mode = "none";
          this.bridgeReachable = false;
          this.state = "stopped";
          this.error = null;
        }
        return null;
      }
      if (probe.kind === "pi_link" && probe.machineId.toLowerCase() === expectedMachineId.toLowerCase()) {
        this.clearTimers();
        this.mode = "external";
        this.state = "running";
        this.bridgeReachable = true;
        this.error = null;
        return this.snapshot();
      }
      if (probe.kind === "pi_link" && options.configPath) {
        const reclaimed = await this.reclaimStalePiLink(probe, options.configPath);
        if (reclaimed) {
          this.clearTimers();
          this.mode = "none";
          this.bridgeReachable = false;
          this.state = "stopped";
          this.error = null;
          return null;
        }
      }
      if (probe.kind === "auth_rejected") {
        this.clearTimers();
        this.mode = "none";
        this.state = "error";
        this.bridgeReachable = false;
        this.error = this.bridgeAuthRejectedMessage(probe.detail);
        return this.snapshot();
      }
      this.clearTimers();
      this.mode = "none";
      this.state = "port_conflict";
      this.bridgeReachable = false;
      this.error = this.portConflictMessage();
      return this.snapshot();
    });
  }

  ensureRunning(target: DaemonStartTarget, options: { passive?: boolean } = {}): Promise<DaemonSupervisorSnapshot> {
    if (options.passive) {
      return this.runExclusive(() => this.ensureRunningPassiveInternal(target));
    }
    const gen = ++this.generation;
    this.desired = target;
    this.restartAttempts = 0;
    this.clearTimers();
    return this.runExclusive(() => this.ensureRunningInternal(target, gen));
  }

  stop(options: { reclaimConfigPath?: string } = {}): Promise<DaemonSupervisorSnapshot> {
    this.desired = null;
    this.generation += 1;
    this.restartAttempts = 0;
    this.clearTimers();
    return this.runExclusive(() => this.stopInternal(options.reclaimConfigPath));
  }

  async openRemoteMachine(targetMachineId: string): Promise<RemoteMachineOpenResult> {
    if (typeof targetMachineId !== "string" || !UUID_RE.test(targetMachineId)) {
      throw new Error("Invalid target machine ID");
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    const authHeader = await this.readBridgeAuthHeader();
    if (authHeader) headers.authorization = authHeader;
    let response: Response;
    try {
      response = await this.fetchFn(`http://127.0.0.1:${this.bridgePort}/local/open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ target_machine_id: targetMachineId }),
        signal: AbortSignal.timeout(this.openTimeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new Error(`Timed out opening remote machine after ${this.openTimeoutMs}ms`);
      }
      throw new Error(`Failed to open remote machine: ${this.redact(error instanceof Error ? error.message : String(error))}`);
    }
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      const text = await response.text().catch(() => "");
      if (text) {
        try {
          const parsed = JSON.parse(text);
          if (isRecord(parsed) && typeof parsed.error === "string") detail = parsed.error;
          else detail = text;
        } catch {
          detail = text;
        }
      }
      throw new Error(`Failed to open remote machine: ${this.redact(detail)}`);
    }
    const payload = await response.json();
    if (
      !isRecord(payload) ||
      typeof payload.url !== "string" ||
      typeof payload.link_type !== "string" ||
      typeof payload.target_machine_name !== "string"
    ) {
      throw new Error("Invalid /local/open response from pi-link bridge");
    }
    return {
      url: payload.url,
      linkType: payload.link_type,
      targetMachineName: payload.target_machine_name,
    };
  }

  private redact(text: string): string {
    return redactHubSecrets(text, this.getSecrets?.() ?? []);
  }

  private isSameTarget(target: DaemonStartTarget): boolean {
    return (
      this.desired !== null &&
      this.desired.machineId.toLowerCase() === target.machineId.toLowerCase() &&
      this.desired.configPath === target.configPath &&
      this.desired.binaryPath === target.binaryPath
    );
  }

  private async ensureRunningPassiveInternal(target: DaemonStartTarget): Promise<DaemonSupervisorSnapshot> {
    if (this.isSameTarget(target)) {
      if (this.restartTimer !== null || this.restartAttempts > this.maxRestarts || this.state === "starting") {
        return this.snapshot();
      }
      if (this.mode === "managed" && this.isManagedChildAlive()) {
        return this.snapshot();
      }
      if (this.mode === "external" && this.state === "running") {
        return this.snapshot();
      }
      if (this.state === "error" || this.state === "port_conflict") {
        return this.snapshot();
      }
    }
    const gen = ++this.generation;
    this.desired = target;
    this.restartAttempts = 0;
    this.clearTimers();
    return this.ensureRunningInternal(target, gen);
  }

  private resolveAgentDir(): string {
    return this.explicitAgentDir ?? (this.env.PI_CODING_AGENT_DIR?.trim() || getAgentDir());
  }

  private portConflictMessage(): string {
    return `本地桥接端口 ${this.bridgePort} 已被其他实例占用`;
  }

  private bridgeAuthRejectedMessage(detail: string | null): string {
    const suffix = detail ? `（${this.redact(detail)}）` : "";
    return `本地桥接端口 ${this.bridgePort} 鉴权失败${suffix}，请重启本机 pi-link 后重试`;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private clearTimers(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }

  private isManagedChildAlive(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  private isLoopbackMatchingBridgePort(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== "http:" || parsed.username || parsed.password) return false;
      const host = parsed.hostname.toLowerCase();
      if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") return false;
      const port = parsed.port ? Number(parsed.port) : 80;
      return port === this.bridgePort;
    } catch {
      return false;
    }
  }

  private async readBridgeDiscovery(): Promise<BridgeDiscoveryRecord | null> {
    const envUrl = this.env.PI_PEER_ADAPTER_URL?.trim();
    if (envUrl) {
      if (!this.isLoopbackMatchingBridgePort(envUrl)) return null;
      const envToken = this.env.PI_PEER_ADAPTER_TOKEN?.trim() || null;
      return { url: envUrl, token: envToken, pid: null, configPath: null };
    }
    const discoveryPath = this.env.PI_PEER_ADAPTER_FILE?.trim()
      || join(this.resolveAgentDir(), "pi-web", "peer-adapter.json");
    try {
      const raw = await readFile(discoveryPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || typeof parsed.url !== "string") {
        return null;
      }
      if (!this.isLoopbackMatchingBridgePort(parsed.url)) return null;
      const token = typeof parsed.token === "string" && parsed.token.trim() ? parsed.token.trim() : null;
      const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
      const configPath = typeof parsed.config_path === "string" && parsed.config_path.trim()
        ? parsed.config_path.trim()
        : null;
      return { url: parsed.url, token, pid, configPath };
    } catch {
      return null;
    }
  }

  private async readBridgeAuthHeader(): Promise<string | null> {
    const discovery = await this.readBridgeDiscovery();
    return discovery?.token ? `Bearer ${discovery.token}` : null;
  }

  private async waitForBridgeFree(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const probe = await this.probeBridge();
      if (probe.kind === "free") return true;
      await delay(50);
    }
    return (await this.probeBridge()).kind === "free";
  }

  /**
   * Cleanly shuts down a stale `pi-link` occupying `this.bridgePort` ONLY when ownership of
   * `targetConfigPath` is verified via `peer-adapter.json` (authenticated `/local/shutdown`, or
   * legacy `SIGTERM` fallback verified against process argv `--config`). Never touches a daemon
   * running a different config file or an unrelated process.
   */
  private async reclaimStalePiLink(
    probe: { machineId: string; machineName: string },
    targetConfigPath: string,
  ): Promise<boolean> {
    const discovery = await this.readBridgeDiscovery();
    if (!discovery) return false;

    if (discovery.configPath) {
      const [normDisc, normTarget] = await Promise.all([
        normalizeComparablePath(discovery.configPath),
        normalizeComparablePath(targetConfigPath),
      ]);
      if (normDisc !== normTarget) return false;
    }

    // 1. Prefer authenticated POST /local/shutdown (supported by pi-link >= 0.3.2).
    if (discovery.token) {
      try {
        const resp = await this.fetchFn(`http://127.0.0.1:${this.bridgePort}/local/shutdown`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${discovery.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ expected_machine_id: probe.machineId }),
          signal: AbortSignal.timeout(this.probeTimeoutMs),
        });
        if (resp.ok) {
          if (await this.waitForBridgeFree(this.stopGraceMs)) return true;
        }
      } catch {
        // Fall through to legacy PID-verified SIGTERM check if connection dropped or unsupported.
        if ((await this.probeBridge()).kind === "free") return true;
      }
    }

    // 2. Fallback for already-installed older pi-link binaries without /local/shutdown:
    // verify the PID in peer-adapter.json is actually a `pi-link daemon` for this exact configPath.
    const pid = discovery.pid;
    if (!pid || pid === process.pid || !this.isPidAlive(pid)) return false;
    const cmdLine = await this.inspectProcessCommand(pid);
    if (!cmdLine || !(await isPiLinkDaemonCommandForConfig(cmdLine, targetConfigPath, this.env))) {
      return false;
    }
    try {
      this.killPid(pid, "SIGTERM");
    } catch {
      // Process may have exited concurrently.
    }
    if (await this.waitForBridgeFree(this.stopGraceMs)) return true;

    // Re-verify PID before SIGKILL to avoid PID-reuse races.
    if (this.isPidAlive(pid)) {
      const cmdLineAfter = await this.inspectProcessCommand(pid);
      if (cmdLineAfter && (await isPiLinkDaemonCommandForConfig(cmdLineAfter, targetConfigPath, this.env))) {
        try {
          this.killPid(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
        if (await this.waitForBridgeFree(1_000)) return true;
      }
    }
    return false;
  }

  private async probeBridge(): Promise<BridgeProbeResult> {
    const headers: Record<string, string> = {};
    const authHeader = await this.readBridgeAuthHeader();
    if (authHeader) headers.authorization = authHeader;
    let response: Response;
    try {
      response = await this.fetchFn(`http://127.0.0.1:${this.bridgePort}/local/status`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      });
    } catch (error) {
      return isConnectionRefused(error) ? { kind: "free" } : { kind: "occupied" };
    }
    if (response.status === 401 || response.status === 403) {
      let detail: string | null = null;
      const text = await response.text().catch(() => "");
      if (text) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error.trim()) {
            detail = parsed.error.trim();
          }
        } catch {
          detail = text.trim().slice(0, 160) || null;
        }
      }
      return { kind: "auth_rejected", detail };
    }
    if (!response.ok) return { kind: "occupied" };
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { kind: "occupied" };
    }
    if (
      !isRecord(payload) ||
      payload.running !== true ||
      typeof payload.machine_id !== "string" ||
      typeof payload.machine_name !== "string" ||
      typeof payload.iroh_node_id !== "string" ||
      typeof payload.hub_url !== "string"
    ) {
      return { kind: "occupied" };
    }
    return {
      kind: "pi_link",
      machineId: payload.machine_id,
      machineName: payload.machine_name,
      irohNodeId: payload.iroh_node_id,
      hubUrl: payload.hub_url,
    };
  }

  private async ensureRunningInternal(target: DaemonStartTarget, gen: number): Promise<DaemonSupervisorSnapshot> {
    await this.checkLocalExposure();
    if (this.generation !== gen || !this.desired) return this.snapshot();

    if (this.mode === "managed" && this.isManagedChildAlive()) {
      const probe = await this.probeBridge();
      if (probe.kind === "pi_link" && probe.machineId.toLowerCase() === target.machineId.toLowerCase()) {
        this.state = "running";
        this.bridgeReachable = true;
        this.error = null;
        return this.snapshot();
      }
      await this.terminateManagedChild();
      if (this.generation !== gen || !this.desired) return this.snapshot();
    }

    const probe = await this.probeBridge();
    if (this.generation !== gen || !this.desired) return this.snapshot();

    if (probe.kind === "pi_link") {
      if (probe.machineId.toLowerCase() === target.machineId.toLowerCase()) {
        this.mode = "external";
        this.state = "running";
        this.bridgeReachable = true;
        this.error = null;
        return this.snapshot();
      }
      const reclaimed = await this.reclaimStalePiLink(probe, target.configPath);
      if (this.generation !== gen || !this.desired) return this.snapshot();
      if (reclaimed) {
        return this.spawnManagedChild(target, gen);
      }
      this.mode = "none";
      this.state = "port_conflict";
      this.bridgeReachable = false;
      this.error = this.portConflictMessage();
      return this.snapshot();
    }

    if (probe.kind === "auth_rejected") {
      this.mode = "none";
      this.state = "error";
      this.bridgeReachable = false;
      this.error = this.bridgeAuthRejectedMessage(probe.detail);
      return this.snapshot();
    }

    if (probe.kind === "occupied") {
      this.mode = "none";
      this.state = "port_conflict";
      this.bridgeReachable = false;
      this.error = this.portConflictMessage();
      return this.snapshot();
    }

    return this.spawnManagedChild(target, gen);
  }

  private async spawnManagedChild(target: DaemonStartTarget, gen: number): Promise<DaemonSupervisorSnapshot> {
    const agentDir = this.resolveAgentDir();
    this.mode = "managed";
    this.state = "starting";
    this.bridgeReachable = false;
    this.error = null;
    this.stderrTail = "";
    this.childStarting = true;

    let child: ChildProcess;
    try {
      child = this.spawnFn(
        target.binaryPath,
        [
          "daemon",
          "--config",
          target.configPath,
          "--agent-dir",
          agentDir,
          "--bridge-port",
          String(this.bridgePort),
        ],
        {
          env: { ...process.env, ...this.env, PI_LINK_EXIT_ON_STDIN_EOF: "1" },
          stdio: ["pipe", "ignore", "pipe"],
          windowsHide: true,
        },
      );
    } catch (error) {
      this.childStarting = false;
      this.mode = "none";
      this.state = "error";
      this.error = this.redact(error instanceof Error ? error.message : String(error));
      return this.snapshot();
    }

    this.child = child;
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const combined = this.stderrTail + text;
      this.stderrTail = combined.length > MAX_STDERR_TAIL_BYTES ? combined.slice(-MAX_STDERR_TAIL_BYTES) : combined;
    });

    const spawnFailure: { error: Error | null } = { error: null };
    child.once("error", (err) => {
      spawnFailure.error = err;
    });

    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.bridgeReachable = false;
      if (this.stabilityTimer) {
        clearTimeout(this.stabilityTimer);
        this.stabilityTimer = null;
      }
      if (this.childStarting) return;
      if (this.generation !== gen || !this.desired || this.mode !== "managed") {
        this.mode = "none";
        this.state = "stopped";
        return;
      }
      this.handleUnexpectedExit(target, gen, code, signal);
    });

    let lastAuthRejectedDetail: string | null | undefined;
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (this.generation !== gen || !this.desired) {
        await this.terminateManagedChild();
        this.childStarting = false;
        return this.snapshot();
      }
      if (spawnFailure.error || child.exitCode !== null || child.signalCode !== null) {
        this.childStarting = false;
        this.child = null;
        this.mode = "none";
        this.state = "error";
        this.bridgeReachable = false;
        const tail = this.stderrTail.trim();
        this.error = this.redact(
          spawnFailure.error
            ? `Failed to start pi-link daemon: ${spawnFailure.error.message}`
            : `pi-link daemon exited prematurely (code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"})${tail ? `: ${tail}` : ""}`,
        );
        return this.snapshot();
      }

      const probe = await this.probeBridge();
      if (this.generation !== gen || !this.desired) {
        await this.terminateManagedChild();
        this.childStarting = false;
        return this.snapshot();
      }
      if (probe.kind === "auth_rejected") {
        lastAuthRejectedDetail = probe.detail;
      } else {
        lastAuthRejectedDetail = undefined;
      }
      if (probe.kind === "pi_link") {
        if (probe.machineId.toLowerCase() === target.machineId.toLowerCase()) {
          this.childStarting = false;
          this.state = "running";
          this.bridgeReachable = true;
          this.error = null;
          this.stabilityTimer = setTimeout(() => {
            if (this.generation === gen && this.child === child && this.state === "running") {
              this.restartAttempts = 0;
            }
          }, this.stabilityMs);
          this.stabilityTimer.unref?.();
          return this.snapshot();
        }
        await this.terminateManagedChild();
        this.childStarting = false;
        this.mode = "none";
        this.state = "port_conflict";
        this.bridgeReachable = false;
        this.error = this.portConflictMessage();
        return this.snapshot();
      }

      await delay(this.readyPollIntervalMs);
    }

    await this.terminateManagedChild();
    this.childStarting = false;
    this.mode = "none";
    this.state = "error";
    this.bridgeReachable = false;
    this.error =
      lastAuthRejectedDetail !== undefined
        ? this.bridgeAuthRejectedMessage(lastAuthRejectedDetail)
        : `pi-link daemon did not become reachable on port ${this.bridgePort} in time`;
    return this.snapshot();
  }

  private handleUnexpectedExit(
    target: DaemonStartTarget,
    gen: number,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    this.restartAttempts += 1;
    if (this.restartAttempts > this.maxRestarts) {
      this.mode = "none";
      this.state = "error";
      this.bridgeReachable = false;
      this.error = this.redact(
        `pi-link 后台进程多次异常退出（code=${code ?? "null"}, signal=${signal ?? "null"}），已停止自动重启`,
      );
      return;
    }

    const backoffMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (this.restartAttempts - 1));
    this.state = "starting";
    this.error = `pi-link exited unexpectedly; retrying in ${backoffMs}ms (${this.restartAttempts}/${this.maxRestarts})`;
    this.restartTimer = setTimeout(() => {
      if (this.generation !== gen || !this.desired) {
        this.restartTimer = null;
        return;
      }
      void this.runExclusive(async () => {
        this.restartTimer = null;
        if (this.generation !== gen || !this.desired) return;
        await this.ensureRunningInternal(target, gen);
      });
    }, backoffMs);
    this.restartTimer.unref?.();
  }

  private async stopInternal(reclaimConfigPath?: string): Promise<DaemonSupervisorSnapshot> {
    if (this.mode === "managed") {
      await this.terminateManagedChild();
    } else if (reclaimConfigPath) {
      const probe = await this.probeBridge();
      if (probe.kind === "pi_link") {
        await this.reclaimStalePiLink(probe, reclaimConfigPath);
      }
    }
    this.child = null;
    this.childStarting = false;
    this.mode = "none";
    this.state = "stopped";
    this.bridgeReachable = false;
    this.error = null;
    return this.snapshot();
  }

  private async terminateManagedChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
    try {
      child.stdin?.end();
    } catch {
      // Already closed.
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      const exited = await waitForChildExit(child, this.stopGraceMs);
      if (!exited && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await waitForChildExit(child, this.stopGraceMs);
      }
    }
    if (this.child === child) this.child = null;
  }
}
