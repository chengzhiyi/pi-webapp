import { defineWebPlugin } from "@chengzhiyi/pi-web-protocol";
import type { WorkbenchPluginDefinition } from "#contracts/workbench.ts";
import { FileTypeIcon } from "#ui/primitives/FileTypeIcon.tsx";
import { IconFolderCloseRegular } from "#ui/shared/primitives/icons/index.tsx";
import { workspacePreviewPath } from "#ui/workspace-path.ts";
import { metadata } from "../contract/manifest.ts";
import { FloatingFileDrawer } from "./FloatingFileDrawer.tsx";
import { WorkspaceFileTab, WorkspaceFiles, workspaceTreeForSession } from "./WorkspaceFiles.tsx";
import type { WorkspaceFileListing } from "../contract/workspace-files.ts";

export default defineWebPlugin<WorkbenchPluginDefinition>({
  id: metadata.id, apiVersion: 1, activate() {},
  workbench: {
    apiVersion: 1,
    entry: {
      category: "workspace",
      label: metadata.name,
      panelTitle: { zh: "文件", en: "Files" },
      description: { zh: "浏览和预览文件", en: "Browse and preview files" },
      kind: "files",
      command: {
        name: "files",
        aliases: ["explorer"],
        acceptsArgs: true,
        hint: { zh: "输入工作区文件路径直接预览（可选）", en: "Workspace file path to preview (optional)" },
      },
      icon: IconFolderCloseRegular,
    },
    drawer: {
      suppressForKind: "files",
      label: { zh: "文件目录", en: "Workspace files" },
      icon: IconFolderCloseRegular,
      component: FloatingFileDrawer,
    },
    onCommand(args, host) {
      const target = args.trim();
      if (target && host.cwd) {
        const relative = workspacePreviewPath(host.cwd, target);
        if (relative) {
          if (host.openWorkspaceFile) host.openWorkspaceFile(relative);
          else host.open("file-preview", relative, relative.split("/").at(-1) ?? relative);
          return;
        }
      }
      host.open("files", "workspace", host.locale === "zh" ? "文件" : "Files");
    },
    panels: [
      { kind: "files", component: p => <WorkspaceFiles sessionId={p.session.sessionId} cwd={p.session.cwd} idle={p.session.idle} state={workspaceTreeForSession(p.session.sessionId)} renderMarkdown={p.renderMarkdown} reportContext={p.reportContext} openWorkspaceFile={p.openWorkspaceFile} matchingFileHandlers={p.matchingFileHandlers} /> },
      { kind: "file-preview", title: (path, title) => <><FileTypeIcon path={path} size={16} /><span>{title}</span></>, component: p => <WorkspaceFileTab sessionId={p.session.sessionId} cwd={p.session.cwd} path={p.contentId} renderMarkdown={p.renderMarkdown}
        levels={p.resource(() => new Map<string, WorkspaceFileListing>())} open={path => { if (p.openWorkspaceFile) p.openWorkspaceFile(path); else p.open("file-preview", path, path.split("/").at(-1)!); }} reportContext={p.reportContext} openWorkspaceFile={p.openWorkspaceFile} matchingFileHandlers={p.matchingFileHandlers} /> },
    ],
  },
});
