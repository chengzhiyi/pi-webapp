import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_HEAVY_REMOTE_ASSET_BYTES } from "../../src/contracts/workspace-assets.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";
import { WorkflowJobService } from "../../src/server/assets/workflow-job-service.ts";
import { PeerAdapterClient } from "../../src/server/peers/peer-adapter-client.ts";
import { parseByteRange } from "../../src/server/plugins/hosted/views/workspace-asset.ts";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

test("Dual-host E2E verifies all 4 performance levels (Level 1 posters, Level 2 CAS+Range, Level 3 remote-proxy, Level 4 eager poster push)", async () => {
  const laptopCwd = await mkdtemp(join(tmpdir(), "pi-e2e-laptop-"));
  const macMiniCwd = await mkdtemp(join(tmpdir(), "pi-e2e-macmini-"));
  const agentDir = await mkdtemp(join(tmpdir(), "pi-e2e-agent-"));

  const macMiniAssets = new WorkspaceAssetService();
  const macMiniJobs = new WorkflowJobService({
    assets: macMiniAssets,
    isAllowedAction: (pluginId, action) => pluginId === "@example/renderer" && action === "render_scene",
    invokePluginAction: async (_pluginId, scope, _action, params) => {
      const outPath = typeof params.outputPath === "string" ? params.outputPath : "renders/ep01/final.mp4";
      await mkdir(join(scope.cwd, "renders/ep01"), { recursive: true });
      const mp4Bytes = Buffer.from(`rendered-mp4-on-macmini-${Date.now()}-${"X".repeat(4096)}`);
      await writeFile(join(scope.cwd, outPath), mp4Bytes);
      const outSha = sha256Hex(mp4Bytes);
      const posterBytes = Buffer.from(`RIFF\x24\x00\x00\x00WEBPVP8 ${outSha.slice(0, 16)}`);
      return {
        outputPaths: [outPath],
        posters: [
          {
            path: outPath,
            sha256: outSha,
            mime: "image/webp",
            dataBase64: posterBytes.toString("base64"),
            width: 640,
            height: 360,
          },
        ],
      };
    },
  });

  let blobFetchCalls = 0;
  let remoteOpenCalls = 0;
  let dispatchCalls = 0;
  const macScope = { cwd: macMiniCwd, workspaceId: "ws-shared", sessionId: "s-mac" };

  // Loopback Peer Adapter server simulating pi-link connecting Laptop <-> Mac mini over E2EE P2P
  const adapterToken = "e2e-loopback-adapter-secret";
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${adapterToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks);
    const isBinaryPush = req.method === "POST" && req.url === "/peer-adapter/blobs/push";
    const bodyText = isBinaryPush ? "" : rawBody.toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};

    if (req.method === "GET" && req.url === "/peer-adapter/peers") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        peers: [
          {
            nodeId: "peer_mac_mini",
            machineId: "peer_mac_mini",
            name: "Mac mini M4",
            online: true,
            os: "macos",
            arch: "aarch64",
            tags: ["gpu", "render"],
            linkType: "direct",
            rttMs: 2,
          },
        ],
      }));
      return;
    }

    if (req.method === "POST" && req.url === "/peer-adapter/blobs/check") {
      const checked = await macMiniAssets.checkBlobs(macMiniCwd, body.sha256s ?? []);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(checked));
      return;
    }

    if (req.method === "POST" && req.url === "/peer-adapter/blobs/push") {
      const sha256 = String(req.headers["x-blob-sha256"] ?? "");
      await macMiniAssets.putCasBlob(macMiniCwd, sha256, rawBody);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, sha256, bytes: rawBody.length }));
      return;
    }

    if (req.method === "POST" && req.url === "/peer-adapter/blobs/fetch") {
      blobFetchCalls += 1;
      const opened = await macMiniAssets.openCasBlob(macMiniCwd, body.sha256);
      if (!opened) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "blob not found on peer" }));
        return;
      }
      const data = await opened.readFile();
      await opened.close();
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(data);
      return;
    }

    if (req.method === "POST" && req.url === "/peer-adapter/jobs/dispatch") {
      dispatchCalls += 1;
      const started = await macMiniJobs.dispatch(macScope, "@example/canvas", {
        pluginId: body.pluginId,
        action: body.action,
        params: body.params ?? {},
        inputs: body.inputManifest ?? [],
        targetNode: "local",
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(started));
      return;
    }

    const statusMatch = /^\/peer-adapter\/jobs\/([^/?]+)\?peerId=/.exec(req.url ?? "");
    if (req.method === "GET" && statusMatch) {
      const view = await macMiniJobs.status(macScope, decodeURIComponent(statusMatch[1]!));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(view));
      return;
    }

    if (req.method === "POST" && req.url === "/peer-adapter/remote-open") {
      remoteOpenCalls += 1;
      const qs = new URLSearchParams({ openFile: body.path });
      if (body.pluginHint) qs.set("pluginHint", body.pluginHint);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        url: `http://127.0.0.1:59123/?${qs.toString()}#remote-ephemeral-token`,
        linkType: "direct",
        targetMachineName: "Mac mini M4",
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const discoveryPath = join(agentDir, "peer-adapter.json");
    await writeFile(discoveryPath, JSON.stringify({ url: `http://127.0.0.1:${port}`, token: adapterToken }));

    const laptopAdapter = new PeerAdapterClient({ env: {}, discoveryPath });
    const laptopAssets = new WorkspaceAssetService({ peerAdapter: laptopAdapter });
    const laptopJobs = new WorkflowJobService({
      assets: laptopAssets,
      peerAdapter: laptopAdapter,
      heavyAssetThresholdBytes: 1024,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
    });
    const laptopScope = { cwd: laptopCwd, workspaceId: "ws-shared", sessionId: "s-laptop" };

    // -----------------------------------------------------------------------
    // Level 1: 30-node canvas open transfers ONLY manifest + lightweight WebP posters (0 full blob fetches)
    // -----------------------------------------------------------------------
    await mkdir(join(macMiniCwd, "renders/shots"), { recursive: true });
    let shot01Sha = "";
    let shot01Bytes = Buffer.alloc(0);

    for (let i = 1; i <= 30; i++) {
      const relPath = `renders/shots/shot-${String(i).padStart(2, "0")}.mp4`;
      const payload = Buffer.from(`shot-${i}-media-payload-${"A".repeat(2048)}`);
      await writeFile(join(macMiniCwd, relPath), payload);
      const entry = await macMiniAssets.recordFileChange(macMiniCwd, "ws-shared", relPath);
      assert.ok(entry);
      if (i === 1) {
        shot01Sha = entry.sha256;
        shot01Bytes = payload;
      }
      const posterData = Buffer.from(`RIFF\x18\x00\x00\x00WEBPVP8 poster-${i}`);
      assert.ok(posterData.length < 50 * 1024, "poster must stay lightweight (<50KiB)");

      // Laptop receives only manifest entry + tiny WebP poster (NO full binary transfer!)
      await laptopAssets.upsertRemoteAsset(laptopCwd, "ws-shared", {
        path: relPath,
        title: `Shot ${i}`,
        category: "video",
        mime: "video/mp4",
        bytes: entry.bytes,
        sha256: entry.sha256,
        origin: { kind: "remote", ownerNode: "peer_mac_mini", sourceUri: null },
      });
      await laptopAssets.reportPoster(laptopCwd, "ws-shared", {
        path: relPath,
        sha256: entry.sha256,
        mime: "image/webp",
        dataBase64: posterData.toString("base64"),
        width: 480,
        height: 270,
      });
    }

    const laptopList = await laptopAssets.list(laptopCwd, "ws-shared");
    assert.equal(laptopList.assets.length, 30);
    assert.equal(blobFetchCalls, 0, "Level 1: opening 30-node canvas must perform 0 binary blob fetches");
    const firstPoster = await laptopAssets.openPoster(laptopCwd, shot01Sha, "webp");
    assert.ok(firstPoster, "Level 1: lightweight WebP poster is immediately readable locally");
    await firstPoster.handle.close();

    // -----------------------------------------------------------------------
    // Level 2: On-demand open fetches once into CAS, supports HTTP Range, second open hits CAS (0 fetches)
    // -----------------------------------------------------------------------
    const opened1 = await laptopAssets.openRemoteAssetStream(laptopCwd, "ws-shared", "renders/shots/shot-01.mp4");
    assert.ok(opened1);
    assert.equal(blobFetchCalls, 1, "Level 2: first open triggers exactly 1 verified P2P blob fetch");
    assert.equal(opened1.size, shot01Bytes.length);

    // Verify HTTP Range slicing on the CAS file handle
    const range = parseByteRange("bytes=0-31", opened1.size);
    assert.equal(range.ok, true);
    if (range.ok) {
      const sliceBuf = Buffer.alloc(range.end - range.start + 1);
      await opened1.handle.read(sliceBuf, 0, sliceBuf.length, range.start);
      assert.deepEqual(sliceBuf, shot01Bytes.subarray(0, 32));
    }
    await opened1.handle.close();

    // Second open hits local CAS cleanly with 0 additional peer fetches
    const opened2 = await laptopAssets.openRemoteAssetStream(laptopCwd, "ws-shared", "renders/shots/shot-01.mp4");
    assert.ok(opened2);
    await opened2.handle.close();
    assert.equal(blobFetchCalls, 1, "Level 2: second open must reuse local CAS without another P2P transfer");

    // -----------------------------------------------------------------------
    // Level 3: Heavy remote asset (> 50 MiB / openMode: "remote-proxy") opens via remote-open with 0 blob downloads
    // -----------------------------------------------------------------------
    const heavySha = sha256Hex("heavy-remote-3d-scene-placeholder");
    await laptopAssets.upsertRemoteAsset(laptopCwd, "ws-shared", {
      path: "scenes/hero-heavy.pi3d",
      title: "Heavy Hero Scene",
      category: "scene3d",
      mime: "application/json",
      bytes: 64 * 1024 * 1024,
      sha256: heavySha,
      origin: { kind: "remote", ownerNode: "peer_mac_mini", sourceUri: null },
    });
    const heavyEntry = await laptopAssets.stat(laptopCwd, "ws-shared", { path: "scenes/hero-heavy.pi3d" });
    assert.ok(heavyEntry && heavyEntry.origin.kind === "remote" && heavyEntry.bytes >= DEFAULT_HEAVY_REMOTE_ASSET_BYTES);

    const remoteProxy = await laptopAdapter.resolveRemoteOpen({
      peerId: "peer_mac_mini",
      workspaceId: "ws-shared",
      path: "scenes/hero-heavy.pi3d",
      pluginHint: "@example/scene3d",
    });
    assert.equal(remoteOpenCalls, 1);
    assert.match(remoteProxy.url, /^http:\/\/127\.0\.0\.1:59123\/\?openFile=scenes%2Fhero-heavy\.pi3d&pluginHint=%40example%2Fscene3d#remote-ephemeral-token$/);
    assert.equal(blobFetchCalls, 1, "Level 3: remote-proxy open must NOT download heavy binary blob");

    // -----------------------------------------------------------------------
    // Level 4: Remote deterministic job executes on Mac mini & eagerly warms WebP poster back on Laptop
    // -----------------------------------------------------------------------
    const dispatched = await laptopJobs.dispatch(laptopScope, "@example/canvas", {
      pluginId: "@example/renderer",
      action: "render_scene",
      params: { outputPath: "renders/ep01/final.mp4" },
      inputs: [{ path: "renders/shots/shot-01.mp4", sha256: shot01Sha }],
      targetNode: "peer_mac_mini",
    });
    assert.equal(dispatchCalls, 1);

    let finalJob = dispatched;
    for (let i = 0; i < 40 && (finalJob.state === "queued" || finalJob.state === "running"); i++) {
      await new Promise(r => setTimeout(r, 20));
      finalJob = await laptopJobs.status(laptopScope, dispatched.jobId);
    }
    assert.equal(finalJob.state, "done");
    assert.equal(finalJob.outputAssets?.length, 1);
    const renderedOut = finalJob.outputAssets![0]!;
    assert.equal(renderedOut.path, "renders/ep01/final.mp4");

    // Verify rendered file exists on Mac mini, poster was pushed to Laptop immediately, and full MP4 was NOT eagerly downloaded!
    const macRenderedBytes = await readFile(join(macMiniCwd, "renders/ep01/final.mp4"));
    assert.equal(sha256Hex(macRenderedBytes), renderedOut.sha256);

    const laptopEntry = await laptopAssets.stat(laptopCwd, "ws-shared", { path: "renders/ep01/final.mp4" });
    assert.equal(laptopEntry?.sha256, renderedOut.sha256);
    assert.equal(laptopEntry?.origin.ownerNode, "peer_mac_mini");

    const pushedPoster = await laptopAssets.openPoster(laptopCwd, renderedOut.sha256, "webp");
    assert.ok(pushedPoster, "Level 4: remote completion must immediately warm WebP poster on Laptop");
    await pushedPoster.handle.close();
    assert.equal(blobFetchCalls, 1, "Level 4: heavy rendered MP4 stays on Mac mini until explicitly opened");
  } finally {
    server.close();
    await rm(laptopCwd, { recursive: true, force: true });
    await rm(macMiniCwd, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
});
