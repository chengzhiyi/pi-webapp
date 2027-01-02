import { join } from "node:path";
import type { HostedScope } from "@chengzhiyi/pi-web-protocol";
import type { CapabilityBrokerOptions } from "./broker.ts";
import { ExecuteApprovals } from "./execute-approvals.ts";
import { FileSecretStore } from "./secrets.ts";
import { workspaceSessionsHost } from "./workspace-sessions-host.ts";
import { HostedJobRunner } from "./jobs.ts";
import { WorkspaceAssetService } from "#server/assets/workspace-asset-service.ts";
import { WorkflowJobService } from "#server/assets/workflow-job-service.ts";
import { PeerAdapterClient, type PeerAccessPolicy } from "#server/peers/peer-adapter-client.ts";
import { DEFAULT_POLICIES } from "../catalog/official-catalog.ts";
import type { WorkflowJobsPolicy } from "../catalog/plugin-policies.ts";
import type { WorkspaceSessions } from "#server/sessions/workspace-sessions.ts";
import { SessionActivityBus } from "./session-activity.ts";
import { VoiceBrokerService, type VoiceModelRuntimeAuth } from "./voice.ts";
import { HostedRevertLedger, HostedRevisionStore } from "./revisions.ts";
import { HostedTasteStore } from "./taste-store.ts";
import type { HostedRevisionChangedEvent } from "#contracts/revisions.ts";

type Detached = Parameters<typeof workspaceSessionsHost>[0];
export interface HostedCapabilityWiring {
  /** Hosted storage root; secrets live beside, not inside, plugin state. */
  root: string;
  /** WorkspaceSessions is created after the hosted integration, so it is resolved lazily. */
  sessions(): WorkspaceSessions | null;
  /** Display name for approval prompts. */
  sessionTitle?(sessionId: string): string | undefined;
  /** Notifies the browser that pending approvals changed. */
  changed?(): void;
  /** Active workspace directory, or null when none is selected. */
  activeWorkspace(): string | null;
  trustedScope(cwd: string, sessionId: string): HostedScope;
  /** Optional lazy hook to invoke a hosted plugin action/tool locally for deterministic workflow jobs. */
  invokePluginAction?(pluginId: string, scope: HostedScope, action: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  isAllowedWorkflowAction?(pluginId: string, action: string): boolean;
  /** Host-owned root for isolated remote workflow job staging (`<remoteJobsRoot>/<jobId>/`). */
  remoteJobsRoot?: string;
  /** Host-owned CAS directory for isolated remote workflow job blobs (`<remoteJobsRoot>/_cas`). */
  remoteCasRoot?: string;
  /** Local machine hostname recorded as `sourceNode` on workflow jobs. */
  localHostname?: string;
  /** Resolves a registered workspace by id for incoming remote workflow jobs specifying `remoteWorkspaceId`. */
  resolveRegisteredWorkspace?(workspaceId: string): { id: string; path: string } | null;
  /** Looks up reviewed `workflowJobs` policy for a plugin. */
  workflowJobPolicy?(pluginId: string): WorkflowJobsPolicy | undefined;
  /** Known reviewed plugin ids for resolving adopted service ownership in `HostedJobRunner`. */
  pluginIds?(): Iterable<string>;
  /** Optional fallback ModelRuntime resolver when no SDK workspace session is active yet. */
  getModelRuntime?(): Promise<VoiceModelRuntimeAuth | null>;
  /** Loopback HTTP origin of the local bridge for zero-key realtime WS relays (e.g. `google-vertex`). */
  getLoopbackOrigin?(): string | null;
  /** Optional local access policy controlling master Remote Link switch and per-machine enablement. */
  peerAccessPolicy?: PeerAccessPolicy;
  /** Optional listener notified when a plugin records a non-revert canvas revision. */
  onRevisionChanged?(event: HostedRevisionChangedEvent): void;
}
/** Synthetic session id for scheduled ticks: plugin state for ticks is workspace-level, not tied to a chat. */
export const SCHEDULER_SESSION_ID = "scheduler";

export function hostedCapabilities(wiring: HostedCapabilityWiring): {
  capabilities: CapabilityBrokerOptions;
  scheduledScope(pluginId: string): HostedScope | null;
  approvals: ExecuteApprovals;
  peerAdapter: PeerAdapterClient;
  workflowJobs: WorkflowJobService;
  sessionActivity: SessionActivityBus;
  voiceBroker: VoiceBrokerService;
  revisions: HostedRevisionStore;
  revertLedger: HostedRevertLedger;
  tasteStore: HostedTasteStore;
} {
  const approvals = new ExecuteApprovals({ describe: wiring.sessionTitle, changed: wiring.changed });
  const need = () => { const s = wiring.sessions(); if (!s) throw Object.assign(new Error("Workspace sessions are not available yet"), { code: "sessions_unavailable", status: 503 }); return s; };
  const lazy: Detached = {
    createDetached: (...a) => need().createDetached(...a),
    detachedOwner: id => wiring.sessions()?.detachedOwner(id) ?? null,
    detachedCount: owner => wiring.sessions()?.detachedCount(owner) ?? 0,
    sendDetached: (...a) => need().sendDetached(...a),
    abortDetached: id => need().abortDetached(id),
    releaseDetached: async id => { approvals.forget(id); await need().releaseDetached(id); },
    detachedEvents: (...a) => need().detachedEvents(...a),
  };
  const peerAdapter = new PeerAdapterClient(
    wiring.peerAccessPolicy ? { accessPolicy: wiring.peerAccessPolicy } : {},
  );
  const remoteCasRoot = wiring.remoteCasRoot ?? (wiring.remoteJobsRoot ? join(wiring.remoteJobsRoot, "_cas") : undefined);
  const assets = new WorkspaceAssetService({
    peerAdapter,
    ...(remoteCasRoot ? { remoteCasRoot } : {}),
  });
  const workflowJobs = new WorkflowJobService({
    assets,
    peerAdapter,
    ...(wiring.remoteJobsRoot ? { remoteJobsRoot: wiring.remoteJobsRoot } : {}),
    ...(wiring.localHostname ? { localHostname: wiring.localHostname } : {}),
    ...(wiring.resolveRegisteredWorkspace ? { resolveRegisteredWorkspace: wiring.resolveRegisteredWorkspace } : {}),
    workflowJobPolicy: pluginId => wiring.workflowJobPolicy ? wiring.workflowJobPolicy(pluginId) : DEFAULT_POLICIES.get(pluginId)?.workflowJobs,
    isAllowedAction: (pluginId, action) => {
      if (wiring.isAllowedWorkflowAction) return wiring.isAllowedWorkflowAction(pluginId, action);
      const policy = DEFAULT_POLICIES.get(pluginId);
      if (!policy) return false;
      return policy.actions.includes(action) || Object.values(policy.tools).includes(action);
    },
    invokePluginAction: async (pluginId, scope, action, params, signal) => {
      if (!wiring.invokePluginAction) throw Object.assign(new Error("Workflow job invocation is unavailable"), { code: "hosted_unavailable", status: 503 });
      return wiring.invokePluginAction(pluginId, scope, action, params, signal);
    },
  });
  const sessionActivity = new SessionActivityBus();
  const tasteStore = new HostedTasteStore();
  const revisions = new HostedRevisionStore(join(wiring.root, "data"), {
    onRecorded: ({ pluginId, scope, meta, deduplicated }) => {
      if (deduplicated || meta.actor === "revert") return;
      void tasteStore.observeRevision({ workspaceId: scope.workspaceId, cwd: scope.cwd, pluginId, meta }).catch(() => {});
      wiring.onRevisionChanged?.({
        sessionId: scope.sessionId,
        pluginId,
        entityId: meta.entityId,
        revId: meta.revId,
        seq: meta.seq,
        actor: meta.actor,
        summary: meta.summary,
        forceReload: meta.actor === "agent",
      });
    },
  });
  const revertLedger = new HostedRevertLedger();
  const voiceBroker = new VoiceBrokerService({
    getModelRuntime: async () => {
      const fromSessions = await wiring.sessions()?.getActiveModelRuntime();
      if (fromSessions) return fromSessions;
      return (await wiring.getModelRuntime?.()) ?? null;
    },
    ...(wiring.getLoopbackOrigin ? { getLoopbackOrigin: wiring.getLoopbackOrigin } : {}),
  });
  return {
    approvals,
    peerAdapter,
    workflowJobs,
    sessionActivity,
    voiceBroker,
    revisions,
    revertLedger,
    tasteStore,
    capabilities: { secrets: new FileSecretStore(join(wiring.root, "capability-secrets")), sessions: workspaceSessionsHost(lazy, (pluginId, sessionId) => approvals.authorize(pluginId, sessionId)),
      assets,
      workflowJobs,
      peerAdapter,
      sessionActivity,
      voice: voiceBroker,
      revisions,
      // Inert unless a reviewed policy names a toolchain; installs on first use, not at startup.
      jobs: new HostedJobRunner({
        root: join(wiring.root, "toolchains"),
        policy: id => DEFAULT_POLICIES.get(id)?.jobs,
        pluginIds: () => wiring.pluginIds?.() ?? DEFAULT_POLICIES.keys(),
        // Set by the person running the host: a registry mirror and an offline folder of tarballs (integrity still decides),
        // and Playwright's browser download host.
        ...(process.env.PI_WEBAPP_TOOLCHAIN_REGISTRY ? { registry: process.env.PI_WEBAPP_TOOLCHAIN_REGISTRY } : {}),
        ...(process.env.PI_WEBAPP_TOOLCHAIN_TARBALLS ? { tarballDir: process.env.PI_WEBAPP_TOOLCHAIN_TARBALLS } : {}),
        ...(process.env.PI_WEBAPP_BROWSER_DOWNLOAD_HOST ? { browserDownloadHost: process.env.PI_WEBAPP_BROWSER_DOWNLOAD_HOST } : {}) }) },
    scheduledScope: () => {
      const cwd = wiring.activeWorkspace();
      if (!cwd) return null;
      try { return wiring.trustedScope(cwd, SCHEDULER_SESSION_ID); } catch { return null; }
    },
  };
}
