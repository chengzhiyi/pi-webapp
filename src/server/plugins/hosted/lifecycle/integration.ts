import { randomUUID } from "node:crypto";
import { access, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { HOSTED_DECLARATIVE_RENDER_ACTION, isDeclarativeFrontend, type HostedPluginManifest, type HostedScope, type HostedToolDescriptor } from "@chengzhiyi/pi-web-protocol";
import type { ExternalPluginInspection, HostedActionInput, HostedManageInput, HostedPluginCard, HostedPluginCatalog, HostedViewInput } from "#contracts/hosted-plugins.ts";
import { SELECTION_REF_CAPABILITY } from "#contracts/selection-reference.ts";
import {
  HOSTED_REVISION_CAPABILITY,
  HOSTED_REVISION_RESTORE_ACTION,
  normalizeRevisionEntityId,
  REVISION_LIMITS,
  type HostedRevisionChangedEvent,
  type HostedRevisionListResponse,
  type HostedRevisionRestoreApiInput,
  type HostedRevisionRestoreApiResponse,
  type HostedRevisionRestoreResult,
  type RevisionRevertNotice,
  type RevisionScope,
} from "#contracts/revisions.ts";
import { SESSION_EVENTS_CAPABILITY, UI_OVERLAY_CAPABILITY, VOICE_BROKER_CAPABILITY } from "#contracts/voice-companion.ts";
import { HostedRevertLedger, HostedRevisionStore } from "../capabilities/revisions.ts";
import { MemorySecretStore } from "../capabilities/secrets.ts";
import { HostedTasteStore } from "../capabilities/taste-store.ts";
import { HostedAgentAdapter, type HostedAgentPolicy } from "../runtime/agent-adapter.ts";
import { HostedPluginManager, type HostedManagerOptions, type RestartDrainMode } from "./manager.ts";
export type { RestartDrainMode };
import { HostedViewCoordinator, type AuthenticatedViewScope } from "../views/views.ts";
import type { HostedBridgeHandlers } from "../views/routes.ts";
import { HostedStateBroker } from "../state/state-broker.ts";
import { frameAllowFor, invokeTimeoutFor, policyFor, workspaceRulesFor, type HostedPluginPolicy } from "../catalog/plugin-policies.ts";
import { HOSTED_SVG_ASSET_CSP, hostedFrameCsp, manifestRequestsFrames, manifestRequestsVoiceBroker, manifestRequestsWasm } from "../views/frame-csp.ts";
import { decodeWorkspaceAssetSegments, parseWorkspaceAssetRoute, parseWorkspacePosterPath } from "../views/workspace-asset.ts";
import { toToolResult } from "../runtime/tool-result.ts";
import type { ExecuteApprovals } from "../capabilities/execute-approvals.ts";
import { parseDeclarations } from "../capabilities/declarations.ts";
import { DeviceFlows, secretAuthFor } from "../capabilities/oauth.ts";
import { HostedPluginError } from "../runtime/errors.ts";
import { atomicJson, privateDirectory, readJson } from "../state/storage.ts";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS } from "../catalog/official-catalog.ts";
import { configuredPluginRegistry, ExternalPluginRegistry, isOfficialScopedPackage, splitCatalogEntry } from "../catalog/external-registry.ts";
import { CommunityPluginDiscovery, type DiscoverQueryInput } from "../catalog/community-discovery.ts";
import type { CatalogEntry } from "../catalog/catalog-schema.ts";
import { HostedDevWatcher, type HostedDevSources } from "./dev-plugins.ts";

function declaredSecrets(manifest: unknown): string[] { try { return [...parseDeclarations(manifest).secrets]; } catch { return []; } }
export interface HostedIntegrationOptions extends Omit<HostedManagerOptions, "hooks" | "lifecycle"> {
  /** Single local bearer-authenticated principal, never supplied in a browser body. */
  ownerId: string;
  resolveSession(sessionId: string): HostedScope | null;
  policy?(pluginId: string, scope: HostedScope): Omit<HostedAgentPolicy, "enabled"> & { enabled?: boolean };
  changed?(): void;
  /** Reviewed per-plugin trust data, keyed by catalog id. Defaults to the built-in official policies. */
  policies?: ReadonlyMap<string, HostedPluginPolicy>;
  /** Pending human approvals, surfaced in the catalog and answered through `handlers.decide`. */
  approvals?: ExecuteApprovals;
  /** Developer opt-in: sources are polled and applied through the normal `update` switch. Absent in production. */
  dev?: HostedDevSources;
  /** Developer status file (read by `pnpm dev` in plugin workspaces). */
  devStatusPath?: string;
  devPollMs?: number;
  /** Shared revision store (defaults to `<root>/data/<sha256(pluginId)>/revisions/`). */
  revisions?: HostedRevisionStore;
  /** Shared revert ledger tracking user canvas reverts for Agent notifications. */
  revertLedger?: HostedRevertLedger;
  /** Shared workspace-isolated creative taste store interoperable with CoLayer. */
  tasteStore?: HostedTasteStore;
  /** Listener notified on host-initiated revision restore or plugin-recorded revision changes. */
  onRevisionChanged?(event: HostedRevisionChangedEvent): void;
}
/** One process-wide management queue and Agent barrier for ALL hosted plugins. */
export class HostedPluginIntegration {
  readonly manager: HostedPluginManager;
  readonly adapter: HostedAgentAdapter;
  readonly handlers: HostedBridgeHandlers;
  readonly revisions: HostedRevisionStore;
  readonly revertLedger: HostedRevertLedger;
  readonly tasteStore: HostedTasteStore;
  private readonly views = new Map<string, HostedViewCoordinator>();
  private readonly documents = new Map<string, { mode: "iframe" | "declarative"; document?: string; controller?: string; secrets: string[] }>();
  private readonly externalRegistry: ExternalPluginRegistry;
  private readonly discovery: CommunityPluginDiscovery;
  private queue: Promise<unknown> = Promise.resolve();
  private switches: Promise<unknown> = Promise.resolve();
  private readonly recovery = new Map<string, unknown>();
  private readonly deviceFlows = new DeviceFlows();
  private restartPreparation?: Promise<() => Promise<void>>;
  private restartResume?: () => Promise<void>;
  private closing = false;
  private started = false;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private readonly options: HostedIntegrationOptions;
  private readonly trusted: Map<string, HostedPluginPolicy>;
  private readonly devWatcher?: HostedDevWatcher;
  private commitNotifyCount = 0;
  constructor(options: HostedIntegrationOptions) {
    this.options = options;
    this.trusted = new Map(options.policies ?? DEFAULT_POLICIES);
    this.tasteStore = options.tasteStore ?? new HostedTasteStore();
    this.revisions = options.revisions ?? options.capabilities?.revisions ?? new HostedRevisionStore(join(options.root, "data"), {
      onRecorded: ({ pluginId, scope, meta, deduplicated }) => {
        if (deduplicated || meta.actor === "revert") return;
        void this.tasteStore.observeRevision({ workspaceId: scope.workspaceId, cwd: scope.cwd, pluginId, meta }).catch(() => {});
        options.onRevisionChanged?.({
          sessionId: scope.sessionId,
          pluginId,
          entityId: meta.entityId,
          revId: meta.revId,
          seq: meta.seq,
          actor: meta.actor,
          summary: meta.summary,
          forceReload: meta.actor === "agent",
        });
      },
    });
    this.revertLedger = options.revertLedger ?? new HostedRevertLedger();
    this.externalRegistry = new ExternalPluginRegistry(options.root);
    this.discovery = new CommunityPluginDiscovery({
      root: options.root,
      officialCatalog: options.catalog ?? OFFICIAL_PLUGINS,
      fetch: options.fetch,
    });
    if (options.dev?.enabled) {
      this.devWatcher = new HostedDevWatcher({ sources: options.dev, statusPath: options.devStatusPath, pollMs: options.devPollMs, changed: () => options.changed?.(), onError: options.reportError,
        // The same serialized path as the "Update" button; editors reopen because a developer's own save must not wait on a click.
        switcher: { update: async pluginId => {
          // Never "update" what the user has not installed: the manager would record that as a failed update check on the card.
          const catalog = await this.inventory();
          return catalog.plugins.find(p => p.pluginId === pluginId)?.installed ? this.manage({ pluginId, operation: "update", reopenEditors: true }) : catalog;
        }, retry: pluginId => this.manage({ pluginId, operation: "retry", reopenEditors: true }) } });
    }
    this.adapter = new HostedAgentAdapter({
      policy: (id, scope) => {
        // Bindings are created by trusted SDK/TUI factories, including during construction
        // before a candidate is retained. Actual execution always revalidates retained scope.
        const policy = options.policy?.(id, scope);
        return { ...policy, exposure: policy?.exposure ?? "deferred", enabled: !this.recovery.has(id) && this.manager.tools.some(t => t.pluginId === id) && policy?.enabled !== false };
      },
      namespace: id => {
        const entry = this.manager?.installer.catalog.find(plugin => plugin.id === id);
        if (!entry) return { name: id };
        const description = entry.description.en?.trim() || entry.description.zh?.trim();
        return description ? { name: entry.name, description } : { name: entry.name };
      },
      hasOpenView: (id, scope) => this.views.get(id)?.hasOpenSessionView(scope.sessionId) ?? false,
      fileExtensions: id => {
        const served = this.manager?.servedManifest(id) as { contribution?: { fileHandlers?: ReadonlyArray<{ extensions: readonly string[]; mode: "default" | "option" }> } } | null;
        const handlers = this.trusted.get(id)?.contribution.fileHandlers ?? served?.contribution?.fileHandlers;
        if (!handlers?.length) return undefined;
        const defaultExtensions: string[] = [];
        const allExtensions: string[] = [];
        for (const handler of handlers) {
          for (const ext of handler.extensions) {
            const normalized = ext.toLowerCase();
            if (!allExtensions.includes(normalized)) allExtensions.push(normalized);
            if (handler.mode === "default" && !defaultExtensions.includes(normalized)) defaultExtensions.push(normalized);
          }
        }
        return allExtensions.length ? { defaultExtensions, allExtensions } : undefined;
      },
      consumeRevertNoticesForPrompt: sessionId => this.revertLedger.consumeForPrompt(sessionId),
      peekRevertNoticesForEntity: (sessionId, pluginId, entityId) => this.revertLedger.peekForEntity(sessionId, pluginId, entityId),
      consumeRevertNoticesForEntity: (sessionId, pluginId, entityId) => this.revertLedger.consumeForEntity(sessionId, pluginId, entityId),
      panelAliasPrefix: pluginId => this.trusted.get(pluginId)?.contribution.panelAlias.prefix,
      readTastePromptSection: async (scope, activePluginIds) => {
        const plugin = activePluginIds.length === 1 ? activePluginIds[0] : "*";
        const ctx = await this.tasteStore.getContext({ cwd: scope.cwd, plugin });
        return ctx.promptBlock;
      },
      invoke: async (id, request, signal) => {
        signal?.throwIfAborted();
        this.scope(request.scope.sessionId, request.scope);
        const live = this.manager.tools.find(t => t.pluginId === id);
        if (!live) throw new HostedPluginError("plugin_unavailable", "Hosted tool unavailable");
        const value = await this.manager.invoke(id, live.generation, request);
        return toToolResult(value) as never;
      },
    });
    this.manager = new HostedPluginManager({ ...options,
      capabilities: options.capabilities
        ? { ...options.capabilities, revisions: options.capabilities.revisions ?? this.revisions }
        : { secrets: new MemorySecretStore(), revisions: this.revisions },
      workspaceRules: id => workspaceRulesFor(this.trusted, id),
      invokeTimeoutMs: id => invokeTimeoutFor(this.trusted, id),
      onBackgroundChange: () => options.changed?.(),
      // Terminal intent belongs to the operation, not the mutable closing flag:
      // an enable still preparing when shutdown starts must not retain its freeze.
      lifecycle: (id, operation, shutdown) => this.lifecycle(id, operation, shutdown),
      hooks: id => ({
      canSwitch: () => this.coordinator(id).canSwitch(),
      validateCandidate: (descriptors: readonly HostedToolDescriptor[]) => {
        const policy = policyFor(this.trusted, id);
        if (!policy.selfDescribedTools) {
          const reviewedCount = Object.keys(policy.tools).length;
          if (descriptors.length > reviewedCount || (reviewedCount > 0 && descriptors.length === 0)) {
            throw new HostedPluginError("unreviewed_tool", "Official tool set changed; review required");
          }
        }
        this.verifyTools(id, descriptors);
        this.adapter.validateChange(id, descriptors);
      },
      freeze: async () => {
        if (!this.adapter.isFrozen) throw new Error("Missing outer Agent settlement barrier");
        await this.coordinator(id).freeze();
      },
      freezeForAppUpdate: async () => {
        if (!this.adapter.isFrozen) throw new Error("Missing outer Agent settlement barrier");
        const summary = await this.coordinator(id).freezeForAppUpdate();
        if (summary.timedOut.length > 0 || summary.recovered.length > 0) {
          console.warn(
            `[hosted] app_update drain moved unconfirmed views for ${id} to recovery (prunedClean=${summary.prunedClean}, recovered=${summary.recovered.join(",") || "none"}, timedOut=${summary.timedOut.join(",") || "none"})`,
          );
        }
      },
      committed: async active => {
        try {
          const descriptors = active.enabled ? this.manager.tools.find(t => t.pluginId === id)?.descriptors : [];
          if (!descriptors) throw new Error("Committed runtime descriptors missing");
          this.verifyTools(id, descriptors);
          if (active.enabled) {
            const manifest = (this.manager.servedManifest(id) as HostedPluginManifest | null)
              ?? (await this.manager.installer.load(id, active.version)).manifest;
            const declarative = isDeclarativeFrontend(manifest.frontend);
            this.documents.set(id, {
              mode: declarative ? "declarative" : "iframe",
              ...(!declarative && "document" in manifest.frontend ? { document: manifest.frontend.document.replace(/^\.\//, ""), controller: manifest.frontend.controller.replace(/^\.\//, "") } : {}),
              secrets: declaredSecrets(manifest),
            });
          } else this.documents.delete(id);
          this.adapter.change(id, descriptors);
          await this.coordinator(id).committed(active);
          this.commitNotifyCount += 1;
          options.changed?.();
          this.recovery.delete(id);
        } catch (error) {
          this.recovery.set(id, error);
          // The pointer already committed. Publish its generation only if all genuine
          // view acknowledgements exist; never roll back newly accepted state.
          await this.coordinator(id).committed(active).catch(() => {});
          throw error;
        }
      },
      resume: () => this.coordinator(id).resume(),
    }) });
    this.handlers = {
      inventory: () => this.inventory(),
      discover: input => this.discover(input),
      inspectExternal: input => this.inspectExternal(input),
      manage: input => this.manage(input),
      secret: async (pluginId, name, value) => {
        const store = this.options.capabilities?.secrets, declared = this.documents.get(pluginId)?.secrets;
        if (!store) throw new HostedPluginError("hosted_unavailable", "Secrets are not available", { status: 503 });
        if (!declared?.includes(name)) throw new HostedPluginError("secret_undeclared", "The enabled plugin does not declare this secret", { status: 404 });
        if (value === null) await store.delete(pluginId, name); else await store.set(pluginId, name, value);
        this.options.changed?.();
        return this.inventory();
      },
      secretAuth: async input => {
        const store = this.options.capabilities?.secrets;
        if (!store) throw new HostedPluginError("hosted_unavailable", "Secrets are not available", { status: 503 });
        if (input.phase === "cancel") { this.deviceFlows.cancel(input.deviceId); return { status: "cancelled" }; }
        if (input.phase === "start") {
          const auth = this.documents.get(input.pluginId)?.secrets.includes(input.name) ? secretAuthFor(this.trusted.get(input.pluginId), input.name) : undefined;
          if (!auth) throw new HostedPluginError("secret_undeclared", "The enabled plugin does not declare browser sign-in for this secret", { status: 404 });
          return this.deviceFlows.start(input.pluginId, input.name, auth);
        }
        const result = await this.deviceFlows.poll(input.deviceId);
        if (result.status !== "granted") return { status: result.status };
        await store.set(result.pluginId, result.name, result.token);
        this.options.changed?.();
        return { status: "granted", catalog: await this.inventory() };
      },
      decide: (id, allow) => { if (!this.options.approvals) throw new HostedPluginError("hosted_unavailable", "Approvals are not available", { status: 503 }); this.options.approvals.decide(id, allow); return this.inventory(); },
      activateTools: async ({ sessionId, pluginId }) => {
        const scope = this.scope(sessionId);
        const live = this.manager.tools.some(tool => tool.pluginId === pluginId);
        if (!live || this.recovery.has(pluginId)) {
          throw new HostedPluginError("plugin_unavailable", `Plugin ${pluginId} is not active`, { status: 409 });
        }
        const activated = this.adapter.activatePluginTools(scope.sessionId, pluginId);
        return { ok: true as const, activated };
      },
      action: (input, options) => this.action(input, options?.checkpointOnly),
      revisionsList: input => this.listRevisions(input),
      revisionsRestore: input => this.restoreRevision(input),
      tastesQuery: async input => {
        const scope = this.scope(input.sessionId);
        if (input.view === "context") {
          return this.tasteStore.getContext({ cwd: scope.cwd, plugin: input.plugin, limit: input.limit });
        }
        if (input.view === "history") {
          const tasteScope = input.scope === "global" ? "global" : "workspace";
          const items = await this.tasteStore.listVersions({ scope: tasteScope, cwd: scope.cwd });
          return { scope: tasteScope, cwd: scope.cwd, items };
        }
        return this.tasteStore.list({
          cwd: scope.cwd,
          plugin: input.plugin,
          scope: input.scope ?? "all",
          includeCandidates: input.includeCandidates,
          includeDismissed: input.includeDismissed,
        });
      },
      tastesMutate: async input => {
        const scope = this.scope(input.sessionId);
        const tasteScope = input.scope === "global" ? "global" : "workspace";
        switch (input.operation) {
          case "upsert":
            return this.tasteStore.upsert({
              cwd: scope.cwd,
              scope: tasteScope,
              plugin: input.plugin,
              rule: input.rule ?? "",
              trigger: input.trigger,
              confidence: input.confidence,
              actor: input.actor,
              syncSkill: input.syncSkill,
            });
          case "dismiss":
            return this.tasteStore.dismiss({ cwd: scope.cwd, scope: tasteScope, id: input.id ?? "", actor: input.actor });
          case "promote":
            return this.tasteStore.promoteToGlobal({ cwd: scope.cwd, id: input.id ?? "", syncSkill: input.syncSkill });
          case "sync-skill":
            return this.tasteStore.syncSkill({ cwd: scope.cwd, scope: tasteScope });
          case "undo":
            return this.tasteStore.restoreVersion({ scope: tasteScope, cwd: scope.cwd });
          case "restore":
            return this.tasteStore.restoreVersion({ scope: tasteScope, cwd: scope.cwd, targetSeq: input.targetSeq });
        }
      },
      views: async body => {
        if (body.operation === "list-pending") {
          if (typeof body.pluginId !== "string") throw new HostedPluginError("invalid_input", "Invalid plugin identity", { status: 400 });
          return { views: this.coordinator(body.pluginId).pendingViews(this.options.ownerId) };
        }
        const input = body as unknown as HostedViewInput;
        const scope = this.scope(input.sessionId);
        // Existing status/flush capabilities must survive supervisor draining;
        // the coordinator fences CHANGE against its committed generation itself.
        if (input.operation === "register") this.generation(input.pluginId, input.generation);
        const coordinator = this.coordinator(input.pluginId);
        const reply = await coordinator.handle(input, this.viewScope(scope));
        if (input.operation === "register" && input.kind !== "controller") {
          this.adapter.activatePluginTools(scope.sessionId, input.pluginId);
        }
        if (["discard", "close", "recover", "cancel-initialization"].includes(input.operation)) {
          const unblocked = !coordinator.hasActiveViews() && (this.devWatcher?.invalidateIfBlocked(input.pluginId) ?? false);
          if (unblocked || input.operation === "discard" || input.operation === "recover") this.options.changed?.();
        }
        return reply;
      },
      hasActiveViews: () => [...this.views.values()].some(view => view.hasActiveViews()),
      hasActiveJobs: () => this.options.capabilities?.jobs?.hasActiveJobs() ?? false,
      servicePorts: () => this.options.capabilities?.jobs?.allowlistedServicePorts?.() ?? [],
      pluginServicePorts: pluginId => this.options.capabilities?.jobs?.servicePortsForPlugin?.(pluginId) ?? [],
      asset: async path => {
        const asset = await this.manager.assetRequest(path);
        if (!asset) return null;
        if (asset.mime === "image/svg+xml") return { bytes: asset.bytes, mime: asset.mime, csp: HOSTED_SVG_ASSET_CSP };
        const policy = this.trusted.get(asset.pluginId);
        const servedManifest = this.manager.servedManifest(asset.pluginId);
        // Both the reviewed host policy and the served package must ask for WebAssembly.
        const wasm = policy?.browser?.wasm === true && manifestRequestsWasm(servedManifest);
        const media = Boolean(policy?.browser?.media);
        const voiceRealtime = manifestRequestsVoiceBroker(servedManifest);
        // Frames: the reviewed policy names the service, the package asks for it, and the host is running it now.
        const services = (policy?.browser?.frames ?? []).filter(s => manifestRequestsFrames(servedManifest, s));
        const frames = services.length ? this.options.capabilities?.jobs?.frameOrigins(asset.pluginId, services) ?? [] : [];
        const servicePorts = frames.length ? this.options.capabilities?.jobs?.servicePortsForPlugin?.(asset.pluginId) ?? [] : [];
        return {
          bytes: asset.bytes,
          mime: asset.mime,
          csp: hostedFrameCsp({ wasm, media, frames, voiceRealtime }),
          ...(servicePorts.length ? { servicePorts } : {}),
        };
      },
      workspaceAsset: async rawPath => {
        const parsed = parseWorkspaceAssetRoute(rawPath);
        if (!parsed) return null;
        const broker = this.manager.verifyAssetToken(parsed.pluginId, parsed.assetToken);
        if (!broker) return null;
        const policy = this.trusted.get(parsed.pluginId);
        if (!policy?.workspace?.files?.length || this.recovery.has(parsed.pluginId)) return null;
        let scope: HostedScope;
        try { scope = this.scope(parsed.sessionId); }
        catch { return null; }
        const assets = this.options.capabilities?.assets;
        const poster = parseWorkspacePosterPath(parsed.rawRelativeSegments);
        if (poster) {
          return assets ? assets.openPoster(scope.cwd, poster.sha256, poster.ext) : null;
        }
        const relativePath = decodeWorkspaceAssetSegments(parsed.rawRelativeSegments);
        const local = await broker.openWorkspaceStream(scope.cwd, relativePath);
        if (local) return local;
        return assets ? assets.openRemoteAssetStream(scope.cwd, scope.workspaceId, relativePath) : null;
      },
      checkWorkspaceBlobs: async (sha256s, sessionId) => {
        const assets = this.options.capabilities?.assets;
        if (!assets) throw new HostedPluginError("hosted_unavailable", "Workspace assets service is unavailable", { status: 503 });
        if (sessionId) {
          const scope = this.scope(sessionId);
          return assets.checkBlobs(scope.cwd, sha256s);
        }
        if (assets.hasRemoteCas) {
          return assets.checkRemoteJobBlobs(sha256s);
        }
        const scope = this.options.scheduledScope?.("host") ?? null;
        if (scope) return assets.checkBlobs(scope.cwd, sha256s);
        return assets.checkRemoteJobBlobs(sha256s);
      },
      openWorkspaceBlob: async (sha256, sessionId) => {
        const assets = this.options.capabilities?.assets;
        if (!assets) return null;
        const toStream = async (handle: FileHandle | null) => {
          if (!handle) return null;
          try {
            const info = await handle.stat();
            return { handle, size: info.size, mime: "application/octet-stream" };
          } catch (error) {
            await handle.close().catch(() => {});
            throw error;
          }
        };
        if (sessionId) {
          const scope = this.scope(sessionId);
          const handle = (await assets.ensureBlobAvailable(scope.cwd, scope.workspaceId, sha256))
            ?? (await assets.openRemoteJobBlob(sha256));
          return toStream(handle);
        }
        let handle = await assets.openRemoteJobBlob(sha256);
        if (!handle) {
          const scope = this.options.scheduledScope?.("host") ?? null;
          if (scope) handle = await assets.ensureBlobAvailable(scope.cwd, scope.workspaceId, sha256);
        }
        return toStream(handle);
      },
      putWorkspaceBlob: async (sha256, sessionId, bytes) => {
        const assets = this.options.capabilities?.assets;
        if (!assets) throw new HostedPluginError("hosted_unavailable", "Workspace assets service is unavailable", { status: 503 });
        if (sessionId) {
          const scope = this.scope(sessionId);
          await assets.putCasBlob(scope.cwd, sha256, bytes);
          return { ok: true, sha256, bytes: bytes.length };
        }
        if (assets.hasRemoteCas) {
          return assets.putRemoteJobBlob(sha256, bytes);
        }
        const scope = this.options.scheduledScope?.("host") ?? null;
        if (!scope) throw new HostedPluginError("invalid_scope", "No active workspace scope", { status: 403 });
        await assets.putCasBlob(scope.cwd, sha256, bytes);
        return { ok: true, sha256, bytes: bytes.length };
      },
      workflowJobDispatch: async body => {
        const wf = this.options.capabilities?.workflowJobs;
        if (!wf) throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
        if (sessionId) {
          const scope = this.scope(sessionId);
          return wf.dispatch(scope, "host", body as unknown as import("#contracts/workspace-assets.ts").WorkflowJobDispatchInput);
        }
        if (typeof wf.dispatchRemoteIncoming === "function") {
          return wf.dispatchRemoteIncoming(body as unknown as import("#contracts/workspace-assets.ts").WorkflowJobDispatchInput);
        }
        const scope = this.options.scheduledScope?.("host") ?? null;
        if (!scope) throw new HostedPluginError("invalid_scope", "No active workspace scope", { status: 403 });
        return wf.dispatch(scope, "host", body as unknown as import("#contracts/workspace-assets.ts").WorkflowJobDispatchInput);
      },
      workflowJobStatus: async (jobId, sessionId) => {
        const wf = this.options.capabilities?.workflowJobs;
        if (!wf) throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
        if (sessionId) {
          return wf.status(this.scope(sessionId), jobId);
        }
        if (typeof wf.statusById === "function") {
          return wf.statusById(jobId);
        }
        const scope = this.options.scheduledScope?.("host") ?? null;
        if (!scope) throw new HostedPluginError("invalid_scope", "No active workspace scope", { status: 403 });
        return wf.status(scope, jobId);
      },
      workflowJobCancel: async (jobId, sessionId) => {
        const wf = this.options.capabilities?.workflowJobs;
        if (!wf) throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
        if (sessionId) {
          return wf.cancel(this.scope(sessionId), jobId);
        }
        if (typeof wf.cancelById === "function") {
          return wf.cancelById(jobId);
        }
        const scope = this.options.scheduledScope?.("host") ?? null;
        if (!scope) throw new HostedPluginError("invalid_scope", "No active workspace scope", { status: 403 });
        return wf.cancel(scope, jobId);
      },
      resolveRemoteOpen: async input => {
        const peer = this.options.capabilities?.peerAdapter;
        if (!peer || !(await peer.isConfigured())) {
          throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
        }
        const scope = input.sessionId ? this.scope(input.sessionId) : this.options.scheduledScope?.("host") ?? null;
        if (!scope) throw new HostedPluginError("invalid_scope", "No active workspace scope", { status: 403 });
        return peer.resolveRemoteOpen({
          peerId: input.peerId,
          workspaceId: scope.workspaceId,
          path: input.path,
          ...(input.pluginHint ? { pluginHint: input.pluginHint } : {}),
        });
      },
      selectionRefPolicy: pluginId => {
        const policy = this.trusted.get(pluginId);
        const live = this.manager.tools.find(tool => tool.pluginId === pluginId);
        const doc = this.documents.get(pluginId);
        const entry = this.manager.installer.catalog.find(item => item.id === pluginId);
        if (!policy || !live || !doc || this.recovery.has(pluginId)) {
          return { available: false, authorized: false, ...(entry ? { name: entry.name } : {}) };
        }
        const manifest = this.manager.servedManifest(pluginId) as { capabilities?: unknown } | null;
        const caps = Array.isArray(manifest?.capabilities)
          ? manifest.capabilities.filter((cap): cap is string => typeof cap === "string")
          : [];
        const authorized = caps.includes(SELECTION_REF_CAPABILITY)
          && caps.includes("panels")
          && policy.contribution.panels.length > 0;
        return {
          available: true,
          authorized,
          ...(entry ? { name: entry.name } : {}),
          panels: policy.contribution.panels,
        };
      },
    };
  }
  /** Invoke a live plugin's reviewed action/tool directly for deterministic workflow jobs. */
  async invokeWorkflowAction(
    pluginId: string,
    scope: HostedScope,
    action: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const policy = this.trusted.get(pluginId);
    if (!policy) throw new HostedPluginError("unknown_plugin", `Plugin not trusted: ${pluginId}`, { status: 404 });
    const toolAction = Object.values(policy.tools).includes(action);
    const uiAction = policy.actions.includes(action);
    if (!toolAction && !uiAction) {
      throw new HostedPluginError("action_denied", `Action ${pluginId}/${action} is not reviewed`, { status: 403 });
    }
    const live = this.manager.tools.find(t => t.pluginId === pluginId);
    if (!live) throw new HostedPluginError("plugin_unavailable", `Plugin ${pluginId} is not active`, { status: 503 });
    const workflowTimeoutMs = policy.workflowJobs?.actions.includes(action)
      ? Math.min(Math.max(policy.workflowJobs.maxRunMs ?? 1_800_000, 1_000), 7_200_000)
      : undefined;
    const pending = this.manager.invoke(pluginId, live.generation, {
      requestId: randomUUID(),
      scope,
      kind: toolAction ? "tool" : "action",
      action,
      input: params,
    }, workflowTimeoutMs);
    if (!signal) return pending;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      if (signal.aborted) {
        rejectPromise(signal.reason ?? new Error("Aborted"));
        return;
      }
      const onAbort = () => rejectPromise(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      pending.then(
        value => { signal.removeEventListener("abort", onAbort); resolvePromise(value); },
        error => { signal.removeEventListener("abort", onAbort); rejectPromise(error); },
      );
    });
  }
  isAllowedWorkflowAction(pluginId: string, action: string): boolean {
    const policy = this.trusted.get(pluginId);
    if (!policy) return false;
    return policy.actions.includes(action) || Object.values(policy.tools).includes(action);
  }
  private verifyTools(id: string, descriptors: readonly HostedToolDescriptor[]) {
    const policy = policyFor(this.trusted, id);
    if (policy.selfDescribedTools) {
      if (descriptors.length > 128) throw new HostedPluginError("unreviewed_tool", "External plugin declares too many tools");
      for (const tool of descriptors) {
        if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name) || !/^[a-z][a-z0-9_-]{0,63}$/.test(tool.action)) {
          throw new HostedPluginError("unreviewed_tool", "Invalid external tool descriptor");
        }
      }
      return;
    }
    const seen = new Set<string>();
    for (const tool of descriptors) {
      if (seen.has(tool.name) || !Object.hasOwn(policy.tools, tool.name) || policy.tools[tool.name] !== tool.action || tool.readonly !== policy.readonlyActions.includes(tool.action)) throw new HostedPluginError("unreviewed_tool", "Official tool ownership/readonly policy changed; review required");
      seen.add(tool.name);
    }
  }
  private coordinator(id: string) {
    const value = this.views.get(id);
    if (!value) throw new HostedPluginError("unknown_plugin", "Hosted coordinator unavailable");
    return value;
  }
  private scope(id: string, expected?: HostedScope): HostedScope {
    const scope = typeof id === "string" ? this.options.resolveSession(id) : null;
    if (!scope || scope.sessionId !== id || !scope.cwd || !scope.workspaceId || expected && (scope.cwd !== expected.cwd || scope.workspaceId !== expected.workspaceId)) throw new HostedPluginError("invalid_scope", "Session is not retained by this authenticated host", { status: 403 });
    return { ...scope };
  }
  private viewScope(scope: HostedScope): AuthenticatedViewScope { return { ownerId: this.options.ownerId, workspaceId: scope.workspaceId, sessionId: scope.sessionId }; }
  private generation(id: string, generation: number) {
    const live = this.manager.tools.find(t => t.pluginId === id);
    if (!live || live.generation !== generation) throw new HostedPluginError("stale_generation", "Reconnect and re-handshake hosted views", { status: 409 });
    return live;
  }
  /** Serialize management intent without freezing Agent/UI admission during downloads. */
  private enqueue<T>(operation: () => Promise<T>, shutdown = false): Promise<T> {
    const result = this.queue.then(async () => {
      if (this.closing && !shutdown) throw new HostedPluginError("manager_closed", "Host is shutting down");
      return operation();
    });
    this.queue = result.catch(() => {});
    return result;
  }
  private lifecycle<T>(id: string, operation: () => Promise<T>, shutdown = false): Promise<T> {
    const result = this.switches.then(async () => {
      if (this.closing && !shutdown) throw new HostedPluginError("manager_closed", "Host is shutting down");
      try {
        if (!this.adapter.isFrozen) await this.adapter.freeze();
        const result = await operation();
        if (result && typeof result === "object" && "reconnectRequired" in result && result.reconnectRequired) {
          // Manager bookkeeping may fail before our committed callback executes.
          // The broker already owns the new generation: quarantine this plugin
          // and publish that generation only through the genuine view barrier.
          if (!this.recovery.has(id)) this.recovery.set(id, new Error("Committed plugin publication requires recovery"));
          const active = await new HostedStateBroker(join(this.options.root, "data"), id).active();
          if (active) await this.coordinator(id).committed(active).catch(() => {});
        }
        if (this.recovery.has(id) && !shutdown) throw new HostedPluginError("reconnect_required", "Plugin publication failed; recover this plugin without restarting chat", { status: 503 });
        return result;
      } finally {
        // Host shutdown sets this once for every plugin and clears it only after the last one: a per-plugin
        // lifecycle must not revoke the consent that a later plugin's freeze still depends on.
        if (!shutdown) for (const view of this.views.values()) view.allowImmediateReopen(false);
        // Successful host shutdown retains the barrier until process exit. Every
        // failed/non-terminal plugin operation releases base-chat admission.
        if (!shutdown) this.adapter.thaw();
      }
    });
    this.switches = result.catch(() => {});
    return result.catch(error => { if (shutdown) this.adapter.thaw(); throw error; });
  }
  /** Host health admission waits for plugins at most `timeoutMs`. A slow or hung plugin start keeps
   * running in the background and reports on its own card; it never fails the host's startup. */
  async admit(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = this.start().then(() => true);
    started.catch(() => {});
    try { return await Promise.race([started, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }
  start(): Promise<void> {
    // One start at a time; a failed start can be retried by the next session start.
    this.starting ??= this.startOnce().catch(error => { this.starting = undefined; throw error; });
    return this.starting;
  }
  private async attachCatalogEntry(entry: CatalogEntry): Promise<void> {
    const { plugin, policy } = splitCatalogEntry(entry);
    this.trusted.set(plugin.id, policy);
    this.manager.registerPlugin(plugin);
    if (!this.views.has(plugin.id)) {
      try {
        const active = await new HostedStateBroker(join(this.options.root, "data"), plugin.id).active();
        this.views.set(plugin.id, new HostedViewCoordinator(plugin.id, active?.generation ?? 0));
      } catch (error) {
        this.recovery.set(plugin.id, error);
        this.views.set(plugin.id, new HostedViewCoordinator(plugin.id, 0));
      }
    }
  }
  private async startOnce(): Promise<void> {
    if (this.started) return;
    await this.adapter.verifyCompatibility();
    for (const entry of await this.externalRegistry.list().catch(() => [])) {
      if (!this.manager.installer.catalog.some(item => item.id === entry.id)) {
        await this.attachCatalogEntry(entry);
      }
    }
    for (const plugin of this.manager.installer.catalog) {
      if (this.views.has(plugin.id)) continue;
      try {
        const active = await new HostedStateBroker(join(this.options.root, "data"), plugin.id).active();
        this.views.set(plugin.id, new HostedViewCoordinator(plugin.id, active?.generation ?? 0));
      } catch (error) {
        this.recovery.set(plugin.id, error);
        this.views.set(plugin.id, new HostedViewCoordinator(plugin.id, 0));
      }
    }
    await this.enqueue(async () => {
      await this.manager.start();
      if (this.recovery.size) return;
      const marker = join(this.options.root, "host-version.json");
      if ((await readJson<{ version: string }>(marker))?.version !== this.options.hostVersion) {
        // Per plugin: compatible installed code is kept; only a real range conflict consults the registry.
        const synchronized = await this.manager.reconcileHostUpgrade();
        if (synchronized) {
          await privateDirectory(this.options.root);
          await atomicJson(marker, { version: this.options.hostVersion });
        } // Failed registry/install checks retry on the next startup, never claim reconciliation.
      }
    }).catch(error => {
      // Optional plugin storage cannot own the lifetime of the base host. Keep
      // the bytes intact and expose the diagnostic through the plugin catalog.
      for (const plugin of this.options.catalog ?? OFFICIAL_PLUGINS) this.recovery.set(plugin.id, error);
      this.adapter.thaw();
    });
    this.started = true;
    this.devWatcher?.start();
  }
  /** Plugins that would be unavailable on a host version: shown before an update, never blocking it. */
  hostUpdateWarnings(version: string): Promise<Array<{ pluginId: string; message: string }>> {
    return this.manager.hostUpdateWarnings(version);
  }
  async inventory(): Promise<HostedPluginCatalog> {
    const inventory = await this.manager.inventory();
    const store = this.options.capabilities?.secrets;
    const secrets = new Map<string, NonNullable<HostedPluginCard["secrets"]>>();
    for (const p of inventory.plugins) {
      const names = p.enabled ? this.documents.get(p.id)?.secrets ?? [] : [];
      if (store && names.length) secrets.set(p.id, await Promise.all(names.map(async name => { const auth = secretAuthFor(this.trusted.get(p.id), name); return { name, configured: await store.has(p.id, name), ...(auth ? { signIn: auth.clientId ? "browser" as const : "token-page" as const, ...(auth.createUrl ? { createUrl: auth.createUrl } : {}) } : {}) }; })));
    }
    return { ...(this.devWatcher ? { dev: this.devWatcher.info() } : {}), plugins: inventory.plugins.map(p => {
      const doc = this.documents.get(p.id);
      const policy = this.trusted.get(p.id);
      const catalogEntry = this.manager.installer.catalog.find(plugin => plugin.id === p.id);
      const activeReady = !!(p.enabled && p.assetBase && doc && policy);
      const hasWorkspaceFiles = Boolean(policy?.workspace?.files?.length);
      const servedManifest = activeReady ? this.manager.servedManifest(p.id) as { capabilities?: unknown } | null : null;
      const manifestCaps = Array.isArray(servedManifest?.capabilities)
        ? servedManifest.capabilities.filter((cap): cap is string => typeof cap === "string")
        : [];
      const selectionReferences = Boolean(
        activeReady
        && !this.recovery.has(p.id)
        && manifestCaps.includes(SELECTION_REF_CAPABILITY)
        && manifestCaps.includes("panels")
        && policy.contribution.panels.length > 0,
      );
      const overlay = Boolean(activeReady && !this.recovery.has(p.id) && manifestCaps.includes(UI_OVERLAY_CAPABILITY) && doc.document);
      const sessionEvents = Boolean(activeReady && !this.recovery.has(p.id) && manifestCaps.includes(SESSION_EVENTS_CAPABILITY));
      const voiceBroker = Boolean(activeReady && !this.recovery.has(p.id) && manifestCaps.includes(VOICE_BROKER_CAPABILITY));
      const supportsRevisions = Boolean(activeReady && !this.recovery.has(p.id) && manifestCaps.includes(HOSTED_REVISION_CAPABILITY));
      const downloads = p.downloads ?? policy?.downloads;
      const recoveryMeta = p.recovery ?? policy?.recovery;
      const viewCoord = this.views.get(p.id);
      const viewBarrierPending = Boolean(
        viewCoord?.barrierActive
        || viewCoord?.hasRetainedViews(this.options.ownerId)
        || (p.pendingVersion && viewCoord?.hasBlockingViews())
        || p.error?.code === "view_barrier",
      );
      return {
        pluginId: p.id, name: p.name, official: p.official, installed: p.installed, enabled: p.enabled,
        ...(p.external ? { external: true } : {}),
        source: p.source,
        runningVersion: p.runningVersion,
        installedVersions: p.installedVersions,
        viewBarrierPending,
        description: p.description, ...(secrets.has(p.id) ? { secrets: secrets.get(p.id) } : {}),
        ...(catalogEntry?.starter ? { starter: structuredClone(catalogEntry.starter) } : {}),
        icon: catalogEntry?.icon,
        ...(activeReady && p.iconPath ? { iconUrl: p.assetBase + p.iconPath, ...(p.iconMode ? { iconMode: p.iconMode } : {}) } : {}),
        ...(activeReady && p.artworkPath ? { artworkUrl: p.assetBase + p.artworkPath } : {}),
        ...(activeReady && p.frontendMode ? { frontendMode: p.frontendMode, assetBase: p.assetBase } : {}),
        ...(downloads ? { downloads } : {}),
        ...(recoveryMeta ? { recovery: recoveryMeta } : {}),
        hasRetainedData: p.activeVersion !== null,
        phase: this.recovery.has(p.id) ? "reconnect-required" : p.phase,
        updatePolicy: p.updatePolicy, pinnedVersion: p.pinnedVersion, updateDiagnostic: p.updateDiagnostic,
        // A disabled runtime's historical active pointer is not the installed release.
        ...(p.enabled && p.activeVersion ? { version: p.activeVersion } : p.version ? { version: p.version } : {}),
        ...(p.availableVersion ? { availableVersion: p.availableVersion } : {}), ...(p.pendingVersion ? { pendingVersion: p.pendingVersion } : {}),
        ...(p.generation !== null ? { generation: p.generation } : {}),
        ...(this.recovery.has(p.id) || p.error ? { error: this.recovery.get(p.id) instanceof Error ? (this.recovery.get(p.id) as Error).message : p.error?.message ?? "Recovery required", errorCode: this.recovery.has(p.id) ? "reconnect_required" : p.error?.code } : {}),
        ...(activeReady ? {
          ...(doc.document ? { documentUrl: p.assetBase + doc.document } : {}),
          ...(doc.controller ? { controllerUrl: p.assetBase + doc.controller } : {}),
          ...(!this.recovery.has(p.id) && hasWorkspaceFiles && p.workspaceAssetPrefix ? { workspaceAssetPrefix: p.workspaceAssetPrefix } : {}),
          contribution: structuredClone(policy.contribution),
          ...(frameAllowFor(this.trusted, p.id).length ? { frameAllow: frameAllowFor(this.trusted, p.id) } : {}),
          ...(selectionReferences ? { selectionReferences: true } : {}),
          ...(overlay ? { overlay: true } : {}),
          ...(sessionEvents ? { sessionEvents: true } : {}),
          ...(voiceBroker ? { voiceBroker: true } : {}),
          ...(supportsRevisions ? { supportsRevisions: true } : {}),
        } : {}),
      };
    }), ...(this.options.approvals?.pending().length ? { approvals: this.options.approvals.pending() } : {}) };
  }
  async discover(input: DiscoverQueryInput = {}) {
    const inv = await this.manager.inventory();
    const localStates = new Map(inv.plugins.map(p => [p.id, { installed: p.installed, enabled: p.enabled, registered: true }]));
    return this.discovery.discover(input, localStates);
  }
  async inspectExternal(input: { pluginId: string; registry?: string }): Promise<ExternalPluginInspection> {
    const registry = input.registry ?? configuredPluginRegistry();
    const alreadyOfficial = (this.options.catalog ?? OFFICIAL_PLUGINS).some(item => item.id === input.pluginId);
    const alreadyRegistered = this.manager.installer.catalog.some(item => item.id === input.pluginId);
    const { entry, release } = await this.manager.installer.inspectExternal(input.pluginId, registry);
    const manifest = release.piWebapp as HostedPluginManifest;
    return {
      pluginId: entry.id,
      name: entry.name,
      description: { ...entry.description },
      version: release.version,
      hostRange: manifest.hostRange,
      registry: entry.registry,
      official: isOfficialScopedPackage(entry.id),
      alreadyOfficial,
      alreadyRegistered,
      frontendMode: isDeclarativeFrontend(manifest.frontend) ? "declarative" : "iframe",
      capabilities: [...manifest.capabilities],
      workspaceFiles: (entry.policy.workspace?.files ?? []).map(f => ({ ...f })),
      ...(entry.policy.browser ? {
        browser: {
          ...(entry.policy.browser.wasm !== undefined ? { wasm: entry.policy.browser.wasm } : {}),
          ...(entry.policy.browser.media !== undefined ? { media: entry.policy.browser.media } : {}),
          ...(entry.policy.browser.allow?.length ? { allow: [...entry.policy.browser.allow] } : {}),
        },
      } : {}),
      ...(entry.policy.downloads ? { downloads: { extensions: [...entry.policy.downloads.extensions], ...(entry.policy.downloads.maxBytes !== undefined ? { maxBytes: entry.policy.downloads.maxBytes } : {}) } } : {}),
      panels: [...entry.policy.contribution.panels],
      ...(entry.policy.contribution.fileHandlers?.length ? { fileHandlers: entry.policy.contribution.fileHandlers.map(h => ({ ...h, extensions: [...h.extensions] })) } : {}),
    };
  }
  private readonly downloads = new Map<string, { id: string; abort: AbortController }>();
  pluginIdForTool(toolName: string): string | undefined {
    return this.manager.pluginIdForTool(toolName);
  }
  async manage(input: HostedManageInput): Promise<HostedPluginCatalog> {
    if (input.operation === "check-all") {
      await this.manager.checkAllUpdates({ force: true });
      return this.inventory();
    }
    if (input.operation === "cancel-download") {
      const pending = this.downloads.get(input.pluginId);
      if (!pending || pending.id !== input.downloadId) throw new HostedPluginError("download_not_pending", "This download is no longer pending; refresh to verify its outcome", { status: 409 });
      pending.abort.abort(new HostedPluginError("download_cancelled", "Download cancellation requested; already committed installations are retained", { status: 409 }));
      return this.inventory();
    }
    const download = input.downloadId && ["install", "update", "check", "register-external"].includes(input.operation) ? { id: input.downloadId, abort: new AbortController() } : undefined;
    if (download) {
      if (this.downloads.has(input.pluginId)) throw new HostedPluginError("download_pending", "Another download is pending", { status: 409 });
      this.downloads.set(input.pluginId, download);
    }
    let shouldNotify = true;
    let shouldInvalidateDev = true;
    try { await this.enqueue(async () => {
      const commitNotifyBefore = this.commitNotifyCount;
      if (input.operation === "register-external") {
        if ((this.options.catalog ?? OFFICIAL_PLUGINS).some(item => item.id === input.pluginId)) {
          throw new HostedPluginError("invalid_operation", "Plugin is already in the official catalog");
        }
        const { entry } = await this.manager.installer.inspectExternal(input.pluginId, input.registry ?? configuredPluginRegistry(), download?.abort.signal);
        await this.externalRegistry.upsert(entry);
        await this.attachCatalogEntry(entry);
        await this.manager.manage(input.pluginId, "install", input.version, download?.abort.signal);
        return;
      }
      if (input.operation === "remove-external") {
        const known = this.manager.installer.catalog.find(item => item.id === input.pluginId);
        if (!known?.external) throw new HostedPluginError("invalid_operation", "Only user-registered external plugins can be removed");
        const view = this.coordinator(input.pluginId);
        view.allowImmediateReopen(true);
        try { await this.manager.manage(input.pluginId, "uninstall"); }
        finally { view.allowImmediateReopen(false); }
        await this.externalRegistry.remove(input.pluginId);
        this.documents.delete(input.pluginId);
        this.recovery.delete(input.pluginId);
        this.trusted.delete(input.pluginId);
        this.views.get(input.pluginId)?.dispose();
        this.views.delete(input.pluginId);
        this.manager.unregisterPlugin(input.pluginId);
        if (this.commitNotifyCount > commitNotifyBefore) shouldNotify = false;
        return;
      }
      const view = this.coordinator(input.pluginId);
      // Explicit disable/uninstall closes editors after flush; it is not an automatic update.
      view.allowImmediateReopen(input.reopenEditors === true || input.operation === "disable" || input.operation === "uninstall");
      try {
        if (input.operation === "policy") {
          if (!input.updatePolicy) throw new HostedPluginError("invalid_input", "Update policy is required");
          await this.manager.setPolicy(input.pluginId, { updatePolicy: input.updatePolicy, ...(input.updatePolicy === "pinned" ? { pinnedVersion: input.version } : {}) });
          return;
        }
        if (input.operation === "refresh") {
          this.options.dev?.refresh();
          this.devWatcher?.invalidate(input.pluginId);
        }
        const targetVersion = input.targetVersion ?? input.version;
        const result = await this.manager.manage(input.pluginId, input.operation as Exclude<HostedManageInput["operation"], "policy" | "cancel-download" | "register-external" | "remove-external" | "check-all">, targetVersion, download?.abort.signal);
        if (this.recovery.has(input.pluginId) || result && typeof result === "object" && "reconnectRequired" in result && result.reconnectRequired) throw new HostedPluginError("reconnect_required", "Runtime committed but publication failed; explicit recovery required", { status: 503 });
        if (this.commitNotifyCount > commitNotifyBefore) {
          shouldNotify = false;
        }
        if (input.operation === "retry" && result && typeof result === "object" && "pending" in result && result.pending === true) {
          shouldNotify = false;
          shouldInvalidateDev = false;
        }
      } finally { view.allowImmediateReopen(false); }
    });
    if (shouldNotify) this.options.changed?.();
    if (shouldInvalidateDev) this.devWatcher?.invalidate(input.pluginId); // an install/enable/update by hand changes what "synced" means: re-evaluate on the next poll
    return this.inventory();
    } finally { if (download && this.downloads.get(input.pluginId) === download) this.downloads.delete(input.pluginId); }
  }
  private pluginSupportsRevisions(pluginId: string): boolean {
    if (this.recovery.has(pluginId)) return false;
    const manifest = this.manager.servedManifest(pluginId) as { capabilities?: unknown } | null;
    if (!manifest || !Array.isArray(manifest.capabilities)) return false;
    return manifest.capabilities.includes(HOSTED_REVISION_CAPABILITY);
  }
  async listRevisions(input: {
    sessionId: string;
    pluginId: string;
    entityId: string;
    scope?: RevisionScope;
    limit?: number;
    beforeSeq?: number;
  }): Promise<HostedRevisionListResponse> {
    const scope = this.scope(input.sessionId);
    const policy = this.trusted.get(input.pluginId);
    const entityId = normalizeRevisionEntityId(input.entityId, policy?.contribution.panelAlias.prefix);
    if (!entityId) throw new HostedPluginError("invalid_input", "Invalid revision entityId", { status: 400 });
    const live = this.manager.tools.find(tool => tool.pluginId === input.pluginId);
    if (!live || !this.pluginSupportsRevisions(input.pluginId)) {
      return {
        entityId,
        headRevId: null,
        headSeq: 0,
        undoAiTarget: null,
        items: [],
        hasMore: false,
        supportsRevisions: false,
        pluginId: input.pluginId,
      };
    }
    const list = await this.revisions.listForScope(
      input.pluginId,
      scope,
      {
        entityId,
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
      },
      { autoFallbackScope: true },
    );
    return { ...list, supportsRevisions: true, pluginId: input.pluginId };
  }
  async restoreRevision(input: HostedRevisionRestoreApiInput): Promise<HostedRevisionRestoreApiResponse> {
    const scope = this.scope(input.sessionId);
    if (this.adapter.isFrozen) {
      throw new HostedPluginError("plugin_unavailable", "Hosted plugin is switching; retry restore after switch completes", { status: 409 });
    }
    if (this.recovery.has(input.pluginId)) {
      throw new HostedPluginError("plugin_unavailable", "Plugin publication recovery required", { status: 503 });
    }
    const live = this.manager.tools.find(tool => tool.pluginId === input.pluginId);
    if (!live) {
      throw new HostedPluginError("plugin_unavailable", `Plugin ${input.pluginId} is not active`, { status: 409 });
    }
    if (!this.pluginSupportsRevisions(input.pluginId)) {
      throw new HostedPluginError("capability_denied", "Plugin does not declare revisions capability", { status: 400 });
    }
    const policy = this.trusted.get(input.pluginId);
    const entityId = normalizeRevisionEntityId(input.entityId, policy?.contribution.panelAlias.prefix);
    if (!entityId) throw new HostedPluginError("invalid_input", "Invalid revision entityId", { status: 400 });
    const reason = typeof input.reason === "string" && input.reason.trim()
      ? input.reason.trim().slice(0, REVISION_LIMITS.maxReasonLength)
      : undefined;

    const beforeList = await this.revisions.listForScope(
      input.pluginId,
      scope,
      {
        entityId,
        ...(input.scope ? { scope: input.scope } : {}),
        limit: REVISION_LIMITS.maxListLimit,
      },
      { autoFallbackScope: true },
    );
    const headBefore = beforeList.items[0];
    const targetMeta = beforeList.items.find(item => item.revId === input.targetRevId);
    const effectiveScope = input.scope ?? targetMeta?.scope ?? headBefore?.scope;

    const rawResult = await this.manager.invoke(input.pluginId, live.generation, {
      requestId: randomUUID(),
      scope,
      kind: "action",
      action: HOSTED_REVISION_RESTORE_ACTION,
      input: {
        entityId,
        ...(effectiveScope ? { scope: effectiveScope } : {}),
        targetRevId: input.targetRevId,
        ...(targetMeta ? { targetSeq: targetMeta.seq } : {}),
        ...(reason ? { reason } : {}),
      },
    });

    const restore = (rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)
      ? rawResult
      : {
        entityId,
        restoredToRevId: input.targetRevId,
        restoredToSeq: targetMeta?.seq ?? 0,
        newRevId: "",
        newSeq: (headBefore?.seq ?? 0) + 1,
      }) as HostedRevisionRestoreResult;

    const afterList = await this.revisions.listForScope(
      input.pluginId,
      scope,
      {
        entityId,
        ...(effectiveScope ? { scope: effectiveScope } : {}),
      },
      { autoFallbackScope: true },
    );
    const headAfter = afterList.items[0];
    const catalogEntry = this.manager.installer.catalog.find(item => item.id === input.pluginId);

    const aliasEntityIds = Array.isArray(restore.aliasEntityIds)
      ? restore.aliasEntityIds
        .map(raw => normalizeRevisionEntityId(raw, policy?.contribution.panelAlias.prefix))
        .filter((id): id is string => Boolean(id && id !== entityId))
        .filter((id, index, all) => all.indexOf(id) === index)
      : [];

    let notice: RevisionRevertNotice | undefined;
    if (headBefore && headBefore.revId !== input.targetRevId) {
      notice = {
        noticeId: `revn_${randomUUID().slice(0, 10)}`,
        pluginId: input.pluginId,
        ...(catalogEntry?.name ? { alias: catalogEntry.name } : {}),
        entityId,
        ...(aliasEntityIds.length > 0 ? { aliasEntityIds } : {}),
        ...(restore.title || targetMeta?.title || headBefore.title
          ? { title: restore.title || targetMeta?.title || headBefore.title }
          : {}),
        revertedFromRevId: headBefore.revId,
        revertedFromSeq: headBefore.seq,
        revertedFromSummary: headBefore.summary,
        restoredToRevId: input.targetRevId,
        restoredToSeq: targetMeta?.seq ?? restore.restoredToSeq ?? 0,
        currentRevId: restore.newRevId || headAfter?.revId || input.targetRevId,
        currentSeq: restore.newSeq || headAfter?.seq || 0,
        ...(reason ? { userReason: reason } : {}),
        revertedAt: Date.now(),
      };
      this.revertLedger.record(scope.sessionId, notice);
      void this.tasteStore.observeRevert({ cwd: scope.cwd, notice }).catch(() => {});
    }

    const broadcastSummary = headAfter?.summary || `Reverted to v${targetMeta?.seq ?? restore.restoredToSeq ?? "?"}`;
    const broadcastRevId = restore.newRevId || headAfter?.revId || input.targetRevId;
    const broadcastSeq = restore.newSeq || headAfter?.seq || 0;
    for (const targetEntityId of [entityId, ...aliasEntityIds]) {
      this.options.onRevisionChanged?.({
        sessionId: scope.sessionId,
        pluginId: input.pluginId,
        entityId: targetEntityId,
        revId: broadcastRevId,
        seq: broadcastSeq,
        actor: "revert",
        summary: broadcastSummary,
        forceReload: true,
      });
    }

    return {
      restore,
      ...(notice ? { notice } : {}),
      revisions: afterList,
    };
  }
  clearSessionReverts(sessionId: string): void {
    this.revertLedger.clearSession(sessionId);
  }
  private async action(input: HostedActionInput, checkpointOnly = false): Promise<unknown> {
    if (input.action === HOSTED_REVISION_RESTORE_ACTION) {
      throw new HostedPluginError(
        "action_denied",
        "Direct action calls to revision_restore are disallowed; use /api/hosted-plugins/revisions/restore",
        { status: 403 },
      );
    }
    const scope = this.scope(input.sessionId);
    const policy = this.trusted.get(input.pluginId);
    const doc = this.documents.get(input.pluginId);
    const declarativeRender = doc?.mode === "declarative" && input.action === HOSTED_DECLARATIVE_RENDER_ACTION;
    const allowedAction = !!policy && (policy.actions.includes(input.action) || declarativeRender || (policy.selfDescribedTools === true && /^[\w.-]{1,80}$/.test(input.action)));
    if (!allowedAction) throw new HostedPluginError("action_denied", "Action is not reviewed by this host", { status: 403 });
    const release = this.coordinator(input.pluginId).admitAction(input, this.viewScope(scope));
    try {
      const request = { requestId: randomUUID(), scope, action: input.action, input: input.input ?? {} };
      if (this.adapter.isFrozen || checkpointOnly) {
        if (this.adapter.isFrozen && this.trusted.get(input.pluginId)!.checkpointActions.includes(input.action) && this.coordinator(input.pluginId).authorizesFlush(input, this.viewScope(scope))) return await this.manager.flush(input.pluginId, input.generation, request);
        throw new HostedPluginError("plugin_unavailable", "Only authenticated barrier checkpoint actions are admitted during switching", { status: 409 });
      }
      if (this.recovery.has(input.pluginId)) throw new HostedPluginError("plugin_unavailable", "Plugin publication recovery required", { status: 503 });
      this.generation(input.pluginId, input.generation);
      return await this.manager.invoke(input.pluginId, input.generation, { ...request, kind: "action" });
    } finally { release(); }
  }
  /** Keep the view identities and data generation alive until the launcher commits.
   * The returned undo lease is idempotent and recreates only verified old workers.
   */
  prepareRestart(force = false, mode: RestartDrainMode = "strict"): Promise<() => Promise<void>> {
    if (this.restartPreparation) return this.restartPreparation;
    this.restartPreparation = this.enqueue(async () => {
      this.closing = true; this.devWatcher?.stop();
      try {
        await this.adapter.freeze();
        for (const view of this.views.values()) view.allowImmediateReopen(true);
        const restore = await this.manager.suspendForRestart(force, {
          mode,
          workerDrainMs: mode === "app_update" ? 5_000 : 30_000,
        });
        let restored = false;
        const resume = async () => {
          if (restored) return;
          try { await restore(); restored = true; }
          finally {
            this.closing = false; this.restartResume = undefined; this.restartPreparation = undefined;
            this.adapter.thaw(); this.devWatcher?.start();
          }
        };
        this.restartResume = resume;
        return resume;
      } catch (error) {
        this.closing = false; this.restartPreparation = undefined; this.adapter.thaw(); this.devWatcher?.start();
        throw error;
      } finally { for (const view of this.views.values()) view.allowImmediateReopen(false); }
    });
    return this.restartPreparation;
  }
  shutdown(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.devWatcher?.stop();
    if (this.restartResume) {
      // The reversible drain already stopped every worker. Process exit consumes
      // the lease; repeating freeze would wait on the same view barrier twice.
      for (const view of this.views.values()) view.dispose();
      this.stopping = Promise.resolve();
      return this.stopping;
    }
    this.closing = true;
    this.stopping = this.enqueue(async () => {
      for (const view of this.views.values()) view.allowImmediateReopen(true);
      await this.manager.shutdown();
      // Host-run toolchain jobs and services (e.g. the host's own OpenFilm Studio) end with the host.
      await this.options.capabilities?.jobs?.dispose();
      for (const view of this.views.values()) view.dispose();
    }, true).then(() => this.devWatcher?.idle(2000)).catch(error => {
      for (const view of this.views.values()) view.allowImmediateReopen(false);
      this.closing = false; this.stopping = undefined; this.adapter.thaw(); this.devWatcher?.start();
      throw error;
    });
    return this.stopping;
  }
}
