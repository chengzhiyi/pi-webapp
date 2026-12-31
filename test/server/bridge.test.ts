import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { startBridge } from "../../src/server/transport/bridge.ts";
import { EventSubscribers } from "../../src/server/transport/event-subscribers.ts";
import { applySessionSnapshotPatch } from "../../src/contracts/session-patch.ts";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";
import {
  WORKSPACE_REGISTRY_LOCKED_MESSAGE,
  WorkspaceRegistry,
  WorkspaceRegistryLockedError,
} from "../../src/server/workspaces/workspaces.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import type { DiagnosticEventPayload } from "../../src/contracts/telemetry.ts";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

function fixture(): SessionView {
  return {
    schemaVersion: 1,
    sessionId: "session-a",
    cwd: "/tmp/pi-project",
    name: "当前会话",
    model: "example/model",
    thinkingLevel: "medium",
    thinkingLevels: ["off", "medium"],
    idle: true,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  };
}

const capabilities = {
  workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
  async addWorkspace() {},
  async selectWorkspace() {},
  async newSessionInWorkspace() {},
  async removeWorkspace() {},
  async selectSession() {},
  models: () => [{ provider: "example", id: "model", name: "Example model" }],
  async setModel() {},
  async setThinkingLevel() {},
  config: () => ({ projectTrusted: true, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
  async updateConfig() { return this.config(); },
};

test('message delivery validates modes, auth, session identity and pending approval gates', async () => {
  let idle = false, reviewing = false;
  const deliveries: unknown[] = [];
  const bridge = await startBridge({ ...capabilities,
    snapshot: () => ({ ...fixture(), idle, interactions: reviewing ? [{ requestId: 'review', sessionId: 'session-a', pluginId: 'plan', kind: 'review', data: {} }] : [] }),
    send(_id, _text, _images, _correlation, delivery) { deliveries.push(delivery); }, abort() {}, async newSession() {},
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, 'Content-Type': 'application/json', Origin: url.origin };
    const request = (body: object, selectedHeaders = headers) => fetch(`${url.origin}/api/message`, { method: 'POST', headers: selectedHeaders, body: JSON.stringify({ sessionId: 'session-a', text: 'More instructions', ...body }) });
    assert.equal((await request({ delivery: 'steer' }, { ...headers, Authorization: 'Bearer invalid' })).status, 401);
    assert.equal((await request({ delivery: 'followUp' }, { ...headers, Origin: 'https://example.com' })).status, 403);
    assert.equal((await request({ sessionId: 'session-b', delivery: 'followUp' })).status, 409);
    for (const delivery of ['immediate', '', null, {}, 1]) assert.equal((await request({ delivery })).status, 400);
    assert.equal((await request({})).status, 409);
    assert.equal((await request({ delivery: 'steer', text: '/new' })).status, 409);
    reviewing = true;
    for (const delivery of ['steer', 'followUp']) assert.equal((await request({ delivery })).status, 409);
    idle = true;
    assert.equal((await request({})).status, 409);
    reviewing = false;
    assert.equal((await request({ delivery: 'followUp' })).status, 202, 'explicit delivery survives a run settling just before submit');
    idle = false;
    assert.equal((await request({ delivery: 'steer' })).status, 202);
    assert.deepEqual(deliveries, ['followUp', 'steer']);
    idle = true;
    assert.equal((await request({})).status, 202, 'ordinary idle sends stay compatible');
  } finally { await bridge.close(); }
});

test('abort awaits the host and reports asynchronous cancellation errors', async () => {
  let fail = true;
  let settled = false;
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, async newSession() {},
    async abort() { await new Promise(resolve => setImmediate(resolve)); if (fail) throw new Error('Pause failed'); settled = true; },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, 'Content-Type': 'application/json', Origin: url.origin };
    const request = () => fetch(`${url.origin}/api/abort`, { method: 'POST', headers, body: JSON.stringify({ sessionId: 'session-a' }) });
    const rejected = await request();
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, 'Pause failed');
    fail = false;
    assert.equal((await request()).status, 202);
    assert.equal(settled, true);
  } finally { await bridge.close(); }
});

test('resume is an authenticated control action that never calls the user-message sender', async () => {
  let paused = true, idle = true, reviewing = false, fail = false, resumes = 0;
  let correlation: { operationId?: string; requestId?: string } | undefined;
  const bridge = await startBridge({ ...capabilities,
    snapshot: () => ({ ...fixture(), idle, paused, interactions: reviewing ? [{ requestId: 'review', sessionId: 'session-a', pluginId: 'plan', kind: 'review', data: {} }] : [] }),
    send() { throw new Error('Resume must not send a user message'); }, abort() {}, async newSession() {},
    async resume(_sessionId, received) { if (fail) throw new Error('Resume failed'); correlation = received; resumes++; idle = false; },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, 'Content-Type': 'application/json', Origin: url.origin };
    const request = (sessionId = 'session-a', selectedHeaders = headers) => fetch(`${url.origin}/api/resume`, { method: 'POST', headers: selectedHeaders, body: JSON.stringify({ sessionId }) });
    assert.equal((await request('session-a', { ...headers, Authorization: 'Bearer invalid' })).status, 401);
    assert.equal((await request('session-a', { ...headers, Origin: 'https://example.com' })).status, 403);
    assert.equal((await request('session-b')).status, 409);
    paused = false;
    assert.equal((await request()).status, 409);
    paused = true; reviewing = true;
    assert.equal((await request()).status, 409);
    reviewing = false; fail = true;
    const failed = await request();
    assert.equal(failed.status, 400);
    assert.equal((await failed.json()).error, 'Resume failed');
    fail = false;
    const accepted = await request();
    assert.equal(accepted.status, 202);
    assert.equal(correlation?.operationId, accepted.headers.get('X-Operation-ID'));
    assert.equal(correlation?.requestId, accepted.headers.get('X-Request-ID'));
    assert.match(correlation?.operationId ?? '', /^[a-f0-9-]{36}$/);
    assert.equal((await request()).status, 409, 'a repeated click must not start another run');
    assert.equal(resumes, 1);
  } finally { await bridge.close(); }
});

test("telemetry config is authenticated; CSP stays self-only; unexpected request errors carry correlated IDs and browser reports are forwarded", async () => {
  const events: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => { events.push(...batch); return true; },
  });
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() { throw new Error("send failed token=private"); }, abort() {}, async newSession() {} }, webRoot, telemetry);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin, "X-Request-ID": "550e8400-e29b-41d4-a716-446655440000", "X-Operation-ID": "550e8400-e29b-41d4-a716-446655440001" };
    assert.equal((await fetch(`${url.origin}/api/telemetry/config`)).status, 401);
    const config = await fetch(`${url.origin}/api/telemetry/config`, { headers });
    const configJson = await config.json();
    assert.equal(configJson.enabled, true);
    assert.equal(configJson.dsn, undefined);
    assert.match(config.headers.get("content-security-policy")!, /connect-src 'self';/);
    const response = await fetch(`${url.origin}/api/message`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", text: "private prompt" }) });
    assert.equal(response.status, 400);
    const error = await response.json();
    assert.equal(error.requestId, headers["X-Request-ID"]);
    assert.equal(error.operationId, headers["X-Operation-ID"]);
    assert.match(error.errorId, /^[a-f0-9]{32}$/);
    assert.equal(error.errorCode, "unexpected_error");
    const invalid = await fetch(`${url.origin}/api/message`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", text: "" }) });
    assert.equal((await invalid.json()).errorCode, "validation_error");
    const reportResp = await fetch(`${url.origin}/api/telemetry/report`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        error_name: "TypeError",
        error_message: "boom at /Users/alice/secret.ts",
        stage: "global",
        diagnostic: { prompt: "must-strip", route: "/api/session" },
      }),
    });
    assert.equal(reportResp.status, 202);
    assert.equal((await reportResp.json()).accepted, true);
    assert.equal((await fetch(`${url.origin}/assets/app.js.map`)).status, 404);
    await telemetry.flush();
  } finally { await bridge.close(); }
  assert.equal(events.length, 2);
  assert.equal(events[0]?.diagnostic.operationId, "550e8400-e29b-41d4-a716-446655440001");
  assert.equal(events[1]?.side, "browser");
  assert.ok(!JSON.stringify(events).includes("private prompt"));
  assert.ok(!JSON.stringify(events).includes("/Users/alice"));
  assert.ok(!JSON.stringify(events).includes("must-strip"));
});

test("directory validation returns validation_error without diagnostic events; filesystem failures remain reported", async () => {
  const events: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => { events.push(...batch); return true; },
  });
  const directory = await mkdtemp(join(tmpdir(), "pi-directory-validation-"));
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {} }, webRoot, telemetry);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const request = (route: string, body: object) => fetch(`${url.origin}${route}`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", ...body }) });
    for (const [route, body, message] of [
      ["/api/directory/list", { path: "." }, "目录路径必须是绝对路径"],
      ["/api/directory/create", { path: ".", name: "child" }, "父目录路径必须是绝对路径"],
      ["/api/directory/create", { path: directory, name: "../child" }, "文件夹名称无效"],
    ] as const) {
      const response = await request(route, body);
      assert.equal(response.status, 400);
      const error = await response.json();
      assert.equal(error.error, message);
      assert.equal(error.errorCode, "validation_error");
      assert.equal(error.errorId, undefined);
    }
    await telemetry.flush();
    assert.equal(events.length, 0);
    const failure = await request("/api/directory/list", { path: join(directory, "missing") });
    assert.equal(failure.status, 400);
    const error = await failure.json();
    assert.equal(error.errorCode, "unexpected_error");
    assert.match(error.errorId, /^[a-f0-9]{32}$/);
    await telemetry.flush();
  } finally { await bridge.close(); await rm(directory, { recursive: true, force: true }); }
  assert.equal(events.length, 1);
  assert.equal(events[0]?.diagnostic.route, "/api/directory/list");
});

test("workspace add path validation returns validation_error without diagnostic events; filesystem failures remain reported", async () => {
  const events: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => { events.push(...batch); return true; },
  });
  const directory = await mkdtemp(join(tmpdir(), "pi-workspace-validation-"));
  const filePath = join(directory, "not-a-directory.txt");
  await writeFile(filePath, "plain file");
  const registry = new WorkspaceRegistry(join(directory, "workspaces.json"));
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send() {},
    abort() {},
    async newSession() {},
    async addWorkspace(path, create) { await registry.add(path, create); },
  }, webRoot, telemetry);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const request = (body: object) => fetch(`${url.origin}/api/workspace/add`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", ...body }) });
    for (const [body, message] of [
      [{ path: ".", create: false }, "请输入完整的目录路径"],
      [{ path: "relative/workspace", create: false }, "请输入完整的目录路径"],
      [{ path: `${directory}\0invalid`, create: false }, "请输入完整的目录路径"],
      [{ path: filePath, create: false }, "路径不是目录"],
    ] as const) {
      const response = await request(body);
      assert.equal(response.status, 400);
      const error = await response.json();
      assert.equal(error.error, message);
      assert.equal(error.errorCode, "validation_error");
      assert.equal(error.errorId, undefined);
    }
    await telemetry.flush();
    assert.equal(events.length, 0);
    const failure = await request({ path: join(directory, "missing"), create: false });
    assert.equal(failure.status, 400);
    const error = await failure.json();
    assert.equal(error.errorCode, "unexpected_error");
    assert.match(error.errorId, /^[a-f0-9]{32}$/);
    await telemetry.flush();
  } finally { await bridge.close(); await rm(directory, { recursive: true, force: true }); }
  assert.equal(events.length, 1);
  assert.equal(events[0]?.diagnostic.route, "/api/workspace/add");
});

test("plugin execution errors never upload unquoted user input", async () => {
  const events: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => { events.push(...batch); return true; },
  });
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {},
    async invokePluginAction(_sessionId, _pluginId, _action, input) { throw new Error(`Cannot process ${(input as { text: string }).text}`); },
  }, webRoot, telemetry);
  try {
    const url = new URL(bridge.url);
    const response = await fetch(`${url.origin}/api/plugin-action`, { method: "POST",
      headers: { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin },
      body: JSON.stringify({ sessionId: "session-a", pluginId: "example", action: "run", input: { text: "my private unquoted draft" } }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).errorId, /^[a-f0-9]{32}$/);
    await telemetry.flush();
  } finally { await bridge.close(); }
  assert.equal(events.length, 1);
  assert.ok(!JSON.stringify(events).includes("my private unquoted draft"));
});

test("requires the token to read the current session or send a message", async () => {
  const sent: string[] = [];
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send(_sessionId, text) { sent.push(text); },
    abort() {},
    async newSession() {},
  }, webRoot);
  try {
    assert.equal(bridge.protocolVersion, 7);
    const url = new URL(bridge.url);
    const token = url.hash.slice(1);
    const unauthorized = await fetch(`${url.origin}/api/session`);
    assert.equal(unauthorized.status, 401);
    const blockedPost = await fetch(`${url.origin}/api/message`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "session-a", text: "must not send" }),
    });
    assert.equal(blockedPost.status, 401);
    assert.deepEqual(sent, []);

    const snapshot = await fetch(`${url.origin}/api/session`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(snapshot.status, 200);
    assert.match(snapshot.headers.get("content-security-policy") ?? "", /img-src 'self' data: blob:/);
    assert.equal((await snapshot.json()).sessionId, "session-a");
    const accepted = await fetch(`${url.origin}/api/message`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: url.origin },
      body: JSON.stringify({ sessionId: "session-a", text: "hello" }),
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(sent, ["hello"]);
  } finally {
    await bridge.close();
  }
});

test("Web plugin actions require the active authenticated session", async () => {
  const calls: string[] = [];
  const bridge = await startBridge({
    ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {},
    plugins: () => ({ plugins: [{ id: "@example/plan", client: "/plugins/%40example%2Fplan/client.js" }], errors: [] }),
    async invokePluginAction(_sessionId, pluginId, action) { calls.push(`${pluginId}/${action}`); return { enabled: true }; },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const body = (sessionId: string) => JSON.stringify({ sessionId, pluginId: "@example/plan", action: "plan.setMode", input: { enabled: true } });
    assert.equal((await fetch(`${url.origin}/api/plugins`)).status, 401);
    assert.equal((await fetch(`${url.origin}/api/plugin-action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: body("session-a") })).status, 401);
    assert.equal((await fetch(`${url.origin}/api/plugin-action`, { method: "POST", headers, body: body("session-b") })).status, 409);
    assert.deepEqual(calls, []);
    const accepted = await fetch(`${url.origin}/api/plugin-action`, { method: "POST", headers, body: body("session-a") });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { value: { enabled: true } });
    assert.deepEqual(calls, ["@example/plan/plan.setMode"]);
  } finally { await bridge.close(); }
});

test("update endpoints require authorization and restart only after a validated request", async () => {
  let restarts = 0;
  let idle = true;
  const bridge = await startBridge({
    ...capabilities, snapshot: () => ({ ...fixture(), idle }), send() {}, abort() {}, async newSession() {},
    selfUpdate: {
      async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true }; },
      async runningVersion() { return "0.1.0"; },
      async prepare() { return { version: "0.2.0", launcher: "/validated/launcher.mjs" }; },
      async requestRestart() { restarts++; },
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    assert.equal((await fetch(`${url.origin}/api/update`)).status, 401);
    assert.equal((await fetch(`${url.origin}/api/update`, { headers })).status, 200);
    assert.deepEqual(await (await fetch(`${url.origin}/api/update/version`, { headers })).json(), { current: "0.1.0", desktopProtocolVersion: 1 });
    const stale = await fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "other" }) });
    assert.equal(stale.status, 409);
    assert.equal(restarts, 0);
    idle = false;
    const busy = await fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a" }) });
    assert.equal(busy.status, 409);
    idle = true;
    const accepted = await fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a" }) });
    assert.equal(accepted.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(restarts, 1);
  } finally { await bridge.close(); }
});

test("/api/update/version reports 503 io_stalled when version disk read stalls", async () => {
  let activeViews = false;
  const bridge = await startBridge({
    ...capabilities, snapshot: () => ({ ...fixture(), idle: true }), send() {}, abort() {}, async newSession() {},
    hosted: {
      async inventory() { return {}; }, async manage() { return {}; }, async action() { return {}; }, async views() { return {}; }, async asset() { return null; },
      hasActiveViews: () => activeViews,
    },
    selfUpdate: {
      async check() { return { current: "0.1.0", latest: "0.1.0", available: false, canRestart: false }; },
      runningVersion() { return new Promise(() => {}); },
      async prepare() { return { version: "0.1.0", launcher: "/validated/launcher.mjs" }; },
      async requestRestart() {},
    },
  }, webRoot, undefined, { versionCheckTimeoutMs: 40 });
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
    const response = await fetch(`${url.origin}/api/update/version`, { headers });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.code, "io_stalled");
    assert.equal(body.idle, true);
    assert.equal(body.subscriberCount, 0);

    // Active hosted views mark the runtime busy even while chat snapshot is idle.
    activeViews = true;
    const busyResponse = await fetch(`${url.origin}/api/update/version`, { headers });
    assert.equal(busyResponse.status, 503);
    const busyBody = await busyResponse.json();
    assert.equal(busyBody.code, "io_stalled");
    assert.equal(busyBody.idle, false);
  } finally { await bridge.close(); }
});

test("update endpoints fail fast with 503 io_stalled instead of hanging when disk I/O stalls", async () => {
  let prepareCalls = 0;
  let checkCalls = 0;
  let channelCalls = 0;
  let cancelCalls = 0;
  const bridge = await startBridge({
    ...capabilities, snapshot: () => ({ ...fixture(), idle: true }), send() {}, abort() {}, async newSession() {},
    selfUpdate: {
      async check() { checkCalls++; return new Promise(() => {}); },
      runningVersion() { return new Promise(() => {}); },
      async setChannel() { channelCalls++; return { channel: "alpha" }; },
      async cancel() { cancelCalls++; },
      async prepare() { prepareCalls++; return new Promise(() => {}); },
      async requestRestart() {},
    },
  }, webRoot, undefined, { versionCheckTimeoutMs: 40 });
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };

    const getUpdate = await fetch(`${url.origin}/api/update`, { headers });
    assert.equal(getUpdate.status, 503);
    assert.equal((await getUpdate.json()).code, "io_stalled");
    assert.equal(checkCalls, 0);

    const postUpdate = await fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a" }) });
    assert.equal(postUpdate.status, 503);
    const postUpdateBody = await postUpdate.json();
    assert.equal(postUpdateBody.code, "io_stalled");
    assert.match(postUpdateBody.error, /重启 pi-webapp/);
    assert.equal(prepareCalls, 0);

    // Retry must not be permanently locked by a leaked preparingUpdate flag.
    const retryUpdate = await fetch(`${url.origin}/api/update`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a" }) });
    assert.equal(retryUpdate.status, 503);
    assert.equal((await retryUpdate.json()).code, "io_stalled");

    const postChannel = await fetch(`${url.origin}/api/update/channel`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", channel: "alpha" }) });
    assert.equal(postChannel.status, 503);
    assert.equal((await postChannel.json()).code, "io_stalled");
    assert.equal(channelCalls, 0);

    const postCancel = await fetch(`${url.origin}/api/update/cancel`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a" }) });
    assert.equal(postCancel.status, 503);
    assert.equal((await postCancel.json()).code, "io_stalled");
    assert.equal(cancelCalls, 0);
  } finally { await bridge.close(); }
});

test("/api/runtime/activity reports in-memory idle state and subscriber count", async () => {
  let idle = true;
  let busyWorkspaces: string[] = [];
  let activeJobs = false;
  const bridge = await startBridge({
    ...capabilities,
    snapshot: () => ({ ...fixture(), idle }),
    busyGitWorkspaces: () => busyWorkspaces,
    hosted: {
      async inventory() { return {}; }, async manage() { return {}; }, async action() { return {}; }, async views() { return {}; }, async asset() { return null; },
      hasActiveJobs: () => activeJobs,
    },
    send() {}, abort() {}, async newSession() {},
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
    const first = await (await fetch(`${url.origin}/api/runtime/activity`, { headers })).json();
    assert.equal(first.idle, true);
    assert.equal(first.hasActiveHostedJobs, false);
    assert.equal(first.subscriberCount, 0);

    const streamAbort = new AbortController();
    const events = await fetch(`${url.origin}/api/events`, { headers, signal: streamAbort.signal });
    const reader = events.body!.getReader();
    await reader.read();
    const withClient = await (await fetch(`${url.origin}/api/runtime/activity`, { headers })).json();
    assert.equal(withClient.idle, true);
    assert.equal(withClient.subscriberCount, 1);

    activeJobs = true;
    const withActiveJob = await (await fetch(`${url.origin}/api/runtime/activity`, { headers })).json();
    assert.equal(withActiveJob.idle, false);
    assert.equal(withActiveJob.hasActiveHostedJobs, true);
    activeJobs = false;

    busyWorkspaces = ["/tmp/work"];
    const withBusyBg = await (await fetch(`${url.origin}/api/runtime/activity`, { headers })).json();
    assert.equal(withBusyBg.idle, false);
    assert.equal(withBusyBg.busyWorkspaces, 1);

    busyWorkspaces = [];
    idle = false;
    const withBusyChat = await (await fetch(`${url.origin}/api/runtime/activity`, { headers })).json();
    assert.equal(withBusyChat.idle, false);

    streamAbort.abort();
    await reader.cancel().catch(() => {});
  } finally { await bridge.close(); }
});

test("supervised restart preserves the browser port and token", async () => {
  const host = { ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {} };
  const first = await startBridge(host, webRoot);
  const address = new URL(first.url);
  await first.close();
  const beforePort = process.env.PI_WEBAPP_RESTART_PORT;
  const beforeToken = process.env.PI_WEBAPP_RESTART_TOKEN;
  process.env.PI_WEBAPP_RESTART_PORT = address.port;
  process.env.PI_WEBAPP_RESTART_TOKEN = address.hash.slice(1);
  try {
    const restarted = await startBridge(host, webRoot);
    try { assert.equal(restarted.url, first.url); }
    finally { await restarted.close(); }
  } finally {
    if (beforePort === undefined) delete process.env.PI_WEBAPP_RESTART_PORT;
    else process.env.PI_WEBAPP_RESTART_PORT = beforePort;
    if (beforeToken === undefined) delete process.env.PI_WEBAPP_RESTART_TOKEN;
    else process.env.PI_WEBAPP_RESTART_TOKEN = beforeToken;
  }
});

test("serves historical message images only for the active authenticated session", async () => {
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    image(_sessionId, messageId, index) { return messageId === "user-1" && index === 1 ? { data: bytes, mimeType: "image/png" } : null; },
    send() {}, abort() {}, async newSession() {},
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const imageUrl = `${url.origin}/api/image?sessionId=session-a&messageId=user-1&index=1`;
    assert.equal((await fetch(imageUrl)).status, 401);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
    assert.equal((await fetch(imageUrl.replace("session-a", "session-b"), { headers })).status, 409);
    assert.equal((await fetch(imageUrl.replace("index=1", "index=2"), { headers })).status, 404);
    const response = await fetch(imageUrl, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  } finally { await bridge.close(); }
});

test("lists Pi commands and compacts only the active authenticated session", async () => {
  const compacted: string[] = [];
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    commands: () => [{ name: "skill:review", description: "Review code" }],
    compact(sessionId) { if (sessionId !== "session-a") throw new Error("会话已切换"); compacted.push(sessionId); },
    send() {}, abort() {}, async newSession() {},
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    assert.equal((await fetch(`${url.origin}/api/commands`)).status, 401);
    const commands = await fetch(`${url.origin}/api/commands`, { headers });
    assert.deepEqual(await commands.json(), [{ name: "skill:review", description: "Review code" }]);
    const stale = await fetch(`${url.origin}/api/compact`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-b" }) });
    assert.equal(stale.status, 409);
    const accepted = await fetch(`${url.origin}/api/compact`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a" }) });
    assert.equal(accepted.status, 202);
    assert.deepEqual(compacted, ["session-a"]);
  } finally { await bridge.close(); }
});

test("rejects wrong origins and stale session targets", async () => {
  let created = 0;
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send(sessionId) { if (sessionId !== "session-a") throw new Error("会话已切换"); },
    abort(sessionId) { if (sessionId !== "session-a") throw new Error("会话已切换"); },
    async newSession(sessionId) { if (sessionId !== "session-a") throw new Error("会话已切换"); created++; },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    const wrongOrigin = await fetch(`${url.origin}/api/abort`, {
      method: "POST", headers: { ...headers, Origin: "https://example.com" }, body: JSON.stringify({ sessionId: "session-a" }),
    });
    assert.equal(wrongOrigin.status, 403);
    const stale = await fetch(`${url.origin}/api/message`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "session-b", text: "hello" }),
    });
    assert.equal(stale.status, 409);
    const staleNewSession = await fetch(`${url.origin}/api/new-session`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "session-b" }),
    });
    assert.equal(staleNewSession.status, 409);
    const newSession = await fetch(`${url.origin}/api/new-session`, {
      method: "POST", headers, body: JSON.stringify({ sessionId: "session-a" }),
    });
    assert.equal(newSession.status, 202);
    assert.equal(created, 1);
  } finally {
    await bridge.close();
  }
});

test("streams the current snapshot and later events", async () => {
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {} }, webRoot);
  const url = new URL(bridge.url);
  const response = await fetch(`${url.origin}/api/events`, {
    headers: { Authorization: `Bearer ${url.hash.slice(1)}` }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  try {
    const first = await reader.read();
    assert.equal(JSON.parse(new TextDecoder().decode(first.value)).type, "snapshot");
    bridge.publish({ type: "snapshot", session: fixture() });
    const next = await reader.read();
    assert.equal(JSON.parse(new TextDecoder().decode(next.value)).session.sessionId, "session-a");
    bridge.publish({ type: "stream", message: null });
    const cleared = await reader.read();
    assert.deepEqual(JSON.parse(new TextDecoder().decode(cleared.value)), { type: "stream", message: null });
  } finally {
    await reader.cancel();
    await bridge.close();
  }
});

test("a slow event subscriber cannot build an unbounded queue or delay a draining subscriber", () => {
  class Response extends EventEmitter {
    destroyed = false;
    writableLength = 0;
    events: string[] = [];
    write(line: string) { this.writableLength += Buffer.byteLength(line); this.events.push(JSON.parse(line).type); }
    end(line: string) { this.write(line); this.emit("close"); }
    destroy() { this.destroyed = true; this.emit("close"); }
  }
  const subscribers = new EventSubscribers();
  const slow = new Response(), fast = new Response();
  // A large existing transcript still gets a complete first frame; the pending
  // bytes are checked before writing any subsequent event, not on admission.
  const snapshot = { type: "snapshot", session: { ...fixture(), name: "x".repeat(5 * 1024 * 1024) } } as const;
  subscribers.add(slow, snapshot);
  subscribers.add(fast, snapshot);
  assert.deepEqual(slow.events, ["snapshot"]);
  assert.equal(slow.destroyed, false);
  fast.writableLength = 0;
  subscribers.publish({ type: "stream", message: null });
  assert.equal(slow.destroyed, true);
  assert.deepEqual(slow.events, ["snapshot"]);
  assert.deepEqual(fast.events, ["snapshot", "stream"]);
  const reconnected = new Response();
  subscribers.add(reconnected, { type: "snapshot", session: fixture() });
  subscribers.close(true);
  assert.deepEqual(reconnected.events, ["snapshot", "shutdown"]);
  assert.deepEqual(fast.events, ["snapshot", "stream", "shutdown"]);
});

test("EventSubscribers sends snapshot_patch only to patch-capable streams and falls back to full snapshot on switch or rewrite", () => {
  class FakeStream extends EventEmitter {
    destroyed = false;
    writableLength = 0;
    frames: ReturnType<typeof parseBridgeEvent>[] = [];
    write(line: string) {
      this.writableLength += Buffer.byteLength(line);
      this.frames.push(parseBridgeEvent(JSON.parse(line)));
    }
    end(line: string) { this.write(line); this.emit("close"); }
    destroy() { this.destroyed = true; this.emit("close"); }
  }
  const broadcasts: Array<{ type: string; bytes: number; count: number }> = [];
  const subscribers = new EventSubscribers(undefined, (type, bytes, count) => {
    broadcasts.push({ type, bytes, count });
  });
  const legacy = new FakeStream();
  const patchClient = new FakeStream();
  const baseMsg: SessionView["messages"][number] = { id: "m-0", role: "user", timestamp: "2026-01-01T00:00:00Z", blocks: [{ kind: "text", text: "hello" }] };
  const initialSession: SessionView = { ...fixture(), messages: [baseMsg] };

  subscribers.add(legacy, { type: "snapshot", session: initialSession });
  subscribers.add(patchClient, { type: "snapshot", session: initialSession }, { supportsPatches: true });

  // Mutating the original messages array in-place must not corrupt the subscriber baseline.
  const appendedMsg: SessionView["messages"][number] = { id: "m-1", role: "assistant", timestamp: "2026-01-01T00:00:01Z", blocks: [{ kind: "text", text: "world" }] };
  initialSession.messages.push(appendedMsg);
  const nextSession = { ...initialSession, idle: false };
  subscribers.publish({ type: "snapshot", session: nextSession });

  assert.equal(legacy.frames.at(-1)!.type, "snapshot");
  const patchFrame = patchClient.frames.at(-1)!;
  assert.equal(patchFrame.type, "snapshot_patch");
  const initialPatchFrame = patchClient.frames[0]!;
  assert.equal(initialPatchFrame.type, "snapshot");
  const reconstructed = applySessionSnapshotPatch(initialPatchFrame.session, patchFrame.patch);
  assert.deepEqual(reconstructed, nextSession);
  assert.ok(broadcasts.some((b) => b.type === "snapshot_patch" && b.count === 1));
  assert.ok(broadcasts.some((b) => b.type === "snapshot" && b.count === 1));

  // Branch truncation falls back to full snapshot for patch-capable subscribers too.
  const truncatedSession = { ...nextSession, messages: [baseMsg] };
  subscribers.publish({ type: "snapshot", session: truncatedSession });
  assert.equal(patchClient.frames.at(-1)!.type, "snapshot");

  // Switching to a different sessionId also sends a full snapshot.
  const switchedSession = { ...fixture(), sessionId: "session-b", messages: [] };
  subscribers.publish({ type: "snapshot", session: switchedSession });
  assert.equal(patchClient.frames.at(-1)!.type, "snapshot");
});

test("protects model and configuration actions and validates configuration input", async () => {
  const selected: string[] = [];
  const thinking: string[] = [];
  const opened: string[] = [];
  const changes: string[] = [];
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send() {}, abort() {}, async newSession() {},
    async setModel(sessionId, provider, id) { selected.push(`${sessionId}:${provider}/${id}`); },
    async setThinkingLevel(sessionId, level) { thinking.push(`${sessionId}:${level}`); },
    async selectSession(workspaceId, id, path) { opened.push(`${workspaceId}:${id}:${path}`); },
    async updateConfig(change) { changes.push(`${change.scope}:${change.kind}:${change.action}:${change.value}`); return capabilities.config(); },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    assert.equal((await fetch(`${url.origin}/api/models`)).status, 401);
    assert.equal((await fetch(`${url.origin}/api/config`)).status, 401);
    assert.equal((await fetch(`${url.origin}/api/models`, { headers })).status, 200);
    const model = await fetch(`${url.origin}/api/model`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", provider: "example", id: "model" }) });
    assert.equal(model.status, 202);
    assert.deepEqual(selected, ["session-a:example/model"]);
    const effort = await fetch(`${url.origin}/api/thinking-level`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", level: "high" }) });
    assert.equal(effort.status, 202);
    assert.deepEqual(thinking, ["session-a:high"]);
    const missingWorkspace = await fetch(`${url.origin}/api/session/select`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", id: "session-b", path: "/tmp/session-b" }) });
    assert.equal(missingWorkspace.status, 400);
    const openedSession = await fetch(`${url.origin}/api/session/select`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", workspaceId: "workspace-b", id: "session-b", path: "/tmp/session-b" }) });
    assert.equal(openedSession.status, 202);
    assert.deepEqual(opened, ["workspace-b:session-b:/tmp/session-b"]);
    const invalid = await fetch(`${url.origin}/api/config`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", scope: "global", kind: "unknown", action: "add", value: "x" }) });
    assert.equal(invalid.status, 400);
    const packageInExtensions = await fetch(`${url.origin}/api/config`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", scope: "global", kind: "extensions", action: "add", value: "npm:pi-web-access" }) });
    assert.equal(packageInExtensions.status, 400);
    assert.match((await packageInExtensions.json()).error, /包/);
    const valid = await fetch(`${url.origin}/api/config`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", scope: "project", kind: "skills", action: "add", value: "./skills/demo" }) });
    assert.equal(valid.status, 200);
    assert.deepEqual(changes, ["project:skills:add:./skills/demo"]);
  } finally { await bridge.close(); }
});

test("web provider login handles a secret prompt without returning the secret", async () => {
  const bridge = await startBridge({
    ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {},
    providers: async () => [{ id: "example", name: "Example", configured: false, storedCredential: false, methods: ["api_key"] }],
    async loginProvider(_provider, _method, interaction) {
      const key = await interaction.prompt({ type: "secret", message: "API key" });
      assert.equal(key, "test-secret-value");
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    assert.equal((await fetch(`${url.origin}/api/providers`)).status, 401);
    const providers = await fetch(`${url.origin}/api/providers`, { headers });
    assert.equal(providers.status, 200);
    const start = await fetch(`${url.origin}/api/provider/login`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", providerId: "example", method: "api_key" }) });
    assert.equal(start.status, 202);
    const { id } = await start.json() as { id: string };
    const statusUrl = `${url.origin}/api/provider/login?id=${id}`;
    const prompt = await fetch(statusUrl, { headers });
    assert.equal((await prompt.json()).prompt.type, "secret");
    const reply = await fetch(`${url.origin}/api/provider/login/respond`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", id, value: "test-secret-value" }) });
    assert.equal(reply.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const complete = await fetch(statusUrl, { headers });
    const completeText = await complete.text();
    assert.match(completeText, /"status":"done"/);
    assert.equal(completeText.includes("test-secret-value"), false);
  } finally { await bridge.close(); }
});

test("inline API key connects in one request without exposing the key in login status", async () => {
  const bridge = await startBridge({
    ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {},
    providers: async () => [{ id: "example", name: "Example", configured: false, storedCredential: false, methods: ["api_key"] }],
    async loginProvider(_provider, _method, interaction) {
      assert.equal(await interaction.prompt({ type: "secret", message: "API key" }), "sk-inline-test");
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const start = await fetch(`${url.origin}/api/provider/login`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", providerId: "example", method: "api_key", initialSecret: "sk-inline-test" }) });
    assert.equal(start.status, 202);
    const { id } = await start.json() as { id: string };
    await new Promise((resolve) => setImmediate(resolve));
    const status = await (await fetch(`${url.origin}/api/provider/login?id=${id}`, { headers })).text();
    assert.match(status, /"status":"done"/);
    assert.equal(status.includes("sk-inline-test"), false);
    const invalid = await fetch(`${url.origin}/api/provider/login`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", providerId: "example", method: "oauth", initialSecret: "sk-inline-test" }) });
    assert.equal(invalid.status, 400);
  } finally { await bridge.close(); }
});

test("web provider login relays OAuth device instructions and manual code", async () => {
  const bridge = await startBridge({
    ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {},
    providers: async () => [{ id: "example", name: "Example", configured: false, storedCredential: false, methods: ["oauth"] }],
    async loginProvider(_provider, _method, interaction) {
      interaction.notify({ type: "device_code", verificationUri: "https://example.com/activate", userCode: "ABCD" });
      assert.equal(await interaction.prompt({ type: "manual_code", message: "输入授权码" }), "auth-code");
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const start = await fetch(`${url.origin}/api/provider/login`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", providerId: "example", method: "oauth" }) });
    assert.equal(start.status, 202);
    const { id } = await start.json() as { id: string };
    const statusUrl = `${url.origin}/api/provider/login?id=${id}`;
    const prompt = await (await fetch(statusUrl, { headers })).json();
    assert.equal(prompt.event.type, "device_code");
    assert.equal(prompt.event.userCode, "ABCD");
    assert.equal(prompt.prompt.type, "manual_code");
    assert.equal((await fetch(`${url.origin}/api/provider/login/active`)).status, 401);
    const active = await (await fetch(`${url.origin}/api/provider/login/active`, { headers })).json();
    assert.equal(active.active.id, id);
    assert.equal(active.active.providerId, "example");
    const resumed = await fetch(`${url.origin}/api/provider/login`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", providerId: "example", method: "oauth" }) });
    assert.equal(resumed.status, 202);
    assert.equal((await resumed.json()).id, id);
    const reply = await fetch(`${url.origin}/api/provider/login/respond`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", id, value: "auth-code" }) });
    assert.equal(reply.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const complete = await (await fetch(statusUrl, { headers })).text();
    assert.match(complete, /"status":"done"/);
    assert.equal(complete.includes("auth-code"), false);
  } finally { await bridge.close(); }
});

test("only an authenticated active session can add a valid custom provider", async () => {
  const added: string[] = [];
  const bridge = await startBridge({
    ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {},
    async addCustomProvider(_sessionId, provider) { added.push(provider.id); },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const endpoint = `${url.origin}/api/provider/custom`;
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const provider = { id: "my-api", name: "My API", baseUrl: "https://api.example.com/v1", api: "openai-completions", modelId: "chat" };
    assert.equal((await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: "session-a", provider }) })).status, 401);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-b", provider }) })).status, 409);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", provider: { ...provider, baseUrl: "file:///tmp/api" } }) })).status, 400);
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", provider }) })).status, 201);
    assert.deepEqual(added, ["my-api"]);
  } finally { await bridge.close(); }
});

test("model edits and credential removal require the active authenticated session", async () => {
  const changes: string[] = [];
  const bridge = await startBridge({
    ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {},
    async providerModels(providerId) { return { providerId, models: [{ id: "model", source: "builtin" as const, overridden: false }] }; },
    async updateProviderModel(_sessionId, providerId, change) { changes.push(`${providerId}:${change.action}`); },
    async logoutProvider(_sessionId, providerId) { changes.push(`${providerId}:logout`); },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const modelUrl = `${url.origin}/api/provider/models`;
    assert.equal((await fetch(`${modelUrl}?providerId=example`)).status, 401);
    assert.equal((await fetch(`${modelUrl}?providerId=example`, { headers })).status, 200);
    const post = (endpoint: string, body: object, authorized = true) => fetch(`${url.origin}${endpoint}`, { method: "POST", headers: authorized ? headers : { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const save = { sessionId: "session-a", providerId: "example", change: { action: "save", model: { id: "new", contextWindow: 128000 } } };
    assert.equal((await post("/api/provider/models", save, false)).status, 401);
    assert.equal((await post("/api/provider/models", { ...save, sessionId: "stale" })).status, 409);
    assert.equal((await post("/api/provider/models", { ...save, change: { action: "save", model: { id: "bad", maxTokens: -1 } } })).status, 400);
    assert.equal((await post("/api/provider/models", { ...save, change: { action: "set_enabled", id: "", enabled: false } })).status, 400);
    assert.equal((await post("/api/provider/models", { ...save, change: { action: "reset", scope: "bogus" } })).status, 400);
    assert.equal((await post("/api/provider/models", save)).status, 200);
    assert.equal((await post("/api/provider/models", { ...save, change: { action: "set_enabled", id: "model", enabled: false } })).status, 200);
    assert.equal((await post("/api/provider/models", { ...save, change: { action: "reset", scope: "visibility" } })).status, 200);
    assert.equal((await post("/api/provider/logout", { sessionId: "session-a", providerId: "example" })).status, 200);
    assert.deepEqual(changes, ["example:save", "example:set_enabled", "example:reset", "example:logout"]);
  } finally { await bridge.close(); }
});

test("browses folders and creates a child through the authenticated directory API", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-picker-"));
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {} }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const post = (endpoint: string, data: object) => fetch(`${url.origin}${endpoint}`, { method: "POST", headers, body: JSON.stringify({ sessionId: "session-a", ...data }) });
    const created = await post("/api/directory/create", { path: root, name: "project" });
    assert.equal(created.status, 200);
    assert.equal((await created.json()).path, join(root, "project"));
    const listed = await post("/api/directory/list", { path: root });
    assert.equal(listed.status, 200);
    const listing = await listed.json();
    assert.deepEqual(listing.entries.map((entry: { name: string }) => entry.name), ["project"]);
    assert.equal(listing.crumbs.at(-1).path, root);
    assert.equal(listing.separator, sep);
    assert.equal((await post("/api/directory/create", { path: root, name: "../outside" })).status, 400);
    assert.equal((await post("/api/directory/list", { path: "." })).status, 400);
    const unauthorized = await fetch(`${url.origin}/api/directory/list`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: "session-a", path: root }) });
    assert.equal(unauthorized.status, 401);
    const capability = await fetch(`${url.origin}/api/directory/capability`, { headers });
    assert.equal(capability.status, 200);
    assert.ok(["native", "browse"].includes((await capability.json()).kind));
  } finally {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("plugin review decisions require authentication, origin and matching session", async () => {
  const decisions: unknown[] = [];
  const bridge = await startBridge({
    ...capabilities, snapshot: () => ({ ...fixture(), idle: false }), send() {}, abort() {}, async newSession() {},
    async resolvePluginInteraction(_sessionId, pluginId, requestId, value) {
      if (pluginId !== "example" || requestId !== "review" || decisions.length) throw new Error("Interaction expired");
      decisions.push(value);
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const body = JSON.stringify({ sessionId: "session-a", pluginId: "example", requestId: "review", value: { decision: "approve" } });
    const send = (payload: string, requestHeaders = headers) => fetch(`${url.origin}/api/plugin-interaction`, { method: "POST", headers: requestHeaders, body: payload });
    assert.equal((await send(body, { ...headers, Authorization: "" })).status, 401);
    assert.equal((await send(body, { ...headers, Origin: "https://example.com" })).status, 403);
    assert.equal((await send(body.replace("session-a", "session-b"))).status, 409);
    assert.equal((await send(JSON.stringify({ sessionId: "session-a", pluginId: "example" }))).status, 400);
    assert.deepEqual(decisions, []);
    assert.equal((await send(body)).status, 200); // Reviews are resolved while the agent is running.
    assert.deepEqual(decisions, [{ decision: "approve" }]);
    assert.notEqual((await send(body)).status, 200);
    assert.equal(decisions.length, 1);
    const manifest = JSON.parse(await readFile(join(webRoot, ".vite/manifest.json"), "utf8"));
    const python = Object.values(manifest).find((entry) => (entry as { name?: string }).name === "python") as { file: string };
    assert.ok(python?.file);
    const grammar = await fetch(`${url.origin}/${python.file}`);
    assert.equal(grammar.status, 200);
    assert.match(grammar.headers.get("content-type") ?? "", /javascript/);
    assert.equal(grammar.headers.get("cache-control"), "private, max-age=31536000, immutable");
    assert.equal(grammar.headers.get("vary"), "Origin, Accept-Encoding");
    assert.equal(grammar.headers.get("content-encoding"), "gzip");
    assert.equal((await fetch(`${url.origin}/assets/unknown-secret.js`)).status, 404);
    assert.equal((await fetch(`${url.origin}/assets/style.css`)).status, 404);
    const bootstrapCss = await fetch(`${url.origin}/assets/bootstrap.css`);
    assert.equal(bootstrapCss.status, 200);
    assert.match(bootstrapCss.headers.get("content-type") ?? "", /text\/css/);
    assert.equal(bootstrapCss.headers.get("cache-control"), "no-store");
    assert.equal((await fetch(`${url.origin}/assets/KaTeX_Main-Regular.woff2`)).status, 200);
  } finally { await bridge.close(); }
});

test("content-addressed hosted plugin assets are privately immutable-cached while root HTML stays no-store", async () => {
  const bridge = await startBridge({
    ...capabilities,
    snapshot: () => ({ ...fixture(), idle: true }),
    send() {},
    abort() {},
    async newSession() {},
    hosted: {
      async inventory() { return {}; },
      async manage() { return {}; },
      async action() { return {}; },
      async views() { return {}; },
      async asset(path) {
        if (path.endsWith("/dist/controller.js")) {
          return { bytes: Buffer.from("export {};\n"), mime: "text/javascript" };
        }
        return null;
      },
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const rootRes = await fetch(`${url.origin}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get("cache-control"), "no-store");

    const pluginAsset = await fetch(`${url.origin}/hosted-plugins/%40chengzhiyi%2Fpi-sheets/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/dist/controller.js`);
    assert.equal(pluginAsset.status, 200);
    assert.equal(pluginAsset.headers.get("cache-control"), "private, max-age=31536000, immutable");
  } finally { await bridge.close(); }
});

test("proxied/remote directory requests fall back to web browse and reject host-local OS pickers; quick-chat starts a scratch session", async () => {
  let quickChats = 0;
  const bridge = await startBridge({
    ...capabilities,
    snapshot: () => ({ ...fixture(), idle: true }),
    send() {},
    abort() {},
    async newSession() {},
    async newQuickChat() {
      quickChats += 1;
      return `scratch-session-${quickChats}`;
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };

    const viaCapability = await fetch(`${url.origin}/api/directory/capability`, {
      headers: { Authorization: headers.Authorization, Via: "1.1 pi-link" },
    });
    assert.equal(viaCapability.status, 200);
    assert.equal((await viaCapability.json()).kind, "browse");

    const xffCapability = await fetch(`${url.origin}/api/directory/capability`, {
      headers: { Authorization: headers.Authorization, "X-Forwarded-For": "203.0.113.9" },
    });
    assert.equal(xffCapability.status, 200);
    assert.equal((await xffCapability.json()).kind, "browse");

    const remotePick = await fetch(`${url.origin}/api/directory/pick`, {
      method: "POST",
      headers: { ...headers, Via: "2.0 Caddy" },
      body: JSON.stringify({ sessionId: "session-a" }),
    });
    assert.equal(remotePick.status, 409);

    const unauthorizedQuickChat = await fetch(`${url.origin}/api/workspace/quick-chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url.origin },
      body: JSON.stringify({ sessionId: "session-a" }),
    });
    assert.equal(unauthorizedQuickChat.status, 401);

    const wrongOriginQuickChat = await fetch(`${url.origin}/api/workspace/quick-chat`, {
      method: "POST",
      headers: { ...headers, Origin: "https://evil.example" },
      body: JSON.stringify({ sessionId: "session-a" }),
    });
    assert.equal(wrongOriginQuickChat.status, 403);

    const quickChat = await fetch(`${url.origin}/api/workspace/quick-chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "session-a" }),
    });
    assert.equal(quickChat.status, 202);
    assert.deepEqual(await quickChat.json(), { accepted: true, sessionId: "scratch-session-1" });
    assert.equal(quickChats, 1);
  } finally { await bridge.close(); }
});

test("workspace-assets blobs and workflow-jobs routes enforce Origin, Content-Type, restart barrier, and safe URI decoding", async () => {
  const payload = Buffer.from("verified-blob-bytes", "utf8");
  const hash = createHash("sha256").update(payload).digest("hex");
  let releaseRestart: (() => void) | undefined;
  let restartEnteredResolve: (() => void) | undefined;
  const restartEntered = new Promise<void>(resolve => { restartEnteredResolve = resolve; });

  const bridge = await startBridge({
    ...capabilities,
    snapshot: () => ({ ...fixture(), idle: true }),
    send() {},
    abort() {},
    async newSession() {},
    hosted: {
      async inventory() { return {}; },
      async manage() { return {}; },
      async action() { return {}; },
      async views() { return {}; },
      async asset() { return null; },
      async putWorkspaceBlob(sha, _sessionId, bytes) {
        return { ok: true, sha256: sha, bytes: bytes.length };
      },
      async workflowJobDispatch(input) {
        return { jobId: "wfjob_ok", input };
      },
      async workflowJobStatus(jobId) {
        return { jobId, state: "running" };
      },
      async workflowJobCancel(jobId) {
        return { jobId, state: "cancelled" };
      },
    },
    selfUpdate: {
      async check() { return { current: "0.1.0", latest: "0.2.0", available: true, canRestart: true }; },
      async runningVersion() { return "0.1.0"; },
      async prepare() { return { version: "0.2.0", launcher: "/validated/launcher.mjs" }; },
      async requestRestart() {
        restartEnteredResolve?.();
        await new Promise<void>(resolve => { releaseRestart = resolve; });
      },
    },
  }, webRoot);

  try {
    const url = new URL(bridge.url);
    const auth = { Authorization: `Bearer ${url.hash.slice(1)}` };
    const sameOriginJson = { ...auth, "Content-Type": "application/json", Origin: url.origin };

    // 1. Foreign Origin is rejected with 403 on all 3 POST endpoints
    assert.equal((await fetch(`${url.origin}/api/workspace-assets/blobs/${hash}`, {
      method: "POST",
      headers: { ...auth, Origin: "https://evil.example", "Content-Type": "application/octet-stream" },
      body: payload,
    })).status, 403);
    assert.equal((await fetch(`${url.origin}/api/workflow-jobs/dispatch`, {
      method: "POST",
      headers: { ...sameOriginJson, Origin: "https://evil.example" },
      body: JSON.stringify({ pluginId: "@example/a", action: "run" }),
    })).status, 403);
    assert.equal((await fetch(`${url.origin}/api/workflow-jobs/wfjob_1/cancel`, {
      method: "POST",
      headers: { ...sameOriginJson, Origin: "https://evil.example" },
      body: JSON.stringify({}),
    })).status, 403);

    // 2. Non-JSON Content-Type is rejected with 415 on JSON workflow-jobs POST endpoints
    assert.equal((await fetch(`${url.origin}/api/workflow-jobs/dispatch`, {
      method: "POST",
      headers: { ...auth, Origin: url.origin, "Content-Type": "text/plain" },
      body: JSON.stringify({ pluginId: "@example/a", action: "run" }),
    })).status, 415);
    assert.equal((await fetch(`${url.origin}/api/workflow-jobs/wfjob_1/cancel`, {
      method: "POST",
      headers: { ...auth, Origin: url.origin, "Content-Type": "text/plain" },
      body: "{}",
    })).status, 415);

    // 3. Valid requests succeed (binary blob upload + JSON workflow-jobs)
    const blobOk = await fetch(`${url.origin}/api/workspace-assets/blobs/${hash}`, {
      method: "POST",
      headers: { ...auth, Origin: url.origin, "Content-Type": "application/octet-stream" },
      body: payload,
    });
    assert.equal(blobOk.status, 200);
    assert.deepEqual(await blobOk.json(), { ok: true, sha256: hash, bytes: payload.length });

    const dispatchOk = await fetch(`${url.origin}/api/workflow-jobs/dispatch`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({ pluginId: "@example/a", action: "run" }),
    });
    assert.equal(dispatchOk.status, 200);

    const cancelOk = await fetch(`${url.origin}/api/workflow-jobs/wfjob_1/cancel`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({}),
    });
    assert.equal(cancelOk.status, 200);

    // 4. Malformed percent-encoding returns 400 (never 500)
    const badStatus = await fetch(`${url.origin}/api/workflow-jobs/%E0%A4%A`, { headers: auth });
    assert.equal(badStatus.status, 400);
    const badCancel = await fetch(`${url.origin}/api/workflow-jobs/%ZZ/cancel`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({}),
    });
    assert.equal(badCancel.status, 400);

    // 5. Restart draining barrier returns 409 on all 3 POST endpoints
    const updatePromise = fetch(`${url.origin}/api/update`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({ sessionId: "session-a" }),
    });
    await restartEntered;

    assert.equal((await fetch(`${url.origin}/api/workspace-assets/blobs/${hash}`, {
      method: "POST",
      headers: { ...auth, Origin: url.origin, "Content-Type": "application/octet-stream" },
      body: payload,
    })).status, 409);
    assert.equal((await fetch(`${url.origin}/api/workflow-jobs/dispatch`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({ pluginId: "@example/a", action: "run" }),
    })).status, 409);
    assert.equal((await fetch(`${url.origin}/api/workflow-jobs/wfjob_1/cancel`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({}),
    })).status, 409);

    releaseRestart?.();
    assert.equal((await updatePromise).status, 202);
  } finally {
    releaseRestart?.();
    await bridge.close();
  }
});

test("GET /api/workspace-assets/blobs/:hash destroys stream and closes FileHandle when client aborts mid-download", async () => {
  const hash = "a".repeat(64);
  let streamDestroyed = false;
  let handleClosed = false;
  let handleClosedResolve: (() => void) | undefined;
  const handleClosedPromise = new Promise<void>(resolve => { handleClosedResolve = resolve; });

  const bridge = await startBridge({
    ...capabilities,
    snapshot: () => ({ ...fixture(), idle: true }),
    send() {},
    abort() {},
    async newSession() {},
    hosted: {
      async inventory() { return {}; },
      async manage() { return {}; },
      async action() { return {}; },
      async views() { return {}; },
      async asset() { return null; },
      async openWorkspaceBlob() {
        let pushedFirst = false;
        const stream = new Readable({
          read() {
            if (!pushedFirst) {
              pushedFirst = true;
              this.push(Buffer.alloc(1024, 0x41));
            }
            // Hold open to simulate an in-flight large blob download
          },
          destroy(_err, cb) {
            streamDestroyed = true;
            cb(null);
          },
        });
        const fakeHandle = {
          createReadStream: () => stream,
          close: async () => {
            handleClosed = true;
            handleClosedResolve?.();
          },
        };
        return {
          handle: fakeHandle as never,
          size: 1024 * 1024,
          mime: "application/octet-stream",
        };
      },
    },
  }, webRoot);

  try {
    const url = new URL(bridge.url);
    const controller = new AbortController();
    const res = await fetch(`${url.origin}/api/workspace-assets/blobs/${hash}`, {
      headers: { Authorization: `Bearer ${url.hash.slice(1)}` },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);

    // Abort mid-download
    controller.abort();
    await reader.cancel().catch(() => {});

    await Promise.race([
      handleClosedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for FileHandle.close()")), 2000)),
    ]);
    assert.equal(streamDestroyed, true, "read stream must be destroyed on client abort");
    assert.equal(handleClosed, true, "FileHandle must be closed on client abort");
  } finally {
    await bridge.close();
  }
});

async function writeFakeWebBuild(
  dir: string,
  options: {
    chunks: Record<string, string>;
    manifestFiles?: string[];
    extraFiles?: Record<string, string>;
    html?: string;
  },
): Promise<void> {
  await mkdir(join(dir, "assets"), { recursive: true });
  await mkdir(join(dir, ".vite"), { recursive: true });
  await writeFile(join(dir, "index.html"), options.html ?? "<!doctype html><html><head></head><body><div id=\"root\"></div></body></html>");
  await writeFile(join(dir, "assets/app.js"), "console.log('app');");
  const manifest: Record<string, { file: string }> = {};
  for (const [name, content] of Object.entries(options.chunks)) {
    const rel = `assets/${name}`;
    const full = join(dir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
    if (!options.manifestFiles || options.manifestFiles.includes(rel)) {
      manifest[rel] = { file: rel };
    }
  }
  for (const [rel, content] of Object.entries(options.extraFiles ?? {})) {
    const full = join(dir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  await writeFile(join(dir, ".vite/manifest.json"), JSON.stringify(manifest));
}

async function swapWebDir(staging: string, target: string): Promise<void> {
  const backup = `${target}.prev-${Date.now()}`;
  await rename(target, backup);
  await rename(staging, target);
  await rm(backup, { recursive: true, force: true });
}

test("bridge refreshes static asset inventory after webRoot is atomically swapped by a rebuild", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-bridge-web-rebuild-"));
  const distDir = join(root, "dist");
  const stagingDir = join(root, "staging");
  await writeFakeWebBuild(distDir, {
    html: "<!doctype html><html><head><link rel=\"modulepreload\" href=\"/assets/preload-helper-OLD12345.js\"></head><body></body></html>",
    chunks: {
      "preload-helper-OLD12345.js": "export const v = 1;",
      "nested/logo.png": "png-v1",
    },
  });
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {} }, distDir);
  try {
    const url = new URL(bridge.url);
    assert.equal((await fetch(`${url.origin}/assets/preload-helper-OLD12345.js`)).status, 200);
    assert.equal((await fetch(`${url.origin}/assets/nested/logo.png`)).status, 200);
    assert.equal((await fetch(`${url.origin}/assets/preload-helper-NEW67890.js`)).status, 404);

    await writeFakeWebBuild(stagingDir, {
      html: "<!doctype html><html><head><link rel=\"modulepreload\" href=\"/assets/preload-helper-NEW67890.js\"></head><body></body></html>",
      chunks: {
        "preload-helper-NEW67890.js": "export const v = 2;",
        "bootstrap-NEW11111.js": "export const boot = 2;",
        "bootstrap.css": "body { color: #111; }",
        "nested/logo-v2.svg": "<svg/>",
      },
      extraFiles: {
        "assets/preload-helper-NEW67890.js.map": "{\"version\":3}",
        "secret.js": "secret",
      },
    });
    await swapWebDir(stagingDir, distDir);

    const htmlRes = await fetch(`${url.origin}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /preload-helper-NEW67890\.js/);

    const preloadRes = await fetch(`${url.origin}/assets/preload-helper-NEW67890.js`);
    assert.equal(preloadRes.status, 200);
    assert.equal(await preloadRes.text(), "export const v = 2;");
    assert.equal(preloadRes.headers.get("cache-control"), "private, max-age=31536000, immutable");

    const bootRes = await fetch(`${url.origin}/assets/bootstrap-NEW11111.js`);
    assert.equal(bootRes.status, 200);
    assert.equal(await bootRes.text(), "export const boot = 2;");

    const cssRes = await fetch(`${url.origin}/assets/bootstrap.css`);
    assert.equal(cssRes.status, 200);
    assert.equal(cssRes.headers.get("cache-control"), "no-store");

    const svgRes = await fetch(`${url.origin}/assets/nested/logo-v2.svg`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get("content-type") ?? "", /image\/svg\+xml/);

    assert.equal((await fetch(`${url.origin}/assets/preload-helper-OLD12345.js`)).status, 404);
    assert.equal((await fetch(`${url.origin}/assets/preload-helper-NEW67890.js.map`)).status, 404);
    assert.equal((await fetch(`${url.origin}/assets/unknown-secret.js`)).status, 404);
    assert.equal((await fetch(`${url.origin}/assets/../secret.js`)).status, 404);
  } finally {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("bridge returns 404 without diagnostic errors when a removed old-build chunk is requested first after rebuild", async () => {
  const events: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => { events.push(...batch); return true; },
  });
  const root = await mkdtemp(join(tmpdir(), "pi-bridge-stale-chunk-"));
  const distDir = join(root, "dist");
  const stagingDir = join(root, "staging");
  await writeFakeWebBuild(distDir, {
    chunks: { "old-chunk-AAA11111.js": "export const old = 1;" },
  });
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {} }, distDir, telemetry);
  try {
    const url = new URL(bridge.url);
    await writeFakeWebBuild(stagingDir, {
      chunks: { "new-chunk-BBB22222.js": "export const fresh = 2;" },
    });
    await swapWebDir(stagingDir, distDir);

    // Hit the now-deleted old chunk BEFORE any new-chunk miss has refreshed the cache.
    const staleRes = await fetch(`${url.origin}/assets/old-chunk-AAA11111.js`);
    assert.equal(staleRes.status, 404);

    const freshRes = await fetch(`${url.origin}/assets/new-chunk-BBB22222.js`);
    assert.equal(freshRes.status, 200);
    assert.equal(await freshRes.text(), "export const fresh = 2;");

    await telemetry.flush();
    assert.equal(events.length, 0, "removed old-build asset must return 404 without reporting a 500 diagnostic");
  } finally {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("bridge survives transient ENOENT gap during atomic webRoot swap without 500 or cache poisoning", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-bridge-swap-gap-"));
  const distDir = join(root, "dist");
  const stagingDir = join(root, "staging");
  const backupDir = join(root, "backup");
  await writeFakeWebBuild(distDir, {
    html: "<!doctype html><html><head></head><body>v1</body></html>",
    chunks: { "chunk-AAA11111.js": "export const v = 1;" },
  });
  await writeFakeWebBuild(stagingDir, {
    html: "<!doctype html><html><head></head><body>v2</body></html>",
    chunks: { "chunk-BBB22222.js": "export const v = 2;" },
  });
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {} }, distDir);
  try {
    const url = new URL(bridge.url);
    await rename(distDir, backupDir);
    const finishSwap = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        rename(stagingDir, distDir).then(resolve, reject);
      }, 20);
    });
    const [rootRes, chunkRes] = await Promise.all([
      fetch(`${url.origin}/`),
      fetch(`${url.origin}/assets/chunk-BBB22222.js`),
      finishSwap,
    ]);
    assert.equal(rootRes.status, 200);
    assert.match(await rootRes.text(), /v2/);
    assert.equal(chunkRes.status, 200);
    assert.equal(await chunkRes.text(), "export const v = 2;");
  } finally {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("GET / includes loopback frame-src while preserving connect-src 'self' and frame-ancestors 'none'", async () => {
  const bridge = await startBridge({ ...capabilities, snapshot: fixture, send() {}, abort() {}, async newSession() {} }, webRoot);
  try {
    const url = new URL(bridge.url);
    const res = await fetch(`${url.origin}/`);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /(?:^|;\s*)frame-src 'self' http:\/\/127\.0\.0\.1:\*(?:;|$)/);
    assert.match(csp, /(?:^|;\s*)connect-src 'self'(?:;|$)/);
    assert.match(csp, /(?:^|;\s*)frame-ancestors 'none'(?:;|$)/);
    assert.match(csp, /(?:^|;\s*)default-src 'self'(?:;|$)/);
    assert.match(csp, /(?:^|;\s*)script-src 'self'(?:;|$)/);
    assert.match(csp, /(?:^|;\s*)object-src 'none'(?:;|$)/);
    assert.match(csp, /(?:^|;\s*)base-uri 'none'(?:;|$)/);
  } finally {
    await bridge.close();
  }
});

test("peer host snapshot requires bearer auth and returns protocol v1 payload", async () => {
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send() {},
    abort() {},
    async newSession() {},
    peerHostSnapshot: async () => ({
      protocolVersion: 1,
      piWebappVersion: "0.1.68",
      embeddedStageSupported: true,
      hostname: "local-box",
      workspaces: [{ id: "ws-1", path: "/tmp/pi-project", title: "Project" }],
      sessions: [{
        id: "session-a",
        workspaceId: "ws-1",
        path: "/tmp/pi-project/session-a.jsonl",
        name: "当前会话",
        modified: "2026-12-25T00:00:00.000Z",
        idle: true,
        pendingApprovalCount: 0,
      }],
      pendingApprovals: [],
      workflowJobs: [],
      installedPlugins: [],
    }),
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const unauth = await fetch(`${url.origin}/api/peer-host/snapshot`);
    assert.equal(unauth.status, 401);
    const res = await fetch(`${url.origin}/api/peer-host/snapshot`, {
      headers: { Authorization: `Bearer ${url.hash.slice(1)}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.protocolVersion, 1);
    assert.equal(body.embeddedStageSupported, true);
    assert.equal(body.workspaces.length, 1);
    assert.equal(body.sessions.length, 1);
  } finally {
    await bridge.close();
  }
});

test("GET /api/peers/fleet and POST /api/peers/stage-open enforce auth, validation and server-authoritative parentOrigin", async () => {
  const receivedInputs: unknown[] = [];
  const subscriberCounts: number[] = [];
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send() {},
    abort() {},
    async newSession() {},
    onSubscriberCountChange: (count) => { subscriberCounts.push(count); },
    peerFleet: async () => ({
      configured: true,
      localHostname: "local-box",
      machines: [],
      pendingApprovals: [],
      jobs: [],
      syncedAt: "2026-12-25T00:00:00.000Z",
    }),
    peerOpenStage: async (input) => {
      receivedInputs.push(input);
      return {
        url: "http://127.0.0.1:43210/#tok",
        origin: "http://127.0.0.1:43210",
        linkType: "direct",
        rttMs: 12,
        targetMachineName: "mac-mini",
        embeddedSupported: true,
      };
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = {
      Authorization: `Bearer ${url.hash.slice(1)}`,
      Origin: url.origin,
      "Content-Type": "application/json",
    };

    assert.equal((await fetch(`${url.origin}/api/peers/fleet`)).status, 401);
    const fleetRes = await fetch(`${url.origin}/api/peers/fleet`, { headers: { Authorization: headers.Authorization } });
    assert.equal(fleetRes.status, 200);
    assert.equal((await fleetRes.json()).configured, true);

    assert.equal((await fetch(`${url.origin}/api/peers/stage-open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url.origin },
      body: JSON.stringify({ peerId: "peer-1" }),
    })).status, 401);

    assert.equal((await fetch(`${url.origin}/api/peers/stage-open`, {
      method: "POST",
      headers: { ...headers, Origin: "https://evil.example" },
      body: JSON.stringify({ peerId: "peer-1" }),
    })).status, 403);

    for (const peerId of ["", "   ", "x".repeat(201), 42]) {
      assert.equal((await fetch(`${url.origin}/api/peers/stage-open`, {
        method: "POST",
        headers,
        body: JSON.stringify({ peerId }),
      })).status, 400);
    }

    const stageRes = await fetch(`${url.origin}/api/peers/stage-open`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        peerId: "peer-1",
        workspaceId: "ws-1",
        sessionId: "sess-1",
        parentOrigin: "https://evil.example",
      }),
    });
    assert.equal(stageRes.status, 200);
    assert.equal((await stageRes.json()).origin, "http://127.0.0.1:43210");
    assert.deepEqual(receivedInputs, [{
      peerId: "peer-1",
      parentOrigin: url.origin,
      workspaceId: "ws-1",
      sessionId: "sess-1",
    }]);

    // Opening and closing /api/events notifies subscriber count changes.
    const controller = new AbortController();
    const eventsRes = await fetch(`${url.origin}/api/events`, {
      headers: { Authorization: headers.Authorization },
      signal: controller.signal,
    });
    assert.equal(eventsRes.status, 200);
    const reader = eventsRes.body!.getReader();
    await reader.read();
    assert.ok(subscriberCounts.includes(1), `expected subscriber count 1, got ${JSON.stringify(subscriberCounts)}`);
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(subscriberCounts.at(-1), 0, `expected subscriber count to drop to 0, got ${JSON.stringify(subscriberCounts)}`);
  } finally {
    await bridge.close();
  }
});

test("GET /api/peers/fleet returns 200 unconfigured snapshot when host.peerFleet is absent", async () => {
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send() {},
    abort() {},
    async newSession() {},
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const res = await fetch(`${url.origin}/api/peers/fleet`, {
      headers: { Authorization: `Bearer ${url.hash.slice(1)}` },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      configured: false,
      localHostname: "",
      machines: [],
      pendingApprovals: [],
      jobs: [],
      syncedAt: null,
    });
  } finally {
    await bridge.close();
  }
});

test("remote /api/peer-host/sessions/* routes enforce auth, CSRF origin, safe IDs, and semantic errorCode passthrough", async () => {
  const received: Record<string, unknown> = {};
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send() {},
    abort() {},
    async newSession() {},
    peerHostDelegateSession: async (input) => {
      received.delegate = input;
      if (input.workspacePath === "/unregistered") {
        throw Object.assign(new Error("Workspace not registered"), { status: 403, errorCode: "unregistered_workspace" });
      }
      return {
        sessionId: "del-1",
        workspaceId: "ws-1",
        workspacePath: input.workspacePath ?? "/scratch",
        title: "[委派] Build",
        status: "running",
        createdAt: "2026-12-25T00:00:00.000Z",
      };
    },
    peerHostDelegatedSessionStatus: async (sessionId) => ({
      sessionId,
      state: "running",
      summary: "working",
      pendingApprovals: [],
      updatedAt: "2026-12-25T00:00:01.000Z",
    }),
    peerHostAbortDelegatedSession: async (sessionId) => {
      received.abort = sessionId;
      return { ok: true, state: "aborted" };
    },
    peerHostApproveDelegatedSession: async (sessionId, input) => {
      received.approve = { sessionId, input };
      if (input.requestId === "already-done") {
        throw Object.assign(new Error("Already resolved"), { status: 409, errorCode: "already_resolved" });
      }
      return { ok: true };
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = {
      Authorization: `Bearer ${url.hash.slice(1)}`,
      Origin: url.origin,
      "Content-Type": "application/json",
    };

    // Unauthenticated rejected with 401
    assert.equal((await fetch(`${url.origin}/api/peer-host/sessions/delegate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hi", fromMachineName: "mac" }),
    })).status, 401);
    assert.equal((await fetch(`${url.origin}/api/peer-host/sessions/del-1`)).status, 401);

    // Cross-origin CSRF rejected with 403
    assert.equal((await fetch(`${url.origin}/api/peer-host/sessions/delegate`, {
      method: "POST",
      headers: { ...headers, Origin: "https://evil.example" },
      body: JSON.stringify({ prompt: "hi", fromMachineName: "mac" }),
    })).status, 403);
    assert.equal((await fetch(`${url.origin}/api/peer-host/sessions/del-1`, {
      headers: { Authorization: headers.Authorization, Origin: "https://evil.example" },
    })).status, 403);

    // 403 unregistered_workspace passthrough
    const unregRes = await fetch(`${url.origin}/api/peer-host/sessions/delegate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workspacePath: "/unregistered", prompt: "run", fromMachineName: "mac" }),
    });
    assert.equal(unregRes.status, 403);
    assert.equal((await unregRes.json()).errorCode, "unregistered_workspace");

    // 200 delegate
    const okDelegate = await fetch(`${url.origin}/api/peer-host/sessions/delegate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "build", fromMachineName: "mac", title: "Build" }),
    });
    assert.equal(okDelegate.status, 200);
    assert.equal((await okDelegate.json()).sessionId, "del-1");

    // Invalid sessionId rejected with 400 (use raw http.request for literal `.` / `..` since fetch normalizes dot-segments).
    const http = await import("node:http");
    const rawStatus = (method: string, reqPath: string, body?: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({
          hostname: url.hostname,
          port: url.port,
          method,
          path: reqPath,
          headers: body ? headers : { Authorization: headers.Authorization },
        }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
      });
    for (const bad of ["..", ".", "%2e%2e", "%2e", "a%2fb", "a%5cb", "x".repeat(201)]) {
      assert.equal(await rawStatus("GET", `/api/peer-host/sessions/${bad}`), 400, `expected 400 for GET ${bad}`);
      assert.equal(await rawStatus("POST", `/api/peer-host/sessions/${bad}/abort`, JSON.stringify({})), 400, `expected 400 for abort ${bad}`);
      assert.equal(
        await rawStatus("POST", `/api/peer-host/sessions/${bad}/approve`, JSON.stringify({ approvalKind: "interaction", requestId: "req-1", allow: true })),
        400,
        `expected 400 for approve ${bad}`,
      );
    }

    // 200 status & abort
    assert.equal((await (await fetch(`${url.origin}/api/peer-host/sessions/del-1`, {
      headers: { Authorization: headers.Authorization },
    })).json()).state, "running");
    assert.deepEqual(await (await fetch(`${url.origin}/api/peer-host/sessions/del-1/abort`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    })).json(), { ok: true, state: "aborted" });
    assert.equal(received.abort, "del-1");

    // Empty-body POST without Content-Type (matching pi-link PeerP2pRequest::SessionAbort) succeeds with 200;
    // non-JSON Content-Type is rejected with 415, and cross-origin CSRF without Content-Type is rejected with 403.
    const emptyAbortRes = await fetch(`${url.origin}/api/peer-host/sessions/del-1/abort`, {
      method: "POST",
      headers: { Authorization: headers.Authorization, Origin: url.origin },
    });
    assert.equal(emptyAbortRes.status, 200);
    assert.deepEqual(await emptyAbortRes.json(), { ok: true, state: "aborted" });
    assert.equal((await fetch(`${url.origin}/api/peer-host/sessions/del-1/abort`, {
      method: "POST",
      headers: { Authorization: headers.Authorization, Origin: url.origin, "Content-Type": "text/plain" },
      body: "abort",
    })).status, 415);
    assert.equal((await fetch(`${url.origin}/api/peer-host/sessions/del-1/abort`, {
      method: "POST",
      headers: { Authorization: headers.Authorization, Origin: "https://evil.example" },
    })).status, 403);

    // 409 already_resolved passthrough on approve
    const conflictRes = await fetch(`${url.origin}/api/peer-host/sessions/del-1/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approvalKind: "interaction", requestId: "already-done", allow: true }),
    });
    assert.equal(conflictRes.status, 409);
    assert.equal((await conflictRes.json()).errorCode, "already_resolved");

    // 200 approve with explicit value
    const approveRes = await fetch(`${url.origin}/api/peer-host/sessions/del-1/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        approvalKind: "interaction",
        requestId: "req-1",
        pluginId: "builtin.terminal",
        allow: true,
        value: { allow: true, extra: 1 },
      }),
    });
    assert.equal(approveRes.status, 200);
    assert.deepEqual(received.approve, {
      sessionId: "del-1",
      input: {
        approvalKind: "interaction",
        requestId: "req-1",
        pluginId: "builtin.terminal",
        allow: true,
        value: { allow: true, extra: 1 },
      },
    });
  } finally {
    await bridge.close();
  }
});

test("local /api/peers/sessions/*, /api/peers/delegations/read, and /api/peers/fleet?refresh=1 enforce guards, passthrough errorCodes, and refresh fleet on approve/409", async () => {
  const { PeerAdapterClientError } = await import("../../src/server/peers/peer-adapter-client.ts");
  const fleetCalls: Array<{ force?: boolean } | undefined> = [];
  const reads: Array<{ peerId: string; sessionId: string }> = [];
  const bridge = await startBridge({
    ...capabilities,
    snapshot: fixture,
    send() {},
    abort() {},
    async newSession() {},
    peerFleet: async (options) => {
      fleetCalls.push(options);
      return {
        configured: true,
        localHostname: "local-box",
        machines: [],
        pendingApprovals: [],
        jobs: [],
        delegations: [],
        syncedAt: "2026-12-25T00:00:00.000Z",
      };
    },
    peerDelegateSession: async (input) => {
      if (input.workspacePath === "/denied") {
        throw new PeerAdapterClientError("peer_request_failed", "Denied", { status: 403, errorCode: "unregistered_workspace" });
      }
      return {
        sessionId: "del-2",
        workspaceId: "ws-2",
        workspacePath: input.workspacePath ?? "/scratch",
        title: "[委派] Task",
        status: "running",
        createdAt: "2026-12-25T00:00:00.000Z",
      };
    },
    peerDelegatedSessionStatus: async (_peerId, sessionId) => ({
      sessionId,
      state: "done",
      summary: "All good",
      pendingApprovals: [],
      updatedAt: "2026-12-25T00:00:02.000Z",
    }),
    peerAbortDelegatedSession: async () => ({ ok: true, state: "aborted" }),
    peerApproveDelegatedSession: async (input) => {
      if (input.requestId === "stale-req") {
        throw new PeerAdapterClientError("peer_request_failed", "Already resolved", { status: 409, errorCode: "already_resolved" });
      }
      return { ok: true };
    },
    peerMarkDelegationRead: (peerId, sessionId) => {
      reads.push({ peerId, sessionId });
    },
  }, webRoot);
  try {
    const url = new URL(bridge.url);
    const headers = {
      Authorization: `Bearer ${url.hash.slice(1)}`,
      Origin: url.origin,
      "Content-Type": "application/json",
    };

    // ?refresh=1 passes { force: true }
    assert.equal((await fetch(`${url.origin}/api/peers/fleet?refresh=1`, {
      headers: { Authorization: headers.Authorization },
    })).status, 200);
    assert.deepEqual(fleetCalls.at(-1), { force: true });

    // CSRF rejection
    assert.equal((await fetch(`${url.origin}/api/peers/sessions/delegate`, {
      method: "POST",
      headers: { ...headers, Origin: "https://evil.example" },
      body: JSON.stringify({ peerId: "peer-1", prompt: "go" }),
    })).status, 403);
    assert.equal((await fetch(`${url.origin}/api/peers/delegations/read`, {
      method: "POST",
      headers: { ...headers, Origin: "https://evil.example" },
      body: JSON.stringify({ peerId: "peer-1", sessionId: "del-2" }),
    })).status, 403);

    // 403 unregistered_workspace passthrough from PeerAdapterClientError
    const deniedRes = await fetch(`${url.origin}/api/peers/sessions/delegate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ peerId: "peer-1", workspacePath: "/denied", prompt: "go" }),
    });
    assert.equal(deniedRes.status, 403);
    assert.equal((await deniedRes.json()).errorCode, "unregistered_workspace");

    // 200 delegate
    assert.equal((await fetch(`${url.origin}/api/peers/sessions/delegate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ peerId: "peer-1", prompt: "go" }),
    })).status, 200);

    // 400 invalid query params on status & 200 valid
    assert.equal((await fetch(`${url.origin}/api/peers/sessions/status?peerId=..&sessionId=del-2`, {
      headers: { Authorization: headers.Authorization },
    })).status, 400);
    assert.equal((await (await fetch(`${url.origin}/api/peers/sessions/status?peerId=peer-1&sessionId=del-2`, {
      headers: { Authorization: headers.Authorization },
    })).json()).state, "done");

    // abort
    assert.deepEqual(await (await fetch(`${url.origin}/api/peers/sessions/abort`, {
      method: "POST",
      headers,
      body: JSON.stringify({ peerId: "peer-1", sessionId: "del-2" }),
    })).json(), { ok: true, state: "aborted" });

    // approve refreshes fleet on 200
    const countBeforeApprove = fleetCalls.length;
    assert.equal((await fetch(`${url.origin}/api/peers/sessions/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ peerId: "peer-1", sessionId: "del-2", approvalKind: "hosted_execute", requestId: "ok-req", allow: true }),
    })).status, 200);
    assert.equal(fleetCalls.length, countBeforeApprove + 1);
    assert.deepEqual(fleetCalls.at(-1), { force: true });

    // approve preserves 409 already_resolved AND refreshes fleet
    const staleRes = await fetch(`${url.origin}/api/peers/sessions/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ peerId: "peer-1", sessionId: "del-2", approvalKind: "hosted_execute", requestId: "stale-req", allow: true }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal((await staleRes.json()).errorCode, "already_resolved");
    assert.equal(fleetCalls.length, countBeforeApprove + 2);
    assert.deepEqual(fleetCalls.at(-1), { force: true });

    // delegations/read
    assert.deepEqual(await (await fetch(`${url.origin}/api/peers/delegations/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ peerId: "peer-1", sessionId: "del-2" }),
    })).json(), { ok: true });
    assert.deepEqual(reads, [{ peerId: "peer-1", sessionId: "del-2" }]);
  } finally {
    await bridge.close();
  }
});

test("workspace lock contention returns HTTP 409 without reporting an unexpected telemetry error", async () => {
  const reported: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => { reported.push(...batch); return true; },
  });
  const bridge = await startBridge({
    ...capabilities,
    snapshot: () => ({ ...fixture(), idle: true }),
    send() {},
    abort() {},
    async newSession() {},
    async addWorkspace() { throw new WorkspaceRegistryLockedError(); },
  }, webRoot, telemetry);
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    const response = await fetch(`${url.origin}/api/workspace/add`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "session-a", path: "/tmp/pi-project", create: false }),
    });
    assert.equal(response.status, 409);
    const body = await response.json() as { error?: string; errorCode?: string };
    assert.equal(body.error, WORKSPACE_REGISTRY_LOCKED_MESSAGE);
    assert.equal(body.errorCode, "validation_error");
    await telemetry.flush();
    assert.equal(reported.length, 0);
  } finally {
    await bridge.close();
  }
});

test("bridge.publish does not double-capture synthetic Agent execution failed telemetry for already-reported or correlated error events", async () => {
  const reported: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => { reported.push(...batch); return true; },
  });
  const bridge = await startBridge({
    ...capabilities,
    snapshot: () => ({ ...fixture(), idle: true }),
    send() {},
    abort() {},
    async newSession() {},
  }, webRoot, telemetry);
  try {
    bridge.publish({ type: "error", message: "already reported extension diagnostic", errorReported: true });
    bridge.publish({ type: "error", message: "already correlated resume error", errorId: "a".repeat(32) });
    await telemetry.flush();
    assert.equal(reported.length, 0, `expected zero synthetic Agent execution failed events, got: ${JSON.stringify(reported)}`);
  } finally {
    await bridge.close();
  }
});
