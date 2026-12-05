/**
 * Idle-ready preparation priority.
 *
 * The collapsed island prepares its editing surface after a pointer-landed
 * focus release. An explicit handoff (edit-mode exit) owns the next focus move,
 * so it cancels a pending preparation; a later real pointer interaction clears
 * that priority and preparation works normally again.
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useInputbarIsland } from '../useInputbarIsland'

describe('useInputbarIsland idle-ready preparation', () => {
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
  })

  function flushFrames() {
    const pending = [...frames.values()]
    frames.clear()
    act(() => {
      for (const cb of pending) cb(0)
    })
  }

  function renderIsland(focusTextarea: ReturnType<typeof vi.fn>) {
    const island = document.createElement('div')
    const islandRef = { current: island }
    const capsuleRef = { current: null }
    return renderHook(() =>
      useInputbarIsland({
        expanded: false,
        focusTextarea,
        resizeTextArea: vi.fn(),
        islandRef,
        capsuleRef
      })
    )
  }

  function pointerThenFocusRelease() {
    act(() => {
      document.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      document.dispatchEvent(new Event('focusout', { bubbles: true }))
    })
  }

  it('cancels a pending preparation and a later pointer still prepares', () => {
    const focusTextarea = vi.fn()
    const { result } = renderIsland(focusTextarea)

    pointerThenFocusRelease()
    expect(frames.size).toBe(1)

    // The explicit handoff wins: the queued frame is cancelled and never runs.
    act(() => result.current.cancelPendingEditingPreparation())
    expect(frames.size).toBe(0)
    flushFrames()
    expect(focusTextarea).not.toHaveBeenCalled()

    // A later legitimate pointer interaction is not suppressed.
    pointerThenFocusRelease()
    flushFrames()
    expect(focusTextarea).toHaveBeenCalledTimes(1)
  })

  it('drops an evaluation that was already in flight when the handoff ran', () => {
    const focusTextarea = vi.fn()
    const { result } = renderIsland(focusTextarea)

    pointerThenFocusRelease()
    // Model a frame that already started: cancel removes it from the queue, but
    // the callback is still delivered afterwards.
    const inFlight = [...frames.values()][0]
    act(() => result.current.cancelPendingEditingPreparation())
    act(() => inFlight(0))
    expect(focusTextarea).not.toHaveBeenCalled()

    pointerThenFocusRelease()
    flushFrames()
    expect(focusTextarea).toHaveBeenCalledTimes(1)
  })
})
