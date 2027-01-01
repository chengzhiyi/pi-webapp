import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readCandidate } from "../../shared/release/upgrade-transaction.mjs";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import type { BridgeEvent } from "../../src/contracts/bridge-contract.ts";
import { startBridge } from "../../src/server/transport/bridge.ts";
import { SelfUpdater } from "../../src/server/updates/self-update.ts";
import { emptyHosted } from "../helpers/empty-hosted.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

async function startEventStream(origin: string, token: string) {
  const controller = new AbortController();
  const events: BridgeEvent[] = [];
  const res = await fetch(`${origin}/api/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) events.push(parseBridgeEvent(JSON.parse(line)));
          newline = buffer.indexOf("\n");
        }
      }
    } catch {
      // Aborted during test teardown.
    }
  })();
  return {
    events,
    async waitFor(predicate: (event: BridgeEvent) => boolean, timeoutMs = 6_000): Promise<BridgeEvent> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for SSE event; saw: ${JSON.stringify(events.map(e => e.type))}`);
    },
    async close() {
      controller.abort();
      await pump;
    },
  };
}

test("GET /api/update returns cached status without live check() while ?refresh=1 invokes check()", async () => {
  const { host } = terminalHost();
  let checks = 0;
  let statuses = 0;
  host.selfUpdate = {
    async status() {
      statuses++;
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, stage: "ready", stagedVersion: "0.2.0" };
    },
    async check() {
      checks++;
      return { current: "0.1.0", latest: "0.3.0", available: true, canRestart: true, stage: "idle" };
    },
    async runningVersion() { return "0.1.0"; },
    async prepare() { return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart() {},
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
  try {
    const cachedRes = await fetch(`${url.origin}/api/update`, { headers });
    assert.equal(cachedRes.status, 200);
    const cachedBody = await cachedRes.json();
    assert.equal(cachedBody.stage, "ready");
    assert.equal(cachedBody.stagedVersion, "0.2.0");
    assert.equal(checks, 0);
    assert.equal(statuses, 1);

    const refreshRes = await fetch(`${url.origin}/api/update?refresh=1`, { headers });
    assert.equal(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.equal(refreshBody.latest, "0.3.0");
    assert.equal(checks, 1);
  } finally {
    await bridge.close();
  }
});

test("POST /api/update ignores sessionId mismatch (tab switch immunity) and passive read-only plugin routes", async () => {
  const { host } = terminalHost();
  let restarted = 0;
  let preparedCalls = 0;
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.2.0" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { preparedCalls++; return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart() { restarted++; },
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
  try {
    const passiveRead = fetch(`${url.origin}/api/workspace/files/status`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "terminal-a" }),
    });
    const updateRes = await fetch(`${url.origin}/api/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "stale-other-tab", channel: "stable", version: "0.2.0" }),
    });
    const readRes = await passiveRead;
    assert.equal(readRes.status, 200);
    assert.equal(updateRes.status, 202);
    const body = await updateRes.json();
    assert.equal(body.accepted, true);
    assert.equal(body.status, "restarting");
    assert.equal(body.version, "0.2.0");
    assert.equal(restarted, 1);
    assert.equal(preparedCalls, 1);
  } finally {
    await bridge.close();
  }
});

test("hard blockers schedule update (canForce=false even with force=true) and auto-restart after 2s idle debounce", async () => {
  const { host } = terminalHost();
  const baseSnapshot = host.snapshot();
  let idle = false;
  let busyWorkspaces: string[] = [];
  let activeJobs = false;
  let restarted = 0;
  let releaseAction!: () => void;
  let actionStarted!: () => void;
  const actionEntered = new Promise<void>(resolve => { actionStarted = resolve; });
  const actionGate = new Promise<void>(resolve => { releaseAction = resolve; });
  let releaseLogin!: () => void;
  host.snapshot = () => ({ ...baseSnapshot, idle });
  host.busyGitWorkspaces = () => busyWorkspaces;
  host.hosted = { ...emptyHosted, hasActiveJobs: () => activeJobs };
  host.invokePluginAction = async () => { actionStarted(); await actionGate; return { ok: true }; };
  host.providers = async () => [{ id: "demo", name: "Demo", configured: false, storedCredential: false, methods: ["api_key"] }];
  host.loginProvider = async () => { await new Promise<void>(resolve => { releaseLogin = resolve; }); };
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.2.0" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart() { restarted++; },
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (path: string, extra = {}) => fetch(`${url.origin}${path}`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a", ...extra }) });
  const stream = await startEventStream(url.origin, token);
  try {
    // 1. Active chat
    const chatRes = await post("/api/update", { force: true });
    assert.equal(chatRes.status, 202);
    const chatBody = await chatRes.json();
    assert.equal(chatBody.accepted, true);
    assert.equal(chatBody.status, "scheduled");
    assert.equal(chatBody.version, "0.2.0");
    assert.equal(chatBody.canForce, false);
    assert.ok(chatBody.blockers.some((b: { kind: string }) => b.kind === "chat"));
    assert.equal(restarted, 0);

    // 2. Background git workspace chat
    idle = true;
    busyWorkspaces = ["/bg-chat"];
    const bgBody = await (await post("/api/update", { force: true })).json();
    assert.equal(bgBody.status, "scheduled");
    assert.equal(bgBody.canForce, false);
    assert.ok(bgBody.blockers.some((b: { kind: string }) => b.kind === "chat"));
    busyWorkspaces = [];

    // 3. Active workflow job
    activeJobs = true;
    const jobBody = await (await post("/api/update", { force: true })).json();
    assert.equal(jobBody.status, "scheduled");
    assert.equal(jobBody.canForce, false);
    assert.ok(jobBody.blockers.some((b: { kind: string }) => b.kind === "workflow_job"));
    activeJobs = false;

    // 4. Active login
    const loginRes = await post("/api/provider/login", { providerId: "demo", method: "api_key" });
    assert.equal(loginRes.status, 202);
    const loginBody = await (await post("/api/update", { force: true })).json();
    assert.equal(loginBody.status, "scheduled");
    assert.equal(loginBody.canForce, false);
    assert.ok(loginBody.blockers.some((b: { kind: string }) => b.kind === "login"));
    releaseLogin?.();
    await new Promise(resolve => setTimeout(resolve, 30));

    // 5. Mutating plugin write (coordinateStart)
    const pluginAction = post("/api/plugin-action", { pluginId: "ext-plugin", action: "write" });
    await actionEntered;
    const writeBody = await (await post("/api/update", { force: true })).json();
    assert.equal(writeBody.status, "scheduled");
    assert.equal(writeBody.canForce, false);
    assert.ok(writeBody.blockers.some((b: { kind: string }) => b.kind === "plugin_write"));
    releaseAction();
    assert.equal((await pluginAction).status, 200);

    // Wait for 2s idle debounce to fire automatically and emit SSE update_state stage="restarting".
    const restartEvent = await stream.waitFor(e => e.type === "update_state" && e.status.stage === "restarting", 5_000);
    assert.equal(restartEvent.type, "update_state");
    assert.equal(restarted, 1);
  } finally {
    releaseAction?.();
    releaseLogin?.();
    await stream.close();
    await bridge.close();
  }
});

test("idle/busy oscillation during 2s debounce aborts auto-restart and keeps stage scheduled", async () => {
  const { host } = terminalHost();
  const baseSnapshot = host.snapshot();
  let idle = false;
  let restarted = 0;
  host.snapshot = () => ({ ...baseSnapshot, idle });
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.2.0" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart() { restarted++; },
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  try {
    const res = await fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a" }) });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).status, "scheduled");

    // Go idle for ~1s (< 2s debounce), then start a new chat turn before debounce finishes.
    idle = true;
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.equal(restarted, 0);
    idle = false;
    await new Promise(resolve => setTimeout(resolve, 1_500));
    assert.equal(restarted, 0, "auto-restart must abort when a new chat starts during the 2s debounce");
    const status = await (await fetch(`${url.origin}/api/update`, { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(status.stage, "scheduled");
    assert.equal(status.scheduled?.version, "0.2.0");
  } finally {
    await bridge.close();
  }
});

test("terminal-only blocker returns scheduled canForce=true; retrying with force=true releases terminals and restarts", async () => {
  const { host } = terminalHost();
  let restarted = 0;
  let preparedCalls = 0;
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.2.0" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { preparedCalls++; return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart() { restarted++; },
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (path: string, extra = {}) => fetch(`${url.origin}${path}`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a", ...extra }) });
  try {
    const id = randomUUID();
    assert.equal((await post("/api/terminal/create", { id, cols: 80, rows: 24 })).status, 201);
    const first = await post("/api/update");
    assert.equal(first.status, 202);
    const firstBody = await first.json();
    assert.equal(firstBody.accepted, true);
    assert.equal(firstBody.status, "scheduled");
    assert.equal(firstBody.canForce, true);
    assert.ok(firstBody.blockers.every((b: { kind: string }) => b.kind === "terminal"));
    assert.equal(restarted, 0);
    assert.equal(preparedCalls, 0);

    const forced = await post("/api/update", { force: true });
    assert.equal(forced.status, 202);
    const forcedBody = await forced.json();
    assert.equal(forcedBody.accepted, true);
    assert.equal(forcedBody.status, "restarting");
    assert.equal(forcedBody.version, "0.2.0");
    assert.equal(restarted, 1);
  } finally {
    await bridge.close();
  }
});

test("cancel scope=schedule preserves candidate.json and ready stage; channel switch clears active schedule", async t => {
  const root = await mkdtemp(join(tmpdir(), "update-schedule-cancel-"));
  const packageRoot = join(root, "current");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.0" }));
  t.after(() => rm(root, { recursive: true, force: true }));

  const updater = new SelfUpdater({
    agentDir: root,
    packageRoot,
    launcherNonce: "fixture",
    desktopManaged: false,
    runNpm: async args => {
      if (args[0] === "view") return args.includes("dist-tags") ? JSON.stringify({ latest: "0.2.0", alpha: "0.3.0-alpha.1" }) : JSON.stringify("0.2.0");
      const prefix = args[args.indexOf("--prefix") + 1]!;
      const installed = join(prefix, "node_modules", "pi-webapp");
      await Promise.all(["bin", "dist", "web/dist"].map(dir => mkdir(join(installed, dir), { recursive: true })));
      await writeFile(join(installed, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.2.0" }));
      for (const file of ["bin/pi-webapp.mjs", "dist/extension.js", "web/dist/index.html"]) await writeFile(join(installed, file), "fixture");
      return "";
    },
  });
  await updater.prepare();
  const stagedCandidate = await readCandidate(root);
  assert.ok(stagedCandidate);

  const { host } = terminalHost();
  const baseSnapshot = host.snapshot();
  host.snapshot = () => ({ ...baseSnapshot, idle: false });
  host.selfUpdate = updater;
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (path: string, extra = {}) => fetch(`${url.origin}${path}`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a", ...extra }) });
  const stream = await startEventStream(url.origin, token);
  try {
    const sched1 = await (await post("/api/update", { channel: "stable", version: "0.2.0" })).json();
    assert.equal(sched1.status, "scheduled");
    assert.equal((await readCandidate(root))?.id, stagedCandidate.id);

    const cancelRes = await post("/api/update/cancel", { scope: "schedule" });
    assert.equal(cancelRes.status, 200);
    const afterCancel = await (await fetch(`${url.origin}/api/update`, { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(afterCancel.stage, "ready");
    assert.equal(afterCancel.scheduled, undefined);
    assert.equal((await readCandidate(root))?.id, stagedCandidate.id, "scope=schedule must preserve candidate.json");

    // Re-schedule and switch channel; schedule must clear and emit update_state without scheduled.
    const sched2 = await (await post("/api/update", { channel: "stable", version: "0.2.0" })).json();
    assert.equal(sched2.status, "scheduled");
    const channelRes = await post("/api/update/channel", { channel: "alpha" });
    assert.equal(channelRes.status, 200);
    const clearedEvent = await stream.waitFor(e => e.type === "update_state" && e.status.channel === "alpha" && e.status.scheduled === undefined, 2_000);
    assert.equal(clearedEvent.type, "update_state");
    const afterSwitch = await (await fetch(`${url.origin}/api/update`, { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(afterSwitch.scheduled, undefined);
    assert.notEqual(afterSwitch.stage, "scheduled");
    assert.equal(await readCandidate(root), null);
  } finally {
    await stream.close();
    await bridge.close();
  }
});

test("un-staged manual POST /api/update coalesces with background staging and returns 202 status=staging without error", async t => {
  const root = await mkdtemp(join(tmpdir(), "update-coalesce-"));
  const packageRoot = join(root, "current");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.0" }));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  let releaseInstall!: () => void;
  let installEntered!: () => void;
  let restartDone!: () => void;
  let installCount = 0;
  let restarted = 0;
  const installStarted = new Promise<void>(resolve => { installEntered = resolve; });
  const installGate = new Promise<void>(resolve => { releaseInstall = resolve; });
  const restartCompleted = new Promise<void>(resolve => { restartDone = resolve; });

  const updater = new SelfUpdater({
    agentDir: root,
    packageRoot,
    launcherNonce: "fixture",
    desktopManaged: false,
    runNpm: async args => {
      if (args[0] === "view") return JSON.stringify("0.2.0");
      installCount++;
      installEntered();
      await installGate;
      const prefix = args[args.indexOf("--prefix") + 1]!;
      const installed = join(prefix, "node_modules", "pi-webapp");
      await Promise.all(["bin", "dist", "web/dist"].map(dir => mkdir(join(installed, dir), { recursive: true })));
      await writeFile(join(installed, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.2.0" }));
      for (const file of ["bin/pi-webapp.mjs", "dist/extension.js", "web/dist/index.html"]) await writeFile(join(installed, file), "fixture");
      return "";
    },
  });
  // Intercept requestRestart so test does not touch launcher.restart expectation beyond verifying handoff.
  const origRequestRestart = updater.requestRestart.bind(updater);
  updater.requestRestart = async (prepared, opts) => {
    restarted++;
    try {
      await origRequestRestart(prepared, opts);
    } finally {
      restartDone();
    }
  };

  const { host } = terminalHost();
  host.selfUpdate = updater;
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  const stream = await startEventStream(url.origin, token);
  try {
    // Background staging starts first.
    const bgStaging = updater.prepare({ channel: "stable", version: "0.2.0" });
    await installStarted;

    // Manual Settings click arrives while background staging is in flight: coalesces cleanly.
    const manualRes = await fetch(`${url.origin}/api/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "terminal-a", channel: "stable", version: "0.2.0" }),
    });
    assert.equal(manualRes.status, 202);
    const manualBody = await manualRes.json();
    assert.equal(manualBody.accepted, true);
    assert.equal(manualBody.status, "staging");
    assert.equal(installCount, 1, "must coalesce with active background staging");

    releaseInstall();
    await bgStaging;
    await stream.waitFor(e => e.type === "update_state" && e.status.stage === "restarting", 3_000);
    await restartCompleted;
    assert.equal(restarted, 1);
    assert.equal(installCount, 1);
  } finally {
    releaseInstall?.();
    updater.stopBackgroundStaging();
    await stream.close();
    await bridge.close();
  }
});

test("channel preferences require authentication, same origin, a current session and a known channel", async () => {
  const { host } = terminalHost();
  let channel = "stable"; let saved = 0;
  host.selfUpdate = {
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true }; },
    async runningVersion() { return "0.1.0"; },
    async setChannel(value) { channel = value; saved++; return { channel: value }; },
    async prepare() { throw new Error("must not install"); }, async requestRestart() {},
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (body: unknown, extra = {}) => fetch(`${url.origin}/api/update/channel`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ sessionId: "terminal-a", channel: "alpha" }, { Authorization: "Bearer invalid" })).status, 401);
    assert.equal((await post({ sessionId: "terminal-a", channel: "alpha" }, { Origin: "https://example.com" })).status, 403);
    assert.equal((await post({ sessionId: "stale", channel: "alpha" })).status, 409);
    assert.equal((await post({ sessionId: "terminal-a", channel: "beta" })).status, 400);
    assert.equal(saved, 0);
    assert.equal((await post({ sessionId: "terminal-a", channel: "alpha" })).status, 200);
    assert.equal(channel, "alpha"); assert.equal(saved, 1);
  } finally { await bridge.close(); }
});

test("download cancellation is available through authenticated same-session HTTP while current chat remains usable", async () => {
  const { host } = terminalHost(); let started!: () => void, rejectDownload!: (error: Error) => void, cancelled = 0;
  const began = new Promise<void>(resolve => { started = resolve; });
  const download = new Promise<void>((_resolve, reject) => { rejectDownload = reject; });
  host.selfUpdate = {
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { started(); await download; throw new Error("unexpected completion"); },
    async requestRestart() { assert.fail("cancelled download cannot restart"); },
    async cancel() { cancelled++; rejectDownload(new Error("download cancelled")); },
  };
  const bridge = await startBridge(host, webRoot), url = new URL(bridge.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (path: string, body: Record<string, unknown> = { sessionId: "terminal-a" }, override = {}) => fetch(url.origin + path, { method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(body) });
  try {
    const update = await post("/api/update");
    assert.equal(update.status, 202);
    assert.equal((await update.json()).status, "staging");
    await began;
    assert.equal((await post("/api/update/cancel", undefined, { Authorization: "Bearer invalid" })).status, 401);
    assert.equal((await post("/api/update/cancel", { sessionId: "stale" })).status, 409);
    assert.equal((await post("/api/update/cancel", undefined, { Origin: "https://other.invalid" })).status, 403);
    assert.equal((await post("/api/update/cancel")).status, 200); assert.equal(cancelled, 1);
    assert.equal((await post("/api/model", { sessionId: "terminal-a", provider: "example", id: "model" })).status, 202);
  } finally { rejectDownload(new Error("cleanup")); await bridge.close(); }
});

test("chat becoming busy during download schedules update and emits SSE instead of failing 409", async () => {
  const { host } = terminalHost();
  const baseSnapshot = host.snapshot();
  let idle = true;
  host.snapshot = () => ({ ...baseSnapshot, idle });
  let prepared = 0; let restarted = 0;
  let downloading!: () => void;
  let release!: () => void;
  const downloadStarted = new Promise<void>(resolve => { downloading = resolve; });
  const download = new Promise<void>(resolve => { release = resolve; });
  host.selfUpdate = {
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() {
      prepared++;
      if (prepared === 1) { downloading(); await download; }
      return { version: "0.2.0", launcher: "/prepared" };
    },
    async requestRestart() { restarted++; },
  };
  const captured: unknown[] = [];
  const { NodeTelemetry } = await import("../../src/platform/telemetry/telemetry.ts");
  const telemetry = new NodeTelemetry({
    env: { PI_WEB_TELEMETRY_ENABLED: "true" },
    target: { hubUrl: "https://hub.example.test", deviceToken: "tok" },
    monitor: false,
    transport: async (events) => { captured.push(...events); return true; },
  });
  const bridge = await startBridge(host, webRoot, telemetry);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (path: string, extra = {}) => fetch(`${url.origin}${path}`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a", ...extra }) });
  const stream = await startEventStream(url.origin, token);
  try {
    const first = await post("/api/update");
    assert.equal(first.status, 202);
    assert.equal((await first.json()).status, "staging");
    await downloadStarted;
    // Simulate user starting a chat turn while the update package is downloading.
    idle = false;
    release();
    const scheduled = await stream.waitFor(e => e.type === "update_state" && e.status.stage === "scheduled", 2_000);
    assert.equal(scheduled.type, "update_state");
    assert.equal(scheduled.status.scheduled?.canForce, false);
    assert.equal(restarted, 0);
    await telemetry.flush();
    assert.equal(captured.length, 0);

    // Once the chat finishes, retrying reuses the prepared update immediately and restarts cleanly.
    idle = true;
    const retry = await post("/api/update");
    assert.equal(retry.status, 202);
    const retryBody = await retry.json();
    assert.equal(retryBody.status, "restarting");
    assert.equal(restarted, 1);
    assert.equal(prepared, 1, "retry must reuse the prepared update without calling prepare() again");
  } finally {
    release();
    await stream.close();
    await telemetry.close();
    await bridge.close();
  }
});

test("bridge.publish preserves active scheduled view when background update_state arrives", async () => {
  const { host } = terminalHost();
  const baseSnapshot = host.snapshot();
  host.snapshot = () => ({ ...baseSnapshot, idle: false });
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.2.0" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart() {},
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  const stream = await startEventStream(url.origin, token);
  try {
    const res = await fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a" }) });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).status, "scheduled");

    bridge.publish({
      type: "update_state",
      status: { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.2.0", lastCheckedAt: "2026-12-31T00:00:00.000Z" },
    });
    const ev = await stream.waitFor(e => e.type === "update_state" && e.status.lastCheckedAt === "2026-12-31T00:00:00.000Z", 2_000);
    assert.equal(ev.type, "update_state");
    assert.equal(ev.status.stage, "scheduled");
    assert.equal(ev.status.scheduled?.version, "0.2.0");
    assert.equal(ev.status.scheduled?.canForce, false);
  } finally {
    await stream.close();
    await bridge.close();
  }
});

test("force=true sent under a hard blocker does not auto-release terminals after hard blocker clears", async () => {
  const { host } = terminalHost();
  const baseSnapshot = host.snapshot();
  let idle = false;
  let releasePrepare!: () => void;
  let prepareEntered!: () => void;
  let restarted = 0;
  const prepareStarted = new Promise<void>(resolve => { prepareEntered = resolve; });
  const prepareGate = new Promise<void>(resolve => { releasePrepare = resolve; });
  host.snapshot = () => ({ ...baseSnapshot, idle });
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "idle" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { prepareEntered(); await prepareGate; return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart() { restarted++; },
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (path: string, extra = {}) => fetch(`${url.origin}${path}`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a", ...extra }) });
  const stream = await startEventStream(url.origin, token);
  try {
    const id = randomUUID();
    assert.equal((await post("/api/terminal/create", { id, cols: 80, rows: 24 })).status, 201);

    // Send force=true while hard blocker (active chat) AND terminal are both present.
    const res = await post("/api/update", { channel: "stable", version: "0.2.0", force: true });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.status, "scheduled");
    assert.equal(body.canForce, false);
    await prepareStarted;

    // Hard blocker clears while the terminal stays open; prepare completes.
    idle = true;
    releasePrepare();

    const terminalWait = await stream.waitFor(
      e => e.type === "update_state"
        && e.status.stage === "scheduled"
        && e.status.scheduled?.canForce === true
        && e.status.scheduled.blockers.every(b => b.kind === "terminal"),
      2_000,
    );
    assert.equal(terminalWait.type, "update_state");
    assert.equal(restarted, 0, "force=true from a hard-blocked request must never auto-release terminals");
  } finally {
    releasePrepare?.();
    await stream.close();
    await bridge.close();
  }
});

test("view_barrier replaces prior blockers with canForce=true confirmation and pauses auto-retry", async () => {
  const { host } = terminalHost();
  const baseSnapshot = host.snapshot();
  let idle = false;
  let restartCalls = 0;
  let failBarrier = true;
  host.snapshot = () => ({ ...baseSnapshot, idle });
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.2.0" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart(_prepared, options) {
      restartCalls++;
      if (failBarrier && !options?.force) {
        throw Object.assign(new Error("Missing view flush acknowledgement"), { code: "view_barrier" });
      }
    },
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (path: string, extra = {}) => fetch(`${url.origin}${path}`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a", ...extra }) });
  const stream = await startEventStream(url.origin, token);
  try {
    // First schedule under a chat blocker so previousSchedule holds chat (canForce: false).
    const first = await (await post("/api/update", { channel: "stable", version: "0.2.0" })).json();
    assert.equal(first.status, "scheduled");
    assert.equal(first.canForce, false);

    // Become idle and retry immediately (force=false) -> hits view_barrier.
    idle = true;
    const barrierRes = await post("/api/update", { channel: "stable", version: "0.2.0" });
    assert.equal(barrierRes.status, 409);
    const barrierBody = await barrierRes.json();
    assert.equal(barrierBody.reason, "update_confirm_required");
    assert.equal(restartCalls, 1);

    // Verify scheduled state was unconditionally replaced with confirmation blocker (canForce: true).
    const status = await (await fetch(`${url.origin}/api/update`, { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(status.stage, "scheduled");
    assert.equal(status.scheduled?.canForce, true);
    assert.equal(status.scheduled?.blockers.length, 1);
    assert.equal(status.scheduled?.blockers[0]?.kind, "terminal");
    assert.match(status.scheduled?.blockers[0]?.message ?? "", /插件视图未确认保存/);

    // Wait longer than the 2s idle debounce window: auto-retry must stay paused while awaiting confirmation.
    await new Promise(resolve => setTimeout(resolve, 2_400));
    assert.equal(restartCalls, 1, "auto-retry must remain paused while awaiting view_barrier confirmation");

    // Explicit force=true confirms and completes restart.
    failBarrier = false;
    const confirmed = await post("/api/update", { channel: "stable", version: "0.2.0", force: true });
    assert.equal(confirmed.status, 202);
    assert.equal((await confirmed.json()).status, "restarting");
    assert.equal(restartCalls, 2);
  } finally {
    await stream.close();
    await bridge.close();
  }
});

test("non-confirm requestRestart failure clears cachedPrepared so retry re-prepares cleanly", async () => {
  const { host } = terminalHost();
  let prepareCalls = 0;
  let restartCalls = 0;
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.2.0" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() {
      prepareCalls++;
      return { version: "0.2.0", launcher: prepareCalls === 1 ? "/stale" : "/fresh" };
    },
    async requestRestart(prepared) {
      restartCalls++;
      if (prepared.launcher === "/stale") {
        throw new Error("更新候选已过期或被替换，请重新检查更新");
      }
    },
  };
  const bridge = await startBridge(host, webRoot);
  const url = new URL(bridge.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
  const post = (extra = {}) => fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a", channel: "stable", version: "0.2.0", ...extra }) });
  try {
    const first = await post();
    assert.equal(first.status, 400);
    assert.equal(prepareCalls, 1);
    assert.equal(restartCalls, 1);

    const retry = await post();
    assert.equal(retry.status, 202);
    assert.equal((await retry.json()).status, "restarting");
    assert.equal(prepareCalls, 2, "must clear cachedPrepared on non-confirm requestRestart failure and call prepare() again");
    assert.equal(restartCalls, 2);
  } finally {
    await bridge.close();
  }
});

test("unexpected error from deferred performRestart after async staging is captured by telemetry", async () => {
  const { host } = terminalHost();
  let releasePrepare!: () => void;
  let prepareEntered!: () => void;
  const prepareStarted = new Promise<void>(resolve => { prepareEntered = resolve; });
  const prepareGate = new Promise<void>(resolve => { releasePrepare = resolve; });
  host.selfUpdate = {
    async status() {
      return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable", stage: "idle" };
    },
    async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true, channel: "stable" }; },
    async runningVersion() { return "0.1.0"; },
    async prepare() { prepareEntered(); await prepareGate; return { version: "0.2.0", launcher: "/prepared" }; },
    async requestRestart() { throw new Error("unexpected launcher IPC failure"); },
  };
  const captured: Array<{ fields?: Record<string, unknown> }> = [];
  const { NodeTelemetry } = await import("../../src/platform/telemetry/telemetry.ts");
  const telemetry = new NodeTelemetry({
    env: { PI_WEB_TELEMETRY_ENABLED: "true" },
    target: { hubUrl: "https://hub.example.test", deviceToken: "tok" },
    monitor: false,
    transport: async (events) => { captured.push(...(events as Array<{ fields?: Record<string, unknown> }>)); return true; },
  });
  const bridge = await startBridge(host, webRoot, telemetry);
  const url = new URL(bridge.url);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin };
  const stream = await startEventStream(url.origin, token);
  try {
    const res = await fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "terminal-a", channel: "stable", version: "0.2.0" }) });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).status, "staging");
    await prepareStarted;
    releasePrepare();

    await stream.waitFor(e => e.type === "update_state" && e.status.stage === "idle" && e.status.backgroundError === "unexpected launcher IPC failure", 2_000);
    await telemetry.flush();
    assert.equal(captured.length, 1, "unexpected error from deferred performRestart must be captured by telemetry");
  } finally {
    releasePrepare?.();
    await stream.close();
    await telemetry.close();
    await bridge.close();
  }
});
