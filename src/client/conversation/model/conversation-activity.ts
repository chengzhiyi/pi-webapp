import type { ConnectionState, SessionView, ViewMessage } from "../../bridge/pi-bridge.ts";
import { textFor } from "#ui/locale/preference.ts";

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
): "sending" | "working" | null {
  if (!conversationIsWorking(session, streaming, connection, pending)) return null;
  if (streaming?.blocks.some(block => block.kind === "toolCall" || block.text.trim())) return null;
  return pending ? "sending" : "working";
}

function friendlyToolName(name: string | undefined, locale: "zh" | "en"): string {
  const labels: Record<string, [string, string]> = {
    bash: ["终端命令", "shell command"],
    pwsh: ["终端命令", "shell command"],
    read: ["读取文件", "reading file"],
    write: ["写入文件", "writing file"],
    edit: ["编辑文件", "editing file"],
    grep: ["搜索代码", "searching files"],
    glob: ["查找文件", "finding files"],
  };
  const mapped = name ? labels[name] : undefined;
  if (mapped) return textFor(locale, mapped[0], mapped[1]);
  return name || textFor(locale, "工具", "a tool");
}

/**
 * Optional human-friendly stage label shown in AgentActivity during working gaps
 * (e.g. empty thinking start, between tool calls, or after a tool finishes).
 * Returns undefined for initial plain waiting so default "Working / 正在处理" copy stays intact.
 */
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
  const messages = session.messages;
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  const tail = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : messages;
  const latest = tail.at(-1);
  if (!latest) return undefined;
  if (latest.role === "tool") {
    return textFor(locale, "正在分析工具结果", "Analyzing tool output");
  }
  if (latest.role === "assistant") {
    const lastBlock = latest.blocks.at(-1);
    if (lastBlock?.kind === "toolCall") {
      const name = friendlyToolName(lastBlock.toolName, locale);
      return textFor(locale, `正在执行 ${name}`, `Running ${name}`);
    }
  }
  return undefined;
}
