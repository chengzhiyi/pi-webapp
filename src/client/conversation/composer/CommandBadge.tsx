import type { ComponentType } from "react";
import { IconExtensionOutlineRegular, IconSkillOutlineRegular } from "#ui/shared/primitives/icons/index.tsx";
import css from "./CommandBadge.module.css";

export interface CommandBadgeView {
  token: string;
  label: string;
  icon: ComponentType<{ size?: number; className?: string }>;
}

export function commandBadgeView(token: string, label?: string, icon?: CommandBadgeView["icon"]): CommandBadgeView {
  const skill = token.startsWith("/skill:");
  return { token, label: skill ? token.slice(7) : label ?? token.slice(1), icon: icon ?? (skill ? IconSkillOutlineRegular : IconExtensionOutlineRegular) };
}

export function CommandBadge({ view: { token, label, icon: Icon } }: { view: CommandBadgeView }) {
  return <span className={css.badge} data-command-badge title={token}><Icon size={14} /><span>{label}</span></span>;
}
