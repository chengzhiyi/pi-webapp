import { useLayoutEffect, useRef } from "react";
import type { PeerFleetMachineView } from "#contracts/fleet.ts";
import { useAnchoredMaxHeight } from "#ui/primitives/useAnchoredMaxHeight.ts";
import { MenuSurface } from "#ui/shared/primitives/MenuSurface.tsx";
import { localize as t } from "#ui/locale/preference.ts";
import css from "./MenuView.module.css";

function IconMachineOutline({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" aria-hidden="true">
      <rect x="2" y="2.75" width="12" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M6 13.25h4M8 10.75v2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function formatLinkLatency(machine: PeerFleetMachineView): string | null {
  if (!machine.online) return null;
  const rawType = machine.linkType?.trim().toLowerCase();
  const label = rawType === "lan"
    ? "LAN"
    : rawType === "p2p" || rawType === "direct"
      ? "P2P"
      : rawType === "relay"
        ? "Relay"
        : machine.linkType?.trim() || "";
  const rtt = typeof machine.rttMs === "number" && Number.isFinite(machine.rttMs)
    ? `${Math.round(machine.rttMs)}ms`
    : "";
  if (label && rtt) return `${label} ${rtt}`;
  return label || rtt || null;
}

export function PiMachineMentionMenu({ machines, active, onHover, onPick }: {
  machines: PeerFleetMachineView[];
  active: number;
  onHover: (index: number) => void;
  onPick: (machine: PeerFleetMachineView) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const maxHeight = useAnchoredMaxHeight(menu, 400, machines.length);
  const activeIndex = machines.length > 0 ? Math.min(Math.max(active, 0), machines.length - 1) : -1;
  useLayoutEffect(() => {
    menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, machines.length]);
  if (machines.length === 0) return null;
  return (
    <MenuSurface ref={menu} className={css.menu} data-machine-mention-menu="" style={{ maxHeight }}>
      <div
        className={css.viewport}
        role="listbox"
        tabIndex={-1}
        aria-label={t("远程机器", "Remote machines")}
        aria-activedescendant={activeIndex >= 0 ? `pi-machine-mention-${activeIndex}` : undefined}
      >
        <div className={css.sectionTitle} role="presentation">{t("远程机器", "Remote machines")}</div>
        {machines.map((machine, index) => {
          const tags = machine.tags.map((tag) => tag.trim().toUpperCase()).filter(Boolean);
          const latency = formatLinkLatency(machine);
          const osLabel = machine.os?.trim() || "";
          const description = [osLabel, latency].filter(Boolean).join(" · ");
          return (
            <button
              key={machine.nodeId}
              id={`pi-machine-mention-${index}`}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              className={`${css.item} ${index === activeIndex ? css.active : ""}`}
              onMouseDown={(event) => {
                event.preventDefault();
                onPick(machine);
              }}
              onMouseMove={index === activeIndex ? undefined : () => onHover(index)}
            >
              <span className={css.itemIcon} aria-hidden="true"><IconMachineOutline size={14} /></span>
              <span className={css.commandTitle}>
                <span className={css.itemName}>{machine.name}</span>
                {tags.length > 0 && <span className={css.itemAlias}>{tags.join(" · ")}</span>}
              </span>
              {description && (
                <span className={css.itemDescription} title={description}>
                  {osLabel}
                  {osLabel && latency ? " · " : ""}
                  {latency && <span data-machine-latency="">{latency}</span>}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </MenuSurface>
  );
}
