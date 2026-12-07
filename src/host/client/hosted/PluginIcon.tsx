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

/** Prefers plugin-owned verified SVG icon URLs; falls back to legacy host artwork keys for older packages. */
export function HostedPluginIcon({ card, size = 24 }: { card: Pick<HostedPluginCard, "pluginId" | "icon" | "iconUrl" | "iconMode">; size?: number }) {
  if (card.iconUrl) {
    if (card.iconMode === "mask") {
      return <span aria-hidden="true" style={{
        display: "inline-block",
        width: size,
        height: size,
        flexShrink: 0,
        backgroundColor: "currentColor",
        maskImage: `url("${card.iconUrl}")`,
        WebkitMaskImage: `url("${card.iconUrl}")`,
        maskRepeat: "no-repeat",
        WebkitMaskRepeat: "no-repeat",
        maskPosition: "center",
        WebkitMaskPosition: "center",
        maskSize: "contain",
        WebkitMaskSize: "contain",
      }} />;
    }
    return <img src={card.iconUrl} alt="" width={size} height={size} style={{ display: "block", flexShrink: 0, objectFit: "contain" }} />;
  }
  const icon = card.icon ?? (card.pluginId === OFFICIAL_HOSTED_PLUGIN.pluginId ? OFFICIAL_HOSTED_PLUGIN.icon : undefined);
  const Icon = (icon && HOSTED_ICONS[icon]) || IconPluginPinwheelOutlineRegular;
  return <Icon size={size} />;
}
