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

/** Count DOM reads so "untouched" completed units are observable, not timed. */
const trackedSpan = (text: string) => {
  const span = connectedSpan(text)
  const reads = { connected: 0, display: 0, text: 0 }
  Object.defineProperty(span, 'isConnected', {
    configurable: true,
    get() {
      reads.connected += 1
      return true
    }
  })
  const display = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'display')!
  Object.defineProperty(span.style, 'display', {
    configurable: true,
    get() {
      reads.display += 1
      return display.get!.call(span.style) as string
    },
    set(value: string) {
      display.set!.call(span.style, value)
    }
  })
  const textContent = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')!
  Object.defineProperty(span, 'textContent', {
    configurable: true,
    get() {
      reads.text += 1
      return textContent.get!.call(span) as string
    },
    set(value: string) {
      textContent.set!.call(span, value)
    }
  })
  return { span, reads }
}

/** Record every grapheme segmentation while delegating to the real segmenter. */
const withSegmenterSpy = <T>(run: (calls: string[]) => T): T => {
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

  it('does not revisit a fully displayed unit on later frames', () => {
    const registry = new RevealRegistry()
    const done = trackedSpan('abcd')
    const partial = trackedSpan('efgh')
    registry.register({}, done.span, { text: 'abcd', start: 0, end: 4 })
    registry.register({}, partial.span, { text: 'efgh', start: 4, end: 8 })

    registry.project(6)
    expect(done.span.style.display).toBe('contents')
    expect(partial.span.textContent).toBe('ef')
    const before = { ...done.reads }

    registry.project(7)
    registry.project(8)
    expect(done.reads.connected).toBe(before.connected)
    expect(done.reads.display).toBe(before.display)
    expect(done.reads.text).toBe(before.text)
  })

  it('initializes an updated unit from the last boundary without hiding shown text', () => {
    const registry = new RevealRegistry()
    const span = connectedSpan('abcdef')
    const key = {}
    registry.register(key, span, { text: 'abcdef', start: 0, end: 6 })
    registry.project(4)
    expect(span.textContent).toBe('abcd')
    expect(span.style.display).toBe('contents')

    // Same DOM identity, grown text from a new parsed snapshot.
    registry.register(key, span, { text: 'abcdefghij', start: 0, end: 10 })
    expect(span.style.display).toBe('contents')
    expect(span.textContent).toBe('abcd')
    registry.project(6)
    expect(span.textContent).toBe('abcdef')
  })

  it('rebuilds active units on a backwards cursor and resets accurately', () => {
    const registry = new RevealRegistry()
    const a = connectedSpan('abcd')
    const b = connectedSpan('efgh')
    const c = connectedSpan('ijkl')
    registry.register({}, a, { text: 'abcd', start: 0, end: 4 })
    registry.register({}, b, { text: 'efgh', start: 4, end: 8 })
    registry.register({}, c, { text: 'ijkl', start: 8, end: 12 })

    registry.project(10)
    expect(a.textContent).toBe('abcd')
    expect(b.textContent).toBe('efgh')
    expect(c.textContent).toBe('ij')

    registry.project(2)
    expect(a.textContent).toBe('ab')
    expect(b.style.display).toBe('none')
    expect(c.style.display).toBe('none')

    registry.project(12)
    expect(a.textContent).toBe('abcd')
    expect(b.textContent).toBe('efgh')
    expect(c.textContent).toBe('ijkl')
  })

  it('keeps registration for terminal reveal and late changed registration without hiding', () => {
    const registry = new RevealRegistry()
    const early = connectedSpan('early')
    registry.register({}, early, { text: 'early', start: 0, end: 5 })
    registry.project(3)
    registry.revealAll()
    expect(early.textContent).toBe('early')

    const late = connectedSpan('late tail')
    registry.register({}, late, { text: 'late tail', start: 5, end: 14 })
    expect(late.style.display).toBe('contents')
    expect(late.textContent).toBe('late tail')

    // Incremental projection resumes: both units follow the boundary again.
    registry.project(0)
    expect(early.style.display).toBe('none')
    expect(late.style.display).toBe('none')
    registry.project(9)
    expect(early.textContent).toBe('early')
    expect(late.textContent).toBe('late')
  })

  it('never segments a fully revealed unit on register or revealAll', () => {
    withSegmenterSpy((calls) => {
      const registry = new RevealRegistry()
      const first = connectedSpan('a👩‍💻e\u0301b')
      registry.register({}, first, { text: 'a👩‍💻e\u0301b', start: 0, end: 8 })
      registry.revealAll()

      const second = connectedSpan('中文 tail')
      registry.register({}, second, { text: '中文 tail', start: 8, end: 17 })
      registry.revealAll()

      expect(first.textContent).toBe('a👩‍💻e\u0301b')
      expect(second.textContent).toBe('中文 tail')
      expect(calls).toHaveLength(0)
    })
  })

  it('segments only on a partial cut and caches per registered text', () => {
    withSegmenterSpy((calls) => {
      const registry = new RevealRegistry()
      const key = {}
      const text = 'a👩‍💻e\u0301中文b'
      const span = connectedSpan(text)

      registry.register(key, span, { text, start: 0, end: text.length })
      expect(calls).toHaveLength(0)

      registry.project(2)
      expect(calls).toEqual([text])
      const shown = span.textContent ?? ''
      expect(text.startsWith(shown)).toBe(true)
      expect(hasLoneSurrogate(shown)).toBe(false)

      // Later partial frames and an identical re-registration reuse the cache.
      registry.project(4)
      registry.project(6)
      registry.register(key, span, { text, start: 0, end: text.length })
      registry.project(5)
      expect(calls).toHaveLength(1)

      // Replacement text drops the cache.
      const replaced = `${text} tail`
      registry.register(key, span, { text: replaced, start: 0, end: replaced.length })
      registry.project(3)
      expect(calls).toEqual([text, replaced])

      // Reset drops the unit: a fresh registration segments again.
      registry.clear()
      registry.register(key, span, { text, start: 0, end: text.length })
      registry.project(2)
      expect(calls).toHaveLength(3)
    })
  })
})
