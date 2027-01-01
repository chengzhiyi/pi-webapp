/**
 * Normal column geometry: the right column shrinks, then loses its track,
 * before the center drops below its minimum. The sidebar never concedes here;
 * AppFrame supplies its effective preference after responsive collapse.
 */

/** Resolved widths for one frame. */
export interface Columns { sidebar: number; center: number; rightbar: number }

/** Center width protected while the normal right column is open. */
export const CENTER_MIN = 400
/** Sidebar drag clamp floor. */
export const SIDEBAR_MIN = 264
/** Sidebar drag clamp ceiling. */
export const SIDEBAR_MAX = 420
/** Sidebar width before any user drag. */
export const SIDEBAR_DEFAULT = 280
/** Closed-sidebar rail: a 24px icon column between 16px horizontal paddings. */
export const SIDEBAR_COLLAPSED = 56
/** Viewport width below which the collapsed rail hides to 0px so mobile
 * phones get full content width and open navigation via the topbar drawer button. */
export const MOBILE_BREAKPOINT = 767
/** Viewport width below which the sidebar auto-collapses to the rail; a manual
 * toggle below it re-expands over the squeezed center. */
export const SIDEBAR_AUTO_COLLAPSE = 1024
/** Right column drag clamp floor. */
export const RIGHTBAR_MIN = 300
/** Maximum normal right panel width as a fraction of the frame. */
export const RIGHTBAR_MAX_RATIO = 0.7
/** First-open right panel preference as a fraction of the frame. */
export const RIGHTBAR_DEFAULT_RATIO = 0.45
/** Extra pointer travel beyond a resize limit before a drag becomes an action. */
export const RIGHTBAR_SNAP_DISTANCE = 72
/** Rubber-band travel at a resize boundary, before the action fires. */
export const RIGHTBAR_ELASTIC_MAX = 24
/** Extra pointer travel past SIDEBAR_MIN before dragging left collapses the sidebar. */
export const SIDEBAR_SNAP_DISTANCE = 72
/** Rubber-band travel past SIDEBAR_MIN before the collapse action fires. */
export const SIDEBAR_ELASTIC_MAX = 24

/** Determine a release action from the *unclamped* width requested by the pointer. */
export function rightbarDragAction(requested: number, max: number): 'focus' | 'collapse' | null {
  if (requested >= max + RIGHTBAR_SNAP_DISTANCE) return 'focus'
  if (requested <= RIGHTBAR_MIN - RIGHTBAR_SNAP_DISTANCE) return 'collapse'
  return null
}

/** Ease the visible divider beyond the limit while the pointer keeps moving. */
export function rightbarElasticWidth(requested: number, max: number): number | null {
  if (requested > max) return max + Math.min(RIGHTBAR_ELASTIC_MAX, (requested - max) / 3)
  if (requested < RIGHTBAR_MIN) return RIGHTBAR_MIN - Math.min(RIGHTBAR_ELASTIC_MAX, (RIGHTBAR_MIN - requested) / 3)
  return null
}

/** Determine whether an *unclamped* sidebar width requested by the pointer should collapse it. */
export function sidebarDragAction(requested: number): 'collapse' | null {
  if (requested <= SIDEBAR_MIN - SIDEBAR_SNAP_DISTANCE) return 'collapse'
  return null
}

/** Ease the visible sidebar divider inward past SIDEBAR_MIN while the pointer keeps moving left. */
export function sidebarElasticWidth(requested: number): number | null {
  if (requested < SIDEBAR_MIN) return SIDEBAR_MIN - Math.min(SIDEBAR_ELASTIC_MAX, (SIDEBAR_MIN - requested) / 3)
  return null
}

/**
 * Clamp a panel width into its contract range.
 * @param px - requested width.
 * @param min - range lower bound.
 * @param max - range upper bound.
 * @returns the clamped width.
 */
export function clampWidth(px: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(px)))
}

/**
 * Solve the three column widths for one viewport frame.
 * @param viewport - available frame width in px.
 * @param sidebar - sidebar width preference in px (0 = closed).
 * @param rightbar - requested right panel width in px (0 = no track).
 * @returns actual widths after shrinking or removing the right track; only
 *   without that track may the center fall below its minimum, down to zero.
 */
export function computeColumns(viewport: number, sidebar: number, rightbar: number): Columns {
  const collapsedWidth = viewport < MOBILE_BREAKPOINT ? 0 : SIDEBAR_COLLAPSED
  const s = sidebar === 0 ? collapsedWidth : clampWidth(sidebar, SIDEBAR_MIN, SIDEBAR_MAX)
  const available = viewport - s - CENTER_MIN
  const r = rightbar === 0 || available < RIGHTBAR_MIN
    ? 0
    : Math.min(available, clampWidth(rightbar, RIGHTBAR_MIN, viewport * RIGHTBAR_MAX_RATIO))
  return { sidebar: s, center: Math.max(0, viewport - s - r), rightbar: r }
}
