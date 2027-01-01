/** Rebuild web assets first, then run with downloaded official plugins in /tmp/pi-capture-plugins:
 *   PI_WEB_TEST_CHROME=true node --experimental-strip-types scripts/docs/capture-plugins.ts
 * Captures real fullscreen plugin + floating chat screenshots (Excalidraw, OpenPencil, Video)
 * using HostedPluginIntegration with deterministic scripted turns (no external model calls).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium, expect, type Page } from "@playwright/test";
import { build } from "esbuild";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { HostedDevSources } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { HostedJobRunner } from "../../src/server/plugins/hosted/capabilities/jobs.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { terminalHost } from "../../test/helpers/terminal-host.ts";

type Locale = "en" | "zh";

const pluginCache = "/tmp/pi-capture-plugins";
const toolchainCache = "/tmp/pi-capture-toolchains";
const docsImagesRoot = fileURLToPath(new URL("../../website/public/images/", import.meta.url));
const readmeRoot = fileURLToPath(new URL("../../assets/readme/", import.meta.url));
const webDist = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const workerSrc = fileURLToPath(new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url));

function excalidrawElements(locale: Locale): Record<string, unknown>[] {
  const zh = locale === "zh";
  const box = (id: string, x: number, y: number, w: number, h: number, bg: string, stroke: string, extra: Record<string, unknown> = {}) => ({
    type: "rectangle", id, x, y, width: w, height: h, backgroundColor: bg, strokeColor: stroke,
    fillStyle: "solid", strokeWidth: 2, roundness: { type: 3 }, roughness: 1, ...extra,
  });
  const label = (id: string, x: number, y: number, w: number, h: number, text: string, fontSize: number, color: string) => ({
    type: "text", id, x, y, width: w, height: h, text, fontSize, strokeColor: color,
  });
  const arrow = (id: string, x: number, y: number, points: [number, number][], stroke = "#475569") => ({
    type: "arrow", id, x, y, points, endArrowhead: "arrow", strokeColor: stroke, strokeWidth: 2, roughness: 1,
  });

  return [
    label("hdr", 40, 18, 720, 36, zh ? "Pi 本地工作台架构 · 多端与托管插件协同" : "Pi Local Workbench Architecture", 26, "#0f172a"),
    label("sub", 40, 56, 680, 24, zh ? "前端工作台 · 本地宿主 · 托管插件" : "Shared React UI · Local Host · Hosted Plugins", 15, "#64748b"),

    box("z1", 40, 102, 240, 360, "#f8fafc", "#94a3b8", { strokeStyle: "dashed" }),
    label("z1t", 58, 116, 200, 22, zh ? "前端工作台入口" : "Client Surfaces", 15, "#475569"),
    box("c1", 62, 154, 196, 74, "#e0f2fe", "#0284c7"),
    label("c1t", 78, 169, 164, 24, zh ? "Web 浏览器端" : "Web Browser", 18, "#0c4a6e"),
    label("c1s", 78, 197, 164, 18, "React + CodeMirror + xterm", 12, "#0369a1"),
    box("c2", 62, 250, 196, 74, "#e0e7ff", "#4f46e5"),
    label("c2t", 78, 265, 164, 24, zh ? "Electron 桌面端" : "Desktop Shell", 18, "#312e81"),
    label("c2s", 78, 293, 164, 18, zh ? "原生菜单 · 多标签网页预览" : "Native Menu · Web Preview", 12, "#4338ca"),
    box("c3", 62, 346, 196, 74, "#f1f5f9", "#475569"),
    label("c3t", 78, 361, 164, 24, zh ? "Pi 终端 /web" : "Pi CLI /web", 18, "#1e293b"),
    label("c3s", 78, 389, 164, 18, zh ? "共享会话 · /tree 分支" : "Shared Session · /tree", 12, "#475569"),

    box("z2", 360, 102, 298, 360, "#eef2ff", "#6366f1", { strokeStyle: "dashed" }),
    label("z2t", 378, 116, 260, 22, zh ? "本地 Node 宿主" : "Local Host (127.0.0.1)", 14, "#3730a3"),
    box("h1", 382, 154, 254, 82, "#ffffff", "#4f46e5"),
    label("h1t", 396, 169, 226, 24, zh ? "HTTP + NDJSON 桥接" : "HTTP + NDJSON Bridge", 15, "#1e1b4b"),
    label("h1s", 396, 198, 226, 18, zh ? "访问令牌校验 · 来源隔离" : "Token Auth · Origin Guard", 12, "#4338ca"),
    box("h2", 382, 254, 254, 82, "#ffffff", "#7c3aed"),
    label("h2t", 396, 269, 226, 24, zh ? "会话与任务编排" : "Session Manager", 16, "#3b0764"),
    label("h2s", 396, 298, 226, 18, zh ? "后台并发 · 子任务 · 队列" : "Parallel Chats · Subagents", 12, "#6d28d9"),
    box("h3", 382, 354, 254, 82, "#fef3c7", "#d97706"),
    label("h3t", 396, 369, 226, 24, zh ? "Pi Agent 引擎" : "Pi Coding Agent", 16, "#78350f"),
    label("h3s", 396, 398, 226, 18, zh ? "工具执行 · 技能 · 扩展" : "Tools · Skills · Extensions", 12, "#92400e"),

    box("z3", 718, 102, 304, 360, "#ecfdf5", "#10b981", { strokeStyle: "dashed" }),
    label("z3t", 736, 116, 268, 22, zh ? "内置工作区 & 托管插件" : "Workspace & Hosted Plugins", 14, "#065f46"),
    box("p1", 738, 150, 264, 62, "#ffffff", "#059669"),
    label("p1t", 752, 162, 236, 22, zh ? "文件 / 终端 / Git" : "Files / Terminal / Git", 15, "#064e3b"),
    label("p1s", 752, 186, 236, 16, zh ? "CodeMirror · PTY · 差异提交" : "CodeMirror · PTY · Diff & Commit", 12, "#047857"),
    box("p2", 738, 224, 264, 62, "#f5f3ff", "#7c3aed"),
    label("p2t", 752, 236, 236, 22, "Excalidraw & OpenPencil", 15, "#4c1d95"),
    label("p2s", 752, 260, 236, 16, zh ? "手绘架构图 · .fig UI 设计" : "Diagrams · .fig UI Design", 12, "#6d28d9"),
    box("p3", 738, 298, 264, 62, "#fff7ed", "#ea580c"),
    label("p3t", 752, 310, 236, 22, "Video (OpenFilm Studio)", 15, "#7c2d12"),
    label("p3s", 752, 334, 236, 16, zh ? "HTML 视频 · Studio 协同渲染" : "HTML Film · Studio + 4K Render", 12, "#c2410c"),
    box("p4", 738, 372, 264, 66, "#eff6ff", "#2563eb"),
    label("p4t", 752, 384, 236, 22, zh ? "模型提供方 (HTTPS)" : "Model Providers (HTTPS)", 15, "#1e3a8a"),
    label("p4s", 752, 409, 236, 16, zh ? "Anthropic · OpenAI · 本地端点" : "Anthropic · OpenAI · Local API", 12, "#1d4ed8"),

    arrow("a1", 286, 195, [[0, 0], [66, 0]], "#4f46e5"),
    arrow("a2", 286, 295, [[0, 0], [66, 0]], "#4f46e5"),
    arrow("a3", 664, 195, [[0, 0], [46, 0]], "#059669"),
    arrow("a4", 664, 295, [[0, 0], [46, 0]], "#7c3aed"),
    arrow("a5", 664, 395, [[0, 0], [46, 0]], "#2563eb"),
  ];
}

const font = (size: number, style: "Regular" | "Medium" | "Bold" = "Regular") => ({ family: "Inter", style, size });
const pText = (ref: string, parent: string, content: string, size: number, color: string, style?: "Regular" | "Medium" | "Bold", extra: Record<string, unknown> = {}) =>
  ({ op: "create", ref, parent, type: "TEXT", props: { name: content.slice(0, 40), ...extra, text: { content, font: font(size, style), color } } });
const pField = (ref: string, parent: string, label: string, value: string) => [
  { op: "create", ref: `${ref}Group`, parent, type: "FRAME", props: { name: `${label} field`, sizingH: "FILL", layout: { mode: "VERTICAL", gap: 8 } } },
  pText(`${ref}Label`, `${ref}Group`, label, 14, "#374151", "Medium"),
  { op: "create", ref, parent: `${ref}Group`, type: "FRAME", props: { name: `${label} input`, sizingH: "FILL", fill: "#F9FAFB", radius: 12, stroke: { color: "#E5E7EB", weight: 1, align: "INSIDE" }, layout: { mode: "HORIZONTAL", align: "CENTER", padding: { top: 14, right: 16, bottom: 14, left: 16 } } } },
  pText(`${ref}Value`, ref, value, 16, "#6B7280"),
];
const pStat = (ref: string, parent: string, label: string, value: string, delta: string) => [
  { op: "create", ref, parent, type: "FRAME", props: { name: label, sizingH: "FILL", fill: "#FFFFFF", radius: 16, stroke: { color: "#E5E7EB", weight: 1, align: "INSIDE" }, layout: { mode: "VERTICAL", gap: 6, padding: { top: 16, right: 16, bottom: 16, left: 16 } } } },
  pText(`${ref}L`, ref, label, 13, "#6B7280", "Medium"),
  pText(`${ref}V`, ref, value, 24, "#111827", "Bold"),
  pText(`${ref}D`, ref, delta, 13, "#059669", "Medium"),
];
const pRow = (ref: string, parent: string, title: string, meta: string, amount: string, dot: string) => [
  { op: "create", ref, parent, type: "FRAME", props: { name: title, sizingH: "FILL", layout: { mode: "HORIZONTAL", gap: 12, align: "CENTER", padding: { top: 12, bottom: 12 } } } },
  { op: "create", ref: `${ref}Dot`, parent: ref, type: "ELLIPSE", props: { name: "Icon", width: 40, height: 40, fill: dot } },
  { op: "create", ref: `${ref}Text`, parent: ref, type: "FRAME", props: { name: "Text", sizingH: "FILL", layout: { mode: "VERTICAL", gap: 2 } } },
  pText(`${ref}T`, `${ref}Text`, title, 15, "#111827", "Medium"),
  pText(`${ref}M`, `${ref}Text`, meta, 13, "#6B7280"),
  pText(`${ref}A`, ref, amount, 15, "#111827", "Bold"),
];

const PENCIL_OPS = [
  { op: "create", ref: "$signin", parent: "$page", type: "FRAME", props: { name: "Sign in", x: 0, y: 0, width: 390, height: 844, fill: "#FFFFFF", radius: 36, layout: { mode: "VERTICAL", gap: 24, padding: { top: 88, right: 24, bottom: 32, left: 24 } } } },
  { op: "create", ref: "$logo", parent: "$signin", type: "RECTANGLE", props: { name: "Logo", width: 48, height: 48, radius: 14, fill: "#4F46E5" } },
  { op: "create", ref: "$heading", parent: "$signin", type: "FRAME", props: { name: "Heading", sizingH: "FILL", layout: { mode: "VERTICAL", gap: 8 } } },
  pText("$h1", "$heading", "Welcome back", 30, "#111827", "Bold"),
  pText("$h2", "$heading", "Sign in to keep your workspaces in sync.", 16, "#6B7280"),
  ...pField("$email", "$signin", "Email", "ada@acme.dev"),
  ...pField("$password", "$signin", "Password", "••••••••••••"),
  pText("$forgot", "$signin", "Forgot password?", 14, "#4F46E5", "Medium"),
  { op: "create", ref: "$cta", parent: "$signin", type: "FRAME", props: { name: "Primary button", sizingH: "FILL", fill: "#4F46E5", radius: 12, layout: { mode: "HORIZONTAL", justify: "CENTER", align: "CENTER", padding: { top: 16, bottom: 16 } } } },
  pText("$ctaText", "$cta", "Sign in", 16, "#FFFFFF", "Bold"),
  pText("$signup", "$signin", "New here? Create an account", 14, "#6B7280"),

  { op: "create", ref: "$home", parent: "$page", type: "FRAME", props: { name: "Dashboard", x: 450, y: 0, width: 390, height: 844, fill: "#F3F4F6", radius: 36, layout: { mode: "VERTICAL", gap: 18, padding: { top: 56, right: 20, bottom: 32, left: 20 } } } },
  pText("$hello", "$home", "Good morning, Ada", 24, "#111827", "Bold"),
  { op: "create", ref: "$card", parent: "$home", type: "FRAME", props: { name: "Balance card", sizingH: "FILL", fill: "#1E1B4B", radius: 20, layout: { mode: "VERTICAL", gap: 10, padding: { top: 20, right: 20, bottom: 20, left: 20 } } } },
  pText("$cardLbl", "$card", "Total liquidity · USD", 13, "#C7D2FE", "Medium"),
  pText("$cardVal", "$card", "$24,860.40", 30, "#FFFFFF", "Bold"),
  pText("$cardSub", "$card", "↑ 14.2% vs last month", 13, "#6EE7B7", "Medium"),
  { op: "create", ref: "$stats", parent: "$home", type: "FRAME", props: { name: "Stats", sizingH: "FILL", layout: { mode: "HORIZONTAL", gap: 12 } } },
  ...pStat("$s1", "$stats", "Checking", "$4,280", "+12%"),
  ...pStat("$s2", "$stats", "Savings", "$20,580", "+$840"),
  { op: "create", ref: "$list", parent: "$home", type: "FRAME", props: { name: "Recent activity", sizingH: "FILL", fill: "#FFFFFF", radius: 16, layout: { mode: "VERTICAL", gap: 0, padding: { top: 16, right: 16, bottom: 8, left: 16 } } } },
  pText("$listTitle", "$list", "Recent activity", 16, "#111827", "Bold"),
  ...pRow("$r1", "$list", "Design review", "Today · Studio", "−$48", "#E0E7FF"),
  ...pRow("$r2", "$list", "Client payment", "Yesterday · #104", "+$2,400", "#D1FAE5"),
  ...pRow("$r3", "$list", "Cloud hosting", "Mon · Monthly", "−$24", "#FEF3C7"),

  { op: "create", ref: "$limits", parent: "$page", type: "FRAME", props: { name: "Card controls", x: 900, y: 0, width: 390, height: 844, fill: "#FFFFFF", radius: 36, layout: { mode: "VERTICAL", gap: 20, padding: { top: 56, right: 20, bottom: 32, left: 20 } } } },
  pText("$limTitle", "$limits", "Card controls", 24, "#111827", "Bold"),
  pText("$limSub", "$limits", "Virtual card •• 4829 · Active", 14, "#6B7280"),
  { op: "create", ref: "$limBox", parent: "$limits", type: "FRAME", props: { name: "Monthly spend", sizingH: "FILL", fill: "#F9FAFB", radius: 16, stroke: { color: "#E5E7EB", weight: 1, align: "INSIDE" }, layout: { mode: "VERTICAL", gap: 12, padding: { top: 18, right: 18, bottom: 18, left: 18 } } } },
  pText("$limBoxT", "$limBox", "Monthly spend limit", 14, "#374151", "Medium"),
  pText("$limBoxV", "$limBox", "$1,420 / $3,000", 22, "#111827", "Bold"),
  { op: "create", ref: "$barTrack", parent: "$limBox", type: "FRAME", props: { name: "Progress track", sizingH: "FILL", height: 10, fill: "#E5E7EB", radius: 999, layout: { mode: "HORIZONTAL", padding: { top: 0, right: 0, bottom: 0, left: 0 } } } },
  { op: "create", ref: "$barFill", parent: "$barTrack", type: "RECTANGLE", props: { name: "Progress fill", width: 158, height: 10, fill: "#4F46E5", radius: 999 } },
  ...pRow("$c1", "$limits", "Online payments", "Enabled · 3D Secure", "On", "#E0E7FF"),
  ...pRow("$c2", "$limits", "International", "Zero FX markup", "On", "#D1FAE5"),
  ...pRow("$c3", "$limits", "ATM withdrawals", "Limit $500 / day", "Off", "#F3F4F6"),
];

const VIDEO_SCENE_1 = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Inter",sans-serif;background:radial-gradient(circle at 20% 20%,#3b82f633,transparent 48%),radial-gradient(circle at 82% 75%,#8b5cf640,transparent 52%),#090d1a;color:#f8fafc}
.wrap{height:100%;display:flex;flex-direction:column;justify-content:center;padding:84px 96px;box-sizing:border-box;gap:28px}
.pill{display:inline-flex;align-items:center;gap:10px;width:fit-content;padding:10px 18px;border-radius:999px;background:rgba(99,102,241,.18);border:1px solid rgba(165,180,252,.35);font-size:22px;color:#c7d2fe}
.dot{width:10px;height:10px;border-radius:50%;background:#38bdf8}
h1{margin:0;font-size:78px;line-height:1.06;letter-spacing:-0.03em;max-width:960px}
p{margin:0;font-size:30px;line-height:1.45;color:#cbd5e1;max-width:860px}
.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:24px;margin-top:14px}
.card{padding:24px 26px;border-radius:20px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12)}
.card b{display:block;font-size:24px;margin-bottom:8px;color:#fff}
.card span{font-size:19px;color:#94a3b8}
</style></head><body><div class="wrap">
<div class="pill"><span class="dot"></span>pi-webapp · Local Agent Workbench</div>
<h1>Chat, code, design & video in one workspace.</h1>
<p>Pi operates files, terminals, Excalidraw, OpenPencil, and OpenFilm Studio right alongside you.</p>
<div class="cards">
  <div class="card"><b>Code & Git</b><span>CodeMirror, PTY & diffs</span></div>
  <div class="card"><b>Diagrams & UI</b><span>Excalidraw & OpenPencil</span></div>
  <div class="card"><b>OpenFilm Studio</b><span>HTML motion & 4K render</span></div>
</div></div>
<script type="module">
window.film = { duration: 4, ready: () => document.fonts.ready, frame(t) {
  const k = Math.min(1, Math.max(0, t / 0.8));
  document.querySelector('h1').style.opacity = String(0.3 + 0.7 * k);
} };
</script></body></html>`;

const VIDEO_SCENE_2 = `<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;display:grid;place-items:center;background:#0f172a;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Inter",sans-serif}
h2{font-size:64px;letter-spacing:-0.02em}
</style></head><body><h2>npx pi-webapp</h2>
<script type="module">window.film={duration:2,ready:()=>document.fonts.ready,frame(){}};</script>
</body></html>`;

const VIDEO_FILM = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=1280, height=720"></head>
<body>
<section>
  <iframe id="outro" src="outro.html"></iframe>
  <iframe id="hero" src="hero.html"></iframe>
</section>
</body>
</html>
`;

async function bootPluginHost(
  pluginId: string,
  pluginSourceDir: string,
  sessionName: string,
  options: { withJobs?: boolean; seedWorkspace?: (cwd: string) => Promise<void> } = {},
) {
  const root = await mkdtemp(join(tmpdir(), `pi-capture-${pluginId.split("/").pop()}-`));
  const plugin = join(root, "plugin");
  const cwd = join(root, "workspace");
  await cp(join(pluginSourceDir, "package.json"), join(plugin, "package.json"));
  await cp(join(pluginSourceDir, "dist"), join(plugin, "dist"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  await options.seedWorkspace?.(cwd);
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const workerEntry = join(root, "worker.mjs");
  await build({ entryPoints: [workerSrc], outfile: workerEntry, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  const dev = new HostedDevSources({ env: { PI_WEBAPP_HOSTED_DEV_ROOTS: plugin }, configPath: join(root, "none.json") });
  const statusPath = join(root, "hosted-dev-status.json");
  let bridge: Bridge | undefined;
  let sessions!: WorkspaceSessions;
  const scope = (dir: string, sid: string) => ({ cwd: dir, sessionId: sid, workspaceId: "workspace" });
  const jobs = options.withJobs
    ? new HostedJobRunner({
        root: toolchainCache,
        policy: id => DEFAULT_POLICIES.get(id)?.jobs,
        searchPath: ["/opt/homebrew/bin", "/usr/local/bin"],
      })
    : undefined;
  const pencilBasePolicy = DEFAULT_POLICIES.get("@chengzhiyi/pi-pencil")!;
  const capturePolicies = new Map(DEFAULT_POLICIES);
  capturePolicies.set("@chengzhiyi/pi-pencil", {
    ...pencilBasePolicy,
    tools: {
      pencil_read_me: "reference",
      pencil_status: "status",
      pencil_inspect: "inspect",
      pencil_render: "render",
      pencil_propose_changes: "propose",
    },
  });
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    workerEntry,
    hostVersion: "0.1.58",
    ownerId: "local-test-principal",
    dev,
    devStatusPath: statusPath,
    devPollMs: 100,
    devArchives: dev.archives,
    devRoots: dev.roots,
    catalog: [...OFFICIAL_PLUGINS, ...dev.catalog],
    policies: capturePolicies,
    ...(jobs ? { capabilities: { secrets: { get: async () => null } as never, jobs } } : {}),
    resolveSession: sid => {
      const retained = sessions?.hostedScope(sid);
      return retained ? scope(retained.cwd, sid) : null;
    },
    changed: () => bridge?.publish({ type: "hosted_plugins_changed" }),
    fetch: (async () => { throw new Error("no registry access during capture"); }) as typeof fetch,
  });
  sessions = new WorkspaceSessions(
    event => bridge?.publish(event),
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
  const retained = sessions.session!;
  const sessionId = retained.sessionManager.getSessionId();
  const { host } = terminalHost(cwd);
  host.hosted = integration.handlers;
  host.snapshot = () => sessions.snapshot();
  host.plugins = () => sessions.catalog!.view();
  host.pluginAsset = path => sessions.catalog!.asset(path);
  host.workspaces = async () => ({
    items: [{ id: "workspace", title: "pi-workspace", path: cwd }],
    activeId: "workspace",
    sessions: [{ id: sessionId, workspaceId: "workspace", path: null, name: sessionName, modified: new Date().toISOString() }],
  });
  host.selectSession = async () => {};
  bridge = await startBridge(host, webDist, new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), {
    pluginSettingsFile: join(root, "plugins.json"),
  });
  const address = new URL(bridge.url);
  const headers = { Authorization: `Bearer ${address.hash.slice(1)}`, Origin: address.origin, "Content-Type": "application/json" };
  const manage = async (operation: string) => {
    const r = await fetch(`${address.origin}/api/hosted-plugins/manage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pluginId, operation }),
    });
    assert.equal(r.status, 200, await r.text());
  };
  const model = retained.modelRuntime.getModels("openai")[0]!;
  await retained.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
  await retained.setModel(model);
  let calls = 0;
  const agent = async (name: string, args: Record<string, unknown>, text: { prompt: string; reply: string }) => {
    const callId = `cap-${++calls}`;
    let stage = 0;
    retained.agent.streamFunction = async m => {
      const first = stage++ === 0;
      const message: AssistantMessage = {
        role: "assistant",
        api: m.api,
        provider: m.provider,
        model: m.id,
        timestamp: Date.now(),
        content: first ? [{ type: "toolCall", id: callId, name, arguments: args as ToolCall["arguments"] }] : [{ type: "text", text: text.reply }],
        stopReason: first ? "toolUse" : "stop",
        usage: { input: 680, output: 190, cacheRead: 240, cacheWrite: 0, totalTokens: 1110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
      stream.end(message);
      return stream;
    };
    await retained.prompt(text.prompt);
    const result = retained.messages.find(message => message.role === "toolResult" && message.toolCallId === callId);
    assert.ok(result?.role === "toolResult" && !result.isError, JSON.stringify(result).slice(0, 600));
  };
  const replyOnly = async (prompt: string, reply: string) => {
    retained.agent.streamFunction = async m => {
      const message: AssistantMessage = {
        role: "assistant",
        api: m.api,
        provider: m.provider,
        model: m.id,
        timestamp: Date.now(),
        content: [{ type: "text", text: reply }],
        stopReason: "stop",
        usage: { input: 420, output: 95, cacheRead: 120, cacheWrite: 0, totalTokens: 635, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    };
    await retained.prompt(prompt);
  };
  const close = async () => {
    try {
      await integration.shutdown();
    } finally {
      await bridge!.close();
      await sessions.dispose();
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  };
  return { bridge, manage, agent, replyOnly, close };
}

async function shot(page: Page, path: string) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path, animations: "disabled" });
  console.log(`Captured ${path}`);
}

async function openFloatingTranscript(page: Page, locale: Locale, draft?: string) {
  const floating = page.locator("[data-floating-composer]");
  await expect(floating).toHaveAttribute("data-floating-composer", "expanded");
  const showChat = floating.getByRole("button", { name: locale === "zh" ? "展开对话" : "Show conversation", exact: true });
  await showChat.click();
  await expect(floating.locator("[data-floating-transcript]")).toBeVisible();
  if (draft) {
    const editor = floating.getByRole("textbox");
    await editor.click();
    await editor.fill(draft);
  }
}

async function captureExcalidraw(browser: Awaited<ReturnType<typeof chromium.launch>>, locale: Locale) {
  const zh = locale === "zh";
  const outDir = zh ? join(docsImagesRoot, "zh") : docsImagesRoot;
  await mkdir(outDir, { recursive: true });
  const h = await bootPluginHost(
    "@chengzhiyi/pi-excalidraw",
    join(pluginCache, "excalidraw"),
    zh ? "工作台架构图" : "Workbench architecture",
  );
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 1.5 });
  const page = await context.newPage();
  await page.addInitScript(loc => {
    localStorage.setItem("pi-web-locale", loc);
    localStorage.setItem("pi-web-theme", "light");
    localStorage.setItem("pi.floatingComposer.v1", JSON.stringify({ anchor: "br", dx: 0, dy: 0, collapsed: false }));
  }, locale);

  try {
    await h.manage("install");
    await h.manage("enable");
    await h.agent(
      "excalidraw_create_view",
      { title: zh ? "Pi 本地工作台架构" : "Pi Local Workbench Architecture", elements: JSON.stringify(excalidrawElements(locale)) },
      zh
        ? {
            prompt: "画一张 Pi 本地工作台的分层架构图：前端入口、127.0.0.1 本地宿主、Pi 引擎，以及内置工作区和官方插件。",
            reply: "已绘制三层架构图，涵盖前端工作台、本地桥接宿主、Pi Agent 核心与 Excalidraw / OpenPencil / Video 插件。点击 **编辑** 可在完整画布中自由拖拽与微调。",
          }
        : {
            prompt: "Draw a layered architecture diagram of Pi's local workbench: client surfaces, 127.0.0.1 host, Pi core, and hosted plugins.",
            reply: "Created a three-zone architecture diagram covering the shared React/Desktop clients, loopback Node host, Pi agent core, and hosted plugins. Click **Edit** to refine shapes and layout on the full canvas.",
          },
    );

    await page.goto(h.bridge.url);
    const preview = page.frameLocator('iframe[title="Excalidraw tool"]').first();
    await expect(preview.getByRole("img")).toBeVisible({ timeout: 20_000 });
    await preview.locator("body").evaluate(() => document.fonts.ready);
    await shot(page, join(outDir, "diagram-card.png"));

    // Add a clean follow-up text turn so the floating conversation card shows concise chat text (not a duplicate giant card)
    await h.replyOnly(
      zh ? "把模型提供方也标在右侧插件区里，方便一眼看到 HTTPS 出口" : "Group Model Providers on the right so the HTTPS boundary is clear",
      zh ? "已把 **模型提供方 (HTTPS)** 归入右侧分组并标出入口协议，你可以直接在画布上微调位置或继续让我调整。" : "Grouped **Model Providers (HTTPS)** on the right with its protocol label. Drag any box on the canvas or ask me to refine.",
    );

    // Open native Excalidraw editor and enter Fullscreen
    await preview.getByRole("button", { name: zh ? "编辑 Excalidraw" : "Edit Excalidraw", exact: true }).click();
    const editor = page.frameLocator('iframe[title="Excalidraw editor"]');
    await expect(editor.locator("canvas.interactive")).toBeVisible({ timeout: 20_000 });
    const panel = page.locator("[data-sidebar-right-session]");
    await panel.getByRole("button", { name: zh ? "全屏" : "Fullscreen", exact: true }).click();
    await expect(panel).toHaveAttribute("data-sidebar-right-panel", "fullscreen");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

    // Fit diagram, zoom out so the upper-left canvas stays completely clear, then open bottom-right floating chat
    await editor.locator("canvas.interactive").click({ position: { x: 40, y: 120 } });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+1");
    await page.waitForTimeout(200);
    await editor.getByRole("button", { name: /Zoom out|缩小/i }).click();
    await editor.getByRole("button", { name: /Zoom out|缩小/i }).click();
    await editor.getByRole("button", { name: /Zoom out|缩小/i }).click();
    await editor.getByRole("button", { name: /Zoom out|缩小/i }).click();
    await page.keyboard.down("Space");
    await page.mouse.move(780, 480);
    await page.mouse.down();
    await page.mouse.move(430, 260, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.up("Space");
    await page.waitForTimeout(250);

    await openFloatingTranscript(
      page,
      locale,
      zh ? "给 HTTP 桥接与本地宿主加上虚线安全边界" : "Add a dashed trust boundary around the local host",
    );
    await page.waitForTimeout(250);
    await shot(page, join(outDir, "diagram-editor.png"));
    if (locale === "en") await shot(page, join(readmeRoot, "excalidraw.png"));

    // Collapse floating composer to icon and open Excalidraw menu for diagram-menu.png
    const floating = page.locator("[data-floating-composer]");
    await floating.getByRole("button", { name: zh ? "收起输入框" : "Collapse composer", exact: true }).click();
    await editor.getByTestId("main-menu-trigger").click();
    await page.waitForTimeout(250);
    await shot(page, join(outDir, "diagram-menu.png"));
  } finally {
    await h.close().catch(() => {});
    await context.close();
  }
}

async function captureOpenPencil(browser: Awaited<ReturnType<typeof chromium.launch>>) {
  const h = await bootPluginHost("@chengzhiyi/pi-pencil", join(pluginCache, "pencil"), "FinTech mobile UI");
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 1.5 });
  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem("pi-web-locale", "en");
    localStorage.setItem("pi-web-theme", "light");
    localStorage.setItem("pi.floatingComposer.v1", JSON.stringify({ anchor: "br", dx: 0, dy: 0, collapsed: false }));
  });

  try {
    await h.manage("install");
    await h.manage("enable");
    await page.goto(h.bridge.url);
    await page.getByRole("button", { name: "Open right sidebar", exact: true }).click();
    await page.getByRole("button", { name: "OpenPencil", exact: true }).click();
    const ws = page.frameLocator('iframe[title="OpenPencil workspace"]');
    await expect(ws.getByTestId("toolbar")).toBeVisible({ timeout: 25_000 });

    await h.agent(
      "pencil_propose_changes",
      { title: "Sign-in, dashboard & card controls", ops: PENCIL_OPS },
      {
        prompt: "Design three mobile screens for a fintech app: Sign in, Dashboard with a liquidity card, and Card controls with a spend limit bar.",
        reply: "Prepared three 390 × 844 frames (**Sign in**, **Dashboard**, **Card controls**) using auto layout and an 8-pt spacing scale.",
      },
    );

    const acceptBtn = ws.getByRole("button", { name: /Accept/i }).first();
    await expect(acceptBtn).toBeVisible({ timeout: 20_000 });
    await acceptBtn.click();
    await page.waitForTimeout(400);
    await h.replyOnly(
      "Make the liquidity card deep indigo and keep the spend progress bar crisp.",
      "Applied the three mobile screens (**Sign in**, **Dashboard**, **Card controls**) to the canvas, with a deep indigo balance card (`#1E1B4B`) and spend progress bar.",
    );

    const panel = page.locator("[data-sidebar-right-session]");
    await panel.getByRole("button", { name: "Fullscreen", exact: true }).click();
    await expect(panel).toHaveAttribute("data-sidebar-right-panel", "fullscreen");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

    await ws.locator("canvas").first().click({ position: { x: 240, y: 200 } });
    await page.keyboard.press("Shift+1");
    await page.waitForTimeout(500);
    // Zoom in once so the 3 mobile frames read clearly, and pan slightly up-left so all 3 stay visible beside the floating chat
    await page.keyboard.down("Meta");
    await page.keyboard.press("Equal");
    await page.keyboard.up("Meta");
    await page.waitForTimeout(250);
    await page.mouse.move(620, 440);
    await page.mouse.down({ button: "middle" });
    await page.mouse.move(580, 310, { steps: 10 });
    await page.mouse.up({ button: "middle" });
    await page.waitForTimeout(300);

    await openFloatingTranscript(page, "en", "Add a dark theme variant next to Dashboard");
    await page.waitForTimeout(300);

    const pngPath = join(readmeRoot, "openpencil.png");
    await shot(page, pngPath);
    const webpPath = join(docsImagesRoot, "openpencil.webp");
    await promisify(execFile)("ffmpeg", ["-y", "-i", pngPath, "-quality", "92", webpPath]);
    console.log(`Converted ${webpPath}`);
  } finally {
    await h.close().catch(() => {});
    await context.close();
  }
}

async function captureVideo(browser: Awaited<ReturnType<typeof chromium.launch>>, locale: Locale) {
  const zh = locale === "zh";
  const outDir = zh ? join(docsImagesRoot, "zh") : docsImagesRoot;
  await mkdir(outDir, { recursive: true });
  const h = await bootPluginHost(
    "@chengzhiyi/pi-video",
    join(pluginCache, "video"),
    zh ? "产品发布预告视频" : "Product launch teaser",
    {
      withJobs: true,
      seedWorkspace: async cwd => {
        const filmDir = join(cwd, "videos", "launch-teaser");
        await mkdir(filmDir, { recursive: true });
        await writeFile(join(filmDir, "hero.html"), VIDEO_SCENE_1);
        await writeFile(join(filmDir, "outro.html"), VIDEO_SCENE_2);
        await writeFile(join(filmDir, "film.html"), VIDEO_FILM);
      },
    },
  );
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 1.5 });
  const page = await context.newPage();
  await page.addInitScript(loc => {
    localStorage.setItem("pi-web-locale", loc);
    localStorage.setItem("pi-web-theme", "light");
    localStorage.setItem("pi.floatingComposer.v1", JSON.stringify({ anchor: "br", dx: 0, dy: 0, collapsed: false }));
  }, locale);

  try {
    await h.manage("install");
    await h.manage("enable");
    await h.agent(
      "video_open",
      { folder: "videos/launch-teaser" },
      zh
        ? {
            prompt: "在 videos/launch-teaser 做一个 6 秒产品预告视频并打开 OpenFilm Studio。",
            reply: "已创建包含主视觉展示页与片尾定版的视频工程并启动 **OpenFilm Studio**。你可以在时间轴里微调节奏，我后续调整也会保留你的修改。",
          }
        : {
            prompt: "Create a 6-second launch teaser in videos/launch-teaser and open it in OpenFilm Studio.",
            reply: "Built the teaser scenes (`hero.html`, `outro.html`) and opened **OpenFilm Studio**. Adjust timing directly on the timeline—follow-up edits will merge cleanly.",
          },
    );

    await page.goto(h.bridge.url);
    await page.getByRole("button", { name: zh ? "打开右侧边栏" : "Open right sidebar", exact: true }).click();
    await page.getByRole("button", { name: "Video", exact: true }).click();
    const panel = page.locator("[data-sidebar-right-session]");
    await panel.getByRole("button", { name: zh ? "全屏" : "Fullscreen", exact: true }).click();
    await expect(panel).toHaveAttribute("data-sidebar-right-panel", "fullscreen");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

    const ws = page.frameLocator('iframe[title="Video workspace"]');
    await expect(ws.locator("iframe")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(1500);

    await openFloatingTranscript(
      page,
      locale,
      zh ? "把转场改成 0.6s 并导出 1080p MP4" : "Set scene crossfade to 0.6s and render 1080p MP4",
    );
    await page.waitForTimeout(300);
    await shot(page, join(outDir, "video-studio.png"));
    if (locale === "en") await shot(page, join(readmeRoot, "video.png"));
  } finally {
    await h.close().catch(() => {});
    await context.close();
  }
}

assert.ok(existsSync(join(pluginCache, "excalidraw", "dist", "frame.html")), "Missing unpacked Excalidraw in /tmp/pi-capture-plugins");
assert.ok(existsSync(join(pluginCache, "pencil", "dist", "frame.html")), "Missing unpacked OpenPencil in /tmp/pi-capture-plugins");
assert.ok(existsSync(join(pluginCache, "video", "dist", "frame.html")), "Missing unpacked Video in /tmp/pi-capture-plugins");

const only = process.env.CAPTURE_ONLY?.split(",").map(s => s.trim()) ?? ["excalidraw", "pencil", "video"];
const browser = await chromium.launch(process.env.PI_WEB_TEST_CHROME === "true" ? { channel: "chrome" } : {});
try {
  if (only.includes("excalidraw")) {
    await captureExcalidraw(browser, "en");
    await captureExcalidraw(browser, "zh");
  }
  if (only.includes("pencil")) {
    await captureOpenPencil(browser);
  }
  if (only.includes("video")) {
    await captureVideo(browser, "en");
    await captureVideo(browser, "zh");
  }
} finally {
  await browser.close();
  process.exit(0);
}
