import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compareVersions, isAlphaVersion, isStableVersion } from "../../shared/release/release-version.mjs";
import {
  DEFAULT_RELEASE_STATE_PATH,
  fetchDistTags,
  fetchPublishedFingerprints,
  isValidFingerprint,
  readRecordedFingerprints,
} from "./npm-dist-tags.mjs";
import { computeNpmRuntimeFingerprint } from "./package-fingerprint.mjs";
import { releaseChannel } from "./release-plan.mjs";

function pickHighestCandidate(candidates) {
  let best = null;
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.version !== "string") continue;
    if (!isStableVersion(candidate.version) && !isAlphaVersion(candidate.version)) continue;
    if (!best) {
      best = candidate;
      continue;
    }
    const cmp = compareVersions(candidate.version, best.version);
    if (cmp > 0 || (cmp === 0 && !best.fingerprint && candidate.fingerprint)) {
      best = candidate;
    }
  }
  return best;
}

function addTagCandidates(candidates, tagVersion, registryEntry, recordedEntry) {
  if (typeof tagVersion === "string" && (isStableVersion(tagVersion) || isAlphaVersion(tagVersion))) {
    const matchedFp =
      registryEntry && registryEntry.version === tagVersion && isValidFingerprint(registryEntry.fingerprint)
        ? registryEntry.fingerprint
        : null;
    candidates.push({ version: tagVersion, fingerprint: matchedFp });
  }
  if (registryEntry && isValidFingerprint(registryEntry.fingerprint)) {
    candidates.push({ version: registryEntry.version, fingerprint: registryEntry.fingerprint });
  }
  if (recordedEntry && isValidFingerprint(recordedEntry.fingerprint)) {
    candidates.push({ version: recordedEntry.version, fingerprint: recordedEntry.fingerprint });
  }
}

/**
 * Decide whether the current runtime fingerprint warrants a new npm publish on `channel`.
 * - `stable` compares strictly against `latest` (so promoting an already-published alpha still publishes latest).
 * - `alpha` compares against the effective preview target (`max(latest, alpha)`), so post-promotion
 *   unchanged alpha skips, while reverting alpha back to latest after a newer alpha still publishes.
 */
export function shouldPublishNpm({
  channel,
  currentFingerprint,
  distTags = {},
  registryFingerprints = {},
  recordedFingerprints = {},
  force = false,
}) {
  if (channel !== "stable" && channel !== "alpha") {
    throw new Error("Release channel must be stable or alpha");
  }
  if (!isValidFingerprint(currentFingerprint)) {
    throw new Error(`Invalid runtime fingerprint: ${currentFingerprint}`);
  }

  const candidates = [];
  addTagCandidates(candidates, distTags?.latest, registryFingerprints?.latest, recordedFingerprints?.latest);
  if (channel === "alpha") {
    addTagCandidates(candidates, distTags?.alpha, registryFingerprints?.alpha, recordedFingerprints?.alpha);
  }
  const baseline = pickHighestCandidate(candidates);
  const baselineVersion = baseline?.version ?? null;
  const baselineFingerprint = baseline?.fingerprint ?? null;

  if (force) {
    return { publish: true, reason: "forced", baselineVersion, baselineFingerprint };
  }
  if (!baselineFingerprint) {
    return { publish: true, reason: "no-baseline-fingerprint", baselineVersion, baselineFingerprint };
  }
  if (baselineFingerprint === currentFingerprint) {
    return {
      publish: false,
      reason: channel === "alpha" ? "unchanged-alpha" : "unchanged-latest",
      baselineVersion,
      baselineFingerprint,
    };
  }
  return { publish: true, reason: "changed", baselineVersion, baselineFingerprint };
}

function parseCliArgs(argv) {
  const options = {
    channel: undefined,
    force: process.env.PI_RELEASE_FORCE === "true",
    statePath: process.env.PI_RELEASE_STATE_PATH || DEFAULT_RELEASE_STATE_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--channel" && argv[i + 1]) options.channel = argv[++i];
    else if (token === "--force") options.force = true;
    else if (token === "--state-path" && argv[i + 1]) options.statePath = argv[++i];
    else throw new Error(`Unknown argument: ${token}`);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cli = parseCliArgs(process.argv.slice(2));
  const channel = cli.channel ?? releaseChannel(process.env.GITHUB_REF);
  const pkg = JSON.parse(await readFile(resolve("package.json"), "utf8"));
  const { fingerprint } = await computeNpmRuntimeFingerprint(process.cwd());
  const distTags = fetchDistTags(pkg.name);
  const registryFingerprints = fetchPublishedFingerprints(pkg.name, distTags);
  const recordedFingerprints = readRecordedFingerprints(cli.statePath);
  const decision = shouldPublishNpm({
    channel,
    currentFingerprint: fingerprint,
    distTags,
    registryFingerprints,
    recordedFingerprints,
    force: cli.force,
  });

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      [
        `publish=${decision.publish}`,
        `reason=${decision.reason}`,
        `fingerprint=${fingerprint}`,
        `baseline_version=${decision.baselineVersion ?? ""}`,
      ].join("\n") + "\n",
    );
  }

  if (decision.publish) {
    console.log(
      `npm publish eligible for ${channel} (${decision.reason}; fingerprint=${fingerprint.slice(0, 12)}, baseline=${decision.baselineVersion ?? "none"}).`,
    );
  } else {
    const message = `Runtime package fingerprint (${fingerprint.slice(0, 12)}) matches published ${decision.baselineVersion}; skipping npm ${channel} publish (${decision.reason}).`;
    console.log(`::notice::${message}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `### npm publish skipped (${decision.reason})\n\n${message}\n`,
      );
    }
  }
}
