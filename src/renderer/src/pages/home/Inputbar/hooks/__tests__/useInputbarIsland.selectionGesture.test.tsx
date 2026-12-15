/**
 * Text-selection gesture protection for the input island.
 *
 * A primary press that is still down is a text-selection gesture over the
 * reading canvas. Automatic preparation (the focus-release rAF, the release
 * path itself, startup readiness, window regain) must not take focus while
 * the press is live, because the drag's first frames still have a collapsed
 * document selection: focusing the composer there collapses the selection
 * the user is making.
 *
 * The protection is a press lifetime, never a timer: it ends exactly on the
 * matching pointerup/pointercancel, and any lifecycle that can swallow that
 * release (window blur, document hidden, unmount) clears it so preparation
 * can never stay disabled.
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useInputbarIsland } from '../useInputbarIsland'

const POINTER_ID = 7

/**
 * jsdom (26.x) has no PointerEvent, so a real primary press is modeled by
 * attaching the properties the production listeners read to a bubbling Event.
 * It is dispatched on `document`: window capture listeners then run first, and
 * every document-level listener of the island sees the same event, exactly like
 * a real press on the reading canvas.
 */
function pointerEvent(type: 'pointerdown' | 'pointerup' | 'pointercancel', overrides?: Record<string, unknown>) {
  const event = new Event(type, { bubbles: true }) as Event & Record<string, unknown>
  event.button = 0
  event.isPrimary = true
  event.pointerId = POINTER_ID
  Object.assign(event, overrides ?? {})
  return event
}

describe('useInputbarIsland text-selection gesture protection', () => {
  let frames: Map<number, FrameRequestCallback>
  let nextFrameId: number

  beforeEach(() => {
    frames = new Map()
    nextFrameId = 1
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextFrameId++
      frames.set(id, cb)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
    window.getSelection()?.removeAllRanges()
  })

  function flushFrames() {
    const pending = [...frames.values()]
    frames.clear()
    act(() => {
      for (const cb of pending) cb(0)
    })
  }
  function renderIsland(
    focusTextarea: ReturnType<typeof vi.fn>,
    options: { ready?: boolean; expanded?: boolean } = {}
  ) {
    const island = document.createElement('div')
    document.body.appendChild(island)
    const islandRef = { current: island }
    const capsuleRef = { current: null }
    const hook = renderHook(
      ({
        ready = options.ready ?? false,
        expanded = options.expanded ?? false
      }: {
        ready?: boolean
        expanded?: boolean
      }) =>
        useInputbarIsland({
          expanded,
          focusPreparationReady: ready,
          focusTextarea,
          resizeTextArea: vi.fn(),
          islandRef,
          capsuleRef
        }),
      { initialProps: { ready: options.ready ?? false, expanded: options.expanded ?? false } }
    )
    return { ...hook, island }
  }

  /** Real press on the reading canvas, then the focus release the native policy causes. */
  function pressThenFocusRelease() {
    act(() => {
      document.dispatchEvent(pointerEvent('pointerdown'))
      document.dispatchEvent(new Event('focusout', { bubbles: true }))
    })
  }

  function release() {
    act(() => {
      document.dispatchEvent(pointerEvent('pointerup'))
    })
  }

  it('does not prepare while the press is still down, even after a focus release frame', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)

    pressThenFocusRelease()
    expect(frames.size, 'the focus release still schedules one frame').toBe(1)
    flushFrames()
    // The drag has no non-collapsed range yet: taking focus here would end it.
    expect(focusTextarea, 'no preparation while the primary press is live').not.toHaveBeenCalled()

    // The release edge hands the decision back to the unchanged guards: no
    // text selection exists, nothing else owns focus, so preparation runs.
    release()
    expect(focusTextarea).toHaveBeenCalledTimes(1)
  })

  it('keeps a text selection built by the drag and never focuses the composer', () => {
    const focusTextarea = vi.fn()
    const { island } = renderIsland(focusTextarea)

    pressThenFocusRelease()
    flushFrames()
    expect(focusTextarea).not.toHaveBeenCalled()

    // The drag completes: a real non-collapsed document range now exists.
    const text = document.createElement('span')
    text.textContent = 'selected message text'
    island.after(text)
    const range = document.createRange()
    range.setStart(text.firstChild!, 0)
    range.setEnd(text.firstChild!, 8)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    release()
    flushFrames()
    expect(focusTextarea, 'a live text selection keeps focus ownership').not.toHaveBeenCalled()
  })

  it('clears the press on pointercancel so preparation recovers', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)

    pressThenFocusRelease()
    act(() => {
      document.dispatchEvent(pointerEvent('pointercancel'))
    })
    flushFrames()
    // The release edge prepares once and the pending frame re-evaluates: what
    // matters is that preparation is no longer suppressed.
    expect(focusTextarea, 'a cancelled gesture no longer suppresses preparation').toHaveBeenCalled()
  })

  it('keeps the press when an element blurs, not the window', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)

    pressThenFocusRelease()
    // The press itself blurs the previous element (the composer loses focus to
    // the reading canvas). A non-bubbling element blur still reaches a
    // capturing window listener, so it must never be read as the gesture's end.
    act(() => {
      const canvas = document.createElement('div')
      document.body.appendChild(canvas)
      canvas.dispatchEvent(new Event('blur'))
    })
    flushFrames()
    expect(focusTextarea, 'an element blur is part of the gesture, not its end').not.toHaveBeenCalled()
  })

  it('clears the press when the window loses focus', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)

    pressThenFocusRelease()
    flushFrames()
    expect(focusTextarea).not.toHaveBeenCalled()

    // Release swallowed (Cmd+Tab): the press must not stay stuck.
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    // Preparation is evaluated again on the next focus release: it must no
    // longer see a live press.
    act(() => {
      document.dispatchEvent(new Event('focusout', { bubbles: true }))
    })
    flushFrames()
    expect(focusTextarea, 'a blurred window no longer suppresses preparation').toHaveBeenCalledTimes(1)
  })

  it('clears the press when the document hides', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)

    pressThenFocusRelease()
    flushFrames()
    expect(focusTextarea).not.toHaveBeenCalled()

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    // Same recovery shape as any other swallowed release.
    act(() => {
      document.dispatchEvent(new Event('focusout', { bubbles: true }))
    })
    flushFrames()
    expect(focusTextarea, 'a hidden document no longer suppresses preparation').toHaveBeenCalledTimes(1)
  })

  it('keeps startup readiness working when no press is live', () => {
    const focusTextarea = vi.fn()
    const { rerender } = renderIsland(focusTextarea)

    rerender({ ready: true, expanded: false })
    expect(focusTextarea).toHaveBeenCalledTimes(1)
  })

  it('ignores a non-primary button press', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)

    act(() => {
      document.dispatchEvent(pointerEvent('pointerdown', { button: 2 }))
      document.dispatchEvent(new Event('focusout', { bubbles: true }))
    })
    flushFrames()
    expect(focusTextarea, 'a secondary press never defines text-selection intent').toHaveBeenCalledTimes(1)
  })

  it('ignores a press without a pointer id', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)

    // jsdom and component-level suites dispatch a generic `pointerdown` with
    // no pointer id; such an event has no matching release, so it never defines
    // a gesture lifetime and must not disable preparation.
    const generic = new Event('pointerdown', { bubbles: true }) as Event & { button: number }
    generic.button = 0
    act(() => {
      document.dispatchEvent(generic)
      document.dispatchEvent(new Event('focusout', { bubbles: true }))
    })
    flushFrames()
    expect(focusTextarea, 'an unidentified press is not a gesture lifetime').toHaveBeenCalledTimes(1)
  })
  function selectMessageText() {
    const text = document.createElement('span')
    text.textContent = 'selected message text'
    document.body.appendChild(text)
    const range = document.createRange()
    range.setStart(text.firstChild!, 0)
    range.setEnd(text.firstChild!, 8)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    return selection
  }

  function blankElement() {
    const blank = document.createElement('div')
    document.body.appendChild(blank)
    return blank
  }

  it('dismisses a pre-existing selection left untouched by a blank-canvas release and prepares focus', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)
    const selection = selectMessageText()
    const blank = blankElement()
    act(() => {
      blank.dispatchEvent(pointerEvent('pointerdown'))
    })
    act(() => {
      blank.dispatchEvent(pointerEvent('pointerup'))
    })
    flushFrames()
    expect(selection.isCollapsed || selection.rangeCount === 0, 'blank release clears the stale selection').toBe(true)
    expect(focusTextarea, 'preparation proceeds once the stale selection is gone').toHaveBeenCalled()
  })

  it('preserves a selection built during the press on a blank-canvas release', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)
    const blank = blankElement()
    act(() => {
      blank.dispatchEvent(pointerEvent('pointerdown'))
    })
    const selection = selectMessageText()
    act(() => {
      blank.dispatchEvent(pointerEvent('pointerup'))
    })
    flushFrames()
    expect(selection.rangeCount, 'a selection this press built is kept').toBe(1)
    expect(selection.isCollapsed).toBe(false)
    expect(focusTextarea).not.toHaveBeenCalled()
  })

  it('does not dismiss an untouched selection when the release lands on selectable text', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)
    const selection = selectMessageText()
    const textEl = document.createElement('div')
    textEl.style.userSelect = 'text'
    document.body.appendChild(textEl)
    act(() => {
      textEl.dispatchEvent(pointerEvent('pointerdown'))
    })
    act(() => {
      textEl.dispatchEvent(pointerEvent('pointerup'))
    })
    flushFrames()
    expect(selection.isCollapsed, 'a text release leaves the range to the native path').toBe(false)
    expect(focusTextarea).not.toHaveBeenCalled()
  })

  it('does not dismiss a pre-existing selection on pointercancel', () => {
    const focusTextarea = vi.fn()
    renderIsland(focusTextarea)
    const selection = selectMessageText()
    const blank = blankElement()
    act(() => {
      blank.dispatchEvent(pointerEvent('pointerdown'))
    })
    act(() => {
      blank.dispatchEvent(pointerEvent('pointercancel'))
    })
    flushFrames()
    expect(selection.isCollapsed, 'a cancel is not a click-away dismissal').toBe(false)
    expect(focusTextarea).not.toHaveBeenCalled()
  })
  it('clears an untouched selection on a blank release that started expanded and collapsed on press', () => {
    const focusTextarea = vi.fn()
    const { rerender } = renderIsland(focusTextarea, { expanded: true })
    const selection = selectMessageText()
    const blank = blankElement()
    // Outside press while expanded: the island collapse path runs, and the
    // parent applies the collapsed state before the matching release (the
    // real sequence between pointerdown and pointerup).
    act(() => {
      blank.dispatchEvent(pointerEvent('pointerdown'))
    })
    rerender({ ready: false, expanded: false })
    act(() => {
      blank.dispatchEvent(pointerEvent('pointerup'))
    })
    flushFrames()
    expect(
      selection.isCollapsed || selection.rangeCount === 0,
      'expanded-start blank release clears the stale selection'
    ).toBe(true)
    expect(focusTextarea, 'preparation proceeds once collapsed with no selection').toHaveBeenCalled()
  })
})
