import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { PeerAdapterContract, WorkflowJobView } from "../../src/contracts/workspace-assets.ts";
import { WorkflowJobService } from "../../src/server/assets/workflow-job-service.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";
import { parseCatalog, parseCatalogEntry } from "../../src/server/plugins/hosted/catalog/catalog-schema.ts";
import { DEFAULT_POLICIES, OFFICIAL_ENTRIES, OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { HostedJobRunner } from "../../src/server/plugins/hosted/capabilities/jobs.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import type { HostedPluginPolicy } from "../../src/server/plugins/hosted/catalog/plugin-policies.ts";
import { startBridge } from "../../src/server/transport/bridge.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const VIDEO = "@chengzhiyi/pi-video";

function minimalSession(cwd: string): SessionView {
  return {
    schemaVersion: 1,
    sessionId: "session-a",
    cwd,
    name: "Test Session",
    model: "example/model",
    thinkingLevel: "medium",
    thinkingLevels: ["off", "medium"],
    idle: true,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  };
}

const minimalCapabilities = {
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

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!pred(last)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting; last=${JSON.stringify(last)}`);
    await new Promise(r => setTimeout(r, 15));
    last = await fn();
  }
  return last;
}

test("official-plugins.json and catalog-schema validate workflowJobs policy for pi-video", () => {
  const videoEntry = OFFICIAL_PLUGINS.find(p => p.id === VIDEO);
  const videoPolicy = DEFAULT_POLICIES.get(VIDEO);
  assert.ok(videoEntry);
  assert.ok(videoPolicy);

  // Required capabilities stay compatible with 0.1.4/0.1.5 installs (no workflow.jobs added)
  assert.equal(videoEntry.requiredCapabilities.includes("workflow.jobs"), false);

  // Panel actions include peers and render_offload, while readonlyActions does NOT include peers
  assert.ok(videoPolicy.actions.includes("peers"));
  assert.ok(videoPolicy.actions.includes("render_offload"));
  assert.equal(videoPolicy.readonlyActions.includes("peers"), false);

  // Reviewed workflowJobs policy is parsed and deep-frozen
  assert.deepEqual(videoPolicy.workflowJobs, {
    actions: ["render", "render_scene3d"],
    statusAction: "job",
    cancelAction: "cancel_job",
    maxRunMs: 1_800_000,
    heartbeatTimeoutMs: 60_000,
  });
  assert.throws(() => { (videoPolicy.workflowJobs!.actions as string[]).push("evil"); }, TypeError);

  // Schema rejects workflowJobs in unreviewed dev entries
  // biome-ignore lint/suspicious/noExplicitAny: schema corruption test
  const rawVideo = structuredClone(OFFICIAL_ENTRIES.find(e => e.id === VIDEO)!) as Record<string, any>;
  const { jobs: _jobs, ...noJobsPolicy } = rawVideo.policy;
  noJobsPolicy.browser = { media: true };
  assert.throws(
    () => parseCatalogEntry({ ...rawVideo, policy: noJobsPolicy }, "dev.json"),
    (err: unknown) => (err as { code?: string }).code === "invalid_catalog" && /policy\.workflowJobs is not a known field/.test((err as Error).message),
  );

  // Schema validates workflowJobs bounds and action membership on reviewed catalog
  const rejectReviewed = (mutate: (wf: Record<string, unknown>) => void, pattern: RegExp) => {
    // biome-ignore lint/suspicious/noExplicitAny: schema corruption test
    const doc = { schemaVersion: 1, plugins: [structuredClone(OFFICIAL_ENTRIES.find(e => e.id === VIDEO)!)] } as Record<string, any>;
    mutate(doc.plugins[0].policy.workflowJobs);
    assert.throws(
      () => parseCatalog(doc, "reviewed.json"),
      (err: unknown) => (err as { code?: string }).code === "invalid_catalog" && pattern.test((err as Error).message),
    );
  };
  rejectReviewed(wf => { wf.actions = []; }, /workflowJobs\.actions/);
  rejectReviewed(wf => { wf.actions = ["unreviewed_action"]; }, /workflowJobs\.actions/);
  rejectReviewed(wf => { wf.statusAction = "unknown_status"; }, /workflowJobs\.statusAction/);
  rejectReviewed(wf => { wf.cancelAction = "unknown_cancel"; }, /workflowJobs\.cancelAction/);
  rejectReviewed(wf => { wf.maxRunMs = 999; }, /workflowJobs\.maxRunMs/);
  rejectReviewed(wf => { wf.maxRunMs = 7_200_001; }, /workflowJobs\.maxRunMs/);
  rejectReviewed(wf => { wf.heartbeatTimeoutMs = 4_999; }, /workflowJobs\.heartbeatTimeoutMs/);
  rejectReviewed(wf => { wf.heartbeatTimeoutMs = 600_001; }, /workflowJobs\.heartbeatTimeoutMs/);
});

test("WorkflowJobService caller-side incremental input push transfers only missing blobs once and forwards remoteWorkspaceId", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-wf-push-"));
  try {
    await mkdir(join(cwd, "scenes"), { recursive: true });
    const bytesA = Buffer.from("cached-scene-blob-A");
    const shaA = sha256Hex(bytesA);
    const bytesB = Buffer.from("uncached-texture-blob-B");
    const shaB = sha256Hex(bytesB);
    await writeFile(join(cwd, "scenes/a.pi3d"), bytesA);
    await writeFile(join(cwd, "scenes/b.png"), bytesB);

    const checkCalls: Array<{ peerId: string; sha256s: string[] }> = [];
    const pushCalls: Array<{ peerId: string; sha256: string; bytes: Buffer }> = [];
    const dispatchInputs: Array<Record<string, unknown>> = [];

    const peerAdapter: PeerAdapterContract = {
      async isConfigured() { return true; },
      async listPeers() { return []; },
      async fetchBlob() { throw new Error("unused"); },
      async resolveRemoteOpen() { throw new Error("unused"); },
      async checkBlobs(peerId, sha256s) {
        checkCalls.push({ peerId, sha256s: [...sha256s] });
        return { missing: [shaB] };
      },
      async pushBlob({ peerId, sha256, bytes }) {
        pushCalls.push({ peerId, sha256, bytes: Buffer.from(bytes) });
        return { ok: true, sha256, bytes: bytes.byteLength };
      },
      async dispatchJob(input) {
        dispatchInputs.push({ ...input });
        return {
          jobId: "wfjob_remote_inc_1",
          pluginId: input.pluginId,
          action: input.action,
          targetNode: "local",
          sourceNode: "remote-gpu-worker",
          state: "running",
          progress: "Queued",
          startedAt: Date.now(),
          endedAt: null,
        };
      },
      async jobStatus() { throw new Error("unused"); },
      async cancelJob() { throw new Error("unused"); },
    };

    const assets = new WorkspaceAssetService();
    const wf = new WorkflowJobService({
      assets,
      peerAdapter,
      localHostname: "laptop-m3",
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
    });

    const scope = { cwd, workspaceId: "ws-local", sessionId: "s-1" };
    const dispatched = await wf.dispatch(scope, "@example/caller", {
      pluginId: VIDEO,
      action: "render_scene3d",
      targetNode: "peer-gpu",
      remoteWorkspaceId: "ws-remote-studio",
      params: { quality: "high" },
      inputs: [
        { path: "scenes/a.pi3d", sha256: shaA },
        { path: "scenes/b.png", sha256: shaB },
        { path: "scenes/a-copy.pi3d", sha256: shaA },
      ],
    });

    assert.equal(dispatched.sourceNode, "laptop-m3");
    assert.deepEqual(checkCalls, [{ peerId: "peer-gpu", sha256s: [shaA, shaB] }]);
    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0]?.peerId, "peer-gpu");
    assert.equal(pushCalls[0]?.sha256, shaB);
    assert.deepEqual(pushCalls[0]?.bytes, bytesB);
    assert.equal(dispatchInputs.length, 1);
    assert.equal(dispatchInputs[0]?.remoteWorkspaceId, "ws-remote-studio");

    // Missing local input blob fails with 404 without dispatching
    const ghostSha = sha256Hex("does-not-exist-locally");
    peerAdapter.checkBlobs = async () => ({ missing: [ghostSha] });
    await assert.rejects(
      () => wf.dispatch(scope, "@example/caller", {
        pluginId: VIDEO,
        action: "render_scene3d",
        targetNode: "peer-gpu",
        inputs: [{ path: "scenes/missing.bin", sha256: ghostSha }],
      }),
      (err: unknown) => (err as { code?: string; status?: number }).code === "not_found" && (err as { status?: number }).status === 404,
    );
    assert.equal(dispatchInputs.length, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkflowJobService.dispatchRemoteIncoming stages inputs in isolated dir without scheduledScope, publishes outputs to remote CAS, and cleans up after TTL", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-isolated-")));
  const remoteJobsRoot = join(base, "remote-jobs");
  const remoteCasRoot = join(remoteJobsRoot, "_cas");
  try {
    const assets = new WorkspaceAssetService({ remoteCasRoot });
    const inputBytes = Buffer.from('{"scene":"hero"}');
    const inputSha = sha256Hex(inputBytes);
    await assets.putRemoteJobBlob(inputSha, inputBytes);

    const outputBytes = Buffer.from("rendered-mp4-isolated-output");
    const outputSha = sha256Hex(outputBytes);
    const captured: {
      scope: { sessionId: string; workspaceId: string; cwd: string } | null;
      stagedContent: Buffer | null;
    } = { scope: null, stagedContent: null };

    const wf = new WorkflowJobService({
      assets,
      remoteJobsRoot,
      remoteJobTtlMs: 60,
      isAllowedAction: (pluginId, action) => pluginId === VIDEO && action === "render_scene3d",
      invokePluginAction: async (_pluginId, scope, _action) => {
        captured.scope = scope;
        captured.stagedContent = await readFile(join(scope.cwd, "scenes/hero.pi3d"));
        await mkdir(join(scope.cwd, "exports"), { recursive: true });
        await writeFile(join(scope.cwd, "exports/hero.mp4"), outputBytes);
        return { outputPaths: ["exports/hero.mp4"] };
      },
    });

    // Traversal / hidden path rejected and staging dir cleaned up immediately
    await assert.rejects(
      () => wf.dispatchRemoteIncoming({
        pluginId: VIDEO,
        action: "render_scene3d",
        inputs: [{ path: "../escape.pi3d", sha256: inputSha }],
      }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        return e.code === "invalid_path" && (e.status === 400 || e.status === 403);
      },
    );

    // Missing remote CAS blob returns 404
    const missingSha = sha256Hex("absent-from-cas");
    await assert.rejects(
      () => wf.dispatchRemoteIncoming({
        pluginId: VIDEO,
        action: "render_scene3d",
        inputs: [{ path: "scenes/missing.pi3d", sha256: missingSha }],
      }),
      (err: unknown) => (err as { code?: string; status?: number }).code === "not_found" && (err as { status?: number }).status === 404,
    );

    // Tampered blob on disk in remote CAS returns 422
    const tamperedSha = sha256Hex("original-good-data");
    const tamperedPath = join(remoteCasRoot, tamperedSha.slice(0, 2), tamperedSha);
    await mkdir(join(remoteCasRoot, tamperedSha.slice(0, 2)), { recursive: true });
    await writeFile(tamperedPath, Buffer.from("corrupted-bytes"));
    await assert.rejects(
      () => wf.dispatchRemoteIncoming({
        pluginId: VIDEO,
        action: "render_scene3d",
        inputs: [{ path: "scenes/tampered.pi3d", sha256: tamperedSha }],
      }),
      (err: unknown) => (err as { code?: string; status?: number }).code === "integrity_error" && (err as { status?: number }).status === 422,
    );

    // Valid remote incoming execution (NO scheduledScope required!)
    const started = await wf.dispatchRemoteIncoming({
      pluginId: VIDEO,
      action: "render_scene3d",
      inputs: [{ path: "scenes/hero.pi3d", sha256: inputSha }],
    });
    assert.ok(started.jobId.startsWith("wfjob_"));
    const expectedStagingDir = join(remoteJobsRoot, started.jobId);

    const done = await waitFor(() => wf.statusById(started.jobId), v => v.state === "done");
    assert.ok(captured.scope);
    assert.equal(captured.scope.workspaceId, "remote-job");
    assert.equal(captured.scope.sessionId, started.jobId);
    assert.equal(captured.scope.cwd, expectedStagingDir);
    assert.deepEqual(captured.stagedContent, inputBytes);
    assert.equal(done.outputAssets?.length, 1);
    assert.equal(done.outputAssets?.[0]?.path, "exports/hero.mp4");
    assert.equal(done.outputAssets?.[0]?.sha256, outputSha);

    // Output was copied into host remote-jobs CAS for immediate caller fetchBlob
    const casBytes = await assets.readRemoteJobBlob(outputSha);
    assert.deepEqual(casBytes, outputBytes);

    // Staging dir is garbage-collected after remoteJobTtlMs
    await waitFor(async () => existsSync(expectedStagingDir), exists => !exists, 1_000);
    assert.equal(existsSync(expectedStagingDir), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("WorkflowJobService.dispatchRemoteIncoming enforces remoteWorkspaceId whitelist and preserves differing local files", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-rwid-")));
  const wsDir = join(base, "registered-ws");
  const remoteJobsRoot = join(base, "remote-jobs");
  const remoteCasRoot = join(remoteJobsRoot, "_cas");
  await mkdir(join(wsDir, "scenes"), { recursive: true });
  try {
    const assets = new WorkspaceAssetService({ remoteCasRoot });
    const existingLocal = Buffer.from("user-edited-local-scene");
    await writeFile(join(wsDir, "scenes/existing.pi3d"), existingLocal);

    const incomingDiff = Buffer.from("remote-different-scene");
    const incomingDiffSha = sha256Hex(incomingDiff);
    const incomingNew = Buffer.from("remote-brand-new-asset");
    const incomingNewSha = sha256Hex(incomingNew);
    await assets.putRemoteJobBlob(incomingDiffSha, incomingDiff);
    await assets.putRemoteJobBlob(incomingNewSha, incomingNew);

    let seenCwd = "";
    const wf = new WorkflowJobService({
      assets,
      remoteJobsRoot,
      resolveRegisteredWorkspace: id => (id === "ws-registered" ? { id, path: wsDir } : null),
      isAllowedAction: () => true,
      invokePluginAction: async (_pluginId, scope) => {
        seenCwd = scope.cwd;
        await writeFile(join(scope.cwd, "scenes/out.mp4"), Buffer.from("ws-render-out"));
        return { outputPaths: ["scenes/out.mp4"] };
      },
    });

    // Unregistered workspace rejected with 403 unregistered_workspace
    await assert.rejects(
      () => wf.dispatchRemoteIncoming({
        pluginId: VIDEO,
        action: "render",
        remoteWorkspaceId: "ws-unknown",
        inputs: [],
      }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        return e.code === "unregistered_workspace" && e.status === 403;
      },
    );

    // Registered workspace executes in canonical cwd, writes missing input, never overwrites differing file
    const started = await wf.dispatchRemoteIncoming({
      pluginId: VIDEO,
      action: "render",
      remoteWorkspaceId: "ws-registered",
      inputs: [
        { path: "scenes/existing.pi3d", sha256: incomingDiffSha },
        { path: "scenes/new.pi3d", sha256: incomingNewSha },
      ],
    });
    const done = await waitFor(() => wf.statusById(started.jobId), v => v.state === "done");
    assert.equal(done.state, "done");
    assert.equal(seenCwd, wsDir);
    assert.deepEqual(await readFile(join(wsDir, "scenes/existing.pi3d")), existingLocal, "existing differing file must never be silently overwritten");
    assert.deepEqual(await readFile(join(wsDir, "scenes/new.pi3d")), incomingNew);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("WorkflowJobService async long-running job protocol: polling, heartbeat stall, maxRunMs cap, and real cancel", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-async-")));
  try {
    await mkdir(join(cwd, "exports"), { recursive: true });
    const assets = new WorkspaceAssetService();
    const outBytes = Buffer.from("async-rendered-mp4");
    const outSha = sha256Hex(outBytes);

    let pollCount = 0;
    const received: { params: Record<string, unknown> | null } = { params: null };
    const cancelCalls: Array<{ action: string; params: Record<string, unknown>; aborted: boolean }> = [];
    let mode: "complete" | "stall" | "maxrun" | "cancel" = "complete";

    const wfPolicy = {
      actions: ["render_scene3d"],
      statusAction: "job",
      cancelAction: "cancel_job",
      maxRunMs: 500,
      heartbeatTimeoutMs: 120,
    };

    const wf = new WorkflowJobService({
      assets,
      asyncPollIntervalMs: 25,
      workflowJobPolicy: pluginId => (pluginId === VIDEO ? wfPolicy : undefined),
      isAllowedAction: () => true,
      invokePluginAction: async (_pluginId, scope, action, params, signal) => {
        if (action === "render_scene3d") {
          received.params = params;
          pollCount = 0;
          return {
            details: {
              asyncJobId: `s3d_${mode}`,
              state: "running",
              progress: "Starting",
              progressPercent: 10,
              stageLabel: "rendering",
              heartbeatAt: Date.now(),
            },
          };
        }
        if (action === "job") {
          pollCount += 1;
          if (mode === "complete") {
            if (pollCount === 1) {
              return {
                state: "running",
                progress: "50/100 frames",
                progressPercent: 50,
                stageLabel: "encoding",
                heartbeatAt: Date.now(),
              };
            }
            await writeFile(join(scope.cwd, "exports/out.mp4"), outBytes);
            return {
              state: "done",
              progress: "Done",
              progressPercent: 100,
              stageLabel: "done",
              files: ["exports/out.mp4"],
            };
          }
          if (mode === "stall") {
            // Unchanged heartbeat and progress triggers stall timeout
            return {
              state: "running",
              progress: "Starting",
              progressPercent: 10,
              stageLabel: "rendering",
              heartbeatAt: 1000,
            };
          }
          if (mode === "maxrun") {
            // Advancing heartbeat keeps liveness healthy until maxRunMs triggers
            return {
              state: "running",
              progress: `tick ${pollCount}`,
              progressPercent: Math.min(95, 10 + pollCount),
              stageLabel: "rendering",
              heartbeatAt: Date.now() + pollCount * 1000,
            };
          }
          return {
            state: "running",
            progress: `tick ${pollCount}`,
            progressPercent: 20,
            stageLabel: "rendering",
            heartbeatAt: Date.now() + pollCount * 1000,
          };
        }
        if (action === "cancel_job") {
          cancelCalls.push({ action, params, aborted: signal.aborted });
          return { cancelled: true };
        }
        throw new Error(`unexpected action ${action}`);
      },
    });

    const scope = { cwd, workspaceId: "ws-async", sessionId: "s-1" };

    // 1. Happy path: async handle polled until done, _workflowJob passed, output hashed into CAS
    mode = "complete";
    const started = await wf.dispatch(scope, "@example/caller", {
      pluginId: VIDEO,
      action: "render_scene3d",
      params: { folder: "videos/ep01" },
      inputs: [],
      targetNode: "local",
    });
    const completed = await waitFor(() => wf.status(scope, started.jobId), v => v.state === "done");
    assert.deepEqual(received.params?._workflowJob, { jobId: started.jobId, async: true });
    assert.equal(completed.progressPercent, 100);
    assert.equal(completed.outputAssets?.[0]?.path, "exports/out.mp4");
    assert.equal(completed.outputAssets?.[0]?.sha256, outSha);
    assert.ok(completed.heartbeatAt && completed.heartbeatAt > 0);

    // 2. Heartbeat stall fails job and invokes cancel_job
    mode = "stall";
    cancelCalls.length = 0;
    const stalled = await wf.dispatch(scope, "@example/caller", {
      pluginId: VIDEO,
      action: "render_scene3d",
      params: { folder: "videos/ep01" },
      inputs: [],
    });
    const stallDone = await waitFor(() => wf.status(scope, stalled.jobId), v => v.state === "failed", 2_000);
    assert.match(stallDone.error ?? "", /heartbeat stalled/i);
    assert.equal(cancelCalls.length, 1);
    assert.deepEqual(cancelCalls[0]?.params, { jobId: "s3d_stall", folder: "videos/ep01" });
    assert.equal(cancelCalls[0]?.aborted, false);

    // 3. Max runtime cap fails job and invokes cancel_job
    mode = "maxrun";
    cancelCalls.length = 0;
    const capped = await wf.dispatch(scope, "@example/caller", {
      pluginId: VIDEO,
      action: "render_scene3d",
      params: { folder: "videos/ep02" },
      inputs: [],
    });
    const capDone = await waitFor(() => wf.status(scope, capped.jobId), v => v.state === "failed", 2_000);
    assert.match(capDone.error ?? "", /max runtime/i);
    assert.equal(cancelCalls.length, 1);
    assert.deepEqual(cancelCalls[0]?.params, { jobId: "s3d_maxrun", folder: "videos/ep02" });
    assert.equal(cancelCalls[0]?.aborted, false);

    // 4. Explicit cancel invokes cancel_job with non-aborted signal and transitions to cancelled
    mode = "cancel";
    cancelCalls.length = 0;
    const toCancel = await wf.dispatch(scope, "@example/caller", {
      pluginId: VIDEO,
      action: "render_scene3d",
      params: { folder: "videos/ep03" },
      inputs: [],
    });
    await waitFor(() => wf.status(scope, toCancel.jobId), v => v.stageLabel === "rendering");
    const cancelled = await wf.cancel(scope, toCancel.jobId);
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelCalls.length, 1);
    assert.deepEqual(cancelCalls[0]?.params, { jobId: "s3d_cancel", folder: "videos/ep03" });
    assert.equal(cancelCalls[0]?.aborted, false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("HostedPluginIntegration.invokeWorkflowAction grants >180s timeout ONLY to reviewed workflowJobs actions", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-timeout-")));
  try {
    const customPluginId = "@example/long-runner";
    const customPolicy: HostedPluginPolicy = {
      tools: { run_long: "render", run_quick: "look" },
      readonlyActions: ["look"],
      actions: ["ping"],
      checkpointActions: [],
      contribution: {
        entry: { label: "Long", description: { zh: "长任务", en: "Long" }, kind: "workspace" },
        panels: ["workspace"],
        artifactTools: [],
        toolViews: [],
        panelAlias: { prefix: "long:", kind: "workspace", title: "Long" },
      },
      runtime: { invokeTimeoutMs: 60_000 },
      workflowJobs: {
        actions: ["render"],
        statusAction: "look",
        maxRunMs: 1_800_000,
        heartbeatTimeoutMs: 60_000,
      },
    };
    const integration = new HostedPluginIntegration({
      root: join(base, "hosted"),
      hostVersion: "0.1.70",
      workerEntry: join(base, "unused.mjs"),
      ownerId: "owner-1",
      catalog: [{
        id: customPluginId,
        name: "Long",
        description: { zh: "长任务", en: "Long" },
        registry: "https://registry.npmjs.org",
        recommendedVersion: "0.1.0",
        requiredCapabilities: [],
      }],
      policies: new Map([[customPluginId, customPolicy]]),
      resolveSession: () => null,
    });

    // Spy on supervisor.invoke via manager internals to inspect exact timeout passed
    const observedTimeouts: Array<{ action: string; timeoutMs: number | undefined }> = [];
    const managerAny = integration.manager as unknown as {
      supervisors: Map<string, {
        phase: string;
        generation: number;
        tools: unknown[];
        invoke: (req: { action: string }, timeoutMs?: number) => Promise<unknown>;
      }>;
    };
    managerAny.supervisors.set(customPluginId, {
      phase: "active",
      generation: 1,
      tools: [],
      invoke: async (req, timeoutMs) => {
        observedTimeouts.push({ action: req.action, timeoutMs });
        return { ok: true };
      },
    });

    const scope = { cwd: base, workspaceId: "ws-1", sessionId: "s-1" };

    // 1. Reviewed workflowJobs action receives 1_800_000 ms (> 180_000)
    await integration.invokeWorkflowAction(customPluginId, scope, "render", {});
    // 2. Non-workflowJobs action stays strictly bounded by policy runtime.invokeTimeoutMs (60_000 <= 180_000)
    await integration.invokeWorkflowAction(customPluginId, scope, "look", {});
    // 3. Normal manager.invoke without override stays bounded by policy runtime.invokeTimeoutMs (60_000 <= 180_000)
    await integration.manager.invoke(customPluginId, 1, {
      requestId: "req-normal",
      scope,
      kind: "action",
      action: "ping",
      input: {},
    });

    assert.deepEqual(observedTimeouts, [
      { action: "render", timeoutMs: 1_800_000 },
      { action: "look", timeoutMs: 60_000 },
      { action: "ping", timeoutMs: 60_000 },
    ]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("WorkflowJobService auto-materializes <=threshold outputs (conflict-safe & deduplicated) and keeps >threshold outputs remote_only until materializeOutput", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-mat-")));
  try {
    await mkdir(join(cwd, "renders"), { recursive: true });
    // Pre-existing user file that must NEVER be overwritten!
    const existingUserBytes = Buffer.from("user-local-precious-edit");
    await writeFile(join(cwd, "renders/conflict.mp4"), existingUserBytes);

    const smallFreshBytes = Buffer.from("small-fresh-output-123");
    const smallFreshSha = sha256Hex(smallFreshBytes);
    const smallConflictBytes = Buffer.from("small-remote-conflict-456");
    const smallConflictSha = sha256Hex(smallConflictBytes);
    const heavyBytes = Buffer.from("H".repeat(2048));
    const heavySha = sha256Hex(heavyBytes);
    const posterB64 = Buffer.from("RIFFxxxxWEBPVP8 ").toString("base64");

    const blobs = new Map<string, Buffer>([
      [smallFreshSha, smallFreshBytes],
      [smallConflictSha, smallConflictBytes],
      [heavySha, heavyBytes],
    ]);
    const fetchCounts = new Map<string, number>();
    let remoteDone = false;

    const peerAdapter: PeerAdapterContract = {
      async isConfigured() { return true; },
      async listPeers() { return []; },
      async resolveRemoteOpen() { throw new Error("unused"); },
      async fetchBlob({ sha256 }) {
        fetchCounts.set(sha256, (fetchCounts.get(sha256) ?? 0) + 1);
        await new Promise(r => setTimeout(r, 25));
        const bytes = blobs.get(sha256);
        if (!bytes) throw new Error(`missing blob ${sha256}`);
        return { bytes: new Uint8Array(bytes) };
      },
      async dispatchJob(input) {
        return {
          jobId: "wfjob_ab12-cd34-ef56",
          pluginId: input.pluginId,
          action: input.action,
          targetNode: input.peerId,
          state: "running",
          progress: "Running",
          startedAt: Date.now(),
          endedAt: null,
        };
      },
      async jobStatus(peerId, jobId): Promise<WorkflowJobView> {
        if (!remoteDone) {
          return {
            jobId,
            pluginId: VIDEO,
            action: "render",
            targetNode: peerId,
            state: "running",
            progress: "50%",
            progressPercent: 50,
            startedAt: Date.now(),
            endedAt: null,
          };
        }
        return {
          jobId,
          pluginId: VIDEO,
          action: "render",
          targetNode: peerId,
          state: "done",
          progress: "Done",
          progressPercent: 100,
          startedAt: Date.now(),
          endedAt: Date.now(),
          outputAssets: [
            { path: "renders/fresh.mp4", sha256: smallFreshSha, bytes: smallFreshBytes.length },
            { path: "renders/conflict.mp4", sha256: smallConflictSha, bytes: smallConflictBytes.length },
            { path: "renders/heavy.mp4", sha256: heavySha, bytes: heavyBytes.length },
          ],
          posters: [
            { path: "renders/heavy.mp4", sha256: heavySha, mime: "image/webp", dataBase64: posterB64, width: 640, height: 360 },
          ],
        };
      },
      async cancelJob() { throw new Error("unused"); },
    };

    const assets = new WorkspaceAssetService({ peerAdapter });
    const wf = new WorkflowJobService({
      assets,
      peerAdapter,
      heavyAssetThresholdBytes: 512,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
    });

    const scope = { cwd, workspaceId: "ws-mat", sessionId: "s-1" };
    const started = await wf.dispatch(scope, "@example/caller", {
      pluginId: VIDEO,
      action: "render",
      targetNode: "peer-gpu",
      inputs: [],
    });

    // Transition remote job to done and trigger overlapping concurrent polls (status + syncActiveRemoteJobs)
    remoteDone = true;
    await Promise.all([
      wf.status(scope, started.jobId),
      wf.syncActiveRemoteJobs(),
      wf.status(scope, started.jobId),
    ]);

    const afterAuto = await wf.status(scope, started.jobId);
    assert.equal(afterAuto.state, "done");

    // Deduplication: each small blob fetched at most ONCE despite 3 overlapping polls; heavy blob fetched 0 times
    assert.equal(fetchCounts.get(smallFreshSha), 1);
    assert.equal(fetchCounts.get(smallConflictSha), 1);
    assert.equal(fetchCounts.get(heavySha) ?? 0, 0);

    // Fresh small file materialized directly
    assert.deepEqual(afterAuto.materialization?.["renders/fresh.mp4"], {
      state: "materialized",
      localPath: "renders/fresh.mp4",
      sha256: smallFreshSha,
      bytes: smallFreshBytes.length,
      conflictRenamed: false,
    });
    assert.deepEqual(await readFile(join(cwd, "renders/fresh.mp4")), smallFreshBytes);

    // Conflicting small file renamed conflict-safely without touching existing user file
    const conflictMat = afterAuto.materialization?.["renders/conflict.mp4"];
    assert.equal(conflictMat?.state, "materialized");
    assert.equal(conflictMat?.conflictRenamed, true);
    const conflictPath = conflictMat?.localPath;
    assert.ok(conflictPath);
    assert.equal(conflictPath, "renders/conflict-remote-cd34ef56.mp4");
    assert.deepEqual(await readFile(join(cwd, "renders/conflict.mp4")), existingUserBytes);
    assert.deepEqual(await readFile(join(cwd, conflictPath)), smallConflictBytes);

    // Heavy output stays remote_only with poster persisted
    assert.deepEqual(afterAuto.materialization?.["renders/heavy.mp4"], {
      state: "remote_only",
      sha256: heavySha,
      bytes: heavyBytes.length,
    });
    const posterHandle = await assets.openPoster(cwd, heavySha, "webp");
    assert.ok(posterHandle);
    await posterHandle.handle.close();
    assert.equal(existsSync(join(cwd, "renders/heavy.mp4")), false);

    // Explicit materializeOutput fetches & writes heavy file to disk
    const materialized = await wf.materializeOutput(started.jobId, "renders/heavy.mp4");
    assert.equal(fetchCounts.get(heavySha), 1);
    assert.deepEqual(materialized.materialization?.["renders/heavy.mp4"], {
      state: "materialized",
      localPath: "renders/heavy.mp4",
      sha256: heavySha,
      bytes: heavyBytes.length,
      conflictRenamed: false,
    });
    assert.deepEqual(await readFile(join(cwd, "renders/heavy.mp4")), heavyBytes);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("HostedJobRunner service-ports allowlist, GET /api/peer-host/service-ports, and X-Pi-Hosted-Service-Ports headers", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-ports-")));
  const wsDir = join(base, "ws");
  const remoteJobsRoot = join(base, "remote-jobs");
  const remoteCasRoot = join(remoteJobsRoot, "_cas");
  await mkdir(wsDir, { recursive: true });

  const jobs = new HostedJobRunner({
    root: join(base, "toolchains"),
    policy: id => DEFAULT_POLICIES.get(id)?.jobs,
    pluginIds: () => DEFAULT_POLICIES.keys(),
  });
  const [studioOrigin] = jobs.frameOrigins(VIDEO, ["studio"]);
  assert.ok(studioOrigin);
  const studioPort = Number(new URL(studioOrigin).port);
  assert.ok(studioPort >= 1 && studioPort < 65535);

  // HostedJobRunner exposes allowlisted ports + companion port
  const allowlisted = jobs.allowlistedServicePorts();
  assert.deepEqual(allowlisted, [
    { pluginId: VIDEO, service: "studio", port: studioPort, companionPort: studioPort + 1 },
  ]);
  assert.deepEqual(jobs.servicePortsForPlugin(VIDEO), [
    { port: studioPort, companionPort: studioPort + 1 },
  ]);
  assert.deepEqual(jobs.servicePortsForPlugin("@chengzhiyi/pi-docs"), []);

  const assets = new WorkspaceAssetService({ remoteCasRoot });
  const wf = new WorkflowJobService({
    assets,
    remoteJobsRoot,
    isAllowedAction: () => true,
    invokePluginAction: async (_pluginId, scope) => {
      await writeFile(join(scope.cwd, "result.txt"), "ok");
      return { outputPaths: ["result.txt"] };
    },
  });

  const integration = new HostedPluginIntegration({
    root: join(base, "hosted"),
    hostVersion: "0.1.70",
    workerEntry: join(base, "unused.mjs"),
    ownerId: "owner-ports",
    catalog: [],
    policies: DEFAULT_POLICIES,
    resolveSession: () => null,
    scheduledScope: () => null, // Explicitly verify zero scheduledScope dependency over HTTP!
    capabilities: {
      secrets: { get: async () => null, has: async () => false, set: async () => {}, delete: async () => {} } as never,
      jobs,
      assets,
      workflowJobs: wf,
    },
  });

  const bridge = await startBridge({
    ...minimalCapabilities,
    snapshot: () => minimalSession(wsDir),
    send() {},
    abort() {},
    async newSession() {},
    hosted: {
      ...integration.handlers,
      asset: async path => {
        if (path.includes("with-service")) {
          return {
            bytes: Buffer.from("<html>studio</html>"),
            mime: "text/html",
            servicePorts: jobs.servicePortsForPlugin(VIDEO),
          };
        }
        if (path.includes("no-service")) {
          return {
            bytes: Buffer.from("<html>plain</html>"),
            mime: "text/html",
          };
        }
        return null;
      },
      action: async input => ({ ok: true, pluginId: input.pluginId }),
    },
  }, webRoot);

  try {
    const url = new URL(bridge.url);
    const auth = { Authorization: `Bearer ${url.hash.slice(1)}` };
    const sameOriginJson = { ...auth, Origin: url.origin, "Content-Type": "application/json" };

    // 1. GET /api/peer-host/service-ports requires Bearer auth and returns allowlisted ports
    assert.equal((await fetch(`${url.origin}/api/peer-host/service-ports`)).status, 401);
    const portsRes = await fetch(`${url.origin}/api/peer-host/service-ports`, { headers: auth });
    assert.equal(portsRes.status, 200);
    assert.deepEqual(await portsRes.json(), {
      ports: [{ pluginId: VIDEO, service: "studio", port: studioPort, companionPort: studioPort + 1 }],
    });

    // 2. /hosted-plugins/* emits X-Pi-Hosted-Service-Ports only when servicePorts are present
    const assetWith = await fetch(`${url.origin}/hosted-plugins/with-service/frame.html`);
    assert.equal(assetWith.status, 200);
    assert.equal(assetWith.headers.get("x-pi-hosted-service-ports"), `${studioPort}:${studioPort + 1}`);

    const assetWithout = await fetch(`${url.origin}/hosted-plugins/no-service/frame.html`);
    assert.equal(assetWithout.status, 200);
    assert.equal(assetWithout.headers.get("x-pi-hosted-service-ports"), null);

    // 3. POST /api/hosted-plugins/action emits X-Pi-Hosted-Service-Ports for plugins with active services
    const actionWith = await fetch(`${url.origin}/api/hosted-plugins/action`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({
        sessionId: "session-a",
        pluginId: VIDEO,
        generation: 1,
        action: "studio",
        input: {},
      }),
    });
    assert.equal(actionWith.status, 200);
    assert.equal(actionWith.headers.get("x-pi-hosted-service-ports"), `${studioPort}:${studioPort + 1}`);

    const actionWithout = await fetch(`${url.origin}/api/hosted-plugins/action`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({
        sessionId: "session-a",
        pluginId: "@chengzhiyi/pi-docs",
        generation: 1,
        action: "list",
        input: {},
      }),
    });
    assert.equal(actionWithout.status, 200);
    assert.equal(actionWithout.headers.get("x-pi-hosted-service-ports"), null);

    // 4. Remote workflow-jobs HTTP routes work end-to-end with ZERO scheduledScope and ZERO sessionId
    const dispatchRes = await fetch(`${url.origin}/api/workflow-jobs/dispatch`, {
      method: "POST",
      headers: sameOriginJson,
      body: JSON.stringify({
        pluginId: VIDEO,
        action: "render",
        params: {},
        inputs: [],
        targetNode: "local",
      }),
    });
    assert.equal(dispatchRes.status, 200);
    const dispatched = await dispatchRes.json() as WorkflowJobView;
    assert.ok(dispatched.jobId.startsWith("wfjob_"));

    const finalView = await waitFor(async () => {
      const r = await fetch(`${url.origin}/api/workflow-jobs/${encodeURIComponent(dispatched.jobId)}`, { headers: auth });
      assert.equal(r.status, 200);
      return await r.json() as WorkflowJobView;
    }, v => v.state === "done");
    assert.equal(finalView.outputAssets?.[0]?.path, "result.txt");
  } finally {
    await bridge.close();
    await integration.shutdown();
    await jobs.dispose();
    await rm(base, { recursive: true, force: true });
  }
});

test("WorkflowJobService preserves materializing state during concurrent status polls and avoids repeat manifest writes", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-mat-poll-")));
  try {
    const heavyBytes = Buffer.from("H".repeat(2048));
    const heavySha = sha256Hex(heavyBytes);
    const posterB64 = Buffer.from("RIFFxxxxWEBPVP8 ").toString("base64");

    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>(resolve => { fetchStartedResolve = resolve; });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>(resolve => { releaseFetch = resolve; });

    const peerAdapter: PeerAdapterContract = {
      async isConfigured() { return true; },
      async listPeers() { return []; },
      async resolveRemoteOpen() { throw new Error("unused"); },
      async fetchBlob() {
        fetchStartedResolve();
        await fetchGate;
        return { bytes: new Uint8Array(heavyBytes) };
      },
      async dispatchJob(input) {
        return {
          jobId: "wfjob_heavy_poll_1",
          pluginId: input.pluginId,
          action: input.action,
          targetNode: input.peerId,
          state: "done",
          progress: "Done",
          progressPercent: 100,
          startedAt: Date.now(),
          endedAt: Date.now(),
          outputAssets: [
            { path: "renders/heavy.mp4", sha256: heavySha, bytes: heavyBytes.length },
          ],
          posters: [
            { path: "renders/heavy.mp4", sha256: heavySha, mime: "image/webp", dataBase64: posterB64, width: 640, height: 360 },
          ],
        };
      },
      async jobStatus() { throw new Error("unused"); },
      async cancelJob() { throw new Error("unused"); },
    };

    const assets = new WorkspaceAssetService({ peerAdapter });
    let upsertCalls = 0;
    let posterCalls = 0;
    const origUpsert = assets.upsertRemoteAsset.bind(assets);
    const origPoster = assets.reportPoster.bind(assets);
    assets.upsertRemoteAsset = async (...args) => {
      upsertCalls += 1;
      return origUpsert(...args);
    };
    assets.reportPoster = async (...args) => {
      posterCalls += 1;
      return origPoster(...args);
    };

    const wf = new WorkflowJobService({
      assets,
      peerAdapter,
      heavyAssetThresholdBytes: 512,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
    });

    const scope = { cwd, workspaceId: "ws-heavy-poll", sessionId: "s-1" };
    const started = await wf.dispatch(scope, "@example/caller", {
      pluginId: VIDEO,
      action: "render",
      targetNode: "peer-gpu",
      inputs: [],
    });
    assert.equal(started.materialization?.["renders/heavy.mp4"]?.state, "remote_only");
    assert.equal(upsertCalls, 1);
    assert.equal(posterCalls, 1);

    // Repeated polls on finished remote_only job must NOT rewrite manifest via upsertRemoteAsset/reportPoster
    await wf.status(scope, started.jobId);
    await wf.statusById(started.jobId);
    assert.equal(upsertCalls, 1, "repeated status polls must not re-run upsertRemoteAsset");
    assert.equal(posterCalls, 1, "repeated status polls must not re-run reportPoster");

    // Start manual materializeOutput and poll status() / statusById() while fetchBlob is in-flight
    const matPromise = wf.materializeOutput(started.jobId, "renders/heavy.mp4");
    await fetchStarted;

    const midPoll1 = await wf.status(scope, started.jobId);
    const midPoll2 = await wf.statusById(started.jobId);
    assert.equal(midPoll1.materialization?.["renders/heavy.mp4"]?.state, "materializing", "concurrent status() must preserve materializing state");
    assert.equal(midPoll2.materialization?.["renders/heavy.mp4"]?.state, "materializing", "concurrent statusById() must preserve materializing state");
    assert.equal(upsertCalls, 1, "concurrent status() during materializing must not call upsertRemoteAsset");
    assert.equal(posterCalls, 1, "concurrent status() during materializing must not call reportPoster");

    // Release fetch and verify final materialized state + poster re-attachment
    releaseFetch();
    const matDone = await matPromise;
    assert.equal(matDone.materialization?.["renders/heavy.mp4"]?.state, "materialized");
    assert.equal(matDone.materialization?.["renders/heavy.mp4"]?.localPath, "renders/heavy.mp4");
    assert.equal(posterCalls, 2, "materializeOutput re-attaches poster onto newly materialized localPath");

    // Subsequent polls stay materialized without re-running reportPoster
    await wf.status(scope, started.jobId);
    assert.equal(posterCalls, 2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkflowJobService.runLocal does not overwrite cancelled state when cancel() arrives during output hashing", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-cancel-hash-")));
  let hashingEntered = false;
  let releaseHashing: (() => void) | undefined;
  let hashingFinishedResolve!: () => void;
  const hashingFinished = new Promise<void>(resolve => { hashingFinishedResolve = resolve; });
  try {
    await mkdir(join(cwd, "exports"), { recursive: true });
    const assets = new WorkspaceAssetService();

    let hashingStartedResolve!: () => void;
    const hashingStarted = new Promise<void>(resolve => { hashingStartedResolve = resolve; });
    const hashingGate = new Promise<void>(resolve => { releaseHashing = resolve; });

    const origRecord = assets.recordFileChange.bind(assets);
    assets.recordFileChange = async (...args) => {
      hashingEntered = true;
      hashingStartedResolve();
      try {
        await hashingGate;
        return await origRecord(...args);
      } finally {
        hashingFinishedResolve();
      }
    };

    const wf = new WorkflowJobService({
      assets,
      isAllowedAction: () => true,
      invokePluginAction: async (_pluginId, scope) => {
        await writeFile(join(scope.cwd, "exports/out.mp4"), Buffer.from("rendered-output"));
        return { outputPaths: ["exports/out.mp4"] };
      },
    });

    const scope = { cwd, workspaceId: "ws-cancel-hash", sessionId: "s-1" };
    const started = await wf.dispatch(scope, "@example/caller", {
      pluginId: VIDEO,
      action: "render",
      inputs: [],
      targetNode: "local",
    });

    // Wait until plugin action returned and runLocal is awaiting recordFileChange
    await hashingStarted;
    const cancelled = await wf.cancel(scope, started.jobId);
    assert.equal(cancelled.state, "cancelled");

    // Let recordFileChange finish completely and flush runLocal's post-hashing continuation
    releaseHashing?.();
    await hashingFinished;
    await new Promise<void>(r => setImmediate(r));

    const after = await wf.status(scope, started.jobId);
    assert.equal(after.state, "cancelled", "cancel() during output hashing must not be overwritten to done");
  } finally {
    releaseHashing?.();
    if (hashingEntered) await hashingFinished;
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});

test("WorkflowJobService.pushMissingInputs chunks >1024 unique hashes across multiple checkBlobs calls", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-wf-chunk-")));
  try {
    await mkdir(join(cwd, "inputs"), { recursive: true });
    const missingBytes = Buffer.from("missing-input-in-second-batch");
    const missingSha = sha256Hex(missingBytes);
    await writeFile(join(cwd, "inputs/tail.bin"), missingBytes);

    const inputs = Array.from({ length: 1029 }, (_, idx) => ({
      path: `inputs/item-${idx}.bin`,
      sha256: sha256Hex(`cached-item-${idx}`),
    }));
    inputs.push({ path: "inputs/tail.bin", sha256: missingSha });

    const batchSizes: number[] = [];
    const pushedHashes: string[] = [];
    const peerAdapter: PeerAdapterContract = {
      async isConfigured() { return true; },
      async listPeers() { return []; },
      async fetchBlob() { throw new Error("unused"); },
      async resolveRemoteOpen() { throw new Error("unused"); },
      async checkBlobs(_peerId, sha256s) {
        assert.ok(sha256s.length <= 1024, `checkBlobs batch exceeded 1024 (${sha256s.length})`);
        batchSizes.push(sha256s.length);
        return { missing: sha256s.filter(h => h === missingSha) };
      },
      async pushBlob({ sha256, bytes }) {
        pushedHashes.push(sha256);
        return { ok: true, sha256, bytes: bytes.byteLength };
      },
      async dispatchJob(input) {
        return {
          jobId: "wfjob_chunked_1",
          pluginId: input.pluginId,
          action: input.action,
          targetNode: input.peerId,
          state: "running",
          progress: "Running",
          startedAt: Date.now(),
          endedAt: null,
        };
      },
      async jobStatus() { throw new Error("unused"); },
      async cancelJob() { throw new Error("unused"); },
    };

    const wf = new WorkflowJobService({
      assets: new WorkspaceAssetService(),
      peerAdapter,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
    });

    await wf.dispatch({ cwd, workspaceId: "ws-chunk", sessionId: "s-1" }, "@example/caller", {
      pluginId: VIDEO,
      action: "render",
      targetNode: "peer-gpu",
      inputs,
    });

    assert.deepEqual(batchSizes, [1024, 6]);
    assert.deepEqual(pushedHashes, [missingSha]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
