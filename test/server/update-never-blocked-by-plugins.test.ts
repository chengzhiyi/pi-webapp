import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { HostedPluginManager } from "../../src/server/plugins/hosted/lifecycle/manager.ts";
import { HostedViewCoordinator } from "../../src/server/plugins/hosted/views/views.ts";
import { HostedPluginSupervisor } from "../../src/server/plugins/hosted/runtime/supervisor.ts";
import { HostedStateBroker } from "../../src/server/plugins/hosted/state/state-broker.ts";
import { ServerPluginRegistry } from "../../src/server/plugins/registry/registry.ts";
import { filesPlugin } from "../../src/plugins/builtin/files/server/plugin.ts";
import { gitPlugin } from "../../src/plugins/builtin/git/server/plugin.ts";
import { createHubPlugin } from "../../src/plugins/builtin/hub/server/plugin.ts";
import { SelfUpdater } from "../../src/server/updates/self-update.ts";
import { pairRoot, readPair } from "../../src/server/updates/hosted-pair.ts";
import { integrationFixture, hostedId, integrity } from "../helpers/hosted-integration-fixture.ts";
import type { ServerPlugin } from "../../src/server/plugins/registry/server-plugin.ts";

async function managerWithStuckView(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "update-never-blocked-")), worker = join(root, "worker.js"), packageRoot = join(root, "current");
  await build({ entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname], outfile: worker, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  await Promise.all(["dist", "bin"].map(dir => mkdir(join(packageRoot, dir), { recursive: true })));
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.36", piWebappHostedRuntime: { protocol: 2, runtimeProtocol: 1, pairJournal: 1, ownershipProtocol: 2, capabilities: ["state", "workspace", "legacy", "panels", "messages"] } }));
  await writeFile(join(packageRoot, "dist/hosted-worker.js"), await readFile(worker));
  const archive = integrationFixture("0.1.0", false, ">=0.1.0 <1.0.0");
  let stuck = false;
  const viewBarrier = () => Object.assign(new Error("Missing view flush acknowledgement"), { code: "view_barrier" });
  const manager = new HostedPluginManager({ root: join(root, "hosted"), workerEntry: worker, hostVersion: "0.1.36", packageRoot,
    hooks: () => ({ canSwitch: () => true, freeze: async () => { if (stuck) throw viewBarrier(); }, resume: async () => {}, committed: async () => {} }),
    fetch: (async () => Response.json({ versions: { "0.1.0": archive.release } })) as typeof fetch });
  t.after(async () => { stuck = false; await manager.shutdown(); await rm(root, { recursive: true, force: true }); });
  await manager.installer.installArchive(hostedId, archive.bytes, integrity(archive.bytes), "0.1.0");
  await manager.manage(hostedId, "enable");
  stuck = true;
  return { root, manager };
}

test("an unconfirmed plugin view needs confirmation, never refuses a confirmed update restart", async t => {
  const { manager } = await managerWithStuckView(t);
  await assert.rejects(manager.suspendForRestart(), { code: "view_barrier" });
  assert.equal(manager.tools.length, 1, "unconfirmed: the plugin keeps running");
  const resume = await manager.suspendForRestart(true);
  assert.equal(manager.tools.length, 0, "confirmed: the worker stops and the restart proceeds");
  await resume(); assert.equal(manager.tools.length, 1, "a failed restart still gets the plugin back");
});

test("corrupt pair and update journals are quarantined with bytes retained, never brick the updater", async t => {
  const root = await mkdtemp(join(tmpdir(), "update-quarantine-")); t.after(() => rm(root, { recursive: true, force: true }));
  const storage = join(root, "hosted"); await mkdir(pairRoot(storage), { recursive: true });
  await writeFile(join(pairRoot(storage), "intent.json"), "{not json");
  assert.equal(await readPair(storage), null);
  assert.deepEqual((await readdir(pairRoot(storage))).filter(name => name.startsWith("intent.json.corrupt-")).length, 1);

  const packageRoot = join(root, "current"); await mkdir(join(root, "pi-web"), { recursive: true }); await mkdir(packageRoot);
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.36" }));
  await writeFile(join(root, "pi-web/update-transaction.json"), JSON.stringify({ schema: 9, phase: "mystery" }));
  const updater = new SelfUpdater({ agentDir: root, packageRoot, launcherNonce: "fixture", runNpm: async () => JSON.stringify("0.1.37") });
  const status = await updater.check();
  assert.equal(status.available, true); assert.equal(status.recovery, undefined);
  const retained = (await readdir(join(root, "pi-web"))).find(name => name.startsWith("update-transaction.json.corrupt-"))!;
  assert.deepEqual(JSON.parse(await readFile(join(root, "pi-web", retained), "utf8")), { schema: 9, phase: "mystery" });
});

test("a failed update records its actual cause, not only a generic download failure", async t => {
  const root = await mkdtemp(join(tmpdir(), "update-failure-cause-")); t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current"); await mkdir(packageRoot);
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.36" }));
  const updater = new SelfUpdater({ agentDir: root, packageRoot, launcherNonce: "fixture", desktopManaged: false, runNpm: async args => {
    if (args[0] === "view") return JSON.stringify("0.1.37");
    throw new Error("Host pair selection pending (0.1.36, selected): restart selected host");
  } });
  await assert.rejects(updater.prepare(), /Host pair selection pending/);
  const transaction = JSON.parse(await readFile(join(root, "pi-web/update-transaction.json"), "utf8"));
  assert.equal(transaction.phase, "failed");
  assert.match(transaction.message, /下载或验证失败：Host pair selection pending \(0\.1\.36, selected\)/);
});

test("open terminals are a confirmation, released only after the user confirms", async () => {
  let open = 2, released = 0;
  const terminal = { metadata: { id: "terminal" }, routes: [], handle: async () => {},
    restartBlocker: () => open ? `有 ${open} 个终端正在运行，升级会关闭它们` : null,
    releaseForRestart: async () => { released++; open = 0; } } as unknown as ServerPlugin;
  const registry = new ServerPluginRegistry([terminal], { enabled: () => true } as never);
  assert.equal(registry.restartBlocker(), null, "terminals are never a hard block");
  assert.deepEqual(registry.restartConfirmations(), ["有 2 个终端正在运行，升级会关闭它们"]);
  await registry.releaseForRestart();
  assert.equal(released, 1); assert.deepEqual(registry.restartConfirmations(), []);
});

test("in-flight passive/read-only plugin routes never block update restarts while mutating routes still do", async () => {
  let markStatusStarted!: () => void;
  let releaseStatus!: () => void;
  let releaseWrite!: () => void;
  const statusStarted = new Promise<void>(resolve => { markStatusStarted = resolve; });
  const statusDone = new Promise<void>(resolve => { releaseStatus = resolve; });
  const writeDone = new Promise<void>(resolve => { releaseWrite = resolve; });
  const plugin = {
    metadata: { id: "sample" },
    routes: ["/api/sample/status", "/api/sample/write"],
    nonBlockingRoutes: ["/api/sample/status"],
    async handle(context: { path: string }) {
      if (context.path === "/api/sample/status") { markStatusStarted(); await statusDone; return; }
      await writeDone;
    },
  } as unknown as ServerPlugin;
  const registry = new ServerPluginRegistry([plugin], { enabled: () => true } as never);
  const ctx = (path: string) => ({
    path, body: { sessionId: "s1" }, res: {} as never,
    snapshot: () => ({} as never), busyWorkspaces: () => [], json: () => {},
  });

  const pendingStatus = registry.dispatch(ctx("/api/sample/status"));
  await statusStarted;
  assert.equal(registry.restartBlocker(), null, "passive status route must not hard-block update restarts");
  await assert.rejects(
    registry.toggle("sample", false, "rev", () => {}),
    /插件操作正在进行，请等待完成/,
    "toggling the same plugin still waits for its in-flight request",
  );
  releaseStatus();
  await pendingStatus;

  const pendingWrite = registry.dispatch(ctx("/api/sample/write"));
  assert.equal(registry.restartBlocker(), "插件操作正在进行，请完成后再升级", "mutating route must still block update restarts until done");
  releaseWrite();
  await pendingWrite;
  assert.equal(registry.restartBlocker(), null);
});

test("builtin hub, files, and git plugins mark passive read routes as non-blocking while keeping write routes blocking", () => {
  const hub = createHubPlugin();
  assert.ok(hub.nonBlockingRoutes?.includes("/api/hub/status"), "hub status polling must not block updates");
  assert.ok(!hub.nonBlockingRoutes?.includes("/api/hub/logout"), "hub mutations must remain blocking");
  assert.ok(!hub.nonBlockingRoutes?.includes("/api/hub/capability-toggle"), "hub capability toggles must remain blocking");

  assert.ok(filesPlugin.nonBlockingRoutes?.includes("/api/workspace/files/list"));
  assert.ok(filesPlugin.nonBlockingRoutes?.includes("/api/workspace/files/preview"));
  assert.ok(filesPlugin.nonBlockingRoutes?.includes("/api/workspace/files/status"));
  assert.ok(filesPlugin.nonBlockingRoutes?.includes("/api/workspace/files/search"));
  assert.ok(!filesPlugin.nonBlockingRoutes?.includes("/api/workspace/files/write"), "file writes must remain blocking");

  assert.ok(gitPlugin.nonBlockingRoutes?.includes("/api/workspace/git/status"));
  assert.ok(gitPlugin.nonBlockingRoutes?.includes("/api/workspace/git/diff"));
  assert.ok(gitPlugin.nonBlockingRoutes?.includes("/api/workspace/git/control"));
  assert.ok(!gitPlugin.nonBlockingRoutes?.includes("/api/workspace/git/write"), "git writes must remain blocking");
});

test("freezeForAppUpdate prunes stale clean views, moves stale dirty views to recovery, and bounds live view flush waits", async () => {
  const scope = { ownerId: "owner", workspaceId: "ws", sessionId: "s1" };
  const registerView = async (coordinator: HostedViewCoordinator, mountId: string, dirty: boolean) => {
    const reg = await coordinator.handle({ pluginId: hostedId, sessionId: "s1", generation: 1, mountId, operation: "register", kind: "editor" }, scope);
    const view = { pluginId: hostedId, sessionId: "s1", generation: 1, mountId, viewToken: reg.viewToken };
    await coordinator.handle({ ...view, operation: "change", dirty, busy: false }, scope);
    return view;
  };

  // Stale disconnected clean + dirty authoring views: zero wait.
  const staleCoord = new HostedViewCoordinator(hostedId, 1, 20_000, 15_000, 120_000);
  const cleanView = await registerView(staleCoord, "stale-clean", false);
  const dirtyView = await registerView(staleCoord, "stale-dirty", true);
  const startedAt = Date.now();
  const staleSummary = await staleCoord.freezeForAppUpdate({ staleGraceMs: 15_000, freezeMs: 200, now: startedAt + 20_000 });
  assert.ok(Date.now() - startedAt < 100, "stale cleanup must not wait for freezeMs");
  assert.equal(staleSummary.prunedClean, 1);
  assert.equal(staleSummary.recovered.length, 1);
  assert.equal(staleSummary.timedOut.length, 0);
  assert.equal(staleCoord.hasRetainedViews(), true);
  assert.equal(staleCoord.hasRetainedViews("owner"), true);
  assert.equal((await staleCoord.handle({ ...cleanView, operation: "status" }, scope)).recovery?.state, "retired");
  assert.equal((await staleCoord.handle({ ...dirtyView, operation: "status" }, scope)).recovery?.state, "retained");
  staleCoord.dispose();

  // Live connected view that ignores freeze times out after freezeMs, moves to recoveries, and resolves.
  const ignoredCoord = new HostedViewCoordinator(hostedId, 1, 20_000, 15_000, 120_000);
  const ignoredView = await registerView(ignoredCoord, "live-ignored", true);
  const ignoredPoll = ignoredCoord.handle({ ...ignoredView, operation: "poll", after: 0 }, scope);
  const ignoreStart = Date.now();
  const ignoredSummary = await ignoredCoord.freezeForAppUpdate({ staleGraceMs: 15_000, freezeMs: 200 });
  const ignoreElapsed = Date.now() - ignoreStart;
  await ignoredPoll;
  assert.ok(ignoreElapsed >= 150 && ignoreElapsed < 1_000, `expected bounded timeout around 200ms, got ${ignoreElapsed}ms`);
  assert.equal(ignoredSummary.prunedClean, 0);
  assert.equal(ignoredSummary.recovered.length, 0);
  assert.equal(ignoredSummary.timedOut.length, 1);
  assert.equal(ignoredCoord.hasRetainedViews(), true);
  assert.equal((await ignoredCoord.handle({ ...ignoredView, operation: "status" }, scope)).recovery?.state, "retained");
  ignoredCoord.dispose();

  // Live connected view that flushes cleanly within freezeMs succeeds with empty recovered/timedOut.
  const flushedCoord = new HostedViewCoordinator(hostedId, 1, 20_000, 15_000, 120_000);
  const flushedView = await registerView(flushedCoord, "live-flushed", true);
  const flushedPoll = flushedCoord.handle({ ...flushedView, operation: "poll", after: 0 }, scope);
  const freezing = flushedCoord.freezeForAppUpdate({ staleGraceMs: 15_000, freezeMs: 1_000 });
  const commands = (await flushedPoll).commands;
  const freezeCmd = commands.find(cmd => cmd.type === "freeze");
  assert.ok(freezeCmd);
  await flushedCoord.handle({ ...flushedView, operation: "ack", commandId: freezeCmd.id, ok: true }, scope);
  const flushedSummary = await freezing;
  assert.equal(flushedSummary.prunedClean, 0);
  assert.equal(flushedSummary.recovered.length, 0);
  assert.equal(flushedSummary.timedOut.length, 0);
  assert.equal(flushedCoord.hasRetainedViews(), false);
  await flushedCoord.resume();
  flushedCoord.dispose();
});

test("normal coordinator.freeze preserves strict view_barrier rejection and 120s stale window without 15s dirty eviction", async () => {
  const scope = { ownerId: "owner", workspaceId: "ws", sessionId: "s1" };
  const coordinator = new HostedViewCoordinator(hostedId, 1, 20_000, 80);
  const reg = await coordinator.handle({ pluginId: hostedId, sessionId: "s1", generation: 1, mountId: "doc", operation: "register", kind: "editor" }, scope);
  const view = { pluginId: hostedId, sessionId: "s1", generation: 1, mountId: "doc", viewToken: reg.viewToken };
  await coordinator.handle({ ...view, operation: "change", dirty: true, busy: false }, scope);

  const pendingAfter20s = coordinator.pendingViews("owner", Date.now() + 20_000);
  assert.equal(pendingAfter20s.length, 1, "dirty view must remain registered during normal editing");
  assert.equal(pendingAfter20s[0]!.stale, false, "default staleMs must remain 120_000ms during normal editing");
  assert.equal(coordinator.hasRetainedViews(), false);

  coordinator.allowImmediateReopen(true);
  await assert.rejects(coordinator.freeze(), { code: "view_barrier" });
  coordinator.dispose();
});

test("manager.suspendForRestart honors mode=app_update for stuck views while mode=strict still rejects", async t => {
  const { manager } = await managerWithStuckView(t);
  await assert.rejects(manager.suspendForRestart(false, { mode: "strict", workerDrainMs: 150 }), { code: "view_barrier" });
  assert.equal(manager.tools.length, 1, "strict mode keeps the plugin running");

  const start = Date.now();
  const resume = await manager.suspendForRestart(false, { mode: "app_update", workerDrainMs: 150 });
  assert.ok(Date.now() - start < 1_000, "app_update drain must finish promptly despite stuck view");
  assert.equal(manager.tools.length, 0);
  await resume();
  assert.equal(manager.tools.length, 1);
});

test("manager.suspendForRestart honors mode=app_update for wedged worker tool calls while mode=strict still rejects drain_pending", async t => {
  const root = await mkdtemp(join(tmpdir(), "update-wedged-worker-"));
  const worker = join(root, "worker.js");
  const packageRoot = join(root, "current");
  await build({ entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname], outfile: worker, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  await Promise.all(["dist", "bin"].map(dir => mkdir(join(packageRoot, dir), { recursive: true })));
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.36", piWebappHostedRuntime: { protocol: 2, runtimeProtocol: 1, pairJournal: 1, ownershipProtocol: 2, capabilities: ["state", "workspace", "legacy", "panels", "messages"] } }));
  await writeFile(join(packageRoot, "dist/hosted-worker.js"), await readFile(worker));

  const archive = integrationFixture("0.1.0", false, ">=0.1.0 <1.0.0");
  const manager = new HostedPluginManager({
    root: join(root, "hosted"),
    workerEntry: worker,
    hostVersion: "0.1.36",
    packageRoot,
    hooks: () => ({ canSwitch: () => true, freeze: async () => {}, resume: async () => {}, committed: async () => {} }),
  });
  await manager.installer.installArchive(hostedId, archive.bytes, integrity(archive.bytes), "0.1.0");
  const basePkg = await manager.installer.load(hostedId, "0.1.0");
  const wedgedRoot = join(root, "wedged-pkg");
  await cp(basePkg.root, wedgedRoot, { recursive: true });
  const wedgedRuntime = `export const createRuntime=()=>({describe:()=>({tools:[]}),health:()=>({ok:true,schema:1}),invoke:request=>request.action==="hang"?new Promise(()=>{}):({ok:true}),dispose:()=>{}});`;
  await writeFile(join(wedgedRoot, "dist/runtime.js"), wedgedRuntime);
  const resources = JSON.parse(await readFile(join(wedgedRoot, "dist/resources.json"), "utf8"));
  Object.assign(resources.files.find((file: { path: string }) => file.path === "dist/runtime.js"), {
    bytes: Buffer.byteLength(wedgedRuntime),
    sha256: createHash("sha256").update(wedgedRuntime).digest("hex"),
  });
  await writeFile(join(wedgedRoot, "dist/resources.json"), JSON.stringify(resources));
  const { validateHostedPackage } = await import("../../src/server/plugins/hosted/state/resources.ts");
  const wedgedPkg = await validateHostedPackage(wedgedRoot, hostedId);

  const broker = new HostedStateBroker(join(root, "supervisor-data"), hostedId);
  const supervisor = new HostedPluginSupervisor(broker, worker);
  t.after(async () => {
    await supervisor.suspendForRestart(100, true, { mode: "app_update" }).catch(() => {});
    await supervisor.shutdown(100).catch(() => {});
    await manager.shutdown().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await supervisor.replace(wedgedPkg);
  const inFlight = supervisor.invoke({ requestId: "wedged-1", scope: { cwd: root, sessionId: "s1", workspaceId: "ws" }, kind: "action", action: "hang", input: {} });
  inFlight.catch(() => {});

  // Ensure the request has been dispatched and is in flight.
  await new Promise(resolve => setTimeout(resolve, 25));

  await assert.rejects(supervisor.suspendForRestart(150, false, { mode: "strict" }), { code: "drain_pending" });
  assert.equal(supervisor.phase, "active", "strict mode retains the running worker");

  // Also test through HostedPluginManager with a wedged worker attached via internal supervisor map.
  const managerInternal = manager as unknown as { supervisors: Map<string, HostedPluginSupervisor> };
  managerInternal.supervisors.set(hostedId, supervisor);

  const start = Date.now();
  const resume = await manager.suspendForRestart(false, { mode: "app_update", workerDrainMs: 150 });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1_000, `app_update drain must finish in <1s even with wedged worker, got ${elapsed}ms`);
  assert.equal(supervisor.phase, "disabled");
  await assert.rejects(inFlight, { code: "worker_exited" });

  await resume();
  assert.equal(supervisor.phase, "active");
  assert.deepEqual(await supervisor.invoke({ requestId: "after-resume", scope: { cwd: root, sessionId: "s1", workspaceId: "ws" }, kind: "action", action: "ok", input: {} }), { ok: true });
});

test("freezeForAppUpdate treats live views whose long-poll just returned after >15s as live, not stale", async t => {
  let fakeNow = 1_000_000;
  t.mock.method(Date, "now", () => fakeNow);

  const scope = { ownerId: "owner", workspaceId: "ws", sessionId: "s1" };
  const coordinator = new HostedViewCoordinator(hostedId, 1, 60, 15_000, 120_000);
  t.after(() => coordinator.dispose());

  const registerView = async (mountId: string, dirty: boolean) => {
    const reg = await coordinator.handle({ pluginId: hostedId, sessionId: "s1", generation: 1, mountId, operation: "register", kind: "editor" }, scope);
    const view = { pluginId: hostedId, sessionId: "s1", generation: 1, mountId, viewToken: reg.viewToken };
    await coordinator.handle({ ...view, operation: "change", dirty, busy: false }, scope);
    return view;
  };

  // Case 1: long-poll expires via setTimeout after >15s; client is in its reconnect gap.
  const cleanView = await registerView("reconnecting-clean", false);
  const dirtyView = await registerView("reconnecting-dirty", true);
  const cleanPoll = coordinator.handle({ ...cleanView, operation: "poll", after: 0 }, scope);
  const dirtyPoll = coordinator.handle({ ...dirtyView, operation: "poll", after: 0 }, scope);
  fakeNow = 1_020_000;
  assert.deepEqual((await cleanPoll).commands, []);
  assert.deepEqual((await dirtyPoll).commands, []);

  // 50ms reconnect gap after the 20s long-poll returned.
  fakeNow = 1_020_050;
  const freezing = coordinator.freezeForAppUpdate({ staleGraceMs: 15_000, freezeMs: 500, now: fakeNow });
  const cleanNext = await coordinator.handle({ ...cleanView, operation: "poll", after: 0, immediate: true }, scope);
  const dirtyNext = await coordinator.handle({ ...dirtyView, operation: "poll", after: 0, immediate: true }, scope);
  const cleanFreeze = cleanNext.commands.find(cmd => cmd.type === "freeze");
  const dirtyFreeze = dirtyNext.commands.find(cmd => cmd.type === "freeze");
  assert.ok(cleanFreeze, "clean live view must receive freeze instead of being retired as stale");
  assert.ok(dirtyFreeze, "dirty live view must receive freeze instead of being evicted as stale");
  await coordinator.handle({ ...cleanView, operation: "ack", commandId: cleanFreeze.id, ok: true }, scope);
  await coordinator.handle({ ...dirtyView, operation: "ack", commandId: dirtyFreeze.id, ok: true }, scope);
  const summary = await freezing;
  assert.equal(summary.prunedClean, 0);
  assert.equal(summary.recovered.length, 0);
  assert.equal(summary.timedOut.length, 0);
  assert.equal(coordinator.hasRetainedViews(), false);

  // Case 2: long-poll woken by enqueue() after >15s refreshes seenAt as well.
  await coordinator.resume();
  const wokenPoll = coordinator.handle({ ...dirtyView, operation: "poll", after: dirtyFreeze.id }, scope);
  // Drain the resume command that was already queued, then wait on a fresh long-poll.
  await wokenPoll;
  const resumeSeen = (await coordinator.handle({ ...dirtyView, operation: "poll", after: 0, immediate: true }, scope)).commands.at(-1)!.id;
  fakeNow = 1_040_000;
  await coordinator.handle({ ...dirtyView, operation: "change", dirty: true, busy: false }, scope);
  const freshPoll = coordinator.handle({ ...dirtyView, operation: "poll", after: resumeSeen }, scope);
  fakeNow = 1_060_000;
  await coordinator.resume();
  const woken = await freshPoll;
  assert.ok(woken.commands.some(cmd => cmd.type === "resume"));
  // Clean view is now genuinely disconnected past staleGraceMs (last seen at 1_020_050),
  // whereas dirtyView was just woken at 1_060_000 and must get its freeze attempt (timedOut, not recovered).
  fakeNow = 1_060_050;
  const second = await coordinator.freezeForAppUpdate({ staleGraceMs: 15_000, freezeMs: 120, now: fakeNow });
  assert.equal(second.prunedClean, 1);
  assert.equal(second.recovered.length, 0);
  assert.equal(second.timedOut.length, 1);
  assert.deepEqual(second.timedOut, ["editor:reconnecting-dirty"]);
});
