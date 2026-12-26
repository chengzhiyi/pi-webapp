import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import { MAX_PEER_BLOB_BYTES } from "../../src/contracts/workspace-assets.ts";
import { PeerAdapterClient, PeerAdapterClientError } from "../../src/server/peers/peer-adapter-client.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";
import { WorkflowJobService } from "../../src/server/assets/workflow-job-service.ts";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

test("Review Focus #4: zero outbound network calls when PeerAdapterClient is unconfigured", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-zero-"));
  try {
    await mkdir(join(cwd, "assets"), { recursive: true });
    await writeFile(join(cwd, "assets/local.md"), "# Local only");

    let fetchCount = 0;
    const forbiddenFetch: typeof fetch = async () => {
      fetchCount += 1;
      throw new Error("Unexpected outbound network call in local-only mode!");
    };

    const adapter = new PeerAdapterClient({
      env: {},
      discoveryPath: join(cwd, "nonexistent-peer-adapter.json"),
      fetch: forbiddenFetch,
    });
    assert.equal(await adapter.isConfigured(), false);
    assert.deepEqual(await adapter.listPeers(), []);
    assert.deepEqual(await adapter.fetchFleet(), { machines: [], syncedAt: null });
    await assert.rejects(
      () => adapter.openStage({ peerId: "peer_mac_mini", parentOrigin: "http://127.0.0.1:4321" }),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "peer_unavailable",
    );

    const assets = new WorkspaceAssetService({ peerAdapter: adapter });
    const listed = await assets.list(cwd, "ws-local");
    assert.equal(listed.assets.length, 1);

    const wf = new WorkflowJobService({
      assets,
      peerAdapter: adapter,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({ ok: true }),
    });
    const peers = await wf.listPeers();
    assert.equal(peers.length, 1);
    assert.equal(peers[0]?.nodeId, "local");

    const localJob = await wf.dispatch({ cwd, workspaceId: "ws-local", sessionId: "s1" }, "@example/canvas", {
      pluginId: "@example/renderer",
      action: "run",
      inputs: [],
      targetNode: "local",
    });
    assert.ok(localJob.jobId.startsWith("wfjob_"));
    assert.equal(fetchCount, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PeerAdapterClient rejects non-loopback adapter URLs", async () => {
  const adapter = new PeerAdapterClient({
    env: { PI_PEER_ADAPTER_URL: "https://remote.example.com:47920" },
  });
  assert.equal(await adapter.isConfigured(), false);
});

test("PeerAdapterClient integrates with mock loopback adapter: peers, verified blob CAS fetch, Level-4 poster push, and remote-open", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-live-"));
  const blobPayload = Buffer.from("remote-rendered-video-payload-v1");
  const blobHash = sha256Hex(blobPayload);
  const badHash = "e".repeat(64);
  const posterB64 = Buffer.from("RIFFxxxxWEBPVP8 ").toString("base64");
  let blobFetchCalls = 0;

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== "Bearer local-ephemeral-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};

    if (req.method === "GET" && req.url === "/peer-adapter/peers") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        peers: [{ nodeId: "peer_mac_mini", name: "Mac mini", online: true, os: "macos", arch: "aarch64", tags: ["gpu"], linkType: "direct", rttMs: 4 }],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/blobs/fetch") {
      blobFetchCalls += 1;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(body.sha256 === badHash ? Buffer.from("tampered-bytes") : blobPayload);
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/jobs/dispatch") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jobId: "wfjob_remote_01",
        pluginId: body.pluginId,
        action: body.action,
        targetNode: body.peerId,
        state: "done",
        progress: "Done",
        startedAt: Date.now(),
        endedAt: Date.now(),
        outputAssets: [{ path: "renders/ep01/scene-main.mp4", sha256: blobHash, bytes: blobPayload.length }],
        posters: [{ path: "renders/ep01/scene-main.mp4", sha256: blobHash, mime: "image/webp", dataBase64: posterB64, width: 640, height: 360 }],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/remote-open") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        url: "http://127.0.0.1:59001/?openFile=episodes%2Fep01%2Fmain.pi3d#ephemeral",
        linkType: "direct",
        targetMachineName: "Mac mini",
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(cwd, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "local-ephemeral-secret" }));

    const adapter = new PeerAdapterClient({ env: {}, discoveryPath });
    assert.equal(await adapter.isConfigured(), true);

    const assets = new WorkspaceAssetService({ peerAdapter: adapter });
    const wf = new WorkflowJobService({
      assets,
      peerAdapter: adapter,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
    });

    // 1. Peer discovery includes local + Mac mini
    const peers = await wf.listPeers();
    assert.equal(peers.length, 2);
    assert.equal(peers[1]?.nodeId, "peer_mac_mini");

    // 2. Remote job dispatch + Level-4 eager poster warm-up
    const scope = { cwd, workspaceId: "ws-dual", sessionId: "s1" };
    const job = await wf.dispatch(scope, "@example/canvas", {
      pluginId: "@chengzhiyi/pi-video",
      action: "render_scene3d",
      params: { scenePath: "episodes/ep01/main.pi3d" },
      inputs: [],
      targetNode: "peer_mac_mini",
    });
    assert.equal(job.state, "done");

    // Poster was eagerly warmed into local CAS!
    const posterHandle = await assets.openPoster(cwd, blobHash, "webp");
    assert.ok(posterHandle);
    await posterHandle.handle.close();

    // 3. Level-2: First open fetches over P2P into local CAS; second open hits CAS with 0 fetches
    const stream1 = await assets.openRemoteAssetStream(cwd, "ws-dual", "renders/ep01/scene-main.mp4");
    assert.ok(stream1);
    assert.equal(stream1.size, blobPayload.length);
    await stream1.handle.close();
    assert.equal(blobFetchCalls, 1);

    const stream2 = await assets.openRemoteAssetStream(cwd, "ws-dual", "renders/ep01/scene-main.mp4");
    assert.ok(stream2);
    await stream2.handle.close();
    assert.equal(blobFetchCalls, 1);

    // 4. Integrity check rejects tampered blob bytes
    await assert.rejects(() => adapter.fetchBlob({ peerId: "peer_mac_mini", sha256: badHash }), /integrity|mismatch/i);

    // 5. Level-3: Remote-open resolves loopback proxy URL
    const opened = await adapter.resolveRemoteOpen({
      peerId: "peer_mac_mini",
      workspaceId: "ws-dual",
      path: "episodes/ep01/main.pi3d",
      pluginHint: "@chengzhiyi/pi-3d",
    });
    assert.match(opened.url, /^http:\/\/127\.0\.0\.1:59001\//);
  } finally {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PeerAdapterClient.fetchFleet and openStage communicate over loopback discovery and enforce loopback stage URLs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-fleet-"));
  const seenRequests: Array<{ method?: string; url?: string; auth?: string; body?: unknown }> = [];
  let stageResponseMode: "valid" | "bad-url" | "bad-origin" = "valid";

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== "Bearer fleet-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    seenRequests.push({ method: req.method, url: req.url, auth, body });

    if (req.method === "GET" && req.url === "/peer-adapter/fleet?includeOffline=true") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        syncedAt: "2026-12-25T01:00:00Z",
        machines: [
          {
            nodeId: "peer_mac_mini",
            machineId: "peer_mac_mini",
            name: "Mac mini",
            online: true,
            os: "macos",
            arch: "aarch64",
            tags: ["gpu"],
            linkType: "direct",
            rttMs: 4,
            webappState: "running",
            piWebappVersion: "0.1.68",
            embeddedSupported: true,
            snapshot: {
              protocolVersion: 1,
              piWebappVersion: "0.1.68",
              embeddedStageSupported: true,
              hostname: "mac-mini",
              workspaces: [{ id: "ws-1", path: "/Users/me/proj", title: "proj" }],
              sessions: [
                {
                  id: "s-1",
                  workspaceId: "ws-1",
                  path: "/Users/me/proj",
                  name: "Main",
                  modified: "2026-12-25T00:59:00Z",
                  idle: true,
                  pendingApprovalCount: 0,
                },
              ],
              pendingApprovals: [],
              workflowJobs: [],
              installedPlugins: [],
            },
          },
          {
            nodeId: "peer_offline",
            machineId: "peer_offline",
            name: "Studio",
            online: false,
            tags: [],
            webappState: "unreachable",
            embeddedSupported: false,
            // Rust omits snapshot when None; client must normalize to null.
          },
        ],
      }));
      return;
    }

    if (req.method === "POST" && req.url === "/peer-adapter/stage-open") {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (stageResponseMode === "bad-url") {
        res.end(JSON.stringify({
          url: "https://evil.example/?embedded=1",
          origin: "http://127.0.0.1:49001",
          linkType: "direct",
          rttMs: 4,
          targetMachineName: "Mac mini",
          embeddedSupported: true,
        }));
        return;
      }
      if (stageResponseMode === "bad-origin") {
        res.end(JSON.stringify({
          url: "http://127.0.0.1:49001/?embedded=1",
          origin: "https://evil.example",
          linkType: "direct",
          rttMs: 4,
          targetMachineName: "Mac mini",
          embeddedSupported: true,
        }));
        return;
      }
      res.end(JSON.stringify({
        url: "http://127.0.0.1:49001/?embedded=1&parentOrigin=http%3A%2F%2F127.0.0.1%3A4321&workspaceId=ws-1&sessionId=s-1#tok",
        origin: "http://127.0.0.1:49001",
        linkType: "direct",
        rttMs: 4,
        targetMachineName: "Mac mini",
        embeddedSupported: true,
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(cwd, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "fleet-secret" }));
    const adapter = new PeerAdapterClient({ env: {}, discoveryPath });

    const fleet = await adapter.fetchFleet({ includeOffline: true });
    assert.equal(fleet.syncedAt, "2026-12-25T01:00:00Z");
    assert.equal(fleet.machines.length, 2);
    assert.equal(fleet.machines[0]?.name, "Mac mini");
    assert.equal(fleet.machines[0]?.snapshot?.hostname, "mac-mini");
    assert.equal(fleet.machines[1]?.snapshot, null);

    const stage = await adapter.openStage({
      peerId: "peer_mac_mini",
      parentOrigin: "http://127.0.0.1:4321",
      workspaceId: "ws-1",
      sessionId: "s-1",
    });
    assert.equal(stage.origin, "http://127.0.0.1:49001");
    assert.equal(stage.targetMachineName, "Mac mini");
    assert.equal(stage.embeddedSupported, true);
    assert.deepEqual(seenRequests[0], {
      method: "GET",
      url: "/peer-adapter/fleet?includeOffline=true",
      auth: "Bearer fleet-secret",
      body: undefined,
    });
    assert.deepEqual(seenRequests[1], {
      method: "POST",
      url: "/peer-adapter/stage-open",
      auth: "Bearer fleet-secret",
      body: {
        peerId: "peer_mac_mini",
        parentOrigin: "http://127.0.0.1:4321",
        workspaceId: "ws-1",
        sessionId: "s-1",
      },
    });

    stageResponseMode = "bad-url";
    await assert.rejects(
      () => adapter.openStage({ peerId: "peer_mac_mini", parentOrigin: "http://127.0.0.1:4321" }),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "peer_request_failed",
    );

    stageResponseMode = "bad-origin";
    await assert.rejects(
      () => adapter.openStage({ peerId: "peer_mac_mini", parentOrigin: "http://127.0.0.1:4321" }),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "peer_request_failed",
    );
  } finally {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PeerAdapterClient.fetchFleet sanitizes null optional fields and isolates future/malformed snapshots", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-sanitize-"));
  const server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer sanitize-secret") {
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.method === "GET" && req.url === "/peer-adapter/fleet") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        syncedAt: "2026-12-25T02:00:00Z",
        machines: [
          {
            nodeId: "peer-healthy",
            machineId: null,
            name: "Healthy Mini",
            online: true,
            os: null,
            arch: "aarch64",
            tags: ["gpu", 42],
            linkType: null,
            rttMs: null,
            webappState: "running",
            piWebappVersion: null,
            embeddedSupported: true,
            error: null,
            snapshot: {
              protocolVersion: 1,
              piWebappVersion: "0.1.70",
              embeddedStageSupported: true,
              hostname: "healthy.local",
              workspaces: [{ id: "ws-1", path: "/work", title: "Work" }],
              sessions: [],
              pendingApprovals: [],
              workflowJobs: [],
              installedPlugins: [],
            },
          },
          {
            nodeId: "peer-future-v2",
            name: "Future Node",
            online: true,
            tags: [],
            webappState: "running",
            embeddedSupported: true,
            snapshot: {
              protocolVersion: 2,
              piWebappVersion: "2.0.0",
              embeddedStageSupported: true,
              hostname: "future.local",
              workspaces: [],
              sessions: [],
              pendingApprovals: [],
              workflowJobs: [],
              installedPlugins: [],
            },
          },
          {
            nodeId: "peer-malformed",
            name: "Malformed Node",
            online: true,
            tags: [],
            webappState: "running",
            embeddedSupported: true,
            rttMs: Number.POSITIVE_INFINITY,
            snapshot: {
              protocolVersion: 1,
              piWebappVersion: "0.1.70",
              embeddedStageSupported: true,
              hostname: "bad.local",
              workspaces: "not-an-array",
              sessions: [{ bad: true }],
              pendingApprovals: [{ approvalKind: "invalid" }],
              workflowJobs: [{ jobId: 123 }],
              installedPlugins: [{ id: "x" }],
            },
          },
          {
            nodeId: "peer-stopped-clamped",
            name: "Stopped Node",
            online: true,
            tags: [],
            webappState: "stopped",
            embeddedSupported: true,
            snapshot: {
              protocolVersion: 1,
              piWebappVersion: "0.1.70",
              embeddedStageSupported: true,
              hostname: "stopped.local",
              workspaces: [],
              sessions: [],
              pendingApprovals: [],
              workflowJobs: [],
              installedPlugins: [],
            },
          },
          {
            nodeId: "peer-unknown-state",
            name: "Unknown State",
            online: true,
            tags: [],
            webappState: "future_state",
            embeddedSupported: true,
            snapshot: { protocolVersion: 1 },
          },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(cwd, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "sanitize-secret" }));
    const adapter = new PeerAdapterClient({ env: {}, discoveryPath });
    const fleet = await adapter.fetchFleet();

    assert.equal(fleet.machines.length, 5);

    const healthy = fleet.machines[0]!;
    assert.equal(healthy.nodeId, "peer-healthy");
    assert.equal(healthy.webappState, "running");
    assert.equal(healthy.embeddedSupported, true);
    assert.equal(healthy.snapshot?.hostname, "healthy.local");
    assert.deepEqual(healthy.tags, ["gpu"]);
    assert.equal(healthy.machineId, undefined);
    assert.equal(healthy.os, undefined);
    assert.equal(healthy.linkType, undefined);
    assert.equal(healthy.rttMs, undefined);
    assert.equal(healthy.piWebappVersion, undefined);
    assert.equal(healthy.error, undefined);

    const future = fleet.machines[1]!;
    assert.equal(future.webappState, "legacy");
    assert.equal(future.embeddedSupported, false);
    assert.equal(future.snapshot, null);
    assert.equal(future.error, "Unsupported snapshot protocol version");

    const malformed = fleet.machines[2]!;
    assert.equal(malformed.webappState, "unreachable");
    assert.equal(malformed.embeddedSupported, false);
    assert.equal(malformed.snapshot, null);
    assert.equal(malformed.rttMs, undefined);
    assert.equal(malformed.error, "Invalid remote peer snapshot");

    const stopped = fleet.machines[3]!;
    assert.equal(stopped.webappState, "stopped");
    assert.equal(stopped.embeddedSupported, false);
    assert.equal(stopped.snapshot, null);

    const unknown = fleet.machines[4]!;
    assert.equal(unknown.webappState, "unreachable");
    assert.equal(unknown.embeddedSupported, false);
    assert.equal(unknown.snapshot, null);

    const parsed = parseBridgeEvent({
      type: "fleet",
      snapshot: {
        configured: true,
        localHostname: "local-mac",
        machines: fleet.machines,
        pendingApprovals: [],
        jobs: [],
        syncedAt: fleet.syncedAt,
      },
    });
    assert.equal(parsed.type, "fleet");
  } finally {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PeerAdapterClient session RPCs call /peer-adapter/sessions/* with Bearer auth and sanitize null optional fields", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-sessions-"));
  const seenRequests: Array<{ method?: string; url?: string; auth?: string; body?: unknown }> = [];

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== "Bearer sess-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    seenRequests.push({ method: req.method, url: req.url, auth, body });

    if (req.method === "POST" && req.url === "/peer-adapter/sessions/delegate") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        sessionId: "deleg-1",
        workspaceId: "ws-remote",
        workspacePath: "/work/repo",
        title: null,
        status: "running",
        createdAt: "2026-12-25T03:00:00Z",
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/peer-adapter/sessions/deleg%3A1?peerId=peer_mac_mini") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        sessionId: "deleg:1",
        workspaceId: null,
        workspacePath: "/work/repo",
        title: null,
        state: "awaiting_approval",
        summary: null,
        lastAssistantText: "Waiting for approval",
        pendingApprovals: [
          {
            approvalKind: "interaction",
            requestId: "req-1",
            sessionId: "deleg:1",
            pluginId: "@pi-webapp/terminal",
            title: "Run tests",
            summary: "npm test",
            createdAt: 1_700_000_000_000,
          },
          {
            approvalKind: "invalid_kind",
            requestId: "bad",
          },
        ],
        usage: null,
        updatedAt: "2026-12-25T03:01:00Z",
        error: null,
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/sessions/deleg-1/approve") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/sessions/deleg-1/abort") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, state: "aborted" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(cwd, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "sess-secret" }));
    const adapter = new PeerAdapterClient({ env: {}, discoveryPath });

    const created = await adapter.delegateSession({
      peerId: "peer_mac_mini",
      workspaceId: "ws-remote",
      prompt: "Run the build",
      title: "Build",
      fromMachineName: "MacBook Pro",
      parentSessionId: "parent-1",
    });
    assert.deepEqual(created, {
      sessionId: "deleg-1",
      workspaceId: "ws-remote",
      workspacePath: "/work/repo",
      status: "running",
      createdAt: "2026-12-25T03:00:00Z",
    });
    assert.equal("title" in created, false);

    const status = await adapter.getDelegatedSessionStatus("peer_mac_mini", "deleg:1");
    assert.deepEqual(status, {
      sessionId: "deleg:1",
      workspacePath: "/work/repo",
      state: "awaiting_approval",
      lastAssistantText: "Waiting for approval",
      pendingApprovals: [
        {
          approvalKind: "interaction",
          requestId: "req-1",
          sessionId: "deleg:1",
          pluginId: "@pi-webapp/terminal",
          title: "Run tests",
          summary: "npm test",
          createdAt: 1_700_000_000_000,
        },
      ],
      updatedAt: "2026-12-25T03:01:00Z",
    });
    assert.equal("workspaceId" in status, false);
    assert.equal("summary" in status, false);
    assert.equal("usage" in status, false);
    assert.equal("error" in status, false);

    const approved = await adapter.approveDelegatedSession({
      peerId: "peer_mac_mini",
      sessionId: "deleg-1",
      approvalKind: "interaction",
      requestId: "req-1",
      pluginId: "@pi-webapp/terminal",
      allow: true,
      value: { allow: true },
    });
    assert.deepEqual(approved, { ok: true });

    const aborted = await adapter.abortDelegatedSession("peer_mac_mini", "deleg-1");
    assert.deepEqual(aborted, { ok: true, state: "aborted" });

    assert.deepEqual(seenRequests, [
      {
        method: "POST",
        url: "/peer-adapter/sessions/delegate",
        auth: "Bearer sess-secret",
        body: {
          peerId: "peer_mac_mini",
          workspaceId: "ws-remote",
          prompt: "Run the build",
          title: "Build",
          fromMachineName: "MacBook Pro",
          parentSessionId: "parent-1",
        },
      },
      {
        method: "GET",
        url: "/peer-adapter/sessions/deleg%3A1?peerId=peer_mac_mini",
        auth: "Bearer sess-secret",
        body: undefined,
      },
      {
        method: "POST",
        url: "/peer-adapter/sessions/deleg-1/approve",
        auth: "Bearer sess-secret",
        body: {
          peerId: "peer_mac_mini",
          approvalKind: "interaction",
          requestId: "req-1",
          pluginId: "@pi-webapp/terminal",
          allow: true,
          value: { allow: true },
        },
      },
      {
        method: "POST",
        url: "/peer-adapter/sessions/deleg-1/abort",
        auth: "Bearer sess-secret",
        body: { peerId: "peer_mac_mini" },
      },
    ]);
  } finally {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PeerAdapterClient throws PeerAdapterClientError preserving HTTP status and remote errorCode", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-errors-"));
  const server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer err-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/sessions/delegate") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errorCode: "unregistered_workspace", error: "Workspace is not registered on peer" }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/sessions/deleg-1/approve") {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errorCode: "already_resolved", error: "Interaction already resolved" }));
      return;
    }
    if (req.method === "GET" && req.url === "/peer-adapter/sessions/deleg-bad?peerId=peer_mac_mini") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: "bogus_state", updatedAt: "2026-12-25T03:02:00Z" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(cwd, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "err-secret" }));
    const adapter = new PeerAdapterClient({ env: {}, discoveryPath });

    await assert.rejects(
      () => adapter.delegateSession({
        peerId: "peer_mac_mini",
        workspacePath: "/etc",
        prompt: "nope",
        fromMachineName: "MacBook Pro",
      }),
      (err: unknown) => {
        assert.ok(err instanceof PeerAdapterClientError);
        assert.equal(err.status, 403);
        assert.equal(err.errorCode, "unregistered_workspace");
        assert.match(err.message, /Workspace is not registered on peer/);
        return true;
      },
    );

    await assert.rejects(
      () => adapter.approveDelegatedSession({
        peerId: "peer_mac_mini",
        sessionId: "deleg-1",
        approvalKind: "hosted_execute",
        requestId: "req-dup",
        allow: true,
      }),
      (err: unknown) => {
        assert.ok(err instanceof PeerAdapterClientError);
        assert.equal(err.status, 409);
        assert.equal(err.errorCode, "already_resolved");
        assert.match(err.message, /Interaction already resolved/);
        return true;
      },
    );

    await assert.rejects(
      () => adapter.getDelegatedSessionStatus("peer_mac_mini", "deleg-bad"),
      (err: unknown) => {
        assert.ok(err instanceof PeerAdapterClientError);
        assert.equal(err.status, 502);
        return true;
      },
    );
  } finally {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PeerAdapterClient.checkBlobs, pushBlob, and dispatchJob remoteWorkspaceId enforce validation, headers, integrity, and size caps", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-blobs-"));
  const binaryPayload = Uint8Array.from([0x00, 0xff, 0x10, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const binaryHash = sha256Hex(Buffer.from(binaryPayload));
  const otherHash = "a".repeat(64);
  const seenRequests: Array<{
    method?: string;
    url?: string;
    contentType?: string;
    peerIdHeader?: string;
    sha256Header?: string;
    rawBody: Buffer;
  }> = [];

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer blob-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks);
    seenRequests.push({
      method: req.method,
      url: req.url,
      contentType: req.headers["content-type"],
      peerIdHeader: typeof req.headers["x-peer-id"] === "string" ? req.headers["x-peer-id"] : undefined,
      sha256Header: typeof req.headers["x-blob-sha256"] === "string" ? req.headers["x-blob-sha256"] : undefined,
      rawBody,
    });

    if (req.method === "POST" && req.url === "/peer-adapter/blobs/check") {
      const body = JSON.parse(rawBody.toString("utf8")) as { peerId: string; sha256s: string[] };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ missing: body.sha256s.filter(h => h === binaryHash) }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/blobs/push") {
      const sha = req.headers["x-blob-sha256"];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, sha256: sha, bytes: rawBody.length }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/jobs/dispatch") {
      const body = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jobId: "wfjob_remote_ws",
        pluginId: body.pluginId,
        action: body.action,
        targetNode: body.peerId,
        state: "queued",
        progress: null,
        startedAt: Date.now(),
        endedAt: null,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(cwd, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "blob-secret" }));
    const adapter = new PeerAdapterClient({ env: {}, discoveryPath });

    // 1. checkBlobs validates digest format & batch cap (1024) before making network calls
    await assert.rejects(
      () => adapter.checkBlobs("peer_gpu", ["invalid-digest"]),
      (err: unknown) => (err as { code?: string; status?: number }).status === 400,
    );
    await assert.rejects(
      () => adapter.checkBlobs("peer_gpu", Array.from({ length: 1025 }, () => otherHash)),
      (err: unknown) => (err as { code?: string; status?: number }).status === 400,
    );
    assert.equal(seenRequests.length, 0);

    const checkRes = await adapter.checkBlobs("peer_gpu", [otherHash, binaryHash]);
    assert.deepEqual(checkRes, { missing: [binaryHash] });
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0]?.method, "POST");
    assert.equal(seenRequests[0]?.url, "/peer-adapter/blobs/check");
    assert.equal(seenRequests[0]?.contentType, "application/json");
    assert.deepEqual(JSON.parse(seenRequests[0]!.rawBody.toString("utf8")), {
      peerId: "peer_gpu",
      sha256s: [otherHash, binaryHash],
    });

    // 2. pushBlob validates digest format (400), size cap (413), and local sha256 integrity (422) before network call
    await assert.rejects(
      () => adapter.pushBlob({ peerId: "peer_gpu", sha256: "bad", bytes: binaryPayload }),
      (err: unknown) => (err as { status?: number }).status === 400,
    );
    await assert.rejects(
      () => adapter.pushBlob({ peerId: "peer_gpu", sha256: otherHash, bytes: binaryPayload }),
      (err: unknown) => (err as { code?: string; status?: number }).code === "integrity_error" && (err as { status?: number }).status === 422,
    );
    const oversized = new Uint8Array(MAX_PEER_BLOB_BYTES + 1);
    await assert.rejects(
      () => adapter.pushBlob({ peerId: "peer_gpu", sha256: otherHash, bytes: oversized }),
      (err: unknown) => (err as { status?: number }).status === 413,
    );
    assert.equal(seenRequests.length, 1, "failed pushBlob preflight checks must not hit the network");

    const pushRes = await adapter.pushBlob({
      peerId: "peer_gpu",
      sha256: binaryHash,
      bytes: binaryPayload,
    });
    assert.deepEqual(pushRes, { ok: true, sha256: binaryHash, bytes: binaryPayload.byteLength });
    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[1]?.method, "POST");
    assert.equal(seenRequests[1]?.url, "/peer-adapter/blobs/push");
    assert.equal(seenRequests[1]?.contentType, "application/octet-stream");
    assert.equal(seenRequests[1]?.peerIdHeader, "peer_gpu");
    assert.equal(seenRequests[1]?.sha256Header, binaryHash);
    assert.deepEqual(seenRequests[1]?.rawBody, Buffer.from(binaryPayload));

    // 3. dispatchJob forwards optional remoteWorkspaceId when provided
    await adapter.dispatchJob({
      peerId: "peer_gpu",
      workspaceId: "ws-local",
      remoteWorkspaceId: "ws-remote-studio",
      pluginId: "@chengzhiyi/pi-video",
      action: "render",
      params: { fps: 30 },
      inputManifest: [{ path: "scene.pi3d", sha256: binaryHash }],
    });
    assert.equal(seenRequests.length, 3);
    assert.deepEqual(JSON.parse(seenRequests[2]!.rawBody.toString("utf8")), {
      peerId: "peer_gpu",
      workspaceId: "ws-local",
      remoteWorkspaceId: "ws-remote-studio",
      pluginId: "@chengzhiyi/pi-video",
      action: "render",
      params: { fps: 30 },
      inputManifest: [{ path: "scene.pi3d", sha256: binaryHash }],
    });
  } finally {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PeerAdapterClient rejects invalid workflowJob.state in fleet snapshots and uses blobTimeoutMs for blob transfers", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-state-timeout-"));
  const blobPayload = Uint8Array.from([1, 2, 3, 4, 5]);
  const blobHash = sha256Hex(Buffer.from(blobPayload));

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer st-secret") {
      res.writeHead(401);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks);

    if (req.method === "GET" && req.url === "/peer-adapter/fleet") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        syncedAt: "2026-12-25T04:00:00Z",
        machines: [{
          nodeId: "peer-bad-job-state",
          name: "Bad Job State",
          online: true,
          tags: [],
          webappState: "running",
          embeddedSupported: true,
          snapshot: {
            protocolVersion: 1,
            piWebappVersion: "0.1.70",
            embeddedStageSupported: true,
            hostname: "bad-state.local",
            workspaces: [],
            sessions: [],
            pendingApprovals: [],
            workflowJobs: [{
              jobId: "wfjob_bad",
              pluginId: "@chengzhiyi/pi-video",
              action: "render",
              targetNode: "local",
              state: "bogus_state",
              progress: null,
              startedAt: 1,
              endedAt: null,
            }],
            installedPlugins: [],
          },
        }],
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/peer-adapter/peers") {
      await new Promise(r => setTimeout(r, 90));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ peers: [] }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/blobs/fetch") {
      await new Promise(r => setTimeout(r, 90));
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from(blobPayload));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/blobs/push") {
      await new Promise(r => setTimeout(r, 90));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, sha256: req.headers["x-blob-sha256"], bytes: rawBody.length }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(cwd, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "st-secret" }));

    // 1. Invalid workflowJob.state isolates the malformed peer snapshot
    const adapter = new PeerAdapterClient({ env: {}, discoveryPath, timeoutMs: 40, blobTimeoutMs: 500 });
    const fleet = await adapter.fetchFleet();
    assert.equal(fleet.machines.length, 1);
    assert.equal(fleet.machines[0]?.webappState, "unreachable");
    assert.equal(fleet.machines[0]?.snapshot, null);
    assert.equal(fleet.machines[0]?.error, "Invalid remote peer snapshot");

    // 2. Normal RPC respects short timeoutMs (40ms < 90ms), while fetchBlob/pushBlob use blobTimeoutMs (500ms > 90ms)
    await assert.rejects(() => adapter.listPeers(), /abort/i);
    const fetched = await adapter.fetchBlob({ peerId: "peer-1", sha256: blobHash });
    assert.deepEqual(Buffer.from(fetched.bytes), Buffer.from(blobPayload));
    const pushed = await adapter.pushBlob({ peerId: "peer-1", sha256: blobHash, bytes: blobPayload });
    assert.deepEqual(pushed, { ok: true, sha256: blobHash, bytes: blobPayload.byteLength });
  } finally {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("PeerAdapterClient enforces accessPolicy for global remote switch and per-machine disablement", async () => {
  const { createHubPeerAccessPolicy, HubStateStore } = await import("../../src/plugins/builtin/hub/server/state-store.ts");
  const cwd = await mkdtemp(join(tmpdir(), "pi-peer-policy-"));
  const hubDir = join(cwd, "hub");
  const server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer pol-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/peer-adapter/fleet")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        syncedAt: "2026-12-26T08:00:00Z",
        machines: [
          { nodeId: "node-keep", machineId: "11111111-1111-4111-8111-111111111111", name: "keep-mini", online: true, tags: [], webappState: "running", embeddedSupported: true, snapshot: null },
          { nodeId: "node-drop", machineId: "22222222-2222-4222-8222-222222222222", name: "drop-mini", online: false, tags: [], webappState: "unreachable", embeddedSupported: false, snapshot: null },
        ],
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/peer-adapter/peers") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        peers: [
          { nodeId: "node-keep", name: "keep-mini", online: true },
          { nodeId: "node-drop", name: "drop-mini", online: false },
        ],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/peer-adapter/stage-open") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ origin: "http://127.0.0.1:50001", url: "http://127.0.0.1:50001/", linkType: "direct", targetMachineName: "keep-mini" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(cwd, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "pol-secret" }));

    const policy = createHubPeerAccessPolicy(hubDir);
    const adapter = new PeerAdapterClient({ env: {}, discoveryPath, accessPolicy: policy });

    // 1. No hub-state.json -> permissive (standalone CLI peer-adapter unaffected).
    assert.equal(await adapter.isConfigured(), true);
    assert.equal((await adapter.fetchFleet()).machines.length, 2);

    // 2. Per-machine disable hides only that machine and blocks RPCs targeting it.
    const store = new HubStateStore(hubDir);
    await store.writeHubState({
      hubUrl: "https://hub.pi.emath.top",
      configOwnership: "managed",
      user: null,
      capabilities: null,
      irohNodeId: null,
      autoStartRemoteLink: true,
      disabledMachineIds: ["22222222-2222-4222-8222-222222222222"],
      disabledPeerNodeIds: ["node-drop"],
      lastSyncedAt: null,
    });
    assert.equal(await adapter.isConfigured(), true);
    const filteredFleet = await adapter.fetchFleet();
    assert.deepEqual(filteredFleet.machines.map(m => m.nodeId), ["node-keep"]);
    const filteredPeers = await adapter.listPeers();
    assert.deepEqual(filteredPeers.map(p => p.nodeId), ["node-keep"]);

    await assert.rejects(
      () => adapter.openStage({ peerId: "node-drop", parentOrigin: "http://127.0.0.1:41790" }),
      (err: unknown) => err instanceof PeerAdapterClientError && err.code === "peer_disabled" && err.status === 403,
    );
    const allowedStage = await adapter.openStage({ peerId: "node-keep", parentOrigin: "http://127.0.0.1:41790" });
    assert.equal(allowedStage.targetMachineName, "keep-mini");

    // 3. Global Remote Link switch OFF disables adapter even though peer-adapter.json still exists.
    await store.writeHubState({
      hubUrl: "https://hub.pi.emath.top",
      configOwnership: "managed",
      user: null,
      capabilities: null,
      irohNodeId: null,
      autoStartRemoteLink: false,
      disabledMachineIds: [],
      disabledPeerNodeIds: [],
      lastSyncedAt: null,
    });
    assert.equal(await adapter.isConfigured(), false);
    assert.deepEqual((await adapter.fetchFleet()).machines, []);
    assert.deepEqual(await adapter.listPeers(), []);
    await assert.rejects(
      () => adapter.openStage({ peerId: "node-keep", parentOrigin: "http://127.0.0.1:41790" }),
      (err: unknown) => err instanceof PeerAdapterClientError && err.code === "peer_disabled" && err.status === 403,
    );
  } finally {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
