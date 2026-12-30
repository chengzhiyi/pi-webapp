import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { DockController, DockLayout, getPane, getTab, dockPaneIds, findTabPane, activeDockPaneId, type PaneId, type TabId } from "#ui/shared/dockkit/index.ts";
import { PanelChrome } from "#ui/shared/sidebar/PanelChrome.tsx";
import { dockLabels } from "#ui/shared/sidebar/labels.ts";
import { zh, en } from "#ui/shared/sidebar/locales.ts";
import { Button } from "#ui/shared/primitives/Button.tsx";
import { Tooltip } from "#ui/shared/primitives/Tooltip.tsx";
import { useErrorToast } from "#ui/primitives/Toast.tsx";
import { IconChevronRightOutlineMedium, IconPanelLeftOutlineRegular } from "#ui/shared/primitives/icons/index.tsx";
import css from "#ui/shared/sidebar/SidebarRight.module.css";
import expandCss from "#ui/shared/sidebar/ExpandButton.module.css";
import { PluginBoundary, PluginSlot, type LoadedPlugin, type PluginHostProps } from "./plugin-runtime.tsx";
import { randomUUID } from "../bridge/random-uuid.ts";
import { isWorkbenchEntryCategory, type AttachSelectionRefOptions, type SelectionReference, type SelectionReferenceInput, type TabContextReport, type TabResource, type WorkbenchFileOpenOption, type WorkbenchOpenFileOptions, type WorkbenchPanelProps, type WorkbenchReturnBreadcrumb } from "../../contracts/workbench.ts";
import { parseHostedFileTabPath } from "./file-handlers.ts";
import type { HostedPluginCard } from "#contracts/hosted-plugins.ts";
import filesCss from "#ui/workbench/WorkspacePanel.module.css";
import { hostedFrames } from "./hosted/runtime/frame-adapter.ts";
import { desktopWebPreview, loadDesktopWorkbenchPlugin } from "../../plugins/builtin/client.ts";
import { hostedPluginIdFromKind, loadPanelLayout, restorePanelLayout, savePanelLayout } from "./panel-persistence.ts";

interface SessionDock {
  controller: DockController; resources: Map<string, TabResource>; owners: Map<string, string>;
  /** What each tab last reported about its content, for the floating composer's context. */
  contexts: Map<string, TabContextReport>; reporters: Map<string, (context: TabContextReport | null) => void>;
  /** Optional 1-click "Return to Canvas" breadcrumb per opened child tab. */
  breadcrumbs: Map<string, WorkbenchReturnBreadcrumb>;
  /** Optional node ID to focus when returning to a tab. */
  focusHints: Map<string, string>;
}
/** Generic tab ownership: a capability supplies its model, cleanup and activation hooks. */
export function usePluginPanel(sessionId: string | undefined, disabledPlugins: readonly string[] = []) {
  const controllers = useRef(new Map<string, SessionDock>());
  const owned = useMemo(() => {
    const key = sessionId ?? "";
    let value = controllers.current.get(key);
    if (!value) {
      const guide = (id: TabId) => ({ id, kind: "guide", contentId: "guide", title: "开始" });
      value = { controller: new DockController({ makeInitialTab: guide, makePaneTab: guide }), resources: new Map(), owners: new Map(), contexts: new Map(), reporters: new Map(), breadcrumbs: new Map(), focusHints: new Map() };
      const scope = value;
      if (key) {
        const persisted = loadPanelLayout(key);
        if (persisted) restorePanelLayout(scope.controller, scope.owners, persisted, disabledPlugins);
      }
      scope.controller.subscribe(() => {
        const currentState = scope.controller.getSnapshot().state;
        const tabs = currentState.tabs;
        for (const [id, resource] of scope.resources) if (!tabs[id as TabId]) { resource.dispose?.(); scope.resources.delete(id); }
        for (const id of scope.owners.keys()) if (!tabs[id as TabId]) scope.owners.delete(id);
        for (const id of scope.reporters.keys()) if (!tabs[id as TabId]) { scope.reporters.delete(id); scope.contexts.delete(id); }
        for (const id of scope.breadcrumbs.keys()) if (!tabs[id as TabId]) scope.breadcrumbs.delete(id);
        for (const id of scope.focusHints.keys()) if (!tabs[id as TabId]) scope.focusHints.delete(id);
        if (key) savePanelLayout(key, currentState, scope.owners);
      });
      controllers.current.set(key, value);
    }
    return value;
  }, [sessionId]);
  const { controller, resources, owners } = owned;
  const [contextVersion, setContextVersion] = useState(0);
  const [navVersion, setNavVersion] = useState(0);
  // One stable reporter per tab, deduplicated, so a panel can report from an effect without looping.
  const reporterFor = useCallback((tabId: string) => {
    let reporter = owned.reporters.get(tabId);
    if (!reporter) {
      reporter = context => {
        const previous = owned.contexts.get(tabId);
        const sameSelectionRef = previous?.selectionRef === context?.selectionRef
          || (previous?.selectionRef !== undefined && context?.selectionRef !== undefined
            && JSON.stringify(previous.selectionRef) === JSON.stringify(context.selectionRef));
        if (previous?.detail === context?.detail && previous?.reference === context?.reference && sameSelectionRef) return;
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
  const openContent = useCallback((kind: string, contentId: string, title: string, paneId?: PaneId, pluginId?: string, nav?: { returnTo?: WorkbenchReturnBreadcrumb; focusNodeId?: string }) => {
    const current = controller.getSnapshot().state;
    const target = paneId && getPane(current, paneId).host === "dock" ? paneId : activeDockPaneId(current);
    const pane = getPane(current, target);
    const guide = pane.activeTabId && current.tabs[pane.activeTabId]?.kind === "guide" ? pane.activeTabId : undefined;
    const existing = pane.tabs.find(id => current.tabs[id]?.kind === kind && current.tabs[id]?.contentId === contentId);
    const opened = existing ?? controller.openContent({ kind, contentId, title, paneId: target, revealIfOpened: kind !== "files" });
    if (pluginId) owners.set(opened, pluginId);
    if (nav?.returnTo) owned.breadcrumbs.set(opened, nav.returnTo);
    if (nav?.focusNodeId) owned.focusHints.set(opened, nav.focusNodeId);
    if (nav?.returnTo || nav?.focusNodeId) setNavVersion(v => v + 1);
    if (existing) controller.focusTab(existing);
    if (guide) controller.closeTab(guide);
    controller.setExpanded(true);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-dockkit-content="${opened}"]`)?.focus());
    return opened;
  }, [controller, owners, owned]);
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
  return { controller, snapshot, panelId, owners, contexts, contextVersion, breadcrumbs: owned.breadcrumbs, focusHints: owned.focusHints, navVersion, reporterFor, resourceFor, expand, openContent, shown: snapshot.state.expanded && Object.keys(snapshot.state.tabs).length > 0 };
}

export function PluginPanel({ panel, width, narrow, focus, onExitFocus, plugins, props, cwd, fillComposer, attachSelectionRef, hostedCards, openWorkspaceFile, matchingFileHandlers, onOpenDiscoverPlugins }: {
  fillComposer?: WorkbenchPanelProps["fillComposer"];
  attachSelectionRef?: (pluginId: string, panelKind: string, contentId: string, input: SelectionReferenceInput, options?: AttachSelectionRefOptions) => Promise<SelectionReference>;
  hostedCards?: ReadonlyMap<string, HostedPluginCard>;
  openWorkspaceFile?(path: string, options?: WorkbenchOpenFileOptions): boolean;
  matchingFileHandlers?(path: string): readonly WorkbenchFileOpenOption[];
  onOpenDiscoverPlugins?: () => void;
  panel: ReturnType<typeof usePluginPanel>; width: number; narrow: boolean; focus: boolean; onExitFocus: () => void;
  plugins: readonly LoadedPlugin[]; props: PluginHostProps; cwd?: string;
}) {
  const { controller, snapshot, openContent: open } = panel;
  const { state } = snapshot;
  const [desktopPlugin, setDesktopPlugin] = useState<LoadedPlugin>();
  const [drawerOpen, setDrawerOpen] = useState(false);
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
  const workbenchPlugins = desktopPlugin ? [...plugins.filter(plugin => plugin.id !== desktopPlugin.id), desktopPlugin] : [...plugins];
  const launchers = workbenchPlugins.flatMap(plugin => {
    const entry = plugin.definition.workbench?.entry;
    return entry ? [{ plugin, entry }] : [];
  });
  const groups = (["workspace", "design", "other"] as const).map(category => ({
    category,
    items: launchers.filter(({ entry }) => (isWorkbenchEntryCategory(entry.category) ? entry.category : "other") === category),
  })).filter(group => group.items.length);
  const panels = workbenchPlugins.flatMap(plugin => (plugin.definition.workbench?.panels ?? []).map(contribution => ({ plugin, contribution })));
  const drawers = workbenchPlugins.flatMap(plugin => {
    const drawer = plugin.definition.workbench?.drawer;
    return drawer ? [{ plugin, drawer }] : [];
  });
  const primaryDrawer = drawers[0];
  const activeTabId = getPane(state, state.activePaneId).activeTabId;
  const activeTab = activeTabId ? getTab(state, activeTabId) : undefined;
  const activeBreadcrumb = activeTabId ? panel.breadcrumbs.get(activeTabId) : undefined;
  const activeHostedFilePath = activeTab && activeTab.kind.startsWith("hosted:") ? parseHostedFileTabPath(activeTab.contentId) : null;
  const showDrawerButton = Boolean(primaryDrawer && cwd && props.session && openWorkspaceFile && matchingFileHandlers && activeTab?.kind !== primaryDrawer.drawer.suppressForKind);
  useEffect(() => {
    if (!showDrawerButton) setDrawerOpen(false);
  }, [showDrawerButton, props.session?.sessionId]);
  const collapse = () => { setDrawerOpen(false); onExitFocus(); controller.setExpanded(false); requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("[data-sidebar-right-expand]")?.focus()); };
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
                    return <button key={plugin.id} type="button" className={filesCss.guideEntry} disabled={!props.session || (!cwd && entry.requiresWorkspace !== false)} aria-label={text(entry.label)} onClick={() => open(entry.kind, entry.multiple ? randomUUID() : "workspace", text(entry.panelTitle ?? entry.label), paneId, plugin.id)}>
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
            {onOpenDiscoverPlugins && (
              <button
                type="button"
                className={filesCss.guideDiscover}
                data-guide-discover-cta=""
                onClick={onOpenDiscoverPlugins}
              >
                <span className={filesCss.guideDiscoverCopy}>
                  <span className={filesCss.guideDiscoverTitle}>{t("guide.discoverTitle")}</span>
                  <span className={filesCss.guideDiscoverDesc}>{t("guide.discoverDesc")}</span>
                </span>
                <span className={filesCss.guideDiscoverArrow} aria-hidden="true"><IconChevronRightOutlineMedium size={14} /></span>
              </button>
            )}
          </div>
        </div>;
        const registered = panels.find(item => item.contribution.kind === tab.kind);
        if (registered && props.session) {
          const { plugin, contribution } = registered;
          panel.owners.set(tab.id, plugin.id);
          const Component = contribution.component;
          const focusNodeId = panel.focusHints.get(tab.id);
          return <PluginBoundary id={plugin.id}><Component sendMessage={props.sendMessage} fillComposer={visible ? fillComposer : undefined} attachSelectionRef={visible && attachSelectionRef ? (input, options) => attachSelectionRef(plugin.id, tab.kind, tab.contentId, input, options) : undefined} session={props.session} locale={props.locale} visible={visible} contentId={tab.contentId} title={tab.title} focusNodeId={focusNodeId} renderMarkdown={props.renderMarkdown} resource={panel.resourceFor(tab.id)} reportContext={panel.reporterFor(tab.id)} open={(kind, id, title) => open(kind, id, title, paneId, plugin.id)} openWorkspaceFile={openWorkspaceFile} matchingFileHandlers={matchingFileHandlers} /></PluginBoundary>;
        }
        return <PluginSlot plugins={plugins} slot="rightbar.panel" props={{ ...props, panelId: tab.contentId }} />;
      }}
      renderTabTitle={tab => {
        if (tab.kind === "guide") return t("tab.guide.title");
        const registered = panels.find(item => item.contribution.kind === tab.kind);
        if (registered) return <span className={filesCss.title}>{registered.contribution.title?.(tab.contentId, tab.title, panel.resourceFor(tab.id)) ?? tab.title}</span>;
        if (tab.kind.startsWith("hosted:")) return <span className={filesCss.title}>{tab.title}</span>;
        return <PluginSlot plugins={plugins} slot="rightbar.title" props={{ ...props, panelId: tab.contentId }} />;
      }}
      chrome={<PanelChrome sessionId={props.session?.sessionId ?? ""} fullscreen={fullscreen || focus} focus={focus} shortcuts={[]} t={t} actions={{ toggleExpanded: collapse }} toggleFullscreen={() => focus ? onExitFocus() : narrow ? collapse() : controller.setMode(fullscreen ? "push" : "fullscreen")} extraControls={<>
        {activeBreadcrumb && (
          <Tooltip label={`${t("chrome.returnTo")} ${activeBreadcrumb.title}`} side="bottom" delayMs={400}>
            <button type="button" className={css.returnBreadcrumb} data-workbench-return-breadcrumb=""
              onClick={() => {
                setDrawerOpen(false);
                open(activeBreadcrumb.kind, activeBreadcrumb.contentId, activeBreadcrumb.title, undefined, activeBreadcrumb.sourcePluginId, activeBreadcrumb.focusNodeId ? { focusNodeId: activeBreadcrumb.focusNodeId } : undefined);
              }}>
              <span aria-hidden="true">←</span>
              <span>{t("chrome.returnTo")} {activeBreadcrumb.title}</span>
            </button>
          </Tooltip>
        )}
        {activeHostedFilePath && openWorkspaceFile && (
          <Tooltip label={t("chrome.viewSource")} side="bottom" delayMs={500}>
            <button type="button" className={css.iconButton} aria-label={t("chrome.viewSource")} data-workbench-view-source=""
              onClick={() => { setDrawerOpen(false); openWorkspaceFile(activeHostedFilePath, { forceSource: true }); }}>
              <span aria-hidden="true" style={{ fontSize: 11, fontFamily: "var(--ds-font-family-code)", fontWeight: 600 }}>{"</>"}</span>
            </button>
          </Tooltip>
        )}
        {showDrawerButton && primaryDrawer && (() => {
          const DrawerIcon = primaryDrawer.drawer.icon;
          const drawerLabel = text(primaryDrawer.drawer.label);
          return <Tooltip label={drawerLabel} side="bottom" delayMs={500}>
            <button type="button" className={css.iconButton} aria-label={drawerLabel} aria-expanded={drawerOpen}
              data-workbench-drawer-toggle=""
              style={drawerOpen ? { background: "var(--dsw-alias-interactive-bg-hover)", color: "var(--dsw-alias-label-primary)" } : undefined}
              onClick={() => setDrawerOpen(value => !value)}>
              <DrawerIcon size={15} />
            </button>
          </Tooltip>;
        })()}
      </>} badge={(() => {
        if (!activeTab) return undefined;
        const ownerId = panel.owners.get(activeTab.id) ?? hostedPluginIdFromKind(activeTab.kind);
        const card = ownerId ? hostedCards?.get(ownerId) : undefined;
        const running = card?.runningVersion ?? card?.version;
        if (!card || !running) return undefined;
        const zh = props.locale === "zh";
        const sourceTag = card.source === "dev" ? (zh ? "开发" : "Dev") : card.source === "external" ? (zh ? "外部" : "Ext") : "";
        const pendingSuffix = card.pendingVersion ? ` → v${card.pendingVersion}` : "";
        const label = `v${running}${sourceTag ? ` · ${sourceTag}` : ""}${pendingSuffix}`;
        const tooltip = [
          `${card.name} v${running}${card.runningVersion ? (zh ? "（运行中）" : " (running)") : ""}`,
          card.source === "dev" ? (zh ? "来源：开发目录" : "Source: Dev") : card.source === "external" ? (zh ? "来源：外部插件" : "Source: External") : (zh ? "来源：官方" : "Source: Official"),
          card.pendingVersion ? (zh ? `待生效：v${card.pendingVersion}` : `Pending: v${card.pendingVersion}`) : "",
          card.viewBarrierPending ? (zh ? "等待视图保存确认" : "View barrier pending") : "",
        ].filter(Boolean).join(" · ");
        const tone = card.viewBarrierPending ? "danger" : card.pendingVersion || card.source === "dev" ? "info" : undefined;
        return <span className={css.versionBadge} data-tone={tone} data-hosted-panel-version={running} title={tooltip}>{label}</span>;
      })()} />} />
      {showDrawerButton && primaryDrawer && props.session && openWorkspaceFile && matchingFileHandlers && (() => {
        const DrawerComponent = primaryDrawer.drawer.component;
        return <PluginBoundary id={`${primaryDrawer.plugin.id}:drawer`}>
          <DrawerComponent session={props.session} locale={props.locale} open={drawerOpen} selectedPath={activeHostedFilePath ?? undefined}
            onClose={() => setDrawerOpen(false)} openWorkspaceFile={openWorkspaceFile} matchingFileHandlers={matchingFileHandlers} />
        </PluginBoundary>;
      })()}
    </div>
  </div>;
}

export function PluginPanelExpand({ panel, locale }: { panel: ReturnType<typeof usePluginPanel>; locale: "zh" | "en" }) {
  if (panel.shown) return null;
  const dictionary = locale === "zh" ? zh : en;
  return <Tooltip label={dictionary["chrome.expand"]} side="bottom" delayMs={500}><Button size="sm" className={expandCss.button} aria-label={dictionary["chrome.expandAria"]}
    data-sidebar-right-expand onClick={panel.expand}><IconPanelLeftOutlineRegular className={expandCss.icon} /></Button></Tooltip>;
}
