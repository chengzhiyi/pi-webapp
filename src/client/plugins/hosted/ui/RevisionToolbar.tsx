import type { CSSProperties } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { HostedSafeAreaInsets } from "@chengzhiyi/pi-web-protocol";
import {
  HOSTED_FRAME_REVISION_CHANGED,
  normalizeRevisionEntityId,
  type HostedFrameRevisionChanged,
  type HostedRevisionChangedEvent,
  type HostedRevisionListResponse,
  type RevisionActor,
} from "#contracts/revisions.ts";
import { showToast } from "#ui/primitives/Toast.tsx";
import { hostedApi } from "../runtime/api.ts";
import { hostedFrames, type FrameAdapter } from "../runtime/frame-adapter.ts";
import styles from "./RevisionToolbar.module.css";

export interface RevisionToolbarProps {
  sessionId: string;
  pluginId: string;
  entityId: string;
  locale: "zh" | "en";
  safeAreaInsets?: HostedSafeAreaInsets;
  isBusy: () => boolean;
  isDirty: () => boolean;
  flush: () => Promise<void>;
  getAdapter: () => FrameAdapter | null;
}

function formatRelativeTime(ts: number, zh: boolean): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return zh ? "刚刚" : "just now";
  if (diffSec < 60) return zh ? `${diffSec}秒前` : `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return zh ? `${diffMin}分钟前` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return zh ? `${diffHr}小时前` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return zh ? `${diffDay}天前` : `${diffDay}d ago`;
}

function actorLabel(actor: RevisionActor, zh: boolean): string {
  switch (actor) {
    case "agent": return "AI";
    case "human": return zh ? "我" : "You";
    case "revert": return zh ? "恢复" : "Revert";
    case "import": return zh ? "导入" : "Import";
  }
}

function actorBadgeClass(actor: RevisionActor): string {
  switch (actor) {
    case "agent": return styles.badgeAgent;
    case "human": return styles.badgeHuman;
    case "revert": return styles.badgeRevert;
    case "import": return styles.badgeImport;
  }
}

export function RevisionToolbar({
  sessionId,
  pluginId,
  entityId,
  locale,
  safeAreaInsets,
  isBusy,
  isDirty,
  flush,
  getAdapter,
}: RevisionToolbarProps) {
  const zh = locale === "zh";
  const normalizedEntityId = normalizeRevisionEntityId(entityId) ?? entityId;
  const [data, setData] = useState<HostedRevisionListResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [note, setNote] = useState("");
  const [dismissedAiRevId, setDismissedAiRevId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const fetchSeqRef = useRef(0);
  const lastReloadedRevIdRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    try {
      const res = await hostedApi.revisionsList({
        sessionId,
        pluginId,
        entityId: normalizedEntityId,
      });
      if (seq !== fetchSeqRef.current) return;
      setData(res);
    } catch {
      // Transient fetch failures must not disturb active canvas editing.
    }
  }, [sessionId, pluginId, normalizedEntityId]);

  useEffect(() => {
    setOpen(false);
    setNote("");
    setDismissedAiRevId(null);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onRevisionChanged = (event: Event) => {
      const detail = (event as CustomEvent<HostedRevisionChangedEvent>).detail;
      if (!detail || detail.sessionId !== sessionId || detail.pluginId !== pluginId) return;
      const incomingEntity = normalizeRevisionEntityId(detail.entityId) ?? detail.entityId;
      if (incomingEntity !== normalizedEntityId) return;
      void refresh();
      if (detail.forceReload && detail.revId && lastReloadedRevIdRef.current !== detail.revId) {
        lastReloadedRevIdRef.current = detail.revId;
        const adapter = getAdapter();
        if (adapter) {
          const payload: HostedFrameRevisionChanged = {
            entityId: normalizedEntityId,
            revId: detail.revId,
            seq: detail.seq,
            actor: detail.actor,
            summary: detail.summary,
            forceReload: true,
          };
          void adapter.call(HOSTED_FRAME_REVISION_CHANGED, payload).catch(() => {});
        }
      }
    };
    window.addEventListener("pi:hosted-revision-changed", onRevisionChanged);
    return () => window.removeEventListener("pi:hosted-revision-changed", onRevisionChanged);
  }, [sessionId, pluginId, normalizedEntityId, refresh, getAdapter]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const executeRestore = useCallback(async (targetRevId: string, targetSeq: number, reasonText?: string) => {
    if (restoring) return;
    if (isBusy()) {
      showToast({
        tone: "error",
        message: zh
          ? "请先完成当前拖拽或输入后再恢复版本"
          : "Finish current drag or input before restoring",
      });
      return;
    }

    setRestoring(true);
    try {
      if (isDirty()) {
        try {
          await flush();
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : String(cause);
          showToast({
            tone: "error",
            message: zh
              ? `恢复前保存未落盘改动失败：${msg}`
              : `Failed to flush unsaved edits before restore: ${msg}`,
          });
          return;
        }
      }

      const trimmedReason = reasonText?.trim();
      const response = await hostedApi.revisionsRestore({
        sessionId,
        pluginId,
        entityId: normalizedEntityId,
        targetRevId,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      });

      setData({
        ...response.revisions,
        supportsRevisions: true,
        pluginId,
      });
      setOpen(false);
      setNote("");

      const headAfter = response.revisions.items[0];
      const payload: HostedFrameRevisionChanged = {
        entityId: normalizedEntityId,
        revId: response.restore.newRevId || headAfter?.revId || targetRevId,
        seq: response.restore.newSeq || headAfter?.seq || 1,
        actor: "revert",
        summary: headAfter?.summary || (zh ? `已恢复至 v${targetSeq}` : `Restored to v${targetSeq}`),
        forceReload: true,
      };
      lastReloadedRevIdRef.current = payload.revId;

      const adapter = getAdapter();
      if (adapter) {
        try {
          await adapter.call(HOSTED_FRAME_REVISION_CHANGED, payload);
        } catch {
          // Graceful fallback when a frame doesn't implement `revisionChanged`.
        }
        await hostedFrames.notifyRevisionChanged(sessionId, pluginId, payload, adapter.identity.mountId);
      } else {
        await hostedFrames.notifyRevisionChanged(sessionId, pluginId, payload);
      }

      const restoredLabel = targetSeq > 0 ? `v${targetSeq}` : targetRevId;
      showToast({
        tone: "info",
        message: zh
          ? `已恢复至 ${restoredLabel}（已记录为 v${response.restore.newSeq}，可随时重做）`
          : `Restored to ${restoredLabel} (saved as v${response.restore.newSeq})`,
      });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      showToast({
        tone: "error",
        message: zh ? `恢复版本失败：${msg}` : `Failed to restore revision: ${msg}`,
      });
    } finally {
      setRestoring(false);
    }
  }, [restoring, isBusy, isDirty, flush, sessionId, pluginId, normalizedEntityId, getAdapter, zh]);

  const headSeq = data?.headSeq ?? 0;
  const undoTarget = data?.supportsRevisions ? data.undoAiTarget : null;
  const showUndoPill = Boolean(undoTarget && dismissedAiRevId !== undoTarget.aiRevId);

  const safeStyle = safeAreaInsets
    ? ({
        "--rev-safe-top": `${Math.max(0, Math.round(safeAreaInsets.top || 0))}px`,
        "--rev-safe-right": `${Math.max(0, Math.round(safeAreaInsets.right || 0))}px`,
      } as CSSProperties)
    : undefined;

  return (
    <div ref={rootRef} className={styles.root} style={safeStyle} data-testid="hosted-revision-toolbar">
      <div className={styles.bar}>
        <button
          type="button"
          className={styles.historyBtn}
          aria-expanded={open}
          data-testid="revision-history-btn"
          title={zh ? "查看与恢复画布版本历史" : "View and restore canvas version history"}
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next) void refresh();
          }}
        >
          <span>{headSeq > 0 ? `v${headSeq}` : (zh ? "版本" : "History")}</span>
          <span aria-hidden="true">▾</span>
        </button>
      </div>

      {showUndoPill && undoTarget && (
        <div className={styles.undoPill} data-testid="revision-undo-pill">
          <span className={`${styles.badge} ${styles.badgeAgent}`}>AI</span>
          <span className={styles.undoText} title={undoTarget.aiSummary}>
            {undoTarget.aiSummary
              ? (zh ? `AI 已更新：${undoTarget.aiSummary}` : `AI updated: ${undoTarget.aiSummary}`)
              : (zh ? "AI 已更新" : "AI updated")}
          </span>
          <input
            type="text"
            className={styles.undoNote}
            value={note}
            onChange={event => setNote(event.target.value)}
            placeholder={zh ? "可选：告诉 Agent 撤回原因…" : "Optional note for agent…"}
            data-testid="revision-undo-note"
          />
          <button
            type="button"
            className={styles.undoBtn}
            disabled={restoring}
            data-testid="revision-undo-ai-btn"
            onClick={() => void executeRestore(undoTarget.targetRevId, undoTarget.targetSeq, note)}
          >
            {restoring ? (zh ? "撤回中…" : "Undoing…") : (zh ? "撤回" : "Undo")}
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={() => {
              setOpen(true);
              void refresh();
            }}
          >
            {zh ? "版本" : "History"}
          </button>
          <button
            type="button"
            className={styles.dismissBtn}
            aria-label={zh ? "收起" : "Dismiss"}
            title={zh ? "收起（仍可在版本历史中撤回）" : "Dismiss (still available in Version History)"}
            onClick={() => setDismissedAiRevId(undoTarget.aiRevId)}
          >
            ×
          </button>
        </div>
      )}

      {open && (
        <div className={styles.popover} data-testid="revision-history-popover">
          <div className={styles.popoverHeader}>
            <span className={styles.popoverTitle}>{zh ? "版本历史" : "Version History"}</span>
            <span className={styles.popoverCount}>
              {data?.items.length
                ? (zh ? `共 ${data.items.length} 版` : `${data.items.length} revisions`)
                : (zh ? "暂无记录" : "No revisions yet")}
            </span>
          </div>
          <div className={styles.list} data-testid="revision-history-list">
            {!data?.items.length ? (
              <div className={styles.empty}>
                {zh
                  ? "AI 或你保存修改后，这里会自动记录可恢复版本。"
                  : "Revisions appear here automatically as you and your agent edit."}
              </div>
            ) : (
              data.items.map(item => {
                const isHead = item.revId === data.headRevId;
                return (
                  <div
                    key={item.revId}
                    className={`${styles.row}${isHead ? ` ${styles.rowHead}` : ""}`}
                    data-rev-id={item.revId}
                    data-rev-seq={item.seq}
                  >
                    <div className={styles.rowTop}>
                      <div className={styles.rowMeta}>
                        <span className={styles.seq}>v{item.seq}</span>
                        <span className={`${styles.badge} ${actorBadgeClass(item.actor)}`}>
                          {actorLabel(item.actor, zh)}
                        </span>
                        <span className={styles.time}>{formatRelativeTime(item.createdAt, zh)}</span>
                      </div>
                      {isHead ? (
                        <span className={styles.currentTag}>{zh ? "当前" : "Current"}</span>
                      ) : (
                        <button
                          type="button"
                          className={styles.restoreBtn}
                          disabled={restoring}
                          data-testid={`revision-restore-v${item.seq}`}
                          onClick={() => void executeRestore(item.revId, item.seq)}
                        >
                          {zh ? "恢复" : "Restore"}
                        </button>
                      )}
                    </div>
                    <div className={styles.summary}>{item.summary}</div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
