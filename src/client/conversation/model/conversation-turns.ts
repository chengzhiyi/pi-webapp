import type { ViewBlock, ViewMessage, ViewUsage } from "../../bridge/pi-bridge.ts";

export interface ConversationTurn {
  id: string;
  index: number;
  messages: ViewMessage[];
  usage: ViewUsage | null;
}

export function conversationTurns(messages: ViewMessage[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  for (const message of messages) {
    if (message.role === "user" || turns.length === 0) {
      turns.push({ id: message.id, index: turns.length + 1, messages: [], usage: null });
    }
    const turn = turns[turns.length - 1]!;
    turn.messages.push(message);
    if (message.usage) {
      const previous = turn.usage;
      const hasMissingTiming = (previous !== null && previous.output > 0 && previous.decodeMs === undefined)
        || (message.usage.output > 0 && message.usage.decodeMs === undefined);
      const hasAnyTtft = previous?.ttftMs !== undefined || message.usage.ttftMs !== undefined;
      const hasAnyDecode = previous?.decodeMs !== undefined || message.usage.decodeMs !== undefined;
      turn.usage = {
        input: (previous?.input ?? 0) + message.usage.input,
        output: (previous?.output ?? 0) + message.usage.output,
        cacheRead: (previous?.cacheRead ?? 0) + message.usage.cacheRead,
        cacheWrite: (previous?.cacheWrite ?? 0) + message.usage.cacheWrite,
        totalTokens: (previous?.totalTokens ?? 0) + message.usage.totalTokens,
        cost: (previous?.cost ?? 0) + message.usage.cost,
        ...(previous?.reasoning !== undefined || message.usage.reasoning !== undefined
          ? { reasoning: (previous?.reasoning ?? 0) + (message.usage.reasoning ?? 0) } : {}),
        ...(!hasMissingTiming && hasAnyTtft
          ? { ttftMs: (previous?.ttftMs ?? 0) + (message.usage.ttftMs ?? 0) } : {}),
        ...(!hasMissingTiming && hasAnyDecode
          ? { decodeMs: (previous?.decodeMs ?? 0) + (message.usage.decodeMs ?? 0) } : {}),
      };
    }
  }
  return turns;
}

/** A stream snapshot can briefly overlap its committed message. Tool identity, not
 * identical arguments or tool name, owns the view. Separate calls remain separate. */
export function toolViewCalls(messages: ViewMessage[], tools: readonly string[]): { key: string; call: ViewBlock }[] {
  const calls = new Map<string, { key: string; call: ViewBlock; streaming: boolean }>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    message.blocks.forEach((call, index) => {
      if (call.kind !== "toolCall" || !tools.includes(call.toolName ?? "")) return;
      const key = call.toolCallId ?? `${message.id}-${index}`;
      const prior = calls.get(key), streaming = message.id === "stream";
      if (!prior || prior.streaming || !streaming) calls.set(key, { key, call, streaming });
    });
  }
  return [...calls.values()].map(({ key, call }) => ({ key, call }));
}

/** Stream/provider snapshots may replace the provisional user/message IDs while
 * retaining the same tool call. Its owning turn must keep the same React subtree,
 * not merely the inner thumbnail key. Separate calls still own separate realms. */
export function toolViewTurnKey(turn: ConversationTurn, tools: readonly string[]): string {
  const first = toolViewCalls(turn.messages, tools)[0];
  return first ? `tool:${first.key}` : `message:${turn.id}`;
}

function sameUsage(previous: ViewUsage | null | undefined, next: ViewUsage | null | undefined): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  return previous.input === next.input
    && previous.output === next.output
    && previous.cacheRead === next.cacheRead
    && previous.cacheWrite === next.cacheWrite
    && previous.totalTokens === next.totalTokens
    && previous.cost === next.cost
    && previous.reasoning === next.reasoning
    && previous.ttftMs === next.ttftMs
    && previous.decodeMs === next.decodeMs;
}

function sameBlock(previous: ViewBlock, next: ViewBlock): boolean {
  if (previous === next) return true;
  return previous.kind === next.kind
    && previous.text === next.text
    && previous.toolName === next.toolName
    && previous.toolCallId === next.toolCallId;
}

export function sameMessage(previous: ViewMessage, next: ViewMessage): boolean {
  if (previous === next) return true;
  if (previous.id !== next.id
    || previous.role !== next.role
    || previous.timestamp !== next.timestamp
    || previous.toolCallId !== next.toolCallId
    || previous.toolName !== next.toolName
    || previous.isError !== next.isError
    || previous.model !== next.model
    || previous.error !== next.error
    || previous.liveTokPerSec !== next.liveTokPerSec
    || previous.subagentInput !== next.subagentInput
    || previous.branchSummary?.fromId !== next.branchSummary?.fromId
    || previous.subagentNotice?.status !== next.subagentNotice?.status
    || previous.subagentNotice?.description !== next.subagentNotice?.description
    || previous.blocks.length !== next.blocks.length
    || !sameUsage(previous.usage, next.usage)) {
    return false;
  }
  if (previous.localFiles !== next.localFiles) {
    if (!previous.localFiles || !next.localFiles || previous.localFiles.length !== next.localFiles.length) return false;
    for (let i = 0; i < previous.localFiles.length; i++) {
      if (previous.localFiles[i] !== next.localFiles[i]) return false;
    }
  }
  for (let i = 0; i < previous.blocks.length; i++) {
    if (!sameBlock(previous.blocks[i]!, next.blocks[i]!)) return false;
  }
  return true;
}

/** Structural equality for transcript snapshots without JSON.stringify allocations. */
export function sameMessages(previous: readonly ViewMessage[], next: readonly ViewMessage[]): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i++) {
    if (!sameMessage(previous[i]!, next[i]!)) return false;
  }
  return true;
}

export function sameTurn(previous: ConversationTurn, next: ConversationTurn): boolean {
  if (previous === next) return true;
  return previous.id === next.id
    && previous.index === next.index
    && sameUsage(previous.usage, next.usage)
    && sameMessages(previous.messages, next.messages);
}

/** Whether every tool result referenced by a turn is unchanged across two result maps. */
export function sameTurnResults(turn: ConversationTurn, previous: Map<string, ViewMessage>, next: Map<string, ViewMessage>): boolean {
  if (previous === next) return true;
  for (const message of turn.messages) {
    for (const block of message.blocks) {
      if (block.kind !== "toolCall" || !block.toolCallId) continue;
      const before = previous.get(block.toolCallId);
      const after = next.get(block.toolCallId);
      if (before === after) continue;
      if (!before || !after || !sameMessage(before, after)) return false;
    }
  }
  return true;
}

export function toolResults(messages: ViewMessage[]): Map<string, ViewMessage> {
  const callIds = new Set(messages.flatMap((message) => message.blocks.filter((block) => block.kind === "toolCall" && block.toolCallId).map((block) => block.toolCallId!)));
  return new Map(messages.filter((message) => message.role === "tool" && message.toolCallId && callIds.has(message.toolCallId))
    .map((message) => [message.toolCallId!, message]));
}

/**
 * Whether a tool card still needs the user: its result reports a pending status
 * (`pending_review`, `pending_canvas_acceptance`). Results applied in place
 * (`applied_on_canvas`) or plain results need nothing from them.
 */
export function cardAwaitsUser(result: ViewMessage | undefined): boolean {
  const text = result?.blocks.filter(block => block.kind === "text").map(block => block.text).join("\n") ?? "";
  return /"status"\s*:\s*"pending[_a-z]*"/u.test(text);
}
