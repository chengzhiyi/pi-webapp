import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import type { HostedPluginCatalog } from "../../src/contracts/hosted-plugins.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { HostedDevSources } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import type { OfficialPlugin } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import type { HostedPluginPolicy } from "../../src/server/plugins/hosted/catalog/plugin-policies.ts";
import { buildHostedWorkerEnv } from "../../src/server/plugins/hosted/runtime/runtime-process.ts";
import { hostedApi } from "../../src/server/plugins/hosted/views/routes.ts";
import { sha256 } from "../../src/server/plugins/hosted/state/resources.ts";

const ID = "@example/rollback-fixture";
const PLUGIN: OfficialPlugin = {
  id: ID,
  name: "Rollback Fixture",
  description: { zh: "回滚测试", en: "Rollback fixture" },
  registry: "https://registry.npmjs.org",
  recommendedVersion: "0.1.0",
  requiredCapabilities: ["state"],
};
const POLICY: HostedPluginPolicy = {
  tools: { fixture_read: "read" },
  readonlyActions: ["read"],
  actions: ["read", "sync"],
  checkpointActions: ["sync"],
  contribution: {
    entry: { label: "Fixture", description: { zh: "测试", en: "Fixture" }, kind: "workspace", category: "workspace" },
    panels: ["workspace", "editor"],
    artifactTools: [],
    toolViews: [],
    panelAlias: { prefix: "fixture:", kind: "editor", title: "Fixture" },
  },
};

function makeTarball(version: string) {
  const manifest = {
    apiVersion: 2,
    hostRange: ">=0.1.0 <1.0.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: ["state"],
  };
  const descriptor = { name: "fixture_read", action: "read", readonly: true, label: "Read", description: "read", parameters: { type: "object", properties: {} } };
  const files = [
    { path: "dist/runtime.js", mime: "text/javascript", content: `export const createRuntime=ctx=>({describe:()=>({tools:[${JSON.stringify(descriptor)}]}),health:()=>({ok:true}),invoke:()=>({version:ctx.version,hasPath:Boolean(process.env.PATH)}),dispose(){}})` },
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

test("buildHostedWorkerEnv preserves toolchain/ADC vars while scrubbing secrets and host flags", () => {
  const env = buildHostedWorkerEnv({
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/Users/tester",
    USERPROFILE: "C:\\Users\\tester",
    XDG_CONFIG_HOME: "/Users/tester/.config",
    XDG_CACHE_HOME: "/Users/tester/.cache",
    GOOGLE_APPLICATION_CREDENTIALS: "/Users/tester/.config/gcloud/adc.json",
    GOOGLE_CLOUD_PROJECT: "my-gcp-proj",
    GCLOUD_PROJECT: "my-gcp-proj",
    CLOUDSDK_CONFIG: "/Users/tester/.config/gcloud",
    LANG: "en_US.UTF-8",
    TMPDIR: "/tmp",
    PI_WEBAPP_TOKEN: "secret-1",
    PI_CODING_AGENT_DIR: "/secret/pi",
    OPENAI_API_KEY: "sk-secret",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    GEMINI_API_KEY: "ai-secret",
    GOOGLE_API_KEY: "goog-secret",
    NPM_TOKEN: "npm-secret",
    GH_TOKEN: "ghp-secret",
    NODE_OPTIONS: "--require /evil.js",
    PAPERCLIP_SECRET: "nope",
  });

  assert.equal(env.PATH, "/usr/local/bin:/usr/bin");
  assert.equal(env.HOME, "/Users/tester");
  assert.equal(env.USERPROFILE, "C:\\Users\\tester");
  assert.equal(env.XDG_CONFIG_HOME, "/Users/tester/.config");
  assert.equal(env.XDG_CACHE_HOME, "/Users/tester/.cache");
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, "/Users/tester/.config/gcloud/adc.json");
  assert.equal(env.GOOGLE_CLOUD_PROJECT, "my-gcp-proj");
  assert.equal(env.GCLOUD_PROJECT, "my-gcp-proj");
  assert.equal(env.CLOUDSDK_CONFIG, "/Users/tester/.config/gcloud");
  assert.equal(env.LANG, "en_US.UTF-8");
  assert.equal(env.TMPDIR, "/tmp");

  for (const forbidden of [
    "PI_WEBAPP_TOKEN",
    "PI_CODING_AGENT_DIR",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "NPM_TOKEN",
    "GH_TOKEN",
    "NODE_OPTIONS",
    "PAPERCLIP_SECRET",
  ]) {
    assert.equal(env[forbidden], undefined, `${forbidden} must never leak to hosted workers`);
  }
});

test("hosted lifecycle exposes runningVersion, installedVersions, source, viewBarrierPending and supports rollback + refresh", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-rollback-")));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  const v1 = makeTarball("0.1.0");
  const v2 = makeTarball("0.2.0");
  let published: Record<string, typeof v1.release> = { "0.1.0": v1.release };

  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [PLUGIN],
    policies: new Map([[ID, POLICY]]),
    resolveSession: id => id === "sess-1" ? { sessionId: "sess-1", workspaceId: "ws-1", cwd: root } : null,
    fetch: (async (url: string | URL | Request) => {
      const text = String(url);
      if (text === v1.tarballUrl) return new Response(new Uint8Array(v1.bytes));
      if (text === v2.tarballUrl) return new Response(new Uint8Array(v2.bytes));
      return new Response(JSON.stringify({ versions: published }));
    }) as typeof fetch,
  });
  t.after(async () => {
    integration.adapter.thaw();
    await integration.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  await integration.start();

  // Install & enable v0.1.0
  await integration.manage({ pluginId: ID, operation: "install" });
  let catalog = await integration.manage({ pluginId: ID, operation: "enable" });
  let card = catalog.plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, "0.1.0");
  assert.deepEqual(card.installedVersions, ["0.1.0"]);
  assert.equal(card.source, "official");
  assert.equal(card.viewBarrierPending, false);

  // Worker has PATH preserved via buildHostedWorkerEnv
  const workerProbe = await integration.handlers.action({
    sessionId: "sess-1",
    pluginId: ID,
    generation: card.generation!,
    action: "read",
    input: {},
  }) as { version: string; hasPath: boolean };
  assert.equal(workerProbe.version, "0.1.0");
  assert.equal(workerProbe.hasPath, true);

  // Rollback with only one installed version fails cleanly with no_rollback_version
  await assert.rejects(
    integration.manage({ pluginId: ID, operation: "rollback" }),
    { code: "no_rollback_version" },
  );

  // Publish v0.2.0 and update while an editor view is open -> pendingVersion & viewBarrierPending = true
  published = { "0.1.0": v1.release, "0.2.0": v2.release };
  const viewReg = await integration.handlers.views({
    pluginId: ID,
    sessionId: "sess-1",
    generation: card.generation!,
    mountId: "ed-1",
    operation: "register",
    kind: "editor",
  }) as { viewToken: string };
  await integration.handlers.views({
    pluginId: ID,
    sessionId: "sess-1",
    generation: card.generation!,
    mountId: "ed-1",
    operation: "change",
    viewToken: viewReg.viewToken,
    dirty: false,
    busy: false,
  });

  catalog = await integration.manage({ pluginId: ID, operation: "update" });
  card = catalog.plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, "0.1.0", "live worker remains on v0.1.0 while editor is open");
  assert.equal(card.pendingVersion, "0.2.0");
  assert.equal(card.viewBarrierPending, true, "open editor holding pending switch flags viewBarrierPending");

  // Close editor and call refresh -> applies pending v0.2.0 cleanly without restart
  await integration.handlers.views({
    pluginId: ID,
    sessionId: "sess-1",
    generation: card.generation!,
    mountId: "ed-1",
    operation: "close",
    viewToken: viewReg.viewToken,
  });

  catalog = await hostedApi(integration.handlers, "/api/hosted-plugins/manage", { pluginId: ID, operation: "refresh" }) as HostedPluginCatalog;
  card = catalog.plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, "0.2.0");
  assert.equal(card.pendingVersion, undefined);
  assert.equal(card.viewBarrierPending, false);
  assert.deepEqual(card.installedVersions, ["0.2.0", "0.1.0"]);

  // Explicit rollback via routes.ts (default previous -> 0.1.0)
  catalog = await hostedApi(integration.handlers, "/api/hosted-plugins/manage", { pluginId: ID, operation: "rollback" }) as HostedPluginCatalog;
  card = catalog.plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, "0.1.0");
  assert.equal(card.version, "0.1.0");
  assert.deepEqual(card.installedVersions, ["0.2.0", "0.1.0"]);

  // Failed update due to view_barrier followed by discarding the view and calling retry clears the stale failed diagnostic
  const stuckReg = await integration.handlers.views({
    pluginId: ID,
    sessionId: "sess-1",
    generation: card.generation!,
    mountId: "ed-stuck",
    operation: "register",
    kind: "editor",
  }) as { viewToken: string };
  await integration.handlers.views({
    pluginId: ID,
    sessionId: "sess-1",
    generation: card.generation!,
    mountId: "ed-stuck",
    operation: "change",
    viewToken: stuckReg.viewToken,
    dirty: false,
    busy: false,
  });
  // Park v0.2.0 first, then fail an immediate reopen update via negative freeze ACK
  catalog = await integration.manage({ pluginId: ID, operation: "update" });
  assert.equal(catalog.plugins.find(p => p.pluginId === ID)!.pendingVersion, "0.2.0");
  const failingUpdate = integration.manage({ pluginId: ID, operation: "update", reopenEditors: true });
  // Prevent unhandled rejection / shutdown deadlock if polling throws before we ACK the freeze command.
  failingUpdate.catch(() => {});
  const freezeCmd = await (async () => {
    for (let i = 0; i < 250; i++) {
      const reply = await integration.handlers.views({
        pluginId: ID,
        sessionId: "sess-1",
        generation: card.generation!,
        mountId: "ed-stuck",
        operation: "poll",
        viewToken: stuckReg.viewToken,
        after: 0,
        immediate: true,
      }) as { commands: Array<{ id: number; type: string }> };
      const cmd = reply.commands.find(c => c.type === "freeze");
      if (cmd) return cmd;
      await new Promise(r => setTimeout(r, 40));
    }
    await integration.handlers.views({
      pluginId: ID,
      sessionId: "sess-1",
      generation: card.generation!,
      mountId: "ed-stuck",
      operation: "close",
      viewToken: stuckReg.viewToken,
    }).catch(() => {});
    throw new Error("Expected freeze command");
  })();
  await integration.handlers.views({
    pluginId: ID,
    sessionId: "sess-1",
    generation: card.generation!,
    mountId: "ed-stuck",
    operation: "ack",
    viewToken: stuckReg.viewToken,
    commandId: freezeCmd.id,
    ok: false,
    error: "Editor busy",
  });
  await assert.rejects(failingUpdate, { code: "view_barrier" });
  const failedCard = (await integration.inventory()).plugins.find(p => p.pluginId === ID)!;
  assert.equal(failedCard.updateDiagnostic?.status, "failed");
  assert.equal(failedCard.updateDiagnostic?.code, "view_barrier");

  await integration.handlers.views({
    pluginId: ID,
    sessionId: "sess-1",
    generation: card.generation!,
    mountId: "ed-stuck",
    operation: "discard",
    viewToken: stuckReg.viewToken,
    confirmation: "discard-unconfirmed-edits",
  });
  catalog = await integration.manage({ pluginId: ID, operation: "retry" });
  card = catalog.plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, "0.2.0");
  assert.equal(card.pendingVersion, undefined);
  assert.equal(card.viewBarrierPending, false);
  assert.equal(card.updateDiagnostic?.status, "up-to-date", "applying a pending update clears the prior failed view_barrier diagnostic");

  // Explicit rollback back to 0.1.0 then targetVersion -> 0.2.0
  catalog = await hostedApi(integration.handlers, "/api/hosted-plugins/manage", { pluginId: ID, operation: "rollback" }) as HostedPluginCatalog;
  assert.equal(catalog.plugins.find(p => p.pluginId === ID)!.runningVersion, "0.1.0");
  catalog = await hostedApi(integration.handlers, "/api/hosted-plugins/manage", { pluginId: ID, operation: "rollback", targetVersion: "0.2.0" }) as HostedPluginCatalog;
  card = catalog.plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.runningVersion, "0.2.0");

  // Invalid targetVersion is rejected at route validation
  await assert.rejects(
    hostedApi(integration.handlers, "/api/hosted-plugins/manage", { pluginId: ID, operation: "rollback", targetVersion: "not-a-semver" }),
    { code: "invalid_input" },
  );
});

test("refresh clears dev hash cache and re-syncs dev directory without server restart", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dev-refresh-")));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  const devDir = join(root, "dev-plugin");
  await mkdir(join(devDir, "dist"), { recursive: true });
  const manifest = {
    apiVersion: 2,
    hostRange: ">=0.1.0 <1.0.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: ["state"],
  };
  const descriptor = { name: "fixture_read", action: "read", readonly: true, label: "Read", description: "read", parameters: { type: "object", properties: {} } };
  const runtimeSrc = `export const createRuntime=ctx=>({describe:()=>({tools:[${JSON.stringify(descriptor)}]}),health:()=>({ok:true}),invoke:()=>({version:ctx.version}),dispose(){}})`;
  const frameSrc = "<!doctype html><html><body>dev</body></html>";
  await writeFile(join(devDir, "package.json"), JSON.stringify({ name: ID, version: "0.1.0", type: "module", piWebapp: manifest }));
  await writeFile(join(devDir, "dist/runtime.js"), runtimeSrc);
  await writeFile(join(devDir, "dist/frame.html"), frameSrc);
  await writeFile(join(devDir, "dist/resources.json"), JSON.stringify({
    version: 1,
    files: [
      { path: "./dist/runtime.js", mime: "text/javascript", bytes: Buffer.byteLength(runtimeSrc), sha256: sha256(runtimeSrc) },
      { path: "./dist/frame.html", mime: "text/html", bytes: Buffer.byteLength(frameSrc), sha256: sha256(frameSrc) },
    ],
  }));

  const devRoots = new Map([[ID, devDir]]);
  const devSources = new HostedDevSources({ env: {}, configPath: join(root, "none.json") });
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [PLUGIN],
    policies: new Map([[ID, POLICY]]),
    devRoots,
    dev: devSources,
    resolveSession: () => null,
  });
  t.after(async () => {
    integration.adapter.thaw();
    await integration.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  await integration.start();
  await integration.manage({ pluginId: ID, operation: "install" });
  const first = (await integration.manage({ pluginId: ID, operation: "enable" })).plugins.find(p => p.pluginId === ID)!;
  assert.equal(first.source, "dev");
  assert.ok(first.runningVersion);

  const refreshed = (await integration.manage({ pluginId: ID, operation: "refresh" })).plugins.find(p => p.pluginId === ID)!;
  assert.equal(refreshed.source, "dev");
  assert.ok(refreshed.runningVersion);
  assert.notEqual(refreshed.runningVersion, first.runningVersion, "refresh cleared dev hash cache and re-snapshotted cleanly");
  assert.ok(refreshed.generation! > first.generation!, "refresh promoted a new live generation");
});
