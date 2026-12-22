import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentSession, ModelRuntime, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { BridgeEvent, SessionView, SideChatView } from "../../src/contracts/bridge-contract.ts";
import { SESSION_SCHEMA_VERSION } from "../../src/contracts/bridge-contract.ts";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import { sanitizeParentBranch, SideChatManager, SIDE_CHAT_READ_ONLY_TOOLS } from "../../src/server/sessions/side-chat.ts";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";

function makeMessageEntry(
  id: string,
  parentId: string | null,
  message: Extract<SessionEntry, { type: "message" }>["message"],
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-16T12:00:00.000Z",
    message,
  };
}

test("sanitizeParentBranch keeps completed turns and trims unresolved trailing tool calls", () => {
  const user1 = makeMessageEntry("u1", null, { role: "user", content: "Explain foo", timestamp: 1 });
  const assistant1 = makeMessageEntry("a1", "u1", {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-test",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: 2,
  });
  const tool1 = makeMessageEntry("t1", "a1", {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content: [{ type: "text", text: "export const foo = 1;" }],
    isError: false,
    timestamp: 3,
  });
  const assistant2 = makeMessageEntry("a2", "t1", {
    role: "assistant",
    content: [{ type: "text", text: "foo is 1" }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-test",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 4,
  });
  // Main session is currently mid-execution: call-2 finished, call-3 is still running (no toolResult).
  const assistantInFlight = makeMessageEntry("a3", "a2", {
    role: "assistant",
    content: [
      { type: "toolCall", id: "call-2", name: "read", arguments: { path: "b.ts" } },
      { type: "toolCall", id: "call-3", name: "bash", arguments: { command: "npm test" } },
    ],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-test",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: 5,
  });
  const tool2 = makeMessageEntry("t2", "a3", {
    role: "toolResult",
    toolCallId: "call-2",
    toolName: "read",
    content: [{ type: "text", text: "export const bar = 2;" }],
    isError: false,
    timestamp: 6,
  });

  const branch = [user1, assistant1, tool1, assistant2, assistantInFlight, tool2];
  const result = sanitizeParentBranch(branch);
  assert.deepEqual(result.entries.map((entry) => entry.id), ["u1", "a1", "t1", "a2"]);
  assert.equal(result.parentMessageCount, 3);
  // Deep copy guarantee: mutating snapshot does not touch original branch.
  const firstSnapshot = result.entries[0];
  const firstOriginal = branch[0];
  assert.equal(firstSnapshot?.type, "message");
  assert.equal(firstOriginal?.type, "message");
  if (firstSnapshot.message.role === "user" && firstOriginal.message.role === "user") {
    firstSnapshot.message.content = "mutated";
    assert.equal(firstOriginal.message.content, "Explain foo");
  }
});

test("SideChatManager isolates side messages, switches modes without persisting, and streams events", async () => {
  const events: BridgeEvent[] = [];
  const activeToolsHistory: string[][] = [];
  const setModelCalls: Array<{ persist?: boolean; model: string }> = [];
  const setThinkingCalls: Array<{ persist?: boolean; level: string }> = [];

  const mockModelA = { provider: "openai", id: "gpt-fast", name: "GPT Fast" } as any;
  const mockModelB = { provider: "openai", id: "gpt-deep", name: "GPT Deep" } as any;
  const mockRuntime = {
    getModel: (provider: string, id: string) =>
      provider === "openai" && id === "gpt-deep" ? mockModelB : provider === "openai" && id === "gpt-fast" ? mockModelA : undefined,
  } as unknown as ModelRuntime;

  const parentBranch: SessionEntry[] = [
    makeMessageEntry("parent-u1", null, { role: "user", content: "Parent question", timestamp: 1 }),
    makeMessageEntry("parent-a1", "parent-u1", {
      role: "assistant",
      content: [{ type: "text", text: "Parent answer" }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-fast",
      usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2,
    }),
  ];

  const createSession = (async (opts: any) => {
    const manager = opts.sessionManager;
    const listeners = new Set<(event: any) => void>();
    let currentModel = opts.model ?? mockModelA;
    let currentThinking = opts.thinkingLevel ?? "medium";
    let idle = true;
    let disposed = false;

    const session = {
      sessionManager: manager,
      modelRuntime: mockRuntime,
      extensionRunner: { emit: async () => {} },
      agent: { streamFunction: async () => { throw new Error("unused"); } },
      get model() { return currentModel; },
      get thinkingLevel() { return currentThinking; },
      get isIdle() { return idle; },
      getAvailableThinkingLevels: () => ["low", "medium", "high"],
      setActiveToolsByName: (names: string[]) => { activeToolsHistory.push([...names]); },
      setModel: async (model: any, options?: { persist?: boolean }) => {
        currentModel = model;
        setModelCalls.push({ persist: options?.persist, model: `${model.provider}/${model.id}` });
      },
      setThinkingLevel: (level: any, options?: { persist?: boolean }) => {
        currentThinking = level;
        setThinkingCalls.push({ persist: options?.persist, level });
      },
      subscribe: (fn: (event: any) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      abort: async () => {
        idle = true;
        for (const fn of listeners) fn({ type: "agent_settled" });
      },
      dispose: () => { disposed = true; },
      prompt: async (text: string, options?: { preflightResult?: (ok: boolean) => void }) => {
        idle = false;
        options?.preflightResult?.(true);
        manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
        for (const fn of listeners) fn({ type: "agent_start" });
        const partial = { role: "assistant", content: [{ type: "text", text: `Side reply to: ${text}` }], timestamp: Date.now() };
        for (const fn of listeners) fn({ type: "message_update", message: partial });
        const finalMsg = {
          role: "assistant",
          content: [{ type: "text", text: `Side reply to: ${text}` }],
          api: "openai-responses",
          provider: currentModel.provider,
          model: currentModel.id,
          usage: { input: 10, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 22, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        manager.appendMessage(finalMsg);
        for (const fn of listeners) fn({ type: "message_end", message: finalMsg });
        idle = true;
        for (const fn of listeners) fn({ type: "agent_settled" });
        assert.equal(disposed, false);
      },
    } as unknown as AgentSession;
    return { session, extensionsResult: { extensions: [], errors: [], runtime: {} as any } };
  }) as any;

  const manager = new SideChatManager({
    publish: (event) => events.push(parseBridgeEvent(JSON.parse(JSON.stringify(event)))),
    resolveParent: async (parentSessionId) => ({
      parentSessionId,
      cwd: process.cwd(),
      branch: parentBranch,
      model: mockModelA,
      thinkingLevel: "medium",
      modelRuntime: mockRuntime,
    }),
    createSession,
  });

  // 1. Ensure opens in pure Q&A mode with parent context snapshot hidden from side transcript.
  const initial = await manager.ensure("main-1", "side-main-1");
  assert.equal(initial.mode, "chat");
  assert.equal(initial.includeParentContext, true);
  assert.equal(initial.parentMessageCount, 2);
  assert.equal(initial.messages.length, 0);
  assert.deepEqual(activeToolsHistory.at(-1), []);

  // 2. Switch to read-only tools & alternate model without persisting.
  const configured = await manager.configure("main-1", "side-main-1", {
    mode: "readonly",
    provider: "openai",
    modelId: "gpt-deep",
    thinkingLevel: "high",
  });
  assert.equal(configured.mode, "readonly");
  assert.equal(configured.model, "openai/gpt-deep");
  assert.equal(configured.thinkingLevel, "high");
  assert.deepEqual(activeToolsHistory.at(-1), [...SIDE_CHAT_READ_ONLY_TOOLS]);
  assert.deepEqual(setModelCalls, [{ persist: false, model: "openai/gpt-deep" }]);
  assert.deepEqual(setThinkingCalls, [{ persist: false, level: "high" }]);

  // 3. Send side message and verify only side-chat messages appear in view.
  await manager.send("main-1", "side-main-1", "Quick question");
  const afterSend = manager.get("side-main-1")!;
  assert.equal(afterSend.messages.length, 2);
  assert.equal(afterSend.messages[0]?.role, "user");
  assert.equal(afterSend.messages[0]?.blocks[0]?.text, "Quick question");
  assert.equal(afterSend.messages[1]?.role, "assistant");
  assert.equal(afterSend.messages[1]?.blocks[0]?.text, "Side reply to: Quick question");
  // Parent branch remains completely untouched.
  assert.equal(parentBranch.length, 2);

  // 4. Reset to standalone (no parent context).
  const standalone = await manager.reset("main-1", "side-main-1", { includeParentContext: false });
  assert.equal(standalone.includeParentContext, false);
  assert.equal(standalone.parentMessageCount, 0);
  assert.equal(standalone.messages.length, 0);
  assert.equal(standalone.mode, "readonly");

  // 5. Close emits side_chat_closed and removes from list.
  await manager.close("side-main-1");
  assert.equal(manager.get("side-main-1"), null);
  assert.ok(events.some((event) => event.type === "side_chat_closed" && event.sideChatId === "side-main-1"));

  await manager.dispose();
});

test("bridge side-chat HTTP endpoints work even while the main session is busy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-side-chat-bridge-"));
  await writeFile(join(dir, "index.html"), "<!doctype html>", "utf8");
  const chats = new Map<string, SideChatView>();
  const makeView = (parentSessionId: string, sideChatId: string, overrides: Partial<SideChatView> = {}): SideChatView => ({
    sideChatId,
    parentSessionId,
    cwd: dir,
    mode: "chat",
    includeParentContext: true,
    parentMessageCount: 4,
    model: "openai/gpt-test",
    thinkingLevel: "medium",
    thinkingLevels: ["low", "medium", "high"],
    idle: true,
    messages: [],
    streaming: null,
    ...overrides,
  });

  const busyMainSession: SessionView = {
    schemaVersion: SESSION_SCHEMA_VERSION,
    sessionId: "main-busy",
    cwd: dir,
    name: "Busy Main Chat",
    model: "openai/gpt-test",
    thinkingLevel: "medium",
    thinkingLevels: ["medium"],
    idle: false, // Main session is actively running!
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  };

  const host: BridgeHost = {
    snapshot: () => busyMainSession,
    models: () => [{ provider: "openai", id: "gpt-test", name: "GPT Test" }],
    setModel: async () => {},
    setThinkingLevel: async () => {},
    config: () => ({ projectTrusted: false, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    updateConfig: async () => ({ projectTrusted: false, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    send: async () => {},
    abort: async () => {},
    newSession: async () => {},
    workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
    addWorkspace: async () => {},
    selectWorkspace: async () => {},
    newSessionInWorkspace: async () => {},
    removeWorkspace: async () => {},
    selectSession: async () => {},
    sideChatList: (parentSessionId) => [...chats.values()].filter((c) => c.parentSessionId === parentSessionId),
    sideChatEnsure: async (parentSessionId, sideChatId = `side:${parentSessionId}`, options) => {
      const view = chats.get(sideChatId) ?? makeView(parentSessionId, sideChatId, {
        ...(options?.mode ? { mode: options.mode } : {}),
        ...(options?.includeParentContext !== undefined ? { includeParentContext: options.includeParentContext } : {}),
      });
      chats.set(sideChatId, view);
      return view;
    },
    sideChatSend: async (parentSessionId, sideChatId = `side:${parentSessionId}`, text) => {
      const view = makeView(parentSessionId, sideChatId, {
        messages: [{ id: "m1", role: "user", timestamp: "2026-12-16T12:00:00Z", blocks: [{ kind: "text", text }] }],
      });
      chats.set(sideChatId, view);
      return view;
    },
    sideChatConfigure: async (parentSessionId, sideChatId, update) => {
      const prev = chats.get(sideChatId) ?? makeView(parentSessionId, sideChatId);
      const next = { ...prev, ...(update.mode ? { mode: update.mode } : {}) };
      chats.set(sideChatId, next);
      return next;
    },
    sideChatReset: async (parentSessionId, sideChatId = `side:${parentSessionId}`, options) => {
      const next = makeView(parentSessionId, sideChatId, { includeParentContext: options?.includeParentContext ?? true });
      chats.set(sideChatId, next);
      return next;
    },
    sideChatAbort: async (sideChatId) => chats.get(sideChatId) ?? null,
    sideChatClose: async (sideChatId) => { chats.delete(sideChatId); },
  };

  const bridge = await startBridge(host, dir, new NodeTelemetry({ env: {} }), { pluginSettingsFile: join(dir, "plugins.json") });
  try {
    const parsed = new URL(bridge.url);
    const origin = parsed.origin;
    const headers = { Authorization: `Bearer ${parsed.hash.slice(1)}`, Origin: origin, "Content-Type": "application/json" };

    const sendRes = await fetch(`${origin}/api/side-chat/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "main-busy", sideChatId: "side:main-busy", text: "What is X?" }),
    });
    assert.equal(sendRes.status, 202);
    const sent = await sendRes.json() as SideChatView;
    assert.equal(sent.messages[0]?.blocks[0]?.text, "What is X?");

    const listRes = await fetch(`${origin}/api/side-chat?parentSessionId=main-busy`, { headers: { Authorization: headers.Authorization } });
    assert.equal(listRes.status, 200);
    const listed = await listRes.json() as { chats: SideChatView[] };
    assert.equal(listed.chats.length, 1);

    const cfgRes = await fetch(`${origin}/api/side-chat/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "main-busy", sideChatId: "side:main-busy", mode: "readonly" }),
    });
    assert.equal(cfgRes.status, 200);
    assert.equal((await cfgRes.json() as SideChatView).mode, "readonly");

    const closeRes = await fetch(`${origin}/api/side-chat/close`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "main-busy", sideChatId: "side:main-busy" }),
    });
    assert.equal(closeRes.status, 200);
    assert.equal(chats.size, 0);
  } finally {
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
