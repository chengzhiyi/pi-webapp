import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { builtinServerPlugins } from "#builtin/server.ts";
import { ServerPluginRegistry } from "../plugins/registry/registry.ts";
import { PluginPreferences, PluginManagementError } from "../plugins/registry/preferences.ts";
import type { SessionView, SideChatMode, SideChatView, BridgeEvent, ConfigView, ConfigChange, WorkspaceListView, SessionTreeView, SessionTreeNavigateRequest, SessionTreeNavigateResult, UpdateBlocker, UpdateChannel, UpdateStatus } from "#contracts/bridge-contract.ts";
import type {
  FleetSnapshotView,
  PeerDelegatedSessionInput,
  PeerDelegatedSessionState,
  PeerDelegatedSessionStatusView,
  PeerDelegatedSessionView,
  PeerHostSnapshot,
  PeerSessionApproveInput,
  PeerSessionApproveResult,
  PeerStageOpenInput,
  PeerStageOpenResult,
} from "#contracts/fleet.ts";
import { PeerAdapterClientError } from "../peers/peer-adapter-client.ts";
import type { PeerHostApproveInput, PeerHostDelegatedInput } from "../peers/peer-host-delegation.ts";
import type { SideChatConfigUpdate, SideChatOpenOptions } from "../sessions/side-chat.ts";
export type { BridgeEvent, ConfigKind, ConfigScope, ConfigView, ConfigChange, WorkspaceListView, WorkspaceSessionView } from "#contracts/bridge-contract.ts";
import type { SessionMeta } from "../sessions/view.ts";
import { createDirectory, listDirectory } from "../workspaces/directory-picker.ts";
import { directoryPickerKind, isRemoteDirectoryRequest, pickNativeDirectory } from "../workspaces/native-directory-picker.ts";
import { WorkspaceRegistryLockedError } from "../workspaces/workspaces.ts";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, imageContent, saveAttachment, type UploadedAttachment } from "../attachments/attachments.ts";
import { ProviderLoginController, type LoginMethod, type ProviderView } from "../models/provider-login.ts";
import { validCustomProviderInput, type CustomProviderInput } from "../models/custom-provider.ts";
import { validModelChange, type ModelChange, type ProviderModelsView } from "../models/provider-model-config.ts";
import { isPackageSource } from "#contracts/config-source.ts";
import type { PreparedUpdate, SelfUpdater } from "../updates/self-update.ts";
import type { WebPluginCatalogView } from "../plugins/registry/web-plugins.ts";
import { NodeTelemetry } from "#platform/telemetry/telemetry.ts";
import { ServerPerfMonitor } from "#platform/telemetry/perf-monitor.ts";
import { isExpectedError, isContentOperation, opaqueError, type DiagnosticFields, type ErrorCorrelation } from "#contracts/telemetry.ts";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { buildId } from "#contracts/build-info.ts";
import type { PromptDelivery, QueuedPromptAction } from "#contracts/bridge-contract.ts";
import { assertPromptDelivery } from "../sessions/prompt-delivery.ts";
import { PromptQueueError } from "../sessions/editable-prompt-queue.ts";
import { SelectionRefError, SelectionRefService, selectionRefErrorStatus, type SelectionRefPluginPolicy } from "../sessions/selection-refs.ts";
import { MAX_SELECTION_REFS, type SelectionReference } from "#contracts/selection-reference.ts";
import { MAX_PEER_BLOB_BYTES, type WorkflowJobView } from "#contracts/workspace-assets.ts";
import { inspectEmbeddedSelectionReferences, withSelectionReferences } from "#contracts/user-message.ts";
import { hostedApi, hostedHttpFailure, HOSTED_API_PATHS, type HostedBridgeHandlers, type HostedWorkspaceAssetStream } from "../plugins/hosted/views/routes.ts";
import { HOSTED_WORKSPACE_ASSET_CSP, isHostedWorkspaceAssetPath, parseByteRange } from "../plugins/hosted/views/workspace-asset.ts";

import { WebAssetStore } from "./web-assets.ts";
import { EventSubscribers } from "./event-subscribers.ts";
import { desktopProtocolVersion } from "#shared/release/managed-release.mjs";
import { matchesLocalFileGrant } from "#shared/security/local-file-grant.mjs";
import { localFileActionHeader, localFileActionRoute, type FileActionPlatform } from "#contracts/local-file-actions.ts";
import { HOSTED_FRAME_CSP } from "../plugins/hosted/views/frame-csp.ts";
import {
  HTML_SANDBOX_CSP,
  HTML_SANDBOX_DOCUMENT,
  HTML_SANDBOX_PATH,
  MERMAID_RENDERER_DOCUMENT,
  MERMAID_RENDERER_PATH,
  mermaidRendererCsp,
} from "./code-preview-sandbox.ts";
import { installVoiceWsRelay, type VoiceRelayTarget } from "./voice-ws-relay.ts";

export interface BridgeHost {
  hosted?: HostedBridgeHandlers;
  consumeVoiceRelayTicket?(ticket: string): VoiceRelayTarget | null;
  plugins?(): WebPluginCatalogView | Promise<WebPluginCatalogView>;
  pluginAsset?(path: string): Promise<{ bytes: Buffer; type: string } | null>;
  invokePluginAction?(sessionId: string, pluginId: string, action: string, input: unknown): Promise<unknown>;
  selfUpdate?: Pick<SelfUpdater, "check" | "runningVersion" | "prepare" | "requestRestart"> & Partial<Pick<SelfUpdater, "status" | "setChannel" | "cancel" | "requestLauncherHandoff" | "launcherIdentity">>;
  resolvePluginInteraction?(sessionId: string, pluginId: string, requestId: string, value: unknown): Promise<void>;
  snapshot(): SessionView;
  /** Lightweight active-session identity and idle state for request guards. */
  sessionMeta?(): SessionMeta;
  /** Canonical cwd paths of every retained running chat, including background chats. */
  busyGitWorkspaces?(): string[];
  image?(sessionId: string, messageId: string, index: number): { data: Buffer; mimeType: string } | null;
  models(): Array<{ provider: string; providerName?: string; id: string; name: string }> | Promise<Array<{ provider: string; providerName?: string; id: string; name: string }>>;
  providers?(): Promise<ProviderView[]>;
  providerModels?(providerId: string): Promise<ProviderModelsView>;
  updateProviderModel?(sessionId: string, providerId: string, change: ModelChange): Promise<void>;
  logoutProvider?(sessionId: string, providerId: string): Promise<void>;
  loginProvider?(providerId: string, method: LoginMethod, interaction: import("@earendil-works/pi-ai").AuthInteraction): Promise<void>;
  addCustomProvider?(sessionId: string, input: CustomProviderInput): Promise<void>;
  commands?(): Array<{ name: string; description?: string }>;
  compact?(sessionId: string): void | Promise<void>;
  sessionTree?(sessionId: string): SessionTreeView | Promise<SessionTreeView>;
  navigateTree?(sessionId: string, request: SessionTreeNavigateRequest): Promise<SessionTreeNavigateResult>;
  abortTreeSummary?(sessionId: string): void | Promise<void>;
  setEntryLabel?(sessionId: string, entryId: string, label: string | undefined): SessionTreeView | Promise<SessionTreeView>;
  setModel(sessionId: string, provider: string, id: string): Promise<void>;
  setThinkingLevel(sessionId: string, level: string): Promise<void>;
  config(): ConfigView | Promise<ConfigView>;
  updateConfig(change: ConfigChange): Promise<ConfigView>;
  send(sessionId: string, text: string, images?: Array<{ type: "image"; data: string; mimeType: string }>, correlation?: ErrorCorrelation, delivery?: PromptDelivery): void | Promise<void>;
  updateQueuedPrompt?(sessionId: string, id: string, revision: number, action: QueuedPromptAction): Promise<void>;
  abort(sessionId: string): void | Promise<void>;
  resume?(sessionId: string, correlation?: ErrorCorrelation): void | Promise<void>;
  newSession(sessionId: string): Promise<void>;
  workspaces(): Promise<WorkspaceListView>;
  addWorkspace(path: string, create: boolean): Promise<string | void>;
  newQuickChat?(): Promise<string | void>;
  selectWorkspace(id: string): Promise<void>;
  newSessionInWorkspace(id: string): Promise<string | void>;
  removeWorkspace(id: string): Promise<void>;
  selectSession(workspaceId: string, id: string, path: string): Promise<void>;
  subagentHistory?(workspaceId: string, id: string): Promise<SessionView["messages"] | null>;
  renameSession?(workspaceId: string, id: string, path: string, name: string): Promise<void>;
  deleteSession?(workspaceId: string, id: string, path: string): Promise<void>;
  sideChatList?(parentSessionId: string): SideChatView[];
  sideChatEnsure?(parentSessionId: string, sideChatId?: string, options?: SideChatOpenOptions): Promise<SideChatView>;
  sideChatSend?(parentSessionId: string, sideChatId: string | undefined, text: string, options?: SideChatOpenOptions, correlation?: ErrorCorrelation): Promise<SideChatView>;
  sideChatAbort?(sideChatId: string): Promise<SideChatView | null>;
  sideChatReset?(parentSessionId: string, sideChatId: string | undefined, options?: SideChatOpenOptions): Promise<SideChatView>;
  sideChatConfigure?(parentSessionId: string, sideChatId: string, update: SideChatConfigUpdate): Promise<SideChatView>;
  sideChatClose?(sideChatId: string): Promise<void>;
  peerHostSnapshot?(): Promise<PeerHostSnapshot>;
  peerHostDelegateSession?(input: PeerHostDelegatedInput): Promise<PeerDelegatedSessionView>;
  peerHostDelegatedSessionStatus?(sessionId: string): PeerDelegatedSessionStatusView | Promise<PeerDelegatedSessionStatusView>;
  peerHostAbortDelegatedSession?(sessionId: string): Promise<{ ok: true; state: PeerDelegatedSessionState }>;
  peerHostApproveDelegatedSession?(sessionId: string, input: PeerHostApproveInput): Promise<PeerSessionApproveResult>;
  peerFleet?(options?: { force?: boolean }): Promise<FleetSnapshotView>;
  peerJobs?(): WorkflowJobView[] | Promise<WorkflowJobView[]>;
  peerMaterializeJob?(jobId: string, path?: string): Promise<WorkflowJobView>;
  peerCancelJob?(jobId: string): Promise<WorkflowJobView>;
  peerOpenStage?(input: PeerStageOpenInput): Promise<PeerStageOpenResult>;
  peerDelegateSession?(input: Omit<PeerDelegatedSessionInput, "fromMachineName"> & { fromMachineName?: string }): Promise<PeerDelegatedSessionView>;
  peerDelegatedSessionStatus?(peerId: string, sessionId: string): Promise<PeerDelegatedSessionStatusView>;
  peerAbortDelegatedSession?(peerId: string, sessionId: string): Promise<{ ok: true; state: PeerDelegatedSessionState }>;
  peerApproveDelegatedSession?(input: PeerSessionApproveInput): Promise<PeerSessionApproveResult>;
  peerMarkDelegationRead?(peerId: string, sessionId: string): void | Promise<void>;
  onSubscriberCountChange?(count: number): void;
}

export interface Bridge {
  readonly protocolVersion: 7;
  readonly buildId: string;
  readonly url: string;
  publish(event: BridgeEvent): void;
  runPluginTool(pluginId: string, cwd: string, sessionId: string, action: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
  reportError(cause: unknown, context?: DiagnosticFields): string | undefined;
  breadcrumb(category: string, context?: DiagnosticFields): void;
  close(options?: { reconnect?: boolean }): Promise<void>;
}

const COMPRESSIBLE_CONTENT_TYPE_RE = /^(?:text\/|application\/(?:json|javascript)|image\/svg\+xml)/i;
const MIN_GZIP_BYTES = 1024;
const responseContext = new WeakMap<ServerResponse, { req: IncomingMessage; bytes: number }>();

function acceptsGzip(req: IncomingMessage | undefined): boolean {
  const header = req?.headers["accept-encoding"];
  if (typeof header !== "string") return false;
  return /\bgzip\b/i.test(header);
}

function appendVary(existing: string | undefined, token: string): string {
  if (!existing) return token;
  const parts = existing.split(",").map(item => item.trim().toLowerCase());
  return parts.includes(token.toLowerCase()) ? existing : `${existing}, ${token}`;
}

function sendPayload(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: Buffer,
  precompressedGzip?: Buffer,
): void {
  const contentType = headers["Content-Type"] ?? "";
  const compressible = COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType);
  if (compressible) {
    headers.Vary = appendVary(headers.Vary, "Accept-Encoding");
  }
  let out = body;
  if (compressible && body.length >= MIN_GZIP_BYTES && acceptsGzip(req)) {
    const compressed = precompressedGzip ?? gzipSync(body, { level: 1 });
    if (compressed.length < body.length) {
      out = compressed;
      headers["Content-Encoding"] = "gzip";
    }
  }
  const ctx = responseContext.get(res);
  if (ctx) ctx.bytes = out.length;
  res.writeHead(status, headers);
  res.end(out);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  if (typeof body === "object" && body !== null && "error" in body) body = {
    errorCode: status >= 500 ? "server_error" : "validation_error", ...body,
    requestId: res.getHeader("X-Request-ID"), operationId: res.getHeader("X-Operation-ID"),
  };
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const ctx = responseContext.get(res);
  sendPayload(ctx?.req, res, status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, payload);
}

function validPeerIdentifier(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 200) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0") || trimmed.includes("..")) return null;
  return trimmed;
}

function decodePeerSessionSegment(raw: string): string | null {
  if (!raw || raw.includes("/")) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); }
  catch { return null; }
  return validPeerIdentifier(decoded);
}

function peerHttpFailure(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof PeerAdapterClientError) {
    return {
      status: error.status,
      body: { error: error.message, errorCode: error.errorCode ?? error.code },
    };
  }
  if (error && typeof error === "object") {
    const record = error as { status?: unknown; errorCode?: unknown };
    const status = typeof record.status === "number" && Number.isInteger(record.status) && record.status >= 400 && record.status <= 599
      ? record.status
      : undefined;
    const errorCode = typeof record.errorCode === "string" && /^[\w.-]{1,80}$/.test(record.errorCode)
      ? record.errorCode
      : undefined;
    if (status !== undefined && errorCode !== undefined) {
      return {
        status,
        body: { error: error instanceof Error ? error.message : "Peer operation failed", errorCode },
      };
    }
  }
  const fallback = hostedHttpFailure(error);
  return { status: fallback.status, body: fallback.body as Record<string, unknown> };
}

function parseOptionalBoundedString(value: unknown, maxLength: number): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLength || value.includes("\0")) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseApprovalFields(body: Record<string, unknown>): PeerHostApproveInput | null {
  const approvalKind = body.approvalKind;
  if (approvalKind !== "interaction" && approvalKind !== "hosted_execute") return null;
  const requestId = validPeerIdentifier(body.requestId);
  if (!requestId) return null;
  if (typeof body.allow !== "boolean") return null;
  const pluginId = parseOptionalBoundedString(body.pluginId, 200);
  if (pluginId === null) return null;
  return {
    approvalKind,
    requestId,
    allow: body.allow,
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...("value" in body && body.value !== undefined ? { value: body.value } : {}),
  };
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatServicePortsHeader(
  ports: ReadonlyArray<{ port: number; companionPort?: number }> | undefined,
): string | null {
  if (!ports?.length) return null;
  const formatted: string[] = [];
  for (const entry of ports) {
    if (!Number.isSafeInteger(entry.port) || entry.port < 1 || entry.port > 65535) continue;
    if (
      entry.companionPort !== undefined
      && Number.isSafeInteger(entry.companionPort)
      && entry.companionPort >= 1
      && entry.companionPort <= 65535
    ) {
      formatted.push(`${entry.port}:${entry.companionPort}`);
    } else {
      formatted.push(String(entry.port));
    }
  }
  return formatted.length ? formatted.join(",") : null;
}

async function readPeerJsonObject(req: IncomingMessage, res: ServerResponse, message: string, limit = 64 * 1024): Promise<Record<string, unknown> | null> {
  let rawBody: unknown;
  try { rawBody = await readJson(req, limit); }
  catch (error) {
    const tooLarge = error instanceof Error && error.message === "请求内容过大";
    json(res, tooLarge ? 413 : 400, { error: message });
    return null;
  }
  if (!isRecordObject(rawBody)) {
    json(res, 400, { error: message });
    return null;
  }
  return rawBody;
}

async function readOptionalPeerJsonObject(
  req: IncomingMessage,
  res: ServerResponse,
  message: string,
  limit = 64 * 1024,
): Promise<Record<string, unknown> | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) {
      json(res, 413, { error: message });
      return null;
    }
    chunks.push(bytes);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let rawBody: unknown;
  try { rawBody = JSON.parse(text); }
  catch {
    json(res, 400, { error: message });
    return null;
  }
  if (!isRecordObject(rawBody)) {
    json(res, 400, { error: message });
    return null;
  }
  return rawBody;
}

function authorized(req: IncomingMessage, token: Buffer): boolean {
  const candidate = req.headers.authorization;
  if (typeof candidate !== "string" || !candidate.startsWith("Bearer ")) return false;
  const presented = Buffer.from(candidate.slice(7), "utf8");
  return presented.length === token.length && timingSafeEqual(presented, token);
}

async function readJson(req: IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new Error("请求内容过大");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readAttachment(req: IncomingMessage): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_ATTACHMENT_BYTES) throw new Error("文件超过 20 MB");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

// Docker can publish the container port as a different host port. Accept the
// browser's loopback authority, not an arbitrary Host or a forwarded header.
function publishedLoopbackOrigin(authority: string | undefined): string | undefined {
  if (!authority || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(authority)) return undefined;
  try { return new URL(`http://${authority}`).origin; } catch { return undefined; }
}

async function serveHostedWorkspaceAsset(
  hosted: HostedBridgeHandlers | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  rawPath: string,
): Promise<void> {
  const isHead = req.method === "HEAD";
  const baseHeaders: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": HOSTED_WORKSPACE_ASSET_CSP,
  };
  const replyError = (status: number, error: string, extraHeaders: Record<string, string> = {}) => {
    const headers = { ...baseHeaders, ...extraHeaders };
    if (isHead) {
      res.writeHead(status, headers);
      res.end();
      return;
    }
    res.writeHead(status, { ...headers, "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error }));
  };
  if (!hosted?.workspaceAsset) {
    replyError(404, "插件工作区资源不存在");
    return;
  }
  let opened: HostedWorkspaceAssetStream | null;
  try {
    opened = await hosted.workspaceAsset(rawPath);
  } catch (error) {
    const detail = hostedHttpFailure(error);
    const status = detail.status === 400 || detail.status === 403 ? detail.status : 404;
    const message = detail.status === 400 ? "插件工作区路径无效" : detail.status === 403 ? "插件工作区资源访问被拒绝" : "插件工作区资源不可用";
    replyError(status, message);
    return;
  }
  if (!opened) {
    replyError(404, "插件工作区资源不存在");
    return;
  }
  const rangeHeader = req.headers.range;
  let start = 0;
  let end = opened.size - 1;
  let status = 200;
  const responseHeaders: Record<string, string> = {
    ...baseHeaders,
    "Content-Type": opened.mime,
  };
  if (rangeHeader !== undefined) {
    const range = parseByteRange(rangeHeader, opened.size);
    if (!range.ok) {
      await opened.handle.close().catch(() => {});
      res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${opened.size}` });
      res.end();
      return;
    }
    start = range.start;
    end = range.end;
    status = 206;
    responseHeaders["Content-Range"] = `bytes ${start}-${end}/${opened.size}`;
    responseHeaders["Content-Length"] = String(end - start + 1);
  } else {
    responseHeaders["Content-Length"] = String(opened.size);
  }
  if (isHead || opened.size === 0) {
    await opened.handle.close().catch(() => {});
    res.writeHead(status, responseHeaders);
    res.end();
    return;
  }
  res.writeHead(status, responseHeaders);
  const stream = opened.handle.createReadStream({ start, end, autoClose: true });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    stream.destroy();
    void opened.handle.close().catch(() => {});
  };
  res.once("close", () => {
    if (!res.writableEnded) cleanup();
  });
  stream.once("error", () => {
    cleanup();
    if (!res.destroyed) res.destroy();
  });
  stream.pipe(res);
}

async function listen(server: Server, requestedPort: number, listenHost: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, listenHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("无法确定监听端口");
  return address.port;
}

export async function startBridge(host: BridgeHost, webRoot: string, telemetry = new NodeTelemetry(), options: { pluginSettingsFile?: string; localFileGrant?: { platform: FileActionPlatform; key: Buffer }; versionCheckTimeoutMs?: number } = {}): Promise<Bridge> {
  const listenHost = process.env.PI_WEBAPP_LISTEN_HOST || "127.0.0.1";
  const portSetting = process.env.PI_WEBAPP_LISTEN_PORT ?? "";
  const fixedPort = portSetting ? Number(portSetting) : undefined;
  const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;
  if (listenHost !== "127.0.0.1" && listenHost !== "0.0.0.0") {
    await telemetry.close();
    throw new Error("PI_WEBAPP_LISTEN_HOST 必须是 127.0.0.1 或 0.0.0.0");
  }
  if (fixedPort !== undefined && (/\D/.test(portSetting) || !validPort(fixedPort))) {
    await telemetry.close();
    throw new Error("PI_WEBAPP_LISTEN_PORT 必须是 1–65535 之间的整数");
  }
  telemetry.setState({ piVersion: VERSION });
  const fixedToken = process.env.PI_WEBAPP_RESTART_TOKEN;
  const tokenText = fixedToken && /^[A-Za-z0-9_-]{32}$/.test(fixedToken) ? fixedToken : randomBytes(24).toString("base64url");
  const token = Buffer.from(tokenText);
  const pickerKind = directoryPickerKind();
  const perfMonitor = new ServerPerfMonitor({
    onWarning: (cause, fields) => {
      telemetry.capture(cause, { ...fields, piVersion: VERSION });
    },
  });
  const streams = new EventSubscribers(
    (count) => host.onSubscriberCountChange?.(count),
    (eventType, byteLength, subscriberCount) => perfMonitor.recordBroadcast(eventType, byteLength, subscriberCount),
  );
  const preferences = new PluginPreferences(options.pluginSettingsFile ?? join(getAgentDir(), "pi-web", "plugins.json"));
  try { await preferences.load(); } catch (error) { await telemetry.close(); throw error; }
  const selectionRefKeyFile = join(dirname(options.pluginSettingsFile ?? join(getAgentDir(), "pi-web", "plugins.json")), "selection-ref-key");
  const selectionRefs = new SelectionRefService({ keyFile: selectionRefKeyFile });
  const lookupSelectionRefPolicy = (pluginId: string): SelectionRefPluginPolicy => host.hosted?.selectionRefPolicy?.(pluginId) ?? { available: false, authorized: false };
  const pluginRegistry = new ServerPluginRegistry(
    builtinServerPlugins({
      hub: {
        onRemotePolicyChanged: () => {
          if (host.peerFleet) void Promise.resolve(host.peerFleet({ force: true })).catch(() => {});
        },
      },
    }),
    preferences,
  );
  const externalCatalog = async () => await host.plugins?.() ?? { plugins: [], errors: [] };
  const pluginState = () => ({ type: "plugin_state" as const, disabled: pluginRegistry.plugins.filter(plugin => !preferences.enabled(plugin.metadata.id)).map(plugin => plugin.metadata.id) });
  const publishPluginState = () => streams.publish(pluginState());
  const attachments = new Map<string, UploadedAttachment>();
  const logins = new ProviderLoginController((cause, context) => telemetry.capture(cause, context));
  const meta = (): SessionMeta => host.sessionMeta ? host.sessionMeta() : host.snapshot();
  const runtimeActivity = () => {
    const currentIdle = (() => { try { return meta().idle; } catch { return false; } })();
    const busyWorkspaces = (() => { try { return (host.busyGitWorkspaces?.() ?? []).length; } catch { return 1; } })();
    const hasPluginBlocker = (() => {
      try { return Boolean(pluginRegistry.restartBlocker() ?? pluginRegistry.restartConfirmations()[0]); }
      catch { return true; }
    })();
    const hasActiveHostedViews = (() => {
      try { return host.hosted?.hasActiveViews?.() ?? false; }
      catch { return true; }
    })();
    const hasActiveHostedJobs = (() => {
      try { return host.hosted?.hasActiveJobs?.() ?? false; }
      catch { return true; }
    })();
    const activeLogins = Boolean(logins.getActive());
    const subscriberCount = streams.size;
    const busy = !currentIdle || busyWorkspaces > 0 || hasPluginBlocker || hasActiveHostedViews || hasActiveHostedJobs || activeLogins || restarting || stagingInBridge;
    return { idle: !busy, currentIdle, busyWorkspaces, hasPluginBlocker, hasActiveHostedViews, hasActiveHostedJobs, activeLogins, subscriberCount };
  };
  const remember = (session: SessionView) => telemetry.setState({ nodeVersion: process.version, platform: process.platform, session: telemetry.session(session.sessionId), idle: session.idle, model: session.model, thinkingLevel: session.thinkingLevel, messageCount: session.messages.length });
  const versionTimeoutMs = options.versionCheckTimeoutMs ?? 3000;
  const probeVersionIo = async (route: string, correlation: ErrorCorrelation): Promise<{ stalled: true; activity: ReturnType<typeof runtimeActivity> } | { stalled: false; current: string | null }> => {
    if (!host.selfUpdate?.runningVersion) return { stalled: false, current: null };
    const timeoutSentinel = Symbol("io_stalled");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = host.selfUpdate.runningVersion();
      void pending.catch(() => {});
      const current = await Promise.race([
        pending,
        new Promise<typeof timeoutSentinel>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(timeoutSentinel), versionTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (current === timeoutSentinel) {
        const activity = runtimeActivity();
        console.error(JSON.stringify({ timestamp: new Date().toISOString(), event: "bridge_health_io_stalled", level: "error", pid: process.pid, timeoutMs: versionTimeoutMs, idle: activity.idle, subscriberCount: activity.subscriberCount }));
        telemetry.breadcrumb("health_io_stalled", { ...correlation, route, timeoutMs: versionTimeoutMs, idle: activity.idle });
        return { stalled: true, activity };
      }
      return { stalled: false, current };
    } finally {
      clearTimeout(timer);
    }
  };
  const replyIoStalled = (res: ServerResponse, activity: ReturnType<typeof runtimeActivity>, error: string) => {
    json(res, 503, { error, code: "io_stalled", idle: activity.idle, subscriberCount: activity.subscriberCount });
  };
  const nativeGrant = listenHost === "127.0.0.1" ? options.localFileGrant : undefined;
  const UPDATE_IDLE_DEBOUNCE_MS = 2_000;
  const UPDATE_SCHEDULE_POLL_MS = 250;
  interface UpdateTarget { channel: UpdateChannel; version: string; allowDowngrade?: boolean }
  interface CachedPreparedUpdate { version: string; channel?: UpdateChannel; allowDowngrade?: boolean; prepared: PreparedUpdate }
  interface ScheduledUpdateState { version: string; target?: UpdateTarget; blockers: UpdateBlocker[]; canForce: boolean; prepared?: PreparedUpdate; awaitingConfirm?: boolean }
  interface ActivePrepareState { channel?: UpdateChannel; version?: string; allowDowngrade?: boolean; resolvedChannel?: UpdateChannel; resolvedVersion?: string; epoch: number; force: boolean; promise: Promise<PreparedUpdate> }

  let origin = "";
  let closed = false;
  let restarting = false;
  let stagingInBridge = false;
  let scheduledUpdate: ScheduledUpdateState | null = null;
  let cachedPrepared: CachedPreparedUpdate | null = null;
  let activePrepare: ActivePrepareState | null = null;
  let pendingActivation: { force: boolean; epoch: number } | null = null;
  let lastStagingError: string | undefined;
  let scheduleEpoch = 0;
  let idleSince: number | null = null;
  let scheduleTimer: ReturnType<typeof setTimeout> | undefined;
  let activatingSchedule = false;

  const canForceBlockers = (blockers: readonly UpdateBlocker[]) =>
    blockers.length > 0 && blockers.every(b => b.kind === "terminal");
  const sameBlockers = (a: readonly UpdateBlocker[], b: readonly UpdateBlocker[]) =>
    a.length === b.length && a.every((item, i) => item.kind === b[i]!.kind && item.message === b[i]!.message);
  const matchesTarget = (
    candidate: { version: string; channel?: UpdateChannel; downgrade?: boolean },
    target?: UpdateTarget,
  ) => {
    if (!target) return !candidate.downgrade;
    return candidate.version === target.version
      && (!candidate.channel || candidate.channel === target.channel)
      && Boolean(candidate.downgrade) === Boolean(target.allowDowngrade);
  };
  const matchesActivePrepare = (active: ActivePrepareState, target?: UpdateTarget) => {
    if (!target) return !active.allowDowngrade;
    if (Boolean(target.allowDowngrade) !== Boolean(active.allowDowngrade)) return false;
    if (active.channel === undefined && active.version === undefined) {
      return active.resolvedVersion === undefined || (active.resolvedVersion === target.version && (!active.resolvedChannel || active.resolvedChannel === target.channel));
    }
    return (active.channel === target.channel && active.version === target.version)
      || (active.resolvedChannel === target.channel && active.resolvedVersion === target.version);
  };
  const collectUpdateBlockers = (): UpdateBlocker[] => {
    const blockers: UpdateBlocker[] = [];
    const currentIdle = (() => { try { return meta().idle; } catch { return false; } })();
    if (!currentIdle) blockers.push({ kind: "chat", message: "当前聊天仍在运行" });
    const busyWorkspaces = (() => { try { return host.busyGitWorkspaces?.() ?? []; } catch { return ["unknown"]; } })();
    if (busyWorkspaces.length > 0) {
      blockers.push({ kind: "chat", message: `有 ${busyWorkspaces.length} 个后台聊天任务仍在运行` });
    }
    const pluginBlocker = (() => {
      try { return pluginRegistry.restartBlocker(); }
      catch { return "插件操作正在进行，请完成后再升级"; }
    })();
    if (pluginBlocker) blockers.push({ kind: "plugin_write", message: pluginBlocker });
    if (logins.getActive()) blockers.push({ kind: "login", message: "登录流程正在进行中" });
    const hasJobs = (() => {
      try { return host.hosted?.hasActiveJobs?.() ?? false; }
      catch { return true; }
    })();
    if (hasJobs) blockers.push({ kind: "workflow_job", message: "后台工作流任务正在运行" });
    const confirmations = (() => {
      try { return pluginRegistry.restartConfirmations(); }
      catch { return ["插件资源尚未确认关闭"]; }
    })();
    for (const message of confirmations) blockers.push({ kind: "terminal", message });
    return blockers;
  };
  const enrichUpdateStatus = (raw: UpdateStatus): UpdateStatus => {
    const next: UpdateStatus = { ...raw };
    if (scheduledUpdate) {
      next.scheduled = {
        version: scheduledUpdate.version,
        blockers: scheduledUpdate.blockers,
        canForce: scheduledUpdate.canForce,
      };
    } else {
      delete next.scheduled;
    }
    if (restarting) next.stage = "restarting";
    else if (scheduledUpdate) next.stage = "scheduled";
    else if (stagingInBridge) next.stage = "staging";
    else if (!next.stage) next.stage = next.stagedVersion ? "ready" : "idle";
    if (lastStagingError && !next.backgroundError) next.backgroundError = lastStagingError;
    return next;
  };
  const readCachedUpdateStatus = async (knownCurrent?: string | null): Promise<UpdateStatus> => {
    if (!host.selfUpdate) return { current: "", latest: null, available: false, canRestart: false, reason: "当前扩展不支持在线升级", stage: "idle" };
    if (host.selfUpdate.status) return enrichUpdateStatus(await host.selfUpdate.status());
    const current = knownCurrent ?? await host.selfUpdate.runningVersion().catch(() => "");
    return enrichUpdateStatus({
      current,
      latest: cachedPrepared?.version ?? scheduledUpdate?.version ?? null,
      available: Boolean(cachedPrepared || scheduledUpdate),
      canRestart: true,
      ...(cachedPrepared ? { stagedVersion: cachedPrepared.version } : {}),
    });
  };
  const stopScheduleTimer = () => {
    if (scheduleTimer) {
      clearTimeout(scheduleTimer);
      scheduleTimer = undefined;
    }
  };
  const clearSchedule = (bumpEpoch = false) => {
    if (bumpEpoch) scheduleEpoch++;
    scheduledUpdate = null;
    pendingActivation = null;
    idleSince = null;
    stopScheduleTimer();
  };
  const emitUpdateState = async () => {
    if (closed || !host.selfUpdate) return;
    try {
      const status = await readCachedUpdateStatus();
      if (!closed) streams.publish({ type: "update_state", status });
    } catch {
      if (closed) return;
      if (scheduledUpdate || restarting || stagingInBridge || lastStagingError) {
        streams.publish({
          type: "update_state",
          status: enrichUpdateStatus({
            current: "",
            latest: scheduledUpdate?.version ?? cachedPrepared?.version ?? null,
            available: Boolean(scheduledUpdate || cachedPrepared),
            canRestart: true,
            ...(cachedPrepared ? { stagedVersion: cachedPrepared.version } : {}),
          }),
        });
      }
    }
  };
  const armScheduleTimer = (delayMs = UPDATE_SCHEDULE_POLL_MS) => {
    if (closed || restarting || !scheduledUpdate) {
      stopScheduleTimer();
      return;
    }
    stopScheduleTimer();
    scheduleTimer = setTimeout(() => {
      scheduleTimer = undefined;
      void tickScheduledUpdate();
    }, delayMs);
    scheduleTimer.unref?.();
  };
  const performRestart = async (
    prepared: PreparedUpdate,
    options: { force: boolean; target?: UpdateTarget },
  ): Promise<{ ok: true; status: "restarting"; version: string } | { ok: false; status: "scheduled"; version: string; blockers: UpdateBlocker[]; canForce: boolean } | { ok: false; status: "confirm"; error: string }> => {
    if (!host.selfUpdate) throw new Error("当前扩展不支持在线升级");
    let blockers = collectUpdateBlockers();
    if (blockers.length > 0 && canForceBlockers(blockers) && options.force) {
      await pluginRegistry.releaseForRestart();
      blockers = collectUpdateBlockers();
    }
    if (blockers.length > 0) {
      const canForce = canForceBlockers(blockers);
      scheduledUpdate = { version: prepared.version, target: options.target, blockers, canForce, prepared };
      pendingActivation = null;
      idleSince = null;
      armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
      await emitUpdateState();
      return { ok: false, status: "scheduled", version: prepared.version, blockers, canForce };
    }
    restarting = true;
    lastStagingError = undefined;
    clearSchedule(true);
    await emitUpdateState();
    try {
      await host.selfUpdate.requestRestart(prepared, { force: options.force });
      return { ok: true, status: "restarting", version: prepared.version };
    } catch (error) {
      restarting = false;
      const code = (error as { code?: unknown })?.code;
      if (!options.force && (code === "view_barrier" || code === "drain_pending")) {
        const message = "部分插件视图未确认保存（未保存内容会保留在插件视图恢复记录中），插件后台任务也可能被中断";
        scheduledUpdate = {
          version: prepared.version,
          target: options.target,
          blockers: [{ kind: "terminal", message }],
          canForce: true,
          prepared,
          awaitingConfirm: true,
        };
        stopScheduleTimer();
        idleSince = null;
        await emitUpdateState();
        return { ok: false, status: "confirm", error: message };
      }
      cachedPrepared = null;
      lastStagingError = error instanceof Error ? error.message : String(error);
      await emitUpdateState();
      throw error;
    }
  };
  const tickScheduledUpdate = async () => {
    if (closed || restarting || !scheduledUpdate || scheduledUpdate.awaitingConfirm) {
      stopScheduleTimer();
      return;
    }
    if (activatingSchedule) {
      armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
      return;
    }
    const blockers = collectUpdateBlockers();
    const canForce = canForceBlockers(blockers);
    if (blockers.length > 0) {
      const changed = scheduledUpdate.canForce !== canForce || !sameBlockers(scheduledUpdate.blockers, blockers);
      idleSince = null;
      scheduledUpdate.blockers = blockers;
      scheduledUpdate.canForce = canForce;
      if (changed) await emitUpdateState();
      armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
      return;
    }
    const now = Date.now();
    if (idleSince === null) {
      idleSince = now;
      const changed = scheduledUpdate.blockers.length > 0 || scheduledUpdate.canForce;
      scheduledUpdate.blockers = [];
      scheduledUpdate.canForce = false;
      if (changed) await emitUpdateState();
      armScheduleTimer(Math.min(UPDATE_SCHEDULE_POLL_MS, UPDATE_IDLE_DEBOUNCE_MS));
      return;
    }
    const elapsed = now - idleSince;
    if (elapsed < UPDATE_IDLE_DEBOUNCE_MS) {
      armScheduleTimer(Math.max(10, Math.min(UPDATE_SCHEDULE_POLL_MS, UPDATE_IDLE_DEBOUNCE_MS - elapsed)));
      return;
    }
    const targetSchedule = scheduledUpdate;
    const epoch = scheduleEpoch;
    activatingSchedule = true;
    try {
      let prepared = targetSchedule.prepared;
      if (!prepared && cachedPrepared && matchesTarget({ version: cachedPrepared.version, channel: cachedPrepared.channel, downgrade: cachedPrepared.allowDowngrade }, targetSchedule.target)) {
        prepared = cachedPrepared.prepared;
      }
      if (!prepared) {
        if (activePrepare) {
          armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
          return;
        }
        if (!host.selfUpdate) return;
        prepared = await host.selfUpdate.prepare(targetSchedule.target);
        if (closed || restarting || epoch !== scheduleEpoch || !scheduledUpdate) return;
        cachedPrepared = {
          version: prepared.version,
          channel: targetSchedule.target?.channel,
          allowDowngrade: targetSchedule.target?.allowDowngrade,
          prepared,
        };
        scheduledUpdate.prepared = prepared;
      }
      // Rapid idle/busy oscillation guard: re-verify zero blockers immediately before handoff.
      const finalBlockers = collectUpdateBlockers();
      if (finalBlockers.length > 0) {
        idleSince = null;
        scheduledUpdate.blockers = finalBlockers;
        scheduledUpdate.canForce = canForceBlockers(finalBlockers);
        await emitUpdateState();
        armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
        return;
      }
      await performRestart(prepared, { force: false, target: targetSchedule.target });
    } catch (error) {
      if (!closed && !restarting) {
        lastStagingError = error instanceof Error ? error.message : String(error);
        if (!isExpectedError(error)) telemetry.capture(error, { route: "/api/update", method: "POST", stage: "scheduled_update" });
        if (scheduledUpdate && !scheduledUpdate.canForce) clearSchedule(true);
        await emitUpdateState();
      }
    } finally {
      activatingSchedule = false;
      if (!closed && !restarting && scheduledUpdate) armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
    }
  };
  const startOrCoalescePrepare = (
    target: UpdateTarget | undefined,
    force: boolean,
    cachedStatus: UpdateStatus | null,
    correlation: ErrorCorrelation,
  ): { coalesced: boolean; error?: string } => {
    if (activePrepare) {
      if (!matchesActivePrepare(activePrepare, target)) return { coalesced: false, error: "升级准备正在进行中" };
      if (force) activePrepare.force = true;
      if (pendingActivation) pendingActivation.force = pendingActivation.force || force;
      return { coalesced: true };
    }
    const epoch = scheduleEpoch;
    lastStagingError = undefined;
    stagingInBridge = true;
    const promise = host.selfUpdate!.prepare(target);
    activePrepare = {
      channel: target?.channel,
      version: target?.version,
      allowDowngrade: target?.allowDowngrade,
      resolvedChannel: cachedStatus?.channel,
      resolvedVersion: cachedStatus?.latest ?? cachedStatus?.stagedVersion ?? undefined,
      epoch,
      force,
      promise,
    };
    void promise.then(async (prepared) => {
      const isCurrent = activePrepare?.epoch === epoch;
      const effectiveForce = isCurrent ? (activePrepare?.force ?? force) : force;
      if (isCurrent) {
        activePrepare = null;
        stagingInBridge = false;
      }
      if (closed || restarting || epoch !== scheduleEpoch) return;
      lastStagingError = undefined;
      cachedPrepared = {
        version: prepared.version,
        channel: target?.channel ?? cachedStatus?.channel,
        allowDowngrade: target?.allowDowngrade,
        prepared,
      };
      if (scheduledUpdate) {
        scheduledUpdate.prepared = prepared;
        scheduledUpdate.version = prepared.version;
        const blockers = collectUpdateBlockers();
        if (blockers.length > 0) {
          const canForce = canForceBlockers(blockers);
          if (canForce && effectiveForce) {
            await performRestart(prepared, { force: true, target }).catch((error) => {
              if (!closed && !isExpectedError(error)) {
                telemetry.capture(error, { ...correlation, route: "/api/update", method: "POST", stage: "update_restart" });
              }
            });
            return;
          }
          idleSince = null;
          scheduledUpdate.blockers = blockers;
          scheduledUpdate.canForce = canForce;
          armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
          await emitUpdateState();
          return;
        }
        if (idleSince === null) idleSince = Date.now();
        scheduledUpdate.blockers = [];
        scheduledUpdate.canForce = false;
        armScheduleTimer(Math.min(UPDATE_SCHEDULE_POLL_MS, UPDATE_IDLE_DEBOUNCE_MS));
        await emitUpdateState();
        return;
      }
      if (pendingActivation && pendingActivation.epoch === epoch) {
        const activateForce = pendingActivation.force || effectiveForce;
        pendingActivation = null;
        await performRestart(prepared, { force: activateForce, target }).catch((error) => {
          if (!closed && !isExpectedError(error)) {
            telemetry.capture(error, { ...correlation, route: "/api/update", method: "POST", stage: "update_restart" });
          }
        });
        return;
      }
      await emitUpdateState();
    }, async (error) => {
      const stale = closed || restarting || epoch !== scheduleEpoch;
      if (activePrepare?.epoch === epoch) {
        activePrepare = null;
        stagingInBridge = false;
      }
      if (stale) return;
      pendingActivation = null;
      if (scheduledUpdate && !scheduledUpdate.prepared) clearSchedule(false);
      lastStagingError = error instanceof Error ? error.message : String(error);
      if (!isExpectedError(error)) {
        telemetry.capture(error, { ...correlation, route: "/api/update", method: "POST", stage: "update_prepare" });
      }
      await emitUpdateState();
    });
    return { coalesced: true };
  };
  const webAssets = await WebAssetStore.create(webRoot);
  const server = createServer(async (req, res) => {
    const styleNonce = randomBytes(18).toString("base64");
    const validId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);
    const requestId = validId(req.headers["x-request-id"]) ? req.headers["x-request-id"] : randomUUID();
    const correlation = { requestId, operationId: validId(req.headers["x-operation-id"]) ? req.headers["x-operation-id"] : undefined };
    res.setHeader("X-Request-ID", requestId);
    if (correlation.operationId) res.setHeader("X-Operation-ID", correlation.operationId);
    let path = "/";
    const started = performance.now();
    const reqCtx = { req, bytes: 0 };
    responseContext.set(res, reqCtx);
    const fail = (cause: unknown, status: number, message: string) => {
      const expected = isExpectedError(cause);
      const diagnostic = !expected && isContentOperation(path) ? opaqueError(cause, "Agent or provider operation failed") : cause;
      const errorId = telemetry.capture(diagnostic, { ...correlation, route: path, method: req.method, status, stage: "http" });
      json(res, status, { error: message, errorId, errorReported: telemetry.enabled, errorCode: isExpectedError(cause) ? "validation_error" : "unexpected_error" });
    };
    res.once("finish", () => {
      const durationMs = performance.now() - started;
      perfMonitor.recordHttp(req.method ?? "GET", path, res.statusCode, durationMs, reqCtx.bytes);
      if (!path.startsWith("/api/telemetry/")) telemetry.breadcrumb("request", { ...correlation, route: path, method: req.method, status: res.statusCode, durationMs: Math.round(durationMs) });
    });
    try {
      const browserOrigin = listenHost === "0.0.0.0" ? publishedLoopbackOrigin(req.headers.host) : origin;
      if (browserOrigin === undefined) { json(res, 403, { error: "主机地址不匹配" }); return; }
      const originMatches = req.headers.origin === undefined || req.headers.origin === browserOrigin;
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Security-Policy", `default-src 'self'; script-src 'self'; style-src 'self' 'nonce-${styleNonce}'; style-src-attr 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'self' http://127.0.0.1:*`);
      try {
        path = new URL(req.url ?? "/", origin).pathname;
      } catch {
        json(res, 400, { error: "请求地址无效" });
        return;
      }
      if (req.method === "GET" && (path === "/" || path.startsWith("/assets/"))) {
        let loaded: Awaited<ReturnType<WebAssetStore["read"]>>;
        try {
          loaded = await webAssets.read(path);
        } catch (cause) {
          fail(cause, 500, "页面文件不可用");
          return;
        }
        if (loaded) {
          const { asset, bytes, gzip } = loaded;
          // Vite content-hashed static bundles under /assets/ are immutable; HTML (fresh per-request CSP nonce) and unhashed files stay no-store.
          const immutableAsset = /^\/assets\/.+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|ttf)$/.test(path);
          const headers: Record<string, string> = {
            "Content-Type": asset.type,
            "Cache-Control": immutableAsset ? "private, max-age=31536000, immutable" : "no-store",
          };
          // Sandboxed preview frames (opaque `null` origin) load static ESM assets from `/assets/`.
          // Always emit `Vary: Origin` on `/assets/` so cached same-origin bundles are never reused
          // for `Origin: null` frames without `Access-Control-Allow-Origin: null`.
          if (path.startsWith("/assets/")) {
            headers.Vary = "Origin";
            if (req.headers.origin === "null") headers["Access-Control-Allow-Origin"] = "null";
          }
          const body = path === "/"
            ? Buffer.from(bytes.toString("utf8").replace("<head>", `<head><meta name="pi-style-nonce" content="${styleNonce}">`), "utf8")
            : bytes;
          sendPayload(req, res, 200, headers, body, path === "/" ? undefined : gzip);
          return;
        }
      }
      if (req.method === "GET" && path === HTML_SANDBOX_PATH) {
        res.setHeader("Content-Security-Policy", HTML_SANDBOX_CSP);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(HTML_SANDBOX_DOCUMENT);
        return;
      }
      if (req.method === "GET" && path === MERMAID_RENDERER_PATH) {
        res.setHeader("Content-Security-Policy", mermaidRendererCsp(browserOrigin));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(MERMAID_RENDERER_DOCUMENT);
        return;
      }
      if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/hosted-plugins/")) {
        const rawTarget = req.url ?? "/";
        const rawPath = rawTarget.startsWith("/") ? rawTarget.split(/[?#]/, 1)[0]! : path;
        if (isHostedWorkspaceAssetPath(rawPath)) {
          await serveHostedWorkspaceAsset(host.hosted, req, res, rawPath);
          return;
        }
        if (req.method !== "GET") { json(res, 404, { error: "未找到" }); return; }
        try {
          const asset = await host.hosted?.asset(path);
          if (!asset) { json(res, 404, { error: "插件资源不存在" }); return; }
          // Only capability-qualified local v2 documents may be framed. Parent CSP is unchanged.
          // Per-plugin policy (e.g. reviewed 'wasm-unsafe-eval'); default is the historical hosted CSP.
          // URLs are capability-scoped and content-addressed by the package's SHA-256 digest, so private immutable caching is safe.
          res.setHeader("Content-Security-Policy", asset.csp ?? HOSTED_FRAME_CSP);
          const servicePortsHeader = formatServicePortsHeader(asset.servicePorts);
          if (servicePortsHeader) res.setHeader("X-Pi-Hosted-Service-Ports", servicePortsHeader);
          sendPayload(req, res, 200, { "Content-Type": asset.mime, "Cache-Control": "private, max-age=31536000, immutable" }, Buffer.from(asset.bytes));
        } catch { json(res, 404, { error: "插件资源不可用" }); }
        return;
      }
      if (req.method === "GET" && path.startsWith("/plugins/")) {
        try {
          const pluginAsset = await host.pluginAsset?.(req.url ?? path);
          if (!pluginAsset) { json(res, 404, { error: "插件资源不存在" }); return; }
          sendPayload(req, res, 200, { "Content-Type": pluginAsset.type, "Cache-Control": "no-store" }, Buffer.from(pluginAsset.bytes));
        } catch (cause) { fail(cause, 404, "插件资源不可用"); }
        return;
      }
      if (!path.startsWith("/api/")) {
        json(res, 404, { error: "未找到" });
        return;
      }
      if (!authorized(req, token)) {
        json(res, 401, { error: "访问令牌无效" });
        return;
      }
      const localFileAllowed = () => !!nativeGrant
        && originMatches && req.headers.host === new URL(origin).host && req.socket.remoteAddress === "127.0.0.1"
        && matchesLocalFileGrant(nativeGrant.key, tokenText, req.headers[localFileActionHeader.toLowerCase()]);
      if (req.method === "GET" && path === localFileActionRoute) {
        if (nativeGrant && localFileAllowed()) json(res, 200, { platform: nativeGrant.platform });
        else json(res, 403, { error: "系统文件操作仅限已授权的本机桌面" });
        return;
      }
      if (req.method === "GET" && path === "/api/hosted-plugins") {
        try { json(res, 200, await hostedApi(host.hosted, path, undefined)); }
        catch (error) { const result = hostedHttpFailure(error); json(res, result.status, result.body); }
        return;
      }
      if (req.method === "GET" && path === "/api/hosted-plugins/discover") {
        try {
          const sp = new URL(req.url ?? "/", origin).searchParams;
          const sizeRaw = sp.get("size");
          const fromRaw = sp.get("from");
          const size = sizeRaw !== null && /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : undefined;
          const from = fromRaw !== null && /^\d+$/.test(fromRaw) ? Number(fromRaw) : undefined;
          json(res, 200, await hostedApi(host.hosted, path, {
            ...(sp.has("q") ? { q: sp.get("q") ?? "" } : {}),
            ...(sp.has("category") ? { category: sp.get("category") ?? "" } : {}),
            ...(sp.has("source") ? { source: sp.get("source") ?? "" } : {}),
            ...(size !== undefined ? { size } : {}),
            ...(from !== undefined ? { from } : {}),
            ...(sp.get("refresh") === "1" || sp.get("refresh") === "true" ? { refresh: true } : {}),
          }));
        } catch (error) { const result = hostedHttpFailure(error); json(res, result.status, result.body); }
        return;
      }
      if (req.method === "GET" && path === "/api/hosted-plugins/revisions") {
        try {
          const sp = new URL(req.url ?? "/", origin).searchParams;
          const limitRaw = sp.get("limit");
          const beforeSeqRaw = sp.get("beforeSeq");
          const limit = limitRaw !== null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
          const beforeSeq = beforeSeqRaw !== null && /^\d+$/.test(beforeSeqRaw) ? Number(beforeSeqRaw) : undefined;
          json(res, 200, await hostedApi(host.hosted, path, {
            ...(sp.has("sessionId") ? { sessionId: sp.get("sessionId") ?? "" } : {}),
            ...(sp.has("pluginId") ? { pluginId: sp.get("pluginId") ?? "" } : {}),
            ...(sp.has("entityId") ? { entityId: sp.get("entityId") ?? "" } : {}),
            ...(sp.has("scope") ? { scope: sp.get("scope") ?? "" } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          }));
        } catch (error) { const result = hostedHttpFailure(error); json(res, result.status, result.body); }
        return;
      }
      if (req.method === "GET" && path === "/api/hosted-plugins/tastes") {
        try {
          const sp = new URL(req.url ?? "/", origin).searchParams;
          const limitRaw = sp.get("limit");
          const limit = limitRaw !== null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
          json(res, 200, await hostedApi(host.hosted, path, {
            ...(sp.has("sessionId") ? { sessionId: sp.get("sessionId") ?? "" } : {}),
            ...(sp.has("view") ? { view: sp.get("view") ?? "" } : {}),
            ...(sp.has("plugin") ? { plugin: sp.get("plugin") ?? "" } : {}),
            ...(sp.has("scope") ? { scope: sp.get("scope") ?? "" } : {}),
            ...(sp.get("includeCandidates") === "1" || sp.get("includeCandidates") === "true" ? { includeCandidates: true } : {}),
            ...(sp.get("includeDismissed") === "1" || sp.get("includeDismissed") === "true" ? { includeDismissed: true } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }));
        } catch (error) { const result = hostedHttpFailure(error); json(res, result.status, result.body); }
        return;
      }
      if (req.method === "POST" && HOSTED_API_PATHS.includes(path)) {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        let body: unknown;
        try { body = await readJson(req, 2 * 1024 * 1024); }
        catch (error) { json(res, error instanceof Error && error.message === "请求内容过大" ? 413 : 400, {error:"插件请求内容无效或过大"}); return; }
        try {
          const result = await hostedApi(host.hosted, path, body, { draining: restarting, method: "POST" });
          if (path === "/api/hosted-plugins/action" && isRecordObject(body) && typeof body.pluginId === "string") {
            const servicePortsHeader = formatServicePortsHeader(host.hosted?.pluginServicePorts?.(body.pluginId));
            if (servicePortsHeader) res.setHeader("X-Pi-Hosted-Service-Ports", servicePortsHeader);
          }
          json(res, 200, result);
        }
        catch (error) { const result = hostedHttpFailure(error); json(res, result.status, result.body); }
        return;
      }
      if (path === "/api/workspace-assets/blobs/check" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        let body: unknown;
        try { body = await readJson(req, 256 * 1024); }
        catch (error) { json(res, error instanceof Error && error.message === "请求内容过大" ? 413 : 400, { error: "资产检查请求无效" }); return; }
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          json(res, 400, { error: "资产检查请求无效" });
          return;
        }
        const record = body as Record<string, unknown>;
        const rawSha256s = record.sha256s;
        if (
          !Array.isArray(rawSha256s)
          || rawSha256s.length > 1024
          || !rawSha256s.every((digest): digest is string => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest))
        ) {
          json(res, 400, { error: "无效的 sha256 列表" });
          return;
        }
        if (record.sessionId !== undefined && (typeof record.sessionId !== "string" || !record.sessionId || record.sessionId.length > 200)) {
          json(res, 400, { error: "sessionId 无效" });
          return;
        }
        const sessionId = typeof record.sessionId === "string"
          ? record.sessionId
          : (new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("sessionId") ?? undefined);
        try {
          const result = await host.hosted?.checkWorkspaceBlobs?.(rawSha256s, sessionId);
          if (!result) { json(res, 503, { error: "资产服务不可用" }); return; }
          json(res, 200, result);
        } catch (error) {
          const result = hostedHttpFailure(error);
          json(res, result.status, result.body);
        }
        return;
      }
      if (path.startsWith("/api/workspace-assets/blobs/")) {
        const hash = path.slice("/api/workspace-assets/blobs/".length);
        if (!/^[a-f0-9]{64}$/.test(hash)) { json(res, 400, { error: "无效的 sha256 哈希" }); return; }
        const sessionId = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("sessionId") ?? undefined;
        if (req.method === "GET") {
          let opened: HostedWorkspaceAssetStream | null | undefined;
          try {
            opened = await host.hosted?.openWorkspaceBlob?.(hash, sessionId);
            if (!opened) { json(res, 404, { error: "资产对象不存在" }); return; }
            if (opened.size > MAX_PEER_BLOB_BYTES) {
              const handleToClose = opened.handle;
              opened = null;
              await handleToClose.close().catch(() => {});
              json(res, 413, { error: "资产对象超过大小限制" });
              return;
            }
            const responseHeaders = {
              "Content-Type": opened.mime,
              "Content-Length": String(opened.size),
              "Cache-Control": "private, max-age=31536000, immutable",
              "X-Content-Type-Options": "nosniff",
            };
            if (opened.size === 0) {
              await opened.handle.close().catch(() => {});
              res.writeHead(200, responseHeaders);
              res.end();
              return;
            }
            const stream = opened.handle.createReadStream({ autoClose: true });
            const handle = opened.handle;
            res.writeHead(200, responseHeaders);
            let cleaned = false;
            const cleanup = () => {
              if (cleaned) return;
              cleaned = true;
              stream.destroy();
              void handle.close().catch(() => {});
            };
            res.once("close", () => {
              if (!res.writableEnded) cleanup();
            });
            stream.once("end", () => {
              void handle.close().catch(() => {});
            });
            stream.once("error", () => {
              cleanup();
              if (!res.destroyed) res.destroy();
            });
            stream.pipe(res);
          } catch (error) {
            if (opened && !res.headersSent) void opened.handle.close().catch(() => {});
            const result = hostedHttpFailure(error);
            if (!res.headersSent) json(res, result.status, result.body);
            else if (!res.destroyed) res.destroy();
          }
          return;
        }
        if (req.method === "PUT" || req.method === "POST") {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          if (restarting) { json(res, 409, { error: "更新正在安装或重启，请稍后重试" }); return; }
          try {
            const chunks: Buffer[] = [];
            let total = 0;
            if (Number(req.headers["content-length"] ?? 0) > MAX_PEER_BLOB_BYTES) {
              json(res, 413, { error: "资产对象超过大小限制" });
              return;
            }
            for await (const chunk of req) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              total += buf.length;
              if (total > MAX_PEER_BLOB_BYTES) { json(res, 413, { error: "资产对象超过大小限制" }); return; }
              chunks.push(buf);
            }
            const result = await host.hosted?.putWorkspaceBlob?.(hash, sessionId, Buffer.concat(chunks));
            if (!result) { json(res, 503, { error: "资产服务不可用" }); return; }
            json(res, 200, result);
          } catch (error) {
            const result = hostedHttpFailure(error);
            json(res, result.status, result.body);
          }
          return;
        }
      }
      if (path === "/api/workflow-jobs/dispatch" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        if (restarting) { json(res, 409, { error: "更新正在安装或重启，请稍后重试" }); return; }
        let body: unknown;
        try { body = await readJson(req, 2 * 1024 * 1024); }
        catch (error) { json(res, error instanceof Error && error.message === "请求内容过大" ? 413 : 400, { error: "工作流任务请求无效" }); return; }
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          json(res, 400, { error: "工作流任务请求无效" });
          return;
        }
        try {
          const result = await host.hosted?.workflowJobDispatch?.(body as Record<string, unknown>);
          if (!result) { json(res, 503, { error: "工作流任务服务不可用" }); return; }
          json(res, 200, result);
        } catch (error) {
          const result = hostedHttpFailure(error);
          json(res, result.status, result.body);
        }
        return;
      }
      if (path.startsWith("/api/workflow-jobs/")) {
        const rest = path.slice("/api/workflow-jobs/".length);
        const sessionId = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("sessionId") ?? undefined;
        if (req.method === "POST" && rest.endsWith("/cancel")) {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          const contentType = req.headers["content-type"];
          if (contentType !== undefined && !contentType.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
          if (restarting) { json(res, 409, { error: "更新正在安装或重启，请稍后重试" }); return; }
          const rawJobId = rest.slice(0, -"/cancel".length);
          let jobId: string;
          try { jobId = decodeURIComponent(rawJobId); }
          catch { json(res, 400, { error: "工作流任务 ID 编码无效" }); return; }
          if (!jobId || jobId.includes("/")) { json(res, 400, { error: "工作流任务 ID 无效" }); return; }
          try {
            const result = await host.hosted?.workflowJobCancel?.(jobId, sessionId);
            if (!result) { json(res, 503, { error: "工作流任务服务不可用" }); return; }
            json(res, 200, result);
          } catch (error) {
            const result = hostedHttpFailure(error);
            json(res, result.status, result.body);
          }
          return;
        }
        if (req.method === "GET" && rest && !rest.includes("/")) {
          let jobId: string;
          try { jobId = decodeURIComponent(rest); }
          catch { json(res, 400, { error: "工作流任务 ID 编码无效" }); return; }
          if (!jobId) { json(res, 400, { error: "工作流任务 ID 无效" }); return; }
          try {
            const result = await host.hosted?.workflowJobStatus?.(jobId, sessionId);
            if (!result) { json(res, 503, { error: "工作流任务服务不可用" }); return; }
            json(res, 200, result);
          } catch (error) {
            const result = hostedHttpFailure(error);
            json(res, result.status, result.body);
          }
          return;
        }
      }
      if (path === "/api/peer-host/snapshot" && req.method === "GET") {
        if (!host.peerHostSnapshot) { json(res, 503, { error: "本机快照服务不可用" }); return; }
        try { json(res, 200, await host.peerHostSnapshot()); }
        catch (cause) { fail(cause, 503, cause instanceof Error ? cause.message : "无法读取本机快照"); }
        return;
      }
      if (path === "/api/peer-host/service-ports" && req.method === "GET") {
        json(res, 200, { ports: host.hosted?.servicePorts?.() ?? [] });
        return;
      }
      const rawApiPath = (req.url ?? "/").split(/[?#]/, 1)[0] ?? "";
      if (rawApiPath.startsWith("/api/peer-host/sessions/")) {
        const hasInvalidDotSegment = rawApiPath.slice("/api/peer-host/sessions/".length).split("/").some(segment => {
          try {
            const decoded = decodeURIComponent(segment);
            return decoded === "." || decoded === ".." || decoded.includes("..");
          } catch {
            return true;
          }
        });
        if (hasInvalidDotSegment) {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          json(res, 400, { error: "sessionId 无效" });
          return;
        }
      }
      if (rawApiPath.startsWith("/api/peers/jobs/")) {
        const hasInvalidDotSegment = rawApiPath.slice("/api/peers/jobs/".length).split("/").some(segment => {
          try {
            const decoded = decodeURIComponent(segment);
            return decoded === "." || decoded === ".." || decoded.includes("..");
          } catch {
            return true;
          }
        });
        if (hasInvalidDotSegment) {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          json(res, 400, { error: "jobId 无效" });
          return;
        }
      }
      if (path === "/api/peer-host/sessions/delegate" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        if (restarting) { json(res, 409, { error: "更新正在安装或重启，请稍后重试", errorCode: "host_restarting" }); return; }
        const body = await readPeerJsonObject(req, res, "委派会话请求无效", 128 * 1024);
        if (!body) return;
        const prompt = typeof body.prompt === "string" && body.prompt.length <= 100_000 ? body.prompt.trim() : "";
        const fromMachineName = typeof body.fromMachineName === "string" && body.fromMachineName.length <= 200 ? body.fromMachineName.trim() : "";
        const workspaceId = parseOptionalBoundedString(body.workspaceId, 200);
        const workspacePath = parseOptionalBoundedString(body.workspacePath, 4096);
        const title = parseOptionalBoundedString(body.title, 200);
        const model = parseOptionalBoundedString(body.model, 200);
        const parentSessionId = body.parentSessionId === undefined ? undefined : validPeerIdentifier(body.parentSessionId);
        if (!prompt || !fromMachineName || workspaceId === null || workspacePath === null || title === null || model === null || parentSessionId === null) {
          json(res, 400, { error: "委派会话参数无效" }); return;
        }
        if (!host.peerHostDelegateSession) { json(res, 503, { error: "本机委派服务不可用", errorCode: "peer_unavailable" }); return; }
        try {
          json(res, 200, await host.peerHostDelegateSession({
            prompt,
            fromMachineName,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(workspacePath !== undefined ? { workspacePath } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(parentSessionId !== undefined ? { parentSessionId } : {}),
          }));
        } catch (error) {
          const failure = peerHttpFailure(error);
          json(res, failure.status, failure.body);
        }
        return;
      }
      if (path.startsWith("/api/peer-host/sessions/")) {
        const rest = path.slice("/api/peer-host/sessions/".length);
        if (req.method === "POST" && rest.endsWith("/abort")) {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          const contentType = req.headers["content-type"];
          if (contentType !== undefined && !contentType.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
          const sessionId = decodePeerSessionSegment(rest.slice(0, -"/abort".length));
          if (!sessionId) { json(res, 400, { error: "sessionId 无效" }); return; }
          if (!host.peerHostAbortDelegatedSession) { json(res, 503, { error: "本机委派服务不可用", errorCode: "peer_unavailable" }); return; }
          try { json(res, 200, await host.peerHostAbortDelegatedSession(sessionId)); }
          catch (error) {
            const failure = peerHttpFailure(error);
            json(res, failure.status, failure.body);
          }
          return;
        }
        if (req.method === "POST" && rest.endsWith("/approve")) {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
          if (restarting) { json(res, 409, { error: "更新正在安装或重启，请稍后重试", errorCode: "host_restarting" }); return; }
          const sessionId = decodePeerSessionSegment(rest.slice(0, -"/approve".length));
          if (!sessionId) { json(res, 400, { error: "sessionId 无效" }); return; }
          const body = await readPeerJsonObject(req, res, "审批请求无效");
          if (!body) return;
          const approveInput = parseApprovalFields(body);
          if (!approveInput) { json(res, 400, { error: "审批参数无效" }); return; }
          if (!host.peerHostApproveDelegatedSession) { json(res, 503, { error: "本机委派服务不可用", errorCode: "peer_unavailable" }); return; }
          try { json(res, 200, await host.peerHostApproveDelegatedSession(sessionId, approveInput)); }
          catch (error) {
            const failure = peerHttpFailure(error);
            json(res, failure.status, failure.body);
          }
          return;
        }
        if (req.method === "GET" && rest && !rest.includes("/")) {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          const sessionId = decodePeerSessionSegment(rest);
          if (!sessionId) { json(res, 400, { error: "sessionId 无效" }); return; }
          if (!host.peerHostDelegatedSessionStatus) { json(res, 503, { error: "本机委派服务不可用", errorCode: "peer_unavailable" }); return; }
          try { json(res, 200, await host.peerHostDelegatedSessionStatus(sessionId)); }
          catch (error) {
            const failure = peerHttpFailure(error);
            json(res, failure.status, failure.body);
          }
          return;
        }
      }
      if (path === "/api/peers/fleet" && req.method === "GET") {
        if (!host.peerFleet) {
          json(res, 200, {
            configured: false,
            localHostname: "",
            machines: [],
            pendingApprovals: [],
            jobs: [],
            syncedAt: null,
          });
          return;
        }
        const refresh = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("refresh") === "1";
        try { json(res, 200, await host.peerFleet(refresh ? { force: true } : undefined)); }
        catch (error) {
          const failure = peerHttpFailure(error);
          json(res, failure.status, failure.body);
        }
        return;
      }
      if (path === "/api/peers/jobs" && req.method === "GET") {
        if (!host.peerJobs) {
          json(res, 200, { jobs: [] });
          return;
        }
        try { json(res, 200, { jobs: await host.peerJobs() }); }
        catch (error) {
          const failure = peerHttpFailure(error);
          json(res, failure.status, failure.body);
        }
        return;
      }
      if (path.startsWith("/api/peers/jobs/")) {
        const rest = path.slice("/api/peers/jobs/".length);
        if (req.method === "POST" && rest.endsWith("/materialize")) {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          const contentType = req.headers["content-type"];
          if (contentType !== undefined && !contentType.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
          const jobId = decodePeerSessionSegment(rest.slice(0, -"/materialize".length));
          if (!jobId) { json(res, 400, { error: "jobId 无效" }); return; }
          const body = await readOptionalPeerJsonObject(req, res, "物化输出请求无效");
          if (!body) return;
          const assetPath = parseOptionalBoundedString(body.path, 4096);
          if (assetPath === null) { json(res, 400, { error: "path 无效" }); return; }
          if (!host.peerMaterializeJob) { json(res, 503, { error: "工作流任务服务不可用", errorCode: "peer_unavailable" }); return; }
          try {
            const result = await host.peerMaterializeJob(jobId, assetPath);
            await host.peerFleet?.({ force: true }).catch(() => {});
            json(res, 200, result);
          } catch (error) {
            const failure = peerHttpFailure(error);
            json(res, failure.status, failure.body);
          }
          return;
        }
        if (req.method === "POST" && rest.endsWith("/cancel")) {
          if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
          const contentType = req.headers["content-type"];
          if (contentType !== undefined && !contentType.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
          const jobId = decodePeerSessionSegment(rest.slice(0, -"/cancel".length));
          if (!jobId) { json(res, 400, { error: "jobId 无效" }); return; }
          if (!host.peerCancelJob) { json(res, 503, { error: "工作流任务服务不可用", errorCode: "peer_unavailable" }); return; }
          try {
            const result = await host.peerCancelJob(jobId);
            await host.peerFleet?.({ force: true }).catch(() => {});
            json(res, 200, result);
          } catch (error) {
            const failure = peerHttpFailure(error);
            json(res, failure.status, failure.body);
          }
          return;
        }
      }
      if (path === "/api/peers/sessions/delegate" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        const body = await readPeerJsonObject(req, res, "远端委派请求无效", 128 * 1024);
        if (!body) return;
        const peerId = validPeerIdentifier(body.peerId);
        const prompt = typeof body.prompt === "string" && body.prompt.length <= 100_000 ? body.prompt.trim() : "";
        const workspaceId = parseOptionalBoundedString(body.workspaceId, 200);
        const workspacePath = parseOptionalBoundedString(body.workspacePath, 4096);
        const title = parseOptionalBoundedString(body.title, 200);
        const model = parseOptionalBoundedString(body.model, 200);
        const fromMachineName = parseOptionalBoundedString(body.fromMachineName, 200);
        const parentSessionId = body.parentSessionId === undefined ? undefined : validPeerIdentifier(body.parentSessionId);
        if (!peerId || !prompt || workspaceId === null || workspacePath === null || title === null || model === null || fromMachineName === null || parentSessionId === null) {
          json(res, 400, { error: "远端委派参数无效" }); return;
        }
        if (!host.peerDelegateSession) { json(res, 503, { error: "未配置本机 Peer Adapter", errorCode: "peer_unavailable" }); return; }
        try {
          json(res, 200, await host.peerDelegateSession({
            peerId,
            prompt,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(workspacePath !== undefined ? { workspacePath } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(fromMachineName !== undefined ? { fromMachineName } : {}),
            ...(parentSessionId !== undefined ? { parentSessionId } : {}),
          }));
        } catch (error) {
          const failure = peerHttpFailure(error);
          json(res, failure.status, failure.body);
        }
        return;
      }
      if (path === "/api/peers/sessions/status" && req.method === "GET") {
        const params = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
        const peerId = validPeerIdentifier(params.get("peerId"));
        const sessionId = validPeerIdentifier(params.get("sessionId"));
        if (!peerId || !sessionId) { json(res, 400, { error: "peerId 或 sessionId 无效" }); return; }
        if (!host.peerDelegatedSessionStatus) { json(res, 503, { error: "未配置本机 Peer Adapter", errorCode: "peer_unavailable" }); return; }
        try { json(res, 200, await host.peerDelegatedSessionStatus(peerId, sessionId)); }
        catch (error) {
          const failure = peerHttpFailure(error);
          json(res, failure.status, failure.body);
        }
        return;
      }
      if (path === "/api/peers/sessions/abort" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        const body = await readPeerJsonObject(req, res, "取消远端委派请求无效");
        if (!body) return;
        const peerId = validPeerIdentifier(body.peerId);
        const sessionId = validPeerIdentifier(body.sessionId);
        if (!peerId || !sessionId) { json(res, 400, { error: "peerId 或 sessionId 无效" }); return; }
        if (!host.peerAbortDelegatedSession) { json(res, 503, { error: "未配置本机 Peer Adapter", errorCode: "peer_unavailable" }); return; }
        try { json(res, 200, await host.peerAbortDelegatedSession(peerId, sessionId)); }
        catch (error) {
          const failure = peerHttpFailure(error);
          json(res, failure.status, failure.body);
        }
        return;
      }
      if (path === "/api/peers/sessions/approve" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        const body = await readPeerJsonObject(req, res, "远端审批请求无效");
        if (!body) return;
        const peerId = validPeerIdentifier(body.peerId);
        const sessionId = validPeerIdentifier(body.sessionId);
        const approveInput = parseApprovalFields(body);
        if (!peerId || !sessionId || !approveInput) { json(res, 400, { error: "远端审批参数无效" }); return; }
        if (!host.peerApproveDelegatedSession) { json(res, 503, { error: "未配置本机 Peer Adapter", errorCode: "peer_unavailable" }); return; }
        try {
          const result = await host.peerApproveDelegatedSession({
            peerId,
            sessionId,
            ...approveInput,
          });
          await host.peerFleet?.({ force: true }).catch(() => {});
          json(res, 200, result);
        } catch (error) {
          const failure = peerHttpFailure(error);
          if (failure.status === 409 || failure.body.errorCode === "already_resolved") {
            await host.peerFleet?.({ force: true }).catch(() => {});
          }
          json(res, failure.status, failure.body);
        }
        return;
      }
      if (path === "/api/peers/delegations/read" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        const body = await readPeerJsonObject(req, res, "标记已读请求无效");
        if (!body) return;
        const peerId = validPeerIdentifier(body.peerId);
        const sessionId = validPeerIdentifier(body.sessionId);
        if (!peerId || !sessionId) { json(res, 400, { error: "peerId 或 sessionId 无效" }); return; }
        if (!host.peerMarkDelegationRead) { json(res, 503, { error: "未配置本机 Peer Adapter", errorCode: "peer_unavailable" }); return; }
        try {
          await host.peerMarkDelegationRead(peerId, sessionId);
          json(res, 200, { ok: true });
        } catch (error) {
          const failure = peerHttpFailure(error);
          json(res, failure.status, failure.body);
        }
        return;
      }
      if (path === "/api/peers/stage-open" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        let rawBody: unknown;
        try { rawBody = await readJson(req, 64 * 1024); }
        catch { json(res, 400, { error: "远端舞台打开请求无效" }); return; }
        if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
          json(res, 400, { error: "远端舞台打开请求无效" }); return;
        }
        const body = rawBody as Record<string, unknown>;
        const rawPeerId = body.peerId;
        const peerId = typeof rawPeerId === "string" && rawPeerId.length <= 200 ? rawPeerId.trim() : "";
        if (!peerId) { json(res, 400, { error: "peerId 无效" }); return; }
        let workspaceId: string | undefined;
        if (body.workspaceId !== undefined) {
          if (typeof body.workspaceId !== "string" || body.workspaceId.length > 200 || !body.workspaceId.trim()) {
            json(res, 400, { error: "workspaceId 无效" }); return;
          }
          workspaceId = body.workspaceId.trim();
        }
        let sessionId: string | undefined;
        if (body.sessionId !== undefined) {
          if (typeof body.sessionId !== "string" || body.sessionId.length > 200 || !body.sessionId.trim()) {
            json(res, 400, { error: "sessionId 无效" }); return;
          }
          sessionId = body.sessionId.trim();
        }
        if (!host.peerOpenStage) { json(res, 503, { error: "未配置本机 Peer Adapter" }); return; }
        try {
          // parentOrigin is strictly server-derived from browserOrigin; any client-supplied value is ignored.
          const result = await host.peerOpenStage({
            peerId,
            parentOrigin: browserOrigin,
            ...(workspaceId ? { workspaceId } : {}),
            ...(sessionId ? { sessionId } : {}),
          });
          json(res, 200, result);
        } catch (error) {
          const result = hostedHttpFailure(error);
          json(res, result.status, result.body);
        }
        return;
      }
      if (path === "/api/peers/remote-open" && req.method === "POST") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        let body: Record<string, unknown>;
        try { body = (await readJson(req, 64 * 1024)) as Record<string, unknown>; }
        catch { json(res, 400, { error: "远端打开请求无效" }); return; }
        const peerId = typeof body?.peerId === "string" ? body.peerId.trim() : "";
        const assetPath = typeof body?.path === "string" ? body.path.trim() : "";
        if (!peerId || !assetPath) { json(res, 400, { error: "缺少 peerId 或 path" }); return; }
        try {
          const result = await host.hosted?.resolveRemoteOpen?.({
            sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
            peerId,
            path: assetPath,
            pluginHint: typeof body.pluginHint === "string" ? body.pluginHint : undefined,
          });
          if (!result) { json(res, 503, { error: "未配置本机 Peer Adapter" }); return; }
          json(res, 200, result);
        } catch (error) {
          const result = hostedHttpFailure(error);
          json(res, result.status, result.body);
        }
        return;
      }
      if (req.method === "GET" && path === "/api/telemetry/config") {
        json(res, 200, telemetry.browserConfig()); return;
      }
      if (req.method === "POST" && path === "/api/telemetry/report") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        if (!req.headers["content-type"]?.startsWith("application/json")) { json(res, 415, { error: "需要 JSON 请求" }); return; }
        let body: unknown;
        try { body = await readJson(req, 64 * 1024); }
        catch { json(res, 400, { error: "诊断请求无效" }); return; }
        const eventId = telemetry.captureBrowserReport(body);
        json(res, 202, { accepted: Boolean(eventId), ...(eventId ? { eventId } : {}) });
        return;
      }
      if (req.method === "GET" && path === "/api/runtime/activity") {
        json(res, 200, runtimeActivity()); return;
      }
      if (req.method === "GET" && path === "/api/runtime/perf") {
        json(res, 200, perfMonitor.snapshot({ activeSubscribers: streams.size })); return;
      }
      if (req.method === "GET" && path === "/api/update/version") {
        try {
          const probe = await probeVersionIo(path, correlation);
          if (probe.stalled) {
            replyIoStalled(res, probe.activity, "本地文件 I/O 无响应，后台可能已卡死");
            return;
          }
          json(res, 200, { current: probe.current, desktopProtocolVersion, ...(host.selfUpdate?.launcherIdentity ? { launcher: host.selfUpdate.launcherIdentity(), desktopHandoffProtocol: host.selfUpdate.launcherIdentity().handoffProtocol } : {}) });
        }
        catch (error) { fail(error, 503, error instanceof Error ? error.message : "无法读取版本"); }
        return;
      }
      if (req.method === "GET" && path === "/api/update") {
        try {
          const probe = await probeVersionIo(path, correlation);
          if (probe.stalled) {
            replyIoStalled(res, probe.activity, "本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后再检查更新。");
            return;
          }
          if (!host.selfUpdate) {
            json(res, 200, { canRestart: false, reason: "当前扩展不支持在线升级" });
            return;
          }
          const refresh = new URL(req.url ?? path, origin).searchParams.get("refresh") === "1";
          const status = refresh
            ? enrichUpdateStatus(await host.selfUpdate.check())
            : await readCachedUpdateStatus(probe.current);
          json(res, 200, status);
        }
        catch (error) { fail(error, 503, error instanceof Error ? error.message : "检查更新失败"); }
        return;
      }
      if (req.method === "GET" && path === "/api/image") {
        const url = new URL(req.url ?? path, origin);
        const sessionId = url.searchParams.get("sessionId") ?? "";
        const messageId = url.searchParams.get("messageId") ?? "";
        const index = Number(url.searchParams.get("index"));
        if (!sessionId || sessionId !== meta().sessionId || !messageId || !Number.isInteger(index) || index < 0 || index > 100) {
          json(res, 409, { error: "会话已切换或图片地址无效" }); return;
        }
        const image = host.image?.(sessionId, messageId, index);
        if (!image || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.mimeType)) {
          json(res, 404, { error: "图片不可用" }); return;
        }
        res.writeHead(200, { "Content-Type": image.mimeType, "Cache-Control": "private, no-store" });
        res.end(image.data);
        return;
      }
      if (req.method === "POST" && path === "/api/attachment") {
        if (!originMatches) { json(res, 403, { error: "来源不匹配" }); return; }
        const url = new URL(req.url ?? path, origin);
        const sessionId = url.searchParams.get("sessionId");
        const name = url.searchParams.get("name");
        try {
          if (!sessionId || !name || name.length > 1024 || sessionId !== meta().sessionId) {
            json(res, 409, { error: "会话已切换或文件名无效" }); return;
          }
          if (Number(req.headers["content-length"] ?? 0) > MAX_ATTACHMENT_BYTES) { json(res, 413, { error: "文件超过 20 MB" }); return; }
          const attachment = await saveAttachment(sessionId, name, req.headers["content-type"] ?? "application/octet-stream", await readAttachment(req));
          if (sessionId !== meta().sessionId) { json(res, 409, { error: "会话已切换" }); return; }
          attachments.set(attachment.id, attachment);
          json(res, 201, { id: attachment.id, name: attachment.name, bytes: attachment.bytes });
        } catch (error) {
          fail(error, 400, error instanceof Error ? error.message : "上传失败");
        }
        return;
      }
      if (req.method === "GET" && path === "/api/subagent-history") {
        const params = new URL(req.url ?? path, origin).searchParams;
        const workspaceId = params.get("workspaceId");
        const id = params.get("id");
        if (!workspaceId || !id || workspaceId.length > 256 || id.length > 256) { json(res, 400, { error: "子任务无效" }); return; }
        try {
          const messages = await host.subagentHistory?.(workspaceId, id);
          if (!messages) json(res, 404, { error: "子任务记录不可用" });
          else json(res, 200, messages);
        } catch (cause) { fail(cause, 503, "无法读取子任务记录"); }
        return;
      }
      if (req.method === "GET" && path === "/api/session") {
        try {
          const session = host.snapshot();
          remember(session);
          json(res, 200, session);
        } catch (cause) {
          fail(cause, 503, "当前会话不可用");
        }
        return;
      }
      if (req.method === "GET" && path === "/api/session/tree") {
        const sessionId = new URL(req.url ?? path, origin).searchParams.get("sessionId") ?? "";
        try {
          const current = meta();
          if (sessionId && sessionId !== current.sessionId) { json(res, 409, { error: "会话已切换" }); return; }
          if (!host.sessionTree) { json(res, 501, { error: "当前服务不支持会话树" }); return; }
          json(res, 200, await host.sessionTree(sessionId || current.sessionId));
        } catch (error) {
          const message = error instanceof Error ? error.message : "无法读取会话树";
          fail(error, message === "会话已切换" ? 409 : 400, message);
        }
        return;
      }
      if (req.method === "GET" && path === "/api/side-chat") {
        const parentSessionId = new URL(req.url ?? path, origin).searchParams.get("parentSessionId") ?? "";
        try {
          const current = meta();
          const target = parentSessionId || current.sessionId;
          json(res, 200, { chats: host.sideChatList?.(target) ?? [] });
        } catch (error) {
          fail(error, 400, error instanceof Error ? error.message : "无法读取侧边对话");
        }
        return;
      }
      if (req.method === "GET" && path === "/api/plugin-management") {
        try { json(res, 200, pluginRegistry.inventory(await externalCatalog())); }
        catch (cause) { fail(cause, 503, "插件目录不可用"); }
        return;
      }
      if (req.method === "GET" && path === "/api/plugins") {
        try { json(res, 200, pluginRegistry.catalog(await externalCatalog())); }
        catch (cause) { fail(cause, 503, "插件目录不可用"); }
        return;
      }
      if (req.method === "GET" && path === "/api/providers") {
        try { json(res, 200, await host.providers?.() ?? []); }
        catch (cause) { fail(cause, 503, "模型提供方不可用"); }
        return;
      }
      if (req.method === "GET" && path === "/api/provider/models") {
        const providerId = new URL(req.url ?? path, origin).searchParams.get("providerId") ?? "";
        try {
          if (!providerId || !host.providerModels) { json(res, 400, { error: "提供方无效" }); return; }
          json(res, 200, await host.providerModels(providerId));
        } catch (error) { fail(error, 400, error instanceof Error ? error.message : "模型目录不可用"); }
        return;
      }
      if (req.method === "GET" && path === "/api/provider/login/active") {
        json(res, 200, { active: logins.getActive() ?? null });
        return;
      }
      if (req.method === "GET" && path === "/api/provider/login") {
        const id = new URL(req.url ?? path, origin).searchParams.get("id") ?? "";
        const view = logins.get(id);
        json(res, view ? 200 : 404, view ?? { error: "登录流程不存在" });
        return;
      }
      if (req.method === "GET" && (path === "/api/models" || path === "/api/config" || path === "/api/workspaces" || path === "/api/commands")) {
        try { json(res, 200, path === "/api/models" ? await host.models() : path === "/api/config" ? await host.config() : path === "/api/commands" ? host.commands?.() ?? [] : await host.workspaces()); }
        catch (cause) { fail(cause, 503, "Pi 配置不可用"); }
        return;
      }
      if (req.method === "GET" && path === "/api/directory/capability") {
        json(res, 200, { kind: isRemoteDirectoryRequest(req.headers, req.socket.remoteAddress) ? "browse" : pickerKind }); return;
      }
      if (req.method === "GET" && path === "/api/events") {
        let initial: SessionView;
        try {
          initial = host.snapshot();
          remember(initial);
        } catch (cause) {
          fail(cause, 503, "当前会话不可用");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        const supportsPatches = req.headers["x-pi-event-patches"] === "1";
        streams.add(res, { type: "snapshot", session: initial }, { supportsPatches });
        return;
      }
      if (req.method === "POST" && [...pluginRegistry.routes, "/api/desktop/handoff", "/api/plugin-management", "/api/plugin-interaction", "/api/plugin-action", "/api/selection-ref/prepare", "/api/selection-ref/verify", "/api/update", "/api/update/channel", "/api/update/cancel", "/api/message", "/api/prompt-queue", "/api/attachment/remove", "/api/abort", "/api/resume", "/api/compact", "/api/new-session", "/api/model", "/api/thinking-level", "/api/config", "/api/provider/login", "/api/provider/login/respond", "/api/provider/login/cancel", "/api/provider/custom", "/api/provider/models", "/api/provider/logout", "/api/workspace/add", "/api/workspace/quick-chat", "/api/workspace/select", "/api/workspace/new-session", "/api/workspace/remove", "/api/session/select", "/api/session/rename", "/api/session/delete", "/api/session/tree/navigate", "/api/session/tree/abort-summary", "/api/session/tree/label", "/api/side-chat/open", "/api/side-chat/send", "/api/side-chat/abort", "/api/side-chat/reset", "/api/side-chat/config", "/api/side-chat/close", "/api/directory/list", "/api/directory/create", "/api/directory/pick"].includes(path)) {
        if (!originMatches) {
          json(res, 403, { error: "来源不匹配" });
          return;
        }
        if (!req.headers["content-type"]?.startsWith("application/json")) {
          json(res, 415, { error: "需要 JSON 请求" });
          return;
        }
        try {
          let body: unknown;
          const bodyLimit = path === "/api/plugin-action"
            ? 544 * 1024
            : (path === "/api/message" || path === "/api/selection-ref/prepare" || path === "/api/selection-ref/verify")
              ? 128 * 1024
              : 64 * 1024;
          try { body = await readJson(req, bodyLimit); } catch (cause) {
            if (cause instanceof Error && cause.message === "请求内容过大") { json(res, 413, { error: cause.message }); return; }
            if (cause instanceof SyntaxError || isExpectedError(cause)) { json(res, 400, { error: "请求内容无效" }); return; }
            throw cause;
          }
          if (path === "/api/desktop/handoff") {
            const input = body as { nonce?: unknown; requestId?: unknown } | null;
            if (!input || typeof input.nonce !== "string" || typeof input.requestId !== "string") { json(res, 400, { error: "交接身份无效" }); return; }
            if (!host.selfUpdate?.requestLauncherHandoff) { json(res, 409, { error: "请先在稳定版通道升级业务包，再重试启动器交接" }); return; }
            if (restarting || stagingInBridge || logins.getActive()) { json(res, 409, { error: "更新、登录或启动器交接正在进行中" }); return; }
            const blocker = pluginRegistry.restartBlocker() ?? pluginRegistry.restartConfirmations()[0];
            if (!meta().idle || (host.busyGitWorkspaces?.() ?? []).length || blocker) { json(res, 409, { error: blocker ?? "请等待所有聊天任务空闲后再交接启动器；运行状态已保留" }); return; }
            restarting = true;
            try { await host.selfUpdate.requestLauncherHandoff(input.nonce, input.requestId); }
            catch (error) { restarting = false; throw error; }
            json(res, 202, { accepted: true, protocol: 1, requestId: input.requestId }); return;
          }
          if (typeof body !== "object" || body === null || !("sessionId" in body) || typeof body.sessionId !== "string") {
            json(res, 400, { error: "缺少会话标识" });
            return;
          }
          if (restarting && path !== "/api/update/cancel") { json(res, 409, { error: "更新正在安装或重启，请稍后重试" }); return; }
          if (path === "/api/plugin-management") {
            const input = body as Record<string, unknown>;
            if (typeof input.id !== "string" || input.id.length > 200 || typeof input.enabled !== "boolean" || typeof input.expected !== "string") { json(res, 400, { error: "插件开关参数无效" }); return; }
            const guard = () => {
              const current = meta();
              if (current.sessionId !== body.sessionId) throw new PluginManagementError("会话已切换");
              if (!current.idle || (host.busyGitWorkspaces?.() ?? []).length) throw new PluginManagementError("请等待所有聊天空闲后修改全局插件开关");
            };
            const beforeDisabled = pluginState().disabled;
            try {
              await pluginRegistry.toggle(input.id, input.enabled, input.expected, guard);
              json(res, 200, pluginRegistry.inventory(await externalCatalog()));
            } catch (error) {
              if (error instanceof PluginManagementError) json(res, error.status, { error: error.message });
              else throw error;
            } finally {
              const afterDisabled = pluginState().disabled;
              if (afterDisabled.length !== beforeDisabled.length || afterDisabled.some((id, index) => id !== beforeDisabled[index])) {
                publishPluginState();
              }
            }
            return;
          }
          if (pluginRegistry.mutating && path !== "/api/abort") { json(res, 409, { error: "插件配置正在保存，请稍后重试" }); return; }
          const localFileRequest = path === localFileActionRoute && req.headers.origin === origin && localFileAllowed()
            ? { workspaces: () => host.workspaces(), trusted: () => !restarting && !res.destroyed } : undefined;
          if (await pluginRegistry.dispatch({ path, body: body as { sessionId: string } & Record<string, unknown>, res, snapshot: () => host.snapshot(), sessionMeta: meta, busyWorkspaces: () => host.busyGitWorkspaces?.() ?? [], localFileRequest, json: (status, value) => json(res, status, value) })) return;
          if (path === "/api/plugin-interaction") {
            const current = meta();
            if (body.sessionId !== current.sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (!("pluginId" in body) || typeof body.pluginId !== "string" || body.pluginId.length > 200 || !("requestId" in body) || typeof body.requestId !== "string" || body.requestId.length > 200 || !host.resolvePluginInteraction || !("value" in body)) {
              json(res, 400, { error: "插件交互响应无效" }); return;
            }
            await pluginRegistry.coordinateStart(current.cwd, async () => host.resolvePluginInteraction!(body.sessionId as string, body.pluginId as string, body.requestId as string, body.value));
            json(res, 200, { accepted: true });
            return;
          }
          if (path === "/api/plugin-action") {
            const current = meta();
            if (body.sessionId !== current.sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (!("pluginId" in body) || typeof body.pluginId !== "string" || body.pluginId.length > 200 || !("action" in body) || typeof body.action !== "string" || body.action.length > 100) {
              json(res, 400, { error: "插件动作无效" }); return;
            }
            const builtin = pluginRegistry.plugins.some(plugin => plugin.metadata.id === body.pluginId);
            if (builtin) {
              const route = pluginRegistry.actionRoute(body.pluginId, body.action);
              if (!route) { json(res, 400, { error: "插件动作不存在" }); return; }
              const input = "input" in body ? body.input : {};
              if (!input || typeof input !== "object" || Array.isArray(input)) { json(res, 400, { error: "插件动作参数无效" }); return; }
              await pluginRegistry.dispatch({ path: route, body: { ...input, sessionId: body.sessionId }, res, snapshot: () => host.snapshot(), sessionMeta: meta, busyWorkspaces: () => host.busyGitWorkspaces?.() ?? [], json: (status, value) => json(res, status, status >= 200 && status < 300 ? { value } : value) });
              return;
            }
            if (!host.invokePluginAction) { json(res, 400, { error: "插件动作不可用" }); return; }
            const value = await pluginRegistry.coordinateStart(current.cwd, async () => host.invokePluginAction!(body.sessionId as string, body.pluginId as string, body.action as string, "input" in body ? body.input : undefined));
            json(res, 200, { value });
            return;
          }
          if (path === "/api/selection-ref/prepare") {
            const current = meta();
            try {
              const ref = await selectionRefs.prepare(body, { sessionId: current.sessionId, cwd: current.cwd }, lookupSelectionRefPolicy);
              json(res, 200, { ref });
            } catch (error) {
              if (error instanceof SelectionRefError) {
                json(res, error.status, { error: error.message, code: error.code, reason: error.code });
                return;
              }
              throw error;
            }
            return;
          }
          if (path === "/api/selection-ref/verify") {
            const current = meta();
            const rawRef = "ref" in body ? (body as Record<string, unknown>).ref : undefined;
            const outcome = await selectionRefs.verify(rawRef, body.sessionId, { sessionId: current.sessionId, cwd: current.cwd }, lookupSelectionRefPolicy);
            json(res, 200, outcome.ok
              ? { ok: true }
              : { ok: false, code: outcome.code, message: outcome.message, ...(outcome.currentDigest ? { currentDigest: outcome.currentDigest } : {}) });
            return;
          }
          if (path === "/api/update/channel") {
            if (body.sessionId !== meta().sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (!("channel" in body) || (body.channel !== "stable" && body.channel !== "alpha")) { json(res, 400, { error: "更新通道无效" }); return; }
            if (!host.selfUpdate?.setChannel) { json(res, 409, { error: "当前后台不支持更新偏好，请先升级" }); return; }
            const probe = await probeVersionIo(path, correlation);
            if (probe.stalled) { replyIoStalled(res, probe.activity, "本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后重试。"); return; }
            const previousSchedule = scheduledUpdate;
            const previousCached = cachedPrepared;
            const previousError = lastStagingError;
            if (!restarting && !stagingInBridge) {
              clearSchedule(true);
              cachedPrepared = null;
              lastStagingError = undefined;
            }
            let result: { channel: UpdateChannel };
            try {
              result = await host.selfUpdate.setChannel(body.channel);
            } catch (error) {
              if (!restarting && !stagingInBridge) {
                scheduledUpdate = previousSchedule;
                cachedPrepared = previousCached;
                lastStagingError = previousError;
                if (scheduledUpdate) armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
              }
              throw error;
            }
            if (!restarting) {
              clearSchedule(true);
              cachedPrepared = null;
              lastStagingError = undefined;
            }
            await emitUpdateState();
            json(res, 200, result); return;
          }
          if (path === "/api/update/cancel") {
            if (body.sessionId !== meta().sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            const input = body as Record<string, unknown>;
            const scope = input.scope === undefined ? "all" : input.scope;
            if (scope !== "all" && scope !== "schedule") { json(res, 400, { error: "取消范围无效" }); return; }
            if (scope === "schedule") {
              clearSchedule(true);
              await emitUpdateState();
              json(res, 200, { cancelled: true, scope: "schedule", dataPreserved: true }); return;
            }
            if (!host.selfUpdate?.cancel) { json(res, 409, { error: "当前后台不支持取消更新" }); return; }
            if (!stagingInBridge) {
              const probe = await probeVersionIo(path, correlation);
              if (probe.stalled) { replyIoStalled(res, probe.activity, "本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后重试。"); return; }
            }
            if (!restarting) {
              clearSchedule(true);
              cachedPrepared = null;
              lastStagingError = undefined;
            }
            await host.selfUpdate.cancel();
            await emitUpdateState();
            json(res, 200, { cancelled: true, scope: "all", dataPreserved: true }); return;
          }
          if (path === "/api/update") {
            if (!host.selfUpdate) { json(res, 409, { error: "当前扩展不支持在线升级" }); return; }
            const input = body as Record<string, unknown>;
            const hasTarget = "channel" in input || "version" in input || "allowDowngrade" in input;
            if (hasTarget && ((input.channel !== "stable" && input.channel !== "alpha") || typeof input.version !== "string" || (input.allowDowngrade !== undefined && typeof input.allowDowngrade !== "boolean"))) { json(res, 400, { error: "更新参数无效" }); return; }
            if (input.force !== undefined && typeof input.force !== "boolean") { json(res, 400, { error: "更新参数无效" }); return; }
            const force = input.force === true;
            const target: UpdateTarget | undefined = hasTarget
              ? { channel: input.channel as UpdateChannel, version: input.version as string, allowDowngrade: input.allowDowngrade as boolean | undefined }
              : undefined;
            if (!stagingInBridge) {
              const probe = await probeVersionIo(path, correlation);
              if (probe.stalled) { replyIoStalled(res, probe.activity, "本地文件 I/O 无响应，后台可能已卡死。请重启 pi-webapp 后再升级。"); return; }
            }
            const cachedStatus = host.selfUpdate.status ? await host.selfUpdate.status().catch(() => null) : null;
            const blockers = collectUpdateBlockers();
            const canForce = canForceBlockers(blockers);
            const cachedReadyMatch = cachedPrepared && matchesTarget({ version: cachedPrepared.version, channel: cachedPrepared.channel, downgrade: cachedPrepared.allowDowngrade }, target)
              ? cachedPrepared.prepared
              : null;
            const diskReadyMatch = !cachedReadyMatch && cachedStatus?.stage === "ready" && cachedStatus.stagedVersion
              && matchesTarget({ version: cachedStatus.stagedVersion, channel: cachedStatus.channel, downgrade: cachedStatus.downgrade }, target)
              ? cachedStatus.stagedVersion
              : null;

            if (cachedReadyMatch) {
              const outcome = await performRestart(cachedReadyMatch, { force, target });
              if (outcome.ok) { json(res, 202, { accepted: true, status: "restarting", version: outcome.version }); return; }
              if (outcome.status === "scheduled") { json(res, 202, { accepted: true, status: "scheduled", version: outcome.version, blockers: outcome.blockers, canForce: outcome.canForce }); return; }
              json(res, 409, { error: outcome.error, reason: "update_confirm_required" }); return;
            }
            if (diskReadyMatch) {
              if (blockers.length > 0 && !(canForce && force)) {
                scheduledUpdate = { version: diskReadyMatch, target, blockers, canForce };
                pendingActivation = null;
                idleSince = null;
                armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
                await emitUpdateState();
                json(res, 202, { accepted: true, status: "scheduled", version: diskReadyMatch, blockers, canForce }); return;
              }
              const prepared = await host.selfUpdate.prepare(target);
              cachedPrepared = { version: prepared.version, channel: target?.channel ?? cachedStatus?.channel, allowDowngrade: target?.allowDowngrade, prepared };
              const outcome = await performRestart(prepared, { force, target });
              if (outcome.ok) { json(res, 202, { accepted: true, status: "restarting", version: outcome.version }); return; }
              if (outcome.status === "scheduled") { json(res, 202, { accepted: true, status: "scheduled", version: outcome.version, blockers: outcome.blockers, canForce: outcome.canForce }); return; }
              json(res, 409, { error: outcome.error, reason: "update_confirm_required" }); return;
            }

            // Un-staged manual click or background staging in flight: start/coalesce asynchronously.
            const versionHint = target?.version ?? cachedStatus?.stagedVersion ?? cachedStatus?.latest ?? undefined;
            const allowForce = force && (blockers.length === 0 || canForce);
            const stage = startOrCoalescePrepare(target, allowForce, cachedStatus, correlation);
            if (!stage.coalesced) { json(res, 409, { error: stage.error ?? "升级准备正在进行中" }); return; }
            if (blockers.length > 0 && !allowForce) {
              scheduledUpdate = { version: versionHint ?? "", target, blockers, canForce };
              pendingActivation = null;
              idleSince = null;
              armScheduleTimer(UPDATE_SCHEDULE_POLL_MS);
              await emitUpdateState();
              json(res, 202, { accepted: true, status: "scheduled", ...(versionHint ? { version: versionHint } : {}), blockers, canForce }); return;
            }
            scheduledUpdate = null;
            idleSince = null;
            stopScheduleTimer();
            pendingActivation = { force: allowForce, epoch: activePrepare?.epoch ?? scheduleEpoch };
            await emitUpdateState();
            json(res, 202, { accepted: true, status: "staging", ...(versionHint ? { version: versionHint } : {}) }); return;
          }
          if (path === "/api/provider/custom") {
            if (body.sessionId !== meta().sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (!("provider" in body) || !validCustomProviderInput(body.provider) || !host.addCustomProvider) { json(res, 400, { error: "自定义提供方无效" }); return; }
            await host.addCustomProvider(body.sessionId, body.provider);
            json(res, 201, { accepted: true }); return;
          }
          if (path === "/api/provider/models" || path === "/api/provider/logout") {
            if (body.sessionId !== meta().sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (!("providerId" in body) || typeof body.providerId !== "string") { json(res, 400, { error: "提供方无效" }); return; }
            if (path === "/api/provider/models") {
              if (!("change" in body) || !validModelChange(body.change) || !host.updateProviderModel) { json(res, 400, { error: "模型参数无效" }); return; }
              await host.updateProviderModel(body.sessionId, body.providerId, body.change);
            } else {
              if (!host.logoutProvider) { json(res, 400, { error: "无法移除认证" }); return; }
              await host.logoutProvider(body.sessionId, body.providerId);
            }
            json(res, 200, { accepted: true }); return;
          }
          if (path.startsWith("/api/provider/login")) {
            if (body.sessionId !== meta().sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (path === "/api/provider/login") {
              if (!("providerId" in body) || typeof body.providerId !== "string" || !("method" in body) || (body.method !== "api_key" && body.method !== "oauth") || !host.loginProvider || !host.providers) {
                json(res, 400, { error: "登录方式无效" }); return;
              }
              const providers = await host.providers();
              if (!providers.some((item) => item.id === body.providerId && item.methods.includes(body.method as LoginMethod))) { json(res, 400, { error: "提供方不支持此登录方式" }); return; }
              const initialSecret = "initialSecret" in body ? body.initialSecret : undefined;
              if (initialSecret !== undefined && (body.method !== "api_key" || typeof initialSecret !== "string" || !initialSecret.trim() || initialSecret.length > 16384)) { json(res, 400, { error: "API Key 无效" }); return; }
              const view = logins.start(body.providerId, body.method as LoginMethod, host.loginProvider, initialSecret, correlation);
              json(res, 202, { id: view.id }); return;
            }
            if (!("id" in body) || typeof body.id !== "string") { json(res, 400, { error: "登录流程无效" }); return; }
            if (path === "/api/provider/login/cancel") { json(res, logins.cancel(body.id) ? 202 : 404, { accepted: true }); return; }
            if (!("value" in body) || typeof body.value !== "string" || body.value.length > 16384 || !logins.respond(body.id, body.value)) { json(res, 400, { error: "登录输入无效" }); return; }
            json(res, 202, { accepted: true }); return;
          }
          if (path === "/api/attachment/remove") {
            if (!("id" in body) || typeof body.id !== "string" || body.sessionId !== meta().sessionId) { json(res, 409, { error: "会话已切换或附件无效" }); return; }
            const attachment = attachments.get(body.id);
            if (attachment?.sessionId === body.sessionId) attachments.delete(body.id);
            json(res, 202, { accepted: true }); return;
          }
          if (path === "/api/directory/pick") {
            if (pickerKind !== "native" || isRemoteDirectoryRequest(req.headers, req.socket.remoteAddress)) { json(res, 409, { error: "本地目录选择器不可用" }); return; }
            const controller = new AbortController();
            res.once("close", () => controller.abort());
            json(res, 200, { path: await pickNativeDirectory(controller.signal) }); return;
          }
          if (path === "/api/directory/list") {
            if ("path" in body && (typeof body.path !== "string" || body.path.length > 4096)) {
              json(res, 400, { error: "目录路径无效" }); return;
            }
            json(res, 200, await listDirectory("path" in body ? body.path as string : undefined)); return;
          }
          if (path === "/api/directory/create") {
            if (!("path" in body) || typeof body.path !== "string" || body.path.length > 4096
              || !("name" in body) || typeof body.name !== "string" || body.name.length > 255) {
              json(res, 400, { error: "文件夹名称或路径无效" }); return;
            }
            json(res, 200, { path: await createDirectory(body.path, body.name) }); return;
          }
          if (path === "/api/workspace/add") {
            if (!("path" in body) || typeof body.path !== "string" || body.path.length > 4096 || !("create" in body) || typeof body.create !== "boolean") {
              json(res, 400, { error: "工作区路径无效" }); return;
            }
            const sessionId = await host.addWorkspace(body.path, body.create);
            json(res, 202, { accepted: true, sessionId }); return;
          }
          if (path === "/api/workspace/quick-chat") {
            if (!host.newQuickChat) { json(res, 501, { error: "当前服务不支持临时对话" }); return; }
            const sessionId = await host.newQuickChat();
            json(res, 202, { accepted: true, sessionId }); return;
          }
          if (path === "/api/workspace/select" || path === "/api/workspace/remove" || path === "/api/workspace/new-session") {
            if (!("id" in body) || typeof body.id !== "string") { json(res, 400, { error: "工作区无效" }); return; }
            if (path === "/api/workspace/new-session") {
              const sessionId = await host.newSessionInWorkspace(body.id);
              json(res, 202, { accepted: true, sessionId }); return;
            }
            if (path === "/api/workspace/select") await host.selectWorkspace(body.id);
            else await host.removeWorkspace(body.id);
            json(res, 202, { accepted: true }); return;
          }
          if (path === "/api/session/select") {
            if (!("workspaceId" in body) || typeof body.workspaceId !== "string" || !("id" in body) || typeof body.id !== "string" || !("path" in body) || typeof body.path !== "string") {
              json(res, 400, { error: "会话无效" }); return;
            }
            await host.selectSession(body.workspaceId, body.id, body.path);
            json(res, 202, { accepted: true }); return;
          }
          if (path === "/api/session/tree/navigate") {
            const input = body as Record<string, unknown>;
            if (typeof input.targetId !== "string" || !input.targetId.trim() || input.targetId.length > 256
              || (input.summarize !== undefined && typeof input.summarize !== "boolean")
              || (input.customInstructions !== undefined && (typeof input.customInstructions !== "string" || input.customInstructions.length > 8192))
              || (input.replaceInstructions !== undefined && typeof input.replaceInstructions !== "boolean")
              || (input.label !== undefined && (typeof input.label !== "string" || input.label.length > 200))) {
              json(res, 400, { error: "分支导航参数无效" }); return;
            }
            if (!host.navigateTree) { json(res, 501, { error: "当前服务不支持分支导航" }); return; }
            const state = meta();
            if (body.sessionId !== state.sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            const result = await pluginRegistry.coordinateStart(state.cwd, async () => host.navigateTree!(body.sessionId as string, {
              targetId: input.targetId as string,
              ...(input.summarize !== undefined ? { summarize: input.summarize as boolean } : {}),
              ...(input.customInstructions !== undefined ? { customInstructions: input.customInstructions as string } : {}),
              ...(input.replaceInstructions !== undefined ? { replaceInstructions: input.replaceInstructions as boolean } : {}),
              ...(input.label !== undefined ? { label: input.label as string } : {}),
            }));
            json(res, 200, result); return;
          }
          if (path === "/api/session/tree/abort-summary") {
            if (!host.abortTreeSummary) { json(res, 501, { error: "当前服务不支持取消分支摘要" }); return; }
            await host.abortTreeSummary(body.sessionId as string);
            json(res, 202, { accepted: true }); return;
          }
          if (path === "/api/session/tree/label") {
            const input = body as Record<string, unknown>;
            if (typeof input.entryId !== "string" || !input.entryId.trim() || input.entryId.length > 256
              || (input.label !== undefined && input.label !== null && (typeof input.label !== "string" || input.label.length > 200))) {
              json(res, 400, { error: "标签参数无效" }); return;
            }
            if (!host.setEntryLabel) { json(res, 501, { error: "当前服务不支持编辑节点标签" }); return; }
            const labelText = typeof input.label === "string" && input.label.trim() ? input.label.trim() : undefined;
            json(res, 200, await host.setEntryLabel(body.sessionId as string, input.entryId, labelText)); return;
          }
          if (path === "/api/session/rename" || path === "/api/session/delete") {
            if (!("workspaceId" in body) || typeof body.workspaceId !== "string" || !("id" in body) || typeof body.id !== "string" || !("path" in body) || typeof body.path !== "string" || body.path.length > 4096) {
              json(res, 400, { error: "会话无效" }); return;
            }
            if (path === "/api/session/rename") {
              if (!("name" in body) || typeof body.name !== "string") { json(res, 400, { error: "会话无效" }); return; }
              if (!host.renameSession) { json(res, 501, { error: "当前服务不支持重命名会话" }); return; }
              await host.renameSession(body.workspaceId, body.id, body.path, body.name);
            } else {
              if (!host.deleteSession) { json(res, 501, { error: "当前服务不支持删除会话" }); return; }
              await host.deleteSession(body.workspaceId, body.id, body.path);
            }
            json(res, 202, { accepted: true }); return;
          }
          if (path.startsWith("/api/side-chat/")) {
            const input = body as Record<string, unknown>;
            const sideChatId = typeof input.sideChatId === "string" && input.sideChatId.trim() && input.sideChatId.length <= 200 ? input.sideChatId.trim() : undefined;
            const mode = input.mode === "chat" || input.mode === "readonly" ? input.mode as SideChatMode : undefined;
            if (input.mode !== undefined && !mode) { json(res, 400, { error: "侧边对话模式无效" }); return; }
            if (input.includeParentContext !== undefined && typeof input.includeParentContext !== "boolean") { json(res, 400, { error: "上下文选项无效" }); return; }
            const includeParentContext = typeof input.includeParentContext === "boolean" ? input.includeParentContext : undefined;
            const provider = typeof input.provider === "string" && input.provider.trim() ? input.provider.trim() : undefined;
            const modelId = typeof input.modelId === "string" && input.modelId.trim() ? input.modelId.trim() : undefined;
            const thinkingLevel = typeof input.thinkingLevel === "string" && input.thinkingLevel.trim() ? input.thinkingLevel.trim() : undefined;
            if (path === "/api/side-chat/abort") {
              if (!sideChatId || !host.sideChatAbort) { json(res, !host.sideChatAbort ? 501 : 400, { error: !host.sideChatAbort ? "当前服务不支持侧边对话" : "缺少侧边对话标识" }); return; }
              json(res, 200, { chat: await host.sideChatAbort(sideChatId) }); return;
            }
            if (path === "/api/side-chat/close") {
              if (!sideChatId || !host.sideChatClose) { json(res, !host.sideChatClose ? 501 : 400, { error: !host.sideChatClose ? "当前服务不支持侧边对话" : "缺少侧边对话标识" }); return; }
              await host.sideChatClose(sideChatId);
              json(res, 200, { closed: true }); return;
            }
            if (body.sessionId !== meta().sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (path === "/api/side-chat/open") {
              if (!host.sideChatEnsure) { json(res, 501, { error: "当前服务不支持侧边对话" }); return; }
              json(res, 200, await host.sideChatEnsure(body.sessionId, sideChatId, { mode, includeParentContext, provider, modelId, thinkingLevel })); return;
            }
            if (path === "/api/side-chat/reset") {
              if (!host.sideChatReset) { json(res, 501, { error: "当前服务不支持侧边对话" }); return; }
              json(res, 200, await host.sideChatReset(body.sessionId, sideChatId, { mode, includeParentContext, provider, modelId, thinkingLevel })); return;
            }
            if (path === "/api/side-chat/config") {
              if (!sideChatId || !host.sideChatConfigure) { json(res, !host.sideChatConfigure ? 501 : 400, { error: !host.sideChatConfigure ? "当前服务不支持侧边对话" : "缺少侧边对话标识" }); return; }
              json(res, 200, await host.sideChatConfigure(body.sessionId, sideChatId, { mode, provider, modelId, thinkingLevel })); return;
            }
            if (path === "/api/side-chat/send") {
              if (!host.sideChatSend) { json(res, 501, { error: "当前服务不支持侧边对话" }); return; }
              if (typeof input.text !== "string" || !input.text.trim() || input.text.length > 32_000) { json(res, 400, { error: "消息无效或过长" }); return; }
              correlation.operationId ??= randomUUID();
              res.setHeader("X-Operation-ID", correlation.operationId);
              const chat = await host.sideChatSend(body.sessionId, sideChatId, input.text, { mode, includeParentContext, provider, modelId, thinkingLevel }, correlation);
              json(res, 202, chat); return;
            }
          }
          if (path === "/api/thinking-level") {
            if (!("level" in body) || typeof body.level !== "string") { json(res, 400, { error: "推理强度无效" }); return; }
            await host.setThinkingLevel(body.sessionId, body.level);
          } else if (path === "/api/model") {
            if (!("provider" in body) || typeof body.provider !== "string" || !("id" in body) || typeof body.id !== "string") {
              json(res, 400, { error: "模型无效" }); return;
            }
            await host.setModel(body.sessionId, body.provider, body.id);
          } else if (path === "/api/config") {
            const change = body as Partial<ConfigChange>;
            if (!(["packages", "extensions", "skills"] as unknown[]).includes(change.kind)
              || !(["global", "project"] as unknown[]).includes(change.scope)
              || !(["add", "remove"] as unknown[]).includes(change.action)
              || typeof change.value !== "string" || !change.value.trim() || change.value.length > 2048) {
              json(res, 400, { error: "配置项无效" }); return;
            }
            if (change.action === "add" && change.kind !== "packages" && isPackageSource(change.value)) {
              json(res, 400, { error: "npm 或 Git 来源请在「包」中添加；扩展和技能只接受文件或目录路径" }); return;
            }
            json(res, 200, await host.updateConfig(change as ConfigChange)); return;
          } else if (path === "/api/prompt-queue") {
            const input = body as Record<string, unknown>;
            const action = input.action as Record<string, unknown> | undefined;
            if (typeof input.id !== "string" || input.id.length > 100 || !Number.isSafeInteger(input.revision) || (input.revision as number) < 1
              || !action || typeof action !== "object" || !["edit", "remove", "steer"].includes(action.kind as string)
              || action.kind === "edit" && (typeof action.text !== "string" || action.text.length > 32_000)) {
              json(res, 400, { error: "队列操作无效" }); return;
            }
            const state = host.snapshot();
            if (input.sessionId !== state.sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (action.kind === "steer" && state.idle) { json(res, 409, { error: "当前没有可引导的执行，请先继续或发送任务" }); return; }
            if (action.kind === "steer" && state.interactions?.length) { json(res, 409, { error: "请先完成当前交互或审批" }); return; }
            if (!host.updateQueuedPrompt) { json(res, 409, { error: "请重载 Pi 以启用队列操作" }); return; }
            await pluginRegistry.coordinateStart(state.cwd, async () => host.updateQueuedPrompt!(body.sessionId as string, input.id as string, input.revision as number, action as QueuedPromptAction));
          } else if (path === "/api/message") {
            const delivery = "delivery" in body ? body.delivery : undefined;
            if (delivery !== undefined && delivery !== "steer" && delivery !== "followUp") {
              json(res, 400, { error: "追加方式无效" }); return;
            }
            const ids = "attachments" in body ? body.attachments : [];
            if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) {
              json(res, 400, { error: "附件无效或过多" }); return;
            }
            const rawSelectionRefs = "selectionRefs" in body ? (body as Record<string, unknown>).selectionRefs : undefined;
            if (rawSelectionRefs !== undefined && (!Array.isArray(rawSelectionRefs) || rawSelectionRefs.length > MAX_SELECTION_REFS)) {
              json(res, 400, { error: "选区引用无效或过多", code: "invalid_selection", reason: "invalid_selection" }); return;
            }
            const selected = ids.map((id: string) => attachments.get(id));
            if (selected.some((attachment) => !attachment || attachment.sessionId !== body.sessionId)) {
              json(res, 400, { error: "附件不可用" }); return;
            }
            const hasAttachedSelectionRefs = Array.isArray(rawSelectionRefs) && rawSelectionRefs.length > 0;
            if (!("text" in body) || typeof body.text !== "string" || (!body.text.trim() && ids.length === 0 && !hasAttachedSelectionRefs) || body.text.length > 32_000) {
              json(res, 400, { error: "消息无效或过长" });
              return;
            }
            const session = host.snapshot();
            if (body.sessionId !== session.sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            const scope = { sessionId: session.sessionId, cwd: session.cwd };
            const embeddedSelection = inspectEmbeddedSelectionReferences(body.text);
            if (embeddedSelection.hasMarker) {
              if (!embeddedSelection.refs) {
                json(res, 403, { error: "选区引用格式无效或已被篡改", code: "forged_reference", reason: "forged_reference" }); return;
              }
              for (const embeddedRef of embeddedSelection.refs) {
                const check = await selectionRefs.verify(embeddedRef, body.sessionId, scope, lookupSelectionRefPolicy);
                if (!check.ok) {
                  const code = check.code ?? "forged_reference";
                  json(res, selectionRefErrorStatus(code), { error: check.message ?? "选区引用校验失败", code, reason: code });
                  return;
                }
              }
            }
            const verifiedSelectionRefs: SelectionReference[] = [];
            if (hasAttachedSelectionRefs) {
              for (const candidate of rawSelectionRefs) {
                const check = await selectionRefs.verify(candidate, body.sessionId, scope, lookupSelectionRefPolicy);
                if (!check.ok || !check.ref) {
                  const code = check.code ?? "invalid_selection";
                  json(res, selectionRefErrorStatus(code), { error: check.message ?? "选区引用校验失败", code, reason: code });
                  return;
                }
                verifiedSelectionRefs.push(check.ref);
              }
            }
            const baseText = verifiedSelectionRefs.length
              ? withSelectionReferences(body.text.trim(), verifiedSelectionRefs)
              : body.text.trim();
            try { assertPromptDelivery(session, baseText, delivery); }
            catch (cause) { json(res, 409, { error: (cause as Error).message }); return; }
            const files = selected as UploadedAttachment[];
            const text = [baseText, ...files.map((file) => `附件 ${JSON.stringify(file.name)}：${file.path}`)].filter(Boolean).join("\n\n");
            const images = await Promise.all(files.filter((file) => ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.mediaType)).map(imageContent));
            correlation.operationId ??= randomUUID();
            res.setHeader("X-Operation-ID", correlation.operationId);
            telemetry.breadcrumb("send", { ...correlation, attachmentCount: files.length });
            await pluginRegistry.coordinateStart(session.cwd, async () => host.send(body.sessionId as string, text, images, correlation, delivery));
            for (const id of ids) attachments.delete(id);
          } else if (path === "/api/compact") {
            if (!host.compact) throw new Error("当前会话不支持压缩");
            await host.compact(body.sessionId);
          } else if (path === "/api/resume") {
            const session = host.snapshot();
            if (body.sessionId !== session.sessionId) { json(res, 409, { error: "会话已切换" }); return; }
            if (!session.idle) { json(res, 409, { error: "Pi 正在运行，请等待当前回复结束" }); return; }
            if (!session.paused) { json(res, 409, { error: "当前会话没有暂停的任务" }); return; }
            if (session.interactions?.length) { json(res, 409, { error: "请先完成当前交互或审批" }); return; }
            if (!host.resume) throw new Error("当前服务不支持继续，请重载 Pi");
            correlation.operationId ??= randomUUID();
            res.setHeader("X-Operation-ID", correlation.operationId);
            telemetry.breadcrumb("resume", { ...correlation });
            await pluginRegistry.coordinateStart(session.cwd, async () => host.resume!(body.sessionId as string, correlation));
          } else if (path === "/api/abort") {
            await host.abort(body.sessionId);
          } else {
            await host.newSession(body.sessionId);
          }
          json(res, 202, { accepted: true });
        } catch (error) {
          if (error instanceof PromptQueueError) { json(res, error.status, { error: error.message }); return; }
          if (error instanceof WorkspaceRegistryLockedError) { json(res, error.status, { error: error.message }); return; }
          const failure = pluginRegistry.requestFailure(error);
          if (failure) { json(res, failure.status, failure.body); return; }
          const message = error instanceof Error ? error.message : "请求失败";
          fail(error, message === "会话已切换" ? 409 : 400, message);
        }
        return;
      }
      json(res, 404, { error: "未找到" });
    } catch (cause) {
      if (!res.headersSent) fail(cause, 500, "请求失败");
      else { telemetry.capture(cause, { ...correlation, route: path, stage: "http_stream" }); res.end(); }
    }
  });
  // Exceed Node's default 5s idle keep-alive timeout to avoid constant server-side FINs
  // racing Chromium/Electron's pooled HTTP/1.1 sockets on loopback.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  const restartPort = Number(process.env.PI_WEBAPP_RESTART_PORT);
  const requestedPort = fixedPort ?? (fixedToken === tokenText && validPort(restartPort) ? restartPort : 0);
  let port: number;
  try { port = await listen(server, requestedPort, listenHost); }
  catch (cause) {
    telemetry.capture(cause, { stage: "listen" });
    await telemetry.close();
    const code = (cause as NodeJS.ErrnoException)?.code;
    if (code === "EADDRINUSE") throw new Error(`端口 ${requestedPort} 已被占用（EADDRINUSE）`, { cause });
    throw new Error(`无法监听 ${listenHost}:${requestedPort}：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  origin = new URL(`http://127.0.0.1:${port}`).origin;
  const disposeVoiceRelay = host.consumeVoiceRelayTicket
    ? installVoiceWsRelay(server, {
        getExpectedOrigin: () => origin,
        consumeTicket: ticket => host.consumeVoiceRelayTicket?.(ticket) ?? null,
      })
    : undefined;
  return {
    protocolVersion: 7,
    buildId,
    runPluginTool: (id, cwd, sessionId, action, input, signal) => pluginRegistry.runAgentAction(id, cwd, sessionId, action, input, signal),
    reportError(cause, context) { return telemetry.capture(cause, context); },
    breadcrumb(category, context) { telemetry.breadcrumb(category, context); },
    url: `${origin}/#${tokenText}`,
    publish(event) {
      if (event.type === "snapshot") remember(event.session);
      if (event.type === "update_state") event = { type: "update_state", status: enrichUpdateStatus(event.status) };
      if (event.type === "error" && !event.errorCode) {
        const errorId = event.errorId ?? (event.errorReported ? undefined : telemetry.capture(new Error("Agent execution failed"), { stage: "agent", requestId: event.requestId, operationId: event.operationId }));
        event = { ...event, errorCode: "unexpected_error", ...(errorId ? { errorId } : {}) };
      }
      if (event.type === "error") event = { ...event, errorReported: event.errorReported ?? telemetry.enabled };
      if (event.type === "snapshot") for (const [id, attachment] of attachments) if (attachment.sessionId !== event.session.sessionId) attachments.delete(id);
      streams.publish(event);
    },
    async close(options) {
      closed = true;
      stopScheduleTimer();
      perfMonitor.dispose();
      disposeVoiceRelay?.();
      logins.close();
      await pluginRegistry.close();
      streams.close(options?.reconnect ?? restarting);
      let force: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          // Cancelled browser streams can leave half-open sockets which otherwise block /reload.
          force = setTimeout(() => server.closeAllConnections(), 50).unref();
        });
      } finally { clearTimeout(force); await telemetry.close(); }
    },
  };
}
