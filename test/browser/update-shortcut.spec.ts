import { emptyHosted } from "../helpers/empty-hosted.ts";
import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import type { SessionView } from "../../src/server/sessions/view.ts";

const snapshot: SessionView = { schemaVersion: 1, sessionId: "update-test", cwd: "/tmp", name: "Update test", model: "example/model", thinkingLevel: "off", thinkingLevels: ["off"], idle: true, contextUsage: null, messages: [], pluginEntries: [] };
const host: BridgeHost = {
  hosted: emptyHosted,
  snapshot: () => snapshot, models: () => [{ provider: "example", id: "model", name: "Example model" }], commands: () => [], send() {}, abort() {}, async newSession() {},
  async setModel() {}, async setThinkingLevel() {},
  config: () => ({ projectTrusted: true, global: { packages: [], extensions: [], skills: [] }, project: { packages: [], extensions: [], skills: [] }, installed: { packages: [], extensions: [], skills: [] } }),
  async updateConfig() { return this.config(); }, async workspaces() { return { items: [], activeId: null, sessions: [] }; },
  async addWorkspace() {}, async selectWorkspace() {}, async newSessionInWorkspace() {}, async removeWorkspace() {}, async selectSession() {},
};

const updateStatus = { current: "0.1.17", latest: "0.1.18", available: true, canRestart: true };

for (const state of ["latest", "unsupported", "failed"] as const) {
  test(`shortcut stays hidden when ${state}`, async ({ page }) => {
    const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
    let installs = 0;
    await page.route("**/api/update", async route => {
      if (route.request().method() === "POST") installs++;
      await route.fulfill({ status: state === "failed" ? 503 : 200, contentType: "application/json", body: JSON.stringify({ ...updateStatus, available: state !== "latest", canRestart: state !== "unsupported" }) });
    });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(bridge.url);
      await page.getByRole("button", { name: /Pi 设置|Pi Settings/ }).click();
      await expect(page.getByRole("button", { name: /^(检查更新|Check for updates)$/ })).toBeEnabled();
      await expect(page.getByRole("button", { name: /^(下载升级|Download updates)$/ })).toHaveCount(0);
      expect(installs).toBe(0);
    } finally { await bridge.close(); }
  });
}

for (const collapsed of [false, true]) {
  test(`one click directly installs; pending locks and failures allow retry (collapsed=${collapsed})`, async ({ page }) => {
    const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
    let installs = 0;
    let release: () => void = () => {};
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/update", async route => {
      if (route.request().method() === "POST") {
        installs++;
        await pending;
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Installation failed" }) });
      } else await route.fulfill({ contentType: "application/json", body: JSON.stringify(updateStatus) });
    });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(bridge.url);
      const entry = page.getByRole("button", { name: /^(下载升级|Download updates)$/ });
      await expect(entry).toBeVisible();
      expect(installs).toBe(0);
      if (collapsed) {
        await page.getByRole("button", { name: /收起侧栏|Collapse sidebar/ }).click();
        await expect(entry).toHaveAttribute("data-wide", "false");
      }
      await entry.click();
      await expect(page.getByRole("button", { name: /正在升级|Updating/ })).toBeDisabled();
      expect(installs).toBe(1);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      release();
      await expect(page.getByRole("alert")).toContainText("Installation failed");
      await expect(entry).toBeEnabled();
      await entry.click();
      await expect.poll(() => installs).toBe(2);
    } finally { release(); await bridge.close(); }
  });
}

for (const capable of [false, true]) {
  test(`desktop package update status separates the shell version (capable=${capable})`, async ({ page }) => {
    const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
    await page.route("**/api/update", route => route.fulfill({ contentType: "application/json", body: JSON.stringify(capable
      ? { ...updateStatus, desktopShell: { version: "0.1.16", build: "10" } }
      : { current: "0.1.16", latest: null, available: false, canRestart: false, reason: "当前桌面外壳尚不支持业务包在线更新，请先安装新版桌面应用。" }) }));
    try {
      await page.goto(bridge.url);
      await page.getByRole("button", { name: /Pi 设置|Pi Settings/ }).click();
      await expect(page.getByRole("button", { name: /^(检查更新|Check for updates)$/ })).toBeEnabled();
      await expect(page.getByText(/^(已是最新版本|Up to date)$/)).toHaveCount(0);
      if (capable) {
        // Nothing disagrees here, so the shell diagnostics stay folded until asked for.
        const shellLine = page.getByText(/(后台启动时的桌面外壳|Desktop shell at backend startup) 0\.1\.16 · build 10/);
        await expect(shellLine).toBeHidden();
        await page.getByText(/^(版本详情|Version details)$/).click();
        await expect(page.getByText(/(后台启动时的桌面外壳|Desktop shell at backend startup) 0\.1\.16 · build 10/)).toBeVisible();
        await expect(page.getByText(/共享后台可能由旧版桌面启动|A shared backend may have been started by an older desktop/)).toBeVisible();
        await expect(page.getByRole("button", { name: /^(升级并重启|Update and restart)$/ })).toBeEnabled();
      } else await expect(page.getByText("当前桌面外壳尚不支持业务包在线更新，请先安装新版桌面应用。")).toBeVisible();
    } finally { await bridge.close(); }
  });
}

test("successful update waits for the running version then reloads and hides the entry", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let ready = false;
  let installs = 0;
  let versionChecks = 0;
  await page.route("**/api/update", async route => {
    if (route.request().method() === "POST") {
      installs++;
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({ version: "0.1.18" }) });
    } else await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ...updateStatus, available: !ready }) });
  });
  await page.route("**/api/update/version", async route => {
    versionChecks++;
    ready = versionChecks >= 2;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ current: ready ? "0.1.18" : "0.1.17" }) });
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await page.getByRole("button", { name: /^(下载升级|Download updates)$/ }).click();
    await expect(page.getByRole("button", { name: /正在重启|Restarting/ })).toBeDisabled();
    await page.waitForEvent("domcontentloaded");
    await expect(page.getByRole("button", { name: /Pi 设置|Pi Settings/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /下载升级|Download updates/ })).toHaveCount(0);
    expect(installs).toBe(1);
    expect(versionChecks).toBeGreaterThanOrEqual(2);
  } finally { await bridge.close(); }
});

for (const leave of ["section", "dialog"] as const) test(`settings update remains owned by the app after leaving its ${leave}`, async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let ready = false, installs = 0, versionChecks = 0;
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "en"));
  await page.route("**/api/update", async route => {
    if (route.request().method() === "POST") {
      installs++; await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ version: "0.1.18" }) });
    } else await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ...updateStatus, available: !ready }) });
  });
  await page.route("**/api/update/version", async route => {
    versionChecks++; await route.fulfill({ contentType: "application/json", body: JSON.stringify({ current: ready ? "0.1.18" : "0.1.17" }) });
  });
  try {
    await page.goto(bridge.url);
    await page.getByRole("button", { name: "Pi Settings", exact: true }).click();
    await page.getByRole("button", { name: "Update and restart", exact: true }).click();
    await expect(page.getByText("Restarting and waiting for the new version…", { exact: true })).toBeVisible();
    if (leave === "section") await page.getByRole("button", { name: "Models", exact: true }).click();
    else await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Restarting…", exact: true })).toBeDisabled();
    await expect.poll(() => versionChecks).toBeGreaterThan(0);
    const reload = page.waitForEvent("domcontentloaded"); ready = true;
    await reload;
    await expect(page.getByRole("button", { name: "Download updates", exact: true })).toHaveCount(0);
    expect(installs).toBe(1);
  } finally { await bridge.close(); }
});

test("opening without an access token does not request /api/update or show an update-failed toast", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let updateRequests = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/update") updateRequests++;
  });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(new URL(bridge.url).origin);
    await expect(page.getByRole("alert")).toContainText(/请在 Pi 终端输入 \/web|Enter \/web in the Pi terminal/);
    await expect(page.getByText(/升级未完成|Update did not finish/)).toHaveCount(0);
    expect(updateRequests).toBe(0);
  } finally { await bridge.close(); }
});

test("background update-check failure does not show an update-failed toast outside Settings", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let checkDone = false;
  await page.route("**/api/update", async route => {
    checkDone = true;
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "npm 暂不可用" }) });
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await expect.poll(() => checkDone).toBe(true);
    await expect(page.getByText(/升级未完成|Update did not finish/)).toHaveCount(0);
    await page.getByRole("button", { name: /Pi 设置|Pi Settings/ }).click();
    await expect(page.getByRole("region", { name: /^(应用更新|App updates)$/ }).getByRole("alert")).toContainText("npm 暂不可用");
  } finally { await bridge.close(); }
});

test("deferred 409 after download shows visible reason directly and switches action to restart-ready", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let prepared = false;
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  await page.route("**/api/update", async route => {
    if (route.request().method() === "POST") {
      prepared = true;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "下载完成；当前聊天仍在运行，请结束任务后再升级",
          reason: "update_busy_after_download",
          errorCode: "validation_error",
        }),
      });
    } else {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(prepared
          ? { ...updateStatus, recovery: { version: "0.1.18", phase: "prepared", canCancel: true } }
          : updateStatus),
      });
    }
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await page.getByRole("button", { name: "下载升级", exact: true }).click();

    const toast = page.locator("[data-toast-viewport] [role='status']");
    await expect(toast).toBeVisible();
    await expect(toast.locator("p")).toHaveText("下载完成；当前聊天仍在运行，请结束任务后再升级");
    await expect(toast.locator("details")).toHaveCount(0);
    await expect(page.getByText(/升级未完成/)).toHaveCount(0);

    await expect(page.getByRole("button", { name: "重启完成升级", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Pi 设置", exact: true }).click();
    await expect(page.getByRole("region", { name: "应用更新" }).getByRole("button", { name: "重启完成升级", exact: true })).toBeVisible();
  } finally { await bridge.close(); }
});

for (const stage of ["idle", "checking", "staging"] as const) {
  test(`sidebar shortcut stays hidden when stage=${stage} even if available=true`, async ({ page }) => {
    const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
    let checked = false;
    await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
    await page.route("**/api/update", async route => {
      checked = true;
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ current: "0.1.76", latest: "0.1.77", available: true, canRestart: true, channel: "stable", stage }),
      });
    });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(bridge.url);
      await expect.poll(() => checked).toBe(true);
      await expect(page.getByRole("button", { name: /重启更新到|Restart to update|下载升级|Download updates/ })).toHaveCount(0);
    } finally { await bridge.close(); }
  });
}

for (const locale of ["zh", "en"] as const) {
  test(`sidebar shortcut appears once stage=ready (locale=${locale})`, async ({ page }) => {
    const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
    await page.addInitScript(value => localStorage.setItem("pi-web-locale", value), locale);
    await page.route("**/api/update", route => route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
        channel: "stable", stage: "ready", stagedVersion: "0.1.77",
      }),
    }));
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(bridge.url);
      const expected = locale === "zh" ? "重启更新到 v0.1.77" : "Restart to update";
      await expect(page.getByRole("button", { name: expected, exact: true })).toBeVisible();
    } finally { await bridge.close(); }
  });
}

test("clicking ready shortcut when backend returns 202 scheduled (canForce=false) shows calm scheduled UI with zero error toasts and no confirm dialog", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let scheduled = false;
  let cancelBody: unknown = null;
  let dialogSeen = false;
  page.on("dialog", async dialog => { dialogSeen = true; await dialog.dismiss(); });
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  await page.route("**/api/update/cancel", async route => {
    cancelBody = route.request().postDataJSON();
    scheduled = false;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ cancelled: true, scope: "schedule", dataPreserved: true }) });
  });
  await page.route("**/api/update", async route => {
    if (route.request().method() === "POST") {
      scheduled = true;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          accepted: true,
          status: "scheduled",
          version: "0.1.77",
          blockers: [{ kind: "chat", message: "当前聊天仍在运行" }],
          canForce: false,
        }),
      });
    } else {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(scheduled
          ? {
            current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
            channel: "stable", stage: "scheduled", stagedVersion: "0.1.77",
            scheduled: { version: "0.1.77", blockers: [{ kind: "chat", message: "当前聊天仍在运行" }], canForce: false },
          }
          : {
            current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
            channel: "stable", stage: "ready", stagedVersion: "0.1.77",
          }),
      });
    }
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await page.getByRole("button", { name: "重启更新到 v0.1.77", exact: true }).click();
    await expect(page.getByText(/已预约更新 v0\.1\.77/)).toBeVisible();
    await expect(page.getByRole("button", { name: "取消预约", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "关闭终端并立即重启", exact: true })).toHaveCount(0);
    await expect(page.locator("[data-toast-viewport]")).toBeEmpty();
    expect(dialogSeen).toBe(false);

    // Settings reflects the same scheduled state cleanly.
    await page.getByRole("button", { name: "Pi 设置", exact: true }).click();
    const region = page.getByRole("region", { name: "应用更新" });
    await expect(region.getByRole("button", { name: "取消预约", exact: true })).toBeVisible();
    await expect(region.getByRole("button", { name: "关闭终端并立即重启", exact: true })).toHaveCount(0);
    await expect(region.getByRole("alert")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "取消预约", exact: true }).click();
    await expect.poll(() => cancelBody).toEqual({ sessionId: "update-test", scope: "schedule" });
    await expect(page.getByRole("button", { name: "重启更新到 v0.1.77", exact: true })).toBeVisible();
  } finally { await bridge.close(); }
});

test("SSE update_state scheduled (canForce=true) enables force-restart and sends POST /api/update with force: true", async ({ page }) => {
  const forceFlags: boolean[] = [];
  let restarted = false;
  let dialogSeen = false;
  const selfUpdateHost: BridgeHost = {
    ...host,
    selfUpdate: {
      async status() {
        return {
          current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
          channel: "stable", stage: "ready", stagedVersion: "0.1.77",
        };
      },
      async check() {
        return {
          current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
          channel: "stable", stage: "ready", stagedVersion: "0.1.77",
        };
      },
      async runningVersion() { return restarted ? "0.1.77" : "0.1.76"; },
      async prepare() { return { version: "0.1.77", launcher: "/prepared" }; },
      async requestRestart(_prepared, options) {
        const force = Boolean(options?.force);
        forceFlags.push(force);
        if (!force) throw Object.assign(new Error("view_barrier"), { code: "view_barrier" });
        restarted = true;
      },
    },
  };
  const bridge = await startBridge(selfUpdateHost, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  const origin = new URL(bridge.url).origin;
  const token = new URL(bridge.url).hash.slice(1);
  page.on("dialog", async dialog => { dialogSeen = true; await dialog.dismiss(); });
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await expect(page.getByRole("button", { name: "重启更新到 v0.1.77", exact: true })).toBeVisible();

    // Trigger view_barrier on the server so it pushes a real SSE update_state { stage: "scheduled", canForce: true }.
    const res = await fetch(`${origin}/api/update`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ sessionId: "update-test", channel: "stable", version: "0.1.77" }),
    });
    expect(res.status).toBe(409);

    const forceButton = page.getByRole("button", { name: "关闭终端并立即重启", exact: true });
    await expect(forceButton).toBeVisible();
    await expect(forceButton).toBeEnabled();
    await expect(page.getByRole("button", { name: "取消预约", exact: true })).toBeVisible();
    await expect(page.locator("[data-toast-viewport]")).toBeEmpty();

    const reload = page.waitForEvent("domcontentloaded");
    await forceButton.click();
    expect(dialogSeen).toBe(false);
    await expect.poll(() => forceFlags).toEqual([false, true]);
    await reload;
  } finally { await bridge.close(); }
});

test("SSE update_state restarting automatically polls /api/update/version and reloads when target matches", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let ready = false;
  let versionChecks = 0;
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  await page.route("**/api/update", route => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(ready
      ? { current: "0.1.77", latest: "0.1.77", available: false, canRestart: true, channel: "stable", stage: "idle" }
      : { current: "0.1.76", latest: "0.1.77", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.1.77" }),
  }));
  await page.route("**/api/update/version", async route => {
    versionChecks++;
    ready = versionChecks >= 2;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ current: ready ? "0.1.77" : "0.1.76" }) });
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await expect(page.getByRole("button", { name: "重启更新到 v0.1.77", exact: true })).toBeVisible();

    const reload = page.waitForEvent("domcontentloaded");
    bridge.publish({
      type: "update_state",
      status: {
        current: "0.1.76",
        latest: "0.1.77",
        available: true,
        canRestart: true,
        channel: "stable",
        stage: "restarting",
        stagedVersion: "0.1.77",
      },
    });
    await expect(page.getByRole("button", { name: /正在重启/ })).toBeDisabled();
    await reload;
    await expect(page.getByRole("button", { name: /Pi 设置/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /重启更新到/ })).toHaveCount(0);
    expect(versionChecks).toBeGreaterThanOrEqual(2);
  } finally { await bridge.close(); }
});

test("Settings UpdateRow manual Check now calls GET /api/update?refresh=1 and displays skippedFailedVersion notice and staging status", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  const seenUrls: string[] = [];
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  await page.route("**/api/update**", async route => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.pathname !== "/api/update") { await route.continue(); return; }
    seenUrls.push(reqUrl.pathname + reqUrl.search);
    const isRefresh = reqUrl.searchParams.get("refresh") === "1";
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(isRefresh
        ? {
          current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
          channel: "stable", stage: "staging", skippedFailedVersion: "0.1.77",
        }
        : {
          current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
          channel: "stable", stage: "idle", skippedFailedVersion: "0.1.77",
        }),
    });
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await expect.poll(() => seenUrls).toEqual(["/api/update"]);

    await page.getByRole("button", { name: "Pi 设置", exact: true }).click();
    const region = page.getByRole("region", { name: "应用更新" });
    await expect(region.getByText(/已跳过.*0\.1\.77/)).toBeVisible();

    await region.getByRole("button", { name: "检查更新", exact: true }).click();
    await expect.poll(() => seenUrls).toEqual(["/api/update", "/api/update?refresh=1"]);
    await expect(region.getByText(/正在后台下载/)).toBeVisible();
    await expect(page.getByRole("button", { name: /重启更新到|下载升级/ })).toHaveCount(0);
  } finally { await bridge.close(); }
});

test("update_confirm_required 409 from POST /api/update never pops window.confirm or error toast", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let awaitingConfirm = false;
  let dialogSeen = false;
  page.on("dialog", async dialog => { dialogSeen = true; await dialog.dismiss(); });
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  await page.route("**/api/update", async route => {
    if (route.request().method() === "POST") {
      awaitingConfirm = true;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "部分插件视图未确认保存", reason: "update_confirm_required" }),
      });
    } else {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(awaitingConfirm
          ? {
            current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
            channel: "stable", stage: "scheduled", stagedVersion: "0.1.77",
            scheduled: { version: "0.1.77", blockers: [{ kind: "terminal", message: "部分插件视图未确认保存" }], canForce: true },
          }
          : {
            current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
            channel: "stable", stage: "ready", stagedVersion: "0.1.77",
          }),
      });
    }
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await page.getByRole("button", { name: "重启更新到 v0.1.77", exact: true }).click();
    await expect(page.getByRole("button", { name: "关闭终端并立即重启", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "取消预约", exact: true })).toBeVisible();
    await expect(page.locator("[data-toast-viewport]")).toBeEmpty();
    expect(dialogSeen).toBe(false);
  } finally { await bridge.close(); }
});

test("in-flight forceRestart disables cancel schedule and hides Cancel download in Settings and sidebar", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let cancelCalls = 0;
  let releaseRestart: () => void = () => {};
  const restartPending = new Promise<void>(resolve => { releaseRestart = resolve; });
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  await page.route("**/api/update/cancel", async route => {
    cancelCalls++;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ cancelled: true, scope: "schedule", dataPreserved: true }) });
  });
  await page.route("**/api/update", async route => {
    if (route.request().method() === "POST") {
      await restartPending;
      await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ accepted: true, status: "restarting", version: "0.1.77" }) });
    } else {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
          channel: "stable", stage: "scheduled", stagedVersion: "0.1.77",
          recovery: { version: "0.1.77", phase: "prepared", canCancel: true },
          scheduled: { version: "0.1.77", blockers: [{ kind: "terminal", message: "终端会话仍在运行" }], canForce: true },
        }),
      });
    }
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await page.getByRole("button", { name: "Pi 设置", exact: true }).click();
    const region = page.getByRole("region", { name: "应用更新" });
    await expect(region.getByRole("button", { name: "取消预约", exact: true })).toBeEnabled();
    await expect(region.getByRole("button", { name: "取消下载", exact: true })).toHaveCount(0);
    await expect(region.getByRole("button", { name: "取消未完成的升级", exact: true })).toHaveCount(0);

    await region.getByRole("button", { name: "关闭终端并立即重启", exact: true }).click();
    await expect(region.getByRole("button", { name: "正在重启…", exact: true })).toBeDisabled();
    await expect(region.getByRole("button", { name: "取消预约", exact: true })).toBeDisabled();
    await expect(region.getByRole("button", { name: "取消下载", exact: true })).toHaveCount(0);
    await expect(region.getByRole("button", { name: "取消未完成的升级", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "取消预约", exact: true }).first()).toBeDisabled();
    expect(cancelCalls).toBe(0);
    releaseRestart();
    await expect(region.getByText(/正在重启并等待新版连接/)).toBeVisible();
  } finally { releaseRestart(); await bridge.close(); }
});

test("in-flight ready restart never flashes Cancel download and disables recovery cancel", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let releaseRestart: () => void = () => {};
  const restartPending = new Promise<void>(resolve => { releaseRestart = resolve; });
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  await page.route("**/api/update", async route => {
    if (route.request().method() === "POST") {
      await restartPending;
      await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ accepted: true, status: "restarting", version: "0.1.77" }) });
    } else {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          current: "0.1.76", latest: "0.1.77", available: true, canRestart: true,
          channel: "stable", stage: "ready", stagedVersion: "0.1.77",
          recovery: { version: "0.1.77", phase: "prepared", canCancel: true },
        }),
      });
    }
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await page.getByRole("button", { name: "Pi 设置", exact: true }).click();
    const region = page.getByRole("region", { name: "应用更新" });
    await expect(region.getByRole("button", { name: "取消未完成的升级", exact: true })).toBeEnabled();

    await region.getByRole("button", { name: "重启完成升级", exact: true }).click();
    await expect(region.getByRole("button", { name: "正在安装…", exact: true })).toBeDisabled();
    await expect(region.getByRole("button", { name: "取消下载", exact: true })).toHaveCount(0);
    await expect(region.getByRole("button", { name: "取消未完成的升级", exact: true })).toBeDisabled();
    releaseRestart();
    await expect(region.getByText(/正在重启并等待新版连接/)).toBeVisible();
  } finally { releaseRestart(); await bridge.close(); }
});

test("reconnecting to vNew idle status matching armed targetVersion reloads immediately instead of cancelling polling", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  let upgraded = false;
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "zh"));
  await page.route("**/api/update", route => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(upgraded
      ? { current: "0.1.91", latest: "0.1.91", available: false, canRestart: true, channel: "stable", stage: "idle" }
      : { current: "0.1.90", latest: "0.1.91", available: true, canRestart: true, channel: "stable", stage: "ready", stagedVersion: "0.1.91" }),
  }));
  // Keep /api/update/version pinned to old version so only the reconnect status match can trigger reload.
  await page.route("**/api/update/version", route => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ current: "0.1.90" }),
  }));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await expect(page.getByRole("button", { name: "重启更新到 v0.1.91", exact: true })).toBeVisible();

    bridge.publish({
      type: "update_state",
      status: {
        current: "0.1.90", latest: "0.1.91", available: true, canRestart: true,
        channel: "stable", stage: "restarting", stagedVersion: "0.1.91",
      },
    });
    await expect(page.getByRole("button", { name: /正在重启/ })).toBeDisabled();

    const reload = page.waitForEvent("domcontentloaded", { timeout: 6_000 });
    upgraded = true;
    // Simulate planned shutdown/reconnect returning vNew { current: "0.1.91", stage: "idle" }.
    bridge.publish({
      type: "update_state",
      status: {
        current: "0.1.91", latest: "0.1.91", available: false, canRestart: true,
        channel: "stable", stage: "idle",
      },
    });
    await reload;
    await expect(page.getByRole("button", { name: /Pi 设置/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /重启更新到/ })).toHaveCount(0);
  } finally { await bridge.close(); }
});

test("planned shutdown with reconnect=true never flashes restarting error alert", async ({ page }) => {
  const bridge = await startBridge(host, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
  await page.addInitScript(() => localStorage.setItem("pi-web-locale", "en"));
  await page.route("**/api/update", route => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ current: "0.1.90", latest: "0.1.90", available: false, canRestart: true, channel: "stable", stage: "idle" }),
  }));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bridge.url);
    await expect(page.getByRole("button", { name: "Pi Settings", exact: true })).toBeVisible();

    bridge.publish({ type: "shutdown", reconnect: true });
    await page.waitForTimeout(300);
    await expect(page.getByText("Pi web service is restarting")).toHaveCount(0);
  } finally { await bridge.close(); }
});
