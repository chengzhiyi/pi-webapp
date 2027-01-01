/** Settings panel with Pi-owned section content. */
import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { useLocale } from "#ui/locale/preference.ts";
import { IconArchiveOutline20, IconCloseOutline16, IconDataOutline16, IconPersonalizationOutline16, IconSettingsOutline16, IconSkillOutline16 } from "#ui/primitives/icons/index.tsx";
import css from "./SettingsRoot.module.css";

export interface SettingsSection {
  id: string;
  label: string;
}

interface SettingsHeaderSlots {
  start: HTMLDivElement | null;
  actions: HTMLDivElement | null;
  resetScroll: () => void;
}

const noop = () => {};
const SettingsHeaderContext = createContext<SettingsHeaderSlots>({ start: null, actions: null, resetScroll: noop });

export function SettingsHeader({ children, actions, resetKey }: { children?: ReactNode; actions?: ReactNode; resetKey?: string }) {
  const slots = useContext(SettingsHeaderContext);
  useEffect(() => {
    if (resetKey !== undefined) slots.resetScroll();
  }, [slots.resetScroll, resetKey]);
  return <>
    {children && slots.start ? createPortal(children, slots.start) : null}
    {actions && slots.actions ? createPortal(actions, slots.actions) : null}
  </>;
}

function navIcon(id: string) {
  if (id === "general") return <IconSettingsOutline16 className={css.navIcon} size={16} />;
  if (id === "models") return <IconDataOutline16 className={css.navIcon} size={16} />;
  if (id === "packages") return <IconArchiveOutline20 className={css.navIcon} size={16} />;
  if (id === "skills") return <IconSkillOutline16 className={css.navIcon} size={16} />;
  return <IconPersonalizationOutline16 className={css.navIcon} size={16} />;
}

interface Props {
  title: string;
  sections: readonly SettingsSection[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose: () => void;
  children: ReactNode;
}

export function SettingsPanel({ title, sections, activeId, onSelect, onClose, children }: Props) {
  const locale = useLocale();
  const titleId = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const [headerStart, setHeaderStart] = useState<HTMLDivElement | null>(null);
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    closeButton.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !(event.target instanceof Element && event.target.closest('[role="menu"]'))) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const resetScroll = useRef(() => {
    if (optionsRef.current) optionsRef.current.scrollTop = 0;
    setScrolled(false);
  }).current;

  useEffect(() => {
    resetScroll();
  }, [activeId, resetScroll]);

  return <div className={css.overlay} role="presentation">
    <div className={css.mask} aria-hidden="true" onClick={onClose} />
    <div className={css.panel} role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <nav className={css.nav} aria-label={locale === "zh" ? "Pi 设置分类" : "Pi settings sections"}>
        <div className={css.navTitle} id={titleId}>{title}</div>
        <div className={css.navList}>{sections.map((section) => <button
          key={section.id}
          type="button"
          className={`${css.navCell} ${activeId === section.id ? css.active : ""}`}
          aria-current={activeId === section.id ? "true" : undefined}
          onClick={() => onSelect(section.id)}
        >{navIcon(section.id)}<span className={css.navLabel}>{section.label}</span></button>)}</div>
      </nav>
      <div className={css.content}>
        <header className={css.header} data-scrolled={scrolled ? "" : undefined}>
          <div className={css.headerStart} ref={setHeaderStart} />
          <div className={css.headerEnd}>
            <div className={css.actions} ref={setHeaderActions} />
            <button ref={closeButton} className={css.close} type="button" onClick={onClose} aria-label={locale === "zh" ? "关闭 Pi 设置" : "Close Pi settings"}><IconCloseOutline16 size={14} /></button>
          </div>
        </header>
        <div
          ref={optionsRef}
          className={css.options}
          onScroll={(event) => {
            const next = event.currentTarget.scrollTop > 4;
            setScrolled((current) => (current === next ? current : next));
          }}
        >
          <SettingsHeaderContext.Provider value={{ start: headerStart, actions: headerActions, resetScroll }}>
            {children}
          </SettingsHeaderContext.Provider>
        </div>
      </div>
    </div>
  </div>;
}
