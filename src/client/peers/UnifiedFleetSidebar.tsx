import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import type { FleetSnapshotView, PeerFleetMachineView, PeerSessionSummary } from "#contracts/fleet.ts";
import { sessionTimeLabel } from "#client/workspace/session-time.ts";
import { textFor, useLocale } from "#ui/locale/preference.ts";
import {
  IconCheckOutline14,
  IconChevronDownOutline14,
  IconFolderClose16,
  IconFolderOpen16,
  IconNewChatOutline16,
  IconRightUpOutline16,
} from "#ui/primitives/icons/index.tsx";
import { StateDot } from "#ui/primitives/StateDot.tsx";
import { Tooltip } from "#ui/primitives/Tooltip.tsx";
import { MenuSurface } from "#ui/shared/primitives/MenuSurface.tsx";
import type { RemoteStageTarget } from "./RemoteStageHost.tsx";
import styles from "./UnifiedFleetSidebar.module.css";

export function shouldShowMultiMachineChrome(fleet: FleetSnapshotView): boolean {
  return Boolean(fleet.configured && fleet.machines.length > 0);
}

export function formatMachineDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\.(local|lan)$/i, "");
  return stripped || trimmed;
}

export function resolveRemoteNewSessionWorkspaceId(
  machine: PeerFleetMachineView | undefined,
  preferredWorkspaceId?: string,
): string | null {
  if (!machine?.online || machine.webappState !== "running") return null;
  const workspaces = machine.snapshot?.workspaces ?? [];
  if (workspaces.length === 0) return null;
  if (preferredWorkspaceId) {
    const preferred = workspaces.find((ws) => ws.id === preferredWorkspaceId && ws.available !== false);
    if (preferred) return preferred.id;
  }
  const firstAvailable = workspaces.find((ws) => ws.available !== false);
  return firstAvailable?.id ?? workspaces[0]?.id ?? null;
}

function machineSortRank(machine: PeerFleetMachineView): number {
  if (!machine.online) return 3;
  if (machine.webappState === "running") return 0;
  if (machine.webappState === "legacy") return 1;
  return 2;
}

export function sortFleetMachines(machines: readonly PeerFleetMachineView[]): PeerFleetMachineView[] {
  return [...machines].sort((a, b) => {
    const rankDiff = machineSortRank(a) - machineSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    const rttA = typeof a.rttMs === "number" && Number.isFinite(a.rttMs) ? a.rttMs : Number.POSITIVE_INFINITY;
    const rttB = typeof b.rttMs === "number" && Number.isFinite(b.rttMs) ? b.rttMs : Number.POSITIVE_INFINITY;
    if (rttA !== rttB) return rttA - rttB;
    return a.name.localeCompare(b.name);
  });
}

export function filterActiveRemoteSessions(
  machine: PeerFleetMachineView,
  onlyActive: boolean,
): PeerSessionSummary[] {
  const sessions = machine.snapshot?.sessions ?? [];
  if (!onlyActive) return [...sessions];
  return sessions.filter((session) => !session.idle || session.pendingApprovalCount > 0);
}

function formatLinkLatency(machine: PeerFleetMachineView): string | null {
  if (!machine.online) return null;
  const rawType = machine.linkType?.trim().toLowerCase();
  const label = rawType === "lan"
    ? "LAN"
    : rawType === "p2p" || rawType === "direct"
      ? "P2P"
      : rawType === "relay"
        ? "Relay"
        : machine.linkType?.trim() || "";
  const rtt = typeof machine.rttMs === "number" && Number.isFinite(machine.rttMs)
    ? `${Math.round(machine.rttMs)}ms`
    : "";
  if (label && rtt) return `${label} ${rtt}`;
  return label || rtt || null;
}

function machineBadgeChars(name: string): string {
  const trimmed = formatMachineDisplayName(name);
  if (!trimmed) return "??";
  const chars = [...trimmed];
  const firstCode = chars[0]!.codePointAt(0) ?? 0;
  if (firstCode > 0x7f) return chars.slice(0, 2).join("");
  const words = trimmed.split(/[-_\s.]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${[...words[0]!][0] ?? ""}${[...words[1]!][0] ?? ""}`.toUpperCase();
  }
  return chars.slice(0, 2).join("").toUpperCase();
}

function machineRunningCount(machine: PeerFleetMachineView): number {
  if (!machine.online || machine.webappState !== "running") return 0;
  return machine.snapshot?.sessions.filter((session) => !session.idle).length ?? 0;
}

function machinePendingApprovalCount(fleet: FleetSnapshotView, machine: PeerFleetMachineView): number {
  if (machine.snapshot) return machine.snapshot.pendingApprovals.length;
  return fleet.pendingApprovals.filter((approval) => approval.peerId === machine.nodeId).length;
}

function countActiveRemoteSessions(fleet: FleetSnapshotView): number {
  let total = 0;
  for (const machine of fleet.machines) {
    if (!machine.online || machine.webappState !== "running" || !machine.snapshot) continue;
    total += filterActiveRemoteSessions(machine, true).length;
  }
  return total;
}

function machineStatusState(
  machine: PeerFleetMachineView,
  runningCount: number,
  approvalCount: number,
): "ongoing" | "done" | "warning" | "error" | "idle" {
  if (!machine.online) return "idle";
  if (machine.webappState === "unreachable") return "error";
  if (machine.webappState !== "running") return "warning";
  if (approvalCount > 0) return "warning";
  if (runningCount > 0) return "ongoing";
  return "done";
}

function machineStateHint(machine: PeerFleetMachineView, locale: "zh" | "en"): string | null {
  if (!machine.online) return textFor(locale, "离线", "Offline");
  if (machine.webappState === "stopped") return textFor(locale, "未启动工作台", "Workbench stopped");
  if (machine.webappState === "legacy") return textFor(locale, "需升级", "Upgrade needed");
  if (machine.webappState === "unreachable") return textFor(locale, "不可达", "Unreachable");
  return null;
}

function canOpenMachineStage(machine: PeerFleetMachineView): boolean {
  return machine.online && (machine.webappState === "running" || machine.webappState === "legacy");
}

export interface MachineSwitcherMenuProps {
  fleet: FleetSnapshotView;
  sortedMachines: readonly PeerFleetMachineView[];
  activePeerId: string | null;
  locale: "zh" | "en";
  onSelectLocal: () => void;
  onSelectRemoteMachine: (peerId: string) => void;
  onOpenRemoteInBrowser?: (peerId: string) => void;
  onOpenCoordination?: () => void;
  onClose: (restoreFocus?: boolean) => void;
}

export function MachineSwitcherMenu({
  fleet,
  sortedMachines,
  activePeerId,
  locale,
  onSelectLocal,
  onSelectRemoteMachine,
  onOpenRemoteInBrowser,
  onOpenCoordination,
  onClose,
}: MachineSwitcherMenuProps) {
  const localRaw = fleet.localHostname.trim() || "localhost";
  const localSubtitle = formatMachineDisplayName(localRaw);
  const isLocalActive = activePeerId === null;

  return (
    <div className={styles.menuList}>
      <button
        type="button"
        role="menuitemradio"
        aria-checked={isLocalActive}
        tabIndex={-1}
        className={clsx(styles.menuItem, isLocalActive && styles.menuItemActive)}
        title={textFor(locale, `本机 · ${localRaw}`, `Local · ${localRaw}`)}
        onClick={() => {
          onClose(false);
          onSelectLocal();
        }}
      >
        <StateDot state="done" size={10} />
        <span className={styles.menuItemText}>
          <span className={styles.menuItemTitle}>{textFor(locale, "本机", "This machine")}</span>
          {localSubtitle && <span className={styles.menuItemSubtitle}>{localSubtitle}</span>}
        </span>
        {isLocalActive && (
          <span className={styles.menuCheck} aria-hidden="true">
            <IconCheckOutline14 size={14} />
          </span>
        )}
      </button>

      {sortedMachines.length > 0 && <hr className={styles.menuSeparator} />}

      {sortedMachines.map((machine) => {
        const runningCount = machineRunningCount(machine);
        const approvalCount = machinePendingApprovalCount(fleet, machine);
        const status = machineStatusState(machine, runningCount, approvalCount);
        const latency = formatLinkLatency(machine);
        const hint = machineStateHint(machine, locale);
        const openable = canOpenMachineStage(machine);
        const selected = activePeerId === machine.nodeId;
        const displayName = formatMachineDisplayName(machine.name) || machine.name;
        const tooltip = [machine.name, latency, hint].filter(Boolean).join(" · ");

        return (
          <div key={machine.nodeId} className={clsx(styles.menuRow, !machine.online && styles.menuRowMuted)}>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              tabIndex={-1}
              disabled={!openable}
              className={clsx(styles.menuItem, selected && styles.menuItemActive)}
              title={tooltip}
              onClick={() => {
                if (!openable) return;
                onClose(false);
                onSelectRemoteMachine(machine.nodeId);
              }}
            >
              <StateDot state={status} size={10} />
              <span className={styles.menuItemText}>
                <span className={styles.menuItemTitle}>{displayName}</span>
                {hint && <span className={styles.menuItemSubtitle}>{hint}</span>}
              </span>
              {approvalCount > 0 && (
                <span
                  className={styles.approvalBadge}
                  title={textFor(locale, `${approvalCount} 待确认`, `${approvalCount} pending`)}
                >
                  {approvalCount}
                  <span className={styles.srOnly}>{textFor(locale, " 待确认", " pending")}</span>
                </span>
              )}
              {approvalCount === 0 && latency && !hint && (
                <span className={styles.menuMeta}>{latency}</span>
              )}
              {selected && (
                <span className={styles.menuCheck} aria-hidden="true">
                  <IconCheckOutline14 size={14} />
                </span>
              )}
            </button>

            {openable && onOpenRemoteInBrowser && (
              <button
                type="button"
                tabIndex={-1}
                className={styles.menuAuxButton}
                aria-label={textFor(locale, `在系统浏览器中打开 ${displayName}`, `Open ${displayName} in system browser`)}
                title={textFor(locale, "在系统浏览器中打开", "Open in system browser")}
                onClick={(event) => {
                  event.stopPropagation();
                  onClose(false);
                  onOpenRemoteInBrowser(machine.nodeId);
                }}
              >
                <IconRightUpOutline16 size={13} />
              </button>
            )}
          </div>
        );
      })}

      {onOpenCoordination && (
        <>
          <hr className={styles.menuSeparator} />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={styles.menuFooterItem}
            onClick={() => {
              onClose(false);
              onOpenCoordination();
            }}
          >
            {textFor(locale, "多机协作中心", "Multi-machine coordination")}
          </button>
        </>
      )}
    </div>
  );
}

export interface UnifiedFleetSidebarProps {
  wide: boolean;
  fleet: FleetSnapshotView;
  activeRemoteTarget: RemoteStageTarget | null;
  localWorkspaceBrowser: ReactNode;
  onSelectLocal?: () => void;
  onSelectRemoteMachine: (peerId: string) => void;
  onSelectRemoteSession: (target: {
    peerId: string;
    workspaceId: string;
    sessionId: string;
    path: string | null;
  }) => void;
  onNewRemoteSession?: (peerId: string, workspaceId: string) => void;
  onOpenRemoteInBrowser?: (peerId: string) => void;
  onOpenCoordination?: () => void;
}

export function UnifiedFleetSidebar({
  wide,
  fleet,
  activeRemoteTarget,
  localWorkspaceBrowser,
  onSelectLocal,
  onSelectRemoteMachine,
  onSelectRemoteSession,
  onNewRemoteSession,
  onOpenRemoteInBrowser,
  onOpenCoordination,
}: UnifiedFleetSidebarProps) {
  const locale = useLocale();
  const [onlyActive, setOnlyActive] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0, minWidth: 236 });

  const sortedMachines = useMemo(() => sortFleetMachines(fleet.machines), [fleet.machines]);
  const activeRemoteSessions = useMemo(() => countActiveRemoteSessions(fleet), [fleet]);
  const pendingApprovalCount = fleet.pendingApprovals.length;
  const activeDelegationCount = useMemo(
    () => (fleet.delegations ?? []).filter((record) => record.state === "running" || record.state === "awaiting_approval").length,
    [fleet.delegations],
  );
  const unreadDelegationCount = useMemo(
    () => (fleet.delegations ?? []).filter((record) => record.unread).length,
    [fleet.delegations],
  );
  const activeJobCount = useMemo(
    () => (fleet.jobs ?? []).filter((job) => job.state === "queued" || job.state === "running").length,
    [fleet.jobs],
  );
  const showActivityStrip =
    pendingApprovalCount > 0
    || activeRemoteSessions > 0
    || activeDelegationCount > 0
    || activeJobCount > 0
    || unreadDelegationCount > 0;
  const now = Date.now();

  const closeMenu = (restoreFocus = true) => {
    setMenuOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!wide) setMenuOpen(false);
  }, [wide]);

  useLayoutEffect(() => {
    if (!menuOpen || !triggerRef.current || !menuRef.current) return;
    const anchor = triggerRef.current.getBoundingClientRect();
    const { width, height } = menuRef.current.getBoundingClientRect();
    const minWidth = Math.max(Math.round(anchor.width), 236);
    const effectiveWidth = Math.max(width, minWidth);
    const below = anchor.bottom + 4;
    const above = anchor.top - height - 4;
    setMenuPosition({
      left: Math.max(8, Math.min(anchor.left, window.innerWidth - effectiveWidth - 8)),
      top: below + height <= window.innerHeight - 8 ? below : Math.max(8, above),
      minWidth,
    });

    const items = [...(menuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)') ?? [])];
    (items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0] ?? menuRef.current).focus({ preventScroll: true });

    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !triggerRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onDismiss = () => setMenuOpen(false);
    const onScroll = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menuOpen]);

  if (!shouldShowMultiMachineChrome(fleet) || !wide) {
    return localWorkspaceBrowser;
  }

  const activePeerId = activeRemoteTarget?.peerId ?? null;
  const activeMachine = activePeerId
    ? fleet.machines.find((machine) => machine.nodeId === activePeerId)
    : undefined;
  const localRaw = fleet.localHostname.trim() || "localhost";
  const localDisplay = formatMachineDisplayName(localRaw);

  const activeRunningCount = activeMachine ? machineRunningCount(activeMachine) : 0;
  const activeApprovalCount = activeMachine ? machinePendingApprovalCount(fleet, activeMachine) : 0;
  const otherApprovalCount = activePeerId
    ? fleet.pendingApprovals.filter((item) => item.peerId !== activePeerId).length
    : pendingApprovalCount;

  const triggerState: "ongoing" | "done" | "warning" | "error" | "idle" = activePeerId === null
    ? "done"
    : activeMachine
      ? machineStatusState(activeMachine, activeRunningCount, activeApprovalCount)
      : "error";

  const triggerLabel = activePeerId === null
    ? textFor(locale, "本机", "This machine")
    : formatMachineDisplayName(activeMachine?.name ?? activePeerId) || activePeerId;

  const activeLatency = activeMachine ? formatLinkLatency(activeMachine) : null;
  const activeHint = activeMachine ? machineStateHint(activeMachine, locale) : null;
  const triggerTooltip = activePeerId === null
    ? textFor(locale, `本机 · ${localDisplay}`, `This machine · ${localDisplay}`)
    : [activeMachine?.name ?? activePeerId, activeLatency, activeHint].filter(Boolean).join(" · ");

  const toggleWorkspace = (key: string) => {
    setCollapsedWorkspaces((current) => ({ ...current, [key]: !current[key] }));
  };

  const handleActivityClick = () => {
    if (onOpenCoordination) {
      onOpenCoordination();
      return;
    }
    const firstApproval = fleet.pendingApprovals[0];
    if (firstApproval) {
      const peer = sortedMachines.find((machine) => machine.nodeId === firstApproval.peerId);
      if (peer?.online && peer.webappState === "running") {
        const session = peer.snapshot?.sessions.find((row) => row.id === firstApproval.sessionId);
        if (session) {
          onSelectRemoteSession({
            peerId: peer.nodeId,
            workspaceId: session.workspaceId,
            sessionId: session.id,
            path: session.path,
          });
          return;
        }
        onSelectRemoteMachine(peer.nodeId);
        return;
      }
    }
    for (const machine of sortedMachines) {
      if (!machine.online || machine.webappState !== "running") continue;
      const activeSession = filterActiveRemoteSessions(machine, true)[0];
      if (activeSession) {
        onSelectRemoteSession({
          peerId: machine.nodeId,
          workspaceId: activeSession.workspaceId,
          sessionId: activeSession.id,
          path: activeSession.path,
        });
        return;
      }
    }
    setOnlyActive((current) => !current);
  };

  const activityParts: string[] = [];
  if (pendingApprovalCount > 0) {
    activityParts.push(textFor(locale, `${pendingApprovalCount} 待确认`, `${pendingApprovalCount} pending`));
  }
  if (activeRemoteSessions > 0) {
    activityParts.push(textFor(locale, `${activeRemoteSessions} 活跃会话`, `${activeRemoteSessions} active`));
  }
  if (activeDelegationCount > 0) {
    activityParts.push(textFor(locale, `${activeDelegationCount} 委派中`, `${activeDelegationCount} delegating`));
  }
  if (activeJobCount > 0) {
    activityParts.push(
      textFor(
        locale,
        `${activeJobCount} 个卸载作业运行中`,
        activeJobCount === 1 ? "1 offload job running" : `${activeJobCount} offload jobs running`,
      ),
    );
  }
  if (unreadDelegationCount > 0) {
    activityParts.push(textFor(locale, `${unreadDelegationCount} 条结果未读`, `${unreadDelegationCount} unread`));
  }

  const renderRemoteBrowser = () => {
    const isRunning = Boolean(activeMachine?.online && activeMachine.webappState === "running");
    const visibleSessions = activeMachine && isRunning ? filterActiveRemoteSessions(activeMachine, onlyActive) : [];
    const workspaces = activeMachine && isRunning ? (activeMachine.snapshot?.workspaces ?? []) : [];
    const sessionsByWorkspace = new Map<string, PeerSessionSummary[]>();
    const knownWorkspaceIds = new Set(workspaces.map((ws) => ws.id));
    const orphanSessions: PeerSessionSummary[] = [];

    for (const session of visibleSessions) {
      if (!knownWorkspaceIds.has(session.workspaceId)) {
        orphanSessions.push(session);
        continue;
      }
      const bucket = sessionsByWorkspace.get(session.workspaceId) ?? [];
      bucket.push(session);
      sessionsByWorkspace.set(session.workspaceId, bucket);
    }

    const renderSessionRow = (session: PeerSessionSummary) => {
      const active = activeRemoteTarget?.peerId === activeMachine?.nodeId && activeRemoteTarget?.sessionId === session.id;
      const title = session.name || textFor(locale, "新会话", "New chat");
      const timeLabel = sessionTimeLabel(session.modified, now, locale);
      return (
        <button
          key={session.id}
          type="button"
          className={clsx(styles.sessionRow, active && styles.sessionRowActive)}
          aria-current={active ? "page" : undefined}
          title={title}
          onClick={() => {
            if (!activeMachine) return;
            onSelectRemoteSession({
              peerId: activeMachine.nodeId,
              workspaceId: session.workspaceId,
              sessionId: session.id,
              path: session.path,
            });
          }}
        >
          <span className={styles.sessionDot}>
            {!session.idle
              ? <StateDot state="ongoing" size={10} />
              : session.pendingApprovalCount > 0
                ? <StateDot state="warning" size={10} />
                : null}
          </span>
          <span className={styles.sessionTitle}>{title}</span>
          {session.pendingApprovalCount > 0 && (
            <span
              className={styles.approvalBadge}
              title={textFor(locale, `${session.pendingApprovalCount} 待确认`, `${session.pendingApprovalCount} pending`)}
            >
              {session.pendingApprovalCount}
              <span className={styles.srOnly}>{textFor(locale, " 待确认", " pending")}</span>
            </span>
          )}
          {session.delegated && (
            <span className={styles.delegatedBadge} title={session.delegated.fromMachineName}>
              {session.delegated.fromMachineName}
            </span>
          )}
          {timeLabel && <time className={styles.sessionTime} dateTime={session.modified}>{timeLabel}</time>}
        </button>
      );
    };

    const hasVisibleWorkspaceRows = workspaces.some((workspace) => {
      const rows = sessionsByWorkspace.get(workspace.id) ?? [];
      return !onlyActive || rows.length > 0;
    });

    return (
      <section className={styles.remoteBrowser} aria-label={textFor(locale, "工作区", "Workspaces")}>
        <div className={styles.sectionHeader}>
          <span className={styles.sectionTitle}>{textFor(locale, "工作区", "Workspaces")}</span>
          {isRunning && (
            <fieldset className={styles.filterGroup} aria-label={textFor(locale, "筛选会话", "Filter sessions")}>
              <button
                type="button"
                className={clsx(styles.filterButton, !onlyActive && styles.filterButtonActive)}
                aria-pressed={!onlyActive}
                onClick={() => setOnlyActive(false)}
              >
                {textFor(locale, "全部", "All")}
              </button>
              <button
                type="button"
                className={clsx(styles.filterButton, onlyActive && styles.filterButtonActive)}
                aria-pressed={onlyActive}
                onClick={() => setOnlyActive(true)}
              >
                {textFor(locale, "仅活跃", "Active")}
              </button>
            </fieldset>
          )}
        </div>

        <div className={styles.scrollArea}>
          {!activeMachine && (
            <p className={styles.hintRow}>
              {textFor(locale, "远端机器已离线或已撤销授权", "Remote machine is offline or revoked")}
            </p>
          )}
          {activeMachine && !activeMachine.online && (
            <p className={styles.hintRow}>
              {textFor(locale, "机器当前离线", "Machine is offline")}
            </p>
          )}
          {activeMachine?.online && activeMachine.webappState === "stopped" && (
            <p className={styles.hintRow}>
              {textFor(locale, "未启动工作台", "Workbench stopped")}
            </p>
          )}
          {activeMachine?.online && activeMachine.webappState === "unreachable" && (
            <p className={styles.hintRow}>
              {textFor(locale, "暂时无法连接远端工作台", "Could not reach remote workbench")}
            </p>
          )}
          {activeMachine?.online && activeMachine.webappState === "legacy" && (
            <p className={styles.hintRow}>
              {textFor(locale, "远端版本较旧，可在系统浏览器中打开", "Remote version is outdated; open in system browser")}
            </p>
          )}

          {activeMachine && isRunning && workspaces.map((workspace) => {
            const rows = sessionsByWorkspace.get(workspace.id) ?? [];
            if (onlyActive && rows.length === 0) return null;
            const wsKey = `${activeMachine.nodeId}:${workspace.id}`;
            const wsOpen = !collapsedWorkspaces[wsKey];
            const wsTitle = workspace.scratch ? textFor(locale, "临时对话", "Quick chats") : workspace.title;
            return (
              <div key={workspace.id} className={styles.workspaceGroup}>
                <div className={styles.workspaceHeaderRow}>
                  <button
                    type="button"
                    className={styles.workspaceHeader}
                    aria-expanded={wsOpen}
                    title={workspace.scratch ? textFor(locale, "临时对话（不绑定项目目录）", "Quick chats (no project folder)") : workspace.path}
                    onClick={() => toggleWorkspace(wsKey)}
                  >
                    <span className={styles.workspaceIcon} aria-hidden="true">
                      {workspace.scratch
                        ? <IconNewChatOutline16 size={15} />
                        : wsOpen
                          ? <IconFolderOpen16 size={15} />
                          : <IconFolderClose16 size={15} />}
                    </span>
                    <span className={styles.workspaceTitle}>{wsTitle}</span>
                  </button>
                  {onNewRemoteSession && (
                    <button
                      type="button"
                      className={styles.workspaceAction}
                      aria-label={textFor(locale, `在 ${activeMachine.name} / ${wsTitle} 新建会话`, `New session in ${activeMachine.name} / ${wsTitle}`)}
                      title={textFor(locale, "新建会话", "New session")}
                      onClick={() => onNewRemoteSession(activeMachine.nodeId, workspace.id)}
                    >
                      <IconNewChatOutline16 size={14} />
                    </button>
                  )}
                </div>
                {wsOpen && (
                  <div className={styles.sessionList}>
                    {rows.map(renderSessionRow)}
                    {rows.length === 0 && !onlyActive && (
                      <p className={styles.emptyRow}>{textFor(locale, "暂无会话", "No sessions")}</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {activeMachine && isRunning && orphanSessions.length > 0 && (
            <div className={styles.sessionList}>
              {orphanSessions.map(renderSessionRow)}
            </div>
          )}

          {activeMachine && isRunning && onlyActive && !hasVisibleWorkspaceRows && orphanSessions.length === 0 && (
            <p className={styles.hintRow}>{textFor(locale, "暂无活跃会话", "No active sessions")}</p>
          )}
        </div>
      </section>
    );
  };

  return (
    <div className={styles.root}>
      <div className={styles.switcherRow}>
        <button
          ref={triggerRef}
          type="button"
          className={clsx(styles.switcherTrigger, menuOpen && styles.switcherTriggerOpen, activePeerId !== null && styles.switcherTriggerRemote)}
          data-machine-switcher=""
          aria-label={textFor(locale, `切换机器 · 当前 ${triggerLabel}`, `Switch machine · ${triggerLabel}`)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          title={triggerTooltip}
          onClick={() => setMenuOpen((current) => !current)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setMenuOpen(true);
            }
          }}
        >
          <StateDot state={triggerState} size={10} />
          <span className={styles.switcherLabel}>{triggerLabel}</span>
          {otherApprovalCount > 0 && (
            <span
              className={styles.approvalBadge}
              title={textFor(locale, `其他机器有 ${otherApprovalCount} 项待确认`, `${otherApprovalCount} pending on other machines`)}
            >
              {otherApprovalCount}
              <span className={styles.srOnly}>{textFor(locale, " 待确认", " pending")}</span>
            </span>
          )}
          <span className={clsx(styles.switcherChevron, menuOpen && styles.switcherChevronOpen)} aria-hidden="true">
            <IconChevronDownOutline14 size={14} />
          </span>
        </button>
      </div>

      {menuOpen && typeof document !== "undefined" && createPortal(
        <MenuSurface
          ref={menuRef}
          id={menuId}
          role="menu"
          tabIndex={-1}
          aria-label={textFor(locale, "切换机器", "Switch machine")}
          className={styles.switcherMenu}
          style={{ top: menuPosition.top, left: menuPosition.left, minWidth: menuPosition.minWidth }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeMenu(true);
              return;
            }
            if (event.key === "Tab") {
              closeMenu(false);
              return;
            }
            if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
              event.preventDefault();
              const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)') ?? [])];
              if (items.length === 0) return;
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = event.key === "Home"
                ? 0
                : event.key === "End"
                  ? items.length - 1
                  : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
              items[next]?.focus();
            }
          }}
        >
          <MachineSwitcherMenu
            fleet={fleet}
            sortedMachines={sortedMachines}
            activePeerId={activePeerId}
            locale={locale}
            onSelectLocal={() => onSelectLocal?.()}
            onSelectRemoteMachine={onSelectRemoteMachine}
            onOpenRemoteInBrowser={onOpenRemoteInBrowser}
            onOpenCoordination={onOpenCoordination}
            onClose={closeMenu}
          />
        </MenuSurface>,
        document.body,
      )}

      {showActivityStrip && (
        <button
          type="button"
          className={clsx(styles.activityStrip, pendingApprovalCount > 0 && styles.activityStripAlert)}
          onClick={handleActivityClick}
        >
          <StateDot
            state={
              pendingApprovalCount > 0
                ? "warning"
                : activeRemoteSessions > 0 || activeDelegationCount > 0 || activeJobCount > 0
                  ? "ongoing"
                  : "done"
            }
            size={10}
          />
          <span className={styles.activityText}>{activityParts.join(" · ")}</span>
        </button>
      )}

      {activePeerId === null ? (
        <div className={styles.localView}>{localWorkspaceBrowser}</div>
      ) : (
        renderRemoteBrowser()
      )}
    </div>
  );
}

export interface RailMachineStripProps {
  fleet: FleetSnapshotView;
  activeRemoteTarget: RemoteStageTarget | null;
  onSelectLocal: () => void;
  onSelectRemoteMachine: (peerId: string) => void;
}

export function RailMachineStrip({
  fleet,
  activeRemoteTarget,
  onSelectLocal,
  onSelectRemoteMachine,
}: RailMachineStripProps) {
  const locale = useLocale();
  if (!shouldShowMultiMachineChrome(fleet)) return null;

  const localName = formatMachineDisplayName(fleet.localHostname) || textFor(locale, "本机", "Local");
  const localBadge = fleet.localHostname.trim()
    ? machineBadgeChars(fleet.localHostname)
    : textFor(locale, "本机", "LO");
  const onlinePeers = sortFleetMachines(fleet.machines).filter((machine) => machine.online);

  return (
    <nav className={styles.railStrip} aria-label={textFor(locale, "机器切换", "Switch machine")}>
      <Tooltip label={textFor(locale, `本机 · ${localName}`, `Local · ${localName}`)} delayMs={400}>
        <button
          type="button"
          className={clsx(styles.railBadge, activeRemoteTarget === null && styles.railBadgeActive)}
          aria-label={textFor(locale, `本机 · ${localName}`, `Local · ${localName}`)}
          aria-current={activeRemoteTarget === null ? "page" : undefined}
          onClick={onSelectLocal}
        >
          <span>{localBadge}</span>
          <span className={styles.railDot} data-state="done" aria-hidden="true" />
        </button>
      </Tooltip>
      {onlinePeers.map((machine) => {
        const runningCount = machineRunningCount(machine);
        const approvalCount = machinePendingApprovalCount(fleet, machine);
        const status = machineStatusState(machine, runningCount, approvalCount);
        const latency = formatLinkLatency(machine);
        const hint = machineStateHint(machine, locale);
        const displayName = formatMachineDisplayName(machine.name) || machine.name;
        const label = [
          displayName,
          latency,
          approvalCount > 0 ? textFor(locale, `${approvalCount} 待确认`, `${approvalCount} pending`) : null,
          hint,
        ].filter(Boolean).join(" · ");
        const active = activeRemoteTarget?.peerId === machine.nodeId;
        const disabled = !canOpenMachineStage(machine);
        return (
          <Tooltip key={machine.nodeId} label={label} delayMs={400}>
            <button
              type="button"
              className={clsx(styles.railBadge, active && styles.railBadgeActive)}
              aria-label={label}
              aria-current={active ? "page" : undefined}
              disabled={disabled}
              onClick={() => onSelectRemoteMachine(machine.nodeId)}
            >
              <span>{machineBadgeChars(machine.name)}</span>
              <span className={styles.railDot} data-state={status} aria-hidden="true" />
            </button>
          </Tooltip>
        );
      })}
    </nav>
  );
}
