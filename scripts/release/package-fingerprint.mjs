import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const NPM_RUNTIME_DIRS = ["src", "web/src", "web/public", "bin", "shared", "scripts/build"];
const NPM_RUNTIME_FILES = [
  "web/index.html",
  "web/tsconfig.json",
  "desktop/check-pty.cjs",
  "scripts/smoke/hosted-stopped-recovery.ts",
  "vite.config.ts",
  "tsconfig.json",
];

const DESKTOP_SHELL_DIRS = ["desktop/src", "desktop/icons", "desktop/runtime-manifest", "shared"];
const DESKTOP_SHELL_FILES = [
  "desktop/builder.cjs",
  "desktop/package.json",
  "desktop/update-project-key.pem",
  "scripts/desktop/prepare-desktop.mjs",
  "scripts/desktop/desktop-native.mjs",
  "scripts/desktop/package-desktop.mjs",
  "scripts/desktop/desktop-runtime-package.mjs",
  "scripts/desktop/desktop-signing.mjs",
  "scripts/build/build.mjs",
];

const NPM_EXCLUDED_DEV_DEPS = new Set([
  "@biomejs/biome",
  "@playwright/test",
  "electron",
  "electron-builder",
  "typescript",
]);

const DESKTOP_PACKAGE_DEV_DEPS = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "electron",
  "electron-builder",
  "esbuild",
];

export function isNpmRuntimeExcludedDevDependency(name) {
  if (typeof name !== "string") return true;
  return NPM_EXCLUDED_DEV_DEPS.has(name) || name.startsWith("@types/");
}

export function isDesktopShellPath(filename) {
  if (typeof filename !== "string") return false;
  const normalized = filename.replace(/\\/g, "/").replace(/^\.\//, "");
  if (DESKTOP_SHELL_FILES.includes(normalized)) return true;
  return DESKTOP_SHELL_DIRS.some(dir => normalized.startsWith(`${dir}/`));
}

function stableObject(value) {
  if (Array.isArray(value)) return value.map(stableObject);
  if (!value || typeof value !== "object") return value;
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (item !== undefined) sorted[key] = stableObject(item);
  }
  return sorted;
}

async function readJsonOptional(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

async function collectFiles(root, dirs, files) {
  const collected = new Set();

  async function walk(absPath) {
    let stats;
    try {
      stats = await lstat(absPath);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    if (stats.isSymbolicLink()) return;
    if (stats.isFile()) {
      const rel = relative(root, absPath).replace(/\\/g, "/");
      if (!rel.endsWith("/.DS_Store") && rel !== ".DS_Store") collected.add(rel);
      return;
    }
    if (!stats.isDirectory()) return;
    const entries = await readdir(absPath, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".DS_Store" || entry.name === "node_modules") continue;
      await walk(join(absPath, entry.name));
    }
  }

  for (const dir of dirs) await walk(join(root, dir));
  for (const file of files) await walk(join(root, file));
  return [...collected].sort();
}

function extractLockEntries(lock, packageNames) {
  if (!lock || typeof lock !== "object" || !lock.packages || typeof lock.packages !== "object") return {};
  const entries = {};
  for (const name of [...new Set(packageNames)].sort()) {
    const record = lock.packages[`node_modules/${name}`];
    if (!record || typeof record !== "object") continue;
    entries[name] = {
      version: typeof record.version === "string" ? record.version : null,
      integrity: typeof record.integrity === "string" ? record.integrity : null,
    };
  }
  return entries;
}

async function hashFingerprint(root, files, manifestSummary) {
  const hash = createHash("sha256");
  hash.update("manifest\0");
  hash.update(JSON.stringify(stableObject(manifestSummary)));
  hash.update("\0");
  for (const rel of files) {
    hash.update(`file:${rel}\0`);
    hash.update(await readFile(join(root, rel)));
    hash.update("\0");
  }
  return { fingerprint: hash.digest("hex"), files };
}

export async function computeNpmRuntimeFingerprint(root = process.cwd()) {
  const absRoot = resolve(root);
  const pkg = JSON.parse(await readFile(join(absRoot, "package.json"), "utf8"));
  const lock = await readJsonOptional(join(absRoot, "package-lock.json"));

  const bundledDevDeps = {};
  for (const [name, range] of Object.entries(pkg.devDependencies ?? {}).sort()) {
    if (!isNpmRuntimeExcludedDevDependency(name)) bundledDevDeps[name] = range;
  }

  const lockedNames = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(bundledDevDeps),
  ];

  const manifestSummary = {
    schema: 1,
    kind: "npm-runtime",
    name: pkg.name ?? null,
    type: pkg.type ?? null,
    imports: pkg.imports ?? null,
    bin: pkg.bin ?? null,
    engines: pkg.engines ?? null,
    files: pkg.files ?? null,
    publishConfig: pkg.publishConfig ?? null,
    piExtensions: pkg.pi?.extensions ?? null,
    piWebappDesktopProtocol: pkg.piWebappDesktopProtocol ?? null,
    piWebappDataVersion: pkg.piWebappDataVersion ?? null,
    piWebappHostedRuntime: pkg.piWebappHostedRuntime ?? null,
    scripts: {
      build: pkg.scripts?.build ?? null,
      "build:web": pkg.scripts?.["build:web"] ?? null,
      "build:extension": pkg.scripts?.["build:extension"] ?? null,
      postinstall: pkg.scripts?.postinstall ?? null,
    },
    dependencies: pkg.dependencies ?? {},
    peerDependencies: pkg.peerDependencies ?? {},
    bundledDevDependencies: bundledDevDeps,
    lock: extractLockEntries(lock, lockedNames),
  };

  const files = await collectFiles(absRoot, NPM_RUNTIME_DIRS, NPM_RUNTIME_FILES);
  return hashFingerprint(absRoot, files, manifestSummary);
}

export async function computeDesktopShellFingerprint(root = process.cwd()) {
  const absRoot = resolve(root);
  const pkg = JSON.parse(await readFile(join(absRoot, "package.json"), "utf8"));
  const lock = await readJsonOptional(join(absRoot, "package-lock.json"));

  const desktopDevDeps = {};
  for (const name of DESKTOP_PACKAGE_DEV_DEPS) {
    if (pkg.devDependencies && Object.hasOwn(pkg.devDependencies, name)) {
      desktopDevDeps[name] = pkg.devDependencies[name];
    }
  }

  const lockedNames = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(desktopDevDeps)];

  const manifestSummary = {
    schema: 1,
    kind: "desktop-shell",
    name: pkg.name ?? null,
    piWebappDesktopProtocol: pkg.piWebappDesktopProtocol ?? null,
    dependencies: pkg.dependencies ?? {},
    desktopDevDependencies: desktopDevDeps,
    lock: extractLockEntries(lock, lockedNames),
  };

  const files = await collectFiles(absRoot, DESKTOP_SHELL_DIRS, DESKTOP_SHELL_FILES);
  return hashFingerprint(absRoot, files, manifestSummary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2] || "npm";
  if (mode !== "npm" && mode !== "desktop") {
    throw new Error(`Usage: node scripts/release/package-fingerprint.mjs [npm|desktop]`);
  }
  const result = mode === "desktop"
    ? await computeDesktopShellFingerprint(process.cwd())
    : await computeNpmRuntimeFingerprint(process.cwd());
  console.log(JSON.stringify({ mode, fingerprint: result.fingerprint, fileCount: result.files.length }));
}
