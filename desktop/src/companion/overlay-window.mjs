import { isTrustedLocalLoopback } from "../app/permissions.mjs";

export const DEFAULT_OVERLAY_WIDTH = 260;
export const DEFAULT_OVERLAY_HEIGHT = 300;
export const MIN_OVERLAY_DIM = 160;
export const MAX_OVERLAY_DIM = 480;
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
  constructor({ BrowserWindow, screen, globalShortcut, preloadPath, getBackendUrl }) {
    this.BrowserWindow = BrowserWindow;
    this.screen = screen;
    this.globalShortcut = globalShortcut;
    this.preloadPath = preloadPath;
    this.getBackendUrl = getBackendUrl;
    /** @type {import("electron").BrowserWindow | null} */
    this.win = null;
    this.activeShortcut = null;
    this.visible = false;
    this.powerState = { onBattery: false, sleeping: false };
    this.lastBounds = null;
  }

  get contents() {
    return this.win && !this.win.isDestroyed() ? this.win.webContents : undefined;
  }

  status() {
    return {
      supported: true,
      visible: Boolean(this.win && !this.win.isDestroyed() && this.visible),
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
    const targetUrl = options.url && isTrustedOverlayUrl(options.url, backendUrl)
      ? options.url
      : this.buildOverlayUrl(options.pluginId);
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
    this.pushPowerState();
    return { ok: true, ...this.status() };
  }

  hide() {
    if (this.win && !this.win.isDestroyed()) {
      this.lastBounds = this.win.getBounds?.() ?? this.lastBounds;
      this.win.hide?.();
    }
    this.visible = false;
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
    return true;
  }

  setBounds(bounds) {
    if (!this.win || this.win.isDestroyed()) return false;
    const current = this.win.getBounds?.() ?? this.lastBounds ?? { x: 0, y: 0, width: DEFAULT_OVERLAY_WIDTH, height: DEFAULT_OVERLAY_HEIGHT };
    const display = this.screen.getDisplayMatching?.(current) ?? this.screen.getPrimaryDisplay();
    const next = clampOverlayBounds({ ...current, ...bounds }, display.workArea);
    this.lastBounds = next;
    this.win.setBounds?.(next);
    return true;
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
    if (changed) this.pushPowerState();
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
