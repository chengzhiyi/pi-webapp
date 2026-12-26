export const DEFAULT_HUB_URL = "https://hub.pi.emath.top";

export type HubAuthState = "logged_out" | "authorizing" | "authenticated" | "revoked" | "error";

export type LocalExposureState = "ready" | "unsupported_launch_mode" | "disabled" | "unavailable";

export type HubConfigOwnership = "managed" | "imported";

export interface HubUserView {
  id: string;
  email: string;
  displayName: string | null;
  planTier: string;
  createdAt: string;
}

export interface HubCapabilityView {
  remoteLink: {
    enabled: boolean;
    downloadManifestUrl: string;
  };
  modelGateway: {
    enabled: boolean;
    baseUrl: string | null;
  };
}

export interface HubMachineView {
  id: string;
  name: string;
  os: string;
  arch: string;
  hostname: string | null;
  irohNodeId?: string | null;
  online: boolean;
  piWebappRunning: boolean;
  piWebappVersion: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  tags: string[];
  isCurrent: boolean;
  enabled?: boolean;
}

export interface HubLoginStartView {
  userCode: string;
  verificationUrl: string;
  expiresAt: string;
  intervalSecs: number;
  machineName: string;
  hubUrl: string;
  browserOpened: boolean;
}

export interface HubProvisionStatus {
  state: "idle" | "checking" | "downloading" | "verifying" | "extracting" | "ready" | "unsupported" | "error";
  progressPercent: number | null;
  version: string | null;
  binaryPath: string | null;
  error: string | null;
}

export interface HubDaemonStatus {
  state: "stopped" | "starting" | "running" | "error";
  pid: number | null;
  exposure: LocalExposureState;
  bridgeReachable: boolean;
  error: string | null;
}

export interface HubStatusView {
  authState: HubAuthState;
  hubUrl: string;
  configOwnership: HubConfigOwnership | null;
  hasCliConfig: boolean;
  user: HubUserView | null;
  currentMachine: {
    id: string;
    name: string;
    irohNodeId: string | null;
  } | null;
  machines: HubMachineView[];
  capabilities: HubCapabilityView | null;
  pendingLogin: HubLoginStartView | null;
  provision: HubProvisionStatus;
  daemon: HubDaemonStatus;
  relayUrls: string[];
  diagnosticsEnabled?: boolean;
  error: string | null;
  lastSyncedAt: string | null;
}
