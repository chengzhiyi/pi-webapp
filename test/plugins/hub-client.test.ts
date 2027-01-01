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
    assert.match(authenticatedHtml, /我的机器 <span>2<\/span>/);
    const currentRowChunk = authenticatedHtml.slice(
      authenticatedHtml.indexOf("this-mac"),
      authenticatedHtml.indexOf("studio-mac"),
    );
    assert.doesNotMatch(currentRowChunk, /打开工作台/);
    const remoteRowChunk = authenticatedHtml.slice(authenticatedHtml.indexOf("studio-mac"));
    assert.match(remoteRowChunk, /<button[^>]*class="pi-hub-btn pi-hub-btn-sm"[^>]*type="button"[^>]*>打开工作台<\/button>/);
    assert.match(remoteRowChunk, /在浏览器打开/);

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
    assert.match(modelGatewayOnHtml, /我的机器 <span>0<\/span>/);
    assert.match(modelGatewayOnHtml, /<summary>已吊销机器 \(1\)<\/summary>/);
    const revokedChunk = modelGatewayOnHtml.slice(modelGatewayOnHtml.indexOf("old-laptop"));
    assert.match(revokedChunk, />已吊销</);
    assert.doesNotMatch(revokedChunk, /打开工作台/);
    assert.doesNotMatch(revokedChunk, /在浏览器打开/);

    const offlineStaleRunningHtml = renderToStaticMarkup(
      createElement(
        HubSettingsView,
        viewProps(baseStatus({
          authState: "authenticated",
          user: {
            id: "u1",
            email: "dev@example.com",
            displayName: "Dev",
            planTier: "free",
            createdAt: "2026-12-20T00:00:00Z",
          },
          capabilities: {
            remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
            modelGateway: { enabled: false, baseUrl: null },
          },
          daemon: { state: "running", pid: null, exposure: "ready", bridgeReachable: true, error: null },
          machines: [
            {
              id: "m-offline",
              name: "mac-mini",
              os: "macos",
              arch: "aarch64",
              hostname: "mac-mini.local",
              online: false,
              piWebappRunning: true,
              piWebappVersion: "0.1.68",
              lastSeenAt: "2026-12-25T17:52:44Z",
              revokedAt: null,
              tags: [],
              isCurrent: false,
            },
          ],
        })),
      ),
    );
    const machineListChunk = offlineStaleRunningHtml.slice(offlineStaleRunningHtml.indexOf("mac-mini"));
    assert.match(machineListChunk, />离线</);
    assert.doesNotMatch(machineListChunk, />运行中</);
    assert.match(offlineStaleRunningHtml, /在 Pi Hub 管理/);
    assert.match(machineListChunk, /role="switch"[^>]*aria-checked="true"/);

    const disabledMachineHtml = renderToStaticMarkup(
      createElement(
        HubSettingsView,
        {
          ...viewProps(baseStatus({
            authState: "authenticated",
            user: {
              id: "u1",
              email: "dev@example.com",
              displayName: "Dev",
              planTier: "free",
              createdAt: "2026-12-20T00:00:00Z",
            },
            capabilities: {
              remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
              modelGateway: { enabled: false, baseUrl: null },
            },
            daemon: { state: "running", pid: null, exposure: "ready", bridgeReachable: true, error: null },
            machines: [
              {
                id: "m-disabled",
                name: "studio-mini",
                os: "macos",
                arch: "aarch64",
                hostname: "studio-mini.local",
                online: true,
                piWebappRunning: true,
                piWebappVersion: "0.1.71",
                lastSeenAt: "2026-12-26T07:55:00Z",
                revokedAt: null,
                tags: [],
                isCurrent: false,
                enabled: false,
              },
            ],
          })),
          onToggleMachine: noop,
        },
      ),
    );
    const disabledRowChunk = disabledMachineHtml.slice(disabledMachineHtml.indexOf("studio-mini"));
    assert.match(disabledRowChunk, />已停用</);
    assert.match(disabledRowChunk, /role="switch"[^>]*aria-checked="false"/);
    assert.match(disabledRowChunk, /disabled=""[^>]*title="已停用该远程机器"/);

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

test("hub client handles unstable invokePluginAction, poll error recovery, and manual refresh override", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-hub-client-hooks-"));
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  try {
    const reactStub = `
      let current = null;
      const depsEqual = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
      export function __createHarness(component) {
        const state = {
          hooks: [],
          cursor: 0,
          pendingEffects: [],
          rendered: null,
          render(props) {
            current = state;
            state.cursor = 0;
            state.pendingEffects = [];
            try {
              state.rendered = component(props);
            } finally {
              current = null;
            }
            for (const run of state.pendingEffects) run();
            return state.rendered;
          },
          unmount() {
            for (const hook of state.hooks) {
              if (hook?.kind === "effect" && typeof hook.cleanup === "function") {
                hook.cleanup();
                hook.cleanup = undefined;
              }
            }
          },
        };
        return state;
      }
      export function useState(initial) {
        const h = current;
        const idx = h.cursor++;
        if (!(idx in h.hooks)) {
          h.hooks[idx] = { kind: "state", value: typeof initial === "function" ? initial() : initial };
        }
        const slot = h.hooks[idx];
        const setState = (next) => {
          slot.value = typeof next === "function" ? next(slot.value) : next;
        };
        return [slot.value, setState];
      }
      export function useRef(initial) {
        const h = current;
        const idx = h.cursor++;
        if (!(idx in h.hooks)) h.hooks[idx] = { kind: "ref", box: { current: initial } };
        return h.hooks[idx].box;
      }
      export function useCallback(fn, deps) {
        const h = current;
        const idx = h.cursor++;
        const prev = h.hooks[idx];
        if (prev && depsEqual(prev.deps, deps)) return prev.fn;
        h.hooks[idx] = { kind: "callback", fn, deps };
        return fn;
      }
      export function useEffect(fn, deps) {
        const h = current;
        const idx = h.cursor++;
        const prev = h.hooks[idx];
        if (prev && depsEqual(prev.deps, deps)) return;
        const slot = { kind: "effect", deps, cleanup: prev?.cleanup };
        h.hooks[idx] = slot;
        h.pendingEffects.push(() => {
          if (typeof slot.cleanup === "function") slot.cleanup();
          slot.cleanup = fn();
        });
      }
      export function createElement(type, props, ...children) {
        return { type, props: { ...(props ?? {}), ...(children.length ? { children } : {}) } };
      }
      export const Fragment = Symbol("Fragment");
      export function cloneElement(el, props) { return { ...el, props: { ...(el?.props ?? {}), ...(props ?? {}) } }; }
      export function createContext(defaultValue) { return { defaultValue }; }
      export function useContext(ctx) { return ctx?.defaultValue; }
      export function useSyncExternalStore() { throw new Error("unexpected useSyncExternalStore"); }
    `;
    const jsxStub = `
      export const Fragment = Symbol("Fragment");
      export function jsx(type, props) { return { type, props }; }
      export const jsxs = jsx;
      export const jsxDEV = jsx;
    `;

    const hookPlugin: Plugin = {
      name: "hub-hook-harness",
      setup(builder) {
        builder.onResolve({ filter: /^#/ }, (args) => {
          const resolved = resolveSubpath(args.path);
          return resolved ? { path: resolved } : undefined;
        });
        builder.onResolve({ filter: /\.(?:css|svg)(?:\?.*)?$|\?raw$/ }, (args) => ({
          path: args.path,
          namespace: "stub-asset",
        }));
        builder.onLoad({ filter: /.*/, namespace: "stub-asset" }, () => ({
          contents: "export default {};",
          loader: "js",
        }));
        builder.onResolve({ filter: /^react$/ }, () => ({ path: "react", namespace: "react-stub" }));
        builder.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({ contents: reactStub, loader: "js" }));
        builder.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: "react-jsx", namespace: "jsx-stub" }));
        builder.onLoad({ filter: /.*/, namespace: "jsx-stub" }, () => ({ contents: jsxStub, loader: "js" }));
        builder.onResolve({ filter: /^@chengzhiyi\/pi-web-protocol$/ }, (args) => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
      },
    };

    const outFile = join(dir, "hub-hooks.mjs");
    await writeFile(
      join(dir, "harness.ts"),
      [
        `export { __createHarness } from "react";`,
        `export { HubSettingsSection } from ${JSON.stringify(join(repoRoot, "src/plugins/builtin/hub/client/HubSettingsSection.tsx"))};`,
        `export { HubSidebarStatus } from ${JSON.stringify(join(repoRoot, "src/plugins/builtin/hub/client/HubSidebarStatus.tsx"))};`,
      ].join("\n"),
      "utf8",
    );
    await build({
      entryPoints: [join(dir, "harness.ts")],
      outfile: outFile,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      jsx: "automatic",
      splitting: false,
      logLevel: "silent",
      plugins: [hookPlugin],
    });
    const { __createHarness, HubSettingsSection, HubSidebarStatus } = await import(pathToFileURL(outFile).href);

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };

    // 1. HubSidebarStatus does not re-fetch when invokePluginAction identity changes on every render.
    let sidebarCalls = 0;
    const sidebar = __createHarness(HubSidebarStatus);
    for (let i = 0; i < 5; i += 1) {
      sidebar.render({
        wide: true,
        locale: "zh",
        invokePluginAction: async () => {
          sidebarCalls += 1;
          return baseStatus();
        },
        openSettings: () => {},
      });
    }
    await flush();
    assert.equal(sidebarCalls, 1);
    sidebar.unmount();

    // 1b. HubSidebarStatus reflects active remote-link daemon error & starting states.
    const findProps = (node: unknown, predicate: (props: Record<string, unknown>) => boolean): Record<string, unknown> | null => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findProps(item, predicate);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as { props?: Record<string, unknown> };
      if (el.props) {
        if (predicate(el.props)) return el.props;
        return findProps(el.props.children, predicate);
      }
      return null;
    };

    const renderSidebarWithStatus = async (status: HubStatusView) => {
      const harness = __createHarness(HubSidebarStatus);
      const props = {
        wide: true,
        locale: "zh" as const,
        invokePluginAction: async () => status,
        openSettings: () => {},
      };
      harness.render(props);
      await flush();
      const tree = harness.render(props);
      harness.unmount();
      return tree;
    };

    const errorSidebarTree = await renderSidebarWithStatus(baseStatus({
      authState: "authenticated",
      capabilities: {
        remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
        modelGateway: { enabled: false, baseUrl: null },
      },
      daemon: { state: "error", pid: null, exposure: "ready", bridgeReachable: false, error: "bridge auth error" },
    }));
    const errorDot = findProps(errorSidebarTree, (p) => p.className === "pi-hub-status-dot");
    const errorBtn = findProps(errorSidebarTree, (p) => p.className === "pi-hub-sidebar-btn");
    assert.equal(errorDot?.["data-state"], "error");
    assert.equal(errorBtn?.["aria-label"], "Pi Hub · 远程互联异常");

    const startingSidebarTree = await renderSidebarWithStatus(baseStatus({
      authState: "authenticated",
      capabilities: {
        remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
        modelGateway: { enabled: false, baseUrl: null },
      },
      daemon: { state: "starting", pid: null, exposure: "ready", bridgeReachable: false, error: null },
    }));
    const startingDot = findProps(startingSidebarTree, (p) => p.className === "pi-hub-status-dot");
    const startingBtn = findProps(startingSidebarTree, (p) => p.className === "pi-hub-sidebar-btn");
    assert.equal(startingDot?.["data-state"], "pending");
    assert.equal(startingBtn?.["aria-label"], "Pi Hub · 远程互联启动中");

    const disabledLinkSidebarTree = await renderSidebarWithStatus(baseStatus({
      authState: "authenticated",
      capabilities: {
        remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
        modelGateway: { enabled: false, baseUrl: null },
      },
      daemon: { state: "error", pid: null, exposure: "disabled", bridgeReachable: false, error: "stale" },
    }));
    const disabledLinkDot = findProps(disabledLinkSidebarTree, (p) => p.className === "pi-hub-status-dot");
    const disabledLinkBtn = findProps(disabledLinkSidebarTree, (p) => p.className === "pi-hub-sidebar-btn");
    assert.equal(disabledLinkDot?.["data-state"], "online");
    assert.equal(disabledLinkBtn?.["aria-label"], "Pi Hub · 已登录");

    // 2. Track intervals deterministically for HubSettingsSection.
    const intervals = new Map<number, { fn: () => void; ms: number }>();
    let nextTimerId = 1;
    let createdIntervals = 0;
    let clearedIntervals = 0;
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      const id = nextTimerId++;
      createdIntervals += 1;
      intervals.set(id, { fn, ms: ms ?? 0 });
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
      clearedIntervals += 1;
      intervals.delete(id as unknown as number);
    }) as typeof clearInterval;

    const triggerPoll = () => {
      const last = [...intervals.values()].at(-1);
      assert.ok(last, "expected active polling interval");
      last.fn();
    };

    const pendingAuthStatus = baseStatus({
      authState: "authorizing",
      pendingLogin: {
        userCode: "WXYZ-9999",
        verificationUrl: "https://hub.pi.emath.top/device?code=WXYZ-9999",
        expiresAt: "2026-12-20T14:00:00Z",
        intervalSecs: 5,
        machineName: "dev-mac",
        hubUrl: DEFAULT_HUB_URL,
        browserOpened: true,
      },
    });

    const queue: Array<ReturnType<typeof deferred<HubStatusView>>> = [];
    let settingsStatusCalls = 0;
    const settings = __createHarness(HubSettingsSection);
    const renderSettings = (locale: "zh" | "en" = "zh", failLogin = false) =>
      settings.render({
        locale,
        invokePluginAction: async (_pluginId: string, action: string) => {
          if (action === "status") {
            settingsStatusCalls += 1;
            const d = deferred<HubStatusView>();
            queue.push(d);
            return d.promise;
          }
          if (action === "login-start" && failLogin) {
            throw new Error("login boom");
          }
          throw new Error(`unexpected action ${action}`);
        },
        closeSettings: () => {},
      });

    // Mount triggers exactly 1 status call even across 5 re-renders with fresh invokePluginAction references.
    let view = renderSettings("zh");
    for (let i = 0; i < 4; i += 1) view = renderSettings("zh");
    assert.equal(settingsStatusCalls, 1);

    // Resolve mount into authorizing state -> creates exactly 1 fast-poll interval (1500ms).
    queue[0]!.resolve(pendingAuthStatus);
    await flush();
    view = renderSettings("zh");
    assert.equal(createdIntervals, 1);
    assert.equal([...intervals.values()][0]?.ms, 1500);

    // Re-rendering with fresh invokePluginAction does NOT reset the interval or re-fetch status.
    for (let i = 0; i < 4; i += 1) view = renderSettings(i % 2 === 0 ? "en" : "zh");
    assert.equal(settingsStatusCalls, 1);
    assert.equal(createdIntervals, 1);
    assert.equal(clearedIntervals, 0);

    // Background poll fails -> pollError surfaced; next background poll succeeds -> pollError auto-clears.
    triggerPoll();
    assert.equal(settingsStatusCalls, 2);
    queue[1]!.reject(new Error("transient network error"));
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.actionError, "transient network error");

    triggerPoll();
    assert.equal(settingsStatusCalls, 3);
    queue[2]!.resolve(pendingAuthStatus);
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.actionError, null);

    // Manual Refresh bypasses in-flight background poll, and stale background poll response is discarded.
    triggerPoll();
    assert.equal(settingsStatusCalls, 4);
    const staleBgPoll = queue[3]!;
    view.props.onRefresh();
    assert.equal(settingsStatusCalls, 5);
    const manualRefresh = queue[4]!;

    const freshAuthed = baseStatus({
      authState: "authenticated",
      user: {
        id: "u1",
        email: "fresh@example.com",
        displayName: "Fresh",
        planTier: "pro",
        createdAt: "2026-12-20T00:00:00Z",
      },
      capabilities: {
        remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
        modelGateway: { enabled: false, baseUrl: null },
      },
    });
    manualRefresh.resolve(freshAuthed);
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.status.user?.email, "fresh@example.com");

    staleBgPoll.resolve(pendingAuthStatus);
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.status.user?.email, "fresh@example.com");

    // Mutation error persists across background poll success, and clears on explicit Refresh.
    view = renderSettings("zh", true);
    view.props.onLoginStart();
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.actionError, "login boom");

    triggerPoll();
    queue[5]!.resolve(freshAuthed);
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.actionError, "login boom");

    view.props.onRefresh();
    assert.equal(settingsStatusCalls, 7);
    view = renderSettings("zh");
    assert.equal(view.props.busyAction, "refresh");
    // Background poll firing during an in-flight manual refresh must be skipped so busyAction never wedges.
    triggerPoll();
    assert.equal(settingsStatusCalls, 7);
    queue[6]!.resolve(freshAuthed);
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.actionError, null);
    assert.equal(view.props.busyAction, null);

    // Rapid double manual refresh: older response is ignored, busyAction clears cleanly when latest settles.
    view.props.onRefresh();
    const firstManual = queue[7]!;
    view.props.onRefresh();
    const secondManual = queue[8]!;
    const newerAuthed = baseStatus({
      authState: "authenticated",
      user: {
        id: "u1",
        email: "newest@example.com",
        displayName: "Newest",
        planTier: "team",
        createdAt: "2026-12-20T00:00:00Z",
      },
      capabilities: {
        remoteLink: { enabled: true, downloadManifestUrl: "https://hub.pi.emath.top/manifest.json" },
        modelGateway: { enabled: false, baseUrl: null },
      },
    });
    firstManual.resolve(freshAuthed);
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.busyAction, "refresh");
    secondManual.resolve(newerAuthed);
    await flush();
    view = renderSettings("zh");
    assert.equal(view.props.busyAction, null);
    assert.equal(view.props.status.user?.email, "newest@example.com");

    settings.unmount();
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    await rm(dir, { recursive: true, force: true });
  }
});
