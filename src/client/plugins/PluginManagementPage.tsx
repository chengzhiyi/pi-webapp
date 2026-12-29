import { useEffect, useRef, useState, type ReactNode } from "react";
import type { HostedPluginCard } from "#contracts/hosted-plugins.ts";
import type { ManagedPlugin, PluginManagementView, PluginToggle } from "../../contracts/plugins.ts";
import { useLocale, textFor } from "#ui/locale/preference.ts";
import { Modal } from "#ui/primitives/Modal.tsx";
import { ExcalidrawIcon } from "#ui/primitives/ExcalidrawIcon.tsx";
import { Tooltip } from "#ui/primitives/Tooltip.tsx";
import { showToast } from "#ui/primitives/Toast.tsx";
import { IconBranchOutlineRegular, IconFolderCloseRegular, IconGlobeOutlineRegular, IconInfoOutlineRegular, IconPluginPinwheelOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular } from "#ui/shared/primitives/icons/index.tsx";
import css from "./PluginManagementPage.module.css";
import { HostedPluginManagement } from "./hosted/ui/management.tsx";

const PLUGIN_MANAGEMENT_TIMEOUT_MS = 15_000;

interface Props {
  getPluginManagement(signal?: AbortSignal): Promise<PluginManagementView>;
  togglePlugin(input: PluginToggle): Promise<PluginManagementView>;
  initialHostedCards?: readonly HostedPluginCard[];
  initialTab?: "installed" | "discover";
  onOpenPlugin?: (pluginId: string) => void;
  generation?: number;
  hostedGeneration?: number;
  recovery?: ReactNode;
}
/** Prompt glyph for the terminal plugin, drawn in the tile's accent colour. */
function TerminalGlyph({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 7 5 5-5 5" /><path d="M13 17h6" /></svg>;
}
/** Unified 2-tab minimalist card layout for Installed (hosted + built-in) and Discover (official + community). */
export function PluginManagementPage({ getPluginManagement, togglePlugin, initialHostedCards, initialTab = "installed", onOpenPlugin, generation = 0, hostedGeneration = generation, recovery }: Props) {
  const locale = useLocale();
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const localized = (value: string | { zh: string; en: string }) => typeof value === "string" ? value : value[locale];
  const [view, setView] = useState<PluginManagementView | null>(null);
  const [tab, setTab] = useState<"installed" | "discover">(initialTab);
  const [selected, setSelected] = useState<string | null>(null);
  const [hostedSelected, setHostedSelected] = useState<{ id: string; name: string } | null>(null);
  const [hostedBusy, setHostedBusy] = useState(false);
  const [hostedMatches, setHostedMatches] = useState(0);
  const [hostedInstalledCount, setHostedInstalledCount] = useState(0);
  const [hostedReload, setHostedReload] = useState(0);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<ManagedPlugin | null>(null);
  const locked = useRef(false);
  const mutating = useRef(false);
  const pendingRead = useRef(false);
  const readAbort = useRef<AbortController | null>(null);
  const observedGeneration = useRef(generation);
  const alive = useRef(true);
  const refresh = async (explicit = true, reloadHosted = explicit) => {
    if (mutating.current || locked.current) { pendingRead.current = true; return; }
    locked.current = true;
    if (explicit) {
      setLoading(true);
      setError("");
      if (reloadHosted) setHostedReload(value => value + 1);
    }
    const abort = new AbortController();
    readAbort.current = abort;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, PLUGIN_MANAGEMENT_TIMEOUT_MS);
    try {
      const next = await getPluginManagement(abort.signal);
      if (alive.current && !mutating.current) setView(next);
    } catch (cause) {
      if (alive.current && explicit && (!abort.signal.aborted || timedOut)) {
        setError(timedOut
          ? t("读取插件列表超时，请重试。", "Loading plugins timed out. Please retry.")
          : (cause instanceof Error ? cause.message : t("无法读取插件", "Could not load plugins")));
      }
    } finally {
      clearTimeout(timer);
      if (readAbort.current === abort) readAbort.current = null;
      locked.current = false;
      if (alive.current && explicit) setLoading(false);
      if (pendingRead.current && alive.current && !mutating.current) { pendingRead.current = false; void refresh(false, false); }
    }
  };
  useEffect(() => {
    alive.current = true;
    // HostedPluginManagement fetches on its own mount; avoid bumping hostedReload here so we don't abort and duplicate that request.
    void refresh(true, false);
    return () => { alive.current = false; readAbort.current?.abort(); readAbort.current = null; };
  }, []);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    if (observedGeneration.current === generation) return;
    observedGeneration.current = generation;
    void refresh(false, false);
  }, [generation]);
  const change = async (plugin: ManagedPlugin) => {
    if (!view || mutating.current) return;
    mutating.current = true; locked.current = true; setBusy(plugin.id); setError(""); setConfirm(null);
    try {
      const next = await togglePlugin({ id: plugin.id, enabled: !plugin.enabled, expected: view.revision });
      if (alive.current) { setView(next); showToast({ key: "plugin-settings-saved", tone: "info", message: t("插件配置已保存并生效", "Plugin settings saved and applied") }); }
    } catch (cause) { if (alive.current) setError((cause instanceof Error ? cause.message : t("保存失败", "Could not save")) + t("。请刷新确认状态；操作不会自动重试。", ". Refresh to verify the state; this operation is not retried automatically.")); }
    finally {
      mutating.current = false; locked.current = false; if (alive.current) setBusy(null);
      if (pendingRead.current && alive.current) { pendingRead.current = false; void refresh(false); }
    }
  };
  const requestChange = (plugin: ManagedPlugin) => {
    if (plugin.disableConfirm && plugin.enabled) setConfirm(plugin);
    else void change(plugin);
  };
  const switchFor = (plugin: ManagedPlugin) => <button type="button" role="switch" className={css.switch} aria-label={t(`启用 ${localized(plugin.name)}`, `Enable ${localized(plugin.name)}`)} aria-checked={plugin.enabled} disabled={loading || busy !== null || hostedBusy || !plugin.managed} title={plugin.managed ? undefined : t("请在包与扩展中管理 Pi 运行时", "Manage the Pi runtime under Packages & extensions")} onClick={() => requestChange(plugin)}><span className={css.thumb} /></button>;
  const iconFor = (plugin: ManagedPlugin, size = 22) => {
    switch (plugin.icon) {
      case "git": return <IconBranchOutlineRegular size={size} />;
      case "terminal": return <TerminalGlyph size={size} />;
      case "files": return <IconFolderCloseRegular size={size} />;
      case "drawing": return <ExcalidrawIcon size={size} />;
      case "hub": return <IconGlobeOutlineRegular size={size} />;
      default: return <IconPluginPinwheelOutlineRegular size={size} />;
    }
  };
  const iconKey = (plugin: ManagedPlugin) => plugin.icon === "git" || plugin.icon === "terminal" ? plugin.icon : undefined;
  const scope = t("全局生效 · 作用于所有工作区和对话；修改前需等待运行中的对话结束。", "Global setting · Applies to all workspaces and chats. Wait for running chats to finish before making changes.");
  const selectedPlugin = view?.items.find(plugin => plugin.id === selected);
  const detail = !!(selectedPlugin || hostedSelected);
  const shown = view?.items.filter(plugin => `${localized(plugin.name)} ${localized(plugin.description)} ${plugin.id}`.toLowerCase().includes(query.trim().toLowerCase())) ?? [];

  return <section className={css.page} data-plugin-panel aria-busy={loading || busy !== null}>
    <header className={css.pageHead}>
      <div className={css.pageHeading}>{detail
        ? <button type="button" className={css.crumb} onClick={() => { setSelected(null); setHostedSelected(null); }}>{t("‹ 插件", "‹ Plugins")}</button>
        : <><h1>{t("插件", "Plugins")}</h1>
          <Tooltip label={scope} side="bottom" maxWidth={320}><button type="button" className={css.infoButton} aria-label={scope}><IconInfoOutlineRegular size={14} /></button></Tooltip></>}
      </div>
      <div className={css.toolbar}>
        {!detail && (
          <div className={css.tabs} role="tablist" aria-label={t("插件视图", "Plugin views")}>
            <button
              type="button"
              role="tab"
              className={css.tab}
              aria-selected={tab === "installed"}
              onClick={() => setTab("installed")}
            >
              {t("已安装", "Installed")}
              {hostedInstalledCount > 0 && <span className={css.tabCount}>{hostedInstalledCount}</span>}
            </button>
            <button
              type="button"
              role="tab"
              className={css.tab}
              aria-selected={tab === "discover"}
              onClick={() => setTab("discover")}
            >
              {t("发现", "Discover")}
            </button>
          </div>
        )}
        <button type="button" className={css.iconButton} disabled={loading || busy !== null || hostedBusy} onClick={() => void refresh()} aria-label={t("刷新插件", "Refresh plugins")}><IconRefreshOutlineRegular size={16} className={loading ? css.spin : undefined} /></button>
      </div>
    </header>
    {recovery}
    {error && <p className={css.error} role="alert">{error}</p>}
    {!detail && tab === "installed" && view && (
      <label className={css.searchBar}>
        <IconSearchOutlineRegular size={15} />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={t("搜索已安装插件", "Search installed plugins")} aria-label={t("搜索插件", "Search plugins")} />
        {query && <button type="button" className={css.clearBtn} onClick={() => setQuery("")}>{t("清除", "Clear")}</button>}
      </label>
    )}
    {!detail && tab === "installed" && loading && !view && <section className={css.group} role="status" aria-label={t("正在读取插件…", "Loading plugins…")}><ul className={css.cards}>{[0, 1, 2, 3].map(index => <li className={css.card} key={index}>
      <span className={`${css.artwork} ${css.skeleton}`} /><div className={css.cardMain}><span className={`${css.skeletonLine} ${css.skeleton}`} style={{ width: 120 }} /><span className={`${css.skeletonLine} ${css.skeleton}`} style={{ width: "85%" }} /></div>
    </li>)}</ul></section>}
    {!detail && tab === "installed" && !view && !loading && <button type="button" className={css.back} onClick={() => void refresh(true, true)}>{t("重试", "Retry")}</button>}

    {selectedPlugin ? <div className={css.detail}>
      <div className={css.detailHead}><span className={css.artwork} data-icon={iconKey(selectedPlugin)} aria-hidden="true">{iconFor(selectedPlugin, 26)}</span>{switchFor(selectedPlugin)}</div>
      <div className={css.detailMain}>
        <div className={css.titleRow}><h1>{localized(selectedPlugin.name)}</h1>{selectedPlugin.version && <span className={css.tag}>v{selectedPlugin.version}</span>}{busy === selectedPlugin.id && <span className={css.tag} data-tone="info">{t("正在应用…", "Applying…")}</span>}</div>
        <p className={css.detailDesc}>{localized(selectedPlugin.description)}</p>
        <p className={css.detailName}><code>{selectedPlugin.id}</code></p>
      </div>
      <section className={css.detailSection}><h2>{t("详细信息", "Details")}</h2>
        <dl><dt>{t("来源", "Source")}</dt><dd>{selectedPlugin.kind === "builtin" ? t("随应用内置", "Bundled with the application") : t("Pi 软件包", "Pi package")}</dd><dt>{t("状态", "Status")}</dt><dd>{selectedPlugin.enabled ? t("已启用", "Enabled") : t("已停用", "Disabled")}</dd>{selectedPlugin.version && <><dt>{t("契约版本", "Contract version")}</dt><dd>{selectedPlugin.version}</dd></>}</dl>
      </section>
      <section className={css.detailSection}><h2>{t("说明", "Notes")}</h2>
        <p className={css.scope}>{selectedPlugin.managed ? t("停用会移除入口、关闭相关标签并阻止该插件的后端请求。不会删除工作区文件或聊天记录。", "Disabling removes entries, closes related tabs and blocks backend requests. Workspace files and chat history are not deleted.") : t("此插件的 Pi 运行时由软件包管理。当前协议未提供独立、安全卸载该运行时的能力，因此这里仅展示状态，不提供假开关。", "The Pi package owns this runtime. Its protocol does not expose independent safe teardown, so this page shows its status without a misleading toggle.")}</p>
        {selectedPlugin.scopeNote && <p className={css.scope}>{localized(selectedPlugin.scopeNote)}</p>}
        <p className={css.scope}>{scope}</p>
      </section>
    </div> : null}

    <HostedPluginManagement
      locale={locale}
      tab={tab}
      initialCards={initialHostedCards}
      generation={hostedGeneration}
      reload={hostedReload}
      query={query}
      selectedId={hostedSelected?.id ?? null}
      visible={!selectedPlugin}
      disabled={loading || busy !== null}
      onSelect={setHostedSelected}
      onBusyChange={setHostedBusy}
      onMatchCountChange={setHostedMatches}
      onInstalledCountChange={setHostedInstalledCount}
      onOpenDiscover={() => setTab("discover")}
      onOpenPlugin={onOpenPlugin}
    />

    {!selectedPlugin && !hostedSelected && view && tab === "installed" && <>
      {(["external", "builtin"] as const).map(kind => {
        const items = shown.filter(plugin => plugin.kind === kind);
        if (!items.length) return null;
        return <section className={`${css.group} ${kind === "builtin" ? css.groupSeparated : ""}`} key={kind}>
          <h2 className={css.groupTitle}>{kind === "builtin" ? t("内置能力", "Built-in") : t("已安装的 Web 插件", "Installed Web plugins")}</h2>
          <ul className={css.cards}>{items.map(plugin => <li className={css.card} data-plugin-package={plugin.id} key={plugin.id}>
            <span className={css.artwork} data-icon={iconKey(plugin)} aria-hidden="true">{iconFor(plugin)}</span>
            <div className={css.cardMain}>
              <div className={css.cardTop}>
                <div className={css.titleRow}>
                  <button className={css.cardOpen} type="button" onClick={() => setSelected(plugin.id)}>{localized(plugin.name)}</button>
                  {busy === plugin.id && <span className={css.tag} data-tone="info">{t("正在应用…", "Applying…")}</span>}
                  {!plugin.managed && <span className={css.tag}>{t("由软件包管理", "Package-managed")}</span>}
                </div>
                <div className={css.cardEnd}>{switchFor(plugin)}</div>
              </div>
              <p className={css.cardDesc}>{localized(plugin.description)}</p>
            </div>
          </li>)}</ul>
        </section>;
      })}
      {query.trim() && !shown.length && !hostedMatches && <p className={css.scope}>{t("没有匹配的已安装插件", "No matching installed plugins")}</p>}
    </>}
    <Modal open={confirm !== null} onClose={() => setConfirm(null)} title={confirm?.disableConfirm ? localized(confirm.disableConfirm.title) : t("停用插件？", "Disable plugin?")} closeLabel={t("关闭", "Close")} description={confirm?.disableConfirm ? localized(confirm.disableConfirm.message) : undefined} footer={<><button className={css.back} type="button" onClick={() => setConfirm(null)}>{t("取消", "Cancel")}</button><button className={css.danger} type="button" onClick={() => { if (confirm) void change(confirm); }}>{confirm?.disableConfirm ? localized(confirm.disableConfirm.confirmLabel) : t("停用", "Disable")}</button></>} />
  </section>;
}
