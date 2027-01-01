import { useLocale, textFor } from "#ui/locale/preference.ts";
import { IconDownloadOutline16 } from "#ui/primitives/icons/index.tsx";
import { Tooltip } from "#ui/primitives/Tooltip.tsx";
import { useErrorToast } from "#ui/primitives/Toast.tsx";
import { useAppUpdate, type AppUpdateActions } from "#client/settings/useAppUpdate.ts";
import { useAppUpdateContext, type AppUpdateController } from "#client/settings/AppUpdateProvider.tsx";
import css from "./PiUpdateShortcut.module.css";

type Props = AppUpdateActions & { wide: boolean; hideError?: boolean };

/** Only actionable releases appear here; a single click starts the update. */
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
  const { status, checking, installing, targetVersion, restartTimedOut, installError, installErrorTone, install } = controller;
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
  if (!status?.available || !status.canRestart) return null;
  const preparedReady = status.recovery?.phase === "prepared" && (!status.latest || status.recovery.version === status.latest);
  const label = installing ? t("正在升级…", "Updating…")
    : targetVersion ? t("正在重启…", "Restarting…")
    : preparedReady ? t("重启完成升级", "Restart to update")
    : status.downgrade ? t("切换到稳定版", "Switch to stable") : t("下载升级", "Download updates");
  const hint = preparedReady
    ? t(`新版本 ${status.recovery!.version} 已下载就绪，点击立即重启完成升级`, `Version ${status.recovery!.version} is downloaded and ready; click to restart and finish updating`)
    : (status.downgrade ? t("按更新偏好切换到稳定版，需要确认后重启", "Switch to stable based on your preference; confirmation and restart required") : t("下载并升级到新版本，服务将短暂重启", "Download and update to the new version; the service will briefly restart"));
  return <div className={css.root}>
    <div className={`pi-settings-trigger-row ${wide ? "" : "pi-settings-trigger-rail"}`}>
      <Tooltip label={hint}>
        <button className={`pi-settings-sidebar ${css.trigger}`} data-wide={wide} type="button" aria-label={label} disabled={checking || installing || Boolean(targetVersion) || restartTimedOut} onClick={() => { void install(); }}>
          <span className={css.glyph}><IconDownloadOutline16 size={wide ? 16 : 18} /><span className={css.dot} /></span>
          {wide && <span>{label}</span>}
        </button>
      </Tooltip>
    </div>
    {(installing || targetVersion) && <span className={css.srOnly} role="status">{label}</span>}
  </div>;
}
