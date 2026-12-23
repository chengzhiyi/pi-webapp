import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-ignore Build helper is intentionally JavaScript, outside the runtime bundle.
import { prepareSourceMaps } from "../../scripts/build/build-config.mjs";

test("private source maps validate version 3 and reject missing maps unless repairing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-diag-maps-"));
  try {
    await writeFile(join(directory, "app.js"), "console.log(1);");
    await writeFile(join(directory, "app.js.map"), JSON.stringify({ version: 3, sources: ["main.ts"], mappings: "" }));
    await prepareSourceMaps(directory);
    await writeFile(join(directory, "app.js.map"), JSON.stringify({ version: 2, sources: ["main.ts"], mappings: "" }));
    await assert.rejects(prepareSourceMaps(directory, true), /Invalid source map version/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a bundler chunk without sources gets a valid empty v3 map during repair", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-diag-maps-"));
  try {
    await writeFile(join(directory, "rolldown-runtime-abc.js"), "var e=Object.create;");
    await assert.rejects(prepareSourceMaps(directory), /Missing source map for rolldown-runtime-abc\.js/);
    await prepareSourceMaps(directory, true);
    const map = JSON.parse(await readFile(join(directory, "rolldown-runtime-abc.js.map"), "utf8"));
    assert.deepEqual(map, { version: 3, file: "rolldown-runtime-abc.js", sources: [], names: [], mappings: "" });
    await prepareSourceMaps(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
