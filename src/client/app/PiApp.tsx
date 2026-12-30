import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppFrame } from "#ui/layout/AppFrame.tsx";
import { clampWidth, RIGHTBAR_MIN, RIGHTBAR_MAX_RATIO, SIDEBAR_AUTO_COLLAPSE } from "#ui/layout/columns.ts";
import { SidebarRoot } from "#client/workspace/sidebar/SidebarRoot.tsx";
import { PiLogo, ToastViewport, showToast, useErrorToast } from "#ui/primitives/index.ts";
import { IconSettingsOutline14, IconSettingsOutline16 } from "#ui/primitives/icons/index.tsx";
import { PiConversation, PiSubagentHistory, type ComposerFillRequest, type ComposerSelectionAttachRequest, type FloatingTarget } from "../conversation/view/PiConversation.tsx";
import { HeroStarters } from "../conversation/view/HeroStarters.tsx";
import { PiWorkspaceBrowser } from "../workspace/PiWorkspaceBrowser.tsx";
import { PiSettings } from "../settings/PiSettings.tsx";
import { PluginManagementPage } from "../plugins/PluginManagementPage.tsx";
import { PiUpdateShortcut } from "../settings/PiUpdateShortcut.tsx";
import { DesktopBackendBanner } from "../settings/DesktopBackendBanner.tsx";
import { PiHelpMenu } from "../settings/PiHelpMenu.tsx";
import { AppUpdateProvider } from "#client/settings/AppUpdateProvider.tsx";
import { IconExtensionOutlineMedium } from "#ui/shared/primitives/icons/index.tsx";
import { getSubagentHistory, usePiBridge, type ViewMessage } from "../bridge/pi-bridge.ts";
import type { WorkspaceSessionView } from "../../contracts/bridge-contract.ts";
import { subagentTitle } from "../conversation/model/subagent-session-labels.ts";
import { MarkdownDelegateProvider, type MarkdownCodePreviewConfig } from "#ui/shared/primitives/markdown/MarkdownDelegate.tsx";
import { workspacePreviewPath } from "#ui/workspace-path.ts";
import { PluginPanel, PluginPanelExpand, usePluginPanel } from "../plugins/PluginPanel.tsx";
import { accessToken } from "../bridge/access-token.ts";
import { hostedFileTabContentId, matchingFileHandlers as findMatchingFileHandlers, resolveFileHandlerWithHint } from "../plugins/file-handlers.ts";
import type { AttachSelectionRefOptions, SelectionReference, SelectionReferenceInput, WorkbenchOpenFileOptions } from "../../contracts/workbench.ts";
import { localizeSelectionRefError, type SelectionRefVerifyResult, type SelectionReferenceErrorCode, type SelectionRestoreResult } from "../../contracts/selection-reference.ts";
import { dockPaneIds, getPane, getTab } from "#ui/shared/dockkit/index.ts";
import { randomUUID } from "../bridge/random-uuid.ts";
import { PluginBoundary, PluginInteraction, PluginSlot, PluginToolView, useWebPlugins } from "../plugins/plugin-runtime.tsx";
import { useHostedPlugins } from "../plugins/hosted/runtime/runtime.tsx";
import { ExecuteApprovalPrompt } from "../plugins/hosted/ui/ExecuteApprovalPrompt.tsx";
import { hostedFrames } from "../plugins/hosted/runtime/frame-adapter.ts";
import { drawingRecovery, OFFICIAL_DRAWINGS } from "../conversation/view/legacy-diagrams.tsx";
import type { TurnReference, WebSlotName } from "@chengzhiyi/pi-web-protocol";
import { BUILTIN_IDS } from "../../contracts/plugins.ts";
import { desktopWebPreview, WEB_PREVIEW_ID, WEB_PREVIEW_KIND, WEB_PREVIEW_LABEL, webPreviewModel } from "../../plugins/builtin/web-preview/client/public.ts";
import { loadDesktopWorkbenchPlugin } from "../../plugins/builtin/client.ts";
import type { LoadedPlugin } from "../plugins/plugin-manager.ts";
import { commandText } from "../conversation/composer/composer-commands.ts";
import { createSideChatPlugin, sideChatIdFor, type SideChatTitleStore } from "../conversation/side-chat/side-chat-plugin.tsx";
import type { SideChatController } from "../conversation/side-chat/SideChatPanel.tsx";
import { setLocalePreference, useLocale, localize as t } from "#ui/locale/preference.ts";
import { setThemePreference } from "#ui/theme/preference.ts";
import { HUB_FOCUS_MACHINE_EVENT, type PeerDelegationRecord, type PeerSessionApproveInput } from "#contracts/fleet.ts";
import { CoordinationPanel } from "../peers/CoordinationPanel.tsx";
import { parseEmbeddedStageConfig, useEmbeddedStageBridge } from "../peers/embedded-stage.ts";
import { PeerDelegateApproval, parsePeerDelegateApproval } from "../peers/PeerDelegateApproval.tsx";
import { PeerDelegateToolCard, formatDelegationHandbackPrompt } from "../peers/PeerDelegateToolCard.tsx";
import { RemoteStageHost, type RemoteStageStateUpdate, type RemoteStageTarget } from "../peers/RemoteStageHost.tsx";
import { RailMachineStrip, UnifiedFleetSidebar, resolveRemoteNewSessionWorkspaceId, shouldShowMultiMachineChrome } from "../peers/UnifiedFleetSidebar.tsx";
import type { LayoutInfo, PanelInfo } from "#ui/contract.ts";
import type { SidebarPanelMetadata } from "#client/workspace/sidebar/contract/slots.ts";
import { LazyMarkdownText, loadMarkdownText, useMarkdownLabels } from "../conversation/view/markdown-text.tsx";
import "./pi.css";
import "../plugins/plugin-rightbar.css";

const CODE_PREVIEW_CONFIG: MarkdownCodePreviewConfig = {
  htmlSandboxUrl: "/preview/html-sandbox",
  mermaidRendererUrl: "/preview/mermaid-renderer",
};

export function PiApp() {
  const locale = useLocale();
  const [embeddedConfig] = useState(() => parseEmbeddedStageConfig(location.href, window.parent !== window));
  const labels: Record<string, string> = {
    "session.new.label": t("新会话", "New session"),
    "session.new": t("新会话", "New session"),
    "toggle.open": t("展开侧栏", "Expand sidebar"),
    "toggle.collapse": t("收起侧栏", "Collapse sidebar"),
    "sidebar.label": t("对话管理", "Conversation navigation"),
    "sidebar.close": t("关闭侧栏", "Close sidebar"),
    "sidebar.drag.collapse": t("继续拖动以收起侧栏", "Keep dragging to collapse sidebar"),
    "panels.label": t("面板", "Panels"),
    "rightbar.drag.focus": t("继续拖动以专注工作区", "Keep dragging to focus workspace"),
    "rightbar.drag.collapse": t("继续拖动以收起工作区面板", "Keep dragging to collapse workspace panel"),
    "brand.localBuild": "pi-webapp",
  };
  const bridge = usePiBridge();
  const [subagentId, setSubagentId] = useState(() => new URL(location.href).searchParams.get("subagent"));
  const subagent = bridge.workspaces.sessions.find(row => row.id === subagentId && row.subagent);
  const [history, setHistory] = useState<{ id: string; messages: ViewMessage[] } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  useEffect(() => {
    if (!subagent || bridge.connection !== "connected") return;
    const controller = new AbortController();
    setHistoryError(null);
    void getSubagentHistory(subagent.workspaceId, subagent.id, controller.signal).then(messages => {
      if (!controller.signal.aborted) setHistory({ id: subagent.id, messages });
    }).catch(() => { if (!controller.signal.aborted) setHistoryError(subagent.id); });
    return () => controller.abort();
  }, [subagent?.id, subagent?.workspaceId, subagent?.modified, subagent?.subagent?.status, historyAttempt, bridge.connection]);
  const showSubagent = (id: string | null) => {
    setSubagentId(id);
    const url = new URL(location.href);
    if (id) url.searchParams.set("subagent", id); else url.searchParams.delete("subagent");
    if (url.href !== location.href) window.history.replaceState(window.history.state, "", url);
  };
  const activeSendSession = useRef(bridge.session?.sessionId);
  activeSendSession.current = bridge.session?.sessionId;
  const [preSendError, setPreSendError] = useState("");
  const [composerFill, setComposerFill] = useState<ComposerFillRequest>();
  const [composerSelectionAttach, setComposerSelectionAttach] = useState<ComposerSelectionAttachRequest>();
  const composerFillSequence = useRef(0);
  useEffect(() => { setPreSendError(""); setComposerFill(undefined); setComposerSelectionAttach(undefined); }, [bridge.session?.sessionId]);
  const { plugins: v1Plugins, errors: pluginErrors } = useWebPlugins(bridge.connection === "connected", bridge.session?.sessionId, bridge.plugins, bridge.pluginGeneration);
  const hostedCallbacks = useRef<{ openPanel?(alias: string): void; sendMessage?(text: string): Promise<void>; abort?(): Promise<void> }>({});
  const hosted = useHostedPlugins(bridge.connection === "connected", bridge.session?.sessionId, bridge.hostedPluginGeneration, hostedCallbacks, locale);
  useErrorToast("hosted-runtime", hosted.error);
  useErrorToast("plugin-load", pluginErrors.length ? `${t("插件加载失败", "Plugin load failed")}: ${pluginErrors.length}` : null, pluginErrors.join("\n"), t("诊断信息", "Diagnostics"));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<string | undefined>();
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [pluginsTab, setPluginsTab] = useState<"installed" | "discover">("installed");
  const openPlugins = useCallback((nextTab: "installed" | "discover" = "installed") => {
    setPluginsTab(nextTab);
    setPluginsOpen(true);
  }, []);
  const [coordinationOpen, setCoordinationOpen] = useState(false);
  const [activeRemoteTarget, setActiveRemoteTarget] = useState<RemoteStageTarget | null>(null);
  const multiMachineChrome = !embeddedConfig && shouldShowMultiMachineChrome(bridge.fleet);
  const showCoordination = multiMachineChrome && coordinationOpen;
  const showCoordinationRef = useRef(showCoordination);
  showCoordinationRef.current = showCoordination;
  useEffect(() => {
    if (!multiMachineChrome && coordinationOpen) setCoordinationOpen(false);
  }, [multiMachineChrome, coordinationOpen]);
  const newRemoteSessionSeq = useRef(0);
  const remoteSelectionSeqRef = useRef(0);
  const fleetRef = useRef(bridge.fleet);
  fleetRef.current = bridge.fleet;
  const clearRemoteTarget = useCallback(() => {
    remoteSelectionSeqRef.current += 1;
    setActiveRemoteTarget(null);
  }, []);
  const resolvedRemoteTarget = useMemo<RemoteStageTarget | null>(() => {
    if (!activeRemoteTarget) return null;
    const matched = bridge.fleet.machines.find(
      (machine) =>
        machine.nodeId === activeRemoteTarget.peerId
        || (machine.machineId && machine.machineId.toLowerCase() === activeRemoteTarget.peerId.toLowerCase()),
    );
    if (!matched || matched.nodeId === activeRemoteTarget.peerId) return activeRemoteTarget;
    return { ...activeRemoteTarget, peerId: matched.nodeId };
  }, [activeRemoteTarget, bridge.fleet.machines]);
  useEffect(() => {
    if (!activeRemoteTarget) return;
    if (!bridge.fleet.configured) {
      clearRemoteTarget();
      return;
    }
    if (!bridge.fleet.syncedAt) return;
    const stillVisible = bridge.fleet.machines.some(
      (machine) =>
        machine.nodeId === activeRemoteTarget.peerId
        || (machine.machineId && machine.machineId.toLowerCase() === activeRemoteTarget.peerId.toLowerCase()),
    );
    if (!stillVisible) clearRemoteTarget();
  }, [activeRemoteTarget, bridge.fleet.configured, bridge.fleet.syncedAt, bridge.fleet.machines, clearRemoteTarget]);
  const recovery = useMemo(() => drawingRecovery(() => openPlugins("discover")), [openPlugins]);
  const [sideChatFocusSignal, setSideChatFocusSignal] = useState(0);
  const sideChatControllerRef = useRef<SideChatController>(null!);
  sideChatControllerRef.current = {
    chats: bridge.sideChats,
    streams: bridge.sideChatStreams,
    models: bridge.models,
    focusSignal: sideChatFocusSignal,
    open: bridge.openSideChat,
    send: bridge.sendSideChat,
    abort: bridge.abortSideChat,
    reset: bridge.resetSideChat,
    configure: bridge.configureSideChat,
    close: bridge.closeSideChat,
  };
  const sideChatTitleListeners = useRef(new Set<() => void>());
  const sideChatSessionRef = useRef(bridge.session?.sessionId ?? "");
  sideChatSessionRef.current = bridge.session?.sessionId ?? "";
  useEffect(() => {
    for (const notify of sideChatTitleListeners.current) notify();
  }, [bridge.sideChats, bridge.session?.sessionId]);
  const sideChatTitleStore = useMemo<SideChatTitleStore>(() => ({
    subscribe(listener) {
      sideChatTitleListeners.current.add(listener);
      return () => { sideChatTitleListeners.current.delete(listener); };
    },
    getChat(contentId) {
      const id = sideChatIdFor(sideChatSessionRef.current, contentId);
      return sideChatControllerRef.current.chats[id];
    },
  }), []);
  const sideChatPlugin = useMemo(() => createSideChatPlugin(sideChatControllerRef, () => setSideChatFocusSignal((n) => n + 1), sideChatTitleStore), [sideChatTitleStore]);
  const [desktopPlugin, setDesktopPlugin] = useState<LoadedPlugin>();
  const previewAvailable = Boolean(desktopWebPreview());
  useEffect(() => {
    if (!previewAvailable) return;
    let current = true;
    void loadDesktopWorkbenchPlugin().then((plugin) => { if (current) setDesktopPlugin(plugin); })
      .catch(() => { if (current) setDesktopPlugin(undefined); });
    return () => { current = false; };
  }, [previewAvailable]);
  useEffect(() => {
    if (bridge.connection === "connected" && bridge.session?.sessionId) {
      void bridge.listSideChats(bridge.session.sessionId).catch(() => {});
    }
  }, [bridge.connection, bridge.session?.sessionId]);
  // Backend rejects duplicate tool ownership; the compatibility card contains no editor.
  const activePlugins = useMemo(
    () => [
      sideChatPlugin,
      ...v1Plugins,
      ...(desktopPlugin ? [desktopPlugin] : []),
      ...hosted.plugins.filter(plugin => !v1Plugins.some(existing =>
        existing.id === plugin.id || existing.definition.artifactTools?.some(tool => plugin.definition.artifactTools?.includes(tool)))),
    ],
    [sideChatPlugin, v1Plugins, desktopPlugin, hosted.plugins],
  );
  const plugins = useMemo(
    () => (activePlugins.some(plugin => plugin.id === OFFICIAL_DRAWINGS) ? activePlugins : [...activePlugins, recovery]),
    [activePlugins, recovery],
  );
  const pluginSettingsSections = useMemo(
    () => plugins.flatMap(plugin => (plugin.definition.workbench?.settingsSections ?? []).map(section => ({ pluginId: plugin.id, section }))),
    [plugins],
  );
  const pluginSidebarFooterItems = useMemo(
    () => plugins.flatMap(plugin => (plugin.definition.workbench?.sidebarFooterItems ?? []).map(item => ({ pluginId: plugin.id, instanceId: plugin.instanceId, item }))),
    [plugins],
  );
  const inactivePlugins = useMemo(() => [...bridge.disabledPlugins, ...hosted.inactivePlugins], [bridge.disabledPlugins, hosted.inactivePlugins]);
  const peerDelegateToolPlugin = useMemo<LoadedPlugin>(() => ({
    id: BUILTIN_IDS.peers,
    definition: {
      apiVersion: 1,
      id: BUILTIN_IDS.peers,
      activate: () => {},
      workbench: {
        apiVersion: 1,
        panels: [],
        toolViews: [{ tools: ["peer_delegate"], component: () => null }],
      },
    },
  }), []);
  const conversationPlugins = useMemo(() => [...plugins, peerDelegateToolPlugin], [plugins, peerDelegateToolPlugin]);
  const panel = usePluginPanel(bridge.session?.sessionId, inactivePlugins);
  const panelId = panel.panelId;
  const needsModelSetup = bridge.connection === "connected" && bridge.session !== null && bridge.modelsStatus === "ready" && bridge.models.length === 0;
  useEffect(() => {
    if (needsModelSetup) setSettingsOpen(true);
  }, [needsModelSetup]);
  const openSettings = useCallback((sectionId?: string) => {
    setSettingsSection(sectionId);
    setSettingsOpen(true);
    setLayout(previous => previous.sidebarDrawerOpen ? { ...previous, sidebarDrawerOpen: false } : previous);
  }, []);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsSection(undefined);
    void bridge.refreshFleet({ force: true }).catch(() => {});
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"].pi-settings-sidebar')?.focus());
  }, [bridge.refreshFleet]);
  const [layout, setLayout] = useState<LayoutInfo>(() => ({
    sidebar: 280,
    viewportWidth: window.innerWidth,
    sidebarDrawerOpen: false,
    rightbar: null,
    rightbarShown: false,
    rightbarTrack: false,
    rightbarFullscreen: false,
    rightbarFocus: false,
    rightbarInstant: false,
  }));
  const lastSidebarWidth = useRef(280);
  const navigationLock = useRef(false);
  const [navigationBusy, setNavigationBusy] = useState(false);
  const closeSidebar = useCallback(() => setLayout(previous => previous.sidebarDrawerOpen ? { ...previous, sidebarDrawerOpen: false } : previous), []);
  useEffect(() => {
    if (embeddedConfig || typeof window === "undefined") return;
    const onFocusMachine = (event: Event) => {
      const detail = (event as CustomEvent<{ machineId?: unknown }>).detail;
      const requestedId = typeof detail?.machineId === "string" ? detail.machineId.trim() : "";
      if (!requestedId) return;
      const findMatch = (machines: typeof fleetRef.current.machines) =>
        machines.find(
          (machine) =>
            machine.nodeId === requestedId
            || (machine.machineId && machine.machineId.toLowerCase() === requestedId.toLowerCase()),
        );
      setSettingsOpen(false);
      setSettingsSection(undefined);
      setPluginsOpen(false);
      setCoordinationOpen(false);
      if (subagentId) showSubagent(null);
      closeSidebar();
      const matched = findMatch(fleetRef.current.machines);
      const seq = ++remoteSelectionSeqRef.current;
      if (fleetRef.current.configured && matched) {
        setActiveRemoteTarget({ peerId: matched.nodeId, selectionSeq: seq });
        void bridge.refreshFleet({ force: true }).catch(() => {});
        return;
      }
      void bridge.refreshFleet({ force: true })
        .then((fresh) => {
          if (remoteSelectionSeqRef.current !== seq) return;
          const freshMatch = findMatch(fresh.machines);
          setActiveRemoteTarget({ peerId: freshMatch ? freshMatch.nodeId : requestedId, selectionSeq: seq });
        })
        .catch(() => {
          if (remoteSelectionSeqRef.current !== seq) return;
          setActiveRemoteTarget({ peerId: matched ? matched.nodeId : requestedId, selectionSeq: seq });
        });
    };
    window.addEventListener(HUB_FOCUS_MACHINE_EVENT, onFocusMachine);
    return () => window.removeEventListener(HUB_FOCUS_MACHINE_EVENT, onFocusMachine);
  }, [embeddedConfig, closeSidebar, subagentId, bridge.refreshFleet]);
  const selectRemoteMachine = useCallback((peerId: string) => {
    setPluginsOpen(false);
    if (subagentId) showSubagent(null);
    closeSidebar();
    setActiveRemoteTarget({ peerId, selectionSeq: ++remoteSelectionSeqRef.current });
  }, [closeSidebar, subagentId]);
  const selectRemoteSession = useCallback((target: { peerId: string; workspaceId?: string; sessionId?: string; path: string | null }) => {
    setPluginsOpen(false);
    if (subagentId) showSubagent(null);
    closeSidebar();
    setActiveRemoteTarget({
      peerId: target.peerId,
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.workspaceId && target.sessionId ? { path: target.path } : {}),
      selectionSeq: ++remoteSelectionSeqRef.current,
    });
  }, [closeSidebar, subagentId]);
  const newRemoteSession = useCallback((peerId: string, workspaceId: string) => {
    setPluginsOpen(false);
    if (subagentId) showSubagent(null);
    closeSidebar();
    setActiveRemoteTarget({
      peerId,
      workspaceId,
      newSessionWorkspaceId: workspaceId,
      newSessionRequestId: ++newRemoteSessionSeq.current,
      selectionSeq: ++remoteSelectionSeqRef.current,
    });
  }, [closeSidebar, subagentId]);
  const openRemoteInBrowser = useCallback((peerId: string) => {
    const isCurrent = resolvedRemoteTarget?.peerId === peerId;
    void bridge.openPeerStage({
      peerId,
      ...(isCurrent && resolvedRemoteTarget?.workspaceId ? { workspaceId: resolvedRemoteTarget.workspaceId } : {}),
      ...(isCurrent && resolvedRemoteTarget?.sessionId ? { sessionId: resolvedRemoteTarget.sessionId } : {}),
    })
      .then((result) => {
        const parsed = new URL(result.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
        window.open(parsed.href, "_blank", "noopener,noreferrer");
      })
      .catch((cause) => {
        showToast({
          key: `open-remote-browser:${peerId}`,
          tone: "error",
          message: cause instanceof Error
            ? cause.message
            : t("无法在系统浏览器中打开远端工作台", "Could not open remote workbench in system browser"),
        });
      });
  }, [bridge.openPeerStage, resolvedRemoteTarget]);
  const handleRemoteStageStateChange = useCallback((update: RemoteStageStateUpdate) => {
    setActiveRemoteTarget((current) => {
      if (!current || current.peerId !== update.peerId) return current;
      const nextWorkspaceId = update.workspaceId ?? undefined;
      const nextSessionId = update.sessionId ?? undefined;
      if (current.newSessionWorkspaceId && update.phase !== "state") return current;
      if (!current.newSessionWorkspaceId && current.workspaceId === nextWorkspaceId && current.sessionId === nextSessionId) {
        return current;
      }
      return {
        peerId: current.peerId,
        ...(nextWorkspaceId !== undefined ? { workspaceId: nextWorkspaceId } : {}),
        ...(nextSessionId !== undefined ? { sessionId: nextSessionId } : {}),
        selectionSeq: current.selectionSeq,
      };
    });
  }, []);
  const navigate = async (action: () => Promise<unknown>, nextSubagent: string | null = null) => {
    if (navigationLock.current) return;
    navigationLock.current = true;
    setNavigationBusy(true);
    try {
      if (bridge.session?.sessionId) await hostedFrames.flush(bridge.session.sessionId);
      await action(); clearRemoteTarget(); showSubagent(nextSubagent); setPluginsOpen(false); closeSidebar();
    } catch (error) { setPreSendError(error instanceof Error ? error.message : String(error)); throw error; }
    finally { navigationLock.current = false; setNavigationBusy(false); }
  };
  const projectPicker = {
    items: bridge.workspaces.items, navigationBusy, directoryPickerKind: bridge.directoryPickerKind,
    pickDirectory: bridge.pickDirectory, listDirectory: bridge.listDirectory, createDirectory: bridge.createDirectory,
    async changeProject(target: { id: string } | { path: string } | { quickChat: true }) {
      let sessionId: string | undefined;
      await navigate(async () => {
        sessionId = await ("quickChat" in target
          ? bridge.newQuickChat()
          : "id" in target
            ? bridge.newSessionInWorkspace(target.id)
            : bridge.addWorkspace(target.path, false));
      });
      return sessionId;
    },
  };
  const selectSession = (workspaceId: string, id: string, path: string | null) => {
    const row = bridge.workspaces.sessions.find(item => item.id === id && item.workspaceId === workspaceId);
    return row?.subagent ? navigate(async () => {}, id) : navigate(() => bridge.selectSession(workspaceId, id, path));
  };
  const currentWorkspaceId = bridge.workspaces.sessions.find(row => row.id === bridge.session?.sessionId)?.workspaceId ?? bridge.workspaces.activeId ?? null;
  const pendingApprovalCount = (bridge.session?.interactions?.length ?? 0)
    + (bridge.session ? hosted.approvals.filter(approval => approval.sessionId === bridge.session?.sessionId).length : 0);
  const appliedInitialSession = useRef(false);
  useEffect(() => {
    if (!embeddedConfig || appliedInitialSession.current || bridge.connection !== "connected") return;
    const { initialWorkspaceId, initialSessionId } = embeddedConfig;
    if (!initialWorkspaceId || !initialSessionId) {
      appliedInitialSession.current = true;
      return;
    }
    if (bridge.workspaces.sessions.length === 0) return;
    const target = bridge.workspaces.sessions.find(row => row.workspaceId === initialWorkspaceId && row.id === initialSessionId);
    appliedInitialSession.current = true;
    if (target && (target.id !== bridge.session?.sessionId || target.subagent)) {
      void selectSession(target.workspaceId, target.id, target.path).catch(() => {});
    }
  }, [embeddedConfig, bridge.connection, bridge.workspaces.sessions, bridge.session?.sessionId]);
  const { postExternalUrl } = useEmbeddedStageBridge(
    embeddedConfig,
    {
      connected: bridge.connection === "connected",
      workspaceId: currentWorkspaceId,
      sessionId: bridge.session?.sessionId ?? null,
      title: bridge.session?.name ?? "",
      idle: bridge.session?.idle ?? true,
      pendingApprovalCount,
    },
    {
      onSelectSession: (workspaceId, sessionId, path) => {
        appliedInitialSession.current = true;
        void selectSession(workspaceId, sessionId, path).catch(() => {});
      },
      onNewSession: (workspaceId) => {
        appliedInitialSession.current = true;
        void navigate(() => bridge.newSessionInWorkspace(workspaceId)).catch(() => {});
      },
      onSetTheme: setThemePreference,
      onSetLocale: setLocalePreference,
    },
  );
  const subagentParent = bridge.workspaces.sessions.find(row => row.id === subagent?.subagent?.parentSessionId);
  const backToParent = (parent?: WorkspaceSessionView) => {
    if (!parent || parent.id === bridge.session?.sessionId) { showSubagent(null); return; }
    void selectSession(parent.workspaceId, parent.id, parent.path).catch(() => {});
  };
  const actions = useMemo(() => ({
    closeSidebar,
    setViewportWidth(width: number) {
      setLayout(previous => previous.viewportWidth === width ? previous : {
        ...previous,
        viewportWidth: width,
        sidebarDrawerOpen: previous.sidebarDrawerOpen && (previous.viewportWidth < SIDEBAR_AUTO_COLLAPSE) === (width < SIDEBAR_AUTO_COLLAPSE),
      });
    },
    setSidebar(width: number) {
      lastSidebarWidth.current = Math.min(420, Math.max(264, Math.round(width)));
      setLayout((previous) => ({ ...previous, sidebar: lastSidebarWidth.current }));
    },
    collapseSidebar() {
      setLayout((previous) => previous.sidebar === 0 ? previous : { ...previous, sidebar: 0 });
    },
    toggleSidebar() {
      setLayout((previous) => previous.viewportWidth < SIDEBAR_AUTO_COLLAPSE || (previous.rightbarShown && previous.rightbarFullscreen)
        ? { ...previous, sidebarDrawerOpen: !previous.sidebarDrawerOpen }
        : { ...previous, sidebar: previous.sidebar === 0 ? lastSidebarWidth.current : 0 });
    },
    setRightbar(width: number) { setLayout((previous) => ({ ...previous, rightbar: clampWidth(width, RIGHTBAR_MIN, previous.viewportWidth * RIGHTBAR_MAX_RATIO) })); },
    focusRightbar() {
      if (showCoordinationRef.current) return;
      setLayout(previous => ({ ...previous, rightbarFocus: true }));
    },
    collapseRightbar() { setLayout(previous => ({ ...previous, rightbarFocus: false })); setCoordinationOpen(false); panel.controller.setExpanded(false); },
  }), [closeSidebar, panel.controller]);
  const openPanel = (id: string) => {
    const resolved = plugins.flatMap(plugin => { const target = plugin.definition.workbench?.resolvePanel?.(id); return target ? [{ ...target, pluginId: plugin.id }] : []; })[0];
    if (resolved) panel.openContent(resolved.kind, resolved.contentId, resolved.title, undefined, resolved.pluginId);
    else panel.controller.openContent({ kind: "plugin", contentId: id, title: t("预览", "Preview") });
    panel.controller.setExpanded(true);
    setCoordinationOpen(false);
    clearRemoteTarget();
    setPluginsOpen(false);
    closeSidebar();
  };
  const closePanel = () => panel.controller.setExpanded(false);
  const matchingFileHandlers = useCallback((path: string) => findMatchingFileHandlers(plugins, path), [plugins]);
  const openWorkspaceFile = useCallback((path: string, options?: WorkbenchOpenFileOptions): boolean => {
    if (!bridge.session) return false;
    const relative = workspacePreviewPath(bridge.session.cwd, path);
    if (options?.openMode === "remote-proxy" && options?.ownerNode && options.ownerNode !== "local") {
      const token = accessToken();
      void fetch("/api/peers/remote-open", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({
          sessionId: bridge.session.sessionId,
          peerId: options.ownerNode,
          path: relative,
          ...(options.pluginHint ? { pluginHint: options.pluginHint } : {}),
        }),
      })
        .then(r => r.ok ? r.json() as Promise<{ url?: string }> : Promise.reject(new Error(`HTTP ${r.status}`)))
        .then(res => { if (res?.url) window.open(res.url, "_blank", "noopener,noreferrer"); })
        .catch(() => { /* Graceful fallback to local tab handled by caller if desired */ });
      return true;
    }
    const title = relative.split("/").at(-1) || relative;
    const nav = options?.returnTo ? { returnTo: options.returnTo } : undefined;
    const handler = options?.handler
      ?? (options?.forceSource ? null : resolveFileHandlerWithHint(plugins, relative, { pluginHint: options?.pluginHint, openMode: options?.openMode }));
    if (handler) {
      panel.openContent(handler.kind, hostedFileTabContentId(relative), title, undefined, handler.pluginId, nav);
      setCoordinationOpen(false);
      clearRemoteTarget();
      setPluginsOpen(false);
      closeSidebar();
      return true;
    }
    if (options?.onlyIfPlugin || bridge.disabledPlugins.includes(BUILTIN_IDS.files)) return false;
    panel.openContent("file-preview", relative, title, undefined, BUILTIN_IDS.files, nav);
    setCoordinationOpen(false);
    clearRemoteTarget();
    setPluginsOpen(false);
    closeSidebar();
    return false;
  }, [bridge.session?.cwd, bridge.disabledPlugins, plugins, panel.openContent, closeSidebar]);
  const openChatFile = useCallback((path: string) => {
    openWorkspaceFile(path);
  }, [openWorkspaceFile]);
  const previewApi = bridge.session ? desktopWebPreview() : undefined;
  const openChatLink = useCallback((url: string) => {
    if (!previewApi) return;
    const tabId = panel.openContent(WEB_PREVIEW_KIND, randomUUID(), WEB_PREVIEW_LABEL[locale], undefined, WEB_PREVIEW_ID);
    void webPreviewModel(previewApi, panel.resourceFor(tabId)).open(url);
    setCoordinationOpen(false);
    closeSidebar();
  }, [previewApi, panel.openContent, panel.resourceFor, locale, closeSidebar]);
  useEffect(() => {
    const fullscreen = showCoordination
      ? layout.viewportWidth < 767
      : layout.viewportWidth < 767 || panel.snapshot.state.mode === "fullscreen";
    const pluginRightbarShown = panel.shown && !pluginsOpen && !subagent && !resolvedRemoteTarget && !showCoordination;
    const shown = showCoordination || pluginRightbarShown;
    setLayout(previous => ({
      ...previous,
      rightbarShown: shown,
      rightbarTrack: shown,
      rightbarFullscreen: fullscreen,
      rightbarFocus: previous.rightbarFocus && pluginRightbarShown && !fullscreen,
      sidebarDrawerOpen: previous.sidebarDrawerOpen && (previous.viewportWidth < SIDEBAR_AUTO_COLLAPSE || (shown && fullscreen)),
    }));
  }, [panel.shown, panel.snapshot.state.mode, layout.viewportWidth, pluginsOpen, !!subagent, !!resolvedRemoteTarget, showCoordination]);
  useEffect(() => { setLayout(previous => previous.rightbarFocus ? { ...previous, rightbarFocus: false } : previous); }, [bridge.session?.sessionId]);
  useEffect(() => {
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let idleId: number | undefined;
    // Defer speculative Markdown chunk warmup past initial boot fetches so blank
    // sessions do not stall startup; non-empty sessions still load it on demand via Suspense.
    const timer = window.setTimeout(() => {
      if (typeof idleWindow.requestIdleCallback === "function") {
        idleId = idleWindow.requestIdleCallback(() => { void loadMarkdownText(); }, { timeout: 2_000 });
      } else {
        void loadMarkdownText();
      }
    }, 1_500);
    return () => {
      window.clearTimeout(timer);
      if (idleId !== undefined) idleWindow.cancelIdleCallback?.(idleId);
    };
  }, []);
  // The floating composer stands in for the conversation whenever the workspace covers it.
  const [floatingHost, setFloatingHost] = useState<HTMLDivElement | null>(null);
  const [floatingPanel, setFloatingPanel] = useState<HTMLElement | null>(null);
  const floatingEligible = layout.rightbarShown && !showCoordination && (layout.rightbarFocus || layout.rightbarFullscreen) && !pluginsOpen && !subagent && !resolvedRemoteTarget && !settingsOpen && bridge.session !== null;
  useLayoutEffect(() => {
    setFloatingPanel(floatingEligible ? document.querySelector<HTMLElement>("[data-sidebar-right-session]") : null);
  }, [floatingEligible, bridge.session?.sessionId]);
  const activeTabId = getPane(panel.snapshot.state, panel.snapshot.state.activePaneId).activeTabId;
  const activeTab = activeTabId ? getTab(panel.snapshot.state, activeTabId) : undefined;
  const floatingContext = useMemo(() => {
    if (!activeTab || activeTab.kind === "guide" || !activeTab.title) return null;
    const owner = panel.owners.get(activeTab.id);
    const report = panel.contexts.get(activeTab.id);
    return { title: activeTab.title, kind: activeTab.kind, contentId: activeTab.contentId, ...(owner ? { plugin: owner } : {}), ...report };
  }, [activeTab, panel.owners, panel.contexts, panel.contextVersion]);
  const showConversation = useCallback(() => {
    if (layout.viewportWidth < 767) { panel.controller.setExpanded(false); return; }
    setLayout(previous => ({ ...previous, rightbarFocus: false }));
    if (panel.controller.getSnapshot().state.mode === "fullscreen") panel.controller.setMode("push");
  }, [layout.viewportWidth, panel.controller]);
  const dockedComposer = Boolean(previewApi) && dockPaneIds(panel.snapshot.state).some(paneId => {
    const id = getPane(panel.snapshot.state, paneId).activeTabId;
    return Boolean(id && getTab(panel.snapshot.state, id).kind === WEB_PREVIEW_KIND);
  });
  const floating: FloatingTarget | null = floatingEligible && floatingHost && floatingPanel
    ? { host: floatingHost, panel: floatingPanel, context: floatingContext, docked: dockedComposer, onShowConversation: showConversation }
    : null;
  const markdownLabels = useMarkdownLabels();
  const renderMarkdown = useCallback((text: string, pathImages?: { resolve(value: string): string | undefined }) => (
    <MarkdownDelegateProvider codePreview={CODE_PREVIEW_CONFIG}>
      <LazyMarkdownText text={text} pathImages={pathImages} labels={markdownLabels} />
    </MarkdownDelegateProvider>
  ), [markdownLabels]);
  const send: typeof bridge.send = async (...args) => {
    const sessionId = bridge.session?.sessionId;
    setPreSendError("");
    try {
      if (sessionId) {
        await hostedFrames.flush(sessionId);
        for (const plugin of plugins) await plugin.definition.workbench?.beforeSend?.(sessionId);
      }
      if (sessionId !== activeSendSession.current) throw new Error(t("会话已切换，请在原会话重试", "Session changed. Retry in the original conversation."));
    } catch (error) { setPreSendError(error instanceof Error ? error.message : String(error)); throw error; }
    return bridge.send(...args);
  };
  const invokeWorkbenchCommand = async (pluginId: string, args: string) => {
    const session = bridge.session;
    if (!session) throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
    const target = plugins.find((plugin) => plugin.id === pluginId);
    const workbench = target?.definition.workbench;
    const entry = workbench?.entry;
    if (!target || !workbench || !entry) throw new Error(t("该侧边工具当前不可用", "This side tool is currently unavailable"));
    if (entry.requiresWorkspace !== false && !session.cwd) throw new Error(t("请先选择工作区", "Select a workspace first"));
    const host = {
      sessionId: session.sessionId,
      cwd: session.cwd,
      locale,
      open: (kind: string, contentId: string, title: string) => {
        const opened = panel.openContent(kind, contentId, title, undefined, target.id);
        setCoordinationOpen(false);
        setPluginsOpen(false);
        closeSidebar();
        return opened;
      },
      openWorkspaceFile,
      findTab: (kind: string) => {
        const state = panel.controller.getSnapshot().state;
        const activePane = getPane(state, state.activePaneId);
        if (activePane.activeTabId) {
          const active = state.tabs[activePane.activeTabId];
          if (active?.kind === kind) return { tabId: active.id, contentId: active.contentId };
        }
        const match = Object.values(state.tabs).filter((item) => item.kind === kind).at(-1);
        return match ? { tabId: match.id, contentId: match.contentId } : null;
      },
      sendMessage: (text: string) => send(text, [], session.idle ? undefined : "followUp"),
      resourceFor: panel.resourceFor,
    };
    if (workbench.onCommand) {
      await workbench.onCommand(args, host);
      return;
    }
    const title = commandText(entry.panelTitle ?? entry.label, locale) ?? entry.kind;
    host.open(entry.kind, entry.multiple ? randomUUID() : "workspace", title);
  };
  const pluginProps = {
    session: bridge.session,
    locale,
    openPanel,
    closePanel,
    panelId,
    invokePluginAction: bridge.invokePluginAction,
    resolvePluginInteraction: bridge.resolvePluginInteraction,
    sendMessage: (text: string) => send(text, []),
    renderMarkdown,
  };
  const fillComposer = (text: string) => {
    const sessionId = bridge.session?.sessionId;
    if (!sessionId || bridge.connection !== "connected" || pluginsOpen || settingsOpen || subagent || resolvedRemoteTarget) throw new Error(t("当前输入框不可用", "The composer is unavailable"));
    setComposerFill({ sessionId, text, id: ++composerFillSequence.current });
  };
  const hostedStarterCards = useMemo(
    () => [...hosted.cardsById.values()].filter((card) => Boolean(card.starter)).slice(0, 4),
    [hosted.cardsById],
  );
  const fillStarterPrompt = useCallback((sessionId: string, text: string) => {
    if (activeSendSession.current !== sessionId || bridge.connection !== "connected") return;
    setComposerFill({ sessionId, text, id: ++composerFillSequence.current });
  }, [bridge.connection]);
  const attachSelectionRef = useCallback(async (
    pluginId: string,
    panelKind: string,
    contentId: string,
    input: SelectionReferenceInput,
    options?: AttachSelectionRefOptions,
  ): Promise<SelectionReference> => {
    const sessionId = bridge.session?.sessionId;
    if (!sessionId || bridge.connection !== "connected" || pluginsOpen || settingsOpen || subagent || resolvedRemoteTarget) {
      throw new Error(t("当前输入框不可用", "The composer is unavailable"));
    }
    const ref = await bridge.prepareSelectionRef(pluginId, panelKind, contentId, input);
    if (activeSendSession.current !== sessionId) {
      throw Object.assign(new Error(t("会话已切换，请在原会话重试", "Session changed. Retry in the original conversation.")), { code: "session_mismatch", status: 409 });
    }
    setComposerSelectionAttach({
      id: ++composerFillSequence.current,
      sessionId,
      ref,
      ...(options?.draftText ? { draftText: options.draftText } : {}),
    });
    return ref;
  }, [bridge.session?.sessionId, bridge.connection, bridge.prepareSelectionRef, pluginsOpen, settingsOpen, subagent, resolvedRemoteTarget]);
  const restoreSelectionRef = useCallback(async (ref: SelectionReference): Promise<SelectionRestoreResult> => {
    const sessionId = bridge.session?.sessionId;
    const fail = (code: SelectionReferenceErrorCode, fallback?: string): SelectionRestoreResult => {
      const message = localizeSelectionRefError(code, fallback, locale);
      showToast({ key: "selection-ref-restore", tone: "error", message });
      return { ok: false, code, message };
    };
    if (!sessionId || bridge.connection !== "connected" || ref.sessionId !== sessionId) {
      return fail("session_mismatch");
    }
    let verified: SelectionRefVerifyResult;
    try {
      verified = await bridge.verifySelectionRef(ref);
    } catch (cause) {
      return fail("restore_failed", cause instanceof Error ? cause.message : String(cause));
    }
    if (!verified.ok) {
      return fail(verified.code ?? "restore_failed", verified.message);
    }
    if (activeSendSession.current !== sessionId) {
      return fail("session_mismatch");
    }
    const owner = plugins.find(plugin => plugin.id === ref.pluginId);
    const hasPanel = owner?.definition.workbench?.panels.some(item => item.kind === ref.panelKind);
    if (!owner || !hasPanel) {
      return fail("plugin_unavailable");
    }
    panel.openContent(ref.panelKind, ref.contentId, ref.resourceLabel || ref.pluginName || ref.pluginId, undefined, ref.pluginId);
    setCoordinationOpen(false);
    setPluginsOpen(false);
    closeSidebar();
    const restored = await hostedFrames.restoreSelection(sessionId, ref);
    if (!restored.ok) {
      return fail(restored.code ?? "restore_failed", restored.message);
    }
    return { ok: true };
  }, [bridge.session?.sessionId, bridge.connection, bridge.verifySelectionRef, locale, plugins, panel.openContent, closeSidebar]);
  const handleApproveRemoteSession = useCallback(async (input: PeerSessionApproveInput) => {
    await bridge.approvePeerSession(input);
    void bridge.refreshFleet({ force: true }).catch(() => {});
  }, [bridge.approvePeerSession, bridge.refreshFleet]);
  const handleAbortDelegation = useCallback(async (input: { peerId: string; sessionId: string }) => {
    await bridge.abortPeerSession(input);
    void bridge.refreshFleet({ force: true }).catch(() => {});
  }, [bridge.abortPeerSession, bridge.refreshFleet]);
  const handleCancelPeerJob = useCallback(async (jobId: string) => {
    await bridge.cancelPeerJob(jobId);
    void bridge.refreshFleet({ force: true }).catch(() => {});
  }, [bridge.cancelPeerJob, bridge.refreshFleet]);
  const handleMaterializePeerJob = useCallback(async (jobId: string, path?: string) => {
    const updated = await bridge.materializePeerJob(jobId, path);
    void bridge.refreshFleet({ force: true }).catch(() => {});
    const entry = path ? updated.materialization?.[path] : undefined;
    showToast({
      key: `peer-job-materialize:${jobId}`,
      tone: "info",
      message: entry?.conflictRenamed && entry.localPath
        ? t(`远端产物已校验并安全重命名为 ${entry.localPath}`, `Remote output verified and saved as ${entry.localPath}`)
        : t("远端产物已校验并物化到本地", "Remote output verified and materialized locally"),
    });
  }, [bridge.materializePeerJob, bridge.refreshFleet]);
  const handleRemoteOpenPeerAsset = useCallback(async (input: { peerId: string; path: string; pluginHint?: string }) => {
    const res = await bridge.remoteOpenPeerAsset({
      peerId: input.peerId,
      path: input.path,
      ...(input.pluginHint ? { pluginHint: input.pluginHint } : {}),
      ...(bridge.session?.sessionId ? { sessionId: bridge.session.sessionId } : {}),
    });
    if (!res?.url) {
      throw new Error(t("未返回远端打开地址", "Remote open did not return a URL"));
    }
    const parsed = new URL(res.url, window.location.href);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(t("无效的远端打开地址", "Invalid remote open URL"));
    }
    window.open(parsed.href, "_blank", "noopener,noreferrer");
  }, [bridge.remoteOpenPeerAsset, bridge.session?.sessionId]);
  const handleSummarizeDelegation = useCallback((record: PeerDelegationRecord) => {
    const sessionId = bridge.session?.sessionId;
    if (!sessionId || bridge.connection !== "connected") {
      showToast({
        key: "delegation-summarize",
        tone: "error",
        message: t("当前输入框不可用", "The composer is unavailable"),
      });
      return;
    }
    void bridge.markDelegationRead({ peerId: record.peerId, sessionId: record.sessionId })
      .then(() => bridge.refreshFleet({ force: true }))
      .catch(() => {});
    setCoordinationOpen(false);
    setPluginsOpen(false);
    setSettingsOpen(false);
    if (subagentId) showSubagent(null);
    clearRemoteTarget();
    setComposerFill({
      sessionId,
      text: formatDelegationHandbackPrompt(record, locale),
      id: ++composerFillSequence.current,
    });
  }, [bridge.markDelegationRead, bridge.refreshFleet, bridge.session?.sessionId, bridge.connection, locale, subagentId, clearRemoteTarget]);
  const peerDelegateApproval = useMemo(
    () => bridge.session?.interactions
      ?.map((request) => parsePeerDelegateApproval(request))
      .find((entry): entry is NonNullable<typeof entry> => entry !== null) ?? null,
    [bridge.session?.interactions],
  );
  const hasPluginInteraction = Boolean(
    bridge.session?.interactions?.some((request) =>
      plugins.some((plugin) =>
        plugin.id === request.pluginId
        && plugin.definition.interactions?.some((item) => item.kind === request.kind),
      ),
    ),
  );
  const composerInteraction = peerDelegateApproval
    ? (
      <PeerDelegateApproval
        key={peerDelegateApproval.requestId}
        approval={peerDelegateApproval}
        locale={locale}
        decide={(value) => bridge.resolvePluginInteraction(BUILTIN_IDS.peers, peerDelegateApproval.requestId, value)}
      />
    )
    : hasPluginInteraction
      ? <PluginInteraction plugins={plugins} props={pluginProps} />
      : undefined;
  hostedCallbacks.current = { openPanel, sendMessage: pluginProps.sendMessage, abort: bridge.stop };
  const renderPluginSlot = (slot: WebSlotName, turn?: TurnReference) => <PluginSlot plugins={plugins} slot={slot} props={{ ...pluginProps, turn }} />;
  const useStore = <T,>(select: (state: { layoutInfo: LayoutInfo }) => T): T => select({ layoutInfo: layout });
  const usePanelInfo = <T,>(select: (state: PanelInfo) => T): T => select({ activePanelId: pluginsOpen ? "plugins" : null });
  const usePanels = <T,>(select: (value: readonly SidebarPanelMetadata[]) => T): T => select([{ id: "plugins", label: t("插件", "Plugins") }]);
  const renderSidebarSlot = (key: string, owner: any, options?: { fallback?: React.ReactNode }) => {
    if (key === "sidebar.brand.mark") return <PiLogo size={24} />;
    if (key === "sidebar.brand.name") return <span>pi-webapp</span>;
    if (key === "sidebar.footer.action") return <>
      <PiUpdateShortcut wide={owner.wide} hideError={settingsOpen} getUpdate={bridge.getUpdate} getRunningVersion={bridge.getRunningVersion} setUpdateChannel={bridge.setUpdateChannel} cancelUpdate={bridge.cancelUpdate} update={bridge.update} />
      {pluginSidebarFooterItems.map(({ pluginId, instanceId, item }) => {
        const Component = item.component;
        return <PluginBoundary key={`${instanceId ?? pluginId}/${item.id}`} id={pluginId}><Component wide={owner.wide} locale={locale} invokePluginAction={bridge.invokePluginAction} openSettings={openSettings} /></PluginBoundary>;
      })}
    </>;
    if (key === "sidebar.panellist") {
      const hostedUpdateCount = [...hosted.cardsById.values()].filter(
        card => card.installed && Boolean(card.pendingVersion || (card.availableVersion && card.availableVersion !== card.version)),
      ).length;
      if (hostedUpdateCount <= 0) return <IconExtensionOutlineMedium size={owner.size} />;
      return <span style={{ position: "relative", display: "inline-flex", alignItems: "center", justifyContent: "center" }} title={t(`有 ${hostedUpdateCount} 个插件可更新`, `${hostedUpdateCount} plugin update(s) available`)}>
        <IconExtensionOutlineMedium size={owner.size} />
        <span data-plugin-updates-dot={hostedUpdateCount} aria-label={t(`有 ${hostedUpdateCount} 个插件可更新`, `${hostedUpdateCount} plugin update(s) available`)} style={{ position: "absolute", top: -1, right: -1, width: 6, height: 6, borderRadius: 999, background: "var(--dsw-alias-state-business-primary)" }} />
      </span>;
    }
    if (key === "sidebar.settings") return <div className={`pi-settings-trigger-row pi-settings-trigger-split ${owner.wide ? "" : "pi-settings-trigger-rail"}`}>{!owner.wide && <PiHelpMenu wide={false} />}<button className="pi-settings-sidebar" data-wide={owner.wide} type="button" aria-label={t("Pi 设置", "Pi Settings")} aria-haspopup="dialog" aria-expanded={settingsOpen} onClick={() => openSettings()}>{owner.wide ? <IconSettingsOutline16 size={16} /> : <IconSettingsOutline14 size={18} />}{owner.wide && <span>{t("Pi 设置", "Pi Settings")}</span>}</button>{owner.wide && <PiHelpMenu wide />}</div>;
    if (key === "sidebar.rail.machines") return <RailMachineStrip
      fleet={bridge.fleet}
      activeRemoteTarget={resolvedRemoteTarget}
      onSelectLocal={() => { clearRemoteTarget(); closeSidebar(); }}
      onSelectRemoteMachine={selectRemoteMachine}
    />;
    if (key === "sidebar.workspaces") return <UnifiedFleetSidebar
      wide={owner.wide}
      fleet={bridge.fleet}
      activeRemoteTarget={resolvedRemoteTarget}
      onSelectLocal={() => { clearRemoteTarget(); closeSidebar(); }}
      onSelectRemoteMachine={selectRemoteMachine}
      onSelectRemoteSession={selectRemoteSession}
      onNewRemoteSession={newRemoteSession}
      onOpenRemoteInBrowser={openRemoteInBrowser}
      onOpenCoordination={multiMachineChrome ? () => setCoordinationOpen(true) : undefined}
      localWorkspaceBrowser={<PiWorkspaceBrowser
      wide={owner.wide}
      expandSidebar={owner.expandSidebar}
      session={bridge.session}
      selectedSubagentId={resolvedRemoteTarget ? null : (subagent?.id ?? null)}
      workspaces={bridge.workspaces}
      navigationBusy={navigationBusy}
      connected={bridge.connection === "connected" && bridge.session !== null}
      onAdd={(path, create) => navigate(() => bridge.addWorkspace(path, create))}
      onQuickChat={() => navigate(() => bridge.newQuickChat())}
      directoryPickerKind={bridge.directoryPickerKind}
      pickDirectory={bridge.pickDirectory}
      listDirectory={bridge.listDirectory}
      createDirectory={bridge.createDirectory}
      onRemove={(id) => navigate(() => bridge.removeWorkspace(id))}
      onSelectSession={selectSession}
      onNewSession={(id) => navigate(() => bridge.newSessionInWorkspace(id))}
      onRenameSession={(workspaceId, id, path, name) => bridge.renameSession(workspaceId, id, path, name)}
      onDeleteSession={(workspaceId, id, path) => navigate(() => bridge.deleteSession(workspaceId, id, path))}
    />}
    />;
    return options?.fallback ?? null;
  };
  const activeRemoteMachine = resolvedRemoteTarget
    ? bridge.fleet.machines.find((machine) => machine.nodeId === resolvedRemoteTarget.peerId)
    : undefined;
  const activeRemoteNewSessionWorkspaceId = resolvedRemoteTarget
    ? resolveRemoteNewSessionWorkspaceId(activeRemoteMachine, resolvedRemoteTarget.workspaceId)
    : null;
  const renderSlot = (key: string, owner: any) => {
    if (key === "sidebar") return <SidebarRoot
      collapsed={owner.collapsed}
      width={owner.width}
      hideToggle={owner.hideToggle}
      startSession={() => {
        if (resolvedRemoteTarget) {
          if (activeRemoteMachine && activeRemoteNewSessionWorkspaceId) {
            newRemoteSession(activeRemoteMachine.nodeId, activeRemoteNewSessionWorkspaceId);
          }
          return;
        }
        void navigate(bridge.newSession).catch(() => {});
      }}
      sessionBusy={resolvedRemoteTarget
        ? !activeRemoteNewSessionWorkspaceId
        : (navigationBusy || bridge.connection !== "connected" || bridge.session === null)}
      toggleSidebar={actions.toggleSidebar}
      selectPanel={() => { clearRemoteTarget(); openPlugins("installed"); closeSidebar(); }}
      usePanels={usePanels}
      usePanelInfo={usePanelInfo}
      t={(name: string) => labels[name] ?? name}
      renderSlot={renderSidebarSlot}
    />;
    if (key === "main") return <>{!embeddedConfig && <DesktopBackendBanner onOpenSettings={() => openSettings("general")} />}<div hidden={pluginsOpen || !!subagent || !!resolvedRemoteTarget} style={{ flex: 1, minHeight: 0, height: "100%" }}><MarkdownDelegateProvider openFile={openChatFile} openExternalLink={embeddedConfig ? postExternalUrl : (previewApi ? openChatLink : undefined)} codePreview={CODE_PREVIEW_CONFIG}><PiConversation floating={floating} composerFill={composerFill} composerSelectionAttach={composerSelectionAttach} projectPicker={projectPicker} rightbarControl={<PluginPanelExpand panel={panel} locale={locale} />} session={bridge.session} fleet={embeddedConfig ? undefined : bridge.fleet} streaming={bridge.streaming} connection={bridge.connection} error={preSendError || bridge.error} onDismissError={() => { setPreSendError(""); bridge.clearError(); }} onSend={send} onRestoreSelectionRef={restoreSelectionRef} onUpdateQueuedPrompt={bridge.updateQueuedPrompt} onLoadImage={bridge.loadMessageImage} onUpload={bridge.upload} onDiscardAttachment={bridge.discardAttachment} onStop={bridge.stop} onResume={bridge.resume} onCompact={bridge.compact} onGetTree={bridge.getSessionTree} onNavigateTree={bridge.navigateTree} onAbortTreeSummary={bridge.abortTreeSummary} onSetEntryLabel={bridge.setEntryLabel} onNewSession={() => navigate(bridge.newSession)} commands={bridge.commands} models={bridge.models} modelsStatus={bridge.modelsStatus} heroStarters={<HeroStarters cards={hostedStarterCards} locale={locale} sessionId={bridge.session?.sessionId} sessionIdle={Boolean(bridge.session?.idle)} noModels={needsModelSetup} catalogOffline={hosted.catalogOffline} onConfigureModels={() => openSettings("models")} onFillComposer={fillStarterPrompt} />} onConfigureModels={() => openSettings("models")} onSetModel={bridge.setModel} onSetThinkingLevel={bridge.setThinkingLevel} composerInteraction={composerInteraction} renderToolView={(call, result, running) => call.toolName === "peer_delegate" ? <PeerDelegateToolCard call={call} result={result} running={running} fleet={bridge.fleet} locale={locale} onSummarizeToChat={handleSummarizeDelegation} onOpenRemoteSession={selectRemoteSession} /> : <PluginToolView plugins={plugins} props={pluginProps} call={call} result={result} running={running} />} renderPluginSlot={renderPluginSlot} renderCallAction={callId => bridge.workspaces.sessions.filter(row => row.subagent?.parentSessionId === bridge.session?.sessionId && row.subagent?.dispatchCallId === callId).map(row => <button key={row.id} type="button" disabled={navigationBusy} className="pi-subagent-back" onClick={() => { void selectSession(row.workspaceId, row.id, row.path).catch(() => {}); }}>{t("查看子任务", "View subtask")} · {subagentTitle(row)}</button>)} plugins={conversationPlugins} onPluginAction={bridge.invokePluginAction} onWorkbenchCommand={invokeWorkbenchCommand} /></MarkdownDelegateProvider></div>{subagent && !pluginsOpen && !resolvedRemoteTarget && <MarkdownDelegateProvider openExternalLink={embeddedConfig ? postExternalUrl : undefined} codePreview={CODE_PREVIEW_CONFIG}><PiSubagentHistory key={subagent.id} row={subagent} parent={subagentParent} cwd={bridge.workspaces.items.find(item => item.id === subagent.workspaceId)?.path ?? ""} messages={history?.id === subagent.id ? history.messages : null} error={historyError === subagent.id} retry={() => setHistoryAttempt(value => value + 1)} onBack={() => backToParent(subagentParent)} /></MarkdownDelegateProvider>}{pluginsOpen && !resolvedRemoteTarget && <PluginManagementPage recovery={hosted.recovery} initialTab={pluginsTab} initialHostedCards={!hosted.catalogOffline && hosted.cardsById.size > 0 ? [...hosted.cardsById.values()] : undefined} getPluginManagement={bridge.getPluginManagement} togglePlugin={bridge.togglePlugin} generation={bridge.pluginGeneration} hostedGeneration={bridge.hostedPluginGeneration} onOpenPlugin={(pluginId) => {
      setPluginsOpen(false);
      clearRemoteTarget();
      setCoordinationOpen(false);
      closeSidebar();
      const loaded = plugins.find(plugin => plugin.id === pluginId);
      const entry = loaded?.definition.workbench?.entry;
      if (loaded && entry) {
        const title = commandText(entry.panelTitle ?? entry.label, locale) ?? entry.kind;
        panel.openContent(entry.kind, entry.multiple ? randomUUID() : "workspace", title, undefined, loaded.id);
        return;
      }
      const card = hosted.cardsById.get(pluginId);
      const hostedEntry = card?.contribution?.entry;
      if (card && hostedEntry) {
        const label = typeof hostedEntry.label === "string" ? hostedEntry.label : hostedEntry.label[locale];
        panel.openContent(`hosted:${card.pluginId}:${hostedEntry.kind}`, hostedEntry.multiple ? randomUUID() : "workspace", label, undefined, card.pluginId);
        return;
      }
      panel.expand();
    }} />}{!embeddedConfig && <RemoteStageHost activeTarget={resolvedRemoteTarget} fleet={bridge.fleet} openPeerStage={bridge.openPeerStage} onBackToLocal={clearRemoteTarget} onStageStateChange={handleRemoteStageStateChange} />}</>;
    // Management hides the dock, but must not destroy a live iframe before its flush barrier.
    // Keeping realms mounted also preserves native undo while an update is pending.
    if (key === "rightbar") {
      const hasPluginTabs = Object.keys(panel.snapshot.state.tabs).length > 0;
      if (!hasPluginTabs && !showCoordination) return null;
      return <>
        {hasPluginTabs && <div hidden={pluginsOpen || !!subagent || !!resolvedRemoteTarget || showCoordination} style={{ height: "100%" }}><PluginPanel key={bridge.session?.sessionId} panel={panel} cwd={bridge.session?.cwd} width={owner.width} narrow={layout.viewportWidth < 767} focus={layout.rightbarFocus} onExitFocus={() => setLayout(previous => ({ ...previous, rightbarFocus: false }))} plugins={plugins} props={pluginProps} fillComposer={fillComposer} attachSelectionRef={attachSelectionRef} hostedCards={hosted.cardsById} openWorkspaceFile={openWorkspaceFile} matchingFileHandlers={matchingFileHandlers} onOpenDiscoverPlugins={() => { clearRemoteTarget(); openPlugins("discover"); closeSidebar(); }} /></div>}
        {showCoordination && <CoordinationPanel
          fleet={bridge.fleet}
          locale={locale}
          width={owner.width}
          narrow={layout.viewportWidth < 767}
          onClose={() => setCoordinationOpen(false)}
          onApprove={handleApproveRemoteSession}
          onAbortDelegation={handleAbortDelegation}
          onSummarizeDelegation={handleSummarizeDelegation}
          onOpenRemoteSession={(target) => {
            setCoordinationOpen(false);
            selectRemoteSession(target);
          }}
          onOpenRemoteMachine={(peerId) => {
            setCoordinationOpen(false);
            selectRemoteMachine(peerId);
          }}
          onCancelJob={handleCancelPeerJob}
          onMaterializeJob={handleMaterializePeerJob}
          onRemoteOpenAsset={handleRemoteOpenPeerAsset}
          onRefreshFleet={bridge.refreshFleet}
        />}
      </>;
    }
    return null;
  };
  const standaloneDesktopOverlay = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("desktopOverlay") === "1";
  useEffect(() => {
    if (!standaloneDesktopOverlay) return;
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
  }, [standaloneDesktopOverlay]);
  if (standaloneDesktopOverlay) {
    return <div data-desktop-overlay-root="" style={{ position: "fixed", inset: 0, background: "transparent" }}>{hosted.controllers}{hosted.overlays}</div>;
  }
  return <AppUpdateProvider actions={bridge} enabled={bridge.connection === "connected"}>{hosted.controllers}{hosted.overlays}<ToastViewport closeLabel={t("关闭", "Dismiss")} detailLabel={t("诊断信息", "Diagnostics")} /><ExecuteApprovalPrompt approvals={hosted.approvals} locale={locale} decide={hosted.decide} />{/* Floating composer layer: above the focused/fullscreen dock (40), below dock floats (60), menus and toasts. */}<div ref={setFloatingHost} data-floating-host="" inert={layout.sidebarDrawerOpen} style={{ position: "fixed", inset: 0, zIndex: 50, pointerEvents: "none" }} /><AppFrame
    useStore={useStore}
    usePanelInfo={usePanelInfo}
    actions={actions}
    renderSlot={renderSlot}
    t={(name: string) => labels[name] ?? name}
    embedded={Boolean(embeddedConfig)}
  />{settingsOpen && <PiSettings onBack={closeSettings} setupMode={needsModelSetup} currentModel={bridge.session?.model ?? null} onSetModel={bridge.setModel} initialSection={settingsSection} pluginSections={pluginSettingsSections} invokePluginAction={bridge.invokePluginAction} getConfig={bridge.getConfig} updateConfig={bridge.updateConfig} getUpdate={bridge.getUpdate} getRunningVersion={bridge.getRunningVersion} setUpdateChannel={bridge.setUpdateChannel} cancelUpdate={bridge.cancelUpdate} update={bridge.update} getProviders={bridge.getProviders} getProviderModels={bridge.getProviderModels} updateProviderModel={bridge.updateProviderModel} logoutProvider={bridge.logoutProvider} addCustomProvider={bridge.addCustomProvider} startProviderLogin={bridge.startProviderLogin} getProviderLogin={bridge.getProviderLogin} getActiveProviderLogin={bridge.getActiveProviderLogin} respondProviderLogin={bridge.respondProviderLogin} cancelProviderLogin={bridge.cancelProviderLogin} refreshModels={bridge.refreshModels} />}</AppUpdateProvider>;
}
