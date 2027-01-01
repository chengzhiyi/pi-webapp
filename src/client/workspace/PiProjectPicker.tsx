import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { WorkspaceChip, workspaceLabel } from "#client/conversation/view/EmptyHero.tsx";
import { IconFolderClose16, IconNewChatOutline16, IconProjectAddOutline16, useErrorToast } from "#ui/primitives/index.ts";
import { IconCheckOutline16 } from "#ui/primitives/icons/index.tsx";
import { MenuSurface } from "#ui/shared/primitives/MenuSurface.tsx";
import { localize as t } from "#ui/locale/preference.ts";
import { PiDirectoryBrowser } from "./PiDirectoryBrowser.tsx";
import type { DirectoryListing, DirectoryPickerKind, WorkspaceListView } from "../bridge/pi-bridge.ts";
import css from "./pi-workspaces.module.css";

export type ProjectTarget = { id: string } | { path: string } | { quickChat: true };
export interface ProjectPickerOptions {
  items: WorkspaceListView["items"];
  navigationBusy: boolean;
  directoryPickerKind: DirectoryPickerKind | null;
  pickDirectory: () => Promise<string | null>;
  listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryListing>;
  createDirectory: (path: string, name: string) => Promise<string>;
  changeProject: (target: ProjectTarget) => Promise<string | undefined>;
}

export function PiProjectPicker({ options, cwd, disabled, onChange }: {
  options: ProjectPickerOptions;
  cwd: string;
  disabled: boolean;
  onChange: (target: ProjectTarget) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickerError, setPickerError] = useState("");
  useErrorToast("project-picker", pickerError);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const current = options.items.find(item => item.path === cwd);
  const displayName = (item: WorkspaceListView["items"][number]) => item.scratch ? t("临时对话", "Quick chat") : item.title;
  const label = current ? displayName(current) : (cwd ? workspaceLabel(cwd) : t("Pi 工作区", "Pi workspace"));
  const chipTitle = current?.scratch ? t("临时对话（不绑定项目目录）", "Quick chat (no project folder)") : (cwd || t("切换项目目录", "Switch project directory"));
  const title = t("切换项目目录", "Switch project directory");
  const busy = disabled || picking || options.navigationBusy;
  const visible = open && !busy;
  const enabledItems = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  const close = (focus = true) => { setOpen(false); if (focus) trigger.current?.focus(); };
  useLayoutEffect(() => {
    if (!visible || !trigger.current || !menu.current) return;
    const anchor = trigger.current.getBoundingClientRect();
    const { width, height } = menu.current.getBoundingClientRect();
    const below = anchor.bottom + 4;
    const above = anchor.top - height - 4;
    setPosition({ left: Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)),
      top: below + height <= window.innerHeight - 8 ? below : Math.max(8, above) });
    const items = enabledItems();
    (items.find(item => item.getAttribute("aria-checked") === "true") ?? items[0] ?? menu.current).focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false);
    };
    const dismiss = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
    const scroll = (event: Event) => { if (!menu.current?.contains(event.target as Node)) dismiss(); };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", scroll, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [visible]);
  useLayoutEffect(() => { if (busy) setOpen(false); }, [busy]);

  const browseForProject = async () => {
    close(); setPickerError("");
    if (options.directoryPickerKind === "browse") { setBrowse(true); return; }
    setPicking(true);
    try {
      const path = await options.pickDirectory();
      if (path !== null && path !== cwd) await onChange({ path });
    } catch (error) { setPickerError(error instanceof Error ? error.message : String(error)); }
    finally { setPicking(false); }
  };

  return <>
    <WorkspaceChip label={label} ref={trigger} title={chipTitle} aria-label={`${title} · ${label}`} aria-expanded={visible}
      aria-controls={visible ? menuId : undefined} disabled={busy || (!options.items.length && options.directoryPickerKind === null)}
      onClick={() => { if (open) close(); else setOpen(true); }}
      onKeyDown={event => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); } }} />
    {visible && createPortal(<MenuSurface ref={menu} id={menuId} role="menu" tabIndex={-1} aria-label={title}
      className={`${css.menu} ${css.projectMenu}`} style={position} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        else if (event.key === "Tab") close();
        else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const items = enabledItems();
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }
      }}>
      <div className={css.projectMenuList}>
      {options.items.map(item => <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === current?.id}
        tabIndex={-1} title={item.scratch ? t("临时对话（不绑定项目目录）", "Quick chat (no project folder)") : item.path} disabled={item.available === false} className={`${css.menuItem} ${css.menuItemNeutral}`}
        onClick={() => { close(); if (item.id !== current?.id) void onChange({ id: item.id }).catch(() => {}); }}>
        {item.scratch ? <IconNewChatOutline16 /> : <IconFolderClose16 />}<span className={css.projectMenuLabel}><span>{displayName(item)}</span></span>
        {item.id === current?.id && <IconCheckOutline16 />}
      </button>)}
      {options.items.length > 0 && <div role="separator" className={css.menuSeparator} />}
      <button type="button" role="menuitem" tabIndex={-1} className={`${css.menuItem} ${css.menuItemNeutral}`}
        onClick={() => { close(); void onChange({ quickChat: true }).catch(() => {}); }}><IconNewChatOutline16 />{t("开启临时对话", "Start quick chat")}</button>
      {options.directoryPickerKind !== null && (
        <button type="button" role="menuitem" tabIndex={-1} className={`${css.menuItem} ${css.menuItemNeutral}`}
          onClick={() => { void browseForProject(); }}><IconProjectAddOutline16 />{t("浏览其他目录…", "Browse for a directory…")}</button>
      )}
      </div>
    </MenuSurface>, document.body)}
    <PiDirectoryBrowser open={browse} busy={busy} listDirectory={options.listDirectory} createDirectory={options.createDirectory}
      onOpen={path => {
        if (busy) return;
        if (path === cwd) { setBrowse(false); return; }
        void onChange({ path }).then(() => setBrowse(false), error => setPickerError(error instanceof Error ? error.message : String(error)));
      }} onClose={() => { if (!busy) setBrowse(false); }} />
  </>;
}
