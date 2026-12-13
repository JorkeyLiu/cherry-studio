import { describe, expect, it } from 'vitest'

import { planStreamingAutoStop, resolveViewportTopInset } from '../streamingAutoStop'

describe('streaming auto-stop geometry', () => {
  it('keeps normal bottom follow while the row start is still inside the viewport', () => {
    // Short reply: the row starts at document y=120 and the physical bottom
    // is only 100, so following to the bottom leaves the row start 20px below
    // the usable top — no stop, ordinary bottom follow continues.
    expect(planStreamingAutoStop({ bottomTarget: 100, scrollTop: 0, rowViewportTop: 120, viewportInset: 0 })).toEqual({
      stop: false,
      clampedScrollTop: 100
    })
  })

  it('stops before following would push the row start above the viewport top', () => {
    // Row start at document y=240; following to bottom 600 would put it at
    // -360. Clamp at 240 so the start sits exactly at the usable top.
    expect(planStreamingAutoStop({ bottomTarget: 600, scrollTop: 100, rowViewportTop: 140, viewportInset: 0 })).toEqual(
      {
        stop: true,
        clampedScrollTop: 240
      }
    )
  })

  it('keeps the pinned heading below the floating band by clamping at the inset line', () => {
    // Same row, but the scroll host declares 44px of top clearance: the clamp
    // lands the row start on y=44 instead of y=0 so the avatar/model heading is
    // not hidden under the titlebar.
    expect(
      planStreamingAutoStop({ bottomTarget: 600, scrollTop: 100, rowViewportTop: 140, viewportInset: 44 })
    ).toEqual({
      stop: true,
      clampedScrollTop: 196
    })
  })

  it('does not stop when following lands the row exactly on the inset line', () => {
    // Threshold: bottom 196 is the position that puts the row start at 44.
    expect(
      planStreamingAutoStop({ bottomTarget: 196, scrollTop: 100, rowViewportTop: 140, viewportInset: 44 })
    ).toEqual({
      stop: false,
      clampedScrollTop: 196
    })
  })

  it('clamps back up if detection happens after the row start passed the inset line', () => {
    // Row start already above the usable top (viewport y=-80): re-clamp to 44.
    const decision = planStreamingAutoStop({
      bottomTarget: 700,
      scrollTop: 300,
      rowViewportTop: -80,
      viewportInset: 44
    })
    expect(decision).toEqual({ stop: true, clampedScrollTop: 176 })
  })

  it('does not stop when bottom and row start coincide', () => {
    expect(planStreamingAutoStop({ bottomTarget: 240, scrollTop: 100, rowViewportTop: 140, viewportInset: 0 })).toEqual(
      {
        stop: false,
        clampedScrollTop: 240
      }
    )
  })

  it('constrains the clamp to the reachable scroll range at the top edge', () => {
    // The row starts at document y=30, above the 44px inset, but scrollTop
    // cannot go below 0: the physical edge is the truthful clamp.
    expect(planStreamingAutoStop({ bottomTarget: 600, scrollTop: 0, rowViewportTop: 30, viewportInset: 44 })).toEqual({
      stop: true,
      clampedScrollTop: 0
    })
  })

  it('treats a non-finite or negative inset as no clearance', () => {
    expect(
      planStreamingAutoStop({ bottomTarget: 600, scrollTop: 100, rowViewportTop: 140, viewportInset: Number.NaN })
    ).toEqual({
      stop: true,
      clampedScrollTop: 240
    })
    expect(
      planStreamingAutoStop({ bottomTarget: 600, scrollTop: 100, rowViewportTop: 140, viewportInset: -20 })
    ).toEqual({
      stop: true,
      clampedScrollTop: 240
    })
  })

  it('fails closed on non-finite geometry', () => {
    expect(planStreamingAutoStop(null)).toBeNull()
    expect(planStreamingAutoStop(undefined)).toBeNull()
    expect(
      planStreamingAutoStop({ bottomTarget: Number.NaN, scrollTop: 0, rowViewportTop: 10, viewportInset: 0 })
    ).toBeNull()
    expect(
      planStreamingAutoStop({
        bottomTarget: 10,
        scrollTop: Number.POSITIVE_INFINITY,
        rowViewportTop: 10,
        viewportInset: 0
      })
    ).toBeNull()
    expect(
      planStreamingAutoStop({ bottomTarget: 10, scrollTop: 0, rowViewportTop: Number.NaN, viewportInset: 0 })
    ).toBeNull()
  })
})

describe('manual bottom resume boundary', () => {
  // Row doc top 740, usable top line 696 (scrollTop 600 + rowViewportTop 140 - inset 44).
  const geometry = { scrollTop: 600, rowViewportTop: 140, viewportInset: 44 }

  it('keeps the cap when the top-edge arrival is still ahead at resume', () => {
    // Current content bottom 690 is below the arrival line 696: following
    // continues until the ordinary cap fires, exactly as on send-follow.
    expect(planStreamingAutoStop({ bottomTarget: 690, ...geometry, manualBottomResume: true })).toEqual({
      stop: false,
      clampedScrollTop: 690
    })
  })

  it('settles follow-to-end when the arrival is already behind at resume', () => {
    // Bottom 900 is past the arrival line: the reply already spans more than
    // one usable viewport, so no future arrival can stop the user's return.
    expect(planStreamingAutoStop({ bottomTarget: 900, ...geometry, manualBottomResume: true })).toEqual({
      stop: false,
      clampedScrollTop: 900,
      boundaryAlreadyReached: true
    })
  })

  it('treats the exact arrival line as already reached on manual resume', () => {
    expect(planStreamingAutoStop({ bottomTarget: 696, ...geometry, manualBottomResume: true })).toEqual({
      stop: false,
      clampedScrollTop: 696,
      boundaryAlreadyReached: true
    })
  })

  it('still stops at the same geometry without a manual resume', () => {
    expect(planStreamingAutoStop({ bottomTarget: 900, ...geometry })).toEqual({
      stop: true,
      clampedScrollTop: 696
    })
  })
})

describe('viewport top inset resolution', () => {
  it('parses a pixel scroll-padding-top', () => {
    expect(resolveViewportTopInset('44px')).toBe(44)
    expect(resolveViewportTopInset(' 64.5px ')).toBe(64.5)
  })

  it('falls back to 0 for missing, non-numeric, or non-positive values', () => {
    expect(resolveViewportTopInset('')).toBe(0)
    expect(resolveViewportTopInset('auto')).toBe(0)
    expect(resolveViewportTopInset('-8px')).toBe(0)
    expect(resolveViewportTopInset('NaN')).toBe(0)
    expect(resolveViewportTopInset(null)).toBe(0)
    expect(resolveViewportTopInset(undefined)).toBe(0)
  })
})
