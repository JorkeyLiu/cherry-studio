import type { MainTextMessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { act, render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import Markdown, { MARKDOWN_PARSE_CADENCE_MS } from '../Markdown'

// Heavy leaf renderers are replaced by structure-preserving stubs. The real
// ReactMarkdown pipeline, plugins, source positions and reveal wrappers remain
// under test.
vi.mock('../CodeBlock', () => ({
  __esModule: true,
  default: ({ children }: any) => <pre data-testid="code-block">{children}</pre>
}))
vi.mock('../Table', () => ({
  __esModule: true,
  default: ({ children }: any) => <table data-testid="table">{children}</table>
}))
vi.mock('../Link', () => ({
  __esModule: true,
  default: ({ children, href, node, ...rest }: any) => (
    <a data-testid="link" href={href} data-md-source-start={node?.position?.start.offset} {...rest}>
      {children}
    </a>
  )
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
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() }
}))
vi.mock('@renderer/utils/formats', () => ({ removeSvgEmptyLines: (str: string) => str }))
vi.mock('@renderer/utils/markdown', () => ({
  processLatexBrackets: (str: string) => str,
  normalizeAttachedBlockMathClose: (str: string) => str
}))

const makeBlock = (content: string, status: MessageBlockStatus = MessageBlockStatus.SUCCESS): MainTextMessageBlock => ({
  id: 'full-doc',
  messageId: 'msg-1',
  type: MessageBlockType.MAIN_TEXT,
  status,
  createdAt: new Date().toISOString(),
  content
})

const documentSource = [
  'Forward [link][ref] and note[^1].',
  '',
  '## Same',
  '',
  'First body.',
  '',
  '## Same',
  '',
  'Second body.',
  '',
  '| A | B |',
  '| - | - |',
  '| alpha | beta |',
  '',
  '```ts',
  'const x = 1',
  '```',
  '',
  '<div class="md-html">kept html</div>',
  '',
  '[ref]: https://example.com',
  '',
  '[^1]: Footnote body.'
].join('\n')

describe('Markdown full-document semantics under reveal projection', () => {
  it('keeps document-level links, footnotes, deduplicated heading slugs and source positions', () => {
    const { container } = render(<Markdown block={makeBlock(documentSource)} />)

    const link = container.querySelector<HTMLAnchorElement>('a[data-testid="link"]')
    expect(link?.textContent).toBe('link')
    expect(link?.getAttribute('href')).toBe('https://example.com')

    const footnotes = container.querySelector('[data-footnotes]')
    expect(footnotes).not.toBeNull()
    expect(footnotes?.textContent).toContain('Footnote body.')

    const headings = Array.from(container.querySelectorAll('h2'))
    expect(headings.map((heading) => heading.id)).toEqual(['heading-full-doc--same-0', 'heading-full-doc--same-1'])

    const firstHeadingOffset = documentSource.indexOf('## Same')
    const secondHeadingOffset = documentSource.indexOf('## Same', firstHeadingOffset + 1)
    expect(headings[0].getAttribute('data-md-source-start')).toBe(String(firstHeadingOffset))
    expect(headings[1].getAttribute('data-md-source-start')).toBe(String(secondHeadingOffset))

    const firstParagraph = container.querySelector('p[data-md-source-start="0"]')
    expect(firstParagraph?.textContent).toContain('Forward')
    const revealWrappers = Array.from(container.querySelectorAll<HTMLElement>('[data-md-reveal-text]'))
    expect(revealWrappers.length).toBeGreaterThan(0)
    expect(revealWrappers.some((wrapper) => wrapper.dataset.mdSourceStart === '0')).toBe(true)
    for (const wrapper of revealWrappers) {
      expect(wrapper.dataset.mdSourceEnd).toBeDefined()
      expect(wrapper.style.display).toBe('contents')
    }

    expect(container.querySelector('[data-testid="table"]')?.textContent).toContain('alpha')
    expect(container.querySelector('[data-testid="code-block"]')?.textContent).toContain('const x = 1')
    expect(container.querySelector('div.md-html')?.textContent).toBe('kept html')
    expect(container.textContent).toContain('Second body.')
  })
})

describe('Markdown full-document source ranges under reveal projection', () => {
  // rehypeRaw can hand back a position with only one side: a text node between
  // a bold run and a nested list loses its end, and inline HTML in a task list
  // loses its start. A half range carries no usable source span, so the reveal
  // projection must fall back to the ordinary no-position rendering instead of
  // reading a missing offset.
  const halfRangeDocuments = [
    { name: 'missing end offset', source: '- alpha\n  - beta\n\n<br>', expected: ['alpha', 'beta'] },
    { name: 'missing start offset', source: '- [ ] task\n<span>html</span>', expected: ['task', 'html'] }
  ]

  for (const { name, source, expected } of halfRangeDocuments) {
    it(`keeps the document body for a ${name} in SUCCESS and STREAMING`, () => {
      for (const status of [MessageBlockStatus.SUCCESS, MessageBlockStatus.STREAMING]) {
        const { container, unmount } = render(<Markdown block={makeBlock(source, status)} />)
        for (const text of expected) {
          expect(container.textContent).toContain(text)
        }
        unmount()
      }
    })
  }

  it('keeps complete source ranges on the reveal path during streaming and fully visible after completion', () => {
    vi.useFakeTimers()
    try {
      const initial = 'first paragraph'
      const extended = `${initial}\n\n- item one\n  - nested`
      const { container, rerender } = render(<Markdown block={makeBlock(initial, MessageBlockStatus.STREAMING)} />)
      rerender(<Markdown block={makeBlock(extended, MessageBlockStatus.STREAMING)} />)
      act(() => {
        vi.advanceTimersByTime(MARKDOWN_PARSE_CADENCE_MS)
      })

      const streamingWrappers = Array.from(container.querySelectorAll<HTMLElement>('[data-md-reveal-text]'))
      expect(streamingWrappers.length).toBeGreaterThan(0)
      for (const wrapper of streamingWrappers) {
        expect(wrapper.getAttribute('data-md-source-start')).not.toBeNull()
        expect(wrapper.getAttribute('data-md-source-end')).not.toBeNull()
      }
      expect(streamingWrappers.some((wrapper) => wrapper.style.display === 'none')).toBe(true)

      rerender(<Markdown block={makeBlock(extended, MessageBlockStatus.SUCCESS)} />)
      const completedWrappers = Array.from(container.querySelectorAll<HTMLElement>('[data-md-reveal-text]'))
      expect(completedWrappers.length).toBeGreaterThan(0)
      for (const wrapper of completedWrappers) {
        expect(wrapper.style.display).toBe('contents')
      }
      expect(container.textContent).toContain('nested')
    } finally {
      vi.useRealTimers()
    }
  })
})
