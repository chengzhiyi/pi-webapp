import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { allowMainWindowRedirect, backendIdentity, DesktopBackend, externalAddress, formatStopCommand, localAddress, parseSystemProxyRule, resolveSystemProxyEnv, runtimeEnvironment, sameDocument } from "../src/app/backend.mjs";
import { setDesktopLocale } from "../src/app/locale.mjs";

const token = "a".repeat(32);
const address = `http://127.0.0.1:12345/#${token}`;
const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
const state = { pid: 123, nonce: "control-nonce", url: address, version: pkg.version, bridgeVersion: 1, runtimeKind: "npm" };

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "pi-desktop 中文 "));
  const backend = new DesktopBackend({ agentDir: directory, version: pkg.version, node: process.execPath,
    launcher: fileURLToPath(new URL("../../bin/pi-webapp.mjs", import.meta.url)), piCli: join(directory, "fake-pi.mjs"),
    npmCli: "unused-npm-cli", cwd: directory, env: { PATH: "", PI_CODING_AGENT_DIR: directory, PI_WEB_SENTRY_ENABLED: "false" },
    timeoutMs: 10000, fetchRequest: async () => ({ ok: true, json: async () => ({ current: pkg.version }) }),
    isAlive: () => true, ...overrides });
  t.after(async () => { await backend.stop(); await rm(directory, { recursive: true, force: true }); });
  await mkdir(join(directory, "pi-web"));
  return backend;
}

async function save(backend, value) { await writeFile(backend.statePath, JSON.stringify(value)); }

test("desktop only accepts authenticated loopback backend URLs", () => {
  assert.equal(localAddress(address).href, address);
  for (const value of ["https://127.0.0.1:12345/", `http://localhost:12345/#${token}`, `http://evil.test:12345/#${token}`,
    `http://user@127.0.0.1:12345/#${token}`, `http://127.0.0.1:12345/path#${token}`,
    `http://127.0.0.1:12345/?token=x#${token}`, "file:///tmp/app", "http://127.0.0.1:12345/#short"]) {
    assert.throws(() => localAddress(value));
  }
});

test("navigation stays in the UI document and external links are protocol-allowlisted", () => {
  assert.equal(sameDocument(address, address), true);
  assert.equal(sameDocument("http://127.0.0.1:12345/#another", address), true);
  for (const value of ["http://127.0.0.1:12345/api/update", "http://evil.test/", "file:///tmp/x", "garbage"]) {
    assert.equal(sameDocument(value, address), false);
  }
  assert.equal(externalAddress("https://example.com/login?code=example"), "https://example.com/login?code=example");
  for (const value of ["file:///tmp/app", "javascript:alert(1)", "shell:open", "vscode://x", "https://user:secret@example.com/", "garbage"]) {
    assert.equal(externalAddress(value), null);
  }
  assert.equal(allowMainWindowRedirect(address, address, true), true);
  assert.equal(allowMainWindowRedirect("http://127.0.0.1:24568/projects/demo", address, true), false);
  assert.equal(allowMainWindowRedirect("http://127.0.0.1:24568/projects/demo", address, undefined), false);
  assert.equal(allowMainWindowRedirect("http://127.0.0.1:24568/projects/demo?piAppearanceParent=http%3A%2F%2F127.0.0.1%3A12345", address, false), true);
  for (const value of ["https://127.0.0.1:24568/projects/demo", "http://127.0.0.1/no-port", "http://localhost:24568/projects/demo",
    "http://user@127.0.0.1:24568/projects/demo", "https://evil.test/", "file:///tmp/x", "garbage"]) {
    assert.equal(allowMainWindowRedirect(value, address, false), false);
  }
});

test("runtime environment uses bundled Node/npm and removes inherited control flags", () => {
  const env = runtimeEnvironment({ PATH: "user-path", NODE_OPTIONS: "--inspect", NODE_PATH: "other", ELECTRON_RUN_AS_NODE: "1",
    PI_WEBAPP_RESTART_TOKEN: "secret", PI_WEBAPP_RESTART_PORT: "123", PI_WEBAPP_PLUGIN_DEV_ROOTS: "other", PI_CODING_AGENT_DIR: "agent" },
  { node: "/runtime/bin/node", npmCli: "/runtime/npm-cli.js", piCli: "/runtime/pi-cli.js" });
  assert.equal(env.PATH, `/runtime/bin${delimiter}user-path`);
  assert.equal(env.PI_WEBAPP_RUNTIME, "desktop");
  assert.equal(env.PI_WEBAPP_DESKTOP_PACKAGE_UPDATES, "1");
  assert.equal(env.PI_WEBAPP_AUTO_OPEN, "0");
  assert.equal(env.npm_execpath, "/runtime/npm-cli.js");
  assert.equal(env.PI_WEBAPP_PI_CLI, "/runtime/pi-cli.js");
  assert.equal(env.PI_CODING_AGENT_DIR, "agent");
  for (const key of ["NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE", "PI_WEBAPP_RESTART_TOKEN", "PI_WEBAPP_RESTART_PORT", "PI_WEBAPP_PLUGIN_DEV_ROOTS"]) assert.equal(env[key], undefined);
});

test("a compatible healthy service is reused, never owned or stopped", async t => {
  let spawned = false;
  const backend = await fixture(t, { spawnProcess: () => { spawned = true; throw new Error("must not spawn"); } });
  await save(backend, state);
  assert.deepEqual(await backend.connect(), state);
  assert.equal(backend.owned, false);
  assert.equal(spawned, false);
  await backend.stop();
  await assert.rejects(readFile(backend.stopPath), { code: "ENOENT" });
});

test("health check sends token only in the authorization header", async t => {
  const backend = await fixture(t, { fetchRequest: async (url, options) => {
    assert.equal(url, "http://127.0.0.1:12345/api/update/version");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, "error");
    return { ok: true, json: async () => ({ current: pkg.version }) };
  } });
  await save(backend, state);
  await backend.connect();
});

test("old/unknown versions and unhealthy services are not replaced", async t => {
  const backend = await fixture(t);
  for (const [badState, pattern] of [[{ ...state, version: "0.0.1" }, /尚未验证此版本组合/], [{ ...state, bridgeVersion: 99 }, /启动器协议/]]) {
    await save(backend, badState);
    await assert.rejects(backend.connect(), pattern);
    assert.deepEqual(JSON.parse(await readFile(backend.statePath, "utf8")), JSON.parse(JSON.stringify(badState)));
  }
  backend.fetchRequest = async () => ({ ok: false });
  await save(backend, state);
  await assert.rejects(backend.connect(), /健康检查/);
  assert.equal(backend.owned, false);
});

test("stale dead service state can be cleaned without signaling a process", async t => {
  const backend = await fixture(t, { isAlive: () => false });
  await save(backend, state);
  assert.equal(await backend.existing(), null);
  await assert.rejects(readFile(backend.statePath), { code: "ENOENT" });
});

test("stop only targets the exact owned nonce, never a replacement service", async t => {
  const backend = await fixture(t);
  backend.state = state;
  backend.owned = true;
  await save(backend, { ...state, nonce: "replacement" });
  await backend.stop();
  await assert.rejects(readFile(backend.stopPath), { code: "ENOENT" });
  await save(backend, state);
  const stopped = backend.stop();
  for (let attempt = 0; attempt < 100; attempt++) {
    try { assert.equal(await readFile(backend.stopPath, "utf8"), state.nonce); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 5)); }
  }
  await unlink(backend.statePath);
  await stopped;
  assert.equal(backend.owned, false);
});

async function waitForStopMarker(backend) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if (await readFile(backend.stopPath, "utf8") === state.nonce) return; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail("desktop did not publish its stop request");
}

test("a refused plugin save is reported promptly without abandoning or killing the owned backend", async t => {
  const backend = await fixture(t);
  backend.state = state;
  backend.owned = true;
  await save(backend, state);
  // Advance only the deadline clock so the old implementation fails promptly,
  // rather than leaving this regression test waiting for its real 15s timeout.
  const now = Date.now(); let elapsed = 0;
  t.mock.method(Date, "now", () => now + elapsed);
  const stopped = backend.stop().then(() => null, error => error);
  try {
    await waitForStopMarker(backend);
    await unlink(backend.stopPath); // Launcher refused flush; same owner stays live.
    elapsed = 16000;
    const error = await stopped;
    assert.ok(error instanceof Error, "a refused drain must not report success");
    assert.match(error.message, /插件.*(?:保存|释放)|停止.*取消/);
    assert.doesNotMatch(error.message, /超时/);
    assert.equal(backend.owned, true);
    assert.deepEqual(await backend.readState(), state);
  } finally { backend.owned = false; }
});

test("normal shutdown between state sampling and marker inspection is not mistaken for a refused save", async t => {
  const backend = await fixture(t);
  backend.state = state;
  backend.owned = true;
  await save(backend, state);
  const readState = backend.readState.bind(backend);
  let finishShutdown = false;
  backend.readState = async () => {
    const current = await readState();
    if (finishShutdown && current) {
      finishShutdown = false;
      await unlink(backend.statePath);
      await unlink(backend.stopPath);
    }
    return current;
  };
  const stopped = backend.stop();
  try {
    await waitForStopMarker(backend);
    finishShutdown = true;
    await stopped;
    assert.equal(backend.owned, false);
    assert.equal(await backend.readState(), null);
  } finally { backend.owned = false; }
});

test("a still-pending drain can finish after the old 15s desktop deadline", async t => {
  const backend = await fixture(t);
  backend.state = state;
  backend.owned = true;
  await save(backend, state);
  const now = Date.now(); let elapsed = 0; let result;
  t.mock.method(Date, "now", () => now + elapsed);
  const stopped = backend.stop().then(() => { result = "stopped"; }, error => { result = error; });
  try {
    await waitForStopMarker(backend);
    elapsed = 16000;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(result, undefined, "a pending flush must retain the full launcher shutdown budget");
    await unlink(backend.statePath);
    await stopped;
    assert.equal(result, "stopped");
    assert.equal(backend.owned, false);
  } finally { backend.owned = false; }
});

test("spawn errors are bounded and the log descriptor is closed", async t => {
  const child = new EventEmitter();
  child.kill = () => {};
  child.unref = () => {};
  const backend = await fixture(t, { spawnProcess: () => { queueMicrotask(() => child.emit("error", new Error("ENOENT"))); return child; } });
  await assert.rejects(backend.connect(), /运行环境/);
});

test("standalone Node starts Pi CLI without PATH and a second client shares the service", { timeout: 20000 }, async t => {
  const backend = await fixture(t, { isAlive: pid => { try { process.kill(pid, 0); return true; } catch { return false; } }, fetchRequest: fetch });
  await writeFile(backend.piCli, `import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
const token = '${token}';
const server = createServer((req,res) => { if(req.headers.authorization !== 'Bearer '+token) { res.writeHead(401); res.end(); return; } res.setHeader('Content-Type','application/json');res.end(JSON.stringify({current:${JSON.stringify(pkg.version)}})); });
createInterface({input:process.stdin}).on('line', line => {
 const request=JSON.parse(line);
 if(request.type==='get_commands') console.log(JSON.stringify({type:'response',id:request.id,success:true,data:{commands:[{name:'web',source:'extension',sourceInfo:{path:process.argv[process.argv.indexOf('-e')+1]}}]}}));
 else server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({type:'extension_ui_request',method:'notify',message:'pi-webapp: http://127.0.0.1:'+server.address().port+'/#'+token})));
});
process.stdin.on('end',()=>server.close(()=>process.exit(0)));
`);
  t.after(() => backend.stop());
  const first = await backend.connect();
  assert.equal(backend.owned, true);
  assert.equal(first.runtimeKind, "desktop");
  assert.equal(first.version, pkg.version);
  const second = new DesktopBackend({ ...backend, spawnProcess: () => { throw new Error("unexpected duplicate service"); } });
  const reused = await second.connect();
  assert.equal(reused.pid, first.pid);
  assert.equal(second.owned, false);
  await second.stop();
  assert.equal((await backend.readState()).nonce, first.nonce);
  await backend.stop();
  assert.equal(await backend.readState(), null);
  // A simultaneous second launch must lose the same lock, then attach to the winner.
  const racer = new DesktopBackend({ ...backend });
  try {
    const [left, right] = await Promise.all([backend.connect(), racer.connect()]);
    assert.equal(left.pid, right.pid);
    assert.equal(Number(backend.owned) + Number(racer.owned), 1);
  } finally { await backend.stop(); await racer.stop(); }
  assert.equal(await backend.readState(), null);
  backend.fetchRequest = async () => ({ ok: false });
  await assert.rejects(backend.connect(), /健康检查/);
  assert.equal(await backend.readState(), null, "failed readiness must reap the owned supervisor and Pi");
});

test("an unreadable startup state during a pending stop is not proof the owner exited", async t => {
  const backend = await fixture(t);
  backend.state = state; backend.owned = true;
  await save(backend, state);
  let result;
  const stopped = backend.stop().then(() => { result = "stopped"; }, error => { result = error; });
  try {
    await waitForStopMarker(backend);
    await writeFile(backend.statePath, "{");
    await new Promise(resolve => setTimeout(resolve, 220));
    assert.equal(result, undefined, "unknown state must keep waiting instead of certifying a stop");
    await save(backend, state);
    await unlink(backend.statePath);
    await stopped;
    assert.equal(result, "stopped");
  } finally { backend.owned = false; }
});

test("health failures say whether the backend timed out or was unreachable, and which backend it was", async t => {
  const backend = await fixture(t);
  await save(backend, { ...state, cwd: "/Users/me/pi-webapp-spike-pencil" });
  backend.fetchRequest = async () => { throw new DOMException(`The operation was aborted ${address}`, "TimeoutError"); };
  for (const [locale, text] of [["zh", "5 秒内没有响应"], ["en", "did not answer its health check within 5 seconds"]]) {
    setDesktopLocale(locale);
    try {
      await assert.rejects(backend.connect(), error => error.code === "health-failed" && error.reason === "timeout" && error.message.includes(text)
        && !error.message.includes(token) && !error.browserUrl && !JSON.stringify(error.backend).includes(token)
        && error.backend.version === pkg.version && error.backend.runtimeKind === "npm" && error.backend.pid === 123
        && error.backend.cwd === "/Users/me/pi-webapp-spike-pencil" && error.backend.stoppable === true);
    } finally { setDesktopLocale("zh"); }
  }
  // A stalled body hits the same 5s signal and is a timeout, not "invalid data".
  backend.fetchRequest = async () => ({ ok: true, json: async () => { throw new DOMException("aborted", "TimeoutError"); } });
  await assert.rejects(backend.connect(), { code: "health-failed", reason: "timeout" });

  // A 503 io_stalled response from /api/update/version surfaces a distinct io-stalled health failure.
  backend.fetchRequest = async () => ({
    ok: false, status: 503,
    headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
    json: async () => ({ error: "本地文件 I/O 无响应", code: "io_stalled", idle: true }),
  });
  for (const [locale, text] of [["zh", "文件 I/O 已无响应"], ["en", "stalled file I/O"]]) {
    setDesktopLocale(locale);
    try {
      await assert.rejects(backend.connect(), error => error.code === "health-failed" && error.reason === "io-stalled"
        && error.message.includes(text) && !error.message.includes(token) && error.backend?.stoppable === true);
    } finally { setDesktopLocale("zh"); }
  }
  assert.equal(JSON.parse(await readFile(backend.statePath, "utf8")).pid, 123, "launcher.json is left untouched");
  await assert.rejects(readFile(backend.stopPath), { code: "ENOENT" });

  // A real closed loopback port is refused, never a timeout.
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  await save(backend, { ...state, url: `http://127.0.0.1:${port}/#${token}` });
  backend.fetchRequest = fetch;
  for (const [locale, text] of [["zh", "连接被拒绝或被关闭"], ["en", "the connection was refused or closed"]]) {
    setDesktopLocale(locale);
    try {
      await assert.rejects(backend.connect(), error => error.reason === "unreachable" && error.message.includes(text) && !error.message.includes(token));
    } finally { setDesktopLocale("zh"); }
  }
  await assert.rejects(readFile(backend.stopPath), { code: "ENOENT" });
});

test("backend identity only carries allow-listed launcher.json fields", () => {
  assert.deepEqual(backendIdentity({ ...state, cwd: "/work/repo" }), { version: pkg.version, runtimeKind: "npm", pid: 123, cwd: "/work/repo", stoppable: true });
  assert.equal(backendIdentity({ pid: 9, launcherVersion: "0.1.52" }).version, "0.1.52");
  const hostile = backendIdentity({ pid: -1, nonce: "", version: "1.0.0\nInstall now", runtimeKind: "<b>evil</b>", url: address,
    cwd: `/tmp/${token}` });
  assert.deepEqual(hostile, { version: "未知", runtimeKind: "未知", pid: undefined, cwd: undefined, stoppable: false });
  for (const cwd of ["relative/path", "/tmp/a\u202eb", "/tmp/a\nb", `/${"x".repeat(400)}`, 42]) assert.equal(backendIdentity({ cwd }).cwd, undefined);
  assert.equal(backendIdentity({ cwd: "C:\\Users\\me\\repo" }).cwd, "C:\\Users\\me\\repo");
  assert.equal(backendIdentity(null), undefined);
});

test("the copyable stop command is quoted for its shell and targets the same agent directory", { skip: process.platform === "win32" }, async t => {
  assert.equal(formatStopCommand({ node: "/A/node", launcher: "/A/pi.mjs", agentDir: "/home/me/.pi/agent", home: "/home/me", platform: "darwin" }),
    "'/A/node' '/A/pi.mjs' stop");
  assert.equal(formatStopCommand({ node: "/A/node", launcher: "/it's/pi.mjs", agentDir: "/agent dir", force: true, home: "/home/me", platform: "linux" }),
    "PI_CODING_AGENT_DIR='/agent dir' '/A/node' '/it'\\''s/pi.mjs' stop --force");
  assert.equal(formatStopCommand({ node: "C:\\pi\\node.exe", launcher: "C:\\pi\\it's.mjs", agentDir: "D:\\agent", home: "C:\\Users\\me", platform: "win32" }),
    "$env:PI_CODING_AGENT_DIR='D:\\agent'; & 'C:\\pi\\node.exe' 'C:\\pi\\it''s.mjs' stop");
  // Run the exact text through a real shell (paths with spaces and CJK) against an empty agent dir.
  const backend = await fixture(t);
  const command = backend.stopCommand();
  assert.ok(command.startsWith("PI_CODING_AGENT_DIR="));
  const result = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", env: { PATH: process.env.PATH, PI_WEB_SENTRY_ENABLED: "false" } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pi-webapp 未运行/);
});

test("stopExternal validates the exact PID before invoking bundled stop and rejects replacements", async t => {
  const spawns = [];
  const backend = await fixture(t, {
    spawnProcess: (...args) => {
      spawns.push(args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    },
  });
  // No live state -> no-op.
  assert.equal(await backend.stopExternal({ pid: 123 }), false);
  assert.equal(spawns.length, 0);

  // Replacement PID -> refuses without spawning.
  await save(backend, { ...state, pid: 999 });
  await assert.rejects(backend.stopExternal({ pid: 123 }), /已变化/);
  assert.equal(spawns.length, 0);

  // Exact matching PID -> invokes bundled launcher with stop --force directly for io-stalled or force: true.
  await save(backend, { ...state, pid: 123 });
  assert.equal(await backend.stopExternal({ pid: 123, force: true }), true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0][0], process.execPath);
  assert.deepEqual(spawns[0][1], [backend.bundled.launcher, "stop", "--force"]);

  assert.equal(await backend.stopExternal({ pid: 123, reason: "io-stalled" }), true);
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[1][1], [backend.bundled.launcher, "stop", "--force"]);

  // Timeout with no prior stop marker tries short graceful stop first, then escalates to stop --force.
  assert.equal(await backend.stopExternal({ pid: 123, reason: "timeout", gracefulTimeoutMs: 120 }), true);
  assert.equal(spawns.length, 3);
  assert.deepEqual(spawns[2][1], [backend.bundled.launcher, "stop", "--force"]);
  assert.equal((await readFile(backend.stopPath, "utf8")).trim(), state.nonce);

  // Dead PID cleans up stale launcher.json and launcher.stop without spawning.
  backend.isAlive = () => false;
  assert.equal(await backend.stopExternal({ pid: 123 }), false);
  assert.equal(await backend.readState(), null);
  await assert.rejects(readFile(backend.stopPath), { code: "ENOENT" });
  assert.equal(spawns.length, 3);
});

test("checkIdleForQuit returns true only for owned backends reporting idle with at most one subscriber", async t => {
  const backend = await fixture(t);
  backend.state = state;
  backend.owned = true;
  backend.fetchRequest = async url => {
    assert.equal(url, "http://127.0.0.1:12345/api/runtime/activity");
    return { ok: true, json: async () => ({ idle: true, subscriberCount: 1 }) };
  };
  assert.equal(await backend.checkIdleForQuit(), true);

  backend.fetchRequest = async () => ({ ok: true, json: async () => ({ idle: true, subscriberCount: 2 }) });
  assert.equal(await backend.checkIdleForQuit(), false, "extra browser tab must block silent idle quit");

  backend.fetchRequest = async () => ({ ok: true, json: async () => ({ idle: false, subscriberCount: 1 }) });
  assert.equal(await backend.checkIdleForQuit(), false);

  backend.fetchRequest = async () => ({ ok: false, status: 404, body: { cancel: async () => {} } });
  assert.equal(await backend.checkIdleForQuit(), false);

  backend.owned = false;
  backend.fetchRequest = async () => { throw new Error("must not probe unowned backend"); };
  assert.equal(await backend.checkIdleForQuit(), false);
});

test("parseSystemProxyRule and resolveSystemProxyEnv adopt OS HTTP(S) proxy only when env vars are absent", async () => {
  assert.equal(parseSystemProxyRule("DIRECT"), null);
  assert.equal(parseSystemProxyRule("SOCKS5 127.0.0.1:1080; DIRECT"), null);
  assert.equal(parseSystemProxyRule("PROXY 127.0.0.1:8088; DIRECT"), "http://127.0.0.1:8088");
  assert.equal(parseSystemProxyRule("SOCKS5 127.0.0.1:1080; HTTPS proxy.corp.internal:443"), "https://proxy.corp.internal");

  // Respects user-explicit proxy env vars without calling resolver.
  let called = false;
  assert.deepEqual(
    await resolveSystemProxyEnv({ HTTPS_PROXY: "http://127.0.0.1:9999" }, async () => { called = true; return "PROXY 127.0.0.1:8088"; }),
    {},
  );
  assert.equal(called, false);

  // Injects HTTP_PROXY, HTTPS_PROXY, and default NO_PROXY when absent.
  assert.deepEqual(
    await resolveSystemProxyEnv({}, async () => "PROXY 127.0.0.1:8088; DIRECT"),
    { HTTP_PROXY: "http://127.0.0.1:8088", HTTPS_PROXY: "http://127.0.0.1:8088", NO_PROXY: "localhost,127.0.0.1,::1" },
  );

  // Preserves existing NO_PROXY if present.
  assert.deepEqual(
    await resolveSystemProxyEnv({ NO_PROXY: "127.0.0.1,.internal" }, async () => "PROXY 127.0.0.1:8088"),
    { HTTP_PROXY: "http://127.0.0.1:8088", HTTPS_PROXY: "http://127.0.0.1:8088" },
  );

  // Gracefully returns empty on timeout or resolver error.
  assert.deepEqual(await resolveSystemProxyEnv({}, async () => { throw new Error("boom"); }), {});
  assert.deepEqual(await resolveSystemProxyEnv({}, () => new Promise(() => {}), { timeoutMs: 25 }), {});

  // runtimeEnvironment strips inherited IPC channel variables.
  const stripped = runtimeEnvironment(
    { PATH: "p", NODE_CHANNEL_FD: "3", NODE_CHANNEL_SERIALIZATION_MODE: "json" },
    { node: "/runtime/bin/node", npmCli: "/runtime/npm-cli.js", piCli: "/runtime/pi-cli.js" },
  );
  assert.equal(stripped.NODE_CHANNEL_FD, undefined);
  assert.equal(stripped.NODE_CHANNEL_SERIALIZATION_MODE, undefined);
});

test("launcher logs startup failure stage and sanitized stderr tail without inheriting NODE_CHANNEL_FD", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-startup-diag-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakePi = join(dir, "fake-pi.mjs");
  await writeFile(
    fakePi,
    [
      'console.error("leaked_channel=" + String(process.env.NODE_CHANNEL_FD ?? "none"));',
      'console.error("failing URL http://127.0.0.1:9999/#secretToken12345678901234567890");',
      "process.exit(1);",
    ].join("\n"),
  );
  const launcher = fileURLToPath(new URL("../../bin/pi-webapp.mjs", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [launcher, "__serve", process.execPath],
    {
      cwd: dir,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: dir,
        PI_WEBAPP_PI_CLI: fakePi,
        NODE_CHANNEL_FD: "3",
        NODE_CHANNEL_SERIALIZATION_MODE: "json",
      },
      encoding: "utf8",
      timeout: 10000,
    },
  );
  assert.notEqual(result.status, 0);
  const events = result.stderr
    .split(/\r?\n/)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
  const failedEvent = events.find(ev => ev.event === "launcher_startup_failed");
  assert.ok(failedEvent, `expected launcher_startup_failed event in stderr:\n${result.stderr}`);
  assert.equal(failedEvent.stage, "waiting-command-list");
  assert.equal(failedEvent.sawStdout, false);
  assert.match(failedEvent.stderrTail, /leaked_channel=none/);
  assert.doesNotMatch(failedEvent.stderrTail, /secretToken/);
  assert.match(failedEvent.stderrTail, /\[URL\]/);
});
