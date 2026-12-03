import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { DockController, DockLayout, getPane, getTab, dockPaneIds, findTabPane, activeDockPaneId, type PaneId, type TabId } from "../../../web/src/ui/shared/dockkit/index.ts";
import { PanelChrome } from "../../../web/src/ui/shared/sidebar/PanelChrome.tsx";
import { dockLabels } from "../../../web/src/ui/shared/sidebar/labels.ts";
import { zh, en } from "../../../web/src/ui/shared/sidebar/locales.ts";
import { Button } from "../../../web/src/ui/shared/primitives/Button.tsx";
import { Tooltip } from "../../../web/src/ui/shared/primitives/Tooltip.tsx";
import { useErrorToast } from "../../../web/src/ui/primitives/Toast.tsx";
import { IconChevronRightOutlineMedium, IconPanelLeftOutlineRegular } from "../../../web/src/ui/shared/primitives/icons/index.tsx";
import css from "../../../web/src/ui/shared/sidebar/SidebarRight.module.css";
import expandCss from "../../../web/src/ui/shared/sidebar/ExpandButton.module.css";
import { PluginBoundary, PluginSlot, type LoadedPlugin, type PluginHostProps } from "./plugin-runtime.tsx";
import { randomUUID } from "./random-uuid.ts";
import { isWorkbenchEntryCategory, type TabContextReport, type TabResource, type WorkbenchPanelProps } from "../../contracts/workbench.ts";
import filesCss from "../../../web/src/ui/workbench/WorkspacePanel.module.css";
import { hostedFrames } from "./hosted/frame-adapter.ts";
import { desktopWebPreview, loadDesktopWorkbenchPlugin, WEB_PREVIEW_ID } from "../../plugins/builtin/client.ts";
import { WEB_PREVIEW_KIND, webPreviewModel } from "../../plugins/builtin/web-preview/client/public.ts";

interface SessionDock {
  controller: DockController; resources: Map<string, TabResource>; owners: Map<string, string>;
  /** What each tab last reported about its content, for the floating composer's context. */
  contexts: Map<string, TabContextReport>; reporters: Map<string, (context: TabContextReport | null) => void>;
}
/** Generic tab ownership: a capability supplies its model, cleanup and activation hooks. */
export function usePluginPanel(sessionId: string | undefined, disabledPlugins: readonly string[] = []) {
  const controllers = useRef(new Map<string, SessionDock>());
  const owned = useMemo(() => {
    const key = sessionId ?? "";
    let value = controllers.current.get(key);
    if (!value) {
      const guide = (id: TabId) => ({ id, kind: "guide", contentId: "guide", title: "开始" });
      value = { controller: new DockController({ makeInitialTab: guide, makePaneTab: guide }), resources: new Map(), owners: new Map(), contexts: new Map(), reporters: new Map() };
      const scope = value;
      scope.controller.subscribe(() => {
        const tabs = scope.controller.getSnapshot().state.tabs;
        for (const [id, resource] of scope.resources) if (!tabs[id as TabId]) { resource.dispose?.(); scope.resources.delete(id); }
        for (const id of scope.owners.keys()) if (!tabs[id as TabId]) scope.owners.delete(id);
        for (const id of scope.reporters.keys()) if (!tabs[id as TabId]) { scope.reporters.delete(id); scope.contexts.delete(id); }
      });
      controllers.current.set(key, value);
    }
    return value;
  }, [sessionId]);
  const { controller, resources, owners } = owned;
  const [contextVersion, setContextVersion] = useState(0);
  // One stable reporter per tab, deduplicated, so a panel can report from an effect without looping.
  const reporterFor = useCallback((tabId: string) => {
    let reporter = owned.reporters.get(tabId);
    if (!reporter) {
      reporter = context => {
        const previous = owned.contexts.get(tabId);
        if (previous?.detail === context?.detail && previous?.reference === context?.reference) return;
        if (context) owned.contexts.set(tabId, context); else owned.contexts.delete(tabId);
        setContextVersion(version => version + 1);
      };
      owned.reporters.set(tabId, reporter);
    }
    return reporter;
  }, [owned]);
  useEffect(() => { for (const [id, scope] of controllers.current) for (const resource of scope.resources.values()) resource.activate?.(id === sessionId); }, [sessionId]);
  useEffect(() => {
    for (const scope of controllers.current.values()) for (const [tabId, pluginId] of [...scope.owners]) if (disabledPlugins.includes(pluginId)) scope.controller.closeTab(tabId as TabId);
  }, [disabledPlugins]);
  useEffect(() => () => { for (const scope of controllers.current.values()) for (const resource of scope.resources.values()) resource.dispose?.(); }, []);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const activeTab = getPane(snapshot.state, snapshot.state.activePaneId).activeTabId;
  const tab = activeTab ? getTab(snapshot.state, activeTab) : undefined;
  const panelId = tab?.kind === "plugin" ? tab.contentId : null;
  const expand = () => {
    if (!Object.keys(controller.getSnapshot().state.tabs).length) controller.openContent({ kind: "guide", contentId: "guide", title: "开始" });
    controller.setExpanded(true);
  };
  const openContent = useCallback((kind: string, contentId: string, title: string, paneId?: PaneId, pluginId?: string) => {
    const current = controller.getSnapshot().state;
    const target = paneId && getPane(current, paneId).host === "dock" ? paneId : activeDockPaneId(current);
    const pane = getPane(current, target);
    const guide = pane.activeTabId && current.tabs[pane.activeTabId]?.kind === "guide" ? pane.activeTabId : undefined;
    const existing = pane.tabs.find(id => current.tabs[id]?.kind === kind && current.tabs[id]?.contentId === contentId);
    const opened = existing ?? controller.openContent({ kind, contentId, title, paneId: target, revealIfOpened: kind !== "files" });
    if (pluginId) owners.set(opened, pluginId);
    if (existing) controller.focusTab(existing);
    if (guide) controller.closeTab(guide);
    controller.setExpanded(true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-dockkit-content="${opened}"]`)?.focus());
    return opened;
  }, [controller, owners]);
  const resourceFor = useCallback((tabId: string): WorkbenchPanelProps["resource"] => (create, dispose, activate) => {
    let existing = resources.get(tabId);
    if (!existing) {
      const value = create();
      existing = { value, dispose: () => dispose?.(value), activate: active => activate?.(value, active) };
      resources.set(tabId, existing);
    }
    return existing.value as ReturnType<typeof create>;
  }, [resources]);
  const contexts = owned.contexts;
  return { controller, snapshot, panelId, owners, contexts, contextVersion, reporterFor, resourceFor, expand, openContent, shown: snapshot.state.expanded && Object.keys(snapshot.state.tabs).length > 0 };
}

export function PluginPanel({ panel, width, narrow, focus, onExitFocus, plugins, props, cwd, fillComposer }: {
  fillComposer?: WorkbenchPanelProps["fillComposer"];
  panel: ReturnType<typeof usePluginPanel>; width: number; narrow: boolean; focus: boolean; onExitFocus: () => void;
  plugins: readonly LoadedPlugin[]; props: PluginHostProps; cwd?: string;
}) {
  const { controller, snapshot, openContent: open } = panel;
  const { state } = snapshot;
  const [desktopPlugin, setDesktopPlugin] = useState<LoadedPlugin>();
  const previewAvailable = Boolean(desktopWebPreview());
  useEffect(() => {
    if (!previewAvailable) return;
    let current = true;
    void loadDesktopWorkbenchPlugin().then(plugin => { if (current) setDesktopPlugin(plugin); })
      .catch(() => { if (current) setDesktopPlugin(undefined); });
    return () => { current = false; };
  }, [previewAvailable]);
  const [closeError, setCloseError] = useState("");
  useErrorToast("plugin-panel-close", closeError);
  const panelRoot = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const intents = useMemo(() => new Proxy(controller, { get(target, key) {
    if (key === "closeTab") return (id: TabId) => {
      if (closing.current) return;
      closing.current = true;
      const sessionId = props.session?.sessionId ?? "";
      const content = () => panelRoot.current?.querySelector(`[data-dockkit-content="${CSS.escape(id)}"]`);
      void hostedFrames.retireWithin(sessionId, content, () => {
        setCloseError(""); target.closeTab(id);
      })
        .catch(error => setCloseError(error instanceof Error ? error.message : String(error)))
        .finally(() => { closing.current = false; });
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } }), [controller, props.session?.sessionId]);
  const fullscreen = narrow || state.mode === "fullscreen";
  const dictionary: Record<string, string> = props.locale === "zh" ? zh : en;
  const t = (key: string) => dictionary[key] ?? key;
  const text = (value: string | { zh: string; en: string }) => typeof value === "string" ? value : value[props.locale];
  const workbenchPlugins = plugins.filter(plugin => plugin.id !== WEB_PREVIEW_ID);
  if (previewAvailable && desktopPlugin) workbenchPlugins.push(desktopPlugin);
  const launchers = workbenchPlugins.flatMap(plugin => {
    const entry = plugin.definition.workbench?.entry;
    return entry ? [{ plugin, entry }] : [];
  });
  const groups = (["workspace", "design", "other"] as const).map(category => ({
    category,
    items: launchers.filter(({ entry }) => (isWorkbenchEntryCategory(entry.category) ? entry.category : "other") === category),
  })).filter(group => group.items.length);
  const panels = workbenchPlugins.flatMap(plugin => (plugin.definition.workbench?.panels ?? []).map(contribution => ({ plugin, contribution })));
  const collapse = () => { onExitFocus(); controller.setExpanded(false); requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("[data-sidebar-right-expand]")?.focus()); };
  const panelWidth = narrow ? "100vw" : width;
  return <div ref={panelRoot} className={css.panel} style={{ width: panelWidth, "--dsh-sidebar-width": typeof panelWidth === "number" ? `${panelWidth}px` : panelWidth } as CSSProperties}
    data-sidebar-right-session={props.session?.sessionId} data-sidebar-right-panel={fullscreen ? "fullscreen" : focus ? "focus" : "push"} data-sidebar-right-open={panel.shown || undefined} aria-hidden={!panel.shown || undefined}>
    <div className={css.panelBody}><DockLayout state={state} canSplit={snapshot.canSplit && dockPaneIds(state).length < 2} dropZones="horizontal" minPaneFraction={0.2}
      intents={intents} labels={dockLabels(t)} active keepMounted={() => true}
      renderTab={tab => {
        const paneId = findTabPane(state, tab.id).id;
        const visible = state.expanded && getPane(state, paneId).activeTabId === tab.id;
        if (tab.kind === "guide") return <div className={filesCss.guide}>
          <div className={filesCss.guideGroups} role="group" aria-label={t("guide.tools")}>
            {groups.map(({ category, items }) => {
              const headingId = `${tab.id}-guide-${category}`;
              return <div key={category} role="group" aria-labelledby={headingId}>
                <h2 id={headingId} className={filesCss.guideHeading}>{t(`guide.group.${category}`)}</h2>
                <div className={filesCss.guideGrid} data-category={category}>
                  {items.map(({ plugin, entry }) => {
                    const { icon: Icon, artwork: Artwork } = entry;
                    return <button key={plugin.id} type="button" className={filesCss.guideEntry} disabled={!props.session || (!cwd && plugin.id !== WEB_PREVIEW_ID)} aria-label={text(entry.label)} onClick={() => open(entry.kind, entry.multiple ? randomUUID() : "workspace", text(entry.panelTitle ?? entry.label), paneId, plugin.id)}>
                      <span className={filesCss.guideIcon} aria-hidden="true"><Icon size={16} /></span>
                      <span className={filesCss.guideCopy}>
                        <span className={filesCss.guideLabel}>{text(entry.label)}</span>
                        <span className={filesCss.guideDescription}>{text(entry.description)}</span>
                      </span>
                      <span className={filesCss.guideCue} aria-hidden="true"><IconChevronRightOutlineMedium size={14} /></span>
                      {Artwork && <span className={filesCss.guideArtwork} aria-hidden="true"><Artwork /></span>}
                    </button>;
                  })}
                </div>
              </div>;
            })}
            {!groups.length && <p className={filesCss.state}>{t("guide.empty")}</p>}
          </div>
        </div>;
        const registered = panels.find(item => item.contribution.kind === tab.kind);
        if (registered && props.session) {
          const { plugin, contribution } = registered;
          panel.owners.set(tab.id, plugin.id);
          const Component = contribution.component;
          return <PluginBoundary id={plugin.id}><Component sendMessage={props.sendMessage} fillComposer={visible ? fillComposer : undefined} session={props.session} locale={props.locale} visible={visible} contentId={tab.contentId} title={tab.title} renderMarkdown={props.renderMarkdown} resource={panel.resourceFor(tab.id)} reportContext={panel.reporterFor(tab.id)} open={(kind, id, title) => open(kind, id, title, paneId, plugin.id)} /></PluginBoundary>;
        }
        return <PluginSlot plugins={plugins} slot="rightbar.panel" props={{ ...props, panelId: tab.contentId }} />;
      }}
      renderTabTitle={tab => {
        if (tab.kind === "guide") return t("tab.guide.title");
        if (tab.kind === WEB_PREVIEW_KIND) {
          const api = desktopWebPreview();
          if (api) return <WebPreviewTabTitle model={webPreviewModel(api, panel.resourceFor(tab.id))} fallback={tab.title} />;
        }
        const registered = panels.find(item => item.contribution.kind === tab.kind);
        if (registered) return <span className={filesCss.title}>{registered.contribution.title?.(tab.contentId, tab.title) ?? tab.title}</span>;
        return <PluginSlot plugins={plugins} slot="rightbar.title" props={{ ...props, panelId: tab.contentId }} />;
      }}
      chrome={<PanelChrome sessionId={props.session?.sessionId ?? ""} fullscreen={fullscreen || focus} focus={focus} shortcuts={[]} t={t} actions={{ toggleExpanded: collapse }} toggleFullscreen={() => focus ? onExitFocus() : narrow ? collapse() : controller.setMode(fullscreen ? "push" : "fullscreen")} />} />
    </div>
  </div>;
}

function WebPreviewTabTitle({ model, fallback }: { model: ReturnType<typeof webPreviewModel>; fallback: string }) {
  const { state } = useSyncExternalStore(model.subscribe, model.getSnapshot);
  let title = fallback;
  if (state.url) {
    const url = URL.parse(state.url);
    if (url?.hostname) title = `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  }
  return <span className={filesCss.title} title={title}><span>{title}</span></span>;
}

export function PluginPanelExpand({ panel, locale }: { panel: ReturnType<typeof usePluginPanel>; locale: "zh" | "en" }) {
  if (panel.shown) return null;
  const dictionary = locale === "zh" ? zh : en;
  return <Tooltip label={dictionary["chrome.expand"]} side="bottom" delayMs={500}><Button size="sm" className={expandCss.button} aria-label={dictionary["chrome.expandAria"]}
    data-sidebar-right-expand onClick={panel.expand}><IconPanelLeftOutlineRegular className={expandCss.icon} /></Button></Tooltip>;
}
