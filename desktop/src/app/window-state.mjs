import { sameDocument } from "./backend.mjs";

function isTrustedMainFrame(event, target, getBackendUrl) {
  const contents = target && !target.isDestroyed() ? target.webContents : undefined;
  const frame = event?.senderFrame;
  const backendUrl = getBackendUrl();
  return Boolean(contents && !contents.isDestroyed() && event?.sender === contents
    && frame && frame === contents.mainFrame && frame.url && backendUrl && sameDocument(frame.url, backendUrl));
}

export function installWindowStateIpc({ ipcMain, getWindow, getBackendUrl }) {
  ipcMain.handle("window-state:get", event => {
    const target = getWindow();
    if (!target || !isTrustedMainFrame(event, target, getBackendUrl)) return { fullscreen: false };
    return { fullscreen: Boolean(target.isFullScreen()) };
  });
}

export function bindWindowStateEvents(target, getBackendUrl) {
  const emit = fullscreen => {
    if (target.isDestroyed()) return;
    const contents = target.webContents;
    if (!contents || contents.isDestroyed()) return;
    const backendUrl = getBackendUrl();
    const frameUrl = contents.mainFrame?.url ?? contents.getURL?.();
    if (!backendUrl || !frameUrl || !sameDocument(frameUrl, backendUrl)) return;
    contents.send("window-state:change", { fullscreen: Boolean(fullscreen) });
  };
  target.on("enter-full-screen", () => emit(true));
  target.on("leave-full-screen", () => emit(false));
}
