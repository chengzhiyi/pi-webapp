import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import piWeb from "../../src/server/bootstrap/pi-host.ts";
import { ExtensionHandlers } from "../helpers/extension-handlers.ts";

async function seedAuth(agentDir: string): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({
    openai: { type: "api_key", key: "fixture-openai-key" },
    anthropic: { type: "api_key", key: "fixture-anthropic-key" },
  }));
}

test("WorkspaceSessions remembers last selected model and thinking level across new chats, blank reuse, history switches, and restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-model-persist-"));
  const agentDir = join(root, "agent");
  const wsA = join(root, "ws-a");
  const wsB = join(root, "ws-b");
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await seedAuth(agentDir);
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });

  const host = new WorkspaceSessions(() => {}, () => undefined);
  try {
    await host.open(wsA, "new");
    const available = await host.models();
    const reasoningModels = available.filter((model) => {
      const resolved = host.session!.modelRuntime.getModel(model.provider, model.id);
      return resolved?.reasoning === true;
    });
    assert.ok(reasoningModels.length >= 2, "expected at least two reasoning-capable models");
    const first = reasoningModels[0]!;
    const second = reasoningModels[1]!;

    // Default models() returns providerName and filters by enabledModels when configured.
    assert.ok(first.providerName && first.providerName.length > 0, "expected human-readable providerName");
    const settingsBefore = SettingsManager.create(wsA, agentDir);
    settingsBefore.setEnabledModels([`${first.provider}/${first.id}`]);
    await settingsBefore.flush();
    const filteredModels = await host.models();
    assert.equal(filteredModels.length, 1);
    assert.equal(`${filteredModels[0]!.provider}/${filteredModels[0]!.id}`, `${first.provider}/${first.id}`);
    settingsBefore.setEnabledModels(undefined);
    await settingsBefore.flush();

    // Create a retained blank session in wsA on the first model, then switch to wsB and select the second model + high effort.
    await host.setModel(first.provider, first.id);
    await host.setThinkingLevel("low");
    await host.open(wsB, "new");
    await host.setModel(second.provider, second.id);
    await host.setThinkingLevel("high");

    // Reusing the blank session in wsA must adopt the last selected model and thinking level.
    assert.equal(await host.reuseBlank(wsA), true);
    assert.equal(host.snapshot().model, `${second.provider}/${second.id}`);
    assert.equal(host.snapshot().thinkingLevel, "high");

    // Opening an existing conversation with message history restores that conversation's own model,
    // while creating a subsequent new conversation still uses the last explicitly selected model.
    const oldManager = SessionManager.create(wsA);
    oldManager.appendModelChange(first.provider, first.id);
    oldManager.appendThinkingLevelChange("low");
    oldManager.appendMessage({ role: "user", content: [{ type: "text", text: "previous turn" }], timestamp: Date.now() });
    oldManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      api: "openai-responses",
      provider: first.provider,
      model: first.id,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    });
    const oldFile = oldManager.getSessionFile()!;
    await host.open(wsA, { sessionFile: oldFile });
    assert.equal(host.snapshot().model, `${first.provider}/${first.id}`);
    assert.equal(host.snapshot().thinkingLevel, "low");

    await host.open(wsA, "new");
    assert.equal(host.snapshot().model, `${second.provider}/${second.id}`);
    assert.equal(host.snapshot().thinkingLevel, "high");

    const settings = SettingsManager.create(wsA, agentDir);
    assert.equal(settings.getDefaultProvider(), second.provider);
    assert.equal(settings.getDefaultModel(), second.id);
    assert.equal(settings.getDefaultThinkingLevel(), "high");

    await host.dispose();

    // Restarting with a fresh WorkspaceSessions instance still starts new chats on the remembered model and thinking level.
    const restarted = new WorkspaceSessions(() => {}, () => undefined);
    try {
      await restarted.open(wsA, "new");
      assert.equal(restarted.snapshot().model, `${second.provider}/${second.id}`);
      assert.equal(restarted.snapshot().thinkingLevel, "high");
    } finally {
      await restarted.dispose();
    }
  } finally {
    await host.dispose();
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
});

test("pi-host persists TUI model/thinking selection and syncs blank sessions across TUI and SDK switches", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-host-model-persist-"));
  const agentDir = join(root, "agent");
  const wsTui = join(root, "ws-tui");
  const wsSdk = join(root, "ws-sdk");
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await seedAuth(agentDir);
  await mkdir(wsTui, { recursive: true });
  await mkdir(wsSdk, { recursive: true });

  // Discover two real reasoning models using ModelRuntime via a temporary WorkspaceSessions.
  const probe = new WorkspaceSessions(() => {}, () => undefined);
  let models: NonNullable<ExtensionCommandContext["model"]>[] = [];
  try {
    await probe.open(wsTui, "new");
    models = (await probe.session!.modelRuntime.getAvailable()).filter((model) => model.reasoning);
  } finally {
    await probe.dispose();
  }
  assert.ok(models.length >= 2);
  const modelA = models[0]!;
  const modelB = models[1]!;

  const handlers = new ExtensionHandlers();
  let currentModel = modelA;
  let currentThinking = "low";
  let command: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  let pageUrl = "";
  const ctx = {
    cwd: wsTui,
    get model() { return currentModel; },
    get thinkingLevel() { return currentThinking; },
    sessionManager: {
      getSessionId: () => "tui-blank",
      getSessionName: () => undefined,
      getBranch: () => [],
    },
    modelRegistry: {
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
      getAvailable: () => models,
    },
    isIdle: () => true,
    isProjectTrusted: () => false,
    getContextUsage: () => undefined,
    ui: {
      notify(message: string) { if (message.startsWith("pi-webapp: ")) pageUrl = message.slice("pi-webapp: ".length); },
      setStatus() {},
    },
  } as unknown as ExtensionCommandContext;

  piWeb({
    events: createEventBus(),
    registerTool() {},
    on(event: string, handler: (event: unknown, ctx: unknown) => void) { return handlers.set(event, handler); },
    getActiveTools: () => [],
    setActiveTools() {},
    getAllTools: () => [],
    registerCommand(name: string, def: { handler: typeof command }) { if (name === "web") command = def.handler; },
    getSessionName() { return undefined; },
    async setModel(model: typeof modelA) { currentModel = model; return true; },
    getThinkingLevel() { return currentThinking as ReturnType<ExtensionAPI["getThinkingLevel"]>; },
    setThinkingLevel(level: string) { currentThinking = level; },
  } as unknown as ExtensionAPI, async () => true);

  await command!("", ctx);
  const url = new URL(pageUrl);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
  const shared = (globalThis as Record<symbol, {
    bridge: { close(): Promise<void> } | null;
    workspaceSessions: { dispose(): Promise<void> } | null;
    current: unknown;
    workspaces: unknown;
    activeWorkspaceId: string | null;
    selected: "tui" | "sdk";
  }>)[Symbol.for(`pi-web.bridge-state:${new URL("../../src/server/bootstrap/pi-host.ts", import.meta.url).href}`)];
  try {
    // 1. Change model & thinking level in TUI mode -> persists to settings.json.
    const setModelRes = await fetch(`${url.origin}/api/model`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "tui-blank", provider: modelB.provider, id: modelB.id }),
    });
    assert.equal(setModelRes.status, 202, await setModelRes.text());
    const setThinkingRes = await fetch(`${url.origin}/api/thinking-level`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "tui-blank", level: "high" }),
    });
    assert.equal(setThinkingRes.status, 202, await setThinkingRes.text());

    const persistedAfterTui = SettingsManager.create(wsTui, agentDir);
    assert.equal(persistedAfterTui.getDefaultProvider(), modelB.provider);
    assert.equal(persistedAfterTui.getDefaultModel(), modelB.id);
    assert.equal(persistedAfterTui.getDefaultThinkingLevel(), "high");

    // 2. Switch to an SDK workspace -> picks up modelB and high, then switch back to modelA + medium in SDK.
    const addedRes = await fetch(`${url.origin}/api/workspace/add`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "tui-blank", path: wsSdk, create: false }),
    });
    assert.equal(addedRes.status, 202);
    const added = await addedRes.json() as { sessionId: string };
    const sdkSnap = await (await fetch(`${url.origin}/api/session`, { headers })).json();
    assert.equal(sdkSnap.model, `${modelB.provider}/${modelB.id}`);
    assert.equal(sdkSnap.thinkingLevel, "high");

    assert.equal((await fetch(`${url.origin}/api/model`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: added.sessionId, provider: modelA.provider, id: modelA.id }),
    })).status, 202);
    assert.equal((await fetch(`${url.origin}/api/thinking-level`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: added.sessionId, level: "medium" }),
    })).status, 202);

    // 3. Switch back to the blank TUI session -> syncs to modelA and medium.
    const list = await (await fetch(`${url.origin}/api/workspaces`, { headers })).json() as { items: Array<{ id: string; path: string }> };
    const tuiWs = list.items.find((item) => item.path.endsWith("ws-tui"))!;
    assert.equal((await fetch(`${url.origin}/api/session/select`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: added.sessionId, workspaceId: tuiWs.id, id: "tui-blank", path: "" }),
    })).status, 202);
    const tuiSnapAfterReturn = await (await fetch(`${url.origin}/api/session`, { headers })).json();
    assert.equal(tuiSnapAfterReturn.model, `${modelA.provider}/${modelA.id}`);
    assert.equal(tuiSnapAfterReturn.thinkingLevel, "medium");
  } finally {
    await shared?.workspaceSessions?.dispose();
    if (shared) {
      shared.workspaceSessions = null;
      await shared.bridge?.close();
      shared.bridge = null;
      shared.current = null;
      shared.workspaces = null;
      shared.activeWorkspaceId = null;
      shared.selected = "tui";
    }
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
});
