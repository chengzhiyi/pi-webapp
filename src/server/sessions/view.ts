import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, type AssistantMessage } from "@earendil-works/pi-ai";
import { displayUserMessage } from "#contracts/user-message.ts";
import type { PluginEntry } from "@chengzhiyi/pi-web-protocol";
import type { SessionView, SubagentNotice, ViewBlock, ViewMessage } from "#contracts/bridge-contract.ts";
import { attachMessageTiming, type MessageTimingTracker } from "./message-timing.ts";
export type { SessionView, ViewBlock, ViewMessage, ViewUsage } from "#contracts/bridge-contract.ts";

export interface SessionMeta {
  sessionId: string;
  cwd: string;
  idle: boolean;
}

const projectedEntryCache = new WeakMap<SessionEntry, ViewMessage | null>();

export const PAUSED_ENTRY = 'pi-webapp/paused';
export const RESUME_MESSAGE = 'pi-webapp/resume';

/** A branch-local marker also covers cancellation during tool execution. */
export function sessionPaused(entries: readonly SessionEntry[]): boolean {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.type === 'custom_message' && entry.customType === RESUME_MESSAGE) return false;
    if (entry.type === 'custom' && entry.customType === PAUSED_ENTRY) return true;
    if (entry.type !== 'message') continue;
    if (entry.message.role === 'user') return false;
    if (entry.message.role === 'assistant') {
      if (entry.message.stopReason === 'aborted') return true;
      if (entry.message.stopReason === 'stop' || entry.message.stopReason === 'length' || entry.message.stopReason === 'error') return false;
    }
  }
  return false;
}

export function projectPluginEntries(entries: readonly SessionEntry[], pluginIds: readonly string[]): PluginEntry[] {
  const projected: PluginEntry[] = [];
  let afterMessageId: string | undefined;
  for (const entry of entries) {
    if (entry.type === "message") afterMessageId = entry.id;
    if (entry.type !== "custom") continue;
    const pluginId = pluginIds.find((id) => entry.customType.startsWith(`${id}/`));
    if (!pluginId) continue;
    try {
      if (JSON.stringify(entry.data).length > 128 * 1024) continue;
    } catch { continue; }
    projected.push({ id: entry.id, pluginId, kind: entry.customType, data: entry.data, timestamp: entry.timestamp, ...(afterMessageId ? { afterMessageId } : {}) });
  }
  return projected;
}

type ContentPart =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "image" }
  | { type: "toolCall"; id: string; name: string; arguments: unknown };

export function contentBlocks(content: string | readonly ContentPart[]): ViewBlock[] {
  if (typeof content === "string") return [{ kind: "text", text: content }];
  return content.flatMap((part): ViewBlock[] => {
    if (part.type === "text") return [{ kind: "text", text: part.text }];
    if (part.type === "thinking") {
      return [{ kind: "thinking", text: part.thinking }];
    }
    if (part.type === "image") return [{ kind: "image", text: "图片附件" }];
    if (part.type === "toolCall") {
      return [{ kind: "toolCall", text: JSON.stringify(part.arguments ?? {}), toolName: part.name, toolCallId: part.id }];
    }
    return [];
  });
}

function projectSubagentNotice(entry: Extract<SessionEntry, { type: "custom_message" }>): ViewMessage {
  const details = entry.details && typeof entry.details === "object" ? entry.details as Record<string, unknown> : {};
  const description = typeof details.description === "string" ? details.description.replace(/\s+/g, " ").trim() : "";
  const status: SubagentNotice["status"] = details.status === "completed" ? "completed"
    : details.status === "failed" || details.status === "error" ? "failed"
    : details.status === "cancelled" || details.status === "aborted" ? "cancelled" : "unknown";
  // Older entries may only contain the model-facing envelope. Keep that fallback in the trace, never in chat.
  const blocks = typeof details.resultPreview === "string"
    ? details.resultPreview.trim() ? contentBlocks(details.resultPreview) : []
    : contentBlocks(entry.content);
  return { id: entry.id, role: "notice", timestamp: entry.timestamp, blocks, subagentNotice: { status, ...(description ? { description } : {}) } };
}

function projectEntryUncached(entry: SessionEntry): ViewMessage | null {
  if (entry.type === "branch_summary") {
    return {
      id: entry.id,
      role: "notice",
      timestamp: entry.timestamp,
      blocks: contentBlocks(entry.summary),
      branchSummary: { fromId: entry.fromId },
    };
  }
  if (entry.type === "custom_message") {
    if (!entry.display) return null;
    if (entry.customType === "subagent-notification") return projectSubagentNotice(entry);
    return {
      id: entry.id,
      role: "notice",
      timestamp: entry.timestamp,
      blocks: contentBlocks(entry.content),
    };
  }
  if (entry.type !== "message") return null;
  const { message } = entry;
  if (message.role === "user" || message.role === "assistant") {
    return {
      id: entry.id,
      role: message.role,
      timestamp: entry.timestamp,
      blocks: contentBlocks(message.content),
      ...(message.role === "assistant" ? { ...(message.stopReason === "error" && message.errorMessage ? { error: message.errorMessage } : {}), usage: {
        input: message.usage.input,
        output: message.usage.output,
        cacheRead: message.usage.cacheRead,
        cacheWrite: message.usage.cacheWrite,
        ...(message.usage.reasoning === undefined ? {} : { reasoning: message.usage.reasoning }),
        totalTokens: message.usage.totalTokens,
        cost: message.usage.cost.total,
      }, model: `${message.provider}/${message.model}` } : {}),
    };
  }
  if (message.role === "toolResult") {
    return {
      id: entry.id,
      role: "tool",
      timestamp: entry.timestamp,
      blocks: contentBlocks(message.content),
      isError: message.isError,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
    };
  }
  return null;
}

export function projectEntry(entry: SessionEntry): ViewMessage | null {
  if (projectedEntryCache.has(entry)) return projectedEntryCache.get(entry)!;
  const projected = projectEntryUncached(entry);
  projectedEntryCache.set(entry, projected);
  return projected;
}

export function sessionTitleFromPrompt(name: string | undefined, prompt: string | undefined): string {
  const explicit = name?.trim();
  if (explicit) return explicit;
  // Untitled chats stay empty here; the browser shows a localized placeholder.
  return displayUserMessage(prompt ?? "").text.replace(/\s+/g, " ").trim().slice(0, 50);
}

/** Extract sidebar title and user-message presence without projecting the entire branch. */
export function sessionSummaryFromBranch(name: string | undefined, branch: readonly SessionEntry[]): { name: string; hasUserMessage: boolean } {
  let firstUserText: string | undefined;
  let hasUserMessage = false;
  const explicit = name?.trim();
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role === "user") {
      hasUserMessage = true;
      if (!explicit) {
        const content = entry.message.content;
        firstUserText = typeof content === "string"
          ? content
          : content.filter((part): part is { type: "text"; text: string } => part.type === "text").map((part) => part.text).join("\n");
      }
      break;
    }
  }
  return { name: sessionTitleFromPrompt(name, firstUserText), hasUserMessage };
}

export function sessionTitle(name: string | undefined, messages: ViewMessage[]): string {
  const firstUser = messages.find((message) => message.role === "user");
  return sessionTitleFromPrompt(name, firstUser?.blocks.filter((block) => block.kind === "text").map((block) => block.text).join("\n"));
}

/** The SDK passes the same message object to message_end and to the session manager. */
export function isAssistantReplyCommitted(branch: readonly SessionEntry[], reply: AssistantMessage): boolean {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === "message" && entry.message.role === "assistant") return entry.message === reply;
  }
  return false;
}

export function projectSession(ctx: ExtensionContext, name?: string, pluginIds: readonly string[] = [], timings?: MessageTimingTracker, branch = ctx.sessionManager.getBranch()): SessionView {
  const messages: ViewMessage[] = [];
  for (const entry of branch) {
    const message = projectEntry(entry);
    if (message) messages.push(entry.type === "message" ? attachMessageTiming(message, timings?.get(entry.message)) : message);
  }
  return {
    schemaVersion: 1,
    sessionId: ctx.sessionManager.getSessionId(),
    cwd: ctx.cwd,
    name: sessionTitle(name, messages),
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
    thinkingLevel: ctx.thinkingLevel ?? null,
    thinkingLevels: ctx.model ? getSupportedThinkingLevels(ctx.model) : ["off"],
    idle: ctx.isIdle(),
    paused: sessionPaused(branch),
    contextUsage: ctx.getContextUsage() ?? null,
    messages,
    pluginEntries: projectPluginEntries(branch, pluginIds),
  };
}
