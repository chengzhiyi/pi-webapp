import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { withStorageLock } from "../../src/server/plugins/hosted/state/storage.ts";
import { HostedPluginManager } from "../../src/server/plugins/hosted/lifecycle/manager.ts";
import { OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { integrationFixture, hostedId } from "../helpers/hosted-integration-fixture.ts";

test("single-host high-concurrency manager.inventory() never returns storage_busy during long package lock or lifecycle writes", { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "hosted-inventory-concurrency-"));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  const pkgFixture = integrationFixture("0.1.0");
  const manager = new HostedPluginManager({
    root,
    hostVersion: "0.1.29",
    workerEntry,
    catalog: OFFICIAL_PLUGINS,
    fetch: (async (url: string | URL | Request) =>
      String(url).endsWith(".tgz")
        ? new Response(new Uint8Array(pkgFixture.bytes))
        : new Response(JSON.stringify({ versions: { "0.1.0": pkgFixture.release } }))
    ) as typeof fetch,
    hooks: () => ({ canSwitch: () => true, freeze: async () => {}, resume: async () => {}, committed: async () => {} }),
  });

  try {
    await manager.start();
    let stopPolling = false;
    let pollCount = 0;
    const pollErrors: unknown[] = [];
    const pollers = Array.from({ length: 4 }, () => (async () => {
      while (!stopPolling) {
        try {
          const snap = await manager.inventory();
          assert.ok(Array.isArray(snap.plugins) && snap.plugins.length > 0);
          pollCount++;
        } catch (error) {
          pollErrors.push(error);
        }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
    })());

    try {
      // 1. Hold packages storage lock > 2s (simulating heavy archive extraction/hashing).
      let lockHeld!: () => void;
      const held = new Promise<void>(resolve => { lockHeld = resolve; });
      const longWrite = withStorageLock(manager.installer.root, async () => {
        lockHeld();
        await new Promise(resolve => setTimeout(resolve, 2200));
      });
      await held;
      const readsDuringLockBefore = pollCount;
      await longWrite;
      assert.ok(pollCount > readsDuringLockBefore + 5, "read-only inventory() must keep serving without blocking on packages write lock");

      // 2. Run real install -> enable -> disable lifecycle while concurrent inventory() pollers hammer the manager.
      await manager.manage(hostedId, "install");
      await manager.manage(hostedId, "enable");
      await manager.manage(hostedId, "disable");
    } finally {
      stopPolling = true;
      await Promise.all(pollers);
    }

    assert.deepEqual(pollErrors, [], `single-host inventory() must never fail with storage_busy: ${pollErrors.map(String).join("; ")}`);
    assert.ok(pollCount >= 20, `expected high-concurrency read polls to complete, got ${pollCount}`);
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
