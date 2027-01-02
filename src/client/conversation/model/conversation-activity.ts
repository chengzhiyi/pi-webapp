import type { ConnectionState, SessionView, ViewMessage } from "../../bridge/pi-bridge.ts";
import { displayUserMessage } from "#contracts/user-message.ts";
import { textFor } from "#ui/locale/preference.ts";

export interface OptimisticPromptState {
  sessionId: string;
  text: string;
  selectionRefIds: readonly string[];
  knownIds: ReadonlySet<string>;
  accepted: boolean;
}

/**
 * Determine whether the server transcript has already acknowledged an optimistic user send.
 * Matches exact parsed text/refs first, and falls back to confirming once a new user message
 * arrives alongside either an accepted send response or subsequent assistant/tool progress
 * so server or extension prompt transforms never strand the optimistic bubble or "Sending" state.
 */
export function isOptimisticConfirmed(
  optimistic: OptimisticPromptState | null,
  session: SessionView | null,
  streaming: ViewMessage | null,
): boolean {
  if (!optimistic || !session || session.sessionId !== optimistic.sessionId) return false;
  let newUserIndex = -1;
  for (let i = 0; i < session.messages.length; i += 1) {
    const message = session.messages[i]!;
    if (message.role !== "user" || optimistic.knownIds.has(message.id)) continue;
    if (newUserIndex === -1) newUserIndex = i;
    const parsed = displayUserMessage(
      message.blocks.filter((block) => block.kind === "text").map((block) => block.text).join("\n"),
    );
    if (parsed.text !== optimistic.text) continue;
    if (optimistic.selectionRefIds.length === 0) return true;
    const refs = parsed.selectionRefs ?? [];
    if (refs.length === optimistic.selectionRefIds.length
      && refs.every((item, index) => item.id === optimistic.selectionRefIds[index])) {
      return true;
    }
  }
  if (newUserIndex === -1) return false;
  if (optimistic.accepted || streaming !== null) return true;
  return session.messages.slice(newUserIndex + 1).some((message) => !optimistic.knownIds.has(message.id));
}

/** Run lifetime is separate from placeholder visibility so elapsed time survives streaming. */
export function conversationIsWorking(
  session: SessionView | null,
  streaming: ViewMessage | null,
  connection: ConnectionState,
  pending: boolean,
): boolean {
  return !!session && connection === "connected" && !session.interactions?.length
    && !streaming?.error && (pending || !session.idle);
}

/** Bridge the optimistic send and empty-stream gaps without duplicating live content. */
export function conversationActivity(
  session: SessionView | null,
  streaming: ViewMessage | null,
  connection: ConnectionState,
  pending: boolean,
): "sending" | "working" | "reconnecting" | null {
  if (connection === "connecting" && session && (!session.idle || pending)) return "reconnecting";
  if (!conversationIsWorking(session, streaming, connection, pending)) return null;
  if (streaming?.blocks.some(block => block.kind === "toolCall" || block.text.trim())) return null;
  if (!pending && session?.settlingReply) return null;
  return pending ? "sending" : "working";
}

function toolActivity(name: string | undefined, locale: "zh" | "en"): string {
  switch (name) {
    case "bash": case "pwsh": return textFor(locale, "正在运行命令", "Running a command");
    case "read": return textFor(locale, "正在读取文件", "Reading a file");
    case "write": return textFor(locale, "正在写入文件", "Writing a file");
    case "edit": return textFor(locale, "正在编辑文件", "Editing a file");
    case "grep": case "glob": return textFor(locale, "正在搜索文件", "Searching files");
    default: return textFor(locale, "正在等待工具结果", "Waiting for a tool result");
  }
}

/** Explain gaps using the current turn's committed calls and matching results, not draft tool arguments. */
export function conversationActivityDetail(
  session: SessionView | null,
  streaming: ViewMessage | null,
  pending: boolean,
  locale: "zh" | "en",
): string | undefined {
  if (pending || !session || session.idle) return undefined;
  const lastStreamBlock = streaming?.blocks.at(-1);
  if (lastStreamBlock?.kind === "thinking") {
    return textFor(locale, "正在思考", "Thinking");
  }
  const resultIds = new Set<string>();
  let hasResults = false;
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const message = session.messages[i]!;
    if (message.role === "user") break;
    if (message.role === "tool") {
      hasResults = true;
      if (message.toolCallId) resultIds.add(message.toolCallId);
      continue;
    }
    if (message.role !== "assistant") continue;
    const outstanding = message.blocks.filter(block => block.kind === "toolCall"
      && block.toolCallId && !resultIds.has(block.toolCallId));
    if (outstanding.length > 1) {
      return textFor(locale, `正在等待 ${outstanding.length} 个工具结果`, `Waiting for ${outstanding.length} tool results`);
    }
    if (outstanding.length === 1) return toolActivity(outstanding[0]?.toolName, locale);
    break;
  }
  return hasResults ? textFor(locale, "正在分析工具结果", "Analyzing tool output") : undefined;
}
