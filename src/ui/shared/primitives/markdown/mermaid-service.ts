/**
 * Single shared off-screen sandboxed Mermaid renderer client.
 *
 * Mermaid injects `<style>` elements during layout measurement (`getBBox`) and
 * into its SVG output. Running Mermaid inside one lazily-mounted opaque-origin
 * sandbox iframe (`/preview/mermaid-renderer`) keeps the parent document's strict
 * CSP untouched, prevents any Mermaid DOM pollution or XSS from reaching the host,
 * and returns pure SVG strings that render in the parent as inert `<img>` blobs.
 */

import { normalizeSvgForImg } from './code-preview-utils.ts'

const MAX_CACHE_ENTRIES = 64
const READY_TIMEOUT_MS = 15_000
const RENDER_TIMEOUT_MS = 10_000

interface PendingRender {
  readonly resolve: (svg: string) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

class MermaidSandboxClient {
  private readonly cache = new Map<string, string>()
  private iframe: HTMLIFrameElement | null = null
  private readyPromise: Promise<HTMLIFrameElement> | null = null
  private readonly pending = new Map<string, PendingRender>()
  private sequence = 0
  private messageListenerInstalled = false

  constructor(private readonly rendererUrl: string) {}

  private cacheKey(code: string, dark: boolean): string {
    return `${dark ? 'dark' : 'light'}:${code}`
  }

  private remember(key: string, svg: string): void {
    if (this.cache.has(key)) this.cache.delete(key)
    this.cache.set(key, svg)
    if (this.cache.size <= MAX_CACHE_ENTRIES) return
    const oldest = this.cache.keys().next().value
    if (oldest !== undefined) this.cache.delete(oldest)
  }

  private handleMessage = (event: MessageEvent): void => {
    if (this.iframe === null || event.source !== this.iframe.contentWindow) return
    const data: unknown = event.data
    if (!data || typeof data !== 'object') return
    const record = data as Record<string, unknown>
    if (record.type === 'pi-mermaid:result' && typeof record.id === 'string' && typeof record.svg === 'string') {
      const entry = this.pending.get(record.id)
      if (entry === undefined) return
      clearTimeout(entry.timer)
      this.pending.delete(record.id)
      entry.resolve(normalizeSvgForImg(record.svg))
      return
    }
    if (record.type === 'pi-mermaid:error' && typeof record.id === 'string') {
      const entry = this.pending.get(record.id)
      if (entry === undefined) return
      clearTimeout(entry.timer)
      this.pending.delete(record.id)
      entry.reject(new Error(typeof record.message === 'string' ? record.message : 'Mermaid render failed'))
    }
  }

  private reset(reason: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(reason)
    }
    this.pending.clear()
    this.readyPromise = null
    if (this.iframe !== null) {
      this.iframe.remove()
      this.iframe = null
    }
  }

  private ensureFrame(): Promise<HTMLIFrameElement> {
    if (this.readyPromise !== null) return this.readyPromise
    if (!this.messageListenerInstalled) {
      window.addEventListener('message', this.handleMessage)
      this.messageListenerInstalled = true
    }
    const iframe = document.createElement('iframe')
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.setAttribute('referrerpolicy', 'no-referrer')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.setAttribute('tabindex', '-1')
    iframe.setAttribute('data-pi-mermaid-sandbox', 'true')
    // Must stay laid out (not display:none) so SVG getBBox() measures real geometry.
    iframe.style.position = 'fixed'
    iframe.style.left = '-10000px'
    iframe.style.top = '0'
    iframe.style.width = '1200px'
    iframe.style.height = '800px'
    iframe.style.visibility = 'hidden'
    iframe.style.pointerEvents = 'none'
    iframe.style.border = '0'
    iframe.src = this.rendererUrl
    this.iframe = iframe

    this.readyPromise = new Promise<HTMLIFrameElement>((resolve, reject) => {
      const timer = setTimeout(() => {
        window.removeEventListener('message', onReady)
        const error = new Error('Mermaid renderer timed out while initializing')
        this.reset(error)
        reject(error)
      }, READY_TIMEOUT_MS)

      const onReady = (event: MessageEvent): void => {
        if (event.source !== iframe.contentWindow) return
        const data: unknown = event.data
        if (!data || typeof data !== 'object') return
        if ((data as Record<string, unknown>).type !== 'pi-mermaid:ready') return
        clearTimeout(timer)
        window.removeEventListener('message', onReady)
        resolve(iframe)
      }

      window.addEventListener('message', onReady)
      document.body.appendChild(iframe)
    })

    return this.readyPromise
  }

  async render(code: string, dark: boolean, signal?: AbortSignal): Promise<string> {
    const key = this.cacheKey(code, dark)
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    if (signal?.aborted) throw new Error('Aborted')

    const iframe = await this.ensureFrame()
    if (signal?.aborted) throw new Error('Aborted')
    const target = iframe.contentWindow
    if (target === null) {
      this.reset(new Error('Mermaid renderer frame unavailable'))
      throw new Error('Mermaid renderer frame unavailable')
    }

    const id = `m-${++this.sequence}`
    const svg = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const error = new Error('Mermaid diagram render timed out')
        this.reset(error)
        reject(error)
      }, RENDER_TIMEOUT_MS)

      const onAbort = (): void => {
        if (!this.pending.has(id)) return
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error('Aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
        timer,
      })

      target.postMessage({ type: 'pi-mermaid:render', id, code, dark }, '*')
    })

    this.remember(key, svg)
    return svg
  }
}

const clients = new Map<string, MermaidSandboxClient>()

/** Render a Mermaid diagram via the shared lazy sandbox iframe for `rendererUrl`. */
export function renderMermaidInSandbox(
  rendererUrl: string,
  code: string,
  dark: boolean,
  signal?: AbortSignal,
): Promise<string> {
  let client = clients.get(rendererUrl)
  if (client === undefined) {
    client = new MermaidSandboxClient(rendererUrl)
    clients.set(rendererUrl, client)
  }
  return client.render(code, dark, signal)
}
