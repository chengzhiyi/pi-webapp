import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge, type BridgeHost } from "../../src/host/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import type { SessionView, ViewMessage } from "../../src/host/server/sessions/view.ts";

function buildLongMessages(prefix: string, turnCount: number): ViewMessage[] {
  const messages: ViewMessage[] = [];
  const base = Date.now() - turnCount * 10_000;
  for (let i = 1; i <= turnCount; i++) {
    messages.push(
      {
        id: `${prefix}-u-${i}`,
        role: "user",
        timestamp: new Date(base + i * 2_000).toISOString(),
        blocks: [{ kind: "text", text: `${prefix} user turn ${i}` }],
      },
      {
        id: `${prefix}-a-${i}`,
        role: "assistant",
        timestamp: new Date(base + i * 2_000 + 1_000).toISOString(),
        blocks: [
          { kind: "toolCall", toolCallId: `${prefix}-call-${i}`, toolName: "bash", text: JSON.stringify({ command: `echo ${i}` }) },
          { kind: "text", text: `### ${prefix} reply ${i}\n\nParagraph with **markdown** and \`inline_code_${i}\`.\n\n\`\`\`ts\nexport const turn_${i} = ${i};\n\`\`\`` },
        ],
        usage: { input: 500, output: 120, cacheRead: 400, cacheWrite: 0, totalTokens: 1020, cost: 0.001 },
        model: "example/model",
      },
      {
        id: `${prefix}-r-${i}`,
        role: "tool",
        toolCallId: `${prefix}-call-${i}`,
        toolName: "bash",
        timestamp: new Date(base + i * 2_000 + 1_200).toISOString(),
        blocks: [{ kind: "text", text: `tool output ${i} ${"x".repeat(4096)}` }],
      },
    );
  }
  return messages;
}

test("long conversation switch renders windowed turns quickly, expands earlier turns, and avoids redundant global fetches", async ({ page }) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-perf-browser-"));
  const sessions: Record<string, SessionView> = {
    "chat-a": {
      schemaVersion: 1, sessionId: "chat-a", cwd, name: "Long chat A",
      model: "example/model", thinkingLevel: "off", thinkingLevels: ["off"], idle: true, contextUsage: null,
      messages: buildLongMessages("A", 90), pluginEntries: [],
    },
    "chat-b": {
      schemaVersion: 1, sessionId: "chat-b", cwd, name: "Long chat B",
      model: "example/model", thinkingLevel: "off", thinkingLevels: ["off"], idle: true, contextUsage: null,
      messages: buildLongMessages("B", 75), pluginEntries: [],
    },
  };
  let activeId: "chat-a" | "chat-b" = "chat-a";
  let pluginManagementRequests = 0;
  let hostedPluginsRequests = 0;

  const host: BridgeHost = {
    snapshot: () => sessions[activeId]!,
    sessionMeta: () => ({ sessionId: activeId, cwd, idle: true }),
    models: () => [{ provider: "example", id: "model", name: "Example" }],
    send() {},
    abort() {},
    async newSession() {},
    async setModel() {},
    async setThinkingLevel() {},
    config: () => ({ projectTrusted: false, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    async updateConfig() { return this.config(); },
    async workspaces() {
      return {
        items: [{ id: "ws-1", path: cwd, title: "Perf workspace" }],
        activeId: "ws-1",
        sessions: [
          { id: "chat-a", workspaceId: "ws-1", path: null, name: "Long chat A", modified: new Date().toISOString(), idle: true },
          { id: "chat-b", workspaceId: "ws-1", path: null, name: "Long chat B", modified: new Date().toISOString(), idle: true },
        ],
      };
    },
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession(_workspaceId, id) {
      activeId = id === "chat-b" ? "chat-b" : "chat-a";
      bridge.publish({ type: "snapshot", session: sessions[activeId]! });
    },
  };

  const bridge = await startBridge(
    host,
    fileURLToPath(new URL("../../web/dist/", import.meta.url)),
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(cwd, "plugins.json") },
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/plugin-management") pluginManagementRequests++;
    if (pathname === "/api/hosted-plugins") hostedPluginsRequests++;
  });
  await page.addInitScript(() => { localStorage.setItem("pi-web-locale", "en"); });
  await page.setViewportSize({ width: 1280, height: 860 });

  try {
    await page.goto(bridge.url);
    const turns = page.locator(".pi-turn");
    await expect(turns).toHaveCount(30);
    await expect(page.getByText("A reply 90", { exact: false })).toBeVisible();
    await expect(page.locator(".pi-earlier-turns-btn")).toBeVisible();

    // Scrolling near the top auto-expands the next batch of 30 turns while preserving scroll anchor.
    await page.locator("[data-conversation-scroll]").evaluate((el) => {
      el.scrollTop = 500;
      el.dispatchEvent(new Event("scroll"));
      el.scrollTop = 20;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect(turns).toHaveCount(60);

    // Clicking the earlier-turns button loads the remaining 30 turns.
    await page.locator(".pi-earlier-turns-btn").evaluate((btn: HTMLElement) => btn.click());
    await expect(turns).toHaveCount(90);
    await expect(page.locator(".pi-earlier-turns-btn")).toHaveCount(0);

    // Switching to another long conversation resets the window to 30 turns and completes quickly.
    const switchStart = performance.now();
    await page.getByRole("button", { name: "Long chat B", exact: true }).click();
    await expect(page.getByText("B reply 75", { exact: false })).toBeVisible();
    const switchMs = performance.now() - switchStart;
    await expect(turns).toHaveCount(30);
    expect(switchMs).toBeLessThan(1_500);

    // Switching back resets again and does not re-fetch global /api/plugin-management or /api/hosted-plugins.
    await page.getByRole("button", { name: "Long chat A", exact: true }).click();
    await expect(page.getByText("A reply 90", { exact: false })).toBeVisible();
    await expect(turns).toHaveCount(30);
    expect(pluginManagementRequests).toBe(1);
    expect(hostedPluginsRequests).toBeLessThanOrEqual(1);

    // Trajectory tab renders cleanly and caps inline tool result previews instead of dumping multi-KB text into table cells.
    await page.getByRole("tab", { name: "Trajectory", exact: true }).click();
    const firstResultCell = page.locator("table[aria-label='Trajectory records'] tbody tr[data-kind='tool']").first();
    await expect(firstResultCell).toBeVisible();
    const cellTextLength = await firstResultCell.evaluate((el) => el.textContent?.length ?? 0);
    expect(cellTextLength).toBeLessThan(600);
    expect(errors).toEqual([]);
  } finally {
    await bridge.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
