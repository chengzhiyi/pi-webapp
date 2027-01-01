import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkflowJobService } from "../../src/server/assets/workflow-job-service.ts";
import { WorkspaceAssetService } from "../../src/server/assets/workspace-asset-service.ts";
import { CapabilityBroker } from "../../src/server/plugins/hosted/capabilities/broker.ts";
import { DEFAULT_POLICIES } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

test("WorkflowJobService dispatches reviewed local plugin action, re-indexes outputs, and supports cancel", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-wfjob-"));
  try {
    await mkdir(join(cwd, "renders/ep01"), { recursive: true });
    const assets = new WorkspaceAssetService();
    let invokedWith: unknown = null;

    const wfJobs = new WorkflowJobService({
      assets,
      isAllowedAction: (pluginId, action) => pluginId === "@example/renderer" && (action === "render_scene" || action === "slow_render"),
      invokePluginAction: async (pluginId, scope, action, params, signal) => {
        invokedWith = { pluginId, action, params };
        if (action === "slow_render") {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 5000);
            signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
          });
          return {};
        }
        const outPath = "renders/ep01/scene-main.mp4";
        await writeFile(join(scope.cwd, outPath), Buffer.from("mp4-rendered-bytes"));
        return { outputPaths: [outPath], ok: true };
      },
    });

    const scope = { cwd, workspaceId: "ws-wf", sessionId: "s-1" };
    const started = await wfJobs.dispatch(scope, "@example/canvas", {
      pluginId: "@example/renderer",
      action: "render_scene",
      params: { fps: 30 },
      inputs: [{ path: "episodes/ep01/main.pi3d", sha256: "a".repeat(64) }],
      targetNode: "local",
    });
    assert.ok(started.jobId.startsWith("wfjob_"));
    assert.equal(started.targetNode, "local");

    // Wait for completion
    let view = started;
    for (let i = 0; i < 30 && (view.state === "queued" || view.state === "running"); i++) {
      await new Promise(r => setTimeout(r, 20));
      view = await wfJobs.status(scope, started.jobId);
    }
    assert.equal(view.state, "done");
    assert.deepEqual(invokedWith, { pluginId: "@example/renderer", action: "render_scene", params: { fps: 30 } });
    assert.equal(view.outputAssets?.length, 1);
    assert.equal(view.outputAssets?.[0]?.path, "renders/ep01/scene-main.mp4");
    assert.equal(view.outputAssets?.[0]?.sha256, sha256Hex("mp4-rendered-bytes"));

    // Indexed into WorkspaceAssetService automatically
    const indexed = await assets.stat(cwd, "ws-wf", { path: "renders/ep01/scene-main.mp4" });
    assert.equal(indexed?.sha256, sha256Hex("mp4-rendered-bytes"));

    // Unreviewed action is rejected
    await assert.rejects(
      () => wfJobs.dispatch(scope, "@example/canvas", { pluginId: "@example/renderer", action: "rm_rf", params: {}, inputs: [] }),
      { code: "action_denied" },
    );

    // Cancellation works cleanly
    const slow = await wfJobs.dispatch(scope, "@example/canvas", {
      pluginId: "@example/renderer",
      action: "slow_render",
      params: {},
      inputs: [],
    });
    const cancelled = await wfJobs.cancel(scope, slow.jobId);
    assert.equal(cancelled.state, "cancelled");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("CapabilityBroker routes wfjob_* to WorkflowJobService without colliding with toolchain jobs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-wfjob-broker-"));
  try {
    const assets = new WorkspaceAssetService();
    const wfJobs = new WorkflowJobService({
      assets,
      isAllowedAction: () => true,
      invokePluginAction: async () => ({ ok: true }),
    });
    let toolchainCalled = false;
    const fakeToolchainJobs = {
      handles: (m: string) => ["jobs.start", "jobs.status", "jobs.cancel", "jobs.list"].includes(m),
      call: async (_p: string, _s: unknown, method: string) => {
        toolchainCalled = true;
        return { jobId: "tc-1", command: method, state: "done" };
      },
    } as never;

    const secrets = { get: async () => null, has: async () => false, set: async () => {}, delete: async () => {} };
    const broker = new CapabilityBroker({ secrets, assets, workflowJobs: wfJobs, jobs: fakeToolchainJobs });
    const inv = { requestId: "r1", generation: 1, scope: { cwd, workspaceId: "ws-1", sessionId: "s-1" }, kind: "action" as const, action: "x", input: {} };

    // Plugin without workflow.jobs denied
    await assert.rejects(
      () => broker.call("@example/canvas", { capabilities: ["state"] }, inv, "jobs.dispatch", { pluginId: "@example/r", action: "run", inputs: [] }),
      { code: "capability_denied" },
    );

    // Plugin with workflow.jobs dispatches & polls wfjob_*
    const dispatched = await broker.call("@example/canvas", { capabilities: ["workflow.jobs"] }, inv, "jobs.dispatch", {
      pluginId: "@example/r",
      action: "run",
      inputs: [],
    }) as { jobId: string };
    assert.ok(dispatched.jobId.startsWith("wfjob_"));
    const status = await broker.call("@example/canvas", { capabilities: ["workflow.jobs"] }, inv, "jobs.status", { jobId: dispatched.jobId }) as { jobId: string };
    assert.equal(status.jobId, dispatched.jobId);
    assert.equal(toolchainCalled, false);

    // Non-wfjob_* ID still routes to HostedJobRunner (toolchain jobs)
    await broker.call("@example/video", { capabilities: ["jobs"] }, inv, "jobs.status", { jobId: "tc-1" });
    assert.equal(toolchainCalled, true);

    // peers.list returns local node by default
    const peersRes = await broker.call("@example/canvas", { capabilities: ["workflow.jobs"] }, inv, "peers.list", {}) as { peers: Array<{ nodeId: string; local?: boolean }> };
    assert.equal(peersRes.peers.length, 1);
    assert.equal(peersRes.peers[0]?.nodeId, "local");
    assert.equal(peersRes.peers[0]?.local, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("official-plugins.json excludes unpublished canvas and grants docs workspace actions", () => {
  assert.equal(DEFAULT_POLICIES.get("@chengzhiyi/pi-canvas"), undefined);
  const docsPolicy = DEFAULT_POLICIES.get("@chengzhiyi/pi-docs");
  assert.ok(docsPolicy);
  for (const action of ["delete", "reload_disk", "save", "open", "sync"]) {
    assert.ok(docsPolicy.actions.includes(action), `expected docs policy to allow ${action}`);
  }
});
