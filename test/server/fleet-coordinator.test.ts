import assert from "node:assert/strict";
import test from "node:test";
import { parseBridgeEvent } from "../../src/contracts/bridge-events.ts";
import type { PeerDelegatedSessionStatusView, PeerFleetMachineView, PeerFleetResponse, PeerHostSnapshot } from "../../src/contracts/fleet.ts";
import type { WorkflowJobView } from "../../src/contracts/workspace-assets.ts";
import { FleetCoordinator } from "../../src/server/peers/fleet-coordinator.ts";
import { buildPeerHostSnapshot } from "../../src/server/peers/peer-host-snapshot.ts";

function makeSnapshot(hostname: string, overrides: Partial<PeerHostSnapshot> = {}): PeerHostSnapshot {
  return {
    protocolVersion: 1,
    piWebappVersion: "0.1.68",
    embeddedStageSupported: true,
    hostname,
    workspaces: [{ id: `ws-${hostname}`, path: `/work/${hostname}`, title: hostname }],
    sessions: [
      {
        id: `sess-${hostname}`,
        workspaceId: `ws-${hostname}`,
        path: `/work/${hostname}/sess.jsonl`,
        name: `Chat on ${hostname}`,
        modified: "2026-12-25T00:00:00.000Z",
        idle: true,
        pendingApprovalCount: 0,
      },
    ],
    pendingApprovals: [],
    workflowJobs: [],
    installedPlugins: [{ id: "pi-docs", name: "Docs", workflowActions: ["docs.render"] }],
    ...overrides,
  };
}

function makeMachine(nodeId: string, name: string, overrides: Partial<PeerFleetMachineView> = {}): PeerFleetMachineView {
  return {
    nodeId,
    name,
    online: true,
    tags: [],
    webappState: "running",
    piWebappVersion: "0.1.68",
    embeddedSupported: true,
    snapshot: makeSnapshot(name),
    ...overrides,
  };
}

function makeJob(jobId: string, targetNode = "local", overrides: Partial<WorkflowJobView> = {}): WorkflowJobView {
  return {
    jobId,
    pluginId: "pi-3d",
    action: "render",
    targetNode,
    state: "running",
    progress: "50%",
    startedAt: 1_700_000_000_000,
    endedAt: null,
    ...overrides,
  };
}

const flushAsync = () => new Promise<void>(resolve => setImmediate(resolve));

test("FleetCoordinator stays completely inert when peer adapter is unconfigured", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fetchCalls = 0;
  const published: unknown[] = [];

  const coordinator = new FleetCoordinator({
    peerAdapter: {
      isConfigured: async () => false,
      fetchFleet: async () => {
        fetchCalls++;
        return { machines: [], syncedAt: "2026-12-25T00:00:00.000Z" };
      },
    },
    localHostname: "macbook-local",
    localJobs: () => [makeJob("wfjob_local-1", "local", { state: "done", endedAt: 1_700_000_001_000 })],
    publish: (event) => { published.push(event); },
  });

  try {
    coordinator.setActiveSubscribers(1);
    await flushAsync();
    t.mock.timers.tick(20_000);
    await flushAsync();

    assert.equal(fetchCalls, 0);
    assert.equal(published.length, 0);
    assert.deepEqual(await coordinator.getSnapshot(), {
      configured: false,
      localHostname: "macbook-local",
      machines: [],
      pendingApprovals: [],
      jobs: [],
      syncedAt: null,
    });
  } finally {
    coordinator.close();
  }
});

test("FleetCoordinator polls at 5000ms idle, switches to 2000ms when active or approving, deduplicates by hash, and stops on 0 subscribers or close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let fleetResponse: PeerFleetResponse = {
    syncedAt: "2026-12-25T00:00:01.000Z",
    machines: [
      makeMachine("node-offline-z", "zeta-offline", { online: false, webappState: "unreachable", snapshot: null }),
      makeMachine("node-slow", "beta-slow", { online: true, rttMs: 42 }),
      makeMachine("node-offline-a", "alpha-offline", { online: false, webappState: "stopped", snapshot: null }),
      makeMachine("node-fast", "gamma-fast", { online: true, rttMs: 8 }),
      makeMachine("node-unknown-rtt", "delta-no-rtt", { online: true, rttMs: undefined }),
    ],
  };
  const published: Array<{ type: "fleet"; snapshot: Awaited<ReturnType<FleetCoordinator["getSnapshot"]>> }> = [];

  const coordinator = new FleetCoordinator({
    peerAdapter: {
      isConfigured: async () => true,
      fetchFleet: async () => {
        calls++;
        return fleetResponse;
      },
    },
    localHostname: "macbook-local",
    localJobs: () => [makeJob("wfjob_local-1", "local", { state: "done", endedAt: 1_700_000_001_000 })],
    publish: (event) => { published.push(event); },
  });

  try {
    coordinator.setActiveSubscribers(1);
    await flushAsync();
    assert.equal(calls, 1, "initial poll runs immediately on first subscriber");
    assert.equal(published.length, 1);

    // Online sorted by rttMs ascending (Infinity last), then offline alphabetically.
    assert.deepEqual(
      published[0]!.snapshot.machines.map(m => m.nodeId),
      ["node-fast", "node-slow", "node-unknown-rtt", "node-offline-a", "node-offline-z"],
    );
    assert.deepEqual(published[0]!.snapshot.jobs.map(j => j.jobId), ["wfjob_local-1"]);

    // Wait 4999ms: still idle interval (5000ms), so no second poll yet.
    t.mock.timers.tick(4_999);
    await flushAsync();
    assert.equal(calls, 1);

    // Tick final 1ms to reach 5000ms; identical content (even with newer syncedAt) is deduplicated.
    fleetResponse = { ...fleetResponse, syncedAt: "2026-12-25T00:00:06.000Z" };
    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(calls, 2);
    assert.equal(published.length, 1, "identical snapshot content must not republish");

    // Next poll switches to active state (non-idle session on a peer).
    fleetResponse = {
      syncedAt: "2026-12-25T00:00:11.000Z",
      machines: [
        makeMachine("node-fast", "gamma-fast", {
          online: true,
          rttMs: 8,
          snapshot: makeSnapshot("gamma-fast", {
            sessions: [{
              id: "sess-busy",
              workspaceId: "ws-gamma",
              path: null,
              name: "Busy task",
              modified: "2026-12-25T00:00:10.000Z",
              idle: false,
              pendingApprovalCount: 0,
            }],
            workflowJobs: [makeJob("wfjob_remote-1", "node-fast")],
          }),
        }),
      ],
    };
    t.mock.timers.tick(5_000);
    await flushAsync();
    assert.equal(calls, 3);
    assert.equal(published.length, 2);
    assert.deepEqual(published[1]!.snapshot.jobs.map(j => j.jobId), ["wfjob_local-1", "wfjob_remote-1"]);

    // Now polling interval must be 2000ms.
    t.mock.timers.tick(1_999);
    await flushAsync();
    assert.equal(calls, 3);

    // Return to idle sessions, but add a pending approval: still 2000ms fast interval.
    fleetResponse = {
      syncedAt: "2026-12-25T00:00:13.000Z",
      machines: [
        makeMachine("node-fast", "gamma-fast", {
          online: true,
          rttMs: 8,
          snapshot: makeSnapshot("gamma-fast", {
            pendingApprovals: [{
              approvalKind: "hosted_execute",
              requestId: "req-1",
              sessionId: "sess-gamma-fast",
              pluginId: "pi-video",
              title: "Allow execute",
              summary: "Run ffmpeg",
            }],
          }),
        }),
      ],
    };
    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(calls, 4);
    assert.equal(published.length, 3);
    assert.deepEqual(published[2]!.snapshot.pendingApprovals, [{
      approvalKind: "hosted_execute",
      requestId: "req-1",
      sessionId: "sess-gamma-fast",
      pluginId: "pi-video",
      title: "Allow execute",
      summary: "Run ffmpeg",
      peerId: "node-fast",
      peerName: "gamma-fast",
    }]);

    // Still 2000ms because of pending approval.
    t.mock.timers.tick(2_000);
    await flushAsync();
    assert.equal(calls, 5);

    // Drop subscribers to 0: stops polling immediately.
    coordinator.setActiveSubscribers(0);
    t.mock.timers.tick(15_000);
    await flushAsync();
    assert.equal(calls, 5);

    // Resubscribe, then close(): stops polling immediately.
    coordinator.setActiveSubscribers(1);
    await flushAsync();
    assert.equal(calls, 6);
    coordinator.close();
    t.mock.timers.tick(15_000);
    await flushAsync();
    assert.equal(calls, 6);
  } finally {
    coordinator.close();
  }
});

test("buildPeerHostSnapshot combines workspaces, sessions, approvals, workflow jobs and installed plugins", async () => {
  const snapshot = await buildPeerHostSnapshot({
    piWebappVersion: "0.1.68",
    hostname: "mini-studio",
    workspaces: async () => ({
      activeId: "ws-1",
      items: [{ id: "ws-1", path: "/work/app", title: "App" }],
      sessions: [
        { id: "s1", workspaceId: "ws-1", path: "/work/app/s1.jsonl", name: "First", modified: "2026-12-25T00:00:00.000Z", idle: false },
        { id: "s2", workspaceId: "ws-1", path: null, name: "Second", modified: "2026-12-25T00:00:01.000Z" },
      ],
    }),
    pendingApprovals: () => [
      { approvalKind: "interaction", requestId: "int-1", sessionId: "s1", pluginId: "plan", title: "Review plan", summary: "Approve plan" },
      { approvalKind: "hosted_execute", requestId: "exec-1", sessionId: "s1", pluginId: "pi-3d", title: "Render", summary: "Execute render" },
    ],
    workflowJobs: () => [makeJob("wfjob_1")],
    installedPlugins: () => [{ id: "pi-3d", name: "3D Stage", workflowActions: ["stage.render"] }],
  });

  assert.equal(snapshot.protocolVersion, 1);
  assert.equal(snapshot.piWebappVersion, "0.1.68");
  assert.equal(snapshot.embeddedStageSupported, true);
  assert.equal(snapshot.hostname, "mini-studio");
  assert.equal(snapshot.workspaces.length, 1);
  assert.equal(snapshot.sessions.length, 2);
  assert.equal(snapshot.sessions[0]!.idle, false);
  assert.equal(snapshot.sessions[0]!.pendingApprovalCount, 2);
  assert.equal(snapshot.sessions[1]!.idle, true);
  assert.equal(snapshot.sessions[1]!.pendingApprovalCount, 0);
  assert.equal(snapshot.pendingApprovals.length, 2);
  assert.equal(snapshot.workflowJobs.length, 1);
  assert.equal(snapshot.installedPlugins.length, 1);
});

test("FleetCoordinator re-checks isConfigured after unconfigured subscriber poll and resumes polling once configured", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let configured = false;
  let fetchCalls = 0;
  const published: Array<{ type: "fleet"; snapshot: Awaited<ReturnType<FleetCoordinator["getSnapshot"]>> }> = [];

  const coordinator = new FleetCoordinator({
    peerAdapter: {
      isConfigured: async () => configured,
      fetchFleet: async () => {
        fetchCalls++;
        return {
          syncedAt: "2026-12-25T00:05:00.000Z",
          machines: [makeMachine("node-mini", "mac-mini", { online: true, rttMs: 10 })],
        };
      },
    },
    localHostname: "macbook-local",
    localJobs: () => [],
    publish: (event) => { published.push(event); },
  });

  try {
    coordinator.setActiveSubscribers(1);
    await flushAsync();
    assert.equal((await coordinator.getSnapshot()).configured, false);
    assert.equal(fetchCalls, 0);
    assert.equal(published.length, 0);

    // Later the user signs in / enables Remote Link without restarting pi-webapp.
    configured = true;
    const snap = await coordinator.getSnapshot();
    assert.equal(snap.configured, true);
    assert.deepEqual(snap.machines.map(m => m.nodeId), ["node-mini"]);
    assert.equal(fetchCalls, 1);
    assert.equal(published.length, 1);

    // Polling must have resumed automatically because a subscriber is still active.
    t.mock.timers.tick(5_000);
    await flushAsync();
    assert.equal(fetchCalls, 2);
  } finally {
    coordinator.close();
  }
});

test("FleetCoordinator publishes empty fleet once on mid-session teardown, ignores rttMs jitter, and isolates malformed snapshots", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let configured = true;
  let fleetResponse: PeerFleetResponse = {
    syncedAt: "2026-12-25T00:00:01.000Z",
    machines: [
      makeMachine("node-a", "alpha", { online: true, rttMs: 10 }),
      makeMachine("node-b", "beta", { online: true, rttMs: 25 }),
      {
        nodeId: "node-bad",
        name: "bad-peer",
        online: true,
        tags: [],
        webappState: "running",
        embeddedSupported: true,
        snapshot: {
          protocolVersion: 2,
          piWebappVersion: "2.0.0",
          embeddedStageSupported: true,
          hostname: "bad.local",
          workspaces: "oops" as unknown as PeerHostSnapshot["workspaces"],
          sessions: null as unknown as PeerHostSnapshot["sessions"],
          pendingApprovals: null as unknown as PeerHostSnapshot["pendingApprovals"],
          workflowJobs: [],
          installedPlugins: [],
        },
      } as unknown as PeerFleetMachineView,
    ],
  };
  const published: Array<{ type: "fleet"; snapshot: Awaited<ReturnType<FleetCoordinator["getSnapshot"]>> }> = [];

  const coordinator = new FleetCoordinator({
    peerAdapter: {
      isConfigured: async () => configured,
      fetchFleet: async () => fleetResponse,
    },
    localHostname: "macbook-local",
    localJobs: () => [],
    publish: (event) => {
      // Every published fleet event must pass parseBridgeEvent cleanly.
      parseBridgeEvent(event);
      published.push(event);
    },
  });

  try {
    coordinator.setActiveSubscribers(1);
    await flushAsync();
    assert.equal(published.length, 1);
    const bad = published[0]!.snapshot.machines.find(m => m.nodeId === "node-bad")!;
    assert.equal(bad.webappState, "legacy");
    assert.equal(bad.snapshot, null);
    assert.equal(bad.embeddedSupported, false);
    assert.ok(published[0]!.snapshot.machines.some(m => m.nodeId === "node-a" && m.webappState === "running"));

    // Only rttMs changes (even reversing sort order) must NOT publish a duplicate fleet event.
    fleetResponse = {
      ...fleetResponse,
      syncedAt: "2026-12-25T00:00:06.000Z",
      machines: [
        makeMachine("node-a", "alpha", { online: true, rttMs: 40 }),
        makeMachine("node-b", "beta", { online: true, rttMs: 5 }),
        fleetResponse.machines[2]!,
      ],
    };
    t.mock.timers.tick(5_000);
    await flushAsync();
    assert.equal(published.length, 1, "rttMs-only jitter must not republish fleet event");

    // Mid-session teardown: configured true -> false publishes empty snapshot ONCE.
    configured = false;
    await coordinator.refreshNow();
    assert.equal(published.length, 2);
    assert.deepEqual(published[1]!.snapshot, {
      configured: false,
      localHostname: "macbook-local",
      machines: [],
      pendingApprovals: [],
      jobs: [],
      syncedAt: null,
    });

    // Subsequent unconfigured refreshes must NOT re-publish empty snapshot.
    await coordinator.refreshNow();
    assert.equal(published.length, 2);
  } finally {
    coordinator.close();
  }
});

test("buildPeerHostSnapshot propagates delegated metadata from sessions and delegatedSessions map", async () => {
  const snapshot = await buildPeerHostSnapshot({
    piWebappVersion: "0.1.68",
    hostname: "mini-studio",
    workspaces: async () => ({
      activeId: "ws-1",
      items: [{ id: "ws-1", path: "/work/app", title: "App" }],
      sessions: [
        {
          id: "s-inline",
          workspaceId: "ws-1",
          path: "/work/app/s-inline.jsonl",
          name: "[委派] Inline",
          modified: "2026-12-25T00:00:00.000Z",
          idle: false,
          delegated: { fromMachineName: "macbook", parentSessionId: "p-1" },
        },
        {
          id: "s-map",
          workspaceId: "ws-1",
          path: "/work/app/s-map.jsonl",
          name: "[委派] FromMap",
          modified: "2026-12-25T00:00:01.000Z",
          idle: true,
        },
        {
          id: "s-local",
          workspaceId: "ws-1",
          path: null,
          name: "Local",
          modified: "2026-12-25T00:00:02.000Z",
          idle: true,
        },
      ],
    }),
    pendingApprovals: () => [],
    workflowJobs: () => [],
    installedPlugins: () => [],
    delegatedSessions: () => new Map([["s-map", { fromMachineName: "studio-a" }]]),
  });

  assert.deepEqual(snapshot.sessions[0]!.delegated, { fromMachineName: "macbook", parentSessionId: "p-1" });
  assert.deepEqual(snapshot.sessions[1]!.delegated, { fromMachineName: "studio-a" });
  assert.equal(snapshot.sessions[2]!.delegated, undefined);
});

test("FleetCoordinator tracks delegated sessions (2A no auto-wakeup), polls every 2s while active, marks read, caps at 50, and force-refreshes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let configured = true;
  let fleetCalls = 0;
  let statusCalls = 0;
  let remoteStatus: PeerDelegatedSessionStatusView = {
    sessionId: "del-1",
    workspaceId: "ws-mini",
    workspacePath: "/work/mini",
    title: "[委派] Run build",
    state: "running",
    summary: "Running tests…",
    pendingApprovals: [],
    updatedAt: "2026-12-25T00:00:02.000Z",
  };
  let failOtherDelegation = false;
  let syncedAtValue: unknown = 12345;
  const published: Array<{ type: "fleet"; snapshot: Awaited<ReturnType<FleetCoordinator["getSnapshot"]>> }> = [];

  const coordinator = new FleetCoordinator({
    peerAdapter: {
      isConfigured: async () => configured,
      fetchFleet: async () => {
        fleetCalls++;
        return {
          syncedAt: syncedAtValue as string | null,
          machines: [makeMachine("node-mini", "mac-mini", { online: true, rttMs: 10 })],
        };
      },
      getDelegatedSessionStatus: async (_peerId, sessionId) => {
        statusCalls++;
        if (sessionId === "del-flaky" && failOtherDelegation) {
          throw new Error("temporary network blip");
        }
        return { ...remoteStatus, sessionId };
      },
    },
    localHostname: "macbook-local",
    localJobs: () => [],
    publish: (event) => {
      parseBridgeEvent(event);
      published.push(event);
    },
  });

  try {
    coordinator.setActiveSubscribers(1);
    await flushAsync();
    assert.equal(fleetCalls, 1);
    // Malformed non-string syncedAt must be defensively normalized to null.
    assert.equal(published[0]!.snapshot.syncedAt, null);
    syncedAtValue = "2026-12-25T00:00:05.000Z";

    // Idle interval is 5000ms.
    coordinator.recordDelegation({
      peerId: "node-mini",
      peerName: "mac-mini",
      sessionId: "del-1",
      workspaceId: "ws-mini",
      workspacePath: "/work/mini",
      title: "[委派] Run build",
      parentSessionId: "parent-local-1",
      createdAt: "2026-12-25T00:00:01.000Z",
    });

    const afterRecord = published.at(-1)!.snapshot;
    assert.equal(afterRecord.delegations?.length, 1);
    assert.equal(afterRecord.delegations?.[0]?.state, "running");
    assert.equal(afterRecord.delegations?.[0]?.unread, false);

    // Active delegation speeds polling to 2000ms.
    t.mock.timers.tick(1_999);
    await flushAsync();
    assert.equal(fleetCalls, 1);
    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(fleetCalls, 2);
    assert.equal(statusCalls, 1);

    // Record a flaky delegation whose status lookup throws: must not break fleet polling.
    failOtherDelegation = true;
    coordinator.recordDelegation({
      peerId: "node-mini",
      peerName: "mac-mini",
      sessionId: "del-flaky",
      workspaceId: "ws-mini",
      workspacePath: "/work/mini",
      title: "[委派] Flaky",
      createdAt: "2026-12-25T00:00:03.000Z",
    });

    // Transition del-1 running -> done sets summary, lastAssistantText, unread: true without waking any parent session.
    remoteStatus = {
      sessionId: "del-1",
      workspaceId: "ws-mini",
      workspacePath: "/work/mini",
      title: "[委派] Run build",
      state: "done",
      summary: "Build passed in 12s",
      lastAssistantText: "Full output: Build passed in 12s",
      pendingApprovals: [],
      updatedAt: "2026-12-25T00:00:05.000Z",
    };
    t.mock.timers.tick(2_000);
    await flushAsync();
    const afterDone = published.at(-1)!.snapshot.delegations!.find(d => d.sessionId === "del-1")!;
    assert.equal(afterDone.state, "done");
    assert.equal(afterDone.summary, "Build passed in 12s");
    assert.equal(afterDone.lastAssistantText, "Full output: Build passed in 12s");
    assert.equal(afterDone.unread, true);

    // markDelegationRead clears unread and publishes updated fleet.
    const countBeforeRead = published.length;
    coordinator.markDelegationRead("node-mini", "del-1");
    assert.equal(published.length, countBeforeRead + 1);
    assert.equal(published.at(-1)!.snapshot.delegations!.find(d => d.sessionId === "del-1")!.unread, false);

    // Cap at 50 most-recent delegations.
    for (let i = 0; i < 60; i++) {
      coordinator.recordDelegation({
        peerId: "node-mini",
        peerName: "mac-mini",
        sessionId: `del-cap-${i}`,
        workspaceId: "ws-mini",
        workspacePath: "/work/mini",
        title: `[委派] Task ${i}`,
        createdAt: `2026-12-25T00:01:${String(i).padStart(2, "0")}.000Z`,
      });
    }
    assert.equal(published.at(-1)!.snapshot.delegations?.length, 50);

    // getSnapshot({ force: true }) re-checks isConfigured() even when lastSnapshot.configured === true.
    const callsBeforeForce = fleetCalls;
    const forced = await coordinator.getSnapshot({ force: true });
    assert.equal(fleetCalls, callsBeforeForce + 1);
    assert.equal(forced.configured, true);

    // Disabling Hub then calling getSnapshot({ force: true }) tears down and clears delegations.
    configured = false;
    const tornDown = await coordinator.getSnapshot({ force: true });
    assert.deepEqual(tornDown, {
      configured: false,
      localHostname: "macbook-local",
      machines: [],
      pendingApprovals: [],
      jobs: [],
      syncedAt: null,
    });
  } finally {
    coordinator.close();
  }
});

test("FleetCoordinator.recordDelegation before first poll does not poison lastSnapshot, and closed coordinators ignore mutations", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fetchCalls = 0;
  const published: Array<{ type: "fleet"; snapshot: Awaited<ReturnType<FleetCoordinator["getSnapshot"]>> }> = [];

  const coordinator = new FleetCoordinator({
    peerAdapter: {
      isConfigured: async () => true,
      fetchFleet: async () => {
        fetchCalls++;
        return {
          syncedAt: "2026-12-25T00:10:00.000Z",
          machines: [makeMachine("node-mini", "mac-mini", { online: true, rttMs: 9 })],
        };
      },
    },
    localHostname: "macbook-local",
    localJobs: () => [],
    publish: (event) => {
      parseBridgeEvent(event);
      published.push(event);
    },
  });

  try {
    // Record a delegation before any poll() has run (no subscribers yet).
    coordinator.recordDelegation({
      peerId: "node-mini",
      peerName: "mac-mini",
      sessionId: "del-early",
      workspaceId: "ws-mini",
      workspacePath: "/work/mini",
      title: "[委派] Early task",
      createdAt: "2026-12-25T00:09:59.000Z",
    });
    assert.equal(published.length, 0, "must not synthesize a configured snapshot before first poll");
    assert.equal(fetchCalls, 0);

    // getSnapshot() must still fetch real machines and include the recorded delegation.
    const snap = await coordinator.getSnapshot();
    assert.equal(fetchCalls, 1);
    assert.equal(snap.configured, true);
    assert.deepEqual(snap.machines.map(m => m.nodeId), ["node-mini"]);
    assert.deepEqual(snap.delegations?.map(d => d.sessionId), ["del-early"]);

    // With an active subscriber but still no snapshot, recordDelegation triggers a real poll instead of publishing machines: [].
    const subPublished: Array<{ type: "fleet"; snapshot: Awaited<ReturnType<FleetCoordinator["getSnapshot"]>> }> = [];
    let subFetchCalls = 0;
    const subCoordinator = new FleetCoordinator({
      peerAdapter: {
        isConfigured: async () => true,
        fetchFleet: async () => {
          subFetchCalls++;
          return {
            syncedAt: "2026-12-25T00:11:00.000Z",
            machines: [makeMachine("node-studio", "mac-studio", { online: true, rttMs: 5 })],
          };
        },
      },
      localHostname: "macbook-local",
      localJobs: () => [],
      publish: (event) => {
        parseBridgeEvent(event);
        subPublished.push(event);
      },
    });
    try {
      subCoordinator.setActiveSubscribers(1);
      subCoordinator.recordDelegation({
        peerId: "node-studio",
        peerName: "mac-studio",
        sessionId: "del-sub",
        workspaceId: "ws-studio",
        workspacePath: "/work/studio",
        title: "[委派] Sub task",
        createdAt: "2026-12-25T00:10:59.000Z",
      });
      await flushAsync();
      assert.equal(subFetchCalls, 1);
      assert.equal(subPublished.length, 1);
      assert.deepEqual(subPublished[0]!.snapshot.machines.map(m => m.nodeId), ["node-studio"]);
      assert.deepEqual(subPublished[0]!.snapshot.delegations?.map(d => d.sessionId), ["del-sub"]);

      // Also cover the idle (no inFlight) unconfigured->configured transition triggered by recordDelegation.
      let delayedConfigured = false;
      let delayedFetchCalls = 0;
      const delayedPublished: Array<{ type: "fleet"; snapshot: Awaited<ReturnType<FleetCoordinator["getSnapshot"]>> }> = [];
      const delayedCoordinator = new FleetCoordinator({
        peerAdapter: {
          isConfigured: async () => delayedConfigured,
          fetchFleet: async () => {
            delayedFetchCalls++;
            return {
              syncedAt: "2026-12-25T00:12:00.000Z",
              machines: [makeMachine("node-pro", "mac-pro", { online: true, rttMs: 7 })],
            };
          },
        },
        localHostname: "macbook-local",
        localJobs: () => [],
        publish: (event) => {
          parseBridgeEvent(event);
          delayedPublished.push(event);
        },
      });
      try {
        delayedCoordinator.setActiveSubscribers(1);
        await flushAsync();
        assert.equal(delayedFetchCalls, 0);
        assert.equal(delayedPublished.length, 0);
        delayedConfigured = true;
        delayedCoordinator.recordDelegation({
          peerId: "node-pro",
          peerName: "mac-pro",
          sessionId: "del-delayed",
          workspaceId: "ws-pro",
          workspacePath: "/work/pro",
          title: "[委派] Delayed task",
          createdAt: "2026-12-25T00:11:59.000Z",
        });
        await flushAsync();
        assert.equal(delayedFetchCalls, 1);
        assert.equal(delayedPublished.length, 1);
        assert.deepEqual(delayedPublished[0]!.snapshot.machines.map(m => m.nodeId), ["node-pro"]);
        assert.deepEqual(delayedPublished[0]!.snapshot.delegations?.map(d => d.sessionId), ["del-delayed"]);
      } finally {
        delayedCoordinator.close();
      }

      // Closed coordinators ignore recordDelegation and markDelegationRead cleanly.
      subCoordinator.close();
      const countAfterClose = subPublished.length;
      subCoordinator.recordDelegation({
        peerId: "node-studio",
        peerName: "mac-studio",
        sessionId: "del-after-close",
        workspaceId: "ws-studio",
        workspacePath: "/work/studio",
        title: "[委派] Ignored",
        createdAt: "2026-12-25T00:12:00.000Z",
      });
      assert.equal(subCoordinator.markDelegationRead("node-studio", "del-sub"), false);
      assert.equal(subPublished.length, countAfterClose);
      assert.deepEqual(
        (await subCoordinator.getSnapshot()).delegations?.map(d => d.sessionId),
        ["del-sub"],
      );
    } finally {
      subCoordinator.close();
    }
  } finally {
    coordinator.close();
  }
});

test("FleetCoordinator syncs remote workflow jobs before reading localJobs, accelerates polling for active jobs, survives sync errors, and merges jobs cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fetchCalls = 0;
  let syncCalls = 0;
  let failSync = false;
  const order: string[] = [];

  let localJob: WorkflowJobView = makeJob("wfjob_offload-1", "node-gpu", {
    sourceNode: "macbook-local",
    state: "running",
    progress: "30%",
    progressPercent: 30,
    stageLabel: "rendering",
    startedAt: 1_700_000_010_000,
  });

  let remoteMachines: PeerFleetMachineView[] = [
    makeMachine("node-gpu", "gpu-box", {
      online: true,
      rttMs: 12,
      snapshot: makeSnapshot("gpu-box", {
        workflowJobs: [
          // Duplicate of localJob without materialization/sourceNode: local tracked entry MUST win.
          makeJob("wfjob_offload-1", "local", {
            state: "running",
            progress: "30%",
            startedAt: 1_700_000_010_000,
          }),
          // Remote-only job missing sourceNode and using targetNode: "local" with newer startedAt.
          makeJob("wfjob_remote-only", "local", {
            state: "done",
            endedAt: 1_700_000_025_000,
            startedAt: 1_700_000_020_000,
          }),
        ],
      }),
    }),
  ];

  const published: Array<{ type: "fleet"; snapshot: Awaited<ReturnType<FleetCoordinator["getSnapshot"]>> }> = [];

  const coordinator = new FleetCoordinator({
    peerAdapter: {
      isConfigured: async () => true,
      fetchFleet: async () => {
        fetchCalls += 1;
        return {
          syncedAt: `2026-12-25T00:00:0${fetchCalls}.000Z`,
          machines: remoteMachines,
        };
      },
    },
    localHostname: "macbook-local",
    syncRemoteJobs: async () => {
      syncCalls += 1;
      order.push(`sync:${syncCalls}`);
      if (failSync) throw new Error("transient peer timeout");
      if (syncCalls === 2) {
        localJob = {
          ...localJob,
          state: "done",
          progress: "Done",
          progressPercent: 100,
          stageLabel: "done",
          endedAt: 1_700_000_030_000,
          outputAssets: [{ path: "exports/out.mp4", sha256: "a".repeat(64), bytes: 1024 }],
          materialization: {
            "exports/out.mp4": {
              state: "materialized",
              localPath: "exports/out.mp4",
              sha256: "a".repeat(64),
              bytes: 1024,
              conflictRenamed: false,
            },
          },
        };
      }
    },
    localJobs: () => {
      order.push(`localJobs:${syncCalls}`);
      return [localJob];
    },
    publish: (event) => {
      parseBridgeEvent(event);
      published.push(event);
    },
  });

  try {
    coordinator.setActiveSubscribers(1);
    await flushAsync();
    assert.equal(fetchCalls, 1);
    assert.equal(syncCalls, 1);
    assert.deepEqual(order.slice(0, 2), ["sync:1", "localJobs:1"], "syncRemoteJobs must run before localJobs");

    const firstJobs = published[0]!.snapshot.jobs;
    // Sorted newest startedAt first: wfjob_remote-only (..020_000) before wfjob_offload-1 (..010_000)
    assert.deepEqual(firstJobs.map(j => j.jobId), ["wfjob_remote-only", "wfjob_offload-1"]);
    assert.equal(firstJobs[0]!.sourceNode, "gpu-box");
    assert.equal(firstJobs[0]!.targetNode, "node-gpu");
    assert.equal(firstJobs[1]!.sourceNode, "macbook-local");
    assert.equal(firstJobs[1]!.targetNode, "node-gpu");

    // Active running local workflow job accelerates polling to 2000ms (even with idle sessions & 0 approvals).
    t.mock.timers.tick(1_999);
    await flushAsync();
    assert.equal(fetchCalls, 1);

    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(fetchCalls, 2);
    assert.equal(syncCalls, 2);
    assert.deepEqual(order.slice(2, 4), ["sync:2", "localJobs:2"]);
    assert.equal(published.length, 2, "freshly materialized job must publish in the SAME snapshot");

    const secondOffload = published[1]!.snapshot.jobs.find(j => j.jobId === "wfjob_offload-1")!;
    assert.equal(secondOffload.state, "done");
    assert.equal(secondOffload.sourceNode, "macbook-local");
    assert.equal(secondOffload.materialization?.["exports/out.mp4"]?.state, "materialized");
    assert.equal(secondOffload.materialization?.["exports/out.mp4"]?.localPath, "exports/out.mp4");

    // Once all workflow jobs are terminal (done) and remote job finishes, cadence drops back to 5000ms idle.
    remoteMachines = [
      makeMachine("node-gpu", "gpu-box", {
        online: true,
        rttMs: 12,
        snapshot: makeSnapshot("gpu-box", {
          workflowJobs: [
            makeJob("wfjob_offload-1", "local", { state: "done", endedAt: 1_700_000_030_000, startedAt: 1_700_000_010_000 }),
          ],
        }),
      }),
    ];
    await coordinator.refreshNow();
    const callsAfterIdle = fetchCalls;
    t.mock.timers.tick(4_999);
    await flushAsync();
    assert.equal(fetchCalls, callsAfterIdle, "terminal jobs must return to 5000ms idle cadence");

    // Throwing syncRemoteJobs must never break polling, and remote queued job re-accelerates to 2000ms.
    failSync = true;
    remoteMachines = [
      makeMachine("node-gpu", "gpu-box", {
        online: true,
        rttMs: 12,
        snapshot: makeSnapshot("gpu-box", {
          workflowJobs: [
            makeJob("wfjob_queued_remote", "local", { state: "queued", startedAt: 1_700_000_040_000 }),
          ],
        }),
      }),
    ];
    t.mock.timers.tick(1);
    await flushAsync();
    assert.equal(fetchCalls, callsAfterIdle + 1);
    assert.ok(published.at(-1)!.snapshot.jobs.some(j => j.jobId === "wfjob_queued_remote" && j.state === "queued"));

    // Queued remote job must accelerate polling to 2000ms.
    t.mock.timers.tick(2_000);
    await flushAsync();
    assert.equal(fetchCalls, callsAfterIdle + 2);
  } finally {
    coordinator.close();
  }
});
