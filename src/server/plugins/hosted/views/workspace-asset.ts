import { isAbsolute, win32 } from "node:path";
import type { WorkspaceFileRule } from "../catalog/plugin-policies.ts";
import { HostedPluginError } from "../runtime/errors.ts";

/** Strict inert CSP for streamed workspace binary/text files so direct navigation can never execute scripts. */
export const HOSTED_WORKSPACE_ASSET_CSP = "default-src 'none'; sandbox";

/** Executable or active document formats must never be served from workspace streaming, even if listed in a rule. */
const BLOCKED_WORKSPACE_EXTENSIONS = new Set([
  ".html", ".htm", ".xhtml", ".svg", ".svgz", ".js", ".mjs", ".cjs", ".xml", ".xsl", ".mhtml",
]);

const WORKSPACE_ASSET_MIME: Readonly<Record<string, string>> = {
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".hdr": "application/octet-stream",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".vtt": "text/vtt; charset=utf-8",
  ".srt": "text/plain; charset=utf-8",
  ".ass": "text/plain; charset=utf-8",
  ".pi3d": "application/json",
  ".pisheet": "application/json",
  ".excalidraw": "application/json",
  ".pidoc": "application/json",
  ".canvas": "application/json",
  ".json": "application/json",
  ".csv": "text/csv; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".markdown": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".fig": "application/octet-stream",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pdf": "application/pdf",
};

export interface ParsedWorkspaceAssetRoute {
  pluginId: string;
  assetToken: string;
  sessionId: string;
  rawRelativeSegments: string[];
}

export type ByteRangeResult =
  | { ok: true; start: number; end: number }
  | { ok: false };

export function workspaceAssetMime(rule: WorkspaceFileRule): string {
  const ext = rule.extension.toLowerCase();
  if (BLOCKED_WORKSPACE_EXTENSIONS.has(ext)) {
    throw new HostedPluginError("invalid_path", "Workspace file type cannot be served over HTTP", { status: 403 });
  }
  return WORKSPACE_ASSET_MIME[ext] ?? (rule.binary ? "application/octet-stream" : "text/plain; charset=utf-8");
}

export function isHostedWorkspaceAssetPath(rawPath: string): boolean {
  const parts = rawPath.split("/");
  return parts.length >= 5 && parts[0] === "" && parts[1] === "hosted-plugins" && parts[4] === "workspace";
}

export function parseWorkspaceAssetRoute(rawPath: string): ParsedWorkspaceAssetRoute | null {
  const parts = rawPath.split("/");
  if (parts.length < 7 || parts[0] !== "" || parts[1] !== "hosted-plugins" || parts[4] !== "workspace") return null;
  const assetToken = parts[3]!;
  if (!/^[A-Za-z0-9_-]{32}$/.test(assetToken)) return null;
  let pluginId: string;
  let sessionId: string;
  try {
    pluginId = decodeURIComponent(parts[2]!);
    sessionId = decodeURIComponent(parts[5]!);
  } catch {
    return null;
  }
  if (!pluginId || pluginId.length > 214 || !sessionId || sessionId.length > 200 || /[\0/\\]/.test(sessionId)) {
    return null;
  }
  return { pluginId, assetToken, sessionId, rawRelativeSegments: parts.slice(6) };
}

export interface ParsedWorkspacePosterPath {
  sha256: string;
  ext: "webp" | "png";
}

/** Recognizes host-served lightweight proxy posters at `.posters/<64-hex>.<webp|png>`. */
export function parseWorkspacePosterPath(rawSegments: readonly string[]): ParsedWorkspacePosterPath | null {
  if (rawSegments.length !== 2 || rawSegments[0] !== ".posters") return null;
  const match = /^([a-f0-9]{64})\.(webp|png)$/.exec(rawSegments[1] ?? "");
  if (!match) return null;
  return { sha256: match[1]!, ext: match[2] as "webp" | "png" };
}

export function decodeWorkspaceAssetSegments(rawSegments: readonly string[]): string {
  if (!rawSegments.length || rawSegments.length > 64) {
    throw new HostedPluginError("invalid_path", "Invalid workspace asset path", { status: 400 });
  }
  const decoded: string[] = [];
  for (const raw of rawSegments) {
    if (!raw) throw new HostedPluginError("invalid_path", "Invalid workspace asset path", { status: 400 });
    if (/%(?:2f|5c|00)/i.test(raw)) {
      throw new HostedPluginError("invalid_path", "Encoded path separators are forbidden", { status: 400 });
    }
    let seg: string;
    try { seg = decodeURIComponent(raw); }
    catch { throw new HostedPluginError("invalid_path", "Malformed workspace asset path encoding", { status: 400 }); }
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      throw new HostedPluginError("invalid_path", "Workspace asset path traversal is forbidden", { status: 400 });
    }
    if (seg.startsWith(".")) {
      throw new HostedPluginError("invalid_path", "Hidden workspace files are not accessible", { status: 403 });
    }
    decoded.push(seg);
  }
  const relativePath = decoded.join("/");
  if (relativePath.length > 4096 || isAbsolute(relativePath) || win32.isAbsolute(relativePath)) {
    throw new HostedPluginError("invalid_path", "Use a workspace-relative asset path", { status: 400 });
  }
  return relativePath;
}

export function parseByteRange(header: string, size: number): ByteRangeResult {
  if (size <= 0) return { ok: false };
  const trimmed = header.trim();
  const unit = /^bytes=(.+)$/i.exec(trimmed);
  if (!unit) return { ok: false };
  const spec = unit[1]!.trim();
  if (!spec || spec.includes(",")) return { ok: false };
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { ok: false };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { ok: false };
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    return { ok: true, start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { ok: false };
  if (!rawEnd) return { ok: true, start, end: size - 1 };
  const parsedEnd = Number(rawEnd);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return { ok: false };
  return { ok: true, start, end: Math.min(parsedEnd, size - 1) };
}
