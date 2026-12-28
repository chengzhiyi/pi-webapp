import { constants } from "node:fs";
import {
  copyFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, unlink, writeFile,
  type FileHandle,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import {
  MAX_PEER_BLOB_BYTES,
  MAX_POSTER_BYTES,
  WORKSPACE_ASSETS_SCHEMA,
  type AssetsListInput,
  type AssetsListResult,
  type AssetsReportPosterInput,
  type AssetsRollbackInput,
  type AssetsRollbackResult,
  type AssetsSnapshotInput,
  type AssetsStatInput,
  type PeerAdapterContract,
  type WorkspaceAssetEntry,
  type WorkspaceAssetManifest,
  type WorkspaceAssetPoster,
  type WorkspaceAssetSnapshot,
  type WorkspaceAssetView,
} from "#contracts/workspace-assets.ts";
import { HostedPluginError, isMissing } from "../plugins/hosted/runtime/errors.ts";

const MANIFEST_REL_PATH = "assets/manifest.json";
const CAS_BLOBS_REL = ".pi/cache/blobs";
const CAS_POSTERS_REL = ".pi/cache/posters";
const DEFAULT_MAX_CAS_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_MAX_INDEX_FILE_BYTES = 256 * 1024 * 1024; // 256 MiB
const MAX_BLOB_CHECK_BATCH = 1024;
const MAX_SCAN_DEPTH = 5;
const MAX_SCAN_ENTRIES = 1000;
const MAX_SCAN_DIRS = 3000;
const SKIP_DIRS = new Set([".git", ".pi", "node_modules", "dist", "build", "target", ".film", ".next"]);
const SHA256_RE = /^[a-f0-9]{64}$/;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".obj": "text/plain; charset=utf-8",
  ".stl": "model/stl",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".pidoc": "application/json",
  ".excalidraw": "application/json",
  ".pi3d": "application/json",
  ".canvas": "application/json",
  ".pisheet": "application/json",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".csv": "text/csv; charset=utf-8",
  ".fig": "application/octet-stream",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
};

export function inferAssetMime(relativePath: string): string {
  const ext = extname(relativePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function inferAssetCategory(relativePath: string): string {
  return inferCategory(relativePath, extname(relativePath).toLowerCase());
}

export interface WorkspaceAssetServiceOptions {
  maxCasBytes?: number;
  maxIndexFileBytes?: number;
  peerAdapter?: PeerAdapterContract;
  /** Optional host-scoped CAS directory for isolated remote workflow jobs (no workspace required). */
  remoteCasRoot?: string;
}

function sha256Buffer(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function deriveAssetId(relativePath: string): string {
  const slug = relativePath
    .replace(/\.[^/.]+$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const suffix = createHash("sha256").update(relativePath).digest("hex").slice(0, 8);
  return `asset_${slug || "file"}_${suffix}`;
}

function inferCategory(relativePath: string, ext: string): string {
  const lower = relativePath.toLowerCase();
  if (lower.includes("/characters/") || lower.startsWith("assets/characters/")) return "character";
  if (lower.includes("/scenes/") || ext === ".pi3d") return "scene";
  if (lower.includes("/props/") || ext === ".glb" || ext === ".gltf" || ext === ".obj" || ext === ".stl") return "model";
  if (ext === ".excalidraw" || ext === ".fig") return "storyboard";
  if (ext === ".mp4" || ext === ".webm" || ext === ".mov") return "video";
  if (ext === ".mp3" || ext === ".wav" || ext === ".ogg" || ext === ".m4a") return "audio";
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || ext === ".gif" || ext === ".svg") return "image";
  if (ext === ".md" || ext === ".markdown" || ext === ".pidoc" || ext === ".txt") return "document";
  if (ext === ".pisheet" || ext === ".xlsx" || ext === ".csv") return "sheet";
  if (ext === ".canvas") return "workflow";
  return "asset";
}

function posterExtForMime(mime: "image/webp" | "image/png"): "webp" | "png" {
  return mime === "image/png" ? "png" : "webp";
}

function toAssetView(entry: WorkspaceAssetEntry): WorkspaceAssetView {
  if (!entry.proxyPoster) return { ...entry };
  const ext = entry.proxyPoster.path.endsWith(".png") ? "png" : "webp";
  return {
    ...entry,
    proxyPosterUrl: `.posters/${entry.sha256}.${ext}`,
  };
}

/**
 * Single-writer host service owning `assets/manifest.json` (`pi-assets/v1`) and `.pi/cache/` CAS
 * blobs/posters. All writes per workspace are serialized through a per-workspace queue and atomic
 * temp-file rename so concurrent plugin saves, poster uploads, and snapshots never corrupt disk state.
 */
export class WorkspaceAssetService {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly maxCasBytes: number;
  private readonly maxIndexFileBytes: number;
  private readonly remoteCasRoot?: string;
  private peerAdapter?: PeerAdapterContract;
  private readonly fileHashCache = new Map<string, { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; sha256: string }>();
  private scanStats = { hashHits: 0, hashMisses: 0 };

  constructor(options: WorkspaceAssetServiceOptions = {}) {
    this.maxCasBytes = options.maxCasBytes ?? DEFAULT_MAX_CAS_BYTES;
    this.maxIndexFileBytes = options.maxIndexFileBytes ?? DEFAULT_MAX_INDEX_FILE_BYTES;
    this.remoteCasRoot = options.remoteCasRoot;
    this.peerAdapter = options.peerAdapter;
  }

  getScanStats(): { hashHits: number; hashMisses: number; cacheSize: number } {
    return { ...this.scanStats, cacheSize: this.fileHashCache.size };
  }

  get hasRemoteCas(): boolean {
    return Boolean(this.remoteCasRoot);
  }

  setPeerAdapter(adapter: PeerAdapterContract | undefined): void {
    this.peerAdapter = adapter;
  }

  private async enqueueRemoteCas<T>(fn: (root: string) => Promise<T>): Promise<T> {
    if (!this.remoteCasRoot) {
      throw new HostedPluginError("hosted_unavailable", "Remote jobs CAS is not configured", { status: 503 });
    }
    const configured = this.remoteCasRoot;
    const key = `remote-cas:${resolve(configured)}`;
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      await mkdir(configured, { recursive: true, mode: 0o700 });
      const root = await realpath(configured);
      return fn(root);
    });
    this.queues.set(key, run);
    void run.then(
      () => { if (this.queues.get(key) === run) this.queues.delete(key); },
      () => { if (this.queues.get(key) === run) this.queues.delete(key); },
    );
    return run;
  }

  private validateSha256Batch(sha256s: readonly string[]): string[] {
    if (!Array.isArray(sha256s) || sha256s.length > MAX_BLOB_CHECK_BATCH) {
      throw new HostedPluginError("invalid_input", `Blob check batch must contain at most ${MAX_BLOB_CHECK_BATCH} digests`, { status: 400 });
    }
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const digest of sha256s) {
      if (typeof digest !== "string" || !SHA256_RE.test(digest)) {
        throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
      }
      if (!seen.has(digest)) {
        seen.add(digest);
        unique.push(digest);
      }
    }
    return unique;
  }

  private async writeAtomicFileUnlocked(dest: string, bytes: Buffer): Promise<void> {
    const dir = dirname(dest);
    const tmp = join(dir, `.blob-${randomUUID()}.tmp`);
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(tmp).catch(() => {});
      throw error;
    }
    await handle.close();
    try {
      await rename(tmp, dest);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  private async enqueue<T>(cwd: string, fn: (root: string) => Promise<T>): Promise<T> {
    const root = await realpath(cwd);
    const prev = this.queues.get(root) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn(root));
    this.queues.set(root, run);
    void run.then(
      () => { if (this.queues.get(root) === run) this.queues.delete(root); },
      () => { if (this.queues.get(root) === run) this.queues.delete(root); },
    );
    return run;
  }

  private assertSafeRelativePath(raw: unknown): string {
    if (typeof raw !== "string") {
      throw new HostedPluginError("invalid_path", "Use a workspace-relative asset path", { status: 400 });
    }
    const normalized = raw.trim().replace(/\\/g, "/");
    if (!normalized || normalized.length > 4096 || normalized.startsWith("/") || /[\x00-\x1f]/.test(normalized) || isAbsolute(normalized) || win32.isAbsolute(normalized)) {
      throw new HostedPluginError("invalid_path", "Use a workspace-relative asset path", { status: 400 });
    }
    const parts = normalized.split("/");
    for (const part of parts) {
      if (!part || part === "." || part === "..") {
        throw new HostedPluginError("invalid_path", "Workspace asset path traversal is forbidden", { status: 400 });
      }
      if (part.startsWith(".")) {
        throw new HostedPluginError("invalid_path", "Hidden workspace paths are not allowed", { status: 403 });
      }
    }
    return parts.join("/");
  }

  private async resolveRegularFile(root: string, relativePath: string): Promise<string> {
    const safe = this.assertSafeRelativePath(relativePath);
    const target = resolve(root, safe);
    const rel = relative(root, target);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new HostedPluginError("invalid_path", "Workspace path escapes root", { status: 403 });
    }
    let current = root;
    const parts = rel.split(sep);
    for (let i = 0; i < parts.length; i++) {
      current = join(current, parts[i]!);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(current);
      } catch (error) {
        if (isMissing(error)) throw new HostedPluginError("not_found", `Workspace file not found: ${safe}`, { status: 404 });
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new HostedPluginError("invalid_path", "Symlinks are forbidden in workspace asset paths", { status: 403 });
      }
      if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile()) {
        throw new HostedPluginError("invalid_path", "Workspace asset path must resolve to a regular file", { status: 403 });
      }
    }
    return target;
  }

  /**
   * Validates that every existing segment along `relativePath` (both parent directories and the
   * target file itself if present) stays within `root` and contains no symlinks or wrong file types.
   * Missing trailing parent directories or a missing target file are permitted so rollback can recreate them.
   */
  private async resolveSafeWriteTarget(root: string, relativePath: string): Promise<string> {
    const safe = this.assertSafeRelativePath(relativePath);
    const dest = resolve(root, safe);
    const rel = relative(root, dest);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new HostedPluginError("invalid_path", "Snapshot path escapes workspace", { status: 403 });
    }
    let current = root;
    const parts = rel.split(sep);
    for (let i = 0; i < parts.length; i++) {
      current = join(current, parts[i]!);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(current);
      } catch (error) {
        if (isMissing(error)) break;
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new HostedPluginError("invalid_path", "Symlinks are forbidden in workspace asset paths", { status: 403 });
      }
      if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile()) {
        throw new HostedPluginError(
          "invalid_path",
          i < parts.length - 1
            ? "Workspace asset parent path must be a directory"
            : "Workspace asset path must resolve to a regular file",
          { status: 403 },
        );
      }
    }
    return dest;
  }

  private async readManifestUnlocked(root: string, workspaceId: string): Promise<WorkspaceAssetManifest> {
    const filePath = join(root, MANIFEST_REL_PATH);
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<WorkspaceAssetManifest>;
      if (parsed && parsed.schema === WORKSPACE_ASSETS_SCHEMA && Array.isArray(parsed.assets) && Array.isArray(parsed.snapshots)) {
        return {
          schema: WORKSPACE_ASSETS_SCHEMA,
          workspaceId: typeof parsed.workspaceId === "string" && parsed.workspaceId ? parsed.workspaceId : workspaceId,
          updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
          assets: parsed.assets,
          snapshots: parsed.snapshots,
        };
      }
    } catch (error) {
      if (!isMissing(error)) {
        // Corrupted manifest falls back to a fresh rebuild on next scan without throwing away workspace files.
      }
    }
    return {
      schema: WORKSPACE_ASSETS_SCHEMA,
      workspaceId,
      updatedAt: Date.now(),
      assets: [],
      snapshots: [],
    };
  }

  private async writeManifestUnlocked(root: string, manifest: WorkspaceAssetManifest): Promise<void> {
    const filePath = join(root, MANIFEST_REL_PATH);
    const dir = dirname(filePath);
    await mkdir(dir, { recursive: true });
    manifest.updatedAt = Date.now();
    const tmp = join(dir, `.manifest-${randomUUID()}.tmp`);
    const payload = `${JSON.stringify(manifest, null, 2)}\n`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, filePath);
  }

  private casBlobPath(root: string, hash: string): string {
    if (!SHA256_RE.test(hash)) {
      throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
    }
    return join(root, CAS_BLOBS_REL, hash.slice(0, 2), hash);
  }

  private casPosterPath(root: string, hash: string, ext: "webp" | "png"): string {
    if (!SHA256_RE.test(hash)) {
      throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
    }
    return join(root, CAS_POSTERS_REL, `${hash}.${ext}`);
  }

  private async writeCasBlobUnlocked(root: string, hash: string, bytes: Buffer): Promise<void> {
    const target = this.casBlobPath(root, hash);
    const actual = sha256Buffer(bytes);
    if (actual !== hash) {
      throw new HostedPluginError("integrity_error", "Blob sha256 digest mismatch", { status: 422 });
    }
    try {
      const existing = await lstat(target);
      if (existing.isFile() && existing.size === bytes.length) return;
    } catch {
      /* write new blob */
    }
    await mkdir(dirname(target), { recursive: true });
    await this.writeAtomicFileUnlocked(target, bytes);
    await this.ensureGitignoreUnlocked(root);
  }

  private async ensureGitignoreUnlocked(root: string): Promise<void> {
    const gitignore = join(root, ".gitignore");
    try {
      const current = await readFile(gitignore, "utf8");
      if (!current.split(/\r?\n/).some(line => line.trim() === ".pi/cache/" || line.trim() === ".pi/cache")) {
        const prefix = current.endsWith("\n") || !current.length ? "" : "\n";
        await writeFile(gitignore, `${current}${prefix}.pi/cache/\n`, "utf8");
      }
    } catch {
      /* Workspace has no .gitignore (non-Git user project); do not force-create one. */
    }
  }

  private async hashFileContentUnlocked(target: string, knownSize?: number): Promise<{ sha256: string; bytes: number }> {
    if (knownSize !== undefined && knownSize <= 4 * 1024 * 1024) {
      const bytes = await readFile(target);
      if (bytes.length > this.maxIndexFileBytes) {
        throw new HostedPluginError("file_too_large", "Workspace file exceeds asset index limit", { status: 413 });
      }
      return { sha256: sha256Buffer(bytes), bytes: bytes.length };
    }
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const hash = createHash("sha256");
      let bytes = 0;
      const chunk = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        bytes += bytesRead;
        if (bytes > this.maxIndexFileBytes) {
          throw new HostedPluginError("file_too_large", "Workspace file exceeds asset index limit", { status: 413 });
        }
        hash.update(chunk.subarray(0, bytesRead));
      }
      return { sha256: hash.digest("hex"), bytes };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  private async hashFileUnlocked(target: string): Promise<{ sha256: string; bytes: number; mtimeMs: number }> {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new HostedPluginError("invalid_path", "Symlinks and non-regular files are not supported", { status: 403 });
    }
    if (info.size > this.maxIndexFileBytes) {
      throw new HostedPluginError("file_too_large", "Workspace file exceeds asset index limit", { status: 413 });
    }
    const { sha256, bytes } = await this.hashFileContentUnlocked(target, info.size);
    return { sha256, bytes, mtimeMs: Math.round(info.mtimeMs) };
  }

  private async scanWorkspaceUnlocked(root: string, manifest: WorkspaceAssetManifest): Promise<boolean> {
    const existingByPath = new Map(manifest.assets.map(a => [a.path, a]));
    const discovered = new Set<string>();
    let changed = false;
    let truncated = false;
    let scannedDirs = 0;
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

    while (queue.length) {
      if (discovered.size >= MAX_SCAN_ENTRIES) {
        truncated = true;
        break;
      }
      const { dir, depth } = queue.shift()!;
      if (++scannedDirs > MAX_SCAN_DIRS) {
        truncated = true;
        break;
      }
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        truncated = true;
        continue;
      }
      names.sort();
      for (const name of names) {
        if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
        const full = join(dir, name);
        const info = await lstat(full, { bigint: true }).catch(() => null);
        if (!info || info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          if (depth < MAX_SCAN_DEPTH) queue.push({ dir: full, depth: depth + 1 });
          else truncated = true;
          continue;
        }
        const fileSize = Number(info.size);
        if (!info.isFile() || fileSize > this.maxIndexFileBytes) continue;
        const rel = relative(root, full).split(sep).join("/");
        if (rel === MANIFEST_REL_PATH) continue;
        if (discovered.size >= MAX_SCAN_ENTRIES) {
          truncated = true;
          break;
        }
        discovered.add(rel);
        const prev = existingByPath.get(rel);
        const cached = this.fileHashCache.get(full);
        let hashed: { sha256: string; bytes: number } | null;
        if (
          cached
          && cached.ino === info.ino
          && cached.size === info.size
          && cached.mtimeNs === info.mtimeNs
          && cached.ctimeNs === info.ctimeNs
        ) {
          this.scanStats.hashHits++;
          hashed = { sha256: cached.sha256, bytes: fileSize };
        } else {
          this.scanStats.hashMisses++;
          hashed = await this.hashFileContentUnlocked(full, fileSize).catch(() => null);
          if (hashed) {
            if (this.fileHashCache.size >= 10_000) {
              const oldestKey = this.fileHashCache.keys().next().value;
              if (oldestKey !== undefined) this.fileHashCache.delete(oldestKey);
            }
            this.fileHashCache.set(full, {
              ino: info.ino,
              size: info.size,
              mtimeNs: info.mtimeNs,
              ctimeNs: info.ctimeNs,
              sha256: hashed.sha256,
            });
          }
        }
        if (!hashed) continue;
        if (prev && prev.origin.kind === "local" && prev.bytes === hashed.bytes && prev.sha256 === hashed.sha256) {
          continue;
        }
        const mtimeMs = Math.round(Number(info.mtimeNs / 1_000_000n));
        const ext = extname(rel).toLowerCase();
        const entry: WorkspaceAssetEntry = {
          assetId: prev?.assetId ?? deriveAssetId(rel),
          path: rel,
          title: prev?.title ?? basename(rel),
          category: prev?.category ?? inferCategory(rel, ext),
          mime: MIME_BY_EXT[ext] ?? "application/octet-stream",
          bytes: hashed.bytes,
          sha256: hashed.sha256,
          ...(prev?.proxyPoster && prev.sha256 === hashed.sha256 ? { proxyPoster: prev.proxyPoster } : {}),
          origin: { kind: "local", ownerNode: "local", sourceUri: null },
          updatedAt: Math.max(mtimeMs, Date.now()),
        };
        existingByPath.set(rel, entry);
        changed = true;
      }
    }

    // Drop stale local entries whose file disappeared on disk; keep remote entries intact.
    // If BFS was truncated (hit entry/depth/dir cap), verify each unseen local entry individually
    // so previously indexed assets outside the scanned prefix are preserved while still alive.
    for (const [path, entry] of [...existingByPath]) {
      if (entry.origin.kind !== "local" || discovered.has(path)) continue;
      if (!truncated) {
        existingByPath.delete(path);
        changed = true;
        continue;
      }
      const target = await this.resolveRegularFile(root, path).catch(() => null);
      if (!target) {
        existingByPath.delete(path);
        changed = true;
        continue;
      }
      const hashed = await this.hashFileUnlocked(target).catch(() => null);
      if (!hashed) {
        existingByPath.delete(path);
        changed = true;
        continue;
      }
      if (hashed.sha256 !== entry.sha256 || hashed.bytes !== entry.bytes) {
        const ext = extname(path).toLowerCase();
        const updated: WorkspaceAssetEntry = {
          assetId: entry.assetId,
          path,
          title: entry.title,
          category: entry.category,
          mime: MIME_BY_EXT[ext] ?? "application/octet-stream",
          bytes: hashed.bytes,
          sha256: hashed.sha256,
          origin: entry.origin,
          updatedAt: Math.max(hashed.mtimeMs, Date.now()),
        };
        existingByPath.set(path, updated);
        changed = true;
      }
    }

    if (changed || manifest.assets.length !== existingByPath.size) {
      manifest.assets = [...existingByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
      return true;
    }
    return false;
  }

  /** Lazily scans/refreshes `assets/manifest.json` and returns filtered asset views. */
  async list(cwd: string, workspaceId: string, input: AssetsListInput = {}): Promise<AssetsListResult> {
    return this.enqueue(cwd, async root => {
      const manifest = await this.readManifestUnlocked(root, workspaceId);
      const changed = await this.scanWorkspaceUnlocked(root, manifest);
      if (changed) await this.writeManifestUnlocked(root, manifest);

      const category = typeof input.category === "string" && input.category.trim() ? input.category.trim().toLowerCase() : null;
      const query = typeof input.query === "string" && input.query.trim() ? input.query.trim().toLowerCase() : null;

      const filtered = manifest.assets.filter(item => {
        if (category && category !== "all" && item.category.toLowerCase() !== category) return false;
        if (query && !item.path.toLowerCase().includes(query) && !item.title.toLowerCase().includes(query) && !item.assetId.toLowerCase().includes(query)) {
          return false;
        }
        return true;
      });

      return {
        schema: manifest.schema,
        workspaceId: manifest.workspaceId,
        updatedAt: manifest.updatedAt,
        assets: filtered.map(toAssetView),
        snapshots: manifest.snapshots,
      };
    });
  }

  /** Returns live metadata + `sha256` + `proxyPosterUrl` for a single asset by path or assetId. */
  async stat(cwd: string, workspaceId: string, input: AssetsStatInput): Promise<WorkspaceAssetView | null> {
    return this.enqueue(cwd, async root => {
      const manifest = await this.readManifestUnlocked(root, workspaceId);
      if (input.path) {
        const safe = this.assertSafeRelativePath(input.path);
        const existing = manifest.assets.find(a => a.path === safe);
        try {
          const target = await this.resolveRegularFile(root, safe);
          const { sha256, bytes, mtimeMs } = await this.hashFileUnlocked(target);
          if (!existing || existing.origin.kind !== "local" || existing.sha256 !== sha256 || existing.bytes !== bytes) {
            const ext = extname(safe).toLowerCase();
            const updated: WorkspaceAssetEntry = {
              assetId: existing?.assetId ?? deriveAssetId(safe),
              path: safe,
              title: existing?.title ?? basename(safe),
              category: existing?.category ?? inferCategory(safe, ext),
              mime: MIME_BY_EXT[ext] ?? "application/octet-stream",
              bytes,
              sha256,
              ...(existing?.proxyPoster && existing.sha256 === sha256 ? { proxyPoster: existing.proxyPoster } : {}),
              origin: { kind: "local", ownerNode: "local", sourceUri: null },
              updatedAt: Math.max(mtimeMs, Date.now()),
            };
            manifest.assets = [...manifest.assets.filter(a => a.path !== safe), updated].sort((a, b) => a.path.localeCompare(b.path));
            await this.writeManifestUnlocked(root, manifest);
            return toAssetView(updated);
          }
          return toAssetView(existing);
        } catch (error) {
          if (error instanceof HostedPluginError && error.code === "not_found") {
            if (existing?.origin.kind === "remote") {
              return toAssetView(existing);
            }
            if (existing) {
              manifest.assets = manifest.assets.filter(a => a.path !== safe);
              await this.writeManifestUnlocked(root, manifest);
            }
            return null;
          }
          throw error;
        }
      }
      if (input.assetId) {
        const found = manifest.assets.find(a => a.assetId === input.assetId);
        return found ? toAssetView(found) : null;
      }
      throw new HostedPluginError("invalid_input", "Provide either path or assetId", { status: 400 });
    });
  }

  /** Preserves the current on-disk file bytes into `.pi/cache/blobs/` before an overwrite. */
  async preserveInCas(cwd: string, relativePath: string): Promise<string | null> {
    return this.enqueue(cwd, async root => {
      const safe = this.assertSafeRelativePath(relativePath);
      let target: string;
      try {
        target = await this.resolveRegularFile(root, safe);
      } catch (error) {
        if (error instanceof HostedPluginError && error.code === "not_found") return null;
        throw error;
      }
      const bytes = await readFile(target);
      const hash = sha256Buffer(bytes);
      await this.writeCasBlobUnlocked(root, hash, bytes);
      return hash;
    });
  }

  /** Updates a single workspace file entry in `assets/manifest.json` after a write/commit. */
  async recordFileChange(
    cwd: string,
    workspaceId: string,
    relativePath: string,
    options?: { title?: string; category?: string; origin?: WorkspaceAssetEntry["origin"] },
  ): Promise<WorkspaceAssetEntry | null> {
    return this.enqueue(cwd, async root => {
      const safe = this.assertSafeRelativePath(relativePath);
      if (safe === MANIFEST_REL_PATH) return null;
      const target = await this.resolveRegularFile(root, safe);
      const { sha256, bytes, mtimeMs } = await this.hashFileUnlocked(target);
      const manifest = await this.readManifestUnlocked(root, workspaceId);
      const existing = manifest.assets.find(a => a.path === safe);
      const ext = extname(safe).toLowerCase();
      const entry: WorkspaceAssetEntry = {
        assetId: existing?.assetId ?? deriveAssetId(safe),
        path: safe,
        title: options?.title ?? existing?.title ?? basename(safe),
        category: options?.category ?? existing?.category ?? inferCategory(safe, ext),
        mime: MIME_BY_EXT[ext] ?? "application/octet-stream",
        bytes,
        sha256,
        ...(existing?.proxyPoster && existing.sha256 === sha256 ? { proxyPoster: existing.proxyPoster } : {}),
        origin: options?.origin ?? { kind: "local", ownerNode: "local", sourceUri: null },
        updatedAt: Math.max(mtimeMs, Date.now()),
      };
      manifest.assets = [...manifest.assets.filter(a => a.path !== safe), entry].sort((a, b) => a.path.localeCompare(b.path));
      await this.writeManifestUnlocked(root, manifest);
      return entry;
    });
  }

  /** Registers or updates a remote asset record (manifest metadata only, no full file download). */
  async upsertRemoteAsset(
    cwd: string,
    workspaceId: string,
    entry: Omit<WorkspaceAssetEntry, "assetId" | "updatedAt"> & { assetId?: string },
  ): Promise<WorkspaceAssetEntry> {
    return this.enqueue(cwd, async root => {
      const safe = this.assertSafeRelativePath(entry.path);
      if (!SHA256_RE.test(entry.sha256)) {
        throw new HostedPluginError("invalid_input", "Invalid asset sha256", { status: 400 });
      }
      const manifest = await this.readManifestUnlocked(root, workspaceId);
      const existing = manifest.assets.find(a => a.path === safe);
      const next: WorkspaceAssetEntry = {
        ...entry,
        path: safe,
        assetId: entry.assetId ?? existing?.assetId ?? deriveAssetId(safe),
        updatedAt: Date.now(),
      };
      manifest.assets = [...manifest.assets.filter(a => a.path !== safe), next].sort((a, b) => a.path.localeCompare(b.path));
      await this.writeManifestUnlocked(root, manifest);
      return next;
    });
  }

  /** Stores a lightweight `20–80 KB` (max 512 KiB) WebP/PNG proxy poster for an indexed asset. */
  async reportPoster(cwd: string, workspaceId: string, input: AssetsReportPosterInput): Promise<WorkspaceAssetPoster> {
    return this.enqueue(cwd, async root => {
      const safe = this.assertSafeRelativePath(input.path);
      if (!SHA256_RE.test(input.sha256)) {
        throw new HostedPluginError("invalid_input", "Invalid asset sha256", { status: 400 });
      }
      if (input.mime !== "image/webp" && input.mime !== "image/png") {
        throw new HostedPluginError("invalid_input", "Poster mime must be image/webp or image/png", { status: 400 });
      }
      if (typeof input.dataBase64 !== "string" || !input.dataBase64) {
        throw new HostedPluginError("invalid_input", "Poster dataBase64 is required", { status: 400 });
      }
      const bytes = Buffer.from(input.dataBase64, "base64");
      if (bytes.length === 0 || bytes.length > MAX_POSTER_BYTES) {
        throw new HostedPluginError("invalid_input", `Poster exceeds ${MAX_POSTER_BYTES} byte limit`, { status: 413 });
      }
      const width = Number.isSafeInteger(input.width) && input.width > 0 && input.width <= 4096 ? input.width : 640;
      const height = Number.isSafeInteger(input.height) && input.height > 0 && input.height <= 4096 ? input.height : 360;
      const ext = posterExtForMime(input.mime);
      const posterFile = this.casPosterPath(root, input.sha256, ext);
      await mkdir(dirname(posterFile), { recursive: true });
      const tmp = join(dirname(posterFile), `.poster-${randomUUID()}.tmp`);
      await writeFile(tmp, bytes, { mode: 0o600 });
      await rename(tmp, posterFile);
      await this.ensureGitignoreUnlocked(root);

      const poster: WorkspaceAssetPoster = {
        path: `${CAS_POSTERS_REL}/${input.sha256}.${ext}`,
        sha256: sha256Buffer(bytes),
        width,
        height,
        bytes: bytes.length,
        mime: input.mime,
      };

      const manifest = await this.readManifestUnlocked(root, workspaceId);
      const existing = manifest.assets.find(a => a.path === safe);
      if (existing) {
        existing.proxyPoster = poster;
        existing.updatedAt = Date.now();
      } else {
        const extName = extname(safe).toLowerCase();
        manifest.assets.push({
          assetId: deriveAssetId(safe),
          path: safe,
          title: basename(safe),
          category: inferCategory(safe, extName),
          mime: MIME_BY_EXT[extName] ?? "application/octet-stream",
          bytes: 0,
          sha256: input.sha256,
          proxyPoster: poster,
          origin: { kind: "local", ownerNode: "local", sourceUri: null },
          updatedAt: Date.now(),
        });
        manifest.assets.sort((a, b) => a.path.localeCompare(b.path));
      }
      await this.writeManifestUnlocked(root, manifest);
      return poster;
    });
  }

  /** Creates a lightweight non-Git snapshot pinning current asset hashes into CAS. */
  async snapshot(cwd: string, workspaceId: string, input: AssetsSnapshotInput): Promise<WorkspaceAssetSnapshot> {
    return this.enqueue(cwd, async root => {
      const note = typeof input.note === "string" ? input.note.trim().slice(0, 512) : "";
      if (!note) throw new HostedPluginError("invalid_input", "Snapshot note is required", { status: 400 });
      const manifest = await this.readManifestUnlocked(root, workspaceId);
      await this.scanWorkspaceUnlocked(root, manifest);

      const targetPaths = input.paths?.length
        ? new Set(input.paths.map(p => this.assertSafeRelativePath(p)))
        : null;

      const entries: Record<string, { path: string; sha256: string }> = {};
      for (const asset of manifest.assets) {
        if (targetPaths && !targetPaths.has(asset.path)) continue;
        entries[asset.assetId] = { path: asset.path, sha256: asset.sha256 };
        if (asset.origin.kind === "local") {
          const full = await this.resolveRegularFile(root, asset.path).catch(() => null);
          if (full) {
            const bytes = await readFile(full);
            await this.writeCasBlobUnlocked(root, asset.sha256, bytes);
          }
        }
      }

      const snap: WorkspaceAssetSnapshot = {
        snapshotId: `snap_${randomUUID().slice(0, 12)}`,
        createdAt: Date.now(),
        note,
        entries,
      };
      manifest.snapshots.push(snap);
      await this.writeManifestUnlocked(root, manifest);
      return snap;
    });
  }

  /** Restores files from a previously captured snapshot using `.pi/cache/blobs/`, skipping `preservePaths`. */
  async rollback(cwd: string, workspaceId: string, input: AssetsRollbackInput): Promise<AssetsRollbackResult> {
    return this.enqueue(cwd, async root => {
      const manifest = await this.readManifestUnlocked(root, workspaceId);
      const snap = manifest.snapshots.find(s => s.snapshotId === input.snapshotId);
      if (!snap) {
        throw new HostedPluginError("not_found", `Snapshot not found: ${input.snapshotId}`, { status: 404 });
      }
      const preserve = new Set((input.preservePaths ?? []).map(p => this.assertSafeRelativePath(p)));
      const restored: string[] = [];
      const skipped: string[] = [];

      const plan: Array<{ safe: string; blobPath: string; dest: string }> = [];
      for (const entry of Object.values(snap.entries)) {
        const safe = this.assertSafeRelativePath(entry.path);
        if (preserve.has(safe)) {
          skipped.push(safe);
          continue;
        }
        const blobPath = this.casBlobPath(root, entry.sha256);
        const blobInfo = await lstat(blobPath).catch(() => null);
        if (!blobInfo?.isFile()) {
          skipped.push(safe);
          continue;
        }
        const dest = await this.resolveSafeWriteTarget(root, safe);
        plan.push({ safe, blobPath, dest });
      }

      for (const { safe, blobPath, dest } of plan) {
        const parentDir = dirname(dest);
        await mkdir(parentDir, { recursive: true });
        const realParent = await realpath(parentDir);
        if (realParent !== root && !realParent.startsWith(`${root}${sep}`)) {
          throw new HostedPluginError("invalid_path", "Snapshot path escapes workspace", { status: 403 });
        }
        const currentInfo = await lstat(dest).catch(() => null);
        if (currentInfo?.isSymbolicLink()) {
          throw new HostedPluginError("invalid_path", "Symlinks are forbidden in workspace asset paths", { status: 403 });
        }
        if (currentInfo && !currentInfo.isFile()) {
          throw new HostedPluginError("invalid_path", "Workspace asset path must resolve to a regular file", { status: 403 });
        }
        // Preserve current on-disk file in CAS before replacing it so rollback itself is reversible.
        if (currentInfo?.isFile()) {
          const current = await readFile(dest).catch(() => null);
          if (current) {
            await this.writeCasBlobUnlocked(root, sha256Buffer(current), current);
          }
        }
        const tmp = join(realParent, `.restore-${randomUUID()}.tmp`);
        await copyFile(blobPath, tmp);
        await rename(tmp, dest);
        restored.push(safe);
      }

      await this.scanWorkspaceUnlocked(root, manifest);
      await this.writeManifestUnlocked(root, manifest);
      return { snapshotId: snap.snapshotId, restored, skipped };
    });
  }

  async putCasBlob(cwd: string, hash: string, bytes: Buffer): Promise<void> {
    if (!SHA256_RE.test(hash)) {
      throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
    }
    if (bytes.length > MAX_PEER_BLOB_BYTES) {
      throw new HostedPluginError("payload_too_large", "Blob exceeds maximum size", { status: 413 });
    }
    if (sha256Buffer(bytes) !== hash) {
      throw new HostedPluginError("integrity_error", "Blob sha256 digest mismatch", { status: 422 });
    }
    return this.enqueue(cwd, async root => {
      await this.writeCasBlobUnlocked(root, hash, bytes);
    });
  }

  /** Checks which sha256 blobs are absent from both workspace CAS and verified live indexed files. */
  async checkBlobs(cwd: string, sha256s: readonly string[]): Promise<{ missing: string[] }> {
    const unique = this.validateSha256Batch(sha256s);
    if (!unique.length) return { missing: [] };
    const root = await realpath(cwd);
    let manifest: WorkspaceAssetManifest | null = null;
    const missing: string[] = [];

    for (const hash of unique) {
      const casInfo = await lstat(this.casBlobPath(root, hash)).catch(() => null);
      if (casInfo?.isFile()) continue;

      manifest ??= await this.readManifestUnlocked(root, "");
      let foundLive = false;
      for (const candidate of manifest.assets) {
        if (candidate.sha256 !== hash || candidate.origin.kind !== "local") continue;
        const full = await this.resolveRegularFile(root, candidate.path).catch(() => null);
        if (!full) continue;
        const hashed = await this.hashFileUnlocked(full).catch(() => null);
        if (hashed?.sha256 === hash) {
          foundLive = true;
          break;
        }
      }
      if (!foundLive) missing.push(hash);
    }

    return { missing };
  }

  private async readVerifiedRegularFile(fullPath: string, expectedHash: string): Promise<Buffer | null> {
    let handle: FileHandle;
    try {
      handle = await open(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (isMissing(error)) return null;
      return null;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > this.maxIndexFileBytes) return null;
      const bytes = await handle.readFile();
      return sha256Buffer(bytes) === expectedHash ? bytes : null;
    } catch {
      return null;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /** Reads a verified local blob by sha256 from workspace CAS, an optional workspace-relative `hintPath`, or live indexed files. */
  async readLocalBlob(cwd: string, hash: string, hintPath?: string): Promise<Buffer | null> {
    if (!SHA256_RE.test(hash)) {
      throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
    }
    const root = await realpath(cwd);

    const fromCas = await this.readVerifiedRegularFile(this.casBlobPath(root, hash), hash);
    if (fromCas) return fromCas;

    if (hintPath) {
      const fullHint = await this.resolveRegularFile(root, hintPath).catch(() => null);
      if (fullHint) {
        const fromHint = await this.readVerifiedRegularFile(fullHint, hash);
        if (fromHint) return fromHint;
      }
    }

    const manifest = await this.readManifestUnlocked(root, "");
    for (const candidate of manifest.assets) {
      if (candidate.sha256 !== hash || candidate.origin.kind !== "local") continue;
      const full = await this.resolveRegularFile(root, candidate.path).catch(() => null);
      if (!full) continue;
      const fromLive = await this.readVerifiedRegularFile(full, hash);
      if (fromLive) return fromLive;
    }

    return null;
  }

  /**
   * Materializes a verified remote job output onto local workspace disk without silently
   * overwriting existing differing user files, storing CAS + `remoteProvenance` in `assets/manifest.json`.
   */
  async materializeRemoteAsset(
    cwd: string,
    workspaceId: string,
    input: { path: string; sha256: string; ownerNode: string; jobId: string; data: Buffer },
  ): Promise<{ localPath: string; sha256: string; bytes: number; conflictRenamed: boolean; entry: WorkspaceAssetEntry }> {
    if (!SHA256_RE.test(input.sha256)) {
      throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
    }
    if (typeof input.ownerNode !== "string" || !input.ownerNode.trim()) {
      throw new HostedPluginError("invalid_input", "Invalid ownerNode", { status: 400 });
    }
    if (typeof input.jobId !== "string" || !input.jobId.trim()) {
      throw new HostedPluginError("invalid_input", "Invalid jobId", { status: 400 });
    }
    if (sha256Buffer(input.data) !== input.sha256) {
      throw new HostedPluginError("integrity_error", "Materialized asset sha256 digest mismatch", { status: 422 });
    }
    const safePath = this.assertSafeRelativePath(input.path);
    if (safePath === MANIFEST_REL_PATH) {
      throw new HostedPluginError("invalid_path", "Cannot materialize directly over assets/manifest.json", { status: 403 });
    }

    return this.enqueue(cwd, async root => {
      const primaryDest = await this.resolveSafeWriteTarget(root, safePath);
      await this.writeCasBlobUnlocked(root, input.sha256, input.data);

      const writeConfined = async (dest: string) => {
        const parentDir = dirname(dest);
        await mkdir(parentDir, { recursive: true });
        const realParent = await realpath(parentDir);
        if (realParent !== root && !realParent.startsWith(`${root}${sep}`)) {
          throw new HostedPluginError("invalid_path", "Materialized path escapes workspace", { status: 403 });
        }
        await this.writeAtomicFileUnlocked(dest, input.data);
      };

      let localPath = safePath;
      let conflictRenamed = false;
      const primaryInfo = await lstat(primaryDest).catch(error => (isMissing(error) ? null : Promise.reject(error)));
      if (!primaryInfo) {
        await writeConfined(primaryDest);
      } else {
        const existingHash = await this.hashFileUnlocked(primaryDest);
        if (existingHash.sha256 !== input.sha256) {
          const slashIdx = safePath.lastIndexOf("/");
          const dirPart = slashIdx === -1 ? "" : safePath.slice(0, slashIdx);
          const basePart = slashIdx === -1 ? safePath : safePath.slice(slashIdx + 1);
          const extPart = extname(basePart);
          const stemPart = extPart ? basePart.slice(0, -extPart.length) : basePart;
          const alnum = input.jobId.replace(/[^a-zA-Z0-9]/g, "");
          const shortJobId = alnum.slice(-8) || input.sha256.slice(0, 8);

          let resolvedConflict = false;
          for (let attempt = 1; attempt <= 1000; attempt++) {
            const suffix = attempt === 1 ? "" : `-${attempt}`;
            const candidateName = `${stemPart}-remote-${shortJobId}${suffix}${extPart}`;
            const candidateRel = dirPart ? `${dirPart}/${candidateName}` : candidateName;
            const candidateDest = await this.resolveSafeWriteTarget(root, candidateRel);
            const candInfo = await lstat(candidateDest).catch(error => (isMissing(error) ? null : Promise.reject(error)));
            if (!candInfo) {
              await writeConfined(candidateDest);
              localPath = candidateRel;
              conflictRenamed = true;
              resolvedConflict = true;
              break;
            }
            const candHash = await this.hashFileUnlocked(candidateDest);
            if (candHash.sha256 === input.sha256) {
              localPath = candidateRel;
              conflictRenamed = true;
              resolvedConflict = true;
              break;
            }
          }
          if (!resolvedConflict) {
            throw new HostedPluginError("file_conflict", "Unable to allocate conflict-safe materialized path", { status: 409 });
          }
        }
      }

      const manifest = await this.readManifestUnlocked(root, workspaceId);
      const existing = manifest.assets.find(a => a.path === localPath);
      const posterSource = existing?.proxyPoster && existing.sha256 === input.sha256
        ? existing.proxyPoster
        : manifest.assets.find(a => a.path === safePath && a.sha256 === input.sha256 && a.proxyPoster)?.proxyPoster;
      const ext = extname(localPath).toLowerCase();
      const entry: WorkspaceAssetEntry = {
        assetId: existing?.assetId ?? deriveAssetId(localPath),
        path: localPath,
        title: existing?.title ?? basename(localPath),
        category: existing?.category ?? inferCategory(localPath, ext),
        mime: MIME_BY_EXT[ext] ?? "application/octet-stream",
        bytes: input.data.length,
        sha256: input.sha256,
        ...(posterSource ? { proxyPoster: posterSource } : {}),
        origin: { kind: "local", ownerNode: "local", sourceUri: null },
        remoteProvenance: {
          ownerNode: input.ownerNode.trim(),
          jobId: input.jobId.trim(),
          sha256: input.sha256,
        },
        updatedAt: Date.now(),
      };
      manifest.assets = [...manifest.assets.filter(a => a.path !== localPath), entry].sort((a, b) => a.path.localeCompare(b.path));
      await this.writeManifestUnlocked(root, manifest);

      return {
        localPath,
        sha256: input.sha256,
        bytes: input.data.length,
        conflictRenamed,
        entry,
      };
    });
  }

  /** Checks which sha256 blobs are absent from the host-scoped remote-jobs CAS. */
  async checkRemoteJobBlobs(sha256s: readonly string[]): Promise<{ missing: string[] }> {
    const unique = this.validateSha256Batch(sha256s);
    if (!unique.length) return { missing: [] };
    if (!this.remoteCasRoot) return { missing: unique };
    const missing: string[] = [];
    for (const hash of unique) {
      const target = join(this.remoteCasRoot, hash.slice(0, 2), hash);
      const info = await lstat(target).catch(() => null);
      if (!info?.isFile()) missing.push(hash);
    }
    return { missing };
  }

  /** Verifies and atomically writes a blob into the host-scoped remote-jobs CAS (`<remoteCasRoot>/<prefix>/<hash>`). */
  async putRemoteJobBlob(hash: string, bytes: Buffer): Promise<{ ok: true; sha256: string; bytes: number }> {
    if (!SHA256_RE.test(hash)) {
      throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
    }
    if (bytes.length > MAX_PEER_BLOB_BYTES) {
      throw new HostedPluginError("file_too_large", `Blob exceeds ${MAX_PEER_BLOB_BYTES} byte limit`, { status: 413 });
    }
    if (sha256Buffer(bytes) !== hash) {
      throw new HostedPluginError("integrity_error", "Blob sha256 digest mismatch", { status: 422 });
    }
    return this.enqueueRemoteCas(async root => {
      const target = join(root, hash.slice(0, 2), hash);
      const existing = await lstat(target).catch(() => null);
      if (existing?.isFile() && existing.size === bytes.length) {
        return { ok: true, sha256: hash, bytes: bytes.length };
      }
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await this.writeAtomicFileUnlocked(target, bytes);
      await this.evictRemoteCasUnlocked(root, hash);
      return { ok: true, sha256: hash, bytes: bytes.length };
    });
  }

  private async evictRemoteCasUnlocked(root: string, protectHash?: string): Promise<{ evicted: number; totalBytes: number }> {
    const items: Array<{ path: string; hash: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    const prefixes = await readdir(root).catch(() => []);
    for (const prefix of prefixes) {
      if (!/^[a-f0-9]{2}$/.test(prefix)) continue;
      const sub = join(root, prefix);
      const files = await readdir(sub).catch(() => []);
      for (const name of files) {
        if (!SHA256_RE.test(name)) continue;
        const full = join(sub, name);
        const info = await lstat(full).catch(() => null);
        if (!info?.isFile()) continue;
        totalBytes += info.size;
        items.push({ path: full, hash: name, size: info.size, mtimeMs: info.mtimeMs });
      }
    }

    if (totalBytes <= this.maxCasBytes) return { evicted: 0, totalBytes };
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let evicted = 0;
    for (const item of items) {
      if (totalBytes <= this.maxCasBytes) break;
      if (protectHash && item.hash === protectHash) continue;
      await unlink(item.path).catch(() => {});
      totalBytes -= item.size;
      evicted += 1;
    }
    return { evicted, totalBytes };
  }

  /** Evicts oldest host-scoped remote-jobs CAS blobs by mtime when total size exceeds `maxCasBytes`. */
  async evictRemoteCasIfNeeded(): Promise<{ evicted: number; totalBytes: number }> {
    if (!this.remoteCasRoot) return { evicted: 0, totalBytes: 0 };
    return this.enqueueRemoteCas(root => this.evictRemoteCasUnlocked(root));
  }

  /** Opens a read-only FileHandle for a blob in the host-scoped remote-jobs CAS, or null if absent. */
  async openRemoteJobBlob(hash: string): Promise<FileHandle | null> {
    if (!this.remoteCasRoot || !SHA256_RE.test(hash)) return null;
    const target = join(this.remoteCasRoot, hash.slice(0, 2), hash);
    let handle: FileHandle;
    try {
      handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close().catch(() => {});
        return null;
      }
      return handle;
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  /** Reads and verifies a blob from the host-scoped remote-jobs CAS, or null if absent. */
  async readRemoteJobBlob(hash: string): Promise<Buffer | null> {
    if (!SHA256_RE.test(hash)) {
      throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
    }
    const handle = await this.openRemoteJobBlob(hash);
    if (!handle) return null;
    try {
      const info = await handle.stat();
      if (info.size > MAX_PEER_BLOB_BYTES) {
        throw new HostedPluginError("file_too_large", `Blob exceeds ${MAX_PEER_BLOB_BYTES} byte limit`, { status: 413 });
      }
      const bytes = await handle.readFile();
      if (sha256Buffer(bytes) !== hash) {
        throw new HostedPluginError("integrity_error", "Remote job blob sha256 digest mismatch", { status: 422 });
      }
      return bytes;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async openCasBlob(cwd: string, hash: string): Promise<FileHandle | null> {
    if (!SHA256_RE.test(hash)) return null;
    const root = await realpath(cwd);
    const target = this.casBlobPath(root, hash);
    try {
      return await open(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

    // Fall back to a live indexed workspace file whose current content still matches `sha256`.
    const manifest = await this.readManifestUnlocked(root, "");
    const live = manifest.assets.find(a => a.sha256 === hash && a.origin.kind === "local");
    if (!live) return null;
    const full = await this.resolveRegularFile(root, live.path).catch(() => null);
    if (!full) return null;
    try {
      const digest = sha256Buffer(await readFile(full));
      if (digest !== hash) return null;
      return await open(full, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  /**
   * Resolves a blob by `sha256` from local CAS or an indexed local workspace file;
   * if missing locally and `peerId` + Peer Adapter are configured, pulls via P2P into CAS first.
   */
  async ensureBlobAvailable(
    cwd: string,
    workspaceId: string,
    hash: string,
    peerHint?: { peerId: string; hintPath?: string },
  ): Promise<FileHandle | null> {
    if (!SHA256_RE.test(hash)) {
      throw new HostedPluginError("invalid_input", "Invalid sha256 digest", { status: 400 });
    }
    const existing = await this.openCasBlob(cwd, hash);
    if (existing) return existing;

    // Check if an indexed local file already matches this sha256.
    const root = await realpath(cwd);
    const manifest = await this.readManifestUnlocked(root, workspaceId);
    const localMatch = manifest.assets.find(a => a.sha256 === hash && a.origin.kind === "local");
    if (localMatch) {
      const full = await this.resolveRegularFile(root, localMatch.path).catch(() => null);
      if (full) {
        const bytes = await readFile(full);
        if (sha256Buffer(bytes) === hash) {
          await this.putCasBlob(cwd, hash, bytes);
          return this.openCasBlob(cwd, hash);
        }
      }
    }

    // Remote P2P fetch only if Peer Adapter is explicitly configured and peerId is remote.
    if (peerHint && peerHint.peerId && peerHint.peerId !== "local" && this.peerAdapter && await this.peerAdapter.isConfigured()) {
      const fetched = await this.peerAdapter.fetchBlob({
        peerId: peerHint.peerId,
        sha256: hash,
        hintPath: peerHint.hintPath,
        workspaceId,
      });
      const buf = Buffer.from(fetched.bytes);
      await this.putCasBlob(cwd, hash, buf);
      await this.evictCasIfNeeded(cwd);
      return this.openCasBlob(cwd, hash);
    }

    return null;
  }

  /** Opens a remote/missing workspace asset via local CAS (fetching via Peer Adapter if configured). */
  async openRemoteAssetStream(
    cwd: string,
    workspaceId: string,
    relativePath: string,
  ): Promise<{ handle: FileHandle; size: number; mime: string } | null> {
    const safe = this.assertSafeRelativePath(relativePath);
    const root = await realpath(cwd);
    const manifest = await this.readManifestUnlocked(root, workspaceId);
    const entry = manifest.assets.find(a => a.path === safe);
    if (!entry) return null;
    const handle = await this.ensureBlobAvailable(
      cwd,
      workspaceId,
      entry.sha256,
      entry.origin.kind === "remote" ? { peerId: entry.origin.ownerNode, hintPath: safe } : undefined,
    );
    if (!handle) return null;
    const info = await handle.stat();
    return { handle, size: info.size, mime: entry.mime };
  }

  async openPoster(cwd: string, hash: string, ext: "webp" | "png"): Promise<{ handle: FileHandle; size: number; mime: string } | null> {
    const root = await realpath(cwd);
    const target = this.casPosterPath(root, hash, ext);
    let handle: FileHandle;
    try {
      handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close().catch(() => {});
        return null;
      }
      return { handle, size: info.size, mime: ext === "png" ? "image/png" : "image/webp" };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  /** Evicts oldest unpinned CAS blobs when total CAS size exceeds `maxCasBytes`. */
  async evictCasIfNeeded(cwd: string): Promise<{ evicted: number; totalBytes: number }> {
    return this.enqueue(cwd, async root => {
      const blobsDir = join(root, CAS_BLOBS_REL);
      const manifest = await this.readManifestUnlocked(root, "local");
      const pinned = new Set<string>();
      for (const snap of manifest.snapshots) {
        for (const entry of Object.values(snap.entries)) pinned.add(entry.sha256);
      }

      const items: Array<{ path: string; hash: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      const prefixes = await readdir(blobsDir).catch(() => []);
      for (const prefix of prefixes) {
        const sub = join(blobsDir, prefix);
        const files = await readdir(sub).catch(() => []);
        for (const name of files) {
          if (!SHA256_RE.test(name)) continue;
          const full = join(sub, name);
          const info = await lstat(full).catch(() => null);
          if (!info?.isFile()) continue;
          totalBytes += info.size;
          items.push({ path: full, hash: name, size: info.size, mtimeMs: info.mtimeMs });
        }
      }

      if (totalBytes <= this.maxCasBytes) return { evicted: 0, totalBytes };
      items.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let evicted = 0;
      for (const item of items) {
        if (totalBytes <= this.maxCasBytes) break;
        if (pinned.has(item.hash)) continue;
        await unlink(item.path).catch(() => {});
        totalBytes -= item.size;
        evicted += 1;
      }
      return { evicted, totalBytes };
    });
  }
}
