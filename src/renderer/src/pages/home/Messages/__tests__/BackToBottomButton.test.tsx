import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const onScrollToBottom = vi.fn()
  return { onScrollToBottom }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('lucide-react', () => ({
  ChevronDown: () => <span data-testid="bottom-icon" />
}))

import BackToBottomButton from '../BackToBottomButton'

const originalRequestAnimationFrame = globalThis.requestAnimationFrame
const originalCancelAnimationFrame = globalThis.cancelAnimationFrame

let pendingFrames: Map<number, FrameRequestCallback> = new Map()
let frameSeq = 0
let rafCalls = 0
let cancelledIds: number[] = []

/** Serve exactly the frames currently queued; a callback queued by a frame waits for the next flush. */
const flushFrame = (): void => {
  const due = [...pendingFrames.values()]
  pendingFrames.clear()
  for (const callback of due) {
    act(() => callback(performance.now()))
  }
}

const setScrollTop = (el: HTMLElement, value: number): void => {
  Object.defineProperty(el, 'scrollTop', { value, configurable: true })
}

interface MetricReads {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

/** Count each geometry reading so a coalesced burst is provably ONE metrics read. */
const instrumentMetrics = (
  container: HTMLElement,
  initial: { scrollTop: number; scrollHeight: number; clientHeight: number }
): { reads: MetricReads; setTop: (value: number) => void } => {
  const live = { ...initial }
  const reads: MetricReads = { scrollTop: 0, scrollHeight: 0, clientHeight: 0 }
  Object.defineProperty(container, 'scrollTop', {
    configurable: true,
    get: () => {
      reads.scrollTop += 1
      return live.scrollTop
    }
  })
  Object.defineProperty(container, 'scrollHeight', {
    configurable: true,
    get: () => {
      reads.scrollHeight += 1
      return live.scrollHeight
    }
  })
  Object.defineProperty(container, 'clientHeight', {
    configurable: true,
    get: () => {
      reads.clientHeight += 1
      return live.clientHeight
    }
  })
  return {
    reads,
    setTop: (value: number) => {
      live.scrollTop = value
    }
  }
}

/**
 * Stable-mount contract (keyboard-paging root fix): the button node is
 * ALWAYS mounted. First scroll away from the bottom must not insert a new
 * sibling of `#messages` (layout-tree rebuild aborts the in-flight native
 * paging). Hidden state is visual/interactive/assistive only — never DOM
 * absence, never `display:none`.
 */
const expectHidden = (button: HTMLElement): void => {
  expect((button as HTMLButtonElement).disabled).toBe(true)
  expect(button.getAttribute('aria-hidden')).toBe('true')
  expect(button.tabIndex).toBe(-1)
}

const expectShown = (button: HTMLElement): void => {
  expect((button as HTMLButtonElement).disabled).toBe(false)
  expect(button.getAttribute('aria-hidden')).toBe('false')
  expect(button.tabIndex).toBe(0)
}

describe('BackToBottomButton genuine-bottom visibility + explicit callback', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    pendingFrames = new Map()
    frameSeq = 0
    rafCalls = 0
    cancelledIds = []
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      rafCalls += 1
      frameSeq += 1
      pendingFrames.set(frameSeq, cb)
      return frameSeq
    }
    globalThis.cancelAnimationFrame = (id: number): void => {
      cancelledIds.push(id)
      pendingFrames.delete(id)
    }
  })

  afterEach(() => {
    globalThis.requestAnimationFrame = originalRequestAnimationFrame
    globalThis.cancelAnimationFrame = originalCancelAnimationFrame
  })

  it('stays mounted but hidden at the genuine physical bottom (scrollTop ~= 0)', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    setScrollTop(container, 0)

    const ref = { current: container as unknown as HTMLElement | null }
    render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    const button = screen.getByTestId('conversation-back-to-bottom')
    expectHidden(button)
  })

  it('stays hidden within the 1px subpixel tolerance but shows for the 50px vicinity', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    setScrollTop(container, 1)

    const ref = { current: container as unknown as HTMLElement | null }
    const { unmount } = render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    // 1px tolerance is still the genuine bottom — mounted but hidden.
    expectHidden(screen.getByTestId('conversation-back-to-bottom'))
    unmount()

    setScrollTop(container, -50)
    render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    fireEvent.scroll(container)
    flushFrame()
    // 50px away is only snapshot vicinity, never the physical bottom — visible.
    expectShown(screen.getByTestId('conversation-back-to-bottom'))
  })

  it('becomes visible when scrolled away and calls the canonical callback on click', async () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    setScrollTop(container, 0)

    const ref = { current: container as unknown as HTMLElement | null }
    render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    const before = screen.getByTestId('conversation-back-to-bottom')
    expectHidden(before)

    setScrollTop(container, -240)
    fireEvent.scroll(container)
    flushFrame()
    const button = await screen.findByTestId('conversation-back-to-bottom')
    // Same DOM node across the hidden -> shown transition (no insert/remove).
    expect(button).toBe(before)
    expectShown(button)
    expect(button.getAttribute('aria-label')).toBe('chat.navigation.bottom')

    fireEvent.click(button)
    expect(mocks.onScrollToBottom).toHaveBeenCalledTimes(1)
  })

  it('hides again after returning to the genuine bottom on the same node', async () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    setScrollTop(container, -240)

    const ref = { current: container as unknown as HTMLElement | null }
    render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    const shown = await screen.findByTestId('conversation-back-to-bottom')
    expectShown(shown)

    setScrollTop(container, 0)
    fireEvent.scroll(container)
    flushFrame()
    await waitFor(() => {
      expectHidden(screen.getByTestId('conversation-back-to-bottom'))
    })
    // Same node across shown -> hidden (no unmount).
    expect(screen.getByTestId('conversation-back-to-bottom')).toBe(shown)
  })

  it('stays visible at the physical bottom when newer messages exist beyond the projection', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    setScrollTop(container, 0)

    const ref = { current: container as unknown as HTMLElement | null }
    render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} hasMoreNewer={true} />)
    // Historical window parked at scrollTop 0 with hasMoreNewer=true: the
    // physical bottom is the window lower edge, not the newest bottom.
    expectShown(screen.getByTestId('conversation-back-to-bottom'))
  })

  it('toggles hidden/shown on completeness transitions without remounting', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    setScrollTop(container, 0)

    const ref = { current: container as unknown as HTMLElement | null }
    const { rerender } = render(
      <BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} hasMoreNewer={false} />
    )
    const node = screen.getByTestId('conversation-back-to-bottom')
    expectHidden(node)

    // Completeness transition false -> true reveals without any scroll.
    rerender(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} hasMoreNewer={true} />)
    expect(screen.getByTestId('conversation-back-to-bottom')).toBe(node)
    expectShown(screen.getByTestId('conversation-back-to-bottom'))

    // Completeness transition true -> false hides again at the same scrollTop.
    rerender(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} hasMoreNewer={false} />)
    expect(screen.getByTestId('conversation-back-to-bottom')).toBe(node)
    expectHidden(screen.getByTestId('conversation-back-to-bottom'))
  })

  it('stays visible while reading away regardless of newer completeness', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    setScrollTop(container, -240)

    const ref = { current: container as unknown as HTMLElement | null }
    const { rerender } = render(
      <BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} hasMoreNewer={false} />
    )
    expectShown(screen.getByTestId('conversation-back-to-bottom'))

    rerender(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} hasMoreNewer={true} />)
    const button = screen.getByTestId('conversation-back-to-bottom')
    expectShown(button)
    fireEvent.click(button)
    expect(mocks.onScrollToBottom).toHaveBeenCalledTimes(1)
  })

  it('hidden button cannot activate or take tab focus', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    setScrollTop(container, 0)

    const ref = { current: container as unknown as HTMLElement | null }
    render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    const button = screen.getByTestId('conversation-back-to-bottom') as HTMLButtonElement
    expectHidden(button)

    fireEvent.click(button)
    expect(mocks.onScrollToBottom).not.toHaveBeenCalled()

    // Tab order exclusion: disabled + tabIndex -1 removes the hidden node
    // from sequential keyboard focus (jsdom still allows programmatic
    // .focus() on disabled nodes, so tabbability — not activeElement — is
    // the meaningful contract here).
    expect(button.tabIndex).toBe(-1)
    expect(button.disabled).toBe(true)
  })

  // Instrumented containers below use scrollHeight 1000 / clientHeight 300:
  // physical bottom is scrollTop 700, and 460 is 240px away from it.
  it('reads synchronously on mount and arms no frame until a real trigger arrives', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    const { reads, setTop } = instrumentMetrics(container, { scrollTop: 460, scrollHeight: 1000, clientHeight: 300 })

    const ref = { current: container as unknown as HTMLElement | null }
    render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    // First committed render is already correct — no initial wrong state.
    expect(reads).toEqual({ scrollTop: 1, scrollHeight: 1, clientHeight: 1 })
    expect(rafCalls).toBe(0)
    expect(pendingFrames.size).toBe(0)
    expectShown(screen.getByTestId('conversation-back-to-bottom'))

    setTop(700)
    fireEvent.scroll(container)
    expect(rafCalls).toBe(1)
    flushFrame()
    expectHidden(screen.getByTestId('conversation-back-to-bottom'))
  })

  it('coalesces scroll + mutation + resize in one frame into a single latest-metrics read', async () => {
    const originalResizeObserver = globalThis.ResizeObserver
    let resizeCallback: ResizeObserverCallback | null = null
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      const container = document.createElement('div')
      container.id = 'messages'
      document.body.appendChild(container)
      const { reads, setTop } = instrumentMetrics(container, { scrollTop: 700, scrollHeight: 1000, clientHeight: 300 })

      const ref = { current: container as unknown as HTMLElement | null }
      render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
      const node = screen.getByTestId('conversation-back-to-bottom')
      expectHidden(node)
      expect(reads.scrollTop).toBe(1) // mount read only
      expect(rafCalls).toBe(0)

      fireEvent.scroll(container) // 1st trigger: scroll
      container.appendChild(document.createElement('span')) // 2nd trigger: MO
      await act(async () => {
        resizeCallback?.([], {} as ResizeObserver) // 3rd trigger: RO
      })

      expect(rafCalls).toBe(1)
      expect(pendingFrames.size).toBe(1)
      expect(reads.scrollTop).toBe(1) // no trigger reads geometry directly
      expectHidden(node)

      // Latest geometry settles before the frame is served.
      setTop(460)
      flushFrame()
      expect(reads).toEqual({ scrollTop: 2, scrollHeight: 2, clientHeight: 2 })
      expectShown(node)
      expect(screen.getByTestId('conversation-back-to-bottom')).toBe(node)
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  it('updates on consecutive frames, bails out on equal geometry, and keeps the same node', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    const { reads, setTop } = instrumentMetrics(container, { scrollTop: 700, scrollHeight: 1000, clientHeight: 300 })

    const ref = { current: container as unknown as HTMLElement | null }
    render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    const node = screen.getByTestId('conversation-back-to-bottom')
    expectHidden(node)

    setTop(460)
    fireEvent.scroll(container)
    flushFrame()
    expect(reads.scrollTop).toBe(2)
    expectShown(node)

    // Same metrics again: still one read, but the equal-value bailout keeps state.
    fireEvent.scroll(container)
    flushFrame()
    expect(reads.scrollTop).toBe(3)
    expectShown(node)

    setTop(700)
    fireEvent.scroll(container)
    flushFrame()
    expect(reads.scrollTop).toBe(4)
    expectHidden(node)

    setTop(460)
    fireEvent.scroll(container)
    flushFrame()
    expect(reads.scrollTop).toBe(5)
    expectShown(node)

    expect(rafCalls).toBe(4) // one frame per served burst, no permanent polling
    expect(pendingFrames.size).toBe(0)
    expect(screen.getByTestId('conversation-back-to-bottom')).toBe(node)
  })

  it('cancels a pending frame on unmount without reading or writing state afterwards', () => {
    const container = document.createElement('div')
    container.id = 'messages'
    document.body.appendChild(container)
    const { reads, setTop } = instrumentMetrics(container, { scrollTop: 700, scrollHeight: 1000, clientHeight: 300 })

    const ref = { current: container as unknown as HTMLElement | null }
    const { unmount } = render(<BackToBottomButton onScrollToBottom={mocks.onScrollToBottom} containerRef={ref} />)
    expectHidden(screen.getByTestId('conversation-back-to-bottom'))

    setTop(460)
    fireEvent.scroll(container)
    expect(rafCalls).toBe(1)
    expect(pendingFrames.size).toBe(1)
    expect(reads.scrollTop).toBe(1) // frame has not run yet

    unmount()
    expect(cancelledIds).toEqual([1])
    expect(pendingFrames.size).toBe(0)
    flushFrame()
    expect(reads.scrollTop).toBe(1) // no post-unmount geometry read
    expect(screen.queryByTestId('conversation-back-to-bottom')).toBeNull()
  })
})
