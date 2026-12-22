import assert from "node:assert/strict";
import test from "node:test";
import { DockController } from "../../src/ui/shared/dockkit/engine/controller.ts";
import { dockPaneIds, getPane } from "../../src/ui/shared/dockkit/engine/tree.ts";
import type { TabId } from "../../src/ui/shared/dockkit/contract/types.ts";
import {
  hostedPluginIdFromKind,
  loadPanelLayout,
  restorePanelLayout,
  savePanelLayout,
} from "../../src/client/plugins/panel-persistence.ts";

class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}

const guide = (id: TabId) => ({ id, kind: "guide", contentId: "guide", title: "开始" });
const makeController = () => new DockController({ makeInitialTab: guide, makePaneTab: guide });

test("hostedPluginIdFromKind parses scoped and unscoped hosted panel kinds generically", () => {
  assert.equal(hostedPluginIdFromKind("hosted:@example/alpha:editor"), "@example/alpha");
  assert.equal(hostedPluginIdFromKind("hosted:@example/beta:workspace"), "@example/beta");
  assert.equal(hostedPluginIdFromKind("hosted:plain-plugin:editor"), "plain-plugin");
  assert.equal(hostedPluginIdFromKind("files"), undefined);
  assert.equal(hostedPluginIdFromKind("hosted:broken"), undefined);
});

test("savePanelLayout & restorePanelLayout round-trip open tabs, split panes, active focus, and mode", () => {
  const storage = new MemoryStorage();
  const controller = makeController();
  const owners = new Map<string, string>();

  const firstPane = controller.activeDockPaneId();
  const initialGuide = getPane(controller.getSnapshot().state, firstPane).tabs[0]!;
  const tabA = controller.openContent({ kind: "hosted:@example/alpha:editor", contentId: "doc-1", title: "Script", paneId: firstPane });
  owners.set(tabA, "@example/alpha");
  controller.closeTab(initialGuide);
  const tabB = controller.openContent({ kind: "hosted:@example/beta:workspace", contentId: "board-1", title: "Storyboard", paneId: firstPane });
  owners.set(tabB, "@example/beta");

  controller.splitPane();
  const secondPane = dockPaneIds(controller.getSnapshot().state)[1]!;
  const secondGuide = getPane(controller.getSnapshot().state, secondPane).tabs[0]!;
  const tabC = controller.openContent({ kind: "files", contentId: "README.md", title: "README.md", paneId: secondPane });
  owners.set(tabC, "builtin.files");
  controller.closeTab(secondGuide);

  controller.focusTab(tabA);
  controller.setMode("fullscreen");
  controller.setExpanded(true);

  savePanelLayout("session-1", controller.getSnapshot().state, owners, storage);

  // Simulate full browser reload / Desktop restart into a fresh DockController
  const loaded = loadPanelLayout("session-1", storage);
  assert.ok(loaded);
  assert.equal(loaded.expanded, true);
  assert.equal(loaded.mode, "fullscreen");
  assert.equal(loaded.panes.length, 2);

  const restoredController = makeController();
  const restoredOwners = new Map<string, string>();
  const didRestore = restorePanelLayout(restoredController, restoredOwners, loaded, []);
  assert.equal(didRestore, true);

  const restoredState = restoredController.getSnapshot().state;
  assert.equal(restoredState.expanded, true);
  assert.equal(restoredState.mode, "fullscreen");
  const panes = dockPaneIds(restoredState);
  assert.equal(panes.length, 2);
  const p0 = getPane(restoredState, panes[0]!);
  const p1 = getPane(restoredState, panes[1]!);
  assert.deepEqual(
    p0.tabs.map(id => [restoredState.tabs[id]!.kind, restoredState.tabs[id]!.contentId, restoredOwners.get(id)]),
    [
      ["hosted:@example/alpha:editor", "doc-1", "@example/alpha"],
      ["hosted:@example/beta:workspace", "board-1", "@example/beta"],
    ],
  );
  assert.deepEqual(
    p1.tabs.map(id => [restoredState.tabs[id]!.kind, restoredState.tabs[id]!.contentId, restoredOwners.get(id)]),
    [["files", "README.md", "builtin.files"]],
  );
  assert.equal(restoredState.tabs[getPane(restoredState, restoredState.activePaneId).activeTabId!]!.contentId, "doc-1");
});

test("restorePanelLayout filters disabled plugins and savePanelLayout clears storage when all tabs close", () => {
  const storage = new MemoryStorage();
  const controller = makeController();
  const owners = new Map<string, string>();
  const pane = controller.activeDockPaneId();
  const t1 = controller.openContent({ kind: "hosted:@example/alpha:editor", contentId: "a", title: "A", paneId: pane });
  const t2 = controller.openContent({ kind: "hosted:@example/beta:editor", contentId: "b", title: "B", paneId: pane });
  owners.set(t1, "@example/alpha");
  owners.set(t2, "@example/beta");
  controller.setExpanded(true);
  savePanelLayout("session-2", controller.getSnapshot().state, owners, storage);

  const loaded = loadPanelLayout("session-2", storage)!;
  const restored = makeController();
  const restoredOwners = new Map<string, string>();
  restorePanelLayout(restored, restoredOwners, loaded, ["@example/alpha"]);
  const remaining = Object.values(restored.getSnapshot().state.tabs);
  assert.deepEqual(remaining.map(tab => tab.contentId), ["b"]);

  // Closing remaining tabs removes the persisted session entry
  for (const tab of remaining) restored.closeTab(tab.id);
  savePanelLayout("session-2", restored.getSnapshot().state, restoredOwners, storage);
  assert.equal(loadPanelLayout("session-2", storage), null);
});

test("loadPanelLayout ignores corrupt payloads and evicts sessions beyond the cap", () => {
  const storage = new MemoryStorage();
  storage.setItem("pi-webapp:panel-tabs:v1:corrupt", "{bad json");
  assert.equal(loadPanelLayout("corrupt", storage), null);
  storage.setItem("pi-webapp:panel-tabs:v1:wrong-ver", JSON.stringify({ v: 99, expanded: true, panes: [] }));
  assert.equal(loadPanelLayout("wrong-ver", storage), null);

  const controller = makeController();
  const owners = new Map<string, string>();
  controller.openContent({ kind: "files", contentId: "a.md", title: "a.md" });
  for (let i = 0; i < 35; i++) {
    savePanelLayout(`sess-${i}`, controller.getSnapshot().state, owners, storage);
  }
  assert.equal(loadPanelLayout("sess-0", storage), null, "oldest sessions are evicted");
  assert.ok(loadPanelLayout("sess-34", storage), "newest sessions are retained");
});
