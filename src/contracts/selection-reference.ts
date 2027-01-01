/**
 * Plugin-agnostic selection, source-version, and edit-boundary reference contract.
 *
 * Host code owns only workspace path jailing, version/digest verification, session
 * binding, capability enforcement, read-only display metadata, and opaque jump-back
 * dispatch. Domain-specific fields stay inside `locator` and are never parsed by the host.
 *
 * References convey advisory user intent only (`advisoryOnly: true`) and grant zero
 * write permission. Execution callers must still validate version, scope, and permissions.
 */

export const SELECTION_REF_SCHEMA_VERSION = 1 as const;
/** Capability string a hosted plugin must declare (alongside `panels`) to attach selection references. */
export const SELECTION_REF_CAPABILITY = "selection.references" as const;

export const MAX_SELECTION_REFS = 8;
export const MAX_SELECTION_LOCATOR_BYTES = 4_096;
export const MAX_SELECTION_LOCATOR_DEPTH = 8;
export const MAX_SELECTION_PRESERVE_ITEMS = 16;
export const MAX_SELECTION_PRESERVE_LENGTH = 160;
export const MAX_SELECTION_SUMMARY_LENGTH = 240;
export const MAX_SELECTION_SCOPE_LENGTH = 240;
export const MAX_SELECTION_VERSION_LENGTH = 128;
export const MAX_SELECTION_ID_LENGTH = 160;
export const MAX_SELECTION_LABEL_LENGTH = 160;
export const MAX_SELECTION_PATH_LENGTH = 4_096;

export type OpaqueSelectionLocatorValue =
  | string
  | number
  | boolean
  | null
  | OpaqueSelectionLocatorValue[]
  | { [key: string]: OpaqueSelectionLocatorValue };

/** Non-empty plain JSON object owned by the plugin; the host never inspects its domain keys. */
export type OpaqueSelectionLocator = { [key: string]: OpaqueSelectionLocatorValue };

export interface SelectionReferenceInput {
  /** Workspace-relative POSIX path to the source resource inside the current workspace. */
  workspacePath: string;
  /** Opaque plugin-supplied version identifier (e.g. "v1", revision, or hash). */
  resourceVersion: string;
  /** Plugin-defined identifier for the selected sub-object or range. */
  selectionId: string;
  /** Opaque non-empty JSON object owned by the plugin for restoring this exact selection. */
  locator: OpaqueSelectionLocator;
  /** Short human-readable description shown in the composer and transcript. */
  summary: string;
  /** Advisory items the user wants preserved untouched. Grants zero write permission. */
  preserve?: readonly string[];
  /** Optional advisory summary of the intended edit boundary. Grants zero write permission. */
  editScope?: string;
  /** Optional source panel kind belonging to the calling plugin. */
  panelKind?: string;
  /** Optional source tab contentId. */
  contentId?: string;
  /** Optional human-readable resource label (defaults to basename of workspacePath). */
  resourceLabel?: string;
}

export interface NormalizedSelectionReferenceInput {
  workspacePath: string;
  resourceVersion: string;
  selectionId: string;
  locator: OpaqueSelectionLocator;
  summary: string;
  preserve: string[];
  editScope?: string;
  panelKind?: string;
  contentId?: string;
  resourceLabel: string;
}

/** Host-verified, session-bound selection/version/edit-boundary reference. */
export interface SelectionReference {
  schemaVersion: typeof SELECTION_REF_SCHEMA_VERSION;
  id: string;
  pluginId: string;
  pluginName?: string;
  sessionId: string;
  panelKind: string;
  contentId: string;
  workspacePath: string;
  resourceLabel: string;
  resourceVersion: string;
  resourceDigest: string;
  selectionId: string;
  locator: OpaqueSelectionLocator;
  summary: string;
  preserve: string[];
  editScope?: string;
  /** Explicit invariant: advisory user intent only; grants zero write permission. */
  advisoryOnly: true;
  /** Server-minted HMAC seal binding authoritative fields to this host and session. */
  hostSeal?: string;
}

export type SelectionReferenceErrorCode =
  | "invalid_selection"
  | "path_outside_workspace"
  | "resource_deleted"
  | "version_changed"
  | "session_mismatch"
  | "forged_reference"
  | "plugin_unavailable"
  | "plugin_unauthorized"
  | "plugin_impersonation"
  | "unsupported"
  | "restore_failed";

/** Payload dispatched from host to owning plugin iframe via `restoreSelection` RPC. */
export interface SelectionRestoreRequest {
  refId: string;
  workspacePath: string;
  resourceVersion: string;
  resourceDigest: string;
  selectionId: string;
  locator: OpaqueSelectionLocator;
  summary: string;
  preserve: readonly string[];
  editScope?: string;
}

export interface SelectionRestoreResult {
  ok: boolean;
  code?: SelectionReferenceErrorCode;
  message?: string;
}

export interface SelectionRefVerifyResult {
  ok: boolean;
  code?: SelectionReferenceErrorCode;
  message?: string;
  currentDigest?: string;
}

export interface AttachSelectionRefOptions {
  /** Optional starter text appended without overwriting existing user draft text. */
  draftText?: string;
}

export interface FillComposerOptions {
  /** Optional structured selection reference attached alongside the draft text. */
  selectionRef?: SelectionReferenceInput;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_RESTORE_CODES = new Set<SelectionReferenceErrorCode>([
  "invalid_selection",
  "path_outside_workspace",
  "resource_deleted",
  "version_changed",
  "session_mismatch",
  "forged_reference",
  "plugin_unavailable",
  "plugin_unauthorized",
  "plugin_impersonation",
  "unsupported",
  "restore_failed",
]);

export type ValidationOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; code: SelectionReferenceErrorCode; message: string };

/**
 * Validate and normalize a workspace-relative POSIX path syntactically.
 * The server additionally performs canonical `realpath` symlink containment checks.
 */
export function normalizeWorkspaceRelativePath(raw: unknown): ValidationOutcome<string> {
  if (typeof raw !== "string") {
    return { ok: false, code: "path_outside_workspace", message: "Workspace path must be a non-empty string" };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SELECTION_PATH_LENGTH) {
    return { ok: false, code: "path_outside_workspace", message: "Workspace path is empty or too long" };
  }
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    return { ok: false, code: "path_outside_workspace", message: "Workspace path contains forbidden separators" };
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    return { ok: false, code: "path_outside_workspace", message: "Workspace path must stay relative to the current workspace" };
  }
  const segments = trimmed.split("/");
  const normalized: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      return { ok: false, code: "path_outside_workspace", message: "Workspace path cannot traverse outside the workspace" };
    }
    if (segment === ".git") {
      return { ok: false, code: "path_outside_workspace", message: "Git metadata paths cannot be referenced" };
    }
    normalized.push(segment);
  }
  if (!normalized.length) {
    return { ok: false, code: "path_outside_workspace", message: "Workspace path must point to a file inside the workspace" };
  }
  return { ok: true, value: normalized.join("/") };
}

function cloneJsonValue(value: unknown, depth: number): ValidationOutcome<OpaqueSelectionLocatorValue> {
  if (depth > MAX_SELECTION_LOCATOR_DEPTH) {
    return { ok: false, code: "invalid_selection", message: "Selection locator exceeds maximum nesting depth" };
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { ok: false, code: "invalid_selection", message: "Selection locator contains non-finite numbers" };
    }
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    const out: OpaqueSelectionLocatorValue[] = [];
    for (const item of value) {
      const checked = cloneJsonValue(item, depth + 1);
      if (!checked.ok) return checked;
      out.push(checked.value);
    }
    return { ok: true, value: out };
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) {
      return { ok: false, code: "invalid_selection", message: "Selection locator must contain plain JSON objects only" };
    }
    const out: Record<string, OpaqueSelectionLocatorValue> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return { ok: false, code: "invalid_selection", message: "Selection locator contains forbidden property keys" };
      }
      const checked = cloneJsonValue((value as Record<string, unknown>)[key], depth + 1);
      if (!checked.ok) return checked;
      out[key] = checked.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false, code: "invalid_selection", message: "Selection locator must be JSON-serializable" };
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Validate an opaque plugin locator: non-empty plain JSON object within depth and byte budgets. */
export function validateOpaqueLocator(raw: unknown): ValidationOutcome<OpaqueSelectionLocator> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "invalid_selection", message: "Selection locator must be a non-empty JSON object" };
  }
  const cloned = cloneJsonValue(raw, 0);
  if (!cloned.ok) return cloned;
  if (!cloned.value || typeof cloned.value !== "object" || Array.isArray(cloned.value)) {
    return { ok: false, code: "invalid_selection", message: "Selection locator must be a non-empty JSON object" };
  }
  const keys = Object.keys(cloned.value);
  if (keys.length === 0) {
    return { ok: false, code: "invalid_selection", message: "Selection locator cannot be empty" };
  }
  const serialized = JSON.stringify(cloned.value);
  if (!serialized || utf8ByteLength(serialized) > MAX_SELECTION_LOCATOR_BYTES) {
    return { ok: false, code: "invalid_selection", message: `Selection locator exceeds ${MAX_SELECTION_LOCATOR_BYTES} bytes` };
  }
  return { ok: true, value: cloned.value };
}

function hasForbiddenControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true;
  }
  return false;
}

function boundedText(raw: unknown, max: number, label: string): ValidationOutcome<string> {
  if (typeof raw !== "string") {
    return { ok: false, code: "invalid_selection", message: `${label} must be a non-empty string` };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > max) {
    return { ok: false, code: "invalid_selection", message: `${label} must be 1–${max} characters` };
  }
  if (hasForbiddenControlChar(trimmed)) {
    return { ok: false, code: "invalid_selection", message: `${label} contains invalid control characters` };
  }
  return { ok: true, value: trimmed };
}

function normalizePreserve(raw: unknown): ValidationOutcome<string[]> {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw) || raw.length > MAX_SELECTION_PRESERVE_ITEMS) {
    return { ok: false, code: "invalid_selection", message: `Preserve hints must be an array of at most ${MAX_SELECTION_PRESERVE_ITEMS} items` };
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const item = boundedText(entry, MAX_SELECTION_PRESERVE_LENGTH, "Preserve hint");
    if (!item.ok) return item;
    if (!seen.has(item.value)) {
      seen.add(item.value);
      out.push(item.value);
    }
  }
  return { ok: true, value: out };
}

export function sanitizeSelectionReferenceInput(raw: unknown): ValidationOutcome<NormalizedSelectionReferenceInput> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "invalid_selection", message: "Selection reference payload must be an object" };
  }
  const value = raw as Record<string, unknown>;
  const workspacePath = normalizeWorkspaceRelativePath(value.workspacePath);
  if (!workspacePath.ok) return workspacePath;
  const resourceVersion = boundedText(value.resourceVersion, MAX_SELECTION_VERSION_LENGTH, "Resource version");
  if (!resourceVersion.ok) return resourceVersion;
  const selectionId = boundedText(value.selectionId, MAX_SELECTION_ID_LENGTH, "Selection ID");
  if (!selectionId.ok) return selectionId;
  const summary = boundedText(value.summary, MAX_SELECTION_SUMMARY_LENGTH, "Selection summary");
  if (!summary.ok) return summary;
  const locator = validateOpaqueLocator(value.locator);
  if (!locator.ok) return locator;
  const preserve = normalizePreserve(value.preserve);
  if (!preserve.ok) return preserve;

  let editScope: string | undefined;
  if (value.editScope !== undefined && value.editScope !== "") {
    const checked = boundedText(value.editScope, MAX_SELECTION_SCOPE_LENGTH, "Edit scope");
    if (!checked.ok) return checked;
    editScope = checked.value;
  }

  let panelKind: string | undefined;
  if (value.panelKind !== undefined) {
    const checked = boundedText(value.panelKind, 280, "Panel kind");
    if (!checked.ok) return checked;
    panelKind = checked.value;
  }

  let contentId: string | undefined;
  if (value.contentId !== undefined) {
    const checked = boundedText(value.contentId, 512, "Content ID");
    if (!checked.ok) return checked;
    contentId = checked.value;
  }

  let resourceLabel = workspacePath.value.split("/").at(-1) ?? workspacePath.value;
  if (value.resourceLabel !== undefined && value.resourceLabel !== "") {
    const checked = boundedText(value.resourceLabel, MAX_SELECTION_LABEL_LENGTH, "Resource label");
    if (!checked.ok) return checked;
    resourceLabel = checked.value;
  }

  return {
    ok: true,
    value: {
      workspacePath: workspacePath.value,
      resourceVersion: resourceVersion.value,
      selectionId: selectionId.value,
      locator: locator.value,
      summary: summary.value,
      preserve: preserve.value,
      ...(editScope ? { editScope } : {}),
      ...(panelKind ? { panelKind } : {}),
      ...(contentId ? { contentId } : {}),
      resourceLabel,
    },
  };
}

/** Validate a full host-issued `SelectionReference` wire object (does not check cryptographic seal). */
export function parseSelectionReference(raw: unknown): ValidationOutcome<SelectionReference> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "invalid_selection", message: "Selection reference must be an object" };
  }
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== SELECTION_REF_SCHEMA_VERSION) {
    return { ok: false, code: "invalid_selection", message: "Unsupported selection reference schema version" };
  }
  if (value.advisoryOnly !== true) {
    return { ok: false, code: "invalid_selection", message: "Selection reference must be advisory-only" };
  }
  const id = boundedText(value.id, 128, "Reference ID");
  if (!id.ok) return id;
  const pluginId = boundedText(value.pluginId, 214, "Plugin ID");
  if (!pluginId.ok) return pluginId;
  const sessionId = boundedText(value.sessionId, 200, "Session ID");
  if (!sessionId.ok) return sessionId;
  const panelKind = boundedText(value.panelKind, 280, "Panel kind");
  if (!panelKind.ok) return panelKind;
  const contentId = boundedText(value.contentId, 512, "Content ID");
  if (!contentId.ok) return contentId;
  const resourceDigest = boundedText(value.resourceDigest, 256, "Resource digest");
  if (!resourceDigest.ok) return resourceDigest;
  const base = sanitizeSelectionReferenceInput(value);
  if (!base.ok) return base;

  let pluginName: string | undefined;
  if (value.pluginName !== undefined) {
    const checked = boundedText(value.pluginName, 120, "Plugin name");
    if (!checked.ok) return checked;
    pluginName = checked.value;
  }

  let hostSeal: string | undefined;
  if (value.hostSeal !== undefined) {
    if (typeof value.hostSeal !== "string" || !/^[a-f0-9]{64}$/.test(value.hostSeal)) {
      return { ok: false, code: "forged_reference", message: "Malformed host attestation seal" };
    }
    hostSeal = value.hostSeal;
  }

  return {
    ok: true,
    value: {
      schemaVersion: SELECTION_REF_SCHEMA_VERSION,
      id: id.value,
      pluginId: pluginId.value,
      ...(pluginName ? { pluginName } : {}),
      sessionId: sessionId.value,
      panelKind: panelKind.value,
      contentId: contentId.value,
      workspacePath: base.value.workspacePath,
      resourceLabel: base.value.resourceLabel,
      resourceVersion: base.value.resourceVersion,
      resourceDigest: resourceDigest.value,
      selectionId: base.value.selectionId,
      locator: base.value.locator,
      summary: base.value.summary,
      preserve: base.value.preserve,
      ...(base.value.editScope ? { editScope: base.value.editScope } : {}),
      advisoryOnly: true,
      ...(hostSeal ? { hostSeal } : {}),
    },
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

/** Deterministic canonical payload signed by the host server's HMAC seal. */
export function canonicalSelectionRefPayload(ref: Omit<SelectionReference, "hostSeal">): string {
  return stableStringify({
    schemaVersion: ref.schemaVersion,
    id: ref.id,
    pluginId: ref.pluginId,
    pluginName: ref.pluginName,
    sessionId: ref.sessionId,
    panelKind: ref.panelKind,
    contentId: ref.contentId,
    workspacePath: ref.workspacePath,
    resourceLabel: ref.resourceLabel,
    resourceVersion: ref.resourceVersion,
    resourceDigest: ref.resourceDigest,
    selectionId: ref.selectionId,
    locator: ref.locator,
    summary: ref.summary,
    preserve: ref.preserve,
    editScope: ref.editScope,
    advisoryOnly: ref.advisoryOnly,
  });
}

export function selectionRefDedupeKey(ref: Pick<SelectionReference, "pluginId" | "workspacePath" | "selectionId">): string {
  return `${ref.pluginId}\u0000${ref.workspacePath}\u0000${ref.selectionId}`;
}

export function parseSelectionRestoreResult(raw: unknown): SelectionRestoreResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "restore_failed", message: "Plugin returned an invalid restore result" };
  }
  const value = raw as Record<string, unknown>;
  if (value.ok === true) return { ok: true };
  const code = typeof value.code === "string" && VALID_RESTORE_CODES.has(value.code as SelectionReferenceErrorCode)
    ? (value.code as SelectionReferenceErrorCode)
    : "restore_failed";
  const message = typeof value.message === "string" && value.message.trim()
    ? value.message.trim().slice(0, 300)
    : undefined;
  return { ok: false, code, ...(message ? { message } : {}) };
}

export function localizeSelectionRefError(
  code: SelectionReferenceErrorCode | undefined,
  fallbackMessage: string | undefined,
  locale: "zh" | "en",
): string {
  const zh = locale === "zh";
  switch (code) {
    case "version_changed":
      return zh
        ? "源资源版本已变化，无法将旧选区静默重定位到新内容，请重新选择。"
        : "Source resource version changed. Refusing to silently relocate the old selection onto new content.";
    case "resource_deleted":
      return zh
        ? "源资源已被删除或不可访问，无法恢复该选区。"
        : "Source resource was deleted or is no longer available; cannot restore this selection.";
    case "plugin_unavailable":
      return zh
        ? "所属插件当前不可用或已停用，无法恢复该选区。"
        : "The owning plugin is currently unavailable or disabled; cannot restore this selection.";
    case "plugin_unauthorized":
      return zh
        ? "该插件未获得选区引用权限，操作已被拒绝。"
        : "This plugin is not authorized for selection references.";
    case "plugin_impersonation":
      return zh
        ? "插件身份校验失败，禁止伪造其他插件的选区引用。"
        : "Plugin identity mismatch: impersonating another plugin is forbidden.";
    case "path_outside_workspace":
      return zh
        ? "选区路径位于当前工作区之外，已被安全策略拒绝。"
        : "Selection path lies outside the current workspace and was rejected.";
    case "session_mismatch":
      return zh
        ? "该选区引用属于其他会话，已拒绝跨会话使用或恢复。"
        : "This selection reference belongs to another session and was rejected.";
    case "forged_reference":
      return zh
        ? "选区引用校验未通过（签名无效或内容被篡改），已被拒绝。"
        : "Selection reference verification failed (invalid or tampered attestation) and was rejected.";
    case "invalid_selection":
      return fallbackMessage || (zh
        ? "选区定位对象无效或已不存在，无法恢复。"
        : "Selection locator or target sub-object is invalid and cannot be restored.");
    case "unsupported":
      return zh
        ? "所属插件当前版本不支持选区回跳恢复。"
        : "The owning plugin does not support restoring selections.";
    default:
      return fallbackMessage || (zh ? "恢复选区失败。" : "Failed to restore selection.");
  }
}
