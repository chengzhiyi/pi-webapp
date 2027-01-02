import { randomBytes } from "node:crypto";
import { open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { HostedInvocation, HostedScope } from "@chengzhiyi/pi-web-protocol";
import {
  normalizeRevisionEntityId,
  REVISION_LIMITS,
  type RevisionActor,
  type RevisionEncoding,
  type RevisionExternalRef,
  type RevisionListResult,
  type RevisionMeta,
  type RevisionPayload,
  type RevisionRecordResult,
  type RevisionRevertNotice,
  type RevisionScope,
  type RevisionSnapshot,
  type RevisionUndoAiTarget,
} from "#contracts/revisions.ts";
import { HostedPluginError } from "../runtime/errors.ts";
import { sha256 } from "../state/resources.ts";
import { atomicJson, privateDirectory, readJson, withStorageLock } from "../state/storage.ts";

const DEFAULT_MAX_REVISIONS_PER_ENTITY = REVISION_LIMITS.defaultRetentionCount;
const DEFAULT_MAX_BYTES_PER_ENTITY = 64 * 1024 * 1024;
const MAX_STREAM_JSON_BYTES = 16 * 1024 * 1024;
const MAX_NOTICES_PER_SESSION = 40;

const REVISION_ACTORS = new Set<RevisionActor>(["agent", "human", "import", "revert"]);
const ENCODINGS = new Set<RevisionEncoding>(["json", "utf8", "base64"]);
const FORMAT_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/i;
const SHA256_RE = /^[a-f0-9]{64}$/;
const IGNORED_ID_KEYS = new Set([
  "sessionId",
  "workspaceId",
  "pluginId",
  "requestId",
  "jobId",
  "revId",
  "targetRevId",
  "revertedFromRevId",
  "noticeId",
  "mountId",
  "toolCallId",
  "refId",
  "selectionId",
  "assetId",
  "snapshotId",
  "downloadId",
  "deviceId",
]);

interface StoredRevisionEntry extends RevisionMeta {
  compressed: boolean;
  storedBytes: number;
  coalesceKey?: string;
  coalesceStartedAt?: number;
  externalRefs?: RevisionExternalRef[];
}

interface RevisionStreamFile {
  version: 1;
  entityId: string;
  scope: RevisionScope;
  nextSeq: number;
  items: StoredRevisionEntry[];
}

function assertObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HostedPluginError("invalid_input", "Expected object input for revision broker", { status: 400 });
  }
  return raw as Record<string, unknown>;
}

function assertScope(raw: unknown): RevisionScope {
  if (raw === undefined || raw === "workspace") return "workspace";
  if (raw === "session") return "session";
  throw new HostedPluginError("invalid_input", `Invalid revision scope: ${String(raw)}`, { status: 400 });
}

function assertEntityId(raw: unknown): string {
  const id = normalizeRevisionEntityId(raw);
  if (!id) throw new HostedPluginError("invalid_input", "Invalid revision entityId", { status: 400 });
  return id;
}

function parseExternalRefs(raw: unknown): RevisionExternalRef[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > REVISION_LIMITS.maxExternalRefs) {
    throw new HostedPluginError("invalid_input", "Invalid externalRefs array", { status: 400 });
  }
  const out: RevisionExternalRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HostedPluginError("invalid_input", "Invalid externalRef entry", { status: 400 });
    }
    const r = item as Record<string, unknown>;
    if (
      typeof r.path !== "string"
      || !r.path.trim()
      || r.path.startsWith("/")
      || r.path.includes("..")
      || typeof r.sha256 !== "string"
      || !SHA256_RE.test(r.sha256)
      || typeof r.bytes !== "number"
      || !Number.isSafeInteger(r.bytes)
      || r.bytes < 0
    ) {
      throw new HostedPluginError("invalid_input", "Invalid externalRef fields", { status: 400 });
    }
    out.push({ path: r.path.trim().replaceAll("\\", "/"), sha256: r.sha256, bytes: r.bytes });
  }
  return out.length > 0 ? out : undefined;
}

function encodeRevisionPayload(rawPayload: unknown): {
  format: string;
  encoding: RevisionEncoding;
  rawBytes: Buffer;
  storedBytes: Buffer;
  compressed: boolean;
  digest: string;
  externalRefs?: RevisionExternalRef[];
} {
  const payload = assertObject(rawPayload);
  const format = typeof payload.format === "string" && FORMAT_RE.test(payload.format) ? payload.format : "";
  if (!format) throw new HostedPluginError("invalid_input", "Invalid revision payload format", { status: 400 });
  const encoding = typeof payload.encoding === "string" && ENCODINGS.has(payload.encoding as RevisionEncoding)
    ? (payload.encoding as RevisionEncoding)
    : null;
  if (!encoding) throw new HostedPluginError("invalid_input", "Invalid revision payload encoding", { status: 400 });
  if (!Object.hasOwn(payload, "data") || payload.data === undefined) {
    throw new HostedPluginError("invalid_input", "Missing revision payload data", { status: 400 });
  }
  const externalRefs = parseExternalRefs(payload.externalRefs);

  let rawBytes: Buffer;
  if (encoding === "json") {
    const serialized = JSON.stringify(payload.data);
    if (serialized === undefined) throw new HostedPluginError("invalid_input", "Revision JSON payload is not serializable", { status: 400 });
    rawBytes = Buffer.from(serialized, "utf8");
  } else if (encoding === "utf8") {
    if (typeof payload.data !== "string") throw new HostedPluginError("invalid_input", "UTF-8 payload data must be a string", { status: 400 });
    rawBytes = Buffer.from(payload.data, "utf8");
  } else {
    if (typeof payload.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload.data)) {
      throw new HostedPluginError("invalid_input", "Base64 payload data must be valid base64", { status: 400 });
    }
    rawBytes = Buffer.from(payload.data, "base64");
  }

  const maxBytes = encoding === "base64" ? REVISION_LIMITS.maxBinaryPayloadBytes : REVISION_LIMITS.maxJsonPayloadBytes;
  if (rawBytes.length > maxBytes) {
    throw new HostedPluginError("payload_too_large", `Revision payload exceeds ${maxBytes} byte limit`, { status: 413 });
  }

  const digestSource = externalRefs?.length
    ? Buffer.concat([rawBytes, Buffer.from(JSON.stringify(externalRefs), "utf8")])
    : rawBytes;
  const digest = sha256(digestSource);

  let storedBytes = rawBytes;
  let compressed = false;
  if (rawBytes.length >= 256) {
    const gz = gzipSync(rawBytes, { level: 6 });
    if (gz.length < rawBytes.length * 0.95) {
      storedBytes = gz;
      compressed = true;
    }
  }
  return { format, encoding, rawBytes, storedBytes, compressed, digest, externalRefs };
}

function decodeRevisionPayload(entry: StoredRevisionEntry, raw: Buffer): RevisionPayload {
  const decoded = entry.compressed ? gunzipSync(raw) : raw;
  let data: unknown;
  if (entry.encoding === "json") {
    data = JSON.parse(decoded.toString("utf8"));
  } else if (entry.encoding === "utf8") {
    data = decoded.toString("utf8");
  } else {
    data = decoded.toString("base64");
  }
  return {
    format: entry.format,
    encoding: entry.encoding,
    data,
    ...(entry.externalRefs ? { externalRefs: entry.externalRefs } : {}),
  };
}

function toPublicMeta(entry: StoredRevisionEntry): RevisionMeta {
  return {
    revId: entry.revId,
    seq: entry.seq,
    entityId: entry.entityId,
    scope: entry.scope,
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    actor: entry.actor,
    summary: entry.summary,
    ...(entry.sourceAction !== undefined ? { sourceAction: entry.sourceAction } : {}),
    ...(entry.pluginRev !== undefined ? { pluginRev: entry.pluginRev } : {}),
    ...(entry.revertedFromRevId !== undefined ? { revertedFromRevId: entry.revertedFromRevId } : {}),
    format: entry.format,
    encoding: entry.encoding,
    sha256: entry.sha256,
    bytes: entry.bytes,
    createdAt: entry.createdAt,
  };
}

/**
 * Computes the 1-click Undo-AI target when HEAD is `"agent"`:
 * walks backward across the contiguous `"agent"` run at HEAD to find the latest non-agent revision,
 * falling back to `items[items.length - 2]` when all earlier revisions were also authored by `"agent"`.
 */
export function computeUndoAiTarget(items: readonly RevisionMeta[]): RevisionUndoAiTarget | null {
  if (items.length < 2) return null;
  const head = items[items.length - 1]!;
  if (head.actor !== "agent") return null;
  let target = items[items.length - 2]!;
  for (let i = items.length - 2; i >= 0; i -= 1) {
    if (items[i]!.actor !== "agent") {
      target = items[i]!;
      break;
    }
  }
  return {
    targetRevId: target.revId,
    targetSeq: target.seq,
    aiRevId: head.revId,
    aiSeq: head.seq,
    aiSummary: head.summary,
  };
}

function pruneRevisionStream(
  stream: RevisionStreamFile,
  maxRevisionsPerEntity: number,
  maxBytesPerEntity: number,
): boolean {
  let pruned = false;
  const protectedIds = new Set<string>();
  const head = stream.items[stream.items.length - 1];
  if (head) protectedIds.add(head.revId);
  const undoTarget = computeUndoAiTarget(stream.items);
  if (undoTarget) protectedIds.add(undoTarget.targetRevId);
  // Protect the most recent human/import milestone so long AI runs never evict the latest user checkpoint.
  for (let i = stream.items.length - 1; i >= 0; i -= 1) {
    const it = stream.items[i]!;
    if (it.actor === "human" || it.actor === "import") {
      protectedIds.add(it.revId);
      break;
    }
  }

  const uniqueBytes = () => {
    const seen = new Map<string, number>();
    for (const item of stream.items) {
      if (!seen.has(item.sha256)) seen.set(item.sha256, item.storedBytes);
    }
    let total = 0;
    for (const size of seen.values()) total += size;
    return total;
  };

  const pickVictimIndex = (): number => {
    for (let i = 0; i < stream.items.length; i += 1) {
      const it = stream.items[i]!;
      if (!protectedIds.has(it.revId) && it.actor === "human") return i;
    }
    for (let i = 0; i < stream.items.length; i += 1) {
      const it = stream.items[i]!;
      if (!protectedIds.has(it.revId)) return i;
    }
    return -1;
  };

  while (
    stream.items.length > maxRevisionsPerEntity
    || (stream.items.length > 2 && uniqueBytes() > maxBytesPerEntity)
  ) {
    const victim = pickVictimIndex();
    if (victim < 0) break;
    stream.items.splice(victim, 1);
    pruned = true;
  }
  return pruned;
}

export interface HostedRevisionRecordedEvent {
  pluginId: string;
  scope: HostedScope;
  meta: RevisionMeta;
  deduplicated: boolean;
  coalesced?: boolean;
}

export interface HostedRevisionStoreOptions {
  maxRevisionsPerEntity?: number;
  maxBytesPerEntity?: number;
  coalesceWindowMs?: number;
  now?: () => number;
  onRecorded?: (event: HostedRevisionRecordedEvent) => void;
}

/**
 * Per-plugin CAS + gzip revision store under `<storageRoot>/<sha256(pluginId)>/revisions/`.
 * Concurrency-safe across processes via `withStorageLock` and atomic JSON writes.
 */
export class HostedRevisionStore {
  readonly storageRoot: string;
  private readonly maxRevisionsPerEntity: number;
  private readonly maxBytesPerEntity: number;
  private readonly coalesceWindowMs: number;
  private readonly now: () => number;
  private readonly onRecorded?: (event: HostedRevisionRecordedEvent) => void;

  constructor(storageRoot: string, options: HostedRevisionStoreOptions = {}) {
    this.storageRoot = storageRoot;
    this.maxRevisionsPerEntity = Math.max(2, options.maxRevisionsPerEntity ?? DEFAULT_MAX_REVISIONS_PER_ENTITY);
    this.maxBytesPerEntity = Math.max(1024, options.maxBytesPerEntity ?? DEFAULT_MAX_BYTES_PER_ENTITY);
    this.coalesceWindowMs = Math.max(0, options.coalesceWindowMs ?? REVISION_LIMITS.defaultCoalesceWindowMs);
    this.now = options.now ?? (() => Date.now());
    this.onRecorded = options.onRecorded;
  }

  revRoot(pluginId: string): string {
    return join(this.storageRoot, sha256(pluginId), "revisions");
  }

  private streamPath(pluginId: string, scope: HostedScope, revScope: RevisionScope, entityId: string): string {
    const { workspaceId, cwd, sessionId } = scope;
    if (!workspaceId || !cwd || !sessionId) {
      throw new HostedPluginError("invalid_scope", "Missing authenticated invocation scope", { status: 400 });
    }
    const owner = revScope === "workspace"
      ? JSON.stringify([workspaceId, cwd])
      : JSON.stringify([workspaceId, cwd, sessionId]);
    return join(this.revRoot(pluginId), "streams", `${sha256(`${owner}:rev:${entityId}`)}.json`);
  }

  private blobPath(pluginId: string, digest: string, compressed: boolean): string {
    return join(this.revRoot(pluginId), "blobs", digest.slice(0, 2), `${digest}.${compressed ? "gz" : "bin"}`);
  }

  private async writeBlobAtomic(pluginId: string, digest: string, compressed: boolean, bytes: Buffer): Promise<void> {
    const dest = this.blobPath(pluginId, digest, compressed);
    const existing = await stat(dest).catch(() => null);
    if (existing?.isFile() && existing.size === bytes.length) return;
    await privateDirectory(join(this.revRoot(pluginId), "blobs", digest.slice(0, 2)));
    const tmp = `${dest}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (err) {
      await handle.close().catch(() => {});
      await unlink(tmp).catch(() => {});
      throw err;
    }
    await handle.close();
    try {
      await rename(tmp, dest);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  private async unlinkBlobIfUnused(pluginId: string, digest: string, compressed: boolean): Promise<void> {
    const root = this.revRoot(pluginId);
    const streamsDir = join(root, "streams");
    const targetKey = `${digest}.${compressed ? "gz" : "bin"}`;
    const streamFiles = await readdir(streamsDir).catch(() => []);
    for (const file of streamFiles) {
      if (!file.endsWith(".json")) continue;
      const parsed = await readJson<RevisionStreamFile>(join(streamsDir, file), MAX_STREAM_JSON_BYTES).catch(() => null);
      if (!parsed || !Array.isArray(parsed.items)) continue;
      for (const entry of parsed.items) {
        if (`${entry.sha256}.${entry.compressed ? "gz" : "bin"}` === targetKey) {
          return;
        }
      }
    }
    await unlink(this.blobPath(pluginId, digest, compressed)).catch(() => {});
  }

  private async gcOrphanBlobs(pluginId: string): Promise<void> {
    const root = this.revRoot(pluginId);
    const streamsDir = join(root, "streams");
    const blobsDir = join(root, "blobs");
    const streamFiles = await readdir(streamsDir).catch(() => []);
    const liveKeys = new Set<string>();
    for (const file of streamFiles) {
      if (!file.endsWith(".json")) continue;
      const parsed = await readJson<RevisionStreamFile>(join(streamsDir, file), MAX_STREAM_JSON_BYTES).catch(() => null);
      if (!parsed || !Array.isArray(parsed.items)) continue;
      for (const entry of parsed.items) {
        liveKeys.add(`${entry.sha256}.${entry.compressed ? "gz" : "bin"}`);
      }
    }
    const prefixes = await readdir(blobsDir).catch(() => []);
    for (const prefix of prefixes) {
      const subDir = join(blobsDir, prefix);
      const files = await readdir(subDir).catch(() => []);
      for (const name of files) {
        if (name.endsWith(".tmp")) continue;
        if (!liveKeys.has(name)) {
          await unlink(join(subDir, name)).catch(() => {});
        }
      }
    }
  }

  async record(pluginId: string, invocation: HostedInvocation, rawInput: unknown): Promise<RevisionRecordResult> {
    const input = assertObject(rawInput);
    const entityId = assertEntityId(input.entityId);
    const revScope = assertScope(input.scope);
    const actor = typeof input.actor === "string" && REVISION_ACTORS.has(input.actor as RevisionActor)
      ? (input.actor as RevisionActor)
      : null;
    if (!actor) throw new HostedPluginError("invalid_input", "Invalid revision actor", { status: 400 });
    const summary = typeof input.summary === "string" ? input.summary.trim().slice(0, REVISION_LIMITS.maxSummaryLength) : "";
    if (!summary) throw new HostedPluginError("invalid_input", "Revision summary is required", { status: 400 });
    const title = typeof input.title === "string" && input.title.trim()
      ? input.title.trim().slice(0, REVISION_LIMITS.maxTitleLength)
      : undefined;
    const sourceAction = typeof input.sourceAction === "string" && input.sourceAction.trim()
      ? input.sourceAction.trim().slice(0, 80)
      : undefined;
    const pluginRev = typeof input.pluginRev === "number" && Number.isSafeInteger(input.pluginRev) && input.pluginRev >= 0
      ? input.pluginRev
      : undefined;
    const revertedFromRevId = typeof input.revertedFromRevId === "string" && input.revertedFromRevId.trim()
      ? input.revertedFromRevId.trim().slice(0, 80)
      : undefined;
    const coalesceKey = typeof input.coalesceKey === "string" && input.coalesceKey.trim()
      ? input.coalesceKey.trim().slice(0, REVISION_LIMITS.maxCoalesceKeyLength)
      : undefined;

    const encoded = encodeRevisionPayload(input.payload);
    const now = this.now();
    const root = this.revRoot(pluginId);

    const result = await withStorageLock(root, async () => {
      const filePath = this.streamPath(pluginId, invocation.scope, revScope, entityId);
      await privateDirectory(join(root, "streams"));
      const existing = await readJson<RevisionStreamFile>(filePath, MAX_STREAM_JSON_BYTES);
      const stream: RevisionStreamFile = existing && Array.isArray(existing.items)
        ? existing
        : { version: 1, entityId, scope: revScope, nextSeq: 1, items: [] };

      const head = stream.items[stream.items.length - 1];
      if (head && head.sha256 === encoded.digest && actor !== "revert") {
        return { meta: toPublicMeta(head), deduplicated: true };
      }

      await this.writeBlobAtomic(pluginId, encoded.digest, encoded.compressed, encoded.storedBytes);

      if (
        actor === "human"
        && coalesceKey
        && head
        && head.actor === "human"
        && head.coalesceKey === coalesceKey
        && now - (head.coalesceStartedAt ?? head.createdAt) <= this.coalesceWindowMs
      ) {
        const replacedDigest = head.sha256;
        const replacedCompressed = head.compressed;
        head.coalesceStartedAt = head.coalesceStartedAt ?? head.createdAt;
        head.title = title ?? head.title;
        head.summary = summary;
        head.sourceAction = sourceAction ?? head.sourceAction;
        head.pluginRev = pluginRev ?? head.pluginRev;
        head.format = encoded.format;
        head.encoding = encoded.encoding;
        head.sha256 = encoded.digest;
        head.bytes = encoded.rawBytes.length;
        head.storedBytes = encoded.storedBytes.length;
        head.compressed = encoded.compressed;
        head.externalRefs = encoded.externalRefs;
        head.createdAt = now;
        await atomicJson(filePath, stream);
        if (replacedDigest !== encoded.digest) {
          const stillUsedInStream = stream.items.some(
            it => it.sha256 === replacedDigest && it.compressed === replacedCompressed,
          );
          if (!stillUsedInStream) {
            await this.unlinkBlobIfUnused(pluginId, replacedDigest, replacedCompressed);
          }
        }
        return { meta: toPublicMeta(head), deduplicated: false, coalesced: true };
      }

      const seq = stream.nextSeq;
      stream.nextSeq = seq + 1;
      const revId = `rev_${String(seq).padStart(4, "0")}_${randomBytes(3).toString("hex")}`;
      const entry: StoredRevisionEntry = {
        revId,
        seq,
        entityId,
        scope: revScope,
        ...(title !== undefined ? { title } : {}),
        actor,
        summary,
        ...(sourceAction !== undefined ? { sourceAction } : {}),
        ...(pluginRev !== undefined ? { pluginRev } : {}),
        ...(revertedFromRevId !== undefined ? { revertedFromRevId } : {}),
        ...(coalesceKey !== undefined ? { coalesceKey, coalesceStartedAt: now } : {}),
        format: encoded.format,
        encoding: encoded.encoding,
        sha256: encoded.digest,
        bytes: encoded.rawBytes.length,
        storedBytes: encoded.storedBytes.length,
        compressed: encoded.compressed,
        ...(encoded.externalRefs ? { externalRefs: encoded.externalRefs } : {}),
        createdAt: now,
      };
      stream.items.push(entry);
      const needsGc = pruneRevisionStream(stream, this.maxRevisionsPerEntity, this.maxBytesPerEntity);
      await atomicJson(filePath, stream);
      if (needsGc) await this.gcOrphanBlobs(pluginId);
      return { meta: toPublicMeta(entry), deduplicated: false };
    });

    if (this.onRecorded) {
      try {
        this.onRecorded({
          pluginId,
          scope: invocation.scope,
          meta: result.meta,
          deduplicated: result.deduplicated,
          ...(result.coalesced ? { coalesced: true } : {}),
        });
      } catch {
        // Notification listeners must never fail a committed revision write.
      }
    }
    return result;
  }

  private formatListResult(
    entityId: string,
    stream: RevisionStreamFile | null,
    limit: number,
    beforeSeq?: number,
  ): RevisionListResult {
    if (!stream || stream.items.length === 0) {
      return { entityId, headRevId: null, headSeq: 0, undoAiTarget: null, items: [], hasMore: false };
    }
    const head = stream.items[stream.items.length - 1]!;
    const filtered = beforeSeq !== undefined
      ? stream.items.filter(item => item.seq < beforeSeq)
      : stream.items;
    const sliceStart = Math.max(0, filtered.length - limit);
    const items = filtered.slice(sliceStart).reverse().map(toPublicMeta);
    return {
      entityId,
      headRevId: head.revId,
      headSeq: head.seq,
      undoAiTarget: computeUndoAiTarget(stream.items),
      items,
      hasMore: sliceStart > 0,
    };
  }

  async listForScope(
    pluginId: string,
    scope: HostedScope,
    rawInput: unknown,
    options?: { autoFallbackScope?: boolean },
  ): Promise<RevisionListResult> {
    const input = assertObject(rawInput);
    const entityId = assertEntityId(input.entityId);
    const explicitScope = input.scope !== undefined ? assertScope(input.scope) : undefined;
    const limitRaw = typeof input.limit === "number" && Number.isSafeInteger(input.limit)
      ? input.limit
      : REVISION_LIMITS.defaultListLimit;
    const limit = Math.min(REVISION_LIMITS.maxListLimit, Math.max(1, limitRaw));
    const beforeSeq = typeof input.beforeSeq === "number" && Number.isSafeInteger(input.beforeSeq) && input.beforeSeq > 0
      ? input.beforeSeq
      : undefined;

    return withStorageLock(this.revRoot(pluginId), async () => {
      const primaryScope: RevisionScope = explicitScope ?? "workspace";
      const primary = await readJson<RevisionStreamFile>(
        this.streamPath(pluginId, scope, primaryScope, entityId),
        MAX_STREAM_JSON_BYTES,
      );
      if (primary && primary.items.length > 0) {
        return this.formatListResult(entityId, primary, limit, beforeSeq);
      }
      if (!explicitScope && options?.autoFallbackScope) {
        const fallback = await readJson<RevisionStreamFile>(
          this.streamPath(pluginId, scope, "session", entityId),
          MAX_STREAM_JSON_BYTES,
        );
        if (fallback && fallback.items.length > 0) {
          return this.formatListResult(entityId, fallback, limit, beforeSeq);
        }
      }
      return this.formatListResult(entityId, null, limit, beforeSeq);
    });
  }

  async list(pluginId: string, invocation: HostedInvocation, rawInput: unknown): Promise<RevisionListResult> {
    return this.listForScope(pluginId, invocation.scope, rawInput, { autoFallbackScope: false });
  }

  async get(pluginId: string, invocation: HostedInvocation, rawInput: unknown): Promise<RevisionSnapshot | null> {
    const input = assertObject(rawInput);
    const entityId = assertEntityId(input.entityId);
    const revScope = assertScope(input.scope);
    const revId = typeof input.revId === "string" && input.revId.trim() ? input.revId.trim() : "";
    if (!revId) throw new HostedPluginError("invalid_input", "Missing revision revId", { status: 400 });

    return withStorageLock(this.revRoot(pluginId), async () => {
      const filePath = this.streamPath(pluginId, invocation.scope, revScope, entityId);
      const stream = await readJson<RevisionStreamFile>(filePath, MAX_STREAM_JSON_BYTES);
      const entry = stream?.items.find(item => item.revId === revId);
      if (!entry) return null;
      let raw: Buffer;
      try {
        raw = await readFile(this.blobPath(pluginId, entry.sha256, entry.compressed));
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new HostedPluginError("revision_blob_missing", `Revision snapshot blob for ${revId} is missing on disk`, { status: 409 });
        }
        throw error;
      }
      return { ...toPublicMeta(entry), payload: decodeRevisionPayload(entry, raw) };
    });
  }
}

interface StoredRevertEntry {
  notice: RevisionRevertNotice;
  consumed: boolean;
}

function normalizeEntityFilter(entityIdOrIds?: string | readonly string[]): Set<string> | null {
  if (!entityIdOrIds) return null;
  const rawList = typeof entityIdOrIds === "string" ? [entityIdOrIds] : entityIdOrIds;
  const set = new Set<string>();
  for (const raw of rawList) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    set.add(normalizeRevisionEntityId(raw) ?? raw.trim());
  }
  return set.size > 0 ? set : null;
}

function noticeMatchesEntityFilter(notice: RevisionRevertNotice, filter: Set<string> | null): boolean {
  if (!filter) return true;
  const primary = normalizeRevisionEntityId(notice.entityId) ?? notice.entityId;
  if (filter.has(primary)) return true;
  if (Array.isArray(notice.aliasEntityIds)) {
    for (const alias of notice.aliasEntityIds) {
      const normalized = normalizeRevisionEntityId(alias) ?? alias;
      if (filter.has(normalized)) return true;
    }
  }
  return false;
}

/**
 * Tracks user-initiated canvas reverts per session so the Agent learns about reverted edits
 * on the next turn (`before_agent_start`) or mid-turn on read/write tool calls.
 */
export class HostedRevertLedger {
  private readonly bySession = new Map<string, StoredRevertEntry[]>();

  record(sessionId: string, notice: RevisionRevertNotice): void {
    let list = this.bySession.get(sessionId);
    if (!list) {
      list = [];
      this.bySession.set(sessionId, list);
    }
    list.push({ notice, consumed: false });
    if (list.length > MAX_NOTICES_PER_SESSION) {
      list.splice(0, list.length - MAX_NOTICES_PER_SESSION);
    }
  }

  consumeForPrompt(sessionId: string): RevisionRevertNotice[] {
    const list = this.bySession.get(sessionId);
    if (!list || list.length === 0) return [];
    const out: RevisionRevertNotice[] = [];
    for (const item of list) {
      if (item.consumed) continue;
      item.consumed = true;
      out.push(item.notice);
    }
    return out;
  }

  peekForEntity(sessionId: string, pluginId: string, entityIdOrIds?: string | readonly string[]): RevisionRevertNotice[] {
    const list = this.bySession.get(sessionId);
    if (!list || list.length === 0) return [];
    const filter = normalizeEntityFilter(entityIdOrIds);
    return list
      .filter(item =>
        !item.consumed
        && item.notice.pluginId === pluginId
        && noticeMatchesEntityFilter(item.notice, filter))
      .map(item => item.notice);
  }

  consumeForEntity(sessionId: string, pluginId: string, entityIdOrIds?: string | readonly string[]): RevisionRevertNotice[] {
    const list = this.bySession.get(sessionId);
    if (!list || list.length === 0) return [];
    const filter = normalizeEntityFilter(entityIdOrIds);
    const out: RevisionRevertNotice[] = [];
    for (const item of list) {
      if (item.consumed) continue;
      if (item.notice.pluginId !== pluginId) continue;
      if (!noticeMatchesEntityFilter(item.notice, filter)) continue;
      item.consumed = true;
      out.push(item.notice);
    }
    return out;
  }

  clearSession(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}

function collectEntityIdsFromRecord(rec: Record<string, unknown>, out: string[], panelAliasPrefix?: string): void {
  const pushUnique = (id: string | null) => {
    if (id && !out.includes(id)) out.push(id);
  };
  for (const key of ["entityId", "contentId", "id"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      pushUnique(normalizeRevisionEntityId(val, panelAliasPrefix));
    }
  }
  const panelId = rec.panelId;
  if (typeof panelId === "string" && panelId.trim()) {
    pushUnique(normalizeRevisionEntityId(panelId, panelAliasPrefix));
  }
  const domainEntries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(rec)) {
    if (!IGNORED_ID_KEYS.has(k) && /^[a-z][a-zA-Z0-9]*Id$/.test(k) && typeof v === "string" && v.trim()) {
      domainEntries.push([k, v.trim()]);
    }
  }
  if (domainEntries.length === 1) {
    pushUnique(normalizeRevisionEntityId(domainEntries[0]![1], panelAliasPrefix));
  }
  for (const key of ["filePath", "workspacePath", "path"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim() && !isAbsolute(val.trim())) {
      pushUnique(normalizeRevisionEntityId(`file:${val.trim().replaceAll("\\", "/")}`));
    }
  }
}

/** Plugin-agnostic best-effort extraction of all candidate entityIds (e.g. domain id AND file:<path>) from tool input or details. */
export function extractRevisionEntityIds(value: unknown, panelAliasPrefix?: string): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const rec = value as Record<string, unknown>;
  const out: string[] = [];
  collectEntityIdsFromRecord(rec, out, panelAliasPrefix);
  if (rec.details && typeof rec.details === "object" && !Array.isArray(rec.details)) {
    collectEntityIdsFromRecord(rec.details as Record<string, unknown>, out, panelAliasPrefix);
  }
  return out;
}

/** Plugin-agnostic best-effort extraction of the primary target entityId from tool input or details. */
export function extractRevisionEntityId(value: unknown, panelAliasPrefix?: string): string | undefined {
  return extractRevisionEntityIds(value, panelAliasPrefix)[0];
}

function formatRevertLine(notice: RevisionRevertNotice): string {
  const label = notice.title ? `"${notice.title}" (${notice.entityId})` : notice.entityId;
  const reason = notice.userReason ? ` — user note: "${notice.userReason}"` : "";
  const source = notice.alias || notice.pluginId;
  return `- [${source}] ${label}: reverted v${notice.revertedFromSeq} ("${notice.revertedFromSummary}") back to v${notice.restoredToSeq} (now v${notice.currentSeq})${reason}`;
}

export function formatRevertPromptSection(notices: readonly RevisionRevertNotice[]): string {
  const lines = [
    "The user reverted the following canvas edit(s) since your last turn. Treat the restored state as authoritative: do NOT re-apply the reverted changes unless explicitly asked, and re-read the canvas before making new edits:",
    ...notices.map(formatRevertLine),
  ];
  return lines.join("\n");
}

export function formatToolRevertNoticeBlock(notices: readonly RevisionRevertNotice[]): string {
  const lines = [
    "[Host Revert Notice] The user reverted recent canvas edit(s). Treat the restored state as authoritative and re-read before retrying or overwriting:",
    ...notices.map(formatRevertLine),
  ];
  return lines.join("\n");
}
