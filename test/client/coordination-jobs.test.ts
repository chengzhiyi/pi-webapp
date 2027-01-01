import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { build, type Plugin } from "esbuild";
import type { ReactElement, ReactNode } from "react";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import type { FleetSnapshotView } from "../../src/contracts/fleet.ts";
import type { PeerAdapterRemoteOpenResult, WorkflowJobView } from "../../src/contracts/workspace-assets.ts";
import type { HttpError } from "../../src/client/bridge/http-error.ts";

interface CoordinationJobsUiExports {
  CoordinationPanel: (props: Record<string, unknown>) => ReactNode;
  CoordinationJobCard: (props: Record<string, unknown>) => ReactElement;
  sortWorkflowJobs: (jobs: readonly WorkflowJobView[]) => WorkflowJobView[];
  formatJobBytes: (bytes: number) => string;
  createElement: typeof import("react").createElement;
  renderToStaticMarkup: typeof import("react-dom/server").renderToStaticMarkup;
}

interface BridgeJobsExports {
  PeerHttpError: new (message: string, status: number, errorCode?: string, reason?: string) => HttpError & {
    errorCode?: string;
  };
  cancelPeerJob: (jobId: string, signal?: AbortSignal) => Promise<WorkflowJobView>;
  materializePeerJob: (jobId: string, path?: string, signal?: AbortSignal) => Promise<WorkflowJobView>;
  remoteOpenPeerAsset: (
    input: { peerId: string; path: string; pluginHint?: string; sessionId?: string },
    signal?: AbortSignal,
  ) => Promise<PeerAdapterRemoteOpenResult>;
  resetAccessTokenCacheForTest: () => void;
}

const repoRoot = process.cwd();

const stubPlugin: Plugin = {
  name: "coordination-jobs-stubs",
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

async function loadUiModule(): Promise<CoordinationJobsUiExports> {
  const entry = [
    `export { CoordinationPanel, CoordinationJobCard, sortWorkflowJobs, formatJobBytes } from ${JSON.stringify(join(repoRoot, "src/client/peers/CoordinationPanel.tsx"))};`,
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
    plugins: [stubPlugin],
  });
  const mod: { exports: Partial<CoordinationJobsUiExports> } = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports as CoordinationJobsUiExports;
}

async function loadBridgeModule(): Promise<BridgeJobsExports> {
  const entry = [
    `export { PeerHttpError, cancelPeerJob, materializePeerJob, remoteOpenPeerAsset } from ${JSON.stringify(join(repoRoot, "src/client/bridge/pi-bridge.ts"))};`,
    `export { resetAccessTokenCacheForTest } from ${JSON.stringify(join(repoRoot, "src/client/bridge/access-token.ts"))};`,
  ].join("\n");
  const result = await build({
    stdin: { contents: entry, resolveDir: repoRoot, loader: "ts" },
    bundle: true,
    jsx: "automatic",
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent",
    plugins: [stubPlugin],
  });
  const mod: { exports: Partial<BridgeJobsExports> } = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports as BridgeJobsExports;
}

function makeFleet(overrides: Partial<FleetSnapshotView> = {}): FleetSnapshotView {
  return {
    configured: true,
    localHostname: "dev-macbook",
    machines: [
      {
        nodeId: "node-gpu",
        machineId: "mach-gpu",
        name: "gpu-studio",
        online: true,
        tags: ["gpu"],
        webappState: "running",
        embeddedSupported: true,
        snapshot: null,
      },
    ],
    pendingApprovals: [],
    jobs: [],
    delegations: [],
    syncedAt: "2026-12-25T00:05:00.000Z",
    ...overrides,
  };
}

function makeJob(overrides: Partial<WorkflowJobView> = {}): WorkflowJobView {
  return {
    jobId: "wfjob_01",
    pluginId: "@chengzhiyi/pi-video",
    action: "render_scene3d",
    targetNode: "node-gpu",
    sourceNode: "dev-macbook",
    state: "running",
    progress: "42/100 frames",
    progressPercent: 42,
    stageLabel: "rendering",
    heartbeatAt: 1_766_620_000_000,
    startedAt: 1_766_619_900_000,
    endedAt: null,
    ...overrides,
  };
}

function extractText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return extractText((node as { props?: { children?: unknown } }).props?.children);
  }
  return "";
}

function findElements(
  node: unknown,
  predicate: (el: { type: unknown; props: Record<string, unknown> }) => boolean,
  acc: Array<{ type: unknown; props: Record<string, unknown> }> = [],
): Array<{ type: unknown; props: Record<string, unknown> }> {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  if ("props" in node && "type" in node) {
    const el = node as { type: unknown; props: Record<string, unknown> };
    if (predicate(el)) acc.push(el);
    findElements(el.props?.children, predicate, acc);
  }
  return acc;
}

function withFakeBrowserEnv(
  run: (info: { requests: Array<{ url: string; method?: string; body?: string; auth?: string }> }) => Promise<void>,
): Promise<void> {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalLocation = (globalThis as { location?: unknown }).location;
  const originalSessionStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
  const originalFetch = globalThis.fetch;

  const validToken = "bYa5oQw0uXxOSAgqn98JS7TxeJ3FuUN8";
  const storageMap = new Map<string, string>([["pi-web-token", validToken]]);
  const requests: Array<{ url: string; method?: string; body?: string; auth?: string }> = [];

  Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: { hash: "", pathname: "/", search: "" }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    },
    configurable: true,
    writable: true,
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
      auth: headers.get("Authorization") ?? undefined,
    });
    if (url.endsWith("/cancel")) {
      return new Response(JSON.stringify(makeJob({ jobId: "wfjob_cancel/1", state: "cancelled", endedAt: 1_766_620_100_000 })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/materialize")) {
      return new Response(
        JSON.stringify(
          makeJob({
            jobId: "wfjob_mat",
            state: "done",
            endedAt: 1_766_620_200_000,
            materialization: {
              "exports/master.mp4": {
                state: "materialized",
                localPath: "exports/master.mp4",
                sha256: "a".repeat(64),
                bytes: 60 * 1024 * 1024,
              },
            },
          }),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/peers/remote-open") {
      return new Response(
        JSON.stringify({
          url: "http://127.0.0.1:45123/hosted/open?path=exports/master.mp4",
          linkType: "direct",
          targetMachineName: "gpu-studio",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "Not found", errorCode: "not_found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  return run({ requests }).finally(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "location", { value: originalLocation, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: originalSessionStorage, configurable: true, writable: true });
  });
}

test("parseBridgeEvent preserves all Phase 3 WorkflowJobView fields in fleet snapshots", () => {
  const richJob = makeJob({
    jobId: "wfjob_phase3_1",
    state: "done",
    progress: "100/100 frames",
    progressPercent: 100,
    stageLabel: "done",
    heartbeatAt: 1_766_620_500_000,
    endedAt: 1_766_620_500_000,
    outputAssets: [
      { path: "exports/teaser.mp4", sha256: "abcdef12".repeat(8), bytes: 12_980_000 },
      { path: "exports/master-4k.mov", sha256: "99887766".repeat(8), bytes: 84_000_000 },
    ],
    materialization: {
      "exports/teaser.mp4": {
        state: "materialized",
        localPath: "exports/teaser-remote-wfjob_ph.mp4",
        sha256: "abcdef12".repeat(8),
        bytes: 12_980_000,
        conflictRenamed: true,
      },
      "exports/master-4k.mov": {
        state: "remote_only",
        sha256: "99887766".repeat(8),
        bytes: 84_000_000,
      },
    },
  });

  const parsed = parseBridgeEvent({
    type: "fleet",
    snapshot: makeFleet({ jobs: [richJob] }),
  });

  assert.equal(parsed.type, "fleet");
  if (parsed.type !== "fleet") return;
  assert.deepEqual(parsed.snapshot.jobs[0], richJob);
});

test("bridge client exposes cancelPeerJob, materializePeerJob, and remoteOpenPeerAsset with proper endpoints and payloads", async () => {
  await withFakeBrowserEnv(async ({ requests }) => {
    const bridge = await loadBridgeModule();
    bridge.resetAccessTokenCacheForTest();

    const cancelled = await bridge.cancelPeerJob("wfjob_cancel/1");
    assert.equal(cancelled.state, "cancelled");

    const materializedWithPath = await bridge.materializePeerJob("wfjob_mat", "exports/master.mp4");
    assert.equal(materializedWithPath.materialization?.["exports/master.mp4"]?.state, "materialized");

    await bridge.materializePeerJob("wfjob_mat");

    const remoteOpen = await bridge.remoteOpenPeerAsset({
      peerId: "node-gpu",
      path: "exports/master.mp4",
      pluginHint: "@chengzhiyi/pi-video",
      sessionId: "sess-local-1",
    });
    assert.equal(remoteOpen.url, "http://127.0.0.1:45123/hosted/open?path=exports/master.mp4");
    assert.equal(remoteOpen.targetMachineName, "gpu-studio");

    assert.equal(requests[0]?.url, "/api/peers/jobs/wfjob_cancel%2F1/cancel");
    assert.equal(requests[0]?.method, "POST");
    assert.equal(requests[0]?.body, "{}");
    assert.match(requests[0]?.auth ?? "", /^Bearer /);

    assert.equal(requests[1]?.url, "/api/peers/jobs/wfjob_mat/materialize");
    assert.equal(requests[1]?.body, JSON.stringify({ path: "exports/master.mp4" }));

    assert.equal(requests[2]?.url, "/api/peers/jobs/wfjob_mat/materialize");
    assert.equal(requests[2]?.body, "{}");

    assert.equal(requests[3]?.url, "/api/peers/remote-open");
    assert.deepEqual(JSON.parse(requests[3]?.body ?? "{}"), {
      peerId: "node-gpu",
      path: "exports/master.mp4",
      pluginHint: "@chengzhiyi/pi-video",
      sessionId: "sess-local-1",
    });
  });
});

test("CoordinationPanel renders Section 2 between Delegations and Machine Fleet with running progress, sorting, and empty state", async () => {
  const { CoordinationPanel, sortWorkflowJobs, createElement, renderToStaticMarkup } = await loadUiModule();

  // Empty state in zh and en
  const emptyZh = renderToStaticMarkup(
    createElement(CoordinationPanel, {
      fleet: makeFleet({ jobs: [] }),
      locale: "zh",
      onClose: () => {},
      onApprove: async () => {},
      onAbortDelegation: async () => {},
      onSummarizeDelegation: () => {},
      onOpenRemoteSession: () => {},
      onOpenRemoteMachine: () => {},
    }),
  );
  assert.match(emptyZh, /算力卸载作业/);
  assert.match(emptyZh, /暂无算力卸载作业/);
  assert.ok(
    emptyZh.indexOf("跨机委派与结果汇总") < emptyZh.indexOf("算力卸载作业")
      && emptyZh.indexOf("算力卸载作业") < emptyZh.indexOf("机器态势速览"),
    "Section 2 must sit between Delegations and Machine Fleet Overview",
  );

  const emptyEn = renderToStaticMarkup(
    createElement(CoordinationPanel, {
      fleet: makeFleet({ jobs: [] }),
      locale: "en",
      onClose: () => {},
      onApprove: async () => {},
      onAbortDelegation: async () => {},
      onSummarizeDelegation: () => {},
      onOpenRemoteSession: () => {},
      onOpenRemoteMachine: () => {},
    }),
  );
  assert.match(emptyEn, /Compute offload jobs/);
  assert.match(emptyEn, /No compute offload jobs yet/);

  // Sorting: active (running/queued) before terminal, newest startedAt first
  const doneNewer = makeJob({ jobId: "wfjob_done_new", state: "done", startedAt: 5000, endedAt: 5500, progressPercent: 100 });
  const runningOlder = makeJob({ jobId: "wfjob_run_old", state: "running", startedAt: 2000, progressPercent: 42, stageLabel: "rendering" });
  const runningNewer = makeJob({ jobId: "wfjob_run_new", state: "running", startedAt: 3000, progressPercent: 18, stageLabel: "staging" });
  const queuedMid = makeJob({ jobId: "wfjob_queued", state: "queued", startedAt: 4000, progressPercent: 0, stageLabel: "queued" });
  const failedOlder = makeJob({ jobId: "wfjob_failed", state: "failed", startedAt: 1000, endedAt: 1200, error: "FFmpeg exited with code 1" });

  assert.deepEqual(
    sortWorkflowJobs([doneNewer, runningOlder, failedOlder, queuedMid, runningNewer]).map((j) => j.jobId),
    ["wfjob_run_new", "wfjob_run_old", "wfjob_queued", "wfjob_done_new", "wfjob_failed"],
  );

  // Render active job card with progressbar, route, plugin/action, and cancel button
  const activeHtml = renderToStaticMarkup(
    createElement(CoordinationPanel, {
      fleet: makeFleet({ jobs: [doneNewer, runningOlder, failedOlder] }),
      locale: "zh",
      onClose: () => {},
      onApprove: async () => {},
      onAbortDelegation: async () => {},
      onSummarizeDelegation: () => {},
      onOpenRemoteSession: () => {},
      onOpenRemoteMachine: () => {},
      onCancelJob: async () => {},
    }),
  );
  assert.match(activeHtml, /data-coordination-job="wfjob_run_old"/);
  assert.match(activeHtml, /data-active-jobs="1"/);
  assert.match(activeHtml, /pi-video · render_scene3d/);
  assert.match(activeHtml, /dev-macbook → gpu-studio/);
  assert.match(activeHtml, /role="progressbar"/);
  assert.match(activeHtml, /aria-valuenow="42"/);
  assert.match(activeHtml, /aria-valuemin="0"/);
  assert.match(activeHtml, /aria-valuemax="100"/);
  assert.match(activeHtml, /rendering · 42%/);
  assert.match(activeHtml, /取消/);
  assert.match(activeHtml, /FFmpeg exited with code 1/);
  assert.ok(
    activeHtml.indexOf('data-coordination-job="wfjob_run_old"') < activeHtml.indexOf('data-coordination-job="wfjob_done_new"'),
    "Running job must render above done job",
  );

  // Local job resolves targetNode="local" to 本机/Local and hides remote-only asset actions
  const localDone = makeJob({
    jobId: "wfjob_local_done",
    targetNode: "local",
    state: "done",
    progressPercent: 100,
    endedAt: 6000,
    outputAssets: [{ path: "exports/local.mp4", sha256: "deadbeef".repeat(8), bytes: 2_097_152 }],
  });
  const localHtml = renderToStaticMarkup(
    createElement(CoordinationPanel, {
      fleet: makeFleet({ jobs: [localDone] }),
      locale: "zh",
      onClose: () => {},
      onApprove: async () => {},
      onAbortDelegation: async () => {},
      onSummarizeDelegation: () => {},
      onOpenRemoteSession: () => {},
      onOpenRemoteMachine: () => {},
    }),
  );
  assert.match(localHtml, /dev-macbook → 本机/);
  assert.match(localHtml, /sha256: deadbeef/);
  assert.doesNotMatch(localHtml, /下载并物化/);
  assert.doesNotMatch(localHtml, /远端直开/);
  assert.doesNotMatch(localHtml, /取消/);
});

test("CoordinationPanel renders materialized, conflict-renamed, materializing, failed, and >50 MiB remote_only outputs accurately", async () => {
  const { CoordinationPanel, createElement, renderToStaticMarkup } = await loadUiModule();

  const shaVerified = "abcdef1299999999999999999999999999999999999999999999999999999999";
  const shaRenamed = "12345678aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const shaHeavy = "99887766bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const shaLoading = "55443322cccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
  const shaFailed = "11223344dddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

  const doneJob = makeJob({
    jobId: "wfjob_outputs",
    state: "done",
    progressPercent: 100,
    stageLabel: "done",
    endedAt: 1_766_620_400_000,
    outputAssets: [
      { path: "exports/preview.mp4", sha256: shaVerified, bytes: 13_002_342 },
      { path: "exports/cut.mp4", sha256: shaRenamed, bytes: 4_194_304 },
      { path: "exports/master-4k.mov", sha256: shaHeavy, bytes: 78_643_200 },
      { path: "exports/syncing.mp4", sha256: shaLoading, bytes: 62_914_560 },
      { path: "exports/broken.mp4", sha256: shaFailed, bytes: 58_720_256 },
    ],
    materialization: {
      "exports/preview.mp4": {
        state: "materialized",
        localPath: "exports/preview.mp4",
        sha256: shaVerified,
        bytes: 13_002_342,
      },
      "exports/cut.mp4": {
        state: "materialized",
        localPath: "exports/cut-remote-wfjob_ou.mp4",
        sha256: shaRenamed,
        bytes: 4_194_304,
        conflictRenamed: true,
      },
      "exports/master-4k.mov": {
        state: "remote_only",
        sha256: shaHeavy,
        bytes: 78_643_200,
      },
      "exports/syncing.mp4": {
        state: "materializing",
        sha256: shaLoading,
        bytes: 62_914_560,
      },
      "exports/broken.mp4": {
        state: "failed",
        sha256: shaFailed,
        bytes: 58_720_256,
        error: "sha256 checksum mismatch",
      },
    },
  });

  const zhHtml = renderToStaticMarkup(
    createElement(CoordinationPanel, {
      fleet: makeFleet({ jobs: [doneJob] }),
      locale: "zh",
      onClose: () => {},
      onApprove: async () => {},
      onAbortDelegation: async () => {},
      onSummarizeDelegation: () => {},
      onOpenRemoteSession: () => {},
      onOpenRemoteMachine: () => {},
      onMaterializeJob: async () => {},
      onRemoteOpenAsset: async () => {},
    }),
  );

  assert.match(zhHtml, /exports\/preview\.mp4/);
  assert.match(zhHtml, /12\.4 MB/);
  assert.match(zhHtml, /sha256: abcdef12/);
  assert.match(zhHtml, /已校验并物化/);

  assert.match(zhHtml, /exports\/cut-remote-wfjob_ou\.mp4/);
  assert.match(zhHtml, /sha256: 12345678/);
  assert.match(zhHtml, /冲突已安全重命名/);

  assert.match(zhHtml, /exports\/master-4k\.mov/);
  assert.match(zhHtml, /sha256: 99887766/);
  assert.match(zhHtml, /远端大文件 \(&gt;50 MiB\)/);
  assert.match(zhHtml, /下载并物化/);
  assert.match(zhHtml, /远端直开/);

  assert.match(zhHtml, /正在下载物化…/);
  assert.match(zhHtml, /物化失败/);
  assert.match(zhHtml, /sha256 checksum mismatch/);

  // English labels check
  const enHtml = renderToStaticMarkup(
    createElement(CoordinationPanel, {
      fleet: makeFleet({ jobs: [doneJob] }),
      locale: "en",
      onClose: () => {},
      onApprove: async () => {},
      onAbortDelegation: async () => {},
      onSummarizeDelegation: () => {},
      onOpenRemoteSession: () => {},
      onOpenRemoteMachine: () => {},
      onMaterializeJob: async () => {},
      onRemoteOpenAsset: async () => {},
    }),
  );
  assert.match(enHtml, /Verified &amp; materialized/);
  assert.match(enHtml, /Renamed to avoid overwrite/);
  assert.match(enHtml, /Remote large file \(&gt;50 MiB\)/);
  assert.match(enHtml, /Materializing…/);
  assert.match(enHtml, /Materialization failed/);
  assert.match(enHtml, /Download &amp; materialize/);
  assert.match(enHtml, /Open on remote/);
});

test("CoordinationJobCard button handlers invoke onCancelJob, onMaterializeJob, and onRemoteOpenAsset with exact arguments", async () => {
  const { CoordinationJobCard } = await loadUiModule();
  const fleet = makeFleet();

  const cancelledIds: string[] = [];
  const runningTree = CoordinationJobCard({
    job: makeJob({ jobId: "wfjob_live", state: "running" }),
    fleet,
    locale: "zh",
    busyKeys: {},
    errors: {},
    onCancelJob: (jobId: string) => {
      cancelledIds.push(jobId);
    },
    onMaterializeJob: () => {},
    onRemoteOpenAsset: () => {},
  });
  const cancelButtons = findElements(runningTree, (el) => typeof el.props.onClick === "function" && extractText(el) === "取消");
  assert.equal(cancelButtons.length, 1);
  (cancelButtons[0]!.props.onClick as () => void)();
  assert.deepEqual(cancelledIds, ["wfjob_live"]);

  const materializedCalls: Array<{ jobId: string; path?: string }> = [];
  const remoteOpenCalls: Array<{ peerId: string; path: string; pluginHint?: string }> = [];
  const sha = "feedface".repeat(8);
  const heavyJob = makeJob({
    jobId: "wfjob_heavy",
    pluginId: "@chengzhiyi/pi-video",
    targetNode: "node-gpu",
    state: "done",
    endedAt: 1_766_620_999_000,
    outputAssets: [{ path: "exports/heavy.mov", sha256: sha, bytes: 90 * 1024 * 1024 }],
    materialization: {
      "exports/heavy.mov": { state: "remote_only", sha256: sha, bytes: 90 * 1024 * 1024 },
    },
  });
  const doneTree = CoordinationJobCard({
    job: heavyJob,
    fleet,
    locale: "zh",
    busyKeys: {},
    errors: {},
    onCancelJob: () => {},
    onMaterializeJob: (jobId: string, path?: string) => {
      materializedCalls.push({ jobId, path });
    },
    onRemoteOpenAsset: (input: { peerId: string; path: string; pluginHint?: string }) => {
      remoteOpenCalls.push(input);
    },
  });

  const materializeBtns = findElements(doneTree, (el) => typeof el.props.onClick === "function" && extractText(el) === "下载并物化");
  const remoteOpenBtns = findElements(doneTree, (el) => typeof el.props.onClick === "function" && extractText(el) === "远端直开");
  assert.equal(materializeBtns.length, 1);
  assert.equal(remoteOpenBtns.length, 1);
  assert.equal(materializeBtns[0]!.props.disabled, false);

  (materializeBtns[0]!.props.onClick as () => void)();
  (remoteOpenBtns[0]!.props.onClick as () => void)();

  assert.deepEqual(materializedCalls, [{ jobId: "wfjob_heavy", path: "exports/heavy.mov" }]);
  assert.deepEqual(remoteOpenCalls, [{
    peerId: "node-gpu",
    path: "exports/heavy.mov",
    pluginHint: "@chengzhiyi/pi-video",
  }]);

  // While materializing, the download & materialize button must be disabled.
  const materializingTree = CoordinationJobCard({
    job: makeJob({
      ...heavyJob,
      materialization: {
        "exports/heavy.mov": { state: "materializing", sha256: sha, bytes: 90 * 1024 * 1024 },
      },
    }),
    fleet,
    locale: "zh",
    busyKeys: {},
    errors: {},
    onCancelJob: () => {},
    onMaterializeJob: () => {},
    onRemoteOpenAsset: () => {},
  });
  const disabledMatBtns = findElements(materializingTree, (el) => typeof el.props.onClick === "function" && extractText(el) === "下载并物化");
  assert.equal(disabledMatBtns.length, 1);
  assert.equal(disabledMatBtns[0]!.props.disabled, true);
});

test("PeerDelegateToolCard warning statusBadge uses high-contrast dark ink on amber-500 matching CoordinationPanel", async () => {
  const css = await readFile(join(repoRoot, "src/client/peers/PeerDelegateToolCard.module.css"), "utf8");
  const match = /\.statusBadge\[data-state="warning"\]\s*\{([^}]*)\}/.exec(css);
  assert.ok(match, "expected .statusBadge[data-state=\"warning\"] rule");
  const rule = match[1]!;
  assert.match(rule, /background:\s*var\(--dsw-alias-state-warn-primary\)/, "expected amber primary background");
  assert.match(rule, /color:\s*var\(--dsw-static-neutral-bluish-1000\)/, "expected dark ink text for WCAG AA contrast");
});
