/**
 * Three-column shell frame, registered into the built-in 'root' slot (the web
 * shell renders only 'root'). Owns the grid tracks (sidebar | center |
 * rightbar), the drag handles (pointer capture + rAF throttle), the column
 * solve (columns.ts), and the child-slot render decisions: the sidebar slot
 * receives live parameters from that solve. The root-scoped main slot selects
 * the Conversation or a global panel. Each column occupant owns its Session
 * binding and reports the geometry it needs.
 *
 * The right column is a track, not a box: its occupant draws its panel anchored
 * to the frame's right edge at the resolved normal width, and the
 * track only decides whether the centre makes room for it. The occupant reports
 * shown/track/fullscreen through `ctx.layout`; desktop fullscreen collapses
 * navigation to its rail, fills the remaining track, and hides the handle. Everything arrives through the framework
 * shares — zero cordis or framework imports, zero self-made hooks.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { LayoutInfo, PanelInfo, SelectHook, SlotRenderer } from '../contract.ts'
import { computeColumns, rightbarDragAction, rightbarElasticWidth, sidebarDragAction, sidebarElasticWidth, CENTER_MIN, MOBILE_BREAKPOINT, RIGHTBAR_DEFAULT_RATIO, RIGHTBAR_MAX_RATIO, RIGHTBAR_MIN, SIDEBAR_AUTO_COLLAPSE, SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT } from './columns.ts'
import { IconPanelLeftCloseOutline16, IconPanelLeftOpenOutline16, Tooltip } from '../primitives/index.ts'
import { useDialogFocus } from '../primitives/useDialogFocus.ts'
import { DialogFocusOwner } from '../primitives/dialog-focus-scope.ts'
import { DocumentTitle } from './DocumentTitle.tsx'
import { desktopClient, subscribeDesktopFullscreen } from './desktop-client.ts'
import css from './AppFrame.module.css'

/** Full composed props: runtime share + child-slot render share + store share. */
export interface AppFrameProps {
  useStore: SelectHook<{ layoutInfo: LayoutInfo }>
  usePanelInfo: SelectHook<PanelInfo>
  actions: { setViewportWidth(width: number): void; setSidebar(width: number): void; collapseSidebar(): void; toggleSidebar(): void; setRightbar(width: number): void; closeSidebar(): void; focusRightbar(): void; collapseRightbar(): void }
  renderSlot: SlotRenderer
  t: (name: string) => string
  embedded?: boolean
}

/** Center column grid item (session-body building block). */
function CenterColumn(props: { children?: ReactNode }) {
  return <div className={css.centerCol}>{props.children}</div>
}

/** Subscribe to the main key without subscribing the column frame to each panel id. */
function MainPanel({ usePanelInfo, renderSlot }: Pick<AppFrameProps, 'usePanelInfo' | 'renderSlot'>) {
  const panelId = usePanelInfo(info => info.activePanelId)
  return renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })
}

/**
 * Right column grid item. Zero-width unless the occupant asked for a track; the
 * occupant's panel is positioned against the column's right edge, which never
 * moves, so it can hang over the centre when there is no track.
 */
function RightbarColumn(props: { children?: ReactNode }) {
  return <div className={css.rightbarCol} data-rightbar-col>{props.children}</div>
}

/**
 * One drag handle: pointer capture, rAF-throttled dx reports against the drag-start origin.
 * `side` keys the hover-reveal CSS to the owning column.
 */
function DragHandle(props: { side: 'sidebar' | 'rightbar'; left: number; onStart: () => void; onDrag: (dx: number) => void; onEnd: (dx: number, cancelled: boolean) => void }) {
  const [dragging, setDragging] = useState(false)
  const origin = useRef(0)
  const latest = useRef(0)
  const frame = useRef<number | null>(null)
  const capture = useRef<{ element: HTMLDivElement; id: number } | null>(null)
  const callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd })
  callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd }

  const endDrag = useCallback((cancelled = true) => {
    const active = capture.current
    if (active === null) return
    capture.current = null
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
    if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
    setDragging(false)
    callbacks.current.onEnd(latest.current - origin.current, cancelled)
  }, [])
  useEffect(() => endDrag, [endDrag])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || capture.current !== null) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    capture.current = { element: e.currentTarget, id: e.pointerId }
    origin.current = e.clientX
    latest.current = e.clientX
    callbacks.current.onStart()
    setDragging(true)
  }, [])
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    latest.current = e.clientX
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      callbacks.current.onDrag(latest.current - origin.current)
    })
  }, [])
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    latest.current = e.clientX
    callbacks.current.onDrag(e.clientX - origin.current)
    endDrag(false)
  }, [endDrag])
  const onPointerCancel = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id === e.pointerId) endDrag()
  }, [endDrag])

  return (
    <div
      className={css.handle}
      style={{ left: props.left }}
      data-side={props.side}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
    />
  )
}

/** The three-column frame (see module doc). */
export function AppFrame({
  useStore,
  usePanelInfo,
  actions,
  renderSlot,
  t,
  embedded = false,
}: AppFrameProps) {
  const layoutInfo = useStore(state => state.layoutInfo)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const viewport = layoutInfo.viewportWidth

  // Track the frame's own box (not the window): rAF-throttled ResizeObserver.
  useLayoutEffect(() => {
    const el = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (el === null) return
    let raf: number | null = null
    let disposed = false
    const measure = () => {
      const width = el.getBoundingClientRect().width
      if (width > 0) actions.setViewportWidth(width)
    }
    measure()
    const observer = new ResizeObserver(() => {
      if (disposed) return
      raf ??= requestAnimationFrame(() => {
        raf = null
        measure()
      })
    })
    observer.observe(el)
    return () => {
      disposed = true
      observer.disconnect()
      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [actions])

  const mobile = viewport < MOBILE_BREAKPOINT
  const narrow = viewport < SIDEBAR_AUTO_COLLAPSE
  // Fullscreen keeps the rail in the grid; navigation opens over the dock.
  const dockFullscreen = layoutInfo.rightbarShown && layoutInfo.rightbarFullscreen && !mobile
  const sidebarDrawerMode = narrow || dockFullscreen
  const drawerOpen = !embedded && sidebarDrawerMode && layoutInfo.sidebarDrawerOpen
  const mobileRailHidden = !embedded && mobile && !drawerOpen
  const sidebarCollapsed = embedded ? true : sidebarDrawerMode ? !drawerOpen : layoutInfo.sidebar === 0
  const sidebarPreference = embedded || sidebarCollapsed
    ? 0
    : layoutInfo.sidebar === 0 ? SIDEBAR_DEFAULT : layoutInfo.sidebar
  const rightbarPreference = layoutInfo.rightbar ?? viewport * RIGHTBAR_DEFAULT_RATIO
  // Opening on a narrow frame collapses the left sidebar. Eligibility must
  // include that space before the occupant's first shown report arrives.
  const normal = computeColumns(viewport, dockFullscreen || (!layoutInfo.rightbarShown && narrow) ? 0 : sidebarPreference, rightbarPreference)
  const drawerRef = useRef<HTMLDivElement>(null)
  useDialogFocus(drawerRef, drawerOpen, actions.closeSidebar)
  useEffect(() => {
    if (!drawerOpen) return
    const siblings = frameRef.current?.querySelectorAll<HTMLElement>(`.${css.centerCol}, .${css.rightbarCol}`) ?? []
    for (const node of siblings) node.setAttribute('inert', '')
    return () => { for (const node of siblings) node.removeAttribute('inert') }
  }, [drawerOpen])
  const cols = computeColumns(viewport, sidebarDrawerMode ? 0 : sidebarPreference, layoutInfo.rightbarTrack ? rightbarPreference : 0)
  const [sidebarElastic, setSidebarElastic] = useState<number | null>(null)
  const sidebarTrackWidth = embedded ? 0 : sidebarElastic !== null && !sidebarCollapsed && !sidebarDrawerMode ? sidebarElastic : cols.sidebar
  const [elasticWidth, setElasticWidth] = useState<number | null>(null)
  const [elasticSide, setElasticSide] = useState<'focus' | 'collapse' | null>(null)
  const focusWidth = viewport - sidebarTrackWidth
  const visualWidth = dockFullscreen ? viewport - (embedded ? 0 : SIDEBAR_COLLAPSED)
    : layoutInfo.rightbarFocus ? focusWidth : elasticWidth ?? normal.rightbar
  const trackWidth = dockFullscreen && layoutInfo.rightbarTrack ? visualWidth
    : layoutInfo.rightbarFocus && layoutInfo.rightbarTrack ? focusWidth
    : elasticWidth !== null && layoutInfo.rightbarTrack ? elasticWidth : cols.rightbar
  const sidebarWidth = embedded ? 0 : drawerOpen ? Math.min(sidebarPreference, Math.max(0, viewport - 48)) : cols.sidebar
  const colsRef = useRef(cols)
  colsRef.current = cols
  const rightbarWidth = useRef(normal.rightbar)
  rightbarWidth.current = normal.rightbar

  // The drag base is the rendered width captured at drag start (grabbing a
  // concession-clamped panel must not jump back to the stored preference);
  // it stays frozen for the whole gesture so dx deltas do not compound.
  const sidebarBase = useRef(0)
  const rightbarBase = useRef(0)
  // Track-level transitions pause for the whole gesture: eased tracks would
  // detach the column edge from the pointer (AppFrame.module.css).
  const [dragging, setDragging] = useState(false)
  const sidebarTriggered = useRef(false)
  const onSidebarStart = useCallback(() => {
    sidebarBase.current = colsRef.current.sidebar
    sidebarTriggered.current = false
    setSidebarElastic(null)
    setDragging(true)
  }, [])
  const onSidebarDrag = useCallback((dx: number) => {
    if (sidebarTriggered.current) return
    const requested = sidebarBase.current + dx
    if (sidebarDragAction(requested) === 'collapse') {
      sidebarTriggered.current = true
      setSidebarElastic(null)
      setDragging(false)
      actions.collapseSidebar()
      return
    }
    actions.setSidebar(requested)
    setSidebarElastic(sidebarElasticWidth(requested))
  }, [actions])
  const onSidebarEnd = useCallback(() => {
    setSidebarElastic(null)
    setDragging(false)
  }, [])
  const rightbarMax = Math.min(viewport * RIGHTBAR_MAX_RATIO, viewport - cols.sidebar - CENTER_MIN)
  const snapMax = useRef(rightbarMax)
  const triggered = useRef(false)
  const onRightbarStart = useCallback(() => {
    rightbarBase.current = rightbarWidth.current
    snapMax.current = rightbarMax
    triggered.current = false
    setElasticWidth(null)
    setElasticSide(null)
    setDragging(true)
  }, [rightbarMax])
  const onRightbarDrag = useCallback((dx: number) => {
    if (triggered.current) return
    const requested = rightbarBase.current - dx
    const action = rightbarDragAction(requested, snapMax.current)
    if (action) {
      triggered.current = true
      setElasticWidth(null)
      setElasticSide(null)
      setDragging(false)
      if (action === 'focus') actions.focusRightbar()
      else actions.collapseRightbar()
      return
    }
    actions.setRightbar(requested)
    setElasticWidth(rightbarElasticWidth(requested, snapMax.current))
    setElasticSide(requested > snapMax.current ? 'focus' : requested < RIGHTBAR_MIN ? 'collapse' : null)
  }, [actions])
  const onRightbarEnd = useCallback(() => {
    setElasticWidth(null)
    setElasticSide(null)
    setDragging(false)
  }, [])
  const productTitle = t('brand.localBuild')
  const desktopTitlebar = embedded || typeof navigator === 'undefined' ? null : (desktopClient(navigator.userAgent)?.titlebar ?? null)
  const [windowFullscreen, setWindowFullscreen] = useState(false)
  useEffect(() => {
    if (desktopTitlebar !== 'macos') { setWindowFullscreen(false); return }
    return subscribeDesktopFullscreen(setWindowFullscreen)
  }, [desktopTitlebar])
  const sidebar = useMemo(() => embedded ? null : renderSlot('sidebar', {
    collapsed: sidebarCollapsed,
    width: sidebarWidth,
    hideToggle: mobileRailHidden,
  }), [embedded, renderSlot, sidebarCollapsed, sidebarWidth, mobileRailHidden])
  const main = useMemo(() => (
    <MainPanel usePanelInfo={usePanelInfo} renderSlot={renderSlot} />
  ), [usePanelInfo, renderSlot])
  const overlays = useMemo(() => renderSlot('shell.overlay', {}), [renderSlot])

  return (
    <div
      ref={frameRef}
      className={css.frame}
      style={{
        gridTemplateColumns:
          `${sidebarTrackWidth}px minmax(0, 1fr) ${trackWidth}px`,
        ...(embedded ? ({ '--piw-header-leading-inset': '0px' } as CSSProperties) : undefined),
      }}
      data-embedded={embedded || undefined}
      data-desktop-titlebar={desktopTitlebar ?? undefined}
      data-window-fullscreen={windowFullscreen || undefined}
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-sidebar-zero={sidebarTrackWidth === 0 || undefined}
      data-sidebar-drawer-mode={sidebarDrawerMode || undefined}
      data-sidebar-drawer={drawerOpen || undefined}
      data-sidebar-elastic={sidebarElastic !== null ? 'collapse' : undefined}
      data-rightbar-collapsed={cols.rightbar === 0 || undefined}
      data-rightbar-fullscreen={layoutInfo.rightbarFullscreen || undefined}
      data-rightbar-focus={layoutInfo.rightbarFocus || undefined}
      data-rightbar-instant={layoutInfo.rightbarInstant || undefined}
      data-dragging={dragging || undefined}
      data-rightbar-elastic={elasticSide ?? undefined}
    >
      <DocumentTitle productTitle={productTitle} />
      {!embedded && drawerOpen && <button type="button" className={css.drawerMask} tabIndex={-1} aria-label={t('sidebar.close')} onClick={actions.closeSidebar} />}
      {!embedded && <div ref={drawerRef} className={css.sidebarCol} style={drawerOpen ? { width: sidebarWidth } : undefined}
        role={drawerOpen ? 'dialog' : undefined} aria-modal={drawerOpen || undefined} aria-label={drawerOpen ? t('sidebar.label') : undefined} tabIndex={drawerOpen ? -1 : undefined}>
        <DialogFocusOwner.Provider value={drawerOpen ? drawerRef : null}>{sidebar}</DialogFocusOwner.Provider>
      </div>}
      <>
        <CenterColumn>{main}</CenterColumn>
        <RightbarColumn>
          {renderSlot('rightbar', { width: visualWidth, viewportWidth: viewport, canShow: normal.rightbar > 0 })}
        </RightbarColumn>
      </>
      <div className={css.overlayLayer} data-shell-overlay>
        {overlays}
      </div>
      {/* The collapsed rail is fixed-width: no resize handle while closed. */}
      {!embedded && !sidebarCollapsed && !sidebarDrawerMode && <DragHandle side="sidebar" left={sidebarTrackWidth} onStart={onSidebarStart} onDrag={onSidebarDrag} onEnd={onSidebarEnd} />}
      {layoutInfo.rightbarShown && !layoutInfo.rightbarFullscreen && !layoutInfo.rightbarFocus && normal.rightbar > 0 && (
        <DragHandle side="rightbar" left={viewport - visualWidth} onStart={onRightbarStart} onDrag={onRightbarDrag} onEnd={onRightbarEnd} />
      )}
      {!embedded && sidebarElastic !== null && !sidebarCollapsed && !sidebarDrawerMode && <div className={css.snapHint} role="status" style={{ left: sidebarTrackWidth }}>
        {t('sidebar.drag.collapse')}
      </div>}
      {elasticSide && <div className={css.snapHint} role="status" style={{ left: viewport - visualWidth }}>
        {t(elasticSide === 'focus' ? 'rightbar.drag.focus' : 'rightbar.drag.collapse')}
      </div>}
      {/* Render after sidebar/center/rightbar columns so Chromium's draggable
          region pass subtracts this no-drag rect AFTER unioning their drag bars. */}
      {!embedded && desktopTitlebar !== 'macos' && mobileRailHidden && !layoutInfo.rightbarShown && (
        <button
          type="button"
          className={css.mobileSidebarToggle}
          aria-label={t('toggle.open')}
          aria-expanded={false}
          data-sidebar-toggle
          onClick={actions.toggleSidebar}
        >
          <IconPanelLeftOpenOutline16 size={18} />
        </button>
      )}
      {!embedded && desktopTitlebar === 'macos' && (
        <Tooltip label={sidebarCollapsed ? t('toggle.open') : t('toggle.collapse')} delayMs={500}>
          <button
            type="button"
            className={css.macSidebarToggle}
            aria-label={sidebarCollapsed ? t('toggle.open') : t('toggle.collapse')}
            aria-expanded={!sidebarCollapsed}
            data-sidebar-toggle
            onClick={actions.toggleSidebar}
          >
            {sidebarCollapsed ? <IconPanelLeftOpenOutline16 size={16} /> : <IconPanelLeftCloseOutline16 size={16} />}
          </button>
        </Tooltip>
      )}
    </div>
  )
}
