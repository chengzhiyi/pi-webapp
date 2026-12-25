import type { ViewBlock, ViewMessage } from "#contracts/bridge-contract.ts";
import type {
  FleetSnapshotView,
  PeerDelegatedSessionState,
  PeerDelegationRecord,
} from "#contracts/fleet.ts";
import { StateDot, type StateDotState } from "#ui/primitives/StateDot.tsx";
import { Button } from "#ui/shared/primitives/Button.tsx";
import css from "./PeerDelegateToolCard.module.css";

const VALID_STATES = new Set<PeerDelegatedSessionState>([
  "running",
  "awaiting_approval",
  "done",
  "failed",
  "aborted",
]);

function isTerminalState(state: PeerDelegatedSessionState): boolean {
  return state === "done" || state === "failed" || state === "aborted";
}

function stateLabel(state: PeerDelegatedSessionState, locale: "zh" | "en"): string {
  switch (state) {
    case "running":
      return locale === "zh" ? "运行中" : "Running";
    case "awaiting_approval":
      return locale === "zh" ? "等待远端审批" : "Awaiting approval";
    case "done":
      return locale === "zh" ? "已完成" : "Completed";
    case "failed":
      return locale === "zh" ? "失败" : "Failed";
    case "aborted":
      return locale === "zh" ? "已中止" : "Aborted";
  }
}

function stateDotKind(state: PeerDelegatedSessionState): StateDotState {
  switch (state) {
    case "running":
      return "ongoing";
    case "awaiting_approval":
      return "warning";
    case "done":
      return "done";
    case "failed":
      return "error";
    case "aborted":
      return "idle";
  }
}

/**
 * Pure helper producing clean structured summary text for Decision 2A manual handback.
 * Omits missing/empty optional fields without fabricating placeholders.
 */
export function formatDelegationHandbackPrompt(
  record: PeerDelegationRecord,
  locale: "zh" | "en",
): string {
  const status = stateLabel(record.state, locale);
  const workspace = record.workspacePath?.trim() || record.workspaceId?.trim() || "";
  const summary = record.summary?.trim() ?? "";
  const lastAssistantText = record.lastAssistantText?.trim() ?? "";
  const error = record.error?.trim() ?? "";
  const includeLastAssistant = Boolean(lastAssistantText && lastAssistantText !== summary);

  if (locale === "zh") {
    const lines = [
      `以下是远端机器「${record.peerName}」委派任务的执行结果，请基于这些信息继续当前对话：`,
      `- 任务标题：${record.title}`,
      `- 远端机器：${record.peerName} (${record.peerId})`,
      ...(workspace ? [`- 工作区：${workspace}`] : []),
      `- 远端会话：${record.sessionId}`,
      `- 最终状态：${status}`,
    ];
    if (summary) lines.push("", "摘要：", summary);
    if (includeLastAssistant) lines.push("", "最后回复：", lastAssistantText);
    if (error) lines.push("", "错误：", error);
    return lines.join("\n");
  }

  const lines = [
    `Here is the outcome of the delegated task on "${record.peerName}". Please continue our conversation based on this:`,
    `- Task: ${record.title}`,
    `- Peer: ${record.peerName} (${record.peerId})`,
    ...(workspace ? [`- Workspace: ${workspace}`] : []),
    `- Remote session: ${record.sessionId}`,
    `- Status: ${status}`,
  ];
  if (summary) lines.push("", "Summary:", summary);
  if (includeLastAssistant) lines.push("", "Last reply:", lastAssistantText);
  if (error) lines.push("", "Error:", error);
  return lines.join("\n");
}

interface ParsedDelegateCall {
  peerId?: string;
  workspaceId?: string;
  workspacePath?: string;
  title?: string;
}

interface ParsedDelegateResult {
  peerId?: string;
  peerName?: string;
  sessionId?: string;
  workspaceId?: string;
  workspacePath?: string;
  title?: string;
  status?: PeerDelegatedSessionState;
  summary?: string;
  lastAssistantText?: string;
  error?: string;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseCallArgs(call: ViewBlock): ParsedDelegateCall {
  if (!call.text) return {};
  try {
    const parsed = JSON.parse(call.text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const peerId = asTrimmedString(record.peerId);
    const workspaceId = asTrimmedString(record.workspaceId);
    const workspacePath = asTrimmedString(record.workspacePath);
    const title = asTrimmedString(record.title);
    return {
      ...(peerId ? { peerId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(workspacePath ? { workspacePath } : {}),
      ...(title ? { title } : {}),
    };
  } catch {
    return {};
  }
}

function parseDetailsObject(details: unknown): ParsedDelegateResult | null {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return null;
  const raw = details as Record<string, unknown>;
  const peerId = asTrimmedString(raw.peerId);
  const peerName = asTrimmedString(raw.peerName);
  const sessionId = asTrimmedString(raw.sessionId);
  const workspaceId = asTrimmedString(raw.workspaceId);
  const workspacePath = asTrimmedString(raw.workspacePath);
  const title = asTrimmedString(raw.title);
  const status = typeof raw.status === "string" && VALID_STATES.has(raw.status as PeerDelegatedSessionState)
    ? (raw.status as PeerDelegatedSessionState)
    : undefined;
  const summary = typeof raw.summary === "string" ? raw.summary : undefined;
  const lastAssistantText = typeof raw.lastAssistantText === "string" ? raw.lastAssistantText : undefined;
  const error = typeof raw.error === "string" ? raw.error : undefined;
  if (!peerId && !sessionId && !status) return null;
  return {
    ...(peerId ? { peerId } : {}),
    ...(peerName ? { peerName } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function parseDelegationResultText(text: string): ParsedDelegateResult {
  const result: ParsedDelegateResult = {};
  const lines = text.split(/\r?\n/);
  let activeField: "summary" | "lastAssistantText" | "error" | null = null;

  for (const line of lines) {
    const headerMatch = /^Delegated "(.*)" to (.*) \(([^()]+)\)$/.exec(line);
    if (headerMatch) {
      result.title = headerMatch[1] ?? result.title;
      result.peerName = headerMatch[2]?.trim() || result.peerName;
      result.peerId = headerMatch[3]?.trim() || result.peerId;
      activeField = null;
      continue;
    }
    if (line.startsWith("sessionId: ")) {
      const value = line.slice("sessionId: ".length).trim();
      if (value) result.sessionId = value;
      activeField = null;
      continue;
    }
    if (line.startsWith("workspace: ")) {
      const rawWorkspace = line.slice("workspace: ".length).trim();
      const wsMatch = /^(.*)\s+\(([^()]+)\)$/.exec(rawWorkspace);
      if (wsMatch) {
        if (wsMatch[1]?.trim()) result.workspacePath = wsMatch[1].trim();
        if (wsMatch[2]?.trim()) result.workspaceId = wsMatch[2].trim();
      } else if (rawWorkspace) {
        result.workspacePath = rawWorkspace;
      }
      activeField = null;
      continue;
    }
    if (line.startsWith("status: ")) {
      const value = line.slice("status: ".length).trim();
      if (VALID_STATES.has(value as PeerDelegatedSessionState)) {
        result.status = value as PeerDelegatedSessionState;
      }
      activeField = null;
      continue;
    }
    if (line.startsWith("summary: ")) {
      result.summary = line.slice("summary: ".length);
      activeField = "summary";
      continue;
    }
    if (line.startsWith("lastAssistantText: ")) {
      result.lastAssistantText = line.slice("lastAssistantText: ".length);
      activeField = "lastAssistantText";
      continue;
    }
    if (line.startsWith("error: ")) {
      result.error = line.slice("error: ".length);
      activeField = "error";
      continue;
    }
    if (
      line.startsWith("pendingApprovals (")
      || line.startsWith("Stopped waiting ")
      || line.startsWith("Use peer_session_status ")
    ) {
      activeField = null;
      continue;
    }
    if (activeField) {
      result[activeField] = `${result[activeField] ?? ""}\n${line}`;
    }
  }
  return result;
}

function resultPlainText(result: ViewMessage | undefined): string {
  if (!result) return "";
  return result.blocks
    .filter((block) => block.kind === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function parseResult(result: (ViewMessage & { details?: unknown }) | undefined): ParsedDelegateResult {
  if (!result) return {};
  const fromDetails = parseDetailsObject(result.details);
  if (fromDetails) return fromDetails;
  const text = resultPlainText(result);
  if (!text) return {};
  return parseDelegationResultText(text);
}

const copy = {
  zh: {
    defaultTitle: "远端委派任务",
    unknownPeer: "远端机器",
    scratch: "默认临时工作区",
    summarize: "把结果汇总到当前对话",
    inspect: "切去远端看现场",
  },
  en: {
    defaultTitle: "Delegated task",
    unknownPeer: "Remote peer",
    scratch: "Default scratch workspace",
    summarize: "Summarize to this chat",
    inspect: "Inspect on remote",
  },
};

export interface PeerDelegateToolCardProps {
  call: ViewBlock;
  result?: (ViewMessage & { details?: unknown }) | undefined;
  running: boolean;
  fleet?: FleetSnapshotView | undefined;
  locale: "zh" | "en";
  onSummarizeToChat(record: PeerDelegationRecord): void;
  onOpenRemoteSession(target: {
    peerId: string;
    workspaceId?: string;
    sessionId?: string;
    path: null;
  }): void;
}

/**
 * Native inline card for `peer_delegate` tool calls (Decision 2A).
 * Reads live state from `fleet.delegations` and never auto-sends or auto-wakes the parent LLM.
 */
export function PeerDelegateToolCard({
  call,
  result,
  running,
  fleet,
  locale,
  onSummarizeToChat,
  onOpenRemoteSession,
}: PeerDelegateToolCardProps) {
  const t = copy[locale];
  const parsedCall = parseCallArgs(call);
  const parsedResult = parseResult(result);

  const lookupPeerId = parsedResult.peerId ?? parsedCall.peerId ?? "";
  const sessionId = parsedResult.sessionId ?? "";

  const liveRecord = lookupPeerId && sessionId
    ? fleet?.delegations?.find((entry) => entry.peerId === lookupPeerId && entry.sessionId === sessionId)
    : undefined;

  const matchedMachine = lookupPeerId
    ? fleet?.machines.find((m) => m.nodeId === lookupPeerId || m.machineId === lookupPeerId)
    : undefined;

  const peerId = liveRecord?.peerId ?? parsedResult.peerId ?? matchedMachine?.nodeId ?? parsedCall.peerId ?? "";
  const peerName = liveRecord?.peerName ?? parsedResult.peerName ?? matchedMachine?.name ?? (peerId || t.unknownPeer);
  const workspaceId = liveRecord?.workspaceId ?? parsedResult.workspaceId ?? parsedCall.workspaceId;
  const workspacePath = liveRecord?.workspacePath ?? parsedResult.workspacePath ?? parsedCall.workspacePath;
  const title = liveRecord?.title ?? parsedResult.title ?? parsedCall.title ?? t.defaultTitle;

  const effectiveState: PeerDelegatedSessionState = liveRecord?.state
    ?? (running && !result
      ? "running"
      : parsedResult.status
        ?? (result?.isError ? "failed" : "running"));

  const summary = liveRecord?.summary?.trim() || parsedResult.summary?.trim() || "";
  const lastAssistantText = liveRecord?.lastAssistantText?.trim() || parsedResult.lastAssistantText?.trim() || "";
  const rawErrorText = liveRecord?.error?.trim() || parsedResult.error?.trim() || "";
  const isPreSessionError = Boolean(result?.isError && !parsedResult.status && !sessionId);
  const errorText = isPreSessionError
    ? (resultPlainText(result) || rawErrorText)
    : rawErrorText;

  const previewText = effectiveState === "failed"
    ? errorText || summary
    : summary || lastAssistantText || errorText;
  const previewIsError = effectiveState === "failed" && Boolean(errorText);

  const recordForHandback: PeerDelegationRecord | null = peerId && sessionId
    ? liveRecord ?? {
      peerId,
      peerName,
      sessionId,
      workspaceId: workspaceId ?? "",
      workspacePath: workspacePath ?? "",
      title,
      state: effectiveState,
      summary,
      ...(lastAssistantText ? { lastAssistantText } : {}),
      ...(errorText ? { error: errorText } : {}),
      createdAt: result?.timestamp ?? "",
      updatedAt: result?.timestamp ?? "",
      unread: false,
    }
    : null;

  const showSummarize = Boolean(recordForHandback && isTerminalState(effectiveState));
  const showInspect = Boolean(
    peerId
    && !(result?.isError && !sessionId)
    && (sessionId || matchedMachine),
  );
  const workspaceLabel = workspacePath?.trim() || workspaceId?.trim() || t.scratch;
  const dotState = stateDotKind(effectiveState);

  return (
    <article
      className={css.card}
      data-peer-delegate-card={sessionId || peerId || ""}
      data-delegation-state={effectiveState}
    >
      <header className={css.header}>
        <div className={css.identity}>
          <StateDot state={dotState} size={10} />
          <div className={css.titleGroup}>
            <span className={css.title}>{title}</span>
            <span className={css.meta}>
              {peerName} · {workspaceLabel}
            </span>
          </div>
        </div>
        <span className={css.statusBadge} data-state={dotState}>
          {stateLabel(effectiveState, locale)}
        </span>
      </header>
      {previewText ? (
        <p className={previewIsError ? `${css.summary} ${css.errorText}` : css.summary}>
          {previewText}
        </p>
      ) : null}
      {(showSummarize || showInspect) ? (
        <div className={css.actions}>
          {showInspect ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onOpenRemoteSession({
                peerId,
                ...(workspaceId ? { workspaceId } : {}),
                ...(sessionId ? { sessionId } : {}),
                path: null,
              })}
            >
              {t.inspect}
            </Button>
          ) : null}
          {showSummarize && recordForHandback ? (
            <Button
              size="sm"
              variant="primary"
              onClick={() => onSummarizeToChat(recordForHandback)}
            >
              {t.summarize}
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
