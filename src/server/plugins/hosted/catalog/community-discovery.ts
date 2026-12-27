import { join } from "node:path";
import { environmentFetch } from "#shared/network/http-transport.mjs";
import {
  COMMUNITY_PLUGIN_KEYWORD,
  type CommunityPluginDiscoveryResult,
  type DiscoveredPluginCategory,
  type DiscoveredPluginSummary,
  type HostedCatalogIcon,
} from "#contracts/hosted-plugins.ts";
import { DEFAULT_NPM_REGISTRY, isOfficialScopedPackage } from "./external-registry.ts";
import type { OfficialPlugin } from "./official-catalog.ts";
import { atomicJson, privateDirectory, readJson } from "../state/storage.ts";

export const DEFAULT_CATALOG_SNAPSHOT_URLS: readonly string[] = Object.freeze([
  "https://cdn.jsdelivr.net/gh/chengzhiyi/pi-extensions@catalog/catalog.json",
  "https://fastly.jsdelivr.net/gh/chengzhiyi/pi-extensions@catalog/catalog.json",
]);

const PACKAGE_NAME_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const VALID_CATEGORIES = new Set<DiscoveredPluginCategory>(["design", "docs", "media3d", "workflow", "devdata"]);
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

interface CachedEntry {
  pluginId: string;
  name: string;
  description: { zh: string; en: string };
  version: string;
  hostRange?: string;
  official: boolean;
  category: DiscoveredPluginCategory;
  frontendMode?: "iframe" | "declarative";
  capabilities?: string[];
  author?: string;
  updatedAt?: string;
  monthlyDownloads?: number;
  keywords?: string[];
  links?: { npm?: string; homepage?: string; repository?: string };
}

interface DiskCatalogCache {
  schema: 1;
  source: "snapshot" | "npm";
  cachedAt: string;
  plugins: CachedEntry[];
}

export interface DiscoverQueryInput {
  q?: string;
  category?: string;
  source?: string;
  size?: number;
  from?: number;
  refresh?: boolean;
}

export interface LocalPluginState {
  installed: boolean;
  enabled: boolean;
  registered: boolean;
}

export interface CommunityDiscoveryOptions {
  root: string;
  officialCatalog: readonly OfficialPlugin[];
  catalogUrls?: readonly string[];
  npmRegistry?: string;
  fetch?: typeof globalThis.fetch;
  cacheTtlMs?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export function sanitizeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let candidate = raw.trim();
  if (candidate.startsWith("git+https://")) candidate = candidate.slice(4);
  if (candidate.endsWith(".git")) candidate = candidate.slice(0, -4);
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function sanitizeSearchQuery(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

function shortFallbackName(pluginId: string): string {
  const base = pluginId.includes("/") ? pluginId.split("/")[1]! : pluginId;
  return base.replace(/^pi-/, "").replace(/[-_]+/g, " ").replace(/\b[a-z]/g, ch => ch.toUpperCase());
}

export function deriveDiscoveredCategory(input: {
  category?: unknown;
  icon?: HostedCatalogIcon;
  keywords?: readonly string[];
  pluginId?: string;
}): DiscoveredPluginCategory {
  if (typeof input.category === "string" && VALID_CATEGORIES.has(input.category as DiscoveredPluginCategory)) {
    return input.category as DiscoveredPluginCategory;
  }
  if (input.icon === "drawing" || input.icon === "design") return "design";
  if (input.icon === "document" || input.icon === "spreadsheet") return "docs";
  if (input.icon === "video" || input.icon === "stage3d") return "media3d";

  const kw = new Set((input.keywords ?? []).map(k => k.toLowerCase()));
  const text = `${input.pluginId ?? ""} ${[...kw].join(" ")}`.toLowerCase();
  if (kw.has("3d") || kw.has("threejs") || kw.has("video") || kw.has("audio") || kw.has("music") || kw.has("companion") || kw.has("media3d") || /pi-(?:3d|video|companion|audio|midi)/.test(text)) {
    return "media3d";
  }
  if (kw.has("docs") || kw.has("markdown") || kw.has("sheets") || kw.has("spreadsheet") || kw.has("slides") || kw.has("notes") || kw.has("writing")) {
    return "docs";
  }
  if (kw.has("design") || kw.has("diagram") || kw.has("excalidraw") || kw.has("whiteboard") || kw.has("ui-design") || kw.has("mindmap") || kw.has("canvas") || kw.has("figma")) {
    return "design";
  }
  if (kw.has("database") || kw.has("sqlite") || kw.has("sql") || kw.has("api") || kw.has("http") || kw.has("git") || kw.has("code") || kw.has("dev") || kw.has("devtools") || kw.has("debug") || kw.has("data")) {
    return "devdata";
  }
  return "workflow";
}

function parseSnapshotEntry(raw: unknown): CachedEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const pluginId = typeof obj.pluginId === "string" ? obj.pluginId.trim() : "";
  if (!PACKAGE_NAME_RE.test(pluginId) || pluginId.length > 214) return null;
  const version = typeof obj.version === "string" && obj.version.trim() ? obj.version.trim().slice(0, 64) : "0.0.0";
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim().slice(0, 80) : shortFallbackName(pluginId);
  const rawDesc = obj.description;
  const descZh = typeof rawDesc === "object" && rawDesc && typeof (rawDesc as Record<string, unknown>).zh === "string"
    ? String((rawDesc as Record<string, unknown>).zh).trim().slice(0, 320)
    : typeof rawDesc === "string" ? rawDesc.trim().slice(0, 320) : "";
  const descEn = typeof rawDesc === "object" && rawDesc && typeof (rawDesc as Record<string, unknown>).en === "string"
    ? String((rawDesc as Record<string, unknown>).en).trim().slice(0, 320)
    : typeof rawDesc === "string" ? rawDesc.trim().slice(0, 320) : "";
  const keywords = Array.isArray(obj.keywords)
    ? [...new Set(obj.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map(k => k.trim().toLowerCase()))].slice(0, 20)
    : [];
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((c): c is string => typeof c === "string" && c.length > 0).slice(0, 32)
    : undefined;
  const rawLinks = obj.links && typeof obj.links === "object" ? obj.links as Record<string, unknown> : undefined;
  const npmLink = sanitizeHttpsUrl(rawLinks?.npm) ?? `https://www.npmjs.com/package/${encodeURIComponent(pluginId).replace(/%2F/gi, "/")}`;
  const homepage = sanitizeHttpsUrl(rawLinks?.homepage);
  const repository = sanitizeHttpsUrl(rawLinks?.repository);
  const monthlyDownloads = typeof obj.monthlyDownloads === "number" && Number.isFinite(obj.monthlyDownloads) && obj.monthlyDownloads >= 0
    ? Math.floor(obj.monthlyDownloads)
    : undefined;
  const official = isOfficialScopedPackage(pluginId);

  return {
    pluginId,
    name,
    description: { zh: descZh || descEn || name, en: descEn || descZh || name },
    version,
    ...(typeof obj.hostRange === "string" && obj.hostRange.trim() ? { hostRange: obj.hostRange.trim().slice(0, 64) } : {}),
    official,
    category: deriveDiscoveredCategory({ category: obj.category, keywords, pluginId }),
    ...(obj.frontendMode === "declarative" || obj.frontendMode === "iframe" ? { frontendMode: obj.frontendMode } : {}),
    ...(capabilities?.length ? { capabilities } : {}),
    ...(typeof obj.author === "string" && obj.author.trim() ? { author: obj.author.trim().slice(0, 80) } : {}),
    ...(typeof obj.updatedAt === "string" && obj.updatedAt.trim() ? { updatedAt: obj.updatedAt.trim().slice(0, 64) } : {}),
    ...(monthlyDownloads !== undefined ? { monthlyDownloads } : {}),
    keywords,
    links: { npm: npmLink, ...(homepage ? { homepage } : {}), ...(repository ? { repository } : {}) },
  };
}

function parseNpmSearchObject(raw: unknown): CachedEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const pkg = item.package && typeof item.package === "object" ? item.package as Record<string, unknown> : null;
  if (!pkg || typeof pkg.name !== "string") return null;
  const pluginId = pkg.name.trim();
  if (!PACKAGE_NAME_RE.test(pluginId) || pluginId.length > 214) return null;
  const version = typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim().slice(0, 64) : "0.0.0";
  const desc = typeof pkg.description === "string" ? pkg.description.trim().slice(0, 320) : "";
  const keywords = Array.isArray(pkg.keywords)
    ? [...new Set(pkg.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map(k => k.trim().toLowerCase()))].slice(0, 20)
    : [];
  const downloads = item.downloads && typeof item.downloads === "object" ? item.downloads as Record<string, unknown> : null;
  const monthlyDownloads = typeof downloads?.monthly === "number" && Number.isFinite(downloads.monthly) && downloads.monthly >= 0
    ? Math.floor(downloads.monthly)
    : undefined;
  const publisher = pkg.publisher && typeof pkg.publisher === "object" ? pkg.publisher as Record<string, unknown> : null;
  const maintainers = Array.isArray(pkg.maintainers) ? pkg.maintainers : [];
  const firstMaintainer = maintainers[0] && typeof maintainers[0] === "object" ? (maintainers[0] as Record<string, unknown>).username : undefined;
  const author = (typeof publisher?.username === "string" && publisher.username !== "GitHub Actions" && publisher.username.trim())
    || (typeof firstMaintainer === "string" && firstMaintainer.trim())
    || (isOfficialScopedPackage(pluginId) ? "chengzhiyi" : undefined);
  const rawLinks = pkg.links && typeof pkg.links === "object" ? pkg.links as Record<string, unknown> : null;
  const npmLink = sanitizeHttpsUrl(rawLinks?.npm) ?? `https://www.npmjs.com/package/${encodeURIComponent(pluginId).replace(/%2F/gi, "/")}`;
  const homepage = sanitizeHttpsUrl(rawLinks?.homepage);
  const repository = sanitizeHttpsUrl(rawLinks?.repository);
  const name = shortFallbackName(pluginId);

  return {
    pluginId,
    name,
    description: { zh: desc || name, en: desc || name },
    version,
    official: isOfficialScopedPackage(pluginId),
    category: deriveDiscoveredCategory({ keywords, pluginId }),
    ...(author ? { author: author.slice(0, 80) } : {}),
    ...(typeof pkg.date === "string" ? { updatedAt: pkg.date.slice(0, 64) } : {}),
    ...(monthlyDownloads !== undefined ? { monthlyDownloads } : {}),
    keywords,
    links: { npm: npmLink, ...(homepage ? { homepage } : {}), ...(repository ? { repository } : {}) },
  };
}

function resolveSnapshotUrls(explicit?: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  if (explicit) return [...explicit];
  const raw = env.PI_WEBAPP_CATALOG_URL?.trim();
  if (!raw) return [...DEFAULT_CATALOG_SNAPSHOT_URLS];
  const urls: string[] = [];
  for (const part of raw.split(",").map(s => s.trim()).filter(Boolean)) {
    const safe = sanitizeHttpsUrl(part);
    if (safe) urls.push(safe);
  }
  return urls.length ? urls : [...DEFAULT_CATALOG_SNAPSHOT_URLS];
}

async function fetchBoundedJson(fetcher: typeof globalThis.fetch, url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetcher(url, {
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: "application/json" },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body.cancel().catch(() => {});
    throw new Error("Response exceeds size limit");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.length;
      if (total > MAX_RESPONSE_BYTES) throw new Error("Response exceeds size limit");
      chunks.push(Buffer.from(next.value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

/**
 * 3-tier global plugin discovery service:
 * 1. Static verified `catalog.json` snapshot (CDN / `PI_WEBAPP_CATALOG_URL`)
 * 2. Live npm registry search (`keywords:pi-webapp-plugin`) fallback
 * 3. Local disk cache (`community-catalog-cache.json`) + bundled offline official seed
 */
export class CommunityPluginDiscovery {
  private readonly dir: string;
  private readonly cacheFile: string;
  private readonly officialCatalog: readonly OfficialPlugin[];
  private readonly snapshotUrls: string[];
  private readonly npmRegistry: string;
  private readonly fetcher: typeof globalThis.fetch;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private memoryCache: { source: "snapshot" | "npm"; cachedAt: string; fetchedAtMs: number; plugins: CachedEntry[] } | null = null;
  private inflight: Promise<{ source: "snapshot" | "npm" | "cache" | "offline"; cachedAt: string; plugins: CachedEntry[]; offline: boolean }> | null = null;

  constructor(options: CommunityDiscoveryOptions) {
    this.dir = options.root;
    this.cacheFile = join(options.root, "community-catalog-cache.json");
    this.officialCatalog = options.officialCatalog;
    this.snapshotUrls = resolveSnapshotUrls(options.catalogUrls, options.env);
    this.npmRegistry = options.npmRegistry ?? DEFAULT_NPM_REGISTRY;
    this.fetcher = options.fetch ?? environmentFetch;
    this.cacheTtlMs = options.cacheTtlMs ?? CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private async readDiskCache(): Promise<DiskCatalogCache | null> {
    const raw = await readJson<DiskCatalogCache>(this.cacheFile);
    if (!raw || raw.schema !== 1 || !Array.isArray(raw.plugins) || typeof raw.cachedAt !== "string") return null;
    const plugins = raw.plugins.map(parseSnapshotEntry).filter((item): item is CachedEntry => item !== null);
    return { schema: 1, source: raw.source === "npm" ? "npm" : "snapshot", cachedAt: raw.cachedAt, plugins };
  }

  private async writeDiskCache(source: "snapshot" | "npm", cachedAt: string, plugins: CachedEntry[]): Promise<void> {
    try {
      await privateDirectory(this.dir);
      await atomicJson(this.cacheFile, { schema: 1, source, cachedAt, plugins } satisfies DiskCatalogCache);
    } catch { /* Disk cache is best-effort; never fail discovery reads. */ }
  }

  private async fetchFromSnapshot(): Promise<CachedEntry[] | null> {
    for (const url of this.snapshotUrls) {
      try {
        const parsed = await fetchBoundedJson(this.fetcher, url, 10_000);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const doc = parsed as Record<string, unknown>;
        if (doc.schemaVersion !== 1 || !Array.isArray(doc.plugins)) continue;
        const entries = doc.plugins.map(parseSnapshotEntry).filter((item): item is CachedEntry => item !== null);
        if (entries.length > 0) return entries;
      } catch { /* Try next snapshot mirror or fall back to npm. */ }
    }
    return null;
  }

  private async fetchFromNpm(): Promise<CachedEntry[] | null> {
    try {
      const origin = new URL(this.npmRegistry).origin;
      const url = `${origin}/-/v1/search?text=${encodeURIComponent(`keywords:${COMMUNITY_PLUGIN_KEYWORD}`)}&size=100`;
      const parsed = await fetchBoundedJson(this.fetcher, url, 12_000);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const objects = (parsed as { objects?: unknown }).objects;
      if (!Array.isArray(objects)) return null;
      const entries = objects.map(parseNpmSearchObject).filter((item): item is CachedEntry => item !== null);
      return entries;
    } catch {
      return null;
    }
  }

  private async loadCatalog(refresh: boolean): Promise<{ source: "snapshot" | "npm" | "cache" | "offline"; cachedAt: string; plugins: CachedEntry[]; offline: boolean }> {
    const nowMs = this.now();
    if (!refresh && this.memoryCache && nowMs - this.memoryCache.fetchedAtMs < this.cacheTtlMs) {
      return { source: this.memoryCache.source, cachedAt: this.memoryCache.cachedAt, plugins: this.memoryCache.plugins, offline: false };
    }
    if (!refresh) {
      const disk = await this.readDiskCache();
      const parsedAt = disk ? Date.parse(disk.cachedAt) : Number.NaN;
      if (disk && Number.isFinite(parsedAt) && nowMs - parsedAt < this.cacheTtlMs && disk.plugins.length > 0) {
        this.memoryCache = { source: disk.source, cachedAt: disk.cachedAt, fetchedAtMs: parsedAt, plugins: disk.plugins };
        return { source: "cache", cachedAt: disk.cachedAt, plugins: disk.plugins, offline: false };
      }
    }
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const cachedAt = new Date(this.now()).toISOString();
      const fromSnapshot = await this.fetchFromSnapshot();
      if (fromSnapshot && fromSnapshot.length > 0) {
        this.memoryCache = { source: "snapshot", cachedAt, fetchedAtMs: this.now(), plugins: fromSnapshot };
        await this.writeDiskCache("snapshot", cachedAt, fromSnapshot);
        return { source: "snapshot" as const, cachedAt, plugins: fromSnapshot, offline: false };
      }
      const fromNpm = await this.fetchFromNpm();
      if (fromNpm !== null) {
        this.memoryCache = { source: "npm", cachedAt, fetchedAtMs: this.now(), plugins: fromNpm };
        if (fromNpm.length > 0) await this.writeDiskCache("npm", cachedAt, fromNpm);
        return { source: "npm" as const, cachedAt, plugins: fromNpm, offline: false };
      }
      const staleDisk = await this.readDiskCache();
      if (staleDisk && staleDisk.plugins.length > 0) {
        return { source: "cache" as const, cachedAt: staleDisk.cachedAt, plugins: staleDisk.plugins, offline: true };
      }
      return { source: "offline" as const, cachedAt, plugins: [], offline: true };
    })().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async discover(
    input: DiscoverQueryInput,
    localStates: ReadonlyMap<string, LocalPluginState>,
  ): Promise<CommunityPluginDiscoveryResult> {
    const query = sanitizeSearchQuery(input.q);
    const category = typeof input.category === "string" ? input.category.trim().toLowerCase() : "all";
    const sourceFilter = typeof input.source === "string" ? input.source.trim().toLowerCase() : "all";
    const size = Math.min(100, Math.max(1, Number.isSafeInteger(input.size) ? Number(input.size) : 40));
    const from = Math.min(500, Math.max(0, Number.isSafeInteger(input.from) ? Number(input.from) : 0));

    const loaded = await this.loadCatalog(input.refresh === true);

    // Merge bundled offline official seed with discovered remote items (deduplicated by pluginId).
    const merged = new Map<string, DiscoveredPluginSummary>();
    for (const seed of this.officialCatalog) {
      const local = localStates.get(seed.id);
      merged.set(seed.id, {
        pluginId: seed.id,
        name: seed.name,
        description: { ...seed.description },
        version: seed.recommendedVersion,
        official: seed.official !== false,
        category: deriveDiscoveredCategory({ icon: seed.icon, pluginId: seed.id }),
        author: "chengzhiyi",
        icon: seed.icon,
        links: { npm: `https://www.npmjs.com/package/${encodeURIComponent(seed.id).replace(/%2F/gi, "/")}` },
        installed: local?.installed ?? false,
        enabled: local?.enabled ?? false,
        registered: local?.registered ?? false,
        bundledOffline: true,
      });
    }

    for (const remote of loaded.plugins) {
      const local = localStates.get(remote.pluginId);
      const existing = merged.get(remote.pluginId);
      if (existing) {
        // Keep bundled icon & curated Chinese description when remote came from bare npm search,
        // while enriching with live monthlyDownloads, author, updatedAt, links, and version.
        merged.set(remote.pluginId, {
          ...existing,
          version: remote.version || existing.version,
          ...(remote.hostRange ? { hostRange: remote.hostRange } : {}),
          ...(remote.frontendMode ? { frontendMode: remote.frontendMode } : {}),
          ...(remote.capabilities ? { capabilities: remote.capabilities } : {}),
          ...(remote.updatedAt ? { updatedAt: remote.updatedAt } : {}),
          ...(remote.monthlyDownloads !== undefined ? { monthlyDownloads: remote.monthlyDownloads } : {}),
          ...(remote.keywords?.length ? { keywords: remote.keywords } : {}),
          ...(remote.links ? { links: { ...existing.links, ...remote.links } } : {}),
        });
      } else {
        merged.set(remote.pluginId, {
          ...remote,
          installed: local?.installed ?? false,
          enabled: local?.enabled ?? false,
          registered: local?.registered ?? false,
          bundledOffline: false,
        });
      }
    }

    const qLower = query.toLowerCase();
    const filtered = [...merged.values()].filter(item => {
      if (sourceFilter === "official" && !item.official) return false;
      if (sourceFilter === "community" && item.official) return false;
      if (category === "official") {
        if (!item.official) return false;
      } else if (category && category !== "all" && VALID_CATEGORIES.has(category as DiscoveredPluginCategory)) {
        if (item.category !== category) return false;
      }
      if (qLower) {
        const hay = `${item.name} ${item.pluginId} ${item.description.zh} ${item.description.en} ${item.author ?? ""} ${(item.keywords ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    filtered.sort((a, b) =>
      ((b.monthlyDownloads ?? 0) - (a.monthlyDownloads ?? 0))
      || (Number(b.official) - Number(a.official))
      || a.name.localeCompare(b.name)
      || a.pluginId.localeCompare(b.pluginId)
    );

    return {
      keyword: COMMUNITY_PLUGIN_KEYWORD,
      query,
      total: filtered.length,
      items: filtered.slice(from, from + size),
      cachedAt: loaded.cachedAt,
      source: loaded.source,
      ...(loaded.offline ? { offline: true } : {}),
    };
  }
}
