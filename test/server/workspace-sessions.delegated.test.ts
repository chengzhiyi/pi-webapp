import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentSession, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import {
  DELEGATED_ENTRY_TYPE,
  DELEGATED_RETENTION_MS,
  InteractionAlreadyResolvedError,
  buildDelegatedSummary,
  extractDelegatedMetadata,
  formatDelegatedTitle,
} from "../../src/server/sessions/delegated-sessions.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { PeerTrustStore } from "../../src/plugins/builtin/server.ts";
import type { BridgeEvent } from "../../src/server/transport/bridge.ts";

interface HeldRequest {
  body: string;
  aborted: Promise<void>;
  finish(text: string): void;
  fail(message: string): void;
}

async function startMockOpenAIServer() {
  const queue: HeldRequest[] = [];
  const waiters: Array<(req: HeldRequest) => void> = [];
  const sockets = new Set<import("node:net").Socket>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      let resolveAborted!: () => void;
      const aborted = new Promise<void>(resolve => { resolveAborted = resolve; });
      let settled = false;
      res.on("close", () => {
        if (!settled) resolveAborted();
      });
      const held: HeldRequest = {
        body: Buffer.concat(chunks).toString("utf8"),
        aborted,
        finish(text: string) {
          if (settled || res.destroyed) return;
          settled = true;
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          const created = Math.floor(Date.now() / 1000);
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion.chunk",
            created,
            model: "mock-1",
            choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion.chunk",
            created,
            model: "mock-1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        },
        fail(message: string) {
          if (settled || res.destroyed) return;
          settled = true;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message, type: "server_error" } }));
        },
      };
      const waiter = waiters.shift();
      if (waiter) waiter(held);
      else queue.push(held);
    });
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  return {
    baseUrl,
    nextRequest(): Promise<HeldRequest> {
      const existing = queue.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise<HeldRequest>(resolve => waiters.push(resolve));
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function setupEnv(baseUrl: string) {
  const root = await mkdtemp(join(tmpdir(), "pi-delegated-"));
  const agentDir = join(root, "agent");
  const wsA = join(root, "ws-a");
  const wsB = join(root, "ws-b");
  await mkdir(agentDir, { recursive: true });
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await writeFile(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        name: "Mock Provider",
        baseUrl,
        api: "openai-completions",
        models: [{ id: "mock-1", name: "Mock 1", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({
    mock: { type: "api_key", key: "local-test-key" },
  }));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "mock",
    defaultModel: "mock-1",
  }));

  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedPlugins = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  const savedNoProxy = process.env.NO_PROXY;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  process.env.NO_PROXY = savedNoProxy ? `${savedNoProxy},127.0.0.1,localhost` : "127.0.0.1,localhost";

  return {
    root,
    agentDir,
    wsA,
    wsB,
    async cleanup() {
      if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgent;
      if (savedPlugins === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = savedPlugins;
      if (savedNoProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = savedNoProxy;
      await rm(root, { recursive: true, force: true });
    },
  };
}

function makeTool(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `Mock tool ${name}`,
    parameters: { type: "object", properties: {} } as never,
    async execute() {
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("delegated helpers format titles without double prefix, summarize cleanly, and extract persisted metadata", () => {
  assert.equal(formatDelegatedTitle("Run tests"), "[委派] Run tests");
  assert.equal(formatDelegatedTitle("[委派] Run tests"), "[委派] Run tests");
  assert.equal(formatDelegatedTitle("[委派] [委派] Run tests"), "[委派] Run tests");
  assert.equal(formatDelegatedTitle("  "), "[委派]");

  assert.equal(buildDelegatedSummary("  hello   world  "), "hello world");
  const long = "a".repeat(500);
  const summarized = buildDelegatedSummary(long, 40);
  assert.ok(summarized.length <= 40);
  assert.ok(summarized.endsWith("…"));

  assert.equal(DELEGATED_ENTRY_TYPE, "pi-web-delegated");
  assert.equal(DELEGATED_RETENTION_MS, 10 * 60_000);
  assert.deepEqual(
    extractDelegatedMetadata([
      {
        type: "custom",
        id: "e1",
        parentId: null,
        timestamp: "2026-12-25T00:00:00.000Z",
        customType: DELEGATED_ENTRY_TYPE,
        data: { fromMachineName: "MacBook Pro", parentSessionId: "parent-1", hop: 1, title: "[委派] Run tests", workspaceId: "ws-1" },
      },
    ]),
    { fromMachineName: "MacBook Pro", parentSessionId: "parent-1", hop: 1, title: "[委派] Run tests", workspaceId: "ws-1" },
  );
  assert.equal(extractDelegatedMetadata([]), undefined);

  const err = new InteractionAlreadyResolvedError();
  assert.equal(err.status, 409);
  assert.equal(err.errorCode, "already_resolved");
});

test("openDelegated runs non-intrusively in background, enforces hop<=1 while keeping standard tools, and persists metadata", { timeout: 15_000 }, async () => {
  const mock = await startMockOpenAIServer();
  const env = await setupEnv(mock.baseUrl);
  const events: BridgeEvent[] = [];
  const toolCalls: Array<{ delegated: boolean }> = [];
  let sessionsChanged = 0;

  const host = new WorkspaceSessions(
    event => events.push(event),
    () => undefined,
    () => false,
    () => undefined,
    undefined,
    () => { sessionsChanged++; },
    ({ delegated }) => {
      toolCalls.push({ delegated });
      return [makeTool("peer_delegate"), makeTool("helper_tool")];
    },
  );

  try {
    await host.open(env.wsA, "new");
    const foreground = host.session!;
    const foregroundId = foreground.sessionManager.getSessionId();
    assert.ok(foreground.getActiveToolNames().includes("peer_delegate"), "foreground session keeps peer_delegate");

    events.length = 0;
    const changedBefore = sessionsChanged;
    const reqPromise = mock.nextRequest();
    const opened = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Run tests",
      prompt: "echo hi",
      fromMachineName: "MacBook Pro",
      parentSessionId: "parent-abc",
    });

    assert.equal(opened.title, "[委派] Run tests");
    assert.equal(opened.workspaceId, "ws-a");
    assert.equal(opened.status, "running");
    assert.notEqual(opened.sessionId, foregroundId);
    assert.equal(host.session, foreground, "openDelegated must never call activate or switch foreground session");
    assert.ok(sessionsChanged > changedBefore, "onSessionsChanged must fire for background delegated session");
    assert.ok(events.every(e => e.type !== "snapshot" && e.type !== "stream"), "background delegation cannot emit foreground events");

    assert.deepEqual(toolCalls, [{ delegated: false }, { delegated: true }]);

    const delegatedRuntime = (host as unknown as { runtimes: Map<string, { session: typeof foreground }> }).runtimes.get(opened.sessionId)!;
    const activeTools = delegatedRuntime.session.getActiveToolNames();
    assert.equal(activeTools.includes("peer_delegate"), false, "strict hop<=1 must remove peer_delegate");
    assert.equal(activeTools.includes("helper_tool"), true, "non-delegate custom tools remain active");
    for (const standard of ["read", "bash", "edit", "write"]) {
      assert.equal(activeTools.includes(standard), true, `Decision 1A requires standard tool '${standard}' to stay active`);
    }

    const retained = host.retainedSessions().find(item => item.sessionId === opened.sessionId);
    assert.ok(retained, "delegated session must appear in retainedSessions()");
    assert.equal(retained.name, "[委派] Run tests");
    assert.deepEqual(retained.delegated, { fromMachineName: "MacBook Pro", parentSessionId: "parent-abc" });
    assert.ok(retained.path, "delegated session must be persisted");

    const req = await reqPromise;
    assert.ok(req.body.includes("echo hi"));
    req.finish("All 42 tests passed.");

    await waitFor(() => host.delegatedSessionStatus(opened.sessionId)?.state === "done", 5_000, "delegated completion");
    const status = host.delegatedSessionStatus(opened.sessionId)!;
    assert.equal(status.sessionId, opened.sessionId);
    assert.equal(status.state, "done");
    assert.equal(status.lastAssistantText, "All 42 tests passed.");
    assert.equal(status.summary, "All 42 tests passed.");
    assert.ok(status.updatedAt);
    assert.equal(status.error, undefined);

    const fileText = await readFile(retained.path!, "utf8");
    assert.ok(fileText.includes(DELEGATED_ENTRY_TYPE));
    assert.ok(fileText.includes("MacBook Pro"));
  } finally {
    await host.dispose();
    await env.cleanup();
    await mock.close();
  }
});

test("resolveInteraction targets background delegated sessions and returns 409 already_resolved on duplicates", { timeout: 15_000 }, async () => {
  const mock = await startMockOpenAIServer();
  const env = await setupEnv(mock.baseUrl);
  const host = new WorkspaceSessions(() => {}, () => undefined);

  try {
    await host.open(env.wsA, "new");
    const foreground = host.session!;

    const reqPromise = mock.nextRequest();
    const opened = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Approval task",
      prompt: "run command",
      fromMachineName: "Mac Mini",
    });
    const req = await reqPromise;

    const requestId = randomUUID();
    const interactionPromise = host.requestInteraction({
      requestId,
      sessionId: opened.sessionId,
      pluginId: BUILTIN_IDS.terminal,
      kind: "terminal_input_approval",
      data: { title: "Run npm test", summary: "npm test", command: "npm test" },
    });

    await waitFor(() => host.delegatedSessionStatus(opened.sessionId)?.pendingApprovals.length === 1, 2_000, "pending approval");
    const waitingStatus = host.delegatedSessionStatus(opened.sessionId)!;
    assert.equal(waitingStatus.state, "awaiting_approval");
    assert.equal(waitingStatus.pendingApprovals[0]?.requestId, requestId);
    assert.equal(host.session, foreground);

    // Resolve background session B's interaction while foreground session A remains active.
    host.resolveInteraction(opened.sessionId, BUILTIN_IDS.terminal, requestId, { allow: true });
    assert.deepEqual(await interactionPromise, { allow: true });
    assert.equal(host.delegatedSessionStatus(opened.sessionId)?.state, "running");
    assert.equal(host.delegatedSessionStatus(opened.sessionId)?.pendingApprovals.length, 0);

    // Duplicate resolution must throw InteractionAlreadyResolvedError (409).
    assert.throws(
      () => host.resolveInteraction(opened.sessionId, BUILTIN_IDS.terminal, requestId, { allow: true }),
      (error: unknown) => error instanceof InteractionAlreadyResolvedError
        && error.status === 409
        && error.errorCode === "already_resolved",
    );

    // Absent requestId also throws InteractionAlreadyResolvedError (409).
    assert.throws(
      () => host.resolveInteraction(opened.sessionId, BUILTIN_IDS.terminal, randomUUID(), { allow: true }),
      (error: unknown) => error instanceof InteractionAlreadyResolvedError
        && error.status === 409
        && error.errorCode === "already_resolved",
    );

    req.finish("Approved and done.");
    await waitFor(() => host.delegatedSessionStatus(opened.sessionId)?.state === "done", 5_000, "delegated done");
  } finally {
    await host.dispose();
    await env.cleanup();
    await mock.close();
  }
});

test("eviction protection keeps running, awaiting-approval, and recently completed delegated sessions alive for 10 minutes", { timeout: 15_000 }, async () => {
  const mock = await startMockOpenAIServer();
  const env = await setupEnv(mock.baseUrl);
  const host = new WorkspaceSessions(
    () => {},
    () => undefined,
    () => false,
    () => undefined,
    undefined,
    undefined,
    [],
    undefined,
    { maxRetainedIdleSessions: 0 },
  );
  const realNow = Date.now;

  try {
    await host.open(env.wsA, "new");

    // 1. Running delegated session
    const runReqP = mock.nextRequest();
    const running = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Running",
      prompt: "run 1",
      fromMachineName: "Node A",
    });
    const runReq = await runReqP;

    // 2. Delegated session awaiting approval
    const waitReqP = mock.nextRequest();
    const waiting = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Waiting",
      prompt: "run 2",
      fromMachineName: "Node A",
    });
    const waitReq = await waitReqP;
    const waitApprovalId = randomUUID();
    const waitApproval = host.requestInteraction({
      requestId: waitApprovalId,
      sessionId: waiting.sessionId,
      pluginId: BUILTIN_IDS.terminal,
      kind: "terminal_input_approval",
      data: { title: "Confirm", summary: "ok" },
    });

    // 3. Completed delegated session within DELEGATED_RETENTION_MS
    const doneReqP = mock.nextRequest();
    const done = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Done",
      prompt: "run 3",
      fromMachineName: "Node A",
    });
    const doneReq = await doneReqP;
    doneReq.finish("Completed summary");
    await waitFor(() => host.delegatedSessionStatus(done.sessionId)?.state === "done", 5_000, "done completion");

    // Trigger evictIdleRuntimes via activating a new foreground session (maxRetainedIdleSessions = 0).
    await host.open(env.wsB, "new");

    const retainedIds = new Set(host.retainedSessions().map(item => item.sessionId));
    assert.ok(retainedIds.has(running.sessionId), "running delegated session must not be evicted");
    assert.ok(retainedIds.has(waiting.sessionId), "awaiting-approval delegated session must not be evicted");
    assert.ok(retainedIds.has(done.sessionId), "completed delegated session within 10 min must not be evicted");
    assert.equal(host.delegatedSessionStatus(done.sessionId)?.summary, "Completed summary");

    // Closing the completed runtime manually still preserves recent-summary fallback for 10 min.
    await host.discard(done.sessionId);
    assert.equal(host.retainedSessions().some(item => item.sessionId === done.sessionId), false);
    const cached = host.delegatedSessionStatus(done.sessionId);
    assert.ok(cached);
    assert.equal(cached.state, "done");
    assert.equal(cached.summary, "Completed summary");
    assert.equal(cached.lastAssistantText, "Completed summary");

    // Once past DELEGATED_RETENTION_MS, cached fallback expires and completed runtime can be evicted.
    const expiredReqP = mock.nextRequest();
    const expired = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Expired",
      prompt: "run 4",
      fromMachineName: "Node A",
    });
    const expiredReq = await expiredReqP;
    expiredReq.finish("Old summary");
    await waitFor(() => host.delegatedSessionStatus(expired.sessionId)?.state === "done", 5_000, "expired completion");

    const futureNow = realNow() + DELEGATED_RETENTION_MS + 1_000;
    Date.now = () => futureNow;
    try {
      await host.open(env.wsA, "new");
      assert.equal(host.retainedSessions().some(item => item.sessionId === expired.sessionId), false, "completed delegated session past 10 min should be evicted");
      assert.equal(host.delegatedSessionStatus(done.sessionId), null, "recent summary cache expires after 10 min");
    } finally {
      Date.now = realNow;
    }

    host.resolveInteraction(waiting.sessionId, BUILTIN_IDS.terminal, waitApprovalId, { allow: false });
    await waitApproval;
    waitReq.finish("done");
    runReq.finish("done");
  } finally {
    Date.now = realNow;
    await host.dispose();
    await env.cleanup();
    await mock.close();
  }
});

test("abortDelegated aborts an in-flight delegated session and marks state aborted", { timeout: 15_000 }, async () => {
  const mock = await startMockOpenAIServer();
  const env = await setupEnv(mock.baseUrl);
  const host = new WorkspaceSessions(() => {}, () => undefined);

  try {
    await host.open(env.wsA, "new");
    const reqPromise = mock.nextRequest();
    const opened = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Long job",
      prompt: "run forever",
      fromMachineName: "Laptop",
    });
    const req = await reqPromise;

    const aborted = await host.abortDelegated(opened.sessionId);
    assert.deepEqual(aborted, { ok: true, state: "aborted" });
    await req.aborted;

    const status = host.delegatedSessionStatus(opened.sessionId);
    assert.ok(status);
    assert.equal(status.state, "aborted");
    assert.equal(status.error, undefined);
    assert.ok(status.updatedAt);

    // Aborting a delegated session with an unresolved pending approval clears pendingApprovals from cached summary.
    const pendingReqP = mock.nextRequest();
    const pendingOpened = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Pending then abort",
      prompt: "wait for approval",
      fromMachineName: "Laptop",
    });
    const pendingReq = await pendingReqP;
    const pendingApproval = host.requestInteraction({
      requestId: randomUUID(),
      sessionId: pendingOpened.sessionId,
      pluginId: BUILTIN_IDS.terminal,
      kind: "terminal_input_approval",
      data: { title: "Approve", summary: "run cmd" },
    }).catch(() => undefined);
    await waitFor(() => host.delegatedSessionStatus(pendingOpened.sessionId)?.pendingApprovals.length === 1, 2_000, "pending approval before abort");
    assert.deepEqual(await host.abortDelegated(pendingOpened.sessionId), { ok: true, state: "aborted" });
    await pendingReq.aborted;
    const recentAfterAbort = (host as unknown as {
      recentDelegations: Map<string, { record: { state: string; pendingApprovals: unknown[] } }>;
    }).recentDelegations.get(pendingOpened.sessionId)?.record;
    assert.ok(recentAfterAbort, "abortDelegated should cache aborted delegated summary");
    assert.equal(recentAfterAbort.state, "aborted");
    assert.deepEqual(recentAfterAbort.pendingApprovals, [], "abortDelegated must clear stale pending approvals in cached summary");
    await host.discard(pendingOpened.sessionId);
    await pendingApproval;

    const failReqP = mock.nextRequest();
    const failing = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Failing job",
      prompt: "trigger error",
      fromMachineName: "Laptop",
    });
    const failReq = await failReqP;
    failReq.fail("Simulated upstream failure");
    await waitFor(() => host.delegatedSessionStatus(failing.sessionId)?.state === "failed", 5_000, "delegated failure");
    const failedStatus = host.delegatedSessionStatus(failing.sessionId)!;
    assert.equal(failedStatus.state, "failed");
    assert.ok(failedStatus.error && failedStatus.error.length > 0);
    assert.ok(failedStatus.summary.length > 0);

    // Calling abortDelegated on an already-failed session preserves its terminal state and updatedAt.
    assert.deepEqual(await host.abortDelegated(failing.sessionId), { ok: true, state: "failed" });
    assert.equal(host.delegatedSessionStatus(failing.sessionId)?.state, "failed");
    assert.equal(host.delegatedSessionStatus(failing.sessionId)?.updatedAt, failedStatus.updatedAt);

    // Calling abortDelegated on an already-done session preserves state: "done" and updatedAt.
    const doneReqP = mock.nextRequest();
    const doneSession = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Already done",
      prompt: "finish quickly",
      fromMachineName: "Laptop",
    });
    const doneReq = await doneReqP;
    doneReq.finish("Finished cleanly");
    await waitFor(() => host.delegatedSessionStatus(doneSession.sessionId)?.state === "done", 5_000, "delegated done");
    const doneBeforeAbort = host.delegatedSessionStatus(doneSession.sessionId)!;
    assert.deepEqual(await host.abortDelegated(doneSession.sessionId), { ok: true, state: "done" });
    assert.equal(host.delegatedSessionStatus(doneSession.sessionId)?.state, "done");
    assert.equal(host.delegatedSessionStatus(doneSession.sessionId)?.updatedAt, doneBeforeAbort.updatedAt);

    assert.equal(await host.abortDelegated("missing-session"), null);

    // If dispose() runs while abortDelegated is awaiting session.abort(), recentDelegations must stay empty.
    const racingReqP = mock.nextRequest();
    const racing = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Dispose race",
      prompt: "race dispose",
      fromMachineName: "Laptop",
    });
    await racingReqP;
    const racingRuntime = (host as unknown as { runtimes: Map<string, { session: AgentSession }> }).runtimes.get(racing.sessionId)!;
    const origAbort = racingRuntime.session.abort.bind(racingRuntime.session);
    let disposedOnce = false;
    racingRuntime.session.abort = async () => {
      await origAbort();
      if (!disposedOnce) {
        disposedOnce = true;
        await host.dispose();
      }
    };
    assert.deepEqual(await host.abortDelegated(racing.sessionId), { ok: true, state: "aborted" });
    assert.equal(host.delegatedSessionStatus(racing.sessionId), null, "abortDelegated must not repopulate recentDelegations after dispose()");
  } finally {
    await host.dispose();
    await env.cleanup();
    await mock.close();
  }
});

test("openDelegated removes and closes the runtime if setModel throws during post-replace setup", { timeout: 15_000 }, async () => {
  const mock = await startMockOpenAIServer();
  const env = await setupEnv(mock.baseUrl);
  const host = new WorkspaceSessions(() => {}, () => undefined);
  const origSetModel = AgentSession.prototype.setModel;

  try {
    await host.open(env.wsA, "new");
    const foreground = host.session!;
    const beforeIds = new Set(host.retainedSessions().map(item => item.sessionId));

    AgentSession.prototype.setModel = async function setModelFail() {
      throw new Error("Simulated setModel failure");
    };
    await assert.rejects(
      host.openDelegated(env.wsA, {
        workspaceId: "ws-a",
        title: "Bad model",
        prompt: "should not start",
        model: "mock/mock-1",
        fromMachineName: "Laptop",
      }),
      /Simulated setModel failure/,
    );

    assert.equal(host.session, foreground, "foreground session stays untouched");
    const afterIds = new Set(host.retainedSessions().map(item => item.sessionId));
    assert.deepEqual(afterIds, beforeIds, "failed openDelegated must not leak an un-evictable runtime");
  } finally {
    AgentSession.prototype.setModel = origSetModel;
    await host.dispose();
    await env.cleanup();
    await mock.close();
  }
});

test("onSessionClosed clears PeerTrustStore on discard, reload, idle eviction, and dispose without affecting live sessions", { timeout: 15_000 }, async () => {
  const mock = await startMockOpenAIServer();
  const env = await setupEnv(mock.baseUrl);
  const trust = new PeerTrustStore();
  const closedIds: string[] = [];
  const host = new WorkspaceSessions(
    () => {},
    () => undefined,
    () => false,
    () => undefined,
    undefined,
    undefined,
    [],
    undefined,
    {
      maxRetainedIdleSessions: 0,
      onSessionClosed: (sessionId) => {
        closedIds.push(sessionId);
        trust.clearSession(sessionId);
      },
    },
  );

  try {
    // 1. Persisted session in wsA (becomes idle-evictable once wsB activates)
    await host.open(env.wsA, "new");
    const evictId = host.session!.sessionManager.getSessionId();
    const reqA = mock.nextRequest();
    await host.send("persist wsA");
    (await reqA).finish("done A");
    await waitFor(() => host.session?.isIdle === true, 5_000, "wsA idle");
    trust.trust(evictId, "peer-1");

    // 2. Background session to discard explicitly
    const reqDiscard = mock.nextRequest();
    const discarded = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Discard target",
      prompt: "run discard",
      fromMachineName: "Node A",
    });
    (await reqDiscard).finish("done discard");
    await waitFor(() => host.delegatedSessionStatus(discarded.sessionId)?.state === "done", 5_000, "discard idle");
    trust.trust(discarded.sessionId, "peer-1");

    await host.discard(discarded.sessionId);
    assert.ok(closedIds.includes(discarded.sessionId), "discard must fire onSessionClosed");
    assert.equal(trust.isTrusted(discarded.sessionId, "peer-1"), false, "discard must clear closed session trust");
    assert.equal(trust.isTrusted(evictId, "peer-1"), true, "discard must preserve other live sessions' trust");

    // 3. Activate wsB -> evicts idle persisted wsA (maxRetainedIdleSessions = 0)
    await host.open(env.wsB, "new");
    const activeId = host.session!.sessionManager.getSessionId();
    trust.trust(activeId, "peer-2");
    assert.ok(closedIds.includes(evictId), "idle eviction must fire onSessionClosed");
    assert.equal(trust.isTrusted(evictId, "peer-1"), false, "idle eviction must clear evicted session trust");
    assert.equal(trust.isTrusted(activeId, "peer-2"), true, "active session trust must remain intact after evicting wsA");

    // 4. Reload active session -> closes old runtime and clears its trust
    const closedBeforeReload = closedIds.length;
    await host.reload();
    assert.ok(closedIds.slice(closedBeforeReload).includes(activeId), "reload must fire onSessionClosed");
    assert.equal(trust.isTrusted(activeId, "peer-2"), false, "reload must clear reloaded session trust");

    // 5. Dispose clears remaining live sessions' trust
    trust.trust(activeId, "peer-3");
    const closedBeforeDispose = closedIds.length;
    await host.dispose();
    assert.ok(closedIds.slice(closedBeforeDispose).includes(activeId), "dispose must fire onSessionClosed");
    assert.equal(trust.isTrusted(activeId, "peer-3"), false, "dispose must clear session trust");
  } finally {
    await host.dispose();
    await env.cleanup();
    await mock.close();
  }
});

test("reopening or reloading a persisted delegated session preserves hop<=1 without pinning it", { timeout: 15_000 }, async () => {
  const mock = await startMockOpenAIServer();
  const env = await setupEnv(mock.baseUrl);
  const toolCalls: Array<{ delegated: boolean }> = [];
  const host = new WorkspaceSessions(
    () => {},
    () => undefined,
    () => false,
    () => undefined,
    undefined,
    undefined,
    ({ delegated }) => {
      toolCalls.push({ delegated });
      return [makeTool("peer_delegate"), makeTool("helper_tool")];
    },
    undefined,
    { maxRetainedIdleSessions: 0 },
  );

  let hostReopened: WorkspaceSessions | null = null;
  try {
    await host.open(env.wsA, "new");
    const reqPromise = mock.nextRequest();
    const opened = await host.openDelegated(env.wsA, {
      workspaceId: "ws-a",
      title: "Persisted delegated task",
      prompt: "run delegated task",
      fromMachineName: "MacBook Pro",
      parentSessionId: "parent-persist",
    });
    const req = await reqPromise;
    req.finish("Finished task.");
    await waitFor(() => host.delegatedSessionStatus(opened.sessionId)?.state === "done", 5_000, "delegated done");

    const sessionFile = host.retainedSessions().find(item => item.sessionId === opened.sessionId)?.path;
    assert.ok(sessionFile, "delegated session must persist a .jsonl file");

    // 1. Activate the delegated session and reload() it in place -> peer_delegate must remain absent.
    await host.open(env.wsA, { sessionId: opened.sessionId });
    const callsBeforeReload = toolCalls.length;
    await host.reload();
    assert.deepEqual(toolCalls.slice(callsBeforeReload), [{ delegated: true }]);
    assert.equal(host.session!.getActiveToolNames().includes("peer_delegate"), false, "reload() must keep peer_delegate disabled for delegated session");
    assert.equal(host.session!.getActiveToolNames().includes("helper_tool"), true, "non-delegate custom tools stay active after reload()");

    // Reloading dropped the in-memory runtime.delegated tracking state (not re-pinned as an active delegation).
    assert.equal(host.delegatedSessionStatus(opened.sessionId)?.sessionId, opened.sessionId);
    const reloadedRuntime = (host as unknown as { runtimes: Map<string, { delegated?: unknown }> }).runtimes.get(opened.sessionId)!;
    assert.equal(reloadedRuntime.delegated, undefined, "reload() must not re-initialize runtime.delegated");

    // 2. Reopen the persisted .jsonl file in a fresh WorkspaceSessions instance -> peer_delegate must stay absent and runtime.delegated stays undefined.
    const reopenedCalls: Array<{ delegated: boolean }> = [];
    hostReopened = new WorkspaceSessions(
      () => {},
      () => undefined,
      () => false,
      () => undefined,
      undefined,
      undefined,
      ({ delegated }) => {
        reopenedCalls.push({ delegated });
        return [makeTool("peer_delegate"), makeTool("helper_tool")];
      },
      undefined,
      { maxRetainedIdleSessions: 0 },
    );
    await hostReopened.open(env.wsA, { sessionFile });
    assert.deepEqual(reopenedCalls, [{ delegated: true }]);
    assert.equal(hostReopened.session!.getActiveToolNames().includes("peer_delegate"), false, "reopening persisted delegated .jsonl must keep peer_delegate disabled");
    assert.equal(hostReopened.session!.getActiveToolNames().includes("helper_tool"), true, "non-delegate custom tools stay active after reopen");
    assert.equal(hostReopened.delegatedSessionStatus(opened.sessionId), null, "reopened historical session must not populate recentDelegations");

    // Historical reopened session must also be normally evictable (not pinned by runtime.delegated).
    await hostReopened.open(env.wsB, "new");
    assert.deepEqual(reopenedCalls, [{ delegated: true }, { delegated: false }]);
    assert.equal(hostReopened.session!.getActiveToolNames().includes("peer_delegate"), true, "unrelated session keeps peer_delegate");
    assert.equal(hostReopened.retainedSessions().some(item => item.sessionId === opened.sessionId), false, "reopened historical delegated session must remain normally evictable");
  } finally {
    await hostReopened?.dispose();
    await host.dispose();
    await env.cleanup();
    await mock.close();
  }
});
