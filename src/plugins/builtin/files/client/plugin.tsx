import { defineWebPlugin } from "@chengzhiyi/pi-web-protocol";
import type { WorkbenchPluginDefinition } from "../../../../contracts/workbench.ts";
import { FileTypeIcon } from "../../../../../web/src/ui/primitives/FileTypeIcon.tsx";
import { IconFolderCloseRegular } from "../../../../../web/src/ui/shared/primitives/icons/index.tsx";
import { metadata } from "../contract/manifest.ts";
import { WorkspaceFileTab, WorkspaceFiles, createWorkspaceTree } from "./WorkspaceFiles.tsx";
import type { WorkspaceFileListing } from "../contract/workspace-files.ts";

export default defineWebPlugin<WorkbenchPluginDefinition>({
  id: metadata.id, apiVersion: 1, activate() {},
  workbench: {
    apiVersion: 1,
    entry: { category: "workspace", label: metadata.name, panelTitle: { zh: "文件", en: "Files" }, description: { zh: "浏览和预览文件", en: "Browse and preview files" }, kind: "files", icon: IconFolderCloseRegular },
    panels: [
      { kind: "files", component: p => <WorkspaceFiles sessionId={p.session.sessionId} cwd={p.session.cwd} idle={p.session.idle} state={p.resource(createWorkspaceTree)} renderMarkdown={p.renderMarkdown} reportContext={p.reportContext} /> },
      { kind: "file-preview", title: (path, title) => <><FileTypeIcon path={path} size={16} /><span>{title}</span></>, component: p => <WorkspaceFileTab sessionId={p.session.sessionId} cwd={p.session.cwd} path={p.contentId} renderMarkdown={p.renderMarkdown}
        levels={p.resource(() => new Map<string, WorkspaceFileListing>())} open={path => p.open("file-preview", path, path.split("/").at(-1)!)} reportContext={p.reportContext} /> },
    ],
  },
});
