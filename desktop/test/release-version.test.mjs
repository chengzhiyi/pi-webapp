import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const builder = require("../builder.cjs");

test("the shared version helper is independently importable from the packaged desktop shell and npm allowlist", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-shell-version-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.ok(builder.files.includes("dist/main.mjs"), "bundled desktop main must enter app.asar");
  for (const name of ["managed-release.mjs", "release-version.mjs"]) {
    await cp(new URL(`../../shared/release/${name}`, import.meta.url), join(root, name));
  }
  const managed = await import(pathToFileURL(join(root, "managed-release.mjs")).href);
  assert.equal(managed.desktopProtocolVersion, 1);
  const version = await import(pathToFileURL(join(root, "release-version.mjs")).href);
  assert.ok(version.compareVersions("0.2.0-alpha.10", "0.2.0-alpha.2") > 0);
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.files.includes("shared"));
  const prepare = await readFile(new URL("../../scripts/desktop/prepare-desktop.mjs", import.meta.url), "utf8");
  assert.match(prepare, /"shared"/);
  assert.match(prepare, /import \{ applyRuntimePackageIdentity \} from "\.\/desktop-runtime-package\.mjs"/);
  assert.match(prepare, /applyRuntimePackageIdentity\(manifest, pkg\)/); // Values are exercised by runtime-package.test.mjs.
});

test("desktop build outputs the exact main entry declared by desktop/package.json and builder.cjs", async () => {
  const desktopPkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(desktopPkg.main, "dist/main.mjs");
  assert.ok(builder.files.includes(desktopPkg.main));
  const buildScript = await readFile(new URL("../../scripts/build/build.mjs", import.meta.url), "utf8");
  assert.match(buildScript, /outfile:\s*resolve\(root,\s*"desktop\/dist\/main\.mjs"\)/);
});
