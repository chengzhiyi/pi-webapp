import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { IconCheckOutline16, IconChevronDownOutline14, IconChevronLeftOutline14, IconChevronRightOutline14, IconDataOutline16, IconSearchOutline16 } from "#ui/primitives/icons/index.tsx";
import type { ModelOption } from "#client/bridge/pi-bridge.ts";
import { MenuSurface } from "#ui/shared/primitives/MenuSurface.tsx";
import css from "./ModelSelect.module.css";
import { localize as t } from "#ui/locale/preference.ts";

interface Props {
  openSignal?: number;
  /** Icon-only trigger (the floating composer); the model and effort stay in its tooltip and label. */
  compact?: boolean;
  current: string | null;
  models: ModelOption[];
  disabled: boolean;
  onSelect: (provider: string, id: string) => Promise<void>;
  thinkingLevel: string | null;
  thinkingLevels: string[];
  onSelectThinkingLevel: (level: string) => Promise<void>;
}

/** Model picker backed by Pi's available-model directory. */
export function PiModelSelect({ openSignal = 0, compact = false, current, models, disabled, onSelect, thinkingLevel, thinkingLevels, onSelectThinkingLevel }: Props) {
  const effortNames: Record<string, string> = { off: t("关闭", "Off"), minimal: t("极低", "Minimal"), low: t("低", "Low"), medium: t("中", "Medium"), high: t("高", "High"), xhigh: t("极高", "Extra high") };
  const [open, setOpen] = useState(false);
  const lastOpenSignal = useRef(openSignal);
  useEffect(() => {
    if (openSignal === lastOpenSignal.current) return;
    lastOpenSignal.current = openSignal;
    if (!disabled) {
      setPane("model");
      setQuery("");
      setOpen(true);
    }
  }, [openSignal, disabled]);
  const [pane, setPane] = useState<"root" | "model" | "effort">("root");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({ visibility: "hidden", left: 0, top: 0 });
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const trimmedQuery = query.trim().toLocaleLowerCase();
  const filteredModels = useMemo(() => {
    if (!trimmedQuery) return models;
    return models.filter((model) =>
      `${model.name} ${model.id} ${model.provider} ${model.providerName ?? ""}`.toLocaleLowerCase().includes(trimmedQuery),
    );
  }, [models, trimmedQuery]);
  const groups = useMemo(() => {
    const grouped = new Map<string, { label: string; items: ModelOption[] }>();
    for (const model of filteredModels) {
      const existing = grouped.get(model.provider);
      if (existing) existing.items.push(model);
      else grouped.set(model.provider, { label: model.providerName || model.provider, items: [model] });
    }
    return [...grouped];
  }, [filteredModels]);
  const selected = models.find((model) => `${model.provider}/${model.id}` === current);
  const label = selected?.name || (current && current !== "unknown/unknown" ? current : t("选择模型", "Choose a model"));
  const effortLabel = thinkingLevels.length > 1 && thinkingLevel ? effortNames[thinkingLevel] ?? thinkingLevel : null;
  const showSearch = models.length > 6;

  const close = (restoreFocus = false) => {
    setOpen(false);
    setPane("root");
    setQuery("");
    if (restoreFocus) triggerRef.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  useEffect(() => {
    if (open && pane === "model" && showSearch) {
      searchRef.current?.focus();
    }
  }, [open, pane, showSearch]);
  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !menuRef.current) return;
    const place = () => {
      if (!triggerRef.current || !menuRef.current) return;
      const anchor = triggerRef.current.getBoundingClientRect();
      const menu = menuRef.current.getBoundingClientRect();
      const left = Math.max(16, Math.min(anchor.right - menu.width, innerWidth - menu.width - 16));
      const top = anchor.top - menu.height - 8 >= 16 ? anchor.top - menu.height - 8 : Math.min(anchor.bottom + 8, innerHeight - menu.height - 16);
      setPosition({ left, top });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open, pane, filteredModels.length, query]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (pane === "model" && query) { setQuery(""); return; }
      if (pane === "root") close(true);
      else { setQuery(""); setPane("root"); }
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]') ?? [])].filter((item) => !item.disabled);
    if (items.length === 0) return;
    if (document.activeElement === searchRef.current) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[0]?.focus();
      }
      return;
    }
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };
  const choose = async (model: ModelOption) => {
    if (`${model.provider}/${model.id}` === current) { close(true); return; }
    setBusy(true);
    try { await onSelect(model.provider, model.id); close(true); }
    catch { /* The Pi bridge displays the request error beside the composer. */ }
    finally { setBusy(false); }
  };
  const chooseEffort = async (level: string) => {
    if (level === thinkingLevel) { close(true); return; }
    setBusy(true);
    try { await onSelectThinkingLevel(level); close(true); }
    catch { /* The Pi bridge displays the request error beside the composer. */ }
    finally { setBusy(false); }
  };

  return <div ref={rootRef} className={css.root} onKeyDown={onKeyDown}>
    <button ref={triggerRef} className={`${css.trigger} ${compact ? css.compact : ""}`} data-compact={compact || undefined} type="button" aria-label={t(`切换模型，当前 ${label}${effortLabel ? `，推理强度${effortLabel}` : ""}`, `Change model, current ${label}${effortLabel ? `, reasoning effort ${effortLabel}` : ""}`)} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? `${id}-menu` : undefined} title={effortLabel ? `${label} · ${effortLabel}` : label} disabled={disabled || busy} onClick={() => open ? close() : setOpen(true)}>
      {compact
        ? <svg className={css.triggerIcon} viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.35" aria-hidden="true">
            <path d="M6.8 2.2 8 5.4l3.2 1.2L8 7.8 6.8 11 5.6 7.8 2.4 6.6 5.6 5.4z" strokeLinejoin="round" />
            <path d="M12.2 9.4l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z" strokeLinejoin="round" />
          </svg>
        : <IconDataOutline16 className={css.triggerIcon} size={16} />}
      {!compact && <span className={css.triggerLabel}>{label}</span>}
      {!compact && effortLabel && <span className={css.triggerEffort}>{effortLabel}</span>}
      {!compact && <IconChevronDownOutline14 className={`${css.chevron} ${open ? css.chevronOpen : ""}`} />}
    </button>
    {open && createPortal(<MenuSurface ref={menuRef} id={`${id}-menu`} role="menu" aria-label={t("选择模型", "Choose model")} className={`${css.menu} ${pane === "model" ? css.menuModel : ""}`} style={position} onKeyDown={onKeyDown}>
      {pane === "root" ? <><button type="button" role="menuitem" className={css.cell} onClick={() => setPane("model")}><span className={css.cellLabel}>{t("模型", "Model")}</span><span className={css.cellValue}>{label}</span><IconChevronRightOutline14 className={css.cellChevron} /></button>{effortLabel && <button type="button" role="menuitem" className={css.cell} onClick={() => setPane("effort")}><span className={css.cellLabel}>{t("推理强度", "Reasoning effort")}</span><span className={css.cellValue}>{effortLabel}</span><IconChevronRightOutline14 className={css.cellChevron} /></button>}</> : pane === "model" ? <>
        <div className={css.paneTop}>
          <button type="button" className={css.backButton} onClick={() => { setQuery(""); setPane("root"); }}>
            <IconChevronLeftOutline14 size={14} />
            <span>{t("模型", "Model")}</span>
          </button>
          {showSearch && <div className={css.searchWrap}>
            <IconSearchOutline16 size={13} className={css.searchIcon} />
            <input ref={searchRef} type="search" className={css.searchInput} aria-label={t("搜索模型", "Search models")} placeholder={t("搜索模型", "Search models")} value={query} onChange={(event) => setQuery(event.target.value)} />
            {query && <button type="button" className={css.searchClear} aria-label={t("清空搜索", "Clear search")} onClick={() => { setQuery(""); searchRef.current?.focus(); }}>×</button>}
          </div>}
        </div>
        <div className={css.groups}>
          {groups.map(([provider, group]) => <section className={css.group} role="group" aria-label={group.label} key={provider}>
            <div className={css.groupTitle}>{group.label}</div>
            {group.items.map((model) => <button key={model.id} type="button" role="menuitemradio" aria-checked={`${model.provider}/${model.id}` === current} className={`${css.option} ${`${model.provider}/${model.id}` === current ? css.selected : ""}`} title={model.name || model.id} disabled={busy} onClick={() => { void choose(model); }}><span className={css.optionCopy}><span className={css.modelName}>{model.name || model.id}</span></span><span className={css.check}>{`${model.provider}/${model.id}` === current && <IconCheckOutline16 />}</span></button>)}
          </section>)}
          {models.length === 0 && <div className={css.empty}>{t("暂无可用模型", "No models available")}</div>}
          {models.length > 0 && filteredModels.length === 0 && <div className={css.empty}>{t("没有匹配的模型", "No matching models")}</div>}
        </div>
      </> : <>
        <div className={css.paneTop}>
          <button type="button" className={css.backButton} onClick={() => setPane("root")}>
            <IconChevronLeftOutline14 size={14} />
            <span>{t("推理强度", "Reasoning effort")}</span>
          </button>
        </div>
        <div className={css.groups}>{thinkingLevels.map((level) => <button key={level} type="button" role="menuitemradio" aria-checked={level === thinkingLevel} className={`${css.option} ${level === thinkingLevel ? css.selected : ""}`} disabled={busy} onClick={() => { void chooseEffort(level); }}><span className={css.optionCopy}><span className={css.modelName}>{effortNames[level] ?? level}</span></span><span className={css.check}>{level === thinkingLevel && <IconCheckOutline16 />}</span></button>)}</div>
      </>}
    </MenuSurface>, document.body)}
  </div>;
}
