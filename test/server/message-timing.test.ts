import assert from "node:assert/strict";
import test from "node:test";
import { MessageTimingTracker, attachMessageTiming } from "../../src/server/sessions/message-timing.ts";
import type { ViewMessage } from "../../src/contracts/bridge-contract.ts";

test("measures TTFT, decode duration, and live streaming tok/s with an injectable clock", () => {
  let now = 1_000;
  const tracker = new MessageTimingTracker(() => now);
  const assistantMessage = { role: "assistant", stopReason: "stop", usage: { output: 200 } };

  tracker.onTurnStart();
  now = 1_020;
  tracker.onUserOrToolMessageEnd();
  now = 1_400;
  tracker.onAssistantStart();

  // Empty initial update does not trigger first delta.
  assert.equal(tracker.onAssistantUpdate([{ kind: "text", text: "   " }]), undefined);

  // First real content arrives at t=1820 (TTFT = 1820 - 1020 = 800ms).
  now = 1_820;
  assert.equal(tracker.onAssistantUpdate([{ kind: "text", text: "Hello" }]), undefined);

  // After 500ms of streaming meaningful content, live rate is estimated.
  now = 2_320;
  const live = tracker.onAssistantUpdate([{ kind: "text", text: "Hello world, this is a streamed response with 中文测试内容 to estimate tokens per second." }]);
  assert.ok(typeof live === "number" && live > 0, `expected positive live tok/s, got ${live}`);

  // Message finishes at t=3820 (decode = 3820 - 1820 = 2000ms).
  now = 3_820;
  const settled = tracker.onAssistantEnd(assistantMessage);
  assert.deepEqual(settled, { ttftMs: 800, decodeMs: 2_000 });
  assert.deepEqual(tracker.get(assistantMessage), { ttftMs: 800, decodeMs: 2_000 });
});

test("excludes tool execution time between assistant calls in the same turn", () => {
  let now = 10_000;
  const tracker = new MessageTimingTracker(() => now);
  const call1 = { role: "assistant", stopReason: "toolUse", usage: { output: 40 } };
  const call2 = { role: "assistant", stopReason: "stop", usage: { output: 300 } };

  tracker.onTurnStart();
  tracker.onUserOrToolMessageEnd();
  now = 10_500;
  tracker.onAssistantStart();
  now = 10_800;
  tracker.onAssistantUpdate([{ kind: "toolCall", text: "{\"command\":\"npm test\"}", toolName: "bash", toolCallId: "t1" }]);
  now = 11_300;
  assert.deepEqual(tracker.onAssistantEnd(call1), { ttftMs: 800, decodeMs: 500 });

  // Simulate 12 seconds of bash tool execution.
  now = 23_300;
  tracker.onUserOrToolMessageEnd();
  tracker.onTurnStart();
  now = 23_600;
  tracker.onAssistantStart();
  now = 24_200;
  tracker.onAssistantUpdate([{ kind: "text", text: "All tests passed." }]);
  now = 28_200;
  assert.deepEqual(tracker.onAssistantEnd(call2), { ttftMs: 900, decodeMs: 4_000 });
  assert.deepEqual(tracker.get(call1), { ttftMs: 800, decodeMs: 500 });
  assert.deepEqual(tracker.get(call2), { ttftMs: 900, decodeMs: 4_000 });
});

test("ignores errored assistant responses and handles single-shot responses without deltas", () => {
  let now = 5_000;
  const tracker = new MessageTimingTracker(() => now);
  const failed = { role: "assistant", stopReason: "error", usage: { output: 0 } };
  tracker.onTurnStart();
  now = 5_500;
  tracker.onAssistantStart();
  now = 6_000;
  assert.equal(tracker.onAssistantEnd(failed), null);
  assert.equal(tracker.get(failed), undefined);

  // Single-shot response with no update events records total wait as ttftMs and decodeMs = 0.
  const oneShot = { role: "assistant", stopReason: "stop", usage: { output: 12 } };
  now = 7_000;
  tracker.onTurnStart();
  now = 7_100;
  tracker.onAssistantStart();
  now = 7_450;
  assert.deepEqual(tracker.onAssistantEnd(oneShot), { ttftMs: 450, decodeMs: 0 });
});

test("attachMessageTiming enriches projected usage without mutating the cached ViewMessage", () => {
  const cached: ViewMessage = {
    id: "m1",
    role: "assistant",
    timestamp: "2026-12-21T00:00:00Z",
    blocks: [{ kind: "text", text: "Done" }],
    usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: 170, cost: 0.001 },
  };
  const enriched = attachMessageTiming(cached, { ttftMs: 620, decodeMs: 1_250 });
  assert.notEqual(enriched, cached);
  assert.equal(cached.usage?.ttftMs, undefined);
  assert.equal(cached.usage?.decodeMs, undefined);
  assert.equal(enriched.usage?.ttftMs, 620);
  assert.equal(enriched.usage?.decodeMs, 1_250);
  assert.equal(attachMessageTiming(cached, undefined), cached);
});
