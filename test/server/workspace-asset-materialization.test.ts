import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, open, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_PEER_BLOB_BYTES } from "../../src/contracts/workspace-assets.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { startBridge } from "../../src/server/transport/bridge.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

function minimalSession(cwd: string): SessionView {
  return {
    schemaVersion: 1,
    sessionId: "session-a",
    cwd,
    name: "Test Session",
    model: "example/model",
    thinkingLevel: "medium",
    thinkingLevels: ["off", "medium"],
    idle: true,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  };
}

const minimalCapabilities = {
  workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
  async addWorkspace() {},
  async selectWorkspace() {},
  async newSessionInWorkspace() {},
  async removeWorkspace() {},
  async selectSession() {},
  models: () => [{ provider: "example", id: "model", name: "Example model" }],
  async setModel() {},
  async setThinkingLevel() {},
  config: () => ({
    projectTrusted: true,
    global: { packages: [], extensions: [], skills: [] },
    project: { packages: [], extensions: [], skills: [] },
    installed: { packages: [], extensions: [], skills: [] },
  }),
  async updateConfig() { return this.config(); },
};

test("WorkspaceAssetService.putCasBlob enforces sha256 format (400) and digest integrity (422)", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-assets-putcas-"));
  try {
    const svc = new WorkspaceAssetService();
    const payload = Buffer.from("trusted-cas-bytes");
    const goodHash = sha256Hex(payload);
    const wrongHash = "a".repeat(64);

    await assert.rejects(
      () => svc.putCasBlob(cwd, "not-a-sha256", payload),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "invalid_input");
        assert.equal(e.status, 400);
        return true;
      },
    );

    await assert.rejects(
      () => svc.putCasBlob(cwd, wrongHash, payload),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "integrity_error");
        assert.equal(e.status, 422);
        return true;
      },
    );

    await svc.putCasBlob(cwd, goodHash, payload);
    const opened = await svc.openCasBlob(cwd, goodHash);
    assert.ok(opened);
    assert.deepEqual(await opened.readFile(), payload);
    await opened.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService.checkBlobs checks CAS and verified live indexed files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-assets-check-"));
  try {
    await mkdir(join(cwd, "scenes"), { recursive: true });
    const casBytes = Buffer.from("cached-in-cas");
    const casHash = sha256Hex(casBytes);
    const liveBytes = Buffer.from("live-indexed-file");
    const liveHash = sha256Hex(liveBytes);
    const staleBytesV1 = Buffer.from("stale-v1");
    const staleHashV1 = sha256Hex(staleBytesV1);
    const missingHash = "f".repeat(64);

    await writeFile(join(cwd, "scenes/live.pi3d"), liveBytes);
    await writeFile(join(cwd, "scenes/edited.pi3d"), staleBytesV1);

    const svc = new WorkspaceAssetService();
    await svc.putCasBlob(cwd, casHash, casBytes);
    await svc.list(cwd, "ws-check");

    // Mutate scenes/edited.pi3d on disk without re-indexing: live hash no longer matches staleHashV1!
    await writeFile(join(cwd, "scenes/edited.pi3d"), Buffer.from("stale-v2-mutated"));

    const res = await svc.checkBlobs(cwd, [casHash, liveHash, staleHashV1, missingHash, missingHash]);
    assert.deepEqual(res, { missing: [staleHashV1, missingHash] });

    // Validation errors: invalid sha256 and >1024 batch
    await assert.rejects(
      () => svc.checkBlobs(cwd, ["bad-hash"]),
      (err: unknown) => (err as { status?: number }).status === 400,
    );
    await assert.rejects(
      () => svc.checkBlobs(cwd, Array.from({ length: 1025 }, () => missingHash)),
      (err: unknown) => (err as { status?: number }).status === 400,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService.readLocalBlob reads verified bytes from CAS, hintPath, or indexed local file safely", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-assets-readlocal-"));
  const cwd = join(base, "ws");
  const outside = join(base, "outside");
  try {
    await mkdir(join(cwd, "clips"), { recursive: true });
    await mkdir(outside, { recursive: true });

    const casBytes = Buffer.from("from-cas-only");
    const casHash = sha256Hex(casBytes);
    const hintBytes = Buffer.from("from-unindexed-hint");
    const hintHash = sha256Hex(hintBytes);
    const indexedBytes = Buffer.from("from-indexed-file");
    const indexedHash = sha256Hex(indexedBytes);
    const outsideBytes = Buffer.from("outside-secret");
    const outsideHash = sha256Hex(outsideBytes);

    await writeFile(join(cwd, "clips/indexed.bin"), indexedBytes);
    await writeFile(join(outside, "secret.bin"), outsideBytes);
    await symlink(join(outside, "secret.bin"), join(cwd, "clips/link.bin"));

    const svc = new WorkspaceAssetService();
    await svc.putCasBlob(cwd, casHash, casBytes);
    await svc.list(cwd, "ws-read");

    // Write unindexed file after list()
    await writeFile(join(cwd, "clips/unindexed.bin"), hintBytes);

    assert.deepEqual(await svc.readLocalBlob(cwd, casHash), casBytes);
    assert.deepEqual(await svc.readLocalBlob(cwd, hintHash, "clips/unindexed.bin"), hintBytes);
    assert.deepEqual(await svc.readLocalBlob(cwd, indexedHash), indexedBytes);

    // Hint path with wrong content returns null
    assert.equal(await svc.readLocalBlob(cwd, "b".repeat(64), "clips/unindexed.bin"), null);

    // Traversal and symlink hint paths never read outside workspace
    assert.equal(await svc.readLocalBlob(cwd, outsideHash, "../outside/secret.bin"), null);
    assert.equal(await svc.readLocalBlob(cwd, outsideHash, "clips/link.bin"), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService.materializeRemoteAsset writes fresh, handles idempotent & conflict-safe renames, records provenance, and blocks traversal/symlinks", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-assets-mat-"));
  const cwd = join(base, "ws");
  const outside = join(base, "outside");
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(outside, { recursive: true });
    const svc = new WorkspaceAssetService();

    const dataV1 = Buffer.from("remote-render-output-v1");
    const hashV1 = sha256Hex(dataV1);
    const dataV2 = Buffer.from("remote-render-output-v2-different");
    const hashV2 = sha256Hex(dataV2);
    const dataV3 = Buffer.from("remote-render-output-v3-another");
    const hashV3 = sha256Hex(dataV3);
    const dataV4 = Buffer.from("remote-render-output-v4-third-conflict");
    const hashV4 = sha256Hex(dataV4);

    // 1. Integrity mismatch rejected with 422 without writing file
    await assert.rejects(
      () => svc.materializeRemoteAsset(cwd, "ws-mat", {
        path: "renders/ep01/bad.mp4",
        sha256: "c".repeat(64),
        ownerNode: "peer-gpu",
        jobId: "wfjob_550e8400-e29b-41d4-a716-446655440000",
        data: dataV1,
      }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "integrity_error");
        assert.equal(e.status, 422);
        return true;
      },
    );
    assert.equal(await readFile(join(cwd, "renders/ep01/bad.mp4")).catch(() => null), null);

    // 2. Fresh path writes directly to target + CAS + manifest with remoteProvenance
    const job1 = "wfjob_550e8400-e29b-41d4-a716-446655440000";
    const fresh = await svc.materializeRemoteAsset(cwd, "ws-mat", {
      path: "renders/ep01/scene.mp4",
      sha256: hashV1,
      ownerNode: "peer-gpu",
      jobId: job1,
      data: dataV1,
    });
    assert.equal(fresh.localPath, "renders/ep01/scene.mp4");
    assert.equal(fresh.sha256, hashV1);
    assert.equal(fresh.bytes, dataV1.length);
    assert.equal(fresh.conflictRenamed, false);
    assert.deepEqual(fresh.entry.origin, { kind: "local", ownerNode: "local", sourceUri: null });
    assert.deepEqual(fresh.entry.remoteProvenance, {
      ownerNode: "peer-gpu",
      jobId: job1,
      sha256: hashV1,
    });
    assert.deepEqual(await readFile(join(cwd, "renders/ep01/scene.mp4")), dataV1);
    const casHit = await svc.openCasBlob(cwd, hashV1);
    assert.ok(casHit);
    await casHit.close();

    // 3. Existing identical file (same sha256) is idempotent
    const same = await svc.materializeRemoteAsset(cwd, "ws-mat", {
      path: "renders/ep01/scene.mp4",
      sha256: hashV1,
      ownerNode: "peer-gpu",
      jobId: job1,
      data: dataV1,
    });
    assert.equal(same.localPath, "renders/ep01/scene.mp4");
    assert.equal(same.conflictRenamed, false);

    // 4. Existing different file: NEVER overwrite! Conflict-safe rename using last 8 alphanumeric chars of jobId
    const job2 = "wfjob_ab12-cd34-ef56"; // alnum = "wfjobab12cd34ef56", last 8 = "cd34ef56"
    const conflict1 = await svc.materializeRemoteAsset(cwd, "ws-mat", {
      path: "renders/ep01/scene.mp4",
      sha256: hashV2,
      ownerNode: "peer-gpu-2",
      jobId: job2,
      data: dataV2,
    });
    assert.equal(conflict1.conflictRenamed, true);
    assert.equal(conflict1.localPath, "renders/ep01/scene-remote-cd34ef56.mp4");
    assert.deepEqual(await readFile(join(cwd, "renders/ep01/scene.mp4")), dataV1, "original user file must remain untouched");
    assert.deepEqual(await readFile(join(cwd, conflict1.localPath)), dataV2);
    assert.deepEqual(conflict1.entry.remoteProvenance, {
      ownerNode: "peer-gpu-2",
      jobId: job2,
      sha256: hashV2,
    });

    // 5. Re-materializing same conflicted job & hash reuses conflict path idempotently (no -2)
    const conflict1Retry = await svc.materializeRemoteAsset(cwd, "ws-mat", {
      path: "renders/ep01/scene.mp4",
      sha256: hashV2,
      ownerNode: "peer-gpu-2",
      jobId: job2,
      data: dataV2,
    });
    assert.equal(conflict1Retry.conflictRenamed, true);
    assert.equal(conflict1Retry.localPath, "renders/ep01/scene-remote-cd34ef56.mp4");

    // 6. Another conflict with SAME shortJobId but DIFFERENT hash appends -2, then -3
    const conflict2 = await svc.materializeRemoteAsset(cwd, "ws-mat", {
      path: "renders/ep01/scene.mp4",
      sha256: hashV3,
      ownerNode: "peer-gpu-2",
      jobId: job2,
      data: dataV3,
    });
    assert.equal(conflict2.conflictRenamed, true);
    assert.equal(conflict2.localPath, "renders/ep01/scene-remote-cd34ef56-2.mp4");
    assert.deepEqual(await readFile(join(cwd, conflict2.localPath)), dataV3);

    const conflict3 = await svc.materializeRemoteAsset(cwd, "ws-mat", {
      path: "renders/ep01/scene.mp4",
      sha256: hashV4,
      ownerNode: "peer-gpu-2",
      jobId: job2,
      data: dataV4,
    });
    assert.equal(conflict3.conflictRenamed, true);
    assert.equal(conflict3.localPath, "renders/ep01/scene-remote-cd34ef56-3.mp4");
    assert.deepEqual(await readFile(join(cwd, conflict3.localPath)), dataV4);

    // Manifest contains both original and conflict-renamed entries with remoteProvenance intact
    const manifest = JSON.parse(await readFile(join(cwd, "assets/manifest.json"), "utf8"));
    const renamedEntry = manifest.assets.find((a: { path: string }) => a.path === conflict1.localPath);
    assert.ok(renamedEntry);
    assert.deepEqual(renamedEntry.remoteProvenance, {
      ownerNode: "peer-gpu-2",
      jobId: job2,
      sha256: hashV2,
    });

    // 7. Root-level and extensionless conflict rename
    await writeFile(join(cwd, "README"), "local-readme");
    const rootConflict = await svc.materializeRemoteAsset(cwd, "ws-mat", {
      path: "README",
      sha256: hashV2,
      ownerNode: "peer-gpu",
      jobId: "job99887766",
      data: dataV2,
    });
    assert.equal(rootConflict.conflictRenamed, true);
    assert.equal(rootConflict.localPath, "README-remote-99887766");
    assert.equal(await readFile(join(cwd, "README"), "utf8"), "local-readme");
    assert.deepEqual(await readFile(join(cwd, "README-remote-99887766")), dataV2);

    // 8. Traversal, hidden path, and symlink rejection
    await symlink(outside, join(cwd, "linked-dir"));
    await writeFile(join(outside, "victim.mp4"), "outside-content");
    await symlink(join(outside, "victim.mp4"), join(cwd, "renders/ep01/link.mp4"));

    for (const badPath of [
      "../escape.mp4",
      "/tmp/abs.mp4",
      ".git/hooks/pre-commit",
      ".pi/cache/x.mp4",
      "linked-dir/escape.mp4",
      "renders/ep01/link.mp4",
    ]) {
      await assert.rejects(
        () => svc.materializeRemoteAsset(cwd, "ws-mat", {
          path: badPath,
          sha256: hashV1,
          ownerNode: "peer-gpu",
          jobId: job1,
          data: dataV1,
        }),
        (err: unknown) => {
          const e = err as { code?: string; status?: number };
          assert.equal(e.code, "invalid_path");
          assert.ok(e.status === 400 || e.status === 403);
          return true;
        },
        `expected rejection for ${badPath}`,
      );
    }
    assert.equal(await readFile(join(outside, "escape.mp4")).catch(() => null), null);
    assert.equal(await readFile(join(outside, "victim.mp4"), "utf8"), "outside-content");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService host-scoped remote-jobs CAS works with zero active workspace/session", async () => {
  const remoteCasRoot = await mkdtemp(join(tmpdir(), "pi-remote-cas-"));
  try {
    const svc = new WorkspaceAssetService({ remoteCasRoot });
    const bytesA = Buffer.from("remote-job-input-A");
    const hashA = sha256Hex(bytesA);
    const bytesB = Buffer.from("remote-job-output-B");
    const hashB = sha256Hex(bytesB);

    assert.deepEqual(await svc.checkRemoteJobBlobs([hashA, hashB]), { missing: [hashA, hashB] });
    assert.equal(await svc.openRemoteJobBlob(hashA), null);
    assert.equal(await svc.readRemoteJobBlob(hashA), null);

    // Rejects invalid hash (400) and mismatched digest (422)
    await assert.rejects(
      () => svc.putRemoteJobBlob("bad", bytesA),
      (err: unknown) => (err as { status?: number }).status === 400,
    );
    await assert.rejects(
      () => svc.putRemoteJobBlob(hashB, bytesA),
      (err: unknown) => (err as { code?: string; status?: number }).code === "integrity_error" && (err as { status?: number }).status === 422,
    );

    const stored = await svc.putRemoteJobBlob(hashA, bytesA);
    assert.deepEqual(stored, { ok: true, sha256: hashA, bytes: bytesA.length });

    // Stored under <remoteCasRoot>/<prefix>/<hash>
    const onDisk = await readFile(join(remoteCasRoot, hashA.slice(0, 2), hashA));
    assert.deepEqual(onDisk, bytesA);

    assert.deepEqual(await svc.checkRemoteJobBlobs([hashA, hashB]), { missing: [hashB] });

    const opened = await svc.openRemoteJobBlob(hashA);
    assert.ok(opened);
    assert.deepEqual(await opened.readFile(), bytesA);
    await opened.close();

    assert.deepEqual(await svc.readRemoteJobBlob(hashA), bytesA);
  } finally {
    await rm(remoteCasRoot, { recursive: true, force: true });
  }
});

test("HTTP bridge + HostedPluginIntegration: blobs/check, PUT & POST blobs/{sha256}, remote-jobs CAS fallback, and empty-body cancel", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-bridge-blobs-"));
  const hostedRoot = join(base, "hosted");
  const remoteCasRoot = join(base, "remote-cas");
  const wsCwd = join(base, "workspace");
  await mkdir(wsCwd, { recursive: true });

  const assets = new WorkspaceAssetService({ remoteCasRoot });
  const cancelledJobs: string[] = [];
  let activeScope: { sessionId: string; cwd: string; workspaceId: string } | null = null;

  const integration = new HostedPluginIntegration({
    root: hostedRoot,
    workerEntry: "unused",
    hostVersion: "0.1.70",
    ownerId: "local-test",
    catalog: [],
    policies: new Map(),
    resolveSession: id => (id === "session-a" ? { sessionId: "session-a", cwd: wsCwd, workspaceId: "ws-a" } : null),
    scheduledScope: () => activeScope,
    capabilities: {
      assets,
      workflowJobs: {
        cancel: async (_scope: unknown, jobId: string) => {
          cancelledJobs.push(jobId);
          return { jobId, state: "cancelled" };
        },
      } as never,
    } as never,
  });

  const bridge = await startBridge({
    ...minimalCapabilities,
    snapshot: () => minimalSession(wsCwd),
    send() {},
    abort() {},
    async newSession() {},
    hosted: integration.handlers,
  }, webRoot);

  try {
    const url = new URL(bridge.url);
    const auth = { Authorization: `Bearer ${url.hash.slice(1)}` };
    const sameOriginJson = { ...auth, Origin: url.origin, "Content-Type": "application/json" };

    const remoteBlob = Buffer.from("remote-staged-blob-put");
    const remoteHash = sha256Hex(remoteBlob);
    const postBlob = Buffer.from("remote-staged-blob-post");
    const postHash = sha256Hex(postBlob);
    const wsBlob = Buffer.from("workspace-scoped-blob");
    const wsHash = sha256Hex(wsBlob);

    // 1. With ZERO active sessions / scheduledScope = null:
    // POST /api/workspace-assets/blobs/check routes before /blobs/{hash} and reports missing
    const check1 = await fetch(`${url.origin}/api/workspace-assets/blobs/check`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({ sha256s: [remoteHash, postHash] }),
    });
    assert.equal(check1.status, 200);
    assert.deepEqual(await check1.json(), { missing: [remoteHash, postHash] });

    // Foreign Origin / non-JSON / invalid sha256 rejected on /blobs/check
    assert.equal((await fetch(`${url.origin}/api/workspace-assets/blobs/check`, {
      method: "POST",
      headers: { ...sameOriginJson, Origin: "https://evil.example" },
      body: JSON.stringify({ sha256s: [remoteHash] }),
    })).status, 403);
    assert.equal((await fetch(`${url.origin}/api/workspace-assets/blobs/check`, {
      method: "POST",
      headers: { ...auth, Origin: url.origin, "Content-Type": "text/plain" },
      body: JSON.stringify({ sha256s: [remoteHash] }),
    })).status, 415);
    assert.equal((await fetch(`${url.origin}/api/workspace-assets/blobs/check`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({ sha256s: ["not-a-hash"] }),
    })).status, 400);

    // 2. PUT /api/workspace-assets/blobs/{hash} writes to remoteCasRoot without any active session
    const putBad = await fetch(`${url.origin}/api/workspace-assets/blobs/${"d".repeat(64)}`, {
      method: "PUT",
      headers: { ...auth, Origin: url.origin, "Content-Type": "application/octet-stream" },
      body: remoteBlob,
    });
    assert.equal(putBad.status, 422);

    const putOk = await fetch(`${url.origin}/api/workspace-assets/blobs/${remoteHash}`, {
      method: "PUT",
      headers: { ...auth, Origin: url.origin, "Content-Type": "application/octet-stream" },
      body: remoteBlob,
    });
    assert.equal(putOk.status, 200);
    assert.deepEqual(await putOk.json(), { ok: true, sha256: remoteHash, bytes: remoteBlob.length });

    // Backward-compatible POST /api/workspace-assets/blobs/{hash} also works
    const postOk = await fetch(`${url.origin}/api/workspace-assets/blobs/${postHash}`, {
      method: "POST",
      headers: { ...auth, Origin: url.origin, "Content-Type": "application/octet-stream" },
      body: postBlob,
    });
    assert.equal(postOk.status, 200);
    assert.deepEqual(await postOk.json(), { ok: true, sha256: postHash, bytes: postBlob.length });

    // Oversized Content-Length rejected with 413
    const oversizeStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        `${url.origin}/api/workspace-assets/blobs/${remoteHash}`,
        {
          method: "PUT",
          headers: {
            ...auth,
            Origin: url.origin,
            "Content-Type": "application/octet-stream",
            "Content-Length": String(MAX_PEER_BLOB_BYTES + 1),
          },
        },
        res => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(oversizeStatus, 413);

    // 3. Re-checking blobs shows neither remoteHash nor postHash is missing now
    const check2 = await fetch(`${url.origin}/api/workspace-assets/blobs/check`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({ sha256s: [remoteHash, postHash, wsHash] }),
    });
    assert.equal(check2.status, 200);
    assert.deepEqual(await check2.json(), { missing: [wsHash] });

    // 4. GET /api/workspace-assets/blobs/{hash} finds remote-jobs CAS blob with zero active sessions!
    const getRemote = await fetch(`${url.origin}/api/workspace-assets/blobs/${remoteHash}`, {
      headers: auth,
    });
    assert.equal(getRemote.status, 200);
    assert.deepEqual(Buffer.from(await getRemote.arrayBuffer()), remoteBlob);

    // 5. Session-scoped PUT & check operate on workspace CAS, while omitted-sessionId check still checks remoteCasRoot only
    const putWs = await fetch(`${url.origin}/api/workspace-assets/blobs/${wsHash}?sessionId=session-a`, {
      method: "PUT",
      headers: { ...auth, Origin: url.origin, "Content-Type": "application/octet-stream" },
      body: wsBlob,
    });
    assert.equal(putWs.status, 200);

    const checkSession = await fetch(`${url.origin}/api/workspace-assets/blobs/check`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({ sha256s: [wsHash, remoteHash], sessionId: "session-a" }),
    });
    assert.equal(checkSession.status, 200);
    assert.deepEqual(await checkSession.json(), { missing: [remoteHash] });

    // Active scope fallback on GET without sessionId finds workspace CAS blob too
    activeScope = { sessionId: "session-a", cwd: wsCwd, workspaceId: "ws-a" };
    const getWsFallback = await fetch(`${url.origin}/api/workspace-assets/blobs/${wsHash}`, {
      headers: auth,
    });
    assert.equal(getWsFallback.status, 200);
    assert.deepEqual(Buffer.from(await getWsFallback.arrayBuffer()), wsBlob);

    // Even when activeScope exists, omitted-sessionId check ONLY checks remoteCasRoot so remote staging never misses blobs
    const checkRemoteOnly = await fetch(`${url.origin}/api/workspace-assets/blobs/check`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({ sha256s: [wsHash, remoteHash] }),
    });
    assert.equal(checkRemoteOnly.status, 200);
    assert.deepEqual(await checkRemoteOnly.json(), { missing: [wsHash] });

    // 6. POST /api/workflow-jobs/{jobId}/cancel accepts empty body without Content-Type, rejects non-JSON Content-Type with 415
    const cancelEmpty = await fetch(`${url.origin}/api/workflow-jobs/wfjob_empty/cancel`, {
      method: "POST",
      headers: { ...auth, Origin: url.origin },
    });
    assert.equal(cancelEmpty.status, 200);
    assert.deepEqual(await cancelEmpty.json(), { jobId: "wfjob_empty", state: "cancelled" });
    assert.deepEqual(cancelledJobs, ["wfjob_empty"]);

    const cancelText = await fetch(`${url.origin}/api/workflow-jobs/wfjob_bad/cancel`, {
      method: "POST",
      headers: { ...auth, Origin: url.origin, "Content-Type": "text/plain" },
      body: "nope",
    });
    assert.equal(cancelText.status, 415);
  } finally {
    await bridge.close();
    await integration.shutdown();
    await rm(base, { recursive: true, force: true });
  }
});

test("putCasBlob and GET /api/workspace-assets/blobs/{hash} enforce 128 MiB MAX_PEER_BLOB_BYTES with 413", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-assets-cap-"));
  const wsCwd = join(base, "ws");
  await mkdir(wsCwd, { recursive: true });
  const dummyPath = join(base, "dummy.bin");
  await writeFile(dummyPath, Buffer.from("tiny-placeholder"));

  let handleClosed = false;
  const targetHash = "a".repeat(64);
  const bridge = await startBridge({
    ...minimalCapabilities,
    snapshot: () => minimalSession(wsCwd),
    send() {},
    abort() {},
    async newSession() {},
    hosted: {
      inventory: async () => ({ plugins: [] }),
      manage: async () => ({}),
      action: async () => ({}),
      views: async () => ({}),
      asset: async () => null,
      openWorkspaceBlob: async sha => {
        if (sha !== targetHash) return null;
        const realHandle = await open(dummyPath, "r");
        const origClose = realHandle.close.bind(realHandle);
        realHandle.close = async () => {
          handleClosed = true;
          return origClose();
        };
        return { handle: realHandle, size: MAX_PEER_BLOB_BYTES + 1, mime: "application/octet-stream" };
      },
    },
  }, webRoot);

  try {
    // 1. putCasBlob rejects payloads > MAX_PEER_BLOB_BYTES with 413 before hashing
    const svc = new WorkspaceAssetService();
    const oversized = Buffer.allocUnsafe(MAX_PEER_BLOB_BYTES + 1);
    await assert.rejects(
      () => svc.putCasBlob(wsCwd, targetHash, oversized),
      (err: unknown) => (err as { code?: string; status?: number }).status === 413,
    );

    // 2. GET /api/workspace-assets/blobs/{hash} rejects > MAX_PEER_BLOB_BYTES with 413 and closes FileHandle
    const url = new URL(bridge.url);
    const res = await fetch(`${url.origin}/api/workspace-assets/blobs/${targetHash}`, {
      headers: { Authorization: `Bearer ${url.hash.slice(1)}` },
    });
    assert.equal(res.status, 413);
    assert.equal(handleClosed, true, "FileHandle must be closed when rejecting oversized blob GET");
  } finally {
    await bridge.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService.evictRemoteCasIfNeeded evicts oldest remote CAS blobs when exceeding maxCasBytes", async () => {
  const remoteCasRoot = await mkdtemp(join(tmpdir(), "pi-remote-cas-evict-"));
  try {
    const svc = new WorkspaceAssetService({ remoteCasRoot, maxCasBytes: 24 });
    const blob1 = Buffer.from("0123456789"); // 10 bytes (oldest)
    const hash1 = sha256Hex(blob1);
    const blob2 = Buffer.from("abcdefghij"); // 10 bytes (middle)
    const hash2 = sha256Hex(blob2);
    const blob3 = Buffer.from("ABCDEFGHIJ"); // 10 bytes (newest)
    const hash3 = sha256Hex(blob3);

    await svc.putRemoteJobBlob(hash1, blob1);
    const path1 = join(remoteCasRoot, hash1.slice(0, 2), hash1);
    await utimes(path1, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

    await svc.putRemoteJobBlob(hash2, blob2);
    const path2 = join(remoteCasRoot, hash2.slice(0, 2), hash2);
    await utimes(path2, new Date(1_700_000_010_000), new Date(1_700_000_010_000));

    // Writing blob3 pushes total to 30 > 24, triggering automatic LRU eviction of oldest blob1
    await svc.putRemoteJobBlob(hash3, blob3);

    assert.equal(await svc.readRemoteJobBlob(hash1), null, "oldest remote CAS blob must be evicted");
    assert.deepEqual(await svc.readRemoteJobBlob(hash2), blob2);
    assert.deepEqual(await svc.readRemoteJobBlob(hash3), blob3);

    // Explicit call is idempotent once within budget
    const res = await svc.evictRemoteCasIfNeeded();
    assert.equal(res.evicted, 0);
    assert.equal(res.totalBytes, 20);
  } finally {
    await rm(remoteCasRoot, { recursive: true, force: true });
  }
});
