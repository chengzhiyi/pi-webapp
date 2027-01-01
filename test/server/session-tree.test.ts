import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import type { SessionTreeNavigateRequest, SessionTreeNodeView, SessionView } from "../../src/contracts/bridge-contract.ts";
import { projectSessionTree } from "../../src/server/sessions/tree.ts";
import { projectEntry } from "../../src/server/sessions/view.ts";
import { startBridge } from "../../src/server/transport/bridge.ts";
import {
  buildActivePath,
  countTreeLeaves,
  findNearestVisibleId,
  flattenSessionTree,
} from "../../src/client/conversation/session-tree/session-tree-model.ts";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

function makeAssistantMessage(text: string, toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) {
  const content: Array<Record<string, unknown>> = [];
  if (text) content.push({ type: "text", text });
  if (toolCalls) {
    for (const tc of toolCalls) content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
  }
  return {
    role: "assistant" as const,
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: toolCalls?.length ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

function makeUserMessage(text: string) {
  return { role: "user" as const, content: text, timestamp: Date.now() };
}

function makeToolResult(toolCallId: string, toolName: string, text: string, isError = false) {
  return {
    role: "toolResult" as const,
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: Date.now(),
  };
}

test("projectEntry projects branch_summary entries and passes bridge event validation", () => {
  const manager = SessionManager.inMemory("/tmp/pi-tree-test");
  const u1 = manager.appendMessage(makeUserMessage("hello"));
  const a1 = manager.appendMessage(makeAssistantMessage("hi") as never);
  manager.branchWithSummary(u1, "Explored JWT and decided to switch.", { readFiles: [], modifiedFiles: [] });
  const branch = manager.getBranch();
  const summaryEntry = branch.find((entry) => entry.type === "branch_summary");
  assert.ok(summaryEntry, "branch_summary entry exists");

  const projected = projectEntry(summaryEntry);
  assert.ok(projected);
  assert.equal(projected.role, "notice");
  assert.deepEqual(projected.branchSummary, { fromId: a1 });
  assert.equal(projected.blocks[0]?.text, "Explored JWT and decided to switch.");

  const snapshot: SessionView = {
    schemaVersion: 1,
    sessionId: manager.getSessionId(),
    cwd: "/tmp/pi-tree-test",
    name: "Tree Test",
    model: "anthropic/claude-sonnet-4",
    thinkingLevel: "medium",
    thinkingLevels: ["off", "medium"],
    idle: true,
    contextUsage: null,
    messages: [projected],
    pluginEntries: [],
  };
  const event = parseBridgeEvent({ type: "snapshot", session: snapshot });
  assert.equal(event.type, "snapshot");
  assert.deepEqual(event.session.messages[0]?.branchSummary, { fromId: a1 });
});

test("projectSessionTree maps multi-branch SessionManager trees with tool call names and labels", () => {
  const manager = SessionManager.inMemory("/tmp/pi-tree-test");
  const u1 = manager.appendMessage(makeUserMessage("hi"));
  const a1 = manager.appendMessage(makeAssistantMessage("Hi! How can I help?", [{ id: "tc-1", name: "read", arguments: { path: "src/app.ts" } }]) as never);
  const t1 = manager.appendMessage(makeToolResult("tc-1", "read", "file contents") as never);

  // Branch A
  const uA = manager.appendMessage(makeUserMessage("branch A question"));
  const aA = manager.appendMessage(makeAssistantMessage("branch A answer") as never);
  manager.appendLabelChange(uA, "branch-a");

  // Branch B from t1
  manager.branchWithSummary(t1, "Summary of branch A", {});
  const uB = manager.appendMessage(makeUserMessage("branch B question"));
  const aB = manager.appendMessage(makeAssistantMessage("branch B answer") as never);

  const view = projectSessionTree(manager.getSessionId(), manager.getTree(), manager.getLeafId(), {
    canNavigate: true,
    canAbortSummary: true,
  });

  assert.equal(view.currentLeafId, aB);
  assert.equal(view.canNavigate, true);
  assert.equal(view.canAbortSummary, true);
  assert.equal(countTreeLeaves(view.roots), 2);

  // Flatten in default mode and verify active branch is prioritized first at the fork.
  const rows = flattenSessionTree(view.roots, view.currentLeafId, {
    filterMode: "default",
    searchQuery: "",
    foldedIds: new Set(),
  });
  const ids = rows.map((row) => row.node.id);
  assert.ok(ids.includes(u1));
  assert.ok(ids.includes(a1));
  assert.ok(ids.includes(t1));
  assert.ok(ids.includes(uA));
  assert.ok(ids.includes(aA));
  assert.ok(ids.includes(uB));
  assert.ok(ids.includes(aB));

  // Linear prefix before fork stays completely flat (indent 0).
  assert.equal(rows.find((row) => row.node.id === u1)?.indent, 0);
  assert.equal(rows.find((row) => row.node.id === a1)?.indent, 0);
  assert.equal(rows.find((row) => row.node.id === t1)?.indent, 0);

  // Tool result carries toolName and path summary.
  const toolRow = rows.find((row) => row.node.id === t1);
  assert.equal(toolRow?.node.kind, "tool");
  assert.equal(toolRow?.node.toolName, "read");
  assert.match(toolRow?.node.text ?? "", /src\/app\.ts/);

  // Active branch (B) comes before inactive branch (A) in the flattened output.
  assert.ok(ids.indexOf(uB) < ids.indexOf(uA));
  assert.equal(rows.find((row) => row.node.id === uA)?.node.label, "branch-a");
});

test("flattenSessionTree supports compressed indentation, filtering, search, folding and nearest ancestor fallback", () => {
  const tree: SessionTreeNodeView[] = [
    {
      id: "n1", parentId: null, kind: "user", timestamp: "2026-12-06T00:00:00Z", text: "root prompt",
      children: [
        {
          id: "n2", parentId: "n1", kind: "assistant", timestamp: "2026-12-06T00:00:01Z", text: "root reply",
          children: [
            {
              id: "n3", parentId: "n2", kind: "user", timestamp: "2026-12-06T00:00:02Z", text: "branch one", label: "jwt",
              children: [
                { id: "n4", parentId: "n3", kind: "tool", toolName: "bash", timestamp: "2026-12-06T00:00:03Z", text: "npm test", children: [] },
              ],
            },
            {
              id: "n5", parentId: "n2", kind: "user", timestamp: "2026-12-06T00:00:04Z", text: "branch two",
              children: [
                { id: "n6", parentId: "n5", kind: "assistant", timestamp: "2026-12-06T00:00:05Z", text: "redis answer", children: [] },
              ],
            },
          ],
        },
      ],
    },
  ];

  const active = buildActivePath(tree, "n6");
  assert.deepEqual([...active].sort(), ["n1", "n2", "n5", "n6"]);

  // Default mode: n1, n2 are indent 0; n5/n3 are indent 1 with connector; n6/n4 are indent 2 grouping children.
  const full = flattenSessionTree(tree, "n6", { filterMode: "default", searchQuery: "", foldedIds: new Set() });
  assert.deepEqual(full.map((r) => [r.node.id, r.indent, r.showConnector]), [
    ["n1", 0, false],
    ["n2", 0, false],
    ["n5", 1, true],
    ["n6", 2, false],
    ["n3", 1, true],
    ["n4", 2, false],
  ]);

  // no-tools hides n4.
  const noTools = flattenSessionTree(tree, "n6", { filterMode: "no-tools", searchQuery: "", foldedIds: new Set() });
  assert.ok(!noTools.some((r) => r.node.id === "n4"));

  // user-only keeps n1, n5, n3.
  const userOnly = flattenSessionTree(tree, "n6", { filterMode: "user-only", searchQuery: "", foldedIds: new Set() });
  assert.deepEqual(userOnly.map((r) => r.node.id), ["n1", "n5", "n3"]);

  // labeled-only keeps n3.
  const labeled = flattenSessionTree(tree, "n6", { filterMode: "labeled-only", searchQuery: "", foldedIds: new Set() });
  assert.deepEqual(labeled.map((r) => r.node.id), ["n3"]);

  // Multi-token search matches label + text.
  const searched = flattenSessionTree(tree, "n6", { filterMode: "default", searchQuery: "jwt one", foldedIds: new Set() });
  assert.deepEqual(searched.map((r) => r.node.id), ["n3"]);

  // Folding n3 hides n4 and records hiddenCount = 1.
  const folded = flattenSessionTree(tree, "n6", { filterMode: "default", searchQuery: "", foldedIds: new Set(["n3"]) });
  assert.ok(!folded.some((r) => r.node.id === "n4"));
  assert.equal(folded.find((r) => r.node.id === "n3")?.hiddenCount, 1);

  // Nearest visible fallback walks up from hidden n4 to visible ancestor n3.
  assert.equal(findNearestVisibleId(tree, "n4", folded), "n3");
});

test("bridge serves /api/session/tree, navigate, abort-summary, and label routes with validation", async () => {
  const manager = SessionManager.inMemory("/tmp/pi-tree-bridge");
  const u1 = manager.appendMessage(makeUserMessage("first question"));
  const a1 = manager.appendMessage(makeAssistantMessage("first answer") as never);
  const navigateCalls: SessionTreeNavigateRequest[] = [];
  let abortCalled = 0;

  const sessionFixture = (): SessionView => ({
    schemaVersion: 1,
    sessionId: manager.getSessionId(),
    cwd: "/tmp/pi-tree-bridge",
    name: "Tree Bridge",
    model: "anthropic/claude-sonnet-4",
    thinkingLevel: "medium",
    thinkingLevels: ["off", "medium"],
    idle: true,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  });

  const dir = await mkdtemp(join(tmpdir(), "pi-tree-bridge-"));
  const bridge = await startBridge({
    snapshot: sessionFixture,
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
    send() {},
    abort() {},
    async newSession() {},
    sessionTree() {
      return projectSessionTree(manager.getSessionId(), manager.getTree(), manager.getLeafId(), {
        canNavigate: true,
        canAbortSummary: true,
      });
    },
    async navigateTree(_sessionId, request) {
      navigateCalls.push(request);
      return { cancelled: false, editorText: request.targetId === u1 ? "first question" : undefined };
    },
    abortTreeSummary() {
      abortCalled++;
    },
    setEntryLabel(_sessionId, entryId, label) {
      manager.appendLabelChange(entryId, label);
      return projectSessionTree(manager.getSessionId(), manager.getTree(), manager.getLeafId(), {
        canNavigate: true,
        canAbortSummary: true,
      });
    },
  }, webRoot, undefined, { pluginSettingsFile: join(dir, "plugins.json") });

  try {
    const url = new URL(bridge.url);
    const auth = { Authorization: `Bearer ${url.hash.slice(1)}` };
    const postHeaders = { ...auth, "Content-Type": "application/json", Origin: url.origin };
    const sid = manager.getSessionId();

    // GET /api/session/tree
    const treeRes = await fetch(`${url.origin}/api/session/tree?sessionId=${encodeURIComponent(sid)}`, { headers: auth });
    assert.equal(treeRes.status, 200);
    const tree = await treeRes.json() as { currentLeafId: string; roots: SessionTreeNodeView[] };
    assert.equal(tree.currentLeafId, a1);
    assert.equal(tree.roots[0]?.id, u1);

    // Wrong sessionId returns 409
    const wrongRes = await fetch(`${url.origin}/api/session/tree?sessionId=other`, { headers: auth });
    assert.equal(wrongRes.status, 409);

    // POST /api/session/tree/label sets and clears label
    const setLabelRes = await fetch(`${url.origin}/api/session/tree/label`, {
      method: "POST", headers: postHeaders, body: JSON.stringify({ sessionId: sid, entryId: u1, label: "bookmark-1" }),
    });
    assert.equal(setLabelRes.status, 200);
    const labeledTree = await setLabelRes.json() as { roots: SessionTreeNodeView[] };
    assert.equal(labeledTree.roots[0]?.label, "bookmark-1");

    const clearLabelRes = await fetch(`${url.origin}/api/session/tree/label`, {
      method: "POST", headers: postHeaders, body: JSON.stringify({ sessionId: sid, entryId: u1, label: "" }),
    });
    assert.equal(clearLabelRes.status, 200);
    const clearedTree = await clearLabelRes.json() as { roots: SessionTreeNodeView[] };
    assert.equal(clearedTree.roots[0]?.label, undefined);

    // POST /api/session/tree/navigate validates bad input and forwards valid requests
    const badNav = await fetch(`${url.origin}/api/session/tree/navigate`, {
      method: "POST", headers: postHeaders, body: JSON.stringify({ sessionId: sid, targetId: "" }),
    });
    assert.equal(badNav.status, 400);

    const navRes = await fetch(`${url.origin}/api/session/tree/navigate`, {
      method: "POST", headers: postHeaders,
      body: JSON.stringify({ sessionId: sid, targetId: u1, summarize: true, customInstructions: "keep decisions" }),
    });
    assert.equal(navRes.status, 200);
    const navBody = await navRes.json() as { cancelled: boolean; editorText?: string };
    assert.equal(navBody.cancelled, false);
    assert.equal(navBody.editorText, "first question");
    assert.deepEqual(navigateCalls, [{ targetId: u1, summarize: true, customInstructions: "keep decisions" }]);

    // POST /api/session/tree/abort-summary
    const abortRes = await fetch(`${url.origin}/api/session/tree/abort-summary`, {
      method: "POST", headers: postHeaders, body: JSON.stringify({ sessionId: sid }),
    });
    assert.equal(abortRes.status, 202);
    assert.equal(abortCalled, 1);
  } finally {
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
