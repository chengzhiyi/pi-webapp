import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  DEFAULT_HUB_URL,
  type HubLoginStartView,
  type HubProvisionStatus,
} from "../../src/plugins/builtin/hub/contract/types.ts";
import {
  deriveIrohEd25519PublicKeyHex,
  generateIrohEd25519Keypair,
  HubAuthConflictError,
  HubAuthController,
  validateHubUrl,
} from "../../src/plugins/builtin/hub/server/auth-controller.ts";
import {
  compareSemver,
  DEFAULT_MIN_FALLBACK_BYTES_PER_SEC,
  parsePiLinkVersion,
  piLinkBinaryName,
  PiLinkProvisioner,
  platformKey,
  UnsupportedPlatformError,
} from "../../src/plugins/builtin/hub/server/pi-link-provisioner.ts";
import {
  HubStateStore,
  type PiLinkConfig,
  resolveHubDir,
} from "../../src/plugins/builtin/hub/server/state-store.ts";

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) as Record<string, unknown> : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ url: string; close: () => Promise<void> }> {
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
    close: () => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())),
  };
}

function sampleConfig(hubUrl = DEFAULT_HUB_URL): PiLinkConfig {
  return {
    hub_url: hubUrl,
    machine_id: "11111111-1111-4111-8111-111111111111",
    user_id: "22222222-2222-4222-8222-222222222222",
    machine_name: "dev-mac",
    device_token: "dev_secret_token_never_expose",
    iroh_secret_key_hex: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    hub_ticket_public_key: "ab".repeat(32),
    relay_urls: ["https://relay.pi.emath.top"],
    auto_start_pi_webapp: false,
    pi_webapp_start_cmd: null,
    agent_dir: null,
  };
}

test("ed25519_keypair_matches_rfc8032_and_iroh_raw_hex", async () => {
  const seed = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
  const expectedPubkey = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";

  assert.equal(deriveIrohEd25519PublicKeyHex(seed), expectedPubkey);
  assert.throws(() => deriveIrohEd25519PublicKeyHex("abcd"), /32-byte|64/);
  assert.throws(() => deriveIrohEd25519PublicKeyHex("zz".repeat(32)), /hex|64/);

  const first = generateIrohEd25519Keypair();
  const second = generateIrohEd25519Keypair();
  assert.match(first.secretKeyHex, /^[0-9a-f]{64}$/);
  assert.match(first.publicKeyHex, /^[0-9a-f]{64}$/);
  assert.notEqual(first.secretKeyHex, second.secretKeyHex);
  assert.equal(deriveIrohEd25519PublicKeyHex(first.secretKeyHex), first.publicKeyHex);

  const contractSource = await readFile(
    new URL("../../src/plugins/builtin/hub/contract/types.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(contractSource, /node:/);
  assert.doesNotMatch(contractSource, /device_token|deviceToken|iroh_secret_key_hex|irohSecretKeyHex/);
});

test("state_store_permissions_corrupt_json_and_logout_ownership", async () => {
  assert.equal(resolveHubDir({ PI_HUB_DIR: "/tmp/custom-pi-hub" }), "/tmp/custom-pi-hub");
  assert.equal(resolveHubDir({}), join(homedir(), ".pi-hub"));

  const hubDir = await makeTempDir("pi-hub-state-");
  try {
    const store = new HubStateStore(hubDir);
    assert.deepEqual(await store.readHubState(), { ok: true, value: null });
    assert.deepEqual(await store.readPiLinkConfig(), { ok: true, value: null });
    assert.equal(await store.hasCliPiLinkConfig(), false);

    const cfg = sampleConfig();
    await store.writePiLinkConfig(cfg);
    const cfgStat = await stat(store.piLinkConfigPath);
    assert.equal(cfgStat.mode & 0o777, 0o600);
    assert.deepEqual(await store.readPiLinkConfig(), { ok: true, value: cfg });
    assert.equal(await store.hasCliPiLinkConfig(), true);

    await writeFile(store.hubStatePath, "{corrupt json", "utf8");
    const corruptState = await store.readHubState();
    assert.equal(corruptState.ok, false);
    assert.match(corruptState.error, /hub-state\.json/);

    // Corrupt hub-state must fail safe and preserve pi-link.json on logout.
    const corruptLogout = await store.clearLogoutState();
    assert.equal(corruptLogout.deletedPiLinkConfig, false);
    assert.equal((await store.readPiLinkConfig()).ok, true);

    await writeFile(store.piLinkConfigPath, "{not valid", "utf8");
    const corruptCfg = await store.readPiLinkConfig();
    assert.equal(corruptCfg.ok, false);
    assert.match(corruptCfg.error, /pi-link\.json/);

    // Imported ownership deletes hub-state.json while preserving pi-link.json.
    await store.writePiLinkConfig(cfg);
    await store.writeHubState({
      hubUrl: DEFAULT_HUB_URL,
      configOwnership: "imported",
      user: null,
      capabilities: null,
      irohNodeId: deriveIrohEd25519PublicKeyHex(cfg.iroh_secret_key_hex),
      autoStartRemoteLink: true,
      lastSyncedAt: null,
    });
    const importedLogout = await store.clearLogoutState();
    assert.equal(importedLogout.deletedPiLinkConfig, false);
    assert.deepEqual(await store.readHubState(), { ok: true, value: null });
    assert.deepEqual(await store.readPiLinkConfig(), { ok: true, value: cfg });
    assert.equal(await store.hasCliPiLinkConfig(), true);

    // Managed ownership deletes both hub-state.json and pi-link.json.
    await store.writeHubState({
      hubUrl: DEFAULT_HUB_URL,
      configOwnership: "managed",
      user: null,
      capabilities: null,
      irohNodeId: deriveIrohEd25519PublicKeyHex(cfg.iroh_secret_key_hex),
      autoStartRemoteLink: true,
      lastSyncedAt: null,
    });
    const managedLogout = await store.clearLogoutState();
    assert.equal(managedLogout.deletedPiLinkConfig, true);
    assert.deepEqual(await store.readHubState(), { ok: true, value: null });
    assert.deepEqual(await store.readPiLinkConfig(), { ok: true, value: null });
    assert.equal(await store.hasCliPiLinkConfig(), false);
  } finally {
    await rm(hubDir, { recursive: true, force: true });
  }
});

test("auth_controller_deduplicates_concurrent_login_and_completes_device_flow", async () => {
  assert.equal(validateHubUrl("https://hub.pi.emath.top/"), "https://hub.pi.emath.top");
  assert.equal(validateHubUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
  assert.equal(validateHubUrl("http://localhost:3000"), "http://localhost:3000");
  assert.throws(() => validateHubUrl("http://evil.example"), /https/);
  assert.throws(() => validateHubUrl("ftp://hub.example"), /https/);
  assert.throws(() => validateHubUrl("not-a-url"), /Invalid Hub URL|URL/);
  assert.throws(() => validateHubUrl("https://user:pass@hub.example"), /credentials/i);

  let startCalls = 0;
  let pollCalls = 0;
  let recordedNodeId = "";
  let meStatus = 200;
  let machinesStatus = 200;
  let openedUrl = "";
  const machineId = "33333333-3333-4333-8333-333333333333";
  const userId = "44444444-4444-4444-8444-444444444444";

  const mockUser = {
    id: userId,
    email: "owner@example.com",
    display_name: "Owner",
    plan_tier: "free",
    created_at: "2026-12-20T00:00:00Z",
  };
  const mockCapabilities = {
    remote_link: { enabled: true, download_manifest_url: "https://hub.pi.emath.top/downloads/pi-link/manifest.json" },
    model_gateway: { enabled: false },
  };
  const mockMachines = [
    {
      id: machineId,
      user_id: userId,
      name: "studio-mac",
      tags: ["primary"],
      iroh_node_id: "cd".repeat(32),
      os: "macos",
      arch: "aarch64",
      hostname: "studio.local",
      direct_addrs: [],
      relay_url: "https://relay.pi.emath.top",
      pi_webapp_running: true,
      pi_webapp_version: "0.1.68",
      online: true,
      last_seen_at: "2026-12-20T12:00:00Z",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00Z",
    },
  ];

  const server = await startServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/v1/device-bind/start") {
      startCalls += 1;
      const body = await readJsonBody(req);
      recordedNodeId = String(body.iroh_node_id ?? "");
      await new Promise((resolve) => setTimeout(resolve, 25));
      sendJson(res, 200, {
        device_code: "secret-device-code-123",
        user_code: "ABCD-1234",
        verification_url: `${server.url}/bind?code=ABCD-1234`,
        expires_in_secs: 60,
        interval_secs: 1,
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/device-bind/poll") {
      pollCalls += 1;
      if (pollCalls === 1) {
        sendJson(res, 200, { status: "pending" });
        return;
      }
      sendJson(res, 200, {
        status: "approved",
        machine_id: machineId,
        user_id: userId,
        machine_name: "studio-mac",
        device_token: "device-token-secret-xyz",
        hub_ticket_public_key: "ef".repeat(32),
        relay_urls: ["https://relay.pi.emath.top"],
        user: mockUser,
        capabilities: mockCapabilities,
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/me") {
      assert.equal(req.headers.authorization, "Device device-token-secret-xyz");
      if (meStatus !== 200) {
        sendJson(res, meStatus, { error: "nope" });
        return;
      }
      sendJson(res, 200, {
        user: mockUser,
        hub_ticket_public_key: "ef".repeat(32),
        relay_urls: ["https://relay.pi.emath.top"],
        capabilities: mockCapabilities,
      });
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/machines") {
      assert.equal(req.headers.authorization, "Device device-token-secret-xyz");
      if (machinesStatus !== 200) {
        sendJson(res, machinesStatus, { error: "nope" });
        return;
      }
      sendJson(res, 200, mockMachines);
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });

  const hubDir = await makeTempDir("pi-hub-auth-");
  try {
    const store = new HubStateStore(hubDir);
    let authenticatedResolve!: () => void;
    let authenticatedReject!: (err: Error) => void;
    const authenticated = new Promise<void>((resolve, reject) => {
      authenticatedResolve = resolve;
      authenticatedReject = reject;
    });

    const controller = new HubAuthController({
      store,
      openBrowser: async (url) => {
        openedUrl = url;
        return true;
      },
      sleep: async () => {},
      onAuthenticated: () => authenticatedResolve(),
      onError: (msg) => authenticatedReject(new Error(msg)),
    });

    const [firstResult, secondResult] = await Promise.allSettled([
      controller.startLogin({ hubUrl: server.url, machineName: "studio-mac" }),
      controller.startLogin({ hubUrl: server.url, machineName: "studio-mac" }),
    ]);

    assert.equal(startCalls, 1);
    assert.equal(firstResult.status, "fulfilled");
    assert.equal(secondResult.status, "rejected");
    assert.ok(secondResult.reason instanceof HubAuthConflictError);

    const startView: HubLoginStartView = firstResult.value;
    assert.equal(startView.userCode, "ABCD-1234");
    assert.equal(startView.browserOpened, true);
    assert.equal(openedUrl, `${server.url}/bind?code=ABCD-1234`);
    assert.equal("deviceCode" in startView, false);
    assert.equal("device_code" in startView, false);
    assert.equal("iroh_secret_key_hex" in startView, false);

    await authenticated;
    assert.equal(controller.getPendingLogin(), null);
    assert.equal(pollCalls, 2);

    const savedCfg = await store.readPiLinkConfig();
    assert.equal(savedCfg.ok, true);
    assert.ok(savedCfg.value);
    assert.equal(savedCfg.value.device_token, "device-token-secret-xyz");
    assert.equal(savedCfg.value.machine_id, machineId);
    assert.equal(deriveIrohEd25519PublicKeyHex(savedCfg.value.iroh_secret_key_hex), recordedNodeId);
    assert.equal((await stat(store.piLinkConfigPath)).mode & 0o777, 0o600);

    const savedState = await store.readHubState();
    assert.equal(savedState.ok, true);
    assert.ok(savedState.value);
    assert.equal(savedState.value.configOwnership, "managed");
    assert.equal(savedState.value.user?.email, "owner@example.com");
    assert.equal(savedState.value.capabilities?.remoteLink.enabled, true);
    assert.equal(savedState.value.irohNodeId, recordedNodeId);

    const refreshed = await controller.refreshAccount(savedCfg.value);
    assert.equal(refreshed.kind, "ok");
    assert.equal(refreshed.user.displayName, "Owner");
    assert.equal(refreshed.machines.length, 1);
    assert.equal(refreshed.machines[0]?.isCurrent, true);

    meStatus = 401;
    const revoked = await controller.refreshAccount(savedCfg.value);
    assert.equal(revoked.kind, "revoked");

    meStatus = 200;
    machinesStatus = 503;
    const transient = await controller.refreshAccount(savedCfg.value);
    assert.equal(transient.kind, "error");

    const imported = await controller.importCliConfig();
    assert.equal(imported.ok, true);
    assert.equal(imported.state.configOwnership, "imported");
    assert.equal((await store.readHubState()).ok && (await store.readHubState() as { ok: true; value: { configOwnership: string } }).value.configOwnership, "imported");
  } finally {
    await server.close();
    await rm(hubDir, { recursive: true, force: true });
  }
});

test("auth_controller_cancel_prevents_persistence_and_callback_races", async () => {
  const machineId = "55555555-5555-4555-8555-555555555555";
  const userId = "66666666-6666-4666-8666-666666666666";
  let mode: "hang-poll" | "approve" = "hang-poll";
  let pollStartedResolve!: () => void;
  let pollStarted = new Promise<void>((resolve) => { pollStartedResolve = resolve; });
  let releasePoll!: () => void;
  let pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });

  const server = await startServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/v1/device-bind/start") {
      sendJson(res, 200, {
        device_code: "cancel-device-code",
        user_code: "CANC-0001",
        verification_url: `${server.url}/bind?code=CANC-0001`,
        expires_in_secs: 60,
        interval_secs: 1,
      });
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/device-bind/poll") {
      if (mode === "hang-poll") {
        pollStartedResolve();
        await pollGate;
        if (res.destroyed || res.writableEnded) return;
      }
      sendJson(res, 200, {
        status: "approved",
        machine_id: machineId,
        user_id: userId,
        machine_name: "cancel-mac",
        device_token: "cancel-token",
        hub_ticket_public_key: "ef".repeat(32),
        relay_urls: ["https://relay.pi.emath.top"],
      });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });

  const pollHubDir = await makeTempDir("pi-hub-cancel-poll-");
  const writeHubDir = await makeTempDir("pi-hub-cancel-write-");
  const stateWriteHubDir = await makeTempDir("pi-hub-cancel-state-");
  try {
    // 1. Cancel while polling HTTP request is in flight.
    {
      const store = new HubStateStore(pollHubDir);
      let authCalled = 0;
      let errCalled = 0;
      const controller = new HubAuthController({
        store,
        openBrowser: async () => true,
        sleep: async () => {},
        onAuthenticated: () => { authCalled += 1; },
        onError: () => { errCalled += 1; },
      });

      await controller.startLogin({ hubUrl: server.url, machineName: "cancel-mac" });
      await pollStarted;
      controller.cancelLogin();
      releasePoll();
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.equal(controller.getPendingLogin(), null);
      assert.equal(authCalled, 0);
      assert.equal(errCalled, 0);
      assert.deepEqual(await store.readPiLinkConfig(), { ok: true, value: null });
      assert.deepEqual(await store.readHubState(), { ok: true, value: null });
    }

    // 2. Cancel while writePiLinkConfig is awaiting disk I/O after approved poll response.
    {
      mode = "approve";
      let writeEnteredResolve!: () => void;
      const writeEntered = new Promise<void>((resolve) => { writeEnteredResolve = resolve; });
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
      let writeSettledResolve!: () => void;
      const writeSettled = new Promise<void>((resolve) => { writeSettledResolve = resolve; });
      let writeHubStateCalls = 0;

      class DelayedConfigStore extends HubStateStore {
        override async writePiLinkConfig(config: PiLinkConfig): Promise<void> {
          writeEnteredResolve();
          await writeGate;
          try {
            await super.writePiLinkConfig(config);
          } finally {
            writeSettledResolve();
          }
        }
        override async writeHubState(state: Parameters<HubStateStore["writeHubState"]>[0]): Promise<void> {
          writeHubStateCalls += 1;
          await super.writeHubState(state);
        }
      }

      const store = new DelayedConfigStore(writeHubDir);
      let authCalled = 0;
      let errCalled = 0;
      const controller = new HubAuthController({
        store,
        openBrowser: async () => true,
        sleep: async () => {},
        onAuthenticated: () => { authCalled += 1; },
        onError: () => { errCalled += 1; },
      });

      await controller.startLogin({ hubUrl: server.url, machineName: "cancel-mac" });
      await writeEntered;
      controller.cancelLogin();
      releaseWrite();
      await writeSettled;
      const rollbackDeadline = Date.now() + 3000;
      while (Date.now() < rollbackDeadline) {
        const [cfgRes, stateRes] = await Promise.all([store.readPiLinkConfig(), store.readHubState()]);
        if (cfgRes.ok && cfgRes.value === null && stateRes.ok && stateRes.value === null) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      assert.equal(controller.getPendingLogin(), null);
      assert.equal(writeHubStateCalls, 0);
      assert.equal(authCalled, 0);
      assert.equal(errCalled, 0);
      assert.deepEqual(await store.readHubState(), { ok: true, value: null });
      assert.deepEqual(await store.readPiLinkConfig(), { ok: true, value: null });
    }

    // 3. Cancel while writeHubState is awaiting disk I/O after writePiLinkConfig finished.
    {
      let stateWriteEnteredResolve!: () => void;
      const stateWriteEntered = new Promise<void>((resolve) => { stateWriteEnteredResolve = resolve; });
      let releaseStateWrite!: () => void;
      const stateWriteGate = new Promise<void>((resolve) => { releaseStateWrite = resolve; });
      let stateWriteSettledResolve!: () => void;
      const stateWriteSettled = new Promise<void>((resolve) => { stateWriteSettledResolve = resolve; });

      class DelayedStateStore extends HubStateStore {
        override async writeHubState(state: Parameters<HubStateStore["writeHubState"]>[0]): Promise<void> {
          stateWriteEnteredResolve();
          await stateWriteGate;
          try {
            await super.writeHubState(state);
          } finally {
            stateWriteSettledResolve();
          }
        }
      }

      const store = new DelayedStateStore(stateWriteHubDir);
      let authCalled = 0;
      let errCalled = 0;
      const controller = new HubAuthController({
        store,
        openBrowser: async () => true,
        sleep: async () => {},
        onAuthenticated: () => { authCalled += 1; },
        onError: () => { errCalled += 1; },
      });

      await controller.startLogin({ hubUrl: server.url, machineName: "cancel-mac" });
      await stateWriteEntered;
      controller.cancelLogin();
      releaseStateWrite();
      await stateWriteSettled;
      const rollbackDeadline = Date.now() + 3000;
      while (Date.now() < rollbackDeadline) {
        const [cfgRes, stateRes] = await Promise.all([store.readPiLinkConfig(), store.readHubState()]);
        if (cfgRes.ok && cfgRes.value === null && stateRes.ok && stateRes.value === null) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      assert.equal(controller.getPendingLogin(), null);
      assert.equal(authCalled, 0);
      assert.equal(errCalled, 0);
      assert.deepEqual(await store.readHubState(), { ok: true, value: null });
      assert.deepEqual(await store.readPiLinkConfig(), { ok: true, value: null });
    }
  } finally {
    pollStarted = Promise.resolve();
    pollGate = Promise.resolve();
    await server.close();
    await rm(pollHubDir, { recursive: true, force: true });
    await rm(writeHubDir, { recursive: true, force: true });
    await rm(stateWriteHubDir, { recursive: true, force: true });
  }
});

test("provisioner_verifies_sha256_cleans_tmp_and_deduplicates", async () => {
  assert.equal(platformKey("darwin", "arm64"), "darwin-arm64");
  assert.equal(platformKey("linux", "x64"), "linux-x64");

  const fixtureDir = await makeTempDir("pi-hub-fixture-");
  const hubDirOk = await makeTempDir("pi-hub-prov-ok-");
  const hubDirBad = await makeTempDir("pi-hub-prov-bad-");
  const hubDirUnsupported = await makeTempDir("pi-hub-prov-unsup-");
  let archiveBuffer: Buffer;
  let archiveSha256: string;

  try {
    const binSource = join(fixtureDir, "pi-link");
    const archivePath = join(fixtureDir, "pi-link.tar.gz");
    await writeFile(binSource, "#!/bin/sh\necho pi-link-ok\n", "utf8");
    await chmod(binSource, 0o755);
    await execFileAsync("tar", ["-czf", archivePath, "-C", fixtureDir, "pi-link"]);
    archiveBuffer = await readFile(archivePath);
    archiveSha256 = createHash("sha256").update(archiveBuffer).digest("hex");

    let downloadHits = 0;
    let servedSha256 = archiveSha256;
    const currentKey = platformKey();

    const server = await startServer((req, res) => {
      if (req.url === "/manifest.json") {
        sendJson(res, 200, {
          version: "0.2.0",
          platforms: {
            [currentKey]: {
              url: `${server.url}/pi-link.tar.gz`,
              sha256: servedSha256,
              size: archiveBuffer.length,
            },
          },
        });
        return;
      }
      if (req.url === "/pi-link.tar.gz") {
        downloadHits += 1;
        setTimeout(() => {
          res.writeHead(200, {
            "content-type": "application/gzip",
            "content-length": archiveBuffer.length,
          });
          res.end(archiveBuffer);
        }, 25);
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    try {
      const okProvisioner = new PiLinkProvisioner({ hubDir: hubDirOk, env: {} });
      const statuses: HubProvisionStatus[] = [];
      const [r1, r2] = await Promise.all([
        okProvisioner.ensureBinary(`${server.url}/manifest.json`, (s) => statuses.push(s)),
        okProvisioner.ensureBinary(`${server.url}/manifest.json`),
      ]);
      assert.equal(downloadHits, 1);
      assert.equal(r1.path, join(hubDirOk, "bin", "pi-link"));
      assert.equal(r1.path, r2.path);
      assert.equal(r1.source, "cache");
      assert.equal(r1.version, "0.2.0");
      assert.equal((await stat(r1.path)).mode & 0o777, 0o755);
      const okBinEntries = await readdir(join(hubDirOk, "bin"));
      assert.deepEqual(okBinEntries, ["pi-link"]);
      assert.ok(statuses.some((s) => s.state === "downloading"));
      assert.ok(statuses.some((s) => s.state === "ready"));

      // Tampered SHA256 must reject and leave zero .tmp files behind.
      servedSha256 = "0".repeat(64);
      const badProvisioner = new PiLinkProvisioner({ hubDir: hubDirBad, env: {} });
      await assert.rejects(() => badProvisioner.ensureBinary(`${server.url}/manifest.json`), /sha256|hash/i);
      const badBinEntries = await readdir(join(hubDirBad, "bin"));
      assert.deepEqual(badBinEntries, []);

      // Unsupported platform must return clear unsupported error.
      const unsupStatuses: HubProvisionStatus[] = [];
      const unsupProvisioner = new PiLinkProvisioner({
        hubDir: hubDirUnsupported,
        env: {},
        platform: "win32",
        arch: "x64",
      });
      await assert.rejects(
        () => unsupProvisioner.ensureBinary(`${server.url}/manifest.json`, (s) => unsupStatuses.push(s)),
        (error: unknown) => error instanceof UnsupportedPlatformError && error.message.includes("win32-x64"),
      );
      assert.ok(unsupStatuses.some((s) => s.state === "unsupported"));
    } finally {
      await server.close();
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(hubDirOk, { recursive: true, force: true });
    await rm(hubDirBad, { recursive: true, force: true });
    await rm(hubDirUnsupported, { recursive: true, force: true });
  }
});

async function writeFakeVersionBinary(filePath: string, version: string): Promise<void> {
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "pi-link ${version}"
  exit 0
fi
echo "pi-link-run ${version}"
`;
  await writeFile(filePath, script, "utf8");
  await chmod(filePath, 0o755);
}

async function createVersionArchive(fixtureDir: string, version: string): Promise<{ buffer: Buffer; sha256: string }> {
  const versionDir = join(fixtureDir, `v-${version}`);
  await import("node:fs/promises").then(({ mkdir }) => mkdir(versionDir, { recursive: true }));
  const binPath = join(versionDir, "pi-link");
  await writeFakeVersionBinary(binPath, version);
  const archivePath = join(fixtureDir, `pi-link-${version}.tar.gz`);
  await execFileAsync("tar", ["-czf", archivePath, "-C", versionDir, "pi-link"]);
  const buffer = await readFile(archivePath);
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return { buffer, sha256 };
}

test("provisioner_upgrades_cached_binary_when_manifest_version_is_newer", async () => {
  assert.equal(parsePiLinkVersion("pi-link 0.1.0"), "0.1.0");
  assert.equal(parsePiLinkVersion("pi-link 0.2.0\n"), "0.2.0");
  assert.equal(parsePiLinkVersion("v1.2.3"), "1.2.3");
  assert.equal(parsePiLinkVersion("not-a-version"), null);
  assert.equal(compareSemver("0.1.0", "0.2.0"), -1);
  assert.equal(compareSemver("0.2.0", "0.10.0"), -1);
  assert.equal(compareSemver("0.2.0", "0.2.0"), 0);
  assert.equal(compareSemver("1.0.0", "0.9.9"), 1);

  const fixtureDir = await makeTempDir("pi-hub-upgrade-fixture-");
  const hubDir = await makeTempDir("pi-hub-upgrade-cache-");
  try {
    const { mkdir } = await import("node:fs/promises");
    const binDir = join(hubDir, "bin");
    await mkdir(binDir, { recursive: true });
    const cachedBin = join(binDir, "pi-link");
    await writeFakeVersionBinary(cachedBin, "0.1.0");

    const archive = await createVersionArchive(fixtureDir, "0.2.0");
    const currentKey = platformKey();
    let manifestHits = 0;
    let downloadHits = 0;

    const server = await startServer((req, res) => {
      if (req.url === "/manifest.json") {
        manifestHits += 1;
        sendJson(res, 200, {
          version: "0.2.0",
          platforms: {
            [currentKey]: {
              url: `${server.url}/pi-link-0.2.0.tar.gz`,
              sha256: archive.sha256,
              size: archive.buffer.length,
            },
          },
        });
        return;
      }
      if (req.url === "/pi-link-0.2.0.tar.gz") {
        downloadHits += 1;
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": archive.buffer.length,
        });
        res.end(archive.buffer);
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    try {
      const provisioner = new PiLinkProvisioner({ hubDir, env: {} });
      const statuses: HubProvisionStatus[] = [];
      const resolved = await provisioner.ensureBinary(`${server.url}/manifest.json`, (s) => statuses.push(s));

      assert.equal(manifestHits, 1);
      assert.equal(downloadHits, 1);
      assert.equal(resolved.path, cachedBin);
      assert.equal(resolved.source, "cache");
      assert.equal(resolved.version, "0.2.0");
      assert.equal(resolved.upgraded, true);
      assert.deepEqual(await readdir(binDir), ["pi-link"]);
      const { stdout } = await execFileAsync(cachedBin, ["--version"]);
      assert.equal(stdout.trim(), "pi-link 0.2.0");
      assert.ok(statuses.some((s) => s.state === "downloading"));
      assert.equal(statuses.at(-1)?.state, "ready");
      assert.equal(statuses.at(-1)?.version, "0.2.0");
    } finally {
      await server.close();
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(hubDir, { recursive: true, force: true });
  }
});

test("provisioner_keeps_cached_binary_when_up_to_date_or_offline", async () => {
  const fixtureDir = await makeTempDir("pi-hub-keep-fixture-");
  const hubDir = await makeTempDir("pi-hub-keep-cache-");
  try {
    const { mkdir } = await import("node:fs/promises");
    const binDir = join(hubDir, "bin");
    await mkdir(binDir, { recursive: true });
    const cachedBin = join(binDir, "pi-link");
    await writeFakeVersionBinary(cachedBin, "0.2.0");

    let servedVersion = "0.2.0";
    let servePlatform = true;
    let downloadHits = 0;
    const currentKey = platformKey();

    const server = await startServer((req, res) => {
      if (req.url === "/manifest.json") {
        sendJson(res, 200, {
          version: servedVersion,
          platforms: servePlatform
            ? {
              [currentKey]: {
                url: `${server.url}/pi-link.tar.gz`,
                sha256: "a".repeat(64),
                size: 123,
              },
            }
            : {},
        });
        return;
      }
      if (req.url === "/pi-link.tar.gz") {
        downloadHits += 1;
        res.writeHead(500);
        res.end();
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    const closedUrl = server.url;
    const provisioner = new PiLinkProvisioner({ hubDir, env: {} });
    try {
      // Same version skips tarball download.
      const same = await provisioner.ensureBinary(`${server.url}/manifest.json`);
      assert.equal(downloadHits, 0);
      assert.equal(same.source, "cache");
      assert.equal(same.version, "0.2.0");
      assert.equal(Boolean(same.upgraded), false);

      // Older manifest version skips tarball download.
      servedVersion = "0.1.0";
      const older = await provisioner.ensureBinary(`${server.url}/manifest.json`);
      assert.equal(downloadHits, 0);
      assert.equal(older.version, "0.2.0");
      assert.equal(Boolean(older.upgraded), false);

      // Missing platform in newer manifest falls back cleanly.
      servedVersion = "0.3.0";
      servePlatform = false;
      const missingPlatform = await provisioner.ensureBinary(`${server.url}/manifest.json`);
      assert.equal(downloadHits, 0);
      assert.equal(missingPlatform.version, "0.2.0");
      assert.equal(Boolean(missingPlatform.upgraded), false);
    } finally {
      await server.close();
    }

    // Unreachable manifest falls back to existing 0.1.0 without throwing.
    await writeFakeVersionBinary(cachedBin, "0.1.0");
    const offlineStatuses: HubProvisionStatus[] = [];
    const offline = await provisioner.ensureBinary(`${closedUrl}/manifest.json`, (s) => offlineStatuses.push(s));
    assert.equal(offline.source, "cache");
    assert.equal(offline.version, "0.1.0");
    assert.equal(Boolean(offline.upgraded), false);
    assert.equal(offlineStatuses.at(-1)?.state, "ready");
    const { stdout } = await execFileAsync(cachedBin, ["--version"]);
    assert.equal(stdout.trim(), "pi-link 0.1.0");
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(hubDir, { recursive: true, force: true });
  }
});

test("provisioner_keeps_cached_binary_on_transient_error_and_rejects_tamper", async () => {
  const fixtureDir = await makeTempDir("pi-hub-err-fixture-");
  const hubDir = await makeTempDir("pi-hub-err-cache-");
  try {
    const { mkdir } = await import("node:fs/promises");
    const binDir = join(hubDir, "bin");
    await mkdir(binDir, { recursive: true });
    const cachedBin = join(binDir, "pi-link");
    await writeFakeVersionBinary(cachedBin, "0.1.0");

    const archive = await createVersionArchive(fixtureDir, "0.2.0");
    const currentKey = platformKey();
    let mode: "http503" | "tamper" = "http503";

    const server = await startServer((req, res) => {
      if (req.url === "/manifest.json") {
        sendJson(res, 200, {
          version: "0.2.0",
          platforms: {
            [currentKey]: {
              url: `${server.url}/pi-link-0.2.0.tar.gz`,
              sha256: mode === "tamper" ? "0".repeat(64) : archive.sha256,
              size: archive.buffer.length,
            },
          },
        });
        return;
      }
      if (req.url === "/pi-link-0.2.0.tar.gz") {
        if (mode === "http503") {
          res.writeHead(503);
          res.end("unavailable");
          return;
        }
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": archive.buffer.length,
        });
        res.end(archive.buffer);
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    try {
      const provisioner = new PiLinkProvisioner({ hubDir, env: {} });

      // Transient download failure preserves cached 0.1.0 without throwing.
      const transientStatuses: HubProvisionStatus[] = [];
      const fallback = await provisioner.ensureBinary(`${server.url}/manifest.json`, (s) => transientStatuses.push(s));
      assert.equal(fallback.version, "0.1.0");
      assert.equal(Boolean(fallback.upgraded), false);
      assert.equal(transientStatuses.at(-1)?.state, "ready");
      assert.deepEqual(await readdir(binDir), ["pi-link"]);
      assert.equal((await execFileAsync(cachedBin, ["--version"])).stdout.trim(), "pi-link 0.1.0");

      // SHA256 mismatch rejects clearly and leaves cached 0.1.0 untouched.
      mode = "tamper";
      const tamperStatuses: HubProvisionStatus[] = [];
      await assert.rejects(
        () => provisioner.ensureBinary(`${server.url}/manifest.json`, (s) => tamperStatuses.push(s)),
        /sha256/i,
      );
      assert.equal(tamperStatuses.at(-1)?.state, "error");
      assert.deepEqual(await readdir(binDir), ["pi-link"]);
      assert.equal((await execFileAsync(cachedBin, ["--version"])).stdout.trim(), "pi-link 0.1.0");
    } finally {
      await server.close();
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(hubDir, { recursive: true, force: true });
  }
});

test("provisioner_never_overwrites_env_or_bundled_binary", async () => {
  const fixtureDir = await makeTempDir("pi-hub-tier1-");
  const hubDir = await makeTempDir("pi-hub-tier1-cache-");
  try {
    const envBin = join(fixtureDir, "env-pi-link");
    const bundledBin = join(fixtureDir, "bundled-pi-link");
    await writeFakeVersionBinary(envBin, "0.1.0");
    await writeFakeVersionBinary(bundledBin, "0.1.0");

    let fetchCalls = 0;
    const fetchSpy: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("manifest must never be fetched for env/bundled binaries");
    };

    const envProvisioner = new PiLinkProvisioner({
      hubDir,
      env: { PI_LINK_BIN: envBin },
      fetchImpl: fetchSpy,
    });
    const envResolved = await envProvisioner.ensureBinary("https://hub.example/manifest.json");
    assert.equal(envResolved.source, "env");
    assert.equal(envResolved.path, envBin);
    assert.equal(fetchCalls, 0);
    assert.equal((await execFileAsync(envBin, ["--version"])).stdout.trim(), "pi-link 0.1.0");

    const bundledProvisioner = new PiLinkProvisioner({
      hubDir,
      env: {},
      bundledBinaryPath: bundledBin,
      fetchImpl: fetchSpy,
    });
    const bundledResolved = await bundledProvisioner.ensureBinary("https://hub.example/manifest.json");
    assert.equal(bundledResolved.source, "bundled");
    assert.equal(bundledResolved.path, bundledBin);
    assert.equal(fetchCalls, 0);
    assert.equal((await execFileAsync(bundledBin, ["--version"])).stdout.trim(), "pi-link 0.1.0");
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(hubDir, { recursive: true, force: true });
  }
});

test("provisioner_tolerates_slow_steady_stream_aborts_stalls_and_falls_back_to_mirrors", async () => {
  const fixtureDir = await makeTempDir("pi-hub-resilient-");
  const hubDirSlow = await makeTempDir("pi-hub-slow-");
  const hubDirStall = await makeTempDir("pi-hub-stall-");
  const hubDirMirror = await makeTempDir("pi-hub-mirror-");
  try {
    const { buffer: archiveBytes, sha256 } = await createVersionArchive(fixtureDir, "0.3.2");
    const key = platformKey();

    let mode: "slow" | "stall" | "mirror-fallback" = "slow";
    let primaryHits = 0;
    let mirrorHits = 0;

    const server = await startServer(async (req, res) => {
      if (req.url === "/manifest.json") {
        const entry = mode === "mirror-fallback"
          ? {
            url: `${server.url}/primary-fail.tar.gz`,
            mirrors: [`${server.url}/mirror-ok.tar.gz`],
            sha256,
            size: archiveBytes.length,
          }
          : {
            url: `${server.url}/stream.tar.gz`,
            sha256,
            size: archiveBytes.length,
          };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "0.3.2", platforms: { [key]: entry } }));
        return;
      }

      if (req.url === "/stream.tar.gz") {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        if (mode === "slow") {
          // Stream in 6 small chunks 50ms apart (~300ms total) > requestTimeoutMs (180ms),
          // proving steady progress resets the stall timer instead of aborting.
          const step = Math.max(1, Math.ceil(archiveBytes.length / 6));
          for (let offset = 0; offset < archiveBytes.length; offset += step) {
            res.write(archiveBytes.subarray(offset, Math.min(archiveBytes.length, offset + step)));
            await new Promise((r) => setTimeout(r, 50));
          }
          res.end();
          return;
        }
        // mode === "stall": send first 16 bytes then stall indefinitely until client aborts.
        res.write(archiveBytes.subarray(0, Math.min(16, archiveBytes.length)));
        await new Promise((r) => setTimeout(r, 1_500));
        if (!res.destroyed) res.end();
        return;
      }

      if (req.url === "/primary-fail.tar.gz") {
        primaryHits += 1;
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("upstream slow/unavailable");
        return;
      }

      if (req.url === "/mirror-ok.tar.gz") {
        mirrorHits += 1;
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(archiveBytes);
        return;
      }

      res.writeHead(404).end();
    });

    try {
      // 1. Slow steady stream succeeds even when total duration exceeds requestTimeoutMs.
      mode = "slow";
      const slowProvisioner = new PiLinkProvisioner({
        hubDir: hubDirSlow,
        env: {},
        requestTimeoutMs: 180,
        stallTimeoutMs: 150,
        maxDownloadMs: 2_000,
      });
      const slowRes = await slowProvisioner.ensureBinary(`${server.url}/manifest.json`);
      assert.equal(slowRes.version, "0.3.2");
      assert.equal((await execFileAsync(slowRes.path, ["--version"])).stdout.trim(), "pi-link 0.3.2");

      // 2. Truly stalled stream aborts promptly after stallTimeoutMs.
      mode = "stall";
      const stallProvisioner = new PiLinkProvisioner({
        hubDir: hubDirStall,
        env: {},
        requestTimeoutMs: 300,
        stallTimeoutMs: 120,
        maxDownloadMs: 2_000,
      });
      await assert.rejects(
        () => stallProvisioner.ensureBinary(`${server.url}/manifest.json`),
        /stalled/i,
      );

      // 3. Primary URL 503 automatically falls back to manifest mirror and verifies SHA256.
      mode = "mirror-fallback";
      const mirrorProvisioner = new PiLinkProvisioner({
        hubDir: hubDirMirror,
        env: {},
      });
      const mirrorRes = await mirrorProvisioner.ensureBinary(`${server.url}/manifest.json`);
      assert.equal(primaryHits, 1);
      assert.equal(mirrorHits, 1);
      assert.equal(mirrorRes.version, "0.3.2");
      assert.equal((await execFileAsync(mirrorRes.path, ["--version"])).stdout.trim(), "pi-link 0.3.2");
    } finally {
      await server.close();
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(hubDirSlow, { recursive: true, force: true });
    await rm(hubDirStall, { recursive: true, force: true });
    await rm(hubDirMirror, { recursive: true, force: true });
  }
});

test("provisioner_fails_over_from_slow_trickling_primary_to_fast_mirror", async () => {
  const fixtureDir = await makeTempDir("pi-hub-trickle-");
  const hubDir = await makeTempDir("pi-hub-trickle-cache-");
  try {
    const { buffer: archiveBytes, sha256 } = await createVersionArchive(fixtureDir, "0.3.2");
    const key = platformKey();
    let trickleHits = 0;
    let mirrorHits = 0;

    const server = await startServer(async (req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          version: "0.3.2",
          platforms: {
            [key]: {
              url: `${server.url}/trickle.tar.gz`,
              mirrors: [`${server.url}/fast-mirror.tar.gz`],
              sha256,
              size: archiveBytes.length,
            },
          },
        }));
        return;
      }
      if (req.url === "/trickle.tar.gz") {
        trickleHits += 1;
        res.writeHead(200, { "Content-Type": "application/gzip" });
        // Trickle 4 bytes every 40ms (100 B/s) so stallTimer never fires,
        // exercising slow-trickle failover to the fast mirror.
        for (let offset = 0; offset < archiveBytes.length && !res.destroyed; offset += 4) {
          res.write(archiveBytes.subarray(offset, Math.min(archiveBytes.length, offset + 4)));
          await new Promise((r) => setTimeout(r, 40));
        }
        if (!res.destroyed) res.end();
        return;
      }
      if (req.url === "/fast-mirror.tar.gz") {
        mirrorHits += 1;
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(archiveBytes);
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const provisioner = new PiLinkProvisioner({
        hubDir,
        env: {},
        stallTimeoutMs: 5_000,
        slowFallbackWindowMs: 160,
        minFallbackBytesPerSec: 10_000,
      });
      assert.ok(
        DEFAULT_MIN_FALLBACK_BYTES_PER_SEC >= 200 * 1024,
        `expected default slow-mirror fallback threshold >= 200 KiB/s, got ${DEFAULT_MIN_FALLBACK_BYTES_PER_SEC}`,
      );
      const resolved = await provisioner.ensureBinary(`${server.url}/manifest.json`);
      assert.equal(trickleHits, 1);
      assert.equal(mirrorHits, 1);
      assert.equal(resolved.version, "0.3.2");
      assert.equal((await execFileAsync(resolved.path, ["--version"])).stdout.trim(), "pi-link 0.3.2");
    } finally {
      await server.close();
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(hubDir, { recursive: true, force: true });
  }
});

test("provisioner_handles_windows_exe_archive_and_cache_path", async () => {
  assert.equal(piLinkBinaryName("win32"), "pi-link.exe");
  assert.equal(piLinkBinaryName("darwin"), "pi-link");
  assert.equal(piLinkBinaryName("linux"), "pi-link");

  const fixtureDir = await makeTempDir("pi-hub-win-fixture-");
  const hubDir = await makeTempDir("pi-hub-win-cache-");
  try {
    const exeSource = join(fixtureDir, "pi-link.exe");
    const archivePath = join(fixtureDir, "pi-link-win32-x64.tar.gz");
    await writeFile(exeSource, "MZ-fake-windows-pe-binary", "utf8");
    await execFileAsync("tar", ["-czf", archivePath, "-C", fixtureDir, "pi-link.exe"]);
    const archiveBytes = await readFile(archivePath);
    const sha256 = createHash("sha256").update(archiveBytes).digest("hex");

    const server = await startServer((req, res) => {
      if (req.url === "/manifest.json") {
        sendJson(res, 200, {
          version: "0.3.6",
          platforms: {
            "win32-x64": {
              url: `${server.url}/pi-link-win32-x64.tar.gz`,
              sha256,
              size: archiveBytes.length,
            },
          },
        });
        return;
      }
      if (req.url === "/pi-link-win32-x64.tar.gz") {
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": archiveBytes.length,
        });
        res.end(archiveBytes);
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    try {
      const provisioner = new PiLinkProvisioner({
        hubDir,
        env: {},
        platform: "win32",
        arch: "x64",
      });
      const resolved = await provisioner.ensureBinary(`${server.url}/manifest.json`);
      assert.equal(resolved.path, join(hubDir, "bin", "pi-link.exe"));
      assert.equal(resolved.source, "cache");
      assert.equal(resolved.version, "0.3.6");
      assert.deepEqual(await readdir(join(hubDir, "bin")), ["pi-link.exe"]);
      assert.equal(await readFile(resolved.path, "utf8"), "MZ-fake-windows-pe-binary");

      const cached = await provisioner.resolveExistingBinary();
      assert.equal(cached?.path, join(hubDir, "bin", "pi-link.exe"));
    } finally {
      await server.close();
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    await rm(hubDir, { recursive: true, force: true });
  }
});
