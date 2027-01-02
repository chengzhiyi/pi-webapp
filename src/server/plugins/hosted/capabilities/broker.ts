import type { HostedInvocation } from "@chengzhiyi/pi-web-protocol";
import type {
  AssetsListInput,
  AssetsReportPosterInput,
  AssetsRollbackInput,
  AssetsSnapshotInput,
  AssetsStatInput,
  WorkflowJobDispatchInput,
} from "#contracts/workspace-assets.ts";
import type { HostedPackage } from "../state/resources.ts";
import { HostedPluginError } from "../runtime/errors.ts";
import { parseDeclarations } from "./declarations.ts";
import { pluginFetch, type NetworkDeps } from "./network.ts";
import { pluginSessions, type SessionsHost } from "./sessions.ts";
import type { HostedJobRunner } from "./jobs.ts";
import type { WorkspaceAssetService } from "#server/assets/workspace-asset-service.ts";
import { isWorkflowJobId, type WorkflowJobService } from "#server/assets/workflow-job-service.ts";
import type { HostedSessionActivityQuery } from "#contracts/voice-companion.ts";
import type { SessionActivityBus } from "./session-activity.ts";
import type { VoiceBrokerService } from "./voice.ts";
import type { HostedRevisionStore } from "./revisions.ts";

export interface CapabilityBrokerOptions extends NetworkDeps {
  sessions?: SessionsHost;
  maxActiveSessions?: number;
  /** Host-run toolchain jobs and services (reviewed per plugin). */
  jobs?: HostedJobRunner;
  /** Single-writer host workspace asset index & CAS service. */
  assets?: WorkspaceAssetService;
  /** Deterministic workflow job dispatcher (`workflow.jobs`). */
  workflowJobs?: WorkflowJobService;
  /** Optional open loopback Peer Adapter client (inert when unconfigured). */
  peerAdapter?: import("#contracts/workspace-assets.ts").PeerAdapterContract;
  /** Host-mediated voice broker (`voice.broker`). */
  voice?: VoiceBrokerService;
  /** Read-only sanitized session activity stream (`session.events`). */
  sessionActivity?: SessionActivityBus;
  /** Unified canvas revision history store (`revisions`). */
  revisions?: HostedRevisionStore;
}
const METHODS = new Set(["network.fetch", "sessions.create", "sessions.send", "sessions.abort", "sessions.release", "sessions.events"]);
const ASSET_METHODS = new Set(["assets.list", "assets.stat", "assets.reportPoster", "assets.snapshot", "assets.rollback"]);
const WORKFLOW_METHODS = new Set(["jobs.dispatch", "peers.list"]);
const VOICE_METHODS = new Set(["voice.capabilities", "voice.mintRealtimeSession", "voice.synthesize", "voice.transcribe"]);
const ACTIVITY_METHODS = new Set(["session.activity"]);
const REVISION_METHODS = new Set(["revisions.record", "revisions.list", "revisions.get"]);
/** Extension point for the state broker: declared-capability methods only. Secrets have no read method by design. */
export class CapabilityBroker {
  private readonly options: CapabilityBrokerOptions;
  constructor(options: CapabilityBrokerOptions) { this.options = options; }
  handles(method: string): boolean {
    return METHODS.has(method)
      || ASSET_METHODS.has(method)
      || WORKFLOW_METHODS.has(method)
      || VOICE_METHODS.has(method)
      || ACTIVITY_METHODS.has(method)
      || REVISION_METHODS.has(method)
      || !!this.options.jobs?.handles(method)
      || (!!this.options.workflowJobs && (method === "jobs.status" || method === "jobs.cancel"));
  }
  async call(
    pluginId: string,
    manifest: unknown,
    invocation: HostedInvocation,
    method: string,
    input: unknown,
    pkg?: Pick<HostedPackage, "root" | "resources">,
  ): Promise<unknown> {
    const declared = parseDeclarations(manifest);
    const body = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    if (VOICE_METHODS.has(method)) {
      if (!declared.voice) throw new HostedPluginError("capability_denied", "Plugin did not declare voice.broker", { status: 403 });
      if (!this.options.voice) throw new HostedPluginError("hosted_unavailable", "Voice broker service is unavailable", { status: 503 });
      switch (method) {
        case "voice.capabilities": return this.options.voice.capabilities();
        case "voice.mintRealtimeSession": return this.options.voice.mintRealtimeSession(input);
        case "voice.synthesize": return this.options.voice.synthesize(input);
        case "voice.transcribe": return this.options.voice.transcribe(input);
      }
    }
    if (ACTIVITY_METHODS.has(method)) {
      if (!declared.sessionEvents) throw new HostedPluginError("capability_denied", "Plugin did not declare session.events", { status: 403 });
      if (!this.options.sessionActivity) throw new HostedPluginError("hosted_unavailable", "Session activity stream is unavailable", { status: 503 });
      return this.options.sessionActivity.query(invocation.scope.sessionId, body as HostedSessionActivityQuery);
    }
    if (REVISION_METHODS.has(method)) {
      if (!declared.revisions) throw new HostedPluginError("capability_denied", "Plugin did not declare revisions", { status: 403 });
      if (!this.options.revisions) throw new HostedPluginError("hosted_unavailable", "Revisions service is unavailable", { status: 503 });
      switch (method) {
        case "revisions.record": return this.options.revisions.record(pluginId, invocation, input);
        case "revisions.list": return this.options.revisions.list(pluginId, invocation, input);
        case "revisions.get": return this.options.revisions.get(pluginId, invocation, input);
      }
    }
    if (ASSET_METHODS.has(method)) {
      if (!declared.workspaceAssets) throw new HostedPluginError("capability_denied", "Plugin did not declare workspace.assets", { status: 403 });
      if (!this.options.assets) throw new HostedPluginError("hosted_unavailable", "Workspace assets service is unavailable", { status: 503 });
      const { cwd, workspaceId } = invocation.scope;
      switch (method) {
        case "assets.list": return this.options.assets.list(cwd, workspaceId, body as AssetsListInput);
        case "assets.stat": return this.options.assets.stat(cwd, workspaceId, body as AssetsStatInput);
        case "assets.reportPoster": return this.options.assets.reportPoster(cwd, workspaceId, body as unknown as AssetsReportPosterInput);
        case "assets.snapshot": return this.options.assets.snapshot(cwd, workspaceId, body as unknown as AssetsSnapshotInput);
        case "assets.rollback": return this.options.assets.rollback(cwd, workspaceId, body as unknown as AssetsRollbackInput);
      }
    }
    const isWorkflowJobCall = WORKFLOW_METHODS.has(method)
      || ((method === "jobs.status" || method === "jobs.cancel") && (isWorkflowJobId(body.jobId) || (declared.workflowJobs && !declared.jobs)));
    if (isWorkflowJobCall) {
      if (!declared.workflowJobs) throw new HostedPluginError("capability_denied", "Plugin did not declare workflow.jobs", { status: 403 });
      if (!this.options.workflowJobs) throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
      if (method === "peers.list") return { peers: await this.options.workflowJobs.listPeers() };
      if (method === "jobs.dispatch") return this.options.workflowJobs.dispatch(invocation.scope, pluginId, body as unknown as WorkflowJobDispatchInput);
      if (method === "jobs.status") return this.options.workflowJobs.status(invocation.scope, String(body.jobId ?? ""));
      if (method === "jobs.cancel") return this.options.workflowJobs.cancel(invocation.scope, String(body.jobId ?? ""));
    }
    if (this.options.jobs?.handles(method)) {
      if (!declared.jobs) throw new HostedPluginError("capability_denied", "Plugin did not declare jobs", { status: 403 });
      return this.options.jobs.call(pluginId, invocation.scope, method, input, pkg);
    }
    if (method === "network.fetch") {
      if (!declared.networkHosts.length) throw new HostedPluginError("capability_denied", "Plugin did not declare network access", { status: 403 });
      return pluginFetch(pluginId, declared.networkHosts, declared.secrets, input, this.options);
    }
    if (!declared.sessions || !this.options.sessions) throw new HostedPluginError("capability_denied", "Sessions capability is unavailable", { status: 403 });
    return pluginSessions(this.options.sessions, pluginId, invocation.scope.cwd, method, input, this.options.maxActiveSessions ?? 3);
  }
}
