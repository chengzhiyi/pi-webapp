import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { HostedPluginInstaller } from "../../src/server/plugins/hosted/lifecycle/installer.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { HostedDevSources } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import type { OfficialPlugin } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import type { HostedPluginPolicy } from "../../src/server/plugins/hosted/catalog/plugin-policies.ts";
import { sha256 } from "../../src/server/plugins/hosted/state/resources.ts";

const ID = "@example/dev-switchback-fixture";

function makePlugin(requiredCapabilities: string[] = ["state"]): OfficialPlugin {
  return {
    id: ID,
    name: "Dev Switchback Fixture",
    description: { zh: "测试插件", en: "Fixture plugin" },
    registry: "https://registry.npmjs.org",
    recommendedVersion: "0.1.0",
    requiredCapabilities,
  };
}

function makePolicy(tools: Record<string, string> = { fixture_read: "read" }): HostedPluginPolicy {
  const readonlyActions = Object.values(tools);
  return {
    tools,
    readonlyActions,
    actions: [...readonlyActions, "sync"],
    checkpointActions: ["sync"],
    contribution: {
      entry: { label: "Fixture", description: { zh: "测试", en: "Fixture" }, kind: "workspace", category: "workspace" },
      panels: ["workspace", "editor"],
      artifactTools: [],
      toolViews: [],
      panelAlias: { prefix: "fixture:", kind: "editor", title: "Fixture" },
    },
  };
}

async function writeDevDir(
  dir: string,
  options: {
    version?: string;
    hostRange?: string;
    capabilities?: string[];
    tools?: Array<{ name: string; action: string }>;
  } = {},
) {
  await mkdir(join(dir, "dist"), { recursive: true });
  const capabilities = options.capabilities ?? ["state"];
  const tools = (options.tools ?? [{ name: "fixture_read", action: "read" }]).map(t => ({
    name: t.name,
    action: t.action,
    readonly: true,
    label: t.name,
    description: t.name,
    parameters: { type: "object", properties: {} },
  }));
  const manifest = {
    apiVersion: 2,
    hostRange: options.hostRange ?? ">=0.1.0 <1.0.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities,
  };
  const runtimeSrc = `export const createRuntime=ctx=>({describe:()=>({tools:${JSON.stringify(tools)}}),health:()=>({ok:true}),invoke:()=>({version:ctx.version}),dispose(){}})`;
  const frameSrc = `<!doctype html><html><body>${options.version ?? "0.1.0"}</body></html>`;
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: ID,
    version: options.version ?? "0.1.0",
    type: "module",
    piWebapp: manifest,
  }));
  await writeFile(join(dir, "dist/runtime.js"), runtimeSrc);
  await writeFile(join(dir, "dist/frame.html"), frameSrc);
  await writeFile(join(dir, "dist/resources.json"), JSON.stringify({
    version: 1,
    files: [
      { path: "./dist/runtime.js", mime: "text/javascript", bytes: Buffer.byteLength(runtimeSrc), sha256: sha256(runtimeSrc) },
      { path: "./dist/frame.html", mime: "text/html", bytes: Buffer.byteLength(frameSrc), sha256: sha256(frameSrc) },
    ],
  }));
}

function makeTarball(
  version: string,
  options: {
    capabilities?: string[];
    tools?: Array<{ name: string; action: string }>;
  } = {},
) {
  const capabilities = options.capabilities ?? ["state"];
  const tools = (options.tools ?? [{ name: "fixture_read", action: "read" }]).map(t => ({
    name: t.name,
    action: t.action,
    readonly: true,
    label: t.name,
    description: t.name,
    parameters: { type: "object", properties: {} },
  }));
  const manifest = {
    apiVersion: 2,
    hostRange: ">=0.1.0 <1.0.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities,
  };
  const files = [
    { path: "dist/runtime.js", mime: "text/javascript", content: `export const createRuntime=ctx=>({describe:()=>({tools:${JSON.stringify(tools)}}),health:()=>({ok:true}),invoke:()=>({version:ctx.version}),dispose(){}})` },
    { path: "dist/frame.html", mime: "text/html", content: `<!doctype html><html><body>${version}</body></html>` },
  ];
  const entries = [
    { path: "package/package.json", content: JSON.stringify({ name: ID, version, type: "module", piWebapp: manifest }) },
    { path: "package/dist/resources.json", content: JSON.stringify({ version: 1, files: files.map(f => ({ path: f.path, mime: f.mime, bytes: Buffer.byteLength(f.content), sha256: createHash("sha256").update(f.content).digest("hex") })) }) },
    ...files.map(f => ({ path: "package/" + f.path, content: f.content })),
  ];
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.content);
    const h = Buffer.alloc(512);
    h.write(e.path, 0, 100);
    h.write("0000600\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.fill(32, 148, 156);
    h.write("0", 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    h.write([...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  const bytes = gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
  const tarballUrl = `https://registry.npmjs.org/${encodeURIComponent(ID)}-${version}.tgz`;
  return {
    bytes,
    tarballUrl,
    release: {
      name: ID,
      version,
      piWebapp: manifest,
      dist: { tarball: tarballUrl, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") },
    },
  };
}

async function buildWorker(root: string): Promise<string> {
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  return workerEntry;
}

test("installDevDirectory re-validates hostRange and requiredCapabilities on cached content hit", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dev-cache-compat-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "plugin");
  await writeDevDir(dir, { hostRange: ">=0.1.0 <0.2.0", capabilities: ["state"] });

  const store = join(root, "packages");
  const initialInstaller = new HostedPluginInstaller({ root: store, hostVersion: "0.1.68", catalog: [makePlugin(["state"])] });
  const installed = await initialInstaller.installDevDirectory(ID, dir);
  assert.match(installed.version, /^0\.1\.\d+$/);

  // Host upgrades its reviewed catalog to require an additional capability (e.g. pi-3d adding tool.images).
  const stricterCapInstaller = new HostedPluginInstaller({ root: store, hostVersion: "0.1.69-alpha.8", catalog: [makePlugin(["state", "tool.images"])] });
  await assert.rejects(
    stricterCapInstaller.installDevDirectory(ID, dir),
    { code: "incompatible_plugin" },
    "cached dev package missing newly required capabilities must be rejected",
  );

  // Host upgrades past package hostRange.
  const outOfRangeInstaller = new HostedPluginInstaller({ root: store, hostVersion: "0.2.0", catalog: [makePlugin(["state"])] });
  await assert.rejects(
    outOfRangeInstaller.installDevDirectory(ID, dir),
    { code: "incompatible_plugin" },
    "cached dev package outside hostRange must be rejected",
  );
});

test("dev update does not silently return unchanged when plugin failed at startup due to unreviewed_tool", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dev-update-failed-")));
  const workerEntry = await buildWorker(root);
  const devDir = join(root, "dev-plugin");
  await writeDevDir(devDir, { tools: [{ name: "fixture_read", action: "read" }] });

  const hostedRoot = join(root, "hosted");
  const devRoots = new Map([[ID, devDir]]);
  const devSources = new HostedDevSources({ env: {}, configPath: join(root, "none.json") });

  // 1. Start on older host policy (1 tool) and enable the dev plugin.
  const firstHost = new HostedPluginIntegration({
    root: hostedRoot,
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [makePlugin(["state"])],
    policies: new Map([[ID, makePolicy({ fixture_read: "read" })]]),
    devRoots,
    dev: devSources,
    resolveSession: () => null,
  });
  await firstHost.start();
  await firstHost.manage({ pluginId: ID, operation: "install" });
  const enabled = (await firstHost.manage({ pluginId: ID, operation: "enable" })).plugins.find(p => p.pluginId === ID)!;
  assert.ok(enabled.runningVersion);
  await firstHost.shutdown();

  // 2. Host upgrades policy to map fixture_read to a new reviewed action while local dev dir still exports the old action.
  const upgradedHost = new HostedPluginIntegration({
    root: hostedRoot,
    hostVersion: "0.1.69-alpha.8",
    workerEntry,
    ownerId: "owner-1",
    catalog: [makePlugin(["state"])],
    policies: new Map([[ID, makePolicy({ fixture_read: "read_v2", fixture_look: "look" })]]),
    devRoots,
    dev: devSources,
    resolveSession: () => null,
  });
  t.after(async () => {
    upgradedHost.adapter.thaw();
    await upgradedHost.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  await upgradedHost.start();
  let card = (await upgradedHost.inventory()).plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, null);
  assert.equal(card.errorCode, "unreviewed_tool");

  // 3. Clicking Update while dev dir is still outdated must re-attempt activation and surface unreviewed_tool, not report up-to-date.
  await assert.rejects(
    upgradedHost.manage({ pluginId: ID, operation: "update" }),
    { code: "unreviewed_tool" },
  );
  card = (await upgradedHost.inventory()).plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, null);
  assert.equal(card.errorCode, "unreviewed_tool");
  assert.equal(card.updateDiagnostic?.status, "failed");
  assert.equal(card.updateDiagnostic?.code, "unreviewed_tool");

  // 4. Rebuild dev dir with the updated reviewed tool mapping -> Update now succeeds and activates the live worker.
  await writeDevDir(devDir, {
    tools: [
      { name: "fixture_read", action: "read_v2" },
      { name: "fixture_look", action: "look" },
    ],
  });
  const recovered = (await upgradedHost.manage({ pluginId: ID, operation: "update" })).plugins.find(p => p.pluginId === ID)!;
  assert.ok(recovered.runningVersion);
  assert.equal(recovered.errorCode, undefined);
  assert.equal(recovered.updateDiagnostic?.status, "up-to-date");
});

test("removing a plugin from dev roots allows check and update to switch back to npm release while keeping npm downgrade guard", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dev-switchback-npm-")));
  const workerEntry = await buildWorker(root);
  const devDir = join(root, "dev-plugin");
  await writeDevDir(devDir, { version: "0.1.0", capabilities: ["state"], tools: [{ name: "fixture_read", action: "read" }] });

  const hostedRoot = join(root, "hosted");
  const devRoots = new Map([[ID, devDir]]);
  const devSources = new HostedDevSources({ env: {}, configPath: join(root, "none.json") });

  const npm014 = makeTarball("0.1.4", {
    capabilities: ["state", "tool.images"],
    tools: [
      { name: "fixture_read", action: "read" },
      { name: "fixture_look", action: "look" },
    ],
  });
  const npm013 = makeTarball("0.1.3", {
    capabilities: ["state", "tool.images"],
    tools: [
      { name: "fixture_read", action: "read" },
      { name: "fixture_look", action: "look" },
    ],
  });
  let published: Record<string, typeof npm014.release> = { "0.1.4": npm014.release };

  // 1. Install and enable old local dev build (receives synthetic high patch e.g. 0.1.30xxxxxx).
  const firstHost = new HostedPluginIntegration({
    root: hostedRoot,
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [makePlugin(["state"])],
    policies: new Map([[ID, makePolicy({ fixture_read: "read" })]]),
    devRoots,
    dev: devSources,
    resolveSession: () => null,
  });
  await firstHost.start();
  await firstHost.manage({ pluginId: ID, operation: "install" });
  const devEnabled = (await firstHost.manage({ pluginId: ID, operation: "enable" })).plugins.find(p => p.pluginId === ID)!;
  assert.ok(devEnabled.runningVersion);
  const devVer = devEnabled.runningVersion!;
  assert.ok(Number(devVer.split(".")[2]) > 1000, `expected synthetic high dev patch, got ${devVer}`);
  await firstHost.shutdown();

  // 2. Same host version restarts with stricter catalog/policy after user removes plugin from devRoots to switch back to npm.
  devRoots.delete(ID);
  const upgradedHost = new HostedPluginIntegration({
    root: hostedRoot,
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [makePlugin(["state", "tool.images"])],
    policies: new Map([[ID, makePolicy({ fixture_read: "read", fixture_look: "look" })]]),
    devRoots,
    dev: devSources,
    resolveSession: () => null,
    fetch: (async (url: string | URL | Request) => {
      const text = String(url);
      if (text === npm014.tarballUrl) return new Response(new Uint8Array(npm014.bytes));
      if (text === npm013.tarballUrl) return new Response(new Uint8Array(npm013.bytes));
      return new Response(JSON.stringify({ versions: published }));
    }) as typeof fetch,
  });
  t.after(async () => {
    upgradedHost.adapter.thaw();
    await upgradedHost.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  await upgradedHost.start();
  let card = (await upgradedHost.inventory()).plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, null);
  assert.equal(card.errorCode, "incompatible_plugin");

  // 3. Check updates discovers npm 0.1.4 despite installed dev version 0.1.30xxxxxx.
  card = (await upgradedHost.manage({ pluginId: ID, operation: "check" })).plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.availableVersion, "0.1.4");
  assert.equal(card.updateDiagnostic?.status, "available");

  // 4. Clicking Update downloads, installs, and activates npm 0.1.4 cleanly without requiring uninstall.
  card = (await upgradedHost.manage({ pluginId: ID, operation: "update" })).plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, "0.1.4");
  assert.equal(card.version, "0.1.4");
  assert.equal(card.source, "official");
  assert.equal(card.errorCode, undefined);
  assert.equal(card.updateDiagnostic?.status, "up-to-date");

  // 5. Subsequent check reports up-to-date (does not loop thinking 0.1.4 is still newer than leftover dev version).
  card = (await upgradedHost.manage({ pluginId: ID, operation: "check" })).plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.updateDiagnostic?.status, "up-to-date");
  assert.equal(card.availableVersion, undefined);

  // 6. Production npm-to-npm downgrade protection remains strictly enforced.
  published = { "0.1.3": npm013.release };
  await assert.rejects(
    upgradedHost.manage({ pluginId: ID, operation: "check" }),
    { code: "no_compatible_version" },
  );
});

test("npm update retries activation instead of returning unchanged when latest version failed to start", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-npm-update-failed-")));
  const workerEntry = await buildWorker(root);
  const hostedRoot = join(root, "hosted");
  const npm010 = makeTarball("0.1.0", { tools: [{ name: "fixture_read", action: "read" }] });

  const fetchMock = (async (url: string | URL | Request) => {
    if (String(url) === npm010.tarballUrl) return new Response(new Uint8Array(npm010.bytes));
    return new Response(JSON.stringify({ versions: { "0.1.0": npm010.release } }));
  }) as typeof fetch;

  const firstHost = new HostedPluginIntegration({
    root: hostedRoot,
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [makePlugin(["state"])],
    policies: new Map([[ID, makePolicy({ fixture_read: "read" })]]),
    resolveSession: () => null,
    fetch: fetchMock,
  });
  await firstHost.start();
  await firstHost.manage({ pluginId: ID, operation: "install" });
  await firstHost.manage({ pluginId: ID, operation: "enable" });
  await firstHost.shutdown();

  // Restart with stricter tool policy (removing fixture_read) so startup fails with unreviewed_tool.
  const secondHost = new HostedPluginIntegration({
    root: hostedRoot,
    hostVersion: "0.1.69-alpha.8",
    workerEntry,
    ownerId: "owner-1",
    catalog: [makePlugin(["state"])],
    policies: new Map([[ID, makePolicy({ fixture_look: "look" })]]),
    resolveSession: () => null,
    fetch: fetchMock,
  });
  t.after(async () => {
    secondHost.adapter.thaw();
    await secondHost.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  await secondHost.start();
  assert.equal((await secondHost.inventory()).plugins.find(p => p.pluginId === ID)!.runningVersion, null);

  await assert.rejects(
    secondHost.manage({ pluginId: ID, operation: "update" }),
    { code: "unreviewed_tool" },
    "update must retry activation when runningVersion is missing instead of returning unchanged",
  );
});

test("dev plugin inventory suppresses stale registry failure diagnostics", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dev-stale-diag-")));
  const workerEntry = await buildWorker(root);
  const hostedRoot = join(root, "hosted");
  const devDir = join(root, "dev-pkg");
  await writeDevDir(devDir, { version: "0.1.0", tools: [{ name: "fixture_read", action: "read" }] });

  const notFoundFetch = (async () => new Response("Not Found", { status: 404 })) as typeof fetch;

  // 1. Before dev mode is enabled, an npm install attempt records a metadata_not_found diagnostic.
  const prodHost = new HostedPluginIntegration({
    root: hostedRoot,
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [makePlugin(["state"])],
    policies: new Map([[ID, makePolicy({ fixture_read: "read" })]]),
    resolveSession: () => null,
    fetch: notFoundFetch,
  });
  await prodHost.start();
  await assert.rejects(prodHost.manage({ pluginId: ID, operation: "install" }), { code: "metadata_not_found" });
  assert.equal((await prodHost.inventory()).plugins.find(p => p.pluginId === ID)!.updateDiagnostic?.code, "metadata_not_found");
  await prodHost.shutdown();

  // 2. Switching the same plugin onto a local dev directory hides the stale npm metadata_not_found failure.
  const devHost = new HostedPluginIntegration({
    root: hostedRoot,
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [makePlugin(["state"])],
    policies: new Map([[ID, makePolicy({ fixture_read: "read" })]]),
    resolveSession: () => null,
    devRoots: new Map([[ID, devDir]]),
  });
  t.after(async () => {
    devHost.adapter.thaw();
    await devHost.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  await devHost.start();
  const card = (await devHost.inventory()).plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.source, "dev");
  assert.equal(card.updateDiagnostic, undefined);
});
