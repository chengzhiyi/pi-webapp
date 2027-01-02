import { expect, test } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import type { SessionView, ViewMessage } from "../../src/server/sessions/view.ts";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import { emptyHosted } from "../helpers/empty-hosted.ts";

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

for (const theme of ["light", "dark"]) test(`tool progress can be collapsed during a live turn (${theme})`, async ({ page }, testInfo) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-process-browser-"));
  const timestamp = new Date().toISOString();
  const prompt: ViewMessage = { id: "prompt", role: "user", timestamp, blocks: [{ kind: "text", text: "请检查项目文档" }] };
  const reply = (text: string, toolCount = 1): ViewMessage => ({
    id: "stream", role: "assistant", timestamp,
    blocks: [
      ...Array.from({ length: toolCount }, (_, i) => ({ kind: "toolCall" as const, toolName: "read", toolCallId: `call-${i}`, text: JSON.stringify({ path: ["README.md", "CHANGELOG.md"][i] }) })),
      { kind: "text", text },
    ],
  });
  let session: SessionView = {
    schemaVersion: 1, sessionId: "process", cwd, name: "工具调用折叠验证", model: "example/model",
    thinkingLevel: "off", thinkingLevels: ["off"], idle: false, contextUsage: null,
    messages: [prompt], pluginEntries: [], streaming: reply("我正在检查项目文档。"),
  };
  const probeCall = { kind: "toolCall" as const, toolName: "process_probe", toolCallId: "probe-call", text: "{}" };
  const plugin = { id: "@example/process-probe", client: "/plugins/process-probe/client.js" };
  const host: BridgeHost = {
    snapshot: () => session, models: () => [{ provider: "example", id: "model", name: "Example" }], hosted: emptyHosted,
    plugins: () => ({ plugins: [plugin], errors: [] }),
    pluginAsset: async path => path === plugin.client ? {
      type: "text/javascript; charset=utf-8",
      bytes: Buffer.from(`export default {
        id: ${JSON.stringify(plugin.id)}, apiVersion: 1, activate() {},
        slots: [{ slot: "turn.tail", id: "ready", component: () =>
          globalThis.__PI_WEBAPP_REACT__.createElement("span", { hidden: true, "data-testid": "process-probe-ready" }) }],
        workbench: {
          apiVersion: 1, panels: [],
          toolViews: [{ tools: [${JSON.stringify(probeCall.toolName)}], component: () => "插件工具卡片" }],
        },
      };`),
    } : null,
    send() {}, abort() {}, async newSession() {}, async setModel() {}, async setThinkingLevel() {},
    config: () => ({ projectTrusted: false, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    async updateConfig() { return this.config(); },
    async workspaces() { return { items: [], activeId: null, sessions: [] }; },
    async addWorkspace() {}, async selectWorkspace() {}, async newSessionInWorkspace() {}, async removeWorkspace() {}, async selectSession() {},
  };
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)), new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), { pluginSettingsFile: join(cwd, "preferences.json") });
  try {
    await page.addInitScript(theme => {
      localStorage.setItem("pi-web-locale", "zh");
      localStorage.setItem("pi-web-theme", theme);
    }, theme);
    await page.goto(bridge.url);
    const turn = page.locator('[data-conversation-scroll] [data-turn="1"]');
    const summary = turn.getByRole("button", { name: /^\d+ 次工具调用$/ });
    const details = turn.locator(".pi-turn-process-content");
    const stop = page.getByRole("button", { name: "暂停执行", exact: true });
    await expect(turn.getByTestId("process-probe-ready")).toBeAttached();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await expect(details).toBeVisible();
    await expect(stop).toBeInViewport();
    await expect(summary).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("running-expanded.png"), animations: "disabled" });

    await summary.tap();
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(details).toHaveCount(0);
    await expect(stop).toBeEnabled();

    // New calls and text must remain visible via the count/answer without reopening the list.
    const more = reply("已检查说明文档，正在核对更新记录。", 2);
    session = { ...session, streaming: more };
    bridge.publish({ type: "stream", message: more });
    await expect(turn.getByText("已检查说明文档，正在核对更新记录。", { exact: true })).toBeVisible();
    await expect(summary).toHaveText("2 次工具调用");
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(details).toHaveCount(0);
    await expect(summary).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("running-collapsed.png"), animations: "disabled" });

    // The disclosure still works in both directions while busy.
    await summary.tap();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await expect(details).toBeVisible();
    await summary.tap();
    await expect(summary).toHaveAttribute("aria-expanded", "false");

    // A first plugin tool changes the React key for the turn without changing the user turn itself.
    const withPlugin = { ...more, blocks: [probeCall, ...more.blocks] };
    session = { ...session, streaming: withPlugin };
    bridge.publish({ type: "stream", message: withPlugin });
    await expect(turn.getByText("插件工具卡片", { exact: true })).toBeVisible();
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(details).toHaveCount(0);

    const answer = reply("已检查完毕。", 2);
    session = { ...session, streaming: null, messages: [prompt, { ...answer, blocks: [probeCall, ...answer.blocks], id: "answer" }] };
    bridge.publish({ type: "snapshot", session });
    await expect(turn.getByText("已检查完毕。", { exact: true })).toBeVisible();
    await expect(stop).toBeVisible();
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    session = { ...session, idle: true };
    bridge.publish({ type: "snapshot", session });
    await expect(stop).toHaveCount(0);
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await summary.tap();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await expect(details).toBeVisible();
  } finally {
    await bridge.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
