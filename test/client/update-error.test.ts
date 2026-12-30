import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../../src/client/bridge/http-error.ts";
import { isDeferredUpdateError, updateErrorMessage } from "../../src/client/settings/update-error.ts";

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
