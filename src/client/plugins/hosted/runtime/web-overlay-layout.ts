export interface WebOverlayPoint {
  x: number;
  y: number;
}

export interface WebOverlayViewport {
  width: number;
  height: number;
}

export const WEB_OVERLAY_MARGIN = 8;
export const WEB_OVERLAY_MAX_DIM = 360;
export const WEB_OVERLAY_MIN_DIM = 120;
export const WEB_OVERLAY_RESTORE_SIZE = 40;
export const WEB_OVERLAY_MOBILE_BREAKPOINT = 766;
export const WEB_OVERLAY_TOP_SAFE_MARGIN = 56;

export function readWebOverlayViewport(): WebOverlayViewport {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  const visual = window.visualViewport;
  const width = Math.round(visual?.width && visual.width > 0 ? Math.min(window.innerWidth, visual.width) : window.innerWidth);
  const height = Math.round(visual?.height && visual.height > 0 ? Math.min(window.innerHeight, visual.height) : window.innerHeight);
  return { width: Math.max(240, width), height: Math.max(240, height) };
}

export function clampWebOverlayPos(
  x: number,
  y: number,
  width: number,
  height: number,
  viewport: WebOverlayViewport = readWebOverlayViewport(),
): WebOverlayPoint {
  const maxX = Math.max(WEB_OVERLAY_MARGIN, viewport.width - width - WEB_OVERLAY_MARGIN);
  const maxY = Math.max(WEB_OVERLAY_MARGIN, viewport.height - height - WEB_OVERLAY_MARGIN);
  return {
    x: Math.round(Math.min(maxX, Math.max(WEB_OVERLAY_MARGIN, x))),
    y: Math.round(Math.min(maxY, Math.max(WEB_OVERLAY_MARGIN, y))),
  };
}

export function defaultWebOverlayPos(
  width: number,
  height: number,
  viewport: WebOverlayViewport = readWebOverlayViewport(),
): WebOverlayPoint {
  const narrow = viewport.width <= WEB_OVERLAY_MOBILE_BREAKPOINT;
  const rightInset = narrow ? 12 : 20;
  // Sit above the bottom composer card + send button (and mobile safe-area inset).
  const bottomInset = narrow ? 140 : 96;
  return clampWebOverlayPos(viewport.width - width - rightInset, viewport.height - height - bottomInset, width, height, viewport);
}

export function defaultWebOverlayRestorePos(
  size = WEB_OVERLAY_RESTORE_SIZE,
  viewport: WebOverlayViewport = readWebOverlayViewport(),
): WebOverlayPoint {
  const narrow = viewport.width <= WEB_OVERLAY_MOBILE_BREAKPOINT;
  const rightInset = narrow ? 14 : 18;
  // Clear the bottom composer card, send button, and back-to-latest pill while staying below the top bar.
  const bottomInset = narrow ? 216 : 148;
  const preferredY = Math.max(WEB_OVERLAY_TOP_SAFE_MARGIN, viewport.height - size - bottomInset);
  return clampWebOverlayPos(viewport.width - size - rightInset, preferredY, size, size, viewport);
}

function readStoredPoint(
  key: string,
  storage?: Pick<Storage, "getItem"> | null,
): WebOverlayPoint | null {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    const raw = store?.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
    if (typeof parsed?.x === "number" && Number.isFinite(parsed.x) && typeof parsed?.y === "number" && Number.isFinite(parsed.y)) {
      return { x: parsed.x, y: parsed.y };
    }
  } catch {}
  return null;
}

function writeStoredPoint(
  key: string,
  pos: WebOverlayPoint,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    store?.setItem(key, JSON.stringify(pos));
  } catch {}
}

export function readWebOverlayPos(
  pluginId: string,
  width: number,
  height: number,
  storage?: Pick<Storage, "getItem"> | null,
  viewport: WebOverlayViewport = readWebOverlayViewport(),
): WebOverlayPoint {
  const stored = readStoredPoint(`pi:overlay-pos:${pluginId}`, storage);
  return stored ? clampWebOverlayPos(stored.x, stored.y, width, height, viewport) : defaultWebOverlayPos(width, height, viewport);
}

export function writeWebOverlayPos(
  pluginId: string,
  pos: WebOverlayPoint,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  writeStoredPoint(`pi:overlay-pos:${pluginId}`, pos, storage);
}

export function readWebOverlayRestorePos(
  pluginId: string,
  size = WEB_OVERLAY_RESTORE_SIZE,
  storage?: Pick<Storage, "getItem"> | null,
  viewport: WebOverlayViewport = readWebOverlayViewport(),
): WebOverlayPoint {
  const stored = readStoredPoint(`pi:overlay-restore-pos:${pluginId}`, storage);
  return stored ? clampWebOverlayPos(stored.x, stored.y, size, size, viewport) : defaultWebOverlayRestorePos(size, viewport);
}

export function writeWebOverlayRestorePos(
  pluginId: string,
  pos: WebOverlayPoint,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  writeStoredPoint(`pi:overlay-restore-pos:${pluginId}`, pos, storage);
}

export function readWebOverlayMinimized(
  pluginId: string,
  storage?: Pick<Storage, "getItem"> | null,
): boolean {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    return store?.getItem(`pi:overlay-minimized:${pluginId}`) === "1";
  } catch {
    return false;
  }
}

export function writeWebOverlayMinimized(
  pluginId: string,
  minimized: boolean,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    if (!store) return;
    if (minimized) store.setItem(`pi:overlay-minimized:${pluginId}`, "1");
    else store.removeItem(`pi:overlay-minimized:${pluginId}`);
  } catch {}
}
