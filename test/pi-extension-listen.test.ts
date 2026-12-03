import { createEventBus, SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import piWeb from "../src/host/server/bootstrap/pi-host.ts";
import { ExtensionHandlers } from "./helpers/extension-handlers.ts";

async function fixture(t: TestContext, autoOpen: boolean) {
  const root = await mkdtemp(join(tmpdir(), "pi-extension-listen-"));
  const env = {
    PI_CODING_AGENT_DIR: join(root, "agent"), PI_WEBAPP_AUTO_OPEN: autoOpen ? "1" : "0",
    PI_WEBAPP_LISTEN_HOST: "0.0.0.0", PI_WEBAPP_LISTEN_PORT: "", PI_WEBAPP_RESTART_PORT: "",
    PI_WEBAPP_RESTART_TOKEN: "", PI_WEBAPP_LAUNCHER_NONCE: "",
  };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const handlers = new ExtensionHandlers();
  const notifications = new EventEmitter();
  const sessionManager = SessionManager.inMemory(root);
  const context = {
    cwd: root, mode: "tui", sessionManager,
    isIdle: () => true, isProjectTrusted: () => false, getContextUsage: () => undefined,
    ui: { notify(message: string, level: string) { notifications.emit("notice", { message, level }); }, setStatus() {} },
  } as unknown as ExtensionCommandContext;
  const blocker = createServer();
  // The real host keeps its workspace registry for the lifetime of the Pi process.
  const stateKey = Symbol.for(`pi-web.bridge-state:${new URL("../src/host/server/bootstrap/pi-host.ts", import.meta.url).href}`);
  const shared = (globalThis as Record<symbol, { workspaces: unknown }>)[stateKey];
  t.after(async () => {
    try {
      if (blocker.listening) await new Promise<void>(resolve => blocker.close(() => resolve()));
      await handlers.get("session_shutdown")({ reason: "quit" }, context);
    } finally {
      shared.workspaces = null;
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
  let open: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  const api: Pick<ExtensionAPI, "events" | "on" | "registerTool" | "registerCommand"> = {
    events: createEventBus(),
    on: (event, handler) => handlers.set(event, handler),
    registerTool() {},
    registerCommand(name, command) { if (name === "web") open = command.handler; },
  };
  piWeb(api as ExtensionAPI, async () => true);
  const openCommand = open;
  assert.ok(openCommand);
  blocker.listen(0, "0.0.0.0");
  await once(blocker, "listening");
  const address = blocker.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;
  process.env.PI_WEBAPP_LISTEN_PORT = String(port);
  return {
    start: () => handlers.get("session_start")({ type: "session_start" }, context),
    open: () => openCommand("", context),
    notice: async () => (await once(notifications, "notice"))[0] as { message: string; level: string },
    sessionId: sessionManager.getSessionId(), port,
    releasePort: () => new Promise<void>(resolve => blocker.close(() => resolve())),
  };
}

async function assertServesSession(message: string, port: number | undefined, sessionId: string) {
  assert.match(message, /^pi-webapp: http:\/\/127\.0\.0\.1:/);
  const url = new URL(message.slice("pi-webapp: ".length));
  if (port === undefined) assert.ok(Number(url.port) > 0); else assert.equal(url.port, String(port));
  const response = await fetch(`${url.origin}/api/session`, { headers: { Authorization: `Bearer ${url.hash.slice(1)}` } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).sessionId, sessionId);
}

test("/web rejects malformed listen settings and an occupied fixed port without fallback", { timeout: 15_000 }, async t => {
  const web = await fixture(t, false);
  await web.start();
  process.env.PI_WEBAPP_LISTEN_HOST = "localhost";
  await assert.rejects(web.open(), /PI_WEBAPP_LISTEN_HOST/);
  process.env.PI_WEBAPP_LISTEN_HOST = "0.0.0.0";
  for (const value of ["0", "65536", "1.5", "1e3", "0xbb8", " 3000", "3000\n"]) {
    process.env.PI_WEBAPP_LISTEN_PORT = value;
    await assert.rejects(web.open(), /PI_WEBAPP_LISTEN_PORT/);
  }
  process.env.PI_WEBAPP_LISTEN_PORT = String(web.port);
  await assert.rejects(web.open(), new RegExp(`${web.port}.*EADDRINUSE`));
  await web.releasePort();
  const notice = web.notice();
  await web.open();
  await assertServesSession((await notice).message, web.port, web.sessionId);
});

test("Pi automatic startup serves the same session on the configured port", { timeout: 15_000 }, async t => {
  const web = await fixture(t, true);
  await web.releasePort();
  const notice = web.notice();
  await web.start();
  await assertServesSession((await notice).message, web.port, web.sessionId);
});

test("Pi automatic startup reports an occupied port and leaves /web available for retry", { timeout: 15_000 }, async t => {
  const web = await fixture(t, true);
  const failure = web.notice();
  await web.start();
  const { message, level } = await failure;
  assert.equal(level, "error");
  assert.match(message, new RegExp(`${web.port}.*EADDRINUSE`));
  await web.releasePort();
  process.env.PI_WEBAPP_LISTEN_HOST = "";
  process.env.PI_WEBAPP_LISTEN_PORT = "";
  const ready = web.notice();
  await web.open();
  await assertServesSession((await ready).message, undefined, web.sessionId);
});
