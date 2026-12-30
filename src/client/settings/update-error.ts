import { HttpError } from "#client/bridge/http-error.ts";

const backendMessages: Record<string, string> = {
  "请等待当前回复结束后再升级": "Wait for the current reply to finish before updating.",
  "请等待所有聊天任务结束后再升级": "Wait for all chat tasks to finish before updating.",
  "插件操作正在进行，请完成后再升级": "A plugin operation is in progress. Wait for it to finish before updating.",
  "下载完成；当前聊天仍在运行，请结束任务后再升级": "Download complete; a chat is still running. Wait for it to finish, then click restart to update.",
  "本地文件 I/O 无响应，后台可能已卡死": "Local file I/O is unresponsive; the backend may be stalled.",
  "本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后再检查更新。": "Local file I/O is unresponsive; the backend may be stalled. Restart pi-webapp and check for updates again.",
  "本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后再升级。": "Local file I/O is unresponsive; the backend may be stalled. Restart pi-webapp and try updating again.",
  "本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后重试。": "Local file I/O is unresponsive; the backend may be stalled. Restart pi-webapp and try again.",
  "取消超时：后台本地文件 I/O 可能已卡死，请重启 pi-webapp。": "Cancel timed out: backend local file I/O may be stalled. Restart pi-webapp.",
};

/** True when the backend intentionally deferred an update due to active work (HTTP 409), not a failure. */
export function isDeferredUpdateError(cause: unknown): boolean {
  return cause instanceof HttpError && cause.status === 409;
}

export function updateErrorMessage(cause: unknown, locale: "zh" | "en", action: "check" | "install"): string {
  if (cause instanceof HttpError && cause.status === 404) {
    return locale === "zh"
      ? "后台服务仍在运行旧版。请重启 pi-webapp 后重新打开页面，再检查更新。"
      : "The background service is still running an older version. Restart pi-webapp, reopen this page, then check again.";
  }
  if (cause instanceof Error && cause.message) {
    const translated = locale === "en" ? backendMessages[cause.message] : undefined;
    return translated ?? cause.message;
  }
  if (action === "check") return locale === "zh" ? "检查更新失败" : "Could not check for updates";
  return locale === "zh" ? "升级失败" : "Update failed";
}
