import { join } from "node:path";
import { HOSTED_DECLARATIVE_RENDER_ACTION, isDeclarativeFrontend, isHostedPluginManifest, type HostedPluginManifest } from "@chengzhiyi/pi-web-protocol";
import { OFFICIAL_PLUGIN_SCOPE } from "#contracts/hosted-plugins.ts";
import { HostedPluginError } from "../runtime/errors.ts";
import { parseCatalogEntry, type CatalogEntry } from "./catalog-schema.ts";
import type { OfficialPlugin } from "./official-catalog.ts";
import { FRAME_FEATURES, type FrameFeature, type HostedPluginPolicy } from "./plugin-policies.ts";
import { atomicJson, privateDirectory, readJson, withStorageLock } from "../state/storage.ts";
import { stableVersion } from "./versions.ts";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const EXTERNAL_FRAME_FEATURES: ReadonlySet<string> = new Set(FRAME_FEATURES);

export function isOfficialScopedPackage(pluginId: string): boolean {
  return pluginId.startsWith(OFFICIAL_PLUGIN_SCOPE);
}

/** Optional mirror registry override via `PI_WEBAPP_PLUGIN_REGISTRY` (bare https origin only). */
export function configuredPluginRegistry(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PI_WEBAPP_PLUGIN_REGISTRY?.trim();
  if (!raw) return DEFAULT_NPM_REGISTRY;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" && parsed.origin === raw) return raw;
  } catch { /* fall back to official default */ }
  return DEFAULT_NPM_REGISTRY;
}

/**
 * Filters a self-described package's `browser.allow` list against the host's strict
 * `FRAME_FEATURES` allowlist, rejecting non-allowlisted or injected values (`;` / whitespace / unknown features).
 */
export function sanitizeExternalBrowserAllow(raw: unknown): FrameFeature[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const filtered: FrameFeature[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !EXTERNAL_FRAME_FEATURES.has(item) || seen.has(item)) continue;
    seen.add(item);
    filtered.push(item as FrameFeature);
    if (filtered.length >= FRAME_FEATURES.length) break;
  }
  return filtered.length ? filtered : undefined;
}

export interface ExternalPluginRecord {
  entry: CatalogEntry;
  registeredAt: string;
}

interface ExternalRegistryFile {
  schema: 1;
  plugins: ExternalPluginRecord[];
}

export interface SelfDescribedPackage {
  name: string;
  version?: string;
  piWebapp: HostedPluginManifest;
  piWebappCatalog?: unknown;
}

/**
 * Derive a catalog entry and runtime policy solely from a package's protocol v2 manifest
 * (with optional `piWebappCatalog` overrides). Third-party developers only need
 * `@chengzhiyi/pi-web-protocol` and never have to modify pi-webapp source code.
 */
export function catalogEntryFromPackage(pkg: SelfDescribedPackage, where: string, registry = DEFAULT_NPM_REGISTRY): CatalogEntry {
  if (!PACKAGE_NAME.test(pkg.name) || pkg.name.length > 214) {
    throw new HostedPluginError("invalid_catalog", `${where}: invalid package name`);
  }
  if (!isHostedPluginManifest(pkg.piWebapp)) {
    throw new HostedPluginError("invalid_catalog", `${where}: piWebapp is not a valid hosted v2 manifest`);
  }
  const normalizedRegistry = new URL(registry).origin;
  if (new URL(registry).protocol !== "https:" || normalizedRegistry !== registry) {
    throw new HostedPluginError("invalid_catalog", `${where}: registry must be a bare https origin`);
  }
  const version = pkg.version && stableVersion(pkg.version) ? pkg.version : "0.0.0";

  // 1. Explicit `piWebappCatalog` block (backwards compatible with existing dev packages).
  if (pkg.piWebappCatalog !== undefined) {
    const block = pkg.piWebappCatalog;
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      throw new HostedPluginError("invalid_catalog", `${where}: piWebappCatalog must be an object`);
    }
    if ("id" in block || "registry" in block) {
      throw new HostedPluginError("invalid_catalog", `${where}: piWebappCatalog must not set id or registry; the package name is the id`);
    }
    const base = parseCatalogEntry({
      registry: normalizedRegistry,
      recommendedVersion: version,
      requiredCapabilities: [...pkg.piWebapp.capabilities],
      ...(pkg.piWebapp.display ? { name: pkg.piWebapp.display.name, description: pkg.piWebapp.display.description } : {}),
      ...block,
      id: pkg.name,
    }, where, "piWebappCatalog");
    const actions = isDeclarativeFrontend(pkg.piWebapp.frontend) && !base.policy.actions.includes(HOSTED_DECLARATIVE_RENDER_ACTION)
      ? [...base.policy.actions, HOSTED_DECLARATIVE_RENDER_ACTION]
      : base.policy.actions;
    const official = isOfficialScopedPackage(pkg.name);
    return {
      ...base,
      ...(official ? {} : { official: false as const }),
      external: true,
      policy: {
        ...base.policy,
        actions,
        ...(pkg.piWebapp.downloads && !base.policy.downloads ? { downloads: pkg.piWebapp.downloads } : {}),
        ...(pkg.piWebapp.recovery && !base.policy.recovery ? { recovery: pkg.piWebapp.recovery } : {}),
      },
    };
  }

  // 2. Pure protocol-driven declaration: `piWebapp.display` + `piWebapp.contribution`.
  const display = pkg.piWebapp.display;
  const contribution = pkg.piWebapp.contribution;
  if (!display || !contribution) {
    throw new HostedPluginError("invalid_catalog", `${where}: ${pkg.name} must declare piWebapp.display and piWebapp.contribution (or piWebappCatalog)`);
  }
  const declarative = isDeclarativeFrontend(pkg.piWebapp.frontend);
  const actions = declarative ? [HOSTED_DECLARATIVE_RENDER_ACTION] : [];
  const rawBrowser = pkg.piWebapp.browser;
  const externalAllow = sanitizeExternalBrowserAllow(rawBrowser?.allow);
  const externalBrowser = rawBrowser && (rawBrowser.wasm !== undefined || rawBrowser.media !== undefined || externalAllow !== undefined)
    ? {
      ...(rawBrowser.wasm !== undefined ? { wasm: rawBrowser.wasm } : {}),
      ...(rawBrowser.media !== undefined ? { media: rawBrowser.media } : {}),
      ...(externalAllow ? { allow: externalAllow } : {}),
    }
    : undefined;
  const rawFileHandlers = (contribution as { fileHandlers?: ReadonlyArray<{ extensions: readonly string[]; mode: "default" | "option"; panelKind?: string }> }).fileHandlers;
  const parsedFileHandlers = Array.isArray(rawFileHandlers) && rawFileHandlers.length > 0 && rawFileHandlers.length <= 16
    ? rawFileHandlers
      .filter(h => h && Array.isArray(h.extensions) && h.extensions.length > 0 && (h.mode === "default" || h.mode === "option")
        && (h.panelKind === undefined || contribution.panels.includes(h.panelKind))
        && h.extensions.every((ext: unknown) => typeof ext === "string" && /^\.[a-z0-9]{1,16}$/.test(ext)))
      .map(h => ({ extensions: [...h.extensions], mode: h.mode, ...(h.panelKind ? { panelKind: h.panelKind } : {}) }))
    : undefined;
  const rawEntryHidden = (contribution.entry as { hidden?: unknown }).hidden;
  const policy: HostedPluginPolicy = {
    tools: {},
    readonlyActions: [],
    actions,
    checkpointActions: [],
    contribution: {
      entry: {
        ...contribution.entry,
        description: { ...contribution.entry.description },
        ...(typeof rawEntryHidden === "boolean" ? { hidden: rawEntryHidden } : {}),
      },
      panels: [...contribution.panels],
      artifactTools: [...contribution.artifactTools],
      toolViews: [...contribution.toolViews],
      panelAlias: { ...contribution.panelAlias },
      ...(parsedFileHandlers?.length ? { fileHandlers: parsedFileHandlers } : {}),
    },
    ...(externalBrowser ? { browser: externalBrowser } : {}),
    ...(pkg.piWebapp.workspace ? { workspace: { files: pkg.piWebapp.workspace.files.map(f => ({ ...f })) } } : {}),
    ...(pkg.piWebapp.runtime?.invokeTimeoutMs !== undefined ? { runtime: { invokeTimeoutMs: Math.min(Math.max(pkg.piWebapp.runtime.invokeTimeoutMs, 1_000), 180_000) } } : {}),
    ...(pkg.piWebapp.downloads ? { downloads: { extensions: [...pkg.piWebapp.downloads.extensions], ...(pkg.piWebapp.downloads.maxBytes !== undefined ? { maxBytes: pkg.piWebapp.downloads.maxBytes } : {}) } } : {}),
    ...(pkg.piWebapp.recovery ? { recovery: { ...pkg.piWebapp.recovery } } : {}),
    selfDescribedTools: true,
  };
  const official = isOfficialScopedPackage(pkg.name);
  return {
    id: pkg.name,
    name: display.name,
    description: { ...display.description },
    registry: normalizedRegistry,
    recommendedVersion: version,
    requiredCapabilities: [...pkg.piWebapp.capabilities],
    ...(official ? {} : { official: false as const }),
    external: true,
    policy,
  };
}

/** Persistent user-registered external hosted plugins stored under `<hosted-root>/external-plugins.json`. */
export class ExternalPluginRegistry {
  private readonly dir: string;
  private readonly file: string;
  constructor(root: string) {
    this.dir = root;
    this.file = join(root, "external-plugins.json");
  }
  async list(): Promise<CatalogEntry[]> {
    const data = await readJson<ExternalRegistryFile>(this.file);
    if (!data || data.schema !== 1 || !Array.isArray(data.plugins)) return [];
    const entries: CatalogEntry[] = [];
    for (const record of data.plugins) {
      if (!record?.entry || typeof record.entry.id !== "string") continue;
      const official = isOfficialScopedPackage(record.entry.id);
      entries.push({ ...record.entry, ...(official ? {} : { official: false as const }), external: true });
    }
    return entries;
  }
  async upsert(entry: CatalogEntry): Promise<void> {
    await privateDirectory(this.dir);
    await withStorageLock(this.dir, async () => {
      const existing = await this.list();
      const official = isOfficialScopedPackage(entry.id);
      const next: ExternalPluginRecord[] = [
        ...existing.filter(item => item.id !== entry.id).map(item => ({ entry: item, registeredAt: new Date().toISOString() })),
        { entry: { ...entry, ...(official ? {} : { official: false as const }), external: true }, registeredAt: new Date().toISOString() },
      ];
      await atomicJson(this.file, { schema: 1, plugins: next } satisfies ExternalRegistryFile);
    });
  }
  async remove(pluginId: string): Promise<boolean> {
    await privateDirectory(this.dir);
    return withStorageLock(this.dir, async () => {
      const existing = await this.list();
      const filtered = existing.filter(item => item.id !== pluginId);
      if (filtered.length === existing.length) return false;
      const next: ExternalPluginRecord[] = filtered.map(item => ({ entry: item, registeredAt: new Date().toISOString() }));
      await atomicJson(this.file, { schema: 1, plugins: next } satisfies ExternalRegistryFile);
      return true;
    });
  }
}

export function splitCatalogEntry(entry: CatalogEntry): { plugin: OfficialPlugin; policy: HostedPluginPolicy } {
  const { policy, ...plugin } = entry;
  return { plugin, policy };
}
