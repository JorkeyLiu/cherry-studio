/**
 * The titlebar row's horizontal allocation.
 *
 * The left float's width is `band − left inset − reserve`, so the reserve is the
 * whole statement of how much of the row the right tool group owns. These are
 * the only cases that matter: a real measurement, a measurement that does not
 * exist yet, and the degenerate ones where the honest answer is "no allocation"
 * (the left float then keeps its content-sized read instead of inventing space).
 */
import { describe, expect, it } from 'vitest'

import { resolveTitlebarRightReserve, TITLEBAR_RIGHT_RESERVE_VAR, TITLEBAR_ROW_GAP_PX } from '../titlebarFloatLayout'

describe('resolveTitlebarRightReserve', () => {
  it('reserves everything from the right group’s left edge to the band edge, plus the row gap', () => {
    // 654px chat column, the tool group starting 160px before its right edge.
    expect(resolveTitlebarRightReserve({ bandWidth: 654, rightFloatLeft: 494 })).toBe(654 - 494 + 8)
    // Sub-pixel geometry stays sub-pixel: the reserve is never rounded into a
    // fixed width of its own.
    expect(resolveTitlebarRightReserve({ bandWidth: 654.5, rightFloatLeft: 494.25 })).toBeCloseTo(168.25, 5)
    // A wider tool group takes more of the row; a narrower one gives it back.
    expect(resolveTitlebarRightReserve({ bandWidth: 654, rightFloatLeft: 464 })).toBe(
      resolveTitlebarRightReserve({ bandWidth: 654, rightFloatLeft: 494 })! + 30
    )
  })

  it('uses the shared row gap by default and honours an explicit one', () => {
    expect(TITLEBAR_ROW_GAP_PX).toBe(8)
    const measured = { bandWidth: 960, rightFloatLeft: 700 }
    expect(resolveTitlebarRightReserve(measured)).toBe(960 - 700 + TITLEBAR_ROW_GAP_PX)
    expect(resolveTitlebarRightReserve({ ...measured, gap: 0 })).toBe(260)
  })

  it('allocates nothing until the right group’s box is known', () => {
    expect(resolveTitlebarRightReserve({ bandWidth: 654, rightFloatLeft: null })).toBeNull()
    expect(resolveTitlebarRightReserve({ bandWidth: Number.NaN, rightFloatLeft: 494 })).toBeNull()
    expect(resolveTitlebarRightReserve({ bandWidth: 0, rightFloatLeft: 0 })).toBeNull()
    expect(resolveTitlebarRightReserve({ bandWidth: 654, rightFloatLeft: Number.POSITIVE_INFINITY })).toBeNull()
  })

  it('refuses a reserve that is not real remaining space', () => {
    // A right group reaching past the band edge, or filling the band entirely,
    // leaves no allocation: the fallback read wins over a negative box.
    expect(resolveTitlebarRightReserve({ bandWidth: 654, rightFloatLeft: 700 })).toBeNull()
    expect(resolveTitlebarRightReserve({ bandWidth: 654, rightFloatLeft: 0 })).toBeNull()
    expect(resolveTitlebarRightReserve({ bandWidth: 30, rightFloatLeft: 5 })).toBeNull()
    expect(resolveTitlebarRightReserve({ bandWidth: 654, rightFloatLeft: 494, gap: 700 })).toBeNull()
  })

  it('publishes exactly the box it computes', () => {
    // The var the band writes and the left float reads is the reserve itself,
    // with no fixed fraction of the window standing in for it.
    expect(TITLEBAR_RIGHT_RESERVE_VAR).toBe('--chat-titlebar-right-reserve')
    expect(TITLEBAR_RIGHT_RESERVE_VAR).not.toMatch(/vw|%/)
  })
})
