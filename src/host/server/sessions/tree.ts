import type { SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import type { SessionTreeEntryKind, SessionTreeNodeView, SessionTreeView } from "../../../contracts/bridge-contract.ts";
import { displayUserMessage } from "../../../contracts/user-message.ts";

const PREVIEW_MAX_CHARS = 240;
const FULL_TEXT_MAX_CHARS = 32_000;

interface ToolCallInfo {
  name: string;
  arguments: Record<string, unknown>;
}

function compactLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push("[image]");
    }
  }
  return parts.join("\n");
}

function formatToolSummary(name: string, args: Record<string, unknown> | undefined): string {
  if (!args) return `[${name}]`;
  const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
  const command = typeof args.command === "string" ? args.command : undefined;
  const pattern = typeof args.pattern === "string" ? args.pattern : undefined;
  if (command) return `[${name}: ${truncate(compactLine(command), 120)}]`;
  if (path) return `[${name}: ${truncate(path, 120)}]`;
  if (pattern) return `[${name}: ${truncate(pattern, 120)}]`;
  try {
    const raw = JSON.stringify(args);
    return raw && raw !== "{}" ? `[${name}: ${truncate(raw, 120)}]` : `[${name}]`;
  } catch {
    return `[${name}]`;
  }
}

function collectToolCalls(nodes: readonly SessionTreeNode[], map: Map<string, ToolCallInfo>): void {
  const stack: SessionTreeNode[] = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const entry = node.entry;
    if (entry.type === "message" && entry.message.role === "assistant" && Array.isArray(entry.message.content)) {
      for (const block of entry.message.content) {
        if (block && typeof block === "object" && block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
          const args = block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)
            ? block.arguments as Record<string, unknown> : {};
          map.set(block.id, { name: block.name, arguments: args });
        }
      }
    }
    for (const child of node.children) stack.push(child);
  }
}

function projectNodeEntry(entry: SessionEntry, currentLeafId: string | null, toolCalls: Map<string, ToolCallInfo>): {
  skip?: boolean;
  kind: SessionTreeEntryKind;
  text: string;
  fullText?: string;
  toolName?: string;
  isError?: boolean;
  settingsOnly?: boolean;
} {
  if (entry.type === "usage") return { skip: true, kind: "system", text: "" };
  const isCurrentLeaf = entry.id === currentLeafId;

  if (entry.type === "message") {
    const msg = entry.message;
    if (msg.role === "user") {
      const raw = extractText(msg.content);
      const parsed = displayUserMessage(raw);
      const full = parsed.text || raw || "[empty user message]";
      return { kind: "user", text: truncate(compactLine(full), PREVIEW_MAX_CHARS), fullText: truncate(full, FULL_TEXT_MAX_CHARS) };
    }
    if (msg.role === "assistant") {
      const raw = extractText(msg.content);
      const isError = msg.stopReason === "error";
      const isAborted = msg.stopReason === "aborted";
      const hasText = raw.trim().length > 0;
      if (!hasText && !isError && !isAborted && !isCurrentLeaf) {
        return { skip: true, kind: "assistant", text: "" };
      }
      if (!hasText) {
        if (isError) {
          const errText = msg.errorMessage ? `[error: ${msg.errorMessage}]` : "[error]";
          return { kind: "assistant", text: truncate(compactLine(errText), PREVIEW_MAX_CHARS), fullText: truncate(errText, FULL_TEXT_MAX_CHARS), isError: true };
        }
        if (isAborted) return { kind: "assistant", text: "[aborted]" };
        const calls = Array.isArray(msg.content)
          ? msg.content.flatMap(part => part && typeof part === "object" && part.type === "toolCall" && typeof part.name === "string" ? [part.name] : [])
          : [];
        const label = calls.length ? `[tool calls: ${calls.join(", ")}]` : "[empty assistant message]";
        return { kind: "assistant", text: truncate(label, PREVIEW_MAX_CHARS) };
      }
      return { kind: "assistant", text: truncate(compactLine(raw), PREVIEW_MAX_CHARS), fullText: truncate(raw, FULL_TEXT_MAX_CHARS), ...(isError ? { isError: true } : {}) };
    }
    if (msg.role === "toolResult") {
      const call = msg.toolCallId ? toolCalls.get(msg.toolCallId) : undefined;
      const toolName = call?.name || msg.toolName || "tool";
      const header = formatToolSummary(toolName, call?.arguments);
      const output = extractText(msg.content);
      const full = output ? `${header}\n${output}` : header;
      return {
        kind: "tool",
        toolName,
        text: truncate(compactLine(header), PREVIEW_MAX_CHARS),
        fullText: truncate(full, FULL_TEXT_MAX_CHARS),
        ...(msg.isError ? { isError: true } : {}),
      };
    }
    if (msg.role === "bashExecution") {
      const command = typeof msg.command === "string" ? msg.command : "";
      const output = typeof msg.output === "string" ? msg.output : "";
      const summary = command ? `! ${command}` : "[bash]";
      const full = output ? `${summary}\n${output}` : summary;
      return { kind: "tool", toolName: "bash", text: truncate(compactLine(summary), PREVIEW_MAX_CHARS), fullText: truncate(full, FULL_TEXT_MAX_CHARS), ...(msg.cancelled ? { isError: true } : {}) };
    }
    if (msg.role === "custom") {
      const raw = extractText(msg.content);
      const text = raw || `[${msg.customType}]`;
      return { kind: "custom", text: truncate(compactLine(text), PREVIEW_MAX_CHARS), fullText: truncate(text, FULL_TEXT_MAX_CHARS) };
    }
    if (msg.role === "branchSummary") {
      return { kind: "branch_summary", text: truncate(compactLine(msg.summary), PREVIEW_MAX_CHARS), fullText: truncate(msg.summary, FULL_TEXT_MAX_CHARS) };
    }
    if (msg.role === "compactionSummary") {
      return { kind: "compaction", text: truncate(compactLine(msg.summary), PREVIEW_MAX_CHARS), fullText: truncate(msg.summary, FULL_TEXT_MAX_CHARS) };
    }
    return { kind: "system", text: `[${String((msg as { role?: unknown }).role ?? "message")}]`, settingsOnly: true };
  }

  if (entry.type === "branch_summary") {
    return { kind: "branch_summary", text: truncate(compactLine(entry.summary), PREVIEW_MAX_CHARS), fullText: truncate(entry.summary, FULL_TEXT_MAX_CHARS) };
  }
  if (entry.type === "compaction") {
    const label = entry.summary ? `compaction (${entry.tokensBefore.toLocaleString()} tokens): ${entry.summary}` : `[compaction: ${entry.tokensBefore.toLocaleString()} tokens]`;
    return { kind: "compaction", text: truncate(compactLine(label), PREVIEW_MAX_CHARS), fullText: truncate(entry.summary || label, FULL_TEXT_MAX_CHARS) };
  }
  if (entry.type === "custom_message") {
    const raw = extractText(entry.content) || `[${entry.customType}]`;
    return { kind: "custom", text: truncate(compactLine(raw), PREVIEW_MAX_CHARS), fullText: truncate(raw, FULL_TEXT_MAX_CHARS), ...(entry.display ? {} : { settingsOnly: true }) };
  }
  if (entry.type === "model_change") {
    return { kind: "system", text: `[model: ${entry.provider}/${entry.modelId}]`, settingsOnly: true };
  }
  if (entry.type === "thinking_level_change") {
    return { kind: "system", text: `[thinking: ${entry.thinkingLevel}]`, settingsOnly: true };
  }
  if (entry.type === "session_info") {
    return { kind: "system", text: entry.name ? `[session: ${entry.name}]` : "[session info]", settingsOnly: true };
  }
  if (entry.type === "label") {
    return { kind: "system", text: entry.label ? `[label -> ${entry.targetId}: ${entry.label}]` : `[clear label -> ${entry.targetId}]`, settingsOnly: true };
  }
  if (entry.type === "custom") {
    return { kind: "system", text: `[custom: ${entry.customType}]`, settingsOnly: true };
  }
  if (entry.type === "context_edit") {
    return { kind: "system", text: `[context edit -> ${entry.targetId}]`, settingsOnly: true };
  }
  return { kind: "system", text: "[entry]", settingsOnly: true };
}

function projectNodes(nodes: readonly SessionTreeNode[], currentLeafId: string | null, toolCalls: Map<string, ToolCallInfo>, effectiveParentId: string | null): SessionTreeNodeView[] {
  const result: SessionTreeNodeView[] = [];
  for (const node of nodes) {
    const projected = projectNodeEntry(node.entry, currentLeafId, toolCalls);
    if (projected.skip) {
      result.push(...projectNodes(node.children, currentLeafId, toolCalls, effectiveParentId));
      continue;
    }
    const children = projectNodes(node.children, currentLeafId, toolCalls, node.entry.id);
    result.push({
      id: node.entry.id,
      parentId: effectiveParentId,
      kind: projected.kind,
      timestamp: node.entry.timestamp,
      text: projected.text,
      ...(projected.fullText && projected.fullText !== projected.text ? { fullText: projected.fullText } : {}),
      ...(projected.toolName ? { toolName: projected.toolName } : {}),
      ...(projected.isError ? { isError: true } : {}),
      ...(node.label !== undefined ? { label: node.label } : {}),
      ...(node.labelTimestamp !== undefined ? { labelTimestamp: node.labelTimestamp } : {}),
      ...(projected.settingsOnly ? { settingsOnly: true } : {}),
      children,
    });
  }
  return result;
}

export function projectSessionTree(
  sessionId: string,
  roots: readonly SessionTreeNode[],
  currentLeafId: string | null,
  capabilities: { canNavigate: boolean; canNavigateReason?: string; canAbortSummary?: boolean },
): SessionTreeView {
  const toolCalls = new Map<string, ToolCallInfo>();
  collectToolCalls(roots, toolCalls);
  return {
    sessionId,
    currentLeafId,
    canNavigate: capabilities.canNavigate,
    ...(capabilities.canNavigateReason ? { canNavigateReason: capabilities.canNavigateReason } : {}),
    ...(capabilities.canAbortSummary !== undefined ? { canAbortSummary: capabilities.canAbortSummary } : {}),
    roots: projectNodes(roots, currentLeafId, toolCalls, null),
  };
}
