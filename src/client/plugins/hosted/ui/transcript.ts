import { useEffect, useRef, useState } from "react";
import type { ViewMessage } from "#contracts/bridge-contract.ts";
import { hostedFrames } from "../runtime/frame-adapter.ts";
import { sameMessages } from "../../../conversation/model/conversation-turns.ts";

function toolCallOwners(messages: ViewMessage[], tools: readonly string[], hasStreaming: boolean) {
  const lastIndex = messages.length - 1;
  return messages.flatMap((message, index) => {
    const provisional = index === lastIndex && (hasStreaming || message.id === "stream");
    return message.blocks
      .filter(block => block.kind === "toolCall" && tools.includes(block.toolName ?? ""))
      .map(block => ({ callId: block.toolCallId!, messageId: provisional ? null : message.id }));
  });
}

export function removedToolCalls(
  previous: ViewMessage[],
  next: ViewMessage[],
  tools: readonly string[],
  previousHasStreaming = false,
  nextHasStreaming = false,
) {
  if (tools.length === 0 || previous.length === 0) return [];
  const nextOwners = toolCallOwners(next, tools, nextHasStreaming);
  const nextCallIds = new Set(nextOwners.map(entry => entry.callId));
  // Provisional stream frames may adopt a committed message ID on atomic handoff;
  // once committed, replacing the owning message ID means history replaced the call.
  const nextCommittedOwners = new Set(
    nextOwners.filter(entry => entry.messageId !== null).map(entry => `${entry.messageId}\0${entry.callId}`),
  );
  return toolCallOwners(previous, tools, previousHasStreaming)
    .filter(entry => entry.messageId === null
      ? !nextCallIds.has(entry.callId)
      : !nextCommittedOwners.has(`${entry.messageId}\0${entry.callId}`))
    .map(entry => entry.callId);
}

/** Fast O(N) pointer check when only an ephemeral trailing stream message was appended or updated. */
export function onlyTrailingStreamChanged(
  previous: ViewMessage[],
  next: ViewMessage[],
  previousHasStreaming: boolean,
  nextHasStreaming: boolean,
  tools: readonly string[] = [],
): boolean {
  const prevHasProvisional = previous.length > 0 && (previousHasStreaming || previous[previous.length - 1]?.id === "stream");
  const nextHasProvisional = next.length > 0 && (nextHasStreaming || next[next.length - 1]?.id === "stream");
  const prevSettledLen = prevHasProvisional ? previous.length - 1 : previous.length;
  const nextSettledLen = nextHasProvisional ? next.length - 1 : next.length;
  if (prevSettledLen !== nextSettledLen) return false;
  for (let i = 0; i < prevSettledLen; i++) {
    if (previous[i] !== next[i]) return false;
  }
  if (!nextHasProvisional) return false;
  if (prevHasProvisional && tools.length > 0) {
    // A provisional stream frame that drops or replaces a hosted tool call must still go
    // through removedToolCalls so its mounted realm closes cleanly before unmount.
    const prevTrailing = previous[previous.length - 1]!;
    const nextTrailing = next[next.length - 1]!;
    const nextCalls = new Set(
      nextTrailing.blocks
        .filter(block => block.kind === "toolCall" && tools.includes(block.toolName ?? ""))
        .map(block => block.toolCallId!),
    );
    if (prevTrailing.blocks.some(block => block.kind === "toolCall" && tools.includes(block.toolName ?? "") && !nextCalls.has(block.toolCallId!))) {
      return false;
    }
  }
  return true;
}

/** Keep the actual React owners/realms until their identity-bound close completes. */
export function useHostedTranscript(
  sessionId: string | undefined,
  incoming: ViewMessage[],
  tools: readonly string[],
  hasStreaming = false,
) {
  const latest = useRef({ messages: incoming, hasStreaming });
  latest.current = { messages: incoming, hasStreaming };
  const [state, setState] = useState({ sessionId, messages: incoming, hasStreaming, retiring: [] as string[] });
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  if (state.sessionId !== sessionId) setState({ sessionId, messages: incoming, hasStreaming, retiring: [] });
  else if (!state.retiring.length && (state.messages !== incoming || state.hasStreaming !== hasStreaming)) {
    if (onlyTrailingStreamChanged(state.messages, incoming, state.hasStreaming, hasStreaming, tools)) {
      if (state.messages[state.messages.length - 1] !== incoming[incoming.length - 1] || state.hasStreaming !== hasStreaming) {
        setState({ ...state, messages: incoming, hasStreaming });
      }
    } else if (!sameMessages(state.messages, incoming) || state.hasStreaming !== hasStreaming) {
      const removed = removedToolCalls(state.messages, incoming, tools, state.hasStreaming, hasStreaming);
      // Retire the old projection's tool owners as one boundary. Additional snapshots
      // may remove more calls while a close is in flight; none may slip past the gate.
      const retiring = removed.length ? removedToolCalls(state.messages, [], tools, state.hasStreaming, false) : [];
      setState(retiring.length ? { ...state, retiring } : { ...state, messages: incoming, hasStreaming });
    }
  }
  const signature = JSON.stringify(state.retiring);
  useEffect(() => {
    if (!sessionId || !state.retiring.length) return;
    let active = true;
    void hostedFrames.retireTools(sessionId, state.retiring).then(() => {
      if (active) {
        setError("");
        setState(current => ({ ...current, messages: latest.current.messages, hasStreaming: latest.current.hasStreaming, retiring: [] }));
      }
    }).catch(cause => { if (active) setError(`Removed plugin view retained for recovery: ${String(cause)}`); });
    return () => { active = false; };
  }, [sessionId, signature, attempt]);
  return { messages: state.messages, error, retry: () => retry(value => value + 1) };
}
