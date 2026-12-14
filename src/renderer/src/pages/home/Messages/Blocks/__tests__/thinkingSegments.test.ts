import { describe, expect, it } from 'vitest'

import { firstChunkSegmentCount, splitThinkingSegments } from '../thinkingSegments'

const para = (label: string, chars: number) => label.repeat(Math.ceil(chars / label.length)).slice(0, chars)

describe('splitThinkingSegments', () => {
  it('returns [] for empty / whitespace content', () => {
    expect(splitThinkingSegments('')).toEqual([])
    expect(splitThinkingSegments('  \n\n ')).toEqual([])
  })

  it('join reproduces the original exactly', () => {
    const content = `${para('alpha ', 600)}\n\n${para('beta ', 600)}\n\n${para('gamma ', 600)}\n`
    const segments = splitThinkingSegments(content)
    expect(segments.join('')).toBe(content)
    expect(segments.length).toBeGreaterThan(1)
  })

  it('merges small paragraphs until ~1000 chars before cutting', () => {
    const p1 = para('a', 400)
    const p2 = para('b', 400)
    const p3 = para('c', 400)
    const p4 = para('d', 1200)
    const content = [p1, p2, p3, p4].join('\n\n')
    const segments = splitThinkingSegments(content)
    // First segment must contain the three small paragraphs merged (>=1000),
    // not cut after the first 400-char paragraph.
    expect(segments[0]).toContain(p1)
    expect(segments[0]).toContain(p2)
    expect(segments[0]).toContain(p3)
    expect(segments[0].length).toBeGreaterThanOrEqual(1000)
    expect(segments.join('')).toBe(content)
  })

  it('keeps a fenced block with blank lines inside in one segment', () => {
    const fence = '```ts\nline one\n\nline two\n\nline three\n```'
    const content = `${para('x', 1100)}\n\n${fence}\n\n${para('y', 1100)}`
    const segments = splitThinkingSegments(content)
    expect(segments.join('')).toBe(content)
    const owner = segments.find((s) => s.includes('```ts'))
    expect(owner).toBeTruthy()
    expect(owner).toContain('line one')
    expect(owner).toContain('line three')
    expect(owner).toContain('```')
    // Fence body must not be split across segments.
    expect(segments.filter((s) => s.includes('line two'))).toHaveLength(1)
  })

  it('keeps a mega fence whole even above the cap', () => {
    const fence = `\`\`\`\n${para('code', 5000)}\n\`\`\``
    const content = `${fence}\n\n${para('z', 1200)}`
    const segments = splitThinkingSegments(content)
    expect(segments[0]).toContain(para('code', 5000))
    expect(segments.join('')).toBe(content)
  })

  it('does not split a loose list mid-list', () => {
    const intro = para('intro ', 1100)
    const item1 = '- first item with some text'
    const item2 = '- second item with some text'
    const item3 = '- third item with some text'
    const tail = para('tail ', 1100)
    const content = [intro, item1, item2, item3, tail].join('\n\n')
    const segments = splitThinkingSegments(content)
    expect(segments.join('')).toBe(content)
    const listSegments = segments.filter((s) => s.includes('- first item'))
    expect(listSegments).toHaveLength(1)
    // All three items live in that same segment (boundary inside list is unsafe).
    expect(listSegments[0]).toContain(item2)
    expect(listSegments[0]).toContain(item3)
  })

  it('firstChunkSegmentCount exceeds ~1000 chars or returns first segment', () => {
    expect(firstChunkSegmentCount([])).toBe(0)
    expect(firstChunkSegmentCount(['short'])).toBe(1)
    expect(firstChunkSegmentCount([para('a', 600), para('b', 600), para('c', 600)])).toBe(2)
    expect(firstChunkSegmentCount([para('a', 1500), para('b', 1500)])).toBe(1)
  })
})
