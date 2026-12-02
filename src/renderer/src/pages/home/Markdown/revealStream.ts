/**
 * Grapheme-safe visible-progress projection for streaming Markdown.
 *
 * The Markdown parser still receives the whole document snapshot. This module
 * only turns a source offset into a bounded visible cursor; it never slices the
 * Markdown source for reparsing and never owns message content.
 */

export interface GraphemeIndex {
  /** Source used to build the index. */
  source: string
  /** Start code-unit offset of every grapheme, plus one final `source.length`. */
  boundaries: number[]
  /** Number of graphemes (the last valid cursor value). */
  length: number
}

/** The only `Intl.Segmenter` surface the index builder needs (injectable in tests). */
export interface GraphemeSegmenter {
  segment(input: string): Iterable<{ index: number }>
}

const createDefaultSegmenter = (): GraphemeSegmenter | null => {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    return new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  }
  return null
}

/** Grapheme starts of `source`, including `0` and `source.length`. */
const segmentBoundaries = (source: string, segmenter: GraphemeSegmenter | null): number[] => {
  const boundaries: number[] = []
  if (segmenter) {
    for (const segment of segmenter.segment(source)) boundaries.push(segment.index)
  } else {
    for (let offset = 0; offset < source.length; ) {
      boundaries.push(offset)
      const codePoint = source.codePointAt(offset) ?? 0
      offset += codePoint > 0xffff ? 2 : 1
    }
  }
  boundaries.push(source.length)
  return boundaries
}

const sameBoundaries = (left: number[], right: number[]): boolean => {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/** Build a reusable grapheme index for one document snapshot. */
export function buildGraphemeIndex(source: string, segmenter?: GraphemeSegmenter | null): GraphemeIndex {
  const actual = segmenter === undefined ? createDefaultSegmenter() : segmenter
  const boundaries = segmentBoundaries(source, actual)
  return { source, boundaries, length: boundaries.length - 1 }
}

/**
 * Reuse an index when a snapshot only appends to the previous source.
 *
 * Identical text returns the very same object (zero segmentation). A non-prefix
 * rewrite builds a fresh full index, so nothing outlives its block/message.
 * For a prefix append, segmentation starts at the last grapheme and covers only
 * a short tail. A second run carrying one grapheme of left context verifies the
 * restart is still a real boundary and that both runs agree from there; when a
 * combining mark, ZWJ, regional-indicator pair, CRLF, skin-tone modifier, Indic
 * conjunct or a completed surrogate pair changed an earlier boundary, the
 * overlap widens one grapheme at a time and the extreme case re-segments the
 * whole source. The result always equals `buildGraphemeIndex(source)`.
 *
 * Immutability is kept: a fresh boundary array is produced and the stable
 * prefix is copied (O(n) in grapheme count). The gain is avoiding a repeated
 * full Intl.Segmenter pass, not an O(delta) array claim. Never slices a broken
 * surrogate: boundaries always come from a complete segmenter run.
 */
export function appendGraphemeIndex(
  previous: GraphemeIndex,
  source: string,
  segmenter?: GraphemeSegmenter | null
): GraphemeIndex {
  if (source === previous.source) return previous
  if (!source.startsWith(previous.source)) return buildGraphemeIndex(source, segmenter)

  const actual = segmenter === undefined ? createDefaultSegmenter() : segmenter

  for (let start = Math.max(0, previous.length - 1); start >= 0; start--) {
    const restartOffset = previous.boundaries[start] ?? 0
    const boundaries = segmentBoundaries(source.slice(restartOffset), actual).map((offset) => restartOffset + offset)

    // Starting at offset 0 already re-segments the whole document.
    if (start === 0) return { source, boundaries, length: boundaries.length - 1 }

    // A run that begins at a boundary loses the left context UAX #29 uses for
    // ZWJ, Indic and regional-indicator clusters. Re-segment one grapheme
    // earlier: the restart must still be a boundary there and both runs must
    // agree from the restart onward, otherwise widen conservatively.
    const contextOffset = previous.boundaries[start - 1] ?? 0
    const withContext = segmentBoundaries(source.slice(contextOffset), actual).map((offset) => contextOffset + offset)
    if (!withContext.includes(restartOffset)) continue
    const fromRestart = withContext.filter((offset) => offset >= restartOffset)
    if (!sameBoundaries(fromRestart, boundaries)) continue

    const prefix = previous.boundaries.slice(0, start)
    return { source, boundaries: prefix.concat(boundaries), length: prefix.length + boundaries.length - 1 }
  }

  return buildGraphemeIndex(source, actual)
}

export interface RevealCursorState {
  cursor: number
  target: number
  targetChangedAt: number
  lastFrameAt: number
  /** Estimated graphemes/ms, used only to keep the lag time-bounded. */
  rate: number
}

export interface RevealTiming {
  lagMs: number
  maxCatchupMs: number
}

export const DEFAULT_REVEAL_TIMING: RevealTiming = {
  // Extra presentation lag stays below one normal UI reaction window.
  lagMs: 90,
  // Once backlog exceeds the lag budget, the visible cursor closes it here.
  maxCatchupMs: 120
}

const MIN_RATE = 0.12
const MAX_RATE = 2

const clampRate = (value: number) => Math.min(MAX_RATE, Math.max(MIN_RATE, value))

/** Code-unit boundary for a grapheme cursor; always safe to slice at. */
export function graphemeOffset(index: GraphemeIndex, cursor: number): number {
  const safe = Math.min(index.length, Math.max(0, Math.floor(cursor)))
  return index.boundaries[safe] ?? index.source.length
}

export function createRevealCursorState(target: number, now: number): RevealCursorState {
  const safe = Math.max(0, Math.floor(target))
  return { cursor: safe, target: safe, targetChangedAt: now, lastFrameAt: now, rate: MIN_RATE }
}

/**
 * Record a new parsed target without moving the cursor. The rate estimate is
 * deliberately bounded so a single very large chunk cannot create an unbounded
 * lag measured in graphemes.
 */
export function noteRevealTarget(state: RevealCursorState, target: number, now: number): RevealCursorState {
  const safe = Math.max(0, Math.floor(target))
  if (safe === state.target) return state
  const added = Math.max(0, safe - state.target)
  const elapsed = Math.max(1, now - state.targetChangedAt)
  const observed = added > 0 ? clampRate(added / elapsed) : state.rate
  const rate = clampRate(state.rate * 0.7 + observed * 0.3)
  return { ...state, target: safe, targetChangedAt: now, rate }
}

export interface RevealAdvance {
  state: RevealCursorState
  changed: boolean
}

/**
 * Advance the visible cursor from elapsed time, never from a per-character
 * timer. `immediate` is used for terminal states, hidden/reduced-motion pages,
 * and exact rewrites.
 *
 * The lag is time-bounded, not grapheme-bounded: after a target is noted, the
 * cursor is scheduled to reach it within `lagMs + maxCatchupMs` even for a very
 * large burst. Chunks arriving meanwhile restart that bounded deadline.
 */
export function advanceRevealCursor(
  state: RevealCursorState,
  now: number,
  timing: RevealTiming = DEFAULT_REVEAL_TIMING,
  immediate = false
): RevealAdvance {
  const elapsed = Math.max(0, now - state.lastFrameAt)
  if (immediate || state.target <= state.cursor) {
    if (state.cursor === state.target && !immediate) {
      return { state: { ...state, lastFrameAt: now }, changed: false }
    }
    return { state: { ...state, cursor: state.target, lastFrameAt: now }, changed: state.cursor !== state.target }
  }

  const gap = state.target - state.cursor
  const lagGraphemes = Math.max(1, Math.ceil(state.rate * timing.lagMs))
  const sinceTarget = Math.max(0, now - state.targetChangedAt)
  const deadline = state.targetChangedAt + timing.lagMs + timing.maxCatchupMs
  const remaining = Math.max(1, deadline - now)

  let step = state.rate * elapsed
  // Either the ordinary lag window has closed, or this burst is larger than the
  // bounded lag budget. In both cases catch up to the whole current target.
  if (sinceTarget >= timing.lagMs || gap > lagGraphemes + state.rate * timing.maxCatchupMs) {
    step = Math.max(step, (gap / remaining) * elapsed)
  }

  const nextCursor = Math.min(state.target, state.cursor + Math.max(1, Math.floor(step)))
  return {
    state: { ...state, cursor: nextCursor, lastFrameAt: now },
    changed: nextCursor !== state.cursor
  }
}
