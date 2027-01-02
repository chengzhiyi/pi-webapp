import { localize as t, useLocale } from "#ui/locale/preference.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ViewMessage as WireViewMessage, SessionView as WireSessionView, WebPluginCatalogView,
  WorkspaceListView, DirectoryListing, DirectoryPickerKind, ModelOption, CommandOption,
  AttachmentReceipt, ConfigKind, ConfigScope, ConfigView, UpdateStatus, UpdateChannel, UpdateRequest, UpdateBlocker, LoginMethod,
  ProviderView, ProviderModelsView, ProviderModelChange, CustomProviderInput, LoginView, PromptDelivery, QueuedPromptAction,
  SessionTreeView, SessionTreeNavigateRequest, SessionTreeNavigateResult,
  SideChatMode, SideChatView,
} from "../../contracts/bridge-contract.ts";
import type {
  FleetSnapshotView,
  PeerDelegatedSessionState,
  PeerSessionApproveInput,
  PeerSessionApproveResult,
  PeerStageOpenResult,
} from "../../contracts/fleet.ts";
import type {
  PeerAdapterRemoteOpenResult,
  WorkflowJobView,
} from "../../contracts/workspace-assets.ts";
export type {
  ViewBlock, ViewUsage, WorkspaceView, WorkspaceSessionView, WorkspaceListView,
  DirectoryEntry, DirectoryListing, DirectoryPickerKind, ModelOption, CommandOption,
  AttachmentReceipt, ConfigKind, ConfigScope, ResourceItem, ConfigView, UpdateStatus, UpdateChannel, UpdateRequest, UpdateStage, UpdateBlocker, ScheduledUpdateView,
  LoginMethod, ProviderView, ProviderModelFields, ProviderModelRow, ProviderModelsView,
  ProviderModelChange, CustomProviderInput, LoginPrompt, LoginEvent, LoginView,
  SessionTreeView, SessionTreeNodeView, SessionTreeNavigateRequest, SessionTreeNavigateResult,
  SideChatMode, SideChatView,
} from "../../contracts/bridge-contract.ts";
export type {
  FleetSnapshotView,
  PeerDelegatedSessionState,
  PeerSessionApproveInput,
  PeerSessionApproveResult,
  PeerStageOpenResult,
} from "../../contracts/fleet.ts";
export type {
  PeerAdapterRemoteOpenResult,
  WorkflowJobView,
} from "../../contracts/workspace-assets.ts";
import { accessToken } from "./access-token.ts";
import { startBridgeEventStream } from "./event-stream.ts";
import { HttpError } from "./http-error.ts";
import { applySessionSnapshotPatch } from "../../contracts/session-patch.ts";
import { bridgeFetch, bridgeJson, isBridgeTransportFailure } from "../app/telemetry/telemetry-fetch.ts";
import { breadcrumb, ignoreError, isPageUnloading, markPageUnloading, reportError, setTelemetryState } from "../app/telemetry/telemetry.ts";
import type { PluginManagementView, PluginToggle } from "../../contracts/plugins.ts";
import type { SelectionRefVerifyResult, SelectionReference, SelectionReferenceInput } from "../../contracts/selection-reference.ts";

/** Optimistic presentation state is deliberately not part of the wire DTO. */
export interface ViewMessage extends WireViewMessage { localFiles?: File[] }
export interface SessionView extends Omit<WireSessionView, "messages" | "streaming"> {
  /** Browser-owned: this run delivered a reply and is still settling. */
  settlingReply?: boolean;
  messages: ViewMessage[];
  streaming?: ViewMessage | null;
}
export type ConnectionState = "missing-token" | "connecting" | "connected" | "disconnected";
export type ModelsStatus = "loading" | "ready" | "error";

const token = accessToken();

async function post(path: string, body: object, signal?: AbortSignal) {
  return bridgeJson(await bridgeFetch(path, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal,
  }));
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  return bridgeJson(await bridgeFetch(path, { headers: { Authorization: `Bearer ${token}` }, signal })) as Promise<T>;
}

/** HTTP error from peer bridge routes carrying structured `errorCode` (e.g. `"already_resolved"`). */
export class PeerHttpError extends HttpError {
  readonly errorCode?: string | undefined;

  constructor(message: string, status: number, errorCode?: string, reason?: string) {
    super(message, status, reason);
    this.name = "PeerHttpError";
    this.errorCode = errorCode;
  }
}

export async function postPeerJson<T>(path: string, body: object, signal?: AbortSignal): Promise<T> {
  const result = await bridgeFetch(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const { response, correlation, route } = result;
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (cause) {
    if (isPageUnloading()) {
      if (typeof cause === "object" && cause !== null) ignoreError(cause);
    } else {
      reportError(cause, { ...correlation, route, status: response.status, stage: "response_parse" });
    }
    throw cause;
  }
  if (!response.ok) {
    const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    const message = typeof record?.error === "string" ? record.error : `Request failed: ${response.status}`;
    const reason = typeof record?.reason === "string" ? record.reason : undefined;
    const errorCode = typeof record?.errorCode === "string" ? record.errorCode : undefined;
    const error = new PeerHttpError(message, response.status, errorCode, reason);
    const serverCaptured = typeof record?.errorId === "string" && /^[a-f0-9]{32}$/.test(record.errorId);
    const expected = errorCode === "validation_error" || (response.status < 500 && errorCode !== "unexpected_error");
    if (serverCaptured || record?.errorReported === true || expected) ignoreError(error);
    else {
      reportError(error, { ...correlation, route, status: response.status, stage: "http" });
      ignoreError(error);
    }
    throw error;
  }
  return parsed as T;
}

export interface FleetOrderingGuard {
  startRequest(): number;
  shouldApplyRequest(seq: number): boolean;
  recordEvent(): number;
}

/** Monotonic request/event guard so an earlier GET finishing first never drops a newer forced refresh. */
export function createFleetOrderingGuard(): FleetOrderingGuard {
  let latestSeq = 0;
  let appliedSeq = 0;
  return {
    startRequest() {
      latestSeq += 1;
      return latestSeq;
    },
    shouldApplyRequest(seq: number) {
      if (seq > appliedSeq) {
        appliedSeq = seq;
        return true;
      }
      return false;
    },
    recordEvent() {
      latestSeq += 1;
      appliedSeq = latestSeq;
      return latestSeq;
    },
  };
}

export async function fetchFleetSnapshot(
  options?: { force?: boolean },
  signal?: AbortSignal,
): Promise<FleetSnapshotView> {
  const url = options?.force ? "/api/peers/fleet?refresh=1" : "/api/peers/fleet";
  return get<FleetSnapshotView>(url, signal);
}

export async function cancelPeerJob(jobId: string, signal?: AbortSignal): Promise<WorkflowJobView> {
  return postPeerJson<WorkflowJobView>(`/api/peers/jobs/${encodeURIComponent(jobId)}/cancel`, {}, signal);
}

export async function materializePeerJob(
  jobId: string,
  path?: string,
  signal?: AbortSignal,
): Promise<WorkflowJobView> {
  return postPeerJson<WorkflowJobView>(
    `/api/peers/jobs/${encodeURIComponent(jobId)}/materialize`,
    path ? { path } : {},
    signal,
  );
}

export async function remoteOpenPeerAsset(
  input: { peerId: string; path: string; pluginHint?: string; sessionId?: string },
  signal?: AbortSignal,
): Promise<PeerAdapterRemoteOpenResult> {
  return postPeerJson<PeerAdapterRemoteOpenResult>(
    "/api/peers/remote-open",
    {
      peerId: input.peerId,
      path: input.path,
      ...(input.pluginHint ? { pluginHint: input.pluginHint } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    },
    signal,
  );
}

export async function getSubagentHistory(workspaceId: string, id: string, signal?: AbortSignal) {
  return get<ViewMessage[]>(`/api/subagent-history?${new URLSearchParams({ workspaceId, id })}`, signal);
}

import { isLoopbackHostname } from "./loopback-host.ts";
export { isLoopbackHostname } from "./loopback-host.ts";

const EMPTY_FLEET: FleetSnapshotView = {
  configured: false,
  localHostname: "",
  machines: [],
  pendingApprovals: [],
  jobs: [],
  syncedAt: null,
};

export function usePiBridge() {
  const locale = useLocale();
  const [session, setSession] = useState<SessionView | null>(null);
  const [streaming, setStreaming] = useState<ViewMessage | null>(null);
  const [sideChats, setSideChats] = useState<Record<string, SideChatView>>({});
  const [sideChatStreams, setSideChatStreams] = useState<Record<string, ViewMessage | null>>({});
  const [connection, setConnection] = useState<ConnectionState>(token ? "connecting" : "missing-token");
  const [error, setError] = useState("");
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelsStatus, setModelsStatus] = useState<ModelsStatus>("loading");
  const [commandCatalog, setCommandCatalog] = useState<{ sessionId: string; items: CommandOption[] } | null>(null);
  const sessionId = session?.sessionId;
  const [workspaces, setWorkspaces] = useState<WorkspaceListView>({ items: [], activeId: null, sessions: [] });
  const [fleet, setFleet] = useState<FleetSnapshotView>(EMPTY_FLEET);
  const fleetRef = useRef<FleetSnapshotView>(EMPTY_FLEET);
  fleetRef.current = fleet;
  const fleetOrderingRef = useRef<FleetOrderingGuard | null>(null);
  if (!fleetOrderingRef.current) fleetOrderingRef.current = createFleetOrderingGuard();
  const refreshFleet = useCallback(async (options?: { force?: boolean }): Promise<FleetSnapshotView> => {
    const ordering = fleetOrderingRef.current!;
    const seq = ordering.startRequest();
    const value = await fetchFleetSnapshot(options);
    if (ordering.shouldApplyRequest(seq)) {
      fleetRef.current = value;
      setFleet(value);
      return value;
    }
    return fleetRef.current;
  }, []);
  const [directoryPickerKind, setDirectoryPickerKind] = useState<DirectoryPickerKind | null>(null);
  const [disabledPlugins, setDisabledPlugins] = useState<string[]>([]);
  const disabledPluginsRef = useRef<string[] | null>(null);
  const [pluginGeneration, setPluginGeneration] = useState(0);
  const [hostedPluginGeneration, setHostedPluginGeneration] = useState(0);
  const [updateState, setUpdateState] = useState<UpdateStatus | null>(null);

  useEffect(() => {
    if (!token) {
      return;
    }
    let latestStream: ViewMessage | null = null;
    let latestSession: SessionView | null = null;
    let awaitingReplySnapshot = false;
    let settlingReply = false;
    const applyStream = (message: ViewMessage | null) => {
      if (Boolean(message) !== Boolean(latestStream)) breadcrumb(message ? "stream_start" : "stream_end");
      latestStream = message;
      setStreaming(message);
    };
    let sessionEpoch = 0;
    let resyncAbort: AbortController | null = null;
    const cancelResync = () => {
      resyncAbort?.abort();
      resyncAbort = null;
    };
    const applySession = (next: SessionView) => {
      const previous = latestSession;
      const sameRun = previous?.sessionId === next.sessionId && previous.activityId === next.activityId;
      const latestTurnMessage = (snapshot: SessionView) => {
        for (let i = snapshot.messages.length - 1; i >= 0; i--) {
          const message = snapshot.messages[i];
          if (message?.role === "assistant" || message?.role === "user" || message?.role === "tool") return message;
        }
        return undefined;
      };
      const reply = latestTurnMessage(next);
      settlingReply = sameRun && !next.idle && !next.streaming && reply?.role === "assistant" && !reply.error
        && (settlingReply || latestTurnMessage(previous)?.id !== reply.id)
        && reply.blocks.some(block => block.kind === "text" && block.text.trim())
        && !reply.blocks.some(block => block.kind === "toolCall");
      latestSession = next;
      setSession(settlingReply ? { ...next, settlingReply } : next);
      setTelemetryState({ sessionId: next.sessionId, idle: next.idle, model: next.model, thinkingLevel: next.thinkingLevel, messageCount: next.messages?.length ?? 0 });
      if (next.idle || !sameRun || next.streaming) {
        awaitingReplySnapshot = false;
        applyStream(next.streaming ?? null);
      } else if ("streaming" in next || awaitingReplySnapshot) {
        // Older hosts can clear the stream before a replacement is present, including on reconnect.
        const lastReplyId = (snapshot: SessionView) => {
          for (let i = snapshot.messages.length - 1; i >= 0; i--) {
            const message = snapshot.messages[i];
            if (message?.role === "assistant") return message.id;
          }
          return undefined;
        };
        awaitingReplySnapshot = Boolean(latestStream?.blocks.some(block => block.kind === "text" && block.text.trim()))
          && lastReplyId(previous) === lastReplyId(next);
        if (!awaitingReplySnapshot) applyStream(null);
      }
    };
    const stopStream = startBridgeEventStream({
      connect: (signal) => bridgeFetch("/api/events", {
        headers: { Authorization: `Bearer ${token}`, "X-Pi-Event-Patches": "1" },
        // Firefox serializes concurrent cacheable GETs for an identical URL
        // until the first response completes. This NDJSON stream never does.
        cache: "no-store",
        signal,
      }),
      readErrorResponse: bridgeJson,
      onConnected: (signal, acceptsWorkspaceBootstrap) => {
        void get<WorkspaceListView>("/api/workspaces", signal).then((value) => {
          if (acceptsWorkspaceBootstrap()) setWorkspaces(value);
        }).catch(() => {});
        const ordering = fleetOrderingRef.current!;
        const fleetSeq = ordering.startRequest();
        void fetchFleetSnapshot(undefined, signal).then((value) => {
          if (!signal.aborted && ordering.shouldApplyRequest(fleetSeq)) {
            fleetRef.current = value;
            setFleet(value);
          }
        }).catch(() => {});
      },
      onEvent: (event) => {
        if (event.type === "snapshot") {
          sessionEpoch += 1;
          cancelResync();
          applySession(event.session);
        }
        if (event.type === "snapshot_patch") {
          const patched = applySessionSnapshotPatch(latestSession, event.patch);
          if (patched) {
            sessionEpoch += 1;
            cancelResync();
            applySession(patched);
          } else {
            cancelResync();
            const controller = new AbortController();
            resyncAbort = controller;
            const expectedEpoch = sessionEpoch;
            void get<WireSessionView>("/api/session", controller.signal).then((fresh) => {
              if (!controller.signal.aborted && sessionEpoch === expectedEpoch) {
                sessionEpoch += 1;
                resyncAbort = null;
                applySession(fresh);
              }
            }).catch(() => {});
          }
        }
        if (event.type === "stream") {
          // Keep visible text until a snapshot can replace it. Thinking-only and
          // tool-only frames may disappear while the turn is still running.
          awaitingReplySnapshot = !event.message && latestSession?.idle === false
            && Boolean(latestStream?.blocks.some(block => block.kind === "text" && block.text.trim()));
          if (!awaitingReplySnapshot) applyStream(event.message);
          // A new response proves a transient model failure is being retried.
          if (event.message) {
            if (settlingReply) {
              settlingReply = false;
              setSession(latestSession);
            }
            setError("");
          }
        }
        if (event.type === "side_chat") {
          setSideChats((current) => ({ ...current, [event.chat.sideChatId]: event.chat }));
          if (event.chat.idle || "streaming" in event.chat) {
            setSideChatStreams((current) => ({ ...current, [event.chat.sideChatId]: event.chat.streaming ?? null }));
          }
        }
        if (event.type === "side_chat_stream") {
          setSideChatStreams((current) => ({ ...current, [event.sideChatId]: event.message }));
        }
        if (event.type === "side_chat_closed") {
          setSideChats((current) => {
            if (!(event.sideChatId in current)) return current;
            const next = { ...current };
            delete next[event.sideChatId];
            return next;
          });
          setSideChatStreams((current) => {
            if (!(event.sideChatId in current)) return current;
            const next = { ...current };
            delete next[event.sideChatId];
            return next;
          });
        }
        if (event.type === "workspaces") {
          setWorkspaces(event.value);
        }
        if (event.type === "fleet") {
          fleetOrderingRef.current!.recordEvent();
          fleetRef.current = event.snapshot;
          setFleet(event.snapshot);
        }
        if (event.type === "update_state") {
          setUpdateState(event.status);
        }
        if (event.type === "error") {
          // A failed reply explains itself in the transcript; only other failures need a toast.
          if (!event.inTranscript) setError(event.message);
          if (!event.errorId && !event.errorReported && event.errorCode !== "validation_error") reportError(new Error("Agent response failed"), { stage: "agent", code: "agent_failed", requestId: event.requestId, operationId: event.operationId });
          breadcrumb("agent_error", { errorId: event.errorId, requestId: event.requestId, operationId: event.operationId });
        }
        if (event.type === "hosted_plugins_changed") setHostedPluginGeneration(value => value + 1);
        if (event.type === "hosted_revision_changed" && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("pi:hosted-revision-changed", { detail: event.event }));
        }
        if (event.type === "session_activity" && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("pi:session-activity", { detail: event.event }));
        }
        if (event.type === "plugin_state") {
          const previous = disabledPluginsRef.current;
          disabledPluginsRef.current = event.disabled;
          const unchanged = previous !== null
            && previous.length === event.disabled.length
            && previous.every((id, index) => id === event.disabled[index]);
          if (!unchanged) {
            setDisabledPlugins(event.disabled);
            setPluginGeneration(value => value + 1);
          }
        }
      },
      onConnectionChange: setConnection,
      onTelemetryState: setTelemetryState,
      onBreadcrumb: breadcrumb,
      onReportError: (cause, context) => {
        if (!isPageUnloading()) reportError(cause, context);
      },
      onError: setError,
      onDisconnected: () => { sessionEpoch += 1; cancelResync(); disabledPluginsRef.current = null; setModelsStatus("loading"); },
      onReload: () => {
        markPageUnloading();
        window.location.reload();
      },
      messages: {
        invalidToken: () => t("访问令牌无效，请在 Pi 中重新输入 /web。", "Invalid access token. Run /web again in Pi."),
        connectFailed: () => t("无法连接 Pi，正在重试。", "Could not connect to Pi. Retrying…"),
        serviceStopped: () => t("Pi 网页服务已关闭，请在 Pi 中重新输入 /web。", "The Pi web service stopped. Run /web again in Pi."),
        connectionClosed: () => t("与 Pi 的连接已中断，正在重连。", "Connection to Pi lost. Reconnecting…"),
      },
    });
    return () => {
      sessionEpoch += 1;
      cancelResync();
      stopStream();
    };
  }, []);

  useEffect(() => {
    if (!token) setError(t("请在 Pi 终端输入 /web，打开显示的完整地址。", "Enter /web in the Pi terminal and open the full address shown."));
  }, [locale]);

  useEffect(() => {
    if (connection !== "connected") return;
    let active = true;
    void get<PluginManagementView>("/api/plugin-management").then(view => {
      if (!active) return;
      const nextDisabled = view.items.filter(plugin => !plugin.enabled).map(plugin => plugin.id);
      disabledPluginsRef.current = nextDisabled;
      setDisabledPlugins(previous => previous.length === nextDisabled.length && previous.every((id, index) => id === nextDisabled[index]) ? previous : nextDisabled);
    }).catch(() => { /* Catalog loading reports management availability separately. */ });
    return () => { active = false; };
  }, [connection]);

  useEffect(() => {
    if (connection !== "connected") return;
    let active = true;
    setModelsStatus(previous => previous === "ready" ? previous : "loading");
    void get<ModelOption[]>("/api/models").then((items) => {
      if (!active) return;
      setModels(previous => previous.length === items.length && previous.every((model, index) => {
        const next = items[index]!;
        return model.provider === next.provider && model.providerName === next.providerName && model.id === next.id && model.name === next.name;
      }) ? previous : items);
      setModelsStatus("ready");
    }).catch((cause) => {
      if (active) { setModelsStatus("error"); setError(cause instanceof Error ? cause.message : t("无法获取模型列表", "Could not load the model list")); }
    });
    return () => { active = false; };
  }, [connection, sessionId]);

  useEffect(() => {
    if (connection !== "connected" || !sessionId) return;
    const controller = new AbortController();
    void get<CommandOption[]>("/api/commands", controller.signal).then((items) => {
      if (!controller.signal.aborted) setCommandCatalog({ sessionId, items });
    }).catch(() => { if (!controller.signal.aborted) setCommandCatalog(null); });
    return () => controller.abort();
  }, [connection, sessionId]);

  useEffect(() => {
    if (connection !== "connected") return;
    if (typeof window !== "undefined" && !isLoopbackHostname(window.location.hostname)) {
      setDirectoryPickerKind("browse");
      return;
    }
    let active = true;
    void get<{ kind: DirectoryPickerKind }>("/api/directory/capability").then((value) => { if (active) setDirectoryPickerKind(value.kind); }).catch(() => { if (active) setDirectoryPickerKind("browse"); });
    return () => { active = false; };
  }, [connection]);

  return {
    session,
    streaming,
    connection,
    error,
    models,
    modelsStatus,
    commands: connection === "connected" && commandCatalog?.sessionId === sessionId ? commandCatalog?.items ?? [] : [],
    workspaces,
    fleet,
    refreshFleet,
    async openPeerStage(input: { peerId: string; workspaceId?: string; sessionId?: string }): Promise<PeerStageOpenResult> {
      return postPeerJson<PeerStageOpenResult>("/api/peers/stage-open", {
        peerId: input.peerId,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      });
    },
    async approvePeerSession(input: PeerSessionApproveInput): Promise<PeerSessionApproveResult> {
      return postPeerJson<PeerSessionApproveResult>("/api/peers/sessions/approve", input);
    },
    async abortPeerSession(input: { peerId: string; sessionId: string }): Promise<{ ok: true; state: PeerDelegatedSessionState }> {
      return postPeerJson<{ ok: true; state: PeerDelegatedSessionState }>("/api/peers/sessions/abort", {
        peerId: input.peerId,
        sessionId: input.sessionId,
      });
    },
    async markDelegationRead(input: { peerId: string; sessionId: string }): Promise<{ ok: true }> {
      return postPeerJson<{ ok: true }>("/api/peers/delegations/read", {
        peerId: input.peerId,
        sessionId: input.sessionId,
      });
    },
    cancelPeerJob(jobId: string): Promise<WorkflowJobView> {
      return cancelPeerJob(jobId);
    },
    materializePeerJob(jobId: string, path?: string): Promise<WorkflowJobView> {
      return materializePeerJob(jobId, path);
    },
    remoteOpenPeerAsset(input: { peerId: string; path: string; pluginHint?: string; sessionId?: string }): Promise<PeerAdapterRemoteOpenResult> {
      return remoteOpenPeerAsset(input);
    },
    directoryPickerKind,
    async resolvePluginInteraction(pluginId: string, requestId: string, value: unknown): Promise<void> {
      if (!session) throw new Error("No active session");
      await post("/api/plugin-interaction", { sessionId: session.sessionId, pluginId, requestId, value });
    },
    plugins: () => get<WebPluginCatalogView>("/api/plugins"),
    async invokePluginAction<T = unknown>(pluginId: string, action: string, input?: unknown): Promise<T> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const response = await post("/api/plugin-action", { sessionId: session.sessionId, pluginId, action, input }) as { value: T };
      return response.value;
    },
    async pickDirectory(): Promise<string | null> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const result = await post("/api/directory/pick", { sessionId: session.sessionId });
      return result.path;
    },
    async listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return post("/api/directory/list", { sessionId: session.sessionId, ...(path === undefined ? {} : { path }) }, signal);
    },
    async createDirectory(path: string, name: string): Promise<string> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const result = await post("/api/directory/create", { sessionId: session.sessionId, path, name });
      return result.path;
    },
    disabledPlugins, pluginGeneration, hostedPluginGeneration,
    getPluginManagement: (signal?: AbortSignal) => get<PluginManagementView>("/api/plugin-management", signal),
    async togglePlugin(input: PluginToggle): Promise<PluginManagementView> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return post("/api/plugin-management", { sessionId: session.sessionId, ...input });
    },
    clearError: () => setError(""),
    async upload(file: File, signal?: AbortSignal): Promise<AttachmentReceipt> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const url = `/api/attachment?sessionId=${encodeURIComponent(session.sessionId)}&name=${encodeURIComponent(file.name)}`;
      const uploaded = await bridgeFetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": file.type || "application/octet-stream" },
        body: file,
        signal,
      });
      const response = uploaded.response;
      if (response.status === 404) throw new Error(t("当前 Pi 桥接服务仍是旧版。请在 Pi 中输入 /reload，再输入 /web 并打开新地址，然后重试上传。", "The Pi bridge is outdated. Run /reload, then /web in Pi, open the new address, and retry the upload."));
      return await bridgeJson(uploaded, signal) as AttachmentReceipt;
    },
    async discardAttachment(id: string): Promise<void> {
      if (!session || connection !== "connected") return;
      await post("/api/attachment/remove", { sessionId: session.sessionId, id });
    },
    async updateQueuedPrompt(id: string, revision: number, action: QueuedPromptAction): Promise<void> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/prompt-queue", { sessionId: session.sessionId, id, revision, action });
    },
    async send(text: string, attachments: string[] = [], delivery?: PromptDelivery, selectionRefs?: readonly SelectionReference[]) {
      if (!session || connection !== "connected") return;
      setError("");
      try {
        await post("/api/message", {
          sessionId: session.sessionId,
          text,
          attachments,
          delivery,
          ...(selectionRefs?.length ? { selectionRefs } : {}),
        });
      }
      catch (cause) {
        setError(isBridgeTransportFailure(cause)
          ? t("发送结果未确认，请查看会话后再决定是否重发。", "Could not confirm delivery. Check the conversation before sending again.")
          : cause instanceof Error ? cause.message : t("发送失败", "Send failed"));
        // Delivery may already have happened. Restore the draft, but never retry the POST here.
        throw cause;
      }
    },
    async prepareSelectionRef(
      pluginId: string,
      panelKind: string | undefined,
      contentId: string | undefined,
      input: SelectionReferenceInput,
    ): Promise<SelectionReference> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const response = await post("/api/selection-ref/prepare", {
        sessionId: session.sessionId,
        pluginId,
        ...(panelKind ? { panelKind } : {}),
        ...(contentId ? { contentId } : {}),
        ...input,
      }) as { ref: SelectionReference };
      return response.ref;
    },
    async verifySelectionRef(ref: SelectionReference): Promise<SelectionRefVerifyResult> {
      if (!session || connection !== "connected") {
        return { ok: false, code: "session_mismatch", message: t("Pi 会话不可用", "Pi session is unavailable") };
      }
      return post("/api/selection-ref/verify", {
        sessionId: session.sessionId,
        ref,
      }) as Promise<SelectionRefVerifyResult>;
    },
    async loadMessageImage(messageId: string, index: number, signal: AbortSignal): Promise<Blob> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const url = `/api/image?sessionId=${encodeURIComponent(session.sessionId)}&messageId=${encodeURIComponent(messageId)}&index=${index}`;
      const result = await bridgeFetch(url, { headers: { Authorization: `Bearer ${token}` }, signal });
      if (!result.response.ok) await bridgeJson(result, signal);
      try { return await result.response.blob(); }
      catch (cause) {
        if (!signal.aborted) reportError(cause, { ...result.correlation, route: result.route, stage: "image_read" });
        throw cause;
      }
    },
    async stop() {
      if (!session || connection !== "connected") return;
      try { await post("/api/abort", { sessionId: session.sessionId }); setError(""); }
      catch (cause) { setError(cause instanceof Error ? cause.message : t("停止失败", "Could not stop")); throw cause; }
    },
    async resume() {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      setError("");
      try { await post("/api/resume", { sessionId: session.sessionId }); }
      catch (cause) { setError(cause instanceof Error ? cause.message : t("继续失败", "Could not continue")); throw cause; }
    },
    async compact() {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      try { await post("/api/compact", { sessionId: session.sessionId }); setError(""); }
      catch (cause) { setError(cause instanceof Error ? cause.message : t("压缩失败", "Compaction failed")); throw cause; }
    },
    async getSessionTree(signal?: AbortSignal): Promise<SessionTreeView> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return get<SessionTreeView>(`/api/session/tree?sessionId=${encodeURIComponent(session.sessionId)}`, signal);
    },
    async navigateTree(request: SessionTreeNavigateRequest): Promise<SessionTreeNavigateResult> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      setError("");
      try { return await post("/api/session/tree/navigate", { sessionId: session.sessionId, ...request }) as SessionTreeNavigateResult; }
      catch (cause) { setError(cause instanceof Error ? cause.message : t("切换分支失败", "Branch navigation failed")); throw cause; }
    },
    async abortTreeSummary(): Promise<void> {
      if (!session || connection !== "connected") return;
      await post("/api/session/tree/abort-summary", { sessionId: session.sessionId });
    },
    async setEntryLabel(entryId: string, label: string | undefined): Promise<SessionTreeView> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return post("/api/session/tree/label", { sessionId: session.sessionId, entryId, label: label ?? null }) as Promise<SessionTreeView>;
    },
    async newSession() {
      if (!session || connection !== "connected") return;
      try { await post("/api/new-session", { sessionId: session.sessionId }); }
      catch (cause) { setError(cause instanceof Error ? cause.message : t("无法创建新会话", "Could not create a new session")); throw cause; }
    },
    async addWorkspace(path: string, create: boolean) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return (await post("/api/workspace/add", { sessionId: session.sessionId, path, create }) as { sessionId?: string }).sessionId;
    },
    async newQuickChat() {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return (await post("/api/workspace/quick-chat", { sessionId: session.sessionId }) as { sessionId?: string }).sessionId;
    },
    async selectWorkspace(id: string) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/workspace/select", { sessionId: session.sessionId, id });
    },
    async newSessionInWorkspace(id: string) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return (await post("/api/workspace/new-session", { sessionId: session.sessionId, id }) as { sessionId?: string }).sessionId;
    },
    async removeWorkspace(id: string) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/workspace/remove", { sessionId: session.sessionId, id });
    },
    async selectSession(workspaceId: string, id: string, path: string | null) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/session/select", { sessionId: session.sessionId, workspaceId, id, path: path ?? "" });
    },
    async renameSession(workspaceId: string, id: string, path: string | null, name: string) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/session/rename", { sessionId: session.sessionId, workspaceId, id, path: path ?? "", name });
    },
    async deleteSession(workspaceId: string, id: string, path: string | null) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/session/delete", { sessionId: session.sessionId, workspaceId, id, path: path ?? "" });
    },
    async setModel(provider: string, id: string) {
      if (!session || connection !== "connected") return;
      try { await post("/api/model", { sessionId: session.sessionId, provider, id }); setError(""); }
      catch (cause) { setError(cause instanceof Error ? cause.message : t("切换模型失败", "Could not change model")); throw cause; }
    },
    async setThinkingLevel(level: string) {
      if (!session || connection !== "connected") return;
      try { await post("/api/thinking-level", { sessionId: session.sessionId, level }); setError(""); }
      catch (cause) { setError(cause instanceof Error ? cause.message : t("切换推理强度失败", "Could not change reasoning effort")); throw cause; }
    },
    async getConfig() { return get<ConfigView>("/api/config"); },
    updateState,
    async getUpdate(signal?: AbortSignal, options?: { refresh?: boolean }) {
      const status = await get<UpdateStatus>(options?.refresh ? "/api/update?refresh=1" : "/api/update", signal);
      if (!signal?.aborted) setUpdateState(status);
      return status;
    },
    async getRunningVersion(signal?: AbortSignal) {
      // Restart polling expects the service to be briefly unavailable; HTTP/parse errors still report normally.
      return bridgeJson(await bridgeFetch("/api/update/version", { headers: { Authorization: `Bearer ${token}` }, signal }, { expectedNetworkFailure: true })) as Promise<{ current: string | null }>;
    },
    async setUpdateChannel(channel: UpdateChannel): Promise<{ channel: UpdateChannel }> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return post("/api/update/channel", { sessionId: session.sessionId, channel });
    },
    async cancelUpdate(scope?: "all" | "schedule"): Promise<void> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/update/cancel", { sessionId: session.sessionId, ...(scope ? { scope } : {}) });
    },
    async update(request?: UpdateRequest): Promise<{ accepted?: boolean; status?: "restarting" | "scheduled" | "staging"; version: string; blockers?: UpdateBlocker[]; canForce?: boolean }> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return post("/api/update", { sessionId: session.sessionId, ...request });
    },
    async getProviders() { return get<ProviderView[]>("/api/providers"); },
    async getProviderModels(providerId: string) { return get<ProviderModelsView>(`/api/provider/models?providerId=${encodeURIComponent(providerId)}`); },
    async updateProviderModel(providerId: string, change: ProviderModelChange): Promise<void> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/provider/models", { sessionId: session.sessionId, providerId, change });
      try { setModels(await get<ModelOption[]>("/api/models")); setModelsStatus("ready"); }
      catch { setError(t("模型已保存，但会话模型列表暂时无法刷新。", "Model saved, but the conversation model list could not refresh.")); }
    },
    async logoutProvider(providerId: string): Promise<void> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/provider/logout", { sessionId: session.sessionId, providerId });
      try { setModels(await get<ModelOption[]>("/api/models")); setModelsStatus("ready"); }
      catch { setError(t("认证已移除，但会话模型列表暂时无法刷新。", "Credentials removed, but the conversation model list could not refresh.")); }
    },
    async addCustomProvider(provider: CustomProviderInput): Promise<void> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/provider/custom", { sessionId: session.sessionId, provider });
    },
    async startProviderLogin(providerId: string, method: LoginMethod, initialSecret?: string): Promise<{ id: string }> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return post("/api/provider/login", { sessionId: session.sessionId, providerId, method, ...(initialSecret === undefined ? {} : { initialSecret }) });
    },
    async getProviderLogin(id: string) { return get<LoginView>(`/api/provider/login?id=${encodeURIComponent(id)}`); },
    async getActiveProviderLogin() { return (await get<{ active: LoginView | null }>("/api/provider/login/active")).active; },
    async respondProviderLogin(id: string, value: string) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      await post("/api/provider/login/respond", { sessionId: session.sessionId, id, value });
    },
    async cancelProviderLogin(id: string) {
      if (!session || connection !== "connected") return;
      await post("/api/provider/login/cancel", { sessionId: session.sessionId, id });
    },
    async refreshModels(): Promise<ModelOption[]> {
      const next = await get<ModelOption[]>("/api/models");
      setModels(next);
      setModelsStatus("ready");
      return next;
    },
    async updateConfig(kind: ConfigKind, scope: ConfigScope, action: "add" | "remove", value: string) {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      return post("/api/config", { sessionId: session.sessionId, kind, scope, action, value }) as Promise<ConfigView>;
    },
    sideChats,
    sideChatStreams,
    async listSideChats(parentSessionId?: string): Promise<SideChatView[]> {
      if (!session || connection !== "connected") return [];
      const target = parentSessionId ?? session.sessionId;
      const result = await get<{ chats: SideChatView[] }>(`/api/side-chat?parentSessionId=${encodeURIComponent(target)}`);
      setSideChats((current) => {
        const next = { ...current };
        for (const chat of result.chats) next[chat.sideChatId] = chat;
        return next;
      });
      return result.chats;
    },
    async openSideChat(sideChatId: string, options?: { mode?: SideChatMode; includeParentContext?: boolean }): Promise<SideChatView> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const chat = await post("/api/side-chat/open", { sessionId: session.sessionId, sideChatId, ...options }) as SideChatView;
      setSideChats((current) => ({ ...current, [chat.sideChatId]: chat }));
      return chat;
    },
    async sendSideChat(sideChatId: string, text: string, options?: { mode?: SideChatMode; includeParentContext?: boolean; provider?: string; modelId?: string; thinkingLevel?: string }): Promise<SideChatView> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const chat = await post("/api/side-chat/send", { sessionId: session.sessionId, sideChatId, text, ...options }) as SideChatView;
      setSideChats((current) => ({ ...current, [chat.sideChatId]: chat }));
      return chat;
    },
    async abortSideChat(sideChatId: string): Promise<void> {
      if (!session || connection !== "connected") return;
      await post("/api/side-chat/abort", { sessionId: session.sessionId, sideChatId });
    },
    async resetSideChat(sideChatId: string, options?: { mode?: SideChatMode; includeParentContext?: boolean }): Promise<SideChatView> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const chat = await post("/api/side-chat/reset", { sessionId: session.sessionId, sideChatId, ...options }) as SideChatView;
      setSideChats((current) => ({ ...current, [chat.sideChatId]: chat }));
      setSideChatStreams((current) => ({ ...current, [chat.sideChatId]: null }));
      return chat;
    },
    async configureSideChat(sideChatId: string, update: { mode?: SideChatMode; provider?: string; modelId?: string; thinkingLevel?: string }): Promise<SideChatView> {
      if (!session || connection !== "connected") throw new Error(t("Pi 会话不可用", "Pi session is unavailable"));
      const chat = await post("/api/side-chat/config", { sessionId: session.sessionId, sideChatId, ...update }) as SideChatView;
      setSideChats((current) => ({ ...current, [chat.sideChatId]: chat }));
      return chat;
    },
    async closeSideChat(sideChatId: string): Promise<void> {
      if (!session || connection !== "connected") return;
      await post("/api/side-chat/close", { sessionId: session.sessionId, sideChatId });
    },
  };
}
