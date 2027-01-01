import { createHash, timingSafeEqual } from "node:crypto";
import { lstat, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentFetch } from "#shared/network/http-transport.mjs";
import { isHostedPluginManifest, type HostedPluginManifest } from "@chengzhiyi/pi-web-protocol";
import { extractHostedArchive, MAX_ARCHIVE_BYTES } from "./archive.ts";
import { snapshotDevPackage } from "./dev-package.ts";
import { HostedPluginError, isMissing } from "../runtime/errors.ts";
import { catalogEntryFromPackage, DEFAULT_NPM_REGISTRY } from "../catalog/external-registry.ts";
import type { CatalogEntry } from "../catalog/catalog-schema.ts";
import { compatibleRelease, officialPlugin, OFFICIAL_PLUGINS, selectRelease, type OfficialPlugin, type RegistryRelease } from "../catalog/official-catalog.ts";
import { sha256, validateHostedPackage, type HostedPackage } from "../state/resources.ts";
import { atomicJson, boundedRead, privateDirectory, readJson, readJournal, withStorageLock } from "../state/storage.ts";
import { satisfiesHost, stableVersion, supportedHostVersion } from "../catalog/versions.ts";

export interface InstalledHostedVersion { version: string; digest: string; integrity: string; directory: string; installedAt: string }
interface InstallationIndex { schema: 1; revision: number; versions: Record<string, InstalledHostedVersion[]> }
interface InstallJournal { schema: 1; pluginId: string; next: InstalledHostedVersion }
interface DevSourceRecord { contentHash?: string; version?: string; versions?: string[] }
export interface InstallerOptions {
  root: string;
  hostVersion: string;
  catalog?: readonly OfficialPlugin[];
  fetch?: typeof globalThis.fetch;
}
export function verifyArchiveIntegrity(bytes: Buffer, integrity: string): void {
  // Official hosted artifacts require SHA-512 SRI. No registry SHA-1 fallback.
  const match = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(integrity);
  if (!match) throw new HostedPluginError("invalid_integrity", "A single SHA-512 tarball integrity is required");
  const expected = Buffer.from(match[1]!, "base64"), actual = createHash("sha512").update(bytes).digest();
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new HostedPluginError("integrity_mismatch", "Downloaded package failed integrity verification");
}
/** New code is staged and validated before it becomes installed; active code is never overwritten. */
export class HostedPluginInstaller {
  readonly root: string;
  readonly hostVersion: string;
  private readonly entries: OfficialPlugin[];
  private readonly fetcher: typeof globalThis.fetch;
  constructor(options: InstallerOptions) {
    if (!supportedHostVersion(options.hostVersion)) throw new HostedPluginError("invalid_version", "Host requires an exact stable or alpha.N version");
    this.root = options.root; this.hostVersion = options.hostVersion; this.entries = [...(options.catalog ?? OFFICIAL_PLUGINS)]; this.fetcher = options.fetch ?? environmentFetch;
  }
  get catalog(): readonly OfficialPlugin[] { return this.entries; }
  registerCatalogPlugin(plugin: OfficialPlugin): void {
    const index = this.entries.findIndex(item => item.id === plugin.id);
    if (index >= 0) this.entries[index] = plugin;
    else this.entries.push(plugin);
  }
  unregisterCatalogPlugin(id: string): void {
    const index = this.entries.findIndex(item => item.id === id);
    if (index >= 0) this.entries.splice(index, 1);
  }
  /** Inspect a third-party npm package and derive its self-described CatalogEntry solely from `@chengzhiyi/pi-web-protocol`. */
  async inspectExternal(id: string, registry = DEFAULT_NPM_REGISTRY, signal?: AbortSignal): Promise<{ entry: CatalogEntry; release: RegistryRelease }> {
    const probe: OfficialPlugin = { id, name: id, description: { zh: id, en: id }, registry, recommendedVersion: "0.0.0", requiredCapabilities: [], official: false, external: true };
    const url = this.trustedUrl(`${registry}/${encodeURIComponent(id)}`, probe);
    const bytes = await this.download(url, 8 * 1024 * 1024, signal, "metadata");
    let metadata: unknown;
    try { metadata = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new HostedPluginError("registry_invalid", "Invalid registry metadata JSON"); }
    const release = selectRelease(metadata, probe, this.hostVersion);
    const raw = (metadata as { versions?: Record<string, Record<string, unknown>> }).versions?.[release.version];
    const entry = catalogEntryFromPackage({
      name: id,
      version: release.version,
      piWebapp: release.piWebapp as HostedPluginManifest,
      piWebappCatalog: raw?.piWebappCatalog,
    }, `${id}@${release.version}`, registry);
    return { entry, release };
  }
  private async index(): Promise<InstallationIndex> {
    const bytes = await boundedRead(join(this.root, "installed.json"), 2 * 1024 * 1024);
    if (bytes === null) return { schema: 1, revision: 0, versions: {} };
    let index: InstallationIndex | null;
    try { index = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as InstallationIndex | null; }
    catch { throw new HostedPluginError("invalid_storage", "Invalid JSON storage record; original bytes preserved"); }
    if (!index) throw new HostedPluginError("invalid_storage", "Null installation index; restore metadata before cleanup");
    if (index.schema !== 1 || !Number.isSafeInteger(index.revision) || index.revision < 0 || !index.versions || typeof index.versions !== "object" || Array.isArray(index.versions)) throw new HostedPluginError("invalid_storage", "Invalid plugin installation index");
    for (const [id, versions] of Object.entries(index.versions)) {
      // Another host sharing this store (e.g. a dev host) may have installed a plugin this host's catalog
      // lacks. Keep its record and bytes untouched but never let it block the plugins this host does know.
      if (!this.catalog.some(p => p.id === id)) continue;
      if (!Array.isArray(versions) || versions.length > 16 || new Set(versions.map(v => v.version)).size !== versions.length) throw new HostedPluginError("invalid_storage", "Invalid installed version list");
      for (const version of versions) this.validateRecord(id, version);
    }
    return index;
  }
  private validateRecord(id: string, value: InstalledHostedVersion) {
    if (!value || !stableVersion(value.version) || !/^[a-f0-9]{64}$/.test(value.digest) || value.directory !== `${sha256(id)}/${value.version}-${value.digest}` || typeof value.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(value.integrity) || typeof value.installedAt !== "string") throw new HostedPluginError("invalid_storage", "Invalid installed plugin record");
  }
  private path(record: InstalledHostedVersion): string { return join(this.root, "versions", record.directory); }
  private async recoverLocked(): Promise<InstallationIndex> {
    const index = await this.index(), journal = await readJournal<InstallJournal>(join(this.root, "install-journal.json"));
    if (journal) {
      if (journal.schema !== 1 || Object.keys(journal).some(k => !["schema", "pluginId", "next"].includes(k))) throw new HostedPluginError("invalid_storage", "Invalid install journal");
      officialPlugin(journal.pluginId, this.catalog); this.validateRecord(journal.pluginId, journal.next);
      // Index is the only installed source of truth. A renamed but uncommitted package is an orphan,
      // not permission to start code after a crash. Keep it for validation/retry, never execute it.
      const referenced = index.versions[journal.pluginId]?.find(v => v.version === journal.next.version);
      if (referenced && referenced.digest !== journal.next.digest) throw new HostedPluginError("invalid_storage", "Conflicting installation journal");
      await rm(join(this.root, "install-journal.json"));
    }
    await this.recoverCollection(index);
    // No concurrent installer can own a stage while holding this root lock.
    const staging = join(this.root, "staging"); await privateDirectory(staging);
    for (const name of await readdir(staging)) {
      if (!/^stage-[A-Za-z0-9]+$/.test(name) || (await lstat(join(staging, name))).isSymbolicLink()) throw new HostedPluginError("invalid_storage", "Invalid abandoned staging directory");
      await rm(join(staging, name), { recursive: true });
    }
    return index;
  }
  private async recoverCollection(index: InstallationIndex): Promise<void> {
    const path = join(this.root, "gc-journal.json");
    const journal = await readJournal<{ schema: number; pluginId: string; records: InstalledHostedVersion[] }>(path);
    if (!journal) return;
    if (journal.schema !== 1 || Object.keys(journal).some(k => !["schema", "pluginId", "records"].includes(k)) || !Array.isArray(journal.records) || !journal.records.length) throw new HostedPluginError("gc_recovery_required", "Invalid gc-journal.json; stop all owners and inspect it before cleanup");
    officialPlugin(journal.pluginId, this.catalog);
    for (const record of journal.records) this.validateRecord(journal.pluginId, record);
    const referenced = journal.records.filter(record => index.versions[journal.pluginId]?.some(v => v.directory === record.directory));
    if (referenced.length && referenced.length !== journal.records.length) throw new HostedPluginError("gc_recovery_required", "Conflicting GC journal/index; restore installation metadata before cleanup");
    if (!referenced.length) {
      await privateDirectory(join(this.root, "versions"));
      await privateDirectory(join(this.root, "versions", sha256(journal.pluginId)));
      for (const record of journal.records) await rm(this.path(record), { recursive: true, force: true });
    }
    // All referenced means the index commit never happened; abort this GC without deleting code.
    await rm(path);
  }
  /** References are sampled UNDER the installer lock, not from an earlier inventory.
   * The manager additionally owns its operation fence and broker lock.
   */
  async collect(id: string, references: () => Promise<readonly string[]>): Promise<string[]> {
    officialPlugin(id, this.catalog);
    return withStorageLock(this.root, async () => {
      const index = await this.recoverLocked(), versions = index.versions[id] ?? [];
      const keep = new Set(await references());
      // Keep the latest accepted installation as well (install is deliberately separate from enable).
      const latest = versions.at(-1); if (latest) keep.add(latest.version);
      const remove = versions.filter(v => !keep.has(v.version));
      await this.removeLocked(id, index, remove);
      return remove.map(v => v.version);
    });
  }
  private async removeLocked(id: string, index: InstallationIndex, remove: InstalledHostedVersion[]): Promise<void> {
    if (!remove.length) return;
    await privateDirectory(join(this.root, "versions"));
    await privateDirectory(join(this.root, "versions", sha256(id)));
    await atomicJson(join(this.root, "gc-journal.json"), { schema: 1, pluginId: id, records: remove });
    index.versions[id] = (index.versions[id] ?? []).filter(v => !remove.some(r => r.directory === v.directory)); index.revision++;
    // Deregister first. Recovery deletes only if the entire atomic removal committed.
    await atomicJson(join(this.root, "installed.json"), index);
    await this.recoverCollection(index);
  }
  async inventory(options?: { recover?: boolean }): Promise<{ revision: number; versions: Record<string, InstalledHostedVersion[]> }> {
    if (options?.recover === false) {
      // Lock-free atomic snapshot read of installed.json for read-only status polls (e.g. GET /api/hosted-plugins).
      const index = await this.index();
      return { revision: index.revision, versions: structuredClone(index.versions) };
    }
    return withStorageLock(this.root, async () => { const index = await this.recoverLocked(); return { revision: index.revision, versions: structuredClone(index.versions) }; });
  }
  private trustedUrl(value: string, plugin: OfficialPlugin): URL {
    let url: URL;
    try { url = new URL(value); } catch { throw new HostedPluginError("registry_denied", "Invalid registry URL"); }
    const registry = new URL(plugin.registry);
    if (url.protocol !== "https:" || url.origin !== registry.origin || url.username || url.password || url.hash || url.search) throw new HostedPluginError("registry_denied", "Only the official registry origin is permitted");
    return url;
  }
  private async download(url: URL, limit: number, signal?: AbortSignal, kind: "metadata" | "tarball" = "tarball"): Promise<Buffer> {
    const abort = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
    let response: Response;
    try { response = await this.fetcher(url, { redirect: "error", signal: abort, headers: { Accept: "application/json, application/octet-stream" } }); }
    catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new HostedPluginError("registry_unreachable", error instanceof Error ? error.message : "Registry network request failed");
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new HostedPluginError(response.status === 404 ? `${kind}_not_found` : "download_failed", `Registry ${kind} request failed (${response.status})`);
    }
    if (response.url && new URL(response.url).origin !== url.origin) throw new HostedPluginError("registry_denied", "Registry redirect is forbidden");
    const reader = response.body.getReader(), chunks: Buffer[] = []; let length = 0;
    const cancel = () => { void reader.cancel(abort.reason).catch(() => {}); };
    abort.addEventListener("abort", cancel, { once: true });
    try {
      abort.throwIfAborted();
      if (Number(response.headers.get("content-length")) > limit) throw new HostedPluginError("download_too_large", "Registry response exceeds budget");
      for (;;) {
        const next = await reader.read(); if (next.done) break;
        length += next.value.length;
        if (length > limit) throw new HostedPluginError("download_too_large", "Registry response exceeds budget");
        chunks.push(Buffer.from(next.value));
      }
      abort.throwIfAborted(); return Buffer.concat(chunks);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof HostedPluginError) throw error;
      throw new HostedPluginError("registry_unreachable", error instanceof Error ? error.message : "Registry response interrupted");
    } finally { abort.removeEventListener("abort", cancel); await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  async check(id: string, installedVersion?: string, exact?: string, signal?: AbortSignal): Promise<RegistryRelease> {
    const plugin = officialPlugin(id, this.catalog);
    if (exact && !stableVersion(exact)) throw new HostedPluginError("invalid_version", "Choose an exact stable version");
    const url = this.trustedUrl(`${plugin.registry}/${encodeURIComponent(id)}`, plugin);
    let metadata: unknown;
    const bytes = await this.download(url, 8 * 1024 * 1024, signal, "metadata");
    try { metadata = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new HostedPluginError("registry_invalid", "Invalid registry metadata JSON"); }
    return selectRelease(metadata, plugin, this.hostVersion, installedVersion, exact);
  }
  async install(id: string, release: RegistryRelease, signal?: AbortSignal): Promise<HostedPackage> {
    const plugin = officialPlugin(id, this.catalog);
    if (!compatibleRelease(release, plugin, this.hostVersion)) throw new HostedPluginError("incompatible_plugin", "Plugin release is incompatible with this host");
    const bytes = await this.download(this.trustedUrl(release.dist.tarball, plugin), MAX_ARCHIVE_BYTES, signal);
    return this.installArchive(id, bytes, release.dist.integrity, release.version, signal);
  }
  /** Local tgz verification uses exactly the same extraction/validation/commit path; no npm scripts. */
  async installArchive(id: string, bytes: Buffer, integrity: string, expectedVersion: string, signal?: AbortSignal): Promise<HostedPackage> {
    const plugin = officialPlugin(id, this.catalog);
    if (!stableVersion(expectedVersion)) throw new HostedPluginError("invalid_version", "Choose an exact stable version");
    if (bytes.length > MAX_ARCHIVE_BYTES) throw new HostedPluginError("download_too_large", "Package archive exceeds budget");
    verifyArchiveIntegrity(bytes, integrity);
    return withStorageLock(this.root, async () => {
      const index = await this.recoverLocked(); signal?.throwIfAborted();
      const staging = await mkdtemp(join(this.root, "staging", "stage-"));
      try {
        await extractHostedArchive(bytes, staging); signal?.throwIfAborted();
        const pkg = await validateHostedPackage(staging, id);
        if (pkg.version !== expectedVersion || !isHostedPluginManifest(pkg.manifest) || !satisfiesHost(this.hostVersion, pkg.manifest.hostRange) || !plugin.requiredCapabilities.every(c => pkg.manifest.capabilities.includes(c))) throw new HostedPluginError("incompatible_plugin", "Archive version/capabilities differ from selected release");
        return await this.commitStaged(id, index, staging, pkg, integrity, signal);
      } finally { await rm(staging, { recursive: true, force: true }); }
    });
  }
  /** Move a validated staging directory into the immutable store and index it. Caller holds the storage lock. */
  private async commitStaged(id: string, index: InstallationIndex, staging: string, pkg: HostedPackage, integrity: string, signal?: AbortSignal): Promise<HostedPackage> {
    const old = index.versions[id]?.find(v => v.version === pkg.version);
    if (old && old.digest !== pkg.digest) throw new HostedPluginError("version_replaced", "An installed immutable version cannot be replaced with different content");
    const record: InstalledHostedVersion = { version: pkg.version, digest: pkg.digest, integrity, directory: `${sha256(id)}/${pkg.version}-${pkg.digest}`, installedAt: new Date().toISOString() };
    await privateDirectory(join(this.root, "versions", sha256(id)));
    if (!old && (index.versions[id]?.length ?? 0) >= 16) throw new HostedPluginError("version_budget", "Retained plugin version budget reached; collect unreferenced versions first");
    await atomicJson(join(this.root, "install-journal.json"), { schema: 1, pluginId: id, next: record } satisfies InstallJournal);
    const destination = this.path(record);
    let exists = false;
    try { await lstat(destination); exists = true; } catch (error) { if (!isMissing(error)) throw error; }
    if (exists) {
      const installed = await validateHostedPackage(destination, id);
      if (installed.digest !== pkg.digest) throw new HostedPluginError("resource_changed", "Installed package content was modified");
    } else await rename(staging, destination);
    signal?.throwIfAborted();
    if (!old) {
      index.versions[id] = [...(index.versions[id] ?? []), record]; index.revision++;
      await atomicJson(join(this.root, "installed.json"), index);
    }
    await rm(join(this.root, "install-journal.json"));
    // Canonical: asset serving compares realpaths, so a symlinked data directory (e.g. /tmp on macOS) must not make a fresh install unservable.
    return { ...pkg, root: await realpath(destination) };
  }
  /** Developer-trusted local archive (explicit env opt-in, never the registry). It still goes through the full extraction, identity,
   * resource and host-range validation of `installArchive`; only the registry download and publisher SRI are replaced by a local hash. */
  async installDevArchive(id: string, file: string, signal?: AbortSignal): Promise<HostedPackage> {
    officialPlugin(id, this.catalog);
    const bytes = await readFile(file);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const probe = await mkdtemp(join(tmpdir(), "pi-dev-archive-"));
    try {
      await extractHostedArchive(bytes, probe);
      const version = (await validateHostedPackage(probe, id)).version;
      return await this.installArchive(id, bytes, integrity, version, signal);
    } finally { await rm(probe, { recursive: true, force: true }); }
  }
  private assertCompatible(plugin: OfficialPlugin, pkg: HostedPackage): void {
    if (!satisfiesHost(this.hostVersion, pkg.manifest.hostRange)) throw new HostedPluginError("incompatible_plugin", `Package hostRange ${pkg.manifest.hostRange} does not include host ${this.hostVersion}`);
    const missing = plugin.requiredCapabilities.filter(c => !pkg.manifest.capabilities.includes(c));
    if (missing.length) throw new HostedPluginError("incompatible_plugin", `Package lacks required capabilities: ${missing.join(", ")}`);
  }
  /** Developer-trusted package DIRECTORY (explicit opt-in via PI_WEBAPP_HOSTED_DEV_ROOTS / hosted-dev.json, never the registry).
   * package.json + dist/ are snapshotted into staging and then pass the identical identity, resource-hash, manifest, capability and
   * host-range validation as an archive. Only "immutable version / must come from a tgz" is relaxed: the installer assigns a fresh,
   * strictly increasing patch version per distinct content, and returns the already-installed version for unchanged content. */
  async installDevDirectory(id: string, directory: string, signal?: AbortSignal): Promise<HostedPackage> {
    const plugin = officialPlugin(id, this.catalog);
    return withStorageLock(this.root, async () => {
      const index = await this.recoverLocked(); signal?.throwIfAborted();
      const staging = await mkdtemp(join(this.root, "staging", "stage-"));
      try {
        const { contentHash, packageJson } = await snapshotDevPackage(directory, staging); signal?.throwIfAborted();
        const sourcesPath = join(this.root, "dev-sources.json");
        const sources = await readJson<Record<string, DevSourceRecord>>(sourcesPath) ?? {};
        const known = sources[id], installed = index.versions[id] ?? [];
        const same = known?.contentHash === contentHash && typeof known.version === "string" ? installed.find(v => v.version === known.version) : undefined;
        if (same) {
          const pkg = await validateHostedPackage(this.path(same), id);
          if (pkg.digest !== same.digest) throw new HostedPluginError("resource_changed", "Installed package integrity changed");
          this.assertCompatible(plugin, pkg);
          return pkg;
        }
        const base = typeof packageJson.version === "string" ? stableVersion(packageJson.version) : null;
        if (!base) throw new HostedPluginError("invalid_version", "A dev package needs an exact stable x.y.z version in package.json");
        const latestPatch = Math.max(-1, ...installed.map(v => stableVersion(v.version)).filter(v => v && v.major === base.major && v.minor === base.minor).map(v => v!.patch));
        const patch = Math.max(Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 1000), latestPatch + 1);
        const version = `${base.major}.${base.minor}.${patch}`;
        await writeFile(join(staging, "package.json"), JSON.stringify({ ...packageJson, version }, null, 2), { flag: "wx", mode: 0o600 });
        const pkg = await validateHostedPackage(staging, id);
        this.assertCompatible(plugin, pkg);
        const integrity = "sha512-" + createHash("sha512").update(contentHash).digest("base64");
        const committed = await this.commitStaged(id, index, staging, pkg, integrity, signal);
        const history = new Set([...(known?.versions ?? []), ...(typeof known?.version === "string" ? [known.version] : []), version]);
        sources[id] = { contentHash, version, versions: [...history] }; await atomicJson(sourcesPath, sources);
        return committed;
      } finally { await rm(staging, { recursive: true, force: true }); }
    });
  }
  /** Versions minted locally by `installDevDirectory` (synthetic timestamp patches that must not block switching back to npm releases). */
  async devVersions(id: string): Promise<Set<string>> {
    const sources = await readJson<Record<string, DevSourceRecord>>(join(this.root, "dev-sources.json"));
    const entry = sources?.[id];
    const versions = new Set<string>();
    if (typeof entry?.version === "string") versions.add(entry.version);
    if (Array.isArray(entry?.versions)) {
      for (const v of entry.versions) if (typeof v === "string") versions.add(v);
    }
    return versions;
  }
  /** Clear the cached dev content-hash entry for `id` so the next dev sync snapshots fresh from disk.
   * Previously minted dev version numbers are retained so switching off dev mode can still recognize them. */
  async clearDevCache(id: string): Promise<void> {
    officialPlugin(id, this.catalog);
    await withStorageLock(this.root, async () => {
      const sourcesPath = join(this.root, "dev-sources.json");
      const sources = await readJson<Record<string, DevSourceRecord>>(sourcesPath);
      const entry = sources?.[id];
      if (!sources || !entry) return;
      const history = new Set([...(entry.versions ?? []), ...(typeof entry.version === "string" ? [entry.version] : [])]);
      if (history.size) sources[id] = { versions: [...history] };
      else delete sources[id];
      await atomicJson(sourcesPath, sources);
    });
  }
  async load(id: string, version: string): Promise<HostedPackage> {
    const plugin = officialPlugin(id, this.catalog);
    return withStorageLock(this.root, async () => {
      const index = await this.recoverLocked(), record = index.versions[id]?.find(v => v.version === version);
      if (!record) throw new HostedPluginError("not_installed", "Plugin version is not installed");
      const pkg = await validateHostedPackage(this.path(record), id);
      if (pkg.digest !== record.digest) throw new HostedPluginError("resource_changed", "Installed package integrity changed");
      if (!satisfiesHost(this.hostVersion, pkg.manifest.hostRange) || !plugin.requiredCapabilities.every(c => pkg.manifest.capabilities.includes(c))) throw new HostedPluginError("incompatible_plugin", "Installed plugin range/capabilities are incompatible with this host");
      return pkg;
    });
  }
  /** Caller must hold lifecycle admission and exclude active/pending/referenced versions. Keeps data elsewhere. */
  async removeVersions(id: string, removable: readonly string[]): Promise<void> {
    officialPlugin(id, this.catalog);
    await withStorageLock(this.root, async () => {
      const index = await this.recoverLocked(), old = index.versions[id] ?? [];
      const remove = old.filter(v => removable.includes(v.version));
      await this.removeLocked(id, index, remove);
    });
  }
}
