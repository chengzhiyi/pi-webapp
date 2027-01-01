import { useEffect, useMemo, useRef, useState } from "react";
import { textFor, useLocale } from "#ui/locale/preference.ts";
import { Button } from "#ui/primitives/Button.tsx";
import { IconChevronRightOutline14 } from "#ui/primitives/icons/index.tsx";
import { showToast } from "#ui/primitives/Toast.tsx";
import type { CustomProviderInput, LoginMethod, LoginView, ModelOption, ProviderModelChange, ProviderModelsView, ProviderView } from "../bridge/pi-bridge.ts";
import { PiProviderModelsEditor } from "./PiProviderModelsEditor.tsx";
import { ProviderMark } from "./ProviderMark.tsx";
import { SettingsHeader } from "./SettingsPanel.tsx";
import {
  getProviderCategoryTabs,
  groupProvidersForSetup,
  matchesCustomProviderQuery,
  matchesProviderQuery,
  pickDefaultModel,
  type ProviderCategoryId,
  providerMatchesCategory,
  providerPresetMeta,
  shouldReserveOAuthPopup,
} from "./provider-presets.ts";

interface Props {
  setupMode?: boolean;
  currentModel?: string | null;
  onReturnToConversation: () => void;
  onSetModel?: (provider: string, id: string) => Promise<void>;
  getProviders: () => Promise<ProviderView[]>;
  getProviderModels: (providerId: string) => Promise<ProviderModelsView>;
  updateProviderModel: (providerId: string, change: ProviderModelChange) => Promise<void>;
  logoutProvider: (providerId: string) => Promise<void>;
  addCustomProvider: (provider: CustomProviderInput) => Promise<void>;
  startLogin: (providerId: string, method: LoginMethod, initialSecret?: string) => Promise<{ id: string }>;
  getLogin: (id: string) => Promise<LoginView>;
  getActiveLogin: () => Promise<LoginView | null>;
  respondLogin: (id: string, value: string) => Promise<void>;
  cancelLogin: (id: string) => Promise<void>;
  refreshModels: () => Promise<ModelOption[] | undefined>;
}

const emptyCustom: CustomProviderInput = { id: "", name: "", baseUrl: "", api: "openai-completions", modelId: "" };

function safeUrl(value: string): string | null {
  try { const url = new URL(value); return url.protocol === "https:" || url.protocol === "http:" ? url.href : null; }
  catch { return null; }
}

function reserveAuthWindow(locale: "zh" | "en"): Window | null {
  let popup: Window | null = null;
  try {
    popup = window.open("about:blank", "_blank");
    if (popup) {
      popup.opener = null;
      popup.document.title = textFor(locale, "正在准备授权页面", "Preparing sign-in");
      popup.document.body.textContent = textFor(locale, "正在准备授权页面…", "Preparing sign-in…");
    }
    return popup;
  } catch { popup?.close(); return null; }
}

function ApiKeyForm({ provider, configured, busy, getProviderModels, updateProviderModel, onConnect }: {
  provider: ProviderView; configured: boolean; busy: boolean; primary?: boolean;
  getProviderModels: Props["getProviderModels"]; updateProviderModel: Props["updateProviderModel"];
  onConnect: (key: string) => Promise<void>;
}) {
  const locale = useLocale();
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [savedBaseUrl, setSavedBaseUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setSavedFeedback(false);
    void getProviderModels(provider.id).then((view) => {
      if (alive) { setBaseUrl(view.baseUrl ?? ""); setSavedBaseUrl(view.baseUrl ?? ""); setLoading(false); }
    }).catch((cause) => { if (alive) { setLoading(false); setError(cause instanceof Error ? cause.message : t("无法读取 API 地址", "Could not load API URL")); } });
    return () => { alive = false; };
  }, [provider.id]);
  const submit = async () => {
    const secret = key.trim();
    const endpoint = baseUrl.trim();
    if (!secret && !configured) return;
    if (endpoint && !safeUrl(endpoint)) { setError(t("请输入有效的 http 或 https 地址。", "Enter a valid HTTP or HTTPS URL.")); return; }
    setSaving(true); setError(""); setSavedFeedback(false);
    try {
      const urlChanged = endpoint !== savedBaseUrl;
      if (urlChanged) {
        await updateProviderModel(provider.id, { action: "base_url", baseUrl: endpoint || null });
        setSavedBaseUrl(endpoint);
      }
      if (secret) { setKey(""); await onConnect(secret); }
      else if (urlChanged) { setSavedFeedback(true); }
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("保存失败", "Could not save")); }
    finally { setSaving(false); }
  };
  const canSubmit = !busy && !saving && !loading && (Boolean(key.trim()) || (configured && baseUrl.trim() !== savedBaseUrl));
  return <form className="pi-provider-key-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <label>{t("API Key", "API key")}<input type="password" autoComplete="off" maxLength={16384} value={key} onChange={(event) => { setKey(event.target.value); setSavedFeedback(false); }} placeholder={configured ? t("已配置，输入新值可替换", "Configured; enter a new key to replace") : t("粘贴 API Key", "Paste API key")} /></label>
    <details className="pi-provider-advanced"><summary><IconChevronRightOutline14 size={13} className="pi-disclosure-chevron" aria-hidden="true" /><span>{t("自定义设置", "Custom settings")}</span></summary><label>{t("API 地址（可选）", "API URL (optional)")}<input type="url" maxLength={2048} value={baseUrl} onChange={(event) => { setBaseUrl(event.target.value); setSavedFeedback(false); }} placeholder={t("使用提供方默认地址", "Use provider default URL")} /></label></details>
    <div className="pi-provider-form-footer">
      <Button type="submit" variant="primary" size="md" disabled={!canSubmit}>{saving ? t("保存中…", "Saving…") : configured ? t("保存", "Save") : t("连接", "Connect")}</Button>
      {savedFeedback && <span className="pi-provider-saved-note" role="status">{t("已保存", "Saved")}</span>}
    </div>
    {error && <p className="pi-settings-error" role="alert">{error}</p>}
  </form>;
}

export function PiProviderSettings({
  setupMode = false,
  currentModel = null,
  onReturnToConversation,
  onSetModel,
  getProviders,
  getProviderModels,
  updateProviderModel,
  logoutProvider,
  addCustomProvider,
  startLogin,
  getLogin,
  getActiveLogin,
  respondLogin,
  cancelLogin,
  refreshModels,
}: Props) {
  const locale = useLocale();
  const t = (zh: string, en: string) => textFor(locale, zh, en);
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [adding, setAdding] = useState<"builtin" | "custom" | null>(setupMode ? "builtin" : null);
  const [customReturnView, setCustomReturnView] = useState<"builtin" | null>(setupMode ? "builtin" : null);
  const [selected, setSelected] = useState("");
  const [preferKeyInput, setPreferKeyInput] = useState(false);
  const [showAllProviders, setShowAllProviders] = useState(false);
  const [activeCategory, setActiveCategory] = useState<ProviderCategoryId>("all");
  const [providerQuery, setProviderQuery] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<"models" | "connection">("models");
  const [detailSummary, setDetailSummary] = useState<{ enabled: number; total: number } | null>(null);
  const [logoutTarget, setLogoutTarget] = useState<string | null>(null);
  const [custom, setCustom] = useState<CustomProviderInput>(emptyCustom);
  const [flow, setFlow] = useState<LoginView | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pendingAuthWindow = useRef<{ id: string | null; popup: Window | null } | null>(null);
  const handledDoneFlow = useRef<string | null>(null);
  const setupModeRef = useRef(setupMode);
  setupModeRef.current = setupMode;
  const currentModelRef = useRef(currentModel);
  currentModelRef.current = currentModel;
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      pendingAuthWindow.current?.popup?.close();
      pendingAuthWindow.current = null;
    };
  }, []);

  useEffect(() => {
    if (setupMode) {
      setAdding((current) => current ?? "builtin");
      setShowAllProviders(false);
    }
  }, [setupMode]);

  useEffect(() => {
    let alive = true;
    void getActiveLogin().then((active) => { if (alive && active) setFlow((current) => current ?? active); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const closePendingPopup = () => {
    pendingAuthWindow.current?.popup?.close();
    pendingAuthWindow.current = null;
  };

  const reload = async () => {
    const next = await getProviders();
    if (aliveRef.current) { setProviders(next); setLoaded(true); }
    return next;
  };

  const acceptLoginView = async (next: LoginView) => {
    const pending = pendingAuthWindow.current;
    const authorization = next.authorization ?? (next.event?.type === "auth_url" || next.event?.type === "device_code" ? next.event : undefined);
    if (pending?.id === next.id && authorization?.type === "auth_url") {
      const url = safeUrl(authorization.url);
      if (url) {
        try {
          if (pending.popup && !pending.popup.closed) pending.popup.location.replace(url);
          else window.open(url, "_blank", "noopener,noreferrer");
        } catch { pending.popup?.close(); }
        pendingAuthWindow.current = null;
      }
    } else if (
      pending?.id === next.id
      && (next.status === "done" || next.status === "error" || next.status === "cancelled" || next.status === "waiting" || authorization?.type === "device_code")
    ) {
      closePendingPopup();
    }

    if (!aliveRef.current) return;
    setFlow(next);

    if (next.status === "done" && handledDoneFlow.current !== next.id) {
      handledDoneFlow.current = next.id;
      const wasSetup = setupModeRef.current;
      const hadNoModel = !currentModelRef.current;
      setAdding(null);
      setEditing(null);
      setSelected("");
      setPreferKeyInput(false);
      setProviderQuery("");
      setActiveCategory("all");
      setShowAllProviders(false);
      const [refreshedProviders, refreshedModels] = await Promise.all([reload(), refreshModels()]);
      if (!aliveRef.current) return;

      if (hadNoModel && onSetModel && Array.isArray(refreshedModels) && refreshedModels.length > 0) {
        const chosen = pickDefaultModel(next.providerId, refreshedModels);
        if (chosen) {
          try {
            await onSetModel(chosen.provider, chosen.id);
            if (!aliveRef.current) return;
            const providerLabel = refreshedProviders.find((item) => item.id === next.providerId)?.name ?? next.providerId;
            if (wasSetup) {
              showToast({
                key: "model-setup-ready",
                tone: "info",
                message: t(`已连接 ${providerLabel} · ${chosen.name || chosen.id}`, `Connected ${providerLabel} · ${chosen.name || chosen.id}`),
              });
              onReturnToConversation();
            }
          } catch {
            // Keep settings open with the manual "Return to conversation" button if auto-selecting fails.
          }
        }
      }
    }
  };

  useEffect(() => {
    void reload().catch((cause) => {
      if (aliveRef.current) {
        setLoaded(true);
        setError(cause instanceof Error ? cause.message : t("无法读取模型提供方", "Could not load model providers"));
      }
    });
  }, []);

  useEffect(() => {
    if (!flow || flow.status === "done" || flow.status === "error" || flow.status === "cancelled") return;
    let alive = true;
    const timer = window.setInterval(() => {
      void getLogin(flow.id).then(async (next) => {
        if (!alive) return;
        await acceptLoginView(next);
      }).catch((cause) => { if (alive) setError(cause instanceof Error ? cause.message : t("登录状态不可用", "Login status is unavailable")); });
    }, 700);
    return () => { alive = false; window.clearInterval(timer); };
  }, [flow?.id, flow?.status]);

  const loginBusy = busy || flow?.status === "running" || flow?.status === "waiting";
  const flowProviderName = providers.find((provider) => provider.id === flow?.providerId)?.name;
  const configured = useMemo(() => providers.filter((provider) => provider.configured), [providers]);
  const addable = useMemo(() => providers.filter((provider) => !provider.configured && provider.methods.length > 0), [providers]);
  const grouped = useMemo(() => groupProvidersForSetup(addable, locale), [addable, locale]);
  const categoryTabs = useMemo(() => getProviderCategoryTabs(addable, locale), [addable, locale]);
  const orderedAddable = useMemo(
    () => [...grouped.primary.map((card) => card.provider), ...grouped.remaining],
    [grouped.primary, grouped.remaining],
  );
  const selectedProvider = addable.find((provider) => provider.id === selected);
  const selectedMeta = selectedProvider ? providerPresetMeta(selectedProvider.id, locale) : {};
  const isSelectedPrimary = Boolean(selectedProvider && grouped.primary.some((card) => card.provider.id === selectedProvider.id));

  const hasQuery = providerQuery.trim().length > 0;
  const effectiveCategory: ProviderCategoryId = categoryTabs.some((tab) => tab.id === activeCategory) ? activeCategory : "all";

  const filteredRemainingForSetup = useMemo(() => {
    if (!hasQuery) return grouped.remaining;
    return orderedAddable.filter((provider) => matchesProviderQuery(provider, providerQuery, locale));
  }, [grouped.remaining, hasQuery, locale, orderedAddable, providerQuery]);

  const catalogMatches = useMemo(() => {
    if (hasQuery) return orderedAddable.filter((provider) => matchesProviderQuery(provider, providerQuery, locale));
    if (effectiveCategory === "all") return grouped.remaining;
    return orderedAddable.filter((provider) => providerMatchesCategory(provider, effectiveCategory));
  }, [effectiveCategory, grouped.remaining, hasQuery, locale, orderedAddable, providerQuery]);

  const matchedConfigured = useMemo(() => {
    if (!hasQuery) return [];
    return configured.filter((provider) => matchesProviderQuery(provider, providerQuery, locale));
  }, [configured, hasQuery, locale, providerQuery]);

  const showCustomShortcut = hasQuery && (
    matchesCustomProviderQuery(providerQuery)
    || (catalogMatches.length === 0 && matchedConfigured.length === 0)
  );

  const openBuiltinCatalog = () => {
    setEditing(null);
    setAdding("builtin");
    setSelected("");
    setPreferKeyInput(false);
    setProviderQuery("");
    setActiveCategory("all");
    setError("");
  };

  const openCustomForm = (returnTo: "builtin" | null) => {
    setEditing(null);
    setSelected("");
    setCustomReturnView(returnTo);
    setAdding("custom");
    setError("");
  };

  const selectProvider = (providerId: string) => {
    setSelected((current) => (current === providerId && setupMode ? "" : providerId));
    setPreferKeyInput(false);
    setError("");
  };

  const begin = async (providerId: string, method: LoginMethod, initialSecret?: string) => {
    pendingAuthWindow.current = method === "oauth" && shouldReserveOAuthPopup(providerId)
      ? { id: null, popup: reserveAuthWindow(locale) }
      : null;
    setBusy(true); setError(""); setDraft("");
    try {
      const { id } = await startLogin(providerId, method, initialSecret);
      if (pendingAuthWindow.current) pendingAuthWindow.current.id = id;
      await acceptLoginView(await getLogin(id));
    } catch (cause) {
      closePendingPopup();
      setError(cause instanceof Error ? cause.message : t("无法开始登录", "Could not start sign-in"));
      if (!flow) void getActiveLogin().then((active) => { if (active) setFlow(active); }).catch(() => {});
    } finally { setBusy(false); }
  };

  const submit = async (value: string, reserveBrowser = false) => {
    if (!flow) return;
    if (reserveBrowser) {
      pendingAuthWindow.current = { id: flow.id, popup: reserveAuthWindow(locale) };
    }
    setBusy(true); setError("");
    try {
      await respondLogin(flow.id, value);
      setDraft("");
      await acceptLoginView(await getLogin(flow.id));
    } catch (cause) {
      if (reserveBrowser) closePendingPopup();
      setError(cause instanceof Error ? cause.message : t("提交失败", "Submission failed"));
    } finally { setBusy(false); }
  };

  const createCustom = async () => {
    setBusy(true); setError("");
    try {
      await addCustomProvider(custom);
      const created = custom.id;
      await reload();
      setSelected(created);
      setPreferKeyInput(true);
      setAdding("builtin");
      setCustom(emptyCustom);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("无法添加自定义提供方", "Could not add custom provider")); }
    finally { setBusy(false); }
  };

  const removeCredential = async (providerId: string) => {
    setBusy(true); setError("");
    try { await logoutProvider(providerId); await reload(); setLogoutTarget(null); setEditing(null); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("移除认证失败", "Could not remove credentials")); }
    finally { setBusy(false); }
  };

  const authorization = flow?.authorization ?? (flow?.event?.type === "auth_url" || flow?.event?.type === "device_code" ? flow.event : undefined);
  const allowBlankTextSubmit = flow?.prompt?.type === "text";
  const promptForm = flow?.status === "waiting" && flow.prompt && flow.prompt.type !== "select" && (
    <form onSubmit={(event) => {
      event.preventDefault();
      const trimmed = draft.trim();
      if (trimmed || allowBlankTextSubmit) void submit(trimmed);
    }}>
      <label htmlFor="pi-provider-answer">{flow.prompt.message}</label>
      <div>
        <input
          id="pi-provider-answer"
          type={flow.prompt.type === "secret" ? "password" : "text"}
          autoComplete="off"
          placeholder={flow.prompt.placeholder}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="submit" disabled={busy || (!allowBlankTextSubmit && !draft.trim())}>
          {allowBlankTextSubmit && !draft.trim() ? t("使用默认继续", "Continue (default)") : t("继续", "Continue")}
        </button>
      </div>
    </form>
  );

  const badgeFor = (provider: ProviderView): { text: string; tone?: "plan" | "legacy" } => {
    const meta = providerPresetMeta(provider.id, locale);
    if (meta.legacy) return { text: t("旧版", "Legacy"), tone: "legacy" };
    if (meta.planBadge) return { text: t("套餐专属", "Plan key"), tone: "plan" };
    if (provider.methods.includes("oauth") && provider.methods.includes("api_key")) {
      return { text: t("网页 / Key", "OAuth / Key") };
    }
    if (provider.methods.includes("oauth")) return { text: t("网页登录", "OAuth") };
    return { text: "API Key" };
  };

  const cueFor = (provider: ProviderView): string => {
    const meta = providerPresetMeta(provider.id, locale);
    if (meta.cue) return meta.cue;
    if (provider.methods.includes("oauth") && provider.methods.includes("api_key")) {
      return t("网页登录 / API Key", "Browser sign-in / API key");
    }
    return provider.methods.includes("oauth") ? t("网页登录", "Browser sign-in") : "API Key";
  };

  const connectUsingKey = Boolean(selectedProvider && (!selectedProvider.methods.includes("oauth") || preferKeyInput));
  const connectPanel = selectedProvider && (
    <div className="pi-provider-connect-panel" role="region" aria-label={selectedProvider.name}>
      <div className="pi-provider-connect-head">
        <span className="pi-provider-connect-title">
          <ProviderMark providerId={selectedProvider.id} name={selectedProvider.name} />
          <strong>{selectedProvider.name}</strong>
          {selectedMeta.planBadge && <span className="pi-provider-badge pi-provider-badge-plan">{t("套餐专属", "Plan key")}</span>}
          {selectedMeta.legacy && <span className="pi-provider-badge pi-provider-badge-legacy">{t("旧版", "Legacy")}</span>}
        </span>
        <div className="pi-provider-connect-links">
          {connectUsingKey && selectedMeta.keyUrl && selectedProvider.methods.includes("api_key") && (
            <a href={selectedMeta.keyUrl} target="_blank" rel="noopener noreferrer">
              {t("获取 API Key ↗", "Get API key ↗")}
            </a>
          )}
          {setupMode && <button type="button" className="pi-provider-text-btn" onClick={() => setSelected("")}>{t("收起", "Close")}</button>}
        </div>
      </div>

      {selectedMeta.planNote && <p className="pi-provider-plan-note">{selectedMeta.planNote}</p>}

      {!connectUsingKey ? (
        <div className="pi-provider-connect-actions">
          <Button
            variant="primary"
            size="md"
            disabled={Boolean(loginBusy)}
            onClick={() => { void begin(selectedProvider.id, "oauth"); }}
          >
            {t("网页登录", "Browser sign-in")}
          </Button>
          {selectedProvider.methods.includes("api_key") && (
            <Button
              variant="ghost"
              size="sm"
              disabled={Boolean(loginBusy)}
              onClick={() => setPreferKeyInput(true)}
            >
              {t("改用 API Key", "Use API key instead")}
            </Button>
          )}
        </div>
      ) : (
        <>
          <ApiKeyForm
            key={selectedProvider.id}
            provider={selectedProvider}
            configured={false}
            busy={Boolean(loginBusy)}
            getProviderModels={getProviderModels}
            updateProviderModel={updateProviderModel}
            onConnect={(key) => begin(selectedProvider.id, "api_key", key)}
          />
          {selectedProvider.methods.includes("oauth") && (
            <Button
              variant="ghost"
              size="sm"
              className="pi-provider-switch-method"
              disabled={Boolean(loginBusy)}
              onClick={() => setPreferKeyInput(false)}
            >
              {t("改为网页登录", "Use browser sign-in instead")}
            </Button>
          )}
        </>
      )}
    </div>
  );

  const flowSection = flow && <section className="pi-provider-flow" aria-label={t("模型登录", "Model sign-in")}>
    <div className="pi-provider-flow-head">
      <strong>{t("模型登录", "Model sign-in")}{flowProviderName ? ` · ${flowProviderName}` : ""}</strong>
      <button type="button" onClick={() => {
        if (pendingAuthWindow.current?.id === flow.id) closePendingPopup();
        if (flow.status === "running" || flow.status === "waiting") void cancelLogin(flow.id).finally(() => setFlow(null));
        else setFlow(null);
      }}>{flow.status === "running" || flow.status === "waiting" ? t("取消", "Cancel") : t("关闭", "Close")}</button>
    </div>
    {flow.status === "done" && <div role="status">
      <p>{t("已连接。现在可以在会话中选择该提供方的模型。", "Connected. You can now select this provider’s models in a conversation.")}</p>
      <button type="button" onClick={onReturnToConversation}>{t("返回会话选择模型", "Return to conversation and choose a model")}</button>
    </div>}
    {flow.status === "error" && <p role="alert">{flow.error}</p>}
    {flow.status === "running" && !authorization && <p role="status">{t("正在等待提供方响应…", "Waiting for the provider…")}</p>}
    {flow.event?.type === "info" && <p>{flow.event.message}{flow.event.links?.map((link) => { const url = safeUrl(link.url); return url && <a key={url} href={url} target="_blank" rel="noopener noreferrer">{link.label ?? t("打开链接", "Open link")}</a>; })}</p>}
    {flow.event?.type === "progress" && authorization?.type !== "auth_url" && <p>{flow.event.message}</p>}
    {authorization?.type === "auth_url" && <p role="status">{t("请在授权页面完成登录；若页面未自动打开，请点击右侧链接。完成后这里会自动更新。", "Complete sign-in on the authorization page. If it did not open, use the link. This page will update automatically.")} {safeUrl(authorization.url) && <a href={safeUrl(authorization.url)!} target="_blank" rel="noopener noreferrer">{t("打开授权页面", "Open authorization page")}</a>}</p>}
    {authorization?.type === "device_code" && <p>{t("在", "On the")} {safeUrl(authorization.verificationUri) && <a href={safeUrl(authorization.verificationUri)!} target="_blank" rel="noopener noreferrer">{t("验证页面", "verification page")}</a>} {t("输入代码", "enter code")} <code>{authorization.userCode}</code></p>}
    {flow.status === "waiting" && flow.prompt?.type === "select" && <div className="pi-provider-options">
      <p>{flow.prompt.message}</p>
      {flow.prompt.options.map((option) => <button key={option.id} type="button" disabled={busy} onClick={() => { void submit(option.id, option.id === "browser"); }}>{option.label}{option.description && <small>{option.description}</small>}</button>)}
    </div>}
    {promptForm && flow.prompt?.type === "manual_code" && authorization?.type === "auth_url"
      ? <details className="pi-provider-manual-login"><summary>{t("无法自动完成？手动输入授权码", "Can't finish automatically? Enter an authorization code")}</summary>{promptForm}</details>
      : promptForm}
  </section>;

  const renderCatalogGrid = (items: readonly ProviderView[], ariaLabel: string) => (
    <ul className="pi-provider-catalog-grid" aria-label={ariaLabel}>
      {items.map((provider) => {
        const badge = badgeFor(provider);
        return (
          <li key={provider.id}>
            <button
              type="button"
              className="pi-provider-catalog-card"
              disabled={Boolean(loginBusy)}
              onClick={() => selectProvider(provider.id)}
            >
              <ProviderMark providerId={provider.id} name={provider.name} size="sm" />
              <span className="pi-provider-catalog-info">
                <span className="pi-provider-catalog-name">{provider.name}</span>
                <span className="pi-provider-catalog-cue">{cueFor(provider)}</span>
              </span>
              <span className={`pi-provider-badge${badge.tone ? ` pi-provider-badge-${badge.tone}` : ""}`}>{badge.text}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );

  const openProviderDetail = (providerId: string) => {
    setAdding(null);
    setSelected("");
    setProviderQuery("");
    setDetailTab("models");
    setDetailSummary(null);
    setLogoutTarget(null);
    setError("");
    setEditing(providerId);
  };

  const editingProvider = useMemo(
    () => (editing ? configured.find((provider) => provider.id === editing) ?? null : null),
    [configured, editing],
  );

  // --- Dedicated sub-view for Settings (!setupMode) when adding builtin or custom provider ---
  if (!setupMode && adding === "builtin") {
    return <div className="pi-settings-content" key={selectedProvider ? "models-connect" : "models-catalog"}>
      <SettingsHeader
        resetKey={selectedProvider ? `models-connect-${selectedProvider.id}` : "models-catalog"}
        actions={!selectedProvider ? (
          <Button
            variant="outline"
            size="sm"
            disabled={loginBusy}
            onClick={() => openCustomForm("builtin")}
          >
            {t("＋ 自定义提供方", "＋ Custom provider")}
          </Button>
        ) : undefined}
      >
        <div className="pi-settings-header-crumb">
          {selectedProvider ? (
            <button
              type="button"
              className="pi-provider-back-btn"
              aria-label={t("返回提供方列表", "Back to providers")}
              onClick={() => { setSelected(""); setPreferKeyInput(false); setError(""); }}
            >
              <span aria-hidden="true">←</span>
              <span>{t("返回提供方列表", "Back to providers")}</span>
            </button>
          ) : (
            <button
              type="button"
              className="pi-provider-back-btn"
              aria-label={t("返回模型", "Back to Models")}
              onClick={() => { setAdding(null); setSelected(""); setProviderQuery(""); setActiveCategory("all"); setError(""); }}
            >
              <span aria-hidden="true">←</span>
              <span>{t("返回模型", "Back to Models")}</span>
            </button>
          )}
        </div>
      </SettingsHeader>

      {!selectedProvider ? (
        <div className="pi-provider-subview-head">
          <h2>
            {t("添加提供方", "Add provider")}
            {addable.length > 0 && <span className="pi-provider-count">{t(`共 ${addable.length} 个`, `${addable.length} available`)}</span>}
          </h2>
        </div>
      ) : (
        <div className="pi-provider-subview-head">
          <h2>{t(`连接 ${selectedProvider.name}`, `Connect ${selectedProvider.name}`)}</h2>
        </div>
      )}

      {error && <p className="pi-settings-error" role="alert">{error}</p>}
      {flowSection}

      {selectedProvider ? (
        <section className="pi-provider-setup pi-provider-setup-subview" aria-label={t("连接提供方", "Connect provider")}>
          {connectPanel}
        </section>
      ) : (
        <section className="pi-provider-setup pi-provider-setup-subview" aria-label={t("添加提供方", "Add provider")}>
          {!loaded ? (
            <p className="pi-provider-loading" role="status">{t("正在读取模型提供方…", "Loading model providers…")}</p>
          ) : addable.length === 0 ? (
            <p className="pi-provider-empty">{t("所有内置提供方均已配置，或可添加自定义提供方。", "All built-in providers are already connected, or you can add a custom provider.")}</p>
          ) : <>
            <div className="pi-provider-search-wrap">
              <svg className="pi-provider-search-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="7.2" cy="7.2" r="4.8" stroke="currentColor" strokeWidth="1.5" />
                <path d="M11 11L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              <input
                type="search"
                className="pi-provider-search pi-provider-search-padded"
                value={providerQuery}
                onChange={(event) => setProviderQuery(event.target.value)}
                placeholder={t(`搜索提供方或模型，如 Claude、Gemini、智谱、百炼、Ollama…`, `Search providers or models, e.g. Claude, Gemini, Copilot, Ollama…`)}
                aria-label={t("搜索模型提供方", "Search model providers")}
              />
              {hasQuery && (
                <button
                  type="button"
                  className="pi-provider-search-clear"
                  aria-label={t("清空搜索", "Clear search")}
                  onClick={() => setProviderQuery("")}
                >×</button>
              )}
            </div>

            {!hasQuery && categoryTabs.length > 1 && (
              <div className="pi-provider-filter-row" role="tablist" aria-label={t("提供方分类", "Provider categories")}>
                {categoryTabs.map((tab) => {
                  const active = effectiveCategory === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className="pi-provider-filter-pill"
                      data-active={active || undefined}
                      onClick={() => setActiveCategory(tab.id)}
                    >
                      <span>{tab.label}</span>
                      <span className="pi-provider-filter-count">{tab.count}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {hasQuery ? (
              <>
                {matchedConfigured.length > 0 && (
                  <div className="pi-provider-group">
                    <p className="pi-provider-group-label">
                      {t("已配置", "Already connected")}
                      <span>{matchedConfigured.length}</span>
                    </p>
                    <ul className="pi-provider-catalog-grid" aria-label={t("已匹配的已配置提供方", "Matching connected providers")}>
                      {matchedConfigured.map((provider) => (
                        <li key={provider.id}>
                          <button
                            type="button"
                            className="pi-provider-catalog-card pi-provider-catalog-card-configured"
                            onClick={() => openProviderDetail(provider.id)}
                          >
                            <ProviderMark providerId={provider.id} name={provider.name} size="sm" />
                            <span className="pi-provider-catalog-info">
                              <span className="pi-provider-catalog-name">
                                {provider.name}
                                <span className="pi-provider-dot" aria-hidden="true" />
                              </span>
                              <span className="pi-provider-catalog-cue">{t("已配置，点击去编辑", "Configured · Click to edit")}</span>
                            </span>
                            <span className="pi-provider-badge">{t("去编辑", "Edit")}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {catalogMatches.length > 0 && (
                  <div className="pi-provider-group">
                    <p className="pi-provider-group-label">
                      {t("可添加的提供方", "Available providers")}
                      <span>{catalogMatches.length}</span>
                    </p>
                    {renderCatalogGrid(catalogMatches, t("其他模型提供方", "Other model providers"))}
                  </div>
                )}

                {showCustomShortcut && (
                  <div className="pi-provider-group">
                    <p className="pi-provider-group-label">{t("自定义 / 本地接入", "Custom / local endpoint")}</p>
                    <button
                      type="button"
                      className="pi-provider-custom-shortcut"
                      disabled={loginBusy}
                      onClick={() => openCustomForm("builtin")}
                    >
                      <ProviderMark providerId="ollama" name="Ollama" />
                      <span className="pi-provider-catalog-info">
                        <span className="pi-provider-catalog-name">{t("添加自定义提供方（Ollama / 中转）", "Add custom provider (Ollama / relay)")}</span>
                        <span className="pi-provider-catalog-cue">{t("接入本地 Ollama、vLLM、One-API 或任何兼容 OpenAI / Anthropic 协议的服务", "Connect local Ollama, vLLM, or any OpenAI/Anthropic-compatible relay")}</span>
                      </span>
                      <span className="pi-provider-badge">{t("去配置 →", "Configure →")}</span>
                    </button>
                  </div>
                )}

                {catalogMatches.length === 0 && matchedConfigured.length === 0 && !matchesCustomProviderQuery(providerQuery) && (
                  <p className="pi-provider-models-empty">{t("没有匹配的内置提供方，可尝试上方自定义接入。", "No matching built-in providers. You can add a custom endpoint above.")}</p>
                )}
              </>
            ) : effectiveCategory === "all" ? (
              <>
                {grouped.primary.length > 0 && (
                  <div className="pi-provider-group">
                    <p className="pi-provider-group-label">{t("常用推荐", "Recommended")}</p>
                    <ul className="pi-provider-quick-grid" aria-label={t("常用模型提供方", "Recommended providers")}>
                      {grouped.primary.map(({ provider, cue }) => (
                        <li key={provider.id}>
                          <button
                            type="button"
                            className="pi-provider-quick-card"
                            disabled={Boolean(loginBusy)}
                            onClick={() => selectProvider(provider.id)}
                          >
                            <ProviderMark providerId={provider.id} name={provider.name} />
                            <span className="pi-provider-quick-body">
                              <span className="pi-provider-quick-name">{provider.name}</span>
                              <span className="pi-provider-quick-cue">{cue}</span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {grouped.remaining.length > 0 && (
                  <div className="pi-provider-group">
                    <p className="pi-provider-group-label">
                      {t("其他提供方", "More providers")}
                      <span>{grouped.remaining.length}</span>
                    </p>
                    {renderCatalogGrid(grouped.remaining, t("其他模型提供方", "Other model providers"))}
                  </div>
                )}
              </>
            ) : (
              <div className="pi-provider-group">
                <p className="pi-provider-group-label">
                  {categoryTabs.find((tab) => tab.id === effectiveCategory)?.label}
                  <span>{catalogMatches.length}</span>
                </p>
                {renderCatalogGrid(catalogMatches, t("其他模型提供方", "Other model providers"))}
              </div>
            )}
          </>}
        </section>
      )}
    </div>;
  }

  if (!setupMode && adding === "custom") {
    return <div className="pi-settings-content" key="models-custom">
      <SettingsHeader resetKey="models-custom">
        <div className="pi-settings-header-crumb">
          <button
            type="button"
            className="pi-provider-back-btn"
            onClick={() => { setAdding(customReturnView); setError(""); }}
          >
            <span aria-hidden="true">←</span>
            <span>{customReturnView === "builtin" ? t("返回添加提供方", "Back to Add provider") : t("返回模型", "Back to Models")}</span>
          </button>
        </div>
      </SettingsHeader>
      <div className="pi-provider-subview-head">
        <h2>{t("添加自定义提供方", "Add custom provider")}</h2>
      </div>
      {error && <p className="pi-settings-error" role="alert">{error}</p>}
      <section className="pi-provider-add-card pi-provider-add-card-subview" aria-label={t("添加自定义提供方", "Add custom provider")}>
        <p>{t("适用于兼容 OpenAI / Anthropic 协议的服务或本地 Ollama。保存后再填写 API Key。", "For OpenAI/Anthropic-compatible endpoints or local Ollama. Add credentials on the next step.")}</p>
        <form className="pi-provider-custom-form" onSubmit={(event) => { event.preventDefault(); void createCustom(); }}>
          <label>{t("名称", "Name")}<input required maxLength={100} value={custom.name} onChange={(event) => setCustom({ ...custom, name: event.target.value })} placeholder={t("如 本地 Ollama 或自建中转", "e.g. Local Ollama")} /></label>
          <label>{t("提供方 ID", "Provider ID")}<input required maxLength={64} value={custom.id} onChange={(event) => setCustom({ ...custom, id: event.target.value })} placeholder="ollama-local" /></label>
          <label>{t("接口地址", "API URL")}<input required type="url" maxLength={2048} value={custom.baseUrl} onChange={(event) => setCustom({ ...custom, baseUrl: event.target.value })} placeholder="http://127.0.0.1:11434/v1" /></label>
          <label>{t("接口协议", "API protocol")}<select value={custom.api} onChange={(event) => setCustom({ ...custom, api: event.target.value as CustomProviderInput["api"] })}><option value="openai-completions">OpenAI Chat Completions</option><option value="openai-responses">OpenAI Responses</option><option value="anthropic-messages">Anthropic Messages</option></select></label>
          <label>{t("模型 ID", "Model ID")}<input required maxLength={200} value={custom.modelId} onChange={(event) => setCustom({ ...custom, modelId: event.target.value })} placeholder="qwen3:14b" /></label>
          <Button type="submit" variant="primary" size="md" disabled={busy}>{t("保存并继续", "Save and continue")}</Button>
        </form>
      </section>
    </div>;
  }

  // --- Dedicated Provider Detail sub-view (!setupMode && editingProvider) ---
  if (!setupMode && !adding && editingProvider) {
    const modelCountText = detailSummary
      ? detailSummary.enabled < detailSummary.total
        ? `${detailSummary.enabled} / ${detailSummary.total}`
        : String(detailSummary.total)
      : null;

    return <div className="pi-settings-content pi-provider-detail-view" key={`provider-detail-${editingProvider.id}`}>
      <SettingsHeader resetKey={`provider-detail-${editingProvider.id}`}>
        <div className="pi-settings-header-crumb">
          <button
            type="button"
            className="pi-provider-back-btn"
            aria-label={t("返回模型", "Back to Models")}
            onClick={() => { setEditing(null); setLogoutTarget(null); setError(""); }}
          >
            <span aria-hidden="true">←</span>
            <span>{t("模型", "Models")}</span>
          </button>
          <span className="pi-settings-header-sep" aria-hidden="true">/</span>
          <ProviderMark providerId={editingProvider.id} name={editingProvider.name} size="sm" />
          <h2 className="pi-settings-header-title">{editingProvider.name}</h2>
          <span className="pi-provider-status-pill">
            <span className="pi-provider-dot" role="img" aria-label={t("已配置认证", "Authentication configured")} />
            <span>{t("已配置", "Configured")}</span>
          </span>
        </div>
      </SettingsHeader>

      {error && <p className="pi-settings-error" role="alert">{error}</p>}
      {flowSection}

      <div className="pi-provider-segmented" role="tablist" aria-label={t("提供方管理分区", "Provider management sections")}>
        <button
          type="button"
          role="tab"
          aria-selected={detailTab === "models"}
          className="pi-provider-segment"
          data-active={detailTab === "models" ? "" : undefined}
          onClick={() => setDetailTab("models")}
        >
          <span>{t("模型目录", "Model catalog")}</span>
          {modelCountText && <span className="pi-provider-segment-count">{modelCountText}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={detailTab === "connection"}
          className="pi-provider-segment"
          data-active={detailTab === "connection" ? "" : undefined}
          onClick={() => setDetailTab("connection")}
        >
          <span>{t("连接与认证", "Connection & auth")}</span>
        </button>
      </div>

      {detailTab === "models" ? (
        <PiProviderModelsEditor
          providerId={editingProvider.id}
          getModels={getProviderModels}
          updateModel={updateProviderModel}
          onSummaryChange={setDetailSummary}
          onOpenConnection={() => setDetailTab("connection")}
        />
      ) : (
        <div className="pi-provider-connection-pane">
          <section className="pi-provider-detail-card" aria-label={t("认证与接口设置", "Authentication and API settings")}>
            {editingProvider.methods.includes("api_key") && (
              <ApiKeyForm
                key={editingProvider.id}
                provider={editingProvider}
                configured
                busy={Boolean(loginBusy)}
                getProviderModels={getProviderModels}
                updateProviderModel={updateProviderModel}
                onConnect={(key) => begin(editingProvider.id, "api_key", key)}
              />
            )}
            {editingProvider.methods.includes("oauth") && (
              <div className="pi-provider-methods">
                <Button variant="outline" size="md" disabled={Boolean(loginBusy)} onClick={() => { void begin(editingProvider.id, "oauth"); }}>
                  {t("重新进行网页登录", "Sign in with browser")}
                </Button>
              </div>
            )}
          </section>

          <section className="pi-provider-danger-card" aria-label={t("移除认证", "Remove credentials")}>
            {editingProvider.storedCredential ? (
              <>
                <div className="pi-provider-danger-row">
                  <div className="pi-provider-danger-copy">
                    <strong>{t("移除本机认证", "Remove stored credentials")}</strong>
                    <p>{t("移除后将无法在会话中调用此提供方的模型，可随时重新连接。", "Models from this provider will no longer be available until you reconnect.")}</p>
                  </div>
                  <Button variant="outline" size="sm" className="pi-btn-danger" disabled={loginBusy} onClick={() => setLogoutTarget(editingProvider.id)}>
                    {t("移除认证", "Remove credentials")}
                  </Button>
                </div>
                {logoutTarget === editingProvider.id && (
                  <div className="pi-model-confirm" role="group" aria-label={t("确认移除认证", "Confirm credential removal")}>
                    <span>{t("移除本机保存的认证后，该模型可能无法继续使用。", "Removing stored credentials may make this provider unavailable.")}</span>
                    <div className="pi-model-confirm-actions">
                      <Button variant="outline" size="sm" className="pi-btn-danger" disabled={busy} onClick={() => { void removeCredential(editingProvider.id); }}>{t("确认移除", "Remove")}</Button>
                      <Button variant="ghost" size="sm" disabled={busy} onClick={() => setLogoutTarget(null)}>{t("取消", "Cancel")}</Button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <p className="pi-provider-auth-source">{t("当前认证来自环境变量、模型配置或其他运行时来源，请在对应位置移除。", "Authentication comes from an environment variable, model configuration, or another runtime source. Remove it at its source.")}</p>
            )}
          </section>
        </div>
      )}
    </div>;
  }

  // --- Main Models view (!setupMode && !adding) AND First-run onboarding view (setupMode) ---
  const showConnectedSection = !setupMode || configured.length > 0;
  const allListOpen = showAllProviders || grouped.primary.length === 0;

  return <div className="pi-settings-content" key="models-main">
    <SettingsHeader
      resetKey="models-main"
      actions={!setupMode ? (
        <Button
          variant="primary"
          size="sm"
          disabled={!loaded || addable.length === 0 || loginBusy}
          onClick={openBuiltinCatalog}
        >
          {t("＋ 添加提供方", "＋ Add provider")}
        </Button>
      ) : undefined}
    >
      <h2 className="pi-settings-header-title">{setupMode ? t("先连接一个模型", "Connect a model to begin") : t("模型", "Models")}</h2>
    </SettingsHeader>

    <p className="pi-settings-intro">
      {setupMode
        ? t("选一个常用服务完成认证，连接后会自动选好默认模型进入对话。", "Choose a provider to connect. A default model is selected automatically once signed in.")
        : t("已接入的提供方显示在这里。点击任意提供方管理其模型开关与连接设置。", "Connected providers appear here. Select a provider to manage its models and connection settings.")}
    </p>

    {error && <p className="pi-settings-error" role="alert">{error}</p>}
    {flowSection}

    {showConnectedSection && <section className="pi-provider-list" aria-label={t("已接入的模型提供方", "Connected model providers")}>
      {configured.map((provider) => (
        <div
          className={`pi-provider-card${!setupMode ? " pi-provider-card-clickable" : ""}`}
          key={provider.id}
          onClick={!setupMode && !loginBusy ? () => openProviderDetail(provider.id) : undefined}
        >
          <div className="pi-provider-card-head">
            <span className="pi-provider-name">
              <ProviderMark providerId={provider.id} name={provider.name} size="sm" />
              <span>{provider.name}</span>
              <span className="pi-provider-dot" role="img" aria-label={t("已配置认证", "Authentication configured")} />
              <small>{t("已配置", "Configured")}</small>
            </span>
            {setupMode ? (
              <Button
                variant="outline"
                size="sm"
                disabled={loginBusy}
                aria-label={`${t("编辑", "Edit")} ${provider.name}`}
                aria-expanded={editing === provider.id}
                onClick={() => { setAdding(null); setEditing(editing === provider.id ? null : provider.id); }}
              >
                {editing === provider.id ? t("收起", "Done") : t("编辑", "Edit")}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                className="pi-provider-manage-btn"
                disabled={loginBusy}
                aria-label={`${t("编辑", "Edit")} ${provider.name}`}
                onClick={(event) => { event.stopPropagation(); openProviderDetail(provider.id); }}
              >
                <span>{t("管理", "Manage")}</span>
                <IconChevronRightOutline14 size={13} aria-hidden="true" />
              </Button>
            )}
          </div>
          {setupMode && editing === provider.id && <div className="pi-provider-editor">
            {provider.methods.includes("api_key") && <ApiKeyForm key={provider.id} provider={provider} configured busy={Boolean(loginBusy)} getProviderModels={getProviderModels} updateProviderModel={updateProviderModel} onConnect={(key) => begin(provider.id, "api_key", key)} />}
            {provider.methods.includes("oauth") && <div className="pi-provider-methods"><Button variant="outline" size="sm" disabled={Boolean(loginBusy)} onClick={() => { void begin(provider.id, "oauth"); }}>{t("网页登录", "Browser sign-in")}</Button></div>}
            <PiProviderModelsEditor providerId={provider.id} getModels={getProviderModels} updateModel={updateProviderModel} />
            {provider.storedCredential && <div className="pi-provider-credential-action"><Button variant="outline" size="sm" className="pi-btn-danger" disabled={loginBusy} onClick={() => setLogoutTarget(provider.id)}>{t("移除认证", "Remove credentials")}</Button></div>}
            {!provider.storedCredential && <p className="pi-provider-auth-source">{t("当前认证来自环境变量、模型配置或其他运行时来源，请在对应位置移除。", "Authentication comes from an environment variable, model configuration, or another runtime source. Remove it at its source.")}</p>}
            {logoutTarget === provider.id && <div className="pi-model-confirm" role="group" aria-label={t("确认移除认证", "Confirm credential removal")}><span>{t("移除本机保存的认证后，该模型可能无法继续使用。", "Removing stored credentials may make this provider unavailable.")}</span><div className="pi-model-confirm-actions"><Button variant="outline" size="sm" className="pi-btn-danger" disabled={busy} onClick={() => { void removeCredential(provider.id); }}>{t("确认移除", "Remove")}</Button><Button variant="ghost" size="sm" disabled={busy} onClick={() => setLogoutTarget(null)}>{t("取消", "Cancel")}</Button></div></div>}
          </div>}
        </div>
      ))}
      {loaded && configured.length === 0 && !setupMode && <p className="pi-provider-empty">{t("尚未接入提供方", "No providers connected yet")}</p>}
      {!loaded && <p role="status">{t("正在读取模型提供方…", "Loading model providers…")}</p>}
    </section>}

    {!setupMode && (
      <div className="pi-provider-footer-actions">
        <Button
          variant="outline"
          size="sm"
          disabled={loginBusy}
          onClick={() => openCustomForm(null)}
        >
          {t("＋ 添加自定义提供方", "＋ Add custom provider")}
        </Button>
      </div>
    )}

    {!loaded && setupMode && <p className="pi-provider-loading" role="status">{t("正在读取模型提供方…", "Loading model providers…")}</p>}

    {setupMode && loaded && adding === "builtin" && <section className="pi-provider-setup" aria-label={t("添加提供方", "Add provider")}>
      {addable.length === 0 ? (
        <p className="pi-provider-empty">{t("没有可添加的提供方。", "No providers can be added.")}</p>
      ) : <>
        {grouped.primary.length > 0 && (
          <div className="pi-provider-group">
            <p className="pi-provider-group-label">{t("常用推荐", "Recommended")}</p>
            <ul className="pi-provider-quick-grid" aria-label={t("常用模型提供方", "Recommended providers")}>
              {grouped.primary.map(({ provider, cue }) => {
                const active = selectedProvider?.id === provider.id;
                return (
                  <li key={provider.id}>
                    <button
                      type="button"
                      className="pi-provider-quick-card"
                      data-selected={active || undefined}
                      aria-pressed={active}
                      disabled={Boolean(loginBusy)}
                      onClick={() => selectProvider(provider.id)}
                    >
                      <ProviderMark providerId={provider.id} name={provider.name} />
                      <span className="pi-provider-quick-body">
                        <span className="pi-provider-quick-name">{provider.name}</span>
                        <span className="pi-provider-quick-cue">{cue}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {isSelectedPrimary && connectPanel}

        <div className="pi-provider-more-bar">
          {grouped.remaining.length > 0 && grouped.primary.length > 0 && (
            <button
              type="button"
              className="pi-provider-more-toggle"
              aria-expanded={showAllProviders}
              onClick={() => setShowAllProviders((open) => !open)}
            >
              <span>
                {showAllProviders
                  ? t("收起其他提供方", "Hide other providers")
                  : t(`其他 ${grouped.remaining.length} 个提供方`, `${grouped.remaining.length} more providers`)}
              </span>
              <svg className="pi-provider-more-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                <path d="M2.5 4.5L6 8L9.5 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className="pi-provider-more-toggle"
            disabled={loginBusy}
            onClick={() => openCustomForm("builtin")}
          >
            {t("＋ 自定义提供方（Ollama / 中转）", "＋ Custom provider (Ollama / relay)")}
          </button>
        </div>

        {allListOpen && grouped.remaining.length > 0 && (
          <div className="pi-provider-all-panel">
            <div className="pi-provider-search-wrap">
              <svg className="pi-provider-search-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="7.2" cy="7.2" r="4.8" stroke="currentColor" strokeWidth="1.5" />
                <path d="M11 11L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              <input
                type="search"
                className="pi-provider-search pi-provider-search-padded"
                value={providerQuery}
                onChange={(event) => setProviderQuery(event.target.value)}
                placeholder={t("搜索提供方或模型，如 Claude、Gemini、智谱、百炼…", "Search providers or models, e.g. Claude, Copilot, Groq…")}
                aria-label={t("搜索模型提供方", "Search model providers")}
              />
            </div>
            <ul className="pi-provider-all-grid" aria-label={t("其他模型提供方", "Other model providers")}>
              {filteredRemainingForSetup.map((provider) => {
                const active = selectedProvider?.id === provider.id;
                const badge = badgeFor(provider);
                return (
                  <li key={provider.id}>
                    <button
                      type="button"
                      className="pi-provider-all-item"
                      data-selected={active || undefined}
                      aria-pressed={active}
                      disabled={Boolean(loginBusy)}
                      onClick={() => selectProvider(provider.id)}
                    >
                      <ProviderMark providerId={provider.id} name={provider.name} size="sm" />
                      <span className="pi-provider-all-name">{provider.name}</span>
                      <span className={`pi-provider-badge${badge.tone ? ` pi-provider-badge-${badge.tone}` : ""}`}>{badge.text}</span>
                    </button>
                  </li>
                );
              })}
              {filteredRemainingForSetup.length === 0 && (
                <li className="pi-provider-all-empty"><p className="pi-provider-models-empty">{t("没有匹配的提供方", "No matching providers")}</p></li>
              )}
            </ul>
          </div>
        )}

        {selectedProvider && !isSelectedPrimary && connectPanel}
      </>}
    </section>}

    {setupMode && adding === "custom" && <section className="pi-provider-add-card" aria-label={t("添加自定义提供方", "Add custom provider")}>
      <div className="pi-provider-flow-head">
        <strong>{t("添加自定义提供方", "Add custom provider")}</strong>
        <button type="button" onClick={() => setAdding("builtin")}>{t("返回", "Back")}</button>
      </div>
      <p>{t("适用于兼容 OpenAI / Anthropic 协议的服务或本地 Ollama。保存后再填写 API Key。", "For OpenAI/Anthropic-compatible endpoints or local Ollama. Add credentials on the next step.")}</p>
      <form className="pi-provider-custom-form" onSubmit={(event) => { event.preventDefault(); void createCustom(); }}>
        <label>{t("名称", "Name")}<input required maxLength={100} value={custom.name} onChange={(event) => setCustom({ ...custom, name: event.target.value })} placeholder={t("如 本地 Ollama 或自建中转", "e.g. Local Ollama")} /></label>
        <label>{t("提供方 ID", "Provider ID")}<input required maxLength={64} value={custom.id} onChange={(event) => setCustom({ ...custom, id: event.target.value })} placeholder="ollama-local" /></label>
        <label>{t("接口地址", "API URL")}<input required type="url" maxLength={2048} value={custom.baseUrl} onChange={(event) => setCustom({ ...custom, baseUrl: event.target.value })} placeholder="http://127.0.0.1:11434/v1" /></label>
        <label>{t("接口协议", "API protocol")}<select value={custom.api} onChange={(event) => setCustom({ ...custom, api: event.target.value as CustomProviderInput["api"] })}><option value="openai-completions">OpenAI Chat Completions</option><option value="openai-responses">OpenAI Responses</option><option value="anthropic-messages">Anthropic Messages</option></select></label>
        <label>{t("模型 ID", "Model ID")}<input required maxLength={200} value={custom.modelId} onChange={(event) => setCustom({ ...custom, modelId: event.target.value })} placeholder="qwen3:14b" /></label>
        <Button type="submit" variant="primary" size="md" disabled={busy}>{t("保存并继续", "Save and continue")}</Button>
      </form>
    </section>}
  </div>;
}
