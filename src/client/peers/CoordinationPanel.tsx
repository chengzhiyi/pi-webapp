import { useMemo, useState, type CSSProperties } from "react";
import clsx from "clsx";
import type {
  FleetSnapshotView,
  PeerDelegatedSessionState,
  PeerDelegationRecord,
  PeerFleetMachineView,
  PeerSessionApproveInput,
} from "#contracts/fleet.ts";
import type {
  WorkflowJobMaterializationEntry,
  WorkflowJobState,
  WorkflowJobView,
} from "#contracts/workspace-assets.ts";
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

function jobStateDot(state: WorkflowJobState): StateDotState {
  switch (state) {
    case "queued":
    case "running":
      return "ongoing";
    case "done":
      return "done";
    case "failed":
      return "error";
    case "cancelled":
      return "idle";
  }
}

function jobStateLabel(state: WorkflowJobState, locale: "zh" | "en"): string {
  switch (state) {
    case "queued":
      return textFor(locale, "排队中", "Queued");
    case "running":
      return textFor(locale, "运行中", "Running");
    case "done":
      return textFor(locale, "已完成", "Completed");
    case "failed":
      return textFor(locale, "失败", "Failed");
    case "cancelled":
      return textFor(locale, "已取消", "Cancelled");
  }
}

function formatPluginDisplayName(pluginId: string): string {
  const trimmed = pluginId.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

function resolveJobNodeLabel(
  nodeId: string | undefined,
  fleet: FleetSnapshotView,
  locale: "zh" | "en",
  isSource: boolean,
): string {
  const trimmed = nodeId?.trim() ?? "";
  if (!trimmed || trimmed === "local") {
    if (isSource) {
      return fleet.localHostname.trim() || textFor(locale, "本机", "Local");
    }
    return textFor(locale, "本机", "Local");
  }
  const matched = fleet.machines.find(
    (machine) =>
      machine.nodeId === trimmed
      || (machine.machineId && machine.machineId.toLowerCase() === trimmed.toLowerCase()),
  );
  return matched?.name ?? trimmed;
}

export function formatJobBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function sortWorkflowJobs(jobs: readonly WorkflowJobView[]): WorkflowJobView[] {
  return [...jobs].sort((a, b) => {
    const rank = (job: WorkflowJobView) => {
      if (job.state === "running") return 0;
      if (job.state === "queued") return 1;
      return 2;
    };
    const rankDiff = rank(a) - rank(b);
    if (rankDiff !== 0) return rankDiff;
    const startA = typeof a.startedAt === "number" && Number.isFinite(a.startedAt) ? a.startedAt : 0;
    const startB = typeof b.startedAt === "number" && Number.isFinite(b.startedAt) ? b.startedAt : 0;
    if (startB !== startA) return startB - startA;
    return a.jobId.localeCompare(b.jobId);
  });
}

function materializationBadgeMeta(
  entry: WorkflowJobMaterializationEntry,
  locale: "zh" | "en",
): { state: StateDotState; label: string } {
  switch (entry.state) {
    case "materialized":
      return {
        state: entry.conflictRenamed ? "warning" : "done",
        label: entry.conflictRenamed
          ? textFor(locale, "冲突已安全重命名", "Renamed to avoid overwrite")
          : textFor(locale, "已校验并物化", "Verified & materialized"),
      };
    case "materializing":
      return {
        state: "ongoing",
        label: textFor(locale, "正在下载物化…", "Materializing…"),
      };
    case "remote_only":
      return {
        state: "idle",
        label: textFor(locale, "远端大文件 (>50 MiB)", "Remote large file (>50 MiB)"),
      };
    case "failed":
      return {
        state: "error",
        label: textFor(locale, "物化失败", "Materialization failed"),
      };
  }
}

export interface CoordinationJobCardProps {
  job: WorkflowJobView;
  fleet: FleetSnapshotView;
  locale: "zh" | "en";
  busyKeys: Record<string, boolean>;
  errors: Record<string, string>;
  onCancelJob: (jobId: string) => void;
  onMaterializeJob: (jobId: string, path?: string) => void;
  onRemoteOpenAsset: (input: { peerId: string; path: string; pluginHint?: string }) => void;
}

export function CoordinationJobCard({
  job,
  fleet,
  locale,
  busyKeys,
  errors,
  onCancelJob,
  onMaterializeJob,
  onRemoteOpenAsset,
}: CoordinationJobCardProps) {
  const dotState = jobStateDot(job.state);
  const active = job.state === "queued" || job.state === "running";
  const cancelKey = `job-cancel:${job.jobId}`;
  const cancelBusy = Boolean(busyKeys[cancelKey]);
  const cancelError = errors[cancelKey];
  const percent = typeof job.progressPercent === "number" && Number.isFinite(job.progressPercent)
    ? Math.max(0, Math.min(100, Math.round(job.progressPercent)))
    : null;
  const showProgress = active || percent !== null;
  const stage = job.stageLabel?.trim() || "";
  const detail = job.progress?.trim() || "";
  const primaryStage = stage || (detail && detail !== `${percent}%` ? detail : "") || jobStateLabel(job.state, locale);
  const progressHeading = percent !== null ? `${primaryStage} · ${percent}%` : primaryStage;
  const extraDetail = stage && detail && detail !== stage && detail !== `${percent}%` ? detail : null;
  const sourceLabel = resolveJobNodeLabel(job.sourceNode, fleet, locale, true);
  const targetLabel = resolveJobNodeLabel(job.targetNode, fleet, locale, false);
  const pluginLabel = formatPluginDisplayName(job.pluginId);
  const outputs = Array.isArray(job.outputAssets) ? job.outputAssets : [];
  const isRemoteTarget = job.targetNode !== "local";

  return (
    <article
      className={css.card}
      data-coordination-job={job.jobId}
      data-job-state={job.state}
    >
      <div className={css.cardHeader}>
        <div className={css.identity}>
          <StateDot state={dotState} size={10} />
          <div className={css.titleGroup}>
            <span className={css.cardTitle} title={`${job.pluginId} · ${job.action}`}>
              {pluginLabel} · {job.action}
            </span>
            <span className={css.meta}>{sourceLabel} → {targetLabel}</span>
          </div>
        </div>
        <span className={css.badge} data-state={dotState}>
          {jobStateLabel(job.state, locale)}
        </span>
      </div>

      {showProgress && (
        <div className={css.progressBlock}>
          <div className={css.progressHeader}>
            <span className={css.progressLabel}>{progressHeading}</span>
            {extraDetail && <span className={css.progressDetail}>{extraDetail}</span>}
          </div>
          <div
            className={css.progressTrack}
            role="progressbar"
            aria-label={progressHeading}
            aria-valuemin={0}
            aria-valuemax={100}
            {...(percent !== null ? { "aria-valuenow": percent } : {})}
          >
            <div
              className={clsx(css.progressFill, percent === null && css.progressFillIndeterminate)}
              data-state={dotState}
              style={percent !== null ? { width: `${percent}%` } : undefined}
            />
          </div>
        </div>
      )}

      {job.error?.trim() && (
        <p className={clsx(css.summary, css.errorText)}>{job.error}</p>
      )}

      {outputs.length > 0 && (
        <div className={css.outputList}>
          {outputs.map((out) => {
            const mat = job.materialization?.[out.path];
            const displayPath = mat?.localPath?.trim() || out.path;
            const shortHash = out.sha256 ? out.sha256.slice(0, 8) : "";
            const matBadge = mat ? materializationBadgeMeta(mat, locale) : null;
            const matKey = `job-materialize:${job.jobId}:${out.path}`;
            const openKey = `job-remote-open:${job.jobId}:${out.path}`;
            const matBusy = Boolean(busyKeys[matKey]);
            const openBusy = Boolean(busyKeys[openKey]);
            const outputError = errors[matKey] || errors[openKey];
            const showMaterializeBtn = isRemoteTarget
              && (mat?.state === "remote_only" || mat?.state === "failed" || mat?.state === "materializing");
            const showRemoteOpenBtn = isRemoteTarget && job.state === "done";

            return (
              <div
                key={out.path}
                className={css.outputItem}
                data-job-output={out.path}
                data-materialization-state={mat?.state}
              >
                <div className={css.outputMetaRow}>
                  <span className={css.outputPath} title={displayPath}>{displayPath}</span>
                  <span className={css.outputSize}>{formatJobBytes(out.bytes)}</span>
                </div>
                <div className={css.outputDetails}>
                  {shortHash && (
                    <span className={css.shaBadge} title={out.sha256}>
                      sha256: {shortHash}
                    </span>
                  )}
                  {matBadge && (
                    <span
                      className={css.badge}
                      data-state={matBadge.state}
                      data-conflict-renamed={mat?.conflictRenamed ? "true" : undefined}
                    >
                      {matBadge.label}
                    </span>
                  )}
                </div>
                {mat?.state === "failed" && mat.error?.trim() && (
                  <p className={css.inlineError}>{mat.error}</p>
                )}
                {outputError && (
                  <p className={css.inlineError} role="alert">{outputError}</p>
                )}
                {(showMaterializeBtn || showRemoteOpenBtn) && (
                  <div className={css.outputActions}>
                    {showMaterializeBtn && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={matBusy || mat?.state === "materializing"}
                        onClick={() => onMaterializeJob(job.jobId, out.path)}
                      >
                        {textFor(locale, "下载并物化", "Download & materialize")}
                      </Button>
                    )}
                    {showRemoteOpenBtn && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={openBusy}
                        onClick={() => onRemoteOpenAsset({
                          peerId: job.targetNode,
                          path: out.path,
                          pluginHint: job.pluginId,
                        })}
                      >
                        {textFor(locale, "远端直开", "Open on remote")}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {cancelError && <p className={css.inlineError} role="alert">{cancelError}</p>}

      {active && (
        <div className={css.actions}>
          <Button
            size="sm"
            variant="outline"
            disabled={cancelBusy}
            onClick={() => onCancelJob(job.jobId)}
          >
            {textFor(locale, "取消", "Cancel")}
          </Button>
        </div>
      )}
    </article>
  );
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
  onCancelJob?: (jobId: string) => Promise<void>;
  onMaterializeJob?: (jobId: string, path?: string) => Promise<void>;
  onRemoteOpenAsset?: (input: { peerId: string; path: string; pluginHint?: string }) => Promise<void>;
  onRefreshFleet?: (options?: { force?: boolean }) => Promise<unknown>;
}

/** Rightbar coordination view surfacing pending remote approvals, delegations, compute offload jobs, and machine fleet overview. */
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
  onCancelJob,
  onMaterializeJob,
  onRemoteOpenAsset,
  onRefreshFleet,
}: CoordinationPanelProps) {
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const pendingApprovals = fleet.pendingApprovals;
  const delegations = useMemo(() => sortDelegations(fleet.delegations ?? []), [fleet.delegations]);
  const jobs = useMemo(() => sortWorkflowJobs(fleet.jobs ?? []), [fleet.jobs]);
  const activeJobCount = useMemo(
    () => jobs.filter((job) => job.state === "queued" || job.state === "running").length,
    [jobs],
  );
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

  const handleCancelJob = async (jobId: string) => {
    if (!onCancelJob) return;
    const key = `job-cancel:${jobId}`;
    setKeyBusy(key, true);
    setErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    try {
      await onCancelJob(jobId);
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : textFor(locale, "取消算力卸载作业失败，请重试", "Failed to cancel offload job.");
      setErrors((current) => ({ ...current, [key]: message }));
      showToast({ key: "peer-job-cancel-error", tone: "error", message });
    } finally {
      setKeyBusy(key, false);
    }
  };

  const handleMaterializeJob = async (jobId: string, path?: string) => {
    if (!onMaterializeJob) return;
    const key = `job-materialize:${jobId}:${path ?? ""}`;
    setKeyBusy(key, true);
    setErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    try {
      await onMaterializeJob(jobId, path);
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : textFor(locale, "下载并物化产物失败，请重试", "Failed to materialize remote output.");
      setErrors((current) => ({ ...current, [key]: message }));
      showToast({ key: "peer-job-materialize-error", tone: "error", message });
    } finally {
      setKeyBusy(key, false);
    }
  };

  const handleRemoteOpenAsset = async (input: { peerId: string; path: string; pluginHint?: string }, jobId: string) => {
    if (!onRemoteOpenAsset) return;
    const key = `job-remote-open:${jobId}:${input.path}`;
    setKeyBusy(key, true);
    setErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
    try {
      await onRemoteOpenAsset(input);
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : textFor(locale, "远端直开产物失败，请重试", "Failed to open remote asset.");
      setErrors((current) => ({ ...current, [key]: message }));
      showToast({ key: "peer-job-remote-open-error", tone: "error", message });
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
          {activeJobCount > 0 && (
            <span className={css.headerActiveBadge} data-active-jobs={activeJobCount}>
              {textFor(locale, `${activeJobCount} 运行中`, `${activeJobCount} running`)}
            </span>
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

        <section className={css.section} aria-label={textFor(locale, "算力卸载作业", "Compute offload jobs")}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{textFor(locale, "算力卸载作业", "Compute offload jobs")}</h3>
            <span className={css.sectionCount}>{jobs.length}</span>
          </div>
          {jobs.length === 0 ? (
            <p className={css.empty}>{textFor(locale, "暂无算力卸载作业", "No compute offload jobs yet")}</p>
          ) : (
            <div className={css.list}>
              {jobs.map((job) => (
                <CoordinationJobCard
                  key={job.jobId}
                  job={job}
                  fleet={fleet}
                  locale={locale}
                  busyKeys={busyKeys}
                  errors={errors}
                  onCancelJob={(jobId) => { void handleCancelJob(jobId); }}
                  onMaterializeJob={(jobId, path) => { void handleMaterializeJob(jobId, path); }}
                  onRemoteOpenAsset={(input) => { void handleRemoteOpenAsset(input, job.jobId); }}
                />
              ))}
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
