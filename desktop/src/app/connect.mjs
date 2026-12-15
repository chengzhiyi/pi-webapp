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
 * For a hung backend (`health-failed`), an optional `stopHungBackend` callback lets the
 * user explicitly confirm stopping that exact PID (normal stop, or `--force` fallback)
 * right from the dialog instead of copying a terminal command.
 * @param {any} backend
 * @param {{ showMessageBox: (options: any) => Promise<{ response: number }>, openExternal: (url: string) => Promise<any>,
 *   checkDesktopUpdates?: () => Promise<any>, copyText?: (text: string) => void,
 *   stopHungBackend?: (options: { pid: number, force: boolean }) => Promise<any>,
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
    const recheck = t("重新检查", "Check Again");
    const browser = t("在浏览器继续使用", "Continue in Browser");
    const stopHung = t("停止卡住的后台并重试…", "Stop Hung Backend & Retry…");
    const copy = t("复制停止命令", "Copy Stop Command");
    const desktopUpdates = t("检查桌面更新", "Check for Desktop Updates");
    const canStopHung = Boolean(error.code === "health-failed" && error.backend?.stoppable && typeof error.backend.pid === "number" && stopHungBackend);
    const command = error.backend?.stoppable && copyText && typeof backend.stopCommand === "function" ? backend.stopCommand() : undefined;
    const buttons = [recheck, ...(error.browserUrl ? [browser] : []), ...(canStopHung ? [stopHung] : []), ...(command ? [copy] : []),
      ...(checkDesktopUpdates ? [desktopUpdates] : []), t("退出", "Quit")];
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
      if (choice === stopHung && canStopHung && stopHungBackend) {
        const confirm = await showMessageBox({ type: "warning", title: t("停止卡住的后台？", "Stop the Hung Backend?"),
          message: t("确认停止当前无响应的后台服务？", "Stop the unresponsive background service?"),
          detail: [...identityLines(error.backend),
            ...(error.reason === "io-stalled" ? [t("检测到该后台的文件 I/O 已卡死，正常停止大概率会超时；如无未保存的插件编辑，建议直接选择「强制停止」。", "This backend's file I/O appears stalled, so a normal stop will likely time out. If you have no unsaved plugin edits, choose Force Stop directly.")] : []),
            t("停止将结束该后台上仍在运行的聊天任务和终端。\n• 正常停止：会尝试等待插件保存确认，若服务已卡死可能超时。\n• 强制停止：直接结束卡住的后台进程树，未保存的插件编辑可能丢失。",
              "Stopping ends any running chat tasks and terminals on that backend.\n• Stop Normally: waits for plugin save confirmations, which may time out if the service is hung.\n• Force Stop: ends the hung backend process tree directly; unsaved plugin edits may be lost.")].join("\n\n"),
          buttons: [t("取消", "Cancel"), t("正常停止", "Stop Normally"), t("强制停止", "Force Stop")],
          defaultId: 0, cancelId: 0, noLink: true });
        if (confirm.response !== 1 && confirm.response !== 2) continue;
        const force = confirm.response === 2;
        try {
          await stopHungBackend({ pid: error.backend.pid, force });
          break;
        } catch (stopError) {
          const message = stopError instanceof Error ? stopError.message : String(stopError);
          if (!force) {
            const escalate = await showMessageBox({ type: "warning", title: t("正常停止未完成", "Normal Stop Did Not Complete"),
              message: t("卡住的后台未能正常停止，是否强制停止？", "The hung backend did not stop normally. Force stop it?"),
              detail: [message, t("强制停止会跳过插件保存确认并结束该后台进程树，未保存的插件编辑可能丢失。",
                "Force stopping skips plugin save confirmations and ends the backend process tree. Unsaved plugin edits may be lost.")].join("\n\n"),
              buttons: [t("返回", "Back"), t("强制停止", "Force Stop")], defaultId: 0, cancelId: 0, noLink: true });
            if (escalate.response !== 1) continue;
            try {
              await stopHungBackend({ pid: error.backend.pid, force: true });
              break;
            } catch (forceError) {
              await showMessageBox({ type: "warning", title: t("未能停止后台", "Could Not Stop Backend"),
                message: forceError instanceof Error ? forceError.message : String(forceError),
                buttons: [t("确定", "OK")], defaultId: 0, cancelId: 0, noLink: true });
              continue;
            }
          }
          await showMessageBox({ type: "warning", title: t("未能停止后台", "Could Not Stop Backend"),
            message, buttons: [t("确定", "OK")], defaultId: 0, cancelId: 0, noLink: true });
          continue;
        }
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
