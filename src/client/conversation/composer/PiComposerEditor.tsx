import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type ClipboardEventHandler, type KeyboardEventHandler, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, $addUpdateTag, CLEAR_HISTORY_COMMAND, SKIP_DOM_SELECTION_TAG, createEditor, BLUR_COMMAND, SELECTION_CHANGE_COMMAND, RootNode, COMMAND_PRIORITY_CRITICAL } from 'lexical';
import { registerPlainText } from '@lexical/plain-text';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { ComposerContentEditable } from '#ui/shared/composer/ComposerContentEditable.tsx';
import { CommandBadge, commandBadgeView, type CommandBadgeView } from './CommandBadge.tsx';
import { $createCommandTokenNode, CommandTokenNode } from './CommandTokenNode.ts';
import css from './InputBar.module.css';

export interface ComposerEditorHandle { focus(): void }
interface Props {
  value: string;
  onChange(value: string): void;
  leadingChip?: ReactNode;
  commandBadge: CommandBadgeView | null;
  hint: string | null;
  placeholder: string;
  ariaLabel: string;
  editable: boolean;
  menuOpen: boolean;
  activeOption?: string;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
  onPaste: ClipboardEventHandler<HTMLDivElement>;
}

/** Pi's draft/action adapter over DSH's resident editable and claim decoration. */
export const PiComposerEditor = forwardRef<ComposerEditorHandle, Props>(function PiComposerEditor(props, ref) {
  const live = useRef(props);
  live.current = props;
  const [editor] = useState(() => createEditor({ namespace: 'pi-composer', nodes: [CommandTokenNode], onError: error => { throw error; } }));
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [composing, setComposing] = useState(false);
  const leadingChipRef = useRef<HTMLDivElement>(null);
  const [leadingInset, setLeadingInset] = useState(0);
  const hasLeadingChip = Boolean(props.leadingChip);
  const measureLeadingChip = useCallback(() => {
    const element = leadingChipRef.current;
    if (!hasLeadingChip || !element) { setLeadingInset(0); return; }
    const width = Math.ceil(element.getBoundingClientRect().width);
    setLeadingInset(width > 0 ? width + 6 : 0);
  }, [hasLeadingChip]);
  useLayoutEffect(() => {
    measureLeadingChip();
  }, [measureLeadingChip, props.leadingChip]);
  useLayoutEffect(() => {
    const element = leadingChipRef.current;
    if (!hasLeadingChip || !element) return;
    const observer = new ResizeObserver(measureLeadingChip);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasLeadingChip, measureLeadingChip]);
  // Lexical's focus() only restores its selection, and the guard below skips
  // that while focus is elsewhere; take DOM focus first so the call lands.
  useImperativeHandle(ref, () => ({ focus: () => { editor.getRootElement()?.focus({ preventScroll: true }); editor.focus(); } }), [editor]);
  useLayoutEffect(() => {
    // DSH runtime's selection guard: restyling must not steal focus back
    // from a menu, model picker, or another control.
    const preserveExternalSelection = (): false => {
      const root = editor.getRootElement();
      if (root && !root.contains(root.ownerDocument.activeElement)) $addUpdateTag(SKIP_DOM_SELECTION_TAG);
      return false;
    };
    const cleanups = [
      editor.registerCommand(BLUR_COMMAND, () => { editor.update(preserveExternalSelection, { discrete: true }); return false; }, COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(SELECTION_CHANGE_COMMAND, preserveExternalSelection, COMMAND_PRIORITY_CRITICAL),
      editor.registerNodeTransform(RootNode, preserveExternalSelection),
      registerPlainText(editor), registerHistory(editor, createEmptyHistoryState(), 1000),
      editor.registerDecoratorListener<string>(setTokens),
      editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves }) => {
        if (dirtyElements.size === 0 && dirtyLeaves.size === 0) return;
        const text = editorState.read(() => $getRoot().getTextContent());
        if (text !== live.current.value) live.current.onChange(text);
      })];
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [editor]);
  const badgeToken = props.commandBadge?.token;
  useLayoutEffect(() => {
    if (composing) return;
    const [current, currentToken] = editor.getEditorState().read(() => {
      const root = $getRoot(), first = root.getFirstDescendant();
      return [root.getTextContent(), first instanceof CommandTokenNode ? first.getTextContent() : undefined];
    });
    if (current === props.value && currentToken === badgeToken && !editor.getEditorState().isEmpty()) return;
    editor.update(() => {
      const root = $getRoot();
      const focused = editor.getRootElement()?.contains(document.activeElement);
      if (!focused) $addUpdateTag(SKIP_DOM_SELECTION_TAG);
      const paragraph = $createParagraphNode();
      if (badgeToken) paragraph.append($createCommandTokenNode(badgeToken));
      for (const [index, line] of (badgeToken ? props.value.slice(badgeToken.length) : props.value).split('\n').entries()) {
        if (index) paragraph.append($createLineBreakNode());
        if (line) paragraph.append($createTextNode(line));
      }
      root.clear().append(paragraph);
      if (focused) paragraph.selectEnd();
    }, { discrete: true });
    if (!props.value) editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
  }, [editor, props.value, badgeToken, composing]);

  return <div className={css.scroll} data-input-scroll>
    <div className={css.grow} style={leadingInset > 0 ? { '--pi-composer-leading-inset': `${leadingInset}px` } as CSSProperties : undefined}>
      {props.leadingChip && <div ref={leadingChipRef} className={css.leadingChip} data-composer-leading-chip>{props.leadingChip}</div>}
      <ComposerContentEditable editor={editor} editable={props.editable} className={css.input}
        aria-label={props.ariaLabel} aria-disabled={!props.editable || undefined} aria-haspopup="listbox"
        aria-expanded={props.menuOpen} aria-activedescendant={props.activeOption}
        data-phase={badgeToken ? 'claimed' : 'plain'} data-placeholder={props.placeholder}
        data-composer-composing={composing || undefined}
        style={props.hint === null ? undefined : { '--dsh-composer-hint': JSON.stringify(props.hint) } as CSSProperties}
        onKeyDownCapture={event => { props.onKeyDown(event); if (event.defaultPrevented) event.stopPropagation(); }}
        onPasteCapture={event => { props.onPaste(event); if (event.defaultPrevented) event.stopPropagation(); }}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
      {Object.entries(tokens).map(([key, token]) => {
        const element = editor.getElementByKey(key);
        return element ? createPortal(<CommandBadge view={props.commandBadge?.token === token ? props.commandBadge : commandBadgeView(token)} />, element, key) : null;
      })}
      {props.value === '' && <div aria-hidden className={css.placeholder} data-composer-placeholder>{props.placeholder}</div>}
    </div>
  </div>;
});
