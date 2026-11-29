import { type MarkedKeyboardEvent, TOOL_POPOVER_ESCAPE_CONSUMED } from '@renderer/utils/toolPopoverEscape'
import { useEffect } from 'react'

/**
 * Shared Escape dismissal for controlled popovers.
 *
 * Single-Escape ownership contract (see `@renderer/utils/toolPopoverEscape`):
 * window capture phase, IME composition (`isComposing`/keyCode 229) owns
 * Escape first, one Escape closes exactly one popover via the cooperating
 * marker, no `preventDefault`/`stopPropagation` so unrelated handlers and
 * the edit-mode bubble layer are unaffected.
 *
 * Consumers: Inputbar `ToolPopover` shell, `InputbarSettings`, and the
 * navbar `SettingsButton` all share this hook.
 */
export function usePopoverEscape(open: boolean, onOpenChange: (open: boolean) => void): void {
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      // IME composition owns Escape first: never dismiss while composing.
      if (e.isComposing) return
      if (e.keyCode === 229) return
      if (e.key === 'Escape' || e.key === 'Esc') {
        // A cooperating Escape already consumed by another open popover on
        // this same event owns it: one Escape closes one popover only.
        if ((e as MarkedKeyboardEvent)[TOOL_POPOVER_ESCAPE_CONSUMED]) return
        onOpenChange(false)
        // Capture-phase consumed marker for the edit-mode Escape layer
        // (useClipboardKeyboard): one Escape closes the popover only and must
        // not simultaneously clear selection or exit edit mode. No
        // preventDefault/stopPropagation so unrelated handlers are unaffected.
        ;(e as MarkedKeyboardEvent)[TOOL_POPOVER_ESCAPE_CONSUMED] = true
      }
    }
    // Capture phase: runs before the edit-mode bubble-phase listener
    // regardless of mount/registration order.
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [open, onOpenChange])
}
