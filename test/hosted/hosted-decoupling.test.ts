import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { HOSTED_DECLARATIVE_RENDER_ACTION, isHostedDeclarativeView } from "@chengzhiyi/pi-web-protocol";
import type { HostedPluginCatalog } from "../../src/contracts/hosted-plugins.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { HOSTED_SVG_ASSET_CSP } from "../../src/server/plugins/hosted/views/frame-csp.ts";
import { devCatalogEntry } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import { catalogEntryFromPackage, sanitizeExternalBrowserAllow } from "../../src/server/plugins/hosted/catalog/external-registry.ts";
import { DeviceFlows, secretAuthFor } from "../../src/server/plugins/hosted/capabilities/oauth.ts";
import { fileDownload } from "../../src/client/plugins/hosted/runtime/download.ts";
import { recoveryDrafts } from "../../src/client/plugins/hosted/views/view-journal.ts";

const EXTERNAL_ID = "@community/pi-status-board";
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke="#000"/></svg>';
const ARTWORK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 174 88"><rect x="10" y="10" width="154" height="68" stroke="#000"/></svg>';

function makeDeclarativeTarball() {
  const manifest = {
    apiVersion: 2 as const,
    hostRange: ">=0.1.0 <1.0.0",
    runtimeProtocol: 1 as const,
    backend: { entry: "./dist/runtime.js" },
    frontend: { mode: "declarative" as const },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: ["state", "panels", "ui.declarative"],
    display: {
      name: "Status Board",
      description: { zh: "纯声明式外部插件", en: "Pure declarative external plugin" },
      icon: "./dist/icon.svg",
      iconMode: "mask" as const,
      artwork: "./dist/artwork.svg",
    },
    contribution: {
      entry: {
        label: "Status Board",
        description: { zh: "查看状态", en: "View status" },
        kind: "workspace",
        category: "workspace" as const,
        requiresWorkspace: false,
      },
      panels: ["workspace"],
      artifactTools: [],
      toolViews: ["status_board_get"],
      panelAlias: { prefix: "status:", kind: "workspace", title: "Status Board" },
    },
    downloads: { extensions: ["json", "csv"], maxBytes: 1024 * 1024 },
    recovery: { draftPrefix: "pi-status:", draftExtension: ".json" },
  };

  const runtimeJs = `
    export function createRuntime() {
      let count = 0;
      return {
        describe() {
          return {
            tools: [{
              name: "status_board_get",
              label: "Get status",
              description: "Returns current counter",
              action: "get",
              readonly: true,
              parameters: { type: "object", properties: {} },
            }],
          };
        },
        health() { return { ok: true }; },
        invoke(req) {
          if (req.action === "increment") count += 1;
          if (req.action === "ui.render" || req.action === "increment") {
            return {
              $hosted: "declarative-view",
              version: 1,
              title: "Status Board",
              badge: { text: "count=" + count, tone: "info" },
              body: [
                { type: "card", title: "Live", children: [
                  { type: "kv", items: [{ label: "Count", value: String(count) }] },
                  { type: "actions", items: [{ kind: "invoke", label: "Increment", action: "increment", variant: "primary" }] },
                ] },
              ],
            };
          }
          if (req.action === "get") return { count };
          throw new Error("Unknown action: " + req.action);
        },
        dispose() {},
      };
    }
  `;

  const files = [
    { path: "dist/runtime.js", mime: "text/javascript", content: runtimeJs },
    { path: "dist/icon.svg", mime: "image/svg+xml", content: ICON_SVG },
    { path: "dist/artwork.svg", mime: "image/svg+xml", content: ARTWORK_SVG },
  ];
  const entries = [
    { path: "package/package.json", content: JSON.stringify({ name: EXTERNAL_ID, version: "1.0.0", type: "module", piWebapp: manifest }) },
    { path: "package/dist/resources.json", content: JSON.stringify({ version: 1, files: files.map(f => ({ path: `./${f.path}`, mime: f.mime, bytes: Buffer.byteLength(f.content), sha256: createHash("sha256").update(f.content).digest("hex") })) }) },
    ...files.map(f => ({ path: `package/${f.path}`, content: f.content })),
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
    name: EXTERNAL_ID,
    version: "1.0.0",
    piWebapp: manifest,
    dist: {
      tarball: "https://registry.npmjs.org/@community/pi-status-board/-/pi-status-board-1.0.0.tgz",
      integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    },
  };
  return { bytes, release, manifest };
}

test("external declarative plugin installs, serves sandboxed SVG assets, renders declarative UI, persists across restarts, and removes cleanly without host code changes", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-decouple-")));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry, bundle: true, platform: "node", format: "esm", logLevel: "silent",
  });
  const fixture = makeDeclarativeTarball();
  const mockFetch = (async (url: string | URL | Request) => String(url).endsWith(".tgz")
    ? new Response(new Uint8Array(fixture.bytes))
    : new Response(JSON.stringify({ versions: { "1.0.0": fixture.release } }))) as typeof fetch;

  const createIntegration = () => new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.60",
    workerEntry,
    ownerId: "owner-1",
    resolveSession: sessionId => sessionId === "s1" ? { sessionId: "s1", cwd: root, workspaceId: "ws1" } : null,
    fetch: mockFetch,
  });

  const first = createIntegration();
  t.after(async () => { first.adapter.thaw(); await first.shutdown(); await rm(root, { recursive: true, force: true }); });
  await first.start();

  // 1. Register & install third-party npm plugin with zero host code edits.
  const registered = await first.handlers.manage({ pluginId: EXTERNAL_ID, operation: "register-external" }) as HostedPluginCatalog;
  const installedCard = registered.plugins.find(p => p.pluginId === EXTERNAL_ID);
  assert.ok(installedCard);
  assert.equal(installedCard.official, false);
  assert.equal(installedCard.external, true);
  assert.equal(installedCard.installed, true);
  assert.equal(installedCard.enabled, false);

  // 2. Enable and verify declarative metadata + plugin-owned SVG assets.
  const enabled = await first.handlers.manage({ pluginId: EXTERNAL_ID, operation: "enable" }) as HostedPluginCatalog;
  const activeCard = enabled.plugins.find(p => p.pluginId === EXTERNAL_ID)!;
  assert.equal(activeCard.enabled, true);
  assert.equal(activeCard.frontendMode, "declarative");
  assert.equal(activeCard.documentUrl, undefined);
  assert.equal(activeCard.controllerUrl, undefined);
  assert.equal(activeCard.iconMode, "mask");
  assert.ok(activeCard.iconUrl?.endsWith("/dist/icon.svg"));
  assert.ok(activeCard.artworkUrl?.endsWith("/dist/artwork.svg"));
  assert.deepEqual(activeCard.downloads?.extensions, ["json", "csv"]);
  assert.deepEqual(activeCard.recovery, { draftPrefix: "pi-status:", draftExtension: ".json" });

  // 3. SVG assets are served with strict sandbox CSP.
  const iconAsset = await first.handlers.asset(activeCard.iconUrl!);
  assert.ok(iconAsset);
  assert.equal(iconAsset.mime, "image/svg+xml");
  assert.equal(iconAsset.csp, HOSTED_SVG_ASSET_CSP);
  assert.equal(iconAsset.bytes.toString("utf8"), ICON_SVG);

  // 4. Invoke declarative render & state-mutating action.
  const view0 = await first.handlers.action({
    sessionId: "s1", pluginId: EXTERNAL_ID, generation: activeCard.generation!,
    action: HOSTED_DECLARATIVE_RENDER_ACTION, input: { mount: { kind: "workspace", locale: "en", theme: "light" } },
  });
  assert.equal(isHostedDeclarativeView(view0), true);
  assert.equal((view0 as { badge?: { text: string } }).badge?.text, "count=0");

  const view1 = await first.handlers.action({
    sessionId: "s1", pluginId: EXTERNAL_ID, generation: activeCard.generation!,
    action: "increment", input: {},
  });
  assert.equal(isHostedDeclarativeView(view1), true);
  assert.equal((view1 as { badge?: { text: string } }).badge?.text, "count=1");

  // 5. Persists across host restart.
  await first.shutdown();
  const second = createIntegration();
  t.after(async () => { second.adapter.thaw(); await second.shutdown(); });
  await second.start();
  const afterRestart = await second.handlers.inventory() as HostedPluginCatalog;
  const restored = afterRestart.plugins.find(p => p.pluginId === EXTERNAL_ID);
  assert.ok(restored);
  assert.equal(restored.enabled, true);
  assert.equal(restored.frontendMode, "declarative");

  // 6. Clean removal drops external plugin completely.
  const removed = await second.handlers.manage({ pluginId: EXTERNAL_ID, operation: "remove-external" }) as HostedPluginCatalog;
  assert.equal(removed.plugins.some(p => p.pluginId === EXTERNAL_ID), false);
});

test("dev packages can self-describe solely via piWebapp.display and piWebapp.contribution", () => {
  const { manifest } = makeDeclarativeTarball();
  const entry = devCatalogEntry({ name: EXTERNAL_ID, version: "1.0.0", piWebapp: manifest }, "package.json");
  assert.equal(entry.id, EXTERNAL_ID);
  assert.equal(entry.name, "Status Board");
  assert.equal(entry.official, false);
  assert.ok(entry.policy.actions.includes(HOSTED_DECLARATIVE_RENDER_ACTION));
  assert.equal(entry.policy.selfDescribedTools, true);

  const hiddenManifest = {
    ...manifest,
    contribution: {
      ...manifest.contribution,
      entry: { ...manifest.contribution.entry, hidden: true },
    },
  };
  const hiddenEntry = devCatalogEntry({ name: EXTERNAL_ID, version: "1.0.0", piWebapp: hiddenManifest }, "package.json");
  assert.equal(hiddenEntry.policy.contribution.entry.hidden, true);
});

test("generic fileDownload respects plugin-declared safe extensions and blocks executable files", () => {
  const csv = new Blob(["a,b\n1,2"], { type: "text/csv" });
  assert.equal(fileDownload({ blob: csv, name: "report.csv" }, { extensions: ["csv"] }).name, "report.csv");
  assert.throws(() => fileDownload({ blob: csv, name: "report.csv" }, { extensions: ["json"] }), /Unsupported file download/);
  const html = new Blob(["<h1>Doc</h1>"], { type: "text/html" });
  assert.equal(fileDownload({ blob: html, name: "doc.html" }, { extensions: ["html"] }).name, "doc.html");
  assert.throws(() => fileDownload({ blob: html, name: "doc.html" }, { extensions: ["json"] }), /Unsupported file download/);
  const script = new Blob(["alert(1)"], { type: "text/javascript" });
  assert.throws(() => fileDownload({ blob: script, name: "evil.js" }, { extensions: ["js"] }), /Unsupported file download/);
});

test("recoveryDrafts supports generic plugin draft keys without Excalidraw hardcoding", () => {
  const storage = new Map<string, string>([
    ["pi-hosted-draft:@community/pi-notes:sess1:doc1", JSON.stringify({ title: "Draft" })],
  ]);
  const prev = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return storage.size; },
      key: (i: number) => [...storage.keys()][i] ?? null,
      getItem: (k: string) => storage.get(k) ?? null,
    },
  });
  try {
    const drafts = recoveryDrafts(
      { pluginId: "@community/pi-notes", sessionId: "sess1", generation: 1, mountId: "m1", viewToken: "t1", kind: "editor", discovered: false },
      { draftExtension: ".json" },
    );
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]?.name, "recovery-doc1.json");
  } finally {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prev });
  }
});

test("OAuth device flow supports custom RFC 8628 providers in addition to GitHub preset", async () => {
  const auth = secretAuthFor({
    secrets: {
      "gitlab-token": {
        provider: "gitlab",
        scope: "api",
        clientId: "cid-1",
        createUrl: "https://gitlab.example.com/-/user_settings/personal_access_tokens",
        deviceUrl: "https://gitlab.example.com/oauth/authorize_device",
        tokenUrl: "https://gitlab.example.com/oauth/token",
        verificationOrigin: "https://gitlab.example.com",
      },
    },
  }, "gitlab-token");
  assert.ok(auth);
  assert.equal(auth.deviceUrl, "https://gitlab.example.com/oauth/authorize_device");
  const flows = new DeviceFlows(async url => ({
    ok: true,
    status: 200,
    json: async () => url.includes("authorize_device")
      ? { device_code: "dev1", user_code: "ABCD-1234", verification_uri: "https://gitlab.example.com/device", expires_in: 300, interval: 1 }
      : { access_token: "glpat-secret" },
  }), () => 10_000);
  const started = await flows.start("@community/gitlab", "gitlab-token", auth);
  assert.equal(started.userCode, "ABCD-1234");
});

test("host UI shells no longer hardcode specific plugin IDs or panel prefixes", async () => {
  const managementPage = await readFile(new URL("../../src/client/plugins/PluginManagementPage.tsx", import.meta.url), "utf8");
  const panel = await readFile(new URL("../../src/client/plugins/PluginPanel.tsx", import.meta.url), "utf8");
  const runtime = await readFile(new URL("../../src/client/plugins/hosted/runtime/runtime.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(managementPage, /BUILTIN_IDS/);
  assert.doesNotMatch(panel, /WEB_PREVIEW_ID|WEB_PREVIEW_KIND/);
  assert.doesNotMatch(runtime, /`diagram:\$/);
});

test("catalogEntryFromPackage forwards allowlisted browser.allow permissions and blocks unsafe/injected features", () => {
  const { manifest } = makeDeclarativeTarball();
  const withValidAllow = catalogEntryFromPackage({
    name: EXTERNAL_ID,
    version: "1.0.0",
    piWebapp: {
      ...manifest,
      browser: {
        media: true,
        allow: ["clipboard-read", "clipboard-write", "fullscreen", "microphone"],
        // `frames` is reserved for host-reviewed job services and must never be forwarded for external packages
        frames: ["studio"],
      },
    },
  }, "package.json");
  assert.deepEqual(withValidAllow.policy.browser, {
    media: true,
    allow: ["clipboard-read", "clipboard-write", "fullscreen", "microphone"],
  });
  assert.equal(withValidAllow.policy.browser?.frames, undefined);

  // Unknown or injected features are rejected at manifest validation time
  assert.throws(() => catalogEntryFromPackage({
    name: EXTERNAL_ID,
    version: "1.0.0",
    piWebapp: {
      ...manifest,
      browser: { allow: ["geolocation" as never] },
    },
  }, "package.json"), { code: "invalid_catalog" });

  assert.throws(() => catalogEntryFromPackage({
    name: EXTERNAL_ID,
    version: "1.0.0",
    piWebapp: {
      ...manifest,
      browser: { allow: ["fullscreen; camera *" as never] },
    },
  }, "package.json"), { code: "invalid_catalog" });

  // Defense-in-depth sanitizer strips non-allowlisted / injected / duplicate items directly
  assert.deepEqual(
    sanitizeExternalBrowserAllow(["clipboard-write", "geolocation", "fullscreen; camera *", "clipboard-write", "fullscreen", 123, "payment"]),
    ["clipboard-write", "fullscreen"],
  );
  assert.equal(sanitizeExternalBrowserAllow(["geolocation", "camera", "fullscreen; autoplay *"]), undefined);
});
