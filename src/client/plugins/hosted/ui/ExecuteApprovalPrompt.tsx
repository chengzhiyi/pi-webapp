import type { HostedExecuteApproval } from "#contracts/hosted-plugins.ts";
import css from "./ExecuteApprovalPrompt.module.css";

const text = {
  zh: {
    title: "插件请求执行权限",
    body: (plugin: string, title: string) => `插件 ${plugin} 请求让后台任务「${title}」获得文件写入与命令执行权限。`,
    scope: "该任务此前仅具备只读权限。授权仅对本次请求生效，不会被永久记住。",
    allow: "允许本次",
    deny: "拒绝",
  },
  en: {
    title: "Plugin requests execute permission",
    body: (plugin: string, title: string) => `Plugin ${plugin} wants background task "${title}" to gain file write and command access.`,
    scope: "This task was read-only until now. Consent applies once and is never remembered.",
    allow: "Allow once",
    deny: "Deny",
  },
};

/** Explicit human gate: one prompt per request, never auto-dismissed, no remembered consent. */
export function ExecuteApprovalPrompt({ approvals, locale, decide }: { approvals: HostedExecuteApproval[]; locale: "zh" | "en"; decide(id: string, decision: "allow" | "deny"): void }) {
  const t = text[locale];
  if (!approvals.length) return null;
  return (
    <div className={css.stack} data-execute-approval-stack="">
      <section className={css.card} role="alertdialog" aria-label={t.title}>
        <div className={css.head}>
          <span className={css.icon} aria-hidden="true">
            <svg viewBox="0 0 16 16" width="15" height="15" fill="none">
              <path d="M8 2.2 13.8 12.6a.9.9 0 0 1-.8 1.4H3a.9.9 0 0 1-.8-1.4L8 2.2Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
              <path d="M8 6.1v3.4M8 11.4v.6" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
            </svg>
          </span>
          <strong className={css.title}>{t.title}</strong>
        </div>
        {approvals.map((item) => (
          <div className={css.item} key={item.id}>
            <p className={css.body}>{t.body(item.pluginId, item.title)}</p>
            <p className={css.scope}>{t.scope}</p>
            <div className={css.actions}>
              <button type="button" className={css.deny} onClick={() => decide(item.id, "deny")}>{t.deny}</button>
              <button type="button" className={css.allow} onClick={() => decide(item.id, "allow")}>{t.allow}</button>
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
