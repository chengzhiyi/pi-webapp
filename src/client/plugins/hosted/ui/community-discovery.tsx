import { useEffect, useRef, useState } from "react";
import type {
  CommunityPluginDiscoveryResult,
  DiscoveredPluginSummary,
  ExternalPluginInspection,
  HostedPluginCard,
} from "#contracts/hosted-plugins.ts";
import { hostedApi } from "../runtime/api.ts";
import { HostedPluginIcon } from "./PluginIcon.tsx";
import { Button } from "#ui/primitives/Button.tsx";
import { Modal } from "#ui/primitives/Modal.tsx";
import { IconSearchOutlineRegular } from "#ui/shared/primitives/icons/index.tsx";
import rows from "../../PluginManagementPage.module.css";
import css from "./management.module.css";
import { hostedProblemText, type HostedProblem } from "./problem-text.ts";

const VALID_NPM_PKG_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const PAGE_SIZE = 12;
const DISCOVER_TIMEOUT_MS = 15_000;

export function OfficialCheckMark({ label }: { label: string }) {
  return (
    <span className={rows.officialMark} title={label} aria-label={label}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm4.3 8.3-4.8 4.8a1 1 0 0 1-1.4 0l-2.4-2.4a1 1 0 1 1 1.4-1.4l1.7 1.7 4.1-4.1a1 1 0 1 1 1.4 1.4Z" />
      </svg>
    </span>
  );
}

export function formatMonthlyDownloads(count: number | undefined, locale: "zh" | "en", minimum = 100): string | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count < minimum) return null;
  const formatted = count >= 10_000
    ? `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`
    : count >= 1_000
      ? `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`
      : String(Math.floor(count));
  return locale === "zh" ? `${formatted}/月` : `${formatted}/mo`;
}

function plainPermissionSummary(inspection: ExternalPluginInspection, locale: "zh" | "en"): string {
  const parts: string[] = [];
  if (inspection.workspaceFiles.length > 0) {
    const exts = [...new Set(inspection.workspaceFiles.map(f => f.extension))].slice(0, 6).join("、");
    const dirs = [...new Set(inspection.workspaceFiles.map(f => f.createDirectory).filter(Boolean))];
    if (locale === "zh") {
      parts.push(`可读写工作区内的 ${exts} 文件${dirs.length ? `（目录：${dirs.map(d => `${d}/`).join("、")}）` : ""}`);
    } else {
      parts.push(`Reads/writes workspace ${exts} files${dirs.length ? ` (${dirs.map(d => `${d}/`).join(", ")})` : ""}`);
    }
  }
  const browserBits: string[] = [];
  if (inspection.browser?.wasm) browserBits.push("WebAssembly");
  if (inspection.browser?.media) browserBits.push(locale === "zh" ? "音视频媒体" : "media playback");
  for (const allow of inspection.browser?.allow ?? []) {
    if (allow === "clipboard-read") browserBits.push(locale === "zh" ? "读取剪贴板" : "clipboard read");
    else if (allow === "clipboard-write") browserBits.push(locale === "zh" ? "写入剪贴板" : "clipboard write");
    else if (allow === "fullscreen") browserBits.push(locale === "zh" ? "全屏显示" : "fullscreen");
    else if (allow === "microphone") browserBits.push(locale === "zh" ? "麦克风" : "microphone");
  }
  if (browserBits.length > 0) {
    parts.push(locale === "zh" ? `使用浏览器权限：${browserBits.join("、")}` : `Uses browser permissions: ${browserBits.join(", ")}`);
  }
  if (inspection.frontendMode === "declarative") {
    parts.push(locale === "zh" ? "使用宿主原生界面渲染" : "Renders via host-native declarative UI");
  }
  if (parts.length === 0) {
    return locale === "zh"
      ? "仅在独立隔离环境中运行，不会直接读写工作区文件。"
      : "Runs in an isolated runtime without direct workspace file access.";
  }
  return locale === "zh" ? `${parts.join("；")}。` : `${parts.join("; ")}.`;
}

interface Props {
  locale: "zh" | "en";
  active: boolean;
  reload: number;
  busy: boolean;
  disabled: boolean;
  knownCatalogCards: readonly HostedPluginCard[];
  onInstallOfficial(pluginId: string): Promise<void>;
  onRegisterExternal(pluginId: string, version?: string): Promise<void>;
  onOpenHostedDetail(card: { id: string; name: string }): void;
}

export function CommunityDiscovery({
  locale,
  active,
  reload,
  busy,
  disabled,
  knownCatalogCards,
  onInstallOfficial,
  onRegisterExternal,
  onOpenHostedDetail,
}: Props) {
  const t = (zh: string, en: string) => (locale === "zh" ? zh : en);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [size, setSize] = useState(PAGE_SIZE);
  const [refreshTick, setRefreshTick] = useState(0);
  const [forceRefresh, setForceRefresh] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<CommunityPluginDiscoveryResult | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const [inspectState, setInspectState] = useState<
    | null
    | { status: "loading"; pluginId: string }
    | { status: "error"; pluginId: string; problem: HostedProblem }
    | { status: "ready"; pluginId: string; inspection: ExternalPluginInspection }
  >(null);
  const inspectAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query.trim());
      setSize(PAGE_SIZE);
    }, 180);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, DISCOVER_TIMEOUT_MS);
    setLoading(true);
    setFetchError(null);
    const shouldRefresh = forceRefresh;
    if (shouldRefresh) setForceRefresh(false);
    void hostedApi
      .discover({ q: debouncedQuery || undefined, category, size, refresh: shouldRefresh }, abort.signal)
      .then(data => {
        if (!abort.signal.aborted) setResult(data);
      })
      .catch(cause => {
        if (!abort.signal.aborted || timedOut) {
          setFetchError(timedOut
            ? t("加载插件目录超时，请重试。", "Loading plugin catalog timed out. Please retry.")
            : (cause instanceof Error ? cause.message : t("无法加载插件目录", "Could not load plugin catalog")));
        }
      })
      .finally(() => {
        clearTimeout(timer);
        if (!abort.signal.aborted || timedOut) setLoading(false);
      });
    return () => { clearTimeout(timer); abort.abort(); };
  }, [active, debouncedQuery, category, size, reload, refreshTick]);

  const filters = [
    { id: "all", label: t("全部", "All") },
    { id: "official", label: t("官方", "Official") },
    { id: "design", label: t("绘图与设计", "Design") },
    { id: "docs", label: t("文档与表格", "Docs & Sheets") },
    { id: "media3d", label: t("3D 与影像", "3D & Video") },
    { id: "workflow", label: t("效率工具", "Workflow") },
    { id: "devdata", label: t("开发与数据", "Dev & Data") },
  ] as const;

  const catalogById = new Map(knownCatalogCards.map(card => [card.pluginId, card]));
  const items = result?.items ?? [];

  const openInspect = (pluginId: string) => {
    inspectAbort.current?.abort();
    const abort = new AbortController();
    inspectAbort.current = abort;
    setInspectState({ status: "loading", pluginId });
    void hostedApi
      .inspectExternal({ pluginId }, abort.signal)
      .then(inspection => {
        if (!abort.signal.aborted) setInspectState({ status: "ready", pluginId, inspection });
      })
      .catch(cause => {
        if (!abort.signal.aborted) {
          setInspectState({
            status: "error",
            pluginId,
            problem: {
              message: cause instanceof Error ? cause.message : String(cause),
              code: (cause as HostedProblem)?.code,
            },
          });
        }
      });
  };

  const closeInspect = () => {
    inspectAbort.current?.abort();
    inspectAbort.current = null;
    setInspectState(null);
  };

  const handleInstallAction = (item: DiscoveredPluginSummary) => {
    const existing = catalogById.get(item.pluginId);
    if (existing && existing.official) {
      void onInstallOfficial(item.pluginId);
      return;
    }
    openInspect(item.pluginId);
  };

  const confirmInstallInspected = async () => {
    if (!inspectState || inspectState.status !== "ready") return;
    const { inspection } = inspectState;
    closeInspect();
    if (inspection.alreadyOfficial && catalogById.has(inspection.pluginId)) {
      await onInstallOfficial(inspection.pluginId);
    } else {
      await onRegisterExternal(inspection.pluginId, inspection.version);
    }
  };

  const trimmedQuery = query.trim();
  const exactInItems = items.some(item => item.pluginId.toLowerCase() === trimmedQuery.toLowerCase());
  const exactInCatalog = catalogById.has(trimmedQuery);
  const directPkgCandidate =
    trimmedQuery.length >= 3
    && VALID_NPM_PKG_RE.test(trimmedQuery)
    && (trimmedQuery.startsWith("@") || trimmedQuery.includes("-"))
    && !exactInItems
    && !exactInCatalog
      ? trimmedQuery
      : null;

  const modalTitle = !inspectState
    ? ""
    : inspectState.status === "loading"
      ? t("正在检查插件…", "Inspecting plugin…")
      : inspectState.status === "error"
        ? t("无法安装此包", "Cannot install package")
        : t(`安装「${inspectState.inspection.name}」`, `Install "${inspectState.inspection.name}"`);

  return (
    <div className={css.section} data-hosted-discover>
      {result?.offline && (
        <div className={css.offlineBanner} role="status">
          <span>
            {t(
              "当前离线或无法连接在线目录，仅显示内置推荐插件。联网后将自动发现全部官方与社区插件。",
              "Offline or unable to reach the online catalog. Showing bundled plugins only; connect to discover all official and community plugins.",
            )}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || busy || disabled}
            onClick={() => {
              setForceRefresh(true);
              setRefreshTick(v => v + 1);
            }}
          >
            {t("重试", "Retry")}
          </Button>
        </div>
      )}

      {fetchError && (
        <div className={css.offlineBanner} role="alert">
          <span className={css.error}>{fetchError}</span>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || busy || disabled}
            onClick={() => {
              setForceRefresh(true);
              setRefreshTick(v => v + 1);
            }}
          >
            {t("重试", "Retry")}
          </Button>
        </div>
      )}

      <label className={rows.searchBar}>
        <IconSearchOutlineRegular size={15} />
        <input
          type="search"
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder={t("搜索插件，或粘贴 npm 包名直接安装（如 @scope/pi-plugin）", "Search plugins, or paste an npm package name (e.g. @scope/pi-plugin)")}
          aria-label={t("搜索发现插件", "Search discoverable plugins")}
        />
        {query && (
          <button type="button" className={rows.clearBtn} onClick={() => setQuery("")}>
            {t("清除", "Clear")}
          </button>
        )}
      </label>

      <div className={css.filterStrip} role="group" aria-label={t("插件分类", "Plugin categories")}>
        {filters.map(item => (
          <button
            key={item.id}
            type="button"
            className={css.filterPill}
            aria-pressed={category === item.id}
            onClick={() => {
              setCategory(item.id);
              setSize(PAGE_SIZE);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      {loading && !result ? (
        <ul className={rows.cards} role="status" aria-label={t("正在发现插件…", "Discovering plugins…")}>
          {[0, 1, 2, 3].map(index => (
            <li className={rows.card} key={index}>
              <span className={`${rows.artwork} ${rows.skeleton}`} />
              <div className={rows.cardMain}>
                <span className={`${rows.skeletonLine} ${rows.skeleton}`} style={{ width: 120 }} />
                <span className={`${rows.skeletonLine} ${rows.skeleton}`} style={{ width: "85%" }} />
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <ul className={rows.cards}>
          {directPkgCandidate && (
            <li className={css.directCard} data-direct-install-card={directPkgCandidate}>
              <div className={css.directCardMain}>
                <span className={css.directCardTitle}>
                  {t("直接安装 npm 插件 ", "Install npm plugin ")}
                  <code>{directPkgCandidate}</code>
                </span>
                <p className={rows.scope}>
                  {t("将先只读校验插件协议与权限，确认后再下载。", "Reads and verifies the protocol v2 manifest before downloading.")}
                </p>
              </div>
              <Button
                variant="primary"
                size="sm"
                disabled={busy || disabled}
                onClick={() => openInspect(directPkgCandidate)}
              >
                {t("检查并安装", "Inspect & install")}
              </Button>
            </li>
          )}

          {items.map(item => {
            const catalogCard = catalogById.get(item.pluginId);
            const isInstalled = catalogCard ? catalogCard.installed : item.installed;
            const downloadsText = formatMonthlyDownloads(item.monthlyDownloads, locale, 100);
            const iconCard: HostedPluginCard = catalogCard ?? {
              pluginId: item.pluginId,
              name: item.name,
              official: item.official,
              installed: isInstalled,
              enabled: item.enabled,
              phase: isInstalled ? "installed" : "not-installed",
              ...(item.icon ? { icon: item.icon } : {}),
            };
            return (
              <li className={rows.card} key={item.pluginId} data-discover-card={item.pluginId}>
                <span className={rows.artwork} aria-hidden="true">
                  <HostedPluginIcon card={iconCard} size={24} />
                </span>
                <div className={rows.cardMain}>
                  <div className={rows.cardTop}>
                    <div className={rows.titleRow}>
                      <button
                        type="button"
                        className={rows.cardOpen}
                        onClick={() => {
                          if (catalogCard) onOpenHostedDetail({ id: catalogCard.pluginId, name: catalogCard.name });
                          else openInspect(item.pluginId);
                        }}
                      >
                        {item.name}
                      </button>
                      {item.official && <OfficialCheckMark label={t("官方认证插件", "Official plugin")} />}
                    </div>
                    <div className={rows.cardEnd}>
                      {isInstalled ? (
                        <span className={css.installedPill}>{t("已安装", "Installed")}</span>
                      ) : (
                        <Button
                          variant={item.official ? "primary" : "outline"}
                          size="sm"
                          disabled={busy || disabled}
                          onClick={() => handleInstallAction(item)}
                        >
                          {t("安装", "Install")}
                        </Button>
                      )}
                    </div>
                  </div>
                  <p className={rows.cardDesc}>{item.description[locale] || item.description.en || item.description.zh}</p>
                  {downloadsText && (
                    <div className={rows.cardSubMeta}>
                      <span>{downloadsText}</span>
                    </div>
                  )}
                </div>
              </li>
            );
          })}

          {!directPkgCandidate && items.length === 0 && (
            <li className={css.emptyCard} style={{ gridColumn: "1 / -1" }}>
              <span>
                {t(
                  "没有找到相关插件。你也可以直接把 npm 包名（如 @scope/pi-my-plugin）粘贴到上方搜索框进行安装。",
                  "No matching plugins found. You can also paste an npm package name (e.g. @scope/pi-my-plugin) above to install directly.",
                )}
              </span>
            </li>
          )}
        </ul>
      )}

      {result && items.length < result.total && (
        <div className={css.loadMoreWrap}>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || busy || disabled}
            onClick={() => setSize(prev => prev + PAGE_SIZE)}
          >
            {t(`加载更多（已显示 ${items.length} / ${result.total}）`, `Load more (${items.length} / ${result.total})`)}
          </Button>
        </div>
      )}

      <Modal
        open={inspectState !== null}
        onClose={closeInspect}
        title={modalTitle}
        closeLabel={t("关闭", "Close")}
        footer={
          inspectState?.status === "ready" ? (
            <>
              <Button variant="outline" onClick={closeInspect}>
                {t("取消", "Cancel")}
              </Button>
              <Button variant="primary" disabled={busy || disabled} onClick={() => void confirmInstallInspected()}>
                {t("确认安装", "Install")}
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={closeInspect}>
              {t("关闭", "Close")}
            </Button>
          )
        }
      >
        {inspectState?.status === "loading" && (
          <div className={css.modalBody}>
            <p>
              {t("正在只读核对 ", "Reading and verifying ")}
              <code>{inspectState.pluginId}</code>
              {t(" 的协议与权限说明…", "'s protocol v2 manifest and permissions…")}
            </p>
          </div>
        )}
        {inspectState?.status === "error" && (
          <div className={css.modalBody}>
            <p className={css.error}>{hostedProblemText(inspectState.problem, false, t)}</p>
            <details>
              <summary>{t("诊断信息", "Diagnostics")}</summary>
              <p>
                <code>{inspectState.problem.code}</code> {inspectState.problem.message}
              </p>
            </details>
          </div>
        )}
        {inspectState?.status === "ready" && (
          <div className={css.modalBody}>
            <p>
              {inspectState.inspection.official
                ? t(
                    "此插件来自官方 npm 作用域（@chengzhiyi/*），已通过协议 v2 校验。",
                    "Published under the official @chengzhiyi/* scope and verified against protocol v2.",
                  )
                : t(
                    "此插件由社区作者发布，未经官方代码审查，请仅安装你信任的来源。",
                    "Published by a community author without official code review. Install only from sources you trust.",
                  )}
            </p>
            <p>{inspectState.inspection.description[locale] || inspectState.inspection.description.en}</p>
            <div className={css.permBox}>
              <strong>{t("安装后它将获得", "Declared permissions")}</strong>
              <span>{plainPermissionSummary(inspectState.inspection, locale)}</span>
            </div>
            <p className={rows.scope}>
              {t("安装后默认保持关闭，你随时可以开启或卸载。", "Installed disabled by default. Enable or uninstall it anytime.")}
            </p>
            <details>
              <summary>{t("查看技术信息", "Technical details")}</summary>
              <p>
                <code>
                  {inspectState.inspection.pluginId} @ v{inspectState.inspection.version}
                </code>
                {" · "}
                <code>{inspectState.inspection.hostRange}</code>
              </p>
            </details>
          </div>
        )}
      </Modal>
    </div>
  );
}
