import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { npmCommand } from "../../shared/network/npm-command.mjs";
import { compareVersions, isAlphaVersion, isStableVersion } from "../../shared/release/release-version.mjs";

export const DEFAULT_RELEASE_STATE_PATH = ".ci/release-state/published.json";
const MAX_RECORDED_VERSIONS = 50;
const FINGERPRINT_RE = /^[a-f0-9]{64}$/;

/** Read the registry's current dist-tags; npm shims differ on Windows, so call npm-cli.js directly. */
export function fetchDistTags(name) {
  const npm = npmCommand(["view", name, "dist-tags", "--json", "--prefer-online"]);
  const result = JSON.parse(execFileSync(npm.file, npm.args, { encoding: "utf8", timeout: 30_000 }));
  return Array.isArray(result) && result.length === 1 ? result[0] : result;
}

/** Parse `npm view <name> dist-tags versions --json` output into normalized `{ distTags, versions }`. */
export function parseReleaseStateJson(rawText) {
  const parsed = JSON.parse(rawText);
  const entry = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
  const rawTags = entry && typeof entry === "object" ? entry["dist-tags"] : null;
  const distTags = rawTags && typeof rawTags === "object" && !Array.isArray(rawTags) ? rawTags : {};
  const rawVersions = entry && typeof entry === "object" ? entry.versions : null;
  const versions = Array.isArray(rawVersions)
    ? rawVersions.filter(v => typeof v === "string")
    : typeof rawVersions === "string"
      ? [rawVersions]
      : [];
  return { distTags, versions };
}

/** Read both `dist-tags` and published `versions` from npm in a single online query. */
export function fetchReleaseState(name) {
  const npm = npmCommand(["view", name, "dist-tags", "versions", "--json", "--prefer-online"]);
  return parseReleaseStateJson(execFileSync(npm.file, npm.args, { encoding: "utf8", timeout: 30_000 }));
}

export function isValidFingerprint(value) {
  return typeof value === "string" && FINGERPRINT_RE.test(value);
}

/** Read `piRelease.fingerprint` from a specific published version on npm, or null when absent. */
export function fetchChannelFingerprint(name, version, { run = execFileSync } = {}) {
  if (!isValidReleaseVersion(version)) return null;
  const npm = npmCommand(["view", `${name}@${version}`, "piRelease", "--json", "--prefer-online"]);
  const raw = run(npm.file, npm.args, { encoding: "utf8", timeout: 30_000 }).trim();
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  const entry = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
  const fingerprint = entry && typeof entry === "object" ? entry.fingerprint : null;
  if (!isValidFingerprint(fingerprint)) return null;
  return { version, fingerprint };
}

/** Read published `piRelease` fingerprints for current `latest` and `alpha` dist-tags. */
export function fetchPublishedFingerprints(name, distTags, options = {}) {
  const latest = isStableVersion(distTags?.latest) ? fetchChannelFingerprint(name, distTags.latest, options) : null;
  const alpha = isAlphaVersion(distTags?.alpha) ? fetchChannelFingerprint(name, distTags.alpha, options) : null;
  return { latest, alpha };
}

export function isVersionVisibleInRegistry(state, version, tag) {
  if (!state || !Array.isArray(state.versions) || !state.versions.includes(version)) return false;
  const tagged = state.distTags?.[tag];
  if (typeof tagged !== "string") return false;
  try {
    return compareVersions(tagged, version) >= 0;
  } catch {
    return false;
  }
}

/**
 * Wait until npm's asynchronous publish ingestion exposes `version` in both
 * `versions` and `dist-tags[tag]`, so the next serialized publish job never reads stale tags.
 */
export async function waitForPublishedVisibility({
  name,
  version,
  tag,
  fetchState = fetchReleaseState,
  wait = delay,
  attempts = 60,
  intervalMs = 15_000,
}) {
  const totalAttempts = Number.isFinite(attempts) && attempts >= 1 ? Math.floor(attempts) : 1;
  const pollIntervalMs = Number.isFinite(intervalMs) && intervalMs >= 0 ? Math.floor(intervalMs) : 15_000;
  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    try {
      const state = await fetchState(name);
      if (isVersionVisibleInRegistry(state, version, tag)) {
        return { visible: true, attempts: attempt + 1 };
      }
    } catch {
      /* Tolerate transient registry blips during async indexing. */
    }
    if (attempt < totalAttempts - 1) await wait(pollIntervalMs);
  }
  return { visible: false, attempts: totalAttempts };
}

function isValidReleaseVersion(value) {
  return typeof value === "string" && (isStableVersion(value) || isAlphaVersion(value));
}

function normalizeRecordedFingerprints(raw) {
  const result = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result;
  for (const [tag, validateVersion] of [
    ["alpha", isAlphaVersion],
    ["latest", isStableVersion],
  ]) {
    const entry = raw[tag];
    if (entry && typeof entry === "object" && validateVersion(entry.version) && isValidFingerprint(entry.fingerprint)) {
      result[tag] = { version: entry.version, fingerprint: entry.fingerprint };
    }
  }
  return result;
}

export function readRecordedVersions(filePath = DEFAULT_RELEASE_STATE_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const list = Array.isArray(parsed?.versions) ? parsed.versions : [];
    const seen = new Set();
    const valid = [];
    for (const item of list) {
      if (isValidReleaseVersion(item) && !seen.has(item)) {
        seen.add(item);
        valid.push(item);
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export function readRecordedFingerprints(filePath = DEFAULT_RELEASE_STATE_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return normalizeRecordedFingerprints(parsed?.fingerprints);
  } catch {
    return {};
  }
}

export function recordPublishedVersion(filePath = DEFAULT_RELEASE_STATE_PATH, version, metadata = {}) {
  if (!isValidReleaseVersion(version)) throw new Error(`Invalid published version to record: ${version}`);
  const existing = readRecordedVersions(filePath);
  const next = existing.includes(version) ? existing : [...existing, version].slice(-MAX_RECORDED_VERSIONS);
  const fingerprints = readRecordedFingerprints(filePath);
  if (isValidFingerprint(metadata?.fingerprint)) {
    const tag = metadata.channel === "alpha" || isAlphaVersion(version) ? "alpha" : "latest";
    const previous = fingerprints[tag];
    if (!previous || compareVersions(version, previous.version) >= 0) {
      fingerprints[tag] = { version, fingerprint: metadata.fingerprint };
    }
  }
  const payload = Object.keys(fingerprints).length > 0 ? { versions: next, fingerprints } : { versions: next };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  return next;
}
