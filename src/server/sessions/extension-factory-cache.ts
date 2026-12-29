import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionFactory, InlineExtension, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";

interface JitiInstance {
  import<T = unknown>(id: string, opts?: { default?: boolean }): Promise<T>;
}
type CreateJiti = (filename: string, opts?: Record<string, unknown>) => JitiInstance;

interface CachedFactory {
  fingerprint: string;
  factory: ExtensionFactory;
}

export interface PreparedExtensionSet {
  additionalExtensionPaths: string[];
  extensionFactories: InlineExtension[];
  extensionsOverride?: (result: LoadExtensionsResult) => LoadExtensionsResult;
  cachedHitPaths: ReadonlySet<string>;
}

const RUNTIME_SNAPSHOT_PREFIX = ".pi-web-runtime-";

async function fileFingerprint(path: string): Promise<string | null> {
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` : null;
}

function buildHostAliases(piEntry: string, piRequire: NodeJS.Require): Record<string, string> {
  const tryResolve = (specifier: string): string | null => {
    try { return piRequire.resolve(specifier); }
    catch {
      try { return fileURLToPath(import.meta.resolve(specifier)); }
      catch { return null; }
    }
  };
  const aliases: Record<string, string> = {
    "@earendil-works/pi-coding-agent": piEntry,
    "@mariozechner/pi-coding-agent": piEntry,
  };
  const mappings: Array<[string, readonly string[]]> = [
    ["@earendil-works/pi-agent-core", ["@earendil-works/pi-agent-core", "@mariozechner/pi-agent-core"]],
    ["@earendil-works/pi-tui", ["@earendil-works/pi-tui", "@mariozechner/pi-tui"]],
    ["@earendil-works/pi-ai/compat", ["@earendil-works/pi-ai", "@earendil-works/pi-ai/compat", "@mariozechner/pi-ai", "@mariozechner/pi-ai/compat"]],
    ["@earendil-works/pi-ai/oauth", ["@earendil-works/pi-ai/oauth", "@mariozechner/pi-ai/oauth"]],
    ["@earendil-works/pi-ai/providers/all", ["@earendil-works/pi-ai/providers/all", "@mariozechner/pi-ai/providers/all"]],
    ["typebox", ["typebox", "@sinclair/typebox"]],
    ["typebox/compile", ["typebox/compile", "@sinclair/typebox/compile"]],
    ["typebox/value", ["typebox/value", "@sinclair/typebox/value"]],
  ];
  for (const [target, keys] of mappings) {
    const resolved = tryResolve(target);
    if (!resolved) continue;
    for (const key of keys) aliases[key] = resolved;
  }
  return aliases;
}

/**
 * Caches compiled Pi extension factories across workspaces (CWDs).
 *
 * `@earendil-works/pi-coding-agent`'s internal `extensionCache` keeps only a single
 * active CWD and clears the entire cache whenever `cwd` changes, forcing `jiti`
 * to re-transpile every installed extension on every cross-project session open.
 * Caching the module factory per canonical file + stat fingerprint lets each
 * session instantiate fresh handlers/tools bound to its real `cwd` in milliseconds.
 */
export class ExtensionFactoryCache {
  private readonly entries = new Map<string, CachedFactory>();
  private readonly pending = new Map<string, Promise<ExtensionFactory | null>>();
  private readonly nonCacheable = new Set<string>();
  private loaderPromise: Promise<{ createJiti: CreateJiti; piEntry: string; alias: Record<string, string> } | null> | null = null;
  private generation = 0;

  private getLoader() {
    this.loaderPromise ??= (async () => {
      try {
        const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
        const piRequire = createRequire(piEntry);
        const jitiEntry = piRequire.resolve("jiti");
        const mod = await import(pathToFileURL(jitiEntry).href) as { createJiti?: CreateJiti };
        if (typeof mod.createJiti !== "function") return null;
        return { createJiti: mod.createJiti, piEntry, alias: buildHostAliases(piEntry, piRequire) };
      } catch {
        return null;
      }
    })();
    return this.loaderPromise;
  }

  private async importFactory(extPath: string): Promise<ExtensionFactory | null> {
    const loader = await this.getLoader();
    if (!loader) return null;
    try {
      const jiti = loader.createJiti(loader.piEntry, { moduleCache: false, alias: loader.alias });
      const exported = await jiti.import(extPath, { default: true });
      return typeof exported === "function" ? exported as ExtensionFactory : null;
    } catch {
      return null;
    }
  }

  async loadFactory(extPath: string): Promise<ExtensionFactory | null> {
    if (basename(extPath).startsWith(RUNTIME_SNAPSHOT_PREFIX) || this.nonCacheable.has(extPath)) return null;
    const fingerprint = await fileFingerprint(extPath);
    if (!fingerprint) return null;
    const cached = this.entries.get(extPath);
    if (cached && cached.fingerprint === fingerprint) return cached.factory;

    const inflightKey = `${this.generation}\0${extPath}\0${fingerprint}`;
    const inflight = this.pending.get(inflightKey);
    if (inflight) return inflight;

    const generation = this.generation;
    const work = (async (): Promise<ExtensionFactory | null> => {
      const factory = await this.importFactory(extPath);
      if (factory && this.generation === generation && !this.nonCacheable.has(extPath)) {
        this.entries.set(extPath, { fingerprint, factory });
      }
      return factory;
    })().finally(() => {
      this.pending.delete(inflightKey);
    });
    this.pending.set(inflightKey, work);
    return work;
  }

  /** Evict a stateful extension whose cached module closure failed to re-register and force fresh imports. */
  markUncacheable(extPath: string): void {
    this.entries.delete(extPath);
    this.nonCacheable.add(extPath);
  }

  /** Split runtime extension paths into cached inline factories (preserving real paths) and native fallback paths. */
  async prepare(paths: readonly string[], extraFactories: readonly InlineExtension[] = []): Promise<PreparedExtensionSet> {
    const fallbackPaths: string[] = [];
    const cachedFactories: InlineExtension[] = [];
    const syntheticToReal = new Map<string, string>();
    const cachedHitPaths = new Set<string>();
    for (let i = 0; i < paths.length; i++) {
      const extPath = paths[i]!;
      let factory: ExtensionFactory | null;
      if (this.nonCacheable.has(extPath)) {
        factory = basename(extPath).startsWith(RUNTIME_SNAPSHOT_PREFIX) ? null : await this.importFactory(extPath);
      } else {
        const prior = this.entries.get(extPath);
        factory = await this.loadFactory(extPath);
        if (factory && prior && factory === prior.factory) cachedHitPaths.add(extPath);
      }
      if (!factory) {
        fallbackPaths.push(extPath);
        continue;
      }
      const inlineName = `pi-web-cached:${i}`;
      syntheticToReal.set(`<inline:${inlineName}>`, extPath);
      cachedFactories.push({ name: inlineName, factory });
    }
    const extensionFactories: InlineExtension[] = [...cachedFactories, ...extraFactories];
    if (syntheticToReal.size === 0) {
      return { additionalExtensionPaths: fallbackPaths, extensionFactories, cachedHitPaths };
    }
    return {
      additionalExtensionPaths: fallbackPaths,
      extensionFactories,
      cachedHitPaths,
      extensionsOverride: (result: LoadExtensionsResult): LoadExtensionsResult => {
        for (const ext of result.extensions) {
          const realPath = syntheticToReal.get(ext.path);
          if (!realPath) continue;
          ext.path = realPath;
          ext.resolvedPath = realPath;
          for (const shortcut of ext.shortcuts.values()) {
            if (syntheticToReal.has(shortcut.extensionPath)) shortcut.extensionPath = realPath;
          }
          for (const flag of ext.flags.values()) {
            if (syntheticToReal.has(flag.extensionPath)) flag.extensionPath = realPath;
          }
        }
        for (const err of result.errors) {
          const realPath = syntheticToReal.get(err.path);
          if (realPath) err.path = realPath;
        }
        const runtime = result.runtime as {
          pendingProviderRegistrations?: Array<{ extensionPath?: string }>;
          pendingNativeProviderRegistrations?: Array<{ extensionPath?: string }>;
          pendingVirtualModelRegistrations?: Array<{ extensionPath?: string }>;
        };
        for (const list of [runtime.pendingProviderRegistrations, runtime.pendingNativeProviderRegistrations, runtime.pendingVirtualModelRegistrations]) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            const realPath = item.extensionPath ? syntheticToReal.get(item.extensionPath) : undefined;
            if (realPath) item.extensionPath = realPath;
          }
        }
        return result;
      },
    };
  }

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.pending.clear();
    this.nonCacheable.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
