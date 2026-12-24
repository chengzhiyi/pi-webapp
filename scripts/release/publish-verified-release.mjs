import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { sha256 } from "../verify/package-artifacts.mjs";
import { verifyReleaseReceipt } from "./release-receipt.mjs";
import { releaseChannel } from "./release-plan.mjs";
import {
  DEFAULT_RELEASE_STATE_PATH,
  parseReleaseStateJson,
  recordPublishedVersion,
  waitForPublishedVisibility,
} from "./npm-dist-tags.mjs";
import { isAlphaVersion, isStableVersion } from "../../shared/release/release-version.mjs";

const manifest = JSON.parse(await readFile(".ci/release/pack.json", "utf8"));
if (manifest.length !== 1 || !/^[\w.-]+\.tgz$/.test(manifest[0]?.filename)) throw new Error("Invalid verified package filename");
const tarball = resolve(".ci/release", manifest[0].filename);
const verified = JSON.parse(await readFile(".ci/release/verified.json", "utf8"));
verifyReleaseReceipt(verified, manifest[0].filename, sha256(await readFile(tarball)));
const plan = JSON.parse(await readFile(".ci/release/plan.json", "utf8"));
const channel = releaseChannel(process.env.GITHUB_REF);
if (plan.channel !== channel || plan.sourceCommit !== process.env.GITHUB_SHA || plan.version !== manifest[0].version
    || plan.tag !== (channel === "alpha" ? "alpha" : "latest")
    || !(channel === "alpha" ? isAlphaVersion(plan.version) : isStableVersion(plan.version))) throw new Error("Release plan does not match the verified package and source branch");
// Verification jobs may finish out of order. Never let an older workflow
// publish old code with a higher version after a newer workflow has completed.
const head = execFileSync("git", ["ls-remote", "origin", process.env.GITHUB_REF], { encoding: "utf8", timeout: 30_000 }).trim().split(/\s+/)[0];
if (head !== plan.sourceCommit) throw new Error("Release source is no longer the branch head; publish the newer verified workflow instead");

execFileSync("npm", ["publish", tarball, "--tag", plan.tag, "--ignore-scripts"], { stdio: "inherit" });

// Persist the submitted version and runtime fingerprint immediately so subsequent publish jobs still skip it even if npm indexing lags.
const statePath = process.env.PI_RELEASE_STATE_PATH || DEFAULT_RELEASE_STATE_PATH;
recordPublishedVersion(statePath, plan.version, { channel: plan.channel, fingerprint: plan.fingerprint });

let packageName = typeof plan.name === "string" && plan.name ? plan.name : "";
if (!packageName) {
  try {
    const pkg = JSON.parse(await readFile("package.json", "utf8"));
    if (typeof pkg.name === "string" && pkg.name) packageName = pkg.name;
  } catch { /* fall through */ }
}
packageName ||= "pi-webapp";

const rawAttempts = Number(process.env.PI_RELEASE_VISIBILITY_ATTEMPTS);
const attempts = Number.isFinite(rawAttempts) && rawAttempts >= 1 ? Math.floor(rawAttempts) : 60;
const rawInterval = Number(process.env.PI_RELEASE_VISIBILITY_INTERVAL_MS);
const intervalMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? Math.floor(rawInterval) : 15_000;
const visibility = await waitForPublishedVisibility({
  name: packageName,
  version: plan.version,
  tag: plan.tag,
  attempts,
  intervalMs,
  fetchState: name => parseReleaseStateJson(
    execFileSync("npm", ["view", name, "dist-tags", "versions", "--json", "--prefer-online"], { encoding: "utf8", timeout: 30_000 }),
  ),
});
if (visibility.visible) {
  console.log(`Confirmed ${packageName}@${plan.version} visible on npm tag ${plan.tag} after ${visibility.attempts} check(s).`);
} else {
  console.log(`::warning::${packageName}@${plan.version} was accepted by npm publish, but did not appear in dist-tags/${plan.tag} within ${visibility.attempts} checks; recorded in ${statePath} to prevent duplicate versions.`);
}
