import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDesktopVersionCurrent, planDesktopVersion, planRelease, releaseChannel } from "../../scripts/release/release-plan.mjs";
import {
  isVersionVisibleInRegistry,
  readRecordedVersions,
  recordPublishedVersion,
  waitForPublishedVisibility,
} from "../../scripts/release/npm-dist-tags.mjs";

test("main publishes stable, alpha publishes preview, all other refs fail closed", () => {
  assert.equal(releaseChannel("refs/heads/main"), "stable");
  assert.equal(releaseChannel("refs/heads/alpha"), "alpha");
  for (const ref of [undefined, "refs/heads/feature/test", "refs/pull/1/merge", "refs/tags/v1.0.0"]) assert.throws(() => releaseChannel(ref));
});

test("alpha advances only its sequence, stable consumes the release base", () => {
  const tags = { latest: "0.1.29" };
  assert.deepEqual(planRelease("0.1.27", tags, "alpha"), { version: "0.1.30-alpha.1", tag: "alpha", channel: "alpha" });
  const alpha = { ...tags, alpha: "0.1.30-alpha.9" };
  assert.equal(planRelease("0.1.27", alpha, "alpha").version, "0.1.30-alpha.10");
  assert.equal(planRelease("0.1.27", alpha, "stable").version, "0.1.30");
  assert.equal(planRelease("0.1.30-alpha.10", alpha, "stable").version, "0.1.30");
  assert.equal(planRelease("0.1.27", { latest: "0.1.30", alpha: "0.1.30-alpha.10" }, "alpha").version, "0.1.31-alpha.1");
});

test("an explicit minor target and a stable hotfix do not move preview backwards", () => {
  const tags = { latest: "0.1.29", alpha: "0.2.0-alpha.4" };
  assert.equal(planRelease("0.2.0", tags, "alpha").version, "0.2.0-alpha.5");
  assert.equal(planRelease("0.2.0", tags, "stable").version, "0.2.0");
  assert.equal(planRelease("0.1.27", tags, "stable").version, "0.1.30");
  assert.equal(planRelease("0.1.27", { ...tags, latest: "0.1.30" }, "alpha").version, "0.2.0-alpha.5");
  assert.equal(planRelease("0.3.0", tags, "alpha").version, "0.3.0-alpha.1");
  assert.throws(() => planRelease("0.2.0", { latest: "0.1.29", alpha: "0.2.0-beta.1" }, "alpha"));
  assert.throws(() => planRelease("0.2.0", { latest: "0.2.0-alpha.1" }, "stable"));
  assert.throws(() => planRelease("0.2.0", tags, "typo"));
});

test("desktop bundles the next unreleased base without changing npm numbering", () => {
  const tags = { latest: "0.1.51", alpha: "0.1.52-alpha.7" };
  assert.equal(planDesktopVersion("0.1.39", tags), "0.1.52");
  assert.equal(planDesktopVersion("0.1.52", tags), "0.1.52");
  assert.equal(planDesktopVersion("0.2.0", tags), "0.2.0");
  assert.equal(planDesktopVersion("0.1.39", { latest: "0.1.52", alpha: "0.1.52-alpha.7" }), "0.1.53");
  assert.equal(planDesktopVersion("0.1.39", { latest: "0.1.51" }), "0.1.52");
  // Recording the desktop base in package.json leaves the next npm publishes where they were.
  assert.equal(planRelease("0.1.52", tags, "alpha").version, planRelease("0.1.39", tags, "alpha").version);
  assert.equal(planRelease("0.1.52", tags, "stable").version, planRelease("0.1.39", tags, "stable").version);
});

test("desktop builds refuse a bundled version older than npm latest", () => {
  const tags = { latest: "0.1.51", alpha: "0.1.52-alpha.7" };
  assert.throws(() => assertDesktopVersionCurrent("0.1.39", tags), /older than npm latest 0\.1\.51/);
  assert.doesNotThrow(() => assertDesktopVersionCurrent("0.1.51", tags));
  assert.doesNotThrow(() => assertDesktopVersionCurrent("0.1.52", tags));
  assert.throws(() => assertDesktopVersionCurrent("0.1.52", { latest: "0.1.52-alpha.1" }));
});

test("workflow validates both branches, pins release source, and never writes version commits", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.equal((workflow.match(/branches: \[main, alpha\]/g) ?? []).length, 2);
  assert.match(workflow, /github.event_name != 'pull_request'/);
  assert.match(workflow, /ref: \$\{\{ github.sha \}\}/);
  assert.doesNotMatch(workflow, /git push|git commit|contents: write/);
  const publish = await readFile(new URL("../../scripts/release/publish-verified-release.mjs", import.meta.url), "utf8");
  assert.match(publish, /"--tag", plan.tag/);
  assert.match(publish, /plan.sourceCommit !== process.env.GITHUB_SHA/);
  assert.match(publish, /sha256\(await readFile\(tarball\)\)/);
  assert.match(workflow, /actions\/cache\/restore@v6[\s\S]*path: \.ci\/release-state/);
  assert.match(workflow, /actions\/cache\/save@v6[\s\S]*path: \.ci\/release-state/);
  assert.ok(
    workflow.indexOf("Restore recent published-version floor") < workflow.indexOf("node scripts/release/prepare-release.mjs"),
    "published-version floor must restore before prepare-release runs",
  );
  assert.ok(
    workflow.indexOf("node scripts/release/publish-verified-release.mjs") < workflow.indexOf("Save published-version floor"),
    "published-version floor must save after publish-verified-release runs",
  );
});

test("planRelease avoids already-published and recently-submitted versions when npm dist-tags lag", () => {
  // Exact 381ms race: npm dist-tags still shows 0.1.69-alpha.15 while 0.1.70-alpha.1 was already published.
  const staleTags = { latest: "0.1.69", alpha: "0.1.69-alpha.15" };
  assert.equal(
    planRelease("0.1.68", staleTags, "alpha", { publishedVersions: ["0.1.69", "0.1.70-alpha.1"] }).version,
    "0.1.70-alpha.2",
  );
  // Even when both dist-tags and versions lag behind npm async processing, recordedVersions prevents E403.
  assert.equal(
    planRelease("0.1.68", staleTags, "alpha", { publishedVersions: ["0.1.69"], recordedVersions: ["0.1.70-alpha.1", "0.1.70-alpha.2"] }).version,
    "0.1.70-alpha.3",
  );
  // A recently published stable release not yet reflected in dist-tags.latest advances both stable and alpha bases.
  assert.equal(
    planRelease("0.1.68", { latest: "0.1.69" }, "stable", { recordedVersions: ["0.1.70"] }).version,
    "0.1.71",
  );
  assert.equal(
    planRelease("0.1.68", { latest: "0.1.69", alpha: "0.1.70-alpha.2" }, "alpha", { recordedVersions: ["0.1.70"] }).version,
    "0.1.71-alpha.1",
  );
  // A recorded higher-minor preview advances alpha even before dist-tags.alpha updates.
  assert.equal(
    planRelease("0.1.68", { latest: "0.1.69", alpha: "0.1.70-alpha.1" }, "alpha", { recordedVersions: ["0.2.0-alpha.4"] }).version,
    "0.2.0-alpha.5",
  );
  // Historical higher-minor prereleases in npm versions do not hijack an older base, while same-base collisions still skip.
  assert.equal(
    planRelease("0.1.68", staleTags, "alpha", { publishedVersions: ["0.1.70-alpha.1", "0.9.0-alpha.1"] }).version,
    "0.1.70-alpha.2",
  );
});

test("waitForPublishedVisibility polls through async npm indexing lag and transient errors without false failures", async () => {
  assert.equal(isVersionVisibleInRegistry({ distTags: { alpha: "0.1.69-alpha.15" }, versions: ["0.1.69"] }, "0.1.70-alpha.1", "alpha"), false);
  assert.equal(isVersionVisibleInRegistry({ distTags: { alpha: "0.1.70-alpha.1" }, versions: ["0.1.69"] }, "0.1.70-alpha.1", "alpha"), false);
  assert.equal(isVersionVisibleInRegistry({ distTags: { alpha: "0.1.70-alpha.1" }, versions: ["0.1.69", "0.1.70-alpha.1"] }, "0.1.70-alpha.1", "alpha"), true);
  assert.equal(isVersionVisibleInRegistry({ distTags: { alpha: "0.1.70-alpha.2" }, versions: ["0.1.70-alpha.1", "0.1.70-alpha.2"] }, "0.1.70-alpha.1", "alpha"), true);

  let polls = 0;
  const delays: number[] = [];
  const states = [
    () => { throw new Error("transient network blip"); },
    () => ({ distTags: { latest: "0.1.69", alpha: "0.1.69-alpha.15" }, versions: ["0.1.69"] }),
    () => ({ distTags: { latest: "0.1.69", alpha: "0.1.70-alpha.1" }, versions: ["0.1.69", "0.1.70-alpha.1"] }),
  ];
  const visible = await waitForPublishedVisibility({
    name: "pi-webapp",
    version: "0.1.70-alpha.1",
    tag: "alpha",
    fetchState: () => states[polls++]!(),
    wait: async ms => { delays.push(ms); },
    attempts: 5,
    intervalMs: 250,
  });
  assert.deepEqual(visible, { visible: true, attempts: 3 });
  assert.deepEqual(delays, [250, 250]);

  const timedOut = await waitForPublishedVisibility({
    name: "pi-webapp",
    version: "0.1.70-alpha.2",
    tag: "alpha",
    fetchState: () => ({ distTags: { latest: "0.1.69", alpha: "0.1.70-alpha.1" }, versions: ["0.1.70-alpha.1"] }),
    wait: async () => {},
    attempts: 3,
    intervalMs: 10,
  });
  assert.deepEqual(timedOut, { visible: false, attempts: 3 });
});

test("recorded published-version floor deduplicates valid versions and tolerates missing or corrupt files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-release-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, ".ci", "release-state", "published.json");

  assert.deepEqual(readRecordedVersions(statePath), []);
  recordPublishedVersion(statePath, "0.1.70-alpha.1");
  recordPublishedVersion(statePath, "0.1.70-alpha.1");
  recordPublishedVersion(statePath, "0.1.70-alpha.2");
  assert.deepEqual(readRecordedVersions(statePath), ["0.1.70-alpha.1", "0.1.70-alpha.2"]);

  await writeFile(statePath, "{not valid json");
  assert.deepEqual(readRecordedVersions(statePath), []);
  await writeFile(statePath, JSON.stringify({ versions: ["0.1.70-alpha.3", "garbage", 42, "0.1.70"] }));
  assert.deepEqual(readRecordedVersions(statePath), ["0.1.70-alpha.3", "0.1.70"]);
});
