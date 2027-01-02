import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationActivity,
  conversationActivityDetail,
  conversationIsWorking,
  isOptimisticConfirmed,
  type OptimisticPromptState,
} from "../../src/client/conversation/model/conversation-activity.ts";
import type { SessionView, ViewMessage } from "../../src/client/bridge/pi-bridge.ts";
import { formatElapsedSeconds } from "../../src/client/conversation/message/format-elapsed.ts";

const session: SessionView = {
  schemaVersion: 1, sessionId: "activity", cwd: "/tmp", name: "Activity", model: "example/model",
  thinkingLevel: "off", thinkingLevels: ["off"], idle: true, contextUsage: null, messages: [], pluginEntries: [],
};
const stream = (blocks: ViewMessage["blocks"]): ViewMessage => ({ id: "stream", role: "assistant", timestamp: "2026-01-01", blocks });

test("formats elapsed activity durations at unit boundaries", () => {
  assert.equal(formatElapsedSeconds(59), "59s");
  assert.equal(formatElapsedSeconds(60), "1m 0s");
  assert.equal(formatElapsedSeconds(3599), "59m 59s");
  assert.equal(formatElapsedSeconds(3600), "1h 0m 0s");
  assert.equal(formatElapsedSeconds(86399), "23h 59m 59s");
  assert.equal(formatElapsedSeconds(86400), "1d 0h 0m 0s");
});

test("bridges optimistic sending, backend work, and empty stream snapshots", () => {
  assert.equal(conversationActivity(session, null, "connected", true), "sending");
  const busy = { ...session, idle: false };
  assert.equal(conversationActivity(busy, null, "connected", false), "working");
  assert.equal(conversationActivity(busy, stream([]), "connected", false), "working");
  assert.equal(conversationActivity(busy, stream([{ kind: "text", text: "  " }]), "connected", false), "working");
  assert.equal(conversationActivity(busy, stream([{ kind: "thinking", text: "" }]), "connected", false), "working");
});

test("derives stage details for thinking start and post-tool processing while preserving plain waiting", () => {
  const busy = { ...session, idle: false };
  assert.equal(conversationActivityDetail(busy, null, false, "zh"), undefined);
  assert.equal(conversationActivityDetail(busy, stream([{ kind: "thinking", text: "" }]), false, "zh"), "正在思考");
  assert.equal(conversationActivityDetail(busy, stream([{ kind: "thinking", text: "" }]), false, "en"), "Thinking");
  const afterTool: SessionView = {
    ...busy,
    messages: [
      { id: "u1", role: "user", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "Check" }] },
      { id: "t1", role: "tool", toolCallId: "c1", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "ok" }] },
    ],
  };
  assert.equal(conversationActivityDetail(afterTool, null, false, "zh"), "正在分析工具结果");
  assert.equal(conversationActivityDetail(afterTool, null, false, "en"), "Analyzing tool output");
  const runningTool: SessionView = {
    ...busy,
    messages: [
      { id: "u1", role: "user", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "Check" }] },
      { id: "a1", role: "assistant", timestamp: "2026-01-01", blocks: [{ kind: "toolCall", toolName: "read", toolCallId: "c1", text: "{}" }] },
    ],
  };
  assert.equal(conversationActivityDetail(runningTool, null, false, "zh"), "正在读取文件");
  assert.equal(conversationActivityDetail(runningTool, null, false, "en"), "Reading a file");
});

test("a fast parallel tool result must not conceal a slower tool still blocking the reply", () => {
  const assistant = { ...stream([
    { kind: "toolCall", toolName: "workspace-lookup", toolCallId: "slow", text: "{}" },
    { kind: "toolCall", toolName: "read", toolCallId: "fast", text: "{}" },
    { kind: "thinking", text: "" },
  ]), id: "a1" };
  const result = (id: string): ViewMessage => ({ ...stream([]), id: `result-${id}`, role: "tool", toolCallId: id });
  const busy = { ...session, idle: false, messages: [assistant] };
  assert.equal(conversationActivityDetail(busy, null, false, "en"), "Waiting for 2 tool results");
  // Unrelated results and notices don't settle calls. Technical extension names stay in the trajectory.
  const pendingLookup = { ...busy, messages: [assistant, result("fast"), result("unrelated"), { ...stream([]), role: "notice" as const }] };
  assert.equal(conversationActivityDetail(pendingLookup, null, false, "zh"), "正在等待工具结果");
  assert.equal(conversationActivityDetail(pendingLookup, null, false, "en"), "Waiting for a tool result");
  assert.equal(conversationActivityDetail({ ...pendingLookup, messages: [...pendingLookup.messages, result("slow")] }, null, false, "en"), "Analyzing tool output");
  assert.equal(conversationActivityDetail({ ...pendingLookup, messages: [...pendingLookup.messages, { ...stream([]), role: "user" }] }, null, false, "en"), undefined);
});

test("live answers, reasoning, and tool calls replace the placeholder", () => {
  for (const block of [
    { kind: "text" as const, text: "An answer" },
    { kind: "thinking" as const, text: "Reasoning" },
    { kind: "toolCall" as const, text: "", toolName: "bash", toolCallId: "call" },
  ]) assert.equal(conversationActivity({ ...session, idle: false }, stream([block]), "connected", false), null);
  // Committed history must not hide work between tool calls and the next response.
  assert.equal(conversationActivity({ ...session, idle: false, messages: [stream([{ kind: "text", text: "Previous answer" }])] }, null, "connected", false), "working");
});

test("the clock lifetime survives live content but stops on terminal and waiting states", () => {
  const busy = { ...session, idle: false };
  const live = stream([{ kind: "text", text: "An answer in progress" }]);
  assert.equal(conversationIsWorking(session, null, "connected", true), true);
  assert.equal(conversationIsWorking(busy, live, "connected", false), true);
  assert.equal(conversationActivity(busy, live, "connected", false), null);
  assert.equal(conversationIsWorking(session, null, "connected", false), false);
  assert.equal(conversationIsWorking(busy, null, "disconnected", false), false);
  assert.equal(conversationIsWorking(busy, { ...live, error: "Failed" }, "connected", false), false);
  const interaction = { requestId: "request", sessionId: session.sessionId, pluginId: "example", kind: "confirm", data: {} };
  assert.equal(conversationIsWorking({ ...busy, interactions: [interaction] }, null, "connected", false), false);
});

test("completion, pause, errors, disconnection, and human-input waits do not animate", () => {
  assert.equal(conversationActivity(session, null, "connected", false), null);
  assert.equal(conversationActivity(null, null, "connected", true), null);
  assert.equal(conversationActivity({ ...session, idle: false }, null, "disconnected", true), null);
  assert.equal(conversationActivity({ ...session, idle: false }, stream([{ kind: "text", text: "Still visible" }]), "connecting", false), "reconnecting");
  assert.equal(conversationActivity(session, null, "connecting", false), null);
  assert.equal(conversationActivity({ ...session, idle: false, settlingReply: true }, null, "connected", false), null);
  assert.equal(conversationActivity({ ...session, idle: false, settlingReply: true }, null, "connected", true), "sending");
  assert.equal(conversationActivity({ ...session, idle: false }, { ...stream([]), error: "Failed" }, "connected", false), null);
  const interaction: NonNullable<SessionView["interactions"]>[number] = { requestId: "request", sessionId: session.sessionId, pluginId: "example", kind: "confirm", data: {} };
  assert.equal(conversationActivity({ ...session, idle: false, interactions: [interaction] }, null, "connected", false), null);
});

test("confirms optimistic sends on exact match, resized image hints, and server-transformed prompts", () => {
  const base: OptimisticPromptState = {
    sessionId: session.sessionId,
    text: "为什么变成了 灰色，解释一下",
    selectionRefIds: [],
    knownIds: new Set(["u0"]),
    accepted: false,
  };
  const root = `/Users/example/.pi/agent/pi-web/attachments/${"e".repeat(64)}`;
  const prior: ViewMessage = { id: "u0", role: "user", timestamp: "2026-01-01", blocks: [{ kind: "text", text: "之前的问题" }] };

  // Still pending while only known messages exist
  assert.equal(isOptimisticConfirmed(base, { ...session, messages: [prior] }, null), false);

  // Confirmed immediately when resized-image hint + attachment path are stripped
  const resizedUser: ViewMessage = {
    id: "u1",
    role: "user",
    timestamp: "2026-01-01",
    blocks: [
      { kind: "text", text: `为什么变成了 灰色，解释一下\n\n附件 "image.png"：${root}/image.png\n\n[Image: original 2930x2234, displayed at 2000x1525. Multiply coordinates by 1.47 to map to original image.]` },
      { kind: "image", text: "图片附件" },
    ],
  };
  assert.equal(isOptimisticConfirmed(base, { ...session, idle: false, messages: [prior, resizedUser] }, null), true);

  // If an extension/template transforms the persisted user text, confirmation still succeeds
  // once the send request was accepted or subsequent turn output/streaming has started.
  const transformedUser: ViewMessage = {
    id: "u2",
    role: "user",
    timestamp: "2026-01-01",
    blocks: [{ kind: "text", text: "Expanded prompt template content" }],
  };
  const assistantTool: ViewMessage = {
    id: "a2",
    role: "assistant",
    timestamp: "2026-01-01",
    blocks: [{ kind: "toolCall", toolName: "read", toolCallId: "c1", text: "{}" }],
  };
  assert.equal(isOptimisticConfirmed(base, { ...session, idle: false, messages: [prior, transformedUser] }, null), false);
  assert.equal(isOptimisticConfirmed({ ...base, accepted: true }, { ...session, idle: false, messages: [prior, transformedUser] }, null), true);
  assert.equal(isOptimisticConfirmed(base, { ...session, idle: false, messages: [prior, transformedUser, assistantTool] }, null), true);
  assert.equal(isOptimisticConfirmed(base, { ...session, idle: false, messages: [prior, transformedUser] }, stream([{ kind: "thinking", text: "" }])), true);

  // Never confirms against a different session
  assert.equal(isOptimisticConfirmed({ ...base, accepted: true }, { ...session, sessionId: "other", messages: [transformedUser] }, null), false);
});
