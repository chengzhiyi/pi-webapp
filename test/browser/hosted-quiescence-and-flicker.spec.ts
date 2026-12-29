import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { BUILTIN_IDS } from "../../src/contracts/plugins.ts";
import { MemorySecretStore } from "../../src/server/plugins/hosted/capabilities/secrets.ts";
import { HostedDevSources } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { sha256 } from "../../src/server/plugins/hosted/state/resources.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { terminalHost } from "../helpers/terminal-host.ts";
import { createDomIdentityGuard, createQuiescenceMonitor } from "./quiescence-helper.ts";

const DEV_ID = "@example/pi-quiescence-dev";
const DEV_CATALOG_BLOCK = {
  name: "Quiescence Probe",
  description: { zh: "稳态探测插件", en: "Quiescence probe plugin" },
  policy: {
    tools: {},
    readonlyActions: [],
    actions: ["get"],
    checkpointActions: ["get"],
    contribution: {
      entry: {
        label: "Quiescence Probe",
        description: { zh: "稳态探测", en: "Quiescence probe" },
        kind: "workspace",
      },
      panels: ["workspace"],
      artifactTools: [],
      toolViews: [],
      panelAlias: { prefix: "qprobe:", kind: "workspace", title: "Quiescence Probe" },
    },
  },
};

const DEV_MANIFEST = {
  apiVersion: 2,
  hostRange: ">=0.1.0 <1.0.0",
  runtimeProtocol: 1,
  backend: { entry: "./dist/runtime.js" },
  frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
  resourcesManifest: "./dist/resources.json",
  dataSchemaVersion: 1,
  supportedDataSchemas: [1],
  capabilities: ["state", "panels"],
};

async function writeDevDist(dir: string, label: string, keepBusy = true) {
  await mkdir(join(dir, "dist"), { recursive: true });
  const frameJs = `
const statusEl = document.getElementById("probe-status");
if (statusEl) statusEl.textContent = ${JSON.stringify(label)};
addEventListener("message", ({ data, ports }) => {
  if (data?.type !== "pi:hosted:connect" || !ports?.[0]) return;
  const [port] = ports;
  let initId;
  port.onmessage = ({ data: msg }) => {
    if (msg.type === "response" && msg.id === "dirty-init" && initId) {
      port.postMessage({ type: "response", id: initId, ok: true });
      initId = undefined;
      return;
    }
    if (msg.type !== "request") return;
    if (msg.method === "initialize" && msg.input?.kind !== "controller") {
      if (${JSON.stringify(keepBusy)}) {
        initId = msg.id;
        port.postMessage({ type: "request", id: "dirty-init", method: "changed", input: { dirty: true, busy: true } });
        return;
      }
      port.postMessage({ type: "response", id: msg.id, ok: true });
      return;
    }
    if (${JSON.stringify(keepBusy)} && (msg.method === "freeze" || msg.method === "flush")) {
      port.postMessage({ type: "response", id: msg.id, ok: false, error: { message: "busy editing" } });
      return;
    }
    port.postMessage({ type: "response", id: msg.id, ok: true });
  };
});
`;
  const files = [
    {
      path: "runtime.js",
      mime: "text/javascript",
      content: `export const createRuntime = () => ({ describe: () => ({ tools: [] }), health: () => true, invoke: () => ${JSON.stringify(label)} });`,
    },
    {
      path: "frame.html",
      mime: "text/html",
      content: `<!doctype html><html><body><div id="probe-status">${label}</div><script src="./frame.js"></script></body></html>`,
    },
    {
      path: "frame.js",
      mime: "text/javascript",
      content: frameJs,
    },
  ];
  for (const file of files) {
    await writeFile(join(dir, "dist", file.path), file.content);
  }
  const resources = {
    version: 1,
    files: files.map(file => ({
      path: `./dist/${file.path}`,
      bytes: Buffer.byteLength(file.content),
      sha256: sha256(file.content),
      mime: file.mime,
    })),
  };
  await writeFile(join(dir, "dist", "resources.json"), JSON.stringify(resources));
}

async function createDevPluginDir(root: string, label = "v1") {
  const dir = join(root, "dev-plugin");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: DEV_ID,
      version: "0.1.0",
      private: true,
      type: "module",
      piWebapp: DEV_MANIFEST,
      piWebappCatalog: DEV_CATALOG_BLOCK,
    }),
  );
  await writeDevDist(dir, label, true);
  return dir;
}

const V1_STYLE_PLUGIN_ID = "@example/v1-style-probe";
const V1_STYLE_PLUGIN_JS = `export default {
  apiVersion: 1,
  id: ${JSON.stringify(V1_STYLE_PLUGIN_ID)},
  activate() {},
};`;
const V1_STYLE_PLUGIN_CSS = "/* v1 style probe */ :root { --pi-quiescence-probe: 1; }";

async function createLiveFixture(options: { withDevWatcher?: boolean; devPollMs?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-quiescence-e2e-"));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  const devDir = options.withDevWatcher ? await createDevPluginDir(root, "build-one") : undefined;
  const sources = devDir
    ? new HostedDevSources({ env: { PI_WEBAPP_HOSTED_DEV_ROOTS: devDir }, configPath: join(root, "none.json") })
    : undefined;

  let bridge: Bridge | undefined;
  let publishedEventCount = 0;
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "local-quiescence-test",
    ...(sources ? {
      catalog: [...OFFICIAL_PLUGINS, ...sources.catalog],
      policies: new Map([...DEFAULT_POLICIES, ...sources.policies]),
      dev: sources,
      devStatusPath: join(root, "hosted-dev-status.json"),
      devPollMs: options.devPollMs ?? 120,
      devRoots: sources.roots,
      devArchives: sources.archives,
    } : {}),
    changed: () => { bridge?.publish({ type: "hosted_plugins_changed" }); },
    capabilities: {
      secrets: new MemorySecretStore(),
      resolve: async () => [],
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
    },
    scheduledScope: () => ({ cwd: root, workspaceId: "w", sessionId: "terminal-a" }),
    scheduleTimers: { setInterval: () => 1, clearInterval: () => {} },
    resolveSession: id => id === "terminal-a" ? { cwd: root, workspaceId: "w", sessionId: "terminal-a" } : null,
    fetch: (async url => {
      if (String(url).endsWith("catalog.json")) {
        return Response.json({ schemaVersion: 1, keyword: "pi-webapp-plugin", generatedAt: "2026-12-28T10:00:00.000Z", plugins: [] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  await integration.start();
  if (devDir) {
    await integration.handlers.manage({ pluginId: DEV_ID, operation: "install" } as never);
    await integration.handlers.manage({ pluginId: DEV_ID, operation: "enable" } as never);
  }

  const { host } = terminalHost(root);
  host.hosted = integration.handlers;
  host.plugins = () => ({
    plugins: [{
      id: V1_STYLE_PLUGIN_ID,
      client: "/plugins/v1-style-probe/client.js",
      style: "/plugins/v1-style-probe/client.css",
    }],
    errors: [],
  });
  host.pluginAsset = async (path) => {
    if (path.endsWith("/v1-style-probe/client.js")) {
      return { bytes: Buffer.from(V1_STYLE_PLUGIN_JS), type: "text/javascript; charset=utf-8" };
    }
    if (path.endsWith("/v1-style-probe/client.css")) {
      return { bytes: Buffer.from(V1_STYLE_PLUGIN_CSS), type: "text/css; charset=utf-8" };
    }
    return null;
  };

  bridge = await startBridge(
    host,
    new URL("../../web/dist", import.meta.url).pathname,
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(root, "plugins.json") },
  );

  const rawPublish = bridge.publish.bind(bridge);
  bridge.publish = (event) => {
    publishedEventCount += 1;
    rawPublish(event);
  };

  const url = new URL(bridge.url);
  const authHeader = `Bearer ${url.hash.slice(1)}`;
  const getServerStreamEvents = async () => {
    const res = await fetch(`${url.origin}/api/runtime/perf`, {
      headers: { Authorization: authHeader },
    });
    const data = await res.json() as { streams?: { totalEvents?: number } };
    return data.streams?.totalEvents ?? publishedEventCount;
  };

  return {
    root,
    devDir,
    bridge,
    integration,
    getServerStreamEvents,
    async cleanup() {
      const pending = await integration.handlers.views({ operation: "list-pending", pluginId: DEV_ID })
        .then(res => (res as { views?: Array<{ pluginId: string; sessionId: string; generation: number; mountId: string; viewToken: string }> }).views ?? [])
        .catch(() => []);
      for (const view of pending) {
        await integration.handlers.views({
          operation: "discard",
          pluginId: view.pluginId,
          sessionId: view.sessionId,
          generation: view.generation,
          mountId: view.mountId,
          viewToken: view.viewToken,
          confirmation: "discard-unconfirmed-edits",
        }).catch(() => {});
      }
      await bridge?.close();
      await integration.shutdown().catch(() => {});
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("hosted_plugins_changed and no-op plugin_state preserve builtin cards, sidebar footer, mounted iframe, and plugin stylesheets", async ({ page }) => {
  test.setTimeout(45_000);
  const fixture = await createLiveFixture({ withDevWatcher: true, devPollMs: 500 });
  const monitor = createQuiescenceMonitor(page, { getSseEventCount: fixture.getServerStreamEvents });
  let guard: Awaited<ReturnType<typeof createDomIdentityGuard>> | undefined;

  try {
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "en"));
    await page.setViewportSize({ width: 1440, height: 900 });

    const bootPlugins = page.waitForResponse(r => new URL(r.url()).pathname === "/api/plugins" && r.status() === 200);
    const bootHosted = page.waitForResponse(r => new URL(r.url()).pathname === "/api/hosted-plugins" && r.status() === 200);
    const bootMgmt = page.waitForResponse(r => new URL(r.url()).pathname === "/api/plugin-management" && r.status() === 200);
    await page.goto(fixture.bridge.url);
    await Promise.all([bootPlugins, bootHosted, bootMgmt]);

    // Wait for the v1 plugin <link rel="stylesheet"> and sidebar footer button to mount.
    await expect(page.locator('head > link[rel="stylesheet"][href*="/plugins/v1-style-probe/client.css"]')).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Plugins", exact: true })).toBeVisible();

    // Open the right sidebar, mount the hosted plugin iframe, and open a second guide tab so
    // both builtin workspace guide cards AND the mounted hosted iframe are live in the DOM.
    await page.getByRole("button", { name: "Open right sidebar", exact: true }).click();
    const rightbar = page.locator("[data-sidebar-right-session]");
    await rightbar.getByRole("button", { name: "Quiescence Probe", exact: true }).click();
    const hostedIframe = rightbar.locator('iframe[title="Quiescence Probe workspace"]');
    await expect(hostedIframe).toBeVisible();
    await expect(rightbar.frameLocator('iframe[title="Quiescence Probe workspace"]').locator("#probe-status")).toHaveText("build-one");

    // Open a Guide tab alongside so builtin workspace cards (Files, Git, Terminal) stay mounted.
    await rightbar.getByRole("button", { name: "New tab", exact: true }).click();
    await expect(rightbar.getByRole("button", { name: "Workspace files", exact: true })).toBeVisible();

    guard = await createDomIdentityGuard(page, [
      { label: "builtin:files-guide-card", selector: '[data-sidebar-right-session] button[aria-label="Workspace files"]' },
      { label: "builtin:git-guide-card", selector: '[data-sidebar-right-session] button[aria-label="Git changes"]' },
      { label: "builtin:terminal-guide-card", selector: '[data-sidebar-right-session] button[aria-label="Open terminal"]' },
      { label: "sidebar:hub-footer-item", selector: ".pi-hub-sidebar-row" },
      { label: "sidebar:settings-footer", selector: ".pi-settings-sidebar" },
      { label: "hosted:workspace-iframe", selector: '[data-sidebar-right-session] iframe[title="Quiescence Probe workspace"]' },
      { label: "v1:plugin-stylesheet", selector: 'head > link[rel="stylesheet"][href*="/plugins/v1-style-probe/client.css"]' },
    ]);

    // 1. Repeated hosted_plugins_changed events must NOT remount builtin cards, iframe, or stylesheets.
    await monitor.reset();
    for (let i = 0; i < 3; i += 1) {
      const nextHosted = page.waitForResponse(r => new URL(r.url()).pathname === "/api/hosted-plugins" && r.status() === 200);
      fixture.bridge.publish({ type: "hosted_plugins_changed" });
      await nextHosted;
    }
    await page.waitForTimeout(150);
    const afterHostedBurst = await monitor.snapshot();
    expect(afterHostedBurst.requestsByPath["/api/plugins"] ?? 0).toBe(0);
    expect(afterHostedBurst.requestsByPath["/api/plugin-management"] ?? 0).toBe(0);
    expect(afterHostedBurst.requestsByPath["/api/hosted-plugins"] ?? 0).toBe(3);
    await guard.assertStable("after hosted_plugins_changed burst");

    // 2. A no-op plugin_state SSE event (identical disabled list) must NOT remount v1 plugins or pull stylesheets.
    await monitor.reset();
    fixture.bridge.publish({ type: "plugin_state", disabled: [] });
    await page.waitForTimeout(300);
    const afterNoopPluginState = await monitor.snapshot();
    expect(afterNoopPluginState.requestsByPath["/api/plugins"] ?? 0, "no-op plugin_state must not reload /api/plugins").toBe(0);
    await guard.assertStable("after no-op plugin_state event");

    // 3. Sensitivity self-check: a genuine plugin_state change MUST reload /api/plugins and be caught by DomIdentityGuard.
    const reloadAfterRealChange = page.waitForResponse(r => new URL(r.url()).pathname === "/api/plugins" && r.status() === 200);
    fixture.bridge.publish({ type: "plugin_state", disabled: [BUILTIN_IDS.git] });
    await reloadAfterRealChange;
    await page.waitForTimeout(150);
    const reportAfterRealChange = await guard.inspect();
    expect(
      reportAfterRealChange.stylesheetRemovals.length,
      "DomIdentityGuard must catch real v1 stylesheet removal during genuine plugin_state reload",
    ).toBeGreaterThan(0);
    expect(
      reportAfterRealChange.removedTargetEvents.length,
      "DomIdentityGuard must catch transient DOM removals during genuine plugin_state reload",
    ).toBeGreaterThan(0);
  } finally {
    await guard?.dispose();
    monitor.dispose();
    await page.close();
    await fixture.cleanup();
  }
});

test("blocked hosted-dev pending state maintains UI and SSE quiescence across multiple watcher poll cycles", async ({ page }) => {
  test.setTimeout(45_000);
  const fixture = await createLiveFixture({ withDevWatcher: true, devPollMs: 120 });
  const monitor = createQuiescenceMonitor(page, { getSseEventCount: fixture.getServerStreamEvents });
  let guard: Awaited<ReturnType<typeof createDomIdentityGuard>> | undefined;

  try {
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "en"));
    await page.setViewportSize({ width: 1440, height: 900 });

    const bootPlugins = page.waitForResponse(r => new URL(r.url()).pathname === "/api/plugins" && r.status() === 200);
    const bootHosted = page.waitForResponse(r => new URL(r.url()).pathname === "/api/hosted-plugins" && r.status() === 200);
    await page.goto(fixture.bridge.url);
    await Promise.all([bootPlugins, bootHosted]);

    // Mount the hosted dev plugin workspace iframe (which reports dirty=true, busy=true).
    await page.getByRole("button", { name: "Open right sidebar", exact: true }).click();
    const rightbar = page.locator("[data-sidebar-right-session]");
    await rightbar.getByRole("button", { name: "Quiescence Probe", exact: true }).click();
    await expect(rightbar.frameLocator('iframe[title="Quiescence Probe workspace"]').locator("#probe-status")).toHaveText("build-one");

    // Wait for initial dev sync before introducing a fresh build.
    await expect.poll(async () => (await fixture.integration.inventory()).dev?.sources[0]?.state, { timeout: 6000 }).toBe("synced");

    // Write a new dist build while the workspace iframe is busy: watcher parks it as pending.
    await writeDevDist(fixture.devDir!, "build-two", true);
    await expect.poll(async () => {
      const inv = await fixture.integration.inventory();
      return inv.dev?.sources[0]?.state === "pending" && Boolean(inv.plugins.find(p => p.pluginId === DEV_ID)?.pendingVersion);
    }, { timeout: 8000 }).toBe(true);

    // Wait briefly for the transition broadcast to settle, then observe ~10 watcher poll cycles (1.4s).
    await page.waitForTimeout(300);

    guard = await createDomIdentityGuard(page, [
      { label: "hosted:workspace-iframe", selector: '[data-sidebar-right-session] iframe[title="Quiescence Probe workspace"]' },
      { label: "v1:plugin-stylesheet", selector: 'head > link[rel="stylesheet"][href*="/plugins/v1-style-probe/client.css"]' },
    ]);

    await monitor.observe(
      1400,
      {
        maxRequestsByPath: {
          "/api/plugins": 0,
          "/api/hosted-plugins": 0,
          "/api/plugin-management": 0,
        },
        maxSseEvents: 0,
        domGuard: guard,
      },
      "blocked hosted-dev pending steady state",
    );
  } finally {
    await guard?.dispose();
    monitor.dispose();
    await page.close();
    await fixture.cleanup();
  }
});
