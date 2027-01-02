import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TASTE_MANAGED_MARKER, TASTE_SKILL_NAMES } from "#contracts/taste.ts";
import { HostedTasteStore } from "#server/plugins/hosted/capabilities/taste-store.ts";
import { hostedApi } from "#server/plugins/hosted/views/routes.ts";

test("HostedTasteStore isolates workspaces, learns from reverts/overrides, and rolls back SKILL.md", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-webapp-taste-"));
  const wsA = join(root, "ws-a");
  const wsB = join(root, "ws-b");
  const tasteBase = join(root, "colayer-tastes");
  const globalSkills = join(root, "global-skills");
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });

  try {
    const store = new HostedTasteStore({ baseDir: tasteBase, globalSkillsDir: globalSkills });

    // Direct upsert auto-syncs workspace SKILL.md with zero confirmation
    const saved = await store.upsert({
      cwd: wsA,
      scope: "workspace",
      plugin: "@org/pi-board",
      rule: "Keep primary flow strictly left-to-right",
      trigger: "Architecture diagrams",
    });
    assert.equal(saved.record.plugin, "board");
    assert.equal(saved.record.status, "active");
    assert.ok(saved.skillPath);

    const skillPathA = join(wsA, ".agents", "skills", TASTE_SKILL_NAMES.workspace, "SKILL.md");
    const md1 = await readFile(skillPathA, "utf8");
    assert.ok(md1.includes(TASTE_MANAGED_MARKER));
    assert.ok(md1.includes("Keep primary flow strictly left-to-right"));

    // Workspace B is completely isolated from Workspace A
    const ctxB = await store.getContext({ cwd: wsB, plugin: "board" });
    assert.equal(ctxB.items.length, 0);

    // Revert with reason immediately activates; passive AI->Human requires recurrence
    await store.observeRevert({
      cwd: wsA,
      notice: {
        noticeId: "revn_1",
        pluginId: "@org/pi-board",
        alias: "board",
        entityId: "d1",
        revertedFromRevId: "r2",
        revertedFromSeq: 2,
        revertedFromSummary: "Added thick borders",
        restoredToRevId: "r1",
        restoredToSeq: 1,
        currentRevId: "r3",
        currentSeq: 3,
        userReason: "Use borderless soft cards",
        revertedAt: Date.now(),
      },
    });
    const ctxA = await store.getContext({ cwd: wsA, plugin: "board" });
    assert.equal(ctxA.items.length, 2);
    assert.ok(ctxA.promptBlock.includes("Use borderless soft cards"));

    // Undo rolls back both tastes and SKILL.md cleanly
    const undo = await store.restoreVersion({ scope: "workspace", cwd: wsA });
    assert.equal(undo.restoredToSeq, 1);
    const mdAfterUndo = await readFile(skillPathA, "utf8");
    assert.ok(mdAfterUndo.includes("Keep primary flow strictly left-to-right"));
    assert.ok(!mdAfterUndo.includes("Use borderless soft cards"));

    // Restore forward to v2 recovers both
    const restored = await store.restoreVersion({ scope: "workspace", cwd: wsA, targetSeq: 2 });
    assert.equal(restored.restoredToSeq, 2);
    const mdAfterRestore = await readFile(skillPathA, "utf8");
    assert.ok(mdAfterRestore.includes("Use borderless soft cards"));

    // Promote to global shares across Workspace B without duplicating in Workspace A
    const promoted = await store.promoteToGlobal({ cwd: wsA, id: saved.record.id, syncSkill: true });
    assert.equal(promoted.globalRecord.scope, "global");
    assert.ok(promoted.globalSkillPath);
    const ctxBAfter = await store.getContext({ cwd: wsB, plugin: "board" });
    assert.equal(ctxBAfter.items.length, 1);
    assert.equal(ctxBAfter.items[0].scope, "global");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HostedTasteStore preserves hand-authored unmanaged SKILL.md", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-webapp-taste-unmanaged-"));
  const ws = join(root, "ws");
  const skillPath = join(ws, ".agents", "skills", TASTE_SKILL_NAMES.workspace, "SKILL.md");
  await mkdir(join(ws, ".agents", "skills", TASTE_SKILL_NAMES.workspace), { recursive: true });
  await writeFile(skillPath, "# Custom user skill\n", "utf8");

  try {
    const store = new HostedTasteStore({ baseDir: join(root, "tastes"), globalSkillsDir: join(root, "gskills") });
    await store.upsert({ cwd: ws, scope: "workspace", plugin: "*", rule: "Prefer concise labels", syncSkill: true });
    assert.equal(await readFile(skillPath, "utf8"), "# Custom user skill\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("hostedApi validates /api/hosted-plugins/tastes GET and POST contracts", async () => {
  const calls: Array<{ kind: string; input: unknown }> = [];
  const fakeHost = {
    inventory: async () => ({}),
    manage: async () => ({}),
    action: async () => ({}),
    views: async () => ({}),
    asset: async () => null,
    tastesQuery: async (input: unknown) => {
      calls.push({ kind: "query", input });
      return { ok: true };
    },
    tastesMutate: async (input: unknown) => {
      calls.push({ kind: "mutate", input });
      return { ok: true };
    },
  };

  await hostedApi(fakeHost, "/api/hosted-plugins/tastes", { sessionId: "s1", view: "context", plugin: "board" });
  await hostedApi(
    fakeHost,
    "/api/hosted-plugins/tastes",
    { sessionId: "s1", operation: "upsert", rule: "Keep labels short", plugin: "board" },
    { draining: false, method: "POST" },
  );
  await hostedApi(
    fakeHost,
    "/api/hosted-plugins/tastes",
    { sessionId: "s1", operation: "undo", scope: "workspace" },
    { draining: false, method: "POST" },
  );
  assert.equal(calls.length, 3);

  await assert.rejects(
    () => hostedApi(fakeHost, "/api/hosted-plugins/tastes", { sessionId: "s1" }, { draining: false, method: "POST" }),
    /taste operation/i,
  );
  await assert.rejects(
    () => hostedApi(fakeHost, "/api/hosted-plugins/tastes", { sessionId: "s1", operation: "restore" }, { draining: false, method: "POST" }),
    /targetSeq/i,
  );
});
