/**
 * Segment splitter for chunked thinking-body mount.
 *
 * Splits Markdown content into segments at blank-line boundaries outside
 * fenced code blocks, merging small paragraphs until a segment reaches
 * {@link THINKING_SEGMENT_MIN_CHARS} characters. Concatenating the result
 * (`join('')`) reproduces the original content exactly — separators stay
 * inside segment text. A single paragraph or fence larger than the target
 * stays whole (it may exceed the cap; acceptable by design).
 *
 * List heuristic (simple, documented): a blank-line boundary is unsafe —
 * i.e. never a cut — when the nearest non-blank line before it and the
 * nearest non-blank line after it look like parts of one list block:
 * the line after the blank run is a list item, or an indented continuation
 * (indent >= 2) following a list item / continuation. Tight lists have no
 * blank lines inside, so they are naturally one paragraph-run; loose lists
 * (blank lines between items) are kept together by this rule. Known minor
 * artifacts: a list immediately followed by an indented paragraph, or
 * deeply nested constructs, may be extended into the previous segment.
 */
export const THINKING_SEGMENT_MIN_CHARS = 1000

const LIST_ITEM_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/
const FENCE_RE = /^\s*(```+|~~~+)/

interface SegmentLine {
  raw: string
  isBlank: boolean
  /** Inside a fence, including the delimiter lines themselves. */
  inFence: boolean
  isListItem: boolean
  indent: number
}

const toLines = (content: string): SegmentLine[] => {
  const raws = content.split(/(?<=\n)/)
  let fenceMarker: string | null = null
  return raws.map((raw) => {
    const text = raw.endsWith('\n') ? raw.slice(0, -1) : raw
    const fenceMatch = text.match(FENCE_RE)
    let inFence = fenceMarker !== null
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (fenceMarker === null) {
        fenceMarker = marker
        inFence = true
      } else if (fenceMarker === marker) {
        fenceMarker = null
        inFence = true
      }
    }
    const leading = text.match(/^[ \t]*/)?.[0] ?? ''
    return {
      raw,
      isBlank: text.trim() === '',
      inFence,
      isListItem: LIST_ITEM_RE.test(text),
      indent: leading.replace(/\t/g, '  ').length
    }
  })
}

/** Is the boundary after `index` (a blank-line run end) safe to cut at? */
const isSafeBoundary = (lines: SegmentLine[], index: number): boolean => {
  // `index` is the first line of the next chunk (non-blank) or lines.length.
  if (index >= lines.length) return true
  // Never cut inside a fence.
  if (lines[index].inFence) return false
  let prev = index - 1
  while (prev >= 0 && lines[prev].isBlank) prev -= 1
  if (prev < 0) return true
  if (lines[prev].inFence) {
    // Previous non-blank is a fence line: cutting AFTER a closed fence is
    // safe only when that fence is closed (prev is its closing delimiter),
    // which holds here because lines[index] is outside the fence.
    return true
  }
  const next = lines[index]
  const prevIsListContext = lines[prev].isListItem || (lines[prev].indent >= 2 && prev > 0)
  // Loose-list continuation: blank line(s) then another item, or an
  // indented continuation of the previous item.
  if (prevIsListContext && next.isListItem) return false
  if (lines[prev].isListItem && next.indent >= 2 && !next.isListItem) return false
  return true
}

export function splitThinkingSegments(content: string): string[] {
  if (!content || !/\S/.test(content)) return []
  const lines = toLines(content)
  const segments: string[] = []
  let current = ''
  for (let i = 0; i < lines.length; i += 1) {
    current += lines[i].raw
    const atEnd = i === lines.length - 1
    // A cut is only considered at the end of a blank-line run (or EOF),
    // outside fences, and only once the segment reached the minimum size.
    const nextIsNewBlock = atEnd || !lines[i + 1].isBlank
    if (!nextIsNewBlock) continue
    if (lines[i].inFence) continue
    if (!lines[i].isBlank && !atEnd) continue
    if (current.length < THINKING_SEGMENT_MIN_CHARS && !atEnd) continue
    if (!isSafeBoundary(lines, i + 1)) continue
    segments.push(current)
    current = ''
  }
  if (current) segments.push(current)
  return segments
}

/** Number of leading segments for the first (immediate) chunk mount. */
export function firstChunkSegmentCount(segments: string[]): number {
  if (segments.length === 0) return 0
  let total = 0
  for (let i = 0; i < segments.length; i += 1) {
    total += segments[i].length
    if (total >= THINKING_SEGMENT_MIN_CHARS) return i + 1
  }
  return segments.length
}
