import { sameDocument } from "./backend.mjs";
import { localize as t } from "./locale.mjs";

const LOCAL_AUTO_PERMISSIONS = new Set([
  "clipboard-read",
  "clipboard-write",
  "clipboard-sanitized-write",
  "fullscreen",
]);

/** Only plain loopback `http://127.0.0.1:<port>` origins (the trusted backend document or
 * CSP-pinned local loopback plugin services) may receive local desktop permissions. */
export function isTrustedLocalLoopback(value, backendUrl) {
  if (!backendUrl || typeof value !== "string" || !value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && Boolean(url.port) && !url.username && !url.password;
  } catch { return false; }
}

function isTrustedWindowContents(contents, expectedContents, overlayContents, backendUrl) {
  if (!backendUrl || !contents || contents.isDestroyed()) return false;
  if (expectedContents && contents === expectedContents) return sameDocument(contents.getURL(), backendUrl);
  if (overlayContents && contents === overlayContents) {
    return isTrustedLocalLoopback(contents.getURL(), backendUrl)
      && new URL(contents.getURL()).origin === new URL(backendUrl).origin;
  }
  return false;
}

function isAudioOnlyMediaRequest(permission, details) {
  if (permission === "microphone") return true;
  if (permission !== "media") return false;
  const types = details?.mediaTypes;
  return Array.isArray(types) && types.length > 0 && types.every(type => type === "audio");
}

/** Deny-by-default permission handlers for the main Electron session.
 * Untrusted origins, destroyed/foreign webContents, and unreviewed device permissions remain denied.
 * Trusted local loopback frames may use clipboard/fullscreen; audio-only microphone access requires
 * explicit user confirmation through a native modal dialog.
 */
export function createLocalPermissionHandlers({
  getExpectedContents,
  getOverlayContents,
  getBackendUrl,
  showMessageBox,
  getSystemMicrophoneStatus,
  requestSystemMicrophoneAccess,
}) {
  /** @type {Set<string>} */
  const grantedAudioOrigins = new Set();
  /** @type {Map<string, Promise<boolean>>} */
  const pendingAudioPrompts = new Map();
  let lastBackendUrl;

  function hasSystemMicrophoneAccess() {
    if (!getSystemMicrophoneStatus) return true;
    try {
      return getSystemMicrophoneStatus() === "granted";
    } catch {
      return false;
    }
  }

  function resetIfBackendChanged(backendUrl) {
    if (backendUrl !== lastBackendUrl) {
      grantedAudioOrigins.clear();
      pendingAudioPrompts.clear();
      lastBackendUrl = backendUrl;
    }
  }

  function checkPermission(contents, permission, requestingOrigin, details) {
    const backendUrl = getBackendUrl();
    resetIfBackendChanged(backendUrl);
    if (!isTrustedWindowContents(contents, getExpectedContents(), getOverlayContents?.(), backendUrl)) return false;
    const candidate = details?.requestingUrl || details?.securityOrigin || requestingOrigin;
    if (!isTrustedLocalLoopback(candidate, backendUrl)) return false;
    if (LOCAL_AUTO_PERMISSIONS.has(permission)) return true;
    if (isAudioOnlyMediaRequest(permission, details)) {
      return grantedAudioOrigins.has(new URL(candidate).origin) && hasSystemMicrophoneAccess();
    }
    return false;
  }

  function requestPermission(contents, permission, callback, details) {
    const backendUrl = getBackendUrl();
    resetIfBackendChanged(backendUrl);
    if (!isTrustedWindowContents(contents, getExpectedContents(), getOverlayContents?.(), backendUrl)) { callback(false); return; }
    const candidate = details?.requestingUrl || details?.securityOrigin || (details?.isMainFrame === true ? contents.getURL() : "");
    if (!isTrustedLocalLoopback(candidate, backendUrl)) { callback(false); return; }
    if (LOCAL_AUTO_PERMISSIONS.has(permission)) { callback(true); return; }
    if (!isAudioOnlyMediaRequest(permission, details) || !showMessageBox) { callback(false); return; }
    const origin = new URL(candidate).origin;
    const isOverlay = Boolean(getOverlayContents?.() && contents === getOverlayContents());
    if (grantedAudioOrigins.has(origin)) {
      if (hasSystemMicrophoneAccess()) { callback(true); return; }
      grantedAudioOrigins.delete(origin);
    }
    let pending = pendingAudioPrompts.get(origin);
    if (!pending) {
      pending = Promise.resolve(showMessageBox({
        type: "question",
        title: t("允许访问麦克风？", "Allow Microphone Access?"),
        message: t("本地插件请求使用麦克风进行录音。", "A local plugin is requesting microphone access to record audio."),
        detail: origin,
        buttons: [t("拒绝", "Deny"), t("允许", "Allow")],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }, { isOverlay })).then(async answer => {
        if (answer?.response !== 1 || getBackendUrl() !== backendUrl) return false;
        const osAllowed = requestSystemMicrophoneAccess
          ? Boolean(await requestSystemMicrophoneAccess())
          : true;
        const allowed = osAllowed && getBackendUrl() === backendUrl;
        if (allowed) grantedAudioOrigins.add(origin);
        return allowed;
      }, () => false).catch(() => false).finally(() => {
        if (pendingAudioPrompts.get(origin) === pending) pendingAudioPrompts.delete(origin);
      });
      pendingAudioPrompts.set(origin, pending);
    }
    void pending.then(allowed => callback(allowed));
  }

  return { checkPermission, requestPermission };
}
