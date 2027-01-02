import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, createToolSearchExtension, DefaultResourceLoader, SessionManager, type AgentSession, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import type { OfficialPlugin } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import type { HostedPluginPolicy } from "../../src/server/plugins/hosted/catalog/plugin-policies.ts";
import { HostedAgentAdapter, type HostedAgentPolicy } from "../../src/server/plugins/hosted/runtime/agent-adapter.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { workspaceSessionsHost } from "../../src/server/plugins/hosted/capabilities/workspace-sessions-host.ts";

const SHEETS_ID = "@example/lazy-sheets";
const DRAW_ID = "@example/lazy-draw";

const SHEETS_PLUGIN: OfficialPlugin = {
  id: SHEETS_ID,
  name: "Sheets",
  description: { zh: "本地电子表格与公式", en: "Local spreadsheets with live formulas and CSV/XLSX support." },
  registry: "https://registry.npmjs.org",
  recommendedVersion: "0.1.0",
  requiredCapabilities: ["state"],
};

const DRAW_PLUGIN: OfficialPlugin = {
  id: DRAW_ID,
  name: "Excalidraw",
  description: { zh: "本地手绘画布与流程图", en: "Local sketch canvas for architecture diagrams and flowcharts." },
  registry: "https://registry.npmjs.org",
  recommendedVersion: "0.1.0",
  requiredCapabilities: ["state"],
};

const SHEETS_POLICY: HostedPluginPolicy = {
  tools: { sheet_read: "read", sheet_create: "create" },
  readonlyActions: ["read"],
  actions: ["list", "sync"],
  checkpointActions: ["sync"],
  contribution: {
    entry: { label: "Sheets", description: { zh: "电子表格", en: "Spreadsheets" }, kind: "workspace" },
    panels: ["workspace", "editor"],
    artifactTools: ["sheet_create"],
    toolViews: [],
    panelAlias: { prefix: "sheet:", kind: "editor", title: "Sheets" },
  },
};

const DRAW_POLICY: HostedPluginPolicy = {
  tools: { diagram_read: "read", diagram_create: "create" },
  readonlyActions: ["read"],
  actions: ["list", "sync"],
  checkpointActions: ["sync"],
  contribution: {
    entry: { label: "Excalidraw", description: { zh: "手绘画图", en: "Diagrams" }, kind: "workspace" },
    panels: ["workspace", "editor"],
    artifactTools: ["diagram_create"],
    toolViews: [],
    panelAlias: { prefix: "diagram:", kind: "editor", title: "Excalidraw" },
  },
};

function makeFixture(
  id: string,
  version: string,
  tools: Array<{ name: string; label: string; description: string; action: string; readonly: boolean }>,
) {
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
  const descriptors = tools.map(tool => ({
    ...tool,
    parameters: {
      type: "object",
      properties: { value: { type: "string" } },
      additionalProperties: false,
    },
  }));
  const runtimeJs = `export const createRuntime=()=>({describe:()=>({tools:${JSON.stringify(descriptors)}}),health:()=>({ok:true}),invoke:r=>({version:${JSON.stringify(version)},action:r.action,input:r.input}),dispose(){}})`;
  const files = [
    { path: "dist/runtime.js", mime: "text/javascript", content: runtimeJs },
    { path: "dist/frame.html", mime: "text/html", content: "<!doctype html><html></html>" },
  ];
  const entries = [
    { path: "package/package.json", content: JSON.stringify({ name: id, version, type: "module", piWebapp: manifest }) },
    {
      path: "package/dist/resources.json",
      content: JSON.stringify({
        version: 1,
        files: files.map(f => ({
          path: f.path,
          mime: f.mime,
          bytes: Buffer.byteLength(f.content),
          sha256: createHash("sha256").update(f.content).digest("hex"),
        })),
      }),
    },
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
  const tarballUrl = `https://registry.npmjs.org/${encodeURIComponent(id)}-${version}.tgz`;
  return {
    bytes,
    tarballUrl,
    release: {
      name: id,
      version,
      piWebapp: manifest,
      dist: { tarball: tarballUrl, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") },
    },
  };
}

test("hosted plugins default to deferred lazy loading: tool_search discovery, compact catalog prompt, view auto-activation, hot update retention, and disable cleanup", { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hosted-lazy-")));
  const prior = process.env.PI_CODING_AGENT_DIR, roots = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  let sheetsFixture = makeFixture(SHEETS_ID, "0.1.0", [
    { name: "sheet_read", label: "Read Sheet", description: "Read spreadsheet workbook cells and formulas (v0.1.0)", action: "read", readonly: true },
    { name: "sheet_create", label: "Create Sheet", description: "Create a spreadsheet workbook (v0.1.0)", action: "create", readonly: false },
  ]);
  const drawFixture = makeFixture(DRAW_ID, "0.1.0", [
    { name: "diagram_read", label: "Read Diagram", description: "Read an Excalidraw architecture diagram", action: "read", readonly: true },
    { name: "diagram_create", label: "Create Diagram", description: "Create a new Excalidraw sketch diagram", action: "create", readonly: false },
  ]);

  let sessions!: WorkspaceSessions;
  const scope = (cwd: string, sessionId: string) => ({ cwd, sessionId, workspaceId: "trusted-workspace" });
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "local-owner",
    catalog: [SHEETS_PLUGIN, DRAW_PLUGIN],
    policies: new Map([[SHEETS_ID, SHEETS_POLICY], [DRAW_ID, DRAW_POLICY]]),
    resolveSession: (sessionId: string) => {
      const retained = sessions?.hostedScope(sessionId);
      return retained ? scope(retained.cwd, sessionId) : null;
    },
    fetch: (async (url: string | URL | Request) => {
      const text = String(url);
      if (text === sheetsFixture.tarballUrl) return new Response(new Uint8Array(sheetsFixture.bytes));
      if (text === drawFixture.tarballUrl) return new Response(new Uint8Array(drawFixture.bytes));
      if (text.includes(encodeURIComponent(SHEETS_ID))) {
        return new Response(JSON.stringify({ versions: { [sheetsFixture.release.version]: sheetsFixture.release } }));
      }
      if (text.includes(encodeURIComponent(DRAW_ID))) {
        return new Response(JSON.stringify({ versions: { [drawFixture.release.version]: drawFixture.release } }));
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  sessions = new WorkspaceSessions(() => {}, () => undefined, () => false, undefined, undefined, undefined, [], {
    adapter: integration.adapter,
    scope,
  });

  t.after(async () => {
    integration.adapter.thaw();
    await integration.shutdown();
    await sessions.dispose();
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    if (roots === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = roots;
    await rm(root, { recursive: true, force: true });
  });

  await integration.start();
  await integration.manage({ pluginId: SHEETS_ID, operation: "install" });
  await integration.manage({ pluginId: SHEETS_ID, operation: "enable" });
  await integration.manage({ pluginId: DRAW_ID, operation: "install" });
  await integration.manage({ pluginId: DRAW_ID, operation: "enable" });

  await sessions.open(root, "new");
  const sessionA = sessions.session!;
  const sessionAId = sessionA.sessionManager.getSessionId();

  // 1. Hosted tools are registered as deferred, NOT declared upfront; tool_search is active.
  assert.equal(sessionA.getAllTools().find(t => t.name === "sheet_read")?.exposure, "deferred");
  assert.equal(sessionA.getAllTools().find(t => t.name === "diagram_read")?.exposure, "deferred");
  assert.ok(!sessionA.getActiveToolNames().includes("sheet_read"), "sheet_read must stay deferred before discovery");
  assert.ok(!sessionA.getActiveToolNames().includes("diagram_read"), "diagram_read must stay deferred before discovery");
  assert.ok(sessionA.getActiveToolNames().includes("tool_search"), "tool_search must be active when deferred hosted tools exist");

  // 2. Real prompt flow: compact <hosted_plugins> prompt lists both plugins; tool_search loads only Sheets; next turn invokes sheet_read.
  const model = sessionA.modelRuntime.getModels("openai")[0]!;
  await sessionA.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
  await sessionA.setModel(model);

  const observedPrompts: string[] = [];
  const observedToolSets: string[][] = [];
  const declaredToolsFrom = (messages: readonly { role: string; toolsAdded?: Array<{ name: string }>; toolsRemoved?: Array<{ name: string }> }[]) => {
    const active = new Set<string>();
    for (const msg of messages) {
      if (msg.role !== "system") continue;
      for (const removed of msg.toolsRemoved ?? []) active.delete(removed.name);
      for (const added of msg.toolsAdded ?? []) active.add(added.name);
    }
    return [...active];
  };
  let stage = 0;
  sessionA.agent.streamFunction = async (m, context) => {
    stage++;
    observedPrompts.push(sessionA.systemPrompt);
    observedToolSets.push(declaredToolsFrom(context.messages as never));
    const content: AssistantMessage["content"] =
      stage === 1
        ? [{ type: "toolCall", id: "ts-1", name: "tool_search", arguments: { query: "sheet" } }]
        : stage === 2
          ? [{ type: "toolCall", id: "sh-1", name: "sheet_read", arguments: { value: "q4" } }]
          : [{ type: "text", text: "Sheets loaded and read." }];
    const message: AssistantMessage = {
      role: "assistant",
      api: m.api,
      provider: m.provider,
      model: m.id,
      timestamp: Date.now(),
      content,
      stopReason: stage < 3 ? "toolUse" : "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
    stream.end(message);
    return stream;
  };

  await sessionA.prompt("帮我读取一下电子表格数据");
  assert.equal(stage, 3);
  assert.match(observedPrompts[0]!, /<hosted_plugins>/, "compact hosted plugin directory must be injected into system prompt");
  assert.match(observedPrompts[0]!, /Sheets/, "Sheets must appear in deferred catalog summary");
  assert.match(observedPrompts[0]!, /Excalidraw/, "Excalidraw must appear in deferred catalog summary");
  assert.ok(!observedToolSets[0]!.includes("sheet_read"), "first model call must NOT declare sheet_read upfront");
  assert.ok(!observedToolSets[0]!.includes("diagram_read"), "first model call must NOT declare diagram_read upfront");
  assert.ok(observedToolSets[0]!.includes("tool_search"), "first model call must declare tool_search");
  assert.ok(observedToolSets[1]!.includes("sheet_read"), "second model call must declare discovered sheet_read");
  assert.ok(!observedToolSets[1]!.includes("diagram_read"), "unrelated Excalidraw tools must stay unloaded");

  const sheetResult = sessionA.messages.find(m => m.role === "toolResult" && m.toolCallId === "sh-1");
  assert.ok(sheetResult && sheetResult.role === "toolResult" && !sheetResult.isError, JSON.stringify(sheetResult));
  assert.match((sheetResult.content[0] as { text: string }).text, /0\.1\.0/);

  // 3. Hot plugin update preserves already-loaded deferred tools with the new schema, while keeping unloaded plugins deferred.
  sheetsFixture = makeFixture(SHEETS_ID, "0.2.0", [
    { name: "sheet_read", label: "Read Sheet", description: "Read spreadsheet workbook cells and formulas (v0.2.0)", action: "read", readonly: true },
    { name: "sheet_create", label: "Create Sheet", description: "Create a spreadsheet workbook (v0.2.0)", action: "create", readonly: false },
  ]);
  await integration.manage({ pluginId: SHEETS_ID, operation: "update" });
  assert.ok(sessionA.getActiveToolNames().includes("sheet_read"), "loaded deferred tool must survive plugin hot update");
  assert.match(sessionA.getAllTools().find(t => t.name === "sheet_read")!.description, /0\.2\.0/);
  assert.ok(!sessionA.getActiveToolNames().includes("diagram_read"), "unloaded plugin must stay deferred after hot update");

  // 4. Opening a plugin view in a session auto-activates that plugin's tools for that session only.
  await sessions.open(root, "new");
  const sessionB = sessions.session!;
  const sessionBId = sessionB.sessionManager.getSessionId();
  assert.ok(!sessionB.getActiveToolNames().includes("diagram_read"), "new session starts with Excalidraw deferred");
  assert.ok(!sessionB.getActiveToolNames().includes("sheet_read"), "new session does not inherit sessionA's loaded sheets");

  const drawCard = (await integration.inventory()).plugins.find(p => p.pluginId === DRAW_ID)!;
  // Background controller mounts happen automatically on page load and must NOT eagerly activate deferred tools.
  const ctrl = await integration.handlers.views({
    pluginId: DRAW_ID,
    sessionId: sessionBId,
    generation: drawCard.generation!,
    mountId: "ctrl-b",
    operation: "register",
    kind: "controller",
  }) as { viewToken: string };
  assert.ok(ctrl.viewToken);
  assert.ok(!sessionB.getActiveToolNames().includes("diagram_read"), "background controller mount must keep Excalidraw deferred");
  await integration.handlers.views({
    pluginId: DRAW_ID,
    sessionId: sessionBId,
    generation: drawCard.generation!,
    mountId: "ctrl-b",
    viewToken: ctrl.viewToken,
    operation: "close",
  });

  const reg = await integration.handlers.views({
    pluginId: DRAW_ID,
    sessionId: sessionBId,
    generation: drawCard.generation!,
    mountId: "view-b",
    operation: "register",
    kind: "editor",
  }) as { viewToken: string };
  assert.ok(reg.viewToken);
  assert.ok(sessionB.getActiveToolNames().includes("diagram_read"), "opening Excalidraw view auto-activates its tools for sessionB");
  assert.ok(sessionB.getActiveToolNames().includes("diagram_create"));
  assert.ok(!sessionB.getActiveToolNames().includes("sheet_read"), "opening Excalidraw view must not activate unrelated Sheets");
  assert.ok(!sessionA.getActiveToolNames().includes("diagram_read"), "opening Excalidraw in sessionB must not mutate sessionA");
  await integration.handlers.views({
    pluginId: DRAW_ID,
    sessionId: sessionBId,
    generation: drawCard.generation!,
    mountId: "view-b",
    viewToken: reg.viewToken,
    operation: "change",
    dirty: false,
    busy: false,
  });
  await integration.handlers.views({
    pluginId: DRAW_ID,
    sessionId: sessionBId,
    generation: drawCard.generation!,
    mountId: "view-b",
    viewToken: reg.viewToken,
    operation: "close",
  });

  // 5. Detached read-only plan sessions keep READ_ONLY_TOOLS and never gain tool_search even when plugins update.
  const host = workspaceSessionsHost(sessions, async () => false);
  const detachedId = await sessions.createDetached(root, "test-owner", "readonly-check");
  const detachedSession = (sessions as unknown as { runtimes: Map<string, { session: AgentSession }> }).runtimes.get(detachedId)!.session;
  assert.deepEqual(detachedSession.getActiveToolNames().sort(), ["find", "grep", "ls", "read"]);
  await integration.manage({ pluginId: DRAW_ID, operation: "disable" });
  assert.deepEqual(detachedSession.getActiveToolNames().sort(), ["find", "grep", "ls", "read"]);
  await host.release(detachedId);

  // 6. Disabling all deferred hosted plugins tombstones tools and deactivates host-managed tool_search.
  assert.equal(sessionB.getAllTools().find(t => t.name === "diagram_read")?.exposure, "hidden");
  assert.ok(!sessionB.getActiveToolNames().includes("diagram_read"));
  await integration.manage({ pluginId: SHEETS_ID, operation: "disable" });
  assert.equal(sessionA.getAllTools().find(t => t.name === "sheet_read")?.exposure, "hidden");
  assert.ok(!sessionA.getActiveToolNames().includes("sheet_read"));
  assert.ok(!sessionA.getActiveToolNames().includes("tool_search"), "tool_search should deactivate when no deferred tools remain");
  assert.notEqual(sessionAId, sessionBId);
});

test("deferred hosted tools still block nested execution when allowNested is false", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "hosted-deferred-nested-"));
  const prior = process.env.PI_CODING_AGENT_DIR, roots = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";

  let calls = 0;
  const policy: HostedAgentPolicy = { enabled: true, exposure: "deferred", allowNested: false };
  const adapter = new HostedAgentAdapter({
    policy: () => policy,
    namespace: () => ({ name: "Sheets", description: "Spreadsheets" }),
    invoke: async () => {
      calls++;
      return { content: [{ type: "text", text: "ok" }], details: undefined };
    },
  });

  const nestedResults: boolean[] = [];
  const nestedProbe: ToolDefinition = {
    name: "nested_probe",
    label: "Nested Probe",
    description: "Attempts nested executeTool against a deferred hosted tool",
    parameters: { type: "object", properties: {} } as ToolDefinition["parameters"],
    execute: async (_id, _args, _signal, _update, ctx) => {
      const outcome = await ctx.executeTool("sheet_read", { value: "nested" });
      nestedResults.push(outcome.isError);
      return { content: [{ type: "text", text: JSON.stringify(outcome) }], details: undefined };
    },
  };

  const workspaces = new WorkspaceSessions(() => {}, () => undefined, () => false, undefined, undefined, undefined, [nestedProbe], {
    adapter,
    scope: (dir, sessionId) => ({ cwd: dir, sessionId, workspaceId: "trusted-workspace" }),
  });

  try {
    await workspaces.open(cwd, "new");
    const session = workspaces.session!;
    await adapter.freeze();
    adapter.change("sheets", [{
      name: "sheet_read",
      label: "Read Sheet",
      description: "Read spreadsheet data",
      action: "read",
      readonly: true,
      parameters: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
    }]);
    adapter.thaw();

    assert.equal(session.getAllTools().find(t => t.name === "sheet_read")?.exposure, "deferred");
    assert.ok(!session.getActiveToolNames().includes("sheet_read"));
    assert.ok(session.getActiveToolNames().includes("tool_search"));

    const model = session.modelRuntime.getModels("openai")[0]!;
    await session.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
    await session.setModel(model);
    let turn = 0;
    session.agent.streamFunction = async m => {
      turn++;
      const content: AssistantMessage["content"] =
        turn === 1
          ? [{ type: "toolCall", id: "np-1", name: "nested_probe", arguments: {} }]
          : [{ type: "text", text: "done" }];
      const message: AssistantMessage = {
        role: "assistant",
        api: m.api,
        provider: m.provider,
        model: m.id,
        timestamp: Date.now(),
        content,
        stopReason: turn === 1 ? "toolUse" : "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
      stream.end(message);
      return stream;
    };

    await session.prompt("try nested call");
    assert.deepEqual(nestedResults, [true], "nested executeTool must be blocked when allowNested is false");
    assert.equal(calls, 0);
  } finally {
    adapter.thaw();
    await workspaces.dispose();
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    if (roots === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = roots;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("mountTui reuses pre-registered CLI tool_search without collision and omits loaded plugins from subsequent <hosted_plugins> prompts", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "hosted-deferred-tui-"));
  let invoked = 0;
  const adapter = new HostedAgentAdapter({
    policy: () => ({ enabled: true, exposure: "deferred" }),
    namespace: id => id === "sheets"
      ? { name: "Sheets", description: "Local spreadsheets" }
      : { name: "Docs", description: "Markdown docs editor" },
    invoke: async () => {
      invoked++;
      return { content: [{ type: "text", text: "sheet-ok" }], details: undefined };
    },
  });
  await adapter.verifyCompatibility();
  const manager = SessionManager.inMemory(cwd);
  const scope = { cwd, workspaceId: "trusted", sessionId: manager.getSessionId() };
  let releaseTui: (() => void) | undefined;
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: join(cwd, "agent"),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    extensionFactories: [
      createToolSearchExtension(),
      api => {
        api.on("session_start", () => {
          releaseTui = adapter.mountTui(api, scope);
        });
      },
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({ cwd, sessionManager: manager, resourceLoader: loader });

  try {
    await session.bindExtensions({ mode: "print" });
    assert.ok(!session.getActiveToolNames().includes("tool_search"), "CLI tool_search starts inactive before deferred plugins load");

    await adapter.freeze();
    adapter.change("sheets", [{
      name: "sheet_read",
      label: "Read Sheet",
      description: "Read spreadsheet workbook",
      action: "read",
      readonly: true,
      parameters: { type: "object", properties: {} },
    }]);
    adapter.change("docs", [{
      name: "doc_read",
      label: "Read Doc",
      description: "Read collaborative document",
      action: "read",
      readonly: true,
      parameters: { type: "object", properties: {} },
    }]);
    adapter.thaw();

    assert.ok(session.getActiveToolNames().includes("tool_search"), "mountTui activates pre-existing CLI tool_search");
    assert.ok(!session.getActiveToolNames().includes("sheet_read"));
    assert.ok(!session.getActiveToolNames().includes("doc_read"));

    const model = session.modelRuntime.getModels("openai")[0]!;
    await session.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
    await session.setModel(model);

    const prompts: string[] = [];
    let turn = 0;
    let activateDuringBusy = true;
    session.agent.streamFunction = async m => {
      turn++;
      prompts.push(session.systemPrompt);
      if (turn === 1 && activateDuringBusy) {
        activateDuringBusy = false;
        // Calling activatePluginTools while busy must queue safely instead of mutating mid-turn.
        assert.equal(adapter.activatePluginTools(scope.sessionId, "docs"), false);
        assert.ok(!session.getActiveToolNames().includes("doc_read"));
      }
      const content: AssistantMessage["content"] =
        turn === 1
          ? [{ type: "toolCall", id: "ts-tui", name: "tool_search", arguments: { query: "spreadsheet" } }]
          : turn === 2
            ? [{ type: "toolCall", id: "sr-tui", name: "sheet_read", arguments: {} }]
            : [{ type: "text", text: "done" }];
      const message: AssistantMessage = {
        role: "assistant",
        api: m.api,
        provider: m.provider,
        model: m.id,
        timestamp: Date.now(),
        content,
        stopReason: turn < 3 ? "toolUse" : "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
      stream.end(message);
      return stream;
    };

    await session.prompt("open spreadsheet");
    assert.equal(invoked, 1);
    assert.match(prompts[0]!, /Sheets/);
    assert.match(prompts[0]!, /Docs/);

    // Next prompt flushes the queued busy-time Docs activation and omits both already-loaded plugins from <hosted_plugins>.
    turn = 2;
    await session.prompt("second prompt");
    assert.ok(session.getActiveToolNames().includes("doc_read"), "queued view activation applies on next before_agent_start");
    assert.doesNotMatch(prompts.at(-1)!, /<hosted_plugins>/, "when every deferred plugin is loaded, <hosted_plugins> is omitted");
  } finally {
    releaseTui?.();
    adapter.thaw();
    await session.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("integration.handlers.activateTools exposes deferred tools for active plugins and rejects inactive plugins", { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-lazy-activate-")));
  const prior = process.env.PI_CODING_AGENT_DIR, roots = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  const sheets = makeFixture(SHEETS_ID, "0.1.0", [
    { name: "sheet_read", label: "Read sheet", description: "Read spreadsheet data", action: "read", readonly: true },
    { name: "sheet_create", label: "Create sheet", description: "Create spreadsheet", action: "create", readonly: false },
  ]);
  const draw = makeFixture(DRAW_ID, "0.1.0", [
    { name: "diagram_read", label: "Read diagram", description: "Read diagram", action: "read", readonly: true },
    { name: "diagram_create", label: "Create diagram", description: "Create diagram", action: "create", readonly: false },
  ]);
  let sessions!: WorkspaceSessions;
  const scope = (cwd: string, sessionId: string) => ({ cwd, sessionId, workspaceId: "trusted-workspace" });
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    workerEntry,
    hostVersion: "0.1.68",
    ownerId: "activate-test",
    catalog: [SHEETS_PLUGIN, DRAW_PLUGIN],
    policies: new Map([[SHEETS_ID, SHEETS_POLICY], [DRAW_ID, DRAW_POLICY]]),
    resolveSession: id => {
      const retained = sessions?.hostedScope(id);
      return retained ? scope(retained.cwd, id) : null;
    },
  });
  sessions = new WorkspaceSessions(() => {}, () => undefined, () => false, undefined, undefined, undefined, [], {
    adapter: integration.adapter,
    scope,
  });
  t.after(async () => {
    integration.adapter.thaw();
    await integration.shutdown();
    await sessions.dispose();
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    if (roots === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = roots;
    await rm(root, { recursive: true, force: true });
  });

  await integration.start();
  const installer = integration.manager.installer;
  await installer.installArchive(SHEETS_ID, sheets.bytes, sheets.release.dist.integrity, "0.1.0");
  await installer.installArchive(DRAW_ID, draw.bytes, draw.release.dist.integrity, "0.1.0");
  await integration.manage({ pluginId: SHEETS_ID, operation: "enable" });

  await sessions.open(root, "new");
  const session = sessions.session!;
  const sessionId = session.sessionManager.getSessionId();
  assert.ok(!session.getActiveToolNames().includes("sheet_read"), "deferred tools stay inactive before activation");

  // Inactive plugin must be rejected with 409 plugin_unavailable.
  await assert.rejects(
    integration.handlers.activateTools!({ sessionId, pluginId: DRAW_ID }),
    (error: unknown) => (error as { code?: string; status?: number }).code === "plugin_unavailable" && (error as { status?: number }).status === 409,
  );

  // Active plugin's deferred tools become active immediately via activateTools without opening a panel view.
  const result = await integration.handlers.activateTools!({ sessionId, pluginId: SHEETS_ID });
  assert.deepEqual(result, { ok: true, activated: true });
  assert.ok(session.getActiveToolNames().includes("sheet_read"), "activateTools exposes deferred tools in active session");
});

test("tiered progressive exposure: core-only activation, prompt extension pre-activation, BM25 keyword search, and compaction reclaim", { timeout: 25_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "hosted-tiered-exposure-"));
  const prior = process.env.PI_CODING_AGENT_DIR, roots = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";

  const openViews = new Set<string>();
  const adapter = new HostedAgentAdapter({
    policy: () => ({ enabled: true, exposure: "deferred" }),
    namespace: id => id === "sheets"
      ? { name: "Sheets", description: "Local spreadsheets" }
      : { name: "Docs", description: "Local markdown docs" },
    hasOpenView: pluginId => openViews.has(pluginId),
    fileExtensions: id => id === "sheets"
      ? { defaultExtensions: [".xlsx", ".pisheet"], allExtensions: [".xlsx", ".pisheet", ".csv"] }
      : { defaultExtensions: [".pidoc"], allExtensions: [".pidoc", ".md"] },
    invoke: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  });

  const workspaces = new WorkspaceSessions(() => {}, () => undefined, () => false, undefined, undefined, undefined, [], {
    adapter,
    scope: (dir, sessionId) => ({ cwd: dir, sessionId, workspaceId: "trusted-workspace" }),
  });

  try {
    await workspaces.open(cwd, "new");
    const session = workspaces.session!;
    const sessionId = session.sessionManager.getSessionId();

    await adapter.freeze();
    adapter.change("sheets", [
      {
        name: "sheet_read",
        label: "Read Sheet",
        description: "Read workbook",
        action: "read",
        readonly: true,
        tier: "core",
        summary: "Inspect workbook cells and formulas.",
        keywords: ["spreadsheet", "excel", "表格"],
        parameters: { type: "object", properties: {}, additionalProperties: false },
      } as never,
      {
        name: "sheet_export",
        label: "Export Sheet",
        description: "Export workbook to disk",
        action: "export",
        readonly: false,
        tier: "extended",
        summary: "Export workbook to .xlsx or .csv.",
        keywords: ["xlsx", "csv", "download", "导出"],
        parameters: { type: "object", properties: {}, additionalProperties: false },
      } as never,
    ]);
    adapter.change("docs", [
      {
        name: "doc_read",
        label: "Read Doc",
        description: "Read collaborative document",
        action: "read",
        readonly: true,
        tier: "core",
        keywords: ["markdown", "文档"],
        parameters: { type: "object", properties: {}, additionalProperties: false },
      } as never,
    ]);
    adapter.thaw();

    // 1. View activation loads ONLY core tools, keeping extended tools deferred.
    openViews.add("sheets");
    assert.equal(adapter.activatePluginTools(sessionId, "sheets"), true);
    assert.ok(session.getActiveToolNames().includes("sheet_read"), "core tool activates when view opens");
    assert.ok(!session.getActiveToolNames().includes("sheet_export"), "extended tool must stay deferred on view activation");

    // 2. Prompt mentioning option extension (.md) does NOT eagerly activate docs;
    //    prompt mentioning default extension (.xlsx) activates sheets core;
    //    extended tools remain listed as extra tools and searchable via keyword/extension.
    const model = session.modelRuntime.getModels("openai")[0]!;
    await session.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
    await session.setModel(model);

    const observedPrompts: string[] = [];
    let stage = 0;
    session.agent.streamFunction = async m => {
      stage++;
      observedPrompts.push(session.systemPrompt);
      const content: AssistantMessage["content"] =
        stage === 1
          ? [{ type: "toolCall", id: "ts-ext", name: "tool_search", arguments: { query: "download xlsx" } }]
          : [{ type: "text", text: "Done." }];
      const message: AssistantMessage = {
        role: "assistant",
        api: m.api,
        provider: m.provider,
        model: m.id,
        timestamp: Date.now(),
        content,
        stopReason: stage === 1 ? "toolUse" : "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
      stream.end(message);
      return stream;
    };

    await session.prompt("Check README.md and export the workbook");
    assert.ok(!session.getActiveToolNames().includes("doc_read"), "option-only .md mention must not pre-activate docs");
    assert.match(observedPrompts[0]!, /extra tools: sheet_export/, "extended tools stay advertised as extra tools");
    assert.match(observedPrompts[0]!, /表格/, "localized keywords surface in compact hosted_plugins directory");
    assert.ok(session.getActiveToolNames().includes("sheet_export"), "tool_search must discover extended tool via keywords/extensions");

    // 3. Compaction boundary reclaims closed-view plugins AND transient extended tools while preserving open views' core tools.
    const runner = (session as unknown as { extensionRunner: { emit(event: unknown): Promise<void> } }).extensionRunner;
    await runner.emit({ type: "session_compact", compactionEntry: { id: "c1" }, reason: "manual", fromExtension: false });
    assert.ok(session.getActiveToolNames().includes("sheet_read"), "open view retains core tool after compaction");
    assert.ok(!session.getActiveToolNames().includes("sheet_export"), "transient extended tool is reclaimed on compaction");

    // Close the sheets view; compaction now reclaims sheet_read too.
    openViews.delete("sheets");
    await runner.emit({ type: "session_compact", compactionEntry: { id: "c2" }, reason: "manual", fromExtension: false });
    assert.ok(!session.getActiveToolNames().includes("sheet_read"), "closed-view plugin tools are reclaimed on compaction");

    // 4. Default file-extension mention in prompt pre-activates core tools before first model call (zero extra roundtrip).
    stage = 10;
    const declaredOnFirstTurn: string[][] = [];
    session.agent.streamFunction = async (m, context) => {
      const active = new Set<string>();
      for (const msg of context.messages as Array<{ role: string; toolsAdded?: Array<{ name: string }>; toolsRemoved?: Array<{ name: string }> }>) {
        if (msg.role !== "system") continue;
        for (const removed of msg.toolsRemoved ?? []) active.delete(removed.name);
        for (const added of msg.toolsAdded ?? []) active.add(added.name);
      }
      declaredOnFirstTurn.push([...active]);
      const message: AssistantMessage = {
        role: "assistant",
        api: m.api,
        provider: m.provider,
        model: m.id,
        timestamp: Date.now(),
        content: [{ type: "text", text: "Ready to edit budget.xlsx" }],
        stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    };

    await session.prompt("Please inspect data/budget.xlsx for me");
    assert.ok(declaredOnFirstTurn[0]!.includes("sheet_read"), "default .xlsx mention pre-activates sheets core tool on turn 1");
    assert.ok(!declaredOnFirstTurn[0]!.includes("sheet_export"), "pre-activation still keeps extended tools deferred");
  } finally {
    adapter.thaw();
    await workspaces.dispose();
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    if (roots === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = roots;
    await rm(cwd, { recursive: true, force: true });
  }
});
