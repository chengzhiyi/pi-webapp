import type { FleetSnapshotView } from "../../contracts/fleet.ts";

export const MAX_WARM_REMOTE_STAGES = 2;

export interface RemoteStageEntry {
  peerId: string;
  machineName: string;
  url: string;
  origin: string;
  linkType: string;
  rttMs?: number;
  embeddedSupported: boolean;
  ready: boolean;
  legacyFallback: boolean;
  workspaceId?: string;
  sessionId?: string;
  path?: string | null;
  title?: string;
  idle?: boolean;
  pendingApprovalCount?: number;
  lastUsedAt: number;
}

export type RemoteStageEntryInput = Omit<RemoteStageEntry, "ready" | "legacyFallback" | "lastUsedAt"> & {
  ready?: boolean;
  legacyFallback?: boolean;
  lastUsedAt?: number;
};

export interface RemoteStageMetadataPatch {
  workspaceId?: string | null;
  sessionId?: string | null;
  title?: string;
  idle?: boolean;
  pendingApprovalCount?: number;
}

function applyMetadataPatch(entry: RemoteStageEntry, patch: RemoteStageMetadataPatch): RemoteStageEntry {
  const nextWorkspaceId = patch.workspaceId === undefined
    ? entry.workspaceId
    : patch.workspaceId === null
      ? undefined
      : patch.workspaceId;
  const nextSessionId = patch.sessionId === undefined
    ? entry.sessionId
    : patch.sessionId === null
      ? undefined
      : patch.sessionId;
  return {
    ...entry,
    ...(nextWorkspaceId === undefined ? {} : { workspaceId: nextWorkspaceId }),
    ...(nextSessionId === undefined ? {} : { sessionId: nextSessionId }),
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(patch.idle === undefined ? {} : { idle: patch.idle }),
    ...(patch.pendingApprovalCount === undefined ? {} : { pendingApprovalCount: patch.pendingApprovalCount }),
  };
}

function stripNullableIds(entry: RemoteStageEntry, patch: RemoteStageMetadataPatch): RemoteStageEntry {
  const updated = applyMetadataPatch(entry, patch);
  if (patch.workspaceId === null) delete updated.workspaceId;
  if (patch.sessionId === null) delete updated.sessionId;
  return updated;
}

/**
 * Insert or promote a warm remote stage entry to the MRU tail and evict the
 * least-recently-used entries beyond `MAX_WARM_REMOTE_STAGES`.
 */
export function upsertWarmStage(
  entries: readonly RemoteStageEntry[],
  input: RemoteStageEntryInput,
  now = Date.now(),
): RemoteStageEntry[] {
  const existingIndex = entries.findIndex((entry) => entry.peerId === input.peerId);
  const existing = existingIndex >= 0 ? entries[existingIndex] : undefined;
  const sameEndpoint = existing !== undefined && existing.url === input.url && existing.origin === input.origin;

  const merged: RemoteStageEntry = {
    peerId: input.peerId,
    machineName: input.machineName,
    url: input.url,
    origin: input.origin,
    linkType: input.linkType,
    embeddedSupported: input.embeddedSupported,
    ready: input.ready ?? (sameEndpoint ? existing.ready : false),
    legacyFallback: input.legacyFallback ?? (sameEndpoint ? existing.legacyFallback : false),
    lastUsedAt: input.lastUsedAt ?? now,
    ...(input.rttMs !== undefined
      ? { rttMs: input.rttMs }
      : existing?.rttMs !== undefined
        ? { rttMs: existing.rttMs }
        : {}),
    ...(input.workspaceId !== undefined
      ? { workspaceId: input.workspaceId }
      : existing?.workspaceId !== undefined
        ? { workspaceId: existing.workspaceId }
        : {}),
    ...(input.sessionId !== undefined
      ? { sessionId: input.sessionId }
      : existing?.sessionId !== undefined
        ? { sessionId: existing.sessionId }
        : {}),
    ...(input.path !== undefined
      ? { path: input.path }
      : existing?.path !== undefined
        ? { path: existing.path }
        : {}),
    ...(input.title !== undefined
      ? { title: input.title }
      : sameEndpoint && existing.title !== undefined
        ? { title: existing.title }
        : {}),
    ...(input.idle !== undefined
      ? { idle: input.idle }
      : sameEndpoint && existing.idle !== undefined
        ? { idle: existing.idle }
        : {}),
    ...(input.pendingApprovalCount !== undefined
      ? { pendingApprovalCount: input.pendingApprovalCount }
      : sameEndpoint && existing.pendingApprovalCount !== undefined
        ? { pendingApprovalCount: existing.pendingApprovalCount }
        : {}),
  };

  const remaining = existingIndex >= 0
    ? entries.filter((entry) => entry.peerId !== input.peerId)
    : entries.slice();
  const next = [...remaining, merged];
  return next.length > MAX_WARM_REMOTE_STAGES
    ? next.slice(next.length - MAX_WARM_REMOTE_STAGES)
    : next;
}

export function markStageReady(
  entries: readonly RemoteStageEntry[],
  peerId: string,
  state?: RemoteStageMetadataPatch,
): RemoteStageEntry[] {
  const index = entries.findIndex((entry) => entry.peerId === peerId);
  if (index < 0) return entries as RemoteStageEntry[];
  const base: RemoteStageEntry = {
    ...entries[index]!,
    ready: true,
    legacyFallback: false,
  };
  const updated = state ? stripNullableIds(base, state) : base;
  return entries.map((entry, idx) => (idx === index ? updated : entry));
}

export function updateStageState(
  entries: readonly RemoteStageEntry[],
  peerId: string,
  state: RemoteStageMetadataPatch,
): RemoteStageEntry[] {
  const index = entries.findIndex((entry) => entry.peerId === peerId);
  if (index < 0) return entries as RemoteStageEntry[];
  const updated = stripNullableIds(entries[index]!, state);
  return entries.map((entry, idx) => (idx === index ? updated : entry));
}

export function markStageLegacy(
  entries: readonly RemoteStageEntry[],
  peerId: string,
): RemoteStageEntry[] {
  const index = entries.findIndex((entry) => entry.peerId === peerId);
  if (index < 0 || entries[index]!.legacyFallback) return entries as RemoteStageEntry[];
  return entries.map((entry, idx) => (idx === index ? { ...entry, legacyFallback: true } : entry));
}

export function pruneUnavailableStages(
  entries: readonly RemoteStageEntry[],
  fleet: FleetSnapshotView,
): RemoteStageEntry[] {
  const available = new Set(
    fleet.machines
      .filter((machine) => machine.online && machine.webappState === "running")
      .map((machine) => machine.nodeId),
  );
  const next = entries.filter((entry) => available.has(entry.peerId));
  return next.length === entries.length ? (entries as RemoteStageEntry[]) : next;
}

/**
 * Preserve DOM mount order for warm iframes so LRU promotion never reparents
 * an existing iframe (which would destroy its browsing context and reload it).
 * Existing warm peers remain in `previousOrder`; dropped peers are removed and
 * newly opened peers are appended at the tail.
 */
export function orderStagesForMount(
  entries: readonly RemoteStageEntry[],
  previousOrder: readonly string[],
): RemoteStageEntry[] {
  const remaining = new Map(entries.map((entry) => [entry.peerId, entry]));
  const ordered: RemoteStageEntry[] = [];
  for (const peerId of previousOrder) {
    const entry = remaining.get(peerId);
    if (!entry) continue;
    remaining.delete(peerId);
    ordered.push(entry);
  }
  for (const entry of remaining.values()) {
    ordered.push(entry);
  }
  return ordered;
}
