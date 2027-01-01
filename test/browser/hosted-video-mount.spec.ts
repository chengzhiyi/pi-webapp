import { test, expect, type Frame, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { HostedDevSources } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import type { HostedPluginPolicy } from "../../src/server/plugins/hosted/catalog/plugin-policies.ts";
import { HostedJobRunner } from "../../src/server/plugins/hosted/capabilities/jobs.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

// pi-video spike inside the REAL host client: the built App's HostedFrame mounts the plugin's workspace frame, which
// embeds the host's own OpenFilm Studio (a separate loopback origin) under the per-plugin `frame-src`. The person's
// edit is made from inside that nested Studio page, with Studio's own cookie, as its editor does. Control: the same
// plugin with the reviewed `browser.frames` removed is blocked by the hosted CSP.
// Needs a built plugin: PI_VIDEO_ROOT=<pi-extensions>/packages/video (with dist/); PI_OPENFILM_TARBALLS avoids the registry.
const source = process.env.PI_VIDEO_ROOT ?? new URL("../../../pi-extensions/packages/video", import.meta.url).pathname;
const VIDEO_ID = "@chengzhiyi/pi-video";
const TARBALLS = process.env.PI_OPENFILM_TARBALLS ?? "";
const SHOTS = process.env.PI_VIDEO_SHOTS ?? tmpdir();
const videoTest = existsSync(join(source, "dist", "frame.html")) ? test : (() => {}) as unknown as typeof test;
const TITLE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#0d1117;color:#fff;font-family:"PingFang SC","Noto Sans CJK SC",sans-serif}#t{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:140px;font-weight:700}</style></head>
<body><div id="t">你好，视频</div><script type="module">window.film={duration:3,ready:()=>document.fonts.ready,frame(t){document.getElementById("t").style.opacity=String(Math.min(1,t/0.6))}};</script></body></html>
`;
const FILM = `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=1280, height=720">\n</head>\n<body>\n<section>\n  <iframe id="title" src="title.html"></iframe>\n</section>\n</body>\n</html>\n`;

async function videoHost(page: Page, policies?: ReadonlyMap<string, HostedPluginPolicy>, { prewrite = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hosted-video-mount-")));
  const plugin = join(root, "video"), cwd = join(root, "workspace"), film = join(cwd, "videos", "hello");
  await cp(join(source, "package.json"), join(plugin, "package.json"));
  await cp(join(source, "dist"), join(plugin, "dist"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  // The agent's draft (written with its file tools before it opens the film).
  const writeDraft = async () => { await mkdir(film, { recursive: true }); await writeFile(join(film, "title.html"), TITLE); await writeFile(join(film, "film.html"), FILM); };
  if (prewrite) await writeDraft();
  const prior = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const workerEntry = join(root, "worker.mjs");
  await build({ entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname], outfile: workerEntry, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  const dev = new HostedDevSources({ env: { PI_WEBAPP_HOSTED_DEV_ROOTS: plugin }, configPath: join(root, "none.json") });
  const trusted = policies ?? DEFAULT_POLICIES;
  const jobs = new HostedJobRunner({ root: join(root, "hosted", "toolchains"), policy: id => trusted.get(id)?.jobs,
    ...(TARBALLS ? { tarball: async (pkg: { name: string; version: string }) => readFile(join(TARBALLS, `${pkg.name}-${pkg.version}.tgz`)) } : {}) });
  let bridge: Bridge | undefined, sessions!: WorkspaceSessions;
  const scope = (cwd: string, sessionId: string) => ({ cwd, sessionId, workspaceId: "workspace" });
  const integration = new HostedPluginIntegration({ root: join(root, "hosted"), workerEntry, hostVersion: "0.1.52", ownerId: "local-test-principal",
    // Installed from the dev root once; no dev watcher (its background update switch would race open panels).
    devArchives: dev.archives, devRoots: dev.roots, catalog: [...OFFICIAL_PLUGINS, ...dev.catalog],
    ...(policies ? { policies } : {}),
    capabilities: { secrets: { get: async () => null } as never, jobs },
    resolveSession: sessionId => { const retained = sessions?.hostedScope(sessionId); return retained ? scope(retained.cwd, sessionId) : null; },
    changed: () => bridge?.publish({ type: "hosted_plugins_changed" }),
    fetch: (async () => { throw new Error("no registry access in this test"); }) as typeof fetch,
  });
  sessions = new WorkspaceSessions(event => bridge?.publish(event), () => undefined, () => false, undefined, undefined, undefined, [], { adapter: integration.adapter, scope });
  await integration.start(); await sessions.open(cwd, "new");
  const retained = sessions.session!, sessionId = retained.sessionManager.getSessionId();
  const { host } = terminalHost(cwd); host.hosted = integration.handlers; host.snapshot = () => sessions.snapshot();
  host.plugins = () => sessions.catalog!.view();
  host.pluginAsset = path => sessions.catalog!.asset(path);
  host.workspaces = async () => ({ items: [{ id: "workspace", title: "Local workspace", path: cwd }], activeId: "workspace", sessions: [{ id: sessionId, workspaceId: "workspace", path: null, name: "Video test", modified: new Date().toISOString() }] });
  host.selectSession = async () => {};
  bridge = await startBridge(host, new URL("../../web/dist", import.meta.url).pathname, new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), { pluginSettingsFile: join(root, "plugins.json") });
  const address = new URL(bridge.url), headers = { Authorization: `Bearer ${address.hash.slice(1)}`, Origin: address.origin, "Content-Type": "application/json" };
  const manage = async (operation: string) => {
    const r = await fetch(`${address.origin}/api/hosted-plugins/manage`, { method: "POST", headers, body: JSON.stringify({ pluginId: VIDEO_ID, operation }) });
    expect(r.status, (await r.clone().text()).slice(0, 800)).toBe(200);
  };
  const model = retained.modelRuntime.getModels("openai")[0]!;
  await retained.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network"); await retained.setModel(model);
  let calls = 0;
  const agent = async (name: string, args: Record<string, unknown>) => {
    if (retained.getAllTools().find(t => t.name === name)?.exposure === "deferred" && !retained.getActiveToolNames().includes(name)) {
      integration.adapter.activatePluginTools(sessionId, VIDEO_ID);
    }
    const callId = `video-${++calls}`; let stage = 0;
    retained.agent.streamFunction = async m => {
      const first = stage++ === 0;
      const message: AssistantMessage = { role: "assistant", api: m.api, provider: m.provider, model: m.id, timestamp: Date.now(), content: first ? [{ type: "toolCall", id: callId, name, arguments: args as ToolCall["arguments"] }] : [{ type: "text", text: "Done" }], stopReason: first ? "toolUse" : "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = createAssistantMessageEventStream(); stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message }); stream.end(message); return stream;
    };
    await retained.prompt(`video step ${callId}`);
    const result = retained.messages.find(message => message.role === "toolResult" && message.toolCallId === callId);
    expect(result?.role === "toolResult" && !result.isError, JSON.stringify(result).slice(0, 600)).toBeTruthy();
    return ((result as { content: { type: string; text?: string }[] }).content.find(c => c.type === "text"))!.text!;
  };
  const errors: string[] = [], remote: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => { const u = request.url(); if (/^https?:/.test(u) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u)) remote.push(u); });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.addInitScript(() => { localStorage.setItem("pi-web-locale", "en"); localStorage.setItem("pi-web-theme", "light"); });
  const close = async () => {
    try { await integration.shutdown(); } finally {
      await bridge!.close(); await sessions.dispose();
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  };
  const views = () => [...((integration as any).views.get(VIDEO_ID)?.views.values() ?? [])].map((v: any) => ({ kind: v.kind as string, initialized: v.initialized as boolean, busy: v.busy as boolean }));
  return { bridge, manage, agent, errors, remote, close, film, jobs, views, writeDraft };
}
const openPanel = async (page: Page) => {
  const expand = page.getByRole("button", { name: "Open right sidebar" });
  if (await expand.isVisible()) await expand.click();
  await page.getByRole("button", { name: "Video", exact: true }).click();
  const handle = await page.locator('iframe[title="Video workspace"]').elementHandle({ timeout: 20_000 });
  return (await handle!.contentFrame())!;
};
const studioFrame = async (workspace: Frame) => {
  const handle = await workspace.locator("#studio").elementHandle({ timeout: 20_000 });
  return (await handle!.contentFrame())!;
};

videoTest("video in the real host: install from the panel, Studio embedded under the per-plugin frame-src, a person's edit from inside it reaches film.html and survives the agent", async ({ page }) => {
  test.setTimeout(240_000);
  const h = await videoHost(page, undefined, { prewrite: false });
  try {
    await h.manage("install"); await h.manage("enable");

    // The person opens the panel first, on a fresh host: OpenFilm is not installed yet.
    await page.goto(h.bridge.url);
    let workspace = await openPanel(page);
    await expect(workspace.getByRole("button", { name: "Install" })).toBeVisible({ timeout: 20_000 });
    // The document was served before Studio ever ran, yet its CSP already names Studio's kept port.
    const origin = h.jobs.frameOrigins(VIDEO_ID)[0]!;
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // The plugin iframe delegates exactly the reviewed features.
    expect(await page.locator('iframe[title="Video workspace"]').getAttribute("allow")).toBe("microphone; clipboard-write; fullscreen");
    await workspace.getByRole("button", { name: "Install" }).click();

    // Home with no film yet: what it is, a new film by hand, and requests for the agent.
    await expect(workspace.getByRole("heading", { name: "Workspace films" })).toBeVisible({ timeout: 120_000 });
    await expect(workspace.locator('#film-count')).toHaveText('0');
    await expect(workspace.locator('.grid .film').first()).toHaveAttribute('id', 'new');
    await expect(workspace.locator(".starter")).toHaveCount(3);
    await expect(workspace.locator(".starter").first()).toContainText("Product launch");
    await page.screenshot({ path: join(SHOTS, "video-home-empty.png") });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const composer = page.getByRole('region', { name: 'Ask Pi' });
    const editor = composer.getByRole('textbox', { name: 'Send a message to the current Pi session' });
    const sends: string[] = [];
    page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/message') sends.push(request.url()); });
    await editor.fill('Keep my draft.');
    await composer.getByRole('button', { name: 'Collapse composer' }).click();
    await workspace.getByRole('button', { name: 'Vertical short' }).click();
    await expect(editor).toContainText('Make a 10-second vertical (9:16)');
    await expect(editor).toContainText('Keep my draft.');
    await expect(editor).toBeFocused();
    await workspace.getByRole('button', { name: 'Product launch' }).click();
    await expect(editor).toContainText('Make a 15-second product launch video');
    await expect(editor).not.toContainText('Make a 10-second vertical (9:16)');
    expect(sends).toEqual([]);
    expect(await readdir(join(h.film, '..')).catch(() => [])).toEqual([]);
    await workspace.getByRole("button", { name: /^New film/ }).click();
    await expect(workspace.locator('dialog')).toHaveCount(0);
    const made = await studioFrame(workspace);
    await expect(made.getByText(/Untitled [\da-f]{8}/).first()).toBeVisible({ timeout: 60_000 });
    const created = (await readdir(join(h.film, '..'))).find(name => /^Untitled [\da-f]{8}$/.test(name));
    expect(created).toBeDefined();
    expect(await readFile(join(h.film, '..', created!, 'film.html'), 'utf8')).toContain('<body>');
    await expect(workspace.locator('header')).toBeHidden();
    expect(await workspace.locator('#studio').evaluate(node => node.getBoundingClientRect().top)).toBe(0);
    await page.locator('[role="tab"]').filter({ hasText: 'Video' }).getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('iframe[title="Video workspace"]')).toHaveCount(0);
    workspace = await openPanel(page);
    await expect(workspace.locator('#film-count')).toHaveText('1', { timeout: 10_000 });
    await expect(workspace.locator('.grid .film').first()).toHaveAttribute('id', 'new');
    await expect(workspace.locator(".film", { hasText: "This chat" })).toContainText("Untitled");
    await expect(workspace.locator(".film", { hasText: "This chat" })).toContainText("Empty");

    // The agent writes a draft and opens it in this chat: the panel (polling) switches to it, in the same document.
    await h.writeDraft();
    await expect(workspace.locator('#film-count')).toHaveText('2', { timeout: 10_000 });
    await page.screenshot({ path: join(SHOTS, "video-home-films.png") });
    const opened = await h.agent("video_open", { folder: "videos/hello" });
    expect(opened).toContain("Opened videos/hello in Studio");
    expect(h.jobs.frameOrigins(VIDEO_ID)[0]).toBe(origin);
    const t0 = Date.now();
    const studio = await studioFrame(workspace);
    // Studio's editor boots inside the plugin frame: its timeline shows the agent's clip.
    await expect(studio.getByText("title", { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    const studioMs = Date.now() - t0;
    expect(await workspace.evaluate(() => (globalThis as any).__video.violations)).toEqual([]);
    expect(new URL(studio.url()).origin).toBe(origin);
    const initialStudioUrl = studio.url();
    const panelBackground = () => workspace.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const hostBackground = () => page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.backgroundColor = 'var(--dsw-alias-bg-layer-1)';
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    await expect.poll(panelBackground).toBe(await hostBackground());
    await expect(studio.locator('html')).toHaveAttribute('data-theme', 'light');
    const appearance = async (locale: 'zh' | 'en', theme: 'light' | 'dark') => page.evaluate(({ locale, theme }) => {
      for (const [key, value] of [['pi-web-locale', locale], ['pi-web-theme', theme]]) {
        localStorage.setItem(key, value!);
        window.dispatchEvent(new StorageEvent('storage', { key }));
      }
    }, { locale, theme });
    await appearance('zh', 'dark');
    await expect(workspace.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect.poll(panelBackground).toBe(await hostBackground());
    await expect(studio.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(studio.locator('html')).toHaveAttribute('lang', 'zh-CN');
    expect(studio.url()).toBe(initialStudioUrl);
    await appearance('en', 'light');
    await expect(studio.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(studio.locator('html')).toHaveAttribute('lang', 'en');
    // Delegation reaches the nested Studio (voice-over, copy, full screen).
    expect(await studio.evaluate(() => ["microphone", "clipboard-write", "fullscreen"].map(f => (document as any).featurePolicy?.allowsFeature(f)))).toEqual([true, true, true]);

    // The person's edit, from inside the nested Studio page, with Studio's own cookie (no key header): the editor's path.
    const project = new URL(studio.url()).pathname.split("/").pop();
    const edit = await studio.evaluate(async ({ project }) => {
      const r = await fetch(`/api/projects/${project}/edit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ base: null, ops: [{ op: "set", clip: "title", field: "overrides", value: [{ at: "#t", text: "你好，世界" }] }] }) });
      return { status: r.status, body: (await r.text()).slice(0, 300) };
    }, { project });
    expect(edit.status, edit.body).toBe(200);
    await expect.poll(async () => readFile(join(h.film, "film.html"), "utf8"), { timeout: 10_000 }).toContain("你好，世界");
    // Studio's preview inside the nested frame shows the person's text (its film origin, a third frame level).
    await expect.poll(async () => {
      for (const f of page.frames()) { try { if (await f.evaluate(() => document.body?.innerText?.includes("你好，世界"))) return true; } catch { /* cross-origin frame not ready */ } }
      return false;
    }, { timeout: 20_000 }).toBe(true);

    // The agent rewrites film.html from its old copy while the panel is open: Studio (watching, as the page is open) merges.
    await writeFile(join(h.film, "film.html"), FILM.replace('<iframe id="title" src="title.html"></iframe>', '<iframe id="title" src="title.html"></iframe>\n  <iframe id="end" src="title.html#t=0,1" at="3"></iframe>'));
    await expect.poll(async () => readFile(join(h.film, "film.html"), "utf8"), { timeout: 10_000 }).toMatch(/你好，世界[\s\S]*id="end"|id="end"[\s\S]*你好，世界/);
    const look = await h.agent("video_look", { folder: "videos/hello" });
    expect(look).toContain("while you worked");
    await page.screenshot({ path: process.env.PI_VIDEO_SHOT ?? join(tmpdir(), "spike-video-embedded.png") });
    expect(h.errors).toEqual([]);
    console.log(JSON.stringify({ studioMs, remote: [...new Set(h.remote.map(u => new URL(u).origin))] }));
  } finally { await h.close(); }
});

videoTest("control: without the reviewed browser.frames the hosted CSP blocks the nested Studio", async ({ page }) => {
  test.setTimeout(180_000);
  const policies = new Map(DEFAULT_POLICIES);
  policies.set(VIDEO_ID, { ...DEFAULT_POLICIES.get(VIDEO_ID)!, browser: {} });
  const h = await videoHost(page, policies);
  try {
    await h.manage("install"); await h.manage("enable");
    await h.agent("video_open", { folder: "videos/hello" });
    await page.goto(h.bridge.url);
    const workspace = await openPanel(page);
    expect(await page.locator('iframe[title="Video workspace"]').getAttribute("allow"), "no reviewed allow, no delegation").toBe(null);
    await expect.poll(async () => workspace.evaluate(() => (globalThis as any).__video?.violations.length ?? 0), { timeout: 20_000 }).toBeGreaterThan(0);
    const violations = await workspace.evaluate(() => (globalThis as any).__video.violations);
    expect(violations[0].directive).toBe("frame-src");
    await expect.poll(() => h.views().filter(v => v.kind === "workspace").every(v => v.initialized && !v.busy), { timeout: 10_000 }).toBe(true);
    const nested = await (await workspace.locator("#studio").elementHandle())!.contentFrame();
    expect(nested?.url().startsWith("http://127.0.0.1:") ?? false, "Studio did not load").toBe(false);
  } finally { await h.close(); }
});
