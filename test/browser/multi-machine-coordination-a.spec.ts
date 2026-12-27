import { expect, test } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { HostedScope } from "@chengzhiyi/pi-web-protocol";
import type { SessionView } from "../../src/contracts/bridge-contract.ts";
import type { FleetSnapshotView, PeerHostSnapshot } from "../../src/contracts/fleet.ts";
import type { WorkspaceAssetManifest, WorkflowJobView } from "../../src/contracts/workspace-assets.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { WorkflowJobService } from "../../src/server/assets/workflow-job-service.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";
import { FleetCoordinator } from "../../src/server/peers/fleet-coordinator.ts";
import { PeerAdapterClient } from "../../src/server/peers/peer-adapter-client.ts";
import { buildPeerHostSnapshot } from "../../src/server/peers/peer-host-snapshot.ts";
import { HostedJobRunner } from "../../src/server/plugins/hosted/capabilities/jobs.ts";
import { DEFAULT_POLICIES } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const WEB_ROOT = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const VIDEO_PLUGIN_ID = "@chengzhiyi/pi-video";
const PEER_ID = "peer-gpu-worker";
const PEER_NAME = "mac-mini-gpu";
const LOCAL_HOSTNAME = "macbook-local";
const LOCAL_WORKSPACE_ID = "lws-coord-a";
const LOCAL_SESSION_ID = "local-coord-a-1";

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function shortJobIdFor(jobId: string, sha256: string): string {
  const alnum = jobId.replace(/[^a-zA-Z0-9]/g, "");
  return alnum.slice(-8) || sha256.slice(0, 8);
}

async function readRequestBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readRequestJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRequestBuffer(req)).toString("utf8").trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function listenLoopback(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

function quietTelemetry(): NodeTelemetry {
  return new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false });
}

function makeSession(options: { id: string; cwd: string; name: string; text: string }): SessionView {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    sessionId: options.id,
    cwd: options.cwd,
    name: options.name,
    model: "example/model",
    thinkingLevel: "off",
    thinkingLevels: ["off"],
    idle: true,
    contextUsage: null,
    messages: [
      {
        id: `${options.id}-u1`,
        role: "user",
        timestamp: now,
        blocks: [{ kind: "text", text: `Prompt for ${options.name}` }],
      },
      {
        id: `${options.id}-a1`,
        role: "assistant",
        timestamp: now,
        blocks: [{ kind: "text", text: options.text }],
      },
    ],
    pluginEntries: [],
  };
}

function noopSecrets() {
  return {
    get: async () => null,
    has: async () => false,
    set: async () => {},
    delete: async () => {},
  };
}

async function withSavedPeerEnv(run: () => Promise<void>): Promise<void> {
  const savedFile = process.env.PI_PEER_ADAPTER_FILE;
  const savedUrl = process.env.PI_PEER_ADAPTER_URL;
  const savedToken = process.env.PI_PEER_ADAPTER_TOKEN;
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    await run();
  } finally {
    if (savedFile === undefined) delete process.env.PI_PEER_ADAPTER_FILE;
    else process.env.PI_PEER_ADAPTER_FILE = savedFile;
    if (savedUrl === undefined) delete process.env.PI_PEER_ADAPTER_URL;
    else process.env.PI_PEER_ADAPTER_URL = savedUrl;
    if (savedToken === undefined) delete process.env.PI_PEER_ADAPTER_TOKEN;
    else process.env.PI_PEER_ADAPTER_TOKEN = savedToken;
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  }
}

async function forwardJson(
  res: ServerResponse,
  upstreamUrl: string,
  remoteToken: string,
  init: RequestInit = {},
): Promise<void> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${remoteToken}`);
  const upstream = await fetch(upstreamUrl, { ...init, headers });
  const text = await upstream.text();
  res.writeHead(upstream.status, {
    "Content-Type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(text);
}

interface MockPeerAdapterHandle {
  url: string;
  token: string;
  checkBlobsCalls: Array<{ peerId: string; sha256s: string[] }>;
  pushBlobCalls: Array<{ peerId: string; sha256: string; bytes: number }>;
  fetchBlobCalls: Array<{ peerId: string; sha256: string }>;
  remoteOpenCalls: Array<{ peerId: string; workspaceId: string; path: string; pluginHint?: string }>;
  buildRemoteOpenUrl(path: string, pluginHint?: string): string;
  close(): Promise<void>;
}

async function startMockPeerAdapter(options: {
  remoteOrigin: string;
  remoteToken: string;
  discoveryFile: string;
}): Promise<MockPeerAdapterHandle> {
  const token = randomBytes(18).toString("base64url");
  const checkBlobsCalls: MockPeerAdapterHandle["checkBlobsCalls"] = [];
  const pushBlobCalls: MockPeerAdapterHandle["pushBlobCalls"] = [];
  const fetchBlobCalls: MockPeerAdapterHandle["fetchBlobCalls"] = [];
  const remoteOpenCalls: MockPeerAdapterHandle["remoteOpenCalls"] = [];

  const buildRemoteOpenUrl = (path: string, pluginHint?: string): string => {
    const target = new URL("/", options.remoteOrigin);
    target.searchParams.set("remoteOpenPath", path);
    if (pluginHint) target.searchParams.set("plugin", pluginHint);
    return target.toString();
  };

  const fetchRemoteSnapshot = async (): Promise<PeerHostSnapshot> => {
    const resp = await fetch(`${options.remoteOrigin}/api/peer-host/snapshot`, {
      headers: { Authorization: `Bearer ${options.remoteToken}` },
    });
    if (!resp.ok) throw new Error(`remote snapshot failed (${resp.status})`);
    return (await resp.json()) as PeerHostSnapshot;
  };

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      sendJson(res, 401, { error: "invalid peer-adapter token" });
      return;
    }
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (req.method === "GET" && parsed.pathname === "/peer-adapter/fleet") {
        const snapshot = await fetchRemoteSnapshot();
        sendJson(res, 200, {
          machines: [
            {
              nodeId: PEER_ID,
              machineId: PEER_ID,
              name: PEER_NAME,
              online: true,
              os: "darwin",
              arch: "arm64",
              tags: ["gpu"],
              linkType: "direct",
              rttMs: 9,
              webappState: "running",
              piWebappVersion: snapshot.piWebappVersion,
              embeddedSupported: snapshot.embeddedStageSupported,
              snapshot,
            },
          ],
          syncedAt: new Date().toISOString(),
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/peer-adapter/blobs/check") {
        const body = await readRequestJson(req);
        const peerId = typeof body.peerId === "string" ? body.peerId : "";
        const sha256s = Array.isArray(body.sha256s)
          ? body.sha256s.filter((item): item is string => typeof item === "string")
          : [];
        if (peerId !== PEER_ID) {
          sendJson(res, 404, { error: `unknown peer: ${peerId}` });
          return;
        }
        checkBlobsCalls.push({ peerId, sha256s });
        await forwardJson(res, `${options.remoteOrigin}/api/workspace-assets/blobs/check`, options.remoteToken, {
          method: "POST",
          headers: { Origin: options.remoteOrigin, "Content-Type": "application/json" },
          body: JSON.stringify({ sha256s }),
        });
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/peer-adapter/blobs/push") {
        const peerId = typeof req.headers["x-peer-id"] === "string" ? req.headers["x-peer-id"] : "";
        const sha256 = typeof req.headers["x-blob-sha256"] === "string" ? req.headers["x-blob-sha256"] : "";
        if (peerId !== PEER_ID) {
          sendJson(res, 404, { error: `unknown peer: ${peerId}` });
          return;
        }
        const rawBytes = await readRequestBuffer(req);
        pushBlobCalls.push({ peerId, sha256, bytes: rawBytes.length });
        await forwardJson(
          res,
          `${options.remoteOrigin}/api/workspace-assets/blobs/${encodeURIComponent(sha256)}`,
          options.remoteToken,
          {
            method: "PUT",
            headers: {
              Origin: options.remoteOrigin,
              "Content-Type": "application/octet-stream",
            },
            body: rawBytes as unknown as BodyInit,
          },
        );
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/peer-adapter/blobs/fetch") {
        const body = await readRequestJson(req);
        const peerId = typeof body.peerId === "string" ? body.peerId : "";
        const sha256 = typeof body.sha256 === "string" ? body.sha256 : "";
        if (peerId !== PEER_ID) {
          sendJson(res, 404, { error: `unknown peer: ${peerId}` });
          return;
        }
        fetchBlobCalls.push({ peerId, sha256 });
        const upstream = await fetch(
          `${options.remoteOrigin}/api/workspace-assets/blobs/${encodeURIComponent(sha256)}`,
          { headers: { Authorization: `Bearer ${options.remoteToken}` } },
        );
        const bytes = Buffer.from(await upstream.arrayBuffer());
        if (!upstream.ok) {
          res.writeHead(upstream.status, {
            "Content-Type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(bytes);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(bytes.length),
          "Cache-Control": "no-store",
        });
        res.end(bytes);
        return;
      }

      if (req.method === "POST" && parsed.pathname === "/peer-adapter/jobs/dispatch") {
        const body = await readRequestJson(req);
        const peerId = typeof body.peerId === "string" ? body.peerId : "";
        if (peerId !== PEER_ID) {
          sendJson(res, 404, { error: `unknown peer: ${peerId}` });
          return;
        }
        const remotePayload: Record<string, unknown> = {
          workspaceId: body.workspaceId,
          pluginId: body.pluginId,
          action: body.action,
          params: body.params ?? {},
          inputs: Array.isArray(body.inputManifest) ? body.inputManifest : [],
          targetNode: "local",
        };
        if (typeof body.remoteWorkspaceId === "string" && body.remoteWorkspaceId) {
          remotePayload.remoteWorkspaceId = body.remoteWorkspaceId;
        }
        await forwardJson(res, `${options.remoteOrigin}/api/workflow-jobs/dispatch`, options.remoteToken, {
          method: "POST",
          headers: { Origin: options.remoteOrigin, "Content-Type": "application/json" },
          body: JSON.stringify(remotePayload),
        });
        return;
      }

      if (parsed.pathname.startsWith("/peer-adapter/jobs/")) {
        const rest = parsed.pathname.slice("/peer-adapter/jobs/".length);
        if (req.method === "POST" && rest.endsWith("/cancel")) {
          const jobId = rest.slice(0, -"/cancel".length);
          const body = await readRequestJson(req);
          if (body.peerId !== PEER_ID) {
            sendJson(res, 404, { error: `unknown peer: ${String(body.peerId)}` });
            return;
          }
          await forwardJson(
            res,
            `${options.remoteOrigin}/api/workflow-jobs/${encodeURIComponent(jobId)}/cancel`,
            options.remoteToken,
            {
              method: "POST",
              headers: { Origin: options.remoteOrigin, "Content-Type": "application/json" },
              body: JSON.stringify({}),
            },
          );
          return;
        }

        if (req.method === "GET" && rest && !rest.includes("/")) {
          const peerId = parsed.searchParams.get("peerId");
          if (peerId !== PEER_ID) {
            sendJson(res, 404, { error: `unknown peer: ${String(peerId)}` });
            return;
          }
          await forwardJson(
            res,
            `${options.remoteOrigin}/api/workflow-jobs/${encodeURIComponent(rest)}`,
            options.remoteToken,
            { method: "GET" },
          );
          return;
        }
      }

      if (req.method === "POST" && parsed.pathname === "/peer-adapter/remote-open") {
        const body = await readRequestJson(req);
        const peerId = typeof body.peerId === "string" ? body.peerId : "";
        const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
        const assetPath = typeof body.path === "string" ? body.path : "";
        const pluginHint = typeof body.pluginHint === "string" ? body.pluginHint : undefined;
        if (peerId !== PEER_ID) {
          sendJson(res, 404, { error: `unknown peer: ${peerId}` });
          return;
        }
        remoteOpenCalls.push({
          peerId,
          workspaceId,
          path: assetPath,
          ...(pluginHint ? { pluginHint } : {}),
        });
        sendJson(res, 200, {
          url: buildRemoteOpenUrl(assetPath, pluginHint),
          linkType: "direct",
          targetMachineName: PEER_NAME,
        });
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const url = await listenLoopback(server);
  await writeFile(options.discoveryFile, JSON.stringify({ url, token, pid: process.pid }), "utf8");
  return {
    url,
    token,
    checkBlobsCalls,
    pushBlobCalls,
    fetchBlobCalls,
    remoteOpenCalls,
    buildRemoteOpenUrl,
    close: () => closeServer(server),
  };
}

interface DualCoordinationHarnessOptions {
  heavyAssetThresholdBytes?: number;
  registerStudioServicePort?: boolean;
  invokeRemotePluginAction: (
    pluginId: string,
    scope: HostedScope,
    action: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
}

interface DualCoordinationHarness {
  root: string;
  localWsDir: string;
  remoteJobsRoot: string;
  remoteCasRoot: string;
  localAssets: WorkspaceAssetService;
  localWorkflowJobs: WorkflowJobService;
  remoteAssets: WorkspaceAssetService;
  remoteWorkflowJobs: WorkflowJobService;
  fleetCoordinator: FleetCoordinator;
  adapter: MockPeerAdapterHandle;
  hostBridge: Bridge;
  remoteBridge: Bridge;
  remoteOrigin: string;
  remoteToken: string;
  studioPort?: number;
  close(): Promise<void>;
}

async function startDualCoordinationHarness(
  options: DualCoordinationHarnessOptions,
): Promise<DualCoordinationHarness> {
  const rawRoot = await mkdtemp(join(tmpdir(), "pi-multi-coord-a-"));
  const root = await realpath(rawRoot);
  const localWsDir = join(root, "local-ws");
  const remoteJobsRoot = join(root, "remote-jobs");
  const remoteCasRoot = join(remoteJobsRoot, "_cas");
  const discoveryFile = join(root, "peer-adapter.json");
  await Promise.all([
    mkdir(localWsDir, { recursive: true }),
    mkdir(remoteJobsRoot, { recursive: true }),
    mkdir(remoteCasRoot, { recursive: true }),
  ]);
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  delete process.env.PI_PEER_ADAPTER_URL;
  delete process.env.PI_PEER_ADAPTER_TOKEN;

  // Machine B (GPU worker) — zero active sessions, real WorkspaceAssetService + WorkflowJobService + HostedPluginIntegration
  const remoteJobRunner = new HostedJobRunner({
    root: join(root, "remote-toolchains"),
    policy: (id) => DEFAULT_POLICIES.get(id)?.jobs,
    pluginIds: () => DEFAULT_POLICIES.keys(),
  });
  let studioPort: number | undefined;
  if (options.registerStudioServicePort) {
    const [studioOrigin] = remoteJobRunner.frameOrigins(VIDEO_PLUGIN_ID, ["studio"]);
    if (!studioOrigin) throw new Error("Expected studio service origin from HostedJobRunner");
    studioPort = Number(new URL(studioOrigin).port);
  }

  const remoteAssets = new WorkspaceAssetService({ remoteCasRoot });
  const remoteWorkflowJobs = new WorkflowJobService({
    assets: remoteAssets,
    remoteJobsRoot,
    localHostname: PEER_NAME,
    asyncPollIntervalMs: 40,
    isAllowedAction: (pluginId, action) => {
      const policy = DEFAULT_POLICIES.get(pluginId);
      return Boolean(policy && (policy.actions.includes(action) || Object.values(policy.tools).includes(action)));
    },
    workflowJobPolicy: (pluginId) => DEFAULT_POLICIES.get(pluginId)?.workflowJobs,
    invokePluginAction: options.invokeRemotePluginAction,
  });
  const remoteIntegration = new HostedPluginIntegration({
    root: join(root, "remote-hosted"),
    hostVersion: "0.1.70",
    workerEntry: join(root, "unused-remote-worker.mjs"),
    ownerId: "remote-owner-coord-a",
    catalog: [],
    policies: DEFAULT_POLICIES,
    resolveSession: () => null,
    scheduledScope: () => null,
    capabilities: {
      secrets: noopSecrets() as never,
      jobs: remoteJobRunner,
      assets: remoteAssets,
      workflowJobs: remoteWorkflowJobs,
    },
  });

  const { host: remoteHost } = terminalHost(remoteJobsRoot);
  remoteHost.snapshot = () =>
    makeSession({ id: "unused-remote-session", cwd: remoteJobsRoot, name: "Idle worker", text: "Worker idle" });
  remoteHost.workspaces = async () => ({ items: [], activeId: null, sessions: [] });
  remoteHost.hosted = remoteIntegration.handlers;
  remoteHost.peerFleet = async () => ({
    configured: false,
    localHostname: PEER_NAME,
    machines: [],
    pendingApprovals: [],
    jobs: [],
    syncedAt: null,
  });
  remoteHost.peerHostSnapshot = () =>
    buildPeerHostSnapshot({
      piWebappVersion: "0.1.70",
      hostname: PEER_NAME,
      workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
      pendingApprovals: () => [],
      workflowJobs: () => remoteWorkflowJobs.list(),
      installedPlugins: () => [
        { id: VIDEO_PLUGIN_ID, name: "Video", workflowActions: ["render", "render_scene3d", "job", "cancel_job"] },
      ],
    });
  const remoteBridge = await startBridge(remoteHost, WEB_ROOT, quietTelemetry(), {
    pluginSettingsFile: join(root, "remote-plugins.json"),
  });
  const remoteUrl = new URL(remoteBridge.url);
  const remoteOrigin = remoteUrl.origin;
  const remoteToken = remoteUrl.hash.slice(1);

  // Loopback mock PeerAdapter bridging Machine A <-> Machine B
  const adapter = await startMockPeerAdapter({ remoteOrigin, remoteToken, discoveryFile });
  process.env.PI_PEER_ADAPTER_FILE = discoveryFile;

  // Machine A (thin client) — real PeerAdapterClient + WorkspaceAssetService + WorkflowJobService + FleetCoordinator
  const localModified = new Date().toISOString();
  const localSession = makeSession({
    id: LOCAL_SESSION_ID,
    cwd: localWsDir,
    name: "Local chat",
    text: "Local host message",
  });
  const localScope: HostedScope = {
    sessionId: LOCAL_SESSION_ID,
    workspaceId: LOCAL_WORKSPACE_ID,
    cwd: localWsDir,
  };
  const peerAdapter = new PeerAdapterClient();
  const localAssets = new WorkspaceAssetService({ peerAdapter });
  const localWorkflowJobs = new WorkflowJobService({
    assets: localAssets,
    peerAdapter,
    localHostname: LOCAL_HOSTNAME,
    ...(options.heavyAssetThresholdBytes !== undefined
      ? { heavyAssetThresholdBytes: options.heavyAssetThresholdBytes }
      : {}),
    isAllowedAction: (pluginId, action) => {
      const policy = DEFAULT_POLICIES.get(pluginId);
      return Boolean(policy && (policy.actions.includes(action) || Object.values(policy.tools).includes(action)));
    },
    workflowJobPolicy: (pluginId) => DEFAULT_POLICIES.get(pluginId)?.workflowJobs,
    invokePluginAction: async () => {
      throw new Error("Unexpected local plugin invocation on Machine A");
    },
  });
  const localIntegration = new HostedPluginIntegration({
    root: join(root, "local-hosted"),
    hostVersion: "0.1.70",
    workerEntry: join(root, "unused-local-worker.mjs"),
    ownerId: "local-owner-coord-a",
    catalog: [],
    policies: DEFAULT_POLICIES,
    resolveSession: (sessionId) => (sessionId === LOCAL_SESSION_ID ? localScope : null),
    scheduledScope: () => localScope,
    capabilities: {
      secrets: noopSecrets() as never,
      assets: localAssets,
      workflowJobs: localWorkflowJobs,
      peerAdapter,
    },
  });

  let hostBridge: Bridge | undefined;
  const fleetCoordinator = new FleetCoordinator({
    peerAdapter,
    localHostname: LOCAL_HOSTNAME,
    localJobs: () => localWorkflowJobs.list(),
    syncRemoteJobs: () => localWorkflowJobs.syncActiveRemoteJobs(),
    publish: (event) => hostBridge?.publish(event),
    idlePollMs: 200,
    activePollMs: 200,
  });

  const { host } = terminalHost(localWsDir);
  host.snapshot = () => localSession;
  host.workspaces = async () => ({
    items: [{ id: LOCAL_WORKSPACE_ID, path: localWsDir, title: "Local workspace" }],
    activeId: LOCAL_WORKSPACE_ID,
    sessions: [
      {
        id: LOCAL_SESSION_ID,
        workspaceId: LOCAL_WORKSPACE_ID,
        path: null,
        name: "Local chat",
        modified: localModified,
        idle: true,
      },
    ],
  });
  host.hosted = localIntegration.handlers;
  host.peerFleet = (opts) => fleetCoordinator.getSnapshot(opts);
  host.peerJobs = () => localWorkflowJobs.list();
  host.peerMaterializeJob = (jobId, path) => localWorkflowJobs.materializeOutput(jobId, path);
  host.peerCancelJob = (jobId) => localWorkflowJobs.cancelById(jobId);
  host.peerOpenStage = (input) => peerAdapter.openStage(input);
  host.onSubscriberCountChange = (count) => fleetCoordinator.setActiveSubscribers(count);

  hostBridge = await startBridge(host, WEB_ROOT, quietTelemetry(), {
    pluginSettingsFile: join(root, "host-plugins.json"),
  });

  return {
    root,
    localWsDir,
    remoteJobsRoot,
    remoteCasRoot,
    localAssets,
    localWorkflowJobs,
    remoteAssets,
    remoteWorkflowJobs,
    fleetCoordinator,
    adapter,
    hostBridge,
    remoteBridge,
    remoteOrigin,
    remoteToken,
    ...(studioPort !== undefined ? { studioPort } : {}),
    async close() {
      fleetCoordinator.close();
      for (const job of remoteWorkflowJobs.list()) {
        if (job.state === "queued" || job.state === "running") {
          await remoteWorkflowJobs.cancelById(job.jobId).catch(() => {});
        }
      }
      await hostBridge.close();
      await localIntegration.shutdown();
      await adapter.close();
      await remoteBridge.close();
      await remoteIntegration.shutdown();
      await remoteJobRunner.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test("Scenario 1: incremental push, isolated remote execution, live progress bar, and <=50 MiB verified auto-materialization with conflict-safe rename", async ({ page }) => {
  await withSavedPeerEnv(async () => {
    const sceneBytes = Buffer.from('{"scene":"dengdou-ep1","fps":30}\n');
    const propBytes = Buffer.from("glTF-binary-prop-cached-in-remote-cas");
    const sceneSha = sha256Hex(sceneBytes);
    const propSha = sha256Hex(propBytes);

    const originalConflictBytes = Buffer.from("LOCAL-USER-EXPORT-MUST-NOT-BE-OVERWRITTEN");
    const remoteFinalBytes = Buffer.from("REMOTE-GPU-RENDERED-FINAL-MP4-BYTES");
    const remoteConflictBytes = Buffer.from("REMOTE-GPU-RENDERED-CONFLICT-MP4-BYTES");
    const remoteFinalSha = sha256Hex(remoteFinalBytes);
    const remoteConflictSha = sha256Hex(remoteConflictBytes);

    let completionReleased = false;

    let remoteStagingDir: string | null = null;
    let remoteStagedSceneBytes: Buffer | null = null;
    let remoteStagedPropBytes: Buffer | null = null;

    const env = await startDualCoordinationHarness({
      invokeRemotePluginAction: async (_pluginId, scope, action, params) => {
        if (action === "render_scene3d") {
          remoteStagingDir = scope.cwd;
          remoteStagedSceneBytes = await readFile(join(scope.cwd, "scene.pi3d"));
          remoteStagedPropBytes = await readFile(join(scope.cwd, "prop.glb"));
          return {
            asyncJobId: "s3d_scenario_1",
            state: "running",
            progressPercent: 45,
            stageLabel: "rendering",
            progress: "45/100 frames",
            heartbeatAt: Date.now(),
          };
        }
        if (action === "job") {
          if (!completionReleased) {
            return {
              asyncJobId: String(params.jobId ?? "s3d_scenario_1"),
              state: "running",
              progressPercent: 45,
              stageLabel: "rendering",
              progress: "45/100 frames",
              heartbeatAt: Date.now(),
            };
          }
          await mkdir(dirname(join(scope.cwd, "exports/final.mp4")), { recursive: true });
          await writeFile(join(scope.cwd, "exports/final.mp4"), remoteFinalBytes);
          await writeFile(join(scope.cwd, "exports/conflict.mp4"), remoteConflictBytes);
          return {
            asyncJobId: String(params.jobId ?? "s3d_scenario_1"),
            state: "done",
            progressPercent: 100,
            stageLabel: "done",
            progress: "Done",
            heartbeatAt: Date.now(),
            files: ["exports/final.mp4", "exports/conflict.mp4"],
          };
        }
        if (action === "cancel_job") {
          return { ok: true, state: "cancelled" };
        }
        throw new Error(`Unexpected remote plugin action: ${action}`);
      },
    });

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      // Seed Machine A workspace with two inputs + one pre-existing conflicting output file
      await writeFile(join(env.localWsDir, "scene.pi3d"), sceneBytes);
      await writeFile(join(env.localWsDir, "prop.glb"), propBytes);
      await mkdir(join(env.localWsDir, "exports"), { recursive: true });
      await writeFile(join(env.localWsDir, "exports/conflict.mp4"), originalConflictBytes);

      // Pre-seed ONLY prop.glb into Machine B's remoteCasRoot (Machine B has zero active sessions)
      await env.remoteAssets.putRemoteJobBlob(propSha, propBytes);

      await page.addInitScript(() => {
        localStorage.setItem("pi-web-locale", "zh");
        localStorage.setItem("pi-web-theme", "light");
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(env.hostBridge.url);

      await expect(page.getByText("Local host message", { exact: true })).toBeVisible();
      const switcher = page.locator("[data-machine-switcher]");
      await expect(switcher).toBeVisible();
      await switcher.click();
      await expect(page.getByRole("menu", { name: "切换机器" }).getByRole("menuitemradio", { name: new RegExp(PEER_NAME) })).toBeVisible();
      await page.keyboard.press("Escape");

      // Dispatch workflow job on Machine A targeting Machine B
      const started = await env.localWorkflowJobs.dispatch(
        { cwd: env.localWsDir, workspaceId: LOCAL_WORKSPACE_ID, sessionId: LOCAL_SESSION_ID },
        VIDEO_PLUGIN_ID,
        {
          pluginId: VIDEO_PLUGIN_ID,
          action: "render_scene3d",
          targetNode: PEER_ID,
          params: { quality: "high" },
          inputs: [
            { path: "scene.pi3d", sha256: sceneSha },
            { path: "prop.glb", sha256: propSha },
          ],
        },
      );
      await env.fleetCoordinator.refreshNow();

      // Sidebar conditional activity strip appears for active offload job -> opens CoordinationPanel
      const activityStrip = page.locator('button[class*="activityStrip"]').filter({ hasText: "1 个卸载作业运行中" });
      await expect(activityStrip).toBeVisible();
      await activityStrip.click();

      const panel = page.locator("[data-coordination-panel]");
      await expect(panel).toBeVisible();
      const jobCard = panel.locator(`[data-coordination-job="${started.jobId}"]`);
      await expect(jobCard).toBeVisible();
      await expect(panel.locator("[data-coordination-job]")).toHaveCount(1);
      await expect(jobCard).toContainText(`${LOCAL_HOSTNAME} → ${PEER_NAME}`);
      await expect(jobCard).toContainText("pi-video · render_scene3d");

      // Wait for async progress update (45%, rendering) in real Chromium
      const progressBar = jobCard.getByRole("progressbar");
      await expect(progressBar).toHaveAttribute("aria-valuenow", "45");
      await expect(jobCard).toContainText("rendering");

      // Release Machine B completion and wait for UI to settle to done + auto-materialized outputs
      completionReleased = true;
      await expect(jobCard).toHaveAttribute("data-job-state", "done");
      await expect(jobCard).toContainText("已完成");

      // Verify incremental blob transfer: checkBlobs checked both, pushBlob transferred ONLY scene.pi3d!
      expect(env.adapter.checkBlobsCalls).toHaveLength(1);
      expect(env.adapter.checkBlobsCalls[0]?.sha256s).toEqual([sceneSha, propSha]);
      expect(env.adapter.pushBlobCalls).toHaveLength(1);
      expect(env.adapter.pushBlobCalls[0]?.sha256).toBe(sceneSha);
      expect(env.adapter.pushBlobCalls[0]?.bytes).toBe(sceneBytes.length);

      // Verify Machine B executed in isolated remote-jobs/<jobId>/ with both inputs materialized
      expect(remoteStagingDir).toBe(`${env.remoteJobsRoot}${sep}${started.jobId}`);
      expect(remoteStagedSceneBytes).toEqual(sceneBytes);
      expect(remoteStagedPropBytes).toEqual(propBytes);

      const expectedConflictLocalPath = `exports/conflict-remote-${shortJobIdFor(started.jobId, remoteConflictSha)}.mp4`;

      // Verify UI badges for both outputs (sha256 + materialized + conflict-safe rename)
      const finalRow = jobCard.locator('[data-job-output="exports/final.mp4"]');
      await expect(finalRow).toHaveAttribute("data-materialization-state", "materialized");
      await expect(finalRow).toContainText("exports/final.mp4");
      await expect(finalRow).toContainText(`sha256: ${remoteFinalSha.slice(0, 8)}`);
      await expect(finalRow).toContainText("已校验并物化");

      const conflictRow = jobCard.locator('[data-job-output="exports/conflict.mp4"]');
      await expect(conflictRow).toHaveAttribute("data-materialization-state", "materialized");
      await expect(conflictRow).toContainText(expectedConflictLocalPath);
      await expect(conflictRow).toContainText(`sha256: ${remoteConflictSha.slice(0, 8)}`);
      await expect(conflictRow).toContainText("冲突已安全重命名");
      await expect(conflictRow.locator('[data-conflict-renamed="true"]')).toBeVisible();

      // Verify Machine A local disk: fresh file written, conflicting local file untouched, renamed file written
      expect(await readFile(join(env.localWsDir, "exports/final.mp4"))).toEqual(remoteFinalBytes);
      expect(sha256Hex(await readFile(join(env.localWsDir, "exports/final.mp4")))).toBe(remoteFinalSha);
      expect(await readFile(join(env.localWsDir, "exports/conflict.mp4"))).toEqual(originalConflictBytes);
      expect(await readFile(join(env.localWsDir, expectedConflictLocalPath))).toEqual(remoteConflictBytes);
      expect(sha256Hex(await readFile(join(env.localWsDir, expectedConflictLocalPath)))).toBe(remoteConflictSha);

      // Verify assets/manifest.json persisted remoteProvenance for both materialized outputs
      const manifest = JSON.parse(
        await readFile(join(env.localWsDir, "assets/manifest.json"), "utf8"),
      ) as WorkspaceAssetManifest;
      const finalAsset = manifest.assets.find((entry) => entry.path === "exports/final.mp4");
      expect(finalAsset?.sha256).toBe(remoteFinalSha);
      expect(finalAsset?.remoteProvenance).toEqual({
        ownerNode: PEER_ID,
        jobId: started.jobId,
        sha256: remoteFinalSha,
      });
      const conflictAsset = manifest.assets.find((entry) => entry.path === expectedConflictLocalPath);
      expect(conflictAsset?.sha256).toBe(remoteConflictSha);
      expect(conflictAsset?.remoteProvenance).toEqual({
        ownerNode: PEER_ID,
        jobId: started.jobId,
        sha256: remoteConflictSha,
      });

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      try {
        if (!page.isClosed()) await page.goto("about:blank");
      } finally {
        await env.close();
      }
    }
  });
});

test("Scenario 2: >50 MiB heavy output stays remote_only until manual materialize and remote-open invokes window.open cleanly", async ({ page }) => {
  await withSavedPeerEnv(async () => {
    const heavyBytes = Buffer.alloc(2048, 0x4b);
    const heavySha = sha256Hex(heavyBytes);
    const heavyRelPath = "exports/heavy-master.mp4";

    let completionReleased = false;

    const env = await startDualCoordinationHarness({
      heavyAssetThresholdBytes: 512,
      invokeRemotePluginAction: async (_pluginId, scope, action, params) => {
        if (action === "render_scene3d") {
          return {
            asyncJobId: "s3d_heavy_1",
            state: "running",
            progressPercent: 60,
            stageLabel: "encoding",
            progress: "60/100 frames",
            heartbeatAt: Date.now(),
          };
        }
        if (action === "job") {
          if (!completionReleased) {
            return {
              asyncJobId: String(params.jobId ?? "s3d_heavy_1"),
              state: "running",
              progressPercent: 60,
              stageLabel: "encoding",
              progress: "60/100 frames",
              heartbeatAt: Date.now(),
            };
          }
          await mkdir(dirname(join(scope.cwd, heavyRelPath)), { recursive: true });
          await writeFile(join(scope.cwd, heavyRelPath), heavyBytes);
          return {
            asyncJobId: String(params.jobId ?? "s3d_heavy_1"),
            state: "done",
            progressPercent: 100,
            stageLabel: "done",
            progress: "Done",
            heartbeatAt: Date.now(),
            files: [heavyRelPath],
          };
        }
        if (action === "cancel_job") {
          return { ok: true, state: "cancelled" };
        }
        throw new Error(`Unexpected remote plugin action: ${action}`);
      },
    });

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      await page.addInitScript(() => {
        localStorage.setItem("pi-web-locale", "zh");
        localStorage.setItem("pi-web-theme", "light");
        (window as unknown as { __openedUrls: Array<{ url: string; target?: string; features?: string }> }).__openedUrls = [];
        window.open = (url?: string | URL, target?: string, features?: string) => {
          (window as unknown as { __openedUrls: Array<{ url: string; target?: string; features?: string }> }).__openedUrls.push({
            url: String(url ?? ""),
            target,
            features,
          });
          return null;
        };
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(env.hostBridge.url);

      await expect(page.getByText("Local host message", { exact: true })).toBeVisible();
      const switcher = page.locator("[data-machine-switcher]");
      await expect(switcher).toBeVisible();
      await switcher.click();
      await expect(page.getByRole("menu", { name: "切换机器" }).getByRole("menuitemradio", { name: new RegExp(PEER_NAME) })).toBeVisible();
      await page.keyboard.press("Escape");

      const started = await env.localWorkflowJobs.dispatch(
        { cwd: env.localWsDir, workspaceId: LOCAL_WORKSPACE_ID, sessionId: LOCAL_SESSION_ID },
        VIDEO_PLUGIN_ID,
        {
          pluginId: VIDEO_PLUGIN_ID,
          action: "render_scene3d",
          targetNode: PEER_ID,
          params: {},
          inputs: [],
        },
      );
      await env.fleetCoordinator.refreshNow();

      // Open CoordinationPanel while job is active, then release completion
      const activityStrip = page.locator('button[class*="activityStrip"]').filter({ hasText: "1 个卸载作业运行中" });
      await expect(activityStrip).toBeVisible();
      await activityStrip.click();

      const panel = page.locator("[data-coordination-panel]");
      const jobCard = panel.locator(`[data-coordination-job="${started.jobId}"]`);
      await expect(jobCard).toBeVisible();

      completionReleased = true;
      await expect(jobCard).toHaveAttribute("data-job-state", "done");

      // Heavy output (>512 bytes threshold) stays remote_only and is NOT yet written to Machine A's disk
      const outputRow = jobCard.locator(`[data-job-output="${heavyRelPath}"]`);
      await expect(outputRow).toHaveAttribute("data-materialization-state", "remote_only");
      await expect(outputRow).toContainText("远端大文件 (>50 MiB)");
      await expect(outputRow).toContainText(`sha256: ${heavySha.slice(0, 8)}`);
      const materializeBtn = outputRow.getByRole("button", { name: "下载并物化", exact: true });
      const remoteOpenBtn = outputRow.getByRole("button", { name: "远端直开", exact: true });
      await expect(materializeBtn).toBeVisible();
      await expect(remoteOpenBtn).toBeVisible();
      expect(env.adapter.fetchBlobCalls).toHaveLength(0);
      expect(existsSync(join(env.localWsDir, heavyRelPath))).toBe(false);

      // Click [远端直开] -> triggers /api/peers/remote-open and calls window.open with exact loopback URL
      const expectedRemoteOpenUrl = env.adapter.buildRemoteOpenUrl(heavyRelPath, VIDEO_PLUGIN_ID);
      await remoteOpenBtn.click();
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { __openedUrls: Array<{ url: string; target?: string; features?: string }> }).__openedUrls,
          ),
        )
        .toEqual([
          {
            url: expectedRemoteOpenUrl,
            target: "_blank",
            features: "noopener,noreferrer",
          },
        ]);
      expect(env.adapter.remoteOpenCalls).toEqual([
        {
          peerId: PEER_ID,
          workspaceId: LOCAL_WORKSPACE_ID,
          path: heavyRelPath,
          pluginHint: VIDEO_PLUGIN_ID,
        },
      ]);

      // Click [下载并物化] -> fetches blob, verifies sha256, writes local disk, updates UI to materialized
      await materializeBtn.click();
      await expect(outputRow).toHaveAttribute("data-materialization-state", "materialized");
      await expect(outputRow).toContainText("已校验并物化");
      await expect(materializeBtn).toHaveCount(0);

      expect(env.adapter.fetchBlobCalls).toEqual([{ peerId: PEER_ID, sha256: heavySha }]);
      expect(existsSync(join(env.localWsDir, heavyRelPath))).toBe(true);
      const localBytes = await readFile(join(env.localWsDir, heavyRelPath));
      expect(localBytes).toEqual(heavyBytes);
      expect(sha256Hex(localBytes)).toBe(heavySha);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      try {
        if (!page.isClosed()) await page.goto("about:blank");
      } finally {
        await env.close();
      }
    }
  });
});

test("Scenario 3: live async job cancellation via CoordinationPanel invokes remote cancel handler and transitions to cancelled", async ({ page }) => {
  await withSavedPeerEnv(async () => {
    const cancelledAsyncJobIds: string[] = [];

    const env = await startDualCoordinationHarness({
      invokeRemotePluginAction: async (_pluginId, _scope, action, params) => {
        if (action === "render_scene3d") {
          return {
            asyncJobId: "s3d_long_cancel",
            state: "running",
            progressPercent: 20,
            stageLabel: "rendering",
            progress: "20/100 frames",
            heartbeatAt: Date.now(),
          };
        }
        if (action === "job") {
          const id = String(params.jobId ?? "s3d_long_cancel");
          if (cancelledAsyncJobIds.includes(id)) {
            return { asyncJobId: id, state: "cancelled", progress: "Cancelled", heartbeatAt: Date.now() };
          }
          return {
            asyncJobId: id,
            state: "running",
            progressPercent: 20,
            stageLabel: "rendering",
            progress: "20/100 frames",
            heartbeatAt: Date.now(),
          };
        }
        if (action === "cancel_job") {
          cancelledAsyncJobIds.push(String(params.jobId ?? ""));
          return { ok: true, state: "cancelled" };
        }
        throw new Error(`Unexpected remote plugin action: ${action}`);
      },
    });

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      await page.addInitScript(() => {
        localStorage.setItem("pi-web-locale", "zh");
        localStorage.setItem("pi-web-theme", "light");
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(env.hostBridge.url);

      await expect(page.getByText("Local host message", { exact: true })).toBeVisible();
      const switcher = page.locator("[data-machine-switcher]");
      await expect(switcher).toBeVisible();
      await switcher.click();
      await expect(page.getByRole("menu", { name: "切换机器" }).getByRole("menuitemradio", { name: new RegExp(PEER_NAME) })).toBeVisible();
      await page.keyboard.press("Escape");

      const started = await env.localWorkflowJobs.dispatch(
        { cwd: env.localWsDir, workspaceId: LOCAL_WORKSPACE_ID, sessionId: LOCAL_SESSION_ID },
        VIDEO_PLUGIN_ID,
        {
          pluginId: VIDEO_PLUGIN_ID,
          action: "render_scene3d",
          targetNode: PEER_ID,
          params: {},
          inputs: [],
        },
      );
      await env.fleetCoordinator.refreshNow();

      const activityStrip = page.locator('button[class*="activityStrip"]').filter({ hasText: "1 个卸载作业运行中" });
      await expect(activityStrip).toBeVisible();
      await activityStrip.click();

      const panel = page.locator("[data-coordination-panel]");
      const jobCard = panel.locator(`[data-coordination-job="${started.jobId}"]`);
      await expect(jobCard).toBeVisible();
      await expect(jobCard.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "20");

      const cancelBtn = jobCard.getByRole("button", { name: "取消", exact: true });
      await expect(cancelBtn).toBeVisible();
      await cancelBtn.click();

      await expect(jobCard).toHaveAttribute("data-job-state", "cancelled");
      await expect(jobCard).toContainText("已取消");
      await expect(cancelBtn).toHaveCount(0);
      await expect(activityStrip).toHaveCount(0);

      expect(cancelledAsyncJobIds).toEqual(["s3d_long_cancel"]);

      // Confirm remote bridge reports cancelled state directly
      const remoteStatusRes = await fetch(
        `${env.remoteOrigin}/api/workflow-jobs/${encodeURIComponent(started.jobId)}`,
        { headers: { Authorization: `Bearer ${env.remoteToken}` } },
      );
      expect(remoteStatusRes.status).toBe(200);
      const remoteJob = (await remoteStatusRes.json()) as WorkflowJobView;
      expect(remoteJob.state).toBe("cancelled");

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      try {
        if (!page.isClosed()) await page.goto("about:blank");
      } finally {
        await env.close();
      }
    }
  });
});

test("Scenario 4: controlled GET /api/peer-host/service-ports enforces Bearer auth and returns only allowlisted service ports", async () => {
  await withSavedPeerEnv(async () => {
    const env = await startDualCoordinationHarness({
      registerStudioServicePort: true,
      invokeRemotePluginAction: async () => ({}),
    });

    try {
      const studioPort = env.studioPort;
      if (studioPort === undefined) throw new Error("Expected studioPort to be registered");

      // Unauthenticated request -> 401
      const noAuthRes = await fetch(`${env.remoteOrigin}/api/peer-host/service-ports`);
      expect(noAuthRes.status).toBe(401);

      // Wrong Bearer token -> 401
      const wrongAuthRes = await fetch(`${env.remoteOrigin}/api/peer-host/service-ports`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(wrongAuthRes.status).toBe(401);

      // Valid Bearer token -> 200 containing only registered allowlisted service port entries
      const authedRes = await fetch(`${env.remoteOrigin}/api/peer-host/service-ports`, {
        headers: { Authorization: `Bearer ${env.remoteToken}` },
      });
      expect(authedRes.status).toBe(200);
      const payload = (await authedRes.json()) as {
        ports: Array<{ pluginId: string; service: string; port: number; companionPort?: number }>;
      };
      expect(payload).toEqual({
        ports: [
          {
            pluginId: VIDEO_PLUGIN_ID,
            service: "studio",
            port: studioPort,
            companionPort: studioPort + 1,
          },
        ],
      });
    } finally {
      await env.close();
    }
  });
});

test("Scenario 5: single-machine purity renders zero coordination/fleet chrome and zero console, page, or network errors", async ({ page }) => {
  await withSavedPeerEnv(async () => {
    const rawRoot = await mkdtemp(join(tmpdir(), "pi-single-coord-a-"));
    const root = await realpath(rawRoot);
    delete process.env.PI_PEER_ADAPTER_FILE;
    delete process.env.PI_PEER_ADAPTER_URL;
    delete process.env.PI_PEER_ADAPTER_TOKEN;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");

    const { host } = terminalHost(root);
    const localSession = makeSession({
      id: LOCAL_SESSION_ID,
      cwd: root,
      name: "Local chat",
      text: "Local host message",
    });
    host.snapshot = () => localSession;
    host.workspaces = async () => ({
      items: [{ id: LOCAL_WORKSPACE_ID, path: root, title: "Local workspace" }],
      activeId: LOCAL_WORKSPACE_ID,
      sessions: [
        {
          id: LOCAL_SESSION_ID,
          workspaceId: LOCAL_WORKSPACE_ID,
          path: null,
          name: "Local chat",
          modified: new Date().toISOString(),
          idle: true,
        },
      ],
    });

    let bridge: Bridge | undefined;
    const peerAdapter = new PeerAdapterClient();
    const localAssets = new WorkspaceAssetService({ peerAdapter });
    const localWorkflowJobs = new WorkflowJobService({
      assets: localAssets,
      peerAdapter,
      localHostname: LOCAL_HOSTNAME,
      isAllowedAction: () => false,
      invokePluginAction: async () => ({}),
    });
    const fleetCoordinator = new FleetCoordinator({
      peerAdapter,
      localHostname: LOCAL_HOSTNAME,
      localJobs: () => localWorkflowJobs.list(),
      syncRemoteJobs: () => localWorkflowJobs.syncActiveRemoteJobs(),
      publish: (event) => bridge?.publish(event),
    });
    host.peerFleet = (opts) => fleetCoordinator.getSnapshot(opts);
    host.peerJobs = () => localWorkflowJobs.list();
    host.peerMaterializeJob = (jobId, path) => localWorkflowJobs.materializeOutput(jobId, path);
    host.peerCancelJob = (jobId) => localWorkflowJobs.cancelById(jobId);
    host.peerOpenStage = (input) => peerAdapter.openStage(input);
    host.onSubscriberCountChange = (count) => fleetCoordinator.setActiveSubscribers(count);

    bridge = await startBridge(host, WEB_ROOT, quietTelemetry(), {
      pluginSettingsFile: join(root, "plugins.json"),
    });
    const bridgeUrl = new URL(bridge.url);
    const bridgeOrigin = bridgeUrl.origin;
    const bridgeToken = bridgeUrl.hash.slice(1);

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedRequests: string[] = [];
    const httpErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("requestfailed", (req) => {
      failedRequests.push(`${req.method()} ${req.url()} (${req.failure()?.errorText ?? "failed"})`);
    });
    page.on("response", (res) => {
      if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`);
    });

    try {
      await page.addInitScript(() => {
        localStorage.setItem("pi-web-locale", "zh");
        localStorage.setItem("pi-web-theme", "light");
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(bridge.url);

      await expect(page.getByText("Local host message", { exact: true })).toBeVisible();
      await expect(page.getByText("Local workspace", { exact: true })).toBeVisible();

      // Zero fleet / coordination chrome in unconfigured single-machine mode
      await expect(page.locator("[data-coordination-panel]")).toHaveCount(0);
      await expect(page.locator("[data-coordination-job]")).toHaveCount(0);
      await expect(page.locator('button[class*="activityStrip"]')).toHaveCount(0);
      await expect(page.getByText("机器与工作区", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Machines & workspaces", { exact: true })).toHaveCount(0);
      await expect(page.getByText("算力卸载作业", { exact: true })).toHaveCount(0);
      await expect(page.locator('section[aria-label^="本机 ·"]')).toHaveCount(0);
      await expect(page.locator('nav[aria-label="机器切换"]')).toHaveCount(0);

      // Confirm backend fleet & jobs endpoints stay cleanly inert
      const fleetRes = await fetch(`${bridgeOrigin}/api/peers/fleet`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      });
      expect(fleetRes.status).toBe(200);
      const fleet = (await fleetRes.json()) as FleetSnapshotView;
      expect(fleet.configured).toBe(false);
      expect(fleet.machines).toEqual([]);
      expect(fleet.jobs).toEqual([]);

      const jobsRes = await fetch(`${bridgeOrigin}/api/peers/jobs`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      });
      expect(jobsRes.status).toBe(200);
      expect(await jobsRes.json()).toEqual({ jobs: [] });

      // Assert zero console, page, and network errors BEFORE tearing down via about:blank
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
      expect(httpErrors).toEqual([]);
    } finally {
      try {
        if (!page.isClosed()) await page.goto("about:blank");
      } finally {
        fleetCoordinator.close();
        await bridge.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});
