import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));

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
