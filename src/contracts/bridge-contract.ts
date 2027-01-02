import type { PluginEntry, WebInteraction } from "@chengzhiyi/pi-web-protocol";
import type { FleetSnapshotView } from "./fleet.ts";
import type { ErrorCorrelation } from "./telemetry.ts";
import type { HostedSessionActivityEvent } from "./voice-companion.ts";
import type { HostedRevisionChangedEvent } from "./revisions.ts";

/** Wire DTOs only: no Pi runtime objects, Node values or browser-owned File state. */
export const SESSION_SCHEMA_VERSION = 1 as const;

export interface ViewBlock {
  kind: "text" | "thinking" | "image" | "toolCall";
  text: string;
  toolName?: string;
  toolCallId?: string;
}
export interface ViewUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
  cost: number;
  /** Milliseconds from request start to first streamed content delta (includes network & queue). */
  ttftMs?: number;
  /** Milliseconds spent decoding tokens (first delta to message end; excludes tool execution). */
  decodeMs?: number;
}
export interface SubagentNotice {
  status: "completed" | "failed" | "cancelled" | "unknown";
  description?: string;
}
export interface BranchSummaryNotice {
  fromId: string;
}
export interface ViewMessage {
  id: string;
  role: "user" | "assistant" | "tool" | "notice";
  timestamp: string;
  blocks: ViewBlock[];
  /** The blocks of a subagent notice are details for the trajectory, not chat text. */
  subagentNotice?: SubagentNotice;
  /** Present on a notice message projected from a Pi branch_summary session entry. */
  branchSummary?: BranchSummaryNotice;
  /** Provenance of a user-role message in a read-only subagent transcript. */
  subagentInput?: "dispatch" | "steering";
  isError?: boolean;
  toolCallId?: string;
  toolName?: string;
  usage?: ViewUsage;
  model?: string;
  error?: string;
  /** Transient live-stream rate estimate (tokens/sec), present only on active streaming snapshots. */
  liveTokPerSec?: number;
}
/** Runtime delivery policy, not an interruption or a new concurrent run. */
export type PromptDelivery = "steer" | "followUp";
export interface PromptQueue { steering: string[]; followUp: string[] }
export interface QueuedPrompt {
  id: string;
  revision: number;
  text: string;
  attachments: Array<{ name: string; image: boolean }>;
  status: "queued" | "sending";
  error?: string;
}
export type QueuedPromptAction = { kind: "edit"; text: string } | { kind: "remove" } | { kind: "steer" };

export interface SessionView {
  schemaVersion: typeof SESSION_SCHEMA_VERSION;
  sessionId: string;
  cwd: string;
  name: string;
  model: string | null;
  thinkingLevel: string | null;
  thinkingLevels: string[];
  idle: boolean;
  /** Increments on every agent run, distinguishing restarts within one chat. */
  activityId?: number;
  paused?: boolean;
  /** Native SDK queue; pending prompts are not yet transcript messages. */
  promptQueue?: PromptQueue;
  /** Host-owned pending submissions remain editable until handed to Pi. */
  queuedPrompts?: QueuedPrompt[];
  /** TUI contexts expose only whether a native queue is pending. */
  hasPendingPrompts?: boolean;
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | null;
  messages: ViewMessage[];
  pluginEntries: PluginEntry[];
  interactions?: WebInteraction[];
  streaming?: ViewMessage | null;
}
export interface WorkspaceView {
  id: string;
  path: string;
  title: string;
  /** Computed availability, absent in older records. */
  available?: boolean;
  /** Managed scratch workspace backing directory-free Quick Chats. */
  scratch?: boolean;
}
export interface SubagentSessionView {
  parentSessionId: string | null;
  agentId: string;
  agentType: string;
  dispatchCallId?: string;
  description?: string;
  status: SubagentNotice["status"] | "running";
}
export interface WorkspaceSessionView { id: string; workspaceId: string; path: string | null; name: string; modified: string; idle?: boolean; subagent?: SubagentSessionView }
export interface WorkspaceListView { items: WorkspaceView[]; activeId: string | null; sessions: WorkspaceSessionView[] }
export type SessionTreeEntryKind = "user" | "assistant" | "tool" | "branch_summary" | "compaction" | "custom" | "system";
export interface SessionTreeNodeView {
  id: string;
  parentId: string | null;
  kind: SessionTreeEntryKind;
  timestamp: string;
  text: string;
  fullText?: string;
  toolName?: string;
  isError?: boolean;
  label?: string;
  labelTimestamp?: string;
  settingsOnly?: boolean;
  children: SessionTreeNodeView[];
}
export interface SessionTreeView {
  sessionId: string;
  currentLeafId: string | null;
  canNavigate: boolean;
  canNavigateReason?: string;
  canAbortSummary?: boolean;
  roots: SessionTreeNodeView[];
}
export interface SessionTreeNavigateRequest {
  targetId: string;
  summarize?: boolean;
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
}
export interface SessionTreeNavigateResult {
  cancelled: boolean;
  aborted?: boolean;
  editorText?: string;
  summaryEntryId?: string;
}
export interface DirectoryEntry { name: string; path: string; hidden: boolean }
export interface DirectoryListing { path: string; home: string; separator: "/" | "\\"; crumbs: DirectoryEntry[]; entries: DirectoryEntry[]; truncated: boolean }
export type DirectoryPickerKind = "native" | "browse";
export interface ModelOption { provider: string; providerName?: string; id: string; name: string }
export interface CommandOption { name: string; description?: string }
export interface AttachmentReceipt { id: string; name: string; bytes: number }

export type ConfigKind = "packages" | "extensions" | "skills";
export type ConfigScope = "global" | "project";
export interface ResourceItem { name: string; path: string; source: string; scope: "user" | "project" | "temporary"; enabled: boolean }
export interface ConfigView {
  projectTrusted: boolean;
  global: Record<ConfigKind, string[]>;
  project: Record<ConfigKind, string[]>;
  installed: Record<ConfigKind, ResourceItem[]>;
}
export interface ConfigChange { sessionId: string; kind: ConfigKind; scope: ConfigScope; action: "add" | "remove"; value: string }
export type UpdateChannel = "stable" | "alpha";
export type UpdateStage = "idle" | "checking" | "staging" | "ready" | "scheduled" | "restarting";
export interface UpdateBlocker { kind: "chat" | "plugin_write" | "login" | "workflow_job" | "terminal"; message: string }
export interface ScheduledUpdateView { version: string; blockers: UpdateBlocker[]; canForce: boolean }
export interface UpdateRequest { channel?: UpdateChannel; version?: string; allowDowngrade?: boolean; /** The user confirmed closing terminals / unconfirmed plugin views. */ force?: boolean }
/** desktopShell identifies the shell that launched this backend, which may be shared by newer windows. */
export interface UpdateStatus { current: string; latest: string | null; available: boolean; canRestart: boolean; channel?: UpdateChannel; downgrade?: boolean; reason?: string; updatesPaused?: boolean; requiresDesktopUpgrade?: boolean; desktopShell?: { version: string; build: string }; launcher?: { version: string; desktopShell: { version: string; build: string }; packageUpdates: boolean; releaseChannels: boolean; handoffProtocol: number }; launcherHandoff?: { supported: boolean; required: boolean }; recovery?: { version: string; phase: string; canCancel: boolean }; pluginWarnings?: Array<{ pluginId: string; message: string }>; lastFailure?: { version: string; message: string }; stage?: UpdateStage; stagedVersion?: string; scheduled?: ScheduledUpdateView; lastCheckedAt?: string; backgroundError?: string; skippedFailedVersion?: string }
export type LoginMethod = "api_key" | "oauth";
export interface ProviderView { id: string; name: string; configured: boolean; storedCredential: boolean; methods: LoginMethod[] }
export interface ProviderModelFields { id: string; name?: string; contextWindow?: number; maxTokens?: number; input?: Array<"text" | "image"> }
export interface ProviderModelRow extends ProviderModelFields { source: "builtin" | "custom"; overridden: boolean; enabled?: boolean }
export interface ProviderModelsView { providerId: string; baseUrl?: string; models: ProviderModelRow[] }
export type ProviderModelChange =
  | { action: "save"; originalId?: string; model: ProviderModelFields }
  | { action: "remove"; id: string }
  | { action: "base_url"; baseUrl: string | null }
  | { action: "set_enabled"; id: string; enabled: boolean }
  | { action: "set_all_enabled"; enabled: boolean }
  | { action: "reset"; scope: "visibility" | "all" };
export type CustomProviderApi = "openai-completions" | "openai-responses" | "anthropic-messages";
export interface CustomProviderInput { id: string; name: string; baseUrl: string; api: CustomProviderApi; modelId: string }
export type LoginPrompt =
  | { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
  | { type: "select"; message: string; options: readonly { id: string; label: string; description?: string }[] };
export type LoginEvent =
  | { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number }
  | { type: "progress"; message: string };
export interface LoginView {
  id: string;
  providerId: string;
  method: LoginMethod;
  status: "running" | "waiting" | "done" | "error" | "cancelled";
  prompt?: LoginPrompt;
  event?: LoginEvent;
  authorization?: Extract<LoginEvent, { type: "auth_url" | "device_code" }>;
  error?: string;
  errorId?: string;
}
export interface WebPluginView { id: string; client: string; style?: string }
export interface WebPluginCatalogView { plugins: WebPluginView[]; errors: string[] }

export type SideChatMode = "chat" | "readonly";
export interface SideChatView {
  sideChatId: string;
  parentSessionId: string;
  cwd: string;
  mode: SideChatMode;
  includeParentContext: boolean;
  parentMessageCount: number;
  model: string | null;
  thinkingLevel: string | null;
  thinkingLevels: string[];
  idle: boolean;
  messages: ViewMessage[];
  streaming?: ViewMessage | null;
  error?: string;
}

export interface SessionSnapshotPatch {
  schemaVersion: typeof SESSION_SCHEMA_VERSION;
  sessionId: string;
  /** Expected length of the client's current messages array before appending. */
  baseMessageCount: number;
  /** ID of the last message currently held by the client (null when baseMessageCount === 0). */
  baseLastMessageId: string | null;
  cwd: string;
  name: string;
  model: string | null;
  thinkingLevel: string | null;
  thinkingLevels: string[];
  idle: boolean;
  /** Increments on every agent run, distinguishing restarts within one chat. */
  activityId?: number;
  paused?: boolean;
  /** Native SDK queue; pending prompts are not yet transcript messages. */
  promptQueue?: PromptQueue;
  /** Host-owned pending submissions remain editable until handed to Pi. */
  queuedPrompts?: QueuedPrompt[];
  /** TUI contexts expose only whether a native queue is pending. */
  hasPendingPrompts?: boolean;
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | null;
  appendMessages: ViewMessage[];
  /** Expected length of the client's current pluginEntries array when patching incrementally. */
  basePluginEntryCount?: number;
  appendPluginEntries?: PluginEntry[];
  /** Full replacement when pluginEntries shrank or changed in-place. */
  pluginEntries?: PluginEntry[];
  interactions?: WebInteraction[];
  streaming?: ViewMessage | null;
}

/** Bridge reload protocolVersion and plugin apiVersion are separate from session schema. */
export type BridgeEvent =
  | { type: "shutdown"; reconnect?: boolean }
  | { type: "plugins_changed" }
  | { type: "hosted_plugins_changed" }
  | { type: "hosted_revision_changed"; event: HostedRevisionChangedEvent }
  | { type: "session_activity"; event: HostedSessionActivityEvent }
  | { type: "plugin_state"; disabled: string[] }
  | { type: "snapshot"; session: SessionView }
  | { type: "snapshot_patch"; patch: SessionSnapshotPatch }
  | { type: "stream"; message: ViewMessage | null }
  | { type: "side_chat"; chat: SideChatView }
  | { type: "side_chat_stream"; sideChatId: string; parentSessionId: string; message: ViewMessage | null }
  | { type: "side_chat_closed"; sideChatId: string; parentSessionId: string }
  | { type: "workspaces"; value: WorkspaceListView }
  | { type: "fleet"; snapshot: FleetSnapshotView }
  | { type: "update_state"; status: UpdateStatus }
  | ({ type: "error"; message: string; errorCode?: string; errorReported?: boolean; /** The failed assistant message already shows this error in the transcript. */ inTranscript?: boolean } & ErrorCorrelation);
