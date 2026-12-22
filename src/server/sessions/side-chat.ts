import { randomUUID } from "node:crypto";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { BridgeEvent, SideChatMode, SideChatView, ViewMessage } from "#contracts/bridge-contract.ts";
import type { DiagnosticFields, ErrorCorrelation } from "#contracts/telemetry.ts";
import { opaqueError } from "#contracts/telemetry.ts";
import { assertModelAdmission, installModelTransport } from "../models/model-transport.ts";
import { closeAgentSession } from "./lifecycle.ts";
import { contentBlocks, projectEntry } from "./view.ts";

export const SIDE_CHAT_READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
const MAX_SIDE_CHATS = 16;

function defaultSideChatId(parentSessionId: string): string {
  return `side-${parentSessionId}`;
}

function toValidMemorySessionId(sideChatId: string): string {
  const cleaned = sideChatId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
  return cleaned || `side-${randomUUID()}`;
}

const SIDE_CHAT_SYSTEM_PROMPT = [
  "You are answering inside an ephemeral side conversation (/btw) alongside the user's main conversation.",
  "Any earlier messages before the user's side question are a read-only snapshot from the main conversation for background context.",
  "Keep answers concise, direct, and helpful. Never modify files or claim you made changes to the workspace.",
].join(" ");

export interface SideChatParentContext {
  parentSessionId: string;
  cwd: string;
  branch: readonly SessionEntry[];
  model?: ExtensionContext["model"];
  thinkingLevel?: ThinkingLevel;
  modelRuntime?: ModelRuntime;
}

export interface SideChatOpenOptions {
  mode?: SideChatMode;
  includeParentContext?: boolean;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

export interface SideChatConfigUpdate {
  mode?: SideChatMode;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

export interface SideChatManagerOptions {
  publish: (event: BridgeEvent) => void;
  resolveParent: (parentSessionId: string) => Promise<SideChatParentContext>;
  isProjectTrusted?: (cwd: string) => boolean;
  assertAdmission?: () => void;
  reportError?: (cause: unknown, context: DiagnosticFields) => string | undefined;
  createSession?: typeof createAgentSession;
  createModelRuntime?: () => Promise<ModelRuntime>;
}

interface SideChatRuntime {
  sideChatId: string;
  parentSessionId: string;
  cwd: string;
  mode: SideChatMode;
  includeParentContext: boolean;
  parentMessageCount: number;
  baseEntryCount: number;
  session: AgentSession;
  detach: () => void;
  streaming: ViewMessage | null;
  error?: string;
  closing: boolean;
  touchedAt: number;
  agentErrorReported?: boolean;
}

/**
 * Copy a parent session's branch into a protocol-safe read-only snapshot.
 * Trims any trailing assistant tool-call turns whose tool results have not
 * landed yet (which happens when the main agent is mid-execution).
 */
export function sanitizeParentBranch(branch: readonly SessionEntry[]): {
  entries: SessionEntry[];
  parentMessageCount: number;
} {
  let end = branch.length;
  while (end > 0) {
    const resolvedToolCalls = new Set<string>();
    for (let i = 0; i < end; i++) {
      const entry = branch[i]!;
      if (entry.type === "message" && entry.message.role === "toolResult" && typeof entry.message.toolCallId === "string") {
        resolvedToolCalls.add(entry.message.toolCallId);
      }
    }
    let trimIndex = -1;
    for (let i = 0; i < end; i++) {
      const entry = branch[i]!;
      if (entry.type !== "message" || entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
      const hasUnresolvedCall = entry.message.content.some(
        (part) => part && typeof part === "object" && part.type === "toolCall" && typeof part.id === "string" && !resolvedToolCalls.has(part.id),
      );
      if (hasUnresolvedCall) {
        trimIndex = i;
        break;
      }
    }
    if (trimIndex === -1) break;
    end = trimIndex;
  }

  const kept = branch.slice(0, end);
  let parentMessageCount = 0;
  for (const entry of kept) {
    if (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")) {
      parentMessageCount++;
    }
  }
  return {
    entries: structuredClone(kept),
    parentMessageCount,
  };
}

export class SideChatManager {
  private readonly chats = new Map<string, SideChatRuntime>();
  private readonly pending = new Map<string, Promise<SideChatRuntime>>();
  private readonly publish: (event: BridgeEvent) => void;
  private readonly resolveParent: (parentSessionId: string) => Promise<SideChatParentContext>;
  private readonly isProjectTrusted: (cwd: string) => boolean;
  private readonly assertAdmission?: () => void;
  private readonly reportError?: (cause: unknown, context: DiagnosticFields) => string | undefined;
  private readonly createSessionFn: typeof createAgentSession;
  private readonly createModelRuntimeFn?: () => Promise<ModelRuntime>;
  private fallbackModelRuntime: Promise<ModelRuntime> | null = null;
  private disposed = false;

  constructor(options: SideChatManagerOptions) {
    this.publish = options.publish;
    this.resolveParent = options.resolveParent;
    this.isProjectTrusted = options.isProjectTrusted ?? (() => false);
    this.assertAdmission = options.assertAdmission;
    this.reportError = options.reportError;
    this.createSessionFn = options.createSession ?? createAgentSession;
    this.createModelRuntimeFn = options.createModelRuntime;
  }

  private getFallbackModelRuntime(): Promise<ModelRuntime> {
    if (!this.fallbackModelRuntime) {
      const agentDir = getAgentDir();
      this.fallbackModelRuntime = (this.createModelRuntimeFn
        ? this.createModelRuntimeFn()
        : ModelRuntime.create({
            authPath: `${agentDir}/auth.json`,
            modelsPath: `${agentDir}/models.json`,
          })
      ).catch((error) => {
        this.fallbackModelRuntime = null;
        throw error;
      });
    }
    return this.fallbackModelRuntime;
  }

  private snapshotOf(runtime: SideChatRuntime): SideChatView {
    const branch = runtime.session.sessionManager.getBranch();
    const sideEntries = branch.slice(runtime.baseEntryCount);
    const messages: ViewMessage[] = [];
    for (const entry of sideEntries) {
      const projected = projectEntry(entry);
      if (projected) messages.push(projected);
    }
    return {
      sideChatId: runtime.sideChatId,
      parentSessionId: runtime.parentSessionId,
      cwd: runtime.cwd,
      mode: runtime.mode,
      includeParentContext: runtime.includeParentContext,
      parentMessageCount: runtime.parentMessageCount,
      model: runtime.session.model ? `${runtime.session.model.provider}/${runtime.session.model.id}` : null,
      thinkingLevel: runtime.session.thinkingLevel,
      thinkingLevels: runtime.session.getAvailableThinkingLevels(),
      idle: runtime.session.isIdle,
      messages,
      streaming: runtime.streaming,
      ...(runtime.error ? { error: runtime.error } : {}),
    };
  }

  private applyMode(session: AgentSession, mode: SideChatMode): void {
    if (mode === "readonly") {
      session.setActiveToolsByName([...SIDE_CHAT_READ_ONLY_TOOLS]);
    } else {
      session.setActiveToolsByName([]);
    }
  }

  private async evictIfNeeded(): Promise<void> {
    if (this.chats.size < MAX_SIDE_CHATS) return;
    const candidates = [...this.chats.values()]
      .filter((chat) => !chat.closing && chat.session.isIdle)
      .sort((a, b) => a.touchedAt - b.touchedAt);
    const victim = candidates[0];
    if (victim) {
      await this.close(victim.sideChatId);
    }
  }

  private async createRuntime(
    parentSessionId: string,
    sideChatId: string,
    options: SideChatOpenOptions = {},
  ): Promise<SideChatRuntime> {
    if (this.disposed) throw new Error("侧边对话服务已关闭");
    await this.evictIfNeeded();
    const parent = await this.resolveParent(parentSessionId);
    if (this.disposed) throw new Error("侧边对话服务已关闭");

    const mode: SideChatMode = options.mode === "readonly" ? "readonly" : "chat";
    const includeParentContext = options.includeParentContext !== false;
    const snapshot = includeParentContext
      ? sanitizeParentBranch(parent.branch)
      : { entries: [] as SessionEntry[], parentMessageCount: 0 };

    const cwd = parent.cwd || process.cwd();
    const agentDir = getAgentDir();
    const trusted = this.isProjectTrusted(cwd);
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      appendSystemPrompt: [SIDE_CHAT_SYSTEM_PROMPT],
    });
    const [modelRuntime] = await Promise.all([
      parent.modelRuntime ? Promise.resolve(parent.modelRuntime) : this.getFallbackModelRuntime(),
      resourceLoader.reload(),
    ]);

    const manager = SessionManager.inMemory(
      cwd,
      { id: toValidMemorySessionId(sideChatId) },
      snapshot.entries.length > 0 ? snapshot.entries : undefined,
    );

    const requestedModel = options.provider && options.modelId
      ? modelRuntime.getModel(options.provider, options.modelId)
      : undefined;
    const model = requestedModel ?? parent.model;
    const thinkingLevel = (options.thinkingLevel as ThinkingLevel | undefined) ?? parent.thinkingLevel;

    const { session } = await this.createSessionFn({
      cwd,
      agentDir,
      sessionManager: manager,
      model,
      thinkingLevel,
      modelRuntime,
      settingsManager,
      resourceLoader,
      tools: [...SIDE_CHAT_READ_ONLY_TOOLS],
    });

    this.applyMode(session, mode);

    const runtime: SideChatRuntime = {
      sideChatId,
      parentSessionId: parent.parentSessionId,
      cwd,
      mode,
      includeParentContext,
      parentMessageCount: snapshot.parentMessageCount,
      baseEntryCount: manager.getBranch().length,
      session,
      detach: () => {},
      streaming: null,
      closing: false,
      touchedAt: Date.now(),
    };

    installModelTransport(session, () => {}, () => sideChatId);

    let lastStreamAt = 0;
    const offEvents = session.subscribe((event) => {
      if (this.disposed || runtime.closing) return;
      runtime.touchedAt = Date.now();
      if (event.type === "message_update" && event.message.role === "assistant") {
        runtime.streaming = {
          id: "stream",
          role: "assistant",
          timestamp: new Date(event.message.timestamp).toISOString(),
          blocks: contentBlocks(event.message.content),
        };
        if (Date.now() - lastStreamAt >= 60) {
          lastStreamAt = Date.now();
          this.publish({
            type: "side_chat_stream",
            sideChatId: runtime.sideChatId,
            parentSessionId: runtime.parentSessionId,
            message: runtime.streaming,
          });
        }
      }
      if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
        runtime.agentErrorReported = true;
        runtime.error = event.message.errorMessage ?? "侧边对话回复失败";
      }
      if (["message_end", "agent_start", "agent_settled", "entry_appended"].includes(event.type)) {
        if ((event.type === "message_end" && event.message.role === "assistant") || event.type === "agent_settled") {
          runtime.streaming = null;
          this.publish({
            type: "side_chat_stream",
            sideChatId: runtime.sideChatId,
            parentSessionId: runtime.parentSessionId,
            message: null,
          });
        }
        this.publish({ type: "side_chat", chat: this.snapshotOf(runtime) });
      }
    });

    runtime.detach = offEvents;
    this.chats.set(sideChatId, runtime);
    this.publish({ type: "side_chat", chat: this.snapshotOf(runtime) });
    return runtime;
  }

  async ensure(
    parentSessionId: string,
    sideChatId?: string,
    options: SideChatOpenOptions = {},
  ): Promise<SideChatView> {
    const id = sideChatId?.trim() || defaultSideChatId(parentSessionId);
    const existing = this.chats.get(id);
    if (existing && !existing.closing) {
      existing.touchedAt = Date.now();
      return this.snapshotOf(existing);
    }
    let creating = this.pending.get(id);
    if (!creating) {
      creating = this.createRuntime(parentSessionId, id, options).finally(() => {
        if (this.pending.get(id) === creating) this.pending.delete(id);
      });
      this.pending.set(id, creating);
    }
    const runtime = await creating;
    return this.snapshotOf(runtime);
  }

  get(sideChatId: string): SideChatView | null {
    const runtime = this.chats.get(sideChatId);
    if (!runtime || runtime.closing) return null;
    return this.snapshotOf(runtime);
  }

  listForParent(parentSessionId: string): SideChatView[] {
    const result: SideChatView[] = [];
    for (const runtime of this.chats.values()) {
      if (!runtime.closing && runtime.parentSessionId === parentSessionId) {
        result.push(this.snapshotOf(runtime));
      }
    }
    return result;
  }

  hasBusy(): boolean {
    for (const runtime of this.chats.values()) {
      if (!runtime.closing && !runtime.session.isIdle) return true;
    }
    return false;
  }

  async send(
    parentSessionId: string,
    sideChatId: string | undefined,
    text: string,
    options: SideChatOpenOptions = {},
    correlation?: ErrorCorrelation,
  ): Promise<SideChatView> {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("请输入侧边对话内容");
    if (this.assertAdmission) {
      assertModelAdmission(this.assertAdmission, correlation, this.reportError);
    }
    const id = sideChatId?.trim() || defaultSideChatId(parentSessionId);
    await this.ensure(parentSessionId, id, options);
    const runtime = this.chats.get(id);
    if (!runtime || runtime.closing) throw new Error("侧边对话不可用");
    if (!runtime.session.isIdle) throw new Error("侧边对话正在回复中，请稍候或先停止当前生成");

    // Apply optional mode/model changes before sending if provided.
    if (options.mode && options.mode !== runtime.mode) {
      runtime.mode = options.mode;
      this.applyMode(runtime.session, runtime.mode);
    }
    if (options.provider && options.modelId) {
      const nextModel = runtime.session.modelRuntime.getModel(options.provider, options.modelId);
      if (nextModel && (!runtime.session.model || runtime.session.model.provider !== nextModel.provider || runtime.session.model.id !== nextModel.id)) {
        await runtime.session.setModel(nextModel, { persist: false });
      }
    }
    if (options.thinkingLevel && runtime.session.getAvailableThinkingLevels().includes(options.thinkingLevel as ThinkingLevel)) {
      runtime.session.setThinkingLevel(options.thinkingLevel as ThinkingLevel, { persist: false });
    }

    runtime.error = undefined;
    runtime.agentErrorReported = false;
    runtime.touchedAt = Date.now();

    let accepted = false;
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const preflight = new Promise<void>((yes, no) => { resolve = yes; reject = no; });

    void runtime.session.prompt(trimmed, {
      preflightResult: (ok) => {
        if (ok) { accepted = true; resolve(); }
      },
    }).then(() => {
      if (!accepted) resolve();
    }).catch((cause: unknown) => {
      if (!accepted) {
        reject(cause);
      } else if (!this.disposed && !runtime.closing && !runtime.agentErrorReported) {
        const message = cause instanceof Error ? cause.message : "侧边对话请求失败";
        runtime.error = message;
        this.reportError?.(opaqueError(cause, "Side chat response failed"), { ...correlation, stage: "side_chat", code: "side_chat_failed" });
        this.publish({ type: "side_chat", chat: this.snapshotOf(runtime) });
      }
    });

    await preflight;
    return this.snapshotOf(runtime);
  }

  async abort(sideChatId: string): Promise<SideChatView | null> {
    const runtime = this.chats.get(sideChatId);
    if (!runtime || runtime.closing) return null;
    if (!runtime.session.isIdle) {
      await runtime.session.abort();
      runtime.streaming = null;
      this.publish({
        type: "side_chat_stream",
        sideChatId: runtime.sideChatId,
        parentSessionId: runtime.parentSessionId,
        message: null,
      });
    }
    const view = this.snapshotOf(runtime);
    this.publish({ type: "side_chat", chat: view });
    return view;
  }

  async configure(
    parentSessionId: string,
    sideChatId: string,
    update: SideChatConfigUpdate,
  ): Promise<SideChatView> {
    await this.ensure(parentSessionId, sideChatId);
    const runtime = this.chats.get(sideChatId);
    if (!runtime || runtime.closing) throw new Error("侧边对话不可用");
    if (!runtime.session.isIdle) throw new Error("侧边对话正在回复中，请等待回复结束后再切换配置");

    if (update.mode && update.mode !== runtime.mode) {
      runtime.mode = update.mode;
      this.applyMode(runtime.session, runtime.mode);
    }
    if (update.provider && update.modelId) {
      const model = runtime.session.modelRuntime.getModel(update.provider, update.modelId);
      if (!model) throw new Error("模型不可用");
      await runtime.session.setModel(model, { persist: false });
    }
    if (update.thinkingLevel) {
      const available = runtime.session.getAvailableThinkingLevels();
      if (!available.includes(update.thinkingLevel as ThinkingLevel)) throw new Error("当前模型不支持此推理强度");
      runtime.session.setThinkingLevel(update.thinkingLevel as ThinkingLevel, { persist: false });
    }

    runtime.touchedAt = Date.now();
    const view = this.snapshotOf(runtime);
    this.publish({ type: "side_chat", chat: view });
    return view;
  }

  async reset(
    parentSessionId: string,
    sideChatId: string | undefined,
    options: SideChatOpenOptions = {},
  ): Promise<SideChatView> {
    const id = sideChatId?.trim() || defaultSideChatId(parentSessionId);
    const previous = this.chats.get(id);
    const preservedMode = options.mode ?? previous?.mode ?? "chat";
    const preservedInclude = options.includeParentContext ?? previous?.includeParentContext ?? true;
    const preservedProvider = options.provider ?? previous?.session.model?.provider;
    const preservedModelId = options.modelId ?? previous?.session.model?.id;
    const preservedThinking = options.thinkingLevel ?? previous?.session.thinkingLevel;

    if (previous) {
      await this.closeInternal(previous, false);
    }

    return this.ensure(parentSessionId, id, {
      mode: preservedMode,
      includeParentContext: preservedInclude,
      provider: preservedProvider,
      modelId: preservedModelId,
      thinkingLevel: preservedThinking,
    });
  }

  private async closeInternal(runtime: SideChatRuntime, emitClosed: boolean): Promise<void> {
    if (runtime.closing) return;
    runtime.closing = true;
    this.chats.delete(runtime.sideChatId);
    try {
      if (!runtime.session.isIdle) await runtime.session.abort();
    } catch { /* Best-effort abort during teardown. */ }
    await closeAgentSession(runtime.session, "quit", () => {}, 3_000, () => {
      runtime.detach();
    });
    if (emitClosed && !this.disposed) {
      this.publish({
        type: "side_chat_closed",
        sideChatId: runtime.sideChatId,
        parentSessionId: runtime.parentSessionId,
      });
    }
  }

  async close(sideChatId: string): Promise<void> {
    const runtime = this.chats.get(sideChatId);
    if (!runtime) return;
    await this.closeInternal(runtime, true);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const active = [...this.chats.values()];
    this.chats.clear();
    this.pending.clear();
    await Promise.all(active.map((runtime) => this.closeInternal(runtime, false)));
  }

  static newId(): string {
    return `side-${randomUUID()}`;
  }
}
