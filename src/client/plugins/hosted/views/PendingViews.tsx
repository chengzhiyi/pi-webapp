import { useEffect, useState } from "react";
import type { HostedPendingView } from "#contracts/hosted-plugins.ts";
import { Button } from "#ui/primitives/Button.tsx";
import { hostedApi } from "../runtime/api.ts";
import css from "../ui/management.module.css";

/** Views the host still holds for a plugin. After a barrier timeout this is the only way to
 * resolve one whose window is gone: discarding is explicit and never counts as a save. */
export function PendingViews({ pluginId, t, onResolved }: { pluginId: string; t: (zh: string, en: string) => string; onResolved?(): void }) {
  const [views, setViews] = useState<HostedPendingView[] | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState(""), [working, setWorking] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    hostedApi.pendingViews(pluginId).then(value => { if (alive) setViews(value.views); }).catch(cause => { if (alive) setError(String(cause)); });
    return () => { alive = false; };
  }, [pluginId, attempt]);
  const discardMany = async (targets: HostedPendingView[]) => {
    if (!targets.length) return;
    setWorking(true); setError("");
    let changed = false;
    try {
      for (const view of targets) {
        await hostedApi.view({ pluginId: view.pluginId, sessionId: view.sessionId, generation: view.generation, mountId: view.mountId, viewToken: view.viewToken, operation: "discard", confirmation: "discard-unconfirmed-edits" });
        changed = true;
      }
      setConfirm(null); setAttempt(value => value + 1);
      onResolved?.();
    } catch (cause) {
      setError(String(cause));
      if (changed) { setAttempt(value => value + 1); onResolved?.(); }
    } finally { setWorking(false); }
  };
  if (!views?.length && !error) return null;
  const staleViews = (views ?? []).filter(view => view.stale === true);
  const bulkTargets = staleViews.length > 1 ? staleViews : staleViews.length === 0 && (views?.length ?? 0) > 1 ? views! : [];
  const bulkStaleOnly = staleViews.length > 1;
  return <div className={css.pendingViews} data-pending-views>
    <p>{t("宿主仍持有以下视图。已失联的视图通常来自已关闭的窗口，可丢弃后重试更新；仍活跃的窗口请先保存并关闭。丢弃不会保存内容，无法找回的修改可能永久丢失。", "The host still holds these views. Disconnected views are usually from closed windows and can be discarded before retrying; save and close active windows first. Discarding does not save content; unrecovered edits may be permanently lost.")}</p>
    {bulkTargets.length > 1 && <div className={css.actions}>
      {confirm === "bulk"
        ? <>
          <Button variant="outline" size="sm" disabled={working} onClick={() => void discardMany(bulkTargets)}>
            {bulkStaleOnly
              ? t(`确认丢弃全部 ${bulkTargets.length} 个已失联视图`, `Confirm discard all ${bulkTargets.length} disconnected views`)
              : t(`确认丢弃全部 ${bulkTargets.length} 个视图`, `Confirm discard all ${bulkTargets.length} views`)}
          </Button>
          <Button variant="outline" size="sm" disabled={working} onClick={() => setConfirm(null)}>{t("取消", "Cancel")}</Button>
        </>
        : <Button variant="outline" size="sm" disabled={working} onClick={() => setConfirm("bulk")}>
          {bulkStaleOnly
            ? t(`一键丢弃全部已失联视图（${bulkTargets.length}）`, `Discard all disconnected views (${bulkTargets.length})`)
            : t(`一键丢弃全部视图（${bulkTargets.length}）`, `Discard all views (${bulkTargets.length})`)}
        </Button>}
    </div>}
    {views?.map(view => <div className={css.pendingViewRow} key={view.viewToken}>
      <code>
        {view.kind} · {view.mountId} · {t("会话", "session")} {view.sessionId}
        {view.stale === true ? ` · ${t("已失联", "disconnected")}` : view.stale === false ? ` · ${t("活跃中", "active")}` : ""}
        {view.dirty || view.busy ? ` · ${t("有未确认修改", "unconfirmed edits")}` : ""}
      </code>{" "}
      {confirm === view.viewToken
        ? <><Button variant="outline" size="sm" disabled={working} onClick={() => void discardMany([view])}>{t("确认丢弃", "Confirm discard")}</Button> <Button variant="outline" size="sm" disabled={working} onClick={() => setConfirm(null)}>{t("取消", "Cancel")}</Button></>
        : <Button variant="outline" size="sm" disabled={working} onClick={() => setConfirm(view.viewToken)}>{t("丢弃此视图", "Discard this view")}</Button>}
    </div>)}
    {error && <p className={css.error} role="alert">{error}</p>}
  </div>;
}
