import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { IconCloseOutlineRegular, IconWarningTriangleOutlineRegular } from '../icons/index.tsx'
import { ImageLightbox, type ImageLightboxLabels } from '../ImageLightbox.tsx'
import { clampPreviewHeight, createPreviewChannel } from './code-preview-utils.ts'
import { renderMermaidInSandbox } from './mermaid-service.ts'
import css from './CodePreview.module.css'

/** Observe `document.body[data-ds-dark-theme]` so previews re-theme with the host. */
export function useDocumentDarkTheme(): boolean {
  const [dark, setDark] = useState<boolean>(() =>
    typeof document !== 'undefined' && document.body.hasAttribute('data-ds-dark-theme'),
  )
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = (): void => { setDark(document.body.hasAttribute('data-ds-dark-theme')) }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => { observer.disconnect() }
  }, [])
  return dark
}

const noop = (): void => {}

class PreviewViewport {
  private observer: IntersectionObserver | undefined
  private readonly activators = new Map<Element, () => void>()

  observe(element: Element, activate: () => void): () => void {
    if (typeof IntersectionObserver === 'undefined') {
      activate()
      return noop
    }
    this.observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const current = this.activators.get(entry.target)
        if (current === undefined) continue
        this.activators.delete(entry.target)
        this.observer?.unobserve(entry.target)
        current()
      }
      this.releaseIfEmpty()
    }, { rootMargin: '200px 0px' })
    this.activators.set(element, activate)
    this.observer.observe(element)
    return () => {
      this.activators.delete(element)
      this.observer?.unobserve(element)
      this.releaseIfEmpty()
    }
  }

  private releaseIfEmpty(): void {
    if (this.activators.size > 0) return
    this.observer?.disconnect()
    this.observer = undefined
  }
}

const previewViewport = new PreviewViewport()

/** Activate a preview surface once its container approaches the viewport. */
export function useViewportPreviewActivation(target: RefObject<Element | null>, enabled: boolean): boolean {
  const [activated, setActivated] = useState(false)
  const activate = useCallback(() => { setActivated(true) }, [])
  useEffect(() => {
    if (activated || !enabled) return
    const element = target.current
    if (element === null) return
    return previewViewport.observe(element, activate)
  }, [activate, activated, enabled, target])
  return activated && enabled
}

/** Trigger a client-side download of an SVG document. */
export function downloadSvgContent(svg: string, filename: string): void {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
}

/**
 * Display a sanitized or Mermaid-produced SVG safely via an inert `blob:` `<img>`,
 * with optional Lightbox expansion.
 */
export function SvgImagePreview({
  svg,
  alt,
  lightBackdrop = false,
  expanded,
  expandLabel,
  lightboxLabels,
  onExpand,
  onCloseExpand,
}: {
  readonly svg: string
  readonly alt: string
  readonly lightBackdrop?: boolean
  readonly expanded: boolean
  readonly expandLabel: string
  readonly lightboxLabels: ImageLightboxLabels
  readonly onExpand: () => void
  readonly onCloseExpand: () => void
}): ReactNode {
  const [blobUrl, setBlobUrl] = useState<string | null>(null)

  useEffect(() => {
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    setBlobUrl(url)
    return () => { URL.revokeObjectURL(url) }
  }, [svg])

  return (
    <div className={css.stage} data-code-preview-kind={lightBackdrop ? 'svg' : 'mermaid'}>
      <div className={clsx(css.svgSurface, lightBackdrop && css.svgSurfaceLight)}>
        {blobUrl !== null && (
          <button
            type="button"
            className={css.imageTrigger}
            aria-label={expandLabel}
            title={expandLabel}
            onClick={onExpand}
          >
            <img className={css.graphic} src={blobUrl} alt={alt} decoding="async" />
          </button>
        )}
      </div>
      {expanded && blobUrl !== null && (
        <ImageLightbox src={blobUrl} alt={alt} labels={lightboxLabels} onClose={onCloseExpand} />
      )}
    </div>
  )
}

/** Render a Mermaid diagram via the shared isolated sandbox renderer and display it as an SVG image. */
export function MermaidPreview({
  code,
  rendererUrl,
  active,
  renderingLabel,
  expandLabel,
  lightboxLabels,
  expanded,
  onExpand,
  onCloseExpand,
  onSvgReady,
  onRenderError,
}: {
  readonly code: string
  readonly rendererUrl: string
  readonly active: boolean
  readonly renderingLabel: string
  readonly expandLabel: string
  readonly lightboxLabels: ImageLightboxLabels
  readonly expanded: boolean
  readonly onExpand: () => void
  readonly onCloseExpand: () => void
  readonly onSvgReady: (svg: string | null) => void
  readonly onRenderError: (message: string) => void
}): ReactNode {
  const dark = useDocumentDarkTheme()
  const [svg, setSvg] = useState<string | null>(null)
  const onSvgReadyRef = useRef(onSvgReady)
  const onRenderErrorRef = useRef(onRenderError)
  onSvgReadyRef.current = onSvgReady
  onRenderErrorRef.current = onRenderError

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setSvg(null)
    onSvgReadyRef.current(null)
    void renderMermaidInSandbox(rendererUrl, code, dark, controller.signal).then(
      (rendered) => {
        if (controller.signal.aborted) return
        setSvg(rendered)
        onSvgReadyRef.current(rendered)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        const message = error instanceof Error ? error.message : String(error)
        onRenderErrorRef.current(message)
      },
    )
    return () => { controller.abort() }
  }, [active, code, dark, rendererUrl])

  if (svg === null) {
    return (
      <div className={css.stage} data-code-preview-kind="mermaid" data-code-preview-state="loading">
        <span className={css.statusText} role="status">{renderingLabel}</span>
      </div>
    )
  }

  return (
    <SvgImagePreview
      svg={svg}
      alt="Mermaid diagram"
      expanded={expanded}
      expandLabel={expandLabel}
      lightboxLabels={lightboxLabels}
      onExpand={onExpand}
      onCloseExpand={onCloseExpand}
    />
  )
}

function HtmlSandboxIframe({
  code,
  sandboxUrl,
  dark,
  className,
  title,
  height,
  onResize,
  onError,
}: {
  readonly code: string
  readonly sandboxUrl: string
  readonly dark: boolean
  readonly className: string
  readonly title: string
  readonly height?: number | undefined
  readonly onResize?: ((height: number) => void) | undefined
  readonly onError?: ((message: string) => void) | undefined
}): ReactNode {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const channelRef = useRef<string>(createPreviewChannel())
  const onResizeRef = useRef(onResize)
  const onErrorRef = useRef(onError)
  onResizeRef.current = onResize
  onErrorRef.current = onError

  useEffect(() => {
    const channel = channelRef.current
    const onMessage = (event: MessageEvent): void => {
      const frameWindow = iframeRef.current?.contentWindow
      if (frameWindow === null || frameWindow === undefined || event.source !== frameWindow) return
      const data: unknown = event.data
      if (!data || typeof data !== 'object') return
      const record = data as Record<string, unknown>
      if (record.type === 'pi-html-sandbox:ready') {
        frameWindow.postMessage({ type: 'pi-html-sandbox:render', channel, html: code, dark }, '*')
        return
      }
      if (record.channel !== channel) return
      if (record.type === 'pi-html-sandbox:resize' && typeof record.height === 'number') {
        onResizeRef.current?.(clampPreviewHeight(record.height))
      } else if (record.type === 'pi-html-sandbox:error' && typeof record.message === 'string') {
        onErrorRef.current?.(record.message)
      }
    }
    window.addEventListener('message', onMessage)
    return () => { window.removeEventListener('message', onMessage) }
  }, [code, dark])

  return (
    <iframe
      ref={iframeRef}
      className={className}
      src={sandboxUrl}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      style={height === undefined ? undefined : { height: `${height}px` }}
    />
  )
}

function HtmlPreviewModal({
  code,
  sandboxUrl,
  dark,
  labels,
  onClose,
}: {
  readonly code: string
  readonly sandboxUrl: string
  readonly dark: boolean
  readonly labels: ImageLightboxLabels
  readonly onClose: () => void
}): ReactNode {
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const restoreRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      restoreRef.current?.focus()
    }
  }, [onClose])

  return createPortal(
    <div className={css.modalBackdrop} role="dialog" aria-modal="true" aria-label={labels.dialog}>
      <div className={css.modalMask} aria-hidden="true" onMouseDown={onClose} />
      <div className={css.modalPanel}>
        <div className={css.modalHeader}>
          <span>{labels.dialog}</span>
          <button ref={closeRef} type="button" className={css.modalClose} aria-label={labels.close} onClick={onClose}>
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>
        <HtmlSandboxIframe
          key={`modal-${dark ? 'dark' : 'light'}-${code.length}`}
          code={code}
          sandboxUrl={sandboxUrl}
          dark={dark}
          className={css.modalFrame}
          title={labels.dialog}
        />
      </div>
    </div>,
    document.body,
  )
}

/** Render an HTML code block inside an isolated, zero-network, opaque-origin sandbox iframe. */
export function HtmlPreview({
  code,
  sandboxUrl,
  reloadKey,
  expanded,
  lightboxLabels,
  onCloseExpand,
}: {
  readonly code: string
  readonly sandboxUrl: string
  readonly reloadKey: number
  readonly expanded: boolean
  readonly lightboxLabels: ImageLightboxLabels
  readonly onCloseExpand: () => void
}): ReactNode {
  const dark = useDocumentDarkTheme()
  const [height, setHeight] = useState(240)
  const renderKey = `${reloadKey}-${dark ? 'dark' : 'light'}-${code}`
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null)
  const runtimeError = errorState?.key === renderKey ? errorState.message : null
  const handleError = useCallback((message: string) => {
    setErrorState({ key: renderKey, message })
  }, [renderKey])

  return (
    <div className={css.htmlWrap} data-code-preview-kind="html">
      <HtmlSandboxIframe
        key={`${reloadKey}-${dark ? 'dark' : 'light'}`}
        code={code}
        sandboxUrl={sandboxUrl}
        dark={dark}
        className={css.htmlFrame}
        title={lightboxLabels.dialog}
        height={height}
        onResize={setHeight}
        onError={handleError}
      />
      {runtimeError !== null && (
        <div className={css.errorBanner} role="status">
          <IconWarningTriangleOutlineRegular size={14} />
          <span className={css.errorText} title={runtimeError}>{runtimeError}</span>
        </div>
      )}
      {expanded && (
        <HtmlPreviewModal
          code={code}
          sandboxUrl={sandboxUrl}
          dark={dark}
          labels={lightboxLabels}
          onClose={onCloseExpand}
        />
      )}
    </div>
  )
}

/** Inline banner shown above source code when a preview failed to render. */
export function PreviewErrorBanner({ label, detail }: { readonly label: string; readonly detail: string }): ReactNode {
  return (
    <div className={css.errorBanner} role="status" data-code-preview-error>
      <IconWarningTriangleOutlineRegular size={14} />
      <span className={css.errorText} title={detail}>{label}{detail ? `: ${detail}` : ''}</span>
    </div>
  )
}
