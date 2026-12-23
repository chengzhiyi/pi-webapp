import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PeerAdapterContract, WorkflowJobView } from "../../src/contracts/workspace-assets.ts";
import { WorkflowJobService } from "../../src/server/assets/workflow-job-service.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

test("WorkflowJobService preserves remote native jobId when calling peerAdapter.jobStatus and cancelJob", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-wfjob-remote-id-"));
  try {
    const seenStatusIds: string[] = [];
    const seenCancelIds: string[] = [];
    const remoteNativeId = "remote_native_999";

    const fakePeerAdapter: PeerAdapterContract = {
      async isConfigured() { return true; },
      async listPeers() { return []; },
      async fetchBlob() { return { bytes: new Uint8Array() }; },
      async resolveRemoteOpen() { return { url: "http://127.0.0.1:1" }; },
      async dispatchJob(input) {
        return {
          jobId: remoteNativeId,
          pluginId: input.pluginId,
          action: input.action,
          targetNode: input.peerId,
          state: "running",
          progress: "0%",
          startedAt: Date.now(),
          endedAt: null,
        };
      },
      async jobStatus(peerId, jobId) {
        seenStatusIds.push(jobId);
        return {
          jobId,
          pluginId: "@chengzhiyi/pi-3d",
          action: "render",
          targetNode: peerId,
          state: "running",
          progress: "50%",
          startedAt: Date.now(),
          endedAt: null,
        };
      },
      async cancelJob(peerId, jobId) {
        seenCancelIds.push(jobId);
        return {
          jobId,
          pluginId: "@chengzhiyi/pi-3d",
          action: "render",
          targetNode: peerId,
          state: "cancelled",
          progress: "Cancelled",
          startedAt: Date.now(),
          endedAt: Date.now(),
        };
      },
    };

    const assets = new WorkspaceAssetService();
    const wf = new WorkflowJobService({
      assets,
      peerAdapter: fakePeerAdapter,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
    });

    const scope = { cwd, workspaceId: "ws-1", sessionId: "s-1" };
    const dispatched = await wf.dispatch(scope, "@chengzhiyi/pi-canvas", {
      pluginId: "@chengzhiyi/pi-3d",
      action: "render",
      targetNode: "peer-gpu-1",
      params: {},
      inputs: [],
    });
    assert.equal(dispatched.jobId, `wfjob_${remoteNativeId}`);

    const status = await wf.status(scope, dispatched.jobId);
    assert.equal(status.jobId, `wfjob_${remoteNativeId}`);
    assert.deepEqual(seenStatusIds, [remoteNativeId]);

    const cancelled = await wf.cancel(scope, dispatched.jobId);
    assert.equal(cancelled.jobId, `wfjob_${remoteNativeId}`);
    assert.equal(cancelled.state, "cancelled");
    assert.deepEqual(seenCancelIds, [remoteNativeId]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkflowJobService evicts terminal remote jobs after TTL to prevent memory leaks", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-wfjob-ttl-"));
  try {
    let nextState: WorkflowJobView["state"] = "running";
    const fakePeerAdapter: PeerAdapterContract = {
      async isConfigured() { return true; },
      async listPeers() { return []; },
      async fetchBlob() { return { bytes: new Uint8Array() }; },
      async resolveRemoteOpen() { return { url: "http://127.0.0.1:1" }; },
      async dispatchJob(input) {
        return {
          jobId: `remote_${input.action}`,
          pluginId: input.pluginId,
          action: input.action,
          targetNode: input.peerId,
          state: input.action === "instant_done" ? "done" : "running",
          progress: input.action === "instant_done" ? "Done" : "Running",
          startedAt: Date.now(),
          endedAt: input.action === "instant_done" ? Date.now() : null,
        };
      },
      async jobStatus(peerId, jobId) {
        return {
          jobId,
          pluginId: "@chengzhiyi/pi-3d",
          action: "poll_done",
          targetNode: peerId,
          state: nextState,
          progress: nextState,
          startedAt: Date.now(),
          endedAt: nextState === "running" ? null : Date.now(),
        };
      },
      async cancelJob(peerId, jobId) {
        return {
          jobId,
          pluginId: "@chengzhiyi/pi-3d",
          action: "cancel_me",
          targetNode: peerId,
          state: "cancelled",
          progress: "Cancelled",
          startedAt: Date.now(),
          endedAt: Date.now(),
        };
      },
    };

    const wf = new WorkflowJobService({
      assets: new WorkspaceAssetService(),
      peerAdapter: fakePeerAdapter,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
      jobTtlMs: 30,
    });
    const scope = { cwd, workspaceId: "ws-ttl", sessionId: "s-ttl" };

    // 1. Remote job completing immediately on dispatch is evicted after TTL
    const doneOnDispatch = await wf.dispatch(scope, "@example/canvas", {
      pluginId: "@chengzhiyi/pi-3d",
      action: "instant_done",
      targetNode: "peer-1",
      inputs: [],
    });

    // 2. Remote job transitioning to done on status() is evicted after TTL
    const pollJob = await wf.dispatch(scope, "@example/canvas", {
      pluginId: "@chengzhiyi/pi-3d",
      action: "poll_done",
      targetNode: "peer-1",
      inputs: [],
    });
    nextState = "done";
    await wf.status(scope, pollJob.jobId);

    // 3. Remote job cancelled via cancel() is evicted after TTL
    const cancelJob = await wf.dispatch(scope, "@example/canvas", {
      pluginId: "@chengzhiyi/pi-3d",
      action: "cancel_me",
      targetNode: "peer-1",
      inputs: [],
    });
    await wf.cancel(scope, cancelJob.jobId);

    // 4. Still-running remote job is NOT evicted
    const runningJob = await wf.dispatch(scope, "@example/canvas", {
      pluginId: "@chengzhiyi/pi-3d",
      action: "stay_running",
      targetNode: "peer-1",
      inputs: [],
    });
    nextState = "running";

    await new Promise(r => setTimeout(r, 70));

    await assert.rejects(() => wf.status(scope, doneOnDispatch.jobId), { code: "not_found" });
    await assert.rejects(() => wf.status(scope, pollJob.jobId), { code: "not_found" });
    await assert.rejects(() => wf.status(scope, cancelJob.jobId), { code: "not_found" });
    const stillRunning = await wf.status(scope, runningJob.jobId);
    assert.equal(stillRunning.state, "running");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("WorkflowJobService.ingestRemoteCompletion infers MIME types and categories from output file extensions", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-wfjob-mime-"));
  try {
    const cases: Array<{ path: string; mime: string; category: string }> = [
      { path: "renders/out.mp4", mime: "video/mp4", category: "video" },
      { path: "renders/out.webm", mime: "video/webm", category: "video" },
      { path: "images/frame.png", mime: "image/png", category: "image" },
      { path: "images/photo.jpg", mime: "image/jpeg", category: "image" },
      { path: "images/photo2.jpeg", mime: "image/jpeg", category: "image" },
      { path: "images/thumb.webp", mime: "image/webp", category: "image" },
      { path: "images/anim.gif", mime: "image/gif", category: "image" },
      { path: "images/logo.svg", mime: "image/svg+xml", category: "image" },
      { path: "audio/voice.wav", mime: "audio/wav", category: "audio" },
      { path: "audio/bgm.mp3", mime: "audio/mpeg", category: "audio" },
      { path: "docs/notes.md", mime: "text/markdown; charset=utf-8", category: "document" },
      { path: "data/meta.json", mime: "application/json", category: "asset" },
      { path: "docs/log.txt", mime: "text/plain; charset=utf-8", category: "document" },
      { path: "raw/blob.bin", mime: "application/octet-stream", category: "asset" },
    ];

    const fakePeerAdapter: PeerAdapterContract = {
      async isConfigured() { return true; },
      async listPeers() { return []; },
      async fetchBlob() { return { bytes: new Uint8Array() }; },
      async resolveRemoteOpen() { return { url: "http://127.0.0.1:1" }; },
      async dispatchJob(input) {
        return {
          jobId: "remote_mime_1",
          pluginId: input.pluginId,
          action: input.action,
          targetNode: input.peerId,
          state: "done",
          progress: "Done",
          startedAt: Date.now(),
          endedAt: Date.now(),
          outputAssets: cases.map((c, idx) => ({
            path: c.path,
            sha256: sha256Hex(`payload-${idx}`),
            bytes: 128 + idx,
          })),
        };
      },
      async jobStatus() { throw new Error("unused"); },
      async cancelJob() { throw new Error("unused"); },
    };

    const assets = new WorkspaceAssetService();
    const wf = new WorkflowJobService({
      assets,
      peerAdapter: fakePeerAdapter,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({}),
    });

    await wf.dispatch({ cwd, workspaceId: "ws-mime", sessionId: "s-mime" }, "@example/canvas", {
      pluginId: "@chengzhiyi/pi-video",
      action: "export",
      targetNode: "peer-1",
      inputs: [],
    });

    for (const expected of cases) {
      const entry = await assets.stat(cwd, "ws-mime", { path: expected.path });
      assert.ok(entry, `expected remote asset ${expected.path} to be indexed`);
      assert.equal(entry.mime, expected.mime, `wrong mime for ${expected.path}`);
      assert.equal(entry.category, expected.category, `wrong category for ${expected.path}`);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
