import { useEffect, useRef, useState } from "react";
import { OFFICIAL_HOSTED_PLUGIN, type HostedPluginCard, type HostedPluginCatalog, type HostedManageOperation } from "#contracts/hosted-plugins.ts";
import { hostedApi } from "../runtime/api.ts";
import { PendingViews } from "../views/PendingViews.tsx";
import { HostedPluginIcon } from "./PluginIcon.tsx";
import { Button } from "#ui/primitives/Button.tsx";
import { Modal } from "#ui/primitives/Modal.tsx";
import { showToast } from "#ui/primitives/Toast.tsx";
import { writeClipboard } from "#ui/shared/primitives/clipboard.ts";
import rows from "../../PluginManagementPage.module.css";
import css from "./management.module.css";
import { managementConfirmation, type ConfirmationOperation } from "../runtime/confirmation.ts";
import { classifyDevProblems, isDevViewBarrier, type DevSourceInfo } from "./dev-notices.ts";
import { hostedProblemText as problemText, type HostedProblem as Problem } from "./problem-text.ts";
import { CommunityDiscovery, OfficialCheckMark } from "./community-discovery.tsx";

/** Browser sign-in (GitHub device flow) when the plugin's reviewed policy offers it, else its pre-filled token page; a pasted token is always accepted. Values are write-only. */
function SecretsSection({ card, t, onCatalog, disabled }: { card: HostedPluginCard; t: (zh: string, en: string) => string; onCatalog(next: HostedPluginCatalog): void; disabled: boolean }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [flow, setFlow] = useState<{ name: string; deviceId: string; userCode: string; verificationUri: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!flow) return;
    let stop = false;
    const tick = async () => {
      while (!stop && alive.current) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        if (stop || !alive.current) return;
        try {
          const result = await hostedApi.signIn({ auth: "poll", deviceId: flow.deviceId });
          if (result.status === "granted" && result.catalog) { onCatalog(result.catalog); setFlow(null); setMessage(t("已授权。", "Authorized.")); return; }
          if (result.status === "denied" || result.status === "expired") { setFlow(null); setMessage(result.status === "denied" ? t("授权已被拒绝。", "Authorization was denied.") : t("授权已过期，请重试。", "Authorization expired. Try again.")); return; }
        } catch (cause) { setFlow(null); setMessage(cause instanceof Error ? cause.message : String(cause)); return; }
      }
    };
    void tick();
    return () => { stop = true; };
  }, [flow]);
  if (!card.secrets?.length) return null;
  const save = async (name: string, value: string | null) => {
    setMessage("");
    try { onCatalog(await hostedApi.secret(card.pluginId, name, value)); setValues(previous => ({ ...previous, [name]: "" })); setMessage(value === null ? t("已移除。", "Removed.") : t("已保存。", "Saved.")); }
    catch (cause) { setMessage(cause instanceof Error ? cause.message : String(cause)); }
  };
  const start = async (name: string) => {
    setMessage("");
    try {
      const started = await hostedApi.signIn({ auth: "start", pluginId: card.pluginId, name });
      setCopied(false);
      setFlow({ name, deviceId: started.deviceId, userCode: started.userCode, verificationUri: started.verificationUri });
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : String(cause)); }
  };
  const copyCode = async (code: string) => {
    setCopied(await writeClipboard(code));
  };
  const copyAndOpen = (f: { userCode: string; verificationUri: string }) => {
    window.open(f.verificationUri, "_blank", "noopener,noreferrer");
    void copyCode(f.userCode);
  };
  const cancel = () => { if (flow) void hostedApi.signIn({ auth: "cancel", deviceId: flow.deviceId }).catch(() => {}); setFlow(null); };
  return <section className={css.configuration}><h2>{t("授权", "Authorization")}</h2>
    <p className={rows.scope}>{t("令牌只保存在本机，由主程序代为发起请求；插件进程和页面永远读不到它。", "The token is stored on this machine and used by the host on the plugin's behalf; plugin code and pages can never read it.")}</p>
    {card.secrets.map(secret => <div key={secret.name} className={css.configuration}>
      <div className={css.actions}>
        <span role="status">{secret.configured ? t("已授权", "Authorized") : t("未授权", "Not authorized")}</span>
        {secret.signIn === "browser" && <Button variant="outline" size="sm" disabled={disabled || !!flow} onClick={() => void start(secret.name)}>{secret.configured ? t("重新授权", "Re-authorize") : t("在浏览器中授权 GitHub", "Authorize with GitHub")}</Button>}
        {secret.signIn === "token-page" && secret.createUrl && <Button variant="outline" size="sm" disabled={disabled} onClick={() => window.open(secret.createUrl, "_blank", "noopener,noreferrer")}>{t("打开 GitHub 创建令牌", "Open GitHub to create a token")}</Button>}
        {secret.configured && <Button variant="outline" size="sm" disabled={disabled} onClick={() => void save(secret.name, null)}>{t("移除", "Remove")}</Button>}
      </div>
      {flow?.name === secret.name && <div className={rows.scope} role="status">
        <ol style={{ margin: 0, paddingLeft: 20, display: "grid", gap: 10 }}>
          <li>{t("复制下面的验证码", "Copy this code")}
            <div className={css.actions} style={{ marginTop: 6 }}>
              <code style={{ fontSize: 28, letterSpacing: 4, fontWeight: 600, padding: "6px 14px", border: "1px solid currentColor", borderRadius: 8, userSelect: "all" }}>{flow.userCode}</code>
              <Button variant="outline" size="sm" onClick={() => void copyCode(flow.userCode)}>{copied ? t("已复制", "Copied") : t("复制", "Copy")}</Button>
            </div>
          </li>
          <li>{t("打开 GitHub 授权页，粘贴验证码并点击 Authorize", "Open GitHub, paste the code and click Authorize")}
            <div className={css.actions} style={{ marginTop: 6 }}>
              <Button size="sm" onClick={() => copyAndOpen(flow)}>{t("复制验证码并打开 GitHub", "Copy code and open GitHub")}</Button>
            </div>
          </li>
        </ol>
        <div className={css.actions} style={{ marginTop: 10 }}>
          <span>{t("等待授权中… 完成后这里会自动更新。", "Waiting for authorization… this updates automatically.")}</span>
          <Button variant="outline" size="sm" onClick={cancel}>{t("取消", "Cancel")}</Button>
        </div>
      </div>}
      <details open={secret.signIn === "token-page" && !secret.configured}><summary>{secret.signIn === "token-page" ? t("创建后在此粘贴令牌（建议只授予该插件所需的仓库和权限）", "Paste the token here after creating it (grant only the repositories and permissions this plugin needs)") : t("改用手动粘贴令牌", "Paste a token instead")}</summary>
        <div className={css.actions}>
          <input type="password" autoComplete="off" aria-label={secret.name} value={values[secret.name] ?? ""} onChange={event => setValues(previous => ({ ...previous, [secret.name]: event.target.value }))} />
          <Button variant="outline" size="sm" disabled={disabled || !(values[secret.name] ?? "").trim()} onClick={() => void save(secret.name, (values[secret.name] ?? "").trim())}>{t("保存", "Save")}</Button>
        </div>
      </details>
    </div>)}
    {message && <p role="status" className={rows.scope}>{message}</p>}
  </section>;
}

const HOSTED_CATALOG_TIMEOUT_MS = 15_000;

interface Props {
  locale: "zh" | "en";
  tab: "installed" | "discover";
  initialCards?: readonly HostedPluginCard[];
  generation?: number;
  reload?: number;
  query?: string;
  selectedId: string | null;
  visible?: boolean;
  disabled?: boolean;
  onSelect(card: { id: string; name: string }): void;
  onBusyChange(busy: boolean): void;
  onMatchCountChange(count: number): void;
  onInstalledCountChange(count: number): void;
  onOpenDiscover(): void;
  onOpenPlugin?: (pluginId: string) => void;
}

/** Unified minimalist card grid for Installed and Discover tabs; technical details stay in the detail page. */
export function HostedPluginManagement({
  locale,
  tab,
  initialCards,
  generation = 0,
  reload = 0,
  query = "",
  selectedId,
  visible = true,
  disabled = false,
  onSelect,
  onBusyChange,
  onMatchCountChange,
  onInstalledCountChange,
  onOpenDiscover,
  onOpenPlugin,
}: Props) {
  const t = (zh: string, en: string) => locale === "zh" ? zh : en;
  const seeded = Boolean(initialCards && initialCards.length > 0);
  const [catalog, setCatalog] = useState<HostedPluginCatalog>(() =>
    seeded ? { plugins: [...initialCards!] } : { plugins: [OFFICIAL_HOSTED_PLUGIN], offline: true }
  );
  const [known, setKnown] = useState(seeded);
  const [reading, setReading] = useState(true);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const readEpoch = useRef(0);
  const seenInstalled = useRef(new Set<string>());
  useEffect(() => { for (const card of catalog.plugins) if (card.installed) seenInstalled.current.add(card.pluginId); }, [catalog]);
  const [download, setDownload] = useState<{ pluginId: string; id: string } | null>(null);
  const [error, setError] = useState<Problem | null>(null);
  const [operationError, setOperationError] = useState<{ id: string; problem: Problem } | null>(null);
  const [notice, setNotice] = useState("");
  const [retryRead, setRetryRead] = useState(0);
  const [rollbackSelections, setRollbackSelections] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<{ card: HostedPluginCard; operation: ConfirmationOperation; reopen?: boolean; targetVersion?: string } | null>(null);
  const confirmation = confirm ? managementConfirmation(confirm.operation, locale, confirm.card.name, confirm.targetVersion) : null;
  const problem = (cause: unknown): Problem => ({ message: cause instanceof Error ? cause.message : String(cause), code: (cause as Problem)?.code });
  useEffect(() => {
    if (locked.current) return;
    const epoch = ++readEpoch.current;
    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, HOSTED_CATALOG_TIMEOUT_MS);
    setReading(true); setOperationError(null);
    void hostedApi.catalog(abort.signal).then(value => {
      if (epoch === readEpoch.current) { setCatalog(value); setKnown(true); setError(null); }
    }).catch(cause => {
      if ((!abort.signal.aborted || timedOut) && epoch === readEpoch.current) {
        setError(timedOut
          ? { code: "catalog_timeout", message: `Reading hosted plugin catalog timed out after ${HOSTED_CATALOG_TIMEOUT_MS}ms` }
          : problem(cause));
        setCatalog(previous => ({ ...previous, offline: true }));
      }
    }).finally(() => {
      clearTimeout(timer);
      if (epoch === readEpoch.current) setReading(false);
    });
    return () => { clearTimeout(timer); abort.abort(); };
  }, [generation, reload, retryRead]);
  const operate = async (card: HostedPluginCard, operation: HostedManageOperation, reopenEditors = false, targetVersion?: string, options?: { autoEnable?: boolean }) => {
    if (locked.current || disabled || reading) return;
    locked.current = true; ++readEpoch.current; setConfirm(null);
    const downloadId = ["install", "update", "check"].includes(operation) ? crypto.randomUUID() : undefined;
    setDownload(downloadId ? { pluginId: card.pluginId, id: downloadId } : null);
    setBusy(true); onBusyChange(true); setOperationError(null); setNotice("");
    try {
      let next = await hostedApi.manage({
        pluginId: card.pluginId,
        operation,
        ...(downloadId ? { downloadId } : {}),
        ...(reopenEditors ? { reopenEditors: true } : {}),
        ...(targetVersion ? { targetVersion } : {}),
      });
      let enabledNow = operation === "enable";
      const afterPrimary = next.plugins.find(p => p.pluginId === card.pluginId);
      if (operation === "install" && options?.autoEnable && afterPrimary?.installed && !afterPrimary.enabled) {
        try {
          next = await hostedApi.manage({ pluginId: card.pluginId, operation: "enable" });
          enabledNow = true;
        } catch {
          // Keep the committed installation intact; user can still enable it manually.
        }
      }
      setCatalog(next); setKnown(true); setError(null);
      const updatedCard = next.plugins.find(p => p.pluginId === card.pluginId);
      const pending = next.plugins.some(p => p.pendingVersion);
      const canOpen = Boolean(enabledNow && onOpenPlugin && updatedCard?.contribution?.entry);
      const msg = pending
        ? t("更新已准备好，保存或关闭已打开的画布后生效。", "Update ready. Save or close open canvases to apply.")
        : operation === "install" && enabledNow
          ? t(`已安装并启用 ${card.name}。`, `Installed and enabled ${card.name}.`)
          : operation === "install"
            ? t(`已安装 ${card.name}，可在「已安装」中开启。`, `Installed ${card.name}. Enable it under Installed.`)
            : operation === "enable"
              ? t(`已启用 ${card.name}。`, `Enabled ${card.name}.`)
              : t("操作完成。", "Done.");
      setNotice(msg);
      showToast({
        key: `hosted-ok-${card.pluginId}`,
        tone: "info",
        message: msg,
        ...(canOpen ? { action: { label: t("立即打开", "Open now"), onClick: () => onOpenPlugin!(card.pluginId) } } : {}),
      });
      if (enabledNow && (updatedCard?.overlay || card.overlay)) {
        try { window.localStorage.removeItem(`pi:overlay-minimized:${card.pluginId}`); } catch {}
        window.dispatchEvent(new CustomEvent("pi:hosted-overlay-restore", { detail: { pluginId: card.pluginId } }));
      }
      window.dispatchEvent(new Event("pi:hosted-catalog-changed"));
    } catch (cause) {
      setOperationError({ id: card.pluginId, problem: problem(cause) });
      try { setCatalog(await hostedApi.catalog()); setKnown(true); window.dispatchEvent(new Event("pi:hosted-catalog-changed")); } catch { /* keep the operation failure visible */ }
    } finally { locked.current = false; setBusy(false); onBusyChange(false); setDownload(null); }
  };
  const installOfficialById = async (pluginId: string) => {
    const card = cards.find(c => c.pluginId === pluginId);
    if (!card) return;
    await operate(card, "install", false, undefined, { autoEnable: true });
  };
  const registerExternalById = async (pkg: string, version?: string) => {
    if (!pkg || locked.current || disabled || reading) return;
    locked.current = true; ++readEpoch.current;
    const downloadId = crypto.randomUUID();
    setDownload({ pluginId: pkg, id: downloadId });
    setBusy(true); onBusyChange(true); setOperationError(null); setNotice("");
    try {
      const next = await hostedApi.manage({ pluginId: pkg, operation: "register-external", downloadId, ...(version ? { version } : {}) });
      setCatalog(next); setKnown(true); setError(null);
      const installed = next.plugins.find(p => p.pluginId === pkg);
      const msg = t(`已安装 ${installed?.name ?? pkg}，可在「已安装」中开启。`, `Installed ${installed?.name ?? pkg}. Enable it under Installed.`);
      setNotice(msg);
      showToast({
        key: `hosted-ext-${pkg}`,
        tone: "info",
        message: msg,
        ...(installed && !installed.enabled ? { action: { label: t("立即启用", "Enable now"), onClick: () => { void operate(installed, "enable"); } } } : {}),
      });
      window.dispatchEvent(new Event("pi:hosted-catalog-changed"));
    } catch (cause) {
      setOperationError({ id: pkg, problem: problem(cause) });
    } finally { locked.current = false; setBusy(false); onBusyChange(false); setDownload(null); }
  };
  const removeExternal = async (card: HostedPluginCard) => {
    if (locked.current || disabled || reading) return;
    locked.current = true; ++readEpoch.current;
    setBusy(true); onBusyChange(true); setOperationError(null); setNotice("");
    try {
      const next = await hostedApi.manage({ pluginId: card.pluginId, operation: "remove-external" });
      setCatalog(next); setKnown(true); setError(null);
      setNotice(t(`已移除插件 ${card.name}。`, `Removed plugin ${card.name}.`));
      window.dispatchEvent(new Event("pi:hosted-catalog-changed"));
    } catch (cause) {
      setOperationError({ id: card.pluginId, problem: problem(cause) });
    } finally { locked.current = false; setBusy(false); onBusyChange(false); }
  };
  const request = (card: HostedPluginCard, operation: HostedManageOperation) => {
    if (operation === "disable" || operation === "uninstall") setConfirm({ card, operation });
    else void operate(card, operation);
  };
  const checkAllUpdates = async () => {
    if (locked.current || disabled || reading) return;
    locked.current = true; ++readEpoch.current;
    setBusy(true); onBusyChange(true); setOperationError(null); setNotice("");
    try {
      const next = await hostedApi.manage({ pluginId: "*", operation: "check-all" });
      setCatalog(next); setKnown(true); setError(null);
      window.dispatchEvent(new Event("pi:hosted-catalog-changed"));
      const count = next.plugins.filter(p => p.installed && Boolean(p.pendingVersion || (p.availableVersion && p.availableVersion !== p.version))).length;
      const msg = count > 0
        ? t(`发现 ${count} 个插件可更新。`, `${count} plugin update(s) available.`)
        : t("所有已安装插件均为最新兼容版本。", "All installed plugins are up to date.");
      setNotice(msg);
      showToast({ key: "hosted-check-all", tone: "info", message: msg });
    } catch (cause) {
      setError(problem(cause));
    } finally { locked.current = false; setBusy(false); onBusyChange(false); }
  };
  const updateAll = async (targets: HostedPluginCard[]) => {
    if (locked.current || disabled || reading || !targets.length) return;
    locked.current = true; ++readEpoch.current;
    setBusy(true); onBusyChange(true); setOperationError(null); setNotice("");
    let updated = 0;
    let pendingCount = 0;
    let failed: { id: string; problem: Problem } | null = null;
    try {
      let latestCatalog = catalog;
      for (const card of targets) {
        try {
          const op: HostedManageOperation = card.pendingVersion ? "retry" : "update";
          latestCatalog = await hostedApi.manage({ pluginId: card.pluginId, operation: op });
          const nextCard = latestCatalog.plugins.find(p => p.pluginId === card.pluginId);
          if (nextCard?.pendingVersion) pendingCount += 1;
          else updated += 1;
        } catch (cause) {
          failed = { id: card.pluginId, problem: problem(cause) };
        }
      }
      setCatalog(latestCatalog); setKnown(true); setError(null);
      window.dispatchEvent(new Event("pi:hosted-catalog-changed"));
      if (failed) setOperationError(failed);
      const msg = pendingCount > 0
        ? t(`已更新 ${updated} 个插件，另有 ${pendingCount} 个待关闭编辑器后生效。`, `Updated ${updated} plugin(s); ${pendingCount} pending until editors close.`)
        : updated > 0
          ? t(`已完成 ${updated} 个插件更新。`, `Updated ${updated} plugin(s).`)
          : t("插件更新未完成，请查看诊断信息。", "Plugin updates did not complete. Review diagnostics.");
      setNotice(msg);
      if (updated > 0 || pendingCount > 0) showToast({ key: "hosted-update-all", tone: "info", message: msg });
    } finally { locked.current = false; setBusy(false); onBusyChange(false); }
  };
  const cards = catalog.plugins.some(card => card.pluginId === OFFICIAL_HOSTED_PLUGIN.pluginId) ? catalog.plugins : [...catalog.plugins, OFFICIAL_HOSTED_PLUGIN];
  const devSources = new Map((catalog.dev?.sources ?? []).map(source => [source.pluginId, source]));
  const selected = cards.find(card => card.pluginId === selectedId);
  const installedCards = cards
    .filter(card => card.installed || devSources.has(card.pluginId) || card.viewBarrierPending || Boolean(card.error))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || Number(b.installed) - Number(a.installed));
  const installedCount = cards.filter(card => card.installed).length;
  useEffect(() => { onInstalledCountChange(installedCount); }, [installedCount, onInstalledCountChange]);
  function description(card: HostedPluginCard) {
    return card.contribution?.entry.description[locale] ?? card.description?.[locale] ?? (card.pluginId === OFFICIAL_HOSTED_PLUGIN.pluginId
      ? t("绘制、编辑手绘图表，并将图稿保存到工作区。", "Draw and edit hand-drawn diagrams, and save them to your workspace.")
      : t("按需下载安装的扩展插件。", "An interactive plugin available on demand."));
  }
  const shownInstalled = installedCards.filter(card => `${card.name} ${card.pluginId} ${description(card)}`.toLowerCase().includes(query.trim().toLowerCase()));
  useEffect(() => { onMatchCountChange(tab === "installed" ? shownInstalled.length : 1); }, [tab, shownInstalled.length, onMatchCountChange]);
  const unavailableControls = busy || reading || disabled || !known || !!catalog.offline;
  const devState = (source: DevSourceInfo) => isDevViewBarrier(source)
    ? t("等待视图", "Waiting for views")
    : ({ "waiting-build": t("等待构建", "Waiting for build"), switching: t("正在切换", "Switching"), synced: t("已同步", "Synced"), pending: t("待应用", "Pending"), "not-installed": t("未安装", "Not installed"), error: t("出错", "Error") }[source.state]);
  const devTag = (card: HostedPluginCard) => {
    const source = devSources.get(card.pluginId);
    return source && <span className={rows.tag} data-tone={source.state === "error" ? "danger" : "info"} title={source.root} data-hosted-dev-source={source.pluginId}>{t("开发目录", "Dev directory")} · {devState(source)}</span>;
  };
  const { configProblems: devConfigProblems, buildErrors: devBuildErrors, viewBarriers: devViewBarriers, recoveryErrors: devRecoveryErrors } = classifyDevProblems(catalog.dev);
  const devUnlisted = (catalog.dev?.sources ?? []).filter(source => source.state !== "error" && !cards.some(card => card.pluginId === source.pluginId));
  const failureFor = (card: HostedPluginCard): Problem | null => operationError?.id === card.pluginId ? operationError.problem : card.error ? { code: card.errorCode, message: card.error } : card.updateDiagnostic?.status === "failed" ? card.updateDiagnostic : null;
  const sourceKind = (card: HostedPluginCard): "official" | "dev" | "external" => card.source ?? (devSources.has(card.pluginId) ? "dev" : card.external ? "external" : "official");
  const rollbackTargetsFor = (card: HostedPluginCard): string[] => {
    const current = card.runningVersion ?? card.version ?? null;
    return (card.installedVersions ?? []).filter(v => v !== current);
  };
  const status = (card: HostedPluginCard) => {
    if (!known) return t("安装状态未知 · 启用状态未知", "Installation unknown · Enablement unknown");
    const ver = card.runningVersion
      ? ` ${card.runningVersion} (${t("运行中", "running")})`
      : card.version ? ` ${card.version}` : "";
    return `${card.installed ? t("已安装", "Installed") : t("未安装", "Not installed")} · ${card.enabled ? t("已启用", "Enabled") : t("未启用", "Disabled")}${ver}${card.enabled && card.phase !== "active" ? t(" · 运行时不可用", " · Runtime unavailable") : ""}`;
  };
  const switchFor = (card: HostedPluginCard) => <button type="button" role="switch" className={rows.switch} aria-label={t(`启用 ${card.name}`, `Enable ${card.name}`)} aria-checked={known && card.enabled} disabled={unavailableControls || !card.installed} title={!known ? t("请先读取插件状态", "Read plugin status first") : !card.installed ? t("请先下载插件", "Download the plugin first") : undefined} onClick={() => request(card, card.enabled ? "disable" : "enable")}><span className={rows.thumb} /></button>;
  const downloadFor = (card: HostedPluginCard) => {
    const failure = failureFor(card);
    const hasHealthyDevSource = !!devSources.get(card.pluginId) && devSources.get(card.pluginId)?.state !== "error";
    const unavailable = !card.installed && !hasHealthyDevSource && !!failure && ["metadata_not_found", "tarball_not_found", "no_compatible_version"].includes(failure.code ?? "");
    return <Button variant="outline" size="sm" disabled={unavailableControls || unavailable} onClick={() => request(card, card.pendingVersion ? "retry" : card.installed ? "update" : "install")}>{card.pendingVersion ? t("应用待更新版本", "Apply pending update") : card.installed ? t("更新", "Update") : unavailable ? t("暂不可下载", "Unavailable") : card.hasRetainedData || seenInstalled.current.has(card.pluginId) ? t("重新安装", "Reinstall") : t("下载", "Download")}</Button>;
  };
  useEffect(() => {
    if (!operationError || selected) return;
    const card = cards.find(item => item.pluginId === operationError.id);
    showToast({ key: `hosted-operation-${operationError.id}`, message: `${card ? `${card.name}：` : ""}${problemText(operationError.problem, !!card?.installed, t)}`, detail: [operationError.problem.code, operationError.problem.message].filter(Boolean).join(": "), detailLabel: t("诊断信息", "Diagnostics") });
  }, [operationError]);
  const refreshAfterViewResolve = (pluginId: string) => {
    setOperationError(previous => previous?.id === pluginId ? null : previous);
    setRetryRead(value => value + 1);
    window.dispatchEvent(new Event("pi:hosted-catalog-changed"));
  };
  const failureView = (card: HostedPluginCard, detail: boolean) => {
    const failure = failureFor(card), diagnostic = card.updateDiagnostic;
    if (!failure) return null;
    return <div className={css.error} role="alert">{problemText(failure, card.installed, t)}{detail && <details><summary>{t("诊断信息", "Diagnostics")}</summary><code>{failure.code}</code><p>{failure.message}</p>{diagnostic && <p>{diagnostic.checkedAt} · {diagnostic.hostVersion}</p>}{( ["gc_recovery_required", "runtime_owned", "invalid_storage"].includes(failure.code ?? "") || /lock|owned|fork/i.test(failure.message)) && <p>{t("停止所有程序并备份后，按 docs/hosted/hosted-update-recovery.md 恢复。此页面不会自动清锁或删日志。", "Stop all hosts and back up data before following docs/hosted/hosted-update-recovery.md. This page never clears locks or journals automatically.")}</p>}</details>}</div>;
  };
  const hasActionableUpdate = (card: HostedPluginCard) => Boolean(card.pendingVersion || (card.availableVersion && card.availableVersion !== card.version));
  const updatableCards = installedCards.filter(card => card.installed && hasActionableUpdate(card));

  return <section className={css.section} data-hosted-management aria-busy={busy || reading} style={!visible ? { display: "none" } : undefined}>
    {error && <div role="alert" className={css.error}>{t("无法读取插件状态，请重试。", "Cannot read plugin status. Please retry.")}<details><summary>{t("诊断信息", "Diagnostics")}</summary>{error.message}</details><Button variant="outline" size="sm" disabled={busy || reading || disabled} onClick={() => setRetryRead(value => value + 1)}>{t("重试", "Retry")}</Button></div>}
    {!selected && tab === "installed" && catalog.dev && <>
      {catalog.dev.notices.filter(item => item.level === "info").map((item, index) => <p key={index} className={css.devInfo} role="status">{t("开发模式", "Dev mode")}{item.pluginId ? ` · ${item.pluginId}` : ""}: {item.message}</p>)}
      {devUnlisted.map(source => <p key={source.pluginId} className={css.devInfo} role="status" data-hosted-dev-source={source.pluginId}>{t("开发目录", "Dev directory")} · {source.pluginId} · {devState(source)} · <code>{source.root}</code></p>)}
      {devConfigProblems.length > 0 && <div className={css.devProblems} data-hosted-dev="config" role="alert">
        <strong>{t(`开发模式：${devConfigProblems.length} 个配置问题`, `Dev mode: ${devConfigProblems.length} configuration ${devConfigProblems.length === 1 ? "issue" : "issues"}`)}</strong>
        <ul>{devConfigProblems.map((item, index) => <li key={index} data-level={item.level}>{item.pluginId && <span>{item.pluginId}: </span>}<code>{item.message}</code></li>)}</ul>
        <p>{t("来自 hosted-dev.json 或 PI_WEBAPP_HOSTED_DEV_ROOTS，修改后会自动重新读取。其余插件不受影响。", "From hosted-dev.json or PI_WEBAPP_HOSTED_DEV_ROOTS; edits are picked up automatically. Other plugins are unaffected.")}</p>
      </div>}
      {devBuildErrors.length > 0 && <div className={css.devProblems} data-hosted-dev="build" role="alert">
        <strong>{t(`开发模式：${devBuildErrors.length} 个插件构建或加载失败`, `Dev mode: ${devBuildErrors.length} plugin build or load ${devBuildErrors.length === 1 ? "error" : "errors"}`)}</strong>
        <ul>{devBuildErrors.map(source => <li key={source.pluginId} data-level="error"><span>{source.pluginId}: </span><code>{`${source.root}${source.message ? `: ${source.message}` : ""}`}</code></li>)}</ul>
        <p>{t("修复构建并重新保存后会自动重试。其余插件不受影响。", "Fix the build and save again to retry automatically. Other plugins are unaffected.")}</p>
      </div>}
      {devRecoveryErrors.length > 0 && <div className={css.devProblems} data-hosted-dev="recovery" role="alert">
        <strong>{t(`开发模式：${devRecoveryErrors.length} 个插件需要离线存储恢复`, `Dev mode: ${devRecoveryErrors.length} plugin ${devRecoveryErrors.length === 1 ? "requires" : "require"} offline storage recovery`)}</strong>
        <ul>{devRecoveryErrors.map(source => <li key={source.pluginId} data-level="error"><span>{source.pluginId}: </span><code>{`${source.root}${source.message ? `: ${source.message}` : ""}`}</code></li>)}</ul>
        <p>{t("重新构建或保存无法解决此问题。请停止所有宿主并备份数据后，按 docs/hosted/hosted-update-recovery.md 使用 hosted-recovery.js 恢复。其余插件不受影响。", "Rebuilding or saving will not resolve this. Stop all hosts, back up your data, and recover with hosted-recovery.js per docs/hosted/hosted-update-recovery.md. Other plugins are unaffected.")}</p>
      </div>}
      {devViewBarriers.length > 0 && <div className={css.devProblems} data-hosted-dev="view-barrier" role="status">
        <strong>{t(`开发模式：${devViewBarriers.length} 个插件更新被待确认视图阻塞`, `Dev mode: ${devViewBarriers.length} plugin ${devViewBarriers.length === 1 ? "update" : "updates"} waiting on unconfirmed views`)}</strong>
        <p>{t("部分编辑器或工作区视图尚未确认保存（可能来自已关闭的窗口或标签页），旧版本已保留。请关闭仍打开的编辑器，或进入插件详情页清理已失联视图。", "Some editor or workspace views have not confirmed their save (often from closed windows or tabs), so the previous version was retained. Close open editors or open the plugin details to discard disconnected views.")}</p>
        <ul>{devViewBarriers.map(source => {
          const card = cards.find(item => item.pluginId === source.pluginId);
          return <li key={source.pluginId}>
            <div className={css.devBarrierItem}>
              <span>{card ? card.name : source.pluginId}</span>
              {card && <Button variant="outline" size="sm" onClick={() => onSelect({ id: card.pluginId, name: card.name })}>{t("管理待确认视图", "Manage pending views")}</Button>}
            </div>
            {source.message && <details><summary>{t("诊断信息", "Diagnostics")}</summary><code>{source.message}</code></details>}
          </li>;
        })}</ul>
      </div>}
    </>}
    {notice && <p className={css.notice} role="status">{notice}</p>}
    {download && <Button variant="outline" title={t("已提交的安装不会回滚", "Committed installations are not rolled back")} onClick={() => {
      void hostedApi.manage({ pluginId: download.pluginId, operation: "cancel-download", downloadId: download.id }).then(() => setNotice(t("已请求取消下载。", "Download cancellation requested."))).catch(cause => setOperationError({ id: download.pluginId, problem: problem(cause) }));
    }}>{t("取消下载", "Cancel download")}</Button>}

    {selected ? (() => {
      const rollbackTargets = rollbackTargetsFor(selected);
      const selectedSource = sourceKind(selected);
      const chosenRollback = rollbackTargets.includes(rollbackSelections[selected.pluginId] ?? "") ? rollbackSelections[selected.pluginId]! : rollbackTargets[0];
      return <div className={rows.detail} data-hosted-detail={selected.pluginId}>
        <div className={rows.detailHead}>
          <span className={rows.artwork} aria-hidden="true"><HostedPluginIcon card={selected} size={28} /></span>
          {switchFor(selected)}
        </div>
        <div className={rows.detailMain}>
          <div className={rows.titleRow}>
            <h1>{selected.name}</h1>
            {selected.official && <OfficialCheckMark label={t("官方认证插件", "Official plugin")} />}
            {selected.version && <span className={rows.tag}>v{selected.runningVersion ?? selected.version}</span>}
            {selected.availableVersion && selected.availableVersion !== selected.version && <span className={rows.tag} data-tone="info">{selected.availableVersion}</span>}
            {devTag(selected)}
            {selected.viewBarrierPending && <span className={rows.tag} data-tone="danger" data-hosted-view-barrier>{t("有未保存画布", "Unsaved canvas")}</span>}
            {failureFor(selected) && <span className={rows.tag} data-tone="danger">{t("需要处理", "Needs attention")}</span>}
          </div>
          <p className={rows.detailName}>{status(selected)}</p>
          <p className={rows.detailDesc}>{description(selected)}</p>
        </div>
        {failureView(selected, true)}
        {(selected.viewBarrierPending || failureFor(selected)?.code === "view_barrier") && <PendingViews pluginId={selected.pluginId} t={t} onResolved={() => refreshAfterViewResolve(selected.pluginId)} />}
        {selected.viewBarrierPending && failureFor(selected)?.code !== "view_barrier" && <div className={css.barrierWarning} role="status" data-hosted-barrier-warning>
          <span>{t("有打开的画布尚未确认保存，请先保存或关闭后再更新。", "Some open canvases haven't confirmed saving yet. Save or close them before updating.")}</span>
          {!selected.pendingVersion && <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => void operate(selected, "refresh", true)}>{t("重新打开并刷新", "Reopen and refresh")}</Button>}
        </div>}
        <SecretsSection card={selected} t={t} disabled={unavailableControls} onCatalog={next => { setCatalog(next); window.dispatchEvent(new Event("pi:hosted-catalog-changed")); }} />
        <section className={`${css.configuration} ${rows.detailSection}`}>
          <h2>{t("说明与管理", "Notes & management")}</h2>
          <p className={rows.scope}>{selected.icon === "drawing" || selected.pluginId === OFFICIAL_HOSTED_PLUGIN.pluginId ? t("无需额外配置。启用后，可从工作区侧栏打开，也可查看对话中的图稿。图稿保存在工作区，停用或卸载不会删除文件和插件数据。", "No additional configuration is required. Once enabled, open it from the workspace sidebar or view diagrams in conversations. Disabling or uninstalling retains workspace files and plugin data.") : t("启用后从工作区侧栏打开。停用或卸载不会删除工作区文件和插件数据。", "Once enabled, open it from the workspace sidebar. Disabling or uninstalling retains workspace files and plugin data.")}</p>
          <p className={rows.scope}>{t("兼容的插件可独立更新；软件升级仅在协议不兼容时协调插件版本。", "Compatible plugins update independently. App upgrades coordinate plugins only when their protocol is incompatible.")}</p>
          {devSources.has(selected.pluginId) && <p className={rows.scope} role="status" data-hosted-dev-override={selected.pluginId}>
            {t("当前由本地开发目录接管，点击「更新」或「刷新」只会同步该目录：", "Managed by a local dev directory; Update and Refresh sync from: ")}
            <code>{devSources.get(selected.pluginId)!.root}</code>
          </p>}
          {selected.pendingVersion && <p className={rows.scope} role="status">{t("关闭编辑器后更新至：", "Close editors to update to: ")}{selected.pendingVersion}</p>}
          {!failureFor(selected) && selected.updateDiagnostic?.status === "up-to-date" && !selected.pendingVersion && <p className={rows.scope}>{t("兼容版本检查已完成。", "Compatible release check complete.")}</p>}
          <div className={css.actions}>
            {downloadFor(selected)}
            <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => request(selected, "check")}>{t("检查更新", "Check updates")}</Button>
            <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => void operate(selected, "refresh")}>{t("刷新", "Refresh")}</Button>
            {rollbackTargets.length === 1 && <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => setConfirm({ card: selected, operation: "rollback", targetVersion: rollbackTargets[0] })}>{t(`回滚至 v${rollbackTargets[0]}`, `Rollback to v${rollbackTargets[0]}`)}</Button>}
            {rollbackTargets.length > 1 && chosenRollback && <span className={css.rollbackGroup}>
              <select className={css.rollbackSelect} aria-label={t("选择回滚版本", "Select rollback version")} value={chosenRollback} disabled={unavailableControls} onChange={event => setRollbackSelections(previous => ({ ...previous, [selected.pluginId]: event.target.value }))}>
                {rollbackTargets.map(ver => <option key={ver} value={ver}>v{ver}</option>)}
              </select>
              <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => setConfirm({ card: selected, operation: "rollback", targetVersion: chosenRollback })}>{t("回滚", "Rollback")}</Button>
            </span>}
            {selected.installed && <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => request(selected, "uninstall")}>{t("卸载", "Uninstall")}</Button>}
            {selected.external && <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => void removeExternal(selected)}>{t("移除外部插件", "Remove external plugin")}</Button>}
            {selected.pendingVersion && <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => setConfirm({ card: selected, operation: "update", reopen: true })}>{t("立即更新并重新打开", "Update and reopen now")}</Button>}
          </div>
        </section>
        <details className={css.techDetails}>
          <summary>{t("包信息与技术详情", "Package & technical details")}</summary>
          <dl>
            <dt>{t("包名", "Package")}</dt><dd><code>{selected.pluginId}</code></dd>
            <dt>{t("来源", "Source")}</dt>
            <dd>{devSources.has(selected.pluginId) ? <>{t("开发目录", "Dev directory")} · {devState(devSources.get(selected.pluginId)!)}<br /><code>{devSources.get(selected.pluginId)!.root}</code></> : selectedSource === "dev" ? t("开发来源", "Dev source") : selectedSource === "external" ? (selected.official ? t("官方协议插件（npm）", "Official protocol plugin (npm)") : t("社区协议插件（npm）", "Community protocol plugin (npm)")) : t("官方插件", "Official plugin")}</dd>
            <dt>{t("状态", "Status")}</dt><dd>{status(selected)}</dd>
            <dt>{t("运行版本", "Running version")}</dt><dd>{selected.runningVersion ? `v${selected.runningVersion}` : t("未运行", "Not running")}</dd>
            {(selected.installedVersions?.length ?? 0) > 0 && <><dt>{t("已安装版本", "Installed versions")}</dt><dd>{selected.installedVersions!.map(v => `v${v}`).join(", ")}</dd></>}
            {selected.availableVersion && <><dt>{t("可用版本", "Available release")}</dt><dd>v{selected.availableVersion}</dd></>}
            {selected.pendingVersion && <><dt>{t("待更新版本", "Pending release")}</dt><dd>{selected.pendingVersion}</dd></>}
          </dl>
        </details>
      </div>;
    })() : tab === "discover" ? (
      <CommunityDiscovery
        locale={locale}
        active={visible && tab === "discover"}
        reload={reload}
        busy={busy}
        disabled={disabled}
        knownCatalogCards={cards}
        onInstallOfficial={installOfficialById}
        onRegisterExternal={registerExternalById}
        onOpenHostedDetail={onSelect}
      />
    ) : shownInstalled.length > 0 ? (
      <>
        {updatableCards.length > 0 && (
          <div className={css.updateBanner} role="status" data-hosted-updates-banner>
            <span>{t(`有 ${updatableCards.length} 个已安装插件可更新`, `${updatableCards.length} installed plugin update(s) available`)}</span>
            <div className={css.updateBannerActions}>
              <Button variant="primary" size="sm" disabled={unavailableControls} onClick={() => void updateAll(updatableCards)}>{t("全部更新", "Update all")}</Button>
              <Button variant="outline" size="sm" disabled={unavailableControls} onClick={() => void checkAllUpdates()}>{t("重新检查", "Recheck")}</Button>
            </div>
          </div>
        )}
        <ul className={rows.cards}>
        {shownInstalled.map(card => {
          const runtimeUnavailable = !busy && card.enabled && card.phase !== "active";
          const needsAttention = !busy && !runtimeUnavailable && (card.viewBarrierPending || Boolean(failureFor(card)));
          const showUpdate = hasActionableUpdate(card);
          return <li className={rows.card} key={card.pluginId} data-hosted-card={card.pluginId}>
            <span className={rows.artwork} aria-hidden="true"><HostedPluginIcon card={card} size={24} /></span>
            <div className={rows.cardMain}>
              <div className={rows.cardTop}>
                <div className={rows.titleRow}>
                  <button className={rows.cardOpen} type="button" onClick={() => onSelect({ id: card.pluginId, name: card.name })}>{card.name}</button>
                  {card.official && <OfficialCheckMark label={t("官方认证插件", "Official plugin")} />}
                  {card.availableVersion && card.availableVersion !== card.version && <span className={rows.tag} data-tone="info">v{card.availableVersion}</span>}
                  {runtimeUnavailable && <span className={rows.tag} data-tone="danger">{t("运行时不可用", "Runtime unavailable")}</span>}
                  {needsAttention && <span className={rows.tag} data-tone="danger">{t("需要处理", "Needs attention")}</span>}
                </div>
                <div className={`${rows.cardEnd} ${css.rowActions}`}>
                  {(showUpdate || !card.installed) && downloadFor(card)}
                  {switchFor(card)}
                </div>
              </div>
              <p className={rows.cardDesc}>{description(card)}</p>
            </div>
          </li>;
        })}
      </ul>
      </>
    ) : known && !error && !reading && !query.trim() ? (
      <div className={css.emptyCard}>
        <span>{t("还没有安装扩展插件，去「发现」看看官方与社区插件。", "No extensions installed yet. Browse official and community plugins under Discover.")}</span>
        <Button variant="primary" size="sm" onClick={onOpenDiscover}>{t("发现插件", "Discover plugins")}</Button>
      </div>
    ) : null}
    <Modal open={confirm !== null} onClose={() => setConfirm(null)} title={confirmation?.title ?? ""} closeLabel={t("关闭", "Close")} description={confirmation?.description} footer={<><Button variant="outline" onClick={() => setConfirm(null)}>{t("取消", "Cancel")}</Button><Button variant="primary" disabled={unavailableControls} onClick={() => { if (confirm) void operate(confirm.card, confirm.operation, confirm.reopen, confirm.targetVersion); }}>{confirmation?.confirm}</Button></>} />
  </section>;
}
