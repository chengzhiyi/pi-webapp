import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import {
  HOSTED_DECLARATIVE_RENDER_ACTION,
  isHostedDeclarativeView,
  type DeclarativeAction,
  type DeclarativeFormField,
  type DeclarativeTone,
  type DeclarativeUiNode,
  type HostedDeclarativeRenderInput,
  type HostedDeclarativeView,
} from "@chengzhiyi/pi-web-protocol";
import type { HostedPluginCard } from "../../../contracts/hosted-plugins.ts";
import type { ToolViewProps } from "../../../contracts/workbench.ts";
import { Button } from "../../../../web/src/ui/primitives/Button.tsx";
import { Modal } from "../../../../web/src/ui/primitives/Modal.tsx";
import { showToast } from "../../../../web/src/ui/primitives/Toast.tsx";
import { hostedApi } from "./api.ts";
import { HostedToolCard } from "./ToolCard.tsx";
import css from "./declarative-view.module.css";

interface ActionRunner {
  busy: boolean;
  run(action: DeclarativeAction): void;
  submitForm(actionName: string, values: Record<string, string | number | boolean>): void;
  resolveImage(src: string): string;
  renderMarkdown(text: string): ReactNode;
  locale: "zh" | "en";
}

function toneClass(tone?: DeclarativeTone): string | undefined {
  if (tone === "info") return css.toneInfo;
  if (tone === "success") return css.toneSuccess;
  if (tone === "warning") return css.toneWarning;
  if (tone === "danger") return css.toneDanger;
  return undefined;
}

function buttonVariant(variant?: DeclarativeAction["variant"]): "primary" | "outline" | "ghost" {
  if (variant === "primary") return "primary";
  if (variant === "ghost") return "ghost";
  return "outline";
}

function ActionButton({ action, runner }: { action: DeclarativeAction; runner: ActionRunner }) {
  const disabled = runner.busy || (action.kind === "invoke" && action.disabled);
  return (
    <Button
      size="sm"
      variant={buttonVariant(action.variant)}
      disabled={disabled}
      onClick={() => runner.run(action)}
    >
      {action.label}
    </Button>
  );
}

function DeclarativeForm({ node, runner }: { node: Extract<DeclarativeUiNode, { type: "form" }>; runner: ActionRunner }) {
  const initial = useMemo(() => {
    const map: Record<string, string | number | boolean> = {};
    for (const field of node.fields) {
      if (field.defaultValue !== undefined) map[field.name] = field.defaultValue;
      else if (field.type === "checkbox") map[field.name] = false;
      else if (field.type === "select") map[field.name] = field.options?.[0]?.value ?? "";
      else map[field.name] = "";
    }
    return map;
  }, [node.fields]);
  const [values, setValues] = useState<Record<string, string | number | boolean>>(initial);
  const baseId = useId();

  const update = (field: DeclarativeFormField, value: string | number | boolean) => {
    setValues(prev => ({ ...prev, [field.name]: value }));
  };

  return (
    <form
      className={css.form}
      onSubmit={event => {
        event.preventDefault();
        runner.submitForm(node.action, values);
      }}
    >
      {node.fields.map(field => {
        const id = `${baseId}-${field.name}`;
        if (field.type === "checkbox") {
          return (
            <label key={field.name} htmlFor={id} className={css.checkboxRow}>
              <input
                id={id}
                type="checkbox"
                checked={Boolean(values[field.name])}
                disabled={runner.busy}
                onChange={event => update(field, event.target.checked)}
              />
              <span>{field.label}</span>
            </label>
          );
        }
        return (
          <div key={field.name} className={css.field}>
            <label htmlFor={id} className={css.fieldLabel}>{field.label}</label>
            {field.type === "textarea" ? (
              <textarea
                id={id}
                className={css.textarea}
                value={String(values[field.name] ?? "")}
                placeholder={field.placeholder}
                required={field.required}
                disabled={runner.busy}
                onChange={event => update(field, event.target.value)}
              />
            ) : field.type === "select" ? (
              <select
                id={id}
                className={css.select}
                value={String(values[field.name] ?? "")}
                required={field.required}
                disabled={runner.busy}
                onChange={event => update(field, event.target.value)}
              >
                {(field.options ?? []).map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            ) : (
              <input
                id={id}
                className={css.input}
                type={field.type === "number" ? "number" : "text"}
                value={String(values[field.name] ?? "")}
                placeholder={field.placeholder}
                required={field.required}
                disabled={runner.busy}
                onChange={event => update(field, field.type === "number" ? (event.target.value === "" ? "" : Number(event.target.value)) : event.target.value)}
              />
            )}
            {field.description && <span className={css.fieldDesc}>{field.description}</span>}
          </div>
        );
      })}
      <div className={css.actions}>
        <Button type="submit" size="sm" variant={buttonVariant(node.submitVariant ?? "primary")} disabled={runner.busy}>
          {node.submitLabel}
        </Button>
      </div>
    </form>
  );
}

function DeclarativeTabs({ node, runner }: { node: Extract<DeclarativeUiNode, { type: "tabs" }>; runner: ActionRunner }) {
  const [active, setActive] = useState(node.defaultTab ?? node.tabs[0]?.id ?? "");
  const current = node.tabs.find(tab => tab.id === active) ?? node.tabs[0];
  return (
    <div className={`${css.stack} ${css.vertical} ${css.gapMd}`}>
      <div role="tablist" className={css.tabList}>
        {node.tabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={tab.id === current?.id}
            className={css.tabButton}
            onClick={() => setActive(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {current && (
        <div role="tabpanel" className={`${css.stack} ${css.vertical} ${css.gapMd}`}>
          {current.children.map((child, idx) => <DeclarativeNode key={idx} node={child} runner={runner} />)}
        </div>
      )}
    </div>
  );
}

function DeclarativeNode({ node, runner }: { node: DeclarativeUiNode; runner: ActionRunner }) {
  const gap = (g?: "sm" | "md" | "lg") => g === "sm" ? css.gapSm : g === "lg" ? css.gapLg : css.gapMd;
  switch (node.type) {
    case "stack": {
      const align = node.align === "center" ? css.alignCenter : node.align === "end" ? css.alignEnd : node.align === "stretch" ? css.alignStretch : css.alignStart;
      return (
        <div className={`${css.stack} ${node.direction === "horizontal" ? css.horizontal : css.vertical} ${gap(node.gap)} ${align} ${node.wrap ? css.wrap : ""}`}>
          {node.children.map((child, idx) => <DeclarativeNode key={idx} node={child} runner={runner} />)}
        </div>
      );
    }
    case "grid": {
      const cols = node.columns === 3 ? css.cols3 : node.columns === 2 ? css.cols2 : css.cols1;
      return (
        <div className={`${css.grid} ${cols} ${gap(node.gap)}`}>
          {node.children.map((child, idx) => <DeclarativeNode key={idx} node={child} runner={runner} />)}
        </div>
      );
    }
    case "card":
      return (
        <section className={css.card} data-tone={node.tone}>
          {(node.title || node.subtitle || node.actions?.length) && (
            <div className={css.cardHeader}>
              <div>
                {node.title && <h3 className={css.cardTitle}>{node.title}</h3>}
                {node.subtitle && <p className={css.cardSubtitle}>{node.subtitle}</p>}
              </div>
              {node.actions?.length ? (
                <div className={css.actions}>
                  {node.actions.map((action, idx) => <ActionButton key={idx} action={action} runner={runner} />)}
                </div>
              ) : null}
            </div>
          )}
          {node.children.map((child, idx) => <DeclarativeNode key={idx} node={child} runner={runner} />)}
        </section>
      );
    case "heading":
      if (node.level === 1) return <h1 className={css.heading1}>{node.text}</h1>;
      if (node.level === 3) return <h3 className={css.heading3}>{node.text}</h3>;
      return <h2 className={css.heading2}>{node.text}</h2>;
    case "text":
      return <p className={[css.text, node.muted ? css.muted : "", node.mono ? css.mono : "", toneClass(node.tone) ?? ""].filter(Boolean).join(" ")}>{node.text}</p>;
    case "markdown":
      return <div className={css.markdown}>{runner.renderMarkdown(node.content)}</div>;
    case "badge":
      return <span className={css.badge} data-tone={node.tone}>{node.text}</span>;
    case "kv":
      return (
        <dl className={css.kv}>
          {node.items.map((item, idx) => (
            <div key={idx} style={{ display: "contents" }}>
              <dt>{item.label}</dt>
              <dd className={[item.mono ? css.mono : "", toneClass(item.tone) ?? ""].filter(Boolean).join(" ") || undefined}>{item.value}</dd>
            </div>
          ))}
        </dl>
      );
    case "table":
      if (!node.rows.length) return <p className={`${css.text} ${css.muted}`}>{node.emptyText ?? (runner.locale === "zh" ? "暂无数据" : "No rows")}</p>;
      return (
        <div className={css.tableWrap}>
          <table className={css.table}>
            <thead><tr>{node.columns.map(col => <th key={col.key}>{col.label}</th>)}</tr></thead>
            <tbody>
              {node.rows.map((row, idx) => (
                <tr key={idx}>{node.columns.map(col => <td key={col.key}>{row[col.key] ?? ""}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "code":
      return <pre className={css.code} data-language={node.language}><code>{node.content}</code></pre>;
    case "image":
      return (
        <figure className={css.figure}>
          <img src={runner.resolveImage(node.src)} alt={node.alt ?? ""} />
          {node.caption && <figcaption>{node.caption}</figcaption>}
        </figure>
      );
    case "divider":
      return <hr className={css.divider} />;
    case "empty":
      return (
        <div className={css.empty}>
          <p className={css.emptyTitle}>{node.title}</p>
          {node.description && <p className={css.text}>{node.description}</p>}
          {node.action && <ActionButton action={node.action} runner={runner} />}
        </div>
      );
    case "actions":
      return (
        <div className={css.actions}>
          {node.items.map((action, idx) => <ActionButton key={idx} action={action} runner={runner} />)}
        </div>
      );
    case "form":
      return <DeclarativeForm node={node} runner={runner} />;
    case "tabs":
      return <DeclarativeTabs node={node} runner={runner} />;
  }
}

export interface HostedDeclarativeProps {
  card: HostedPluginCard;
  mount: {
    kind: "workspace" | "editor" | "tool";
    sessionId: string;
    contentId?: string;
    title?: string;
    locale: "zh" | "en";
    theme: "light" | "dark";
    visible?: boolean;
  };
  tool?: ToolViewProps;
  open(kind: string, id: string, title: string): void;
  sendMessage(text: string): Promise<void>;
  fillComposer?(text: string): void;
  renderMarkdown(text: string): ReactNode;
}

/**
 * Native host renderer for declarative hosted plugins (`frontend: { mode: "declarative" }`).
 * Invokes `ui.render` over the authenticated host action bridge and renders pure JSON UI primitives.
 */
export function HostedDeclarativeViewRenderer({ card, mount, tool, open, sendMessage, fillComposer, renderMarkdown }: HostedDeclarativeProps) {
  const [view, setView] = useState<HostedDeclarativeView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<Extract<DeclarativeAction, { kind: "invoke" }> | null>(null);
  const t = (zh: string, en: string) => mount.locale === "zh" ? zh : en;

  const renderInput = useMemo<HostedDeclarativeRenderInput>(() => ({
    mount: {
      kind: mount.kind,
      ...(mount.contentId ? { contentId: mount.contentId } : {}),
      ...(mount.title ? { title: mount.title } : {}),
      locale: mount.locale,
      theme: mount.theme,
    },
    ...(tool ? {
      tool: {
        call: { toolName: tool.call.toolName, toolCallId: tool.call.toolCallId, text: tool.call.text },
        ...(tool.result ? { result: { isError: tool.result.isError, text: tool.result.blocks.filter(b => b.kind === "text").map(b => b.text ?? "").join("\n") } } : {}),
        running: tool.running,
      },
    } : {}),
  }), [mount.kind, mount.contentId, mount.title, mount.locale, mount.theme, tool?.call.toolName, tool?.call.toolCallId, tool?.call.text, tool?.result, tool?.running]);

  const loadView = useCallback(async () => {
    if (card.generation === undefined) return;
    setLoading(true);
    setError("");
    try {
      const response = await hostedApi.action({
        sessionId: mount.sessionId,
        pluginId: card.pluginId,
        generation: card.generation,
        action: HOSTED_DECLARATIVE_RENDER_ACTION,
        input: renderInput,
      });
      if (!isHostedDeclarativeView(response)) {
        throw new Error(t("插件返回了无效的声明式视图描述。", "Plugin returned an invalid declarative view payload."));
      }
      setView(response);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [card.pluginId, card.generation, mount.sessionId, renderInput]);

  useEffect(() => { void loadView(); }, [loadView]);

  const invokeAction = useCallback(async (actionName: string, input?: unknown) => {
    if (card.generation === undefined) return;
    setBusy(true);
    setError("");
    try {
      const response = await hostedApi.action({
        sessionId: mount.sessionId,
        pluginId: card.pluginId,
        generation: card.generation,
        action: actionName,
        input: input ?? {},
      });
      if (isHostedDeclarativeView(response)) {
        setView(response);
      } else {
        await loadView();
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      showToast({ tone: "error", message });
      setError(message);
    } finally {
      setBusy(false);
    }
  }, [card.pluginId, card.generation, mount.sessionId, loadView]);

  const runAction = useCallback((action: DeclarativeAction) => {
    switch (action.kind) {
      case "invoke":
        if (action.confirm) { setPendingConfirm(action); return; }
        void invokeAction(action.action, action.input);
        return;
      case "openPanel":
        if (!card.contribution?.panels.includes(action.panelKind)) {
          showToast({ tone: "error", message: t("未声明的面板类型。", "Undeclared panel kind.") });
          return;
        }
        open(action.panelKind, action.contentId, action.title ?? card.name);
        return;
      case "sendMessage":
        void sendMessage(action.text).catch(cause => showToast({ tone: "error", message: String(cause) }));
        return;
      case "fillComposer":
        if (fillComposer) fillComposer(action.text);
        else showToast({ tone: "error", message: t("当前无法填入输入框。", "Composer is unavailable.") });
        return;
    }
  }, [card.contribution?.panels, card.name, fillComposer, invokeAction, open, sendMessage]);

  const runner: ActionRunner = {
    busy,
    run: runAction,
    submitForm: (actionName, values) => { void invokeAction(actionName, values); },
    resolveImage: src => src.startsWith("./dist/") && card.assetBase ? `${card.assetBase}${src.slice(2)}` : src,
    renderMarkdown,
    locale: mount.locale,
  };

  const inner = (
    <div className={`${css.root} ${mount.kind === "tool" ? css.toolRoot : ""}`} data-hosted-declarative={card.pluginId}>
      {error && (
        <div role="alert" className={css.errorBox}>
          <span>{error}</span>
          <div><Button size="sm" variant="outline" onClick={() => void loadView()}>{t("重试", "Retry")}</Button></div>
        </div>
      )}
      {loading && !view && !error && <div className={css.status} role="status">{t("正在加载视图…", "Loading view…")}</div>}
      {view && (
        <>
          {((view.title && mount.kind !== "tool") || view.subtitle || view.badge || view.headerActions?.length) && (
            <header className={css.header}>
              <div className={css.headerMain}>
                <div className={css.titleRow}>
                  {view.title && mount.kind !== "tool" && <h2 className={css.title}>{view.title}</h2>}
                  {view.badge && <span className={css.badge} data-tone={view.badge.tone}>{view.badge.text}</span>}
                </div>
                {view.subtitle && <p className={css.subtitle}>{view.subtitle}</p>}
              </div>
              {view.headerActions?.length ? (
                <div className={css.actions}>
                  {view.headerActions.map((action, idx) => <ActionButton key={idx} action={action} runner={runner} />)}
                </div>
              ) : null}
            </header>
          )}
          <div className={css.body}>
            {view.body.map((node, idx) => <DeclarativeNode key={idx} node={node} runner={runner} />)}
          </div>
          {view.footer && <p className={css.footer}>{view.footer}</p>}
        </>
      )}
      <Modal
        open={pendingConfirm !== null}
        onClose={() => setPendingConfirm(null)}
        title={pendingConfirm?.label ?? ""}
        closeLabel={t("关闭", "Close")}
        description={pendingConfirm?.confirm}
        footer={
          <>
            <Button variant="outline" onClick={() => setPendingConfirm(null)}>{t("取消", "Cancel")}</Button>
            <Button variant="primary" disabled={busy} onClick={() => {
              const target = pendingConfirm;
              setPendingConfirm(null);
              if (target) void invokeAction(target.action, target.input);
            }}>{t("确认", "Confirm")}</Button>
          </>
        }
      />
    </div>
  );

  return mount.kind === "tool" && tool ? (
    <HostedToolCard title={view?.title ?? card.name} tool={tool} locale={mount.locale}>
      {inner}
    </HostedToolCard>
  ) : inner;
}
