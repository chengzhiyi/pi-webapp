import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { gzipSync } from "node:zlib";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import type { HostedPluginCatalog } from "../../src/contracts/hosted-plugins.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS, compatibleRelease, type OfficialPlugin } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import type { HostedPluginPolicy } from "../../src/server/plugins/hosted/catalog/plugin-policies.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { HOSTED_FRAME_CSP, hostedFrameCsp } from "../../src/server/plugins/hosted/views/frame-csp.ts";
import { parseByteRange, workspaceAssetMime } from "../../src/server/plugins/hosted/views/workspace-asset.ts";
import { startBridge } from "../../src/server/transport/bridge.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const STAGE_ID = "@example/stage";
const NOWS_ID = "@example/noworkspace";

const STAGE_PLUGIN: OfficialPlugin = {
  id: STAGE_ID,
  name: "Stage",
  description: { zh: "舞台", en: "Stage" },
  registry: "https://registry.npmjs.org",
  recommendedVersion: "0.1.0",
  requiredCapabilities: ["state", "workspace"],
};

const STAGE_POLICY: HostedPluginPolicy = {
  tools: { stage_read: "read" },
  readonlyActions: ["read"],
  actions: ["read"],
  checkpointActions: [],
  contribution: {
    entry: { label: "Stage", description: { zh: "舞台", en: "Stage" }, kind: "workspace", category: "design" },
    panels: ["workspace"],
    artifactTools: [],
    toolViews: [],
    panelAlias: { prefix: "stage:", kind: "workspace", title: "Stage" },
  },
  browser: { media: true },
  workspace: {
    files: [
      { extension: ".glb", binary: true, maxBytes: 1024, createDirectory: "scenes" },
      { extension: ".png", binary: true, maxBytes: 64 * 1024, createDirectory: "scenes" },
      { extension: ".wav", binary: true, maxBytes: 64 * 1024, createDirectory: "scenes" },
      { extension: ".pi3d", binary: false, maxBytes: 64 * 1024, createDirectory: "scenes" },
    ],
  },
};

const NOWS_PLUGIN: OfficialPlugin = {
  id: NOWS_ID,
  name: "NoWorkspace",
  description: { zh: "无工作区", en: "NoWorkspace" },
  registry: "https://registry.npmjs.org",
  recommendedVersion: "0.1.0",
  requiredCapabilities: ["state"],
};

const NOWS_POLICY: HostedPluginPolicy = {
  tools: { nows_read: "read" },
  readonlyActions: ["read"],
  actions: ["read"],
  checkpointActions: [],
  contribution: {
    entry: { label: "NoWorkspace", description: { zh: "无工作区", en: "NoWorkspace" }, kind: "workspace" },
    panels: ["workspace"],
    artifactTools: [],
    toolViews: [],
    panelAlias: { prefix: "nows:", kind: "workspace", title: "NoWorkspace" },
  },
};

function makePackageTarball(id: string, capabilities: string[], toolName: string) {
  const manifest = {
    apiVersion: 2,
    hostRange: ">=0.1.0 <1.0.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities,
  };
  const descriptor = { name: toolName, action: "read", readonly: true, label: toolName, description: "read", parameters: { type: "object", properties: {} } };
  const files = [
    { path: "dist/runtime.js", mime: "text/javascript", content: `export const createRuntime=()=>({describe:()=>({tools:[${JSON.stringify(descriptor)}]}),health:()=>({ok:true}),invoke:r=>r,dispose(){}})` },
    { path: "dist/frame.html", mime: "text/html", content: "<!doctype html><html><body>frame</body></html>" },
  ];
  const entries = [
    { path: "package/package.json", content: JSON.stringify({ name: id, version: "0.1.0", type: "module", piWebapp: manifest }) },
    { path: "package/dist/resources.json", content: JSON.stringify({ version: 1, files: files.map(f => ({ path: f.path, mime: f.mime, bytes: Buffer.byteLength(f.content), sha256: createHash("sha256").update(f.content).digest("hex") })) }) },
    ...files.map(f => ({ path: "package/" + f.path, content: f.content })),
  ];
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.content);
    const h = Buffer.alloc(512);
    h.write(e.path, 0, 100);
    h.write("0000600\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.fill(32, 148, 156);
    h.write("0", 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    h.write([...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  const bytes = gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
  const tarballUrl = `https://registry.npmjs.org/${encodeURIComponent(id)}.tgz`;
  return {
    bytes,
    tarballUrl,
    release: {
      name: id,
      version: "0.1.0",
      piWebapp: manifest,
      dist: { tarball: tarballUrl, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") },
    },
  };
}

function rawHttpGet(origin: string, rawPath: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET"): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const target = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: target.hostname, port: target.port, method, path: rawPath, headers },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("hostedFrameCsp adds media-src only when media is true and keeps default CSP unchanged", () => {
  assert.equal(hostedFrameCsp(), HOSTED_FRAME_CSP);
  assert.equal(hostedFrameCsp({ media: false }), HOSTED_FRAME_CSP);
  assert.doesNotMatch(HOSTED_FRAME_CSP, /media-src/);

  const mediaCsp = hostedFrameCsp({ media: true });
  assert.match(mediaCsp, /media-src 'self' data: blob:/);
  assert.match(mediaCsp, /img-src 'self' data: blob:/);
  assert.match(mediaCsp, /default-src 'none'/);
  assert.match(mediaCsp, /frame-ancestors 'self'/);
  assert.doesNotMatch(mediaCsp, /unsafe-eval/);

  const combined = hostedFrameCsp({ wasm: true, media: true, frames: ["http://127.0.0.1:4321"] });
  assert.match(combined, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(combined, /media-src 'self' data: blob:/);
  assert.match(combined, /frame-src http:\/\/127\.0\.0\.1:4321;/);
});

test("parseByteRange and workspaceAssetMime enforce RFC 9110 single ranges and non-executable MIME types", () => {
  assert.deepEqual(parseByteRange("bytes=0-15", 100), { ok: true, start: 0, end: 15 });
  assert.deepEqual(parseByteRange("bytes=10-", 100), { ok: true, start: 10, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-16", 100), { ok: true, start: 84, end: 99 });
  assert.deepEqual(parseByteRange("bytes=90-500", 100), { ok: true, start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-500", 100), { ok: true, start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=100-110", 100), { ok: false });
  assert.deepEqual(parseByteRange("bytes=20-10", 100), { ok: false });
  assert.deepEqual(parseByteRange("bytes=0-1, 2-3", 100), { ok: false });
  assert.deepEqual(parseByteRange("bytes=-0", 100), { ok: false });
  assert.deepEqual(parseByteRange("bytes=-", 100), { ok: false });
  assert.deepEqual(parseByteRange("items=0-5", 100), { ok: false });
  assert.deepEqual(parseByteRange("bytes=0-0", 0), { ok: false });

  assert.equal(workspaceAssetMime({ extension: ".glb", binary: true, maxBytes: 1024 }), "model/gltf-binary");
  assert.equal(workspaceAssetMime({ extension: ".png", binary: true, maxBytes: 1024 }), "image/png");
  assert.equal(workspaceAssetMime({ extension: ".wav", binary: true, maxBytes: 1024 }), "audio/wav");
  assert.equal(workspaceAssetMime({ extension: ".m4a", binary: true, maxBytes: 1024 }), "audio/mp4");
  assert.equal(workspaceAssetMime({ extension: ".mp4", binary: true, maxBytes: 1024 }), "video/mp4");
  assert.equal(workspaceAssetMime({ extension: ".vtt", binary: false, maxBytes: 1024 }), "text/vtt; charset=utf-8");
  assert.equal(workspaceAssetMime({ extension: ".srt", binary: false, maxBytes: 1024 }), "text/plain; charset=utf-8");
  assert.equal(workspaceAssetMime({ extension: ".ass", binary: false, maxBytes: 1024 }), "text/plain; charset=utf-8");
  assert.equal(workspaceAssetMime({ extension: ".pi3d", binary: false, maxBytes: 1024 }), "application/json");
  assert.equal(workspaceAssetMime({ extension: ".canvas", binary: false, maxBytes: 1024 }), "application/json");
  assert.equal(workspaceAssetMime({ extension: ".csv", binary: false, maxBytes: 1024 }), "text/csv; charset=utf-8");
  assert.equal(workspaceAssetMime({ extension: ".md", binary: false, maxBytes: 1024 }), "text/plain; charset=utf-8");
  assert.equal(workspaceAssetMime({ extension: ".fig", binary: true, maxBytes: 1024 }), "application/octet-stream");
  assert.equal(workspaceAssetMime({ extension: ".xlsx", binary: true, maxBytes: 1024 }), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.equal(workspaceAssetMime({ extension: ".pdf", binary: true, maxBytes: 1024 }), "application/pdf");

  for (const blocked of [".html", ".htm", ".svg", ".js", ".mjs", ".xml"]) {
    assert.throws(() => workspaceAssetMime({ extension: blocked, binary: false, maxBytes: 1024 }), { code: "invalid_path" }, blocked);
  }
});

test("official @chengzhiyi/pi-3d catalog aligns browser.media capability and policy", () => {
  const official3d = OFFICIAL_PLUGINS.find(p => p.id === "@chengzhiyi/pi-3d")!;
  const policy3d = DEFAULT_POLICIES.get("@chengzhiyi/pi-3d")!;
  assert.equal(policy3d.browser?.media, true);
  assert.ok(official3d.requiredCapabilities.includes("browser.media"), "browser.media is required in the synced catalog");
  const pkgLegacy3d = makePackageTarball("@chengzhiyi/pi-3d", ["state", "workspace", "workspace.binary", "panels", "messages", "tool.images", "browser.media"], "scene3d_read");
  assert.equal(compatibleRelease(pkgLegacy3d.release, official3d, "0.1.68"), true);
  const pkgWithMedia = makePackageTarball("@chengzhiyi/pi-3d", ["state", "workspace", "workspace.binary", "workspace.assets", "panels", "messages", "tool.images", "browser.media"], "scene3d_read");
  assert.equal(compatibleRelease(pkgWithMedia.release, official3d, "0.1.68"), true);
});

test("workspace asset streaming enforces capability tokens, session scopes, Range requests, CSP media-src, and path/size/link security", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-ws-stream-")));
  const cwd = join(root, "workspace");
  const outside = join(root, "outside");
  await mkdir(join(cwd, "scenes"), { recursive: true });
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(outside, { recursive: true });

  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  const stagePkg = makePackageTarball(STAGE_ID, ["state", "workspace"], "stage_read");
  const nowsPkg = makePackageTarball(NOWS_ID, ["state"], "nows_read");

  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "owner-1",
    catalog: [STAGE_PLUGIN, NOWS_PLUGIN],
    policies: new Map([[STAGE_ID, STAGE_POLICY], [NOWS_ID, NOWS_POLICY]]),
    resolveSession: id => id === "sess-1" ? { sessionId: "sess-1", workspaceId: "ws-1", cwd } : null,
    fetch: (async (url: string | URL | Request) => {
      const text = String(url);
      if (text === stagePkg.tarballUrl) return new Response(new Uint8Array(stagePkg.bytes));
      if (text === nowsPkg.tarballUrl) return new Response(new Uint8Array(nowsPkg.bytes));
      if (text.includes(encodeURIComponent(STAGE_ID))) return new Response(JSON.stringify({ versions: { "0.1.0": stagePkg.release } }));
      if (text.includes(encodeURIComponent(NOWS_ID))) return new Response(JSON.stringify({ versions: { "0.1.0": nowsPkg.release } }));
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  const { host } = terminalHost(root);
  host.hosted = integration.handlers;
  const bridge = await startBridge(
    host,
    new URL("../../web/dist", import.meta.url).pathname,
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(root, "preferences.json") },
  );
  t.after(async () => {
    await bridge.close();
    integration.adapter.thaw();
    await integration.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  await integration.start();
  await integration.handlers.manage({ pluginId: STAGE_ID, operation: "install" });
  await integration.handlers.manage({ pluginId: STAGE_ID, operation: "enable" });
  await integration.handlers.manage({ pluginId: NOWS_ID, operation: "install" });
  const catalog = await integration.handlers.manage({ pluginId: NOWS_ID, operation: "enable" }) as HostedPluginCatalog;

  const stageCard = catalog.plugins.find(p => p.pluginId === STAGE_ID)!;
  const nowsCard = catalog.plugins.find(p => p.pluginId === NOWS_ID)!;
  assert.ok(stageCard.workspaceAssetPrefix, "workspace-enabled active plugin gets workspaceAssetPrefix");
  assert.match(stageCard.workspaceAssetPrefix!, /^\/hosted-plugins\/%40example%2Fstage\/[A-Za-z0-9_-]{32}\/workspace$/);
  assert.equal(nowsCard.workspaceAssetPrefix, undefined, "plugin without reviewed workspace.files does not get workspaceAssetPrefix");

  const origin = new URL(bridge.url).origin;

  // Frame CSP checks: Stage has browser.media -> media-src; NoWorkspace keeps default CSP unchanged.
  const stageFrame = await fetch(origin + stageCard.documentUrl!);
  assert.equal(stageFrame.status, 200);
  assert.match(stageFrame.headers.get("content-security-policy")!, /media-src 'self' data: blob:/);
  const nowsFrame = await fetch(origin + nowsCard.documentUrl!);
  assert.equal(nowsFrame.status, 200);
  assert.equal(nowsFrame.headers.get("content-security-policy"), HOSTED_FRAME_CSP);

  // Prepare real workspace & outside files.
  const glbBytes = Buffer.from(Array.from({ length: 128 }, (_, i) => i));
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const wavBytes = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00data1234567890", "binary");
  const secretBytes = Buffer.from("TOP_SECRET_OUTSIDE_BYTES");

  await writeFile(join(cwd, "scenes/hero.glb"), glbBytes);
  await writeFile(join(cwd, "scenes/模型 01.glb"), glbBytes);
  await writeFile(join(cwd, "scenes/empty.glb"), Buffer.alloc(0));
  await writeFile(join(cwd, "scenes/preview.png"), pngBytes);
  await writeFile(join(cwd, "scenes/voice.wav"), wavBytes);
  await writeFile(join(cwd, "scenes/too-big.glb"), Buffer.alloc(2048, 0x42));
  await writeFile(join(cwd, ".env"), "API_KEY=super-secret");
  await writeFile(join(cwd, "scenes/.hidden.glb"), secretBytes);
  await writeFile(join(cwd, ".git/secret.glb"), secretBytes);
  await writeFile(join(cwd, "scenes/evil.js"), "alert(1)");
  await writeFile(join(cwd, "scenes/evil.html"), "<script>alert(1)</script>");
  await writeFile(join(cwd, "scenes/evil.svg"), "<svg onload=alert(1)></svg>");
  await writeFile(join(outside, "escape.glb"), secretBytes);
  await symlink(join(outside, "escape.glb"), join(cwd, "scenes/sym.glb"));
  await symlink(outside, join(cwd, "scenes/symdir"));
  await link(join(outside, "escape.glb"), join(cwd, "scenes/hardlink.glb"));

  const assetBase = `${stageCard.workspaceAssetPrefix!}/sess-1`;

  // 1. Full streaming for .glb, .png, .wav, unicode filename, query-string, empty file, and HEAD.
  const glbRes = await fetch(`${origin}${assetBase}/scenes/hero.glb`);
  assert.equal(glbRes.status, 200);
  assert.equal(glbRes.headers.get("content-type"), "model/gltf-binary");
  assert.equal(glbRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(glbRes.headers.get("cache-control"), "no-store");
  assert.equal(glbRes.headers.get("accept-ranges"), "bytes");
  assert.equal(glbRes.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(glbRes.headers.get("content-length"), String(glbBytes.length));
  assert.deepEqual(Buffer.from(await glbRes.arrayBuffer()), glbBytes);

  const pngRes = await fetch(`${origin}${assetBase}/scenes/preview.png?v=1`);
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), pngBytes);

  const wavRes = await fetch(`${origin}${assetBase}/scenes/voice.wav`);
  assert.equal(wavRes.status, 200);
  assert.equal(wavRes.headers.get("content-type"), "audio/wav");
  assert.deepEqual(Buffer.from(await wavRes.arrayBuffer()), wavBytes);

  const unicodeRes = await fetch(`${origin}${assetBase}/scenes/${encodeURIComponent("模型 01.glb")}`);
  assert.equal(unicodeRes.status, 200);
  assert.deepEqual(Buffer.from(await unicodeRes.arrayBuffer()), glbBytes);

  const emptyRes = await fetch(`${origin}${assetBase}/scenes/empty.glb`);
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.headers.get("content-length"), "0");
  assert.equal((await emptyRes.arrayBuffer()).byteLength, 0);

  const emptyRangeRes = await fetch(`${origin}${assetBase}/scenes/empty.glb`, { headers: { Range: "bytes=0-0" } });
  assert.equal(emptyRangeRes.status, 416);
  assert.equal(emptyRangeRes.headers.get("content-range"), "bytes */0");

  const headRes = await fetch(`${origin}${assetBase}/scenes/hero.glb`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-type"), "model/gltf-binary");
  assert.equal(headRes.headers.get("content-length"), String(glbBytes.length));
  assert.equal(headRes.headers.get("accept-ranges"), "bytes");
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // 2. HTTP Range requests (206 Partial Content + 416 Range Not Satisfiable).
  const rangeRes = await fetch(`${origin}${assetBase}/scenes/hero.glb`, { headers: { Range: "bytes=0-15" } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-range"), `bytes 0-15/${glbBytes.length}`);
  assert.equal(rangeRes.headers.get("content-length"), "16");
  assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
  assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), glbBytes.subarray(0, 16));

  const suffixRange = await fetch(`${origin}${assetBase}/scenes/hero.glb`, { headers: { Range: "bytes=-10" } });
  assert.equal(suffixRange.status, 206);
  assert.equal(suffixRange.headers.get("content-range"), `bytes 118-127/${glbBytes.length}`);
  assert.deepEqual(Buffer.from(await suffixRange.arrayBuffer()), glbBytes.subarray(118));

  const openRange = await fetch(`${origin}${assetBase}/scenes/hero.glb`, { headers: { Range: "bytes=120-" } });
  assert.equal(openRange.status, 206);
  assert.equal(openRange.headers.get("content-range"), `bytes 120-127/${glbBytes.length}`);
  assert.deepEqual(Buffer.from(await openRange.arrayBuffer()), glbBytes.subarray(120));

  const headRange = await fetch(`${origin}${assetBase}/scenes/hero.glb`, { method: "HEAD", headers: { Range: "bytes=0-15" } });
  assert.equal(headRange.status, 206);
  assert.equal(headRange.headers.get("content-range"), `bytes 0-15/${glbBytes.length}`);
  assert.equal(headRange.headers.get("content-length"), "16");
  assert.equal((await headRange.arrayBuffer()).byteLength, 0);

  for (const invalidRange of ["bytes=128-200", "bytes=999-1000", "bytes=20-10", "bytes=0-1, 2-3", "items=0-5"]) {
    const res = await fetch(`${origin}${assetBase}/scenes/hero.glb`, { headers: { Range: invalidRange } });
    assert.equal(res.status, 416, invalidRange);
    assert.equal(res.headers.get("content-range"), `bytes */${glbBytes.length}`, invalidRange);
  }

  // 3. Security denials: wrong token, non-workspace plugin token, unknown session, missing file.
  const wrongTokenPrefix = stageCard.workspaceAssetPrefix!.replace(/\/([A-Za-z0-9_-]{32})\/workspace$/, "/" + "x".repeat(32) + "/workspace");
  assert.equal((await fetch(`${origin}${wrongTokenPrefix}/sess-1/scenes/hero.glb`)).status, 404);

  const nowsToken = /^\/hosted-plugins\/[^/]+\/([A-Za-z0-9_-]{32})\//.exec(nowsCard.documentUrl!)![1]!;
  assert.equal((await fetch(`${origin}/hosted-plugins/${encodeURIComponent(NOWS_ID)}/${nowsToken}/workspace/sess-1/scenes/hero.glb`)).status, 404);

  assert.equal((await fetch(`${origin}${stageCard.workspaceAssetPrefix!}/unknown-session/scenes/hero.glb`)).status, 404);
  assert.equal((await fetch(`${origin}${assetBase}/scenes/missing.glb`)).status, 404);

  // 4. Path traversal, encoded separators, hidden files, symlinks, hardlinks, disallowed extensions, oversized files.
  const deniedPaths = [
    `${assetBase}/../outside/escape.glb`,
    `${assetBase}/scenes/../../outside/escape.glb`,
    `${assetBase}/%2e%2e/outside/escape.glb`,
    `${assetBase}/%2e%2e%2foutside%2fescape.glb`,
    `${assetBase}/scenes%2fhero.glb`,
    `${assetBase}/scenes%5chero.glb`,
    `${assetBase}/scenes/hero.glb%00.png`,
    `${assetBase}/scenes/sym.glb`,
    `${assetBase}/scenes/symdir/escape.glb`,
    `${assetBase}/scenes/hardlink.glb`,
    `${assetBase}/.env`,
    `${assetBase}/scenes/.hidden.glb`,
    `${assetBase}/.git/secret.glb`,
    `${assetBase}/scenes/evil.js`,
    `${assetBase}/scenes/evil.html`,
    `${assetBase}/scenes/evil.svg`,
    `${assetBase}/scenes/too-big.glb`,
  ];
  for (const rawPath of deniedPaths) {
    const res = await rawHttpGet(origin, rawPath);
    assert.ok([400, 403, 404].includes(res.status), `expected 400/403/404 for ${rawPath}, got ${res.status}`);
    assert.ok(!res.body.includes(secretBytes), `must never leak secret bytes for ${rawPath}`);
    assert.ok(!res.body.includes("API_KEY"), `must never leak .env for ${rawPath}`);
    assert.ok(!res.body.includes("alert(1)"), `must never leak script bytes for ${rawPath}`);
    assert.ok(!res.body.includes(Buffer.alloc(16, 0x42)), `must never leak oversized bytes for ${rawPath}`);
  }

  // 5. Stale assetToken after disable & re-enable (generation rotation) must return 404.
  await integration.handlers.manage({ pluginId: STAGE_ID, operation: "disable" });
  assert.equal((await fetch(`${origin}${assetBase}/scenes/hero.glb`)).status, 404);

  const reenabled = await integration.handlers.manage({ pluginId: STAGE_ID, operation: "enable" }) as HostedPluginCatalog;
  const nextStageCard = reenabled.plugins.find(p => p.pluginId === STAGE_ID)!;
  assert.ok(nextStageCard.workspaceAssetPrefix);
  assert.notEqual(nextStageCard.workspaceAssetPrefix, stageCard.workspaceAssetPrefix, "assetToken rotates on new generation");
  assert.equal((await fetch(`${origin}${assetBase}/scenes/hero.glb`)).status, 404, "stale generation token rejected");
  const rotatedRes = await fetch(`${origin}${nextStageCard.workspaceAssetPrefix!}/sess-1/scenes/hero.glb`);
  assert.equal(rotatedRes.status, 200);
  assert.deepEqual(Buffer.from(await rotatedRes.arrayBuffer()), glbBytes);
});
