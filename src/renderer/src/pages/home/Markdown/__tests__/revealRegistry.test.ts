import { afterEach, describe, expect, it } from 'vitest'

import { RevealRegistry } from '../revealRegistry'
import { buildGraphemeIndex } from '../revealStream'

const hasLoneSurrogate = (value: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)

const connectedSpan = (text: string) => {
  const span = document.createElement('span')
  span.textContent = text
  document.body.append(span)
  return span
}

describe('reveal registry DOM projection', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  it('projects a grapheme-safe boundary across full, partial and future units', () => {
    const registry = new RevealRegistry()
    const firstKey = {}
    const secondKey = {}
    const thirdKey = {}
    const first = connectedSpan('abcd')
    const second = connectedSpan('efgh')
    const third = connectedSpan('ijkl')

    registry.register(firstKey, first, { text: 'abcd', start: 0, end: 4 })
    registry.register(secondKey, second, { text: 'efgh', start: 4, end: 8 })
    registry.register(thirdKey, third, { text: 'ijkl', start: 8, end: 12 })

    expect(first.style.display).toBe('none')
    expect(second.style.display).toBe('none')
    expect(third.style.display).toBe('none')

    registry.project(6)
    expect(first.style.display).toBe('contents')
    expect(first.textContent).toBe('abcd')
    expect(second.style.display).toBe('contents')
    expect(second.textContent).toBe('ef')
    expect(third.style.display).toBe('none')
    expect(third.textContent).toBe('ijkl')

    registry.project(10)
    expect(second.textContent).toBe('efgh')
    expect(third.textContent).toBe('ij')

    registry.unregister(secondKey)
    registry.project(12)
    expect(second.textContent).toBe('efgh')
    expect(third.style.display).toBe('contents')
    expect(third.textContent).toBe('ijkl')
  })

  it('reveals everything exactly and keeps replacing units by stable key', () => {
    const registry = new RevealRegistry()
    const key = {}
    const span = connectedSpan('old')

    registry.register(key, span, { text: 'old', start: 0, end: 3 })
    registry.register(key, span, { text: 'new text', start: 0, end: 8 })
    expect(span.textContent).toBe('new text')
    expect(span.style.display).toBe('none')

    registry.revealAll()
    expect(span.style.display).toBe('contents')
    expect(span.textContent).toBe('new text')

    registry.clear()
    registry.project(0)
    expect(span.style.display).toBe('contents')
    expect(span.textContent).toBe('new text')
  })

  it('skips disconnected units rather than retaining detached DOM', () => {
    const registry = new RevealRegistry()
    const span = document.createElement('span')
    registry.register({}, span, { text: 'detached', start: 0, end: 8 })
    registry.project(0)
    expect(span.style.display).toBe('none')
    expect(span.textContent).toBe('detached')
  })
  it('reveals an entity/escape unit atomically when source and rendered lengths differ', () => {
    const registry = new RevealRegistry()
    // hast source `&amp; 😀 tail` is 13 code units; the rendered text node is 9.
    const rendered = '& 😀 tail'
    const span = connectedSpan(rendered)
    registry.register({}, span, { text: rendered, start: 0, end: 13 })

    for (const boundary of [1, 2, 3, 5, 8, 12]) {
      registry.project(boundary)
      expect(span.style.display).toBe('none')
      expect(span.textContent).toBe(rendered)
      expect(hasLoneSurrogate(span.textContent ?? '')).toBe(false)
    }

    registry.project(13)
    expect(span.style.display).toBe('contents')
    expect(span.textContent).toBe(rendered)
  })

  it('floor-snaps a direct unit to rendered grapheme boundaries on every frame', () => {
    const text = 'a👩‍💻e\u0301中文b'
    const registry = new RevealRegistry()
    const span = connectedSpan(text)
    registry.register({}, span, { text, start: 0, end: text.length })
    const cuts = buildGraphemeIndex(text).boundaries

    for (let boundary = 0; boundary <= text.length; boundary++) {
      registry.project(boundary)
      const shown = span.style.display === 'none' ? '' : (span.textContent ?? '')
      expect(cuts).toContain(shown.length)
      expect(hasLoneSurrogate(shown)).toBe(false)
      expect(text.startsWith(shown)).toBe(true)
    }
    expect(span.textContent).toBe(text)
  })

  it('keeps a late-registered unit revealed after a terminal revealAll', () => {
    const registry = new RevealRegistry()
    const early = connectedSpan('early')
    registry.register({}, early, { text: 'early', start: 0, end: 5 })
    registry.revealAll()
    expect(early.style.display).toBe('contents')

    // A post-terminal re-parse (e.g. math/plugin load) registers more units.
    const late = connectedSpan('late tail')
    registry.register({}, late, { text: 'late tail', start: 5, end: 14 })
    expect(late.style.display).toBe('contents')
    expect(late.textContent).toBe('late tail')

    // Projection resumes incremental mode: new units start hidden again.
    registry.project(0)
    const incremental = connectedSpan('next')
    registry.register({}, incremental, { text: 'next', start: 14, end: 18 })
    expect(incremental.style.display).toBe('none')
  })
})
