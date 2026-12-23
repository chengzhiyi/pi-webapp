import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm, writeFile, symlink, link, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireStorageOwnership, OWNERSHIP_MARKER, withStorageLock } from "../../src/server/plugins/hosted/state/storage.ts";
import { HostedPluginManager } from "../../src/server/plugins/hosted/lifecycle/manager.ts";
import { OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";

async function holder(root: string, name: string) {
  const child = fork(new URL("../helpers/hosted-ownership-holder.ts", import.meta.url), [root, name], {
    execArgv: ["--experimental-strip-types"], silent: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  child.stderr?.resume(); child.stdout?.resume();
  const closed = once(child, "close");
  const [message] = await Promise.race([once(child, "message"), closed.then(() => { throw new Error("holder exited before reply"); })]);
  return { child, message, closed };
}

for (const name of ["runtime", "transaction"] as const) for (const signal of ["SIGTERM", "SIGKILL"] as const) {
  test(`${name} kernel custody survives ${signal} without reclaiming paths or application data`, { timeout: 15000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "hosted-ownership-"));
    const owner = await holder(root, name);
    try {
      assert.equal(owner.message.owned, true);
      const code = name === "runtime" ? "runtime_owned" : "storage_busy";
      const marker = join(root, `${name}.lock`), bytes = await readFile(marker);
      assert.equal(bytes.toString(), OWNERSHIP_MARKER);
      await writeFile(join(root, "active.json"), '{"generation":7,"revision":42}');
      await writeFile(join(root, "transition.json"), '{"uncertain":"must remain"}');
      await assert.rejects(acquireStorageOwnership(root, name, 20), { code });
      const other = await holder(root, name);
      assert.equal(other.message.code, code); await other.closed;
      owner.child.kill(signal); await owner.closed;
      const release = await acquireStorageOwnership(root, name);
      try {
        await assert.rejects(acquireStorageOwnership(root, name), { code });
        assert.deepEqual(await readFile(marker), bytes, "the abandoned fence is reused without removal/replacement");
        assert.equal(await readFile(join(root, "active.json"), "utf8"), '{"generation":7,"revision":42}');
        assert.equal(await readFile(join(root, "transition.json"), "utf8"), '{"uncertain":"must remain"}');
      } finally { await release(); await release(); }
      const next = await holder(root, name); assert.equal(next.message.owned, true);
      next.child.send("release"); await next.closed;
    } finally { owner.child.kill("SIGKILL"); await owner.closed; await rm(root, { recursive: true, force: true }); }
  });
}

test("legacy PID locks (dead or live), unknown and partially written markers are not migrated online", async () => {
  const root = await mkdtemp(join(tmpdir(), "hosted-legacy-ownership-"));
  try {
    for (const name of ["runtime", "transaction"] as const) for (const bytes of [JSON.stringify({ pid: process.pid }), '{"pid":2147483647}', "{", "", '{"version":3}']) {
      const path = join(root, `${name}.lock`); await writeFile(path, bytes);
      await assert.rejects(acquireStorageOwnership(root, name), { code: name === "runtime" ? "runtime_owned" : "storage_busy" });
      assert.equal(await readFile(path, "utf8"), bytes);
      assert.equal((await readFile(join(root, `${name}.ownership.sqlite`))).length, 0, "mutex database contains no application state");
      await rm(path);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("transaction contenders yield without native same-process retry storms or lost commits", { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-transaction-custody-"));
  const exec = DatabaseSync.prototype.exec;
  let attempts = 0;
  const mock = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "BEGIN EXCLUSIVE") attempts++;
    return exec.call(this, sql);
  });
  try {
    let count = 0;
    // Stress capacity is not a wall-clock certification under an overloaded
    // test runner. Count native attempts to catch retry storms deterministically;
    // test bounded local timeout separately below. Production remains at 2s.
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => withStorageLock(root, async () => {
      const before = count; await new Promise(resolve => setTimeout(resolve, 2)); count = before + 1;
    }, 10000)));
    for (const result of results) assert.equal(result.status, "fulfilled", result.status === "rejected" ? String(result.reason) : undefined);
    assert.equal(count, 30);
    assert.equal(attempts, 30, "local waiters must yield without issuing synchronous native lock retries");
    await assert.rejects(withStorageLock(root, async () => { throw new Error("operation failed"); }), /operation failed/);
    await withStorageLock(root, async () => {});
    const release = await acquireStorageOwnership(root, "transaction");
    try {
      const before = attempts;
      await assert.rejects(withStorageLock(root, async () => assert.fail("must not enter"), 20), { code: "storage_busy" });
      assert.equal(attempts, before, "a timed-out local waiter must not attempt native custody");
      const other = await holder(root, "transaction");
      assert.equal(other.message.code, "storage_busy", "a timed-out waiter must not release the owner's kernel custody");
      await other.closed;
    } finally { await release(); }
    await withStorageLock(root, async () => {});
  } finally { mock.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("a contender waits for kernel custody before reading a partially initialized marker", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-marker-initialization-"));
  const file = await open(join(root, "probe"), "w"), prototype = Object.getPrototypeOf(file), write = prototype.writeFile;
  await file.close();
  let entered!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
  let pause = true;
  const mock = t.mock.method(prototype, "writeFile", async function (this: unknown, ...args: unknown[]) {
    if (pause && args[0] === OWNERSHIP_MARKER) { pause = false; entered(); await gate; }
    return write.apply(this, args);
  });
  let first: Promise<void> | undefined, second: Promise<void> | undefined;
  try {
    first = withStorageLock(root, async () => {});
    await started;
    assert.equal((await readFile(join(root, "transaction.lock"))).length, 0);
    second = withStorageLock(root, async () => {});
    resume(); await Promise.all([first, second]);
    const owner = await acquireStorageOwnership(root, "runtime");
    try {
      await assert.rejects(acquireStorageOwnership(root, "runtime"), { code: "runtime_owned" });
      const other = await holder(root, "runtime");
      assert.equal(other.message.code, "runtime_owned", "closing a contended same-process connection must not release the live owner's OS lock");
      await other.closed;
      await assert.rejects(open(join(root, "runtime.lock"), "wx"), { code: "EEXIST" }, "legacy hosts are fenced while custody is live");
    } finally { await owner(); }
    await assert.rejects(readFile(join(root, "runtime.lock")), { code: "ENOENT" }, "normal release preserves old-host interoperability");
  } finally { resume(); await Promise.allSettled([first, second]); mock.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("ownership databases reject symlinks and multiple hard links without following them", async () => {
  const root = await mkdtemp(join(tmpdir(), "hosted-unsafe-custody-"));
  try {
    const target = join(root, "outside"), path = join(root, "runtime.ownership.sqlite");
    await writeFile(target, "retained");
    await symlink(target, path);
    await assert.rejects(acquireStorageOwnership(root, "runtime"), { code: "invalid_storage" });
    await rm(path); await link(target, path);
    await assert.rejects(acquireStorageOwnership(root, "runtime"), { code: "invalid_storage" });
    assert.equal(await readFile(target, "utf8"), "retained");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("same-process withStorageLock queues fairly past 2s without false storage_busy while preserving cross-process protection", { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "hosted-local-fifo-"));
  try {
    const order: number[] = [];
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => { enteredFirst = resolve; });

    // Hold the lock for 2200ms (> default 2000ms cross-process timeout) inside the SAME process.
    const first = withStorageLock(root, async () => {
      order.push(0);
      enteredFirst();
      await new Promise(resolve => setTimeout(resolve, 2200));
    });
    await firstEntered;

    // Concurrent same-process callers using default timeout must wait in FIFO order and succeed.
    const waiters = [1, 2, 3, 4].map(id => withStorageLock(root, async () => {
      order.push(id);
      return id;
    }));
    const values = await Promise.all([first, ...waiters]);
    assert.deepEqual(values.slice(1), [1, 2, 3, 4]);
    assert.deepEqual(order, [0, 1, 2, 3, 4], "same-process waiters must execute in strict FIFO order");

    // Cross-process contention must STILL fail promptly with storage_busy for all concurrent local callers.
    const external = await holder(root, "transaction");
    try {
      assert.equal(external.message.owned, true);
      const started = Date.now();
      const results = await Promise.allSettled([
        withStorageLock(root, async () => assert.fail("must not enter while external host owns lock")),
        withStorageLock(root, async () => assert.fail("must not enter while external host owns lock")),
        withStorageLock(root, async () => assert.fail("must not enter while external host owns lock")),
      ]);
      const elapsed = Date.now() - started;
      for (const r of results) {
        assert.equal(r.status, "rejected");
        assert.equal((r.reason as { code?: string }).code, "storage_busy");
      }
      assert.ok(elapsed < 4500, `concurrent local waiters under external contention should share timeout window, took ${elapsed}ms`);
    } finally {
      external.child.kill("SIGKILL");
      await external.closed;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("single-host high-concurrency manager.inventory() never returns storage_busy during long package lock or lifecycle writes", { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "hosted-inventory-concurrency-"));
  const { build } = await import("esbuild");
  const { integrationFixture, hostedId } = await import("../helpers/hosted-integration-fixture.ts");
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
