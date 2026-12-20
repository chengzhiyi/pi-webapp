import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";
import { WebPluginRuntime } from "../../src/client/plugins/plugin-manager.ts";
import { BUILTIN_IDS } from "../../src/contracts/plugins.ts";
import type { WorkbenchPluginDefinition } from "../../src/contracts/workbench.ts";
import { DEFAULT_HUB_URL, type HubStatusView } from "../../src/plugins/builtin/hub/contract/types.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const subpathImports: Record<string, string> = JSON.parse(
  await readFile(join(repoRoot, "package.json"), "utf8"),
).imports ?? {};

function resolveSubpath(specifier: string): string | null {
  for (const [pattern, target] of Object.entries(subpathImports)) {
    if (pattern.endsWith("/*") && target.endsWith("/*")) {
      const prefix = pattern.slice(0, -1);
      if (specifier.startsWith(prefix)) {
        return join(repoRoot, target.slice(2, -1) + specifier.slice(prefix.length));
      }
    } else if (specifier === pattern) {
      return join(repoRoot, target.replace(/^\.\//, ""));
    }
  }
  return null;
}

function createBundlePlugin(): Plugin {
  return {
    name: "hub-client-test-resolver",
    setup(builder) {
      builder.onResolve({ filter: /^#/ }, (args) => {
        const resolved = resolveSubpath(args.path);
        return resolved ? { path: resolved } : undefined;
      });
      builder.onResolve({ filter: /\.(?:css|svg)(?:\?.*)?$|\?raw$/ }, (args) => ({
        path: args.path,
        namespace: "stub-asset",
      }));
      builder.onLoad({ filter: /.*/, namespace: "stub-asset" }, (args) => ({
        contents: args.path.endsWith("?raw") || args.path.includes(".svg")
          ? 'export default "";'
          : "export default {};",
        loader: "js",
      }));
      builder.onResolve({ filter: /^[^./#]/ }, (args) => {
        if (args.path.startsWith("node:") || args.path.startsWith("file:")) return undefined;
        try {
          return { path: import.meta.resolve(args.path), external: true };
        } catch {
          return undefined;
        }
      });
    },
  };
}

async function importBuiltinClientRegistry(t: { after: (fn: () => Promise<void> | void) => void }): Promise<{
  loadBuiltinPlugin(url: string): Promise<{ default: WorkbenchPluginDefinition }>;
}> {
  const entryPath = join(repoRoot, "src/plugins/builtin/client.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-hub-client-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await build({
    entryPoints: [entryPath],
    outdir: dir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    splitting: true,
    packages: "external",
    logLevel: "silent",
    plugins: [createBundlePlugin()],
  });
  return await import(pathToFileURL(join(dir, "client.mjs")).href) as {
    loadBuiltinPlugin(url: string): Promise<{ default: WorkbenchPluginDefinition }>;
  };
}

function baseStatus(overrides: Partial<HubStatusView> = {}): HubStatusView {
  return {
    authState: "logged_out",
    hubUrl: DEFAULT_HUB_URL,
    configOwnership: null,
    hasCliConfig: false,
    user: null,
    currentMachine: null,
    machines: [],
    capabilities: null,
    pendingLogin: null,
    provision: { state: "idle", progressPercent: null, version: null, binaryPath: null, error: null },
    daemon: { state: "stopped", pid: null, exposure: "disabled", bridgeReachable: false, error: null },
    relayUrls: [],
    error: null,
    lastSyncedAt: null,
    ...overrides,
  };
}

test("loadBuiltinPlugin loads @pi-webapp/hub and passes WebPluginRuntime validation", async (t) => {
  const { loadBuiltinPlugin } = await importBuiltinClientRegistry(t);
  const module = await loadBuiltinPlugin(`builtin:${BUILTIN_IDS.hub}`);
  const definition = module.default;

  assert.equal(definition.id, "@pi-webapp/hub");
  assert.equal(definition.apiVersion, 1);
  assert.equal(typeof definition.activate, "function");
  assert.ok(definition.workbench);
  assert.equal(definition.workbench.apiVersion, 1);
  assert.deepEqual(definition.workbench.panels, []);

  assert.equal(definition.workbench.settingsSections?.length, 1);
  assert.equal(definition.workbench.settingsSections?.[0]?.id, "hub");
  assert.equal(typeof definition.workbench.settingsSections?.[0]?.component, "function");
  assert.deepEqual(definition.workbench.settingsSections?.[0]?.label, { zh: "Pi Hub", en: "Pi Hub" });

  assert.equal(definition.workbench.sidebarFooterItems?.length, 1);
  assert.equal(typeof definition.workbench.sidebarFooterItems?.[0]?.id, "string");
  assert.equal(typeof definition.workbench.sidebarFooterItems?.[0]?.component, "function");

  const runtime = new WebPluginRuntime({
    loadModule: async (url) => loadBuiltinPlugin(url),
    loadStyle: async () => () => {},
    report() {},
  });
  await runtime.start("test-session", async () => ({
    plugins: [{ id: BUILTIN_IDS.hub, client: `builtin:${BUILTIN_IDS.hub}` }],
    errors: [],
  }));
  const snapshot = runtime.getSnapshot();
  runtime.dispose();

  assert.equal(snapshot.ready, true);
  assert.deepEqual(snapshot.errors, []);
  assert.deepEqual(snapshot.plugins.map((plugin) => plugin.id), [BUILTIN_IDS.hub]);
});

test("hub client renders logged-out, authorizing, authenticated, and revoked views cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-hub-client-ssr-"));
  try {
    const entryFile = join(dir, "entry.ts");
    await writeFile(
      entryFile,
      [
        `export { HubSettingsView } from ${JSON.stringify(join(repoRoot, "src/plugins/builtin/hub/client/HubSettingsSection.tsx"))};`,
        `export { HubSidebarStatus } from ${JSON.stringify(join(repoRoot, "src/plugins/builtin/hub/client/HubSidebarStatus.tsx"))};`,
      ].join("\n"),
      "utf8",
    );
    const outFile = join(dir, "hub-components.mjs");
    await build({
      entryPoints: [entryFile],
      outfile: outFile,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      jsx: "automatic",
      splitting: false,
      packages: "external",
      logLevel: "silent",
      plugins: [createBundlePlugin()],
    });
    const { HubSettingsView, HubSidebarStatus } = await import(pathToFileURL(outFile).href);
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");

    const noop = () => {};
    const viewProps = (status: HubStatusView, locale: "zh" | "en" = "zh") => ({
      locale,
      status,
      loading: false,
      busyAction: null,
      openingMachineId: null,
      actionError: null,
      customHubUrl: DEFAULT_HUB_URL,
      onCustomHubUrlChange: noop,
      onRefresh: noop,
      onLoginStart: noop,
      onLoginImport: noop,
      onLoginCancel: noop,
      onReopenAuth: noop,
      onLogout: noop,
      onToggleRemoteLink: noop,
      onOpenMachine: noop,
    });

    const loggedOutHtml = renderToStaticMarkup(
      createElement(HubSettingsView, viewProps(baseStatus({ hasCliConfig: true }))),
    );
    assert.match(loggedOutHtml, /登录 Pi Hub/);
    assert.match(loggedOutHtml, /自定义 Hub 地址/);
    assert.match(loggedOutHtml, /检测到本机已有 pi-link 配置，一键导入登录/);

    const revokedHtml = renderToStaticMarkup(
      createElement(HubSettingsView, viewProps(baseStatus({ authState: "revoked", error: "token revoked" }))),
    );
    assert.match(revokedHtml, /此设备已被吊销/);
    assert.match(revokedHtml, /登录 Pi Hub/);

    const authorizingHtml = renderToStaticMarkup(
      createElement(
        HubSettingsView,
        viewProps(baseStatus({
          authState: "authorizing",
          pendingLogin: {
            userCode: "ABCD-1234",
            verificationUrl: "https://hub.pi.emath.top/device?code=ABCD-1234",
            expiresAt: "2026-12-20T14:00:00Z",
            intervalSecs: 5,
            machineName: "dev-mac",
            hubUrl: DEFAULT_HUB_URL,
            browserOpened: false,
          },
        })),
      ),
    );
    assert.match(authorizingHtml, /ABCD-1234/);
    assert.match(authorizingHtml, /重新打开授权页/);
    assert.match(authorizingHtml, /取消/);

    const authenticatedHtml = renderToStaticMarkup(
      createElement(
        HubSettingsView,
        viewProps(baseStatus({
          authState: "authenticated",
          configOwnership: "managed",
          user: {
            id: "u1",
            email: "dev@example.com",
            displayName: "Dev",
            planTier: "pro",
            createdAt: "2026-12-20T00:00:00Z",
          },
          capabilities: {
            remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
            modelGateway: { enabled: false, baseUrl: null },
          },
          provision: { state: "downloading", progressPercent: 42, version: "0.2.0", binaryPath: null, error: null },
          daemon: { state: "running", pid: 123, exposure: "unsupported_launch_mode", bridgeReachable: true, error: null },
          machines: [
            {
              id: "m1",
              name: "this-mac",
              os: "macos",
              arch: "aarch64",
              hostname: "this-mac.local",
              online: true,
              piWebappRunning: true,
              piWebappVersion: "0.1.68",
              lastSeenAt: "2026-12-20T12:00:00Z",
              revokedAt: null,
              tags: [],
              isCurrent: true,
            },
            {
              id: "m2",
              name: "studio-mac",
              os: "macos",
              arch: "aarch64",
              hostname: "studio.local",
              online: true,
              piWebappRunning: true,
              piWebappVersion: "0.1.68",
              lastSeenAt: "2026-12-20T12:00:00Z",
              revokedAt: null,
              tags: [],
              isCurrent: false,
            },
          ],
        })),
      ),
    );
    assert.match(authenticatedHtml, /dev@example\.com/);
    assert.match(authenticatedHtml, />pro</);
    assert.match(authenticatedHtml, /退出登录/);
    assert.match(authenticatedHtml, /多机远程互联/);
    assert.match(authenticatedHtml, /42%/);
    assert.match(authenticatedHtml, /\/web 扩展模式/);
    assert.match(authenticatedHtml, /统一模型网关/);
    assert.match(authenticatedHtml, /即将支持/);
    assert.match(authenticatedHtml, /studio-mac/);
    assert.match(authenticatedHtml, /打开工作台/);
    assert.match(authenticatedHtml, /disabled=""[^>]*title="这是当前机器"/);
    assert.match(authenticatedHtml, /<button[^>]*class="pi-hub-btn pi-hub-btn-sm"[^>]*type="button"[^>]*>打开工作台<\/button>/);

    const modelGatewayOnHtml = renderToStaticMarkup(
      createElement(
        HubSettingsView,
        viewProps(baseStatus({
          authState: "authenticated",
          user: {
            id: "u1",
            email: "dev@example.com",
            displayName: "Dev",
            planTier: "team",
            createdAt: "2026-12-20T00:00:00Z",
          },
          capabilities: {
            remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
            modelGateway: { enabled: true, baseUrl: "https://hub.pi.emath.top/v1" },
          },
          daemon: { state: "error", pid: null, exposure: "ready", bridgeReachable: false, error: "port busy" },
          machines: [
            {
              id: "m3",
              name: "old-laptop",
              os: "linux",
              arch: "x86_64",
              hostname: "old.local",
              online: true,
              piWebappRunning: false,
              piWebappVersion: null,
              lastSeenAt: null,
              revokedAt: "2026-12-20T10:00:00Z",
              tags: [],
              isCurrent: false,
            },
          ],
        })),
      ),
    );
    assert.match(modelGatewayOnHtml, /已开通/);
    assert.match(modelGatewayOnHtml, /port busy/);
    assert.match(modelGatewayOnHtml, /重试/);
    assert.match(modelGatewayOnHtml, /disabled=""[^>]*title="该机器已被吊销"/);

    const sidebarWideHtml = renderToStaticMarkup(
      createElement(HubSidebarStatus, {
        wide: true,
        locale: "zh",
        invokePluginAction: async () => {
          throw new Error("should not run during SSR");
        },
        openSettings: noop,
      }),
    );
    assert.match(sidebarWideHtml, /Pi Hub/);

    const sidebarRailHtml = renderToStaticMarkup(
      createElement(HubSidebarStatus, {
        wide: false,
        locale: "en",
        invokePluginAction: async () => {
          throw new Error("should not run during SSR");
        },
        openSettings: noop,
      }),
    );
    assert.match(sidebarRailHtml, /aria-label="Pi Hub/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
