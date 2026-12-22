import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ModelOption, SideChatMode, SideChatView, ViewMessage } from "../../bridge/pi-bridge.ts";
import { IconStopFillRegular } from "#ui/shared/primitives/icons/index.tsx";
import { ReasoningRow } from "../message/ReasoningRow.tsx";
import { ToolRow } from "../message/ProcessRow.tsx";
import { PiModelSelect } from "../composer/PiModelSelect.tsx";
import inputCss from "../composer/InputBar.module.css";
import messageCss from "../message/MessageItem.module.css";
import { localize as t } from "#ui/locale/preference.ts";
import css from "./SideChatPanel.module.css";

export interface SideChatController {
  chats: Record<string, SideChatView>;
  streams: Record<string, ViewMessage | null>;
  models: ModelOption[];
  focusSignal: number;
  open(sideChatId: string, options?: { mode?: SideChatMode; includeParentContext?: boolean }): Promise<SideChatView>;
  send(sideChatId: string, text: string, options?: { mode?: SideChatMode; includeParentContext?: boolean }): Promise<SideChatView>;
  abort(sideChatId: string): Promise<void>;
  reset(sideChatId: string, options?: { mode?: SideChatMode; includeParentContext?: boolean }): Promise<SideChatView>;
  configure(sideChatId: string, update: { mode?: SideChatMode; provider?: string; modelId?: string; thinkingLevel?: string }): Promise<SideChatView>;
  close(sideChatId: string): Promise<void>;
}

interface SideChatPanelProps {
  sideChatId: string;
  parentSessionId: string;
  cwd: string;
  visible: boolean;
  controller: SideChatController;
  renderMarkdown: (text: string) => ReactNode;
  fillComposer?: (text: string) => void;
  onNew?: () => void;
  resource: <T>(create: () => T, dispose?: (value: T) => void, activate?: (value: T, active: boolean) => void) => T;
}

function messagePlainText(message: ViewMessage): string {
  return message.blocks
    .filter((block) => block.kind === "text")
    .map((block) => block.text)
    .join("\n\n")
    .trim();
}

export function SideChatPanel({
  sideChatId,
  parentSessionId,
  cwd,
  visible,
  controller,
  renderMarkdown,
  fillComposer,
  onNew,
  resource,
}: SideChatPanelProps) {
  const closeRef = useRef(controller.close);
  closeRef.current = controller.close;
  // Tie backend in-memory side chat teardown to workbench tab disposal.
  resource(
    () => ({ sideChatId }),
    (entry) => { void closeRef.current(entry.sideChatId).catch(() => {}); },
  );

  const chat = controller.chats[sideChatId];
  const streaming = controller.streams[sideChatId] ?? null;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const followScroll = useRef(true);

  const running = Boolean(chat && !chat.idle);
  const mode: SideChatMode = chat?.mode ?? "chat";
  const includeParentContext = chat?.includeParentContext ?? true;
  const parentMessageCount = chat?.parentMessageCount ?? 0;

  useEffect(() => {
    if (!chat) {
      void controller.open(sideChatId).catch((cause) => {
        setLocalError(cause instanceof Error ? cause.message : t("无法初始化侧边对话", "Could not initialize side chat"));
      });
    }
  }, [sideChatId, parentSessionId, Boolean(chat)]);

  useEffect(() => {
    if (visible) {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [visible, controller.focusSignal]);

  // Auto-resize textarea cleanly with content.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draft]);

  const messages = chat?.messages ?? [];
  const toolResultMap = useMemo(() => {
    const map = new Map<string, ViewMessage>();
    for (const msg of messages) {
      if (msg.role === "tool" && msg.toolCallId) map.set(msg.toolCallId, msg);
    }
    return map;
  }, [messages]);

  const displayMessages = useMemo(() => {
    const list = messages.filter((msg) => !(msg.role === "tool" && msg.toolCallId && toolResultMap.has(msg.toolCallId)));
    return streaming ? [...list, streaming] : list;
  }, [messages, streaming, toolResultMap]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !followScroll.current) return;
    el.scrollTop = el.scrollHeight;
  }, [displayMessages.length, streaming]);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || running || busy) return;
    setDraft("");
    setLocalError("");
    setBusy(true);
    followScroll.current = true;
    try {
      await controller.send(sideChatId, text, { mode, includeParentContext });
    } catch (cause) {
      setDraft(text);
      setLocalError(cause instanceof Error ? cause.message : t("发送失败", "Send failed"));
    } finally {
      setBusy(false);
    }
  };

  const handleAbort = async () => {
    try { await controller.abort(sideChatId); }
    catch (cause) { setLocalError(cause instanceof Error ? cause.message : t("停止失败", "Could not stop")); }
  };

  const handleModeChange = async (nextMode: SideChatMode) => {
    if (nextMode === mode || running || busy) return;
    setLocalError("");
    setBusy(true);
    try { await controller.configure(sideChatId, { mode: nextMode }); }
    catch (cause) { setLocalError(cause instanceof Error ? cause.message : t("切换模式失败", "Could not change mode")); }
    finally { setBusy(false); }
  };

  const handleReset = async (nextIncludeContext = includeParentContext) => {
    if (running || busy) return;
    setLocalError("");
    setBusy(true);
    try { await controller.reset(sideChatId, { mode, includeParentContext: nextIncludeContext }); }
    catch (cause) { setLocalError(cause instanceof Error ? cause.message : t("重置失败", "Could not reset side chat")); }
    finally { setBusy(false); }
  };

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1500);
    }).catch(() => {});
  };

  const activeError = localError || chat?.error || "";

  return (
    <div className={css.root} data-side-chat={sideChatId}>
      <div className={css.toolbar}>
        <div className={css.toolbarGroup}>
          <button
            type="button"
            className={css.contextChip}
            data-active={includeParentContext}
            disabled={running || busy}
            title={includeParentContext
              ? t("当前已附带主会话只读上下文快照，点击切换为独立空白对话", "Using read-only snapshot of main chat; click to start without parent context")
              : t("当前为独立空白对话，点击附带主会话上下文快照", "Independent blank side chat; click to attach main chat snapshot")}
            onClick={() => { void handleReset(!includeParentContext); }}
          >
            <span className={css.contextDot} aria-hidden="true" />
            <span>
              {includeParentContext
                ? parentMessageCount > 0
                  ? t(`主线上下文 · ${parentMessageCount}`, `Main context · ${parentMessageCount}`)
                  : t("附带主线上下文", "Main context")
                : t("独立对话", "Standalone")}
            </span>
          </button>
          {includeParentContext && (
            <button
              type="button"
              className={css.iconButton}
              disabled={running || busy}
              aria-label={t("刷新主线上下文快照", "Refresh main chat snapshot")}
              title={t("刷新主线上下文快照（重新抓取当前主对话并清空侧边记录）", "Refresh snapshot from current main chat and clear side messages")}
              onClick={() => { void handleReset(true); }}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                <path d="M13 8a5 5 0 1 1-1.35-3.42M13 3.2v2.4h-2.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </div>

        <div className={css.toolbarGroup}>
          <div className={css.modeSegment} role="group" aria-label={t("侧边工具权限", "Side chat tool policy")}>
            <button
              type="button"
              className={css.modeButton}
              data-active={mode === "chat"}
              disabled={running || busy}
              title={t("纯问答模式：不调用工具，响应最快、零副作用", "Pure Q&A: no tools, fastest response, zero side effects")}
              onClick={() => { void handleModeChange("chat"); }}
            >
              {t("仅问答", "Q&A")}
            </button>
            <button
              type="button"
              className={css.modeButton}
              data-active={mode === "readonly"}
              disabled={running || busy || !cwd}
              title={cwd
                ? t("只读代码模式：允许 read/grep/find/ls 查阅工作区，禁止写文件", "Read-only tools (read/grep/find/ls); safe to run alongside main chat")
                : t("选择工作区后可用只读代码模式", "Select a workspace to use read-only code inspection")}
              onClick={() => { void handleModeChange("readonly"); }}
            >
              {t("只读代码", "Read-only")}
            </button>
          </div>
          <button
            type="button"
            className={css.iconButton}
            disabled={running || busy || messages.length === 0}
            aria-label={t("清空侧边对话", "Clear side chat")}
            title={t("清空侧边对话", "Clear side chat")}
            onClick={() => { void handleReset(includeParentContext); }}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
              <path d="M3 4.5h10M6 4.5V3.3c0-.44.36-.8.8-.8h2.4c.44 0 .8.36.8.8v1.2M5 4.5l.5 8.2c.03.45.4.8.85.8h3.3c.45 0 .82-.35.85-.8L11 4.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          {onNew && (
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("新建侧边对话", "New side chat")}
              title={t("新建独立侧边对话标签页", "Open a new side chat tab")}
              onClick={onNew}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                <path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          )}
        </div>
      </div>

      <div
        ref={scrollRef}
        className={css.scroll}
        onScroll={(event) => {
          const el = event.currentTarget;
          followScroll.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
        }}
      >
        {displayMessages.length === 0 ? (
          <div className={css.empty}>
            <div className={css.emptyHeading}>
              <h3 className={css.emptyTitle}>{t("侧边对话", "Side conversation")}</h3>
              <span className={css.emptyBadge}>/btw</span>
            </div>
            <p className={css.emptyDesc}>
              {t(
                "在主输入框输入 /btw 加问题，发送时会自动在这里展开回答，不打断也不污染主会话。",
                "Type /btw with a question in the main composer; sending opens the answer here without interrupting or polluting the main chat.",
              )}
            </p>
            <div className={css.emptyMeta}>
              {includeParentContext && parentMessageCount > 0
                ? t(`已读取主会话 ${parentMessageCount} 条历史作为只读背景`, `Loaded ${parentMessageCount} main-chat messages as read-only context`)
                : t("支持多轮追问，也可随时将结论填入主输入框", "Supports multi-turn follow-ups and sending conclusions back to the main composer")}
            </div>
          </div>
        ) : (
          displayMessages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className={messageCss.userRow} data-side-message="user">
                  <div className={messageCss.userStack}>
                    <div className={messageCss.bubble}>{messagePlainText(msg)}</div>
                  </div>
                </div>
              );
            }
            const isStreamingMsg = msg.id === "stream";
            const plain = messagePlainText(msg);
            return (
              <div key={msg.id} className={css.assistantRow} data-side-message={msg.role}>
                <div className={css.assistantBody}>
                  {msg.blocks.map((block, index) => {
                    if (block.kind === "thinking") return <ReasoningRow key={index} text={block.text} running={isStreamingMsg} />;
                    if (block.kind === "toolCall") {
                      return (
                        <ToolRow
                          key={block.toolCallId || index}
                          block={block}
                          result={block.toolCallId ? toolResultMap.get(block.toolCallId) : undefined}
                          running={isStreamingMsg || (running && Boolean(block.toolCallId && !toolResultMap.has(block.toolCallId)))}
                          cwd={cwd}
                        />
                      );
                    }
                    if (block.kind === "text") return <div key={index}>{renderMarkdown(block.text)}</div>;
                    return null;
                  })}
                </div>
                {!isStreamingMsg && plain && (
                  <div className={css.messageActions}>
                    <button
                      type="button"
                      className={css.actionPill}
                      onClick={() => handleCopy(msg.id, plain)}
                    >
                      {copiedId === msg.id ? t("已复制", "Copied") : t("复制", "Copy")}
                    </button>
                    {fillComposer && (
                      <button
                        type="button"
                        className={css.actionPill}
                        title={t("把这段回复填入主对话输入框", "Insert this reply into the main composer")}
                        onClick={() => fillComposer(plain)}
                      >
                        {t("填入主输入框", "Send to main")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {activeError && (
        <div className={css.errorBanner} role="alert">
          <span>{activeError}</span>
          {localError && (
            <button type="button" className={css.errorDismiss} aria-label={t("关闭错误", "Dismiss")} onClick={() => setLocalError("")}>×</button>
          )}
        </div>
      )}

      <div className={css.composerWrap}>
        <form
          className={`${inputCss.card} ${css.composerCard}`}
          onSubmit={(event) => { event.preventDefault(); void handleSend(); }}
        >
          <textarea
            ref={textareaRef}
            className={css.textarea}
            rows={1}
            value={draft}
            disabled={busy}
            placeholder={t("顺便问一句…", "Ask a side question…")}
            aria-label={t("侧边对话输入框", "Side chat input")}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void handleSend();
              }
            }}
          />
          <div className={inputCss.row}>
            <div className={inputCss.tools}>
              {running && (
                <span className={css.workingLine} role="status" aria-live="polite">
                  <span className={css.pulse} aria-hidden="true" />
                  <span>{t("正在回复…", "Replying…")}</span>
                </span>
              )}
            </div>
            <div className={inputCss.trailing}>
              <PiModelSelect
                current={chat?.model ?? null}
                models={controller.models}
                disabled={running || busy || controller.models.length === 0}
                onSelect={async (provider, id) => {
                  setLocalError("");
                  try { await controller.configure(sideChatId, { provider, modelId: id }); }
                  catch (cause) { setLocalError(cause instanceof Error ? cause.message : t("切换模型失败", "Could not change model")); }
                }}
                thinkingLevel={chat?.thinkingLevel ?? null}
                thinkingLevels={chat?.thinkingLevels ?? []}
                onSelectThinkingLevel={async (level) => {
                  setLocalError("");
                  try { await controller.configure(sideChatId, { thinkingLevel: level }); }
                  catch (cause) { setLocalError(cause instanceof Error ? cause.message : t("切换推理强度失败", "Could not change reasoning effort")); }
                }}
              />
              {running ? (
                <button
                  type="button"
                  className={inputCss.primary}
                  aria-label={t("停止生成", "Stop generating")}
                  title={t("停止生成", "Stop generating")}
                  onClick={() => { void handleAbort(); }}
                >
                  <IconStopFillRegular size={16} />
                </button>
              ) : (
                <button
                  type="submit"
                  className={inputCss.primary}
                  aria-label={t("发送侧边消息", "Send side message")}
                  disabled={!draft.trim() || busy}
                >
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                    <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />
                  </svg>
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
