/**
 * Startup focus preparation for the input island.
 *
 * Once the session/island is ready, a foreground window with no other focus
 * owner prepares the REAL collapsed textarea exactly once. The island never
 * expands from focus alone, a background window waits for its real activation,
 * an existing owner/overlay is respected, and nothing is retried on ordinary
 * re-renders or selection changes.
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useInputbarIsland } from '../useInputbarIsland'

interface RenderOptions {
  expanded?: boolean
  ready?: boolean
}

describe('useInputbarIsland startup focus preparation', () => {
  let hasFocus: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  function renderIsland(focusTextarea: ReturnType<typeof vi.fn>, options: RenderOptions = {}) {
    const island = document.createElement('div')
    document.body.appendChild(island)
    const islandRef = { current: island }
    const capsuleRef = { current: null }
    const hook = renderHook(
      ({ expanded = false, ready = false }: RenderOptions) =>
        useInputbarIsland({
          expanded,
          focusPreparationReady: ready,
          focusTextarea,
          resizeTextArea: vi.fn(),
          islandRef,
          capsuleRef
        }),
      { initialProps: { expanded: options.expanded ?? false, ready: options.ready ?? false } }
    )
    return { ...hook, island }
  }

  it('prepares the collapsed editing surface once when ready and foreground', () => {
    const focusTextarea = vi.fn()
    const { rerender, result } = renderIsland(focusTextarea)

    expect(focusTextarea).not.toHaveBeenCalled()
    rerender({ expanded: false, ready: true })

    expect(focusTextarea).toHaveBeenCalledTimes(1)
    // Focus alone never expands: the island keeps its collapsed state.
    expect(result.current.isExpanded).toBe(false)
  })

  it('waits for real window activation when ready in the background', () => {
    hasFocus.mockReturnValue(false)
    const focusTextarea = vi.fn()
    const { rerender } = renderIsland(focusTextarea)

    rerender({ expanded: false, ready: true })
    expect(focusTextarea).not.toHaveBeenCalled()

    // The window really activates later: the existing activation listener
    // prepares the surface then, with no polling in between.
    hasFocus.mockReturnValue(true)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(focusTextarea).toHaveBeenCalledTimes(1)
  })

  it('never takes focus from an existing owner, overlay, or edit-mode region', () => {
    const focusTextarea = vi.fn()
    const { rerender, island } = renderIsland(focusTextarea)

    const owner = document.createElement('input')
    document.body.appendChild(owner)
    owner.focus()
    rerender({ expanded: false, ready: true })
    expect(focusTextarea).not.toHaveBeenCalled()

    // Open overlay (real portal host class) owns the next interaction.
    owner.blur()
    const overlay = document.createElement('div')
    overlay.className = 'ant-popover'
    document.body.appendChild(overlay)
    rerender({ expanded: false, ready: false })
    rerender({ expanded: false, ready: true })
    expect(focusTextarea).not.toHaveBeenCalled()

    // Edit-mode message-selection region is a functional focus owner.
    overlay.remove()
    const region = document.createElement('div')
    region.id = 'messages'
    region.tabIndex = -1
    document.body.appendChild(region)
    region.focus()
    rerender({ expanded: false, ready: false })
    rerender({ expanded: false, ready: true })
    expect(focusTextarea).not.toHaveBeenCalled()

    // The island's own editing surface already owns focus: never re-focused.
    region.blur()
    const textarea = document.createElement('textarea')
    island.appendChild(textarea)
    textarea.focus()
    rerender({ expanded: false, ready: false })
    rerender({ expanded: false, ready: true })
    expect(focusTextarea).not.toHaveBeenCalled()
  })

  it('does not prepare while the island is expanded', () => {
    const focusTextarea = vi.fn()
    const { rerender } = renderIsland(focusTextarea, { expanded: true })

    rerender({ expanded: true, ready: true })
    expect(focusTextarea).not.toHaveBeenCalled()
  })

  it('does not re-run on ordinary re-renders or selection changes', () => {
    const focusTextarea = vi.fn()
    const { rerender } = renderIsland(focusTextarea)

    rerender({ expanded: false, ready: true })
    expect(focusTextarea).toHaveBeenCalledTimes(1)

    // Same readiness edge after unrelated renders (e.g. selecting text).
    rerender({ expanded: false, ready: true })
    act(() => {
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(document.body)
      selection?.removeAllRanges()
      selection?.addRange(range)
    })
    rerender({ expanded: false, ready: true })
    expect(focusTextarea).toHaveBeenCalledTimes(1)
  })

  it('unmounts its activation listener with the island', () => {
    hasFocus.mockReturnValue(false)
    const focusTextarea = vi.fn()
    const { rerender, unmount } = renderIsland(focusTextarea)

    rerender({ expanded: false, ready: true })
    unmount()

    hasFocus.mockReturnValue(true)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(focusTextarea).not.toHaveBeenCalled()
  })
})
