import { useCallback, useEffect, useRef, useState } from "react";
import { refreshBrowserTelemetry } from "#client/app/telemetry/telemetry.ts";
import { HUB_FOCUS_MACHINE_EVENT } from "#contracts/fleet.ts";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import type { SettingsSectionProps } from "#contracts/workbench.ts";
import { textFor } from "#ui/locale/preference.ts";
import {
  IconLinkOutline14,
  IconRefreshOutline14,
  IconWarningOutline16,
} from "#ui/primitives/icons/index.tsx";
import {
  DEFAULT_HUB_URL,
  type HubLoginStartView,
  type HubMachineView,
  type HubProvisionStatus,
  type HubStatusView,
} from "../contract/types.ts";
import { notifyHubStatusUpdated } from "./HubSidebarStatus.tsx";
import "./hub.css";

interface MachineOpenResult {
  url: string;
  linkType: string;
  targetMachineName: string;
}

const FAST_POLL_MS = 1500;
const AUTHENTICATED_POLL_MS = 8000;

function isProvisionActive(state: HubProvisionStatus["state"]): boolean {
  return state === "checking" || state === "downloading" || state === "verifying" || state === "extracting";
}

function safeExternalUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function formatLastSeen(value: string | null, locale: "zh" | "en"): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return parsed.toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
}

function provisionLabel(provision: HubProvisionStatus, locale: "zh" | "en"): string {
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  switch (provision.state) {
    case "checking":
      return t("正在检查 pi-link 版本…", "Checking pi-link release…");
    case "downloading":
      return t("正在下载 pi-link 组件…", "Downloading pi-link component…");
    case "verifying":
      return t("正在校验文件完整性…", "Verifying download integrity…");
    case "extracting":
      return t("正在解压并安装…", "Extracting and installing…");
    case "unsupported":
      return t("当前平台暂不支持自动下载 pi-link", "Automatic pi-link download is unsupported on this platform");
    case "error":
      return t("pi-link 准备失败", "Failed to prepare pi-link");
    case "ready":
      return provision.version
        ? t(`组件已就绪 (${provision.version})`, `Ready (${provision.version})`)
        : t("组件已就绪", "Ready");
    default:
      return t("未下载", "Not installed");
  }
}

export interface HubSettingsViewProps {
  locale: "zh" | "en";
  status: HubStatusView | null;
  loading: boolean;
  busyAction: string | null;
  openingMachineId: string | null;
  actionError: string | null;
  customHubUrl: string;
  onCustomHubUrlChange: (value: string) => void;
  onRefresh: () => void;
  onLoginStart: () => void;
  onLoginImport: () => void;
  onLoginCancel: () => void;
  onReopenAuth: (url: string) => void;
  onLogout: () => void;
  onToggleRemoteLink: (enabled: boolean) => void;
  onToggleDiagnostics?: (enabled: boolean) => void;
  onToggleMachine?: (machineId: string, enabled: boolean) => void;
  onFocusMachine?: (machineId: string) => void;
  onOpenMachine: (machineId: string) => void;
}

export function HubSettingsView({
  locale,
  status,
  loading,
  busyAction,
  openingMachineId,
  actionError,
  customHubUrl,
  onCustomHubUrlChange,
  onRefresh,
  onLoginStart,
  onLoginImport,
  onLoginCancel,
  onReopenAuth,
  onLogout,
  onToggleRemoteLink,
  onToggleDiagnostics,
  onToggleMachine,
  onFocusMachine,
  onOpenMachine,
}: HubSettingsViewProps) {
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const busy = busyAction !== null;

  const renderError = actionError || (status && !status.user && status.authState !== "revoked" ? status.error : null);

  if (loading && !status) {
    return (
      <div className="pi-hub-content">
        <div className="pi-hub-header">
          <h2>Pi Hub</h2>
          <p className="pi-hub-intro">
            {t("管理 Pi Hub 账号与按需启用的云端能力。", "Manage your Pi Hub account and optional capabilities.")}
          </p>
        </div>
        <p className="pi-hub-note" role="status">{t("正在读取 Pi Hub 状态…", "Loading Pi Hub status…")}</p>
      </div>
    );
  }

  const pendingLogin = status?.pendingLogin ?? null;
  const isAuthorizing = Boolean(pendingLogin || status?.authState === "authorizing");
  const isAuthenticated = Boolean(status?.user && (status.authState === "authenticated" || status.authState === "error"));
  const isRevoked = status?.authState === "revoked";

  return (
    <div className="pi-hub-content">
      <div className="pi-hub-header">
        <h2>Pi Hub</h2>
        <p className="pi-hub-intro">
          {t(
            "未登录时不发起任何外部网络请求。登录后可按需启用多机远程互联等能力。",
            "No outbound network requests are made while signed out. Sign in to enable optional capabilities such as Remote Link.",
          )}
        </p>
      </div>

      {renderError && (
        <div className="pi-hub-banner pi-hub-banner-error" role="alert">
          <div className="pi-hub-banner-body">
            <IconWarningOutline16 className="pi-hub-banner-icon" size={16} />
            <span>{renderError}</span>
          </div>
          {!isAuthorizing && (
            <div className="pi-hub-banner-actions">
              <button className="pi-hub-btn pi-hub-btn-sm" type="button" disabled={busy} onClick={onRefresh}>
                {t("重试", "Retry")}
              </button>
            </div>
          )}
        </div>
      )}

      {isAuthorizing && pendingLogin && (
        <section className="pi-hub-card" aria-label={t("浏览器授权中", "Browser authorization in progress")}>
          <div className="pi-hub-account-head">
            <div className="pi-hub-account-meta">
              <div className="pi-hub-account-title">
                <span>{t("请在浏览器中完成授权", "Complete authorization in your browser")}</span>
                <span className="pi-hub-badge pi-hub-badge-pending">{t("等待授权", "Pending")}</span>
              </div>
              <p className="pi-hub-note">
                {t(
                  `正在绑定设备「${pendingLogin.machineName}」到 ${pendingLogin.hubUrl}`,
                  `Linking "${pendingLogin.machineName}" to ${pendingLogin.hubUrl}`,
                )}
              </p>
            </div>
          </div>

          <div className="pi-hub-user-code-wrap">
            <span className="pi-hub-note">{t("授权核对码", "Verification code")}</span>
            <code className="pi-hub-user-code">{pendingLogin.userCode}</code>
          </div>

          {!pendingLogin.browserOpened && (
            <p className="pi-hub-note" role="status">
              {t(
                "未能自动打开浏览器，请点击下方按钮手动打开授权页。",
                "Could not open your browser automatically. Use the button below to open the authorization page.",
              )}
            </p>
          )}

          <div className="pi-hub-actions">
            <button
              className="pi-hub-btn pi-hub-btn-primary"
              type="button"
              onClick={() => onReopenAuth(pendingLogin.verificationUrl)}
            >
              <IconLinkOutline14 size={14} />
              <span>{t("重新打开授权页", "Open authorization page")}</span>
            </button>
            <button className="pi-hub-btn" type="button" disabled={busy} onClick={onLoginCancel}>
              {busyAction === "login-cancel" ? t("正在取消…", "Cancelling…") : t("取消", "Cancel")}
            </button>
          </div>
          <p className="pi-hub-note" role="status">
            {t("正在每 1.5 秒自动检查授权状态…", "Checking authorization status every 1.5s…")}
          </p>
        </section>
      )}

      {!isAuthorizing && !isAuthenticated && (
        <div className="pi-hub-section">
          {isRevoked && (
            <div className="pi-hub-banner pi-hub-banner-warning" role="alert">
              <div className="pi-hub-banner-body">
                <IconWarningOutline16 className="pi-hub-banner-icon" size={16} />
                <span>
                  {status?.error
                    ? t(`此设备已被吊销，请重新登录（${status.error}）`, `This device has been revoked. Please sign in again (${status.error})`)
                    : t("此设备已被吊销，托管的 pi-link 进程已停止，请重新登录。", "This device has been revoked and the managed pi-link daemon was stopped. Please sign in again.")}
                </span>
              </div>
            </div>
          )}

          {status?.hasCliConfig && (
            <div className="pi-hub-banner pi-hub-banner-info">
              <div className="pi-hub-banner-body">
                <IconLinkOutline14 className="pi-hub-banner-icon" size={14} />
                <span>
                  {t(
                    "检测到本机已有 pi-link 配置，一键导入登录",
                    "Existing local pi-link configuration detected. Import to sign in.",
                  )}
                </span>
              </div>
              <div className="pi-hub-banner-actions">
                <button
                  className="pi-hub-btn pi-hub-btn-sm pi-hub-btn-primary"
                  type="button"
                  disabled={busy}
                  onClick={onLoginImport}
                >
                  {busyAction === "login-import" ? t("正在导入…", "Importing…") : t("一键导入登录", "Import config")}
                </button>
              </div>
            </div>
          )}

          <section className="pi-hub-card" aria-label={t("登录 Pi Hub", "Sign in to Pi Hub")}>
            <p className="pi-hub-intro">
              {t(
                "通过浏览器设备授权安全登录，无需粘贴密钥。",
                "Sign in securely via browser device authorization—no manual tokens required.",
              )}
            </p>
            <div className="pi-hub-actions">
              <button
                className="pi-hub-btn pi-hub-btn-primary"
                type="button"
                disabled={busy}
                onClick={onLoginStart}
              >
                {busyAction === "login-start" ? t("正在启动授权…", "Starting login…") : t("登录 Pi Hub", "Sign in to Pi Hub")}
              </button>
            </div>

            <details className="pi-hub-advanced">
              <summary>{t("高级：自定义 Hub 地址", "Advanced: Custom Hub URL")}</summary>
              <label className="pi-hub-field">
                <span>{t("Hub 地址", "Hub URL")}</span>
                <input
                  className="pi-hub-input"
                  type="url"
                  value={customHubUrl}
                  placeholder={DEFAULT_HUB_URL}
                  disabled={busy}
                  onChange={(event) => onCustomHubUrlChange(event.target.value)}
                />
              </label>
            </details>
          </section>
        </div>
      )}

      {!isAuthorizing && isAuthenticated && status?.user && (
        <AuthenticatedSections
          locale={locale}
          status={status}
          busy={busy}
          busyAction={busyAction}
          openingMachineId={openingMachineId}
          onRefresh={onRefresh}
          onLogout={onLogout}
          onToggleRemoteLink={onToggleRemoteLink}
          onToggleDiagnostics={onToggleDiagnostics}
          onToggleMachine={onToggleMachine}
          onFocusMachine={onFocusMachine}
          onOpenMachine={onOpenMachine}
        />
      )}
    </div>
  );
}

interface AuthenticatedSectionsProps {
  locale: "zh" | "en";
  status: HubStatusView;
  busy: boolean;
  busyAction: string | null;
  openingMachineId: string | null;
  onRefresh: () => void;
  onLogout: () => void;
  onToggleRemoteLink: (enabled: boolean) => void;
  onToggleDiagnostics?: (enabled: boolean) => void;
  onToggleMachine?: (machineId: string, enabled: boolean) => void;
  onFocusMachine?: (machineId: string) => void;
  onOpenMachine: (machineId: string) => void;
}

function AuthenticatedSections({
  locale,
  status,
  busy,
  busyAction,
  openingMachineId,
  onRefresh,
  onLogout,
  onToggleRemoteLink,
  onToggleDiagnostics,
  onToggleMachine,
  onFocusMachine,
  onOpenMachine,
}: AuthenticatedSectionsProps) {
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const user = status.user!;
  const remoteLinkAllowed = Boolean(status.capabilities?.remoteLink.enabled);
  const remoteLinkActive = remoteLinkAllowed && status.daemon.exposure !== "disabled";
  const diagnosticsActive = status.diagnosticsEnabled !== false;
  const modelGatewayEnabled = Boolean(status.capabilities?.modelGateway.enabled);
  const provisioning = isProvisionActive(status.provision.state);
  const progressValue = typeof status.provision.progressPercent === "number"
    ? Math.max(0, Math.min(100, Math.round(status.provision.progressPercent)))
    : null;

  const daemonBadge = () => {
    if (!remoteLinkActive) return { label: t("已关闭", "Off"), cls: "pi-hub-badge" };
    if (status.daemon.state === "running") return { label: t("运行中", "Running"), cls: "pi-hub-badge pi-hub-badge-online" };
    if (status.daemon.state === "starting") return { label: t("启动中…", "Starting…"), cls: "pi-hub-badge pi-hub-badge-pending" };
    if (status.daemon.state === "error") return { label: t("异常", "Error"), cls: "pi-hub-badge pi-hub-badge-error" };
    return { label: t("已停止", "Stopped"), cls: "pi-hub-badge" };
  };

  const badge = daemonBadge();
  const activeMachines = status.machines.filter((machine) => !machine.revokedAt);
  const revokedMachines = status.machines.filter((machine) => Boolean(machine.revokedAt));

  return (
    <>
      {status.authState === "error" && status.error && (
        <div className="pi-hub-banner pi-hub-banner-warning" role="alert">
          <div className="pi-hub-banner-body">
            <IconWarningOutline16 className="pi-hub-banner-icon" size={16} />
            <span>
              {t(`账号同步暂时失败，显示最近缓存信息：${status.error}`, `Account sync failed; showing cached data: ${status.error}`)}
            </span>
          </div>
          <div className="pi-hub-banner-actions">
            <button className="pi-hub-btn pi-hub-btn-sm" type="button" disabled={busy} onClick={onRefresh}>
              {t("重试", "Retry")}
            </button>
          </div>
        </div>
      )}

      <section className="pi-hub-card" aria-label={t("当前账号", "Signed-in account")}>
        <div className="pi-hub-account-head">
          <div className="pi-hub-account-meta">
            <div className="pi-hub-account-title">
              <span className="pi-hub-email" title={user.email}>{user.email}</span>
              <span className="pi-hub-badge pi-hub-badge-accent">{user.planTier}</span>
            </div>
            <code className="pi-hub-code-inline" title={status.hubUrl}>{status.hubUrl}</code>
            {status.configOwnership === "imported" && (
              <p className="pi-hub-note">
                {t(
                  "当前复用本机 CLI 的 pi-link 配置；退出登录仅解除绑定，不会删除 CLI 文件或停止外部进程。",
                  "Using imported CLI pi-link config; signing out detaches without deleting CLI files or stopping external processes.",
                )}
              </p>
            )}
          </div>
          <button
            className="pi-hub-btn pi-hub-btn-danger pi-hub-btn-sm"
            type="button"
            disabled={busy}
            onClick={onLogout}
          >
            {busyAction === "logout" ? t("正在退出…", "Signing out…") : t("退出登录", "Sign out")}
          </button>
        </div>
      </section>

      <section className="pi-hub-section" aria-label={t("能力列表", "Capabilities")}>
        <h3>{t("能力列表", "Capabilities")}</h3>
        <ul className="pi-hub-list">
          <li className="pi-hub-item-card">
            <div className="pi-hub-item-row">
              <div className="pi-hub-item-main">
                <div className="pi-hub-item-title">
                  <span>{t("多机远程互联", "Remote Link")}</span>
                  <span className={badge.cls}>{badge.label}</span>
                  {status.provision.version && status.provision.state === "ready" && (
                    <span className="pi-hub-badge">{status.provision.version}</span>
                  )}
                </div>
                <p className="pi-hub-item-desc">
                  {remoteLinkAllowed
                    ? t(
                        "开启后按需下载并托管 pi-link 后台进程，用于安全连接你账号下的其他机器。",
                        "Downloads and supervises the local pi-link daemon on demand to connect your machines securely.",
                      )
                    : t("当前账号计划未开通此能力。", "This capability is not enabled for your account plan.")}
                </p>
              </div>
              <div className="pi-hub-item-actions">
                <button
                  className="pi-hub-switch"
                  type="button"
                  role="switch"
                  aria-checked={remoteLinkActive}
                  aria-label={t("切换多机远程互联", "Toggle Remote Link")}
                  disabled={!remoteLinkAllowed || busy}
                  onClick={() => onToggleRemoteLink(!remoteLinkActive)}
                >
                  <span className="pi-hub-switch-thumb" aria-hidden="true" />
                </button>
              </div>
            </div>

            {remoteLinkActive && provisioning && (
              <div className="pi-hub-progress-wrap" role="status">
                <div className="pi-hub-progress-meta">
                  <span>{provisionLabel(status.provision, locale)}</span>
                  {progressValue !== null && <span>{progressValue}%</span>}
                </div>
                <div
                  className="pi-hub-progress"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressValue ?? undefined}
                  aria-label={provisionLabel(status.provision, locale)}
                >
                  <div
                    className="pi-hub-progress-bar"
                    style={{ width: `${progressValue ?? (status.provision.state === "checking" ? 15 : 85)}%` }}
                  />
                </div>
              </div>
            )}

            {remoteLinkActive && status.daemon.exposure === "unsupported_launch_mode" && (
              <div className="pi-hub-banner pi-hub-banner-warning" role="status">
                <div className="pi-hub-banner-body">
                  <IconWarningOutline16 className="pi-hub-banner-icon" size={16} />
                  <span>
                    {t(
                      "当前以 /web 扩展模式运行，无法自动暴露本机工作台给其他设备；仍可主动连接其他在线机器。如需被远端访问，请通过独立 pi-webapp 命令或桌面端启动。",
                      "Running in /web extension mode: this instance cannot be exposed to remote devices automatically, though you can still open other online machines. Launch via standalone pi-webapp or desktop to allow inbound access.",
                    )}
                  </span>
                </div>
              </div>
            )}

            {remoteLinkActive && (status.provision.state === "error" || status.provision.state === "unsupported" || status.daemon.state === "error") && (
              <div className="pi-hub-banner pi-hub-banner-error" role="alert">
                <div className="pi-hub-banner-body">
                  <IconWarningOutline16 className="pi-hub-banner-icon" size={16} />
                  <span>
                    {status.provision.state === "error" || status.provision.state === "unsupported"
                      ? (status.provision.error ?? provisionLabel(status.provision, locale))
                      : (status.daemon.error ?? t("pi-link 进程启动失败", "pi-link daemon failed to start"))}
                  </span>
                </div>
                {status.provision.state !== "unsupported" && (
                  <div className="pi-hub-banner-actions">
                    <button
                      className="pi-hub-btn pi-hub-btn-sm"
                      type="button"
                      disabled={busy}
                      onClick={() => onToggleRemoteLink(true)}
                    >
                      {busyAction === "capability-toggle" ? t("正在重试…", "Retrying…") : t("重试", "Retry")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </li>

          <li className="pi-hub-item-card">
            <div className="pi-hub-item-row">
              <div className="pi-hub-item-main">
                <div className="pi-hub-item-title">
                  <span>{t("匿名错误诊断", "Anonymous Diagnostics")}</span>
                  <span className={diagnosticsActive ? "pi-hub-badge pi-hub-badge-online" : "pi-hub-badge"}>
                    {diagnosticsActive ? t("已开启", "On") : t("已关闭", "Off")}
                  </span>
                </div>
                <p className="pi-hub-item-desc">
                  {t(
                    "仅在登录 Pi Hub 时上报脱敏后的崩溃栈与运行错误，绝不采集提示词、代码内容、文件路径或密钥，可随时关闭。",
                    "Sends scrubbed crash stacks and runtime errors only while signed in to Pi Hub. Never collects prompts, code, file paths, or secrets.",
                  )}
                </p>
              </div>
              <div className="pi-hub-item-actions">
                <button
                  className="pi-hub-switch"
                  type="button"
                  role="switch"
                  aria-checked={diagnosticsActive}
                  aria-label={t("切换匿名错误诊断", "Toggle Anonymous Diagnostics")}
                  disabled={busy || !onToggleDiagnostics}
                  onClick={() => onToggleDiagnostics?.(!diagnosticsActive)}
                >
                  <span className="pi-hub-switch-thumb" aria-hidden="true" />
                </button>
              </div>
            </div>
          </li>

          <li className="pi-hub-item-card">
            <div className="pi-hub-item-row">
              <div className="pi-hub-item-main">
                <div className="pi-hub-item-title">
                  <span>{t("统一模型网关", "Unified Model Gateway")}</span>
                </div>
                <p className="pi-hub-item-desc">
                  {t(
                    "通过 Pi Hub 账号统一接入托管模型配额与路由。",
                    "Access managed model quotas and routing through your Pi Hub account.",
                  )}
                </p>
              </div>
              <div className="pi-hub-item-actions">
                <span className={modelGatewayEnabled ? "pi-hub-badge pi-hub-badge-online" : "pi-hub-badge"}>
                  {modelGatewayEnabled ? t("已开通", "Enabled") : t("即将支持", "Coming soon")}
                </span>
              </div>
            </div>
          </li>
        </ul>
      </section>

      <section className="pi-hub-section" aria-label={t("我的机器", "My machines")}>
        <div className="pi-hub-section-head">
          <h3>
            {t("我的机器", "My machines")} <span>{activeMachines.length}</span>
          </h3>
          <div className="pi-hub-section-actions">
            {safeExternalUrl(`${status.hubUrl.replace(/\/+$/, "")}/machines`) && (
              <a
                className="pi-hub-btn pi-hub-btn-sm pi-hub-btn-ghost"
                href={safeExternalUrl(`${status.hubUrl.replace(/\/+$/, "")}/machines`)!}
                target="_blank"
                rel="noopener noreferrer"
                title={t("在 Pi Hub 控制台重命名或吊销重复/离线机器", "Rename or revoke stale machines in Pi Hub console")}
              >
                <IconLinkOutline14 size={14} />
                <span>{t("在 Pi Hub 管理", "Manage in Pi Hub")}</span>
              </a>
            )}
            <button
              className="pi-hub-btn pi-hub-btn-sm pi-hub-btn-ghost"
              type="button"
              disabled={busy}
              onClick={onRefresh}
            >
              <IconRefreshOutline14 size={14} />
              <span>{busyAction === "refresh" ? t("正在刷新…", "Refreshing…") : t("刷新", "Refresh")}</span>
            </button>
          </div>
        </div>

        {activeMachines.length === 0 ? (
          <div className="pi-hub-empty">
            {t("暂无已绑定机器。在其他设备上登录同一 Pi Hub 账号后将显示在这里。", "No machines linked yet. Sign in to the same Pi Hub account on another device to see it here.")}
          </div>
        ) : (
          <ul className="pi-hub-list">
            {activeMachines.map((machine) => (
              <MachineRow
                key={machine.id}
                machine={machine}
                locale={locale}
                daemonReady={remoteLinkActive && status.daemon.state === "running" && status.daemon.bridgeReachable}
                opening={openingMachineId === machine.id}
                disabledAny={openingMachineId !== null || busy}
                onToggleMachine={onToggleMachine}
                onFocusMachine={onFocusMachine}
                onOpenMachine={onOpenMachine}
              />
            ))}
          </ul>
        )}

        {revokedMachines.length > 0 && (
          <details className="pi-hub-advanced pi-hub-revoked-group">
            <summary>{t(`已吊销机器 (${revokedMachines.length})`, `Revoked machines (${revokedMachines.length})`)}</summary>
            <ul className="pi-hub-list pi-hub-revoked-list">
              {revokedMachines.map((machine) => (
                <MachineRow
                  key={machine.id}
                  machine={machine}
                  locale={locale}
                  daemonReady={false}
                  opening={false}
                  disabledAny={true}
                  onOpenMachine={onOpenMachine}
                />
              ))}
            </ul>
          </details>
        )}
      </section>
    </>
  );
}

interface MachineRowProps {
  machine: HubMachineView;
  locale: "zh" | "en";
  daemonReady: boolean;
  opening: boolean;
  disabledAny: boolean;
  onToggleMachine?: (machineId: string, enabled: boolean) => void;
  onFocusMachine?: (machineId: string) => void;
  onOpenMachine: (machineId: string) => void;
}

function MachineRow({ machine, locale, daemonReady, opening, disabledAny, onToggleMachine, onFocusMachine, onOpenMachine }: MachineRowProps) {
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const revoked = Boolean(machine.revokedAt);
  const machineEnabled = machine.isCurrent ? true : machine.enabled !== false;
  const lastSeen = formatLastSeen(machine.lastSeenAt, locale);
  const metaParts = [
    `${machine.os}/${machine.arch}`,
    machine.hostname,
    machine.piWebappVersion ? `v${machine.piWebappVersion}` : null,
    lastSeen ? t(`最近在线 ${lastSeen}`, `Last seen ${lastSeen}`) : null,
  ].filter(Boolean);

  const disabledReason = machine.isCurrent
    ? t("这是当前机器", "This is the current machine")
    : revoked
      ? t("该机器已被吊销", "This machine has been revoked")
      : !machineEnabled
        ? t("已停用该远程机器", "This remote machine is disabled")
        : !machine.online
          ? t("该机器当前离线", "This machine is offline")
          : !daemonReady
            ? t("请先开启多机远程互联", "Enable Remote Link first")
            : undefined;

  const buttonDisabled = disabledAny || Boolean(disabledReason);

  return (
    <li className={machineEnabled ? "pi-hub-item-card" : "pi-hub-item-card pi-hub-item-card-disabled"}>
      <div className="pi-hub-item-row">
        <div className="pi-hub-item-main">
          <div className="pi-hub-item-title">
            <span
              className="pi-hub-status-dot"
              data-state={revoked ? "error" : machineEnabled && machine.online ? "online" : "idle"}
              aria-hidden="true"
            />
            <span>{machine.name}</span>
            {machine.isCurrent && <span className="pi-hub-badge pi-hub-badge-accent">{t("本机", "Current")}</span>}
            {revoked && <span className="pi-hub-badge pi-hub-badge-error">{t("已吊销", "Revoked")}</span>}
            {!revoked && !machine.isCurrent && !machineEnabled && (
              <span className="pi-hub-badge">{t("已停用", "Disabled")}</span>
            )}
            {!revoked && machineEnabled && machine.online && machine.piWebappRunning && (
              <span className="pi-hub-badge pi-hub-badge-online">{t("运行中", "Running")}</span>
            )}
            {!revoked && !machine.online && (
              <span className="pi-hub-badge">{t("离线", "Offline")}</span>
            )}
          </div>
          <p className="pi-hub-item-desc">{metaParts.join(" · ")}</p>
        </div>
        {!machine.isCurrent && !revoked && (
          <div className="pi-hub-item-actions">
            <button
              className="pi-hub-btn pi-hub-btn-sm"
              type="button"
              disabled={buttonDisabled}
              title={disabledReason}
              onClick={() => (onFocusMachine ? onFocusMachine(machine.id) : onOpenMachine(machine.id))}
            >
              {t("打开工作台", "Open workbench")}
            </button>
            <button
              className="pi-hub-btn pi-hub-btn-sm pi-hub-btn-ghost"
              type="button"
              disabled={buttonDisabled}
              title={disabledReason ?? t("在系统浏览器中打开", "Open in system browser")}
              onClick={() => onOpenMachine(machine.id)}
            >
              {opening ? t("正在打开…", "Opening…") : t("在浏览器打开", "Open in browser")}
            </button>
            <button
              className="pi-hub-switch"
              type="button"
              role="switch"
              aria-checked={machineEnabled}
              aria-label={t(`使用远程机器 ${machine.name}`, `Use remote machine ${machine.name}`)}
              title={machineEnabled ? t("停用后将从左侧栏隐藏并禁止远程连接", "Disable to hide from sidebar and block remote connections") : t("重新启用该远程机器", "Re-enable this remote machine")}
              disabled={disabledAny || !onToggleMachine}
              onClick={() => onToggleMachine?.(machine.id, !machineEnabled)}
            >
              <span className="pi-hub-switch-thumb" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </li>
  );
}

export function HubSettingsSection({ locale, invokePluginAction }: SettingsSectionProps) {
  const [status, setStatus] = useState<HubStatusView | null>(null);
  const statusRef = useRef<HubStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [openingMachineId, setOpeningMachineId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [customHubUrl, setCustomHubUrl] = useState(DEFAULT_HUB_URL);
  const invokeRef = useRef(invokePluginAction);
  invokeRef.current = invokePluginAction;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const aliveRef = useRef(true);
  const backgroundPollInFlightRef = useRef(false);
  const manualRefreshInFlightRef = useRef(false);
  const manualRefreshSeqRef = useRef(0);
  const pollSeqRef = useRef(0);
  const mutationEpochRef = useRef(0);

  const applyStatus = useCallback((next: HubStatusView) => {
    statusRef.current = next;
    setStatus(next);
    notifyHubStatusUpdated(next);
  }, []);

  const fetchStatus = useCallback(async (showSpinner = false) => {
    if (!showSpinner && (backgroundPollInFlightRef.current || manualRefreshInFlightRef.current)) return;
    const seq = ++pollSeqRef.current;
    const epoch = mutationEpochRef.current;
    let manualSeq = 0;
    if (!showSpinner) {
      backgroundPollInFlightRef.current = true;
    } else {
      manualSeq = ++manualRefreshSeqRef.current;
      manualRefreshInFlightRef.current = true;
      setBusyAction("refresh");
      setActionError(null);
      setPollError(null);
    }
    try {
      const next = await invokeRef.current(BUILTIN_IDS.hub, "status") as HubStatusView;
      if (!aliveRef.current || epoch !== mutationEpochRef.current || seq !== pollSeqRef.current) return;
      applyStatus(next);
      setPollError(null);
    } catch (error) {
      if (!aliveRef.current || epoch !== mutationEpochRef.current || seq !== pollSeqRef.current) return;
      setPollError(errorText(error, textFor(localeRef.current, "无法读取 Pi Hub 状态", "Could not load Pi Hub status")));
    } finally {
      if (!showSpinner) {
        backgroundPollInFlightRef.current = false;
      } else if (manualSeq === manualRefreshSeqRef.current) {
        manualRefreshInFlightRef.current = false;
        if (aliveRef.current) {
          setBusyAction((current) => current === "refresh" ? null : current);
        }
      }
      if (aliveRef.current) {
        setLoading(false);
      }
    }
  }, [applyStatus]);

  useEffect(() => {
    aliveRef.current = true;
    void fetchStatus(false);
    return () => {
      aliveRef.current = false;
    };
  }, [fetchStatus]);

  const pollInterval = (() => {
    if (!status) return null;
    if (status.authState === "authorizing" || status.pendingLogin) return FAST_POLL_MS;
    if (isProvisionActive(status.provision.state) || status.daemon.state === "starting") return FAST_POLL_MS;
    if (status.authState === "authenticated") return AUTHENTICATED_POLL_MS;
    return null;
  })();

  useEffect(() => {
    if (pollInterval === null) return;
    const timer = setInterval(() => {
      void fetchStatus(false);
    }, pollInterval);
    return () => clearInterval(timer);
  }, [fetchStatus, pollInterval]);

  const handleLoginStart = useCallback(async () => {
    mutationEpochRef.current += 1;
    pollSeqRef.current += 1;
    setBusyAction("login-start");
    setActionError(null);
    try {
      const trimmed = customHubUrl.trim();
      const input = trimmed && trimmed !== DEFAULT_HUB_URL ? { hubUrl: trimmed } : {};
      const pending = await invokeRef.current(BUILTIN_IDS.hub, "login-start", input) as HubLoginStartView;
      if (!aliveRef.current) return;
      const prev = statusRef.current;
      setPollError(null);
      applyStatus({
        authState: "authorizing",
        hubUrl: pending.hubUrl,
        configOwnership: prev?.configOwnership ?? null,
        hasCliConfig: prev?.hasCliConfig ?? false,
        user: null,
        currentMachine: null,
        machines: [],
        capabilities: null,
        pendingLogin: pending,
        provision: prev?.provision ?? { state: "idle", progressPercent: null, version: null, binaryPath: null, error: null },
        daemon: prev?.daemon ?? { state: "stopped", pid: null, exposure: "disabled", bridgeReachable: false, error: null },
        relayUrls: [],
        error: null,
        lastSyncedAt: null,
      });
    } catch (error) {
      if (aliveRef.current) {
        setActionError(errorText(error, textFor(localeRef.current, "启动授权登录失败", "Failed to start Pi Hub sign-in")));
      }
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }, [applyStatus, customHubUrl]);

  const handleLoginImport = useCallback(async () => {
    mutationEpochRef.current += 1;
    pollSeqRef.current += 1;
    setBusyAction("login-import");
    setActionError(null);
    try {
      const next = await invokeRef.current(BUILTIN_IDS.hub, "login-import") as HubStatusView;
      if (aliveRef.current) {
        setPollError(null);
        applyStatus(next);
      }
    } catch (error) {
      if (aliveRef.current) {
        setActionError(errorText(error, textFor(localeRef.current, "导入本机 pi-link 配置失败", "Failed to import local pi-link config")));
      }
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }, [applyStatus]);

  const handleLoginCancel = useCallback(async () => {
    mutationEpochRef.current += 1;
    pollSeqRef.current += 1;
    setBusyAction("login-cancel");
    setActionError(null);
    try {
      const next = await invokeRef.current(BUILTIN_IDS.hub, "login-cancel") as HubStatusView;
      if (aliveRef.current) {
        setPollError(null);
        applyStatus(next);
      }
    } catch (error) {
      if (aliveRef.current) {
        setActionError(errorText(error, textFor(localeRef.current, "取消授权失败", "Failed to cancel sign-in")));
      }
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }, [applyStatus]);

  const handleReopenAuth = useCallback((url: string) => {
    const safe = safeExternalUrl(url);
    if (!safe) {
      setActionError(textFor(localeRef.current, "授权页地址无效", "Invalid authorization URL"));
      return;
    }
    if (typeof window !== "undefined") window.open(safe, "_blank", "noopener");
  }, []);

  const handleLogout = useCallback(async () => {
    mutationEpochRef.current += 1;
    pollSeqRef.current += 1;
    setBusyAction("logout");
    setActionError(null);
    setOpeningMachineId(null);
    try {
      const next = await invokeRef.current(BUILTIN_IDS.hub, "logout") as HubStatusView;
      if (aliveRef.current) {
        setCustomHubUrl(DEFAULT_HUB_URL);
        setPollError(null);
        applyStatus(next);
      }
    } catch (error) {
      if (aliveRef.current) {
        setActionError(errorText(error, textFor(localeRef.current, "退出登录失败", "Failed to sign out")));
      }
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }, [applyStatus]);

  const handleToggleRemoteLink = useCallback(async (enabled: boolean) => {
    mutationEpochRef.current += 1;
    pollSeqRef.current += 1;
    setBusyAction("capability-toggle");
    setActionError(null);
    try {
      const next = await invokeRef.current(BUILTIN_IDS.hub, "capability-toggle", {
        capability: "remote_link",
        enabled,
      }) as HubStatusView;
      if (aliveRef.current) {
        setPollError(null);
        applyStatus(next);
      }
    } catch (error) {
      if (aliveRef.current) {
        setActionError(errorText(error, textFor(localeRef.current, "切换多机远程互联失败", "Failed to toggle Remote Link")));
      }
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }, [applyStatus]);

  const handleToggleDiagnostics = useCallback(async (enabled: boolean) => {
    mutationEpochRef.current += 1;
    pollSeqRef.current += 1;
    setBusyAction("diagnostics-toggle");
    setActionError(null);
    try {
      const next = await invokeRef.current(BUILTIN_IDS.hub, "capability-toggle", {
        capability: "diagnostics",
        enabled,
      }) as HubStatusView;
      if (aliveRef.current) {
        setPollError(null);
        applyStatus(next);
      }
      void refreshBrowserTelemetry();
    } catch (error) {
      if (aliveRef.current) {
        setActionError(errorText(error, textFor(localeRef.current, "切换匿名错误诊断失败", "Failed to toggle Anonymous Diagnostics")));
      }
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }, [applyStatus]);

  const handleToggleMachine = useCallback(async (machineId: string, enabled: boolean) => {
    mutationEpochRef.current += 1;
    pollSeqRef.current += 1;
    setBusyAction(`machine-toggle:${machineId}`);
    setActionError(null);
    try {
      const next = await invokeRef.current(BUILTIN_IDS.hub, "machine-toggle", {
        machineId,
        enabled,
      }) as HubStatusView;
      if (aliveRef.current) {
        setPollError(null);
        applyStatus(next);
      }
    } catch (error) {
      if (aliveRef.current) {
        setActionError(errorText(error, textFor(localeRef.current, "切换远程机器状态失败", "Failed to toggle remote machine")));
      }
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  }, [applyStatus]);

  const handleFocusMachine = useCallback((targetMachineId: string) => {
    setActionError(null);
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent<{ machineId: string }>(HUB_FOCUS_MACHINE_EVENT, {
      detail: { machineId: targetMachineId },
    }));
  }, []);

  const handleOpenMachine = useCallback(async (targetMachineId: string) => {
    setOpeningMachineId(targetMachineId);
    setActionError(null);
    try {
      const result = await invokeRef.current(BUILTIN_IDS.hub, "machine-open", {
        targetMachineId,
      }) as MachineOpenResult;
      const safe = safeExternalUrl(result.url);
      if (!safe) throw new Error(textFor(localeRef.current, "远程工作台地址无效", "Invalid remote workbench URL"));
      if (typeof window !== "undefined") window.open(safe, "_blank", "noopener");
    } catch (error) {
      if (aliveRef.current) {
        setActionError(errorText(error, textFor(localeRef.current, "打开远程工作台失败", "Failed to open remote workbench")));
      }
    } finally {
      if (aliveRef.current) setOpeningMachineId(null);
    }
  }, []);

  return (
    <HubSettingsView
      locale={locale}
      status={status}
      loading={loading}
      busyAction={busyAction}
      openingMachineId={openingMachineId}
      actionError={actionError ?? pollError}
      customHubUrl={customHubUrl}
      onCustomHubUrlChange={setCustomHubUrl}
      onRefresh={() => { void fetchStatus(true); }}
      onLoginStart={() => { void handleLoginStart(); }}
      onLoginImport={() => { void handleLoginImport(); }}
      onLoginCancel={() => { void handleLoginCancel(); }}
      onReopenAuth={handleReopenAuth}
      onLogout={() => { void handleLogout(); }}
      onToggleRemoteLink={(enabled) => { void handleToggleRemoteLink(enabled); }}
      onToggleDiagnostics={(enabled) => { void handleToggleDiagnostics(enabled); }}
      onToggleMachine={(machineId, enabled) => { void handleToggleMachine(machineId, enabled); }}
      onFocusMachine={handleFocusMachine}
      onOpenMachine={(machineId) => { void handleOpenMachine(machineId); }}
    />
  );
}
