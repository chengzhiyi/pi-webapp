import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

async function files(root, prefix = "") {
  const output = [];
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isSymbolicLink()) throw new Error("Release artifacts must not contain symlinks");
    if (item.isDirectory()) output.push(...(await files(root, path)));
    else if (item.isFile()) output.push(path);
  }
  return output.sort();
}

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Minifiers pick their own quote style (esbuild emits "…", Oxc emits `…`), so accept any plain string literal. */
const hasStringLiteral = (code, value) =>
  [JSON.stringify(value), `'${value}'`, `\`${value}\``].some((literal) => code.includes(literal));

export async function verifyPackageArtifacts(packageRoot, archiveRoot) {
  const info = JSON.parse(await readFile(join(archiveRoot, "build-info.json"), "utf8"));
  if (
    typeof info.buildId !== "string" ||
    !/^[\w-]{1,80}$/.test(info.buildId) ||
    typeof info.release !== "string" ||
    !info.release.startsWith("pi-webapp@") ||
    !info.release.endsWith(`+${info.buildId}`)
  ) {
    throw new Error("Invalid archived release identity");
  }
  for (const file of await files(packageRoot)) {
    const segments = file.split("/");
    if (file.endsWith(".map") || segments.includes(".diagnostics-maps") || segments.includes(".sentry-artifacts")) {
      throw new Error("Private source maps leaked into the npm package");
    }
  }
  const output = { release: info.release, buildId: info.buildId, nodeMaps: [], browserMaps: [] };
  for (const [side, publicPath] of [
    ["node", "dist"],
    ["browser", "web/dist"],
  ]) {
    const archived = (await files(join(archiveRoot, side))).filter((file) => !file.endsWith(".map"));
    const packaged = await files(join(packageRoot, publicPath));
    if (JSON.stringify(archived) !== JSON.stringify(packaged)) {
      throw new Error(`${side}: package assets differ from archived build assets`);
    }
    let identityFound = false;
    for (const file of archived) {
      const original = await readFile(join(archiveRoot, side, file));
      const shipped = await readFile(join(packageRoot, publicPath, file));
      if (sha256(original) !== sha256(shipped)) {
        throw new Error(`${side}: packaged asset changed after build`);
      }
      if (!file.endsWith(".js")) continue;
      const code = shipped.toString("utf8");
      const map = JSON.parse(await readFile(join(archiveRoot, side, `${file}.map`), "utf8"));
      if (map.version !== 3) throw new Error(`${side}: invalid source map version for ${file}`);
      output[`${side}Maps`].push(`${file}.map`);
      if (hasStringLiteral(code, info.release) && hasStringLiteral(code, info.buildId)) identityFound = true;
    }
    if (!identityFound || output[`${side}Maps`].length === 0) {
      throw new Error(`${side}: JavaScript lacks the archived release/build identity`);
    }
    output[`${side}Maps`].sort();
  }
  return output;
}
