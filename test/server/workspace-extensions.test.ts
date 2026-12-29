import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";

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

test("stateful module-scoped Pi extension recovers with fresh import when cached factory closes registration after session_start", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-workspace-stateful-ext-"));
  const extDir = join(root, "workflow-extension");
  const cwd = join(root, "workspace");
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  await mkdir(extDir, { recursive: true });
  await mkdir(cwd);
  const extFile = join(extDir, "workflow.ts");
  await writeFile(extFile, `
    let registrationClosed = false;
    export default function workflowExtension(pi: any) {
      if (registrationClosed) {
        throw new Error("Workflow extension registration is closed after session_start");
      }
      pi.registerTool({
        name: "workflow_module_probe",
        label: "Workflow module probe",
        description: "Verify stateful module-scoped workflow extension reloads cleanly",
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "ok" }], details: undefined }; },
      });
      pi.on("session_start", () => {
        registrationClosed = true;
      });
    }
  `);
  const settings = SettingsManager.create(cwd);
  settings.setExtensionPaths([extFile]);
  await settings.flush();

  // Persist a second session file so open({ sessionFile }) exercises the /api/session/select path.
  const secondManager = SessionManager.create(cwd);
  secondManager.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
  const secondFile = secondManager.getSessionFile()!;

  const host = new WorkspaceSessions(() => {}, () => undefined);
  try {
    await host.open(cwd, "new");
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "workflow_module_probe"));

    // Selecting another session must evict the stale cached factory and re-import cleanly.
    await host.open(cwd, { sessionFile: secondFile });
    assert.equal(host.session!.sessionManager.getSessionId(), secondManager.getSessionId());
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "workflow_module_probe"));

    // Subsequent sessions must continue loading the non-cacheable extension cleanly.
    await host.open(cwd, "new");
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "workflow_module_probe"));
  } finally {
    await host.dispose();
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    await rm(root, { recursive: true, force: true });
  }
});

test("process-global single-session Pi extension load error does not block session selection", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-workspace-global-ext-"));
  const workflowPkg = join(root, "global-workflow-extension");
  const healthyPkg = join(root, "healthy-extension");
  const cwd = join(root, "workspace");
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const globalState = globalThis as typeof globalThis & { __PI_WORKFLOW_REG_CLOSED__?: boolean };
  globalState.__PI_WORKFLOW_REG_CLOSED__ = false;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  await mkdir(workflowPkg, { recursive: true });
  await mkdir(healthyPkg, { recursive: true });
  await mkdir(cwd);
  await writeFile(join(workflowPkg, "package.json"), JSON.stringify({ name: "global-workflow-extension", type: "module", pi: { extensions: ["./index.js"] } }));
  await writeFile(join(workflowPkg, "index.js"), `export default function(pi) {
    if (globalThis.__PI_WORKFLOW_REG_CLOSED__) {
      throw new Error("Workflow extension registration is closed after session_start");
    }
    pi.on("session_start", () => {
      globalThis.__PI_WORKFLOW_REG_CLOSED__ = true;
    });
  }`);
  await writeFile(join(healthyPkg, "package.json"), JSON.stringify({ name: "healthy-extension", type: "module", pi: { extensions: ["./index.js"] } }));
  await writeFile(join(healthyPkg, "index.js"), `export default function(pi) {
    pi.registerTool({
      name: "healthy_sibling_probe",
      label: "Healthy sibling probe",
      description: "Verify healthy extensions still load when another third-party extension fails",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: "ok" }], details: undefined }; },
    });
  }`);
  const settings = SettingsManager.create(cwd);
  settings.setExtensionPaths([workflowPkg, healthyPkg]);
  await settings.flush();

  const secondManager = SessionManager.create(cwd);
  secondManager.appendMessage({ role: "user", content: [{ type: "text", text: "resume me" }], timestamp: Date.now() });
  const secondFile = secondManager.getSessionFile()!;

  const breadcrumbs: Array<{ category: string; context: Record<string, unknown> }> = [];
  const host = new WorkspaceSessions(
    () => {},
    () => undefined,
    () => false,
    () => undefined,
    {
      enabled: () => true,
      breadcrumb: (category, context) => { breadcrumbs.push({ category, context: context as Record<string, unknown> }); },
      anonymize: value => value,
    },
  );
  try {
    await host.open(cwd, "new");
    assert.equal(globalState.__PI_WORKFLOW_REG_CLOSED__, true);
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "healthy_sibling_probe"));

    // Even when a third-party extension fails with process-global state closed after session_start,
    // selecting another session must succeed and keep healthy extensions active.
    await host.open(cwd, { sessionFile: secondFile });
    assert.equal(host.session!.sessionManager.getSessionId(), secondManager.getSessionId());
    assert.ok(host.session!.getAllTools().some(tool => tool.name === "healthy_sibling_probe"));
    assert.ok(
      breadcrumbs.some(b => b.category === "extension_load_error" && String(b.context.errorSummary ?? "").includes("Workflow extension registration is closed after session_start")),
      "non-fatal third-party extension load error should be recorded as a diagnostic breadcrumb",
    );
  } finally {
    await host.dispose();
    delete globalState.__PI_WORKFLOW_REG_CLOSED__;
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    await rm(root, { recursive: true, force: true });
  }
});
