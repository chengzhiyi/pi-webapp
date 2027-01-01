import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../../src/client/bridge/http-error.ts";
import {
  isConfirmRequiredUpdateError,
  isDeferredUpdateError,
  isSidebarShortcutVisible,
  localizeUpdateBlocker,
  resolveRestartTargetVersion,
  updateErrorMessage,
} from "../../src/client/settings/update-error.ts";

test("old bridge 404 explains that the service must restart", () => {
  const error = new HttpError("未找到", 404);
  assert.match(updateErrorMessage(error, "zh", "check"), /旧版.*重启 pi-webapp/);
  assert.match(updateErrorMessage(error, "en", "check"), /older version.*Restart pi-webapp/);
  assert.doesNotMatch(updateErrorMessage(error, "zh", "check"), /未找到/);
});

test("busy update errors are localized without changing the Chinese original", () => {
  const cause = new HttpError("请等待当前回复结束后再升级", 409);
  assert.equal(updateErrorMessage(cause, "en", "install"), "Wait for the current reply to finish before updating.");
  assert.equal(updateErrorMessage(cause, "zh", "install"), "请等待当前回复结束后再升级");
  assert.equal(updateErrorMessage(new HttpError("请等待所有聊天任务结束后再升级", 409), "en", "install"), "Wait for all chat tasks to finish before updating.");
  assert.equal(updateErrorMessage(new HttpError("插件操作正在进行，请完成后再升级", 409), "en", "install"), "A plugin operation is in progress. Wait for it to finish before updating.");
});

test("other update errors keep their useful detail", () => {
  assert.equal(updateErrorMessage(new HttpError("npm 暂不可用", 503), "zh", "check"), "npm 暂不可用");
  assert.equal(updateErrorMessage(null, "en", "install"), "Update failed");
});

test("io_stalled and cancel timeout errors localize cleanly in English while keeping Chinese originals", () => {
  const stalledUpdate = new HttpError("本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后再升级。", 503);
  assert.equal(updateErrorMessage(stalledUpdate, "zh", "install"), "本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后再升级。");
  assert.match(updateErrorMessage(stalledUpdate, "en", "install"), /Local file I\/O is unresponsive.*Restart pi-webapp/);

  const stalledCheck = new HttpError("本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后再检查更新。", 503);
  assert.match(updateErrorMessage(stalledCheck, "en", "check"), /Local file I\/O is unresponsive.*Restart pi-webapp/);

  const cancelTimeout = new HttpError("取消超时：后台本地文件 I/O 可能已卡死，请重启 pi-webapp。", 500);
  assert.match(updateErrorMessage(cancelTimeout, "en", "install"), /Cancel timed out.*Restart pi-webapp/);
});

test("post-download busy conflict localizes cleanly and is classified as deferred rather than failed", () => {
  const busyAfterDownload = new HttpError("下载完成；当前聊天仍在运行，请结束任务后再升级", 409, "update_busy_after_download");
  assert.equal(updateErrorMessage(busyAfterDownload, "zh", "install"), "下载完成；当前聊天仍在运行，请结束任务后再升级");
  assert.match(updateErrorMessage(busyAfterDownload, "en", "install"), /Download complete.*chat is still running/i);
  assert.equal(isDeferredUpdateError(busyAfterDownload), true);
  assert.equal(isDeferredUpdateError(new HttpError("请等待当前回复结束后再升级", 409)), true);
  assert.equal(isDeferredUpdateError(new HttpError("Installation failed", 500)), false);
  assert.equal(isDeferredUpdateError(new HttpError("npm 暂不可用", 503)), false);
  assert.equal(isDeferredUpdateError(new Error("network error")), false);
});

test("confirm-required 409 is distinguished from other deferred conflicts", () => {
  const confirm = new HttpError("部分插件视图未确认保存", 409, "update_confirm_required");
  assert.equal(isConfirmRequiredUpdateError(confirm), true);
  assert.equal(isConfirmRequiredUpdateError(new HttpError("busy", 409, "update_busy_after_download")), false);
  assert.equal(isConfirmRequiredUpdateError(new HttpError("boom", 500, "update_confirm_required")), false);
  assert.equal(isConfirmRequiredUpdateError(new Error("network error")), false);
});

test("update blocker messages localize cleanly in English and keep Chinese originals", () => {
  assert.equal(localizeUpdateBlocker("当前聊天仍在运行", "en"), "A chat is still running");
  assert.equal(localizeUpdateBlocker("当前聊天仍在运行", "zh"), "当前聊天仍在运行");
  assert.equal(localizeUpdateBlocker("有 2 个后台聊天任务仍在运行", "en"), "2 background chat task(s) are still running");
  assert.equal(localizeUpdateBlocker("后台工作流任务正在运行", "en"), "A background workflow job is running");
  assert.equal(localizeUpdateBlocker("登录流程正在进行中", "en"), "A sign-in flow is in progress");
  assert.equal(localizeUpdateBlocker("插件资源尚未确认关闭", "en"), "Plugin resources have not confirmed closing");
  assert.match(
    localizeUpdateBlocker("部分插件视图未确认保存（未保存内容会保留在插件视图恢复记录中），插件后台任务也可能被中断", "en"),
    /Some plugin views have not confirmed saving/,
  );
});

test("sidebar shortcut visibility gates on ready/scheduled/restarting and preserves legacy fallback", () => {
  const base = { current: "0.1.76", latest: "0.1.77", available: true, canRestart: true };
  assert.equal(isSidebarShortcutVisible(null, null), false);
  assert.equal(isSidebarShortcutVisible({ ...base, stage: "idle" }, null), false);
  assert.equal(isSidebarShortcutVisible({ ...base, stage: "checking" }, null), false);
  assert.equal(isSidebarShortcutVisible({ ...base, stage: "staging" }, null), false);
  assert.equal(isSidebarShortcutVisible({ ...base, stage: "ready", stagedVersion: "0.1.77" }, null), true);
  assert.equal(isSidebarShortcutVisible({ ...base, stage: "ready", canRestart: false }, null), false);
  assert.equal(isSidebarShortcutVisible({ ...base, available: false, canRestart: false, stage: "scheduled" }, null), true);
  assert.equal(isSidebarShortcutVisible({ ...base, available: false, canRestart: false, stage: "restarting" }, null), true);
  assert.equal(isSidebarShortcutVisible({ ...base, stage: "idle" }, "0.1.77"), true);
  // Legacy server omitting stage completely keeps backward fallback.
  assert.equal(isSidebarShortcutVisible(base, null), true);
  assert.equal(isSidebarShortcutVisible({ ...base, available: false }, null), false);
  assert.equal(isSidebarShortcutVisible({ ...base, canRestart: false }, null), false);
});

test("resolveRestartTargetVersion prefers stagedVersion, scheduled version, latest, recovery, then fallback", () => {
  const base = { current: "0.1.76", latest: "0.1.77", available: true, canRestart: true };
  assert.equal(resolveRestartTargetVersion({ ...base, stagedVersion: "0.1.78", scheduled: { version: "0.1.79", blockers: [], canForce: false } }, "0.1.70"), "0.1.78");
  assert.equal(resolveRestartTargetVersion({ ...base, scheduled: { version: "0.1.79", blockers: [], canForce: false } }, "0.1.70"), "0.1.79");
  assert.equal(resolveRestartTargetVersion(base, "0.1.70"), "0.1.77");
  assert.equal(resolveRestartTargetVersion({ ...base, latest: null, recovery: { version: "0.1.80", phase: "prepared", canCancel: true } }, "0.1.70"), "0.1.80");
  assert.equal(resolveRestartTargetVersion({ ...base, latest: null }, "0.1.70"), "0.1.70");
  assert.equal(resolveRestartTargetVersion({ ...base, latest: null }, null), null);
});
