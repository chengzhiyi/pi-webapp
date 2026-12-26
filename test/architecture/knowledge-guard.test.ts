import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkBrokenLinks,
  checkL0LineBudget,
  checkPublicLeaks,
  runKnowledgeGuard,
} from "../../scripts/verify/knowledge-guard.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("pi-webapp L0–L3 knowledge architecture passes line budget, INDEX sync, links, and leak guards", () => {
  const result = runKnowledgeGuard(root);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.ok(result.l0Lines <= 80, `Expected AGENTS.md <= 80 lines, got ${result.l0Lines}`);
  assert.equal(result.indexInSync, true);
  assert.ok(result.docCount >= 40, `Expected >= 40 active L2 docs, got ${result.docCount}`);

  // Keep UI-referenced recovery runbook in docs/hosted/ while isolating ORI snapshots & evidence in docs/archive/.
  assert.equal(existsSync(join(root, "docs/hosted/hosted-update-recovery.md")), true);
  assert.equal(existsSync(join(root, "docs/archive/README.md")), true);
  assert.equal(existsSync(join(root, "docs/archive/hosted/hosted-platform-acceptance-ori41.md")), true);
  assert.equal(existsSync(join(root, "docs/archive/evidence/ori41/continuation.json")), true);
  assert.equal(existsSync(join(root, "docs/evidence")), false);
});

test("knowledge guard rejects L0 line budget overflow, out-of-sync INDEX, broken links, and public-repo leaks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-webapp-kb-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, "docs"), { recursive: true });
  await mkdir(join(dir, "src"), { recursive: true });

  const validDoc = [
    "---",
    "id: sample-doc",
    'title: "Sample Doc"',
    "layer: domain",
    "triggers: [sample]",
    'updated: "2026-12-26"',
    "status: active",
    "---",
    "",
    "# Sample",
    "",
  ].join("\n");
  await writeFile(join(dir, "docs/sample.md"), validDoc, "utf8");

  // 1. L0 line budget violation (> 80 lines)
  const overBudget = Array.from({ length: 85 }, (_, i) => `Line ${i + 1}`).join("\n");
  await writeFile(join(dir, "AGENTS.md"), overBudget, "utf8");
  const l0Fail = checkL0LineBudget(dir, 80);
  assert.equal(l0Fail.ok, false);
  assert.equal(l0Fail.lines, 85);

  // Fix L0 and write stale INDEX.md
  await writeFile(join(dir, "AGENTS.md"), "# Guide\n\nSee [sample](docs/sample.md).\n", "utf8");
  await writeFile(join(dir, "INDEX.md"), "# Outdated\n", "utf8");
  const staleIndex = runKnowledgeGuard(dir);
  assert.equal(staleIndex.ok, false);
  assert.ok(staleIndex.errors.some((err) => err.includes("INDEX.md is out of sync")));

  // Regenerate INDEX.md cleanly
  const synced = runKnowledgeGuard(dir, { write: true });
  assert.deepEqual(synced.errors, []);
  assert.equal(synced.ok, true);

  // 2. Broken relative link detection
  await writeFile(
    join(dir, "docs/sample.md"),
    `${validDoc}See [missing](does-not-exist.md).\n`,
    "utf8",
  );
  const linkErrors = checkBrokenLinks(dir);
  assert.ok(linkErrors.some((err) => err.includes("does-not-exist.md")));
  await writeFile(join(dir, "docs/sample.md"), validDoc, "utf8");

  // 3. Public leak detection (host path, private repo ref, token)
  const fakeHostPath = ["", "Users", "realuser", "secret", "file.ts"].join("/");
  const fakePrivateRepo = ["chengzhiyi", "pi-ops"].join("/");
  const fakeToken = ["ghp", "1234567890abcdef"].join("_");
  await writeFile(
    join(dir, "src/leak.ts"),
    `export const a = "${fakeHostPath}";\nexport const b = "${fakePrivateRepo}";\nexport const c = "${fakeToken}";\n`,
    "utf8",
  );
  const leakErrors = checkPublicLeaks(dir);
  assert.ok(leakErrors.some((err) => err.includes("leaks host path")));
  assert.ok(leakErrors.some((err) => err.includes("leaks private repository reference")));
  assert.ok(leakErrors.some((err) => err.includes("leaks GitHub token")));
});
