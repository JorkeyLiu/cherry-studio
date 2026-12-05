import { useAppSelector } from '@renderer/store'
import { getMessageSelectionRoot, isMessageSelectionRoot } from '@renderer/utils/messageSelectionFocus'
import { useEffect, useRef } from 'react'

export interface UseEditModeFocusHandoffOptions {
  /** Live island expansion (collapsed hands back to the island container). */
  isExpandedRef: { current: boolean }
  /** The composer editing surface, with optional focus options. */
  focusTextarea: (options?: { preventScroll?: boolean }) => void
  islandRef: React.RefObject<HTMLDivElement | null>
  /**
   * Cancels a pending pointer-driven editing preparation. An explicit mode
   * exit owns the next focus handoff, so a preparation queued before it must
   * not steal it back afterwards.
   */
  cancelPendingPrepare?: () => void
}

/**
 * The ONE feature-level focus lifecycle of edit mode.
 *
 * Semantics: the mode decides the default region, an explicit user action
 * decides the current focus, and the selection only decides what a command
 * applies to. So this hook moves focus exactly on a mode TRANSITION and never
 * on selection changes:
 *
 * - Entering (toolbar, Mod+E, any entry): hand focus to the message-selection
 *   root, which also releases the composer. This holds with zero selection, so
 *   message keyboard navigation works immediately.
 * - Leaving: the composer gets focus back only when the message-selection
 *   region owns focus or nothing owns it at all (body/detached focus) —
 *   expanded to the textarea, collapsed to the island container. A real
 *   editor, overlay or other functional area keeps the focus the user gave
 *   it.
 *
 * Mounting with the mode already on (route change, remount) is not an intent to
 * take focus: the previous value is seeded from the first render, so only a
 * real transition acts. No timers, no retries, no observers.
 */
export function useEditModeFocusHandoff({
  isExpandedRef,
  focusTextarea,
  islandRef,
  cancelPendingPrepare
}: UseEditModeFocusHandoffOptions): void {
  const isEditMode = useAppSelector((state) => state.editMode.enabled)
  const previousEnabledRef = useRef(isEditMode)

  useEffect(() => {
    const previous = previousEnabledRef.current
    previousEnabledRef.current = isEditMode
    if (previous === isEditMode) return

    if (isEditMode) {
      getMessageSelectionRoot()?.focus({ preventScroll: true })
      return
    }

    const active = document.activeElement instanceof Element ? document.activeElement : null
    // Only the region itself, or nobody at all, may be handed back. A real
    // editor, overlay or other control is an owner of its own.
    const regionOwnsFocus = isMessageSelectionRoot(active)
    const noOwner = active === null || active === document.body
    if (!regionOwnsFocus && !noOwner) return
    // This handoff owns the next focus move: a preparation queued by the
    // pointer interaction that left the mode must not take focus back.
    cancelPendingPrepare?.()
    if (isExpandedRef.current) {
      focusTextarea({ preventScroll: true })
      return
    }
    islandRef.current?.focus({ preventScroll: true })
  }, [isEditMode, isExpandedRef, focusTextarea, islandRef, cancelPendingPrepare])
}
