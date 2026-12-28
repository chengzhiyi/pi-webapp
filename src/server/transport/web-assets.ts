import type { BigIntStats } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export interface WebAssetEntry {
  path: string;
  type: string;
}

export interface LoadedWebAsset {
  asset: WebAssetEntry;
  bytes: Buffer;
  gzip?: Buffer;
}

const COMPRESSIBLE_MIME_RE = /^(?:text\/|application\/(?:json|javascript)|image\/svg\+xml)/i;
const MIN_COMPRESS_BYTES = 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;

const BASE_WEB_ASSETS: ReadonlyArray<readonly [string, WebAssetEntry]> = [
  ["/", { path: "index.html", type: "text/html; charset=utf-8" }],
  ["/assets/app.js", { path: "assets/app.js", type: "text/javascript; charset=utf-8" }],
];

const MANIFEST_ASSET_TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
};

const DIR_ASSET_TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
};

const MANIFEST_ASSET_PATH = /^assets\/(?:[\w-]+\/)*[\w.-]+\.(?:js|css|woff2?|ttf|png|jpe?g|svg|webp)$/;
const DYNAMIC_ASSET_REQUEST = /^\/assets\/(?:[\w-]+\/)*[\w.-]+\.(?:js|css|woff2?|ttf|png|jpe?g|svg|webp)$/;
const DIR_ASSET_NAME = /^[\w.-]+\.(js|css|woff2?|ttf)$/;
const SWAP_RETRY_DELAYS_MS = [15, 30, 60];

function hasDotSegment(value: string): boolean {
  return value.split("/").some((segment) => segment === "." || segment === "..");
}

function isEnoent(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatStat(info: BigIntStats | null): string {
  return info ? `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}` : "none";
}

async function readWebRootSignature(root: string): Promise<string | null> {
  const [rootStat, assetsStat, manifestStat, extraStat] = await Promise.all([
    stat(root, { bigint: true }).catch(() => null),
    stat(join(root, "assets"), { bigint: true }).catch(() => null),
    stat(join(root, ".vite/manifest.json"), { bigint: true }).catch(() => null),
    stat(join(root, ".vite/static-assets.json"), { bigint: true }).catch(() => null),
  ]);
  if (!rootStat) return null;
  return `${formatStat(rootStat)}|${formatStat(assetsStat)}|${formatStat(manifestStat)}|${formatStat(extraStat)}`;
}

/** Only build-manifest entries are served; maps, traversal and arbitrary files remain inaccessible. */
export async function readAssetManifest(root: string): Promise<Record<string, WebAssetEntry>> {
  try {
    const manifest: unknown = JSON.parse(await readFile(join(root, ".vite/manifest.json"), "utf8"));
    if (!manifest || typeof manifest !== "object") return {};
    const files = new Set<string>();
    const extra: unknown = await readFile(join(root, ".vite/static-assets.json"), "utf8").then(JSON.parse).catch(() => []);
    for (const entry of [...Object.values(manifest), { assets: Array.isArray(extra) ? extra : [] }]) {
      if (!entry || typeof entry !== "object") continue;
      for (const value of [entry.file, ...(Array.isArray(entry.css) ? entry.css : []), ...(Array.isArray(entry.assets) ? entry.assets : [])]) {
        if (typeof value === "string" && MANIFEST_ASSET_PATH.test(value) && !hasDotSegment(value)) files.add(value);
      }
    }
    return Object.fromEntries([...files].map((path) => [`/${path}`, { path, type: MANIFEST_ASSET_TYPES[path.split(".").pop()!]! }]));
  } catch { return {}; } // Tests and old builds may not have a manifest.
}

async function buildAssetInventory(root: string): Promise<Map<string, WebAssetEntry>> {
  const inventory = new Map<string, WebAssetEntry>(BASE_WEB_ASSETS);
  for (const [route, entry] of Object.entries(await readAssetManifest(root))) {
    inventory.set(route, entry);
  }
  // DSH Markdown loads language grammars and KaTeX fonts lazily. Only files
  // inventoried from the compiled assets directory can be served here.
  for (const name of await readdir(join(root, "assets")).catch(() => [])) {
    if (name === "." || name === "..") continue;
    const match = DIR_ASSET_NAME.exec(name);
    if (!match) continue;
    inventory.set(`/assets/${name}`, { path: `assets/${name}`, type: DIR_ASSET_TYPES[match[1]!]! });
  }
  return inventory;
}

/**
 * Serves static web build artifacts while tracking atomic `web/dist` rebuild swaps.
 * Steady-state hits avoid extra directory scans; misses on valid `/assets/*` paths
 * and stale `ENOENT` hits refresh the inventory once the on-disk build changes.
 */
export class WebAssetStore {
  private readonly webRoot: string;
  private inventory: Map<string, WebAssetEntry>;
  private contentCache = new Map<string, { bytes: Buffer; gzip?: Buffer }>();
  private contentCacheBytes = 0;
  private signature: string | null;
  private refreshing: Promise<void> | null = null;

  private constructor(webRoot: string, inventory: Map<string, WebAssetEntry>, signature: string | null) {
    this.webRoot = webRoot;
    this.inventory = inventory;
    this.signature = signature;
  }

  private clearContentCache(): void {
    this.contentCache.clear();
    this.contentCacheBytes = 0;
  }

  private cacheAsset(path: string, asset: WebAssetEntry, bytes: Buffer): LoadedWebAsset {
    const gzip = bytes.length >= MIN_COMPRESS_BYTES && COMPRESSIBLE_MIME_RE.test(asset.type)
      ? gzipSync(bytes, { level: 6 })
      : undefined;
    const entrySize = bytes.length + (gzip?.length ?? 0);
    if (entrySize <= MAX_CACHE_BYTES / 2) {
      while (this.contentCacheBytes + entrySize > MAX_CACHE_BYTES && this.contentCache.size > 0) {
        const oldest = this.contentCache.keys().next().value;
        if (oldest === undefined) break;
        const dropped = this.contentCache.get(oldest);
        this.contentCache.delete(oldest);
        if (dropped) this.contentCacheBytes -= dropped.bytes.length + (dropped.gzip?.length ?? 0);
      }
      this.contentCache.set(path, { bytes, gzip });
      this.contentCacheBytes += entrySize;
    }
    return { asset, bytes, gzip };
  }

  static async create(webRoot: string): Promise<WebAssetStore> {
    const signature = await readWebRootSignature(webRoot);
    const inventory = await buildAssetInventory(webRoot);
    return new WebAssetStore(webRoot, inventory, signature);
  }

  private async waitForWebRoot(): Promise<string | null> {
    let sig = await readWebRootSignature(this.webRoot);
    if (sig !== null) return sig;
    for (const delay of SWAP_RETRY_DELAYS_MS) {
      await sleep(delay);
      sig = await readWebRootSignature(this.webRoot);
      if (sig !== null) return sig;
    }
    return null;
  }

  private async runRefresh(force: boolean): Promise<void> {
    const sig = await this.waitForWebRoot();
    // Never poison the cache with an empty map if webRoot vanished transiently.
    if (sig === null) return;
    if (!force && sig === this.signature) return;
    let nextInventory = await buildAssetInventory(this.webRoot);
    const postSig = await readWebRootSignature(this.webRoot);
    if (postSig === null) {
      const settledSig = await this.waitForWebRoot();
      if (settledSig === null) return;
      nextInventory = await buildAssetInventory(this.webRoot);
      const finalSig = await readWebRootSignature(this.webRoot);
      this.inventory = nextInventory;
      this.clearContentCache();
      this.signature = finalSig === settledSig ? settledSig : null;
      return;
    }
    this.inventory = nextInventory;
    this.clearContentCache();
    this.signature = postSig === sig ? sig : null;
  }

  private async refresh(force: boolean, neededPath?: string): Promise<void> {
    while (this.refreshing) {
      await this.refreshing;
      if (!force && neededPath && this.inventory.has(neededPath)) return;
    }
    const task = this.runRefresh(force);
    this.refreshing = task;
    try {
      await task;
    } finally {
      if (this.refreshing === task) this.refreshing = null;
    }
  }

  async read(path: string): Promise<LoadedWebAsset | null> {
    let asset = this.inventory.get(path);
    if (!asset) {
      if (!DYNAMIC_ASSET_REQUEST.test(path) || hasDotSegment(path)) return null;
      await this.refresh(false, path);
      asset = this.inventory.get(path);
      if (!asset) return null;
    }
    const cached = path === "/" ? undefined : this.contentCache.get(path);
    if (cached) {
      return { asset, bytes: cached.bytes, gzip: cached.gzip };
    }
    try {
      const bytes = await readFile(join(this.webRoot, asset.path));
      return path === "/" ? { asset, bytes } : this.cacheAsset(path, asset, bytes);
    } catch (cause) {
      if (!isEnoent(cause)) throw cause;
      // Either webRoot was transiently absent mid-swap or a rebuild removed this old-hash asset.
      await this.refresh(true);
      const refreshed = this.inventory.get(path);
      if (!refreshed) return null;
      const bytes = await readFile(join(this.webRoot, refreshed.path));
      return path === "/" ? { asset: refreshed, bytes } : this.cacheAsset(path, refreshed, bytes);
    }
  }
}
