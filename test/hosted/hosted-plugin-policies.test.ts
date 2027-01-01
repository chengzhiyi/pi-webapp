import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import type { HostedPluginCatalog } from "../../src/contracts/hosted-plugins.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import type { OfficialPlugin } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { policyFor, type HostedPluginPolicy } from "../../src/server/plugins/hosted/catalog/plugin-policies.ts";
import { DEFAULT_POLICIES } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";

const ID = "@example/tasks";
const plugin: OfficialPlugin = { id: ID, name: "Tasks", description: { zh: "任务", en: "Tasks" }, registry: "https://registry.npmjs.org", recommendedVersion: "0.1.0", requiredCapabilities: ["state"] };
const policy: HostedPluginPolicy = { tools: { task_list: "list" }, readonlyActions: ["list"], actions: ["list", "sync"], checkpointActions: ["sync"],
  contribution: { entry: { label: "Tasks", description: { zh: "任务", en: "Task board" }, kind: "workspace" }, panels: ["workspace"], artifactTools: [], toolViews: [], panelAlias: { prefix: "task:", kind: "workspace", title: "Tasks" } } };

function fixture(tools: readonly { name: string; action: string; readonly: boolean }[]) {
  const manifest = { apiVersion: 2, hostRange: ">=0.1.0 <1.0.0", runtimeProtocol: 1, backend: { entry: "./dist/runtime.js" }, frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" }, resourcesManifest: "./dist/resources.json", dataSchemaVersion: 1, supportedDataSchemas: [1], capabilities: ["state"] };
  const descriptors = tools.map(tool => ({ ...tool, label: tool.name, description: "t", parameters: { type: "object", properties: {} } }));
  const files = [
    { path: "dist/runtime.js", mime: "text/javascript", content: `export const createRuntime=()=>({describe:()=>({tools:${JSON.stringify(descriptors)}}),health:()=>({ok:true}),invoke:r=>r,dispose(){}})` },
    { path: "dist/frame.html", mime: "text/html", content: "<!doctype html><html></html>" },
  ];
  const entries = [
    { path: "package/package.json", content: JSON.stringify({ name: ID, version: "0.1.0", type: "module", piWebapp: manifest }) },
    { path: "package/dist/resources.json", content: JSON.stringify({ version: 1, files: files.map(f => ({ path: f.path, mime: f.mime, bytes: Buffer.byteLength(f.content), sha256: createHash("sha256").update(f.content).digest("hex") })) }) },
    ...files.map(f => ({ path: "package/" + f.path, content: f.content })),
  ];
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.content), h = Buffer.alloc(512);
    h.write(e.path, 0, 100); h.write("0000600\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124); h.write("00000000000\0", 136); h.fill(32, 148, 156);
    h.write("0", 156); h.write("ustar\0", 257); h.write("00", 263);
    h.write([...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  const bytes = gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
  return { bytes, release: { name: ID, version: "0.1.0", piWebapp: manifest, dist: { tarball: "https://registry.npmjs.org/t.tgz", integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") } } };
}
async function run(
  t: { after(fn: () => Promise<void>): void },
  tools: { name: string; action: string; readonly: boolean } | readonly { name: string; action: string; readonly: boolean }[],
  overridePolicy: HostedPluginPolicy = policy,
) {
  const list = Array.isArray(tools) ? tools : [tools];
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-policy-"))), workerEntry = join(root, "worker.mjs"), f = fixture(list);
  await build({ entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname], outfile: workerEntry, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  const integration = new HostedPluginIntegration({ root: join(root, "hosted"), hostVersion: "0.1.29", workerEntry, ownerId: "o", catalog: [plugin], policies: new Map([[ID, overridePolicy]]),
    resolveSession: () => null,
    fetch: (async (url: string | URL | Request) => String(url).endsWith(".tgz") ? new Response(new Uint8Array(f.bytes)) : new Response(JSON.stringify({ versions: { "0.1.0": f.release } }))) as typeof fetch });
  t.after(async () => { integration.adapter.thaw(); await integration.shutdown(); await rm(root, { recursive: true, force: true }); });
  await integration.start();
  return integration;
}
test("policy registry: built-in policies are reviewed ids only; unknown ids are unreviewed", () => {
  assert.deepEqual([...DEFAULT_POLICIES.keys()], ["@chengzhiyi/pi-excalidraw", "@chengzhiyi/pi-pencil", "@chengzhiyi/pi-video", "@chengzhiyi/pi-sheets", "@chengzhiyi/pi-3d", "@chengzhiyi/pi-docs"]);
  assert.throws(() => policyFor(DEFAULT_POLICIES, ID), { code: "unreviewed_plugin" });
});
test("pencil policy reviews File → Open: import plus chunked upload for inputs over the request limit", () => {
  // Without these the plugin's Open shows "this pi-webapp version cannot open files yet".
  const pencil = policyFor(DEFAULT_POLICIES, "@chengzhiyi/pi-pencil");
  for (const action of ["import", "upload"]) {
    assert.ok(pencil.actions.includes(action), action);
    assert.ok(!pencil.readonlyActions.includes(action), `${action} is human-only`);
    assert.ok(!Object.values(pencil.tools).includes(action), `${action} is not an agent tool`);
  }
});
test("a non-excalidraw catalog plugin installs, enables and publishes its own reviewed contribution", async t => {
  const integration = await run(t, { name: "task_list", action: "list", readonly: true });
  await integration.handlers.manage({ pluginId: ID, operation: "install" } as never);
  const catalog = await integration.handlers.manage({ pluginId: ID, operation: "enable" } as never) as HostedPluginCatalog;
  const card = catalog.plugins.find(p => p.pluginId === ID)!;
  assert.equal(card.contribution?.entry.label, "Tasks");
  assert.ok(card.documentUrl);
  await assert.rejects(integration.handlers.action({ pluginId: ID, generation: card.generation!, sessionId: "s", action: "raw-broker", input: {} } as never), { code: "invalid_scope" });
});
test("tools outside the reviewed policy are rejected at enable", async t => {
  for (const tool of [{ name: "task_delete", action: "list", readonly: true }, { name: "task_list", action: "sync", readonly: false }, { name: "task_list", action: "list", readonly: false }]) {
    const integration = await run(t, tool);
    await integration.handlers.manage({ pluginId: ID, operation: "install" } as never);
    await assert.rejects(integration.handlers.manage({ pluginId: ID, operation: "enable" } as never), { code: "unreviewed_tool" });
  }
});

test("older official plugin releases exporting a reviewed subset of policy tools enable and disable cleanly", async t => {
  const expandedPolicy: HostedPluginPolicy = {
    ...policy,
    tools: { task_list: "list", task_create: "create" },
    readonlyActions: ["list"],
  };

  // Regression: when host policy pre-approves newly reviewed tools before an older plugin release adds them,
  // exporting a valid non-empty subset of reviewed tools must succeed instead of failing with unreviewed_tool.
  const subset = await run(t, [{ name: "task_list", action: "list", readonly: true }], expandedPolicy);
  await subset.handlers.manage({ pluginId: ID, operation: "install" } as never);
  const enabledCatalog = await subset.handlers.manage({ pluginId: ID, operation: "enable" } as never) as HostedPluginCatalog;
  const enabledCard = enabledCatalog.plugins.find(p => p.pluginId === ID)!;
  assert.equal(enabledCard.enabled, true);
  assert.equal(enabledCard.runningVersion, "0.1.0");
  assert.deepEqual(
    subset.manager.tools.find(entry => entry.pluginId === ID)?.descriptors.map(d => d.name),
    ["task_list"],
  );
  const disabledCatalog = await subset.handlers.manage({ pluginId: ID, operation: "disable" } as never) as HostedPluginCatalog;
  assert.equal(disabledCatalog.plugins.find(p => p.pluginId === ID)?.enabled, false);

  // Guardrails: duplicate descriptors, extra unreviewed tools, and empty tool lists must still be rejected.
  const invalidCases: Array<{
    tools: readonly { name: string; action: string; readonly: boolean }[];
    expectedCode: string;
  }> = [
    { tools: [], expectedCode: "unreviewed_tool" },
    {
      tools: [
        { name: "task_list", action: "list", readonly: true },
        { name: "task_list", action: "list", readonly: true },
      ],
      expectedCode: "invalid_tools",
    },
    {
      tools: [
        { name: "task_list", action: "list", readonly: true },
        { name: "task_create", action: "create", readonly: false },
        { name: "task_unreviewed", action: "unreviewed", readonly: false },
      ],
      expectedCode: "unreviewed_tool",
    },
  ];
  for (const { tools, expectedCode } of invalidCases) {
    const invalid = await run(t, tools, expandedPolicy);
    await invalid.handlers.manage({ pluginId: ID, operation: "install" } as never);
    await assert.rejects(
      invalid.handlers.manage({ pluginId: ID, operation: "enable" } as never),
      { code: expectedCode },
    );
  }
});
