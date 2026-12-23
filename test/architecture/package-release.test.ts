import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-ignore Build helper is intentionally JavaScript, outside the runtime bundle.
import { verifyPackageArtifacts } from "../../scripts/verify/package-artifacts.mjs";

test("verifyPackageArtifacts enforces private map exclusion and matching build identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-pkg-verify-"));
  try {
    const pkg = join(root, "pkg");
    const archive = join(root, "archive");
    const buildId = "abc123def456";
    const release = `pi-webapp@0.1.68+${buildId}`;
    const js = `console.log("${release}", "${buildId}");`;
    const map = JSON.stringify({ version: 3, sources: ["app:///src/index.ts"], mappings: "" });

    await mkdir(join(pkg, "dist"), { recursive: true });
    await mkdir(join(pkg, "web/dist/assets"), { recursive: true });
    await mkdir(join(archive, "node"), { recursive: true });
    await mkdir(join(archive, "browser/assets"), { recursive: true });

    await writeFile(join(archive, "build-info.json"), JSON.stringify({ release, buildId }));
    await writeFile(join(pkg, "dist/extension.js"), js);
    await writeFile(join(archive, "node/extension.js"), js);
    await writeFile(join(archive, "node/extension.js.map"), map);

    await writeFile(join(pkg, "web/dist/assets/app.js"), js);
    await writeFile(join(archive, "browser/assets/app.js"), js);
    await writeFile(join(archive, "browser/assets/app.js.map"), map);

    const verified = await verifyPackageArtifacts(pkg, archive);
    assert.equal(verified.release, release);
    assert.equal(verified.buildId, buildId);
    assert.deepEqual(verified.nodeMaps, ["extension.js.map"]);
    assert.deepEqual(verified.browserMaps, ["assets/app.js.map"]);

    // Leaked .map in package must be rejected.
    await writeFile(join(pkg, "dist/extension.js.map"), map);
    await assert.rejects(verifyPackageArtifacts(pkg, archive), /Private source maps leaked/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
