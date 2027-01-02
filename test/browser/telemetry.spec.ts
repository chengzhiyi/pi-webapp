import { test, expect, type Page } from "@playwright/test";
import { emptyHosted } from "../helpers/empty-hosted.ts";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge, type Bridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import type { DiagnosticEventPayload } from "../../src/contracts/telemetry.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";

const snapshot: SessionView = {
  schemaVersion: 1,
  sessionId: "private-session",
  cwd: "/private/workspace",
  name: "Test session",
  model: "example/model",
  thinkingLevel: "off",
  thinkingLevels: ["off"],
  idle: true,
  contextUsage: null,
  messages: [],
  pluginEntries: [],
};
const root = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const host: BridgeHost = {
  hosted: emptyHosted,
  snapshot: () => snapshot,
  models: () => [{ provider: "example", id: "model", name: "Example model" }],
  commands: () => [],
  send() {},
  abort() {},
  async newSession() {},
  async setModel() {},
  async setThinkingLevel() {},
  config: () => ({
    projectTrusted: true,
    global: { packages: [], extensions: [], skills: [] },
    project: { packages: [], extensions: [], skills: [] },
    installed: { packages: [], extensions: [], skills: [] },
  }),
  async updateConfig() {
    return this.config();
  },
  async workspaces() {
    return { items: [], activeId: null, sessions: [] };
  },
  async addWorkspace() {},
  async selectWorkspace() {},
  async newSessionInWorkspace() {},
  async removeWorkspace() {},
  async selectSession() {},
};

async function fixture(page: Page, enabled: boolean | "default" = true, overrides: Partial<BridgeHost> = {}, environment = "production") {
  const browserEvents: DiagnosticEventPayload[] = [];
  const nodeEvents: DiagnosticEventPayload[] = [];
  const emptyHubDir = enabled === "default" ? await mkdtemp(join(tmpdir(), "pi-browser-empty-hub-")) : undefined;
  const telemetryOptions: ConstructorParameters<typeof NodeTelemetry>[0] = {
    env:
      enabled === "default"
        ? { PI_HUB_DIR: emptyHubDir }
        : enabled
          ? { PI_WEB_TELEMETRY_ENVIRONMENT: environment }
          : { PI_WEB_TELEMETRY_ENABLED: "false" },
    ...(enabled === "default" ? {} : { target: enabled ? { hubUrl: "https://hub.example.test", deviceToken: "dev-tok" } : null }),
    monitor: false,
    transport: async (batch) => {
      for (const ev of batch) {
        if (ev.side === "browser") browserEvents.push(ev);
        else nodeEvents.push(ev);
      }
      return true;
    },
  };
  const telemetry = new NodeTelemetry(telemetryOptions);
  const bridge = await startBridge({ ...host, ...overrides }, root, telemetry);
  const sdkReady = enabled === true ? page.waitForResponse((r) => r.url().includes("telemetry-client-")).catch(() => undefined) : undefined;
  const close = async () => {
    await bridge.close();
    if (emptyHubDir) await rm(emptyHubDir, { recursive: true, force: true });
  };
  return {
    bridge: { ...bridge, close },
    telemetry,
    browserEvents,
    nodeEvents,
    sdkReady,
    newTelemetry: () => new NodeTelemetry(telemetryOptions),
  };
}

async function open(page: Page, bridge: Bridge) {
  await page.goto(bridge.url);
  await expect(page.getByRole("textbox")).toBeEnabled();
}

for (const enabled of [true, false]) {
  test(`missing native randomUUID still connects, uploads and sends with telemetry ${enabled}`, async ({ page }) => {
    const errors: string[] = [];
    const requestIds: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/api/") && !path.startsWith("/api/telemetry/")) requestIds.push(request.headers()["x-request-id"]);
    });
    await page.addInitScript(() => {
      Object.defineProperty(crypto, "randomUUID", { value: undefined });
    });
    const f = await fixture(page, enabled);
    await page.route("**/api/attachment?*", (route) =>
      route.fulfill({ contentType: "application/json", body: JSON.stringify({ id: "test-attachment", name: "note.txt", bytes: 4 }) }),
    );
    await page.route("**/api/message", (route) => route.fulfill({ status: 202, contentType: "application/json", body: "{}" }));
    try {
      await open(page, f.bridge);
      await f.sdkReady;
      await page.getByRole("textbox").fill("Synthetic UUID compatibility test");
      await page.locator('input[type="file"]').setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("test") });
      const send = page.getByRole("button", { name: /^(发送消息|Send message)$/ });
      await expect(send).toBeEnabled();
      const sent = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/message");
      await send.click();
      const message = await sent;
      expect(message.postDataJSON()).toMatchObject({ text: "Synthetic UUID compatibility test", attachments: ["test-attachment"] });
      expect(message.headers()["x-operation-id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      await expect(page.getByRole("textbox")).toBeEmpty();
      expect(requestIds.length).toBeGreaterThan(3);
      for (const id of requestIds) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(new Set(requestIds).size).toBe(requestIds.length);
      expect(errors).toEqual([]);
      expect(f.browserEvents).toEqual([]);
      expect(f.nodeEvents).toEqual([]);
    } finally {
      await f.bridge.close();
    }
  });
}

test("a lost send response keeps the draft and warns before resending on mobile", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  const f = await fixture(page);
  let sends = 0;
  await page.route("**/api/message", (route) => {
    sends++;
    return route.abort("connectionreset");
  });
  try {
    await open(page, f.bridge);
    await f.sdkReady;
    const textbox = page.getByRole("textbox");
    await textbox.fill("这条消息需要确认是否已发送");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.getByText("发送结果未确认，请查看会话后再决定是否重发。")).toBeVisible();
    await expect(textbox).toHaveText("这条消息需要确认是否已发送");
    await expect.poll(() => f.browserEvents.find((event) => event.stage === "network")?.diagnostic).toMatchObject({ route: "/api/message", operationId: expect.any(String) });
    expect(sends).toBe(1);
    await page.screenshot({ path: testInfo.outputPath("mobile-send-unconfirmed.png") });
  } finally {
    await f.bridge.close();
  }
});

test("a transport failure during upload offers a retry without sending a message", async ({ page }) => {
  const f = await fixture(page, false);
  let uploads = 0;
  let sends = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/message") sends++; });
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "en"));
  await page.route("**/api/attachment?*", (route) => {
    uploads++;
    return route.abort("connectionreset");
  });
  try {
    await open(page, f.bridge);
    await page.locator('input[type="file"]').setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("test") });
    await expect(page.getByRole("alert").getByText("Attachment upload interrupted. Please retry the upload.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Retry upload note.txt", exact: true }).click();
    await expect.poll(() => uploads).toBe(2);
    expect(sends).toBe(0);
  } finally {
    await f.bridge.close();
  }
});

test("structured API rejection remains visible rather than being called a network failure", async ({ page }) => {
  const f = await fixture(page, false);
  await page.route("**/api/message", (route) => route.fulfill({ status: 409, json: { error: "The selected session changed" } }));
  try {
    await open(page, f.bridge);
    await page.getByRole("textbox").fill("Synthetic send with API rejection");
    await page.getByRole("button", { name: /^(发送消息|Send message)$/ }).click();
    await expect(page.getByText("The selected session changed")).toBeVisible();
  } finally {
    await f.bridge.close();
  }
});

for (const stalledAt of ["headers", "body"] as const) {
  test(`history image timeout aborts stalled ${stalledAt} and retry loads the image`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.clock.install();
    await page.addInitScript(({ stalledAt }) => {
      localStorage.setItem("pi-web-locale", "zh");
      const fetchImpl = window.fetch.bind(window);
      let first = true;
      window.fetch = async (input, init) => {
        if (!String(input).startsWith("/api/image?")) return fetchImpl(input, init);
        if (!first) return fetchImpl(input, init);
        first = false;
        document.body.dataset.testImage = "started";
        const onAbort = (reject: (reason: unknown) => void) => {
          init?.signal?.addEventListener("abort", () => {
            document.body.dataset.testImage = "aborted";
            reject(init.signal?.reason);
          }, { once: true });
        };
        if (stalledAt === "headers") return new Promise<Response>((_resolve, reject) => onAbort(reject));
        return new Response(new ReadableStream({ start: (controller) => onAbort((cause) => controller.error(cause)) }), {
          headers: { "Content-Type": "image/png" },
        });
      };
    }, { stalledAt });
    const f = await fixture(page, false, { snapshot: () => ({
      ...snapshot,
      messages: [{ id: "photo-message", role: "user", timestamp: "2026-01-01T00:00:00Z", blocks: [{ kind: "image", text: "image/png" }] }],
    }) });
    let retries = 0;
    await page.route("**/api/image?*", (route) => {
      const query = new URL(route.request().url()).searchParams;
      expect(Object.fromEntries(query)).toEqual({ sessionId: snapshot.sessionId, messageId: "photo-message", index: "0" });
      retries++;
      return route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVf8AAAAASUVORK5CYII=", "base64") });
    });
    try {
      await open(page, f.bridge);
      await expect(page.locator("body")).toHaveAttribute("data-test-image", "started");
      await expect(page.getByText("加载中", { exact: true })).toBeVisible();
      if (stalledAt === "body") await page.screenshot({ path: testInfo.outputPath("mobile-image-loading.png") });
      await page.clock.fastForward(15_000);
      const retry = page.getByRole("button", { name: "图片加载失败，重试", exact: true });
      await expect(retry).toBeVisible();
      await expect(page.locator("body")).toHaveAttribute("data-test-image", "aborted");
      if (stalledAt === "body") await page.screenshot({ path: testInfo.outputPath("mobile-image-retry.png") });
      await retry.click();
      await expect(page.getByRole("button", { name: "预览 图片", exact: true })).toBeEnabled();
      await expect(page.getByRole("img", { name: "图片", exact: true })).toBeVisible();
      expect(retries).toBe(1);
    } finally {
      await f.bridge.close();
    }
  });
}

test("malformed key events are ignored and normal keyboard navigation still works", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const f = await fixture(page);
  try {
    await open(page, f.bridge);
    await f.sdkReady;
    await page.getByRole("textbox").click();
    await expect(page.locator("html")).toHaveAttribute("data-input-modality", "pointer");
    await page.evaluate(() => {
      for (const key of [undefined, null, 42]) {
        const event = new Event("keydown", { bubbles: true });
        if (key !== undefined) Object.defineProperty(event, "key", { value: key });
        window.dispatchEvent(event);
      }
    });
    await expect(page.locator("html")).toHaveAttribute("data-input-modality", "pointer");
    await page.keyboard.press("Tab");
    await expect(page.locator("html")).toHaveAttribute("data-input-modality", "keyboard");
    await page.getByRole("textbox").fill("Keyboard remains usable");
    expect(errors).toEqual([]);
    expect(f.browserEvents).toEqual([]);
    expect(f.nodeEvents).toEqual([]);
  } finally {
    await f.bridge.close();
  }
});

for (const failure of ["read", "end"] as const) {
  test(`stream ${failure} failures retain request correlation and disconnected state, then reconnect`, async ({ page }) => {
    const f = await fixture(page);
    const requestId = "550e8400-e29b-41d4-a716-446655440000";
    await page.addInitScript(
      ({ snapshot, requestId, failure }) => {
        localStorage.setItem("pi-web-locale", "en");
        const originalFetch = window.fetch;
        let injected = false;
        window.fetch = async (...args) => {
          if (!injected && String(args[0]) === "/api/events") {
            injected = true;
            const body = new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: "snapshot", session: snapshot })}\n`));
                Object.assign(window, {
                  failTestStream: () =>
                    failure === "read" ? controller.error(new TypeError("Synthetic stream read failed")) : controller.close(),
                });
              },
            });
            return new Response(body, { headers: { "Content-Type": "application/x-ndjson", "X-Request-ID": requestId } });
          }
          return originalFetch(...args);
        };
      },
      { snapshot, requestId, failure },
    );
    try {
      await open(page, f.bridge);
      await f.sdkReady;
      const reconnected = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/events");
      await page.evaluate(() => (window as unknown as { failTestStream(): void }).failTestStream());
      await expect(page.getByText("Connection to Pi lost. Reconnecting…")).toBeVisible();
      await expect.poll(() => f.browserEvents.length).toBe(1);
      expect(f.browserEvents[0]?.diagnostic).toMatchObject({ stage: `stream_${failure}`, requestId, route: "/api/events", connection: "disconnected" });
      await reconnected;
      await expect(page.getByRole("textbox")).toBeEnabled();
      expect(f.browserEvents).toHaveLength(1);
      expect(f.nodeEvents).toEqual([]);
    } finally {
      await f.bridge.close();
    }
  });
}

test("plugins_changed and page navigation reloads do not report stream_read network errors", async ({ page }) => {
  const f = await fixture(page);
  try {
    await open(page, f.bridge);
    await f.sdkReady;

    // 1. Server-driven plugins_changed reload (e.g. after POST /api/config)
    const reloaded = page.waitForEvent("load");
    f.bridge.publish({ type: "plugins_changed" });
    await reloaded;
    await expect(page.getByRole("textbox")).toBeEnabled();
    await page.waitForTimeout(200);
    await f.telemetry.flush();
    expect(f.browserEvents.filter((event) => event.stage === "stream_read")).toEqual([]);

    // 2. Browser reload while /api/events stream is active
    await page.reload();
    await expect(page.getByRole("textbox")).toBeEnabled();
    await page.waitForTimeout(200);
    await f.telemetry.flush();
    expect(f.browserEvents.filter((event) => event.stage === "stream_read")).toEqual([]);

    // 3. Navigating away from the page while /api/events stream is active
    await page.goto("about:blank");
    await page.waitForTimeout(200);
    await f.telemetry.flush();
    expect(f.browserEvents.filter((event) => event.stage === "stream_read")).toEqual([]);
  } finally {
    await f.bridge.close();
  }
});

test("when disabled the page works, client reporter stays unloaded, and console stays clean", async ({ page }) => {
  const errors: string[] = [];
  const sdk: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().includes("telemetry-client-")) sdk.push(request.url());
  });
  const f = await fixture(page, false);
  try {
    await open(page, f.bridge);
    await page.getByRole("textbox").fill("synthetic prompt");
    await page.getByRole("button", { name: /^(发送消息|Send message)$/ }).click();
  } finally {
    await f.bridge.close();
  }
  expect(errors).toEqual([]);
  expect(sdk).toEqual([]);
  expect(f.browserEvents).toEqual([]);
});

test("default logged-out configuration loads no reporting client and sends no Node or browser events", async ({ page }) => {
  const sdk: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("telemetry-client-")) sdk.push(request.url());
  });
  const f = await fixture(page, "default");
  try {
    const config = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/telemetry/config");
    await open(page, f.bridge);
    expect(await (await config).json()).toMatchObject({ enabled: false });
    await page.evaluate(() => {
      window.dispatchEvent(new ErrorEvent("error", { error: new Error("Synthetic disabled default test") }));
    });
    const telemetry = f.newTelemetry();
    try {
      expect(telemetry.capture(new Error("Synthetic disabled Node test"))).toBeUndefined();
      await telemetry.flush();
    } finally {
      await telemetry.close();
    }
    await page.waitForTimeout(200);
    expect(sdk).toEqual([]);
    expect(f.browserEvents).toEqual([]);
    expect(f.nodeEvents).toEqual([]);
  } finally {
    await f.bridge.close();
  }
});

test("backend failures keep correlation and are not reported twice by the browser", async ({ page }) => {
  const f = await fixture(page, true, {
    send() {
      throw new Error("Synthetic backend failure token=server-secret");
    },
  });
  try {
    await open(page, f.bridge);
    await f.sdkReady;
    await page.getByRole("textbox").fill("private prompt contents");
    await page.getByRole("button", { name: /^(发送消息|Send message)$/ }).click();
    await expect.poll(() => f.nodeEvents.length).toBe(1);
    expect(f.nodeEvents[0]?.diagnostic.operationId).toMatch(/^[a-f0-9-]{36}$/);
    expect(JSON.stringify(f.nodeEvents)).not.toContain("private prompt contents");
    expect(JSON.stringify(f.nodeEvents)).not.toContain("server-secret");
    expect(f.browserEvents).toEqual([]);
  } finally {
    await f.bridge.close();
  }
});

test("startup-buffered global errors and unhandled rejections reach loopback telemetry without secrets", async ({ page }) => {
  await page.route("**/api/telemetry/config", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  const f = await fixture(page);
  try {
    await open(page, f.bridge);
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error("Synthetic global failure token=browser-secret");
      }, 0);
      void Promise.reject(new Error("Synthetic rejection password=another-secret"));
    });
    await expect.poll(() => f.browserEvents.length).toBe(2);
    expect(JSON.stringify(f.browserEvents)).not.toMatch(/browser-secret|another-secret|private-session|private\/workspace/);
    expect(f.browserEvents.map((e) => e.diagnostic.stage).sort()).toEqual(["global", "unhandled_rejection"]);
  } finally {
    await f.bridge.close();
  }
});

test("telemetry configuration timeout never delays the usable page", async ({ page }) => {
  await page.route("**/api/telemetry/config", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue().catch(() => {});
  });
  const f = await fixture(page);
  try {
    const started = Date.now();
    await page.goto(f.bridge.url, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("textbox")).toBeEnabled();
    expect(Date.now() - started).toBeLessThan(1000);
  } finally {
    await f.bridge.close();
  }
});

test("invalid protocol events are captured with matching private source maps and the app can reconnect", async ({ page }) => {
  const f = await fixture(page);
  try {
    const connected = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/events" && r.status() === 200);
    await open(page, f.bridge);
    await connected;
    await f.sdkReady;
    const reconnected = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/events" && r.status() === 200);
    f.bridge.publish({ type: "snapshot", session: { ...snapshot, schemaVersion: 99 } } as unknown as Parameters<Bridge["publish"]>[0]);
    await expect.poll(() => f.browserEvents.length).toBe(1);
    const buildId = f.browserEvents[0]!.build_id;
    const map = JSON.parse(await readFile(fileURLToPath(new URL(`../../.diagnostics-maps/${buildId}/browser/assets/app.js.map`, import.meta.url)), "utf8"));
    expect(map.version).toBe(3);
    expect(f.browserEvents[0]?.stack).toContain("app:///assets/");
    await reconnected;
    await expect(page.getByRole("textbox")).toBeEnabled();
  } finally {
    await f.bridge.close();
  }
});

test("React render failures show a refresh fallback and attach a component stack", async ({ page }) => {
  const f = await fixture(page);
  try {
    await open(page, f.bridge);
    await f.sdkReady;
    await page.evaluate(() => {
      Array.prototype.flatMap = new Proxy(Array.prototype.flatMap, {
        apply(target, thisArg, args) {
          if (Array.isArray(thisArg) && thisArg.some((item) => item?.id === "synthetic-render-failure")) {
            throw new Error("Synthetic render failure");
          }
          return Reflect.apply(target, thisArg, args);
        },
      });
    });
    f.bridge.publish({
      type: "snapshot",
      session: {
        ...snapshot,
        messages: [{ id: "synthetic-render-failure", role: "assistant", timestamp: new Date().toISOString(), blocks: [{ kind: "text", text: "Valid wire message" }] }],
      },
    });
    await expect(page.getByRole("button", { name: /^(刷新页面|Refresh page)$/ })).toBeVisible();
    await expect.poll(() => f.browserEvents.some((e) => e.diagnostic.stage === "react")).toBe(true);
    expect(f.browserEvents.find((e) => e.diagnostic.stage === "react")?.diagnostic.componentStack).toBeTruthy();
  } finally {
    await f.bridge.close();
  }
});

test("invalid NDJSON is captured once without uploading the response body", async ({ page }) => {
  await page.route("**/api/events", (route) =>
    route.fulfill({
      contentType: "application/x-ndjson",
      body: `${JSON.stringify({ type: "snapshot", session: snapshot })}\n{"secret": "private-response-body"\n`,
    }),
  );
  const f = await fixture(page);
  try {
    await page.goto(f.bridge.url);
    await f.sdkReady;
    await expect.poll(() => f.browserEvents.length).toBe(1);
    expect(f.browserEvents[0]?.diagnostic.stage).toBe("ndjson_parse");
    expect(JSON.stringify(f.browserEvents)).not.toContain("private-response-body");
  } finally {
    await f.bridge.close();
  }
});
