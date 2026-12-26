import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isTrustedLocalLoopback } from "../app/permissions.mjs";

export const DEFAULT_OVERLAY_WIDTH = 184;
export const DEFAULT_OVERLAY_HEIGHT = 216;
export const MIN_OVERLAY_DIM = 120;
export const MAX_OVERLAY_DIM = 360;
export const DEFAULT_WAKE_SHORTCUT = "Alt+Space";

/**
 * Only bare loopback `http://127.0.0.1:<port>` URLs sharing the exact origin of the
 * trusted backend may load inside the transparent desktop companion overlay window.
 */
export function isTrustedOverlayUrl(candidate, backendUrl) {
  if (!isTrustedLocalLoopback(candidate, backendUrl)) return false;
  try {
    return new URL(candidate).origin === new URL(backendUrl).origin;
  } catch {
    return false;
  }
}

/** Clamp compact overlay bounds within the display work area to avoid off-screen loss. */
export function clampOverlayBounds(bounds, workArea) {
  const width = Math.min(MAX_OVERLAY_DIM, Math.max(MIN_OVERLAY_DIM, Math.round(bounds?.width ?? DEFAULT_OVERLAY_WIDTH)));
  const height = Math.min(MAX_OVERLAY_DIM, Math.max(MIN_OVERLAY_DIM, Math.round(bounds?.height ?? DEFAULT_OVERLAY_HEIGHT)));
  const minX = workArea?.x ?? 0;
  const minY = workArea?.y ?? 0;
  const maxX = minX + Math.max(width, (workArea?.width ?? 1440)) - width;
  const maxY = minY + Math.max(height, (workArea?.height ?? 900)) - height;
  const rawX = typeof bounds?.x === "number" && Number.isFinite(bounds.x) ? Math.round(bounds.x) : maxX - 24;
  const rawY = typeof bounds?.y === "number" && Number.isFinite(bounds.y) ? Math.round(bounds.y) : maxY - 24;
  return {
    x: Math.min(maxX, Math.max(minX, rawX)),
    y: Math.min(maxY, Math.max(minY, rawY)),
    width,
    height,
  };
}

/**
 * Generic, plugin-agnostic transparent always-on-top desktop overlay window controller.
 * Keeps Electron shell 100% decoupled from specific avatar assets or plugin business logic.
 */
export class DesktopOverlayController {
  constructor({ BrowserWindow, screen, globalShortcut, preloadPath, getBackendUrl, statePath = /** @type {string | null} */ (null) }) {
    this.BrowserWindow = BrowserWindow;
    this.screen = screen;
    this.globalShortcut = globalShortcut;
    this.preloadPath = preloadPath;
    this.getBackendUrl = getBackendUrl;
    this.statePath = statePath;
    /** @type {import("electron").BrowserWindow | null} */
    this.win = null;
    this.activeShortcut = null;
    this.visible = false;
    this.hasSavedState = false;
    this.powerState = { onBattery: false, sleeping: false };
    this.lastBounds = null;
    this.lastPluginId = null;
    this.persistTimer = null;
    this.cursorTimer = null;
    this.lastCursorSent = null;
  }

  persistState() {
    if (!this.statePath) return;
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = null; }
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const payload = JSON.stringify({
        visible: this.visible,
        bounds: this.lastBounds,
        pluginId: this.lastPluginId,
        shortcut: this.activeShortcut,
      });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, payload, { mode: 0o600 });
      renameSync(tmp, this.statePath);
      this.hasSavedState = true;
    } catch { /* Non-fatal: overlay state persistence must never block UI. */ }
  }

  schedulePersist() {
    if (!this.statePath) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistState();
    }, 200);
    this.persistTimer.unref?.();
  }

  async restore() {
    /** @type {Record<string, any> | null} */
    let saved = null;
    if (this.statePath) {
      try {
        const parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
        if (parsed && typeof parsed === "object") {
          saved = parsed;
          this.hasSavedState = true;
        }
      } catch { /* Missing or corrupt state falls back cleanly to defaults. */ }
    }
    if (saved?.bounds && typeof saved.bounds === "object") {
      const { x, y, width, height } = saved.bounds;
      if ([x, y, width, height].every(n => typeof n === "number" && Number.isFinite(n))) {
        this.lastBounds = { x, y, width, height };
      }
    }
    if (typeof saved?.pluginId === "string" && saved.pluginId.trim()) {
      this.lastPluginId = saved.pluginId.trim().slice(0, 128);
    }
    const shortcut = saved && "shortcut" in saved ? saved.shortcut : DEFAULT_WAKE_SHORTCUT;
    if (typeof shortcut === "string" && shortcut.trim()) {
      this.registerWakeShortcut(shortcut);
    }
    if (saved?.visible === true) {
      return this.show({ pluginId: this.lastPluginId ?? undefined });
    }
    return { ok: true, ...this.status() };
  }

  get contents() {
    return this.win && !this.win.isDestroyed() ? this.win.webContents : undefined;
  }

  status() {
    return {
      supported: true,
      visible: Boolean(this.win && !this.win.isDestroyed() && this.visible),
      initialized: this.hasSavedState,
      shortcut: this.activeShortcut,
      powerState: { ...this.powerState },
    };
  }

  buildOverlayUrl(pluginId) {
    const backendUrl = this.getBackendUrl();
    if (!backendUrl) return null;
    const url = new URL(backendUrl);
    url.searchParams.set("desktopOverlay", "1");
    if (typeof pluginId === "string" && pluginId.trim()) {
      url.searchParams.set("overlayPlugin", pluginId.trim().slice(0, 128));
    }
    return url.href;
  }

  async show(options = {}) {
    const backendUrl = this.getBackendUrl();
    if (!backendUrl) return { ok: false, reason: "backend_unavailable" };
    if (typeof options.pluginId === "string" && options.pluginId.trim()) {
      this.lastPluginId = options.pluginId.trim().slice(0, 128);
    }
    const effectivePluginId = options.pluginId ?? this.lastPluginId ?? undefined;
    const targetUrl = options.url && isTrustedOverlayUrl(options.url, backendUrl)
      ? options.url
      : this.buildOverlayUrl(effectivePluginId);
    if (!targetUrl || !isTrustedOverlayUrl(targetUrl, backendUrl)) {
      return { ok: false, reason: "untrusted_url" };
    }

    const workArea = this.screen.getPrimaryDisplay().workArea;
    const bounds = clampOverlayBounds({
      x: this.lastBounds?.x,
      y: this.lastBounds?.y,
      width: options.width ?? this.lastBounds?.width ?? DEFAULT_OVERLAY_WIDTH,
      height: options.height ?? this.lastBounds?.height ?? DEFAULT_OVERLAY_HEIGHT,
    }, workArea);

    let win = this.win;
    if (!win || win.isDestroyed()) {
      const created = /** @type {import("electron").BrowserWindow} */ (new this.BrowserWindow({
        ...bounds,
        transparent: true,
        frame: false,
        alwaysOnTop: true,
        hasShadow: false,
        resizable: false,
        skipTaskbar: true,
        backgroundColor: "#00000000",
        show: false,
        webPreferences: {
          preload: this.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
          allowRunningInsecureContent: false,
          spellcheck: false,
        },
      }));
      this.win = created;
      win = created;
      created.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
      created.webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
      created.webContents.on?.("will-navigate", (event, url) => {
        if (!isTrustedOverlayUrl(url, this.getBackendUrl())) event.preventDefault();
      });
      created.on?.("closed", () => {
        if (this.win === created) this.win = null;
        this.visible = false;
      });
      await created.loadURL(targetUrl);
    } else if (options.url && win.webContents.getURL() !== targetUrl) {
      await win.loadURL(targetUrl);
    }

    this.lastBounds = bounds;
    if (win && !win.isDestroyed()) {
      win.setBounds?.(bounds);
      if (typeof win.showInactive === "function") win.showInactive();
      else win.show?.();
    }
    this.visible = true;
    this.persistState();
    this.pushPowerState();
    this.syncCursorTracking();
    return { ok: true, ...this.status() };
  }

  hide() {
    this.stopCursorTracking();
    if (this.win && !this.win.isDestroyed()) {
      this.lastBounds = this.win.getBounds?.() ?? this.lastBounds;
      this.win.hide?.();
    }
    this.visible = false;
    this.persistState();
    return { ok: true, ...this.status() };
  }

  toggle(options = {}) {
    return this.visible ? Promise.resolve(this.hide()) : this.show(options);
  }

  setIgnoreMouse(ignore) {
    if (!this.win || this.win.isDestroyed()) return false;
    this.win.setIgnoreMouseEvents?.(Boolean(ignore), { forward: true });
    return true;
  }

  moveBy(dx, dy) {
    if (!this.win || this.win.isDestroyed()) return false;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
    const current = this.win.getBounds?.() ?? this.lastBounds ?? { x: 0, y: 0, width: DEFAULT_OVERLAY_WIDTH, height: DEFAULT_OVERLAY_HEIGHT };
    const display = this.screen.getDisplayMatching?.(current) ?? this.screen.getPrimaryDisplay();
    const next = clampOverlayBounds({ ...current, x: current.x + dx, y: current.y + dy }, display.workArea);
    this.lastBounds = next;
    this.win.setBounds?.(next);
    this.schedulePersist();
    return true;
  }

  setBounds(bounds) {
    if (!this.win || this.win.isDestroyed()) return false;
    const current = this.win.getBounds?.() ?? this.lastBounds ?? { x: 0, y: 0, width: DEFAULT_OVERLAY_WIDTH, height: DEFAULT_OVERLAY_HEIGHT };
    const display = this.screen.getDisplayMatching?.(current) ?? this.screen.getPrimaryDisplay();
    const hasExplicitX = typeof bounds?.x === "number" && Number.isFinite(bounds.x);
    const hasExplicitY = typeof bounds?.y === "number" && Number.isFinite(bounds.y);
    const targetW = typeof bounds?.width === "number" && Number.isFinite(bounds.width)
      ? Math.min(MAX_OVERLAY_DIM, Math.max(MIN_OVERLAY_DIM, Math.round(bounds.width)))
      : current.width;
    const targetH = typeof bounds?.height === "number" && Number.isFinite(bounds.height)
      ? Math.min(MAX_OVERLAY_DIM, Math.max(MIN_OVERLAY_DIM, Math.round(bounds.height)))
      : current.height;
    // Anchor bottom-right when resizing without explicit coordinates so the companion stays rooted in its corner.
    const anchoredX = hasExplicitX ? bounds.x : current.x + (current.width - targetW);
    const anchoredY = hasExplicitY ? bounds.y : current.y + (current.height - targetH);
    const next = clampOverlayBounds({ x: anchoredX, y: anchoredY, width: targetW, height: targetH }, display.workArea);
    this.lastBounds = next;
    this.win.setBounds?.(next);
    this.persistState();
    return true;
  }

  stopCursorTracking() {
    if (this.cursorTimer) {
      clearInterval(this.cursorTimer);
      this.cursorTimer = null;
    }
    this.lastCursorSent = null;
  }

  syncCursorTracking() {
    this.stopCursorTracking();
    if (!this.visible || this.powerState.sleeping || !this.win || this.win.isDestroyed()) return;
    if (typeof this.screen.getCursorScreenPoint !== "function") return;
    const intervalMs = this.powerState.onBattery ? 240 : 110;
    this.cursorTimer = setInterval(() => {
      if (!this.visible || this.powerState.sleeping || !this.win || this.win.isDestroyed()) {
        this.stopCursorTracking();
        return;
      }
      try {
        const pt = this.screen.getCursorScreenPoint();
        if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;
        const b = this.win.getBounds?.() ?? this.lastBounds;
        if (!b) return;
        const dx = Math.round(pt.x - (b.x + b.width * 0.5));
        const dy = Math.round(pt.y - (b.y + b.height * 0.5));
        if (this.lastCursorSent && Math.abs(dx - this.lastCursorSent.dx) < 4 && Math.abs(dy - this.lastCursorSent.dy) < 4) {
          return;
        }
        this.lastCursorSent = { dx, dy };
        this.win.webContents.send?.("desktop-overlay:cursor", { dx, dy });
      } catch { /* Non-fatal on headless/Wayland displays without cursor polling. */ }
    }, intervalMs);
    this.cursorTimer.unref?.();
  }

  setPowerState(patch) {
    let changed = false;
    if (typeof patch?.onBattery === "boolean" && patch.onBattery !== this.powerState.onBattery) {
      this.powerState.onBattery = patch.onBattery;
      changed = true;
    }
    if (typeof patch?.sleeping === "boolean" && patch.sleeping !== this.powerState.sleeping) {
      this.powerState.sleeping = patch.sleeping;
      changed = true;
    }
    if (changed) {
      this.pushPowerState();
      this.syncCursorTracking();
    }
  }

  pushPowerState() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send?.("desktop-overlay:power-state", { ...this.powerState });
    }
  }

  registerWakeShortcut(accelerator = DEFAULT_WAKE_SHORTCUT) {
    this.unregisterWakeShortcut();
    if (!accelerator || typeof accelerator !== "string" || !this.globalShortcut) {
      return { ok: true, shortcut: null };
    }
    const clean = accelerator.trim().slice(0, 40);
    if (!clean) return { ok: true, shortcut: null };
    try {
      const registered = this.globalShortcut.register(clean, () => {
        if (!this.visible) void this.show();
        if (this.win && !this.win.isDestroyed()) {
          this.win.webContents.send?.("desktop-overlay:wake");
        }
      });
      if (!registered) return { ok: false, reason: "shortcut_conflict", shortcut: null };
      this.activeShortcut = clean;
      this.persistState();
      return { ok: true, shortcut: clean };
    } catch {
      return { ok: false, reason: "invalid_shortcut", shortcut: null };
    }
  }

  unregisterWakeShortcut() {
    if (this.activeShortcut && this.globalShortcut) {
      try { this.globalShortcut.unregister(this.activeShortcut); } catch {}
    }
    this.activeShortcut = null;
  }

  destroy() {
    this.stopCursorTracking();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      this.persistState();
    }
    this.unregisterWakeShortcut();
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy?.();
    }
    this.win = null;
    this.visible = false;
  }
}

/** Narrow, sender-checked IPC surface for main and overlay frames. */
export function installDesktopOverlayIpc({ ipcMain, getController, getMainContents, getBackendUrl, showMainWindow }) {
  const isTrustedSender = (event) => {
    const backendUrl = getBackendUrl();
    if (!backendUrl || !event?.sender || event.sender.isDestroyed?.()) return false;
    const ctrl = getController();
    const isMain = event.sender === getMainContents();
    const isOverlay = Boolean(ctrl?.contents && event.sender === ctrl.contents);
    if (!isMain && !isOverlay) return false;
    return isTrustedOverlayUrl(event.sender.getURL(), backendUrl);
  };

  ipcMain.handle("desktop-overlay:status", (event) => {
    if (!isTrustedSender(event)) return { supported: false, visible: false };
    return getController()?.status() ?? { supported: false, visible: false };
  });
  ipcMain.handle("desktop-overlay:show", (event, options) => {
    if (!isTrustedSender(event)) return { ok: false, reason: "unauthorized" };
    return getController()?.show(options && typeof options === "object" ? options : {}) ?? { ok: false, reason: "unavailable" };
  });
  ipcMain.handle("desktop-overlay:hide", (event) => {
    if (!isTrustedSender(event)) return { ok: false, reason: "unauthorized" };
    return getController()?.hide() ?? { ok: false, reason: "unavailable" };
  });
  ipcMain.handle("desktop-overlay:set-shortcut", (event, accelerator) => {
    if (!isTrustedSender(event)) return { ok: false, reason: "unauthorized" };
    return getController()?.registerWakeShortcut(accelerator) ?? { ok: false, reason: "unavailable" };
  });
  ipcMain.on("desktop-overlay:ignore-mouse", (event, ignore) => {
    if (!isTrustedSender(event)) return;
    getController()?.setIgnoreMouse(Boolean(ignore));
  });
  ipcMain.on("desktop-overlay:move-by", (event, delta) => {
    if (!isTrustedSender(event) || !delta || typeof delta !== "object") return;
    getController()?.moveBy(Number(delta.dx), Number(delta.dy));
  });
  ipcMain.on("desktop-overlay:set-bounds", (event, bounds) => {
    if (!isTrustedSender(event) || !bounds || typeof bounds !== "object") return;
    getController()?.setBounds(bounds);
  });
  ipcMain.on("desktop-overlay:focus-main", (event) => {
    if (!isTrustedSender(event)) return;
    showMainWindow?.();
  });
}
