import assert from "node:assert/strict";
import test from "node:test";
import {
  clampOverlayBounds,
  DEFAULT_WAKE_SHORTCUT,
  DesktopOverlayController,
  installDesktopOverlayIpc,
  isTrustedOverlayUrl,
} from "../src/companion/overlay-window.mjs";

const backendUrl = `http://127.0.0.1:4567/#${"a".repeat(32)}`;

function createMockElectron() {
  const createdWindows = [];
  const shortcuts = new Map();
  class FakeBrowserWindow {
    constructor(options) {
      this.options = options;
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.destroyed = false;
      this.visible = false;
      this.ignoreMouse = false;
      this.loadedUrl = "";
      this.sent = [];
      this.handlers = new Map();
      this.webContents = {
        isDestroyed: () => this.destroyed,
        getURL: () => this.loadedUrl,
        send: (channel, payload) => this.sent.push([channel, payload]),
        setWindowOpenHandler: () => {},
        on: () => {},
      };
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    async loadURL(url) { this.loadedUrl = url; }
    setBounds(b) { this.bounds = { ...b }; }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this.visible = true; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    setIgnoreMouseEvents(ignore) { this.ignoreMouse = ignore; }
    setVisibleOnAllWorkspaces() {}
    on(event, fn) { this.handlers.set(event, fn); }
    destroy() { this.destroyed = true; this.visible = false; this.handlers.get("closed")?.(); }
  }
  const screen = {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  };
  const globalShortcut = {
    register: (acc, cb) => {
      if (acc === "Conflict+Key") return false;
      shortcuts.set(acc, cb);
      return true;
    },
    unregister: (acc) => shortcuts.delete(acc),
    trigger: (acc) => shortcuts.get(acc)?.(),
    active: () => [...shortcuts.keys()],
  };
  return { FakeBrowserWindow, screen, globalShortcut, createdWindows };
}

test("isTrustedOverlayUrl only admits same-origin bare loopback backend URLs", () => {
  assert.equal(isTrustedOverlayUrl("http://127.0.0.1:4567/?desktopOverlay=1", backendUrl), true);
  assert.equal(isTrustedOverlayUrl("http://127.0.0.1:4568/?desktopOverlay=1", backendUrl), false);
  assert.equal(isTrustedOverlayUrl("http://localhost:4567/?desktopOverlay=1", backendUrl), false);
  assert.equal(isTrustedOverlayUrl("https://evil.example/", backendUrl), false);
  assert.equal(isTrustedOverlayUrl("file:///tmp/x.html", backendUrl), false);
});

test("clampOverlayBounds constrains overlay size and keeps it within display work area", () => {
  const work = { x: 0, y: 25, width: 1440, height: 875 };
  assert.deepEqual(clampOverlayBounds({ x: -100, y: -50, width: 80, height: 900 }, work), {
    x: 0, y: 25, width: 160, height: 480,
  });
  assert.deepEqual(clampOverlayBounds({ x: 9999, y: 9999, width: 260, height: 300 }, work), {
    x: 1180, y: 600, width: 260, height: 300,
  });
});

test("DesktopOverlayController manages transparent window lifecycle, click-through, power state, and global shortcut", async () => {
  const { FakeBrowserWindow, screen, globalShortcut, createdWindows } = createMockElectron();
  const ctrl = new DesktopOverlayController({
    BrowserWindow: FakeBrowserWindow,
    screen,
    globalShortcut,
    preloadPath: "/preload.cjs",
    getBackendUrl: () => backendUrl,
  });

  const shown = await ctrl.show({ pluginId: "@chengzhiyi/pi-companion" });
  assert.equal(shown.ok, true);
  assert.equal(shown.visible, true);
  assert.equal(createdWindows.length, 1);
  const win = createdWindows[0];
  assert.equal(win.options.transparent, true);
  assert.equal(win.options.frame, false);
  assert.equal(win.options.alwaysOnTop, true);
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.match(win.loadedUrl, /desktopOverlay=1/);

  assert.equal(ctrl.setIgnoreMouse(true), true);
  assert.equal(win.ignoreMouse, true);
  assert.equal(ctrl.moveBy(-50, -40), true);
  assert.equal(win.bounds.x, 1440 - 260 - 24 - 50);

  ctrl.setPowerState({ onBattery: true, sleeping: true });
  assert.deepEqual(win.sent.at(-1), ["desktop-overlay:power-state", { onBattery: true, sleeping: true }]);

  const reg = ctrl.registerWakeShortcut(DEFAULT_WAKE_SHORTCUT);
  assert.equal(reg.ok, true);
  assert.deepEqual(globalShortcut.active(), [DEFAULT_WAKE_SHORTCUT]);
  globalShortcut.trigger(DEFAULT_WAKE_SHORTCUT);
  assert.deepEqual(win.sent.at(-1), ["desktop-overlay:wake", undefined]);

  const conflict = ctrl.registerWakeShortcut("Conflict+Key");
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, "shortcut_conflict");

  ctrl.destroy();
  assert.equal(win.destroyed, true);
  assert.deepEqual(globalShortcut.active(), []);
});

test("installDesktopOverlayIpc enforces sender identity and rejects untrusted frames", async () => {
  const { FakeBrowserWindow, screen, globalShortcut } = createMockElectron();
  const ctrl = new DesktopOverlayController({
    BrowserWindow: FakeBrowserWindow,
    screen,
    globalShortcut,
    preloadPath: "/preload.cjs",
    getBackendUrl: () => backendUrl,
  });

  const handles = new Map();
  const listeners = new Map();
  const ipcMain = {
    handle: (ch, fn) => handles.set(ch, fn),
    on: (ch, fn) => listeners.set(ch, fn),
  };
  const mainContents = { isDestroyed: () => false, getURL: () => backendUrl };
  const foreignContents = { isDestroyed: () => false, getURL: () => "https://evil.example/" };
  let focusedMain = 0;

  installDesktopOverlayIpc({
    ipcMain,
    getController: () => ctrl,
    getMainContents: () => mainContents,
    getBackendUrl: () => backendUrl,
    showMainWindow: () => { focusedMain++; },
  });

  // Foreign sender is rejected
  assert.deepEqual(await handles.get("desktop-overlay:show")({ sender: foreignContents }, {}), { ok: false, reason: "unauthorized" });
  listeners.get("desktop-overlay:focus-main")({ sender: foreignContents });
  assert.equal(focusedMain, 0);

  // Trusted main sender succeeds
  const res = await handles.get("desktop-overlay:show")({ sender: mainContents }, { pluginId: "@chengzhiyi/pi-companion" });
  assert.equal(res.ok, true);

  // Trusted overlay sender can focus main window and toggle click-through
  listeners.get("desktop-overlay:ignore-mouse")({ sender: ctrl.contents }, true);
  listeners.get("desktop-overlay:focus-main")({ sender: ctrl.contents });
  assert.equal(focusedMain, 1);

  ctrl.destroy();
});
