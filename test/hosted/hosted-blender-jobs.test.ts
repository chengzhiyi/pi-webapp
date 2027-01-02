import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostedJobRunner, type JobsPolicy, type JobView, type ToolchainStatus } from "../../src/server/plugins/hosted/capabilities/jobs.ts";
import { BLENDER, parseBlenderVersion } from "../../src/server/plugins/hosted/capabilities/toolchains/blender.ts";
import { parseCatalog } from "../../src/server/plugins/hosted/catalog/catalog-schema.ts";
import { OFFICIAL_ENTRIES } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { hostedAsset, type HostedPackage } from "../../src/server/plugins/hosted/state/resources.ts";

const PLUGIN = "@chengzhiyi/pi-3d";
const scopeOf = (cwd: string) => ({ cwd, sessionId: "s1", workspaceId: "w1" });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");

async function makeFakeBlender(dir: string, versionText: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const binPath = join(dir, "fake-blender");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  console.log(${JSON.stringify(versionText)});
  process.exit(0);
}
const sepIdx = argv.indexOf("--");
const pre = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
const post = sepIdx >= 0 ? argv.slice(sepIdx + 1) : [];
const pyIdx = pre.indexOf("--python");
const scriptPath = pyIdx >= 0 ? pre[pyIdx + 1] : null;
const getArg = (flag) => {
  const i = post.indexOf(flag);
  return i >= 0 ? post[i + 1] : undefined;
};
const mode = getArg("--mode");
if (getArg("--scene") === "sleep.pi3d" || getArg("--scene") === "scenes/_pi3d_render_job_cancel1.json") {
  console.log("PI3D_PROGRESS frame 1/10 (10%)");
  setTimeout(() => {}, 60000);
  return;
}
if (mode === "export_blend") {
  const out = getArg("--output");
  const reportOut = getArg("--report-output");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from("BLENDER-v500-fake"));
  console.log("PI3D_PROGRESS blend exported (100%)");
  console.log("PI3D_OUTPUT_FILE " + out);
  if (reportOut) {
    fs.mkdirSync(path.dirname(reportOut), { recursive: true });
    fs.writeFileSync(reportOut, JSON.stringify({ schema: "pi3d-blend-export-report/v1", bakedAnimation: getArg("--bake-animation") === "1" }));
    console.log("PI3D_OUTPUT_FILE " + reportOut);
  }
  console.log("ARGV_JSON " + JSON.stringify({ pre, post }));
  process.exit(0);
}
if (getArg("--spec")) {
  const out = getArg("--output");
  const groom = getArg("--groom-output") || out.replace(/\\.glb$/i, ".groom.json");
  const preview = getArg("--preview-output");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from("glTF-fake-rigged-character"));
  fs.mkdirSync(path.dirname(groom), { recursive: true });
  fs.writeFileSync(groom, JSON.stringify({ schema: "pi3d-character-groom/v1", glbPath: out }));
  console.log("PI3D_PROGRESS character forge complete (100%)");
  console.log("PI3D_OUTPUT_FILE " + out);
  console.log("PI3D_OUTPUT_FILE " + groom);
  if (preview) {
    fs.mkdirSync(path.dirname(preview), { recursive: true });
    fs.writeFileSync(preview, Buffer.from(${JSON.stringify(PNG.toString("base64"))}, "base64"));
    console.log("PI3D_OUTPUT_IMAGE " + preview);
    console.log("PI3D_OUTPUT_FILE " + preview);
  }
  console.log("SCRIPT_USED " + scriptPath);
  console.log("ARGV_JSON " + JSON.stringify({ pre, post }));
  process.exit(0);
}
if (mode === "frame") {
  const out = getArg("--output");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(${JSON.stringify(PNG.toString("base64"))}, "base64"));
  console.log("PI3D_PROGRESS frame 1/1 (100%)");
  console.log("PI3D_OUTPUT_IMAGE " + out);
  console.log("PI3D_OUTPUT_IMAGE ../outside.png");
  console.log("PI3D_OUTPUT_FILE " + out);
  console.log("SCRIPT_USED " + scriptPath);
  console.log("ARGV_JSON " + JSON.stringify({ pre, post, envKeys: Object.keys(process.env) }));
  process.exit(0);
}
if (mode === "sequence") {
  const outDir = getArg("--output-dir");
  const mp4 = getArg("--mp4-output");
  const manifestOut = getArg("--manifest-output");
  fs.mkdirSync(outDir, { recursive: true });
  const framePath = path.join(outDir, "frame_0001.png");
  fs.writeFileSync(framePath, Buffer.from(${JSON.stringify(PNG.toString("base64"))}, "base64"));
  console.log("PI3D_PROGRESS frame 1/2 (50%)");
  console.log("PI3D_OUTPUT_IMAGE " + framePath);
  if (manifestOut) {
    fs.mkdirSync(path.dirname(manifestOut), { recursive: true });
    fs.writeFileSync(manifestOut, JSON.stringify({ schema: "pi-frame-sequence/v1", state: "complete" }));
    console.log("PI3D_OUTPUT_FILE " + manifestOut);
  }
  if (mp4) {
    fs.mkdirSync(path.dirname(mp4), { recursive: true });
    fs.writeFileSync(mp4, Buffer.from("fake-mp4"));
    console.log("PI3D_OUTPUT_FILE " + mp4);
  }
  console.log("ARGV_JSON " + JSON.stringify({ pre, post }));
  process.exit(0);
}
console.error("Unexpected invocation: " + JSON.stringify(argv));
process.exit(2);
`;
  await writeFile(binPath, script, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

async function makeVerifiedPackage(root: string, scriptContent: string): Promise<HostedPackage> {
  await mkdir(join(root, "dist"), { recursive: true });
  const scriptBytes = Buffer.from(scriptContent, "utf8");
  await writeFile(join(root, "dist", "blender-bridge.py"), scriptBytes);
  const hash = createHash("sha256").update(scriptBytes).digest("hex");
  const forgeBytes = Buffer.from("# verified blender forge\n", "utf8");
  await writeFile(join(root, "dist", "blender-forge.py"), forgeBytes);
  const forgeHash = createHash("sha256").update(forgeBytes).digest("hex");
  return {
    id: PLUGIN,
    version: "0.1.14",
    root,
    digest: "d".repeat(64),
    manifest: {
      apiVersion: 2,
      hostRange: ">=0.1.0",
      runtimeProtocol: 1,
      backend: { entry: "./dist/runtime.js" },
      frontend: { document: "./dist/frame.html", controller: "./dist/controller.html" },
      resourcesManifest: "./dist/resources.json",
      dataSchemaVersion: 1,
      supportedDataSchemas: [1],
      capabilities: ["state", "workspace", "jobs"],
    },
    resources: new Map([
      ["dist/blender-bridge.py", { path: "dist/blender-bridge.py", bytes: scriptBytes.length, sha256: hash, mime: "text/x-python" }],
      ["dist/blender-forge.py", { path: "dist/blender-forge.py", bytes: forgeBytes.length, sha256: forgeHash, mime: "text/x-python" }],
    ]),
  };
}

test("parseBlenderVersion parses Blender 4.2+ and 5.x version output", () => {
  assert.deepEqual(parseBlenderVersion("Blender 4.2.3\n\tbuild date: 2024-10-14"), [4, 2, 3]);
  assert.deepEqual(parseBlenderVersion("Blender 5.3.1\n\tbuild date: 2026-12-08"), [5, 3, 1]);
  assert.deepEqual(parseBlenderVersion("Blender 4.5"), [4, 5, 0]);
  assert.equal(parseBlenderVersion("Not blender"), null);
});

test("blender system-binary toolchain: missing, unsupported version, integrity-checked bridge script, injection rejection, cancel & outputs", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "blender-jobs-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "ws");
  await mkdir(join(workspace, "scenes"), { recursive: true });
  await mkdir(join(root, "outside"), { recursive: true });
  await symlink(join(root, "outside"), join(workspace, "link"));

  const policy: JobsPolicy = {
    toolchain: "blender",
    commands: ["probe", "render_frame", "render_sequence"],
    services: [],
    scripts: { render: "dist/blender-bridge.py" },
  };
  const pkgRoot = join(root, "pkg");
  const pkg = await makeVerifiedPackage(pkgRoot, "# verified blender bridge\n");

  // 1. Missing Blender: graceful status + install help, never triggers npm download
  const missingRunner = new HostedJobRunner({
    root: join(root, "tc-missing"),
    policy: id => (id === PLUGIN ? policy : undefined),
    systemBinaries: { blender: null },
  });
  t.after(() => missingRunner.dispose());
  const missingStatus = (await missingRunner.call(PLUGIN, scopeOf(workspace), "toolchain.status", {}, pkg)) as ToolchainStatus;
  assert.equal(missingStatus.state, "missing");
  assert.deepEqual(missingStatus.missing, ["blender"]);
  assert.equal(missingStatus.version, null);
  assert.match(missingStatus.help ?? "", /brew install --cask blender/);
  await assert.rejects(
    missingRunner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "probe", waitMs: 5000 }, pkg),
    (e: { code?: string }) => e.code === "toolchain_missing",
  );

  // 2. Outdated Blender (< 4.2): rejected cleanly with toolchain_version_unsupported
  const oldBin = await makeFakeBlender(join(root, "bin-old"), "Blender 3.6.5\n");
  const oldRunner = new HostedJobRunner({
    root: join(root, "tc-old"),
    policy: id => (id === PLUGIN ? policy : undefined),
    systemBinaries: { blender: oldBin },
  });
  t.after(() => oldRunner.dispose());
  const oldStatus = (await oldRunner.call(PLUGIN, scopeOf(workspace), "toolchain.status", {}, pkg)) as ToolchainStatus;
  assert.equal(oldStatus.state, "error");
  assert.equal(oldStatus.version, "3.6.5");
  assert.equal(oldStatus.error?.code, "toolchain_version_unsupported");
  await assert.rejects(
    oldRunner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "probe", waitMs: 5000 }, pkg),
    (e: { code?: string }) => e.code === "toolchain_version_unsupported",
  );

  // 3. Ready Blender (>= 4.2): runs reviewed render_frame & render_sequence with integrity-checked script
  await mkdir(join(root, "bin-ok"), { recursive: true });
  const okBin = await makeFakeBlender(join(root, "bin-ok"), "Blender 5.3.1\n\tbuild platform: Darwin\n");
  const runner = new HostedJobRunner({
    root: join(root, "tc-ok"),
    policy: id => (id === PLUGIN ? policy : undefined),
    systemBinaries: { blender: okBin },
  });
  t.after(() => runner.dispose());
  const okStatus = (await runner.call(PLUGIN, scopeOf(workspace), "toolchain.status", {}, pkg)) as ToolchainStatus;
  assert.equal(okStatus.state, "ready");
  assert.equal(okStatus.version, "5.3.1");
  assert.deepEqual(okStatus.missing, []);

  // Hosted asset route must never expose .py scripts to browser frames
  assert.equal(await hostedAsset(pkg, "dist/blender-bridge.py", pkg.digest), null);

  // Valid frame render
  process.env.PI_SECRET_LEAK_TEST = "secret-value";
  const frameView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "render_frame",
      args: {
        scene: "scenes/demo.pi3d",
        output: "scenes/demo.png",
        engine: "cycles",
        width: 640,
        height: 360,
        samples: 16,
        time: 1.25,
        // Extra untrusted fields must be ignored (never injected as --python-expr or script path)
        pythonExpr: "import os; os.system('id')",
        script: "/tmp/evil.py",
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;
  delete process.env.PI_SECRET_LEAK_TEST;

  assert.equal(frameView.state, "done", frameView.output);
  assert.equal(frameView.progress, "frame 1/1 (100%)");
  assert.equal(frameView.images?.length, 1);
  assert.equal(frameView.images?.[0]?.path, "scenes/demo.png");
  assert.deepEqual(frameView.files, ["scenes/demo.png"]);
  assert.match(frameView.output, /SCRIPT_USED .*dist\/blender-bridge\.py/);
  const argvLine = frameView.output.split("\n").find(l => l.startsWith("ARGV_JSON "));
  assert.ok(argvLine);
  const parsed = JSON.parse(argvLine!.slice("ARGV_JSON ".length)) as { pre: string[]; post: string[]; envKeys: string[] };
  assert.ok(parsed.pre.includes("--background"));
  assert.ok(parsed.pre.includes("--factory-startup"));
  assert.ok(parsed.pre.includes("--disable-autoexec"));
  assert.ok(!parsed.pre.includes("--python-expr"));
  assert.ok(!parsed.post.some(a => a.includes("evil.py") || a.includes("os.system")));
  assert.ok(!parsed.envKeys.includes("PI_SECRET_LEAK_TEST"));

  // Valid sequence render
  const seqView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "render_sequence",
      args: {
        scene: "scenes/demo.pi3d",
        outputDir: "scenes/frames",
        mp4Output: "scenes/demo.mp4",
        engine: "eevee",
        width: 640,
        height: 360,
        fps: 24,
        startTime: 0,
        endTime: 1,
        samples: 8,
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;
  assert.equal(seqView.state, "done", seqView.output);
  assert.equal(seqView.images?.[0]?.path, "scenes/frames/frame_0001.png");
  assert.deepEqual(seqView.files, ["scenes/demo.mp4"]);

  // 4. Security edges: path traversal, bad extensions, leading dashes, symlink folder escape, unreviewed command/plugin
  for (const badArgs of [
    { scene: "../escape.pi3d", output: "scenes/out.png" },
    { scene: "/etc/passwd.pi3d", output: "scenes/out.png" },
    { scene: "-evil.pi3d", output: "scenes/out.png" },
    { scene: "scenes/evil.py", output: "scenes/out.png" },
    { scene: "scenes/demo.pi3d", output: "../escape.png" },
    { scene: "scenes/demo.pi3d", output: "scenes/out.py" },
    { scene: "scenes/demo.pi3d", output: "scenes/out.png", engine: "python" },
    { scene: "scenes/demo.pi3d", output: "scenes/out.png", width: 99999 },
  ]) {
    await assert.rejects(
      runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "render_frame", args: badArgs, waitMs: 5000 }, pkg),
      (e: { code?: string }) => e.code === "invalid_input",
      JSON.stringify(badArgs),
    );
  }
  await assert.rejects(
    runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "render_frame", folder: "link", args: { scene: "demo.pi3d", output: "out.png" } }, pkg),
    /workspace|folder/i,
  );
  await assert.rejects(
    runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "arbitrary_exec" }, pkg),
    /not reviewed/i,
  );
  await assert.rejects(
    runner.call("@other/plugin", scopeOf(workspace), "jobs.start", { command: "probe" }, pkg),
    /No reviewed jobs policy/i,
  );

  // 5. Missing verified package or tampered script on disk must be rejected before spawning Blender
  await assert.rejects(
    runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "render_frame", args: { scene: "scenes/demo.pi3d", output: "scenes/out.png" } }),
    (e: { code?: string }) => e.code === "capability_denied",
  );
  await writeFile(join(pkgRoot, "dist", "blender-bridge.py"), "# tampered!\n", "utf8");
  await assert.rejects(
    runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "render_frame", args: { scene: "scenes/demo.pi3d", output: "scenes/out.png" } }, pkg),
    (e: { code?: string }) => e.code === "resource_changed",
  );

  // Restore clean script for cancellation test
  await writeFile(join(pkgRoot, "dist", "blender-bridge.py"), "# verified blender bridge\n", "utf8");
  const running = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    { command: "render_frame", args: { scene: "sleep.pi3d", output: "scenes/sleep.png" } },
    pkg,
  )) as JobView;
  assert.equal(running.state, "running");
  assert.equal(runner.hasActiveJobs(), true);
  const cancelled = (await runner.call(PLUGIN, scopeOf(workspace), "jobs.cancel", { jobId: running.jobId }, pkg)) as JobView;
  assert.equal(cancelled.state, "cancelled");
  assert.equal(runner.hasActiveJobs(), false);
});

test("catalog-schema rejects invalid jobs.scripts paths", () => {
  const source = structuredClone(OFFICIAL_ENTRIES.find(e => e.id === PLUGIN)!) as unknown as Record<string, unknown>;
  const policy = source.policy as Record<string, unknown>;
  const jobs = policy.jobs as Record<string, unknown>;
  jobs.scripts = { render: "../outside.py" };
  assert.throws(() => parseCatalog({ schemaVersion: 1, plugins: [source] }, "test.json"), /jobs\.scripts\.render/);
  jobs.scripts = { render: "dist/not-python.js" };
  assert.throws(() => parseCatalog({ schemaVersion: 1, plugins: [source] }, "test.json"), /jobs\.scripts\.render/);
  assert.equal(BLENDER.id, "blender");
});

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("blender export_blend command, ephemeral job cleanup on done/cancel, and official catalog wiring", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "blender-export-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "ws");
  await mkdir(join(workspace, "scenes"), { recursive: true });

  const policy: JobsPolicy = {
    toolchain: "blender",
    commands: ["probe", "render_frame", "render_sequence", "export_blend"],
    services: [],
    scripts: { render: "dist/blender-bridge.py" },
  };
  const pkgRoot = join(root, "pkg");
  const pkg = await makeVerifiedPackage(pkgRoot, "# verified blender bridge\n");
  const okBin = await makeFakeBlender(join(root, "bin-ok"), "Blender 5.3.1\n");
  const runner = new HostedJobRunner({
    root: join(root, "tc-ok"),
    policy: id => (id === PLUGIN ? policy : undefined),
    systemBinaries: { blender: okBin },
  });
  t.after(() => runner.dispose());

  // 1. export_blend happy path + ephemeral payload cleanup
  const ephemeralExportPayload = join(workspace, "scenes", "_pi3d_render_job_exp01.json");
  await writeFile(ephemeralExportPayload, "{}", "utf8");
  const blendView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "export_blend",
      args: {
        scene: "scenes/_pi3d_render_job_exp01.json",
        output: "scenes/hero-stage.blend",
        time: 1.5,
        packResources: false,
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;
  assert.equal(blendView.state, "done", blendView.output);
  assert.deepEqual(blendView.files, ["scenes/hero-stage.blend"]);
  assert.equal(await pathExists(join(workspace, "scenes", "hero-stage.blend")), true);
  assert.equal(await pathExists(ephemeralExportPayload), false, "ephemeral payload JSON must be deleted after export_blend");
  const argvLine = blendView.output.split("\n").find(l => l.startsWith("ARGV_JSON "));
  assert.ok(argvLine);
  const parsed = JSON.parse(argvLine!.slice("ARGV_JSON ".length)) as { pre: string[]; post: string[] };
  assert.ok(parsed.pre.includes("--disable-autoexec"));
  assert.ok(parsed.post.includes("--mode") && parsed.post.includes("export_blend"));
  assert.ok(parsed.post.includes("--pack-resources") && parsed.post.includes("0"));

  // export_blend rejects unsafe output paths / bad extensions
  for (const badArgs of [
    { scene: "scenes/demo.pi3d", output: "scenes/out.png" },
    { scene: "scenes/demo.pi3d", output: "../escape.blend" },
    { scene: "scenes/demo.pi3d", output: "/tmp/abs.blend" },
    { scene: "scenes/demo.pi3d", output: "-dash.blend" },
  ]) {
    await assert.rejects(
      runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "export_blend", args: badArgs, waitMs: 5000 }, pkg),
      (e: { code?: string }) => e.code === "invalid_input",
      JSON.stringify(badArgs),
    );
  }

  // 2. Ephemeral look PNG + payload are cleaned up AFTER host reads base64 image, while user files stay intact
  const lookPayload = join(workspace, "scenes", "_pi3d_render_job_look1.json");
  await writeFile(lookPayload, "{}", "utf8");
  const lookView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "render_frame",
      args: {
        scene: "scenes/_pi3d_render_job_look1.json",
        output: "scenes/_pi3d_look_cycles_look1_0.png",
        engine: "cycles",
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;
  assert.equal(lookView.state, "done");
  assert.equal(lookView.images?.length, 1, "host must read look image into base64 before deleting ephemeral file");
  assert.equal(await pathExists(lookPayload), false, "ephemeral look payload JSON must be deleted");
  assert.equal(await pathExists(join(workspace, "scenes", "_pi3d_look_cycles_look1_0.png")), false, "ephemeral look PNG must be deleted");

  const regularScene = join(workspace, "scenes", "user-scene.pi3d");
  await writeFile(regularScene, "{}", "utf8");
  const regularView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "render_frame",
      args: {
        scene: "scenes/user-scene.pi3d",
        output: "scenes/user-final.png",
        engine: "cycles",
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;
  assert.equal(regularView.state, "done");
  assert.equal(await pathExists(regularScene), true, "regular user .pi3d must never be deleted");
  assert.equal(await pathExists(join(workspace, "scenes", "user-final.png")), true, "regular user PNG output must never be deleted");

  // 3. Cancelled job also cleans up ephemeral payload JSON
  const cancelPayload = join(workspace, "scenes", "_pi3d_render_job_cancel1.json");
  await writeFile(cancelPayload, "{}", "utf8");
  const running = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "render_frame",
      args: { scene: "scenes/_pi3d_render_job_cancel1.json", output: "scenes/cancelled.png" },
    },
    pkg,
  )) as JobView;
  assert.equal(running.state, "running");
  await runner.call(PLUGIN, scopeOf(workspace), "jobs.cancel", { jobId: running.jobId }, pkg);
  // Wait briefly for child termination & cleanup
  for (let i = 0; i < 20 && (await pathExists(cancelPayload)); i++) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(await pathExists(cancelPayload), false, "ephemeral payload JSON must be deleted even after job cancel");

  // 4. Official catalog declares export_blend & forge_character commands, new tools, and .blend/.glb support
  const entry = OFFICIAL_ENTRIES.find(e => e.id === PLUGIN);
  assert.ok(entry);
  assert.ok(entry.policy.jobs?.commands.includes("export_blend"));
  assert.ok(entry.policy.jobs?.commands.includes("forge_character"));
  assert.equal(entry.policy.jobs?.scripts?.forge, "dist/blender-forge.py");
  assert.equal(entry.policy.tools?.scene3d_character_forge, "character_forge");
  assert.equal(entry.policy.tools?.scene3d_material_pack, "material_pack");
  assert.ok(entry.policy.actions?.includes("render_export_blend"));
  assert.ok(entry.policy.downloads?.extensions.includes("blend"));
});

test("blender forge_character command validates paths, cleans up ephemeral specs, and never exposes forge .py", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "blender-forge-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "ws");
  await mkdir(join(workspace, "scenes"), { recursive: true });

  const policy: JobsPolicy = {
    toolchain: "blender",
    commands: ["probe", "forge_character"],
    services: [],
    scripts: { render: "dist/blender-bridge.py", forge: "dist/blender-forge.py" },
  };
  const pkgRoot = join(root, "pkg");
  const pkg = await makeVerifiedPackage(pkgRoot, "# verified blender bridge\n");
  const okBin = await makeFakeBlender(join(root, "bin-ok"), "Blender 5.3.1\n");
  const runner = new HostedJobRunner({
    root: join(root, "tc-ok"),
    policy: id => (id === PLUGIN ? policy : undefined),
    systemBinaries: { blender: okBin },
  });
  t.after(() => runner.dispose());

  // Hosted asset route must never expose dist/blender-forge.py to browser frames
  assert.equal(await hostedAsset(pkg, "dist/blender-forge.py", pkg.digest), null);

  const ephemeralSpec = join(workspace, "scenes", "_pi3d_forge_spec_test01.json");
  await writeFile(ephemeralSpec, JSON.stringify({ archetype: "mpfb" }), "utf8");
  const view = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "forge_character",
      args: {
        spec: "scenes/_pi3d_forge_spec_test01.json",
        output: "assets/characters/hero.glb",
        groomOutput: "assets/characters/hero.groom.json",
        previewOutput: "assets/characters/hero.png",
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;

  assert.equal(view.state, "done", view.output);
  assert.deepEqual(view.files, [
    "assets/characters/hero.glb",
    "assets/characters/hero.groom.json",
    "assets/characters/hero.png",
  ]);
  assert.equal(view.images?.length, 1);
  assert.equal(view.images?.[0]?.path, "assets/characters/hero.png");
  assert.equal(await pathExists(join(workspace, "assets", "characters", "hero.glb")), true);
  assert.equal(await pathExists(join(workspace, "assets", "characters", "hero.groom.json")), true);
  assert.equal(await pathExists(join(workspace, "assets", "characters", "hero.png")), true);
  assert.equal(await pathExists(ephemeralSpec), false, "ephemeral forge spec JSON must be deleted after completion");
  assert.match(view.output, /SCRIPT_USED .*dist\/blender-forge\.py/);

  // Reject unsafe paths / bad extensions
  for (const badArgs of [
    { spec: "../escape.json", output: "assets/hero.glb" },
    { spec: "scenes/spec.py", output: "assets/hero.glb" },
    { spec: "scenes/spec.json", output: "../escape.glb" },
    { spec: "scenes/spec.json", output: "assets/hero.py" },
    { spec: "scenes/spec.json", output: "assets/hero.glb", groomOutput: "../bad.json" },
    { spec: "scenes/spec.json", output: "assets/hero.glb", previewOutput: "../bad.png" },
    { spec: "scenes/spec.json", output: "assets/hero.glb", previewOutput: "assets/bad.jpg" },
  ]) {
    await assert.rejects(
      runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "forge_character", args: badArgs, waitMs: 5000 }, pkg),
      (e: { code?: string }) => e.code === "invalid_input",
      JSON.stringify(badArgs),
    );
  }
});

test("older verified package missing newly reviewed forge script still runs render_frame while rejecting forge_character", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "blender-legacy-pkg-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "ws");
  await mkdir(join(workspace, "scenes"), { recursive: true });

  const policy: JobsPolicy = {
    toolchain: "blender",
    commands: ["probe", "render_frame", "forge_character"],
    services: [],
    scripts: { render: "dist/blender-bridge.py", forge: "dist/blender-forge.py" },
  };
  const pkgRoot = join(root, "pkg");
  const fullPkg = await makeVerifiedPackage(pkgRoot, "# verified blender bridge\n");
  const olderPkg: HostedPackage = {
    ...fullPkg,
    resources: new Map([["dist/blender-bridge.py", fullPkg.resources.get("dist/blender-bridge.py")!]]),
  };
  const okBin = await makeFakeBlender(join(root, "bin-ok"), "Blender 5.3.1\n");
  const runner = new HostedJobRunner({
    root: join(root, "tc-ok"),
    policy: id => (id === PLUGIN ? policy : undefined),
    systemBinaries: { blender: okBin },
  });
  t.after(() => runner.dispose());

  const frameView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "render_frame",
      args: { scene: "scenes/demo.pi3d", output: "scenes/demo.png", engine: "cycles" },
      waitMs: 10_000,
    },
    olderPkg,
  )) as JobView;
  assert.equal(frameView.state, "done", frameView.output);
  assert.match(frameView.output, /SCRIPT_USED .*dist\/blender-bridge\.py/);

  await assert.rejects(
    runner.call(
      PLUGIN,
      scopeOf(workspace),
      "jobs.start",
      {
        command: "forge_character",
        args: { spec: "scenes/spec.json", output: "assets/hero.glb" },
        waitMs: 5000,
      },
      olderPkg,
    ),
    (e: { code?: string }) => e.code === "capability_denied",
  );
});

test("blender render_sequence supports chunked frameRange, outputMode=frames, static-vs-chunk cleanup, and pi-3d workflowJobs", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "blender-chunk-seq-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "ws");
  await mkdir(join(workspace, "scenes"), { recursive: true });

  const policy: JobsPolicy = {
    toolchain: "blender",
    commands: ["probe", "render_sequence"],
    services: [],
    scripts: { render: "dist/blender-bridge.py" },
  };
  const pkgRoot = join(root, "pkg");
  const pkg = await makeVerifiedPackage(pkgRoot, "# verified blender bridge\n");
  const okBin = await makeFakeBlender(join(root, "bin-ok"), "Blender 5.3.1\n");
  const runner = new HostedJobRunner({
    root: join(root, "tc-ok"),
    policy: id => (id === PLUGIN ? policy : undefined),
    systemBinaries: { blender: okBin },
  });
  t.after(() => runner.dispose());

  // Static scene persists across chunks while ephemeral chunk payload is cleaned up
  const staticScene = join(workspace, "scenes", "_pi3d_static_scene_abc123.json");
  const chunkPayload = join(workspace, "scenes", "_pi3d_render_chunk_c001.json");
  await writeFile(staticScene, "{}", "utf8");
  await writeFile(chunkPayload, "{}", "utf8");
  const renderKey = "a".repeat(64);
  const view = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "render_sequence",
      args: {
        scene: "scenes/_pi3d_static_scene_abc123.json",
        chunk: "scenes/_pi3d_render_chunk_c001.json",
        outputDir: "scenes/renders/shot01",
        outputMode: "frames",
        firstFrame: 48,
        endExclusive: 96,
        fps: 24,
        renderKey,
        manifestOutput: "scenes/renders/shot01/manifest.json",
        probeOnly: true,
        engine: "cycles",
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;

  assert.equal(view.state, "done", view.output);
  assert.equal(await pathExists(staticScene), true, "shared static scene JSON must NOT be deleted by chunk cleanup");
  assert.equal(await pathExists(chunkPayload), false, "ephemeral chunk descriptor JSON must be cleaned up");
  assert.deepEqual(view.files, ["scenes/renders/shot01/manifest.json"]);
  const argvLine = view.output.split("\n").find(l => l.startsWith("ARGV_JSON "));
  assert.ok(argvLine);
  const parsed = JSON.parse(argvLine!.slice("ARGV_JSON ".length)) as { post: string[] };
  assert.ok(parsed.post.includes("--first-frame") && parsed.post.includes("48"));
  assert.ok(parsed.post.includes("--end-exclusive") && parsed.post.includes("96"));
  assert.ok(parsed.post.includes("--output-mode") && parsed.post.includes("frames"));
  assert.ok(parsed.post.includes("--chunk") && parsed.post.includes("scenes/_pi3d_render_chunk_c001.json"));
  assert.ok(parsed.post.includes("--render-key") && parsed.post.includes(renderKey));
  assert.ok(parsed.post.includes("--manifest-output") && parsed.post.includes("scenes/renders/shot01/manifest.json"));
  assert.ok(parsed.post.includes("--probe-only") && parsed.post.includes("1"));
  assert.ok(!parsed.post.includes("--start-time"));
  assert.ok(!parsed.post.includes("--end-time"));

  // Reject conflicting/invalid frameRange, outputMode, chunk, renderKey, manifestOutput
  for (const badArgs of [
    // Mixing frameRange and time range
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", firstFrame: 0, endExclusive: 12, startTime: 0 },
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", firstFrame: 0, endExclusive: 12, endTime: 1 },
    // Empty/inverted or incomplete frameRange
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", firstFrame: 12, endExclusive: 12 },
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", firstFrame: 12, endExclusive: 10 },
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", firstFrame: 0 },
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", firstFrame: 0, endExclusive: 7201 },
    // outputMode=frames with mp4Output
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", firstFrame: 0, endExclusive: 12, outputMode: "frames", mp4Output: "scenes/out.mp4" },
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", outputMode: "invalid" },
    // Unsafe paths / bad renderKey
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", chunk: "../escape.json" },
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", chunk: "scenes/chunk.py" },
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", manifestOutput: "../escape.json" },
    { scene: "scenes/a.pi3d", outputDir: "scenes/out", renderKey: "not-a-sha256" },
  ]) {
    await assert.rejects(
      runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "render_sequence", args: badArgs, waitMs: 5000 }, pkg),
      (e: { code?: string }) => e.code === "invalid_input",
      JSON.stringify(badArgs),
    );
  }

  // Official catalog declares workflowJobs for pi-3d long-running sequence orchestration
  const entry = OFFICIAL_ENTRIES.find(e => e.id === PLUGIN);
  assert.ok(entry?.policy.workflowJobs);
  assert.ok(entry!.policy.workflowJobs!.actions.includes("render_offline"));
  assert.ok(entry!.policy.workflowJobs!.actions.includes("render_sequence"));
  assert.equal(entry!.policy.workflowJobs!.statusAction, "render_job_status");
  assert.equal(entry!.policy.workflowJobs!.cancelAction, "render_cancel");
});

test("blender export_blend & render_sequence support P1 bakeAnimation, reportOutput, and simCache with strict path validation", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "blender-p1-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "ws");
  await mkdir(join(workspace, "scenes", "_sim_cache"), { recursive: true });

  const policy: JobsPolicy = {
    toolchain: "blender",
    commands: ["probe", "render_frame", "render_sequence", "export_blend"],
    services: [],
    scripts: { render: "dist/blender-bridge.py" },
  };
  const pkgRoot = join(root, "pkg");
  const pkg = await makeVerifiedPackage(pkgRoot, "# verified blender bridge\n");
  const okBin = await makeFakeBlender(join(root, "bin-ok"), "Blender 5.3.1\n");
  const runner = new HostedJobRunner({
    root: join(root, "tc-ok"),
    policy: id => (id === PLUGIN ? policy : undefined),
    systemBinaries: { blender: okBin },
  });
  t.after(() => runner.dispose());

  const staticScene = join(workspace, "scenes", "_pi3d_static_scene_p1.json");
  const chunkPayload = join(workspace, "scenes", "_pi3d_render_chunk_bake01.json");
  const simCache = join(workspace, "scenes", "_sim_cache", "wind_abc.json");
  await writeFile(staticScene, "{}", "utf8");
  await writeFile(chunkPayload, "{}", "utf8");
  await writeFile(simCache, "{}", "utf8");

  const bakeView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "export_blend",
      args: {
        scene: "scenes/_pi3d_static_scene_p1.json",
        chunk: "scenes/_pi3d_render_chunk_bake01.json",
        simCache: "scenes/_sim_cache/wind_abc.json",
        output: "scenes/study.blend",
        reportOutput: "scenes/study.blend.report.json",
        bakeAnimation: true,
        fps: 24,
        firstFrame: 0,
        endExclusive: 192,
        width: 1920,
        height: 1080,
        overwrite: false,
        packResources: true,
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;

  assert.equal(bakeView.state, "done", bakeView.output);
  assert.deepEqual(bakeView.files, ["scenes/study.blend", "scenes/study.blend.report.json"]);
  assert.equal(await pathExists(staticScene), true, "shared static scene must persist");
  assert.equal(await pathExists(simCache), true, "persistent simulation cache must NOT be deleted");
  assert.equal(await pathExists(chunkPayload), false, "ephemeral chunk payload must be cleaned up");

  const argvLine = bakeView.output.split("\n").find(l => l.startsWith("ARGV_JSON "));
  assert.ok(argvLine);
  const parsed = JSON.parse(argvLine.slice("ARGV_JSON ".length)) as { post: string[] };
  assert.ok(parsed.post.includes("--bake-animation") && parsed.post.includes("1"));
  assert.ok(parsed.post.includes("--fps") && parsed.post.includes("24"));
  assert.ok(parsed.post.includes("--first-frame") && parsed.post.includes("0"));
  assert.ok(parsed.post.includes("--end-exclusive") && parsed.post.includes("192"));
  assert.ok(parsed.post.includes("--width") && parsed.post.includes("1920"));
  assert.ok(parsed.post.includes("--height") && parsed.post.includes("1080"));
  assert.ok(parsed.post.includes("--overwrite") && parsed.post.includes("0"));
  assert.ok(parsed.post.includes("--sim-cache") && parsed.post.includes("scenes/_sim_cache/wind_abc.json"));
  assert.ok(parsed.post.includes("--report-output") && parsed.post.includes("scenes/study.blend.report.json"));

  // simCache also passes through render_sequence and render_frame
  const seqView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "render_sequence",
      args: {
        scene: "scenes/_pi3d_static_scene_p1.json",
        simCache: "scenes/_sim_cache/wind_abc.json",
        outputDir: "scenes/renders/sim",
        outputMode: "frames",
        firstFrame: 0,
        endExclusive: 32,
        fps: 24,
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;
  assert.equal(seqView.state, "done", seqView.output);
  assert.match(seqView.output, /--sim-cache.*scenes\/_sim_cache\/wind_abc\.json/);

  // Multi-chunk export_blend passes repeated --chunk flags and cleans up all ephemeral chunk files
  const multiC0 = join(workspace, "scenes", "_pi3d_render_chunk_multi0.json");
  const multiC1 = join(workspace, "scenes", "_pi3d_render_chunk_multi1.json");
  await writeFile(multiC0, "{}", "utf8");
  await writeFile(multiC1, "{}", "utf8");
  const multiView = (await runner.call(
    PLUGIN,
    scopeOf(workspace),
    "jobs.start",
    {
      command: "export_blend",
      args: {
        scene: "scenes/_pi3d_static_scene_p1.json",
        chunks: ["scenes/_pi3d_render_chunk_multi0.json", "scenes/_pi3d_render_chunk_multi1.json"],
        output: "scenes/study_multi.blend",
        bakeAnimation: true,
        fps: 24,
        firstFrame: 0,
        endExclusive: 192,
      },
      waitMs: 10_000,
    },
    pkg,
  )) as JobView;
  assert.equal(multiView.state, "done", multiView.output);
  const multiArgvLine = multiView.output.split("\n").find(l => l.startsWith("ARGV_JSON "));
  assert.ok(multiArgvLine);
  const multiPost = (JSON.parse(multiArgvLine.slice("ARGV_JSON ".length)) as { post: string[] }).post;
  assert.equal(multiPost.filter(t => t === "--chunk").length, 2);
  assert.equal(await pathExists(multiC0), false, "ephemeral multi chunk 0 must be cleaned up");
  assert.equal(await pathExists(multiC1), false, "ephemeral multi chunk 1 must be cleaned up");

  // Reject unsafe / invalid P1 args
  for (const badArgs of [
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", firstFrame: 10, endExclusive: 10 },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", firstFrame: 0, endExclusive: 7201 },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", reportOutput: "../escape.json" },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", reportOutput: "scenes/report.py" },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", simCache: "../escape.json" },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", simCache: "scenes/sim.py" },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", chunk: "../escape.json" },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", chunks: [] },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", chunks: ["../escape.json"] },
    { scene: "scenes/a.pi3d", output: "scenes/a.blend", chunks: ["scenes/c.py"] },
  ]) {
    await assert.rejects(
      runner.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "export_blend", args: badArgs, waitMs: 5000 }, pkg),
      (e: { code?: string }) => e.code === "invalid_input",
      JSON.stringify(badArgs),
    );
  }
  await assert.rejects(
    runner.call(
      PLUGIN,
      scopeOf(workspace),
      "jobs.start",
      {
        command: "render_sequence",
        args: { scene: "scenes/a.pi3d", outputDir: "scenes/out", simCache: "../escape.json", firstFrame: 0, endExclusive: 12 },
        waitMs: 5000,
      },
      pkg,
    ),
    (e: { code?: string }) => e.code === "invalid_input",
  );
});
