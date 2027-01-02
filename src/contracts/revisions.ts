/**
 * Plugin-agnostic Canvas Revision & AI-Edit Undo protocol (`revisions` capability).
 * Pure runtime-neutral types, validators, entity normalization, and best-effort helpers
 * wire-identical to `@chengzhiyi/pi-web-protocol/src/revisions.ts` (zero Node imports).
 */

export const HOSTED_REVISION_CAPABILITY = "revisions" as const;
export const HOSTED_REVISION_RESTORE_ACTION = "revision_restore" as const;
export const HOSTED_FRAME_REVISION_CHANGED = "revisionChanged" as const;

export const REVISION_LIMITS = Object.freeze({
  maxEntityIdLength: 512,
  maxSummaryLength: 160,
  maxTitleLength: 120,
  maxFormatLength: 64,
  maxCoalesceKeyLength: 128,
  maxReasonLength: 500,
  maxJsonPayloadBytes: 16 * 1024 * 1024,
  maxBinaryPayloadBytes: 32 * 1024 * 1024,
  maxExternalRefs: 256,
  defaultRetentionCount: 50,
  defaultListLimit: 30,
  maxListLimit: 100,
  defaultCoalesceWindowMs: 30_000,
});

export type RevisionActor = "agent" | "human" | "import" | "revert";
export type RevisionScope = "workspace" | "session";
export type RevisionEncoding = "json" | "utf8" | "base64";

export interface RevisionExternalRef {
  path: string;
  sha256: string;
  bytes: number;
}

export interface RevisionPayload {
  /** Plugin-owned format identifier, e.g. "excalidraw/v1", "docs/markdown/v1". */
  format: string;
  encoding: RevisionEncoding;
  /** JSON value (when "json"), UTF-8 text (when "utf8"), or base64 string (when "base64"). */
  data: unknown;
  /** Optional references to external workspace binary assets so heavy media stays out of snapshots. */
  externalRefs?: RevisionExternalRef[];
}

export interface RevisionRecordInput {
  entityId: string;
  scope?: RevisionScope;
  title?: string;
  actor: RevisionActor;
  summary: string;
  sourceAction?: string;
  pluginRev?: number;
  revertedFromRevId?: string;
  /** Coalesce consecutive human checkpoints within the host window unless separated by an AI/revert boundary. */
  coalesceKey?: string;
  payload: RevisionPayload;
}

export interface RevisionMeta {
  revId: string;
  seq: number;
  entityId: string;
  scope: RevisionScope;
  title?: string;
  actor: RevisionActor;
  summary: string;
  sourceAction?: string;
  pluginRev?: number;
  revertedFromRevId?: string;
  format: string;
  encoding: RevisionEncoding;
  sha256: string;
  bytes: number;
  createdAt: number;
}

export interface RevisionRecordResult {
  meta: RevisionMeta;
  deduplicated: boolean;
  coalesced?: boolean;
}

export interface RevisionSnapshot extends RevisionMeta {
  payload: RevisionPayload;
}

export interface RevisionListInput {
  entityId: string;
  scope?: RevisionScope;
  limit?: number;
  beforeSeq?: number;
}

export interface RevisionUndoAiTarget {
  targetRevId: string;
  targetSeq: number;
  aiRevId: string;
  aiSeq: number;
  aiSummary: string;
}

export interface RevisionListResult {
  entityId: string;
  headRevId: string | null;
  headSeq: number;
  /** Latest non-agent revision preceding the latest contiguous "agent" run at HEAD (or the previous revision if all earlier revisions were also authored by "agent"). */
  undoAiTarget: RevisionUndoAiTarget | null;
  items: RevisionMeta[];
  hasMore: boolean;
}

export interface RevisionGetInput {
  entityId: string;
  scope?: RevisionScope;
  revId: string;
}

export interface HostedRevisionRestoreInput {
  entityId: string;
  scope?: RevisionScope;
  targetRevId: string;
  targetSeq?: number;
  reason?: string;
}

export interface HostedRevisionRestoreResult {
  entityId: string;
  /** Optional secondary entity IDs aliasing the same document/canvas (e.g. `docId` <-> `file:<path>`). */
  aliasEntityIds?: string[];
  restoredToRevId: string;
  restoredToSeq: number;
  newRevId: string;
  newSeq: number;
  pluginRev?: number;
  title?: string;
  diskSync?: "synced" | "dirty" | "none";
}

export interface HostedFrameRevisionChanged {
  entityId: string;
  revId: string;
  seq: number;
  actor: RevisionActor;
  summary: string;
  /** When true (host-initiated restore/undo), frames must cancel pending auto-save timers and reload authoritatively. */
  forceReload: boolean;
}

export interface RevisionRevertNotice {
  noticeId: string;
  pluginId: string;
  alias?: string;
  entityId: string;
  /** Optional secondary entity IDs aliasing the same document/canvas so hosts match tool calls under either key. */
  aliasEntityIds?: string[];
  title?: string;
  revertedFromRevId: string;
  revertedFromSeq: number;
  revertedFromSummary: string;
  restoredToRevId: string;
  restoredToSeq: number;
  currentRevId: string;
  currentSeq: number;
  userReason?: string;
  revertedAt: number;
}

/** Browser/HTTP response DTO for `GET /api/hosted-plugins/revisions`. */
export interface HostedRevisionListResponse extends RevisionListResult {
  supportsRevisions: boolean;
  pluginId: string;
}

/** Browser/HTTP request DTO for `POST /api/hosted-plugins/revisions/restore`. */
export interface HostedRevisionRestoreApiInput {
  sessionId: string;
  pluginId: string;
  entityId: string;
  targetRevId: string;
  scope?: RevisionScope;
  reason?: string;
}

/** Browser/HTTP response DTO for `POST /api/hosted-plugins/revisions/restore`. */
export interface HostedRevisionRestoreApiResponse {
  restore: HostedRevisionRestoreResult;
  notice?: RevisionRevertNotice;
  revisions: RevisionListResult;
}

/** Bridge push event emitted when a plugin records or restores a canvas revision. */
export interface HostedRevisionChangedEvent extends HostedFrameRevisionChanged {
  sessionId: string;
  pluginId: string;
}

const ACTORS = new Set<RevisionActor>(["agent", "human", "import", "revert"]);
const SCOPES = new Set<RevisionScope>(["workspace", "session"]);
const ENCODINGS = new Set<RevisionEncoding>(["json", "utf8", "base64"]);
const FORMAT_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/i;
const REV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

function hasControlChar(value: string, includeDel = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (includeDel && code === 0x7f)) return true;
  }
  return false;
}

function isSafeWorkspaceRelPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.startsWith("/") || trimmed.includes("\\") || hasControlChar(trimmed)) {
    return false;
  }
  const parts = trimmed.split("/");
  return parts.every(part => !!part && part !== "." && part !== "..");
}

export function isRevisionActor(value: unknown): value is RevisionActor {
  return typeof value === "string" && ACTORS.has(value as RevisionActor);
}

export function isRevisionScope(value: unknown): value is RevisionScope {
  return typeof value === "string" && SCOPES.has(value as RevisionScope);
}

/**
 * Normalize a canvas/document entity identifier so hosts and plugins always agree on the same
 * per-entity revision stream key (preventing cross-canvas rollback contamination).
 */
export function normalizeRevisionEntityId(raw: unknown, panelAliasPrefix?: string): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim();
  if (!cleaned || cleaned.length > REVISION_LIMITS.maxEntityIdLength || hasControlChar(cleaned, true)) {
    return null;
  }
  const prefix = typeof panelAliasPrefix === "string" ? panelAliasPrefix.trim() : "";
  if (prefix && cleaned.startsWith(prefix) && cleaned.length > prefix.length) {
    cleaned = cleaned.slice(prefix.length).trim();
  }
  if (!cleaned) return null;
  if (cleaned.startsWith("file:")) {
    const rel = cleaned.slice("file:".length).trim().replace(/\\/g, "/");
    if (!isSafeWorkspaceRelPath(rel)) return null;
    const normalized = `file:${rel}`;
    return normalized.length <= REVISION_LIMITS.maxEntityIdLength ? normalized : null;
  }
  if (cleaned === "." || cleaned === ".." || cleaned.includes("..") || cleaned.includes("\\")) {
    return null;
  }
  return cleaned;
}

export function isRevisionExternalRef(value: unknown): value is RevisionExternalRef {
  if (!isRecord(value)) return false;
  return (
    isSafeWorkspaceRelPath(value.path) &&
    isValidSha256(value.sha256) &&
    typeof value.bytes === "number" &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0
  );
}

export function isRevisionPayload(value: unknown): value is RevisionPayload {
  if (!isRecord(value)) return false;
  if (typeof value.format !== "string" || !FORMAT_RE.test(value.format)) return false;
  if (typeof value.encoding !== "string" || !ENCODINGS.has(value.encoding as RevisionEncoding)) return false;
  if (!Object.hasOwn(value, "data") || value.data === undefined) return false;
  if (value.encoding === "utf8" && typeof value.data !== "string") return false;
  if (value.encoding === "base64" && (typeof value.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data))) {
    return false;
  }
  if (value.externalRefs !== undefined) {
    if (!Array.isArray(value.externalRefs) || value.externalRefs.length > REVISION_LIMITS.maxExternalRefs) return false;
    if (!value.externalRefs.every(isRevisionExternalRef)) return false;
  }
  return true;
}

export function isRevisionRecordInput(value: unknown): value is RevisionRecordInput {
  if (!isRecord(value)) return false;
  if (!normalizeRevisionEntityId(value.entityId)) return false;
  if (value.scope !== undefined && !isRevisionScope(value.scope)) return false;
  if (value.title !== undefined && (typeof value.title !== "string" || value.title.length > REVISION_LIMITS.maxTitleLength)) {
    return false;
  }
  if (!isRevisionActor(value.actor)) return false;
  if (typeof value.summary !== "string" || !value.summary.trim() || value.summary.length > REVISION_LIMITS.maxSummaryLength) {
    return false;
  }
  if (value.sourceAction !== undefined && (typeof value.sourceAction !== "string" || value.sourceAction.length > 80)) {
    return false;
  }
  if (value.pluginRev !== undefined && (typeof value.pluginRev !== "number" || !Number.isSafeInteger(value.pluginRev) || value.pluginRev < 0)) {
    return false;
  }
  if (value.revertedFromRevId !== undefined && (typeof value.revertedFromRevId !== "string" || !REV_ID_RE.test(value.revertedFromRevId))) {
    return false;
  }
  if (value.coalesceKey !== undefined && (typeof value.coalesceKey !== "string" || !value.coalesceKey.trim() || value.coalesceKey.length > REVISION_LIMITS.maxCoalesceKeyLength)) {
    return false;
  }
  return isRevisionPayload(value.payload);
}

export function isHostedRevisionRestoreInput(value: unknown): value is HostedRevisionRestoreInput {
  if (!isRecord(value)) return false;
  if (!normalizeRevisionEntityId(value.entityId)) return false;
  if (value.scope !== undefined && !isRevisionScope(value.scope)) return false;
  if (typeof value.targetRevId !== "string" || !REV_ID_RE.test(value.targetRevId)) return false;
  if (value.targetSeq !== undefined && (typeof value.targetSeq !== "number" || !Number.isSafeInteger(value.targetSeq) || value.targetSeq < 1)) {
    return false;
  }
  if (value.reason !== undefined && (typeof value.reason !== "string" || value.reason.length > REVISION_LIMITS.maxReasonLength)) {
    return false;
  }
  return true;
}

export function isHostedFrameRevisionChanged(value: unknown): value is HostedFrameRevisionChanged {
  if (!isRecord(value)) return false;
  return (
    normalizeRevisionEntityId(value.entityId) !== null &&
    typeof value.revId === "string" &&
    REV_ID_RE.test(value.revId) &&
    typeof value.seq === "number" &&
    Number.isSafeInteger(value.seq) &&
    value.seq >= 1 &&
    isRevisionActor(value.actor) &&
    typeof value.summary === "string" &&
    value.summary.length <= REVISION_LIMITS.maxSummaryLength &&
    typeof value.forceReload === "boolean"
  );
}

export function isHostedRevisionChangedEvent(value: unknown): value is HostedRevisionChangedEvent {
  if (!isRecord(value)) return false;
  return (
    typeof value.sessionId === "string" &&
    value.sessionId.length > 0 &&
    value.sessionId.length <= 200 &&
    typeof value.pluginId === "string" &&
    value.pluginId.length > 0 &&
    value.pluginId.length <= 214 &&
    isHostedFrameRevisionChanged(value)
  );
}

export function isRevisionsUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; reason?: unknown; message?: unknown };
  const text = `${String(e.code ?? "")} ${String(e.reason ?? "")} ${String(e.message ?? "")}`;
  return /method_denied|capability_denied|unknown_method|unsupported|not_implemented|unexpected broker|payload_too_large/i.test(text);
}

type RevisionBrokerLike = {
  call(method: string, input?: unknown): Promise<unknown>;
};

export async function recordRevisionBestEffort(
  broker: RevisionBrokerLike | null | undefined,
  input: RevisionRecordInput,
): Promise<RevisionRecordResult | null> {
  if (!broker) return null;
  const entityId = normalizeRevisionEntityId(input.entityId);
  if (!entityId) return null;
  const summary = input.summary.trim().slice(0, REVISION_LIMITS.maxSummaryLength);
  if (!summary) return null;
  const normalized: RevisionRecordInput = {
    ...input,
    entityId,
    summary,
    ...(input.title !== undefined ? { title: input.title.trim().slice(0, REVISION_LIMITS.maxTitleLength) } : {}),
  };
  try {
    return (await broker.call("revisions.record", normalized)) as RevisionRecordResult;
  } catch (error) {
    if (isRevisionsUnsupportedError(error)) return null;
    return null;
  }
}

export interface RecordAiEditRevisionsInput {
  entityId: string;
  scope?: RevisionScope;
  title?: string;
  sourceAction?: string;
  summary: string;
  beforePayload?: RevisionPayload | null;
  beforePluginRev?: number;
  beforeTitle?: string;
  afterPayload: RevisionPayload;
  afterPluginRev?: number;
}

export async function recordAiEditRevisions(
  broker: RevisionBrokerLike | null | undefined,
  params: RecordAiEditRevisionsInput,
): Promise<{ baseline: RevisionRecordResult | null; applied: RevisionRecordResult | null }> {
  if (!broker) return { baseline: null, applied: null };
  let baseline: RevisionRecordResult | null = null;
  if (params.beforePayload) {
    baseline = await recordRevisionBestEffort(broker, {
      entityId: params.entityId,
      scope: params.scope,
      title: params.beforeTitle ?? params.title,
      actor: "human",
      summary: "State before AI edit",
      ...(params.beforePluginRev !== undefined ? { pluginRev: params.beforePluginRev } : {}),
      payload: params.beforePayload,
    });
  }
  const applied = await recordRevisionBestEffort(broker, {
    entityId: params.entityId,
    scope: params.scope,
    title: params.title,
    actor: "agent",
    summary: params.summary,
    ...(params.sourceAction ? { sourceAction: params.sourceAction } : {}),
    ...(params.afterPluginRev !== undefined ? { pluginRev: params.afterPluginRev } : {}),
    payload: params.afterPayload,
  });
  return { baseline, applied };
}
