import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import test from "node:test";

// The publishing job runs on Ubuntu. Executable shims guarantee these tests
// never call a real registry or git remote.
test("verified publishing chooses the correct npm tag and rejects stale/mismatched receipts", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-publish-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, ".ci", "release"); await mkdir(directory, { recursive: true });
  const bin = join(root, "fake-bin"); await mkdir(bin);
  const record = join(root, "npm.json");
  const views = join(root, "npm-views.json");
  const statePath = join(root, ".ci", "release-state", "published.json");
  for (const [name, code] of [
    ["npm", `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "publish") {
  writeFileSync(process.env.PI_TEST_PUBLISH_RECORD, JSON.stringify(args));
} else if (args[0] === "view") {
  const count = existsSync(process.env.PI_TEST_VIEW_RECORD) ? Number(readFileSync(process.env.PI_TEST_VIEW_RECORD, "utf8")) + 1 : 1;
  writeFileSync(process.env.PI_TEST_VIEW_RECORD, String(count));
  const ready = count >= 3;
  const tag = process.env.PI_TEST_TAG;
  const version = process.env.PI_TEST_VERSION;
  const payload = ready
    ? { "dist-tags": { latest: "0.1.0", [tag]: version }, versions: ["0.1.0", version] }
    : { "dist-tags": { latest: "0.1.0", alpha: "0.1.0-alpha.1" }, versions: ["0.1.0"] };
  console.log(JSON.stringify(payload));
}`],
    ["git", 'console.log(process.env.PI_TEST_HEAD + "\\t" + process.env.GITHUB_REF);'],
  ]) {
    const file = join(bin, name);
    await writeFile(file, `#!${process.execPath}\n${code}\n`); await chmod(file, 0o755);
  }
  // Make the extension-less Node shims ES modules.
  await writeFile(join(root, "package.json"), '{"name":"pi-webapp","type":"module"}');
  const sha = "a".repeat(40);
  const bytes = Buffer.from("verified package test bytes");
  await writeFile(join(directory, "package.tgz"), bytes);
  const script = fileURLToPath(new URL("../../scripts/release/publish-verified-release.mjs", import.meta.url));
  for (const scenario of [
    { ref: "main", version: "0.2.0", channel: "stable", tag: "latest", succeeds: true },
    { ref: "alpha", version: "0.2.0-alpha.2", channel: "alpha", tag: "alpha", succeeds: true },
    { ref: "main", version: "0.2.0", channel: "stable", tag: "latest", legacySentry: true, succeeds: false },
    { ref: "alpha", version: "0.2.0-alpha.2", channel: "alpha", tag: "latest", succeeds: false },
    { ref: "main", version: "0.2.0-alpha.2", channel: "stable", tag: "latest", succeeds: false },
    { ref: "feature/test", version: "0.2.0", channel: "stable", tag: "latest", succeeds: false },
    { ref: "main", version: "0.2.0", channel: "stable", tag: "latest", source: "b".repeat(40), succeeds: false },
    { ref: "main", version: "0.2.0", channel: "stable", tag: "latest", head: "b".repeat(40), succeeds: false },
  ]) {
    await rm(record, { force: true });
    await rm(views, { force: true });
    await rm(statePath, { force: true });
    await writeFile(join(directory, "verified.json"), JSON.stringify({ filename: "package.tgz", sha256: createHash("sha256").update(bytes).digest("hex"), ...(scenario.legacySentry
      ? { telemetryMode: "sentry-live", nodeEventId: "a".repeat(32), browserEventId: "b".repeat(32) }
      : { telemetryMode: "disabled-by-default", nodeDisabled: true, browserDisabled: true }) }));
    await writeFile(join(directory, "pack.json"), JSON.stringify([{ filename: "package.tgz", version: scenario.version }]));
    await writeFile(join(directory, "plan.json"), JSON.stringify({ ...scenario, sourceCommit: scenario.source ?? sha, fingerprint: "f".repeat(64) }));
    const result = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", timeout: 10000,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        GITHUB_REF: `refs/heads/${scenario.ref}`,
        GITHUB_SHA: sha,
        PI_TEST_HEAD: scenario.head ?? sha,
        PI_TEST_PUBLISH_RECORD: record,
        PI_TEST_VIEW_RECORD: views,
        PI_TEST_TAG: scenario.tag,
        PI_TEST_VERSION: scenario.version,
        PI_RELEASE_VISIBILITY_ATTEMPTS: "5",
        PI_RELEASE_VISIBILITY_INTERVAL_MS: "5",
      } });
    assert.equal(result.status, scenario.succeeds ? 0 : 1, `${JSON.stringify(scenario)}: ${result.stderr}`);
    if (scenario.succeeds) {
      assert.deepEqual(JSON.parse(await readFile(record, "utf8")), ["publish", join(directory, "package.tgz"), "--tag", scenario.tag, "--ignore-scripts"]);
      assert.equal(Number(await readFile(views, "utf8")), 3, "must hold publish job until npm exposes the published version");
      assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")).versions, [scenario.version]);
      assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")).fingerprints[scenario.tag], { version: scenario.version, fingerprint: "f".repeat(64) });
    } else {
      await assert.rejects(readFile(record), { code: "ENOENT" });
      await assert.rejects(readFile(statePath), { code: "ENOENT" });
    }
  }
});
