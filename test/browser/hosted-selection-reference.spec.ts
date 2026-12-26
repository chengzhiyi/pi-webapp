import { test, expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { HostedDevSources } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { sha256 } from "../../src/server/plugins/hosted/state/resources.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { terminalHost } from "../helpers/terminal-host.ts";

const VIDEO_FIXTURE_ID = "@test/video-range-fixture";
const DOC_FIXTURE_ID = "@test/doc-paragraph-fixture";
const LEGACY_FIXTURE_ID = "@test/legacy-context-fixture";

/** Shared minimal hosted frame RPC client for synthetic E2E test plugins (no inline script under strict CSP). */
const FRAME_RPC_CLIENT = `
function connectHost(handlers) {
  const params = new URLSearchParams(location.search);
  const parentOrigin = params.get("parentOrigin");
  const expected = {
    pluginId: params.get("pluginId"),
    generation: Number(params.get("generation")),
    mountId: params.get("mountId"),
  };
  let port = null;
  let seq = 0;
  const pending = new Map();
  function call(method, input) {
    if (!port) return Promise.reject(new Error("Host port not connected"));
    const id = "client-" + (++seq);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      port.postMessage({ type: "request", id, method, input });
    });
  }
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.origin !== parentOrigin || !data || data.type !== "pi:hosted:connect" || data.protocol !== 1) return;
    if (data.pluginId !== expected.pluginId || data.generation !== expected.generation || data.mountId !== expected.mountId) return;
    port = event.ports[0];
    if (!port) return;
    port.onmessage = async (msgEvent) => {
      const msg = msgEvent.data;
      if (!msg || typeof msg.id !== "string") return;
      if (msg.type === "response") {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.value);
        else entry.reject(Object.assign(new Error(msg.error?.message || "Host RPC error"), msg.error || {}));
        return;
      }
      if (msg.type === "request") {
        try {
          let value = null;
          if (msg.method === "initialize") {
            value = (await handlers.initialize?.(msg.input)) ?? { ok: true };
            setTimeout(() => { void call("changed", { dirty: false, busy: false }).catch(() => {}); }, 0);
          }
          else if (msg.method === "update") value = (await handlers.update?.(msg.input)) ?? null;
          else if (msg.method === "flush") value = null;
          else if (msg.method === "freeze") value = { dirty: false };
          else if (msg.method === "restore") value = null;
          else if (msg.method === "dispose") value = null;
          else if (msg.method === "restoreSelection") value = await handlers.restoreSelection(msg.input);
          else throw new Error("Unsupported method: " + msg.method);
          port.postMessage({ type: "response", id: msg.id, ok: true, value });
        } catch (err) {
          port.postMessage({ type: "response", id: msg.id, ok: false, error: { code: err?.code || "plugin_error", message: err?.message || String(err) } });
        }
      }
    };
    port.start();
  });
  return { call };
}
`;

async function writeFixturePlugin(
  dir: string,
  spec: {
    id: string;
    name: string;
    prefix: string;
    capabilities: string[];
    frameHtml: string;
    frameJs: string;
  },
) {
  await mkdir(join(dir, "dist"), { recursive: true });
  const runtimeJs = `export const createRuntime = () => ({ describe: () => ({ tools: [] }), health: () => ({ ok: true }), invoke: async () => ({ ok: true }) });`;
  const files = [
    { path: "runtime.js", content: runtimeJs, mime: "text/javascript" },
    { path: "frame.html", content: spec.frameHtml, mime: "text/html" },
    { path: "frame.js", content: spec.frameJs, mime: "text/javascript" },
  ];
  for (const file of files) {
    await writeFile(join(dir, "dist", file.path), file.content);
  }
  await writeFile(join(dir, "dist", "resources.json"), JSON.stringify({
    version: 1,
    files: files.map((file) => ({
      path: `./dist/${file.path}`,
      bytes: Buffer.byteLength(file.content),
      sha256: sha256(file.content),
      mime: file.mime,
    })),
  }));
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name: spec.id,
    version: "0.1.0",
    type: "module",
    piWebapp: {
      apiVersion: 2,
      hostRange: ">=0.1.0 <1.0.0",
      runtimeProtocol: 1,
      backend: { entry: "./dist/runtime.js" },
      frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
      resourcesManifest: "./dist/resources.json",
      dataSchemaVersion: 1,
      supportedDataSchemas: [1],
      capabilities: spec.capabilities,
    },
    piWebappCatalog: {
      name: spec.name,
      description: { zh: spec.name, en: spec.name },
      policy: {
        tools: {},
        readonlyActions: [],
        actions: [],
        checkpointActions: [],
        contribution: {
          entry: { label: spec.name, description: { zh: spec.name, en: spec.name }, kind: "workspace", category: "design" },
          panels: ["workspace"],
          artifactTools: [],
          toolViews: [],
          panelAlias: { prefix: spec.prefix, kind: "workspace", title: spec.name },
        },
      },
    },
  }));
}

const VIDEO_FRAME_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Video Range Fixture</title></head>
<body>
  <div id="state" data-active-selection="range-a" data-version="v1">Active: range-a (00:04.0-00:09.5)</div>
  <div id="status"></div>
  <button id="select-a" type="button">Select Range A</button>
  <button id="select-b" type="button">Select Range B</button>
  <button id="attach-current" type="button">Attach Video Selection</button>
  <button id="attach-outside" type="button">Attach Outside Path</button>
  <button id="attach-malformed" type="button">Attach Malformed Locator</button>
  <button id="attach-ghost" type="button">Attach Nonexistent Sub-object</button>
  <button id="attempt-impersonate" type="button">Attempt Impersonation</button>
  <button id="bump-version" type="button">Bump Video Version</button>
  <script type="module" src="./frame.js"></script>
</body></html>`;

const VIDEO_FRAME_JS = `${FRAME_RPC_CLIENT}
const RANGES = {
  "range-a": { selectionId: "range-a", locator: { startSec: 4.0, endSec: 9.5, track: "main" }, summary: "00:04.0–00:09.5 · Opening walk" },
  "range-b": { selectionId: "range-b", locator: { startSec: 12.0, endSec: 18.0, track: "main" }, summary: "00:12.0–00:18.0 · Turnaround beat" },
};
let activeKey = "range-a";
let logicalVersion = "v1";
const stateEl = document.getElementById("state");
const statusEl = document.getElementById("status");
function render(extra = "") {
  const r = RANGES[activeKey];
  stateEl.dataset.activeSelection = activeKey;
  stateEl.dataset.version = logicalVersion;
  stateEl.textContent = "Active: " + activeKey + " (" + r.summary + ") [" + logicalVersion + "]" + (extra ? " " + extra : "");
}
const host = connectHost({
  initialize() { render(); return { ok: true }; },
  restoreSelection(req) {
    if (req.resourceVersion !== logicalVersion) {
      statusEl.textContent = "rejected:version_changed";
      return { ok: false, code: "version_changed", message: "Clip logical version changed to " + logicalVersion };
    }
    const loc = req.locator || {};
    const matched = Object.entries(RANGES).find(([, item]) => item.locator.startSec === loc.startSec && item.locator.endSec === loc.endSec && item.locator.track === loc.track);
    if (!matched) {
      statusEl.textContent = "rejected:invalid_selection";
      return { ok: false, code: "invalid_selection", message: "Selected time range does not exist in clip" };
    }
    activeKey = matched[0];
    render("RESTORED");
    statusEl.textContent = "restored:" + activeKey;
    return { ok: true };
  },
});
document.getElementById("select-a").addEventListener("click", () => { activeKey = "range-a"; render(); });
document.getElementById("select-b").addEventListener("click", () => { activeKey = "range-b"; render(); });
document.getElementById("bump-version").addEventListener("click", () => { logicalVersion = "v2"; render(); });
document.getElementById("attach-current").addEventListener("click", async () => {
  const r = RANGES[activeKey];
  try {
    await host.call("attachSelectionRef", {
      workspacePath: "media/demo-clip.json",
      resourceVersion: logicalVersion,
      selectionId: r.selectionId,
      locator: r.locator,
      summary: r.summary,
      preserve: ["camera framing", "background music"],
      editScope: "Adjust timing inside selected clip range",
    });
    statusEl.textContent = "attached:" + r.selectionId;
  } catch (err) {
    statusEl.textContent = "error:" + (err.reason || err.code || err.message);
  }
});
document.getElementById("attach-outside").addEventListener("click", async () => {
  try {
    await host.call("attachSelectionRef", {
      workspacePath: "../outside-secret.txt",
      resourceVersion: logicalVersion,
      selectionId: "escape",
      locator: { startSec: 0, endSec: 2 },
      summary: "Escape path",
    });
    statusEl.textContent = "unexpected:attached";
  } catch (err) {
    statusEl.textContent = "error:" + (err.reason || err.code || err.message);
  }
});
document.getElementById("attach-malformed").addEventListener("click", async () => {
  try {
    await host.call("attachSelectionRef", {
      workspacePath: "media/demo-clip.json",
      resourceVersion: logicalVersion,
      selectionId: "bad-loc",
      locator: {},
      summary: "Empty locator",
    });
    statusEl.textContent = "unexpected:attached";
  } catch (err) {
    statusEl.textContent = "error:" + (err.reason || err.code || err.message);
  }
});
document.getElementById("attach-ghost").addEventListener("click", async () => {
  try {
    await host.call("attachSelectionRef", {
      workspacePath: "media/demo-clip.json",
      resourceVersion: logicalVersion,
      selectionId: "range-ghost",
      locator: { startSec: 999, endSec: 1020, track: "ghost" },
      summary: "16:39–17:00 · Nonexistent sub-object",
      preserve: ["audio track"],
    });
    statusEl.textContent = "attached:range-ghost";
  } catch (err) {
    statusEl.textContent = "error:" + (err.reason || err.code || err.message);
  }
});
document.getElementById("attempt-impersonate").addEventListener("click", async () => {
  try {
    await host.call("attachSelectionRef", {
      pluginId: "${DOC_FIXTURE_ID}",
      workspacePath: "docs/draft.md",
      resourceVersion: "rev-1",
      selectionId: "para-2",
      locator: { paragraphId: "p2" },
      summary: "Impersonated doc selection",
    });
    statusEl.textContent = "unexpected:attached";
  } catch (err) {
    statusEl.textContent = "error:" + (err.reason || err.code || err.message);
  }
});
`;

const DOC_FRAME_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Document Paragraph Fixture</title></head>
<body>
  <div id="state" data-active-paragraph="p1">Active: p1</div>
  <div id="status"></div>
  <button id="select-p1" type="button">Select Paragraph 1</button>
  <button id="select-p2" type="button">Select Paragraph 2</button>
  <button id="attach-via-fill" type="button">Attach Paragraph Selection</button>
  <script type="module" src="./frame.js"></script>
</body></html>`;

const DOC_FRAME_JS = `${FRAME_RPC_CLIENT}
const PARAGRAPHS = {
  p1: { selectionId: "para-1", locator: { paragraphId: "p1", startOffset: 0, endOffset: 32 }, summary: "Paragraph 1 · Intro" },
  p2: { selectionId: "para-2", locator: { paragraphId: "p2", startOffset: 0, endOffset: 64 }, summary: "Paragraph 2 · Core argument" },
};
let activePara = "p1";
const stateEl = document.getElementById("state");
const statusEl = document.getElementById("status");
function render(extra = "") {
  stateEl.dataset.activeParagraph = activePara;
  stateEl.textContent = "Active: " + activePara + " (" + PARAGRAPHS[activePara].summary + ")" + (extra ? " " + extra : "");
}
const host = connectHost({
  initialize() { render(); return { ok: true }; },
  restoreSelection(req) {
    const pid = req.locator?.paragraphId;
    if (!pid || !PARAGRAPHS[pid]) {
      statusEl.textContent = "rejected:invalid_selection";
      return { ok: false, code: "invalid_selection", message: "Paragraph no longer exists" };
    }
    activePara = pid;
    render("RESTORED");
    statusEl.textContent = "restored:" + activePara;
    return { ok: true };
  },
});
document.getElementById("select-p1").addEventListener("click", () => { activePara = "p1"; render(); });
document.getElementById("select-p2").addEventListener("click", () => { activePara = "p2"; render(); });
document.getElementById("attach-via-fill").addEventListener("click", async () => {
  const p = PARAGRAPHS[activePara];
  try {
    await host.call("fillComposer", {
      text: "",
      selectionRef: {
        workspacePath: "docs/draft.md",
        resourceVersion: "rev-1",
        selectionId: p.selectionId,
        locator: p.locator,
        summary: p.summary,
        preserve: ["terminology", "tone"],
        editScope: "Clarify selected paragraph only",
      },
    });
    statusEl.textContent = "attached:" + p.selectionId;
  } catch (err) {
    statusEl.textContent = "error:" + (err.reason || err.code || err.message);
  }
});
`;

const LEGACY_FRAME_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Legacy Context Fixture</title></head>
<body>
  <div id="status">ready</div>
  <button id="report-legacy" type="button">Report Legacy Context</button>
  <button id="attempt-unauth" type="button">Attempt Unauthorized Attach</button>
  <button id="attempt-impersonate" type="button">Attempt Impersonation</button>
  <script type="module" src="./frame.js"></script>
</body></html>`;

const LEGACY_FRAME_JS = `${FRAME_RPC_CLIENT}
const statusEl = document.getElementById("status");
const host = connectHost({
  initialize() { statusEl.textContent = "initialized"; return { ok: true }; },
  restoreSelection() { return { ok: false, code: "unsupported", message: "Legacy plugin does not support restoreSelection" }; },
});
document.getElementById("report-legacy").addEventListener("click", async () => {
  await host.call("reportContext", {
    detail: "Legacy Board · Card 7",
    reference: "Legacy text-only reference for Card 7",
  });
  statusEl.textContent = "legacy-context-reported";
});
document.getElementById("attempt-unauth").addEventListener("click", async () => {
  try {
    await host.call("attachSelectionRef", {
      workspacePath: "docs/draft.md",
      resourceVersion: "rev-1",
      selectionId: "unauth-1",
      locator: { item: 7 },
      summary: "Unauthorized selection",
    });
    statusEl.textContent = "unexpected:allowed";
  } catch (err) {
    statusEl.textContent = "denied:" + (err.reason || err.code || err.message);
  }
});
document.getElementById("attempt-impersonate").addEventListener("click", async () => {
  try {
    await host.call("attachSelectionRef", {
      pluginId: "${VIDEO_FIXTURE_ID}",
      workspacePath: "media/demo-clip.json",
      resourceVersion: "v1",
      selectionId: "imposter-1",
      locator: { startSec: 4, endSec: 9.5 },
      summary: "Impersonated selection",
    });
    statusEl.textContent = "unexpected:allowed";
  } catch (err) {
    statusEl.textContent = "denied:" + (err.reason || err.code || err.message);
  }
});
`;

async function createSelectionHarness(page: Page) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hosted-selection-ref-e2e-")));
  const cwd = join(root, "workspace");
  await mkdir(join(cwd, "media"), { recursive: true });
  await mkdir(join(cwd, "docs"), { recursive: true });
  await writeFile(join(cwd, "media", "demo-clip.json"), JSON.stringify({ duration: 30, version: 1 }));
  await writeFile(join(cwd, "docs", "draft.md"), "# Story\n\nParagraph 1 intro.\n\nParagraph 2 core argument.\n");
  await writeFile(join(root, "outside-secret.txt"), "OUTSIDE_SECRET");

  const videoDir = join(root, "plugins", "video");
  const docDir = join(root, "plugins", "doc");
  const legacyDir = join(root, "plugins", "legacy");
  await writeFixturePlugin(videoDir, {
    id: VIDEO_FIXTURE_ID,
    name: "Video Range",
    prefix: "vref:",
    capabilities: ["panels", "selection.references"],
    frameHtml: VIDEO_FRAME_HTML,
    frameJs: VIDEO_FRAME_JS,
  });
  await writeFixturePlugin(docDir, {
    id: DOC_FIXTURE_ID,
    name: "Doc Paragraph",
    prefix: "dref:",
    capabilities: ["panels", "selection.references"],
    frameHtml: DOC_FRAME_HTML,
    frameJs: DOC_FRAME_JS,
  });
  await writeFixturePlugin(legacyDir, {
    id: LEGACY_FIXTURE_ID,
    name: "Legacy Panel",
    prefix: "lref:",
    capabilities: ["panels"],
    frameHtml: LEGACY_FRAME_HTML,
    frameJs: LEGACY_FRAME_JS,
  });

  const priorAgent = process.env.PI_CODING_AGENT_DIR;
  const priorDev = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";

  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url))],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  const dev = new HostedDevSources({
    env: { PI_WEBAPP_HOSTED_DEV_ROOTS: [videoDir, docDir, legacyDir].join(delimiter) },
    configPath: join(root, "none.json"),
  });
  let bridge: Bridge | undefined;
  let sessions!: WorkspaceSessions;
  const knownSessions = new Set<string>();
  const scope = (dir: string, sessionId: string) => ({ cwd: dir, sessionId, workspaceId: "workspace" });
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    workerEntry,
    hostVersion: "0.1.68",
    ownerId: "local-test-principal",
    devArchives: dev.archives,
    devRoots: dev.roots,
    catalog: [...OFFICIAL_PLUGINS, ...dev.catalog],
    policies: new Map([...DEFAULT_POLICIES, ...dev.policies]),
    resolveSession: (sessionId) => {
      const retained = sessions?.hostedScope(sessionId);
      if (retained) return scope(retained.cwd, sessionId);
      return knownSessions.has(sessionId) ? scope(cwd, sessionId) : null;
    },
    changed: () => bridge?.publish({ type: "hosted_plugins_changed" }),
    fetch: (async () => { throw new Error("no registry access in test"); }) as typeof fetch,
  });
  sessions = new WorkspaceSessions(
    (event) => bridge?.publish(event),
    () => undefined,
    () => false,
    undefined,
    undefined,
    undefined,
    [],
    { adapter: integration.adapter, scope },
  );
  await integration.start();
  await sessions.open(cwd, "new");
  const sessionA = sessions.session!;
  const sessionAId = sessionA.sessionManager.getSessionId();
  knownSessions.add(sessionAId);
  const model = sessionA.modelRuntime.getModels("openai")[0]!;
  await sessionA.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
  await sessionA.setModel(model);
  sessionA.agent.streamFunction = async (m) => {
    const message: AssistantMessage = {
      role: "assistant",
      api: m.api,
      provider: m.provider,
      model: m.id,
      timestamp: Date.now(),
      content: [{ type: "text", text: "Received selection feedback." }],
      stopReason: "stop",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
    return stream;
  };

  const sentPayloads: string[] = [];
  const { host } = terminalHost(cwd);
  host.hosted = integration.handlers;
  host.snapshot = () => sessions.snapshot();
  host.models = () => [{ provider: sessionA.model!.provider, id: sessionA.model!.id, name: sessionA.model!.name }];
  host.send = (_id, text, images, correlation, delivery) => {
    sentPayloads.push(text);
    return sessions.send(text, images, correlation, delivery);
  };
  host.workspaces = async () => ({
    items: [{ id: "workspace", title: "Local workspace", path: cwd }],
    activeId: "workspace",
    sessions: [
      { id: sessions.snapshot().sessionId, workspaceId: "workspace", path: null, name: "Selection test", modified: new Date().toISOString() },
    ],
  });
  host.selectSession = async () => {};
  host.newSession = async () => {
    await sessions.open(cwd, "new");
    const nextId = sessions.session?.sessionManager.getSessionId();
    if (nextId) knownSessions.add(nextId);
  };

  bridge = await startBridge(
    host,
    fileURLToPath(new URL("../../web/dist/", import.meta.url)),
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(root, "plugins.json") },
  );
  const address = new URL(bridge.url);
  const headers = {
    Authorization: `Bearer ${address.hash.slice(1)}`,
    Origin: address.origin,
    "Content-Type": "application/json",
  };
  const manage = async (pluginId: string, operation: string) => {
    const res = await fetch(`${address.origin}/api/hosted-plugins/manage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pluginId, operation }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  for (const id of [VIDEO_FIXTURE_ID, DOC_FIXTURE_ID, LEGACY_FIXTURE_ID]) {
    await manage(id, "install");
    await manage(id, "enable");
  }

  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.addInitScript(() => {
    localStorage.setItem("pi-web-locale", "en");
    localStorage.setItem("pi-web-theme", "light");
  });

  const close = async () => {
    try {
      await integration.shutdown();
    } finally {
      await bridge?.close();
      await sessions.dispose();
      if (priorAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorAgent;
      if (priorDev === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = priorDev;
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  };

  return {
    root,
    cwd,
    bridge,
    address,
    headers,
    sessions,
    sessionAId,
    sentPayloads,
    errors,
    manage,
    close,
  };
}

test("heterogeneous video-range and doc-paragraph plugins attach removable selection refs, preserve draft without auto-sending, and restore selections after tab switching", async ({ page }) => {
  test.setTimeout(90_000);
  const h = await createSelectionHarness(page);
  try {
    await page.goto(h.bridge.url);
    const mainEditor = page.getByRole("textbox", { name: "Send a message to the current Pi session", exact: true });
    await expect(mainEditor).toBeVisible();
    await mainEditor.fill("Keep my existing draft text.");

    // Open right sidebar and launch both heterogeneous test plugins
    await page.getByRole("button", { name: "Open right sidebar" }).click();
    const panel = page.locator("[data-sidebar-right-session]");
    await panel.getByRole("button", { name: "Video Range", exact: true }).click();
    const videoFrame = page.frameLocator('iframe[title="Video Range workspace"]');
    await expect(videoFrame.locator("#select-b")).toBeVisible({ timeout: 15_000 });
    await videoFrame.locator("#select-b").click();
    await expect(videoFrame.locator("#state")).toHaveAttribute("data-active-selection", "range-b");
    await videoFrame.locator("#attach-current").click();
    await expect(videoFrame.locator("#status")).toHaveText("attached:range-b");

    // Acceptance 1: Draft preserved, removable chip shows resource/version/summary/preserve/scope, NOTHING sent
    await expect(mainEditor).toHaveText("Keep my existing draft text.");
    const composerRail = page.locator("[data-composer-selection-rail]");
    await expect(composerRail.locator("[data-composer-selection-ref]")).toHaveCount(1);
    const videoChip = composerRail.locator(`[data-plugin-id="${VIDEO_FIXTURE_ID}"]`);
    await expect(videoChip).toContainText("demo-clip.json");
    await expect(videoChip).toContainText("v1");
    await expect(videoChip).toContainText("00:12.0–00:18.0 · Turnaround beat");
    await expect(videoChip).toContainText("Preserve: camera framing");
    await expect(videoChip).toContainText("Preserve: background music");
    await expect(videoChip).toContainText("Scope: Adjust timing inside selected clip range");
    expect(h.sentPayloads).toHaveLength(0);

    // Open second heterogeneous plugin (Document Paragraph) via Guide tab
    await panel.getByRole("button", { name: "New tab" }).click();
    await panel.getByRole("button", { name: "Doc Paragraph", exact: true }).click();
    const docFrame = page.frameLocator('iframe[title="Doc Paragraph workspace"]');
    await expect(docFrame.locator("#select-p2")).toBeVisible({ timeout: 15_000 });
    await docFrame.locator("#select-p2").click();
    await docFrame.locator("#attach-via-fill").click();
    await expect(docFrame.locator("#status")).toHaveText("attached:para-2");

    // Draft still preserved; both heterogeneous chips present; still zero messages sent
    await expect(mainEditor).toHaveText("Keep my existing draft text.");
    await expect(composerRail.locator("[data-composer-selection-ref]")).toHaveCount(2);
    const docChip = composerRail.locator(`[data-plugin-id="${DOC_FIXTURE_ID}"]`);
    await expect(docChip).toContainText("draft.md");
    await expect(docChip).toContainText("rev-1");
    await expect(docChip).toContainText("Paragraph 2 · Core argument");
    await expect(docChip).toContainText("Preserve: terminology");
    expect(h.sentPayloads).toHaveLength(0);

    // Acceptance 2 (part 1): Remove doc chip before sending -> sent message omits doc selection
    await docChip.locator("[data-selection-ref-remove]").click();
    await expect(composerRail.locator("[data-composer-selection-ref]")).toHaveCount(1);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => h.sentPayloads.length).toBe(1);
    expect(h.sentPayloads[0]).toContain("Keep my existing draft text.");
    expect(h.sentPayloads[0]).toContain("range-b");
    expect(h.sentPayloads[0]).not.toContain("para-2");

    // Wait for reply to settle, then send a second message with the doc selection
    await expect(page.getByText("Received selection feedback.")).toBeVisible();
    await mainEditor.fill("Clarify paragraph two.");
    await docFrame.locator("#attach-via-fill").click();
    await expect(composerRail.locator(`[data-plugin-id="${DOC_FIXTURE_ID}"]`)).toBeVisible();
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => h.sentPayloads.length).toBe(2);
    expect(h.sentPayloads[1]).toContain("para-2");

    // Change selections inside BOTH plugins and switch tabs away
    await docFrame.locator("#select-p1").click();
    await expect(docFrame.locator("#state")).toHaveAttribute("data-active-paragraph", "p1");
    await panel.locator('[role="tab"]').filter({ hasText: "Video Range" }).click();
    await videoFrame.locator("#select-a").click();
    await expect(videoFrame.locator("#state")).toHaveAttribute("data-active-selection", "range-a");
    await panel.locator('[role="tab"]').filter({ hasText: "Doc Paragraph" }).click();

    // Acceptance 2 (part 2): Clicking sent video reference switches tab and restores exact range-b
    const videoMsgRef = page.locator(`[data-message-selection-ref][data-plugin-id="${VIDEO_FIXTURE_ID}"]`).first();
    await videoMsgRef.click();
    await expect(videoFrame.locator("#state")).toHaveAttribute("data-active-selection", "range-b");
    await expect(videoFrame.locator("#status")).toHaveText("restored:range-b");

    // Clicking sent document reference switches tab and restores exact p2
    const docMsgRef = page.locator(`[data-message-selection-ref][data-plugin-id="${DOC_FIXTURE_ID}"]`).first();
    await docMsgRef.click();
    await expect(docFrame.locator("#state")).toHaveAttribute("data-active-paragraph", "p2");
    await expect(docFrame.locator("#status")).toHaveText("restored:p2");

    expect(h.errors).toEqual([]);
  } finally {
    await h.close();
  }
});

test("stale versions, deleted resources, unavailable plugins, invalid sub-objects, out-of-workspace paths, legacy plugins, unauthorized plugins, and session switches behave safely", async ({ page }) => {
  test.setTimeout(90_000);
  const h = await createSelectionHarness(page);
  try {
    await page.goto(h.bridge.url);
    const mainEditor = page.getByRole("textbox", { name: "Send a message to the current Pi session", exact: true });
    await page.getByRole("button", { name: "Open right sidebar" }).click();
    const panel = page.locator("[data-sidebar-right-session]");

    // Open Video Range plugin: test out-of-workspace, malformed locator, and impersonation rejections
    await panel.getByRole("button", { name: "Video Range", exact: true }).click();
    const videoFrame = page.frameLocator('iframe[title="Video Range workspace"]');
    await expect(videoFrame.locator("#attach-outside")).toBeVisible({ timeout: 15_000 });
    await videoFrame.locator("#attach-outside").click();
    await expect(videoFrame.locator("#status")).toContainText("path_outside_workspace");
    await videoFrame.locator("#attach-malformed").click();
    await expect(videoFrame.locator("#status")).toContainText("invalid_selection");
    await videoFrame.locator("#attempt-impersonate").click();
    await expect(videoFrame.locator("#status")).toContainText("plugin_impersonation");
    await expect(page.locator("[data-composer-selection-ref]")).toHaveCount(0);

    // Attach valid range-b + ghost sub-object + doc paragraph, and send them
    await videoFrame.locator("#select-b").click();
    await videoFrame.locator("#attach-current").click();
    await expect(videoFrame.locator("#status")).toHaveText("attached:range-b");
    await videoFrame.locator("#attach-ghost").click();
    await expect(videoFrame.locator("#status")).toHaveText("attached:range-ghost");
    await panel.getByRole("button", { name: "New tab" }).click();
    await panel.getByRole("button", { name: "Doc Paragraph", exact: true }).click();
    const docFrame = page.frameLocator('iframe[title="Doc Paragraph workspace"]');
    await expect(docFrame.locator("#select-p2")).toBeVisible({ timeout: 15_000 });
    await docFrame.locator("#select-p2").click();
    await docFrame.locator("#attach-via-fill").click();
    await expect(docFrame.locator("#status")).toHaveText("attached:para-2");

    await mainEditor.fill("Check negative restore cases");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => h.sentPayloads.length).toBe(1);
    await expect(page.getByText("Received selection feedback.")).toBeVisible();

    // Move Video selection back to range-a so we can prove failed restores NEVER silently relocate it
    await panel.locator('[role="tab"]').filter({ hasText: "Video Range" }).click();
    await videoFrame.locator("#select-a").click();
    await expect(videoFrame.locator("#state")).toHaveAttribute("data-active-selection", "range-a");

    // Negative Case 4 (invalid sub-object on restore): clicking ghost reference rejects explicitly without changing range-a
    const ghostMsgRef = page.locator("[data-message-selection-ref]").filter({ hasText: "Nonexistent sub-object" });
    await ghostMsgRef.click();
    await expect(page.locator('[data-selection-ref-error="invalid_selection"]')).toBeVisible();
    await expect(videoFrame.locator("#state")).toHaveAttribute("data-active-selection", "range-a");

    // Negative Case 1a (logical version change inside plugin): clicking range-b ref rejects explicitly without relocating
    await videoFrame.locator("#bump-version").click();
    await expect(videoFrame.locator("#state")).toHaveAttribute("data-version", "v2");
    const videoMsgRef = page.locator("[data-message-selection-ref]").filter({ hasText: "Turnaround beat" });
    await videoMsgRef.click();
    await expect(page.locator('[data-selection-ref-error="version_changed"]')).toBeVisible();
    await expect(videoFrame.locator("#status")).toHaveText("rejected:version_changed");
    await expect(videoFrame.locator("#state")).toHaveAttribute("data-active-selection", "range-a");

    // Negative Case 1b (same-name resource version change on disk): server catches digest mismatch before even dispatching to plugin
    await writeFile(join(h.cwd, "media", "demo-clip.json"), JSON.stringify({ duration: 30, version: 2, modified: true }));
    await videoMsgRef.click();
    await expect(page.locator('[data-selection-ref-error="version_changed"]')).toBeVisible();
    await expect(videoFrame.locator("#state")).toHaveAttribute("data-active-selection", "range-a");

    // Resource deleted on disk: clicking doc paragraph ref rejects explicitly with resource_deleted
    await unlink(join(h.cwd, "docs", "draft.md"));
    const docMsgRef = page.locator("[data-message-selection-ref]").filter({ hasText: "Paragraph 2 · Core argument" });
    await docMsgRef.click();
    await expect(page.locator('[data-selection-ref-error="resource_deleted"]')).toBeVisible();

    // Owning plugin disabled/unavailable: clicking video ref rejects explicitly with plugin_unavailable
    await h.manage(VIDEO_FIXTURE_ID, "disable");
    await expect(page.locator('iframe[title="Video Range workspace"]')).toHaveCount(0);
    await videoMsgRef.click();
    await expect(page.locator('[data-selection-ref-error="plugin_unavailable"]')).toBeVisible();

    // Acceptance 4 & Negative Case 3: Legacy text-only reportContext plugin keeps working,
    // while unauthorized attachSelectionRef and impersonation are denied
    await panel.getByRole("button", { name: "New tab" }).click();
    await panel.getByRole("button", { name: "Legacy Panel", exact: true }).click();
    const legacyFrame = page.frameLocator('iframe[title="Legacy Panel workspace"]');
    await expect(legacyFrame.locator("#report-legacy")).toBeVisible({ timeout: 15_000 });
    await legacyFrame.locator("#attempt-unauth").click();
    await expect(legacyFrame.locator("#status")).toContainText("plugin_unauthorized");
    await legacyFrame.locator("#attempt-impersonate").click();
    await expect(legacyFrame.locator("#status")).toContainText("plugin_unauthorized");
    await expect(page.locator("[data-composer-selection-ref]")).toHaveCount(0);

    // Legacy text-only reportContext works unchanged in floating composer
    await legacyFrame.locator("#report-legacy").click();
    await expect(legacyFrame.locator("#status")).toHaveText("legacy-context-reported");
    await panel.getByRole("button", { name: "Fullscreen", exact: true }).click();
    const floatingRegion = page.getByRole("region", { name: "Ask Pi" });
    await expect(floatingRegion.locator("[data-floating-context]")).toContainText("Legacy Board · Card 7");
    const floatingEditor = floatingRegion.getByRole("textbox", { name: "Send a message to the current Pi session" });
    await floatingEditor.fill("Legacy plugin question");
    await floatingEditor.press("Enter");
    await expect.poll(() => h.sentPayloads.length).toBe(2);
    expect(h.sentPayloads[1]).toContain("Legacy text-only reference for Card 7");
    await panel.getByRole("button", { name: "Exit fullscreen", exact: true }).click();

    // Negative Case 2: Session switch isolates pending selection refs in composer and rejects cross-session verification
    await h.manage(VIDEO_FIXTURE_ID, "enable");
    await writeFile(join(h.cwd, "docs", "draft.md"), "# Story\n\nParagraph 1.\n\nParagraph 2.\n");
    await panel.locator('[role="tab"]').filter({ hasText: "Doc Paragraph" }).click();
    await docFrame.locator("#attach-via-fill").click();
    await expect(page.locator(`[data-composer-selection-ref][data-plugin-id="${DOC_FIXTURE_ID}"]`)).toBeVisible();
    const prepResp = await fetch(`${h.address.origin}/api/selection-ref/prepare`, {
      method: "POST",
      headers: h.headers,
      body: JSON.stringify({
        sessionId: h.sessionAId,
        pluginId: DOC_FIXTURE_ID,
        workspacePath: "docs/draft.md",
        resourceVersion: "rev-1",
        selectionId: "para-2",
        locator: { paragraphId: "p2" },
        summary: "Paragraph 2",
      }),
    });
    expect(prepResp.status).toBe(200);
    const { ref: sessionARef } = await prepResp.json() as { ref: unknown };

    // Close open hosted tabs in Session A cleanly before switching sessions; Session A's composer still retains the attached chip
    for (const tabLabel of ["Doc Paragraph", "Legacy Panel"]) {
      const tab = panel.locator('[role="tab"]').filter({ hasText: tabLabel });
      if (await tab.count()) await tab.getByRole("button", { name: "Close" }).click();
    }
    await expect(page.locator(`[data-composer-selection-ref][data-plugin-id="${DOC_FIXTURE_ID}"]`)).toBeVisible();

    // Switch to a brand new session B via the real UI New session action
    await page.getByRole("button", { name: "New session", exact: true }).first().click();
    await expect.poll(() => h.sessions.snapshot().sessionId).not.toBe(h.sessionAId);
    const sessionBId = h.sessions.snapshot().sessionId;
    // Session B composer must NOT inherit Session A's pending selection reference chips
    await expect(page.locator("[data-composer-selection-ref]")).toHaveCount(0);
    const crossVerifyResp = await fetch(`${h.address.origin}/api/selection-ref/verify`, {
      method: "POST",
      headers: h.headers,
      body: JSON.stringify({ sessionId: sessionBId, ref: sessionARef }),
    });
    expect(crossVerifyResp.status).toBe(200);
    const crossVerify = await crossVerifyResp.json() as { ok: boolean; code: string };
    expect(crossVerify.ok).toBe(false);
    expect(crossVerify.code).toBe("session_mismatch");

    const crossSendResp = await fetch(`${h.address.origin}/api/message`, {
      method: "POST",
      headers: h.headers,
      body: JSON.stringify({ sessionId: sessionBId, text: "Replay across session", attachments: [], selectionRefs: [sessionARef] }),
    });
    expect(crossSendResp.status).toBe(409);
    expect((await crossSendResp.json() as { code: string }).code).toBe("session_mismatch");

    expect(h.errors).toEqual([]);
  } finally {
    await h.close();
  }
});
