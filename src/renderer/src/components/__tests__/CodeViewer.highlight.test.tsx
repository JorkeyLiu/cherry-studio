import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CodeViewer from '../CodeViewer'

const OVERSCAN = 10
const VISIBLE_LINES = 15
const MAX_MOUNTED = VISIBLE_LINES + OVERSCAN * 2
const STREAM_DELAY_MS = 300
const SCROLL_DELAY_MS = 80

const env = vi.hoisted(() => ({
  highlight: vi.fn(),
  highlightedContent: [] as string[],
  highlightedLanguage: [] as string[],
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
  // New identity per render: the scheduled callers must use the latest one.
  useCodeHighlight: ({ rawLines, language }: { rawLines: string[]; language: string }) => ({
    tokenLines: rawLines.map((content) => [{ content, offset: 0, color: '#ffffff' }]),
    highlightLines: (...args: any[]) => {
      env.highlightedContent.push(rawLines.join('|'))
      env.highlightedLanguage.push(language)
      return env.highlight(...args)
    },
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

function longCodeView(start: number, end: number, count = 1000) {
  const value = Array.from({ length: count }, (_, index) => `line ${index}`).join('\n')
  return (
    <CodeViewer
      className={`range-${start}-${end}`}
      value={value}
      language="ts"
      expanded={false}
      wrapped={false}
      maxHeight={350}
    />
  )
}

describe('CodeViewer virtual range', () => {
  beforeEach(() => {
    cleanup()
    env.highlight.mockReset()
    env.highlightedContent.length = 0
    env.highlightedLanguage.length = 0
    env.options.length = 0
    env.visibleRange = { start: 0, end: 1 }
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('schedules the first visible range immediately and keeps streamed content on the 300ms path', () => {
    const { rerender } = render(<CodeViewer value="alpha" language="ts" />)
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(1)
    expect(env.highlightedContent).toEqual(['alpha'])

    env.highlight.mockClear()
    env.highlightedContent.length = 0
    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="ts" />)
    })
    expect(document.querySelectorAll('[data-index]')).toHaveLength(2)
    expect(env.highlight).not.toHaveBeenCalled()

    void act(() => vi.advanceTimersByTime(STREAM_DELAY_MS - 1))
    expect(env.highlight).not.toHaveBeenCalled()
    void act(() => vi.advanceTimersByTime(1))
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(2)
    expect(env.highlightedContent).toEqual(['alpha|beta'])
  })

  it('uses the newest streamed content when a delayed request fires', () => {
    const { rerender } = render(<CodeViewer value="alpha" language="ts" />)
    env.highlight.mockClear()
    env.highlightedContent.length = 0

    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="ts" />)
    })
    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta\ngamma'} language="ts" />)
    })
    void act(() => vi.advanceTimersByTime(STREAM_DELAY_MS))
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(3)
    expect(env.highlightedContent).toEqual(['alpha|beta|gamma'])
  })

  it('coalesces rapid range changes into the newest scroll target', () => {
    env.visibleRange = { start: 0, end: VISIBLE_LINES - 1 }
    const { rerender } = render(longCodeView(0, VISIBLE_LINES - 1))
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(VISIBLE_LINES + OVERSCAN)
    env.highlight.mockClear()

    const scrollTo = (start: number, end: number) => {
      env.visibleRange = { start, end }
      act(() => {
        rerender(longCodeView(start, end))
      })
    }
    scrollTo(100, 100 + VISIBLE_LINES - 1)
    scrollTo(200, 200 + VISIBLE_LINES - 1)
    scrollTo(300, 300 + VISIBLE_LINES - 1)

    void act(() => vi.advanceTimersByTime(SCROLL_DELAY_MS - 1))
    expect(env.highlight).not.toHaveBeenCalled()
    void act(() => vi.advanceTimersByTime(1))
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(300 + VISIBLE_LINES + OVERSCAN)
    void act(() => vi.advanceTimersByTime(SCROLL_DELAY_MS))
    expect(env.highlight).toHaveBeenCalledTimes(1)
  })

  it('cancels a stale timer on language change and highlights the new language immediately', () => {
    const { rerender } = render(<CodeViewer value="alpha" language="ts" />)
    expect(env.highlight).toHaveBeenCalledTimes(1)

    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="ts" />)
    })
    void act(() => vi.advanceTimersByTime(100))
    env.highlight.mockClear()
    env.highlightedContent.length = 0
    env.highlightedLanguage.length = 0

    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="python" />)
    })
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(2)
    expect(env.highlightedLanguage).toEqual(['python'])
    void act(() => vi.advanceTimersByTime(STREAM_DELAY_MS))
    expect(env.highlight).toHaveBeenCalledTimes(1)
  })

  it('cancels the pending highlight timer on unmount', () => {
    const { rerender, unmount } = render(<CodeViewer value="alpha" language="ts" />)
    expect(env.highlight).toHaveBeenCalledTimes(1)
    env.highlight.mockClear()

    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="ts" />)
    })
    unmount()
    void act(() => vi.advanceTimersByTime(STREAM_DELAY_MS))
    expect(env.highlight).not.toHaveBeenCalled()
  })

  it('keeps the virtualizer overscan bounded at the start, middle and end of a long code block', () => {
    const viewer = (start: number, end: number) => longCodeView(start, end)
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

  it('highlights the first range immediately and merges later scroll ranges', () => {
    env.visibleRange = { start: 0, end: VISIBLE_LINES - 1 }
    const viewer = (start: number, end: number) => longCodeView(start, end)
    const { rerender } = render(viewer(0, VISIBLE_LINES - 1))

    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(VISIBLE_LINES + OVERSCAN)
    expectNoPlainFallback()

    const scrollTo = (start: number, end: number) => {
      env.visibleRange = { start, end }
      act(() => {
        rerender(viewer(start, end))
      })
    }

    env.highlight.mockReset()
    scrollTo(480, 480 + VISIBLE_LINES - 1)
    void act(() => vi.advanceTimersByTime(SCROLL_DELAY_MS - 1))
    expect(env.highlight).not.toHaveBeenCalled()
    void act(() => vi.advanceTimersByTime(1))
    expect(env.highlight).toHaveBeenCalledTimes(1)
    // The target is the last mounted virtual row, including overscan.
    expect(env.highlight).toHaveBeenCalledWith(480 + VISIBLE_LINES + OVERSCAN)
    expectNoPlainFallback()

    env.highlight.mockReset()
    scrollTo(1000 - VISIBLE_LINES, 999)
    void act(() => vi.advanceTimersByTime(SCROLL_DELAY_MS))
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
