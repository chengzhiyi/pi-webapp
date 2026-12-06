import type { ComponentType } from "react";
import type { HostedPluginCard } from "../../../contracts/hosted-plugins.ts";
import { OFFICIAL_HOSTED_PLUGIN } from "../../../contracts/hosted-plugins.ts";
import { ExcalidrawIcon } from "../../../../web/src/ui/primitives/ExcalidrawIcon.tsx";
import { OpenPencilIcon } from "../../../../web/src/ui/primitives/OpenPencilIcon.tsx";
import { VideoIcon } from "../../../../web/src/ui/primitives/VideoIcon.tsx";
import { IconPluginPinwheelOutlineRegular } from "../../../../web/src/ui/shared/primitives/icons/index.tsx";

const HOSTED_ICONS = {
  drawing: ExcalidrawIcon,
  design: OpenPencilIcon,
  video: VideoIcon,
} satisfies Record<NonNullable<HostedPluginCard["icon"]>, ComponentType<{ size?: number }>>;

/** Host artwork only. The offline catalog also supports older servers with no icon key. */
export function HostedPluginIcon({ card, size = 24 }: { card: Pick<HostedPluginCard, "pluginId" | "icon">; size?: number }) {
  const icon = card.icon ?? (card.pluginId === OFFICIAL_HOSTED_PLUGIN.pluginId ? OFFICIAL_HOSTED_PLUGIN.icon : undefined);
  const Icon = (icon && HOSTED_ICONS[icon]) || IconPluginPinwheelOutlineRegular;
  return <Icon size={size} />;
}
