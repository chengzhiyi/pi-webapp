import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const COMMUNITY_ID = "@alice/pi-kanban";

function makeCommunityTarball() {
  const manifest = {
    apiVersion: 2 as const,
    hostRange: ">=0.1.0 <1.0.0",
    runtimeProtocol: 1 as const,
    backend: { entry: "./dist/runtime.js" },
    frontend: { mode: "declarative" as const },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: ["state", "workspace", "panels", "ui.declarative"],
    display: {
      name: "Local Kanban",
      description: { zh: "本地任务看板插件", en: "Local task Kanban board plugin" },
    },
    contribution: {
      entry: { label: "Kanban", description: { zh: "本地看板", en: "Local Kanban" }, kind: "workspace", category: "workspace" as const },
      panels: ["workspace"],
      artifactTools: [],
      toolViews: [],
      panelAlias: { prefix: "kanban:", kind: "workspace", title: "Local Kanban" },
    },
    workspace: { files: [{ extension: ".json", binary: false, maxBytes: 1024 * 1024, createDirectory: "kanban" }] },
  };
  const runtimeJs = `export function createRuntime(){return{describe(){return{tools:[]};},health(){return{ok:true};},invoke(){return{$hosted:"declarative-view",version:1,title:"Kanban",body:[]};},dispose(){}};}`;
  const entries = [
    { path: "package/package.json", content: JSON.stringify({ name: COMMUNITY_ID, version: "0.4.2", type: "module", piWebapp: manifest }) },
    { path: "package/dist/resources.json", content: JSON.stringify({ version: 1, files: [{ path: "./dist/runtime.js", mime: "text/javascript", bytes: Buffer.byteLength(runtimeJs), sha256: createHash("sha256").update(runtimeJs).digest("hex") }] }) },
    { path: "package/dist/runtime.js", content: runtimeJs },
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
  const release = {
    name: COMMUNITY_ID,
    version: "0.4.2",
    piWebapp: manifest,
    dist: {
      tarball: `https://registry.npmjs.org/${COMMUNITY_ID}/-/pi-kanban-0.4.2.tgz`,
      integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    },
  };
  return { bytes, release };
}

test("Discover tab surfaces community plugins, supports category filter, direct npm paste, and plain-language install review", async ({ page }) => {
  test.setTimeout(45_000);
  const root = await mkdtemp(join(tmpdir(), "pi-discover-ui-"));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  const fixture = makeCommunityTarball();
  const snapshot = {
    schemaVersion: 1,
    keyword: "pi-webapp-plugin",
    generatedAt: "2026-12-26T10:00:00.000Z",
    plugins: [
      {
        pluginId: COMMUNITY_ID,
        name: "Local Kanban",
        description: { zh: "本地任务看板插件", en: "Local task Kanban board plugin" },
        version: "0.4.2",
        hostRange: ">=0.1.0 <1.0.0",
        category: "workflow",
        frontendMode: "declarative",
        author: "alice",
        monthlyDownloads: 1500,
        keywords: ["pi-webapp-plugin", "kanban"],
      },
    ],
  };

  let bridge: Bridge | undefined;
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "local-test",
    resolveSession: () => null,
    fetch: (async url => {
      const target = String(url);
      if (target.endsWith("catalog.json")) return Response.json(snapshot);
      if (target.endsWith(".tgz")) return new Response(new Uint8Array(fixture.bytes));
      if (target.includes(encodeURIComponent(COMMUNITY_ID))) return Response.json({ versions: { "0.4.2": fixture.release } });
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  try {
    await integration.start();
    const { host } = terminalHost(root);
    host.hosted = integration.handlers;
    bridge = await startBridge(host, new URL("../../web/dist", import.meta.url).pathname, new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), { pluginSettingsFile: join(root, "plugins.json") });
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
    await page.goto(bridge.url);
    await page.getByRole("button", { name: "插件", exact: true }).click();

    // Installed tab shows empty prompt and built-in cards cleanly.
    await expect(page.getByText("还没有安装扩展插件")).toBeVisible();
    await page.getByRole("tab", { name: "发现", exact: true }).click();

    // Community plugin card shows restrained monthly downloads (1.5k/月).
    const card = page.locator(`[data-discover-card="${COMMUNITY_ID}"]`);
    await expect(card).toBeVisible();
    await expect(card).toContainText("Local Kanban");
    await expect(card).toContainText("1.5k/月");

    // Direct npm package paste triggers inspect card for an unlisted package.
    const search = page.getByRole("searchbox", { name: "搜索发现插件", exact: true });
    await search.fill("@foo/pi-unlisted");
    await expect(page.locator('[data-direct-install-card="@foo/pi-unlisted"]')).toBeVisible();
    await search.fill("");

    // Clicking Install on a community plugin opens the plain-language permission confirmation modal.
    await card.getByRole("button", { name: "安装", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "安装「Local Kanban」", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("未经官方代码审查");
    await expect(dialog).toContainText(".json");
    await dialog.getByRole("button", { name: "确认安装", exact: true }).click();
    await expect(card).toContainText("已安装");

    // Switching back to Installed shows Local Kanban disabled by default and switchable.
    await page.getByRole("tab", { name: /^已安装/ }).click();
    const installedCard = page.locator(`[data-hosted-card="${COMMUNITY_ID}"]`);
    await expect(installedCard).toBeVisible();
    const toggle = installedCard.getByRole("switch", { name: "启用 Local Kanban", exact: true });
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();
  } finally {
    await page.close();
    await bridge?.close();
    await integration.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("Plugin page does not double-fetch hosted catalog on mount and never leaks Installed skeletons onto Discover tab", async ({ page }) => {
  test.setTimeout(45_000);
  const root = await mkdtemp(join(tmpdir(), "pi-discover-loading-"));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  let bridge: Bridge | undefined;
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "local-test",
    resolveSession: () => null,
    fetch: (async url => {
      if (String(url).endsWith("catalog.json")) {
        return Response.json({ schemaVersion: 1, keyword: "pi-webapp-plugin", generatedAt: "2026-12-28T10:00:00.000Z", plugins: [] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  let releaseManagement!: () => void;
  const holdManagement = new Promise<void>(resolve => { releaseManagement = resolve; });
  let hostedCatalogRequests = 0;

  try {
    await integration.start();
    const { host } = terminalHost(root);
    host.hosted = integration.handlers;
    bridge = await startBridge(host, new URL("../../web/dist", import.meta.url).pathname, new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), { pluginSettingsFile: join(root, "plugins.json") });
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
    // Wait for initial app bootstrap (/api/hosted-plugins from useHostedPlugins and
    // /api/plugin-management from usePiBridge) to finish before installing route interceptors;
    // the sidebar Plugins button renders before /api/events delivers the initial snapshot.
    const bootstrapHosted = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/hosted-plugins" && response.status() === 200,
    );
    const bootstrapManagement = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/plugin-management" && response.status() === 200,
    );
    await page.goto(bridge.url);
    await Promise.all([bootstrapHosted, bootstrapManagement]);
    await expect(page.getByRole("button", { name: "插件", exact: true })).toBeVisible();

    let hostedCatalogFailed = 0;
    page.on("requestfailed", request => {
      if (new URL(request.url()).pathname === "/api/hosted-plugins") hostedCatalogFailed += 1;
    });

    // Start counting after initial app bootstrap settles, and hold /api/plugin-management in flight.
    await page.route("**/api/hosted-plugins", async route => {
      if (new URL(route.request().url()).pathname === "/api/hosted-plugins") hostedCatalogRequests += 1;
      await route.continue();
    });
    await page.route("**/api/plugin-management", async route => {
      await holdManagement;
      await route.continue();
    });

    const mountHosted = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/hosted-plugins" && response.status() === 200,
    );
    await page.getByRole("button", { name: "插件", exact: true }).click();
    await expect(page.getByRole("status", { name: "正在读取插件…" })).toBeVisible();

    // Switching to Discover while /api/plugin-management is still pending must hide Installed skeletons.
    await page.getByRole("tab", { name: "发现", exact: true }).click();
    await expect(page.getByRole("status", { name: "正在读取插件…" })).toHaveCount(0);
    await expect(page.locator("[data-hosted-discover]")).toBeVisible();
    await expect(page.locator("[data-discover-card]").first()).toBeVisible();

    // Opening the page should issue only one /api/hosted-plugins fetch (no self-abort duplicate).
    await mountHosted;
    expect(hostedCatalogRequests).toBe(1);
    expect(hostedCatalogFailed).toBe(0);

    releaseManagement();
    await page.getByRole("tab", { name: /^已安装/ }).click();
    await expect(page.getByRole("status", { name: "正在读取插件…" })).toHaveCount(0);
  } finally {
    releaseManagement();
    await page.close();
    await bridge?.close();
    await integration.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("hosted_plugins_changed refreshes hosted plugins without reloading v1 web plugins or plugin management", async ({ page }) => {
  test.setTimeout(45_000);
  const root = await mkdtemp(join(tmpdir(), "pi-hosted-gen-isolation-"));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "local-test",
    resolveSession: () => null,
    fetch: (async url => {
      if (String(url).endsWith("catalog.json")) {
        return Response.json({ schemaVersion: 1, keyword: "pi-webapp-plugin", generatedAt: "2026-12-28T10:00:00.000Z", plugins: [] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  let bridge: Bridge | undefined;
  try {
    await integration.start();
    const { host } = terminalHost(root);
    host.hosted = integration.handlers;
    bridge = await startBridge(host, new URL("../../web/dist", import.meta.url).pathname, new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), { pluginSettingsFile: join(root, "plugins.json") });
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));

    const bootstrapPlugins = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/plugins" && response.status() === 200,
    );
    const bootstrapHosted = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/hosted-plugins" && response.status() === 200,
    );
    const bootstrapManagement = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/plugin-management" && response.status() === 200,
    );
    await page.goto(bridge.url);
    await Promise.all([bootstrapPlugins, bootstrapHosted, bootstrapManagement]);
    await expect(page.getByRole("button", { name: "插件", exact: true })).toBeVisible();

    let v1PluginRequests = 0;
    let managementRequests = 0;
    let hostedRequests = 0;
    page.on("request", request => {
      const pathname = new URL(request.url()).pathname;
      if (pathname === "/api/plugins") v1PluginRequests += 1;
      else if (pathname === "/api/plugin-management") managementRequests += 1;
      else if (pathname === "/api/hosted-plugins") hostedRequests += 1;
    });

    // Repeated hosted_plugins_changed events must refresh hosted catalog only, never tear down/reload v1 plugins.
    for (let i = 0; i < 2; i += 1) {
      const nextHosted = page.waitForResponse(
        response => new URL(response.url()).pathname === "/api/hosted-plugins" && response.status() === 200,
      );
      bridge.publish({ type: "hosted_plugins_changed" });
      await nextHosted;
    }
    expect(hostedRequests).toBe(2);
    expect(v1PluginRequests).toBe(0);
    expect(managementRequests).toBe(0);

    // Open Plugins page and verify hosted_plugins_changed does not refetch /api/plugin-management either.
    const openManagement = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/plugin-management" && response.status() === 200,
    );
    const openHosted = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/hosted-plugins" && response.status() === 200,
    );
    await page.getByRole("button", { name: "插件", exact: true }).click();
    await Promise.all([openManagement, openHosted]);
    const managementBeforeEvent = managementRequests;
    const hostedBeforeEvent = hostedRequests;

    const hostedAfterEvent = page.waitForResponse(
      response => new URL(response.url()).pathname === "/api/hosted-plugins" && response.status() === 200,
    );
    bridge.publish({ type: "hosted_plugins_changed" });
    await hostedAfterEvent;
    await page.waitForTimeout(150);

    expect(hostedRequests).toBeGreaterThan(hostedBeforeEvent);
    expect(v1PluginRequests).toBe(0);
    expect(managementRequests).toBe(managementBeforeEvent);
  } finally {
    await page.close();
    await bridge?.close();
    await integration.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
