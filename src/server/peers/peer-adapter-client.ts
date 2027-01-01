import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  PeerDelegatedSessionInput,
  PeerDelegatedSessionState,
  PeerDelegatedSessionStatusView,
  PeerDelegatedSessionView,
  PeerFleetMachineView,
  PeerFleetResponse,
  PeerHostSnapshot,
  PeerInstalledPluginSummary,
  PeerPendingApproval,
  PeerSessionApproveInput,
  PeerSessionApproveResult,
  PeerSessionSummary,
  PeerStageOpenInput,
  PeerStageOpenResult,
  PeerWebappState,
} from "#contracts/fleet.ts";
import type { WorkspaceView } from "#contracts/bridge-contract.ts";
import {
  MAX_PEER_BLOB_BYTES,
  type PeerAdapterBlobCheckResult,
  type PeerAdapterBlobFetchInput,
  type PeerAdapterBlobPushInput,
  type PeerAdapterBlobPushResult,
  type PeerAdapterContract,
  type PeerAdapterJobDispatchInput,
  type PeerAdapterPeer,
  type PeerAdapterRemoteOpenInput,
  type PeerAdapterRemoteOpenResult,
  type WorkflowJobState,
  type WorkflowJobView,
} from "#contracts/workspace-assets.ts";
import { HostedPluginError } from "../plugins/hosted/runtime/errors.ts";

const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_BLOB_CHECK_BATCH = 1024;
const ERROR_CODE_RE = /^[\w.-]{1,80}$/;
const VALID_WEBAPP_STATES = new Set<PeerWebappState>(["running", "stopped", "legacy", "unreachable"]);
const VALID_DELEGATED_STATES = new Set<PeerDelegatedSessionState>(["running", "awaiting_approval", "done", "failed", "aborted"]);
const VALID_WORKFLOW_JOB_STATES = new Set<WorkflowJobState>(["queued", "running", "done", "failed", "cancelled"]);
const DEFAULT_BLOB_TIMEOUT_MS = 180_000;

/** HTTP error thrown by `PeerAdapterClient` preserving upstream status and semantic `errorCode`. */
export class PeerAdapterClientError extends HostedPluginError {
  override readonly status: number;
  readonly errorCode?: string;

  constructor(
    code: string,
    message: string,
    details: { status: number; errorCode?: string },
  ) {
    super(code, message, { status: details.status });
    this.name = "PeerAdapterClientError";
    this.status = details.status;
    this.errorCode = details.errorCode;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isValidWorkspace(value: unknown): value is WorkspaceView {
  return isRecord(value)
    && typeof value.id === "string"
    && typeof value.path === "string"
    && typeof value.title === "string"
    && (value.available === undefined || typeof value.available === "boolean");
}

function isValidSessionSummary(value: unknown): value is PeerSessionSummary {
  return isRecord(value)
    && typeof value.id === "string"
    && typeof value.workspaceId === "string"
    && (value.path === null || typeof value.path === "string")
    && typeof value.name === "string"
    && typeof value.modified === "string"
    && typeof value.idle === "boolean"
    && typeof value.pendingApprovalCount === "number"
    && Number.isFinite(value.pendingApprovalCount);
}

function isValidPendingApproval(value: unknown): value is PeerPendingApproval {
  return isRecord(value)
    && (value.approvalKind === "interaction" || value.approvalKind === "hosted_execute")
    && typeof value.requestId === "string"
    && typeof value.sessionId === "string"
    && typeof value.pluginId === "string"
    && typeof value.title === "string"
    && typeof value.summary === "string"
    && (
      value.createdAt === undefined
      || typeof value.createdAt === "string"
      || (typeof value.createdAt === "number" && Number.isFinite(value.createdAt))
    );
}

function isValidWorkflowJob(value: unknown): value is WorkflowJobView {
  return isRecord(value)
    && typeof value.jobId === "string"
    && typeof value.pluginId === "string"
    && typeof value.action === "string"
    && typeof value.targetNode === "string"
    && typeof value.state === "string"
    && VALID_WORKFLOW_JOB_STATES.has(value.state as WorkflowJobState);
}

function isValidInstalledPlugin(value: unknown): value is PeerInstalledPluginSummary {
  return isRecord(value)
    && typeof value.id === "string"
    && typeof value.name === "string"
    && Array.isArray(value.workflowActions)
    && value.workflowActions.every(action => typeof action === "string");
}

/** Validate an untrusted remote `PeerHostSnapshot` against the v1 contract required by `parseBridgeEvent`. */
export function sanitizePeerHostSnapshot(raw: unknown): PeerHostSnapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.protocolVersion !== 1) return null;
  if (typeof raw.piWebappVersion !== "string") return null;
  if (typeof raw.hostname !== "string") return null;
  if (typeof raw.embeddedStageSupported !== "boolean") return null;
  if (!Array.isArray(raw.workspaces) || !raw.workspaces.every(isValidWorkspace)) return null;
  if (!Array.isArray(raw.sessions) || !raw.sessions.every(isValidSessionSummary)) return null;
  if (!Array.isArray(raw.pendingApprovals) || !raw.pendingApprovals.every(isValidPendingApproval)) return null;
  if (!Array.isArray(raw.workflowJobs) || !raw.workflowJobs.every(isValidWorkflowJob)) return null;
  if (!Array.isArray(raw.installedPlugins) || !raw.installedPlugins.every(isValidInstalledPlugin)) return null;
  return {
    ...raw,
    protocolVersion: 1,
    piWebappVersion: raw.piWebappVersion,
    embeddedStageSupported: raw.embeddedStageSupported,
    hostname: raw.hostname,
    workspaces: raw.workspaces,
    sessions: raw.sessions,
    pendingApprovals: raw.pendingApprovals,
    workflowJobs: raw.workflowJobs,
    installedPlugins: raw.installedPlugins,
  };
}

/** Normalize and isolate an untrusted peer machine entry so one bad peer cannot break the fleet stream. */
export function sanitizePeerFleetMachine(raw: unknown): PeerFleetMachineView | null {
  if (!isRecord(raw) || typeof raw.nodeId !== "string" || !raw.nodeId) return null;
  const nodeId = raw.nodeId;
  const name = typeof raw.name === "string" ? raw.name : nodeId;
  const online = raw.online === true;
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === "string") : [];
  const rawState = raw.webappState;
  let webappState: PeerWebappState = typeof rawState === "string" && VALID_WEBAPP_STATES.has(rawState as PeerWebappState)
    ? (rawState as PeerWebappState)
    : "unreachable";

  const machineId = optionalString(raw.machineId);
  const os = optionalString(raw.os);
  const arch = optionalString(raw.arch);
  const linkType = optionalString(raw.linkType);
  const rttMs = optionalFiniteNumber(raw.rttMs);
  const piWebappVersion = optionalString(raw.piWebappVersion);
  let error = optionalString(raw.error);
  let embeddedSupported = false;
  let snapshot: PeerHostSnapshot | null = null;

  if (webappState === "running") {
    if (raw.snapshot == null) {
      snapshot = null;
      embeddedSupported = raw.embeddedSupported === true;
    } else {
      const validated = sanitizePeerHostSnapshot(raw.snapshot);
      if (validated) {
        snapshot = validated;
        embeddedSupported = raw.embeddedSupported === true;
      } else {
        const unsupportedProtocol = isRecord(raw.snapshot)
          && typeof raw.snapshot.protocolVersion === "number"
          && raw.snapshot.protocolVersion !== 1;
        webappState = unsupportedProtocol ? "legacy" : "unreachable";
        embeddedSupported = false;
        snapshot = null;
        error = unsupportedProtocol
          ? "Unsupported snapshot protocol version"
          : "Invalid remote peer snapshot";
      }
    }
  }

  return {
    nodeId,
    name,
    online,
    tags,
    webappState,
    embeddedSupported,
    snapshot,
    ...(machineId !== undefined ? { machineId } : {}),
    ...(os !== undefined ? { os } : {}),
    ...(arch !== undefined ? { arch } : {}),
    ...(linkType !== undefined ? { linkType } : {}),
    ...(rttMs !== undefined ? { rttMs } : {}),
    ...(piWebappVersion !== undefined ? { piWebappVersion } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/** Validate and strip null/malformed optional fields from a remote delegated session creation response. */
export function sanitizeDelegatedSessionView(raw: unknown): PeerDelegatedSessionView | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.sessionId !== "string" || !raw.sessionId) return null;
  if (typeof raw.workspaceId !== "string") return null;
  if (typeof raw.workspacePath !== "string") return null;
  if (typeof raw.status !== "string" || !VALID_DELEGATED_STATES.has(raw.status as PeerDelegatedSessionState)) return null;
  if (typeof raw.createdAt !== "string") return null;
  const title = optionalString(raw.title);
  return {
    sessionId: raw.sessionId,
    workspaceId: raw.workspaceId,
    workspacePath: raw.workspacePath,
    status: raw.status as PeerDelegatedSessionState,
    createdAt: raw.createdAt,
    ...(title !== undefined ? { title } : {}),
  };
}

/** Validate and strip null/malformed optional fields from a remote delegated session status response. */
export function sanitizeDelegatedSessionStatus(raw: unknown): PeerDelegatedSessionStatusView | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.state !== "string" || !VALID_DELEGATED_STATES.has(raw.state as PeerDelegatedSessionState)) return null;
  if (typeof raw.updatedAt !== "string") return null;
  if (raw.pendingApprovals !== undefined && raw.pendingApprovals !== null && !Array.isArray(raw.pendingApprovals)) {
    return null;
  }
  const sessionId = optionalString(raw.sessionId);
  const workspaceId = optionalString(raw.workspaceId);
  const workspacePath = optionalString(raw.workspacePath);
  const title = optionalString(raw.title);
  const summary = optionalString(raw.summary);
  const lastAssistantText = optionalString(raw.lastAssistantText);
  const error = optionalString(raw.error);
  const pendingApprovals = Array.isArray(raw.pendingApprovals)
    ? raw.pendingApprovals.filter(isValidPendingApproval)
    : [];
  return {
    state: raw.state as PeerDelegatedSessionState,
    pendingApprovals,
    updatedAt: raw.updatedAt,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workspacePath !== undefined ? { workspacePath } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
    ...(raw.usage !== undefined && raw.usage !== null ? { usage: raw.usage } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export interface PeerAccessPolicy {
  /** Return false to suppress all remote peer access locally (e.g. master Remote Link switch is off). */
  isRemoteEnabled(): boolean | Promise<boolean>;
  /** Return true when a specific remote machine/peer is disabled locally. */
  isPeerDisabled(peer: { machineId?: string | null; nodeId?: string | null }): boolean | Promise<boolean>;
}

export interface PeerAdapterClientOptions {
  env?: NodeJS.ProcessEnv;
  /** Optional override path for loopback peer-adapter discovery JSON (`{ url, token }`). */
  discoveryPath?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Timeout for binary blob transfer requests (`fetchBlob` / `pushBlob`); defaults to `options.timeoutMs ?? 180_000`. */
  blobTimeoutMs?: number;
  /** Optional local access policy controlling master switch and per-machine enablement. */
  accessPolicy?: PeerAccessPolicy;
}

interface ResolvedEndpoint {
  baseUrl: string;
  token?: string;
}

function isLoopbackUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function defaultPeerAdapterDiscoveryPath(agentDir?: string): string {
  const root = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(root, "pi-web", "peer-adapter.json");
}

/**
 * Open, vendor-neutral loopback HTTP client for `PeerAdapterContract`.
 * Strictly inert (zero outbound calls) when neither `PI_PEER_ADAPTER_URL` nor a local
 * loopback discovery file is present.
 */
export class PeerAdapterClient implements PeerAdapterContract {
  private readonly env: NodeJS.ProcessEnv;
  private readonly discoveryPath: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly blobTimeoutMs: number;
  private readonly accessPolicy?: PeerAccessPolicy;

  constructor(options: PeerAdapterClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.discoveryPath = options.discoveryPath ?? this.env.PI_PEER_ADAPTER_FILE ?? defaultPeerAdapterDiscoveryPath(this.env.PI_CODING_AGENT_DIR);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.blobTimeoutMs = options.blobTimeoutMs ?? (options.timeoutMs ?? Math.max(this.timeoutMs, DEFAULT_BLOB_TIMEOUT_MS));
    this.accessPolicy = options.accessPolicy;
  }

  private async resolveEndpoint(): Promise<ResolvedEndpoint | null> {
    const envUrl = this.env.PI_PEER_ADAPTER_URL;
    if (typeof envUrl === "string" && envUrl.trim()) {
      const origin = isLoopbackUrl(envUrl);
      if (!origin) return null;
      const token = typeof this.env.PI_PEER_ADAPTER_TOKEN === "string" && this.env.PI_PEER_ADAPTER_TOKEN.trim()
        ? this.env.PI_PEER_ADAPTER_TOKEN.trim()
        : undefined;
      return { baseUrl: origin, ...(token ? { token } : {}) };
    }
    try {
      const raw = await readFile(this.discoveryPath, "utf8");
      const parsed = JSON.parse(raw) as { url?: unknown; token?: unknown };
      if (typeof parsed.url !== "string") return null;
      const origin = isLoopbackUrl(parsed.url);
      if (!origin) return null;
      const token = typeof parsed.token === "string" && parsed.token.trim() ? parsed.token.trim() : undefined;
      return { baseUrl: origin, ...(token ? { token } : {}) };
    } catch {
      return null;
    }
  }

  async isConfigured(): Promise<boolean> {
    if (this.accessPolicy && !(await this.accessPolicy.isRemoteEnabled())) {
      return false;
    }
    return (await this.resolveEndpoint()) !== null;
  }

  private async assertPeerAllowed(peerId: string): Promise<void> {
    if (!this.accessPolicy) return;
    if (!(await this.accessPolicy.isRemoteEnabled())) {
      throw new PeerAdapterClientError("peer_disabled", "Remote Link is disabled", { status: 403 });
    }
    if (await this.accessPolicy.isPeerDisabled({ machineId: peerId, nodeId: peerId })) {
      throw new PeerAdapterClientError("peer_disabled", "Remote machine is disabled", { status: 403 });
    }
  }

  private async request(path: string, init: RequestInit = {}, timeoutMs = this.timeoutMs): Promise<Response> {
    const endpoint = await this.resolveEndpoint();
    if (!endpoint) {
      throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
    }
    const headers = new Headers(init.headers);
    if (endpoint.token) headers.set("Authorization", `Bearer ${endpoint.token}`);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${endpoint.baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        const msg = await response.text().catch(() => response.statusText);
        const status = response.status >= 400 && response.status < 600 ? response.status : 502;
        let errorCode: string | undefined;
        let detail = msg;
        try {
          const parsed: unknown = JSON.parse(msg);
          if (isRecord(parsed)) {
            if (typeof parsed.errorCode === "string" && ERROR_CODE_RE.test(parsed.errorCode)) {
              errorCode = parsed.errorCode;
            }
            if (typeof parsed.error === "string" && parsed.error.trim()) {
              detail = parsed.error.trim();
            }
          }
        } catch {
          // Non-JSON error body; keep raw truncated text.
        }
        throw new PeerAdapterClientError(
          "peer_request_failed",
          `Peer adapter ${path} failed (${response.status}): ${detail.slice(0, 300)}`,
          { status, ...(errorCode !== undefined ? { errorCode } : {}) },
        );
      }
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  async listPeers(): Promise<PeerAdapterPeer[]> {
    if (!(await this.isConfigured())) return [];
    const res = await this.request("/peer-adapter/peers", { method: "GET" });
    const body = (await res.json()) as { peers?: PeerAdapterPeer[] } | PeerAdapterPeer[];
    const peers = Array.isArray(body) ? body : (Array.isArray(body?.peers) ? body.peers : []);
    if (!this.accessPolicy) return peers;
    const allowed: PeerAdapterPeer[] = [];
    for (const peer of peers) {
      const machineId = isRecord(peer) && typeof peer.machineId === "string" ? peer.machineId : null;
      if (await this.accessPolicy.isPeerDisabled({ machineId, nodeId: peer.nodeId })) continue;
      allowed.push(peer);
    }
    return allowed;
  }

  async fetchBlob(input: PeerAdapterBlobFetchInput): Promise<{ bytes: Uint8Array }> {
    if (!SHA256_RE.test(input.sha256)) {
      throw new HostedPluginError("invalid_input", "Invalid blob sha256", { status: 400 });
    }
    await this.assertPeerAllowed(input.peerId);
    const res = await this.request("/peer-adapter/blobs/fetch", {
      method: "POST",
      body: JSON.stringify(input),
    }, this.blobTimeoutMs);
    const declaredLength = Number(res.headers.get("content-length") ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PEER_BLOB_BYTES) {
      throw new HostedPluginError("file_too_large", `Fetched blob exceeds ${MAX_PEER_BLOB_BYTES} byte limit`, { status: 413 });
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_PEER_BLOB_BYTES) {
      throw new HostedPluginError("file_too_large", `Fetched blob exceeds ${MAX_PEER_BLOB_BYTES} byte limit`, { status: 413 });
    }
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== input.sha256) {
      throw new HostedPluginError("integrity_error", `Fetched blob sha256 mismatch (expected ${input.sha256}, got ${actual})`, { status: 422 });
    }
    return { bytes };
  }

  async checkBlobs(peerId: string, sha256s: string[]): Promise<PeerAdapterBlobCheckResult> {
    if (typeof peerId !== "string" || !peerId.trim()) {
      throw new HostedPluginError("invalid_input", "Invalid peerId", { status: 400 });
    }
    if (!Array.isArray(sha256s) || sha256s.length > MAX_BLOB_CHECK_BATCH) {
      throw new HostedPluginError("invalid_input", `Blob check batch must contain at most ${MAX_BLOB_CHECK_BATCH} digests`, { status: 400 });
    }
    for (const digest of sha256s) {
      if (typeof digest !== "string" || !SHA256_RE.test(digest)) {
        throw new HostedPluginError("invalid_input", "Invalid blob sha256", { status: 400 });
      }
    }
    await this.assertPeerAllowed(peerId);
    const res = await this.request("/peer-adapter/blobs/check", {
      method: "POST",
      body: JSON.stringify({ peerId, sha256s }),
    });
    const body: unknown = await res.json();
    if (
      !isRecord(body)
      || !Array.isArray(body.missing)
      || !body.missing.every((digest): digest is string => typeof digest === "string" && SHA256_RE.test(digest))
    ) {
      throw new PeerAdapterClientError(
        "peer_request_failed",
        "Peer adapter returned an invalid blob check payload",
        { status: 502 },
      );
    }
    return { missing: body.missing };
  }

  async pushBlob(input: PeerAdapterBlobPushInput): Promise<PeerAdapterBlobPushResult> {
    if (typeof input.peerId !== "string" || !input.peerId.trim()) {
      throw new HostedPluginError("invalid_input", "Invalid peerId", { status: 400 });
    }
    if (!SHA256_RE.test(input.sha256)) {
      throw new HostedPluginError("invalid_input", "Invalid blob sha256", { status: 400 });
    }
    if (input.bytes.byteLength > MAX_PEER_BLOB_BYTES) {
      throw new HostedPluginError("file_too_large", `Blob exceeds ${MAX_PEER_BLOB_BYTES} byte limit`, { status: 413 });
    }
    const actual = createHash("sha256").update(input.bytes).digest("hex");
    if (actual !== input.sha256) {
      throw new HostedPluginError("integrity_error", `Blob sha256 mismatch (expected ${input.sha256}, got ${actual})`, { status: 422 });
    }
    await this.assertPeerAllowed(input.peerId);
    const payload = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
    const res = await this.request("/peer-adapter/blobs/push", {
      method: "POST",
      headers: {
        "X-Peer-Id": input.peerId,
        "X-Blob-Sha256": input.sha256,
        "Content-Type": "application/octet-stream",
      },
      body: payload as unknown as BodyInit,
    }, this.blobTimeoutMs);
    const body: unknown = await res.json();
    if (
      !isRecord(body)
      || body.ok !== true
      || body.sha256 !== input.sha256
      || typeof body.bytes !== "number"
      || !Number.isSafeInteger(body.bytes)
      || body.bytes !== input.bytes.byteLength
    ) {
      throw new PeerAdapterClientError(
        "peer_request_failed",
        "Peer adapter returned an invalid blob push payload",
        { status: 502 },
      );
    }
    return { ok: true, sha256: input.sha256, bytes: body.bytes };
  }

  async dispatchJob(input: PeerAdapterJobDispatchInput): Promise<WorkflowJobView> {
    await this.assertPeerAllowed(input.peerId);
    const payload = {
      peerId: input.peerId,
      workspaceId: input.workspaceId,
      pluginId: input.pluginId,
      action: input.action,
      ...(input.params !== undefined ? { params: input.params } : {}),
      inputManifest: input.inputManifest,
      ...(input.remoteWorkspaceId !== undefined ? { remoteWorkspaceId: input.remoteWorkspaceId } : {}),
    };
    const res = await this.request("/peer-adapter/jobs/dispatch", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return (await res.json()) as WorkflowJobView;
  }

  async jobStatus(peerId: string, jobId: string): Promise<WorkflowJobView> {
    await this.assertPeerAllowed(peerId);
    const res = await this.request(`/peer-adapter/jobs/${encodeURIComponent(jobId)}?peerId=${encodeURIComponent(peerId)}`, {
      method: "GET",
    });
    return (await res.json()) as WorkflowJobView;
  }

  async cancelJob(peerId: string, jobId: string): Promise<WorkflowJobView> {
    await this.assertPeerAllowed(peerId);
    const res = await this.request(`/peer-adapter/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ peerId }),
    });
    return (await res.json()) as WorkflowJobView;
  }

  async resolveRemoteOpen(input: PeerAdapterRemoteOpenInput): Promise<PeerAdapterRemoteOpenResult> {
    await this.assertPeerAllowed(input.peerId);
    const res = await this.request("/peer-adapter/remote-open", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (await res.json()) as PeerAdapterRemoteOpenResult;
  }

  async fetchFleet(options?: { includeOffline?: boolean }): Promise<PeerFleetResponse> {
    if (!(await this.isConfigured())) {
      return { machines: [], syncedAt: null };
    }
    const query = options?.includeOffline === undefined
      ? ""
      : `?includeOffline=${options.includeOffline ? "true" : "false"}`;
    const res = await this.request(`/peer-adapter/fleet${query}`, { method: "GET" });
    const body = (await res.json()) as { machines?: unknown; syncedAt?: unknown };
    const rawMachines = Array.isArray(body?.machines)
      ? body.machines
          .map(sanitizePeerFleetMachine)
          .filter((machine): machine is PeerFleetMachineView => machine !== null)
      : [];
    const machines = this.accessPolicy
      ? (await Promise.all(
          rawMachines.map(async (machine) => (
            (await this.accessPolicy!.isPeerDisabled({ machineId: machine.machineId ?? null, nodeId: machine.nodeId }))
              ? null
              : machine
          )),
        )).filter((machine): machine is PeerFleetMachineView => machine !== null)
      : rawMachines;
    return {
      machines,
      syncedAt: typeof body?.syncedAt === "string" ? body.syncedAt : null,
    };
  }

  async openStage(input: PeerStageOpenInput): Promise<PeerStageOpenResult> {
    await this.assertPeerAllowed(input.peerId);
    const res = await this.request("/peer-adapter/stage-open", {
      method: "POST",
      body: JSON.stringify(input),
    });
    const result = (await res.json()) as PeerStageOpenResult;
    if (
      typeof result?.origin !== "string"
      || typeof result?.url !== "string"
      || !isLoopbackUrl(result.origin)
      || !isLoopbackUrl(result.url)
    ) {
      throw new HostedPluginError(
        "peer_request_failed",
        "Peer adapter stage-open returned a non-loopback URL or origin",
        { status: 502 },
      );
    }
    return result;
  }

  async delegateSession(input: PeerDelegatedSessionInput): Promise<PeerDelegatedSessionView> {
    await this.assertPeerAllowed(input.peerId);
    const payload = {
      peerId: input.peerId,
      prompt: input.prompt,
      fromMachineName: input.fromMachineName,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.workspacePath !== undefined ? { workspacePath: input.workspacePath } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
    };
    const res = await this.request("/peer-adapter/sessions/delegate", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const sanitized = sanitizeDelegatedSessionView(await res.json());
    if (!sanitized) {
      throw new PeerAdapterClientError(
        "peer_request_failed",
        "Peer adapter returned an invalid delegated session payload",
        { status: 502 },
      );
    }
    return sanitized;
  }

  async getDelegatedSessionStatus(peerId: string, sessionId: string): Promise<PeerDelegatedSessionStatusView> {
    await this.assertPeerAllowed(peerId);
    const res = await this.request(
      `/peer-adapter/sessions/${encodeURIComponent(sessionId)}?peerId=${encodeURIComponent(peerId)}`,
      { method: "GET" },
    );
    const sanitized = sanitizeDelegatedSessionStatus(await res.json());
    if (!sanitized) {
      throw new PeerAdapterClientError(
        "peer_request_failed",
        "Peer adapter returned an invalid delegated session status payload",
        { status: 502 },
      );
    }
    return sanitized;
  }

  async abortDelegatedSession(peerId: string, sessionId: string): Promise<{ ok: true; state: PeerDelegatedSessionState }> {
    await this.assertPeerAllowed(peerId);
    const res = await this.request(
      `/peer-adapter/sessions/${encodeURIComponent(sessionId)}/abort`,
      {
        method: "POST",
        body: JSON.stringify({ peerId }),
      },
    );
    const body: unknown = await res.json();
    if (
      !isRecord(body)
      || body.ok !== true
      || typeof body.state !== "string"
      || !VALID_DELEGATED_STATES.has(body.state as PeerDelegatedSessionState)
    ) {
      throw new PeerAdapterClientError(
        "peer_request_failed",
        "Peer adapter returned an invalid delegated session abort payload",
        { status: 502 },
      );
    }
    return { ok: true, state: body.state as PeerDelegatedSessionState };
  }

  async approveDelegatedSession(input: PeerSessionApproveInput): Promise<PeerSessionApproveResult> {
    await this.assertPeerAllowed(input.peerId);
    const payload = {
      peerId: input.peerId,
      approvalKind: input.approvalKind,
      requestId: input.requestId,
      allow: input.allow,
      ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
      ...(input.value !== undefined ? { value: input.value } : {}),
    };
    const res = await this.request(
      `/peer-adapter/sessions/${encodeURIComponent(input.sessionId)}/approve`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    const body: unknown = await res.json();
    if (!isRecord(body) || body.ok !== true) {
      throw new PeerAdapterClientError(
        "peer_request_failed",
        "Peer adapter returned an invalid delegated session approve payload",
        { status: 502 },
      );
    }
    return { ok: true };
  }
}
