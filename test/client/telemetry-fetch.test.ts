import assert from "node:assert/strict";
import test from "node:test";
import type { DiagnosticEventPayload } from "../../src/contracts/telemetry.ts";
import { resetAccessTokenCacheForTest } from "../../src/client/bridge/access-token.ts";
import {
  installBrowserTelemetry,
  isPageUnloading,
  markPageUnloading,
  refreshBrowserTelemetry,
} from "../../src/client/app/telemetry/telemetry.ts";
import { bridgeFetch, bridgeJson } from "../../src/client/app/telemetry/telemetry-fetch.ts";

const VALID_TOKEN = "bYa5oQw0uXxOSAgqn98JS7TxeJ3FuUN8";
const sharedWindow = new EventTarget();

class FakePromiseRejectionEvent extends Event {
  readonly reason: unknown;
  constructor(type: string, reason: unknown) {
    super(type);
    this.reason = reason;
  }
}

interface TelemetryHarness {
  windowTarget: EventTarget;
  reports: DiagnosticEventPayload[];
  setRouteHandler: (handler: (url: string, init?: RequestInit) => Promise<Response>) => void;
  restore: () => void;
}

async function setupBrowserTelemetryHarness(): Promise<TelemetryHarness> {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalLocation = (globalThis as { location?: unknown }).location;
  const originalSessionStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
  const originalFetch = globalThis.fetch;

  const reports: DiagnosticEventPayload[] = [];
  let routeHandler: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response("{}", { status: 200 });

  const storageMap = new Map<string, string>([["pi-web-token", VALID_TOKEN]]);
  const fakeStorage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, value); },
    removeItem: (key: string) => { storageMap.delete(key); },
  };

  Object.defineProperty(globalThis, "window", { value: sharedWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: { hash: "", pathname: "/", search: "" }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: fakeStorage, configurable: true, writable: true });
  resetAccessTokenCacheForTest();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "/api/telemetry/config") {
      return new Response(
        JSON.stringify({ enabled: true, environment: "test", release: "pi-webapp@0.1.68", buildId: "test-build" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "/api/telemetry/report") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as DiagnosticEventPayload;
      reports.push(payload);
      return new Response(JSON.stringify({ accepted: true }), { status: 202, headers: { "Content-Type": "application/json" } });
    }
    return routeHandler(url, init);
  }) as typeof fetch;

  installBrowserTelemetry();
  sharedWindow.dispatchEvent(new Event("pageshow"));
  await refreshBrowserTelemetry();

  return {
    windowTarget: sharedWindow,
    reports,
    setRouteHandler(handler) {
      routeHandler = handler;
    },
    restore() {
      sharedWindow.dispatchEvent(new Event("pageshow"));
      globalThis.fetch = originalFetch;
      Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
      Object.defineProperty(globalThis, "location", { value: originalLocation, configurable: true, writable: true });
      Object.defineProperty(globalThis, "sessionStorage", { value: originalSessionStorage, configurable: true, writable: true });
      resetAccessTokenCacheForTest();
    },
  };
}

test("in-flight /api/update TypeError: Failed to fetch during page reload (beforeunload/pagehide/markPageUnloading) is not reported", async () => {
  const harness = await setupBrowserTelemetryHarness();
  try {
    for (const trigger of ["beforeunload", "pagehide", "programmatic"] as const) {
      harness.windowTarget.dispatchEvent(new Event("pageshow"));
      assert.equal(isPageUnloading(), false);
      harness.reports.length = 0;
      await refreshBrowserTelemetry();

      let rejectFetch!: (reason: unknown) => void;
      harness.setRouteHandler(
        () => new Promise<Response>((_resolve, reject) => { rejectFetch = reject; }),
      );

      const pending = bridgeFetch("/api/update", { headers: { Authorization: `Bearer ${VALID_TOKEN}` } });
      // Browser begins reloading/unloading while /api/update is still in flight,
      // cancelling the request with TypeError: Failed to fetch (not AbortError).
      if (trigger === "programmatic") markPageUnloading();
      else harness.windowTarget.dispatchEvent(new Event(trigger));
      assert.equal(isPageUnloading(), true);

      const networkError = new TypeError("Failed to fetch");
      rejectFetch(networkError);

      await assert.rejects(pending, (cause: unknown) => cause === networkError);
      // Even if the rejected error surfaces as an unhandled rejection, telemetry must stay quiet.
      harness.windowTarget.dispatchEvent(new FakePromiseRejectionEvent("unhandledrejection", networkError));
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(
        harness.reports.length,
        0,
        `expected zero diagnostic events for unload-cancelled /api/update after ${trigger}, got ${JSON.stringify(harness.reports)}`,
      );
    }
  } finally {
    harness.restore();
  }
});

test("aborted bridgeFetch request rejecting with TypeError: Failed to fetch is not reported", async () => {
  const harness = await setupBrowserTelemetryHarness();
  try {
    const controller = new AbortController();
    let rejectFetch!: (reason: unknown) => void;
    harness.setRouteHandler(
      () => new Promise<Response>((_resolve, reject) => { rejectFetch = reject; }),
    );

    const pending = bridgeFetch("/api/update", {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      signal: controller.signal,
    });
    controller.abort();
    const networkError = new TypeError("Failed to fetch");
    rejectFetch(networkError);

    await assert.rejects(pending, (cause: unknown) => cause === networkError);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(harness.reports.length, 0);
  } finally {
    harness.restore();
  }
});

test("response body parse failure during page unload is not reported", async () => {
  const harness = await setupBrowserTelemetryHarness();
  try {
    const bodyError = new TypeError("Failed to fetch");
    const response = {
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        throw bodyError;
      },
    } as unknown as Response;

    harness.windowTarget.dispatchEvent(new Event("pagehide"));
    await assert.rejects(
      bridgeJson({ response, correlation: { requestId: "req-1" }, route: "/api/update" }),
      (cause: unknown) => cause === bodyError,
    );
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(harness.reports.length, 0);
  } finally {
    harness.restore();
  }
});

test("genuine TypeError: Failed to fetch when page is active (or restored via pageshow) is still reported", async () => {
  const harness = await setupBrowserTelemetryHarness();
  try {
    // Simulate a cancelled unload / bfcache restore via pageshow before a real failure.
    harness.windowTarget.dispatchEvent(new Event("beforeunload"));
    assert.equal(isPageUnloading(), true);
    harness.windowTarget.dispatchEvent(new Event("pageshow"));
    assert.equal(isPageUnloading(), false);

    harness.setRouteHandler(async () => {
      throw new TypeError("Failed to fetch");
    });

    await assert.rejects(
      bridgeFetch("/api/update", { headers: { Authorization: `Bearer ${VALID_TOKEN}` } }),
      /Failed to fetch/,
    );
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(harness.reports.length, 1);
    assert.equal(harness.reports[0]?.error_name, "TypeError");
    assert.equal(harness.reports[0]?.error_message, "Failed to fetch");
    assert.equal(harness.reports[0]?.diagnostic.route, "/api/update");
    assert.equal(harness.reports[0]?.diagnostic.stage, "network");
  } finally {
    harness.restore();
  }
});

test("third-party browser extension unhandled rejections and window errors are ignored while app errors are reported", async () => {
  const originalErrorEvent = (globalThis as { ErrorEvent?: unknown }).ErrorEvent;
  class FakeErrorEvent extends Event {
    readonly message: string;
    readonly filename: string;
    readonly error: unknown;
    constructor(type: string, init: { message?: string; filename?: string; error?: unknown } = {}) {
      super(type);
      this.message = init.message ?? "";
      this.filename = init.filename ?? "";
      this.error = init.error;
    }
  }
  Object.defineProperty(globalThis, "ErrorEvent", { value: FakeErrorEvent, configurable: true, writable: true });

  const harness = await setupBrowserTelemetryHarness();
  try {
    // 1. Pure browser-extension userscript unhandled rejection (e.g. Tampermonkey)
    const userscriptError = new ReferenceError("require is not defined");
    userscriptError.stack = [
      "ReferenceError: require is not defined",
      "    at Proxy.<anonymous> (chrome-extension://dhdgffkkebhmkfjojejmpbldmpobfkfo/userscript.html?name=foo:8:14)",
      "    at At (<anonymous>:10:89)",
      "    at chrome-extension://dhdgffkkebhmkfjojejmpbldmpobfkfo/userscript.html:1:88",
    ].join("\n");
    harness.windowTarget.dispatchEvent(new FakePromiseRejectionEvent("unhandledrejection", userscriptError));

    // 2. Window ErrorEvent with moz-extension filename
    const mozEvent = new FakeErrorEvent("error", {
      message: "Extension script error",
      filename: "moz-extension://1234-5678/content.js",
      error: new Error("Extension script error"),
    });
    harness.windowTarget.dispatchEvent(mozEvent);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      harness.reports.length,
      0,
      `expected third-party browser extension errors to be ignored, got ${JSON.stringify(harness.reports)}`,
    );

    // 3. Genuine app bundle error (even if an extension frame also appears in the stack) must still be reported
    const appError = new TypeError("Cannot read properties of undefined (reading 'id')");
    appError.stack = [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at renderPanel (http://127.0.0.1:4173/assets/index-abc123.js:12:34)",
      "    at chrome-extension://dhdgffkkebhmkfjojejmpbldmpobfkfo/wrapper.js:1:10",
    ].join("\n");
    harness.windowTarget.dispatchEvent(new FakePromiseRejectionEvent("unhandledrejection", appError));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(harness.reports.length, 1);
    assert.equal(harness.reports[0]?.error_name, "TypeError");
    assert.equal(harness.reports[0]?.diagnostic.stage, "unhandled_rejection");
  } finally {
    harness.restore();
    Object.defineProperty(globalThis, "ErrorEvent", { value: originalErrorEvent, configurable: true, writable: true });
  }
});
