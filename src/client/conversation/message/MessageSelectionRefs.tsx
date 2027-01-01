import { useState } from "react";
import type { SelectionReference, SelectionReferenceErrorCode, SelectionRestoreResult } from "#contracts/selection-reference.ts";
import { localize as t } from "#ui/locale/preference.ts";
import css from "../composer/SelectionRefRail.module.css";

function SelectionPinIcon() {
  return (
    <svg className={css.icon} viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5 6.2h6M5 9.6h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

export function MessageSelectionRefs({
  refs,
  onRestore,
}: {
  refs: readonly SelectionReference[];
  onRestore?: (ref: SelectionReference) => Promise<SelectionRestoreResult>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, { code: SelectionReferenceErrorCode; message: string }>>({});

  if (!refs.length) return null;

  const handleClick = async (ref: SelectionReference) => {
    if (!onRestore || busyId === ref.id) return;
    setBusyId(ref.id);
    setErrors((current) => {
      if (!(ref.id in current)) return current;
      const next = { ...current };
      delete next[ref.id];
      return next;
    });
    try {
      const result = await onRestore(ref);
      if (!result.ok) {
        setErrors((current) => ({
          ...current,
          [ref.id]: {
            code: result.code ?? "restore_failed",
            message: result.message || t("无法恢复该选区。", "Could not restore this selection."),
          },
        }));
      }
    } catch (cause) {
      setErrors((current) => ({
        ...current,
        [ref.id]: {
          code: "restore_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        },
      }));
    } finally {
      setBusyId((current) => (current === ref.id ? null : current));
    }
  };

  return (
    <section
      className={css.messageList}
      aria-label={t("消息附带的选区引用", "Selection references attached to this message")}
      data-message-selection-refs=""
    >
      {refs.map((ref) => {
        const failure = errors[ref.id];
        const busy = busyId === ref.id;
        return (
          <div key={ref.id} className={css.messageItem}>
            <button
              type="button"
              className={css.messageCard}
              disabled={!onRestore || busy}
              data-message-selection-ref={ref.id}
              data-plugin-id={ref.pluginId}
              title={t(`点击回到选区：${ref.workspacePath} (${ref.resourceVersion})`, `Click to restore selection: ${ref.workspacePath} (${ref.resourceVersion})`)}
              onClick={() => { void handleClick(ref); }}
            >
              <div className={css.header}>
                <SelectionPinIcon />
                <span className={css.resource} data-selection-ref-resource="">{ref.resourceLabel}</span>
                <span className={css.version} data-selection-ref-version="">{ref.resourceVersion}</span>
                <span className={css.summary} data-selection-ref-summary="">{ref.summary}</span>
                <span className={css.restoreCue}>
                  {busy ? t("校验中…", "Checking…") : t("回到选区", "Restore")}
                </span>
              </div>
              {(ref.editScope || ref.preserve.length > 0) && (
                <div className={css.meta}>
                  {ref.editScope && (
                    <span className={css.scope} data-selection-ref-scope="">
                      {t(`边界：${ref.editScope}`, `Scope: ${ref.editScope}`)}
                    </span>
                  )}
                  {ref.preserve.map((item) => (
                    <span key={item} className={css.preserve} data-selection-ref-preserve="">
                      {t(`保留：${item}`, `Preserve: ${item}`)}
                    </span>
                  ))}
                </div>
              )}
            </button>
            {failure && (
              <div className={css.errorBanner} role="alert" data-selection-ref-error={failure.code}>
                {failure.message}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
