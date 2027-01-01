import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { build, type Plugin } from "esbuild";
import type { ReactNode } from "react";
import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import {
  PEER_DELEGATE_APPROVAL,
  type FleetSnapshotView,
  type PeerDelegateApprovalData,
  type PeerDelegationRecord,
} from "../../src/contracts/fleet.ts";
import { BUILTIN_IDS } from "../../src/contracts/plugins.ts";
import type { ViewBlock, ViewMessage } from "../../src/contracts/bridge-contract.ts";
import type { HttpError } from "../../src/client/bridge/http-error.ts";

interface PeerCoordinationUiExports {
  parsePeerDelegateApproval: (
    request: WebInteraction | undefined,
  ) => (PeerDelegateApprovalData & { requestId: string }) | null;
  PeerDelegateApproval: (props: Record<string, unknown>) => ReactNode;
  formatDelegationHandbackPrompt: (record: PeerDelegationRecord, locale: "zh" | "en") => string;
  PeerDelegateToolCard: (props: Record<string, unknown>) => ReactNode;
  CoordinationPanel: (props: Record<string, unknown>) => ReactNode;
  submitRemoteApprovalAction: (input: {
    approval: FleetSnapshotView["pendingApprovals"][number];
    allow: boolean;
    locale: "zh" | "en";
    onApprove: (payload: {
      peerId: string;
      sessionId: string;
      approvalKind: "interaction" | "hosted_execute";
      requestId: string;
      pluginId?: string;
      allow: boolean;
    }) => Promise<void>;
    onRefreshFleet?: (options?: { force?: boolean }) => Promise<unknown>;
    notify?: (input: { key: string; tone: "info" | "error"; message: string }) => void;
  }) => Promise<{ status: "ok" | "already_resolved" | "error"; message?: string }>;
  createElement: typeof import("react").createElement;
  renderToStaticMarkup: typeof import("react-dom/server").renderToStaticMarkup;
}

interface BridgeExports {
  PeerHttpError: new (message: string, status: number, errorCode?: string, reason?: string) => HttpError & {
    errorCode?: string;
  };
  createFleetOrderingGuard: () => {
    startRequest(): number;
    shouldApplyRequest(seq: number): boolean;
    recordEvent(): number;
  };
  postPeerJson: <T>(path: string, body: object, signal?: AbortSignal) => Promise<T>;
  fetchFleetSnapshot: (options?: { force?: boolean }, signal?: AbortSignal) => Promise<FleetSnapshotView>;
  resetAccessTokenCacheForTest: () => void;
}

const repoRoot = process.cwd();

const stubPlugin: Plugin = {
  name: "peer-coordination-ui-stubs",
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

async function loadUiModule(): Promise<PeerCoordinationUiExports> {
  const entry = [
    `export { parsePeerDelegateApproval, PeerDelegateApproval } from ${JSON.stringify(join(repoRoot, "src/client/peers/PeerDelegateApproval.tsx"))};`,
    `export { formatDelegationHandbackPrompt, PeerDelegateToolCard } from ${JSON.stringify(join(repoRoot, "src/client/peers/PeerDelegateToolCard.tsx"))};`,
    `export { CoordinationPanel, submitRemoteApprovalAction } from ${JSON.stringify(join(repoRoot, "src/client/peers/CoordinationPanel.tsx"))};`,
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
  const mod: { exports: Partial<PeerCoordinationUiExports> } = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports as PeerCoordinationUiExports;
}

async function loadBridgeModule(): Promise<BridgeExports> {
  const entry = [
    `export { PeerHttpError, createFleetOrderingGuard, postPeerJson, fetchFleetSnapshot } from ${JSON.stringify(join(repoRoot, "src/client/bridge/pi-bridge.ts"))};`,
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
  const mod: { exports: Partial<BridgeExports> } = { exports: {} };
  new Function("require", "module", "exports", result.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports as BridgeExports;
}

function makeDelegation(overrides: Partial<PeerDelegationRecord> = {}): PeerDelegationRecord {
  return {
    peerId: "node-mini",
    peerName: "mac-mini",
    sessionId: "sess-remote-1",
    workspaceId: "ws-render",
    workspacePath: "/work/render",
    title: "Run integration tests",
    state: "done",
    summary: "All 42 checks passed on mac-mini.",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:02:00.000Z",
    unread: true,
    ...overrides,
  };
}

function makeFleet(overrides: Partial<FleetSnapshotView> = {}): FleetSnapshotView {
  return {
    configured: true,
    localHostname: "dev-macbook",
    machines: [
      {
        nodeId: "node-mini",
        name: "mac-mini",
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
    syncedAt: "2026-12-25T00:02:00.000Z",
    ...overrides,
  };
}

test("parsePeerDelegateApproval validates pluginId, kind, requestId, and payload fields", async () => {
  const { parsePeerDelegateApproval } = await loadUiModule();

  assert.equal(parsePeerDelegateApproval(undefined), null);
  assert.equal(
    parsePeerDelegateApproval({
      requestId: "req-1",
      sessionId: "sess-1",
      pluginId: "@pi-webapp/terminal",
      kind: PEER_DELEGATE_APPROVAL,
      data: { peerId: "n1", peerName: "mini", title: "T", prompt: "P" },
    }),
    null,
  );
  assert.equal(
    parsePeerDelegateApproval({
      requestId: "req-1",
      sessionId: "sess-1",
      pluginId: BUILTIN_IDS.peers,
      kind: "other_kind",
      data: { peerId: "n1", peerName: "mini", title: "T", prompt: "P" },
    }),
    null,
  );
  assert.equal(
    parsePeerDelegateApproval({
      requestId: "  ",
      sessionId: "sess-1",
      pluginId: BUILTIN_IDS.peers,
      kind: PEER_DELEGATE_APPROVAL,
      data: { peerId: "n1", peerName: "mini", title: "T", prompt: "P" },
    }),
    null,
  );
  assert.equal(
    parsePeerDelegateApproval({
      requestId: "req-bad",
      sessionId: "sess-1",
      pluginId: BUILTIN_IDS.peers,
      kind: PEER_DELEGATE_APPROVAL,
      data: { peerId: "n1", peerName: "mini", title: "", prompt: "P" },
    }),
    null,
  );
  assert.equal(
    parsePeerDelegateApproval({
      requestId: "req-bad-ws",
      sessionId: "sess-1",
      pluginId: BUILTIN_IDS.peers,
      kind: PEER_DELEGATE_APPROVAL,
      data: { peerId: "n1", peerName: "mini", title: "T", prompt: "P", workspaceId: 123 },
    }),
    null,
  );
  assert.equal(
    parsePeerDelegateApproval({
      requestId: "req-arr",
      sessionId: "sess-1",
      pluginId: BUILTIN_IDS.peers,
      kind: PEER_DELEGATE_APPROVAL,
      data: [],
    }),
    null,
  );

  assert.deepEqual(
    parsePeerDelegateApproval({
      requestId: "req-ok",
      sessionId: "sess-1",
      pluginId: BUILTIN_IDS.peers,
      kind: PEER_DELEGATE_APPROVAL,
      data: {
        peerId: "node-mini",
        peerName: "mac-mini",
        workspaceId: "ws-1",
        workspacePath: "/work/repo",
        title: "Build release",
        prompt: "Line 1\nLine 2",
      },
    }),
    {
      requestId: "req-ok",
      peerId: "node-mini",
      peerName: "mac-mini",
      workspaceId: "ws-1",
      workspacePath: "/work/repo",
      title: "Build release",
      prompt: "Line 1\nLine 2",
    },
  );

  assert.deepEqual(
    parsePeerDelegateApproval({
      requestId: "req-scratch",
      sessionId: "sess-1",
      pluginId: BUILTIN_IDS.peers,
      kind: PEER_DELEGATE_APPROVAL,
      data: {
        peerId: "node-mini",
        peerName: "mac-mini",
        title: "Quick check",
        prompt: "Inspect disk usage",
      },
    }),
    {
      requestId: "req-scratch",
      peerId: "node-mini",
      peerName: "mac-mini",
      title: "Quick check",
      prompt: "Inspect disk usage",
    },
  );
});

test("PeerDelegateApproval renders target machine, workspace or scratch, title, full prompt, and all 3 buttons", async () => {
  const { PeerDelegateApproval, createElement, renderToStaticMarkup } = await loadUiModule();
  const fullPrompt = "Step 1: run npm test\nStep 2: summarize failures with exact stack traces and line numbers";

  const zhHtml = renderToStaticMarkup(
    createElement(PeerDelegateApproval, {
      approval: {
        peerId: "node-mini",
        peerName: "mac-mini",
        workspacePath: "/work/pi-webapp",
        title: "跑全量回归测试",
        prompt: fullPrompt,
      },
      locale: "zh",
      decide: async () => {},
    }),
  );

  assert.match(zhHtml, /role="alertdialog"/);
  assert.match(zhHtml, /mac-mini/);
  assert.match(zhHtml, /\/work\/pi-webapp/);
  assert.match(zhHtml, /跑全量回归测试/);
  assert.ok(zhHtml.includes(fullPrompt), "full prompt must be rendered without truncation");
  assert.match(zhHtml, /批准执行/);
  assert.match(zhHtml, /本次主会话信任此机器/);
  assert.match(zhHtml, /拒绝/);

  const scratchEnHtml = renderToStaticMarkup(
    createElement(PeerDelegateApproval, {
      approval: {
        peerId: "node-studio",
        peerName: "studio-box",
        title: "Check GPU load",
        prompt: "Report VRAM utilization",
      },
      locale: "en",
      decide: async () => {},
    }),
  );
  assert.match(scratchEnHtml, /studio-box/);
  assert.match(scratchEnHtml, /Default scratch workspace/);
  assert.match(scratchEnHtml, /Approve/);
  assert.match(scratchEnHtml, /Trust this machine for this session/);
  assert.match(scratchEnHtml, /Deny/);
});

test("formatDelegationHandbackPrompt formats structured summaries in zh and en without fabricating fields", async () => {
  const { formatDelegationHandbackPrompt } = await loadUiModule();

  const zhDone = formatDelegationHandbackPrompt(
    makeDelegation({
      lastAssistantText: "Detailed assistant closing remark.",
      error: undefined,
    }),
    "zh",
  );
  assert.match(zhDone, /mac-mini/);
  assert.match(zhDone, /Run integration tests/);
  assert.match(zhDone, /已完成/);
  assert.match(zhDone, /All 42 checks passed on mac-mini\./);
  assert.match(zhDone, /Detailed assistant closing remark\./);
  assert.doesNotMatch(zhDone, /错误|失败原因/);

  const enFailed = formatDelegationHandbackPrompt(
    makeDelegation({
      state: "failed",
      summary: "",
      lastAssistantText: undefined,
      error: "Process exited with code 1",
    }),
    "en",
  );
  assert.match(enFailed, /mac-mini/);
  assert.match(enFailed, /Run integration tests/);
  assert.match(enFailed, /Failed/);
  assert.match(enFailed, /Process exited with code 1/);
  assert.doesNotMatch(enFailed, /Summary:|Last reply:/i);

  const deduped = formatDelegationHandbackPrompt(
    makeDelegation({
      summary: "Same text",
      lastAssistantText: "Same text",
    }),
    "en",
  );
  assert.equal(deduped.split("Same text").length - 1, 1, "must not duplicate identical summary and lastAssistantText");
});

test("PeerDelegateToolCard tracks live fleet status, offers manual summarize when finished, and shows running state without auto-summary", async () => {
  const { PeerDelegateToolCard, createElement, renderToStaticMarkup } = await loadUiModule();

  const callBlock: ViewBlock = {
    kind: "toolCall",
    toolCallId: "tc-1",
    toolName: "peer_delegate",
    text: JSON.stringify({
      peerId: "node-mini",
      workspaceId: "ws-render",
      title: "Run integration tests",
      prompt: "npm test",
    }),
  };

  // Running before result arrives (reads call JSON + fleet machine name)
  const runningHtml = renderToStaticMarkup(
    createElement(PeerDelegateToolCard, {
      call: callBlock,
      result: undefined,
      running: true,
      fleet: makeFleet(),
      locale: "zh",
      onSummarizeToChat: () => {},
      onOpenRemoteSession: () => {},
    }),
  );
  assert.match(runningHtml, /mac-mini/);
  assert.match(runningHtml, /Run integration tests/);
  assert.match(runningHtml, /运行中/);
  assert.match(runningHtml, /data-state="ongoing"/);
  assert.match(runningHtml, /切去远端看现场/);
  assert.doesNotMatch(runningHtml, /把结果汇总到当前对话/);

  // Result returned with initial status=running, while live fleet.delegations transitioned to done
  const initialResult: ViewMessage = {
    id: "msg-res-1",
    role: "tool",
    timestamp: "2026-12-25T00:00:05.000Z",
    toolCallId: "tc-1",
    toolName: "peer_delegate",
    blocks: [
      {
        kind: "text",
        text: [
          'Delegated "Run integration tests" to mac-mini (node-mini)',
          "sessionId: sess-remote-1",
          "workspace: /work/render (ws-render)",
          "status: running",
          "Use peer_session_status to check progress or peer_session_abort to stop the remote session.",
        ].join("\n"),
      },
    ],
  };

  const completedHtml = renderToStaticMarkup(
    createElement(PeerDelegateToolCard, {
      call: callBlock,
      result: initialResult,
      running: false,
      fleet: makeFleet({ delegations: [makeDelegation({ state: "done", summary: "Live fleet summary ready." })] }),
      locale: "zh",
      onSummarizeToChat: () => {},
      onOpenRemoteSession: () => {},
    }),
  );
  assert.match(completedHtml, /已完成/);
  assert.match(completedHtml, /Live fleet summary ready\./);
  assert.match(completedHtml, /把结果汇总到当前对话/);
  assert.match(completedHtml, /切去远端看现场/);

  // Awaiting approval shows warning badge and remote inspect without summarize button
  const awaitingHtml = renderToStaticMarkup(
    createElement(PeerDelegateToolCard, {
      call: callBlock,
      result: initialResult,
      running: false,
      fleet: makeFleet({ delegations: [makeDelegation({ state: "awaiting_approval", summary: "Waiting on terminal input." })] }),
      locale: "zh",
      onSummarizeToChat: () => {},
      onOpenRemoteSession: () => {},
    }),
  );
  assert.match(awaitingHtml, /等待远端审批/);
  assert.match(awaitingHtml, /data-state="warning"/);
  assert.match(awaitingHtml, /切去远端看现场/);
  assert.doesNotMatch(awaitingHtml, /把结果汇总到当前对话/);

  // Failed state in English shows Summarize to this chat and Inspect on remote
  const failedEnHtml = renderToStaticMarkup(
    createElement(PeerDelegateToolCard, {
      call: callBlock,
      result: initialResult,
      running: false,
      fleet: makeFleet({
        delegations: [makeDelegation({ state: "failed", summary: "", error: "Build failed with exit 2" })],
      }),
      locale: "en",
      onSummarizeToChat: () => {
        throw new Error("must never auto-summarize on render");
      },
      onOpenRemoteSession: () => {},
    }),
  );
  assert.match(failedEnHtml, /Failed/);
  assert.match(failedEnHtml, /Build failed with exit 2/);
  assert.match(failedEnHtml, /Summarize to this chat/);
  assert.match(failedEnHtml, /Inspect on remote/);

  // Aborted state via result.details fallback (when fleet.delegations hasn't synced the record)
  const abortedResult = {
    id: "msg-res-abort",
    role: "tool" as const,
    timestamp: "2026-12-25T00:05:00.000Z",
    toolCallId: "tc-2",
    toolName: "peer_delegate",
    blocks: [],
    details: {
      peerId: "node-mini",
      peerName: "mac-mini",
      sessionId: "sess-remote-2",
      workspaceId: "ws-render",
      workspacePath: "/work/render",
      title: "Render frames",
      status: "aborted",
      summary: "Cancelled by user.",
    },
  };
  const abortedHtml = renderToStaticMarkup(
    createElement(PeerDelegateToolCard, {
      call: callBlock,
      result: abortedResult,
      running: false,
      fleet: makeFleet({ delegations: [] }),
      locale: "zh",
      onSummarizeToChat: () => {},
      onOpenRemoteSession: () => {},
    }),
  );
  assert.match(abortedHtml, /已中止/);
  assert.match(abortedHtml, /Cancelled by user\./);
  assert.match(abortedHtml, /把结果汇总到当前对话/);
  assert.match(abortedHtml, /切去远端看现场/);

  // Declined / pre-session error (plain-text isError: true with no status/sessionId) shows error text and hides inspect button
  const declinedMessage = 'The user declined delegating "Run integration tests" to peer "mac-mini"; nothing was sent.';
  const declinedResult: ViewMessage = {
    id: "msg-res-declined",
    role: "tool",
    timestamp: "2026-12-25T00:06:00.000Z",
    toolCallId: "tc-declined",
    toolName: "peer_delegate",
    isError: true,
    blocks: [{ kind: "text", text: declinedMessage }],
  };
  const declinedHtml = renderToStaticMarkup(
    createElement(PeerDelegateToolCard, {
      call: callBlock,
      result: declinedResult,
      running: false,
      fleet: makeFleet(),
      locale: "zh",
      onSummarizeToChat: () => {},
      onOpenRemoteSession: () => {},
    }),
  );
  assert.match(declinedHtml, /失败/);
  assert.match(declinedHtml, /The user declined delegating/);
  assert.match(declinedHtml, /nothing was sent\./);
  assert.doesNotMatch(declinedHtml, /切去远端看现场/);
  assert.doesNotMatch(declinedHtml, /把结果汇总到当前对话/);

  // Pre-session call with unknown peerId (no matchedMachine and no sessionId) also hides inspect button
  const unknownPeerCall: ViewBlock = {
    kind: "toolCall",
    toolCallId: "tc-unknown",
    toolName: "peer_delegate",
    text: JSON.stringify({
      peerId: "ambiguous-name",
      title: "Build app",
      prompt: "npm run build",
    }),
  };
  const unknownPeerHtml = renderToStaticMarkup(
    createElement(PeerDelegateToolCard, {
      call: unknownPeerCall,
      result: undefined,
      running: true,
      fleet: makeFleet(),
      locale: "zh",
      onSummarizeToChat: () => {},
      onOpenRemoteSession: () => {},
    }),
  );
  assert.match(unknownPeerHtml, /运行中/);
  assert.doesNotMatch(unknownPeerHtml, /切去远端看现场/);
});

function withFakeBrowserEnv(run: (info: { requestedUrls: string[]; getTelemetryReports: () => number }) => Promise<void>): Promise<void> {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalLocation = (globalThis as { location?: unknown }).location;
  const originalSessionStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
  const originalFetch = globalThis.fetch;

  const validToken = "bYa5oQw0uXxOSAgqn98JS7TxeJ3FuUN8";
  const storageMap = new Map<string, string>([["pi-web-token", validToken]]);
  const requestedUrls: string[] = [];
  let telemetryReports = 0;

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

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    if (url === "/api/telemetry/report") {
      telemetryReports += 1;
      return new Response(JSON.stringify({ accepted: true }), { status: 202, headers: { "Content-Type": "application/json" } });
    }
    if (url === "/api/peers/sessions/approve") {
      return new Response(
        JSON.stringify({ error: "Approval already resolved", errorCode: "already_resolved" }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/peers/delegations/read") {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith("/api/peers/fleet")) {
      return new Response(JSON.stringify(makeFleet()), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  return run({ requestedUrls, getTelemetryReports: () => telemetryReports }).finally(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "location", { value: originalLocation, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: originalSessionStorage, configurable: true, writable: true });
  });
}

test("createFleetOrderingGuard lets later force refresh win when earlier GET finishes first, while blocking stale GETs after newer events", async () => {
  await withFakeBrowserEnv(async () => {
    const bridge = await loadBridgeModule();
    const guard = bridge.createFleetOrderingGuard();

    // Earlier onConnected GET starts (seq 1), then later refreshFleet({ force: true }) starts (seq 2).
    const onConnectedSeq = guard.startRequest();
    const forceRefreshSeq = guard.startRequest();

    // Cached onConnected GET resolves first -> applies.
    assert.equal(guard.shouldApplyRequest(onConnectedSeq), true);
    // Newer refreshFleet({ force: true }) resolves second -> MUST still apply (not dropped).
    assert.equal(guard.shouldApplyRequest(forceRefreshSeq), true);

    // Overlapping reverse completion: earlier GET (seq 3) resolves after newer GET (seq 4).
    const olderSeq = guard.startRequest();
    const newerSeq = guard.startRequest();
    assert.equal(guard.shouldApplyRequest(newerSeq), true);
    assert.equal(guard.shouldApplyRequest(olderSeq), false);

    // Live SSE fleet event arriving while a GET is in flight blocks that stale GET, but allows subsequent GETs.
    const inFlightSeq = guard.startRequest();
    guard.recordEvent();
    assert.equal(guard.shouldApplyRequest(inFlightSeq), false);
    const afterEventSeq = guard.startRequest();
    assert.equal(guard.shouldApplyRequest(afterEventSeq), true);
  });
});

test("bridge postPeerJson propagates structured status/errorCode (409 already_resolved) and fetchFleetSnapshot supports force refresh", async () => {
  await withFakeBrowserEnv(async ({ requestedUrls, getTelemetryReports }) => {
    const bridge = await loadBridgeModule();
    bridge.resetAccessTokenCacheForTest();

    await assert.rejects(
      () => bridge.postPeerJson("/api/peers/sessions/approve", { peerId: "node-mini", sessionId: "s1" }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error instanceof bridge.PeerHttpError);
        assert.equal((error as { status?: number }).status, 409);
        assert.equal((error as { errorCode?: string }).errorCode, "already_resolved");
        assert.match(error.message, /already resolved/i);
        return true;
      },
    );
    assert.equal(getTelemetryReports(), 0, "expected 409 already_resolved must not emit error telemetry");

    const readRes = await bridge.postPeerJson<{ ok: true }>("/api/peers/delegations/read", {
      peerId: "node-mini",
      sessionId: "s1",
    });
    assert.deepEqual(readRes, { ok: true });

    await bridge.fetchFleetSnapshot();
    await bridge.fetchFleetSnapshot({ force: true });
    assert.ok(requestedUrls.includes("/api/peers/fleet"));
    assert.ok(requestedUrls.includes("/api/peers/fleet?refresh=1"));
  });
});

test("CoordinationPanel renders pending approvals, delegations, and machine overview sections with action buttons", async () => {
  const { CoordinationPanel, createElement, renderToStaticMarkup } = await loadUiModule();

  const fleet = makeFleet({
    machines: [
      {
        nodeId: "node-mini",
        name: "mac-mini",
        online: true,
        linkType: "lan",
        rttMs: 3,
        tags: ["gpu"],
        webappState: "running",
        embeddedSupported: true,
        snapshot: {
          protocolVersion: 1,
          piWebappVersion: "0.1.70",
          embeddedStageSupported: true,
          hostname: "mini.local",
          workspaces: [{ id: "ws-render", title: "Render", path: "/work/render", available: true }],
          sessions: [
            {
              id: "sess-approve",
              workspaceId: "ws-render",
              path: "/sessions/approve.jsonl",
              name: "Deploy script",
              modified: "2026-12-25T00:01:00.000Z",
              idle: false,
              pendingApprovalCount: 1,
            },
          ],
          pendingApprovals: [
            {
              approvalKind: "hosted_execute",
              requestId: "req-remote-1",
              sessionId: "sess-approve",
              pluginId: "pi-3d",
              title: "Confirm batch render",
              summary: "Render 120 frames at 1080p",
            },
          ],
          workflowJobs: [],
          installedPlugins: [],
        },
      },
      {
        nodeId: "node-offline",
        name: "archive-box",
        online: false,
        tags: [],
        webappState: "unreachable",
        embeddedSupported: true,
        snapshot: null,
      },
    ],
    pendingApprovals: [
      {
        peerId: "node-mini",
        peerName: "mac-mini",
        approvalKind: "hosted_execute",
        requestId: "req-remote-1",
        sessionId: "sess-approve",
        pluginId: "pi-3d",
        title: "Confirm batch render",
        summary: "Render 120 frames at 1080p",
      },
    ],
    delegations: [
      makeDelegation({
        sessionId: "sess-running-1",
        title: "Run smoke suite",
        state: "running",
        summary: "Running step 2/5",
        unread: false,
      }),
      makeDelegation({
        sessionId: "sess-done-1",
        title: "Build release artifacts",
        state: "done",
        summary: "Build passed on mac-mini",
        unread: true,
      }),
    ],
  });

  const html = renderToStaticMarkup(
    createElement(CoordinationPanel, {
      fleet,
      locale: "zh",
      onClose: () => {},
      onApprove: async () => {},
      onAbortDelegation: async () => {},
      onSummarizeDelegation: () => {},
      onOpenRemoteSession: () => {},
      onOpenRemoteMachine: () => {},
    }),
  );

  assert.match(html, /跨机协调/);
  assert.match(html, /待审批跨机操作/);
  assert.match(html, /Confirm batch render/);
  assert.match(html, /Render 120 frames at 1080p/);
  assert.match(html, /批准/);
  assert.match(html, /拒绝/);
  assert.match(html, /切去现场/);

  assert.match(html, /跨机委派与结果汇总/);
  assert.match(html, /Run smoke suite/);
  assert.match(html, /Build release artifacts/);
  assert.match(html, /把结果汇总到当前对话/);
  assert.match(html, /切去远端看现场/);
  assert.match(html, /中止/);

  assert.match(html, /机器态势速览/);
  assert.match(html, /mac-mini/);
  assert.match(html, /archive-box/);
  assert.match(html, /切入工作台/);
  assert.match(html, /离线/);
});

test("submitRemoteApprovalAction handles 409 already_resolved with informative toast and forced fleet refresh", async () => {
  await withFakeBrowserEnv(async () => {
    const { submitRemoteApprovalAction } = await loadUiModule();
    const bridge = await loadBridgeModule();
    const notifications: Array<{ key: string; tone: "info" | "error"; message: string }> = [];
    const refreshCalls: Array<{ force?: boolean } | undefined> = [];

    const approval = {
      peerId: "node-mini",
      peerName: "mac-mini",
      approvalKind: "hosted_execute" as const,
      requestId: "req-stale",
      sessionId: "sess-1",
      pluginId: "pi-3d",
      title: "Stale approval",
      summary: "Already handled on peer",
    };

    const result = await submitRemoteApprovalAction({
      approval,
      allow: true,
      locale: "zh",
      onApprove: async () => {
        throw new bridge.PeerHttpError("Approval already resolved", 409, "already_resolved");
      },
      onRefreshFleet: async (options) => {
        refreshCalls.push(options);
      },
      notify: (input) => {
        notifications.push(input);
      },
    });

    assert.equal(result.status, "already_resolved");
    assert.deepEqual(refreshCalls, [{ force: true }]);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.tone, "info");
    assert.match(notifications[0]?.message ?? "", /该审批已在远端处理/);
  });
});
