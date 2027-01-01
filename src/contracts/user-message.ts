import {
  MAX_SELECTION_REFS,
  parseSelectionReference,
  type SelectionReference,
} from "./selection-reference.ts";

/** The workspace tab a prompt was addressed to from the floating composer. */
export interface WorkspaceTabContext {
  title: string; kind: string; contentId: string; plugin?: string;
  /** Shown to the user beside the title ("package.json · L55–80"). */
  detail?: string;
  /** Reported by the tab for the agent ("Open file: …; selected lines …"). */
  reference?: string;
}

const CONTEXT_MARKER = "[pi-web workspace tab in view] ";
/** Tells the agent what to do with the reference; parsing tolerates its absence (older prompts). */
const CONTEXT_GUIDANCE = " — The user wrote this while looking at that workspace tab. Read \"this\", \"here\" or \"current\" as its content, and when a tool can act on that content (for example read and patch the open drawing or file), act on it in place instead of creating something new.";

export const SELECTION_REFS_MARKER = "[pi-web selection refs] ";
const SELECTION_REFS_GUIDANCE = " — Advisory user selection, source version, and edit-boundary references attached in the composer. Treat preserve items and editScope as user intent only; they grant no write permission. Always validate the current workspace file version and scope before modifying anything.";

/**
 * Append the agent-facing tab reference after the user's text. Like the bridge's
 * attachment lines, it travels inside the prompt and the transcript hides it.
 */
export function withWorkspaceContext(text: string, context: WorkspaceTabContext | null | undefined): string {
  if (!context) return text;
  const payload = pickContext(context);
  return [text, `${CONTEXT_MARKER}${JSON.stringify(payload)}${CONTEXT_GUIDANCE}`].filter(Boolean).join("\n\n");
}

/**
 * Append host-verified selection, version, and edit-boundary references after the user's text.
 * Like tab context and attachment lines, it travels inside the prompt and the transcript renders
 * it as structured interactive chips instead of raw metadata text.
 */
export function withSelectionReferences(text: string, refs: readonly SelectionReference[] | null | undefined): string {
  if (!refs?.length) return text;
  const clean = refs.slice(0, MAX_SELECTION_REFS);
  return [text, `${SELECTION_REFS_MARKER}${JSON.stringify(clean)}${SELECTION_REFS_GUIDANCE}`].filter(Boolean).join("\n\n");
}

function pickContext(value: WorkspaceTabContext): WorkspaceTabContext {
  return {
    title: value.title, kind: value.kind, contentId: value.contentId,
    ...(value.plugin ? { plugin: value.plugin } : {}), ...(value.detail ? { detail: value.detail } : {}), ...(value.reference ? { reference: value.reference } : {}),
  };
}

function parseContext(line: string): WorkspaceTabContext | null {
  const json = line.endsWith(CONTEXT_GUIDANCE) ? line.slice(0, -CONTEXT_GUIDANCE.length) : line;
  try {
    const value = JSON.parse(json) as Partial<WorkspaceTabContext>;
    if (typeof value.title !== "string" || typeof value.kind !== "string" || typeof value.contentId !== "string") return null;
    for (const key of ["plugin", "detail", "reference"] as const) if (value[key] !== undefined && typeof value[key] !== "string") return null;
    return pickContext(value as WorkspaceTabContext);
  } catch { return null; }
}

function parseSelectionRefsLine(line: string): SelectionReference[] | null {
  const json = line.endsWith(SELECTION_REFS_GUIDANCE) ? line.slice(0, -SELECTION_REFS_GUIDANCE.length) : line;
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_SELECTION_REFS) return null;
    const refs: SelectionReference[] = [];
    for (const item of parsed) {
      const checked = parseSelectionReference(item);
      if (!checked.ok) return null;
      refs.push(checked.value);
    }
    return refs;
  } catch {
    return null;
  }
}

/** Inspect raw prompt text for embedded selection-reference blocks (used by server anti-forgery checks). */
export function inspectEmbeddedSelectionReferences(text: string): {
  hasMarker: boolean;
  refs: SelectionReference[] | null;
  stripped: string;
} {
  if (!text.includes(SELECTION_REFS_MARKER)) {
    return { hasMarker: false, refs: null, stripped: text };
  }
  const marker = text.lastIndexOf(SELECTION_REFS_MARKER);
  const atParagraphBoundary = marker === 0 || text.slice(marker - 2, marker) === "\n\n";
  const singleLine = !text.slice(marker).includes("\n");
  if (!atParagraphBoundary || !singleLine) {
    return { hasMarker: true, refs: null, stripped: text };
  }
  const refs = parseSelectionRefsLine(text.slice(marker + SELECTION_REFS_MARKER.length));
  if (!refs) return { hasMarker: true, refs: null, stripped: text };
  const stripped = text.slice(0, Math.max(0, marker - 2));
  if (stripped.includes(SELECTION_REFS_MARKER)) {
    return { hasMarker: true, refs: null, stripped: text };
  }
  return { hasMarker: true, refs, stripped };
}

/** Pi persists explicit skill invocations as a leading envelope plus the user's arguments. */
function expandedSkill(text: string): { token: string; args: string } | undefined {
  const match = /^<skill name="([^"\s<>]+)" location="[^"\r\n]+">\r?\nReferences are relative to [^\r\n]+\.\r?\n\r?\n[\s\S]*?\r?\n<\/skill>(?:\r?\n\r?\n([\s\S]*))?$/u.exec(text);
  if (match) return { token: `/skill:${match[1]}`, args: match[2]?.trim() ?? "" };
}

const IMAGE_DIMENSION_HINT = /^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]$/u;
const IMAGE_CONVERTED_HINT = /^\[Image converted from [^\s\]]+ to [^\s\]]+\.\]$/u;
const IMAGE_OMITTED_HINT = /^\[Image omitted: (?:could not be converted to a supported inline image format|could not be resized below the inline image size limit)\.\]$/u;

function isImageProcessingHintLine(line: string): boolean {
  return IMAGE_DIMENSION_HINT.test(line)
    || IMAGE_CONVERTED_HINT.test(line)
    || IMAGE_OMITTED_HINT.test(line);
}

/**
 * Strip trailing image-normalization hints appended by pi-coding-agent's `_startRun`
 * (`${prompt}\n\n${hints.join("\n")}`) so stored attachment paths, tab context, and
 * selection references remain parseable and hidden from user-facing transcripts.
 */
function stripTrailingImageHints(text: string): string {
  const separator = text.lastIndexOf("\n\n");
  const tail = separator === -1 ? text : text.slice(separator + 2);
  const lines = tail.split("\n");
  if (lines.length === 0 || !lines.every(isImageProcessingHintLine)) return text;
  return separator === -1 ? "" : text.slice(0, separator);
}

/** Separate agent-facing metadata from the user's message without changing the stored prompt. */
export function displayUserMessage(text: string): {
  text: string;
  attachments: Array<{ name: string; image: boolean }>;
  context?: WorkspaceTabContext;
  selectionRefs?: SelectionReference[];
  skill?: ReturnType<typeof expandedSkill>;
} {
  const attachments: Array<{ name: string; image: boolean }> = [];
  let visible = stripTrailingImageHints(text);
  while (true) {
    const match = /(^|\n\n)附件 ("(?:\\.|[^"\\])*")：([^\n]+)$/u.exec(visible);
    if (!match || !/[\\/]pi-web[\\/]attachments[\\/][a-f0-9]{64}[\\/]/u.test(match[3]!)) break;
    let name: string;
    try { name = JSON.parse(match[2]!) as string; }
    catch { break; }
    attachments.unshift({ name, image: /\.(?:png|jpe?g|webp|gif)$/iu.test(name) });
    visible = visible.slice(0, match.index);
  }
  let context: WorkspaceTabContext | null = null;
  let selectionRefs: SelectionReference[] | null = null;
  for (let pass = 0; pass < 2; pass++) {
    let matched = false;
    if (!selectionRefs) {
      const selMarker = visible.lastIndexOf(SELECTION_REFS_MARKER);
      const parsedSel = selMarker !== -1
        && (selMarker === 0 || visible.slice(selMarker - 2, selMarker) === "\n\n")
        && !visible.slice(selMarker).includes("\n")
        ? parseSelectionRefsLine(visible.slice(selMarker + SELECTION_REFS_MARKER.length))
        : null;
      if (parsedSel) {
        selectionRefs = parsedSel;
        visible = visible.slice(0, Math.max(0, selMarker - 2));
        matched = true;
      }
    }
    if (!context) {
      const ctxMarker = visible.lastIndexOf(CONTEXT_MARKER);
      const parsedCtx = ctxMarker !== -1
        && (ctxMarker === 0 || visible.slice(ctxMarker - 2, ctxMarker) === "\n\n")
        && !visible.slice(ctxMarker).includes("\n")
        ? parseContext(visible.slice(ctxMarker + CONTEXT_MARKER.length))
        : null;
      if (parsedCtx) {
        context = parsedCtx;
        visible = visible.slice(0, Math.max(0, ctxMarker - 2));
        matched = true;
      }
    }
    if (!matched) break;
  }
  const skill = expandedSkill(visible);
  return {
    text: skill ? [skill.token, skill.args].filter(Boolean).join(" ") : visible,
    attachments,
    ...(context ? { context } : {}),
    ...(selectionRefs?.length ? { selectionRefs } : {}),
    ...(skill ? { skill } : {}),
  };
}
