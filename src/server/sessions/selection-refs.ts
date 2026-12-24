import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  SELECTION_REF_SCHEMA_VERSION,
  canonicalSelectionRefPayload,
  normalizeWorkspaceRelativePath,
  parseSelectionReference,
  sanitizeSelectionReferenceInput,
  type SelectionRefVerifyResult,
  type SelectionReference,
  type SelectionReferenceErrorCode,
} from "#contracts/selection-reference.ts";

const FULL_HASH_MAX_BYTES = 64 * 1024 * 1024;
const SAMPLE_SLICE_BYTES = 1024 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;

export interface SelectionRefPluginPolicy {
  available: boolean;
  authorized: boolean;
  name?: string;
  panels?: readonly string[];
}

export interface SelectionRefSessionScope {
  sessionId: string;
  cwd: string;
}

export class SelectionRefError extends Error {
  readonly code: SelectionReferenceErrorCode;
  readonly status: number;
  readonly currentDigest?: string;
  constructor(code: SelectionReferenceErrorCode, message: string, status = 400, currentDigest?: string) {
    super(message);
    this.name = "SelectionRefError";
    this.code = code;
    this.status = status;
    this.currentDigest = currentDigest;
  }
}

export function selectionRefErrorStatus(code: SelectionReferenceErrorCode): number {
  switch (code) {
    case "path_outside_workspace":
    case "forged_reference":
    case "plugin_unauthorized":
    case "plugin_impersonation":
      return 403;
    case "resource_deleted":
      return 404;
    case "session_mismatch":
    case "version_changed":
    case "plugin_unavailable":
      return 409;
    default:
      return 400;
  }
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve a workspace-relative path strictly inside `cwd`, rejecting path traversal
 * and escaping symlinks, and compute an exact content fingerprint for the regular file.
 */
export async function resolveWorkspaceFileDigest(cwd: string, rawPath: string): Promise<{ normalizedPath: string; digest: string }> {
  const pathCheck = normalizeWorkspaceRelativePath(rawPath);
  if (!pathCheck.ok) {
    throw new SelectionRefError("path_outside_workspace", pathCheck.message, 403);
  }
  if (!cwd) {
    throw new SelectionRefError("path_outside_workspace", "Active session has no workspace directory", 403);
  }
  let root: string;
  try {
    root = await realpath(cwd);
  } catch {
    throw new SelectionRefError("path_outside_workspace", "Workspace directory is unavailable", 403);
  }
  const normalizedPath = pathCheck.value;
  const target = resolve(root, normalizedPath);
  if (!inside(root, target)) {
    throw new SelectionRefError("path_outside_workspace", "Workspace path escapes current workspace root", 403);
  }
  // Check every path segment for symlinks escaping the workspace before reading.
  let cursor = root;
  for (const part of normalizedPath.split("/")) {
    cursor = join(cursor, part);
    let entryInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      entryInfo = await lstat(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new SelectionRefError("resource_deleted", "Source resource does not exist in workspace", 404);
      }
      if (code === "EACCES" || code === "EPERM") {
        throw new SelectionRefError("path_outside_workspace", "Source resource is not accessible", 403);
      }
      throw error;
    }
    if (entryInfo.isSymbolicLink()) {
      let resolvedLink: string;
      try {
        resolvedLink = await realpath(cursor);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          throw new SelectionRefError("resource_deleted", "Source resource link target is missing", 404);
        }
        throw error;
      }
      if (!inside(root, resolvedLink)) {
        throw new SelectionRefError("path_outside_workspace", "Symbolic link escapes current workspace root", 403);
      }
    }
  }
  let canonical: string;
  try {
    canonical = await realpath(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new SelectionRefError("resource_deleted", "Source resource does not exist in workspace", 404);
    }
    throw error;
  }
  if (!inside(root, canonical)) {
    throw new SelectionRefError("path_outside_workspace", "Canonical resource path escapes current workspace root", 403);
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(canonical, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new SelectionRefError("resource_deleted", "Source resource does not exist in workspace", 404);
    }
    if (code === "ELOOP" || code === "EACCES" || code === "EPERM") {
      throw new SelectionRefError("path_outside_workspace", "Source resource cannot be opened safely", 403);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new SelectionRefError("resource_deleted", "Source resource must be a regular file", 404);
    }
    const hash = createHash("sha256");
    if (info.size <= FULL_HASH_MAX_BYTES) {
      const buffer = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, info.size)));
      let offset = 0;
      while (offset < info.size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset);
        if (!bytesRead) break;
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      return { normalizedPath, digest: `sha256:${hash.digest("hex")}` };
    }
    const head = Buffer.allocUnsafe(SAMPLE_SLICE_BYTES);
    const tail = Buffer.allocUnsafe(SAMPLE_SLICE_BYTES);
    const headRead = (await handle.read(head, 0, SAMPLE_SLICE_BYTES, 0)).bytesRead;
    const tailOffset = Math.max(0, info.size - SAMPLE_SLICE_BYTES);
    const tailRead = (await handle.read(tail, 0, SAMPLE_SLICE_BYTES, tailOffset)).bytesRead;
    hash.update(head.subarray(0, headRead));
    hash.update(tail.subarray(0, tailRead));
    return { normalizedPath, digest: `sha256-sampled:${info.size}:${Math.trunc(info.mtimeMs)}:${hash.digest("hex")}` };
  } finally {
    await handle.close().catch(() => {});
  }
}

function canonicalHostedPanelKind(
  pluginId: string,
  requestedPanelKind: string | undefined,
  panels: readonly string[] | undefined,
): string {
  const declared = panels ?? [];
  if (!declared.length) {
    throw new SelectionRefError("plugin_unauthorized", "Plugin declares no workbench panels", 403);
  }
  if (!requestedPanelKind) {
    return `hosted:${pluginId}:${declared[0]!}`;
  }
  if (requestedPanelKind.startsWith("hosted:")) {
    const prefix = `hosted:${pluginId}:`;
    if (!requestedPanelKind.startsWith(prefix)) {
      throw new SelectionRefError("plugin_impersonation", "Panel kind belongs to another plugin", 403);
    }
    const suffix = requestedPanelKind.slice(prefix.length);
    if (!declared.includes(suffix)) {
      throw new SelectionRefError("plugin_impersonation", "Undeclared plugin panel kind", 403);
    }
    return requestedPanelKind;
  }
  if (!declared.includes(requestedPanelKind)) {
    throw new SelectionRefError("plugin_impersonation", "Undeclared plugin panel kind", 403);
  }
  return `hosted:${pluginId}:${requestedPanelKind}`;
}

function loadOrCreateSecret(keyFile?: string): Buffer {
  if (keyFile) {
    try {
      const existing = readFileSync(keyFile);
      if (existing.length === 32) return existing;
    } catch { /* Initialize fresh key below. */ }
    try {
      const generated = randomBytes(32);
      mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
      writeFileSync(keyFile, generated, { flag: "wx", mode: 0o600 });
      return generated;
    } catch {
      try {
        const concurrent = readFileSync(keyFile);
        if (concurrent.length === 32) return concurrent;
      } catch { /* Fall back to ephemeral process secret. */ }
    }
  }
  return randomBytes(32);
}

/**
 * Host-owned verifier and sealer for generic selection/version/edit-boundary references.
 * Enforces session isolation, plugin authorization, anti-impersonation, workspace jailing,
 * and on-disk version/existence verification without inspecting plugin-private locators.
 */
export class SelectionRefService {
  private readonly secret: Buffer;

  constructor(options: { keyFile?: string; secret?: Buffer } = {}) {
    this.secret = options.secret && options.secret.length === 32
      ? Buffer.from(options.secret)
      : loadOrCreateSecret(options.keyFile);
  }

  seal(ref: Omit<SelectionReference, "hostSeal">): string {
    return createHmac("sha256", this.secret).update(canonicalSelectionRefPayload(ref)).digest("hex");
  }

  verifySeal(ref: SelectionReference): boolean {
    if (typeof ref.hostSeal !== "string" || !/^[a-f0-9]{64}$/.test(ref.hostSeal)) return false;
    const { hostSeal, ...unsigned } = ref;
    const expected = Buffer.from(this.seal(unsigned), "hex");
    const actual = Buffer.from(hostSeal, "hex");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async prepare(
    rawInput: unknown,
    currentSession: SelectionRefSessionScope,
    lookupPolicy: (pluginId: string) => SelectionRefPluginPolicy,
  ): Promise<SelectionReference> {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      throw new SelectionRefError("invalid_selection", "Selection reference request must be an object", 400);
    }
    const body = rawInput as Record<string, unknown>;
    if (typeof body.sessionId !== "string" || body.sessionId !== currentSession.sessionId) {
      throw new SelectionRefError("session_mismatch", "Session changed or does not match active session", 409);
    }
    if (typeof body.pluginId !== "string" || !body.pluginId.trim() || body.pluginId.length > 214) {
      throw new SelectionRefError("invalid_selection", "Missing or invalid plugin identity", 400);
    }
    const pluginId = body.pluginId.trim();
    const policy = lookupPolicy(pluginId);
    if (!policy.available) {
      throw new SelectionRefError("plugin_unavailable", "Owning plugin is unavailable or disabled", 409);
    }
    if (!policy.authorized) {
      throw new SelectionRefError("plugin_unauthorized", "Plugin is not authorized for selection references", 403);
    }
    const normalized = sanitizeSelectionReferenceInput(body);
    if (!normalized.ok) {
      throw new SelectionRefError(normalized.code, normalized.message, selectionRefErrorStatus(normalized.code));
    }
    const panelKind = canonicalHostedPanelKind(pluginId, normalized.value.panelKind, policy.panels);
    const { normalizedPath, digest } = await resolveWorkspaceFileDigest(currentSession.cwd, normalized.value.workspacePath);
    const unsigned: Omit<SelectionReference, "hostSeal"> = {
      schemaVersion: SELECTION_REF_SCHEMA_VERSION,
      id: `ref_${randomUUID()}`,
      pluginId,
      ...(policy.name ? { pluginName: policy.name } : {}),
      sessionId: currentSession.sessionId,
      panelKind,
      contentId: normalized.value.contentId ?? "workspace",
      workspacePath: normalizedPath,
      resourceLabel: normalized.value.resourceLabel,
      resourceVersion: normalized.value.resourceVersion,
      resourceDigest: digest,
      selectionId: normalized.value.selectionId,
      locator: normalized.value.locator,
      summary: normalized.value.summary,
      preserve: normalized.value.preserve,
      ...(normalized.value.editScope ? { editScope: normalized.value.editScope } : {}),
      advisoryOnly: true,
    };
    return { ...unsigned, hostSeal: this.seal(unsigned) };
  }

  async verify(
    rawRef: unknown,
    requestSessionId: string,
    currentSession: SelectionRefSessionScope,
    lookupPolicy: (pluginId: string) => SelectionRefPluginPolicy,
  ): Promise<SelectionRefVerifyResult & { ref?: SelectionReference }> {
    if (requestSessionId !== currentSession.sessionId) {
      return { ok: false, code: "session_mismatch", message: "Active session does not match request session" };
    }
    const parsed = parseSelectionReference(rawRef);
    if (!parsed.ok) {
      return { ok: false, code: parsed.code, message: parsed.message };
    }
    const ref = parsed.value;
    if (ref.sessionId !== currentSession.sessionId) {
      return { ok: false, code: "session_mismatch", message: "Reference belongs to another session" };
    }
    if (!this.verifySeal(ref)) {
      return { ok: false, code: "forged_reference", message: "Reference host attestation is missing or invalid" };
    }
    const policy = lookupPolicy(ref.pluginId);
    if (!policy.available) {
      return { ok: false, code: "plugin_unavailable", message: "Owning plugin is unavailable or disabled" };
    }
    if (!policy.authorized) {
      return { ok: false, code: "plugin_unauthorized", message: "Owning plugin is not authorized for selection references" };
    }
    try {
      const canonicalKind = canonicalHostedPanelKind(ref.pluginId, ref.panelKind, policy.panels);
      if (canonicalKind !== ref.panelKind) {
        return { ok: false, code: "plugin_impersonation", message: "Reference panel kind does not match owning plugin" };
      }
    } catch (error) {
      if (error instanceof SelectionRefError) return { ok: false, code: error.code, message: error.message };
      throw error;
    }
    try {
      const { digest } = await resolveWorkspaceFileDigest(currentSession.cwd, ref.workspacePath);
      if (digest !== ref.resourceDigest) {
        return {
          ok: false,
          code: "version_changed",
          message: "Source resource content changed since this selection was captured",
          currentDigest: digest,
        };
      }
    } catch (error) {
      if (error instanceof SelectionRefError) {
        return { ok: false, code: error.code, message: error.message, ...(error.currentDigest ? { currentDigest: error.currentDigest } : {}) };
      }
      throw error;
    }
    return { ok: true, ref };
  }
}
