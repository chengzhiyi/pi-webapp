import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HostedInvocation, HostedScope, HostedToolDescriptor } from "@chengzhiyi/pi-web-protocol";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import {
  HOSTED_REVISION_CAPABILITY,
  normalizeRevisionEntityId,
  type RevisionRevertNotice,
} from "../../src/contracts/revisions.ts";
import { CapabilityBroker } from "../../src/server/plugins/hosted/capabilities/broker.ts";
import { parseDeclarations } from "../../src/server/plugins/hosted/capabilities/declarations.ts";
import {
  computeUndoAiTarget,
  extractRevisionEntityIds,
  HostedRevertLedger,
  HostedRevisionStore,
} from "../../src/server/plugins/hosted/capabilities/revisions.ts";
import { MemorySecretStore } from "../../src/server/plugins/hosted/capabilities/secrets.ts";
import { HostedAgentAdapter } from "../../src/server/plugins/hosted/runtime/agent-adapter.ts";
import { HostedPluginError } from "../../src/server/plugins/hosted/runtime/errors.ts";
import { hostedApi } from "../../src/server/plugins/hosted/views/routes.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { startBridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const PLUGIN_ID = "@example/canvas-plugin";
const SCOPE: HostedScope = { cwd: "/work/demo", workspaceId: "ws-1", sessionId: "sess-1" };
const INVOCATION: HostedInvocation = {
  requestId: "req-1",
  generation: 1,
  scope: SCOPE,
  kind: "action",
  action: "save",
  input: {},
};

async function listBlobFiles(store: HostedRevisionStore, pluginId: string): Promise<string[]> {
  const blobsDir = join(store.revRoot(pluginId), "blobs");
  const prefixes = await readdir(blobsDir).catch(() => []);
  const files: string[] = [];
  for (const prefix of prefixes) {
    const entries = await readdir(join(blobsDir, prefix)).catch(() => []);
    for (const name of entries) files.push(name);
  }
  return files.sort();
}

test("HostedRevisionStore: CAS gzip storage, SHA-256 dedup, human coalesce, scope fallback, and encoding roundtrips", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-revisions-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  let clock = 1_000_000;
  const recordedEvents: Array<{ seq: number; deduplicated: boolean; coalesced?: boolean }> = [];
  const store = new HostedRevisionStore(root, {
    now: () => clock,
    coalesceWindowMs: 30_000,
    onRecorded: ev => {
      recordedEvents.push({ seq: ev.meta.seq, deduplicated: ev.deduplicated, ...(ev.coalesced ? { coalesced: true } : {}) });
    },
  });

  // 1. Compressible JSON payload (>= 256 bytes) is stored gzipped and roundtrips cleanly.
  const largeDoc = { title: "Hero", nodes: Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, label: "repeated-content-block" })) };
  const r1 = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "doc-1",
    title: "Hero Canvas",
    actor: "human",
    summary: "Initial layout",
    coalesceKey: "autosave:doc-1",
    payload: {
      format: "canvas/v1",
      encoding: "json",
      data: largeDoc,
      externalRefs: [{ path: "assets/bg.png", sha256: "a".repeat(64), bytes: 1234 }],
    },
  });
  assert.equal(r1.deduplicated, false);
  assert.equal(r1.meta.seq, 1);
  const blobsAfterR1 = await listBlobFiles(store, PLUGIN_ID);
  assert.equal(blobsAfterR1.length, 1);
  assert.ok(blobsAfterR1[0]!.endsWith(".gz"), "compressible payload should be gzip-compressed");

  const snap1 = await store.get(PLUGIN_ID, INVOCATION, { entityId: "doc-1", revId: r1.meta.revId });
  assert.deepEqual(snap1?.payload.data, largeDoc);
  assert.deepEqual(snap1?.payload.externalRefs, [{ path: "assets/bg.png", sha256: "a".repeat(64), bytes: 1234 }]);

  // 2. Identical payload is deduplicated without advancing seq.
  const r1Dup = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "doc-1",
    actor: "human",
    summary: "No-op save",
    payload: {
      format: "canvas/v1",
      encoding: "json",
      data: largeDoc,
      externalRefs: [{ path: "assets/bg.png", sha256: "a".repeat(64), bytes: 1234 }],
    },
  });
  assert.equal(r1Dup.deduplicated, true);
  assert.equal(r1Dup.meta.revId, r1.meta.revId);

  // 3. Consecutive human edits with same coalesceKey within 30s coalesce in-place and GC old blob.
  clock += 5_000;
  const updatedDoc = { ...largeDoc, title: "Hero v1.1" };
  const r1Coalesced = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "doc-1",
    actor: "human",
    summary: "Tweaked title",
    coalesceKey: "autosave:doc-1",
    payload: { format: "canvas/v1", encoding: "json", data: updatedDoc },
  });
  assert.equal(r1Coalesced.deduplicated, false);
  assert.equal(r1Coalesced.coalesced, true);
  assert.equal(r1Coalesced.meta.seq, 1);
  assert.equal(r1Coalesced.meta.revId, r1.meta.revId);
  const blobsAfterCoalesce = await listBlobFiles(store, PLUGIN_ID);
  assert.equal(blobsAfterCoalesce.length, 1, "replaced orphan blob must be GC'd after coalesce");

  // 4. AI edit creates seq 2 and populates undoAiTarget pointing to seq 1.
  clock += 2_000;
  const aiDoc = { ...updatedDoc, title: "AI Redesign" };
  const r2 = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "doc-1",
    actor: "agent",
    summary: "Redesigned hero header",
    sourceAction: "patch_canvas",
    payload: { format: "canvas/v1", encoding: "json", data: aiDoc },
  });
  assert.equal(r2.meta.seq, 2);

  const listAfterAi = await store.list(PLUGIN_ID, INVOCATION, { entityId: "doc-1" });
  assert.equal(listAfterAi.headRevId, r2.meta.revId);
  assert.equal(listAfterAi.headSeq, 2);
  assert.deepEqual(listAfterAi.undoAiTarget, {
    targetRevId: r1.meta.revId,
    targetSeq: 1,
    aiRevId: r2.meta.revId,
    aiSeq: 2,
    aiSummary: "Redesigned hero header",
  });

  // 5. Revert with identical content to HEAD is NEVER deduplicated (records an explicit revert entry).
  clock += 1_000;
  const r3 = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "doc-1",
    actor: "revert",
    summary: "Reverted to v1",
    revertedFromRevId: r2.meta.revId,
    payload: { format: "canvas/v1", encoding: "json", data: updatedDoc },
  });
  assert.equal(r3.deduplicated, false);
  assert.equal(r3.meta.seq, 3);
  const listAfterRevert = await store.list(PLUGIN_ID, INVOCATION, { entityId: "doc-1" });
  assert.equal(listAfterRevert.undoAiTarget, null);

  // 6. UTF-8 and Base64 roundtrips + session scope auto-fallback.
  const utf8Res = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "file:notes/plan.md",
    scope: "session",
    actor: "human",
    summary: "Draft markdown",
    payload: { format: "docs/md/v1", encoding: "utf8", data: "# Plan\nHello" },
  });
  const utf8Snap = await store.get(PLUGIN_ID, INVOCATION, { entityId: "file:notes/plan.md", scope: "session", revId: utf8Res.meta.revId });
  assert.equal(utf8Snap?.payload.data, "# Plan\nHello");

  const listNoFallback = await store.listForScope(PLUGIN_ID, SCOPE, { entityId: "file:notes/plan.md" }, { autoFallbackScope: false });
  assert.equal(listNoFallback.items.length, 0);
  const listWithFallback = await store.listForScope(PLUGIN_ID, SCOPE, { entityId: "file:notes/plan.md" }, { autoFallbackScope: true });
  assert.equal(listWithFallback.items.length, 1);
  assert.equal(listWithFallback.items[0]!.scope, "session");

  const rawBin = Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString("base64");
  const binRes = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "bin-1",
    actor: "import",
    summary: "Imported binary",
    payload: { format: "binary/v1", encoding: "base64", data: rawBin },
  });
  const binSnap = await store.get(PLUGIN_ID, INVOCATION, { entityId: "bin-1", revId: binRes.meta.revId });
  assert.equal(binSnap?.payload.data, rawBin);
  assert.ok(recordedEvents.length >= 6);
});

test("HostedRevisionStore: 3-tier retention pruning protects HEAD & undoAiTarget and GCs orphan blobs", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-revisions-prune-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  const store = new HostedRevisionStore(root, {
    maxRevisionsPerEntity: 4,
    coalesceWindowMs: 0,
  });

  // Sequence: human(1), agent(2), human(3), human(4), agent(5)
  // Retention cap = 4 -> human(1) is oldest unprotected human and evicted first;
  // agent(5) [HEAD] and human(4) [undoAiTarget] are protected, agent(2) survives before human(1)/human(3).
  const ids: string[] = [];
  const actors = ["human", "agent", "human", "human", "agent"] as const;
  for (let i = 0; i < actors.length; i++) {
    const res = await store.record(PLUGIN_ID, INVOCATION, {
      entityId: "board-prune",
      actor: actors[i],
      summary: `Step ${i + 1}`,
      payload: { format: "board/v1", encoding: "json", data: { step: i + 1, nonce: `v${i + 1}` } },
    });
    ids.push(res.meta.revId);
  }

  const list = await store.list(PLUGIN_ID, INVOCATION, { entityId: "board-prune" });
  assert.equal(list.items.length, 4);
  const keptSeqs = list.items.map(i => i.seq).reverse();
  assert.deepEqual(keptSeqs, [2, 3, 4, 5], "oldest unprotected human revision (v1) should be evicted first");
  assert.equal(list.undoAiTarget?.targetSeq, 4);
  assert.equal(list.undoAiTarget?.aiSeq, 5);

  const blobs = await listBlobFiles(store, PLUGIN_ID);
  assert.equal(blobs.length, 4, "orphan blob for pruned v1 must be removed by GC");

  // One more human edit (v6) -> oldest unprotected human (v3) evicted next, keeping v2 (agent), v4, v5, v6.
  await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "board-prune",
    actor: "human",
    summary: "Step 6",
    payload: { format: "board/v1", encoding: "json", data: { step: 6 } },
  });
  const list2 = await store.list(PLUGIN_ID, INVOCATION, { entityId: "board-prune" });
  assert.deepEqual(list2.items.map(i => i.seq).reverse(), [2, 4, 5, 6]);
  assert.equal(computeUndoAiTarget(list2.items.slice().reverse()), null);
  assert.equal((await listBlobFiles(store, PLUGIN_ID)).length, 4);
});

test("HostedRevertLedger: session prompt consumption, entity peek/consume, and cross-session isolation", () => {
  const ledger = new HostedRevertLedger();
  const notice1: RevisionRevertNotice = {
    noticeId: "revn_1",
    pluginId: PLUGIN_ID,
    alias: "Canvas",
    entityId: "doc-1",
    title: "Architecture",
    revertedFromRevId: "rev_0002_aaa",
    revertedFromSeq: 2,
    revertedFromSummary: "AI moved nodes",
    restoredToRevId: "rev_0001_bbb",
    restoredToSeq: 1,
    currentRevId: "rev_0003_ccc",
    currentSeq: 3,
    userReason: "Keep original alignment",
    revertedAt: Date.now(),
  };
  const notice2: RevisionRevertNotice = {
    ...notice1,
    noticeId: "revn_2",
    entityId: "doc-2",
    title: "Flowchart",
  };

  ledger.record("sess-a", notice1);
  ledger.record("sess-b", notice2);

  assert.equal(ledger.peekForEntity("sess-a", PLUGIN_ID, "doc-1").length, 1);
  assert.equal(ledger.peekForEntity("sess-a", PLUGIN_ID, "doc-2").length, 0);
  assert.equal(ledger.consumeForPrompt("sess-a").length, 1);
  assert.equal(ledger.consumeForPrompt("sess-a").length, 0, "consumed notice must not repeat");
  assert.equal(ledger.peekForEntity("sess-a", PLUGIN_ID, "doc-1").length, 0);

  // sess-b unaffected and supports entity-scoped consume
  assert.equal(ledger.peekForEntity("sess-b", PLUGIN_ID, "doc-2").length, 1);
  assert.equal(ledger.consumeForEntity("sess-b", PLUGIN_ID, "doc-2").length, 1);
  assert.equal(ledger.consumeForEntity("sess-b", PLUGIN_ID, "doc-2").length, 0);
  assert.equal(ledger.consumeForPrompt("sess-b").length, 0);
});

test("CapabilityBroker gates revisions.* behind declared `revisions` capability", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-revisions-broker-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  const revisions = new HostedRevisionStore(root);
  const broker = new CapabilityBroker({ secrets: new MemorySecretStore(), revisions });

  assert.equal(parseDeclarations({ capabilities: [HOSTED_REVISION_CAPABILITY] }).revisions, true);
  assert.equal(parseDeclarations({ capabilities: [] }).revisions, false);
  assert.equal(broker.handles("revisions.record"), true);
  assert.equal(broker.handles("revisions.list"), true);
  assert.equal(broker.handles("revisions.get"), true);

  // Undeclared plugin is denied with 403 capability_denied
  await assert.rejects(
    broker.call(PLUGIN_ID, { capabilities: [] }, INVOCATION, "revisions.record", {
      entityId: "doc-1",
      actor: "human",
      summary: "Save",
      payload: { format: "test/v1", encoding: "utf8", data: "hi" },
    }),
    (err: unknown) => (err as { code?: string; status?: number }).code === "capability_denied" && (err as { status?: number }).status === 403,
  );

  // Declared plugin succeeds for record, list, get
  const rec = await broker.call(PLUGIN_ID, { capabilities: [HOSTED_REVISION_CAPABILITY] }, INVOCATION, "revisions.record", {
    entityId: "doc-1",
    actor: "human",
    summary: "Save",
    payload: { format: "test/v1", encoding: "utf8", data: "hello" },
  }) as { meta: { revId: string; seq: number } };
  assert.equal(rec.meta.seq, 1);

  const list = await broker.call(PLUGIN_ID, { capabilities: [HOSTED_REVISION_CAPABILITY] }, INVOCATION, "revisions.list", {
    entityId: "doc-1",
  }) as { items: unknown[] };
  assert.equal(list.items.length, 1);

  const snap = await broker.call(PLUGIN_ID, { capabilities: [HOSTED_REVISION_CAPABILITY] }, INVOCATION, "revisions.get", {
    entityId: "doc-1",
    revId: rec.meta.revId,
  }) as { payload: { data: string } };
  assert.equal(snap.payload.data, "hello");

  // Broker without revisions store fails cleanly with 503 hosted_unavailable
  const unwired = new CapabilityBroker({ secrets: new MemorySecretStore() });
  await assert.rejects(
    unwired.call(PLUGIN_ID, { capabilities: [HOSTED_REVISION_CAPABILITY] }, INVOCATION, "revisions.list", { entityId: "doc-1" }),
    (err: unknown) => (err as { code?: string; status?: number }).code === "hosted_unavailable" && (err as { status?: number }).status === 503,
  );
});

test("HostedAgentAdapter injects hosted_canvas_reverts on before_agent_start and prepends [Host Revert Notice] on mid-turn tool calls", { timeout: 20_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "hosted-revisions-agent-"));
  const priorDir = process.env.PI_CODING_AGENT_DIR;
  const priorRoots = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";

  const ledger = new HostedRevertLedger();
  let failNextInvoke = false;
  const toolDescriptor: HostedToolDescriptor = {
    name: "canvas_edit",
    label: "Edit Canvas",
    description: "Edit a canvas entity",
    action: "edit",
    readonly: false,
    parameters: {
      type: "object",
      properties: { entityId: { type: "string" } },
      required: ["entityId"],
      additionalProperties: false,
    },
  };

  const adapter = new HostedAgentAdapter({
    policy: () => ({ enabled: true, exposure: "direct", allowNested: true }),
    consumeRevertNoticesForPrompt: sessionId => ledger.consumeForPrompt(sessionId),
    peekRevertNoticesForEntity: (sessionId, pluginId, entityId) => ledger.peekForEntity(sessionId, pluginId, entityId),
    consumeRevertNoticesForEntity: (sessionId, pluginId, entityId) => ledger.consumeForEntity(sessionId, pluginId, entityId),
    invoke: async (_id, request) => {
      if (failNextInvoke) {
        failNextInvoke = false;
        throw new HostedPluginError("revision_conflict", "Stale revision", { status: 409 });
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, entityId: (request.input as { entityId: string }).entityId }) }],
        details: { entityId: (request.input as { entityId: string }).entityId },
      };
    },
  });

  const workspaces = new WorkspaceSessions(
    () => {},
    () => undefined,
    () => false,
    undefined,
    undefined,
    undefined,
    [],
    { adapter, scope: (dir, sessionId) => ({ cwd: dir, sessionId, workspaceId: "ws-rev" }) },
  );

  t.after(async () => {
    adapter.thaw();
    await workspaces.dispose();
    await adapter.freeze();
    adapter.change(PLUGIN_ID, []);
    adapter.thaw();
    if (priorDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorDir;
    if (priorRoots === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = priorRoots;
    await rm(cwd, { recursive: true, force: true });
  });

  await workspaces.open(cwd, "new");
  const session = workspaces.session!;
  const sessionId = session.sessionManager.getSessionId();
  await adapter.freeze();
  adapter.change(PLUGIN_ID, [toolDescriptor]);
  adapter.thaw();

  const model = session.modelRuntime.getModels("openai")[0]!;
  await session.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
  await session.setModel(model);

  const seenSystemPrompts: string[] = [];
  const seenToolResults: string[] = [];
  let turn = 0;

  session.agent.streamFunction = async (m, context) => {
    turn += 1;
    seenSystemPrompts.push(session.systemPrompt ?? "");
    for (const msg of context.messages) {
      if (msg.role === "toolResult") {
        const text = msg.content.filter(b => b.type === "text").map(b => b.text).join("\n");
        seenToolResults.push(text);
      }
    }
    let content: AssistantMessage["content"] = [{ type: "text", text: "ok" }];
    let stopReason: "stop" | "toolUse" = "stop";
    if (turn === 2) {
      // Mid-turn: record a revert right before the tool runs!
      ledger.record(sessionId, {
        noticeId: "revn_midturn",
        pluginId: PLUGIN_ID,
        alias: "Canvas",
        entityId: "doc-mid",
        title: "Midturn Board",
        revertedFromRevId: "rev_0002_mid",
        revertedFromSeq: 2,
        revertedFromSummary: "AI shifted box",
        restoredToRevId: "rev_0001_mid",
        restoredToSeq: 1,
        currentRevId: "rev_0003_mid",
        currentSeq: 3,
        userReason: "Do not shift box",
        revertedAt: Date.now(),
      });
      content = [{ type: "toolCall", id: "call-mid-1", name: "canvas_edit", arguments: { entityId: "doc-mid" } }];
      stopReason = "toolUse";
    } else if (turn === 4) {
      // Mid-turn conflict error test
      ledger.record(sessionId, {
        noticeId: "revn_conflict",
        pluginId: PLUGIN_ID,
        alias: "Canvas",
        entityId: "doc-conflict",
        revertedFromRevId: "rev_0004_c",
        revertedFromSeq: 4,
        revertedFromSummary: "AI overwrote colors",
        restoredToRevId: "rev_0003_c",
        restoredToSeq: 3,
        currentRevId: "rev_0005_c",
        currentSeq: 5,
        revertedAt: Date.now(),
      });
      failNextInvoke = true;
      content = [{ type: "toolCall", id: "call-conflict-1", name: "canvas_edit", arguments: { entityId: "doc-conflict" } }];
      stopReason = "toolUse";
    }
    const message: AssistantMessage = {
      role: "assistant",
      api: m.api,
      provider: m.provider,
      model: m.id,
      timestamp: Date.now(),
      content,
      stopReason,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: stopReason, message });
    stream.end(message);
    return stream;
  };

  // Turn 1: pre-turn revert is injected into system prompt via `hosted_canvas_reverts` section.
  ledger.record(sessionId, {
    noticeId: "revn_turn1",
    pluginId: PLUGIN_ID,
    alias: "Canvas",
    entityId: "doc-turn1",
    title: "Landing Page",
    revertedFromRevId: "rev_0002_a",
    revertedFromSeq: 2,
    revertedFromSummary: "AI changed layout",
    restoredToRevId: "rev_0001_a",
    restoredToSeq: 1,
    currentRevId: "rev_0003_a",
    currentSeq: 3,
    userReason: "Keep two-column grid",
    revertedAt: Date.now(),
  });
  await session.prompt("Continue working on the landing page");
  assert.match(seenSystemPrompts[0]!, /reverted v2 \("AI changed layout"\) back to v1 \(now v3\) — user note: "Keep two-column grid"/);

  // Turn 2 (+ tool result on Turn 3): notice was consumed on Turn 1, mid-turn notice is prepended to tool output!
  await session.prompt("Apply minor tweak");
  assert.doesNotMatch(seenSystemPrompts[1]!, /AI changed layout/, "consumed revert notice must not repeat on subsequent turns");
  assert.ok(
    seenToolResults.some(text => text.includes("[Host Revert Notice]") && text.includes("Do not shift box")),
    "mid-turn revert notice must be prepended to tool output",
  );

  // Turn 4 (+ error tool result on Turn 5): conflict error includes [Host Revert Notice]
  await session.prompt("Retry color edit");
  assert.ok(
    seenToolResults.some(text => text.includes("Stale revision") && text.includes("[Host Revert Notice]") && text.includes("AI overwrote colors")),
    "conflict error must include [Host Revert Notice]",
  );
});

test("HTTP revision routes require auth/origin, validate inputs, and parseBridgeEvent accepts hosted_revision_changed", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-revisions-routes-"));
  const { host } = terminalHost(root);
  let lastList: unknown;
  let lastRestore: unknown;
  host.hosted = {
    inventory: async () => ({ plugins: [] }),
    manage: async () => ({ plugins: [] }),
    action: async () => ({ ok: true }),
    views: async () => ({ viewToken: "t", commands: [] }),
    asset: async () => null,
    revisionsList: async input => {
      lastList = input;
      return {
        entityId: input.entityId,
        headRevId: "rev_0001_abc",
        headSeq: 1,
        undoAiTarget: null,
        items: [],
        hasMore: false,
        supportsRevisions: true,
        pluginId: input.pluginId,
      };
    },
    revisionsRestore: async input => {
      lastRestore = input;
      return {
        restore: { entityId: input.entityId, restoredToRevId: input.targetRevId, restoredToSeq: 1, newRevId: "rev_0002_def", newSeq: 2 },
        revisions: { entityId: input.entityId, headRevId: "rev_0002_def", headSeq: 2, undoAiTarget: null, items: [], hasMore: false },
      };
    },
  };

  const bridge = await startBridge(
    host,
    new URL("../../web/dist", import.meta.url).pathname,
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(root, "preferences.json") },
  );
  t.after(async () => {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  });

  const url = new URL(bridge.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };

  // GET /api/hosted-plugins/revisions
  assert.equal((await fetch(`${url.origin}/api/hosted-plugins/revisions?sessionId=s1&pluginId=${encodeURIComponent(PLUGIN_ID)}&entityId=doc-1`)).status, 401);
  assert.equal((await fetch(`${url.origin}/api/hosted-plugins/revisions?sessionId=s1&pluginId=${encodeURIComponent(PLUGIN_ID)}`, { headers })).status, 400);
  const listRes = await fetch(
    `${url.origin}/api/hosted-plugins/revisions?sessionId=s1&pluginId=${encodeURIComponent(PLUGIN_ID)}&entityId=doc-1&scope=workspace&limit=10&beforeSeq=5`,
    { headers },
  );
  assert.equal(listRes.status, 200);
  assert.deepEqual(lastList, { sessionId: "s1", pluginId: PLUGIN_ID, entityId: "doc-1", scope: "workspace", limit: 10, beforeSeq: 5 });

  // POST /api/hosted-plugins/revisions/restore
  const postRestore = (body: unknown, extra: Record<string, string> = {}) =>
    fetch(`${url.origin}/api/hosted-plugins/revisions/restore`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });

  assert.equal((await postRestore({ sessionId: "s1", pluginId: PLUGIN_ID, entityId: "doc-1", targetRevId: "rev_0001_abc" }, { Origin: "https://evil.invalid" })).status, 403);
  assert.equal((await postRestore({ sessionId: "s1", pluginId: PLUGIN_ID, entityId: "doc-1", targetRevId: "rev_0001_abc" }, { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await postRestore({ sessionId: "s1", pluginId: PLUGIN_ID, entityId: "../escape", targetRevId: "rev_0001_abc" })).status, 400);
  const okRestore = await postRestore({ sessionId: "s1", pluginId: PLUGIN_ID, entityId: "doc-1", targetRevId: "rev_0001_abc", reason: "Keep v1" });
  assert.equal(okRestore.status, 200);
  assert.deepEqual(lastRestore, { sessionId: "s1", pluginId: PLUGIN_ID, entityId: "doc-1", targetRevId: "rev_0001_abc", reason: "Keep v1" });

  // Draining fence blocks restore with 409 host_restarting
  await assert.rejects(
    hostedApi(host.hosted, "/api/hosted-plugins/revisions/restore", { sessionId: "s1", pluginId: PLUGIN_ID, entityId: "doc-1", targetRevId: "rev_0001_abc" }, { draining: true }),
    (err: unknown) => (err as { code?: string; status?: number }).code === "host_restarting" && (err as { status?: number }).status === 409,
  );

  // Bridge event parser validates hosted_revision_changed
  const parsed = parseBridgeEvent({
    type: "hosted_revision_changed",
    event: {
      sessionId: "s1",
      pluginId: PLUGIN_ID,
      entityId: normalizeRevisionEntityId("doc-1")!,
      revId: "rev_0002_def",
      seq: 2,
      actor: "revert",
      summary: "Reverted to v1",
      forceReload: true,
    },
  });
  assert.equal(parsed.type, "hosted_revision_changed");
  assert.throws(() => parseBridgeEvent({ type: "hosted_revision_changed", event: { sessionId: "s1" } }));
});

test("Hardening: contiguous AI undo target, fixed-window coalescing, dual-alias notices, and missing-blob 409", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-revisions-harden-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  let clock = 5_000_000;
  const store = new HostedRevisionStore(root, {
    now: () => clock,
    maxRevisionsPerEntity: 4,
    coalesceWindowMs: 30_000,
  });

  // 1. Fixed-window coalescing caps burst at 30s from first write (does not slide indefinitely).
  const h1 = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "fixed-win",
    actor: "human",
    summary: "Edit 1",
    coalesceKey: "sync:fixed-win",
    payload: { format: "doc/v1", encoding: "utf8", data: "v1" },
  });
  clock += 20_000;
  const h1b = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "fixed-win",
    actor: "human",
    summary: "Edit 2",
    coalesceKey: "sync:fixed-win",
    payload: { format: "doc/v1", encoding: "utf8", data: "v1b" },
  });
  assert.equal(h1b.coalesced, true);
  assert.equal(h1b.meta.seq, h1.meta.seq);

  clock += 20_000; // 40s since burst start -> must NOT coalesce
  const h2 = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "fixed-win",
    actor: "human",
    summary: "Edit 3",
    coalesceKey: "sync:fixed-win",
    payload: { format: "doc/v1", encoding: "utf8", data: "v2" },
  });
  assert.equal(h2.coalesced, undefined);
  assert.equal(h2.meta.seq, 2);

  // 2. Contiguous AI run walks back to latest non-agent revision AND pruning protects that human milestone.
  await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "ai-run",
    actor: "human",
    summary: "Human baseline",
    payload: { format: "doc/v1", encoding: "utf8", data: "h1" },
  });
  for (let i = 1; i <= 4; i += 1) {
    await store.record(PLUGIN_ID, INVOCATION, {
      entityId: "ai-run",
      actor: "agent",
      summary: `AI pass ${i}`,
      payload: { format: "doc/v1", encoding: "utf8", data: `ai-${i}` },
    });
  }
  const aiRunList = await store.list(PLUGIN_ID, INVOCATION, { entityId: "ai-run" });
  assert.equal(aiRunList.undoAiTarget?.targetSeq, 1, "contiguous AI run should undo back to pre-run human baseline");
  assert.ok(aiRunList.items.some(item => item.seq === 1), "latest human milestone must survive AI-run pruning");

  // 3. All-agent stream (v1 agent -> v2 agent) falls back undoAiTarget to v1.
  await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "all-ai",
    actor: "agent",
    summary: "AI create",
    payload: { format: "doc/v1", encoding: "utf8", data: "a1" },
  });
  await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "all-ai",
    actor: "agent",
    summary: "AI patch",
    payload: { format: "doc/v1", encoding: "utf8", data: "a2" },
  });
  const allAiList = await store.list(PLUGIN_ID, INVOCATION, { entityId: "all-ai" });
  assert.equal(allAiList.undoAiTarget?.targetSeq, 1);
  assert.equal(allAiList.undoAiTarget?.aiSeq, 2);

  // 4. Dual-alias revert notice matching & multi-ID extraction.
  const ledger = new HostedRevertLedger();
  ledger.record("sess-dual", {
    noticeId: "revn_dual",
    pluginId: PLUGIN_ID,
    entityId: "file:notes/spec.md",
    aliasEntityIds: ["doc-xyz"],
    revertedFromRevId: "rev_0002_x",
    revertedFromSeq: 2,
    revertedFromSummary: "AI rewrote intro",
    restoredToRevId: "rev_0001_x",
    restoredToSeq: 1,
    currentRevId: "rev_0003_x",
    currentSeq: 3,
    revertedAt: Date.now(),
  });
  assert.deepEqual(
    extractRevisionEntityIds({ docId: "doc-xyz", path: "notes/spec.md" }),
    ["doc-xyz", "file:notes/spec.md"],
  );
  const matched = ledger.consumeForEntity("sess-dual", PLUGIN_ID, ["doc-xyz"]);
  assert.equal(matched.length, 1);
  assert.equal(matched[0]!.noticeId, "revn_dual");
  assert.equal(ledger.consumeForEntity("sess-dual", PLUGIN_ID, "file:notes/spec.md").length, 0);

  // 5. Missing CAS blob returns structured 409 revision_blob_missing instead of raw ENOENT.
  const missingRec = await store.record(PLUGIN_ID, INVOCATION, {
    entityId: "missing-blob",
    actor: "human",
    summary: "Will lose blob",
    payload: { format: "doc/v1", encoding: "utf8", data: "lost" },
  });
  const blobsDir = join(store.revRoot(PLUGIN_ID), "blobs");
  await rm(blobsDir, { recursive: true, force: true });
  await assert.rejects(
    store.get(PLUGIN_ID, INVOCATION, { entityId: "missing-blob", revId: missingRec.meta.revId }),
    (err: unknown) => (err as { code?: string; status?: number }).code === "revision_blob_missing" && (err as { status?: number }).status === 409,
  );
});
