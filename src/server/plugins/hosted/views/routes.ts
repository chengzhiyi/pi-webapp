import type { FileHandle } from "node:fs/promises";
import { HostedPluginError, failure } from "../runtime/errors.ts";
import type { HostedActionInput, HostedManageInput } from "#contracts/hosted-plugins.ts";
import {
  isRevisionScope,
  normalizeRevisionEntityId,
  REVISION_LIMITS,
  type HostedRevisionRestoreApiInput,
  type RevisionScope,
} from "#contracts/revisions.ts";
import {
  isTasteScope,
  type HostedTasteOperation,
  type TasteScope,
  type TasteVersionActor,
} from "#contracts/taste.ts";
import type { HostedServicePortEntry } from "../capabilities/jobs.ts";

export interface HostedWorkspaceAssetStream {
  handle: FileHandle;
  size: number;
  mime: string;
}

export interface HostedBridgeHandlers {
  inventory(): Promise<unknown>;
  discover?(input: { q?: string; category?: string; source?: string; size?: number; from?: number; refresh?: boolean }): Promise<unknown>;
  inspectExternal?(input: { pluginId: string; registry?: string }): Promise<unknown>;
  manage(input: HostedManageInput): Promise<unknown>;
  /** checkpointOnly is set by the host's restart fence, never parsed from JSON. */
  action(input: HostedActionInput, options?: { checkpointOnly: boolean }): Promise<unknown>;
  views(input: Record<string, unknown>): Promise<unknown>;
  /** Eagerly expose a live hosted plugin's deferred tools in an authenticated session. */
  activateTools?(input: { sessionId: string; pluginId: string }): Promise<{ ok: true; activated: boolean }>;
  /** Answers a pending plugin execute-approval request; returns the refreshed catalog. */
  decide?(id: string, allow: boolean): unknown | Promise<unknown>;
  /** Stores (string) or removes (null) a declared plugin secret. The value is never returned. */
  secret?(pluginId: string, name: string, value: string | null): unknown | Promise<unknown>;
  /** Browser sign-in for a declared secret (OAuth device flow). Tokens are stored host-side and never returned. */
  secretAuth?(input: { phase: "start"; pluginId: string; name: string } | { phase: "poll" | "cancel"; deviceId: string }): unknown | Promise<unknown>;
  /** True when open hosted editors/workspaces or in-flight view actions should block idle auto-stop/restart. */
  hasActiveViews?(): boolean;
  /** True when host-run plugin toolchain jobs are queued or running and should block idle auto-stop/restart. */
  hasActiveJobs?(): boolean;
  asset(path: string): Promise<{ bytes: Buffer; mime: string; csp?: string; servicePorts?: Array<{ port: number; companionPort?: number }> } | null>;
  /** Host-owned allowlist of kept/running plugin service ports (+ companion ports) for controlled loopback sub-port proxying. */
  servicePorts?(): HostedServicePortEntry[];
  /** Kept/running service port pairs for a specific plugin's reviewed `jobs.services`. */
  pluginServicePorts?(pluginId: string): Array<{ port: number; companionPort?: number }>;
  /** Capability-qualified read-only workspace binary/text asset stream; null when token, session, or file is absent. */
  workspaceAsset?(rawPath: string): Promise<HostedWorkspaceAssetStream | null>;
  /** Check which sha256 blobs are missing from the target workspace or host remote-jobs CAS. */
  checkWorkspaceBlobs?(sha256s: string[], sessionId?: string): Promise<{ missing: string[] }>;
  /** Open a CAS blob by sha256 for loopback/peer transfer. */
  openWorkspaceBlob?(sha256: string, sessionId?: string): Promise<HostedWorkspaceAssetStream | null>;
  /** Store a verified CAS blob by sha256 from loopback/peer transfer. */
  putWorkspaceBlob?(sha256: string, sessionId: string | undefined, bytes: Buffer): Promise<{ ok: true; sha256: string; bytes: number }>;
  /** Dispatch/query/cancel deterministic workflow jobs over authenticated loopback API (for local or peer-adapter callers). */
  workflowJobDispatch?(input: Record<string, unknown>): Promise<unknown>;
  workflowJobStatus?(jobId: string, sessionId?: string): Promise<unknown>;
  workflowJobCancel?(jobId: string, sessionId?: string): Promise<unknown>;
  /** Resolve a remote-proxy loopback URL for opening a heavy remote asset in-place via Peer Adapter. */
  resolveRemoteOpen?(input: { sessionId?: string; peerId: string; path: string; pluginHint?: string }): Promise<unknown>;
  /** Inspect whether a hosted plugin is enabled and authorized to attach/restore selection references. */
  selectionRefPolicy?(pluginId: string): { available: boolean; authorized: boolean; name?: string; panels?: readonly string[] };
  /** List unified canvas revisions for an entity in an authenticated session. */
  revisionsList?(input: { sessionId: string; pluginId: string; entityId: string; scope?: RevisionScope; limit?: number; beforeSeq?: number }): Promise<unknown>;
  /** Restore a unified canvas revision for an entity in an authenticated session. */
  revisionsRestore?(input: HostedRevisionRestoreApiInput): Promise<unknown>;
  /** Query workspace/global creative tastes, prompt context, or version history. */
  tastesQuery?(input: { sessionId: string; view?: "list" | "context" | "history"; plugin?: string; scope?: TasteScope | "all"; includeCandidates?: boolean; includeDismissed?: boolean; limit?: number }): Promise<unknown>;
  /** Direct-edit, undo, restore, promote, or sync workspace/global creative tastes. */
  tastesMutate?(input: { sessionId: string; operation: HostedTasteOperation; scope?: TasteScope; plugin?: string; rule?: string; trigger?: string; confidence?: number; id?: string; targetSeq?: number; actor?: TasteVersionActor; syncSkill?: boolean }): Promise<unknown>;
}
export const HOSTED_API_PATHS = ["/api/hosted-plugins/manage", "/api/hosted-plugins/action", "/api/hosted-plugins/views", "/api/hosted-plugins/approvals", "/api/hosted-plugins/secrets", "/api/hosted-plugins/activate-tools", "/api/hosted-plugins/inspect-external", "/api/hosted-plugins/revisions/restore", "/api/hosted-plugins/tastes"];
/** Parse only authenticated wire DTOs. cwd/workspace from an iframe are never propagated. */
export async function hostedApi(host: HostedBridgeHandlers | undefined, path: string, input: unknown, options?: { draining: boolean; method?: string }): Promise<unknown> {
  if (!host) throw new HostedPluginError("hosted_unavailable", "Hosted plugin integration is not available in this runtime", {status: 503});
  if (path === "/api/hosted-plugins") return host.inventory();
  if (path === "/api/hosted-plugins/discover") {
    if (!host.discover) throw new HostedPluginError("hosted_unavailable", "Plugin discovery is not available in this runtime", { status: 503 });
    const params = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
    const q = typeof params.q === "string" ? params.q.slice(0, 100) : undefined;
    const category = typeof params.category === "string" ? params.category.slice(0, 32) : undefined;
    const source = typeof params.source === "string" ? params.source.slice(0, 32) : undefined;
    const size = typeof params.size === "number" && Number.isSafeInteger(params.size) ? params.size : undefined;
    const from = typeof params.from === "number" && Number.isSafeInteger(params.from) ? params.from : undefined;
    const refresh = params.refresh === true;
    return host.discover({ ...(q !== undefined ? { q } : {}), ...(category !== undefined ? { category } : {}), ...(source !== undefined ? { source } : {}), ...(size !== undefined ? { size } : {}), ...(from !== undefined ? { from } : {}), ...(refresh ? { refresh: true } : {}) });
  }
  if (path === "/api/hosted-plugins/revisions") {
    if (!host.revisionsList) throw new HostedPluginError("hosted_unavailable", "Canvas revisions are not available in this runtime", { status: 503 });
    const params = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
    const sessionId = typeof params.sessionId === "string" && params.sessionId.length > 0 && params.sessionId.length <= 200 ? params.sessionId : "";
    const pluginId = typeof params.pluginId === "string" && params.pluginId.length > 0 && params.pluginId.length <= 214 ? params.pluginId : "";
    const entityId = typeof params.entityId === "string" ? params.entityId.trim() : "";
    if (!sessionId || !pluginId || !entityId || !normalizeRevisionEntityId(entityId)) {
      throw new HostedPluginError("invalid_input", "Provide valid sessionId, pluginId, and entityId", { status: 400 });
    }
    let scope: RevisionScope | undefined;
    if (params.scope !== undefined && params.scope !== "") {
      if (!isRevisionScope(params.scope)) throw new HostedPluginError("invalid_input", "Invalid revision scope", { status: 400 });
      scope = params.scope;
    }
    const limit = typeof params.limit === "number" && Number.isSafeInteger(params.limit) && params.limit >= 1 ? params.limit : undefined;
    const beforeSeq = typeof params.beforeSeq === "number" && Number.isSafeInteger(params.beforeSeq) && params.beforeSeq >= 1 ? params.beforeSeq : undefined;
    return host.revisionsList({
      sessionId,
      pluginId,
      entityId,
      ...(scope ? { scope } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    });
  }
  if (path === "/api/hosted-plugins/tastes" && options?.method !== "POST") {
    if (!host.tastesQuery) throw new HostedPluginError("hosted_unavailable", "Workspace tastes are not available in this runtime", { status: 503 });
    const params = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
    const sessionId = typeof params.sessionId === "string" && params.sessionId.length > 0 && params.sessionId.length <= 200 ? params.sessionId : "";
    if (!sessionId) throw new HostedPluginError("invalid_input", "Provide a valid sessionId", { status: 400 });
    const view = params.view === "context" || params.view === "history" ? params.view : "list";
    const scope = params.scope === "workspace" || params.scope === "global" || params.scope === "all" ? params.scope : undefined;
    const plugin = typeof params.plugin === "string" && params.plugin.trim() ? params.plugin.trim().slice(0, 100) : undefined;
    const limit = typeof params.limit === "number" && Number.isSafeInteger(params.limit) && params.limit >= 1 ? params.limit : undefined;
    return host.tastesQuery({
      sessionId,
      view,
      ...(scope ? { scope } : {}),
      ...(plugin ? { plugin } : {}),
      ...(params.includeCandidates === true ? { includeCandidates: true } : {}),
      ...(params.includeDismissed === true ? { includeDismissed: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HostedPluginError("invalid_input", "Expected plugin request object", {status: 400});
  const body = input as Record<string, unknown>;
  if (path === "/api/hosted-plugins/tastes") {
    if (options?.draining) throw new HostedPluginError("host_restarting", "Host is updating; taste updates are fenced", { status: 409 });
    if (!host.tastesMutate) throw new HostedPluginError("hosted_unavailable", "Workspace tastes are not available in this runtime", { status: 503 });
    const sessionId = typeof body.sessionId === "string" && body.sessionId.length > 0 && body.sessionId.length <= 200 ? body.sessionId : "";
    const operation = typeof body.operation === "string" && ["upsert", "dismiss", "promote", "sync-skill", "undo", "restore"].includes(body.operation)
      ? body.operation as HostedTasteOperation
      : null;
    if (!sessionId || !operation) throw new HostedPluginError("invalid_input", "Provide valid sessionId and taste operation", { status: 400 });
    const scope = body.scope === undefined ? undefined : isTasteScope(body.scope) ? body.scope : null;
    if (scope === null) throw new HostedPluginError("invalid_input", "Invalid taste scope", { status: 400 });
    const actor = body.actor === "auto" || body.actor === "human" || body.actor === "agent" || body.actor === "revert" ? body.actor as TasteVersionActor : undefined;
    const targetSeq = typeof body.targetSeq === "number" && Number.isSafeInteger(body.targetSeq) && body.targetSeq >= 1 ? body.targetSeq : undefined;
    if (operation === "restore" && targetSeq === undefined) throw new HostedPluginError("invalid_input", "Provide positive integer targetSeq for restore", { status: 400 });
    if ((operation === "dismiss" || operation === "promote") && (typeof body.id !== "string" || !body.id.trim())) {
      throw new HostedPluginError("invalid_input", "Provide taste id", { status: 400 });
    }
    if (operation === "upsert" && (typeof body.rule !== "string" || body.rule.trim().length < 2)) {
      throw new HostedPluginError("invalid_input", "Provide preference rule (>= 2 chars)", { status: 400 });
    }
    return host.tastesMutate({
      sessionId,
      operation,
      ...(scope ? { scope } : {}),
      ...(typeof body.plugin === "string" && body.plugin.trim() ? { plugin: body.plugin.trim().slice(0, 100) } : {}),
      ...(typeof body.rule === "string" ? { rule: body.rule } : {}),
      ...(typeof body.trigger === "string" ? { trigger: body.trigger } : {}),
      ...(typeof body.confidence === "number" ? { confidence: body.confidence } : {}),
      ...(typeof body.id === "string" ? { id: body.id.trim() } : {}),
      ...(targetSeq !== undefined ? { targetSeq } : {}),
      ...(actor ? { actor } : {}),
      ...(typeof body.syncSkill === "boolean" ? { syncSkill: body.syncSkill } : {}),
    });
  }
  if (path === "/api/hosted-plugins/views") {
    if (options?.draining && !["poll", "pollMany", "change", "ack", "close", "reconcile", "status", "cancel-initialization"].includes(String(body.operation))) throw new HostedPluginError("host_restarting", "Only existing view status/flush acknowledgements are admitted during restart", { status: 409 });
    if (body.operation !== "pollMany") return host.views(body);
    // Bounded read-only aggregation. Every member still traverses the authenticated
    // session resolver and exact generation/mount/token checks in host.views.
    if (!Array.isArray(body.views) || !body.views.length || body.views.length > 64 || body.views.some(view => !view || typeof view !== "object" || Array.isArray(view) || view.operation !== "poll")) throw new HostedPluginError("invalid_input", "Expected 1–64 view polls", { status: 400 });
    return { replies: await Promise.all(body.views.map(async view => {
      try { return { reply: await host.views({ ...view, operation: "poll", immediate: true }) }; }
      catch (error) { return { failure: hostedHttpFailure(error) }; }
    })) };
  }
  if (path === "/api/hosted-plugins/approvals") {
    if (options?.draining) throw new HostedPluginError("host_restarting", "Host is updating; approvals are fenced", { status: 409 });
    if (typeof body.id !== "string" || !/^[a-f0-9-]{36}$/.test(body.id) || body.decision !== "allow" && body.decision !== "deny") throw new HostedPluginError("invalid_input", "Invalid approval decision", { status: 400 });
    if (!host.decide) throw new HostedPluginError("hosted_unavailable", "Approvals are not available in this runtime", { status: 503 });
    return host.decide(body.id, body.decision === "allow");
  }
  if (path === "/api/hosted-plugins/secrets") {
    if (options?.draining) throw new HostedPluginError("host_restarting", "Host is updating; secret changes are fenced", { status: 409 });
    if (body.auth !== undefined) {
      if (!host.secretAuth) throw new HostedPluginError("hosted_unavailable", "Browser sign-in is not available in this runtime", { status: 503 });
      if (body.auth === "start" && typeof body.pluginId === "string" && body.pluginId.length <= 214 && typeof body.name === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(body.name)) return host.secretAuth({ phase: "start", pluginId: body.pluginId, name: body.name });
      if ((body.auth === "poll" || body.auth === "cancel") && typeof body.deviceId === "string" && /^[a-f0-9-]{36}$/.test(body.deviceId)) return host.secretAuth({ phase: body.auth, deviceId: body.deviceId });
      throw new HostedPluginError("invalid_input", "Invalid sign-in request", { status: 400 });
    }
    if (typeof body.pluginId !== "string" || body.pluginId.length > 214 || typeof body.name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(body.name)
      || !(body.value === null || typeof body.value === "string" && body.value.length >= 1 && body.value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(body.value))) throw new HostedPluginError("invalid_input", "Invalid secret request", { status: 400 });
    if (!host.secret) throw new HostedPluginError("hosted_unavailable", "Secrets are not available in this runtime", { status: 503 });
    return host.secret(body.pluginId, body.name, body.value);
  }
  if (typeof body.pluginId !== "string" || body.pluginId.length > 214) throw new HostedPluginError("invalid_input", "Invalid plugin identity", {status: 400});
  if (path === "/api/hosted-plugins/inspect-external") {
    if (options?.draining) throw new HostedPluginError("host_restarting", "Host is updating; plugin inspection is fenced", { status: 409 });
    if (!host.inspectExternal) throw new HostedPluginError("hosted_unavailable", "External plugin inspection is not available in this runtime", { status: 503 });
    if (!/^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(body.pluginId)) throw new HostedPluginError("invalid_input", "Invalid npm package name", { status: 400 });
    if (body.registry !== undefined) {
      if (typeof body.registry !== "string" || body.registry.length > 512) throw new HostedPluginError("invalid_input", "Invalid registry URL", { status: 400 });
      try { const u = new URL(body.registry); if (u.protocol !== "https:" || u.origin !== body.registry) throw new Error(); } catch { throw new HostedPluginError("invalid_input", "Registry must be a bare https origin", { status: 400 }); }
    }
    return host.inspectExternal({ pluginId: body.pluginId, ...(typeof body.registry === "string" ? { registry: body.registry } : {}) });
  }
  if (path === "/api/hosted-plugins/manage") {
    if (options?.draining) throw new HostedPluginError("host_restarting", "Host is updating; plugin management is fenced", { status: 409 });
    if (typeof body.operation !== "string" || !["install", "enable", "disable", "update", "uninstall", "check", "check-all", "retry", "rollback", "refresh", "policy", "cancel-download", "register-external", "remove-external"].includes(body.operation)
      || body.version !== undefined && (typeof body.version !== "string" || !/^\d+\.\d+\.\d+$/.test(body.version))
      || body.targetVersion !== undefined && (typeof body.targetVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(body.targetVersion))) throw new HostedPluginError("invalid_input", "Invalid plugin management request", {status: 400});
    if (body.registry !== undefined) {
      if (typeof body.registry !== "string" || body.registry.length > 512) throw new HostedPluginError("invalid_input", "Invalid registry URL", { status: 400 });
      try { const u = new URL(body.registry); if (u.protocol !== "https:" || u.origin !== body.registry) throw new Error(); } catch { throw new HostedPluginError("invalid_input", "Registry must be a bare https origin", { status: 400 }); }
    }
    if (body.downloadId !== undefined && (typeof body.downloadId !== "string" || !/^[a-f0-9-]{36}$/.test(body.downloadId)) || body.operation === "cancel-download" && !body.downloadId) throw new HostedPluginError("invalid_input", "Exact download identity required", {status:400});
    if (body.reopenEditors !== undefined && typeof body.reopenEditors !== "boolean") throw new HostedPluginError("invalid_input", "Invalid editor reopen consent", {status:400});
    if (body.updatePolicy !== undefined && !["notify", "automatic", "pinned"].includes(body.updatePolicy as string) || body.operation === "policy" && (typeof body.updatePolicy !== "string" || body.updatePolicy === "pinned" && !body.version)) throw new HostedPluginError("invalid_input", "Invalid update policy or missing exact pin", {status:400});
    return host.manage({pluginId: body.pluginId,operation:body.operation as Parameters<HostedBridgeHandlers["manage"]>[0]["operation"],...(typeof body.registry === "string" ? {registry: body.registry} : {}),...(typeof body.downloadId === "string" ? {downloadId:body.downloadId} : {}),...(typeof body.updatePolicy === "string" ? {updatePolicy:body.updatePolicy as HostedManageInput["updatePolicy"]} : {}),...(typeof body.version === "string" ? {version:body.version} : {}),...(typeof body.targetVersion === "string" ? {targetVersion:body.targetVersion} : {}),...(typeof body.reopenEditors === "boolean" ? {reopenEditors:body.reopenEditors} : {})});
  }
  if (path === "/api/hosted-plugins/activate-tools") {
    if (options?.draining) throw new HostedPluginError("host_restarting", "Host is updating; plugin tool activation is fenced", { status: 409 });
    if (typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 200) throw new HostedPluginError("invalid_input", "Invalid session identity", { status: 400 });
    if (!host.activateTools) throw new HostedPluginError("hosted_unavailable", "Plugin tool activation is not available in this runtime", { status: 503 });
    return host.activateTools({ sessionId: body.sessionId, pluginId: body.pluginId });
  }
  if (path === "/api/hosted-plugins/revisions/restore") {
    if (options?.draining) throw new HostedPluginError("host_restarting", "Host is updating; revision restores are fenced", { status: 409 });
    if (!host.revisionsRestore) throw new HostedPluginError("hosted_unavailable", "Canvas revisions are not available in this runtime", { status: 503 });
    const sessionId = typeof body.sessionId === "string" && body.sessionId.length > 0 && body.sessionId.length <= 200 ? body.sessionId : "";
    const entityId = typeof body.entityId === "string" ? body.entityId.trim() : "";
    const targetRevId = typeof body.targetRevId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(body.targetRevId) ? body.targetRevId : "";
    if (!sessionId || !entityId || !normalizeRevisionEntityId(entityId) || !targetRevId) {
      throw new HostedPluginError("invalid_input", "Invalid revision restore request", { status: 400 });
    }
    let scope: RevisionScope | undefined;
    if (body.scope !== undefined) {
      if (!isRevisionScope(body.scope)) throw new HostedPluginError("invalid_input", "Invalid revision scope", { status: 400 });
      scope = body.scope;
    }
    let reason: string | undefined;
    if (body.reason !== undefined) {
      if (typeof body.reason !== "string" || body.reason.length > REVISION_LIMITS.maxReasonLength) {
        throw new HostedPluginError("invalid_input", "Invalid revision restore reason", { status: 400 });
      }
      if (body.reason.trim()) reason = body.reason.trim();
    }
    return host.revisionsRestore({
      sessionId,
      pluginId: body.pluginId,
      entityId,
      targetRevId,
      ...(scope ? { scope } : {}),
      ...(reason ? { reason } : {}),
    });
  }
  if (path === "/api/hosted-plugins/action") {
    if (typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 200 || !Number.isSafeInteger(body.generation) || Number(body.generation) < 1 || typeof body.action !== "string" || !/^[\w.-]{1,80}$/.test(body.action)) throw new HostedPluginError("invalid_input", "Invalid plugin action request", {status: 400});
    if (body.viewToken !== undefined && (typeof body.viewToken !== "string" || body.viewToken.length > 200) || body.mountId !== undefined && (typeof body.mountId !== "string" || body.mountId.length > 200)) throw new HostedPluginError("invalid_input", "Invalid view flush capability", {status:400});
    return host.action({sessionId:body.sessionId,pluginId:body.pluginId,generation:Number(body.generation),action:body.action,input:body.input ?? {},...(typeof body.viewToken === "string" ? {viewToken:body.viewToken} : {}),...(typeof body.mountId === "string" ? {mountId:body.mountId} : {})}, options?.draining ? { checkpointOnly: true } : undefined);
  }
  throw new HostedPluginError("invalid_route", "Unknown hosted plugin route", {status:404});
}
export function hostedHttpFailure(error: unknown): { status: number; body: unknown } {
  const detail = failure(error);
  const status = detail.status ?? (["invalid_input", "invalid_path", "unknown_plugin", "invalid_operation", "invalid_version"].includes(detail.code) ? 400 : ["not_installed"].includes(detail.code) ? 404 : ["stale_generation", "approval_required", "plugin_unavailable", "drain_pending", "editor_busy", "version_pinned", "runtime_owned", "storage_busy", "revision_conflict", "file_conflict", "legacy_busy"].includes(detail.code) ? 409 : 500);
  return {status,body:{error:detail.message,errorCode:detail.code,...(detail.reason ? {reason:detail.reason} : {})}};
}
