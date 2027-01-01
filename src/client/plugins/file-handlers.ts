import type { WorkbenchFileOpenOption, WorkbenchReturnBreadcrumb } from "#contracts/workbench.ts";
import type { LoadedPlugin } from "./plugin-manager.ts";

export const HOSTED_FILE_TAB_PREFIX = "file:" as const;
export const BUILTIN_SOURCE_HANDLER_ID = "builtin:files" as const;

export function hostedFileTabContentId(relativePath: string): string {
  return `${HOSTED_FILE_TAB_PREFIX}${relativePath}`;
}

export function parseHostedFileTabPath(contentId: string | undefined): string | null {
  if (typeof contentId !== "string" || !contentId.startsWith(HOSTED_FILE_TAB_PREFIX)) return null;
  const trimmed = contentId.slice(HOSTED_FILE_TAB_PREFIX.length).trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.startsWith("/") || /[\x00-\x1f]/.test(trimmed)) return null;
  const parts = trimmed.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

export function fileExtensionOf(path: string): string {
  const name = path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

export function fileHandlerPreferenceKey(path: string): string | null {
  const ext = fileExtensionOf(path);
  return ext ? `pi-web-file-handler:${ext}` : null;
}

export function readFileHandlerPreference(path: string, storage: Pick<Storage, "getItem"> | undefined = defaultStorage()): string | null {
  const key = fileHandlerPreferenceKey(path);
  if (!key || !storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeFileHandlerPreference(path: string, handlerId: string | null, storage: Pick<Storage, "setItem" | "removeItem"> | undefined = defaultStorage()): void {
  const key = fileHandlerPreferenceKey(path);
  if (!key || !storage) return;
  try {
    if (handlerId) storage.setItem(key, handlerId);
    else storage.removeItem(key);
  } catch {
    /* Storage can be disabled in private browsing contexts. */
  }
}

function defaultStorage(): Storage | undefined {
  return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : undefined;
}

/** Collect all enabled workbench plugin handlers matching `relativePath`'s extension. */
export function matchingFileHandlers(plugins: readonly LoadedPlugin[], relativePath: string): WorkbenchFileOpenOption[] {
  const ext = fileExtensionOf(relativePath);
  if (!ext) return [];
  const matches: WorkbenchFileOpenOption[] = [];
  for (const plugin of plugins) {
    const handlers = plugin.definition.workbench?.fileHandlers;
    if (!handlers?.length) continue;
    for (const handler of handlers) {
      if (!handler.extensions.includes(ext)) continue;
      matches.push({
        pluginId: plugin.id,
        kind: handler.kind,
        label: handler.label,
        mode: handler.mode,
        icon: handler.icon,
      });
      break;
    }
  }
  // Default handlers appear before optional handlers, preserving plugin order within each tier.
  matches.sort((a, b) => (a.mode === b.mode ? 0 : a.mode === "default" ? -1 : 1));
  return matches;
}

/**
 * Pick the automatic plugin handler for `relativePath`, or `null` to open with the built-in Files viewer.
 * Respects per-extension user preference when the preferred plugin is still installed & enabled;
 * if the user preferred a plugin that is now disabled/uninstalled, gracefully falls back to default/source.
 */
export function resolveDefaultFileHandler(
  plugins: readonly LoadedPlugin[],
  relativePath: string,
  storage?: Pick<Storage, "getItem">,
): WorkbenchFileOpenOption | null {
  const matches = matchingFileHandlers(plugins, relativePath);
  if (!matches.length) return null;
  const preferred = readFileHandlerPreference(relativePath, storage);
  if (preferred === BUILTIN_SOURCE_HANDLER_ID) return null;
  if (preferred) {
    const picked = matches.find(item => item.pluginId === preferred);
    if (picked) return picked;
  }
  return matches.find(item => item.mode === "default") ?? null;
}

/**
 * Resolve a plugin file handler honoring an explicit `pluginHint` (even for `"option"` extensions like `.md`)
 * and `openMode: "source"` escape hatch; falls back cleanly to default/built-in preview when uninstalled.
 */
export function resolveFileHandlerWithHint(
  plugins: readonly LoadedPlugin[],
  relativePath: string,
  options?: { pluginHint?: string; openMode?: "auto" | "local" | "remote-proxy" | "source"; storage?: Pick<Storage, "getItem"> },
): WorkbenchFileOpenOption | null {
  if (options?.openMode === "source") return null;
  const matches = matchingFileHandlers(plugins, relativePath);
  if (options?.pluginHint) {
    const hinted = matches.find(item => item.pluginId === options.pluginHint);
    if (hinted) return hinted;
  }
  return resolveDefaultFileHandler(plugins, relativePath, options?.storage);
}

/** Normalize a plugin-supplied `returnTo` breadcrumb, qualifying plugin-local panel kinds (`editor` -> `hosted:<id>:editor`). */
export function normalizeReturnBreadcrumb(
  raw: unknown,
  sourcePluginId: string,
): WorkbenchReturnBreadcrumb | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const rawKind = typeof v.kind === "string" ? v.kind.trim() : "";
  const contentId = typeof v.contentId === "string" ? v.contentId.trim() : "";
  const title = typeof v.title === "string" ? v.title.trim().slice(0, 160) : "";
  if (!rawKind || !contentId || !title) return null;
  const kind = rawKind.startsWith("hosted:") || rawKind === "files" || rawKind === "file-preview"
    ? rawKind
    : `hosted:${sourcePluginId}:${rawKind}`;
  const focusNodeId = typeof v.focusNodeId === "string" && v.focusNodeId.trim() ? v.focusNodeId.trim().slice(0, 128) : undefined;
  return {
    kind,
    contentId,
    title,
    ...(focusNodeId ? { focusNodeId } : {}),
    sourcePluginId,
  };
}
