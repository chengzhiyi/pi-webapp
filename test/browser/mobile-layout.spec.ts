import { test, expect, type Page } from "@playwright/test";
import { emptyHosted } from "../helpers/empty-hosted.ts";
import { fileURLToPath } from "node:url";
import { startBridge, type Bridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";

async function startMobileFixture(page: Page) {
  const items = [{ id: "w1", path: "/workspace/mobile-demo", title: "Mobile Demo" }];
  const sessions = [{
    id: "s1",
    workspaceId: "w1",
    path: null,
    name: "A very long mobile conversation title that should truncate without clipping header actions",
    modified: "2026-12-21T14:00:00Z",
    idle: true,
  }];
  const snapshot = (): SessionView => ({
    schemaVersion: 1,
    sessionId: "s1",
    cwd: "/workspace/mobile-demo",
    name: sessions[0]!.name,
    model: "example/gemini-pro",
    thinkingLevel: "off",
    thinkingLevels: ["off", "low", "high"],
    idle: true,
    contextUsage: null,
    messages: [
      {
        id: "m1",
        role: "user",
        timestamp: "2026-12-21T14:00:00.000Z",
        blocks: [{ kind: "text", text: "Hello from iPhone" }],
      },
      {
        id: "m2",
        role: "assistant",
        timestamp: "2026-12-21T14:00:05.000Z",
        blocks: [{ kind: "text", text: "Hi! What can I help you with?" }],
      },
    ],
    pluginEntries: [],
  });
  const host: BridgeHost = {
    hosted: emptyHosted,
    snapshot,
    models: () => [{ provider: "example", id: "gemini-pro", name: "Gemini Pro" }],
    commands: () => [],
    send() {},
    abort() {},
    async newSession() {},
    async newSessionInWorkspace() { return "s1"; },
    async selectSession() {},
    async setModel() {},
    async setThinkingLevel() {},
    config: () => ({ projectTrusted: true, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    async updateConfig() { return this.config(); },
    async workspaces() { return { items, sessions, activeId: "w1" }; },
    async addWorkspace() { return "s1"; },
    async selectWorkspace() {},
    async removeWorkspace() {},
    async sessionTree() {
      return {
        sessionId: "s1",
        currentLeafId: "m2",
        canNavigate: true,
        roots: [],
      };
    },
  };
  const bridge: Bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  await page.goto(bridge.url);
  await expect(page.getByRole("textbox")).toBeEnabled();
  return { bridge };
}

test.describe("mobile viewport responsive shell", () => {
  test.use({ hasTouch: true });

  test("uses full width on 390x844 without clipping header controls or overflowing", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { bridge } = await startMobileFixture(page);
    try {
      // Collapsed 56px icon rail is hidden on phones; conversation spans full width.
      const frame = page.locator("[data-sidebar-zero]");
      await expect(frame).toBeVisible();
      const header = page.locator("header").first();
      const headerBox = (await header.boundingBox())!;
      expect(Math.round(headerBox.width)).toBe(390);
      expect(Math.round(headerBox.x)).toBe(0);

      // Every visible topbar control fits cleanly within 0..390 with zero horizontal clipping.
      for (const control of [
        page.locator("[data-sidebar-toggle]"),
        page.getByRole("tab", { name: /对话|Chat/ }),
        page.getByRole("tab", { name: /轨迹|Trajectory/ }),
        page.getByRole("button", { name: /打开会话树|Open session tree/ }),
        page.locator("[data-sidebar-right-expand]"),
      ]) {
        await expect(control).toBeVisible();
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390.5);
      }

      // No horizontal page overflow and composer is visible inside the viewport.
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
      expect(overflow.scrollHeight).toBeLessThanOrEqual(overflow.innerHeight + 1);

      const textboxBox = (await page.getByRole("textbox").boundingBox())!;
      expect(textboxBox.x).toBeGreaterThanOrEqual(0);
      expect(textboxBox.x + textboxBox.width).toBeLessThanOrEqual(390);
      expect(textboxBox.y + textboxBox.height).toBeLessThanOrEqual(844);

      await page.screenshot({ path: testInfo.outputPath("mobile-390-chat.png"), animations: "disabled" });

      // Drawer opens via top-left toggle, covers cleanly, and Escape returns focus.
      await page.locator("[data-sidebar-toggle]").click();
      const drawer = page.getByRole("dialog", { name: /对话管理|Conversation navigation/ });
      await expect(drawer).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("mobile-390-drawer.png"), animations: "disabled" });
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);
      await expect(page.locator("[data-sidebar-toggle]")).toBeFocused();

      // Rightbar opens fullscreen on mobile and hides the background mobile drawer button.
      await page.locator("[data-sidebar-right-expand]").click();
      const rightPanel = page.locator("[data-sidebar-right-session]");
      await expect(rightPanel).toHaveAttribute("data-sidebar-right-panel", "fullscreen");
      await expect(page.locator("[data-sidebar-toggle]")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("mobile-390-panel.png"), animations: "disabled" });
    } finally {
      await bridge.close();
    }
  });
});
