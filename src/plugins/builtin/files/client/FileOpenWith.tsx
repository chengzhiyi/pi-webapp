import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { WorkbenchFileOpenOption } from "#contracts/workbench.ts";
import { fileManagerError, fileManagerLabel, useSystemOpenWith, type SessionFileTarget, type SystemFileApp } from "#client/workspace/desktop-file-manager.ts";
import { IconChevronDownOutline14, IconFolderOpenOutline16 } from "#ui/primitives/icons/index.tsx";
import { MenuSurface } from "#ui/shared/primitives/MenuSurface.tsx";
import { localize as t, useLocale } from "#ui/locale/preference.ts";
import css from "#ui/workbench/WorkspacePanel.module.css";

const managerId = "file-manager";
function preferenceKey({ kind, path }: SessionFileTarget) {
  const name = path.split("/").at(-1) ?? "";
  const ext = name.lastIndexOf(".");
  return `pi-web-open-with:${kind === "directory" ? "directory" : `file:${ext > 0 ? name.slice(ext).toLowerCase() : ""}`}`;
}
function preferred(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function localizedLabel(label: WorkbenchFileOpenOption["label"], locale: "zh" | "en"): string {
  return typeof label === "string" ? label : label[locale];
}
function AppIcon({ app }: { app: SystemFileApp }) {
  if (app.icon) return <img className={css.openWithIcon} src={app.icon} alt="" />;
  if (app.id === managerId) return <IconFolderOpenOutline16 className={css.openWithIcon} />;
  return <span aria-hidden="true" className={`${css.openWithIcon} ${css.openWithInitial}`}>{Array.from(app.name)[0]}</span>;
}
function PluginOptionIcon({ handler, name }: { handler: WorkbenchFileOpenOption; name: string }) {
  const Icon = handler.icon;
  if (Icon) return <span aria-hidden="true" className={css.openWithIcon}><Icon size={16} /></span>;
  return <span aria-hidden="true" className={`${css.openWithIcon} ${css.openWithInitial}`}>{Array.from(name)[0]}</span>;
}

export function FileOpenWith({ sessionId, path, kind, pluginHandlers = [], onOpenWithPlugin }: SessionFileTarget & {
  pluginHandlers?: readonly WorkbenchFileOpenOption[];
  onOpenWithPlugin?(handler: WorkbenchFileOpenOption): void;
}) {
  const bridge = useSystemOpenWith();
  const hasPlugins = kind === "file" && pluginHandlers.length > 0 && !!onOpenWithPlugin;
  if (!bridge && !hasPlugins) return null;
  return <OpenWith key={JSON.stringify([sessionId, path, kind])} target={{ sessionId, path, kind }} bridge={bridge}
    pluginHandlers={hasPlugins ? pluginHandlers : []} onOpenWithPlugin={onOpenWithPlugin} />;
}

function OpenWith({ target, bridge, pluginHandlers, onOpenWithPlugin }: {
  target: SessionFileTarget;
  bridge: ReturnType<typeof useSystemOpenWith>;
  pluginHandlers: readonly WorkbenchFileOpenOption[];
  onOpenWithPlugin?(handler: WorkbenchFileOpenOption): void;
}) {
  const locale = useLocale();
  const { sessionId, path, kind } = target;
  const key = preferenceKey(target);
  const [remembered, setRemembered] = useState(() => preferred(key));
  const [apps, setApps] = useState<SystemFileApp[]>([]);
  const [loading, setLoading] = useState(Boolean(bridge));
  const [error, setError] = useState(false);
  const [opening, setOpening] = useState(false);
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const listApps = bridge?.listApps;
  useEffect(() => {
    if (!listApps) { setApps([]); setLoading(false); setError(false); return; }
    let cancelled = false;
    setLoading(true); setError(false);
    void listApps({ sessionId, path, kind }).then(result => {
      if (!cancelled) { setApps(result.ok ? result.apps : []); setError(!result.ok); }
    }).catch(() => { if (!cancelled) { setApps([]); setError(true); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [listApps, sessionId, path, kind, refresh]);

  const primaryPlugin = pluginHandlers[0];
  const manager: SystemFileApp | null = bridge ? { id: managerId, name: fileManagerLabel(bridge.platform, kind) } : null;
  const systemOptions = manager ? [...apps, manager] : [];
  const selectedPlugin = remembered?.startsWith("plugin:")
    ? pluginHandlers.find(handler => `plugin:${handler.pluginId}` === remembered)
    : undefined;
  const selectedSystem = selectedPlugin
    ? undefined
    : systemOptions.find(app => app.id === remembered)
      ?? (!bridge ? undefined : kind === "directory" ? manager ?? undefined : apps.find(app => app.isDefault) ?? manager ?? undefined);
  const activePlugin = selectedPlugin ?? (!selectedSystem ? primaryPlugin : undefined);

  const launch = async () => {
    if (opening) return;
    if (activePlugin && onOpenWithPlugin) {
      onOpenWithPlugin(activePlugin);
      return;
    }
    if (!bridge || !selectedSystem) return;
    setOpening(true);
    try {
      const result = selectedSystem.id === managerId ? await bridge.show(target) : await bridge.openWith(target, selectedSystem.id);
      if (!result.ok) { fileManagerError(result.reason, true); setRefresh(value => value + 1); }
    } catch { fileManagerError("failed", true); }
    finally { setOpening(false); }
  };
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  const chooseSystem = (id: string) => {
    setRemembered(id);
    try { localStorage.setItem(key, id); } catch { /* Storage can be disabled. */ }
    close();
  };
  const choosePlugin = (handler: WorkbenchFileOpenOption) => {
    const id = `plugin:${handler.pluginId}`;
    setRemembered(id);
    try { localStorage.setItem(key, id); } catch { /* Storage can be disabled. */ }
    close();
    onOpenWithPlugin?.(handler);
  };
  const itemButtons = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]") ?? [])];
  useLayoutEffect(() => {
    if (!open || !anchor.current || !menu.current) return;
    const place = () => {
      const bounds = anchor.current?.getBoundingClientRect();
      const surface = menu.current;
      if (!bounds || !surface) return;
      const below = bounds.bottom + 4;
      const height = surface.offsetHeight;
      setPosition({ left: Math.max(8, Math.min(bounds.right - surface.offsetWidth, window.innerWidth - surface.offsetWidth - 8)),
        top: below + height > window.innerHeight - 8 ? Math.max(8, bounds.top - height - 4) : below });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(menu.current);
    (menu.current.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? menu.current)?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !anchor.current?.contains(event.target as Node)) setOpen(false);
    };
    const resize = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", resize);
    return () => { observer.disconnect(); document.removeEventListener("pointerdown", outside, true); window.removeEventListener("resize", resize); };
  }, [open]);

  const pickerLabel = t("选择打开方式", "Choose an app to open with");
  const openLabel = activePlugin
    ? localizedLabel(activePlugin.label, locale)
    : t("打开", "Open");
  const mainTitle = activePlugin
    ? t(`在 ${localizedLabel(activePlugin.label, locale)} 中打开`, `Open in ${localizedLabel(activePlugin.label, locale)}`)
    : selectedSystem?.id === managerId
      ? selectedSystem.name
      : selectedSystem ? t(`用 ${selectedSystem.name} 打开`, `Open with ${selectedSystem.name}`) : openLabel;
  const showMenuToggle = pluginHandlers.length + systemOptions.length > 1 || Boolean(bridge);
  return <div ref={anchor} className={css.openWith} aria-busy={loading || opening}>
    <button type="button" className={`${css.textButton} ${css.openWithMain}`} aria-label={mainTitle} title={mainTitle}
      disabled={opening || (!activePlugin && loading && (kind === "file" || !!remembered))} onClick={() => { setOpen(false); void launch(); }}>
      {activePlugin
        ? <PluginOptionIcon handler={activePlugin} name={localizedLabel(activePlugin.label, locale)} />
        : selectedSystem ? <AppIcon app={selectedSystem} /> : null}
      <span className={css.openWithText}>{openLabel}</span>
    </button>
    {showMenuToggle && <button ref={trigger} type="button" className={`${css.iconButton} ${css.openWithChevron}`} aria-label={pickerLabel} title={pickerLabel}
      aria-haspopup="menu" aria-expanded={open} onClick={() => open ? close() : setOpen(true)}
      onKeyDown={event => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); } }}>
      <IconChevronDownOutline14 />
    </button>}
    {open && createPortal(<MenuSurface ref={menu} role="menu" tabIndex={-1} aria-label={pickerLabel} className={`${css.fileMenu} ${css.openWithMenu}`} style={position}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        else if (event.key === "Tab") close();
        else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault(); event.stopPropagation();
          const items = itemButtons();
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
            : event.key === "ArrowUp" ? (index <= 0 ? items.length - 1 : index - 1) : (index + 1) % items.length;
          items[next]?.focus();
        }
      }}>
      <div className={css.openWithMenuBody}>
        {pluginHandlers.length > 0 && <>
          <div className={css.openWithSectionLabel}>{t("工作台插件", "Workbench plugins")}</div>
          {pluginHandlers.map(handler => {
            const name = localizedLabel(handler.label, locale);
            const checked = activePlugin?.pluginId === handler.pluginId;
            return <button key={handler.pluginId} type="button" role="menuitemradio" tabIndex={-1} aria-checked={checked} className={css.fileMenuItem} onClick={() => choosePlugin(handler)}>
              <PluginOptionIcon handler={handler} name={name} />
              <span className={css.openWithName}>{t(`在 ${name} 中打开`, `Open in ${name}`)}</span>
              {handler.mode === "default" && <span className={css.openWithDefault}>{t("插件", "Plugin")}</span>}
              <span className={css.openWithCheck} aria-hidden="true">{checked ? "✓" : ""}</span>
            </button>;
          })}
          {systemOptions.length > 0 && <div role="separator" className={css.openWithSeparator} />}
        </>}
        {loading && <p className={css.openWithHint} role="status">{t("正在查找可用应用…", "Finding installed apps…")}</p>}
        {error && <p className={css.openWithHint} role="status">{t("未能读取系统应用", "Could not load system apps")}</p>}
        {systemOptions.map(app => <div key={app.id} role="none">
          {app.id === managerId && apps.length > 0 && <div role="separator" className={css.openWithSeparator} />}
          <button type="button" role="menuitemradio" tabIndex={-1} aria-checked={!activePlugin && selectedSystem?.id === app.id} className={css.fileMenuItem} onClick={() => chooseSystem(app.id)}>
            <AppIcon app={app} /><span className={css.openWithName}>{app.name}</span>
            {app.isDefault && <span className={css.openWithDefault}>{t("默认", "Default")}</span>}
            <span className={css.openWithCheck} aria-hidden="true">{!activePlugin && selectedSystem?.id === app.id ? "✓" : ""}</span>
          </button>
        </div>)}
      </div>
    </MenuSurface>, document.body)}
  </div>;
}
