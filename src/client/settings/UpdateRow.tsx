import { useAppUpdate, type AppUpdateActions } from "./useAppUpdate.ts";
import { useAppUpdateContext, type AppUpdateController } from "./AppUpdateProvider.tsx";
import { useLocale, textFor } from "#ui/locale/preference.ts";
import { Button } from "#ui/primitives/Button.tsx";
import { IconChevronRightOutline14 } from "#ui/primitives/icons/index.tsx";
import { SettingsSelect } from "./SettingsSelect.tsx";
import { desktopClient } from "#ui/layout/desktop-client.ts";
import { localizeUpdateBlocker } from "./update-error.ts";
import css from "./UpdateRow.module.css";

export function UpdateRow(props: AppUpdateActions) {
  const controller = useAppUpdateContext();
  return controller ? <UpdateRowContent {...props} controller={controller} /> : <StandaloneUpdateRow {...props} />;
}

function StandaloneUpdateRow(props: AppUpdateActions) {
  const controller = useAppUpdate(props);
  return <UpdateRowContent {...props} controller={controller} />;
}

function UpdateRowContent(props: AppUpdateActions & { controller: AppUpdateController }) {
  const locale = useLocale();
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const { status, checking, installing, cancelling, targetVersion, restartTimedOut, error, checkNow, install, forceRestart, retryVersion, changeChannel, cancel, cancelSchedule } = props.controller;

  const client = desktopClient(navigator.userAgent);
  const upToDate = Boolean(status?.latest && !status.available && !checking);
  const preparedReady = Boolean((status?.stage === "ready") || (status?.recovery?.phase === "prepared" && (!status.latest || status.recovery.version === status.latest)));
  const isScheduled = status?.stage === "scheduled";
  const isStaging = status?.stage === "staging";
  const isRestarting = Boolean(targetVersion) || status?.stage === "restarting";
  const readyVersion = status?.stagedVersion || status?.recovery?.version || status?.latest || "";
  const scheduledVersion = status?.scheduled?.version || status?.stagedVersion || status?.latest || "";
  const scheduledBlockers = (status?.scheduled?.blockers ?? []).map(blocker => localizeUpdateBlocker(blocker.message, locale)).join(locale === "zh" ? "；" : "; ");
  const summary = status
    ? <>{t("当前版本", "Current version")} {status.current}{status.available && status.latest
      ? ` → ${status.latest}`
      : upToDate && <> · <span role="status">{t("已是最新版本", "Up to date")}</span></>}</>
    : checking ? t("正在读取版本…", "Reading version…") : t("暂时无法读取版本", "Version unavailable");
  // Diagnostics stay folded unless the window, launcher or shell disagree in a way the user must act on.
  const shellMismatch = Boolean(client && status?.desktopShell && String(client.build) !== status.desktopShell.build);
  const needsAttention = shellMismatch || Boolean(status?.launcherHandoff?.required || status?.requiresDesktopUpgrade || (status?.launcher && !status.launcher.releaseChannels));
  const hasDiagnostics = Boolean(client || status?.launcher || status?.desktopShell);

  return <section className={css.group} aria-label={t("应用更新", "App updates")}>
    {status?.channel && props.setUpdateChannel && <div className={css.preference}>
      <div className={css.title}>{t("更新偏好", "Update preference")}</div>
      <SettingsSelect label={t("更新偏好", "Update preference")} menuLabel={t("选择更新偏好", "Choose update preference")} value={status.channel} disabled={checking || installing || isRestarting || restartTimedOut} onChange={channel => { void changeChannel(channel); }} options={[
        { id: "stable", label: t("稳定版（推荐）", "Stable (recommended)") },
        { id: "alpha", label: t("体验版（包含 alpha）", "Preview (including alpha)") },
      ]} />
    </div>}
    {status?.channel === "alpha" && <p className={css.note}>{t("体验版包含尚在验证的新功能，可能不稳定。", "Preview releases include features still under testing and may be unstable.")}</p>}
    <div className={css.row}>
      <div className={css.details}>
        <div className={css.title}>{t("应用更新", "App updates")}</div>
        <p className={css.summary}>{summary}</p>
      </div>
      <div className={css.actions}>
        {isScheduled && !isRestarting && status?.scheduled?.canForce && <Button variant="primary" disabled={installing || checking} onClick={() => { void forceRestart(); }}>{installing ? t("正在重启…", "Restarting…") : t("关闭终端并立即重启", "Close terminals & restart now")}</Button>}
        {isScheduled && !isRestarting && props.cancelUpdate && <Button variant="outline" disabled={cancelling || installing} onClick={() => { void cancelSchedule(); }}>{cancelling ? t("正在取消…", "Cancelling…") : t("取消预约", "Cancel schedule")}</Button>}
        {!isScheduled && !isStaging && status?.available && status.canRestart && !isRestarting && !restartTimedOut && <Button variant="primary" disabled={installing || checking} onClick={() => { void install(); }}>{installing ? t("正在安装…", "Installing…") : preparedReady ? t("重启完成升级", "Restart to update") : status.downgrade ? t("切换到稳定版并重启", "Switch to stable and restart") : t("升级并重启", "Update and restart")}</Button>}
        {(isStaging || (installing && !isScheduled && !preparedReady) || (status?.recovery?.canCancel && !isScheduled)) && props.cancelUpdate && !isRestarting && (() => {
          const showDownloadCancel = isStaging || (installing && !isScheduled && !preparedReady);
          return <Button variant="outline" disabled={cancelling || installing} onClick={() => { void cancel(); }}>{cancelling ? t("正在取消…", "Cancelling…") : showDownloadCancel ? t("取消下载", "Cancel download") : t("取消未完成的升级", "Cancel unfinished update")}</Button>;
        })()}
        <Button variant="outline" disabled={checking || installing || isRestarting} onClick={() => { void checkNow(); }}>{checking ? t("检查中…", "Checking…") : t("检查更新", "Check for updates")}</Button>
      </div>
    </div>
    {isStaging && !isRestarting && <p className={css.note} role="status">{t(`正在后台下载并校验更新${status?.latest ? ` ${status.latest}` : ""}…`, `Downloading and verifying update${status?.latest ? ` ${status.latest}` : ""} in the background…`)}</p>}
    {isScheduled && !isRestarting && <p className={css.note} role="status">
      {scheduledVersion
        ? t(`已预约在空闲后自动重启更新到 ${scheduledVersion}。`, `Scheduled to restart automatically and update to ${scheduledVersion} once idle.`)
        : t("已预约在空闲后自动重启完成更新。", "Scheduled to restart automatically once idle.")}
      {scheduledBlockers ? ` ${scheduledBlockers}` : ""}
    </p>}
    {status?.skippedFailedVersion && !installing && !isRestarting && <div className={css.skippedNotice} data-update-skipped-version={status.skippedFailedVersion}>
      <p className={css.note}>{t(`已跳过曾安装失败的版本 ${status.skippedFailedVersion}，可等待新版本或手动重试。`, `Skipped previously failed version ${status.skippedFailedVersion}. You can wait for a newer release or retry manually.`)}</p>
      {status.canRestart && !isStaging && !isScheduled && <Button variant="outline" disabled={checking || installing || restartTimedOut} onClick={() => { void retryVersion(status.skippedFailedVersion!); }}>{t("重试该版本", "Retry version")}</Button>}
    </div>}
    {status?.launcherHandoff?.required && <div className={css.note}>
      <p>{t("安装新版桌面不会自动接管仍在运行的共享后台。需要先安全交接启动器，再使用体验版在线升级。交接会等待聊天空闲、终端关闭和真实图稿保存确认，并保留原本地地址。", "Installing a desktop update does not take over a running shared backend. Safely hand off the launcher before preview updates. Handoff requires idle chats, closed terminals and real drawing save confirmations, and preserves the local address.")}</p>
      {client?.handoff
        ? <a href="pi-desktop://launcher-handoff" target="_blank" rel="noreferrer">{t("安全切换到当前桌面启动器…", "Safely switch to this desktop launcher…")}</a>
        : <p>{t("安全交接入口从桌面 build 14 开始提供。build 12 已支持体验版，但缺少旧共享后台交接功能；无需重复安装 build 12。", "The safe handoff action is available from desktop build 14. Build 12 supports preview releases but lacks shared-backend handoff; reinstalling build 12 will not help.")} <a href="https://github.com/chengzhiyi/pi-webapp/releases" target="_blank" rel="noreferrer">{t("下载支持安全交接的桌面版本", "Get a desktop release with safe handoff")}</a></p>}
      {!status.launcherHandoff.supported && <p>{t("当前后台还缺少安全交接协议：请先选择稳定版并升级业务包，再从桌面菜单重试交接。", "This backend lacks the safe handoff protocol: first update its business package on Stable, then retry from the desktop menu.")}</p>}
    </div>}
    {status?.available && !!status.pluginWarnings?.length && <div className={css.note}>
      <p>{t("以下插件在新版本中暂时不可用（不影响升级，数据保留）：", "These plugins will be unavailable on the new version (the update is not blocked; their data is kept):")}</p>
      <ul>{status.pluginWarnings.map(warning => <li key={warning.pluginId}>{warning.pluginId}: {warning.message}</li>)}</ul>
    </div>}
    {preparedReady && !installing && !isRestarting && !isScheduled && <p className={css.note}>{t(`版本 ${readyVersion} 已下载并校验完成，空闲时点击「重启完成升级」即可立即生效。`, `Version ${readyVersion} is downloaded and verified. Click "Restart to update" when idle to apply it immediately.`)}</p>}
    {status?.lastFailure && !installing && !isRestarting && <p className={css.note}>{t(`上次升级到 ${status.lastFailure.version} 未完成，已保留当前版本：`, `The last update to ${status.lastFailure.version} did not complete; the current version was kept: `)}{status.lastFailure.message}</p>}
    {status?.reason && <p className={css.note}>
      {status.reason}
      {status.updatesPaused && client && <>{" "}<a href="pi-desktop://resume-updates" target="_blank" rel="noreferrer">{t("恢复自动更新…", "Resume automatic updates…")}</a></>}
    </p>}
    {status?.requiresDesktopUpgrade && <p className={css.note}>
      <a href="https://github.com/chengzhiyi/pi-webapp/releases" target="_blank" rel="noreferrer">{t("下载新版桌面应用", "Download desktop update")}</a>
      {t("。安装支持更新通道的桌面版本后，可在此选择体验版并在线升级。", ". Install a desktop release with update-channel support, then return here to select preview and update online.")}
    </p>}
    {isRestarting && <p className={css.note} role="status">{t("正在重启并等待新版连接…", "Restarting and waiting for the new version…")}</p>}
    {error && <p className={css.error} role="alert">{error}</p>}
    {error?.includes("Missing view flush acknowledgement") && <p className={css.note}>{t("插件视图尚未确认保存。请保存并关闭绘图或编辑器；若视图已失联，请先在插件恢复记录中处理未确认的编辑，再重试升级。", "A plugin view has not confirmed its save. Save and close drawings or editors; if a view disconnected, review its unconfirmed edits in plugin recovery before retrying.")}</p>}
    {hasDiagnostics && <details className={css.diagnostics} open={needsAttention}>
      <summary><IconChevronRightOutline14 size={13} className={css.chevron} aria-hidden="true" /><span>{t("版本详情", "Version details")}</span></summary>
      <div className={css.diagnosticsBody}>
        {client && <p className={css.summary}>{t("当前桌面窗口", "Current desktop window")} {client.version} · build {client.build}</p>}
        {status?.launcher && <p className={css.summary}>{t("后台启动器", "Backend launcher")} {status.launcher.version} · {t("体验版持久化", "Preview persistence")} {status.launcher.releaseChannels ? t("支持", "supported") : t("不支持", "unsupported")}</p>}
        {status?.desktopShell && <p className={css.summary}>{t("后台启动时的桌面外壳", "Desktop shell at backend startup")} {status.desktopShell.version} · build {status.desktopShell.build}</p>}
        {status?.desktopShell && <p className={css.note}>{t("共享后台可能由旧版桌面启动。当前窗口的桌面版本请查看菜单「pi → 关于 pi」。业务包升级不会替换桌面应用。", "A shared backend may have been started by an older desktop. For this window’s desktop version, see pi → About pi. Updating the business package does not replace the desktop app.")}</p>}
      </div>
    </details>}
  </section>;
}
