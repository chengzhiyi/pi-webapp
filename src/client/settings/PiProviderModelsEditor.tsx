import { useEffect, useState } from "react";
import { formatCapacity, parseCapacity } from "../../contracts/model-capacity.ts";
import { Button } from "#ui/primitives/Button.tsx";
import { IconChevronDownOutline14, IconChevronRightOutline14, IconRefreshOutline14, IconSearchOutline16 } from "#ui/primitives/icons/index.tsx";
import { localize as t } from "#ui/locale/preference.ts";
import type { ProviderModelChange, ProviderModelFields, ProviderModelRow, ProviderModelsView } from "../bridge/pi-bridge.ts";

interface Props {
  providerId: string;
  getModels: (providerId: string) => Promise<ProviderModelsView>;
  updateModel: (providerId: string, change: ProviderModelChange) => Promise<void>;
  onSummaryChange?: (summary: { enabled: number; total: number } | null) => void;
  onOpenConnection?: () => void;
}

type VisibilityFilter = "all" | "enabled" | "disabled";

function formatCompactContext(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const millions = Math.round((tokens / 1_000_000) * 10) / 10;
    return `${millions}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function ModelEditorRow({ model, position, disabled: outerBusy, onSave, onRemove, onToggleEnabled, onCancel }: {
  model: ProviderModelRow;
  position: number;
  disabled?: boolean;
  onSave: (model: ProviderModelFields) => Promise<void>;
  onRemove: () => Promise<void>;
  onToggleEnabled?: (enabled: boolean) => Promise<void>;
  onCancel?: () => void;
}) {
  const [id, setId] = useState(model.id);
  const [name, setName] = useState(model.name ?? "");
  const [contextWindow, setContextWindow] = useState(formatCapacity(model.contextWindow));
  const [maxTokens, setMaxTokens] = useState(formatCapacity(model.maxTokens));
  const [input, setInput] = useState<Array<"text" | "image">>(model.input?.length ? model.input : ["text"]);
  const [expanded, setExpanded] = useState(!model.id);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const newModel = !model.id;
  const enabled = model.enabled !== false;
  const removable = !newModel && (model.source === "custom" || model.overridden);
  const rowBusy = busy || Boolean(outerBusy);

  const save = async () => {
    const context = parseCapacity(contextWindow);
    const maximum = parseCapacity(maxTokens);
    if (!id.trim() || [context, maximum].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value <= 0))) {
      setError(t("请填写模型 ID，并使用正整数或 K/M 单位填写容量。", "Enter a model ID and positive token counts, optionally with K/M suffixes."));
      return;
    }
    setBusy(true); setError("");
    try {
      await onSave({ id: id.trim(), ...(name.trim() ? { name: name.trim() } : {}), ...(context === undefined ? {} : { contextWindow: context }), ...(maximum === undefined ? {} : { maxTokens: maximum }), input });
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("保存失败", "Could not save")); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true); setError("");
    try { await onRemove(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("操作失败", "Action failed")); setConfirmRemove(false); }
    finally { setBusy(false); }
  };
  const toggleEnabled = async () => {
    if (!onToggleEnabled || rowBusy) return;
    setBusy(true); setError("");
    try { await onToggleEnabled(!enabled); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("更新模型状态失败", "Could not update model state")); }
    finally { setBusy(false); }
  };
  const toggleInput = (value: "text" | "image") => {
    setInput((current) => {
      const next = current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
      return next.length ? next : current;
    });
  };

  const displayName = model.name?.trim() || model.id;
  const contextLabel = formatCompactContext(model.contextWindow);
  const supportsImage = model.input?.includes("image");

  return <div className={`pi-model-entry${!newModel && !enabled ? " pi-model-entry-disabled" : ""}${expanded ? " pi-model-entry-expanded" : ""}`}>
    {!newModel && <div className="pi-model-summary">
      <button
        type="button"
        className="pi-model-summary-main"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="pi-model-title-row">
          <span className="pi-model-display-name">{displayName}</span>
          {model.source === "custom" && <span className="pi-model-badge">{t("自定义", "Custom")}</span>}
          {model.overridden && <span className="pi-model-badge pi-model-badge-modified">{t("已修改", "Modified")}</span>}
        </span>
        <span className="pi-model-meta-row">
          <code className="pi-model-id-code">{model.id}</code>
          {contextLabel && <span className="pi-model-spec">{contextLabel}</span>}
          {supportsImage && <span className="pi-model-spec">{t("图片", "Vision")}</span>}
        </span>
      </button>
      <div className="pi-model-summary-controls">
        {onToggleEnabled && <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={enabled ? t(`禁用 ${displayName}`, `Disable ${displayName}`) : t(`启用 ${displayName}`, `Enable ${displayName}`)}
          title={enabled ? t("点击从模型选择器隐藏", "Click to hide from model picker") : t("点击在模型选择器中启用", "Click to show in model picker")}
          className="pi-model-switch"
          data-checked={enabled ? "" : undefined}
          disabled={rowBusy}
          onClick={() => { void toggleEnabled(); }}
        ><span className="pi-model-switch-thumb" /></button>}
        <button
          type="button"
          className="pi-model-expand-btn"
          aria-label={`${t("模型参数", "Model settings")} ${position}`}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >{expanded ? <IconChevronDownOutline14 size={14} /> : <IconChevronRightOutline14 size={14} />}</button>
      </div>
    </div>}
    {!expanded && error && <p className="pi-settings-error pi-model-row-error" role="alert">{error}</p>}
    {expanded && <div className="pi-model-details">
      <label>{t("模型 ID", "Model ID")}<input aria-label={`${t("模型 ID", "Model ID")} ${position}`} placeholder={t("模型 ID", "Model ID")} value={id} disabled={rowBusy || (!newModel && model.source === "builtin")} onChange={(event) => setId(event.target.value)} /></label>
      <label>{t("显示名称", "Display name")}<input aria-label={`${t("显示名称", "Display name")} ${position}`} placeholder={t("显示名称", "Display name")} value={name} disabled={rowBusy} onChange={(event) => setName(event.target.value)} /></label>
      <label>{t("上下文窗口", "Context window")}<input aria-label={`${t("上下文窗口", "Context window")} ${position}`} inputMode="decimal" placeholder="128K" value={contextWindow} disabled={rowBusy} onChange={(event) => setContextWindow(event.target.value)} /></label>
      <label>{t("最大输出 token 数", "Max output tokens")}<input aria-label={`${t("最大输出 token 数", "Max output tokens")} ${position}`} inputMode="decimal" placeholder="16K" value={maxTokens} disabled={rowBusy} onChange={(event) => setMaxTokens(event.target.value)} /></label>
      <fieldset className="pi-model-input-types"><legend>{t("输入类型", "Input types")}</legend>
        <label><input type="checkbox" checked={input.includes("text")} disabled={rowBusy || (input.length === 1 && input.includes("text"))} onChange={() => toggleInput("text")} />{t("文本", "Text")}</label>
        <label><input type="checkbox" checked={input.includes("image")} disabled={rowBusy || (input.length === 1 && input.includes("image"))} onChange={() => toggleInput("image")} />{t("图片", "Image")}</label>
      </fieldset>
      <div className="pi-model-actions">
        <Button variant="primary" size="sm" disabled={rowBusy} onClick={() => { void save(); }}>{busy ? t("保存中…", "Saving…") : t("保存模型", "Save model")}</Button>
        {newModel && onCancel && <Button variant="ghost" size="sm" disabled={rowBusy} onClick={onCancel}>{t("取消", "Cancel")}</Button>}
        {removable && <Button variant="outline" size="sm" className={model.source === "custom" ? "pi-btn-danger" : undefined} disabled={rowBusy} onClick={() => setConfirmRemove(!confirmRemove)}>{model.source === "custom" ? t("移除模型", "Remove model") : t("恢复默认", "Restore default")}</Button>}
      </div>
      {confirmRemove && <div className="pi-model-confirm">
        <span>{model.source === "custom" ? t("从配置中移除这个模型？", "Remove this model from configuration?") : t("撤销这个模型的自定义参数？", "Discard this model’s custom settings?")}</span>
        <div className="pi-model-confirm-actions">
          <Button variant={model.source === "custom" ? "outline" : "primary"} size="sm" className={model.source === "custom" ? "pi-btn-danger" : undefined} disabled={rowBusy} onClick={() => { void remove(); }}>{t("确认", "Confirm")}</Button>
          <Button variant="ghost" size="sm" disabled={rowBusy} onClick={() => setConfirmRemove(false)}>{t("取消", "Cancel")}</Button>
        </div>
      </div>}
      {error && <p className="pi-settings-error" role="alert">{error}</p>}
    </div>}
  </div>;
}

export function PiProviderModelsEditor({ providerId, getModels, updateModel, onSummaryChange, onOpenConnection }: Props) {
  const [view, setView] = useState<ProviderModelsView | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<VisibilityFilter>("all");
  const [adding, setAdding] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const reload = async () => {
    setError("");
    try { setView(await getModels(providerId)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("无法读取模型目录", "Could not load model catalog")); throw cause; }
  };
  useEffect(() => {
    setQuery("");
    setFilter("all");
    setConfirmReset(false);
    setAdding(false);
    setView(null);
    onSummaryChange?.(null);
    void reload().catch(() => {});
  }, [providerId]);

  const change = async (value: ProviderModelChange) => {
    setError("");
    await updateModel(providerId, value);
    setAdding(false);
    await reload().catch(() => {});
  };

  const runBulk = async (value: ProviderModelChange) => {
    setBulkBusy(true);
    setError("");
    try {
      await change(value);
      setConfirmReset(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("操作失败", "Action failed"));
    } finally {
      setBulkBusy(false);
    }
  };

  const allModels = view?.models ?? [];
  const enabledCount = allModels.filter((model) => model.enabled !== false).length;
  const disabledCount = allModels.length - enabledCount;
  const overriddenCount = allModels.filter((model) => model.overridden).length;

  useEffect(() => {
    if (view) onSummaryChange?.({ enabled: enabledCount, total: allModels.length });
  }, [view, enabledCount, allModels.length, onSummaryChange]);

  useEffect(() => {
    if (disabledCount === 0 && filter !== "all") setFilter("all");
  }, [disabledCount, filter]);

  const trimmedQuery = query.trim().toLocaleLowerCase();
  const models = allModels.filter((model) => {
    if (filter === "enabled" && model.enabled === false) return false;
    if (filter === "disabled" && model.enabled !== false) return false;
    if (!trimmedQuery) return true;
    return `${model.id} ${model.name ?? ""}`.toLocaleLowerCase().includes(trimmedQuery);
  });

  return <section className="pi-provider-models" aria-label={t("模型目录", "Model catalog")}>
    {view?.baseUrl && <div className="pi-provider-models-endpoint-bar">
      <p className="pi-provider-models-endpoint" title={view.baseUrl}>{t("API 地址", "API URL")}: <code>{view.baseUrl}</code></p>
      {onOpenConnection && <Button variant="ghost" size="sm" onClick={onOpenConnection}>{t("修改", "Edit")}</Button>}
    </div>}

    {error && <p className="pi-settings-error" role="alert">{error} {view && <Button variant="ghost" size="sm" onClick={() => { void reload().catch(() => {}); }}>{t("重试读取", "Retry")}</Button>}</p>}

    {!view ? error
      ? <Button variant="outline" size="sm" className="pi-model-add" onClick={() => { void reload().catch(() => {}); }}>{t("重试读取", "Retry")}</Button>
      : <p className="pi-provider-loading" role="status">{t("正在读取模型…", "Loading models…")}</p> : <>
      <div className="pi-model-toolbar">
        <div className="pi-model-toolbar-row">
          {allModels.length > 5 ? (
            <div className="pi-provider-search-wrap pi-model-search-wrap">
              <IconSearchOutline16 size={13} className="pi-provider-search-icon" />
              <input className="pi-provider-search pi-provider-search-padded pi-model-search" type="search" aria-label={t("搜索模型", "Search models")} placeholder={t("搜索模型名称或 ID…", "Search model name or ID…")} value={query} onChange={(event) => setQuery(event.target.value)} />
              {query && <button type="button" className="pi-provider-search-clear" aria-label={t("清空搜索", "Clear search")} onClick={() => setQuery("")}>×</button>}
            </div>
          ) : (
            <span className="pi-model-count-summary">
              {disabledCount > 0
                ? t(`已启用 ${enabledCount} / ${allModels.length} 个模型`, `${enabledCount} / ${allModels.length} models enabled`)
                : t(`共 ${allModels.length} 个模型`, `${allModels.length} models`)}
            </span>
          )}
          {!adding && <Button variant="outline" size="md" className="pi-model-add-btn" onClick={() => setAdding(true)}>{t("＋ 添加模型", "＋ Add model")}</Button>}
        </div>

        {(disabledCount > 0 || overriddenCount > 0) && <div className="pi-model-filter-bar">
          {disabledCount > 0 ? <div className="pi-provider-filter-row" role="group" aria-label={t("按启用状态筛选", "Filter by enabled state")}>
            <button type="button" className="pi-provider-filter-pill" data-active={filter === "all" ? "" : undefined} onClick={() => setFilter("all")}>{t("全部", "All")}<span className="pi-provider-filter-count">{allModels.length}</span></button>
            <button type="button" className="pi-provider-filter-pill" data-active={filter === "enabled" ? "" : undefined} onClick={() => setFilter("enabled")}>{t("已启用", "Enabled")}<span className="pi-provider-filter-count">{enabledCount}</span></button>
            <button type="button" className="pi-provider-filter-pill" data-active={filter === "disabled" ? "" : undefined} onClick={() => setFilter("disabled")}>{t("已禁用", "Disabled")}<span className="pi-provider-filter-count">{disabledCount}</span></button>
          </div> : <span />}
          <div className="pi-provider-models-tools">
            {disabledCount > 0 && <Button
              variant="ghost"
              size="sm"
              className="pi-model-reset-btn"
              disabled={bulkBusy}
              icon={<IconRefreshOutline14 size={12} />}
              onClick={() => { void runBulk({ action: "reset", scope: "visibility" }); }}
            >{t("恢复全部启用", "Enable all")}</Button>}
            {overriddenCount > 0 && <Button
              variant="ghost"
              size="sm"
              className="pi-model-reset-btn"
              disabled={bulkBusy}
              onClick={() => setConfirmReset(!confirmReset)}
            >{t("重置默认", "Reset defaults")}</Button>}
          </div>
        </div>}
      </div>

      {confirmReset && <div className="pi-model-confirm">
        <span>{t("将重新启用此提供方的全部模型，并恢复已修改内置模型的默认参数？", "Re-enable all models for this provider and discard custom overrides on built-in models?")}</span>
        <div className="pi-model-confirm-actions">
          <Button variant="primary" size="sm" disabled={bulkBusy} onClick={() => { void runBulk({ action: "reset", scope: "all" }); }}>{t("确认重置", "Reset")}</Button>
          <Button variant="ghost" size="sm" disabled={bulkBusy} onClick={() => setConfirmReset(false)}>{t("取消", "Cancel")}</Button>
        </div>
      </div>}

      {adding && <ModelEditorRow key="new" model={{ id: "", source: "custom", overridden: false, enabled: true }} position={allModels.length + 1} onSave={(fields) => change({ action: "save", model: fields })} onRemove={async () => setAdding(false)} onCancel={() => setAdding(false)} />}

      <div className="pi-model-list">{models.map((model, index) => <ModelEditorRow
        key={`${model.id}:${model.name}:${model.contextWindow}:${model.maxTokens}:${model.overridden}:${model.enabled !== false}`}
        model={model}
        position={index + 1}
        disabled={bulkBusy}
        onSave={(fields) => change({ action: "save", originalId: model.id, model: fields })}
        onRemove={() => change({ action: "remove", id: model.id })}
        onToggleEnabled={(nextEnabled) => change({ action: "set_enabled", id: model.id, enabled: nextEnabled })}
      />)}</div>
      {models.length === 0 && !adding && <p className="pi-provider-models-empty">{t("没有匹配的模型", "No matching models")}</p>}
    </>}
  </section>;
}
