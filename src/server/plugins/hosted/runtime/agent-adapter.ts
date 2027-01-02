import { randomUUID } from "node:crypto";
import { createToolSearchExtension, type AgentSession, type ExtensionAPI, type ExtensionFactory, type NormalizedBuildSystemPromptOptions, type ToolDefinition, type ToolExposure, type ToolNamespace } from "@earendil-works/pi-coding-agent";
import type { HostedScope, HostedToolDescriptor } from "@chengzhiyi/pi-web-protocol";
import type { RevisionRevertNotice } from "#contracts/revisions.ts";
import { extractRevisionEntityIds, formatRevertPromptSection, formatToolRevertNoticeBlock } from "../capabilities/revisions.ts";
import { assessHostedSdk, verifyHostedSdkContract, type HostedSdkAssessment } from "./sdk-contract.ts";

const TOOL_SEARCH_NAME = "tool_search";
const HOSTED_PLUGINS_SECTION = "hosted_plugins";
const HOSTED_CANVAS_REVERTS_SECTION = "hosted_canvas_reverts";
const HOSTED_WORKSPACE_TASTES_SECTION = "hosted_workspace_tastes";
const MAX_PLUGIN_DESCRIPTION_CHARS = 180;
const MAX_PLUGINS_SECTION_CHARS = 4096;
const PROMPT_FILE_EXT_RE = /(?:^|[\s"'`([\\/])[^\s"'`()[\]<>]+?(\.[a-z0-9]{1,12})(?=$|[\s"'`),.;:!?\]])/gi;

export type HostedToolTier = "core" | "extended";

/** Forward-compatible HostedToolDescriptor with progressive exposure hints. */
export type HostedToolDescriptorWithHints = HostedToolDescriptor & {
  tier?: HostedToolTier;
  summary?: string;
  keywords?: string[];
};

export interface HostedFileExtensionHints {
  /** Extensions handled by default (safe for zero-roundtrip prompt pre-activation). */
  defaultExtensions: readonly string[];
  /** All handled extensions (indexed in tool_search BM25 metadata). */
  allExtensions: readonly string[];
}

function resolveToolTier(tool: HostedToolDescriptorWithHints): HostedToolTier {
  return tool.tier === "extended" ? "extended" : "core";
}

function extractPromptExtensions(prompt: string): Set<string> {
  const found = new Set<string>();
  for (const match of prompt.matchAll(PROMPT_FILE_EXT_RE)) {
    if (match[1]) found.add(match[1].toLowerCase());
  }
  return found;
}

function collectPluginKeywords(tools: readonly HostedToolDescriptorWithHints[]): { ascii: string[]; localized: string[] } {
  const ascii = new Set<string>();
  const localized = new Set<string>();
  for (const tool of tools) {
    if (!Array.isArray(tool.keywords)) continue;
    for (const raw of tool.keywords) {
      const term = String(raw).trim();
      if (!term) continue;
      if (/^[a-zA-Z0-9._-]+$/.test(term)) ascii.add(term.toLowerCase());
      else localized.add(term);
    }
  }
  return { ascii: [...ascii], localized: [...localized] };
}

function truncateSummary(text: string, max = MAX_PLUGIN_DESCRIPTION_CHARS): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine.length <= max) return firstLine;
  return `${firstLine.slice(0, max - 1).trimEnd()}…`;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export interface HostedAgentPolicy {
  enabled: boolean;
  allowlist?: readonly string[];
  planMode?: boolean;
  exposure?: "direct" | "model-only" | "codemode" | "deferred";
  allowNested?: boolean;
}
export interface HostedAgentService {
  /** Scope is host-authenticated, never read from tool input. Convert domain results here. */
  invoke(pluginId: string, request: { requestId: string; scope: HostedScope; kind: "tool" | "action"; action: string; input: unknown }, signal?: AbortSignal): ReturnType<ToolDefinition["execute"]>;
  policy(pluginId: string, scope: HostedScope): HostedAgentPolicy;
  /** Optional catalog metadata for tool_search BM25 indexing and compact deferred prompt listings. */
  namespace?(pluginId: string): ToolNamespace | undefined;
  /** Optional check for whether a plugin has an open authoring view in this session (used on compaction reclaim). */
  hasOpenView?(pluginId: string, scope: HostedScope): boolean;
  /** Optional file extensions handled by this plugin for BM25 indexing and prompt file pre-activation. */
  fileExtensions?(pluginId: string): HostedFileExtensionHints | undefined;
  /** Optional hook to consume pending canvas revert notices for system prompt injection on turn start. */
  consumeRevertNoticesForPrompt?(sessionId: string): RevisionRevertNotice[];
  /** Optional hook to peek unconsumed canvas revert notices for a specific plugin/entity (or aliases). */
  peekRevertNoticesForEntity?(sessionId: string, pluginId: string, entityId?: string | readonly string[]): RevisionRevertNotice[];
  /** Optional hook to consume unconsumed canvas revert notices for a specific plugin/entity (or aliases) during tool calls. */
  consumeRevertNoticesForEntity?(sessionId: string, pluginId: string, entityId?: string | readonly string[]): RevisionRevertNotice[];
  /** Optional panel alias prefix (e.g. "drawing:") used to normalize entityId values from tool arguments/results. */
  panelAliasPrefix?(pluginId: string): string | undefined;
  /** Optional hook to read active workspace + global creative tastes for system prompt injection on turn start. */
  readTastePromptSection?(scope: HostedScope, activePluginIds: readonly string[]): Promise<string> | string;
}
interface Binding {
  pi: ExtensionAPI;
  scope: HostedScope;
  busy: boolean;
  disposed: boolean;
  ready: boolean;
  compatible?: boolean;
  missing?: string[];
  handlers: Array<() => void>;
  owned: Map<string, string>;
  definitions: Map<string, ToolDefinition>;
  searchRequested: boolean;
  activatedPlugins: Set<string>;
  session?: AgentSession;
  off?: () => void;
}

/** One host-owned extension per AgentSession; no plugin code is imported into this realm. */
export class HostedAgentAdapter {
  private readonly bindings = new Set<Binding>();
  private readonly descriptors = new Map<string, HostedToolDescriptorWithHints[]>();
  private readonly pendingActivations = new Map<string, Set<string>>();
  private frozen = false;
  private readonly waiters = new Set<() => void>();
  private readonly admissionListeners = new Set<() => void>();
  onThaw(listener: () => void): () => void { this.admissionListeners.add(listener); return () => { this.admissionListeners.delete(listener); }; }
  private readonly service: HostedAgentService;
  private sdkContract?: HostedSdkAssessment;
  private verification?: Promise<HostedSdkAssessment>;
  verifyCompatibility(): Promise<HostedSdkAssessment> {
    if (!this.verification) {
      this.verification = verifyHostedSdkContract().then(result => {
        this.sdkContract = result;
        for (const binding of this.bindings) if (binding.ready && !binding.disposed) {
          try { this.publish(binding); } catch { binding.compatible = false; binding.missing = ["sdk-tool-publication"]; }
        }
        return result;
      });
    }
    return this.verification;
  }
  constructor(service: HostedAgentService) {
    this.service = service;

  }
  get compatibilityIssues() { return [...this.bindings].filter(binding => binding.compatible === false).map(binding => ({ sessionId: binding.scope.sessionId, missing: binding.missing ?? [] })); }
  get isFrozen(): boolean { return this.frozen; }
  assertAdmission(): void { if (this.frozen) throw Object.assign(new Error("Hosted tools are switching; retry after thaw"), { code: "hosted_admission_blocked" }); }
  private notify(): void { for (const wake of this.waiters) wake(); this.waiters.clear(); }
  private async until(test: () => boolean): Promise<void> {
    while (!test()) await new Promise<void>(resolve => this.waiters.add(resolve));
  }
  /** Closes admission synchronously, then drains every retained session to agent_settled. */
  async freeze(timeoutMs = 30_000): Promise<void> {
    if (this.frozen) throw new Error("Hosted adapter already frozen");
    this.frozen = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.until(() => !this.frozen || [...this.bindings].every(binding => binding.compatible === false || !binding.busy)), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("Hosted agent settlement timed out; current chat admission restored"), { code: "agent_settlement_timeout" })), timeoutMs);
      })]);
    } catch (error) { this.thaw(); throw error; }
    finally { clearTimeout(timer); }
  }
  thaw(): void { this.frozen = false; this.notify(); for (const listener of this.admissionListeners) listener(); }

  /** Use as an inline SDK extension or call from pi-host's long-lived TUI extension. */
  extension(scope: HostedScope): ExtensionFactory {
    return async pi => { await this.verifyCompatibility(); this.install(pi, scope); };
  }
  /** Call from the parent's TUI session_start with authenticated context scope. */
  mountTui(pi: ExtensionAPI, scope: HostedScope): () => void {
    const binding = this.install(pi, scope);
    binding.ready = true;
    try { this.publish(binding); } catch (error) { this.release(binding); throw error; }
    return () => this.release(binding);
  }
  private install(pi: ExtensionAPI, scope: HostedScope): Binding {
    const queued = this.pendingActivations.get(scope.sessionId);
    const binding: Binding = { pi, scope: { ...scope }, busy: false, disposed: false, ready: false, handlers: [], owned: new Map(), definitions: new Map(), searchRequested: false, activatedPlugins: new Set(queued) };
    if (queued) this.pendingActivations.delete(scope.sessionId);
    this.bindings.add(binding);
    if (typeof pi.on !== "function") { binding.compatible = false; binding.missing = ["on"]; return binding; }
    const listen = (unsubscribe: unknown) => {
      if (typeof unsubscribe !== "function") throw new Error("SDK event subscription cannot be released");
      binding.handlers.push(unsubscribe as () => void);
    };
    try {
      listen(pi.on("before_agent_start", async event => {
        // Automatic work belongs to an already-admitted run until final settlement.
        while (this.frozen && binding.compatible !== false && !binding.busy && !binding.disposed) await new Promise<void>(resolve => this.waiters.add(resolve));
        if (binding.disposed) throw new Error("Hosted session disposed");
        if (binding.compatible === true && binding.ready) {
          if (event?.messageType === "user" && typeof event.prompt === "string") {
            this.preactivateForPromptExtensions(binding, event.prompt);
          }
          for (const pluginId of binding.activatedPlugins) this.activateDeferredForPlugin(binding, pluginId);
          this.applyDeferredPluginsPrompt(binding, event?.systemPromptOptions);
          this.applyCanvasRevertsPrompt(binding, event?.systemPromptOptions);
          await this.applyWorkspaceTastesPrompt(binding, event?.systemPromptOptions);
        }
        binding.busy = binding.compatible !== false;
      }));
      listen(pi.on("agent_settled", () => { binding.busy = false; this.notify(); }));
      listen(pi.on("session_compact", () => {
        if (binding.disposed || binding.compatible !== true || !binding.ready) return;
        this.reclaimInactiveDeferredTools(binding);
      }));
      listen(pi.on("tool_call", event => {
        const pluginId = binding.owned.get(event.toolName);
        if (!pluginId) return;
        const descriptor = this.descriptors.get(pluginId)?.find(tool => tool.name === event.toolName);
        if (!descriptor || !this.allowed(binding, pluginId, descriptor, !!event.parentToolCallId)) return { block: true, reason: "Hosted tool denied by host policy" };
      }));
      listen(pi.on("session_start", () => { binding.ready = true; this.publish(binding); }));
      listen(pi.on("session_shutdown", () => this.release(binding)));
    } catch {
      for (const off of binding.handlers) { try { off(); } catch {} } binding.handlers = [];
      binding.compatible = false; binding.missing = ["hosted-lifecycle-events"];
    }
    return binding;
  }
  /** Bind after createAgentSession, before exposing it to prompts. Includes background sessions. */
  attach(session: AgentSession): () => void {
    const binding = [...this.bindings].find(item => item.scope.sessionId === session.sessionManager.getSessionId() && !item.session);
    if (!binding) throw new Error("Hosted inline extension missing for this session");
    if (!session.isIdle) throw new Error("Cannot attach hosted adapter to a running session");
    binding.session = session;
    binding.ready = true;
    binding.off = session.subscribe(event => { if (event.type === "agent_settled") { binding.busy = false; this.notify(); } });
    try { this.publish(binding); } catch (error) { this.release(binding); throw error; }
    return () => this.release(binding);
  }
  /** Cleanup for a failed SDK construction before attach returned a disposer. */
  releasePending(sessionId: string): void {
    for (const binding of this.bindings) if (!binding.session && !binding.ready && binding.scope.sessionId === sessionId) this.release(binding);
  }
  private release(binding: Binding): void {
    if (binding.disposed) return;
    binding.disposed = true; binding.off?.();
    for (const off of binding.handlers) off();
    binding.handlers.length = 0; binding.definitions.clear(); binding.activatedPlugins.clear();
    this.pendingActivations.delete(binding.scope.sessionId);
    this.bindings.delete(binding); this.notify();
  }
  /** Eagerly expose a plugin's core deferred tools in a specific session (e.g., when the user opens its view). */
  activatePluginTools(sessionId: string, pluginId: string, options?: { includeExtended?: boolean }): boolean {
    const binding = [...this.bindings].find(item => item.scope.sessionId === sessionId && !item.disposed);
    if (!binding) {
      let queued = this.pendingActivations.get(sessionId);
      if (!queued) { queued = new Set(); this.pendingActivations.set(sessionId, queued); }
      queued.add(pluginId);
      return false;
    }
    binding.activatedPlugins.add(pluginId);
    if (!binding.ready || binding.compatible !== true || binding.busy || this.frozen) return false;
    return this.activateDeferredForPlugin(binding, pluginId, options?.includeExtended === true);
  }
  /** Demote a plugin's active deferred tools back to deferred in a specific session (KV-cache-safe when called at stable boundaries). */
  deactivatePluginTools(sessionId: string, pluginId: string): boolean {
    const binding = [...this.bindings].find(item => item.scope.sessionId === sessionId && !item.disposed);
    if (!binding) {
      this.pendingActivations.get(sessionId)?.delete(pluginId);
      return false;
    }
    binding.activatedPlugins.delete(pluginId);
    if (!binding.ready || binding.compatible !== true || binding.busy || this.frozen) return false;
    const active = binding.pi.getActiveTools();
    const next = active.filter(name => {
      if (binding.owned.get(name) !== pluginId) return true;
      return binding.definitions.get(name)?.exposure !== "deferred";
    });
    if (sameStringList(active, next)) return false;
    binding.pi.setActiveTools(next);
    return true;
  }
  /** Reclaim inactive deferred tools on compaction (where prompt prefix cache is already rebuilt). */
  private reclaimInactiveDeferredTools(binding: Binding): boolean {
    const active = binding.pi.getActiveTools();
    const openPlugins = new Set<string>();
    for (const pluginId of this.descriptors.keys()) {
      const isOpen = this.service.hasOpenView
        ? this.service.hasOpenView(pluginId, binding.scope)
        : binding.activatedPlugins.has(pluginId);
      if (isOpen) openPlugins.add(pluginId);
      else binding.activatedPlugins.delete(pluginId);
    }
    const descriptorByName = new Map<string, HostedToolDescriptorWithHints>();
    for (const tools of this.descriptors.values()) {
      for (const tool of tools) descriptorByName.set(tool.name, tool);
    }
    const next = active.filter(name => {
      const pluginId = binding.owned.get(name);
      if (!pluginId) return true;
      if (binding.definitions.get(name)?.exposure !== "deferred") return true;
      if (!openPlugins.has(pluginId)) return false;
      // Even for open views, reclaim transiently searched extended tools on compaction while retaining core tools.
      const tool = descriptorByName.get(name);
      if (!tool) return false;
      const pluginTools = this.descriptors.get(pluginId) ?? [];
      const hasCore = pluginTools.some(item => resolveToolTier(item) === "core");
      return !hasCore || resolveToolTier(tool) === "core";
    });
    if (sameStringList(active, next)) return false;
    binding.pi.setActiveTools(next);
    return true;
  }
  private preactivateForPromptExtensions(binding: Binding, prompt: string): void {
    if (!this.service.fileExtensions) return;
    const mentioned = extractPromptExtensions(prompt);
    if (!mentioned.size) return;
    for (const pluginId of this.descriptors.keys()) {
      const hints = this.service.fileExtensions(pluginId);
      if (!hints?.defaultExtensions.length) continue;
      if (hints.defaultExtensions.some(ext => mentioned.has(ext.toLowerCase()))) {
        this.activateDeferredForPlugin(binding, pluginId, false);
      }
    }
  }
  private activateDeferredForPlugin(binding: Binding, pluginId: string, includeExtended = false): boolean {
    const active = binding.pi.getActiveTools();
    // Respect restricted tool loadouts (such as detached read-only plan sessions that stripped tool_search).
    if (binding.searchRequested && !active.includes(TOOL_SEARCH_NAME)) return false;
    const activeSet = new Set(active);
    const pluginTools = this.descriptors.get(pluginId) ?? [];
    const hasCore = pluginTools.some(tool => resolveToolTier(tool) === "core" && this.allowed(binding, pluginId, tool));
    const toAdd: string[] = [];
    for (const tool of pluginTools) {
      if (activeSet.has(tool.name)) continue;
      if (binding.definitions.get(tool.name)?.exposure !== "deferred") continue;
      if (!this.allowed(binding, pluginId, tool)) continue;
      if (!includeExtended && hasCore && resolveToolTier(tool) === "extended") continue;
      toAdd.push(tool.name);
    }
    if (!toAdd.length) return false;
    binding.pi.setActiveTools([...active, ...toAdd]);
    return true;
  }
  private applyDeferredPluginsPrompt(binding: Binding, options: NormalizedBuildSystemPromptOptions | undefined): void {
    if (!options) return;
    const active = new Set(binding.pi.getActiveTools());
    if (!active.has(TOOL_SEARCH_NAME)) return;
    const entries: Array<{ id: string; name: string; description?: string; tools: string[]; hasActiveTools: boolean; keywords: string[]; extensions: string[] }> = [];
    for (const [pluginId, descriptors] of this.descriptors) {
      const unloaded = descriptors
        .filter(tool => binding.definitions.get(tool.name)?.exposure === "deferred" && !active.has(tool.name) && this.allowed(binding, pluginId, tool))
        .map(tool => tool.name);
      if (!unloaded.length) continue;
      const hasActiveTools = descriptors.some(tool => active.has(tool.name));
      const ns = this.service.namespace?.(pluginId);
      const { localized } = collectPluginKeywords(descriptors);
      const extensions = [...(this.service.fileExtensions?.(pluginId)?.allExtensions ?? [])];
      entries.push({ id: pluginId, name: ns?.name || pluginId, description: ns?.description, tools: unloaded, hasActiveTools, keywords: localized.slice(0, 6), extensions });
    }
    if (!entries.length) return;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const intro = `Installed interactive plugins whose tools are deferred until needed. Call \`${TOOL_SEARCH_NAME}\` with English keywords (such as the plugin name, file extension, or tool name) to load a plugin's tools before using them:`;
    const lines = [intro];
    let length = intro.length;
    let remaining = entries.length;
    for (const entry of entries) {
      const summary = entry.description ? truncateSummary(entry.description) : "";
      const extTag = entry.extensions.length ? ` [${entry.extensions.join(", ")}]` : "";
      const kwTag = entry.keywords.length ? ` (${entry.keywords.join("/")})` : "";
      const toolLabel = entry.hasActiveTools ? "extra tools" : "tools";
      const head = `- ${entry.name}${extTag}${kwTag} (\`${entry.id}\`, ${toolLabel}: ${entry.tools.join(", ")})`;
      const line = summary ? `${head}: ${summary}` : head;
      const nextLen = length + 1 + line.length;
      if (lines.length > 1 && nextLen > MAX_PLUGINS_SECTION_CHARS - 96) {
        lines.push(`- … ${remaining} more plugin${remaining === 1 ? "" : "s"}; use \`${TOOL_SEARCH_NAME}\` to discover their tools.`);
        break;
      }
      lines.push(line);
      length = nextLen;
      remaining--;
    }
    options.sections[HOSTED_PLUGINS_SECTION] = lines.join("\n");
  }
  private applyCanvasRevertsPrompt(binding: Binding, options: NormalizedBuildSystemPromptOptions | undefined): void {
    if (!options || !this.service.consumeRevertNoticesForPrompt) return;
    const notices = this.service.consumeRevertNoticesForPrompt(binding.scope.sessionId);
    if (!notices.length) return;
    options.sections[HOSTED_CANVAS_REVERTS_SECTION] = formatRevertPromptSection(notices);
  }
  private async applyWorkspaceTastesPrompt(binding: Binding, options: NormalizedBuildSystemPromptOptions | undefined): Promise<void> {
    if (!options || !this.service.readTastePromptSection) return;
    try {
      const openPlugins = [...this.descriptors.keys()].filter(id => this.service.hasOpenView?.(id, binding.scope));
      const activePlugins = openPlugins.length ? openPlugins : [...binding.activatedPlugins];
      const section = await this.service.readTastePromptSection(binding.scope, activePlugins);
      if (section && section.trim()) options.sections[HOSTED_WORKSPACE_TASTES_SECTION] = section.trim();
    } catch { /* taste prompt enrichment must never block a turn */ }
  }
  private allowed(binding: Binding, pluginId: string, tool: HostedToolDescriptor, nested = false): boolean {
    const policy = this.service.policy(pluginId, binding.scope);
    return this.sdkContract?.supported === true && binding.compatible === true && policy.enabled && (!policy.allowlist || policy.allowlist.includes(tool.name))
      && (!policy.planMode || tool.readonly === true) && (!nested || policy.allowNested === true);
  }
  /** Only while frozen and fully settled. Empty tools hides a plugin using host-only tombstones. */
  change(pluginId: string, tools: readonly HostedToolDescriptor[]): void {
    if (!this.frozen || [...this.bindings].some(binding => binding.busy)) throw new Error("Descriptor changes require frozen agent_settled boundary");
    const copy = structuredClone(tools) as HostedToolDescriptor[];
    this.validateChange(pluginId, copy);
    this.descriptors.set(pluginId, copy);
    if (!copy.length) {
      for (const binding of this.bindings) binding.activatedPlugins.delete(pluginId);
      for (const queued of this.pendingActivations.values()) queued.delete(pluginId);
    }
    for (const binding of this.bindings) if (binding.ready) this.publish(binding);
  }
  /** Parent preflight before supervisor commit; repeat at change to catch intervening owners. */
  validateChange(pluginId: string, tools: readonly HostedToolDescriptor[]): void {
    for (const binding of this.bindings) if (binding.compatible !== false) for (const [name, owner] of binding.owned) this.assertOwner(binding, owner, name);
    const names = new Set<string>();
    for (const tool of tools) {
      if (!tool.name || !tool.action || !tool.parameters || tool.parameters.type !== "object" || names.has(tool.name)) throw new Error("Invalid hosted tool descriptor");
      names.add(tool.name);
      for (const [other, descriptors] of this.descriptors) if (other !== pluginId && descriptors.some(item => item.name === tool.name)) throw new Error(`Hosted tool ownership conflict: ${tool.name}`);
      for (const binding of this.bindings) if (binding.compatible !== false) this.assertOwner(binding, pluginId, tool.name);
    }
  }
  private assertOwner(binding: Binding, pluginId: string, name: string): void {
    const owner = binding.owned.get(name);
    if (owner && owner !== pluginId) throw new Error(`Hosted tool ownership conflict: ${name}`);
    const current = binding.pi.getAllTools().find(tool => tool.name === name);
    if (current && (!owner || current.parameters !== binding.definitions.get(name)?.parameters)) throw new Error(`Tool already belongs to another extension or builtin: ${name}`);
  }
  private publish(binding: Binding): void {
    if (!this.sdkContract) { void this.verifyCompatibility(); return; }
    if (!this.sdkContract.supported) { binding.compatible = false; binding.missing = this.sdkContract.missing; return; }
    if (binding.compatible === undefined) {
      const assessment = assessHostedSdk(binding.pi);
      binding.compatible = assessment.supported; binding.missing = assessment.missing;
    }
    if (!binding.compatible) return;
    // Preflight every name (including removals) before modifying any registry entry.
    for (const [name, owner] of binding.owned) this.assertOwner(binding, owner, name);
    for (const [id, tools] of this.descriptors) for (const tool of tools) this.assertOwner(binding, id, tool.name);
    const priorExposures = new Map<string, ToolExposure>();
    for (const [name, def] of binding.definitions) priorExposures.set(name, def.exposure ?? "direct");
    const live = new Set<string>();
    let hasDeferred = false;
    for (const [id, tools] of this.descriptors) {
      const baseNamespace = this.service.namespace?.(id);
      const extTokens = (this.service.fileExtensions?.(id)?.allExtensions ?? []).map(ext => ext.replace(/^\./, ""));
      const { ascii: pluginKeywords } = collectPluginKeywords(tools);
      const searchHintTokens = [...new Set([...extTokens, ...pluginKeywords])];
      const namespace: ToolNamespace | undefined = baseNamespace || searchHintTokens.length
        ? {
          name: baseNamespace?.name || id,
          ...(baseNamespace?.description ? { description: baseNamespace.description } : {}),
          ...(baseNamespace?.instructions || searchHintTokens.length
            ? { instructions: [baseNamespace?.instructions, searchHintTokens.join(" ")].filter(Boolean).join(" ") }
            : {}),
        }
        : undefined;
      for (const tool of tools) {
        binding.owned.set(tool.name, id);
        if (!this.allowed(binding, id, tool)) continue;
        live.add(tool.name);
        const policy = this.service.policy(id, binding.scope);
        const requested = policy.exposure ?? "direct";
        // model-only makes nested denial an SDK registry property as well as an
        // event guard. Missing parent metadata cannot silently grant nested use.
        const exposure: ToolExposure = !policy.allowNested && requested === "direct" ? "model-only" : requested;
        if (exposure === "deferred") hasDeferred = true;
        const definition: ToolDefinition = {
          name: tool.name, label: tool.label, description: tool.description,
          ...(namespace ? { namespace } : {}),
          parameters: structuredClone(tool.parameters) as ToolDefinition["parameters"], exposure,
          execute: async (_toolCallId, input, signal) => {
            if (!this.allowed(binding, id, tool)) throw new Error("Hosted tool denied by host policy");
            const prefix = this.service.panelAliasPrefix?.(id);
            const inputEntityIds = extractRevisionEntityIds(input, prefix);
            // Provider call IDs are opaque (e.g. call_…|fc_…), not host lease IDs.
            // A fresh invocation ID also isolates reused call IDs across sessions/turns.
            let result: Awaited<ReturnType<ToolDefinition["execute"]>>;
            try {
              result = await this.service.invoke(id, { requestId: randomUUID(), scope: { ...binding.scope }, kind: "tool", action: tool.action, input }, signal);
            } catch (cause) {
              const pending = this.service.peekRevertNoticesForEntity?.(binding.scope.sessionId, id, inputEntityIds.length ? inputEntityIds : undefined) ?? [];
              if (pending.length > 0) {
                const notices = this.service.consumeRevertNoticesForEntity?.(binding.scope.sessionId, id, inputEntityIds.length ? inputEntityIds : undefined) ?? pending;
                const noticeBlock = formatToolRevertNoticeBlock(notices);
                const err = cause instanceof Error ? cause : new Error(String(cause));
                const annotated = Object.assign(new Error(`${err.message}\n\n${noticeBlock}`), {
                  ...((cause && typeof cause === "object") ? cause : {}),
                  revertNotices: notices,
                });
                throw annotated;
              }
              throw cause;
            }
            if (this.service.consumeRevertNoticesForEntity) {
              const resultEntityIds = extractRevisionEntityIds(result?.details, prefix);
              const candidateEntityIds = [...new Set([...resultEntityIds, ...inputEntityIds])];
              const notices = this.service.consumeRevertNoticesForEntity(
                binding.scope.sessionId,
                id,
                candidateEntityIds.length ? candidateEntityIds : undefined,
              );
              if (notices.length > 0 && result && Array.isArray(result.content)) {
                return {
                  ...result,
                  content: [{ type: "text" as const, text: formatToolRevertNoticeBlock(notices) }, ...result.content],
                };
              }
            }
            return result;
          },
        };
        binding.pi.registerTool(definition); binding.definitions.set(tool.name, definition);
      }
    }
    for (const name of binding.owned.keys()) if (!live.has(name)) {
      // No old schema, worker closure, action, renderer or plugin object survives hiding.
      const tombstone: ToolDefinition = { name, label: name, description: "Unavailable host tool", parameters: { type: "object", properties: {} } as ToolDefinition["parameters"], exposure: "hidden", execute: unavailable };
      binding.pi.registerTool(tombstone); binding.definitions.set(name, tombstone);
    }
    if (hasDeferred && !binding.pi.getAllTools().some(tool => tool.name === TOOL_SEARCH_NAME)) {
      createToolSearchExtension()(binding.pi);
    }
    // SDK refresh preserves prior active names even when direct -> codemode/deferred.
    // Never let an old declaration silently defeat a host exposure change, while
    // preserving deferred tools that were explicitly loaded in this session.
    const currentActive = binding.pi.getActiveTools();
    const searchSuppressed = binding.searchRequested && !currentActive.includes(TOOL_SEARCH_NAME);
    const nextActive = currentActive.filter(name => {
      const definition = binding.definitions.get(name);
      if (!definition) return true;
      if (definition.exposure === "direct" || definition.exposure === "model-only") return true;
      if (definition.exposure === "deferred") {
        const owner = binding.owned.get(name);
        return priorExposures.get(name) === "deferred" || (owner !== undefined && binding.activatedPlugins.has(owner));
      }
      return false;
    });
    if (hasDeferred) {
      if (!binding.searchRequested) {
        if (!nextActive.includes(TOOL_SEARCH_NAME)) nextActive.push(TOOL_SEARCH_NAME);
        binding.searchRequested = true;
      }
      if (!searchSuppressed) {
        for (const pluginId of binding.activatedPlugins) {
          const pluginTools = this.descriptors.get(pluginId) ?? [];
          const hasCore = pluginTools.some(item => resolveToolTier(item) === "core" && this.allowed(binding, pluginId, item));
          for (const tool of pluginTools) {
            if (hasCore && resolveToolTier(tool) === "extended") continue;
            if (binding.definitions.get(tool.name)?.exposure === "deferred" && !nextActive.includes(tool.name)) {
              nextActive.push(tool.name);
            }
          }
        }
      }
    } else if (binding.searchRequested) {
      const hasExternalSearchable = binding.pi.getAllTools().some(tool =>
        !binding.owned.has(tool.name) && (tool.exposure === "deferred" || tool.exposure === "codemode"),
      );
      if (!hasExternalSearchable) {
        const idx = nextActive.indexOf(TOOL_SEARCH_NAME);
        if (idx >= 0) nextActive.splice(idx, 1);
      }
      binding.searchRequested = false;
    }
    if (!sameStringList(currentActive, nextActive)) binding.pi.setActiveTools(nextActive);
  }
  /** UI actions share policy and admission. Explicit action allowlisting belongs to the service. */
  async invokeAction(pluginId: string, scope: HostedScope, action: string, input: unknown, signal?: AbortSignal): ReturnType<ToolDefinition["execute"]> {
    this.assertAdmission();
    if (this.sdkContract?.supported !== true) throw new Error("Hosted SDK capabilities are unavailable for this session");
    if ([...this.bindings].some(binding => binding.scope.sessionId === scope.sessionId && binding.compatible === false)) throw new Error("Hosted SDK capabilities are unavailable for this session");
    const policy = this.service.policy(pluginId, scope);
    if (!policy.enabled || policy.planMode || policy.allowlist) throw new Error("Hosted action denied by host policy");
    return this.service.invoke(pluginId, { requestId: randomUUID(), scope, kind: "action", action, input }, signal);
  }
}
async function unavailable(): ReturnType<ToolDefinition["execute"]> { throw new Error("Hosted tool unavailable"); }
