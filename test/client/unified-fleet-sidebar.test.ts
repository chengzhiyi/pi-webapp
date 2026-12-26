import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { build, type Plugin } from "esbuild";
import type { ReactNode } from "react";
import { HUB_FOCUS_MACHINE_EVENT } from "../../src/contracts/fleet.ts";
import type { FleetSnapshotView, PeerFleetMachineView, PeerSessionSummary } from "../../src/contracts/fleet.ts";

interface UnifiedSidebarExports {
  shouldShowMultiMachineChrome: (fleet: FleetSnapshotView) => boolean;
  formatMachineDisplayName: (rawName: string) => string;
  resolveRemoteNewSessionWorkspaceId: (machine: PeerFleetMachineView | undefined, preferredWorkspaceId?: string) => string | null;
  sortFleetMachines: (machines: readonly PeerFleetMachineView[]) => PeerFleetMachineView[];
  filterActiveRemoteSessions: (machine: PeerFleetMachineView, onlyActive: boolean) => PeerSessionSummary[];
  MachineSwitcherMenu: (props: Record<string, unknown>) => ReactNode;
  UnifiedFleetSidebar: (props: Record<string, unknown>) => ReactNode;
  RailMachineStrip: (props: Record<string, unknown>) => ReactNode;
  createElement: typeof import("react").createElement;
  renderToStaticMarkup: typeof import("react-dom/server").renderToStaticMarkup;
}

const repoRoot = process.cwd();
const cssStubPlugin: Plugin = {
  name: "css-module-stub",
  setup(builder) {
    builder.onResolve({ filter: /\.module\.css$/ }, (args) => ({
      path: args.path,
      namespace: "css-module-stub",
    }));
    builder.onLoad({ filter: /.*/, namespace: "css-module-stub" }, () => ({
      contents: "export default new Proxy({}, { get: (_t, key) => String(key) });",
      loader: "js",
    }));
    builder.onResolve({ filter: /#ui\/locale\/preference\.ts$/ }, (args) => ({
      path: args.path,
      namespace: "locale-stub",
    }));
    builder.onLoad({ filter: /.*/, namespace: "locale-stub" }, () => ({
      contents: `
        export const useLocale = () => "zh";
        export const textFor = (locale, zh, en) => (locale === "zh" ? zh : en);
        export const localize = (zh, en) => zh;
      `,
      loader: "js",
    }));
  },
};

async function loadUnifiedSidebarModule(): Promise<UnifiedSidebarExports> {
  const entry = [
    `export {`,
    `  shouldShowMultiMachineChrome,`,
    `  formatMachineDisplayName,`,
    `  resolveRemoteNewSessionWorkspaceId,`,
    `  sortFleetMachines,`,
    `  filterActiveRemoteSessions,`,
    `  MachineSwitcherMenu,`,
    `  UnifiedFleetSidebar,`,
    `  RailMachineStrip,`,
    `} from ${JSON.stringify(join(repoRoot, "src/client/peers/UnifiedFleetSidebar.tsx"))};`,
    `export { createElement } from "react";`,
    `export { renderToStaticMarkup } from "react-dom/server";`,
  ].join("\n");
  const result = await build({
    stdin: { contents: entry, resolveDir: repoRoot, loader: "ts" },
    bundle: true,
    jsx: "automatic",
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
    plugins: [cssStubPlugin],
  });
  const mod: { exports: Partial<UnifiedSidebarExports> } = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports as UnifiedSidebarExports;
}

function makeSession(id: string, overrides: Partial<PeerSessionSummary> = {}): PeerSessionSummary {
  return {
    id,
    workspaceId: "ws-1",
    path: `/sessions/${id}.jsonl`,
    name: `Session ${id}`,
    modified: "2026-12-25T00:00:00.000Z",
    idle: true,
    pendingApprovalCount: 0,
    ...overrides,
  };
}

function makeMachine(nodeId: string, overrides: Partial<PeerFleetMachineView> = {}): PeerFleetMachineView {
  return {
    nodeId,
    name: `Machine ${nodeId}`,
    online: true,
    tags: [],
    webappState: "running",
    embeddedSupported: true,
    snapshot: {
      protocolVersion: 1,
      piWebappVersion: "0.1.68",
      embeddedStageSupported: true,
      hostname: `${nodeId}.local`,
      workspaces: [{ id: "ws-1", title: "Demo Project", path: "/work/demo", available: true }],
      sessions: [],
      pendingApprovals: [],
      workflowJobs: [],
      installedPlugins: [],
    },
    ...overrides,
  };
}

function makeFleet(overrides: Partial<FleetSnapshotView> = {}): FleetSnapshotView {
  return {
    configured: false,
    localHostname: "local-mac",
    machines: [],
    pendingApprovals: [],
    jobs: [],
    syncedAt: null,
    ...overrides,
  };
}

test("HUB_FOCUS_MACHINE_EVENT matches the shared contract constant", () => {
  assert.equal(HUB_FOCUS_MACHINE_EVENT, "pi-hub:focus-machine");
});

test("shouldShowMultiMachineChrome stays false unless configured and at least one peer exists", async () => {
  const { shouldShowMultiMachineChrome } = await loadUnifiedSidebarModule();

  assert.equal(shouldShowMultiMachineChrome(makeFleet({ configured: false, machines: [] })), false);
  assert.equal(
    shouldShowMultiMachineChrome(makeFleet({ configured: false, machines: [makeMachine("peer-a")] })),
    false,
  );
  assert.equal(shouldShowMultiMachineChrome(makeFleet({ configured: true, machines: [] })), false);
  assert.equal(
    shouldShowMultiMachineChrome(makeFleet({ configured: true, machines: [makeMachine("peer-a", { online: false })] })),
    true,
  );
  assert.equal(
    shouldShowMultiMachineChrome(makeFleet({ configured: true, machines: [makeMachine("peer-a")] })),
    true,
  );
});

test("sortFleetMachines orders running before legacy/stopped/offline, ascending rttMs (undefined last), tie-breaking by name", async () => {
  const { sortFleetMachines } = await loadUnifiedSidebarModule();

  const input = [
    makeMachine("off-b", { name: "zeta-box", online: false, rttMs: 1 }),
    makeMachine("stop-fast", { name: "fast-stopped", online: true, webappState: "stopped", rttMs: 1 }),
    makeMachine("legacy-fast", { name: "fast-legacy", online: true, webappState: "legacy", rttMs: 1 }),
    makeMachine("on-undef-b", { name: "bravo", online: true, rttMs: undefined }),
    makeMachine("on-14", { name: "studio-mac", online: true, rttMs: 14 }),
    makeMachine("on-2-b", { name: "beta-mini", online: true, rttMs: 2 }),
    makeMachine("off-a", { name: "alpha-box", online: false, rttMs: undefined }),
    makeMachine("on-2-a", { name: "alpha-mini", online: true, rttMs: 2 }),
    makeMachine("on-undef-a", { name: "able", online: true, rttMs: undefined }),
  ];
  const snapshot = input.map((m) => m.nodeId);

  const sorted = sortFleetMachines(input);
  assert.deepEqual(
    sorted.map((m: PeerFleetMachineView) => m.nodeId),
    ["on-2-a", "on-2-b", "on-14", "on-undef-a", "on-undef-b", "legacy-fast", "stop-fast", "off-b", "off-a"],
  );
  assert.deepEqual(input.map((m) => m.nodeId), snapshot, "must not mutate input array");
});

test("filterActiveRemoteSessions keeps only running or approval-pending sessions when onlyActive is true", async () => {
  const { filterActiveRemoteSessions } = await loadUnifiedSidebarModule();

  const idle = makeSession("idle", { idle: true, pendingApprovalCount: 0 });
  const running = makeSession("running", { idle: false, pendingApprovalCount: 0 });
  const pending = makeSession("pending", { idle: true, pendingApprovalCount: 2 });
  const both = makeSession("both", { idle: false, pendingApprovalCount: 1 });

  const machine = makeMachine("peer-a", {
    snapshot: {
      protocolVersion: 1,
      piWebappVersion: "0.1.68",
      embeddedStageSupported: true,
      hostname: "peer-a.local",
      workspaces: [],
      sessions: [idle, running, pending, both],
      pendingApprovals: [],
      workflowJobs: [],
      installedPlugins: [],
    },
  });

  assert.deepEqual(
    filterActiveRemoteSessions(machine, false).map((s: PeerSessionSummary) => s.id),
    ["idle", "running", "pending", "both"],
  );
  assert.deepEqual(
    filterActiveRemoteSessions(machine, true).map((s: PeerSessionSummary) => s.id),
    ["running", "pending", "both"],
  );
  assert.deepEqual(filterActiveRemoteSessions(makeMachine("peer-empty", { snapshot: null }), true), []);
});

test("UnifiedFleetSidebar and RailMachineStrip emit zero extra chrome for single-machine setups", async () => {
  const { UnifiedFleetSidebar, RailMachineStrip, createElement, renderToStaticMarkup } = await loadUnifiedSidebarModule();

  for (const fleet of [
    makeFleet({ configured: false, machines: [] }),
    makeFleet({ configured: true, machines: [] }),
  ]) {
    const html = renderToStaticMarkup(
      createElement(UnifiedFleetSidebar, {
        wide: true,
        fleet,
        activeRemoteTarget: null,
        localWorkspaceBrowser: createElement("div", { "data-local": "only" }, "LOCAL_ONLY"),
        onSelectRemoteMachine: () => {},
        onSelectRemoteSession: () => {},
      }),
    );
    assert.equal(html, '<div data-local="only">LOCAL_ONLY</div>');

    const railHtml = renderToStaticMarkup(
      createElement(RailMachineStrip, {
        fleet,
        activeRemoteTarget: null,
        onSelectLocal: () => {},
        onSelectRemoteMachine: () => {},
      }),
    );
    assert.equal(railHtml, "");
  }
});

test("formatMachineDisplayName strips .local and .lan suffixes without returning empty", async () => {
  const { formatMachineDisplayName } = await loadUnifiedSidebarModule();
  assert.equal(formatMachineDisplayName("wangbodeMac-mini.local"), "wangbodeMac-mini");
  assert.equal(formatMachineDisplayName("studio-box.LAN"), "studio-box");
  assert.equal(formatMachineDisplayName("  mac-mini  "), "mac-mini");
  assert.equal(formatMachineDisplayName(".local"), ".local");
  assert.equal(formatMachineDisplayName("   "), "");
});

test("resolveRemoteNewSessionWorkspaceId prefers active available workspace and falls back cleanly", async () => {
  const { resolveRemoteNewSessionWorkspaceId } = await loadUnifiedSidebarModule();
  const machine = makeMachine("peer-a", {
    snapshot: {
      protocolVersion: 1,
      piWebappVersion: "0.1.68",
      embeddedStageSupported: true,
      hostname: "peer-a.local",
      workspaces: [
        { id: "ws-unavail", title: "Gone", path: "/gone", available: false },
        { id: "ws-1", title: "Alpha", path: "/alpha", available: true },
        { id: "ws-2", title: "Beta", path: "/beta", available: true },
      ],
      sessions: [],
      pendingApprovals: [],
      workflowJobs: [],
      installedPlugins: [],
    },
  });

  assert.equal(resolveRemoteNewSessionWorkspaceId(machine, "ws-2"), "ws-2");
  assert.equal(resolveRemoteNewSessionWorkspaceId(machine, "ws-unavail"), "ws-1");
  assert.equal(resolveRemoteNewSessionWorkspaceId(machine, undefined), "ws-1");
  assert.equal(resolveRemoteNewSessionWorkspaceId(makeMachine("peer-off", { online: false }), "ws-1"), null);
  assert.equal(resolveRemoteNewSessionWorkspaceId(makeMachine("peer-stop", { webappState: "stopped" }), "ws-1"), null);
});

test("UnifiedFleetSidebar renders compact scope switcher, single-machine workspace view, dropdown menu, and rail strip", async () => {
  const {
    UnifiedFleetSidebar,
    MachineSwitcherMenu,
    RailMachineStrip,
    sortFleetMachines,
    createElement,
    renderToStaticMarkup,
  } = await loadUnifiedSidebarModule();

  const lanMachine = makeMachine("peer-lan", {
    name: "mac-mini.local",
    online: true,
    linkType: "lan",
    rttMs: 2.4,
    webappState: "running",
    snapshot: {
      protocolVersion: 1,
      piWebappVersion: "0.1.68",
      embeddedStageSupported: true,
      hostname: "mini.local",
      workspaces: [{ id: "ws-mini", title: "Render Farm", path: "/work/render", available: true }],
      sessions: [makeSession("s-run", { workspaceId: "ws-mini", name: "Blender job", idle: false, pendingApprovalCount: 1 })],
      pendingApprovals: [{
        approvalKind: "interaction",
        requestId: "req-1",
        sessionId: "s-run",
        pluginId: "pi-3d",
        title: "Confirm render",
        summary: "Run full batch",
      }],
      workflowJobs: [],
      installedPlugins: [],
    },
  });
  const stoppedMachine = makeMachine("peer-stop", {
    name: "studio-pc",
    online: true,
    linkType: "p2p",
    rttMs: 14,
    webappState: "stopped",
    snapshot: null,
  });
  const offlineMachine = makeMachine("peer-off", {
    name: "dormant-box",
    online: false,
    webappState: "unreachable",
    snapshot: {
      protocolVersion: 1,
      piWebappVersion: "0.1.68",
      embeddedStageSupported: true,
      hostname: "dormant.local",
      workspaces: [{ id: "ws-off", title: "Hidden Offline WS", path: "/off", available: true }],
      sessions: [makeSession("s-off", { workspaceId: "ws-off", name: "Should Stay Collapsed" })],
      pendingApprovals: [],
      workflowJobs: [],
      installedPlugins: [],
    },
  });

  const fleet = makeFleet({
    configured: true,
    localHostname: "dev-macbook.local",
    machines: [offlineMachine, stoppedMachine, lanMachine],
    pendingApprovals: [{
      peerId: "peer-lan",
      peerName: "mac-mini.local",
      approvalKind: "interaction",
      requestId: "req-1",
      sessionId: "s-run",
      pluginId: "pi-3d",
      title: "Confirm render",
      summary: "Run full batch",
    }],
  });

  // Local view: compact switcher shows "本机" and mounts LOCAL_TREE directly without nested machine headers.
  const localHtml = renderToStaticMarkup(
    createElement(UnifiedFleetSidebar, {
      wide: true,
      fleet,
      activeRemoteTarget: null,
      localWorkspaceBrowser: createElement("div", { "data-local": "browser" }, "LOCAL_TREE"),
      onSelectLocal: () => {},
      onSelectRemoteMachine: () => {},
      onSelectRemoteSession: () => {},
    }),
  );

  assert.doesNotMatch(localHtml, /机器与工作区/);
  assert.match(localHtml, /data-machine-switcher=""/);
  assert.match(localHtml, />本机</);
  assert.match(localHtml, /LOCAL_TREE/);
  assert.match(localHtml, /activityStrip/);
  assert.match(localHtml, /待确认/);
  assert.doesNotMatch(localHtml, /Blender job/);
  assert.doesNotMatch(localHtml, /Should Stay Collapsed/);

  // Remote view: switcher strips .local suffix and renders flat 2-level remote workspaces & sessions.
  const remoteHtml = renderToStaticMarkup(
    createElement(UnifiedFleetSidebar, {
      wide: true,
      fleet,
      activeRemoteTarget: { peerId: "peer-lan" },
      localWorkspaceBrowser: createElement("div", { "data-local": "browser" }, "LOCAL_TREE"),
      onSelectLocal: () => {},
      onSelectRemoteMachine: () => {},
      onSelectRemoteSession: () => {},
    }),
  );

  assert.match(remoteHtml, />mac-mini</);
  assert.match(remoteHtml, />工作区</);
  assert.match(remoteHtml, /全部/);
  assert.match(remoteHtml, /仅活跃/);
  assert.match(remoteHtml, /Render Farm/);
  assert.match(remoteHtml, /Blender job/);
  assert.doesNotMatch(remoteHtml, /LOCAL_TREE/);

  // Switcher menu lists local (with clean hostname subtitle) + sorted peers with statuses, latencies, and external-open button.
  const menuHtml = renderToStaticMarkup(
    createElement(MachineSwitcherMenu, {
      fleet,
      sortedMachines: sortFleetMachines(fleet.machines),
      activePeerId: null,
      locale: "zh",
      onSelectLocal: () => {},
      onSelectRemoteMachine: () => {},
      onOpenRemoteInBrowser: () => {},
      onOpenCoordination: () => {},
      onClose: () => {},
    }),
  );

  assert.match(menuHtml, />本机</);
  assert.match(menuHtml, />dev-macbook</);
  assert.match(menuHtml, /未启动工作台/);
  assert.match(menuHtml, /离线/);
  assert.match(menuHtml, /在系统浏览器中打开 mac-mini/);
  assert.match(menuHtml, /多机协作中心/);
  assert.ok(menuHtml.indexOf("mac-mini") < menuHtml.indexOf("studio-pc"));
  assert.ok(menuHtml.indexOf("studio-pc") < menuHtml.indexOf("dormant-box"));

  // Quiet fleet (no pending approvals, no active remote sessions) omits the activity strip and shows latency in menu.
  const quietFleet = makeFleet({
    configured: true,
    localHostname: "dev-macbook",
    machines: [makeMachine("peer-quiet", { name: "quiet-box.local", online: true, linkType: "direct", rttMs: 9 })],
  });
  const quietHtml = renderToStaticMarkup(
    createElement(UnifiedFleetSidebar, {
      wide: true,
      fleet: quietFleet,
      activeRemoteTarget: null,
      localWorkspaceBrowser: createElement("div", null, "LOCAL"),
      onSelectRemoteMachine: () => {},
      onSelectRemoteSession: () => {},
    }),
  );
  assert.doesNotMatch(quietHtml, /activityStrip/);

  const quietMenuHtml = renderToStaticMarkup(
    createElement(MachineSwitcherMenu, {
      fleet: quietFleet,
      sortedMachines: sortFleetMachines(quietFleet.machines),
      activePeerId: null,
      locale: "zh",
      onSelectLocal: () => {},
      onSelectRemoteMachine: () => {},
      onClose: () => {},
    }),
  );
  assert.match(quietMenuHtml, /P2P 9ms/);

  // Rail strip shows local + online peers with 2-char badges, omitting offline peers.
  const railHtml = renderToStaticMarkup(
    createElement(RailMachineStrip, {
      fleet,
      activeRemoteTarget: null,
      onSelectLocal: () => {},
      onSelectRemoteMachine: () => {},
    }),
  );
  assert.match(railHtml, />DM</);
  assert.match(railHtml, />MM</);
  assert.match(railHtml, />SP</);
  assert.doesNotMatch(railHtml, />DB</);
});

test("non-running online peers with stale active snapshots hide activity strip and preserve warning/error dots", async () => {
  const { UnifiedFleetSidebar, MachineSwitcherMenu, RailMachineStrip, sortFleetMachines, createElement, renderToStaticMarkup } = await loadUnifiedSidebarModule();

  for (const { state, expectedDot } of [
    { state: "stopped" as const, expectedDot: "warning" },
    { state: "legacy" as const, expectedDot: "warning" },
    { state: "unreachable" as const, expectedDot: "error" },
  ]) {
    const stalePeer = makeMachine(`peer-${state}`, {
      name: `stale-${state}`,
      online: true,
      webappState: state,
      linkType: "p2p",
      rttMs: 12,
      snapshot: {
        protocolVersion: 1,
        piWebappVersion: "0.1.68",
        embeddedStageSupported: true,
        hostname: `${state}.local`,
        workspaces: [{ id: "ws-stale", title: "Stale WS", path: "/work/stale", available: true }],
        sessions: [makeSession("s-stale", { workspaceId: "ws-stale", name: "Stale Running Session", idle: false })],
        pendingApprovals: [],
        workflowJobs: [],
        installedPlugins: [],
      },
    });
    const fleet = makeFleet({
      configured: true,
      localHostname: "dev-macbook",
      machines: [stalePeer],
    });

    const html = renderToStaticMarkup(
      createElement(UnifiedFleetSidebar, {
        wide: true,
        fleet,
        activeRemoteTarget: { peerId: stalePeer.nodeId },
        localWorkspaceBrowser: createElement("div", null, "LOCAL"),
        onSelectRemoteMachine: () => {},
        onSelectRemoteSession: () => {},
      }),
    );
    assert.doesNotMatch(html, /activityStrip/, `state=${state} must not show activity strip for stale active snapshot`);
    assert.doesNotMatch(html, /Stale Running Session/, `state=${state} must not render stale session row`);
    assert.doesNotMatch(html, /data-state="ongoing"/, `state=${state} must not mask state with ongoing matrix`);
    assert.match(html, new RegExp(`data-state="${expectedDot}"`), `state=${state} must keep ${expectedDot} dot`);

    const menuHtml = renderToStaticMarkup(
      createElement(MachineSwitcherMenu, {
        fleet,
        sortedMachines: sortFleetMachines(fleet.machines),
        activePeerId: null,
        locale: "zh",
        onSelectLocal: () => {},
        onSelectRemoteMachine: () => {},
        onClose: () => {},
      }),
    );
    assert.match(menuHtml, new RegExp(`data-state="${expectedDot}"`), `menu state=${state} must keep ${expectedDot} dot`);

    const railHtml = renderToStaticMarkup(
      createElement(RailMachineStrip, {
        fleet,
        activeRemoteTarget: null,
        onSelectLocal: () => {},
        onSelectRemoteMachine: () => {},
      }),
    );
    assert.doesNotMatch(railHtml, /data-state="ongoing"/, `rail state=${state} must not show ongoing dot`);
    assert.match(railHtml, new RegExp(`data-state="${expectedDot}"`), `rail state=${state} must show ${expectedDot} dot`);
    if (state === "legacy") {
      assert.doesNotMatch(railHtml, /disabled=""/, "legacy online peer must remain clickable in rail strip");
    } else {
      assert.match(railHtml, /disabled=""/, `state=${state} peer must stay disabled in rail strip`);
    }
  }
});

test("UnifiedFleetSidebar shows activity strip for unread completed delegation and stays zero-chrome when unconfigured", async () => {
  const { UnifiedFleetSidebar, createElement, renderToStaticMarkup } = await loadUnifiedSidebarModule();
  const unreadDelegation = {
    peerId: "peer-mini",
    peerName: "mac-mini",
    sessionId: "sess-del-1",
    workspaceId: "ws-mini",
    workspacePath: "/work/mini",
    title: "Nightly build",
    state: "done" as const,
    summary: "Succeeded",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:02:00.000Z",
    unread: true,
  };

  // Multi-machine quiet fleet with zero running sessions and zero approvals, only an unread completed delegation.
  const unreadFleet = makeFleet({
    configured: true,
    localHostname: "dev-macbook",
    machines: [makeMachine("peer-mini", { name: "mac-mini", online: true })],
    pendingApprovals: [],
    delegations: [unreadDelegation],
  });
  const html = renderToStaticMarkup(
    createElement(UnifiedFleetSidebar, {
      wide: true,
      fleet: unreadFleet,
      activeRemoteTarget: null,
      localWorkspaceBrowser: createElement("div", null, "LOCAL"),
      onSelectRemoteMachine: () => {},
      onSelectRemoteSession: () => {},
      onOpenCoordination: () => {},
    }),
  );
  assert.match(html, /activityStrip/, "unread completed delegation must surface activity strip");
  assert.match(html, /1 条结果未读|1 未读/, "activity strip should summarize unread delegation result");

  // Unconfigured single-machine fleet must stay 100% pass-through even if delegations is populated.
  const singleMachineHtml = renderToStaticMarkup(
    createElement(UnifiedFleetSidebar, {
      wide: true,
      fleet: makeFleet({ configured: false, machines: [], delegations: [unreadDelegation] }),
      activeRemoteTarget: null,
      localWorkspaceBrowser: createElement("div", { "data-local": "only" }, "LOCAL_ONLY"),
      onSelectRemoteMachine: () => {},
      onSelectRemoteSession: () => {},
      onOpenCoordination: () => {},
    }),
  );
  assert.equal(singleMachineHtml, '<div data-local="only">LOCAL_ONLY</div>');
});

test("UnifiedFleetSidebar shows activity strip for active offload jobs and preserves single-machine purity", async () => {
  const { UnifiedFleetSidebar, createElement, renderToStaticMarkup } = await loadUnifiedSidebarModule();
  const runningJob = {
    jobId: "wfjob_sidebar_1",
    pluginId: "@chengzhiyi/pi-video",
    action: "render_scene3d",
    targetNode: "peer-mini",
    sourceNode: "dev-macbook",
    state: "running" as const,
    progress: "25/100 frames",
    progressPercent: 25,
    stageLabel: "rendering",
    startedAt: 1_766_620_000_000,
    endedAt: null,
  };
  const queuedJob = {
    ...runningJob,
    jobId: "wfjob_sidebar_2",
    state: "queued" as const,
    progressPercent: 0,
  };
  const doneJob = {
    ...runningJob,
    jobId: "wfjob_sidebar_done",
    state: "done" as const,
    progressPercent: 100,
    endedAt: 1_766_620_100_000,
  };

  // Multi-machine quiet fleet with only an active workflow job surfaces the activity strip.
  const activeJobFleet = makeFleet({
    configured: true,
    localHostname: "dev-macbook",
    machines: [makeMachine("peer-mini", { name: "mac-mini", online: true })],
    pendingApprovals: [],
    delegations: [],
    jobs: [runningJob, queuedJob, doneJob],
  });
  const html = renderToStaticMarkup(
    createElement(UnifiedFleetSidebar, {
      wide: true,
      fleet: activeJobFleet,
      activeRemoteTarget: null,
      localWorkspaceBrowser: createElement("div", null, "LOCAL"),
      onSelectRemoteMachine: () => {},
      onSelectRemoteSession: () => {},
      onOpenCoordination: () => {},
    }),
  );
  assert.match(html, /activityStrip/, "active offload jobs must surface the conditional activity strip");
  assert.match(html, /2 个卸载作业运行中/, "activity strip should count queued + running offload jobs");
  assert.match(html, /data-state="ongoing"/, "active offload jobs should use ongoing dot");

  // Completed-only jobs do NOT trigger the activity strip on a quiet fleet.
  const quietDoneFleet = makeFleet({
    configured: true,
    localHostname: "dev-macbook",
    machines: [makeMachine("peer-mini", { name: "mac-mini", online: true })],
    pendingApprovals: [],
    delegations: [],
    jobs: [doneJob],
  });
  const quietHtml = renderToStaticMarkup(
    createElement(UnifiedFleetSidebar, {
      wide: true,
      fleet: quietDoneFleet,
      activeRemoteTarget: null,
      localWorkspaceBrowser: createElement("div", null, "LOCAL"),
      onSelectRemoteMachine: () => {},
      onSelectRemoteSession: () => {},
      onOpenCoordination: () => {},
    }),
  );
  assert.doesNotMatch(quietHtml, /activityStrip/, "terminal jobs alone must not show activity strip");

  // Unconfigured single-machine fleet stays 100% pass-through even if jobs contains a running entry.
  const singleMachineHtml = renderToStaticMarkup(
    createElement(UnifiedFleetSidebar, {
      wide: true,
      fleet: makeFleet({ configured: false, machines: [], jobs: [runningJob] }),
      activeRemoteTarget: null,
      localWorkspaceBrowser: createElement("div", { "data-local": "only" }, "LOCAL_ONLY"),
      onSelectRemoteMachine: () => {},
      onSelectRemoteSession: () => {},
      onOpenCoordination: () => {},
    }),
  );
  assert.equal(singleMachineHtml, '<div data-local="only">LOCAL_ONLY</div>');
});

test("approvalBadge uses high-contrast dark ink token instead of white on amber", async () => {
  const css = await readFile(join(repoRoot, "src/client/peers/UnifiedFleetSidebar.module.css"), "utf8");
  const match = /\.approvalBadge\s*\{([^}]*)\}/.exec(css);
  assert.ok(match, "expected .approvalBadge rule");
  const rule = match[1]!;
  assert.doesNotMatch(rule, /color:\s*#fff(?:fff)?\b/i, "white ink on amber-500 fails WCAG AA contrast");
  assert.match(rule, /color:\s*var\(--dsw-static-neutral-bluish-1000\)/, "expected accessible dark ink token");
});
