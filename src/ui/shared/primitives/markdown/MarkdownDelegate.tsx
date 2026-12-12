/** Consumer-owned navigation for Markdown links. */
import { createContext, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import type { ImageLightboxLabels } from '../ImageLightbox.tsx'

/**
 * Handle one sanitized absolute HTTP(S) URL selected from Markdown.
 * @param href - destination URL.
 */
export type MarkdownExternalLinkHandler = (href: string) => void

/** Host-provided isolated sandbox URLs for rendering HTML and Mermaid code blocks. */
export interface MarkdownCodePreviewConfig {
  /** Sandboxed HTML preview endpoint served with an isolated CSP (e.g. `/preview/html-sandbox`). */
  readonly htmlSandboxUrl?: string | undefined
  /** Shared off-screen Mermaid renderer endpoint served with an isolated CSP (e.g. `/preview/mermaid-renderer`). */
  readonly mermaidRendererUrl?: string | undefined
}

/** Navigation capabilities supplied by the nearest Markdown owner. */
export interface MarkdownDelegate {
  /** Image previews for decoded local paths in this owner's workspace. */
  readonly fileImages?: {
    resolve: (path: string) => string | undefined
    labels: ImageLightboxLabels & { open: string; loading: string; failed: string }
  } | undefined
  /** Ordinary HTTP(S) activation; absent handlers retain native anchor behavior. */
  readonly openExternalLink?: MarkdownExternalLinkHandler | undefined
  /**
   * Open a decoded local destination from settled Markdown; absent handlers leave plain text.
   * @param path - Absolute or workspace-relative file path.
   * @param options - First line to reveal when the destination specifies a line or range.
   */
  readonly openFile?: ((path: string, options?: { line?: number }) => void) | undefined
  /** Sandboxed endpoints for rendering HTML and Mermaid fenced code blocks. */
  readonly codePreview?: MarkdownCodePreviewConfig | undefined
}

const MarkdownDelegateContext = createContext<MarkdownDelegate>({})

/** Props for one Markdown navigation scope. */
export interface MarkdownDelegateProviderProps extends MarkdownDelegate {
  readonly children: ReactNode
}

/**
 * Scope Markdown navigation without threading callbacks through renderers.
 * Nested providers replace the enclosing capabilities. Handler changes reach cached links.
 * @param props - Child tree and its file and HTTP(S) link handlers.
 * @returns the scoped child tree.
 */
export function MarkdownDelegateProvider({
  children,
  openExternalLink,
  openFile,
  fileImages,
  codePreview,
}: MarkdownDelegateProviderProps): ReactNode {
  const delegate = useMemo(
    () => ({ openExternalLink, openFile, fileImages, codePreview }),
    [openExternalLink, openFile, fileImages, codePreview],
  )
  return (
    <MarkdownDelegateContext.Provider value={delegate}>
      {children}
    </MarkdownDelegateContext.Provider>
  )
}

/**
 * Read the nearest Markdown navigation capabilities.
 * @returns Owner callbacks, or an empty delegate outside a provider.
 */
export function useMarkdownDelegate(): MarkdownDelegate {
  return useContext(MarkdownDelegateContext)
}
