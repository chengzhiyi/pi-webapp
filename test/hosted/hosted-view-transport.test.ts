import test from "node:test";
import assert from "node:assert/strict";
import { HostedViewPoller } from "../../src/client/plugins/hosted/views/view-poller.ts";
import { hostedApi } from "../../src/server/plugins/hosted/views/routes.ts";
import type { HostedBridgeHandlers } from "../../src/server/plugins/hosted/views/routes.ts";
import { HostedViewCoordinator } from "../../src/server/plugins/hosted/views/views.ts";
import type { HostedViewInput, HostedViewReply } from "../../src/contracts/hosted-plugins.ts";
const identity = { pluginId: "plugin", sessionId: "session", generation: 1, mountId: "one" };
const scope = { ownerId: "owner", workspaceId: "workspace", sessionId: "session" };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(10);
  }
}

test("aggregate route authenticates each capability, isolates failures, never holds idle sockets or admits writes", async () => {
  const c = new HostedViewCoordinator("plugin", 1, 20_000, 50);
  const { viewToken } = await c.handle({ ...identity, operation: "register", kind: "tool" }, scope);
  const seen: Record<string, unknown>[] = [];
  const host = { views: async (input: Record<string, unknown>) => { seen.push(input); return c.handle(input as unknown as HostedViewInput, scope); } } as HostedBridgeHandlers;
  const poll = { ...identity, viewToken, operation: "poll", after: 0 };
  const before = Date.now();
  const result = await hostedApi(host, "/api/hosted-plugins/views", { operation: "pollMany", views: [poll, { ...poll, viewToken: "other-window" }] }) as any;
  assert.ok(Date.now() - before < 1000, "aggregate must not enter the 20-second waiter");
  assert.deepEqual(result.replies[0].reply.commands, []); assert.equal(result.replies[1].failure.status, 409);
  assert.ok(seen.every(x => x.immediate === true));
  await assert.rejects(hostedApi(host, "/api/hosted-plugins/views", { operation: "pollMany", views: [{ ...poll, operation: "change", dirty: false, busy: false }] }), /view polls/);
  await assert.rejects(hostedApi(host, "/api/hosted-plugins/views", { operation: "pollMany", views: Array(65).fill(poll) }), /view polls/);
  // Polling is not a flush acknowledgement and cannot reconcile dirty/unknown mounts.
  await assert.rejects(c.handle({ ...identity, viewToken, operation: "close" }, scope), /Dirty view/);
  assert.equal(c.canSwitch(), false); c.dispose();
});

test("poller batches 130 views fairly in 64-member chunks, one request at a time, with idle cadence and no empty polling", async () => {
  let active = 0, peak = 0, calls = 0; const batches: number[] = [], times: number[] = [];
  const poller = new HostedViewPoller(30, async views => {
    active++; peak = Math.max(peak, active); calls++; times.push(Date.now()); batches.push(views.length);
    await sleep(2); active--;
    return { replies: views.map(v => ({ reply: { viewToken: v.viewToken, commands: [] } })) };
  });
  const removes = Array.from({ length: 130 }, (_, i) => poller.add({ input: () => ({ ...identity, viewToken: String(i), operation: "poll", after: 0 }), accept: async () => {}, fail: assert.fail }));
  await waitUntil(() => times.length >= 4);
  removes.forEach(remove => { remove(); }); await sleep(10);
  assert.equal(peak, 1); assert.deepEqual(batches.slice(0, 3), [64, 64, 2]);
  assert.ok(times.length >= 4 && times[3]! - times[2]! >= 25, "idle gap is bounded, not a busy loop");
  const stopped = calls; await sleep(50); assert.equal(calls, stopped);
});

test("one stale capability stops only its reader; persistent network failure stops remaining readers after bounded retries", async () => {
  let calls = 0; const received: string[] = [], failed: string[] = [];
  const poller = new HostedViewPoller(5, async views => {
    if (++calls > 1) throw new Error("offline");
    return { replies: views.map(v => v.viewToken === "bad" ? { failure: { status: 409, body: { error: "stale" } } } : { reply: { viewToken: v.viewToken, commands: [] } }) };
  });
  for (const token of ["good", "bad"]) poller.add({ input: () => ({ ...identity, viewToken: token, operation: "poll", after: 0 }), accept: async () => { received.push(token); }, fail: () => { failed.push(token); } });
  await waitUntil(() => failed.length >= 2);
  assert.deepEqual(received, ["good"]); assert.deepEqual(failed, ["bad", "good"]); assert.equal(calls, 5);
  await sleep(30); assert.equal(calls, 5, "stopped readers must not keep polling");
});

test("transient transport errors recover automatically and reset the retry budget", async () => {
  let calls = 0, received = 0; const failed: unknown[] = [];
  const poller = new HostedViewPoller(5, async views => {
    calls++;
    if (calls === 1 || calls === 2) throw Object.assign(new Error("The user aborted a request."), { name: "AbortError" });
    if (calls === 4 || calls === 5) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
    return { replies: views.map(v => ({ reply: { viewToken: v.viewToken, commands: [] } })) };
  });
  const remove = poller.add({
    input: () => ({ ...identity, viewToken: "token", operation: "poll", after: 0 }),
    accept: async () => { received++; },
    fail: error => { failed.push(error); },
  });
  await waitUntil(() => received >= 2);
  remove();
  assert.deepEqual(failed, []);
  assert.ok(received >= 2, `expected at least 2 successful polls after transient errors, got ${received}`);
});

test("non-transient HTTP 4xx transport errors stop readers immediately without retrying", async () => {
  let calls = 0; const failed: unknown[] = [];
  const poller = new HostedViewPoller(5, async () => {
    calls++;
    throw Object.assign(new Error("Unauthorized"), { status: 401 });
  });
  poller.add({
    input: () => ({ ...identity, viewToken: "token", operation: "poll", after: 0 }),
    accept: async () => {},
    fail: error => { failed.push(error); },
  });
  await waitUntil(() => failed.length >= 1);
  await sleep(30);
  assert.equal(calls, 1);
  assert.equal(failed.length, 1);
});

test("default transport reports an explicit timeout error instead of a bare abort message", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location");
  });
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("The user aborted a request.", "AbortError"));
    }, { once: true });
  })) as typeof fetch;
  let failed!: (error: unknown) => void;
  const done = new Promise<unknown>(resolve => { failed = resolve; });
  const poller = new HostedViewPoller(5, undefined, { maxTransientRetries: 0, timeoutMs: 20 });
  poller.add({
    input: () => ({ ...identity, viewToken: "token", operation: "poll", after: 0 }),
    accept: async () => {},
    fail: failed,
  });
  const error = await done;
  assert.ok(error instanceof Error);
  assert.match(error.message, /timed out/i);
});

test("late aggregate reply cannot operate on an unmounted view", async () => {
  let release!: (value: { replies: { reply: HostedViewReply }[] }) => void;
  const pending = new Promise<{ replies: { reply: HostedViewReply }[] }>(resolve => { release = resolve; });
  const poller = new HostedViewPoller(5, () => pending);
  let accepted = false;
  const remove = poller.add({ input: () => ({ ...identity, viewToken: "token", operation: "poll", after: 0 }), accept: async () => { accepted = true; }, fail: assert.fail });
  await sleep(10); remove(); release({ replies: [{ reply: { viewToken: "token", commands: [{ id: 1, type: "freeze", generation: 1 }] } }] });
  await sleep(10); assert.equal(accepted, false);
});

test("poller holds a Web Lock only while views are polled, and wake() polls without waiting for the timer", async t => {
  const locks: { name: string; released: boolean }[] = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (name: string, run: () => Promise<void>) => { const lock = { name, released: false }; locks.push(lock); return run().then(() => { lock.released = true; }); } } } });
  t.after(() => { original ? Object.defineProperty(globalThis, "navigator", original) : delete (globalThis as any).navigator; });
  let requests = 0;
  const poller = new HostedViewPoller(60_000, async views => { requests++; return { replies: views.map(view => ({ reply: { viewToken: view.viewToken, commands: [] } })) }; });
  const entry = { input: () => ({ ...identity, viewToken: "token", operation: "poll" as const, after: 0 }), accept: async () => {}, fail: () => {} };
  const remove = poller.add(entry);
  await waitUntil(() => requests >= 1);
  assert.equal(requests, 1); assert.equal(locks.length, 1); assert.equal(locks[0]!.released, false);
  poller.wake(); await waitUntil(() => requests >= 2);
  assert.equal(requests, 2, "wake must not wait for the 60 s idle timer");
  remove(); await waitUntil(() => locks[0]!.released);
  assert.equal(locks[0]!.released, true);
});
