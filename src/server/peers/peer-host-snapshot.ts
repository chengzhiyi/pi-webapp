import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import type { WorkspaceListView } from "#contracts/bridge-contract.ts";
import type {
  PeerHostSnapshot,
  PeerInstalledPluginSummary,
  PeerPendingApproval,
  PeerSessionSummary,
} from "#contracts/fleet.ts";
import type { WorkflowJobView } from "#contracts/workspace-assets.ts";

export interface PeerHostSnapshotDeps {
  piWebappVersion: string;
  hostname: string;
  workspaces(): Promise<WorkspaceListView>;
  pendingApprovals(): PeerPendingApproval[] | Promise<PeerPendingApproval[]>;
  workflowJobs(): WorkflowJobView[] | Promise<WorkflowJobView[]>;
  installedPlugins(): PeerInstalledPluginSummary[] | Promise<PeerInstalledPluginSummary[]>;
}

export function interactionToPeerApproval(interaction: WebInteraction): PeerPendingApproval {
  const data = interaction.data && typeof interaction.data === "object" && !Array.isArray(interaction.data)
    ? interaction.data as Record<string, unknown>
    : null;
  const title = typeof data?.title === "string" && data.title.trim()
    ? data.title.trim()
    : `${interaction.pluginId} (${interaction.kind})`;
  const summary = typeof data?.summary === "string" && data.summary.trim()
    ? data.summary.trim()
    : typeof data?.message === "string" && data.message.trim()
      ? data.message.trim()
      : interaction.kind;
  return {
    approvalKind: "interaction",
    requestId: interaction.requestId,
    sessionId: interaction.sessionId,
    pluginId: interaction.pluginId,
    title,
    summary,
  };
}

export function executeApprovalToPeerApproval(approval: {
  id: string;
  pluginId: string;
  sessionId: string;
  title: string;
}): PeerPendingApproval {
  return {
    approvalKind: "hosted_execute",
    requestId: approval.id,
    sessionId: approval.sessionId,
    pluginId: approval.pluginId,
    title: approval.title,
    summary: "Approve plugin execution",
  };
}

export async function buildPeerHostSnapshot(deps: PeerHostSnapshotDeps): Promise<PeerHostSnapshot> {
  const [workspaceList, pendingApprovals, workflowJobs, installedPlugins] = await Promise.all([
    deps.workspaces(),
    deps.pendingApprovals(),
    deps.workflowJobs(),
    deps.installedPlugins(),
  ]);

  const approvalCounts = new Map<string, number>();
  for (const approval of pendingApprovals) {
    approvalCounts.set(approval.sessionId, (approvalCounts.get(approval.sessionId) ?? 0) + 1);
  }

  const sessions: PeerSessionSummary[] = workspaceList.sessions.map(session => ({
    id: session.id,
    workspaceId: session.workspaceId,
    path: session.path,
    name: session.name,
    modified: session.modified,
    idle: session.idle ?? true,
    pendingApprovalCount: approvalCounts.get(session.id) ?? 0,
  }));

  return {
    protocolVersion: 1,
    piWebappVersion: deps.piWebappVersion,
    embeddedStageSupported: true,
    hostname: deps.hostname,
    workspaces: workspaceList.items,
    sessions,
    pendingApprovals,
    workflowJobs,
    installedPlugins,
  };
}
