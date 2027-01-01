import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CapabilityBroker } from "../../src/server/plugins/hosted/capabilities/broker.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";
import { HostedStateBroker } from "../../src/server/plugins/hosted/state/state-broker.ts";
import { parseWorkspacePosterPath } from "../../src/server/plugins/hosted/views/workspace-asset.ts";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

test("CapabilityBroker gates workspace.assets methods and proxies to WorkspaceAssetService", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-assets-broker-"));
  try {
    await mkdir(join(cwd, "episodes/ep01"), { recursive: true });
    await writeFile(join(cwd, "episodes/ep01/beat.md"), "# Beat 1\n");
    const beatHash = sha256Hex("# Beat 1\n");

    const assets = new WorkspaceAssetService();
    const secrets = { get: async () => null, has: async () => false, set: async () => {}, delete: async () => {} };
    const broker = new CapabilityBroker({ secrets, assets });
    const invocation = {
      requestId: "req-1",
      generation: 1,
      scope: { cwd, workspaceId: "ws-1", sessionId: "s-1" },
      kind: "action" as const,
      action: "list",
      input: {},
    };

    assert.equal(broker.handles("assets.list"), true);
    assert.equal(broker.handles("assets.stat"), true);
    assert.equal(broker.handles("assets.reportPoster"), true);
    assert.equal(broker.handles("assets.snapshot"), true);
    assert.equal(broker.handles("assets.rollback"), true);

    // Plugin without workspace.assets capability is denied
    await assert.rejects(
      () => broker.call("@chengzhiyi/pi-test", { capabilities: ["state"] }, invocation, "assets.list", {}),
      { code: "capability_denied" },
    );

    const manifestWithCap = { capabilities: ["state", "workspace.assets"] };
    const listed = await broker.call("@chengzhiyi/pi-test", manifestWithCap, invocation, "assets.list", {}) as { assets: Array<{ path: string; sha256: string }> };
    assert.equal(listed.assets.length, 1);
    assert.equal(listed.assets[0]?.sha256, beatHash);

    const posterB64 = Buffer.from("RIFFxxxxWEBPVP8 ").toString("base64");
    await broker.call("@chengzhiyi/pi-test", manifestWithCap, invocation, "assets.reportPoster", {
      path: "episodes/ep01/beat.md",
      sha256: beatHash,
      mime: "image/webp",
      dataBase64: posterB64,
      width: 640,
      height: 360,
    });

    const stat = await broker.call("@chengzhiyi/pi-test", manifestWithCap, invocation, "assets.stat", { path: "episodes/ep01/beat.md" }) as { proxyPosterUrl?: string };
    assert.equal(stat.proxyPosterUrl, `.posters/${beatHash}.webp`);

    const snap = await broker.call("@chengzhiyi/pi-test", manifestWithCap, invocation, "assets.snapshot", { note: "v1" }) as { snapshotId: string };
    await writeFile(join(cwd, "episodes/ep01/beat.md"), "# Beat 2\n");
    const rb = await broker.call("@chengzhiyi/pi-test", manifestWithCap, invocation, "assets.rollback", { snapshotId: snap.snapshotId }) as { restored: string[] };
    assert.deepEqual(rb.restored, ["episodes/ep01/beat.md"]);
    assert.equal(await readFile(join(cwd, "episodes/ep01/beat.md"), "utf8"), "# Beat 1\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("HostedStateBroker.commitFile notifies WorkspaceAssetService (CAS backup + manifest update)", async () => {
  const storageRoot = await mkdtemp(join(tmpdir(), "pi-broker-store-"));
  const cwd = await mkdtemp(join(tmpdir(), "pi-broker-cwd-"));
  try {
    const assets = new WorkspaceAssetService();
    const stateBroker = new HostedStateBroker(
      storageRoot,
      "@chengzhiyi/pi-test",
      undefined,
      undefined,
      [{ extension: ".md", binary: false, maxBytes: 1024 * 1024, createDirectory: "notes" }],
      {
        onBeforeCommit: (dir, relPath) => assets.preserveInCas(dir, relPath),
        onAfterCommit: (dir, workspaceId, relPath) => assets.recordFileChange(dir, workspaceId, relPath),
      },
    );
    await stateBroker.activate(0, { version: "1.0.0", stateRef: "00000000-0000-4000-8000-000000000001", schema: 1, enabled: true });

    const scope = { cwd, workspaceId: "ws-commit", sessionId: "s-1" };
    const r1 = await stateBroker.call({ requestId: "r1", generation: 1, scope, kind: "action", action: "save", input: {} }, "workspace.commit", {
      path: "notes/a.md",
      text: "hello v1",
      expectedHash: null,
    }) as { hash: string };
    const stat1 = await assets.stat(cwd, "ws-commit", { path: "notes/a.md" });
    assert.equal(stat1?.sha256, r1.hash);

    const r2 = await stateBroker.call({ requestId: "r2", generation: 1, scope, kind: "action", action: "save", input: {} }, "workspace.commit", {
      path: "notes/a.md",
      text: "hello v2",
      expectedHash: r1.hash,
    }) as { hash: string };
    const stat2 = await assets.stat(cwd, "ws-commit", { path: "notes/a.md" });
    assert.equal(stat2?.sha256, r2.hash);

    // Prior v1 bytes preserved in CAS automatically
    const casHandle = await assets.openCasBlob(cwd, r1.hash);
    assert.ok(casHandle);
    await casHandle.close();
  } finally {
    await rm(storageRoot, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("parseWorkspacePosterPath accepts only .posters/<sha256>.<webp|png> and rejects traversal", () => {
  const hash = "a".repeat(64);
  assert.deepEqual(parseWorkspacePosterPath([".posters", `${hash}.webp`]), { sha256: hash, ext: "webp" });
  assert.deepEqual(parseWorkspacePosterPath([".posters", `${hash}.png`]), { sha256: hash, ext: "png" });
  assert.equal(parseWorkspacePosterPath([".posters", `${hash}.svg`]), null);
  assert.equal(parseWorkspacePosterPath([".posters", "..", `${hash}.webp`]), null);
  assert.equal(parseWorkspacePosterPath([".git", "config"]), null);
});
