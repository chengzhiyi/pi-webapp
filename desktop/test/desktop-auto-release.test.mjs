import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyDesktopReleaseOverrides,
  buildFallbackReleaseNotes,
  parseLatestDesktopRelease,
  planAutoDesktopRelease,
} from "../../scripts/desktop/check-desktop-release.mjs";
import { assembleRelease, prepareRelease, releaseIdentity, releaseTargets, verifyBundle } from "../../scripts/desktop/desktop-release.mjs";
import { releaseChangelog, resolveReleaseChangelog, versionAnchor } from "../../scripts/release/changelog.mjs";

const fp1 = "1".repeat(64);
const fp2 = "2".repeat(64);
const shaA = "a".repeat(40);
const shaB = "b".repeat(40);

test("planAutoDesktopRelease skips unchanged fingerprints and increments build on shell changes", () => {
  const unchanged = planAutoDesktopRelease({
    currentFingerprint: fp1,
    latestRelease: { tag: "desktop-v0.1.70-b22", version: "0.1.70", build: 22, sourceCommit: shaA, desktopShellFingerprint: fp1 },
    repoVersion: "0.1.68",
    repoBuildNumber: 22,
    npmLatest: "0.1.70",
  });
  assert.equal(unchanged.shouldBuild, false);
  assert.equal(unchanged.reason, "unchanged-fingerprint");

  const changed = planAutoDesktopRelease({
    currentFingerprint: fp2,
    latestRelease: { tag: "desktop-v0.1.70-b22", version: "0.1.70", build: 22, sourceCommit: shaA, desktopShellFingerprint: fp1 },
    repoVersion: "0.1.68",
    repoBuildNumber: 22,
    npmLatest: "0.1.70",
  });
  assert.equal(changed.shouldBuild, true);
  assert.equal(changed.reason, "fingerprint-changed");
  assert.equal(changed.version, "0.1.70");
  assert.equal(changed.build, 23);
  assert.equal(changed.tag, "desktop-v0.1.70-b23");

  // Respects an explicit higher repo buildNumber and higher repoVersion when manually prepared.
  const manualBump = planAutoDesktopRelease({
    currentFingerprint: fp2,
    latestRelease: { tag: "desktop-v0.1.70-b22", version: "0.1.70", build: 22, sourceCommit: shaA, desktopShellFingerprint: fp1 },
    repoVersion: "0.2.0",
    repoBuildNumber: 25,
    npmLatest: "0.1.70",
  });
  assert.equal(manualBump.version, "0.2.0");
  assert.equal(manualBump.build, 25);
  assert.equal(manualBump.tag, "desktop-v0.2.0-b25");

  // Forced manual dispatch builds even when shell fingerprint is unchanged.
  const forced = planAutoDesktopRelease({
    currentFingerprint: fp1,
    latestRelease: { tag: "desktop-v0.1.70-b22", version: "0.1.70", build: 22, sourceCommit: shaA, desktopShellFingerprint: fp1 },
    repoVersion: "0.1.68",
    repoBuildNumber: 22,
    npmLatest: "0.1.71",
    force: true,
  });
  assert.equal(forced.shouldBuild, true);
  assert.equal(forced.reason, "forced");
  assert.equal(forced.version, "0.1.71");
  assert.equal(forced.build, 23);
});

test("planAutoDesktopRelease uses desktop-shell path bootstrap fallback before first fingerprinted release and fails closed on missing diff", () => {
  const legacyRelease = { tag: "desktop-v0.1.68-b22", version: "0.1.68", build: 22, sourceCommit: shaA, desktopShellFingerprint: null };

  const backendOnly = planAutoDesktopRelease({
    currentFingerprint: fp2,
    latestRelease: legacyRelease,
    repoVersion: "0.1.68",
    repoBuildNumber: 22,
    npmLatest: "0.1.70",
    changedFilesSinceLastTag: ["src/server/index.ts", "web/src/App.tsx", "desktop/test/release.test.mjs", "website/en/changelog.md"],
  });
  assert.equal(backendOnly.shouldBuild, false);
  assert.equal(backendOnly.reason, "bootstrap-paths-unchanged");

  const shellTouched = planAutoDesktopRelease({
    currentFingerprint: fp2,
    latestRelease: legacyRelease,
    repoVersion: "0.1.68",
    repoBuildNumber: 22,
    npmLatest: "0.1.70",
    changedFilesSinceLastTag: ["src/server/index.ts", "desktop/src/app/window-state.mjs"],
  });
  assert.equal(shellTouched.shouldBuild, true);
  assert.equal(shellTouched.reason, "bootstrap-paths-changed");
  assert.equal(shellTouched.tag, "desktop-v0.1.70-b23");
  assert.deepEqual(shellTouched.matchedFiles, ["desktop/src/app/window-state.mjs"]);

  assert.throws(
    () =>
      planAutoDesktopRelease({
        currentFingerprint: fp2,
        latestRelease: legacyRelease,
        repoVersion: "0.1.68",
        repoBuildNumber: 22,
        npmLatest: "0.1.70",
        changedFilesSinceLastTag: null,
      }),
    /compare file list/,
  );
});

test("parseLatestDesktopRelease picks the highest non-draft desktop-v* release and applyDesktopReleaseOverrides updates manifests", async t => {
  const latest = parseLatestDesktopRelease([
    { tag_name: "desktop-v0.1.70-b24", draft: true, assets: [] },
    { tag_name: "v0.1.70", draft: false, assets: [] },
    {
      tag_name: "desktop-v0.1.68-b22",
      draft: false,
      assets: [{ name: "desktop-release.json", url: "https://api.github.com/assets/22" }],
    },
    {
      tag_name: "desktop-v0.1.64-b21",
      draft: false,
      assets: [{ name: "desktop-release.json", url: "https://api.github.com/assets/21" }],
    },
  ]);
  assert.deepEqual(latest, {
    tag: "desktop-v0.1.68-b22",
    version: "0.1.68",
    build: 22,
    manifestAssetUrl: "https://api.github.com/assets/22",
  });

  const root = await mkdtemp(join(tmpdir(), "pi-desktop-override-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "desktop"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.68" }, null, 2) + "\n");
  await writeFile(
    join(root, "package-lock.json"),
    JSON.stringify({ name: "pi-webapp", version: "0.1.68", packages: { "": { name: "pi-webapp", version: "0.1.68" } } }, null, 2) + "\n",
  );
  await writeFile(join(root, "desktop/release.json"), JSON.stringify({ productName: "pi", buildNumber: 22 }, null, 2) + "\n");

  await applyDesktopReleaseOverrides({ root, version: "0.1.70", build: 23 });
  assert.equal(JSON.parse(await readFile(join(root, "package.json"), "utf8")).version, "0.1.70");
  const updatedLock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
  assert.equal(updatedLock.version, "0.1.70");
  assert.equal(updatedLock.packages[""].version, "0.1.70");
  assert.equal(JSON.parse(await readFile(join(root, "desktop/release.json"), "utf8")).buildNumber, 23);

  const notes = buildFallbackReleaseNotes({
    commits: ["fix(desktop): macOS fullscreen sidebar toggle", "fix(desktop): macOS fullscreen sidebar toggle", "feat(desktop): auto-detect shell updates"],
    version: "0.1.70",
    build: 23,
  });
  assert.equal(notes, "- fix(desktop): macOS fullscreen sidebar toggle\n- feat(desktop): auto-detect shell updates");
});

test("resolveReleaseChangelog prefers {#build-N}, falls back to {#vX-Y-Z} or fallbackNotes, and fails when none exist", () => {
  const md = [
    "# Changelog",
    "",
    "## pi 0.1.70 · 2026-12-23 {#v0-1-70}",
    "",
    "- Version notes with [Link](./desktop).",
    "",
    "## Desktop build 22 · pi 0.1.68 · 2026-12-18 {#build-22}",
    "",
    "- Build 22 notes.",
  ].join("\n");

  assert.equal(versionAnchor("0.1.70"), "v0-1-70");
  assert.deepEqual(resolveReleaseChangelog(md, 22, { version: "0.1.70" }), {
    body: "- Build 22 notes.",
    anchor: "build-22",
  });
  assert.deepEqual(resolveReleaseChangelog(md, 23, { version: "0.1.70" }), {
    body: "- Version notes with [Link](https://pi.emath.top/desktop).",
    anchor: "v0-1-70",
  });
  assert.deepEqual(resolveReleaseChangelog(md, 23, { version: "0.1.71", fallbackNotes: "- Commit summary." }), {
    body: "- Commit summary.",
    anchor: null,
  });
  assert.throws(() => releaseChangelog(md, 23, { version: "0.1.71" }), /\{#build-23\}/);
});

test("assembleRelease and verifyBundle bind desktopShellFingerprint and version-section fallback notes", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-desktop-fp-bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["desktop", ".desktop/runtime", "artifacts/desktop", "desktop-release", "website/en"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
  const pkg = { version: "0.1.70", devDependencies: { "@earendil-works/pi-coding-agent": "1.3.0" } };
  const release = { productName: "pi", buildNumber: 23 };
  await writeFile(join(root, "package.json"), JSON.stringify(pkg));
  await writeFile(join(root, "desktop/release.json"), JSON.stringify(release));
  await writeFile(join(root, "website/en/changelog.md"), "## pi 0.1.70 · 2026-12-23 {#v0-1-70}\n\n- Auto desktop release notes.\n");

  const checks = [
    "native-name-menu-title-pi",
    "custom-app-icon-loads",
    "native-desktop-update-menu",
    "native-desktop-update-download",
    "native-pty",
    "shared-browser-backend",
    "confirmed-stop-reaps-pi",
    "installer-payload-launch",
  ];
  const incoming = join(root, "incoming");
  for (const target of releaseTargets) {
    const spec = releaseIdentity(pkg, release, target);
    await writeFile(
      join(root, ".desktop/runtime/build-info.json"),
      JSON.stringify({ version: pkg.version, platform: target.platform, arch: target.arch, nodeVersion: "22.23.3", piVersion: "1.3.0", nodeArchiveSha256: shaB.padEnd(64, "b") }),
    );
    await writeFile(
      join(root, "artifacts/desktop/smoke-result.json"),
      JSON.stringify({ packaged: true, platform: target.platform, arch: target.arch, version: pkg.version, desktopBuild: release.buildNumber, appName: "pi", piVersion: "1.3.0", installerPayload: true, errors: [], checks }),
    );
    await writeFile(join(root, "desktop-release", spec.filename), `installer ${target.id}`);
    await prepareRelease({
      root,
      output: join(incoming, `verified-desktop-${target.id}`),
      sourceCommit: shaA,
      repository: "chengzhiyi/pi-webapp",
      platform: target.platform,
      arch: target.arch,
      inspectSignature: async () => ({ type: "ad-hoc", verified: true }),
    });
  }

  const output = join(root, "bundle");
  const manifest = await assembleRelease({
    root,
    incoming,
    output,
    sourceCommit: shaA,
    repository: "chengzhiyi/pi-webapp",
    desktopShellFingerprint: fp2,
  });
  assert.equal(manifest.desktopShellFingerprint, fp2);
  const notes = await readFile(join(output, "release-notes.md"), "utf8");
  assert.match(notes, /Auto desktop release notes\./);
  assert.match(notes, /changelog#v0-1-70/);
  await verifyBundle({ root, directory: output, sourceCommit: shaA, repository: "chengzhiyi/pi-webapp", desktopShellFingerprint: fp2 });
  await assert.rejects(
    verifyBundle({ root, directory: output, sourceCommit: shaA, repository: "chengzhiyi/pi-webapp", desktopShellFingerprint: fp1 }),
    /desktopShellFingerprint/,
  );
});

test("desktop-release.yml triggers on-demand after CI and npm publish on main and rejects forks/PRs", async () => {
  const workflow = (await readFile(new URL("../../.github/workflows/desktop-release.yml", import.meta.url), "utf8")).replaceAll("\r\n", "\n");
  assert.match(workflow, /workflow_run:\n\s+workflows: \["CI and npm publish"\]\n\s+types: \[completed\]\n\s+branches: \[main\]/);
  assert.match(workflow, /head_repository\.full_name == github\.repository/);
  assert.match(workflow, /workflow_run\.event != 'pull_request'/);
  assert.match(workflow, /workflow_run\.conclusion == 'success'/);
  assert.match(workflow, /node scripts\/desktop\/check-desktop-release\.mjs/);
  assert.match(workflow, /if: needs\.detect\.outputs\.should_build == 'true'/);
  assert.match(workflow, /if: needs\.detect\.outputs\.should_publish == 'true'/);
});
