import { createEventBus } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import piWeb from "../../src/server/bootstrap/pi-host.ts";
import type { Bridge } from "../../src/server/transport/bridge.ts";
import type { WorkspaceRegistry } from "../../src/server/workspaces/workspaces.ts";
import type { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { controlledReply } from "../helpers/controlled-reply.ts";
import { ExtensionHandlers } from "../helpers/extension-handlers.ts";

test("web keeps a fresh Pi sender after creating a session", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "pi-web-flow-"));
  const canonicalTemporary = await realpath(temporary);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(temporary, "agent");
  const handlers = new ExtensionHandlers();
  const delivered: string[] = [];
  const deliveryOptions: unknown[] = [];
  let busy = false;
  const openedPages: string[] = [];
  const notices: Array<"info" | "warning" | "error" | undefined> = [];
  let failToOpen = false;
  let command: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  let pageUrl = "";
  let oldRuntimeStale = false;
  const context = (id: string) => ({
    cwd: temporary,
    model: undefined,
    thinkingLevel: "medium",
    sessionManager: {
      getSessionId: () => id,
      getSessionName: () => undefined,
      getBranch: () => [],
    },
    isIdle: () => !busy,
    getContextUsage: () => undefined,
    ui: {
      notify(message: string, type?: "info" | "warning" | "error") {
        pageUrl = message.slice("pi-webapp: ".length);
        notices.push(type);
      },
      setStatus() {},
    },
  });
  const fresh = {
    ...context("new"),
    async sendUserMessage(text: string, options?: unknown) { delivered.push(text); deliveryOptions.push(options); },
  } as unknown as ExtensionCommandContext;
  const initial = {
    ...context("old"),
    async newSession(options?: { withSession?: (ctx: ExtensionCommandContext) => Promise<void> }) {
      oldRuntimeStale = true;
      await handlers.get("session_shutdown")?.({ reason: "new" }, initial);
      await options?.withSession?.(fresh);
      await handlers.get("session_start")?.({ type: "session_start" }, fresh);
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  piWeb({
    events: createEventBus(),
    registerTool() {},
    on(event: string, handler: (event: unknown, ctx: unknown) => void) { return handlers.set(event, handler); },
    getActiveTools: () => [], setActiveTools() {}, getAllTools: () => [],
    registerCommand(name: string, definition: { handler: typeof command }) { if (name === "web") command = definition.handler; },
    getSessionName() { if (oldRuntimeStale) throw new Error("stale Pi API"); return undefined; },
    sendUserMessage() { if (oldRuntimeStale) throw new Error("stale Pi API"); },
  } as unknown as ExtensionAPI, async (url) => {
    openedPages.push(url);
    if (failToOpen) throw new Error("no browser available");
    return true;
  });
  assert.ok(command);
  await command("", initial);
  const url = new URL(pageUrl);
  assert.deepEqual(openedPages, [pageUrl]);
  await command("", initial);
  assert.deepEqual(openedPages, [pageUrl, pageUrl]);
  failToOpen = true;
  await command("", initial);
  assert.deepEqual(openedPages, [pageUrl, pageUrl, pageUrl]);
  assert.deepEqual(notices, ["info", "info", "warning"]);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
  const shared = (globalThis as Record<symbol, { bridge: Bridge | null; workspaceSessions: unknown; selected: "tui" | "sdk" }>)[Symbol.for(`pi-web.bridge-state:${new URL("../../src/server/bootstrap/pi-host.ts", import.meta.url).href}`)];
  try {
    const created = await fetch(`${url.origin}/api/new-session`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "old" }),
    });
    assert.equal(created.status, 202);
    const snapshot = await fetch(`${url.origin}/api/session`, { headers });
    assert.equal((await snapshot.json()).sessionId, "new");
    const sent = await fetch(`${url.origin}/api/message`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "new", text: "hello" }),
    });
    assert.equal(sent.status, 202);
    assert.deepEqual(delivered, ["hello"]);
    busy = true;
    for (const delivery of ["steer", "followUp"]) {
      const appended = await fetch(`${url.origin}/api/message`, {
        method: "POST", headers, body: JSON.stringify({ sessionId: "new", text: delivery, delivery }),
      });
      assert.equal(appended.status, 202);
    }
    assert.deepEqual(delivered, ["hello", "steer"], "a web follow-up stays editable rather than entering Pi immediately");
    const pending = async () => (await (await fetch(`${url.origin}/api/session`, { headers })).json()).queuedPrompts as Array<{ id: string; revision: number; text: string }>;
    const update = async (item: { id: string; revision: number }, action: object) => fetch(`${url.origin}/api/prompt-queue`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "new", id: item.id, revision: item.revision, action }),
    });
    const row = (await pending())[0]!;
    assert.equal((await update(row, { kind: "edit", text: "edited follow-up" })).status, 202);
    assert.equal((await update(row, { kind: "remove" })).status, 409, "stale edits cannot delete a changed TUI row");
    const edited = (await pending())[0]!;
    assert.equal((await update(edited, { kind: "steer" })).status, 202);
    assert.deepEqual(delivered, ["hello", "steer", "edited follow-up"]);
    assert.deepEqual(deliveryOptions.slice(1), [
      { expandPromptTemplates: true, deliverAs: "steer" }, { expandPromptTemplates: true, deliverAs: "steer" },
    ], "the replacement TUI context receives steering, not the stale Pi API");
    for (const text of ["delete this", "automatic next"]) await fetch(`${url.origin}/api/message`, { method: "POST", headers, body: JSON.stringify({ sessionId: "new", text, delivery: "followUp" }) });
    assert.equal((await update((await pending())[0]!, { kind: "remove" })).status, 202);
    busy = false;
    await handlers.get("agent_settled")?.({ type: "agent_settled" }, fresh);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(delivered, ["hello", "steer", "edited follow-up", "automatic next"]);
    assert.equal((await pending()).length, 0);
    // A deleted workspace must not turn unrelated list refreshes into Sentry errors.
    const registry = (shared as unknown as { workspaces: WorkspaceRegistry }).workspaces;
    const stalePath = join(temporary, "removed-worktree");
    const stale = await registry.add(stalePath, true);
    const savedSession = SessionManager.create(stale.path);
    savedSession.appendMessage({ role: "user", content: "saved before removal", timestamp: Date.now() });
    savedSession.appendMessage({ role: "assistant", content: [{ type: "text", text: "saved" }], timestamp: Date.now() } as Parameters<SessionManager["appendMessage"]>[0]);
    await rm(stalePath, { recursive: true });
    const workspaceErrors: unknown[] = [];
    const originalReport = shared.bridge!.reportError;
    shared.bridge!.reportError = (cause) => { workspaceErrors.push(cause); return "event"; };
    try {
      for (let refresh = 0; refresh < 2; refresh++) {
        const listing = await (await fetch(`${url.origin}/api/workspaces`, { headers })).json();
        assert.equal(listing.items.find((item: { id: string }) => item.id === stale.id).available, false);
        assert.ok(listing.sessions.some((item: { id: string }) => item.id === "new"));
        assert.ok(!listing.sessions.some((item: { workspaceId: string }) => item.workspaceId === stale.id));
      }
      const healthy = registry.list().find((item) => item.path === canonicalTemporary)!;
      const selected = await fetch(`${url.origin}/api/session/select`, {
        method: "POST", headers, body: JSON.stringify({ sessionId: "new", workspaceId: healthy.id, id: "new", path: "" }),
      });
      assert.equal(selected.status, 202);
      assert.deepEqual(workspaceErrors, []);
      for (const route of ["/api/workspace/select", "/api/workspace/new-session", "/api/session/select"]) {
        const response = await fetch(`${url.origin}${route}`, {
          method: "POST", headers,
          body: JSON.stringify({ sessionId: "new", id: stale.id, workspaceId: stale.id, path: "stale-session.jsonl" }),
        });
        const body = await response.json();
        assert.equal(body.error, "工作区目录不可用，请恢复目录或从列表移除后重新添加");
        assert.equal(body.errorCode, "validation_error");
        assert.equal((await (await fetch(`${url.origin}/api/session`, { headers })).json()).sessionId, "new");
      }
      await mkdir(stalePath);
      const restored = await (await fetch(`${url.origin}/api/workspaces`, { headers })).json();
      assert.notEqual(restored.items.find((item: { id: string }) => item.id === stale.id).available, false);
      assert.ok(restored.sessions.some((item: { id: string }) => item.id === savedSession.getSessionId()));
      await rm(stalePath, { recursive: true });
      const removed = await fetch(`${url.origin}/api/workspace/remove`, {
        method: "POST", headers, body: JSON.stringify({ sessionId: "new", id: stale.id }),
      });
      assert.equal(removed.status, 202);
      assert.deepEqual(workspaceErrors, []);
    } finally {
      shared.bridge!.reportError = originalReport;
    }
    // TUI events use the same observer: warning tool results stay in breadcrumbs, while error-level tool failures report once with start-time correlation.
    const instrumented = shared as unknown as { telemetry: { enabled: boolean; session(value: string): string }; operation?: { requestId: string; operationId: string }; bridge: Bridge };
    const previousTelemetry = instrumented.telemetry;
    const report = instrumented.bridge.reportError;
    const breadcrumb = instrumented.bridge.breadcrumb;
    const diagnostic: Record<string, unknown>[] = [];
    const toolBreadcrumbs: Array<{ category: string; context: Record<string, unknown> }> = [];
    instrumented.telemetry = { enabled: true, session: () => "anonymous" };
    instrumented.bridge.reportError = (_cause, context = {}) => { diagnostic.push(context); return "event"; };
    instrumented.bridge.breadcrumb = (category, context = {}) => { toolBreadcrumbs.push({ category, context }); };
    try {
      instrumented.operation = { requestId: "request-start", operationId: "operation-start" };
      handlers.get("tool_execution_start")?.({ toolCallId: "private-call", toolName: "bash", args: { command: "private command" } }, fresh);
      instrumented.operation = { requestId: "request-new", operationId: "operation-new" };
      const content = [{ type: "text", text: "private output\n\nCommand exited with code 7" }];
      handlers.get("tool_execution_end")?.({ toolCallId: "private-call", toolName: "bash", isError: true, result: { content } }, fresh);
      handlers.get("message_end")?.({ message: { role: "toolResult", toolCallId: "private-call", toolName: "bash", isError: true, content } }, fresh);
      assert.equal(diagnostic.length, 0);
      const failedCrumbs = toolBreadcrumbs.filter((entry) => entry.category === "tool_failed");
      assert.equal(failedCrumbs.length, 1);
      assert.equal(failedCrumbs[0]?.context.operationId, "operation-start");
      assert.equal(failedCrumbs[0]?.context.exitCode, 7);
      assert.equal(failedCrumbs[0]?.context.level, "warning");
      assert.ok(!JSON.stringify(toolBreadcrumbs).includes("private"));

      instrumented.operation = { requestId: "request-err", operationId: "operation-err" };
      handlers.get("tool_execution_start")?.({ toolCallId: "private-err-call", toolName: "bash", args: { command: "private err" } }, fresh);
      instrumented.operation = { requestId: "request-other", operationId: "operation-other" };
      const errContent = [{ type: "text", text: "private unrecognized crash" }];
      handlers.get("tool_execution_end")?.({ toolCallId: "private-err-call", toolName: "bash", isError: true, result: { content: errContent } }, fresh);
      handlers.get("message_end")?.({ message: { role: "toolResult", toolCallId: "private-err-call", toolName: "bash", isError: true, content: errContent } }, fresh);
      assert.equal(diagnostic.length, 1);
      assert.equal(diagnostic[0]?.operationId, "operation-err");
      assert.equal(diagnostic[0]?.level, "error");
      assert.ok(!JSON.stringify(diagnostic).includes("private"));
    } finally {
      instrumented.telemetry = previousTelemetry; instrumented.bridge.reportError = report; instrumented.bridge.breadcrumb = breadcrumb; instrumented.operation = undefined;
    }
    const nextDirectory = join(temporary, "another-project");
    const added = await fetch(`${url.origin}/api/workspace/add`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "new", path: nextDirectory, create: true }),
    });
    assert.equal(added.status, 202, await added.text());
    const changed = await fetch(`${url.origin}/api/session`, { headers });
    assert.equal((await changed.json()).cwd, await realpath(nextDirectory));
    const workspaces = await fetch(`${url.origin}/api/workspaces`, { headers });
    const listed = await workspaces.json();
    assert.equal(listed.items.length, 2);
    const initialWorkspace = listed.items.find((item: { path: string }) => item.path === canonicalTemporary);
    const selected = await fetch(`${url.origin}/api/workspace/select`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: (await (await fetch(`${url.origin}/api/session`, { headers })).json()).sessionId, id: initialWorkspace.id }),
    });
    assert.equal(selected.status, 202, await selected.text());
    const back = await fetch(`${url.origin}/api/session`, { headers });
    assert.equal((await back.json()).cwd, temporary);
    const otherDirectory = await realpath(nextDirectory);
    const other = SessionManager.create(otherDirectory);
    other.appendMessage({ role: "user", content: "other workspace", timestamp: Date.now() });
    other.appendMessage({ role: "assistant", content: [{ type: "text", text: "ready" }], timestamp: Date.now(), provider: "test", model: "model", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } } } as Parameters<SessionManager["appendMessage"]>[0]);
    const all = await (await fetch(`${url.origin}/api/workspaces`, { headers })).json();
    const otherWorkspace = all.items.find((item: { path: string }) => item.path === otherDirectory);
    const otherSession = all.sessions.find((item: { id: string }) => item.id === other.getSessionId());
    assert.equal(otherSession.workspaceId, otherWorkspace.id);
    const switched = await fetch(`${url.origin}/api/session/select`, {
      method: "POST", headers,
      body: JSON.stringify({ sessionId: "new", workspaceId: otherWorkspace.id, id: otherSession.id, path: otherSession.path }),
    });
    assert.equal(switched.status, 202, await switched.text());
    assert.equal((await (await fetch(`${url.origin}/api/session`, { headers })).json()).sessionId, other.getSessionId());
    const sessions = shared.workspaceSessions as WorkspaceSessions;
    const running = sessions.session!;
    const reply = await controlledReply(running, "Background reply completed");
    await sessions.send("Continue in the background"); await reply.ready;
    handlers.get("message_update")?.({ message: { role: "assistant", timestamp: Date.now(), content: [{ type: "text", text: "TUI partial progress" }] } }, fresh);
    const selectTui = await fetch(`${url.origin}/api/session/select`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: other.getSessionId(), workspaceId: initialWorkspace.id, id: "new", path: "" }),
    });
    assert.equal(selectTui.status, 202, await selectTui.text());
    assert.ok(JSON.stringify((await (await fetch(`${url.origin}/api/session`, { headers })).json()).streaming).includes("TUI partial progress"));
    handlers.get("message_end")?.({ message: { role: "assistant", content: [] } }, fresh);
    assert.equal(running.isIdle, false, "switching to the TUI must not stop SDK work");
    const freshChat = await fetch(`${url.origin}/api/workspace/new-session`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "new", id: initialWorkspace.id }),
    });
    assert.equal(freshChat.status, 202, await freshChat.text());
    const emptyId = sessions.snapshot().sessionId;
    const emptyFile = sessions.session!.sessionManager.getSessionFile();
    const returnToRunning = () => fetch(`${url.origin}/api/session/select`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: sessions.snapshot().sessionId, workspaceId: otherWorkspace.id, id: other.getSessionId(), path: "" }),
    });
    assert.equal((await returnToRunning()).status, 202, "cached sessions can be selected without a saved path");
    assert.equal(sessions.session, running);
    const withBackground = await (await fetch(`${url.origin}/api/workspaces`, { headers })).json();
    assert.ok(!withBackground.sessions.some((item: { id: string }) => item.id === emptyId), "empty background chats leave the sidebar but stay selectable by id");
    assert.ok(withBackground.sessions.some((item: { id: string }) => item.id === "new"), "the TUI stays reachable while in the background");
    const returnToEmpty = await fetch(`${url.origin}/api/session/select`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: other.getSessionId(), workspaceId: initialWorkspace.id, id: emptyId, path: emptyFile ?? "" }),
    });
    assert.equal(returnToEmpty.status, 202, await returnToEmpty.text());
    reply.finish(); await running.waitForIdle();
    assert.equal((await (await fetch(`${url.origin}/api/session`, { headers })).json()).sessionId, emptyId);
    assert.equal((await returnToRunning()).status, 202);
    assert.ok(JSON.stringify(sessions.snapshot().messages).includes("Background reply completed"));
    const retired = shared.bridge!;
    const sdkSessions = shared.workspaceSessions;
    // Simulate /reload retaining a bridge from a different production build.
    (retired as { buildId: string }).buildId = "prior-build";
    await command("", fresh);
    assert.notEqual(shared.bridge, retired);
    assert.equal(shared.workspaceSessions, sdkSessions);
    const reopened = new URL(pageUrl);
    const retained = await fetch(`${reopened.origin}/api/session`, { headers: { Authorization: `Bearer ${reopened.hash.slice(1)}` } });
    assert.equal((await retained.json()).sessionId, other.getSessionId());
    // Old bridges can survive /reload until /web upgrades them.
    const oldBridge = shared.bridge!;
    (oldBridge as unknown as { breadcrumb?: unknown }).breadcrumb = undefined;
    (oldBridge as unknown as { reportError?: unknown }).reportError = undefined;
    assert.doesNotThrow(() => handlers.get("agent_start")?.({}, fresh));
    assert.doesNotThrow(() => handlers.get("agent_settled")?.({}, fresh));
    // A pre-Sentry SDK class must be recreated without losing its session manager.
    const legacy = shared.workspaceSessions as { telemetryVersion?: number };
    Object.defineProperty(legacy, "telemetryVersion", { value: undefined, configurable: true });
    await command("", fresh);
    assert.notEqual(shared.workspaceSessions, legacy);
    assert.equal((shared.workspaceSessions as { telemetryVersion: number }).telemetryVersion, 2);
    const upgraded = new URL(pageUrl);
    const migrated = await fetch(`${upgraded.origin}/api/session`, { headers: { Authorization: `Bearer ${upgraded.hash.slice(1)}` } });
    assert.equal((await migrated.json()).sessionId, other.getSessionId());
    // A legacy host used only through the TUI has no active SDK session.
    const inactive = shared.workspaceSessions as { dispose(): Promise<void> };
    await inactive.dispose();
    shared.selected = "tui";
    Object.defineProperty(inactive, "telemetryVersion", { value: undefined, configurable: true });
    (shared.bridge as unknown as { reportError?: unknown }).reportError = undefined;
    await command("", fresh);
    assert.notEqual(shared.workspaceSessions, inactive);
    assert.equal((shared.workspaceSessions as { session: unknown }).session, null);
    const tuiBridge = new URL(pageUrl);
    const tuiSession = await fetch(`${tuiBridge.origin}/api/session`, { headers: { Authorization: `Bearer ${tuiBridge.hash.slice(1)}` } });
    assert.equal((await tuiSession.json()).sessionId, "new");
  } finally {
    await (shared as unknown as { hosted?: { shutdown(): Promise<void> } }).hosted?.shutdown();
    (shared as unknown as { hosted?: unknown }).hosted = undefined;
    await (shared.workspaceSessions as { dispose(): Promise<void> } | null)?.dispose();
    shared.workspaceSessions = null;
    await shared.bridge?.close();
    shared.bridge = null;
    const workspaces = (shared as unknown as { workspaces: WorkspaceRegistry | null }).workspaces;
    (shared as unknown as { workspaces: WorkspaceRegistry | null }).workspaces = null;
    await workspaces?.flush();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temporary, { recursive: true, force: true });
  }
});

test("consecutive POST /api/config updates on initial TUI session refresh commandContext across reloads", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "pi-web-config-reload-"));
  const skillDir = join(temporary, "demo-skill");
  await mkdir(skillDir, { recursive: true });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(temporary, "agent");
  let generation = 0;
  let reloadCount = 0;
  let pageUrl = "";
  const staleError = "This extension ctx is stale after session replacement or reload.";

  const makeGeneration = () => {
    const myGen = ++generation;
    let stale = false;
    const handlers = new ExtensionHandlers();
    const commands = new Map<string, { description: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
    const assertActive = () => {
      if (stale) throw new Error(staleError);
    };
    const makeBaseCtx = () => ({
      get cwd() { assertActive(); return temporary; },
      model: undefined,
      thinkingLevel: "medium",
      sessionManager: {
        getSessionId: () => "tui-session-1",
        getSessionName: () => undefined,
        getBranch: () => [],
        getTree: () => [],
        getLeafId: () => null,
        getEntry: () => undefined,
        getLeafEntry: () => undefined,
      },
      isIdle: () => { assertActive(); return true; },
      isProjectTrusted: () => true,
      getContextUsage: () => undefined,
      ui: {
        notify(message: string) {
          if (message.startsWith("pi-webapp: ")) pageUrl = message.slice("pi-webapp: ".length);
        },
        setStatus() {},
      },
    });
    const makeCommandCtx = (): ExtensionCommandContext => Object.assign(makeBaseCtx(), {
      async newSession() { assertActive(); return { cancelled: false }; },
      async navigateTree() { assertActive(); return { cancelled: false }; },
      async reload() {
        assertActive();
        reloadCount++;
        await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "reload" }, makeBaseCtx());
        stale = true;
        const next = makeGeneration();
        await next.handlers.get("session_start")?.({ type: "session_start", reason: "reload" }, next.makeBaseCtx());
      },
    }) as unknown as ExtensionCommandContext;

    const api = {
      events: createEventBus(),
      registerTool() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => void) { return handlers.set(event, handler); },
      getActiveTools: () => [],
      setActiveTools() {},
      getAllTools: () => [],
      getCommands: () => [...commands.entries()].map(([name, def]) => ({ name, description: def.description, source: "extension" })),
      registerCommand(name: string, definition: { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
        commands.set(name, { description: definition.description ?? "", handler: definition.handler });
      },
      getSessionName() { assertActive(); return undefined; },
      sendUserMessage(content: string, options?: { expandPromptTemplates?: boolean }) {
        assertActive();
        if (options?.expandPromptTemplates && content.startsWith("/")) {
          const space = content.indexOf(" ");
          const cmdName = space === -1 ? content.slice(1) : content.slice(1, space);
          const args = space === -1 ? "" : content.slice(space + 1);
          const cmd = commands.get(cmdName);
          if (cmd) {
            void cmd.handler(args, makeCommandCtx());
            return;
          }
        }
        throw new Error(`Unexpected prompt sent to LLM: ${content}`);
      },
    } as unknown as ExtensionAPI;

    piWeb(api, async () => true);
    return { gen: myGen, handlers, commands, makeBaseCtx, makeCommandCtx };
  };

  const shared = (globalThis as Record<symbol, { bridge: Bridge | null; workspaceSessions: { dispose(): Promise<void> } | null; workspaces: unknown; commandContext: unknown; current: unknown; selected: "tui" | "sdk" }>)[Symbol.for(`pi-web.bridge-state:${new URL("../../src/server/bootstrap/pi-host.ts", import.meta.url).href}`)];
  shared.workspaces = null;
  try {
    const first = makeGeneration();
    const webCmd = first.commands.get("web");
    assert.ok(webCmd);
    assert.equal(first.commands.has("web-refresh-context"), false, "refreshing commandContext must not register an extra slash command");
    await webCmd.handler("", first.makeCommandCtx());
    const url = new URL(pageUrl);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };

    const addRes = await fetch(`${url.origin}/api/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "tui-session-1", kind: "skills", scope: "global", action: "add", value: skillDir }),
    });
    assert.equal(addRes.status, 200, await addRes.text());

    const rmRes = await fetch(`${url.origin}/api/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "tui-session-1", kind: "skills", scope: "global", action: "remove", value: skillDir }),
    });
    assert.equal(rmRes.status, 200, await rmRes.text());
    assert.equal(reloadCount, 2, "both consecutive config updates must reload on fresh active commandContext");

    const cmdsRes = await fetch(`${url.origin}/api/commands`, { headers });
    assert.equal(cmdsRes.status, 200);
    const cmds = await cmdsRes.json() as Array<{ name: string }>;
    assert.ok(!cmds.some((c) => c.name === "web" || c.name === "web-dev-reload" || c.name === "web-prepare-stop" || c.name === "web-refresh-context"), "internal web commands must stay hidden from /api/commands");
  } finally {
    await (shared as unknown as { hosted?: { shutdown(): Promise<void> } }).hosted?.shutdown();
    (shared as unknown as { hosted?: unknown }).hosted = undefined;
    await shared.workspaceSessions?.dispose();
    shared.workspaceSessions = null;
    await shared.bridge?.close();
    shared.bridge = null;
    const workspaces = shared.workspaces as WorkspaceRegistry | null;
    shared.workspaces = null;
    await workspaces?.flush();
    shared.commandContext = null;
    shared.current = null;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temporary, { recursive: true, force: true });
  }
});

test("session_shutdown drains pending workspace registration and clears the registry for subsequent agent dirs", async () => {
  const rootOne = await mkdtemp(join(tmpdir(), "pi-web-shutdown-drain-1-"));
  const rootTwo = await mkdtemp(join(tmpdir(), "pi-web-shutdown-drain-2-"));
  const initialDir = join(rootOne, "initial");
  const switchedDir = join(rootOne, "switched");
  const nextDir = join(rootTwo, "next");
  await Promise.all([mkdir(initialDir), mkdir(switchedDir), mkdir(nextDir)]);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const shared = (globalThis as Record<symbol, { bridge: Bridge | null; workspaceSessions: { dispose(): Promise<void> } | null; workspaces: WorkspaceRegistry | null; commandContext: unknown; current: unknown }>)[Symbol.for(`pi-web.bridge-state:${new URL("../../src/server/bootstrap/pi-host.ts", import.meta.url).href}`)];
  shared.workspaces = null;

  const mountHost = () => {
    const handlers = new ExtensionHandlers();
    let webCommand: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
    const makeCtx = (cwd: string, sessionId: string) => ({
      cwd,
      model: undefined,
      thinkingLevel: "medium",
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionName: () => undefined,
        getBranch: () => [],
      },
      isIdle: () => true,
      isProjectTrusted: () => true,
      getContextUsage: () => undefined,
      ui: { notify() {}, setStatus() {} },
    }) as unknown as ExtensionCommandContext;

    piWeb({
      events: createEventBus(),
      registerTool() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => void) { return handlers.set(event, handler); },
      getActiveTools: () => [],
      setActiveTools() {},
      getAllTools: () => [],
      getCommands: () => [],
      registerCommand(name: string, definition: { handler: typeof webCommand }) { if (name === "web") webCommand = definition.handler; },
      getSessionName: () => undefined,
      sendUserMessage() {},
    } as unknown as ExtensionAPI, async () => true);

    assert.ok(webCommand);
    return { handlers, webCommand, makeCtx };
  };

  try {
    process.env.PI_CODING_AGENT_DIR = join(rootOne, "agent");
    const first = mountHost();
    await first.webCommand("", first.makeCtx(initialDir, "session-1"));
    assert.ok(shared.workspaces);

    // session_start triggers a fire-and-forget workspaces.add(switchedDir); shutting down immediately must drain it.
    await first.handlers.get("session_start")?.({ type: "session_start" }, first.makeCtx(switchedDir, "session-2"));
    await first.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "exit" }, first.makeCtx(switchedDir, "session-2"));

    assert.equal(shared.workspaces, null, "full session_shutdown must clear shared.workspaces");
    const canonicalSwitched = await realpath(switchedDir);
    const savedOne = JSON.parse(await readFile(join(rootOne, "agent", "pi-web", "workspaces.json"), "utf8")) as { items: Array<{ path: string }> };
    assert.ok(savedOne.items.some((item) => item.path === canonicalSwitched), "session_shutdown must drain pending workspaces.add writes before returning");

    // Removing the first agent dir immediately after shutdown must not race with lingering workspace writes.
    await rm(rootOne, { recursive: true, force: true });

    // A subsequent startup with a new PI_CODING_AGENT_DIR must bind a fresh registry instead of reusing the closed one.
    process.env.PI_CODING_AGENT_DIR = join(rootTwo, "agent");
    const second = mountHost();
    await second.handlers.get("session_start")?.({ type: "session_start" }, second.makeCtx(nextDir, "session-3"));
    await second.webCommand("", second.makeCtx(nextDir, "session-3"));
    await second.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "exit" }, second.makeCtx(nextDir, "session-3"));

    assert.equal(shared.workspaces, null);
    const savedTwo = JSON.parse(await readFile(join(rootTwo, "agent", "pi-web", "workspaces.json"), "utf8")) as { items: Array<{ path: string }> };
    assert.deepEqual(savedTwo.items.map((item) => item.path), [await realpath(nextDir)]);
  } finally {
    await shared.workspaceSessions?.dispose();
    shared.workspaceSessions = null;
    await shared.bridge?.close();
    shared.bridge = null;
    shared.workspaces = null;
    shared.commandContext = null;
    shared.current = null;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(rootOne, { recursive: true, force: true });
    await rm(rootTwo, { recursive: true, force: true });
  }
});

test("TUI assistant stopReason=error reports warning-level telemetry and marks published error as reported", async () => {
  const shared = (globalThis as Record<symbol, {
    bridge: Bridge | null;
    selected: "tui" | "sdk";
    current: unknown;
    tuiAgentError: boolean;
    operation?: { requestId?: string; operationId?: string };
  }>)[Symbol.for(`pi-web.bridge-state:${new URL("../../src/server/bootstrap/pi-host.ts", import.meta.url).href}`)];

  const handlers = new ExtensionHandlers();
  piWeb({
    events: createEventBus(),
    registerTool() {},
    on(event: string, handler: (event: unknown, ctx: unknown) => void) { return handlers.set(event, handler); },
    getActiveTools: () => [],
    setActiveTools() {},
    getAllTools: () => [],
    getCommands: () => [],
    registerCommand() {},
    getSessionName: () => undefined,
    sendUserMessage() {},
  } as unknown as ExtensionAPI, async () => true);

  const reported: Array<{ cause: unknown; context?: Record<string, unknown> }> = [];
  const published: Array<Record<string, unknown>> = [];
  const prevBridge = shared.bridge;
  const prevSelected = shared.selected;
  const prevCurrent = shared.current;
  const prevOp = shared.operation;
  const prevTuiAgentError = shared.tuiAgentError;

  const ctx = {
    cwd: process.cwd(),
    model: { provider: "google-vertex", id: "gemini-3.8-flash" },
    thinkingLevel: "medium",
    sessionManager: {
      getSessionId: () => "tui-error-session",
      getSessionName: () => undefined,
      getBranch: () => [],
    },
    isIdle: () => true,
    isProjectTrusted: () => true,
    getContextUsage: () => undefined,
    ui: { notify() {}, setStatus() {} },
  } as unknown as ExtensionCommandContext;

  try {
    shared.selected = "tui";
    shared.current = ctx;
    shared.operation = { requestId: "req-1", operationId: "op-1" };
    shared.tuiAgentError = false;
    shared.bridge = {
      url: "http://127.0.0.1:0",
      publish(event: Record<string, unknown>) { published.push(event); },
      breadcrumb() {},
      reportError(cause: unknown, context?: Record<string, unknown>) {
        reported.push({ cause, context });
        return undefined;
      },
      async close() {},
    } as unknown as Bridge;

    await handlers.get("message_end")?.({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "Provider rate limit exceeded",
        content: [],
        timestamp: Date.now(),
      },
    }, ctx);

    assert.equal(shared.tuiAgentError, true);
    assert.equal(reported.length, 1);
    assert.equal(reported[0]?.context?.level, "warning");
    assert.equal(reported[0]?.context?.code, "agent_failed");
    const errEvent = published.find((e) => e.type === "error");
    assert.ok(errEvent, "expected published TUI error event");
    assert.equal(errEvent?.errorReported, true);
    assert.equal(errEvent?.inTranscript, true);
  } finally {
    shared.bridge = prevBridge;
    shared.selected = prevSelected;
    shared.current = prevCurrent;
    shared.operation = prevOp;
    shared.tuiAgentError = prevTuiAgentError;
  }
});

test("workspaceList survives scheduled publish and GET /api/workspaces while deleting the active SDK session", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "pi-web-delete-active-sdk-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(temporary, "agent");
  const handlers = new ExtensionHandlers();
  let command: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  let pageUrl = "";
  const initial = {
    cwd: temporary,
    model: undefined,
    thinkingLevel: "medium",
    sessionManager: {
      getSessionId: () => "tui-root-session",
      getSessionName: () => undefined,
      getBranch: () => [],
    },
    isIdle: () => true,
    getContextUsage: () => undefined,
    ui: {
      notify(message: string) { pageUrl = message.slice("pi-webapp: ".length); },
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
    registerCommand(name: string, definition: { handler: typeof command }) { if (name === "web") command = definition.handler; },
    getSessionName: () => undefined,
    sendUserMessage() {},
  } as unknown as ExtensionAPI, async () => true);

  assert.ok(command);
  await handlers.get("session_start")?.({ type: "session_start" }, initial);
  await command("", initial);
  const url = new URL(pageUrl);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
  const shared = (globalThis as Record<symbol, {
    bridge: Bridge | null;
    workspaceSessions: WorkspaceSessions | null;
    workspaces: WorkspaceRegistry | null;
    selected: "tui" | "sdk";
  }>)[Symbol.for(`pi-web.bridge-state:${new URL("../../src/server/bootstrap/pi-host.ts", import.meta.url).href}`)];

  try {
    const initialListing = await (await fetch(`${url.origin}/api/workspaces`, { headers })).json();
    const workspaceId = initialListing.activeId as string;
    assert.ok(workspaceId, "expected active workspace id");

    // Switch to an active SDK session in this workspace.
    const created = await fetch(`${url.origin}/api/workspace/new-session`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "tui-root-session", id: workspaceId }),
    });
    assert.equal(created.status, 202, await created.text());
    assert.equal(shared.selected, "sdk");
    const activeSdkId = (await (await fetch(`${url.origin}/api/session`, { headers })).json()).sessionId as string;
    assert.notEqual(activeSdkId, "tui-root-session");

    const reported: Array<{ cause: unknown; context?: Record<string, unknown> }> = [];
    const originalReport = shared.bridge!.reportError?.bind(shared.bridge);
    shared.bridge!.reportError = (cause, context) => {
      reported.push({ cause, context });
      return originalReport?.(cause, context);
    };

    // Hold WorkspaceSessions.open() long enough for the 120ms workspacePublishTimer
    // armed by discard() to fire while shared.selected === "sdk" and active === null,
    // and issue a concurrent GET /api/workspaces in the same transient gap.
    const sessions = shared.workspaceSessions!;
    const originalOpen = sessions.open.bind(sessions);
    const concurrent: { status: number; body: { items?: unknown[]; error?: string } | null } = { status: 0, body: null };
    sessions.open = async (...args) => {
      assert.equal(sessions.session, null, "expected no active SDK session between discard() and open()");
      await new Promise((resolve) => setTimeout(resolve, 180));
      const res = await fetch(`${url.origin}/api/workspaces`, { headers });
      concurrent.status = res.status;
      concurrent.body = await res.json();
      return originalOpen(...args);
    };

    try {
      const deleted = await fetch(`${url.origin}/api/session/delete`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: activeSdkId, workspaceId, id: activeSdkId, path: "" }),
      });
      assert.equal(deleted.status, 202, await deleted.text());
    } finally {
      sessions.open = originalOpen;
    }

    assert.deepEqual(
      reported.filter((entry) => entry.context?.stage === "workspace_list"),
      [],
      `unexpected workspace_list diagnostic error during active SDK session deletion: ${JSON.stringify(reported.map((entry) => ({ message: entry.cause instanceof Error ? entry.cause.message : String(entry.cause), context: entry.context })))}`,
    );
    assert.equal(
      concurrent.status,
      200,
      `GET /api/workspaces failed while active SDK session was being replaced: ${JSON.stringify(concurrent.body)}`,
    );
    assert.ok(Array.isArray(concurrent.body?.items), "expected workspace items array during active SDK session deletion");

    const replacementId = (await (await fetch(`${url.origin}/api/session`, { headers })).json()).sessionId as string;
    assert.ok(replacementId && replacementId !== activeSdkId, "expected a fresh replacement SDK session");
  } finally {
    await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "exit" }, initial);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(temporary, { recursive: true, force: true });
  }
});
