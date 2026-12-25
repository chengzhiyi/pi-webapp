import { useEffect, useRef, useState } from "react";
import type { HostedPluginCard } from "#contracts/hosted-plugins.ts";
import { textFor } from "#ui/locale/preference.ts";
import { showToast } from "#ui/primitives/Toast.tsx";
import { randomUUID } from "../../bridge/random-uuid.ts";
import { hostedApi } from "../../plugins/hosted/runtime/api.ts";
import { HostedPluginIcon } from "../../plugins/hosted/ui/PluginIcon.tsx";
import css from "./HeroStarters.module.css";

interface Props {
  cards: readonly HostedPluginCard[];
  locale: "zh" | "en";
  sessionId?: string;
  sessionIdle: boolean;
  noModels: boolean;
  catalogOffline: boolean;
  onConfigureModels: () => void;
  onFillComposer: (sessionId: string, text: string) => void;
}

interface ActivePreparation {
  pluginId: string;
  phase: "install" | "enable";
  downloadId?: string;
}

export function HeroStarters({
  cards,
  locale,
  sessionId,
  sessionIdle,
  noModels,
  catalogOffline,
  onConfigureModels,
  onFillComposer,
}: Props) {
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const [busy, setBusy] = useState<ActivePreparation | null>(null);
  const aliveRef = useRef(true);
  const latestSessionRef = useRef(sessionId);
  latestSessionRef.current = sessionId;
  const cancelledDownloadRef = useRef<string | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const visible = cards.filter((card): card is HostedPluginCard & { starter: NonNullable<HostedPluginCard["starter"]> } => Boolean(card.starter)).slice(0, 4);
  if (visible.length === 0) return null;

  const handleSelect = async (card: HostedPluginCard & { starter: NonNullable<HostedPluginCard["starter"]> }) => {
    if (noModels) {
      showToast({ key: "starter-needs-model", tone: "info", message: t("请先连接一个模型", "Connect a model first") });
      onConfigureModels();
      return;
    }
    if (!sessionId || !sessionIdle || busy !== null) return;
    if (!card.installed && catalogOffline) {
      showToast({ key: "starter-offline", tone: "error", message: t("当前离线，无法安装插件", "Offline: unable to install plugin") });
      return;
    }

    const originSessionId = sessionId;
    const needsSetup = !card.installed || !card.enabled;
    const downloadId = !card.installed ? randomUUID() : undefined;

    try {
      if (needsSetup) {
        setBusy({ pluginId: card.pluginId, phase: card.installed ? "enable" : "install", downloadId });
        if (!card.installed) {
          await hostedApi.manage({ pluginId: card.pluginId, operation: "install", downloadId });
          if (!aliveRef.current || cancelledDownloadRef.current === downloadId) return;
          setBusy({ pluginId: card.pluginId, phase: "enable" });
        }
        if (!card.enabled) {
          await hostedApi.manage({ pluginId: card.pluginId, operation: "enable" });
        }
        window.dispatchEvent(new Event("pi:hosted-catalog-changed"));
      }

      if (!aliveRef.current || (downloadId && cancelledDownloadRef.current === downloadId)) return;
      await hostedApi.activateTools(originSessionId, card.pluginId).catch(() => {});

      if (!aliveRef.current || latestSessionRef.current !== originSessionId) return;
      onFillComposer(originSessionId, card.starter.prompt[locale]);
      if (needsSetup) {
        showToast({
          key: "starter-ready",
          tone: "info",
          message: t(`${card.name} 已就绪，按回车即可开始`, `${card.name} is ready — press Enter to start`),
        });
      }
    } catch (cause) {
      if (!aliveRef.current) return;
      const code = (cause as { code?: string } | null)?.code;
      if (code === "download_cancelled" || (downloadId && cancelledDownloadRef.current === downloadId)) {
        return;
      }
      showToast({
        key: "starter-error",
        tone: "error",
        message: cause instanceof Error && cause.message
          ? cause.message
          : t("插件准备失败，请稍后重试", "Could not prepare plugin. Please try again."),
      });
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const handleCancel = (preparation: ActivePreparation) => {
    if (!preparation.downloadId) return;
    cancelledDownloadRef.current = preparation.downloadId;
    setBusy(null);
    void hostedApi.manage({
      pluginId: preparation.pluginId,
      operation: "cancel-download",
      downloadId: preparation.downloadId,
    }).catch(() => {});
  };

  return (
    <ul className={css.root} aria-label={t("快捷开始", "Quick starters")}>
      {visible.map((card) => {
        const activePrep = busy?.pluginId === card.pluginId ? busy : null;
        const disabled = Boolean(busy && !activePrep) || (!noModels && !sessionIdle);
        return (
          <li
            key={card.pluginId}
            className={css.tile}
            data-preparing={activePrep ? "true" : undefined}
          >
            <button
              type="button"
              className={css.trigger}
              disabled={disabled || Boolean(activePrep)}
              title={card.starter.description[locale]}
              onClick={() => { void handleSelect(card); }}
            >
              <span className={css.icon} aria-hidden="true">
                <HostedPluginIcon card={card} size={16} />
              </span>
              <span className={css.title}>{card.starter.title[locale]}</span>
              {activePrep && (
                <span className={css.status} role="status">
                  {t("正在准备…", "Preparing…")}
                </span>
              )}
            </button>
            {activePrep?.phase === "install" && activePrep.downloadId && (
              <button
                type="button"
                className={css.cancel}
                onClick={() => handleCancel(activePrep)}
              >
                {t("取消", "Cancel")}
              </button>
            )}
            {activePrep && <span className={css.progress} aria-hidden="true" />}
          </li>
        );
      })}
    </ul>
  );
}
