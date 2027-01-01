import type { PluginEntry } from "@chengzhiyi/pi-web-protocol";
import type { SessionSnapshotPatch, SessionView, ViewMessage } from "./bridge-contract.ts";

/**
 * Immutable snapshot of the append-only collections previously delivered to a subscriber.
 * Copying the outer arrays prevents caller-side in-place pushes from corrupting diff baselines.
 */
export interface SessionSnapshotBase {
  readonly sessionId: string;
  readonly messages: readonly ViewMessage[];
  readonly pluginEntries: readonly PluginEntry[];
}

export function snapshotBase(session: SessionView): SessionSnapshotBase {
  return {
    sessionId: session.sessionId,
    messages: [...session.messages],
    pluginEntries: [...session.pluginEntries],
  };
}

function sameViewMessage(a: ViewMessage, b: ViewMessage): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id
    || a.role !== b.role
    || a.timestamp !== b.timestamp
    || a.isError !== b.isError
    || a.toolCallId !== b.toolCallId
    || a.toolName !== b.toolName
    || a.model !== b.model
    || a.error !== b.error
    || a.liveTokPerSec !== b.liveTokPerSec
    || a.subagentInput !== b.subagentInput
  ) {
    return false;
  }
  if (a.subagentNotice !== b.subagentNotice) {
    if (
      !a.subagentNotice
      || !b.subagentNotice
      || a.subagentNotice.status !== b.subagentNotice.status
      || a.subagentNotice.description !== b.subagentNotice.description
    ) {
      return false;
    }
  }
  if (a.branchSummary !== b.branchSummary) {
    if (!a.branchSummary || !b.branchSummary || a.branchSummary.fromId !== b.branchSummary.fromId) {
      return false;
    }
  }
  if (a.usage !== b.usage) {
    if (
      !a.usage
      || !b.usage
      || a.usage.input !== b.usage.input
      || a.usage.output !== b.usage.output
      || a.usage.cacheRead !== b.usage.cacheRead
      || a.usage.cacheWrite !== b.usage.cacheWrite
      || a.usage.reasoning !== b.usage.reasoning
      || a.usage.totalTokens !== b.usage.totalTokens
      || a.usage.cost !== b.usage.cost
      || a.usage.ttftMs !== b.usage.ttftMs
      || a.usage.decodeMs !== b.usage.decodeMs
    ) {
      return false;
    }
  }
  if (a.blocks !== b.blocks) {
    if (a.blocks.length !== b.blocks.length) return false;
    for (let i = 0; i < a.blocks.length; i++) {
      const left = a.blocks[i]!;
      const right = b.blocks[i]!;
      if (left === right) continue;
      if (
        left.kind !== right.kind
        || left.text !== right.text
        || left.toolName !== right.toolName
        || left.toolCallId !== right.toolCallId
      ) {
        return false;
      }
    }
  }
  return true;
}

function samePluginEntry(a: PluginEntry, b: PluginEntry): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id
    || a.pluginId !== b.pluginId
    || a.kind !== b.kind
    || a.timestamp !== b.timestamp
    || a.afterMessageId !== b.afterMessageId
  ) {
    return false;
  }
  if (a.data === b.data) return true;
  try {
    return JSON.stringify(a.data) === JSON.stringify(b.data);
  } catch {
    return false;
  }
}

/**
 * Compute an incremental same-session patch when existing messages are an unchanged prefix
 * of `next.messages`. Returns `null` when the session switched, shrank, or rewrote history
 * so the caller falls back to a full `snapshot` frame.
 */
export function createSessionSnapshotPatch(
  base: SessionSnapshotBase,
  next: SessionView,
): SessionSnapshotPatch | null {
  if (base.sessionId !== next.sessionId) return null;
  if (next.messages.length < base.messages.length) return null;
  for (let i = 0; i < base.messages.length; i++) {
    if (!sameViewMessage(base.messages[i]!, next.messages[i]!)) return null;
  }

  let pluginEntriesAppendOnly = next.pluginEntries.length >= base.pluginEntries.length;
  if (pluginEntriesAppendOnly) {
    for (let i = 0; i < base.pluginEntries.length; i++) {
      if (!samePluginEntry(base.pluginEntries[i]!, next.pluginEntries[i]!)) {
        pluginEntriesAppendOnly = false;
        break;
      }
    }
  }

  const baseMessageCount = base.messages.length;
  const baseLastMessageId = baseMessageCount > 0 ? base.messages[baseMessageCount - 1]!.id : null;
  const appendMessages = baseMessageCount < next.messages.length
    ? next.messages.slice(baseMessageCount)
    : [];

  return {
    schemaVersion: next.schemaVersion,
    sessionId: next.sessionId,
    baseMessageCount,
    baseLastMessageId,
    cwd: next.cwd,
    name: next.name,
    model: next.model,
    thinkingLevel: next.thinkingLevel,
    thinkingLevels: next.thinkingLevels,
    idle: next.idle,
    ...(next.activityId === undefined ? {} : { activityId: next.activityId }),
    ...(next.paused === undefined ? {} : { paused: next.paused }),
    ...(next.promptQueue === undefined ? {} : { promptQueue: next.promptQueue }),
    ...(next.queuedPrompts === undefined ? {} : { queuedPrompts: next.queuedPrompts }),
    ...(next.hasPendingPrompts === undefined ? {} : { hasPendingPrompts: next.hasPendingPrompts }),
    contextUsage: next.contextUsage,
    appendMessages,
    ...(pluginEntriesAppendOnly
      ? {
          basePluginEntryCount: base.pluginEntries.length,
          ...(base.pluginEntries.length < next.pluginEntries.length
            ? { appendPluginEntries: next.pluginEntries.slice(base.pluginEntries.length) }
            : {}),
        }
      : { pluginEntries: next.pluginEntries }),
    ...(next.interactions === undefined ? {} : { interactions: next.interactions }),
    ...(next.streaming === undefined ? {} : { streaming: next.streaming }),
  };
}

/**
 * Apply an incremental `SessionSnapshotPatch` onto `current`, preserving existing
 * `ViewMessage` object references. Returns `null` if the client baseline does not match.
 */
export function applySessionSnapshotPatch(
  current: SessionView | null,
  patch: SessionSnapshotPatch,
): SessionView | null {
  if (!current || current.sessionId !== patch.sessionId) return null;
  if (current.messages.length !== patch.baseMessageCount) return null;
  const lastId = current.messages.length > 0 ? current.messages[current.messages.length - 1]!.id : null;
  if (lastId !== patch.baseLastMessageId) return null;

  let pluginEntries: PluginEntry[];
  if (patch.pluginEntries !== undefined) {
    pluginEntries = patch.pluginEntries;
  } else if (patch.basePluginEntryCount !== undefined) {
    if (current.pluginEntries.length !== patch.basePluginEntryCount) return null;
    const appended = patch.appendPluginEntries ?? [];
    pluginEntries = appended.length > 0 ? [...current.pluginEntries, ...appended] : current.pluginEntries;
  } else {
    pluginEntries = current.pluginEntries;
  }

  const messages = patch.appendMessages.length > 0
    ? [...current.messages, ...patch.appendMessages]
    : current.messages;

  return {
    schemaVersion: patch.schemaVersion,
    sessionId: patch.sessionId,
    cwd: patch.cwd,
    name: patch.name,
    model: patch.model,
    thinkingLevel: patch.thinkingLevel,
    thinkingLevels: patch.thinkingLevels,
    idle: patch.idle,
    ...(patch.activityId === undefined ? {} : { activityId: patch.activityId }),
    ...(patch.paused === undefined ? {} : { paused: patch.paused }),
    ...(patch.promptQueue === undefined ? {} : { promptQueue: patch.promptQueue }),
    ...(patch.queuedPrompts === undefined ? {} : { queuedPrompts: patch.queuedPrompts }),
    ...(patch.hasPendingPrompts === undefined ? {} : { hasPendingPrompts: patch.hasPendingPrompts }),
    contextUsage: patch.contextUsage,
    messages,
    pluginEntries,
    ...(patch.interactions === undefined ? {} : { interactions: patch.interactions }),
    ...(patch.streaming === undefined ? {} : { streaming: patch.streaming }),
  };
}
