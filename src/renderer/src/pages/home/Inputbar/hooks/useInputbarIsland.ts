import { isMessageSelectionRoot, MESSAGE_SELECTION_ROOT_ATTRIBUTE } from '@renderer/utils/messageSelectionFocus'
import { hasVisibleOverlay } from '@renderer/utils/overlayVisibility'
import {
  INPUTBAR_ISLAND_ESCAPE_RESERVED,
  type MarkedKeyboardEvent,
  TOOL_POPOVER_ESCAPE_CONSUMED
} from '@renderer/utils/toolPopoverEscape'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

const INTERACTIVE_OVERLAY_SELECTOR =
  '.ant-popover, .ant-dropdown, .ant-select-dropdown, .ant-picker-dropdown, .ant-tooltip, .ant-modal-root, .ant-modal-wrap, .ant-drawer, .topview-fullscreen-container'

const CONTENT_SEARCH_SELECTOR = '[data-testid="content-search-host"]'

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"], .cm-editor'

// Pointer-landed controls whose own click/overlay lifecycle owns the next
// focus move. The pointerup path never preempts them; the idle-ready path
// hands back only after they settle.
const POINTER_OWNED_CONTROL_SELECTOR =
  'button, a[href], [role="button"], [role="menuitem"], [role="option"], input, select, textarea, label, summary'

// The edit-mode action bar is a functional surface of the same interaction:
// its X exits the mode and hands focus back deliberately. Interacting with it
// is not an outside-click intent to leave the composer, so neither the
// outside-click collapse nor the blur-capture collapse treats it as leaving.
const EDIT_MODE_ACTION_BAR_SELECTOR = '[data-testid="edit-mode-action-bar"]'

function isEditableElement(el: Element | null): boolean {
  if (!el) return false
  if (el instanceof HTMLElement && el.isContentEditable) return true
  return Boolean(el.closest(EDITABLE_SELECTOR))
}

function hasContentSearch(): boolean {
  return Boolean(document.querySelector(CONTENT_SEARCH_SELECTOR))
}

// A non-collapsed document selection means the user is reading/selecting text:
// the composer must not take focus away from that.
function hasOutsideSelection(): boolean {
  const selection = window.getSelection?.()
  return Boolean(selection && selection.rangeCount > 0 && !selection.isCollapsed)
}

// The nearest explicit `user-select` on the way up decides whether a press
// landed on selectable text: `text` opts back in, `none` (the global canvas
// default) does not.
function isSelectableTextElement(el: Element): boolean {
  for (let node: Element | null = el; node; node = node.parentElement) {
    const value = window.getComputedStyle(node).userSelect
    if (value === 'text') return true
    if (value === 'none') return false
  }
  return false
}

export interface UseInputbarIslandOptions {
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  /**
   * The session/island has settled its initial state. Exactly one focus
   * preparation may run for this readiness edge, and only while the window is
   * foreground; a background window waits for its real activation.
   */
  focusPreparationReady?: boolean
  focusTextarea: (options?: { preventScroll?: boolean }) => void
  resizeTextArea: (force?: boolean) => void
  islandRef: React.RefObject<HTMLDivElement | null>
  capsuleRef: React.RefObject<HTMLDivElement | null>
}

export function useInputbarIsland({
  expanded,
  onExpandedChange,
  focusPreparationReady = false,
  focusTextarea,
  resizeTextArea,
  islandRef,
  capsuleRef
}: UseInputbarIslandOptions) {
  const [internalExpanded, setInternalExpanded] = useState(true)
  const isControlled = expanded !== undefined
  const isExpanded = isControlled ? expanded : internalExpanded
  const isExpandedRef = useRef(isExpanded)
  isExpandedRef.current = isExpanded

  const pointerDownInsideRef = useRef(false)
  // IME composition ownership. Set by the editing surface's own
  // compositionstart/end, read by the collapsed Space/Enter guard and the
  // expanded send path so a composition-committing key is never treated as
  // "expand" or "send".
  const isComposingRef = useRef(false)

  const setExpanded = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setInternalExpanded(next)
      }
      onExpandedChange?.(next)
    },
    [isControlled, onExpandedChange]
  )

  const focusEditingSurface = useCallback(() => {
    const active = document.activeElement instanceof Element ? document.activeElement : null
    // Never re-focus an editing surface that already owns focus: a redundant
    // focus() during composition can reset the IME.
    if (active && isEditableElement(active) && islandRef.current?.contains(active)) return
    focusTextarea()
  }, [focusTextarea, islandRef])

  const expandAndFocus = useCallback(() => {
    setExpanded(true)
    requestAnimationFrame(() => {
      resizeTextArea()
      focusEditingSurface()
    })
  }, [focusEditingSurface, resizeTextArea, setExpanded])

  // Lifetime of the primary pointer press that is still down. A press is a
  // text-selection gesture until it is released: the reading canvas is
  // selectable text, and a drag is still building a document text selection
  // whose first frames have no non-collapsed range at all. Automatic focus
  // preparation must not run inside that window, or the caret lands in the
  // composer and destroys the selection the user is making before they see
  // it. Deliberately NOT `pointerIntentRef`: that one records the modality of
  // a *landed* press for focus handback (Escape never clears it), while this
  // one is a lifetime with a matching release. A press landing on the island's
  // own editing surface still focuses it natively and never routes through
  // preparation.
  const primaryPressPointerIdRef = useRef<number | null>(null)

  // The document selection as it stood when the live press landed. It is the
  // baseline that separates a selection this press is *building* (it changed)
  // from one that merely *pre-dates* it (it is identical): only the latter may
  // be dismissed by a blank-canvas release (see the release path below).
  const pressStartSelectionRef = useRef<{
    anchorNode: Node | null
    anchorOffset: number
    focusNode: Node | null
    focusOffset: number
    collapsed: boolean
    rangeCount: number
  } | null>(null)

  // Focus preparation, never focus stealing: the collapsed island's real
  // textarea is the editing surface, so it may take focus only when nothing
  // else owns it (body / no focus / the island itself, including the chrome
  // right after collapse), the window is focused, no overlay, popover, content
  // search or text selection is active. This is what makes the first IME key
  // land in the same textarea natively: no keydown-time focus handoff exists.
  const prepareEditingFocus = useCallback(() => {
    if (isExpandedRef.current) return
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return
    // A primary press that is still down owns the interaction (see
    // `primaryPressPointerIdRef`): the drag may be building a document text
    // selection whose first frames are still collapsed, so preparing the
    // editing surface here would collapse the selection the user is making.
    // Evaluation resumes on the real release edge, never on a timer or retry.
    if (primaryPressPointerIdRef.current !== null) return
    if (hasVisibleOverlay() || hasContentSearch()) return
    if (hasOutsideSelection()) return
    const active = document.activeElement instanceof Element ? document.activeElement : null
    // Unowned focus only. Buttons, inputs, editors, overlays and the reading
    // selection keep their ownership.
    if (active && active !== document.body && !islandRef.current?.contains(active)) return
    focusEditingSurface()
  }, [focusEditingSurface, islandRef])

  // Startup readiness: the settled island prepares its real editing surface
  // once when the window is already foreground (a focus event that fired
  // before this listener was mounted leaves no trace). prepareEditingFocus
  // owns every guard: it only focuses, keeps the expanded/collapsed state,
  // waits for a real activation in the background, and respects an existing
  // owner/overlay/selection. No polling and no retry: one evaluation per
  // readiness edge.
  useEffect(() => {
    if (!focusPreparationReady) return
    prepareEditingFocus()
  }, [focusPreparationReady, prepareEditingFocus])

  // Last island element that owned focus. Collapsing makes the chrome inert,
  // and the browser drops focus to body before any effect can read it; this
  // record is what lets ONE mechanism hand focus back to the same textarea for
  // every collapse path (Escape, outside click, and Inputbar's accepted-send
  // handover, which sets isExpanded directly and never calls collapse()).
  // Focus moved to a real outside element clears it, so an external owner is
  // never reclaimed.
  const lastIslandFocusRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (islandRef.current?.contains(target)) {
        lastIslandFocusRef.current = target instanceof HTMLElement ? target : null
        return
      }
      // An inert-induced release lands on body: that is not a new owner.
      if (target !== document.body) lastIslandFocusRef.current = null
    }
    document.addEventListener('focusin', handleFocusIn)
    return () => document.removeEventListener('focusin', handleFocusIn)
  }, [islandRef])

  // Visual-only expansion driven by real editing intent. Never moves focus,
  // never replaces the DOM node, never replays the character: the browser/IME
  // delivers it to the same textarea and this only un-hides the plate.
  const expandForEditing = useCallback(() => {
    if (isExpandedRef.current) return
    setExpanded(true)
    requestAnimationFrame(() => resizeTextArea())
  }, [resizeTextArea, setExpanded])

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true
    expandForEditing()
  }, [expandForEditing])

  const handleCompositionEnd = useCallback(() => {
    isComposingRef.current = false
    requestAnimationFrame(() => resizeTextArea())
  }, [resizeTextArea])

  // beforeinput/input cover every real edit (typing, paste, delete, IME
  // updates) without ever consuming it.
  const handleEditingIntent = useCallback(() => {
    expandForEditing()
  }, [expandForEditing])

  // Collapse handoff focus restore. Deliberately narrower than
  // prepareEditingFocus's overlay guard: the tracked owner already proves the
  // island owned focus (an overlay's content lives outside the island and
  // would have cleared it), so a merely visible tooltip must not block the
  // handoff. Never steals from a real external owner or a text selection.
  const restoreEditingFocus = useCallback(() => {
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return
    if (hasOutsideSelection()) return
    const active = document.activeElement instanceof Element ? document.activeElement : null
    if (active && active !== document.body && !islandRef.current?.contains(active)) return
    focusEditingSurface()
  }, [focusEditingSurface, islandRef])

  // Collapse handoff: an intentional collapse (Escape on chrome, accepted send)
  // hands focus back to the editing surface when nothing external owns it.
  // `owner.isConnected` is deliberately NOT the ownership test: the send button
  // is replaced by the stop button on send, so the tracked owner disconnects
  // while the island still owns the interaction. restoreEditingFocus refuses
  // any real external focus/overlay/selection that took over in the meantime,
  // and an editable owner (the textarea itself) is never re-focused (IME).
  const wasExpandedRef = useRef(isExpanded)
  useLayoutEffect(() => {
    const wasExpanded = wasExpandedRef.current
    wasExpandedRef.current = isExpanded
    if (!wasExpanded || isExpanded) return
    const owner = lastIslandFocusRef.current
    lastIslandFocusRef.current = null
    if (owner && isEditableElement(owner)) return
    restoreEditingFocus()
  }, [isExpanded, restoreEditingFocus])

  // The press listener. Details of the lifetime are documented on the ref.
  useEffect(() => {
    // Window capture: this runs before every document-level island handler, so
    // the gesture is already settled when the island's own release-time
    // preparation evaluates (a real release permits preparation again).
    const handlePress = (event: PointerEvent) => {
      if (event.button !== 0 || event.isPrimary === false) return
      // Only a real primary pointer press defines the gesture: a synthetic
      // event without a pointer id has no matching release to end it.
      if (typeof event.pointerId !== 'number') return
      if (primaryPressPointerIdRef.current !== null) return
      primaryPressPointerIdRef.current = event.pointerId
      // Baseline for the release decision: a selection this press builds will
      // differ from this snapshot; one that merely pre-dates it will not.
      const selection = window.getSelection?.()
      pressStartSelectionRef.current = selection
        ? {
            anchorNode: selection.anchorNode,
            anchorOffset: selection.anchorOffset,
            focusNode: selection.focusNode,
            focusOffset: selection.focusOffset,
            collapsed: selection.isCollapsed,
            rangeCount: selection.rangeCount
          }
        : null
    }
    const handleRelease = (event: PointerEvent) => {
      if (primaryPressPointerIdRef.current !== event.pointerId) return
      primaryPressPointerIdRef.current = null
      // The snapshot deliberately survives this listener: the document-level
      // release handler below consumes it next (window capture runs first),
      // and every other end of the press (blur/hidden/unmount) clears it via
      // `clearPress`.
    }
    // A swallowed release must never leave preparation permanently disabled:
    // losing WINDOW focus (Cmd+Tab, a modal OS surface) or the document going
    // hidden ends the press for every later reader. The window blur listener
    // is deliberately bubble-phase with no capture: capture traverses every
    // ancestor even for a non-bubbling event, so a capturing listener would
    // also fire for the press's own native blurs (the composer losing focus
    // to the reading canvas). Those are what the gesture does, not its end.
    const clearPress = () => {
      primaryPressPointerIdRef.current = null
      pressStartSelectionRef.current = null
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') clearPress()
    }
    window.addEventListener('pointerdown', handlePress, true)
    window.addEventListener('pointerup', handleRelease, true)
    window.addEventListener('pointercancel', handleRelease, true)
    window.addEventListener('blur', clearPress)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      // Unmount ends any press: no stale "still dragging" state survives a
      // remount of the island.
      clearPress()
      window.removeEventListener('pointerdown', handlePress, true)
      window.removeEventListener('pointerup', handleRelease, true)
      window.removeEventListener('pointercancel', handleRelease, true)
      window.removeEventListener('blur', clearPress)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [])

  // Pointer vs keyboard modality, mirroring the central policy's rule (Escape
  // is a dismissal and never clears pointer ownership): only pointer-landed
  // focus releases may hand focus back; Tab and other keyboard navigation keep
  // their own target.
  const pointerIntentRef = useRef(false)
  // Idle-ready preparation state, shared by the pointer-intent listener (which
  // clears an explicit handoff's priority) and the idle-ready effect below.
  const prepareFrameRef = useRef(0)
  const prepareSuppressedRef = useRef(false)
  useEffect(() => {
    const onPointerDown = () => {
      pointerIntentRef.current = true
      // A real pointer interaction ends the previous handoff's priority.
      prepareSuppressedRef.current = false
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' && event.key !== 'Esc') pointerIntentRef.current = false
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [])

  // Idle-ready: one rAF per focus release/click, no polling and no timeout
  // chain. The central policy releases a pointer-landed non-editable control
  // after its click settles (and after a popover closes); when nothing else
  // owns focus the collapsed editing surface becomes ready. It only focuses:
  // it never expands, never reopens a dismissed popover and never re-triggers
  // the released control.
  //
  // An explicit focus handoff (edit-mode exit) has priority over this
  // preparation: it cancels the pending frame and drops the next evaluation,
  // so a stale pointer intent cannot move focus away from the handoff target.
  // The next pointer interaction clears the priority.
  const cancelPendingEditingPreparation = useCallback(() => {
    prepareSuppressedRef.current = true
    if (prepareFrameRef.current) {
      cancelAnimationFrame(prepareFrameRef.current)
      prepareFrameRef.current = 0
    }
  }, [])
  useEffect(() => {
    const evaluate = () => {
      prepareFrameRef.current = 0
      if (prepareSuppressedRef.current) {
        prepareSuppressedRef.current = false
        return
      }
      if (isExpandedRef.current) return
      prepareEditingFocus()
    }
    const schedule = () => {
      if (!pointerIntentRef.current) return
      if (prepareFrameRef.current) cancelAnimationFrame(prepareFrameRef.current)
      prepareFrameRef.current = requestAnimationFrame(evaluate)
    }
    document.addEventListener('focusout', schedule)
    document.addEventListener('click', schedule)
    return () => {
      document.removeEventListener('focusout', schedule)
      document.removeEventListener('click', schedule)
      if (prepareFrameRef.current) cancelAnimationFrame(prepareFrameRef.current)
    }
  }, [prepareEditingFocus])

  // Collapsed Space/Enter guard, capture phase on the island root: it runs
  // before the textarea's own send/newline handler. While the IME is composing
  // (or the key is the IME process key) the key belongs to the IME candidate
  // selection and is left untouched.
  const handleCollapsedKeyDownCapture = useCallback(
    (event: React.KeyboardEvent) => {
      if (isExpandedRef.current) return
      if (isComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
      const isSpace = event.key === ' ' || event.code === 'Space'
      const isEnter = event.key === 'Enter'
      if (!isSpace && !isEnter) return
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (hasVisibleOverlay() || hasContentSearch()) return
      const target = event.target instanceof Element ? event.target : null
      // Only the editing surface's own keys: a real control keeps its own.
      if (!isEditableElement(target)) return
      event.preventDefault()
      event.stopPropagation()
      expandAndFocus()
    },
    [expandAndFocus]
  )

  const collapse = useCallback(
    (options?: { blurActive?: boolean }) => {
      setExpanded(false)
      if (options?.blurActive) {
        const active = document.activeElement
        if (active instanceof HTMLElement && islandRef.current?.contains(active)) {
          active.blur()
        }
      }
    },
    [islandRef, setExpanded]
  )

  // Intent-based outside click detection: clicking inside the island or an
  // open portal overlay keeps the composer expanded; clicking outside onto the
  // message canvas or sidebar collapses it.
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      const insideIsland = Boolean(target && islandRef.current?.contains(target))
      const insideOverlay = Boolean(target && target.closest(INTERACTIVE_OVERLAY_SELECTOR))
      pointerDownInsideRef.current = insideIsland || insideOverlay
      if (!isExpandedRef.current) return

      if (insideIsland || insideOverlay) return
      if (target && target.closest(CONTENT_SEARCH_SELECTOR)) return
      // The edit-mode action bar is not an outside intent (see the selector).
      if (target && target.closest(EDIT_MODE_ACTION_BAR_SELECTOR)) return
      // If an AntD popover/dropdown is open, let this outside click dismiss
      // the popover first rather than collapsing the whole composer at once.
      if (hasVisibleOverlay()) return
      collapse()
    }

    // Pointer release of a non-control surface (reading canvas) is the safe
    // moment to make the collapsed editing surface ready. Controls are left to
    // their own click/overlay lifecycle (idle-ready), so a popover that the
    // click is about to open is never preempted.
    const handlePointerUp = (event: PointerEvent) => {
      requestAnimationFrame(() => {
        pointerDownInsideRef.current = false
      })
      // Consume the press baseline before any early return, so a stale
      // snapshot can never be read by a later, unrelated release.
      const snapshot = pressStartSelectionRef.current
      pressStartSelectionRef.current = null
      if (isExpandedRef.current) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest(POINTER_OWNED_CONTROL_SELECTOR)) return
      // Dismiss a pre-existing selection this press left untouched on blank
      // canvas. Only a real release dismisses: a cancel is not a click-away.
      // The island's own surfaces are never blank-canvas releases.
      if (
        event.type === 'pointerup' &&
        target &&
        snapshot &&
        !snapshot.collapsed &&
        snapshot.rangeCount > 0 &&
        !islandRef.current?.contains(target) &&
        !target.closest(INTERACTIVE_OVERLAY_SELECTOR) &&
        !target.closest(CONTENT_SEARCH_SELECTOR) &&
        !target.closest(EDIT_MODE_ACTION_BAR_SELECTOR) &&
        !isMessageSelectionRoot(target.closest(`[${MESSAGE_SELECTION_ROOT_ATTRIBUTE}="true"]`)) &&
        !isSelectableTextElement(target)
      ) {
        const selection = window.getSelection?.()
        if (
          selection &&
          selection.rangeCount > 0 &&
          !selection.isCollapsed &&
          selection.anchorNode === snapshot.anchorNode &&
          selection.anchorOffset === snapshot.anchorOffset &&
          selection.focusNode === snapshot.focusNode &&
          selection.focusOffset === snapshot.focusOffset
        ) {
          // The browser does not collapse a range for a mousedown on a
          // non-selectable, non-focusable canvas, so the pre-existing range
          // would block preparation forever. This press neither built nor
          // touched it, so dismissing it here is the click-away the native
          // path omitted; the preparation below and on the following
          // focus-release frame then proceeds as if no selection existed.
          selection.removeAllRanges()
        }
      }
      prepareEditingFocus()
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('pointerup', handlePointerUp, true)
    document.addEventListener('pointercancel', handlePointerUp, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('pointerup', handlePointerUp, true)
      document.removeEventListener('pointercancel', handlePointerUp, true)
    }
  }, [collapse, islandRef, prepareEditingFocus])

  // Window/page regain: when the island is collapsed and nothing else owns
  // focus, re-arm the editing surface so typing (including the first IME key)
  // works immediately.
  useEffect(() => {
    const onWindowFocus = () => {
      if (!isExpandedRef.current) prepareEditingFocus()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') onWindowFocus()
    }
    window.addEventListener('focus', onWindowFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', onWindowFocus)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [prepareEditingFocus])

  // Intent-based blur capture: covers keyboard Tab leaving the island without
  // collapsing when focus moves to an internal control, a portal overlay, or
  // another OS window (Cmd+Tab).
  const handleIslandBlurCapture = useCallback(() => {
    requestAnimationFrame(() => {
      if (!isExpandedRef.current) return
      if (pointerDownInsideRef.current) return
      if (typeof document.hasFocus === 'function' && !document.hasFocus()) return

      const active = document.activeElement instanceof Element ? document.activeElement : null
      if (
        active &&
        (islandRef.current?.contains(active) ||
          active.closest(INTERACTIVE_OVERLAY_SELECTOR) ||
          active.closest(EDIT_MODE_ACTION_BAR_SELECTOR))
      ) {
        return
      }
      if (hasVisibleOverlay()) return
      // A deliberate handoff to the message-selection root is not leaving
      // the composer: in edit mode the region is an explicit functional focus
      // owner, so blur to it must not collapse the island.
      if (isMessageSelectionRoot(active)) return
      // Focus released to nowhere (dismissal-driven trigger blur lands on
      // body) is not an intent to leave the composer — only a real focus move
      // to an outside element (e.g. Tab away) collapses.
      if (!active || active === document.body) return
      collapse()
    })
  }, [collapse, islandRef])

  // Keyboard shortcuts:
  // - Expanded: Escape (after IME / ToolPopover / ContentSearch / modal guards) collapses.
  // - Collapsed: plain Space / Enter expands. Ordinary non-editable focus
  //   (buttons, triggers) never blocks it — only a real editing target,
  //   an open overlay, IME/composition, repeat, or modifiers do.
  useEffect(() => {
    // Shared Escape-collapse predicate for the capture reservation and the
    // bubble action below. Both phases apply identical guards so the island
    // reserves exactly the events it will collapse on — never suppressing
    // the edit-mode layer otherwise. The popover marker is deliberately NOT
    // read here: popover-vs-island capture order is unreliable, so the
    // island always reserves and yields to a popover owner at bubble time.
    const shouldCollapseOnEscape = (event: KeyboardEvent): boolean => {
      if (event.key !== 'Escape' && event.key !== 'Esc') return false
      if (event.isComposing || event.keyCode === 229) return false
      if (!isExpandedRef.current) return false
      if (hasVisibleOverlay() || hasContentSearch()) return false
      const active = document.activeElement instanceof Element ? document.activeElement : null
      if (active && !islandRef.current?.contains(active) && isEditableElement(active)) return false
      return true
    }
    // Capture-phase reservation: runs before every window bubble listener
    // regardless of registration order, so the edit-mode layer always sees
    // it. Never preventDefault / stopPropagation here: target handlers run
    // after capture and must stay unaffected.
    const handleKeyDownCapture = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (!shouldCollapseOnEscape(event)) return
      ;(event as MarkedKeyboardEvent)[INPUTBAR_ISLAND_ESCAPE_RESERVED] = true
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.isComposing || event.keyCode === 229) return
      if (isExpandedRef.current) {
        if (event.key !== 'Escape' && event.key !== 'Esc') return
        // A popover-owned Escape (capture marker) closes the popover only:
        // this reservation yields even though capture already reserved it.
        if ((event as MarkedKeyboardEvent)[TOOL_POPOVER_ESCAPE_CONSUMED]) return
        if (!shouldCollapseOnEscape(event)) return
        event.preventDefault()
        // Focus is deliberately kept: the collapsed editing surface stays
        // the owner, so the next typed key (or IME key) starts immediately.
        collapse()
        return
      }
      const isSpace = event.key === ' ' || event.code === 'Space'
      const isEnter = event.key === 'Enter'
      if (!isSpace && !isEnter) return
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (hasVisibleOverlay() || hasContentSearch()) return
      const active = document.activeElement instanceof Element ? document.activeElement : null
      const target = event.target instanceof Element ? event.target : null
      // Ordinary non-editable focus (buttons, triggers) never blocks the
      // island: only a real editing target does. The pointer-focus release in
      // the native default policy normally clears such focus first; this keeps
      // Space/Enter working even when it has not run yet.
      if (isEditableElement(active) || isEditableElement(target)) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      expandAndFocus()
    }
    window.addEventListener('keydown', handleKeyDownCapture, true)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDownCapture, true)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [capsuleRef, collapse, expandAndFocus, islandRef])

  return {
    isExpanded,
    isExpandedRef,
    isComposingRef,
    expandAndFocus,
    collapse,
    handleIslandBlurCapture,
    handleCollapsedKeyDownCapture,
    handleCompositionStart,
    handleCompositionEnd,
    handleEditingIntent,
    cancelPendingEditingPreparation
  }
}
