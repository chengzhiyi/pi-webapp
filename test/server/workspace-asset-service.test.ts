import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

test("WorkspaceAssetService: lazily indexes files into assets/manifest.json (pi-assets/v1)", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-assets-index-"));
  try {
    await mkdir(join(cwd, "assets/characters/hero"), { recursive: true });
    await mkdir(join(cwd, "episodes/ep01"), { recursive: true });
    const glb = Buffer.from("glTF-mock-binary-v1");
    const beat = "# Beat 1\nOpening hook\n";
    await writeFile(join(cwd, "assets/characters/hero/rig.glb"), glb);
    await writeFile(join(cwd, "episodes/ep01/01-beat.md"), beat);

    const svc = new WorkspaceAssetService();
    const listed = await svc.list(cwd, "ws-studio");
    assert.equal(listed.schema, "pi-assets/v1");
    assert.equal(listed.workspaceId, "ws-studio");

    const rig = listed.assets.find(a => a.path === "assets/characters/hero/rig.glb");
    assert.ok(rig);
    assert.equal(rig.sha256, sha256Hex(glb));
    assert.equal(rig.bytes, glb.length);
    assert.equal(rig.category, "character");
    assert.equal(rig.mime, "model/gltf-binary");
    assert.equal(rig.origin.kind, "local");

    const onDisk = JSON.parse(await readFile(join(cwd, "assets/manifest.json"), "utf8"));
    assert.equal(onDisk.schema, "pi-assets/v1");
    assert.ok(onDisk.assets.some((a: { path: string }) => a.path === "episodes/ep01/01-beat.md"));

    // Filtering by category & query works
    const filtered = await svc.list(cwd, "ws-studio", { category: "character", query: "rig" });
    assert.equal(filtered.assets.length, 1);
    assert.equal(filtered.assets[0]?.assetId, rig.assetId);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService: preserves CAS blobs on overwrite and restores via snapshot/rollback without Git", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-assets-snap-"));
  try {
    await mkdir(join(cwd, "assets/characters"), { recursive: true });
    await mkdir(join(cwd, "episodes/ep01"), { recursive: true });
    const rigV1 = Buffer.from("rig-version-1");
    const rigV2 = Buffer.from("rig-version-2-modified");
    const beatV1 = "Beat v1";
    const beatV2 = "Beat v2 human locked";
    await writeFile(join(cwd, "assets/characters/rig.glb"), rigV1);
    await writeFile(join(cwd, "episodes/ep01/beat.md"), beatV1);

    const svc = new WorkspaceAssetService();
    await svc.list(cwd, "ws-snap");
    const snap = await svc.snapshot(cwd, "ws-snap", { note: "EP01 release lock" });
    assert.ok(snap.snapshotId.startsWith("snap_"));
    assert.equal(Object.keys(snap.entries).length, 2);

    // Overwrite both files and notify host single-writer
    await svc.preserveInCas(cwd, "assets/characters/rig.glb");
    await writeFile(join(cwd, "assets/characters/rig.glb"), rigV2);
    await svc.recordFileChange(cwd, "ws-snap", "assets/characters/rig.glb");

    await svc.preserveInCas(cwd, "episodes/ep01/beat.md");
    await writeFile(join(cwd, "episodes/ep01/beat.md"), beatV2);
    await svc.recordFileChange(cwd, "ws-snap", "episodes/ep01/beat.md");

    // Verify rollback restores rig.glb from CAS while preserving human-locked beat.md
    const rb = await svc.rollback(cwd, "ws-snap", {
      snapshotId: snap.snapshotId,
      preservePaths: ["episodes/ep01/beat.md"],
    });
    assert.deepEqual(rb.restored, ["assets/characters/rig.glb"]);
    assert.deepEqual(rb.skipped, ["episodes/ep01/beat.md"]);
    assert.deepEqual(await readFile(join(cwd, "assets/characters/rig.glb")), rigV1);
    assert.equal(await readFile(join(cwd, "episodes/ep01/beat.md"), "utf8"), beatV2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService: serializes concurrent manifest writes, posters, and snapshots without corruption", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-assets-concurrent-"));
  try {
    await mkdir(join(cwd, "episodes/ep01"), { recursive: true });
    const svc = new WorkspaceAssetService();
    const posterBytes = Buffer.from("RIFFxxxxWEBPVP8 ", "utf8");
    const posterB64 = posterBytes.toString("base64");

    const tasks: Promise<unknown>[] = [];
    for (let i = 0; i < 8; i++) {
      const rel = `episodes/ep01/shot-${i}.md`;
      const body = `Shot ${i} content`;
      await writeFile(join(cwd, rel), body);
      const hash = sha256Hex(body);
      tasks.push(svc.recordFileChange(cwd, "ws-conc", rel));
      tasks.push(svc.reportPoster(cwd, "ws-conc", {
        path: rel,
        sha256: hash,
        mime: "image/webp",
        dataBase64: posterB64,
        width: 640,
        height: 360,
      }));
    }
    tasks.push(svc.snapshot(cwd, "ws-conc", { note: "concurrent snap" }));
    await Promise.all(tasks);

    const listed = await svc.list(cwd, "ws-conc");
    assert.equal(listed.assets.length, 8);
    assert.equal(listed.assets.filter(a => Boolean(a.proxyPosterUrl)).length, 8);
    assert.equal(listed.snapshots.length, 1);

    // Poster can be opened via openPoster
    const sample = listed.assets[0]!;
    const opened = await svc.openPoster(cwd, sample.sha256, "webp");
    assert.ok(opened);
    assert.equal(opened.mime, "image/webp");
    assert.equal(opened.size, posterBytes.length);
    await opened.handle.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService: rejects path traversal, hidden files, symlinks, and oversized posters", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-assets-sec-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-assets-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "top-secret");
    await mkdir(join(cwd, "assets"), { recursive: true });
    await symlink(join(outside, "secret.txt"), join(cwd, "assets/link.txt"));

    const svc = new WorkspaceAssetService();
    await assert.rejects(() => svc.recordFileChange(cwd, "ws-sec", "../secret.txt"), { code: "invalid_path" });
    await assert.rejects(() => svc.recordFileChange(cwd, "ws-sec", "/etc/passwd"), { code: "invalid_path" });
    await assert.rejects(() => svc.recordFileChange(cwd, "ws-sec", ".git/config"), { code: "invalid_path" });
    await assert.rejects(() => svc.recordFileChange(cwd, "ws-sec", ".pi/cache/blobs/ab/cd"), { code: "invalid_path" });
    await assert.rejects(() => svc.recordFileChange(cwd, "ws-sec", "assets/link.txt"), { code: "invalid_path" });

    await writeFile(join(cwd, "assets/ok.md"), "ok");
    const hash = sha256Hex("ok");
    const huge = Buffer.alloc(600 * 1024, 1).toString("base64");
    await assert.rejects(() => svc.reportPoster(cwd, "ws-sec", {
      path: "assets/ok.md",
      sha256: hash,
      mime: "image/webp",
      dataBase64: huge,
      width: 640,
      height: 360,
    }), /poster|large|limit/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("WorkspaceAssetService: LRU eviction trims unpinned CAS blobs while retaining snapshot blobs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-assets-lru-"));
  try {
    await mkdir(join(cwd, "assets"), { recursive: true });
    const pinned = Buffer.alloc(2048, 0xaa);
    const oldUnpinned = Buffer.alloc(2048, 0xbb);
    const newerUnpinned = Buffer.alloc(2048, 0xcc);
    await writeFile(join(cwd, "assets/pinned.bin"), pinned);

    const svc = new WorkspaceAssetService({ maxCasBytes: 3500 });
    await svc.list(cwd, "ws-lru");
    await svc.snapshot(cwd, "ws-lru", { note: "keep pinned" });

    await svc.putCasBlob(cwd, sha256Hex(oldUnpinned), oldUnpinned);
    await new Promise(r => setTimeout(r, 15));
    await svc.putCasBlob(cwd, sha256Hex(newerUnpinned), newerUnpinned);
    await svc.evictCasIfNeeded(cwd);

    // Snapshot-referenced blob MUST still exist
    const pinnedHandle = await svc.openCasBlob(cwd, sha256Hex(pinned));
    assert.ok(pinnedHandle);
    await pinnedHandle.close();

    // Oldest unpinned blob evicted to stay within budget
    const evictedHandle = await svc.openCasBlob(cwd, sha256Hex(oldUnpinned));
    assert.equal(evictedHandle, null);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
