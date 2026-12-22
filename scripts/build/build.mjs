import { build as viteBuild } from "vite";
import { build as esbuild } from "esbuild";
import { sentryEsbuildPlugin } from "@sentry/esbuild-plugin";
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { root, buildInfo, sentryBuildOptions, prepareSourceMaps, nodeSourceMapPlugin } from "./build-config.mjs";

const side = process.argv[2] ?? "all";
if (!["all", "browser", "node", "desktop"].includes(side)) throw new Error("Unknown build target");
if (process.argv.includes("--sentry")) process.env.PI_WEB_SENTRY_UPLOAD = "true";
const info = await buildInfo();
// Validate both destinations before writing build output in the release command.
if (process.env.PI_WEB_SENTRY_UPLOAD === "true") {
  sentryBuildOptions("browser", info, "web/dist");
  sentryBuildOptions("node", info, "dist");
}
const archive = resolve(root, ".sentry-artifacts", info.buildId);
async function stripMaps(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await stripMaps(path);
    else if (entry.name.endsWith(".map")) await rm(path);
  }
}
async function preserveAndStrip(output, name) {
  await prepareSourceMaps(output);
  await mkdir(archive, { recursive: true });
  await cp(output, resolve(archive, name), { recursive: true });
  await writeFile(resolve(archive, "build-info.json"), JSON.stringify(info, null, 2));
  await stripMaps(output);
}

async function atomicSwapDir(staging, target) {
  const backup = `${target}.prev-${process.pid}-${Date.now()}`;
  let movedBackup = false;
  try {
    await rename(target, backup);
    movedBackup = true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  try {
    await rename(staging, target);
  } catch (error) {
    if (movedBackup) await rename(backup, target).catch(() => {});
    throw error;
  }
  if (movedBackup) await rm(backup, { recursive: true, force: true }).catch(() => {});
}

if (side === "all" || side === "browser") {
  const target = resolve(root, "web/dist");
  const staging = resolve(root, `web/.dist-staging-${process.pid}-${Date.now()}`);
  const prevOutDir = process.env.PI_WEB_OUT_DIR;
  process.env.PI_WEB_OUT_DIR = staging;
  try {
    await viteBuild();
    await preserveAndStrip(staging, "browser");
    await atomicSwapDir(staging, target);
  } finally {
    if (prevOutDir === undefined) delete process.env.PI_WEB_OUT_DIR;
    else process.env.PI_WEB_OUT_DIR = prevOutDir;
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
if (side === "all" || side === "node") {
  // Only runtime dependencies and Pi's host-provided peers stay external. Everything else the server imports
  // (the Sentry SDK, the protocol package) is bundled, so installs never download it.
  const pkg = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  const external = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})];
  try {
    await esbuild({
      // The worker is a separate ESM entry; plugins are never imported into the host realm.
      entryPoints: { extension: resolve(root, "src/adapters/pi/extension.ts"), "hosted-worker": resolve(root, "src/server/plugins/hosted/runtime/worker-entry.ts"), "hosted-recovery": resolve(root, "scripts/smoke/hosted-stopped-recovery.ts") },
      bundle: true, platform: "node", format: "esm", target: "node22", external, minify: true,
      outdir: resolve(root, "dist"), sourcemap: "external",
      define: { __PI_WEB_RELEASE__: JSON.stringify(info.release), __PI_WEB_BUILD_ID__: JSON.stringify(info.buildId) },
      plugins: [{ name: "bundle-local-protocol", setup(builder) {
        builder.onResolve({ filter: /^@chengzhiyi\/pi-web-protocol$/ }, () => ({ path: fileURLToPath(import.meta.resolve("@chengzhiyi/pi-web-protocol")) }));
      } }, nodeSourceMapPlugin(resolve(root, "dist")), sentryEsbuildPlugin(sentryBuildOptions("node", info, resolve(root, "dist")))],
    });
    await preserveAndStrip(resolve(root, "dist"), "node");
  } finally { await stripMaps(resolve(root, "dist")).catch(() => {}); }
}
if (side === "all" || side === "desktop") {
  await rm(resolve(root, "desktop/dist"), { recursive: true, force: true });
  await esbuild({
    entryPoints: [resolve(root, "desktop/src/main.mjs")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron"],
    outfile: resolve(root, "desktop/dist/main.mjs"),
  });
}
console.log(`Built ${info.release}; private source maps: .sentry-artifacts/${info.buildId}`);
