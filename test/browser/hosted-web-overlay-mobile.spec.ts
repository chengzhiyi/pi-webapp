import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { MemorySecretStore } from "../../src/server/plugins/hosted/capabilities/secrets.ts";
import { HostedDevSources } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { sha256 } from "../../src/server/plugins/hosted/state/resources.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const OVERLAY_ID = "@example/pi-overlay-mobile-test";

async function createOverlayDevPlugin(root: string) {
  const dir = join(root, "overlay-plugin");
  await mkdir(join(dir, "dist"), { recursive: true });
  const frameJs = `
const surface = document.getElementById("drag-surface");
const minBtn = document.getElementById("min-btn");
let port = null;
let seq = 0;
const pending = new Map();

function hostCall(method, input) {
  if (!port) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = "ov-" + (++seq);
    pending.set(id, resolve);
    port.postMessage({ type: "request", id, method, input });
  });
}

addEventListener("message", ({ data, ports }) => {
  if (data?.type !== "pi:hosted:connect" || !ports?.[0]) return;
  port = ports[0];
  port.onmessage = ({ data: msg }) => {
    if (msg?.type === "response" && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg.value);
      return;
    }
    if (msg?.type === "request" && msg.id) {
      port.postMessage({ type: "response", id: msg.id, ok: true, value: null });
    }
  };
  port.start();
});

let active = null;
surface.addEventListener("pointerdown", (e) => {
  if (!e.isPrimary) return;
  try { surface.setPointerCapture(e.pointerId); } catch {}
  active = { id: e.pointerId, anchorX: e.clientX, anchorY: e.clientY, moved: false, inFlight: false };
});
window.addEventListener("pointermove", (e) => {
  if (!active || active.id !== e.pointerId || active.inFlight) return;
  const dx = Math.round(e.clientX - active.anchorX);
  const dy = Math.round(e.clientY - active.anchorY);
  if (!active.moved && Math.hypot(dx, dy) < 6) return;
  active.moved = true;
  if (dx === 0 && dy === 0) return;
  active.inFlight = true;
  const cur = active;
  void hostCall("desktopOverlayMoveBy", { dx, dy }).finally(() => {
    requestAnimationFrame(() => {
      if (active === cur) cur.inFlight = false;
    });
  });
});
const endDrag = (e) => {
  if (!active || active.id !== e.pointerId) return;
  active = null;
};
window.addEventListener("pointerup", endDrag);
window.addEventListener("pointercancel", endDrag);
minBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
minBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  void hostCall("desktopOverlayHide", {});
});
`;
  const files = [
    {
      path: "runtime.js",
      mime: "text/javascript",
      content: "export const createRuntime = () => ({ describe: () => ({ tools: [] }), health: () => true, invoke: () => ({ ok: true }) });",
    },
    {
      path: "frame.html",
      mime: "text/html",
      content: `<!doctype html><html><body style="margin:0;overflow:hidden;background:transparent;"><div id="drag-surface" style="width:100vw;height:100vh;touch-action:none;user-select:none;display:flex;flex-direction:column;align-items:center;justify-content:center;border-radius:16px;background:rgba(15,23,42,0.72);color:#fff;font-family:sans-serif;"><div style="font-size:13px;margin-bottom:8px;">Overlay</div><button id="min-btn" type="button" style="height:26px;padding:0 10px;border-radius:999px;border:0;background:#0ea5e9;color:#fff;">Minimize</button></div><script src="./frame.js"></script></body></html>`,
    },
    {
      path: "frame.js",
      mime: "text/javascript",
      content: frameJs,
    },
    {
      path: "icon.svg",
      mime: "image/svg+xml",
      content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="currentColor"/></svg>',
    },
  ];
  for (const file of files) {
    await writeFile(join(dir, "dist", file.path), file.content);
  }
  const resources = {
    version: 1,
    files: files.map(file => ({
      path: `./dist/${file.path}`,
      bytes: Buffer.byteLength(file.content),
      sha256: sha256(file.content),
      mime: file.mime,
    })),
  };
  await writeFile(join(dir, "dist", "resources.json"), JSON.stringify(resources));
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: OVERLAY_ID,
      version: "0.1.0",
      private: true,
      type: "module",
      piWebapp: {
        apiVersion: 2,
        hostRange: ">=0.1.0 <1.0.0",
        runtimeProtocol: 1,
        backend: { entry: "./dist/runtime.js" },
        frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
        resourcesManifest: "./dist/resources.json",
        dataSchemaVersion: 1,
        supportedDataSchemas: [1],
        capabilities: ["state", "panels", "ui.overlay"],
        display: {
          name: "Mobile Overlay",
          description: { zh: "移动端悬浮测试插件", en: "Mobile overlay test plugin" },
          icon: "./dist/icon.svg",
          iconMode: "mask",
        },
        contribution: {
          entry: {
            label: "Mobile Overlay",
            description: { zh: "移动端悬浮测试", en: "Mobile overlay test" },
            kind: "workspace",
            hidden: true,
          },
          panels: ["workspace"],
          artifactTools: [],
          toolViews: [],
          panelAlias: { prefix: "overlaytest:", kind: "workspace", title: "Mobile Overlay" },
        },
      },
      piWebappCatalog: {
        name: "Mobile Overlay",
        description: { zh: "移动端悬浮测试插件", en: "Mobile overlay test plugin" },
        policy: {
          tools: {},
          readonlyActions: [],
          actions: [],
          checkpointActions: [],
          contribution: {
            entry: {
              label: "Mobile Overlay",
              description: { zh: "移动端悬浮测试", en: "Mobile overlay test" },
              kind: "workspace",
              hidden: true,
            },
            panels: ["workspace"],
            artifactTools: [],
            toolViews: [],
            panelAlias: { prefix: "overlaytest:", kind: "workspace", title: "Mobile Overlay" },
          },
        },
      },
    }),
  );
  return dir;
}

async function createOverlayFixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-overlay-mobile-e2e-"));
  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  const devDir = await createOverlayDevPlugin(root);
  const sources = new HostedDevSources({ env: { PI_WEBAPP_HOSTED_DEV_ROOTS: devDir }, configPath: join(root, "none.json") });

  let bridge: Bridge | undefined;
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry,
    ownerId: "local-overlay-mobile-test",
    catalog: [...OFFICIAL_PLUGINS, ...sources.catalog],
    policies: new Map([...DEFAULT_POLICIES, ...sources.policies]),
    dev: sources,
    devStatusPath: join(root, "hosted-dev-status.json"),
    devPollMs: 0,
    devRoots: sources.roots,
    devArchives: sources.archives,
    changed: () => { bridge?.publish({ type: "hosted_plugins_changed" }); },
    capabilities: {
      secrets: new MemorySecretStore(),
      resolve: async () => [],
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
    },
    scheduledScope: () => ({ cwd: root, workspaceId: "w", sessionId: "terminal-a" }),
    scheduleTimers: { setInterval: () => 1, clearInterval: () => {} },
    resolveSession: id => id === "terminal-a" ? { cwd: root, workspaceId: "w", sessionId: "terminal-a" } : null,
    fetch: (async url => {
      if (String(url).endsWith("catalog.json")) {
        return Response.json({ schemaVersion: 1, keyword: "pi-webapp-plugin", generatedAt: "2026-12-28T10:00:00.000Z", plugins: [] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  await integration.start();
  await integration.handlers.manage({ pluginId: OVERLAY_ID, operation: "install" } as never);
  await integration.handlers.manage({ pluginId: OVERLAY_ID, operation: "enable" } as never);

  const { host } = terminalHost(root);
  host.hosted = integration.handlers;

  bridge = await startBridge(
    host,
    new URL("../../web/dist", import.meta.url).pathname,
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(root, "plugins.json") },
  );

  return {
    bridge,
    async cleanup() {
      await bridge?.close();
      await integration.shutdown().catch(() => {});
      await rm(root, { recursive: true, force: true });
    },
  };
}

function rectsOverlap(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test("web overlay and minimized restore icon support touch drag on mobile without blocking the send button", async ({ page }) => {
  const fixture = await createOverlayFixture();
  try {
    await page.goto(fixture.bridge.url, { waitUntil: "domcontentloaded" });
    const overlay = page.locator(`[data-hosted-overlay][data-hosted-plugin="${OVERLAY_ID}"]`);
    await expect(overlay).toBeVisible({ timeout: 15_000 });

    const sendButton = page.locator('button[type="submit"]').first();
    await expect(sendButton).toBeVisible({ timeout: 15_000 });

    const initialOverlayBox = await overlay.boundingBox();
    const sendBox = await sendButton.boundingBox();
    expect(initialOverlayBox).not.toBeNull();
    expect(sendBox).not.toBeNull();
    expect(rectsOverlap(initialOverlayBox!, sendBox!)).toBe(false);

    // 1. Touch-drag the expanded overlay iframe to the upper-left area using touch pointer events.
    const frame = page.frameLocator(`[data-hosted-overlay][data-hosted-plugin="${OVERLAY_ID}"] iframe`);
    const surface = frame.locator("#drag-surface");
    await expect(surface).toBeVisible({ timeout: 15_000 });
    await surface.evaluate(async (el) => {
      const dispatch = (target: EventTarget, type: string, clientX: number, clientY: number) => {
        target.dispatchEvent(new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          pointerId: 11,
          pointerType: "touch",
          button: 0,
          clientX,
          clientY,
          screenX: 0,
          screenY: 0,
        }));
      };
      dispatch(el, "pointerdown", 90, 90);
      for (let i = 0; i < 4; i++) {
        dispatch(window, "pointermove", 60, 50);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      dispatch(window, "pointerup", 60, 50);
    });

    await expect.poll(async () => {
      const box = await overlay.boundingBox();
      return box ? Math.round(box.x) : 999;
    }).toBeLessThan(Math.round(initialOverlayBox!.x) - 50);

    const movedOverlayBox = await overlay.boundingBox();
    expect(movedOverlayBox!.y).toBeLessThan(initialOverlayBox!.y - 50);

    // 2. Minimize overlay -> restore icon must NOT overlap the send button.
    await frame.locator("#min-btn").click();
    const restoreBtn = page.locator(`[data-hosted-overlay-restore="${OVERLAY_ID}"]`);
    await expect(restoreBtn).toBeVisible({ timeout: 10_000 });
    await expect(overlay).toBeHidden();

    const initialRestoreBox = await restoreBtn.boundingBox();
    expect(initialRestoreBox).not.toBeNull();
    expect(rectsOverlap(initialRestoreBox!, sendBox!)).toBe(false);
    // Clears the bottom docked composer + send button zone (~152px) + back-to-latest pill on mobile.
    expect(initialRestoreBox!.y + initialRestoreBox!.height).toBeLessThanOrEqual(844 - 200);

    // 3. Touch-drag the minimized restore icon to the left edge without accidentally restoring the overlay.
    await restoreBtn.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const startX = rect.left + rect.width / 2;
      const startY = rect.top + rect.height / 2;
      const dispatch = (type: string, clientX: number, clientY: number) => {
        el.dispatchEvent(new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          pointerId: 21,
          pointerType: "touch",
          button: 0,
          clientX,
          clientY,
        }));
      };
      dispatch("pointerdown", startX, startY);
      dispatch("pointermove", startX - 180, startY - 120);
      dispatch("pointerup", startX - 180, startY - 120);
      // Simulate synthetic click following pointerup on browsers: must be suppressed after drag.
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    await expect(restoreBtn).toBeVisible();
    await expect(overlay).toBeHidden();
    const movedRestoreBox = await restoreBtn.boundingBox();
    expect(movedRestoreBox).not.toBeNull();
    expect(movedRestoreBox!.x).toBeLessThan(initialRestoreBox!.x - 120);
    expect(movedRestoreBox!.y).toBeLessThan(initialRestoreBox!.y - 80);

    // Position persists across reload.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(restoreBtn).toBeVisible({ timeout: 15_000 });
    const reloadedRestoreBox = await restoreBtn.boundingBox();
    expect(Math.abs(reloadedRestoreBox!.x - movedRestoreBox!.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(reloadedRestoreBox!.y - movedRestoreBox!.y)).toBeLessThanOrEqual(2);

    // 4. Plain tap (no drag) restores the expanded overlay.
    await restoreBtn.click();
    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await expect(restoreBtn).toBeHidden();
  } finally {
    await fixture.cleanup();
  }
});
