import assert from "node:assert/strict";
import test from "node:test";
import type { FleetSnapshotView, PeerFleetMachineView } from "../../src/contracts/fleet.ts";
import {
  MAX_WARM_REMOTE_STAGES,
  markStageLegacy,
  markStageReady,
  orderStagesForMount,
  pruneUnavailableStages,
  upsertWarmStage,
  type RemoteStageEntry,
} from "../../src/client/peers/remote-stage-lru.ts";

function makeEntry(peerId: string, overrides: Partial<RemoteStageEntry> = {}) {
  return {
    peerId,
    machineName: `Machine ${peerId}`,
    url: `http://127.0.0.1:4900${peerId.charCodeAt(0) % 10}/?embedded=1#tok-${peerId}`,
    origin: `http://127.0.0.1:4900${peerId.charCodeAt(0) % 10}`,
    linkType: "direct",
    rttMs: 12,
    embeddedSupported: true,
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
    snapshot: null,
    ...overrides,
  };
}

function makeFleet(machines: PeerFleetMachineView[]): FleetSnapshotView {
  return {
    configured: true,
    localHostname: "local-host",
    machines,
    pendingApprovals: [],
    jobs: [],
    syncedAt: "2026-12-25T00:00:00.000Z",
  };
}

test("opening peer A then peer B keeps both warm up to MAX_WARM_REMOTE_STAGES", () => {
  assert.equal(MAX_WARM_REMOTE_STAGES, 2);

  let entries: RemoteStageEntry[] = [];
  entries = upsertWarmStage(entries, makeEntry("peer-a"), 100);
  entries = upsertWarmStage(entries, makeEntry("peer-b"), 200);

  assert.equal(entries.length, 2);
  assert.deepEqual(
    entries.map((entry) => entry.peerId),
    ["peer-a", "peer-b"],
  );
});

test("touching peer A then opening peer C evicts least-recently-used peer B", () => {
  let entries: RemoteStageEntry[] = [];
  entries = upsertWarmStage(entries, makeEntry("peer-a", { workspaceId: "ws-a", sessionId: "s-a" }), 100);
  entries = markStageReady(entries, "peer-a", { sessionId: "s-a", title: "Session A", idle: true });
  entries = upsertWarmStage(entries, makeEntry("peer-b"), 200);
  const snapshotBeforeTouch = entries.slice();

  // Touch peer-a (even within the same millisecond, array order tracks MRU).
  entries = upsertWarmStage(entries, makeEntry("peer-a"), 200);
  // Original array must not be mutated.
  assert.deepEqual(
    snapshotBeforeTouch.map((entry) => entry.peerId),
    ["peer-a", "peer-b"],
  );
  assert.deepEqual(
    entries.map((entry) => entry.peerId),
    ["peer-b", "peer-a"],
  );
  assert.equal(entries[1]?.ready, true);
  assert.equal(entries[1]?.workspaceId, "ws-a");
  assert.equal(entries[1]?.sessionId, "s-a");

  entries = upsertWarmStage(entries, makeEntry("peer-c"), 200);

  assert.equal(entries.length, 2);
  assert.deepEqual(
    entries.map((entry) => entry.peerId),
    ["peer-a", "peer-c"],
  );
});

test("upsertWarmStage resets ready and legacyFallback when origin or url changes", () => {
  let entries = upsertWarmStage([], makeEntry("peer-a", { url: "http://127.0.0.1:49101/?embedded=1", origin: "http://127.0.0.1:49101" }), 100);
  entries = markStageReady(entries, "peer-a", { sessionId: "s-1", title: "Old", idle: true });

  entries = upsertWarmStage(
    entries,
    makeEntry("peer-a", { url: "http://127.0.0.1:49102/?embedded=1", origin: "http://127.0.0.1:49102" }),
    200,
  );

  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.origin, "http://127.0.0.1:49102");
  assert.equal(entries[0]?.ready, false);
  assert.equal(entries[0]?.legacyFallback, false);
});

test("pruneUnavailableStages removes revoked, offline, and non-running peers immediately", () => {
  let entries: RemoteStageEntry[] = [];
  entries = upsertWarmStage(entries, makeEntry("peer-running"), 100);
  entries = upsertWarmStage(entries, makeEntry("peer-revoked"), 200);

  assert.deepEqual(
    pruneUnavailableStages(
      entries,
      makeFleet([
        makeMachine("peer-running", { online: true, webappState: "running" }),
      ]),
    ).map((entry) => entry.peerId),
    ["peer-running"],
  );

  assert.deepEqual(
    pruneUnavailableStages(
      entries,
      makeFleet([
        makeMachine("peer-running", { online: true, webappState: "running" }),
        makeMachine("peer-revoked", { online: false, webappState: "running" }),
      ]),
    ).map((entry) => entry.peerId),
    ["peer-running"],
  );

  for (const state of ["stopped", "legacy", "unreachable"] as const) {
    assert.deepEqual(
      pruneUnavailableStages(
        entries,
        makeFleet([
          makeMachine("peer-running", { online: true, webappState: "running" }),
          makeMachine("peer-revoked", { online: true, webappState: state }),
        ]),
      ).map((entry) => entry.peerId),
      ["peer-running"],
      `expected webappState=${state} to be pruned`,
    );
  }

  const stableFleet = makeFleet([
    makeMachine("peer-running", { online: true, webappState: "running" }),
    makeMachine("peer-revoked", { online: true, webappState: "running" }),
  ]);
  assert.equal(pruneUnavailableStages(entries, stableFleet), entries);
});

test("markStageLegacy flags legacyFallback without evicting or reordering the entry", () => {
  let entries: RemoteStageEntry[] = [];
  entries = upsertWarmStage(entries, makeEntry("peer-a", { embeddedSupported: false }), 100);
  entries = upsertWarmStage(entries, makeEntry("peer-b"), 200);

  const updated = markStageLegacy(entries, "peer-a");
  assert.equal(updated.length, 2);
  assert.deepEqual(
    updated.map((entry) => entry.peerId),
    ["peer-a", "peer-b"],
  );
  assert.equal(updated[0]?.legacyFallback, true);
  assert.equal(updated[1]?.legacyFallback, false);

  // Calling again or on a missing peer preserves reference identity.
  assert.equal(markStageLegacy(updated, "peer-a"), updated);
  assert.equal(markStageLegacy(updated, "peer-missing"), updated);
});

test("markStageReady marks ready, clears legacyFallback, and updates session metadata", () => {
  let entries = upsertWarmStage([], makeEntry("peer-a"), 100);
  entries = markStageLegacy(entries, "peer-a");
  assert.equal(entries[0]?.legacyFallback, true);

  const ready = markStageReady(entries, "peer-a", {
    sessionId: "s-42",
    title: "Remote Demo",
    idle: false,
  });
  assert.equal(ready[0]?.ready, true);
  assert.equal(ready[0]?.legacyFallback, false);
  assert.equal(ready[0]?.sessionId, "s-42");
  assert.equal(ready[0]?.title, "Remote Demo");
  assert.equal(ready[0]?.idle, false);
  assert.equal(markStageReady(ready, "peer-missing"), ready);
});

test("orderStagesForMount keeps existing warm iframes in stable DOM order across LRU promotion and eviction", () => {
  let entries: RemoteStageEntry[] = [];
  let mountOrder: string[] = [];

  // Open A -> [A]
  entries = upsertWarmStage(entries, makeEntry("peer-a"), 100);
  let mounted = orderStagesForMount(entries, mountOrder);
  mountOrder = mounted.map((entry) => entry.peerId);
  assert.deepEqual(mountOrder, ["peer-a"]);

  // Open B -> [A, B]
  entries = upsertWarmStage(entries, makeEntry("peer-b"), 200);
  mounted = orderStagesForMount(entries, mountOrder);
  mountOrder = mounted.map((entry) => entry.peerId);
  assert.deepEqual(mountOrder, ["peer-a", "peer-b"]);

  // Touch A -> LRU order flips to [B, A], but DOM mount order MUST stay [A, B]
  entries = upsertWarmStage(entries, makeEntry("peer-a"), 300);
  assert.deepEqual(
    entries.map((entry) => entry.peerId),
    ["peer-b", "peer-a"],
  );
  mounted = orderStagesForMount(entries, mountOrder);
  mountOrder = mounted.map((entry) => entry.peerId);
  assert.deepEqual(mountOrder, ["peer-a", "peer-b"]);

  // Open C (evicts B) -> A remains ahead of C without moving ahead of B during touch
  entries = upsertWarmStage(entries, makeEntry("peer-c"), 400);
  assert.deepEqual(
    entries.map((entry) => entry.peerId),
    ["peer-a", "peer-c"],
  );
  mounted = orderStagesForMount(entries, mountOrder);
  mountOrder = mounted.map((entry) => entry.peerId);
  assert.deepEqual(mountOrder, ["peer-a", "peer-c"]);

  // Duplicate ids in previousOrder are deduplicated safely.
  assert.deepEqual(
    orderStagesForMount(entries, ["peer-a", "peer-a", "peer-removed"]).map((entry) => entry.peerId),
    ["peer-a", "peer-c"],
  );
});
