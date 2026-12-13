/**
 * Pure utilities for classifying, validating, and normalizing previewable
 * Markdown code blocks (`svg`, `mermaid`, `html`).
 */

export type PreviewKind = 'svg' | 'mermaid' | 'html'

export type SvgPrepareResult =
  | { readonly ok: true; readonly svg: string }
  | { readonly ok: false; readonly error: string }

/** Map a fence language hint to a supported preview kind, if any. */
export function classifyPreviewKind(lang: string | undefined): PreviewKind | undefined {
  if (lang === undefined) return undefined
  switch (lang.toLowerCase()) {
    case 'svg':
      return 'svg'
    case 'mermaid':
      return 'mermaid'
    case 'html':
      return 'html'
    default:
      return undefined
  }
}

/** True when `source` contains a complete `<svg ...>...</svg>` element. */
export function looksLikeSvgDocument(source: string): boolean {
  const trimmed = source.trim()
  return /<svg(?:\s|>|\/)/i.test(trimmed) && /<\/svg\s*>/i.test(trimmed)
}

/**
 * Normalize an SVG string so `<img src="blob:...">` renders it reliably at its
 * true intrinsic aspect ratio:
 * 1. Ensure `xmlns="http://www.w3.org/2000/svg"` is present on the root `<svg>`.
 * 2. When `viewBox` specifies positive dimensions and `width`/`height` are missing
 *    or percentage-based (e.g. Mermaid's `width="100%"`), stamp numeric pixel
 *    `width` and `height` so the browser preserves exact intrinsic geometry.
 */
export function normalizeSvgForImg(source: string): string {
  return source.replace(/<svg\b([^>]*)>/i, (_match, rawAttrs: string) => {
    let attrs = rawAttrs
    if (!/\bxmlns\s*=/i.test(attrs)) {
      attrs = ` xmlns="http://www.w3.org/2000/svg"${attrs}`
    }
    const viewBoxMatch = /\bviewBox\s*=\s*["']\s*[-+]?\d*\.?\d+(?:[,\s]+[-+]?\d*\.?\d+){1}[,\s]+(\d*\.?\d+)[,\s]+(\d*\.?\d+)\s*["']/i.exec(attrs)
    if (viewBoxMatch !== null) {
      const width = Number.parseFloat(viewBoxMatch[1] ?? '')
      const height = Number.parseFloat(viewBoxMatch[2] ?? '')
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        const w = String(Math.ceil(width))
        const h = String(Math.ceil(height))
        if (!/\bwidth\s*=/i.test(attrs)) {
          attrs += ` width="${w}"`
        } else if (/\bwidth\s*=\s*["'][^"']*%["']/i.test(attrs)) {
          attrs = attrs.replace(/\bwidth\s*=\s*["'][^"']*%["']/i, `width="${w}"`)
        }
        if (!/\bheight\s*=/i.test(attrs)) {
          attrs += ` height="${h}"`
        } else if (/\bheight\s*=\s*["'][^"']*%["']/i.test(attrs)) {
          attrs = attrs.replace(/\bheight\s*=\s*["'][^"']*%["']/i, `height="${h}"`)
        }
      }
    }
    return `<svg${attrs}>`
  })
}

/**
 * Validate and normalize a user-authored ` ```svg ` block for safe `<img>` rendering.
 */
export function prepareSvgDocument(source: string): SvgPrepareResult {
  const trimmed = source.trim()
  if (!looksLikeSvgDocument(trimmed)) {
    return { ok: false, error: 'Missing <svg> root element' }
  }
  const normalized = normalizeSvgForImg(trimmed)
  if (typeof DOMParser !== 'undefined') {
    const parsed = new DOMParser().parseFromString(normalized, 'image/svg+xml')
    const parserError = parsed.querySelector('parsererror')
    if (parserError !== null) {
      return { ok: false, error: parserError.textContent?.trim() || 'Invalid SVG markup' }
    }
    if (parsed.documentElement.localName.toLowerCase() !== 'svg') {
      return { ok: false, error: 'Root element is not <svg>' }
    }
  }
  return { ok: true, svg: normalized }
}

/** Clamp sandbox-reported iframe heights to keep the conversation layout stable. */
export function clampPreviewHeight(height: number, min = 120, max = 560): number {
  if (!Number.isFinite(height)) return min
  return Math.min(max, Math.max(min, Math.ceil(height)))
}

/** Generate a per-mount random channel id for validating iframe postMessages. */
export function createPreviewChannel(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `ch-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`
}
