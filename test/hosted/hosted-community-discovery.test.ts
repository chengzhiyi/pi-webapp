import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import {
  CommunityPluginDiscovery,
  deriveDiscoveredCategory,
  sanitizeHttpsUrl,
  sanitizeSearchQuery,
} from "../../src/server/plugins/hosted/catalog/community-discovery.ts";
import { OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import type { ExternalPluginInspection } from "../../src/contracts/hosted-plugins.ts";

const SEED_ONLY = OFFICIAL_PLUGINS.slice(0, 2);

test("CommunityPluginDiscovery loads Tier-1 static snapshot, persists disk cache, sorts by monthlyDownloads, filters and paginates", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-discover-t1-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  let fetches = 0;
  let clock = Date.UTC(2026, 11, 26, 12, 0, 0);
  const snapshot = {
    schemaVersion: 1,
    keyword: "pi-webapp-plugin",
    generatedAt: "2026-12-26T10:00:00.000Z",
    plugins: [
      {
        pluginId: "@alice/pi-kanban",
        name: "Local Kanban",
        description: { zh: "本地任务看板", en: "Local Kanban board" },
        version: "0.4.2",
        hostRange: ">=0.1.60",
        category: "workflow",
        frontendMode: "declarative",
        author: "alice",
        monthlyDownloads: 420,
        keywords: ["pi-webapp-plugin", "kanban"],
        links: {
          npm: "https://www.npmjs.com/package/@alice/pi-kanban",
          homepage: "javascript:alert(1)",
          repository: "git+https://github.com/alice/pi-kanban.git",
        },
      },
      {
        pluginId: "@chengzhiyi/pi-slides",
        name: "Slides",
        description: { zh: "幻灯片画布", en: "Slides canvas" },
        version: "0.2.0",
        hostRange: ">=0.1.60",
        category: "docs",
        frontendMode: "iframe",
        author: "chengzhiyi",
        monthlyDownloads: 1500,
        keywords: ["pi-webapp-plugin", "slides"],
      },
      {
        pluginId: "INVALID PACKAGE NAME!",
        name: "Bad",
        version: "1.0.0",
      },
    ],
  };

  const mockFetch = (async () => {
    fetches += 1;
    return Response.json(snapshot);
  }) as typeof fetch;

  const discovery = new CommunityPluginDiscovery({
    root,
    officialCatalog: SEED_ONLY,
    catalogUrls: ["https://cdn.example.test/catalog.json"],
    fetch: mockFetch,
    now: () => clock,
  });

  const localStates = new Map([["@alice/pi-kanban", { installed: true, enabled: false, registered: true }]]);
  const first = await discovery.discover({}, localStates);
  assert.equal(first.source, "snapshot");
  assert.equal(first.offline, undefined);
  assert.equal(fetches, 1);
  // Sorted by monthlyDownloads desc: @chengzhiyi/pi-slides (1500) -> @alice/pi-kanban (420) -> official seeds (0)
  assert.equal(first.items[0]?.pluginId, "@chengzhiyi/pi-slides");
  assert.equal(first.items[0]?.official, true);
  assert.equal(first.items[1]?.pluginId, "@alice/pi-kanban");
  assert.equal(first.items[1]?.official, false);
  assert.equal(first.items[1]?.installed, true);
  assert.equal(first.items[1]?.links?.homepage, undefined);
  assert.equal(first.items[1]?.links?.repository, "https://github.com/alice/pi-kanban");

  // Second call within TTL uses memory cache (no extra fetch).
  const cached = await discovery.discover({ category: "official" }, localStates);
  assert.equal(fetches, 1);
  assert.equal(cached.items.every(item => item.official), true);
  assert.ok(cached.items.some(item => item.pluginId === "@chengzhiyi/pi-slides"));

  // Pagination & query search
  const searched = await discovery.discover({ q: "看板", size: 1, from: 0 }, localStates);
  assert.equal(searched.total, 1);
  assert.equal(searched.items[0]?.pluginId, "@alice/pi-kanban");

  // Force refresh bypasses TTL
  clock += 1000;
  await discovery.discover({ refresh: true }, localStates);
  assert.equal(fetches, 2);

  // Fresh instance reads persisted disk cache without hitting network
  const diskReader = new CommunityPluginDiscovery({
    root,
    officialCatalog: SEED_ONLY,
    catalogUrls: ["https://cdn.example.test/catalog.json"],
    fetch: (async () => { throw new Error("should not fetch while disk cache is fresh"); }) as typeof fetch,
    now: () => clock + 1000,
  });
  const fromDisk = await diskReader.discover({}, localStates);
  assert.equal(fromDisk.source, "cache");
  assert.equal(fromDisk.offline, undefined);
  assert.ok(fromDisk.items.some(item => item.pluginId === "@alice/pi-kanban"));
});

test("CommunityPluginDiscovery falls back from snapshot -> Tier-2 npm search -> Tier-3 disk/offline seed cleanly", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-discover-fallback-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const npmSearch = {
    total: 1,
    objects: [
      {
        downloads: { monthly: 880 },
        package: {
          name: "@datakit/pi-sqlite",
          version: "0.3.1",
          description: "SQLite browser plugin",
          keywords: ["pi-webapp-plugin", "sqlite"],
          publisher: { username: "datakit" },
          links: { npm: "https://www.npmjs.com/package/@datakit/pi-sqlite" },
        },
      },
    ],
  };

  const tier2 = new CommunityPluginDiscovery({
    root,
    officialCatalog: SEED_ONLY,
    catalogUrls: ["https://down.example.test/catalog.json"],
    fetch: (async url => {
      if (String(url).includes("down.example.test")) throw new TypeError("snapshot unreachable");
      return Response.json(npmSearch);
    }) as typeof fetch,
  });

  const npmRes = await tier2.discover({}, new Map());
  assert.equal(npmRes.source, "npm");
  assert.equal(npmRes.offline, undefined);
  const sqlite = npmRes.items.find(item => item.pluginId === "@datakit/pi-sqlite");
  assert.ok(sqlite);
  assert.equal(sqlite.monthlyDownloads, 880);
  assert.equal(sqlite.category, "devdata");
  assert.equal(sqlite.official, false);

  // Now simulate full offline after TTL expiry -> serves stale disk cache with offline: true
  const offlineWithDisk = new CommunityPluginDiscovery({
    root,
    officialCatalog: SEED_ONLY,
    catalogUrls: ["https://down.example.test/catalog.json"],
    cacheTtlMs: 1,
    now: () => Date.now() + 60_000,
    fetch: (async () => { throw new TypeError("offline"); }) as typeof fetch,
  });
  const staleRes = await offlineWithDisk.discover({}, new Map());
  assert.equal(staleRes.source, "cache");
  assert.equal(staleRes.offline, true);
  assert.ok(staleRes.items.some(item => item.pluginId === "@datakit/pi-sqlite"));

  // Brand-new empty dir + full offline -> returns bundled official seed with offline: true
  const emptyRoot = await mkdtemp(join(tmpdir(), "pi-discover-empty-"));
  t.after(() => rm(emptyRoot, { recursive: true, force: true }));
  const coldOffline = new CommunityPluginDiscovery({
    root: emptyRoot,
    officialCatalog: SEED_ONLY,
    catalogUrls: ["https://down.example.test/catalog.json"],
    fetch: (async () => { throw new TypeError("offline"); }) as typeof fetch,
  });
  const seedRes = await coldOffline.discover({}, new Map());
  assert.equal(seedRes.source, "offline");
  assert.equal(seedRes.offline, true);
  assert.equal(seedRes.items.length, SEED_ONLY.length);
  assert.equal(seedRes.items.every(item => item.bundledOffline === true), true);
});

test("HostedPluginIntegration.inspectExternal validates manifest read-only without downloading tarballs or writing registry", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-inspect-ext-"));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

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
      name: "Kanban Board",
      description: { zh: "本地看板", en: "Local Kanban" },
    },
    contribution: {
      entry: { label: "Kanban", description: { zh: "看板", en: "Kanban" }, kind: "workspace", category: "workspace" as const },
      panels: ["workspace"],
      artifactTools: [],
      toolViews: [],
      panelAlias: { prefix: "kanban:", kind: "workspace", title: "Kanban" },
    },
    workspace: { files: [{ extension: ".json", binary: false, maxBytes: 1024 * 1024, createDirectory: "kanban" }] },
    browser: { allow: ["clipboard-write"] as const },
    downloads: { extensions: ["json", "csv"] },
  };

  let tarballFetched = false;
  const mockFetch = (async (url: string | URL | Request) => {
    if (String(url).endsWith(".tgz")) {
      tarballFetched = true;
      return new Response("unexpected", { status: 500 });
    }
    return Response.json({
      versions: {
        "1.2.3": {
          name: "@alice/pi-kanban",
          version: "1.2.3",
          piWebapp: manifest,
          dist: {
            tarball: "https://registry.npmjs.org/@alice/pi-kanban/-/pi-kanban-1.2.3.tgz",
            integrity: "sha512-" + "A".repeat(86) + "==",
          },
        },
      },
    });
  }) as typeof fetch;

  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    resolveSession: () => null,
    fetch: mockFetch,
  });
  t.after(async () => { integration.adapter.thaw(); await integration.shutdown(); await rm(root, { recursive: true, force: true }); });
  await integration.start();

  const inspected = await integration.handlers.inspectExternal!({ pluginId: "@alice/pi-kanban" }) as ExternalPluginInspection;
  assert.equal(tarballFetched, false);
  assert.equal(inspected.pluginId, "@alice/pi-kanban");
  assert.equal(inspected.name, "Kanban Board");
  assert.equal(inspected.version, "1.2.3");
  assert.equal(inspected.official, false);
  assert.equal(inspected.frontendMode, "declarative");
  assert.deepEqual(inspected.workspaceFiles.map(f => f.extension), [".json"]);
  assert.deepEqual(inspected.browser?.allow, ["clipboard-write"]);
  assert.deepEqual(inspected.downloads?.extensions, ["json", "csv"]);
  // Read-only: external-plugins.json must NOT be created by inspectExternal
  await assert.rejects(readFile(join(root, "hosted", "external-plugins.json"), "utf8"), { code: "ENOENT" });
});

test("helper sanitizers enforce https URLs, safe search queries, and category classification", () => {
  assert.equal(sanitizeHttpsUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(sanitizeHttpsUrl("http://example.com/a"), undefined);
  assert.equal(sanitizeHttpsUrl("javascript:alert(1)"), undefined);
  assert.equal(sanitizeSearchQuery("  hello\x00world  "), "hello world");
  assert.equal(deriveDiscoveredCategory({ icon: "stage3d" }), "media3d");
  assert.equal(deriveDiscoveredCategory({ keywords: ["markdown"] }), "docs");
  assert.equal(deriveDiscoveredCategory({ keywords: ["sqlite"] }), "devdata");
});

test("CommunityPluginDiscovery accepts valid empty snapshots without falling through to secondary mirrors or npm, and reuses disk cache across restarts", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-discover-empty-snap-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fetchedUrls: string[] = [];
  const clock = Date.UTC(2026, 11, 28, 12, 0, 0);
  const discovery = new CommunityPluginDiscovery({
    root,
    officialCatalog: SEED_ONLY,
    catalogUrls: ["https://cdn1.example.test/catalog.json", "https://cdn2.example.test/catalog.json"],
    fetch: (async url => {
      fetchedUrls.push(String(url));
      return Response.json({ schemaVersion: 1, keyword: "pi-webapp-plugin", generatedAt: "2026-12-28T10:00:00.000Z", plugins: [] });
    }) as typeof fetch,
    now: () => clock,
  });

  const first = await discovery.discover({}, new Map());
  assert.equal(first.source, "snapshot");
  assert.equal(first.offline, undefined);
  assert.equal(first.items.length, SEED_ONLY.length);
  assert.deepEqual(fetchedUrls, ["https://cdn1.example.test/catalog.json"]);

  // A fresh instance after host restart should hit the persisted empty disk cache in ~1ms without network fetches.
  const restarted = new CommunityPluginDiscovery({
    root,
    officialCatalog: SEED_ONLY,
    catalogUrls: ["https://cdn1.example.test/catalog.json", "https://cdn2.example.test/catalog.json"],
    fetch: (async () => { throw new Error("should not hit network when fresh empty snapshot is cached on disk"); }) as typeof fetch,
    now: () => clock + 60_000,
  });
  const cached = await restarted.discover({}, new Map());
  assert.equal(cached.source, "cache");
  assert.equal(cached.offline, undefined);
  assert.equal(cached.items.length, SEED_ONLY.length);
});
