import type { SelectionReference } from "#contracts/selection-reference.ts";
import { localize as t } from "#ui/locale/preference.ts";
import css from "./SelectionRefRail.module.css";

function SelectionPinIcon() {
  return (
    <svg className={css.icon} viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5 6.2h6M5 9.6h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

export function SelectionRefRail({
  refs,
  onRemove,
  compact = false,
}: {
  refs: readonly SelectionReference[];
  onRemove(id: string): void;
  compact?: boolean;
}) {
  if (!refs.length) return null;
  return (
    <section
      className={`${css.rail} ${compact ? css.railCompact : ""}`}
      aria-label={t("已附加的选区与修改边界", "Attached selection and edit-boundary references")}
      data-composer-selection-rail=""
    >
      {refs.map((ref) => (
        <div
          key={ref.id}
          className={css.card}
          data-composer-selection-ref={ref.id}
          data-plugin-id={ref.pluginId}
          title={`${ref.workspacePath} (${ref.resourceVersion}) · ${ref.summary}`}
        >
          <div className={css.header}>
            <SelectionPinIcon />
            <span className={css.resource} data-selection-ref-resource="">{ref.resourceLabel}</span>
            <span className={css.version} data-selection-ref-version="">{ref.resourceVersion}</span>
            <span className={css.summary} data-selection-ref-summary="">{ref.summary}</span>
            <button
              type="button"
              className={css.remove}
              data-selection-ref-remove=""
              aria-label={t(`移除选区引用 ${ref.summary}`, `Remove selection reference ${ref.summary}`)}
              title={t("移除此选区引用", "Remove selection reference")}
              onClick={() => onRemove(ref.id)}
            >
              <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true">
                <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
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
        </div>
      ))}
    </section>
  );
}
