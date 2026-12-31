import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  candidatePath,
  evaluateColdStartCandidate,
  failedVersionsPath,
  isFailedVersion,
  readCandidate,
  readFailedVersions,
  readUpdateChannel,
  readUpgradeTransaction,
  recordFailedVersion,
  recordUpgradeTransaction,
  rollbackSelection,
  selectCandidate,
  upgradeRoot,
  upgradeTransactionPath,
  writeCandidate,
} from "../../shared/release/upgrade-transaction.mjs";
// @ts-expect-error The desktop reset-upgrade module has no declaration file.
import { upgradeStateFiles } from "../../desktop/src/updater/reset-upgrade.mjs";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";

async function agent(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "upgrade-transaction-")); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "pi-web"), { recursive: true });
  return root;
}
const candidateFor = (root: string, version: string, downgrade = false) =>
  writeCandidate(root, { id: randomUUID(), version, launcher: join(root, version, "bin/pi-webapp.mjs"), packageRoot: join(root, version), channel: "stable", downgrade });

test("npm selection keeps exactly one rollback entry and carries downgrade consent", async t => {
  const root = await agent(t), pointer = join(root, "pi-web/update.json");
  await writeFile(pointer, JSON.stringify({ version: "0.1.0", launcher: "/a", baseVersion: "0.0.9", previous: { version: "0.0.9", launcher: "/z" } }));
  const selection = await selectCandidate({ agentDir: root, desktop: false, currentVersion: "0.1.0", candidate: await candidateFor(root, "0.2.0") });
  const written = JSON.parse(await readFile(pointer, "utf8"));
  assert.equal(written.version, "0.2.0"); assert.equal(written.baseVersion, "0.0.9");
  assert.deepEqual(written.previous, { version: "0.1.0", launcher: "/a", baseVersion: "0.0.9" }, "never a recursively growing chain");
  assert.equal(written.allowDowngrade, undefined);
  assert.equal(await rollbackSelection(selection), true);
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).version, "0.1.0");
  await selectCandidate({ agentDir: root, desktop: false, currentVersion: "0.1.0", candidate: await candidateFor(root, "0.0.5", true) });
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).allowDowngrade, true);
});

test("rollback of a first-ever selection removes the pointer, and never touches one that changed", async t => {
  const root = await agent(t), pointer = join(root, "pi-web/update.json");
  const first = await selectCandidate({ agentDir: root, desktop: false, currentVersion: "0.1.0", candidate: await candidateFor(root, "0.2.0") });
  assert.equal(await rollbackSelection(first), true);
  await assert.rejects(readFile(pointer), { code: "ENOENT" });
  const second = await selectCandidate({ agentDir: root, desktop: false, currentVersion: "0.1.0", candidate: await candidateFor(root, "0.2.0") });
  await writeFile(pointer, "{\"version\":\"9.9.9\"}");
  assert.equal(await rollbackSelection(second), false);
  assert.equal(await readFile(pointer, "utf8"), "{\"version\":\"9.9.9\"}");
});

test("upgrade records fail open: unknown schema, garbage and expired candidates are kept aside and read as absent", async t => {
  const root = await agent(t);
  await candidateFor(root, "0.2.0");
  await writeFile(candidatePath(root), JSON.stringify({ ...JSON.parse(await readFile(candidatePath(root), "utf8")), schema: 99 }));
  assert.equal(await readCandidate(root), null);
  await candidateFor(root, "0.2.0");
  assert.equal(await readCandidate(root, Date.now() + 25 * 60 * 60_000), null, "older than a day");
  await writeFile(upgradeTransactionPath(root), "not json");
  assert.equal(await readUpgradeTransaction(root), null);
  const kept = await readdir(upgradeRoot(root));
  assert.ok(kept.some(name => name.startsWith("candidate.json.invalid-")));
  assert.ok(kept.some(name => name.startsWith("candidate.json.expired-")));
  assert.ok(kept.some(name => name.startsWith("transaction.json.invalid-")));
  await assert.rejects(writeCandidate(root, { id: "not-a-uuid", version: "0.2.0", launcher: "/x", packageRoot: "/x", channel: "stable", downgrade: false }), /Invalid/);
  const record = await recordUpgradeTransaction(root, { id: randomUUID(), phase: "rolled-back", version: "0.2.0", from: "0.1.0", message: "cause" });
  assert.equal((await readUpgradeTransaction(root))?.message, "cause");
  assert.ok((await readdir(join(upgradeRoot(root), "history"))).includes(`${record.id}-rolled-back.json`));
});

test("host health admission waits for plugin startup only up to its bound", async t => {
  const root = await agent(t);
  const integration = new HostedPluginIntegration({ root: join(root, "hosted"), hostVersion: "0.1.0", workerEntry: join(root, "worker.mjs"), ownerId: "owner", resolveSession: () => null });
  integration.start = () => new Promise<void>(() => {}); // A plugin start that never finishes.
  const began = Date.now();
  assert.equal(await integration.admit(50), false);
  assert.ok(Date.now() - began < 2000, "the host continues instead of waiting for the plugin");
  integration.start = async () => {};
  assert.equal(await integration.admit(50), true);
});

async function stageCandidateFiles(root: string, version: string, { channel = "stable", downgrade = false, omit }: { channel?: "stable" | "alpha"; downgrade?: boolean; omit?: "launcher" | "extension" | "web" } = {}) {
  const pkgRoot = join(root, version);
  const launcher = join(pkgRoot, "bin/pi-webapp.mjs");
  const extension = join(pkgRoot, "dist/extension.js");
  const webIndex = join(pkgRoot, "web/dist/index.html");
  await mkdir(join(pkgRoot, "bin"), { recursive: true });
  await mkdir(join(pkgRoot, "dist"), { recursive: true });
  await mkdir(join(pkgRoot, "web/dist"), { recursive: true });
  if (omit !== "launcher") await writeFile(launcher, "#!/usr/bin/env node\n");
  if (omit !== "extension") await writeFile(extension, "// extension\n");
  if (omit !== "web") await writeFile(webIndex, "<html></html>\n");
  return writeCandidate(root, { id: randomUUID(), version, launcher, packageRoot: pkgRoot, channel, downgrade });
}

test("failed-version ledger deduplicates by version, caps at 10 most recent, and queries accurately", async t => {
  const root = await agent(t);
  assert.deepEqual(await readFailedVersions(root), []);
  assert.equal(await isFailedVersion(root, "0.2.0"), false);

  for (let i = 1; i <= 12; i++) {
    await recordFailedVersion(root, { version: `0.2.${i}`, reason: `boot failure ${i}` });
  }
  const entries = await readFailedVersions(root);
  assert.equal(entries.length, 10);
  assert.equal(await isFailedVersion(root, "0.2.1"), false, "oldest failed version evicted");
  assert.equal(await isFailedVersion(root, "0.2.2"), false, "second oldest failed version evicted");
  assert.equal(await isFailedVersion(root, "0.2.3"), true);
  assert.equal(await isFailedVersion(root, "0.2.12"), true);
  assert.equal(await isFailedVersion(root, "0.2.99"), false, "newer unrecorded version is not blocked");

  // Re-recording an existing version updates its entry without creating duplicates or dropping below cap.
  const updated = await recordFailedVersion(root, { version: "0.2.5", reason: "second boot crash" });
  assert.equal(updated.length, 10);
  assert.equal(updated.filter(entry => entry.version === "0.2.5").length, 1);
  assert.equal(updated.find(entry => entry.version === "0.2.5")?.reason, "second boot crash");
});

test("corrupt failed-versions.json fails open and quarantines corrupt bytes", async t => {
  const root = await agent(t);
  await mkdir(upgradeRoot(root), { recursive: true });
  await writeFile(failedVersionsPath(root), "{not valid json");
  assert.deepEqual(await readFailedVersions(root), []);
  assert.equal(await isFailedVersion(root, "0.2.0"), false);
  const keptAfterSyntax = await readdir(upgradeRoot(root));
  assert.ok(keptAfterSyntax.some(name => name.startsWith("failed-versions.json.corrupt-")));
  assert.equal(keptAfterSyntax.includes("failed-versions.json"), false);

  // Unknown schema or malformed structure also quarantines and fails open.
  await writeFile(failedVersionsPath(root), JSON.stringify({ schema: 99, entries: [{ version: "0.2.0" }] }));
  assert.deepEqual(await readFailedVersions(root), []);
  const keptAfterSchema = await readdir(upgradeRoot(root));
  assert.ok(keptAfterSchema.filter(name => name.startsWith("failed-versions.json.corrupt-")).length >= 1);
});

test("evaluateColdStartCandidate enforces files, downgrade, version, channel, pause, desktop validation, and failed-versions", async t => {
  const root = await agent(t);
  assert.equal((await evaluateColdStartCandidate({ agentDir: root, currentVersion: "0.1.0", channel: "stable" })).candidate, null);

  // Valid candidate passes all checks.
  const valid = await stageCandidateFiles(root, "0.2.0", { channel: "stable", downgrade: false });
  const passed = await evaluateColdStartCandidate({
    agentDir: root,
    currentVersion: "0.1.0",
    channel: "stable",
    validateDesktop: async () => {},
  });
  assert.equal(passed.candidate?.id, valid.id);
  assert.equal(passed.skipReason, undefined);

  // Paused updates skip candidate.
  const paused = await evaluateColdStartCandidate({ agentDir: root, currentVersion: "0.1.0", channel: "stable", paused: true });
  assert.equal(paused.candidate, null);
  assert.ok(paused.skipReason);

  // Channel mismatch skips candidate.
  const wrongChannel = await evaluateColdStartCandidate({ agentDir: root, currentVersion: "0.1.0", channel: "alpha" });
  assert.equal(wrongChannel.candidate, null);
  assert.ok(wrongChannel.skipReason);

  // Version <= currentVersion skips candidate.
  const notNewer = await evaluateColdStartCandidate({ agentDir: root, currentVersion: "0.2.0", channel: "stable" });
  assert.equal(notNewer.candidate, null);
  assert.ok(notNewer.skipReason);

  // Desktop validator rejection skips candidate.
  const invalidDesktop = await evaluateColdStartCandidate({
    agentDir: root,
    currentVersion: "0.1.0",
    channel: "stable",
    validateDesktop: async () => { throw new Error("protocol mismatch"); },
  });
  assert.equal(invalidDesktop.candidate, null);
  assert.match(invalidDesktop.skipReason ?? "", /protocol mismatch/);

  // Missing required files skips candidate.
  for (const omit of ["launcher", "extension", "web"] as const) {
    const subRoot = await agent(t);
    await stageCandidateFiles(subRoot, "0.2.0", { omit });
    const missing = await evaluateColdStartCandidate({ agentDir: subRoot, currentVersion: "0.1.0", channel: "stable" });
    assert.equal(missing.candidate, null, `missing ${omit} should skip`);
    assert.ok(missing.skipReason);
  }

  // Downgrade flag skips candidate even if version check is bypassed/checked.
  const downgradeRoot = await agent(t);
  await stageCandidateFiles(downgradeRoot, "0.2.0", { downgrade: true });
  const downgrade = await evaluateColdStartCandidate({ agentDir: downgradeRoot, currentVersion: "0.1.0", channel: "stable" });
  assert.equal(downgrade.candidate, null);
  assert.ok(downgrade.skipReason);

  // Failed version skips candidate.
  await recordFailedVersion(root, { version: "0.2.0", reason: "boot crash" });
  const failed = await evaluateColdStartCandidate({ agentDir: root, currentVersion: "0.1.0", channel: "stable" });
  assert.equal(failed.candidate, null);
  assert.ok(failed.skipReason);
});

test("upgradeStateFiles includes upgrade/failed-versions.json", () => {
  assert.ok(upgradeStateFiles.includes("upgrade/failed-versions.json"));
});

test("readUpdateChannel defaults missing or unset channel to stable and rejects corrupt values", async t => {
  const root = await agent(t);
  const preferencePath = join(root, "pi-web", "update-preferences.json");
  assert.equal(await readUpdateChannel(root), "stable");

  for (const [raw, expected] of [
    ["{}", "stable"],
    [JSON.stringify({ other: true }), "stable"],
    [JSON.stringify({ channel: "stable" }), "stable"],
    [JSON.stringify({ channel: "alpha" }), "alpha"],
    [JSON.stringify({ channel: "alpha-typo" }), null],
    [JSON.stringify({ channel: null }), null],
    ["[]", null],
    ["null", null],
    ["{not-json", null],
  ] as const) {
    await writeFile(preferencePath, raw);
    assert.equal(await readUpdateChannel(root), expected, `unexpected result for ${raw}`);
  }
});
