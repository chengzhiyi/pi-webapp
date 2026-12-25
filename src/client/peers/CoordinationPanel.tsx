import { useMemo, useState, type CSSProperties } from "react";
import clsx from "clsx";
import type {
  FleetSnapshotView,
  PeerDelegatedSessionState,
  PeerDelegationRecord,
  PeerFleetMachineView,
  PeerSessionApproveInput,
} from "#contracts/fleet.ts";
import { textFor } from "#ui/locale/preference.ts";
import { StateDot, type StateDotState } from "#ui/primitives/StateDot.tsx";
import { showToast } from "#ui/primitives/Toast.tsx";
import { Button } from "#ui/shared/primitives/Button.tsx";
import { isStageOpenableMachine } from "./remote-stage-lru.ts";
import { sortFleetMachines } from "./UnifiedFleetSidebar.tsx";
import css from "./CoordinationPanel.module.css";

type PendingApprovalRow = FleetSnapshotView["pendingApprovals"][number];

function isAlreadyResolvedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { status?: unknown; errorCode?: unknown };
  return candidate.status === 409 || candidate.errorCode === "already_resolved";
}

function isTerminalDelegation(state: PeerDelegatedSessionState): boolean {
  return state === "done" || state === "failed" || state === "aborted";
}

function delegationStateDot(state: PeerDelegatedSessionState): StateDotState {
  switch (state) {
    case "running":
      return "ongoing";
    case "awaiting_approval":
      return "warning";
    case "done":
      return "done";
    case "failed":
      return "error";
    case "aborted":
      return "idle";
  }
}

function delegationStateLabel(state: PeerDelegatedSessionState, locale: "zh" | "en"): string {
  switch (state) {
    case "running":
      return textFor(locale, "运行中", "Running");
    case "awaiting_approval":
      return textFor(locale, "等待审批", "Awaiting approval");
    case "done":
      return textFor(locale, "已完成", "Completed");
    case "failed":
      return textFor(locale, "失败", "Failed");
    case "aborted":
      return textFor(locale, "已中止", "Aborted");
  }
}

function machineDotState(
  machine: PeerFleetMachineView,
  runningCount: number,
  approvalCount: number,
): StateDotState {
  if (!machine.online) return "idle";
  if (machine.webappState === "unreachable") return "error";
  if (machine.webappState !== "running") return "warning";
  if (approvalCount > 0) return "warning";
  if (runningCount > 0) return "ongoing";
  return "done";
}

function formatMachineLatency(machine: PeerFleetMachineView): string | null {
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

function machineStatusHint(machine: PeerFleetMachineView, locale: "zh" | "en"): string {
  if (!machine.online) return textFor(locale, "离线", "Offline");
  if (machine.webappState === "stopped") return textFor(locale, "未启动工作台", "Workbench stopped");
  if (machine.webappState === "legacy") return textFor(locale, "需升级", "Upgrade needed");
  if (machine.webappState === "unreachable") return textFor(locale, "不可达", "Unreachable");
  return textFor(locale, "在线", "Online");
}

function resolveApprovalTarget(fleet: FleetSnapshotView, approval: PendingApprovalRow): {
  peerId: string;
  workspaceId?: string;
  sessionId: string;
  path: string | null;
} {
  const peer = fleet.machines.find((machine) => machine.nodeId === approval.peerId);
  const session = peer?.snapshot?.sessions.find((row) => row.id === approval.sessionId);
  return {
    peerId: approval.peerId,
    ...(session?.workspaceId ? { workspaceId: session.workspaceId } : {}),
    sessionId: approval.sessionId,
    path: session?.path ?? null,
  };
}

function sortDelegations(records: readonly PeerDelegationRecord[]): PeerDelegationRecord[] {
  return [...records].sort((a, b) => {
    const rank = (record: PeerDelegationRecord) => {
      if (record.state === "awaiting_approval") return 0;
      if (record.state === "running") return 1;
      if (record.unread) return 2;
      return 3;
    };
    const rankDiff = rank(a) - rank(b);
    if (rankDiff !== 0) return rankDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export interface SubmitRemoteApprovalInput {
  approval: PendingApprovalRow;
  allow: boolean;
  locale: "zh" | "en";
  onApprove: (input: PeerSessionApproveInput) => Promise<void>;
  onRefreshFleet?: (options?: { force?: boolean }) => Promise<unknown>;
  notify?: (input: { key: string; tone: "info" | "error"; message: string }) => void;
}

/**
 * Shared submission helper so `409 already_resolved` clears stale approval cards
 * immediately via a forced fleet refresh and an informative toast.
 */
export async function submitRemoteApprovalAction(
  input: SubmitRemoteApprovalInput,
): Promise<{ status: "ok" | "already_resolved" | "error"; message?: string }> {
  const notify = input.notify ?? showToast;
  try {
    await input.onApprove({
      peerId: input.approval.peerId,
      sessionId: input.approval.sessionId,
      approvalKind: input.approval.approvalKind,
      requestId: input.approval.requestId,
      pluginId: input.approval.pluginId,
      allow: input.allow,
    });
    return { status: "ok" };
  } catch (error) {
    if (isAlreadyResolvedError(error)) {
      notify({
        key: "peer-approval-resolved",
        tone: "info",
        message: textFor(
          input.locale,
          "该审批已在远端处理",
          "This approval was already handled remotely",
        ),
      });
      try {
        await input.onRefreshFleet?.({ force: true });
      } catch {
        // Best-effort refresh; toast already notified the user.
      }
      return { status: "already_resolved" };
    }
    const message = error instanceof Error
      ? error.message
      : textFor(input.locale, "提交审批失败，请重试", "Failed to submit approval. Try again.");
    notify({ key: "peer-approval-error", tone: "error", message });
    return { status: "error", message };
  }
}

export interface CoordinationPanelProps {
  fleet: FleetSnapshotView;
  locale: "zh" | "en";
  width?: number;
  narrow?: boolean;
  onClose: () => void;
  onApprove: (input: PeerSessionApproveInput) => Promise<void>;
  onAbortDelegation: (input: { peerId: string; sessionId: string }) => Promise<void>;
  onSummarizeDelegation: (record: PeerDelegationRecord) => void;
  onOpenRemoteSession: (target: {
    peerId: string;
    workspaceId?: string;
    sessionId?: string;
    path: string | null;
  }) => void;
  onOpenRemoteMachine: (peerId: string) => void;
  onRefreshFleet?: (options?: { force?: boolean }) => Promise<unknown>;
}

/** Rightbar coordination view surfacing pending remote approvals, delegations, and machine fleet overview. */
export function CoordinationPanel({
  fleet,
  locale,
  width,
  narrow = false,
  onClose,
  onApprove,
  onAbortDelegation,
  onSummarizeDelegation,
  onOpenRemoteSession,
  onOpenRemoteMachine,
  onRefreshFleet,
}: CoordinationPanelProps) {
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const pendingApprovals = fleet.pendingApprovals;
  const delegations = useMemo(() => sortDelegations(fleet.delegations ?? []), [fleet.delegations]);
  const machines = useMemo(() => sortFleetMachines(fleet.machines), [fleet.machines]);
  const attentionCount = pendingApprovals.length + delegations.filter((record) => record.unread).length;

  const setKeyBusy = (key: string, busy: boolean) => {
    setBusyKeys((current) => {
      if (busy) return { ...current, [key]: true };
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const handleApproval = async (approval: PendingApprovalRow, allow: boolean) => {
    const key = `approval:${approval.peerId}:${approval.requestId}`;
    setKeyBusy(key, true);
    setErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    const outcome = await submitRemoteApprovalAction({
      approval,
      allow,
      locale,
      onApprove,
      onRefreshFleet,
    });
    setKeyBusy(key, false);
    if (outcome.status === "error" && outcome.message) {
      setErrors((current) => ({ ...current, [key]: outcome.message! }));
    }
  };

  const handleAbort = async (record: PeerDelegationRecord) => {
    const key = `abort:${record.peerId}:${record.sessionId}`;
    setKeyBusy(key, true);
    setErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    try {
      await onAbortDelegation({ peerId: record.peerId, sessionId: record.sessionId });
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : textFor(locale, "中止委派任务失败，请重试", "Failed to abort delegated task.");
      setErrors((current) => ({ ...current, [key]: message }));
      showToast({ key: "peer-abort-error", tone: "error", message });
    } finally {
      setKeyBusy(key, false);
    }
  };

  const panelStyle: CSSProperties | undefined = narrow
    ? { width: "100vw" }
    : typeof width === "number" && width > 0
      ? { width }
      : undefined;

  return (
    <aside
      className={css.panel}
      style={panelStyle}
      aria-label={textFor(locale, "跨机协调", "Cross-machine coordination")}
      data-coordination-panel=""
    >
      <header className={css.header}>
        <div className={css.headerTitleGroup}>
          <h2 className={css.headerTitle}>{textFor(locale, "跨机协调", "Cross-machine coordination")}</h2>
          {attentionCount > 0 && (
            <span className={css.headerBadge}>{attentionCount}</span>
          )}
        </div>
        <button
          type="button"
          className={css.closeButton}
          aria-label={textFor(locale, "关闭跨机协调", "Close cross-machine coordination")}
          onClick={onClose}
        >
          ×
        </button>
      </header>

      <div className={css.body}>
        <section className={css.section} aria-label={textFor(locale, "待审批跨机操作", "Pending remote approvals")}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{textFor(locale, "待审批跨机操作", "Pending remote approvals")}</h3>
            <span className={css.sectionCount}>{pendingApprovals.length}</span>
          </div>
          {pendingApprovals.length === 0 ? (
            <p className={css.empty}>{textFor(locale, "暂无待审批的跨机操作", "No pending remote approvals")}</p>
          ) : (
            <div className={css.list}>
              {pendingApprovals.map((approval) => {
                const key = `approval:${approval.peerId}:${approval.requestId}`;
                const busy = Boolean(busyKeys[key]);
                const errorText = errors[key];
                const kindLabel = approval.approvalKind === "hosted_execute"
                  ? textFor(locale, "插件执行", "Plugin execute")
                  : textFor(locale, "交互确认", "Interaction");
                return (
                  <article key={key} className={clsx(css.card, css.cardAlert)} data-coordination-approval={approval.requestId}>
                    <div className={css.cardHeader}>
                      <div className={css.identity}>
                        <StateDot state="warning" size={10} />
                        <div className={css.titleGroup}>
                          <span className={css.cardTitle}>{approval.title}</span>
                          <span className={css.meta}>{approval.peerName} · {approval.pluginId}</span>
                        </div>
                      </div>
                      <span className={css.badge} data-state="warning">{kindLabel}</span>
                    </div>
                    {approval.summary && <p className={css.summary}>{approval.summary}</p>}
                    {errorText && <p className={css.inlineError} role="alert">{errorText}</p>}
                    <div className={css.actions}>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => onOpenRemoteSession(resolveApprovalTarget(fleet, approval))}
                      >
                        {textFor(locale, "切去现场", "Inspect")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => { void handleApproval(approval, false); }}
                      >
                        {textFor(locale, "拒绝", "Deny")}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() => { void handleApproval(approval, true); }}
                      >
                        {textFor(locale, "批准", "Approve")}
                      </Button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <section className={css.section} aria-label={textFor(locale, "跨机委派与结果汇总", "Delegations & summaries")}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{textFor(locale, "跨机委派与结果汇总", "Delegations & summaries")}</h3>
            <span className={css.sectionCount}>{delegations.length}</span>
          </div>
          {delegations.length === 0 ? (
            <p className={css.empty}>{textFor(locale, "暂无跨机委派任务", "No delegated tasks yet")}</p>
          ) : (
            <div className={css.list}>
              {delegations.map((record) => {
                const key = `abort:${record.peerId}:${record.sessionId}`;
                const busy = Boolean(busyKeys[key]);
                const errorText = errors[key];
                const dotState = delegationStateDot(record.state);
                const terminal = isTerminalDelegation(record.state);
                const previewText = record.state === "failed"
                  ? (record.error?.trim() || record.summary.trim())
                  : (record.summary.trim() || record.lastAssistantText?.trim() || record.error?.trim() || "");
                const workspaceLabel = record.workspacePath?.trim()
                  || record.workspaceId?.trim()
                  || textFor(locale, "默认临时工作区", "Default scratch workspace");
                return (
                  <article key={`${record.peerId}:${record.sessionId}`} className={css.card} data-coordination-delegation={record.sessionId}>
                    <div className={css.cardHeader}>
                      <div className={css.identity}>
                        <StateDot state={dotState} size={10} />
                        <div className={css.titleGroup}>
                          <span className={css.cardTitle}>{record.title}</span>
                          <span className={css.meta}>{record.peerName} · {workspaceLabel}</span>
                        </div>
                      </div>
                      <div className={css.badges}>
                        {record.unread && (
                          <span className={css.unreadBadge}>{textFor(locale, "未读", "Unread")}</span>
                        )}
                        <span className={css.badge} data-state={dotState}>
                          {delegationStateLabel(record.state, locale)}
                        </span>
                      </div>
                    </div>
                    {previewText && (
                      <p className={clsx(css.summary, record.state === "failed" && Boolean(record.error?.trim()) && css.errorText)}>
                        {previewText}
                      </p>
                    )}
                    {errorText && <p className={css.inlineError} role="alert">{errorText}</p>}
                    <div className={css.actions}>
                      {!terminal && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => { void handleAbort(record); }}
                        >
                          {textFor(locale, "中止", "Abort")}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => onOpenRemoteSession({
                          peerId: record.peerId,
                          ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
                          sessionId: record.sessionId,
                          path: null,
                        })}
                      >
                        {textFor(locale, "切去远端看现场", "Inspect on remote")}
                      </Button>
                      {terminal && (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={busy}
                          onClick={() => onSummarizeDelegation(record)}
                        >
                          {textFor(locale, "把结果汇总到当前对话", "Summarize to this chat")}
                        </Button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <section className={css.section} aria-label={textFor(locale, "机器态势速览", "Machine fleet overview")}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{textFor(locale, "机器态势速览", "Machine fleet overview")}</h3>
            <span className={css.sectionCount}>{machines.length}</span>
          </div>
          {machines.length === 0 ? (
            <p className={css.empty}>{textFor(locale, "暂无已配对机器", "No paired machines")}</p>
          ) : (
            <div className={css.list}>
              {machines.map((machine) => {
                const runningCount = machine.online && machine.webappState === "running"
                  ? (machine.snapshot?.sessions.filter((session) => !session.idle).length ?? 0)
                  : 0;
                const approvalCount = machine.snapshot
                  ? machine.snapshot.pendingApprovals.length
                  : pendingApprovals.filter((approval) => approval.peerId === machine.nodeId).length;
                const dotState = machineDotState(machine, runningCount, approvalCount);
                const latency = formatMachineLatency(machine);
                const statusText = machineStatusHint(machine, locale);
                const metaParts = [
                  statusText,
                  latency,
                  runningCount > 0 ? textFor(locale, `${runningCount} 运行中`, `${runningCount} active`) : null,
                  approvalCount > 0 ? textFor(locale, `${approvalCount} 待确认`, `${approvalCount} pending`) : null,
                ].filter(Boolean);
                const openable = isStageOpenableMachine(machine);
                return (
                  <div
                    key={machine.nodeId}
                    className={clsx(css.machineRow, !machine.online && css.machineMuted)}
                    data-coordination-machine={machine.nodeId}
                  >
                    <div className={css.identity}>
                      <StateDot state={dotState} size={10} />
                      <div className={css.titleGroup}>
                        <span className={css.cardTitle}>{machine.name}</span>
                        <span className={css.meta}>{metaParts.join(" · ")}</span>
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant={openable ? "outline" : "ghost"}
                      disabled={!openable}
                      onClick={() => onOpenRemoteMachine(machine.nodeId)}
                    >
                      {textFor(locale, "切入工作台", "Open workbench")}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
