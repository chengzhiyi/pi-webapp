import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compareVersions, isStableVersion } from "../../shared/release/release-version.mjs";
import { resolveRemoteHead } from "../release/check-release-head.mjs";
import { fetchDistTags, isValidFingerprint } from "../release/npm-dist-tags.mjs";
import { computeDesktopShellFingerprint, isDesktopShellPath } from "../release/package-fingerprint.mjs";
import { compareDesktopTags, parseDesktopTag } from "./sync-desktop-r2.mjs";

const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export function parseLatestDesktopRelease(releases) {
  if (!Array.isArray(releases)) return null;
  const candidates = [];
  for (const item of releases) {
    if (!item || typeof item !== "object" || item.draft === true) continue;
    const parsed = parseDesktopTag(item.tag_name);
    if (!parsed) continue;
    const assets = Array.isArray(item.assets) ? item.assets : [];
    const manifestAsset = assets.find(asset => asset && asset.name === "desktop-release.json");
    candidates.push({
      tag: parsed.tag,
      version: `${parsed.major}.${parsed.minor}.${parsed.patch}`,
      build: parsed.build,
      manifestAssetUrl: typeof manifestAsset?.url === "string" ? manifestAsset.url : null,
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareDesktopTags(b.tag, a.tag));
  return candidates[0];
}

export function planAutoDesktopRelease({
  currentFingerprint,
  latestRelease = null,
  repoVersion,
  repoBuildNumber,
  npmLatest,
  changedFilesSinceLastTag = undefined,
  force = false,
}) {
  if (!isValidFingerprint(currentFingerprint)) {
    throw new Error(`Invalid desktop shell fingerprint: ${currentFingerprint}`);
  }
  if (!isStableVersion(npmLatest)) {
    throw new Error(`Invalid npm latest version: ${npmLatest}`);
  }
  if (!isStableVersion(repoVersion)) {
    throw new Error(`Invalid repository package version: ${repoVersion}`);
  }
  if (!Number.isSafeInteger(repoBuildNumber) || repoBuildNumber < 1) {
    throw new Error(`Invalid repository desktop build number: ${repoBuildNumber}`);
  }

  let shouldBuild = false;
  let reason = "unchanged-fingerprint";
  let matchedFiles = [];

  if (force) {
    shouldBuild = true;
    reason = "forced";
  } else if (!latestRelease) {
    shouldBuild = true;
    reason = "no-prior-release";
  } else if (isValidFingerprint(latestRelease.desktopShellFingerprint)) {
    if (latestRelease.desktopShellFingerprint === currentFingerprint) {
      shouldBuild = false;
      reason = "unchanged-fingerprint";
    } else {
      shouldBuild = true;
      reason = "fingerprint-changed";
    }
  } else {
    if (!Array.isArray(changedFilesSinceLastTag)) {
      throw new Error(
        `Cannot verify desktop shell changes since ${latestRelease.tag}: missing compare file list for bootstrap detection`,
      );
    }
    matchedFiles = [...new Set(changedFilesSinceLastTag.filter(file => isDesktopShellPath(file)))].sort();
    if (matchedFiles.length > 0) {
      shouldBuild = true;
      reason = "bootstrap-paths-changed";
    } else {
      shouldBuild = false;
      reason = "bootstrap-paths-unchanged";
    }
  }

  const latestTag = latestRelease?.tag ?? null;
  if (!shouldBuild) {
    return { shouldBuild: false, reason, latestTag, matchedFiles };
  }

  const version = compareVersions(repoVersion, npmLatest) > 0 ? repoVersion : npmLatest;
  const build = Math.max(latestRelease?.build ?? 0, Math.max(0, repoBuildNumber - 1)) + 1;
  const tag = `desktop-v${version}-b${build}`;
  return { shouldBuild: true, reason, version, build, tag, latestTag, matchedFiles };
}

export async function applyDesktopReleaseOverrides({ root = process.cwd(), version, build }) {
  assert.ok(isStableVersion(version), `Invalid desktop release version: ${version}`);
  assert.ok(Number.isSafeInteger(build) && build > 0, `Invalid desktop release build number: ${build}`);

  const pkgPath = join(root, "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  pkg.version = version;
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  const lockPath = join(root, "package-lock.json");
  try {
    const lock = JSON.parse(await readFile(lockPath, "utf8"));
    lock.version = version;
    if (lock.packages && typeof lock.packages === "object" && lock.packages[""] && typeof lock.packages[""] === "object") {
      lock.packages[""].version = version;
    }
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }

  const releasePath = join(root, "desktop", "release.json");
  const release = JSON.parse(await readFile(releasePath, "utf8"));
  release.buildNumber = build;
  await writeFile(releasePath, `${JSON.stringify(release, null, 2)}\n`);
}

export function buildFallbackReleaseNotes({ commits = [], version, build }) {
  const unique = [];
  const seen = new Set();
  for (const message of commits) {
    const firstLine = String(message ?? "").split(/\r?\n/)[0]?.trim() ?? "";
    if (!firstLine || seen.has(firstLine)) continue;
    seen.add(firstLine);
    unique.push(firstLine);
    if (unique.length >= 20) break;
  }
  if (unique.length === 0) {
    return `- Maintenance desktop shell update for pi ${version} (build ${build}).`;
  }
  return unique.map(line => `- ${line}`).join("\n");
}

function githubHeaders(token, accept = "application/vnd.github+json") {
  return {
    Accept: accept,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "pi-webapp-desktop-release-check",
  };
}

export async function fetchLatestDesktopRelease({
  repository,
  token = "",
  apiBase = "https://api.github.com",
  fetchImpl = fetch,
}) {
  assert.match(String(repository ?? ""), REPO_RE, `Invalid repository: ${repository}`);
  const base = apiBase.replace(/\/$/, "");
  const listResp = await fetchImpl(`${base}/repos/${repository}/releases?per_page=30`, {
    signal: AbortSignal.timeout(30_000),
    headers: githubHeaders(token),
  });
  if (!listResp.ok) {
    throw new Error(`Failed to fetch GitHub releases for ${repository}: HTTP ${listResp.status}`);
  }
  const latest = parseLatestDesktopRelease(await listResp.json());
  if (!latest) return null;

  let sourceCommit = null;
  let desktopShellFingerprint = null;

  if (latest.manifestAssetUrl) {
    const assetResp = await fetchImpl(latest.manifestAssetUrl, {
      signal: AbortSignal.timeout(30_000),
      headers: githubHeaders(token, "application/octet-stream"),
    });
    if (assetResp.ok) {
      const manifest = JSON.parse(await assetResp.text());
      if (typeof manifest?.sourceCommit === "string" && SHA_RE.test(manifest.sourceCommit)) {
        sourceCommit = manifest.sourceCommit.toLowerCase();
      }
      if (isValidFingerprint(manifest?.desktopShellFingerprint)) {
        desktopShellFingerprint = manifest.desktopShellFingerprint;
      }
    }
  }

  if (!sourceCommit) {
    const refResp = await fetchImpl(`${base}/repos/${repository}/git/ref/tags/${encodeURIComponent(latest.tag)}`, {
      signal: AbortSignal.timeout(30_000),
      headers: githubHeaders(token),
    });
    if (refResp.ok) {
      let obj = (await refResp.json())?.object;
      for (let depth = 0; obj?.type === "tag" && depth < 8; depth++) {
        const tagResp = await fetchImpl(`${base}/repos/${repository}/git/tags/${obj.sha}`, {
          signal: AbortSignal.timeout(30_000),
          headers: githubHeaders(token),
        });
        if (!tagResp.ok) break;
        obj = (await tagResp.json())?.object;
      }
      if (obj?.type === "commit" && SHA_RE.test(obj.sha)) {
        sourceCommit = obj.sha.toLowerCase();
      }
    }
  }

  return {
    tag: latest.tag,
    version: latest.version,
    build: latest.build,
    sourceCommit,
    desktopShellFingerprint,
  };
}

export async function fetchCompareSinceCommit({
  repository,
  baseCommit,
  headCommit,
  token = "",
  apiBase = "https://api.github.com",
  fetchImpl = fetch,
}) {
  assert.match(String(repository ?? ""), REPO_RE, `Invalid repository: ${repository}`);
  assert.match(String(baseCommit ?? ""), SHA_RE, `Invalid base commit SHA: ${baseCommit}`);
  assert.match(String(headCommit ?? ""), SHA_RE, `Invalid head commit SHA: ${headCommit}`);
  if (baseCommit.toLowerCase() === headCommit.toLowerCase()) {
    return { status: "identical", files: [], commits: [] };
  }
  const base = apiBase.replace(/\/$/, "");
  const resp = await fetchImpl(`${base}/repos/${repository}/compare/${baseCommit}...${headCommit}`, {
    signal: AbortSignal.timeout(30_000),
    headers: githubHeaders(token),
  });
  if (!resp.ok) {
    throw new Error(`Failed to compare ${baseCommit.slice(0, 7)}...${headCommit.slice(0, 7)}: HTTP ${resp.status}`);
  }
  const payload = await resp.json();
  const files = [];
  for (const entry of Array.isArray(payload?.files) ? payload.files : []) {
    if (typeof entry?.filename === "string" && entry.filename) files.push(entry.filename);
    if (typeof entry?.previous_filename === "string" && entry.previous_filename) files.push(entry.previous_filename);
  }
  const commits = [];
  for (const entry of Array.isArray(payload?.commits) ? payload.commits : []) {
    const message = entry?.commit?.message;
    if (typeof message === "string" && message.trim()) commits.push(message);
  }
  return { status: String(payload?.status ?? "unknown"), files, commits };
}

function parseCliArgs(argv) {
  const args = {
    applyIdentity: false,
    version: "",
    build: 0,
    event: process.env.GITHUB_EVENT_NAME || "workflow_dispatch",
    sourceCommit: process.env.DESKTOP_SOURCE_COMMIT || process.env.GITHUB_SHA || "",
    publishInput: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--apply-identity") args.applyIdentity = true;
    else if (token === "--version" && argv[i + 1]) args.version = argv[++i];
    else if (token === "--build" && argv[i + 1]) args.build = Number(argv[++i]);
    else if (token === "--event" && argv[i + 1]) args.event = argv[++i];
    else if (token === "--source-commit" && argv[i + 1]) args.sourceCommit = argv[++i];
    else if (token === "--publish" && argv[i + 1]) args.publishInput = argv[++i] === "true";
    else if (token === "--force") args.force = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

async function writeOutputs(pairs) {
  if (!process.env.GITHUB_OUTPUT) return;
  const text = Object.entries(pairs)
    .map(([key, value]) => `${key}=${value ?? ""}`)
    .join("\n");
  await appendFile(process.env.GITHUB_OUTPUT, `${text}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cli = parseCliArgs(process.argv.slice(2));
  const root = process.cwd();

  if (cli.applyIdentity) {
    await applyDesktopReleaseOverrides({ root, version: cli.version, build: cli.build });
    console.log(`Applied desktop release identity: pi ${cli.version} (build ${cli.build}).`);
    process.exit(0);
  }

  assert.match(cli.sourceCommit, SHA_RE, `Invalid source commit SHA: ${cli.sourceCommit}`);
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const release = JSON.parse(await readFile(join(root, "desktop/release.json"), "utf8"));
  const { fingerprint: shellFingerprint } = await computeDesktopShellFingerprint(root);

  if (cli.event === "push") {
    const tag = `desktop-v${pkg.version}-b${release.buildNumber}`;
    await writeOutputs({
      should_build: true,
      should_publish: true,
      override_identity: false,
      source_commit: cli.sourceCommit,
      release_version: pkg.version,
      release_build: release.buildNumber,
      release_tag: tag,
      shell_fingerprint: shellFingerprint,
      fallback_notes_b64: "",
    });
    console.log(`Tag-triggered desktop release: ${tag} (${cli.sourceCommit.slice(0, 7)}, shellFp=${shellFingerprint.slice(0, 12)}).`);
    process.exit(0);
  }

  if (cli.event === "workflow_run") {
    const head = resolveRemoteHead("refs/heads/main");
    if (head !== cli.sourceCommit.toLowerCase()) {
      const message = `Desktop release source ${cli.sourceCommit.slice(0, 7)} was superseded by newer main head ${head.slice(0, 7)}; skipping obsolete build.`;
      console.log(`::notice::${message}`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Desktop release skipped (superseded)\n\n${message}\n`);
      }
      await writeOutputs({
        should_build: false,
        should_publish: false,
        override_identity: false,
        source_commit: cli.sourceCommit,
        release_version: "",
        release_build: "",
        release_tag: "",
        shell_fingerprint: shellFingerprint,
        fallback_notes_b64: "",
      });
      process.exit(0);
    }
  }

  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
  const apiBase = process.env.GITHUB_API_URL || "https://api.github.com";
  const latestRelease = await fetchLatestDesktopRelease({ repository, token, apiBase });
  const tags = fetchDistTags(pkg.name);

  let compare = null;
  const needsBootstrapDiff = Boolean(latestRelease && !isValidFingerprint(latestRelease.desktopShellFingerprint));
  if (latestRelease?.sourceCommit && (needsBootstrapDiff || cli.event === "workflow_run" || cli.publishInput)) {
    compare = await fetchCompareSinceCommit({
      repository,
      baseCommit: latestRelease.sourceCommit,
      headCommit: cli.sourceCommit,
      token,
      apiBase,
    });
  }

  const plan = planAutoDesktopRelease({
    currentFingerprint: shellFingerprint,
    latestRelease,
    repoVersion: pkg.version,
    repoBuildNumber: release.buildNumber,
    npmLatest: tags.latest,
    changedFilesSinceLastTag: compare ? compare.files : null,
    force: cli.force || cli.event === "workflow_dispatch",
  });

  if (!plan.shouldBuild) {
    const message = `Desktop shell unchanged since ${plan.latestTag ?? "previous release"} (${plan.reason}; shellFp=${shellFingerprint.slice(0, 12)}); skipping 4-platform desktop build.`;
    console.log(`::notice::${message}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Desktop release skipped (${plan.reason})\n\n${message}\n`);
    }
    await writeOutputs({
      should_build: false,
      should_publish: false,
      override_identity: false,
      source_commit: cli.sourceCommit,
      release_version: "",
      release_build: "",
      release_tag: "",
      shell_fingerprint: shellFingerprint,
      fallback_notes_b64: "",
    });
    process.exit(0);
  }

  const shouldPublish = cli.event === "workflow_run" ? true : cli.publishInput;
  const overrideIdentity = plan.version !== pkg.version || plan.build !== release.buildNumber;
  const fallbackNotes = buildFallbackReleaseNotes({
    commits: compare?.commits ?? [],
    version: plan.version,
    build: plan.build,
  });
  const fallbackNotesB64 = Buffer.from(fallbackNotes, "utf8").toString("base64");

  await writeOutputs({
    should_build: true,
    should_publish: shouldPublish,
    override_identity: overrideIdentity,
    source_commit: cli.sourceCommit,
    release_version: plan.version,
    release_build: plan.build,
    release_tag: plan.tag,
    shell_fingerprint: shellFingerprint,
    fallback_notes_b64: fallbackNotesB64,
  });
  console.log(
    `Desktop release planned: ${plan.tag} (${plan.reason}; publish=${shouldPublish}, override=${overrideIdentity}, shellFp=${shellFingerprint.slice(0, 12)}).`,
  );
}
