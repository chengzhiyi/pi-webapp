import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { hostname } from "node:os";
import { readFileSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DefaultPackageManager, getAgentDir, ModelRuntime, SessionManager, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, type AssistantMessage, type AuthInteraction } from "@earendil-works/pi-ai";
import { startBridge, type Bridge, type BridgeHost, type ConfigChange, type ConfigView, type WorkspaceListView, type WorkspaceSessionView } from "../transport/bridge.ts";
import { contentBlocks, isAssistantReplyCommitted, projectSession, sessionTitleFromPrompt, sessionSummaryFromBranch, PAUSED_ENTRY, type SessionMeta, type ViewMessage } from "../sessions/view.ts";
import { MessageTimingTracker } from "../sessions/message-timing.ts";
import { projectSessionTree } from "../sessions/tree.ts";
import { WorkspaceRegistry, workspaceRegistryPath, scratchWorkspacePath, ensureScratchWorkspaceDirectory, workspaceDirectory, requireWorkspaceDirectory, WorkspaceUnavailableError } from "../workspaces/workspaces.ts";
import { InteractionAlreadyResolvedError, WorkspaceSessions } from "../sessions/workspace-sessions.ts";
import { SideChatManager } from "../sessions/side-chat.ts";
import { applyGitCoAuthorGuideline } from "../sessions/git-coauthor.ts";
import { listAllSessions } from "../sessions/session-index.ts";
import { sessionsForWorkspace } from "../sessions/sessions-for-workspace.ts";
import { moveSessionToTrash, sessionTrashDirectory } from "../sessions/session-trash.ts";
import { identifySubagentSessions, readSubagentMessages } from "../sessions/subagent-sessions.ts";
import { buildResourceInventory } from "../plugins/registry/config-inventory.ts";
import { preferBrowserLogin, type LoginMethod } from "../models/provider-login.ts";
import { addCustomProvider, type CustomProviderInput } from "../models/custom-provider.ts";
import { filterEnabledModels, getProviderModels, syncNewProviderEnabledModels, updateProviderModel, type ModelChange } from "../models/provider-model-config.ts";
import { openWebPage } from "../updates/open-web-page.ts";
import { SelfUpdater } from "../updates/self-update.ts";
import { createHash, randomUUID } from "node:crypto";
import { HostedPluginIntegration } from "../plugins/hosted/lifecycle/integration.ts";
import { legacyCheckpointLoader } from "../plugins/hosted/lifecycle/legacy-checkpoints.ts";
import { hostedCapabilities } from "../plugins/hosted/capabilities/bootstrap.ts";
import type { ExecuteApprovals } from "../plugins/hosted/capabilities/execute-approvals.ts";
import type { HostedPluginPolicy } from "../plugins/hosted/catalog/plugin-policies.ts";
import { HostedPluginError } from "../plugins/hosted/runtime/errors.ts";
import type { WorkflowJobService } from "../assets/workflow-job-service.ts";
import { defaultPeerAdapterDiscoveryPath, PeerAdapterClient } from "../peers/peer-adapter-client.ts";
import { FleetCoordinator } from "../peers/fleet-coordinator.ts";
import { PeerHostDelegationService } from "../peers/peer-host-delegation.ts";
import { buildPeerHostSnapshot, executeApprovalToPeerApproval, filterRemotePendingInteractions } from "../peers/peer-host-snapshot.ts";
import { HostedDevSources, hostedDevConfigPath, hostedDevStatusPath } from "../plugins/hosted/lifecycle/dev-plugins.ts";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS } from "../plugins/hosted/catalog/official-catalog.ts";
import { invokeWebAction, requestWebInteraction, WebInteractionHost, PLUGIN_CHANGED, type WebInteraction } from "@chengzhiyi/pi-web-protocol";
import { builtinAgentTools, createHubPeerAccessPolicy, hashWorkspaceInputFile, PeerTrustStore, type BuiltinToolHost } from "#builtin/server.ts";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import { acceptsInteraction } from "../plugins/registry/interaction-plugins.ts";
import { WebPluginCatalog } from "../plugins/registry/web-plugins.ts";
import { LifecycleQueue } from "../sessions/lifecycle.ts";
import { resumeMessage } from "../sessions/execution-control.ts";
import { assertPromptDelivery } from "../sessions/prompt-delivery.ts";
import { EditablePromptQueue, PromptQueueError, type PromptImages } from "../sessions/editable-prompt-queue.ts";
import type { ErrorCorrelation } from "#contracts/telemetry.ts";
import { NodeTelemetry } from "#platform/telemetry/telemetry.ts";
import { buildId } from "#contracts/build-info.ts";
import { ToolDiagnostics } from "#platform/telemetry/tool-diagnostics.ts";
import { assertModelAdmission } from "../models/model-transport.ts";
import { localFileKey, localFilePlatform } from "#shared/security/local-file-grant.mjs";
import { findUnrecognizedPiWebappEnvVars, formatUnrecognizedPiWebappEnvWarning } from "#shared/runtime/env-vars.mjs";
export { verifyDisabledTelemetryRelease } from "#platform/telemetry/diagnostics-verification.ts";

// The installed bundle and source checkout have different directory depths.
const hostModuleFile = fileURLToPath(import.meta.url);
const hostAdapterFile = import.meta.url.endsWith("/pi-host.ts") ? resolve(dirname(hostModuleFile), "../../adapters/pi/extension.ts") : null;
const webRoot = resolve(dirname(hostModuleFile), import.meta.url.endsWith("/pi-host.ts") ? "../../../web/dist" : "../web/dist");
const WEB_COMMAND_DESCRIPTION = "Open the current Pi session in a local web interface";
const WEB_PREPARE_STOP_DESCRIPTION = "Save hosted plugin views and release runtime ownership before stopping";
const WEB_DEV_RELOAD_DESCRIPTION = "Reload local pi-webapp plugins during development";
const INTERNAL_WEB_COMMANDS = new Map<string, string>([
  ["web", WEB_COMMAND_DESCRIPTION],
  ["web-prepare-stop", WEB_PREPARE_STOP_DESCRIPTION],
  ["web-dev-reload", WEB_DEV_RELOAD_DESCRIPTION],
]);
const REFRESH_COMMAND_CONTEXT_PATTERN = /^refresh-ctx-[a-f0-9-]{36}$/;
// Keep reload state for this copy; an installed older copy must not close it.
const stateKey = Symbol.for(`pi-web.bridge-state:${import.meta.url}`);

interface PendingCommandContextRequest {
  generation: number;
  resolve: (ctx: ExtensionCommandContext | null) => void;
}

interface PendingCommandContextRefresh {
  generation: number;
  promise: Promise<ExtensionCommandContext | null>;
}

interface SharedState {
  bridge: Bridge | null;
  current: ExtensionContext | null;
  commandContext: ExtensionCommandContext | null;
  pendingCommandContexts: Map<string, PendingCommandContextRequest>;
  commandContextRefresh: PendingCommandContextRefresh | null;
  warmupTimer: ReturnType<typeof setTimeout> | null;
  pi: ExtensionAPI | null;
  replacementContext: ExtensionCommandContext & { sendUserMessage(content: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>, options?: { expandPromptTemplates?: boolean; deliverAs?: "steer" | "followUp" }): Promise<void> } | null;
  replacementSessionId: string | null;
  lastStreamAt: number;
  tuiStreaming: ViewMessage | null;
  tuiReplyAwaitingCommit?: AssistantMessage;
  tuiTimings: MessageTimingTracker;
  tuiPrompts: EditablePromptQueue;
  tuiPromptSessionId: string | null;
  tuiAgentError: boolean;
  workspaces: WorkspaceRegistry | null;
  workspaceSessions: WorkspaceSessions | null;
  sideChats: SideChatManager | null;
  selected: "tui" | "sdk";
  activeWorkspaceId: string | null;
  operation?: ErrorCorrelation;
  telemetry?: NodeTelemetry | null;
  autoOpened: boolean;
  envWarned: boolean;
  tuiCatalog: WebPluginCatalog | null;
  stopPluginWatch: (() => void) | null;
  interactions: WebInteractionHost | null;
  lifecycle: LifecycleQueue;
  tuiGeneration: number;
  defaultsRevision: number;
  tuiDefaultsRevision: number;
  stopChanged: (() => void) | null;
  tuiWaitController: AbortController;
  tools?: ToolDiagnostics;
  hosted?: HostedPluginIntegration;
  hostedPolicies?: Map<string, HostedPluginPolicy>;
  sessionActivity?: import("../plugins/hosted/capabilities/session-activity.ts").SessionActivityBus;
  voiceBroker?: import("../plugins/hosted/capabilities/voice.ts").VoiceBrokerService;
  hostedApprovals?: ExecuteApprovals;
  peerAdapter?: PeerAdapterClient;
  peerTrust?: PeerTrustStore;
  workflowJobs?: WorkflowJobService;
  fleetCoordinator?: FleetCoordinator;
  selfUpdater?: SelfUpdater;
  hostedMode?: boolean;
  releaseHostedTui?: () => void;
  offHostedThaw?: () => void;
}

const sharedSlot = globalThis as Record<symbol, SharedState>;
if (!sharedSlot[stateKey]) {
  sharedSlot[stateKey] = {
    bridge: null,
    current: null,
    commandContext: null,
    pendingCommandContexts: new Map(),
    commandContextRefresh: null,
    warmupTimer: null,
    pi: null,
    replacementContext: null,
    replacementSessionId: null,
    lastStreamAt: 0,
    tuiStreaming: null,
    tuiTimings: new MessageTimingTracker(),
    tuiPrompts: new EditablePromptQueue(() => { if (shared.selected === "tui" && shared.current) shared.bridge?.publish({ type: "snapshot", session: tuiSnapshot() }); void publishWorkspaces(); }),
    tuiPromptSessionId: null,
    tuiAgentError: false,
    workspaces: null,
    workspaceSessions: null,
    sideChats: null,
    selected: "tui",
    activeWorkspaceId: null,
    autoOpened: false,
    envWarned: false,
    tuiCatalog: null,
    stopPluginWatch: null,
    interactions: null,
    lifecycle: new LifecycleQueue(),
    tuiGeneration: 0,
    defaultsRevision: 0,
    tuiDefaultsRevision: 0,
    stopChanged: null,
    tuiWaitController: new AbortController(),
  };
}
const shared = sharedSlot[stateKey]!;
// Initialize fields when a development reload retained an older bridge state.
shared.lifecycle ??= new LifecycleQueue();
shared.tuiGeneration ??= 0;
shared.defaultsRevision ??= 0;
shared.tuiDefaultsRevision ??= 0;
shared.stopChanged ??= null;
shared.tuiTimings ??= new MessageTimingTracker();
shared.tuiWaitController ??= new AbortController();
shared.tuiStreaming ??= null;
shared.tuiPrompts ??= new EditablePromptQueue(() => { if (shared.selected === "tui" && shared.current) shared.bridge?.publish({ type: "snapshot", session: tuiSnapshot() }); void publishWorkspaces(); });
shared.tuiPromptSessionId ??= null;
shared.tuiAgentError ??= false;
shared.envWarned ??= false;
shared.sideChats ??= null;
shared.pendingCommandContexts ??= new Map();
shared.commandContextRefresh ??= null;
shared.warmupTimer ??= null;
shared.peerTrust ??= new PeerTrustStore();
let releasePruneScheduled = false;

function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function hasPeerAdapterConfigSync(agentDir: string): boolean {
  const envUrl = process.env.PI_PEER_ADAPTER_URL;
  if (typeof envUrl === "string" && envUrl.trim()) {
    return isLoopbackHttpUrl(envUrl);
  }
  const discoveryPath = process.env.PI_PEER_ADAPTER_FILE || defaultPeerAdapterDiscoveryPath(agentDir);
  try {
    const parsed = JSON.parse(readFileSync(discoveryPath, "utf8")) as { url?: unknown };
    return typeof parsed?.url === "string" && isLoopbackHttpUrl(parsed.url);
  } catch {
    return false;
  }
}

function canonicalPath(path: string): string {
  try { return realpathSync(path); }
  catch { return resolve(path); }
}

const ownExtensionPaths = new Set([canonicalPath(hostModuleFile), ...(hostAdapterFile ? [canonicalPath(hostAdapterFile)] : [])]);

function commandSourcePath(sourceInfo?: { path?: string; baseDir?: string }): string | null {
  if (typeof sourceInfo?.path !== "string" || !sourceInfo.path) return null;
  if (sourceInfo.path.startsWith("<") && sourceInfo.path.endsWith(">")) return null;
  if (typeof sourceInfo.baseDir === "string" && sourceInfo.baseDir && !isAbsolute(sourceInfo.path)) {
    return canonicalPath(join(sourceInfo.baseDir, basename(sourceInfo.path)));
  }
  return canonicalPath(sourceInfo.path);
}

function isOwnExtensionSource(sourceInfo?: { path?: string; baseDir?: string }): boolean {
  const path = commandSourcePath(sourceInfo);
  return path !== null && ownExtensionPaths.has(path);
}

function isInternalWebCommand(command: { name: string; description?: string; source?: string; sourceInfo?: { path?: string; baseDir?: string } }): boolean {
  if (command.source && command.source !== "extension") return false;
  const match = /^(web|web-dev-reload|web-prepare-stop)(?::(\d+))?$/.exec(command.name);
  if (!match) return false;
  if (!match[2]) return true;
  return isOwnExtensionSource(command.sourceInfo) || command.description === INTERNAL_WEB_COMMANDS.get(match[1]!);
}

function isContextActive<T extends ExtensionContext>(ctx: T | null): ctx is T {
  if (ctx === null) return false;
  try {
    void ctx.cwd;
    return true;
  } catch {
    return false;
  }
}

function resolveWebCommandName(pi: ExtensionAPI | null): string | null {
  if (!pi || typeof pi.getCommands !== "function") return null;
  let commands: ReturnType<ExtensionAPI["getCommands"]>;
  try { commands = pi.getCommands(); }
  catch { return null; }
  const candidates = commands.filter((command) => command.source === "extension" && /^web(?::\d+)?$/.test(command.name));
  if (candidates.length === 0) return null;
  const pathMatches = candidates.filter((command) => isOwnExtensionSource(command.sourceInfo));
  if (pathMatches.length === 1) return pathMatches[0]!.name;
  const descriptionMatches = candidates.filter((command) => command.description === WEB_COMMAND_DESCRIPTION);
  if (descriptionMatches.length === 1) return descriptionMatches[0]!.name;
  if (candidates.length === 1 && !candidates[0]!.description) return candidates[0]!.name;
  return null;
}

function canAcquireCommandContext(): boolean {
  return isContextActive(shared.current) && shared.pi !== null && typeof shared.pi.sendUserMessage === "function" && resolveWebCommandName(shared.pi) !== null;
}

function clearPendingCommandContexts(): void {
  shared.commandContextRefresh = null;
  if (!shared.pendingCommandContexts.size) return;
  const pending = [...shared.pendingCommandContexts.values()];
  shared.pendingCommandContexts.clear();
  for (const request of pending) request.resolve(null);
}

/**
 * Pi invalidates any captured ExtensionCommandContext on reload or session
 * replacement, and reload() does not pass a replacement command context.
 * Dispatching our own /web command through the fresh ExtensionAPI asks the
 * active ExtensionRunner for a new command context without emitting messages
 * or touching the LLM.
 */
async function ensureCommandContext(): Promise<ExtensionCommandContext | null> {
  if (shared.commandContext !== null) {
    if (isContextActive(shared.commandContext)) return shared.commandContext;
    shared.commandContext = null;
  }
  const generation = shared.tuiGeneration;
  if (shared.commandContextRefresh !== null && "generation" in shared.commandContextRefresh && shared.commandContextRefresh.generation === generation) {
    return shared.commandContextRefresh.promise;
  }
  const pi = shared.pi;
  const commandName = resolveWebCommandName(pi);
  if (!isContextActive(shared.current) || !pi || !commandName || typeof pi.sendUserMessage !== "function") return null;
  const token = `refresh-ctx-${randomUUID()}`;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  const entry: PendingCommandContextRefresh = {
    generation,
    promise: null as unknown as Promise<ExtensionCommandContext | null>,
  };
  const refresh = new Promise<ExtensionCommandContext | null>((resolveRequest) => {
    const finish = (ctx: ExtensionCommandContext | null) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      shared.pendingCommandContexts.delete(token);
      resolveRequest(ctx);
    };
    shared.pendingCommandContexts.set(token, { generation, resolve: finish });
    timer = setTimeout(() => finish(null), 2_000);
    timer.unref();
    try {
      const result: unknown = pi.sendUserMessage(`/${commandName} ${token}`, { expandPromptTemplates: true });
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        void (result as Promise<unknown>).catch(() => finish(null));
      }
    } catch {
      finish(null);
    }
  }).then((resolved) => {
    if (resolved !== null && isContextActive(resolved)) return resolved;
    if (shared.tuiGeneration !== generation && isContextActive(shared.commandContext)) return shared.commandContext;
    return null;
  }).finally(() => {
    if (shared.commandContextRefresh === entry) shared.commandContextRefresh = null;
  });
  entry.promise = refresh;
  if (!settled) shared.commandContextRefresh = entry;
  return refresh;
}

function warnUnrecognizedEnvVars(ctx: ExtensionContext) {
  if (shared.envWarned || process.env.PI_WEBAPP_LAUNCHER_NONCE) return;
  shared.envWarned = true;
  const warning = formatUnrecognizedPiWebappEnvWarning(findUnrecognizedPiWebappEnvVars(process.env));
  if (warning) ctx.ui.notify(warning, "warning");
}
/** Once per process, after startup settles: old releases are only disk, never needed to serve. */
function scheduleReleasePrune(updater: SelfUpdater): SelfUpdater {
  if (!releasePruneScheduled) {
    releasePruneScheduled = true;
    setTimeout(() => { void updater.pruneReleases().catch(() => {}); }, 60_000).unref();
  }
  return updater;
}

function activeCatalog(): WebPluginCatalog | null {
  return shared.selected === "sdk" ? shared.workspaceSessions?.catalog ?? null : shared.tuiCatalog;
}
let authRuntime: Promise<ModelRuntime> | null = null;
function modelAuthRuntime() {
  if (!authRuntime) authRuntime = ModelRuntime.create({ refreshOnCreate: false });
  return authRuntime;
}
const mirroredProviders = new Map<string, object>();
async function currentProviderRuntime(): Promise<ModelRuntime> {
  const runtime = await modelAuthRuntime();
  const registry = shared.selected === "tui" ? shared.current?.modelRegistry : undefined;
  const ids = new Set(registry?.getRegisteredProviderIds() ?? []);
  for (const id of mirroredProviders.keys()) if (!ids.has(id)) { runtime.unregisterProvider(id); mirroredProviders.delete(id); }
  for (const id of ids) {
    const native = registry?.getRegisteredNativeProvider(id);
    const legacy = registry?.getRegisteredProviderConfig(id);
    const registration = native ?? legacy;
    if (!registration || mirroredProviders.get(id) === registration) continue;
    if (native) runtime.registerNativeProvider(native);
    else if (legacy) runtime.registerProvider(id, legacy);
    mirroredProviders.set(id, registration);
  }
  await runtime.refresh({ allowNetwork: false });
  return runtime;
}

function sessionMeta(): SessionMeta {
  if (shared.selected === "sdk") return shared.workspaceSessions?.sessionMeta() ?? (() => { throw new Error("没有活动会话"); })();
  if (shared.current === null) throw new Error("没有活动会话");
  return {
    sessionId: shared.current.sessionManager.getSessionId(),
    cwd: shared.current.cwd,
    idle: shared.current.isIdle() && !shared.tuiPrompts.sending,
  };
}

function snapshot() {
  if (shared.selected === "sdk") return shared.workspaceSessions?.snapshot() ?? (() => { throw new Error("没有活动会话"); })();
  return tuiSnapshot();
}
function tuiSnapshot() {
  if (shared.current === null) throw new Error("没有活动会话");
  const branch = shared.current.sessionManager.getBranch();
  if (shared.tuiReplyAwaitingCommit && isAssistantReplyCommitted(branch, shared.tuiReplyAwaitingCommit)) {
    shared.tuiReplyAwaitingCommit = undefined;
    shared.tuiStreaming = null;
  }
  return { ...projectSession(shared.current, shared.current.sessionManager.getSessionName(), shared.tuiCatalog?.ids() ?? [], shared.tuiTimings, branch), idle: shared.current.isIdle() && !shared.tuiPrompts.sending,
    streaming: shared.tuiStreaming, queuedPrompts: shared.tuiPrompts.view(), hasPendingPrompts: shared.current.hasPendingMessages?.() ?? false,
    interactions: shared.interactions?.pending(shared.current.sessionManager.getSessionId()) ?? [] };
}
async function sendTui(sessionId: string, text: string, images: PromptImages, correlation?: ErrorCorrelation, delivery?: "steer" | "followUp") {
  const active = sameSession(sessionId);
  assertPromptDelivery({ ...tuiSnapshot(), idle: active.isIdle() }, text, delivery);
  const starting = active.isIdle();
  if (starting) assertModelAdmission(() => shared.hosted?.adapter.assertAdmission(), correlation, (error, fields) => shared.bridge?.reportError?.(error, fields));
  if (starting) shared.operation = correlation;
  try {
    const content = images.length ? [{ type: "text" as const, text }, ...images] : text;
    if (shared.replacementContext !== null && shared.replacementSessionId === sessionId) {
      if (isContextActive(shared.replacementContext)) {
        await shared.replacementContext.sendUserMessage(content, { expandPromptTemplates: true, deliverAs: delivery });
      } else {
        shared.replacementContext = null;
        shared.replacementSessionId = null;
        if (!shared.pi) throw new Error("Pi 会话不可用");
        shared.pi.sendUserMessage(content, { expandPromptTemplates: true, deliverAs: delivery });
      }
    } else {
      if (!shared.pi) throw new Error("Pi 会话不可用");
      shared.pi.sendUserMessage(content, { expandPromptTemplates: true, deliverAs: delivery });
    }
    if (shared.current?.sessionManager.getSessionId() === sessionId && shared.selected === "tui") shared.bridge?.publish({ type: "snapshot", session: tuiSnapshot() });
  } catch (cause) { if (starting) shared.operation = undefined; throw cause; }
}
function scheduleTuiQueue() {
  const id = shared.current?.sessionManager.getSessionId();
  const generation = shared.tuiGeneration;
  const ready = () => {
    if (!id || !shared.current || shared.tuiGeneration !== generation || shared.current.sessionManager.getSessionId() !== id || shared.tuiAgentError) return false;
    const state = tuiSnapshot();
    return !shared.hosted?.adapter.isFrozen && shared.current.isIdle() && !state.paused && !state.interactions.length;
  };
  shared.tuiPrompts.schedule(ready, (text, images, correlation) => sendTui(id!, text, images, correlation));
}

function activeSession(sessionId: string) {
  if (sessionMeta().sessionId !== sessionId) throw new Error("会话已切换");
}

async function workspaceList(): Promise<WorkspaceListView> {
  const activeId = shared.activeWorkspaceId;
  const current = isContextActive(shared.current) ? shared.current : null;
  const active =
    (shared.selected === "tui" && current === null)
    || (shared.selected === "sdk" && !shared.workspaceSessions?.session)
      ? { sessionId: "", cwd: "", idle: true }
      : sessionMeta();
  const currentBranch = current ? current.sessionManager.getBranch() : null;
  const currentSessionId = current ? current.sessionManager.getSessionId() : null;
  const currentCwd = current ? current.cwd : null;
  const currentIdle = current ? current.isIdle() && !shared.tuiPrompts.sending : true;
  const tuiSummary = current && currentBranch ? sessionSummaryFromBranch(current.sessionManager.getSessionName(), currentBranch) : null;
  const scratchPath = await workspaceDirectory(scratchWorkspacePath(getAgentDir())).catch(() => null);
  const rawItems = (shared.workspaces?.list() ?? []).map((workspace) => ({
    ...workspace,
    ...(scratchPath !== null && workspace.path === scratchPath ? { scratch: true } : {}),
  }));
  const items = [
    ...rawItems.filter((workspace) => workspace.scratch),
    ...rawItems.filter((workspace) => !workspace.scratch),
  ];
  const activePath = active.cwd
    ? await workspaceDirectory(active.cwd).catch((cause) => { shared.bridge?.reportError?.(cause, { stage: "workspace_path" }); return null; })
    : null;
  const tuiPath = currentCwd
    ? await workspaceDirectory(currentCwd).catch((cause) => { shared.bridge?.reportError?.(cause, { stage: "workspace_path" }); return null; })
    : null;
  const allSessions = await listAllSessions();
  const retained = shared.workspaceSessions?.retainedSessions() ?? [];
  if (currentSessionId && currentBranch && tuiSummary && tuiPath) {
    const liveCurrent =
      isContextActive(shared.current) && shared.current.sessionManager.getSessionId() === currentSessionId
        ? shared.current
        : null;
    const tuiIdle = liveCurrent ? liveCurrent.isIdle() && !shared.tuiPrompts.sending : currentIdle;
    retained.push({ sessionId: currentSessionId, cwd: tuiPath, path: null, name: tuiSummary.name, modified: currentBranch.at(-1)?.timestamp ?? new Date().toISOString(), idle: tuiIdle,
      // A real terminal chat always stays reachable; only the background service's unseen startup chat may hide while empty.
      blank: !!process.env.PI_WEBAPP_LAUNCHER_NONCE && tuiIdle && shared.tuiPrompts.length === 0 && !tuiSummary.hasUserMessage });
  }
  const subagents = await identifySubagentSessions(allSessions, sessionTrashDirectory(getAgentDir()), new Set(retained.filter((row) => !row.idle).map((row) => row.sessionId)));
  const cwdCache = new Map<string, Promise<string | null>>();
  const activeRetained = retained.find((session) => session.sessionId === active.sessionId);
  const sessions: WorkspaceSessionView[] = (await Promise.all(items.map(async (workspace) => {
    const saved = await sessionsForWorkspace(workspace.path, allSessions, cwdCache).catch((cause) => {
      if (cause instanceof WorkspaceUnavailableError) workspace.available = false;
      else shared.bridge?.reportError?.(cause, { stage: "workspace_sessions" });
      return [];
    });
    const rows: WorkspaceSessionView[] = saved.map((session) => ({ id: session.id, workspaceId: workspace.id, path: session.path, name: sessionTitleFromPrompt(session.name, session.firstMessage), modified: session.modified.toISOString(), idle: true }));
    for (const session of retained.filter(session => session.cwd === workspace.path)) {
      // Empty chats appear only while open, so "New session" never leaves blank rows behind.
      if (session.blank && session.sessionId !== active.sessionId) continue;
      const index = rows.findIndex(item => item.id === session.sessionId);
      const row = { id: session.sessionId, workspaceId: workspace.id, path: session.path ?? rows[index]?.path ?? null, name: session.name, modified: session.modified, idle: session.idle };
      if (index < 0) rows.unshift(row); else rows[index] = row;
    }
    if (workspace.path === activePath && !rows.some((session) => session.id === active.sessionId)) {
      rows.unshift({ id: active.sessionId, workspaceId: workspace.id, path: null, name: activeRetained?.name ?? "", modified: activeRetained?.modified ?? new Date().toISOString(), idle: active.idle });
    }
    return rows.map((row) => {
      const subagent = subagents.get(row.id)?.view;
      return subagent ? { ...row, subagent } : row;
    });
  }))).flat();
  return { items, activeId, sessions };
}

let workspacePublishInFlight: Promise<void> | null = null;
let workspacePublishDirty = false;
let workspacePublishTimer: ReturnType<typeof setTimeout> | null = null;

function flushWorkspaces(): Promise<void> {
  if (!shared.bridge) return Promise.resolve();
  if (workspacePublishTimer) { clearTimeout(workspacePublishTimer); workspacePublishTimer = null; }
  if (workspacePublishInFlight) {
    workspacePublishDirty = true;
    return workspacePublishInFlight;
  }
  workspacePublishInFlight = (async () => {
    do {
      workspacePublishDirty = false;
      try {
        const value = await workspaceList();
        shared.bridge?.publish({ type: "workspaces", value });
      } catch (cause) {
        shared.bridge?.reportError?.(cause, { stage: "workspace_list" });
      }
    } while (workspacePublishDirty && shared.bridge);
  })().finally(() => {
    workspacePublishInFlight = null;
  });
  return workspacePublishInFlight;
}

function scheduleWorkspacesPublish(delayMs = 120): void {
  if (!shared.bridge) return;
  if (workspacePublishInFlight) { workspacePublishDirty = true; return; }
  if (delayMs <= 0) { void flushWorkspaces(); return; }
  if (workspacePublishTimer) return;
  workspacePublishTimer = setTimeout(() => {
    workspacePublishTimer = null;
    void flushWorkspaces();
  }, delayMs);
  workspacePublishTimer.unref();
}

async function publishWorkspaces(): Promise<void> {
  await flushWorkspaces();
}

async function syncBlankTuiToDefaults(): Promise<void> {
  const current = shared.current;
  if (!current || !shared.pi || shared.tuiDefaultsRevision >= shared.defaultsRevision) return;
  if (!current.isIdle() || shared.tuiPrompts.sending || shared.tuiPrompts.length > 0) return;
  if (sessionSummaryFromBranch(undefined, current.sessionManager.getBranch()).hasUserMessage) return;
  const settings = SettingsManager.create(current.cwd, undefined, { projectTrusted: current.isProjectTrusted?.() ?? false });
  const defaultProvider = settings.getDefaultProvider();
  const defaultModelId = settings.getDefaultModel();
  if (defaultProvider && defaultModelId) {
    const existing = current.model;
    if (!existing || existing.provider !== defaultProvider || existing.id !== defaultModelId) {
      const target = current.modelRegistry.find(defaultProvider, defaultModelId);
      if (target && current.modelRegistry.getAvailable().some((available) => available.provider === defaultProvider && available.id === defaultModelId)) {
        await shared.pi.setModel(target);
      }
    }
  }
  const activeModel = current.model;
  const desiredThinking = (activeModel ? settings.getModelThinkingLevel(activeModel.provider, activeModel.id) : undefined)
    ?? settings.getDefaultThinkingLevel();
  if (desiredThinking && shared.pi.getThinkingLevel() !== desiredThinking) {
    shared.pi.setThinkingLevel(desiredThinking);
  }
  shared.tuiDefaultsRevision = shared.defaultsRevision;
}

async function selectWorkspace(id: string, fresh = false): Promise<string> {
  const workspace = shared.workspaces?.get(id);
  if (!workspace) throw new Error("工作区不存在");
  await requireWorkspaceDirectory(workspace.path);
  let publishedSnapshot = false;
  if (!fresh && shared.current && workspace.path === await workspaceDirectory(shared.current.cwd) && !shared.workspaceSessions?.hasWorkspace(workspace.path)) {
    await syncBlankTuiToDefaults();
    shared.selected = "tui";
    shared.activeWorkspaceId = id;
    shared.bridge?.publish({ type: "stream", message: null });
  } else {
    if (!shared.workspaceSessions) throw new Error("Pi 工作区服务不可用");
    const wasSdk = shared.selected === "sdk";
    // Repeated "new session" clicks reuse the untouched chat instead of piling up empty ones.
    if (!fresh || !await shared.workspaceSessions.reuseBlank(workspace.path)) await shared.workspaceSessions.open(workspace.path, fresh ? "new" : "continue");
    shared.selected = "sdk";
    shared.activeWorkspaceId = id;
    publishedSnapshot = wasSdk;
  }
  if (!publishedSnapshot) shared.bridge?.publish({ type: "snapshot", session: snapshot() });
  scheduleWorkspacesPublish(0);
  return sessionMeta().sessionId;
}

/** A chat may be renamed or deleted only through the workspace that lists it. */
async function requireSavedOrRetained(workspaceId: string, id: string, path: string) {
  const workspace = shared.workspaces?.get(workspaceId);
  if (!workspace) throw new Error("工作区不存在");
  const canonical = await requireWorkspaceDirectory(workspace.path);
  if (shared.workspaceSessions?.hasSession(canonical, id)) return workspace;
  if (shared.current?.sessionManager.getSessionId() === id && await workspaceDirectory(shared.current.cwd) === canonical) return workspace;
  const saved = await sessionsForWorkspace(canonical);
  if (!saved.some((item) => item.id === id && item.path === path)) throw new Error("会话不属于该工作区");
  return workspace;
}

function sameSession(sessionId: string): ExtensionContext {
  const current = shared.current;
  if (current === null || current.sessionManager.getSessionId() !== sessionId) throw new Error("会话已切换");
  return current;
}

function publishSnapshot(ctx: ExtensionContext): void {
  shared.current = ctx;
  if (shared.selected === "tui") shared.bridge?.publish({ type: "snapshot", session: snapshot() });
}

function settingsForCurrent() {
  if (shared.current === null) throw new Error("没有活动会话");
  const cwd = shared.selected === "sdk" ? shared.workspaceSessions?.path : shared.current.cwd;
  if (!cwd) throw new Error("没有活动工作区");
  const projectTrusted = shared.selected === "tui" ? shared.current.isProjectTrusted() : shared.workspaceSessions?.session?.settingsManager.isProjectTrusted() ?? false;
  return SettingsManager.create(cwd, undefined, { projectTrusted });
}

async function configView(): Promise<ConfigView> {
  const settings = settingsForCurrent();
  const pick = (value: { packages?: Array<string | { source: string }>; extensions?: string[]; skills?: string[] }) => ({
    packages: (value.packages ?? []).map((entry) => typeof entry === "string" ? entry : entry.source),
    extensions: value.extensions ?? [],
    skills: value.skills ?? [],
  });
  const manager = new DefaultPackageManager({ cwd: snapshot().cwd, agentDir: getAgentDir(), settingsManager: settings });
  const installed = buildResourceInventory(manager.listConfiguredPackages(), await manager.resolve(async () => "skip"));
  return { projectTrusted: settings.isProjectTrusted(), global: pick(settings.getGlobalSettings()), project: pick(settings.getProjectSettings()), installed };
}

async function changeConfig(change: ConfigChange): Promise<ConfigView> {
  activeSession(change.sessionId);
  const active = shared.selected === "tui" ? sameSession(change.sessionId) : null;
  if (active ? !active.isIdle() : !shared.workspaceSessions?.session?.isIdle) throw new Error("Pi 正在运行，请等待当前回复结束");
  const settings = settingsForCurrent();
  if (change.scope === "project" && !settings.isProjectTrusted()) throw new Error("当前项目尚未受信任，无法修改项目设置");
  const value = change.value.trim();
  const current = change.scope === "project" ? settings.getProjectSettings() : settings.getGlobalSettings();
  if (change.kind === "packages") {
    const manager = new DefaultPackageManager({ cwd: snapshot().cwd, agentDir: getAgentDir(), settingsManager: settings });
    if (change.action === "add") await manager.installAndPersist(value, { local: change.scope === "project" });
    else await manager.removeAndPersist(value, { local: change.scope === "project" });
  } else if (change.kind === "extensions") {
    const original = current.extensions ?? [];
    const next = change.action === "add" ? [...new Set([...original, value])] : original.filter((entry) => entry !== value);
    if (change.scope === "project") settings.setProjectExtensionPaths(next); else settings.setExtensionPaths(next);
  } else {
    const original = current.skills ?? [];
    const next = change.action === "add" ? [...new Set([...original, value])] : original.filter((entry) => entry !== value);
    if (change.scope === "project") settings.setProjectSkillPaths(next); else settings.setSkillPaths(next);
  }
  await settings.flush();
  if (shared.selected === "tui") {
    const commandContext = await ensureCommandContext();
    if (commandContext) {
      await commandContext.reload();
      await ensureCommandContext();
    }
    if (shared.current) publishSnapshot(shared.current);
  } else {
    await shared.workspaceSessions?.reload();
    shared.bridge?.publish({ type: "plugins_changed" });
  }
  return await configView();
}

export default function piWeb(pi: ExtensionAPI, openPage: (url: string) => Promise<boolean> = openWebPage): void {
  // Hosted is the only drawing owner. The retired opt-in flag (including 0) cannot
  // restore a second builtin implementation in retained sessions.
  if (shared.hostedMode === false || shared.hostedMode === undefined && shared.workspaceSessions) throw new Error("Stop the older builtin host before migrating drawing ownership; reload cannot replace retained sessions");
  shared.hostedMode = true;
  const trustedScope = (cwd: string, sessionId: string) => {
    const canonical = realpathSync(cwd);
    return { cwd: canonical, sessionId, workspaceId: createHash("sha256").update(canonical).digest("hex") };
  };
  const hostedRoot = join(getAgentDir(), "pi-web", "hosted");
  // Explicit developer opt-in only (env or ~/.pi/agent/pi-web/hosted-dev.json); with neither, this is inert and the production path is untouched.
  const dev = new HostedDevSources({ configPath: hostedDevConfigPath(getAgentDir()) });
  const hostVersion = (JSON.parse(readFileSync(resolve(webRoot, "../../package.json"), "utf8")) as { version: string }).version;
  if (!shared.hosted) {
    const remoteJobsRoot = join(getAgentDir(), "pi-web", "remote-jobs");
    const remoteCasRoot = join(remoteJobsRoot, "_cas");
    const hostedCaps = hostedCapabilities({
      root: hostedRoot,
      remoteJobsRoot,
      remoteCasRoot,
      localHostname: hostname(),
      peerAccessPolicy: createHubPeerAccessPolicy(),
      sessions: () => shared.workspaceSessions,
      activeWorkspace: () => shared.workspaceSessions?.path ?? null,
      trustedScope,
      resolveRegisteredWorkspace: id => {
        const ws = shared.workspaces?.get(id);
        return ws ? { id: ws.id, path: ws.path } : null;
      },
      workflowJobPolicy: id => (shared.hostedPolicies ?? DEFAULT_POLICIES).get(id)?.workflowJobs,
      pluginIds: () => (shared.hostedPolicies ?? DEFAULT_POLICIES).keys(),
      sessionTitle: id => shared.workspaceSessions?.retainedSessions().find(session => session.sessionId === id)?.name,
      changed: () => shared.bridge?.publish({ type: "hosted_plugins_changed" }),
      onRevisionChanged: event => shared.bridge?.publish({ type: "hosted_revision_changed", event }),
      invokePluginAction: (pluginId, scope, action, params, signal) => shared.hosted!.invokeWorkflowAction(pluginId, scope, action, params, signal),
      isAllowedWorkflowAction: (pluginId, action) => shared.hosted?.isAllowedWorkflowAction(pluginId, action) ?? false,
      getLoopbackOrigin: () => {
        const u = shared.bridge?.url;
        if (!u) return null;
        try { return new URL(u).origin; } catch { return null; }
      },
    });
    const hostedPolicies = new Map([...DEFAULT_POLICIES, ...dev.policies]);
    shared.peerAdapter = hostedCaps.peerAdapter;
    shared.workflowJobs = hostedCaps.workflowJobs;
    shared.hostedApprovals = hostedCaps.approvals;
    shared.hostedPolicies = hostedPolicies;
    shared.sessionActivity = hostedCaps.sessionActivity;
    shared.voiceBroker = hostedCaps.voiceBroker;
    hostedCaps.sessionActivity.subscribe((event) => {
      shared.bridge?.publish({ type: "session_activity", event });
    });
    shared.hosted = new HostedPluginIntegration({
      root: hostedRoot,
      ...(dev.enabled ? { dev, devStatusPath: hostedDevStatusPath(getAgentDir()) } : {}),
      // Dev sources may stand in for an official plugin too, so they are wired whenever dev mode is on.
      ...(dev.enabled ? { devArchives: dev.archives, devRoots: dev.roots } : {}),
      // Self-described dev packages join the official data for this host only; official entries keep their reviewed policy.
      ...(dev.catalog.length ? { catalog: [...OFFICIAL_PLUGINS, ...dev.catalog], policies: hostedPolicies } : {}),
      // Inert for plugins that declare no secrets/network/scheduler/sessions (every shipped plugin today).
      capabilities: hostedCaps.capabilities,
      revisions: hostedCaps.revisions,
      revertLedger: hostedCaps.revertLedger,
      tasteStore: hostedCaps.tasteStore,
      onRevisionChanged: event => shared.bridge?.publish({ type: "hosted_revision_changed", event }),
      scheduledScope: hostedCaps.scheduledScope,
      approvals: hostedCaps.approvals,
      hostVersion,
      packageRoot: resolve(webRoot, "../.."),
      workerEntry: resolve(webRoot, "../../dist/hosted-worker.js"),
      ownerId: `local:${process.getuid?.() ?? "host"}:${createHash("sha256").update(getAgentDir()).digest("hex")}`,
      resolveSession: id => {
        const tui = shared.current;
        if (tui?.sessionManager.getSessionId() === id) return trustedScope(tui.cwd, id);
        const retained = shared.workspaceSessions?.hostedScope(id);
        return retained ? trustedScope(retained.cwd, id) : null;
      },
      legacy: () => legacyCheckpointLoader(join(getAgentDir(), "pi-web", "diagrams")),
      changed: () => shared.bridge?.publish({ type: "hosted_plugins_changed" }),
      backgroundUpdateCheck: true,
      reportError: (cause, context) => {
        shared.telemetry ??= new NodeTelemetry();
        shared.telemetry.capture(cause, context);
      },
    });
  }
  shared.offHostedThaw?.();
  shared.offHostedThaw = shared.hosted?.adapter.onThaw(scheduleTuiQueue);
  shared.pi = pi;
  const localHostname = hostname();
  const baseToolHost: Pick<BuiltinToolHost, "run" | "ask"> = {
    async run(...args) {
      if (!shared.bridge) throw new Error("Open the pi-web workbench first; workspace terminals live there.");
      return shared.bridge.runPluginTool(...args);
    },
    // The foreground session asks through Pi's own bus; retained SDK sessions through theirs.
    async ask(request: WebInteraction, signal?: AbortSignal) {
      if (shared.pi && request.sessionId === shared.current?.sessionManager.getSessionId()) return requestWebInteraction(shared.pi.events, request, signal);
      if (!shared.workspaceSessions) throw new Error("The Web workbench is not open");
      return shared.workspaceSessions.requestInteraction(request, signal);
    },
  };
  const peerToolDeps = (): NonNullable<BuiltinToolHost["peers"]> => ({
    trust: shared.peerTrust!,
    localHostname,
    fetchFleet: (options) => {
      if (!shared.peerAdapter) throw new Error("No local peer adapter is configured");
      return shared.peerAdapter.fetchFleet(options);
    },
    delegateSession: (input) => {
      if (!shared.peerAdapter) throw new Error("No local peer adapter is configured");
      return shared.peerAdapter.delegateSession(input);
    },
    getDelegatedSessionStatus: (peerId, sessionId) => {
      if (!shared.peerAdapter) throw new Error("No local peer adapter is configured");
      return shared.peerAdapter.getDelegatedSessionStatus(peerId, sessionId);
    },
    abortDelegatedSession: (peerId, sessionId) => {
      if (!shared.peerAdapter) throw new Error("No local peer adapter is configured");
      return shared.peerAdapter.abortDelegatedSession(peerId, sessionId);
    },
    recordDelegation: (input) => {
      if (!shared.fleetCoordinator) {
        return {
          peerId: input.peerId,
          peerName: input.peerName,
          sessionId: input.sessionId,
          workspaceId: input.workspaceId,
          workspacePath: input.workspacePath,
          title: input.title,
          ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
          state: "running",
          summary: "",
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
          unread: false,
        };
      }
      return shared.fleetCoordinator.recordDelegation(input);
    },
    refreshFleet: async () => {
      await shared.fleetCoordinator?.refreshNow();
    },
    dispatchWorkflowJob: (scope, input) => {
      if (!shared.workflowJobs) {
        throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
      }
      return shared.workflowJobs.dispatch(trustedScope(scope.cwd, scope.sessionId), BUILTIN_IDS.peers, input);
    },
    getWorkflowJobStatus: (jobId) => {
      if (!shared.workflowJobs) {
        throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
      }
      return shared.workflowJobs.statusById(jobId);
    },
    cancelWorkflowJob: (jobId) => {
      if (!shared.workflowJobs) {
        throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
      }
      return shared.workflowJobs.cancelById(jobId);
    },
    hashWorkspaceInput: hashWorkspaceInputFile,
  });
  const peerConfiguredAtStartup = hasPeerAdapterConfigSync(getAgentDir());
  const builtinTools = builtinAgentTools({
    ...baseToolHost,
    ...(peerConfiguredAtStartup ? { peers: peerToolDeps(), delegated: false } : {}),
  });
  for (const tool of builtinTools) pi.registerTool(tool);
  shared.tools?.clear();
  shared.tools = new ToolDiagnostics({
    enabled: () => !!shared.telemetry?.enabled && !!shared.bridge,
    capture: (cause, context) => shared.bridge?.reportError?.(cause, context),
    breadcrumb: (category, context) => shared.bridge?.breadcrumb?.(category, context),
    anonymize: value => shared.telemetry?.session(value) ?? "unavailable",
    resolvePluginId: toolName => shared.hosted?.pluginIdForTool(toolName),
  });
  const diagnosticContext = (ctx: ExtensionContext): Record<string, unknown> => ({ ...shared.operation, session: shared.telemetry?.session(ctx.sessionManager.getSessionId()), piVersion: VERSION, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null, thinkingLevel: ctx.thinkingLevel });
  shared.interactions?.dispose();
  shared.interactions = new WebInteractionHost(pi.events, (request) => !!shared.bridge && request.sessionId === shared.current?.sessionManager.getSessionId() && acceptsInteraction(shared.tuiCatalog, request.pluginId), () => { if (shared.current && shared.selected === "tui") publishSnapshot(shared.current); });
  const bindChanged = () => {
    shared.stopChanged?.();
    shared.stopChanged = pi.events.on(PLUGIN_CHANGED, () => {
      if (shared.selected === "tui" && shared.current) publishSnapshot(shared.current);
    });
  };
  bindChanged();

  pi.on("session_start", async (_event, ctx) => {
    warnUnrecognizedEnvVars(ctx);
    const cwd = ctx.cwd;
    const mode = ctx.mode;
    const sessionId = ctx.sessionManager.getSessionId();
    const projectTrusted = ctx.isProjectTrusted?.() ?? false;
    shared.tuiReplyAwaitingCommit = undefined;
    shared.tuiStreaming = null;
    shared.tools?.clear();
    shared.operation = undefined;
    shared.tuiWaitController.abort();
    shared.tuiWaitController = new AbortController();
    const generation = ++shared.tuiGeneration;
    clearPendingCommandContexts();
    shared.tuiDefaultsRevision = shared.defaultsRevision;
    bindChanged();
    shared.current = ctx;
    shared.releaseHostedTui?.();
    shared.releaseHostedTui = shared.hosted?.adapter.mountTui(pi, trustedScope(cwd, sessionId));
    // Plugins never gate host health: the web entry opens even if a plugin is still starting or hangs.
    if (shared.hosted && !await shared.hosted.admit(10_000)) console.error("pi-webapp: plugin startup is still running; the host continues and plugins report on their own cards");
    if (shared.tuiGeneration !== generation || !isContextActive(shared.current)) return;
    if (shared.tuiPromptSessionId !== sessionId) {
      shared.tuiPrompts = new EditablePromptQueue(() => { if (shared.selected === "tui" && shared.current) shared.bridge?.publish({ type: "snapshot", session: tuiSnapshot() }); void publishWorkspaces(); });
      shared.tuiPromptSessionId = sessionId;
    }
    shared.tuiAgentError = false;
    if (shared.bridge) {
      const catalog = await WebPluginCatalog.discover(cwd, projectTrusted);
      if (shared.tuiGeneration !== generation || !isContextActive(shared.current)) return;
      shared.tuiCatalog = catalog;
      await ensureCommandContext();
      if (shared.tuiGeneration !== generation || !isContextActive(shared.current)) return;
      try { shared.current.ui?.setStatus?.("pi-webapp", "Web 已启动 · /web 重新打开"); }
      catch { /* Context may have been invalidated concurrently. */ }
    }
    if (shared.replacementSessionId !== sessionId) {
      shared.replacementContext = null;
      shared.replacementSessionId = null;
    }
    if (shared.tuiGeneration !== generation || !isContextActive(shared.current)) return;
    publishSnapshot(shared.current);
    if (shared.bridge && shared.selected === "tui") shared.bridge.publish({ type: "plugins_changed" });
    if (shared.selected === "tui" && shared.workspaces) {
      void shared.workspaces.add(cwd).then(async (workspace) => {
        if (shared.selected !== "tui" || shared.tuiGeneration !== generation || shared.current?.sessionManager.getSessionId() !== sessionId) return;
        shared.activeWorkspaceId = workspace.id;
        await publishWorkspaces();
      }).catch((error: unknown) => {
        if (shared.tuiGeneration !== generation) return;
        shared.bridge?.publish({ type: "error", message: error instanceof Error ? error.message : "无法注册当前工作区", errorCode: "unexpected_error", errorId: shared.bridge.reportError?.(error, { stage: "workspace_register" }) });
      });
    }
    if (process.env.PI_WEBAPP_AUTO_OPEN === "1" && mode === "tui" && !shared.autoOpened) {
      shared.autoOpened = true;
      void openWeb(shared.current).catch((error: unknown) => {
        if (shared.tuiGeneration !== generation || !isContextActive(shared.current)) return;
        try { shared.current.ui.notify(error instanceof Error ? error.message : "Web 启动失败", "error"); }
        catch { /* Context may have been invalidated during startup failure. */ }
      });
    }
  });
  pi.on("before_agent_start", (event) => {
    if (!shared.bridge) return;
    applyGitCoAuthorGuideline(event?.systemPromptOptions);
  });
  pi.on("agent_start", (_event, ctx) => { shared.tuiAgentError = false; shared.bridge?.breadcrumb?.("agent_start", diagnosticContext(ctx)); publishSnapshot(ctx); scheduleWorkspacesPublish(120); });
  pi.on("turn_start", () => { shared.tuiTimings.onTurnStart(); });
  pi.on("message_start", (event) => {
    if (event.message.role === "assistant") {
      shared.lastStreamAt = 0;
      shared.tuiReplyAwaitingCommit = undefined;
      shared.tuiStreaming = null;
      shared.tuiTimings.onAssistantStart();
    }
  });
  pi.on("agent_end", (_event, ctx) => publishSnapshot(ctx));
  pi.on("agent_settled", (_event, ctx) => { shared.bridge?.breadcrumb?.("agent_end", diagnosticContext(ctx)); shared.tools?.clear(); shared.operation = undefined; shared.tuiReplyAwaitingCommit = undefined; shared.tuiStreaming = null; shared.lastStreamAt = 0; shared.tuiTimings.onSettled(); scheduleTuiQueue(); publishSnapshot(ctx); scheduleWorkspacesPublish(120); });
  pi.on("turn_end", (_event, ctx) => publishSnapshot(ctx));
  pi.on("tool_execution_start", (event, ctx) => {
    shared.tools?.start(event, diagnosticContext(ctx));
    if (shared.tuiReplyAwaitingCommit) publishSnapshot(ctx);
  });
  pi.on("tool_execution_end", (event, ctx) => { shared.tools?.end(event, diagnosticContext(ctx)); });
  pi.on("model_select", (_event, ctx) => publishSnapshot(ctx));
  pi.on("thinking_level_select", (_event, ctx) => publishSnapshot(ctx));
  pi.on("message_end", (event, ctx) => {
    if (event.message.role === "user" || event.message.role === "toolResult") shared.tuiTimings.onUserOrToolMessageEnd();
    if (event.message.role === "assistant") {
      shared.lastStreamAt = 0;
      shared.tuiReplyAwaitingCommit = event.message;
      shared.tuiTimings.onAssistantEnd(event.message);
      if (event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
        const blocks = contentBlocks(event.message.content);
        if (blocks.length > 0) {
          shared.tuiStreaming = {
            id: "stream",
            role: "assistant",
            timestamp: new Date(event.message.timestamp).toISOString(),
            blocks,
          };
        }
      }
    }
    if (event.message.role === "assistant" && event.message.stopReason === "error") {
      shared.tuiAgentError = true;
      const errorId = shared.bridge?.reportError?.(new Error("Agent response failed"), { ...shared.operation, stage: "agent", code: "agent_failed", level: "warning", piVersion: VERSION });
      if (shared.selected === "tui") shared.bridge?.publish({ type: "error", message: event.message.errorMessage ?? "Agent response failed", errorCode: "unexpected_error", errorId, errorReported: true, inTranscript: true, ...shared.operation });
    }
    if (event.message.role === "toolResult") shared.tools?.message(event.message, diagnosticContext(ctx));
    publishSnapshot(ctx);
    scheduleWorkspacesPublish(120);
  });
  pi.on("session_info_changed", (_event, ctx) => publishSnapshot(ctx));
  pi.on("session_tree", (_event, ctx) => {
    shared.tuiReplyAwaitingCommit = undefined;
    shared.tuiStreaming = null;
    shared.lastStreamAt = 0;
    shared.tuiTimings.onSettled();
    if (shared.selected === "tui") shared.bridge?.publish({ type: "stream", message: null });
    publishSnapshot(ctx);
    scheduleWorkspacesPublish(120);
  });
  pi.on("message_update", (event, ctx) => {
    shared.current = ctx;
    if (event.message.role !== "assistant") return;
    const now = Date.now();
    // Skip redundant O(N) block projection & token estimation between 60ms stream frames,
    // while always projecting the first delta (lastStreamAt === 0) immediately for accurate TTFT.
    if (shared.lastStreamAt !== 0 && now - shared.lastStreamAt < 60) return;
    const blocks = contentBlocks(event.message.content);
    const liveTokPerSec = shared.tuiTimings.onAssistantUpdate(blocks);
    shared.tuiStreaming = {
      id: "stream",
      role: "assistant",
      timestamp: new Date(event.message.timestamp).toISOString(),
      blocks,
      ...(liveTokPerSec === undefined ? {} : { liveTokPerSec }),
    };
    if (shared.selected !== "tui" || shared.bridge === null) return;
    shared.lastStreamAt = now;
    shared.bridge.publish({
      type: "stream",
      message: shared.tuiStreaming,
    });
  });
  pi.on("session_shutdown", async (event) => {
    shared.tuiReplyAwaitingCommit = undefined;
    shared.tuiStreaming = null;
    shared.tuiTimings.onSettled();
    shared.tools?.clear();
    shared.operation = undefined;
    shared.tuiWaitController.abort();
    shared.tuiGeneration++;
    shared.stopChanged?.();
    shared.stopChanged = null;
    shared.interactions?.cancelAll();
    const closingSessionId = shared.current?.sessionManager.getSessionId();
    shared.releaseHostedTui?.();
    shared.releaseHostedTui = undefined;
    shared.current = null;
    shared.commandContext = null;
    shared.replacementContext = null;
    shared.replacementSessionId = null;
    if (shared.pi === pi) shared.pi = null;
    clearPendingCommandContexts();
    if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
      if (closingSessionId) {
        shared.peerTrust?.clearSession(closingSessionId);
        shared.hosted?.clearSessionReverts(closingSessionId);
      }
      return;
    }
    if (event.reason === "reload") return;
    // Keep retained scopes available until every frame and Agent batch has drained.
    shared.peerTrust?.clearAll();
    shared.selfUpdater?.stopBackgroundStaging();
    shared.selfUpdater = undefined;
    shared.fleetCoordinator?.close();
    shared.fleetCoordinator = undefined;
    await shared.hosted?.shutdown();
    shared.hosted = undefined;
    shared.hostedPolicies = undefined;
    shared.hostedApprovals = undefined;
    shared.peerAdapter = undefined;
    shared.workflowJobs = undefined;
    shared.offHostedThaw?.(); shared.offHostedThaw = undefined;
    const bridge = shared.bridge;
    const telemetry = shared.telemetry;
    shared.bridge = null;
    shared.pi = null;
    const workspaceSessions = shared.workspaceSessions;
    shared.workspaceSessions = null;
    const sideChats = shared.sideChats;
    shared.sideChats = null;
    await Promise.all([workspaceSessions?.dispose(), sideChats?.dispose()]);
    shared.selected = "tui";
    shared.activeWorkspaceId = null;
    shared.autoOpened = false;
    shared.envWarned = false;
    shared.tuiCatalog = null;
    shared.stopPluginWatch?.();
    shared.stopPluginWatch = null;
    shared.operation = undefined;
    shared.telemetry = null;
    if (workspacePublishTimer) { clearTimeout(workspacePublishTimer); workspacePublishTimer = null; }
    workspacePublishDirty = false;
    if (shared.warmupTimer) { clearTimeout(shared.warmupTimer); shared.warmupTimer = null; }
    if (bridge) await bridge.close();
    else await telemetry?.close();
    const workspaces = shared.workspaces;
    shared.workspaces = null;
    await workspaces?.flush();
  });

  const openWeb = async (ctx: ExtensionContext | ExtensionCommandContext): Promise<void> => {
      warnUnrecognizedEnvVars(ctx);
      shared.telemetry ??= new NodeTelemetry();
      const generation = shared.tuiGeneration;
      const liveUi = () => {
        if (shared.tuiGeneration === generation && isContextActive(ctx)) return ctx.ui;
        return isContextActive(shared.current) ? shared.current.ui : null;
      };
      try {
        const cwd = ctx.cwd;
        const projectTrusted = ctx.isProjectTrusted?.() ?? false;
        shared.current = ctx;
        if ("newSession" in ctx) shared.commandContext = ctx;
        else if (!isContextActive(shared.commandContext)) shared.commandContext = null;
        shared.pi = pi;
        if (shared.commandContext === null) await ensureCommandContext();
        const catalog = await WebPluginCatalog.discover(cwd, projectTrusted);
        if (shared.tuiGeneration === generation) shared.tuiCatalog = catalog;
        if (shared.workspaces === null) {
          shared.workspaces = new WorkspaceRegistry(workspaceRegistryPath(getAgentDir()));
          await shared.workspaces.load();
        }
        try {
          await shared.workspaces.discover((await listAllSessions()).map((session) => session.cwd));
        } catch (error) {
          liveUi()?.notify(`无法读取部分 Pi 历史工作区：${error instanceof Error ? error.message : String(error)}`, "warning");
        }
        const initialWorkspace = await shared.workspaces.add(cwd);
        if (shared.selected === "tui" && shared.tuiGeneration === generation) shared.activeWorkspaceId = initialWorkspace.id;
        // Pi's /reload re-evaluates extensions but retains this process-wide state.
        // Replace an older bridge so new authenticated endpoints are available.
        if (shared.bridge && (shared.bridge.protocolVersion !== 7 || shared.bridge.buildId !== buildId || typeof shared.bridge.reportError !== "function" || typeof shared.bridge.runPluginTool !== "function")) {
          const previous = shared.bridge;
          if (shared.workspaceSessions && (shared.workspaceSessions.telemetryVersion !== 2 || shared.workspaceSessions.runtimeVersion !== 4) && shared.workspaceSessions.session && !shared.workspaceSessions.session.isIdle) throw new Error("请等待当前回复结束再切换工作区");
          shared.bridge = null;
          shared.selfUpdater?.stopBackgroundStaging();
          shared.selfUpdater = undefined;
          shared.fleetCoordinator?.close();
          shared.fleetCoordinator = undefined;
          await previous.close();
          await shared.telemetry.close();
          shared.telemetry = new NodeTelemetry();
        }
        if (shared.bridge === null) {
          const legacy = shared.workspaceSessions && (shared.workspaceSessions.telemetryVersion !== 2 || shared.workspaceSessions.runtimeVersion !== 4) ? shared.workspaceSessions : null;
          const retained = legacy?.session && legacy.path ? { path: legacy.path, sessionManager: legacy.session.sessionManager } : null;
          if (legacy) {
            const legacySessionIds = legacy.retainedSessions().map((session) => session.sessionId);
            try { await legacy.dispose(); }
            finally {
              for (const sessionId of legacySessionIds) {
                shared.peerTrust?.clearSession(sessionId);
                shared.hosted?.clearSessionReverts(sessionId);
              }
              shared.workspaceSessions = null;
            }
          }
          shared.workspaceSessions ??= new WorkspaceSessions((event) => {
            if (shared.selected === "sdk") shared.bridge?.publish(event);
          }, () => shared.current?.model, (cwd) => {
            try { return !!shared.current && realpathSync(shared.current.cwd) === cwd && (shared.current.isProjectTrusted?.() ?? false); }
            catch { return false; }
          }, (cause, context) => shared.bridge?.reportError?.(cause, context), {
            enabled: () => !!shared.telemetry?.enabled && !!shared.bridge,
            breadcrumb: (category, context) => shared.bridge?.breadcrumb?.(category, context),
            anonymize: value => shared.telemetry?.session(value) ?? "unavailable",
            resolvePluginId: toolName => shared.hosted?.pluginIdForTool(toolName),
          }, () => { scheduleWorkspacesPublish(120); }, async ({ delegated }) => {
            const peerConfigured = await (shared.peerAdapter?.isConfigured() ?? Promise.resolve(false));
            return builtinAgentTools({
              ...baseToolHost,
              ...(peerConfigured ? { peers: peerToolDeps(), delegated } : {}),
            });
          }, { adapter: shared.hosted!.adapter, scope: trustedScope }, {
            onSessionClosed: (sessionId) => {
              shared.peerTrust?.clearSession(sessionId);
              shared.sessionActivity?.forget(sessionId);
              shared.hosted?.clearSessionReverts(sessionId);
            },
            onSessionActivity: (sessionId, activity) => {
              shared.sessionActivity?.record(sessionId, activity);
            },
          });
          if (retained) await shared.workspaceSessions.open(retained.path, { sessionManager: retained.sessionManager });
          shared.sideChats ??= new SideChatManager({
            publish: (event) => shared.bridge?.publish(event),
            resolveParent: async (parentSessionId) => {
              if (shared.selected === "sdk") {
                const sdk = shared.workspaceSessions?.session;
                if (!sdk || sdk.sessionManager.getSessionId() !== parentSessionId) throw new Error("会话已切换");
                return {
                  parentSessionId,
                  cwd: shared.workspaceSessions?.path ?? sdk.sessionManager.getCwd(),
                  branch: sdk.sessionManager.getBranch(),
                  model: sdk.model,
                  thinkingLevel: sdk.thinkingLevel,
                  modelRuntime: sdk.modelRuntime,
                };
              }
              const active = sameSession(parentSessionId);
              return {
                parentSessionId,
                cwd: active.cwd,
                branch: active.sessionManager.getBranch(),
                model: active.model,
                thinkingLevel: shared.pi?.getThinkingLevel() ?? active.thinkingLevel,
                modelRuntime: await currentProviderRuntime(),
              };
            },
            isProjectTrusted: (cwd) => {
              try { return !!shared.current && realpathSync(shared.current.cwd) === cwd && (shared.current.isProjectTrusted?.() ?? false); }
              catch { return false; }
            },
            assertAdmission: () => shared.hosted?.adapter.assertAdmission(),
            reportError: (cause, context) => shared.bridge?.reportError?.(cause, context),
          });
          // Warm global extension factories shortly after bridge startup so even the first cross-project switch avoids cold jiti transpilation.
          if (shared.warmupTimer) clearTimeout(shared.warmupTimer);
          shared.warmupTimer = setTimeout(() => {
            shared.warmupTimer = null;
            void shared.workspaceSessions?.warmupExtensions(cwd);
          }, 1_000);
          shared.warmupTimer.unref();
          const delegationService = new PeerHostDelegationService({
            workspaces: {
              list: () => shared.workspaces?.list() ?? [],
              get: (id) => shared.workspaces?.get(id),
              add: (path, create) => {
                if (!shared.workspaces) throw new Error("工作区服务不可用");
                return shared.workspaces.add(path, create);
              },
            },
            sessions: {
              openDelegated: (cwd, options) => {
                if (!shared.workspaceSessions) throw new Error("Pi 工作区服务不可用");
                return shared.workspaceSessions.openDelegated(cwd, options);
              },
              delegatedSessionStatus: (sessionId) => shared.workspaceSessions?.delegatedSessionStatus(sessionId) ?? null,
              abortDelegated: async (sessionId) => {
                if (!shared.workspaceSessions) return null;
                return shared.workspaceSessions.abortDelegated(sessionId);
              },
              resolveInteraction: (sessionId, pluginId, requestId, value) => {
                if (!shared.workspaceSessions) throw new InteractionAlreadyResolvedError();
                shared.workspaceSessions.resolveInteraction(sessionId, pluginId, requestId, value);
              },
              pendingInteractions: () => shared.workspaceSessions?.pendingInteractions() ?? [],
            },
            foregroundInteractions: {
              pending: (sessionId) => shared.interactions?.pending(sessionId) ?? [],
              resolve: (sessionId, pluginId, requestId, value) => {
                if (!shared.interactions) throw new InteractionAlreadyResolvedError();
                shared.interactions.resolve(sessionId, pluginId, requestId, value);
              },
            },
            hostedApprovals: {
              pending: () => shared.hostedApprovals?.pending() ?? [],
              decide: (id, allow) => {
                if (!shared.hostedApprovals) throw new HostedPluginError("unknown_approval", "No such pending approval", { status: 404 });
                shared.hostedApprovals.decide(id, allow);
              },
            },
            ensureScratchWorkspace: () => ensureScratchWorkspaceDirectory(getAgentDir()),
          });
          shared.fleetCoordinator?.close();
          shared.fleetCoordinator = new FleetCoordinator({
            peerAdapter: shared.peerAdapter ?? new PeerAdapterClient({ accessPolicy: createHubPeerAccessPolicy() }),
            localHostname,
            localJobs: () => shared.workflowJobs?.list() ?? [],
            syncRemoteJobs: () => shared.workflowJobs?.syncActiveRemoteJobs() ?? Promise.resolve(),
            publish: (event) => shared.bridge?.publish(event),
          });
          const host: BridgeHost = {
            hosted: shared.hosted?.handlers,
            consumeVoiceRelayTicket: ticket => shared.voiceBroker?.consumeRelayTicket(ticket) ?? null,
            peerHostSnapshot: () => buildPeerHostSnapshot({
              piWebappVersion: hostVersion,
              hostname: localHostname,
              workspaces: workspaceList,
              pendingApprovals: () => {
                const tuiPending = shared.current
                  ? filterRemotePendingInteractions(shared.interactions?.pending(shared.current.sessionManager.getSessionId()) ?? [])
                  : [];
                const sdkPending = filterRemotePendingInteractions(shared.workspaceSessions?.pendingInteractions() ?? []);
                const executePending = (shared.hostedApprovals?.pending() ?? []).map(executeApprovalToPeerApproval);
                return [...tuiPending, ...sdkPending, ...executePending];
              },
              workflowJobs: () => shared.workflowJobs?.list() ?? [],
              installedPlugins: async () => {
                const catalog = await shared.hosted?.inventory();
                const policies = shared.hostedPolicies ?? DEFAULT_POLICIES;
                return (catalog?.plugins ?? [])
                  .filter(plugin => plugin.installed && plugin.enabled)
                  .map(plugin => {
                    const policy = policies.get(plugin.pluginId);
                    const workflowActions = policy ? [...new Set([...policy.actions, ...Object.values(policy.tools)])] : [];
                    return { id: plugin.pluginId, name: plugin.name, workflowActions };
                  });
              },
              delegatedSessions: () => {
                const map = new Map<string, { fromMachineName: string; parentSessionId?: string }>();
                for (const session of shared.workspaceSessions?.retainedSessions() ?? []) {
                  if (session.delegated) map.set(session.sessionId, session.delegated);
                }
                return map;
              },
            }),
            peerHostDelegateSession: (input) => delegationService.delegate(input),
            peerHostDelegatedSessionStatus: (sessionId) => delegationService.status(sessionId),
            peerHostAbortDelegatedSession: (sessionId) => delegationService.abort(sessionId),
            peerHostApproveDelegatedSession: (sessionId, input) => delegationService.approve(sessionId, input),
            peerFleet: (options) => {
              if (!shared.fleetCoordinator) {
                throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
              }
              return shared.fleetCoordinator.getSnapshot(options);
            },
            peerJobs: () => shared.workflowJobs?.list() ?? [],
            peerMaterializeJob: (jobId, path) => {
              if (!shared.workflowJobs) {
                throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
              }
              return shared.workflowJobs.materializeOutput(jobId, path);
            },
            peerCancelJob: (jobId) => {
              if (!shared.workflowJobs) {
                throw new HostedPluginError("hosted_unavailable", "Workflow job service is unavailable", { status: 503 });
              }
              return shared.workflowJobs.cancelById(jobId);
            },
            peerOpenStage: (input) => {
              if (!shared.peerAdapter) {
                throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
              }
              return shared.peerAdapter.openStage(input);
            },
            peerDelegateSession: async (input) => {
              if (!shared.peerAdapter) {
                throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
              }
              const result = await shared.peerAdapter.delegateSession({
                ...input,
                fromMachineName: input.fromMachineName || localHostname,
              });
              const peerName = shared.fleetCoordinator?.peekPeerName(input.peerId) ?? input.peerId;
              shared.fleetCoordinator?.recordDelegation({
                peerId: input.peerId,
                peerName,
                sessionId: result.sessionId,
                workspaceId: result.workspaceId,
                workspacePath: result.workspacePath,
                title: result.title ?? input.title ?? input.prompt.slice(0, 60),
                ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
                createdAt: result.createdAt,
              });
              return result;
            },
            peerDelegatedSessionStatus: (peerId, sessionId) => {
              if (!shared.peerAdapter) {
                throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
              }
              return shared.peerAdapter.getDelegatedSessionStatus(peerId, sessionId);
            },
            peerAbortDelegatedSession: async (peerId, sessionId) => {
              if (!shared.peerAdapter) {
                throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
              }
              const result = await shared.peerAdapter.abortDelegatedSession(peerId, sessionId);
              void shared.fleetCoordinator?.refreshNow().catch(() => {});
              return result;
            },
            peerApproveDelegatedSession: (input) => {
              if (!shared.peerAdapter) {
                throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
              }
              return shared.peerAdapter.approveDelegatedSession(input);
            },
            peerMarkDelegationRead: (peerId, sessionId) => {
              shared.fleetCoordinator?.markDelegationRead(peerId, sessionId);
            },
            onSubscriberCountChange: (count) => { shared.fleetCoordinator?.setActiveSubscribers(count); },
            selfUpdate: (() => {
              shared.selfUpdater?.stopBackgroundStaging();
              const updater = scheduleReleasePrune(new SelfUpdater({
                agentDir: getAgentDir(),
                packageRoot: resolve(webRoot, "../.."),
                launcherNonce: process.env.PI_WEBAPP_FOREGROUND === "1" ? undefined : process.env.PI_WEBAPP_LAUNCHER_NONCE,
                pluginWarnings: version => shared.hosted!.manager.hostUpdateWarnings(version),
                prefetchPlugins: (version, signal) => shared.hosted!.manager.prefetchForHost(version, signal),
                beforeRestart: (force, mode) => shared.hosted!.prepareRestart(force, mode),
              }));
              shared.selfUpdater = updater;
              return updater;
            })(),
            snapshot,
            sessionMeta,
            busyGitWorkspaces: () => {
              const paths = shared.workspaceSessions?.busyWorkspacePaths() ?? [];
              if (shared.current && (!shared.current.isIdle() || shared.tuiPrompts.sending)) {
                try { paths.push(realpathSync(shared.current.cwd)); } catch { paths.push(shared.current.cwd); }
              }
              return paths;
            },
            plugins: async () => {
              const catalog = activeCatalog();
              await catalog?.refreshAssets();
              return catalog?.view() ?? { plugins: [], errors: [] };
            },
            pluginAsset: async (path) => activeCatalog()?.asset(path) ?? null,
            async invokePluginAction(sessionId, pluginId, action, input) {
              activeSession(sessionId);
              if (!activeCatalog()?.has(pluginId)) throw new Error("插件未启用");
              const selected = shared.selected;
              const generation = shared.tuiGeneration;
              const workspaceSession = shared.workspaceSessions?.session;
              const request = { requestId: randomUUID(), sessionId, pluginId, action, input };
              const result = shared.selected === "sdk"
                ? await shared.workspaceSessions!.invokePluginAction(request)
                : await invokeWebAction(shared.pi!.events, request, 15_000, shared.tuiWaitController.signal);
              activeSession(sessionId);
              if (selected !== shared.selected || (selected === "tui" ? generation !== shared.tuiGeneration : workspaceSession !== shared.workspaceSessions?.session)) throw new Error("会话运行实例已切换");
              if (shared.selected === "tui" && shared.current) publishSnapshot(shared.current);
              return result;
            },
            async resolvePluginInteraction(sessionId, pluginId, requestId, value) {
              activeSession(sessionId);
              // The ask side and the answer side accept the same plugins, built-ins included.
              if (!acceptsInteraction(activeCatalog(), pluginId)) throw new Error("插件未启用");
              if (shared.selected === "sdk") shared.workspaceSessions!.resolveInteraction(sessionId, pluginId, requestId, value);
              else shared.interactions!.resolve(sessionId, pluginId, requestId, value);
            },
            image(sessionId, messageId, index) {
              activeSession(sessionId);
              const entries = shared.selected === "sdk"
                ? shared.workspaceSessions?.session?.sessionManager.getBranch()
                : shared.current?.sessionManager.getBranch();
              const entry = entries?.find((candidate) => candidate.id === messageId);
              if (entry?.type !== "message" || entry.message.role !== "user" || !Array.isArray(entry.message.content)) return null;
              const part = entry.message.content[index];
              if (part?.type !== "image") return null;
              return { data: Buffer.from(part.data, "base64"), mimeType: part.mimeType };
            },
            async workspaces() { return workspaceList(); },
            async addWorkspace(path, create) {
              const workspace = await shared.workspaces!.add(path, create);
              try { return await selectWorkspace(workspace.id, true); }
              catch (error) { await publishWorkspaces(); throw error; }
            },
            async newQuickChat() {
              const scratchDir = await ensureScratchWorkspaceDirectory(getAgentDir());
              const workspace = await shared.workspaces!.add(scratchDir, false);
              try { return await selectWorkspace(workspace.id, true); }
              catch (error) { await publishWorkspaces(); throw error; }
            },
            async selectWorkspace(id) { await selectWorkspace(id); },
            async newSessionInWorkspace(id) { return selectWorkspace(id, true); },
            async removeWorkspace(id) {
              if (id === shared.activeWorkspaceId) throw new Error("请先切换到其他工作区");
              await shared.workspaces!.remove(id);
              await publishWorkspaces();
            },
            async subagentHistory(workspaceId, id) {
              const workspace = shared.workspaces?.get(workspaceId);
              if (!workspace) return null;
              const all = await listAllSessions();
              const saved = (await sessionsForWorkspace(workspace.path, all)).find((session) => session.id === id);
              if (!saved) return null;
              const evidence = (await identifySubagentSessions(all, sessionTrashDirectory(getAgentDir()))).get(id);
              return evidence ? readSubagentMessages(saved.path, id, evidence) : null;
            },
            async selectSession(workspaceId, id, path) {
              const workspace = shared.workspaces?.get(workspaceId);
              if (!workspace) throw new Error("工作区不存在");
              const canonical = await requireWorkspaceDirectory(workspace.path);
              if (id === shared.current?.sessionManager.getSessionId() && canonical === await workspaceDirectory(shared.current.cwd)) {
                await syncBlankTuiToDefaults();
                shared.selected = "tui";
                shared.activeWorkspaceId = workspaceId;
                shared.bridge?.publish({ type: "stream", message: null });
                shared.bridge?.publish({ type: "snapshot", session: snapshot() });
              } else {
                if (shared.selected === "sdk" && shared.workspaceSessions?.session?.sessionManager.getSessionId() === id && shared.workspaceSessions.path === canonical) return;
                const wasSdk = shared.selected === "sdk";
                if (shared.workspaceSessions?.hasSession(canonical, id)) {
                  await shared.workspaceSessions.open(canonical, { sessionId: id });
                } else {
                  const all = await listAllSessions();
                  const match = all.find((item) => item.id === id && item.path === path);
                  if (!match || !match.cwd || await workspaceDirectory(match.cwd).catch(() => null) !== canonical) throw new Error("会话不属于该工作区");
                  if (match.parentSessionPath && /#[a-f\d]{8}$/i.test(match.name ?? "")) {
                    const subagents = await identifySubagentSessions(all, sessionTrashDirectory(getAgentDir()));
                    if (subagents.has(id)) throw new Error("子任务记录为只读");
                  }
                  await shared.workspaceSessions!.open(canonical, { sessionFile: path });
                }
                shared.selected = "sdk";
                shared.activeWorkspaceId = workspaceId;
                if (!wasSdk) shared.bridge?.publish({ type: "snapshot", session: snapshot() });
              }
              scheduleWorkspacesPublish(0);
            },
            async renameSession(workspaceId, id, path, name) {
              const title = name.replace(/\s+/g, " ").trim();
              if (title.length > 120) throw new Error("会话名称过长");
              await requireSavedOrRetained(workspaceId, id, path);
              if (shared.current?.sessionManager.getSessionId() === id && shared.pi) shared.pi.setSessionName(title);
              else if (!shared.workspaceSessions?.rename(id, title)) SessionManager.open(path).appendSessionInfo(title);
              if (shared.selected === "tui" && shared.current?.sessionManager.getSessionId() === id) shared.bridge?.publish({ type: "snapshot", session: snapshot() });
              await publishWorkspaces();
            },
            async deleteSession(workspaceId, id, path) {
              const workspace = await requireSavedOrRetained(workspaceId, id, path);
              if (shared.current?.sessionManager.getSessionId() === id) throw new Error("该会话正在 Pi 终端中使用，请在终端里切换到其他会话后再删除");
              const discarded = await shared.workspaceSessions?.discard(id) ?? null;
              if (discarded) {
                shared.peerTrust?.clearSession(id);
                shared.hosted?.clearSessionReverts(id);
              }
              const file = discarded?.path ?? (path || null);
              if (file) await moveSessionToTrash(file, getAgentDir());
              if (discarded?.wasActive && shared.selected === "sdk") {
                await shared.workspaceSessions!.open(workspace.path, "new");
                shared.activeWorkspaceId = workspaceId;
              }
              await publishWorkspaces();
            },
            async models() {
              if (shared.selected === "sdk") return shared.workspaceSessions?.models() ?? [];
              const active = shared.current;
              if (!active) throw new Error("没有活动会话");
              const available = active.modelRegistry.getAvailable();
              const runtime = await currentProviderRuntime().catch(() => null);
              const settings = SettingsManager.create(active.cwd, getAgentDir(), { projectTrusted: active.isProjectTrusted?.() ?? false });
              const enabledPatterns = settings.getEnabledModels();
              let filtered = available;
              if (enabledPatterns?.length) {
                filtered = filterEnabledModels(available, enabledPatterns);
              } else {
                const scoped = active.scopedModels?.map((item) => `${item.model.provider}/${item.model.id}`) ?? [];
                if (scoped.length > 0) filtered = available.filter((model) => scoped.includes(`${model.provider}/${model.id}`));
              }
              return filtered.map((model) => ({
                provider: model.provider,
                providerName: runtime?.getProvider(model.provider)?.name ?? model.provider,
                id: model.id,
                name: model.name,
              }));
            },
            async providers() {
              const runtime = await currentProviderRuntime();
              const stored = new Set((await runtime.listCredentials()).map((entry) => entry.providerId));
              return runtime.getProviders().map((provider) => ({
                id: provider.id,
                name: provider.name,
                configured: runtime.getProviderAuthStatus(provider.id).configured,
                storedCredential: stored.has(provider.id),
                methods: [provider.auth.apiKey?.login ? "api_key" : null, provider.auth.oauth ? "oauth" : null].filter((value): value is LoginMethod => value !== null),
              }));
            },
            async providerModels(providerId: string) {
              const runtime = await currentProviderRuntime();
              const settings = SettingsManager.create(snapshot().cwd, getAgentDir());
              const extraAvailable = shared.current?.modelRegistry.getAvailable();
              return getProviderModels(join(getAgentDir(), "models.json"), providerId, runtime, settings, extraAvailable);
            },
            async updateProviderModel(sessionId: string, providerId: string, change: ModelChange) {
              activeSession(sessionId);
              if (shared.selected === "tui" ? !sameSession(sessionId).isIdle() : !shared.workspaceSessions?.session?.isIdle) throw new Error("Pi 正在运行，请等待当前回复结束");
              const selectedModel = snapshot().model;
              if (change.action === "remove" && selectedModel === `${providerId}/${change.id}`) throw new Error("请先切换当前使用的模型");
              if (change.action === "save" && change.originalId && change.originalId !== change.model.id && selectedModel === `${providerId}/${change.originalId}`) throw new Error("请先切换当前使用的模型");
              const runtime = await currentProviderRuntime();
              const settings = SettingsManager.create(snapshot().cwd, getAgentDir());
              const extraAvailable = shared.current?.modelRegistry.getAvailable();
              await updateProviderModel(join(getAgentDir(), "models.json"), providerId, change, runtime, settings, extraAvailable);
              const needsRuntimeRefresh = change.action === "save" || change.action === "remove" || change.action === "base_url" || (change.action === "reset" && change.scope === "all");
              if (needsRuntimeRefresh) {
                await runtime.refresh({ providers: [providerId], allowNetwork: false });
                await shared.current?.modelRegistry.refresh({ providers: [providerId], allowNetwork: false });
                await shared.workspaceSessions?.refreshModelRuntimes({ providers: [providerId], allowNetwork: false });
              }
              await shared.workspaceSessions?.reloadSettings();
              const affectedModelId = change.action === "save"
                ? change.model.id
                : (change.action === "base_url" || (change.action === "reset" && change.scope === "all")) && selectedModel?.startsWith(`${providerId}/`)
                  ? selectedModel.slice(providerId.length + 1)
                  : null;
              if (affectedModelId && selectedModel === `${providerId}/${affectedModelId}`) {
                if (shared.selected === "sdk") {
                  try { await shared.workspaceSessions!.setModel(providerId, affectedModelId); }
                  catch { throw new Error("模型已保存，请重新选择该模型以应用新参数"); }
                }
                else {
                  const active = sameSession(sessionId);
                  const model = active.modelRegistry.find(providerId, affectedModelId);
                  if (!model || !shared.pi || !await shared.pi.setModel(model)) throw new Error("模型已保存，请重新选择该模型以应用新参数");
                  publishSnapshot(active);
                }
              }
            },
            async logoutProvider(sessionId: string, providerId: string) {
              activeSession(sessionId);
              if (shared.selected === "tui" ? !sameSession(sessionId).isIdle() : !shared.workspaceSessions?.session?.isIdle) throw new Error("Pi 正在运行，请等待当前回复结束");
              const runtime = await currentProviderRuntime();
              if (!(await runtime.listCredentials()).some((entry) => entry.providerId === providerId)) throw new Error("该提供方没有已保存的认证");
              await runtime.logout(providerId);
              await shared.current?.modelRegistry.refresh({ providers: [providerId], allowNetwork: false });
              await shared.workspaceSessions?.refreshModelRuntimes({ providers: [providerId], allowNetwork: false });
            },
            async loginProvider(providerId: string, method: LoginMethod, interaction: AuthInteraction) {
              const runtime = await currentProviderRuntime();
              await runtime.login(providerId, method, preferBrowserLogin(providerId, method, interaction));
              await runtime.refresh({ providers: [providerId], allowNetwork: false });
              await shared.current?.modelRegistry.refresh({ providers: [providerId], allowNetwork: false });
              const settings = SettingsManager.create(snapshot().cwd, getAgentDir());
              await syncNewProviderEnabledModels(providerId, runtime, settings, shared.current?.modelRegistry.getAvailable());
              await shared.workspaceSessions?.refreshModelRuntimes({ providers: [providerId], allowNetwork: false });
              await shared.workspaceSessions?.reloadSettings();
            },
            async addCustomProvider(sessionId: string, input: CustomProviderInput) {
              activeSession(sessionId);
              if (shared.selected === "tui" ? !sameSession(sessionId).isIdle() : !shared.workspaceSessions?.session?.isIdle) throw new Error("Pi 正在运行，请等待当前回复结束");
              const runtime = await currentProviderRuntime();
              if (runtime.getProvider(input.id)) throw new Error("提供方已存在");
              await addCustomProvider(join(getAgentDir(), "models.json"), input);
              await runtime.refresh({ allowNetwork: false });
              await shared.current?.modelRegistry.refresh({ allowNetwork: false });
              const settings = SettingsManager.create(snapshot().cwd, getAgentDir());
              await syncNewProviderEnabledModels(input.id, runtime, settings, shared.current?.modelRegistry.getAvailable());
              await shared.workspaceSessions?.refreshModelRuntimes({ allowNetwork: false });
              await shared.workspaceSessions?.reloadSettings();
            },
            commands() {
              const workspace = shared.workspaceSessions?.session;
              let commands: Array<{ name: string; description?: string; source?: string; sourceInfo?: { path?: string; baseDir?: string } }>;
              if (shared.selected === "tui") {
                try { commands = shared.pi?.getCommands() ?? []; }
                catch { commands = []; }
              } else {
                commands = [
                  ...(workspace?.extensionRunner.getRegisteredCommands() ?? [])
                    .map(({ invocationName, description, sourceInfo }) => ({ name: invocationName, description, source: "extension" as const, sourceInfo })),
                  ...(workspace?.settingsManager.getEnableSkillCommands() ? workspace.resourceLoader.getSkills().skills : [])
                    .map(({ name, description }) => ({ name: `skill:${name}`, description, source: "skill" as const })),
                ];
              }
              return commands.filter((command) => !isInternalWebCommand(command))
                .map(({ name, description }) => ({ name, description }));
            },
            async compact(sessionId) {
              activeSession(sessionId);
              if (shared.selected === "sdk") {
                const session = shared.workspaceSessions?.session;
                if (!session || !session.isIdle) throw new Error("请等待当前回复结束");
                await session.compact();
                shared.bridge?.publish({ type: "snapshot", session: snapshot() });
                return;
              }
              const active = sameSession(sessionId);
              if (!active.isIdle()) throw new Error("请等待当前回复结束");
              active.compact();
            },
            sessionTree(sessionId) {
              activeSession(sessionId);
              if (shared.selected === "sdk") return shared.workspaceSessions!.sessionTree();
              const active = sameSession(sessionId);
              const manager = active.sessionManager;
              const canNavigate = isContextActive(shared.commandContext) || canAcquireCommandContext();
              return projectSessionTree(manager.getSessionId(), manager.getTree(), manager.getLeafId(), {
                canNavigate,
                ...(!canNavigate ? { canNavigateReason: "当前终端会话未持有命令上下文，请在 Pi 终端输入 /web 重新打开，或切换到工作区会话后再导航分支。" } : {}),
                canAbortSummary: false,
              });
            },
            async navigateTree(sessionId, request) {
              activeSession(sessionId);
              if (shared.selected === "sdk") return shared.workspaceSessions!.navigateTree(request);
              const active = sameSession(sessionId);
              if (shared.tuiPrompts.sending || shared.tuiPrompts.length > 0) throw new Error("当前有待发送队列，请先处理队列后再切换分支");
              const targetEntry = active.sessionManager.getEntry(request.targetId);
              if (!targetEntry) throw new Error("目标节点不存在");
              if (request.targetId === active.sessionManager.getLeafId()) return { cancelled: false };
              const commandContext = await ensureCommandContext();
              if (commandContext === null) throw new Error("当前终端会话未持有命令上下文，请在 Pi 终端输入 /web 重新打开，或切换到工作区会话后再导航分支。");
              activeSession(sessionId);
              const current = sameSession(sessionId);
              if (!current.isIdle()) {
                shared.tools?.cancel();
                current.abort();
                shared.tuiStreaming = null;
                shared.bridge?.publish({ type: "stream", message: null });
              }
              const result = await commandContext.navigateTree(request.targetId, {
                summarize: request.summarize,
                customInstructions: request.customInstructions,
                replaceInstructions: request.replaceInstructions,
                label: request.label,
              });
              if (shared.current && shared.selected === "tui") publishSnapshot(shared.current);
              void publishWorkspaces();
              const editorText = !result.cancelled && targetEntry.type === "message" && targetEntry.message.role === "user"
                ? (typeof targetEntry.message.content === "string"
                  ? targetEntry.message.content
                  : targetEntry.message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"))
                : undefined;
              const leaf = shared.current?.sessionManager.getLeafEntry();
              const summaryEntryId = !result.cancelled && leaf?.type === "branch_summary" ? leaf.id : undefined;
              return {
                cancelled: result.cancelled,
                ...(editorText ? { editorText } : {}),
                ...(summaryEntryId ? { summaryEntryId } : {}),
              };
            },
            abortTreeSummary(sessionId) {
              activeSession(sessionId);
              if (shared.selected === "sdk") shared.workspaceSessions!.abortBranchSummary();
            },
            setEntryLabel(sessionId, entryId, label) {
              activeSession(sessionId);
              if (shared.selected === "sdk") return shared.workspaceSessions!.setEntryLabel(entryId, label);
              const active = sameSession(sessionId);
              if (!shared.pi) throw new Error("Pi 会话不可用");
              if (!active.sessionManager.getEntry(entryId)) throw new Error("目标节点不存在");
              shared.pi.setLabel(entryId, label);
              const manager = active.sessionManager;
              const canNavigate = isContextActive(shared.commandContext) || canAcquireCommandContext();
              return projectSessionTree(manager.getSessionId(), manager.getTree(), manager.getLeafId(), {
                canNavigate,
                ...(!canNavigate ? { canNavigateReason: "当前终端会话未持有命令上下文，请在 Pi 终端输入 /web 重新打开，或切换到工作区会话后再导航分支。" } : {}),
                canAbortSummary: false,
              });
            },
            async setModel(sessionId, provider, id) {
              activeSession(sessionId);
              if (shared.selected === "sdk") {
                await shared.workspaceSessions!.setModel(provider, id);
                shared.defaultsRevision++;
                return;
              }
              const active = sameSession(sessionId);
              if (!active.isIdle()) throw new Error("Pi 正在运行，请等待当前回复结束");
              const model = active.modelRegistry.find(provider, id);
              if (!model || !active.modelRegistry.getAvailable().some((available) => available.provider === provider && available.id === id)) throw new Error("模型不可用");
              if (!shared.pi || !await shared.pi.setModel(model)) throw new Error("模型提供方未配置认证");
              const settings = SettingsManager.create(active.cwd, undefined, { projectTrusted: active.isProjectTrusted?.() ?? false });
              settings.setDefaultModelAndProvider(model.provider, model.id);
              const enabledModels = settings.getEnabledModels();
              if (enabledModels?.length) {
                const ref = `${model.provider}/${model.id}`;
                if (!enabledModels.some((pattern) => pattern.toLowerCase() === ref.toLowerCase())) {
                  settings.setEnabledModels([...enabledModels, ref]);
                }
              }
              await settings.flush();
              if (shared.defaultsRevision > 0) {
                const desiredThinking = settings.getModelThinkingLevel(model.provider, model.id) ?? settings.getDefaultThinkingLevel();
                if (desiredThinking && shared.pi.getThinkingLevel() !== desiredThinking) {
                  shared.pi.setThinkingLevel(desiredThinking);
                }
              }
              shared.defaultsRevision++;
              shared.tuiDefaultsRevision = shared.defaultsRevision;
              shared.workspaceSessions?.markDefaultsUpdated();
              publishSnapshot(active);
            },
            async setThinkingLevel(sessionId, level) {
              activeSession(sessionId);
              const allowed = ["off", "minimal", "low", "medium", "high", "xhigh"];
              if (!allowed.includes(level)) throw new Error("推理强度无效");
              if (shared.selected === "sdk") {
                await shared.workspaceSessions!.setThinkingLevel(level);
                shared.defaultsRevision++;
                return;
              }
              const active = sameSession(sessionId);
              if (!active.isIdle()) throw new Error("Pi 正在运行，请等待当前回复结束");
              if (!active.model || !getSupportedThinkingLevels(active.model).includes(level as NonNullable<typeof active.thinkingLevel>)) throw new Error("当前模型不支持此推理强度");
              if (!shared.pi) throw new Error("Pi 会话不可用");
              const typed = level as NonNullable<typeof active.thinkingLevel>;
              shared.pi.setThinkingLevel(typed);
              const settings = SettingsManager.create(active.cwd, undefined, { projectTrusted: active.isProjectTrusted?.() ?? false });
              settings.setDefaultThinkingLevel(typed);
              if (settings.getModelThinkingLevel(active.model.provider, active.model.id) !== undefined) {
                settings.setModelThinkingLevel(active.model.provider, active.model.id, typed);
              }
              await settings.flush();
              shared.defaultsRevision++;
              shared.tuiDefaultsRevision = shared.defaultsRevision;
              shared.workspaceSessions?.markDefaultsUpdated();
              publishSnapshot(active);
            },
            config: configView,
            updateConfig: changeConfig,
            async send(sessionId, text, images = [], correlation, delivery) {
              activeSession(sessionId);
              if (shared.selected === "sdk") {
                await shared.workspaceSessions!.send(text, images, correlation, delivery);
                return;
              }
              const active = sameSession(sessionId);
              assertPromptDelivery(tuiSnapshot(), text, delivery);
              if (delivery === "followUp" && (!active.isIdle() || shared.tuiPrompts.length > 0)) {
                shared.tuiPrompts.enqueue(text, images, correlation);
                scheduleTuiQueue();
                return;
              }
              if (active.isIdle() && shared.tuiPrompts.sending) throw new PromptQueueError("队列正在发送，请稍后重试");
              await sendTui(sessionId, text, images, correlation, delivery);
            },
            async updateQueuedPrompt(sessionId, id, revision, action) {
              activeSession(sessionId);
              if (shared.selected === "sdk") { await shared.workspaceSessions!.updateQueuedPrompt(id, revision, action); return; }
              if (action.kind === "steer" && sameSession(sessionId).isIdle()) throw new PromptQueueError("当前没有可引导的执行，请先继续或发送任务");
              await shared.tuiPrompts.update(id, revision, action, (text, images, correlation) => sendTui(sessionId, text, images, correlation, "steer"));
            },
            async abort(sessionId) {
              activeSession(sessionId);
              if (shared.selected === "sdk") await shared.workspaceSessions!.stop();
              else {
                const active = sameSession(sessionId);
                if (active.isIdle() && !shared.tuiPrompts.sending) return;
                if (!shared.pi) throw new Error("Pi 会话不可用");
                shared.tools?.cancel();
                shared.bridge?.breadcrumb?.("cancel", { ...shared.operation });
                shared.pi.appendEntry(PAUSED_ENTRY);
                active.abort();
              }
            },
            async resume(sessionId, correlation) {
              activeSession(sessionId);
              if (shared.selected === "sdk") { await shared.workspaceSessions!.resume(correlation); return; }
              const active = sameSession(sessionId);
              assertModelAdmission(() => shared.hosted?.adapter.assertAdmission(), correlation, (error, fields) => shared.bridge?.reportError?.(error, fields));
              if (!active.isIdle()) throw new Error("Pi 正在运行，请等待当前回复结束");
              if (!active.model || !shared.pi) throw new Error("请先选择模型");
              if (!active.modelRegistry.hasConfiguredAuth(active.model)) throw new Error("请先连接当前模型");
              shared.operation = correlation;
              try { shared.pi.sendMessage(resumeMessage(snapshot().messages), { triggerTurn: true }); }
              catch (cause) { shared.operation = undefined; throw cause; }
            },
            sideChatList: (parentSessionId) => shared.sideChats?.listForParent(parentSessionId) ?? [],
            sideChatEnsure: (parentSessionId, sideChatId, options) => {
              if (!shared.sideChats) throw new Error("侧边对话不可用");
              return shared.sideChats.ensure(parentSessionId, sideChatId, options);
            },
            sideChatSend: (parentSessionId, sideChatId, text, options, correlation) => {
              if (!shared.sideChats) throw new Error("侧边对话不可用");
              return shared.sideChats.send(parentSessionId, sideChatId, text, options, correlation);
            },
            sideChatAbort: (sideChatId) => {
              if (!shared.sideChats) throw new Error("侧边对话不可用");
              return shared.sideChats.abort(sideChatId);
            },
            sideChatReset: (parentSessionId, sideChatId, options) => {
              if (!shared.sideChats) throw new Error("侧边对话不可用");
              return shared.sideChats.reset(parentSessionId, sideChatId, options);
            },
            sideChatConfigure: (parentSessionId, sideChatId, update) => {
              if (!shared.sideChats) throw new Error("侧边对话不可用");
              return shared.sideChats.configure(parentSessionId, sideChatId, update);
            },
            sideChatClose: (sideChatId) => {
              if (!shared.sideChats) throw new Error("侧边对话不可用");
              return shared.sideChats.close(sideChatId);
            },
            async newSession(sessionId) {
              activeSession(sessionId);
              if (shared.selected === "sdk") {
                const workspace = shared.workspaces?.get(shared.activeWorkspaceId ?? "");
                if (!workspace) throw new Error("工作区不存在");
                if (!await shared.workspaceSessions!.reuseBlank(workspace.path)) await shared.workspaceSessions!.open(workspace.path, "new");
                await publishWorkspaces();
                return;
              }
              let active = sameSession(sessionId);
              const commandContext = active.isIdle() && shared.tuiPrompts.length === 0 ? await ensureCommandContext() : null;
              activeSession(sessionId);
              active = sameSession(sessionId);
              if (!active.isIdle() || shared.tuiPrompts.length > 0 || commandContext === null) {
                await shared.workspaceSessions!.open(active.cwd, "new");
                shared.selected = "sdk";
                shared.bridge?.publish({ type: "snapshot", session: snapshot() });
                await publishWorkspaces();
                return;
              }
              const result = await commandContext.newSession({
                withSession: async (ctx) => {
                  shared.commandContext = ctx;
                  shared.replacementContext = ctx;
                  shared.replacementSessionId = ctx.sessionManager.getSessionId();
                  shared.current = ctx;
                },
              });
              if (result.cancelled) throw new Error("新会话已取消");
              await publishWorkspaces();
            },
          };
          host.addWorkspace = shared.lifecycle.wrap(host.addWorkspace);
          if (host.newQuickChat) host.newQuickChat = shared.lifecycle.wrap(host.newQuickChat);
          host.selectWorkspace = shared.lifecycle.wrap(host.selectWorkspace);
          host.newSessionInWorkspace = shared.lifecycle.wrap(host.newSessionInWorkspace);
          host.removeWorkspace = shared.lifecycle.wrap(host.removeWorkspace);
          host.selectSession = shared.lifecycle.wrap(host.selectSession);
          host.renameSession = shared.lifecycle.wrap(host.renameSession!);
          host.deleteSession = shared.lifecycle.wrap(host.deleteSession!);
          host.newSession = shared.lifecycle.wrap(host.newSession);
          host.updateConfig = shared.lifecycle.wrap(host.updateConfig);
          try {
            const platform = localFilePlatform();
            const key = platform && await localFileKey(getAgentDir(), true);
            shared.bridge = await startBridge(host, webRoot, shared.telemetry, { localFileGrant: platform && key ? { platform, key } : undefined });
            if (process.env.PI_WEBAPP_DISABLE_AUTO_STAGE !== "1") {
              shared.selfUpdater?.startBackgroundStaging({
                onChange: (status) => {
                  shared.bridge?.publish({ type: "update_state", status });
                },
              });
            }
          } catch (cause) {
            shared.selfUpdater?.stopBackgroundStaging();
            shared.selfUpdater = undefined;
            shared.fleetCoordinator?.close();
            shared.fleetCoordinator = undefined;
            // Pi RPC can acknowledge the prompt even when the /web handler fails.
            if (process.env.PI_WEBAPP_LAUNCHER_NONCE) liveUi()?.notify(`pi-webapp-start-error: ${cause instanceof Error ? cause.message : String(cause)}`, "error");
            throw cause;
          }
        }
        if (shared.tuiGeneration !== generation && isContextActive(shared.current)) {
          const activeGen = shared.tuiGeneration;
          const activeCwd = shared.current.cwd;
          const activeSessionId = shared.current.sessionManager.getSessionId();
          const activeTrusted = shared.current.isProjectTrusted?.() ?? false;
          const activeCatalog = await WebPluginCatalog.discover(activeCwd, activeTrusted);
          if (shared.tuiGeneration === activeGen && isContextActive(shared.current)) {
            shared.tuiCatalog = activeCatalog;
            await ensureCommandContext();
          }
          if (shared.selected === "tui" && shared.workspaces && shared.tuiGeneration === activeGen && isContextActive(shared.current) && shared.current.sessionManager.getSessionId() === activeSessionId) {
            const activeWorkspace = await shared.workspaces.add(activeCwd);
            if (shared.selected === "tui" && shared.tuiGeneration === activeGen && isContextActive(shared.current) && shared.current.sessionManager.getSessionId() === activeSessionId) {
              shared.activeWorkspaceId = activeWorkspace.id;
            }
          }
        }
        if (shared.stopPluginWatch === null && process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS) {
          const watchers: FSWatcher[] = [];
          let refreshTimer: ReturnType<typeof setTimeout> | null = null;
          for (const root of (process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS ?? "").split(delimiter).filter(Boolean)) {
            try {
              watchers.push(watch(join(resolve(root), "dist"), (_event, file) => {
                const name = String(file ?? "");
                if (!["client.js", "client.css"].includes(name)) return;
                if (refreshTimer) clearTimeout(refreshTimer);
                refreshTimer = setTimeout(() => shared.bridge?.publish({ type: "plugins_changed" }), 180);
              }));
            } catch (error) { shared.bridge?.publish({ type: "error", message: `插件监听失败：${root}: ${String(error)}` }); }
          }
          shared.stopPluginWatch = () => { for (const watcher of watchers) watcher.close(); if (refreshTimer) clearTimeout(refreshTimer); };
        }
        if (!shared.bridge) return;
        const bridgeUrl = shared.bridge.url;
        const opened = await openPage(bridgeUrl).catch(() => false);
        if (!shared.bridge) return;
        const ui = liveUi();
        ui?.notify(`pi-webapp: ${bridgeUrl}`, opened ? "info" : "warning");
        ui?.setStatus?.("pi-webapp", "Web 已启动 · /web 重新打开");
      } catch (cause) {
        shared.telemetry?.capture(cause, { stage: "open_web", piVersion: VERSION });
        if (!shared.bridge) { await shared.telemetry?.close(); shared.telemetry = null; }
        throw cause;
      }
  };
  pi.registerCommand("web", {
    description: WEB_COMMAND_DESCRIPTION,
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (REFRESH_COMMAND_CONTEXT_PATTERN.test(trimmed)) {
        const request = shared.pendingCommandContexts.get(trimmed);
        if (request) {
          shared.pendingCommandContexts.delete(trimmed);
          const active = shared.tuiGeneration === request.generation && isContextActive(ctx);
          if (active) shared.commandContext = ctx;
          request.resolve(active ? ctx : null);
        }
        return;
      }
      await openWeb(ctx);
    },
  });
  // Launcher-only lifecycle handshake: EOF is not a successful flush receipt.
  // A failure must reach the RPC caller before it decides whether to close stdin.
  pi.registerCommand("web-prepare-stop", {
    description: WEB_PREPARE_STOP_DESCRIPTION,
    handler: async (args, ctx) => {
      if (!/^prepare-stop-[a-f0-9-]{36}$/.test(args)) throw new Error("Launcher stop receipt ID required");
      // Pi reports a successful prompt response even when an extension command
      // throws. Send a separate, request-bound receipt instead of trusting it.
      try {
        await shared.hosted?.shutdown();
        ctx.ui.notify(`pi-webapp-stop: ${JSON.stringify({ id: args, ok: true })}`, "info");
      } catch (cause) {
        // The receipt below carries only ok:false; keep the reason in the launcher log for diagnosis.
        console.error("pi-webapp: plugin shutdown refused the stop request:", cause);
        ctx.ui.notify(`pi-webapp-stop: ${JSON.stringify({ id: args, ok: false })}`, "warning");
      }
    },
  });
  pi.registerCommand("web-dev-reload", {
    description: WEB_DEV_RELOAD_DESCRIPTION,
    handler: async (_args, ctx) => {
      if (!process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS) return;
      await ctx.waitForIdle();
      await shared.lifecycle.run(async () => {
        const sdk = shared.workspaceSessions?.session;
        if (sdk) { await sdk.waitForIdle(); await shared.workspaceSessions!.reload(); }
        const reloadContext = isContextActive(ctx) ? ctx : await ensureCommandContext();
        if (reloadContext) await reloadContext.reload();
      });
    },
  });
}
