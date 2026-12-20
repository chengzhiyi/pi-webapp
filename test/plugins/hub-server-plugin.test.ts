import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BUILTIN_IDS } from "../../src/contracts/plugins.ts";
import { builtinServerPlugins } from "../../src/plugins/builtin/server.ts";
import type { HubStatusView } from "../../src/plugins/builtin/hub/contract/types.ts";
import {
  deriveIrohEd25519PublicKeyHex,
} from "../../src/plugins/builtin/hub/server/auth-controller.ts";
import { HubDaemonSupervisor } from "../../src/plugins/builtin/hub/server/daemon-supervisor.ts";
import { createHubPlugin } from "../../src/plugins/builtin/hub/server/plugin.ts";
import {
  HubStateStore,
  type HubState,
  type PiLinkConfig,
} from "../../src/plugins/builtin/hub/server/state-store.ts";
import { PluginPreferences } from "../../src/server/plugins/registry/preferences.ts";
import { ServerPluginRegistry } from "../../src/server/plugins/registry/registry.ts";
import type { PluginRequestContext, ServerPlugin } from "../../src/server/plugins/registry/server-plugin.ts";

const SECRET_TOKEN = "super_secret_device_token_abc123";
const SECRET_IROH_KEY = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const MACHINE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_MACHINE_ID = "99999999-9999-4999-8999-999999999999";
const USER_ID = "22222222-2222-4222-8222-222222222222";

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function getFreePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => srv.close((err) => err ? reject(err) : resolve()));
  return port;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { error: String(error) });
      else res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())),
  };
}

function sampleConfig(hubUrl: string, machineId = MACHINE_ID): PiLinkConfig {
  return {
    hub_url: hubUrl,
    machine_id: machineId,
    user_id: USER_ID,
    machine_name: "dev-mac",
    device_token: SECRET_TOKEN,
    iroh_secret_key_hex: SECRET_IROH_KEY,
    hub_ticket_public_key: "ab".repeat(32),
    relay_urls: ["https://relay.pi.emath.top"],
    auto_start_pi_webapp: false,
    pi_webapp_start_cmd: null,
    agent_dir: null,
  };
}

function sampleState(hubUrl: string, overrides: Partial<HubState> = {}): HubState {
  return {
    hubUrl,
    configOwnership: "managed",
    user: {
      id: USER_ID,
      email: "owner@example.com",
      displayName: "Owner",
      planTier: "free",
      createdAt: "2026-12-20T00:00:00Z",
    },
    capabilities: {
      remoteLink: {
        enabled: true,
        downloadManifestUrl: `${hubUrl}/downloads/pi-link/manifest.json`,
      },
      modelGateway: {
        enabled: false,
        baseUrl: null,
      },
    },
    irohNodeId: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
    autoStartRemoteLink: true,
    lastSyncedAt: "2026-12-20T12:00:00Z",
    ...overrides,
  };
}

function createMockHubHandler(state: { meStatus: number; meCalls: number; machinesCalls: number; hubUrl: string }) {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/api/v1/me") {
      state.meCalls += 1;
      if (state.meStatus !== 200) {
        sendJson(res, state.meStatus, { error: "revoked" });
        return;
      }
      sendJson(res, 200, {
        user: {
          id: USER_ID,
          email: "owner@example.com",
          display_name: "Owner",
          plan_tier: "free",
          created_at: "2026-12-20T00:00:00Z",
        },
        hub_ticket_public_key: "ab".repeat(32),
        relay_urls: ["https://relay.pi.emath.top"],
        capabilities: {
          remote_link: {
            enabled: true,
            download_manifest_url: `${state.hubUrl}/downloads/pi-link/manifest.json`,
          },
          model_gateway: {
            enabled: false,
          },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/machines") {
      state.machinesCalls += 1;
      if (state.meStatus === 401) {
        sendJson(res, 401, { error: "revoked" });
        return;
      }
      sendJson(res, 200, [
        {
          id: MACHINE_ID,
          user_id: USER_ID,
          name: "dev-mac",
          tags: [],
          iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
          os: "macos",
          arch: "aarch64",
          hostname: "dev-mac.local",
          direct_addrs: [],
          relay_url: "https://relay.pi.emath.top",
          pi_webapp_running: true,
          pi_webapp_version: "0.1.68",
          online: true,
          last_seen_at: "2026-12-20T12:00:00Z",
          revoked_at: null,
          created_at: "2026-12-20T00:00:00Z",
        },
      ]);
      return;
    }
    sendJson(res, 404, { error: "not found" });
  };
}

async function dispatchPlugin(
  plugin: ServerPlugin,
  path: string,
  body: Record<string, unknown> = {},
): Promise<{ status: number; body: unknown }> {
  let status = 0;
  let payload: unknown;
  const ctx: PluginRequestContext = {
    path,
    body: { sessionId: "test-session", ...body },
    res: {} as ServerResponse,
    snapshot: () => ({
      sessionId: "test-session",
      cwd: "/tmp",
      idle: true,
      model: null,
      thinkingLevel: "off",
      messages: [],
      pendingInteractions: [],
    }) as unknown as ReturnType<PluginRequestContext["snapshot"]>,
    busyWorkspaces: () => [],
    json(s: number, value: unknown) {
      status = s;
      payload = value;
    },
  };
  await plugin.handle(ctx);
  return { status, body: payload };
}

async function writeFakePiLink(dir: string, options: { pidLogPath?: string; exitAfterMs?: number } = {}): Promise<string> {
  const scriptPath = join(dir, "pi-link");
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const configPath = flag("--config");
const bridgePort = Number(flag("--bridge-port") || "47920");
const cfg = JSON.parse(readFileSync(configPath, "utf8"));
${options.pidLogPath ? `appendFileSync(${JSON.stringify(options.pidLogPath)}, String(process.pid) + "\\n");` : ""}
${options.exitAfterMs !== undefined ? `setTimeout(() => process.exit(1), ${options.exitAfterMs});` : ""}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/local/status") {
    const body = JSON.stringify({
      running: true,
      machine_id: cfg.machine_id,
      machine_name: cfg.machine_name,
      iroh_node_id: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
      hub_url: cfg.hub_url,
      active_proxies: [],
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (req.method === "POST" && req.url === "/local/open") {
    const body = JSON.stringify({
      url: "http://127.0.0.1:54321/#token=remote",
      link_type: "direct",
      target_machine_name: "studio-mac",
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(bridgePort, "127.0.0.1");
const shutdown = () => server.close(() => process.exit(0));
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;
  await writeFile(scriptPath, script, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Expected process ${pid} to exit within ${timeoutMs}ms`);
}

test("unauthenticated_status_emits_zero_outbound_network_and_creates_no_dir", async (t) => {
  const parentDir = await makeTempDir("pi-hub-empty-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const missingHubDir = join(parentDir, "nonexistent-hub-dir");
  t.after(async () => {
    await rm(parentDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  });

  let fetchCalls = 0;
  const fetchSpy: typeof fetch = async () => {
    fetchCalls += 1;
    throw new Error("unexpected outbound network request");
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = fetchSpy;
  t.after(() => { globalThis.fetch = origFetch; });

  const bridgePort = await getFreePort();
  const plugin = createHubPlugin({
    hubDir: missingHubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: missingHubDir, PI_HUB_BRIDGE_PORT: String(bridgePort) },
    fetchImpl: fetchSpy,
  });
  t.after(() => plugin.close?.());

  const res = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(res.status, 200);
  const view = res.body as HubStatusView;
  assert.equal(view.authState, "logged_out");
  assert.equal(view.hasCliConfig, false);
  assert.equal(fetchCalls, 0);
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes("device_token"), false);
  assert.equal(serialized.includes("iroh_secret_key_hex"), false);
  await assert.rejects(() => stat(missingHubDir), { code: "ENOENT" });
});

test("external_daemon_attach_vs_port_conflict", async (t) => {
  const hubDir = await makeTempDir("pi-hub-ext-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const pidLogPath = join(binDir, "spawned.pids");
  const fakeBin = await writeFakePiLink(binDir, { pidLogPath });

  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const hub = await startHttpServer(createMockHubHandler(hubState));
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  let advertisedMachineId = MACHINE_ID;
  const mockBridge = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 200, {
        running: true,
        machine_id: advertisedMachineId,
        machine_name: "external-mac",
        iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
        hub_url: hub.url,
        active_proxies: [],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/local/open") {
      sendJson(res, 200, {
        url: "http://127.0.0.1:59999/#remote",
        link_type: "relay",
        target_machine_name: "studio-mac",
      });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => mockBridge.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url, MACHINE_ID));
  await store.writeHubState(sampleState(hub.url, { configOwnership: "imported" }));

  const env = { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(mockBridge.port), PI_LINK_BIN: fakeBin };
  const plugin = createHubPlugin({ hubDir, agentDir, bridgePort: mockBridge.port, env });
  t.after(() => plugin.close?.());

  // 1. Matching machine_id attaches in external mode and supports machine-open.
  const statusRes = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(statusRes.status, 200);
  const view = statusRes.body as HubStatusView;
  assert.equal(view.authState, "authenticated");
  assert.equal(view.daemon.state, "running");
  assert.equal(view.daemon.bridgeReachable, true);
  assert.equal(view.daemon.pid, null);

  const openRes = await dispatchPlugin(plugin, "/api/hub/machine-open", { targetMachineId: OTHER_MACHINE_ID });
  assert.equal(openRes.status, 200);
  assert.deepEqual(openRes.body, {
    url: "http://127.0.0.1:59999/#remote",
    linkType: "relay",
    targetMachineName: "studio-mac",
  });

  // Logout detaches without killing the external daemon or deleting imported pi-link.json.
  const logoutRes = await dispatchPlugin(plugin, "/api/hub/logout");
  assert.equal(logoutRes.status, 200);
  assert.equal((logoutRes.body as HubStatusView).authState, "logged_out");
  const probeAfterLogout = await fetch(`http://127.0.0.1:${mockBridge.port}/local/status`);
  assert.equal(probeAfterLogout.status, 200);
  assert.ok((await store.readPiLinkConfig()).ok && (await store.readPiLinkConfig() as { ok: true; value: PiLinkConfig }).value);

  // 2. Mismatched machine_id reports port_conflict and does NOT spawn pi-link.
  advertisedMachineId = OTHER_MACHINE_ID;
  const supervisor = new HubDaemonSupervisor({ agentDir, bridgePort: mockBridge.port, env });
  t.after(() => supervisor.stop());
  const conflictSnap = await supervisor.ensureRunning({
    binaryPath: fakeBin,
    configPath: store.piLinkConfigPath,
    machineId: MACHINE_ID,
  });
  assert.equal(conflictSnap.state, "port_conflict");
  assert.equal(conflictSnap.mode, "none");
  assert.equal(conflictSnap.error, `本地桥接端口 ${mockBridge.port} 已被其他实例占用`);
  await assert.rejects(() => stat(pidLogPath), { code: "ENOENT" });
});

test("remote_revocation_401_stops_managed_daemon_and_enters_revoked_state", async (t) => {
  const hubDir = await makeTempDir("pi-hub-revoked-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const fakeBin = await writeFakePiLink(binDir);
  const bridgePort = await getFreePort();
  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const hub = await startHttpServer(createMockHubHandler(hubState));
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort), PI_LINK_BIN: fakeBin },
  });
  t.after(() => plugin.close?.());

  const initial = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(initial.status, 200);
  const initialView = initial.body as HubStatusView;
  assert.equal(initialView.authState, "authenticated");
  assert.equal(initialView.daemon.state, "running");
  assert.ok(initialView.daemon.pid && isPidAlive(initialView.daemon.pid));
  const managedPid = initialView.daemon.pid;

  // Flip Hub to 401 revoked.
  hubState.meStatus = 401;
  const revokedRes = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(revokedRes.status, 200);
  const revokedView = revokedRes.body as HubStatusView;
  assert.equal(revokedView.authState, "revoked");
  assert.equal(revokedView.daemon.state, "stopped");
  assert.equal(revokedView.daemon.bridgeReachable, false);
  await waitForPidExit(managedPid);

  // Subsequent status calls must NOT enter a 401 retry loop.
  const callsAtRevocation = hubState.meCalls;
  const secondRevoked = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal((secondRevoked.body as HubStatusView).authState, "revoked");
  assert.equal(hubState.meCalls, callsAtRevocation);
});

test("missing_launcher_json_reports_unsupported_launch_mode", async (t) => {
  const hubDir = await makeTempDir("pi-hub-nolauncher-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  });

  const bridgePort = await getFreePort();
  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort) },
  });
  t.after(() => plugin.close?.());

  const res = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(res.status, 200);
  assert.equal((res.body as HubStatusView).daemon.exposure, "unsupported_launch_mode");
});

test("disable_and_close_stop_managed_daemon_and_concurrent_toggles_serialize", async (t) => {
  const hubDir = await makeTempDir("pi-hub-toggle-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const pidLogPath = join(binDir, "spawned.pids");
  const fakeBin = await writeFakePiLink(binDir, { pidLogPath });
  const bridgePort = await getFreePort();
  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const hub = await startHttpServer(createMockHubHandler(hubState));
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url, { autoStartRemoteLink: false }));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort), PI_LINK_BIN: fakeBin },
  });

  // Rapidly fire alternating toggles; final toggle is enabled: true, then disable() / close() tear everything down.
  const results = await Promise.all([
    dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: true }),
    dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: false }),
    dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: true }),
    dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: false }),
    dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: true }),
  ]);
  for (const r of results) assert.equal(r.status, 200);

  const afterToggle = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal((afterToggle.body as HubStatusView).daemon.state, "running");

  await plugin.disable?.();
  await plugin.close?.();

  const pidText = await readFile(pidLogPath, "utf8").catch(() => "");
  const pids = pidText.split(/\r?\n/).map((line) => Number(line.trim())).filter((n) => Number.isInteger(n) && n > 0);
  assert.ok(pids.length >= 1, "expected at least one managed pi-link spawn");
  for (const pid of pids) {
    await waitForPidExit(pid);
  }
});

test("response_never_leaks_secrets", async (t) => {
  const hubDir = await makeTempDir("pi-hub-secrets-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const fakeBin = await writeFakePiLink(binDir);
  const bridgePort = await getFreePort();
  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const hub = await startHttpServer(createMockHubHandler(hubState));
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort), PI_LINK_BIN: fakeBin },
  });
  t.after(() => plugin.close?.());

  const res = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(res.status, 200);
  const serialized = JSON.stringify(res.body);
  assert.equal(serialized.includes("device_token"), false);
  assert.equal(serialized.includes("iroh_secret_key_hex"), false);
  assert.equal(serialized.includes(SECRET_TOKEN), false);
  assert.equal(serialized.includes(SECRET_IROH_KEY), false);
});

test("builtin_registration_action_routes_and_import_guards_managed_config", async (t) => {
  const hubDir = await makeTempDir("pi-hub-routes-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const prefsDir = await makeTempDir("pi-hub-prefs-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(prefsDir, { recursive: true, force: true });
  });

  const plugins = builtinServerPlugins();
  const registry = new ServerPluginRegistry(plugins, new PluginPreferences(join(prefsDir, "plugins.json")));
  const expectedActions = [
    "status",
    "login-start",
    "login-import",
    "login-cancel",
    "logout",
    "capability-toggle",
    "machine-open",
  ];
  for (const action of expectedActions) {
    assert.equal(registry.actionRoute(BUILTIN_IDS.hub, action), `/api/hub/${action}`);
  }
  await registry.close();

  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const hub = await startHttpServer(createMockHubHandler(hubState));
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url, { configOwnership: "managed", autoStartRemoteLink: false }));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort: await getFreePort(),
    env: { PI_HUB_DIR: hubDir },
  });
  t.after(() => plugin.close?.());

  const rejected = await dispatchPlugin(plugin, "/api/hub/login-import");
  assert.equal(rejected.status, 409);
  const currentState = await store.readHubState();
  assert.equal(currentState.ok, true);
  assert.equal((currentState as { ok: true; value: HubState }).value.configOwnership, "managed");
});

test("daemon_supervisor_backoff_caps_after_max_crashes", async (t) => {
  const hubDir = await makeTempDir("pi-hub-backoff-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const pidLogPath = join(binDir, "crash.pids");
  const fakeBin = await writeFakePiLink(binDir, { pidLogPath, exitAfterMs: 120 });
  const bridgePort = await getFreePort();
  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig("http://127.0.0.1:1"));

  const supervisor = new HubDaemonSupervisor({
    agentDir,
    bridgePort,
    env: { PI_HUB_BRIDGE_PORT: String(bridgePort) },
    baseBackoffMs: 20,
    maxBackoffMs: 60,
    maxRestarts: 2,
    readyPollIntervalMs: 20,
    readyTimeoutMs: 2000,
  });
  t.after(() => supervisor.stop());

  const started = await supervisor.ensureRunning({
    binaryPath: fakeBin,
    configPath: store.piLinkConfigPath,
    machineId: MACHINE_ID,
  });
  assert.equal(started.state, "running");

  await new Promise((resolve) => setTimeout(resolve, 900));
  const finalSnap = supervisor.snapshot();
  assert.equal(finalSnap.state, "error");
  assert.equal(finalSnap.bridgeReachable, false);

  const pids = (await readFile(pidLogPath, "utf8"))
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  // 1 initial launch + maxRestarts (2) = 3 total launches, never unbounded.
  assert.equal(pids.length, 3);
});
