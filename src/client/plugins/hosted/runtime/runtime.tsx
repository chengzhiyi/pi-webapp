import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { LoadedPlugin } from "../../plugin-manager.ts";
import type {
  AttachSelectionRefOptions,
  SelectionReference,
  SelectionReferenceInput,
  TabContextReport,
  ToolViewProps,
  WorkbenchOpenFileOptions,
  WorkbenchPanelProps,
} from "#contracts/workbench.ts";
import { sanitizeSelectionReferenceInput } from "#contracts/selection-reference.ts";
import type { HostedExecuteApproval, HostedMount, HostedPalette, HostedPluginCard, HostedSafeAreaInsets, HostedViewIdentity } from "#contracts/hosted-plugins.ts";
import type { HostedSessionActivityEvent } from "#contracts/voice-companion.ts";
import {
  HOSTED_POINTER_ACTIVITY_EVENT, HOSTED_TOGGLE_COMPOSER_EVENT, SAFE_AREA_CHANGE_EVENT, ZERO_SAFE_AREA_INSETS,
  normalizeSafeAreaInsets, readSafeAreaInsets, sameSafeAreaInsets,
} from "../../../conversation/composer/floating-placement.ts";
import { hostedApi } from "./api.ts";
import { retainHostedCards } from "./catalog.ts";
import { FrameAdapter, hostedFrames } from "./frame-adapter.ts";
import { useHostedReconciliation } from "../views/reconciliation.tsx";
import { HostedViewClient } from "../views/view-client.ts";
import { downloadFile } from "./download.ts";
import { HostedToolCard } from "../ui/ToolCard.tsx";
import { RevisionToolbar } from "../ui/RevisionToolbar.tsx";
import { notification, toolHeight, toolPresentation } from "../ui/tool-ui.ts";
import { HostedPluginIcon } from "../ui/PluginIcon.tsx";
import { hostedPluginArtwork } from "../ui/LauncherArtwork.tsx";
import { HostedDeclarativeViewRenderer } from "../views/DeclarativeView.tsx";
import { normalizeReturnBreadcrumb, parseHostedFileTabPath } from "../../file-handlers.ts";
import { FileTypeIcon } from "#ui/primitives/FileTypeIcon.tsx";
import { dismissToast, showToast } from "#ui/primitives/Toast.tsx";
import { reportError } from "#client/app/telemetry/telemetry.ts";
import { createHostedViewFailureTracker } from "./view-failures.ts";
import {
  WEB_OVERLAY_MAX_DIM,
  WEB_OVERLAY_MIN_DIM,
  WEB_OVERLAY_RESTORE_SIZE,
  clampWebOverlayPos,
  readWebOverlayMinimized,
  readWebOverlayPos,
  readWebOverlayRestorePos,
  writeWebOverlayMinimized,
  writeWebOverlayPos,
  writeWebOverlayRestorePos,
} from "./web-overlay-layout.ts";

interface DesktopOverlayBridge {
  status?: () => Promise<{ supported: boolean; visible: boolean; initialized?: boolean }>;
  show?: (options?: { pluginId?: string; width?: number; height?: number }) => Promise<unknown>;
  hide?: () => Promise<unknown>;
  setIgnoreMouse?: (ignore: boolean) => void;
  moveBy?: (dx: number, dy: number) => void;
  setBounds?: (bounds: { x?: number; y?: number; width?: number; height?: number }) => void;
  focusMain?: () => void;
  onPowerState?: (cb: (state: { onBattery?: boolean; sleeping?: boolean }) => void) => () => void;
  onWakeShortcut?: (cb: () => void) => () => void;
  onCursor?: (cb: (pos: { dx: number; dy: number }) => void) => () => void;
}
const desktopOverlayBridge = (): DesktopOverlayBridge | undefined =>
  typeof window !== "undefined" ? (window as unknown as { piDesktopOverlay?: DesktopOverlayBridge }).piDesktopOverlay : undefined;

const viewFailures = createHostedViewFailureTracker({ show: showToast, dismiss: dismissToast });
const viewFailed = viewFailures.failed;
const viewRecovered = viewFailures.recovered;

interface HostedCallbacks { current: { openPanel?(alias: string): void; sendMessage?(text: string): Promise<void>; abort?(): Promise<void> } }

function HostedFrame({ card, mount, panelKind, update, open, openWorkspaceFile, sendMessage, fillComposer, attachSelectionRef, reportContext, reconnect, abort }: {
  card: HostedPluginCard; mount: HostedMount; panelKind?: string; update?: unknown;
  open(kind: string, id: string, title: string): void; openWorkspaceFile?(path: string, options?: WorkbenchOpenFileOptions): boolean; sendMessage(text: string): Promise<void>; fillComposer?(text: string): void; attachSelectionRef?(input: SelectionReferenceInput, options?: AttachSelectionRefOptions): Promise<SelectionReference>; reportContext?(context: TabContextReport | null): void; reconnect(): void; abort?(): Promise<void>;
}) {
  const container = useRef<HTMLDivElement>(null);
  const iframe = useRef<HTMLIFrameElement>(null);
  const adapter = useRef<FrameAdapter | null>(null);
  const viewClient = useRef<HostedViewClient | null>(null);
  const ready = useRef<Promise<unknown>>(Promise.resolve());
  const callbacks = useRef({ open, openWorkspaceFile, sendMessage, fillComposer, attachSelectionRef, reportContext, reconnect, abort }); callbacks.current = { open, openWorkspaceFile, sendMessage, fillComposer, attachSelectionRef, reportContext, reconnect, abort };
  const owner = useRef({}).current;
  const mounted = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const fail = useRef((_cause: unknown) => {});
  const retry = useRef(() => {});
  fail.current = cause => {
    viewFailed(card, owner, mount.locale, cause, () => retry.current());
    reportError(cause, { stage: "hosted_view", pluginId: card.pluginId });
  };
  retry.current = () => {
    // A frame that never finished mounting has nothing to resume: mount it again.
    if (!mounted.current) { setAttempt(value => value + 1); return; }
    try { viewClient.current?.retry(); } catch (cause) { fail.current(cause); }
  };
  useEffect(() => () => viewRecovered(card.pluginId, owner), [card.pluginId, owner]);
  const [presentation, setPresentation] = useState<{ title: string }>();
  const [height, setHeight] = useState(240); // Compatibility fallback for unnegotiated frames.
  const standaloneOverlay = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("desktopOverlay") === "1";
  const isWebOverlay = mount.kind === "overlay" && !standaloneOverlay;
  const [overlaySize, setOverlaySize] = useState<{ width: number; height: number }>({ width: 184, height: 216 });
  const overlaySizeRef = useRef(overlaySize); overlaySizeRef.current = overlaySize;
  const [overlayPos, setOverlayPos] = useState<{ x: number; y: number }>(() => readWebOverlayPos(card.pluginId, 184, 216));
  const overlayPosRef = useRef(overlayPos); overlayPosRef.current = overlayPos;
  const [overlayMinimized, setOverlayMinimized] = useState<boolean>(() => isWebOverlay && readWebOverlayMinimized(card.pluginId));
  const overlayMinimizedRef = useRef(overlayMinimized); overlayMinimizedRef.current = overlayMinimized;
  const [restorePos, setRestorePos] = useState<{ x: number; y: number }>(() => readWebOverlayRestorePos(card.pluginId));
  const restorePosRef = useRef(restorePos); restorePosRef.current = restorePos;
  const [restoreDragging, setRestoreDragging] = useState(false);
  const restoreGesture = useRef<{ pointerId: number; pointerType: string; startClientX: number; startClientY: number; startX: number; startY: number; moved: boolean } | null>(null);
  const suppressRestoreClick = useRef(false);
  const [currentTheme, setTheme] = useState(theme);
  const tracksSafeArea = mount.kind === "workspace" || mount.kind === "editor";
  const workspaceAssetBase = card.workspaceAssetPrefix ? `${card.workspaceAssetPrefix}/${encodeURIComponent(mount.sessionId)}` : undefined;
  const [safeAreaInsets, setSafeAreaInsets] = useState<HostedSafeAreaInsets>(() => ({ ...ZERO_SAFE_AREA_INSETS }));
  const [reportedEntityId, setReportedEntityId] = useState<string | null>(null);
  useEffect(() => {
    setReportedEntityId(null);
  }, [mount.sessionId, card.pluginId, mount.kind, mount.contentId]);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(theme()));
    observer.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!tracksSafeArea) return;
    const panel = container.current?.closest("[data-sidebar-right-session]") ?? null;
    const sync = (next: HostedSafeAreaInsets) => setSafeAreaInsets(previous => sameSafeAreaInsets(previous, next) ? previous : next);
    sync(readSafeAreaInsets(panel));
    if (!panel) return;
    const onSafeArea = (event: Event) => {
      const detail = (event as CustomEvent<Partial<HostedSafeAreaInsets> | undefined>).detail;
      sync(detail ? normalizeSafeAreaInsets(detail) : readSafeAreaInsets(panel));
    };
    panel.addEventListener(SAFE_AREA_CHANGE_EVENT, onSafeArea);
    return () => panel.removeEventListener(SAFE_AREA_CHANGE_EVENT, onSafeArea);
  }, [tracksSafeArea]);
  useEffect(() => {
    if (!iframe.current || card.generation === undefined) return;
    const identity: HostedViewIdentity = { pluginId: card.pluginId, generation: card.generation, sessionId: mount.sessionId, mountId: crypto.randomUUID() };
    let alive = true;
    mounted.current = false;
    const report = (cause: unknown) => { if (alive) fail.current(cause); };
    let client: HostedViewClient;
    const frame = new FrameAdapter(iframe.current, identity, async (method, input) => {
      if (!alive) throw new Error("Frame mount cancelled");
      const value = input as Record<string, unknown>;
      if (method === "toolPresentation" && mount.kind === "tool") { setPresentation(toolPresentation(input)); return null; }
      if (method === "resize" && mount.kind === "tool") { setHeight(toolHeight(input)); return null; }
      if (method === "resize" && mount.kind === "overlay") {
        const w = typeof value?.width === "number" && Number.isFinite(value.width) ? Math.min(480, Math.max(120, Math.round(value.width))) : undefined;
        const h = typeof value?.height === "number" && Number.isFinite(value.height) ? Math.min(480, Math.max(120, Math.round(value.height))) : undefined;
        if (w !== undefined || h !== undefined) {
          setOverlaySize(prev => ({ width: w ?? prev.width, height: h ?? prev.height }));
        }
        return null;
      }
      if (method === "notify") { const notice = notification(input); showToast({ tone: notice.level, message: notice.message }); return null; }
      if (method === "reportError") {
        if (!value || typeof value !== "object" || typeof value.message !== "string" || !value.message.trim()) return null;
        const reported = new Error(value.message.slice(0, 400));
        if (typeof value.name === "string" && value.name.trim()) reported.name = value.name.trim().slice(0, 100);
        if (typeof value.stack === "string" && value.stack.trim()) reported.stack = value.stack.slice(0, 4000);
        const rawStage = typeof value.stage === "string" && /^[\w.-]{1,64}$/.test(value.stage) ? value.stage : "hosted_frame";
        const rawCode = typeof value.code === "string" && /^[\w.-]{1,64}$/.test(value.code) ? value.code : undefined;
        const level = value.level === "warning" ? "warning" : "error";
        reportError(reported, {
          stage: rawStage,
          pluginId: identity.pluginId,
          ...(rawCode ? { code: rawCode } : {}),
          level,
        });
        return null;
      }
      if (method === "action") {
        if (typeof value?.action !== "string") throw new Error("Invalid action");
        return hostedApi.action({ sessionId: identity.sessionId, pluginId: identity.pluginId, generation: identity.generation, ...client.capability, action: value.action, input: value.input });
      }
      if ((method === "downloadFile" || method === "downloadDrawing") && ["editor", "workspace"].includes(mount.kind)) { downloadFile(input, card.downloads); return null; }
      if (method === "changed") return client.changed(input);
      if (method === "abort" && callbacks.current.abort) { await callbacks.current.abort(); return null; }
      if (method === "openPanel") {
        if (typeof value?.kind !== "string" || !card.contribution?.panels.includes(value.kind) || typeof value.contentId !== "string") throw new Error("Undeclared panel");
        callbacks.current.open(value.kind, value.contentId, typeof value.title === "string" ? value.title : card.name); return null;
      }
      if (method === "openResource") {
        if (typeof value?.path !== "string" || !value.path.trim()) throw new Error("Invalid resource path");
        const openMode = value.openMode === "auto" || value.openMode === "local" || value.openMode === "remote-proxy" || value.openMode === "source" ? value.openMode : undefined;
        const pluginHint = typeof value.pluginHint === "string" && value.pluginHint.trim() ? value.pluginHint.trim() : undefined;
        const ownerNode = typeof value.ownerNode === "string" && value.ownerNode.trim() ? value.ownerNode.trim() : undefined;
        const returnTo = normalizeReturnBreadcrumb(value.returnTo, card.pluginId) ?? undefined;
        const opened = callbacks.current.openWorkspaceFile?.(value.path.trim(), {
          ...(pluginHint ? { pluginHint } : {}),
          ...(openMode ? { openMode } : {}),
          ...(ownerNode ? { ownerNode } : {}),
          ...(returnTo ? { returnTo } : {}),
        }) ?? false;
        return { opened };
      }
      const validateSelectionRefPayload = (raw: unknown): SelectionReferenceInput => {
        if (mount.kind !== "workspace" && mount.kind !== "editor") {
          throw Object.assign(new Error("Only interactive panels may attach selection references"), { code: "plugin_unauthorized", status: 403 });
        }
        if (!card.selectionReferences) {
          throw Object.assign(new Error("Plugin is not authorized for selection references"), { code: "plugin_unauthorized", status: 403 });
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw Object.assign(new Error("Selection reference payload must be an object"), { code: "invalid_selection", status: 400 });
        }
        const record = raw as Record<string, unknown>;
        if (record.pluginId !== undefined && record.pluginId !== identity.pluginId) {
          throw Object.assign(new Error("Plugin identity mismatch: cannot attach a selection reference for another plugin"), { code: "plugin_impersonation", status: 403 });
        }
        if (record.sessionId !== undefined && record.sessionId !== identity.sessionId) {
          throw Object.assign(new Error("Session identity mismatch"), { code: "session_mismatch", status: 403 });
        }
        if (record.panelKind !== undefined) {
          const declared = card.contribution?.panels ?? [];
          const prefix = `hosted:${identity.pluginId}:`;
          const validPanel = typeof record.panelKind === "string" && (
            declared.includes(record.panelKind)
            || (record.panelKind.startsWith(prefix) && declared.includes(record.panelKind.slice(prefix.length)))
          );
          if (!validPanel) {
            throw Object.assign(new Error("Panel kind does not belong to this plugin"), { code: "plugin_impersonation", status: 403 });
          }
        }
        const checked = sanitizeSelectionReferenceInput(record);
        if (!checked.ok) {
          throw Object.assign(new Error(checked.message), { code: checked.code, status: checked.code === "path_outside_workspace" ? 403 : 400 });
        }
        return {
          ...checked.value,
          panelKind: checked.value.panelKind ?? panelKind,
          contentId: checked.value.contentId ?? mount.contentId,
        };
      };
      if (method === "sendMessage" && typeof value?.text === "string") { await callbacks.current.sendMessage(value.text); return null; }
      if (method === "attachSelectionRef") {
        const refInput = validateSelectionRefPayload(value);
        let draftText: string | undefined;
        if (value?.draftText !== undefined) {
          if (typeof value.draftText !== "string" || value.draftText.length > 8_000) {
            throw Object.assign(new Error("Invalid composer draft"), { code: "invalid_selection", status: 400 });
          }
          if (value.draftText.trim()) draftText = value.draftText;
        }
        if (!callbacks.current.attachSelectionRef) {
          throw Object.assign(new Error("The composer is unavailable"), { code: "restore_failed", status: 409 });
        }
        const ref = await callbacks.current.attachSelectionRef(refInput, draftText ? { draftText } : undefined);
        return { ref };
      }
      if (method === "fillComposer") {
        if (value?.selectionRef !== undefined) {
          const refInput = validateSelectionRefPayload(value.selectionRef);
          let draftText: string | undefined;
          if (value.text !== undefined) {
            if (typeof value.text !== "string" || value.text.length > 8_000) {
              throw Object.assign(new Error("Invalid composer draft"), { code: "invalid_selection", status: 400 });
            }
            if (value.text.trim()) draftText = value.text;
          }
          if (!callbacks.current.attachSelectionRef) {
            throw Object.assign(new Error("The composer is unavailable"), { code: "restore_failed", status: 409 });
          }
          const ref = await callbacks.current.attachSelectionRef(refInput, draftText ? { draftText } : undefined);
          return { ref };
        }
        if (!callbacks.current.fillComposer) throw new Error("Unsupported frame host method: fillComposer");
        if (typeof value?.text !== "string" || !value.text.trim() || value.text.length > 8_000) throw new Error("Invalid composer draft");
        callbacks.current.fillComposer(value.text); return null;
      }
      if (method === "reportContext") {
        if (input === null) {
          setReportedEntityId(null);
          callbacks.current.reportContext?.(null);
          return null;
        }
        if (!value || typeof value !== "object") throw new Error("Invalid tab context");
        const detail = typeof value.detail === "string" ? value.detail.slice(0, 200) : undefined;
        const reference = typeof value.reference === "string" ? value.reference.slice(0, 2_000) : undefined;
        const selectionRef = value.selectionRef !== undefined ? validateSelectionRefPayload(value.selectionRef) : undefined;
        const nextEntityId = typeof value.entityId === "string" && value.entityId.trim()
          ? value.entityId.trim().slice(0, 512)
          : null;
        setReportedEntityId(nextEntityId);
        callbacks.current.reportContext?.(detail || reference || selectionRef
          ? { ...(detail ? { detail } : {}), ...(reference ? { reference } : {}), ...(selectionRef ? { selectionRef } : {}) }
          : null);
        return null;
      }
      if (method === "toggleComposer") {
        const target = container.current?.closest("[data-sidebar-right-session]") ?? window;
        target.dispatchEvent(new CustomEvent(HOSTED_TOGGLE_COMPOSER_EVENT, { bubbles: true }));
        return null;
      }
      if (method === "pointerActivity") {
        const target = container.current?.closest("[data-sidebar-right-session]") ?? window;
        target.dispatchEvent(new CustomEvent(HOSTED_POINTER_ACTIVITY_EVENT, { bubbles: true }));
        return null;
      }
      if (method === "desktopOverlayStatus" && card.overlay) {
        const bridge = desktopOverlayBridge();
        if (bridge?.status) return await bridge.status();
        return { supported: false, visible: !overlayMinimizedRef.current, webOverlay: true };
      }
      if (method === "desktopOverlayShow" && card.overlay) {
        const bridge = desktopOverlayBridge();
        if (bridge?.show) {
          const width = typeof value?.width === "number" && Number.isFinite(value.width) ? value.width : undefined;
          const height = typeof value?.height === "number" && Number.isFinite(value.height) ? value.height : undefined;
          return await bridge.show({ pluginId: identity.pluginId, ...(width ? { width } : {}), ...(height ? { height } : {}) });
        }
        writeWebOverlayMinimized(identity.pluginId, false);
        setOverlayMinimized(false);
        return { ok: true, visible: true };
      }
      if (method === "desktopOverlayHide" && card.overlay) {
        const bridge = desktopOverlayBridge();
        if (bridge?.hide) return await bridge.hide();
        writeWebOverlayMinimized(identity.pluginId, true);
        setOverlayMinimized(true);
        return { ok: true, visible: false };
      }
      if (method === "desktopOverlayIgnoreMouse" && mount.kind === "overlay") {
        desktopOverlayBridge()?.setIgnoreMouse?.(Boolean(value?.ignore));
        return null;
      }
      if (method === "desktopOverlayMoveBy" && mount.kind === "overlay") {
        const dx = typeof value?.dx === "number" && Number.isFinite(value.dx) ? value.dx : 0;
        const dy = typeof value?.dy === "number" && Number.isFinite(value.dy) ? value.dy : 0;
        const bridge = desktopOverlayBridge();
        if (bridge?.moveBy) {
          bridge.moveBy(dx, dy);
        } else if (isWebOverlay) {
          const size = overlaySizeRef.current;
          const prev = overlayPosRef.current;
          const next = clampWebOverlayPos(prev.x + dx, prev.y + dy, size.width, size.height);
          overlayPosRef.current = next;
          if (container.current) {
            container.current.style.left = `${next.x}px`;
            container.current.style.top = `${next.y}px`;
          }
          writeWebOverlayPos(identity.pluginId, next);
          setOverlayPos(next);
        }
        return null;
      }
      if (method === "desktopOverlaySetBounds" && mount.kind === "overlay") {
        const bounds: { x?: number; y?: number; width?: number; height?: number } = {};
        if (typeof value?.x === "number" && Number.isFinite(value.x)) bounds.x = value.x;
        if (typeof value?.y === "number" && Number.isFinite(value.y)) bounds.y = value.y;
        if (typeof value?.width === "number" && Number.isFinite(value.width)) bounds.width = value.width;
        if (typeof value?.height === "number" && Number.isFinite(value.height)) bounds.height = value.height;
        const bridge = desktopOverlayBridge();
        if (bridge?.setBounds) {
          bridge.setBounds(bounds);
        } else if (bounds.width || bounds.height) {
          const prevSize = overlaySizeRef.current;
          const nextSize = {
            width: Math.min(WEB_OVERLAY_MAX_DIM, Math.max(WEB_OVERLAY_MIN_DIM, Math.round(bounds.width ?? prevSize.width))),
            height: Math.min(WEB_OVERLAY_MAX_DIM, Math.max(WEB_OVERLAY_MIN_DIM, Math.round(bounds.height ?? prevSize.height))),
          };
          setOverlaySize(nextSize);
          if (isWebOverlay) {
            setOverlayPos(prevPos => {
              // Anchor bottom-right when growing/shrinking so the character stays rooted where the user placed it.
              const anchoredX = bounds.x ?? prevPos.x + (prevSize.width - nextSize.width);
              const anchoredY = bounds.y ?? prevPos.y + (prevSize.height - nextSize.height);
              const clamped = clampWebOverlayPos(anchoredX, anchoredY, nextSize.width, nextSize.height);
              writeWebOverlayPos(identity.pluginId, clamped);
              return clamped;
            });
          }
        }
        return null;
      }
      if (method === "desktopOverlayFocusMain" && mount.kind === "overlay") {
        desktopOverlayBridge()?.focusMain?.();
        return null;
      }
      throw new Error(`Unsupported frame host method: ${method}`);
    });
    client = new HostedViewClient(identity, frame, mount, () => callbacks.current.reconnect(), report);
    adapter.current = frame; viewClient.current = client;
    const work = (async () => {
      await client.start();
      if (!alive) throw new Error("Frame mount cancelled");
      client.connecting();
      const initialSafeArea = tracksSafeArea ? readSafeAreaInsets(container.current?.closest("[data-sidebar-right-session]") ?? null) : undefined;
      await frame.connect((mount.kind === "controller" ? card.controllerUrl : card.documentUrl)!, {
        ...mount,
        theme: theme(),
        palette: hostedPalette(),
        ...(initialSafeArea ? { safeAreaInsets: initialSafeArea } : {}),
        ...(workspaceAssetBase ? { workspaceAssetBase } : {}),
        hostUi: { toolCard: true, autoResize: true, notifications: true, downloadFile: true, ...(card.selectionReferences ? { selectionRef: true as const } : {}) },
      });
      client.listen();
      mounted.current = true;
      viewRecovered(card.pluginId, owner);
    })();
    ready.current = work;
    const remove = hostedFrames.add({
      identity,
      ready: work,
      adapter: frame,
      kind: mount.kind,
      contentId: mount.contentId,
      panelKind,
      afterFlush: () => client.flushed(),
      toolCallId: (update as ToolViewProps | undefined)?.call?.toolCallId,
      retire: () => client.close(),
    });
    void work.catch(cause => {
      if (mount.kind === "controller" || mount.kind === "overlay") remove();
      report(cause);
    });
    return () => {
      alive = false; remove(); adapter.current = null; viewClient.current = null;
      callbacks.current.reportContext?.(null);
      // Navigation/tab closure preflushes through FrameRegistry; generation changes freeze first.
      // React has removed/replaced the iframe here, so its realm/pagehide owns remote cleanup.
      // Do not issue a dispose RPC into a destroyed realm and retain a doomed timeout/port.
      void work.catch(() => {}).then(() => client.close()).catch(cause => console.error("Hosted view cleanup did not acknowledge edits", cause)).finally(() => frame.dispose());
    };
  }, [card.pluginId, card.generation, card.documentUrl, card.controllerUrl, workspaceAssetBase, mount.sessionId, mount.kind, mount.contentId, attempt]);
  useEffect(() => {
    void ready.current.then(() => {
      const target = adapter.current;
      // A generation switch freezes and later disposes the old frame, rejecting its pending
      // update after the new frame has recovered. Only the live frame's failures count.
      return target?.call("update", {
        ...mount,
        ...(update as object ?? {}),
        theme: currentTheme,
        palette: hostedPalette(),
        ...(tracksSafeArea ? { safeAreaInsets } : {}),
        ...(workspaceAssetBase ? { workspaceAssetBase } : {}),
      }).catch(cause => { if (adapter.current === target) fail.current(cause); });
    }, () => { /* The mount effect already reported its own failure. */ });
  }, [update, mount.locale, currentTheme, mount.visible, mount.title, mount.focusNodeId, tracksSafeArea, safeAreaInsets, workspaceAssetBase]);
  useEffect(() => {
    if (!card.sessionEvents) return;
    const onActivity = (event: Event) => {
      const detail = (event as CustomEvent<HostedSessionActivityEvent>).detail;
      if (!detail || detail.sessionId !== mount.sessionId) return;
      void ready.current.then(() => adapter.current?.call("sessionActivity", detail)).catch(() => {});
    };
    window.addEventListener("pi:session-activity", onActivity);
    return () => window.removeEventListener("pi:session-activity", onActivity);
  }, [card.sessionEvents, mount.sessionId]);
  useEffect(() => {
    if (mount.kind !== "overlay") return;
    const bridge = desktopOverlayBridge();
    if (bridge) {
      const offPower = bridge.onPowerState?.((state) => {
        void ready.current.then(() => adapter.current?.call("desktopOverlayPower", state)).catch(() => {});
      });
      const offWake = bridge.onWakeShortcut?.(() => {
        void ready.current.then(() => adapter.current?.call("desktopOverlayWake", null)).catch(() => {});
      });
      const offCursor = bridge.onCursor?.((pos) => {
        void ready.current.then(() => adapter.current?.call("desktopOverlayCursor", pos)).catch(() => {});
      });
      return () => { offPower?.(); offWake?.(); offCursor?.(); };
    }
    if (!isWebOverlay) return;
    const onResize = () => {
      setOverlayPos(prev => {
        const size = overlaySizeRef.current;
        return clampWebOverlayPos(prev.x, prev.y, size.width, size.height);
      });
      setRestorePos(prev => clampWebOverlayPos(prev.x, prev.y, WEB_OVERLAY_RESTORE_SIZE, WEB_OVERLAY_RESTORE_SIZE));
    };
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent<{ pluginId?: string }> | undefined)?.detail;
      if (!detail?.pluginId || detail.pluginId === card.pluginId) {
        writeWebOverlayMinimized(card.pluginId, false);
        setOverlayMinimized(false);
      }
    };
    let lastGazeMs = 0;
    const onMouseMove = (ev: MouseEvent) => {
      if (overlayMinimizedRef.current) return;
      const now = Date.now();
      if (now - lastGazeMs < 110) return;
      lastGazeMs = now;
      const pos = overlayPosRef.current;
      const size = overlaySizeRef.current;
      const dx = Math.round(ev.clientX - (pos.x + size.width * 0.5));
      const dy = Math.round(ev.clientY - (pos.y + size.height * 0.5));
      void ready.current.then(() => adapter.current?.call("desktopOverlayCursor", { dx, dy })).catch(() => {});
    };
    const visualViewport = window.visualViewport;
    window.addEventListener("resize", onResize);
    visualViewport?.addEventListener("resize", onResize);
    window.addEventListener("pi:hosted-overlay-restore", onRestore);
    window.addEventListener("mousemove", onMouseMove, { passive: true });
    return () => {
      window.removeEventListener("resize", onResize);
      visualViewport?.removeEventListener("resize", onResize);
      window.removeEventListener("pi:hosted-overlay-restore", onRestore);
      window.removeEventListener("mousemove", onMouseMove);
    };
  }, [mount.kind, isWebOverlay, card.pluginId]);
  useEffect(() => {
    if (!isWebOverlay) return;
    void ready.current.then(() => adapter.current?.call("desktopOverlayPower", { sleeping: overlayMinimized })).catch(() => {});
  }, [isWebOverlay, overlayMinimized]);
  // Failures and notices go to the app toast stack, never inline: the controller is
  // mounted outside the layout, and its retry must stay reachable because it shares
  // the generation barrier with visible editors.
  if (mount.kind === "overlay") {
    const restoreLabel = mount.locale === "zh" ? `显示 ${card.name}` : `Show ${card.name}`;
    const restoreTitle = mount.locale === "zh" ? `显示 ${card.name}（可拖动）` : `Show ${card.name} (draggable)`;
    const onRestorePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0) || restoreGesture.current) return;
      suppressRestoreClick.current = false;
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
      restoreGesture.current = {
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startX: restorePosRef.current.x,
        startY: restorePosRef.current.y,
        moved: false,
      };
    };
    const onRestorePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
      const gesture = restoreGesture.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      const dx = event.clientX - gesture.startClientX;
      const dy = event.clientY - gesture.startClientY;
      const threshold = gesture.pointerType === "touch" ? 6 : 4;
      if (!gesture.moved && Math.hypot(dx, dy) < threshold) return;
      if (!gesture.moved) {
        gesture.moved = true;
        setRestoreDragging(true);
      }
      const next = clampWebOverlayPos(gesture.startX + dx, gesture.startY + dy, WEB_OVERLAY_RESTORE_SIZE, WEB_OVERLAY_RESTORE_SIZE);
      restorePosRef.current = next;
      setRestorePos(next);
    };
    const finishRestoreDrag = (event: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
      const gesture = restoreGesture.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      restoreGesture.current = null;
      try {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {}
      setRestoreDragging(false);
      if (gesture.moved) {
        if (!cancelled) writeWebOverlayRestorePos(card.pluginId, restorePosRef.current);
        suppressRestoreClick.current = true;
      }
    };
    return (
      <>
        <div
          ref={container}
          data-hosted-plugin={card.pluginId}
          data-hosted-overlay=""
          style={standaloneOverlay ? {
            position: "fixed",
            inset: 0,
            width: "100%",
            height: "100%",
            background: "transparent",
          } : {
            position: "fixed",
            left: overlayPos.x,
            top: overlayPos.y,
            width: overlaySize.width,
            height: overlaySize.height,
            zIndex: 55,
            pointerEvents: "none",
            display: overlayMinimized ? "none" : "block",
          }}
        >
          <iframe
            ref={iframe}
            title={`${card.name} overlay`}
            allow={frameAllow(card.frameAllow)}
            style={{ display: "block", width: "100%", height: "100%", border: 0, background: "transparent", pointerEvents: "auto" }}
          />
        </div>
        {isWebOverlay && overlayMinimized && (
          <button
            type="button"
            data-hosted-overlay-restore={card.pluginId}
            data-dragging={restoreDragging ? "" : undefined}
            title={restoreTitle}
            aria-label={restoreLabel}
            onPointerDown={onRestorePointerDown}
            onPointerMove={onRestorePointerMove}
            onPointerUp={event => finishRestoreDrag(event, false)}
            onPointerCancel={event => finishRestoreDrag(event, true)}
            onLostPointerCapture={event => {
              if (restoreGesture.current?.pointerId === event.pointerId) finishRestoreDrag(event, true);
            }}
            onClick={() => {
              if (suppressRestoreClick.current) {
                suppressRestoreClick.current = false;
                return;
              }
              writeWebOverlayMinimized(card.pluginId, false);
              setOverlayMinimized(false);
            }}
            style={{
              position: "fixed",
              left: restorePos.x,
              top: restorePos.y,
              width: WEB_OVERLAY_RESTORE_SIZE,
              height: WEB_OVERLAY_RESTORE_SIZE,
              borderRadius: 999,
              border: "1px solid rgba(148, 163, 184, 0.35)",
              background: currentTheme === "dark" ? "rgba(15, 23, 42, 0.78)" : "rgba(255, 255, 255, 0.86)",
              color: currentTheme === "dark" ? "#f8fafc" : "#0f172a",
              boxShadow: "0 4px 14px rgba(15, 23, 42, 0.16)",
              backdropFilter: "blur(10px)",
              WebkitBackdropFilter: "blur(10px)",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: restoreDragging ? "grabbing" : "grab",
              touchAction: "none",
              userSelect: "none",
              WebkitUserSelect: "none",
              WebkitTapHighlightColor: "transparent",
              zIndex: 55,
              padding: 0,
            }}
          >
            <HostedPluginIcon card={card} size={18} />
          </button>
        )}
      </>
    );
  }
  const revisionEntityId = mount.kind === "editor"
    ? (mount.contentId && mount.contentId !== "workspace" ? mount.contentId : reportedEntityId)
    : mount.kind === "workspace"
      ? reportedEntityId
      : null;
  const showRevisions = (mount.kind === "editor" || mount.kind === "workspace") && Boolean(card.supportsRevisions) && Boolean(revisionEntityId);
  const content = <div ref={container} data-hosted-plugin={card.pluginId} style={{ position: showRevisions ? "relative" : undefined, height: mount.kind === "controller" || mount.kind === "tool" ? "auto" : "100%", minHeight: 0 }}>
    {showRevisions && revisionEntityId && (
      <RevisionToolbar
        key={`${mount.sessionId}:${card.pluginId}:${card.generation ?? 0}:${revisionEntityId}`}
        sessionId={mount.sessionId}
        pluginId={card.pluginId}
        entityId={revisionEntityId}
        locale={mount.locale}
        safeAreaInsets={safeAreaInsets}
        isBusy={() => viewClient.current?.isBusy ?? false}
        isDirty={() => viewClient.current?.isDirty ?? false}
        flush={async () => {
          await ready.current;
          await adapter.current?.call("flush");
          await viewClient.current?.flushed();
        }}
        getAdapter={() => adapter.current}
      />
    )}
    <iframe hidden={mount.kind === "controller"} ref={iframe} title={`${card.name} ${mount.kind}`} allow={mount.kind === "controller" ? undefined : frameAllow(card.frameAllow)} style={{ display: mount.kind === "controller" ? "none" : "block", width: "100%", height: mount.kind === "tool" ? height : "100%", border: 0 }} />
  </div>;
  return mount.kind === "tool" ? <HostedToolCard title={presentation?.title} tool={update as ToolViewProps} locale={mount.locale}>{content}</HostedToolCard> : content;
}
/** Reviewed features the host delegates (iframe `allow`); only the known names, never a value from the plugin itself. */
const FRAME_FEATURES = new Set(["microphone", "clipboard-read", "clipboard-write", "fullscreen"]);
const frameAllow = (features: readonly string[] | undefined) => {
  const allowed = (features ?? []).filter(f => FRAME_FEATURES.has(f));
  return allowed.length ? allowed.join("; ") : undefined;
};
const theme = (): "light" | "dark" => document.body.hasAttribute("data-ds-dark-theme") ? "dark" : "light";
const paletteTokens: Record<keyof HostedPalette, string> = {
  background: "bg-layer-1", surface: "bg-layer-2", text: "label-primary", muted: "label-secondary",
  border: "border-l3", hover: "interactive-bg-hover-solid", accent: "button-primary-fill",
  accentText: "label-primary-foreground", danger: "state-error-primary",
};
function hostedPalette(): HostedPalette {
  const style = getComputedStyle(document.body);
  return Object.fromEntries(Object.entries(paletteTokens).map(([key, token]) => [key, style.getPropertyValue(`--dsw-alias-${token}`).trim()])) as unknown as HostedPalette;
}

function hostedCommandFromCard(card: HostedPluginCard) {
  const rawSegment = (card.pluginId.split("/").at(-1) ?? card.pluginId)
    .replace(/^pi-(?:webapp-)?/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const nameSlug = card.name
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const name = rawSegment || nameSlug;
  if (!name) return undefined;
  const aliases = [nameSlug, card.name.toLowerCase().replace(/\s+/g, "")].filter(
    (alias, index, all) => alias && alias !== name && /^[a-z0-9-_]+$/i.test(alias) && all.indexOf(alias) === index,
  );
  return {
    name,
    ...(aliases.length ? { aliases } : {}),
    section: "tools" as const,
    acceptsArgs: true,
    hint: {
      zh: `　输入需求用 ${card.name} 生成，或直接回车打开面板…`,
      en: `  Describe what to create in ${card.name}, or press Enter to open…`,
    },
  };
}

function definition(card: HostedPluginCard, reconnect: () => void, callbacks: HostedCallbacks): LoadedPlugin {
  const contribution = card.contribution!;
  const panelKind = (kind: string) => `hosted:${card.pluginId}:${kind}`;
  const declarative = card.frontendMode === "declarative";
  const command = hostedCommandFromCard(card);
  const icon = (props: { size?: number }) => <HostedPluginIcon card={card} {...props} />;
  const fileHandlers = contribution.fileHandlers?.map(handler => ({
    extensions: handler.extensions,
    mode: handler.mode,
    kind: panelKind(handler.panelKind ?? contribution.panelAlias.kind),
    label: contribution.entry.label,
    icon,
  }));
  const hideEntry = Boolean(contribution.entry.hidden) || contribution.panels.length === 0;
  return { id: card.pluginId, instanceId: `${card.pluginId}/${card.generation}`, definition: {
    id: card.pluginId, apiVersion: 1, activate() {},
    artifactTools: contribution.artifactTools,
    workbench: {
      apiVersion: 1,
      ...(!hideEntry ? {
        entry: { ...contribution.entry, kind: panelKind(contribution.entry.kind), ...(command ? { command } : {}), icon,
          artwork: hostedPluginArtwork(card) },
        async onCommand(args, host) {
          const entryKind = panelKind(contribution.entry.kind);
          const title = typeof contribution.entry.label === "string" ? contribution.entry.label : contribution.entry.label[host.locale];
          host.open(entryKind, "workspace", title);
          const prompt = args.trim();
          if (prompt && host.sendMessage) {
            const instruction = host.locale === "zh"
              ? `请使用 ${card.name} 工具完成以下任务：\n${prompt}`
              : `Use ${card.name} to complete the following request:\n${prompt}`;
            await host.sendMessage(instruction);
          }
        },
      } : {}),
      ...(fileHandlers?.length ? { fileHandlers } : {}),
      panels: contribution.panels.map(kind => ({
        kind: panelKind(kind),
        title: (contentId, fallback) => {
          const filePath = parseHostedFileTabPath(contentId);
          return filePath ? <><FileTypeIcon path={filePath} size={16} /><span>{fallback}</span></> : fallback;
        },
        component: (props: WorkbenchPanelProps) => {
          const filePath = parseHostedFileTabPath(props.contentId) ?? undefined;
          const mount = {
            kind: (kind === contribution.entry.kind ? "workspace" : "editor") as "workspace" | "editor",
            sessionId: props.session.sessionId,
            contentId: props.contentId,
            ...(filePath ? { filePath } : {}),
            ...(props.focusNodeId ? { focusNodeId: props.focusNodeId } : {}),
            title: props.title,
            visible: props.visible,
            locale: props.locale,
            theme: theme(),
          };
          return declarative
            ? <HostedDeclarativeViewRenderer card={card} mount={mount} open={(nextKind, id, title) => props.open(panelKind(nextKind), id, title)} sendMessage={props.sendMessage} fillComposer={props.visible ? props.fillComposer : undefined} renderMarkdown={props.renderMarkdown} />
            : <HostedFrame card={card} reconnect={reconnect} abort={() => callbacks.current.abort?.() ?? Promise.reject(new Error("Abort unavailable"))}
              mount={mount} panelKind={panelKind(kind)} open={(nextKind, id, title) => props.open(panelKind(nextKind), id, title)} openWorkspaceFile={props.openWorkspaceFile} sendMessage={props.sendMessage} fillComposer={props.visible ? props.fillComposer : undefined} attachSelectionRef={props.visible ? props.attachSelectionRef : undefined} reportContext={props.reportContext} />;
        },
      })),
      toolViews: contribution.toolViews.length ? [{ tools: contribution.toolViews, component: (props: ToolViewProps) => props.session
        ? (declarative
          ? <HostedDeclarativeViewRenderer card={card} mount={{ kind: "tool", sessionId: props.session.sessionId, locale: props.locale, theme: theme() }} tool={props} open={(_nextKind, id) => props.openPanel(`${contribution.panelAlias.prefix}${id}`)} sendMessage={props.sendMessage} renderMarkdown={props.renderMarkdown} />
          : <HostedToolFrame key={hostedFrames.incarnation(props.session.sessionId, props.call.toolCallId)} card={card} reconnect={reconnect} abort={() => callbacks.current.abort?.() ?? Promise.reject(new Error("Abort unavailable"))}
            sessionId={props.session.sessionId} locale={props.locale} call={props.call} result={props.result} running={props.running}
            panelPrefix={contribution.panelAlias.prefix} openPanel={props.openPanel} sendMessage={props.sendMessage} />)
        : null }] : [],
      resolvePanel: id => id.startsWith(contribution.panelAlias.prefix) ? { kind: panelKind(contribution.panelAlias.kind), contentId: id.slice(contribution.panelAlias.prefix.length), title: contribution.panelAlias.title } : null,
    },
  } };
}
const HostedToolFrame = memo(function HostedToolFrame({
  card,
  reconnect,
  abort,
  sessionId,
  locale,
  call,
  result,
  running,
  panelPrefix,
  openPanel,
  sendMessage,
}: {
  card: HostedPluginCard;
  reconnect: () => void;
  abort: () => Promise<void>;
  sessionId: string;
  locale: "zh" | "en";
  call: ToolViewProps["call"];
  result: ToolViewProps["result"];
  running: boolean;
  panelPrefix: string;
  openPanel: ToolViewProps["openPanel"];
  sendMessage: ToolViewProps["sendMessage"];
}) {
  const mount = useMemo(
    () => ({ kind: "tool" as const, sessionId, locale, theme: theme() }),
    [sessionId, locale],
  );
  const update = useMemo(
    () => ({ call, result, running }),
    [call, result, running],
  );
  const handleOpen = useCallback(
    (_nextKind: string, id: string) => openPanel(`${panelPrefix}${id}`),
    [openPanel, panelPrefix],
  );
  return (
    <HostedFrame
      card={card}
      reconnect={reconnect}
      abort={abort}
      mount={mount}
      update={update}
      open={handleOpen}
      sendMessage={sendMessage}
    />
  );
});

/** The v1 runtime is untouched. Hosted frames and declarative views are adapted into existing workbench rendering slots. */
export function useHostedPlugins(connected: boolean, sessionId: string | undefined, generation: number, callbacks: HostedCallbacks, locale: "zh" | "en") {
  const [cards, setCards] = useState<HostedPluginCard[]>([]);
  const [cardsById, setCardsById] = useState<ReadonlyMap<string, HostedPluginCard>>(() => new Map());
  const cardsRef = useRef<HostedPluginCard[]>(cards); cardsRef.current = cards;
  const recovery = useHostedReconciliation({ sessionId, locale, openRecovered: (pluginId, contentId) => {
    const prefix = cardsRef.current.find(card => card.pluginId === pluginId)?.contribution?.panelAlias.prefix;
    if (prefix) callbacks.current.openPanel?.(`${prefix}${contentId}`);
  } });
  const [approvals, setApprovals] = useState<HostedExecuteApproval[]>([]);
  const [inactivePlugins, setInactivePlugins] = useState<string[]>([]);
  const [catalogOffline, setCatalogOffline] = useState(false);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const reconnect = useMemo(() => () => setRevision(value => value + 1), []);
  const hasSession = Boolean(sessionId);
  useEffect(() => {
    if (!connected || !hasSession) { setCards([]); setCardsById(new Map()); setCatalogOffline(false); setCatalogLoaded(false); return; }
    let alive = true; const abort = new AbortController();
    window.addEventListener("pi:hosted-catalog-changed", reconnect);
    void hostedApi.catalog(abort.signal).then(catalog => { if (alive) {
      setCards(previous => retainHostedCards(catalog.plugins, previous));
      setCardsById(previous => {
        if (
          previous.size === catalog.plugins.length
          && catalog.plugins.every(card => {
            const old = previous.get(card.pluginId);
            return old !== undefined && JSON.stringify(old) === JSON.stringify(card);
          })
        ) {
          return previous;
        }
        return new Map(catalog.plugins.map(card => [card.pluginId, card]));
      });
      setCatalogOffline(Boolean(catalog.offline));
      setCatalogLoaded(true);
      const nextApprovals = catalog.approvals ?? [];
      setApprovals(previous =>
        previous.length === nextApprovals.length
        && (previous.length === 0 || JSON.stringify(previous) === JSON.stringify(nextApprovals))
          ? previous
          : nextApprovals
      );
      // Only authoritative disabled/uninstalled state retires owned tabs. Pending
      // updates and failed reads must leave the mounted editor and undo intact.
      if (!catalog.offline) {
        const nextInactive = catalog.plugins.filter(card => !card.installed || !card.enabled).map(card => card.pluginId);
        setInactivePlugins(previous =>
          previous.length === nextInactive.length && previous.every((id, index) => id === nextInactive[index])
            ? previous
            : nextInactive
        );
      }
      setError("");
    } }).catch(() => { /* Read failures are owned by the plugin management page; a global banner would only repeat them outside the layout. Previous cards stay mounted. */ });
    return () => { alive = false; abort.abort(); window.removeEventListener("pi:hosted-catalog-changed", reconnect); };
  }, [connected, hasSession, generation, revision, reconnect]);
  const standaloneDesktopOverlay = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("desktopOverlay") === "1";
  const requestedOverlayPlugin = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("overlayPlugin") : null;
  const hasDesktopOverlay = Boolean(desktopOverlayBridge());
  const prevOverlayIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (standaloneDesktopOverlay || !hasDesktopOverlay || !connected || !hasSession || !catalogLoaded || catalogOffline) return;
    const bridge = desktopOverlayBridge();
    if (!bridge) return;
    const activeOverlayIds = cards.filter(card => card.installed && card.enabled && card.overlay).map(card => card.pluginId);
    if (prevOverlayIds.current === null) {
      prevOverlayIds.current = new Set(activeOverlayIds);
      if (activeOverlayIds.length === 0) {
        void bridge.hide?.();
      } else {
        void bridge.status?.().then(st => {
          if (st?.supported && !st.visible && st.initialized === false) {
            void bridge.show?.({ pluginId: activeOverlayIds[0] });
          }
        }).catch(() => {});
      }
      return;
    }
    const prev = prevOverlayIds.current;
    const newlyEnabled = activeOverlayIds.find(id => !prev.has(id));
    prevOverlayIds.current = new Set(activeOverlayIds);
    if (newlyEnabled) {
      void bridge.show?.({ pluginId: newlyEnabled });
    } else if (activeOverlayIds.length === 0 && prev.size > 0) {
      void bridge.hide?.();
    }
  }, [cards, connected, hasSession, catalogLoaded, catalogOffline, standaloneDesktopOverlay, hasDesktopOverlay]);
  const definitions = useRef(new WeakMap<HostedPluginCard, LoadedPlugin>());
  const plugins = useMemo(() => cards.map(card => {
    let loaded = definitions.current.get(card);
    if (!loaded) { loaded = definition(card, reconnect, callbacks); definitions.current.set(card, loaded); }
    return loaded;
  }), [cards, reconnect, callbacks]);
  const controllers = connected && sessionId ? cards.filter(card => card.frontendMode !== "declarative" && card.controllerUrl).map(card => <HostedFrame key={`${sessionId}/${card.pluginId}/${card.generation}`} card={card} reconnect={reconnect}
    abort={() => callbacks.current.abort?.() ?? Promise.reject(new Error("Abort unavailable"))} mount={{ kind: "controller", sessionId, locale, theme: theme() }} open={(_kind, id) => callbacks.current.openPanel?.(`${card.contribution!.panelAlias.prefix}${id}`)} sendMessage={async text => { if (!callbacks.current.sendMessage) throw new Error("Composer unavailable"); await callbacks.current.sendMessage(text); }} />) : null;
  const mountOverlaysHere = standaloneDesktopOverlay || !hasDesktopOverlay;
  const overlays = connected && sessionId && mountOverlaysHere
    ? cards.filter(card => card.frontendMode !== "declarative" && card.overlay && card.documentUrl && (!requestedOverlayPlugin || card.pluginId === requestedOverlayPlugin)).map(card => <HostedFrame key={`overlay:${sessionId}/${card.pluginId}/${card.generation}`} card={card} reconnect={reconnect}
    abort={() => callbacks.current.abort?.() ?? Promise.reject(new Error("Abort unavailable"))} mount={{ kind: "overlay", sessionId, locale, theme: theme() }} open={(_kind, id) => callbacks.current.openPanel?.(`${card.contribution!.panelAlias.prefix}${id}`)} sendMessage={async text => { if (!callbacks.current.sendMessage) throw new Error("Composer unavailable"); await callbacks.current.sendMessage(text); }} />)
    : null;
  const decide = useCallback((id: string, decision: "allow" | "deny") => {
    void hostedApi.decide(id, decision).then(catalog => setApprovals(catalog.approvals ?? [])).catch(cause => setError(String(cause)));
  }, []);
  return { plugins: connected ? plugins : [], cardsById, catalogOffline, inactivePlugins, recovery, controllers, overlays, error, approvals, decide };
}
