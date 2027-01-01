import assert from "node:assert/strict";
import test from "node:test";
import {
  startBridgeEventStream,
  type PageLifecycleEvent,
  type PageLifecycleTarget,
} from "../../src/client/bridge/event-stream.ts";
import type { BridgeEvent } from "../../src/contracts/bridge-contract.ts";
import type { DiagnosticFields } from "../../src/contracts/telemetry.ts";

class FakeLifecycleTarget implements PageLifecycleTarget {
  private readonly listeners = new Map<"pagehide" | "pageshow", Set<(event: PageLifecycleEvent) => void>>();

  addEventListener(type: "pagehide" | "pageshow", listener: (event: PageLifecycleEvent) => void): void {
    const group = this.listeners.get(type) ?? new Set();
    group.add(listener);
    this.listeners.set(type, group);
  }

  removeEventListener(type: "pagehide" | "pageshow", listener: (event: PageLifecycleEvent) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: "pagehide" | "pageshow", event: PageLifecycleEvent = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  listenerCount(type: "pagehide" | "pageshow"): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

interface ControlledStream {
  response: Response;
  enqueue(event: BridgeEvent): void;
  enqueueRaw(chunk: string): void;
  fail(error: Error): void;
  close(): void;
  cancelled: () => boolean;
}

function createControlledStream(): ControlledStream {
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  let wasCancelled = false;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return {
    response: new Response(body, { headers: { "Content-Type": "application/x-ndjson" } }),
    enqueue(event: BridgeEvent) {
      streamController.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
    },
    enqueueRaw(chunk: string) {
      streamController.enqueue(encoder.encode(chunk));
    },
    fail(error: Error) {
      streamController.error(error);
    },
    close() {
      streamController.close();
    },
    cancelled: () => wasCancelled,
  };
}

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const defaultMessages = {
  invalidToken: () => "Invalid token",
  connectFailed: () => "Connect failed",
  serviceStopped: () => "Service stopped",
  connectionClosed: () => "Connection closed",
};

test("plugins_changed stops the active event stream before reloading so stream aborts do not report errors", async () => {
  const lifecycle = new FakeLifecycleTarget();
  const stream = createControlledStream();
  const reported: Array<{ cause: unknown; context: DiagnosticFields }> = [];
  let reloaded = 0;
  let abortedOnReload = false;
  let capturedSignal: AbortSignal | undefined;

  const dispose = startBridgeEventStream({
    lifecycleTarget: lifecycle,
    reconnectDelayMs: 10,
    connect: async (signal) => {
      capturedSignal = signal;
      return { response: stream.response, correlation: { requestId: "req-plugins" }, route: "/api/events" };
    },
    readErrorResponse: async () => undefined,
    onConnected: () => {},
    onEvent: () => {},
    onConnectionChange: () => {},
    onTelemetryState: () => {},
    onBreadcrumb: () => {},
    onReportError: (cause, context) => {
      reported.push({ cause, context });
    },
    onError: () => {},
    onDisconnected: () => {},
    onReload: () => {
      reloaded += 1;
      abortedOnReload = capturedSignal?.aborted ?? false;
    },
    messages: defaultMessages,
  });

  try {
    await flushMicrotasks();
    stream.enqueue({ type: "plugins_changed" });
    await flushMicrotasks();
    assert.equal(reloaded, 1);
    assert.equal(abortedOnReload, true);
    assert.equal(stream.cancelled(), true);
    assert.deepEqual(reported, []);
  } finally {
    dispose();
  }
  assert.equal(lifecycle.listenerCount("pagehide"), 0);
  assert.equal(lifecycle.listenerCount("pageshow"), 0);
});

test("pagehide suppresses browser network errors during page unload and pageshow reconnects after bfcache restore", async () => {
  const lifecycle = new FakeLifecycleTarget();
  const streams: ControlledStream[] = [];
  const signals: AbortSignal[] = [];
  const reported: Array<{ cause: unknown; context: DiagnosticFields }> = [];

  // Simulate Blink rejecting an in-flight reader.read() with TypeError: network error
  // right after pagehide fires during reload or navigation teardown.
  let rejectPendingRead: ((reason: unknown) => void) | undefined;
  let connectCount = 0;

  const dispose = startBridgeEventStream({
    lifecycleTarget: lifecycle,
    reconnectDelayMs: 10,
    connect: async (signal) => {
      connectCount += 1;
      signals.push(signal);
      if (connectCount === 1) {
        const fakeReader = {
          read: () =>
            new Promise<ReadableStreamReadResult<Uint8Array>>((_resolve, reject) => {
              rejectPendingRead = reject;
            }),
          cancel: async () => {},
        } as unknown as ReadableStreamDefaultReader<Uint8Array>;
        const response = {
          ok: true,
          status: 200,
          body: { getReader: () => fakeReader },
        } as unknown as Response;
        return { response, correlation: { requestId: "req-pagehide" }, route: "/api/events" };
      }
      const next = createControlledStream();
      streams.push(next);
      return { response: next.response, correlation: { requestId: "req-restored" }, route: "/api/events" };
    },
    readErrorResponse: async () => undefined,
    onConnected: () => {},
    onEvent: () => {},
    onConnectionChange: () => {},
    onTelemetryState: () => {},
    onBreadcrumb: () => {},
    onReportError: (cause, context) => {
      reported.push({ cause, context });
    },
    onError: () => {},
    onDisconnected: () => {},
    onReload: () => {},
    messages: defaultMessages,
  });

  try {
    await flushMicrotasks();
    assert.equal(connectCount, 1);
    assert.ok(rejectPendingRead, "expected initial reader.read() to be pending");

    lifecycle.dispatch("pagehide", { persisted: true });
    assert.equal(signals[0]?.aborted, true);

    // Chrome rejects the in-flight stream read after pagehide fires.
    rejectPendingRead(new TypeError("network error"));
    await flushMicrotasks();
    assert.deepEqual(reported, []);

    // Non-persisted pageshow does not reconnect; persisted bfcache restore does.
    lifecycle.dispatch("pageshow", { persisted: false });
    await flushMicrotasks();
    assert.equal(connectCount, 1);

    lifecycle.dispatch("pageshow", { persisted: true });
    await flushMicrotasks();
    assert.equal(connectCount, 2);
    assert.equal(streams.length, 1);
  } finally {
    dispose();
  }
});

test("unexpected stream_read network errors while active still report telemetry and reconnect", async () => {
  const lifecycle = new FakeLifecycleTarget();
  const streams: ControlledStream[] = [];
  const reported: Array<{ cause: unknown; context: DiagnosticFields }> = [];

  const dispose = startBridgeEventStream({
    lifecycleTarget: lifecycle,
    reconnectDelayMs: 10,
    connect: async () => {
      const next = createControlledStream();
      streams.push(next);
      return {
        response: next.response,
        correlation: { requestId: `req-${streams.length}` },
        route: "/api/events",
      };
    },
    readErrorResponse: async () => undefined,
    onConnected: () => {},
    onEvent: () => {},
    onConnectionChange: () => {},
    onTelemetryState: () => {},
    onBreadcrumb: () => {},
    onReportError: (cause, context) => {
      reported.push({ cause, context });
    },
    onError: () => {},
    onDisconnected: () => {},
    onReload: () => {},
    messages: defaultMessages,
  });

  try {
    await flushMicrotasks();
    assert.equal(streams.length, 1);
    streams[0]!.fail(new TypeError("network error"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(reported.length, 1);
    assert.equal(reported[0]?.cause instanceof TypeError, true);
    assert.deepEqual(reported[0]?.context, {
      requestId: "req-1",
      route: "/api/events",
      stage: "stream_read",
      connection: "disconnected",
    });
    assert.equal(streams.length, 2);
  } finally {
    dispose();
  }
});

test("planned shutdown with reconnect=true reconnects silently without error or telemetry report", async () => {
  const lifecycle = new FakeLifecycleTarget();
  const streams: ControlledStream[] = [];
  const reported: Array<{ cause: unknown; context: DiagnosticFields }> = [];
  const errors: string[] = [];
  const breadcrumbs: string[] = [];
  const connections: string[] = [];
  let disconnectedCount = 0;

  const dispose = startBridgeEventStream({
    lifecycleTarget: lifecycle,
    reconnectDelayMs: 10,
    connect: async () => {
      const next = createControlledStream();
      streams.push(next);
      return {
        response: next.response,
        correlation: { requestId: `req-restart-${streams.length}` },
        route: "/api/events",
      };
    },
    readErrorResponse: async () => undefined,
    onConnected: () => {},
    onEvent: () => {},
    onConnectionChange: (state) => { connections.push(state); },
    onTelemetryState: () => {},
    onBreadcrumb: (category) => { breadcrumbs.push(category); },
    onReportError: (cause, context) => { reported.push({ cause, context }); },
    onError: (message) => { if (message) errors.push(message); },
    onDisconnected: () => { disconnectedCount += 1; },
    onReload: () => {},
    messages: defaultMessages,
  });

  try {
    await flushMicrotasks();
    assert.equal(streams.length, 1);
    streams[0]!.enqueue({ type: "shutdown", reconnect: true });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(streams[0]!.cancelled(), true);
    assert.equal(streams.length, 2);
    assert.equal(disconnectedCount, 1);
    assert.deepEqual(reported, []);
    assert.deepEqual(errors, []);
    assert.ok(breadcrumbs.includes("bridge_restarting"));
    assert.ok(connections.includes("disconnected"));
  } finally {
    dispose();
  }
});

test("planned restart grace window suppresses transient Failed to fetch errors until reconnect succeeds", async () => {
  const lifecycle = new FakeLifecycleTarget();
  const streams: ControlledStream[] = [];
  const reported: Array<{ cause: unknown; context: DiagnosticFields }> = [];
  const errors: string[] = [];
  const breadcrumbs: string[] = [];
  let connectCount = 0;
  let disconnectedCount = 0;

  const dispose = startBridgeEventStream({
    lifecycleTarget: lifecycle,
    reconnectDelayMs: 10,
    plannedRestartGraceMs: 5_000,
    connect: async () => {
      connectCount += 1;
      if (connectCount === 2 || connectCount === 3) {
        throw new TypeError("Failed to fetch");
      }
      const next = createControlledStream();
      streams.push(next);
      return {
        response: next.response,
        correlation: { requestId: `req-grace-${connectCount}` },
        route: "/api/events",
      };
    },
    readErrorResponse: async () => undefined,
    onConnected: () => {},
    onEvent: () => {},
    onConnectionChange: () => {},
    onTelemetryState: () => {},
    onBreadcrumb: (category) => { breadcrumbs.push(category); },
    onReportError: (cause, context) => { reported.push({ cause, context }); },
    onError: (message) => { if (message) errors.push(message); },
    onDisconnected: () => { disconnectedCount += 1; },
    onReload: () => {},
    messages: defaultMessages,
  });

  try {
    await flushMicrotasks();
    assert.equal(connectCount, 1);
    streams[0]!.enqueue({ type: "shutdown", reconnect: true });
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(connectCount, 4);
    assert.equal(disconnectedCount, 3);
    assert.deepEqual(reported, []);
    assert.deepEqual(errors, []);
    assert.equal(breadcrumbs.filter((name) => name === "bridge_restarting").length, 3);

    // Once reconnected, the grace window is cleared so future failures report immediately.
    streams[1]!.fail(new TypeError("network error"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(reported.length, 1);
    assert.deepEqual(errors, [defaultMessages.connectionClosed()]);
  } finally {
    dispose();
  }
});

test("planned restart grace window expires and resumes error reporting when restart never recovers", async () => {
  const lifecycle = new FakeLifecycleTarget();
  const streams: ControlledStream[] = [];
  const reported: Array<{ cause: unknown; context: DiagnosticFields }> = [];
  const errors: string[] = [];
  let connectCount = 0;

  const dispose = startBridgeEventStream({
    lifecycleTarget: lifecycle,
    reconnectDelayMs: 15,
    plannedRestartGraceMs: 40,
    connect: async () => {
      connectCount += 1;
      if (connectCount >= 2) throw new TypeError("Failed to fetch");
      const next = createControlledStream();
      streams.push(next);
      return {
        response: next.response,
        correlation: { requestId: `req-expire-${connectCount}` },
        route: "/api/events",
      };
    },
    readErrorResponse: async () => undefined,
    onConnected: () => {},
    onEvent: () => {},
    onConnectionChange: () => {},
    onTelemetryState: () => {},
    onBreadcrumb: () => {},
    onReportError: (cause, context) => { reported.push({ cause, context }); },
    onError: (message) => { if (message) errors.push(message); },
    onDisconnected: () => {},
    onReload: () => {},
    messages: defaultMessages,
  });

  try {
    await flushMicrotasks();
    streams[0]!.enqueue({ type: "shutdown", reconnect: true });
    // After ~22ms connect #2 has failed inside the 40ms grace window — still silent.
    await new Promise((resolve) => setTimeout(resolve, 22));
    assert.equal(connectCount, 2);
    assert.equal(reported.length, 0);
    assert.equal(errors.length, 0);
    // After grace window expires, subsequent failures resume error/telemetry reporting.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.ok(connectCount >= 4);
    assert.ok(reported.length >= 1);
    assert.ok(errors.includes("Failed to fetch"));
  } finally {
    dispose();
  }
});

test("unknown additive stream event types are ignored without disconnecting or reporting ndjson_parse errors", async () => {
  const lifecycle = new FakeLifecycleTarget();
  const streams: ControlledStream[] = [];
  const received: BridgeEvent[] = [];
  const reported: Array<{ cause: unknown; context: DiagnosticFields }> = [];
  const errors: string[] = [];
  const breadcrumbs: Array<{ category: string; data?: DiagnosticFields }> = [];
  let disconnectedCount = 0;

  const dispose = startBridgeEventStream({
    lifecycleTarget: lifecycle,
    reconnectDelayMs: 10,
    connect: async () => {
      const next = createControlledStream();
      streams.push(next);
      return {
        response: next.response,
        correlation: { requestId: `req-future-${streams.length}` },
        route: "/api/events",
      };
    },
    readErrorResponse: async () => undefined,
    onConnected: () => {},
    onEvent: (event) => { received.push(event); },
    onConnectionChange: () => {},
    onTelemetryState: () => {},
    onBreadcrumb: (category, data) => { breadcrumbs.push({ category, data }); },
    onReportError: (cause, context) => { reported.push({ cause, context }); },
    onError: (message) => { if (message) errors.push(message); },
    onDisconnected: () => { disconnectedCount += 1; },
    onReload: () => {},
    messages: defaultMessages,
  });

  try {
    await flushMicrotasks();
    assert.equal(streams.length, 1);

    // Send two unknown additive event frames interleaved with valid known events
    // (both in the same chunk and in a subsequent chunk).
    streams[0]!.enqueueRaw(
      `${JSON.stringify({ type: "future_additive_event", secret: "private-wire-payload" })}\n`
      + `${JSON.stringify({ type: "hosted_plugins_changed" })}\n`,
    );
    streams[0]!.enqueueRaw(`${JSON.stringify({ type: "another_future_event", status: { stage: "idle" } })}\n`);
    streams[0]!.enqueue({ type: "plugin_state", disabled: ["example-plugin"] });
    await flushMicrotasks();

    assert.equal(streams.length, 1);
    assert.equal(streams[0]!.cancelled(), false);
    assert.equal(disconnectedCount, 0);
    assert.deepEqual(reported, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(received, [
      { type: "hosted_plugins_changed" },
      { type: "plugin_state", disabled: ["example-plugin"] },
    ]);

    const ignoredBreadcrumbs = breadcrumbs.filter((entry) => entry.category === "stream_event_ignored");
    assert.equal(ignoredBreadcrumbs.length, 1);
    assert.deepEqual(ignoredBreadcrumbs[0]?.data, { requestId: "req-future-1" });
    assert.ok(!JSON.stringify(breadcrumbs).includes("private-wire-payload"));
    assert.ok(!JSON.stringify(breadcrumbs).includes("future_additive_event"));
  } finally {
    dispose();
  }
});

test("malformed JSON and invalid known stream events still report ndjson_parse and disconnect", async () => {
  const lifecycle = new FakeLifecycleTarget();
  const streams: ControlledStream[] = [];
  const reported: Array<{ cause: unknown; context: DiagnosticFields }> = [];
  const errors: string[] = [];

  const dispose = startBridgeEventStream({
    lifecycleTarget: lifecycle,
    reconnectDelayMs: 10,
    connect: async () => {
      const next = createControlledStream();
      streams.push(next);
      return {
        response: next.response,
        correlation: { requestId: `req-invalid-${streams.length}` },
        route: "/api/events",
      };
    },
    readErrorResponse: async () => undefined,
    onConnected: () => {},
    onEvent: () => {},
    onConnectionChange: () => {},
    onTelemetryState: () => {},
    onBreadcrumb: () => {},
    onReportError: (cause, context) => { reported.push({ cause, context }); },
    onError: (message) => { if (message) errors.push(message); },
    onDisconnected: () => {},
    onReload: () => {},
    messages: defaultMessages,
  });

  try {
    await flushMicrotasks();
    assert.equal(streams.length, 1);
    streams[0]!.enqueueRaw(`${JSON.stringify({ type: "stream", message: { invalid: "secret" } })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.ok(reported.some((entry) => entry.context.stage === "ndjson_parse"
      && entry.cause instanceof Error
      && entry.cause.message === "Invalid stream event"));
    assert.equal(streams.length, 2);
    assert.ok(errors.includes("Invalid stream event"));
  } finally {
    dispose();
  }
});
