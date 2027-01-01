import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));
const PROTOCOL_PACKAGE = "@chengzhiyi/pi-web-protocol";
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+$/;

export async function verifyInstalledProtocol(rootDir = root) {
  const pkg = JSON.parse(await readFile(resolve(rootDir, "package.json"), "utf8"));
  const specifier = pkg.devDependencies?.[PROTOCOL_PACKAGE] ?? pkg.dependencies?.[PROTOCOL_PACKAGE];
  if (typeof specifier !== "string" || specifier.length === 0) {
    throw new Error(`Missing ${PROTOCOL_PACKAGE} dependency in package.json`);
  }

  const lock = JSON.parse(await readFile(resolve(rootDir, "package-lock.json"), "utf8"));
  const lockRootSpec =
    lock.packages?.[""]?.devDependencies?.[PROTOCOL_PACKAGE] ??
    lock.packages?.[""]?.dependencies?.[PROTOCOL_PACKAGE];
  if (typeof lockRootSpec === "string" && lockRootSpec !== specifier) {
    throw new Error(
      `package-lock.json ${PROTOCOL_PACKAGE} (${lockRootSpec}) does not match package.json pin (${specifier}). Update package-lock.json and run "npm ci" before building.`,
    );
  }

  const lockEntry = lock.packages?.[`node_modules/${PROTOCOL_PACKAGE}`];
  const lockVersion =
    lockEntry?.link === true && typeof lockEntry.resolved === "string"
      ? lock.packages?.[lockEntry.resolved]?.version
      : lockEntry?.version;

  let expected;
  if (EXACT_SEMVER_RE.test(specifier)) {
    if (lockVersion !== specifier) {
      throw new Error(
        `package-lock.json ${PROTOCOL_PACKAGE} (${lockVersion ?? "missing"}) does not match package.json pin (${specifier}). Update package-lock.json and run "npm ci" before building.`,
      );
    }
    expected = specifier;
  } else if (typeof lockVersion === "string" && lockVersion.length > 0) {
    expected = lockVersion;
  } else {
    throw new Error(
      `package-lock.json is missing a resolved version for ${PROTOCOL_PACKAGE} (${specifier}). Update package-lock.json and run "npm ci" before building.`,
    );
  }

  let installedPkg;
  try {
    installedPkg = JSON.parse(
      await readFile(resolve(rootDir, `node_modules/${PROTOCOL_PACKAGE}/package.json`), "utf8"),
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new Error(
        `Installed ${PROTOCOL_PACKAGE} is missing (expected ${expected} from package.json/package-lock.json). Run "npm ci" before building.`,
      );
    }
    throw error;
  }

  const installed = installedPkg.version;
  if (installed !== expected) {
    throw new Error(
      `Installed ${PROTOCOL_PACKAGE}@${installed ?? "unknown"} does not match pinned ${expected} in package.json/package-lock.json. Run "npm ci" to synchronize node_modules before building.`,
    );
  }

  return { specifier, expected, installed };
}

export function nodeSourceMapPlugin(output) {
  return {
    name: "prepare-node-source-maps",
    setup(builder) {
      builder.onEnd(async (result) => {
        if (result.errors.length === 0) await prepareSourceMaps(output, true);
      });
    },
  };
}

/**
 * Normalize private source maps for offline symbolication (without Sentry Debug IDs).
 * Owned sources are rewritten to stable `app:///...` repository-relative paths, and
 * source-less bundler helper chunks get valid empty v3 maps so every shipped JS asset
 * has a matching private map in `.diagnostics-maps/<buildId>/`.
 */
export async function prepareSourceMaps(directory, repairMissing = false) {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = new Set(entries.map((entry) => entry.name));
  for (const entry of entries) {
    const file = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      await prepareSourceMaps(file, repairMissing);
      continue;
    }
    if (entry.name.endsWith(".js") && !names.has(`${entry.name}.map`)) {
      if (!repairMissing) throw new Error(`Missing source map for ${entry.name}`);
      await writeFile(
        `${file}.map`,
        JSON.stringify({ version: 3, file: entry.name, sources: [], names: [], mappings: "" }),
      );
      continue;
    }
    if (!entry.name.endsWith(".js.map")) continue;
    const map = JSON.parse(await readFile(file, "utf8"));
    if (map.version !== 3) throw new Error(`Invalid source map version for ${entry.name}`);
    let changed = false;
    if (repairMissing && Array.isArray(map.sources)) {
      map.sources = map.sources.map((source) => {
        if (typeof source !== "string" || /^[a-z]+:/i.test(source)) return source;
        const owned = relative(root, resolve(dirname(file), map.sourceRoot || "", source)).replace(/\\/g, "/");
        if (!/^(?:web\/src|src|shared|extension)\//.test(owned)) return source;
        changed = true;
        return `app:///${owned}`;
      });
    }
    if (changed) await writeFile(file, JSON.stringify(map));
  }
}

export async function buildInfo() {
  const hash = createHash("sha256");
  async function visit(path) {
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = resolve(path, entry.name);
      if (entry.isDirectory()) await visit(file);
      else {
        hash.update(relative(root, file));
        hash.update(await readFile(file));
      }
    }
  }
  for (const folder of ["src", "web/src", "shared", "scripts"]) await visit(resolve(root, folder));
  for (const name of ["package.json", "package-lock.json", "vite.config.ts"]) {
    hash.update(await readFile(resolve(root, name)));
  }
  const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  const buildId = hash.digest("hex").slice(0, 20);
  return { buildId, release: `pi-webapp@${version}+${buildId}` };
}
