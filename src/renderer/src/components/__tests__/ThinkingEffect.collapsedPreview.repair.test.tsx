import 'jest-styled-components'

import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import ThinkingEffect from '../ThinkingEffect'

vi.mock('motion/react', () => ({
  motion: {
    div: (props: any) => <div {...props}>{props.children}</div>
  }
}))
vi.mock('@renderer/utils/motionVariants', () => ({
  lightbulbVariants: { idle: {}, active: {} }
}))

const getPreview = (container: HTMLElement) =>
  container.querySelector('[data-thinking-effect="preview"]') as HTMLElement | null

const getPreviewText = (preview: HTMLElement | null) => preview?.firstElementChild as HTMLElement | null

const getPreviewTopFade = (container: HTMLElement) =>
  container.querySelector('[data-testid="thinking-preview-top-fade"]') as HTMLElement | null

/** Same normalization the preview surface applies before rendering. */
const normalized = (content: string) => content.replace(/\n(?:[ \t]*\n)+/g, '\n').replace(/[ \t\n]+$/g, '')

/** One passive scroll viewport: the cap is CSS, not a fixed inline height. */
const expectTailWindow = (preview: HTMLElement | null) => {
  expect(preview).toHaveStyleRule('display', 'block')
  expect(preview).not.toHaveStyleRule('justify-content', 'flex-end')
  expect(preview).toHaveStyleRule('max-height', '48px')
  expect(preview).toHaveStyleRule('padding-bottom', '0px')
  expect(preview).toHaveStyleRule('overflow', 'hidden')
  expect(preview?.style.height).toBe('')
  expect(preview).not.toHaveStyleRule('mask')
  expect(preview).not.toHaveStyleRule('-webkit-mask-image')
  expect(preview).not.toHaveStyleRule('transform')
  expect(preview).not.toHaveStyleRule('animation')
  expect(preview?.children).toHaveLength(1)
  expect(preview?.getAttribute('data-line-count')).toBeNull()
}

/** Top fade: a one-row, pointer-transparent gradient strip hidden until content exists above. */
const expectPreviewTopFade = (fade: HTMLElement | null, opacity: string) => {
  expect(fade).not.toBeNull()
  expect(fade).toHaveStyleRule('position', 'absolute')
  expect(fade).toHaveStyleRule('top', '0')
  expect(fade).toHaveStyleRule('height', '16px')
  expect(fade).toHaveStyleRule('pointer-events', 'none')
  expect(fade).toHaveStyleRule('opacity', opacity)
  expect(fade).toHaveStyleRule(
    'background',
    'linear-gradient(to bottom, color-mix(in srgb, var(--color-background) 88%, transparent), transparent)'
  )
}

const expectUniformText = (text: HTMLElement | null) => {
  expect(text).toHaveStyleRule('white-space', 'pre-wrap')
  expect(text).toHaveStyleRule('overflow-wrap', 'anywhere')
  expect(text).toHaveStyleRule('line-height', '16px')
  expect(text).toHaveStyleRule('font-size', '11px')
  expect(text).toHaveStyleRule('color', 'var(--color-text-3)')
  expect(text).not.toHaveStyleRule('white-space', 'nowrap')
  expect(text).not.toHaveStyleRule('text-overflow', 'ellipsis')
  expect(text).not.toHaveStyleRule('animation')
  expect(text).not.toHaveStyleRule('transition')
  expect(text).not.toHaveStyleRule('transform')
  expect(text?.getAttribute('style')).toBeNull()
  expect(text?.hasAttribute('data-line-index')).toBe(false)
  expect(text?.children).toHaveLength(0)
}

describe('ThinkingEffect collapsed tail viewport preview', () => {
  it('renders the full normalized content for long input and follows appended chunks without moving the start', () => {
    const content = `${'older reasoning text '.repeat(80)}LATEST-CHUNK`
    expect(content.length).toBeGreaterThan(800)
    const { container, rerender } = render(
      <ThinkingEffect variant="preview" isThinking={true} thinkingTimeText="Thinking..." content={content} />
    )
    const preview = getPreview(container)
    const text = getPreviewText(preview)
    const rendered = text?.textContent ?? ''
    expect(rendered).toBe(normalized(content))
    expect(rendered.length).toBeGreaterThan(800)
    expect(rendered.startsWith('older reasoning text ')).toBe(true)
    expect(rendered.endsWith('LATEST-CHUNK')).toBe(true)
    expect(preview?.getAttribute('data-streaming')).toBe('true')
    expectTailWindow(preview)
    // jsdom has no scroll geometry, so no content is above the viewport: hidden by default.
    expectPreviewTopFade(getPreviewTopFade(container), '0')
    expectUniformText(text)

    const appended = `${content}-APPENDED-CHUNK`
    rerender(<ThinkingEffect variant="preview" isThinking={true} thinkingTimeText="Thinking..." content={appended} />)
    const next = getPreviewText(getPreview(container))?.textContent ?? ''
    expect(next).toBe(normalized(appended))
    expect(next.startsWith(rendered)).toBe(true)
    expect(next.startsWith('older reasoning text ')).toBe(true)
    expect(next.endsWith('APPENDED-CHUNK')).toBe(true)
  })

  it('renders short content in full', () => {
    const { container } = render(
      <ThinkingEffect
        variant="preview"
        isThinking={true}
        expanded={false}
        thinkingTimeText="Thinking..."
        content="single incomplete line"
      />
    )
    const preview = getPreview(container)
    const text = getPreviewText(preview)
    expect(text?.textContent).toBe('single incomplete line')
    expectTailWindow(preview)
    expectPreviewTopFade(getPreviewTopFade(container), '0')
    expectUniformText(text)
  })

  it('preserves newlines inside the single text element', () => {
    const content = 'earlier line\nlatest line'
    const { container } = render(
      <ThinkingEffect variant="preview" isThinking={true} thinkingTimeText="Thinking..." content={content} />
    )
    const text = getPreviewText(getPreview(container))
    expect(text?.textContent).toBe(content)
    expect(text?.textContent).toContain('\n')
    expect(text?.childNodes).toHaveLength(1)
    expect(text?.firstChild?.nodeType).toBe(Node.TEXT_NODE)
    expectUniformText(text)
  })
  it('collapses blank-line runs in the collapsed preview tail', () => {
    const latest = 'Need increment _finished and notify when task done'
    const content = `${'previous paragraph text about incrementing counters '.repeat(24)}\n\n${latest}`
    const { container } = render(
      <ThinkingEffect variant="preview" isThinking={true} thinkingTimeText="Thinking..." content={content} />
    )
    const preview = getPreview(container)
    const text = getPreviewText(preview)
    const rendered = text?.textContent ?? ''
    expect(rendered).toBe(normalized(content))
    expect(rendered).not.toMatch(/\n(?:[ \t]*\n)+/)
    expect(rendered.endsWith(latest)).toBe(true)
    expect(rendered).toContain(`counters \n${latest}`)
    expectTailWindow(preview)
    expectUniformText(text)
  })

  it('collapses multiple blank-line variants to one newline', () => {
    const { container } = render(
      <ThinkingEffect
        variant="preview"
        isThinking={true}
        thinkingTimeText="Thinking..."
        content={'first paragraph\n\n\nsecond paragraph\n \nthird paragraph'}
      />
    )
    const text = getPreviewText(getPreview(container))
    expect(text?.textContent).toBe('first paragraph\nsecond paragraph\nthird paragraph')
    expect(text?.textContent).not.toMatch(/\n\n/)
    expectUniformText(text)
  })

  it('trims trailing newlines and spaces so the viewport bottom stays filled', () => {
    const content = `${'filler text '.repeat(100)}LATEST-CHUNK\n\n  `
    const { container } = render(
      <ThinkingEffect variant="preview" isThinking={true} thinkingTimeText="Thinking..." content={content} />
    )
    const rendered = getPreviewText(getPreview(container))?.textContent ?? ''
    expect(rendered.endsWith('LATEST-CHUNK')).toBe(true)
    expect(rendered).not.toMatch(/\n\s*$/)
    expect(rendered).not.toMatch(/[ \t]+$/)
  })

  it('renders no preview shell for content made only of newlines and spaces', () => {
    const { container } = render(
      <ThinkingEffect variant="preview" isThinking={true} thinkingTimeText="Thinking..." content={'\n\n \n\t  \n'} />
    )
    expect(getPreview(container)).toBeNull()
    expect(container.firstChild).toBeNull()
  })

  it('renders no preview shell for blank or whitespace-only content', () => {
    const { container } = render(
      <ThinkingEffect
        variant="preview"
        isThinking={true}
        expanded={false}
        thinkingTimeText="Thinking..."
        content={'  \n\t\n'}
      />
    )
    expect(getPreview(container)).toBeNull()
    expect(container.firstChild).toBeNull()
  })

  it('keeps one uniform text node with no per-line opacity, keyframes or geometry', () => {
    const { container } = render(
      <ThinkingEffect variant="preview" isThinking={true} thinkingTimeText="Thinking..." content={'a\nb\nc'} />
    )
    const preview = getPreview(container)
    const text = getPreviewText(preview)
    expectTailWindow(preview)
    expectUniformText(text)
    expect(text?.style.opacity).toBe('')
    expect(text?.getAttribute('data-thinking-effect')).toBeNull()
  })

  it('keeps the header variant free of preview content', () => {
    const content = 'x\ny'
    const { container } = render(
      <ThinkingEffect isThinking={false} expanded={true} thinkingTimeText="Thought" content={content} />
    )
    expect(getPreview(container)).toBeNull()
    expect(container.textContent).toContain('Thought')
    expect(container.textContent).not.toContain('x')
    expect(container.textContent).not.toContain('y')
  })

  it('keeps one fixed header node across fold and streaming state changes', () => {
    const { getByTestId, queryByText, rerender } = render(
      <ThinkingEffect isThinking={false} expanded={false} thinkingTimeText="Thought for 1.0s" content="line1" />
    )
    const title = getByTestId('thinking-header-title')
    expect(title.textContent).toBe('Thought for 1.0s')
    expect(title.getAttribute('data-thinking-effect')).toBe('header')
    expect(queryByText('line1')).toBeNull()

    rerender(
      <ThinkingEffect isThinking={true} expanded={true} thinkingTimeText="Thinking... 1.1s" content={'line1\nline2'} />
    )
    expect(getByTestId('thinking-header-title')).toBe(title)
    expect(title.getAttribute('data-expanded')).toBe('true')
    expect(queryByText('line2')).toBeNull()
  })
})
