import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, realpath, rm, unlink, appendFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { clearSessionIndexCache, listAllSessions, sessionIndexStats } from "../../src/server/sessions/session-index.ts";
import { sessionsForWorkspace } from "../../src/server/sessions/sessions-for-workspace.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { startBridge, type BridgeEvent, type BridgeHost } from "../../src/server/transport/bridge.ts";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import { applySessionSnapshotPatch } from "../../src/contracts/session-patch.ts";
import type { SessionView } from "../../src/contracts/bridge-contract.ts";
import { WebPluginRuntime } from "../../src/client/plugins/plugin-manager.ts";
import { conversationTurns, sameMessages, sameTurn, sameTurnResults, toolResults } from "../../src/client/conversation/model/conversation-turns.ts";
import type { ViewMessage } from "../../src/client/bridge/pi-bridge.ts";
import { clearWorkspaceSearchCache, searchWorkspaceFiles } from "../../src/plugins/builtin/files/server/workspace-search.ts";
import { workspaceGitDiff } from "../../src/plugins/builtin/git/server/workspace-git.ts";
import { workspaceGitCommitDiff } from "../../src/plugins/builtin/git/server/workspace-git-history.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";
import { ServerPerfMonitor } from "../../src/platform/telemetry/perf-monitor.ts";
import { MessageTimingTracker } from "../../src/server/sessions/message-timing.ts";
import { controlledReply } from "../helpers/controlled-reply.ts";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

function appendSyntheticTurn(manager: SessionManager, turnIndex: number, payloadSize: number, baseTime: number) {
  const toolCallId = `call-${turnIndex}`;
  manager.appendMessage({ role: "user", content: `Prompt turn ${turnIndex}`, timestamp: baseTime + turnIndex * 3 });
  manager.appendMessage({
    role: "assistant",
    content: [
      { type: "thinking", thinking: `Reasoning for turn ${turnIndex}` },
      { type: "toolCall", id: toolCallId, name: "bash", arguments: { command: `echo turn-${turnIndex}` } },
    ],
    api: "openai-responses",
    provider: "test",
    model: "test-model",
    usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: 170, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: baseTime + turnIndex * 3 + 1,
  } as Parameters<SessionManager["appendMessage"]>[0]);
  manager.appendMessage({
    role: "toolResult",
    toolCallId,
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: `user output ${"x".repeat(payloadSize)}` }],
    timestamp: baseTime + turnIndex * 3 + 1,
  } as Parameters<SessionManager["appendMessage"]>[0]);
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: `Completed turn ${turnIndex}` }],
    api: "openai-responses",
    provider: "test",
    model: "test-model",
    usage: { input: 120, output: 60, cacheRead: 40, cacheWrite: 0, totalTokens: 220, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: baseTime + turnIndex * 3 + 2,
  } as Parameters<SessionManager["appendMessage"]>[0]);
}

test("perf: SessionIndex caches unchanged files, invalidates incrementally, and deduplicates cwd resolution", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-perf-index-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(root, "agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  clearSessionIndexCache();
  try {
    const workspaceCount = 6;
    const sessionsPerWorkspace = 8;
    const workspaces: string[] = [];
    const createdFiles: string[] = [];
    const now = Date.now();
    for (let w = 0; w < workspaceCount; w++) {
      const dir = join(root, `ws-${w}`);
      await mkdir(dir, { recursive: true });
      const canonical = await realpath(dir);
      workspaces.push(canonical);
      for (let s = 0; s < sessionsPerWorkspace; s++) {
        const manager = SessionManager.create(canonical);
        appendSyntheticTurn(manager, 0, 8_192, now + w * 1000 + s * 10);
        if (s === 0) manager.appendSessionInfo(`Workspace ${w} pinned`);
        createdFiles.push(manager.getSessionFile()!);
      }
    }
    const total = workspaceCount * sessionsPerWorkspace;

    // Cold scan populates the index.
    const cold = await listAllSessions(agentDir);
    assert.equal(cold.length, total);
    assert.equal(cold.filter((item) => item.name?.startsWith("Workspace ")).length, workspaceCount);
    assert.ok(cold.every((item) => item.firstMessage === "Prompt turn 0"));
    const afterCold = sessionIndexStats();
    assert.equal(afterCold.misses, total);
    assert.equal(afterCold.hits, 0);

    // Warm scan must hit cache for every unchanged file and stay fast.
    const warmStart = performance.now();
    const warm = await listAllSessions(agentDir);
    const warmMs = performance.now() - warmStart;
    assert.equal(warm.length, total);
    const afterWarm = sessionIndexStats();
    assert.equal(afterWarm.misses, total, "warm scan must not re-parse any unchanged session file");
    assert.equal(afterWarm.hits, total);
    assert.ok(warmMs < 1_000, `warm listAllSessions took ${warmMs.toFixed(1)}ms, expected < 1000ms`);

    // Touching one file must re-parse only that single file.
    const targetFile = createdFiles[0]!;
    await appendFile(targetFile, `${JSON.stringify({ type: "session_info", id: "rename-1", parentId: null, timestamp: new Date().toISOString(), name: "Updated title" })}\n`);
    const incremental = await listAllSessions(agentDir);
    const afterTouch = sessionIndexStats();
    assert.equal(afterTouch.misses, total + 1, "modifying one file must cause exactly one cache miss");
    assert.equal(afterTouch.hits, total + (total - 1));
    assert.equal(incremental.find((item) => item.path === targetFile)?.name, "Updated title");

    // Deleting a file prunes it from cache.
    await unlink(createdFiles[1]!);
    const afterDelete = await listAllSessions(agentDir);
    assert.equal(afterDelete.length, total - 1);
    assert.equal(sessionIndexStats().cachedFiles, total - 1);

    // Shared cwdCache deduplicates realpath lookups across workspaces.
    const cwdCache = new Map<string, Promise<string | null>>();
    const grouped = await Promise.all(workspaces.map((ws) => sessionsForWorkspace(ws, afterDelete, cwdCache)));
    assert.equal(cwdCache.size, workspaceCount, "each unique session cwd should be resolved once across all workspaces");
    assert.equal(grouped.reduce((sum, rows) => sum + rows.length, 0), total - 1);
  } finally {
    clearSessionIndexCache();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: WorkspaceSessions emits one snapshot per switch, caches projections, and evicts idle sessions via LRU", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-perf-sessions-"));
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedDev = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const events: BridgeEvent[] = [];
  const host = new WorkspaceSessions(
    (event) => events.push(event),
    () => undefined,
    () => false,
    () => undefined,
    undefined,
    () => {},
    [],
    undefined,
    { maxRetainedIdleSessions: 2 },
  );
  try {
    // Prepare 4 persisted sessions with substantial history (40 turns = 160 messages each).
    const canonical = await realpath(cwd);
    const files: Array<{ id: string; file: string }> = [];
    for (let i = 0; i < 4; i++) {
      const manager = SessionManager.create(canonical);
      for (let t = 0; t < 40; t++) appendSyntheticTurn(manager, t, 2_048, Date.now() + i * 100_000);
      files.push({ id: manager.getSessionId(), file: manager.getSessionFile()! });
    }

    // Cold-open session 0 and verify single snapshot + cached entry projection.
    events.length = 0;
    await host.open(canonical, { sessionFile: files[0]!.file });
    assert.equal(events.filter((e) => e.type === "snapshot").length, 1, "opening a session emits exactly one snapshot");

    const firstSnap = host.snapshot();
    const secondSnap = host.snapshot();
    assert.equal(firstSnap.messages.length, secondSnap.messages.length);
    assert.equal(firstSnap.messages[0], secondSnap.messages[0], "immutable entries reuse cached ViewMessage projections");

    // Verify retainedSessions() and busyWorkspacePaths() stay fast on large sessions.
    const metaStart = performance.now();
    for (let i = 0; i < 50; i++) {
      const retained = host.retainedSessions();
      assert.equal(retained.length, 1);
      assert.equal(retained[0]!.name, "Prompt turn 0");
      assert.equal(host.busyWorkspacePaths().length, 0);
    }
    const metaMs = performance.now() - metaStart;
    assert.ok(metaMs < 500, `50 retainedSessions + busyWorkspacePaths calls took ${metaMs.toFixed(1)}ms, expected < 500ms`);

    // Open sessions 1, 2, 3 -> maxRetainedIdleSessions=2 means active(3) + 2 newest idle(1, 2); session 0 evicted.
    await host.open(canonical, { sessionFile: files[1]!.file });
    await host.open(canonical, { sessionFile: files[2]!.file });
    events.length = 0;
    await host.open(canonical, { sessionFile: files[1]!.file }); // Warm switch refreshes LRU order: [0, 2, 1(active)]
    assert.equal(events.filter((e) => e.type === "snapshot").length, 1, "warm switch emits exactly one snapshot");
    const warmSwitchStart = performance.now();
    await host.open(canonical, { sessionFile: files[2]!.file });
    const warmSwitchMs = performance.now() - warmSwitchStart;
    assert.ok(warmSwitchMs < 500, `warm session switch took ${warmSwitchMs.toFixed(1)}ms, expected < 500ms`);

    // Opening session 3 exceeds maxRetainedIdleSessions=2 -> oldest idle (session 0) must be evicted.
    await host.open(canonical, { sessionFile: files[3]!.file });
    assert.equal(host.hasSession(canonical, files[0]!.id), false, "oldest idle session must be evicted by LRU");
    assert.equal(host.hasSession(canonical, files[1]!.id), true, "recently used idle session stays warm");
    assert.equal(host.hasSession(canonical, files[2]!.id), true, "recently used idle session stays warm");
    assert.equal(host.hasSession(canonical, files[3]!.id), true, "active session stays warm");

    // Running background sessions are never evicted even when exceeding idle cap.
    await host.open(canonical, "new");
    const runningSession = host.session!;
    const runningId = runningSession.sessionManager.getSessionId();
    const reply = await controlledReply(runningSession, "still working");
    await host.send("Keep running");
    await reply.ready;
    assert.deepEqual(host.busyWorkspacePaths(), [canonical]);
    await host.open(canonical, { sessionFile: files[0]!.file });
    await host.open(canonical, { sessionFile: files[1]!.file });
    await host.open(canonical, { sessionFile: files[2]!.file });
    assert.equal(host.hasSession(canonical, runningId), true, "running background session must never be evicted");
    reply.finish();
    await runningSession.waitForIdle();
  } finally {
    await host.dispose();
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgent;
    if (savedDev === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = savedDev;
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: bridge request guards use sessionMeta() instead of full snapshot() projection", async () => {
  let snapshotCalls = 0;
  let metaCalls = 0;
  const sessionView = {
    schemaVersion: 1 as const,
    sessionId: "session-perf",
    cwd: process.cwd(),
    name: "Perf session",
    model: null,
    thinkingLevel: null,
    thinkingLevels: [],
    idle: true,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  };
  const host: BridgeHost = {
    snapshot() { snapshotCalls++; return sessionView; },
    sessionMeta() { metaCalls++; return { sessionId: sessionView.sessionId, cwd: sessionView.cwd, idle: sessionView.idle }; },
    image() { return { data: Buffer.from("png"), mimeType: "image/png" }; },
    send() {},
    abort() {},
    async newSession() {},
    workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
    models: () => [],
    async setModel() {},
    async setThinkingLevel() {},
    config: () => ({ projectTrusted: true, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    async updateConfig() { return this.config(); },
  };
  const root = await mkdtemp(join(tmpdir(), "pi-perf-bridge-"));
  const bridge = await startBridge(host, webRoot, undefined, { pluginSettingsFile: join(root, "plugins.json") });
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json", Origin: url.origin };
    for (let i = 0; i < 10; i++) {
      const img = await fetch(`${url.origin}/api/image?sessionId=session-perf&messageId=m1&index=0`, { headers });
      assert.equal(img.status, 200);
      const files = await fetch(`${url.origin}/api/workspace/files/status`, {
        method: "POST", headers, body: JSON.stringify({ sessionId: "session-perf" }),
      });
      assert.equal(files.status, 200);
    }
    assert.equal(snapshotCalls, 0, "guard-only routes must not invoke full snapshot() projection");
    assert.ok(metaCalls >= 20, `expected sessionMeta() to handle guard checks, got ${metaCalls}`);
  } finally {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: structural sameMessages / sameTurn / toolResults scale cleanly on 1000-message transcripts", () => {
  const messages: ViewMessage[] = [];
  for (let i = 0; i < 250; i++) {
    const callId = `call-${i}`;
    messages.push(
      { id: `u-${i}`, role: "user", timestamp: "2026-01-01T00:00:00Z", blocks: [{ kind: "text", text: `Question ${i}` }] },
      {
        id: `a-${i}-1`, role: "assistant", timestamp: "2026-01-01T00:00:01Z",
        blocks: [
          { kind: "thinking", text: `Thinking ${i} ${"t".repeat(512)}` },
          { kind: "toolCall", toolCallId: callId, toolName: "bash", text: `{"command":"echo ${i}"}` },
        ],
        usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: 170, cost: 0.001 },
      },
      { id: `r-${i}`, role: "tool", timestamp: "2026-01-01T00:00:02Z", toolCallId: callId, toolName: "bash", blocks: [{ kind: "text", text: `Result ${i} ${"r".repeat(4_096)}` }] },
      {
        id: `a-${i}-2`, role: "assistant", timestamp: "2026-01-01T00:00:03Z",
        blocks: [{ kind: "text", text: `Answer ${i} ${"a".repeat(1_024)}` }],
        usage: { input: 200, output: 80, cacheRead: 100, cacheWrite: 0, totalTokens: 380, cost: 0.002 },
      },
    );
  }
  const cloned = structuredClone(messages);

  const diffStart = performance.now();
  for (let i = 0; i < 50; i++) {
    assert.equal(sameMessages(messages, cloned), true);
  }
  const diffMs = performance.now() - diffStart;
  assert.ok(diffMs < 1_000, `50 structural diffs across 1,000 cloned messages took ${diffMs.toFixed(1)}ms, expected < 1000ms`);

  // Verify mutations are still caught accurately.
  const mutated = structuredClone(messages);
  mutated[mutated.length - 1]!.blocks[0]!.text += "!";
  assert.equal(sameMessages(messages, mutated), false);

  // Verify turn grouping + sameTurn + sameTurnResults stay fast and accurate.
  const turnsA = conversationTurns(messages);
  const turnsB = conversationTurns(cloned);
  const resultsA = toolResults(messages);
  const resultsB = toolResults(cloned);
  assert.equal(turnsA.length, 250);
  const turnCheckStart = performance.now();
  for (let i = 0; i < turnsA.length; i++) {
    assert.equal(sameTurn(turnsA[i]!, turnsB[i]!), true);
    assert.equal(sameTurnResults(turnsA[i]!, resultsA, resultsB), true);
  }
  const turnCheckMs = performance.now() - turnCheckStart;
  assert.ok(turnCheckMs < 300, `sameTurn + sameTurnResults across 250 turns took ${turnCheckMs.toFixed(1)}ms, expected < 300ms`);

  const mutatedResults = new Map(resultsB);
  mutatedResults.set("call-10", { ...resultsB.get("call-10")!, blocks: [{ kind: "text", text: "changed" }] });
  assert.equal(sameTurnResults(turnsA[10]!, resultsA, mutatedResults), false);
  assert.equal(sameTurnResults(turnsA[11]!, resultsA, mutatedResults), true);
});

test("perf: cross-project switching shares ModelRuntime and reuses blank chats even after viewing history", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-perf-projects-"));
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  const savedDev = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  const host = new WorkspaceSessions(() => {}, () => undefined);
  try {
    const projects: string[] = [];
    for (let i = 0; i < 4; i++) {
      const dir = join(root, `project-${i}`);
      await mkdir(dir);
      projects.push(await realpath(dir));
    }

    await host.open(projects[0]!, "new");
    const runtime0 = host.session!.modelRuntime;
    const blank0Id = host.snapshot().sessionId;

    const switchStart = performance.now();
    for (let i = 1; i < projects.length; i++) {
      await host.open(projects[i]!, "new");
      assert.equal(host.session!.modelRuntime, runtime0, "untrusted projects must share one ModelRuntime per agentDir");
    }
    const multiProjectMs = performance.now() - switchStart;
    assert.ok(multiProjectMs < 3_000, `opening 3 additional projects took ${multiProjectMs.toFixed(1)}ms, expected < 3000ms`);

    // Create and open a non-blank history session in project-0 so selectedByWorkspace points to history.
    const history = SessionManager.create(projects[0]!);
    appendSyntheticTurn(history, 0, 256, Date.now());
    await host.open(projects[0]!, { sessionFile: history.getSessionFile()! });
    assert.notEqual(host.snapshot().sessionId, blank0Id);

    // Hero project picker reuseBlank() must still locate and reuse project-0's retained blank chat in < 50ms.
    const reuseStart = performance.now();
    const reused = await host.reuseBlank(projects[0]!);
    const reuseMs = performance.now() - reuseStart;
    assert.equal(reused, true, "reuseBlank must find any retained blank chat for the target workspace");
    assert.equal(host.snapshot().sessionId, blank0Id);
    assert.ok(reuseMs < 300, `reuseBlank took ${reuseMs.toFixed(1)}ms, expected < 300ms`);
  } finally {
    await host.dispose();
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgent;
    if (savedDev === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = savedDev;
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: WebPluginRuntime batches plugin activations into a single ready update", async () => {
  const plugins = Array.from({ length: 6 }, (_, i) => ({ id: `plugin-${i}`, client: `/plugin-${i}.js` }));
  let notifications = 0;
  const runtime = new WebPluginRuntime({
    loadModule: async (url) => {
      const id = url.slice(1, -3);
      return { default: { id, apiVersion: 1, activate() {} } };
    },
    loadStyle: async () => () => {},
    report: () => {},
  });
  const unsub = runtime.subscribe(() => { notifications++; });
  try {
    await runtime.start("s-batch", async () => ({ plugins, errors: [] }));
    assert.equal(runtime.getSnapshot().plugins.length, 6);
    assert.equal(runtime.getSnapshot().ready, true);
    assert.equal(notifications, 2, "start() should emit only initial reset + single batched ready snapshot");
  } finally {
    unsub();
    runtime.dispose();
  }
});

test("perf: parallel workspace content search and cached name search stay fast on hundreds of files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-perf-search-"));
  clearWorkspaceSearchCache();
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await Promise.all(Array.from({ length: 240 }, (_, i) =>
      writeFile(join(root, "src", `module-${String(i).padStart(3, "0")}.ts`),
        i === 180 ? "export const needleToken = 'PERF_MATCH_TARGET';\n" : `export const value_${i} = ${i};\n${"// filler\n".repeat(40)}`),
    ));

    const contentStart = performance.now();
    const content = await searchWorkspaceFiles(root, "PERF_MATCH_TARGET", "content");
    const contentMs = performance.now() - contentStart;
    assert.equal(content.kind, "content");
    assert.deepEqual(content.results, [{ path: "src/module-180.ts", line: 1, text: "export const needleToken = 'PERF_MATCH_TARGET';" }]);
    assert.ok(contentMs < 3_000, `parallel content search across 240 files took ${contentMs.toFixed(1)}ms, expected < 3000ms`);

    const nameStart = performance.now();
    for (const q of ["mod", "modu"]) {
      const res = await searchWorkspaceFiles(root, q, "name");
      assert.equal(res.results.length, 100);
      assert.equal(res.truncated, true);
    }
    const exact = await searchWorkspaceFiles(root, "module-180", "name");
    assert.ok(exact.results.some((r) => r.path === "src/module-180.ts"));
    const nameMs = performance.now() - nameStart;
    assert.ok(nameMs < 1_000, `3 cached name searches took ${nameMs.toFixed(1)}ms, expected < 1000ms`);
  } finally {
    clearWorkspaceSearchCache();
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: scoped Git working-tree diff and commit diff stay fast with many untracked and committed files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-perf-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "perf@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Perf Test"], { cwd: root });
    await mkdir(join(root, "files"), { recursive: true });
    await Promise.all(Array.from({ length: 40 }, (_, i) => writeFile(join(root, "files", `f-${i}.txt`), `line 1 of ${i}\n`)));
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

    // Create 150 untracked files plus 1 unstaged tracked modification.
    await mkdir(join(root, "untracked"), { recursive: true });
    await Promise.all([
      writeFile(join(root, "files", "f-0.txt"), "line 1 of 0\nmodified line 2\n"),
      ...Array.from({ length: 150 }, (_, i) => writeFile(join(root, "untracked", `u-${i}.txt`), `untracked ${i}\n`)),
    ]);

    const diffStart = performance.now();
    const diff = await workspaceGitDiff(root, "files/f-0.txt", "unstaged");
    const diffMs = performance.now() - diffStart;
    assert.equal(diff.kind, "text");
    assert.match(diff.patch, /\+modified line 2/);
    assert.ok(diffMs < 3_000, `scoped unstaged git diff took ${diffMs.toFixed(1)}ms, expected < 3000ms`);

    const commitDiffStart = performance.now();
    const commitDiff = await workspaceGitCommitDiff(root, head, "files/f-10.txt");
    const commitDiffMs = performance.now() - commitDiffStart;
    assert.equal(commitDiff.kind, "text");
    assert.match(commitDiff.patch, /\+line 1 of 10/);
    assert.ok(commitDiffMs < 3_000, `scoped commit git diff took ${commitDiffMs.toFixed(1)}ms, expected < 3000ms`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: cross-project session switches reuse compiled extension factories instead of re-importing on CWD change", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-perf-ext-cache-"));
  const agentDir = join(root, "agent");
  const extDir = join(agentDir, "extensions");
  const extFile = join(extDir, "cross-cwd-probe.ts");
  const wsA = join(root, "project-a");
  const wsB = join(root, "project-b");
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const g = globalThis as Record<string, unknown>;
  g.__PI_PERF_EXT_IMPORTS__ = 0;
  g.__PI_PERF_EXT_CWDS__ = [];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await Promise.all([
    mkdir(extDir, { recursive: true }),
    mkdir(wsA, { recursive: true }),
    mkdir(wsB, { recursive: true }),
  ]);
  const makeExtensionSource = (version: number) => `
    // version ${version}${"!".repeat(version)}
    const g = globalThis as Record<string, any>;
    g.__PI_PERF_EXT_IMPORTS__ = (g.__PI_PERF_EXT_IMPORTS__ ?? 0) + 1;
    export default function probeExtension(pi: any) {
      pi.registerCommand("perf-probe-${version}", { description: "probe v${version}", handler: async () => {} });
      pi.on("session_start", (_event: unknown, ctx: { cwd: string }) => {
        g.__PI_PERF_EXT_CWDS__.push(ctx.cwd);
      });
    }
  `;
  await writeFile(extFile, makeExtensionSource(1));
  const canonicalExtFile = await realpath(extFile);
  const canonicalA = await realpath(wsA);
  const canonicalB = await realpath(wsB);

  const host = new WorkspaceSessions(() => {}, () => undefined);
  try {
    // 1. Cold open in Project A compiles and caches the extension module once.
    await host.open(wsA, "new");
    assert.equal(g.__PI_PERF_EXT_IMPORTS__, 1);
    const loadedA = host.session!.resourceLoader.getExtensions().extensions.find((e) => e.path === canonicalExtFile);
    assert.ok(loadedA, "cached extension must retain its real file path");
    assert.equal(loadedA.resolvedPath, canonicalExtFile);

    // 2. Switching to Project B must NOT re-import the extension module even though CWD changed.
    const crossStart = performance.now();
    await host.open(wsB, "new");
    const crossMs = performance.now() - crossStart;
    assert.equal(g.__PI_PERF_EXT_IMPORTS__, 1, "cross-project open must reuse cached extension factory");
    assert.ok(crossMs < 3_000, `cross-project open with cached extension took ${crossMs.toFixed(1)}ms, expected < 3000ms`);

    // 3. Opening a second cold session back in Project A still reuses the cached factory.
    await host.open(wsA, "new");
    assert.equal(g.__PI_PERF_EXT_IMPORTS__, 1);
    assert.deepEqual(g.__PI_PERF_EXT_CWDS__, [canonicalA, canonicalB, canonicalA]);

    // 4. Editing the extension on disk invalidates the stat fingerprint and re-imports cleanly.
    await writeFile(extFile, makeExtensionSource(2));
    await host.open(wsB, "new");
    assert.equal(g.__PI_PERF_EXT_IMPORTS__, 2, "edited extension file must invalidate stat cache");
    assert.ok(
      host.session!.extensionRunner.getRegisteredCommands().some((cmd) => cmd.invocationName === "perf-probe-2"),
      "edited extension must expose updated command",
    );

    // 5. Explicit host.reload() clears the extension cache and re-imports.
    await host.reload();
    assert.equal(g.__PI_PERF_EXT_IMPORTS__, 3, "reload() must clear extension factory cache");
  } finally {
    await host.dispose();
    delete g.__PI_PERF_EXT_IMPORTS__;
    delete g.__PI_PERF_EXT_CWDS__;
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: WorkspaceAssetService caches file SHA-256 by stat metadata and avoids re-hashing unchanged files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-perf-assets-"));
  const service = new WorkspaceAssetService();
  try {
    await mkdir(join(root, "media"), { recursive: true });
    await Promise.all(Array.from({ length: 25 }, (_, i) =>
      writeFile(join(root, "media", `clip-${i}.txt`), `asset content ${i} ${"z".repeat(1024)}`),
    ));

    const first = await service.list(root, "ws-perf");
    assert.equal(first.assets.length, 25);
    const afterFirst = service.getScanStats();
    assert.equal(afterFirst.hashMisses, 25);
    assert.equal(afterFirst.hashHits, 0);

    // Second scan on unchanged files must hit cache for every file with zero new hashes.
    const second = await service.list(root, "ws-perf");
    assert.equal(second.assets.length, 25);
    const afterSecond = service.getScanStats();
    assert.equal(afterSecond.hashMisses, 25, "unchanged scan must not re-hash any file");
    assert.equal(afterSecond.hashHits, 25);

    // Mutating one file must re-hash only that single file.
    await writeFile(join(root, "media", "clip-0.txt"), `updated content ${"y".repeat(2048)}`);
    await service.list(root, "ws-perf");
    const afterEdit = service.getScanStats();
    assert.equal(afterEdit.hashMisses, 26, "editing one file must trigger exactly one re-hash");
    assert.equal(afterEdit.hashHits, 49);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: ServerPerfMonitor records metrics, cooldown-throttles warnings, and bridge serves compressed responses + /api/runtime/perf", async () => {
  const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const monitor = new ServerPerfMonitor({
    slowRouteMs: 100,
    warnRouteMs: 250,
    largeBroadcastBytes: 1024,
    warningCooldownMs: 60_000,
    enableTimers: false,
    onWarning: (err, fields) => warnings.push({ message: err.message, fields }),
  });
  try {
    monitor.recordHttp("GET", "/api/session", 200, 320, 4096);
    monitor.recordHttp("GET", "/api/session", 200, 350, 4096); // same route within cooldown -> deduplicated
    monitor.recordBroadcast("snapshot", 2048, 1);
    monitor.recordBroadcast("snapshot", 2048, 1); // cooldown deduplicated
    const snap = monitor.snapshot({ activeSubscribers: 1 });
    assert.equal(snap.http.totalRequests, 2);
    assert.equal(snap.http.slowRequests, 2);
    assert.equal(snap.streams.largeBroadcasts, 2);
    assert.equal(warnings.length, 2, "identical perf warnings must be cooldown-throttled");
    assert.equal(warnings[0]!.fields.stage, "perf");
    assert.equal(warnings[0]!.fields.perfKind, "slow_route");
    assert.equal(warnings[1]!.fields.perfKind, "large_broadcast");
  } finally {
    monitor.dispose();
  }

  // Verify live bridge /api/runtime/perf endpoint and HTTP gzip compression on large JSON & CSS.
  const largeSession = {
    schemaVersion: 1 as const,
    sessionId: "session-gzip",
    cwd: process.cwd(),
    name: "Gzip perf session",
    model: null,
    thinkingLevel: null,
    thinkingLevels: [],
    idle: true,
    contextUsage: null,
    messages: Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i}`,
      role: "assistant" as const,
      timestamp: "2026-01-01T00:00:00Z",
      blocks: [{ kind: "text" as const, text: `Repeated payload line ${i} `.repeat(20) }],
    })),
    pluginEntries: [],
  };
  const host: BridgeHost = {
    snapshot: () => largeSession,
    sessionMeta: () => ({ sessionId: largeSession.sessionId, cwd: largeSession.cwd, idle: true }),
    send() {},
    abort() {},
    async newSession() {},
    workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
    models: () => [],
    async setModel() {},
    async setThinkingLevel() {},
    config: () => ({ projectTrusted: true, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    async updateConfig() { return this.config(); },
  };
  const root = await mkdtemp(join(tmpdir(), "pi-perf-bridge-gzip-"));
  const bridge = await startBridge(host, webRoot, undefined, { pluginSettingsFile: join(root, "plugins.json") });
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Accept-Encoding": "gzip" };
    const sessionRes = await fetch(`${url.origin}/api/session`, { headers });
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.headers.get("content-encoding"), "gzip", "large JSON responses must be gzip-compressed");
    const parsedSession = await sessionRes.json() as { sessionId: string };
    assert.equal(parsedSession.sessionId, "session-gzip");

    const perfRes = await fetch(`${url.origin}/api/runtime/perf`, { headers });
    assert.equal(perfRes.status, 200);
    const perf = await perfRes.json() as {
      schemaVersion: number;
      http: { totalRequests: number; topSlowRoutes: Array<{ route: string }> };
      memory: { rssMb: number; heapUsedMb: number };
      eventLoop: { p99Ms: number };
    };
    assert.equal(perf.schemaVersion, 1);
    assert.ok(perf.http.totalRequests >= 1);
    assert.ok(perf.memory.rssMb > 0 && perf.memory.heapUsedMb > 0);
    assert.ok(typeof perf.eventLoop.p99Ms === "number");
  } finally {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("perf: MessageTimingTracker estimates large CJK/Latin transcripts without regex allocations", () => {
  let clock = 0;
  const tracker = new MessageTimingTracker(() => clock);
  tracker.onTurnStart();
  tracker.onAssistantStart();
  clock = 50;
  const chunk1 = [{ kind: "text" as const, text: "中文测试内容 ".repeat(500) + "const x = 1;\n".repeat(500) }];
  assert.equal(tracker.onAssistantUpdate(chunk1), undefined);
  clock = 1050;
  const chunk2 = [{ kind: "text" as const, text: chunk1[0]!.text + "新增中文输出 ".repeat(500) }];
  const tokPerSec = tracker.onAssistantUpdate(chunk2);
  assert.ok(typeof tokPerSec === "number" && tokPerSec > 1_000, `expected positive live tok/s, got ${tokPerSec}`);
});

test("perf: view-journal bounds retired localStorage records to prevent unbounded quota growth", async (t) => {
  const store = new Map<string, string>();
  const local = {
    get length() { return store.size; },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  const sessionStore = new Map<string, string>();
  const sess = {
    get length() { return sessionStore.size; },
    key: (i: number) => [...sessionStore.keys()][i] ?? null,
    getItem: (k: string) => sessionStore.get(k) ?? null,
    setItem: (k: string, v: string) => { sessionStore.set(k, String(v)); },
    removeItem: (k: string) => { sessionStore.delete(k); },
    clear: () => { sessionStore.clear(); },
  };
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: local });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: sess });
  t.after(() => {
    if (prevLocal) Object.defineProperty(globalThis, "localStorage", prevLocal);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (prevSession) Object.defineProperty(globalThis, "sessionStorage", prevSession);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
  });
  const journal = await import(`../../src/client/plugins/hosted/views/view-journal.ts?perf=${Date.now()}`);
  for (let i = 0; i < 110; i++) {
    const token = `tok-${String(i).padStart(4, "0")}`;
    journal.rememberView({ sessionId: "s-perf", pluginId: "p-perf", generation: 1, mountId: `m-${i}` }, token, { kind: "tool", sessionId: "s-perf", locale: "en", theme: "light" });
    journal.forgetView(token);
  }
  assert.ok(store.size <= 130, `expected bounded retired journal keys (<= 130), got ${store.size}`);
  // The most recently retired token must remain fenced.
  assert.equal(store.get("pi:hosted:retired-view:v1:tok-0109"), "true");
});

test("perf: ServerPerfMonitor exempts external-network and interactive routes like GET /api/update from slow_route warnings while keeping local routes monitored", () => {
  const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const monitor = new ServerPerfMonitor({
    slowRouteMs: 500,
    warnRouteMs: 1_500,
    warningCooldownMs: 60_000,
    enableTimers: false,
    onWarning: (err, fields) => warnings.push({ message: err.message, fields }),
  });
  try {
    // External-latency / subprocess / user-blocking routes routinely exceed local API budgets.
    monitor.recordHttp("GET", "/api/update", 200, 3246, 528);
    monitor.recordHttp("POST", "/api/update", 202, 18_000, 128);
    monitor.recordHttp("POST", "/api/update/cancel", 200, 4_200, 64);
    monitor.recordHttp("POST", "/api/directory/pick", 200, 12_500, 96);
    monitor.recordHttp("POST", "/api/compact", 202, 6_400, 64);
    monitor.recordHttp("POST", "/api/session/tree/navigate", 200, 4_800, 256);
    monitor.recordHttp("GET", "/api/hosted-plugins/discover", 200, 2_800, 4096);
    monitor.recordHttp("POST", "/api/hosted-plugins/manage", 200, 14_000, 512);
    monitor.recordHttp("POST", "/api/hosted-plugins/action", 200, 3_500, 256);
    monitor.recordHttp("POST", "/api/plugin-action", 200, 3_200, 256);
    monitor.recordHttp("GET", "/api/peers/fleet", 200, 2_900, 2048);
    monitor.recordHttp("POST", "/api/workflow-jobs/dispatch", 200, 3_100, 256);
    monitor.recordHttp("POST", "/api/hub/status", 200, 2_700, 512);
    monitor.recordHttp("GET", `/api/workspace-assets/blobs/${"a".repeat(64)}`, 200, 2_600, 8_000_000);

    const externalSnap = monitor.snapshot();
    assert.equal(warnings.length, 0, `external-latency routes must not emit slow_route warnings, got: ${warnings.map((w) => w.message).join(", ")}`);
    assert.equal(externalSnap.http.totalRequests, 14);
    assert.equal(externalSnap.http.slowRequests, 0);
    const updateStats = externalSnap.http.topSlowRoutes.find((entry) => entry.route === "GET /api/update");
    assert.ok(updateStats, "GET /api/update timing must remain observable in /api/runtime/perf snapshot");
    assert.equal(updateStats.count, 1);
    assert.equal(updateStats.slowCount, 0);
    assert.equal(updateStats.maxMs, 3246);

    // Local loopback routes (including local version disk reads) must still emit slow_route warnings.
    monitor.recordHttp("GET", "/api/update/version", 200, 1_800, 128);
    monitor.recordHttp("GET", "/api/session", 200, 1_900, 2048);

    const localSnap = monitor.snapshot();
    assert.equal(localSnap.http.slowRequests, 2);
    assert.equal(warnings.length, 2);
    assert.equal(warnings[0]!.fields.route, "/api/update/version");
    assert.equal(warnings[0]!.fields.perfKind, "slow_route");
    assert.equal(warnings[1]!.fields.route, "/api/session");
    assert.equal(warnings[1]!.fields.perfKind, "slow_route");
  } finally {
    monitor.dispose();
  }
});

test("perf: ServerPerfMonitor exempts prompt preflight and package/upload POST routes like POST /api/message while keeping GET /api/config and local POST routes monitored", () => {
  const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
  const monitor = new ServerPerfMonitor({
    slowRouteMs: 500,
    warnRouteMs: 1_500,
    warningCooldownMs: 60_000,
    enableTimers: false,
    onWarning: (err, fields) => warnings.push({ message: err.message, fields }),
  });
  try {
    // Prompt dispatch awaits SDK preflight (image worker resize, OAuth auth check, pre-run compaction,
    // extension hooks, git worktree lease), package installs run npm/git, and attachment uploads hash large payloads.
    monitor.recordHttp("POST", "/api/message", 202, 2_262, 17);
    monitor.recordHttp("POST", "/api/side-chat/send", 202, 2_100, 128);
    monitor.recordHttp("POST", "/api/resume", 202, 1_900, 17);
    monitor.recordHttp("POST", "/api/prompt-queue", 202, 1_800, 17);
    monitor.recordHttp("POST", "/api/attachment", 201, 2_400, 192);
    monitor.recordHttp("POST", "/api/config", 200, 8_500, 512);

    const preflightSnap = monitor.snapshot();
    assert.equal(
      warnings.length,
      0,
      `prompt preflight and package/upload POST routes must not emit slow_route warnings, got: ${warnings.map((w) => w.message).join(", ")}`,
    );
    assert.equal(preflightSnap.http.totalRequests, 6);
    assert.equal(preflightSnap.http.slowRequests, 0);
    const messageStats = preflightSnap.http.topSlowRoutes.find((entry) => entry.route === "POST /api/message");
    assert.ok(messageStats, "POST /api/message timing must remain observable in /api/runtime/perf snapshot");
    assert.equal(messageStats.count, 1);
    assert.equal(messageStats.slowCount, 0);
    assert.equal(messageStats.maxMs, 2_262);

    // Local GET /api/config reads and local state-mutation POST routes must still emit slow_route warnings.
    monitor.recordHttp("GET", "/api/config", 200, 1_750, 256);
    monitor.recordHttp("POST", "/api/model", 202, 1_850, 17);

    const localSnap = monitor.snapshot();
    assert.equal(localSnap.http.slowRequests, 2);
    assert.equal(warnings.length, 2);
    assert.equal(warnings[0]!.fields.method, "GET");
    assert.equal(warnings[0]!.fields.route, "/api/config");
    assert.equal(warnings[0]!.fields.perfKind, "slow_route");
    assert.equal(warnings[1]!.fields.method, "POST");
    assert.equal(warnings[1]!.fields.route, "/api/model");
    assert.equal(warnings[1]!.fields.perfKind, "slow_route");
  } finally {
    monitor.dispose();
  }
});

test("perf: incremental same-session updates over /api/events use compact snapshot_patch frames without triggering large_broadcast warnings", async () => {
  const makeMessage = (index: number, payloadSize = 4_500): ViewMessage => ({
    id: `msg-${index}`,
    role: index % 2 === 0 ? "assistant" : "tool",
    timestamp: "2026-12-30T14:20:00.000Z",
    blocks: [{ kind: "text", text: `output-${index}-${"a".repeat(payloadSize)}` }],
    ...(index % 2 === 1 ? { toolCallId: `call-${index}`, toolName: "read", isError: false } : {}),
  });

  // Start with a small session, then grow it past the 1 MiB largeBroadcastBytes threshold
  // (mirroring a 500+ message active agent run that previously re-broadcast ~2 MB snapshots).
  let currentSession = {
    schemaVersion: 1 as const,
    sessionId: "session-large-sse",
    cwd: process.cwd(),
    name: "Long coding session",
    model: "deepseek/deepseek-flash" as string | null,
    thinkingLevel: "high" as string | null,
    thinkingLevels: ["low", "medium", "high"],
    idle: true,
    activityId: 1,
    contextUsage: { tokens: 12_000, contextWindow: 128_000, percent: 9.4 },
    messages: Array.from({ length: 4 }, (_, i) => makeMessage(i, 200)),
    pluginEntries: [],
    streaming: null as ViewMessage | null,
  };

  const host: BridgeHost = {
    snapshot: () => currentSession,
    sessionMeta: () => ({ sessionId: currentSession.sessionId, cwd: currentSession.cwd, idle: currentSession.idle }),
    send() {},
    abort() {},
    async newSession() {},
    workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
    models: () => [],
    async setModel() {},
    async setThinkingLevel() {},
    config: () => ({ projectTrusted: true, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    async updateConfig() { return this.config(); },
  };

  const root = await mkdtemp(join(tmpdir(), "pi-perf-sse-patch-"));
  const bridge = await startBridge(host, webRoot, undefined, { pluginSettingsFile: join(root, "plugins.json") });
  try {
    const url = new URL(bridge.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin };
    const eventsRes = await fetch(`${url.origin}/api/events`, {
      headers: { ...headers, "X-Pi-Event-Patches": "1" },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(eventsRes.status, 200);
    assert.ok(eventsRes.body);
    const reader = eventsRes.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    const readFrame = async (): Promise<{ raw: string; parsed: Record<string, unknown> }> => {
      while (true) {
        const newline = pending.indexOf("\n");
        if (newline !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (line) return { raw: line, parsed: JSON.parse(line) as Record<string, unknown> };
          continue;
        }
        const chunk = await reader.read();
        assert.equal(chunk.done, false, "event stream closed unexpectedly");
        pending += decoder.decode(chunk.value, { stream: true });
      }
    };

    try {
      const initialFrame = await readFrame();
      const initialEvent = parseBridgeEvent(initialFrame.parsed);
      assert.equal(initialEvent.type, "snapshot");
      let clientState: SessionView = initialEvent.session;

      // Grow the session past 1.4 MiB via incremental message appends (280 messages * ~4.6 KB).
      for (let i = 4; i < 284; i++) {
        currentSession = {
          ...currentSession,
          idle: false,
          messages: [...currentSession.messages, makeMessage(i, 4_500)],
        };
        bridge.publish({ type: "snapshot", session: currentSession });
        const frame = await readFrame();
        const event = parseBridgeEvent(frame.parsed);
        assert.equal(event.type, "snapshot_patch", `append #${i} must stream as snapshot_patch`);
        assert.ok(
          Buffer.byteLength(frame.raw) < 64 * 1024,
          `append #${i} frame was ${Buffer.byteLength(frame.raw)} bytes, expected < 64 KiB`,
        );
        const applied = applySessionSnapshotPatch(clientState, event.patch);
        assert.ok(applied, `append #${i} patch must apply cleanly`);
        clientState = applied;
      }

      // Confirm serialized full snapshot is indeed well above the 1 MiB threshold.
      const fullSnapshotBytes = Buffer.byteLength(JSON.stringify({ type: "snapshot", session: currentSession }));
      assert.ok(fullSnapshotBytes > 1_200_000, `expected full snapshot > 1.2 MB, got ${fullSnapshotBytes}`);

      // Emit metadata-only and single-message updates on the >1.2 MiB session.
      currentSession = { ...currentSession, idle: true, activityId: 2 };
      bridge.publish({ type: "snapshot", session: currentSession });
      const settleFrame = await readFrame();
      const settleEvent = parseBridgeEvent(settleFrame.parsed);
      assert.equal(settleEvent.type, "snapshot_patch");
      assert.ok(
        Buffer.byteLength(settleFrame.raw) < 8 * 1024,
        `metadata-only update frame was ${Buffer.byteLength(settleFrame.raw)} bytes, expected < 8 KiB`,
      );
      const settledState = applySessionSnapshotPatch(clientState, settleEvent.patch);
      assert.deepEqual(settledState, currentSession);

      const perfRes = await fetch(`${url.origin}/api/runtime/perf`, { headers });
      assert.equal(perfRes.status, 200);
      const perf = await perfRes.json() as {
        streams: { largeBroadcasts: number; maxPayloadBytes: number };
        warnings: Array<{ perfKind: string; message: string }>;
      };
      assert.equal(
        perf.streams.largeBroadcasts,
        0,
        `incremental updates on >1.2 MB session must not trigger largeBroadcasts, warnings: ${JSON.stringify(perf.warnings)}`,
      );
      assert.equal(
        perf.warnings.filter((w) => w.perfKind === "large_broadcast").length,
        0,
        "must emit zero large_broadcast warnings",
      );
    } finally {
      await reader.cancel();
    }
  } finally {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});
