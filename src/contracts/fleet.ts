import type { WorkspaceSessionView, WorkspaceView } from "#contracts/bridge-contract.ts";
import type { PeerAdapterPeer, WorkflowJobView } from "#contracts/workspace-assets.ts";

/** Wire DTOs and constants only: no Node runtime, Pi runtime, client, or server imports. */
export const HUB_FOCUS_MACHINE_EVENT = "pi-hub:focus-machine" as const;
export const PEER_DELEGATE_APPROVAL = "peer_delegate_approval" as const;

export type PeerWebappState = "running" | "stopped" | "legacy" | "unreachable";
export type PeerDelegatedSessionState = "running" | "awaiting_approval" | "done" | "failed" | "aborted";

export interface PeerDelegateApprovalData {
  peerId: string;
  peerName: string;
  workspaceId?: string;
  workspacePath?: string;
  title: string;
  prompt: string;
}

export interface PeerDelegateApprovalDecision {
  allow: boolean;
  trustForSession?: boolean;
}

export interface PeerDelegatedSessionInput {
  peerId: string;
  workspaceId?: string;
  workspacePath?: string;
  prompt: string;
  title?: string;
  model?: string;
  fromMachineName: string;
  parentSessionId?: string;
}

export interface PeerDelegatedSessionView {
  sessionId: string;
  workspaceId: string;
  workspacePath: string;
  title?: string;
  status: PeerDelegatedSessionState;
  createdAt: string;
}

export interface PeerDelegatedSessionStatusView {
  sessionId?: string;
  workspaceId?: string;
  workspacePath?: string;
  title?: string;
  state: PeerDelegatedSessionState;
  summary?: string;
  lastAssistantText?: string;
  pendingApprovals: PeerPendingApproval[];
  usage?: unknown;
  updatedAt: string;
  error?: string;
}

export interface PeerSessionApproveInput {
  peerId: string;
  sessionId: string;
  approvalKind: PeerPendingApproval["approvalKind"];
  requestId: string;
  pluginId?: string;
  allow: boolean;
  value?: unknown;
}

export interface PeerSessionApproveResult {
  ok: true;
}

export interface PeerDelegationRecord {
  peerId: string;
  peerName: string;
  sessionId: string;
  workspaceId: string;
  workspacePath: string;
  title: string;
  parentSessionId?: string;
  state: PeerDelegatedSessionState;
  summary: string;
  lastAssistantText?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  unread: boolean;
}

export interface PeerSessionSummary {
  id: string;
  workspaceId: string;
  path: WorkspaceSessionView["path"];
  name: string;
  modified: string;
  idle: boolean;
  delegated?: {
    fromMachineName: string;
    parentSessionId?: string;
  };
  pendingApprovalCount: number;
}

export interface PeerPendingApproval {
  approvalKind: "interaction" | "hosted_execute";
  requestId: string;
  sessionId: string;
  pluginId: string;
  title: string;
  summary: string;
  createdAt?: number | string;
}

export interface PeerInstalledPluginSummary {
  id: string;
  name: string;
  workflowActions: string[];
}

export interface PeerHostSnapshot {
  protocolVersion: 1;
  piWebappVersion: string;
  embeddedStageSupported: boolean;
  hostname: string;
  workspaces: WorkspaceView[];
  sessions: PeerSessionSummary[];
  pendingApprovals: PeerPendingApproval[];
  workflowJobs: WorkflowJobView[];
  installedPlugins: PeerInstalledPluginSummary[];
}

export interface PeerFleetMachineView {
  nodeId: string;
  machineId?: string;
  name: string;
  online: boolean;
  os?: string;
  arch?: string;
  tags: string[];
  linkType?: PeerAdapterPeer["linkType"] | (string & {});
  rttMs?: number;
  webappState: PeerWebappState;
  piWebappVersion?: string;
  embeddedSupported: boolean;
  snapshot: PeerHostSnapshot | null;
  error?: string;
}

export interface PeerFleetResponse {
  machines: PeerFleetMachineView[];
  syncedAt: string | null;
}

export interface FleetSnapshotView {
  configured: boolean;
  localHostname: string;
  machines: PeerFleetMachineView[];
  pendingApprovals: Array<PeerPendingApproval & { peerId: string; peerName: string }>;
  jobs: WorkflowJobView[];
  delegations?: PeerDelegationRecord[];
  syncedAt: string | null;
}

export interface PeerStageOpenInput {
  peerId: string;
  parentOrigin: string;
  workspaceId?: string;
  sessionId?: string;
}

export interface PeerStageOpenResult {
  url: string;
  origin: string;
  linkType: string;
  rttMs?: number;
  targetMachineName: string;
  embeddedSupported: boolean;
}
