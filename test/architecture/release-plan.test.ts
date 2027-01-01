import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkReleaseHead, isDocsOnlyPath, parseLsRemoteHead } from "../../scripts/release/check-release-head.mjs";
import { shouldPublishNpm } from "../../scripts/release/check-npm-publish.mjs";
import { assertDesktopVersionCurrent, planDesktopVersion, planRelease, releaseChannel } from "../../scripts/release/release-plan.mjs";
import {
  isVersionVisibleInRegistry,
  readRecordedFingerprints,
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
  // When runtime code matches npm latest, desktop reuses latest instead of wasting a patch version.
  assert.equal(planDesktopVersion("0.1.39", tags, { runtimeChanged: false }), "0.1.51");
  assert.equal(planDesktopVersion("0.2.0", tags, { runtimeChanged: false }), "0.2.0");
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

  const fpA = "a".repeat(64);
  const fpB = "b".repeat(64);
  const fpC = "c".repeat(64);
  recordPublishedVersion(statePath, "0.1.71-alpha.1", { channel: "alpha", fingerprint: fpA });
  recordPublishedVersion(statePath, "0.1.71-alpha.2", { channel: "alpha", fingerprint: fpB });
  recordPublishedVersion(statePath, "0.1.71", { channel: "stable", fingerprint: fpC });
  assert.deepEqual(readRecordedFingerprints(statePath), {
    alpha: { version: "0.1.71-alpha.2", fingerprint: fpB },
    latest: { version: "0.1.71", fingerprint: fpC },
  });
});

test("shouldPublishNpm skips unchanged fingerprints, publishes promotions and alpha reverts, and supports force", () => {
  const f1 = "1".repeat(64);
  const f2 = "2".repeat(64);
  const f3 = "3".repeat(64);

  // Stable unchanged -> skip.
  const stableSame = shouldPublishNpm({
    channel: "stable",
    currentFingerprint: f2,
    distTags: { latest: "0.1.70", alpha: "0.1.70-alpha.12" },
    registryFingerprints: { latest: { version: "0.1.70", fingerprint: f2 }, alpha: { version: "0.1.70-alpha.12", fingerprint: f2 } },
  });
  assert.equal(stableSame.publish, false);
  assert.equal(stableSame.reason, "unchanged-latest");

  // Promoting alpha (f2) to stable while latest is still f1 -> MUST publish.
  const promote = shouldPublishNpm({
    channel: "stable",
    currentFingerprint: f2,
    distTags: { latest: "0.1.69", alpha: "0.1.70-alpha.1" },
    registryFingerprints: { latest: { version: "0.1.69", fingerprint: f1 }, alpha: { version: "0.1.70-alpha.1", fingerprint: f2 } },
  });
  assert.equal(promote.publish, true);
  assert.equal(promote.reason, "changed");

  // Post-promotion alpha still matching newer latest (f2) -> skip.
  const alphaAfterPromote = shouldPublishNpm({
    channel: "alpha",
    currentFingerprint: f2,
    distTags: { latest: "0.1.70", alpha: "0.1.70-alpha.12" },
    registryFingerprints: { latest: { version: "0.1.70", fingerprint: f2 }, alpha: { version: "0.1.70-alpha.12", fingerprint: f1 } },
  });
  assert.equal(alphaAfterPromote.publish, false);
  assert.equal(alphaAfterPromote.reason, "unchanged-alpha");

  // Alpha revert back to latest's fingerprint (f2) after publishing newer alpha (f3) -> MUST publish.
  const alphaRevert = shouldPublishNpm({
    channel: "alpha",
    currentFingerprint: f2,
    distTags: { latest: "0.1.70", alpha: "0.1.71-alpha.1" },
    registryFingerprints: { latest: { version: "0.1.70", fingerprint: f2 }, alpha: { version: "0.1.71-alpha.1", fingerprint: f3 } },
  });
  assert.equal(alphaRevert.publish, true);
  assert.equal(alphaRevert.reason, "changed");

  // Recorded state guards against npm indexing lag on alpha.
  const lagProtected = shouldPublishNpm({
    channel: "alpha",
    currentFingerprint: f3,
    distTags: { latest: "0.1.70", alpha: "0.1.70-alpha.12" },
    registryFingerprints: { latest: { version: "0.1.70", fingerprint: f2 }, alpha: { version: "0.1.70-alpha.12", fingerprint: f2 } },
    recordedFingerprints: { alpha: { version: "0.1.71-alpha.1", fingerprint: f3 } },
  });
  assert.equal(lagProtected.publish, false);
  assert.equal(lagProtected.reason, "unchanged-alpha");

  // Cold start without piRelease metadata on registry publishes to establish baseline.
  const coldStart = shouldPublishNpm({
    channel: "stable",
    currentFingerprint: f2,
    distTags: { latest: "0.1.69" },
    registryFingerprints: { latest: null, alpha: null },
  });
  assert.equal(coldStart.publish, true);
  assert.equal(coldStart.reason, "no-baseline-fingerprint");

  // Force flag overrides unchanged fingerprint.
  const forced = shouldPublishNpm({
    channel: "stable",
    currentFingerprint: f2,
    distTags: { latest: "0.1.70" },
    registryFingerprints: { latest: { version: "0.1.70", fingerprint: f2 }, alpha: null },
    force: true,
  });
  assert.equal(forced.publish, true);
  assert.equal(forced.reason, "forced");
});

test("checkReleaseHead skips cleanly only when superseded by a fast-forward code commit and fails closed otherwise", async () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);

  assert.equal(isDocsOnlyPath("docs/guide.md"), true);
  assert.equal(isDocsOnlyPath("website/index.md"), true);
  assert.equal(isDocsOnlyPath(".github/workflows/docs.yml"), true);
  assert.equal(isDocsOnlyPath(".github/workflows/ci.yml"), false);
  assert.equal(isDocsOnlyPath("src/server/index.ts"), false);
  assert.equal(parseLsRemoteHead(`${shaA}\trefs/heads/alpha\n`), shaA);
  assert.equal(parseLsRemoteHead(`${shaA}\trefs/tags/alpha\n${shaB}\trefs/heads/alpha\n`, "refs/heads/alpha"), shaB);
  assert.throws(() => parseLsRemoteHead(`${shaA}\trefs/tags/alpha\n`, "refs/heads/alpha"), /Unable to find exact ref/);
  assert.throws(() => parseLsRemoteHead(`${shaA}\trefs/tags/alpha\n${shaB}\trefs/heads/alpha\n`), /Ambiguous multi-ref/);
  assert.throws(() => parseLsRemoteHead(""), /Unable to parse branch head SHA/);
  assert.throws(() => parseLsRemoteHead("not-a-sha\trefs/heads/alpha"), /Unable to parse branch head SHA/);

  // 1. Current branch head proceeds without calling GitHub API.
  const current = await checkReleaseHead({
    ref: "refs/heads/alpha",
    sourceCommit: shaA,
    resolveHead: () => shaA,
    fetchImpl: () => {
      throw new Error("should not call compare API when head matches sourceCommit");
    },
  });
  assert.equal(current.decision, "publish");
  assert.equal(current.head, shaA);

  // 2. Fast-forward newer code commit (or mixed docs + code) cleanly skips obsolete publish.
  const superseded = await checkReleaseHead({
    ref: "refs/heads/alpha",
    sourceCommit: shaA,
    repository: "chengzhiyi/pi-webapp",
    token: "test-token",
    resolveHead: () => shaB,
    fetchImpl: async url => {
      assert.equal(String(url), `https://api.github.com/repos/chengzhiyi/pi-webapp/compare/${shaA}...${shaB}`);
      return Response.json({
        status: "ahead",
        files: [{ filename: "docs/changelog.md" }, { filename: "src/server/app.ts" }],
      });
    },
  });
  assert.equal(superseded.decision, "skip-superseded");
  assert.equal(superseded.head, shaB);
  assert.deepEqual(superseded.codeFiles, ["src/server/app.ts"]);

  // 2b. Renaming a non-docs file into docs/ still touches code (previous_filename) and skips cleanly.
  const renamedCodeToDocs = await checkReleaseHead({
    ref: "refs/heads/alpha",
    sourceCommit: shaA,
    repository: "chengzhiyi/pi-webapp",
    token: "test-token",
    resolveHead: () => shaB,
    fetchImpl: async () =>
      Response.json({
        status: "ahead",
        files: [{ status: "renamed", filename: "docs/moved.md", previous_filename: "src/legacy.ts" }],
      }),
  });
  assert.equal(renamedCodeToDocs.decision, "skip-superseded");
  assert.deepEqual(renamedCodeToDocs.codeFiles, ["src/legacy.ts"]);

  // 3. Docs-only successor (ignored by push paths-ignore) must fail closed so code is never silently dropped.
  await assert.rejects(
    checkReleaseHead({
      ref: "refs/heads/alpha",
      sourceCommit: shaA,
      repository: "chengzhiyi/pi-webapp",
      token: "test-token",
      resolveHead: () => shaB,
      fetchImpl: async () =>
        Response.json({
          status: "ahead",
          files: [{ filename: "docs/desktop.md" }, { filename: "website/guide/index.md" }, { filename: ".github/workflows/docs.yml" }],
        }),
    }),
    /docs-ignored paths/,
  );

  // 4. Diverged/force-pushed branch, truncated docs-only compare, empty files, API failure, or missing auth fail closed.
  await assert.rejects(
    checkReleaseHead({
      ref: "refs/heads/alpha",
      sourceCommit: shaA,
      repository: "chengzhiyi/pi-webapp",
      token: "test-token",
      resolveHead: () => shaB,
      fetchImpl: async () => Response.json({ status: "diverged", files: [{ filename: "src/index.ts" }] }),
    }),
    /fast-forward ahead/,
  );
  await assert.rejects(
    checkReleaseHead({
      ref: "refs/heads/alpha",
      sourceCommit: shaA,
      repository: "chengzhiyi/pi-webapp",
      token: "test-token",
      resolveHead: () => shaB,
      fetchImpl: async () =>
        Response.json({
          status: "ahead",
          files: Array.from({ length: 300 }, (_, i) => ({ filename: `docs/page-${i}.md` })),
        }),
    }),
    /truncated/,
  );
  await assert.rejects(
    checkReleaseHead({
      ref: "refs/heads/alpha",
      sourceCommit: shaA,
      repository: "chengzhiyi/pi-webapp",
      token: "test-token",
      resolveHead: () => shaB,
      fetchImpl: async () => new Response("error", { status: 502 }),
    }),
    /HTTP 502/,
  );
  await assert.rejects(
    checkReleaseHead({
      ref: "refs/heads/alpha",
      sourceCommit: shaA,
      repository: "chengzhiyi/pi-webapp",
      token: "",
      resolveHead: () => shaB,
    }),
    /token is missing/,
  );
});

test("check-release-head CLI writes GITHUB_OUTPUT/summary for current vs superseded runs and fails on docs-only race", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-check-head-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "git"),
    `#!${process.execPath}\nconsole.log(process.env.PI_TEST_HEAD + "\\t" + process.env.GITHUB_REF);\n`,
  );
  await chmod(join(bin, "git"), 0o755);

  let comparePayload: unknown = { status: "ahead", files: [{ filename: "src/server/index.ts" }] };
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(comparePayload));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const script = fileURLToPath(new URL("../../scripts/release/check-release-head.mjs", import.meta.url));
  const shaA = "1".repeat(40);
  const shaB = "2".repeat(40);

  const runCli = async (head: string) => {
    const out = join(root, `out-${Math.random().toString(16).slice(2)}.txt`);
    const summary = join(root, `sum-${Math.random().toString(16).slice(2)}.md`);
    await writeFile(out, "");
    await writeFile(summary, "");
    const proc = await new Promise<{ status: number | null; stdout: string; stderr: string }>(resolveProc => {
      execFile(
        process.execPath,
        [script],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 10_000,
          env: {
            ...process.env,
            PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
            GITHUB_REF: "refs/heads/alpha",
            GITHUB_SHA: shaA,
            GITHUB_REPOSITORY: "chengzhiyi/pi-webapp",
            GITHUB_API_URL: apiBase,
            GH_TOKEN: "fixture-token",
            GITHUB_OUTPUT: out,
            GITHUB_STEP_SUMMARY: summary,
            PI_TEST_HEAD: head,
          },
        },
        (error, stdout, stderr) => {
          const status = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          resolveProc({ status, stdout, stderr });
        },
      );
    });
    return {
      proc,
      output: await readFile(out, "utf8"),
      summary: await readFile(summary, "utf8"),
    };
  };

  const current = await runCli(shaA);
  assert.equal(current.proc.status, 0, current.proc.stderr);
  assert.match(current.output, /publish=true/);
  assert.match(current.output, /status=publish/);

  const superseded = await runCli(shaB);
  assert.equal(superseded.proc.status, 0, superseded.proc.stderr);
  assert.match(superseded.output, /publish=false/);
  assert.match(superseded.output, /status=skip-superseded/);
  assert.match(superseded.proc.stdout, /::notice::/);
  assert.match(superseded.summary, /npm publish skipped \(superseded\)/);

  comparePayload = { status: "ahead", files: [{ filename: "docs/only.md" }] };
  const docsOnly = await runCli(shaB);
  assert.equal(docsOnly.proc.status, 1);
  assert.match(docsOnly.proc.stderr, /docs-ignored paths/);
});

test("CI disables hanging npm post-install hooks and guards superseded publish runs without poisoning cache", async () => {
  const workflow = (await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.match(workflow, /NPM_CONFIG_AUDIT: 'false'/);
  assert.match(workflow, /NPM_CONFIG_FUND: 'false'/);
  assert.match(workflow, /NPM_CONFIG_UPDATE_NOTIFIER: 'false'/);
  const publish = workflow.split("\n  publish:")[1]!;
  const preflightIdx = publish.indexOf("id: head_preflight");
  const npmCiIdx = publish.indexOf("run: npm ci");
  const finalHeadIdx = publish.indexOf("id: head_final");
  const publishScriptIdx = publish.indexOf("node scripts/release/publish-verified-release.mjs");
  const saveCacheIdx = publish.indexOf("Save published-version floor");
  assert.ok(preflightIdx > 0 && preflightIdx < npmCiIdx, "head_preflight must run before npm ci");
  assert.ok(finalHeadIdx > npmCiIdx && finalHeadIdx < publishScriptIdx, "head_final must run right before publish");
  assert.ok(publishScriptIdx < saveCacheIdx, "publish must precede cache save");
  assert.match(publish, /Save published-version floor\n\s+if: success\(\) && steps\.publish_release\.outcome == 'success'/);
  assert.match(workflow, /schedule:\n[\s\S]*cron: '17 18 \* \* \*'/);
  assert.match(workflow, /force_publish:/);
  assert.match(workflow, /publish_intent:/);
  assert.match(workflow, /node scripts\/release\/check-npm-publish\.mjs/);
  assert.match(publish, /id: fingerprint_preflight/);
  assert.match(workflow, /previous_filename/, "changes job must inspect previous_filename on renamed files");

  const desktopWorkflow = (await readFile(new URL("../../.github/workflows/desktop.yml", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.match(desktopWorkflow, /timeout-minutes:\s*\d+/);
  const prepareIdx = desktopWorkflow.indexOf("run: npm run desktop:prepare");
  const testDesktopIdx = desktopWorkflow.indexOf("run: npm run test:desktop");
  assert.ok(prepareIdx > 0 && testDesktopIdx > 0 && prepareIdx < testDesktopIdx, "desktop.yml must run desktop:prepare before test:desktop");

  const aurWorkflow = (await readFile(new URL("../../.github/workflows/aur.yml", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.match(aurWorkflow, /^permissions:\n\s+contents: read/m);
});

test("waitForPublishedVisibility guards non-positive/non-finite attempts and intervalMs safely", async () => {
  let checks = 0;
  const delays: number[] = [];
  const res = await waitForPublishedVisibility({
    name: "pi-webapp",
    version: "0.1.70-alpha.9",
    tag: "alpha",
    attempts: -3,
    intervalMs: -100,
    fetchState: () => {
      checks++;
      return { distTags: { alpha: "0.1.70-alpha.9" }, versions: ["0.1.70-alpha.9"] };
    },
    wait: async ms => {
      delays.push(ms);
    },
  });
  assert.deepEqual(res, { visible: true, attempts: 1 });
  assert.equal(checks, 1);
  assert.deepEqual(delays, []);
});
