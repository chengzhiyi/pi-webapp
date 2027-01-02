import { createAgentSession, createEventBus, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type EventBusController, type ExtensionContext, type InlineExtension, type SessionShutdownEvent, type ToolDefinition, VERSION } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { acceptsInteraction } from "../plugins/registry/interaction-plugins.ts";
import { invokeWebAction, requestWebInteraction, WebInteractionHost, PLUGIN_CHANGED, type ActionRequest, type WebInteraction } from "@chengzhiyi/pi-web-protocol";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { contentBlocks, isAssistantReplyCommitted, projectEntry, projectPluginEntries, sessionTitle, sessionSummaryFromBranch, sessionPaused, PAUSED_ENTRY, type SessionMeta, type SessionView, type ViewMessage } from "./view.ts";
import { attachMessageTiming, MessageTimingTracker } from "./message-timing.ts";
import { projectSessionTree } from "./tree.ts";
import { WebPluginCatalog, pluginDevRoots } from "../plugins/registry/web-plugins.ts";
import { listAllSessions } from "./session-index.ts";
import { sessionsForWorkspace } from "./sessions-for-workspace.ts";
import { identifySubagentSessions } from "./subagent-sessions.ts";
import { sessionTrashDirectory } from "./session-trash.ts";
import { requireWorkspaceDirectory } from "../workspaces/workspaces.ts";
import { LifecycleQueue, closeAgentSession } from "./lifecycle.ts";
import { resumeMessage } from "./execution-control.ts";
import { assertPromptDelivery } from "./prompt-delivery.ts";
import type { PromptDelivery, QueuedPromptAction, SessionTreeNavigateRequest, SessionTreeNavigateResult, SessionTreeView } from "#contracts/bridge-contract.ts";
import { EditablePromptQueue, PromptQueueError } from "./editable-prompt-queue.ts";
import { sessionRuntimePaths } from "../plugins/registry/plugin-runtime-paths.ts";
import { ExtensionFactoryCache } from "./extension-factory-cache.ts";
import { createGitCoAuthorExtension } from "./git-coauthor.ts";
import type { BridgeEvent } from "../transport/bridge.ts";
import { opaqueError, type DiagnosticFields, type ErrorCorrelation } from "#contracts/telemetry.ts";
import { ToolDiagnostics } from "#platform/telemetry/tool-diagnostics.ts";
import { assertModelAdmission, installModelTransport } from "../models/model-transport.ts";
import { filterEnabledModels } from "../models/provider-model-config.ts";
import type { ModelNetworkDiagnostic } from "#shared/network/model-network.mjs";

import type { HostedAgentAdapter } from "../plugins/hosted/runtime/agent-adapter.ts";
import type { HostedScope } from "@chengzhiyi/pi-web-protocol";
import type { PeerDelegatedSessionState } from "#contracts/fleet.ts";
import { filterRemotePendingInteractions } from "../peers/peer-host-snapshot.ts";
import {
  DELEGATED_ENTRY_TYPE,
  DELEGATED_RETENTION_MS,
  InteractionAlreadyResolvedError,
  MAX_RECENT_DELEGATIONS,
  buildDelegatedSummary,
  extractDelegatedMetadata,
  formatDelegatedTitle,
  type DelegatedOpenResult,
  type DelegatedOpenSpec,
  type DelegatedRuntimeState,
  type DelegatedStatusRecord,
  type OpenDelegatedOptions,
} from "./delegated-sessions.ts";

export {
  DELEGATED_ENTRY_TYPE,
  DELEGATED_RETENTION_MS,
  InteractionAlreadyResolvedError,
  type DelegatedOpenResult,
  type DelegatedStatusRecord,
  type OpenDelegatedOptions,
};

export type WorkspaceCustomTools =
  | ToolDefinition[]
  | ((ctx: { delegated: boolean }) => ToolDefinition[] | Promise<ToolDefinition[]>);

export interface HostedWorkspaceOptions {
  adapter: HostedAgentAdapter;
  scope(cwd: string, sessionId: string): HostedScope;
}
type HostEvent = BridgeEvent;
interface WorkspaceRuntime {
  session: AgentSession;
  cwd: string;
  catalog: WebPluginCatalog;
  bus: EventBusController;
  interactions: WebInteractionHost;
  detach: () => void;
  releasePaths: () => Promise<void>;
  releaseHosted?: () => void;
  generation: number;
  defaultsRevision: number;
  activityId: number;
  closing: boolean;
  waitController: AbortController;
  operation?: ErrorCorrelation;
  agentErrorReported?: boolean;
  tools: ToolDiagnostics;
  timings: MessageTimingTracker;
  streaming: ViewMessage | null;
  replyAwaitingCommit?: AssistantMessage;
  networkDiagnostic?: ModelNetworkDiagnostic;
  prompts: EditablePromptQueue;
  /** Present for sessions created by a hosted plugin: background-only, never selected by creation. */
  detached?: DetachedState;
  /** Present for peer-delegated background sessions (`hop <= 1`, normal coding tools active). */
  delegated?: DelegatedRuntimeState;
}
export interface DetachedEvent { seq: number; type: "turn_end" | "error"; text?: string }
interface DetachedState { owner: string; events: DetachedEvent[]; seq: number; lastText: string; restoreTools: string[] | null }
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const isBuiltinPlugin = (id: string) => (Object.values(BUILTIN_IDS) as string[]).includes(id);
const MAX_DETACHED_EVENTS = 200;
const DEFAULT_MAX_RETAINED_IDLE_SESSIONS = 12;

import type { SessionActivityRecordInput } from "../plugins/hosted/capabilities/session-activity.ts";

export interface WorkspaceSessionsOptions {
  /** Maximum number of idle non-active background sessions kept warm in memory. */
  maxRetainedIdleSessions?: number;
  /** Invoked when a retained or background runtime closes (discard, eviction, replace, dispose). */
  onSessionClosed?: (sessionId: string) => void;
  /** Optional read-only sanitized session activity hook for hosted `session.events` plugins. */
  onSessionActivity?: (sessionId: string, event: SessionActivityRecordInput) => void;
}

export interface WorkspaceTelemetry {
  enabled(): boolean;
  breadcrumb(category: string, context: DiagnosticFields): void;
  anonymize(value: string): string;
  resolvePluginId?(toolName: string): string | undefined;
}

function isPathInside(root: string, target: string): boolean {
  if (!isAbsolute(target)) return false;
  const rest = relative(resolve(root), resolve(target));
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/** Independent SDK runtimes; selection only controls the foreground view. */
export class WorkspaceSessions {
  readonly telemetryVersion = 2;
  readonly runtimeVersion = 4;
  private active: WorkspaceRuntime | null = null;
  private readonly runtimes = new Map<string, WorkspaceRuntime>();
  private readonly selectedByWorkspace = new Map<string, WorkspaceRuntime>();
  private readonly recentDelegations = new Map<string, { record: DelegatedStatusRecord; expiresAt: number }>();
  private readonly modelRuntimes = new Map<string, Promise<ModelRuntime>>();
  private readonly globalCatalogCache = new Map<string, Promise<{ catalog: WebPluginCatalog; resolvedExtensions: Awaited<ReturnType<typeof WebPluginCatalog.discoverWithResolved>>["resolvedExtensions"] }>>();
  private readonly extensionCache = new ExtensionFactoryCache();
  private readonly maxRetainedIdleSessions: number;
  private readonly queue = new LifecycleQueue();
  private generation = 0;
  private defaultsRevision = 0;
  private disposed = false;
  private readonly publish: (event: HostEvent) => void;
  private readonly fallbackModel: () => ExtensionContext["model"];
  private readonly isProjectTrusted: (cwd: string) => boolean;
  private readonly reportError: (cause: unknown, context: DiagnosticFields) => string | undefined;
  private readonly telemetry: WorkspaceTelemetry;
  private readonly onSessionsChanged: () => void;
  private readonly onSessionClosed?: (sessionId: string) => void;
  private readonly onSessionActivity?: (sessionId: string, event: SessionActivityRecordInput) => void;
  private readonly customTools: WorkspaceCustomTools;
  private readonly offHosted?: () => void;
  private readonly hosted?: HostedWorkspaceOptions;

  constructor(publish: (event: HostEvent) => void, fallbackModel: () => ExtensionContext["model"], isProjectTrusted: (cwd: string) => boolean = () => false, reportError: (cause: unknown, context: DiagnosticFields) => string | undefined = () => undefined, telemetry: WorkspaceTelemetry = { enabled: () => false, breadcrumb: () => {}, anonymize: () => "unavailable" }, onSessionsChanged: () => void = () => {}, customTools: WorkspaceCustomTools = [], hosted?: HostedWorkspaceOptions, options?: WorkspaceSessionsOptions) {
    this.hosted = hosted;
    this.maxRetainedIdleSessions = Math.max(0, options?.maxRetainedIdleSessions ?? DEFAULT_MAX_RETAINED_IDLE_SESSIONS);
    this.publish = publish; this.fallbackModel = fallbackModel; this.isProjectTrusted = isProjectTrusted; this.reportError = reportError;
    this.onSessionsChanged = onSessionsChanged;
    this.onSessionClosed = options?.onSessionClosed;
    this.onSessionActivity = options?.onSessionActivity;
    this.customTools = customTools;
    this.offHosted = hosted?.adapter.onThaw(() => { for (const runtime of this.runtimes.values()) this.scheduleQueued(runtime); });
    this.telemetry = {
      enabled: () => { try { return telemetry.enabled(); } catch { return false; } },
      breadcrumb: (category, context) => { try { if (telemetry.enabled()) telemetry.breadcrumb(category, context); } catch { /* Failed instrumentation cannot break a session. */ } },
      anonymize: value => { try { return telemetry.enabled() ? telemetry.anonymize(value) : "unavailable"; } catch { return "unavailable"; } },
      ...(telemetry.resolvePluginId ? { resolvePluginId: toolName => { try { return telemetry.resolvePluginId?.(toolName); } catch { return undefined; } } } : {}),
    };
  }
  get session(): AgentSession | null { return this.active?.session ?? null; }
  get path(): string | null { return this.active?.cwd ?? null; }
  get catalog(): WebPluginCatalog | null { return this.active?.catalog ?? null; }

  private getModelRuntime(cwd: string, trusted: boolean): Promise<ModelRuntime> {
    const agentDir = getAgentDir();
    // Untrusted workspaces cannot load project-local provider extensions, so they share one ModelRuntime per agentDir.
    const key = trusted ? `${agentDir}\0${cwd}` : agentDir;
    let pending = this.modelRuntimes.get(key);
    if (!pending) {
      pending = ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
      }).catch((error) => {
        if (this.modelRuntimes.get(key) === pending) this.modelRuntimes.delete(key);
        throw error;
      });
      this.modelRuntimes.set(key, pending);
    }
    return pending;
  }

  private discoverCatalog(cwd: string, trusted: boolean) {
    if (trusted) return WebPluginCatalog.discoverWithResolved(cwd, true);
    const key = `${getAgentDir()}\0${pluginDevRoots().join("\0")}`;
    let pending = this.globalCatalogCache.get(key);
    if (!pending) {
      pending = WebPluginCatalog.discoverWithResolved(cwd, false).catch((error) => {
        if (this.globalCatalogCache.get(key) === pending) this.globalCatalogCache.delete(key);
        throw error;
      });
      this.globalCatalogCache.set(key, pending);
    }
    return pending;
  }

  async refreshModelRuntimes(options?: { providers?: string[]; allowNetwork?: boolean }): Promise<void> {
    const runtimes = await Promise.all([...this.modelRuntimes.values()].map((promise) => promise.catch(() => null)));
    await Promise.all(runtimes.map((runtime) => runtime?.refresh(options)));
  }

  async reloadSettings(): Promise<void> {
    await Promise.all([...this.runtimes.values()].map((runtime) => runtime.session.settingsManager.reload().catch(() => {})));
  }

  /** Returns the active session's ModelRuntime (or creates the default agent-dir runtime lazily). */
  async getActiveModelRuntime(): Promise<ModelRuntime | null> {
    if (this.disposed) return null;
    if (this.active) return this.active.session.modelRuntime;
    const first = this.modelRuntimes.values().next().value;
    if (first) return first.catch(() => null);
    const agentDir = getAgentDir();
    return this.getModelRuntime(agentDir, false).catch(() => null);
  }

  /** Pre-compile global extension factories in the background so even the first cross-project switch is instant. */
  async warmupExtensions(cwd: string): Promise<void> {
    if (this.disposed) return;
    try {
      const canonical = await requireWorkspaceDirectory(cwd);
      if (this.disposed) return;
      const trusted = this.isProjectTrusted(canonical);
      const { catalog, resolvedExtensions } = await this.discoverCatalog(canonical, trusted);
      if (this.disposed) return;
      const runtimePaths = await sessionRuntimePaths(canonical, catalog.extensionRoots, trusted, resolvedExtensions);
      try {
        for (const extPath of runtimePaths.paths) {
          if (this.disposed) break;
          await this.extensionCache.loadFactory(extPath);
        }
      } finally {
        await runtimePaths.release();
      }
    } catch { /* Best-effort background warmup; errors surface normally on actual open. */ }
  }

  open(path: string, target: "continue" | "new" | { sessionFile: string } | { sessionManager: SessionManager } | { sessionId: string }): Promise<void> {
    return this.queue.run(async () => {
      this.ensureAvailable();
      const canonical = await requireWorkspaceDirectory(path);
      const retained = target === "continue" ? this.selectedByWorkspace.get(canonical)
        : typeof target === "object" && "sessionId" in target ? this.runtimes.get(target.sessionId) : undefined;
      if (retained) {
        if (retained.cwd !== canonical) throw new Error("会话不属于该工作区");
        await this.activate(retained);
        return;
      }
      if (typeof target === "object" && "sessionId" in target) throw new Error("会话不存在");
      let manager: SessionManager;
      if (target === "new") manager = SessionManager.create(canonical);
      else if (target === "continue") {
        const all = await listAllSessions();
        const local = await sessionsForWorkspace(canonical, all);
        const subagents = local[0]?.parentSessionPath ? await identifySubagentSessions(all, sessionTrashDirectory(getAgentDir())) : null;
        const recent = local.find(row => !subagents?.has(row.id));
        manager = recent ? SessionManager.open(recent.path) : SessionManager.create(canonical);
      } else manager = "sessionManager" in target ? target.sessionManager : SessionManager.open(target.sessionFile);
      if (await realpath(manager.getCwd()) !== canonical) throw new Error("会话不属于该工作区");
      const existing = this.runtimes.get(manager.getSessionId());
      if (existing) {
        if (existing.cwd !== canonical) throw new Error("会话不属于该工作区");
        await this.activate(existing); return;
      }
      await this.replace(canonical, manager, target === "new" ? "new" : "resume");
    });
  }

  /** Shows the workspace's untouched chat instead of creating another; false when there is none. */
  reuseBlank(path: string): Promise<boolean> {
    return this.queue.run(async () => {
      this.ensureAvailable();
      const canonical = await requireWorkspaceDirectory(path);
      const selected = this.selectedByWorkspace.get(canonical);
      const untouched = selected && this.blank(selected)
        ? selected
        : [...this.runtimes.values()].find((runtime) => runtime.cwd === canonical && this.blank(runtime));
      if (!untouched) return false;
      await this.activate(untouched);
      return true;
    });
  }

  /** Rebuild immutable extension paths and catalog while retaining session history. */
  reload(): Promise<void> {
    return this.queue.run(async () => {
      this.ensureAvailable();
      const current = this.active;
      if (!current) throw new Error("没有活动工作区会话");
      if (!current.session.isIdle || current.prompts.sending) throw new Error("Pi 正在运行，请等待当前回复结束");
      this.modelRuntimes.clear();
      this.globalCatalogCache.clear();
      this.extensionCache.clear();
      await this.replace(current.cwd, current.session.sessionManager, "reload");
    });
  }
  private ensureAvailable() {
    if (this.disposed) throw new Error("工作区服务已关闭");
  }
  /** Authenticated hosted routes may access retained/background sessions, never disk-only IDs. */
  hostedScope(id: string): { cwd: string; sessionId: string } | null {
    const runtime = this.runtimes.get(id);
    return !this.disposed && runtime && !runtime.closing ? { cwd: runtime.cwd, sessionId: id } : null;
  }
  hasSession(cwd: string, id: string): boolean { return this.runtimes.get(id)?.cwd === cwd; }
  hasWorkspace(cwd: string): boolean { return this.selectedByWorkspace.has(cwd); }
  busyWorkspacePaths(): string[] {
    const paths: string[] = [];
    for (const runtime of this.runtimes.values()) {
      if (!runtime.closing && (!runtime.session.isIdle || runtime.prompts.sending)) paths.push(runtime.cwd);
    }
    return paths;
  }
  retainedSessions() {
    return [...this.runtimes.values()].map((runtime) => {
      const { session, cwd, prompts } = runtime;
      const branch = session.sessionManager.getBranch();
      const { name, hasUserMessage } = sessionSummaryFromBranch(session.sessionManager.getSessionName(), branch);
      const idle = session.isIdle && !prompts.sending;
      const delegated = runtime.delegated
        ? {
            fromMachineName: runtime.delegated.fromMachineName,
            ...(runtime.delegated.parentSessionId ? { parentSessionId: runtime.delegated.parentSessionId } : {}),
          }
        : (() => {
            const meta = extractDelegatedMetadata(branch);
            return meta
              ? {
                  fromMachineName: meta.fromMachineName,
                  ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
                }
              : undefined;
          })();
      return {
        sessionId: session.sessionManager.getSessionId(), cwd, path: session.sessionManager.getSessionFile() ?? null, idle,
        name, modified: branch.at(-1)?.timestamp ?? new Date().toISOString(),
        blank: !runtime.detached && !runtime.delegated && !runtime.closing && idle && prompts.length === 0 && !hasUserMessage,
        ...(delegated ? { delegated } : {}),
      };
    });
  }
  pendingInteractions(): WebInteraction[] {
    const out: WebInteraction[] = [];
    for (const runtime of this.runtimes.values()) {
      if (runtime.closing) continue;
      out.push(...runtime.interactions.pending(runtime.session.sessionManager.getSessionId()));
    }
    return out;
  }
  /** Nothing sent, queued or running: an empty chat the sidebar need not list. */
  private blank(runtime: WorkspaceRuntime): boolean {
    if (runtime.detached || runtime.delegated || runtime.closing || !runtime.session.isIdle || runtime.prompts.sending || runtime.prompts.length > 0) return false;
    return !sessionSummaryFromBranch(undefined, runtime.session.sessionManager.getBranch()).hasUserMessage;
  }
  /** Names a retained chat; false when this service does not hold it. */
  rename(id: string, name: string): boolean {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closing) return false;
    if (runtime.detached) throw new Error("插件会话不能重命名或删除");
    runtime.session.setSessionName(name);
    return true;
  }
  /** Closes a retained chat so its file can be removed; null when this service does not hold it. */
  discard(id: string): Promise<{ path: string | null; cwd: string; wasActive: boolean } | null> {
    return this.queue.run(async () => {
      const runtime = this.runtimes.get(id);
      if (!runtime || runtime.closing) return null;
      if (runtime.detached) throw new Error("插件会话不能重命名或删除");
      if (!runtime.session.isIdle || runtime.prompts.sending || runtime.prompts.length > 0) throw new Error("Pi 正在运行，请等待当前回复结束");
      const wasActive = this.active === runtime;
      const path = runtime.session.sessionManager.getSessionFile() ?? null;
      if (runtime.delegated) this.rememberDelegatedStatus(runtime, { clearPending: true });
      this.runtimes.delete(id);
      if (this.selectedByWorkspace.get(runtime.cwd) === runtime) this.selectedByWorkspace.delete(runtime.cwd);
      if (wasActive) this.active = null;
      await this.close(runtime, "quit");
      this.onSessionsChanged();
      return { path, cwd: runtime.cwd, wasActive };
    });
  }
  private isEvictableIdle(runtime: WorkspaceRuntime): boolean {
    const id = runtime.session.sessionManager.getSessionId();
    if (runtime.delegated) {
      if (!runtime.delegated.completedAt) return false;
      if (Date.now() - runtime.delegated.completedAt < DELEGATED_RETENTION_MS) return false;
    }
    return runtime !== this.active
      && !runtime.detached
      && !runtime.closing
      && runtime.session.isIdle
      && !runtime.prompts.sending
      && runtime.prompts.length === 0
      && runtime.interactions.pending(id).length === 0
      // Unpersisted blank sessions exist only in memory; only evict once persisted or empty chats won't lose work.
      && Boolean(runtime.session.sessionManager.getSessionFile());
  }
  private async evictIdleRuntimes(): Promise<void> {
    const idle: Array<[string, WorkspaceRuntime]> = [];
    for (const entry of this.runtimes.entries()) {
      if (this.isEvictableIdle(entry[1])) idle.push(entry);
    }
    const excess = idle.length - this.maxRetainedIdleSessions;
    if (excess <= 0) return;
    const victims = idle.slice(0, excess);
    for (const [id, runtime] of victims) {
      if (runtime.delegated) this.rememberDelegatedStatus(runtime, { clearPending: true });
      this.runtimes.delete(id);
      if (this.selectedByWorkspace.get(runtime.cwd) === runtime) this.selectedByWorkspace.delete(runtime.cwd);
    }
    await Promise.all(victims.map(([, runtime]) => this.close(runtime, "quit")));
  }
  markDefaultsUpdated(runtime?: WorkspaceRuntime): void {
    this.defaultsRevision++;
    if (runtime) runtime.defaultsRevision = this.defaultsRevision;
  }
  private async syncBlankToDefaults(runtime: WorkspaceRuntime): Promise<void> {
    const settings = SettingsManager.create(runtime.cwd, getAgentDir(), { projectTrusted: this.isProjectTrusted(runtime.cwd) });
    const defaultProvider = settings.getDefaultProvider();
    const defaultModelId = settings.getDefaultModel();
    if (defaultProvider && defaultModelId) {
      const current = runtime.session.model;
      if (!current || current.provider !== defaultProvider || current.id !== defaultModelId) {
        const target = runtime.session.modelRuntime.getModel(defaultProvider, defaultModelId);
        if (target) {
          try { await runtime.session.setModel(target); }
          catch { /* Keep existing model if auth is unavailable for the persisted default. */ }
        }
      }
    }
    const activeModel = runtime.session.model;
    const desiredThinking = (activeModel ? settings.getModelThinkingLevel(activeModel.provider, activeModel.id) : undefined)
      ?? settings.getDefaultThinkingLevel();
    if (desiredThinking && runtime.session.thinkingLevel !== desiredThinking) {
      runtime.session.setThinkingLevel(desiredThinking);
    }
    runtime.defaultsRevision = this.defaultsRevision;
  }
  private async activate(runtime: WorkspaceRuntime): Promise<void> {
    this.ensureAvailable();
    if (this.blank(runtime) && runtime.defaultsRevision < this.defaultsRevision) {
      await this.syncBlankToDefaults(runtime);
      this.ensureAvailable();
      if (runtime.closing) return;
    }
    const id = runtime.session.sessionManager.getSessionId();
    // Refresh LRU order so recently visited sessions stay warm.
    if (this.runtimes.has(id)) {
      this.runtimes.delete(id);
      this.runtimes.set(id, runtime);
    }
    this.active = runtime;
    this.selectedByWorkspace.set(runtime.cwd, runtime);
    this.publish({ type: "snapshot", session: this.snapshotOf(runtime) });
    this.onSessionsChanged();
    await this.evictIdleRuntimes();
  }
  private publishFor(runtime: WorkspaceRuntime, event: HostEvent): void {
    if (!this.disposed && this.active === runtime && !runtime.closing) this.publish(event);
  }
  private diagnostic(
    runtime: WorkspaceRuntime,
    pluginId: string,
    stage: string,
    message: string,
    options?: { errorCode?: string; errorId?: string; errorReported?: boolean },
  ) {
    const detail = `plugin=${pluginId} session=${runtime.session.sessionManager.getSessionId()} generation=${runtime.generation} stage=${stage}: ${message}`;
    console.error(detail);
    this.publishFor(runtime, {
      type: "error",
      message: detail,
      errorCode: options?.errorCode ?? "extension_error",
      errorReported: options?.errorReported ?? true,
      ...(options?.errorId ? { errorId: options.errorId } : {}),
      ...runtime.operation,
    });
  }
  private async replace(cwd: string, manager: SessionManager, reason: SessionShutdownEvent["reason"], detachedOwner?: string, delegatedSpec?: DelegatedOpenSpec): Promise<void> {
    const old = this.runtimes.get(manager.getSessionId());
    const trusted = this.isProjectTrusted(cwd);
    const { catalog, resolvedExtensions } = await this.discoverCatalog(cwd, trusted);
    const bus = createEventBus();
    const runtimePaths = await sessionRuntimePaths(cwd, catalog.extensionRoots, trusted, resolvedExtensions);
    const configuredPaths = new Set<string>();
    for (const extPath of runtimePaths.configuredPaths) {
      configuredPaths.add(extPath);
      configuredPaths.add(resolve(extPath));
    }
    const isConfiguredExtension = (extPath: string) => configuredPaths.has(extPath) || configuredPaths.has(resolve(extPath));
    const extraFactories: InlineExtension[] = [
      ...(detachedOwner ? [] : [createGitCoAuthorExtension()]),
      ...(this.hosted ? [this.hosted.adapter.extension(this.hosted.scope(cwd, manager.getSessionId()))] : []),
    ];
    const loadResources = async () => {
      const prepared = await this.extensionCache.prepare(runtimePaths.paths, extraFactories);
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir: getAgentDir(),
        noExtensions: true,
        additionalExtensionPaths: prepared.additionalExtensionPaths,
        eventBus: bus,
        extensionFactories: prepared.extensionFactories,
        extensionsOverride: prepared.extensionsOverride,
      });
      await loader.reload();
      return { loader, prepared };
    };
    let candidate: WorkspaceRuntime | null = null;
    try {
      const [initial, modelRuntime] = await Promise.all([
        loadResources(),
        this.getModelRuntime(cwd, trusted),
      ]);
      let resourceLoader = initial.loader;
      const failedCachedPaths = [
        ...new Set(
          resourceLoader
            .getExtensions()
            .errors.map(item => item.path)
            .filter(extPath => initial.prepared.cachedPaths.has(extPath)),
        ),
      ];
      if (failedCachedPaths.length > 0) {
        await Promise.all(failedCachedPaths.map(extPath => this.extensionCache.markUncacheable(extPath)));
        this.hosted?.adapter.releasePending(manager.getSessionId());
        bus.clear();
        resourceLoader = (await loadResources()).loader;
      }
      const loadErrors = resourceLoader.getExtensions().errors;
      const fatalLoadErrors = loadErrors.filter(item => !isConfiguredExtension(item.path));
      if (fatalLoadErrors.length) throw new Error(fatalLoadErrors.map(item => `${item.path}: ${item.error}`).join("; "));
      for (const item of loadErrors) {
        console.error(`extension=${item.path} session=${manager.getSessionId()} stage=load: ${item.error}`);
      }
      const projection = manager.buildSessionProjection();
      const hasHistory = projection.messages.length > 0;
      const settings = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: trusted });
      const useSettingsDefault = Boolean(settings.getDefaultProvider() && settings.getDefaultModel())
        && (this.defaultsRevision > 0 || this.active !== null);
      const model = hasHistory && projection.model
        ? undefined
        : useSettingsDefault
          ? undefined
          : this.active?.session.model ?? this.fallbackModel();
      const persistedDelegated = delegatedSpec ?? extractDelegatedMetadata(manager.getBranch());
      const isDelegated = Boolean(persistedDelegated);
      const rawCustomTools = typeof this.customTools === "function"
        ? await this.customTools({ delegated: isDelegated })
        : this.customTools;
      const resolvedCustomTools = isDelegated
        ? rawCustomTools.filter(tool => tool.name !== "peer_delegate")
        : rawCustomTools;
      const { session } = await createAgentSession({ cwd, sessionManager: manager, model, modelRuntime, settingsManager: settings, resourceLoader, customTools: resolvedCustomTools });
      const tools = new ToolDiagnostics({ enabled: () => this.telemetry.enabled(), capture: this.reportError, breadcrumb: (category, context) => this.telemetry.breadcrumb(category, context), anonymize: value => this.telemetry.anonymize(value), resolvePluginId: this.telemetry.resolvePluginId });
      const runtime: WorkspaceRuntime = { session, cwd, catalog, bus, generation: ++this.generation, defaultsRevision: this.defaultsRevision, activityId: 0, closing: false, waitController: new AbortController(), interactions: null!, detach: () => {}, releasePaths: runtimePaths.release, tools, timings: new MessageTimingTracker(), streaming: null, prompts: null!,
        detached: detachedOwner ? { owner: detachedOwner, events: [], seq: 0, lastText: "", restoreTools: null } : undefined,
        delegated: delegatedSpec ? {
          fromMachineName: delegatedSpec.fromMachineName,
          ...(delegatedSpec.parentSessionId ? { parentSessionId: delegatedSpec.parentSessionId } : {}),
          hop: 1,
          title: delegatedSpec.title,
          workspaceId: delegatedSpec.workspaceId,
          createdAt: delegatedSpec.createdAt,
          state: "running",
          abortRequested: false,
          lastAssistantText: "",
          summary: "",
          updatedAt: delegatedSpec.createdAt,
        } : undefined };
      runtime.prompts = old?.prompts ?? new EditablePromptQueue(() => {
        const owner = this.runtimes.get(manager.getSessionId()) ?? runtime;
        this.publishFor(owner, { type: "snapshot", session: this.snapshotOf(owner) });
        if (!this.disposed && !owner.closing) this.onSessionsChanged();
      });
      candidate = runtime;
      installModelTransport(session, detail => { runtime.networkDiagnostic = detail; }, () => runtime.operation?.operationId);
      const publish = (event: HostEvent) => this.publishFor(runtime, event);
      const detached = runtime.detached;
      const delegated = runtime.delegated;
      const record = (type: DetachedEvent["type"], text?: string) => {
        if (!detached) return;
        detached.events.push({ seq: ++detached.seq, type, ...(text === undefined ? {} : { text }) });
        if (detached.events.length > MAX_DETACHED_EVENTS) detached.events.splice(0, detached.events.length - MAX_DETACHED_EVENTS);
      };
      runtime.interactions = new WebInteractionHost(bus, request => !runtime.closing && request.sessionId === session.sessionManager.getSessionId() && acceptsInteraction(catalog, request.pluginId), () => {
        if (delegated && !this.disposed && !runtime.closing) this.rememberDelegatedStatus(runtime);
        publish({ type: "snapshot", session: this.snapshotOf(runtime) });
        if (delegated && !this.disposed && !runtime.closing) this.onSessionsChanged();
      });
      let lastStreamAt = 0;
      let lastActivityTextLen = 0;
      const emitAssistantActivity = (fullText: string) => {
        if (!fullText || fullText.length <= lastActivityTextLen) return;
        const sid = session.sessionManager.getSessionId();
        // Emit overlapping 200-char sliding windows (max step 160) so downstream
        // clause splitters never drop characters on bursts > 200 chars while
        // captions still receive a readable recent preview.
        while (lastActivityTextLen < fullText.length) {
          const nextEnd = Math.min(fullText.length, lastActivityTextLen + 160);
          const preview = fullText.slice(Math.max(0, nextEnd - 200), nextEnd);
          lastActivityTextLen = nextEnd;
          if (preview) this.onSessionActivity?.(sid, { type: "assistant_delta", textPreview: preview });
        }
      };
      const offChanged = bus.on(PLUGIN_CHANGED, () => publish({ type: "snapshot", session: this.snapshotOf(runtime) }));
      const offEvents = session.subscribe(event => {
        if (event.type === "turn_start") runtime.timings.onTurnStart();
        if (event.type === "message_start" && event.message.role === "assistant") {
          lastActivityTextLen = 0;
          lastStreamAt = 0;
          runtime.replyAwaitingCommit = undefined;
          runtime.streaming = null;
          runtime.timings.onAssistantStart();
        }
        if (event.type === "message_end" && (event.message.role === "user" || event.message.role === "toolResult")) runtime.timings.onUserOrToolMessageEnd();
        if (event.type === "message_end" && event.message.role === "assistant") {
          lastStreamAt = 0;
          runtime.replyAwaitingCommit = event.message;
          runtime.timings.onAssistantEnd(event.message);
          if (event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
            const blocks = contentBlocks(event.message.content);
            if (blocks.length > 0) {
              runtime.streaming = {
                id: "stream",
                role: "assistant",
                timestamp: new Date(event.message.timestamp).toISOString(),
                blocks,
              };
            }
          }
        }
        if (event.type === "agent_settled") runtime.timings.onSettled();
        if (detached && !runtime.closing) {
          if (event.type === "message_end" && event.message.role === "assistant") {
            if (event.message.stopReason === "error") record("error", event.message.errorMessage ?? "Agent response failed");
            else detached.lastText = event.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
          }
          if (event.type === "agent_settled") record("turn_end", detached.lastText);
        }
        if (delegated && !this.disposed && !runtime.closing) {
          const now = Date.now();
          const nowIso = new Date(now).toISOString();
          if (event.type === "agent_start") {
            delegated.state = "running";
            delegated.abortRequested = false;
            delegated.error = undefined;
            delegated.completedAt = undefined;
            delegated.updatedAt = nowIso;
            this.rememberDelegatedStatus(runtime);
          }
          if (event.type === "message_end" && event.message.role === "assistant") {
            delegated.usage = event.message.usage;
            const text = event.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
            if (delegated.abortRequested || event.message.stopReason === "aborted") {
              delegated.state = "aborted";
              if (text) {
                delegated.lastAssistantText = text;
                delegated.summary = buildDelegatedSummary(text);
              }
              delegated.updatedAt = nowIso;
            } else if (event.message.stopReason === "error") {
              const message = event.message.errorMessage ?? "Agent response failed";
              delegated.state = "failed";
              delegated.error = message;
              delegated.summary = buildDelegatedSummary(message);
              delegated.updatedAt = nowIso;
            } else {
              if (text) {
                delegated.lastAssistantText = text;
                delegated.summary = buildDelegatedSummary(text);
              }
              delegated.updatedAt = nowIso;
            }
            this.rememberDelegatedStatus(runtime);
          }
          if (event.type === "agent_settled") {
            if (delegated.abortRequested) delegated.state = "aborted";
            else if (delegated.state !== "failed" && delegated.state !== "aborted") delegated.state = "done";
            delegated.completedAt = now;
            delegated.updatedAt = nowIso;
            this.rememberDelegatedStatus(runtime);
          }
        }
        if (!this.disposed && !runtime.closing) {
          const sid = session.sessionManager.getSessionId();
          const context: DiagnosticFields = { ...runtime.operation, session: this.telemetry.anonymize(sid), piVersion: VERSION, model: session.model ? `${session.model.provider}/${session.model.id}` : null, thinkingLevel: session.thinkingLevel };
          if (event.type === "agent_start") {
            runtime.activityId++;
            this.telemetry.breadcrumb("agent_start", context);
            this.onSessionActivity?.(sid, { type: "thinking" });
          }
          if (event.type === "tool_execution_start") {
            tools.start(event, context);
            const toolEv = event as { toolName?: string; toolCallId?: string };
            this.onSessionActivity?.(sid, { type: "tool_start", ...(toolEv.toolName ? { toolName: toolEv.toolName } : {}), ...(toolEv.toolCallId ? { toolCallId: toolEv.toolCallId } : {}) });
          }
          if (event.type === "tool_execution_end") {
            tools.end(event, context);
            const toolEv = event as { toolName?: string; toolCallId?: string };
            this.onSessionActivity?.(sid, { type: "tool_end", ...(toolEv.toolName ? { toolName: toolEv.toolName } : {}), ...(toolEv.toolCallId ? { toolCallId: toolEv.toolCallId } : {}) });
          }
          if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
            runtime.agentErrorReported = true;
            const network = runtime.networkDiagnostic;
            const errorId = this.reportError(new Error("Agent response failed"), { ...runtime.operation, stage: "agent", code: "agent_failed", level: "warning", piVersion: VERSION,
              ...(network ? { networkKind: network.kind, networkStage: network.stage, causeCodes: network.causes.flatMap(cause => cause.code ? [cause.code] : []).join(","), requestId: network.requestId } : {}) }) ?? network?.errorId;
            publish({ type: "error", message: event.message.errorMessage ?? "Agent response failed", errorCode: "unexpected_error", errorId, errorReported: true, inTranscript: true, ...runtime.operation });
            this.onSessionActivity?.(sid, { type: "error", errorCode: "agent_failed" });
          }
          if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason !== "error") {
            const fullText = event.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join(" ");
            emitAssistantActivity(fullText);
          }
          if (event.type === "message_end" && event.message.role === "toolResult") tools.message(event.message, context);
          if (event.type === "agent_settled") {
            this.telemetry.breadcrumb("agent_end", context);
            tools.clear();
            runtime.operation = undefined;
            this.onSessionActivity?.(sid, { type: "idle" });
          }
        }
        if (event.type === "message_update" && event.message.role === "assistant") {
          const now = Date.now();
          // Skip redundant O(N) block projection & token estimation between 60ms stream frames,
          // while always projecting the first delta (lastStreamAt === 0) immediately for accurate TTFT.
          if (lastStreamAt === 0 || now - lastStreamAt >= 60) {
            const blocks = contentBlocks(event.message.content);
            const liveTokPerSec = runtime.timings.onAssistantUpdate(blocks);
            runtime.streaming = {
              id: "stream",
              role: "assistant",
              timestamp: new Date(event.message.timestamp).toISOString(),
              blocks,
              ...(liveTokPerSec === undefined ? {} : { liveTokPerSec }),
            };
            lastStreamAt = now;
            publish({ type: "stream", message: runtime.streaming });
            const fullText = blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join(" ");
            emitAssistantActivity(fullText);
          }
        }
        if (event.type === "agent_settled") {
          runtime.replyAwaitingCommit = undefined;
          runtime.streaming = null;
          this.scheduleQueued(runtime);
        }
        if ((event.type === "tool_execution_start" && runtime.replyAwaitingCommit)
          || ["message_end", "agent_start", "agent_settled", "turn_end", "session_info_changed", "entry_appended", "queue_update"].includes(event.type)) {
          publish({ type: "snapshot", session: this.snapshotOf(runtime) });
          if (!this.disposed && !runtime.closing && ["message_end", "agent_start", "agent_settled", "session_info_changed"].includes(event.type)) this.onSessionsChanged();
        }
      });
      runtime.detach = () => { offChanged(); offEvents(); };
      runtime.releaseHosted = this.hosted?.adapter.attach(session);
      const startupErrors: string[] = [];
      let initializing = true;
      await session.bindExtensions({ mode: "print", shutdownHandler: () => {}, onError: error => {
        const matchedPlugin = catalog.plugins.find(plugin => isPathInside(plugin.root, error.extensionPath));
        const isInlineHostExtension = error.extensionPath.startsWith("<inline:");
        const stage = error.event ?? "runtime";
        if (initializing && !isConfiguredExtension(error.extensionPath)) startupErrors.push(error.error);
        this.telemetry.breadcrumb("extension_error", {
          ...runtime.operation,
          stage,
          code: "extension_error",
          ...(matchedPlugin ? { pluginId: matchedPlugin.id } : {}),
        });
        let errorId: string | undefined;
        if (isInlineHostExtension) {
          const cause = new Error(`Host extension error (${stage})`);
          if (error.stack) cause.stack = `${cause.name}: ${cause.message}\n${error.stack.split("\n").slice(1).join("\n")}`;
          errorId = this.reportError(cause, { ...runtime.operation, stage: "extension", code: "extension_error", piVersion: VERSION });
        } else if (matchedPlugin) {
          const cause = new Error(`Plugin extension error (${stage})`);
          if (error.stack) cause.stack = `${cause.name}: ${cause.message}\n${error.stack.split("\n").slice(1).join("\n")}`;
          errorId = this.reportError(cause, { ...runtime.operation, stage: "extension", pluginId: matchedPlugin.id, code: "extension_error", level: "warning", piVersion: VERSION });
        }
        this.diagnostic(runtime, matchedPlugin?.id ?? error.extensionPath, stage, error.error, {
          errorCode: "extension_error",
          errorId,
          errorReported: true,
        });
      } });
      initializing = false;
      if (startupErrors.length) throw new Error(startupErrors.join("; "));
      this.ensureAvailable();
      if (old && (!old.session.isIdle || old.prompts.sending)) throw new Error("Pi 正在运行，请等待当前回复结束");
      if (old) await this.close(old, reason);
      if (this.disposed) throw new Error("工作区服务已关闭");
      if (runtime.detached) {
        runtime.detached.restoreTools = session.getActiveToolNames();
        session.setActiveToolsByName(READ_ONLY_TOOLS);
      }
      if (isDelegated) {
        const activeTools = session.getActiveToolNames();
        if (activeTools.includes("peer_delegate")) {
          session.setActiveToolsByName(activeTools.filter(name => name !== "peer_delegate"));
        }
      }
      this.runtimes.set(session.sessionManager.getSessionId(), runtime);
      if (runtime.delegated) this.rememberDelegatedStatus(runtime);
      candidate = null;
      if (runtime.detached || runtime.delegated) this.onSessionsChanged(); else await this.activate(runtime);
    } catch (error) {
      this.hosted?.adapter.releasePending(manager.getSessionId());
      if (candidate) await this.close(candidate, "quit"); else { bus.clear(); await runtimePaths.release(); }
      throw error;
    }
  }
  private async close(runtime: WorkspaceRuntime, reason: SessionShutdownEvent["reason"]): Promise<void> {
    if (runtime.closing) return;
    runtime.closing = true;
    try { this.onSessionClosed?.(runtime.session.sessionManager.getSessionId()); } catch { /* ignore */ }
    runtime.tools.clear();
    runtime.waitController.abort();
    runtime.interactions.dispose();
    await closeAgentSession(runtime.session, reason, message => this.diagnostic(runtime, "host", "shutdown", message), 5_000, () => { runtime.detach(); runtime.bus.clear(); });
    runtime.releaseHosted?.();
    await runtime.releasePaths();
  }
  private snapshotOf(runtime: WorkspaceRuntime): SessionView {
    const { session, cwd, catalog } = runtime;
    const branch = session.sessionManager.getBranch();
    // message_end precedes persistence. Retire the live copy in the snapshot
    // that actually has the replacement, never in a separate stream event.
    if (runtime.replyAwaitingCommit && isAssistantReplyCommitted(branch, runtime.replyAwaitingCommit)) {
      runtime.replyAwaitingCommit = undefined;
      runtime.streaming = null;
    }
    const messages: ViewMessage[] = [];
    for (const entry of branch) {
      const message = projectEntry(entry);
      if (message) messages.push(entry.type === "message" ? attachMessageTiming(message, runtime.timings.get(entry.message)) : message);
    }
    return {
      schemaVersion: 1, sessionId: session.sessionManager.getSessionId(), cwd,
      name: sessionTitle(session.sessionManager.getSessionName(), messages),
      model: session.model ? `${session.model.provider}/${session.model.id}` : null,
      thinkingLevel: session.thinkingLevel, thinkingLevels: session.getAvailableThinkingLevels(), idle: session.isIdle && !runtime.prompts.sending,
      activityId: runtime.activityId,
      paused: sessionPaused(branch),
      promptQueue: { steering: [...session.getSteeringMessages()], followUp: [...session.getFollowUpMessages()] },
      queuedPrompts: runtime.prompts.view(),
      contextUsage: session.getContextUsage() ?? null, messages,
      streaming: runtime.streaming,
      interactions: runtime.interactions.pending(session.sessionManager.getSessionId()),
      pluginEntries: projectPluginEntries(branch, catalog.ids()),
    };
  }
  sessionMeta(): SessionMeta {
    if (!this.active) throw new Error("没有活动工作区会话");
    return {
      sessionId: this.active.session.sessionManager.getSessionId(),
      cwd: this.active.cwd,
      idle: this.active.session.isIdle && !this.active.prompts.sending,
    };
  }
  snapshot(): SessionView {
    if (!this.active) throw new Error("没有活动工作区会话");
    return this.snapshotOf(this.active);
  }
  sessionTree(): SessionTreeView {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing) throw new Error("没有活动工作区会话");
    const manager = runtime.session.sessionManager;
    return projectSessionTree(manager.getSessionId(), manager.getTree(), manager.getLeafId(), {
      canNavigate: true,
      canAbortSummary: true,
    });
  }
  async navigateTree(request: SessionTreeNavigateRequest): Promise<SessionTreeNavigateResult> {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing) throw new Error("Pi 会话不可用");
    if (runtime.prompts.sending || runtime.prompts.length > 0) throw new Error("当前有待发送队列，请先处理队列后再切换分支");
    const session = runtime.session;
    const manager = session.sessionManager;
    if (!manager.getEntry(request.targetId)) throw new Error("目标节点不存在");
    if (request.targetId === manager.getLeafId()) return { cancelled: false };
    if (!session.isIdle) {
      runtime.tools.cancel();
      await session.abort();
      runtime.streaming = null;
      this.publishFor(runtime, { type: "stream", message: null });
    }
    if (session.isCompacting) throw new Error("请等待当前压缩或分支导航完成后再操作");
    const result = await session.navigateTree(request.targetId, {
      summarize: request.summarize,
      customInstructions: request.customInstructions,
      replaceInstructions: request.replaceInstructions,
      label: request.label,
    });
    if (this.active === runtime && !runtime.closing) {
      this.publishFor(runtime, { type: "snapshot", session: this.snapshotOf(runtime) });
      this.onSessionsChanged();
    }
    return {
      cancelled: result.cancelled,
      ...(result.aborted ? { aborted: true } : {}),
      ...(result.editorText !== undefined ? { editorText: result.editorText } : {}),
      ...(result.summaryEntry ? { summaryEntryId: result.summaryEntry.id } : {}),
    };
  }
  abortBranchSummary(): void {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing) return;
    runtime.session.abortBranchSummary();
  }
  setEntryLabel(entryId: string, label: string | undefined): SessionTreeView {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing) throw new Error("Pi 会话不可用");
    const manager = runtime.session.sessionManager;
    if (!manager.getEntry(entryId)) throw new Error("目标节点不存在");
    manager.appendLabelChange(entryId, label);
    return this.sessionTree();
  }
  async invokePluginAction(request: ActionRequest): Promise<unknown> {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing || request.sessionId !== runtime.session.sessionManager.getSessionId()) throw new Error("会话已切换");
    if (!runtime.catalog.has(request.pluginId)) throw new Error("插件未启用");
    const runner = runtime.session.extensionRunner;
    const value = await invokeWebAction(runtime.bus, request, 15_000, runtime.waitController.signal);
    if (this.active !== runtime || runtime.closing || runner !== runtime.session.extensionRunner) throw new Error("会话运行实例已切换");
    this.publish({ type: "snapshot", session: this.snapshot() });
    return value;
  }
  /** Builtin tools ask the user through the session's own interaction host, active or retained. */
  requestInteraction(request: WebInteraction, signal?: AbortSignal): Promise<unknown> {
    const runtime = this.runtimes.get(request.sessionId);
    if (this.disposed || !runtime || runtime.closing) return Promise.reject(new Error("会话不可用"));
    return requestWebInteraction(runtime.bus, request, signal);
  }
  resolveInteraction(sessionId: string, pluginId: string, requestId: string, value: unknown): void {
    if (this.disposed) throw new Error("Interaction host unavailable");
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || runtime.closing) throw new InteractionAlreadyResolvedError();
    const pending = runtime.interactions.pending(sessionId);
    if (!pending.some(request => request.requestId === requestId && request.pluginId === pluginId)) {
      throw new InteractionAlreadyResolvedError();
    }
    runtime.interactions.resolve(sessionId, pluginId, requestId, value);
  }

  async send(text: string, images: Array<{ type: "image"; data: string; mimeType: string }> = [], correlation?: ErrorCorrelation, delivery?: PromptDelivery): Promise<void> {
    if (this.disposed || !this.session || this.active?.closing) throw new Error("Pi 会话不可用");
    const runtime = this.active!;
    assertPromptDelivery({
      idle: runtime.session.isIdle && !runtime.prompts.sending,
      interactions: runtime.interactions.pending(runtime.session.sessionManager.getSessionId()),
    }, text, delivery);
    if (delivery === "followUp" && (!runtime.session.isIdle || runtime.prompts.length > 0)) {
      runtime.prompts.enqueue(text, images, correlation);
      this.scheduleQueued(runtime);
      return;
    }
    if (runtime.session.isIdle && runtime.prompts.sending) throw new PromptQueueError("队列正在发送，请稍后重试");
    await this.prompt(runtime, text, images, correlation, delivery);
  }

  private async prompt(runtime: WorkspaceRuntime, text: string, images: Array<{ type: "image"; data: string; mimeType: string }>, correlation?: ErrorCorrelation, delivery?: PromptDelivery): Promise<void> {
    if (this.disposed || runtime.closing) throw new Error("Pi 会话不可用");
    assertModelAdmission(() => this.hosted?.adapter.assertAdmission(), correlation, this.reportError);
    assertPromptDelivery({
      idle: runtime.session.isIdle,
      interactions: runtime.interactions.pending(runtime.session.sessionManager.getSessionId()),
    }, text, delivery);
    // Acknowledge after Pi validates the model and credentials, while the
    // model response continues through the session event stream.
    const active = runtime.session;
    const starting = active.isIdle;
    if (starting) { runtime.operation = correlation; runtime.agentErrorReported = false; runtime.networkDiagnostic = undefined; }
    this.telemetry.breadcrumb("send", { ...correlation, piVersion: VERSION });
    let accepted = false;
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const preflight = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void active.prompt(text, { images, streamingBehavior: delivery, preflightResult: (ok) => {
      if (ok) { accepted = true; resolve(); }
    } }).then(() => { if (!accepted) resolve(); }).catch((cause: unknown) => {
      if (!accepted) reject(cause);
      else if (!this.disposed && !runtime.closing && !runtime.agentErrorReported) {
        const errorId = this.reportError(opaqueError(cause, "Agent response failed"), { ...correlation, stage: "agent", code: "agent_failed", piVersion: VERSION });
        this.publishFor(runtime, { type: "error", message: cause instanceof Error ? cause.message : "Pi 请求失败", errorCode: "unexpected_error", errorId, ...correlation });
      }
    });
    try { await preflight; } catch (cause) { if (starting) runtime.operation = undefined; throw cause; }
  }

  private queueReady(runtime: WorkspaceRuntime): boolean {
    return !this.hosted?.adapter.isFrozen && !this.disposed && !runtime.closing && runtime.session.isIdle && !runtime.agentErrorReported
      && !sessionPaused(runtime.session.sessionManager.getBranch())
      && runtime.interactions.pending(runtime.session.sessionManager.getSessionId()).length === 0;
  }
  private scheduleQueued(runtime: WorkspaceRuntime): void {
    runtime.prompts.schedule(() => this.queueReady(runtime), (text, images, correlation) => this.prompt(runtime, text, images, correlation));
  }
  async updateQueuedPrompt(id: string, revision: number, action: QueuedPromptAction): Promise<void> {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing) throw new Error("会话已切换");
    if (action.kind === "steer" && runtime.session.isIdle) throw new PromptQueueError("当前没有可引导的执行，请先继续或发送任务");
    await runtime.prompts.update(id, revision, action, (text, images, correlation) => this.prompt(runtime, text, images, correlation, "steer"));
  }

  async stop(): Promise<void> {
    const runtime = this.active;
    if (!runtime || runtime.session.isIdle && !runtime.prompts.sending) return;
    runtime.tools.cancel();
    this.telemetry.breadcrumb("cancel", { ...runtime.operation });
    runtime.session.sessionManager.appendCustomEntry(PAUSED_ENTRY);
    await runtime.session.abort();
    if (this.active === runtime && !runtime.closing) this.publish({ type: 'snapshot', session: this.snapshotOf(runtime) });
  }

  async resume(correlation?: ErrorCorrelation): Promise<void> {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing) throw new Error('Pi 会话不可用');
    assertModelAdmission(() => this.hosted?.adapter.assertAdmission(), correlation, this.reportError);
    const session = runtime.session;
    if (!session.isIdle) throw new Error('Pi 正在运行，请等待当前回复结束');
    if (!sessionPaused(session.sessionManager.getBranch())) throw new Error('当前会话没有暂停的任务');
    if (!session.model) throw new Error('请先选择模型');
    const authenticated = session.modelRuntime.hasConfiguredAuth(session.model.provider)
      || await session.modelRuntime.checkAuth(session.model.provider) !== undefined;
    if (!authenticated) throw new Error('请先连接当前模型');
    if (this.active !== runtime || runtime.closing) throw new Error('会话已切换');
    if (!session.isIdle) throw new Error('Pi 正在运行，请等待当前回复结束');
    if (!sessionPaused(session.sessionManager.getBranch())) throw new Error('当前会话没有暂停的任务');
    const message = resumeMessage(this.snapshotOf(runtime).messages);
    runtime.operation = correlation;
    runtime.agentErrorReported = false;
    this.telemetry.breadcrumb("resume", { ...correlation });
    void session.sendCustomMessage(message, { triggerTurn: true }).catch(cause => {
      if (!this.disposed && !runtime.closing && !runtime.agentErrorReported) {
        const errorId = this.reportError(opaqueError(cause, "Agent resume failed"), { ...correlation, stage: "agent", code: "agent_failed" });
        this.publishFor(runtime, { type: "error", message: cause instanceof Error ? cause.message : "继续失败", errorCode: "unexpected_error", errorId, ...correlation });
      }
    });
  }

  async models(): Promise<Array<{ provider: string; providerName?: string; id: string; name: string }>> {
    const runtime = this.active;
    if (!runtime) return [];
    const available = await runtime.session.modelRuntime.getAvailable();
    const freshSettings = SettingsManager.create(runtime.cwd, getAgentDir(), { projectTrusted: this.isProjectTrusted(runtime.cwd) });
    const enabledPatterns = freshSettings.getEnabledModels();
    const filtered = filterEnabledModels(available, enabledPatterns);
    return filtered.map((model) => ({
      provider: model.provider,
      providerName: runtime.session.modelRuntime.getProvider(model.provider)?.name ?? model.provider,
      id: model.id,
      name: model.name,
    }));
  }

  async setModel(provider: string, id: string): Promise<void> {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing || !runtime.session.isIdle || runtime.prompts.sending) throw new Error("Pi 正在运行，请等待当前回复结束");
    const model = runtime.session.modelRuntime.getModel(provider, id);
    if (!model) throw new Error("模型不可用");
    await runtime.session.setModel(model, { persist: true });
    const freshSettings = SettingsManager.create(runtime.cwd, getAgentDir(), { projectTrusted: this.isProjectTrusted(runtime.cwd) });
    const desiredThinking = freshSettings.getModelThinkingLevel(model.provider, model.id) ?? freshSettings.getDefaultThinkingLevel();
    if (desiredThinking && runtime.session.thinkingLevel !== desiredThinking) {
      runtime.session.setThinkingLevel(desiredThinking);
    }
    await runtime.session.settingsManager.flush();
    this.markDefaultsUpdated(runtime);
    this.publishFor(runtime, { type: "snapshot", session: this.snapshotOf(runtime) });
  }

  async setThinkingLevel(level: string): Promise<void> {
    const runtime = this.active;
    if (this.disposed || !runtime || runtime.closing || !runtime.session.isIdle || runtime.prompts.sending) throw new Error("Pi 正在运行，请等待当前回复结束");
    const available = runtime.session.getAvailableThinkingLevels();
    if (!available.includes(level as typeof runtime.session.thinkingLevel)) throw new Error("当前模型不支持此推理强度");
    const typed = level as typeof runtime.session.thinkingLevel;
    runtime.session.setThinkingLevel(typed, { persist: true });
    const model = runtime.session.model;
    if (model) {
      const freshSettings = SettingsManager.create(runtime.cwd, getAgentDir(), { projectTrusted: this.isProjectTrusted(runtime.cwd) });
      if (freshSettings.getModelThinkingLevel(model.provider, model.id) !== undefined || runtime.session.settingsManager.getModelThinkingLevel(model.provider, model.id) !== undefined) {
        runtime.session.settingsManager.setModelThinkingLevel(model.provider, model.id, typed);
      }
    }
    await runtime.session.settingsManager.flush();
    this.markDefaultsUpdated(runtime);
    this.publishFor(runtime, { type: "snapshot", session: this.snapshotOf(runtime) });
  }

  private delegatedStatusOf(runtime: WorkspaceRuntime, options?: { clearPending?: boolean }): DelegatedStatusRecord {
    const d = runtime.delegated!;
    const sessionId = runtime.session.sessionManager.getSessionId();
    const pendingApprovals = options?.clearPending ? [] : filterRemotePendingInteractions(runtime.interactions.pending(sessionId));
    const state: PeerDelegatedSessionState = d.state === "running" && !d.completedAt && pendingApprovals.length > 0
      ? "awaiting_approval"
      : d.state;
    return {
      sessionId,
      ...(d.workspaceId ? { workspaceId: d.workspaceId } : {}),
      workspacePath: runtime.cwd,
      title: d.title,
      state,
      summary: d.summary,
      ...(d.lastAssistantText ? { lastAssistantText: d.lastAssistantText } : {}),
      pendingApprovals,
      ...(d.usage !== undefined ? { usage: d.usage } : {}),
      updatedAt: d.updatedAt,
      ...(d.error !== undefined ? { error: d.error } : {}),
    };
  }
  private rememberDelegatedStatus(runtime: WorkspaceRuntime, options?: { clearPending?: boolean }): void {
    const d = runtime.delegated;
    if (!d || this.disposed) return;
    const now = Date.now();
    for (const [id, entry] of this.recentDelegations.entries()) {
      if (entry.expiresAt <= now) this.recentDelegations.delete(id);
    }
    const sessionId = runtime.session.sessionManager.getSessionId();
    const expiresAt = (d.completedAt ?? now) + DELEGATED_RETENTION_MS;
    if (expiresAt <= now) {
      this.recentDelegations.delete(sessionId);
      return;
    }
    this.recentDelegations.delete(sessionId);
    this.recentDelegations.set(sessionId, { record: this.delegatedStatusOf(runtime, options), expiresAt });
    while (this.recentDelegations.size > MAX_RECENT_DELEGATIONS) {
      const oldest = this.recentDelegations.keys().next().value;
      if (oldest === undefined) break;
      this.recentDelegations.delete(oldest);
    }
  }
  /** Open a background peer-delegated session (`hop <= 1`, normal tools active) without changing the foreground selection. */
  openDelegated(cwd: string, options: OpenDelegatedOptions): Promise<DelegatedOpenResult> {
    return this.queue.run(async () => {
      this.ensureAvailable();
      const canonical = await requireWorkspaceDirectory(cwd);
      const manager = SessionManager.create(canonical);
      const title = formatDelegatedTitle(options.title?.trim() || options.prompt.slice(0, 60));
      const createdAt = new Date().toISOString();
      const workspaceId = options.workspaceId ?? "";
      manager.appendCustomEntry(DELEGATED_ENTRY_TYPE, {
        fromMachineName: options.fromMachineName,
        ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
        hop: 1,
        title,
        workspaceId,
        createdAt,
      });
      const spec: DelegatedOpenSpec = {
        fromMachineName: options.fromMachineName,
        ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
        title,
        workspaceId,
        createdAt,
      };
      await this.replace(canonical, manager, "new", undefined, spec);
      const sessionId = manager.getSessionId();
      const runtime = this.runtimes.get(sessionId)!;
      try {
        runtime.session.setSessionName(title);
        if (options.model) {
          const slash = options.model.indexOf("/");
          if (slash > 0 && slash < options.model.length - 1) {
            const target = runtime.session.modelRuntime.getModel(options.model.slice(0, slash), options.model.slice(slash + 1));
            if (target) await runtime.session.setModel(target);
          }
        }
        const prompt = options.prompt.trim();
        if (prompt) {
          await this.prompt(runtime, prompt, []);
        } else {
          const now = Date.now();
          runtime.delegated!.state = "done";
          runtime.delegated!.completedAt = now;
          runtime.delegated!.updatedAt = new Date(now).toISOString();
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const now = Date.now();
        const d = runtime.delegated!;
        d.state = "failed";
        d.error = message;
        d.summary = buildDelegatedSummary(message);
        d.completedAt = now;
        d.updatedAt = new Date(now).toISOString();
        if (!this.disposed) this.rememberDelegatedStatus(runtime, { clearPending: true });
        this.runtimes.delete(sessionId);
        if (this.selectedByWorkspace.get(runtime.cwd) === runtime) this.selectedByWorkspace.delete(runtime.cwd);
        await this.close(runtime, "quit");
        if (!this.disposed) this.onSessionsChanged();
        throw error;
      }
      this.rememberDelegatedStatus(runtime);
      this.onSessionsChanged();
      const status = this.delegatedStatusOf(runtime).state;
      return { sessionId, workspaceId, workspacePath: canonical, title, status, createdAt };
    });
  }
  delegatedSessionStatus(sessionId: string): DelegatedStatusRecord | null {
    const runtime = this.runtimes.get(sessionId);
    if (runtime?.delegated) return this.delegatedStatusOf(runtime);
    const cached = this.recentDelegations.get(sessionId);
    if (!cached) return null;
    if (cached.expiresAt <= Date.now()) {
      this.recentDelegations.delete(sessionId);
      return null;
    }
    return cached.record;
  }
  async abortDelegated(sessionId: string): Promise<{ ok: true; state: PeerDelegatedSessionState } | null> {
    const runtime = this.runtimes.get(sessionId);
    if (this.disposed || !runtime || runtime.closing || !runtime.delegated) return null;
    const d = runtime.delegated;
    if (d.state === "done" || d.state === "failed" || d.state === "aborted") {
      return { ok: true, state: d.state };
    }
    d.abortRequested = true;
    d.state = "aborted";
    const now = Date.now();
    d.completedAt = now;
    d.updatedAt = new Date(now).toISOString();
    runtime.tools.cancel();
    this.rememberDelegatedStatus(runtime, { clearPending: true });
    await runtime.session.abort();
    if (!this.disposed && !runtime.closing) {
      d.state = "aborted";
      d.completedAt ??= Date.now();
      d.updatedAt = new Date().toISOString();
      this.rememberDelegatedStatus(runtime, { clearPending: true });
      this.onSessionsChanged();
    }
    return { ok: true, state: "aborted" };
  }

  /** Plugin-owned sessions: created read-only, never activated (the user's view is untouched), listed like any retained session. */
  createDetached(path: string, owner: string, title: string): Promise<string> {
    return this.queue.run(async () => {
      this.ensureAvailable();
      const canonical = await requireWorkspaceDirectory(path);
      const manager = SessionManager.create(canonical);
      await this.replace(canonical, manager, "new", owner);
      const runtime = this.runtimes.get(manager.getSessionId())!;
      runtime.session.setSessionName(title);
      return manager.getSessionId();
    });
  }
  private detachedRuntime(id: string): WorkspaceRuntime | null {
    const runtime = this.runtimes.get(id);
    return !this.disposed && runtime?.detached && !runtime.closing ? runtime : null;
  }
  detachedOwner(id: string): string | null { return this.detachedRuntime(id)?.detached?.owner ?? null; }
  detachedCount(owner: string): number { return [...this.runtimes.values()].filter(r => r.detached?.owner === owner && !r.closing).length; }
  /** `execute` restores the tools the session had before it was restricted; it is the caller's job to have authorized that. */
  async sendDetached(id: string, text: string, execute: boolean): Promise<void> {
    const runtime = this.detachedRuntime(id);
    if (!runtime) throw new Error("Pi 会话不可用");
    if (execute && runtime.detached!.restoreTools) { runtime.session.setActiveToolsByName(runtime.detached!.restoreTools); runtime.detached!.restoreTools = null; }
    if (!runtime.session.isIdle || runtime.prompts.length > 0) { runtime.prompts.enqueue(text, [], undefined); this.scheduleQueued(runtime); return; }
    await this.prompt(runtime, text, []);
  }
  async abortDetached(id: string): Promise<void> { await this.detachedRuntime(id)?.session.abort(); }
  /** Close and forget; frees the owner's quota. */
  releaseDetached(id: string): Promise<void> {
    return this.queue.run(async () => {
      const runtime = this.detachedRuntime(id);
      if (!runtime) return;
      this.runtimes.delete(id);
      if (this.active === runtime) this.active = null;
      await this.close(runtime, "quit");
      this.onSessionsChanged();
    });
  }
  detachedEvents(id: string, after: number): { events: DetachedEvent[]; next: number } {
    const d = this.detachedRuntime(id)?.detached;
    if (!d) throw new Error("Pi 会话不可用");
    return { events: d.events.filter(e => e.seq > after), next: d.seq };
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.offHosted?.();
    // disposed stops publication immediately, before queued cleanup starts.
    return this.queue.run(async () => {
      const runtimes = [...this.runtimes.values()];
      this.active = null;
      this.runtimes.clear();
      this.selectedByWorkspace.clear();
      this.recentDelegations.clear();
      this.modelRuntimes.clear();
      this.globalCatalogCache.clear();
      this.extensionCache.clear();
      await Promise.all(runtimes.map(runtime => this.close(runtime, "quit")));
    });
  }
}
