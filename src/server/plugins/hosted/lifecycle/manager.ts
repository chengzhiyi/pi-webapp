import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { isDeclarativeFrontend, type HostedInvocation, type HostedScope, type HostedToolDescriptor } from "@chengzhiyi/pi-web-protocol";
import type { WorkspaceFileRule } from "../catalog/plugin-policies.ts";
import { CapabilityBroker, type CapabilityBrokerOptions } from "../capabilities/broker.ts";
import { parseDeclarations } from "../capabilities/declarations.ts";
import { PluginScheduler } from "../capabilities/scheduler.ts";
import { HostedPluginError, failure } from "../runtime/errors.ts";
import { HostedPluginInstaller, type InstalledHostedVersion } from "./installer.ts";
import { officialPlugin, type OfficialPlugin, type RegistryRelease, type UpdatePolicy } from "../catalog/official-catalog.ts";
import { HostedStateBroker } from "../state/state-broker.ts";
import { HostedPluginSupervisor, type HostedSwitchHooks, type RestartDrainMode } from "../runtime/supervisor.ts";
export type { RestartDrainMode };
import { hostedAsset, type HostedPackage } from "../state/resources.ts";
import { atomicJson, boundedRead, readJson, withStorageLock } from "../state/storage.ts";
import { compareVersions } from "../catalog/versions.ts";
import { readFile } from "node:fs/promises";
import { activePair, candidateHost, inFlightPair, pairRoot, readPair, writePair, type PairIntent } from "../../../updates/hosted-pair.ts";

interface Policy { updatePolicy: UpdatePolicy; pinnedVersion?: string }
export interface UpdateDiagnostic {
  hostVersion: string; checkedAt: string; status: "available" | "up-to-date" | "failed";
  version?: string; message: string; code?: string;
}
export interface HostedManagerOptions {
  root: string;
  hostVersion: string;
  /** Current application package root, supplied by production bootstrap for full startup identity. */
  packageRoot?: string;
  workerEntry: string;
  catalog?: readonly OfficialPlugin[];
  fetch?: typeof globalThis.fetch;
  hooks(id: string): HostedSwitchHooks;
  /** Enter the all-Agent settled barrier only for activation/disable, AFTER background preparation. */
  lifecycle?<T>(pluginId: string, operation: () => Promise<T>, shutdown?: boolean): Promise<T>;
  legacy?(id: string): (request: HostedInvocation) => Promise<unknown>;
  /** Reviewed workspace file rules per plugin (policy data). */
  workspaceRules?(id: string): readonly WorkspaceFileRule[];
  /** Reviewed per-invocation timeout per plugin. */
  invokeTimeoutMs?(id: string): number | undefined;
  /** Enables network/sessions for plugins that declare them. Without it every capability call is denied. */
  capabilities?: CapabilityBrokerOptions;
  /** Host-authenticated scope for scheduled ticks; null skips the tick. The plugin never chooses it. */
  scheduledScope?(pluginId: string): HostedScope | null;
  onScheduleError?(pluginId: string, scheduleId: string, error: unknown): void;
  /** Test seam for timers. */
  /** Plugin id -> local .tgz (developer opt-in). Those plugins install/update from the file, never the registry. */
  devArchives?: ReadonlyMap<string, string>;
  /** Plugin id -> developer package directory (explicit opt-in). The map may be updated live; entries win over `devArchives`. */
  devRoots?: ReadonlyMap<string, string>;
  scheduleTimers?: { setInterval(fn: () => void, ms: number): unknown; clearInterval(handle: unknown): void };
  /** Optional diagnostics reporter for unexpected startup/storage/lifecycle failures. */
  reportError?(cause: unknown, context: { stage: string; pluginId: string; code?: string }): void;
  /** Optional background check for newer compatible releases of installed plugins. */
  backgroundUpdateCheck?: boolean | { initialDelayMs?: number; intervalMs?: number };
  /** Optional callback when background checks or crashes change visible plugin state. */
  onBackgroundChange?(): void;
}
const REPORTABLE_MANAGE_ERROR_CODES = new Set(["gc_recovery_required", "runtime_owned", "invalid_storage", "storage_missing", "plugin_failed", "restart_recovery_changed"]);
const REPORTABLE_INVOKE_ERROR_CODES = new Set(["worker_exited", "worker_timeout", "plugin_failed", "invalid_tools"]);
const DEFAULT_UPDATE_CHECK_DELAY_MS = 15_000;
const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export interface ManagedHostedPlugin {
  id: string; name: string; description: { zh: string; en: string }; official: boolean; external?: boolean;
  source: "official" | "dev" | "external";
  installed: boolean; installedVersions: string[]; version: string | null; activeVersion: string | null; runningVersion: string | null;
  enabled: boolean; phase: string; generation: number | null; pendingVersion: string | null;
  updatePolicy: UpdatePolicy; pinnedVersion?: string; updateDiagnostic?: UpdateDiagnostic; availableVersion: string | null; error?: ReturnType<typeof failure>;
  digest?: string; frontendMode?: "iframe" | "declarative"; document?: string; controller?: string; assetBase?: string; workspaceAssetPrefix?: string;
  iconPath?: string; iconMode?: "image" | "mask"; artworkPath?: string;
  downloads?: { extensions: readonly string[]; maxBytes?: number };
  recovery?: { draftPrefix?: string; draftExtension?: string };
}
/** Application-level service; authentication/scope resolution belongs to the host, never the plugin. */
export class HostedPluginManager {
  readonly installer: HostedPluginInstaller;
  private readonly options: HostedManagerOptions;
  private readonly supervisors = new Map<string, HostedPluginSupervisor>();
  private readonly packages = new Map<string, HostedPackage>();
  private readonly assetTokens = new Map<string, string>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly reads = new Set<Promise<unknown>>();
  private readonly errors = new Map<string, ReturnType<typeof failure>>();
  private readonly liveDiagnostics = new Map<string, UpdateDiagnostic>();
  private readonly pendingCommitDiagnostics = new Map<string, Omit<UpdateDiagnostic, "hostVersion" | "checkedAt">>();
  private readonly available = new Map<string, RegistryRelease>();
  private readonly assetLeases = new Map<string, Map<string, number>>();
  private closing = false;
  private readonly capabilities?: CapabilityBroker;
  private readonly scheduler: PluginScheduler;
  private updateCheckDelayTimer: ReturnType<typeof setTimeout> | null = null;
  private updateCheckIntervalTimer: ReturnType<typeof setInterval> | null = null;
  private updateCheckInFlight: Promise<{ checked: number; available: number }> | null = null;
  private lastBackgroundUpdateCheckAt = 0;
  constructor(options: HostedManagerOptions) {
    this.options = options;
    this.installer = new HostedPluginInstaller({ root: join(options.root, "packages"), hostVersion: options.hostVersion, catalog: options.catalog, fetch: options.fetch });
    this.capabilities = options.capabilities ? new CapabilityBroker(options.capabilities) : undefined;
    this.scheduler = new PluginScheduler({
      invoke: async (pluginId, schedule) => {
        const scope = this.closing ? null : options.scheduledScope?.(pluginId) ?? null;
        if (!scope) return;
        await this.supervisor(pluginId).invoke({ requestId: randomUUID(), scope, kind: "action", action: schedule.action, input: { schedule: schedule.id } });
      },
      onError: (pluginId, schedule, error) => options.onScheduleError?.(pluginId, schedule.id, error),
      ...options.scheduleTimers,
    });
    for (const plugin of this.installer.catalog) this.attachPlugin(plugin);
  }
  private attachPlugin(plugin: OfficialPlugin): void {
    if (this.supervisors.has(plugin.id)) return;
    const assets = this.options.capabilities?.assets;
    const broker = new HostedStateBroker(
      join(this.options.root, "data"),
      plugin.id,
      this.options.legacy?.(plugin.id),
      undefined,
      this.options.workspaceRules?.(plugin.id),
      assets ? {
        onBeforeCommit: (cwd, relPath) => assets.preserveInCas(cwd, relPath),
        onAfterCommit: (cwd, workspaceId, relPath) => assets.recordFileChange(cwd, workspaceId, relPath),
      } : undefined,
    );
    const hooks = this.options.hooks(plugin.id);
    this.supervisors.set(plugin.id, new HostedPluginSupervisor(broker, this.options.workerEntry, {
      validateCandidate: tools => hooks.validateCandidate?.(tools),
      canSwitch: () => hooks.canSwitch(),
      freeze: () => hooks.freeze(),
      ...(hooks.freezeForAppUpdate ? { freezeForAppUpdate: () => hooks.freezeForAppUpdate!() } : {}),
      resume: () => hooks.resume(),
      onWorkerCrash: error => {
        const detail = failure(error);
        this.errors.set(plugin.id, detail);
        this.options.reportError?.(error, { stage: "hosted_worker_crash", pluginId: plugin.id, code: detail.code });
        this.options.onBackgroundChange?.();
      },
      committed: async active => {
        if (active.enabled) {
          const pendingDiag = this.pendingCommitDiagnostics.get(plugin.id);
          if (pendingDiag && pendingDiag.version === active.version) {
            this.pendingCommitDiagnostics.delete(plugin.id);
            this.liveDiagnostics.set(plugin.id, { ...pendingDiag, hostVersion: this.options.hostVersion, checkedAt: new Date().toISOString() });
          }
          const pkg = await this.installer.load(plugin.id, active.version);
          this.packages.set(plugin.id, pkg);
          this.assetTokens.set(plugin.id, randomBytes(24).toString("base64url"));
          try { this.scheduler.start(plugin.id, parseDeclarations(pkg.manifest).schedules); }
          catch (error) { this.scheduler.stop(plugin.id); this.errors.set(plugin.id, failure(error)); }
        } else { this.scheduler.stop(plugin.id); this.packages.delete(plugin.id); this.assetTokens.delete(plugin.id); }
        await hooks.committed(active);
      },
    }, this.capabilities));
  }
  /** Dynamically register an external third-party plugin at runtime (no host restart or code change required). */
  registerPlugin(plugin: OfficialPlugin): void {
    this.installer.registerCatalogPlugin(plugin);
    this.attachPlugin(plugin);
  }
  /** Remove an already-uninstalled external plugin from the active runtime registry. */
  unregisterPlugin(id: string): void {
    this.scheduler.stop(id);
    this.supervisors.delete(id);
    this.packages.delete(id);
    this.assetTokens.delete(id);
    this.available.delete(id);
    this.errors.delete(id);
    this.liveDiagnostics.delete(id);
    this.pendingCommitDiagnostics.delete(id);
    this.installer.unregisterCatalogPlugin(id);
  }
  /** Developer-supplied source (directory or tgz) for this plugin, or null for the registry. */
  private devSource(id: string): ((signal?: AbortSignal) => Promise<HostedPackage>) | null {
    const root = this.options.devRoots?.get(id), archive = this.options.devArchives?.get(id);
    if (!root && !archive) return null;
    return async signal => {
      // A switch that fails (e.g. an open editor never acknowledges its flush) skips the usual post-operation
      // collection and leaves its build installed. Collect first, so repeated saves cannot exhaust the
      // retained-version budget and wedge the dev loop. Best effort: the post-operation collection still reports.
      await this.collectSettled(id).catch(() => {});
      return root ? this.installer.installDevDirectory(id, root, signal) : this.installer.installDevArchive(id, archive!, signal);
    };
  }
  isDevPlugin(id: string): boolean { return !!(this.options.devRoots?.has(id) || this.options.devArchives?.has(id)); }
  private supervisor(id: string) {
    officialPlugin(id, this.installer.catalog);
    const supervisor = this.supervisors.get(id);
    if (!supervisor) throw new HostedPluginError("unknown_plugin", "Plugin runtime is not registered");
    return supervisor;
  }
  /** Plugin operations queue per plugin and use only that plugin's own storage locks.
   * Host-update state (the pair journal) never fences installing, enabling, disabling or removing a plugin. */
  private serialize<T>(id: string, run: () => Promise<T>): Promise<T> {
    this.supervisor(id);
    if (this.closing) return Promise.reject(new HostedPluginError("manager_closed", "Plugin manager is shutting down"));
    const result = (this.operations.get(id) ?? Promise.resolve()).then(run, run);
    this.operations.set(id, result);
    void result.then(() => this.errors.delete(id), error => { this.errors.set(id, failure(error)); }).finally(() => { if (this.operations.get(id) === result) this.operations.delete(id); });
    return result;
  }
  private lifecycle<T>(id: string, operation: () => Promise<T>, shutdown = false): Promise<T> {
    return this.options.lifecycle ? this.options.lifecycle(id, operation, shutdown) : operation();
  }
  private async policies(): Promise<Record<string, Policy>> {
    const bytes = await boundedRead(join(this.options.root, "policies", "policies.json"), 2 * 1024 * 1024);
    if (bytes === null) return {};
    let value: Record<string, Policy> | null;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, Policy> | null; }
    catch { throw new HostedPluginError("invalid_storage", "Invalid JSON storage record; original bytes preserved"); }
    if (!value) throw new HostedPluginError("invalid_storage", "Null plugin policies; restore pin/disable choices before cleanup");
    for (const [id, p] of Object.entries(value)) {
      if (!this.installer.catalog.some(known => known.id === id)) continue; // Retained for the host that owns it.
      if (!p || !["notify", "automatic", "pinned"].includes(p.updatePolicy) || p.updatePolicy === "pinned" && !p.pinnedVersion || p.pinnedVersion && !/^\d+\.\d+\.\d+$/.test(p.pinnedVersion)) throw new HostedPluginError("invalid_storage", "Invalid plugin update policy");
    }
    // Legacy choices no longer constrain software-linked or manual updates.
    // Normalize before pair fingerprints too, so old pins cannot fence a prepared pair.
    return Object.fromEntries(Object.keys(value).map(id => [id, { updatePolicy: "notify" as const }]));
  }
  private async diagnostics(): Promise<Record<string, UpdateDiagnostic>> {
    return await readJson<Record<string, UpdateDiagnostic>>(join(this.options.root, "policies", "update-checks.json")) ?? {};
  }
  private async recordCheck(id: string, detail: Omit<UpdateDiagnostic, "hostVersion" | "checkedAt">): Promise<void> {
    const entry: UpdateDiagnostic = { ...detail, hostVersion: this.options.hostVersion, checkedAt: new Date().toISOString() };
    this.liveDiagnostics.set(id, entry);
    try {
      await withStorageLock(join(this.options.root, "policies"), async () => {
        const diagnostics = await this.diagnostics();
        diagnostics[id] = entry;
        await atomicJson(join(this.options.root, "policies", "update-checks.json"), diagnostics);
      });
    } finally {
      if (this.liveDiagnostics.get(id) === entry) this.liveDiagnostics.delete(id);
    }
  }
  private recordDevSync(id: string, version: string) {
    return this.recordCheck(id, { status: "up-to-date", version, message: "Developer source installed" });
  }
  private async activateWithDiagnostic<T extends { pending: boolean }>(
    id: string,
    detail: Omit<UpdateDiagnostic, "hostVersion" | "checkedAt">,
    run: () => Promise<T>,
  ): Promise<T> {
    this.pendingCommitDiagnostics.set(id, detail);
    try { return await run(); }
    finally { this.pendingCommitDiagnostics.delete(id); }
  }
  private async check(id: string, current?: string, exact?: string, signal?: AbortSignal): Promise<RegistryRelease> {
    try {
      const release = await this.installer.check(id, current, exact, signal);
      const newer = !current || compareVersions(release.version, current) > 0;
      if (newer) this.available.set(id, release); else this.available.delete(id);
      await this.recordCheck(id, { status: newer ? "available" : "up-to-date", version: release.version,
        message: newer ? "Compatible stable release available" : "No newer compatible stable release; installed code preserved" });
      return release;
    } catch (error) {
      this.available.delete(id);
      await this.recordCheck(id, { status: "failed", code: failure(error).code, message: failure(error).message });
      throw error;
    }
  }
  async setPolicy(id: string, policy: Policy): Promise<void> {
    this.supervisor(id);
    if (!["notify", "automatic", "pinned"].includes(policy.updatePolicy) || policy.updatePolicy === "pinned" && !policy.pinnedVersion || policy.pinnedVersion && !/^\d+\.\d+\.\d+$/.test(policy.pinnedVersion)) throw new HostedPluginError("invalid_input", "Invalid plugin update policy");
    await withStorageLock(join(this.options.root, "policies"), async () => {
      const policies = await this.policies(); policies[id] = { updatePolicy: "notify" }; // Compatibility endpoint; legacy strategies are retired.
      await atomicJson(join(this.options.root, "policies", "policies.json"), policies);
    });
  }
  /** Settles the host-update journal under its own lock before any plugin loads. Running is the
   * host's health outcome; no plugin result is ever written to it. Settled records are rewritten in
   * the schema-1 encoding so an older fallback host never reads them as in flight. */
  private settleHostPair(): Promise<{ intent: PairIntent | null; admitted: boolean }> {
    return withStorageLock(pairRoot(this.options.root), async () => {
      const intent = await readPair(this.options.root);
      if (!intent) return { intent, admitted: false };
      if (!inFlightPair(intent)) {
        if (intent.phase === "required-action") await writePair(this.options.root, intent);
        return { intent, admitted: false };
      }
      try {
        if (intent.version !== this.options.hostVersion || intent.hostDigest !== await candidateHost(intent.version, intent.packageRoot) ||
            this.options.packageRoot && intent.hostDigest !== await candidateHost(this.options.hostVersion, this.options.packageRoot) ||
            !Buffer.from(await readFile(this.options.workerEntry)).equals(await readFile(join(intent.packageRoot, "dist", "hosted-worker.js")))) throw new Error("Running host differs from selected pair");
      } catch (error) {
        // The selected host is not the one running (e.g. the launcher fell back). The attempt is
        // over: plugins keep running on this host and the next update starts fresh.
        await writePair(this.options.root, { ...intent, phase: "cancelled", message: `Selected host not running; current host and plugins retained. ${failure(error).message}; data retained` });
        return { intent, admitted: false };
      }
      await writePair(this.options.root, { ...intent, phase: "reconciled", message: "Selected host running; plugins load independently and report their own errors" });
      return { intent, admitted: true };
    });
  }
  /** Offline startup: catalog absence never downloads editor code; failures remain visible. */
  async start(): Promise<void> {
    await withStorageLock(join(this.options.root, "policies"), async () => {
      const policies = await this.policies();
      await atomicJson(join(this.options.root, "policies", "policies.json"), policies);
    });
    // Host health is decided before, and independently of, any plugin.
    const { admitted } = await this.settleHostPair();
    const { versions } = await this.installer.inventory();
    for (const plugin of this.installer.catalog) {
      const s = this.supervisor(plugin.id);
      try {
        const active = await s.broker.active();
        if (!active?.enabled) continue;
        const pkg = await this.localCandidate(this.installer, plugin.id, versions[plugin.id] ?? [], active.version);
        await this.lifecycle(plugin.id, () => s.replace(pkg)); this.packages.set(plugin.id, pkg);
        // Right after a host switch, keep versions a fallback host may still need.
        if (!admitted) await this.collectSettled(plugin.id);
      } catch (error) {
        const detail = failure(error);
        const recovery = ["runtime_owned", "storage_busy", "gc_recovery_required", "invalid_storage"].includes(detail.code)
          ? "Stop all owners, verify a backup and use the offline hosted-recovery tool."
          : "Update, reinstall or disable this plugin; the rest of the app is unaffected.";
        // A plugin that fails to start only becomes unusable: its error stays on its own card and
        // the next startup / plugin update retries it.
        this.errors.set(plugin.id, { ...detail, message: `Plugin unavailable: startup failed (${detail.code}): ${detail.message}; data retained. ${recovery}` });
        this.options.reportError?.(error, { stage: "hosted_startup", pluginId: plugin.id, code: detail.code });
      }
    }
    this.startBackgroundUpdateChecks();
  }
  private startBackgroundUpdateChecks(): void {
    if (!this.options.backgroundUpdateCheck || this.closing) return;
    this.stopBackgroundUpdateChecks();
    const cfg = typeof this.options.backgroundUpdateCheck === "object" ? this.options.backgroundUpdateCheck : {};
    const initialDelayMs = Math.max(0, cfg.initialDelayMs ?? DEFAULT_UPDATE_CHECK_DELAY_MS);
    const intervalMs = Math.max(60_000, cfg.intervalMs ?? DEFAULT_UPDATE_CHECK_INTERVAL_MS);
    const run = () => {
      if (this.closing) return;
      void this.checkAllUpdates({ force: false, intervalMs }).catch(() => {});
    };
    this.updateCheckDelayTimer = setTimeout(() => {
      this.updateCheckDelayTimer = null;
      run();
    }, initialDelayMs);
    this.updateCheckDelayTimer.unref?.();
    this.updateCheckIntervalTimer = setInterval(run, intervalMs);
    this.updateCheckIntervalTimer.unref?.();
  }
  private stopBackgroundUpdateChecks(): void {
    if (this.updateCheckDelayTimer) {
      clearTimeout(this.updateCheckDelayTimer);
      this.updateCheckDelayTimer = null;
    }
    if (this.updateCheckIntervalTimer) {
      clearInterval(this.updateCheckIntervalTimer);
      this.updateCheckIntervalTimer = null;
    }
  }
  /** Non-blocking update check for installed non-dev plugins. Never activates code or masks healthy state on network failure. */
  async checkAllUpdates(options?: { force?: boolean; signal?: AbortSignal; intervalMs?: number }): Promise<{ checked: number; available: number }> {
    if (this.closing) return { checked: 0, available: 0 };
    const intervalMs = Math.max(1_000, options?.intervalMs ?? DEFAULT_UPDATE_CHECK_INTERVAL_MS);
    if (!options?.force && this.lastBackgroundUpdateCheckAt > 0 && Date.now() - this.lastBackgroundUpdateCheckAt < intervalMs) {
      const available = [...this.available.keys()].length;
      return { checked: 0, available };
    }
    if (this.updateCheckInFlight) return this.updateCheckInFlight;
    const job = (async () => {
      let checked = 0;
      let available = 0;
      let changed = false;
      const inventory = await this.installer.inventory({ recover: false });
      for (const plugin of this.installer.catalog) {
        if (this.closing || options?.signal?.aborted) break;
        if (this.isDevPlugin(plugin.id)) continue;
        const versions = inventory.versions[plugin.id] ?? [];
        if (!versions.length) continue;
        const devVers = await this.installer.devVersions(plugin.id);
        const current = versions.map(v => v.version).filter(v => !devVers.has(v)).sort((a, b) => compareVersions(b, a))[0];
        if (!current) continue;
        checked += 1;
        try {
          const previousAvailable = this.available.get(plugin.id)?.version ?? null;
          const release = await this.installer.check(plugin.id, current, undefined, options?.signal);
          const newer = compareVersions(release.version, current) > 0;
          if (newer) {
            this.available.set(plugin.id, release);
            available += 1;
          } else {
            this.available.delete(plugin.id);
          }
          const nextAvailable = this.available.get(plugin.id)?.version ?? null;
          if (nextAvailable !== previousAvailable) changed = true;
          await this.recordCheck(plugin.id, {
            status: newer ? "available" : "up-to-date",
            version: release.version,
            message: newer ? "Compatible stable release available" : "No newer compatible stable release; installed code preserved",
          });
        } catch {
          // Offline or transient registry failures stay silent during background polling; existing installed code is untouched.
        }
      }
      this.lastBackgroundUpdateCheckAt = Date.now();
      if (changed) this.options.onBackgroundChange?.();
      return { checked, available };
    })().finally(() => {
      if (this.updateCheckInFlight === job) this.updateCheckInFlight = null;
    });
    this.updateCheckInFlight = job;
    return job;
  }
  pluginIdForTool(toolName: string): string | undefined {
    for (const entry of this.tools) {
      if (entry.descriptors.some(tool => tool.name === toolName)) return entry.pluginId;
    }
    return undefined;
  }
  /** Shared offline selection. Only a verified compatibility conflict opens fallback for an
   * enabled plugin. An unreadable/missing/modified active release needs explicit recovery. When
   * prefetching for a disabled plugin there is no startup selection to protect. */
  private async localCandidate(target: HostedPluginInstaller, id: string, installed: readonly InstalledHostedVersion[], activeVersion?: string): Promise<HostedPackage> {
    let incompatibility: unknown;
    if (activeVersion !== undefined) {
      try { return await target.load(id, activeVersion); }
      catch (error) {
        if (failure(error).code !== "incompatible_plugin") throw error;
        incompatibility = error;
      }
    }
    const versions = installed.map(v => v.version).filter(v => v !== activeVersion).sort((a, b) => compareVersions(b, a));
    for (const version of versions) {
      try { return await target.load(id, version); } catch { /* Skip an unusable alternate. */ }
    }
    throw incompatibility ?? new HostedPluginError("incompatible_plugin", "No usable installed release for the target host");
  }
  private trackRead<T>(run: () => Promise<T>): Promise<T> {
    const task = run();
    this.reads.add(task);
    void task.then(() => { this.reads.delete(task); }, () => { this.reads.delete(task); });
    return task;
  }
  private async drainReads(): Promise<void> {
    while (this.reads.size) await Promise.allSettled([...this.reads]);
  }
  inventory(): Promise<{ plugins: ManagedHostedPlugin[]; errors: string[] }> {
    return this.trackRead(async () => {
    const installed = await this.installer.inventory({ recover: false }), policies = await this.policies(), diagnostics = await this.diagnostics();
    const plugins = await Promise.all(this.installer.catalog.map(async plugin => {
      const s = this.supervisor(plugin.id), active = await s.broker.active(), pkg = this.packages.get(plugin.id);
      const versions = (installed.versions[plugin.id] ?? []).map(v => v.version).sort((a, b) => compareVersions(b, a));
      const declarative = pkg ? isDeclarativeFrontend(pkg.manifest.frontend) : false;
      const token = this.assetTokens.get(plugin.id);
      const assetBase = pkg && s.phase === "active" && token ? `/hosted-plugins/${encodeURIComponent(plugin.id)}/${token}/${pkg.digest}/` : undefined;
      const workspaceAssetPrefix = pkg && s.phase === "active" && token ? `/hosted-plugins/${encodeURIComponent(plugin.id)}/${token}/workspace` : undefined;
      const rawDiag = this.liveDiagnostics.get(plugin.id) ?? diagnostics[plugin.id];
      const diag = this.isDevPlugin(plugin.id) && rawDiag?.status === "failed" && ["metadata_not_found", "tarball_not_found", "no_compatible_version", "registry_unreachable"].includes(rawDiag.code ?? "") ? undefined : rawDiag;
      return {
        id: plugin.id, name: plugin.name, description: plugin.description, official: plugin.official !== false,
        ...(plugin.external ? { external: true } : {}),
        source: this.isDevPlugin(plugin.id) ? "dev" as const : plugin.external ? "external" as const : "official" as const,
        installed: !!versions.length, installedVersions: versions, version: versions[0] ?? null,
        activeVersion: active?.version ?? null, runningVersion: s.runningVersion, enabled: active?.enabled ?? false,
        phase: s.phase, generation: s.generation, pendingVersion: s.pendingVersion,
        updatePolicy: policies[plugin.id]?.updatePolicy ?? "notify", pinnedVersion: policies[plugin.id]?.pinnedVersion,
        updateDiagnostic: diag, availableVersion: this.available.get(plugin.id)?.version ?? (diag?.status === "available" ? diag.version ?? null : null),
        ...(this.errors.has(plugin.id) ? { error: this.errors.get(plugin.id)! } : {}),
        ...(pkg && s.phase === "active" && assetBase ? {
          digest: pkg.digest,
          frontendMode: declarative ? "declarative" as const : "iframe" as const,
          ...(!declarative && "document" in pkg.manifest.frontend ? { document: pkg.manifest.frontend.document.slice(2), controller: pkg.manifest.frontend.controller.slice(2) } : {}),
          assetBase,
          ...(workspaceAssetPrefix ? { workspaceAssetPrefix } : {}),
          ...(pkg.manifest.display?.icon ? { iconPath: pkg.manifest.display.icon.slice(2), ...(pkg.manifest.display.iconMode ? { iconMode: pkg.manifest.display.iconMode } : {}) } : {}),
          ...(pkg.manifest.display?.artwork ? { artworkPath: pkg.manifest.display.artwork.slice(2) } : {}),
          ...(pkg.manifest.downloads ? { downloads: pkg.manifest.downloads } : {}),
          ...(pkg.manifest.recovery ? { recovery: pkg.manifest.recovery } : {}),
        } : {}),
      };
    }));
    return { plugins, errors: [] };
    });
  }
  get tools(): Array<{ pluginId: string; generation: number; descriptors: HostedToolDescriptor[] }> {
    return [...this.supervisors].flatMap(([pluginId, s]) => s.phase === "active" && s.generation !== null ? [{ pluginId, generation: s.generation, descriptors: s.tools }] : []);
  }
  async manage(id: string, operation: "install" | "enable" | "disable" | "update" | "uninstall" | "check" | "retry" | "rollback" | "refresh", version?: string, signal?: AbortSignal): Promise<unknown> {
    return this.serialize(id, async () => {
      const s = this.supervisor(id), installed = (await this.installer.inventory()).versions[id] ?? [];
      const latest = installed.map(v => v.version).sort((a, b) => compareVersions(b, a))[0];
      const devVers = this.isDevPlugin(id) ? new Set<string>() : await this.installer.devVersions(id);
      const registryLatest = installed.map(v => v.version).filter(v => !devVers.has(v)).sort((a, b) => compareVersions(b, a))[0];
      const result = await (async () => { switch (operation) {
        case "check": {
          if (this.isDevPlugin(id)) return { version: latest ?? null, dev: true };
          const release = await this.check(id, registryLatest, undefined, signal); return { version: release.version };
        }
        case "install": {
          const dev = this.devSource(id);
          if (dev) { const pkg = await dev(signal); await this.recordDevSync(id, pkg.version); return { installed: true, version: pkg.version }; }
          const release = await this.check(id, registryLatest, version, signal);
          const pkg = await this.installer.install(id, release, signal); this.available.delete(id);
          await this.recordCheck(id, { status: "up-to-date", version: pkg.version, message: "Selected compatible release installed; enablement unchanged" });
          // Installation and activation are separate: downloaded code is not silently enabled.
          return { installed: true, version: pkg.version };
        }
        case "enable": {
          const selected = version ?? (!this.isDevPlugin(id) ? registryLatest ?? latest : latest);
          if (!selected) throw new HostedPluginError("not_installed", "Install the plugin first");
          const pkg = await this.installer.load(id, selected), result = await this.lifecycle(id, () => s.replace(pkg));
          if (!result.pending) this.packages.set(id, pkg);
          return result;
        }
        case "retry": {
          const pending = s.pendingVersion;
          const pendingDiag: Omit<UpdateDiagnostic, "hostVersion" | "checkedAt"> | undefined = pending ? { status: "up-to-date", version: pending, message: "Pending update applied" } : undefined;
          const result = pendingDiag
            ? await this.activateWithDiagnostic(id, pendingDiag, () => this.lifecycle(id, () => s.retryPending()))
            : await this.lifecycle(id, () => s.retryPending());
          if (pending && !result.pending) {
            this.packages.set(id, await this.installer.load(id, pending));
            await this.recordCheck(id, { status: "up-to-date", version: pending, message: "Pending update applied" });
          }
          return result;
        }
        case "rollback": {
          const sorted = installed.map(v => v.version).sort((a, b) => compareVersions(b, a));
          if (!sorted.length) throw new HostedPluginError("not_installed", "Install the plugin first");
          const active = await s.broker.active();
          const current = s.runningVersion ?? (active?.enabled ? active.version : null) ?? sorted[0] ?? null;
          let chosen = version;
          if (chosen) {
            if (!sorted.includes(chosen)) throw new HostedPluginError("not_installed", `Plugin version ${chosen} is not installed`);
          } else {
            const previous = await s.broker.previous().catch(() => null);
            if (previous?.version && previous.version !== current && sorted.includes(previous.version)) chosen = previous.version;
            else chosen = sorted.find(v => v !== current);
          }
          if (!chosen) throw new HostedPluginError("no_rollback_version", "No previous installed version is available to roll back to", { status: 409 });
          if (active?.enabled && active.version === chosen && s.runningVersion === chosen && !s.pendingVersion) return { unchanged: true, version: chosen };
          const pkg = await this.installer.load(id, chosen);
          const result = await this.lifecycle(id, () => s.replace(pkg));
          if (!result.pending) this.packages.set(id, pkg);
          return result;
        }
        case "refresh": {
          this.available.delete(id);
          this.errors.delete(id);
          const dev = this.devSource(id);
          if (dev) {
            await this.installer.clearDevCache(id);
            if (!latest) return { refreshed: true, installed: false, dev: true };
            const pkg = await dev(signal), active = await s.broker.active();
            if (!active?.enabled) { await this.recordDevSync(id, pkg.version); return { refreshed: true, installed: true, enabled: false, version: pkg.version }; }
            if (active.version === pkg.version && s.runningVersion === pkg.version && !s.pendingVersion) { await this.recordDevSync(id, pkg.version); return { refreshed: true, unchanged: true, version: pkg.version }; }
            const result = await this.activateWithDiagnostic(id, { status: "up-to-date", version: pkg.version, message: "Developer source installed" }, () => this.lifecycle(id, () => s.replace(pkg)));
            if (!result.pending) this.packages.set(id, pkg);
            await this.recordDevSync(id, pkg.version);
            return { refreshed: true, ...result };
          }
          if (s.pendingVersion) {
            const pending = s.pendingVersion;
            const result = await this.activateWithDiagnostic(id, { status: "up-to-date", version: pending, message: "Pending update applied" }, () => this.lifecycle(id, () => s.retryPending()));
            if (!result.pending) {
              this.packages.set(id, await this.installer.load(id, pending));
              await this.recordCheck(id, { status: "up-to-date", version: pending, message: "Pending update applied" });
            }
            return { refreshed: true, ...result };
          }
          return { refreshed: true, version: s.runningVersion ?? latest ?? null };
        }
        case "disable": await this.lifecycle(id, () => s.disable()); this.packages.delete(id); return { enabled: false };
        case "update": {
          if (!latest) throw new HostedPluginError("not_installed", "Only installed plugins can be updated");
          const dev = this.devSource(id);
          if (dev) {
            const pkg = await dev(signal), active = await s.broker.active();
            // Record a successful dev sync only after activation (or confirmed active/disabled no-op) so startup/policy failures are never masked as up-to-date.
            if (!active?.enabled) { await this.recordDevSync(id, pkg.version); return { installed: true, enabled: false, version: pkg.version }; }
            if (active.version === pkg.version && s.runningVersion === pkg.version && !s.pendingVersion) { await this.recordDevSync(id, pkg.version); return { unchanged: true, version: pkg.version }; }
            const result = await this.activateWithDiagnostic(id, { status: "up-to-date", version: pkg.version, message: "Developer source installed" }, () => this.lifecycle(id, () => s.replace(pkg)));
            if (!result.pending) this.packages.set(id, pkg);
            await this.recordDevSync(id, pkg.version);
            return result;
          }
          const release = await this.check(id, registryLatest, version, signal);
          const active = await s.broker.active();
          const alreadyInstalled = installed.some(v => v.version === release.version);
          if (alreadyInstalled && (!active?.enabled || (active.version === release.version && s.runningVersion === release.version)) && !s.pendingVersion) return { unchanged: true, version: release.version };
          const pkg = alreadyInstalled ? await this.installer.load(id, release.version) : await this.installer.install(id, release, signal);
          this.available.delete(id);
          if (!active?.enabled) {
            await this.recordCheck(id, { status: "up-to-date", version: pkg.version, message: "Selected compatible release installed; activation may wait for editors" });
            return { installed: true, enabled: false, version: pkg.version };
          }
          const result = await this.activateWithDiagnostic(id, { status: "up-to-date", version: pkg.version, message: "Selected compatible release installed; activation may wait for editors" }, () => this.lifecycle(id, () => s.replace(pkg)));
          if (!result.pending) this.packages.set(id, pkg);
          await this.recordCheck(id, { status: "up-to-date", version: pkg.version, message: "Selected compatible release installed; activation may wait for editors" });
          return result;
        }
        case "uninstall": {
          await this.lifecycle(id, () => s.disable()); this.packages.delete(id);
          await this.installer.removeVersions(id, installed.map(v => v.version)); this.available.delete(id);
          return { installed: false, dataPreserved: true };
        }
        default: throw new HostedPluginError("invalid_operation", "Unknown plugin management operation");
      } })().catch(async error => {
        const detail = failure(error);
        if (["install", "update"].includes(operation)) {
          this.available.delete(id);
          await this.recordCheck(id, { status: "failed", code: detail.code, message: detail.message });
        }
        if (REPORTABLE_MANAGE_ERROR_CODES.has(detail.code)) {
          this.options.reportError?.(error, { stage: "hosted_manage", pluginId: id, code: detail.code });
        }
        throw error;
      });
      if (["install", "enable", "retry", "update", "rollback", "refresh"].includes(operation)) await this.collectSettled(id);
      return result;
    });
  }
  /** Explicit offline maintenance uses the same manager fence as lifecycle operations. */
  collect(id: string): Promise<string[]> { return this.serialize(id, () => this.collectSettled(id)); }
  private async collectSettled(id: string): Promise<string[]> {
    const s = this.supervisor(id);
    return s.broker.collect(async references => this.installer.collect(id, async () => {
      const policy = (await this.policies())[id];
      return [...references.map(v => v.version), ...(s.pendingVersion ? [s.pendingVersion] : []),
        ...(this.packages.has(id) ? [this.packages.get(id)!.version] : []),
        ...(policy?.pinnedVersion ? [policy.pinnedVersion] : []), ...(this.assetLeases.get(id)?.keys() ?? [])];
    }));
  }
  /** Scope is filled from retained authenticated host sessions; caller generation is mandatory. */
  invoke(id: string, generation: number, request: Omit<HostedInvocation, "generation">, timeoutOverrideMs?: number): Promise<unknown> {
    const s = this.supervisor(id);
    if (generation !== s.generation) return Promise.reject(new HostedPluginError("stale_generation", "Reconnect the plugin view before editing", { status: 409 }));
    const timeoutMs = typeof timeoutOverrideMs === "number" && Number.isFinite(timeoutOverrideMs)
      ? Math.min(Math.max(Math.round(timeoutOverrideMs), 1_000), 7_200_000)
      : this.options.invokeTimeoutMs?.(id);
    return s.invoke(request, timeoutMs).catch(error => {
      const detail = failure(error);
      if (REPORTABLE_INVOKE_ERROR_CODES.has(detail.code)) {
        this.options.reportError?.(error, { stage: "hosted_invoke", pluginId: id, code: detail.code });
      }
      throw error;
    });
  }
  /** Flush-only host endpoint for a registered switch barrier, NEVER normal browser admission. */
  flush(id: string, generation: number, request: Omit<HostedInvocation, "generation" | "kind">): Promise<unknown> {
    const s = this.supervisor(id);
    if (generation !== s.generation) return Promise.reject(new HostedPluginError("stale_generation", "Flush generation changed", { status: 409 }));
    return s.flushAction(request);
  }
  async asset(id: string, digest: string, path: string) {
    const pkg = this.packages.get(id);
    if (!pkg) return null;
    let leases = this.assetLeases.get(id);
    if (!leases) { leases = new Map(); this.assetLeases.set(id, leases); }
    leases.set(pkg.version, (leases.get(pkg.version) ?? 0) + 1);
    try { return await hostedAsset(pkg, path, digest); }
    finally {
      const count = leases.get(pkg.version)! - 1;
      if (count) leases.set(pkg.version, count); else leases.delete(pkg.version);
    }
  }
  /** Capability-qualified URL is required because subresource requests cannot attach a bearer header.
   * No user/session data is served here. Capability rotates on every committed generation.
   */
  async assetRequest(path: string) {
    const match = /^\/hosted-plugins\/([^/]+)\/([A-Za-z0-9_-]{32})\/([a-f0-9]{64})\/(.+)$/.exec(path);
    if (!match) return null;
    let id: string; try { id = decodeURIComponent(match[1]!); } catch { return null; }
    const token = this.assetTokens.get(id), candidate = Buffer.from(match[2]!);
    if (!token || candidate.length !== Buffer.byteLength(token) || !timingSafeEqual(candidate, Buffer.from(token))) return null;
    const asset = await this.asset(id, match[3]!, match[4]!);
    return asset ? { ...asset, pluginId: id } : null;
  }
  /** Verifies that `pluginId` is currently active and `candidateToken` matches its active generation capability token. */
  verifyAssetToken(pluginId: string, candidateToken: string): HostedStateBroker | null {
    const token = this.assetTokens.get(pluginId);
    const supervisor = this.supervisors.get(pluginId);
    if (!token || !supervisor || supervisor.phase !== "active" || !this.packages.has(pluginId)) return null;
    const candidate = Buffer.from(candidateToken);
    if (candidate.length !== Buffer.byteLength(token) || !timingSafeEqual(candidate, Buffer.from(token))) return null;
    return supervisor.broker;
  }
  /** Manifest of the package whose assets are currently served (for reviewed browser permissions). */
  servedManifest(id: string): unknown { return this.packages.get(id)?.manifest ?? null; }
  /** Host-upgrade/startup reconciliation: only installed items; preserve disabled choices.
   * Registry failure never discards compatible local code. Incompatibility remains a visible error.
   */
  async reconcileHostUpgrade(): Promise<boolean> {
    // A pending pair owns selection. Do not overwrite its actual startup failure
    // (e.g. runtime_owned) with the generic management fence or touch the registry.
    if (activePair(await readPair(this.options.root))) return false;
    const inventory = await this.installer.inventory(), policies = await this.policies();
    let succeeded = true;
    for (const plugin of this.installer.catalog) {
      const versions = inventory.versions[plugin.id]; if (!versions?.length) continue;
      try {
        const active = await this.supervisor(plugin.id).broker.active();
        const current = active?.enabled ? active.version : versions.map(v => v.version).sort((a, b) => compareVersions(b, a))[0]!;
        try { await this.installer.load(plugin.id, current); continue; }
        catch (error) { if (failure(error).code !== "incompatible_plugin") throw error; }
        // Only a real protocol/range conflict requires host-linked coordination.
        // Compatible plugin updates remain an independent explicit operation.
        const result = await this.manage(plugin.id, "update");
        if (result && typeof result === "object" && "pending" in result && result.pending) succeeded = false;
      }
      catch (error) {
        succeeded = false;
        const detail = failure(error);
        this.errors.set(plugin.id, detail);
        await this.recordCheck(plugin.id, { status: "failed", code: detail.code, message: detail.message });
      }
    }
    return succeeded;
  }
  async pairSnapshot(): Promise<unknown> {
    return { policies: await this.policies(), active: await Promise.all(this.installer.catalog.map(async p => [p.id, await this.supervisor(p.id).broker.active()])) };
  }
  /** Best effort, before a host update: download a compatible release when it could fill a
   * compatibility gap. Nothing is activated; failures stay on the plugin's diagnostics. */
  async prefetchForHost(hostVersion: string, signal?: AbortSignal): Promise<void> {
    const target = new HostedPluginInstaller({ root: this.installer.root, hostVersion, catalog: this.installer.catalog, fetch: this.options.fetch });
    const inventory = await this.installer.inventory();
    for (const plugin of this.installer.catalog) {
      signal?.throwIfAborted();
      if (this.isDevPlugin(plugin.id)) continue;
      const installed = inventory.versions[plugin.id] ?? [];
      try {
        const active = await this.supervisor(plugin.id).broker.active();
        if (!active?.enabled && !installed.length) continue;
        try {
          await this.localCandidate(target, plugin.id, installed, active?.enabled ? active.version : undefined);
          continue;
        } catch (error) {
          if (failure(error).code !== "incompatible_plugin") throw error;
        }
      } catch (error) {
        signal?.throwIfAborted();
        const cause = failure(error);
        await this.recordCheck(plugin.id, { status: "failed", code: cause.code, message: `Plugin prefetch skipped: ${cause.message}. Downloading another release would not resolve this startup error.` }).catch(() => {});
        continue;
      }
      try {
        const devVers = await this.installer.devVersions(plugin.id);
        const latest = installed.map(v => v.version).filter(v => !devVers.has(v)).sort((a, b) => compareVersions(b, a))[0];
        const release = await target.check(plugin.id, latest, undefined, signal);
        const pkg = await target.install(plugin.id, release, signal);
        await this.recordCheck(plugin.id, { status: "up-to-date", version: pkg.version, message: "Release compatible with the next software version downloaded; activation unchanged" });
      } catch (error) {
        signal?.throwIfAborted();
        const cause = failure(error);
        await this.recordCheck(plugin.id, { status: "failed", code: cause.code, message: `${cause.message}; no compatible release was prefetched for the software update` }).catch(() => {});
      }
    }
  }
  /** Advisory local selection check for enabled plugins. No registry, download or activation. */
  async hostUpdateWarnings(hostVersion: string): Promise<Array<{ pluginId: string; message: string }>> {
    const target = new HostedPluginInstaller({ root: this.installer.root, hostVersion, catalog: this.installer.catalog });
    const inventory = await this.installer.inventory({ recover: false }), warnings: Array<{ pluginId: string; message: string }> = [];
    for (const plugin of this.installer.catalog) {
      try {
        const active = await this.supervisor(plugin.id).broker.active();
        if (!active?.enabled) continue;
        await this.localCandidate(target, plugin.id, inventory.versions[plugin.id] ?? [], active.version);
      } catch (error) {
        const cause = failure(error);
        const recovery = cause.code === "incompatible_plugin" ? "Install a compatible release." : "Resolve the local plugin error before it can start.";
        warnings.push({ pluginId: plugin.id, message: `Plugin unavailable after the update to ${hostVersion}: ${cause.message}. ${recovery}` });
      }
    }
    return warnings;
  }
  async shutdown(): Promise<void> {
    this.closing = true;
    this.stopBackgroundUpdateChecks();
    await Promise.allSettled(this.operations.values());
    await this.drainReads();
    // One plugin at a time, each through the reversible suspension. If a later plugin refuses (unsaved work,
    // a view that doesn't flush), the plugins already stopped get their worker and views back, so the host keeps
    // running as before and the next stop can freeze them again. Stopping them for good left their view
    // barrier active, and every later stop failed with "A view barrier is already active".
    const restores: Array<() => Promise<void>> = [];
    try {
      for (const [id, s] of this.supervisors) restores.push(await this.lifecycle(id, () => s.suspendForRestart(), true));
      this.scheduler.stopAll();
      this.packages.clear(); this.assetTokens.clear();
      await this.drainReads();
    } catch (error) {
      await Promise.allSettled(restores.reverse().map(restore => restore()));
      this.closing = false; throw error;
    }
  }
  /** A restart lease owns only live workers, never active pointers or asset identities.
   * Partial failure unwinds already suspended plugins so base hosting remains usable.
   */
  async suspendForRestart(
    force = false,
    options?: { mode?: RestartDrainMode; workerDrainMs?: number },
  ): Promise<() => Promise<void>> {
    const mode: RestartDrainMode = options?.mode ?? "strict";
    const workerDrainMs = options?.workerDrainMs ?? (mode === "app_update" ? 5_000 : 30_000);
    this.closing = true;
    await Promise.allSettled(this.operations.values());
    await this.drainReads();
    const resumes: Array<() => Promise<void>> = [];
    const resume = async () => {
      const results = await Promise.allSettled(resumes.map(restore => restore()));
      this.closing = false;
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    };
    try {
      for (const supervisor of this.supervisors.values()) {
        resumes.push(await supervisor.suspendForRestart(workerDrainMs, force, { mode }));
      }
      return resume;
    } catch (error) { await resume(); throw error; }
  }
}
