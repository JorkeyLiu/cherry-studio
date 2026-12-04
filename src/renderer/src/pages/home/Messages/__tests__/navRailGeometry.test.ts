import { describe, expect, it } from 'vitest'

import { COMPOSER_FLOATING_CONTROL_INSET_PX } from '../composerFloatingBand'
import {
  INPUTBAR_OUTER_SIDE_PAD_PX,
  NAV_GUTTER_INSET_PX,
  NAV_RAIL_AXIS_PX,
  NAV_RAIL_BODY_INLINE_PAD_PX,
  NAV_RAIL_DOT_HALF_PX,
  NAV_SCROLLBAR_GUTTER_PX,
  resolveTopicSegmentDrawerAnchorLeft,
  resolveTopicSegmentDrawerCanvasLeft
} from '../navRailGeometry'

/**
 * Right-side rail axis derives from the scrollbar gutter, right inset, body
 * padding and dot half, while the bottom-left drawer keeps its historical
 * left inset independent of navigation state.
 */
describe('navRailGeometry shared axis', () => {
  it('builds the right-side rail axis from scrollbar gutter, inset, body padding and dot half', () => {
    expect(NAV_RAIL_AXIS_PX).toBe(
      NAV_SCROLLBAR_GUTTER_PX + NAV_GUTTER_INSET_PX + NAV_RAIL_BODY_INLINE_PAD_PX + NAV_RAIL_DOT_HALF_PX
    )
  })

  it('keeps the bottom-left drawer anchor at its historical inset regardless of navigation', () => {
    expect(resolveTopicSegmentDrawerAnchorLeft(false)).toBe(COMPOSER_FLOATING_CONTROL_INSET_PX)
    expect(resolveTopicSegmentDrawerAnchorLeft(true)).toBe(COMPOSER_FLOATING_CONTROL_INSET_PX)
  })

  it('keeps the fixed canvas drawer trigger at INPUTBAR_OUTER_SIDE_PAD_PX regardless of navigation', () => {
    expect(resolveTopicSegmentDrawerCanvasLeft(false)).toBe(INPUTBAR_OUTER_SIDE_PAD_PX)
    expect(resolveTopicSegmentDrawerCanvasLeft(true)).toBe(INPUTBAR_OUTER_SIDE_PAD_PX)
  })
})
