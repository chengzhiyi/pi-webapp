import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type {
  PeerDelegatedSessionStatusView,
  PeerDelegatedSessionView,
  PeerFleetMachineView,
  PeerFleetResponse,
} from "../../src/contracts/fleet.ts";
import type {
  WorkflowJobDispatchInput,
  WorkflowJobInputRef,
  WorkflowJobView,
} from "../../src/contracts/workspace-assets.ts";
import { HostedPluginError } from "../../src/server/plugins/hosted/runtime/errors.ts";
import { startBridge } from "../../src/server/transport/bridge.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";
import { builtinAgentTools, hashWorkspaceInputFile } from "../../src/plugins/builtin/server.ts";
import {
  peerTools,
  PeerTrustStore,
  type PeerToolHost,
} from "../../src/plugins/builtin/peers/server/tools.ts";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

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
      workspaces: [{ id: "ws-mini-1", path: "/Users/dev/video", title: "video", available: true }],
      sessions: [],
      pendingApprovals: [],
      workflowJobs: [],
      installedPlugins: [
        { id: "@chengzhiyi/pi-video", name: "Video", workflowActions: ["render", "render_scene3d"] },
      ],
    },
    ...overrides,
  };
}

function makeJobView(overrides: Partial<WorkflowJobView> = {}): WorkflowJobView {
  return {
    jobId: "wfjob_abc123",
    pluginId: "@chengzhiyi/pi-video",
    action: "render",
    targetNode: "node-mac-mini",
    sourceNode: "macbook-pro",
    state: "running",
    progress: "10/100 frames",
    progressPercent: 10,
    stageLabel: "rendering",
    heartbeatAt: 1_700_000_005_000,
    startedAt: 1_700_000_000_000,
    endedAt: null,
    ...overrides,
  };
}

function makeHost(options: {
  machines?: PeerFleetMachineView[];
  dispatchImpl?: (
    scope: { cwd: string; workspaceId: string; sessionId: string },
    input: WorkflowJobDispatchInput,
  ) => Promise<WorkflowJobView>;
  jobStatusImpl?: (jobId: string) => Promise<WorkflowJobView>;
  jobCancelImpl?: (jobId: string) => Promise<WorkflowJobView>;
  hashInputImpl?: (cwd: string, relPath: string) => Promise<WorkflowJobInputRef>;
  resolveWorkspaceId?: (cwd: string) => string;
  pollIntervalMs?: number;
} = {}) {
  const dispatched: Array<{
    scope: { cwd: string; workspaceId: string; sessionId: string };
    input: WorkflowJobDispatchInput;
  }> = [];
  const statusCalls: string[] = [];
  const cancelCalls: string[] = [];
  let fleetFetchCalls = 0;
  let refreshCount = 0;

  const fleet: PeerFleetResponse = {
    machines: options.machines ?? [
      makeMachine(),
      makeMachine({
        nodeId: "node-studio",
        machineId: "machine-studio-002",
        name: "Mac Studio",
        rttMs: 8,
        tags: ["gpu", "studio"],
        snapshot: {
          protocolVersion: 1,
          piWebappVersion: "0.1.68",
          embeddedStageSupported: true,
          hostname: "mac-studio.local",
          workspaces: [],
          sessions: [],
          pendingApprovals: [],
          workflowJobs: [],
          installedPlugins: [
            { id: "@chengzhiyi/pi-video", name: "Video", workflowActions: ["render", "render_scene3d"] },
          ],
        },
      }),
    ],
    syncedAt: "2026-12-25T00:10:00.000Z",
  };

  const host: PeerToolHost = {
    trust: new PeerTrustStore(),
    localHostname: "macbook-pro",
    pollIntervalMs: options.pollIntervalMs ?? 5,
    async ask() {
      return { allow: true };
    },
    async fetchFleet() {
      fleetFetchCalls += 1;
      return fleet;
    },
    async delegateSession(): Promise<PeerDelegatedSessionView> {
      throw new Error("unused");
    },
    async getDelegatedSessionStatus(): Promise<PeerDelegatedSessionStatusView> {
      throw new Error("unused");
    },
    async abortDelegatedSession() {
      return { ok: true as const, state: "aborted" as const };
    },
    recordDelegation() {
      throw new Error("unused");
    },
    async refreshFleet() {
      refreshCount += 1;
    },
    async dispatchWorkflowJob(scope, input) {
      dispatched.push({ scope, input });
      if (options.dispatchImpl) return options.dispatchImpl(scope, input);
      return makeJobView({
        pluginId: input.pluginId,
        action: input.action,
        targetNode: input.targetNode ?? "local",
      });
    },
    async getWorkflowJobStatus(jobId) {
      statusCalls.push(jobId);
      if (options.jobStatusImpl) return options.jobStatusImpl(jobId);
      return makeJobView({
        jobId,
        state: "done",
        progress: "Done",
        progressPercent: 100,
        stageLabel: "done",
        endedAt: 1_700_000_010_000,
        outputAssets: [
          { path: "exports/out.mp4", sha256: "a".repeat(64), bytes: 2048 },
        ],
        materialization: {
          "exports/out.mp4": {
            state: "materialized",
            localPath: "exports/out.mp4",
            sha256: "a".repeat(64),
            bytes: 2048,
            conflictRenamed: false,
          },
        },
      });
    },
    async cancelWorkflowJob(jobId) {
      cancelCalls.push(jobId);
      if (options.jobCancelImpl) return options.jobCancelImpl(jobId);
      return makeJobView({
        jobId,
        state: "cancelled",
        progress: "Cancelled",
        endedAt: 1_700_000_009_000,
      });
    },
    ...(options.hashInputImpl ? { hashWorkspaceInput: options.hashInputImpl } : {}),
    ...(options.resolveWorkspaceId ? { resolveWorkspaceId: options.resolveWorkspaceId } : {}),
  };

  return {
    host,
    dispatched,
    statusCalls,
    cancelCalls,
    getFleetFetchCalls: () => fleetFetchCalls,
    getRefreshCount: () => refreshCount,
  };
}

test("peer_job_* tools register alongside Phase 2 tools, stay available on hop=1 delegated sessions, and stay absent when unconfigured", () => {
  const unconfigured = builtinAgentTools({
    async run() { return {}; },
    async ask() { return { allow: false }; },
  });
  assert.deepEqual(unconfigured.map(t => t.name), ["terminal_send", "terminal_read"]);

  const { host } = makeHost();
  const full = peerTools(host);
  assert.deepEqual(full.map(t => t.name), [
    "peer_list",
    "peer_delegate",
    "peer_session_status",
    "peer_session_abort",
    "peer_job_dispatch",
    "peer_job_status",
    "peer_job_cancel",
  ]);

  const hop1 = peerTools(host, { allowDelegate: false });
  assert.deepEqual(hop1.map(t => t.name), [
    "peer_list",
    "peer_session_status",
    "peer_session_abort",
    "peer_job_dispatch",
    "peer_job_status",
    "peer_job_cancel",
  ]);

  const { ask, ...peers } = host;
  const delegatedBuiltins = builtinAgentTools({
    async run() { return {}; },
    ask,
    peers,
    delegated: true,
  });
  assert.deepEqual(delegatedBuiltins.map(t => t.name), [
    "terminal_send",
    "terminal_read",
    "peer_list",
    "peer_session_status",
    "peer_session_abort",
    "peer_job_dispatch",
    "peer_job_status",
    "peer_job_cancel",
  ]);
});

test("peer_job_dispatch resolves local, peerId, and tag (preferring installed plugin then lowest RTT) and rejects invalid targets", async () => {
  const { host, dispatched, getFleetFetchCalls } = makeHost({
    machines: [
      makeMachine({
        nodeId: "node-fast-no-plugin",
        name: "Fast CPU",
        rttMs: 3,
        tags: ["gpu"],
        snapshot: {
          protocolVersion: 1,
          piWebappVersion: "0.1.68",
          embeddedStageSupported: true,
          hostname: "fast-cpu.local",
          workspaces: [],
          sessions: [],
          pendingApprovals: [],
          workflowJobs: [],
          installedPlugins: [],
        },
      }),
      makeMachine({
        nodeId: "node-gpu-slow",
        name: "GPU Slow",
        rttMs: 25,
        tags: ["GPU", "render"],
      }),
      makeMachine({
        nodeId: "node-gpu-fast",
        machineId: "machine-gpu-fast",
        name: "GPU Fast",
        rttMs: 9,
        tags: ["gpu", "render"],
      }),
      makeMachine({
        nodeId: "node-gpu-offline",
        name: "GPU Offline",
        online: false,
        webappState: "unreachable",
        rttMs: 1,
        tags: ["gpu"],
        snapshot: null,
      }),
      makeMachine({
        nodeId: "node-gpu-stopped",
        name: "GPU Stopped",
        online: true,
        webappState: "stopped",
        rttMs: 2,
        tags: ["gpu"],
        snapshot: null,
      }),
    ],
  });
  const dispatchTool = peerTools(host).find(t => t.name === "peer_job_dispatch")!;

  // 1) Default target -> "local" (no fleet fetch required)
  await dispatchTool.execute(
    "c-default",
    { pluginId: "@chengzhiyi/pi-video", action: "render" },
    undefined,
    undefined,
    fakeContext("sess-1"),
  );
  assert.equal(dispatched.at(-1)!.input.targetNode, "local");
  assert.equal(getFleetFetchCalls(), 0);

  // 2) Explicit peerId: "local" -> "local"
  await dispatchTool.execute(
    "c-local",
    { peerId: "local", pluginId: "@chengzhiyi/pi-video", action: "render" },
    undefined,
    undefined,
    fakeContext("sess-1"),
  );
  assert.equal(dispatched.at(-1)!.input.targetNode, "local");
  assert.equal(getFleetFetchCalls(), 0);

  // 3) Explicit peerId by machineId and unique case-insensitive name
  await dispatchTool.execute(
    "c-machine-id",
    { peerId: "machine-gpu-fast", pluginId: "@chengzhiyi/pi-video", action: "render" },
    undefined,
    undefined,
    fakeContext("sess-1"),
  );
  assert.equal(dispatched.at(-1)!.input.targetNode, "node-gpu-fast");

  await dispatchTool.execute(
    "c-name",
    { peerId: "gpu slow", pluginId: "@chengzhiyi/pi-video", action: "render" },
    undefined,
    undefined,
    fakeContext("sess-1"),
  );
  assert.equal(dispatched.at(-1)!.input.targetNode, "node-gpu-slow");

  // 4) tag: "gpu" prefers online running peer with matching plugin installed, then lowest rttMs
  await dispatchTool.execute(
    "c-tag-plugin",
    { tag: "GPU", pluginId: "@chengzhiyi/pi-video", action: "render_scene3d" },
    undefined,
    undefined,
    fakeContext("sess-1"),
  );
  assert.equal(dispatched.at(-1)!.input.targetNode, "node-gpu-fast");

  // 5) When no tagged peer declares that plugin, falls back to lowest RTT among online running peers with tag
  await dispatchTool.execute(
    "c-tag-fallback",
    { tag: "gpu", pluginId: "@chengzhiyi/pi-3d", action: "bake" },
    undefined,
    undefined,
    fakeContext("sess-1"),
  );
  assert.equal(dispatched.at(-1)!.input.targetNode, "node-fast-no-plugin");

  // 6) Unmatched tag throws informative error listing available peers/tags
  await assert.rejects(
    () => dispatchTool.execute(
      "c-tag-miss",
      { tag: "tpu", pluginId: "@chengzhiyi/pi-video", action: "render" },
      undefined,
      undefined,
      fakeContext("sess-1"),
    ),
    (error: Error) => {
      assert.match(error.message, /tpu/i);
      assert.match(error.message, /GPU Fast/);
      assert.match(error.message, /gpu/);
      return true;
    },
  );

  // 7) Offline / stopped explicit peerId rejected
  await assert.rejects(
    () => dispatchTool.execute(
      "c-offline",
      { peerId: "GPU Offline", pluginId: "@chengzhiyi/pi-video", action: "render" },
      undefined,
      undefined,
      fakeContext("sess-1"),
    ),
    /offline/i,
  );
  await assert.rejects(
    () => dispatchTool.execute(
      "c-stopped",
      { peerId: "GPU Stopped", pluginId: "@chengzhiyi/pi-video", action: "render" },
      undefined,
      undefined,
      fakeContext("sess-1"),
    ),
    /stopped/i,
  );
});

test("hashWorkspaceInputFile and peer_job_dispatch hash relative inputs safely, pass remoteWorkspaceId, and poll waitSeconds", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-peer-job-tools-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-peer-job-outside-"));
  try {
    await mkdir(join(root, "scenes"), { recursive: true });
    const sceneBytes = Buffer.from('{"scene":"hero"}\n', "utf8");
    const sceneSha = createHash("sha256").update(sceneBytes).digest("hex");
    await writeFile(join(root, "scenes/shot.pi3d"), sceneBytes);
    await writeFile(join(root, ".env"), "SECRET=1\n");
    await writeFile(join(outside, "secret.txt"), "nope");
    await symlink(join(outside, "secret.txt"), join(root, "scenes/escape.txt"));

    // Valid relative path hashes cleanly
    const hashed = await hashWorkspaceInputFile(root, "scenes/shot.pi3d");
    assert.deepEqual(hashed, { path: "scenes/shot.pi3d", sha256: sceneSha });

    // Unsafe paths rejected
    await assert.rejects(() => hashWorkspaceInputFile(root, "../outside.txt"), /traversal|relative/i);
    await assert.rejects(() => hashWorkspaceInputFile(root, "/etc/passwd"), /relative/i);
    await assert.rejects(() => hashWorkspaceInputFile(root, ".env"), /hidden/i);
    await assert.rejects(() => hashWorkspaceInputFile(root, "scenes/escape.txt"), /symlink/i);
    await assert.rejects(() => hashWorkspaceInputFile(root, "scenes"), /regular file/i);
    await assert.rejects(() => hashWorkspaceInputFile(root, "scenes/missing.pi3d"), /not found/i);

    let polls = 0;
    const { host, dispatched, statusCalls, getRefreshCount } = makeHost({
      pollIntervalMs: 5,
      hashInputImpl: hashWorkspaceInputFile,
      resolveWorkspaceId: (cwd) => `ws:${cwd}`,
      jobStatusImpl: async (jobId) => {
        polls += 1;
        if (polls < 2) {
          return makeJobView({
            jobId,
            state: "running",
            progress: "60/100 frames",
            progressPercent: 60,
            stageLabel: "rendering",
          });
        }
        return makeJobView({
          jobId,
          state: "done",
          progress: "Done",
          progressPercent: 100,
          stageLabel: "done",
          endedAt: 1_700_000_020_000,
          outputAssets: [
            { path: "exports/out.mp4", sha256: "b".repeat(64), bytes: 4096 },
            { path: "exports/raw.mov", sha256: "c".repeat(64), bytes: 90_000_000 },
          ],
          materialization: {
            "exports/out.mp4": {
              state: "materialized",
              localPath: "exports/out-remote-abc123.mp4",
              sha256: "b".repeat(64),
              bytes: 4096,
              conflictRenamed: true,
            },
            "exports/raw.mov": {
              state: "remote_only",
              sha256: "c".repeat(64),
              bytes: 90_000_000,
            },
          },
        });
      },
    });

    const dispatchTool = peerTools(host).find(t => t.name === "peer_job_dispatch")!;
    const propSha = "d".repeat(64);
    const res = await dispatchTool.execute(
      "c-run",
      {
        peerId: "Mac mini",
        pluginId: "@chengzhiyi/pi-video",
        action: "render",
        params: { folder: "ep01" },
        inputs: ["scenes/shot.pi3d", { path: "props/chair.glb", sha256: propSha }],
        remoteWorkspaceId: "ws-mini-1",
        waitSeconds: 5,
      },
      undefined,
      undefined,
      fakeContext("sess-job", root),
    );

    assert.equal(dispatched.length, 1);
    assert.deepEqual(dispatched[0]!.scope, { cwd: root, workspaceId: `ws:${root}`, sessionId: "sess-job" });
    assert.deepEqual(dispatched[0]!.input, {
      pluginId: "@chengzhiyi/pi-video",
      action: "render",
      params: { folder: "ep01" },
      inputs: [
        { path: "scenes/shot.pi3d", sha256: sceneSha },
        { path: "props/chair.glb", sha256: propSha },
      ],
      targetNode: "node-mac-mini",
      remoteWorkspaceId: "ws-mini-1",
    });
    assert.equal(statusCalls.length, 2);
    assert.ok(getRefreshCount() >= 2, "refreshFleet called on dispatch and terminal completion");

    const text = res.content.map(c => c.type === "text" ? c.text : "").join("\n");
    assert.match(text, /wfjob_abc123/);
    assert.match(text, /done/);
    assert.match(text, /exports\/out-remote-abc123\.mp4/);
    assert.match(text, /remote_only/);
    const details = res.details as { state: string; progressPercent: number; materialization: Record<string, { state: string; localPath?: string }> };
    assert.equal(details.state, "done");
    assert.equal(details.progressPercent, 100);
    assert.equal(details.materialization["exports/out.mp4"]?.localPath, "exports/out-remote-abc123.mp4");
    assert.equal(details.materialization["exports/raw.mov"]?.state, "remote_only");

    // Invalid explicit { path, sha256 } object rejected before dispatch
    await assert.rejects(
      () => dispatchTool.execute(
        "c-bad-sha",
        {
          pluginId: "@chengzhiyi/pi-video",
          action: "render",
          inputs: [{ path: "scenes/shot.pi3d", sha256: "not-a-sha" }],
        },
        undefined,
        undefined,
        fakeContext("sess-job", root),
      ),
      /sha256/i,
    );
    await assert.rejects(
      () => dispatchTool.execute(
        "c-bad-path",
        {
          pluginId: "@chengzhiyi/pi-video",
          action: "render",
          inputs: [{ path: "../evil.glb", sha256: propSha }],
        },
        undefined,
        undefined,
        fakeContext("sess-job", root),
      ),
      /traversal|relative/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("peer_job_status and peer_job_cancel return structured job details and trigger fleet refresh on cancel", async () => {
  const { host, statusCalls, cancelCalls, getRefreshCount } = makeHost({
    jobStatusImpl: async (jobId) => makeJobView({
      jobId,
      state: "running",
      progress: "42/100 frames",
      progressPercent: 42,
      stageLabel: "encoding",
      error: undefined,
      materialization: {
        "exports/part.mp4": { state: "materializing", sha256: "e".repeat(64), bytes: 1024 },
      },
    }),
  });
  const tools = peerTools(host);
  const statusTool = tools.find(t => t.name === "peer_job_status")!;
  const cancelTool = tools.find(t => t.name === "peer_job_cancel")!;

  const statusRes = await statusTool.execute("st-1", { jobId: "wfjob_live" }, undefined, undefined, fakeContext("s1"));
  assert.deepEqual(statusCalls, ["wfjob_live"]);
  const statusText = statusRes.content.map(c => c.type === "text" ? c.text : "").join("\n");
  assert.match(statusText, /42%/);
  assert.match(statusText, /encoding/);
  assert.match(statusText, /materializing/);
  assert.equal((statusRes.details as { progressPercent: number }).progressPercent, 42);

  const cancelRes = await cancelTool.execute("cn-1", { jobId: "wfjob_live" }, undefined, undefined, fakeContext("s1"));
  assert.deepEqual(cancelCalls, ["wfjob_live"]);
  assert.equal(getRefreshCount(), 1);
  const cancelText = cancelRes.content.map(c => c.type === "text" ? c.text : "").join("\n");
  assert.match(cancelText, /cancelled/i);
  assert.equal((cancelRes.details as { state: string }).state, "cancelled");
});

test("peer_job_dispatch respects AbortSignal during waitSeconds polling", async () => {
  const controller = new AbortController();
  let polls = 0;
  const { host } = makeHost({
    pollIntervalMs: 50,
    jobStatusImpl: async (jobId) => {
      polls += 1;
      controller.abort();
      return makeJobView({ jobId, state: "running", progressPercent: 25, stageLabel: "rendering" });
    },
  });
  const dispatchTool = peerTools(host).find(t => t.name === "peer_job_dispatch")!;
  const res = await dispatchTool.execute(
    "c-abort",
    { peerId: "Mac mini", pluginId: "@chengzhiyi/pi-video", action: "render", waitSeconds: 30 },
    controller.signal,
    undefined,
    fakeContext("s1"),
  );
  assert.equal(polls, 1);
  assert.equal((res.details as { state: string }).state, "running");
  const text = res.content.map(c => c.type === "text" ? c.text : "").join("\n");
  assert.match(text, /stopped waiting|aborted/i);
  assert.match(text, /peer_job_cancel/);
});

function bridgeFixture(): SessionView {
  return {
    schemaVersion: 1,
    sessionId: "session-a",
    cwd: "/tmp/pi-project",
    name: "当前会话",
    model: "example/model",
    thinkingLevel: "medium",
    thinkingLevels: ["off", "medium"],
    idle: true,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  };
}

const baseBridgeCapabilities = {
  workspaces: async () => ({ items: [], activeId: null, sessions: [] }),
  async addWorkspace() {},
  async selectWorkspace() {},
  async newSessionInWorkspace() {},
  async removeWorkspace() {},
  async selectSession() {},
  models: () => [{ provider: "example", id: "model", name: "Example model" }],
  async setModel() {},
  async setThinkingLevel() {},
  config: () => ({
    projectTrusted: true,
    global: { packages: [], extensions: [], skills: [] },
    project: { packages: [], extensions: [], skills: [] },
    installed: { packages: [], extensions: [], skills: [] },
  }),
  async updateConfig() { return this.config(); },
};

test("HTTP /api/peers/jobs routes return empty list when unconfigured and enforce auth, CSRF, validation, error codes, and fleet refresh", async () => {
  // 1) Unconfigured host: GET /api/peers/jobs returns 200 { jobs: [] }, POST routes return 503
  const bareBridge = await startBridge({
    ...baseBridgeCapabilities,
    snapshot: bridgeFixture,
    send() {},
    abort() {},
    async newSession() {},
  }, webRoot);
  try {
    const url = new URL(bareBridge.url);
    const auth = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin };
    const listRes = await fetch(`${url.origin}/api/peers/jobs`, { headers: auth });
    assert.equal(listRes.status, 200);
    assert.deepEqual(await listRes.json(), { jobs: [] });

    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/materialize`, { method: "POST", headers: auth })).status, 503);
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/cancel`, { method: "POST", headers: auth })).status, 503);
  } finally {
    await bareBridge.close();
  }

  // 2) Configured host
  const fleetCalls: Array<{ force?: boolean } | undefined> = [];
  const materializeCalls: Array<{ jobId: string; path?: string }> = [];
  const cancelCalls: string[] = [];
  const jobsList = [makeJobView({ jobId: "wfjob_1" })];

  const bridge = await startBridge({
    ...baseBridgeCapabilities,
    snapshot: bridgeFixture,
    send() {},
    abort() {},
    async newSession() {},
    peerFleet: async (options) => {
      fleetCalls.push(options);
      return {
        configured: true,
        localHostname: "macbook-pro",
        machines: [],
        pendingApprovals: [],
        jobs: jobsList,
        delegations: [],
        syncedAt: "2026-12-25T00:00:00.000Z",
      };
    },
    peerJobs: () => jobsList,
    peerMaterializeJob: async (jobId, path) => {
      materializeCalls.push({ jobId, ...(path !== undefined ? { path } : {}) });
      if (jobId === "wfjob_missing") {
        throw new HostedPluginError("not_found", "No such workflow job", { status: 404 });
      }
      if (jobId === "wfjob_corrupt") {
        throw new HostedPluginError("integrity_error", "sha256 mismatch", { status: 422 });
      }
      return makeJobView({
        jobId,
        state: "done",
        materialization: {
          [path ?? "exports/out.mp4"]: {
            state: "materialized",
            localPath: path ?? "exports/out.mp4",
            sha256: "f".repeat(64),
            bytes: 1024,
          },
        },
      });
    },
    peerCancelJob: async (jobId) => {
      cancelCalls.push(jobId);
      if (jobId === "wfjob_missing") {
        throw new HostedPluginError("not_found", "No such workflow job", { status: 404 });
      }
      return makeJobView({ jobId, state: "cancelled", progress: "Cancelled", endedAt: Date.now() });
    },
  }, webRoot);

  try {
    const url = new URL(bridge.url);
    const authOnly = { Authorization: `Bearer ${url.hash.slice(1)}` };
    const originAuth = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin };
    const jsonHeaders = { ...originAuth, "Content-Type": "application/json" };

    // Unauthenticated rejected with 401
    assert.equal((await fetch(`${url.origin}/api/peers/jobs`)).status, 401);
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/materialize`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/cancel`, { method: "POST" })).status, 401);

    // Cross-origin CSRF rejected with 403
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/materialize`, {
      method: "POST",
      headers: { ...jsonHeaders, Origin: "https://evil.example" },
      body: JSON.stringify({}),
    })).status, 403);
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/cancel`, {
      method: "POST",
      headers: { ...authOnly, Origin: "https://evil.example" },
    })).status, 403);

    // Non-JSON content-type rejected with 415
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/materialize`, {
      method: "POST",
      headers: { ...originAuth, "Content-Type": "text/plain" },
      body: "hi",
    })).status, 415);
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/cancel`, {
      method: "POST",
      headers: { ...originAuth, "Content-Type": "text/plain" },
      body: "hi",
    })).status, 415);

    // Invalid jobIds rejected with 400 (including raw dot segments)
    const rawStatus = (method: string, reqPath: string, body?: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({
          hostname: url.hostname,
          port: url.port,
          method,
          path: reqPath,
          headers: body !== undefined ? jsonHeaders : originAuth,
        }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
      });
    for (const bad of ["..", ".", "%2e%2e", "%2e", "a%2fb", "a%5cb", "x".repeat(201)]) {
      assert.equal(await rawStatus("POST", `/api/peers/jobs/${bad}/materialize`), 400, `expected 400 for materialize ${bad}`);
      assert.equal(await rawStatus("POST", `/api/peers/jobs/${bad}/cancel`), 400, `expected 400 for cancel ${bad}`);
    }

    // GET /api/peers/jobs returns 200 { jobs }
    const getRes = await fetch(`${url.origin}/api/peers/jobs`, { headers: authOnly });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json() as { jobs: WorkflowJobView[] };
    assert.equal(getBody.jobs.length, 1);
    assert.equal(getBody.jobs[0]!.jobId, "wfjob_1");

    // POST materialize with empty body and no Content-Type succeeds + refreshes fleet
    const emptyMatRes = await fetch(`${url.origin}/api/peers/jobs/wfjob_1/materialize`, {
      method: "POST",
      headers: originAuth,
    });
    assert.equal(emptyMatRes.status, 200);
    assert.deepEqual(materializeCalls.at(-1), { jobId: "wfjob_1" });
    assert.deepEqual(fleetCalls.at(-1), { force: true });

    // POST materialize with explicit path succeeds + refreshes fleet
    const pathMatRes = await fetch(`${url.origin}/api/peers/jobs/wfjob_1/materialize`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "exports/custom.mp4" }),
    });
    assert.equal(pathMatRes.status, 200);
    assert.deepEqual(materializeCalls.at(-1), { jobId: "wfjob_1", path: "exports/custom.mp4" });
    assert.deepEqual(fleetCalls.at(-1), { force: true });

    // Invalid path in body -> 400
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/materialize`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "" }),
    })).status, 400);
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_1/materialize`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: 123 }),
    })).status, 400);

    // Semantic error codes preserved (404 & 422)
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_missing/materialize`, {
      method: "POST",
      headers: originAuth,
    })).status, 404);
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_corrupt/materialize`, {
      method: "POST",
      headers: originAuth,
    })).status, 422);

    // POST cancel with empty body and no Content-Type succeeds + refreshes fleet
    const cancelRes = await fetch(`${url.origin}/api/peers/jobs/wfjob_1/cancel`, {
      method: "POST",
      headers: originAuth,
    });
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json() as WorkflowJobView).state, "cancelled");
    assert.deepEqual(cancelCalls, ["wfjob_1"]);
    assert.deepEqual(fleetCalls.at(-1), { force: true });

    // POST cancel on missing job -> 404
    assert.equal((await fetch(`${url.origin}/api/peers/jobs/wfjob_missing/cancel`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({}),
    })).status, 404);
  } finally {
    await bridge.close();
  }
});
