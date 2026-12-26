import { useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { FleetSnapshotView, PeerFleetMachineView, PeerSessionSummary } from "#contracts/fleet.ts";
import { sessionTimeLabel } from "#client/workspace/session-time.ts";
import { textFor, useLocale } from "#ui/locale/preference.ts";
import {
  IconChevronDownOutline14,
  IconFolderClose16,
  IconFolderOpen16,
  IconNewChatOutline16,
} from "#ui/primitives/icons/index.tsx";
import { StateDot } from "#ui/primitives/StateDot.tsx";
import { Tooltip } from "#ui/primitives/Tooltip.tsx";
import type { RemoteStageTarget } from "./RemoteStageHost.tsx";
import styles from "./UnifiedFleetSidebar.module.css";

export function shouldShowMultiMachineChrome(fleet: FleetSnapshotView): boolean {
  return Boolean(fleet.configured && fleet.machines.length > 0);
}

export function sortFleetMachines(machines: readonly PeerFleetMachineView[]): PeerFleetMachineView[] {
  return [...machines].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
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
  const trimmed = name.trim();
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

export interface UnifiedFleetSidebarProps {
  wide: boolean;
  fleet: FleetSnapshotView;
  activeRemoteTarget: RemoteStageTarget | null;
  localWorkspaceBrowser: ReactNode;
  onSelectRemoteMachine: (peerId: string) => void;
  onSelectRemoteSession: (target: {
    peerId: string;
    workspaceId: string;
    sessionId: string;
    path: string | null;
  }) => void;
  onNewRemoteSession?: (peerId: string, workspaceId: string) => void;
  onOpenCoordination?: () => void;
}

export function UnifiedFleetSidebar({
  wide,
  fleet,
  activeRemoteTarget,
  localWorkspaceBrowser,
  onSelectRemoteMachine,
  onSelectRemoteSession,
  onNewRemoteSession,
  onOpenCoordination,
}: UnifiedFleetSidebarProps) {
  const locale = useLocale();
  const [onlyActive, setOnlyActive] = useState(false);
  const [localExpanded, setLocalExpanded] = useState(true);
  const [machineOverrides, setMachineOverrides] = useState<Record<string, boolean>>({});
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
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

  if (!shouldShowMultiMachineChrome(fleet) || !wide) {
    return localWorkspaceBrowser;
  }

  const localLabel = fleet.localHostname.trim() || textFor(locale, "localhost", "localhost");
  const isMachineExpanded = (machine: PeerFleetMachineView) =>
    machineOverrides[machine.nodeId] ?? machine.online;

  const toggleMachineExpanded = (machine: PeerFleetMachineView) => {
    const next = !isMachineExpanded(machine);
    setMachineOverrides((current) => ({ ...current, [machine.nodeId]: next }));
  };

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

  return (
    <div className={styles.root}>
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

      <div className={styles.header}>
        <span className={styles.headerTitle}>{textFor(locale, "机器与工作区", "Machines & workspaces")}</span>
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
      </div>

      <div className={styles.scrollArea}>
        <section
          className={clsx(styles.machineGroup, activeRemoteTarget === null && styles.machineGroupActive)}
          aria-label={textFor(locale, `本机 · ${localLabel}`, `Local · ${localLabel}`)}
        >
          <div className={styles.machineHeaderRow}>
            <button
              type="button"
              className={styles.machineHeader}
              aria-expanded={localExpanded}
              onClick={() => setLocalExpanded((current) => !current)}
            >
              <span className={clsx(styles.chevron, localExpanded && styles.chevronOpen)} aria-hidden="true">
                <IconChevronDownOutline14 size={14} />
              </span>
              <StateDot state="done" size={10} />
              <span className={styles.machineName}>{textFor(locale, `本机 · ${localLabel}`, `Local · ${localLabel}`)}</span>
            </button>
          </div>
          <div className={styles.localBody} hidden={!localExpanded}>
            {localWorkspaceBrowser}
          </div>
        </section>

        {sortedMachines.map((machine) => {
          const open = isMachineExpanded(machine);
          const runningCount = machineRunningCount(machine);
          const approvalCount = machinePendingApprovalCount(fleet, machine);
          const latency = formatLinkLatency(machine);
          const hint = machineStateHint(machine, locale);
          const canOpenStage = machine.online && (machine.webappState === "running" || machine.webappState === "legacy");
          const isRunning = machine.online && machine.webappState === "running";
          const isMachineActive = activeRemoteTarget?.peerId === machine.nodeId && !activeRemoteTarget.sessionId;
          const visibleSessions = filterActiveRemoteSessions(machine, onlyActive);
          const workspaces = machine.snapshot?.workspaces ?? [];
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
            const active = activeRemoteTarget?.peerId === machine.nodeId && activeRemoteTarget?.sessionId === session.id;
            const title = session.name || textFor(locale, "新会话", "New chat");
            const timeLabel = sessionTimeLabel(session.modified, now, locale);
            return (
              <button
                key={session.id}
                type="button"
                className={clsx(styles.sessionRow, active && styles.sessionRowActive)}
                aria-current={active ? "page" : undefined}
                title={title}
                onClick={() => onSelectRemoteSession({
                  peerId: machine.nodeId,
                  workspaceId: session.workspaceId,
                  sessionId: session.id,
                  path: session.path,
                })}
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
            <section
              key={machine.nodeId}
              className={clsx(
                styles.machineGroup,
                !machine.online && styles.machineMuted,
                isMachineActive && styles.machineGroupActive,
              )}
              aria-label={machine.name}
            >
              <div className={styles.machineHeaderRow}>
                <button
                  type="button"
                  className={styles.chevronButton}
                  aria-expanded={open}
                  aria-label={open
                    ? textFor(locale, `收起 ${machine.name}`, `Collapse ${machine.name}`)
                    : textFor(locale, `展开 ${machine.name}`, `Expand ${machine.name}`)}
                  onClick={() => toggleMachineExpanded(machine)}
                >
                  <span className={clsx(styles.chevron, open && styles.chevronOpen)} aria-hidden="true">
                    <IconChevronDownOutline14 size={14} />
                  </span>
                </button>
                <button
                  type="button"
                  className={clsx(styles.machineTitleButton, isMachineActive && styles.machineTitleActive)}
                  aria-current={isMachineActive ? "page" : undefined}
                  title={hint ? `${machine.name} · ${hint}` : machine.name}
                  onClick={() => {
                    if (canOpenStage) onSelectRemoteMachine(machine.nodeId);
                    else toggleMachineExpanded(machine);
                  }}
                >
                  <StateDot state={machineStatusState(machine, runningCount, approvalCount)} size={10} />
                  <span className={styles.machineName}>{machine.name}</span>
                  {approvalCount > 0 && (
                    <span
                      className={styles.approvalBadge}
                      title={textFor(locale, `${approvalCount} 待确认`, `${approvalCount} pending`)}
                    >
                      {approvalCount}
                      <span className={styles.srOnly}>{textFor(locale, " 待确认", " pending")}</span>
                    </span>
                  )}
                  {latency && <span className={styles.latencyBadge}>{latency}</span>}
                  {!latency && hint && <span className={styles.stateHint}>{hint}</span>}
                </button>
              </div>

              {open && (
                <div className={styles.machineBody}>
                  {machine.online && machine.webappState === "stopped" && (
                    <p className={styles.hintRow}>
                      {textFor(locale, "未启动工作台", "Workbench stopped")}
                    </p>
                  )}
                  {machine.online && machine.webappState === "unreachable" && (
                    <p className={styles.hintRow}>
                      {textFor(locale, "暂时无法连接远端工作台", "Could not reach remote workbench")}
                    </p>
                  )}
                  {machine.online && machine.webappState === "legacy" && (
                    <p className={styles.hintRow}>
                      {textFor(locale, "远端版本较旧，点击后可在浏览器打开", "Remote version is outdated; open in browser")}
                    </p>
                  )}
                  {!machine.online && (
                    <p className={styles.hintRow}>
                      {textFor(locale, "机器当前离线", "Machine is offline")}
                    </p>
                  )}
                  {isRunning && workspaces.map((workspace) => {
                    const rows = sessionsByWorkspace.get(workspace.id) ?? [];
                    if (onlyActive && rows.length === 0) return null;
                    const wsKey = `${machine.nodeId}:${workspace.id}`;
                    const wsOpen = !collapsedWorkspaces[wsKey];
                    return (
                      <div key={workspace.id} className={styles.workspaceGroup}>
                        <div className={styles.workspaceHeaderRow}>
                          <button
                            type="button"
                            className={styles.workspaceHeader}
                            aria-expanded={wsOpen}
                            title={workspace.path}
                            onClick={() => toggleWorkspace(wsKey)}
                          >
                            <span className={styles.workspaceIcon} aria-hidden="true">
                              {wsOpen ? <IconFolderOpen16 size={14} /> : <IconFolderClose16 size={14} />}
                            </span>
                            <span className={styles.workspaceTitle}>{workspace.scratch ? textFor(locale, "临时对话", "Quick chats") : workspace.title}</span>
                          </button>
                          {onNewRemoteSession && (
                            <button
                              type="button"
                              className={styles.workspaceAction}
                              aria-label={textFor(locale, `在 ${machine.name} / ${workspace.title} 新建会话`, `New session in ${machine.name} / ${workspace.title}`)}
                              title={textFor(locale, "新建会话", "New session")}
                              onClick={() => onNewRemoteSession(machine.nodeId, workspace.id)}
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
                  {isRunning && orphanSessions.length > 0 && (
                    <div className={styles.sessionList}>
                      {orphanSessions.map(renderSessionRow)}
                    </div>
                  )}
                  {isRunning && onlyActive && !hasVisibleWorkspaceRows && orphanSessions.length === 0 && (
                    <p className={styles.hintRow}>{textFor(locale, "暂无活跃会话", "No active sessions")}</p>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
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

  const localName = fleet.localHostname.trim() || textFor(locale, "本机", "Local");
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
        const label = [
          machine.name,
          latency,
          approvalCount > 0 ? textFor(locale, `${approvalCount} 待确认`, `${approvalCount} pending`) : null,
          hint,
        ].filter(Boolean).join(" · ");
        const active = activeRemoteTarget?.peerId === machine.nodeId;
        const disabled = !(machine.online && (machine.webappState === "running" || machine.webappState === "legacy"));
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
