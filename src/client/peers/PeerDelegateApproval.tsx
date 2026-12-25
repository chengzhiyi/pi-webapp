import { useState } from "react";
import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import {
  PEER_DELEGATE_APPROVAL,
  type PeerDelegateApprovalData,
  type PeerDelegateApprovalDecision,
} from "#contracts/fleet.ts";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import { Button } from "#ui/shared/primitives/Button.tsx";
import css from "./PeerDelegateApproval.module.css";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** A pending request from the agent to delegate a task to a peer machine, if `request` is one. */
export function parsePeerDelegateApproval(
  request: WebInteraction | undefined,
): (PeerDelegateApprovalData & { requestId: string }) | null {
  if (
    !request ||
    request.pluginId !== BUILTIN_IDS.peers ||
    request.kind !== PEER_DELEGATE_APPROVAL ||
    !isNonEmptyString(request.requestId)
  ) {
    return null;
  }
  const raw = request.data;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(data.peerId) ||
    !isNonEmptyString(data.peerName) ||
    !isNonEmptyString(data.title) ||
    !isNonEmptyString(data.prompt)
  ) {
    return null;
  }
  if (data.workspaceId !== undefined && typeof data.workspaceId !== "string") return null;
  if (data.workspacePath !== undefined && typeof data.workspacePath !== "string") return null;

  return {
    requestId: request.requestId,
    peerId: data.peerId,
    peerName: data.peerName,
    ...(data.workspaceId !== undefined ? { workspaceId: data.workspaceId } : {}),
    ...(data.workspacePath !== undefined ? { workspacePath: data.workspacePath } : {}),
    title: data.title,
    prompt: data.prompt,
  };
}

const copy = {
  zh: {
    heading: "Pi 想向远端机器委派任务",
    machine: "目标机器",
    workspace: "目标工作区",
    scratch: "默认临时工作区 (scratch)",
    taskTitle: "任务标题",
    promptLabel: "将发送到远端的完整指令",
    hint: "批准后会在目标机器创建独立后台会话执行。信任仅在当前主会话内存中生效，关闭或重载后自动失效。",
    approve: "批准执行",
    trustSession: "本次主会话信任此机器",
    deny: "拒绝",
    failed: "未能提交决定，请重试。",
  },
  en: {
    heading: "Pi wants to delegate a task to a peer machine",
    machine: "Target machine",
    workspace: "Target workspace",
    scratch: "Default scratch workspace",
    taskTitle: "Task title",
    promptLabel: "Full prompt to send to the peer",
    hint: "Approving starts an isolated background session on the target machine. Session trust lives in memory for this chat only and clears on close or reload.",
    approve: "Approve",
    trustSession: "Trust this machine for this session",
    deny: "Deny",
    failed: "Could not submit your decision. Try again.",
  },
};

export interface PeerDelegateApprovalProps {
  approval: PeerDelegateApprovalData;
  locale: "zh" | "en";
  decide(value: PeerDelegateApprovalDecision): Promise<void>;
}

/** Upfront consent card (Decision 1A) showing exact target peer, workspace, title, and full prompt. */
export function PeerDelegateApproval({ approval, locale, decide }: PeerDelegateApprovalProps) {
  const t = copy[locale];
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const answer = (decision: PeerDelegateApprovalDecision) => {
    setBusy(true);
    setFailed(false);
    decide(decision).catch(() => {
      setFailed(true);
      setBusy(false);
    });
  };

  const workspaceLabel = approval.workspacePath?.trim()
    || approval.workspaceId?.trim()
    || t.scratch;
  const showWorkspaceId = Boolean(
    approval.workspacePath?.trim()
    && approval.workspaceId?.trim()
    && approval.workspaceId.trim() !== approval.workspacePath.trim(),
  );
  const showPeerId = approval.peerId !== approval.peerName;

  return (
    <section
      role="alertdialog"
      aria-label={t.heading}
      data-peer-delegate-approval={approval.peerId}
      className={css.card}
    >
      <div className={css.header}>
        <strong className={css.title}>{t.heading}</strong>
      </div>
      <dl className={css.meta}>
        <dt>{t.machine}</dt>
        <dd>
          {approval.peerName}
          {showPeerId ? <span className={css.metaSubtle}> ({approval.peerId})</span> : null}
        </dd>
        <dt>{t.workspace}</dt>
        <dd>
          {workspaceLabel}
          {showWorkspaceId ? <span className={css.metaSubtle}> ({approval.workspaceId})</span> : null}
        </dd>
        <dt>{t.taskTitle}</dt>
        <dd>{approval.title}</dd>
      </dl>
      <span className={css.promptLabel}>{t.promptLabel}</span>
      <pre className={css.prompt}>{approval.prompt}</pre>
      <span className={css.hint}>{t.hint}</span>
      {failed ? <span role="alert" className={css.error}>{t.failed}</span> : null}
      <div className={css.actions}>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => answer({ allow: false })}>
          {t.deny}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => answer({ allow: true, trustForSession: true })}
        >
          {t.trustSession}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={() => answer({ allow: true, trustForSession: false })}
        >
          {t.approve}
        </Button>
      </div>
    </section>
  );
}
