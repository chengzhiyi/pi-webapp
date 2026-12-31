import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { HostedStateBroker } from "../../src/server/plugins/hosted/state/state-broker.ts";
import { readPair } from "../../src/server/updates/hosted-pair.ts";
import { SelfUpdater } from "../../src/server/updates/self-update.ts";
import { readCandidate } from "../../shared/release/upgrade-transaction.mjs";
import { startBridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { acquireStorageOwnership } from "../../src/server/plugins/hosted/state/storage.ts";
import { terminalHost } from "../helpers/terminal-host.ts";
import { hostedId as id, integrationFixture, integrity } from "../helpers/hosted-integration-fixture.ts";

const contract = { protocol: 2, runtimeProtocol: 1, pairJournal: 1, ownershipProtocol: 2, capabilities: ["state", "workspace", "legacy", "panels", "messages"] };
async function hostPackage(root: string, version: string, worker: Buffer) {
  for (const dir of ["bin", "dist", "web/dist"]) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-webapp", version, piWebappHostedRuntime: contract }));
  await writeFile(join(root, "dist/hosted-worker.js"), worker);
  for (const file of ["bin/pi-webapp.mjs", "dist/extension.js", "web/dist/index.html"]) await writeFile(join(root, file), "synthetic host; never executed");
}
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "hosted-restart-")), storage = join(root, "hosted"), oldHost = join(root, "old");
  const workerEntry = join(root, "worker.mjs");
  await build({ entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname], outfile: workerEntry, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  const worker = await readFile(workerEntry); await hostPackage(oldHost, "0.1.32", worker);
  const plugin = integrationFixture("0.1.1");
  let registry = 0;
  const options = { root: storage, hostVersion: "0.1.32", packageRoot: oldHost, workerEntry, ownerId: "owner",
    resolveSession: (sessionId: string) => sessionId === "terminal-a" ? { sessionId, cwd: root, workspaceId: "workspace" } : null,
    fetch: (async () => { registry++; return Response.json({ versions: { "0.1.1": plugin.release } }); }) as typeof fetch };
  const integration = new HostedPluginIntegration(options);
  await integration.start();
  await integration.manager.installer.installArchive(id, plugin.bytes, integrity(plugin.bytes), "0.1.1");
  await integration.manage({ pluginId: id, operation: "enable" });
  const broker = new HostedStateBroker(join(storage, "data"), id);
  t.after(async () => { await integration.shutdown(); await rm(root, { recursive: true, force: true }); });
  return { root, storage, oldHost, worker, options, integration, broker, registry: () => registry };
}

for (const rejectFirst of [false, true]) test(`paired HTTP update reversibly drains views before restart marker${rejectFirst ? "; rejected flush retries exact selection" : ""}`, { timeout: 30000 }, async t => {
  const f = await fixture(t), { host } = terminalHost(f.root);
  let installs = 0;
  const updater = new SelfUpdater({ agentDir: f.root, packageRoot: f.oldHost, launcherNonce: "test-nonce", desktopManaged: false,
    beforeRestart: () => f.integration.prepareRestart(),
    runNpm: async args => {
      if (args[0] === "view") return '"0.1.33"';
      installs++;
      await hostPackage(join(args[args.indexOf("--prefix") + 1]!, "node_modules/pi-webapp"), "0.1.33", f.worker);
      return "";
    } });
  host.selfUpdate = updater; host.hosted = f.integration.handlers;
  const bridge = await startBridge(host, new URL("../../web/dist", import.meta.url).pathname,
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), { pluginSettingsFile: join(f.root, "preferences.json") });
  t.after(() => bridge.close());
  const url = new URL(bridge.url), headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const post = (path: string, body: unknown, overrides = {}) => fetch(url.origin + "/api/" + path, { method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body) });
  const before = await f.broker.active(), generation = before!.generation;
  const identity = { pluginId: id, sessionId: "terminal-a", generation, mountId: "drawing" };
  const registration = await post("hosted-plugins/views", { ...identity, operation: "register", kind: "editor" });
  const view = { ...identity, viewToken: (await registration.json()).viewToken };
  await post("hosted-plugins/views", { ...view, operation: "change", dirty: true, busy: false });
  const action = { ...view, input: {}, action: "sync" };
  const marker = join(f.root, "pi-web/launcher.restart"), lock = join(f.broker.root, "runtime.lock");
  const lockBefore = await readFile(lock);
  let cursor = 0;
  for (let attempt = 0; attempt < (rejectFirst ? 2 : 1); attempt++) {
    const update = post("update", { sessionId: "terminal-a" });
    // PollMany must remain usable even while the updater fences ordinary mutations.
    let freeze: { id: number; type: string } | undefined;
    for (let n = 0; n < 200 && !freeze; n++) {
      const reply = await post("hosted-plugins/views", { operation: "pollMany", views: [{ ...view, operation: "poll", after: cursor }] });
      assert.equal(reply.status, 200);
      freeze = (await reply.json()).replies[0].reply.commands.find((command: { type: string; id: number }) => command.type === "freeze" && command.id > cursor);
      if (!freeze) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(freeze, "shutdown must begin while HTTP checkpoint transport remains live"); cursor = freeze.id;
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    assert.deepEqual(await readFile(lock), lockBefore, "ownership is not released before flushing");
    assert.equal((await post("hosted-plugins/manage", { pluginId: id, operation: "disable" })).status, 409);
    assert.equal((await post("hosted-plugins/views", { ...identity, mountId: "new", operation: "register", kind: "editor" })).status, 409);
    assert.equal((await post("hosted-plugins/views", { ...view, operation: "discard", confirmation: "discard-unconfirmed-edits" })).status, 409);
    assert.equal((await post("hosted-plugins/views", { ...view, operation: "change", dirty: true, busy: false })).status, 200);
    assert.equal((await post("hosted-plugins/action", { ...action, action: "save", checkpointOnly: false, draining: false })).status, 409);
    assert.equal((await post("hosted-plugins/action", { ...action, viewToken: "forged" })).status, 409);
    assert.equal((await post("hosted-plugins/action", { ...action, sessionId: "forged" })).status, 403);
    assert.equal((await post("hosted-plugins/action", action, { Authorization: "Bearer invalid" })).status, 401);
    assert.equal((await post("hosted-plugins/action", action, { Origin: "https://other.invalid" })).status, 403);
    assert.equal((await post("hosted-plugins/action", action)).status, 200);
    const reject = rejectFirst && attempt === 0;
    assert.equal((await post("hosted-plugins/views", { ...view, operation: "ack", commandId: freeze.id, ok: !reject, ...(reject ? { error: "test flush refused" } : {}) })).status, 200);
    const result = await update;
    assert.equal(result.status, 202);
    const body = await result.json();
    assert.equal(body.accepted, true);
    if (reject) {
      assert.equal(body.status, "staging");
      // A refused flush is never a hard refusal: staging transitions to scheduled confirmation and retry reuses the download.
      let status: { stage?: string; scheduled?: { canForce?: boolean; blockers?: Array<{ message: string }> } } | undefined;
      for (let n = 0; n < 200; n++) {
        const res = await fetch(url.origin + "/api/update", { headers });
        assert.equal(res.status, 200);
        status = await res.json();
        if (status?.stage === "scheduled") break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(status?.stage, "scheduled");
      assert.equal(status?.scheduled?.canForce, true);
      assert.match(status?.scheduled?.blockers?.[0]?.message ?? "", /插件视图未确认保存/);
      await assert.rejects(readFile(marker), { code: "ENOENT" });
      assert.deepEqual(await readFile(lock), lockBefore);
      assert.equal(f.integration.adapter.isFrozen, false);
      assert.equal((await post("hosted-plugins/action", { ...action, action: "list" })).status, 200);
      assert.equal((await readCandidate(f.root))?.version, "0.1.33", "the validated candidate is kept for the retry");
      await assert.rejects(updater.prepare({ version: "0.1.34", channel: "stable" }), /目标或偏好已变化/);
    } else {
      assert.equal(body.status, attempt === 0 ? "staging" : "restarting");
      // Wait for async staging + requestRestart() to finish writing the durable restart marker.
      let written = false;
      for (let n = 0; n < 200; n++) {
        try { await readFile(marker); written = true; break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      assert.ok(written, "requestRestart must write launcher.restart after view drain completes");
    }
  }
  assert.equal(installs, 1, "retry must reuse the retained candidate, never download again");
  await (await acquireStorageOwnership(f.broker.root, "runtime"))();
  assert.deepEqual(await f.broker.active(), before, "shutdown preserves enabled intent, active generation and stateRef");
  const restart = JSON.parse(await readFile(marker, "utf8")); assert.equal(restart.nonce, "test-nonce");
  await f.integration.shutdown(); // session_shutdown after pre-restart drain is idempotent.
  const candidate = (await readCandidate(f.root))!;
  assert.equal(restart.candidate, candidate.id);
  const next = new HostedPluginIntegration({ ...f.options, hostVersion: "0.1.33", packageRoot: candidate.packageRoot });
  try {
    await next.start();
    assert.equal((await next.inventory()).plugins[0]!.phase, "active");
    assert.equal(await readPair(f.storage), null, "the host never writes a host-pair journal");
  } finally { await next.shutdown(); }
});

test("an unaccepted restart restores the hosted runtime even if resetting the update journal fails", async t => {
  const f = await fixture(t);
  const marker = join(f.root, "pi-web", "launcher.restart"), lock = join(f.broker.root, "runtime.lock");
  const before = await f.broker.active();
  let resumes = 0;
  const updater = new SelfUpdater({ agentDir: f.root, packageRoot: f.oldHost, launcherNonce: "test-nonce", desktopManaged: false,
    beforeRestart: async () => {
      const resume = await f.integration.prepareRestart();
      await assert.rejects(readFile(lock), { code: "ENOENT" });
      return async () => { resumes++; await resume(); };
    },
    runNpm: async args => {
      if (args[0] === "view") return '"0.1.33"';
      await hostPackage(join(args[args.indexOf("--prefix") + 1]!, "node_modules/pi-webapp"), "0.1.33", f.worker);
      return "";
    } });
  const prepared = await updater.prepare();
  const candidate = await readCandidate(f.root);
  assert.ok(candidate);
  const conflictingMarker = JSON.stringify({ nonce: "test-nonce", candidate: "different-candidate" });
  await writeFile(marker, conflictingMarker);

  const journal = updater as unknown as { record(transaction: { phase: string }): Promise<void> };
  const record = journal.record.bind(journal), writeFailure = new Error("injected prepared journal write failure");
  const writes = t.mock.method(journal, "record", async (transaction: { phase: string }) => {
    if (transaction.phase === "prepared") throw writeFailure;
    await record(transaction);
  });
  const log = t.mock.method(console, "error", (..._args: unknown[]) => {});
  await assert.rejects(updater.requestRestart(prepared), error => {
    assert.equal(resumes, 1, "the restart lease must be resumed before reporting failure");
    assert.match((error as Error).message, /EEXIST/);
    assert.equal((error as NodeJS.ErrnoException).code, "EEXIST");
    return true;
  });
  assert.deepEqual(writes.mock.calls.map(call => call.arguments[0].phase), ["restart-requested", "prepared"]);
  assert.ok(log.mock.calls.some(call => call.arguments.includes(writeFailure)), "the journal error remains visible");
  assert.equal(f.integration.adapter.isFrozen, false);
  assert.equal((await f.integration.inventory()).plugins[0]!.phase, "active");
  await assert.rejects(acquireStorageOwnership(f.broker.root, "runtime"), /Another host owns/);
  assert.deepEqual(await f.broker.active(), before);
  assert.equal(await readFile(marker, "utf8"), conflictingMarker);
  assert.deepEqual(await readCandidate(f.root), candidate);
});

test("a startup ownership error stays on the plugin card, never fences updates and never reclaims a dead PID lock", async t => {
  const f = await fixture(t), nextHost = join(f.root, "next");
  await hostPackage(nextHost, "0.1.33", f.worker);
  await f.integration.shutdown();
  const lock = join(f.broker.root, "runtime.lock"), bytes = '{"pid":2147483647,"ownerId":"abandoned-test-owner"}';
  await writeFile(lock, bytes);
  const before = await f.broker.active(), registry = f.registry();
  const next = new HostedPluginIntegration({ ...f.options, hostVersion: "0.1.33", packageRoot: nextHost });
  try {
    await next.start();
    const card = (await next.inventory()).plugins[0]!;
    assert.equal(card.phase, "disabled"); assert.equal(card.errorCode, "runtime_owned");
    assert.match(card.error!, /Another host owns.*offline hosted-recovery/s);
    assert.equal(await readPair(f.storage), null, "plugin errors never enter host-update state");
    assert.equal(f.registry(), registry, "startup reconciliation must not overwrite the error with a registry check");
    assert.equal(await readFile(lock, "utf8"), bytes);
    assert.deepEqual(await f.broker.active(), before);
    // The host update path stays open; only this plugin is unavailable.
    const updater = new SelfUpdater({ agentDir: f.root, packageRoot: nextHost, launcherNonce: "next-nonce", desktopManaged: false,
      pluginWarnings: version => next.hostUpdateWarnings(version), runNpm: async args => {
        if (args[0] === "view") return '"0.1.34"';
        await hostPackage(join(args[args.indexOf("--prefix") + 1]!, "node_modules/pi-webapp"), "0.1.34", f.worker); return "";
      } });
    await updater.requestRestart(await updater.prepare());
  } finally { await next.shutdown(); }
  assert.equal(createHash("sha256").update(await readFile(lock)).digest("hex"), createHash("sha256").update(bytes).digest("hex"));
});

test("integration prepareRestart(false, 'app_update') moves unacknowledged views to recovery with warning and restores on resume", async t => {
  const f = await fixture(t);
  const before = await f.broker.active();
  const generation = before!.generation;
  const identity = { pluginId: id, sessionId: "terminal-a", generation, mountId: "zombie-editor" };
  const reg = await f.integration.handlers.views({ ...identity, operation: "register", kind: "editor" }) as { viewToken: string };
  const view = { ...identity, viewToken: reg.viewToken };
  await f.integration.handlers.views({ ...view, operation: "change", dirty: true, busy: false });

  // Active long poll makes the view look connected, yet it never sends an ack for "freeze".
  const poll = f.integration.handlers.views({ ...view, operation: "poll", after: 0 }) as Promise<{ commands: Array<{ id: number; type: string }> }>;
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); });

  const start = Date.now();
  const resume = await f.integration.prepareRestart(false, "app_update");
  const elapsed = Date.now() - start;
  const polled = await poll;
  assert.ok(polled.commands.some(cmd => cmd.type === "freeze"), "live view must receive a freeze attempt first");
  assert.ok(elapsed >= 2_500 && elapsed < 6_000, `app_update freeze must be bounded near 3_000ms, got ${elapsed}ms`);
  assert.ok(warnings.some(msg => msg.includes("app_update") && msg.includes("zombie-editor")), "must log a non-blocking warning");
  assert.equal(f.integration.manager.tools.length, 0, "worker stops cleanly despite unacknowledged view");
  assert.equal((await f.integration.handlers.views({ ...view, operation: "status" }) as { recovery?: { state: string } }).recovery?.state, "retained");

  await resume();
  assert.equal(f.integration.adapter.isFrozen, false);
  assert.equal(f.integration.manager.tools.length, 1, "resume restores worker even after app_update timeout");
  assert.equal((await f.integration.handlers.views({ ...view, operation: "status" }) as { recovery?: { state: string } }).recovery?.state, "retained", "timed-out view stays in recovery after resume");
});
