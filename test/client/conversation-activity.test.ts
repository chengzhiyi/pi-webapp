import assert from "node:assert/strict";
import test from "node:test";
import { conversationActivity, conversationActivityDetail, conversationIsWorking } from "../../src/client/conversation/model/conversation-activity.ts";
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
  assert.equal(conversationActivityDetail(runningTool, null, false, "zh"), "正在执行 读取文件");
  assert.equal(conversationActivityDetail(runningTool, null, false, "en"), "Running reading file");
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
  assert.equal(conversationActivity({ ...session, idle: false }, { ...stream([]), error: "Failed" }, "connected", false), null);
  const interaction: NonNullable<SessionView["interactions"]>[number] = { requestId: "request", sessionId: session.sessionId, pluginId: "example", kind: "confirm", data: {} };
  assert.equal(conversationActivity({ ...session, idle: false, interactions: [interaction] }, null, "connected", false), null);
});
