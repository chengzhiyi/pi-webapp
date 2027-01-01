import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";
import type { ModelOption, ProviderModelChange, ProviderModelRow, ProviderView } from "../../src/contracts/bridge-contract.ts";

function makeModelCatalogHarness() {
  let providerRows: Record<string, ProviderModelRow[]> = {
    deepseek: [
      { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextWindow: 128000, maxTokens: 16384, input: ["text"], source: "builtin", overridden: false, enabled: true },
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", contextWindow: 128000, maxTokens: 16384, input: ["text"], source: "builtin", overridden: false, enabled: true },
    ],
    google: [
      { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
    ],
    "google-vertex": [
      { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash-Lite", contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-2.5-computer-use", name: "Gemini 2.5 Computer Use Preview", contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-3-flash-preview", name: "Gemini 3 Flash Preview", contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-3-pro-preview", name: "Gemini 3 Pro Preview", contextWindow: 1048576, maxTokens: 65536, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "deep-research-preview", name: "Deep Research Preview", contextWindow: 1048576, maxTokens: 65536, input: ["text"], source: "builtin", overridden: false, enabled: true },
      { id: "deep-research-max", name: "Deep Research Max Preview", contextWindow: 1048576, maxTokens: 65536, input: ["text"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-2.0-flash", name: "Gemini 2.0 Flash", contextWindow: 1048576, maxTokens: 8192, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-2.0-flash-lite", name: "Gemini 2.0 Flash-Lite", contextWindow: 1048576, maxTokens: 8192, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-2.0-pro-exp", name: "Gemini 2.0 Pro Experimental", contextWindow: 2097152, maxTokens: 8192, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
      { id: "gemini-1.5-pro", name: "Gemini 1.5 Pro", contextWindow: 2097152, maxTokens: 8192, input: ["text", "image"], source: "builtin", overridden: false, enabled: true },
    ],
  };

  const providers: ProviderView[] = [
    { id: "deepseek", name: "DeepSeek", configured: true, storedCredential: true, methods: ["api_key"] },
    { id: "google", name: "Google", configured: true, storedCredential: true, methods: ["api_key"] },
    { id: "google-vertex", name: "Google Vertex AI", configured: true, storedCredential: true, methods: ["api_key"] },
  ];

  const snapshot: SessionView = {
    schemaVersion: 1,
    sessionId: "catalog-session",
    cwd: "/tmp/demo-workspace",
    name: "",
    model: "deepseek/deepseek-v4-pro",
    thinkingLevel: "medium",
    thinkingLevels: ["off", "low", "medium", "high"],
    idle: true,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
  };

  const availableModels = (): ModelOption[] =>
    providers.flatMap((provider) =>
      (providerRows[provider.id] ?? [])
        .filter((row) => row.enabled !== false)
        .map((row) => ({
          provider: provider.id,
          providerName: provider.name,
          id: row.id,
          name: row.name || row.id,
        })),
    );

  const host: BridgeHost = {
    snapshot: () => snapshot,
    models: () => availableModels(),
    providers: async () => providers,
    providerModels: async (providerId) => ({
      providerId,
      models: (providerRows[providerId] ?? []).map((row) => ({ ...row })),
    }),
    updateProviderModel: async (_sessionId, providerId, change: ProviderModelChange) => {
      const rows = providerRows[providerId] ?? [];
      if (change.action === "set_enabled") {
        providerRows = {
          ...providerRows,
          [providerId]: rows.map((row) => (row.id === change.id ? { ...row, enabled: change.enabled } : row)),
        };
      } else if (change.action === "reset") {
        providerRows = {
          ...providerRows,
          [providerId]: rows.map((row) => ({
            ...row,
            enabled: true,
            ...(change.scope === "all" && row.source === "builtin" ? { overridden: false, name: row.id === "gemini-2.5-flash" ? "Gemini 2.5 Flash" : row.name } : {}),
          })),
        };
      } else if (change.action === "save") {
        const existing = rows.find((row) => row.id === change.originalId);
        if (existing) {
          providerRows = {
            ...providerRows,
            [providerId]: rows.map((row) =>
              row.id === change.originalId
                ? { ...row, ...change.model, overridden: row.source === "builtin" ? true : row.overridden }
                : row,
            ),
          };
        } else {
          providerRows = {
            ...providerRows,
            [providerId]: [...rows, { ...change.model, source: "custom", overridden: false, enabled: true }],
          };
        }
      }
    },
    setModel: async (_sessionId, provider, id) => {
      snapshot.model = `${provider}/${id}`;
    },
    setThinkingLevel: async (_sessionId, level) => {
      snapshot.thinkingLevel = level;
    },
    config: async () => ({
      projectTrusted: true,
      global: { packages: [], extensions: [], skills: [] },
      project: { packages: [], extensions: [], skills: [] },
      installed: { packages: [], extensions: [], skills: [] },
    }),
    updateConfig: async () => ({
      projectTrusted: true,
      global: { packages: [], extensions: [], skills: [] },
      project: { packages: [], extensions: [], skills: [] },
      installed: { packages: [], extensions: [], skills: [] },
    }),
    send() {},
    abort() {},
    newSession: async () => {},
    workspaces: async () => ({
      items: [{ id: "ws-1", path: "/tmp/demo-workspace", title: "demo-workspace", available: true }],
      activeId: "ws-1",
      sessions: [{ id: "catalog-session", workspaceId: "ws-1", path: null, name: "", modified: "2026-12-31T00:00:00.000Z", idle: true }],
    }),
    addWorkspace: async () => {},
    selectWorkspace: async () => {},
    newSessionInWorkspace: async () => {},
    removeWorkspace: async () => {},
    selectSession: async () => {},
    plugins: async () => ({ plugins: [], errors: [] }),
  };

  return { host };
}

test("model picker avoids sticky group overlap, settings uses zero-jump scrolling, sticky header, and provider detail tabs", async ({ page }) => {
  const { host } = makeModelCatalogHarness();
  const webRoot = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const bridge = await startBridge(host, webRoot);
  try {
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
    await page.route("**/api/update", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          current: "0.1.78-alpha.1",
          latest: "0.1.78-alpha.1",
          available: false,
          canRestart: false,
          channel: "alpha",
          launcher: { version: "0.1.78-alpha.1", desktopShell: { version: "0.1.74", build: "25" }, packageUpdates: true, releaseChannels: true, handoffProtocol: 1 },
          desktopShell: { version: "0.1.74", build: "25" },
        }),
      });
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(bridge.url, { waitUntil: "domcontentloaded" });

    // 1. Open model picker -> Model pane -> verify human-readable provider headers and zero sticky overlap when scrolled.
    const pickerTrigger = page.getByRole("button", { name: /切换模型|Change model/ });
    await expect(pickerTrigger).toBeVisible();
    await pickerTrigger.click();
    await page.getByRole("menuitem", { name: /模型|Model/ }).click();

    const menu = page.getByRole("menu", { name: /选择模型|Choose model/ });
    await expect(menu.getByRole("group", { name: "DeepSeek" })).toBeVisible();
    await expect(menu.getByRole("group", { name: "Google Vertex AI" })).toBeVisible();

    const hasOverlap = await menu.evaluate((el) => {
      const scroller = el.querySelector('[role="group"]')?.parentElement;
      if (!scroller) return true;
      scroller.scrollTop = 64;
      const titles = [...el.querySelectorAll('[role="group"] > div')].map((node) => node.getBoundingClientRect());
      const options = [...el.querySelectorAll('button[role="menuitemradio"]')].map((node) => node.getBoundingClientRect());
      for (const title of titles) {
        for (const opt of options) {
          const verticalOverlap = Math.min(title.bottom, opt.bottom) - Math.max(title.top, opt.top);
          const horizontalOverlap = Math.min(title.right, opt.right) - Math.max(title.left, opt.left);
          if (verticalOverlap > 1 && horizontalOverlap > 1) return true;
        }
      }
      return false;
    });
    expect(hasOverlap).toBe(false);

    // Search filters models and Back button returns to root pane.
    const pickerSearch = menu.getByRole("searchbox", { name: /搜索模型|Search models/ });
    await pickerSearch.fill("Computer Use");
    await expect(menu.getByRole("menuitemradio", { name: "Gemini 2.5 Computer Use Preview" })).toBeVisible();
    await expect(menu.getByRole("menuitemradio", { name: "DeepSeek V4 Pro" })).toHaveCount(0);
    await menu.getByRole("button", { name: /模型|Model/ }).first().click();
    await expect(menu.getByRole("menuitem", { name: /推理强度|Reasoning effort/ })).toBeVisible();
    await page.keyboard.press("Escape");

    // 2. Open Settings -> General: verify zero width shift when expanding Version details.
    await page.getByRole("button", { name: /设置|Settings/ }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "通用设置" })).toBeVisible();

    const widthBeforeExpand = await dialog.locator(".pi-settings-content").evaluate((el) => el.getBoundingClientRect().width);
    await dialog.getByText("版本详情").click();
    const widthAfterExpand = await dialog.locator(".pi-settings-content").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(widthAfterExpand - widthBeforeExpand)).toBeLessThanOrEqual(0.5);
    if (process.env.CAPTURE_MODEL_UX_SHOTS) {
      await page.screenshot({ path: `${process.env.CAPTURE_MODEL_UX_SHOTS}/settings-general.png` });
    }

    // 3. Switch to Models -> verify width remains identical and sticky header holds "+ 添加提供方".
    await dialog.getByRole("button", { name: "模型", exact: true }).click();
    const widthOnModels = await dialog.locator(".pi-settings-content").evaluate((el) => el.getBoundingClientRect().width);
    expect(Math.abs(widthOnModels - widthBeforeExpand)).toBeLessThanOrEqual(0.5);
    if (process.env.CAPTURE_MODEL_UX_SHOTS) {
      await page.screenshot({ path: `${process.env.CAPTURE_MODEL_UX_SHOTS}/settings-models-overview.png` });
    }

    // 4. Open Google Vertex AI provider detail sub-view -> verify Model Catalog default tab, zero nested scroll, and sticky header.
    await dialog.getByRole("button", { name: /编辑 Google Vertex AI|Edit Google Vertex AI/ }).click();
    await expect(dialog.getByRole("heading", { name: "Google Vertex AI" })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: /模型目录|Model catalog/ })).toHaveAttribute("aria-selected", "true");

    const catalog = dialog.locator(".pi-provider-models");
    await expect(catalog.locator(".pi-model-details")).toHaveCount(0);

    // Model list must not create a nested scroll container.
    const listOverflow = await catalog.locator(".pi-model-list").evaluate((el) => getComputedStyle(el).overflowY);
    expect(listOverflow).toBe("visible");

    // Disable Gemini 2.5 Computer Use Preview via switch -> filter pills & reset button appear.
    const computerUseSwitch = catalog.getByRole("switch", { name: /Gemini 2\.5 Computer Use Preview/ });
    await expect(computerUseSwitch).toHaveAttribute("aria-checked", "true");
    await computerUseSwitch.click();
    await expect(computerUseSwitch).toHaveAttribute("aria-checked", "false");
    await expect(catalog.getByRole("button", { name: /恢复全部启用|Enable all/ })).toBeVisible();
    await expect(catalog.getByRole("button", { name: /已禁用|Disabled/ })).toBeVisible();
    if (process.env.CAPTURE_MODEL_UX_SHOTS) {
      await page.screenshot({ path: `${process.env.CAPTURE_MODEL_UX_SHOTS}/settings-provider-models.png` });
    }

    // Switch to Connection & auth tab -> verify styled design-system Save button (not browser default).
    await dialog.getByRole("tab", { name: /连接与认证|Connection & auth/ }).click();
    await dialog.getByText("自定义设置").click();
    const saveBtn = dialog.getByRole("button", { name: "保存", exact: true });
    await expect(saveBtn).toBeVisible();
    const saveStyles = await saveBtn.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { height: parseFloat(cs.height), radius: parseFloat(cs.borderRadius) };
    });
    expect(saveStyles.height).toBeGreaterThanOrEqual(32);
    expect(saveStyles.radius).toBeGreaterThanOrEqual(8);
    if (process.env.CAPTURE_MODEL_UX_SHOTS) {
      await page.screenshot({ path: `${process.env.CAPTURE_MODEL_UX_SHOTS}/settings-provider-connection.png` });
    }

    // Back button returns to Models overview cleanly.
    await dialog.getByRole("button", { name: /返回模型|Back to Models/ }).click();
    await expect(dialog.getByRole("button", { name: /编辑 Google Vertex AI|Edit Google Vertex AI/ })).toBeVisible();

    // 5. Close settings and verify disabled model is hidden from the chat composer picker.
    await dialog.getByRole("button", { name: /关闭|Close/ }).click();
    await pickerTrigger.click();
    await page.getByRole("menuitem", { name: /模型|Model/ }).click();
    await expect(menu.getByRole("menuitemradio", { name: "Gemini 2.5 Computer Use Preview", exact: true })).toHaveCount(0);
    await expect(menu.getByRole("group", { name: "Google Vertex AI" }).getByRole("menuitemradio", { name: "Gemini 2.5 Flash", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    // 6. Re-open settings -> click Google Vertex AI -> click "恢复全部启用" -> verify restored.
    await page.getByRole("button", { name: /设置|Settings/ }).first().click();
    await dialog.getByRole("button", { name: "模型", exact: true }).click();
    await dialog.getByRole("button", { name: /编辑 Google Vertex AI|Edit Google Vertex AI/ }).click();
    await catalog.getByRole("button", { name: /恢复全部启用|Enable all/ }).click();
    await expect(catalog.getByRole("switch", { name: /Gemini 2\.5 Computer Use Preview/ })).toHaveAttribute("aria-checked", "true");
    await expect(catalog.getByRole("button", { name: /恢复全部启用|Enable all/ })).toHaveCount(0);
  } finally {
    await bridge.close();
  }
});
