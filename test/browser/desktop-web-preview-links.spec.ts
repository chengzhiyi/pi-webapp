import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "../../src/host/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import type { WebPreviewDesktop } from "../../src/plugins/builtin/web-preview/client/desktop-api.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

for (const desktop of [true, false]) test(`conversation links ${desktop ? "prefer desktop Web Preview" : "keep normal browser behavior"}`, async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-preview-links-"));
  // A real HTTP endpoint also works for Chromium's detached background tab on modifier-click.
  const destination = createServer((_request, response) => response.end("Browser destination"));
  const listening = once(destination, "listening");
  destination.listen(0, "127.0.0.1");
  await listening;
  const origin = `http://127.0.0.1:${(destination.address() as AddressInfo).port}`;
  const pr = `${origin}/pull/115`;
  const ci = `${origin}/actions/runs/42?check=build#details`;
  const { host } = terminalHost(directory);
  const session = { ...host.snapshot(), messages: [
    { id: "reply", role: "assistant" as const, timestamp: new Date().toISOString(),
      blocks: [{ kind: "text" as const, text: `[View PR](${pr}) · [View CI](${ci})` }] },
  ] };
  host.snapshot = () => session;
  let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
  try {
    bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)), new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), { pluginSettingsFile: join(directory, "plugins.json") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(desktop => {
      localStorage.setItem("pi-web-locale", "en");
      if (!desktop) return;
      const opens: { id: string; url: string }[] = [];
      const api: WebPreviewDesktop = {
        async open(id, url) { opens.push({ id, url }); return { status: "ready", url, canGoBack: opens.length > 1, canGoForward: false }; },
        async command() { return { status: "idle", url: "", canGoBack: false, canGoForward: false }; },
        layout() {}, close() {}, onState() { return () => {}; },
      };
      Object.assign(window, { piWebPreview: api, previewOpens: opens });
    }, desktop);
    await page.goto(bridge.url);
    const prLink = page.getByRole("link", { name: "View PR" });
    const ciLink = page.getByRole("link", { name: "View CI" });
    const tab = page.getByRole("tab", { name: "Web Preview" });
    const address = page.getByRole("textbox", { name: "Search or enter a URL" });
    if (desktop) {
      await expect(tab).toHaveCount(0);
      await prLink.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expect(address).toHaveValue(pr);
      await expect(page.getByText("Preview ready")).toBeAttached();
      await page.getByRole("button", { name: "New tab", exact: true }).click();
      await expect(tab).toHaveAttribute("aria-selected", "false");
      await ciLink.focus();
      await ciLink.press("Enter");
      await expect(tab).toHaveCount(1);
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expect(address).toHaveValue(ci);
      expect(page.context().pages()).toHaveLength(1);
    }
    // Native desktop handles the normal popup path by asking before opening the OS browser.
    const [popup] = await Promise.all([
      page.context().waitForEvent("page"),
      prLink.click(desktop ? { modifiers: ["ControlOrMeta"] } : {}),
    ]);
    await expect(popup).toHaveURL(pr);
    await popup.close();
    if (desktop) {
      const opens = await page.evaluate(() => Reflect.get(window, "previewOpens") as { id: string; url: string }[]);
      expect(opens.map(open => open.url)).toEqual([pr, ci]);
      expect(opens[0].id).toBe(opens[1].id);
      await expect(address).toHaveValue(ci);
    } else await expect(tab).toHaveCount(0);
  } finally {
    await bridge?.close();
    await new Promise<void>(resolve => destination.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
