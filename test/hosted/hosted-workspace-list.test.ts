import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import type { HostedInvocation } from "@chengzhiyi/pi-web-protocol";
import { HostedStateBroker, type WorkspaceListResult } from "../../src/server/plugins/hosted/state/state-broker.ts";
import { HostedPluginSupervisor } from "../../src/server/plugins/hosted/runtime/supervisor.ts";
import { sha256, validateHostedPackage } from "../../src/server/plugins/hosted/state/resources.ts";
import type { WorkspaceFileRule } from "../../src/server/plugins/hosted/catalog/plugin-policies.ts";

const RULES: readonly WorkspaceFileRule[] = [
  { extension: ".pi3d", binary: false, maxBytes: 1024 * 1024, createDirectory: "scenes" },
  { extension: ".glb", binary: true, maxBytes: 1024 * 1024, createDirectory: "scenes" },
  { extension: ".wav", binary: true, maxBytes: 1024 * 1024, createDirectory: "scenes" },
];

const req = (cwd: string, generation = 1): HostedInvocation => ({
  requestId: randomUUID(),
  generation,
  scope: { cwd, workspaceId: "ws-1", sessionId: "session-1" },
  kind: "action",
  action: "workspace",
  input: {},
});

async function setupBroker(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-ws-list-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const broker = new HostedStateBroker(join(root, "state"), "@example/stage", undefined, undefined, RULES);
  await broker.activate(0, { version: "1.0.0", schema: 1, stateRef: randomUUID(), enabled: true });
  return { root, cwd, broker };
}

test("workspace.commit creates nested subdirectories strictly inside rule.createDirectory and preserves symlink guards", async t => {
  const { root, cwd, broker } = await setupBroker(t);
  const saved = await broker.call(req(cwd), "workspace.commit", {
    path: "scenes/act-1/shot-2/hero.pi3d",
    text: '{"version":1}',
    expectedHash: null,
  }) as { hash: string };
  assert.equal(await readFile(join(cwd, "scenes/act-1/shot-2/hero.pi3d"), "utf8"), '{"version":1}');
  const loaded = await broker.call(req(cwd), "workspace.read", { path: "scenes/act-1/shot-2/hero.pi3d" }) as { text: string; hash: string };
  assert.equal(loaded.text, '{"version":1}');
  assert.equal(loaded.hash, saved.hash);

  // Prefix-similar directory outside rule.createDirectory and unrelated missing directories stay rejected.
  for (const denied of [
    "scenes-other/hero.pi3d",
    "other/nested/hero.pi3d",
    "scenes/../outside/hero.pi3d",
  ]) {
    await assert.rejects(
      broker.call(req(cwd), "workspace.commit", { path: denied, text: "{}", expectedHash: null }),
      { code: "invalid_path" },
      denied,
    );
  }

  // Symlink inside createDirectory must never be traversed to create nested folders outside cwd.
  const outside = join(root, "outside");
  await mkdir(outside, { recursive: true });
  await symlink(outside, join(cwd, "scenes", "escaped"));
  await assert.rejects(
    broker.call(req(cwd), "workspace.commit", { path: "scenes/escaped/sub/hero.pi3d", text: "{}", expectedHash: null }),
    { code: "invalid_path" },
  );
});

test("workspace.list returns deterministically sorted reviewed files while skipping hidden dirs, node_modules, and symlinks", async t => {
  const { root, cwd, broker } = await setupBroker(t);
  const outside = join(root, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.pi3d"), '{"secret":true}');

  // Create allowed and disallowed files across depths.
  await writeFile(join(cwd, "root.pi3d"), "{}");
  await writeFile(join(cwd, "notes.txt"), "not allowed");
  await mkdir(join(cwd, "scenes/act1/shot1/deep"), { recursive: true });
  await writeFile(join(cwd, "scenes/b.pi3d"), '{"b":1}');
  await writeFile(join(cwd, "scenes/a.GLB"), Buffer.from([1, 2, 3, 4]));
  await writeFile(join(cwd, "scenes/act1/narration.wav"), Buffer.from([5, 6, 7]));
  await writeFile(join(cwd, "scenes/act1/shot1/deep/too-deep.pi3d"), "{}");
  await writeFile(join(cwd, "scenes/act1/shot1/level4.pi3d"), "{}");
  await writeFile(join(cwd, "scenes/readme.md"), "ignored");
  await writeFile(join(cwd, "scenes/.hidden.pi3d"), "{}");

  // Skipped directories and symlinks.
  for (const skipped of [".git", ".film", ".cache", "node_modules/pkg"]) {
    await mkdir(join(cwd, skipped), { recursive: true });
    await writeFile(join(cwd, skipped, "ignored.pi3d"), "{}");
  }
  await symlink(join(outside, "secret.pi3d"), join(cwd, "scenes/link.pi3d"));
  await symlink(outside, join(cwd, "scenes/link-dir"));

  // Default maxDepth = 3 from workspace root: finds depth 1 (root.pi3d), depth 2 (scenes/*), depth 3 (scenes/act1/*).
  const rootList = await broker.call(req(cwd), "workspace.list", {}) as WorkspaceListResult;
  assert.equal(rootList.truncated, false);
  assert.deepEqual(
    rootList.entries.map(e => [e.path, e.extension, e.size]),
    [
      ["root.pi3d", ".pi3d", 2],
      ["scenes/a.GLB", ".glb", 4],
      ["scenes/act1/narration.wav", ".wav", 3],
      ["scenes/b.pi3d", ".pi3d", 7],
    ],
  );
  assert.ok(rootList.entries.every(e => Number.isFinite(e.mtimeMs) && e.mtimeMs > 0));

  // maxDepth = 4 reaches depth 4 (scenes/act1/shot1/level4.pi3d) but not depth 5 (too-deep.pi3d).
  const deepList = await broker.call(req(cwd), "workspace.list", { maxDepth: 4 }) as WorkspaceListResult;
  assert.equal(deepList.truncated, false);
  assert.ok(deepList.entries.some(e => e.path === "scenes/act1/shot1/level4.pi3d"));
  assert.ok(!deepList.entries.some(e => e.path.endsWith("too-deep.pi3d")));

  // Scoped prefix (with trailing slash) starts depth counting from prefix directory.
  const scenesList = await broker.call(req(cwd), "workspace.list", { prefix: "scenes/", maxDepth: 1 }) as WorkspaceListResult;
  assert.equal(scenesList.truncated, false);
  assert.deepEqual(scenesList.entries.map(e => e.path), ["scenes/a.GLB", "scenes/b.pi3d"]);

  // Missing prefix returns empty list without error.
  assert.deepEqual(await broker.call(req(cwd), "workspace.list", { prefix: "scenes/nonexistent" }), { entries: [], truncated: false });

  // maxEntries caps results and sets truncated accurately (false on exact fit, true when more exist).
  const capped = await broker.call(req(cwd), "workspace.list", { maxEntries: 2 }) as WorkspaceListResult;
  assert.equal(capped.entries.length, 2);
  assert.equal(capped.truncated, true);
  const exact = await broker.call(req(cwd), "workspace.list", { maxEntries: 4 }) as WorkspaceListResult;
  assert.equal(exact.entries.length, 4);
  assert.equal(exact.truncated, false);

  // Prefix security validation and parameter bounds.
  for (const badPrefix of [
    "..",
    "../outside",
    "scenes/../outside",
    "scenes\\act1",
    "scenes\0act1",
    "/etc",
    "C:/windows",
    ".git",
    ".film",
    ".cache",
    "scenes/link-dir",
    "scenes/b.pi3d",
  ]) {
    await assert.rejects(broker.call(req(cwd), "workspace.list", { prefix: badPrefix }), { code: "invalid_path" }, badPrefix);
  }
  for (const badInput of [
    { prefix: 123 },
    { maxDepth: 0 },
    { maxDepth: 5 },
    { maxDepth: 1.5 },
    { maxEntries: 0 },
    { maxEntries: 501 },
  ]) {
    await assert.rejects(broker.call(req(cwd), "workspace.list", badInput), { code: "invalid_input" });
  }
  // Stale generation stays rejected.
  await assert.rejects(broker.call(req(cwd, 99), "workspace.list", {}), { code: "stale_generation" });
});

test("workspace.list works end-to-end from a plugin worker subprocess through HostedPluginSupervisor", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-ws-list-worker-")));
  let supervisor: HostedPluginSupervisor | undefined;
  t.after(async () => {
    try { await supervisor?.disable(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const cwd = join(root, "workspace");
  const pkgDir = join(root, "pkg");
  await mkdir(join(cwd, "scenes/ep1"), { recursive: true });
  await mkdir(join(pkgDir, "dist"), { recursive: true });
  await writeFile(join(cwd, "scenes/ep1/shot.pi3d"), '{"ok":true}');
  await writeFile(join(cwd, "scenes/ep1/ignore.txt"), "nope");

  const runtimeJs = `export const createRuntime = ctx => ({
    describe: () => ({ tools: [] }),
    health: () => ({ ok: true }),
    dispose() {},
    invoke: req => ctx.broker.call("workspace.list", req.input),
  });`;
  const frameHtml = "<!doctype html><html></html>";
  await writeFile(join(pkgDir, "dist/runtime.js"), runtimeJs);
  await writeFile(join(pkgDir, "dist/frame.html"), frameHtml);
  await writeFile(join(pkgDir, "dist/resources.json"), JSON.stringify({
    version: 1,
    files: [
      { path: "dist/runtime.js", mime: "text/javascript", bytes: Buffer.byteLength(runtimeJs), sha256: sha256(runtimeJs) },
      { path: "dist/frame.html", mime: "text/html", bytes: Buffer.byteLength(frameHtml), sha256: sha256(frameHtml) },
    ],
  }));
  await writeFile(join(pkgDir, "package.json"), JSON.stringify({
    name: "@example/stage",
    version: "1.0.0",
    type: "module",
    piWebapp: {
      apiVersion: 2,
      hostRange: ">=0.1.0 <1.0.0",
      runtimeProtocol: 1,
      backend: { entry: "./dist/runtime.js" },
      frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
      resourcesManifest: "./dist/resources.json",
      dataSchemaVersion: 1,
      supportedDataSchemas: [1],
      capabilities: ["state", "workspace"],
    },
  }));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  const broker = new HostedStateBroker(join(root, "state"), "@example/stage", undefined, undefined, RULES);
  supervisor = new HostedPluginSupervisor(broker, workerEntry);
  await supervisor.replace(await validateHostedPackage(pkgDir, "@example/stage"));
  const result = await supervisor.invoke({
    requestId: randomUUID(),
    scope: { cwd, workspaceId: "ws-1", sessionId: "session-1" },
    kind: "action",
    action: "list",
    input: { prefix: "scenes" },
  }) as WorkspaceListResult;
  assert.equal(result.truncated, false);
  assert.deepEqual(result.entries.map(e => [e.path, e.extension]), [["scenes/ep1/shot.pi3d", ".pi3d"]]);
});
