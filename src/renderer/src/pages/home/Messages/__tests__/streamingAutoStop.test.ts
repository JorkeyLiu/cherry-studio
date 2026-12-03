import { describe, expect, it } from 'vitest'

import { planStreamingAutoStop } from '../streamingAutoStop'

describe('streaming auto-stop geometry', () => {
  it('keeps normal bottom follow while the row start is still inside the viewport', () => {
    // Short reply: the row starts at document y=120 and the physical bottom
    // is only 100, so following to the bottom leaves the row start 20px below
    // the usable top — no stop, ordinary bottom follow continues.
    expect(planStreamingAutoStop({ bottomTarget: 100, scrollTop: 0, rowViewportTop: 120 })).toEqual({
      stop: false,
      clampedScrollTop: 100
    })
  })

  it('stops before following would push the row start above the viewport top', () => {
    // Row start at document y=240; following to bottom 600 would put it at
    // -360. Clamp at 240 so the start sits exactly at the usable top.
    expect(planStreamingAutoStop({ bottomTarget: 600, scrollTop: 100, rowViewportTop: 140 })).toEqual({
      stop: true,
      clampedScrollTop: 240
    })
  })

  it('clamps back up if detection happens after the row start passed the top', () => {
    const decision = planStreamingAutoStop({ bottomTarget: 700, scrollTop: 300, rowViewportTop: -80 })
    expect(decision).toEqual({ stop: true, clampedScrollTop: 220 })
  })

  it('does not stop when bottom and row start coincide', () => {
    expect(planStreamingAutoStop({ bottomTarget: 240, scrollTop: 100, rowViewportTop: 140 })).toEqual({
      stop: false,
      clampedScrollTop: 240
    })
  })

  it('fails closed on non-finite geometry', () => {
    expect(planStreamingAutoStop(null)).toBeNull()
    expect(planStreamingAutoStop(undefined)).toBeNull()
    expect(planStreamingAutoStop({ bottomTarget: Number.NaN, scrollTop: 0, rowViewportTop: 10 })).toBeNull()
    expect(
      planStreamingAutoStop({ bottomTarget: 10, scrollTop: Number.POSITIVE_INFINITY, rowViewportTop: 10 })
    ).toBeNull()
    expect(planStreamingAutoStop({ bottomTarget: 10, scrollTop: 0, rowViewportTop: Number.NaN })).toBeNull()
  })
})
