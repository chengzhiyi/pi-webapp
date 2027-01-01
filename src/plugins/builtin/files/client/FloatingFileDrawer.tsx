import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkbenchDrawerProps } from "#contracts/workbench.ts";
import { IconRefreshOutlineRegular, IconSearchOutlineRegular } from "#ui/shared/primitives/icons/index.tsx";
import { localize as t } from "#ui/locale/preference.ts";
import { FileTree } from "./FileTree.tsx";
import { FileSearchResults } from "./FileSearch.tsx";
import { statusIndex } from "./file-status.ts";
import { workspaceFilesApi } from "./workspace-files-api.ts";
import { workspaceTreeForSession } from "./WorkspaceFiles.tsx";
import css from "#ui/workbench/WorkspacePanel.module.css";

/**
 * Floating right-edge workspace directory drawer overlaid on plugin tabs so users can
 * jump between workspace files without shrinking or unmounting the active plugin canvas.
 */
export function FloatingFileDrawer({ session, open, selectedPath, onClose, openWorkspaceFile, matchingFileHandlers }: WorkbenchDrawerProps) {
  const state = workspaceTreeForSession(session.sessionId);
  const [expanded, setExpanded] = useState(() => new Set(state.expanded));
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState(state.status);
  const [search, setSearch] = useState<HTMLInputElement | null>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const statusRequest = useRef<AbortController | null>(null);

  const loadStatus = useCallback(() => {
    statusRequest.current?.abort();
    const controller = new AbortController();
    statusRequest.current = controller;
    void workspaceFilesApi.status(session.sessionId, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      const next = statusIndex(value);
      state.status = next;
      setStatus(next);
    }).catch(() => { /* Decoration only. */ });
  }, [session.sessionId, state]);

  // Sync shared expanded state & reveal active file's ancestors whenever the drawer opens.
  useEffect(() => {
    if (!open) return;
    const next = new Set(state.expanded);
    if (selectedPath) {
      const parts = selectedPath.split("/").slice(0, -1);
      for (let i = 0; i < parts.length; i++) next.add(parts.slice(0, i + 1).join("/"));
      state.expanded = next;
    }
    setExpanded(next);
    loadStatus();
    return () => statusRequest.current?.abort();
  }, [open, selectedPath, state, loadStatus]);

  // Close on Escape or pointerdown outside the drawer (and ignore clicks on the drawer toggle button itself).
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (drawerRef.current?.contains(target)) return;
      if (target.closest("[data-workbench-drawer-toggle]")) return;
      if (target.closest("[data-file-tree-context-menu]")) return;
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, onClose]);

  if (!open || !session.cwd) return null;

  const toggle = (directory: string) => setExpanded(previous => {
    const next = new Set(previous);
    if (next.has(directory)) next.delete(directory); else next.add(directory);
    state.expanded = next;
    return next;
  });

  const handleOpen = (file: string) => {
    const parts = file.split("/").slice(0, -1);
    if (parts.length) {
      const next = new Set(state.expanded);
      for (let i = 0; i < parts.length; i++) next.add(parts.slice(0, i + 1).join("/"));
      state.expanded = next;
      setExpanded(next);
    }
    openWorkspaceFile(file);
    onClose();
  };

  const handleOpenSource = (file: string) => {
    openWorkspaceFile(file, { forceSource: true });
    onClose();
  };

  const hasDefaultPlugin = (file: string) => matchingFileHandlers(file).some(handler => handler.mode === "default");

  const reloadAll = () => {
    setRevision(value => value + 1);
    loadStatus();
  };

  return <aside ref={drawerRef} className={css.floatingDrawer} data-floating-file-drawer="" aria-label={t("工作区文件目录", "Workspace file directory")}>
    <div className={css.toolbar}>
      <label className={css.search} title={session.cwd}>
        <IconSearchOutlineRegular />
        <input ref={setSearch} type="search" value={query} autoFocus
          placeholder={t("筛选，或输入 ? 在文件中搜索", "Filter, or type ? to search in files")}
          aria-label={t("筛选文件，或以 ? 开头在文件内容中搜索", "Filter files, or start with ? to search file contents")}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
            else if (event.key === "Enter" || event.key === "ArrowDown") {
              const first = event.currentTarget.closest("aside")?.querySelector<HTMLButtonElement>("button[data-search-result]");
              if (!first) return;
              event.preventDefault();
              if (event.key === "Enter") first.click(); else first.focus();
            }
          }} />
      </label>
      <button type="button" className={css.iconButton} aria-label={t("重新读取文件列表", "Reload files")} title={t("重新读取文件列表", "Reload files")} onClick={reloadAll}>
        <IconRefreshOutlineRegular />
      </button>
      <button type="button" className={css.iconButton} aria-label={t("收起目录", "Close directory")} title={t("收起目录", "Close directory")} onClick={onClose}>
        ×
      </button>
    </div>
    {query.trim()
      ? <div className={css.scroll}>
        <FileSearchResults key={revision} sessionId={session.sessionId} query={query} input={search} onOpen={handleOpen} />
      </div>
      : <div className={css.scroll}>
        <FileTree root="" label={t("工作区文件", "Workspace files")} sessionId={session.sessionId} levels={state.levels} revision={revision}
          expanded={expanded} selected={selectedPath} status={status}
          hasPluginHandler={hasDefaultPlugin} openSource={handleOpenSource}
          toggle={toggle} open={handleOpen} />
      </div>}
  </aside>;
}
