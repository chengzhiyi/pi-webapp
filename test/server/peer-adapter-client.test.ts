import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PeerAdapterClient } from "../../src/server/peers/peer-adapter-client.ts";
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
