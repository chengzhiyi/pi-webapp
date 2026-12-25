/**
 * Mirrored browser/server wire DTOs for `pi-assets/v1`, `workflow.jobs`, `openResource`,
 * and the open, vendor-neutral `PeerAdapterContract`.
 * Keep in sync with `@chengzhiyi/pi-web-protocol/src/workflow-assets.ts` (published in 0.3.6+).
 */
import type {
  PeerDelegatedSessionInput,
  PeerDelegatedSessionState,
  PeerDelegatedSessionStatusView,
  PeerDelegatedSessionView,
  PeerFleetResponse,
  PeerSessionApproveInput,
  PeerSessionApproveResult,
  PeerStageOpenInput,
  PeerStageOpenResult,
} from "./fleet.ts";

export const WORKSPACE_ASSETS_SCHEMA = "pi-assets/v1" as const;
export const MAX_POSTER_BYTES = 512 * 1024;
export const DEFAULT_HEAVY_REMOTE_ASSET_BYTES = 50 * 1024 * 1024;
export const MAX_PEER_BLOB_BYTES = 128 * 1024 * 1024;

export type HostedOpenResourceMode = "auto" | "local" | "remote-proxy" | "source";

export interface HostedReturnBreadcrumb {
  kind: string;
  contentId: string;
  title: string;
  focusNodeId?: string;
}

export interface HostedOpenResourceInput {
  path: string;
  subpath?: string;
  pluginHint?: string;
  openMode?: HostedOpenResourceMode;
  ownerNode?: string;
  returnTo?: HostedReturnBreadcrumb;
}

export interface WorkspaceAssetPoster {
  path: string;
  sha256: string;
  width: number;
  height: number;
  bytes: number;
  mime?: "image/webp" | "image/png";
}

export interface WorkspaceAssetOrigin {
  kind: "local" | "remote";
  ownerNode: string;
  sourceUri: string | null;
}

export interface WorkspaceAssetRemoteProvenance {
  ownerNode: string;
  jobId: string;
  sha256: string;
}

export interface WorkspaceAssetEntry {
  assetId: string;
  path: string;
  title: string;
  category: string;
  mime: string;
  bytes: number;
  sha256: string;
  proxyPoster?: WorkspaceAssetPoster;
  origin: WorkspaceAssetOrigin;
  remoteProvenance?: WorkspaceAssetRemoteProvenance;
  updatedAt: number;
}

export interface WorkspaceAssetView extends WorkspaceAssetEntry {
  proxyPosterUrl?: string;
}

export interface WorkspaceAssetSnapshotEntry {
  path: string;
  sha256: string;
}

export interface WorkspaceAssetSnapshot {
  snapshotId: string;
  createdAt: number;
  note: string;
  entries: Record<string, WorkspaceAssetSnapshotEntry>;
}

export interface WorkspaceAssetManifest {
  schema: typeof WORKSPACE_ASSETS_SCHEMA;
  workspaceId: string;
  updatedAt: number;
  assets: WorkspaceAssetEntry[];
  snapshots: WorkspaceAssetSnapshot[];
}

export interface AssetsListInput {
  category?: string;
  query?: string;
}

export interface AssetsListResult {
  schema: typeof WORKSPACE_ASSETS_SCHEMA;
  workspaceId: string;
  updatedAt: number;
  assets: WorkspaceAssetView[];
  snapshots: WorkspaceAssetSnapshot[];
}

export interface AssetsStatInput {
  path?: string;
  assetId?: string;
}

export interface AssetsReportPosterInput {
  path: string;
  sha256: string;
  mime: "image/webp" | "image/png";
  dataBase64?: string;
  blobRef?: string;
  width: number;
  height: number;
}

export interface AssetsSnapshotInput {
  note: string;
  paths?: string[];
}

export interface AssetsRollbackInput {
  snapshotId: string;
  preservePaths?: string[];
}

export interface AssetsRollbackResult {
  snapshotId: string;
  restored: string[];
  skipped: string[];
}

export interface WorkflowJobInputRef {
  path: string;
  sha256: string;
}

export interface WorkflowJobDispatchInput {
  pluginId: string;
  action: string;
  params?: Record<string, unknown>;
  inputs: WorkflowJobInputRef[];
  targetNode?: string;
  remoteWorkspaceId?: string;
}

export type WorkflowJobState = "queued" | "running" | "done" | "failed" | "cancelled";

export type WorkflowJobMaterializationState = "materialized" | "remote_only" | "materializing" | "failed";

export interface WorkflowJobMaterializationEntry {
  state: WorkflowJobMaterializationState;
  localPath?: string;
  sha256: string;
  bytes: number;
  conflictRenamed?: boolean;
  error?: string;
}

export interface WorkflowJobOutputAsset {
  path: string;
  sha256: string;
  bytes: number;
}

export interface WorkflowJobPosterPush {
  path: string;
  sha256: string;
  mime: "image/webp" | "image/png";
  dataBase64: string;
  width: number;
  height: number;
}

export interface WorkflowJobView {
  jobId: string;
  pluginId: string;
  action: string;
  targetNode: string;
  sourceNode?: string;
  state: WorkflowJobState;
  progress: string | null;
  progressPercent?: number | null;
  stageLabel?: string | null;
  heartbeatAt?: number | null;
  startedAt: number;
  endedAt: number | null;
  outputAssets?: WorkflowJobOutputAsset[];
  posters?: WorkflowJobPosterPush[];
  materialization?: Record<string, WorkflowJobMaterializationEntry>;
  result?: unknown;
  error?: string;
}

export interface PeerAdapterPeer {
  nodeId: string;
  machineId?: string;
  name: string;
  online: boolean;
  local?: boolean;
  os?: string;
  arch?: string;
  tags: string[];
  linkType?: "local" | "direct" | "relay" | "mixed" | "unknown";
  rttMs?: number | null;
}

export interface PeerAdapterBlobFetchInput {
  peerId: string;
  sha256: string;
  hintPath?: string;
  workspaceId?: string;
}

export interface PeerAdapterBlobCheckResult {
  missing: string[];
}

export interface PeerAdapterBlobPushInput {
  peerId: string;
  sha256: string;
  bytes: Uint8Array;
}

export interface PeerAdapterBlobPushResult {
  ok: true;
  sha256: string;
  bytes: number;
}

export interface PeerAdapterJobDispatchInput {
  peerId: string;
  workspaceId: string;
  remoteWorkspaceId?: string;
  pluginId: string;
  action: string;
  params?: Record<string, unknown>;
  inputManifest: WorkflowJobInputRef[];
}

export interface PeerAdapterRemoteOpenInput {
  peerId: string;
  workspaceId: string;
  path: string;
  pluginHint?: string;
}

export interface PeerAdapterRemoteOpenResult {
  url: string;
  linkType?: string;
  targetMachineName?: string;
}

export interface PeerAdapterContract {
  isConfigured(): Promise<boolean>;
  listPeers(): Promise<PeerAdapterPeer[]>;
  fetchBlob(input: PeerAdapterBlobFetchInput): Promise<{ bytes: Uint8Array }>;
  checkBlobs?(peerId: string, sha256s: string[]): Promise<PeerAdapterBlobCheckResult>;
  pushBlob?(input: PeerAdapterBlobPushInput): Promise<PeerAdapterBlobPushResult>;
  dispatchJob(input: PeerAdapterJobDispatchInput): Promise<WorkflowJobView>;
  jobStatus(peerId: string, jobId: string): Promise<WorkflowJobView>;
  cancelJob(peerId: string, jobId: string): Promise<WorkflowJobView>;
  resolveRemoteOpen(input: PeerAdapterRemoteOpenInput): Promise<PeerAdapterRemoteOpenResult>;
  fetchFleet?(options?: { includeOffline?: boolean }): Promise<PeerFleetResponse>;
  openStage?(input: PeerStageOpenInput): Promise<PeerStageOpenResult>;
  delegateSession?(input: PeerDelegatedSessionInput): Promise<PeerDelegatedSessionView>;
  getDelegatedSessionStatus?(peerId: string, sessionId: string): Promise<PeerDelegatedSessionStatusView>;
  abortDelegatedSession?(peerId: string, sessionId: string): Promise<{ ok: true; state: PeerDelegatedSessionState }>;
  approveDelegatedSession?(input: PeerSessionApproveInput): Promise<PeerSessionApproveResult>;
}
