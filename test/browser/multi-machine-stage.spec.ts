import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionView, WorkspaceListView } from "../../src/contracts/bridge-contract.ts";
import type { PeerHostSnapshot } from "../../src/contracts/fleet.ts";
import type { HostedPluginCard, HostedViewInput } from "../../src/contracts/hosted-plugins.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { FleetCoordinator } from "../../src/server/peers/fleet-coordinator.ts";
import { PeerAdapterClient } from "../../src/server/peers/peer-adapter-client.ts";
import { buildPeerHostSnapshot } from "../../src/server/peers/peer-host-snapshot.ts";
import { HOSTED_FRAME_CSP } from "../../src/server/plugins/hosted/views/frame-csp.ts";
import { HostedViewCoordinator } from "../../src/server/plugins/hosted/views/views.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { emptyHosted } from "../helpers/empty-hosted.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const WEB_ROOT = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const MOCK_PLUGIN_ID = "mock-stage-plugin";
const MOCK_TOOL_NAME = "mock_stage_tool";
const PEER_ID = "peer-mac-mini";
const PEER_NAME = "mac-mini-test";
const REMOTE_WORKSPACE_ID = "rws-1";
const REMOTE_SESSION_ALPHA = "rsess-1";
const REMOTE_SESSION_BETA = "rsess-2";

/**
 * TypeScript mirror of `pi-link`'s `rewrite_csp_frame_ancestors` (`clients/pi-link/src/tunnel_client.rs`).
 * Maps `'none'` -> `{ancestor}` and `'self'` -> `'self' {ancestor}` idempotently.
 */
function rewriteCspFrameAncestors(csp: string, ancestor: string): string {
  const out: string[] = [];
  for (const rawDirective of csp.split(";")) {
    const directive = rawDirective.trim();
    if (!directive) continue;
    const parts = directive.split(/\s+/);
    const name = parts[0];
    if (!name) continue;
    if (name.toLowerCase() === "frame-ancestors") {
      const tokens = parts.slice(1).filter((token) => token.toLowerCase() !== "'none'");
      if (!tokens.includes(ancestor)) tokens.push(ancestor);
      out.push(`${name} ${tokens.join(" ")}`);
    } else {
      out.push(directive);
    }
  }
  return out.join("; ");
}

function isValidLoopbackOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:") return null;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
    if (parsed.username || parsed.password || !parsed.port) return null;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    if (parsed.origin !== raw) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

async function readRequestJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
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

function makeMockHostedAssets(): Map<string, { bytes: Buffer; mime: string; csp: string }> {
  const frameJs = Buffer.from(
    [
      "addEventListener('message', ({ data, ports }) => {",
      "  if (!data || data.type !== 'pi:hosted:connect' || !ports || !ports[0]) return;",
      "  const port = ports[0];",
      "  port.onmessage = (event) => {",
      "    const msg = event.data;",
      "    if (!msg || msg.type !== 'request') return;",
      "    if (msg.method === 'initialize') {",
      "      const el = document.getElementById('status');",
      "      if (el) el.textContent = 'Mock hosted frame ready';",
      "    }",
      "    port.postMessage({ type: 'response', id: msg.id, ok: true, value: null });",
      "  };",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  const indexHtml = Buffer.from(
    `<!doctype html><html><head><meta charset="utf-8"><title>Mock hosted tool</title></head><body><div id="status">Loading hosted frame...</div><script src="/hosted-plugins/${MOCK_PLUGIN_ID}/frame.js"></script></body></html>`,
    "utf8",
  );
  const controllerHtml = Buffer.from(
    `<!doctype html><html><head><meta charset="utf-8"><title>Mock hosted controller</title></head><body><script src="/hosted-plugins/${MOCK_PLUGIN_ID}/frame.js"></script></body></html>`,
    "utf8",
  );
  return new Map([
    [`/hosted-plugins/${MOCK_PLUGIN_ID}/index.html`, { bytes: indexHtml, mime: "text/html; charset=utf-8", csp: HOSTED_FRAME_CSP }],
    [`/hosted-plugins/${MOCK_PLUGIN_ID}/controller.html`, { bytes: controllerHtml, mime: "text/html; charset=utf-8", csp: HOSTED_FRAME_CSP }],
    [`/hosted-plugins/${MOCK_PLUGIN_ID}/frame.js`, { bytes: frameJs, mime: "application/javascript; charset=utf-8", csp: HOSTED_FRAME_CSP }],
  ]);
}

async function startCspRewritingProxy(options: {
  remoteOrigin: string;
  remoteToken: string;
  parentOrigin: string;
}): Promise<{ origin: string; token: string; close(): Promise<void> }> {
  const remoteUrl = new URL(options.remoteOrigin);
  const proxyToken = randomBytes(18).toString("base64url");
  const upstreamSockets = new Set<ReturnType<typeof httpRequest>>();
  let proxyOrigin = "";

  const server = createServer((req, res) => {
    const pathAndQuery = req.url ?? "/";
    if (pathAndQuery.startsWith("/api/")) {
      const originHeader = req.headers.origin;
      if (originHeader !== undefined && originHeader !== proxyOrigin && originHeader !== "null") {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("来源不匹配");
        return;
      }
      if (req.headers.authorization !== `Bearer ${proxyToken}`) {
        res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("未授权");
        return;
      }
    }

    const outgoingHeaders: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "authorization" || lower === "content-length") {
        continue;
      }
      if (lower === "origin") {
        outgoingHeaders.origin = value === "null" ? "null" : options.remoteOrigin;
        continue;
      }
      if (lower === "referer") {
        outgoingHeaders.referer = `${options.remoteOrigin}/`;
        continue;
      }
      outgoingHeaders[lower] = value;
    }
    if (!outgoingHeaders.via) outgoingHeaders.via = "1.1 pi-link";
    if (pathAndQuery.startsWith("/api/")) {
      outgoingHeaders.authorization = `Bearer ${options.remoteToken}`;
    }

    const upstream = httpRequest(
      {
        protocol: remoteUrl.protocol,
        hostname: remoteUrl.hostname,
        port: remoteUrl.port,
        method: req.method,
        path: pathAndQuery,
        headers: outgoingHeaders,
      },
      (upstreamRes) => {
        const resHeaders: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue;
          const lower = key.toLowerCase();
          if (lower === "transfer-encoding" || lower === "content-length" || lower === "connection") {
            continue;
          }
          if (lower === "content-security-policy" || lower === "location") {
            const values = Array.isArray(value) ? value : [value];
            const rewritten = values.map((entry) => {
              const replaced = entry.replaceAll(options.remoteOrigin, proxyOrigin);
              return lower === "content-security-policy"
                ? rewriteCspFrameAncestors(replaced, options.parentOrigin)
                : replaced;
            });
            resHeaders[lower] = rewritten.length === 1 ? rewritten[0]! : rewritten;
            continue;
          }
          resHeaders[lower] = value;
        }
        res.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
        upstreamRes.pipe(res);
      },
    );

    upstreamSockets.add(upstream);
    upstream.on("close", () => upstreamSockets.delete(upstream));
    upstream.on("error", (err) => {
      upstreamSockets.delete(upstream);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`proxy upstream error: ${err.message}`);
      } else {
        res.end();
      }
    });
    res.on("close", () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  });

  proxyOrigin = await listenLoopback(server);
  return {
    origin: proxyOrigin,
    token: proxyToken,
    async close() {
      for (const upstream of upstreamSockets) upstream.destroy();
      upstreamSockets.clear();
      await closeServer(server);
    },
  };
}

async function startMockPeerAdapter(options: {
  remoteOrigin: string;
  remoteToken: string;
  discoveryFile: string;
}): Promise<{
  url: string;
  token: string;
  getStageOpenCount(): number;
  getLastProxyOrigin(): string | null;
  close(): Promise<void>;
}> {
  const token = randomBytes(18).toString("base64url");
  const proxies = new Map<string, { origin: string; token: string; close(): Promise<void> }>();
  let stageOpenCount = 0;
  let lastProxyOrigin: string | null = null;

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
    if (req.method === "GET" && parsed.pathname === "/peer-adapter/fleet") {
      try {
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
              tags: ["test"],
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
      } catch (err) {
        sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    if (req.method === "POST" && parsed.pathname === "/peer-adapter/stage-open") {
      const body = await readRequestJson(req);
      const peerId = typeof body.peerId === "string" ? body.peerId : "";
      const rawParentOrigin = typeof body.parentOrigin === "string" ? body.parentOrigin : "";
      const parentOrigin = isValidLoopbackOrigin(rawParentOrigin);
      if (peerId !== PEER_ID) {
        sendJson(res, 404, { error: `unknown peer: ${peerId}` });
        return;
      }
      if (!parentOrigin) {
        sendJson(res, 400, { error: "invalid loopback parentOrigin" });
        return;
      }
      stageOpenCount += 1;
      const cacheKey = `${peerId}::${parentOrigin}`;
      let proxy = proxies.get(cacheKey);
      if (!proxy) {
        proxy = await startCspRewritingProxy({
          remoteOrigin: options.remoteOrigin,
          remoteToken: options.remoteToken,
          parentOrigin,
        });
        proxies.set(cacheKey, proxy);
      }
      lastProxyOrigin = proxy.origin;
      const targetUrl = new URL(proxy.origin);
      targetUrl.searchParams.set("embedded", "1");
      targetUrl.searchParams.set("parentOrigin", parentOrigin);
      if (typeof body.workspaceId === "string" && body.workspaceId) {
        targetUrl.searchParams.set("workspaceId", body.workspaceId);
      }
      if (typeof body.sessionId === "string" && body.sessionId) {
        targetUrl.searchParams.set("sessionId", body.sessionId);
      }
      targetUrl.hash = proxy.token;
      sendJson(res, 200, {
        url: targetUrl.toString(),
        origin: proxy.origin,
        linkType: "direct",
        rttMs: 12,
        targetMachineName: PEER_NAME,
        embeddedSupported: true,
      });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });

  const url = await listenLoopback(server);
  await writeFile(options.discoveryFile, JSON.stringify({ url, token, pid: process.pid }), "utf8");
  return {
    url,
    token,
    getStageOpenCount: () => stageOpenCount,
    getLastProxyOrigin: () => lastProxyOrigin,
    async close() {
      for (const proxy of proxies.values()) await proxy.close();
      proxies.clear();
      await closeServer(server);
    },
  };
}

function makeSession(options: {
  id: string;
  cwd: string;
  name: string;
  text: string;
  withMockTool?: boolean;
}): SessionView {
  const now = new Date().toISOString();
  const messages: SessionView["messages"] = [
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
      blocks: [
        ...(options.withMockTool
          ? [{ kind: "toolCall" as const, text: "{}", toolName: MOCK_TOOL_NAME, toolCallId: `${options.id}-tc1` }]
          : []),
        { kind: "text", text: options.text },
      ],
    },
    ...(options.withMockTool
      ? [{
          id: `${options.id}-t1`,
          role: "tool" as const,
          timestamp: now,
          toolCallId: `${options.id}-tc1`,
          toolName: MOCK_TOOL_NAME,
          blocks: [{ kind: "text" as const, text: "ok" }],
        }]
      : []),
  ];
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
    messages,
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

test("single-machine control renders zero multi-machine sidebar headers without PI_PEER_ADAPTER_FILE", async ({ page }) => {
  await withSavedPeerEnv(async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-single-machine-"));
    delete process.env.PI_PEER_ADAPTER_FILE;
    delete process.env.PI_PEER_ADAPTER_URL;
    delete process.env.PI_PEER_ADAPTER_TOKEN;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");

    const { host } = terminalHost(root);
    const localSession = makeSession({ id: "local-1", cwd: root, name: "Local chat", text: "Local host message" });
    host.snapshot = () => localSession;
    host.workspaces = async () => ({
      items: [{ id: "lws-1", path: root, title: "Local workspace" }],
      activeId: "lws-1",
      sessions: [{ id: "local-1", workspaceId: "lws-1", path: null, name: "Local chat", modified: new Date().toISOString(), idle: true }],
    });

    let bridge: Bridge | undefined;
    const peerAdapter = new PeerAdapterClient();
    const fleetCoordinator = new FleetCoordinator({
      peerAdapter,
      localHostname: "macbook-local",
      localJobs: () => [],
      publish: (event) => bridge?.publish(event),
    });
    host.peerFleet = () => fleetCoordinator.getSnapshot();
    host.peerOpenStage = (input) => peerAdapter.openStage(input);
    host.onSubscriberCountChange = (count) => fleetCoordinator.setActiveSubscribers(count);

    bridge = await startBridge(host, WEB_ROOT, quietTelemetry(), { pluginSettingsFile: join(root, "plugins.json") });
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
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
      await expect(page.locator('section[aria-label^="Local ·"]')).toHaveCount(0);
      await expect(page.locator('nav[aria-label="机器切换"]')).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      fleetCoordinator.close();
      await bridge.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("dual-instance E2E embeds remote stage with CSP rewrite, nested hosted frame, and zero-reload switching", async ({ page }) => {
  await withSavedPeerEnv(async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-multi-machine-"));
    const discoveryFile = join(root, "peer-adapter.json");
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    delete process.env.PI_PEER_ADAPTER_URL;
    delete process.env.PI_PEER_ADAPTER_TOKEN;

    const remoteSessions = new Map<string, SessionView>([
      [
        REMOTE_SESSION_ALPHA,
        makeSession({
          id: REMOTE_SESSION_ALPHA,
          cwd: join(root, "remote-ws"),
          name: "Alpha session",
          text: "Alpha remote message",
          withMockTool: true,
        }),
      ],
      [
        REMOTE_SESSION_BETA,
        makeSession({
          id: REMOTE_SESSION_BETA,
          cwd: join(root, "remote-ws"),
          name: "Beta session",
          text: "Beta remote message",
          withMockTool: false,
        }),
      ],
    ]);
    let activeRemoteSessionId = REMOTE_SESSION_ALPHA;
    const remoteModified = new Date().toISOString();
    const remoteWorkspaceList = (): WorkspaceListView => ({
      items: [{ id: REMOTE_WORKSPACE_ID, path: join(root, "remote-ws"), title: "Remote workspace" }],
      activeId: REMOTE_WORKSPACE_ID,
      sessions: [
        { id: REMOTE_SESSION_ALPHA, workspaceId: REMOTE_WORKSPACE_ID, path: null, name: "Alpha session", modified: remoteModified, idle: true },
        { id: REMOTE_SESSION_BETA, workspaceId: REMOTE_WORKSPACE_ID, path: null, name: "Beta session", modified: remoteModified, idle: true },
      ],
    });

    const hostedAssets = makeMockHostedAssets();
    const hostedCard: HostedPluginCard = {
      pluginId: MOCK_PLUGIN_ID,
      name: "Mock Stage",
      official: false,
      installed: true,
      enabled: true,
      generation: 1,
      phase: "active",
      documentUrl: `/hosted-plugins/${MOCK_PLUGIN_ID}/index.html`,
      controllerUrl: `/hosted-plugins/${MOCK_PLUGIN_ID}/controller.html`,
      contribution: {
        entry: {
          label: "Mock Stage",
          kind: "workspace",
          description: { zh: "测试嵌入框架", en: "Mock hosted frame" },
        },
        panels: ["workspace"],
        artifactTools: [],
        toolViews: [MOCK_TOOL_NAME],
        panelAlias: { prefix: `${MOCK_PLUGIN_ID}:`, kind: "workspace", title: "Mock Stage" },
      },
    };
    const hostedCoordinator = new HostedViewCoordinator(MOCK_PLUGIN_ID, 1);

    let remoteBridge: Bridge | undefined;
    const { host: remoteHost } = terminalHost(join(root, "remote-ws"));
    remoteHost.snapshot = () => remoteSessions.get(activeRemoteSessionId)!;
    remoteHost.workspaces = async () => remoteWorkspaceList();
    remoteHost.selectSession = async (_workspaceId, id) => {
      if (!remoteSessions.has(id)) throw new Error(`Unknown remote session: ${id}`);
      activeRemoteSessionId = id;
      remoteBridge?.publish({ type: "snapshot", session: remoteSessions.get(id)! });
    };
    remoteHost.hosted = {
      ...emptyHosted,
      inventory: async () => ({ plugins: [hostedCard] }),
      asset: async (path) => hostedAssets.get(path) ?? null,
      views: async (body) => {
        const input = body as unknown as HostedViewInput;
        const requestedSessionId = typeof input.sessionId === "string" && remoteSessions.has(input.sessionId)
          ? input.sessionId
          : activeRemoteSessionId;
        return hostedCoordinator.handle(input, {
          ownerId: "remote-owner",
          workspaceId: REMOTE_WORKSPACE_ID,
          sessionId: requestedSessionId,
        });
      },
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
      pendingApprovals: () => [],
      workflowJobs: () => [],
      installedPlugins: () => [{ id: MOCK_PLUGIN_ID, name: "Mock Stage", workflowActions: [] }],
    });
    remoteBridge = await startBridge(remoteHost, WEB_ROOT, quietTelemetry(), {
      pluginSettingsFile: join(root, "remote-plugins.json"),
    });
    const remoteUrl = new URL(remoteBridge.url);
    const remoteOrigin = remoteUrl.origin;
    const remoteToken = remoteUrl.hash.slice(1);

    const adapter = await startMockPeerAdapter({ remoteOrigin, remoteToken, discoveryFile });
    process.env.PI_PEER_ADAPTER_FILE = discoveryFile;

    let hostBridge: Bridge | undefined;
    const { host } = terminalHost(join(root, "local-ws"));
    const localSession = makeSession({
      id: "local-1",
      cwd: join(root, "local-ws"),
      name: "Local chat",
      text: "Local host message",
    });
    host.snapshot = () => localSession;
    host.workspaces = async () => ({
      items: [{ id: "lws-1", path: join(root, "local-ws"), title: "Local workspace" }],
      activeId: "lws-1",
      sessions: [{ id: "local-1", workspaceId: "lws-1", path: null, name: "Local chat", modified: remoteModified, idle: true }],
    });
    const peerAdapter = new PeerAdapterClient();
    const fleetCoordinator = new FleetCoordinator({
      peerAdapter,
      localHostname: "macbook-local",
      localJobs: () => [],
      publish: (event) => hostBridge?.publish(event),
      idlePollMs: 1_000,
      activePollMs: 1_000,
    });
    host.peerFleet = () => fleetCoordinator.getSnapshot();
    host.peerOpenStage = (input) => peerAdapter.openStage(input);
    host.onSubscriberCountChange = (count) => fleetCoordinator.setActiveSubscribers(count);
    hostBridge = await startBridge(host, WEB_ROOT, quietTelemetry(), {
      pluginSettingsFile: join(root, "host-plugins.json"),
    });
    const hostOrigin = new URL(hostBridge.url).origin;

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const cspViolations: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
      if (/content security policy|csp|frame-ancestors/i.test(msg.text())) {
        cspViolations.push(`${msg.type()}: ${msg.text()}`);
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      await page.addInitScript(() => {
        localStorage.setItem("pi-web-locale", "zh");
        localStorage.setItem("pi-web-theme", "light");
        (window as unknown as { __remoteStageLoads: number }).__remoteStageLoads = 0;
        (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
        document.addEventListener("load", (event) => {
          const target = event.target;
          if (target instanceof HTMLIFrameElement && target.dataset.peerId === "peer-mac-mini") {
            (window as unknown as { __remoteStageLoads: number }).__remoteStageLoads += 1;
          }
        }, true);
        window.addEventListener("securitypolicyviolation", (event) => {
          (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
            `${event.violatedDirective}: ${event.blockedURI}`,
          );
        });
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(hostBridge.url);

      // Scope-switcher sidebar starts on local view with zero nested machine chrome.
      await expect(page.getByText("Local host message", { exact: true })).toBeVisible();
      const switcher = page.locator("[data-machine-switcher]");
      await expect(switcher).toBeVisible();
      await expect(switcher).toContainText("本机");
      await expect(page.getByText("机器与工作区", { exact: true })).toHaveCount(0);

      // Open machine switcher dropdown -> switch to remote machine.
      await switcher.click();
      const switcherMenu = page.getByRole("menu", { name: "切换机器" });
      await expect(switcherMenu).toBeVisible();
      await expect(switcherMenu.getByRole("menuitemradio", { name: /本机/ })).toHaveAttribute("aria-checked", "true");
      await expect(switcherMenu.getByRole("button", { name: `在系统浏览器中打开 ${PEER_NAME}` })).toBeVisible();
      await switcherMenu.getByRole("menuitemradio", { name: new RegExp(PEER_NAME) }).click();

      // Sidebar switches to flat 2-level remote workspaces & sessions; right stage renders with NO top safety banner.
      await expect(switcher).toContainText(PEER_NAME);
      const remoteBrowser = page.locator('section[aria-label="工作区"]');
      await expect(remoteBrowser).toBeVisible();
      await expect(remoteBrowser.getByText("Remote workspace", { exact: true })).toBeVisible();
      await expect(remoteBrowser.getByRole("button", { name: "Alpha session" })).toBeVisible();
      await expect(remoteBrowser.getByRole("button", { name: "Beta session" })).toBeVisible();

      const stageSection = page.locator(`section[data-remote-stage="${PEER_ID}"]`);
      await expect(stageSection).toBeVisible();
      await expect(page.getByText("文件与终端执行于远端磁盘")).toHaveCount(0);
      await expect(page.getByText("远端机器 pi-webapp 版本较旧")).toHaveCount(0);

      const remoteIframe = page.locator(`iframe[data-peer-id="${PEER_ID}"]`);
      await expect(remoteIframe).toBeVisible();
      const remoteFrame = page.frameLocator(`iframe[data-peer-id="${PEER_ID}"]`);
      await expect(remoteFrame.getByText("Alpha remote message", { exact: true })).toBeVisible();

      // Nested /hosted-plugins/* iframe loads cleanly under rewritten HOSTED_FRAME_CSP (frame-ancestors 'self' <parentOrigin>).
      const hostedToolFrame = remoteFrame.locator(`[data-tool-view="${MOCK_TOOL_NAME}"] iframe`);
      await expect(hostedToolFrame).toBeVisible();
      const nestedFrame = remoteFrame.frameLocator(`[data-tool-view="${MOCK_TOOL_NAME}"] iframe`);
      await expect(nestedFrame.getByText("Mock hosted frame ready", { exact: true })).toBeVisible();

      // Verify the proxy actually rewrote both top-level ('none' -> parentOrigin) and hosted ('self' -> 'self' parentOrigin) CSP.
      const proxyOrigin = adapter.getLastProxyOrigin();
      expect(proxyOrigin).not.toBeNull();
      const topCsp = (await fetch(`${proxyOrigin}/`)).headers.get("content-security-policy") ?? "";
      const hostedCsp = (await fetch(`${proxyOrigin}/hosted-plugins/${MOCK_PLUGIN_ID}/index.html`)).headers.get("content-security-policy") ?? "";
      expect(topCsp).toContain(`frame-ancestors ${hostOrigin}`);
      expect(topCsp).not.toContain("frame-ancestors 'none'");
      expect(hostedCsp).toContain(`frame-ancestors 'self' ${hostOrigin}`);

      await expect.poll(() => page.evaluate(() => (window as unknown as { __remoteStageLoads: number }).__remoteStageLoads)).toBe(1);
      expect(adapter.getStageOpenCount()).toBe(1);

      // Click second remote session -> switches via postMessage with zero iframe reload.
      await remoteBrowser.getByRole("button", { name: "Beta session" }).click();
      await expect(remoteFrame.getByText("Beta remote message", { exact: true })).toBeVisible();
      await expect(remoteFrame.getByText("Alpha remote message", { exact: true })).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { __remoteStageLoads: number }).__remoteStageLoads)).toBe(1);
      expect(adapter.getStageOpenCount()).toBe(1);

      // Switch back to local via compact machine switcher -> immediately returns to local conversation canvas.
      await switcher.click();
      await page.getByRole("menu", { name: "切换机器" }).getByRole("menuitemradio", { name: /本机/ }).click();
      await expect(page.getByText("Local host message", { exact: true })).toBeVisible();
      await expect(switcher).toContainText("本机");
      await expect(stageSection).toBeHidden();
      expect(await page.evaluate(() => (window as unknown as { __remoteStageLoads: number }).__remoteStageLoads)).toBe(1);

      // Switch back into mac-mini-test -> reuses warm iframe with zero reload and preserves Beta session.
      await switcher.click();
      await page.getByRole("menu", { name: "切换机器" }).getByRole("menuitemradio", { name: new RegExp(PEER_NAME) }).click();
      await expect(stageSection).toBeVisible();
      await expect(remoteFrame.getByText("Beta remote message", { exact: true })).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as { __remoteStageLoads: number }).__remoteStageLoads)).toBe(1);
      expect(adapter.getStageOpenCount()).toBe(1);

      for (const frame of page.frames()) {
        const frameCsp = await frame.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []).catch(() => []);
        cspViolations.push(...frameCsp);
      }
      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      try {
        if (!page.isClosed()) await page.goto("about:blank");
      } finally {
        fleetCoordinator.close();
        hostedCoordinator.dispose();
        await hostBridge.close();
        await adapter.close();
        await remoteBridge.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});
