import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error Build helper is intentionally JavaScript, outside the runtime bundle.
import { prepareSourceMaps, verifyInstalledProtocol } from "../../scripts/build/build-config.mjs";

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

async function writeProtocolFixture(
  directory: string,
  options: {
    manifestSpec?: string;
    lockRootSpec?: string;
    lockEntry?: Record<string, unknown>;
    lockExtraPackages?: Record<string, Record<string, unknown>>;
    installedVersion?: string | null;
  },
) {
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      devDependencies: options.manifestSpec === undefined ? {} : { "@chengzhiyi/pi-web-protocol": options.manifestSpec },
    }),
  );
  const packages: Record<string, unknown> = {
    "": {
      devDependencies:
        options.lockRootSpec === undefined ? {} : { "@chengzhiyi/pi-web-protocol": options.lockRootSpec },
    },
    ...(options.lockExtraPackages ?? {}),
  };
  if (options.lockEntry !== undefined) {
    packages["node_modules/@chengzhiyi/pi-web-protocol"] = options.lockEntry;
  }
  await writeFile(join(directory, "package-lock.json"), JSON.stringify({ packages }));
  if (options.installedVersion !== null && options.installedVersion !== undefined) {
    const installedDir = join(directory, "node_modules/@chengzhiyi/pi-web-protocol");
    await mkdir(installedDir, { recursive: true });
    await writeFile(
      join(installedDir, "package.json"),
      JSON.stringify({ name: "@chengzhiyi/pi-web-protocol", version: options.installedVersion }),
    );
  }
}

test("verifyInstalledProtocol rejects stale node_modules protocol versions before bundling", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-web-protocol-skew-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  await writeProtocolFixture(directory, {
    manifestSpec: "0.3.8",
    lockRootSpec: "0.3.8",
    lockEntry: { version: "0.3.8" },
    installedVersion: "0.3.7",
  });

  await assert.rejects(
    verifyInstalledProtocol(directory),
    /0\.3\.7.*0\.3\.8.*npm ci/s,
  );
});

test("verifyInstalledProtocol rejects lockfile drift and missing installed protocol packages", async (t) => {
  const lockSkewDir = await mkdtemp(join(tmpdir(), "pi-web-protocol-lock-skew-"));
  t.after(() => rm(lockSkewDir, { recursive: true, force: true }));
  await writeProtocolFixture(lockSkewDir, {
    manifestSpec: "0.3.8",
    lockRootSpec: "0.3.7",
    lockEntry: { version: "0.3.7" },
    installedVersion: "0.3.7",
  });
  await assert.rejects(verifyInstalledProtocol(lockSkewDir), /package-lock\.json.*0\.3\.8/i);

  const missingDir = await mkdtemp(join(tmpdir(), "pi-web-protocol-missing-"));
  t.after(() => rm(missingDir, { recursive: true, force: true }));
  await writeProtocolFixture(missingDir, {
    manifestSpec: "0.3.8",
    lockRootSpec: "0.3.8",
    lockEntry: { version: "0.3.8" },
    installedVersion: null,
  });
  await assert.rejects(verifyInstalledProtocol(missingDir), /missing.*0\.3\.8.*npm ci/is);
});

test("verifyInstalledProtocol accepts matching exact pins, file snapshots, and linked bootstrap checkouts", async (t) => {
  const exactDir = await mkdtemp(join(tmpdir(), "pi-web-protocol-exact-"));
  t.after(() => rm(exactDir, { recursive: true, force: true }));
  await writeProtocolFixture(exactDir, {
    manifestSpec: "0.3.8",
    lockRootSpec: "0.3.8",
    lockEntry: { version: "0.3.8" },
    installedVersion: "0.3.8",
  });
  assert.deepEqual(await verifyInstalledProtocol(exactDir), {
    specifier: "0.3.8",
    expected: "0.3.8",
    installed: "0.3.8",
  });

  const snapshotDir = await mkdtemp(join(tmpdir(), "pi-web-protocol-snapshot-"));
  t.after(() => rm(snapshotDir, { recursive: true, force: true }));
  await writeProtocolFixture(snapshotDir, {
    manifestSpec: "file:vendor/protocol-0.4.0-dev.0.tgz",
    lockRootSpec: "file:vendor/protocol-0.4.0-dev.0.tgz",
    lockEntry: { version: "0.4.0-dev.0", resolved: "file:vendor/protocol-0.4.0-dev.0.tgz" },
    installedVersion: "0.4.0-dev.0",
  });
  assert.deepEqual(await verifyInstalledProtocol(snapshotDir), {
    specifier: "file:vendor/protocol-0.4.0-dev.0.tgz",
    expected: "0.4.0-dev.0",
    installed: "0.4.0-dev.0",
  });

  const linkedDir = await mkdtemp(join(tmpdir(), "pi-web-protocol-linked-"));
  t.after(() => rm(linkedDir, { recursive: true, force: true }));
  await writeProtocolFixture(linkedDir, {
    manifestSpec: "file:.ci/pi-extensions/packages/protocol",
    lockRootSpec: "file:.ci/pi-extensions/packages/protocol",
    lockEntry: { resolved: ".ci/pi-extensions/packages/protocol", link: true },
    lockExtraPackages: {
      ".ci/pi-extensions/packages/protocol": { version: "0.3.8" },
    },
    installedVersion: "0.3.8",
  });
  assert.deepEqual(await verifyInstalledProtocol(linkedDir), {
    specifier: "file:.ci/pi-extensions/packages/protocol",
    expected: "0.3.8",
    installed: "0.3.8",
  });
});

test("verifyInstalledProtocol passes on the active repository checkout", async () => {
  const result = await verifyInstalledProtocol();
  assert.equal(result.installed, result.expected);
});
