import { useLocale, textFor } from "#ui/locale/preference.ts";
import { IconDownloadOutline16 } from "#ui/primitives/icons/index.tsx";
import { Tooltip } from "#ui/primitives/Tooltip.tsx";
import { useErrorToast } from "#ui/primitives/Toast.tsx";
import { useAppUpdate, type AppUpdateActions } from "#client/settings/useAppUpdate.ts";
import { useAppUpdateContext, type AppUpdateController } from "#client/settings/AppUpdateProvider.tsx";
import { isSidebarShortcutVisible, localizeUpdateBlocker } from "./update-error.ts";
import css from "./PiUpdateShortcut.module.css";

type Props = AppUpdateActions & { wide: boolean; hideError?: boolean };

const stripV = (version: string) => version.replace(/^v/, "");

/** Only ready, scheduled, or restarting updates appear here; unstaged checks stay inside Settings. */
export function PiUpdateShortcut(props: Props) {
  const controller = useAppUpdateContext();
  return controller ? <UpdateShortcutContent {...props} controller={controller} /> : <StandaloneUpdateShortcut {...props} />;
}

function StandaloneUpdateShortcut(props: Props) {
  const controller = useAppUpdate(props);
  return <UpdateShortcutContent {...props} controller={controller} />;
}

function UpdateShortcutContent({ wide, hideError, controller }: Props & { controller: AppUpdateController }) {
  const locale = useLocale();
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const { status, checking, installing, cancelling, targetVersion, restartTimedOut, installError, installErrorTone, install, forceRestart, cancelSchedule } = controller;
  // Only installation/cancellation/restart notices belong in the app-wide update toast;
  // passive background version-check failures stay inside Settings.
  // Deferred busy conflicts (409) surface their actionable reason directly as an info toast,
  // while unexpected failures keep the reassurance headline with diagnostics collapsed below.
  const isDeferred = installErrorTone === "info";
  const toastMessage = hideError || !installError
    ? null
    : isDeferred
      ? installError
      : t("升级未完成，当前版本和数据已保留。可稍后重试。", "Update did not finish; the current version and data are retained. You can retry.");
  useErrorToast("app-update", toastMessage, isDeferred ? undefined : installError || undefined, isDeferred ? undefined : t("诊断信息", "Diagnostics"), installErrorTone);
  if (!isSidebarShortcutVisible(status, targetVersion) || !status) return null;

  const restarting = Boolean(targetVersion) || status.stage === "restarting";
  if (status.stage === "scheduled" && !restarting) {
    const scheduledVersion = status.scheduled?.version || status.stagedVersion || status.latest || "";
    const canForce = status.scheduled?.canForce === true;
    const blockers = (status.scheduled?.blockers ?? []).map(blocker => localizeUpdateBlocker(blocker.message, locale));
    const blockerText = blockers.join(locale === "zh" ? "；" : "; ");
    const title = scheduledVersion
      ? t(`已预约更新 v${stripV(scheduledVersion)}`, `Update v${stripV(scheduledVersion)} scheduled`)
      : t("已预约更新", "Update scheduled");
    const baseHint = canForce
      ? t("可等待活动结束后自动重启，或点击「关闭终端并立即重启」。", "Will restart automatically once idle, or click \"Close terminals & restart now\".")
      : t("有正在进行的任务，完成后将自动重启更新。", "Active tasks are running; Pi will restart automatically once they finish.");
    const hint = blockerText ? `${baseHint} (${blockerText})` : baseHint;
    if (!wide) {
      return <div className={css.root} data-update-stage="scheduled">
        <div className="pi-settings-trigger-row pi-settings-trigger-rail">
          <Tooltip label={hint}>
            <button className={`pi-settings-sidebar ${css.trigger}`} data-wide={false} type="button" aria-label={title} disabled>
              <span className={css.glyph}><IconDownloadOutline16 size={18} /><span className={css.scheduledDot} /></span>
            </button>
          </Tooltip>
        </div>
        <span className={css.srOnly} role="status">{title}</span>
      </div>;
    }
    return <div className={css.root} data-update-stage="scheduled">
      <div className={css.scheduled} role="status">
        <Tooltip label={hint}>
          <div className={css.scheduledHeader}>
            <span className={css.scheduledIndicator} aria-hidden="true" />
            <span className={css.scheduledTitle}>{title}</span>
          </div>
        </Tooltip>
        <p className={css.scheduledNote}>
          {blockerText || t("等待当前任务结束后自动重启", "Waiting for active tasks before restarting")}
        </p>
        <div className={css.scheduledActions}>
          <button type="button" className={css.scheduledAction} disabled={cancelling || installing} onClick={() => { void cancelSchedule(); }}>
            {cancelling ? t("正在取消…", "Cancelling…") : t("取消预约", "Cancel schedule")}
          </button>
          {canForce && <button type="button" className={css.scheduledForce} disabled={installing} onClick={() => { void forceRestart(); }}>
            {installing ? t("正在重启…", "Restarting…") : t("关闭终端并立即重启", "Close terminals & restart now")}
          </button>}
        </div>
      </div>
    </div>;
  }

  const preparedReady = status.recovery?.phase === "prepared" && (!status.latest || status.recovery.version === status.latest);
  const readyVersion = status.stagedVersion || status.recovery?.version || status.latest || "";
  const label = installing ? t("正在升级…", "Updating…")
    : restarting ? t("正在重启…", "Restarting…")
    : status.stage === "ready"
      ? (readyVersion ? t(`重启更新到 v${stripV(readyVersion)}`, "Restart to update") : t("重启完成升级", "Restart to update"))
    : preparedReady ? t("重启完成升级", "Restart to update")
    : status.downgrade ? t("切换到稳定版", "Switch to stable") : t("下载升级", "Download updates");
  const hint = status.stage === "ready" || preparedReady
    ? t(`新版本 ${readyVersion || status.recovery?.version || ""} 已下载就绪，点击立即重启完成升级`, `Version ${readyVersion || status.recovery?.version || ""} is downloaded and ready; click to restart and finish updating`)
    : (status.downgrade ? t("按更新偏好切换到稳定版，需要确认后重启", "Switch to stable based on your preference; confirmation and restart required") : t("下载并升级到新版本，服务将短暂重启", "Download and update to the new version; the service will briefly restart"));
  return <div className={css.root} data-update-stage={status.stage ?? "legacy"}>
    <div className={`pi-settings-trigger-row ${wide ? "" : "pi-settings-trigger-rail"}`}>
      <Tooltip label={hint}>
        <button className={`pi-settings-sidebar ${css.trigger}`} data-wide={wide} type="button" aria-label={label} disabled={checking || installing || restarting || restartTimedOut} onClick={() => { void install(); }}>
          <span className={css.glyph}><IconDownloadOutline16 size={wide ? 16 : 18} /><span className={css.dot} /></span>
          {wide && <span>{label}</span>}
        </button>
      </Tooltip>
    </div>
    {(installing || restarting) && <span className={css.srOnly} role="status">{label}</span>}
  </div>;
}
