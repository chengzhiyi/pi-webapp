import assert from "node:assert/strict";
import test from "node:test";
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import type { BridgeEvent, SessionView, ViewMessage, LoginEvent, LoginPrompt } from "../../src/contracts/bridge-contract.ts";
import { SESSION_SCHEMA_VERSION } from "../../src/contracts/bridge-contract.ts";
import { parseBridgeEvent, UnsupportedStreamEventError } from "../../src/contracts/bridge-events.ts";
import { applySessionSnapshotPatch, createSessionSnapshotPatch, snapshotBase } from "../../src/contracts/session-patch.ts";

const message: ViewMessage = {
  id: "assistant-1", role: "assistant", timestamp: "2026-10-18T00:00:00Z",
  blocks: [{ kind: "text", text: "Hello" }, { kind: "thinking", text: "Reasoning" },
    { kind: "toolCall", text: "{}", toolName: "read", toolCallId: "tool-1" }, { kind: "image", text: "" }],
  usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 1, totalTokens: 3, cost: 0 },
};
const session: SessionView = {
  schemaVersion: SESSION_SCHEMA_VERSION, sessionId: "session-1", cwd: "/workspace", name: "Chat",
  model: null, thinkingLevel: null, thinkingLevels: [], idle: true, contextUsage: null,
  messages: [message], pluginEntries: [],
};

// Compile-time checks: wire types must not acquire browser-owned presentation state.
function wireTypes(view: ViewMessage, event: AuthEvent, prompt: AuthPrompt): void {
  // @ts-expect-error File state belongs only to the browser's optimistic message.
  view.localFiles;
  const loginEvent: LoginEvent = event;
  const { signal: _signal, ...publicPrompt } = prompt;
  const loginPrompt: LoginPrompt = publicPrompt;
  void loginEvent; void loginPrompt;
}
void wireTypes;

function roundtrip(event: BridgeEvent): BridgeEvent {
  return parseBridgeEvent(JSON.parse(JSON.stringify(event)));
}

test("shared contract accepts legacy and hot hosted wire event variants", () => {
  const events: BridgeEvent[] = [
    { type: "snapshot", session }, { type: "stream", message }, { type: "stream", message: null },
    { type: "workspaces", value: { items: [{ id: "ws", path: "/workspace", title: "Workspace" }], activeId: null,
      sessions: [{ id: "session-1", workspaceId: "ws", path: null, name: "Chat", modified: "now" }] } },
    { type: "error", message: "Failed", errorId: "error-1", requestId: "request-1", operationId: "operation-1", errorCode: "validation_error", errorReported: true },
    { type: "error", message: "Model failed", inTranscript: true },
    { type: "shutdown" }, { type: "shutdown", reconnect: true }, { type: "plugins_changed" }, { type: "hosted_plugins_changed" },
    { type: "fleet", snapshot: {
      configured: true,
      localHostname: "local-box",
      machines: [{
        nodeId: "node-1",
        name: "mac-mini",
        online: true,
        tags: ["darwin", "arm64"],
        linkType: "direct",
        rttMs: 12,
        webappState: "running",
        piWebappVersion: "0.1.68",
        embeddedSupported: true,
        snapshot: {
          protocolVersion: 1,
          piWebappVersion: "0.1.68",
          embeddedStageSupported: true,
          hostname: "mac-mini",
          workspaces: [{ id: "ws-1", path: "/work/app", title: "App" }],
          sessions: [{
            id: "sess-1",
            workspaceId: "ws-1",
            path: null,
            name: "Task",
            modified: "2026-12-25T00:00:00.000Z",
            idle: true,
            pendingApprovalCount: 0,
          }],
          pendingApprovals: [],
          workflowJobs: [],
          installedPlugins: [{ id: "pi-3d", name: "3D Stage", workflowActions: ["render"] }],
        },
      }],
      pendingApprovals: [{
        peerId: "node-1",
        peerName: "mac-mini",
        approvalKind: "hosted_execute",
        requestId: "req-1",
        sessionId: "sess-1",
        pluginId: "pi-3d",
        title: "Allow render",
        summary: "Run scene render",
      }],
      jobs: [{
        jobId: "wfjob_1",
        pluginId: "pi-3d",
        action: "render",
        targetNode: "node-1",
        state: "running",
        progress: "50%",
        startedAt: 1_700_000_000_000,
        endedAt: null,
      }],
      delegations: [{
        peerId: "node-1",
        peerName: "mac-mini",
        sessionId: "deleg-1",
        workspaceId: "ws-1",
        workspacePath: "/work/app",
        title: "[委派] Run tests",
        parentSessionId: "parent-1",
        state: "done",
        summary: "All tests passed",
        lastAssistantText: "Passed 12/12",
        createdAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:01:00.000Z",
        unread: true,
      }],
      syncedAt: "2026-12-25T00:00:00.000Z",
    } },
    { type: "fleet", snapshot: {
      configured: true,
      localHostname: "local-box",
      machines: [],
      pendingApprovals: [],
      jobs: [],
      syncedAt: null,
    } },
  ];
  for (const event of events) assert.deepEqual(roundtrip(event), event);
});

test("optional fields and opaque plugin payloads survive without changing the wire shape", () => {
  const event = { type: "snapshot", session: {
    ...session, model: "provider/model", thinkingLevel: "medium", thinkingLevels: ["medium"], idle: false, paused: false,
    contextUsage: { tokens: null, contextWindow: 1000, percent: null }, streaming: message,
    promptQueue: { steering: ["guide"], followUp: ["later"] }, hasPendingPrompts: true,
    queuedPrompts: [{ id: "pending", revision: 1, text: "editable", attachments: [{ name: "hint.png", image: true }], status: "queued" }],
    pluginEntries: [{ id: "entry", pluginId: "plugin", kind: "plan", timestamp: "now", data: { revision: 2 }, afterMessageId: "assistant-1" }],
    interactions: [{ requestId: "request", sessionId: session.sessionId, pluginId: "plugin", kind: "approval", data: ["opaque"] }],
    futureField: { supportedLater: true },
  } };
  assert.deepEqual(parseBridgeEvent(event), event);
  assert.deepEqual(roundtrip({ type: "snapshot", session: { ...session, streaming: null } }), { type: "snapshot", session: { ...session, streaming: null } });
  assert.deepEqual(parseBridgeEvent({ type: "stream", message: { ...message, futureField: true } }), { type: "stream", message: { ...message, futureField: true } });
  const timedMessage: ViewMessage = {
    ...message,
    usage: { ...message.usage!, ttftMs: 820, decodeMs: 6_140 },
    liveTokPerSec: 64.5,
  };
  assert.deepEqual(roundtrip({ type: "stream", message: timedMessage }), { type: "stream", message: timedMessage });
  assert.deepEqual(roundtrip({ type: "snapshot", session: { ...session, messages: [timedMessage] } }), { type: "snapshot", session: { ...session, messages: [timedMessage] } });
});

test("rejects missing, unknown and incompatible event envelopes", () => {
  for (const value of [null, [], true, "snapshot", {}, { type: 1 }]) assert.throws(() => parseBridgeEvent(value), /Invalid stream event/);
  assert.throws(
    () => parseBridgeEvent({ type: "future-event" }),
    (error) => error instanceof UnsupportedStreamEventError && /Unsupported stream event/.test(error.message),
  );
  for (const schemaVersion of [undefined, 0, 2, "1"]) {
    assert.throws(() => parseBridgeEvent({ type: "snapshot", session: { ...session, schemaVersion } }), /Unsupported session schema/);
  }
  assert.throws(() => parseBridgeEvent({ type: "snapshot" }), /Invalid session snapshot/);
});

test("validates nested snapshot fields before they reach browser state", () => {
  const invalid: Record<string, unknown>[] = [
    { sessionId: 1 }, { cwd: null }, { name: [] }, { model: {} }, { thinkingLevel: 0 },
    { thinkingLevels: [false] }, { idle: "true" }, { paused: "false" }, { messages: null },
    { promptQueue: {} }, { promptQueue: { steering: [1], followUp: [] } }, { hasPendingPrompts: "yes" },
    { queuedPrompts: [{}] }, { queuedPrompts: [{ id: "a", revision: 0, text: "b", attachments: [], status: "queued" }] },
    { queuedPrompts: [{ id: "a", revision: 1, text: "b", attachments: [{ name: "x", image: "yes" }], status: "queued" }] },
    { messages: [{ ...message, role: "invalid" }] }, { messages: [{ ...message, blocks: [{ kind: "text" }] }] },
    { messages: [{ ...message, blocks: [{ kind: "invalid", text: "" }] }] },
    { messages: [{ ...message, usage: { ...message.usage, cost: Infinity } }] },
    { messages: [{ ...message, usage: { ...message.usage, ttftMs: -1 } }] },
    { messages: [{ ...message, usage: { ...message.usage, decodeMs: Number.NaN } }] },
    { messages: [{ ...message, liveTokPerSec: -5 }] },
    { messages: [{ ...message, isError: "yes" }] }, { messages: [{ ...message, toolName: 7 }] },
    { contextUsage: {} }, { contextUsage: { tokens: 1, contextWindow: "1000", percent: 1 } },
    { pluginEntries: [{}] }, { interactions: [{}] }, { interactions: "pending" }, { streaming: {} },
  ];
  for (const fields of invalid) assert.throws(() => parseBridgeEvent({ type: "snapshot", session: { ...session, ...fields } }), /Invalid session snapshot/);
});

test("validates stream, workspace, error and shutdown payloads", () => {
  const invalid = [
    { type: "stream" }, { type: "stream", message: {} },
    { type: "workspaces", value: { items: [], activeId: null } },
    { type: "workspaces", value: { items: [{ id: "ws", path: "/", title: "W", available: "yes" }], activeId: null, sessions: [] } },
    { type: "workspaces", value: { items: [], activeId: 1, sessions: [] } },
    { type: "workspaces", value: { items: [], activeId: null, sessions: [{ id: "s", workspaceId: "w", path: null, name: "N", modified: "now", idle: "true" }] } },
    { type: "error", message: {} }, { type: "error", message: "Failure", errorReported: "true" }, { type: "error", message: "Failure", inTranscript: 1 },
    { type: "error", message: "Failure", errorId: 1 }, { type: "shutdown", reconnect: "true" },
    { type: "fleet" },
    { type: "fleet", snapshot: { configured: "yes", localHostname: "local", machines: [], pendingApprovals: [], jobs: [], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [{ nodeId: "n1", name: "a", online: true, tags: [], webappState: "bogus", embeddedSupported: true, snapshot: null }], pendingApprovals: [], jobs: [], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [], pendingApprovals: [{ peerId: "n1" }], jobs: [], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [], pendingApprovals: [], jobs: [{ jobId: 123 }], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [], pendingApprovals: [], jobs: [{ jobId: "wfjob_1", pluginId: "p", action: "render", targetNode: "n1", state: "bogus_state" }], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [{
      nodeId: "n1", name: "a", online: true, tags: [], webappState: "running", embeddedSupported: true,
      snapshot: {
        protocolVersion: 1, piWebappVersion: "0.1.70", embeddedStageSupported: true, hostname: "a",
        workspaces: [], sessions: [], pendingApprovals: [], installedPlugins: [],
        workflowJobs: [{ jobId: "wfjob_2", pluginId: "p", action: "render", targetNode: "local", state: "not_a_state" }],
      },
    }], pendingApprovals: [], jobs: [], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [], pendingApprovals: [], jobs: [], delegations: "not-an-array", syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [], pendingApprovals: [], jobs: [], delegations: [{
      peerId: "node-1", peerName: "mac-mini", sessionId: "deleg-1", workspaceId: "ws-1", workspacePath: "/work/app",
      title: "Task", state: "invalid_state", summary: "", createdAt: "now", updatedAt: "now", unread: false,
    }], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [], pendingApprovals: [], jobs: [], delegations: [{
      peerId: "node-1", peerName: "mac-mini", sessionId: "deleg-1", workspaceId: "ws-1", workspacePath: "/work/app",
      title: "Task", state: "running", summary: "", createdAt: "now", updatedAt: "now", unread: "yes",
    }], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [], pendingApprovals: [], jobs: [], delegations: [{
      peerId: "node-1", peerName: "mac-mini", sessionId: "deleg-1", workspaceId: "ws-1", workspacePath: "/work/app",
      title: "Task", state: "failed", summary: "Boom", error: 42, createdAt: "now", updatedAt: "now", unread: true,
    }], syncedAt: null } },
    { type: "fleet", snapshot: { configured: true, localHostname: "local", machines: [], pendingApprovals: [], jobs: [], delegations: [{
      peerId: "node-1", peerName: "mac-mini", sessionId: "deleg-1", workspaceId: "ws-1", workspacePath: "/work/app",
      title: "Task", state: "done", summary: "OK", parentSessionId: null, createdAt: "now", updatedAt: "now", unread: false,
    }], syncedAt: null } },
  ];
  for (const event of invalid) assert.throws(() => parseBridgeEvent(event), /Invalid stream event/);
});

test("validates update_state payloads and rejects malformed entries", () => {
  const valid = {
    type: "update_state",
    status: {
      current: "0.1.0",
      latest: "0.2.0",
      available: true,
      canRestart: true,
      channel: "stable",
      stage: "scheduled",
      stagedVersion: "0.2.0",
      scheduled: { version: "0.2.0", blockers: [{ kind: "chat", message: "Chat running" }], canForce: false },
      lastCheckedAt: "2026-12-31T00:00:00.000Z",
      skippedFailedVersion: "0.1.9",
    },
  };
  assert.deepEqual(parseBridgeEvent(valid), valid);

  const invalid = [
    { type: "update_state" },
    { type: "update_state", status: { current: "0.1.0" } },
    { type: "update_state", status: { current: "0.1.0", latest: 123, available: false, canRestart: true } },
    { type: "update_state", status: { current: "0.1.0", latest: null, available: false, canRestart: true, stage: "bogus" } },
    { type: "update_state", status: { current: "0.1.0", latest: null, available: false, canRestart: true, channel: "nightly" } },
    { type: "update_state", status: { current: "0.1.0", latest: null, available: false, canRestart: true, scheduled: { version: "0.2.0", blockers: [{ kind: "unknown", message: "x" }], canForce: false } } },
  ];
  for (const event of invalid) assert.throws(() => parseBridgeEvent(event), /Invalid stream event/);
});

test("validation errors do not include wire content", () => {
  const secret = "private conversation and credential fragment";
  for (const value of [
    { type: secret },
    { type: "snapshot", session: { schemaVersion: secret } },
    { type: "snapshot_patch", patch: { schemaVersion: secret } },
    { type: "stream", message: { text: secret } },
  ]) {
    assert.throws(() => parseBridgeEvent(value), error => error instanceof Error && !error.message.includes(secret));
  }
});

test("validates snapshot_patch envelopes and applies incremental session deltas cleanly", () => {
  const baseSession: SessionView = {
    ...session,
    idle: false,
    activityId: 1,
    paused: true,
    streaming: message,
    messages: [message],
    pluginEntries: [{ id: "pe-1", pluginId: "plugin", kind: "plugin/card", timestamp: "now", data: { step: 1 }, afterMessageId: message.id }],
  };
  const appendedMessage: ViewMessage = {
    id: "tool-1",
    role: "tool",
    timestamp: "now",
    blocks: [{ kind: "text", text: "file contents" }],
    toolCallId: "call-1",
    toolName: "read",
    isError: false,
  };
  const appendedPluginEntry = {
    id: "pe-2",
    pluginId: "plugin",
    kind: "plugin/card",
    timestamp: "now",
    data: { step: 2 },
    afterMessageId: appendedMessage.id,
  };
  const nextSession: SessionView = {
    ...session,
    idle: true,
    activityId: 2,
    streaming: null,
    messages: [message, appendedMessage],
    pluginEntries: [...baseSession.pluginEntries, appendedPluginEntry],
  };

  const patch = createSessionSnapshotPatch(snapshotBase(baseSession), nextSession);
  assert.ok(patch);
  const wire = roundtrip({ type: "snapshot_patch", patch });
  assert.equal(wire.type, "snapshot_patch");
  const applied = applySessionSnapshotPatch(baseSession, wire.patch);
  assert.deepEqual(applied, nextSession);
  assert.equal(applied!.messages[0], baseSession.messages[0], "existing message references must be preserved");
  assert.equal(applied!.paused, undefined, "cleared optional fields must not leak from previous state");

  // Metadata-only update preserves array references and replaces pluginEntries when truncated.
  const replacedPlugins: SessionView = { ...nextSession, name: "Renamed", pluginEntries: [] };
  const pluginReplacePatch = createSessionSnapshotPatch(snapshotBase(nextSession), replacedPlugins);
  assert.ok(pluginReplacePatch);
  assert.deepEqual(pluginReplacePatch.pluginEntries, []);
  const appliedReplaced = applySessionSnapshotPatch(nextSession, pluginReplacePatch);
  assert.deepEqual(appliedReplaced, replacedPlugins);
  assert.equal(appliedReplaced!.messages, nextSession.messages, "empty append must preserve messages array reference");

  // Session switch, history truncation, or in-place history edits force a full snapshot fallback.
  assert.equal(createSessionSnapshotPatch(snapshotBase(nextSession), { ...nextSession, sessionId: "session-2" }), null);
  assert.equal(createSessionSnapshotPatch(snapshotBase(nextSession), { ...nextSession, messages: [message] }), null);
  assert.equal(
    createSessionSnapshotPatch(snapshotBase(nextSession), {
      ...nextSession,
      messages: [{ ...message, blocks: [{ kind: "text", text: "mutated" }] }, appendedMessage],
    }),
    null,
  );

  // Client baseline mismatch returns null so the caller triggers a full resync.
  assert.equal(applySessionSnapshotPatch(null, patch), null);
  assert.equal(applySessionSnapshotPatch(nextSession, patch), null);
  assert.equal(applySessionSnapshotPatch({ ...baseSession, sessionId: "other" }, patch), null);

  // Schema and field validation for snapshot_patch.
  assert.throws(() => parseBridgeEvent({ type: "snapshot_patch", patch: { ...patch, schemaVersion: 2 } }), /Unsupported session schema/);
  assert.throws(() => parseBridgeEvent({ type: "snapshot_patch", patch: { ...patch, baseMessageCount: -1 } }), /Invalid session snapshot patch/);
  assert.throws(() => parseBridgeEvent({ type: "snapshot_patch", patch: { ...patch, appendMessages: "bad" } }), /Invalid session snapshot patch/);
  assert.throws(() => parseBridgeEvent({ type: "snapshot_patch" }), /Invalid session snapshot patch/);
});
