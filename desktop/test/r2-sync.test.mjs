import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compareDesktopTags,
  contentMetadataFor,
  isR2Configured,
  parseDesktopTag,
  r2EndpointUrl,
  resolveLatestDesktopTag,
  selectExpiredTags,
  syncReleaseToR2,
} from "../../scripts/desktop/sync-desktop-r2.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

async function makeFixtureDir({ tag = "desktop-v0.1.60-b20", version = "0.1.60", build = 20, withSig = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-r2-test-"));
  const files = [
    { name: `pi-${version}-desktop.${build}-mac-arm64.dmg`, content: "mac-arm64-dmg-bytes" },
    { name: `pi-${version}-desktop.${build}-win-x64.exe`, content: "win-x64-exe-bytes" },
    { name: `pi-${version}-desktop.${build}-linux-x86_64.AppImage`, content: "linux-appimage-bytes" },
  ];
  const assets = [];
  for (const file of files) {
    const bytes = Buffer.from(file.content);
    await writeFile(join(dir, file.name), bytes);
    assets.push({ name: file.name, bytes: bytes.length, sha256: sha256(bytes) });
  }
  const manifest = { schemaVersion: 2, version, build, tag, productName: "pi", assets };
  await writeFile(join(dir, "desktop-release.json"), JSON.stringify(manifest, null, 2));
  await writeFile(
    join(dir, "SHA256SUMS"),
    assets.map((asset) => `${asset.sha256}  ${asset.name}\n`).join(""),
  );
  if (withSig) {
    await writeFile(join(dir, "desktop-release.json.sig"), "fake-ed25519-signature\n");
  }
  return { dir, manifest };
}

test("parseDesktopTag and compareDesktopTags order by semver then build", () => {
  assert.deepEqual(parseDesktopTag("desktop-v0.1.60-b20"), {
    tag: "desktop-v0.1.60-b20",
    major: 0,
    minor: 1,
    patch: 60,
    build: 20,
  });
  assert.equal(parseDesktopTag("v0.1.60"), null);
  assert.ok(compareDesktopTags("desktop-v0.1.60-b20", "desktop-v0.1.58-b18") > 0);
  assert.ok(compareDesktopTags("desktop-v0.1.60-b21", "desktop-v0.1.60-b20") > 0);
  assert.ok(compareDesktopTags("desktop-v0.2.0-b1", "desktop-v0.1.99-b99") > 0);
});

test("selectExpiredTags retains newest N releases plus currentTag and ignores unrelated prefixes", () => {
  const existing = [
    "desktop-v0.1.39-b14",
    "desktop-v0.1.39-b16",
    "desktop-v0.1.52-b17",
    "desktop-v0.1.58-b18",
    "desktop-v0.1.60-b20",
    "misc-folder",
  ];
  assert.deepEqual(selectExpiredTags(existing, "desktop-v0.1.60-b20", 3), [
    "desktop-v0.1.39-b14",
    "desktop-v0.1.39-b16",
  ]);
  // Never prune the tag currently being synced even if older than newer tags in the bucket.
  assert.equal(
    selectExpiredTags(existing, "desktop-v0.1.39-b14", 2).includes("desktop-v0.1.39-b14"),
    false,
  );
});

test("isR2Configured and r2EndpointUrl validate configuration", () => {
  assert.equal(isR2Configured({}), false);
  assert.equal(
    isR2Configured({
      R2_ACCOUNT_ID: "abcdef0123456789abcdef0123456789",
      R2_BUCKET: "pi-downloads",
      R2_ACCESS_KEY_ID: "key",
      R2_SECRET_ACCESS_KEY: "secret",
    }),
    true,
  );
  assert.equal(
    r2EndpointUrl("abcdef0123456789abcdef0123456789"),
    "https://abcdef0123456789abcdef0123456789.r2.cloudflarestorage.com",
  );
  assert.throws(() => r2EndpointUrl("bad/account"));
});

test("contentMetadataFor sets attachment disposition on installers and inline types on manifests", () => {
  assert.deepEqual(contentMetadataFor("desktop-release.json"), {
    contentType: "application/json; charset=utf-8",
    attachment: false,
  });
  assert.deepEqual(contentMetadataFor("SHA256SUMS"), {
    contentType: "text/plain; charset=utf-8",
    attachment: false,
  });
  assert.equal(contentMetadataFor("pi-0.1.60-desktop.20-mac-arm64.dmg").attachment, true);
  assert.equal(contentMetadataFor("pi-0.1.60-desktop.20-win-x64.exe").attachment, true);
});

test("syncReleaseToR2 uploads versioned assets before latest pointers and prunes expired tags", async () => {
  const { dir } = await makeFixtureDir();
  const awsCalls = [];
  try {
    const receipt = await syncReleaseToR2({
      directory: dir,
      accountId: "abcdef0123456789abcdef0123456789",
      bucket: "pi-downloads",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      publicBaseUrl: "https://dl.emath.top/",
      keepReleases: 2,
      runAws: (args) => {
        awsCalls.push(args);
        if (args[0] === "s3api" && args[1] === "list-objects-v2") {
          return JSON.stringify({
            CommonPrefixes: [
              { Prefix: "releases/desktop-v0.1.52-b17/" },
              { Prefix: "releases/desktop-v0.1.58-b18/" },
              { Prefix: "releases/desktop-v0.1.60-b20/" },
            ],
          });
        }
        return "";
      },
    });

    assert.equal(receipt.tag, "desktop-v0.1.60-b20");
    assert.equal(receipt.latestManifestUrl, "https://dl.emath.top/latest/desktop-release.json");
    assert.equal(receipt.uploadedCount, 9);
    assert.deepEqual(receipt.prunedTags, ["desktop-v0.1.52-b17"]);

    const cpTargets = awsCalls.filter((args) => args[0] === "s3" && args[1] === "cp").map((args) => args[3]);
    const lastReleaseIndex = cpTargets.findLastIndex((target) => target.includes("/releases/desktop-v0.1.60-b20/"));
    const firstLatestIndex = cpTargets.findIndex((target) => target.includes("/latest/"));
    assert.ok(lastReleaseIndex >= 0 && firstLatestIndex > lastReleaseIndex, "immutable release objects must upload before latest/*");

    const rmCalls = awsCalls.filter((args) => args[0] === "s3" && args[1] === "rm");
    assert.equal(rmCalls.length, 1);
    assert.equal(rmCalls[0][2], "s3://pi-downloads/releases/desktop-v0.1.52-b17/");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncReleaseToR2 rejects tampered assets before uploading anything", async () => {
  const { dir, manifest } = await makeFixtureDir();
  const awsCalls = [];
  try {
    await writeFile(join(dir, manifest.assets[0].name), "tampered-bytes");
    await assert.rejects(
      syncReleaseToR2({
        directory: dir,
        accountId: "abcdef0123456789abcdef0123456789",
        bucket: "pi-downloads",
        accessKeyId: "test-key",
        secretAccessKey: "test-secret",
        runAws: (args) => {
          awsCalls.push(args);
          return "";
        },
      }),
      /asset (size|sha256) mismatch/,
    );
    assert.equal(awsCalls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncReleaseToR2 does not downgrade latest/* when backfilling an older tag", async () => {
  const { dir } = await makeFixtureDir({ tag: "desktop-v0.1.58-b18", version: "0.1.58", build: 18 });
  const awsCalls = [];
  try {
    const receipt = await syncReleaseToR2({
      directory: dir,
      accountId: "abcdef0123456789abcdef0123456789",
      bucket: "pi-downloads",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      runAws: (args) => {
        awsCalls.push(args);
        if (args[0] === "s3api" && args[1] === "list-objects-v2") {
          return JSON.stringify({
            CommonPrefixes: [
              { Prefix: "releases/desktop-v0.1.58-b18/" },
              { Prefix: "releases/desktop-v0.1.60-b20/" },
            ],
          });
        }
        return "";
      },
    });
    assert.equal(receipt.updatedLatest, false);
    const cpTargets = awsCalls.filter((args) => args[0] === "s3" && args[1] === "cp").map((args) => args[3]);
    assert.equal(cpTargets.some((target) => target.includes("/latest/")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveLatestDesktopTag picks the highest published non-draft desktop tag", () => {
  const tag = resolveLatestDesktopTag("chengzhiyi/pi-webapp", () =>
    JSON.stringify([
      { tag_name: "desktop-v0.1.61-b21", draft: true },
      { tag_name: "v0.1.60", draft: false },
      { tag_name: "desktop-v0.1.58-b18", draft: false },
      { tag_name: "desktop-v0.1.60-b20", draft: false },
    ]),
  );
  assert.equal(tag, "desktop-v0.1.60-b20");
});
