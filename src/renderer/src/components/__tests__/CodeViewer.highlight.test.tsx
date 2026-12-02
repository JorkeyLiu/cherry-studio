import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CodeViewer from '../CodeViewer'

const OVERSCAN = 10
const VISIBLE_LINES = 15
const MAX_MOUNTED = VISIBLE_LINES + OVERSCAN * 2

const env = vi.hoisted(() => ({
  highlight: vi.fn(),
  visibleRange: { start: 0, end: 1 },
  options: [] as Array<{ count: number; overscan: number }>
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))
vi.mock('@renderer/context/CodeStyleProvider', () => ({
  useCodeStyle: () => ({
    getShikiPreProperties: async () => ({}),
    isShikiThemeDark: true
  })
}))
vi.mock('@renderer/hooks/useCodeHighlight', () => ({
  // New identity per render: the debounced wrapper must call the latest one.
  useCodeHighlight: ({ rawLines }: { rawLines: string[] }) => ({
    tokenLines: rawLines.map((content) => [{ content, offset: 0, color: '#ffffff' }]),
    highlightLines: (...args: any[]) => env.highlight(...args),
    resetHighlight: vi.fn()
  })
}))
vi.mock('@renderer/hooks/useSettings', () => ({ useSettings: () => ({ fontSize: 12 }) }))
vi.mock('@renderer/utils', () => ({ uuid: () => 'viewer-id' }))
vi.mock('@renderer/utils/shiki', () => ({
  getReactStyleFromToken: (token: any) => ({ color: token.color, ...token.htmlStyle })
}))
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: { count: number; overscan: number }) => {
    env.options.push({ count: options.count, overscan: options.overscan })
    return {
      getVirtualItems: () => {
        const count = options.count
        if (count <= 0) return []
        const first = Math.max(0, Math.min(count - 1, env.visibleRange.start - options.overscan))
        const last = Math.max(first, Math.min(count - 1, env.visibleRange.end + options.overscan))
        return Array.from({ length: last - first + 1 }, (_, offset) => ({
          index: first + offset,
          key: first + offset,
          start: (first + offset) * 20,
          size: 20
        }))
      },
      getTotalSize: () => Math.max(0, options.count) * 20,
      measureElement: vi.fn()
    }
  }
}))

function mountedIndices(): number[] {
  return Array.from(document.querySelectorAll('[data-index]')).map((element) =>
    Number(element.getAttribute('data-index'))
  )
}

function expectedIndices(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_, offset) => first + offset)
}

function expectContiguousVisibleRange(range: { start: number; end: number }, indices: number[]): void {
  expect(indices).toEqual(expectedIndices(indices[0] ?? 0, indices[indices.length - 1] ?? 0))
  expect(indices[0]).toBeLessThanOrEqual(range.start)
  expect(indices).toContain(range.start)
  expect(indices).toContain(range.end)
  expect(indices[indices.length - 1]).toBeGreaterThanOrEqual(range.end)
}

function expectNoPlainFallback(): void {
  expect(document.querySelectorAll('.line-content span[style*="opacity"]')).toHaveLength(0)
}

describe('CodeViewer virtual range', () => {
  beforeEach(() => {
    cleanup()
    env.highlight.mockReset()
    env.options.length = 0
    env.visibleRange = { start: 0, end: 1 }
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('uses one pending timer and highlights the latest streamed input', () => {
    const { rerender } = render(<CodeViewer value="alpha" language="ts" />)
    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="ts" />)
    })
    expect(document.querySelectorAll('[data-index]')).toHaveLength(2)
    expect(env.highlight).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(2)
  })

  it('cancels a stale timer on language change and reschedules once', () => {
    const { rerender } = render(<CodeViewer value="alpha" language="ts" />)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="python" />)
    })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(2)
  })

  it('cancels the pending highlight timer on unmount', () => {
    const { unmount } = render(<CodeViewer value="alpha" language="ts" />)
    unmount()
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(env.highlight).not.toHaveBeenCalled()
  })

  it('keeps the virtualizer overscan bounded at the start, middle and end of a long code block', () => {
    const value = Array.from({ length: 1000 }, (_, index) => `line ${index}`).join('\n')
    const viewer = (start: number, end: number) => (
      <CodeViewer
        className={`range-${start}-${end}`}
        value={value}
        language="ts"
        expanded={false}
        wrapped={false}
        maxHeight={350}
      />
    )
    const { rerender } = render(viewer(0, 1))

    const scrollTo = (start: number, end: number) => {
      env.visibleRange = { start, end }
      act(() => {
        const scroller = document.querySelector('.shiki-scroller')
        if (scroller) fireEvent.scroll(scroller)
        rerender(viewer(start, end))
      })
    }

    scrollTo(0, VISIBLE_LINES - 1)
    const atStart = mountedIndices()
    expect(env.options.at(-1)?.overscan).toBe(OVERSCAN)
    expect(env.options.at(-1)?.count).toBe(1000)
    expect(atStart).toEqual(expectedIndices(0, VISIBLE_LINES - 1 + OVERSCAN))

    scrollTo(480, 480 + VISIBLE_LINES - 1)
    const atMiddle = mountedIndices()
    expect(env.options.at(-1)?.overscan).toBe(OVERSCAN)
    expect(atMiddle).toEqual(expectedIndices(480 - OVERSCAN, 480 + VISIBLE_LINES - 1 + OVERSCAN))
    expect(atMiddle).toHaveLength(MAX_MOUNTED)

    scrollTo(1000 - VISIBLE_LINES, 999)
    const atEnd = mountedIndices()
    expect(env.options.at(-1)?.overscan).toBe(OVERSCAN)
    expect(atEnd).toEqual(expectedIndices(1000 - VISIBLE_LINES - OVERSCAN, 999))
    expect(Math.max(atStart.length, atMiddle.length, atEnd.length)).toBe(MAX_MOUNTED)

    for (const range of [
      { start: 0, end: VISIBLE_LINES - 1 },
      { start: 480, end: 480 + VISIBLE_LINES - 1 },
      { start: 1000 - VISIBLE_LINES, end: 999 }
    ]) {
      expectContiguousVisibleRange(range, mountedIndicesForRange(range, atStart, atMiddle, atEnd))
    }
    expect(env.options.every((option) => option.overscan === OVERSCAN)).toBe(true)
  })

  it('follows the virtual range with the 300ms highlight target and leaves visible rows tokenized', () => {
    const value = Array.from({ length: 1000 }, (_, index) => `line ${index}`).join('\n')
    const viewer = (start: number, end: number) => (
      <CodeViewer
        className={`range-${start}-${end}`}
        value={value}
        language="ts"
        expanded={false}
        wrapped={false}
        maxHeight={350}
      />
    )
    const { rerender } = render(viewer(0, 1))

    const scrollTo = (start: number, end: number) => {
      env.visibleRange = { start, end }
      act(() => {
        const scroller = document.querySelector('.shiki-scroller')
        if (scroller) fireEvent.scroll(scroller)
        rerender(viewer(start, end))
      })
    }

    scrollTo(0, VISIBLE_LINES - 1)
    act(() => vi.advanceTimersByTime(299))
    expect(env.highlight).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(env.highlight).toHaveBeenCalledTimes(1)
    // The 300ms target is the last mounted virtual row, including overscan.
    expect(env.highlight).toHaveBeenCalledWith(VISIBLE_LINES + OVERSCAN)
    expectNoPlainFallback()

    env.highlight.mockReset()
    scrollTo(480, 480 + VISIBLE_LINES - 1)
    act(() => vi.advanceTimersByTime(300))
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(480 + VISIBLE_LINES + OVERSCAN)
    expectNoPlainFallback()

    env.highlight.mockReset()
    scrollTo(1000 - VISIBLE_LINES, 999)
    act(() => vi.advanceTimersByTime(300))
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(1000)
    expectNoPlainFallback()
  })
})

function mountedIndicesForRange(
  range: { start: number; end: number },
  atStart: number[],
  atMiddle: number[],
  atEnd: number[]
): number[] {
  if (range.start === 0) return atStart
  if (range.end === 999) return atEnd
  return atMiddle
}
