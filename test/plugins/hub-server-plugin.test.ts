import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { BUILTIN_IDS } from "../../src/contracts/plugins.ts";
import { builtinServerPlugins } from "../../src/plugins/builtin/server.ts";
import type { HubStatusView } from "../../src/plugins/builtin/hub/contract/types.ts";
import {
  deriveIrohEd25519PublicKeyHex,
} from "../../src/plugins/builtin/hub/server/auth-controller.ts";
import { HubDaemonSupervisor } from "../../src/plugins/builtin/hub/server/daemon-supervisor.ts";
import { platformKey } from "../../src/plugins/builtin/hub/server/pi-link-provisioner.ts";
import { createHubPlugin } from "../../src/plugins/builtin/hub/server/plugin.ts";
import {
  HubStateStore,
  type HubState,
  type PiLinkConfig,
} from "../../src/plugins/builtin/hub/server/state-store.ts";
import { PluginPreferences } from "../../src/server/plugins/registry/preferences.ts";
import { ServerPluginRegistry } from "../../src/server/plugins/registry/registry.ts";
import type { PluginRequestContext, ServerPlugin } from "../../src/server/plugins/registry/server-plugin.ts";

const execFileAsync = promisify(execFile);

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

async function writeFakePiLink(
  dir: string,
  options: { pidLogPath?: string; exitAfterMs?: number; exitAfterReadyMs?: number; version?: string; versionLogPath?: string } = {},
): Promise<string> {
  const scriptPath = join(dir, "pi-link");
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const args = process.argv.slice(2);
${options.version ? `if (args.includes("--version")) { process.stdout.write("pi-link ${options.version}\\n"); process.exit(0); }` : ""}
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const configPath = flag("--config");
const bridgePort = Number(flag("--bridge-port") || "47920");
const cfg = JSON.parse(readFileSync(configPath, "utf8"));
${options.pidLogPath ? `appendFileSync(${JSON.stringify(options.pidLogPath)}, String(process.pid) + "\\n");` : ""}
${options.versionLogPath && options.version ? `appendFileSync(${JSON.stringify(options.versionLogPath)}, "${options.version}:" + String(process.pid) + "\\n");` : ""}
${options.exitAfterMs !== undefined ? `setTimeout(() => process.exit(1), ${options.exitAfterMs});` : ""}
let exitScheduled = false;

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
    ${options.exitAfterReadyMs !== undefined ? `res.once("finish", () => { if (!exitScheduled) { exitScheduled = true; setTimeout(() => process.exit(1), ${options.exitAfterReadyMs}); } });` : ""}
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

async function waitForPidExit(pid: number, timeoutMs = 6000): Promise<void> {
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

test("daemon_supervisor_authenticates_bridge_probe_and_open_with_peer_adapter_token_under_sec_fetch_guard", async (t) => {
  const agentDir = await makeTempDir("pi-hub-bridge-auth-");
  t.after(() => rm(agentDir, { recursive: true, force: true }));

  const adapterToken = "loopback_adapter_secret_token_999";
  let sawSecFetchHeader = false;
  const guardedBridge = await startHttpServer((req, res) => {
    const hasSecFetch = Boolean(req.headers["sec-fetch-mode"] || req.headers["sec-fetch-site"] || req.headers["sec-fetch-dest"]);
    if (hasSecFetch) sawSecFetchHeader = true;
    const validBearer = req.headers.authorization === `Bearer ${adapterToken}`;
    if (!req.headers.origin && hasSecFetch && !validBearer) {
      sendJson(res, 403, { error: "missing allowed origin header" });
      return;
    }
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 200, {
        running: true,
        machine_id: MACHINE_ID,
        machine_name: "local-mac",
        iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
        hub_url: "https://hub.pi.emath.top",
        active_proxies: [],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/local/open") {
      sendJson(res, 200, {
        url: "http://127.0.0.1:59998/#remote",
        link_type: "direct",
        target_machine_name: "studio-mac",
      });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => guardedBridge.close());

  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(
    join(agentDir, "pi-web", "peer-adapter.json"),
    JSON.stringify({ url: `http://127.0.0.1:${guardedBridge.port}`, token: adapterToken }),
    "utf8",
  );

  const supervisor = new HubDaemonSupervisor({
    agentDir,
    bridgePort: guardedBridge.port,
    env: { PI_HUB_BRIDGE_PORT: String(guardedBridge.port) },
  });
  t.after(() => supervisor.stop());

  const attached = await supervisor.attachOrDetectConflict(MACHINE_ID);
  assert.equal(sawSecFetchHeader, true, "Node fetch should emit sec-fetch-mode in test environment");
  assert.ok(attached);
  assert.equal(attached.state, "running");
  assert.equal(attached.mode, "external");
  assert.equal(attached.bridgeReachable, true);
  assert.equal(attached.error, null);

  const opened = await supervisor.openRemoteMachine(OTHER_MACHINE_ID);
  assert.equal(opened.url, "http://127.0.0.1:59998/#remote");
});

test("daemon_supervisor_reports_bridge_auth_rejection_instead_of_port_conflict", async (t) => {
  const agentDir = await makeTempDir("pi-hub-bridge-auth-reject-");
  const binDir = await makeTempDir("pi-hub-bridge-auth-bin-");
  t.after(async () => {
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const pidLogPath = join(binDir, "spawned.pids");
  const fakeBin = await writeFakePiLink(binDir, { pidLogPath });

  const guardedBridge = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 403, { error: "missing allowed origin header" });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => guardedBridge.close());

  const supervisor = new HubDaemonSupervisor({
    agentDir,
    bridgePort: guardedBridge.port,
    env: { PI_HUB_BRIDGE_PORT: String(guardedBridge.port) },
  });
  t.after(() => supervisor.stop());

  const attachSnap = await supervisor.attachOrDetectConflict(MACHINE_ID);
  assert.ok(attachSnap);
  assert.equal(attachSnap.state, "error");
  assert.equal(attachSnap.mode, "none");
  assert.equal(attachSnap.bridgeReachable, false);
  assert.match(attachSnap.error ?? "", /鉴权失败/);
  assert.match(attachSnap.error ?? "", /missing allowed origin header/);
  assert.doesNotMatch(attachSnap.error ?? "", /已被其他实例占用/);

  const ensureSnap = await supervisor.ensureRunning({
    binaryPath: fakeBin,
    configPath: join(agentDir, "pi-link.json"),
    machineId: MACHINE_ID,
  });
  assert.equal(ensureSnap.state, "error");
  assert.equal(ensureSnap.mode, "none");
  assert.match(ensureSnap.error ?? "", /鉴权失败/);
  assert.doesNotMatch(ensureSnap.error ?? "", /已被其他实例占用/);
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
  const fakeBin = await writeFakePiLink(binDir, { pidLogPath, exitAfterReadyMs: 80 });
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
    readyTimeoutMs: 5000,
  });
  t.after(() => supervisor.stop());

  const started = await supervisor.ensureRunning({
    binaryPath: fakeBin,
    configPath: store.piLinkConfigPath,
    machineId: MACHINE_ID,
  });
  assert.equal(started.state, "running");

  const deadline = Date.now() + 8000;
  let finalSnap = supervisor.snapshot();
  while (Date.now() < deadline && finalSnap.state !== "error") {
    await new Promise((resolve) => setTimeout(resolve, 30));
    finalSnap = supervisor.snapshot();
  }
  assert.equal(finalSnap.state, "error");
  assert.equal(finalSnap.bridgeReachable, false);

  await new Promise((resolve) => setTimeout(resolve, 150));
  const pids = (await readFile(pidLogPath, "utf8"))
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  // 1 initial launch + maxRestarts (2) = 3 total launches, never unbounded.
  assert.equal(pids.length, 3);
});

test("daemon_errors_and_open_errors_redact_known_secrets", async (t) => {
  const hubDir = await makeTempDir("pi-hub-redact-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  // 1. Premature-exit stderr leaking raw device_token must be redacted in /api/hub/status.
  const failingBin = join(binDir, "pi-link");
  await writeFile(
    failingBin,
    `#!/usr/bin/env node\nprocess.stderr.write("boom token=${SECRET_TOKEN}\\n");\nprocess.exit(1);\n`,
    "utf8",
  );
  await chmod(failingBin, 0o755);

  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const hub = await startHttpServer(createMockHubHandler(hubState));
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url));

  const failingPort = await getFreePort();
  const failingPlugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort: failingPort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(failingPort), PI_LINK_BIN: failingBin },
  });
  t.after(() => failingPlugin.close?.());

  const statusRes = await dispatchPlugin(failingPlugin, "/api/hub/status");
  assert.equal(statusRes.status, 200);
  const statusView = statusRes.body as HubStatusView;
  assert.equal(statusView.daemon.state, "error");
  assert.ok(statusView.daemon.error?.includes("[REDACTED]"));
  assert.equal(statusView.daemon.error?.includes(SECRET_TOKEN), false);

  // 2. /local/open error body leaking raw device_token must be redacted in /api/hub/machine-open.
  const mockBridge = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 200, {
        running: true,
        machine_id: MACHINE_ID,
        machine_name: "ext",
        iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
        hub_url: hub.url,
        active_proxies: [],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/local/open") {
      sendJson(res, 502, { error: `upstream failed token=${SECRET_TOKEN}` });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => mockBridge.close());

  const openPlugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort: mockBridge.port,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(mockBridge.port) },
  });
  t.after(() => openPlugin.close?.());

  // Call /api/hub/machine-open directly on a fresh plugin instance (cold start, no prior /api/hub/status).
  const openRes = await dispatchPlugin(openPlugin, "/api/hub/machine-open", { targetMachineId: OTHER_MACHINE_ID });
  assert.equal(openRes.status, 502);
  const serialized = JSON.stringify(openRes.body);
  assert.ok(serialized.includes("[REDACTED]"));
  assert.equal(serialized.includes(SECRET_TOKEN), false);
});

test("status_polling_does_not_reset_backoff_or_bypass_max_restarts", async (t) => {
  const hubDir = await makeTempDir("pi-hub-poll-backoff-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const pidLogPath = join(binDir, "poll-crash.pids");
  const fakeBin = await writeFakePiLink(binDir, { pidLogPath, exitAfterReadyMs: 80 });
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
    supervisorOptions: {
      baseBackoffMs: 600,
      maxBackoffMs: 1000,
      maxRestarts: 1,
      readyPollIntervalMs: 20,
      readyTimeoutMs: 5000,
    },
  });
  t.after(() => plugin.close?.());

  const readPids = async () =>
    (await readFile(pidLogPath, "utf8").catch(() => ""))
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);

  // Initial status starts launch #1.
  const first = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal((first.body as HubStatusView).daemon.state, "running");
  assert.equal((await readPids()).length, 1);

  // Wait for launch #1 to exit into backoff window (600ms), then poll repeatedly.
  await waitForPidExit((await readPids())[0]!);
  await dispatchPlugin(plugin, "/api/hub/status");
  await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal((await readPids()).length, 1, "passive status polls must not cancel backoff timer and respawn immediately");

  // Wait for the single allowed retry (#2) to launch, crash, and exhaust maxRestarts.
  const deadline = Date.now() + 8000;
  let lastView: HubStatusView | null = null;
  while (Date.now() < deadline) {
    const res = await dispatchPlugin(plugin, "/api/hub/status");
    lastView = res.body as HubStatusView;
    if ((await readPids()).length >= 2 && lastView.daemon.state === "error") break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.equal(lastView?.daemon.state, "error");
  assert.equal((await readPids()).length, 2);

  // Further passive status polls must NOT bypass maxRestarts.
  await dispatchPlugin(plugin, "/api/hub/status");
  await dispatchPlugin(plugin, "/api/hub/status");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await readPids()).length, 2);
});

test("concurrent_logout_and_capability_toggle_leaves_clean_state_and_no_orphans", async (t) => {
  const hubDir = await makeTempDir("pi-hub-logout-race-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const pidLogPath = join(binDir, "race.pids");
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
  t.after(() => plugin.close?.());

  await Promise.all([
    dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: true }),
    dispatchPlugin(plugin, "/api/hub/logout"),
  ]);

  assert.deepEqual(await store.readHubState(), { ok: true, value: null });
  assert.deepEqual(await store.readPiLinkConfig(), { ok: true, value: null });
  const statusRes = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal((statusRes.body as HubStatusView).authState, "logged_out");
  assert.equal((statusRes.body as HubStatusView).daemon.state, "stopped");

  const pids = (await readFile(pidLogPath, "utf8").catch(() => ""))
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  for (const pid of pids) {
    await waitForPidExit(pid);
  }
});

test("toggle_off_during_download_then_toggle_on_recovers_and_starts_daemon", async (t) => {
  const hubDir = await makeTempDir("pi-hub-dl-toggle-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const fixtureDir = await makeTempDir("pi-hub-dl-fixture-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(fixtureDir, { recursive: true, force: true });
  });

  const pidLogPath = join(fixtureDir, "dl.pids");
  await writeFakePiLink(fixtureDir, { pidLogPath });
  const archivePath = join(fixtureDir, "pi-link.tar.gz");
  await execFileAsync("tar", ["-czf", archivePath, "-C", fixtureDir, "pi-link"]);
  const archiveBuffer = await readFile(archivePath);
  const archiveSha256 = createHash("sha256").update(archiveBuffer).digest("hex");

  let downloadStartedResolve!: () => void;
  const downloadStarted = new Promise<void>((resolve) => { downloadStartedResolve = resolve; });
  let releaseDownload!: () => void;
  const downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });

  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const baseHubHandler = createMockHubHandler(hubState);
  const currentKey = platformKey();
  const hub = await startHttpServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/downloads/pi-link/manifest.json") {
      sendJson(res, 200, {
        version: "0.2.0",
        platforms: {
          [currentKey]: {
            url: `${hub.url}/downloads/pi-link/pi-link.tar.gz`,
            sha256: archiveSha256,
            size: archiveBuffer.length,
          },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/downloads/pi-link/pi-link.tar.gz") {
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": archiveBuffer.length,
      });
      const half = Math.max(1, Math.floor(archiveBuffer.length / 2));
      res.write(archiveBuffer.subarray(0, half));
      downloadStartedResolve();
      await downloadGate;
      res.end(archiveBuffer.subarray(half));
      return;
    }
    baseHubHandler(req, res);
  });
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const bridgePort = await getFreePort();
  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url, { autoStartRemoteLink: false }));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort) },
  });
  t.after(() => plugin.close?.());

  // 1. Toggle ON starts background download; wait until it enters "downloading".
  await dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: true });
  await downloadStarted;
  const dlDeadline = Date.now() + 6000;
  while (Date.now() < dlDeadline) {
    const res = await dispatchPlugin(plugin, "/api/hub/status");
    if ((res.body as HubStatusView).provision.state === "downloading") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  // 2. Toggle OFF cancels epoch and resets transient downloading state to "idle".
  const offRes = await dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: false });
  assert.equal(offRes.status, 200);
  assert.equal((offRes.body as HubStatusView).provision.state, "idle");

  // 3. Toggle ON while download is still in flight must NOT deadlock in "downloading".
  const onAgainRes = await dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: true });
  assert.equal(onAgainRes.status, 200);

  releaseDownload();

  const deadline = Date.now() + 10000;
  let finalView: HubStatusView | null = null;
  while (Date.now() < deadline) {
    const res = await dispatchPlugin(plugin, "/api/hub/status");
    finalView = res.body as HubStatusView;
    if (finalView.provision.state === "ready" && finalView.daemon.state === "running") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(finalView?.provision.state, "ready");
  assert.equal(finalView?.daemon.state, "running");

  await plugin.close?.();
  const pids = (await readFile(pidLogPath, "utf8").catch(() => ""))
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  assert.ok(pids.length >= 1);
  for (const pid of pids) await waitForPidExit(pid);
});

test("passive_status_does_not_refetch_manifest_on_unsupported_or_error_while_toggle_retries", async (t) => {
  const agentDir = await makeTempDir("pi-hub-agent-");
  const fixtureDir = await makeTempDir("pi-hub-retry-fixture-");
  const unsupHubDir = await makeTempDir("pi-hub-unsup-");
  const errHubDir = await makeTempDir("pi-hub-err-");
  t.after(async () => {
    await rm(agentDir, { recursive: true, force: true });
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(unsupHubDir, { recursive: true, force: true });
    await rm(errHubDir, { recursive: true, force: true });
  });

  const pidLogPath = join(fixtureDir, "retry.pids");
  await writeFakePiLink(fixtureDir, { pidLogPath });
  const archivePath = join(fixtureDir, "pi-link.tar.gz");
  await execFileAsync("tar", ["-czf", archivePath, "-C", fixtureDir, "pi-link"]);
  const archiveBuffer = await readFile(archivePath);
  const validSha256 = createHash("sha256").update(archiveBuffer).digest("hex");
  const badSha256 = validSha256 === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);

  const currentKey = platformKey();
  let manifestHits = 0;
  let archiveHits = 0;
  let servedSha256 = badSha256;
  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const baseHubHandler = createMockHubHandler(hubState);
  const hub = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/downloads/pi-link/manifest.json") {
      manifestHits += 1;
      sendJson(res, 200, {
        version: "0.2.0",
        platforms: {
          [currentKey]: {
            url: `${hub.url}/downloads/pi-link/pi-link.tar.gz`,
            sha256: servedSha256,
            size: archiveBuffer.length,
          },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/downloads/pi-link/pi-link.tar.gz") {
      archiveHits += 1;
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": archiveBuffer.length,
      });
      res.end(archiveBuffer);
      return;
    }
    baseHubHandler(req, res);
  });
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  async function pollUntilState(plugin: ServerPlugin, expected: string): Promise<HubStatusView> {
    const deadline = Date.now() + 8000;
    let lastView: HubStatusView | null = null;
    while (Date.now() < deadline) {
      const res = await dispatchPlugin(plugin, "/api/hub/status");
      assert.equal(res.status, 200);
      lastView = res.body as HubStatusView;
      if (lastView.provision.state === expected) return lastView;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.fail(`Expected provision state "${expected}", got "${lastView?.provision.state}"`);
  }

  // 1. Unsupported platform (win32-x64): passive polls must not re-fetch manifest.json.
  {
    const store = new HubStateStore(unsupHubDir);
    await store.writePiLinkConfig(sampleConfig(hub.url));
    await store.writeHubState(sampleState(hub.url));

    const plugin = createHubPlugin({
      hubDir: unsupHubDir,
      agentDir,
      bridgePort: await getFreePort(),
      env: { PI_HUB_DIR: unsupHubDir },
      platform: "win32",
      arch: "x64",
    });
    t.after(() => plugin.close?.());

    const unsupView = await pollUntilState(plugin, "unsupported");
    assert.equal(unsupView.provision.state, "unsupported");
    assert.equal(manifestHits, 1);

    await dispatchPlugin(plugin, "/api/hub/status");
    await dispatchPlugin(plugin, "/api/hub/status");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(manifestHits, 1, "passive status polls must not re-fetch manifest.json in unsupported state");
    assert.equal(archiveHits, 0);

    // Explicit capability-toggle retry DOES re-fetch manifest.json.
    await dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: true });
    const retryDeadline = Date.now() + 6000;
    while (Date.now() < retryDeadline && manifestHits < 2) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(manifestHits, 2, "explicit capability-toggle must retry manifest.json fetch from unsupported");
    await pollUntilState(plugin, "unsupported");
  }

  // 2. Error state (SHA256 mismatch): passive polls must not re-fetch/re-download; explicit toggle retries and succeeds.
  {
    manifestHits = 0;
    archiveHits = 0;
    servedSha256 = badSha256;

    const store = new HubStateStore(errHubDir);
    await store.writePiLinkConfig(sampleConfig(hub.url));
    await store.writeHubState(sampleState(hub.url));

    const bridgePort = await getFreePort();
    const plugin = createHubPlugin({
      hubDir: errHubDir,
      agentDir,
      bridgePort,
      env: { PI_HUB_DIR: errHubDir, PI_HUB_BRIDGE_PORT: String(bridgePort) },
    });
    t.after(() => plugin.close?.());

    const errView = await pollUntilState(plugin, "error");
    assert.match(errView.provision.error ?? "", /SHA256 mismatch/i);
    assert.equal(manifestHits, 1);
    assert.equal(archiveHits, 1);

    await dispatchPlugin(plugin, "/api/hub/status");
    await dispatchPlugin(plugin, "/api/hub/status");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(manifestHits, 1, "passive status polls must not re-fetch manifest.json in error state");
    assert.equal(archiveHits, 1, "passive status polls must not re-download tarball in error state");

    // Flip manifest to valid SHA256 and explicitly toggle remote_link ON to retry.
    servedSha256 = validSha256;
    await dispatchPlugin(plugin, "/api/hub/capability-toggle", { capability: "remote_link", enabled: true });
    const readyView = await pollUntilState(plugin, "ready");
    assert.equal(readyView.provision.state, "ready");
    assert.equal(manifestHits, 2);
    assert.equal(archiveHits, 2);

    await plugin.close?.();
    const pids = (await readFile(pidLogPath, "utf8").catch(() => ""))
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
    for (const pid of pids) await waitForPidExit(pid);
  }
});

test("open_remote_machine_aborts_on_timeout", async (t) => {
  const agentDir = await makeTempDir("pi-hub-open-timeout-");
  let releaseOpen: (() => void) | null = null;
  const mockBridge = await startHttpServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/local/open") {
      await new Promise<void>((resolve) => {
        releaseOpen = resolve;
        req.once("close", resolve);
      });
      if (!res.destroyed && !res.writableEnded) {
        sendJson(res, 200, {
          url: "http://127.0.0.1:59999/#late",
          link_type: "relay",
          target_machine_name: "late-mac",
        });
      }
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(async () => {
    releaseOpen?.();
    await mockBridge.close();
    await rm(agentDir, { recursive: true, force: true });
  });

  const supervisor = new HubDaemonSupervisor({
    agentDir,
    bridgePort: mockBridge.port,
    openTimeoutMs: 100,
    getSecrets: () => [SECRET_TOKEN],
  });
  t.after(() => supervisor.stop());

  const startedAt = Date.now();
  await assert.rejects(
    () => supervisor.openRemoteMachine(OTHER_MACHINE_ID),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Timed out opening remote machine after 100ms/);
      assert.equal(error.message.includes(SECRET_TOKEN), false);
      return true;
    },
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 4000, `expected timeout to abort quickly, took ${elapsedMs}ms`);
});

test("login_import_and_on_authenticated_clear_stale_in_flight_refresh", async (t) => {
  const hubDirImport = await makeTempDir("pi-hub-import-refresh-");
  const hubDirAuth = await makeTempDir("pi-hub-auth-refresh-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  t.after(async () => {
    await rm(hubDirImport, { recursive: true, force: true });
    await rm(hubDirAuth, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  });

  const OLD_TOKEN = "old_device_token_111111";
  const NEW_TOKEN = "new_device_token_222222";
  const authHeaders: string[] = [];
  let oldMeStartedResolve!: () => void;
  let oldMeStarted = new Promise<void>((resolve) => { oldMeStartedResolve = resolve; });
  let releaseOldMe!: () => void;
  let oldMeGate = new Promise<void>((resolve) => { releaseOldMe = resolve; });

  const hub = await startHttpServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/v1/device-bind/start") {
      sendJson(res, 200, {
        device_code: "dev-code-fresh",
        user_code: "FRSH-0001",
        verification_url: `${hub.url}/bind?code=FRSH-0001`,
        expires_in_secs: 60,
        interval_secs: 1,
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/device-bind/poll") {
      sendJson(res, 200, {
        status: "approved",
        machine_id: OTHER_MACHINE_ID,
        user_id: USER_ID,
        machine_name: "fresh-mac",
        device_token: NEW_TOKEN,
        hub_ticket_public_key: "ab".repeat(32),
        relay_urls: ["https://relay.pi.emath.top"],
        user: {
          id: USER_ID,
          email: "fresh@example.com",
          display_name: "Fresh",
          plan_tier: "free",
          created_at: "2026-12-20T00:00:00Z",
        },
        capabilities: {
          remote_link: {
            enabled: false,
            download_manifest_url: `${hub.url}/downloads/pi-link/manifest.json`,
          },
          model_gateway: { enabled: false },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/me") {
      const auth = String(req.headers.authorization ?? "");
      authHeaders.push(auth);
      if (auth === `Device ${OLD_TOKEN}`) {
        oldMeStartedResolve();
        await oldMeGate;
        if (res.destroyed || res.writableEnded) return;
      }
      sendJson(res, 200, {
        user: {
          id: USER_ID,
          email: auth === `Device ${NEW_TOKEN}` ? "new@example.com" : "old@example.com",
          display_name: auth === `Device ${NEW_TOKEN}` ? "New Owner" : "Old Owner",
          plan_tier: "free",
          created_at: "2026-12-20T00:00:00Z",
        },
        hub_ticket_public_key: "ab".repeat(32),
        relay_urls: ["https://relay.pi.emath.top"],
        capabilities: {
          remote_link: {
            enabled: false,
            download_manifest_url: `${hub.url}/downloads/pi-link/manifest.json`,
          },
          model_gateway: { enabled: false },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/machines") {
      sendJson(res, 200, []);
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => {
    releaseOldMe();
    return hub.close();
  });

  // 1. handleLoginImport clears stale inFlightRefresh from an earlier config.
  {
    const store = new HubStateStore(hubDirImport);
    await store.writePiLinkConfig({ ...sampleConfig(hub.url), device_token: OLD_TOKEN });
    await store.writeHubState(sampleState(hub.url, { configOwnership: "imported", autoStartRemoteLink: false }));

    const plugin = createHubPlugin({
      hubDir: hubDirImport,
      agentDir,
      bridgePort: await getFreePort(),
      env: { PI_HUB_DIR: hubDirImport },
    });
    t.after(() => plugin.close?.());

    const staleStatusPromise = dispatchPlugin(plugin, "/api/hub/status");
    await oldMeStarted;

    await store.writePiLinkConfig({ ...sampleConfig(hub.url, OTHER_MACHINE_ID), device_token: NEW_TOKEN });
    const importRes = await dispatchPlugin(plugin, "/api/hub/login-import");
    assert.equal(importRes.status, 200);
    assert.equal((importRes.body as HubStatusView).authState, "authenticated");
    assert.equal((importRes.body as HubStatusView).user?.email, "new@example.com");
    assert.deepEqual(authHeaders, [`Device ${OLD_TOKEN}`, `Device ${NEW_TOKEN}`]);

    releaseOldMe();
    const staleRes = await staleStatusPromise;
    assert.equal(staleRes.status, 200);
    assert.equal((staleRes.body as HubStatusView).authState, "logged_out");
  }

  // 2. onAuthenticated clears stale inFlightRefresh from an earlier config.
  {
    authHeaders.length = 0;
    oldMeStarted = new Promise<void>((resolve) => { oldMeStartedResolve = resolve; });
    oldMeGate = new Promise<void>((resolve) => { releaseOldMe = resolve; });

    const store = new HubStateStore(hubDirAuth);
    await store.writePiLinkConfig({ ...sampleConfig(hub.url), device_token: OLD_TOKEN });
    await store.writeHubState(sampleState(hub.url, { configOwnership: "imported", autoStartRemoteLink: false }));

    const plugin = createHubPlugin({
      hubDir: hubDirAuth,
      agentDir,
      bridgePort: await getFreePort(),
      env: { PI_HUB_DIR: hubDirAuth },
      openBrowser: async () => true,
      sleep: async () => {},
    });
    t.after(() => plugin.close?.());

    const staleStatusPromise = dispatchPlugin(plugin, "/api/hub/status");
    await oldMeStarted;

    const startRes = await dispatchPlugin(plugin, "/api/hub/login-start", { hubUrl: hub.url, machineName: "fresh-mac" });
    assert.equal(startRes.status, 200);
    const waitDeadline = Date.now() + 6000;
    while (Date.now() < waitDeadline) {
      const cfg = await store.readPiLinkConfig();
      const st = await store.readHubState();
      if (cfg.ok && cfg.value?.device_token === NEW_TOKEN && st.ok && st.value?.configOwnership === "managed") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Wait briefly for runPollLoop's post-write continuation to invoke onAuthenticated.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const freshRes = await dispatchPlugin(plugin, "/api/hub/status");
    assert.equal(freshRes.status, 200);
    assert.equal((freshRes.body as HubStatusView).authState, "authenticated");
    assert.equal((freshRes.body as HubStatusView).user?.email, "new@example.com");
    assert.deepEqual(authHeaders, [`Device ${OLD_TOKEN}`, `Device ${NEW_TOKEN}`]);

    releaseOldMe();
    const staleRes = await staleStatusPromise;
    assert.equal(staleRes.status, 200);
    assert.equal((staleRes.body as HubStatusView).authState, "logged_out");
  }
});

test("cached_binary_auto_upgrades_in_background_and_restarts_managed_daemon", async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const hubDir = await makeTempDir("pi-hub-autoup-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const fixtureDir = await makeTempDir("pi-hub-autoup-fixture-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(fixtureDir, { recursive: true, force: true });
  });

  const versionLogPath = join(fixtureDir, "versions.log");
  const binDir = join(hubDir, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFakePiLink(binDir, { version: "0.1.0", versionLogPath });

  const v2Dir = join(fixtureDir, "v2");
  await mkdir(v2Dir, { recursive: true });
  await writeFakePiLink(v2Dir, { version: "0.2.0", versionLogPath });
  const archivePath = join(fixtureDir, "pi-link-0.2.0.tar.gz");
  await execFileAsync("tar", ["-czf", archivePath, "-C", v2Dir, "pi-link"]);
  const archiveBuffer = await readFile(archivePath);
  const archiveSha256 = createHash("sha256").update(archiveBuffer).digest("hex");

  const currentKey = platformKey();
  let manifestHits = 0;
  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const baseHubHandler = createMockHubHandler(hubState);
  const hub = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/downloads/pi-link/manifest.json") {
      manifestHits += 1;
      sendJson(res, 200, {
        version: "0.2.0",
        platforms: {
          [currentKey]: {
            url: `${hub.url}/downloads/pi-link/pi-link-0.2.0.tar.gz`,
            sha256: archiveSha256,
            size: archiveBuffer.length,
          },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/downloads/pi-link/pi-link-0.2.0.tar.gz") {
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": archiveBuffer.length,
      });
      res.end(archiveBuffer);
      return;
    }
    baseHubHandler(req, res);
  });
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const bridgePort = await getFreePort();
  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort) },
  });
  t.after(() => plugin.close?.());

  const initial = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(initial.status, 200);
  const initialView = initial.body as HubStatusView;
  assert.equal(initialView.daemon.state, "running");

  const deadline = Date.now() + 12000;
  let upgradedLines: string[] = [];
  let lastView: HubStatusView | null = null;
  while (Date.now() < deadline) {
    const raw = await readFile(versionLogPath, "utf8").catch(() => "");
    upgradedLines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const res = await dispatchPlugin(plugin, "/api/hub/status");
    lastView = res.body as HubStatusView;
    if (
      upgradedLines.length >= 2 &&
      lastView.daemon.state === "running" &&
      lastView.provision.state === "ready" &&
      lastView.provision.version === "0.2.0"
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }

  assert.equal(upgradedLines.length, 2, `expected 0.1.0 then 0.2.0 spawns, got: ${upgradedLines.join(", ")}`);
  const [oldEntry, newEntry] = upgradedLines;
  assert.match(oldEntry ?? "", /^0\.1\.0:\d+$/);
  assert.match(newEntry ?? "", /^0\.2\.0:\d+$/);
  const oldPid = Number(oldEntry?.split(":")[1]);
  const newPid = Number(newEntry?.split(":")[1]);
  await waitForPidExit(oldPid);
  assert.equal(isPidAlive(newPid), true);
  assert.equal(lastView?.provision.state, "ready");
  assert.equal(lastView?.provision.version, "0.2.0");
  assert.equal(lastView?.daemon.state, "running");
  assert.equal(manifestHits, 1, "background upgrade check must be deduplicated for the current manifestUrl");

  const { stdout } = await execFileAsync(join(binDir, "pi-link"), ["--version"]);
  assert.equal(stdout.trim(), "pi-link 0.2.0");

  await plugin.close?.();
  await waitForPidExit(newPid);
});

test("cached_binary_auto_upgrade_leaves_external_daemon_untouched", async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const hubDir = await makeTempDir("pi-hub-ext-up-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const fixtureDir = await makeTempDir("pi-hub-ext-up-fixture-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(fixtureDir, { recursive: true, force: true });
  });

  const versionLogPath = join(fixtureDir, "ext-versions.log");
  const binDir = join(hubDir, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFakePiLink(binDir, { version: "0.1.0", versionLogPath });

  const v2Dir = join(fixtureDir, "v2");
  await mkdir(v2Dir, { recursive: true });
  await writeFakePiLink(v2Dir, { version: "0.2.0", versionLogPath });
  const archivePath = join(fixtureDir, "pi-link-0.2.0.tar.gz");
  await execFileAsync("tar", ["-czf", archivePath, "-C", v2Dir, "pi-link"]);
  const archiveBuffer = await readFile(archivePath);
  const archiveSha256 = createHash("sha256").update(archiveBuffer).digest("hex");

  const currentKey = platformKey();
  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const baseHubHandler = createMockHubHandler(hubState);
  const hub = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/downloads/pi-link/manifest.json") {
      sendJson(res, 200, {
        version: "0.2.0",
        platforms: {
          [currentKey]: {
            url: `${hub.url}/downloads/pi-link/pi-link-0.2.0.tar.gz`,
            sha256: archiveSha256,
            size: archiveBuffer.length,
          },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/downloads/pi-link/pi-link-0.2.0.tar.gz") {
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": archiveBuffer.length,
      });
      res.end(archiveBuffer);
      return;
    }
    baseHubHandler(req, res);
  });
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const mockBridge = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 200, {
        running: true,
        machine_id: MACHINE_ID,
        machine_name: "external-mac",
        iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
        hub_url: hub.url,
        active_proxies: [],
      });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => mockBridge.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url, { configOwnership: "imported" }));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort: mockBridge.port,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(mockBridge.port) },
  });
  t.after(() => plugin.close?.());

  const statusRes = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(statusRes.status, 200);
  const view = statusRes.body as HubStatusView;
  assert.equal(view.daemon.state, "running");
  assert.equal(view.daemon.pid, null);

  const deadline = Date.now() + 10000;
  let lastView: HubStatusView | null = null;
  while (Date.now() < deadline) {
    const res = await dispatchPlugin(plugin, "/api/hub/status");
    lastView = res.body as HubStatusView;
    if (lastView.provision.state === "ready" && lastView.provision.version === "0.2.0") break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }

  assert.equal(lastView?.provision.state, "ready");
  assert.equal(lastView?.provision.version, "0.2.0");
  assert.equal((await execFileAsync(join(binDir, "pi-link"), ["--version"])).stdout.trim(), "pi-link 0.2.0");
  await assert.rejects(() => stat(versionLogPath), { code: "ENOENT" });
  const probe = await fetch(`http://127.0.0.1:${mockBridge.port}/local/status`);
  assert.equal(probe.status, 200);
});

test("cached_binary_upgrade_tamper_surfaces_error_and_keeps_managed_daemon", async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const hubDir = await makeTempDir("pi-hub-tamper-up-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const fixtureDir = await makeTempDir("pi-hub-tamper-up-fixture-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(fixtureDir, { recursive: true, force: true });
  });

  const versionLogPath = join(fixtureDir, "tamper-versions.log");
  const binDir = join(hubDir, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFakePiLink(binDir, { version: "0.1.0", versionLogPath });

  const v2Dir = join(fixtureDir, "v2");
  await mkdir(v2Dir, { recursive: true });
  await writeFakePiLink(v2Dir, { version: "0.2.0", versionLogPath });
  const archivePath = join(fixtureDir, "pi-link-0.2.0.tar.gz");
  await execFileAsync("tar", ["-czf", archivePath, "-C", v2Dir, "pi-link"]);
  const archiveBuffer = await readFile(archivePath);

  const currentKey = platformKey();
  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const baseHubHandler = createMockHubHandler(hubState);
  const hub = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/downloads/pi-link/manifest.json") {
      sendJson(res, 200, {
        version: "0.2.0",
        platforms: {
          [currentKey]: {
            url: `${hub.url}/downloads/pi-link/pi-link-0.2.0.tar.gz`,
            sha256: "0".repeat(64),
            size: archiveBuffer.length,
          },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/downloads/pi-link/pi-link-0.2.0.tar.gz") {
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": archiveBuffer.length,
      });
      res.end(archiveBuffer);
      return;
    }
    baseHubHandler(req, res);
  });
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const bridgePort = await getFreePort();
  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url));
  await store.writeHubState(sampleState(hub.url));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort) },
  });
  t.after(() => plugin.close?.());

  const initial = await dispatchPlugin(plugin, "/api/hub/status");
  const initialPid = (initial.body as HubStatusView).daemon.pid;
  assert.ok(initialPid && isPidAlive(initialPid));

  const deadline = Date.now() + 10000;
  let lastView: HubStatusView | null = null;
  while (Date.now() < deadline) {
    const res = await dispatchPlugin(plugin, "/api/hub/status");
    lastView = res.body as HubStatusView;
    if (lastView.provision.state === "error") break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }

  assert.equal(lastView?.provision.state, "error");
  assert.match(lastView?.provision.error ?? "", /sha256/i);
  assert.equal(isPidAlive(initialPid), true);
  assert.equal((await execFileAsync(join(binDir, "pi-link"), ["--version"])).stdout.trim(), "pi-link 0.1.0");

  await plugin.close?.();
  await waitForPidExit(initialPid);
});

test("machine_toggle_persists_disabled_machines_blocks_open_and_notifies_remote_policy", async (t) => {
  const hubDir = await makeTempDir("pi-hub-machine-toggle-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  });

  const remoteNodeId = "aa".repeat(32);
  let policyChanges = 0;
  const hub = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/v1/me") {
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
          remote_link: { enabled: true, download_manifest_url: `${hub.url}/manifest.json` },
          model_gateway: { enabled: false },
        },
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/machines") {
      sendJson(res, 200, [
        {
          id: MACHINE_ID,
          user_id: USER_ID,
          name: "this-mac",
          tags: [],
          iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
          os: "macos",
          arch: "aarch64",
          hostname: "this-mac.local",
          direct_addrs: [],
          relay_url: "https://relay.pi.emath.top",
          pi_webapp_running: true,
          pi_webapp_version: "0.1.71",
          online: true,
          last_seen_at: "2026-12-26T07:55:00Z",
          revoked_at: null,
          created_at: "2026-12-21T00:00:00Z",
        },
        {
          id: OTHER_MACHINE_ID,
          user_id: USER_ID,
          name: "mac-mini",
          tags: [],
          iroh_node_id: remoteNodeId,
          os: "macos",
          arch: "aarch64",
          hostname: "mac-mini.local",
          direct_addrs: [],
          relay_url: "https://relay.pi.emath.top",
          pi_webapp_running: true,
          pi_webapp_version: "0.1.68",
          online: true,
          last_seen_at: "2026-12-26T07:55:00Z",
          revoked_at: null,
          created_at: "2026-12-25T16:44:00Z",
        },
      ]);
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => hub.close());

  const mockBridge = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 200, {
        running: true,
        machine_id: MACHINE_ID,
        machine_name: "this-mac",
        iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
        hub_url: hub.url,
        active_proxies: [],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/local/open") {
      sendJson(res, 200, {
        url: "http://127.0.0.1:59997/#remote",
        link_type: "direct",
        target_machine_name: "mac-mini",
      });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => mockBridge.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url, MACHINE_ID));
  await store.writeHubState(sampleState(hub.url));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort: mockBridge.port,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(mockBridge.port) },
    onRemotePolicyChanged: () => { policyChanges += 1; },
  });
  t.after(() => plugin.close?.());

  const initial = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(initial.status, 200);
  const initialMachines = (initial.body as HubStatusView).machines;
  assert.equal(initialMachines.find(m => m.id === OTHER_MACHINE_ID)?.enabled, true);
  assert.equal(initialMachines.find(m => m.id === OTHER_MACHINE_ID)?.irohNodeId, remoteNodeId);

  // Current machine cannot be disabled.
  const selfToggle = await dispatchPlugin(plugin, "/api/hub/machine-toggle", {
    machineId: MACHINE_ID,
    enabled: false,
  });
  assert.equal(selfToggle.status, 400);

  // Disable remote machine -> persisted, reflected in status, blocks machine-open, fires callback.
  const disableRes = await dispatchPlugin(plugin, "/api/hub/machine-toggle", {
    machineId: OTHER_MACHINE_ID,
    enabled: false,
  });
  assert.equal(disableRes.status, 200);
  assert.equal(policyChanges, 1);
  const afterDisable = disableRes.body as HubStatusView;
  assert.equal(afterDisable.machines.find(m => m.id === OTHER_MACHINE_ID)?.enabled, false);

  const saved = await store.readHubState();
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.ok ? saved.value?.disabledMachineIds : [], [OTHER_MACHINE_ID]);
  assert.deepEqual(saved.ok ? saved.value?.disabledPeerNodeIds : [], [remoteNodeId]);

  const blockedOpen = await dispatchPlugin(plugin, "/api/hub/machine-open", { targetMachineId: OTHER_MACHINE_ID });
  assert.equal(blockedOpen.status, 409);

  // Re-enable remote machine -> allowed again.
  const enableRes = await dispatchPlugin(plugin, "/api/hub/machine-toggle", {
    machineId: OTHER_MACHINE_ID,
    enabled: true,
  });
  assert.equal(enableRes.status, 200);
  assert.equal(policyChanges, 2);
  assert.equal((enableRes.body as HubStatusView).machines.find(m => m.id === OTHER_MACHINE_ID)?.enabled, true);

  const allowedOpen = await dispatchPlugin(plugin, "/api/hub/machine-open", { targetMachineId: OTHER_MACHINE_ID });
  assert.equal(allowedOpen.status, 200);

  // Toggling global remote_link off notifies policy change and blocks machine-open.
  const globalOff = await dispatchPlugin(plugin, "/api/hub/capability-toggle", {
    capability: "remote_link",
    enabled: false,
  });
  assert.equal(globalOff.status, 200);
  assert.equal(policyChanges, 3);
  const blockedGlobalOpen = await dispatchPlugin(plugin, "/api/hub/machine-open", { targetMachineId: OTHER_MACHINE_ID });
  assert.equal(blockedGlobalOpen.status, 409);
});

test("reclaims_stale_same_config_pi_link_via_local_shutdown_and_starts_new_daemon", async (t) => {
  const hubDir = await makeTempDir("pi-hub-reclaim-http-");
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

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url, MACHINE_ID));
  await store.writeHubState(sampleState(hub.url, { configOwnership: "managed" }));

  const adapterToken = "stale_bridge_adapter_token_123456";
  let shutdownCalledWith: { auth: string | undefined; origin: string | undefined; body: unknown } | null = null;
  let staleServerClosed = false;
  const staleServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 200, {
        running: true,
        machine_id: OTHER_MACHINE_ID,
        machine_name: "stale-old-mac",
        iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
        hub_url: hub.url,
        active_proxies: [],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/local/shutdown") {
      let parsed: unknown = null;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
      shutdownCalledWith = {
        auth: req.headers.authorization,
        origin: req.headers.origin,
        body: parsed,
      };
      if (req.headers.authorization !== `Bearer ${adapterToken}`) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      sendJson(res, 200, { ok: true, shutting_down: true, machine_id: OTHER_MACHINE_ID });
      if (!staleServerClosed) {
        staleServerClosed = true;
        staleServer.closeAllConnections?.();
        staleServer.close();
      }
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  await new Promise<void>((resolve) => staleServer.listen(0, "127.0.0.1", resolve));
  const bridgePort = (staleServer.address() as AddressInfo).port;
  t.after(() => {
    if (!staleServerClosed) {
      staleServer.closeAllConnections?.();
      return new Promise<void>((resolve) => staleServer.close(() => resolve()));
    }
  });

  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(
    join(agentDir, "pi-web", "peer-adapter.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${bridgePort}`,
      token: adapterToken,
      pid: 999999,
      config_path: store.piLinkConfigPath,
    }),
    "utf8",
  );

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort), PI_LINK_BIN: fakeBin },
  });
  t.after(() => plugin.close?.());

  const res = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(res.status, 200);
  const view = res.body as HubStatusView;
  assert.equal(view.daemon.state, "running");
  assert.equal(view.daemon.bridgeReachable, true);
  assert.equal(view.daemon.error, null);
  assert.ok(view.daemon.pid && isPidAlive(view.daemon.pid));
  assert.deepEqual(shutdownCalledWith, {
    auth: `Bearer ${adapterToken}`,
    origin: undefined,
    body: { expected_machine_id: OTHER_MACHINE_ID },
  });

  await plugin.close?.();
  await waitForPidExit(view.daemon.pid);
});

test("reclaims_legacy_stale_same_config_pi_link_via_sigterm_when_shutdown_endpoint_absent", async (t) => {
  const { spawn } = await import("node:child_process");
  const hubDir = await makeTempDir("pi-hub-reclaim-legacy-");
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
  // Start a legacy fake pi-link (no /local/shutdown endpoint) with OLD machine_id on store.piLinkConfigPath.
  await store.writePiLinkConfig(sampleConfig(hub.url, OTHER_MACHINE_ID));
  const legacyChild = spawn(
    fakeBin,
    ["daemon", "--config", store.piLinkConfigPath, "--agent-dir", agentDir, "--bridge-port", String(bridgePort)],
    { stdio: "ignore" },
  );
  t.after(() => {
    if (legacyChild.pid && isPidAlive(legacyChild.pid)) {
      try { process.kill(legacyChild.pid, "SIGKILL"); } catch {}
    }
  });
  assert.ok(legacyChild.pid);
  // Wait for legacy fake pi-link to listen on bridgePort.
  const readyDeadline = Date.now() + 5000;
  while (Date.now() < readyDeadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${bridgePort}/local/status`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }

  // Write legacy peer-adapter.json (no config_path field, just url/token/pid like pi-link 0.3.1).
  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(
    join(agentDir, "pi-web", "peer-adapter.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${bridgePort}`,
      token: "legacy_adapter_token_123456",
      pid: legacyChild.pid,
    }),
    "utf8",
  );

  // User re-logs in with NEW machine_id overwriting pi-link.json.
  await store.writePiLinkConfig(sampleConfig(hub.url, MACHINE_ID));
  await store.writeHubState(sampleState(hub.url, { configOwnership: "managed" }));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort), PI_LINK_BIN: fakeBin },
  });
  t.after(() => plugin.close?.());

  const res = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(res.status, 200);
  const view = res.body as HubStatusView;
  assert.equal(view.daemon.state, "running");
  assert.equal(view.daemon.bridgeReachable, true);
  assert.equal(view.daemon.error, null);
  assert.ok(view.daemon.pid && view.daemon.pid !== legacyChild.pid);

  await waitForPidExit(legacyChild.pid);
  const liveStatus = await (await fetch(`http://127.0.0.1:${bridgePort}/local/status`)).json() as { machine_id: string };
  assert.equal(liveStatus.machine_id, MACHINE_ID);

  await plugin.close?.();
  await waitForPidExit(view.daemon.pid);
});

test("refuses_to_reclaim_different_config_pi_link_and_preserves_port_conflict", async (t) => {
  const hubDir = await makeTempDir("pi-hub-diff-cfg-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const pidLogPath = join(binDir, "spawned.pids");
  const fakeBin = await writeFakePiLink(binDir, { pidLogPath });
  let shutdownCalled = false;
  const otherBridge = await startHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 200, {
        running: true,
        machine_id: OTHER_MACHINE_ID,
        machine_name: "other-work-mac",
        iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
        hub_url: "https://hub.pi.emath.top",
        active_proxies: [],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/local/shutdown") {
      shutdownCalled = true;
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  t.after(() => otherBridge.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig("https://hub.pi.emath.top", MACHINE_ID));

  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(
    join(agentDir, "pi-web", "peer-adapter.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${otherBridge.port}`,
      token: "other_config_token",
      pid: 999998,
      config_path: join(hubDir, "other-profile-pi-link.json"),
    }),
    "utf8",
  );

  const supervisor = new HubDaemonSupervisor({
    agentDir,
    bridgePort: otherBridge.port,
    env: { PI_HUB_BRIDGE_PORT: String(otherBridge.port) },
  });
  t.after(() => supervisor.stop());

  const snap = await supervisor.ensureRunning({
    binaryPath: fakeBin,
    configPath: store.piLinkConfigPath,
    machineId: MACHINE_ID,
  });
  assert.equal(shutdownCalled, false, "must never shut down a daemon running a different config file");
  assert.equal(snap.state, "port_conflict");
  assert.equal(snap.mode, "none");
  assert.match(snap.error ?? "", /已被其他实例占用/);
  await assert.rejects(() => stat(pidLogPath), { code: "ENOENT" });
});

test("managed_spawn_enables_exit_on_stdin_eof_and_managed_logout_stops_orphaned_same_config_daemon", async (t) => {
  const hubDir = await makeTempDir("pi-hub-stdin-managed-");
  const agentDir = await makeTempDir("pi-hub-agent-");
  const binDir = await makeTempDir("pi-hub-bin-");
  t.after(async () => {
    await rm(hubDir, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });

  const envLogPath = join(binDir, "env.log");
  const fakeBin = join(binDir, "pi-link");
  await writeFile(
    fakeBin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const cfg = JSON.parse(readFileSync(flag("--config"), "utf8"));
const port = Number(flag("--bridge-port"));
writeFileSync(${JSON.stringify(envLogPath)}, JSON.stringify({
  exitOnStdinEof: process.env.PI_LINK_EXIT_ON_STDIN_EOF ?? null,
  stdinReadable: !process.stdin.readableEnded,
}));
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
  res.writeHead(404);
  res.end();
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    "utf8",
  );
  await chmod(fakeBin, 0o755);

  const bridgePort = await getFreePort();
  const hubState = { meStatus: 200, meCalls: 0, machinesCalls: 0, hubUrl: "" };
  const hub = await startHttpServer(createMockHubHandler(hubState));
  hubState.hubUrl = hub.url;
  t.after(() => hub.close());

  const store = new HubStateStore(hubDir);
  await store.writePiLinkConfig(sampleConfig(hub.url, MACHINE_ID));
  await store.writeHubState(sampleState(hub.url, { configOwnership: "managed" }));

  const plugin = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(bridgePort), PI_LINK_BIN: fakeBin },
  });
  t.after(() => plugin.close?.());

  const initial = await dispatchPlugin(plugin, "/api/hub/status");
  assert.equal(initial.status, 200);
  const view = initial.body as HubStatusView;
  assert.equal(view.daemon.state, "running");
  assert.ok(view.daemon.pid);

  const envCaptured = JSON.parse(await readFile(envLogPath, "utf8")) as { exitOnStdinEof: string | null };
  assert.equal(envCaptured.exitOnStdinEof, "1", "managed spawn must set PI_LINK_EXIT_ON_STDIN_EOF=1");
  await plugin.close?.();
  await waitForPidExit(view.daemon.pid);

  // Part 2: Orphaned managed daemon attached as external is still stopped on managed logout.
  let orphanShutdownCalled = false;
  let orphanClosed = false;
  const orphanToken = "orphan_managed_token_1234";
  const orphanServer = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/local/status") {
      sendJson(res, 200, {
        running: true,
        machine_id: MACHINE_ID,
        machine_name: "dev-mac",
        iroh_node_id: deriveIrohEd25519PublicKeyHex(SECRET_IROH_KEY),
        hub_url: hub.url,
        active_proxies: [],
      });
      return;
    }
    if (req.method === "POST" && req.url === "/local/shutdown" && req.headers.authorization === `Bearer ${orphanToken}`) {
      orphanShutdownCalled = true;
      sendJson(res, 200, { ok: true, shutting_down: true });
      if (!orphanClosed) {
        orphanClosed = true;
        orphanServer.closeAllConnections?.();
        orphanServer.close();
      }
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
  await new Promise<void>((resolve) => orphanServer.listen(0, "127.0.0.1", resolve));
  const orphanPort = (orphanServer.address() as AddressInfo).port;
  t.after(() => {
    if (!orphanClosed) {
      orphanServer.closeAllConnections?.();
      return new Promise<void>((resolve) => orphanServer.close(() => resolve()));
    }
  });

  await store.writePiLinkConfig(sampleConfig(hub.url, MACHINE_ID));
  await store.writeHubState(sampleState(hub.url, { configOwnership: "managed" }));
  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(
    join(agentDir, "pi-web", "peer-adapter.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${orphanPort}`,
      token: orphanToken,
      pid: 999997,
      config_path: store.piLinkConfigPath,
    }),
    "utf8",
  );

  const plugin2 = createHubPlugin({
    hubDir,
    agentDir,
    bridgePort: orphanPort,
    env: { PI_HUB_DIR: hubDir, PI_HUB_BRIDGE_PORT: String(orphanPort), PI_LINK_BIN: fakeBin },
  });
  t.after(() => plugin2.close?.());

  const attached = await dispatchPlugin(plugin2, "/api/hub/status");
  assert.equal((attached.body as HubStatusView).daemon.state, "running");

  const loggedOut = await dispatchPlugin(plugin2, "/api/hub/logout");
  assert.equal(loggedOut.status, 200);
  assert.equal(orphanShutdownCalled, true, "managed logout must cleanly shut down an orphaned same-config daemon");
});
