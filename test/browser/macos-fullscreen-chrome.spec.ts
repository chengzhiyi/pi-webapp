import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const macDesktopUserAgent =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 PiDesktop/0.1.68 PiDesktopBuild/20";

test.describe("macOS desktop native fullscreen chrome", () => {
  test.use({ userAgent: macDesktopUserAgent });

  test("slides sidebar toggle to 14px and relaxes header/dock leading insets in native fullscreen", async ({ page }) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-macos-fullscreen-"));
    const { host } = terminalHost(directory);
    const bridge = await startBridge(
      host,
      fileURLToPath(new URL("../../web/dist/", import.meta.url)),
      new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    );
    await page.addInitScript(() => {
      localStorage.setItem("pi-web-locale", "en");
      let current = { fullscreen: false };
      const listeners = new Set<(state: { fullscreen: boolean }) => void>();
      Object.defineProperty(window, "piDesktopWindow", {
        value: {
          getState: async () => current,
          onChange: (cb: (state: { fullscreen: boolean }) => void) => {
            listeners.add(cb);
            return () => { listeners.delete(cb); };
          },
        },
      });
      Object.defineProperty(window, "__setDesktopFullscreen", {
        value: (fullscreen: boolean) => {
          current = { fullscreen };
          for (const cb of listeners) cb(current);
        },
      });
    });

    const setFullscreen = async (fullscreen: boolean) => {
      await page.evaluate(next => {
        (window as unknown as { __setDesktopFullscreen(value: boolean): void }).__setDesktopFullscreen(next);
      }, fullscreen);
    };

    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(bridge.url);

      const frame = page.locator("[data-desktop-titlebar='macos']");
      const toggle = page.locator("[data-sidebar-toggle]");
      const newSession = page.getByRole("button", { name: "New session", exact: true }).first();
      const header = page.locator("header").first();

      await expect(frame).toBeVisible();
      await expect(frame).not.toHaveAttribute("data-window-fullscreen", "true");
      await expect(toggle).toBeVisible();

      // Windowed + expanded: toggle sits next to traffic lights at x=80.
      const windowedBox = (await toggle.boundingBox())!;
      expect(Math.round(windowedBox.x)).toBe(80);

      // Native fullscreen + expanded: toggle moves left to x=14, aligned with New Session button.
      await setFullscreen(true);
      await expect(frame).toHaveAttribute("data-window-fullscreen", "true");
      const fullscreenExpandedBox = (await toggle.boundingBox())!;
      const newSessionBox = (await newSession.boundingBox())!;
      expect(Math.round(fullscreenExpandedBox.x)).toBe(14);
      expect(Math.round(newSessionBox.x)).toBe(14);

      // Native fullscreen + collapsed 56px rail: toggle centers inside rail (14..42px),
      // so the conversation header drops the 44px windowed clearance.
      await toggle.click();
      await expect(frame).toHaveAttribute("data-sidebar-collapsed", "true");
      const railBox = (await toggle.boundingBox())!;
      expect(Math.round(railBox.x)).toBe(14);
      const readPaddingLeft = (locator: typeof header) =>
        locator.evaluate(el => Math.round(parseFloat(getComputedStyle(el).paddingLeft)));
      await expect.poll(() => readPaddingLeft(header)).toBe(16);

      // Exiting native fullscreen while collapsed restores toggle to x=80 and header clearance (16 + 44 = 60px).
      await setFullscreen(false);
      await expect(frame).not.toHaveAttribute("data-window-fullscreen", "true");
      const windowedRailBox = (await toggle.boundingBox())!;
      expect(Math.round(windowedRailBox.x)).toBe(80);
      await expect.poll(() => readPaddingLeft(header)).toBe(60);

      // Rightbar fullscreen on 56px rail: windowed clears the toggle (60px), native fullscreen restores 10px.
      await page.getByRole("button", { name: "Open right sidebar" }).click();
      const panel = page.locator("[data-sidebar-right-session]");
      await panel.getByRole("button", { name: "Fullscreen", exact: true }).click();
      await expect(panel).toHaveAttribute("data-sidebar-right-panel", "fullscreen");
      const firstStrip = panel.locator("[data-dockkit-host='dock'][data-dockkit-column='0'] [data-window-drag]").first();
      await expect.poll(() => readPaddingLeft(firstStrip)).toBe(60);

      await setFullscreen(true);
      await expect(frame).toHaveAttribute("data-window-fullscreen", "true");
      await expect.poll(() => readPaddingLeft(firstStrip)).toBe(10);
      await panel.getByRole("button", { name: "Exit fullscreen" }).click();

      // Narrow Split-View (< 767px, zero-width sidebar): fullscreen clears only the 14..42px toggle (10 + 38 = 48px).
      await page.setViewportSize({ width: 720, height: 900 });
      await expect(frame).toHaveAttribute("data-sidebar-zero", "true");
      const narrowFullscreenToggle = (await toggle.boundingBox())!;
      expect(Math.round(narrowFullscreenToggle.x)).toBe(14);
      await expect.poll(() => readPaddingLeft(header)).toBe(48);

      await setFullscreen(false);
      await expect.poll(() => readPaddingLeft(header)).toBe(110);
    } finally {
      try { if (!page.isClosed()) await page.goto("about:blank"); }
      finally { await bridge.close(); await rm(directory, { recursive: true, force: true }); }
    }
  });

  test("initializes in fullscreen position when page loads inside an already fullscreen window", async ({ page }) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-macos-fullscreen-init-"));
    const { host } = terminalHost(directory);
    const bridge = await startBridge(
      host,
      fileURLToPath(new URL("../../web/dist/", import.meta.url)),
      new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    );
    await page.addInitScript(() => {
      localStorage.setItem("pi-web-locale", "en");
      Object.defineProperty(window, "piDesktopWindow", {
        value: {
          getState: async () => ({ fullscreen: true }),
          onChange: () => () => {},
        },
      });
    });

    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(bridge.url);

      const frame = page.locator("[data-desktop-titlebar='macos']");
      const toggle = page.locator("[data-sidebar-toggle]");
      await expect(frame).toHaveAttribute("data-window-fullscreen", "true");
      const box = (await toggle.boundingBox())!;
      expect(Math.round(box.x)).toBe(14);
    } finally {
      try { if (!page.isClosed()) await page.goto("about:blank"); }
      finally { await bridge.close(); await rm(directory, { recursive: true, force: true }); }
    }
  });
});
