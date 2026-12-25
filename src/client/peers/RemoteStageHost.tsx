import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FleetSnapshotView, PeerFleetMachineView, PeerStageOpenResult } from "../../contracts/fleet.ts";
import { textFor, useLocale } from "#ui/locale/preference.ts";
import { useThemePreference } from "#ui/theme/preference.ts";
import { parseChildMessage, type PiStageParentMessage } from "./embedded-stage.ts";
import {
  isStageOpenableMachine,
  markStageLegacy,
  markStageReady,
  orderStagesForMount,
  pruneUnavailableStages,
  resolveWarmStageCommand,
  updateStageState,
  upsertWarmStage,
  type RemoteStageEntry,
} from "./remote-stage-lru.ts";
import styles from "./RemoteStageHost.module.css";

const STAGE_READY_TIMEOUT_MS = 3_000;

export interface RemoteStageTarget {
  peerId: string;
  workspaceId?: string;
  sessionId?: string;
  path?: string | null;
  newSessionWorkspaceId?: string;
  newSessionRequestId?: string | number;
  selectionSeq?: number;
}

export interface RemoteStageStateUpdate {
  peerId: string;
  workspaceId: string | null;
  sessionId: string | null;
  title: string;
  idle: boolean;
  pendingApprovalCount: number;
  phase?: "ready" | "state";
}

export interface RemoteStageHostProps {
  activeTarget: RemoteStageTarget | null;
  fleet: FleetSnapshotView;
  openPeerStage(input: { peerId: string; workspaceId?: string; sessionId?: string }): Promise<PeerStageOpenResult>;
  onBackToLocal(): void;
  onStageStateChange?(state: RemoteStageStateUpdate): void;
}

function isSafeHttpUrl(raw: string | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function matchesOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function isMachineAvailable(machine: PeerFleetMachineView | undefined): machine is PeerFleetMachineView {
  return isStageOpenableMachine(machine);
}

function openExternal(url: string | undefined): void {
  if (!isSafeHttpUrl(url)) return;
  window.open(url, "_blank", "noopener,noreferrer");
}

function formatLinkLabel(linkType: string | undefined): string {
  if (!linkType) return "";
  if (linkType === "p2p" || linkType === "direct") return "P2P";
  if (linkType === "relay") return "Relay";
  return linkType;
}

function useEffectiveTheme(): "light" | "dark" {
  const preference = useThemePreference();
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)").matches : false,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemDark(media.matches);
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  return preference === "system" ? (systemDark ? "dark" : "light") : preference;
}

export function RemoteStageHost({
  activeTarget,
  fleet,
  openPeerStage,
  onBackToLocal,
  onStageStateChange,
}: RemoteStageHostProps) {
  const locale = useLocale();
  const effectiveTheme = useEffectiveTheme();
  const [entries, setEntries] = useState<RemoteStageEntry[]>([]);
  const [openingPeerId, setOpeningPeerId] = useState<string | null>(null);
  const [openErrors, setOpenErrors] = useState<Record<string, string>>({});

  const iframeRefs = useRef<Map<string, HTMLIFrameElement>>(new Map());
  const readyTimersRef = useRef<Map<string, { url: string; timer: ReturnType<typeof setTimeout> }>>(new Map());
  const pendingCommandsRef = useRef<Map<string, PiStageParentMessage>>(new Map());
  const lastCommandKeysRef = useRef<Map<string, string>>(new Map());
  const lastSelectionSeqRef = useRef<Map<string, number>>(new Map());
  const openSeqRef = useRef(0);

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const fleetRef = useRef(fleet);
  fleetRef.current = fleet;
  const activePeerIdRef = useRef<string | null>(activeTarget?.peerId ?? null);
  activePeerIdRef.current = activeTarget?.peerId ?? null;
  const openPeerStageRef = useRef(openPeerStage);
  openPeerStageRef.current = openPeerStage;
  const onStageStateChangeRef = useRef(onStageStateChange);
  onStageStateChangeRef.current = onStageStateChange;
  const themeRef = useRef(effectiveTheme);
  themeRef.current = effectiveTheme;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const postToStage = useCallback((peerId: string, origin: string, message: PiStageParentMessage): boolean => {
    const frame = iframeRefs.current.get(peerId);
    if (!frame?.contentWindow || !origin) return false;
    frame.contentWindow.postMessage(message, origin);
    return true;
  }, []);

  const clearEntryTimer = useCallback((peerId: string) => {
    const existing = readyTimersRef.current.get(peerId);
    if (!existing) return;
    clearTimeout(existing.timer);
    readyTimersRef.current.delete(peerId);
  }, []);

  // Immediately prune revoked, offline, stopped, or unreachable peers from the warm cache,
  // and flag any warm peer that transitioned to legacy.
  useEffect(() => {
    setEntries((current) => {
      let next = pruneUnavailableStages(current, fleet);
      if (next !== current) {
        const kept = new Set(next.map((entry) => entry.peerId));
        for (const entry of current) {
          if (!kept.has(entry.peerId)) {
            clearEntryTimer(entry.peerId);
            pendingCommandsRef.current.delete(entry.peerId);
            lastCommandKeysRef.current.delete(entry.peerId);
            lastSelectionSeqRef.current.delete(entry.peerId);
          }
        }
      }
      for (const machine of fleet.machines) {
        if (machine.online && machine.webappState === "legacy") {
          next = markStageLegacy(next, machine.nodeId);
        }
      }
      return next;
    });
  }, [fleet, clearEntryTimer]);

  // Manage the 3-second readiness timer for every warm entry waiting on pi-stage:ready.
  useEffect(() => {
    const activeIds = new Set(entries.map((entry) => entry.peerId));
    for (const [peerId, record] of readyTimersRef.current) {
      const entry = entries.find((item) => item.peerId === peerId);
      if (!activeIds.has(peerId) || !entry || entry.ready || entry.legacyFallback || entry.url !== record.url) {
        clearEntryTimer(peerId);
      }
    }
    for (const peerId of pendingCommandsRef.current.keys()) {
      if (!activeIds.has(peerId) && activePeerIdRef.current !== peerId) {
        pendingCommandsRef.current.delete(peerId);
      }
    }
    for (const peerId of lastCommandKeysRef.current.keys()) {
      if (!activeIds.has(peerId) && activePeerIdRef.current !== peerId) {
        lastCommandKeysRef.current.delete(peerId);
        lastSelectionSeqRef.current.delete(peerId);
      }
    }
    for (const entry of entries) {
      if (entry.ready || entry.legacyFallback || readyTimersRef.current.has(entry.peerId)) continue;
      const timer = setTimeout(() => {
        readyTimersRef.current.delete(entry.peerId);
        setEntries((current) => markStageLegacy(current, entry.peerId));
      }, STAGE_READY_TIMEOUT_MS);
      readyTimersRef.current.set(entry.peerId, { url: entry.url, timer });
    }
  }, [entries, clearEntryTimer]);

  useEffect(() => {
    return () => {
      for (const record of readyTimersRef.current.values()) clearTimeout(record.timer);
      readyTimersRef.current.clear();
    };
  }, []);

  // Listen for child stage messages pinned to both event.origin and iframe contentWindow.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      if (!event.source) return;
      const entry = entriesRef.current.find((candidate) => {
        const frame = iframeRefs.current.get(candidate.peerId);
        return Boolean(frame && frame.contentWindow === event.source && event.origin === candidate.origin);
      });
      if (!entry) return;
      const message = parseChildMessage(event.data);
      if (!message) return;

      if (message.type === "pi-stage:ready") {
        clearEntryTimer(entry.peerId);
        setEntries((current) =>
          markStageReady(current, entry.peerId, {
            sessionId: message.sessionId,
            title: message.title,
            idle: message.idle,
          }),
        );
        postToStage(entry.peerId, entry.origin, { type: "pi-stage:set-theme", theme: themeRef.current });
        postToStage(entry.peerId, entry.origin, { type: "pi-stage:set-locale", locale: localeRef.current });
        const pending = pendingCommandsRef.current.get(entry.peerId);
        if (pending) {
          pendingCommandsRef.current.delete(entry.peerId);
          postToStage(entry.peerId, entry.origin, pending);
        }
        onStageStateChangeRef.current?.({
          peerId: entry.peerId,
          workspaceId: entry.workspaceId ?? null,
          sessionId: message.sessionId,
          title: message.title,
          idle: message.idle,
          pendingApprovalCount: entry.pendingApprovalCount ?? 0,
          phase: "ready",
        });
        return;
      }

      if (message.type === "pi-stage:state") {
        setEntries((current) =>
          updateStageState(current, entry.peerId, {
            workspaceId: message.workspaceId,
            sessionId: message.sessionId,
            title: message.title,
            idle: message.idle,
            pendingApprovalCount: message.pendingApprovalCount,
          }),
        );
        onStageStateChangeRef.current?.({
          peerId: entry.peerId,
          workspaceId: message.workspaceId,
          sessionId: message.sessionId,
          title: message.title,
          idle: message.idle,
          pendingApprovalCount: message.pendingApprovalCount,
          phase: "state",
        });
        return;
      }

      if (message.type === "pi-stage:open-external") {
        openExternal(message.url);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [clearEntryTimer, postToStage]);

  // Keep ready warm stages synchronized with host theme and locale changes.
  useEffect(() => {
    for (const entry of entriesRef.current) {
      if (!entry.ready) continue;
      postToStage(entry.peerId, entry.origin, { type: "pi-stage:set-theme", theme: effectiveTheme });
    }
  }, [effectiveTheme, postToStage]);

  useEffect(() => {
    for (const entry of entriesRef.current) {
      if (!entry.ready) continue;
      postToStage(entry.peerId, entry.origin, { type: "pi-stage:set-locale", locale });
    }
  }, [locale, postToStage]);

  const activePeerId = activeTarget?.peerId ?? null;
  const activeWorkspaceId = activeTarget?.workspaceId;
  const activeSessionId = activeTarget?.sessionId;
  const activePath = activeTarget?.path;
  const activeNewSessionWorkspaceId = activeTarget?.newSessionWorkspaceId;
  const activeNewSessionRequestId = activeTarget?.newSessionRequestId;
  const activeSelectionSeq = activeTarget?.selectionSeq;

  const activeMachine = activePeerId ? fleet.machines.find((machine) => machine.nodeId === activePeerId) : undefined;
  const activeAvailable = isMachineAvailable(activeMachine);

  const requestOpenStage = useCallback((
    peerId: string,
    workspaceId: string | undefined,
    sessionId: string | undefined,
    path: string | null | undefined,
  ) => {
    const seq = ++openSeqRef.current;
    setOpeningPeerId(peerId);
    setOpenErrors((current) => {
      if (!(peerId in current)) return current;
      const next = { ...current };
      delete next[peerId];
      return next;
    });

    void openPeerStageRef.current({
      peerId,
      ...(workspaceId ? { workspaceId } : {}),
      ...(sessionId ? { sessionId } : {}),
    })
      .then((result) => {
        if (openSeqRef.current !== seq || activePeerIdRef.current !== peerId) return;
        const latestMachine = fleetRef.current.machines.find((machine) => machine.nodeId === peerId);
        if (!isMachineAvailable(latestMachine)) return;
        if (!isSafeHttpUrl(result.url) || !matchesOrigin(result.url, result.origin)) {
          throw new Error(textFor(localeRef.current, "远端舞台地址无效", "Invalid remote stage URL"));
        }
        const isLegacyMachine = latestMachine.webappState === "legacy";
        const embeddedSupported = isLegacyMachine ? false : result.embeddedSupported;
        setEntries((current) =>
          upsertWarmStage(current, {
            peerId,
            machineName: result.targetMachineName || latestMachine.name,
            url: result.url,
            origin: result.origin,
            linkType: result.linkType,
            rttMs: result.rttMs ?? latestMachine.rttMs,
            embeddedSupported,
            ...(isLegacyMachine || !embeddedSupported ? { legacyFallback: true } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(path !== undefined ? { path } : {}),
          }),
        );
      })
      .catch((cause) => {
        if (openSeqRef.current !== seq || activePeerIdRef.current !== peerId) return;
        pendingCommandsRef.current.delete(peerId);
        lastCommandKeysRef.current.delete(peerId);
        lastSelectionSeqRef.current.delete(peerId);
        const message = cause instanceof Error
          ? cause.message
          : textFor(localeRef.current, "无法打开远端舞台", "Could not open remote stage");
        setOpenErrors((current) => ({ ...current, [peerId]: message }));
      })
      .finally(() => {
        if (openSeqRef.current === seq) setOpeningPeerId((current) => (current === peerId ? null : current));
      });
  }, []);

  // Open cold remote stages or switch sessions inside already-mounted warm stages with zero reload.
  useEffect(() => {
    if (!activePeerId || !activeAvailable) return;
    const warm = entriesRef.current.find((entry) => entry.peerId === activePeerId);
    const decision = resolveWarmStageCommand({
      warm: warm ?? {},
      target: {
        workspaceId: activeWorkspaceId,
        sessionId: activeSessionId,
        path: activePath,
        newSessionWorkspaceId: activeNewSessionWorkspaceId,
        newSessionRequestId: activeNewSessionRequestId,
        selectionSeq: activeSelectionSeq,
      },
      lastCommandKey: lastCommandKeysRef.current.get(activePeerId),
      lastSelectionSeq: lastSelectionSeqRef.current.get(activePeerId),
    });

    if (warm) {
      setOpeningPeerId((current) => (current === activePeerId ? null : current));
      setOpenErrors((current) => {
        if (!(activePeerId in current)) return current;
        const next = { ...current };
        delete next[activePeerId];
        return next;
      });
      setEntries((current) => {
        const index = current.findIndex((entry) => entry.peerId === activePeerId);
        if (index < 0) return current;
        const existing = current[index]!;
        const alreadyTail = index === current.length - 1;
        const sameTarget = (activeWorkspaceId === undefined || existing.workspaceId === activeWorkspaceId)
          && (activeSessionId === undefined || existing.sessionId === activeSessionId)
          && (activePath === undefined || existing.path === activePath);
        if (alreadyTail && sameTarget) return current;
        return upsertWarmStage(current, {
          ...existing,
          ...(activeWorkspaceId !== undefined ? { workspaceId: activeWorkspaceId } : {}),
          ...(activeSessionId !== undefined ? { sessionId: activeSessionId } : {}),
          ...(activePath !== undefined ? { path: activePath } : {}),
        });
      });

      if (decision.command && decision.commandKey) {
        if (decision.shouldDispatch) {
          lastCommandKeysRef.current.set(activePeerId, decision.commandKey);
          if (activeSelectionSeq !== undefined) lastSelectionSeqRef.current.set(activePeerId, activeSelectionSeq);
          if (warm.ready) {
            postToStage(warm.peerId, warm.origin, decision.command);
          } else {
            pendingCommandsRef.current.set(warm.peerId, decision.command);
          }
        } else {
          lastCommandKeysRef.current.set(activePeerId, decision.commandKey);
          if (activeSelectionSeq !== undefined) lastSelectionSeqRef.current.set(activePeerId, activeSelectionSeq);
        }
      }
      return;
    }

    if (decision.command && decision.commandKey && activeNewSessionWorkspaceId) {
      lastCommandKeysRef.current.set(activePeerId, decision.commandKey);
      if (activeSelectionSeq !== undefined) lastSelectionSeqRef.current.set(activePeerId, activeSelectionSeq);
      pendingCommandsRef.current.set(activePeerId, decision.command);
    } else if (decision.commandKey) {
      lastCommandKeysRef.current.set(activePeerId, decision.commandKey);
      if (activeSelectionSeq !== undefined) lastSelectionSeqRef.current.set(activePeerId, activeSelectionSeq);
      pendingCommandsRef.current.delete(activePeerId);
    } else {
      pendingCommandsRef.current.delete(activePeerId);
      lastCommandKeysRef.current.delete(activePeerId);
      lastSelectionSeqRef.current.delete(activePeerId);
    }

    requestOpenStage(activePeerId, activeWorkspaceId, activeSessionId, activePath);
  }, [
    activePeerId,
    activeAvailable,
    activeWorkspaceId,
    activeSessionId,
    activePath,
    activeNewSessionWorkspaceId,
    activeNewSessionRequestId,
    activeSelectionSeq,
    postToStage,
    requestOpenStage,
  ]);

  const activeEntry = activePeerId ? entries.find((entry) => entry.peerId === activePeerId) : undefined;
  const mountOrderRef = useRef<string[]>([]);
  const mountedEntries = useMemo(
    () => orderStagesForMount(entries, mountOrderRef.current),
    [entries],
  );
  useLayoutEffect(() => {
    mountOrderRef.current = mountedEntries.map((entry) => entry.peerId);
  }, [mountedEntries]);
  const activeError = activePeerId ? openErrors[activePeerId] : undefined;
  const bannerMachineName = activeMachine?.name ?? activeEntry?.machineName ?? activePeerId ?? "";
  const bannerLinkLabel = formatLinkLabel(activeMachine?.linkType ?? activeEntry?.linkType);
  const bannerRttMs = activeMachine?.rttMs ?? activeEntry?.rttMs;
  const openUrl = isSafeHttpUrl(activeEntry?.url) ? activeEntry.url : undefined;

  const disconnectedMessage = !activeMachine
    ? textFor(locale, "远端机器已离线或已撤销授权", "Remote machine is offline or revoked")
    : !activeMachine.online
      ? textFor(locale, "远端机器已离线", "Remote machine is offline")
      : textFor(locale, "远端 pi-webapp 未在运行", "Remote pi-webapp is not running");

  return (
    <section className={styles.root} hidden={!activeTarget} aria-label={bannerMachineName || textFor(locale, "远端舞台", "Remote stage")}>
      {activeTarget && (
        <header className={styles.banner}>
          <div className={styles.identity}>
            <span className={activeAvailable ? styles.dotOnline : styles.dotOffline} aria-hidden="true" />
            <strong className={styles.machineName}>{bannerMachineName}</strong>
            {(bannerLinkLabel || typeof bannerRttMs === "number") && (
              <span className={styles.badge}>
                {bannerLinkLabel}
                {bannerLinkLabel && typeof bannerRttMs === "number" ? " · " : ""}
                {typeof bannerRttMs === "number" ? `${Math.round(bannerRttMs)} ms` : ""}
              </span>
            )}
            <span className={styles.contextHint}>
              {textFor(locale, "文件与终端执行于远端磁盘", "Files and terminal run on remote disk")}
            </span>
          </div>
          <div className={styles.actions}>
            {openUrl && (
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => openExternal(openUrl)}
              >
                {textFor(locale, "在系统浏览器中打开", "Open in system browser")}
              </button>
            )}
            <button type="button" className={styles.primaryButton} onClick={onBackToLocal}>
              {textFor(locale, "返回本机", "Back to local")}
            </button>
          </div>
        </header>
      )}

      {activeTarget && activeAvailable && activeEntry?.legacyFallback && (
        <div className={styles.legacyBanner} role="status">
          <span className={styles.legacyText}>
            {textFor(
              locale,
              "远端机器 pi-webapp 版本较旧，暂不支持原生无缝嵌入，请升级远端版本或在系统浏览器中打开",
              "Remote pi-webapp is outdated and does not support seamless embedding yet. Upgrade it or open it in the system browser.",
            )}
          </span>
          {openUrl && (
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => openExternal(openUrl)}
            >
              {textFor(locale, "在系统浏览器中打开", "Open in system browser")}
            </button>
          )}
        </div>
      )}

      <div className={styles.stageViewport}>
        {mountedEntries.map((entry) => {
          const isActive = activeTarget?.peerId === entry.peerId && activeAvailable;
          return (
            <iframe
              key={entry.peerId}
              ref={(node) => {
                if (node) iframeRefs.current.set(entry.peerId, node);
                else iframeRefs.current.delete(entry.peerId);
              }}
              className={styles.iframe}
              src={entry.url}
              title={entry.machineName}
              hidden={!isActive}
              data-peer-id={entry.peerId}
            />
          );
        })}

        {activeTarget && !activeAvailable && (
          <div className={styles.notice} role="alert">
            <p className={styles.noticeTitle}>{disconnectedMessage}</p>
            <button type="button" className={styles.primaryButton} onClick={onBackToLocal}>
              {textFor(locale, "返回本机", "Back to local")}
            </button>
          </div>
        )}

        {activeTarget && activeAvailable && !activeEntry && activeError && (
          <div className={styles.notice} role="alert">
            <p className={styles.noticeTitle}>{activeError}</p>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => requestOpenStage(activeTarget.peerId, activeWorkspaceId, activeSessionId, activePath)}
              >
                {textFor(locale, "重试", "Retry")}
              </button>
              <button type="button" className={styles.primaryButton} onClick={onBackToLocal}>
                {textFor(locale, "返回本机", "Back to local")}
              </button>
            </div>
          </div>
        )}

        {activeTarget && activeAvailable && !activeEntry && !activeError && openingPeerId === activeTarget.peerId && (
          <div className={styles.notice} role="status">
            <p className={styles.noticeTitle}>
              {textFor(locale, "正在连接远端舞台…", "Connecting to remote stage…")}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
