import type { DockMode, LayoutState, TabId } from "#ui/shared/dockkit/contract/types.ts";
import type { DockController } from "#ui/shared/dockkit/engine/controller.ts";
import { dockPaneIds, getPane } from "#ui/shared/dockkit/engine/tree.ts";

const KEY_PREFIX = "pi-webapp:panel-tabs:v1:";
const INDEX_KEY = `${KEY_PREFIX}index`;
const MAX_SESSIONS = 30;
const MAX_PANES = 2;
const MAX_TABS_PER_PANE = 16;

export interface PersistedTab {
  kind: string;
  contentId: string;
  title: string;
  pluginId?: string;
}

export interface PersistedPane {
  tabs: PersistedTab[];
  activeIndex: number;
}

export interface PersistedPanelLayout {
  v: 1;
  expanded: boolean;
  mode: DockMode;
  panes: PersistedPane[];
  activePaneIndex: number;
  updatedAt: number;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/** Extract the plugin id from a generic hosted panel kind (`hosted:<pluginId>:<panelKind>`). */
export function hostedPluginIdFromKind(kind: string): string | undefined {
  if (!kind.startsWith("hosted:")) return undefined;
  const lastColon = kind.lastIndexOf(":");
  if (lastColon <= "hosted:".length) return undefined;
  const pluginId = kind.slice("hosted:".length, lastColon);
  return pluginId || undefined;
}

export function serializePanelLayout(state: LayoutState, owners: ReadonlyMap<string, string>): PersistedPanelLayout | null {
  const paneIds = dockPaneIds(state).slice(0, MAX_PANES);
  const panes: PersistedPane[] = [];
  let activePaneIndex = 0;

  for (const paneId of paneIds) {
    const pane = getPane(state, paneId);
    const tabs: PersistedTab[] = [];
    let activeIndex = 0;
    for (const tabId of pane.tabs) {
      const tab = state.tabs[tabId];
      if (!tab || tab.kind === "guide" || !tab.kind || !tab.contentId) continue;
      if (tabs.length >= MAX_TABS_PER_PANE) break;
      if (tabId === pane.activeTabId) activeIndex = tabs.length;
      const pluginId = owners.get(tabId) ?? hostedPluginIdFromKind(tab.kind);
      tabs.push({
        kind: tab.kind,
        contentId: tab.contentId,
        title: tab.title || tab.contentId,
        ...(pluginId ? { pluginId } : {}),
      });
    }
    if (tabs.length > 0) {
      if (paneId === state.activePaneId) activePaneIndex = panes.length;
      panes.push({ tabs, activeIndex });
    }
  }

  if (panes.length === 0) return null;
  return {
    v: 1,
    expanded: state.expanded,
    mode: state.mode === "fullscreen" ? "fullscreen" : "push",
    panes,
    activePaneIndex,
    updatedAt: Date.now(),
  };
}

function updateIndex(sessionId: string, keep: boolean, storage: StorageLike): void {
  let list: string[] = [];
  try {
    const raw = storage.getItem(INDEX_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
    }
  } catch {
    list = [];
  }
  const filtered = list.filter(item => item !== sessionId);
  if (keep) filtered.push(sessionId);
  while (filtered.length > MAX_SESSIONS) {
    const evicted = filtered.shift();
    if (evicted) storage.removeItem(`${KEY_PREFIX}${evicted}`);
  }
  storage.setItem(INDEX_KEY, JSON.stringify(filtered));
}

export function savePanelLayout(
  sessionId: string,
  state: LayoutState,
  owners: ReadonlyMap<string, string>,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!sessionId || !storage) return;
  try {
    const serialized = serializePanelLayout(state, owners);
    const key = `${KEY_PREFIX}${sessionId}`;
    if (!serialized) {
      storage.removeItem(key);
      updateIndex(sessionId, false, storage);
      return;
    }
    storage.setItem(key, JSON.stringify(serialized));
    updateIndex(sessionId, true, storage);
  } catch {
    // Ignore storage quota / private-browsing failures.
  }
}

export function loadPanelLayout(
  sessionId: string,
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): PersistedPanelLayout | null {
  if (!sessionId || !storage) return null;
  try {
    const raw = storage.getItem(`${KEY_PREFIX}${sessionId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec.v !== 1 || typeof rec.expanded !== "boolean" || !Array.isArray(rec.panes)) return null;
    const mode: DockMode = rec.mode === "fullscreen" ? "fullscreen" : "push";
    const panes: PersistedPane[] = [];
    for (const rawPane of rec.panes.slice(0, MAX_PANES)) {
      if (!rawPane || typeof rawPane !== "object" || Array.isArray(rawPane)) continue;
      const paneRec = rawPane as Record<string, unknown>;
      if (!Array.isArray(paneRec.tabs)) continue;
      const tabs: PersistedTab[] = [];
      for (const rawTab of paneRec.tabs.slice(0, MAX_TABS_PER_PANE)) {
        if (!rawTab || typeof rawTab !== "object" || Array.isArray(rawTab)) continue;
        const tabRec = rawTab as Record<string, unknown>;
        if (typeof tabRec.kind !== "string" || !tabRec.kind || tabRec.kind === "guide") continue;
        if (typeof tabRec.contentId !== "string" || !tabRec.contentId) continue;
        if (typeof tabRec.title !== "string") continue;
        const pluginId = typeof tabRec.pluginId === "string" && tabRec.pluginId
          ? tabRec.pluginId
          : hostedPluginIdFromKind(tabRec.kind);
        tabs.push({
          kind: tabRec.kind,
          contentId: tabRec.contentId,
          title: tabRec.title || tabRec.contentId,
          ...(pluginId ? { pluginId } : {}),
        });
      }
      if (tabs.length > 0) {
        const idx = typeof paneRec.activeIndex === "number" && Number.isSafeInteger(paneRec.activeIndex)
          ? Math.max(0, Math.min(tabs.length - 1, paneRec.activeIndex))
          : 0;
        panes.push({ tabs, activeIndex: idx });
      }
    }
    if (panes.length === 0) return null;
    const activePaneIndex = typeof rec.activePaneIndex === "number" && Number.isSafeInteger(rec.activePaneIndex)
      ? Math.max(0, Math.min(panes.length - 1, rec.activePaneIndex))
      : 0;
    return {
      v: 1,
      expanded: rec.expanded,
      mode,
      panes,
      activePaneIndex,
      updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Replay a persisted layout into a fresh DockController, skipping disabled plugins. */
export function restorePanelLayout(
  controller: DockController,
  owners: Map<string, string>,
  layout: PersistedPanelLayout,
  disabledPlugins: readonly string[] = [],
): boolean {
  const filteredPanes = layout.panes
    .map(pane => {
      const kept: PersistedTab[] = [];
      let nextActive = 0;
      for (let i = 0; i < pane.tabs.length; i++) {
        const tab = pane.tabs[i]!;
        const owner = tab.pluginId ?? hostedPluginIdFromKind(tab.kind);
        if (owner && disabledPlugins.includes(owner)) continue;
        if (i === pane.activeIndex) nextActive = kept.length;
        kept.push({ ...tab, ...(owner ? { pluginId: owner } : {}) });
      }
      return { tabs: kept, activeIndex: Math.min(nextActive, Math.max(0, kept.length - 1)) };
    })
    .filter(pane => pane.tabs.length > 0);

  if (filteredPanes.length === 0) return false;

  const paneActiveTabs: TabId[] = [];
  for (let p = 0; p < filteredPanes.length; p++) {
    const paneSpec = filteredPanes[p]!;
    if (p > 0) {
      if (!controller.splitPane()) break;
    }
    const state = controller.getSnapshot().state;
    const paneIds = dockPaneIds(state);
    const targetPaneId = paneIds[p] ?? controller.activeDockPaneId();
    const initialGuideId = getPane(state, targetPaneId).tabs.find(id => state.tabs[id]?.kind === "guide");
    const createdIds: TabId[] = [];
    for (const tabSpec of paneSpec.tabs) {
      const tabId = controller.openContent({
        kind: tabSpec.kind,
        contentId: tabSpec.contentId,
        title: tabSpec.title,
        paneId: targetPaneId,
        revealIfOpened: false,
      });
      if (tabSpec.pluginId) owners.set(tabId, tabSpec.pluginId);
      createdIds.push(tabId);
    }
    if (initialGuideId && createdIds.length > 0) controller.closeTab(initialGuideId);
    const activeTabId = createdIds[paneSpec.activeIndex] ?? createdIds[0];
    if (activeTabId) {
      controller.focusTab(activeTabId);
      paneActiveTabs.push(activeTabId);
    }
  }

  const chosenPaneTab = paneActiveTabs[Math.min(layout.activePaneIndex, Math.max(0, paneActiveTabs.length - 1))];
  if (chosenPaneTab) controller.focusTab(chosenPaneTab);
  controller.setMode(layout.mode);
  controller.setExpanded(layout.expanded);
  return true;
}
