import test from "node:test";
import assert from "node:assert/strict";
import { HostedViewClient } from "../../src/client/plugins/hosted/views/view-client.ts";
import type { FrameAdapter } from "../../src/client/plugins/hosted/runtime/frame-adapter.ts";
import { HostedViewPoller } from "../../src/client/plugins/hosted/views/view-poller.ts";

test("committed frozen view closes once without a forbidden old-generation change", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location");
  });
  const operations: string[] = [], frameCalls: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string); operations.push(input.operation);
    if (input.operation === "change") throw new Error("Old generation may not change");
    return new Response(JSON.stringify({ viewToken: "token", commands: [], ...(input.operation === "pollMany" ? { replies: [{ reply: { viewToken: "token", commands: [{ id: 1, type: "freeze", generation: 7 }, { id: 2, type: "committed", generation: 8 }] } }] } : {}) }));
  }) as typeof fetch;
  const adapter = { call: async (method: string) => { frameCalls.push(method); return {}; } } as unknown as FrameAdapter;
  let reconnected!: () => void;
  const done = new Promise<void>(resolve => { reconnected = resolve; });
  const errors: unknown[] = [];
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 7, mountId: "editor" }, adapter, { kind: "editor", sessionId: "session", locale: "en", theme: "light" }, reconnected, error => errors.push(error));
  await client.start(); client.connecting(); client.listen(); await done;
  await Promise.all([client.close(), client.close()]);
  assert.deepEqual(operations, ["register", "pollMany", "ack", "ack", "close"]);
  assert.deepEqual(frameCalls, ["freeze"]); assert.deepEqual(errors, []);
});

test("explicit retry replays a lost freeze ACK and restores the retained realm without repeating freeze", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => { globalThis.fetch = originalFetch; if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location"); });
  let offline = true, failed!: () => void, resumed!: () => void;
  const failure = new Promise<void>(resolve => { failed = resolve; });
  const restored = new Promise<void>(resolve => { resumed = resolve; });
  const writes: any[] = [], calls: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string); writes.push(input);
    if (input.operation === "ack" && offline) return new Response(JSON.stringify({error:"offline"}), {status:503});
    if (input.operation === "ack" && input.commandId === 2) resumed();
    return new Response(JSON.stringify({viewToken:"retry-token",commands:[]}));
  }) as typeof fetch;
  const poller = new HostedViewPoller(5, async views => ({replies: views.map(view => ({reply:{viewToken:"retry-token",commands: [{id:1,type:"freeze" as const,generation:1},{id:2,type:"resume" as const,generation:1}].filter(command => command.id > view.after)}}))}));
  const adapter = {call: async (method: string) => {calls.push(method);return {checkpoint:"retained"};}} as unknown as FrameAdapter;
  const client = new HostedViewClient({pluginId:"official",sessionId:"retry-session",generation:1,mountId:"retry-editor"},adapter,{kind:"editor",sessionId:"retry-session",locale:"en",theme:"light"},assert.fail,failed,poller);
  await client.start();client.connecting();client.listen();await failure;
  assert.deepEqual(calls,["freeze"]);
  assert.deepEqual(writes.map(input=>input.operation),["register","ack"]);
  offline=false;client.retry();await restored;
  assert.deepEqual(calls,["freeze","restore"]);
  assert.deepEqual(writes.filter(input=>input.operation==="ack").map(input=>[input.commandId,input.ok]),[[1,true],[1,true],[2,true]]);
  await client.close();assert.throws(()=>client.retry(),/Closed view/);
});

test("destroyed/dirty realm cannot fabricate a freeze ack or a clean close through aggregate transport", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location");
  });
  const writes: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string); writes.push(input);
    return new Response(JSON.stringify({ viewToken: "token", commands: [] }));
  }) as typeof fetch;
  const poller = new HostedViewPoller(250, async () => ({ replies: [{ reply: { viewToken: "token", commands: [{ id: 1, type: "freeze" as const, generation: 1 }] } }] }));
  let failed!: () => void; const rejected = new Promise<void>(resolve => { failed = resolve; });
  const adapter = { frame: { isConnected: false }, call: async () => { throw new Error("Realm gone; local draft uncertain"); } } as unknown as FrameAdapter;
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 1, mountId: "tool" }, adapter, { kind: "tool", sessionId: "session", locale: "en", theme: "light" }, assert.fail, failed, poller);
  await client.start(); client.connecting(); client.listen(); await rejected;
  await assert.rejects(client.close(), /local draft uncertain/);
  assert.deepEqual(writes.map(x => x.operation), ["register", "ack"]);
  assert.equal(writes[1].ok, false);
});

test("a retained editor can acknowledge a server freeze after its local close fails", { timeout: 2_000 }, async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location");
  });
  const writes: string[] = [];
  let acknowledge!: () => void;
  const acknowledged = new Promise<void>(resolve => { acknowledge = resolve; });
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string);
    writes.push(input.operation);
    if (input.operation === "ack" && input.ok === true) acknowledge();
    return Response.json({ viewToken: "retained-editor", commands: [] });
  }) as typeof fetch;
  const poller = new HostedViewPoller(5, async views => ({ replies: views.map(view => ({ reply: {
    viewToken: "retained-editor", commands: view.after < 1 ? [{ id: 1, type: "freeze" as const, generation: 1 }] : [],
  } })) }));
  let freezes = 0;
  const adapter = { frame: { isConnected: true }, call: async () => {
    if (++freezes === 1) throw new Error("Checkpoint failed");
    return {};
  } } as unknown as FrameAdapter;
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 1, mountId: "editor" }, adapter,
    { kind: "editor", sessionId: "session", locale: "en", theme: "light" }, assert.fail, error => assert.fail(String(error)), poller);
  await client.start(); client.connecting();
  await assert.rejects(client.close(), /Checkpoint failed/);
  await acknowledged;
  assert.deepEqual(writes, ["register", "ack"]);
  await client.close();
  assert.equal(freezes, 2);
  assert.deepEqual(writes, ["register", "ack", "close"]);
});

test("a retained editor restores and resumes polling after a rejected local close request", { timeout: 2_000 }, async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location");
  });
  let rejectFirstClose = true;
  const writes: string[] = [], calls: string[] = [];
  let polledAfterReject!: () => void;
  const resumedPolling = new Promise<void>(resolve => { polledAfterReject = resolve; });
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string);
    writes.push(input.operation);
    if (input.operation === "close" && rejectFirstClose) {
      rejectFirstClose = false;
      return Response.json({ error: "View action still in flight" }, { status: 409 });
    }
    return Response.json({ viewToken: "retained-close-retry", commands: [] });
  }) as typeof fetch;
  const poller = new HostedViewPoller(5, async views => {
    if (!rejectFirstClose) polledAfterReject();
    return { replies: views.map(() => ({ reply: { viewToken: "retained-close-retry", commands: [] } })) };
  });
  const adapter = {
    frame: { isConnected: true },
    call: async (method: string) => { calls.push(method); return { checkpoint: "v1" }; },
  } as unknown as FrameAdapter;
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 1, mountId: "editor" }, adapter,
    { kind: "editor", sessionId: "session", locale: "en", theme: "light" }, assert.fail, error => assert.fail(String(error)), poller);
  await client.start(); client.connecting(); client.listen();
  await assert.rejects(client.close(), /View action still in flight/);
  await resumedPolling;
  assert.deepEqual(calls, ["freeze", "restore"]);
  await client.close();
  assert.deepEqual(calls, ["freeze", "restore", "freeze"]);
  assert.deepEqual(writes, ["register", "change", "close", "change", "close"]);
});

test("controller close retires its control capability without requiring an editor frame flush", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => { globalThis.fetch = originalFetch; if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location"); });
  const writes: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string); writes.push(input.operation);
    return Response.json({ viewToken: "controller-token", commands: [] });
  }) as typeof fetch;
  const adapter = { call: async () => { throw new Error("Old controller document gone"); } } as unknown as FrameAdapter;
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 1, mountId: "controller" }, adapter, { kind: "controller", sessionId: "session", locale: "en", theme: "light" }, assert.fail, cause => assert.fail(String(cause)));
  await client.start(); client.connecting();
  await client.close();
  assert.deepEqual(writes, ["register", "close"]);
});

test("a frame never started cancels initialization rather than publishing a fabricated clean status", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => { globalThis.fetch = originalFetch; if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location"); });
  const writes: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string); writes.push(input.operation);
    return Response.json({ viewToken: "not-initialized", commands: [] });
  }) as typeof fetch;
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 1, mountId: "editor" }, {} as FrameAdapter, { kind: "editor", sessionId: "session", locale: "en", theme: "light" }, assert.fail, cause => assert.fail(String(cause)));
  await client.start(); await client.close();
  assert.deepEqual(writes, ["register", "cancel-initialization"]);
});

test("controller committed generation closes and reconnects without an authoring freeze or stale generation change", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => { globalThis.fetch = originalFetch; if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location"); });
  const operations: string[] = [], frameCalls: string[] = [], errors: unknown[] = [];
  let reconnected = false, settled!: () => void;
  const done = new Promise<void>(resolve => { settled = resolve; });
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string); operations.push(input.operation);
    if (input.operation === "change") throw new Error("Committed old-generation controller may not CHANGE");
    return Response.json({ viewToken: "controller-committed-token", commands: [], ...(input.operation === "pollMany" ? {
      replies: [{ reply: { viewToken: "controller-committed-token", commands: [{ id: 1, type: "committed", generation: 9 }] } }],
    } : {}) });
  }) as typeof fetch;
  const adapter = { call: async (method: string) => { frameCalls.push(method); throw new Error("Headless controller has no authoring flush"); } } as unknown as FrameAdapter;
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 8, mountId: "controller-committed" }, adapter,
    { kind: "controller", sessionId: "session", locale: "en", theme: "light" },
    () => { reconnected = true; settled(); }, error => { errors.push(error); settled(); });
  await client.start(); client.connecting(); client.listen(); await done;
  await Promise.all([client.close(), client.close()]);
  assert.equal(reconnected, true);
  assert.deepEqual(errors, []); assert.deepEqual(frameCalls, []);
  assert.deepEqual(operations, ["register", "pollMany", "ack", "close"]);
});

test("pagehide sends keepalive close only for clean views and leaves dirty views for explicit recovery", async t => {
  const originalFetch = globalThis.fetch;
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const listeners = new Map<string, Set<() => void>>();
  const fakeWindow = {
    addEventListener: (type: string, fn: () => void) => {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => { listeners.get(type)?.delete(fn); },
  };
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
    else Reflect.deleteProperty(globalThis, "location");
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  const keepaliveCalls: Array<{ mountId: string; operation: string; keepalive: boolean }> = [];
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string);
    if (init?.keepalive) {
      keepaliveCalls.push({ mountId: input.mountId, operation: input.operation, keepalive: true });
    }
    return Response.json({ viewToken: input.viewToken ?? "tok", commands: [] });
  }) as typeof fetch;

  const adapter = { call: async () => ({}) } as unknown as FrameAdapter;
  const cleanClient = new HostedViewClient(
    { pluginId: "official", sessionId: "s1", generation: 1, mountId: "clean-doc" },
    adapter,
    { kind: "editor", sessionId: "s1", locale: "en", theme: "light" },
    assert.fail,
    cause => assert.fail(String(cause)),
  );
  const dirtyClient = new HostedViewClient(
    { pluginId: "official", sessionId: "s1", generation: 1, mountId: "dirty-doc" },
    adapter,
    { kind: "editor", sessionId: "s1", locale: "en", theme: "light" },
    assert.fail,
    cause => assert.fail(String(cause)),
  );

  await cleanClient.start(); cleanClient.connecting();
  await cleanClient.changed({ dirty: false, busy: false });
  await dirtyClient.start(); dirtyClient.connecting();
  await dirtyClient.changed({ dirty: true, busy: false });

  for (const fn of [...(listeners.get("pagehide") ?? [])]) fn();
  assert.deepEqual(keepaliveCalls, [{ mountId: "clean-doc", operation: "close", keepalive: true }]);

  await cleanClient.close();
  await dirtyClient.close();
  assert.equal(listeners.get("pagehide")?.size ?? 0, 0, "pagehide listeners detach cleanly on close");
});

test("overlay close retires its capability without requiring an authoring frame freeze", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => { globalThis.fetch = originalFetch; if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location"); });
  const writes: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string); writes.push(input.operation);
    return Response.json({ viewToken: "overlay-token", commands: [] });
  }) as typeof fetch;
  const adapter = { call: async () => { throw new Error("Overlay frame has no authoring freeze"); } } as unknown as FrameAdapter;
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 1, mountId: "overlay" }, adapter, { kind: "overlay", sessionId: "session", locale: "en", theme: "light" }, assert.fail, cause => assert.fail(String(cause)));
  await client.start(); client.connecting();
  await client.close();
  assert.deepEqual(writes, ["register", "close"]);
});

test("overlay committed generation closes and reconnects without an authoring freeze or stale generation change", async t => {
  const originalFetch = globalThis.fetch, originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  t.after(() => { globalThis.fetch = originalFetch; if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location"); });
  const operations: string[] = [], frameCalls: string[] = [], errors: unknown[] = [];
  let reconnected = false, settled!: () => void;
  const done = new Promise<void>(resolve => { settled = resolve; });
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string); operations.push(input.operation);
    if (input.operation === "change") throw new Error("Committed old-generation overlay may not CHANGE");
    return Response.json({ viewToken: "overlay-committed-token", commands: [], ...(input.operation === "pollMany" ? {
      replies: [{ reply: { viewToken: "overlay-committed-token", commands: [{ id: 1, type: "committed", generation: 9 }] } }],
    } : {}) });
  }) as typeof fetch;
  const adapter = { call: async (method: string) => { frameCalls.push(method); throw new Error("Overlay has no authoring flush"); } } as unknown as FrameAdapter;
  const client = new HostedViewClient({ pluginId: "official", sessionId: "session", generation: 8, mountId: "overlay-committed" }, adapter,
    { kind: "overlay", sessionId: "session", locale: "en", theme: "light" },
    () => { reconnected = true; settled(); }, error => { errors.push(error); settled(); });
  await client.start(); client.connecting(); client.listen(); await done;
  await Promise.all([client.close(), client.close()]);
  assert.equal(reconnected, true);
  assert.deepEqual(errors, []); assert.deepEqual(frameCalls, []);
  assert.deepEqual(operations, ["register", "pollMany", "ack", "close"]);
});

test("pagehide sends keepalive close for overlay views even before any changed status", async t => {
  const originalFetch = globalThis.fetch;
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const listeners = new Map<string, Set<() => void>>();
  const fakeWindow = {
    addEventListener: (type: string, fn: () => void) => {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => { listeners.get(type)?.delete(fn); },
  };
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://localhost/") });
  Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
    else Reflect.deleteProperty(globalThis, "location");
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  const keepaliveCalls: Array<{ mountId: string; operation: string; keepalive: boolean }> = [];
  globalThis.fetch = (async (_url, init) => {
    const input = JSON.parse(init!.body as string);
    if (init?.keepalive) {
      keepaliveCalls.push({ mountId: input.mountId, operation: input.operation, keepalive: true });
    }
    return Response.json({ viewToken: input.viewToken ?? "tok", commands: [] });
  }) as typeof fetch;

  const adapter = { call: async () => { throw new Error("Overlay has no authoring freeze"); } } as unknown as FrameAdapter;
  const overlayClient = new HostedViewClient(
    { pluginId: "official", sessionId: "s1", generation: 1, mountId: "companion-overlay" },
    adapter,
    { kind: "overlay", sessionId: "s1", locale: "en", theme: "light" },
    assert.fail,
    cause => assert.fail(String(cause)),
  );

  await overlayClient.start(); overlayClient.connecting();
  for (const fn of [...(listeners.get("pagehide") ?? [])]) fn();
  assert.deepEqual(keepaliveCalls, [{ mountId: "companion-overlay", operation: "close", keepalive: true }]);

  await overlayClient.close();
  assert.equal(listeners.get("pagehide")?.size ?? 0, 0, "pagehide listeners detach cleanly on close");
});
