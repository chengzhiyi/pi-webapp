import { DesktopConnectionError } from "./backend.mjs";
import { localize as t } from "./locale.mjs";

function identityLines(identity) {
  if (!identity) return [];
  const pid = identity.pid ? ` · PID ${identity.pid}` : "";
  return [t(`后台：版本 ${identity.version} · ${identity.runtimeKind}${pid}`, `Backend: version ${identity.version} · ${identity.runtimeKind}${pid}`),
    ...(identity.cwd ? [t(`工作目录：${identity.cwd}`, `Working directory: ${identity.cwd}`)] : [])];
}

/**
 * Recovery stays non-destructive by default: never stops or upgrades automatically.
 * For a hung backend (`health-failed`), an optional `stopHungBackend` callback presents
 * a single-step dialog with "Restart Backend & Open" as the primary action, hiding
 * terminal commands and escalating graceful stop to force cleanup automatically.
 * @param {any} backend
 * @param {{ showMessageBox: (options: any) => Promise<{ response: number }>, openExternal: (url: string) => Promise<any>,
 *   checkDesktopUpdates?: () => Promise<any>, copyText?: (text: string) => void,
 *   stopHungBackend?: (options: { pid: number, reason?: string }) => Promise<any>,
 *   isInstalling?: () => boolean }} options
 */
export async function connectBackend(backend, { showMessageBox, openExternal, checkDesktopUpdates, copyText, stopHungBackend, isInstalling = () => false }) {
  while (true) {
    let error;
    try { return await backend.connect(); }
    catch (value) {
      if (!(value instanceof DesktopConnectionError)) throw value;
      error = value;
    }
    const canStopHung = Boolean(error.code === "health-failed" && error.backend?.stoppable && typeof error.backend.pid === "number" && stopHungBackend);
    const desktopUpdates = t("检查桌面更新", "Check for Desktop Updates");
    const quit = t("退出", "Quit");
    if (canStopHung && stopHungBackend) {
      const restartAndOpen = t("重启后台并打开", "Restart Backend & Open");
      const retry = t("重试连接", "Retry");
      const buttons = [restartAndOpen, retry, ...(checkDesktopUpdates ? [desktopUpdates] : []), quit];
      const message = error.reason === "io-stalled"
        ? t("本地后台服务的文件 I/O 已无响应，需要重启后台才能打开。", "The local background service has stalled file I/O and needs to be restarted to open.")
        : error.reason === "unreachable"
          ? t("无法连接已有本地后台服务，需要重启后台才能打开。", "Could not reach the existing local background service. Restart it to open.")
          : t("本地后台服务暂时没有响应，需要重启后台才能打开。", "The local background service is not responding and needs to be restarted to open.");
      const guidance = error.backend?.runtimeKind === "npm"
        ? t("该服务由终端（npm）启动。点击「重启后台并打开」将结束无响应的服务并重新启动应用；该服务上正在进行的任务或未保存的插件编辑可能会中断。",
          "This service was started from a terminal (npm). Click Restart Backend & Open to stop the unresponsive service and reopen the app. Running tasks or unsaved plugin edits on that service may be interrupted.")
        : t("点击「重启后台并打开」将自动清理卡住的后台进程并重新启动应用。未保存的插件编辑或正在进行的任务可能会中断。",
          "Click Restart Backend & Open to clean up the hung background service and reopen the app. Unsaved plugin edits or running tasks may be interrupted.");
      const detail = [...identityLines(error.backend), guidance].join("\n\n");
      while (true) {
        const answer = await showMessageBox({ type: "warning", title: t("后台服务暂时无响应", "Background Service Unresponsive"),
          message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true });
        const choice = buttons[answer.response];
        if (choice === restartAndOpen) {
          try {
            await stopHungBackend({ pid: error.backend.pid, reason: error.reason });
            break;
          } catch (stopError) {
            await showMessageBox({ type: "warning", title: t("未能重启后台", "Could Not Restart Backend"),
              message: stopError instanceof Error ? stopError.message : String(stopError),
              buttons: [t("确定", "OK")], defaultId: 0, cancelId: 0, noLink: true });
            continue;
          }
        }
        if (choice === retry) break;
        if (choice === desktopUpdates && checkDesktopUpdates) {
          await checkDesktopUpdates();
          if (isInstalling()) return null;
          break;
        }
        return null;
      }
      continue;
    }
    const recheck = t("重新检查", "Check Again");
    const browser = t("在浏览器继续使用", "Continue in Browser");
    const copy = t("复制停止命令", "Copy Stop Command");
    const command = error.backend?.stoppable && copyText && typeof backend.stopCommand === "function" ? backend.stopCommand() : undefined;
    const buttons = [recheck, ...(error.browserUrl ? [browser] : []), ...(command ? [copy] : []),
      ...(checkDesktopUpdates ? [desktopUpdates] : []), quit];
    const detail = [...identityLines(error.backend),
      t("现有后台及其任务保持运行。重新检查不会重启、升级或停止服务。", "The existing backend and its tasks keep running. Checking again will not restart, upgrade, or stop the service."),
      ...(command ? [t(`桌面应用不会停止不是它启动的服务。如果这是不再需要的残留或卡住的后台，可在终端运行：\n${command}\n若停止一直在等待，可在命令末尾加 --force 再运行一次；这会跳过插件保存确认，未保存的插件编辑可能丢失。`,
        `The desktop app never stops a service it did not start. If this is a leftover or hung backend you no longer need, run this in a terminal:\n${command}\nIf the stop keeps waiting, run it again with --force added. That skips plugin save confirmations, so unsaved plugin edits may be lost.`)] : [])];
    let copied = false;
    while (true) {
      const answer = await showMessageBox({ type: "warning", title: t("暂时无法连接已有服务", "Cannot connect to the existing service"),
        message: error.message,
        detail: [...detail, ...(copied ? [t("停止命令已复制到剪贴板。", "The stop command was copied to the clipboard.")] : [])].join("\n\n"),
        buttons, defaultId: buttons.length - 1, cancelId: buttons.length - 1, noLink: true });
      const choice = buttons[answer.response];
      if (choice === copy && command && copyText) {
        // Copying is display-only; re-show the dialog without re-probing the backend.
        copyText(command);
        copied = true;
        continue;
      }
      if (choice === recheck) break;
      if (choice === desktopUpdates && checkDesktopUpdates) {
        await checkDesktopUpdates();
        if (isInstalling()) return null;
        break;
      }
      if (choice === browser && error.browserUrl) {
        // Backend only supplies a loopback URL after authenticating the version endpoint.
        await openExternal(error.browserUrl);
      }
      return null;
    }
  }
}

/**
 * Fatal cold-startup recovery dialog. When the desktop runtime exists and startup fails
 * (e.g. a broken business-package selection or corrupt upgrade journal), let the user
 * invoke the shell-level upgrade reset escape hatch before exiting.
 * @param {{ appName: string, backend?: any, error: any, allowReset?: boolean,
 *   showMessageBox: (options: any) => Promise<{ response: number }> }} options
 */
export async function confirmStartupReset({ appName, backend, error, allowReset = true, showMessageBox }) {
  const canReset = Boolean(allowReset && backend?.agentDir && backend?.bundled && error?.code !== "ENOENT");
  const detail = [
    error?.code === "ENOENT"
      ? t("缺少桌面运行环境，请先运行 npm run desktop:prepare 或重新安装桌面应用。", "The desktop runtime is missing. Run npm run desktop:prepare or reinstall the desktop app.")
      : String(error?.message ?? error),
    ...(canReset ? [t("若因业务包升级状态异常导致无法启动，可清理升级记录（移至 pi-web/upgrade-reset，不删除任何文件）并用内置版本重试。聊天、设置、插件代码和数据不受影响。",
      "If broken app package update records are blocking startup, you can move them into pi-web/upgrade-reset (nothing is deleted) and retry with the bundled version. Chats, settings, plugin code and data are not affected.")] : []),
    ...(backend?.logPath ? [t(`日志：${backend.logPath}`, `Logs: ${backend.logPath}`)] : []),
  ].join("\n\n");
  if (!canReset) {
    await showMessageBox({ type: "error", title: t(`${appName} 启动失败`, `${appName} failed to start`),
      message: t(`${appName} 无法启动`, `${appName} could not start`), detail,
      buttons: [t("退出", "Quit")], defaultId: 0, cancelId: 0, noLink: true });
    return false;
  }
  const answer = await showMessageBox({ type: "error", title: t(`${appName} 启动失败`, `${appName} failed to start`),
    message: t(`${appName} 无法启动`, `${appName} could not start`), detail,
    buttons: [t("清理升级状态并重试", "Reset Update State and Retry"), t("退出", "Quit")],
    defaultId: 1, cancelId: 1, noLink: true });
  return answer.response === 0;
}
