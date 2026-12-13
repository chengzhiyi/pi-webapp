/** Rebuild web assets first, then run:
 *   PI_WEB_TEST_CHROME=true node --experimental-strip-types scripts/docs/capture-docs.ts
 * Captures updated EN and ZH user-guide screenshots against the current UI using seeded demo data.
 * No provider login, model requests, user sessions, or private repositories are accessed.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium, expect, type Page } from "@playwright/test";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import type { SessionTreeView, SessionView } from "../../src/contracts/bridge-contract.ts";
import { OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import type { WebPreviewDesktop } from "../../src/plugins/builtin/web-preview/client/desktop-api.ts";

type Locale = "en" | "zh";

const docsImagesRoot = fileURLToPath(new URL("../../website/public/images/", import.meta.url));
const shippingBefore = `export type ShippingTier = "standard" | "express";

export interface ShippingInput {
  subtotalCents: number;
  tier?: ShippingTier;
}

export const FREE_SHIPPING_CENTS = 5_000;
const STANDARD_FEE_CENTS = 599;
const EXPRESS_FEE_CENTS = 1_499;

export function calculateShipping({ subtotalCents, tier = "standard" }: ShippingInput): number {
  if (tier === "express") return EXPRESS_FEE_CENTS;
  if (subtotalCents > FREE_SHIPPING_CENTS) return 0;
  return STANDARD_FEE_CENTS;
}
`;
const shippingAfter = shippingBefore
  .replace("if (subtotalCents > FREE_SHIPPING_CENTS) return 0;", "if (subtotalCents >= FREE_SHIPPING_CENTS) return 0;")
  .replace("export function calculateShipping", "/** Orders of $50.00 or more qualify for free standard shipping. */\nexport function calculateShipping");

const discountTs = `export interface DiscountRule {
  minSubtotalCents: number;
  percentOff: number;
}

export function applyTieredDiscount(subtotalCents: number, rules: readonly DiscountRule[]): number {
  const best = [...rules]
    .filter(rule => subtotalCents >= rule.minSubtotalCents)
    .sort((a, b) => b.percentOff - a.percentOff)[0];
  if (!best) return subtotalCents;
  return Math.round(subtotalCents * (1 - best.percentOff / 100));
}
`;

const summaryTsx = `import { calculateShipping, FREE_SHIPPING_CENTS } from "../pricing/shipping.ts";

export function CheckoutSummary({ subtotalCents }: { subtotalCents: number }) {
  const shippingCents = calculateShipping({ subtotalCents });
  const remaining = Math.max(0, FREE_SHIPPING_CENTS - subtotalCents);
  return { subtotalCents, shippingCents, totalCents: subtotalCents + shippingCents, remaining };
}
`;

function copy(locale: Locale) {
  if (locale === "zh") {
    return {
      workspace: "pi-checkout",
      sessionTitle: "满 50 美元应该正好免运费",
      userPrompt: "订单正好 50 美元时应该免运费，排查一下为什么 50.00 美元还是被收了运费。",
      assistantReply:
        "找到了。`src/pricing/shipping.ts` 里的免运费判断用了严格大于：\n\n```ts\nif (subtotalCents > FREE_SHIPPING_CENTS) return 0;\n```\n\n50.00 美元不大于阈值，所以仍按标准运费计费。已改为 `>=` 并补充了 `test/pricing.test.mjs` 回归用例。",
      altUserPrompt: "先改成直接返回免运费券折扣？",
      altAssistantReply: "如果要保留固定门槛，不建议改成优惠券逻辑；直接修正比较运算符更简单且无副作用。",
      labelText: "边界修复",
      openRightbar: "打开右侧边栏",
      newTab: "新标签页",
      startFiles: "工作区文件",
      startGit: "Git 改动",
      startTerminal: "打开终端",
      startPreview: "网页预览",
      pluginsNav: "插件",
      settingsNav: "Pi 设置",
      modelsNav: "模型",
      addProviderClose: "关闭",
      addCustomProvider: "＋ 添加自定义提供方",
      toolRow: "1 次工具调用",
      trajectoryTab: "轨迹",
      treeBtn: "/tree",
      fileModified: "src/pricing/shipping.ts，修改",
      fileDiffRegion: "文件差异",
      fullscreen: "全屏",
      showChat: "展开对话",
      hideChat: "收起对话",
    };
  }
  return {
    workspace: "pi-checkout",
    sessionTitle: "Free shipping should start at exactly $50",
    userPrompt: "Free shipping should start at exactly $50. Find out why an order of $50.00 is still charged.",
    assistantReply:
      "Found it. In `src/pricing/shipping.ts` the free-shipping check uses a strict comparison:\n\n```ts\nif (subtotalCents > FREE_SHIPPING_CENTS) return 0;\n```\n\nAn order of $50.00 is not strictly greater than the threshold, so standard shipping still applies. Updated to `>=` and added regression coverage in `test/pricing.test.mjs`.",
    altUserPrompt: "Should we model this as a coupon instead?",
    altAssistantReply: "Keeping the threshold comparison in `calculateShipping` is simpler than introducing a coupon rule.",
    labelText: "boundary-fix",
    openRightbar: "Open right sidebar",
    newTab: "New tab",
    startFiles: "Workspace files",
    startGit: "Git changes",
    startTerminal: "Open terminal",
    startPreview: "Web Preview",
    pluginsNav: "Plugins",
    settingsNav: "Pi Settings",
    modelsNav: "Models",
    addProviderClose: "Close",
    addCustomProvider: "＋ Add custom provider",
    toolRow: "1 tool calls",
    trajectoryTab: "Trajectory",
    treeBtn: "/tree",
    fileModified: "src/pricing/shipping.ts, Modified",
    fileDiffRegion: "File diff",
    fullscreen: "Fullscreen",
    showChat: "Show conversation",
    hideChat: "Hide conversation",
  };
}

function buildTree(locale: Locale): SessionTreeView {
  const c = copy(locale);
  const t0 = "2026-12-06T09:20:00.000Z";
  const t1 = "2026-12-06T09:21:00.000Z";
  const t2 = "2026-12-06T09:22:00.000Z";
  const t3 = "2026-12-06T09:23:00.000Z";
  const t4 = "2026-12-06T09:24:00.000Z";
  return {
    sessionId: "docs-demo",
    currentLeafId: "n-reply",
    canNavigate: true,
    roots: [
      {
        id: "n-user",
        parentId: null,
        kind: "user",
        timestamp: t0,
        text: c.userPrompt,
        fullText: c.userPrompt,
        children: [
          {
            id: "n-alt-user",
            parentId: "n-user",
            kind: "user",
            timestamp: t1,
            text: c.altUserPrompt,
            fullText: c.altUserPrompt,
            children: [
              {
                id: "n-alt-reply",
                parentId: "n-alt-user",
                kind: "assistant",
                timestamp: t2,
                text: c.altAssistantReply,
                fullText: c.altAssistantReply,
                children: [],
              },
            ],
          },
          {
            id: "n-read",
            parentId: "n-user",
            kind: "tool",
            toolName: "read",
            timestamp: t2,
            text: '{"path":"src/pricing/shipping.ts"}',
            fullText: shippingBefore,
            children: [
              {
                id: "n-reply",
                parentId: "n-read",
                kind: "assistant",
                timestamp: t4,
                label: c.labelText,
                labelTimestamp: t3,
                text: c.assistantReply,
                fullText: c.assistantReply,
                children: [],
              },
            ],
          },
        ],
      },
    ],
  };
}

function buildSession(locale: Locale, cwd: string): SessionView {
  const c = copy(locale);
  const t0 = "2026-12-06T09:20:00.000Z";
  const t1 = "2026-12-06T09:20:02.000Z";
  const t2 = "2026-12-06T09:20:04.000Z";
  return {
    schemaVersion: 1,
    sessionId: "docs-demo",
    cwd,
    name: c.sessionTitle,
    model: "demo/demo-model",
    thinkingLevel: "medium",
    thinkingLevels: ["off", "low", "medium", "high"],
    idle: true,
    contextUsage: { tokens: 1064, contextWindow: 128000, percent: 0.8 },
    pluginEntries: [],
    messages: [
      { id: "msg-user", role: "user", timestamp: t0, blocks: [{ kind: "text", text: c.userPrompt }] },
      {
        id: "msg-tool-call",
        role: "assistant",
        timestamp: t1,
        blocks: [
          {
            kind: "toolCall",
            toolCallId: "call-read",
            toolName: "read",
            text: '{"path":"src/pricing/shipping.ts"}',
          },
        ],
      },
      {
        id: "msg-tool-result",
        role: "tool",
        timestamp: t2,
        toolCallId: "call-read",
        toolName: "read",
        isError: false,
        blocks: [{ kind: "text", text: shippingBefore }],
      },
      {
        id: "msg-assistant",
        role: "assistant",
        timestamp: t2,
        usage: { input: 620, output: 144, cacheRead: 300, cacheWrite: 0, totalTokens: 1064, cost: 0.002 },
        blocks: [{ kind: "text", text: c.assistantReply }],
      },
    ],
  };
}

async function createDemoWorkspace(dir: string) {
  const cwd = join(dir, "pi-checkout");
  await mkdir(join(cwd, "src", "pricing"), { recursive: true });
  await mkdir(join(cwd, "src", "ui"), { recursive: true });
  await mkdir(join(cwd, "test"), { recursive: true });
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "pi-checkout", private: true, type: "module", scripts: { test: "node --experimental-strip-types --test test/*.test.mjs" } }, null, 2));
  await writeFile(join(cwd, "README.md"), "# pi-checkout\n\nPricing, shipping, and summary helpers.\n");
  await writeFile(join(cwd, "src", "pricing", "shipping.ts"), shippingBefore);
  await writeFile(join(cwd, "src", "pricing", "discount.ts"), discountTs);
  await writeFile(
    join(cwd, "test", "pricing.test.mjs"),
    `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { calculateShipping } from '../src/pricing/shipping.ts';\n\ntest('orders below $50 pay standard shipping', () => {\n  assert.equal(calculateShipping({ subtotalCents: 2500 }), 599);\n});\n`,
  );
  const git = (...args: string[]) =>
    promisify(execFile)(
      "git",
      ["-c", "user.name=Pi Demo", "-c", "user.email=demo@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd },
    );
  await git("init", "-b", "main");
  await git("add", ".");
  await git("commit", "-m", "Initial checkout pricing helpers");
  await writeFile(
    join(cwd, "test", "pricing.test.mjs"),
    `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { calculateShipping } from '../src/pricing/shipping.ts';\nimport { applyTieredDiscount } from '../src/pricing/discount.ts';\n\ntest('orders below $50 pay standard shipping', () => {\n  assert.equal(calculateShipping({ subtotalCents: 2500 }), 599);\n});\ntest('orders of exactly $50 ship free', () => {\n  assert.equal(calculateShipping({ subtotalCents: 5000 }), 0);\n});\ntest('express shipping stays fixed above threshold', () => {\n  assert.equal(calculateShipping({ subtotalCents: 8000, tier: 'express' }), 1499);\n});\ntest('tiered discount picks highest matching rule', () => {\n  assert.equal(applyTieredDiscount(10000, [{ minSubtotalCents: 5000, percentOff: 10 }, { minSubtotalCents: 10000, percentOff: 20 }]), 8000);\n});\n`,
  );
  await git("add", "test/pricing.test.mjs");
  await writeFile(join(cwd, "src", "pricing", "shipping.ts"), shippingAfter);
  await writeFile(join(cwd, "src", "ui", "CheckoutSummary.tsx"), summaryTsx);
  return cwd;
}

async function shot(page: Page, outDir: string, name: string, locator?: ReturnType<Page["locator"]>) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  const target = locator ?? page;
  await target.screenshot({ path: join(outDir, name), animations: "disabled" });
  console.log(`Captured ${join(outDir, name)}`);
}

async function captureLocale(browser: Awaited<ReturnType<typeof chromium.launch>>, locale: Locale) {
  const dir = await mkdtemp(join(tmpdir(), `pi-docs-${locale}-`));
  const cwd = await createDemoWorkspace(dir);
  const outDir = locale === "zh" ? join(docsImagesRoot, "zh") : docsImagesRoot;
  await mkdir(outDir, { recursive: true });
  const c = copy(locale);
  const session = buildSession(locale, cwd);
  const tree = buildTree(locale);

  const savedEnv = { SHELL: process.env.SHELL, ENV: process.env.ENV };
  process.env.SHELL = "/bin/sh";
  process.env.ENV = join(dir, ".demo-shell");
  await writeFile(process.env.ENV, "PS1='$ '\nexport PS1\nexport NODE_NO_WARNINGS=1\n");

  const host: BridgeHost = {
    snapshot: () => session,
    models: () => [{ provider: "demo", id: "demo-model", name: "demo-model" }],
    async providers() {
      return [
        { id: "anthropic", name: "Anthropic", configured: true, storedCredential: true, methods: ["api_key"] },
        { id: "openai-codex", name: "OpenAI Codex", configured: false, storedCredential: false, methods: ["oauth"] },
      ];
    },
    async providerModels() {
      return {
        provider: "anthropic",
        models: [
          { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000, maxTokens: 16384, input: ["text", "image"], reasoning: true, custom: false, overridden: false },
          { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", contextWindow: 200000, maxTokens: 8192, input: ["text", "image"], reasoning: false, custom: false, overridden: false },
        ],
      };
    },
    send() {},
    abort() {},
    async newSession() {},
    async setModel() {},
    async setThinkingLevel() {},
    config: () => ({ projectTrusted: false, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    async updateConfig() { return this.config(); },
    async workspaces() {
      return {
        items: [{ id: "ship", path: cwd, title: c.workspace }],
        activeId: "ship",
        sessions: [{ id: "docs-demo", workspaceId: "ship", path: null, name: c.sessionTitle, modified: new Date().toISOString() }],
      };
    },
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
    sessionTree: () => tree,
    hosted: {
      inventory: async () => ({
        plugins: OFFICIAL_PLUGINS.map(p => ({
          pluginId: p.id,
          name: p.name,
          icon: p.icon,
          official: true,
          installed: false,
          enabled: false,
          description: p.description,
          phase: "not-installed",
        })),
      }),
      manage: async () => { throw new Error("not used"); },
      action: async () => { throw new Error("not used"); },
      views: async () => ({ viewToken: "docs", commands: [] }),
      asset: async () => null,
    },
    update: () => ({
      supported: true,
      phase: "available",
      currentVersion: "0.1.58",
      targetVersion: "0.1.59",
      channel: "stable",
      channels: ["stable", "preview"],
      canUpdate: true,
    }),
  };

  const webDist = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  const bridge = await startBridge(host, webDist, new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), {
    pluginSettingsFile: join(dir, ".plugins.json"),
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 760 }, deviceScaleFactor: 1.5 });
    const page = await context.newPage();
    await page.addInitScript((loc: string) => {
      localStorage.setItem("pi-web-locale", loc);
      localStorage.setItem("pi-web-theme", "light");
      localStorage.setItem("pi.floatingComposer.v1", JSON.stringify({ anchor: "br", dx: 0, dy: 0, collapsed: false }));
    }, locale);
    await page.goto(bridge.url);
    await expect(page.getByText(c.toolRow)).toBeVisible();

    // 1. Conversation (collapsed tool call)
    await shot(page, outDir, "conversation.png");

    // 2. Conversation (expanded tool call)
    await page.getByRole("button", { name: new RegExp(c.toolRow) }).click();
    await shot(page, outDir, "tool-call-expanded.png");

    // 3. Trajectory
    await page.getByRole("tab", { name: c.trajectoryTab, exact: true }).click();
    await shot(page, outDir, "trajectory.png");

    // Switch back to Chat and capture /tree Session Tree modal
    await page.getByRole("tab", { name: locale === "zh" ? "对话" : "Chat", exact: true }).click();
    await page.getByRole("button", { name: c.treeBtn, exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await shot(page, outDir, "session-tree.png");
    await page.keyboard.press("Escape");

    // 4. Tool panel Start
    await page.getByRole("button", { name: c.openRightbar, exact: true }).click();
    const panel = page.locator("[data-sidebar-right-session]");
    await expect(panel.getByRole("button", { name: c.startFiles, exact: true })).toBeVisible();
    await shot(page, outDir, "tool-panel-start.png");

    // 5. Files browser + editor in Fullscreen with Floating Chat
    await panel.getByRole("button", { name: c.startFiles, exact: true }).click();
    await panel.getByRole("button", { name: c.fullscreen, exact: true }).click();
    await expect(panel).toHaveAttribute("data-sidebar-right-panel", "fullscreen");
    const treePane = page.getByRole("tree", { name: c.startFiles });
    await treePane.getByRole("treeitem", { name: "src", exact: true }).click();
    await treePane.getByRole("treeitem", { name: "pricing", exact: true }).click();
    await treePane.getByRole("treeitem", { name: "shipping.ts", exact: true }).click();
    await expect(panel.locator(".cm-content:visible").first()).toContainText("FREE_SHIPPING_CENTS");
    const floating = page.locator("[data-floating-composer]");
    await expect(floating).toHaveAttribute("data-floating-composer", "expanded");
    await floating.getByRole("button", { name: c.showChat, exact: true }).click();
    await expect(floating.locator("[data-floating-transcript]")).toBeVisible();
    await floating.getByRole("textbox").fill(locale === "zh" ? "顺便加上满 100 美元免加急运费的规则" : "Also waive express shipping on orders over $100");
    await shot(page, outDir, "files-preview.png");
    await floating.locator("form").getByRole("button", { name: c.hideChat, exact: true }).click();
    await floating.getByRole("textbox").fill("");

    // 6. Git diff in Fullscreen with Floating Composer bar
    await panel.getByRole("button", { name: c.newTab, exact: true }).click();
    await panel.getByRole("button", { name: c.startGit, exact: true }).click();
    await panel.getByRole("button", { name: /^src\/pricing\/shipping\.ts/ }).first().click();
    await expect(panel.getByRole("region", { name: c.fileDiffRegion, exact: true })).toContainText("FREE_SHIPPING_CENTS");
    await floating.getByRole("textbox").fill(locale === "zh" ? "检查一下暂存区和未暂存的改动是否齐全" : "Review staged tests and shipping diff before committing");
    await shot(page, outDir, "git-diff.png");
    await floating.getByRole("textbox").fill("");

    // 7. Terminal in Fullscreen with Floating Chat
    await panel.getByRole("button", { name: c.newTab, exact: true }).click();
    await panel.getByRole("button", { name: c.startTerminal, exact: true }).click();
    const terminal = panel.locator("[data-workspace-terminal]:visible");
    await expect(terminal).toHaveAttribute("data-terminal-phase", "connected");
    await expect(terminal.locator(".xterm-rows")).toContainText("$");
    const termInput = terminal.locator("textarea");
    await termInput.fill("npm test");
    await termInput.press("Enter");
    await expect(terminal.locator(".xterm-rows")).toContainText("pass 4");
    await floating.getByRole("button", { name: c.showChat, exact: true }).click();
    await expect(floating.locator("[data-floating-transcript]")).toBeVisible();
    await floating.getByRole("textbox").fill(locale === "zh" ? "4 项测试全部通过，帮我整理这次提交说明" : "All 4 tests passed—draft a concise commit message");
    await shot(page, outDir, "terminal.png");
    await panel.getByRole("button", { name: locale === "zh" ? "退出全屏" : "Exit fullscreen", exact: true }).click();

    // 8. Plugins page (shows all 3 built-in + 3 official plugins: Excalidraw, OpenPencil, Video)
    await page.getByRole("button", { name: c.pluginsNav, exact: true }).click();
    await expect(page.getByRole("button", { name: /OpenPencil/ }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Video/ }).first()).toBeVisible();
    await shot(page, outDir, "plugins.png");

    // 9. Settings -> General
    await page.getByRole("button", { name: c.settingsNav, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await shot(page, outDir, "settings-general.png", dialog);

    // 10. Settings -> Models (connected provider)
    await dialog.getByRole("button", { name: c.modelsNav, exact: true }).click();
    await expect(dialog.getByText("Anthropic")).toBeVisible();
    await shot(page, outDir, "models-connected.png", dialog);
    await page.keyboard.press("Escape");

    // 11. No-token error page
    const noTokenPage = await context.newPage();
    await noTokenPage.addInitScript((loc: string) => {
      localStorage.setItem("pi-web-locale", loc);
      localStorage.setItem("pi-web-theme", "light");
    }, locale);
    const originUrl = new URL(bridge.url).origin;
    await noTokenPage.goto(originUrl);
    await expect(noTokenPage.locator("body")).toContainText(/\/web|访问/);
    await shot(noTokenPage, outDir, "no-token.png");
    await noTokenPage.close();

    // 12. Desktop Web Preview tab (Fullscreen with Floating Composer)
    const previewPage = await context.newPage();
    await previewPage.addInitScript((loc: string) => {
      localStorage.setItem("pi-web-locale", loc);
      localStorage.setItem("pi-web-theme", "light");
      localStorage.setItem("pi.floatingComposer.v1", JSON.stringify({ anchor: "br", dx: 0, dy: 0, collapsed: false }));
      const mockPreview: WebPreviewDesktop = {
        async open(_id, url) { return { status: "ready", url, canGoBack: false, canGoForward: false }; },
        async command() { return { status: "idle", url: "", canGoBack: false, canGoForward: false }; },
        layout() {},
        close() {},
        onState() { return () => {}; },
      };
      Object.assign(window, { piWebPreview: mockPreview });
    }, locale);
    await previewPage.goto(bridge.url);
    await previewPage.getByRole("button", { name: c.openRightbar, exact: true }).click();
    const previewPanel = previewPage.locator("[data-sidebar-right-session]");
    await previewPanel.getByRole("button", { name: c.startPreview, exact: true }).click();
    await previewPanel.getByRole("button", { name: c.fullscreen, exact: true }).click();
    await expect(previewPanel).toHaveAttribute("data-sidebar-right-panel", "fullscreen");
    const previewUrlInput = previewPanel.getByRole("textbox").first();
    await expect(previewUrlInput).toBeVisible();
    await previewUrlInput.fill("http://localhost:3000/checkout");
    await previewPage.locator("[data-floating-composer]").getByRole("textbox").fill(
      locale === "zh" ? "核对结算页的免运费门槛和移动端布局" : "Check the checkout shipping threshold on desktop and mobile",
    );
    await shot(previewPage, outDir, "web-preview.png");
    await previewPage.close();
    await context.close();
  } finally {
    await bridge.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }

  // Separate no-model host for first-run.png and custom-provider.png
  const emptyDir = await mkdtemp(join(tmpdir(), `pi-docs-empty-${locale}-`));
  const emptyHost: BridgeHost = {
    snapshot: () => ({
      schemaVersion: 1, sessionId: "empty-demo", cwd: emptyDir, name: c.sessionTitle,
      model: null, thinkingLevel: "off", thinkingLevels: ["off"], idle: true, contextUsage: null,
      pluginEntries: [], messages: [],
    }),
    models: () => [],
    async providers() {
      return [
        { id: "openai-codex", name: "OpenAI Codex (legacy)", configured: false, storedCredential: false, methods: ["oauth"] },
        { id: "anthropic", name: "Anthropic", configured: false, storedCredential: false, methods: ["api_key"] },
      ];
    },
    send() {},
    abort() {},
    async newSession() {},
    async setModel() {},
    async setThinkingLevel() {},
    config: () => ({ projectTrusted: false, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
    async updateConfig() { return this.config(); },
    async workspaces() { return { items: [{ id: "empty", path: emptyDir, title: "my-app" }], activeId: "empty", sessions: [] }; },
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
  };
  const emptyBridge = await startBridge(emptyHost, webDist, new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), {
    pluginSettingsFile: join(emptyDir, ".plugins.json"),
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 760 }, deviceScaleFactor: 1.5 });
    const page = await context.newPage();
    await page.addInitScript((loc: string) => {
      localStorage.setItem("pi-web-locale", loc);
      localStorage.setItem("pi-web-theme", "light");
      localStorage.setItem("pi.floatingComposer.v1", JSON.stringify({ anchor: "br", dx: 0, dy: 0, collapsed: false }));
    }, locale);
    await page.goto(emptyBridge.url);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await shot(page, outDir, "first-run.png", dialog);
    await dialog.getByRole("button", { name: c.addProviderClose, exact: true }).click();
    await dialog.getByRole("button", { name: c.addCustomProvider, exact: true }).click();
    await shot(page, outDir, "custom-provider.png", dialog);
    await context.close();
  } finally {
    await emptyBridge.close();
    await rm(emptyDir, { recursive: true, force: true });
  }
}

const browser = await chromium.launch(process.env.PI_WEB_TEST_CHROME === "true" ? { channel: "chrome" } : {});
try {
  await captureLocale(browser, "en");
  await captureLocale(browser, "zh");
  assert.ok(true);
} finally {
  await browser.close();
}
