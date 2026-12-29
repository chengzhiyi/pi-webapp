import { useMemo, useState } from "react";
import { useAppUpdateContext } from "./AppUpdateProvider.tsx";
import { getDesktopBackendNotice } from "./desktop-backend-notice.ts";
import { desktopClient } from "#ui/layout/desktop-client.ts";
import { useLocale, textFor } from "#ui/locale/preference.ts";
import css from "./DesktopBackendBanner.module.css";

export function DesktopBackendBanner({ onOpenSettings }: { onOpenSettings: () => void }) {
  const controller = useAppUpdateContext();
  const locale = useLocale();
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const client = useMemo(
    () => (typeof navigator === "undefined" ? null : desktopClient(navigator.userAgent)),
    [],
  );
  const notice = getDesktopBackendNotice(client, controller?.status ?? null);
  if (!notice) return null;

  const key = notice.kind === "stale-backend"
    ? `${notice.kind}:${notice.clientBuild}:${notice.backendVersion}:${notice.backendBuild}`
    : `${notice.kind}:${notice.clientBuild}`;
  if (dismissedKey === key) return null;

  if (notice.kind === "stale-backend") {
    const backendLabel = notice.backendBuild !== "unknown"
      ? `${notice.backendVersion} · build ${notice.backendBuild}`
      : notice.backendVersion;
    return (
      <div className={css.banner} data-tone="warning" data-desktop-backend-banner="stale-backend" role="status">
        <span className={css.message}>
          {t(
            `当前窗口是新版桌面（${notice.clientVersion} · build ${notice.clientBuild}），但仍连接着旧后台（${backendLabel}），新界面或修复可能尚未生效。`,
            `This window is a newer desktop build (${notice.clientVersion} · build ${notice.clientBuild}), but it is still connected to an older backend (${backendLabel}). New UI or fixes may not be active yet.`,
          )}
        </span>
        <div className={css.actions}>
          {notice.canHandoff
            ? <a className={css.actionLink} href="pi-desktop://launcher-handoff" target="_blank" rel="noreferrer">{t("安全切换到新版后台", "Switch to new backend")}</a>
            : <button type="button" className={css.actionLink} onClick={onOpenSettings}>{t("查看更新设置", "Update settings")}</button>}
          <button
            type="button"
            className={css.dismiss}
            aria-label={t("暂时关闭提示", "Dismiss notice")}
            onClick={() => setDismissedKey(key)}
          >
            ×
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={css.banner} data-tone="neutral" data-desktop-backend-banner="updates-paused" role="status">
      <span className={css.message}>
        {t(
          "桌面自动更新当前已暂停（保护本地构建）。如需接收最新稳定版与测试版更新，可一键恢复。",
          "Automatic desktop updates are currently paused (protecting a local build). Resume anytime to receive new releases.",
        )}
      </span>
      <div className={css.actions}>
        <a className={css.actionLink} href="pi-desktop://resume-updates" target="_blank" rel="noreferrer">{t("恢复自动更新", "Resume updates")}</a>
        <button
          type="button"
          className={css.dismiss}
          aria-label={t("暂时关闭提示", "Dismiss notice")}
          onClick={() => setDismissedKey(key)}
        >
          ×
        </button>
      </div>
    </div>
  );
}
