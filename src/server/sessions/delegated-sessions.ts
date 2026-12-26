import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { PeerDelegatedSessionState, PeerDelegatedSessionStatusView, PeerPendingApproval } from "#contracts/fleet.ts";

export const DELEGATED_ENTRY_TYPE = "pi-web-delegated" as const;
export const DELEGATED_RETENTION_MS = 10 * 60_000;
export const MAX_RECENT_DELEGATIONS = 200;

const DELEGATED_TITLE_PREFIX = "[委派]";

/** Thrown when resolving an interaction that is absent, expired, or already settled. */
export class InteractionAlreadyResolvedError extends Error {
  readonly status = 409 as const;
  readonly errorCode = "already_resolved" as const;

  constructor(message = "Interaction already resolved or expired") {
    super(message);
    this.name = "InteractionAlreadyResolvedError";
  }
}

export interface DelegatedMetadata {
  fromMachineName: string;
  parentSessionId?: string;
  hop: 1;
  title?: string;
  workspaceId?: string;
  createdAt?: string;
}

export interface OpenDelegatedOptions {
  workspaceId?: string;
  title?: string;
  prompt: string;
  model?: string;
  fromMachineName: string;
  parentSessionId?: string;
}

export interface DelegatedOpenSpec {
  fromMachineName: string;
  parentSessionId?: string;
  title: string;
  workspaceId: string;
  createdAt: string;
}

export interface DelegatedOpenResult {
  sessionId: string;
  workspaceId: string;
  workspacePath: string;
  title: string;
  status: PeerDelegatedSessionState;
  createdAt: string;
}

export interface DelegatedStatusRecord extends PeerDelegatedSessionStatusView {
  sessionId: string;
  state: PeerDelegatedSessionState;
  summary: string;
  pendingApprovals: PeerPendingApproval[];
  updatedAt: string;
}

export interface DelegatedRuntimeState {
  fromMachineName: string;
  parentSessionId?: string;
  hop: 1;
  title: string;
  workspaceId: string;
  createdAt: string;
  state: PeerDelegatedSessionState;
  abortRequested: boolean;
  lastAssistantText: string;
  summary: string;
  usage?: unknown;
  error?: string;
  completedAt?: number;
  updatedAt: string;
}

/** Prefix delegated session titles with `[委派]` without double-prefixing. */
export function formatDelegatedTitle(title: string): string {
  let rest = title.trim();
  while (rest.startsWith(DELEGATED_TITLE_PREFIX)) {
    rest = rest.slice(DELEGATED_TITLE_PREFIX.length).trim();
  }
  return rest ? `${DELEGATED_TITLE_PREFIX} ${rest}` : DELEGATED_TITLE_PREFIX;
}

/** Collapse whitespace and truncate delegated assistant summaries to a bounded length. */
export function buildDelegatedSummary(text: string, maxChars = 400): string {
  if (maxChars <= 0) return "";
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  if (maxChars === 1) return "…";
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Recover persisted delegation metadata from a session branch's custom `pi-web-delegated` entry. */
export function extractDelegatedMetadata(branch: readonly SessionEntry[]): DelegatedMetadata | undefined {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type !== "custom" || entry.customType !== DELEGATED_ENTRY_TYPE) continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const record = data as Record<string, unknown>;
    if (typeof record.fromMachineName !== "string" || !record.fromMachineName.trim()) continue;
    return {
      fromMachineName: record.fromMachineName,
      ...(typeof record.parentSessionId === "string" && record.parentSessionId ? { parentSessionId: record.parentSessionId } : {}),
      hop: 1,
      ...(typeof record.title === "string" && record.title ? { title: record.title } : {}),
      ...(typeof record.workspaceId === "string" && record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      ...(typeof record.createdAt === "string" && record.createdAt ? { createdAt: record.createdAt } : {}),
    };
  }
  return undefined;
}
