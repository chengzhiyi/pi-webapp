import { expect, test } from "@playwright/test";
import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PeerTrustStore, peerTools } from "../../src/plugins/builtin/peers/server/tools.ts";
import type { SessionView, WorkspaceListView } from "../../src/contracts/bridge-contract.ts";
import type {
  FleetSnapshotView,
  PeerDelegatedSessionState,
  PeerDelegatedSessionStatusView,
  PeerHostSnapshot,
  PeerPendingApproval,
} from "../../src/contracts/fleet.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { FleetCoordinator } from "../../src/server/peers/fleet-coordinator.ts";
import { PeerAdapterClient } from "../../src/server/peers/peer-adapter-client.ts";
import { PeerHostDelegationService } from "../../src/server/peers/peer-host-delegation.ts";
import { buildPeerHostSnapshot, interactionToPeerApproval } from "../../src/server/peers/peer-host-snapshot.ts";
import { ExecuteApprovals } from "../../src/server/plugins/hosted/capabilities/execute-approvals.ts";
import { InteractionAlreadyResolvedError } from "../../src/server/sessions/workspace-sessions.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { WorkspaceRegistry, workspaceRegistryPath } from "../../src/server/workspaces/workspaces.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const WEB_ROOT = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const PEER_ID = "peer-mac-mini";
const PEER_NAME = "mac-mini-test";
const LOCAL_HOSTNAME = "macbook-local";
const LOCAL_WORKSPACE_ID = "lws-1";
const LOCAL_SESSION_ID = "local-1";
const REMOTE_SESSION_ALPHA = "rsess-1";
const REMOTE_SESSION_BETA = "rsess-2";

async function readRequestJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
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

function makeSession(options: {
  id: string;
  cwd: string;
  name: string;
  text: string;
}): SessionView {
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

async function startMockPeerAdapter(options: {
  remoteOrigin: string;
  remoteToken: string;
  discoveryFile: string;
}): Promise<{
  url: string;
  token: string;
  close(): Promise<void>;
}> {
  const token = randomBytes(18).toString("base64url");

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
              tags: ["QA"],
              linkType: "direct",
              rttMs: 12,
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

      if (req.method === "POST" && parsed.pathname === "/peer-adapter/sessions/delegate") {
        const body = await readRequestJson(req);
        const { peerId, ...payload } = body;
        if (peerId !== PEER_ID) {
          sendJson(res, 404, { error: `unknown peer: ${String(peerId)}` });
          return;
        }
        await forwardJson(res, `${options.remoteOrigin}/api/peer-host/sessions/delegate`, options.remoteToken, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        return;
      }

      if (parsed.pathname.startsWith("/peer-adapter/sessions/")) {
        const rest = parsed.pathname.slice("/peer-adapter/sessions/".length);
        if (req.method === "POST" && rest.endsWith("/approve")) {
          const sessionId = rest.slice(0, -"/approve".length);
          const body = await readRequestJson(req);
          const { peerId, ...payload } = body;
          if (peerId !== PEER_ID) {
            sendJson(res, 404, { error: `unknown peer: ${String(peerId)}` });
            return;
          }
          await forwardJson(
            res,
            `${options.remoteOrigin}/api/peer-host/sessions/${encodeURIComponent(sessionId)}/approve`,
            options.remoteToken,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            },
          );
          return;
        }

        if (req.method === "POST" && rest.endsWith("/abort")) {
          const sessionId = rest.slice(0, -"/abort".length);
          const body = await readRequestJson(req);
          if (body.peerId !== PEER_ID) {
            sendJson(res, 404, { error: `unknown peer: ${String(body.peerId)}` });
            return;
          }
          await forwardJson(
            res,
            `${options.remoteOrigin}/api/peer-host/sessions/${encodeURIComponent(sessionId)}/abort`,
            options.remoteToken,
            { method: "POST" },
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
            `${options.remoteOrigin}/api/peer-host/sessions/${encodeURIComponent(rest)}`,
            options.remoteToken,
            { method: "GET" },
          );
          return;
        }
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
    close: () => closeServer(server),
  };
}

test("single-machine control opens zero mention menus and renders zero coordination chrome without PI_PEER_ADAPTER_FILE", async ({ page }) => {
  await withSavedPeerEnv(async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-single-coord-b-"));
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
      sessions: [{ id: LOCAL_SESSION_ID, workspaceId: LOCAL_WORKSPACE_ID, path: null, name: "Local chat", modified: new Date().toISOString(), idle: true }],
    });

    let bridge: Bridge | undefined;
    const peerAdapter = new PeerAdapterClient();
    const fleetCoordinator = new FleetCoordinator({
      peerAdapter,
      localHostname: LOCAL_HOSTNAME,
      localJobs: () => [],
      publish: (event) => bridge?.publish(event),
    });
    host.peerFleet = (options) => fleetCoordinator.getSnapshot(options);
    host.peerOpenStage = (input) => peerAdapter.openStage(input);
    host.onSubscriberCountChange = (count) => fleetCoordinator.setActiveSubscribers(count);

    bridge = await startBridge(host, WEB_ROOT, quietTelemetry(), { pluginSettingsFile: join(root, "plugins.json") });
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
      await page.goto(bridge.url);

      await expect(page.getByText("Local host message", { exact: true })).toBeVisible();
      await expect(page.getByText("Local workspace", { exact: true })).toBeVisible();
      await expect(page.getByText("机器与工作区", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Machines & workspaces", { exact: true })).toHaveCount(0);
      await expect(page.locator('section[aria-label^="本机 ·"]')).toHaveCount(0);
      await expect(page.locator("[data-coordination-panel]")).toHaveCount(0);
      await expect(page.getByRole("button", { name: /待确认|委派中|条结果未读/ })).toHaveCount(0);

      const composer = page.getByRole("textbox");
      await expect(composer).toBeEnabled();
      await composer.click();
      await page.keyboard.type("@");
      await expect(page.locator("[data-machine-mention-menu]")).toHaveCount(0);
      await page.keyboard.type("mac");
      await expect(page.locator("[data-machine-mention-menu]")).toHaveCount(0);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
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

test("dual-instance E2E verifies @machine mentions, 1A approval, non-intrusive delegation, cross-machine approval 409, and 2A async handback", async ({ page }) => {
  await withSavedPeerEnv(async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-multi-coord-b-"));
    const remoteAgentDir = join(root, "remote-agent");
    const remoteWsDir = join(root, "remote-ws");
    const remoteScratchDir = join(root, "remote-scratch");
    const localWsDir = join(root, "local-ws");
    const discoveryFile = join(root, "peer-adapter.json");
    await Promise.all([
      mkdir(remoteAgentDir, { recursive: true }),
      mkdir(remoteWsDir, { recursive: true }),
      mkdir(remoteScratchDir, { recursive: true }),
      mkdir(localWsDir, { recursive: true }),
    ]);
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    delete process.env.PI_PEER_ADAPTER_URL;
    delete process.env.PI_PEER_ADAPTER_TOKEN;

    const remoteRegistry = new WorkspaceRegistry(workspaceRegistryPath(remoteAgentDir));
    await remoteRegistry.load();
    const remoteWs = await remoteRegistry.add(remoteWsDir, false);
    const canonicalRemoteScratch = await realpath(remoteScratchDir);

    const remoteModified = new Date().toISOString();
    const remoteSessions = new Map<string, SessionView>([
      [
        REMOTE_SESSION_ALPHA,
        makeSession({
          id: REMOTE_SESSION_ALPHA,
          cwd: remoteWs.path,
          name: "Alpha session",
          text: "Alpha remote message",
        }),
      ],
      [
        REMOTE_SESSION_BETA,
        makeSession({
          id: REMOTE_SESSION_BETA,
          cwd: remoteWs.path,
          name: "Beta session",
          text: "Beta remote message",
        }),
      ],
    ]);

    interface DelegatedRuntimeRecord {
      sessionId: string;
      workspaceId: string;
      workspacePath: string;
      title: string;
      fromMachineName: string;
      parentSessionId?: string;
      state: PeerDelegatedSessionState;
      summary: string;
      lastAssistantText?: string;
      createdAt: string;
      updatedAt: string;
      pendingInteractions: Map<string, WebInteraction>;
      resolvedDecisions: Array<{ requestId: string; pluginId: string; value: unknown }>;
    }

    const delegatedRecords = new Map<string, DelegatedRuntimeRecord>();
    let activeRemoteSessionId = REMOTE_SESSION_ALPHA;
    let remoteSelectSessionCalls = 0;

    const remoteWorkspaceList = (): WorkspaceListView => ({
      items: remoteRegistry.list(),
      activeId: remoteWs.id,
      sessions: [
        { id: REMOTE_SESSION_ALPHA, workspaceId: remoteWs.id, path: null, name: "Alpha session", modified: remoteModified, idle: true },
        { id: REMOTE_SESSION_BETA, workspaceId: remoteWs.id, path: null, name: "Beta session", modified: remoteModified, idle: true },
        ...[...delegatedRecords.values()].map((record) => ({
          id: record.sessionId,
          workspaceId: record.workspaceId,
          path: null,
          name: record.title,
          modified: record.updatedAt,
          idle: record.state === "done" || record.state === "failed" || record.state === "aborted",
        })),
      ],
    });

    const listRemotePendingInteractions = (): WebInteraction[] =>
      [...delegatedRecords.values()].flatMap((record) => [...record.pendingInteractions.values()]);

    const remoteHostedApprovals = new ExecuteApprovals();
    const delegationService = new PeerHostDelegationService({
      workspaces: remoteRegistry,
      sessions: {
        async openDelegated(cwd, options) {
          const sessionId = `dsess-${delegatedRecords.size + 1}`;
          const createdAt = new Date().toISOString();
          const title = `[委派] ${options.title ?? "Task"}`;
          const record: DelegatedRuntimeRecord = {
            sessionId,
            workspaceId: options.workspaceId ?? remoteWs.id,
            workspacePath: cwd,
            title,
            fromMachineName: options.fromMachineName,
            ...(options.parentSessionId !== undefined ? { parentSessionId: options.parentSessionId } : {}),
            state: "running",
            summary: "",
            createdAt,
            updatedAt: createdAt,
            pendingInteractions: new Map(),
            resolvedDecisions: [],
          };
          delegatedRecords.set(sessionId, record);
          remoteSessions.set(sessionId, makeSession({
            id: sessionId,
            cwd,
            name: title,
            text: `Delegated task received from ${options.fromMachineName}`,
          }));
          return {
            sessionId,
            workspaceId: record.workspaceId,
            workspacePath: record.workspacePath,
            title,
            status: "running",
            createdAt,
          };
        },
        delegatedSessionStatus(sessionId): PeerDelegatedSessionStatusView | null {
          const record = delegatedRecords.get(sessionId);
          if (!record) return null;
          const pendingApprovals: PeerPendingApproval[] = [...record.pendingInteractions.values()].map(interactionToPeerApproval);
          return {
            sessionId: record.sessionId,
            workspaceId: record.workspaceId,
            workspacePath: record.workspacePath,
            title: record.title,
            state: record.state,
            summary: record.summary,
            ...(record.lastAssistantText !== undefined ? { lastAssistantText: record.lastAssistantText } : {}),
            pendingApprovals,
            updatedAt: record.updatedAt,
          };
        },
        async abortDelegated(sessionId) {
          const record = delegatedRecords.get(sessionId);
          if (!record) return null;
          record.state = "aborted";
          record.updatedAt = new Date().toISOString();
          record.pendingInteractions.clear();
          return { ok: true, state: "aborted" };
        },
        resolveInteraction(sessionId, pluginId, requestId, value) {
          const record = delegatedRecords.get(sessionId);
          const pending = record?.pendingInteractions.get(requestId);
          if (!record || !pending || pending.pluginId !== pluginId) {
            throw new InteractionAlreadyResolvedError("Interaction expired or session changed");
          }
          record.pendingInteractions.delete(requestId);
          record.resolvedDecisions.push({ requestId, pluginId, value });
          record.state = record.pendingInteractions.size > 0 ? "awaiting_approval" : "running";
          record.updatedAt = new Date().toISOString();
        },
        pendingInteractions: listRemotePendingInteractions,
      },
      hostedApprovals: remoteHostedApprovals,
      ensureScratchWorkspace: async () => canonicalRemoteScratch,
    });

    let remoteBridge: Bridge | undefined;
    const { host: remoteHost } = terminalHost(remoteWs.path);
    remoteHost.snapshot = () => remoteSessions.get(activeRemoteSessionId)!;
    remoteHost.workspaces = async () => remoteWorkspaceList();
    remoteHost.selectSession = async (_workspaceId, id) => {
      remoteSelectSessionCalls += 1;
      if (!remoteSessions.has(id)) throw new Error(`Unknown remote session: ${id}`);
      activeRemoteSessionId = id;
      remoteBridge?.publish({ type: "snapshot", session: remoteSessions.get(id)! });
    };
    remoteHost.peerFleet = async () => ({
      configured: false,
      localHostname: PEER_NAME,
      machines: [],
      pendingApprovals: [],
      jobs: [],
      syncedAt: null,
    });
    remoteHost.peerHostSnapshot = () => buildPeerHostSnapshot({
      piWebappVersion: "0.1.68",
      hostname: PEER_NAME,
      workspaces: async () => remoteWorkspaceList(),
      pendingApprovals: () => listRemotePendingInteractions().map(interactionToPeerApproval),
      workflowJobs: () => [],
      installedPlugins: () => [],
      delegatedSessions: () => {
        const map = new Map<string, { fromMachineName: string; parentSessionId?: string }>();
        for (const record of delegatedRecords.values()) {
          map.set(record.sessionId, {
            fromMachineName: record.fromMachineName,
            ...(record.parentSessionId !== undefined ? { parentSessionId: record.parentSessionId } : {}),
          });
        }
        return map;
      },
    });
    remoteHost.peerHostDelegateSession = (input) => delegationService.delegate(input);
    remoteHost.peerHostDelegatedSessionStatus = (sessionId) => delegationService.status(sessionId);
    remoteHost.peerHostAbortDelegatedSession = (sessionId) => delegationService.abort(sessionId);
    remoteHost.peerHostApproveDelegatedSession = (sessionId, input) => delegationService.approve(sessionId, input);
    remoteBridge = await startBridge(remoteHost, WEB_ROOT, quietTelemetry(), {
      pluginSettingsFile: join(root, "remote-plugins.json"),
    });

    const remoteUrl = new URL(remoteBridge.url);
    const remoteOrigin = remoteUrl.origin;
    const remoteToken = remoteUrl.hash.slice(1);
    const adapter = await startMockPeerAdapter({ remoteOrigin, remoteToken, discoveryFile });
    process.env.PI_PEER_ADAPTER_FILE = discoveryFile;

    let hostBridge: Bridge | undefined;
    let parentSendCount = 0;
    const localSession = makeSession({
      id: LOCAL_SESSION_ID,
      cwd: localWsDir,
      name: "Local chat",
      text: "Local host message",
    });
    localSession.interactions = [];

    const pendingAskWaiters = new Map<string, {
      sessionId: string;
      pluginId: string;
      resolve(value: unknown): void;
      reject(error: Error): void;
    }>();

    const { host } = terminalHost(localWsDir);
    host.snapshot = () => localSession;
    host.workspaces = async () => ({
      items: [{ id: LOCAL_WORKSPACE_ID, path: localWsDir, title: "Local workspace" }],
      activeId: LOCAL_WORKSPACE_ID,
      sessions: [{ id: LOCAL_SESSION_ID, workspaceId: LOCAL_WORKSPACE_ID, path: null, name: "Local chat", modified: remoteModified, idle: true }],
    });
    host.send = async () => {
      parentSendCount += 1;
    };
    host.resolvePluginInteraction = async (sessionId, pluginId, requestId, value) => {
      const waiter = pendingAskWaiters.get(requestId);
      if (!waiter || waiter.sessionId !== sessionId || waiter.pluginId !== pluginId) {
        throw new Error(`No pending interaction ${requestId}`);
      }
      pendingAskWaiters.delete(requestId);
      localSession.interactions = (localSession.interactions ?? []).filter((item) => item.requestId !== requestId);
      hostBridge?.publish({ type: "snapshot", session: { ...localSession, messages: [...localSession.messages], interactions: [...localSession.interactions] } });
      waiter.resolve(value);
    };

    const peerAdapter = new PeerAdapterClient();
    const fleetCoordinator = new FleetCoordinator({
      peerAdapter,
      localHostname: LOCAL_HOSTNAME,
      localJobs: () => [],
      publish: (event) => hostBridge?.publish(event),
      idlePollMs: 300,
      activePollMs: 300,
    });
    const trust = new PeerTrustStore();
    const tools = peerTools({
      ask: (request, signal) => new Promise<unknown>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        pendingAskWaiters.set(request.requestId, {
          sessionId: request.sessionId,
          pluginId: request.pluginId,
          resolve,
          reject,
        });
        localSession.interactions = [...(localSession.interactions ?? []), request];
        hostBridge?.publish({ type: "snapshot", session: { ...localSession, messages: [...localSession.messages], interactions: [...localSession.interactions] } });
      }),
      fetchFleet: (options) => peerAdapter.fetchFleet(options),
      delegateSession: (input) => peerAdapter.delegateSession(input),
      getDelegatedSessionStatus: (peerId, sessionId) => peerAdapter.getDelegatedSessionStatus(peerId, sessionId),
      abortDelegatedSession: (peerId, sessionId) => peerAdapter.abortDelegatedSession(peerId, sessionId),
      recordDelegation: (input) => fleetCoordinator.recordDelegation(input),
      refreshFleet: () => fleetCoordinator.refreshNow(),
      trust,
      localHostname: LOCAL_HOSTNAME,
    });
    const delegateTool = tools.find((tool) => tool.name === "peer_delegate")!;

    host.peerFleet = (options) => fleetCoordinator.getSnapshot(options);
    host.peerOpenStage = (input) => peerAdapter.openStage(input);
    host.peerDelegateSession = async (input) => {
      const result = await peerAdapter.delegateSession({
        ...input,
        fromMachineName: input.fromMachineName || LOCAL_HOSTNAME,
      });
      const peerName = fleetCoordinator.peekPeerName(input.peerId) ?? input.peerId;
      fleetCoordinator.recordDelegation({
        peerId: input.peerId,
        peerName,
        sessionId: result.sessionId,
        workspaceId: result.workspaceId,
        workspacePath: result.workspacePath,
        title: result.title ?? input.title ?? input.prompt.slice(0, 60),
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        createdAt: result.createdAt,
      });
      return result;
    };
    host.peerDelegatedSessionStatus = (peerId, sessionId) => peerAdapter.getDelegatedSessionStatus(peerId, sessionId);
    host.peerAbortDelegatedSession = async (peerId, sessionId) => {
      const result = await peerAdapter.abortDelegatedSession(peerId, sessionId);
      await fleetCoordinator.refreshNow().catch(() => {});
      return result;
    };
    host.peerApproveDelegatedSession = (input) => peerAdapter.approveDelegatedSession(input);
    host.peerMarkDelegationRead = (peerId, sessionId) => {
      fleetCoordinator.markDelegationRead(peerId, sessionId);
    };
    host.onSubscriberCountChange = (count) => fleetCoordinator.setActiveSubscribers(count);

    hostBridge = await startBridge(host, WEB_ROOT, quietTelemetry(), {
      pluginSettingsFile: join(root, "host-plugins.json"),
    });
    const hostUrl = new URL(hostBridge.url);
    const hostOrigin = hostUrl.origin;
    const hostToken = hostUrl.hash.slice(1);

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
      await page.goto(hostBridge.url);

      // Baseline compact machine scope switcher renders local view and discovers both machines.
      await expect(page.getByText("Local host message", { exact: true })).toBeVisible();
      const switcher = page.locator("[data-machine-switcher]");
      await expect(switcher).toBeVisible();
      await expect(switcher).toContainText("本机");
      await switcher.click();
      const switcherMenu = page.getByRole("menu", { name: "切换机器" });
      await expect(switcherMenu).toBeVisible();
      await expect(switcherMenu.getByRole("menuitemradio", { name: new RegExp(PEER_NAME) })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(switcherMenu).toHaveCount(0);

      // 2. @machine autocomplete: email addresses do NOT open menu; @mac opens and inserts `@mac-mini-test `.
      const composer = page.getByRole("textbox");
      await expect(composer).toBeEnabled();
      await composer.click();
      await page.keyboard.type("user@example.com");
      await expect(page.locator("[data-machine-mention-menu]")).toHaveCount(0);

      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Backspace");
      await expect(composer).toHaveText("");

      await page.keyboard.type("@mac");
      const mentionMenu = page.locator("[data-machine-mention-menu]");
      await expect(mentionMenu).toBeVisible();
      await expect(mentionMenu).toContainText(PEER_NAME);
      await expect(mentionMenu).toContainText("QA");

      await mentionMenu.getByRole("option", { name: new RegExp(PEER_NAME) }).dispatchEvent("mousedown");
      await expect(mentionMenu).toHaveCount(0);
      await expect.poll(async () => (await composer.textContent()) ?? "").toMatch(/^@mac-mini-test[\s\u00a0]$/);

      // Clear composer so Step 5 verifies clean structured handback text.
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Backspace");
      await expect(composer).toHaveText("");

      // 3. 1A inline approval + non-intrusive background delegation.
      const toolCallId = "tc-peer-delegate-1";
      const delegateArgs = {
        peerId: PEER_ID,
        workspaceId: remoteWs.id,
        title: "Run QA smoke suite",
        prompt: "Verify phase 2 build health and report summary.",
        waitSeconds: 0,
      };
      localSession.messages.push({
        id: "local-a-delegate",
        role: "assistant",
        timestamp: new Date().toISOString(),
        blocks: [{ kind: "toolCall", toolName: "peer_delegate", toolCallId, text: JSON.stringify(delegateArgs) }],
      });
      hostBridge.publish({ type: "snapshot", session: { ...localSession, messages: [...localSession.messages] } });

      const delegatePromise = delegateTool.execute(
        toolCallId,
        delegateArgs,
        undefined,
        undefined,
        { sessionManager: { getSessionId: () => LOCAL_SESSION_ID } } as never,
      );

      const approvalCard = page.locator(`[data-peer-delegate-approval="${PEER_ID}"]`);
      await expect(approvalCard).toBeVisible();
      await expect(approvalCard).toContainText(PEER_NAME);
      await expect(approvalCard).toContainText(delegateArgs.title);
      await expect(approvalCard).toContainText(delegateArgs.prompt);
      await expect(approvalCard.getByRole("button", { name: "批准执行", exact: true })).toBeVisible();
      await expect(approvalCard.getByRole("button", { name: "本次主会话信任此机器", exact: true })).toBeVisible();
      await expect(approvalCard.getByRole("button", { name: "拒绝", exact: true })).toBeVisible();

      await approvalCard.getByRole("button", { name: "批准执行", exact: true }).click();
      await expect(approvalCard).toHaveCount(0);

      const delegateResult = await delegatePromise;
      const delegatedDetails = delegateResult.details as { sessionId: string; status: string };
      const delegatedSessionId = delegatedDetails.sessionId;
      expect(delegatedSessionId).toBeTruthy();
      expect(delegatedDetails.status).toBe("running");
      expect(trust.isTrusted(LOCAL_SESSION_ID, PEER_ID)).toBe(false);

      // Remote foreground session must remain completely untouched.
      expect(activeRemoteSessionId).toBe(REMOTE_SESSION_ALPHA);
      expect(remoteSelectSessionCalls).toBe(0);
      expect(remoteHost.snapshot().sessionId).toBe(REMOTE_SESSION_ALPHA);
      expect(delegatedRecords.has(delegatedSessionId)).toBe(true);

      const delegateResultText = delegateResult.content
        .filter((item): item is { type: "text"; text: string } => item.type === "text")
        .map((item) => item.text)
        .join("\n");
      localSession.messages.push({
        id: "local-t-delegate",
        role: "tool",
        timestamp: new Date().toISOString(),
        toolCallId,
        toolName: "peer_delegate",
        blocks: [{ kind: "text", text: delegateResultText }],
      });
      hostBridge.publish({ type: "snapshot", session: { ...localSession, messages: [...localSession.messages] } });

      const toolCard = page.locator(`[data-peer-delegate-card="${delegatedSessionId}"]`);
      await expect(toolCard).toBeVisible();
      await expect(toolCard).toHaveAttribute("data-delegation-state", "running");

      // 4. Cross-machine approval in Coordination Panel + 409 already_resolved.
      const remoteRecord = delegatedRecords.get(delegatedSessionId)!;
      const remoteRequestId = "req-remote-qa-1";
      const remoteInteraction: WebInteraction = {
        requestId: remoteRequestId,
        sessionId: delegatedSessionId,
        pluginId: "builtin.terminal",
        kind: "terminal_send",
        data: { title: "Approve QA test command", summary: "npm run test:smoke" },
      };
      remoteRecord.pendingInteractions.set(remoteRequestId, remoteInteraction);
      remoteRecord.state = "awaiting_approval";
      remoteRecord.updatedAt = new Date().toISOString();

      const activityStrip = page.locator('button[class*="activityStrip"]').filter({ hasText: "1 待确认" });
      await expect(activityStrip).toBeVisible();
      await activityStrip.click();

      const coordinationPanel = page.locator("[data-coordination-panel]");
      await expect(coordinationPanel).toBeVisible();
      const remoteApprovalCard = coordinationPanel.locator(`[data-coordination-approval="${remoteRequestId}"]`);
      await expect(remoteApprovalCard).toBeVisible();
      await expect(remoteApprovalCard).toContainText("Approve QA test command");
      await expect(remoteApprovalCard).toContainText("npm run test:smoke");

      await remoteApprovalCard.getByRole("button", { name: "批准", exact: true }).click();
      await expect(remoteApprovalCard).toHaveCount(0);
      expect(remoteRecord.resolvedDecisions).toEqual([
        { requestId: remoteRequestId, pluginId: "builtin.terminal", value: { allow: true } },
      ]);
      expect(remoteRecord.pendingInteractions.size).toBe(0);

      // Repeating approval against the real bridge -> mock PeerAdapter -> real remoteBridge returns 409 already_resolved.
      const repeatRes = await fetch(`${hostOrigin}/api/peers/sessions/approve`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${hostToken}`,
          Origin: hostOrigin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          peerId: PEER_ID,
          sessionId: delegatedSessionId,
          approvalKind: "interaction",
          requestId: remoteRequestId,
          pluginId: "builtin.terminal",
          allow: true,
        }),
      });
      expect(repeatRes.status).toBe(409);
      const repeatBody = (await repeatRes.json()) as { errorCode?: string };
      expect(repeatBody.errorCode).toBe("already_resolved");

      // 5. 2A async completion handback: zero auto-send, unread badge, structured composer summary.
      const completionSummary = "All 42 QA checks passed";
      remoteRecord.state = "done";
      remoteRecord.summary = completionSummary;
      remoteRecord.lastAssistantText = "All 42 QA checks passed with zero regressions.";
      remoteRecord.updatedAt = new Date(Date.now() + 1000).toISOString();

      await expect(page.locator('button[class*="activityStrip"]').filter({ hasText: "1 条结果未读" })).toBeVisible();
      expect(parentSendCount).toBe(0);

      const panelDelegationCard = coordinationPanel.locator(`[data-coordination-delegation="${delegatedSessionId}"]`);
      await expect(panelDelegationCard).toBeVisible();
      await expect(panelDelegationCard).toContainText("未读");
      await expect(panelDelegationCard).toContainText(completionSummary);

      await expect(toolCard).toHaveAttribute("data-delegation-state", "done");
      await expect(toolCard).toContainText(completionSummary);
      await expect(toolCard.getByRole("button", { name: "把结果汇总到当前对话", exact: true })).toBeVisible();

      await panelDelegationCard.getByRole("button", { name: "把结果汇总到当前对话", exact: true }).click();
      await expect(coordinationPanel).toHaveCount(0);

      await expect.poll(async () => (await composer.textContent()) ?? "").toContain(completionSummary);
      const handbackDraft = (await composer.textContent()) ?? "";
      expect(handbackDraft).toContain(PEER_NAME);
      expect(handbackDraft).toContain("Run QA smoke suite");
      expect(handbackDraft).toContain(delegatedSessionId);
      expect(handbackDraft).toContain("已完成");
      expect(parentSendCount).toBe(0);

      await expect(page.locator('button[class*="activityStrip"]').filter({ hasText: "条结果未读" })).toHaveCount(0);
      await expect.poll(async () => {
        const res = await fetch(`${hostOrigin}/api/peers/fleet`, {
          headers: { Authorization: `Bearer ${hostToken}` },
        });
        const fleet = (await res.json()) as FleetSnapshotView;
        return fleet.delegations?.find((entry) => entry.sessionId === delegatedSessionId)?.unread;
      }).toBe(false);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      try {
        if (!page.isClosed()) await page.goto("about:blank");
      } finally {
        for (const waiter of pendingAskWaiters.values()) waiter.reject(new Error(`closed-${randomUUID()}`));
        pendingAskWaiters.clear();
        fleetCoordinator.close();
        await hostBridge.close();
        await adapter.close();
        await remoteBridge.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});
