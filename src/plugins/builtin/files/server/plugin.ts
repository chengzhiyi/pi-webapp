import type { ServerPlugin } from "#server/plugins/registry/server-plugin.ts";
import { metadata } from "../contract/manifest.ts";
import { EDITOR_LIMITS, listWorkspaceFiles, previewWorkspaceFile, readWorkspaceImage, writeWorkspaceFile, WorkspaceFileError } from "./workspace-files.ts";
import { searchWorkspaceFiles, workspaceFileStatus } from "./workspace-search.ts";
import { opaqueError } from "#contracts/telemetry.ts";
import { localFileActionRoute } from "#contracts/local-file-actions.ts";
import { handleNativeFileRequest } from "./native-file-request.ts";

export const filesPlugin: ServerPlugin = {
  metadata,
  routes: ["/api/workspace/files/list", "/api/workspace/files/preview", "/api/workspace/files/raw", "/api/workspace/files/write", "/api/workspace/files/status", "/api/workspace/files/search", localFileActionRoute],
  nonBlockingRoutes: ["/api/workspace/files/list", "/api/workspace/files/preview", "/api/workspace/files/raw", "/api/workspace/files/status", "/api/workspace/files/search"],
  async handle(context) {
    const { path, body, snapshot, sessionMeta, json, res } = context;
    if (path === localFileActionRoute) return handleNativeFileRequest(context);
    const meta = sessionMeta ?? snapshot;
    const session = meta();
    if (body.sessionId !== session.sessionId) { json(409, { error: "会话已切换" }); return; }
    const operation = path.slice(path.lastIndexOf("/") + 1);
    const pathless = operation === "status" || operation === "search";
    if (!pathless && (typeof body.path !== "string" || body.path.length > 4096)) { json(400, { error: "工作区文件路径无效" }); return; }
    const filePath = body.path as string;
    const switched = () => { const current = meta(); return current.sessionId !== session.sessionId || current.cwd !== session.cwd; };
    try {
      if (operation === "raw") {
        const image = await readWorkspaceImage(session.cwd, filePath);
        if (switched()) { json(409, { error: "会话已切换" }); return; }
        res.writeHead(200, { "Content-Type": image.mimeType, "Content-Length": image.bytes.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(image.bytes);
        return;
      }
      // A write never lands in a workspace the user has since switched away from.
      if (operation === "write" && switched()) { json(409, { error: "会话已切换" }); return; }
      const value = operation === "list" ? await listWorkspaceFiles(session.cwd, filePath)
        : operation === "write" ? await writeWorkspaceFile(session.cwd, filePath, body.text, body.version)
        : operation === "status" ? await workspaceFileStatus(session.cwd)
        : operation === "search" ? await searchWorkspaceFiles(session.cwd, body.query, body.mode)
        : await previewWorkspaceFile(session.cwd, filePath, EDITOR_LIMITS);
      if (operation !== "write" && switched()) { json(409, { error: "会话已切换" }); return; }
      json(200, value);
    } catch (error) {
      if (error instanceof WorkspaceFileError) json(error.status, { error: error.message, errorCode: "validation_error", ...(error.reason ? { reason: error.reason } : {}) });
      else throw opaqueError(error, operation === "write" ? "工作区文件保存失败" : "工作区文件读取失败");
    }
  },
};
