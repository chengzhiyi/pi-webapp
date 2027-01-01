import assert from "node:assert/strict";
import test from "node:test";
import { conversationTurns, sameMessages, toolResults, toolViewCalls, toolViewTurnKey } from "../../src/client/conversation/model/conversation-turns.ts";
import { projectEntry, sessionTitle } from "../../src/server/sessions/view.ts";
import type { ViewMessage } from "../../src/client/bridge/pi-bridge.ts";

test("projects Pi calls, results, and reported assistant usage", () => {
  const assistant = projectEntry({ id: "a", type: "message", timestamp: "2026-01-01T00:00:00Z", parentId: null,
    message: { role: "assistant", timestamp: 0, content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } }],
      usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, reasoning: 1, totalTokens: 14,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
      api: "openai-responses", provider: "test", model: "test", stopReason: "toolUse" },
  } as Parameters<typeof projectEntry>[0]);
  const result = projectEntry({ id: "r", type: "message", timestamp: "2026-01-01T00:00:01Z", parentId: "a",
    message: { role: "toolResult", timestamp: 1, toolCallId: "call-1", toolName: "bash", isError: false,
      content: [{ type: "text", text: "/tmp" }] },
  } as Parameters<typeof projectEntry>[0]);
  assert.equal(assistant?.blocks[0]?.toolCallId, "call-1");
  assert.equal(assistant?.usage?.totalTokens, 14);
  assert.equal(result?.toolCallId, "call-1");
});

test("projects subagent completion from structured details without the model-facing envelope", () => {
  const entry = { type: "custom_message", customType: "subagent-notification", id: "notice", timestamp: "2026-01-01T00:00:00Z", parentId: null,
    display: true, content: "<task-notification><output-file>/tmp/subagent.log</output-file></task-notification>",
    details: { status: "completed", description: "Inspect\n  browser integration", resultPreview: "**Reuse the workbench.**" },
  } as const;
  assert.deepEqual(projectEntry(entry), {
    id: entry.id, role: "notice", timestamp: entry.timestamp,
    blocks: [{ kind: "text", text: "**Reuse the workbench.**" }],
    subagentNotice: { status: "completed", description: "Inspect browser integration" },
  });
  assert.deepEqual(projectEntry({ ...entry, details: { status: "failed", resultPreview: "" } })?.subagentNotice, { status: "failed" });
  assert.deepEqual(projectEntry({ ...entry, details: { status: "cancelled", resultPreview: "" } })?.blocks, []);
  assert.equal(projectEntry({ ...entry, display: false }), null);
});

test("older subagent notices retain trace details and other notices keep their normal text", () => {
  const entry = { type: "custom_message", customType: "subagent-notification", id: "notice", timestamp: "2026-01-01T00:00:00Z", parentId: null,
    display: true, content: "<task-notification>Legacy notice</task-notification>",
  } as const;
  const legacy = projectEntry(entry);
  assert.deepEqual(legacy?.subagentNotice, { status: "unknown" });
  assert.deepEqual(legacy?.blocks, [{ kind: "text", text: entry.content }]);
  const other = projectEntry({ ...entry, customType: "other-extension", content: "**Notice**" });
  assert.equal(other?.subagentNotice, undefined);
  assert.deepEqual(other?.blocks, [{ kind: "text", text: "**Notice**" }]);
});

test("preserves a failed assistant response even when it has no text or tokens", () => {
  const failed = projectEntry({ id: "failed", type: "message", timestamp: "2026-01-01T00:00:00Z", parentId: null,
    message: { role: "assistant", timestamp: 0, content: [], api: "openai-codex-responses", provider: "openai-codex", model: "gpt-5.5",
      stopReason: "error", errorMessage: "Codex error: The usage limit has been reached",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
  } as Parameters<typeof projectEntry>[0]);
  assert.equal(failed?.error, "Codex error: The usage limit has been reached");
  assert.deepEqual(failed?.blocks, []);
});

test("tool views deduplicate stream/commit overlap by identity, not arguments or tool name", () => {
  const call = (id: string | undefined, messageId: string, text: string): ViewMessage => ({ id: messageId, role: "assistant", timestamp: "2026-01-01", blocks: [{ kind: "toolCall", toolCallId: id, toolName: "draw", text }] });
  const committed = call("one", "saved", "complete"), stream = call("one", "stream", "partial");
  for (const messages of [[committed, stream], [stream, committed]]) {
    assert.deepEqual(toolViewCalls(messages, ["draw"]), [{ key: "one", call: committed.blocks[0] }]);
  }
  assert.equal(toolViewCalls([committed, call("two", "second", "complete")], ["draw"]).length, 2);
  assert.equal(toolViewCalls([call(undefined, "a", "same"), call(undefined, "b", "same")], ["draw"]).length, 2);
  assert.deepEqual(toolViewCalls([committed], ["other"]), []);
  assert.equal(toolViewCalls([stream, call("one", "stream", "new delta")], ["draw"])[0]?.call.text, "new delta");
});

test("tool turn ownership survives provisional stream/user ID replacement but distinguishes new calls", () => {
  const turn = (userId: string, callId: string, messageId: string) => conversationTurns([
    { id: userId, role: "user", timestamp: "2026-01-01", blocks: [] },
    { id: messageId, role: "assistant", timestamp: "2026-01-01", blocks: [{ kind: "toolCall", toolCallId: callId, toolName: "draw", text: "{}" }] },
  ])[0]!;
  assert.equal(toolViewTurnKey(turn("provisional", "call", "stream"), ["draw"]), toolViewTurnKey(turn("committed", "call", "saved"), ["draw"]));
  assert.notEqual(toolViewTurnKey(turn("a", "one", "saved1"), ["draw"]), toolViewTurnKey(turn("b", "two", "saved2"), ["draw"]));
  assert.equal(toolViewTurnKey(turn("a", "one", "saved1"), []), "message:a");
});

test("keeps turn usage separate and pairs only matching tool results", () => {
  const messages: ViewMessage[] = [
    { id: "u1", role: "user", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "Inspect" }] },
    { id: "a1", role: "assistant", timestamp: "2026-01-01", blocks: [{ kind: "toolCall", toolCallId: "call-1", toolName: "bash", text: "{}" }],
      usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, totalTokens: 14, cost: 0.01 } },
    { id: "r1", role: "tool", timestamp: "2026-01-01", toolCallId: "call-1", blocks: [{ kind: "text", text: "done" }] },
    { id: "r2", role: "tool", timestamp: "2026-01-01", toolCallId: "orphan", blocks: [{ kind: "text", text: "orphan" }] },
    { id: "a2", role: "assistant", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "Done" }],
      usage: { input: 7, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0.02 } },
    { id: "u2", role: "user", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "Next" }] },
  ];
  const turns = conversationTurns(messages);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0]?.usage, { input: 9, output: 11, cacheRead: 4, cacheWrite: 5, totalTokens: 29, cost: 0.03 });
  assert.equal(turns[1]?.usage, null);

  const timedTurns = conversationTurns([
    { id: "u1", role: "user", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "Run" }] },
    { id: "a1", role: "assistant", timestamp: "2026-01-01", blocks: [{ kind: "toolCall", toolCallId: "c1", toolName: "bash", text: "{}" }],
      usage: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 140, cost: 0.01, ttftMs: 800, decodeMs: 500 } },
    { id: "r1", role: "tool", timestamp: "2026-01-01", toolCallId: "c1", blocks: [{ kind: "text", text: "ok" }] },
    { id: "a2", role: "assistant", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "All good" }],
      usage: { input: 200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 500, cost: 0.02, ttftMs: 900, decodeMs: 4_000 } },
  ]);
  assert.equal(timedTurns[0]?.usage?.ttftMs, 1_700);
  assert.equal(timedTurns[0]?.usage?.decodeMs, 4_500);
  assert.equal(sameMessages(
    [{ id: "s", role: "assistant", timestamp: "2026-01-01", blocks: [], liveTokPerSec: 40 }],
    [{ id: "s", role: "assistant", timestamp: "2026-01-01", blocks: [], liveTokPerSec: 55 }],
  ), false);
  assert.equal(toolResults(messages).get("call-1")?.id, "r1");
  assert.equal(toolResults(messages).has("orphan"), false);
  assert.equal(sessionTitle(undefined, messages), "Inspect");
  assert.equal(sessionTitle("  Named  ", messages), "Named");
  assert.equal(sessionTitle(undefined, [{ id: "attachment", role: "user", timestamp: "2026-01-01", blocks: [
    { kind: "text", text: `图片内容\n\n附件 "图片.png"：/tmp/pi-web/attachments/${"a".repeat(64)}/图片.png` },
  ] }]), "图片内容");
});

test("transcript snapshots compare by identity first and by content for replaced messages", () => {
  const user: ViewMessage = { id: "u", role: "user", timestamp: "2026-01-01T00:00:00Z", blocks: [{ kind: "text", text: "hi" }] };
  const reply: ViewMessage = { id: "stream", role: "assistant", timestamp: "2026-01-01T00:00:01Z", blocks: [{ kind: "text", text: "hel" }] };
  const transcript = [user, reply];
  assert.equal(sameMessages(transcript, transcript), true);
  assert.equal(sameMessages(transcript, [user, reply]), true);
  assert.equal(sameMessages(transcript, [structuredClone(user), structuredClone(reply)]), true);
  assert.equal(sameMessages(transcript, [user, { ...reply, blocks: [{ kind: "text", text: "hello" }] }]), false);
  assert.equal(sameMessages(transcript, [user]), false);
  assert.equal(sameMessages(transcript, [reply, user]), false);
});

test("only a tool result with a pending status keeps its card waiting on the user", async () => {
  const { cardAwaitsUser } = await import("../../src/client/conversation/model/conversation-turns.ts");
  const result = (text: string) => ({ id: "r", role: "tool" as const, timestamp: "", blocks: [{ kind: "text" as const, text }] });
  assert.equal(cardAwaitsUser(result('{"id":"d","status":"pending_canvas_acceptance"}')), true);
  assert.equal(cardAwaitsUser(result('{"status": "pending_review"}')), true);
  assert.equal(cardAwaitsUser(result('{"id":"d","status":"applied_on_canvas"}')), false);
  assert.equal(cardAwaitsUser(result("plain output")), false);
  assert.equal(cardAwaitsUser(undefined), false);
});
