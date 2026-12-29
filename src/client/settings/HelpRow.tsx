import { useState } from "react";
import { useLocale, textFor } from "#ui/locale/preference.ts";
import { writeClipboard } from "#ui/shared/primitives/clipboard.ts";
import { showToast } from "#ui/primitives/Toast.tsx";
import { helpLinks } from "./help-links.ts";
import { collectDiagnosticSummary } from "./diagnostic-summary.ts";
import css from "./HelpRow.module.css";

/** Settings → General entry point for the official documentation and sanitized diagnostic copy. */
export function HelpRow() {
  const locale = useLocale();
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyDiagnostics = async () => {
    if (copying) return;
    setCopying(true);
    try {
      const summary = await collectDiagnosticSummary();
      const ok = await writeClipboard(summary);
      if (ok) {
        setCopied(true);
        showToast({ key: "diag-summary-copied", tone: "info", message: t("已复制脱敏诊断摘要，可直接粘贴到 GitHub Issue。", "Copied sanitized diagnostic summary; ready to paste into a GitHub issue.") });
        setTimeout(() => setCopied(false), 2500);
      } else {
        showToast({ key: "diag-summary-failed", message: t("无法写入剪贴板，请检查浏览器权限。", "Could not copy to clipboard. Check browser permissions.") });
      }
    } finally {
      setCopying(false);
    }
  };

  return <section className={css.row} aria-label={t("帮助与文档", "Help & documentation")}>
    <div className={css.title}>{t("帮助与文档", "Help & documentation")}</div>
    <p className={css.summary}>{t("查看使用指南、快速开始和常见问题的解决方法。", "Read the guides, get started quickly, and find fixes for common problems.")}</p>
    <ul className={css.links}>
      {helpLinks(locale).map(link => <li key={link.id}>
        <a href={link.href} target="_blank" rel="noreferrer">{link.label}</a>
      </li>)}
      <li>
        <button type="button" className={css.linkButton} disabled={copying} onClick={() => void copyDiagnostics()}>
          {copied ? t("已复制脱敏诊断摘要", "Diagnostic summary copied") : t("复制脱敏诊断摘要", "Copy diagnostic summary")}
        </button>
      </li>
    </ul>
  </section>;
}
