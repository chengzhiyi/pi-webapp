import { writeFile } from "node:fs/promises";

// Shared geometry keeps both README SVGs in sync. No renderer or remote assets.
const copy = {
  en: {
    eyebrow: "SYSTEM ARCHITECTURE · PI WEBAPP",
    title: "pi-webapp System Architecture",
    subtitle: "Browser and Electron share one React workbench, local Node host, typed contracts & session storage",
    description:
      "Five-layer architecture: Launchers & Shells (Browser/Electron, CLI launcher, Pi extension entry), Browser Workbench (web/src/ui, src/host/client, built-in and hosted UI bridges), Host Server Core (transport, workspaces, sessions, bootstrap, plugin registry, hosted runtime engine), Capabilities & Contracts (built-in Files/Git/Terminal servers, src/contracts & telemetry, isolated hosted workers for Excalidraw, OpenPencil and Video), and Runtime & Ecosystem.",
    l1: "01  Launchers & Shells",
    l1Path: "bin/ · desktop/ · src/adapters/pi/",
    browser: ["Browser / Electron Shell (desktop/)", "main.mjs · backend.mjs · sandboxed web-preview"],
    cli: ["CLI Launcher (bin/pi-webapp.mjs)", "Start / stop · status · local-file-grant"],
    pi: ["Pi Extension Entry (src/adapters/pi/)", "dist/extension.js · /web command"],
    l2: "02  Browser Workbench",
    l2Path: "web/src/ui/ · src/host/client/",
    webui: ["UI Primitives (web/src/ui/)", "Primitives · Theme · Locale", "Chat · Trajectory · Workbench layout"],
    hostcli: ["Host Workbench Client (src/host/client/)", "PiApp · PiConversation · pi-bridge", "WorkspaceBrowser · Settings · PluginManager"],
    builtincli: ["Built-in Plugin UI (builtin/*/client)", "Files · Git · Terminal (xterm) · WebPreview"],
    hostedcli: ["Hosted UI Bridge (client/hosted/)", "FrameAdapter · ViewPoller · ToolCard"],
    l3: "03  Host Server Core",
    l3Path: "src/host/server/",
    transport: ["HTTP & NDJSON Transport (transport/)", "Loopback · Bearer/Origin · 4MiB cap"],
    workspaces: ["Workspaces & Services", "workspaces/ · models/ · updates/"],
    sessions: ["Session Lifecycle (sessions/)", "Foreground extension · retained SDK"],
    bootstrap: ["Bootstrap (bootstrap/)", "App composition · Pi event wiring"],
    reg: ["Plugin Registry & Preferences (plugins/registry.ts & preferences.ts)", "/api/plugin-action dispatch · plugins.json locked writes"],
    hostedmgr: ["Hosted Runtime Engine (plugins/hosted/ · protocol v2)", "Supervisor · StateBroker · policy sandbox · update lease & recovery"],
    l4: "04  Capabilities & Contracts",
    builtinsrv: [
      "Built-in Server Plugins (src/plugins/builtin/*/server)",
      "Files: bounded workspace read/write/preview",
      "Git: repo status · inline diffs · branch actions",
      "Terminal: node-pty shells & builtinAgentTools",
    ],
    contracts: [
      "Contracts & Diagnostics",
      "src/contracts/: Wire DTO · Workbench v1",
      "Hosted v2 · Bridge Events",
      "src/platform/telemetry/: shared diagnostics",
    ],
    workers: [
      "Isolated Hosted Workers (opt-in)",
      "• @chengzhiyi/pi-excalidraw (Diagrams)",
      "• @chengzhiyi/pi-pencil (OpenPencil .fig)",
      "• @chengzhiyi/pi-video (OpenFilm Video)",
    ],
    l5: "05  Runtime & Ecosystem",
    os: ["Local System Resources", "Workspace files · Git · PTY · native open"],
    sdk: ["Pi Coding Agent SDK", "@earendil-works/pi-coding-agent · LLM"],
    persist: ["Persistent Storage", "plugins.json · JSONL sessions · artifacts"],
    ext: ["External Ecosystem", "On-demand npm · external Pi Web plugins"],
    aShell: "Load Web UI",
    aBoot: ["Delegate", "startup"],
    aBridge: ["Loopback HTTP + Bearer +", "NDJSON event stream"],
    aBuiltin: "ServerPlugin actions",
    aContract: "Wire DTO",
    aWorker: "Worker IPC",
    footer: "A local modular host, not a microservice cluster · Peers within a layer do not imply sequential calls",
  },
  zh: {
    eyebrow: "SYSTEM ARCHITECTURE · PI WEBAPP",
    title: "pi-webapp 项目架构图",
    subtitle: "Browser 与 Electron 桌面端共用同一套 Web UI、本地 Node 宿主、插件契约与会话存储",
    description:
      "五层架构：启动入口与运行外壳（Browser/Electron、CLI 启动器、Pi 扩展入口）、前端工作台（UI 基础原语、宿主工作台客户端、内置插件前端与 Hosted 桥接）、宿主服务端内核（HTTP/NDJSON 传输、工作区、会话生命周期、应用装配、插件注册表与 Hosted Runtime 引擎）、能力插件与跨端契约（Files/Git/Terminal 服务端、跨端契约与诊断、Excalidraw/OpenPencil/Video 独立 Worker），以及底层运行时与外部生态。",
    l1: "① 启动入口与运行外壳",
    l1Path: "bin/ · desktop/ · src/adapters/pi/",
    browser: ["Browser / Electron 桌面壳 (desktop/)", "main.mjs · backend.mjs · web-preview 隔离沙箱"],
    cli: ["CLI 启动器 (bin/pi-webapp.mjs)", "进程启停 · 状态检查 · local-file-grant 授权"],
    pi: ["Pi 扩展入口 (src/adapters/pi/)", "dist/extension.js · 注册 /web 命令"],
    l2: "② 前端工作台",
    l2Path: "web/src/ui/ · src/host/client/",
    webui: ["UI 基础原语 (web/src/ui/)", "Primitives · Theme · Locale", "Chat · Trajectory · Workbench 布局"],
    hostcli: ["宿主工作台客户端 (src/host/client/)", "PiApp · PiConversation · pi-bridge", "WorkspaceBrowser · Settings · PluginManager"],
    builtincli: ["内置插件前端 (builtin/*/client)", "Files · Git · Terminal (xterm) · WebPreview"],
    hostedcli: ["Hosted 前端桥接 (client/hosted/)", "FrameAdapter · ViewPoller · ToolCard"],
    l3: "③ 宿主服务端内核",
    l3Path: "src/host/server/",
    transport: ["HTTP & NDJSON 传输 (transport/)", "Loopback · Bearer/Origin · 4MiB 背压"],
    workspaces: ["工作区与辅助服务", "workspaces/ · models/ · updates/"],
    sessions: ["会话生命周期 (sessions/)", "前台扩展会话 · 后台 retained SDK"],
    bootstrap: ["应用装配 (bootstrap/)", "应用组合启动 · Pi 事件集成"],
    reg: ["插件注册表与偏好 (plugins/registry.ts & preferences.ts)", "/api/plugin-action 统一分发 · pi-web/plugins.json 排他锁写入"],
    hostedmgr: ["Hosted Runtime 引擎 (plugins/hosted/ · protocol v2)", "Supervisor · StateBroker · 策略沙箱 · 更新租约与恢复日志"],
    l4: "④ 能力插件与跨端契约",
    builtinsrv: [
      "内置插件服务端 (src/plugins/builtin/*/server)",
      "Files: 工作区文件读写与预览",
      "Git: 仓库状态 · Diff · 未跟踪预览",
      "Terminal: node-pty 真实终端 & builtinAgentTools",
    ],
    contracts: [
      "跨端契约与诊断",
      "src/contracts/: Wire DTO · Workbench v1",
      "Hosted v2 · Bridge Events",
      "src/platform/telemetry/: 共享诊断",
    ],
    workers: [
      "独立 Hosted 插件进程 (按需安装)",
      "• @chengzhiyi/pi-excalidraw (图表/手绘)",
      "• @chengzhiyi/pi-pencil (OpenPencil .fig)",
      "• @chengzhiyi/pi-video (OpenFilm 视频)",
    ],
    l5: "⑤ 底层运行时与生态",
    os: ["本地系统资源", "工作区代码 · Git · PTY · 原生打开"],
    sdk: ["Pi Coding Agent SDK", "@earendil-works/pi-coding-agent · LLM"],
    persist: ["持久化存储", "plugins.json · JSONL 会话 · 图稿/设计稿"],
    ext: ["外部生态", "npm 按需下载 · 外部 Pi Web 插件"],
    aShell: "加载 Web UI",
    aBoot: ["委派启动"],
    aBridge: ["Loopback HTTP + Bearer +", "NDJSON 事件流"],
    aBuiltin: "ServerPlugin 注册",
    aContract: "契约校验",
    aWorker: "Worker 隔离",
    footer: "本地模块化宿主（非微服务集群） · 同层组件为并列关系，不代表串行调用",
  },
};

const escapeXml = (value) =>
  String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function render(locale, c) {
  const elements = [];
  function rect(x, y, width, height, fill, stroke, dashed = false) {
    elements.push(
      `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="12" fill="${fill}" stroke="${stroke}" stroke-width="1.5"${dashed ? ' stroke-dasharray="6 5"' : ""}/>`,
    );
  }
  function text(x, y, value, size = 15, color = "#1e293b", weight = 400, anchor = "start") {
    elements.push(`<text x="${x}" y="${y}" font-size="${size}" fill="${color}" font-weight="${weight}" text-anchor="${anchor}">${escapeXml(value)}</text>`);
  }
  function card(id, x, y, width, height, values, fill, stroke, size = 14.5, dashed = false, color = "#1e293b") {
    elements.push(`<g id="${id}" data-card="true">`);
    rect(x, y, width, height, fill, stroke, dashed);
    const step = size * 1.45;
    const firstBaseline = y + height / 2 - ((values.length - 1) * step) / 2 + size * 0.36;
    values.forEach((value, index) => {
      text(x + width / 2, firstBaseline + index * step, value, size, color, index === 0 ? 600 : 400, "middle");
    });
    elements.push("</g>");
  }
  function zone(_id, x, y, width, height, fill, stroke, title, pathBadge, titleColor, dashed = false) {
    rect(x, y, width, height, fill, stroke, dashed);
    text(x + 18, y + 29, title, 17, titleColor, 600);
    if (pathBadge) text(x + width - 18, y + 28, pathBadge, 13.5, "#64748b", 400, "end");
  }
  function path(d, stroke, marker, dashed = false) {
    elements.push(
      `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.75"${dashed ? ' stroke-dasharray="6 5"' : ""} marker-end="url(#${marker})"/>`,
    );
  }

  // Header
  text(24, 30, c.eyebrow, 13, "#64748b", 600);
  text(24, 66, c.title, 30, "#0f172a", 700);
  text(24, 94, c.subtitle, 15, "#475569");

  // Layer 1
  zone("l1", 20, 112, 1340, 152, "#f4f8fd", "#a6c5e8", c.l1, c.l1Path, "#1e4b85");
  card("browser", 40, 158, 450, 86, c.browser, "#e8f1fb", "#6b9ed6", 14.5);
  card("cli", 536, 158, 378, 86, c.cli, "#ffffff", "#7eaadc", 14.5);
  card("pi", 960, 158, 380, 86, c.pi, "#ffffff", "#7eaadc", 14.5);

  // Layer 2
  zone("l2", 20, 300, 1340, 214, "#f6f4fc", "#c2b8e8", c.l2, c.l2Path, "#4a3891");
  card("webui", 40, 348, 356, 146, c.webui, "#ffffff", "#9382d6", 14.5);
  card("hostcli", 436, 348, 444, 146, c.hostcli, "#ece7fb", "#7a66cc", 14.5);
  card("builtincli", 920, 348, 420, 65, c.builtincli, "#ffffff", "#9382d6", 14);
  card("hostedcli", 920, 429, 420, 65, c.hostedcli, "#ffffff", "#9c8ce0", 14, true);

  // Layer 3
  zone("l3", 20, 568, 1340, 250, "#f2faf6", "#99d1bc", c.l3, c.l3Path, "#145e47");
  card("transport", 40, 616, 320, 80, c.transport, "#e2f4ec", "#47a382", 14);
  card("workspaces", 392, 616, 268, 80, c.workspaces, "#ffffff", "#6ab89b", 14);
  card("sessions", 690, 616, 320, 80, c.sessions, "#e2f4ec", "#47a382", 14);
  card("bootstrap", 1042, 616, 298, 80, c.bootstrap, "#ffffff", "#6ab89b", 14);
  card("reg", 40, 718, 620, 80, c.reg, "#e2f4ec", "#3d9676", 14);
  card("hostedmgr", 690, 718, 650, 80, c.hostedmgr, "#ffffff", "#5aad8f", 14);

  // Layer 4
  zone("l4", 20, 864, 1340, 210, "#fdf8f2", "#e3c19a", c.l4, "", "#964912");
  card("builtinsrv", 40, 912, 460, 142, c.builtinsrv, "#fef1e3", "#d4843a", 14);
  card("contracts", 536, 912, 378, 142, c.contracts, "#f8fafc", "#738396", 14);
  card("workers", 950, 912, 390, 142, c.workers, "#fffaf5", "#c97b3a", 14, true);

  // Layer 5
  zone("l5", 20, 1114, 1340, 130, "#f8fafc", "#cbd5e1", c.l5, "", "#475569", true);
  card("os", 40, 1154, 310, 74, c.os, "#ffffff", "#94a3b8", 13.5, true, "#334155");
  card("sdk", 380, 1154, 300, 74, c.sdk, "#ffffff", "#94a3b8", 13.5, true, "#334155");
  card("persist", 710, 1154, 310, 74, c.persist, "#ffffff", "#94a3b8", 13.5, true, "#334155");
  card("ext", 1050, 1154, 290, 74, c.ext, "#ffffff", "#94a3b8", 13.5, true, "#334155");

  // Arrows
  path("M536 201 H492", "#4a7ab5", "arrow-blue");
  path("M914 201 H958", "#4a7ab5", "arrow-blue");
  path("M265 244 V278 H590 V346", "#4a7ab5", "arrow-blue");
  elements.push(`<rect x="372" y="266" width="110" height="22" rx="4" fill="#ffffff"/>`);
  text(427, 282, c.aShell, 13, "#4a7ab5", 500, "middle");

  path("M1340 201 H1392 V656 H1342", "#2b8263", "arrow-green");
  c.aBoot.forEach((line, i) => { text(1400, 424 + i * 18, line, 13, "#2b8263", 500, "start"); });

  path("M396 421 H434", "#6e5cc2", "arrow-purple");
  path("M920 380 H882", "#6e5cc2", "arrow-purple");
  path("M920 461 H882", "#6e5cc2", "arrow-purple", true);

  path("M620 494 V539 H290 V614", "#0f766e", "arrow-teal");
  elements.push(`<rect x="348" y="520" width="214" height="38" rx="6" fill="#ffffff"/>`);
  c.aBridge.forEach((line, i) => { text(455, 535 + i * 17, line, 13, "#0f766e", 600, "middle"); });

  path("M200 696 V716", "#2b8263", "arrow-green");
  path("M360 656 H390", "#2b8263", "arrow-green");
  path("M850 696 V716", "#2b8263", "arrow-green");

  path("M380 798 V910", "#b86121", "arrow-orange");
  elements.push(`<rect x="310" y="832" width="140" height="20" rx="4" fill="#ffffff"/>`);
  text(380, 847, c.aBuiltin, 13, "#b86121", 500, "middle");

  path("M600 798 V910", "#64748b", "arrow-slate", true);
  elements.push(`<rect x="556" y="832" width="88" height="20" rx="4" fill="#ffffff"/>`);
  text(600, 847, c.aContract, 13, "#64748b", 500, "middle");

  path("M1145 798 V910", "#b86121", "arrow-orange");
  elements.push(`<rect x="1095" y="832" width="100" height="20" rx="4" fill="#ffffff"/>`);
  text(1145, 847, c.aWorker, 13, "#b86121", 500, "middle");

  path("M310 1054 V1152", "#64748b", "arrow-slate");
  path("M975 1054 V1152", "#64748b", "arrow-slate", true);
  path("M1195 1054 V1152", "#64748b", "arrow-slate", true);

  text(24, 1276, c.footer, 13.5, "#64748b");

  const marker = (id, fill) =>
    `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M1 1 9 5 1 9Z" fill="${fill}"/></marker>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" xml:lang="${locale === "zh" ? "zh-CN" : "en"}" width="1460" height="1300" viewBox="0 0 1460 1300" role="img" aria-labelledby="title desc">
  <title id="title">${escapeXml(c.title)}</title>
  <desc id="desc">${escapeXml(c.description)}</desc>
  <defs>
    ${marker("arrow-blue", "#4a7ab5")}
    ${marker("arrow-purple", "#6e5cc2")}
    ${marker("arrow-teal", "#0f766e")}
    ${marker("arrow-green", "#2b8263")}
    ${marker("arrow-orange", "#b86121")}
    ${marker("arrow-slate", "#64748b")}
  </defs>
  <rect width="1460" height="1300" rx="16" fill="#ffffff"/>
  <g font-family="Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif" stroke-linejoin="round" stroke-linecap="round">
    ${elements.join("\n    ")}
  </g>
</svg>
`;
}

for (const [locale, content] of Object.entries(copy)) {
  const target = new URL(`../../assets/readme/architecture-${locale}.svg`, import.meta.url);
  await writeFile(target, render(locale, content));
  console.log(`Updated ${target.pathname}`);
}
