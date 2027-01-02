import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TurnReference, WebSlotName } from "@chengzhiyi/pi-web-protocol";
import type { LoadedPlugin } from "../../plugins/plugin-runtime.tsx";
import { HeroShell, workspaceLabel } from "#client/conversation/view/EmptyHero.tsx";
import { StateDot, IconFolderOpen16, IconPlusOutline16, dismissToast, showToast } from "#ui/primitives/index.ts";
import { PiProjectPicker, type ProjectPickerOptions, type ProjectTarget } from "../../workspace/PiProjectPicker.tsx";
import conversationCss from "#client/conversation/view/ConversationRoot.module.css";
import inputCss from "#client/conversation/composer/InputBar.module.css";
import chatCss from "#client/conversation/message/ChatView.module.css";
import messageCss from "#client/conversation/message/MessageItem.module.css";
import { CommandBadge, commandBadgeView } from "#client/conversation/composer/CommandBadge.tsx";
import type { AttachmentReceipt, ConnectionState, ModelsStatus, SessionTreeNavigateRequest, SessionTreeNavigateResult, SessionTreeView, SessionView, ViewMessage, ViewBlock } from "../../bridge/pi-bridge.ts";
import type { CommandOption, ModelOption } from "../../bridge/pi-bridge.ts";
import { PiMarkdown } from "./PiMarkdown.tsx";
import { ReasoningRow } from "#client/conversation/message/ReasoningRow.tsx";
import { AgentActivity } from "#client/conversation/message/AgentActivity.tsx";
import {
  conversationActivity,
  conversationActivityDetail,
  conversationIsWorking,
  isOptimisticConfirmed,
} from "../model/conversation-activity.ts";
import { useActivityElapsed } from "../model/use-activity-elapsed.ts";
import { StreamingSpeedRow, ToolRow, TurnActions, TurnProcess } from "#client/conversation/message/ProcessRow.tsx";
import { useHostedTranscript } from "../../plugins/hosted/ui/transcript.ts";
import { cardAwaitsUser, conversationTurns, sameTurn, sameTurnResults, toolResults, toolViewCalls, toolViewTurnKey, type ConversationTurn } from "../model/conversation-turns.ts";
import { PiTrajectory } from "#client/conversation/trajectory/PiTrajectory.tsx";
import { PiModelSelect } from "#client/conversation/composer/PiModelSelect.tsx";
import { PiAttachmentItem } from "#client/conversation/composer/PiAttachmentItem.tsx";
import { PiHistoryImage } from "#client/conversation/view/PiHistoryImage.tsx";
import { PiComposerEditor, type ComposerEditorHandle } from "#client/conversation/composer/PiComposerEditor.tsx";
import { buildComposerCommands, commandText, filterComposerCommands, resolveComposerCommand, type ComposerCommand } from "../composer/composer-commands.ts";
import { executeComposerAction, selectComposerAction } from "../composer/composer-action.ts";
import { PiCommandMenu, builtInCommands } from "#client/conversation/composer/PiCommandMenu.tsx";
import { PiMachineMentionMenu } from "#client/conversation/composer/PiMachineMentionMenu.tsx";
import { applyMachineMention, detectMachineMention, filterMentionableMachines } from "#client/conversation/composer/machine-mentions.ts";
import type { FleetSnapshotView, PeerFleetMachineView } from "../../../contracts/fleet.ts";
import { PiSessionTree } from "#client/conversation/session-tree/PiSessionTree.tsx";
import { FileTypeIcon, fileExtension } from "#ui/primitives/FileTypeIcon.tsx";
import { DropOverlay } from "#client/conversation/view/DropOverlay.tsx";
import { displayUserMessage, withSelectionReferences, withWorkspaceContext, type WorkspaceTabContext } from "../../../contracts/user-message.ts";
import { MAX_SELECTION_REFS, selectionRefDedupeKey, type SelectionReference, type SelectionRestoreResult } from "../../../contracts/selection-reference.ts";
import { SelectionRefRail } from "#client/conversation/composer/SelectionRefRail.tsx";
import { MessageSelectionRefs } from "#client/conversation/message/MessageSelectionRefs.tsx";
import { FloatingComposer, type FloatingComposerApi, type FloatingIconState } from "#client/conversation/composer/FloatingComposer.tsx";
import floatingCss from "#client/conversation/composer/FloatingComposer.module.css";
import { formatElapsedSeconds } from "#client/conversation/message/format-elapsed.ts";
import type { PromptDelivery, QueuedPromptAction } from "../../../contracts/bridge-contract.ts";
import { PiPromptQueue } from "../composer/PiPromptQueue.tsx";
import { PiPromptControls } from "../composer/PiPromptControls.tsx";
import { localize as t, useLocale } from "#ui/locale/preference.ts";
import { randomUUID } from "../../bridge/random-uuid.ts";
import { useConversationScroll } from "../model/use-conversation-scroll.ts";
import { parseModelError } from "../../bridge/model-error.ts";
import { isBridgeTransportFailure } from "../../app/telemetry/telemetry-fetch.ts";
import { subagentNoticeText } from "../model/subagent-notice.ts";
import { subagentStatusText, subagentTitle } from "../model/subagent-session-labels.ts";
import type { WorkspaceSessionView } from "../../../contracts/bridge-contract.ts";
import "./pi-conversation.css";

/** Where the composer floats while the conversation is hidden behind the workspace panel. */
export interface FloatingTarget {
  /** Overlay layer the floating composer renders into. */
  host: HTMLElement;
  /** The workspace panel whose body bounds the composer. */
  panel: HTMLElement | null;
  /** Dock instead of floating over a native web view. */
  docked?: boolean;
  /** The active workspace tab, offered as the prompt's context. */
  context: WorkspaceTabContext | null;
  /** Bring the conversation back into view. */
  onShowConversation(): void;
}

/** What the floating composer shows about the agent while the transcript is out of view. */
interface FloatingStatus {
  working: boolean;
  label: string;
  elapsedSeconds: number;
  tail: string;
  queued: number;
  latestReply: { id: string; text: string } | null;
}

type ComposerSend = (
  text: string,
  attachments: string[],
  files: File[],
  delivery?: PromptDelivery,
  context?: WorkspaceTabContext | null,
  selectionRefs?: readonly SelectionReference[],
) => Promise<void>;

export interface ComposerFillRequest { id: number; sessionId: string; text: string }
export interface ComposerSelectionAttachRequest { id: number; sessionId: string; ref: SelectionReference; draftText?: string }

interface Props {
  floating?: FloatingTarget | null;
  composerFill?: ComposerFillRequest;
  composerSelectionAttach?: ComposerSelectionAttachRequest;
  composerInteraction?: ReactNode;
  leadingControl?: ReactNode;
  rightbarControl?: ReactNode;
  projectPicker: ProjectPickerOptions;
  renderPluginSlot: (slot: WebSlotName, turn?: TurnReference) => ReactNode;
  renderCallAction?: (id: string) => ReactNode;
  renderToolView?: (call: ViewBlock, result: ViewMessage | undefined, running: boolean) => ReactNode;
  plugins: LoadedPlugin[];
  onPluginAction: (pluginId: string, action: string, input?: unknown) => Promise<unknown>;
  onWorkbenchCommand?: (pluginId: string, args: string) => Promise<void>;
  session: SessionView | null;
  fleet?: FleetSnapshotView;
  streaming: ViewMessage | null;
  connection: ConnectionState;
  error: string;
  onDismissError: () => void;
  onSend: (text: string, attachments: string[], delivery?: PromptDelivery, selectionRefs?: readonly SelectionReference[]) => Promise<void>;
  onRestoreSelectionRef?: (ref: SelectionReference) => Promise<SelectionRestoreResult>;
  onUpdateQueuedPrompt: (id: string, revision: number, action: QueuedPromptAction) => Promise<void>;
  onLoadImage: (messageId: string, index: number, signal: AbortSignal) => Promise<Blob>;
  onUpload: (file: File, signal?: AbortSignal) => Promise<AttachmentReceipt>;
  onDiscardAttachment: (id: string) => Promise<void>;
  onCompact: () => Promise<void>;
  onGetTree?: (signal?: AbortSignal) => Promise<SessionTreeView>;
  onNavigateTree?: (request: SessionTreeNavigateRequest) => Promise<SessionTreeNavigateResult>;
  onAbortTreeSummary?: () => Promise<void>;
  onSetEntryLabel?: (entryId: string, label: string | undefined) => Promise<SessionTreeView>;
  onNewSession: () => Promise<void>;
  commands: CommandOption[];
  onStop: () => Promise<void>;
  onResume: () => Promise<void>;
  models: ModelOption[];
  modelsStatus: ModelsStatus;
  heroStarters?: ReactNode;
  onConfigureModels: () => void;
  onSetModel: (provider: string, id: string) => Promise<void>;
  onSetThinkingLevel: (level: string) => Promise<void>;
}

/** Committed calls and results keep their identity while a reply streams, so settled
 * rows skip re-rendering. Subscribing to the locale keeps their labels current. */
const PiToolRow = memo(function PiToolRow({ block, result, running, cwd, onInspect }: { block: ViewBlock; result?: ViewMessage; running: boolean; cwd?: string; onInspect?: (id: string) => void }) {
  useLocale();
  const id = block.toolCallId;
  return <ToolRow block={block} result={result} running={running} cwd={cwd} onInspect={id && onInspect ? () => onInspect(id) : undefined} />;
});

function BranchSummaryRow({ message }: { message: ViewMessage }) {
  const [open, setOpen] = useState(false);
  const text = message.blocks.filter((block) => block.kind === "text").map((block) => block.text).join("\n\n").trim();
  const preview = text.replace(/\s+/gu, " ").trim();
  return (
    <div className={messageCss.compactionRow} data-message-role="notice" data-branch-summary="">
      <button type="button" className={messageCss.compactionButton} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className={messageCss.compactionLeading} aria-hidden="true">
          <span className={messageCss.compactionContextIcon}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none"><circle cx="4.5" cy="3.5" r="1.5" stroke="currentColor" strokeWidth="1.35" /><circle cx="4.5" cy="12.5" r="1.5" stroke="currentColor" strokeWidth="1.35" /><circle cx="11.5" cy="6.5" r="1.5" stroke="currentColor" strokeWidth="1.35" /><path d="M4.5 5v6M4.5 8.5c0-1.4 1.3-2 5.5-2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" /></svg>
          </span>
          <span className={messageCss.compactionDisclosureIcon}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none"><path d={open ? "m4 10 4-4 4 4" : "m6 4 4 4-4 4"} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </span>
        </span>
        <span className={messageCss.compactionTitle}>{t("分支摘要", "Branch summary")}</span>
        {preview && <>
          <span className={messageCss.compactionSep} aria-hidden="true" />
          <span className={messageCss.compactionSummary}>{preview}</span>
        </>}
      </button>
      {open && text && <div className={messageCss.compactionBody}><PiMarkdown text={text} streaming={false} /></div>}
    </div>
  );
}

const PiMessage = memo(function PiMessage({ message, results, loadImage, running = false, onInspect, onRestoreSelectionRef, cwd }: { message: ViewMessage; results: Map<string, ViewMessage>; loadImage: Props["onLoadImage"]; running?: boolean; onInspect?: (id: string) => void; onRestoreSelectionRef?: Props["onRestoreSelectionRef"]; cwd?: string }) {
  if (message.role === "tool" && message.toolCallId && results.has(message.toolCallId)) return null;
  if (message.role === "notice" && message.branchSummary) {
    return <BranchSummaryRow message={message} />;
  }
  if (message.role === "notice" && message.subagentNotice) {
    return <div className="pi-subagent-notice" data-message-role="notice">{subagentNoticeText(message.subagentNotice)}</div>;
  }
  if (message.role === "user" && message.subagentInput) {
    return <section className="pi-subagent-instruction" data-message-role="user" data-subagent-input={message.subagentInput}>
      <header>{message.subagentInput === "dispatch" ? t("主 Agent 派发", "Parent agent dispatch") : t("主 Agent 补充指令", "Parent agent steering")}</header>
      {message.blocks.map((block, index) => block.kind === "text" && <div key={index}>{block.text}</div>)}
    </section>;
  }
  if (message.role === "user") {
    const originalText = message.blocks.filter((block) => block.kind === "text").map((block) => block.text).join("\n");
    const parsed = displayUserMessage(originalText);
    const displayed = message.localFiles
      ? { ...parsed, attachments: message.localFiles.map((file) => ({ name: file.name, image: /\.(?:png|jpe?g|webp|gif)$/iu.test(file.name) || /^image\/(?:png|jpeg|webp|gif)$/.test(file.type) })) }
      : parsed;
    const images = message.blocks.map((block, index) => ({ block, index })).filter(({ block }) => block.kind === "image");
    const imageNames = displayed.attachments.filter((attachment) => attachment.image);
    const imageFiles = message.localFiles?.filter((file) => /\.(?:png|jpe?g|webp|gif)$/iu.test(file.name) || /^image\/(?:png|jpeg|webp|gif)$/.test(file.type));
    return (
      <div className={messageCss.userRow} data-message-role="user">
        <div className={messageCss.userStack}>
          {(images.length > 0 || displayed.attachments.some((attachment) => !attachment.image)) && <div className={messageCss.attachmentRow} data-message-attachments>
            {images.map(({ index }, ordinal) => <PiHistoryImage key={index} name={imageNames[ordinal]?.name ?? imageFiles?.[ordinal]?.name ?? t("图片", "Image")} messageId={message.id} index={index} file={imageFiles?.[ordinal]} tile={images.length > 1 || displayed.attachments.length > images.length} loadImage={loadImage} />)}
            {displayed.attachments.filter((attachment) => !attachment.image).map((attachment, index) => <span key={`${attachment.name}-${index}`} className={messageCss.fileCard} title={attachment.name}><FileTypeIcon path={attachment.name} className={messageCss.fileIcon} /><span className={messageCss.fileContent}><span className={messageCss.fileName}>{attachment.name}</span><span className={messageCss.fileMeta}>{fileExtension(attachment.name).toUpperCase()} {t("文件", "file")}</span></span></span>)}
          </div>}
          {displayed.text && <div className={messageCss.bubble}>{displayed.skill ? <>
            <CommandBadge view={commandBadgeView(displayed.skill.token)} />
            {displayed.skill.args && <div className={messageCss.skillArguments}>{displayed.skill.args}</div>}
          </> : displayed.text}</div>}
          {displayed.selectionRefs && displayed.selectionRefs.length > 0 && (
            <MessageSelectionRefs refs={displayed.selectionRefs} onRestore={onRestoreSelectionRef} />
          )}
          {displayed.context && <div className="pi-message-context" data-message-context title={t("发送时正在查看的工作区标签页", "Workspace tab in view when this was sent")}>
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M2 6h12" stroke="currentColor" strokeWidth="1.3" /></svg>
            <span>{t(`来自 ${displayed.context.detail ?? displayed.context.title}`, `From ${displayed.context.detail ?? displayed.context.title}`)}</span>
          </div>}
        </div>
      </div>
    );
  }
  return (
    <div className="pi-message" data-message-role={message.role}>
      {message.blocks.map((block, index) => {
        if (block.kind === "thinking") return block.text.trim() ? <ReasoningRow key={index} text={block.text} running={running} /> : null;
        if (block.kind === "toolCall") return <PiToolRow key={block.toolCallId || index} block={block} result={block.toolCallId ? results.get(block.toolCallId) : undefined} running={running} cwd={cwd} onInspect={onInspect} />;
        if (block.kind === "image") return <div className="pi-image-note" key={index}>{block.text}</div>;
        return <PiMarkdown key={index} text={block.text} streaming={running} />;
      })}
    </div>
  );
});

function ModelErrorCard({ error, onDismiss, onRetry, onSwitchModel }: { error: string; onDismiss: () => void; onRetry?: () => void; onSwitchModel?: () => void }) {
  const [copied, setCopied] = useState(false);
  const parsed = parseModelError(error);
  const meta = [parsed.status && `HTTP ${parsed.status}`, parsed.type].filter(Boolean).join(" · ");
  const copy = () => { void navigator.clipboard?.writeText(parsed.raw).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  return <div className="pi-model-error" role="alert">
    <div className="pi-model-error-title"><strong>{t("模型请求失败", "Model request failed")}</strong>{meta && <span className="pi-model-error-meta">{meta}</span>}<button type="button" className="pi-error-dismiss" aria-label={t("关闭错误", "Dismiss error")} onClick={onDismiss}>×</button></div>
    <p className="pi-model-error-message">{parsed.usageLimit ? t("模型服务的使用额度已耗尽。请切换模型或等待额度恢复后重试。", "The model service usage limit has been reached. Switch models or try again after the limit resets.") : parsed.message}</p>
    <div className="pi-model-error-footer">
      {parsed.requestId && <span className="pi-model-error-request" title={t("请求 ID", "Request ID")}>{parsed.requestId}</span>}
      <div className="pi-model-error-actions">
        {onRetry && <button type="button" className={parsed.usageLimit ? "pi-model-error-action" : "pi-model-error-action pi-model-error-action-primary"} data-model-error-retry="" onClick={onRetry}>{t("重试", "Retry")}</button>}
        {onSwitchModel && <button type="button" className={parsed.usageLimit ? "pi-model-error-action pi-model-error-action-primary" : "pi-model-error-action"} data-model-error-switch="" onClick={onSwitchModel}>{t("切换模型", "Switch model")}</button>}
        <button type="button" className="pi-model-error-copy" onClick={copy}>{copied ? t("已复制", "Copied") : t("复制详情", "Copy details")}</button>
      </div>
    </div>
  </div>;
}

// Plugin tool views can rekey the rendered tile mid-turn. Keep disclosure choices with
// the session and transcript turn ID instead of the mounted tile.
function useTurnProcessChoices(sessionId: string | undefined) {
  const [choices, setChoices] = useState<{ sessionId: string | undefined; byTurn: ReadonlyMap<string, boolean> }>();
  const setProcessOpen = useCallback((turnId: string, open: boolean) => {
    setChoices(previous => {
      const byTurn = new Map(previous?.sessionId === sessionId ? previous?.byTurn : undefined);
      byTurn.set(turnId, open);
      return { sessionId, byTurn };
    });
  }, [sessionId]);
  return { processChoices: choices?.sessionId === sessionId ? choices?.byTurn : undefined, setProcessOpen };
}

interface PiTurnProps {
  processOpenOverride?: boolean;
  setProcessOpen: (turnId: string, open: boolean) => void;
  turn: ConversationTurn; results: Map<string, ViewMessage>; model: string | null; loadImage: Props["onLoadImage"]; onInspect: (id: string) => void; onRestoreSelectionRef?: Props["onRestoreSelectionRef"]; onRetryTurn?: (promptText: string) => void; onBranchTurn?: (entryId: string) => void; onSwitchModel?: () => void; canRetryTurn?: boolean; canBranchTurn?: boolean; renderPluginSlot: Props["renderPluginSlot"]; renderToolView: Props["renderToolView"]; artifactTools: readonly string[]; viewTools: readonly string[]; hasTurnTailSlot?: boolean; running?: boolean; cwd?: string; superseded?: boolean;
}

const PiTurn = memo(function PiTurn({ turn, results, model, loadImage, onInspect, onRestoreSelectionRef, onRetryTurn, onBranchTurn, onSwitchModel, canRetryTurn = false, canBranchTurn = false, renderPluginSlot, renderToolView, artifactTools, viewTools, running = false, cwd, superseded = false, processOpenOverride, setProcessOpen }: PiTurnProps) {
  useLocale();
  const lastAssistant = [...turn.messages].reverse().find((message) => message.role === "assistant" && message.blocks.some((block) => block.kind === "text" && block.text.trim()));
  const answerBlocks = lastAssistant?.blocks.filter((block) => block.kind === "text") ?? [];
  const process: Array<{ message: ViewMessage; block: ViewBlock; index: number }> = [];
  for (const message of turn.messages) {
    if (message.role !== "assistant") continue;
    message.blocks.forEach((block, index) => {
      if (message === lastAssistant && block.kind === "text") return;
      if (block.kind === "toolCall" && (viewTools.includes(block.toolName ?? "") || artifactTools.includes(block.toolName ?? ""))) return;
      process.push({ message, block, index });
    });
  }
  const toolCount = process.filter(({ block }) => block.kind === "toolCall").length;
  const messageCount = new Set(process.filter(({ block }) => block.kind !== "toolCall").map(({ message }) => message.id)).size;
  const answer = answerBlocks.map((block) => block.text).join("\n");
  // Running only sets the default; an explicit choice wins through stream updates.
  const expanded = processOpenOverride ?? running;
  const [dismissedFailures, setDismissedFailures] = useState<ReadonlySet<string>>(new Set());
  const failedMessages = turn.messages.filter((message) => message.role === "assistant" && message.error);
  const latestAssistant = [...turn.messages].reverse().find((message) => message.role === "assistant");
  const recovered = superseded || Boolean(latestAssistant && !latestAssistant.error && latestAssistant.id !== failedMessages.at(-1)?.id);
  const failures = recovered ? [] : failedMessages.filter((message) => !dismissedFailures.has(message.id));
  const streamingMessage = running ? turn.messages.find((message) => message.id === "stream") : undefined;
  const timedCallCount = turn.messages.filter((message) => message.role === "assistant" && message.usage?.ttftMs !== undefined).length;
  const userMessage = turn.messages.find((message) => message.role === "user");
  const rawUserText = userMessage?.blocks.filter((block) => block.kind === "text").map((block) => block.text).join("\n") ?? "";
  const retryPrompt = rawUserText ? displayUserMessage(rawUserText).text.trim() : "";
  const branchEntryId = userMessage && !userMessage.id.startsWith("pending-") ? userMessage.id : undefined;
  const handleRetry = onRetryTurn && canRetryTurn && retryPrompt ? () => onRetryTurn(retryPrompt) : undefined;
  const handleBranch = onBranchTurn && canBranchTurn && branchEntryId ? () => onBranchTurn(branchEntryId) : undefined;
  return <div className="pi-turn" data-turn={turn.index}>
    {turn.messages.filter((message) => message.role === "user" || message.role === "notice").map((message) => <PiMessage key={message.id} message={message} results={results} loadImage={loadImage} onRestoreSelectionRef={onRestoreSelectionRef} />)}
    {process.length > 0 && <>
      {answerBlocks.length > 0 && <TurnProcess toolCount={toolCount} messageCount={messageCount} open={expanded} onToggle={() => setProcessOpen(turn.id, !expanded)} />}
      {(expanded || answerBlocks.length === 0) && <div className="pi-turn-process-content">
        {process.map(({ message, block, index }) => <PiMessage key={`${message.id}-${index}`} message={{ ...message, blocks: [block] }} results={results} loadImage={loadImage} running={message.id === "stream"} cwd={cwd} onInspect={onInspect} />)}
      </div>}
    </>}
    {toolViewCalls(turn.messages, viewTools).map(({ key, call }) => <div key={key} data-tool-view={call.toolName}>{renderToolView?.(call, call.toolCallId ? results.get(call.toolCallId) : undefined, running && !results.has(call.toolCallId ?? ""))}</div>)}
    {answerBlocks.length > 0 && lastAssistant && <PiMessage message={{ ...lastAssistant, blocks: answerBlocks }} results={results} loadImage={loadImage} running={lastAssistant.id === "stream"} />}
    {turn.messages.filter((message) => message.role === "tool" && (!message.toolCallId || !results.has(message.toolCallId))).map((message) => <PiMessage key={message.id} message={message} results={results} loadImage={loadImage} />)}
    {failures.map((message) => <ModelErrorCard key={`${message.id}-error`} error={message.error!} onDismiss={() => setDismissedFailures(current => new Set(current).add(message.id))} onRetry={handleRetry} onSwitchModel={canRetryTurn ? onSwitchModel : undefined} />)}
    {running && streamingMessage?.liveTokPerSec !== undefined && <StreamingSpeedRow tokPerSec={streamingMessage.liveTokPerSec} />}
    {!running && failures.length === 0 && (lastAssistant || (turn.usage && turn.usage.totalTokens > 0)) && <TurnActions text={answer} timestamp={lastAssistant?.timestamp} usage={turn.usage} model={lastAssistant?.model ?? model} timedCallCount={timedCallCount} onRetry={!superseded ? handleRetry : undefined} onBranch={handleBranch} />}
    {renderPluginSlot("turn.tail", { id: turn.id, completed: !running, messageIds: turn.messages.map((message) => message.id), toolCallIds: turn.messages.flatMap((message) => message.blocks.filter((block) => block.kind === "toolCall" && block.toolCallId).map((block) => block.toolCallId!)) })}
  </div>;
}, (previous, next) => {
  if (previous.running !== next.running
    || previous.processOpenOverride !== next.processOpenOverride
    || previous.setProcessOpen !== next.setProcessOpen
    || previous.superseded !== next.superseded
    || previous.model !== next.model
    || previous.cwd !== next.cwd
    || previous.canRetryTurn !== next.canRetryTurn
    || previous.canBranchTurn !== next.canBranchTurn
    || previous.hasTurnTailSlot !== next.hasTurnTailSlot
    || previous.viewTools !== next.viewTools
    || previous.artifactTools !== next.artifactTools
    || previous.onInspect !== next.onInspect
    || previous.onRestoreSelectionRef !== next.onRestoreSelectionRef
    || previous.onRetryTurn !== next.onRetryTurn
    || previous.onBranchTurn !== next.onBranchTurn
    || previous.onSwitchModel !== next.onSwitchModel) {
    return false;
  }
  if (!sameTurn(previous.turn, next.turn)) return false;
  if (!sameTurnResults(next.turn, previous.results, next.results)) return false;
  if (next.hasTurnTailSlot && previous.renderPluginSlot !== next.renderPluginSlot) return false;
  if (next.viewTools.length > 0 && toolViewCalls(next.turn.messages, next.viewTools).length > 0 && previous.renderToolView !== next.renderToolView) return false;
  return true;
});

const INITIAL_VISIBLE_TURNS = 30;
const TURN_WINDOW_STEP = 30;

const noHistoryImage = async () => { throw new Error("Image is not available in the subtask history"); };
const noPluginSlot = () => null;
const noToolNames: string[] = [];

/** Uses the same transcript and trajectory renderers without mounting a live runtime or composer. */
export function PiSubagentHistory({ row, parent, cwd, messages, error, retry, onBack }: {
  row: WorkspaceSessionView; parent?: WorkspaceSessionView; cwd: string; messages: ViewMessage[] | null;
  error: boolean; retry: () => void; onBack: () => void;
}) {
  const [tab, setTab] = useState<"chat" | "trajectory">("chat");
  const [call, setCall] = useState<string | null>(null);
  const { processChoices, setProcessOpen } = useTurnProcessChoices(row.id);
  const task = row.subagent!;
  const results = toolResults(messages ?? []);
  const turns = conversationTurns(messages ?? []);
  const answer = [...(turns.at(-1)?.messages ?? [])].reverse().find(message => message.role === "assistant" && message.blocks.some(block => block.kind === "text" && block.text.trim()));
  const answerText = answer?.blocks.filter(block => block.kind === "text").map(block => block.text).join("\n\n");
  const backLabel = parent ? t("返回主对话", "Back to parent conversation") : t("返回对话", "Back to conversation");
  return <div className={conversationCss.root} data-phase="active" data-subagent-history="">
    <header className={conversationCss.header}>
      <div className={conversationCss.titleRow}>
        <div className="pi-subagent-title"><button type="button" className="pi-subagent-back" title={parent && (subagentTitle(parent) || undefined)} onClick={onBack}>← {backLabel}</button><span className={conversationCss.crumbCurrent}>{subagentTitle(row)}</span></div>
        <span className="pi-subagent-status" data-status={task.status}>{subagentStatusText(task.status)}</span>
      </div>
      <div className={conversationCss.tabs} role="tablist" aria-label={t("子任务视图", "Subtask views")}>
        <button className={`${conversationCss.tab} ${tab === "chat" ? conversationCss.tabActive : ""}`} role="tab" aria-selected={tab === "chat"} type="button" onClick={() => setTab("chat")}>{t("执行记录", "Execution log")}</button>
        <button className={`${conversationCss.tab} ${tab === "trajectory" ? conversationCss.tabActive : ""}`} role="tab" aria-selected={tab === "trajectory"} type="button" onClick={() => setTab("trajectory")}>{t("轨迹", "Trajectory")}</button>
      </div>
    </header>
    <div className={conversationCss.body}><div className={conversationCss.scrollBody}>
      <div className={conversationCss.viewArea}>
        {error && <div className="pi-subagent-history-meta" role="alert">{t("无法读取子任务记录。", "Could not read the subtask history.")} <button type="button" className="pi-subagent-back" onClick={retry}>{t("重试", "Retry")}</button></div>}
        {!messages && !error && <p className="pi-subagent-history-meta" role="status">{t("正在读取子任务记录…", "Loading subtask history…")}</p>}
        {messages && (tab === "trajectory" ? <PiTrajectory messages={messages} inspectCallId={call} /> : <div className={`${chatCss.column} pi-subagent-history-column`}>
          <div className="pi-subagent-history-meta">{t("只读子任务", "Read-only subtask")} · {task.agentType} · <code>{task.agentId}</code></div>
          {task.status === "completed" && answerText && <details className="pi-subagent-instruction" open><summary>{t("任务结果", "Result")}</summary><PiMarkdown text={answerText} streaming={false} /></details>}
          {turns.map(turn => <PiTurn key={turn.id} turn={turn} processOpenOverride={processChoices?.get(turn.id)} setProcessOpen={setProcessOpen} results={results} model={null} loadImage={noHistoryImage} cwd={cwd} renderPluginSlot={noPluginSlot} renderToolView={undefined} viewTools={noToolNames} artifactTools={noToolNames} superseded={turn !== turns.at(-1)} onInspect={id => { setCall(id); setTab("trajectory"); }} />)}
        </div>)}
      </div>
    </div></div>
  </div>;
}

interface PendingAttachment {
  key: string;
  file: File;
  discard: (id: string) => Promise<void>;
  status: "uploading" | "ready" | "error";
  receipt?: AttachmentReceipt;
  error?: string;
}

interface ComposerDraft {
  text: string;
  attachments: PendingAttachment[];
  selectionRefs: SelectionReference[];
  error: string;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [], selectionRefs: [], error: "" };

/**
 * The one composer. While the conversation is hidden it renders the same state
 * (draft, uploads, commands, send rules) into the floating shell instead of the
 * docked card, so nothing is copied between two composers.
 */
function PiInputBar({ hero, projectPicker, suspended = false, floating = null, floatingStatus, renderTranscript, latestTurnHasCard = false, interaction, composerFill, composerSelectionAttach, composerNotice, externalDraft, externalModelOpenSignal = 0, onOpenTree, session, fleet, connection, onSend, onUpload, onDiscardAttachment, onStop, onResume, onCompact, onNewSession, commands, models, modelsStatus, onConfigureModels, onSetModel, onSetThinkingLevel, onUpdateQueuedPrompt, renderPluginSlot, plugins, onPluginAction, onWorkbenchCommand }: Pick<Props, "session" | "fleet" | "composerFill" | "composerSelectionAttach" | "connection" | "projectPicker" | "onUpdateQueuedPrompt" | "onUpload" | "onDiscardAttachment" | "onStop" | "onResume" | "onCompact" | "onNewSession" | "commands" | "models" | "modelsStatus" | "onConfigureModels" | "onSetModel" | "onSetThinkingLevel" | "renderPluginSlot" | "plugins" | "onPluginAction" | "onWorkbenchCommand"> & { hero: boolean; suspended?: boolean; floating?: FloatingTarget | null; floatingStatus: FloatingStatus; renderTranscript?: () => ReactNode; latestTurnHasCard?: boolean; interaction?: ReactNode; composerNotice?: ReactNode; externalDraft?: { id: number; sessionId: string; text: string } | null; externalModelOpenSignal?: number; onOpenTree?: () => void; onSend: ComposerSend }) {
  const locale = useLocale();
  // Keep unsent text and uploads scoped to their session for this tab's lifetime.
  // Setters capture the originating key, so late async replies cannot edit another chat.
  const draftKey = session?.sessionId ?? "";
  const [drafts, setDrafts] = useState<Record<string, ComposerDraft>>({});
  const currentDraft = drafts[draftKey];
  const draft = currentDraft?.text ?? "";
  const attachments = currentDraft?.attachments ?? [];
  const selectionRefs = currentDraft?.selectionRefs ?? [];
  const attachmentError = currentDraft?.error ?? "";
  const updateDraft = (update: (value: ComposerDraft) => ComposerDraft) => {
    setDrafts(current => ({ ...current, [draftKey]: update(current[draftKey] ?? { ...EMPTY_DRAFT }) }));
  };
  const setDraft = (text: string) => updateDraft(value => ({ ...value, text }));
  const setAttachments = (value: PendingAttachment[] | ((current: PendingAttachment[]) => PendingAttachment[])) => updateDraft(current => ({ ...current, attachments: typeof value === "function" ? value(current.attachments) : value }));
  const setSelectionRefs = (value: SelectionReference[] | ((current: SelectionReference[]) => SelectionReference[])) => updateDraft(current => ({ ...current, selectionRefs: typeof value === "function" ? value(current.selectionRefs) : value }));
  const removeSelectionRef = (id: string) => setSelectionRefs(current => current.filter(ref => ref.id !== id));
  const setAttachmentError = (error: string) => updateDraft(value => ({ ...value, error }));
  // Composer failures float as a toast so they never push the input bar around.
  useEffect(() => { if (attachmentError) showToast({ key: "composer-error", message: attachmentError }); else dismissToast("composer-error"); }, [attachmentError]);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [working, setWorking] = useState(false);
  const [projectMove, setProjectMove] = useState<{ from: string; to: string } | null>(null);
  const [commandMenu, setCommandMenu] = useState<"button" | "slash" | null>(null);
  const [activeCommand, setActiveCommand] = useState(0);
  const [dismissedMention, setDismissedMention] = useState<{ start: number; query: string } | null>(null);
  const [activeMention, setActiveMention] = useState(0);
  const [modelOpenSignal, setModelOpenSignal] = useState(0);
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadControllers = useRef(new Map<string, AbortController>());
  const removedKeys = useRef(new Set<string>());
  const form = useRef<HTMLFormElement>(null);
  const textarea = useRef<ComposerEditorHandle>(null);
  const lastFill = useRef<{ id: number; sessionId: string; base: string; filled: string } | undefined>(undefined);
  const lastSelectionAttach = useRef<number | undefined>(undefined);
  const fillId = composerFill?.sessionId === draftKey ? composerFill?.id : undefined;
  const attachId = composerSelectionAttach?.sessionId === draftKey ? composerSelectionAttach?.id : undefined;
  const revealId = fillId !== undefined || attachId !== undefined ? Math.max(fillId ?? 0, attachId ?? 0) : undefined;
  useEffect(() => {
    if (!composerFill || composerFill.sessionId !== draftKey || lastFill.current?.id === composerFill.id) return;
    const old = draftsRef.current[draftKey] ?? { ...EMPTY_DRAFT };
    const previous = lastFill.current;
    // Replace an unchanged starter rather than stacking templates. User edits and uploads stay intact.
    const base = previous?.sessionId === draftKey && old.text === previous.filled ? previous.base : old.text;
    const filled = base.trim() ? `${base}\n\n${composerFill.text}` : composerFill.text;
    lastFill.current = { id: composerFill.id, sessionId: draftKey, base, filled };
    setDrafts(current => ({ ...current, [draftKey]: { ...(current[draftKey] ?? old), text: filled } }));
    setCommandMenu(null);
    setDismissedMention(null);
    setActiveMention(0);
    if (floating) return; // The floating shell reveals and focuses its own input.
    const frame = requestAnimationFrame(() => textarea.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [composerFill, draftKey, !!floating]);
  useEffect(() => {
    if (!composerSelectionAttach || composerSelectionAttach.sessionId !== draftKey || lastSelectionAttach.current === composerSelectionAttach.id) return;
    lastSelectionAttach.current = composerSelectionAttach.id;
    const incomingRef = composerSelectionAttach.ref;
    const draftText = composerSelectionAttach.draftText?.trim();
    setDrafts(current => {
      const old = current[draftKey] ?? { ...EMPTY_DRAFT };
      const key = selectionRefDedupeKey(incomingRef);
      const filtered = old.selectionRefs.filter(item => selectionRefDedupeKey(item) !== key);
      const nextRefs = [...filtered, incomingRef].slice(-MAX_SELECTION_REFS);
      let nextText = old.text;
      if (draftText) {
        const previous = lastFill.current;
        const base = previous?.sessionId === draftKey && old.text === previous.filled ? previous.base : old.text;
        nextText = base.trim() ? `${base}\n\n${draftText}` : draftText;
        lastFill.current = { id: composerSelectionAttach.id, sessionId: draftKey, base, filled: nextText };
      }
      return { ...current, [draftKey]: { ...old, text: nextText, selectionRefs: nextRefs } };
    });
    setCommandMenu(null);
    setDismissedMention(null);
    setActiveMention(0);
    if (floating) return;
    const frame = requestAnimationFrame(() => textarea.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [composerSelectionAttach, draftKey, !!floating]);
  const currentSessionId = useRef(session?.sessionId);
  currentSessionId.current = session?.sessionId;
  const primaryInFlight = useRef(false);
  const previouslySuspended = useRef(suspended);
  useEffect(() => {
    if (previouslySuspended.current && !suspended) textarea.current?.focus();
    previouslySuspended.current = suspended;
  }, [suspended]);
  const appliedExternalDraft = useRef<number>(0);
  useEffect(() => {
    if (!externalDraft || externalDraft.id === appliedExternalDraft.current || externalDraft.sessionId !== draftKey) return;
    appliedExternalDraft.current = externalDraft.id;
    setDrafts((current) => {
      const existing = current[draftKey] ?? { ...EMPTY_DRAFT };
      return { ...current, [draftKey]: { ...existing, text: externalDraft.text } };
    });
    requestAnimationFrame(() => textarea.current?.focus());
  }, [externalDraft, draftKey]);
  const ready = connection === "connected" && session !== null;
  const noModels = ready && modelsStatus === "ready" && models.length === 0;
  const modelSelected = ready && models.some((model) => `${model.provider}/${model.id}` === session.model);
  const running = ready && !session.idle;
  const canAttach = ready && !working && !projectPicker.navigationBusy && !suspended;
  const canCommand = canAttach && !running;
  const localCommand = attachments.length === 0 && ["/tree", "/compact", "/new", "/model"].includes(draft.trim());
  const availableCommands = useMemo(() => buildComposerCommands(builtInCommands(), commands, plugins, locale), [commands, plugins, locale]);
  const commandMatch = resolveComposerCommand(draft, availableCommands);
  const pluginCommand = commandMatch?.command.pluginId ? commandMatch.command : undefined;
  const workbenchCommand = commandMatch?.command.workbenchPluginId ? commandMatch.command : undefined;
  const workbenchDisabled = Boolean(workbenchCommand?.requiresWorkspace && !session?.cwd);
  // Keep a typed query editable while the slash menu is open. Selecting an
  // option or typing a separator turns the recognized command into an atom.
  const commandBadge = commandMatch && commandMenu !== "slash" && draft.startsWith(commandMatch.token)
    && (commandMatch.command.fromCatalog || commandMatch.command.pluginId || (commandMatch.command.workbenchPluginId && commandMatch.command.acceptsArgs))
    ? commandBadgeView(commandMatch.token, commandMatch.command.label, commandMatch.command.icon) : null;
  const claimHint = commandBadge && !commandMatch?.text
    ? commandText(commandMatch?.command.input?.hint, locale) ?? (commandBadge.token.startsWith("/skill:") ? t("　输入参数（可选）", "  Add optional arguments") : null)
    : null;
  const canSend = workbenchCommand
    ? canAttach && !workbenchDisabled
    : canAttach && !session?.interactions?.length && !(running && draft.trimStart().startsWith("/"))
      && (modelsStatus === "ready" && modelSelected || !running && (localCommand || !!pluginCommand))
      && (draft.trim().length > 0 || attachments.length > 0 || selectionRefs.length > 0) && attachments.every((item) => item.status === "ready")
      && (!pluginCommand || attachments.length === 0 || pluginCommand.input?.attachments === true);
  const primaryAction = selectComposerAction(plugins, session, locale, draft, attachments.length);
  const PrimaryIcon = primaryAction?.icon;
  const canInvokePrimary = canCommand && (primaryAction?.kind === "resume" || primaryAction?.kind === "invoke")
    && (primaryAction.kind === "invoke" && !primaryAction.sendResultMessage || modelsStatus === "ready" && modelSelected);
  const canStop = running && !working && !suspended;
  const query = commandMenu === "slash" ? draft.slice(1).toLowerCase() : "";
  const visibleCommands = commandMenu === null ? [] : filterComposerCommands(
    running ? availableCommands.filter(command => command.allowWhileRunning || (!command.pluginId && command.name === "file")) : availableCommands,
    query, commandMenu === "slash");
  const mentionMatch = useMemo(
    () => (canAttach && commandMenu === null ? detectMachineMention(draft) : null),
    [canAttach, commandMenu, draft],
  );
  const mentionDismissed = Boolean(
    mentionMatch
    && dismissedMention
    && dismissedMention.start === mentionMatch.start
    && dismissedMention.query === mentionMatch.query,
  );
  const mentionMachines = useMemo(
    () => (mentionMatch && !mentionDismissed ? filterMentionableMachines(fleet, mentionMatch.query) : []),
    [fleet, mentionMatch, mentionDismissed],
  );
  const mentionOpen = commandMenu === null && mentionMatch !== null && mentionMachines.length > 0;
  const resolvedActiveMention = mentionMachines.length > 0 ? Math.min(activeMention, mentionMachines.length - 1) : 0;

  // Floating placement: the same draft, drawn over the workspace panel.
  const isFloating = floating !== null;
  const hasDraft = draft.trim().length > 0 || attachments.length > 0 || selectionRefs.length > 0;
  // The chip follows the active tab until typing starts, then stays pinned to
  // what the user was looking at; sending (an emptied draft) releases it.
  const [pinnedContext, setPinnedContext] = useState<WorkspaceTabContext | null>(null);
  const [contextRemoved, setContextRemoved] = useState(false);
  const hadDraft = useRef(hasDraft);
  useEffect(() => {
    if (hadDraft.current && !hasDraft) { setPinnedContext(null); setContextRemoved(false); }
    else if (hasDraft && !pinnedContext && floating?.context) setPinnedContext(floating.context);
    hadDraft.current = hasDraft;
  }, [hasDraft, floating?.context, pinnedContext]);
  useEffect(() => { setPinnedContext(null); setContextRemoved(false); }, [draftKey]);
  // The pin holds the tab; its live report (selection, open file) still updates while it is in view.
  const sameTab = (a: WorkspaceTabContext | null, b: WorkspaceTabContext | null) => !!a && !!b && a.kind === b.kind && a.contentId === b.contentId && a.title === b.title;
  const chipContext = floating === null || contextRemoved ? null
    : hasDraft && pinnedContext ? sameTab(pinnedContext, floating.context) ? floating.context : pinnedContext
    : floating.context;
  const chipLabel = chipContext ? chipContext.detail ?? chipContext.title : "";
  // The floating composer can unfold the conversation itself; it starts folded.
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  // A turn that ends while the transcript is hidden leaves a reply card.
  const [reply, setReply] = useState<{ id: string; compact: boolean } | null>(null);
  const wasRunning = useRef(running);
  const revealCard = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running && isFloating) {
      if (latestTurnHasCard) { revealCard.current = true; setReply(null); setTranscriptOpen(true); }
      else if (!transcriptOpen && floatingStatus.latestReply) setReply({ id: floatingStatus.latestReply.id, compact: false });
    }
    wasRunning.current = running;
  }, [running, isFloating, transcriptOpen, latestTurnHasCard, floatingStatus.latestReply]);
  const transcriptScroll = useRef<HTMLDivElement>(null);
  const followTranscript = useRef(true);
  // Keep the newest tool card's end (where plugins put Apply/Keep) in view while it loads and
  // grows, until the user scrolls or interacts; otherwise follow the latest message.
  const alignTranscript = useCallback(() => {
    const element = transcriptScroll.current;
    if (!element) return;
    const card = revealCard.current ? [...element.querySelectorAll<HTMLElement>("[data-tool-view]")].at(-1) : undefined;
    if (card) {
      followTranscript.current = false;
      const view = element.getBoundingClientRect(), box = card.getBoundingClientRect();
      element.scrollTop = box.bottom - view.top + element.scrollTop - view.height + 12;
    } else if (followTranscript.current) element.scrollTop = element.scrollHeight;
  }, []);
  useLayoutEffect(alignTranscript);
  useEffect(() => {
    const content = transcriptScroll.current?.firstElementChild;
    if (!transcriptOpen || !content) return;
    const observer = new ResizeObserver(alignTranscript);
    observer.observe(content);
    const stop = window.setTimeout(() => { revealCard.current = false; }, 8_000);
    return () => { observer.disconnect(); window.clearTimeout(stop); };
  }, [transcriptOpen, alignTranscript]);
  useEffect(() => { if (!isFloating) { setReply(null); setTranscriptOpen(false); } }, [isFloating, draftKey]);
  const openTranscript = (open: boolean) => { followTranscript.current = true; setTranscriptOpen(open); if (open) setReply(null); };
  const needsInput = suspended || !!session?.interactions?.length;
  const floatingApi = useRef<FloatingComposerApi | null>(null);
  const floatingLineRef = useRef<HTMLDivElement>(null);
  const floatingEditorRef = useRef<HTMLDivElement>(null);
  const floatingControlsRef = useRef<HTMLDivElement>(null);
  const [floatingMultiline, setFloatingMultiline] = useState(false);
  // Focus follows the draft across the handoff: the editor remounts in its new place.
  const lastFloating = useRef(isFloating);
  const handoffFocus = useRef(false);
  if (lastFloating.current !== isFloating) {
    handoffFocus.current = !!form.current?.contains(document.activeElement);
    lastFloating.current = isFloating;
  }
  useEffect(() => {
    if (!handoffFocus.current) return;
    handoffFocus.current = false;
    const frame = requestAnimationFrame(() => textarea.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [isFloating]);
  const showConversationThen = (action?: () => void) => {
    floating?.onShowConversation();
    if (action) requestAnimationFrame(action);
  };

  useEffect(() => { setCommandMenu(null); setDismissedMention(null); setActiveMention(0); }, [session?.sessionId]);
  useEffect(() => () => {
    for (const entry of Object.values(draftsRef.current)) {
      for (const item of entry.attachments) {
        removedKeys.current.add(item.key);
        if (item.receipt) void item.discard(item.receipt.id).catch(() => {});
      }
    }
    for (const controller of uploadControllers.current.values()) controller.abort();
    uploadControllers.current.clear();
  }, []);
  useEffect(() => {
    if (commandMenu === null) return;
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !form.current?.contains(event.target)) setCommandMenu(null); };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [commandMenu]);
  useEffect(() => {
    if (!mentionOpen || !mentionMatch) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !form.current?.contains(event.target)) {
        setDismissedMention({ start: mentionMatch.start, query: mentionMatch.query });
      }
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [mentionOpen, mentionMatch]);

  const chooseCommand = async (command: ComposerCommand, fromTab = false) => {
    if (!canAttach) return;
    if (command.workbenchPluginId) {
      if (command.requiresWorkspace && !session?.cwd) return;
      setCommandMenu(null);
      if (command.composeInInput || (fromTab && command.acceptsArgs)) {
        setDraft(`/${command.name} `);
        textarea.current?.focus();
        return;
      }
      setDraft("");
      if (attachments.length > 0) {
        showToast({ key: "workbench-command-attachments", tone: "info", message: t("侧边工具指令未发送附件，文件仍保留在输入框", "Workbench commands do not send attachments; your files remain in the composer") });
      }
      if (onWorkbenchCommand) {
        setWorking(true);
        try { await onWorkbenchCommand(command.workbenchPluginId, ""); setAttachmentError(""); }
        catch (cause) { setAttachmentError(cause instanceof Error ? cause.message : String(cause)); }
        finally { setWorking(false); }
      }
      return;
    }
    if (!canCommand && (command.pluginId || command.name !== "file")) return;
    if (commandMenu === "slash" && ["file", "tree", "model", "compact", "new"].includes(command.name)) setDraft("");
    setCommandMenu(null);
    if (!command.pluginId && command.name === "file") { fileInput.current?.click(); return; }
    if (!command.pluginId && command.name === "tree") { onOpenTree?.(); return; }
    if (command.pluginId && command.action && command.menuOnly) {
      setWorking(true);
      try { await onPluginAction(command.pluginId, command.action, { args: [] }); setAttachmentError(""); }
      catch (cause) { setAttachmentError(cause instanceof Error ? cause.message : String(cause)); }
      finally { setWorking(false); }
      return;
    }
    // The floating bar carries no model picker: bring the conversation back and open it there.
    if (!command.pluginId && command.name === "model") { setModelOpenSignal((value) => value + 1); return; }
    if (!command.pluginId && (command.name === "compact" || command.name === "new")) {
      setWorking(true);
      try { await (command.name === "compact" ? onCompact() : onNewSession()); }
      catch { /* The bridge reports the request error next to the composer. */ }
      finally { setWorking(false); }
      return;
    }
    setDraft(`/${commandText(command.input?.token, locale) ?? command.name} `);
    textarea.current?.focus();
  };
  const chooseMachineMention = (machine: PeerFleetMachineView) => {
    if (!canAttach || !mentionMatch) return;
    setDraft(applyMachineMention(draft, mentionMatch.start, machine));
    setDismissedMention(null);
    setActiveMention(0);
    textarea.current?.focus();
  };

  const uploadAttachment = useCallback((key: string, file: File) => {
    const controller = new AbortController();
    uploadControllers.current.set(key, controller);
    void onUpload(file, controller.signal).then((receipt) => {
      if (removedKeys.current.has(key)) { void onDiscardAttachment(receipt.id).catch(() => {}); return; }
      setAttachments((current) => current.map((item) => item.key === key ? { ...item, status: "ready", receipt, error: undefined } : item));
    }).catch((cause) => {
      if (controller.signal.aborted || removedKeys.current.has(key)) return;
      const message = isBridgeTransportFailure(cause)
        ? t("附件上传中断。请重试上传。", "Attachment upload interrupted. Please retry the upload.")
        : cause instanceof Error ? cause.message : t("上传失败", "Upload failed");
      setAttachmentError(message);
      setAttachments((current) => current.map((item) => item.key === key ? { ...item, status: "error", error: message } : item));
    }).finally(() => { if (uploadControllers.current.get(key) === controller) uploadControllers.current.delete(key); });
  }, [onUpload, onDiscardAttachment, draftKey]);

  const previousDraftKey = useRef(draftKey);
  useEffect(() => {
    const previous = previousDraftKey.current;
    const switched = previous !== draftKey;
    if (!switched && !projectMove) return;
    previousDraftKey.current = draftKey;
    // Receipts belong to the old session. Keep the files, but cancel old
    // uploads and obtain fresh receipts when the receiving draft is active.
    const outgoing = switched ? draftsRef.current[previous] : undefined;
    const sourceDraft = projectMove ? draftsRef.current[projectMove.from] : undefined;
    const destinationDraft = projectMove ? draftsRef.current[projectMove.to] : undefined;
    const conflict = destinationDraft && (destinationDraft.text || destinationDraft.attachments.length);
    const moving = conflict ? undefined : sourceDraft;
    if (conflict && sourceDraft && (sourceDraft.text || sourceDraft.attachments.length)) {
      showToast({ key: "project-draft", tone: "info", message: t("目标会话已有草稿，原草稿保留在原会话。", "This chat already has a draft. Your other draft is still in its original chat.") });
    }
    const stale = (entry: ComposerDraft): ComposerDraft => ({
      ...entry, attachments: entry.attachments.map(item => ({ ...item, receipt: undefined, status: "error" })),
    });
    for (const item of new Set([...(outgoing?.attachments ?? []), ...(moving?.attachments ?? [])])) {
      removedKeys.current.add(item.key);
      uploadControllers.current.get(item.key)?.abort();
    }
    const incoming = moving && projectMove?.to === draftKey ? moving : switched ? draftsRef.current[draftKey] : undefined;
    const restored = (incoming?.attachments ?? []).map(item => ({
      key: randomUUID(), file: item.file, discard: onDiscardAttachment, status: "uploading" as const,
    }));
    setDrafts(current => {
      const next = { ...current };
      if (outgoing) next[previous] = stale(outgoing);
      if (moving && projectMove) {
        delete next[projectMove.from];
        // Selection references are strictly session-bound and never transfer across sessions.
        next[projectMove.to] = { ...stale(moving), selectionRefs: [] };
      }
      if (incoming) {
        const carriedRefs = moving && projectMove?.to === draftKey ? [] : incoming.selectionRefs;
        next[draftKey] = { ...incoming, attachments: restored, selectionRefs: carriedRefs, error: "" };
      }
      return next;
    });
    if (projectMove) setProjectMove(null);
    restored.forEach(item => { void uploadAttachment(item.key, item.file); });
  }, [draftKey, projectMove]);

  const changeProject = async (target: ProjectTarget) => {
    if (!canCommand || primaryInFlight.current || currentSessionId.current !== draftKey) return;
    setWorking(true);
    try {
      // The HTTP response and the session stream may arrive in either order.
      // Move the draft only to the confirmed destination, never to the next
      // session the stream happens to show.
      const next = await projectPicker.changeProject(target);
      if (next && next !== draftKey) setProjectMove({ from: draftKey, to: next });
    } finally { setWorking(false); }
  };

  const removeAttachment = (item: PendingAttachment) => {
    removedKeys.current.add(item.key);
    uploadControllers.current.get(item.key)?.abort();
    if (item.receipt) void item.discard(item.receipt.id).catch(() => {});
    if (item.status === "error" && !attachments.some((entry) => entry.key !== item.key && entry.status === "error")) setAttachmentError("");
    setAttachments((current) => current.filter((entry) => entry.key !== item.key));
  };

  const addFiles = useCallback((files: File[]) => {
    if (!canAttach || files.length === 0) return;
    const available = Math.max(0, 20 - attachments.length);
    const accepted = files.slice(0, available).filter((file) => file.size > 0 && file.size <= 20 * 1024 * 1024);
    if (accepted.length !== files.length) setAttachmentError(t("最多添加 20 个文件，单个文件不得超过 20 MB 且不能为空", "Add up to 20 nonempty files, each no larger than 20 MB"));
    else setAttachmentError("");
    const pending = accepted.map((file) => ({ key: randomUUID(), file, discard: onDiscardAttachment, status: "uploading" as const }));
    setAttachments((current) => [...current, ...pending]);
    pending.forEach((item) => { void uploadAttachment(item.key, item.file); });
  }, [attachments.length, canAttach, uploadAttachment, onDiscardAttachment]);

  useEffect(() => {
    // Floating, the panel underneath (a canvas) keeps its own drops; only the bar accepts files.
    if (isFloating) return;
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
    const reset = () => { dragDepth.current = 0; setDragActive(false); };
    const onEnter = (event: DragEvent) => { if (!hasFiles(event)) return; event.preventDefault(); dragDepth.current++; setDragActive(true); };
    const onOver = (event: DragEvent) => { if (!hasFiles(event)) return; event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = canAttach ? "copy" : "none"; };
    const onLeave = (event: DragEvent) => { if (!hasFiles(event)) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragActive(false); };
    const onDrop = (event: DragEvent) => { if (!hasFiles(event)) return; event.preventDefault(); const files = [...(event.dataTransfer?.files ?? [])]; reset(); addFiles(files); };
    document.addEventListener("dragenter", onEnter);
    document.addEventListener("dragover", onOver);
    document.addEventListener("dragleave", onLeave);
    document.addEventListener("drop", onDrop);
    window.addEventListener("dragend", reset);
    return () => { document.removeEventListener("dragenter", onEnter); document.removeEventListener("dragover", onOver); document.removeEventListener("dragleave", onLeave); document.removeEventListener("drop", onDrop); window.removeEventListener("dragend", reset); };
  }, [canAttach, addFiles, isFloating]);

  const submit = async (delivery: PromptDelivery | undefined = running ? "followUp" : undefined) => {
    if (!canSend || primaryInFlight.current) return;
    primaryInFlight.current = true;
    setWorking(true);
    const text = draft.trim();
    const sentAttachments = attachments;
    const sentSelectionRefs = selectionRefs;
    if (!localCommand && !workbenchCommand) {
      setDraft("");
      setAttachments([]);
      setSelectionRefs([]);
    }
    try {
      if (workbenchCommand && onWorkbenchCommand && commandMatch) {
        setAttachmentError("");
        if (sentAttachments.length) {
          showToast({ key: "workbench-command-attachments", tone: "info", message: t("侧边工具指令未发送附件，文件仍保留在输入框", "Workbench commands do not send attachments; your files remain in the composer") });
        }
        await onWorkbenchCommand(workbenchCommand.workbenchPluginId!, commandMatch.text);
        setDraft("");
      } else if (localCommand) {
        if (text === "/tree") onOpenTree?.();
        else if (text === "/model") setModelOpenSignal((value) => value + 1);
        else await (text === "/compact" ? onCompact() : onNewSession());
        setDraft("");
      } else if (pluginCommand?.pluginId && pluginCommand.action && commandMatch) {
        setAttachmentError("");
        const result = await onPluginAction(pluginCommand.pluginId, pluginCommand.action, {
          args: commandMatch.text.split(/\s+/).filter(Boolean), text: commandMatch.text,
          attachments: sentAttachments.map(item => item.receipt!.id),
        }) as { message?: string };
        if (typeof result?.message === "string" && result.message) await onSend(result.message, sentAttachments.map(item => item.receipt!.id), sentAttachments.map(item => item.file));
        else if (sentAttachments.length) { setAttachments(sentAttachments); setAttachmentError(t("指令未发送附件，文件仍保留在输入框", "The command did not send the files; they remain in the composer")); }
        setDraft("");
      } else {
        setReply(null);
        await onSend(text, sentAttachments.map((item) => item.receipt!.id), sentAttachments.map((item) => item.file), delivery, chipContext, sentSelectionRefs);
      }
    } catch (cause) {
      if (workbenchCommand) {
        setAttachmentError(cause instanceof Error ? cause.message : String(cause));
      } else if (!localCommand) {
        setDraft(text);
        setAttachments(sentAttachments);
        setSelectionRefs(sentSelectionRefs);
      }
      // The bridge displays request errors next to the composer.
    } finally {
      primaryInFlight.current = false;
      setWorking(false);
    }
  };
  const stop = async () => {
    if (!canStop || primaryInFlight.current) return;
    primaryInFlight.current = true;
    setWorking(true);
    try { await onStop(); }
    catch { /* The bridge displays request errors next to the composer. */ }
    finally { primaryInFlight.current = false; setWorking(false); }
  };

  const invokePrimary = async () => {
    if (!canInvokePrimary || !primaryAction || primaryInFlight.current) return;
    primaryInFlight.current = true;
    setWorking(true);
    setAttachmentError("");
    try {
      await executeComposerAction(primaryAction, onPluginAction, message => onSend(message, [], []), onStop, () => currentSessionId.current, onResume);
    } catch (error) {
      if (primaryAction.kind !== "resume" && currentSessionId.current === primaryAction.sessionId) setAttachmentError(error instanceof Error ? error.message : String(error));
    } finally {
      primaryInFlight.current = false;
      setWorking(false);
    }
  };

  const menuView = commandMenu !== null && <PiCommandMenu commands={visibleCommands} active={activeCommand} grouped={!query} hasWorkspace={Boolean(session?.cwd)} onHover={setActiveCommand} onPick={(command) => { void chooseCommand(command); }} />;
  const mentionMenuView = mentionOpen && <PiMachineMentionMenu machines={mentionMachines} active={resolvedActiveMention} onHover={setActiveMention} onPick={chooseMachineMention} />;
  const fileInputView = <input ref={fileInput} className="pi-file-input" type="file" multiple tabIndex={-1} aria-label={t("选择要上传的文件", "Choose files to upload")} onChange={(event) => { addFiles([...(event.target.files ?? [])]); event.target.value = ""; }} />;
  const railView = attachments.length > 0 && <div className="pi-attachment-rail" role="group" aria-label={t("待发送附件", "Pending attachments")}>
          {attachments.map((item) => <PiAttachmentItem key={item.key} file={item.file} status={item.status} error={item.error} onRemove={() => removeAttachment(item)} onRetry={() => { setAttachmentError(""); setAttachments((current) => current.map((entry) => entry.key === item.key ? { ...entry, status: "uploading", error: undefined } : entry)); uploadAttachment(item.key, item.file); }} />)}
        </div>;
  const selectionRailView = selectionRefs.length > 0
    ? <SelectionRefRail refs={selectionRefs} onRemove={removeSelectionRef} compact={isFloating} />
    : null;
  const hasFloatingChip = Boolean(isFloating && chipContext);
  useLayoutEffect(() => {
    if (!isFloating) { setFloatingMultiline(false); return; }
    const line = floatingLineRef.current;
    const editorBox = floatingEditorRef.current;
    const controls = floatingControlsRef.current;
    if (!line || !editorBox || !controls) return;
    const evaluate = () => {
      if (!draft) { setFloatingMultiline(false); return; }
      if (draft.includes("\n")) { setFloatingMultiline(true); return; }
      const input = editorBox.querySelector<HTMLElement>("[contenteditable]");
      if (!input) return;
      const style = getComputedStyle(input);
      const lineHeight = parseFloat(style.lineHeight) || 24;
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const wrapped = input.getBoundingClientRect().height > Math.max(40, padY + lineHeight) + lineHeight * 0.4;
      setFloatingMultiline(current => {
        if (!current) return wrapped;
        if (wrapped) return true;
        const singleRowWidth = line.clientWidth - controls.getBoundingClientRect().width - 2;
        const paragraph = input.querySelector("p");
        if (!paragraph) return false;
        const range = document.createRange();
        range.selectNodeContents(paragraph);
        const rects = [...range.getClientRects()];
        if (rects.length === 0) return false;
        const usedWidth = Math.max(...rects.map(r => r.right)) - input.getBoundingClientRect().left + 12;
        return usedWidth > singleRowWidth - 20;
      });
    };
    evaluate();
    const observer = new ResizeObserver(evaluate);
    observer.observe(line);
    observer.observe(editorBox);
    return () => observer.disconnect();
  }, [isFloating, draft, chipLabel, hasFloatingChip]);

  const floatingChipView = isFloating && chipContext ? <span className={floatingCss.chip} data-pinned={hasDraft || undefined} data-floating-context title={hasDraft ? t(`本条消息会附带「${chipContext.title} · ${chipLabel}」`, `This message is about ${chipContext.title} · ${chipLabel}`) : t(`当前标签页：${chipContext.title}`, `Tab in view: ${chipContext.title}`)}>
    {chipContext.kind === "files" || chipContext.kind === "file-preview"
      ? <FileTypeIcon {...(chipContext.detail ? { path: chipContext.detail.split(" · ")[0]! } : { kind: "folder" as const })} size={14} className={floatingCss.chipIcon} />
      : <svg className={floatingCss.chipIcon} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M2 6.2h12" stroke="currentColor" strokeWidth="1.3" /></svg>}
    <span className={floatingCss.chipLabel}>{chipLabel}</span>
    <button type="button" className={floatingCss.chipRemove} aria-label={t("不附带标签页上下文", "Remove tab context")} onClick={() => { setContextRemoved(true); textarea.current?.focus(); }}>
      <svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
    </button>
  </span> : null;
  const editorView = <PiComposerEditor ref={textarea} value={draft} leadingChip={floatingChipView} commandBadge={commandBadge} hint={claimHint}
          editable={canAttach} placeholder={connection === "connecting" && session ? t("正在重新连接…", "Reconnecting…") : ready && !noModels && modelsStatus === "ready" && modelSelected && isFloating ? (chipContext ? t(`询问 Pi 关于「${chipLabel}」…`, `Ask Pi about ${chipLabel}…`) : t("询问 Pi…", "Ask Pi…")) : noModels ? t("先连接模型，再开始对话", "Connect a model to start chatting") : ready && modelsStatus === "ready" && !modelSelected ? t("先选择模型，再开始对话", "Choose a model to start chatting") : ready ? (session && plugins.map((plugin) => plugin.definition.composerPlaceholder?.(session, locale)).find(Boolean) || t("给 Pi 发送消息", "Message Pi")) : t("打开 Pi 中 /web 给出的完整地址", "Open the full address provided by /web in Pi")}
          ariaLabel={t("给当前 Pi 会话发送消息", "Send a message to the current Pi session")}
          menuOpen={commandMenu !== null || mentionOpen}
          activeOption={
            commandMenu !== null && visibleCommands[activeCommand]
              ? `pi-command-${activeCommand}`
              : mentionOpen && mentionMachines[resolvedActiveMention]
                ? `pi-machine-mention-${resolvedActiveMention}`
                : undefined
          }
          onChange={(next) => {
            setDraft(next);
            if (canAttach && /^\/[^\s]*$/.test(next) && next !== commandBadge?.token) { setCommandMenu("slash"); setActiveCommand(0); }
            else if (commandMenu === "slash") setCommandMenu(null);
            const nextMention = detectMachineMention(next);
            setDismissedMention((current) => (
              current && nextMention && current.start === nextMention.start && current.query === nextMention.query
                ? current
                : null
            ));
            setActiveMention(0);
          }}
          onPaste={(event) => { const files = [...event.clipboardData.files]; if (files.length) { event.preventDefault(); addFiles(files); } }}
          onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (commandMenu !== null) {
                  if (event.key === "Escape") { event.preventDefault(); setCommandMenu(null); return; }
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    setActiveCommand((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + visibleCommands.length) % Math.max(visibleCommands.length, 1));
                    return;
                  }
                  if ((event.key === "Enter" || event.key === "Tab") && visibleCommands[activeCommand]) { event.preventDefault(); void chooseCommand(visibleCommands[activeCommand], event.key === "Tab"); return; }
                }
                if (mentionOpen && mentionMatch) {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setDismissedMention({ start: mentionMatch.start, query: mentionMatch.query });
                    return;
                  }
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    setActiveMention((index) => {
                      const clamped = Math.min(index, mentionMachines.length - 1);
                      return (clamped + (event.key === "ArrowDown" ? 1 : -1) + mentionMachines.length) % mentionMachines.length;
                    });
                    return;
                  }
                  if ((event.key === "Enter" || event.key === "Tab") && mentionMachines[resolvedActiveMention]) {
                    event.preventDefault();
                    chooseMachineMention(mentionMachines[resolvedActiveMention]);
                    return;
                  }
                }
                if (event.key === "Escape" && isFloating) { event.preventDefault(); floatingApi.current?.releaseFocus(); return; }
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void submit(running && (event.ctrlKey || event.metaKey) ? "steer" : running ? "followUp" : undefined);
                }
              }}
        />;
  const sendControls = running
              ? <PiPromptControls hasDraft={draft.trim().length > 0 || attachments.length > 0} canSend={canSend} canStop={canStop}
                  pauseLabel={primaryAction?.label ?? t("暂停执行", "Pause")} pauseTitle={primaryAction?.title ?? t("暂停本轮剩余工作", "Pause the rest of this turn")} pauseIcon={PrimaryIcon ? <PrimaryIcon size={16} /> : undefined}
                  onStop={() => { void stop(); }} />
              : primaryAction?.kind === "invoke" || primaryAction?.kind === "resume" ? <button className={inputCss.primary} type="button" aria-label={primaryAction.label} title={primaryAction.title} disabled={!canInvokePrimary} onClick={() => { void invokePrimary(); }}>{PrimaryIcon ? <PrimaryIcon size={16} /> : <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M5 2.5 13 8l-8 5.5z" fill="currentColor" /></svg>}</button>
              : <button className={inputCss.primary} type="submit" aria-label={t("发送消息", "Send message")} disabled={!canSend}><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" /></svg></button>;
  const modelControl = noModels
    ? <button className="pi-model-setup-trigger" type="button" onClick={onConfigureModels}>{t("配置模型", "Set up a model")}</button>
    : <PiModelSelect compact={isFloating} openSignal={modelOpenSignal + externalModelOpenSignal} current={session?.model ?? null} models={models} disabled={!ready || !session?.idle} onSelect={onSetModel} thinkingLevel={session?.thinkingLevel ?? null} thinkingLevels={session?.thinkingLevels ?? []} onSelectThinkingLevel={onSetThinkingLevel} />;
  const slashHint = running && draft.trimStart().startsWith("/") && !workbenchCommand && !(commandMenu === "slash" && visibleCommands.length > 0)
    && <div className="pi-prompt-hint">{t("运行中仅支持侧边工具指令（如 /btw），其他指令请等待当前回复结束", "Only side-tool commands (such as /btw) can run while busy; wait for the reply for other commands")}</div>;
  const steerChord = /Mac|iPhone|iPad/u.test(navigator.platform) ? "⌘Enter" : "Ctrl+Enter";
  const runningHint = running && !slashHint && !isFloating && draft.trim().length > 0 && !workbenchCommand
    && <span className="pi-running-hint" data-running-hint="">
      <kbd>Enter</kbd><span>{t("排队", "Queue")}</span>
      <span className="pi-running-hint-sep" aria-hidden="true">·</span>
      <kbd>{steerChord}</kbd><span>{t("插话引导", "Steer")}</span>
    </span>;

  if (floating) {
    const latest = floatingStatus.latestReply;
    const replyText = reply && latest?.id === reply.id ? latest.text : null;
    const iconState: FloatingIconState = !ready ? "offline" : needsInput ? "input" : running ? "running" : replyText ? "unread" : attachmentError ? "error" : "idle";
    const iconLabel = {
      offline: t("Pi 未连接", "Pi is disconnected"), input: t("Pi 需要你的输入", "Pi needs your input"), running: t("Pi 正在处理", "Pi is working"),
      unread: t("Pi 已回复", "Pi replied"), error: t("发送遇到问题", "Something went wrong"), idle: t("询问 Pi", "Ask Pi"),
    }[iconState] + ` · ${/Mac|iPhone|iPad/u.test(navigator.platform) ? "⌘J" : "Ctrl+J"}`;
    const workingLine = <div className={floatingCss.statusLine}>
      <span className={floatingCss.pulse} aria-hidden="true" />
      <span className={floatingCss.statusLabel} role="status" aria-live="polite">{floatingStatus.label}</span>
      <span className={floatingCss.statusMeta} aria-hidden="true">{formatElapsedSeconds(floatingStatus.elapsedSeconds)}{floatingStatus.queued > 0 ? ` · ${t(`排队 ${floatingStatus.queued}`, `+${floatingStatus.queued} queued`)}` : ""}</span>
    </div>;
    const needsInputLine = <div className={floatingCss.statusLine}>
      <svg className={floatingCss.warn} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M8 4.5v4.2M8 10.8v.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      <span role="status" aria-live="polite" className={floatingCss.replyTitle}>{t("Pi 需要你的输入", "Pi needs your input")}</span>
      <span className={floatingCss.replyActions}><button type="button" className={floatingCss.textButton} onClick={() => showConversationThen()}>{t("去回答", "Answer")}</button></span>
    </div>;
    const openChat = <button type="button" className={floatingCss.action} aria-label={t("在完整对话中打开", "Open the full chat")} title={t("在完整对话中打开", "Open the full chat")} onClick={() => { setReply(null); showConversationThen(); }}>
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 8 8M6.5 3.5h-2a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2v-2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>;
    const status = transcriptOpen
      ? <div className={floatingCss.transcript} data-floating-transcript>
          <div className={floatingCss.transcriptHead}>
            <span className={floatingCss.replyTitle}>{t("对话", "Conversation")}</span>
            {running && !needsInput && <span className={floatingCss.transcriptState}><span className={floatingCss.pulse} aria-hidden="true" /><span role="status" aria-live="polite">{floatingStatus.label}</span></span>}
            <span className={floatingCss.replyActions}>
              {openChat}
              <button type="button" className={floatingCss.action} aria-label={t("收起对话", "Hide conversation")} title={t("收起对话", "Hide conversation")} aria-expanded onClick={() => openTranscript(false)}>
                <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </button>
            </span>
          </div>
          {needsInput && <div className={floatingCss.transcriptBanner} data-floating-interaction>{interaction ?? needsInputLine}</div>}
          <div ref={transcriptScroll} className={floatingCss.transcriptBody} data-floating-transcript-body
            onWheel={() => { revealCard.current = false; }} onPointerDown={() => { revealCard.current = false; }} onKeyDown={() => { revealCard.current = false; }}
            onScroll={(event) => { if (revealCard.current) return; const element = event.currentTarget; followTranscript.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24; }}>
            {renderTranscript?.() ?? null}
          </div>
        </div>
      : needsInput ? interaction ? <div data-floating-interaction>{interaction}</div> : needsInputLine
      : running
        ? <>
            {workingLine}
            {floatingStatus.tail && <div className={floatingCss.tail}>{floatingStatus.tail}</div>}
          </>
        : replyText !== null && reply
          ? reply.compact
            ? <button type="button" className={floatingCss.summary} onClick={() => setReply({ ...reply, compact: false })}>
                <span role="status" aria-live="polite">{t("Pi 已回复", "Pi replied")}</span><span>{t("查看", "View")}</span>
              </button>
            : <>
                <div className={floatingCss.replyHead}>
                  <span className={floatingCss.replyTitle} role="status" aria-live="polite">{t("Pi 已回复", "Pi replied")}</span>
                  <span className={floatingCss.replyActions}>
                    <button type="button" className={floatingCss.action} aria-label={t("复制回复", "Copy reply")} title={t("复制回复", "Copy reply")} onClick={() => { void navigator.clipboard?.writeText(replyText).catch(() => {}); }}>
                      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M3.5 10.5h-.2A1.3 1.3 0 0 1 2 9.2V3.3A1.3 1.3 0 0 1 3.3 2h5.9a1.3 1.3 0 0 1 1.3 1.3v.2" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
                    </button>
                    {openChat}
                    <button type="button" className={floatingCss.action} aria-label={t("关闭回复", "Dismiss reply")} title={t("关闭回复", "Dismiss reply")} onClick={() => setReply(null)}>
                      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
                    </button>
                  </span>
                </div>
                <div className={floatingCss.replyBody}><PiMarkdown text={replyText} streaming={false} /></div>
                <div className={floatingCss.replyFoot}><button type="button" className={floatingCss.textButton} onClick={() => openTranscript(true)}>{t("展开对话", "Show conversation")}</button></div>
              </>
          : null;
    const hasFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");
    return <FloatingComposer host={floating.host} bounds={floating.panel} docked={floating.docked} status={commandMenu === null && !mentionOpen ? status : null} iconState={iconState} iconLabel={iconLabel}
      labels={{ region: t("询问 Pi", "Ask Pi"), grip: t("移动输入框：方向键移动，Home 复位", "Move composer: arrow keys move, Home resets"), snapHint: t("拖动以移动，双击复位", "Drag to move, double-click to reset") }}
      focusInput={() => textarea.current?.focus()} revealSignal={revealId}
      onContentPointerDown={() => setReply(current => current && !current.compact ? { ...current, compact: true } : current)}>
      {api => {
        floatingApi.current = api;
        return <form ref={form} className={floatingCss.form} data-composer-card data-floating-form onSubmit={(event) => { event.preventDefault(); void submit(); }}
          onDragOver={(event) => { if (!hasFiles(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = canAttach ? "copy" : "none"; }}
          onDrop={(event) => { if (!hasFiles(event)) return; event.preventDefault(); addFiles([...event.dataTransfer.files]); }}>
          {menuView}
          {mentionMenuView}
          {fileInputView}
          {railView}
          {selectionRailView}
          <div ref={floatingLineRef} className={floatingCss.line} data-multiline={floatingMultiline || undefined}>
            <div ref={floatingEditorRef} className={floatingCss.editor}>{editorView}</div>
            <div ref={floatingControlsRef} className={floatingCss.controls}>
              <span className={floatingCss.model} data-floating-model>{modelControl}</span>
              <button className={floatingCss.action} type="button" aria-label={t("添加指令", "Add command")} title={t("添加指令", "Add command")} aria-haspopup="listbox" aria-expanded={commandMenu !== null} disabled={!canAttach} onMouseDown={(event) => event.preventDefault()} onClick={() => { setCommandMenu(commandMenu === null ? "button" : null); setActiveCommand(0); textarea.current?.focus(); }}><IconPlusOutline16 size={16} /></button>
              <span className={floatingCss.divider} aria-hidden="true" />
              <button className={floatingCss.action} type="button" data-active={transcriptOpen || undefined} aria-expanded={transcriptOpen}
                aria-label={transcriptOpen ? t("收起对话", "Hide conversation") : t("展开对话", "Show conversation")} title={transcriptOpen ? t("收起对话", "Hide conversation") : t("展开对话", "Show conversation")}
                onMouseDown={(event) => event.preventDefault()} onClick={() => openTranscript(!transcriptOpen)}>
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                  <path d="M2.8 4.4A1.6 1.6 0 0 1 4.4 2.8h7.2a1.6 1.6 0 0 1 1.6 1.6v5a1.6 1.6 0 0 1-1.6 1.6H7.2l-2.8 2.2V11h0a1.6 1.6 0 0 1-1.6-1.6z" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
                  <path d="M5.5 6h5M5.5 8.2h3.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
              </button>
              {api.canToggleDock && <button className={floatingCss.action} type="button" data-floating-dock-toggle data-active={api.docked || undefined} aria-pressed={api.docked}
                aria-label={api.docked ? t("切换为悬浮", "Float composer") : t("固定到底部", "Dock at bottom")}
                title={api.docked ? t("切换为悬浮输入框", "Switch back to floating composer") : t("固定到底部，为底部工具栏留出空间", "Dock at bottom to reserve space below plugin content")}
                onMouseDown={(event) => event.preventDefault()} onClick={api.toggleDock}>
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                  {api.docked
                    ? <><rect x="2.5" y="3" width="11" height="7" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.35" /><path d="M3 13h10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></>
                    : <><rect x="2.5" y="2.5" width="11" height="11" rx="1.8" fill="none" stroke="currentColor" strokeWidth="1.35" /><path d="M2.5 10.2h11" stroke="currentColor" strokeWidth="1.35" /><rect x="4.5" y="11.4" width="7" height="1.1" rx="0.55" fill="currentColor" /></>}
                </svg>
              </button>}
              <button className={floatingCss.action} type="button" aria-label={t("收起输入框", "Collapse composer")} title={t("收起输入框", "Collapse composer")} onMouseDown={(event) => event.preventDefault()} onClick={api.collapse}>
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                  <path d="M13 3 9.5 6.5M9.5 3.8v2.7h2.7M3 13l3.5-3.5M6.5 12.2V9.5H3.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <span className={floatingCss.send}>{sendControls}</span>
            </div>
          </div>
          {slashHint}
        </form>;
      }}
    </FloatingComposer>;
  }

  return (<>
    {hero && <div className={conversationCss.heroWorkspaceRow}>
      <PiProjectPicker key={draftKey} options={projectPicker} cwd={session?.cwd ?? ""} disabled={!canCommand} onChange={changeProject} />
    </div>}
    <div hidden={suspended} className={`${inputCss.root} ${hero ? inputCss.hero : ""} ${suspended ? inputCss.suspended : ""}`}>
      {dragActive && <DropOverlay disabled={!canAttach} labels={{ title: canAttach ? t("松开以上传文件", "Drop to upload files") : t("当前无法上传文件", "Files cannot be uploaded now"), desc: canAttach ? t("最多 20 个文件，每个不超过 20 MB", "Up to 20 files, 20 MB each") : undefined }} />}
      {composerNotice}
      <PiPromptQueue key={session?.sessionId} session={session} onUpdate={onUpdateQueuedPrompt} connected={ready} />
      <form ref={form} className={inputCss.card} data-composer-card onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {menuView}
        {mentionMenuView}
        {fileInputView}
        {railView}
        {selectionRailView}
        {editorView}
        <div className={inputCss.row}>
          <div className={inputCss.tools}>
            <button className={inputCss.add} type="button" aria-label={t("添加指令", "Add command")} title={t("添加指令", "Add command")} aria-haspopup="listbox" aria-expanded={commandMenu !== null} disabled={!canAttach} onMouseDown={(event) => event.preventDefault()} onClick={() => { setCommandMenu(commandMenu === null ? "button" : null); setActiveCommand(0); textarea.current?.focus(); }}><IconPlusOutline16 size={16} /></button>
            {renderPluginSlot("composer.controls")}
            {runningHint}
          </div>
          <div className={inputCss.trailing}>
            {modelControl}
            {sendControls}
          </div>
        </div>
        {slashHint}
      </form>
    </div>
  </>);
}

/** Condense the live turn for the floating composer: one activity label, the reply's tail, the last answer. */
function floatingSummary(session: SessionView | null, streaming: ViewMessage | null, pending: boolean, working: boolean, elapsedSeconds: number): FloatingStatus {
  const last = streaming?.blocks.at(-1);
  const label = pending && !streaming ? t("正在发送", "Sending")
    : last?.kind === "toolCall" ? t(`正在运行 ${last.toolName ?? "工具"}`, `Running ${last.toolName ?? "a tool"}`)
    : last?.kind === "thinking" ? t("正在思考", "Thinking")
    : last?.kind === "text" && last.text.trim() ? t("正在回复", "Writing a reply")
    : t("正在处理", "Working");
  const streamed = streaming?.blocks.filter(block => block.kind === "text").map(block => block.text).join("\n").trim() ?? "";
  const tail = streamed.length > 240 ? `…${streamed.slice(-240)}` : streamed;
  const queued = (session?.promptQueue?.steering.length ?? 0) + (session?.promptQueue?.followUp.length ?? 0) + (session?.queuedPrompts?.length ?? 0);
  let latestReply: FloatingStatus["latestReply"] = null;
  for (const message of [...(session?.messages ?? [])].reverse()) {
    if (message.role === "user") break;
    if (message.role !== "assistant") continue;
    const text = message.blocks.filter(block => block.kind === "text").map(block => block.text).join("\n\n").trim();
    if (text) { latestReply = { id: message.id, text }; break; }
  }
  return { working, label, elapsedSeconds, tail, queued, latestReply };
}

export function PiConversation({ floating = null, composerFill, composerSelectionAttach, leadingControl, rightbarControl, composerInteraction, heroStarters, projectPicker, session, fleet, streaming, connection, error, onDismissError, onSend, onRestoreSelectionRef, onLoadImage, onUpload, onDiscardAttachment, onStop, onResume, onCompact, onGetTree, onNavigateTree, onAbortTreeSummary, onSetEntryLabel, onNewSession, commands, models, modelsStatus, onConfigureModels, onSetModel, onSetThinkingLevel, onUpdateQueuedPrompt, renderPluginSlot, renderToolView, renderCallAction, plugins, onPluginAction, onWorkbenchCommand }: Props) {
  const locale = useLocale();
  const [activeTab, setActiveTab] = useState<"chat" | "trajectory">("chat");
  const [inspectCallId, setInspectCallId] = useState<string | null>(null);
  const [modelSwitchSignal, setModelSwitchSignal] = useState(0);
  const [treeOpen, setTreeOpen] = useState(false);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState("");
  const [treeData, setTreeData] = useState<SessionTreeView | null>(null);
  const [treeInitialId, setTreeInitialId] = useState<string | null>(null);
  const [summarizing, setSummarizing] = useState<{ targetId: string; canAbort: boolean } | null>(null);
  const [refillNotice, setRefillNotice] = useState(false);
  const [externalDraft, setExternalDraft] = useState<{ id: number; sessionId: string; text: string } | null>(null);
  const externalDraftSeq = useRef(0);
  const treeAbort = useRef<AbortController | null>(null);
  const [optimistic, setOptimistic] = useState<{ id: string; sessionId: string; text: string; wire: string; selectionRefIds: string[]; files: File[]; knownIds: Set<string>; accepted: boolean; timestamp: string } | null>(null);
  const confirmed = isOptimisticConfirmed(optimistic, session, streaming);
  useEffect(() => {
    if (optimistic && (confirmed || (session && session.sessionId !== optimistic.sessionId))) setOptimistic(null);
  }, [optimistic, confirmed, session?.sessionId]);
  const pending = useMemo(() => (optimistic && !confirmed && session?.sessionId === optimistic.sessionId ? {
    id: optimistic.id, role: "user" as const, timestamp: optimistic.timestamp,
    blocks: [{ kind: "text" as const, text: optimistic.wire }, ...optimistic.files.filter((file) => /\.(?:png|jpe?g|webp|gif)$/iu.test(file.name) || /^image\/(?:png|jpeg|webp|gif)$/.test(file.type)).map(() => ({ kind: "image" as const, text: "" }))],
    localFiles: optimistic.files,
  } : null), [optimistic, confirmed, session?.sessionId]);
  const activity = conversationActivity(session, streaming, connection, pending !== null);
  const activityDetail = useMemo(() => conversationActivityDetail(session, streaming, pending !== null, locale), [session, streaming, pending, locale]);
  const working = conversationIsWorking(session, streaming, connection, pending !== null);
  const elapsedSeconds = useActivityElapsed(working, session?.sessionId, session?.activityId);
  const sending = pending !== null;
  const floatingStatus = useMemo(() => floatingSummary(session, streaming, sending, working, elapsedSeconds), [session, streaming, sending, working, elapsedSeconds]);
  const viewTools = useMemo(() => plugins.flatMap(plugin => plugin.definition.workbench?.toolViews?.flatMap(view => view.tools) ?? []), [plugins]);
  const artifactTools = useMemo(() => plugins.flatMap((plugin) => plugin.definition.artifactTools ?? []), [plugins]);
  const hasTurnTailSlot = useMemo(() => plugins.some((plugin) => plugin.definition.slots?.some((slot) => slot.slot === "turn.tail")), [plugins]);
  const inspect = useCallback((id: string) => { setInspectCallId(id); setActiveTab("trajectory"); }, []);
  const incomingMessages = useMemo(
    () => [...(session?.messages ?? []), ...(pending ? [pending] : []), ...(streaming ? [streaming] : [])],
    [session?.messages, pending, streaming],
  );
  const transcript = useHostedTranscript(session?.sessionId, incomingMessages, viewTools, streaming !== null);
  const empty = session === null || (transcript.messages.length === 0 && activity === null);
  const dismissError = useRef(onDismissError);
  dismissError.current = onDismissError;
  // Hand each failure to the app-wide toast stack, then clear it so a repeat raises a fresh toast.
  useEffect(() => {
    if (!error) return;
    const parsed = parseModelError(error);
    showToast({ key: "conversation-error", message: parsed.message, detail: parsed.raw !== parsed.message ? parsed.raw : undefined, detailLabel: t("诊断信息", "Diagnostics") });
    dismissError.current();
  }, [error]);
  const retryCleanup = useRef(transcript.retry);
  retryCleanup.current = transcript.retry;
  useEffect(() => {
    if (transcript.error) showToast({ key: "transcript-cleanup", message: transcript.error, action: { label: t("重试视图清理", "Retry view cleanup"), onClick: () => retryCleanup.current() } });
    else dismissToast("transcript-cleanup");
  }, [transcript.error]);
  const sendWithEcho: ComposerSend = async (text, attachments, files, delivery, context, selectionRefs) => {
    if (!session) return;
    setRefillNotice(false);
    // Slash submissions may be consumed by an extension without creating a user
    // message. Wait for the real transcript, and leave command arguments untouched.
    if (text.trimStart().startsWith("/")) { await onSend(text, attachments, delivery); return; }
    // The tab reference rides after the user's text; the transcript hides it again.
    const wireText = withWorkspaceContext(text, context);
    const refs = selectionRefs?.length ? selectionRefs : undefined;
    // Queued prompts stay out of the transcript until Pi actually consumes them.
    if (delivery) { await onSend(wireText, attachments, delivery, refs); return; }
    const id = `pending-${randomUUID()}`;
    const optimisticWire = refs ? withSelectionReferences(wireText, refs) : wireText;
    setOptimistic({ id, sessionId: session.sessionId, text, wire: optimisticWire, selectionRefIds: refs ? refs.map(item => item.id) : [], files, knownIds: new Set(session.messages.map((message) => message.id)), accepted: false, timestamp: new Date().toISOString() });
    try {
      await onSend(wireText, attachments, undefined, refs);
      setOptimistic((current) => current?.id === id ? { ...current, accepted: true } : current);
    }
    catch (cause) { setOptimistic((current) => current?.id === id ? null : current); throw cause; }
  };
  const root = useRef<HTMLDivElement>(null);
  const liveMessages = transcript.messages;
  const results = useMemo(() => toolResults(liveMessages), [liveMessages]);
  const turns = useMemo(() => conversationTurns(liveMessages), [liveMessages]);
  const { processChoices, setProcessOpen } = useTurnProcessChoices(session?.sessionId);
  const [visibleTurnCount, setVisibleTurnCount] = useState(INITIAL_VISIBLE_TURNS);
  const pendingScrollRestore = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const lastScrollTop = useRef(0);
  const lastAutoExpandAt = useRef(0);
  useEffect(() => {
    pendingScrollRestore.current = null;
    lastScrollTop.current = 0;
    lastAutoExpandAt.current = 0;
    setVisibleTurnCount(INITIAL_VISIBLE_TURNS);
  }, [session?.sessionId]);
  const hiddenTurnCount = Math.max(0, turns.length - visibleTurnCount);
  const visibleTurns = useMemo(() => hiddenTurnCount > 0 ? turns.slice(hiddenTurnCount) : turns, [turns, hiddenTurnCount]);
  const lastLiveMessage = liveMessages.at(-1);
  const lastLiveTextLength = lastLiveMessage?.blocks.reduce((sum, block) => sum + block.text.length, 0) ?? 0;
  const scrollContentKey = `${liveMessages.length}:${lastLiveMessage?.id ?? ""}:${lastLiveTextLength}:${activity ?? ""}`;
  const { scroll, content, composer, onScroll, onWheel, showLatest, returnToLatest } = useConversationScroll(session?.sessionId, !empty && activeTab === "chat", pending?.id, scrollContentKey);
  const loadEarlierTurns = useCallback(() => {
    const element = scroll.current;
    if (element) pendingScrollRestore.current = { scrollHeight: element.scrollHeight, scrollTop: element.scrollTop };
    lastAutoExpandAt.current = Date.now();
    setVisibleTurnCount((count) => count + TURN_WINDOW_STEP);
  }, [scroll]);
  useLayoutEffect(() => {
    const snapshot = pendingScrollRestore.current;
    const element = scroll.current;
    if (!snapshot || !element) return;
    pendingScrollRestore.current = null;
    const delta = element.scrollHeight - snapshot.scrollHeight;
    if (delta > 0) {
      element.scrollTop = snapshot.scrollTop + delta;
      lastScrollTop.current = element.scrollTop;
    }
  }, [visibleTurnCount, scroll]);
  const handleScroll = useCallback(() => {
    onScroll();
    const element = scroll.current;
    if (!element) return;
    const top = element.scrollTop;
    const scrollingUp = top < lastScrollTop.current;
    lastScrollTop.current = top;
    if (hiddenTurnCount > 0 && scrollingUp && top < 120 && !pendingScrollRestore.current && Date.now() - lastAutoExpandAt.current > 200) {
      loadEarlierTurns();
    }
  }, [onScroll, scroll, hiddenTurnCount, loadEarlierTurns]);
  const [columnWidth, setColumnWidth] = useState(0);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = () => setColumnWidth(element.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // The floating composer's unfolded conversation renders the same turns as the chat, tool cards
  // included: a plugin's "apply this change" lives in its card, so hiding it would strand the edit.
  // Hosted tool views support several mounts of one call. Recent turns keep it light.
  const renderFloatingTranscript = () => {
    const recent = turns.slice(-20);
    if (recent.length === 0 && !activity) return <p className="pi-floating-transcript-empty">{t("还没有对话。", "No messages yet.")}</p>;
    return <div className="pi-floating-transcript">
      {recent.map((turn) => <PiTurn turn={turn} key={`${session?.sessionId}:${toolViewTurnKey(turn, viewTools)}`} processOpenOverride={processChoices?.get(turn.id)} setProcessOpen={setProcessOpen} results={results} model={session?.model ?? null} loadImage={onLoadImage} cwd={session?.cwd} renderPluginSlot={renderPluginSlot} renderToolView={renderToolView} viewTools={viewTools} artifactTools={artifactTools} hasTurnTailSlot={hasTurnTailSlot} running={turn === turns.at(-1) && !session?.idle || turn.messages.some((message) => message.id === "stream")} superseded={turn !== turns.at(-1)} onInspect={inspect} onRestoreSelectionRef={turnRestoreSelectionRef} onRetryTurn={retryTurn} onBranchTurn={turnBranch} onSwitchModel={switchModel} canRetryTurn={canRetryTurn} canBranchTurn={canBranchTurn} />)}
      {activity && <AgentActivity state={activity} elapsedSeconds={elapsedSeconds} detail={activityDetail} />}
    </div>;
  };
  // A finished turn whose tool card still awaits the user (a proposal to apply) opens to that card;
  // an edit already applied in place (on the canvas) leaves the canvas uncovered.
  const latestTurnHasCard = toolViewCalls(turns.at(-1)?.messages ?? [], viewTools)
    .some(({ call }) => cardAwaitsUser(call.toolCallId ? results.get(call.toolCallId) : undefined));
  const heroText = (key: string) => ({
    "hero.headline": t("有什么可以帮你？", "How can I help?"),
    "hero.preview": "Pi",
  })[key] ?? key;

  useEffect(() => {
    treeAbort.current?.abort();
    setTreeOpen(false);
    setTreeData(null);
    setTreeError("");
    setTreeInitialId(null);
    setSummarizing(null);
    setRefillNotice(false);
  }, [session?.sessionId]);

  const openTree = useCallback((initialId?: string | null) => {
    if (!onGetTree || !session || connection !== "connected" || summarizing) return;
    treeAbort.current?.abort();
    const controller = new AbortController();
    treeAbort.current = controller;
    setTreeInitialId(initialId ?? null);
    setTreeOpen(true);
    setTreeLoading(true);
    setTreeError("");
    void onGetTree(controller.signal).then((view) => {
      if (controller.signal.aborted) return;
      setTreeData(view);
      setTreeLoading(false);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setTreeLoading(false);
      setTreeError(cause instanceof Error ? cause.message : t("无法读取会话树", "Could not load session tree"));
    });
  }, [onGetTree, session, connection, summarizing]);

  const canRetryTurn = Boolean(session && connection === "connected" && session.idle && !session.interactions?.length && modelsStatus === "ready" && models.some((model) => `${model.provider}/${model.id}` === session.model));
  const canBranchTurn = Boolean(onGetTree && session && connection === "connected" && summarizing === null);
  const canRetryTurnRef = useRef(canRetryTurn);
  canRetryTurnRef.current = canRetryTurn;
  const sendWithEchoRef = useRef(sendWithEcho);
  sendWithEchoRef.current = sendWithEcho;
  const retryTurn = useCallback((promptText: string) => {
    if (!canRetryTurnRef.current || !promptText.trim()) return;
    void sendWithEchoRef.current(promptText, [], []).catch(() => {});
  }, []);
  const openTreeRef = useRef(openTree);
  openTreeRef.current = openTree;
  const branchTurn = useCallback((entryId: string) => {
    openTreeRef.current(entryId);
  }, []);
  const turnBranch = onGetTree ? branchTurn : undefined;
  const requestModelSwitch = useCallback(() => {
    if (models.length === 0) { onConfigureModels(); return; }
    setModelSwitchSignal((value) => value + 1);
  }, [models.length, onConfigureModels]);
  const requestModelSwitchRef = useRef(requestModelSwitch);
  requestModelSwitchRef.current = requestModelSwitch;
  const switchModel = useCallback(() => {
    requestModelSwitchRef.current();
  }, []);
  const restoreSelectionRefCurrent = useRef(onRestoreSelectionRef);
  restoreSelectionRefCurrent.current = onRestoreSelectionRef;
  const stableRestoreSelectionRef = useCallback(
    (ref: SelectionReference) => restoreSelectionRefCurrent.current!(ref),
    [],
  );
  const turnRestoreSelectionRef = onRestoreSelectionRef ? stableRestoreSelectionRef : undefined;

  const handleSetEntryLabel = useCallback(async (entryId: string, label: string | undefined) => {
    if (!onSetEntryLabel) return;
    const updated = await onSetEntryLabel(entryId, label);
    setTreeData(updated);
  }, [onSetEntryLabel]);

  const handleAbortSummary = useCallback(() => {
    if (!summarizing?.canAbort || !onAbortTreeSummary) return;
    void onAbortTreeSummary().catch(() => {});
  }, [summarizing, onAbortTreeSummary]);

  useEffect(() => {
    if (!summarizing?.canAbort || treeOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleAbortSummary();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [summarizing, treeOpen, handleAbortSummary]);

  const handleNavigateTree = useCallback((request: SessionTreeNavigateRequest) => {
    if (!onNavigateTree || !session) return;
    const activeSessionId = session.sessionId;
    const canAbort = treeData?.canAbortSummary === true;
    setTreeOpen(false);
    if (request.summarize) setSummarizing({ targetId: request.targetId, canAbort });
    void onNavigateTree(request).then((result) => {
      setSummarizing(null);
      if (result.aborted) {
        showToast({ key: "tree-nav", message: t("已取消分支摘要", "Branch summarization cancelled") });
        openTree(request.targetId);
        return;
      }
      if (result.cancelled) {
        showToast({ key: "tree-nav", message: t("已取消分支切换", "Navigation cancelled") });
        return;
      }
      setActiveTab("chat");
      if (result.editorText) {
        externalDraftSeq.current += 1;
        setExternalDraft({ id: externalDraftSeq.current, sessionId: activeSessionId, text: result.editorText });
        setRefillNotice(true);
      } else {
        setRefillNotice(false);
      }
      showToast({
        key: "tree-nav",
        message: result.summaryEntryId
          ? t("已生成分支摘要并切换到目标节点", "Summarized branch and navigated to target")
          : t("已切换到所选节点", "Navigated to selected point"),
      });
    }).catch((cause) => {
      setSummarizing(null);
      showToast({
        key: "tree-nav",
        message: cause instanceof Error ? cause.message : t("切换分支失败", "Branch navigation failed"),
      });
    });
  }, [onNavigateTree, session, treeData?.canAbortSummary, openTree]);

  const composerNotice = summarizing ? (
    <div className={`${inputCss.notice} pi-tree-notice`} role="status" aria-live="polite">
      <span className="pi-tree-notice-lead">
        <span className={inputCss.pending} aria-hidden="true" />
        <span className="pi-tree-notice-text">{t("正在总结被离开的分支…", "Summarizing abandoned branch…")}</span>
      </span>
      {summarizing.canAbort && (
        <button type="button" className="pi-tree-notice-action" onClick={handleAbortSummary}>
          {t("取消 (Esc)", "Cancel (Esc)")}
        </button>
      )}
    </div>
  ) : refillNotice ? (
    <div className={`${inputCss.notice} pi-tree-notice`} role="status">
      <span className="pi-tree-notice-text">
        {t("已回溯到该消息之前并回填原文，修改发送将创建新分支（原分支完整保留）。", "Rewound before this message and restored its text. Sending creates a new branch while preserving the original.")}
      </span>
      <button type="button" className="pi-tree-notice-action" onClick={() => setRefillNotice(false)}>
        {t("关闭", "Dismiss")}
      </button>
    </div>
  ) : null;

  return (
    <div ref={root} className={conversationCss.root} data-phase={empty ? "hero" : "active"} style={{ "--piw-conversation-column-width": `${columnWidth}px` } as React.CSSProperties}>
      <header className={conversationCss.header}>
        <div className={conversationCss.titleRow}>
          <div className={conversationCss.titleCluster}>
            {leadingControl}
            {session && !empty && (
              <>
                <div className={conversationCss.crumbs}>
                  {session.cwd && (
                    <span className={conversationCss.crumbSeg} data-header-workspace="">
                      <span className={conversationCss.crumbWorkspace} title={session.cwd}>
                        <IconFolderOpen16 size={13} className={conversationCss.crumbWorkspaceIcon} />
                        <span className={conversationCss.crumbWorkspaceLabel}>{workspaceLabel(session.cwd)}</span>
                      </span>
                      <span className={conversationCss.crumbSep} aria-hidden="true">/</span>
                    </span>
                  )}
                  <span className={`${conversationCss.crumb} ${conversationCss.crumbCurrent}`} title={session.name || t("新会话", "New chat")}>{session.name || t("新会话", "New chat")}</span>
                </div>
                <div className={conversationCss.tabs} role="tablist" aria-label={t("会话视图", "Session views")}>
                  <button className={`${conversationCss.tab} ${activeTab === "chat" ? conversationCss.tabActive : ""}`} role="tab" aria-selected={activeTab === "chat"} type="button" onClick={() => setActiveTab("chat")}>{t("对话", "Chat")}</button>
                  <button className={`${conversationCss.tab} ${activeTab === "trajectory" ? conversationCss.tabActive : ""}`} role="tab" aria-selected={activeTab === "trajectory"} type="button" onClick={() => setActiveTab("trajectory")}>{t("轨迹", "Trajectory")}</button>
                </div>
              </>
            )}
          </div>
          <div className={conversationCss.headerActions}>
            {session && !empty && onGetTree && (
              <button
                type="button"
                className="pi-tree-trigger"
                disabled={connection !== "connected" || summarizing !== null}
                aria-label={t("打开会话树 (/tree)", "Open session tree (/tree)")}
                title={t("浏览与切换对话分支 (/tree)", "Browse and switch conversation branches (/tree)")}
                onClick={() => openTree()}
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
                  <circle cx="4.5" cy="3.5" r="1.5" stroke="currentColor" strokeWidth="1.35" />
                  <circle cx="4.5" cy="12.5" r="1.5" stroke="currentColor" strokeWidth="1.35" />
                  <circle cx="11.5" cy="6.5" r="1.5" stroke="currentColor" strokeWidth="1.35" />
                  <path d="M4.5 5v6M4.5 8.5c0-1.4 1.3-2 5.5-2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                </svg>
                <span>{t("分支", "Branches")}</span>
              </button>
            )}
            {rightbarControl}
            {session && !empty && (
              <>
                <StateDot state={connection === "connected" ? session.idle ? "done" : "ongoing" : "error"} />
                <span className="pi-header-state">{connection === "connected" ? session.idle ? t("已连接", "Connected") : t("运行中", "Running") : t("已断开", "Disconnected")}</span>
              </>
            )}
          </div>
        </div>
      </header>
      <div className={conversationCss.body}>
        <div ref={scroll} className={conversationCss.scrollBody} data-conversation-scroll="" onScroll={handleScroll} onWheel={onWheel}>
          {!empty && <div ref={content} className={conversationCss.viewArea}>{activeTab === "chat" ? <div className={chatCss.root}><div className={chatCss.scroll}><div className={chatCss.column}>
            <>
              {hiddenTurnCount > 0 && <div className="pi-earlier-turns">
                <button type="button" className="pi-earlier-turns-btn" onClick={loadEarlierTurns}>
                  {t(`显示更早的 ${Math.min(TURN_WINDOW_STEP, hiddenTurnCount)} 轮对话（共剩余 ${hiddenTurnCount} 轮）`, `Show ${Math.min(TURN_WINDOW_STEP, hiddenTurnCount)} earlier turns (${hiddenTurnCount} remaining)`)}
                </button>
              </div>}
              {visibleTurns.map((turn) => <PiTurn turn={turn} key={`${session?.sessionId}:${toolViewTurnKey(turn, viewTools)}`} processOpenOverride={processChoices?.get(turn.id)} setProcessOpen={setProcessOpen} results={results} model={session?.model ?? null} loadImage={onLoadImage} cwd={session?.cwd} renderPluginSlot={renderPluginSlot} renderToolView={renderToolView} viewTools={viewTools} artifactTools={artifactTools} hasTurnTailSlot={hasTurnTailSlot} running={turn === turns.at(-1) && !session?.idle || turn.messages.some((message) => message.id === "stream")} superseded={turn !== turns.at(-1)} onInspect={inspect} onRestoreSelectionRef={turnRestoreSelectionRef} onRetryTurn={retryTurn} onBranchTurn={turnBranch} onSwitchModel={switchModel} canRetryTurn={canRetryTurn} canBranchTurn={canBranchTurn} />)}
              {activity && <AgentActivity state={activity} elapsedSeconds={elapsedSeconds} detail={activityDetail} />}
            </>
          </div></div></div> : <PiTrajectory messages={liveMessages} inspectCallId={inspectCallId} renderCallAction={renderCallAction} />}</div>}
          <div ref={composer} className={conversationCss.composerSeat} data-composer-seat="">
            <div className={`${conversationCss.composerStack} ${empty ? conversationCss.composerHero : ""}`}>
              {empty && <HeroShell t={heroText} renderSlot={(_key: string, _props: unknown, options?: { fallback?: React.ReactNode }) => options?.fallback ?? null} />}
              {!floating && composerInteraction}
              <PiInputBar composerFill={composerFill} composerSelectionAttach={composerSelectionAttach} projectPicker={projectPicker} interaction={floating ? composerInteraction : undefined} composerNotice={composerNotice} externalDraft={externalDraft} externalModelOpenSignal={modelSwitchSignal} onOpenTree={() => openTree()} floating={floating} floatingStatus={floatingStatus} renderTranscript={renderFloatingTranscript} latestTurnHasCard={latestTurnHasCard} suspended={composerInteraction !== undefined && composerInteraction !== null} hero={empty} session={session} fleet={fleet} connection={connection} onSend={sendWithEcho} onUpdateQueuedPrompt={onUpdateQueuedPrompt} onUpload={onUpload} onDiscardAttachment={onDiscardAttachment} onStop={onStop} onResume={onResume} onCompact={onCompact} onNewSession={onNewSession} commands={commands} models={models} modelsStatus={modelsStatus} onConfigureModels={onConfigureModels} onSetModel={onSetModel} onSetThinkingLevel={onSetThinkingLevel} renderPluginSlot={renderPluginSlot} plugins={plugins} onPluginAction={onPluginAction} onWorkbenchCommand={onWorkbenchCommand} />
              {empty && !floating && heroStarters}
            </div>
          </div>
          {showLatest && <div className={chatCss.toBottomSlot}>
            <button className={chatCss.toBottom} type="button" aria-label={t("回到最新", "Back to latest")} title={t("回到最新并继续跟随", "Back to latest and resume following")} onClick={returnToLatest}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 2v12m-5-5 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          </div>}
        </div>
      </div>
      <PiSessionTree
        open={treeOpen}
        loading={treeLoading}
        error={treeError}
        tree={treeData}
        initialSelectedId={treeInitialId}
        onClose={() => { treeAbort.current?.abort(); setTreeOpen(false); }}
        onNavigate={handleNavigateTree}
        onSetLabel={handleSetEntryLabel}
        renderMarkdown={(text) => <PiMarkdown text={text} />}
      />
    </div>
  );
}
