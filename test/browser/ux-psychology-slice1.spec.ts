import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import type { SessionView, ViewMessage } from "../../src/server/sessions/view.ts";
import type { HostedExecuteApproval, HostedPluginCard } from "../../src/contracts/hosted-plugins.ts";

test("UX Slice 1: workspace anchor, friendly Branches button, live stage, retry/branch actions, guide discover CTA, and approval card", async ({ page }) => {
  test.setTimeout(60_000);
  const root = await mkdtemp(join(tmpdir(), "pi-ux-slice1-"));
  const screenshotDir = process.env.PI_UX_SCREENSHOT_DIR;
  const sentPrompts: string[] = [];
  let treeRequests = 0;
  const decisions: Array<{ id: string; decision: "allow" | "deny" }> = [];
  const message = (id: string, text: string, role: ViewMessage["role"] = "assistant"): ViewMessage => ({
    id,
    role,
    timestamp: new Date().toISOString(),
    blocks: [{ kind: "text", text }],
  });

  let approvals: HostedExecuteApproval[] = [];
  const officialCard: HostedPluginCard = {
    pluginId: "@chengzhiyi/pi-excalidraw",
    name: "Excalidraw",
    official: true,
    installed: false,
    enabled: false,
    phase: "disabled",
    version: "0.2.0",
    description: { zh: "绘制、编辑手绘图表", en: "Draw and edit hand-drawn diagrams" },
    contribution: {
      entry: { label: "Excalidraw", description: { zh: "手绘白板", en: "Whiteboard" }, kind: "editor", category: "design" },
      panels: ["editor"],
      artifactTools: [],
      toolViews: [],
      panelAlias: { prefix: "drawing:", kind: "editor", title: "Excalidraw" },
    },
  };
  let pluginState = { ...officialCard };

  let session: SessionView = {
    schemaVersion: 1,
    sessionId: "ux-session",
    cwd: join(root, "design-studio"),
    name: "官网改版与画布协同方案",
    model: "openai/gpt-5",
    thinkingLevel: "off",
    thinkingLevels: ["off", "medium"],
    idle: true,
    contextUsage: null,
    messages: [
      message("u-1", "请帮我梳理首页改版要点", "user"),
      { ...message("a-1", "已整理核心改版要点：\n\n1. 突出核心价值\n2. 缩短操作路径"), model: "openai/gpt-5" },
    ],
    pluginEntries: [],
    streaming: null,
  };

  const host: BridgeHost = {
    snapshot: () => session,
    models: () => [
      { provider: "openai", id: "gpt-5", name: "GPT-5" },
      { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
    ],
    commands: () => [],
    hosted: {
      inventory: async () => ({ plugins: [pluginState], approvals }),
      manage: async (input) => {
        if (input.operation === "install") {
          pluginState = { ...pluginState, installed: true };
        } else if (input.operation === "enable") {
          pluginState = { ...pluginState, installed: true, enabled: true, phase: "active" };
        } else if (input.operation === "disable") {
          pluginState = { ...pluginState, enabled: false, phase: "disabled" };
        }
        return { plugins: [pluginState], approvals };
      },
      discover: async () => ({
        offline: false,
        items: [
          {
            pluginId: officialCard.pluginId,
            name: officialCard.name,
            description: officialCard.description!,
            version: "0.2.0",
            hostRange: ">=0.1.0 <1.0.0",
            category: "design",
            frontendMode: "iframe",
            official: true,
            installed: pluginState.installed,
            enabled: pluginState.enabled,
          },
        ],
      }),
      action: async () => ({ ok: true }),
      decide: async (id, allow) => {
        decisions.push({ id, decision: allow ? "allow" : "deny" });
        approvals = approvals.filter((item) => item.id !== id);
        return { plugins: [pluginState], approvals };
      },
      views: async () => ({ views: [] }),
      asset: async () => null,
    },
    async send(_id, text) {
      sentPrompts.push(text);
      session = {
        ...session,
        idle: false,
        messages: [...session.messages, message(`u-${session.messages.length + 1}`, text, "user")],
      };
      bridge.publish({ type: "snapshot", session });
    },
    abort() {
      session = { ...session, idle: true, streaming: null };
      bridge.publish({ type: "snapshot", session });
    },
    async newSession() {},
    async setModel(provider, id) {
      session = { ...session, model: `${provider}/${id}` };
      bridge.publish({ type: "snapshot", session });
    },
    async setThinkingLevel() {},
    async sessionTree() {
      treeRequests += 1;
      return {
        sessionId: "ux-session",
        canNavigate: true,
        canAbortSummary: false,
        currentLeafId: "a-1",
        roots: [
          {
            id: "u-1",
            parentId: null,
            kind: "user" as const,
            timestamp: new Date().toISOString(),
            text: "请帮我梳理首页改版要点",
            children: [
              {
                id: "a-1",
                parentId: "u-1",
                kind: "assistant" as const,
                timestamp: new Date().toISOString(),
                text: "已整理核心改版要点",
                children: [],
              },
            ],
          },
        ],
      };
    },
    config: () => ({
      projectTrusted: false,
      global: { packages: [], extensions: [], skills: [] },
      project: { packages: [], extensions: [], skills: [] },
      installed: { packages: [], extensions: [], skills: [] },
    }),
    async updateConfig() { return this.config(); },
    async workspaces() {
      return {
        items: [{ id: "ws-1", title: "design-studio", path: join(root, "design-studio"), available: true }],
        activeId: "ws-1",
        sessions: [{ id: "ux-session", workspaceId: "ws-1", path: null, name: session.name, modified: new Date().toISOString(), idle: session.idle }],
      };
    },
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
  };

  const bridge = await startBridge(
    host,
    fileURLToPath(new URL("../../web/dist/", import.meta.url)),
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
  );
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  try {
    await page.addInitScript(() => {
      localStorage.setItem("pi-web-locale", "zh");
      localStorage.setItem("pi-web-theme", "light");
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);

    // 1. Header workspace anchor + friendly Branches button
    const wsAnchor = page.locator("[data-header-workspace]");
    await expect(wsAnchor).toBeVisible();
    await expect(wsAnchor).toContainText("design-studio");
    const treeButton = page.getByRole("button", { name: "打开会话树 (/tree)", exact: true });
    await expect(treeButton).toHaveText("分支");

    // 2. TurnActions: Branch opens session tree; Retry re-sends prompt
    const branchBtn = page.locator("[data-turn-branch]").last();
    await expect(branchBtn).toBeVisible();
    await branchBtn.click();
    await expect.poll(() => treeRequests).toBe(1);
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");

    const retryBtn = page.locator("[data-turn-retry]").last();
    await expect(retryBtn).toBeVisible();
    await retryBtn.click();
    await expect.poll(() => sentPrompts.at(-1)).toBe("请帮我梳理首页改版要点");

    // 3. Live activity stage detail + running shortcut hint
    const thinkingStream: ViewMessage = { id: "stream", role: "assistant", timestamp: new Date().toISOString(), blocks: [{ kind: "thinking", text: "" }] };
    session = { ...session, idle: false, streaming: thinkingStream };
    bridge.publish({ type: "stream", message: thinkingStream });
    await expect(page.locator("[data-agent-activity] [role='status']")).toHaveText("正在思考");
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "00-light-running-stop-solo.png") });
    }

    const editor = page.getByRole("textbox", { name: "给当前 Pi 会话发送消息" });
    await editor.fill("顺便补充移动端方案");
    await expect(page.locator("[data-running-hint]")).toBeVisible();
    await expect(page.locator("[data-running-hint]")).toContainText("排队");
    await expect(page.locator("[data-running-hint]")).toContainText("插话引导");
    if (screenshotDir) {
      await page.waitForTimeout(180);
      await page.screenshot({ path: join(screenshotDir, "01-light-running-and-header.png") });
    }
    await editor.fill("");

    // 4. ModelErrorCard with Retry & Switch model actions
    const errorPayload = '429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit reached"},"request_id":"req_ux_1"}';
    session = {
      ...session,
      idle: true,
      streaming: null,
      messages: [...session.messages, { id: "err-1", role: "assistant", timestamp: new Date().toISOString(), blocks: [], error: errorPayload }],
    };
    bridge.publish({ type: "snapshot", session });
    const errorCard = page.locator(".pi-model-error");
    await expect(errorCard).toBeVisible();
    await expect(errorCard.locator("[data-model-error-retry]")).toBeVisible();
    await expect(errorCard.locator("[data-model-error-switch]")).toBeVisible();

    // Also show redesigned ExecuteApprovalPrompt at top-right (non-overlapping bottom-right floating composer)
    const approvalId1 = "11111111-1111-4111-8111-111111111111";
    const approvalId2 = "22222222-2222-4222-8222-222222222222";
    approvals = [{ id: approvalId1, pluginId: "@chengzhiyi/pi-video", sessionId: "ux-session", title: "渲染演示视频" }];
    bridge.publish({ type: "hosted_plugins_changed" });
    const approvalDialog = page.locator("[data-execute-approval-stack] [role='alertdialog']");
    await expect(approvalDialog).toBeVisible();
    const box = await approvalDialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeLessThan(120);

    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "02-light-error-card-and-approval.png") });
    }

    // Test Switch model button opens model selector
    await errorCard.locator("[data-model-error-switch]").click();
    await expect(page.getByText("Claude Sonnet 4")).toBeVisible();
    await page.keyboard.press("Escape");

    // Dismiss approval cleanly
    await approvalDialog.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(() => decisions.length).toBe(1);
    expect(decisions[0]).toEqual({ id: approvalId1, decision: "deny" });

    // 5. Rightbar guide -> Discover more interactive plugins CTA -> official install auto-enables + Open now toast
    await page.getByRole("button", { name: "打开右侧边栏", exact: true }).click();
    const discoverCta = page.locator("[data-guide-discover-cta]");
    await expect(discoverCta).toBeVisible();
    await page.waitForTimeout(350);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "03-light-guide-discover-cta.png") });
    }
    await discoverCta.click();
    await expect(page.locator("[data-hosted-discover]")).toBeVisible();
    const card = page.locator(`[data-discover-card="${officialCard.pluginId}"]`);
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "安装", exact: true }).click();
    const toast = page.locator("[data-toast-viewport]").getByRole("status").filter({ hasText: "已安装并启用 Excalidraw" });
    await expect(toast).toBeVisible();
    await expect(toast.getByRole("button", { name: "立即打开", exact: true })).toBeVisible();
    expect(pluginState.installed).toBe(true);
    expect(pluginState.enabled).toBe(true);

    // 6. Dark theme visual capture of header + error card + approval prompt + opened plugin tab
    await toast.getByRole("button", { name: "立即打开", exact: true }).click();
    await page.evaluate(() => {
      localStorage.setItem("pi-web-theme", "dark");
      document.body.setAttribute("data-ds-dark-theme", "");
    });
    approvals = [{ id: approvalId2, pluginId: "@chengzhiyi/pi-video", sessionId: "ux-session", title: "导出成片" }];
    bridge.publish({ type: "hosted_plugins_changed" });
    await expect(page.locator("[data-execute-approval-stack] [role='alertdialog']")).toBeVisible();
    await page.waitForTimeout(350);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "04-dark-full-state.png") });
    }

    expect(errors).toEqual([]);
  } finally {
    await page.close();
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});
