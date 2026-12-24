import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { HostedScope } from "@chengzhiyi/pi-web-protocol";
import type {
  PeerAdapterContract,
  PeerAdapterPeer,
  WorkflowJobDispatchInput,
  WorkflowJobOutputAsset,
  WorkflowJobPosterPush,
  WorkflowJobState,
  WorkflowJobView,
} from "#contracts/workspace-assets.ts";
import { HostedPluginError } from "../plugins/hosted/runtime/errors.ts";
import { inferAssetCategory, inferAssetMime, type WorkspaceAssetService } from "./workspace-asset-service.ts";

export const WORKFLOW_JOB_PREFIX = "wfjob_" as const;
const DEFAULT_JOB_TTL_MS = 60 * 60_000;

function isTerminalState(state: WorkflowJobState): boolean {
  return state === "done" || state === "failed" || state === "cancelled";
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
}

interface TrackedJob {
  view: WorkflowJobView;
  cwd: string;
  workspaceId: string;
  abort?: AbortController;
  remotePeerId?: string;
  remoteJobId?: string;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

function extractOutputPaths(result: unknown): string[] {
  if (!result || typeof result !== "object") return [];
  const obj = result as Record<string, unknown>;
  const paths = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim() && !value.startsWith("/") && !value.includes("..")) {
      paths.add(value.trim());
    }
  };
  if (Array.isArray(obj.outputPaths)) for (const p of obj.outputPaths) add(p);
  if (Array.isArray(obj.files)) for (const p of obj.files) add(p);
  add(obj.outputPath);
  add(obj.path);
  return [...paths];
}

function extractPosters(result: unknown): WorkflowJobPosterPush[] {
  if (!result || typeof result !== "object") return [];
  const obj = result as Record<string, unknown>;
  if (!Array.isArray(obj.posters)) return [];
  const out: WorkflowJobPosterPush[] = [];
  for (const item of obj.posters) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    if (
      typeof p.path === "string" && typeof p.sha256 === "string"
      && (p.mime === "image/webp" || p.mime === "image/png")
      && typeof p.dataBase64 === "string"
      && typeof p.width === "number" && typeof p.height === "number"
    ) {
      out.push({
        path: p.path,
        sha256: p.sha256,
        mime: p.mime,
        dataBase64: p.dataBase64,
        width: p.width,
        height: p.height,
      });
    }
  }
  return out;
}

/**
 * Plugin-agnostic deterministic workflow job dispatcher (`workflow.jobs` capability).
 * Runs local plugin actions directly (bypassing LLM orchestration) and, when an optional
 * `PeerAdapterContract` is attached, delegates `targetNode !== "local"` jobs to online peers.
 */
export class WorkflowJobService {
  private readonly options: WorkflowJobServiceOptions;
  private readonly jobs = new Map<string, TrackedJob>();
  private readonly jobTtlMs: number;
  private peerAdapter?: PeerAdapterContract;

  constructor(options: WorkflowJobServiceOptions) {
    this.options = options;
    this.jobTtlMs = options.jobTtlMs ?? DEFAULT_JOB_TTL_MS;
    this.peerAdapter = options.peerAdapter;
  }

  private scheduleCleanupIfTerminal(tracked: TrackedJob): void {
    if (!isTerminalState(tracked.view.state) || tracked.cleanupTimer) return;
    const timer = setTimeout(() => {
      if (this.jobs.get(tracked.view.jobId) === tracked) {
        this.jobs.delete(tracked.view.jobId);
      }
    }, this.jobTtlMs);
    timer.unref();
    tracked.cleanupTimer = timer;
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
      name: hostname() || "This Machine",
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

  async dispatch(scope: HostedScope, _callerPluginId: string, input: WorkflowJobDispatchInput): Promise<WorkflowJobView> {
    if (!input || typeof input.pluginId !== "string" || typeof input.action !== "string") {
      throw new HostedPluginError("invalid_input", "Workflow job requires pluginId and action", { status: 400 });
    }
    const targetNode = typeof input.targetNode === "string" && input.targetNode.trim() ? input.targetNode.trim() : "local";
    const params = input.params && typeof input.params === "object" && !Array.isArray(input.params) ? input.params : {};
    const inputs = Array.isArray(input.inputs) ? input.inputs : [];

    // Remote delegation path (only when targetNode !== "local" and Peer Adapter is configured)
    if (targetNode !== "local") {
      if (!this.peerAdapter || !(await this.peerAdapter.isConfigured())) {
        throw new HostedPluginError("peer_unavailable", "No peer adapter is configured for remote execution", { status: 503 });
      }
      const remoteView = await this.peerAdapter.dispatchJob({
        peerId: targetNode,
        workspaceId: scope.workspaceId,
        pluginId: input.pluginId,
        action: input.action,
        params,
        inputManifest: inputs,
      });
      const remoteJobId = remoteView.jobId;
      const jobId = isWorkflowJobId(remoteJobId) ? remoteJobId : `${WORKFLOW_JOB_PREFIX}${remoteJobId}`;
      const view: WorkflowJobView = { ...remoteView, jobId, targetNode };
      const tracked: TrackedJob = {
        view,
        cwd: scope.cwd,
        workspaceId: scope.workspaceId,
        remotePeerId: targetNode,
        remoteJobId,
      };
      this.jobs.set(jobId, tracked);
      await this.ingestRemoteCompletion(scope.cwd, scope.workspaceId, targetNode, view);
      this.scheduleCleanupIfTerminal(tracked);
      return structuredClone(view);
    }

    // Local deterministic execution path
    if (!this.options.isAllowedAction(input.pluginId, input.action)) {
      throw new HostedPluginError("action_denied", `Action ${input.pluginId}/${input.action} is not reviewed for workflow jobs`, { status: 403 });
    }

    const jobId = `${WORKFLOW_JOB_PREFIX}${randomUUID()}`;
    const abort = new AbortController();
    const view: WorkflowJobView = {
      jobId,
      pluginId: input.pluginId,
      action: input.action,
      targetNode: "local",
      state: "running",
      progress: "Starting",
      startedAt: Date.now(),
      endedAt: null,
    };
    const tracked: TrackedJob = { view, cwd: scope.cwd, workspaceId: scope.workspaceId, abort };
    this.jobs.set(jobId, tracked);

    void this.runLocal(tracked, scope, params, abort.signal);
    return structuredClone(view);
  }

  private async runLocal(
    tracked: TrackedJob,
    scope: HostedScope,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const result = await this.options.invokePluginAction(tracked.view.pluginId, scope, tracked.view.action, params, signal);
      if (signal.aborted || tracked.view.state === "cancelled") return;
      const outputPaths = extractOutputPaths(result);
      const outputAssets: WorkflowJobOutputAsset[] = [];
      for (const relPath of outputPaths) {
        const entry = await this.options.assets.recordFileChange(scope.cwd, scope.workspaceId, relPath).catch(() => null);
        if (entry) {
          outputAssets.push({ path: entry.path, sha256: entry.sha256, bytes: entry.bytes });
        }
      }
      const posters = extractPosters(result);
      for (const poster of posters) {
        await this.options.assets.reportPoster(scope.cwd, scope.workspaceId, poster).catch(() => {});
      }
      tracked.view.state = "done";
      tracked.view.progress = "Done";
      tracked.view.endedAt = Date.now();
      tracked.view.outputAssets = outputAssets;
      if (posters.length) tracked.view.posters = posters;
      tracked.view.result = result;
    } catch (error) {
      if (signal.aborted || tracked.view.state === "cancelled") {
        tracked.view.state = "cancelled";
        tracked.view.progress = "Cancelled";
        tracked.view.endedAt = Date.now();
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

  private async ingestRemoteCompletion(cwd: string, workspaceId: string, peerId: string, view: WorkflowJobView): Promise<void> {
    if (view.state !== "done") return;
    // Level 4 eager poster warm-up: persist remote-pushed posters and remote asset metadata immediately.
    for (const out of view.outputAssets ?? []) {
      await this.options.assets.upsertRemoteAsset(cwd, workspaceId, {
        path: out.path,
        title: out.path.split("/").at(-1) ?? out.path,
        category: inferAssetCategory(out.path),
        mime: inferAssetMime(out.path),
        bytes: out.bytes,
        sha256: out.sha256,
        origin: { kind: "remote", ownerNode: peerId, sourceUri: null },
      }).catch(() => {});
    }
    for (const poster of view.posters ?? []) {
      await this.options.assets.reportPoster(cwd, workspaceId, poster).catch(() => {});
    }
  }

  async status(scope: HostedScope, jobId: string): Promise<WorkflowJobView> {
    const tracked = this.jobs.get(jobId);
    if (!tracked || tracked.cwd !== scope.cwd) {
      throw new HostedPluginError("not_found", `No such workflow job: ${jobId}`, { status: 404 });
    }
    if (tracked.remotePeerId && this.peerAdapter && (tracked.view.state === "queued" || tracked.view.state === "running")) {
      const updated = await this.peerAdapter.jobStatus(tracked.remotePeerId, tracked.remoteJobId ?? jobId);
      tracked.view = { ...updated, jobId, targetNode: tracked.remotePeerId };
      await this.ingestRemoteCompletion(scope.cwd, scope.workspaceId, tracked.remotePeerId, tracked.view);
      this.scheduleCleanupIfTerminal(tracked);
    }
    return structuredClone(tracked.view);
  }

  async cancel(scope: HostedScope, jobId: string): Promise<WorkflowJobView> {
    const tracked = this.jobs.get(jobId);
    if (!tracked || tracked.cwd !== scope.cwd) {
      throw new HostedPluginError("not_found", `No such workflow job: ${jobId}`, { status: 404 });
    }
    if (tracked.remotePeerId && this.peerAdapter) {
      const updated = await this.peerAdapter.cancelJob(tracked.remotePeerId, tracked.remoteJobId ?? jobId);
      tracked.view = { ...updated, jobId, targetNode: tracked.remotePeerId };
      await this.ingestRemoteCompletion(scope.cwd, scope.workspaceId, tracked.remotePeerId, tracked.view);
      this.scheduleCleanupIfTerminal(tracked);
      return structuredClone(tracked.view);
    }
    if (tracked.view.state === "queued" || tracked.view.state === "running") {
      tracked.view.state = "cancelled" satisfies WorkflowJobState;
      tracked.view.progress = "Cancelled";
      tracked.view.endedAt = Date.now();
      tracked.abort?.abort();
      this.scheduleCleanupIfTerminal(tracked);
    }
    return structuredClone(tracked.view);
  }
}
