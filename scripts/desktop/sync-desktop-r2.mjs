import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, appendFile, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { signatureName } from "./desktop-release-update-signature.mjs";

const TAG_RE = /^desktop-v(\d+)\.(\d+)\.(\d+)-b(\d+)$/;
const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const DEFAULT_KEEP_RELEASES = 3;

export function parseDesktopTag(tag) {
  const match = TAG_RE.exec(String(tag ?? ""));
  if (!match) return null;
  return {
    tag: match[0],
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    build: Number(match[4]),
  };
}

export function compareDesktopTags(a, b) {
  const pa = parseDesktopTag(a);
  const pb = parseDesktopTag(b);
  if (!pa && !pb) return String(a).localeCompare(String(b));
  if (!pa) return -1;
  if (!pb) return 1;
  return (
    pa.major - pb.major ||
    pa.minor - pb.minor ||
    pa.patch - pb.patch ||
    pa.build - pb.build
  );
}

export function selectExpiredTags(existingTags, currentTag, keepReleases = DEFAULT_KEEP_RELEASES) {
  const keep = Math.max(1, Number.isFinite(keepReleases) ? Math.floor(keepReleases) : DEFAULT_KEEP_RELEASES);
  const valid = [...new Set([...existingTags, currentTag].filter((tag) => Boolean(parseDesktopTag(tag))))];
  valid.sort((a, b) => compareDesktopTags(b, a));
  const retained = new Set(valid.slice(0, keep));
  retained.add(currentTag);
  return existingTags.filter((tag) => Boolean(parseDesktopTag(tag)) && !retained.has(tag));
}

export function r2EndpointUrl(accountId) {
  assert.match(String(accountId ?? ""), /^[a-z0-9]{16,64}$/i, "invalid Cloudflare R2 account ID");
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

export function isR2Configured(env = process.env) {
  return Boolean(
    env.R2_ACCOUNT_ID?.trim() &&
      env.R2_BUCKET?.trim() &&
      env.R2_ACCESS_KEY_ID?.trim() &&
      env.R2_SECRET_ACCESS_KEY?.trim(),
  );
}

export function contentMetadataFor(filename) {
  if (filename === "desktop-release.json") {
    return { contentType: "application/json; charset=utf-8", attachment: false };
  }
  if (filename === "SHA256SUMS" || filename === signatureName) {
    return { contentType: "text/plain; charset=utf-8", attachment: false };
  }
  if (filename.endsWith(".dmg")) {
    return { contentType: "application/x-apple-diskimage", attachment: true };
  }
  if (filename.endsWith(".exe")) {
    return { contentType: "application/vnd.microsoft.portable-executable", attachment: true };
  }
  if (filename.endsWith(".zip")) {
    return { contentType: "application/zip", attachment: true };
  }
  return { contentType: "application/octet-stream", attachment: true };
}

async function sha256File(filepath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filepath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

async function fileExists(filepath) {
  try {
    await access(filepath);
    return true;
  } catch {
    return false;
  }
}

export async function validateSyncDirectory(directory) {
  const manifestPath = join(directory, "desktop-release.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.schemaVersion, 2, "desktop-release.json must be assembled schemaVersion 2");
  assert.ok(parseDesktopTag(manifest.tag), `invalid desktop release tag: ${manifest.tag}`);
  assert.ok(Array.isArray(manifest.assets) && manifest.assets.length > 0, "manifest has no release assets");

  for (const asset of manifest.assets) {
    assert.match(asset.name, SAFE_NAME_RE, `unsafe asset filename: ${asset.name}`);
    const filepath = join(directory, asset.name);
    const stat = await lstat(filepath);
    assert.equal(stat.isFile(), true, `missing release asset file: ${asset.name}`);
    assert.equal(stat.size, asset.bytes, `asset size mismatch: ${asset.name}`);
    const actualSha = await sha256File(filepath);
    assert.equal(actualSha, asset.sha256, `asset sha256 mismatch: ${asset.name}`);
  }

  const sumsPath = join(directory, "SHA256SUMS");
  assert.equal((await lstat(sumsPath)).isFile(), true, "missing SHA256SUMS");
  const sumsText = await readFile(sumsPath, "utf8");
  for (const asset of manifest.assets) {
    assert.ok(
      sumsText.includes(`${asset.sha256}  ${asset.name}`),
      `SHA256SUMS missing entry for ${asset.name}`,
    );
  }

  const hasSignature = await fileExists(join(directory, signatureName));
  return { manifest, hasSignature };
}

function defaultRunAws(args, credentials) {
  return execFileSync("aws", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_DEFAULT_REGION: "auto",
      AWS_EC2_METADATA_DISABLED: "true",
      // Cloudflare R2 rejects AWS CLI v2.23+ default CRC32 checksum headers on some operations.
      AWS_REQUEST_CHECKSUM_CALCULATION: "WHEN_REQUIRED",
      AWS_RESPONSE_CHECKSUM_VALIDATION: "WHEN_REQUIRED",
    },
  });
}

function defaultRunGh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function syncReleaseToR2({
  directory,
  accountId,
  bucket,
  accessKeyId,
  secretAccessKey,
  publicBaseUrl = "https://dl.emath.top",
  keepReleases = DEFAULT_KEEP_RELEASES,
  dryRun = false,
  runAws = defaultRunAws,
}) {
  assert.match(String(bucket ?? ""), /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "invalid R2 bucket name");
  const endpoint = r2EndpointUrl(accountId);
  const credentials = { accessKeyId, secretAccessKey };
  assert.ok(credentials.accessKeyId && credentials.secretAccessKey, "missing R2 API credentials");

  const { manifest, hasSignature } = await validateSyncDirectory(directory);
  const tag = manifest.tag;
  const releaseFiles = [
    ...manifest.assets.map((asset) => asset.name),
    "SHA256SUMS",
    "desktop-release.json",
    ...(hasSignature ? [signatureName] : []),
  ];
  const latestFiles = [
    "SHA256SUMS",
    "desktop-release.json",
    ...(hasSignature ? [signatureName] : []),
  ];

  const uploaded = [];
  const uploadOne = (localName, key, cacheControl) => {
    const meta = contentMetadataFor(localName);
    const args = [
      "s3",
      "cp",
      join(directory, localName),
      `s3://${bucket}/${key}`,
      "--endpoint-url",
      endpoint,
      "--cache-control",
      cacheControl,
      "--content-type",
      meta.contentType,
      "--no-progress",
      ...(meta.attachment ? ["--content-disposition", `attachment; filename="${localName}"`] : []),
    ];
    if (!dryRun) runAws(args, credentials);
    uploaded.push({ key, cacheControl, contentType: meta.contentType });
  };

  // 1. Upload immutable versioned release files first so latest/* never points at missing binaries.
  for (const name of releaseFiles) {
    uploadOne(name, `releases/${tag}/${name}`, "public, max-age=31536000, immutable");
  }

  // 2. Inspect existing release prefixes so latest/* only advances forward (never regresses to an older tag).
  let existingTags = [];
  if (!dryRun) {
    const raw = runAws(
      [
        "s3api",
        "list-objects-v2",
        "--bucket",
        bucket,
        "--prefix",
        "releases/",
        "--delimiter",
        "/",
        "--endpoint-url",
        endpoint,
        "--output",
        "json",
      ],
      credentials,
    );
    const parsed = raw?.trim() ? JSON.parse(raw) : {};
    existingTags = (parsed.CommonPrefixes ?? [])
      .map((entry) => String(entry.Prefix ?? "").replace(/^releases\//, "").replace(/\/$/, ""))
      .filter(Boolean);
  }

  const highestExisting = existingTags
    .filter((entry) => Boolean(parseDesktopTag(entry)))
    .sort((a, b) => compareDesktopTags(b, a))[0];
  const updatedLatest = !highestExisting || compareDesktopTags(tag, highestExisting) >= 0;

  // 3. Atomically refresh mutable latest/* pointers only when this tag is the newest release.
  if (updatedLatest) {
    for (const name of latestFiles) {
      uploadOne(name, `latest/${name}`, "public, max-age=60, stale-while-revalidate=300");
    }
  }

  // 4. Prune older release prefixes to stay safely within Cloudflare R2's 10 GB free storage tier.
  const prunedTags = selectExpiredTags(existingTags, tag, keepReleases);
  for (const expired of prunedTags) {
    if (!dryRun) {
      runAws(
        [
          "s3",
          "rm",
          `s3://${bucket}/releases/${expired}/`,
          "--recursive",
          "--endpoint-url",
          endpoint,
          "--no-progress",
        ],
        credentials,
      );
    }
  }

  const normalizedBase = String(publicBaseUrl).replace(/\/+$/, "");
  return {
    tag,
    version: manifest.version,
    build: manifest.build,
    bucket,
    dryRun,
    updatedLatest,
    latestManifestUrl: `${normalizedBase}/latest/desktop-release.json`,
    latestChecksumsUrl: `${normalizedBase}/latest/SHA256SUMS`,
    releasePrefixUrl: `${normalizedBase}/releases/${tag}/`,
    uploadedCount: uploaded.length,
    prunedTags,
  };
}

export function resolveLatestDesktopTag(repository, runGh = defaultRunGh) {
  const releases = JSON.parse(runGh(["api", `repos/${repository}/releases?per_page=20`]));
  const tags = (Array.isArray(releases) ? releases : [])
    .filter((release) => !release.draft && parseDesktopTag(release.tag_name))
    .map((release) => release.tag_name);
  tags.sort((a, b) => compareDesktopTags(b, a));
  assert.ok(tags.length > 0, `no published desktop-v* release found in ${repository}`);
  return tags[0];
}

export async function syncFromGitHubRelease({
  repository,
  tag,
  accountId,
  bucket,
  accessKeyId,
  secretAccessKey,
  publicBaseUrl,
  keepReleases,
  dryRun = false,
  runGh = defaultRunGh,
  runAws = defaultRunAws,
}) {
  const resolvedTag = tag || resolveLatestDesktopTag(repository, runGh);
  assert.ok(parseDesktopTag(resolvedTag), `invalid desktop release tag: ${resolvedTag}`);
  const temporary = await mkdtemp(join(tmpdir(), "pi-r2-backfill-"));
  try {
    runGh(["release", "download", resolvedTag, "--repo", repository, "--dir", temporary]);
    return await syncReleaseToR2({
      directory: temporary,
      accountId,
      bucket,
      accessKeyId,
      secretAccessKey,
      publicBaseUrl,
      keepReleases,
      dryRun,
      runAws,
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const args = { directory: ".desktop/release-assets", fromGitHubTag: "", fromGitHubLatest: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--dir" && argv[i + 1]) args.directory = argv[++i];
    else if (token === "--from-github-tag" && argv[i + 1]) args.fromGitHubTag = argv[++i];
    else if (token === "--from-github-latest") args.fromGitHubLatest = true;
    else if (token === "--dry-run") args.dryRun = true;
    else if (token === "--keep" && argv[i + 1]) args.keepReleases = Number(argv[++i]);
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (!isR2Configured(process.env)) {
    console.log(JSON.stringify({ skipped: true, reason: "R2 secrets not configured" }));
    process.exit(0);
  }
  const common = {
    accountId: process.env.R2_ACCOUNT_ID.trim(),
    bucket: process.env.R2_BUCKET.trim(),
    accessKeyId: process.env.R2_ACCESS_KEY_ID.trim(),
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY.trim(),
    publicBaseUrl: process.env.R2_PUBLIC_BASE_URL?.trim() || "https://dl.emath.top",
    keepReleases: cli.keepReleases ?? (process.env.R2_KEEP_RELEASES ? Number(process.env.R2_KEEP_RELEASES) : DEFAULT_KEEP_RELEASES),
    dryRun: cli.dryRun,
  };
  const receipt =
    cli.fromGitHubTag || cli.fromGitHubLatest
      ? await syncFromGitHubRelease({
          ...common,
          repository: process.env.GITHUB_REPOSITORY || "chengzhiyi/pi-webapp",
          tag: cli.fromGitHubTag || undefined,
        })
      : await syncReleaseToR2({ ...common, directory: resolve(cli.directory) });

  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `## Cloudflare R2 desktop mirror synced\n\n- Tag: \`${receipt.tag}\`\n- Latest manifest: ${receipt.latestManifestUrl}\n- Uploaded objects: ${receipt.uploadedCount}\n- Pruned releases: ${receipt.prunedTags.length ? receipt.prunedTags.join(", ") : "none"}\n`,
    );
  }
  console.log(JSON.stringify(receipt));
}
