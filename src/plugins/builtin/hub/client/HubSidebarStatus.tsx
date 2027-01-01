import { useEffect, useRef, useState } from "react";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import type { SidebarFooterProps } from "#contracts/workbench.ts";
import { textFor } from "#ui/locale/preference.ts";
import { Tooltip } from "#ui/primitives/Tooltip.tsx";
import { IconGlobeOutline14 } from "#ui/primitives/icons/index.tsx";
import type { HubStatusView } from "../contract/types.ts";
import "./hub.css";

export const HUB_STATUS_EVENT = "pi-hub:status-updated";

export function notifyHubStatusUpdated(status: HubStatusView): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<HubStatusView>(HUB_STATUS_EVENT, { detail: status }));
}

function isRemoteLinkActive(status: HubStatusView): boolean {
  return Boolean(status.capabilities?.remoteLink.enabled) && status.daemon.exposure !== "disabled";
}

function isProvisionActive(state: HubStatusView["provision"]["state"]): boolean {
  return state === "checking" || state === "downloading" || state === "verifying" || state === "extracting";
}

function isRemoteLinkError(status: HubStatusView): boolean {
  return (
    isRemoteLinkActive(status) &&
    (status.daemon.state === "error" || status.provision.state === "error" || status.provision.state === "unsupported")
  );
}

function isRemoteLinkStarting(status: HubStatusView): boolean {
  return isRemoteLinkActive(status) && (status.daemon.state === "starting" || isProvisionActive(status.provision.state));
}

function dotState(status: HubStatusView | null): "online" | "pending" | "error" | "idle" {
  if (!status) return "idle";
  if (status.authState === "authenticated") {
    if (isRemoteLinkError(status)) return "error";
    if (isRemoteLinkStarting(status)) return "pending";
    return "online";
  }
  if (status.authState === "authorizing" || status.pendingLogin) return "pending";
  if (status.authState === "revoked" || status.authState === "error") return "error";
  return "idle";
}

function statusHint(status: HubStatusView | null, locale: "zh" | "en"): string {
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  if (!status || status.authState === "logged_out") return t("Pi Hub · 未登录", "Pi Hub · Signed out");
  if (status.authState === "authorizing" || status.pendingLogin) return t("Pi Hub · 等待授权", "Pi Hub · Waiting for approval");
  if (status.authState === "revoked") return t("Pi Hub · 设备已吊销", "Pi Hub · Device revoked");
  if (status.authState === "error") return t("Pi Hub · 连接异常", "Pi Hub · Connection issue");
  if (isRemoteLinkError(status)) return t("Pi Hub · 远程互联异常", "Pi Hub · Remote Link issue");
  if (isRemoteLinkStarting(status)) return t("Pi Hub · 远程互联启动中", "Pi Hub · Starting Remote Link");
  return status.daemon.state === "running"
    ? t("Pi Hub · 已登录（远程互联运行中）", "Pi Hub · Signed in (Remote Link running)")
    : t("Pi Hub · 已登录", "Pi Hub · Signed in");
}

export function HubSidebarStatus({ wide, locale, invokePluginAction, openSettings }: SidebarFooterProps) {
  const [status, setStatus] = useState<HubStatusView | null>(null);
  const invokeRef = useRef(invokePluginAction);
  invokeRef.current = invokePluginAction;

  useEffect(() => {
    let alive = true;
    let receivedEvent = false;
    void invokeRef.current(BUILTIN_IDS.hub, "status")
      .then((value) => {
        if (alive && !receivedEvent && value && typeof value === "object") setStatus(value as HubStatusView);
      })
      .catch(() => {
        // Keep a neutral dot silently when initial status read fails or session is not ready.
      });

    if (typeof window === "undefined") return () => { alive = false; };
    const onUpdate = (event: Event) => {
      const detail = (event as CustomEvent<HubStatusView>).detail;
      if (alive && detail && typeof detail === "object") {
        receivedEvent = true;
        setStatus(detail);
      }
    };
    window.addEventListener(HUB_STATUS_EVENT, onUpdate);
    return () => {
      alive = false;
      window.removeEventListener(HUB_STATUS_EVENT, onUpdate);
    };
  }, []);

  const state = dotState(status);
  const label = statusHint(status, locale);

  return (
    <div className="pi-hub-sidebar-row" data-wide={wide}>
      <Tooltip label={label}>
        <button
          className="pi-hub-sidebar-btn"
          data-wide={wide}
          type="button"
          aria-label={label}
          onClick={() => openSettings("hub")}
        >
          <span className="pi-hub-sidebar-glyph" aria-hidden="true">
            <IconGlobeOutline14 size={wide ? 16 : 18} />
            {!wide && <span className="pi-hub-status-dot" data-state={state} />}
          </span>
          {wide && (
            <>
              <span className="pi-hub-sidebar-label">Pi Hub</span>
              <span className="pi-hub-status-dot" data-state={state} aria-hidden="true" />
            </>
          )}
        </button>
      </Tooltip>
    </div>
  );
}
