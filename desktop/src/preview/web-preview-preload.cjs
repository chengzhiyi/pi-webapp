const { contextBridge, ipcRenderer } = require("electron");

if (process.isMainFrame) {
  if (process.platform === "darwin" || process.platform === "win32") {
    contextBridge.exposeInMainWorld("piDesktopFileManager", {
      platform: process.platform,
      // The session tree sends a sessionId and relative path. The sidebar sends
      // a workspaceId with path "" and kind "directory" (registered root only).
      show: target => ipcRenderer.invoke("file-manager:show", target).catch(() => ({ ok: false, reason: "failed" })),
      listApps: target => ipcRenderer.invoke("file-manager:list-apps", target).catch(() => ({ ok: false, reason: "failed" })),
      openWith: (target, appId) => ipcRenderer.invoke("file-manager:open-with", target, appId).catch(() => ({ ok: false, reason: "failed" })),
    });
  }
  contextBridge.exposeInMainWorld("piDesktopWindow", {
    getState: () => ipcRenderer.invoke("window-state:get").catch(() => ({ fullscreen: false })),
    onChange: callback => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("window-state:change", listener);
      return () => ipcRenderer.removeListener("window-state:change", listener);
    },
  });
  contextBridge.exposeInMainWorld("piWebPreview", {
    open: (id, url) => ipcRenderer.invoke("web-preview:open", id, url),
    command: (id, action) => ipcRenderer.invoke("web-preview:command", id, action),
    layout: (id, bounds) => ipcRenderer.send("web-preview:layout", id, bounds),
    close: id => ipcRenderer.send("web-preview:close", id),
    onState: callback => {
      const listener = (_event, id, state) => callback(id, state);
      ipcRenderer.on("web-preview:state", listener);
      return () => ipcRenderer.removeListener("web-preview:state", listener);
    },
  });
  contextBridge.exposeInMainWorld("piDesktopOverlay", {
    status: () => ipcRenderer.invoke("desktop-overlay:status").catch(() => ({ supported: false, visible: false })),
    show: options => ipcRenderer.invoke("desktop-overlay:show", options).catch(() => ({ ok: false, reason: "failed" })),
    hide: () => ipcRenderer.invoke("desktop-overlay:hide").catch(() => ({ ok: false, reason: "failed" })),
    setShortcut: accelerator => ipcRenderer.invoke("desktop-overlay:set-shortcut", accelerator).catch(() => ({ ok: false, reason: "failed" })),
    setIgnoreMouse: ignore => ipcRenderer.send("desktop-overlay:ignore-mouse", Boolean(ignore)),
    moveBy: (dx, dy) => ipcRenderer.send("desktop-overlay:move-by", { dx, dy }),
    setBounds: bounds => ipcRenderer.send("desktop-overlay:set-bounds", bounds),
    focusMain: () => ipcRenderer.send("desktop-overlay:focus-main"),
    onPowerState: callback => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("desktop-overlay:power-state", listener);
      return () => ipcRenderer.removeListener("desktop-overlay:power-state", listener);
    },
    onWakeShortcut: callback => {
      const listener = () => callback();
      ipcRenderer.on("desktop-overlay:wake", listener);
      return () => ipcRenderer.removeListener("desktop-overlay:wake", listener);
    },
    onCursor: callback => {
      const listener = (_event, pos) => callback(pos);
      ipcRenderer.on("desktop-overlay:cursor", listener);
      return () => ipcRenderer.removeListener("desktop-overlay:cursor", listener);
    },
  });
}
