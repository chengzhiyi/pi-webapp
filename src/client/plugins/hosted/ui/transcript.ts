import { useEffect, useRef, useState } from "react";
import type { ViewMessage } from "#contracts/bridge-contract.ts";
import { hostedFrames } from "../runtime/frame-adapter.ts";
import { sameMessages } from "../../../conversation/model/conversation-turns.ts";

export function removedToolCalls(previous: ViewMessage[], next: ViewMessage[], tools: readonly string[]) {
  if (tools.length === 0 || previous.length === 0) return [];
  const calls = (messages: ViewMessage[]) => messages.flatMap(message => message.blocks.filter(block => block.kind === "toolCall" && tools.includes(block.toolName ?? "")).map(block => block.toolCallId!));
  const current = new Set(calls(next));
  return calls(previous).filter(id => !current.has(id));
}

/** Fast O(N) pointer check when only an ephemeral trailing stream message was appended or updated. */
function onlyTrailingStreamChanged(previous: ViewMessage[], next: ViewMessage[]): boolean {
  const prevSettledLen = previous.length > 0 && previous[previous.length - 1]?.id === "stream"
    ? previous.length - 1
    : previous.length;
  const nextSettledLen = next.length > 0 && next[next.length - 1]?.id === "stream"
    ? next.length - 1
    : next.length;
  if (prevSettledLen !== nextSettledLen) return false;
  for (let i = 0; i < prevSettledLen; i++) {
    if (previous[i] !== next[i]) return false;
  }
  return nextSettledLen < next.length;
}

/** Keep the actual React owners/realms until their identity-bound close completes. */
export function useHostedTranscript(sessionId: string | undefined, incoming: ViewMessage[], tools: readonly string[]) {
  const latest = useRef(incoming); latest.current = incoming;
  const [state, setState] = useState({ sessionId, messages: incoming, retiring: [] as string[] });
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  if (state.sessionId !== sessionId) setState({ sessionId, messages: incoming, retiring: [] });
  else if (!state.retiring.length && state.messages !== incoming) {
    if (onlyTrailingStreamChanged(state.messages, incoming)) {
      if (state.messages[state.messages.length - 1] !== incoming[incoming.length - 1]) {
        setState({ ...state, messages: incoming });
      }
    } else if (!sameMessages(state.messages, incoming)) {
      const removed = removedToolCalls(state.messages, incoming, tools);
      // Retire the old projection's tool owners as one boundary. Additional snapshots
      // may remove more calls while a close is in flight; none may slip past the gate.
      const retiring = removed.length ? removedToolCalls(state.messages, [], tools) : [];
      setState(retiring.length ? { ...state, retiring } : { ...state, messages: incoming });
    }
  }
  const signature = JSON.stringify(state.retiring);
  useEffect(() => {
    if (!sessionId || !state.retiring.length) return;
    let active = true;
    void hostedFrames.retireTools(sessionId, state.retiring).then(() => {
      if (active) {
        setError("");
        setState(current => ({ ...current, messages: latest.current, retiring: [] }));
      }
    }).catch(cause => { if (active) setError(`Removed plugin view retained for recovery: ${String(cause)}`); });
    return () => { active = false; };
  }, [sessionId, signature, attempt]);
  return { messages: state.messages, error, retry: () => retry(value => value + 1) };
}
