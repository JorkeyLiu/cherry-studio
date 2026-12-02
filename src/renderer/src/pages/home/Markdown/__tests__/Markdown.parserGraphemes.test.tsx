import type { MainTextMessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import Markdown, { MARKDOWN_PARSE_CADENCE_MS } from '../Markdown'

// Keep the real ReactMarkdown pipeline (entities, escapes, source positions).
// Only unrelated heavy leaf renderers are stubbed, as in fullDocument tests.
vi.mock('../CodeBlock', () => ({ __esModule: true, default: ({ children }: any) => <pre>{children}</pre> }))
vi.mock('../Table', () => ({ __esModule: true, default: ({ children }: any) => <table>{children}</table> }))
vi.mock('../Link', () => ({ __esModule: true, default: ({ children, ...props }: any) => <a {...props}>{children}</a> }))
vi.mock('../MarkdownSvgRenderer', () => ({ __esModule: true, default: ({ children }: any) => <svg>{children}</svg> }))
vi.mock('@renderer/components/ImageViewer', () => ({ __esModule: true, default: (props: any) => <img {...props} /> }))
vi.mock('@renderer/components/MarkdownShadowDOMRenderer', () => ({
  __esModule: true,
  default: ({ children }: any) => <style>{children}</style>
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() }
}))
vi.mock('@renderer/utils/formats', () => ({ removeSvgEmptyLines: (str: string) => str }))
vi.mock('@renderer/utils/markdown', () => ({
  processLatexBrackets: (str: string) => str,
  normalizeAttachedBlockMathClose: (str: string) => str
}))

const makeBlock = (content: string, status: MessageBlockStatus): MainTextMessageBlock => ({
  id: 'parser-grapheme-block',
  messageId: 'msg-1',
  type: MessageBlockType.MAIN_TEXT,
  status,
  createdAt: new Date().toISOString(),
  content
})

const hasLoneSurrogate = (value: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)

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

const fullRenderedText = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>('[data-md-reveal-text]'))
    .map((element) => element.textContent ?? '')
    .join('')

describe('real parser entity/escape reveal regression', () => {
  beforeEach(() => {
    cleanup()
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

  it('never cuts a surrogate or exposes future text while decoding entities and escapes frame by frame', () => {
    const initial = '&amp;'
    // One source paragraph: entity + emoji + combining + CJK + backslash escape.
    const full = '&amp; 😀 e\u0301 中文 \\*escape\\* tail alpha beta gamma delta epsilon zeta omega'
    const { container, rerender } = render(<Markdown block={makeBlock(initial, MessageBlockStatus.STREAMING)} />)

    act(() => {
      rerender(<Markdown block={makeBlock(full, MessageBlockStatus.STREAMING)} />)
    })
    act(() => {
      fakeNow += MARKDOWN_PARSE_CADENCE_MS
      vi.advanceTimersByTime(MARKDOWN_PARSE_CADENCE_MS)
    })

    const rendered = fullRenderedText(container)
    expect(rendered).toContain('& 😀')
    expect(rendered).toContain('*escape*')
    expect(rendered).toContain('中文')
    expect(rendered).not.toContain('&amp;')
    expect(rendered).not.toContain('\\*')

    const wrappers = Array.from(container.querySelectorAll<HTMLElement>('[data-md-reveal-text]'))
    expect(wrappers.length).toBeGreaterThan(0)
    expect(wrappers.some((wrapper) => wrapper.dataset.mdSourceEnd !== undefined)).toBe(true)

    const samples: string[] = []
    for (let i = 0; i < 90 && rafQueue.size > 0; i++) {
      const callbacks = Array.from(rafQueue.values())
      rafQueue.clear()
      fakeNow += 16
      act(() => {
        for (const callback of callbacks) callback(fakeNow)
      })
      samples.push(visibleText(container))
    }
    expect(samples.length).toBeGreaterThan(1)
    for (const sample of samples) {
      expect(hasLoneSurrogate(sample)).toBe(false)
      expect(rendered.startsWith(sample)).toBe(true)
    }
    expect(samples.at(-1)).toBe(rendered)

    act(() => {
      rerender(<Markdown block={makeBlock(full, MessageBlockStatus.SUCCESS)} />)
    })
    expect(visibleText(container)).toBe(rendered)
  })
})
