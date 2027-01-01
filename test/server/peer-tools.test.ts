import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import { BUILTIN_IDS } from "../../src/contracts/plugins.ts";
import {
  PEER_DELEGATE_APPROVAL,
  type PeerDelegatedSessionInput,
  type PeerDelegatedSessionStatusView,
  type PeerDelegatedSessionView,
  type PeerFleetMachineView,
  type PeerFleetResponse,
} from "../../src/contracts/fleet.ts";
import type { RecordDelegationInput } from "../../src/server/peers/fleet-coordinator.ts";
import { builtinAgentTools } from "../../src/plugins/builtin/server.ts";
import {
  clampWaitSeconds,
  peerTools,
  PeerTrustStore,
  type PeerToolHost,
} from "../../src/plugins/builtin/peers/server/tools.ts";

function fakeContext(sessionId: string, cwd = "/local/work"): ExtensionToolContext {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
    },
  } as unknown as ExtensionToolContext;
}

function makeMachine(overrides: Partial<PeerFleetMachineView> = {}): PeerFleetMachineView {
  return {
    nodeId: "node-mac-mini",
    machineId: "machine-mini-001",
    name: "Mac mini",
    online: true,
    os: "darwin",
    arch: "arm64",
    tags: ["gpu", "render"],
    linkType: "direct",
    rttMs: 14,
    webappState: "running",
    piWebappVersion: "0.1.68",
    embeddedSupported: true,
    snapshot: {
      protocolVersion: 1,
      piWebappVersion: "0.1.68",
      embeddedStageSupported: true,
      hostname: "mac-mini.local",
      workspaces: [
        { id: "ws-mini-1", path: "/Users/dev/video", title: "video", available: true },
      ],
      sessions: [
        {
          id: "sess-busy-1",
          workspaceId: "ws-mini-1",
          path: null,
          name: "Render shot",
          modified: "2026-12-25T00:00:00.000Z",
          idle: false,
          pendingApprovalCount: 1,
        },
        {
          id: "sess-idle-1",
          workspaceId: "ws-mini-1",
          path: null,
          name: "Done",
          modified: "2026-12-24T00:00:00.000Z",
          idle: true,
          delegated: { fromMachineName: "laptop", parentSessionId: "p-1" },
          pendingApprovalCount: 0,
        },
      ],
      pendingApprovals: [
        {
          approvalKind: "interaction",
          requestId: "req-1",
          sessionId: "sess-busy-1",
          pluginId: BUILTIN_IDS.terminal,
          title: "Approve command",
          summary: "npm run render",
        },
      ],
      workflowJobs: [
        {
          jobId: "job-1",
          pluginId: "@chengzhiyi/pi-video",
          action: "render",
          targetNode: "node-mac-mini",
          state: "running",
        } as PeerFleetMachineView["snapshot"] extends infer S
          ? S extends { workflowJobs: Array<infer J> } ? J : never
          : never,
      ],
      installedPlugins: [
        { id: "@chengzhiyi/pi-video", name: "Video", workflowActions: ["render", "probe"] },
      ],
    },
    ...overrides,
  };
}

function makeHost(options: {
  machines?: PeerFleetMachineView[];
  askImpl?: (request: WebInteraction, signal?: AbortSignal) => Promise<unknown>;
  delegateImpl?: (input: PeerDelegatedSessionInput) => Promise<PeerDelegatedSessionView>;
  statusImpl?: (peerId: string, sessionId: string) => Promise<PeerDelegatedSessionStatusView>;
  abortImpl?: (peerId: string, sessionId: string) => Promise<{ ok: true; state: "running" | "awaiting_approval" | "done" | "failed" | "aborted" }>;
  pollIntervalMs?: number;
} = {}) {
  const asked: WebInteraction[] = [];
  const delegated: PeerDelegatedSessionInput[] = [];
  const recorded: RecordDelegationInput[] = [];
  const statusCalls: Array<{ peerId: string; sessionId: string }> = [];
  const abortCalls: Array<{ peerId: string; sessionId: string }> = [];
  let refreshCount = 0;
  const trust = new PeerTrustStore();

  const fleet: PeerFleetResponse = {
    machines: options.machines ?? [
      makeMachine(),
      makeMachine({
        nodeId: "node-linux-box",
        machineId: "machine-linux-002",
        name: "Linux Box",
        rttMs: 42,
        tags: ["ci"],
      }),
    ],
    syncedAt: "2026-12-25T00:10:00.000Z",
  };

  const host: PeerToolHost = {
    trust,
    localHostname: "macbook-pro",
    pollIntervalMs: options.pollIntervalMs ?? 5,
    async ask(request, signal) {
      asked.push(request);
      if (options.askImpl) return options.askImpl(request, signal);
      return { allow: true };
    },
    async fetchFleet() {
      return fleet;
    },
    async delegateSession(input) {
      delegated.push(input);
      if (options.delegateImpl) return options.delegateImpl(input);
      return {
        sessionId: "remote-sess-1",
        workspaceId: input.workspaceId ?? "ws-mini-1",
        workspacePath: input.workspacePath ?? "/Users/dev/video",
        title: input.title,
        status: "running",
        createdAt: "2026-12-25T00:11:00.000Z",
      };
    },
    async getDelegatedSessionStatus(peerId, sessionId) {
      statusCalls.push({ peerId, sessionId });
      if (options.statusImpl) return options.statusImpl(peerId, sessionId);
      return {
        sessionId,
        workspaceId: "ws-mini-1",
        workspacePath: "/Users/dev/video",
        title: "Render episode",
        state: "done",
        summary: "Rendered 360 frames cleanly",
        lastAssistantText: "All checks passed and output is saved.",
        pendingApprovals: [],
        updatedAt: "2026-12-25T00:12:00.000Z",
      };
    },
    async abortDelegatedSession(peerId, sessionId) {
      abortCalls.push({ peerId, sessionId });
      if (options.abortImpl) return options.abortImpl(peerId, sessionId);
      return { ok: true, state: "aborted" };
    },
    recordDelegation(input) {
      recorded.push(input);
      return {
        peerId: input.peerId,
        peerName: input.peerName,
        sessionId: input.sessionId,
        workspaceId: input.workspaceId,
        workspacePath: input.workspacePath,
        title: input.title,
        ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
        state: "running",
        summary: "",
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        unread: false,
      };
    },
    async refreshFleet() {
      refreshCount += 1;
    },
  };

  return { host, trust, asked, delegated, recorded, statusCalls, abortCalls, getRefreshCount: () => refreshCount };
}

test("single-machine purity: builtinAgentTools without peers returns only terminal tools", () => {
  const tools = builtinAgentTools({
    async run() { return {}; },
    async ask() { return { allow: false }; },
  });
  assert.deepEqual(tools.map(t => t.name), ["terminal_send", "terminal_read"]);
});

test("hop <= 1 filtering omits peer_delegate for delegated sessions while keeping other peer tools", () => {
  const { host } = makeHost();
  const filtered = peerTools(host, { allowDelegate: false });
  assert.deepEqual(filtered.map(t => t.name), ["peer_list", "peer_session_status", "peer_session_abort"]);

  const { ask, ...peers } = host;
  const delegatedBuiltins = builtinAgentTools({
    async run() { return {}; },
    ask,
    peers,
    delegated: true,
  });
  assert.deepEqual(
    delegatedBuiltins.map(t => t.name),
    ["terminal_send", "terminal_read", "peer_list", "peer_session_status", "peer_session_abort"],
  );
});

test("1A upfront approval sends exact request metadata and decline aborts without calling delegateSession", async () => {
  const { host, asked, delegated, recorded } = makeHost({
    askImpl: async () => ({ allow: false }),
  });
  const tool = peerTools(host).find(t => t.name === "peer_delegate")!;

  await assert.rejects(
    () => tool.execute(
      "call-1",
      {
        peerId: "Mac mini",
        workspaceId: "ws-mini-1",
        workspacePath: "/Users/dev/video",
        title: "Render cut",
        prompt: "Run npm run render and report status",
      },
      undefined,
      undefined,
      fakeContext("parent-sess-1"),
    ),
    /declined/i,
  );

  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.sessionId, "parent-sess-1");
  assert.equal(asked[0]!.pluginId, BUILTIN_IDS.peers);
  assert.equal(asked[0]!.kind, PEER_DELEGATE_APPROVAL);
  assert.deepEqual(asked[0]!.data, {
    peerId: "node-mac-mini",
    peerName: "Mac mini",
    workspaceId: "ws-mini-1",
    workspacePath: "/Users/dev/video",
    title: "Render cut",
    prompt: "Run npm run render and report status",
  });
  assert.equal(delegated.length, 0);
  assert.equal(recorded.length, 0);
});

test("session-scoped in-memory trust isolates by (sessionId, peerId) and clears cleanly", async () => {
  let decision: { allow: boolean; trustForSession?: boolean } = { allow: true, trustForSession: false };
  const { host, trust, asked, delegated } = makeHost({
    askImpl: async () => decision,
  });
  const tool = peerTools(host).find(t => t.name === "peer_delegate")!;

  // 1) trustForSession: false prompts again on the next call to the same peer
  await tool.execute("c1", { peerId: "node-mac-mini", title: "T1", prompt: "P1" }, undefined, undefined, fakeContext("sess-A"));
  assert.equal(asked.length, 1);
  assert.equal(trust.isTrusted("sess-A", "node-mac-mini"), false);

  // 2) trustForSession: true trusts ONLY (sess-A, node-mac-mini)
  decision = { allow: true, trustForSession: true };
  await tool.execute("c2", { peerId: "mac mini", title: "T2", prompt: "P2" }, undefined, undefined, fakeContext("sess-A"));
  assert.equal(asked.length, 2);
  assert.equal(trust.isTrusted("sess-A", "node-mac-mini"), true);

  // 3) Same session + same peer (even referenced by nodeId) skips host.ask
  await tool.execute("c3", { peerId: "node-mac-mini", title: "T3", prompt: "P3" }, undefined, undefined, fakeContext("sess-A"));
  assert.equal(asked.length, 2);

  // 4) Same session + DIFFERENT peer STILL prompts
  await tool.execute("c4", { peerId: "Linux Box", title: "T4", prompt: "P4" }, undefined, undefined, fakeContext("sess-A"));
  assert.equal(asked.length, 3);
  assert.equal(asked[2]!.sessionId, "sess-A");
  assert.equal((asked[2]!.data as { peerId: string }).peerId, "node-linux-box");

  // 5) DIFFERENT session + original peer STILL prompts
  decision = { allow: true, trustForSession: false };
  await tool.execute("c5", { peerId: "Mac mini", title: "T5", prompt: "P5" }, undefined, undefined, fakeContext("sess-B"));
  assert.equal(asked.length, 4);
  assert.equal(asked[3]!.sessionId, "sess-B");

  // 6) clearSession / clearAll revokes trust
  trust.clearSession("sess-A");
  assert.equal(trust.isTrusted("sess-A", "node-mac-mini"), false);
  assert.equal(trust.isTrusted("sess-A", "node-linux-box"), false);
  trust.trust("sess-C", "node-mac-mini");
  trust.clearAll();
  assert.equal(trust.isTrusted("sess-C", "node-mac-mini"), false);
  assert.equal(delegated.length, 5);
});

test("peer_delegate resolves name case-insensitively, rejects ambiguous or unavailable peers, and polls waitSeconds until done", async () => {
  let pollCount = 0;
  const { host, delegated, recorded, statusCalls, getRefreshCount } = makeHost({
    pollIntervalMs: 5,
    statusImpl: async (_peerId, sessionId) => {
      pollCount += 1;
      if (pollCount < 2) {
        return {
          sessionId,
          workspaceId: "ws-mini-1",
          workspacePath: "/Users/dev/video",
          title: "Render cut",
          state: "running",
          summary: "Working frame 120",
          pendingApprovals: [],
          updatedAt: "2026-12-25T00:11:01.000Z",
        };
      }
      return {
        sessionId,
        workspaceId: "ws-mini-1",
        workspacePath: "/Users/dev/video",
        title: "Render cut",
        state: "done",
        summary: "Completed render",
        lastAssistantText: "Output written to out.mp4",
        pendingApprovals: [],
        updatedAt: "2026-12-25T00:11:02.000Z",
      };
    },
  });
  const tool = peerTools(host).find(t => t.name === "peer_delegate")!;

  const res = await tool.execute(
    "call-wait",
    {
      peerId: "mac mini",
      workspaceId: "ws-mini-1",
      workspacePath: "/Users/dev/video",
      title: "Render cut",
      prompt: "Render final video",
      waitSeconds: 5,
    },
    undefined,
    undefined,
    fakeContext("parent-1"),
  );

  assert.equal(delegated[0]!.peerId, "node-mac-mini");
  assert.equal(delegated[0]!.fromMachineName, "macbook-pro");
  assert.equal(delegated[0]!.parentSessionId, "parent-1");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.peerId, "node-mac-mini");
  assert.equal(recorded[0]!.peerName, "Mac mini");
  assert.equal(statusCalls.length, 2);
  assert.ok(getRefreshCount() >= 1);
  assert.deepEqual(res.details, {
    peerId: "node-mac-mini",
    peerName: "Mac mini",
    sessionId: "remote-sess-1",
    workspaceId: "ws-mini-1",
    workspacePath: "/Users/dev/video",
    title: "Render cut",
    status: "done",
    summary: "Completed render",
    lastAssistantText: "Output written to out.mp4",
  });
  const text = res.content.map(c => c.type === "text" ? c.text : "").join("\n");
  assert.match(text, /Mac mini/);
  assert.match(text, /done/);
  assert.match(text, /Completed render/);

  // waitSeconds clamping bounds
  assert.equal(clampWaitSeconds(undefined), 0);
  assert.equal(clampWaitSeconds(-10), 0);
  assert.equal(clampWaitSeconds(Number.NaN), 0);
  assert.equal(clampWaitSeconds(12.5), 12.5);
  assert.equal(clampWaitSeconds(999), 30);

  // Ambiguous name rejected before ask/delegate
  const ambig = makeHost({
    machines: [
      makeMachine({ nodeId: "n1", name: "Studio Mac" }),
      makeMachine({ nodeId: "n2", name: "studio mac" }),
    ],
  });
  await assert.rejects(
    () => peerTools(ambig.host).find(t => t.name === "peer_delegate")!.execute(
      "c-ambig",
      { peerId: "Studio Mac", title: "T", prompt: "P" },
      undefined,
      undefined,
      fakeContext("s1"),
    ),
    /ambiguous|multiple/i,
  );
  assert.equal(ambig.asked.length, 0);
  assert.equal(ambig.delegated.length, 0);

  // Offline / non-running peer rejected before ask/delegate
  const offline = makeHost({
    machines: [makeMachine({ online: false, webappState: "unreachable" })],
  });
  await assert.rejects(
    () => peerTools(offline.host).find(t => t.name === "peer_delegate")!.execute(
      "c-off",
      { peerId: "Mac mini", title: "T", prompt: "P" },
      undefined,
      undefined,
      fakeContext("s1"),
    ),
    /offline/i,
  );
  assert.equal(offline.asked.length, 0);

  const stopped = makeHost({
    machines: [makeMachine({ online: true, webappState: "stopped" })],
  });
  await assert.rejects(
    () => peerTools(stopped.host).find(t => t.name === "peer_delegate")!.execute(
      "c-stop",
      { peerId: "Mac mini", title: "T", prompt: "P" },
      undefined,
      undefined,
      fakeContext("s1"),
    ),
    /stopped/i,
  );
  assert.equal(stopped.asked.length, 0);
});

test("peer_list, peer_session_status, and peer_session_abort return structured text and details", async () => {
  const { host, statusCalls, abortCalls, getRefreshCount } = makeHost({
    statusImpl: async (_peerId, sessionId) => ({
      sessionId,
      workspaceId: "ws-mini-1",
      workspacePath: "/Users/dev/video",
      title: "Render cut",
      state: "awaiting_approval",
      summary: "Waiting to run ffmpeg",
      lastAssistantText: "Need permission to overwrite out.mp4",
      pendingApprovals: [
        {
          approvalKind: "interaction",
          requestId: "req-99",
          sessionId,
          pluginId: BUILTIN_IDS.terminal,
          title: "Run ffmpeg",
          summary: "ffmpeg -y -i in.mp4 out.mp4",
        },
      ],
      updatedAt: "2026-12-25T00:15:00.000Z",
      error: "Approval required",
    }),
  });
  const tools = peerTools(host);
  const listTool = tools.find(t => t.name === "peer_list")!;
  const statusTool = tools.find(t => t.name === "peer_session_status")!;
  const abortTool = tools.find(t => t.name === "peer_session_abort")!;

  const listRes = await listTool.execute("l1", {}, undefined, undefined, fakeContext("s1"));
  const listText = listRes.content.map(c => c.type === "text" ? c.text : "").join("\n");
  assert.match(listText, /Mac mini/);
  assert.match(listText, /14ms/);
  assert.match(listText, /gpu, render/);
  assert.match(listText, /video/);
  assert.match(listText, /render, probe/);
  assert.match(listText, /1 busy/);
  const listDetails = listRes.details as { machines: Array<{ nodeId: string; activeCounts: { busySessions: number; delegatedSessions: number; pendingApprovals: number; workflowJobs: number } }> };
  assert.equal(listDetails.machines.length, 2);
  assert.deepEqual(listDetails.machines[0]!.activeCounts, {
    sessions: 2,
    busySessions: 1,
    delegatedSessions: 1,
    pendingApprovals: 1,
    workflowJobs: 1,
  });

  const statusRes = await statusTool.execute("st1", { peerId: "mac mini", sessionId: "remote-sess-9" }, undefined, undefined, fakeContext("s1"));
  assert.deepEqual(statusCalls, [{ peerId: "node-mac-mini", sessionId: "remote-sess-9" }]);
  const statusText = statusRes.content.map(c => c.type === "text" ? c.text : "").join("\n");
  assert.match(statusText, /awaiting_approval/);
  assert.match(statusText, /Waiting to run ffmpeg/);
  assert.match(statusText, /Need permission to overwrite out\.mp4/);
  assert.match(statusText, /Run ffmpeg/);
  assert.match(statusText, /Approval required/);
  assert.equal((statusRes.details as { state: string }).state, "awaiting_approval");

  const abortRes = await abortTool.execute("ab1", { peerId: "machine-mini-001", sessionId: "remote-sess-9" }, undefined, undefined, fakeContext("s1"));
  assert.deepEqual(abortCalls, [{ peerId: "node-mac-mini", sessionId: "remote-sess-9" }]);
  assert.equal(getRefreshCount(), 1);
  const abortText = abortRes.content.map(c => c.type === "text" ? c.text : "").join("\n");
  assert.match(abortText, /aborted/i);
  assert.deepEqual(abortRes.details, {
    peerId: "node-mac-mini",
    peerName: "Mac mini",
    sessionId: "remote-sess-9",
    ok: true,
    state: "aborted",
  });
});

test("peer_delegate polling respects AbortSignal and returns current session details cleanly", async () => {
  const controller = new AbortController();
  let polls = 0;
  const { host } = makeHost({
    pollIntervalMs: 50,
    statusImpl: async (_peerId, sessionId) => {
      polls += 1;
      controller.abort();
      return {
        sessionId,
        workspaceId: "ws-mini-1",
        workspacePath: "/Users/dev/video",
        title: "Long job",
        state: "running",
        summary: "Still running",
        pendingApprovals: [],
        updatedAt: "2026-12-25T00:20:00.000Z",
      };
    },
  });
  const tool = peerTools(host).find(t => t.name === "peer_delegate")!;
  const res = await tool.execute(
    "c-abort-wait",
    { peerId: "Mac mini", title: "Long job", prompt: "Do work", waitSeconds: 30 },
    controller.signal,
    undefined,
    fakeContext("s1"),
  );
  assert.equal(polls, 1);
  assert.equal((res.details as { status: string }).status, "running");
  const text = res.content.map(c => c.type === "text" ? c.text : "").join("\n");
  assert.match(text, /stopped waiting|aborted/i);
  assert.match(text, /peer_session_abort/);
});
