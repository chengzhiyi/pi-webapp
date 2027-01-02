import type { BridgeEvent, SessionSnapshotPatch, SessionView, SideChatView, UpdateStatus, ViewMessage, WorkspaceListView } from "./bridge-contract.ts";
import { SESSION_SCHEMA_VERSION } from "./bridge-contract.ts";
import type { FleetSnapshotView } from "./fleet.ts";
import type { HostedSessionActivityEvent } from "./voice-companion.ts";
import { isHostedRevisionChangedEvent, type HostedRevisionChangedEvent } from "./revisions.ts";

// Validate known fields, allow additive fields and preserve plugin-owned data as opaque.
type RecordValue = Record<string, unknown>;
type Check = (value: unknown) => boolean;
const record = (value: unknown): value is RecordValue => typeof value === "object" && value !== null && !Array.isArray(value);
const string: Check = value => typeof value === "string";
const boolean: Check = value => typeof value === "boolean";
const number: Check = value => typeof value === "number" && Number.isFinite(value);
const nullable = (check: Check): Check => value => value === null || check(value);
const array = (check: Check): Check => value => Array.isArray(value) && value.every(check);
const optional = (value: RecordValue, key: string, check: Check) => value[key] === undefined || check(value[key]);
const strings = (value: RecordValue, keys: readonly string[]) => keys.every(key => string(value[key]));
const optionalStrings = (value: RecordValue, keys: readonly string[]) => keys.every(key => optional(value, key, string));

function message(value: unknown): value is ViewMessage {
  return record(value)
    && strings(value, ["id", "timestamp"])
    && ["user", "assistant", "tool", "notice"].includes(value.role as string)
    && array(block => record(block) && ["text", "thinking", "image", "toolCall"].includes(block.kind as string)
      && string(block.text) && optionalStrings(block, ["toolName", "toolCallId"]))(value.blocks)
    && optionalStrings(value, ["toolName", "toolCallId", "model", "error"])
    && optional(value, "isError", boolean)
    && optional(value, "liveTokPerSec", rate => number(rate) && (rate as number) >= 0)
    && optional(value, "subagentInput", input => value.role === "user" && (input === "dispatch" || input === "steering"))
    && optional(value, "subagentNotice", notice => value.role === "notice" && record(notice)
      && ["completed", "failed", "cancelled", "unknown"].includes(notice.status as string)
      && optional(notice, "description", string))
    && optional(value, "branchSummary", summary => value.role === "notice" && record(summary)
      && string(summary.fromId))
    && optional(value, "usage", usage => record(usage)
      && ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"].every(key => number(usage[key]))
      && optional(usage, "reasoning", number)
      && optional(usage, "ttftMs", ms => number(ms) && (ms as number) >= 0)
      && optional(usage, "decodeMs", ms => number(ms) && (ms as number) >= 0));
}

function session(value: unknown): value is SessionView {
  return record(value) && value.schemaVersion === SESSION_SCHEMA_VERSION
    && strings(value, ["sessionId", "cwd", "name"])
    && nullable(string)(value.model) && nullable(string)(value.thinkingLevel)
    && array(string)(value.thinkingLevels) && boolean(value.idle) && optional(value, "paused", boolean)
    && optional(value, "hasPendingPrompts", boolean)
    && optional(value, "promptQueue", queue => record(queue) && array(string)(queue.steering) && array(string)(queue.followUp))
    && optional(value, "queuedPrompts", array(item => record(item) && strings(item, ["id", "text"])
      && Number.isSafeInteger(item.revision) && (item.revision as number) > 0
      && ["queued", "sending"].includes(item.status as string) && optional(item, "error", string)
      && array(file => record(file) && string(file.name) && boolean(file.image))(item.attachments)))
    && nullable(usage => record(usage) && nullable(number)(usage.tokens)
      && number(usage.contextWindow) && nullable(number)(usage.percent))(value.contextUsage)
    && array(message)(value.messages)
    && array(entry => record(entry) && strings(entry, ["id", "pluginId", "kind", "timestamp"])
      && optional(entry, "afterMessageId", string))(value.pluginEntries)
    && optional(value, "interactions", array(interaction => record(interaction)
      && strings(interaction, ["requestId", "sessionId", "pluginId", "kind"])))
    && optional(value, "streaming", nullable(message));
}

function sessionPatch(value: unknown): value is SessionSnapshotPatch {
  return record(value) && value.schemaVersion === SESSION_SCHEMA_VERSION
    && strings(value, ["sessionId", "cwd", "name"])
    && number(value.baseMessageCount) && Number.isSafeInteger(value.baseMessageCount) && (value.baseMessageCount as number) >= 0
    && nullable(string)(value.baseLastMessageId)
    && nullable(string)(value.model) && nullable(string)(value.thinkingLevel)
    && array(string)(value.thinkingLevels) && boolean(value.idle)
    && optional(value, "activityId", number)
    && optional(value, "paused", boolean)
    && optional(value, "hasPendingPrompts", boolean)
    && optional(value, "promptQueue", queue => record(queue) && array(string)(queue.steering) && array(string)(queue.followUp))
    && optional(value, "queuedPrompts", array(item => record(item) && strings(item, ["id", "text"])
      && Number.isSafeInteger(item.revision) && (item.revision as number) > 0
      && ["queued", "sending"].includes(item.status as string) && optional(item, "error", string)
      && array(file => record(file) && string(file.name) && boolean(file.image))(item.attachments)))
    && nullable(usage => record(usage) && nullable(number)(usage.tokens)
      && number(usage.contextWindow) && nullable(number)(usage.percent))(value.contextUsage)
    && array(message)(value.appendMessages)
    && optional(value, "basePluginEntryCount", count => number(count) && Number.isSafeInteger(count) && (count as number) >= 0)
    && optional(value, "appendPluginEntries", array(entry => record(entry) && strings(entry, ["id", "pluginId", "kind", "timestamp"])
      && optional(entry, "afterMessageId", string)))
    && optional(value, "pluginEntries", array(entry => record(entry) && strings(entry, ["id", "pluginId", "kind", "timestamp"])
      && optional(entry, "afterMessageId", string)))
    && optional(value, "interactions", array(interaction => record(interaction)
      && strings(interaction, ["requestId", "sessionId", "pluginId", "kind"])))
    && optional(value, "streaming", nullable(message));
}

function workspaces(value: unknown): value is WorkspaceListView {
  return record(value) && nullable(string)(value.activeId)
    && array(item => record(item) && strings(item, ["id", "path", "title"]) && optional(item, "available", boolean))(value.items)
    && array(item => record(item) && strings(item, ["id", "workspaceId", "name", "modified"])
      && nullable(string)(item.path) && optional(item, "idle", boolean)
      && optional(item, "subagent", task => record(task) && nullable(string)(task.parentSessionId)
        && strings(task, ["agentId", "agentType"]) && optionalStrings(task, ["description", "dispatchCallId"])
        && ["running", "completed", "failed", "cancelled", "unknown"].includes(task.status as string)))(value.sessions);
}

function sideChat(value: unknown): value is SideChatView {
  return record(value)
    && strings(value, ["sideChatId", "parentSessionId", "cwd"])
    && (value.mode === "chat" || value.mode === "readonly")
    && boolean(value.includeParentContext)
    && number(value.parentMessageCount)
    && nullable(string)(value.model)
    && nullable(string)(value.thinkingLevel)
    && array(string)(value.thinkingLevels)
    && boolean(value.idle)
    && array(message)(value.messages)
    && optional(value, "streaming", nullable(message))
    && optional(value, "error", string);
}

function errorEvent(value: unknown): value is Extract<BridgeEvent, { type: "error" }> {
  return record(value) && value.type === "error" && string(value.message)
    && optionalStrings(value, ["errorCode", "errorId", "requestId", "operationId"])
    && optional(value, "errorReported", boolean) && optional(value, "inTranscript", boolean);
}

function peerPendingApproval(value: unknown): boolean {
  return record(value)
    && (value.approvalKind === "interaction" || value.approvalKind === "hosted_execute")
    && strings(value, ["requestId", "sessionId", "pluginId", "title", "summary"])
    && optional(value, "createdAt", created => string(created) || number(created));
}

const WORKFLOW_JOB_STATES = ["queued", "running", "done", "failed", "cancelled"] as const;

function peerWorkflowJob(value: unknown): boolean {
  return record(value)
    && strings(value, ["jobId", "pluginId", "action", "targetNode", "state"])
    && (WORKFLOW_JOB_STATES as readonly string[]).includes(value.state as string);
}

const DELEGATED_STATES = ["running", "awaiting_approval", "done", "failed", "aborted"] as const;

function peerDelegation(value: unknown): boolean {
  return record(value)
    && strings(value, ["peerId", "peerName", "sessionId", "workspaceId", "workspacePath", "title", "summary", "createdAt", "updatedAt"])
    && (DELEGATED_STATES as readonly string[]).includes(value.state as string)
    && optionalStrings(value, ["parentSessionId", "lastAssistantText", "error"])
    && boolean(value.unread);
}

function peerHostSnapshot(value: unknown): boolean {
  return record(value)
    && value.protocolVersion === 1
    && strings(value, ["piWebappVersion", "hostname"])
    && boolean(value.embeddedStageSupported)
    && array(record)(value.workspaces)
    && array(record)(value.sessions)
    && array(peerPendingApproval)(value.pendingApprovals)
    && array(peerWorkflowJob)(value.workflowJobs)
    && array(record)(value.installedPlugins);
}

function fleetSnapshot(value: unknown): value is FleetSnapshotView {
  return record(value)
    && boolean(value.configured)
    && string(value.localHostname)
    && nullable(string)(value.syncedAt)
    && array(machine => record(machine)
      && strings(machine, ["nodeId", "name"])
      && boolean(machine.online)
      && array(string)(machine.tags)
      && ["running", "stopped", "legacy", "unreachable"].includes(machine.webappState as string)
      && boolean(machine.embeddedSupported)
      && (machine.snapshot === null || peerHostSnapshot(machine.snapshot))
      && optionalStrings(machine, ["machineId", "os", "arch", "linkType", "piWebappVersion", "error"])
      && optional(machine, "rttMs", number))(value.machines)
    && array(approval => peerPendingApproval(approval) && strings(approval as RecordValue, ["peerId", "peerName"]))(value.pendingApprovals)
    && array(peerWorkflowJob)(value.jobs)
    && optional(value, "delegations", array(peerDelegation));
}

function updateStatus(value: unknown): value is UpdateStatus {
  return record(value)
    && string(value.current)
    && nullable(string)(value.latest)
    && boolean(value.available)
    && boolean(value.canRestart)
    && optional(value, "channel", channel => channel === "stable" || channel === "alpha")
    && optional(value, "downgrade", boolean)
    && optionalStrings(value, ["reason", "stagedVersion", "lastCheckedAt", "backgroundError", "skippedFailedVersion"])
    && optional(value, "updatesPaused", boolean)
    && optional(value, "requiresDesktopUpgrade", boolean)
    && optional(value, "desktopShell", shell => record(shell) && strings(shell, ["version", "build"]))
    && optional(value, "launcher", launcher => record(launcher)
      && string(launcher.version)
      && record(launcher.desktopShell)
      && strings(launcher.desktopShell, ["version", "build"])
      && boolean(launcher.packageUpdates)
      && boolean(launcher.releaseChannels)
      && number(launcher.handoffProtocol))
    && optional(value, "launcherHandoff", handoff => record(handoff) && boolean(handoff.supported) && boolean(handoff.required))
    && optional(value, "recovery", recovery => record(recovery) && strings(recovery, ["version", "phase"]) && boolean(recovery.canCancel))
    && optional(value, "pluginWarnings", array(warning => record(warning) && strings(warning, ["pluginId", "message"])))
    && optional(value, "lastFailure", failure => record(failure) && strings(failure, ["version", "message"]))
    && optional(value, "stage", stage => string(stage) && ["idle", "checking", "staging", "ready", "scheduled", "restarting"].includes(stage as string))
    && optional(value, "scheduled", scheduled => record(scheduled)
      && string(scheduled.version)
      && boolean(scheduled.canForce)
      && array(blocker => record(blocker)
        && string(blocker.kind)
        && ["chat", "plugin_write", "login", "workflow_job", "terminal"].includes(blocker.kind as string)
        && string(blocker.message))(scheduled.blockers));
}

export class UnsupportedStreamEventError extends Error {
  constructor() {
    super("Unsupported stream event");
    this.name = "UnsupportedStreamEventError";
  }
}

/** Reject malformed events before they enter UI state; errors never echo wire content. */
export function parseBridgeEvent(value: unknown): BridgeEvent {
  if (!record(value) || !string(value.type)) throw new Error("Invalid stream event");
  switch (value.type) {
    case "snapshot":
      if (record(value.session) && value.session.schemaVersion !== SESSION_SCHEMA_VERSION) throw new Error("Unsupported session schema");
      if (session(value.session)) return { type: "snapshot", session: value.session };
      throw new Error("Invalid session snapshot");
    case "snapshot_patch":
      if (record(value.patch) && value.patch.schemaVersion !== SESSION_SCHEMA_VERSION) throw new Error("Unsupported session schema");
      if (sessionPatch(value.patch)) return { type: "snapshot_patch", patch: value.patch };
      throw new Error("Invalid session snapshot patch");
    case "stream":
      if (value.message === null || message(value.message)) return { type: "stream", message: value.message };
      break;
    case "side_chat":
      if (sideChat(value.chat)) return { type: "side_chat", chat: value.chat };
      break;
    case "side_chat_stream":
      if (strings(value, ["sideChatId", "parentSessionId"]) && (value.message === null || message(value.message))) {
        return { type: "side_chat_stream", sideChatId: value.sideChatId as string, parentSessionId: value.parentSessionId as string, message: value.message as ViewMessage | null };
      }
      break;
    case "side_chat_closed":
      if (strings(value, ["sideChatId", "parentSessionId"])) {
        return { type: "side_chat_closed", sideChatId: value.sideChatId as string, parentSessionId: value.parentSessionId as string };
      }
      break;
    case "workspaces":
      if (workspaces(value.value)) return { type: "workspaces", value: value.value };
      break;
    case "fleet":
      if (fleetSnapshot(value.snapshot)) return { type: "fleet", snapshot: value.snapshot };
      break;
    case "update_state":
      if (updateStatus(value.status)) return { type: "update_state", status: value.status };
      break;
    case "shutdown":
      if (optional(value, "reconnect", boolean)) return { type: "shutdown", ...(value.reconnect === undefined ? {} : { reconnect: value.reconnect as boolean }) };
      break;
    case "plugins_changed": return { type: "plugins_changed" };
    case "hosted_plugins_changed": return { type: "hosted_plugins_changed" };
    case "hosted_revision_changed": {
      if (isHostedRevisionChangedEvent(value.event)) {
        return { type: "hosted_revision_changed", event: value.event as HostedRevisionChangedEvent };
      }
      break;
    }
    case "session_activity": {
      const ev = value.event;
      if (record(ev) && number(ev.seq) && Number.isSafeInteger(ev.seq) && (ev.seq as number) >= 0
        && number(ev.ts) && string(ev.sessionId) && (ev.sessionId as string).length > 0 && (ev.sessionId as string).length <= 200
        && string(ev.type) && ["idle", "thinking", "tool_start", "tool_end", "assistant_delta", "interaction_pending", "error"].includes(ev.type as string)
        && optional(ev, "toolName", string) && optional(ev, "toolCallId", string)
        && optional(ev, "textPreview", string) && optional(ev, "errorCode", string)) {
        return { type: "session_activity", event: ev as unknown as HostedSessionActivityEvent };
      }
      break;
    }
    case "plugin_state":
      if (Array.isArray(value.disabled) && value.disabled.every(id => typeof id === "string" && id.length <= 200)) return { type: "plugin_state", disabled: value.disabled };
      break;
    case "error":
      if (errorEvent(value)) return value;
      break;
    default: throw new UnsupportedStreamEventError();
  }
  throw new Error("Invalid stream event");
}
