import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  InteractiveMode,
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionUIContext,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import piWeb from "../../src/server/bootstrap/pi-host.ts";
import { WebPluginCatalog } from "../../src/server/plugins/registry/web-plugins.ts";

const stateKey = Symbol.for(`pi-web.bridge-state:${new URL("../../src/server/bootstrap/pi-host.ts", import.meta.url).href}`);

function stubUi(notices: Array<{ message: string; level?: string }>): ExtensionUIContext {
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify(message: string, level?: string) {
      notices.push({ message, level });
    },
    onTerminalInput: () => () => {},
    setStatus() {},
    setWorkingMessage() {},
    setWorkingVisible() {},
    setWorkingIndicator() {},
    setHiddenThinkingLabel() {},
    setWidget() {},
    setFooter() {},
    setHeader() {},
    setTitle() {},
    custom: (async () => undefined) as ExtensionUIContext["custom"],
    pasteToEditor() {},
    setEditorText() {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider() {},
    setEditorComponent() {},
    getEditorComponent: () => undefined,
    theme: {} as ExtensionUIContext["theme"],
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "unsupported" }),
    getToolsExpanded: () => false,
    setToolsExpanded() {},
  };
}

async function createRealTuiFixture(
  t: TestContext,
  options: {
    mode?: "rpc" | "tui";
    autoOpen?: boolean;
    extraExtensions?: InlineExtension[];
    onOpenPage?: (url: string) => Promise<boolean>;
    setupAgentDir?: (agentDir: string) => Promise<void>;
    onBeforeReload?: (attempt: number) => Promise<void>;
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-tui-cmd-ctx-")));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await options.setupAgentDir?.(agentDir);

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousAutoOpen = process.env.PI_WEBAPP_AUTO_OPEN;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_WEBAPP_AUTO_OPEN = options.autoOpen ? "1" : "0";

  const notices: Array<{ message: string; level?: string }> = [];
  const openedPages: string[] = [];
  const extensionErrors: Array<{ extensionPath: string; event: string; error: string }> = [];
  let reloadCount = 0;

  const piWebExtension: InlineExtension = {
    name: "pi-webapp",
    factory: (pi: ExtensionAPI) => piWeb(pi, async (url) => {
      openedPages.push(url);
      return options.onOpenPage ? options.onOpenPage(url) : true;
    }),
  };

  const runtime = await createAgentSessionRuntime(
    async ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd: runtimeCwd,
        agentDir: runtimeAgentDir,
        resourceLoaderOptions: {
          noExtensions: true,
          extensionFactories: [...(options.extraExtensions ?? []), piWebExtension],
        },
      });
      return {
        ...(await createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
        })),
        services,
        diagnostics: services.diagnostics,
      };
    },
    {
      cwd,
      agentDir,
      sessionManager: SessionManager.create(cwd),
    },
  );

  const rebindSession = async () => {
    const session = runtime.session;
    await session.bindExtensions({
      uiContext: stubUi(notices),
      mode: options.mode ?? "rpc",
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: async (opts) => runtime.newSession(opts),
        fork: async (entryId, opts) => {
          const result = await runtime.fork(entryId, opts);
          return { cancelled: result.cancelled };
        },
        navigateTree: async (targetId, opts) => {
          const result = await session.navigateTree(targetId, {
            summarize: opts?.summarize,
            customInstructions: opts?.customInstructions,
            replaceInstructions: opts?.replaceInstructions,
            label: opts?.label,
          });
          return { cancelled: result.cancelled };
        },
        switchSession: async (sessionPath, opts) => runtime.switchSession(sessionPath, opts),
        reload: async () => {
          reloadCount++;
          await options.onBeforeReload?.(reloadCount);
          await session.reload();
        },
      },
      shutdownHandler: () => {},
      onError: (err) => {
        extensionErrors.push({ extensionPath: err.extensionPath, event: err.event, error: err.error });
      },
    });
  };

  runtime.setRebindSession(async () => {
    await rebindSession();
  });
  await rebindSession();

  t.after(async () => {
    try {
      await runtime.dispose();
    } finally {
      const shared = (globalThis as Record<symbol, { workspaces: unknown } | undefined>)[stateKey];
      if (shared) shared.workspaces = null;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousAutoOpen === undefined) delete process.env.PI_WEBAPP_AUTO_OPEN;
      else process.env.PI_WEBAPP_AUTO_OPEN = previousAutoOpen;
      await rm(root, { recursive: true, force: true });
    }
  });

  const openBridge = async () => {
    if (!options.autoOpen) {
      const webCommand = runtime.session.extensionRunner
        .getRegisteredCommands()
        .find((cmd) => /^web(?::\d+)?$/.test(cmd.invocationName) && cmd.description === "Open the current Pi session in a local web interface");
      assert.ok(webCommand, "expected pi-webapp /web command to be registered");
      await runtime.session.prompt(`/${webCommand.invocationName}`);
    }
    const deadline = Date.now() + 10_000;
    let urlString: string | undefined;
    while (Date.now() < deadline) {
      const notice = notices.find((item) => item.message.startsWith("pi-webapp: http://"));
      if (notice) {
        urlString = notice.message.slice("pi-webapp: ".length);
        break;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    assert.ok(urlString, `expected pi-webapp URL notice, got: ${JSON.stringify(notices)}`);
    const url = new URL(urlString);
    const headers = {
      Authorization: `Bearer ${url.hash.slice(1)}`,
      "Content-Type": "application/json",
      Origin: url.origin,
    };
    const api = async (path: string, body?: unknown) => {
      const response = await fetch(`${url.origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      let data: unknown = null;
      try { data = JSON.parse(text); } catch { data = text; }
      return { status: response.status, data: data as Record<string, unknown> };
    };
    return { url, headers, api };
  };

  return {
    root,
    cwd,
    agentDir,
    runtime,
    notices,
    openedPages,
    extensionErrors,
    rebindSession,
    get reloadCount() { return reloadCount; },
    openBridge,
  };
}

async function createTempSkill(root: string, name: string): Promise<string> {
  const skillDir = join(root, name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Test skill ${name}\n---\n\nSkill body.\n`,
    "utf8",
  );
  return skillDir;
}

test("consecutive POST /api/config updates on initial TUI session refresh commandContext and actually reload each time", { timeout: 30_000 }, async (t) => {
  const fixture = await createRealTuiFixture(t);
  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "qa-tui-skill");

  const initialSession = await api("/api/session");
  assert.equal(initialSession.status, 200);
  const sid = String(initialSession.data.sessionId);
  assert.equal(fixture.openedPages.length, 1);
  assert.equal(fixture.reloadCount, 0);
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "qa-tui-skill"), false);

  const first = await api("/api/config", {
    sessionId: sid,
    kind: "skills",
    scope: "global",
    action: "add",
    value: skillDir,
  });
  assert.equal(first.status, 200, `First POST /api/config failed: ${JSON.stringify(first.data)}`);
  assert.equal(fixture.reloadCount, 1, "first config update must trigger Pi reload");
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "qa-tui-skill"), true);

  const commandsAfterFirst = await api("/api/commands");
  assert.equal(commandsAfterFirst.status, 200);
  const firstCommandNames = (commandsAfterFirst.data as unknown as Array<{ name: string }>).map((cmd) => cmd.name);
  assert.ok(firstCommandNames.includes("skill:qa-tui-skill"), `expected skill:qa-tui-skill in ${JSON.stringify(firstCommandNames)}`);
  assert.ok(!firstCommandNames.some((name) => name.includes("refresh")), "internal refresh must not expose a slash command");
  assert.ok(!firstCommandNames.includes("web-prepare-stop"), "internal launcher stop command must stay hidden from /api/commands");

  const treeAfterFirst = await api(`/api/session/tree?sessionId=${encodeURIComponent(sid)}`);
  assert.equal(treeAfterFirst.status, 200);
  assert.equal(treeAfterFirst.data.canNavigate, true, "tree navigation must stay available after reload");

  const second = await api("/api/config", {
    sessionId: sid,
    kind: "skills",
    scope: "global",
    action: "remove",
    value: skillDir,
  });
  assert.equal(second.status, 200, `Second POST /api/config failed: ${JSON.stringify(second.data)}`);
  assert.equal(fixture.reloadCount, 2, "second config update must also trigger Pi reload, not skip it");
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "qa-tui-skill"), false);

  const commandsAfterSecond = await api("/api/commands");
  assert.equal(commandsAfterSecond.status, 200);
  const secondCommandNames = (commandsAfterSecond.data as unknown as Array<{ name: string }>).map((cmd) => cmd.name);
  assert.ok(!secondCommandNames.includes("skill:qa-tui-skill"));

  // Concurrent POST /api/config calls serialize cleanly without reusing a stale commandContext.
  const [concurrentAdd, concurrentRemove] = await Promise.all([
    api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "add", value: skillDir }),
    api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "remove", value: skillDir }),
  ]);
  assert.equal(concurrentAdd.status, 200, `Concurrent add failed: ${JSON.stringify(concurrentAdd.data)}`);
  assert.equal(concurrentRemove.status, 200, `Concurrent remove failed: ${JSON.stringify(concurrentRemove.data)}`);
  assert.equal(fixture.reloadCount, 4);
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "qa-tui-skill"), false);

  // An expired/unknown internal refresh token must be ignored rather than triggering openWeb.
  const noticesBeforeStaleToken = fixture.notices.length;
  await fixture.runtime.session.prompt("/web refresh-ctx-00000000-0000-4000-8000-000000000000");
  assert.equal(fixture.openedPages.length, 1, "internal commandContext refreshes must never reopen the browser page");
  assert.equal(fixture.notices.length, noticesBeforeStaleToken, "stale refresh token must not notify or open web");

  // Wait past the 1s deferred workspace warmup timer to confirm it never reads a stale ctx.cwd.
  await new Promise((resolveWait) => setTimeout(resolveWait, 1_100));
  assert.deepEqual(fixture.extensionErrors, []);
});

test("TUI branch navigation, newSession, and subsequent config reloads stay active across reload and session replacement", { timeout: 30_000 }, async (t) => {
  const fixture = await createRealTuiFixture(t);
  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "post-reload-skill");

  const manager = fixture.runtime.session.sessionManager;
  const firstUserId = manager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "first reply" }],
    timestamp: Date.now(),
    provider: "test",
    model: "model",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
  } as Parameters<SessionManager["appendMessage"]>[0]);
  manager.appendMessage({ role: "user", content: "second prompt", timestamp: Date.now() });
  fixture.runtime.session.refreshContext();

  const sid1 = fixture.runtime.session.sessionId;
  const cfg1 = await api("/api/config", { sessionId: sid1, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(cfg1.status, 200, JSON.stringify(cfg1.data));

  const nav = await api("/api/session/tree/navigate", { sessionId: sid1, targetId: firstUserId });
  assert.equal(nav.status, 200, `Tree navigation after reload failed: ${JSON.stringify(nav.data)}`);
  assert.equal(nav.data.cancelled, false);

  const labeled = await api("/api/session/tree/label", { sessionId: sid1, entryId: firstUserId, label: "post-reload" });
  assert.equal(labeled.status, 200, `Tree label after reload failed: ${JSON.stringify(labeled.data)}`);
  assert.equal(labeled.data.canNavigate, true);

  const created = await api("/api/new-session", { sessionId: sid1 });
  assert.equal(created.status, 202, `POST /api/new-session after reload failed: ${JSON.stringify(created.data)}`);
  const sid2 = fixture.runtime.session.sessionId;
  assert.notEqual(sid2, sid1, "newSession should replace the TUI session rather than falling back to SDK");

  const cfg2 = await api("/api/config", { sessionId: sid2, kind: "skills", scope: "global", action: "remove", value: skillDir });
  assert.equal(cfg2.status, 200, `Config update on replaced TUI session failed: ${JSON.stringify(cfg2.data)}`);
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "post-reload-skill"), false);

  const cfg3 = await api("/api/config", { sessionId: sid2, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(cfg3.status, 200, `Consecutive config update on replaced TUI session failed: ${JSON.stringify(cfg3.data)}`);
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "post-reload-skill"), true);
  assert.equal(fixture.openedPages.length, 1);
  assert.deepEqual(fixture.extensionErrors, []);
});

test("external TUI /reload, /new, /fork, and /resume refresh commandContext without stale errors", { timeout: 30_000 }, async (t) => {
  const fixture = await createRealTuiFixture(t);
  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "external-lifecycle-skill");

  // External /reload
  await fixture.runtime.session.reload();
  const afterReloadSid = fixture.runtime.session.sessionId;
  assert.equal((await api(`/api/session/tree?sessionId=${encodeURIComponent(afterReloadSid)}`)).data.canNavigate, true);
  const cfgAfterReload = await api("/api/config", { sessionId: afterReloadSid, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(cfgAfterReload.status, 200, JSON.stringify(cfgAfterReload.data));
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "external-lifecycle-skill"), true);

  // Save a message so the session file exists on disk for fork/resume
  const firstUserId = fixture.runtime.session.sessionManager.appendMessage({ role: "user", content: "persist me", timestamp: Date.now() });
  fixture.runtime.session.sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "persisted" }],
    timestamp: Date.now(),
    provider: "test",
    model: "model",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
  } as Parameters<SessionManager["appendMessage"]>[0]);
  fixture.runtime.session.refreshContext();
  const savedFile = fixture.runtime.session.sessionFile;
  assert.ok(savedFile);

  // External /fork
  const forked = await fixture.runtime.fork(firstUserId, { position: "at" });
  assert.equal(forked.cancelled, false);
  const afterForkSid = fixture.runtime.session.sessionId;
  assert.equal((await api(`/api/session/tree?sessionId=${encodeURIComponent(afterForkSid)}`)).data.canNavigate, true);
  const cfgAfterFork = await api("/api/config", { sessionId: afterForkSid, kind: "skills", scope: "global", action: "remove", value: skillDir });
  assert.equal(cfgAfterFork.status, 200, JSON.stringify(cfgAfterFork.data));
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "external-lifecycle-skill"), false);

  // External /new
  const replaced = await fixture.runtime.newSession();
  assert.equal(replaced.cancelled, false);
  const afterNewSid = fixture.runtime.session.sessionId;
  assert.equal((await api(`/api/session/tree?sessionId=${encodeURIComponent(afterNewSid)}`)).data.canNavigate, true);
  const cfgAfterNew = await api("/api/config", { sessionId: afterNewSid, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(cfgAfterNew.status, 200, JSON.stringify(cfgAfterNew.data));
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "external-lifecycle-skill"), true);

  // External /resume
  const resumed = await fixture.runtime.switchSession(savedFile);
  assert.equal(resumed.cancelled, false);
  const afterResumeSid = fixture.runtime.session.sessionId;
  assert.equal((await api(`/api/session/tree?sessionId=${encodeURIComponent(afterResumeSid)}`)).data.canNavigate, true);
  const cfgAfterResume = await api("/api/config", { sessionId: afterResumeSid, kind: "skills", scope: "global", action: "remove", value: skillDir });
  assert.equal(cfgAfterResume.status, 200, JSON.stringify(cfgAfterResume.data));
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "external-lifecycle-skill"), false);
  assert.equal(fixture.openedPages.length, 1);
  assert.deepEqual(fixture.extensionErrors, []);
});

test("PI_WEBAPP_AUTO_OPEN=1 acquires commandContext without requiring manual /web and resolves /web alias collisions safely", { timeout: 30_000 }, async (t) => {
  let foreignWebCalls = 0;
  const foreignExtension: InlineExtension = {
    name: "foreign-web",
    factory: (pi: ExtensionAPI) => {
      pi.registerCommand("web", {
        description: "Unrelated extension command",
        handler: async () => {
          foreignWebCalls++;
        },
      });
    },
  };

  const fixture = await createRealTuiFixture(t, {
    mode: "tui",
    autoOpen: true,
    extraExtensions: [foreignExtension],
  });
  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "auto-open-skill");
  const sid = fixture.runtime.session.sessionId;

  const tree = await api(`/api/session/tree?sessionId=${encodeURIComponent(sid)}`);
  assert.equal(tree.status, 200);
  assert.equal(tree.data.canNavigate, true);

  const first = await api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(fixture.reloadCount, 1);

  const second = await api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "remove", value: skillDir });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(fixture.reloadCount, 2);
  assert.equal(foreignWebCalls, 0, "refreshing commandContext must never invoke another extension's /web command");
  assert.equal(fixture.openedPages.length, 1);
  assert.deepEqual(fixture.extensionErrors, []);
});

test("same-session events during session_start async work do not abort catalog/commandContext refresh", { timeout: 30_000 }, async (t) => {
  let renameOnReload = false;
  const siblingRenamer: InlineExtension = {
    name: "sibling-renamer",
    factory: (pi: ExtensionAPI) => {
      pi.on("session_start", (event) => {
        if (renameOnReload && event.reason === "reload") {
          setTimeout(() => {
            try { pi.setSessionName("renamed-during-admit"); } catch { /* Session already closed. */ }
          }, 5);
        }
      });
    },
  };

  const fixture = await createRealTuiFixture(t, { extraExtensions: [siblingRenamer] });
  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "admit-race-skill");
  const shared = (globalThis as Record<symbol, {
    commandContext: ExtensionCommandContext | null;
    tuiCatalog: unknown;
    hosted?: { admit: (ms: number) => Promise<boolean> };
  } | undefined>)[stateKey]!;

  const originalAdmit = shared.hosted!.admit.bind(shared.hosted);
  shared.hosted!.admit = async (ms: number) => {
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    return originalAdmit(ms);
  };

  shared.tuiCatalog = null;
  renameOnReload = true;
  await fixture.runtime.session.reload();

  assert.notEqual(shared.tuiCatalog, null, "same-session event must not abort session_start before catalog update");
  assert.notEqual(shared.commandContext, null, "same-session event must not abort session_start before refreshing commandContext");

  const sid = fixture.runtime.session.sessionId;
  const res = await api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(fixture.reloadCount, 1);
  assert.deepEqual(fixture.extensionErrors, []);
});

test("reload while PI_WEBAPP_AUTO_OPEN openWeb awaits openPage does not throw stale ctx errors", { timeout: 30_000 }, async (t) => {
  let releaseOpenPage!: () => void;
  let markOpenPageStarted!: () => void;
  const openPageStarted = new Promise<void>((resolveReady) => { markOpenPageStarted = resolveReady; });

  const fixture = await createRealTuiFixture(t, {
    mode: "tui",
    autoOpen: true,
    onOpenPage: async () => {
      markOpenPageStarted();
      await new Promise<void>((resolveOpen) => { releaseOpenPage = resolveOpen; });
      return true;
    },
  });

  await openPageStarted;
  const capturedTelemetry: Array<{ message: string; context?: unknown }> = [];
  const shared = (globalThis as Record<symbol, {
    telemetry?: { capture: (cause: unknown, context?: unknown) => string | undefined } | null;
  } | undefined>)[stateKey]!;
  if (shared.telemetry) {
    const originalCapture = shared.telemetry.capture.bind(shared.telemetry);
    shared.telemetry.capture = (cause, context) => {
      capturedTelemetry.push({ message: cause instanceof Error ? cause.message : String(cause), context });
      return originalCapture(cause, context);
    };
  }

  await fixture.runtime.session.reload();
  releaseOpenPage();

  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "open-web-race-skill");
  const sid = fixture.runtime.session.sessionId;
  const res = await api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(fixture.reloadCount, 1);
  assert.deepEqual(capturedTelemetry, [], "openWeb must not throw stale-context errors into telemetry after mid-flight reload");
  assert.deepEqual(fixture.extensionErrors, []);
});

test("stale cached commandContext and overlapping session_start refreshes recover without stale errors", { timeout: 30_000 }, async (t) => {
  const fixture = await createRealTuiFixture(t);
  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "recovery-skill");
  const shared = (globalThis as Record<symbol, {
    commandContext: ExtensionCommandContext | null;
    pi: ExtensionAPI | null;
  } | undefined>)[stateKey]!;

  // 1. Even if an invalidated commandContext survives in shared state, ensureCommandContext detects and replaces it.
  const staleCmdCtx = shared.commandContext!;
  assert.ok(staleCmdCtx);
  await fixture.runtime.session.reload();
  shared.commandContext = staleCmdCtx;

  const sid = fixture.runtime.session.sessionId;
  const tree = await api(`/api/session/tree?sessionId=${encodeURIComponent(sid)}`);
  assert.equal(tree.status, 200);
  assert.equal(tree.data.canNavigate, true);

  const cfg = await api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(cfg.status, 200, `stale cached commandContext should be replaced automatically: ${JSON.stringify(cfg.data)}`);
  assert.equal(fixture.reloadCount, 1);

  // 2. Overlapping session_start (like rpc-mode double rebind) must not coalesce onto an older-generation refresh and return null.
  const originalSendUserMessage = shared.pi!.sendUserMessage;
  let delayFirstDispatch = true;
  let delayedDispatchFinished!: () => void;
  const delayedDispatchDone = new Promise<void>((resolveDone) => { delayedDispatchFinished = resolveDone; });
  shared.pi!.sendUserMessage = (content, options) => {
    if (delayFirstDispatch) {
      delayFirstDispatch = false;
      setTimeout(() => {
        originalSendUserMessage(content, options);
        delayedDispatchFinished();
      }, 20);
      return;
    }
    originalSendUserMessage(content, options);
  };

  shared.commandContext = null;
  const firstRebind = fixture.rebindSession();
  await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  const secondRebind = fixture.rebindSession();
  await Promise.all([firstRebind, secondRebind]);
  assert.notEqual(shared.commandContext, null, "overlapping session_start must acquire a valid commandContext for the latest generation");
  await delayedDispatchDone;
  await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  assert.notEqual(shared.commandContext, null, "late stale refresh dispatch must not clear the active commandContext");
  assert.deepEqual(fixture.extensionErrors, []);
});

test("real InteractiveMode TUI handles consecutive POST /api/config, terminal /reload, newSession, and post-reload POST /api/message", { timeout: 30_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-tui-interactive-")));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const skillDir = await createTempSkill(root, "interactive-tui-skill");

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousAutoOpen = process.env.PI_WEBAPP_AUTO_OPEN;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_WEBAPP_AUTO_OPEN = "0";

  let pingCount = 0;
  const openedUrls: string[] = [];
  const pingExtension: InlineExtension = {
    name: "ping-cmd",
    factory: (pi: ExtensionAPI) => {
      pi.registerCommand("ping", {
        description: "Test ping command",
        handler: async () => {
          pingCount++;
        },
      });
    },
  };
  const piWebExtension: InlineExtension = {
    name: "pi-webapp",
    factory: (pi: ExtensionAPI) => piWeb(pi, async (url) => {
      openedUrls.push(url);
      return true;
    }),
  };

  const runtime = await createAgentSessionRuntime(
    async ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd: runtimeCwd,
        agentDir: runtimeAgentDir,
        resourceLoaderOptions: {
          noExtensions: true,
          extensionFactories: [pingExtension, piWebExtension],
        },
      });
      return {
        ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
        services,
        diagnostics: services.diagnostics,
      };
    },
    { cwd, agentDir, sessionManager: SessionManager.create(cwd) },
  );

  const terminal: Terminal = {
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    get columns() { return 120; },
    get rows() { return 40; },
    get kittyProtocolActive() { return false; },
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };

  const interactive = new InteractiveMode(runtime, { terminal });
  const internals = interactive as unknown as {
    ui: { getFocusedComponent(): unknown };
    editor: unknown;
    footerDataProvider: { getExtensionStatuses(): ReadonlyMap<string, string> };
    handleReloadCommand(): Promise<void>;
  };
  await interactive.init();

  t.after(async () => {
    try { interactive.stop(); } catch { /* Already stopped. */ }
    await runtime.dispose();
    const shared = (globalThis as Record<symbol, { workspaces: unknown } | undefined>)[stateKey];
    if (shared) shared.workspaces = null;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousAutoOpen === undefined) delete process.env.PI_WEBAPP_AUTO_OPEN;
    else process.env.PI_WEBAPP_AUTO_OPEN = previousAutoOpen;
    await rm(root, { recursive: true, force: true });
  });

  await runtime.session.prompt("/web");
  assert.equal(openedUrls.length, 1);
  const url = new URL(openedUrls[0]!);
  const headers = {
    Authorization: `Bearer ${url.hash.slice(1)}`,
    "Content-Type": "application/json",
    Origin: url.origin,
  };
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(`${url.origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
  };

  const sid1 = runtime.session.sessionId;
  const r1 = await api("/api/config", { sessionId: sid1, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(runtime.session.resourceLoader.getSkills().skills.some((s) => s.name === "interactive-tui-skill"), true);

  const r2 = await api("/api/config", { sessionId: sid1, kind: "skills", scope: "global", action: "remove", value: skillDir });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.equal(runtime.session.resourceLoader.getSkills().skills.some((s) => s.name === "interactive-tui-skill"), false);

  // InteractiveMode.resetExtensionUI() clears footer statuses during reload; session_start restores pi-webapp's status.
  assert.equal(internals.footerDataProvider.getExtensionStatuses().get("pi-webapp"), "Web 已启动 · /web 重新打开");

  // Terminal /reload followed by web config update + newSession + config reload + /api/message
  await internals.handleReloadCommand();
  const r3 = await api("/api/config", { sessionId: sid1, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(r3.status, 200, JSON.stringify(r3.data));

  const created = await api("/api/new-session", { sessionId: sid1 });
  assert.equal(created.status, 202, JSON.stringify(created.data));
  const sid2 = runtime.session.sessionId;
  assert.notEqual(sid2, sid1);

  const r4 = await api("/api/config", { sessionId: sid2, kind: "skills", scope: "global", action: "remove", value: skillDir });
  assert.equal(r4.status, 200, JSON.stringify(r4.data));

  // Verify sendTui cleanly switches from cleared replacementContext back to fresh shared.pi
  const sent = await api("/api/message", { sessionId: sid2, text: "/ping" });
  assert.equal(sent.status, 202, JSON.stringify(sent.data));
  await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  assert.equal(pingCount, 1);

  // Editor must retain focus (not left stuck on InteractiveMode's reloadBox)
  assert.equal(internals.ui.getFocusedComponent(), internals.editor);
  assert.equal(openedUrls.length, 1);
});

test("/api/commands hides aliased internal web commands, keeps foreign commands and prompt templates, tolerates stale pi, and resolves relative baseDir paths", { timeout: 30_000 }, async (t) => {
  const foreignExtension: InlineExtension = {
    name: "foreign-web-suite",
    factory: (pi: ExtensionAPI) => {
      pi.registerCommand("web", { description: "Foreign web command", handler: async () => {} });
      pi.registerCommand("web-prepare-stop", { description: "Foreign stop command", handler: async () => {} });
      pi.registerCommand("web-dev-reload", { description: "Foreign dev reload", handler: async () => {} });
    },
  };

  const fixture = await createRealTuiFixture(t, {
    extraExtensions: [foreignExtension],
    setupAgentDir: async (agentDir) => {
      await mkdir(join(agentDir, "prompts"), { recursive: true });
      await writeFile(join(agentDir, "prompts", "web.md"), "---\ndescription: User web prompt\n---\nPrompt body\n", "utf8");
    },
  });
  const { api } = await fixture.openBridge();

  const commandsRes = await api("/api/commands");
  assert.equal(commandsRes.status, 200);
  const commands = commandsRes.data as unknown as Array<{ name: string; description?: string }>;
  const names = commands.map((cmd) => cmd.name);

  // Foreign aliased commands and the user's prompt template named "web" must remain visible.
  assert.ok(names.includes("web:1"), `expected foreign web:1 in ${JSON.stringify(names)}`);
  assert.ok(names.includes("web-prepare-stop:1"), `expected foreign web-prepare-stop:1 in ${JSON.stringify(names)}`);
  assert.ok(names.includes("web-dev-reload:1"), `expected foreign web-dev-reload:1 in ${JSON.stringify(names)}`);
  assert.ok(commands.some((cmd) => cmd.name === "web" && cmd.description === "User web prompt"), "user prompt template named web must not be hidden");

  // pi-webapp's own aliased internal commands must remain hidden.
  assert.ok(!names.includes("web:2"), `aliased internal web:2 leaked into /api/commands: ${JSON.stringify(names)}`);
  assert.ok(!names.includes("web-prepare-stop:2"), `aliased internal web-prepare-stop:2 leaked into /api/commands: ${JSON.stringify(names)}`);
  assert.ok(!names.includes("web-dev-reload:2"), `aliased internal web-dev-reload:2 leaked into /api/commands: ${JSON.stringify(names)}`);

  // If shared.pi is stale, GET /api/commands degrades to [] instead of throwing HTTP 503.
  const shared = (globalThis as Record<symbol, {
    pi: ExtensionAPI | null;
    commandContext: ExtensionCommandContext | null;
  } | undefined>)[stateKey]!;
  const oldPi = shared.pi!;
  await fixture.runtime.session.reload();
  const freshPi = shared.pi!;
  shared.pi = oldPi;
  try {
    const staleCommands = await api("/api/commands");
    assert.equal(staleCommands.status, 200);
    assert.deepEqual(staleCommands.data, []);
  } finally {
    shared.pi = freshPi;
  }

  // Two copies sharing WEB_COMMAND_DESCRIPTION still disambiguate via sourceInfo.baseDir + relative/tilde path.
  const origGetCommands = freshPi.getCommands;
  freshPi.getCommands = () => [
    {
      name: "web:1",
      description: "Open the current Pi session in a local web interface",
      source: "extension",
      sourceInfo: { path: "/other-install/dist/extension.js", baseDir: "/other-install/dist", source: "local", scope: "user", origin: "top-level" },
    },
    {
      name: "web:2",
      description: "Open the current Pi session in a local web interface",
      source: "extension",
      sourceInfo: { path: "~/repo/src/adapters/pi/extension.ts", baseDir: join(process.cwd(), "src/adapters/pi"), source: "local", scope: "user", origin: "top-level" },
    },
  ];
  shared.commandContext = null;
  try {
    const sid = fixture.runtime.session.sessionId;
    const tree = await api(`/api/session/tree?sessionId=${encodeURIComponent(sid)}`);
    assert.equal(tree.status, 200);
    assert.equal(tree.data.canNavigate, true, "relative/tilde sourceInfo.path with baseDir must resolve own /web alias");
  } finally {
    freshPi.getCommands = origGetCommands;
  }
  assert.deepEqual(fixture.extensionErrors, []);
});

test("reload while PI_WEBAPP_AUTO_OPEN openWeb awaits catalog discovery before workspaces/bridge exist still sets activeWorkspaceId", { timeout: 30_000 }, async (t) => {
  const originalDiscover = WebPluginCatalog.discover;
  let discoverCalls = 0;
  let markFirstDiscoverStarted!: () => void;
  let releaseFirstDiscover!: () => void;
  const firstDiscoverStarted = new Promise<void>((resolveReady) => { markFirstDiscoverStarted = resolveReady; });

  WebPluginCatalog.discover = async (...args) => {
    discoverCalls++;
    if (discoverCalls === 1) {
      markFirstDiscoverStarted();
      await new Promise<void>((resolveWait) => { releaseFirstDiscover = resolveWait; });
    }
    return originalDiscover.apply(WebPluginCatalog, args);
  };
  t.after(() => {
    WebPluginCatalog.discover = originalDiscover;
  });

  const fixture = await createRealTuiFixture(t, {
    mode: "tui",
    autoOpen: true,
  });

  await firstDiscoverStarted;
  await fixture.runtime.session.reload();
  releaseFirstDiscover();

  const { api } = await fixture.openBridge();
  const workspaces = await api("/api/workspaces");
  assert.equal(workspaces.status, 200);
  const items = workspaces.data.items as Array<{ id: string; path: string }>;
  assert.ok(typeof workspaces.data.activeId === "string" && workspaces.data.activeId.length > 0, `expected non-null activeId, got ${JSON.stringify(workspaces.data)}`);
  assert.ok(items.some((item) => item.id === workspaces.data.activeId && item.path === fixture.cwd));

  const sid = fixture.runtime.session.sessionId;
  const skillDir = await createTempSkill(fixture.root, "early-reload-skill");
  const cfg = await api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "add", value: skillDir });
  assert.equal(cfg.status, 200, JSON.stringify(cfg.data));
  assert.equal(fixture.reloadCount, 1);
  assert.deepEqual(fixture.extensionErrors, []);
});

test("/web-dev-reload queued behind POST /api/config refreshes stale commandContext before reloading", { timeout: 30_000 }, async (t) => {
  const previousDevRoots = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  let markFirstReloadStarted!: () => void;
  let releaseFirstReload!: () => void;
  const firstReloadStarted = new Promise<void>((resolveReady) => { markFirstReloadStarted = resolveReady; });

  const fixture = await createRealTuiFixture(t, {
    onBeforeReload: async (attempt) => {
      if (attempt === 1) {
        markFirstReloadStarted();
        await new Promise<void>((resolveWait) => { releaseFirstReload = resolveWait; });
      }
    },
  });
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = fixture.root;
  t.after(() => {
    if (previousDevRoots === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
    else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = previousDevRoots;
  });

  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "dev-reload-race-skill");
  const sid = fixture.runtime.session.sessionId;

  const configPromise = api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "add", value: skillDir });
  await firstReloadStarted;

  // /web-dev-reload captures Gen 1 ctx and queues behind changeConfig inside shared.lifecycle.
  const devReloadPromise = fixture.runtime.session.prompt("/web-dev-reload");
  await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  releaseFirstReload();

  const [configRes] = await Promise.all([configPromise, devReloadPromise]);
  assert.equal(configRes.status, 200, JSON.stringify(configRes.data));
  assert.equal(fixture.reloadCount, 2, "both changeConfig reload and queued /web-dev-reload must complete");
  assert.deepEqual(fixture.extensionErrors, [], `unexpected stale context error: ${JSON.stringify(fixture.extensionErrors)}`);
});

test("POST /api/config refreshes commandContext cleanly while AgentSession is inside agent_settled", { timeout: 30_000 }, async (t) => {
  let markSettledStarted!: () => void;
  let releaseSettled!: () => void;
  const settledStarted = new Promise<void>((resolveReady) => { markSettledStarted = resolveReady; });

  const slowSettledExtension: InlineExtension = {
    name: "slow-settled-ext",
    factory: (pi: ExtensionAPI) => {
      pi.on("agent_settled", async () => {
        markSettledStarted();
        await new Promise<void>((resolveWait) => { releaseSettled = resolveWait; });
      });
    },
  };

  const fixture = await createRealTuiFixture(t, { extraExtensions: [slowSettledExtension] });
  const { api } = await fixture.openBridge();
  const skillDir = await createTempSkill(fixture.root, "settled-race-skill");
  const sid = fixture.runtime.session.sessionId;
  const shared = (globalThis as Record<symbol, { commandContext: ExtensionCommandContext | null } | undefined>)[stateKey]!;
  shared.commandContext = null;

  const sessionInternals = fixture.runtime.session as unknown as { _emitAgentSettled(): Promise<void> };
  const settledPromise = sessionInternals._emitAgentSettled();
  await settledStarted;

  const cfgPromise = api("/api/config", { sessionId: sid, kind: "skills", scope: "global", action: "add", value: skillDir });
  await new Promise((resolveWait) => setTimeout(resolveWait, 60));
  releaseSettled();

  const [cfgRes] = await Promise.all([cfgPromise, settledPromise]);
  assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.data));
  assert.equal(fixture.reloadCount, 1);
  assert.equal(fixture.runtime.session.resourceLoader.getSkills().skills.some((skill) => skill.name === "settled-race-skill"), true);
  assert.deepEqual(fixture.extensionErrors, []);
});

test("workspaceList survives a concurrent TUI reload without throwing stale ExtensionContext error", { timeout: 30_000 }, async (t) => {
  const fixture = await createRealTuiFixture(t);
  const { api } = await fixture.openBridge();
  const shared = (globalThis as Record<symbol, { bridge?: { reportError?: (cause: unknown, fields?: Record<string, unknown>) => unknown } } | undefined>)[stateKey]!;
  const reported: Array<{ cause: unknown; fields?: Record<string, unknown> }> = [];
  if (shared.bridge) {
    const originalReport = shared.bridge.reportError?.bind(shared.bridge);
    shared.bridge.reportError = (cause: unknown, fields?: Record<string, unknown>) => {
      reported.push({ cause, fields });
      return originalReport?.(cause, fields);
    };
  }

  // Trigger a real reload the moment workspaceList() reads the pre-await TUI branch,
  // invalidating the captured ExtensionContext while workspaceList() is suspended on filesystem awaits.
  const originalGetBranch = fixture.runtime.session.sessionManager.getBranch.bind(fixture.runtime.session.sessionManager);
  let triggered = false;
  let reloadPromise: Promise<void> | null = null;
  fixture.runtime.session.sessionManager.getBranch = () => {
    const branch = originalGetBranch();
    if (!triggered) {
      triggered = true;
      reloadPromise = fixture.runtime.session.reload();
    }
    return branch;
  };
  t.after(() => {
    fixture.runtime.session.sessionManager.getBranch = originalGetBranch;
  });

  const workspacesRes = await api("/api/workspaces");
  if (reloadPromise) await reloadPromise;

  assert.equal(workspacesRes.status, 200, `GET /api/workspaces failed during concurrent reload: ${JSON.stringify(workspacesRes.data)}`);
  assert.ok(Array.isArray(workspacesRes.data.items), "expected workspace items array");
  assert.deepEqual(
    reported.filter((entry) => entry.fields?.stage === "workspace_list"),
    [],
    `unexpected workspace_list diagnostic error: ${JSON.stringify(reported)}`,
  );
  assert.deepEqual(fixture.extensionErrors, []);
});
