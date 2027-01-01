export interface DesktopWindowState {
  fullscreen: boolean;
}

export interface DesktopWindowBridge {
  getState: () => Promise<DesktopWindowState>;
  onChange: (callback: (state: DesktopWindowState) => void) => () => void;
}

interface FullscreenMediaQuery {
  matches: boolean;
  addEventListener: (type: "change", listener: (event: { matches: boolean }) => void) => void;
  removeEventListener: (type: "change", listener: (event: { matches: boolean }) => void) => void;
}

declare global {
  interface Window {
    piDesktopWindow?: DesktopWindowBridge;
  }
}

/** Display and navigation hints only; never a backend capability or authorization. */
export function desktopClient(userAgent: string) {
  const match = /(?:^| )PiDesktop\/(\d+\.\d+\.\d+(?:-[\w.-]+)?) PiDesktopBuild\/(\d+)(?: |$)/.exec(userAgent);
  if (!match || match[1]!.length > 80 || !Number.isSafeInteger(Number(match[2]))) return null;
  const titlebar: "macos" | "windows" | null = /\bMacintosh\b|\bMac OS X\b/i.test(userAgent)
    ? "macos"
    : /\bWindows\b/i.test(userAgent)
      ? "windows"
      : null;
  return { version: match[1]!, build: Number(match[2]), handoff: Number(match[2]) >= 14, titlebar };
}

/** Subscribe to desktop native fullscreen transitions, with media-query fallback for older desktop shells. */
export function subscribeDesktopFullscreen(
  onChange: (fullscreen: boolean) => void,
  options?: {
    bridge?: DesktopWindowBridge;
    matchMedia?: (query: string) => FullscreenMediaQuery | null;
  },
): () => void {
  const bridge = options && "bridge" in options
    ? options.bridge
    : (typeof window === "undefined" ? undefined : window.piDesktopWindow);
  if (bridge) {
    let cancelled = false;
    let receivedLive = false;
    const unsubscribe = bridge.onChange(state => {
      if (cancelled) return;
      receivedLive = true;
      onChange(Boolean(state?.fullscreen));
    });
    void bridge.getState().then(state => {
      if (!cancelled && !receivedLive) onChange(Boolean(state?.fullscreen));
    }).catch(() => {});
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }
  const queryMedia = options && "matchMedia" in options
    ? options.matchMedia
    : (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? (query: string) => window.matchMedia(query)
      : undefined);
  const media = queryMedia?.("(display-mode: fullscreen)");
  if (!media) {
    onChange(false);
    return () => {};
  }
  onChange(Boolean(media.matches));
  const listener = (event: { matches: boolean }) => { onChange(Boolean(event.matches)); };
  media.addEventListener("change", listener);
  return () => { media.removeEventListener("change", listener); };
}
