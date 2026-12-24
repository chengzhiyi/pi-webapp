import { compareVersions, isAlphaVersion, isStableVersion, parseVersion } from "../../shared/release/release-version.mjs";

function nextPatch(coreVersion) {
  const parts = parseVersion(coreVersion).core;
  if (parts[2] === Number.MAX_SAFE_INTEGER) throw new Error("Patch version overflow");
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

function validVersions(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(v => typeof v === "string" && (isStableVersion(v) || isAlphaVersion(v)));
}

/** Repository version is the intended release base; npm tags and known versions allocate unused numbers. */
export function planRelease(sourceVersion, tags, channel, options = {}) {
  if (channel !== "stable" && channel !== "alpha") throw new Error("Release channel must be stable or alpha");
  if (!isStableVersion(tags.latest)) throw new Error("npm latest must be a stable version");
  if (!isStableVersion(sourceVersion) && !isAlphaVersion(sourceVersion)) throw new Error("Source version must be stable or alpha");
  const published = validVersions(options?.publishedVersions);
  const recorded = validVersions(options?.recordedVersions);
  const taken = new Set([...published, ...recorded]);

  const source = parseVersion(sourceVersion).core.join(".");
  let effectiveLatest = tags.latest;
  for (const version of taken) {
    if (isStableVersion(version) && compareVersions(version, effectiveLatest) > 0) {
      effectiveLatest = version;
    }
  }
  let base = compareVersions(source, effectiveLatest) > 0 ? source : nextPatch(effectiveLatest);
  if (channel === "stable") {
    while (taken.has(base)) base = nextPatch(base);
    return { version: base, tag: "latest", channel };
  }

  let sequence = 1;
  if (tags.alpha !== undefined) {
    if (!isAlphaVersion(tags.alpha)) throw new Error("npm alpha must be an alpha version");
    const alphaBase = parseVersion(tags.alpha).core.join(".");
    if (compareVersions(alphaBase, base) > 0) base = alphaBase;
    if (alphaBase === base) sequence = Number(tags.alpha.split(".").at(-1)) + 1;
  }
  for (const version of recorded) {
    if (!isAlphaVersion(version)) continue;
    const alphaBase = parseVersion(version).core.join(".");
    const alphaSeq = Number(version.split(".").at(-1));
    if (compareVersions(alphaBase, base) > 0) {
      base = alphaBase;
      sequence = alphaSeq + 1;
    } else if (alphaBase === base && alphaSeq >= sequence) {
      sequence = alphaSeq + 1;
    }
  }
  for (const version of taken) {
    if (!isAlphaVersion(version)) continue;
    const alphaBase = parseVersion(version).core.join(".");
    const alphaSeq = Number(version.split(".").at(-1));
    if (alphaBase === base && alphaSeq >= sequence) {
      sequence = alphaSeq + 1;
    }
  }
  if (!Number.isSafeInteger(sequence)) throw new Error("Alpha version overflow");
  return { version: `${base}-alpha.${sequence}`, tag: "alpha", channel };
}

/** Desktop bundles the next unreleased base, or reuses npm latest when runtime code is unchanged. */
export function planDesktopVersion(sourceVersion, tags, options = {}) {
  if (options?.runtimeChanged === false) {
    if (!isStableVersion(tags?.latest)) throw new Error("npm latest must be a stable version");
    if (!isStableVersion(sourceVersion) && !isAlphaVersion(sourceVersion)) {
      throw new Error("Source version must be stable or alpha");
    }
    const source = parseVersion(sourceVersion).core.join(".");
    return compareVersions(source, tags.latest) > 0 ? source : tags.latest;
  }
  return parseVersion(planRelease(sourceVersion, tags, "alpha").version).core.join(".");
}

/** A desktop build must never label its bundled backend older than npm latest. */
export function assertDesktopVersionCurrent(version, tags) {
  if (!isStableVersion(tags.latest)) throw new Error("npm latest must be a stable version");
  if (compareVersions(version, tags.latest) < 0)
    throw new Error(`package.json ${version} is older than npm latest ${tags.latest}; run npm run desktop:prepare-build`);
}

export function releaseChannel(ref) {
  if (ref === "refs/heads/main") return "stable";
  if (ref === "refs/heads/alpha") return "alpha";
  throw new Error("Publishing is only allowed from main or alpha");
}
