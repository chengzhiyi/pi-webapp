import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";
import type { ModelOption, ProviderView } from "../../src/contracts/bridge-contract.ts";
import type { HostedPluginCard } from "../../src/contracts/hosted-plugins.ts";

function makeOnboardingHarness(options?: { initialConfigured?: boolean; delayInstall?: boolean }) {
  let models: ModelOption[] = options?.initialConfigured
    ? [{ provider: "deepseek", id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }]
    : [];
  const selectedModelCalls: Array<{ provider: string; id: string }> = [];
  const copilotDomainAnswers: string[] = [];
  const activatedTools: Array<{ sessionId: string; pluginId: string }> = [];
  const manageOps: Array<{ pluginId: string; operation: string; downloadId?: string }> = [];
  let releasePendingInstall: (() => void) | null = null;
  let cancelPendingInstall: ((reason: Error) => void) | null = null;

  let snapshot: SessionView = {
    schemaVersion: 1,
    sessionId: "onboarding-session",
    cwd: "/tmp/demo-workspace",
    name: "",
    model: options?.initialConfigured ? "deepseek/deepseek-v4-pro" : null,
    thinkingLevel: "off",
    thinkingLevels: ["off"],
    idle: true,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  };

  let providers: ProviderView[] = [
    { id: "openai-codex", name: "OpenAI Codex (legacy)", configured: false, storedCredential: false, methods: ["oauth"] },
    { id: "deepseek", name: "DeepSeek", configured: Boolean(options?.initialConfigured), storedCredential: Boolean(options?.initialConfigured), methods: ["api_key"] },
    { id: "openrouter", name: "OpenRouter", configured: false, storedCredential: false, methods: ["api_key", "oauth"] },
    { id: "openai", name: "OpenAI", configured: false, storedCredential: false, methods: ["api_key", "oauth"] },
    { id: "anthropic", name: "Anthropic", configured: false, storedCredential: false, methods: ["api_key", "oauth"] },
    { id: "google", name: "Google", configured: false, storedCredential: false, methods: ["api_key"] },
    { id: "github-copilot", name: "GitHub Copilot", configured: false, storedCredential: false, methods: ["api_key", "oauth"] },
    { id: "kimi-coding", name: "Kimi For Coding", configured: false, storedCredential: false, methods: ["api_key", "oauth"] },
    { id: "moonshotai-cn", name: "Moonshot AI CN", configured: false, storedCredential: false, methods: ["api_key"] },
    { id: "qwen-token-plan-cn", name: "Qwen Token Plan CN", configured: false, storedCredential: false, methods: ["api_key"] },
    { id: "zai-coding-cn", name: "Z.AI Coding CN", configured: false, storedCredential: false, methods: ["api_key"] },
  ];

  const hostedPlugins: HostedPluginCard[] = [
    {
      pluginId: "@example/starter-draw",
      name: "Draw",
      official: true,
      icon: "drawing",
      installed: false,
      enabled: false,
      phase: "not-installed",
      starter: {
        title: { zh: "画一张架构图", en: "Sketch a diagram" },
        description: { zh: "生成可手改的架构图", en: "Generate an editable diagram" },
        prompt: { zh: "请帮我画一张订单履约流程图。", en: "Draw an order fulfillment flowchart." },
      },
    },
    {
      pluginId: "@example/starter-sheet",
      name: "Sheets",
      official: true,
      icon: "spreadsheet",
      installed: true,
      enabled: true,
      phase: "active",
      starter: {
        title: { zh: "做个公式表格", en: "Build a spreadsheet" },
        description: { zh: "搭出带公式的本地表格", en: "Create a formula spreadsheet" },
        prompt: { zh: "请帮我创建一个月度预算表格。", en: "Create a monthly budget spreadsheet." },
      },
    },
    {
      pluginId: "@example/starter-doc",
      name: "Docs",
      official: true,
      icon: "document",
      installed: true,
      enabled: false,
      phase: "disabled",
      starter: {
        title: { zh: "写篇协作文档", en: "Draft a doc" },
        description: { zh: "专注宽纸面 Markdown 协作", en: "Focused collaborative Markdown" },
        prompt: { zh: "请帮我新建一份产品方案文档。", en: "Create a one-page product brief." },
      },
    },
    {
      pluginId: "@example/starter-stage",
      name: "3D Stage",
      official: true,
      icon: "stage3d",
      installed: false,
      enabled: false,
      phase: "not-installed",
      starter: {
        title: { zh: "搭个 3D 场景", en: "Build a 3D scene" },
        description: { zh: "搭建交互式 3D 舞台", en: "Build an interactive 3D stage" },
        prompt: { zh: "请帮我搭建一个书桌台灯 3D 场景。", en: "Build a cozy desk lamp 3D scene." },
      },
    },
  ];

  const host: BridgeHost = {
    hosted: {
      inventory: async () => ({ plugins: structuredClone(hostedPlugins), offline: false }),
      manage: async (input) => {
        manageOps.push({ pluginId: input.pluginId, operation: input.operation, ...(input.downloadId ? { downloadId: input.downloadId } : {}) });
        if (input.operation === "cancel-download") {
          cancelPendingInstall?.(Object.assign(new Error("Download cancelled"), { code: "download_cancelled", status: 409 }));
          cancelPendingInstall = null;
          releasePendingInstall = null;
          return { plugins: structuredClone(hostedPlugins), offline: false };
        }
        const target = hostedPlugins.find(p => p.pluginId === input.pluginId);
        if (target && input.operation === "install") {
          if (options?.delayInstall) {
            await new Promise<void>((resolve, reject) => {
              releasePendingInstall = resolve;
              cancelPendingInstall = reject;
            });
          }
          target.installed = true;
          target.phase = "disabled";
        }
        if (target && input.operation === "enable") {
          target.enabled = true;
          target.phase = "active";
        }
        return { plugins: structuredClone(hostedPlugins), offline: false };
      },
      activateTools: async (input) => {
        activatedTools.push(input);
        return { ok: true, activated: true };
      },
      action: async () => ({ ok: true }),
      views: async () => ({ viewToken: "t", commands: [] }),
      asset: async () => null,
    },
    snapshot: () => snapshot,
    models: () => models,
    commands: () => [],
    send() {},
    abort() {},
    async newSession() {},
    async setModel(_sessionId, provider, id) {
      selectedModelCalls.push({ provider, id });
      snapshot = { ...snapshot, model: `${provider}/${id}` };
    },
    async setThinkingLevel() {},
    config: () => ({
      projectTrusted: true,
      global: { packages: [], extensions: [], skills: [] },
      project: { packages: [], extensions: [], skills: [] },
      installed: { packages: [], extensions: [], skills: [] },
    }),
    async updateConfig() { return this.config(); },
    async workspaces() {
      return {
        items: [{ id: "ws-1", path: "/tmp/demo-workspace", title: "demo-workspace" }],
        activeId: "ws-1",
        sessions: [],
      };
    },
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
    async providers() { return providers; },
    async providerModels(providerId) { return { providerId, models: [] }; },
    async updateProviderModel() {},
    async logoutProvider() {},
    async addCustomProvider() {},
    async loginProvider(providerId, method, interaction) {
      if (method === "api_key") {
        const secret = await interaction.prompt({ type: "secret", message: "API key" });
        if (!secret.trim()) throw new Error("API key required");
        providers = providers.map(p => p.id === providerId ? { ...p, configured: true, storedCredential: true } : p);
        if (providerId === "deepseek") {
          models = [
            { provider: "deepseek", id: "deepseek-flash", name: "DeepSeek Flash" },
            { provider: "deepseek", id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
          ];
        }
        return;
      }
      if (providerId === "github-copilot" && method === "oauth") {
        const domain = await interaction.prompt({
          type: "text",
          message: "GitHub Enterprise URL/domain (blank for github.com)",
          placeholder: "company.ghe.com",
        });
        copilotDomainAnswers.push(domain);
        interaction.notify({
          type: "device_code",
          userCode: "PIWA-8421",
          verificationUri: "https://github.com/login/device",
          intervalSeconds: 5,
          expiresInSeconds: 900,
        });
        await new Promise<void>((_, reject) => {
          interaction.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
      }
    },
  };

  return {
    host,
    selectedModelCalls,
    copilotDomainAnswers,
    activatedTools,
    manageOps,
    releaseInstall: () => releasePendingInstall?.(),
  };
}

test("first-run setup shows 4 calm cards, honest plan notes on overflow providers, and auto-selects default model into Hero", async ({ page }) => {
  const harness = makeOnboardingHarness({ initialConfigured: false });
  const bridge = await startBridge(harness.host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  try {
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.goto(bridge.url);

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "先连接一个模型" })).toBeVisible();
    await expect(dialog.getByText("尚未接入提供方")).toHaveCount(0);

    // Exactly 4 primary recommendation cards in zh order; legacy openai-codex is excluded from primary cards.
    const quickList = dialog.getByRole("list", { name: "常用模型提供方" });
    await expect(quickList.getByRole("listitem")).toHaveCount(4);
    await expect(quickList).not.toContainText("OpenAI Codex (legacy)");

    // Overflow search surfaces Kimi For Coding with its honest subscription note.
    await dialog.getByRole("button", { name: /其他 \d+ 个提供方/ }).click();
    await dialog.getByRole("searchbox", { name: "搜索模型提供方" }).fill("kimi");
    await dialog.getByRole("button", { name: /Kimi For Coding/ }).click();
    await expect(dialog).toContainText("仅适用于 Kimi For Coding 编程套餐订阅");

    // Connecting DeepSeek via inline API key auto-selects deepseek-v4-pro and closes setup back to Hero.
    await quickList.getByRole("button", { name: /DeepSeek/ }).click();
    await expect(dialog.getByRole("link", { name: "获取 API Key ↗" })).toHaveAttribute("href", "https://platform.deepseek.com/api_keys");
    await dialog.getByLabel("API Key").fill("sk-test-deepseek");
    await dialog.getByRole("button", { name: "连接", exact: true }).click();

    await expect(dialog).toHaveCount(0);
    expect(harness.selectedModelCalls).toEqual([{ provider: "deepseek", id: "deepseek-v4-pro" }]);
    await expect(page.getByText(/已连接 DeepSeek/)).toBeVisible();
    await expect(page.getByRole("list", { name: "快捷开始" }).getByRole("listitem")).toHaveCount(4);
  } finally {
    await bridge.close();
  }
});

test("GitHub Copilot OAuth allows submitting blank enterprise domain for personal github.com", async ({ page }) => {
  const harness = makeOnboardingHarness({ initialConfigured: false });
  const bridge = await startBridge(harness.host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  try {
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(bridge.url);

    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /其他 \d+ 个提供方/ }).click();
    await dialog.getByRole("button", { name: /GitHub Copilot/ }).click();
    await dialog.getByRole("button", { name: "网页登录", exact: true }).click();

    const continueDefault = dialog.getByRole("button", { name: "使用默认继续" });
    await expect(continueDefault).toBeEnabled();
    await continueDefault.click();

    await expect(dialog.locator("code", { hasText: "PIWA-8421" })).toBeVisible();
    expect(harness.copilotDomainAnswers).toEqual([""]);
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
  } finally {
    await bridge.close();
  }
});

test("empty-hero starter tiles activate tools on ready plugins, support cancel during install, and prefill composer once ready", async ({ page }) => {
  const harness = makeOnboardingHarness({ initialConfigured: true, delayInstall: true });
  const bridge = await startBridge(harness.host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  try {
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.goto(bridge.url);

    const starters = page.getByRole("list", { name: "快捷开始" });
    await expect(starters.getByRole("listitem")).toHaveCount(4);
    // Zero resting status-pill clutter before click.
    await expect(starters).not.toContainText("点击自动安装");
    await expect(starters).not.toContainText("已就绪");

    // 1. Clicking an already-enabled starter activates deferred tools and prefills composer immediately.
    await starters.getByRole("button", { name: "做个公式表格" }).click();
    await expect(page.getByRole("textbox")).toContainText("请帮我创建一个月度预算表格。");
    expect(harness.activatedTools).toEqual([{ sessionId: "onboarding-session", pluginId: "@example/starter-sheet" }]);

    // 2. Clicking an uninstalled starter shows inline preparation + cancel, and cancelling cleanly resets.
    await starters.getByRole("button", { name: "画一张架构图" }).click();
    await expect(starters.getByText("正在准备…")).toBeVisible();
    await starters.getByRole("button", { name: "取消", exact: true }).click();
    await expect(starters.getByText("正在准备…")).toHaveCount(0);
    expect(harness.manageOps.some(op => op.operation === "cancel-download")).toBe(true);

    // 3. Clicking again completes install -> enable -> activate-tools -> prefill composer.
    await starters.getByRole("button", { name: "画一张架构图" }).click();
    await expect(starters.getByText("正在准备…")).toBeVisible();
    harness.releaseInstall();
    await expect(page.getByRole("textbox")).toContainText("请帮我画一张订单履约流程图。");
    expect(harness.activatedTools.at(-1)).toEqual({ sessionId: "onboarding-session", pluginId: "@example/starter-draw" });
    await expect(page.getByText(/Draw 已就绪/)).toBeVisible();
  } finally {
    await bridge.close();
  }
});

test("settings add-provider sub-view offers categories, smart alias/configured/custom search, and focused connect step", async ({ page }) => {
  const harness = makeOnboardingHarness({ initialConfigured: true });
  const bridge = await startBridge(harness.host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  try {
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.goto(bridge.url);

    await page.getByRole("button", { name: /Pi 设置/ }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "模型", exact: true }).click();
    await dialog.getByRole("button", { name: "＋ 添加提供方" }).click();

    // Dedicated sub-view replaces configured cards and shows back button + total count + balanced 4-card recommended grid.
    await expect(dialog.getByRole("button", { name: /返回模型/ })).toBeVisible();
    await expect(dialog.getByText(/共 \d+ 个/)).toBeVisible();
    const quickList = dialog.getByRole("list", { name: "常用模型提供方" });
    await expect(quickList.getByRole("listitem")).toHaveCount(4);
    await expect(quickList).toContainText("Moonshot AI CN");

    // Category filter pills narrow the catalog cleanly.
    const otherList = dialog.getByRole("list", { name: "其他模型提供方" });
    await expect(otherList).toContainText("GitHub Copilot");
    await dialog.getByRole("tab", { name: /编程套餐/ }).click();
    await expect(otherList).toContainText("Z.AI Coding CN");
    await expect(otherList).toContainText("套餐专属");
    await expect(otherList).not.toContainText("OpenAI");

    // Smart search matches model aliases, already-configured providers, and local/custom endpoints.
    const search = dialog.getByRole("searchbox", { name: "搜索模型提供方" });
    await search.fill("claude");
    await expect(otherList).toContainText("Anthropic");

    await search.fill("deepseek");
    const configuredMatches = dialog.getByRole("list", { name: "已匹配的已配置提供方" });
    await expect(configuredMatches).toContainText("DeepSeek");
    await expect(configuredMatches).toContainText("去编辑");

    await search.fill("ollama");
    await expect(dialog.getByRole("button", { name: /添加自定义提供方（Ollama \/ 中转）/ })).toBeVisible();

    // Clicking a provider transitions to the focused connect step and back button returns cleanly.
    await search.fill("智谱");
    await otherList.getByRole("button", { name: /Z\.AI Coding CN/ }).click();
    await expect(dialog.getByRole("heading", { name: "连接 Z.AI Coding CN" })).toBeVisible();
    await expect(dialog).toContainText("仅适用于智谱 GLM Coding 套餐专属 Key");
    await dialog.getByRole("button", { name: /返回提供方列表/ }).click();
    await expect(search).toHaveValue("智谱");
  } finally {
    await bridge.close();
  }
});
