import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SessionTreeNavigateRequest, SessionTreeView } from "../../../../src/contracts/bridge-contract.ts";
import { showToast } from "../primitives/index.ts";
import { localize as t } from "../locale/preference.ts";
import {
  TREE_FILTER_MODES,
  findNearestVisibleId,
  flattenSessionTree,
  type FlatTreeRow,
  type TreeFilterMode,
} from "./session-tree-model.ts";
import css from "./PiSessionTree.module.css";

type PaletteStep = "tree" | "label" | "summary" | "customPrompt";

interface SummaryChoice {
  id: "none" | "auto" | "custom";
  title: string;
  desc: string;
}

function kindLabel(kind: string): string {
  const map: Record<string, [string, string]> = {
    user: ["用户", "User"],
    assistant: ["助手", "Assistant"],
    tool: ["工具", "Tool"],
    system: ["系统", "System"],
    custom: ["自定义", "Custom"],
    compaction: ["压缩", "Compaction"],
    branch_summary: ["分支摘要", "Branch summary"],
  };
  const entry = map[kind];
  return entry ? t(entry[0], entry[1]) : kind;
}

// Lightweight de-markdown for the preview so raw ** / ` / links / table pipes stay readable.
function plainPreview(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, "")
    .replace(/^\s*\|(.*)\|\s*$/gm, (_m, row: string) => row.split("|").map((c) => c.trim()).join("  ·  "))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function filterLabel(mode: string): string {
  const map: Record<string, [string, string]> = {
    default: ["默认", "default"],
    "no-tools": ["隐藏工具", "no-tools"],
    "user-only": ["仅用户", "user-only"],
    "labeled-only": ["仅标签", "labeled-only"],
    all: ["全部", "all"],
  };
  const entry = map[mode];
  return entry ? t(entry[0], entry[1]) : mode;
}

function formatLabelTime(iso: string | undefined): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  const hh = String(parsed.getHours()).padStart(2, "0");
  const mm = String(parsed.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export interface PiSessionTreeProps {
  open: boolean;
  loading: boolean;
  error: string;
  tree: SessionTreeView | null;
  initialSelectedId?: string | null;
  onClose: () => void;
  onNavigate: (request: SessionTreeNavigateRequest) => void;
  onSetLabel: (entryId: string, label: string | undefined) => Promise<void>;
  /** Renders the selected entry's text as Markdown in the docked preview; plain text when omitted. */
  renderMarkdown?: (text: string) => ReactNode;
}

const PREVIEW_PREF_KEY = "pi.sessionTree.preview";

function readPreviewPref(): boolean {
  try { return window.localStorage.getItem(PREVIEW_PREF_KEY) !== "off"; } catch { return true; }
}

function PreviewIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2 9h12" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4.5 11.2h5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

export function PiSessionTree({
  open,
  loading,
  error,
  tree,
  initialSelectedId,
  onClose,
  onNavigate,
  onSetLabel,
  renderMarkdown,
}: PiSessionTreeProps) {
  const [step, setStep] = useState<PaletteStep>("tree");
  const [filterMode, setFilterMode] = useState<TreeFilterMode>("default");
  const [searchQuery, setSearchQuery] = useState("");
  const [showLabelTime, setShowLabelTime] = useState(false);
  const [peekOpen, setPeekOpenState] = useState(readPreviewPref);
  const setPeekOpen = useCallback((update: boolean | ((current: boolean) => boolean)) => {
    setPeekOpenState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      try { window.localStorage.setItem(PREVIEW_PREF_KEY, next ? "on" : "off"); } catch { /* preference is best-effort */ }
      return next;
    });
  }, []);
  const previewRef = useRef<HTMLDivElement>(null);
  const [foldedIds, setFoldedIds] = useState<ReadonlySet<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingTargetId, setPendingTargetId] = useState<string | null>(null);
  const [summaryIndex, setSummaryIndex] = useState(0);
  const [labelDraft, setLabelDraft] = useState("");
  const [labelSaving, setLabelSaving] = useState(false);
  const [customPrompt, setCustomPrompt] = useState("");

  const searchRef = useRef<HTMLInputElement>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const customRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Not memoized: labels must follow the current locale.
  const summaryChoices: SummaryChoice[] = [
    { id: "none", title: t("不生成摘要", "No summary"), desc: t("直接切换，不生成分支摘要", "Switch immediately without summarizing") },
    { id: "auto", title: t("生成摘要", "Summarize"), desc: t("总结离开的分支并挂载到目标节点", "Summarize the abandoned branch onto the target") },
    { id: "custom", title: t("自定义摘要指令", "Summarize with custom prompt"), desc: t("输入自定义摘要指令后再切换", "Summarize with custom instructions") },
  ];

  // Reset transient state whenever the palette opens.
  useEffect(() => {
    if (!open) return;
    setStep("tree");
    setSearchQuery("");
    setPendingTargetId(null);
    setSummaryIndex(0);
    setCustomPrompt("");
    setSelectedId(initialSelectedId ?? null);
  }, [open, initialSelectedId]);

  // Focus appropriate input whenever step changes.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      if (step === "tree") searchRef.current?.focus();
      else if (step === "label") { labelRef.current?.focus(); labelRef.current?.select(); }
      else if (step === "customPrompt") customRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, step]);

  const rows = useMemo(
    () => tree ? flattenSessionTree(tree.roots, tree.currentLeafId, { filterMode, searchQuery, foldedIds }) : [],
    [tree, filterMode, searchQuery, foldedIds],
  );

  // Keep cursor on the same node or nearest visible ancestor across filters/reloads.
  const activeSelectedId = useMemo(() => {
    if (!tree || rows.length === 0) return null;
    const candidate = selectedId ?? initialSelectedId ?? tree.currentLeafId;
    return findNearestVisibleId(tree.roots, candidate, rows);
  }, [tree, rows, selectedId, initialSelectedId]);

  const selectedIndex = useMemo(
    () => activeSelectedId ? rows.findIndex((row) => row.node.id === activeSelectedId) : -1,
    [rows, activeSelectedId],
  );
  const selectedRow: FlatTreeRow | null = selectedIndex >= 0 ? rows[selectedIndex] ?? null : null;

  useEffect(() => {
    if (!open || step !== "tree" || !activeSelectedId) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-tree-row="${CSS.escape(activeSelectedId)}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, step, activeSelectedId]);

  // A new selection starts reading from the top of the preview.
  useEffect(() => {
    if (previewRef.current) previewRef.current.scrollTop = 0;
  }, [activeSelectedId]);

  const toggleFold = useCallback((id: string) => {
    setFoldedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const cycleFilter = useCallback((delta: number) => {
    setFilterMode((current) => {
      const idx = TREE_FILTER_MODES.indexOf(current);
      const next = TREE_FILTER_MODES[(idx + delta + TREE_FILTER_MODES.length) % TREE_FILTER_MODES.length]!;
      showToast({ key: "tree-filter", message: t(`过滤模式：${filterLabel(next)}`, `Filter: ${next}`) });
      return next;
    });
  }, []);

  const copySelected = useCallback(() => {
    const text = selectedRow?.node.fullText ?? selectedRow?.node.text;
    if (!text) {
      showToast({ key: "tree-copy", message: t("选中节点没有可复制的文本", "Selected entry has no text to copy") });
      return;
    }
    void navigator.clipboard?.writeText(text).then(
      () => showToast({ key: "tree-copy", message: t("已复制选中节点文本", "Copied selected entry") }),
      () => showToast({ key: "tree-copy", message: t("复制失败", "Could not copy to clipboard") }),
    );
  }, [selectedRow]);

  const beginLabelEdit = useCallback(() => {
    if (!selectedRow) return;
    setLabelDraft(selectedRow.node.label ?? "");
    setStep("label");
  }, [selectedRow]);

  const commitLabel = useCallback(async () => {
    if (!selectedRow || labelSaving) return;
    const next = labelDraft.trim() || undefined;
    setLabelSaving(true);
    try {
      await onSetLabel(selectedRow.node.id, next);
      setStep("tree");
      showToast({ key: "tree-label", message: next ? t(`已保存标签 [${next}]`, `Saved label [${next}]`) : t("已清除标签", "Label cleared") });
    } catch (cause) {
      showToast({ key: "tree-label", message: cause instanceof Error ? cause.message : t("保存标签失败", "Could not save label") });
    } finally {
      setLabelSaving(false);
    }
  }, [selectedRow, labelDraft, labelSaving, onSetLabel]);

  const beginNavigate = useCallback((row: FlatTreeRow | null) => {
    if (!row || !tree) return;
    if (row.isLeaf) {
      onClose();
      showToast({ key: "tree-nav", message: t("已经在当前节点", "Already at this point") });
      return;
    }
    if (!tree.canNavigate) {
      showToast({ key: "tree-nav", message: tree.canNavigateReason || t("当前会话暂不支持分支导航", "Tree navigation is unavailable for this session") });
      return;
    }
    setPendingTargetId(row.node.id);
    setSummaryIndex(0);
    setStep("summary");
  }, [tree, onClose]);

  const confirmSummary = useCallback((index: number) => {
    const choice = summaryChoices[index];
    if (!choice || !pendingTargetId) return;
    if (choice.id === "custom") {
      setCustomPrompt("");
      setStep("customPrompt");
      return;
    }
    onNavigate({ targetId: pendingTargetId, summarize: choice.id === "auto" });
  }, [summaryChoices, pendingTargetId, onNavigate]);

  const submitCustomSummary = useCallback(() => {
    if (!pendingTargetId) return;
    const trimmed = customPrompt.trim();
    onNavigate({
      targetId: pendingTargetId,
      summarize: true,
      ...(trimmed ? { customInstructions: trimmed } : {}),
    });
  }, [pendingTargetId, customPrompt, onNavigate]);

  const moveSelection = useCallback((delta: number) => {
    if (rows.length === 0) return;
    const current = Math.max(selectedIndex, 0);
    const next = Math.max(0, Math.min(rows.length - 1, current + delta));
    setSelectedId(rows[next]!.node.id);
  }, [rows, selectedIndex]);

  const jumpSiblingBranch = useCallback((direction: 1 | -1) => {
    const branchIndices = rows.flatMap((row, idx) => row.showConnector ? [idx] : []);
    if (branchIndices.length === 0) return;
    const current = Math.max(selectedIndex, 0);
    const target = direction > 0
      ? branchIndices.find((idx) => idx > current) ?? branchIndices[0]
      : [...branchIndices].reverse().find((idx) => idx < current) ?? branchIndices.at(-1);
    if (target !== undefined) setSelectedId(rows[target]!.node.id);
  }, [rows, selectedIndex]);

  // Terminal-style keyboard navigation inside the palette.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;

      if (step === "label") {
        if (event.key === "Escape") { event.preventDefault(); setStep("tree"); }
        else if (event.key === "Enter") { event.preventDefault(); void commitLabel(); }
        return;
      }

      if (step === "summary") {
        if (event.key === "Escape") { event.preventDefault(); setStep("tree"); }
        else if (event.key === "ArrowDown") { event.preventDefault(); setSummaryIndex((i) => (i + 1) % summaryChoices.length); }
        else if (event.key === "ArrowUp") { event.preventDefault(); setSummaryIndex((i) => (i - 1 + summaryChoices.length) % summaryChoices.length); }
        else if (event.key === "Enter") { event.preventDefault(); confirmSummary(summaryIndex); }
        return;
      }

      if (step === "customPrompt") {
        if (event.key === "Escape") { event.preventDefault(); setStep("summary"); }
        else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submitCustomSummary(); }
        return;
      }

      // Step: tree
      const inSearch = document.activeElement === searchRef.current;
      const searchEmpty = searchQuery.length === 0;

      if (event.key === "Escape") {
        event.preventDefault();
        if (searchQuery) setSearchQuery("");
        else onClose();
        return;
      }
      if (event.key === "ArrowDown") { event.preventDefault(); moveSelection(1); return; }
      if (event.key === "ArrowUp") { event.preventDefault(); moveSelection(-1); return; }
      if (event.key === "PageDown") { event.preventDefault(); moveSelection(10); return; }
      if (event.key === "PageUp") { event.preventDefault(); moveSelection(-10); return; }
      if (event.key === "Enter") { event.preventDefault(); beginNavigate(selectedRow); return; }

      if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        event.preventDefault();
        jumpSiblingBranch(event.key === "ArrowRight" ? 1 : -1);
        return;
      }
      if (!inSearch || searchEmpty) {
        if (event.key === "ArrowLeft" && selectedRow?.hasChildren && !selectedRow.folded) {
          event.preventDefault(); toggleFold(selectedRow.node.id); return;
        }
        if (event.key === "ArrowRight" && selectedRow?.folded) {
          event.preventDefault(); toggleFold(selectedRow.node.id); return;
        }
        if (event.key === " ") {
          event.preventDefault(); setPeekOpen((v) => !v); return;
        }
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === "x") { event.preventDefault(); copySelected(); return; }
        if (key === "o") { event.preventDefault(); cycleFilter(event.shiftKey ? -1 : 1); return; }
        const directFilter: Record<string, TreeFilterMode> = {
          d: "default", t: "no-tools", u: "user-only", l: "labeled-only", a: "all",
        };
        if (directFilter[key]) {
          event.preventDefault();
          const target = directFilter[key]!;
          setFilterMode((current) => {
            const next = current === target ? "default" : target;
            showToast({ key: "tree-filter", message: t(`过滤模式：${filterLabel(next)}`, `Filter: ${next}`) });
            return next;
          });
          return;
        }
      }
      if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && (!inSearch || searchEmpty)) {
        if (event.key === "L") { event.preventDefault(); beginLabelEdit(); return; }
        if (event.key === "T") { event.preventDefault(); setShowLabelTime((v) => !v); return; }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    open, step, searchQuery, selectedRow, summaryIndex, summaryChoices.length,
    onClose, moveSelection, beginNavigate, jumpSiblingBranch, toggleFold,
    copySelected, cycleFilter, beginLabelEdit, commitLabel, confirmSummary, submitCustomSummary,
  ]);

  if (!open) return null;

  const targetRow = pendingTargetId ? rows.find((row) => row.node.id === pendingTargetId) ?? null : null;

  const renderPrefix = (row: FlatTreeRow) => {
    if (row.indent <= 0) return null;
    const gutterMap = new Map(row.gutters.map((g) => [g.position, g.show]));
    const connectorCol = row.showConnector ? Math.max(0, row.indent - 1) : -1;
    const parts = [];
    for (let col = 0; col < row.indent; col++) {
      if (col === connectorCol) {
        const elbow = row.isLast ? "└" : "├";
        if (row.hasChildren) {
          const box = row.folded ? "⊞" : "⊟";
          parts.push(
            <button
              key={`c-${col}`}
              type="button"
              className={css.foldButton}
              title={row.folded ? t("展开分支", "Expand branch") : t("折叠分支", "Collapse branch")}
              onClick={(event) => { event.stopPropagation(); toggleFold(row.node.id); }}
            >
              {`${elbow}${box} `}
            </button>,
          );
        } else {
          parts.push(<span key={`c-${col}`}>{`${elbow}─ `}</span>);
        }
      } else if (gutterMap.get(col)) {
        parts.push(<span key={`g-${col}`}>{"│  "}</span>);
      } else {
        parts.push(<span key={`s-${col}`}>{"   "}</span>);
      }
    }
    return <span className={css.prefix}>{parts}</span>;
  };

  const renderRole = (row: FlatTreeRow) => {
    const { node } = row;
    if (node.kind === "user") return <span className={`${css.rolePrefix} ${css.roleUser}`}>{t("用户：", "user:")}</span>;
    if (node.kind === "assistant") {
      return <span className={`${css.rolePrefix} ${node.isError ? css.roleError : css.roleAssistant}`}>{t("助手：", "assistant:")}</span>;
    }
    if (node.kind === "branch_summary") return <span className={`${css.rolePrefix} ${css.roleSummary}`}>{t("[分支摘要]：", "[branch summary]:")}</span>;
    if (node.kind === "compaction") return <span className={`${css.rolePrefix} ${css.roleCompaction}`}>{t("[压缩]：", "[compaction]:")}</span>;
    if (node.kind === "tool") {
      return <span className={`${css.rolePrefix} ${node.isError ? css.roleError : css.roleTool}`}>[{node.toolName || "tool"}]:</span>;
    }
    if (node.kind === "custom") return <span className={`${css.rolePrefix} ${css.roleTool}`}>{t("[自定义]：", "[custom]:")}</span>;
    return <span className={`${css.rolePrefix} ${css.roleSystem}`}>{t("[系统]", "[system]")}</span>;
  };

  return (
    <div className={css.overlay} data-session-tree-overlay="">
      <div className={css.mask} onClick={onClose} aria-hidden="true" />
      <div className={`${css.palette} ${step === "tree" && peekOpen ? css.paletteSplit : ""}`} role="dialog" aria-modal="true" aria-label={t("会话树", "Session Tree")}>
        <div className={css.accentRule} />

        <div className={css.header}>
          <div className={css.titleBar}>
            <div className={css.titleGroup}>
              <h2 className={css.title}>{t("会话树", "Session Tree")}</h2>
              {filterMode !== "default" && <span className={css.filterBadge}>[{filterLabel(filterMode)}]</span>}
              {step === "label" && <span className={css.stepBadge}>· {t("编辑标签", "Edit label")}</span>}
              {step === "summary" && <span className={css.stepBadge}>· {t("是否生成分支摘要？", "Summarize branch?")}</span>}
              {step === "customPrompt" && <span className={css.stepBadge}>· {t("自定义摘要指令", "Custom summarization instructions")}</span>}
            </div>
            <button type="button" className={css.escButton} onClick={onClose} title={t("关闭 (Esc)", "Close (Esc)")}>Esc</button>
          </div>

          {step === "tree" && (
            <>
              <div className={css.helpRow}>
                <span>{t("↑/↓ 移动", "↑/↓ move")}</span>
                <span className={css.helpSep}>·</span>
                <button type="button" className={css.helpAction} onClick={() => selectedRow?.hasChildren && toggleFold(selectedRow.node.id)}>{t("←/→ 折叠", "←/→ fold")}</button>
                <span className={css.helpSep}>·</span>
                <button type="button" className={css.helpAction} onClick={() => jumpSiblingBranch(1)}>{t("alt+←/→ 切换分支", "alt+←/→ branch")}</button>
                <span className={css.helpSep}>·</span>
                <button type="button" className={css.helpAction} onClick={copySelected}>{t("ctrl+x 复制", "ctrl+x copy")}</button>
                <span className={css.helpSep}>·</span>
                <button type="button" className={css.helpAction} onClick={beginLabelEdit}>{t("shift+l 标签", "shift+l label")}</button>
                <span className={css.helpSep}>·</span>
                <button type="button" className={css.helpAction} onClick={() => setShowLabelTime((v) => !v)}>{t("shift+t 时间", "shift+t time")}</button>
                <span className={css.helpSep}>·</span>
                <button type="button" className={css.helpAction} onClick={() => cycleFilter(1)}>{t("ctrl+o 过滤", "ctrl+o filter")}</button>
                <span className={css.helpSep}>·</span>
                <button type="button" className={css.helpAction} onClick={() => setPeekOpen((v) => !v)}>{t("空格 预览", "space preview")}</button>
              </div>
              <div className={css.searchRow}>
                <span className={css.searchPrompt}>{t("搜索：", "Search:")}</span>
                <input
                  ref={searchRef}
                  type="text"
                  className={css.searchInput}
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder={t("直接输入关键词过滤节点或标签…", "Filter entries or labels…")}
                  aria-label={t("搜索会话树", "Search session tree")}
                  autoComplete="off"
                  spellCheck={false}
                />
                {searchQuery && (
                  <button type="button" className={css.clearBtn} onClick={() => { setSearchQuery(""); searchRef.current?.focus(); }}>
                    {t("清除", "Clear")}
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        <div className={css.accentRule} />

        {tree && !tree.canNavigate && step === "tree" && (
          <div className={css.readonlyNotice}>
            {tree.canNavigateReason || t("当前会话暂不支持在网页端直接导航分支（仍可浏览、搜索与编辑标签）。", "Branch navigation is unavailable in this mode (browsing, searching, and labeling still work).")}
          </div>
        )}

        {step === "tree" && (
          <>
            <div ref={listRef} className={css.body} role="listbox" aria-label={t("会话树节点", "Session tree entries")}>
              {loading && !tree && <div className={css.empty}>{t("正在读取会话树…", "Loading session tree…")}</div>}
              {!loading && error && <div className={css.empty}>{error}</div>}
              {!loading && !error && tree && rows.length === 0 && (
                <div className={css.empty}>
                  {tree.roots.length === 0 ? t("当前会话暂无记录", "No entries in session") : t("没有匹配的节点", "No matching entries")}
                </div>
              )}
              {rows.map((row) => {
                const isSelected = row.node.id === activeSelectedId;
                const muted = row.node.kind === "system" || row.node.kind === "tool";
                const timeSuffix = showLabelTime && row.node.labelTimestamp ? ` @${formatLabelTime(row.node.labelTimestamp)}` : "";
                return (
                  <div
                    key={row.node.id}
                    data-tree-row={row.node.id}
                    role="option"
                    tabIndex={-1}
                    aria-selected={isSelected}
                    className={`${css.row} ${isSelected ? css.rowSelected : ""}`}
                    onClick={() => setSelectedId(row.node.id)}
                    onDoubleClick={() => { setSelectedId(row.node.id); beginNavigate(row); }}
                    onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); beginNavigate(row); } }}
                  >
                    <span className={`${css.cursor} ${isSelected ? "" : css.cursorHidden}`} aria-hidden="true">›</span>
                    {renderPrefix(row)}
                    <span className={`${css.activeDot} ${row.isActivePath ? "" : css.dotHidden}`} title={row.isLeaf ? t("当前位置", "Current leaf") : t("当前激活路径", "Active branch")} aria-hidden="true">•</span>
                    {row.node.label && <span className={css.labelTag}>[{row.node.label}{timeSuffix}]</span>}
                    {renderRole(row)}
                    {row.node.kind !== "system" && (
                      <span className={`${css.rowText} ${muted ? css.rowTextMuted : ""}`}>{row.node.text}</span>
                    )}
                    {row.node.kind === "system" && row.node.text !== "[system]" && (
                      <span className={`${css.rowText} ${css.rowTextMuted}`}>{row.node.text}</span>
                    )}
                    {row.folded && row.hiddenCount > 0 && <span className={css.foldedCount}>(+{row.hiddenCount})</span>}
                  </div>
                );
              })}
            </div>

            {peekOpen && (
              <section className={css.peekBox} aria-label={t("节点预览", "Entry preview")}>
                <div className={css.peekHead}>
                  {selectedRow ? (
                    <span className={css.peekMeta}>
                      <span className={css.peekRole}>{kindLabel(selectedRow.node.kind)}</span>
                      {formatLabelTime(selectedRow.node.timestamp) && <span>{formatLabelTime(selectedRow.node.timestamp)}</span>}
                      {selectedRow.node.label && <span className={css.labelTag}>[{selectedRow.node.label}]</span>}
                      {selectedRow.isLeaf && <span className={css.peekLeaf}>{t("当前位置", "Current leaf")}</span>}
                    </span>
                  ) : <span className={css.peekMeta}>{t("预览", "Preview")}</span>}
                  <span className={css.peekActions}>
                    {selectedRow && <span className={css.peekId}>#{selectedRow.node.id.slice(0, 8)}</span>}
                    <button type="button" className={css.peekIconBtn} disabled={!selectedRow} onClick={copySelected}>{t("复制", "Copy")}</button>
                  </span>
                </div>
                <div ref={previewRef} className={css.peekScroll}>
                  {selectedRow ? (
                    <div className={css.peekContent}>
                      {renderMarkdown
                        ? renderMarkdown(selectedRow.node.fullText ?? selectedRow.node.text)
                        : <div className={css.peekPlain}>{plainPreview(selectedRow.node.fullText ?? selectedRow.node.text)}</div>}
                    </div>
                  ) : (
                    <div className={css.peekEmpty}>{t("选择一个节点查看完整内容", "Select an entry to see its full content")}</div>
                  )}
                </div>
              </section>
            )}

            <div className={css.footer}>
              <div className={css.footerLeft}>
                <span>{rows.length > 0 ? `(${selectedIndex + 1}/${rows.length})` : "(0/0)"}</span>
                <span className={css.footerHint}>{t("Enter 切换到所选节点 · 双击同样可切换", "Enter to switch to selected entry · or double-click")}</span>
              </div>
              <div className={css.footerRight}>
                <button
                  type="button"
                  className={`${css.toggleBtn} ${peekOpen ? css.toggleBtnOn : ""}`}
                  aria-pressed={peekOpen}
                  title={peekOpen ? t("隐藏预览 (Space)", "Hide preview (Space)") : t("显示预览 (Space)", "Show preview (Space)")}
                  onClick={() => setPeekOpen((v) => !v)}
                >
                  <PreviewIcon />
                  <span>{t("预览", "Preview")}</span>
                </button>
                <button
                  type="button"
                  className={css.primaryBtn}
                  disabled={!selectedRow || selectedRow.isLeaf || !tree?.canNavigate}
                  onClick={() => beginNavigate(selectedRow)}
                >
                  {selectedRow?.isLeaf
                    ? t("当前位置", "Current leaf")
                    : selectedRow?.node.kind === "user"
                      ? t("回溯并编辑", "Rewind & edit")
                      : t("切换到此", "Switch here")}
                </button>
              </div>
            </div>
          </>
        )}

        {step === "label" && selectedRow && (
          <div className={css.subStep}>
            <div className={css.subMeta}>
              {t(`编辑节点 ${selectedRow.node.id} 的书签标签：`, `Edit label for entry ${selectedRow.node.id}:`)} {selectedRow.node.text.slice(0, 80)}
            </div>
            <div className={css.labelInputWrap}>
              <span className={css.searchPrompt}>{t("标签：", "Label:")}</span>
              <input
                ref={labelRef}
                type="text"
                className={css.labelInput}
                value={labelDraft}
                maxLength={200}
                onChange={(event) => setLabelDraft(event.target.value)}
                placeholder={t("输入标签名称，留空保存可移除标签", "Enter label text, or leave empty to clear")}
              />
            </div>
            <div className={css.subFooter}>
              <span>{t("Enter 保存 · Esc 返回会话树", "Enter to save · Esc to cancel")}</span>
              <div className={css.subActions}>
                <button type="button" className={css.ghostBtn} onClick={() => setStep("tree")}>{t("取消", "Cancel")}</button>
                <button type="button" className={css.primaryBtn} disabled={labelSaving} onClick={() => { void commitLabel(); }}>
                  {labelSaving ? t("保存中…", "Saving…") : t("保存", "Save")}
                </button>
              </div>
            </div>
          </div>
        )}

        {step === "summary" && (
          <div className={css.subStep}>
            <div className={css.subMeta}>
              {targetRow?.node.kind === "user"
                ? t(
                    `将回溯到消息「${targetRow.node.text.slice(0, 48)}」之前并把原文回填到输入框；离开当前分支前是否生成摘要？`,
                    `Rewinding before "${targetRow.node.text.slice(0, 48)}" and restoring its text to the editor. Summarize the abandoned branch?`,
                  )
                : t(
                    `即将切换到节点 ${pendingTargetId ?? ""}；离开当前分支前是否生成摘要？`,
                    `Switching to entry ${pendingTargetId ?? ""}. Summarize the abandoned branch?`,
                  )}
            </div>
            <div className={css.choiceList} role="listbox" aria-label={t("分支摘要选项", "Branch summary options")}>
              {summaryChoices.map((choice, index) => {
                const active = index === summaryIndex;
                return (
                  <button
                    key={choice.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`${css.choiceRow} ${active ? css.rowSelected : ""}`}
                    onMouseEnter={() => setSummaryIndex(index)}
                    onClick={() => confirmSummary(index)}
                  >
                    <span className={`${css.cursor} ${active ? "" : css.cursorHidden}`} aria-hidden="true">›</span>
                    <span className={css.choiceTitle}>{choice.title}</span>
                    <span className={css.choiceDesc}>{choice.desc}</span>
                  </button>
                );
              })}
            </div>
            <div className={css.subFooter}>
              <span>{t("↑/↓ 选择 · Enter 确认 · Esc 返回树", "↑/↓ move · Enter confirm · Esc back")}</span>
              <button type="button" className={css.ghostBtn} onClick={() => setStep("tree")}>{t("返回会话树", "Back to tree")}</button>
            </div>
          </div>
        )}

        {step === "customPrompt" && (
          <div className={css.subStep}>
            <div className={css.subMeta}>
              {t("自定义分支摘要指令（可选）：", "Custom summarization instructions:")}
            </div>
            <textarea
              ref={customRef}
              className={css.customTextarea}
              value={customPrompt}
              maxLength={8192}
              onChange={(event) => setCustomPrompt(event.target.value)}
              placeholder={t("例如：只保留关键技术决策、文件修改和踩坑结论…", "e.g., Focus on architectural decisions and file changes…")}
            />
            <div className={css.subFooter}>
              <span>{t("⌘/Ctrl+Enter 提交 · Esc 返回选项", "⌘/Ctrl+Enter to submit · Esc to go back")}</span>
              <div className={css.subActions}>
                <button type="button" className={css.ghostBtn} onClick={() => setStep("summary")}>{t("返回", "Back")}</button>
                <button type="button" className={css.primaryBtn} onClick={submitCustomSummary}>
                  {t("生成摘要并切换", "Summarize & switch")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
