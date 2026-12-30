import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { BridgeEvent } from "../../src/contracts/bridge-contract.ts";
import type { DiagnosticEventPayload } from "../../src/contracts/telemetry.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";

function bridgeHostStub(getHost: () => WorkspaceSessions): BridgeHost {
  const emptyConfig = {
    projectTrusted: true,
    global: { packages: [], extensions: [], skills: [] },
    project: { packages: [], extensions: [], skills: [] },
    installed: { packages: [], extensions: [], skills: [] },
  };
  return {
    snapshot: () => getHost().snapshot(),
    workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
    models: () => [],
    async setModel() {},
    async setThinkingLevel() {},
    config: () => emptyConfig,
    async updateConfig() { return emptyConfig; },
    send() {},
    abort() {},
    async newSession() {},
  };
}

test("nested SDK sessions load ordinary Pi extensions without reloading pi-webapp", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-workspace-extensions-"));
  const pkg = join(root, "ordinary-extension");
  const secondHost = join(root, "second-pi-webapp");
  const cwd = join(root, "workspace");
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const global = globalThis as typeof globalThis & { __PI_NESTED_EXTENSION_PROBE__?: string[] };
  const probe: string[] = [];
  global.__PI_NESTED_EXTENSION_PROBE__ = probe;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  await mkdir(pkg, { recursive: true });
  await mkdir(secondHost, { recursive: true });
  await mkdir(cwd);
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "ordinary-extension", type: "module", pi: { extensions: ["./index.js"] } }));
  await writeFile(join(pkg, "index.js"), `export default function(pi) {
    pi.registerTool({
      name: 'nested_probe', label: 'Nested probe', description: 'Verify ordinary extension loading',
      parameters: {type: 'object', properties: {}},
      async execute() { return {content: [{type: 'text', text: 'ok'}], details: undefined}; },
    });
    pi.on('session_start', () => { globalThis.__PI_NESTED_EXTENSION_PROBE__.push('ordinary'); });
  }`);
  await writeFile(join(secondHost, "package.json"), JSON.stringify({ name: "pi-webapp", type: "module", pi: { extensions: ["./index.js"] } }));
  await writeFile(join(secondHost, "index.js"), `export default function(pi) { pi.on('session_start', () => { globalThis.__PI_NESTED_EXTENSION_PROBE__.push('second-pi-webapp'); }); }`);
  const settings = SettingsManager.create(cwd);
  settings.setExtensionPaths([pkg, secondHost, fileURLToPath(new URL("../fixtures/nested-self-extension.ts", import.meta.url))]);
  await settings.flush();
  const host = new WorkspaceSessions(() => {}, () => undefined);
  try {
    await host.open(cwd, "new");
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "nested_probe"));
    assert.deepEqual(probe, ["ordinary"], "another installed pi-webapp copy must not become a second host");
    assert.ok(!(await readdir(pkg)).some(name => name.startsWith(".pi-web-runtime-")), "ordinary extension sources are never copied beside themselves");
    await host.reload();
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "nested_probe"));
    assert.deepEqual(probe, ["ordinary", "ordinary"]);
  } finally {
    await host.dispose();
    delete global.__PI_NESTED_EXTENSION_PROBE__;
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    await rm(root, { recursive: true, force: true });
  }
});

test("new sessions recover when a cached stateful extension closes registration after session_start", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-stateful-workflow-ext-"));
  const agentDir = join(root, "agent");
  const extDir = join(agentDir, "extensions");
  const statefulExt = join(extDir, "workflow-stateful.ts");
  const statelessExt = join(extDir, "stateless-sibling.ts");
  const cwd = join(root, "workspace");
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const g = globalThis as typeof globalThis & { __PI_STATELESS_IMPORTS__?: number };
  g.__PI_STATELESS_IMPORTS__ = 0;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await Promise.all([mkdir(extDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
  await writeFile(statefulExt, `
    let registrationClosed = false;
    export default function workflowExtension(pi: any) {
      if (registrationClosed) {
        throw new Error("Workflow extension registration is closed after session_start");
      }
      pi.registerTool({
        name: "workflow_step",
        label: "Workflow step",
        description: "Runs a workflow step",
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "ok" }], details: undefined }; },
      });
      pi.on("session_start", () => {
        registrationClosed = true;
      });
    }
  `);
  await writeFile(statelessExt, `
    const g = globalThis as Record<string, any>;
    g.__PI_STATELESS_IMPORTS__ = (g.__PI_STATELESS_IMPORTS__ ?? 0) + 1;
    export default function statelessExtension(pi: any) {
      pi.registerTool({
        name: "stateless_sibling",
        label: "Stateless sibling",
        description: "Verifies unrelated healthy extensions remain cached",
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "ok" }], details: undefined }; },
      });
    }
  `);

  const host = new WorkspaceSessions(() => {}, () => undefined);
  try {
    await host.open(cwd, "new");
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "workflow_step"));
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "stateless_sibling"));
    assert.equal(g.__PI_STATELESS_IMPORTS__, 1);

    // Opening a second session while the first remains retained must evict the stale
    // cached factory, re-import a fresh module instance, and keep both extensions active.
    await host.open(cwd, "new");
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "workflow_step"));
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "stateless_sibling"));
    assert.equal(g.__PI_STATELESS_IMPORTS__, 1, "healthy sibling extension must remain cached");

    // Subsequent new sessions must continue bypassing the cache for the stateful extension.
    await host.open(cwd, "new");
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "workflow_step"));
    assert.equal(g.__PI_STATELESS_IMPORTS__, 1);
  } finally {
    await host.dispose();
    delete g.__PI_STATELESS_IMPORTS__;
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    await rm(root, { recursive: true, force: true });
  }
});

test("ordinary Pi extension load errors that persist across fresh imports do not block new sessions while web plugin load errors still fail", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-global-workflow-ext-"));
  const agentDir = join(root, "agent");
  const extDir = join(agentDir, "extensions");
  const globalSingletonExt = join(extDir, "workflow-global.ts");
  const healthyExt = join(extDir, "healthy-ext.ts");
  const brokenWebPlugin = join(root, "broken-web-plugin");
  const cwd = join(root, "workspace");
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedDev = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  const g = globalThis as typeof globalThis & { __PI_GLOBAL_WORKFLOW_CLOSED__?: boolean };
  g.__PI_GLOBAL_WORKFLOW_CLOSED__ = false;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  await Promise.all([
    mkdir(extDir, { recursive: true }),
    mkdir(join(brokenWebPlugin, "dist"), { recursive: true }),
    mkdir(cwd, { recursive: true }),
  ]);
  await writeFile(globalSingletonExt, `
    const g = globalThis as Record<string, any>;
    export default function globalWorkflowExtension(pi: any) {
      if (g.__PI_GLOBAL_WORKFLOW_CLOSED__) {
        throw new Error("Workflow extension registration is closed after session_start");
      }
      pi.on("session_start", () => {
        g.__PI_GLOBAL_WORKFLOW_CLOSED__ = true;
      });
    }
  `);
  await writeFile(healthyExt, `
    export default function healthyExtension(pi: any) {
      pi.registerTool({
        name: "healthy_ordinary_tool",
        label: "Healthy tool",
        description: "Survives a sibling ordinary extension load failure",
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "ok" }], details: undefined }; },
      });
    }
  `);
  await writeFile(join(brokenWebPlugin, "package.json"), JSON.stringify({
    name: "broken-web-plugin",
    type: "module",
    pi: { extensions: ["./dist/extension.js"] },
    piWebapp: { apiVersion: 1, client: "./dist/client.js" },
  }));
  await writeFile(join(brokenWebPlugin, "dist/client.js"), "export default { id: 'broken-web-plugin', apiVersion: 1, activate() {} };");
  await writeFile(join(brokenWebPlugin, "dist/extension.js"), "export default function() { throw new Error('web plugin factory broken'); }");

  const host = new WorkspaceSessions(() => {}, () => undefined);
  try {
    await host.open(cwd, "new");
    const firstId = host.snapshot().sessionId;
    assert.equal(g.__PI_GLOBAL_WORKFLOW_CLOSED__, true);
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "healthy_ordinary_tool"));

    // Even when a process-global singleton ordinary Pi extension still fails after fresh import,
    // creating a new session must succeed and keep other healthy extensions loaded.
    await host.open(cwd, "new");
    assert.notEqual(host.snapshot().sessionId, firstId);
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "healthy_ordinary_tool"));

    // Web plugin load failures remain fatal so broken host plugins are never silently ignored.
    process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = brokenWebPlugin;
    await assert.rejects(host.reload(), /web plugin factory broken/);
  } finally {
    await host.dispose();
    delete g.__PI_GLOBAL_WORKFLOW_CLOSED__;
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    if (savedDev === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
    else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = savedDev;
    await rm(root, { recursive: true, force: true });
  }
});

test("ordinary extension sendUserMessage rejection and runtime hook errors surface locally without reporting synthetic Agent execution failed telemetry", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-ext-runtime-error-"));
  const agentDir = join(root, "agent");
  const extDir = join(agentDir, "extensions");
  const cwd = join(root, "workspace");
  const webRoot = join(root, "web-dist");
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedDev = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  await Promise.all([
    mkdir(extDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(webRoot, { recursive: true }),
  ]);
  await writeFile(join(webRoot, "index.html"), "<!doctype html><div id='root'></div>");
  await writeFile(join(extDir, "busy-sender.ts"), `
    export default function busySender(pi: any) {
      let sent = false;
      pi.registerTool({
        name: "noop_probe",
        label: "Noop probe",
        description: "Test tool",
        parameters: { type: "object", properties: {} },
        async execute() {
          return { content: [{ type: "text", text: "ok" }], details: undefined };
        },
      });
      pi.on("tool_execution_start", () => {
        if (!sent) {
          sent = true;
          // Calling sendUserMessage without deliverAs while streaming triggers
          // AgentSession._bindExtensionCore -> runner.emitError({ extensionPath: "<runtime>", event: "send_user_message" }).
          pi.sendUserMessage("follow-up without deliverAs");
        }
      });
      pi.on("turn_start", () => {
        throw new Error("ordinary extension turn_start boom");
      });
    }
  `);

  const telemetryEvents: DiagnosticEventPayload[] = [];
  const breadcrumbs: Array<{ category: string; context?: Record<string, unknown> }> = [];
  const published: BridgeEvent[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => {
      telemetryEvents.push(...batch);
      return true;
    },
  });
  let host: WorkspaceSessions | null = null;
  const bridge = await startBridge(bridgeHostStub(() => host!), webRoot, telemetry);
  host = new WorkspaceSessions(
    (event) => {
      published.push(event);
      bridge.publish(event);
    },
    () => undefined,
    () => false,
    (cause, context) => bridge.reportError(cause, context),
    {
      enabled: () => telemetry.enabled,
      breadcrumb: (category, context) => {
        breadcrumbs.push({ category, context: context as Record<string, unknown> | undefined });
        bridge.breadcrumb(category, context);
      },
      anonymize: (value) => value,
    },
  );

  try {
    await host.open(cwd, "new");
    const session = host.session!;
    const model = session.modelRuntime.getModels("openai")[0]!;
    await session.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
    await session.setModel(model);

    let turn = 0;
    session.agent.streamFunction = async (activeModel) => {
      const first = turn++ === 0;
      const message: AssistantMessage = {
        role: "assistant",
        api: activeModel.api,
        provider: activeModel.provider,
        model: activeModel.id,
        content: first
          ? [{ type: "toolCall", id: "call-1", name: "noop_probe", arguments: {} }]
          : [{ type: "text", text: "done" }],
        stopReason: first ? "toolUse" : "stop",
        timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: first ? "toolUse" : "stop", message });
      stream.end(message);
      return stream;
    };

    await host.send("Run a tool");
    await session.waitForIdle();
    // Flush microtasks so the async sendUserMessage rejection reaches runner.emitError.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await telemetry.flush();

    const errorEvents = published.filter((event): event is Extract<BridgeEvent, { type: "error" }> => event.type === "error");
    assert.ok(
      errorEvents.some((event) => event.message.includes("stage=send_user_message")),
      `expected local send_user_message diagnostic event, got: ${JSON.stringify(errorEvents)}`,
    );
    assert.ok(
      errorEvents.some((event) => event.message.includes("stage=turn_start")),
      `expected local turn_start diagnostic event, got: ${JSON.stringify(errorEvents)}`,
    );
    for (const event of errorEvents) {
      assert.equal(event.errorCode, "extension_error");
      assert.equal(event.errorReported, true);
    }
    assert.equal(
      telemetryEvents.length,
      0,
      `ordinary extension and <runtime> send_user_message errors must not emit Hub error telemetry: ${JSON.stringify(telemetryEvents)}`,
    );
    assert.ok(
      breadcrumbs.some((item) => item.category === "extension_error" && item.context?.stage === "send_user_message"),
      `expected extension_error breadcrumb for send_user_message, got: ${JSON.stringify(breadcrumbs)}`,
    );
  } finally {
    await host.dispose();
    await bridge.close();
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    if (savedDev === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
    else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = savedDev;
    await rm(root, { recursive: true, force: true });
  }
});

test("web plugin runtime extension errors attribute warning telemetry to pluginId without leaking unquoted message text", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-plugin-runtime-error-"));
  const agentDir = join(root, "agent");
  const pkg = join(root, "noisy-web-plugin");
  const cwd = join(root, "workspace");
  const webRoot = join(root, "web-dist");
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedDev = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = pkg;
  await Promise.all([
    mkdir(join(pkg, "dist"), { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(webRoot, { recursive: true }),
  ]);
  await writeFile(join(webRoot, "index.html"), "<!doctype html><div id='root'></div>");
  await writeFile(join(pkg, "package.json"), JSON.stringify({
    name: "noisy-web-plugin",
    type: "module",
    pi: { extensions: ["./dist/extension.js"] },
    piWebapp: { apiVersion: 1, client: "./dist/client.js" },
  }));
  await writeFile(join(pkg, "dist/client.js"), "export default { id: 'noisy-web-plugin', apiVersion: 1, activate() {} };");
  await writeFile(join(pkg, "dist/extension.js"), `
    export default function(pi) {
      pi.on("turn_start", () => {
        throw new Error("private unquoted user draft leaked inside plugin error");
      });
    }
  `);

  const telemetryEvents: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: { hubUrl: "https://hub.example.com", deviceToken: "dev-tok" },
    monitor: false,
    transport: async (batch) => {
      telemetryEvents.push(...batch);
      return true;
    },
  });
  let host: WorkspaceSessions | null = null;
  const bridge = await startBridge(bridgeHostStub(() => host!), webRoot, telemetry);
  host = new WorkspaceSessions(
    (event) => bridge.publish(event),
    () => undefined,
    () => false,
    (cause, context) => bridge.reportError(cause, context),
    {
      enabled: () => telemetry.enabled,
      breadcrumb: (category, context) => bridge.breadcrumb(category, context),
      anonymize: (value) => value,
    },
  );

  try {
    await host.open(cwd, "new");
    const session = host.session!;
    const model = session.modelRuntime.getModels("openai")[0]!;
    await session.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
    await session.setModel(model);
    session.agent.streamFunction = async (activeModel) => {
      const message: AssistantMessage = {
        role: "assistant",
        api: activeModel.api,
        provider: activeModel.provider,
        model: activeModel.id,
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
        timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    };

    await host.send("Hello");
    await session.waitForIdle();
    await telemetry.flush();

    assert.equal(telemetryEvents.length, 1);
    assert.equal(telemetryEvents[0]?.level, "warning");
    assert.equal(telemetryEvents[0]?.stage, "extension");
    assert.equal(telemetryEvents[0]?.plugin_id, "noisy-web-plugin");
    assert.notEqual(telemetryEvents[0]?.error_message, "Agent execution failed");
    assert.ok(!JSON.stringify(telemetryEvents).includes("private unquoted user draft"));
  } finally {
    await host.dispose();
    await bridge.close();
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    if (savedDev === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
    else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = savedDev;
    await rm(root, { recursive: true, force: true });
  }
});
