import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { withinDialogFocusScope } from './dialog-focus-scope.ts'

/** Focus containment for the topmost dialog; nested dialogs keep their own Escape. */
export function useDialogFocus(ref: RefObject<HTMLElement | null>, open: boolean, onClose: () => void) {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return
    const previous = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null
    const controls = () => [...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
      .filter(node => node.tabIndex >= 0 && !node.matches(':disabled') && node.getClientRects().length > 0)
    ;(dialog.querySelector<HTMLElement>('[data-sidebar-toggle]') ?? controls()[0] ?? dialog).focus()
    const onKey = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[aria-modal="true"]')
      if (dialogs[dialogs.length - 1] !== dialog) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(); return }
      if (event.key !== 'Tab') return
      const items = controls()
      const first = items[0] ?? dialog
      const last = items.at(-1) ?? dialog
      if (event.shiftKey && (document.activeElement === first || !withinDialogFocusScope(dialog, document.activeElement))) {
        event.preventDefault(); last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || !withinDialogFocusScope(dialog, document.activeElement))) {
        event.preventDefault(); first.focus()
      }
    }
    const onFocus = (event: FocusEvent) => {
      const dialogs = document.querySelectorAll('[aria-modal="true"]')
      if (dialogs[dialogs.length - 1] === dialog && !withinDialogFocusScope(dialog, event.target as Node)) (controls()[0] ?? dialog).focus()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('focusin', onFocus)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('focusin', onFocus)
      if (previous?.isConnected && previous.getClientRects().length > 0) previous.focus()
      else document.querySelector<HTMLElement>('[data-sidebar-toggle]')?.focus()
    }
  }, [ref, open])
}
