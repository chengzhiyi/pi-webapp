import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import type { WorkspaceListView } from "#contracts/bridge-contract.ts";
import {
  PEER_DELEGATE_APPROVAL,
  type PeerHostSnapshot,
  type PeerInstalledPluginSummary,
  type PeerPendingApproval,
  type PeerSessionSummary,
} from "#contracts/fleet.ts";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import type { WorkflowJobView } from "#contracts/workspace-assets.ts";

type WorkspaceSessionWithOptionalDelegated = WorkspaceListView["sessions"][number] & {
  delegated?: PeerSessionSummary["delegated"];
};

export interface PeerHostSnapshotDeps {
  piWebappVersion: string;
  hostname: string;
  workspaces(): Promise<Omit<WorkspaceListView, "sessions"> & { sessions: WorkspaceSessionWithOptionalDelegated[] }>;
  pendingApprovals(): PeerPendingApproval[] | Promise<PeerPendingApproval[]>;
  workflowJobs(): WorkflowJobView[] | Promise<WorkflowJobView[]>;
  installedPlugins(): PeerInstalledPluginSummary[] | Promise<PeerInstalledPluginSummary[]>;
  delegatedSessions?():
    | ReadonlyMap<string, NonNullable<PeerSessionSummary["delegated"]>>
    | Record<string, NonNullable<PeerSessionSummary["delegated"]>>
    | Promise<
        | ReadonlyMap<string, NonNullable<PeerSessionSummary["delegated"]>>
        | Record<string, NonNullable<PeerSessionSummary["delegated"]>>
      >;
}

export function isRemoteApprovableInteraction(interaction: Pick<WebInteraction, "pluginId" | "kind">): boolean {
  return !(interaction.pluginId === BUILTIN_IDS.peers && interaction.kind === PEER_DELEGATE_APPROVAL);
}

export function filterRemotePendingInteractions(interactions: readonly WebInteraction[]): PeerPendingApproval[] {
  return interactions.filter(isRemoteApprovableInteraction).map(interactionToPeerApproval);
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
  const [workspaceList, pendingApprovals, workflowJobs, installedPlugins, delegatedSessions] = await Promise.all([
    deps.workspaces(),
    deps.pendingApprovals(),
    deps.workflowJobs(),
    deps.installedPlugins(),
    deps.delegatedSessions?.(),
  ]);

  const approvalCounts = new Map<string, number>();
  for (const approval of pendingApprovals) {
    approvalCounts.set(approval.sessionId, (approvalCounts.get(approval.sessionId) ?? 0) + 1);
  }

  const sessions: PeerSessionSummary[] = workspaceList.sessions.map(session => {
    const delegated = session.delegated ?? (
      delegatedSessions instanceof Map
        ? delegatedSessions.get(session.id)
        : (delegatedSessions as Record<string, PeerSessionSummary["delegated"]> | undefined)?.[session.id]
    );
    return {
      id: session.id,
      workspaceId: session.workspaceId,
      path: session.path,
      name: session.name,
      modified: session.modified,
      idle: session.idle ?? true,
      ...(delegated && typeof delegated.fromMachineName === "string" && delegated.fromMachineName
        ? {
            delegated: {
              fromMachineName: delegated.fromMachineName,
              ...(delegated.parentSessionId ? { parentSessionId: delegated.parentSessionId } : {}),
            },
          }
        : {}),
      pendingApprovalCount: approvalCounts.get(session.id) ?? 0,
    };
  });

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
