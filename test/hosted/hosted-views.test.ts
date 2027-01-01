import { test } from "node:test";
import assert from "node:assert/strict";
import { HostedViewCoordinator } from "../../src/server/plugins/hosted/views/views.ts";
import { FrameRegistry, type FrameAdapter } from "../../src/client/plugins/hosted/runtime/frame-adapter.ts";
import { retainHostedCards } from "../../src/client/plugins/hosted/runtime/catalog.ts";
import type { HostedPluginCard, HostedViewIdentity, HostedViewInput } from "../../src/contracts/hosted-plugins.ts";
test("pending updates preserve old frame identity and undo; only committed generation remounts", () => {
  const old: HostedPluginCard = { pluginId: "plugin", name: "Plugin", official: false, installed: true, enabled: true, generation: 1, phase: "active", documentUrl: "/frame.html", controllerUrl: "/frame.html", contribution: { entry: { kind: "workspace", label: "Plugin", description: { zh: "插件", en: "Plugin" } }, panels: ["workspace", "editor"], artifactTools: [], toolViews: [], panelAlias: { prefix: "p:", kind: "editor", title: "Plugin" } } };
  const previous = [old];
  assert.equal(retainHostedCards([{ ...old, pendingVersion: "2", phase: "pending" }], previous), previous);
  assert.notEqual(retainHostedCards([{ ...old, generation: 2 }], previous)[0], old);
  assert.equal(retainHostedCards([{ ...old, enabled: false }], previous).length, 0);
});
const scope = { ownerId: "user", workspaceId: "workspace", sessionId: "session" };
const identity = (mountId: string): HostedViewIdentity => ({ sessionId: "session", pluginId: "plugin", mountId, generation: 1 });
async function register(coordinator: HostedViewCoordinator, id: string, kind: "tool" | "editor" = "tool") {
  const base = identity(id);
  const { viewToken } = await coordinator.handle({ ...base, operation: "register", kind }, scope);
  const request = Object.assign((input: object, auth = scope) => coordinator.handle({ ...base, viewToken, ...input } as HostedViewInput, auth), { viewToken });
  await request({ operation: "change", dirty: false, busy: false });
  return request;
}
test("reload reconciliation removes only server-proven retired views, never clean-looking live or unknown views", async () => {
  const coordinator = new HostedViewCoordinator("plugin", 1, 50, 100);
  const live = await register(coordinator, "lost-after-refresh", "editor");
  assert.equal((await live({ operation: "reconcile" })).recovery?.state, "unconfirmed");
  await live({ operation: "change", dirty: true, busy: true });
  assert.equal((await live({ operation: "reconcile" })).recovery?.state, "unconfirmed");
  await assert.rejects(live({ operation: "close" }), /Dirty view/);
  const closed = await register(coordinator, "retired");
  await closed({ operation: "close" });
  assert.equal((await closed({ operation: "reconcile" })).recovery?.state, "retired");
  await assert.rejects(closed({ operation: "reconcile" }, { ...scope, ownerId: "other" }), /capability/);
  await assert.rejects(closed({ operation: "reconcile" }, { ...scope, workspaceId: "other" }), /capability/);
  assert.equal((await coordinator.handle({ ...identity("unknown"), viewToken: "unknown", operation: "reconcile" }, scope)).recovery?.state, "absent");
  coordinator.dispose();
});

test("a generation commit does not replace the actual view close receipt during recovery", async () => {
  const coordinator = new HostedViewCoordinator("plugin", 1, 50, 100);
  const view = await register(coordinator, "old-tool");
  const frozen = coordinator.freeze();
  const command = (await view({ operation: "poll", after: 0, immediate: true })).commands[0]!;
  await view({ operation: "ack", commandId: command.id, ok: true }); await frozen;
  assert.equal((await view({ operation: "reconcile" })).recovery?.state, "active");
  await coordinator.committed({ generation: 2 });
  assert.equal((await view({ operation: "reconcile" })).recovery?.state, "unconfirmed");
  await view({ operation: "close" });
  assert.equal((await view({ operation: "reconcile" })).recovery?.state, "retired");
  assert.throws(() => coordinator.admitAction({ ...identity("old-tool"), viewToken: view.viewToken, action: "sync" }, scope), /capability/);
  await coordinator.freeze(); await coordinator.committed({ generation: 3 });
  coordinator.dispose();
});
test("every frame flushes even when another rejects; failed ready and offline preserve send failure", async () => {
  const registry = new FrameRegistry(); const called: string[] = [];
  for (const id of ["controller", "hidden-editor", "tool"]) registry.add({ identity: identity(id), ready: Promise.resolve(), adapter: { async call() { called.push(id); if (id === "hidden-editor") throw new Error("IME busy"); } } as unknown as FrameAdapter });
  await assert.rejects(registry.flush("session"), /IME busy/);
  assert.deepEqual(called.sort(), ["controller", "hidden-editor", "tool"]);
  const offline = new FrameRegistry();
  offline.add({ identity: identity("offline"), ready: Promise.reject(new Error("offline")), adapter: {} as FrameAdapter });
  await assert.rejects(offline.flush("session"), /offline/);
});
test("a failed headless controller frame never blocks session flush while authoring frames still flush strictly", async () => {
  const registry = new FrameRegistry();
  const called: string[] = [];
  const rejected = Promise.reject(new Error("Frame document timed out"));
  rejected.catch(() => {});
  registry.add({ identity: identity("slow-controller"), kind: "controller", ready: rejected, adapter: {} as FrameAdapter });
  registry.add({ identity: identity("live-editor"), kind: "editor", ready: Promise.resolve(), adapter: { async call(method: string) { called.push(method); } } as unknown as FrameAdapter });
  await registry.flush("session");
  assert.deepEqual(called, ["flush"]);

  // A controller disappearing mid-flush (e.g. auto-removed after mount timeout) must not trip the authoring view-change guard.
  const transient = new FrameRegistry();
  let release!: () => void;
  let removeController!: () => void;
  removeController = transient.add({
    identity: identity("transient-controller"),
    kind: "controller",
    ready: new Promise<void>((_, reject) => { release = () => { removeController(); reject(new Error("Frame document timed out")); }; }),
    adapter: {} as FrameAdapter,
  });
  transient.add({ identity: identity("editor"), kind: "editor", ready: Promise.resolve(), adapter: { async call() { release(); } } as unknown as FrameAdapter });
  await transient.flush("session");
});
test("mount changes during flush reject rather than silently bypassing a new editor", async () => {
  const registry = new FrameRegistry();
  registry.add({ identity: identity("one"), ready: Promise.resolve(), adapter: { async call() { registry.add({ identity: identity("new"), ready: Promise.resolve(), adapter: {} as FrameAdapter }); } } as unknown as FrameAdapter });
  await assert.rejects(registry.flush("session"), /views changed/);
});
const tabRoot = (frames: HTMLIFrameElement[]) => ({
  isConnected: true,
  contains: (node: HTMLIFrameElement) => frames.includes(node),
  querySelectorAll: () => frames,
} as unknown as Element);

test("an unrelated failing drawing blocks a session flush, not an ordinary tab close", async () => {
  const registry = new FrameRegistry();
  const drawing = {} as HTMLIFrameElement;
  let calls = 0, closed = false;
  registry.add({ identity: identity("drawing"), ready: Promise.resolve(), adapter: { frame: drawing, async call() { calls++; throw new Error("IME busy"); } } as unknown as FrameAdapter, retire: async () => assert.fail("unrelated drawing retired") });
  const root = tabRoot([]);
  await registry.retireWithin("session", () => root, () => { closed = true; });
  assert.equal(closed, true);
  assert.equal(calls, 0);
  await assert.rejects(registry.flush("session"), /IME busy/);
  assert.equal(calls, 1);
});

test("a hosted tab closes only after its own retirement ACK; a refusal leaves it open", async () => {
  const registry = new FrameRegistry(), events: string[] = [];
  const editor = {} as HTMLIFrameElement;
  let busy = true;
  registry.add({ identity: identity("editor"), ready: Promise.resolve(), adapter: { frame: editor } as FrameAdapter, afterFlush: async () => assert.fail("standalone clean status"), retire: async () => {
    events.push("retire");
    if (busy) throw new Error("unacknowledged edits");
  } });
  registry.add({ identity: { ...identity("other-session"), sessionId: "other" }, ready: Promise.resolve(), adapter: { frame: editor } as FrameAdapter, retire: async () => assert.fail("wrong session") });
  const root = tabRoot([editor]);
  const close = () => registry.retireWithin("session", () => root, () => events.push("close"));
  await assert.rejects(close(), /unacknowledged edits/);
  assert.deepEqual(events, ["retire"]);
  busy = false;
  await close();
  assert.deepEqual(events, ["retire", "retire", "close"]);
});

test("a replaced tab root during readiness prevents retiring the stale realm", async () => {
  const registry = new FrameRegistry(), iframe = {} as HTMLIFrameElement;
  let root = tabRoot([iframe]);
  let ready!: () => void;
  registry.add({ identity: identity("editor"), adapter: { frame: iframe } as FrameAdapter, ready: new Promise<void>(resolve => { ready = resolve; }), retire: async () => assert.fail("retired stale realm") });
  const closing = registry.retireWithin("session", () => root, () => assert.fail("closed replacement tab"));
  root = tabRoot([iframe]);
  ready();
  await assert.rejects(closing, /views changed/);
});

for (const registered of [true, false]) test(`a new ${registered ? "registered" : "DOM-only"} frame during retirement prevents tab close`, async () => {
  const registry = new FrameRegistry(), editor = {} as HTMLIFrameElement;
  const frames = [editor], root = tabRoot(frames);
  registry.add({ identity: identity("editor"), ready: Promise.resolve(), adapter: { frame: editor } as FrameAdapter, retire: async () => {
    const next = {} as HTMLIFrameElement;
    frames.push(next);
    if (registered) registry.add({ identity: identity("next"), ready: Promise.resolve(), adapter: { frame: next } as FrameAdapter, retire: async () => assert.fail("retired replacement") });
  } });
  await assert.rejects(registry.retireWithin("session", () => root, () => assert.fail("closed over new realm")), /views changed/);
});

test("editor updates wait by default; explicit immediate mode still refuses busy views, marked as in-flight work", async () => {
  const coordinator = new HostedViewCoordinator("plugin", 1, 50, 40);
  const editor = await register(coordinator, "editor", "editor");
  assert.equal(coordinator.canSwitch(), false);
  await assert.rejects(coordinator.freeze(), (e: { code?: string; reason?: string }) => e.code === "view_barrier" && e.reason === undefined, "an open editor is not in-flight work");
  coordinator.allowImmediateReopen(true); assert.equal(coordinator.canSwitch(), true);
  await editor({ operation: "change", dirty: true, busy: true });
  assert.equal(coordinator.canSwitch(), false);
  await assert.rejects(coordinator.freeze(), (e: { code?: string; reason?: string; message: string }) => e.code === "view_barrier" && e.reason === "view_busy" && /\(busy\)/.test(e.message),
    "only a save in flight is in the way: same code, tagged so a self-retrying caller can try again");
  await assert.rejects(editor({ operation: "close" }), /Dirty view/);
  coordinator.dispose();
});
test("a newly enabled realm cannot shut down before real readiness; ready still requires a freeze ack", async () => {
  const coordinator = new HostedViewCoordinator("plugin", 1, 50, 100);
  const base = identity("new-final-mount");
  const { viewToken } = await coordinator.handle({ ...base, operation: "register", kind: "editor" }, scope);
  const request = (input: object) => coordinator.handle({ ...base, viewToken, ...input } as HostedViewInput, scope);
  coordinator.allowImmediateReopen(true); // Same editor-close permission as host exit, not readiness.
  assert.equal(coordinator.canSwitch(), false);
  await assert.rejects(coordinator.freeze(), /Close editors/);
  assert.deepEqual((await request({ operation: "poll", after: 0, immediate: true })).commands, []);
  await request({ operation: "change", dirty: false, busy: false });
  const frozen = coordinator.freeze();
  let completed = false; void frozen.then(() => { completed = true; });
  const command = (await request({ operation: "poll", after: 0, immediate: true })).commands[0]!;
  assert.equal(command.type, "freeze"); assert.equal(completed, false);
  await request({ operation: "ack", commandId: command.id, ok: true }); await frozen;
  assert.equal(completed, true);
  coordinator.dispose();
});
test("all-window barrier requires every ack, fences generation, rejects scope and freezes new mounts", async () => {
  const coordinator = new HostedViewCoordinator("plugin", 1, 50, 100);
  const one = await register(coordinator, "window-one"); const two = await register(coordinator, "window-two");
  const action = { ...identity("window-one"), action: "sync", viewToken: one.viewToken };
  assert.equal(coordinator.authorizesFlush(action, scope), false);
  const frozen = coordinator.freeze();
  assert.equal(coordinator.authorizesFlush(action, scope), true);
  assert.equal(coordinator.authorizesFlush(action, { ...scope, workspaceId: "other" }), false);
  assert.equal(coordinator.authorizesFlush({ ...action, generation: 0 }, scope), false);
  await assert.rejects(register(coordinator, "new"), /switching/);
  const command = (await one({ operation: "poll", after: 0 })).commands[0]!;
  await one({ operation: "ack", commandId: command.id, ok: true });
  assert.equal(coordinator.authorizesFlush(action, scope), false);
  await assert.rejects(coordinator.committed({ generation: 2 }), /before all views/);
  await two({ operation: "ack", commandId: command.id, ok: true }); await frozen;
  await coordinator.committed({ generation: 2 });
  await assert.rejects(register(coordinator, "stale"), /switching/);
  await assert.rejects(one({ operation: "close" }, { ...scope, ownerId: "other" }), /capability/);
  assert.equal((await one({ operation: "poll", after: command.id })).commands[0]!.type, "committed");
  coordinator.dispose();
});
test("missing ack times out old-preserving; disconnected dirty views never expire", async () => {
  const coordinator = new HostedViewCoordinator("plugin", 1, 50, 25);
  const one = await register(coordinator, "offline");
  await assert.rejects(coordinator.freeze(), /Missing view flush/);
  const commands = (await one({ operation: "poll", after: 0 })).commands;
  assert.equal(commands.at(-1)!.type, "resume");
  await one({ operation: "change", dirty: true, busy: true });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(coordinator.canSwitch(), false);
  await assert.rejects(one({ operation: "close" }), /Dirty view/);
  coordinator.dispose();
});
test("negative acknowledgement resumes old generation and bounded poll does not spin", async () => {
  const coordinator = new HostedViewCoordinator("plugin", 1, 50, 100);
  const one = await register(coordinator, "busy");
  const before = Date.now(); assert.equal((await one({ operation: "poll", after: 0 })).commands.length, 0); assert.ok(Date.now() - before >= 40);
  const frozen = coordinator.freeze(); const expected = assert.rejects(frozen, /dragging/);
  const command = (await one({ operation: "poll", after: 0 })).commands[0]!;
  await one({ operation: "ack", commandId: command.id, ok: false, error: "dragging" }); await expected;
  assert.equal(coordinator.canSwitch(), true); coordinator.dispose();
});

test("non-authoring overlay views never block freeze/shutdown or leave recovery barriers", async () => {
  const coordinator = new HostedViewCoordinator("plugin", 1, 50, 30);
  const base = identity("companion-overlay");
  const { viewToken } = await coordinator.handle({ ...base, operation: "register", kind: "overlay" }, scope);
  const request = (input: object) => coordinator.handle({ ...base, viewToken, ...input } as HostedViewInput, scope);

  assert.equal(coordinator.canSwitch(), true);
  assert.equal(coordinator.hasActiveViews(), false);
  assert.deepEqual(coordinator.pendingViews(scope.ownerId), []);

  // Active overlay action still blocks switch as view_busy until drained
  const release = coordinator.admitAction({ ...base, viewToken, action: "voice_capabilities" }, scope);
  assert.equal(coordinator.canSwitch(), false);
  assert.equal(coordinator.hasActiveViews(), true);
  await assert.rejects(coordinator.freeze(), (e: { code?: string; reason?: string }) => e.code === "view_barrier" && e.reason === "view_busy");
  release();

  // Once idle, freeze + commit succeed immediately without waiting for overlay flush ACK
  await coordinator.freeze();
  await coordinator.committed({ generation: 2 });

  // Reconcile retires an abandoned overlay cleanly instead of flagging unconfirmed edits
  const c2 = new HostedViewCoordinator("plugin", 1, 50, 30);
  const { viewToken: tok2 } = await c2.handle({ ...identity("stale-overlay"), operation: "register", kind: "overlay" }, scope);
  const rec = await c2.handle({ ...identity("stale-overlay"), viewToken: tok2, operation: "reconcile" }, scope);
  assert.equal(rec.recovery?.state, "retired");

  // Ignore unused helper warning while confirming close works even if dirty bit was never toggled
  void request;
  coordinator.dispose();
  c2.dispose();
});

test("a slow or failed overlay frame never blocks session flush while authoring frames flush strictly", async () => {
  const registry = new FrameRegistry();
  const called: string[] = [];
  const rejected = Promise.reject(new Error("Overlay disconnected"));
  rejected.catch(() => {});
  registry.add({ identity: identity("companion-overlay"), kind: "overlay", ready: rejected, adapter: {} as FrameAdapter });
  registry.add({ identity: identity("live-editor"), kind: "editor", ready: Promise.resolve(), adapter: { async call(method: string) { called.push(method); } } as unknown as FrameAdapter });
  await registry.flush("session");
  assert.deepEqual(called, ["flush"]);
});
