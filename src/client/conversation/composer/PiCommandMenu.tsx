import { Fragment, useLayoutEffect, useRef } from "react";
import type { ComposerCommand } from "#client/conversation/composer/composer-commands.ts";
import { IconCompactOutlineRegular, IconDataOutlineRegular, IconNewChatOutlineRegular, IconPaperclipOutlineRegular } from "#ui/shared/primitives/icons/index.tsx";
import { useAnchoredMaxHeight } from "#ui/primitives/useAnchoredMaxHeight.ts";
import { commandBadgeView } from "./CommandBadge.tsx";
import { MenuSurface } from "#ui/shared/primitives/MenuSurface.tsx";
import css from "./MenuView.module.css";
import { localize as t } from "#ui/locale/preference.ts";

function IconTreeOutlineRegular({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} className={className} fill="none" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="4.5" cy="12.5" r="1.6" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="11.5" cy="6.5" r="1.6" stroke="currentColor" strokeWidth="1.35" />
      <path d="M4.5 5.1v5.8M4.5 8.5c0-1.35 1.3-2 5.4-2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  );
}

export function builtInCommands(): ComposerCommand[] {
  return [
    { name: "file", label: t("文件", "File"), section: "add", icon: IconPaperclipOutlineRegular, menuOnly: false },
    { name: "tree", label: t("会话树", "Session tree"), icon: IconTreeOutlineRegular, description: t("浏览、切换或总结对话分支", "Browse, switch, or summarize conversation branches") },
    { name: "compact", label: t("压缩", "Compact"), icon: IconCompactOutlineRegular, description: t("压缩当前会话内容", "Compact the current session") },
    { name: "model", label: t("模型", "Model"), icon: IconDataOutlineRegular, description: t("选择本会话使用的模型", "Choose the model for this session") },
    { name: "new", label: t("新会话", "New session"), icon: IconNewChatOutlineRegular, description: t("创建新会话", "Create a new session") },
  ];
}

function sectionHeading(section: ComposerCommand["section"]): string {
  if (section === "add") return t("添加", "Add");
  if (section === "tools") return t("侧边工具", "Side tools");
  if (section === "skills") return t("技能", "Skills");
  return t("指令", "Commands");
}

export function PiCommandMenu({ commands, active, onHover, onPick, grouped = true, hasWorkspace = true }: {
  commands: ComposerCommand[];
  grouped?: boolean;
  active: number;
  hasWorkspace?: boolean;
  onHover: (index: number) => void;
  onPick: (command: ComposerCommand) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const maxHeight = useAnchoredMaxHeight(menu, 400, commands.length);
  useLayoutEffect(() => {
    menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, commands.length]);
  return <MenuSurface ref={menu} className={css.menu} data-trigger-menu="" style={{ maxHeight }}>
    <div className={css.viewport} role="listbox" aria-label={t("指令", "Commands")} aria-activedescendant={commands[active] ? `pi-command-${active}` : undefined}>
      {commands.map((command, index) => {
        const Icon = commandBadgeView(`/${command.name}`, command.label, command.icon).icon;
        const disabled = Boolean(command.requiresWorkspace && !hasWorkspace);
        const description = disabled ? t("请先选择工作区", "Select a workspace first") : command.description;
        return <Fragment key={`${command.workbenchPluginId ?? command.pluginId ?? "pi"}:${command.name}`}>
          {grouped && (index === 0 || command.section !== commands[index - 1]?.section) && <div className={css.sectionTitle} role="presentation">{sectionHeading(command.section)}</div>}
          <button
            id={`pi-command-${index}`}
            type="button"
            role="option"
            aria-selected={index === active}
            aria-disabled={disabled || undefined}
            className={`${css.item} ${index === active ? css.active : ""} ${disabled ? css.disabled : ""}`}
            onMouseDown={(event) => { event.preventDefault(); if (!disabled) onPick(command); }}
            onMouseMove={index === active ? undefined : () => onHover(index)}
          >
            <span className={css.itemIcon} aria-hidden><Icon size={14} /></span>
            <span className={css.commandTitle}>
              <span className={css.itemName}>{command.label ?? command.name}</span>
              {command.label && command.label.toLowerCase() !== command.name.toLowerCase() && <span className={css.itemAlias}>/{command.name}</span>}
            </span>
            {description && <span className={css.itemDescription} title={description}>{description}</span>}
          </button>
        </Fragment>;
      })}
      {commands.length === 0 && <div className={css.groupTitle}>{t("没有匹配的指令", "No matching commands")}</div>}
    </div>
  </MenuSurface>;
}
