import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, rm, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type { HostedScope } from "@chengzhiyi/pi-web-protocol";
import {
  DEFAULT_HEAVY_REMOTE_ASSET_BYTES,
  MAX_PEER_BLOB_BYTES,
  type PeerAdapterContract,
  type PeerAdapterPeer,
  type WorkflowJobDispatchInput,
  type WorkflowJobInputRef,
  type WorkflowJobOutputAsset,
  type WorkflowJobPosterPush,
  type WorkflowJobState,
  type WorkflowJobView,
} from "#contracts/workspace-assets.ts";
import type { WorkflowJobsPolicy } from "../plugins/hosted/catalog/plugin-policies.ts";
import { HostedPluginError, isMissing } from "../plugins/hosted/runtime/errors.ts";
import { inferAssetCategory, inferAssetMime, type WorkspaceAssetService } from "./workspace-asset-service.ts";

export const WORKFLOW_JOB_PREFIX = "wfjob_" as const;
const DEFAULT_JOB_TTL_MS = 60 * 60_000;
const DEFAULT_REMOTE_JOB_TTL_MS = 2 * 60 * 60_000;
const DEFAULT_ASYNC_POLL_INTERVAL_MS = 1_500;
const DEFAULT_ASYNC_MAX_RUN_MS = 30 * 60_000;
const DEFAULT_ASYNC_HEARTBEAT_TIMEOUT_MS = 60_000;
const MAX_BLOB_CHECK_BATCH = 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MANIFEST_REL_PATH = "assets/manifest.json";

function isTerminalState(state: WorkflowJobState): boolean {
  return state === "done" || state === "failed" || state === "cancelled";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Buffer(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function assertSafeStagingRelPath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new HostedPluginError("invalid_path", "Use a workspace-relative asset path", { status: 400 });
  }
  const normalized = raw.trim().replace(/\\/g, "/");
  if (
    !normalized
    || normalized.length > 4096
    || normalized.startsWith("/")
    || /[\x00-\x1f]/.test(normalized)
    || isAbsolute(normalized)
    || win32.isAbsolute(normalized)
  ) {
    throw new HostedPluginError("invalid_path", "Use a workspace-relative asset path", { status: 400 });
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new HostedPluginError("invalid_path", "Workspace asset path traversal is forbidden", { status: 400 });
    }
    if (part.startsWith(".")) {
      throw new HostedPluginError("invalid_path", "Hidden workspace paths are not allowed", { status: 403 });
    }
  }
  const safe = parts.join("/");
  if (safe === MANIFEST_REL_PATH) {
    throw new HostedPluginError("invalid_path", "Cannot stage directly over assets/manifest.json", { status: 403 });
  }
  return safe;
}

async function assertSafeWritePath(root: string, safePath: string): Promise<{ dest: string; exists: boolean }> {
  const dest = resolve(root, safePath);
  const rel = relative(root, dest);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new HostedPluginError("invalid_path", "Staged input path escapes target directory", { status: 403 });
  }
  let current = root;
  const parts = rel.split(sep);
  let exists = false;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if (isMissing(error)) break;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new HostedPluginError("invalid_path", "Symlinks are forbidden in staged paths", { status: 403 });
    }
    if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile()) {
      throw new HostedPluginError(
        "invalid_path",
        i < parts.length - 1
          ? "Staged input parent path must be a directory"
          : "Staged input path must resolve to a regular file",
        { status: 403 },
      );
    }
    if (i === parts.length - 1) exists = true;
  }
  return { dest, exists };
}

async function writeConfinedStagedFile(
  root: string,
  dest: string,
  bytes: Buffer,
  options: { exclusive?: boolean } = {},
): Promise<void> {
  const parentDir = dirname(dest);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });
  const realParent = await realpath(parentDir);
  if (realParent !== root && !realParent.startsWith(`${root}${sep}`)) {
    throw new HostedPluginError("invalid_path", "Staged input path escapes target directory", { status: 403 });
  }
  if (options.exclusive) {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(dest, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
      throw error;
    }
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close().catch(() => {});
    }
    return;
  }
  const tmp = join(realParent, `.stage-${randomUUID()}.tmp`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tmp, dest);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>(resolveSleep => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolveSleep(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function isWorkflowJobId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(WORKFLOW_JOB_PREFIX);
}

export interface WorkflowJobServiceOptions {
  assets: WorkspaceAssetService;
  /** Checks whether `pluginId` + `action` is an approved action/tool in the host's reviewed policy. */
  isAllowedAction(pluginId: string, action: string): boolean;
  /** Invokes a hosted plugin action/tool locally on this host. */
  invokePluginAction(
    pluginId: string,
    scope: HostedScope,
    action: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
  /** Optional open Peer Adapter client for remote peer discovery & job delegation (undefined = pure local mode). */
  peerAdapter?: PeerAdapterContract;
  /** Retention window for completed/failed/cancelled jobs before eviction from memory (default: 60 minutes). */
  jobTtlMs?: number;
  /** Host-owned root directory for isolated remote job staging (`<remoteJobsRoot>/<jobId>/`). */
  remoteJobsRoot?: string;
  /** Retention window before cleaning up isolated remote job staging directories after terminal state (default: 2 hours). */
  remoteJobTtlMs?: number;
  /** Threshold below/at which remote outputs auto-materialize to local workspace disk (default: 50 MiB). */
  heavyAssetThresholdBytes?: number;
  /** Hostname recorded as `sourceNode` on jobs dispatched from this machine. */
  localHostname?: string;
  /** Poll interval for async long-running workflow jobs (default: 1500 ms). */
  asyncPollIntervalMs?: number;
  /** Resolves a registered workspace by id when a remote job specifies `remoteWorkspaceId`. */
  resolveRegisteredWorkspace?(workspaceId: string): { id: string; path: string } | null;
  /** Looks up reviewed `workflowJobs` policy for a plugin (async handle polling/cancel & runtime/heartbeat limits). */
  workflowJobPolicy?(pluginId: string): WorkflowJobsPolicy | undefined;
}

interface TrackedJob {
  view: WorkflowJobView;
  scope: HostedScope;
  cwd: string;
  workspaceId: string;
  abort?: AbortController;
  remotePeerId?: string;
  remoteJobId?: string;
  stagingDir?: string;
  publishOutputsToRemoteCas?: boolean;
  folder?: string;
  asyncJobId?: string;
  asyncCancelAction?: string;
  asyncCancelSent?: boolean;
  postersIngested?: boolean;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  stagingCleanupTimer?: ReturnType<typeof setTimeout>;
}

interface ParsedAsyncPayload {
  asyncJobId?: string;
  state?: WorkflowJobState | "timed_out";
  progress?: string;
  progressPercent?: number;
  stageLabel?: string;
  heartbeatAt?: number;
  error?: string;
}

function readField(result: unknown, key: string): unknown {
  if (!isRecord(result)) return undefined;
  if (result[key] !== undefined) return result[key];
  if (isRecord(result.details) && result.details[key] !== undefined) return result.details[key];
  return undefined;
}

function parseAsyncPayload(result: unknown): ParsedAsyncPayload {
  if (!isRecord(result)) return {};
  const rawAsyncJobId = readField(result, "asyncJobId");
  const asyncJobId = typeof rawAsyncJobId === "string" && rawAsyncJobId.trim() ? rawAsyncJobId.trim() : undefined;
  const rawState = readField(result, "state");
  const state = (
    rawState === "queued"
    || rawState === "running"
    || rawState === "done"
    || rawState === "failed"
    || rawState === "cancelled"
    || rawState === "timed_out"
  ) ? rawState : undefined;
  const rawProgress = readField(result, "progress");
  const progress = typeof rawProgress === "string" ? rawProgress : undefined;
  const rawPercent = readField(result, "progressPercent");
  const progressPercent = typeof rawPercent === "number" && Number.isFinite(rawPercent)
    ? Math.min(Math.max(rawPercent, 0), 100)
    : undefined;
  const rawStage = readField(result, "stageLabel");
  const stageLabel = typeof rawStage === "string" && rawStage.trim() ? rawStage.trim() : undefined;
  const rawHeartbeat = readField(result, "heartbeatAt");
  const heartbeatAt = typeof rawHeartbeat === "number" && Number.isFinite(rawHeartbeat) && rawHeartbeat > 0
    ? rawHeartbeat
    : undefined;
  const rawError = readField(result, "error");
  const error = typeof rawError === "string" && rawError.trim() ? rawError.trim() : undefined;
  return { asyncJobId, state, progress, progressPercent, stageLabel, heartbeatAt, error };
}

function extractOutputPaths(result: unknown): string[] {
  if (!isRecord(result)) return [];
  const sources: Record<string, unknown>[] = [result];
  if (isRecord(result.details)) sources.push(result.details);
  const paths = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() && !value.startsWith("/") && !value.includes("..")) {
      paths.add(value.trim());
    }
  };
  for (const obj of sources) {
    if (Array.isArray(obj.outputPaths)) for (const p of obj.outputPaths) add(p);
    if (Array.isArray(obj.files)) for (const p of obj.files) add(p);
    add(obj.outputPath);
    add(obj.path);
  }
  return [...paths];
}

function extractPosters(result: unknown): WorkflowJobPosterPush[] {
  if (!isRecord(result)) return [];
  const raw = Array.isArray(result.posters)
    ? result.posters
    : (isRecord(result.details) && Array.isArray(result.details.posters) ? result.details.posters : null);
  if (!raw) return [];
  const out: WorkflowJobPosterPush[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (
      typeof item.path === "string" && typeof item.sha256 === "string"
      && (item.mime === "image/webp" || item.mime === "image/png")
      && typeof item.dataBase64 === "string"
      && typeof item.width === "number" && typeof item.height === "number"
    ) {
      out.push({
        path: item.path,
        sha256: item.sha256,
        mime: item.mime,
        dataBase64: item.dataBase64,
        width: item.width,
        height: item.height,
      });
    }
  }
  return out;
}

/**
 * Plugin-agnostic deterministic workflow job dispatcher (`workflow.jobs` capability).
 * Runs local plugin actions directly (bypassing LLM orchestration), supports isolated remote
 * job staging and async long-running handles, and—when an optional `PeerAdapterContract` is
 * attached—delegates `targetNode !== "local"` jobs with incremental input push and verified
 * output materialization.
 */
export class WorkflowJobService {
  private readonly options: WorkflowJobServiceOptions;
  private readonly jobs = new Map<string, TrackedJob>();
  private readonly materializingKeys = new Set<string>();
  private readonly materializingPromises = new Map<string, Promise<void>>();
  private readonly jobTtlMs: number;
  private readonly remoteJobTtlMs: number;
  private readonly heavyAssetThresholdBytes: number;
  private readonly localHostname: string;
  private readonly asyncPollIntervalMs: number;
  private peerAdapter?: PeerAdapterContract;

  constructor(options: WorkflowJobServiceOptions) {
    this.options = options;
    this.jobTtlMs = options.jobTtlMs ?? DEFAULT_JOB_TTL_MS;
    this.remoteJobTtlMs = options.remoteJobTtlMs ?? DEFAULT_REMOTE_JOB_TTL_MS;
    this.heavyAssetThresholdBytes = options.heavyAssetThresholdBytes ?? DEFAULT_HEAVY_REMOTE_ASSET_BYTES;
    this.localHostname = options.localHostname?.trim() || hostname() || "local";
    this.asyncPollIntervalMs = options.asyncPollIntervalMs ?? DEFAULT_ASYNC_POLL_INTERVAL_MS;
    this.peerAdapter = options.peerAdapter;
  }

  private scheduleCleanupIfTerminal(tracked: TrackedJob): void {
    if (!isTerminalState(tracked.view.state)) return;
    if (!tracked.cleanupTimer) {
      const timer = setTimeout(() => {
        if (this.jobs.get(tracked.view.jobId) === tracked) {
          this.jobs.delete(tracked.view.jobId);
        }
      }, this.jobTtlMs);
      timer.unref();
      tracked.cleanupTimer = timer;
    }
    if (tracked.stagingDir && !tracked.stagingCleanupTimer) {
      const dirToRemove = tracked.stagingDir;
      const timer = setTimeout(() => {
        void rm(dirToRemove, { recursive: true, force: true }).catch(() => {});
      }, this.remoteJobTtlMs);
      timer.unref();
      tracked.stagingCleanupTimer = timer;
    }
  }

  setPeerAdapter(adapter: PeerAdapterContract | undefined): void {
    this.peerAdapter = adapter;
  }

  list(): WorkflowJobView[] {
    return [...this.jobs.values()]
      .map(tracked => structuredClone(tracked.view))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  async listPeers(): Promise<PeerAdapterPeer[]> {
    const localPeer: PeerAdapterPeer = {
      nodeId: "local",
      name: this.localHostname || "This Machine",
      online: true,
      local: true,
      os: process.platform,
      arch: process.arch,
      tags: [process.platform, process.arch, "local"],
      linkType: "local",
      rttMs: 0,
    };
    if (!this.peerAdapter || !(await this.peerAdapter.isConfigured())) {
      return [localPeer];
    }
    try {
      const remote = await this.peerAdapter.listPeers();
      const filtered = remote.filter(p => p.nodeId !== "local");
      return [localPeer, ...filtered];
    } catch {
      return [localPeer];
    }
  }

  private async pushMissingInputs(
    scope: HostedScope,
    peerId: string,
    inputs: readonly WorkflowJobInputRef[],
  ): Promise<void> {
    if (!inputs.length || !this.peerAdapter?.checkBlobs || !this.peerAdapter?.pushBlob) return;
    const hashToPath = new Map<string, string>();
    const uniqueHashes: string[] = [];
    for (const ref of inputs) {
      if (!ref || typeof ref.sha256 !== "string" || !SHA256_RE.test(ref.sha256)) {
        throw new HostedPluginError("invalid_input", "Workflow job input requires a valid sha256 digest", { status: 400 });
      }
      if (!hashToPath.has(ref.sha256)) {
        hashToPath.set(ref.sha256, typeof ref.path === "string" ? ref.path : "");
        uniqueHashes.push(ref.sha256);
      }
    }
    if (!uniqueHashes.length) return;
    const missingUnique = new Set<string>();
    for (let offset = 0; offset < uniqueHashes.length; offset += MAX_BLOB_CHECK_BATCH) {
      const batch = uniqueHashes.slice(offset, offset + MAX_BLOB_CHECK_BATCH);
      const { missing } = await this.peerAdapter.checkBlobs(peerId, batch);
      for (const hash of missing) {
        if (hashToPath.has(hash)) missingUnique.add(hash);
      }
    }
    for (const hash of missingUnique) {
      const hintPath = hashToPath.get(hash) || undefined;
      const bytes = await this.options.assets.readLocalBlob(scope.cwd, hash, hintPath);
      if (!bytes) {
        throw new HostedPluginError("not_found", `Local input blob not found for sha256 ${hash}`, { status: 404 });
      }
      await this.peerAdapter.pushBlob({ peerId, sha256: hash, bytes });
    }
  }

  async dispatch(scope: HostedScope, _callerPluginId: string, input: WorkflowJobDispatchInput): Promise<WorkflowJobView> {
    if (!input || typeof input.pluginId !== "string" || !input.pluginId.trim() || typeof input.action !== "string" || !input.action.trim()) {
      throw new HostedPluginError("invalid_input", "Workflow job requires pluginId and action", { status: 400 });
    }
    const targetNode = typeof input.targetNode === "string" && input.targetNode.trim() ? input.targetNode.trim() : "local";
    const params = isRecord(input.params) ? input.params : {};
    const inputs = Array.isArray(input.inputs) ? input.inputs : [];
    const remoteWorkspaceId = typeof input.remoteWorkspaceId === "string" && input.remoteWorkspaceId.trim()
      ? input.remoteWorkspaceId.trim()
      : undefined;

    // Remote delegation path (only when targetNode !== "local" and Peer Adapter is configured)
    if (targetNode !== "local") {
      if (!this.peerAdapter || !(await this.peerAdapter.isConfigured())) {
        throw new HostedPluginError("peer_unavailable", "No peer adapter is configured for remote execution", { status: 503 });
      }
      await this.pushMissingInputs(scope, targetNode, inputs);
      const remoteView = await this.peerAdapter.dispatchJob({
        peerId: targetNode,
        workspaceId: scope.workspaceId,
        ...(remoteWorkspaceId ? { remoteWorkspaceId } : {}),
        pluginId: input.pluginId,
        action: input.action,
        params,
        inputManifest: inputs,
      });
      const remoteJobId = remoteView.jobId;
      const jobId = isWorkflowJobId(remoteJobId) ? remoteJobId : `${WORKFLOW_JOB_PREFIX}${remoteJobId}`;
      const view: WorkflowJobView = {
        ...remoteView,
        jobId,
        targetNode,
        sourceNode: this.localHostname,
      };
      const tracked: TrackedJob = {
        view,
        scope,
        cwd: scope.cwd,
        workspaceId: scope.workspaceId,
        remotePeerId: targetNode,
        remoteJobId,
      };
      this.jobs.set(jobId, tracked);
      await this.ingestRemoteCompletion(tracked);
      this.scheduleCleanupIfTerminal(tracked);
      return structuredClone(tracked.view);
    }

    // Local deterministic execution path
    if (!this.options.isAllowedAction(input.pluginId, input.action)) {
      throw new HostedPluginError("action_denied", `Action ${input.pluginId}/${input.action} is not reviewed for workflow jobs`, { status: 403 });
    }

    const jobId = `${WORKFLOW_JOB_PREFIX}${randomUUID()}`;
    return this.startLocalJob({
      jobId,
      scope,
      pluginId: input.pluginId,
      action: input.action,
      params,
      publishOutputsToRemoteCas: false,
    });
  }

  /**
   * Executes an incoming remote workflow job on this host without requiring an active UI session
   * or `scheduledScope()`. When `remoteWorkspaceId` is omitted, stages inputs inside an isolated
   * `${remoteJobsRoot}/<jobId>/` directory with automatic TTL GC; when specified, strictly
   * enforces `resolveRegisteredWorkspace` whitelist (`403 unregistered_workspace`).
   */
  async dispatchRemoteIncoming(input: WorkflowJobDispatchInput): Promise<WorkflowJobView> {
    if (!input || typeof input.pluginId !== "string" || !input.pluginId.trim() || typeof input.action !== "string" || !input.action.trim()) {
      throw new HostedPluginError("invalid_input", "Workflow job requires pluginId and action", { status: 400 });
    }
    if (typeof input.targetNode === "string" && input.targetNode.trim() && input.targetNode.trim() !== "local") {
      throw new HostedPluginError("invalid_input", "Remote incoming workflow jobs must execute locally", { status: 400 });
    }
    if (!this.options.isAllowedAction(input.pluginId, input.action)) {
      throw new HostedPluginError("action_denied", `Action ${input.pluginId}/${input.action} is not reviewed for workflow jobs`, { status: 403 });
    }
    const params = isRecord(input.params) ? input.params : {};
    const inputs = Array.isArray(input.inputs) ? input.inputs : [];
    const remoteWorkspaceId = typeof input.remoteWorkspaceId === "string" && input.remoteWorkspaceId.trim()
      ? input.remoteWorkspaceId.trim()
      : undefined;

    const jobId = `${WORKFLOW_JOB_PREFIX}${randomUUID()}`;

    if (remoteWorkspaceId) {
      const workspace = this.options.resolveRegisteredWorkspace?.(remoteWorkspaceId) ?? null;
      if (!workspace || !workspace.path) {
        throw new HostedPluginError("unregistered_workspace", "Remote workspace is not registered on this host", { status: 403 });
      }
      let canonicalCwd: string;
      try {
        canonicalCwd = await realpath(workspace.path);
      } catch {
        throw new HostedPluginError("unregistered_workspace", "Remote workspace directory is unavailable", { status: 403 });
      }
      for (const ref of inputs) {
        const safePath = assertSafeStagingRelPath(ref?.path);
        if (typeof ref?.sha256 !== "string" || !SHA256_RE.test(ref.sha256)) {
          throw new HostedPluginError("invalid_input", "Invalid input sha256 digest", { status: 400 });
        }
        const { dest, exists } = await assertSafeWritePath(canonicalCwd, safePath);
        if (exists) continue; // Never silently overwrite existing files in a registered workspace.
        const bytes = await this.options.assets.readRemoteJobBlob(ref.sha256);
        if (!bytes) continue;
        if (sha256Buffer(bytes) !== ref.sha256) {
          throw new HostedPluginError("integrity_error", "Remote job input blob sha256 digest mismatch", { status: 422 });
        }
        await writeConfinedStagedFile(canonicalCwd, dest, bytes, { exclusive: true });
      }
      const scope: HostedScope = { sessionId: jobId, workspaceId: workspace.id, cwd: canonicalCwd };
      return this.startLocalJob({
        jobId,
        scope,
        pluginId: input.pluginId,
        action: input.action,
        params,
        publishOutputsToRemoteCas: true,
      });
    }

    if (!this.options.remoteJobsRoot) {
      throw new HostedPluginError("hosted_unavailable", "Remote job staging root is not configured", { status: 503 });
    }
    const rawStagingDir = join(this.options.remoteJobsRoot, jobId);
    await mkdir(rawStagingDir, { recursive: true, mode: 0o700 });
    try {
      const stagingDir = await realpath(rawStagingDir);
      for (const ref of inputs) {
        const safePath = assertSafeStagingRelPath(ref?.path);
        if (typeof ref?.sha256 !== "string" || !SHA256_RE.test(ref.sha256)) {
          throw new HostedPluginError("invalid_input", "Invalid input sha256 digest", { status: 400 });
        }
        const { dest } = await assertSafeWritePath(stagingDir, safePath);
        const bytes = await this.options.assets.readRemoteJobBlob(ref.sha256);
        if (!bytes) {
          throw new HostedPluginError("not_found", `Remote job input blob not found: ${ref.sha256}`, { status: 404 });
        }
        if (sha256Buffer(bytes) !== ref.sha256) {
          throw new HostedPluginError("integrity_error", "Remote job input blob sha256 digest mismatch", { status: 422 });
        }
        await writeConfinedStagedFile(stagingDir, dest, bytes);
      }
      const scope: HostedScope = { sessionId: jobId, workspaceId: "remote-job", cwd: stagingDir };
      return this.startLocalJob({
        jobId,
        scope,
        pluginId: input.pluginId,
        action: input.action,
        params,
        stagingDir,
        publishOutputsToRemoteCas: true,
      });
    } catch (error) {
      await rm(rawStagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private startLocalJob(config: {
    jobId: string;
    scope: HostedScope;
    pluginId: string;
    action: string;
    params: Record<string, unknown>;
    stagingDir?: string;
    publishOutputsToRemoteCas: boolean;
  }): WorkflowJobView {
    const abort = new AbortController();
    const view: WorkflowJobView = {
      jobId: config.jobId,
      pluginId: config.pluginId,
      action: config.action,
      targetNode: "local",
      sourceNode: this.localHostname,
      state: "running",
      progress: "Starting",
      startedAt: Date.now(),
      endedAt: null,
    };
    const tracked: TrackedJob = {
      view,
      scope: config.scope,
      cwd: config.scope.cwd,
      workspaceId: config.scope.workspaceId,
      abort,
      ...(config.stagingDir ? { stagingDir: config.stagingDir } : {}),
      publishOutputsToRemoteCas: config.publishOutputsToRemoteCas,
      ...(typeof config.params.folder === "string" ? { folder: config.params.folder } : {}),
    };
    this.jobs.set(config.jobId, tracked);

    void this.runLocal(tracked, config.scope, config.params, abort.signal);
    return structuredClone(view);
  }

  private async invokeAsyncCancel(tracked: TrackedJob): Promise<void> {
    if (!tracked.asyncJobId || tracked.asyncCancelSent) return;
    tracked.asyncCancelSent = true;
    const cancelAction = tracked.asyncCancelAction ?? "cancel_job";
    const cancelParams: Record<string, unknown> = {
      jobId: tracked.asyncJobId,
      ...(tracked.folder !== undefined ? { folder: tracked.folder } : {}),
    };
    try {
      await this.options.invokePluginAction(
        tracked.view.pluginId,
        tracked.scope,
        cancelAction,
        cancelParams,
        AbortSignal.timeout(5_000),
      );
    } catch {
      /* Best-effort cancel notification to plugin runtime. */
    }
  }

  private isCancelled(tracked: TrackedJob): boolean {
    return tracked.view.state === "cancelled";
  }

  private async runLocal(
    tracked: TrackedJob,
    scope: HostedScope,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const wfPolicy = this.options.workflowJobPolicy?.(tracked.view.pluginId);
      const isReviewedAsync = Boolean(wfPolicy?.actions.includes(tracked.view.action));
      const invokeParams = isReviewedAsync
        ? { ...params, _workflowJob: { jobId: tracked.view.jobId, async: true } }
        : params;

      let finalResult = await this.options.invokePluginAction(
        tracked.view.pluginId,
        scope,
        tracked.view.action,
        invokeParams,
        signal,
      );
      if (signal.aborted || this.isCancelled(tracked)) return;

      const initial = parseAsyncPayload(finalResult);
      if (initial.asyncJobId) {
        tracked.asyncJobId = initial.asyncJobId;
        tracked.asyncCancelAction = wfPolicy?.cancelAction ?? "cancel_job";
        const statusAction = wfPolicy?.statusAction ?? "job";
        const maxRunMs = wfPolicy?.maxRunMs ?? DEFAULT_ASYNC_MAX_RUN_MS;
        const heartbeatTimeoutMs = wfPolicy?.heartbeatTimeoutMs ?? DEFAULT_ASYNC_HEARTBEAT_TIMEOUT_MS;

        let lastHeartbeatWallMs = Date.now();
        let lastPluginHeartbeatAt = initial.heartbeatAt ?? null;
        if (initial.progress !== undefined) tracked.view.progress = initial.progress;
        if (initial.progressPercent !== undefined) tracked.view.progressPercent = initial.progressPercent;
        if (initial.stageLabel !== undefined) tracked.view.stageLabel = initial.stageLabel;
        tracked.view.heartbeatAt = initial.heartbeatAt ?? lastHeartbeatWallMs;

        let lastProgress = tracked.view.progress;
        let lastProgressPercent = tracked.view.progressPercent ?? null;
        let lastStageLabel = tracked.view.stageLabel ?? null;

        if (initial.state === "failed" || initial.state === "timed_out") {
          tracked.view.state = "failed";
          tracked.view.progress = "Failed";
          tracked.view.endedAt = Date.now();
          tracked.view.error = initial.error ?? "Workflow job failed";
          return;
        }
        if (initial.state === "cancelled") {
          tracked.view.state = "cancelled";
          tracked.view.progress = "Cancelled";
          tracked.view.endedAt = Date.now();
          return;
        }

        if (initial.state !== "done") {
          const pollWaitMs = Math.max(10, Math.min(this.asyncPollIntervalMs, heartbeatTimeoutMs));
          while (!signal.aborted && !this.isCancelled(tracked)) {
            const beforeSleepNow = Date.now();
            if (beforeSleepNow - tracked.view.startedAt > maxRunMs) {
              tracked.view.state = "failed";
              tracked.view.progress = "Failed";
              tracked.view.endedAt = beforeSleepNow;
              tracked.view.error = "Workflow job exceeded max runtime";
              await this.invokeAsyncCancel(tracked);
              return;
            }
            if (beforeSleepNow - lastHeartbeatWallMs > heartbeatTimeoutMs) {
              tracked.view.state = "failed";
              tracked.view.progress = "Failed";
              tracked.view.endedAt = beforeSleepNow;
              tracked.view.error = "Workflow job heartbeat stalled";
              await this.invokeAsyncCancel(tracked);
              return;
            }

            const slept = await sleepWithSignal(pollWaitMs, signal);
            if (!slept || signal.aborted || this.isCancelled(tracked)) return;

            const statusParams: Record<string, unknown> = {
              jobId: tracked.asyncJobId,
              ...(tracked.folder !== undefined ? { folder: tracked.folder } : {}),
            };
            const pollResult = await this.options.invokePluginAction(
              tracked.view.pluginId,
              scope,
              statusAction,
              statusParams,
              signal,
            );
            if (signal.aborted || this.isCancelled(tracked)) return;

            const polled = parseAsyncPayload(pollResult);
            if (polled.progress !== undefined) tracked.view.progress = polled.progress;
            if (polled.progressPercent !== undefined) tracked.view.progressPercent = polled.progressPercent;
            if (polled.stageLabel !== undefined) tracked.view.stageLabel = polled.stageLabel;

            if (polled.state === "done") {
              finalResult = pollResult;
              break;
            }
            if (polled.state === "failed" || polled.state === "timed_out") {
              tracked.view.state = "failed";
              tracked.view.progress = "Failed";
              tracked.view.endedAt = Date.now();
              tracked.view.error = polled.error ?? "Workflow job failed";
              return;
            }
            if (polled.state === "cancelled") {
              tracked.view.state = "cancelled";
              tracked.view.progress = "Cancelled";
              tracked.view.endedAt = Date.now();
              return;
            }

            const now = Date.now();
            const heartbeatAdvanced = polled.heartbeatAt !== undefined
              && (lastPluginHeartbeatAt === null || polled.heartbeatAt > lastPluginHeartbeatAt);
            const progressChanged = (polled.progress !== undefined && polled.progress !== lastProgress)
              || (polled.progressPercent !== undefined && polled.progressPercent !== lastProgressPercent)
              || (polled.stageLabel !== undefined && polled.stageLabel !== lastStageLabel);
            if (heartbeatAdvanced || progressChanged) {
              lastHeartbeatWallMs = now;
              if (polled.heartbeatAt !== undefined) lastPluginHeartbeatAt = polled.heartbeatAt;
              tracked.view.heartbeatAt = polled.heartbeatAt ?? now;
            }
            lastProgress = tracked.view.progress;
            lastProgressPercent = tracked.view.progressPercent ?? null;
            lastStageLabel = tracked.view.stageLabel ?? null;

            if (now - tracked.view.startedAt > maxRunMs) {
              tracked.view.state = "failed";
              tracked.view.progress = "Failed";
              tracked.view.endedAt = now;
              tracked.view.error = "Workflow job exceeded max runtime";
              await this.invokeAsyncCancel(tracked);
              return;
            }
            if (now - lastHeartbeatWallMs > heartbeatTimeoutMs) {
              tracked.view.state = "failed";
              tracked.view.progress = "Failed";
              tracked.view.endedAt = now;
              tracked.view.error = "Workflow job heartbeat stalled";
              await this.invokeAsyncCancel(tracked);
              return;
            }
          }
          if (signal.aborted || this.isCancelled(tracked)) return;
        }
      }

      const outputPaths = extractOutputPaths(finalResult);
      const outputAssets: WorkflowJobOutputAsset[] = [];
      for (const relPath of outputPaths) {
        if (signal.aborted || this.isCancelled(tracked)) return;
        const entry = await this.options.assets.recordFileChange(scope.cwd, scope.workspaceId, relPath).catch(() => null);
        if (signal.aborted || this.isCancelled(tracked)) return;
        if (entry) {
          outputAssets.push({ path: entry.path, sha256: entry.sha256, bytes: entry.bytes });
          if (tracked.publishOutputsToRemoteCas && this.options.assets.hasRemoteCas && entry.bytes <= MAX_PEER_BLOB_BYTES) {
            const bytes = await this.options.assets.readLocalBlob(scope.cwd, entry.sha256, entry.path).catch(() => null);
            if (signal.aborted || this.isCancelled(tracked)) return;
            if (bytes) {
              await this.options.assets.putRemoteJobBlob(entry.sha256, bytes).catch(() => {});
            }
          }
        }
      }
      const posters = extractPosters(finalResult);
      for (const poster of posters) {
        if (signal.aborted || this.isCancelled(tracked)) return;
        await this.options.assets.reportPoster(scope.cwd, scope.workspaceId, poster).catch(() => {});
      }
      if (signal.aborted || this.isCancelled(tracked)) return;
      tracked.view.state = "done";
      tracked.view.progress = "Done";
      tracked.view.progressPercent = 100;
      tracked.view.endedAt = Date.now();
      tracked.view.outputAssets = outputAssets;
      if (posters.length) tracked.view.posters = posters;
      tracked.view.result = finalResult;
    } catch (error) {
      if (signal.aborted || tracked.view.state === "cancelled") {
        tracked.view.state = "cancelled";
        tracked.view.progress = "Cancelled";
        tracked.view.endedAt = tracked.view.endedAt ?? Date.now();
        return;
      }
      tracked.view.state = "failed";
      tracked.view.progress = "Failed";
      tracked.view.endedAt = Date.now();
      tracked.view.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.scheduleCleanupIfTerminal(tracked);
    }
  }

  private async materializeSingleOutput(
    tracked: TrackedJob,
    out: WorkflowJobOutputAsset,
    rethrow: boolean,
  ): Promise<void> {
    const peerId = tracked.remotePeerId;
    if (!peerId || !this.peerAdapter) return;
    tracked.view.materialization ??= {};
    if (tracked.view.materialization[out.path]?.state === "materialized") return;

    const key = `${tracked.view.jobId}\0${out.path}`;
    const existingPromise = this.materializingPromises.get(key);
    if (existingPromise) {
      await existingPromise;
      return;
    }

    let task: Promise<void> | undefined;
    task = (async () => {
      this.materializingKeys.add(key);
      tracked.view.materialization ??= {};
      tracked.view.materialization[out.path] = {
        state: "materializing",
        sha256: out.sha256,
        bytes: out.bytes,
      };
      try {
        const fetched = await this.peerAdapter!.fetchBlob({
          peerId,
          sha256: out.sha256,
          hintPath: out.path,
          workspaceId: tracked.workspaceId,
        });
        const mat = await this.options.assets.materializeRemoteAsset(tracked.cwd, tracked.workspaceId, {
          path: out.path,
          sha256: out.sha256,
          ownerNode: peerId,
          jobId: tracked.view.jobId,
          data: Buffer.from(fetched.bytes),
        });
        tracked.view.materialization![out.path] = {
          state: "materialized",
          localPath: mat.localPath,
          sha256: mat.sha256,
          bytes: mat.bytes,
          conflictRenamed: mat.conflictRenamed,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        tracked.view.materialization![out.path] = {
          state: "failed",
          sha256: out.sha256,
          bytes: out.bytes,
          error: message,
        };
        const existingAsset = await this.options.assets.stat(tracked.cwd, tracked.workspaceId, { path: out.path }).catch(() => null);
        if (!existingAsset) {
          await this.options.assets.upsertRemoteAsset(tracked.cwd, tracked.workspaceId, {
            path: out.path,
            title: out.path.split("/").at(-1) ?? out.path,
            category: inferAssetCategory(out.path),
            mime: inferAssetMime(out.path),
            bytes: out.bytes,
            sha256: out.sha256,
            origin: { kind: "remote", ownerNode: peerId, sourceUri: null },
          }).catch(() => {});
        }
        if (rethrow) throw error;
      } finally {
        this.materializingKeys.delete(key);
        if (this.materializingPromises.get(key) === task) {
          this.materializingPromises.delete(key);
        }
      }
    })();

    this.materializingPromises.set(key, task);
    await task;
  }

  private async ingestRemoteCompletion(tracked: TrackedJob): Promise<void> {
    const view = tracked.view;
    const peerId = tracked.remotePeerId;
    if (view.state !== "done" || !peerId) return;

    const outputs = view.outputAssets ?? [];
    if (outputs.length > 0) {
      view.materialization ??= {};
    }

    for (const out of outputs) {
      const existing = view.materialization?.[out.path];
      if (
        existing?.state === "materialized"
        || existing?.state === "remote_only"
        || existing?.state === "materializing"
      ) {
        continue;
      }

      if (out.bytes <= this.heavyAssetThresholdBytes) {
        await this.materializeSingleOutput(tracked, out, false);
      } else {
        view.materialization![out.path] = {
          state: "remote_only",
          sha256: out.sha256,
          bytes: out.bytes,
        };
        await this.options.assets.upsertRemoteAsset(tracked.cwd, tracked.workspaceId, {
          path: out.path,
          title: out.path.split("/").at(-1) ?? out.path,
          category: inferAssetCategory(out.path),
          mime: inferAssetMime(out.path),
          bytes: out.bytes,
          sha256: out.sha256,
          origin: { kind: "remote", ownerNode: peerId, sourceUri: null },
        }).catch(() => {});
      }
    }

    // Level 4 eager poster warm-up: attach pushed posters once per job once target paths are settled.
    if (!tracked.postersIngested && (view.posters?.length ?? 0) > 0) {
      const hasPendingPosterTarget = view.posters!.some(
        poster => view.materialization?.[poster.path]?.state === "materializing",
      );
      if (!hasPendingPosterTarget) {
        tracked.postersIngested = true;
        for (const poster of view.posters!) {
          const matLocalPath = view.materialization?.[poster.path]?.localPath;
          await this.options.assets.reportPoster(tracked.cwd, tracked.workspaceId, {
            ...poster,
            path: matLocalPath ?? poster.path,
          }).catch(() => {});
        }
      }
    }
  }

  private async refreshRemoteTracked(tracked: TrackedJob): Promise<void> {
    if (!tracked.remotePeerId || !this.peerAdapter) return;
    if (tracked.view.state === "queued" || tracked.view.state === "running") {
      const updated = await this.peerAdapter.jobStatus(tracked.remotePeerId, tracked.remoteJobId ?? tracked.view.jobId);
      if (!isTerminalState(tracked.view.state)) {
        const prevMaterialization = tracked.view.materialization;
        const prevSourceNode = tracked.view.sourceNode;
        tracked.view = {
          ...updated,
          jobId: tracked.view.jobId,
          targetNode: tracked.remotePeerId,
          ...(prevSourceNode ? { sourceNode: prevSourceNode } : {}),
          ...(prevMaterialization ? { materialization: prevMaterialization } : {}),
        };
      }
    }
    await this.ingestRemoteCompletion(tracked);
    this.scheduleCleanupIfTerminal(tracked);
  }

  /** Polls all active remote workflow jobs tracked by this host and runs verified output materialization. */
  async syncActiveRemoteJobs(): Promise<void> {
    if (!this.peerAdapter) return;
    const active = [...this.jobs.values()].filter(
      tracked => Boolean(tracked.remotePeerId) && (tracked.view.state === "queued" || tracked.view.state === "running"),
    );
    if (!active.length) return;
    await Promise.allSettled(active.map(tracked => this.refreshRemoteTracked(tracked)));
  }

  /** Explicitly fetches and materializes one (or all remaining) remote outputs onto local workspace disk. */
  async materializeOutput(jobId: string, outputPath?: string): Promise<WorkflowJobView> {
    const tracked = this.jobs.get(jobId);
    if (!tracked) {
      throw new HostedPluginError("not_found", `No such workflow job: ${jobId}`, { status: 404 });
    }
    if (!tracked.remotePeerId || !this.peerAdapter) {
      throw new HostedPluginError("invalid_operation", "Only remote workflow job outputs can be materialized", { status: 400 });
    }
    if (tracked.view.state !== "done") {
      throw new HostedPluginError("invalid_operation", "Workflow job is not complete yet", { status: 409 });
    }
    const outputs = tracked.view.outputAssets ?? [];
    let targets: WorkflowJobOutputAsset[];
    if (outputPath !== undefined) {
      const match = outputs.find(out => out.path === outputPath);
      if (!match) {
        throw new HostedPluginError("not_found", `Output asset not found on job: ${outputPath}`, { status: 404 });
      }
      targets = [match];
    } else {
      targets = outputs.filter(out => tracked.view.materialization?.[out.path]?.state !== "materialized");
    }

    let firstError: unknown;
    for (const out of targets) {
      try {
        await this.materializeSingleOutput(tracked, out, true);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;

    // Re-attach pushed poster onto newly materialized (or conflict-renamed) path if applicable.
    for (const poster of tracked.view.posters ?? []) {
      const matLocalPath = tracked.view.materialization?.[poster.path]?.localPath;
      if (matLocalPath) {
        await this.options.assets.reportPoster(tracked.cwd, tracked.workspaceId, {
          ...poster,
          path: matLocalPath,
        }).catch(() => {});
      }
    }
    return structuredClone(tracked.view);
  }

  async status(scope: HostedScope, jobId: string): Promise<WorkflowJobView> {
    const tracked = this.jobs.get(jobId);
    if (!tracked || tracked.cwd !== scope.cwd) {
      throw new HostedPluginError("not_found", `No such workflow job: ${jobId}`, { status: 404 });
    }
    await this.refreshRemoteTracked(tracked);
    return structuredClone(tracked.view);
  }

  /** Host/remote status lookup by jobId without requiring an active UI session or `scheduledScope()`. */
  async statusById(jobId: string): Promise<WorkflowJobView> {
    const tracked = this.jobs.get(jobId);
    if (!tracked) {
      throw new HostedPluginError("not_found", `No such workflow job: ${jobId}`, { status: 404 });
    }
    await this.refreshRemoteTracked(tracked);
    return structuredClone(tracked.view);
  }

  private async cancelTracked(tracked: TrackedJob): Promise<WorkflowJobView> {
    if (tracked.remotePeerId && this.peerAdapter) {
      const updated = await this.peerAdapter.cancelJob(tracked.remotePeerId, tracked.remoteJobId ?? tracked.view.jobId);
      const prevMaterialization = tracked.view.materialization;
      const prevSourceNode = tracked.view.sourceNode;
      tracked.view = {
        ...updated,
        jobId: tracked.view.jobId,
        targetNode: tracked.remotePeerId,
        ...(prevSourceNode ? { sourceNode: prevSourceNode } : {}),
        ...(prevMaterialization ? { materialization: prevMaterialization } : {}),
      };
      await this.ingestRemoteCompletion(tracked);
      this.scheduleCleanupIfTerminal(tracked);
      return structuredClone(tracked.view);
    }
    if (tracked.view.state === "queued" || tracked.view.state === "running") {
      tracked.view.state = "cancelled" satisfies WorkflowJobState;
      tracked.view.progress = "Cancelled";
      tracked.view.endedAt = Date.now();
      tracked.abort?.abort();
      await this.invokeAsyncCancel(tracked);
      this.scheduleCleanupIfTerminal(tracked);
    }
    return structuredClone(tracked.view);
  }

  async cancel(scope: HostedScope, jobId: string): Promise<WorkflowJobView> {
    const tracked = this.jobs.get(jobId);
    if (!tracked || tracked.cwd !== scope.cwd) {
      throw new HostedPluginError("not_found", `No such workflow job: ${jobId}`, { status: 404 });
    }
    return this.cancelTracked(tracked);
  }

  /** Host/remote cancellation by jobId without requiring an active UI session or `scheduledScope()`. */
  async cancelById(jobId: string): Promise<WorkflowJobView> {
    const tracked = this.jobs.get(jobId);
    if (!tracked) {
      throw new HostedPluginError("not_found", `No such workflow job: ${jobId}`, { status: 404 });
    }
    return this.cancelTracked(tracked);
  }
}
