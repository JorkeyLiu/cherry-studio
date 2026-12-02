import { describe, expect, it } from 'vitest'

import {
  advanceRevealCursor,
  buildGraphemeIndex,
  createRevealCursorState,
  DEFAULT_REVEAL_TIMING,
  graphemeOffset,
  noteRevealTarget
} from '../revealStream'

describe('streaming reveal cursor', () => {
  it('segments grapheme clusters and slices only at safe boundaries', () => {
    const source = 'a👩‍💻e\u0301b'
    const index = buildGraphemeIndex(source)

    expect(index.source).toBe(source)
    expect(index.boundaries).toEqual([0, 1, 6, 8, 9])
    expect(index.length).toBe(4)
    expect(graphemeOffset(index, 0)).toBe(0)
    expect(graphemeOffset(index, 1)).toBe(1)
    expect(graphemeOffset(index, 2)).toBe(6)
    expect(graphemeOffset(index, 3)).toBe(8)
    expect(graphemeOffset(index, 4)).toBe(9)
    expect(graphemeOffset(index, 99)).toBe(9)
  })

  it('falls back to code-point boundaries when Intl.Segmenter is unavailable', () => {
    const original = Intl.Segmenter
    try {
      // @ts-expect-error simulate an older runtime
      delete Intl.Segmenter
      const index = buildGraphemeIndex('a👩b')
      expect(index.boundaries).toEqual([0, 1, 3, 4])
    } finally {
      Object.defineProperty(Intl, 'Segmenter', { value: original, configurable: true, writable: true })
    }
  })

  it('advances across multiple elapsed frames instead of one chunk-sized jump', () => {
    const source = 'alpha beta gamma delta epsilon zeta omega'
    const index = buildGraphemeIndex(source)
    let state = createRevealCursorState(index.length - 20, 1000)
    state = noteRevealTarget(state, index.length, 1050)

    const offsets = [graphemeOffset(index, state.cursor)]
    for (let now = 1066; now <= 1130; now += 16) {
      state = advanceRevealCursor(state, now).state
      offsets.push(graphemeOffset(index, state.cursor))
    }

    expect(offsets.length).toBeGreaterThan(3)
    for (let i = 1; i < offsets.length; i++) {
      expect(offsets[i]).toBeGreaterThanOrEqual(offsets[i - 1])
    }
    expect(new Set(offsets).size).toBeGreaterThan(2)
    expect(offsets[0]).toBeLessThan(source.length)
    expect(offsets.at(-1)).toBeLessThanOrEqual(source.length)
  })

  it('closes a very large backlog within the bounded lag + catchup window', () => {
    const timing = DEFAULT_REVEAL_TIMING
    let state = createRevealCursorState(0, 0)
    state = noteRevealTarget(state, 10_000, 0)
    expect(state.cursor).toBe(0)

    let now = 0
    while (state.cursor < state.target && now <= timing.lagMs + timing.maxCatchupMs) {
      now += 16
      state = advanceRevealCursor(state, now, timing).state
    }

    expect(state.cursor).toBe(state.target)
    expect(now).toBeLessThanOrEqual(timing.lagMs + timing.maxCatchupMs + 16)
  })

  it('applies immediate semantics without leaving a stale cursor behind', () => {
    let state = createRevealCursorState(2, 0)
    state = noteRevealTarget(state, 40, 10)
    expect(state.cursor).toBe(2)

    const advanced = advanceRevealCursor(state, 26, DEFAULT_REVEAL_TIMING, true)
    expect(advanced.changed).toBe(true)
    expect(advanced.state.cursor).toBe(40)

    const again = advanceRevealCursor(advanced.state, 42, DEFAULT_REVEAL_TIMING, true)
    expect(again.changed).toBe(false)
    expect(again.state.cursor).toBe(40)
  })

  it('never moves backwards when a new target is smaller than the visible cursor', () => {
    let state = createRevealCursorState(30, 0)
    state = noteRevealTarget(state, 10, 16)
    const advanced = advanceRevealCursor(state, 32)
    expect(advanced.state.cursor).toBe(10)
  })
})
