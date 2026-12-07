import type { MainTextMessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import Markdown, { MARKDOWN_PARSE_CADENCE_MS } from '../Markdown'
import { buildGraphemeIndex } from '../revealStream'

/**
 * A recording parser stand-in: the whole document is committed once per
 * cadence window, then every animation frame must project that committed tree
 * in the DOM without another parse/React commit.
 */

const parsed = vi.hoisted(() => ({
  children: [] as string[],
  commits: [] as Array<{ text: string; at: number }>
}))

const i18n = vi.hoisted(() => ({ t: (key: string) => key }))

vi.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children, components }: any) => {
    const text = typeof children === 'string' ? children : String(children ?? '')
    parsed.children.push(text)
    parsed.commits.push({ text, at: performance.now() })
    const P = components?.p
    if (typeof P !== 'function') return <div data-testid="markdown-children">{text}</div>
    const node = {
      type: 'element',
      tagName: 'p',
      position: { start: { offset: 0 }, end: { offset: text.length } },
      children: [
        {
          type: 'text',
          value: text,
          position: { start: { offset: 0 }, end: { offset: text.length } }
        }
      ]
    }
    return (
      <div data-testid="markdown-children">
        <P node={node}>{text}</P>
      </div>
    )
  },
  defaultUrlTransform: (value: string) => value
}))

vi.mock('../CodeBlock', () => ({
  __esModule: true,
  default: ({ children }: any) => <div data-testid="code-block">{children}</div>
}))
vi.mock('../Link', () => ({
  __esModule: true,
  default: ({ children, ...props }: any) => <a {...props}>{children}</a>
}))
vi.mock('../Table', () => ({
  __esModule: true,
  default: ({ children }: any) => <div>{children}</div>
}))
vi.mock('../MarkdownSvgRenderer', () => ({
  __esModule: true,
  default: ({ children }: any) => <svg>{children}</svg>
}))
vi.mock('@renderer/components/ImageViewer', () => ({
  __esModule: true,
  default: (props: any) => <img {...props} />
}))
vi.mock('@renderer/components/MarkdownShadowDOMRenderer', () => ({
  __esModule: true,
  default: ({ children }: any) => <style>{children}</style>
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: i18n.t }),
  initReactI18next: { type: '3rdParty', init: vi.fn() }
}))
vi.mock('@renderer/utils/formats', () => ({ removeSvgEmptyLines: (str: string) => str }))
vi.mock('@renderer/utils/markdown', () => ({
  processLatexBrackets: (str: string) => str,
  normalizeAttachedBlockMathClose: (str: string) => str
}))

const makeBlock = (id: string, content: string, status: MessageBlockStatus): MainTextMessageBlock => ({
  id,
  messageId: 'msg-1',
  type: MessageBlockType.MAIN_TEXT,
  status,
  createdAt: new Date().toISOString(),
  content
})

let fakeNow: number
let rafQueue: Map<number, FrameRequestCallback>
let rafId: number
let originalRaf: typeof globalThis.requestAnimationFrame
let originalCancelRaf: typeof globalThis.cancelAnimationFrame

const visibleText = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>('[data-md-reveal-text]'))
    .filter((element) => element.style.display !== 'none')
    .map((element) => element.textContent ?? '')
    .join('')

const advance = (ms: number) => {
  act(() => {
    fakeNow += ms
    vi.advanceTimersByTime(ms)
  })
}

const flushOneFrame = () => {
  const callbacks = Array.from(rafQueue.values())
  rafQueue.clear()
  fakeNow += 16
  act(() => {
    for (const callback of callbacks) callback(fakeNow)
  })
}

const flushFrames = (count: number) => {
  for (let i = 0; i < count && rafQueue.size > 0; i++) flushOneFrame()
}

/** Record every grapheme segmentation while delegating to the real segmenter. */
const withSegmenterSpy = <T,>(run: (calls: string[]) => T): T => {
  const Original = Intl.Segmenter
  const calls: string[] = []
  class CountingSegmenter {
    segment(input: string) {
      calls.push(input)
      return new Original(undefined, { granularity: 'grapheme' }).segment(input)
    }
  }
  Object.defineProperty(Intl, 'Segmenter', {
    configurable: true,
    writable: true,
    value: CountingSegmenter as unknown as typeof Intl.Segmenter
  })
  try {
    return run(calls)
  } finally {
    Object.defineProperty(Intl, 'Segmenter', { configurable: true, writable: true, value: Original })
  }
}

describe('Markdown streaming reveal projection', () => {
  beforeEach(() => {
    cleanup()
    parsed.children.length = 0
    parsed.commits.length = 0
    fakeNow = 1000
    rafQueue = new Map()
    rafId = 0
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
    originalRaf = globalThis.requestAnimationFrame
    originalCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      const id = ++rafId
      rafQueue.set(id, callback)
      return id
    })
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id)
    })
  })

  afterEach(() => {
    cleanup()
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCancelRaf
    vi.restoreAllMocks()
    vi.useRealTimers()
    document.body.replaceChildren()
  })

  it('shows elapsed-time progress independent of provider batches without reparsing per frame', () => {
    const initial = 'alpha'
    const full = 'alpha beta gamma delta epsilon zeta omega'
    const postProcess = vi.fn((text: string) => text)
    const { container, rerender } = render(
      <Markdown block={makeBlock('block-1', initial, MessageBlockStatus.STREAMING)} postProcess={postProcess} />
    )

    expect(visibleText(container)).toBe(initial)
    expect(parsed.commits).toHaveLength(1)
    const wrapper = container.querySelector<HTMLElement>('[data-md-reveal-text]')
    expect(wrapper).not.toBeNull()

    // One provider batch is not a parse/visible update by itself.
    act(() => {
      rerender(<Markdown block={makeBlock('block-1', full, MessageBlockStatus.STREAMING)} postProcess={postProcess} />)
    })
    expect(parsed.commits).toHaveLength(1)
    expect(visibleText(container)).toBe(initial)

    advance(MARKDOWN_PARSE_CADENCE_MS)
    expect(parsed.children.at(-1)).toBe(full)
    expect(visibleText(container)).toBe(initial)
    const commitsAfterParse = parsed.commits.length
    const processCallsAfterParse = postProcess.mock.calls.length

    const samples: string[] = []
    for (let i = 0; i < 6; i++) {
      flushOneFrame()
      samples.push(visibleText(container))
    }
    expect(new Set(samples).size).toBeGreaterThan(2)
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i].length).toBeGreaterThanOrEqual(samples[i - 1].length)
    }
    expect(samples[0].length).toBeLessThan(full.length)

    flushFrames(80)
    expect(visibleText(container)).toBe(full)
    expect(container.querySelector<HTMLElement>('[data-md-reveal-text]')).toBe(wrapper)
    expect(parsed.commits).toHaveLength(commitsAfterParse)
    expect(postProcess).toHaveBeenCalledTimes(processCallsAfterParse)
  })

  it('reveals terminal content exactly and makes a stale animation frame inert', () => {
    const initial = 'alpha beta gamma delta epsilon'
    const streamed = `${initial} zeta eta theta`
    const finalContent = `${streamed} OMEGA`
    const { container, rerender } = render(
      <Markdown block={makeBlock('block-1', initial, MessageBlockStatus.STREAMING)} />
    )
    act(() => {
      rerender(<Markdown block={makeBlock('block-1', streamed, MessageBlockStatus.STREAMING)} />)
    })
    advance(MARKDOWN_PARSE_CADENCE_MS)
    flushFrames(2)
    expect(visibleText(container).length).toBeLessThan(streamed.length)

    const pending = Array.from(rafQueue.values())[0]
    expect(pending).toBeTypeOf('function')

    act(() => {
      rerender(<Markdown block={makeBlock('block-1', finalContent, MessageBlockStatus.SUCCESS)} />)
    })
    expect(visibleText(container)).toBe(finalContent)
    expect(rafQueue.size).toBe(0)

    act(() => {
      pending(fakeNow + 500)
    })
    expect(visibleText(container)).toBe(finalContent)
    expect(parsed.children.at(-1)).toBe(finalContent)
  })

  it('reveals exact content immediately for a block switch, non-prefix rewrite and clear', () => {
    const { container, rerender } = render(
      <Markdown block={makeBlock('block-a', 'alpha beta gamma delta', MessageBlockStatus.STREAMING)} />
    )
    act(() => {
      rerender(<Markdown block={makeBlock('block-b', 'new block exact', MessageBlockStatus.STREAMING)} />)
    })
    expect(visibleText(container)).toBe('new block exact')

    act(() => {
      rerender(<Markdown block={makeBlock('block-b', 'rewritten from scratch', MessageBlockStatus.STREAMING)} />)
    })
    expect(visibleText(container)).toBe('rewritten from scratch')

    act(() => {
      rerender(<Markdown block={makeBlock('block-b', '', MessageBlockStatus.STREAMING)} />)
    })
    expect(visibleText(container)).toBe('')
  })

  it('never exposes a partial emoji or combining sequence', () => {
    const initial = 'a'
    const full = 'a👩‍💻e\u0301b alpha beta gamma delta epsilon zeta omega'
    const { container, rerender } = render(
      <Markdown block={makeBlock('block-1', initial, MessageBlockStatus.STREAMING)} />
    )
    act(() => {
      rerender(<Markdown block={makeBlock('block-1', full, MessageBlockStatus.STREAMING)} />)
    })
    advance(MARKDOWN_PARSE_CADENCE_MS)

    const allowed = new Set(buildGraphemeIndex(full).boundaries.map((offset) => full.slice(0, offset)))
    const samples: string[] = []
    for (let i = 0; i < 40 && rafQueue.size > 0; i++) {
      flushOneFrame()
      samples.push(visibleText(container))
    }
    expect(samples.length).toBeGreaterThan(1)
    for (const sample of samples) expect(allowed.has(sample)).toBe(true)
    expect(samples.at(-1)).toBe(full)
  })

  it('reveals everything on a hidden page and does not restore an old cursor on return', () => {
    const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let hidden = false
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible')
    })
    try {
      const initial = 'alpha'
      const full = 'alpha beta gamma delta epsilon zeta'
      const { container, rerender } = render(
        <Markdown block={makeBlock('block-1', initial, MessageBlockStatus.STREAMING)} />
      )
      hidden = true
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      act(() => {
        rerender(<Markdown block={makeBlock('block-1', full, MessageBlockStatus.STREAMING)} />)
      })
      advance(MARKDOWN_PARSE_CADENCE_MS)
      expect(visibleText(container)).toBe(full)
      expect(rafQueue.size).toBe(0)

      hidden = false
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(visibleText(container)).toBe(full)
      expect(rafQueue.size).toBe(0)
    } finally {
      if (descriptor) Object.defineProperty(document, 'visibilityState', descriptor)
    }
  })

  it('skips reveal animation entirely under prefers-reduced-motion', () => {
    const originalMatchMedia = window.matchMedia
    const listeners = new Set<() => void>()
    window.matchMedia = ((query: string) => ({
      media: query,
      matches: true,
      addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
      addListener: (listener: () => void) => listeners.add(listener),
      removeListener: (listener: () => void) => listeners.delete(listener),
      dispatchEvent: () => true,
      onchange: null
    })) as unknown as typeof window.matchMedia
    try {
      const initial = 'alpha'
      const full = 'alpha beta gamma delta epsilon zeta'
      const { container, rerender } = render(
        <Markdown block={makeBlock('block-1', initial, MessageBlockStatus.STREAMING)} />
      )
      act(() => {
        rerender(<Markdown block={makeBlock('block-1', full, MessageBlockStatus.STREAMING)} />)
      })
      advance(MARKDOWN_PARSE_CADENCE_MS)
      expect(visibleText(container)).toBe(full)
      expect(rafQueue.size).toBe(0)
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('cancels its pending animation frame on unmount', () => {
    const initial = 'alpha'
    const full = 'alpha beta gamma delta epsilon'
    const { rerender, unmount } = render(
      <Markdown block={makeBlock('block-1', initial, MessageBlockStatus.STREAMING)} />
    )
    act(() => {
      rerender(<Markdown block={makeBlock('block-1', full, MessageBlockStatus.STREAMING)} />)
    })
    advance(MARKDOWN_PARSE_CADENCE_MS)
    expect(rafQueue.size).toBe(1)
    const cancel = globalThis.cancelAnimationFrame as unknown as ReturnType<typeof vi.fn>

    unmount()
    expect(rafQueue.size).toBe(0)
    expect(cancel).toHaveBeenCalled()
  })

  it('never segments graphemes for static content on mount or repeated updates', () => {
    withSegmenterSpy((calls) => {
      const first = 'static a👩‍💻e\u0301b 中文'
      const { container, rerender } = render(
        <Markdown block={makeBlock('block-1', first, MessageBlockStatus.SUCCESS)} />
      )
      expect(visibleText(container)).toBe(first)

      act(() => {
        rerender(<Markdown block={makeBlock('block-1', `${first} appended 👍🏽`, MessageBlockStatus.SUCCESS)} />)
      })
      act(() => {
        rerender(
          <Markdown
            block={makeBlock('block-1', 'a completely different 👨‍👩‍👧‍👦 document', MessageBlockStatus.SUCCESS)}
          />
        )
      })

      expect(visibleText(container)).toBe('a completely different 👨‍👩‍👧‍👦 document')
      expect(calls).toHaveLength(0)
    })
  })

  it('resumes after a pause without rewinding already visible text', () => {
    const initial = 'alpha beta'
    const grown = 'alpha beta gamma delta epsilon zeta'
    const { container, rerender } = render(
      <Markdown block={makeBlock('block-1', initial, MessageBlockStatus.STREAMING)} />
    )
    act(() => {
      rerender(<Markdown block={makeBlock('block-1', grown, MessageBlockStatus.STREAMING)} />)
    })
    advance(MARKDOWN_PARSE_CADENCE_MS)
    flushFrames(1)
    expect(visibleText(container).length).toBeLessThan(grown.length)

    // Pausing is an exact/terminal transition: everything parsed is visible.
    act(() => {
      rerender(<Markdown block={makeBlock('block-1', grown, MessageBlockStatus.PAUSED)} />)
    })
    expect(visibleText(container)).toBe(grown)

    // Resuming keeps that visible prefix and animates only the appended tail.
    const resumed = `${grown} epsilon zeta eta`
    act(() => {
      rerender(<Markdown block={makeBlock('block-1', resumed, MessageBlockStatus.STREAMING)} />)
    })
    expect(visibleText(container)).toBe(grown)
    advance(MARKDOWN_PARSE_CADENCE_MS)
    const samples: string[] = []
    for (let i = 0; i < 40 && rafQueue.size > 0; i++) {
      flushOneFrame()
      samples.push(visibleText(container))
    }
    expect(samples.length).toBeGreaterThan(0)
    for (const sample of samples) expect(sample.startsWith(grown)).toBe(true)
    expect(samples.at(-1)).toBe(resumed)
  })
})
