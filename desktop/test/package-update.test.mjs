import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { DesktopBackend, alive } from "../src/app/backend.mjs";
import { writeHandoffIntent } from "../../shared/release/launcher-handoff.mjs";
import { desktopUpdatePath, readDesktopRelease, rollbackDesktopRelease, writeDesktopRelease } from "../../shared/release/managed-release.mjs";
import { readCandidate, readFailedVersions, readUpgradeTransaction, writeCandidate } from "../../shared/release/upgrade-transaction.mjs";
import { fakePi, stageRuntime } from "./fixtures/runtime.mjs";

const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
const launcher = fileURLToPath(new URL("../../bin/pi-webapp.mjs", import.meta.url));

async function fixture(t, { env, ...overrides } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-package-update 中文 "));
  const piCli = join(root, "fake-pi.mjs");
  await writeFile(piCli, fakePi);
  const backend = new DesktopBackend({ agentDir: root, version: pkg.version, node: process.execPath, piCli,
    launcher, npmCli: "unused", cwd: root, isAlive: alive,
    env: { ...process.env, PI_CODING_AGENT_DIR: root, PI_WEBAPP_RESTART_PORT: undefined, PI_WEBAPP_RESTART_TOKEN: undefined, PI_WEB_SENTRY_ENABLED: "false", ...env },
    timeoutMs: 10000, ...overrides });
  t.after(async () => {
    await backend.stop();
    if (backend.isAlive === alive) {
      for (const pid of [backend.state?.pid, backend.state?.piPid]) {
        if (pid) for (let attempt = 0; alive(pid) && attempt < 100; attempt++) await delay(20);
      }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return backend;
}

async function successor(backend, first, version) {
  for (let i = 0; i < 150; i++) {
    const next = await backend.readState();
    if (next?.url && next.nonce !== first.nonce && next.version === version) return next;
    await delay(50);
  }
  assert.fail(`supervised desktop restart did not become ready: ${await readFile(backend.logPath, "utf8")}`);
}

test("cross-version attachment requires authenticated shell protocol agreement", async t => {
  const backend = await fixture(t);
  const state = { url: `http://127.0.0.1:12345/#${"a".repeat(32)}`, version: "9.0.0", bridgeVersion: 1, desktopProtocolVersion: 1 };
  backend.fetchRequest = async () => ({ ok: true, json: async () => ({ current: "9.0.0", desktopProtocolVersion: 1 }) });
  assert.deepEqual(await backend.validate(state), state);
  await assert.rejects(backend.validate({ ...state, desktopProtocolVersion: 2 }), /版本组合/);
  await assert.rejects(backend.validate({ ...state, version: "8.0.0" }), /版本组合/);
  backend.fetchRequest = async () => ({ ok: true, json: async () => ({ current: "9.0.0" }) });
  await assert.rejects(backend.validate(state), /版本组合/);
});

test("desktop reopens a selected user package without modifying or launching the bundled package", async t => {
  const backend = await fixture(t);
  const release = await stageRuntime(backend.agentDir, "9.0.0");
  await writeDesktopRelease(backend.agentDir, release);
  const started = await backend.connect();
  assert.equal(started.version, release.version);
  assert.equal(backend.owned, true);
  assert.equal(backend.piCli, await realpath(release.piCli));
  const shared = new DesktopBackend({ ...backend, version: pkg.version, spawnProcess: () => assert.fail("must reuse service") });
  assert.equal((await shared.connect()).pid, started.pid);
  assert.equal(shared.owned, false);
});

for (const version of ["9.0.0-alpha.10", "0.1.26"]) {
  test(`desktop cold launch retains selected channel version ${version}`, async t => {
    const backend = await fixture(t);
    const release = await stageRuntime(backend.agentDir, version);
    await writeDesktopRelease(backend.agentDir, { ...release, fallbackVersion: pkg.version });
    assert.equal((await backend.connect()).version, version);
    assert.equal(backend.owned, true);
  });
}

test("desktop package restart keeps the URL and adopts only its authenticated successor", async t => {
  const backend = await fixture(t);
  const first = await backend.connect();
  const release = await stageRuntime(backend.agentDir, "9.0.0");
  await writeDesktopRelease(backend.agentDir, release);
  await writeFile(join(backend.agentDir, "pi-web", "launcher.restart"), JSON.stringify({ nonce: first.nonce, launcher: release.launcher }));
  const next = await successor(backend, first, release.version);
  assert.equal(next.url, first.url);
  await backend.refresh();
  assert.equal(backend.state.nonce, next.nonce);
  assert.equal(backend.owned, true);
  await backend.stop();
  assert.equal(await backend.readState(), null);
});

for (const accepted of [true, false]) test(`a running preview supervisor ${accepted ? "accepts a stable restart bound to its shell baseline" : "rejects a stable restart bound to a different shell fallback"}`, async t => {
  const backend = await fixture(t);
  const shellVersion = "0.1.39";
  backend.version = shellVersion;
  backend.bundled.version = shellVersion;
  backend.env.PI_WEBAPP_DESKTOP_VERSION = shellVersion;
  backend.env.PI_WEBAPP_DESKTOP_BUILD = "12";
  const preview = await stageRuntime(backend.agentDir, "0.1.48-alpha.1");
  await writeDesktopRelease(backend.agentDir, preview);
  const first = await backend.connect();
  assert.equal(first.version, preview.version);
  const stable = await stageRuntime(backend.agentDir, "0.1.47");
  await writeDesktopRelease(backend.agentDir, { ...stable, fallbackVersion: accepted ? shellVersion : "0.1.28", previous: preview });
  const markerPath = join(backend.agentDir, "pi-web", "launcher.restart");
  const marker = JSON.stringify({ nonce: first.nonce, launcher: stable.launcher });
  await writeFile(markerPath, marker);
  if (!accepted) {
    // The supervisor checks markers every 400ms. Cover multiple admission passes
    // without starting a second owner or treating a wrong fallback as consent.
    await delay(1100);
    const current = await backend.readState();
    assert.equal(current.nonce, first.nonce);
    assert.equal(current.version, preview.version);
    assert.equal(alive(first.pid), true);
    assert.equal(await readFile(markerPath, "utf8"), marker);
    await backend.stop(); // Explicit recovery, never manually remove the request.
    for (let attempt = 0; alive(first.pid) && attempt < 100; attempt++) await delay(20);
    assert.equal(alive(first.pid), false);
    const history = join(backend.agentDir, "pi-web", "restart-history");
    await assert.rejects(readFile(markerPath), { code: "ENOENT" }, "a successful explicit stop must retire its obsolete request before releasing ownership");
    const names = (await readdir(history)).filter(name => name.startsWith(`${first.nonce}-`) && name.endsWith(".json"));
    assert.equal(names.length, 1);
    assert.equal(await readFile(join(history, names[0]), "utf8"), marker, "archiving preserves the original request bytes");
    const exit = (await readFile(backend.logPath, "utf8")).split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line))
      .find(record => record.event === "pi_process_exit" && record.pid === first.pid);
    assert.equal(exit.reason, "stop_request"); assert.equal(exit.exitCode, 0); assert.equal(exit.forceStopRequested, false);
    await writeFile(markerPath, JSON.stringify({ nonce: "a-later-owner", launcher: stable.launcher }), { flag: "wx" });
    return;
  }
  let next;
  for (let attempt = 0; attempt < 80; attempt++) {
    const current = await backend.readState();
    if (current?.url && current.nonce !== first.nonce && current.version === stable.version) { next = current; break; }
    await delay(50);
  }
  assert.ok(next, "a verified stable selection above the shell baseline must be consumed by the running preview supervisor");
  assert.equal(next.url, first.url, "channel switching preserves the existing browser origin and bearer token");
  for (let attempt = 0; alive(first.pid) && attempt < 100; attempt++) await delay(20);
  assert.equal(alive(first.pid), false, "the old supervisor must exit after handing off the same browser address");
  await backend.refresh();
  assert.equal(backend.state.nonce, next.nonce);
  assert.equal(backend.owned, true);
  await assert.rejects(readFile(markerPath), { code: "ENOENT" });
});

for (const outcome of ["other-owner", "nonzero", "forced-zero"]) test(`explicit stop preserves an obsolete restart marker for ${outcome}`, async t => {
  const backend = await fixture(t);
  if (outcome === "nonzero") {
    await writeFile(backend.piCli, fakePi.replace("server.close(() => process.exit(0))", "server.close(() => process.exit(7))"));
  } else if (outcome === "forced-zero") {
    await writeFile(backend.piCli, fakePi.replace('process.stdin.on(\'end\', () => server.close(() => process.exit(0)));',
      "process.stdin.on('end', () => {}); process.on('SIGTERM', () => server.close(() => process.exit(0)));"));
  }
  const first = await backend.connect();
  const markerPath = join(backend.agentDir, "pi-web", "launcher.restart");
  const marker = JSON.stringify({ nonce: outcome === "other-owner" ? "a-different-owner" : first.nonce, launcher: join(backend.agentDir, "unselected-candidate.mjs") });
  await writeFile(markerPath, marker);
  await backend.stop();
  for (let attempt = 0; alive(first.pid) && attempt < 100; attempt++) await delay(20);
  assert.equal(alive(first.pid), false);
  assert.equal(await readFile(markerPath, "utf8"), marker);
  const names = await readdir(join(backend.agentDir, "pi-web", "restart-history")).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  assert.equal(names.some(name => name.startsWith(`${first.nonce}-`)), false);
  const exit = (await readFile(backend.logPath, "utf8")).split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line))
    .find(record => record.event === "pi_process_exit" && record.pid === first.pid);
  if (outcome === "nonzero") assert.equal(exit.exitCode, 7);
  if (outcome === "forced-zero") {
    // Windows cannot trap SIGTERM. POSIX also covers a handler masking the
    // forced signal as exit(0); both platforms must retain the original marker.
    if (process.platform !== "win32") assert.equal(exit.exitCode, 0);
    assert.equal(exit.forceStopRequested, true, "a forced SIGTERM handled as exit(0) is still not a natural stop receipt");
  }
});

test("failed desktop update restarts the previous service and restores its persistent selection", async t => {
  const backend = await fixture(t);
  const previous = await stageRuntime(backend.agentDir, "9.0.0");
  await writeDesktopRelease(backend.agentDir, previous);
  const first = await backend.connect();
  const broken = await stageRuntime(backend.agentDir, "9.1.0", { broken: true });
  await writeDesktopRelease(backend.agentDir, { ...broken, previous });
  await writeFile(join(backend.agentDir, "pi-web", "launcher.restart"), JSON.stringify({ nonce: first.nonce, launcher: broken.launcher }));
  const recovered = await successor(backend, first, previous.version);
  assert.equal(recovered.url, first.url);
  assert.equal((await readDesktopRelease(backend.agentDir, pkg.version)).launcher, previous.launcher);
});

test("a broken saved user package falls back to the bundled runtime on desktop launch", async t => {
  const backend = await fixture(t);
  const broken = await stageRuntime(backend.agentDir, "9.0.0", { broken: true });
  await writeDesktopRelease(backend.agentDir, broken);
  assert.equal((await backend.connect()).version, pkg.version);
  assert.equal(await readDesktopRelease(backend.agentDir, pkg.version), null);
});

test("invalid, older, external and mismatched selections never replace the bundled fallback", async t => {
  const backend = await fixture(t);
  const release = await stageRuntime(backend.agentDir, "9.0.0");
  for (const bad of [{ ...release, version: "9.1.0" }, { ...release, desktopProtocolVersion: 2 },
    { ...release, launcher }, { ...release, launcher: join(backend.agentDir, "../arbitrary.mjs") }]) {
    await writeDesktopRelease(backend.agentDir, bad);
    assert.equal(await readDesktopRelease(backend.agentDir, pkg.version), null);
  }
  await writeDesktopRelease(backend.agentDir, release);
  assert.equal(await readDesktopRelease(backend.agentDir, "10.0.0"), null);
  await rollbackDesktopRelease(backend.agentDir, "not-the-selected-launcher");
  assert.ok(await readFile(desktopUpdatePath(backend.agentDir)));
});

test("stop --force escalates a wedged normal stop and falls back to SIGKILL when child ignores SIGTERM", { skip: process.platform === "win32" }, async t => {
  const backend = await fixture(t);
  // Fake Pi that advertises web-prepare-stop (so normal stop waits for receipt),
  // never answers it, ignores stdin EOF, and ignores SIGTERM.
  const wedgedPi = fakePi
    .replace(
      "commands:[{name:'web',source:'extension',sourceInfo:{path:extension}}]",
      "commands:[{name:'web',source:'extension',sourceInfo:{path:extension}},{name:'web-prepare-stop',source:'extension',sourceInfo:{path:extension}}]",
    )
    .replace(
      "else server.listen(",
      "else if (request.message === '/web') server.listen(",
    )
    .replace(
      "process.stdin.on('end', () => server.close(() => process.exit(0)));",
      "process.stdin.on('end', () => {}); process.on('SIGTERM', () => {});",
    );
  await writeFile(backend.piCli, wedgedPi);
  const first = await backend.connect();
  const stopPath = join(backend.agentDir, "pi-web", "launcher.stop");
  // Trigger a normal stop that will wedge waiting for web-prepare-stop receipt.
  await writeFile(stopPath, first.nonce, { mode: 0o600 });
  for (let attempt = 0; attempt < 60; attempt++) {
    const log = await readFile(backend.logPath, "utf8").catch(() => "");
    if (log.includes('"event":"launcher_stop_requested"')) break;
    await delay(50);
  }
  assert.equal(alive(first.pid), true, "normal stop stays pending while preflight is wedged");
  // Now escalate with `${nonce} force` while `stopping` is already true.
  await writeFile(stopPath, `${first.nonce} force`, { mode: 0o600 });
  for (let attempt = 0; alive(first.pid) && attempt < 200; attempt++) await delay(50);
  assert.equal(alive(first.pid), false, "escalated force stop must terminate wedged supervisor and child via SIGKILL");
  assert.equal(alive(first.piPid), false, "wedged child ignoring SIGTERM must be killed");
  const events = (await readFile(backend.logPath, "utf8")).split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.ok(events.some(e => e.event === "launcher_stop_forced" && e.escalated === true), "supervisor must log escalated force stop");
  assert.ok(events.some(e => e.event === "pi_force_stop" && e.signal === "SIGKILL"), "supervisor must escalate SIGTERM to SIGKILL");
});

test("launcher watchdog auto-restarts an idle io_stalled Pi preserving URL and token", { skip: process.platform === "win32" }, async t => {
  const backend = await fixture(t);
  const marker = join(backend.agentDir, "watchdog-stall-once.flag");
  await writeFile(marker, "stall");
  backend.env.PI_WEBAPP_WATCHDOG_INTERVAL_MS = "100";
  backend.env.PI_WEBAPP_WATCHDOG_THRESHOLD = "2";
  backend.env.PI_WEBAPP_WATCHDOG_PROBE_TIMEOUT_MS = "1000";
  // First Pi answers /api/update/version once for initial desktop validate(), then simulates io_stalled (idle: true).
  // After watchdog restarts it, the marker is gone and the successor serves 200 OK on the same port and token.
  const stallingPi = fakePi
    .replace(
      "import { readFileSync } from 'node:fs';",
      "import { existsSync, readFileSync, unlinkSync } from 'node:fs';",
    )
    .replace(
      "const token = process.env.PI_WEBAPP_RESTART_TOKEN || 'a'.repeat(32);",
      `const token = process.env.PI_WEBAPP_RESTART_TOKEN || 'a'.repeat(32);
const marker = ${JSON.stringify(marker)};
let versionHits = 0;
const shouldStall = existsSync(marker);
if (shouldStall) try { unlinkSync(marker); } catch {}`,
    )
    .replace(
      "res.end(JSON.stringify({current, desktopProtocolVersion: 1}));",
      `versionHits++;
  if (shouldStall && versionHits >= 2) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '本地文件 I/O 无响应', code: 'io_stalled', idle: true, subscriberCount: 0 }));
    return;
  }
  res.end(JSON.stringify({current, desktopProtocolVersion: 1}));`,
    );
  await writeFile(backend.piCli, stallingPi);
  const first = await backend.connect();
  const next = await successor(backend, first, first.version);
  assert.equal(next.url, first.url, "watchdog self-heal must preserve loopback port and token");
  assert.notEqual(next.pid, first.pid);
  await backend.refresh();
  assert.equal(backend.state.nonce, next.nonce);
  const events = (await readFile(backend.logPath, "utf8")).split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.ok(events.some(e => e.event === "launcher_watchdog_restarting" && e.reason === "io_stalled"));
});

test("launcher watchdog defers self-heal when io_stalled backend is busy (idle: false)", { skip: process.platform === "win32" }, async t => {
  const backend = await fixture(t);
  backend.env.PI_WEBAPP_WATCHDOG_INTERVAL_MS = "100";
  backend.env.PI_WEBAPP_WATCHDOG_THRESHOLD = "2";
  backend.env.PI_WEBAPP_WATCHDOG_PROBE_TIMEOUT_MS = "1000";
  const busyStallingPi = fakePi
    .replace(
      "const token = process.env.PI_WEBAPP_RESTART_TOKEN || 'a'.repeat(32);",
      "const token = process.env.PI_WEBAPP_RESTART_TOKEN || 'a'.repeat(32); let versionHits = 0;",
    )
    .replace(
      "res.end(JSON.stringify({current, desktopProtocolVersion: 1}));",
      `versionHits++;
  if (versionHits >= 2) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '本地文件 I/O 无响应', code: 'io_stalled', idle: false, subscriberCount: 1 }));
    return;
  }
  res.end(JSON.stringify({current, desktopProtocolVersion: 1}));`,
    );
  await writeFile(backend.piCli, busyStallingPi);
  const first = await backend.connect();
  for (let attempt = 0; attempt < 40; attempt++) {
    const log = await readFile(backend.logPath, "utf8").catch(() => "");
    if (log.includes('"event":"launcher_watchdog_deferred"')) break;
    await delay(50);
  }
  const current = await backend.readState();
  assert.equal(current?.pid, first.pid, "watchdog must never auto-restart a busy backend");
  assert.equal(alive(first.pid), true);
  const events = (await readFile(backend.logPath, "utf8")).split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.ok(events.some(e => e.event === "launcher_watchdog_deferred"));
  assert.ok(!events.some(e => e.event === "launcher_watchdog_restarting"));
});

test("desktop cold launch promotes a valid staged candidate, commits desktop-update.json, and retires candidate.json", async t => {
  const backend = await fixture(t);
  const release = await stageRuntime(backend.agentDir, "9.0.0");
  const candidate = await writeCandidate(backend.agentDir, {
    id: randomUUID(),
    version: release.version,
    launcher: release.launcher,
    packageRoot: dirname(dirname(release.launcher)),
    channel: "stable",
    downgrade: false,
  });

  const started = await backend.connect();
  assert.equal(started.version, "9.0.0");
  assert.equal(backend.owned, true);
  assert.equal(backend.piCli, await realpath(release.piCli));
  assert.equal((await readDesktopRelease(backend.agentDir, pkg.version))?.launcher, release.launcher);
  assert.equal(await readCandidate(backend.agentDir), null, "promoted candidate must be retired");
  assert.equal((await readUpgradeTransaction(backend.agentDir))?.phase, "committed");
  assert.ok(existsSync(join(backend.agentDir, "pi-web", "upgrade", "history", `${candidate.id}-candidate-committed.json`)));
});

test("desktop cold launch rolls back a broken candidate, records failed-versions.json, and boots previous healthy package", async t => {
  const backend = await fixture(t);
  const previous = await stageRuntime(backend.agentDir, "9.0.0");
  await writeDesktopRelease(backend.agentDir, previous);
  const previousBytes = await readFile(desktopUpdatePath(backend.agentDir), "utf8");
  const broken = await stageRuntime(backend.agentDir, "9.1.0", { broken: true });
  const candidate = await writeCandidate(backend.agentDir, {
    id: randomUUID(),
    version: broken.version,
    launcher: broken.launcher,
    packageRoot: dirname(dirname(broken.launcher)),
    channel: "stable",
    downgrade: false,
  });

  const started = await backend.connect();
  assert.equal(started.version, "9.0.0");
  assert.equal(backend.owned, true);
  assert.equal(await readFile(desktopUpdatePath(backend.agentDir), "utf8"), previousBytes);
  assert.equal(await readCandidate(backend.agentDir), null, "rolled-back candidate must be retired");
  assert.equal((await readUpgradeTransaction(backend.agentDir))?.phase, "rolled-back");
  assert.ok(existsSync(join(backend.agentDir, "pi-web", "upgrade", "history", `${candidate.id}-candidate-rolled-back.json`)));
  const failed = await readFailedVersions(backend.agentDir);
  assert.ok(failed.some(entry => entry.version === "9.1.0"));
});

test("desktop cold launch rolls back a broken candidate to bundled package when no previous selection exists", async t => {
  const backend = await fixture(t);
  const broken = await stageRuntime(backend.agentDir, "9.0.0", { broken: true });
  await writeCandidate(backend.agentDir, {
    id: randomUUID(),
    version: broken.version,
    launcher: broken.launcher,
    packageRoot: dirname(dirname(broken.launcher)),
    channel: "stable",
    downgrade: false,
  });

  const started = await backend.connect();
  assert.equal(started.version, pkg.version);
  assert.equal(backend.owned, true);
  assert.equal(await readDesktopRelease(backend.agentDir, pkg.version), null);
  assert.equal(await readCandidate(backend.agentDir), null);
  assert.ok((await readFailedVersions(backend.agentDir)).some(entry => entry.version === "9.0.0"));
});

test("desktop cold launch skips candidate promotion when packageUpdatesPaused is true", async t => {
  let started;
  let root;
  try {
    await t.test("leaves staged candidate untouched and stops owned backend before temp dir teardown", async sub => {
      const backend = await fixture(sub, { env: { PI_WEBAPP_PAUSE_PACKAGE_UPDATES: "1" } });
      root = backend.agentDir;
      const release = await stageRuntime(backend.agentDir, "9.0.0");
      const candidate = await writeCandidate(backend.agentDir, {
        id: randomUUID(),
        version: release.version,
        launcher: release.launcher,
        packageRoot: dirname(dirname(release.launcher)),
        channel: "stable",
        downgrade: false,
      });

      started = await backend.connect();
      assert.equal(started.version, pkg.version);
      assert.equal((await readCandidate(backend.agentDir))?.id, candidate.id, "paused desktop must leave candidate untouched");
      assert.equal(await readDesktopRelease(backend.agentDir, pkg.version), null);
    });
    assert.ok(started?.pid, "paused launch must record supervisor pid");
    assert.ok(started?.piPid, "paused launch must record child pid");
    assert.equal(alive(started.pid), false, "paused desktop supervisor must be stopped before temp dir teardown");
    assert.equal(alive(started.piPid), false, "paused desktop child must be stopped before temp dir teardown");
    assert.equal(existsSync(root), false, "temp dir must be removed after stopping owned backend");
  } finally {
    for (const pid of [started?.piPid, started?.pid]) {
      if (pid && alive(pid)) try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
});

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.connected = false;
  child.disconnect = () => {};
  child.unref = () => {};
  child.kill = () => {};
  return child;
}

test("desktop cold launch preserves healthy previous selected pointer when candidate cleanup fails", async t => {
  const backend = await fixture(t);
  const previous = await stageRuntime(backend.agentDir, "9.0.0");
  await writeDesktopRelease(backend.agentDir, previous);
  const previousBytes = await readFile(desktopUpdatePath(backend.agentDir), "utf8");
  const candidateRuntime = await stageRuntime(backend.agentDir, "9.1.0");
  const candidate = await writeCandidate(backend.agentDir, {
    id: randomUUID(),
    version: candidateRuntime.version,
    launcher: candidateRuntime.launcher,
    packageRoot: dirname(dirname(candidateRuntime.launcher)),
    channel: "stable",
    downgrade: false,
  });
  const wedgedPid = 987654;
  let spawnCount = 0;
  backend.isAlive = pid => pid === wedgedPid;
  backend.spawnProcess = () => {
    spawnCount++;
    const child = fakeChild(wedgedPid);
    const stuckState = {
      pid: wedgedPid,
      nonce: "wedged-candidate-nonce",
      version: "9.1.0",
      bridgeVersion: 1,
      desktopProtocolVersion: 1,
      url: `http://127.0.0.1:43210/#${"c".repeat(32)}`,
    };
    writeFileSync(backend.statePath, JSON.stringify(stuckState), { mode: 0o600 });
    queueMicrotask(() => child.emit("message", { type: "error", message: "candidate boot failed" }));
    return child;
  };
  backend.stop = async () => { throw new Error("wedged candidate refused stop"); };

  await assert.rejects(backend.connect(), /清理未完成|cleanup did not complete/);
  assert.equal(spawnCount, 1, "must not launch base while wedged candidate still holds launcher.json");
  assert.equal(await readFile(desktopUpdatePath(backend.agentDir), "utf8"), previousBytes, "healthy previous selected pointer must remain intact");
  assert.equal(await readCandidate(backend.agentDir), null, "failed candidate must be retired");
  assert.equal((await readUpgradeTransaction(backend.agentDir))?.phase, "rolled-back");
  assert.ok(existsSync(join(backend.agentDir, "pi-web", "upgrade", "history", `${candidate.id}-candidate-rolled-back.json`)));
  assert.ok((await readFailedVersions(backend.agentDir)).some(entry => entry.version === "9.1.0"));
  assert.equal(backend.owned, true);
  backend.stop = async () => {};
});

test("desktop cold launch with settled preferredUrl retries candidate only on bind failure, not on crash", async t => {
  for (const mode of ["crash", "bind-failure"]) await t.test(mode, async sub => {
    const backend = await fixture(sub);
    const previous = await stageRuntime(backend.agentDir, "9.0.0");
    await writeDesktopRelease(backend.agentDir, previous);
    const previousBytes = await readFile(desktopUpdatePath(backend.agentDir), "utf8");
    const candidateRuntime = await stageRuntime(backend.agentDir, "9.1.0");
    await writeCandidate(backend.agentDir, {
      id: randomUUID(),
      version: candidateRuntime.version,
      launcher: candidateRuntime.launcher,
      packageRoot: dirname(dirname(candidateRuntime.launcher)),
      channel: "stable",
      downgrade: false,
    });
    const preferredPort = "43211";
    const token = "b".repeat(32);
    await writeHandoffIntent(backend.agentDir, {
      protocol: 1,
      nonce: "old-nonce",
      requestId: randomUUID(),
      pid: 4242,
      version: previous.version,
      url: `http://127.0.0.1:${preferredPort}/#${token}`,
      phase: "requested",
      completed: true,
    });
    const launches = [];
    let nextPid = 50000;
    backend.isAlive = pid => pid >= 50000 && pid < nextPid;
    backend.fetchRequest = async () => ({ ok: true, json: async () => ({ current: launches.at(-1).version, desktopProtocolVersion: 1 }) });
    backend.stop = async () => {};
    backend.spawnProcess = (_node, args, options) => {
      const targetLauncher = args[0];
      const version = targetLauncher === candidateRuntime.launcher ? "9.1.0" : "9.0.0";
      const restartPort = options.env.PI_WEBAPP_RESTART_PORT;
      const pid = nextPid++;
      launches.push({ version, restartPort, pid });
      const child = fakeChild(pid);
      if (version === "9.1.0" && restartPort === preferredPort) {
        const message = mode === "bind-failure" ? `端口 ${preferredPort} 已被占用（EADDRINUSE）` : "candidate crashed during startup";
        queueMicrotask(() => { child.emit("message", { type: "error", message }); child.emit("exit", 1); });
      } else {
        const url = `http://127.0.0.1:${restartPort ?? "43299"}/#${token}`;
        const state = { pid, nonce: `nonce-${pid}`, version, bridgeVersion: 1, desktopProtocolVersion: 1, url };
        writeFileSync(backend.statePath, JSON.stringify(state), { mode: 0o600 });
        queueMicrotask(() => child.emit("message", { type: "ready", pid, url }));
      }
      return child;
    };

    const started = await backend.connect();
    const candidateLaunches = launches.filter(entry => entry.version === "9.1.0");
    if (mode === "crash") {
      assert.equal(candidateLaunches.length, 1, "broken candidate must not be launched a second time without preferredUrl");
      assert.equal(started.version, "9.0.0");
      assert.equal(await readFile(desktopUpdatePath(backend.agentDir), "utf8"), previousBytes);
      assert.ok((await readFailedVersions(backend.agentDir)).some(entry => entry.version === "9.1.0"));
    } else {
      assert.equal(candidateLaunches.length, 2, "bind failure must retry candidate once on a fresh port");
      assert.equal(candidateLaunches[0].restartPort, preferredPort);
      assert.equal(candidateLaunches[1].restartPort, undefined);
      assert.equal(started.version, "9.1.0");
      assert.equal((await readUpgradeTransaction(backend.agentDir))?.phase, "committed");
    }
  });
});
