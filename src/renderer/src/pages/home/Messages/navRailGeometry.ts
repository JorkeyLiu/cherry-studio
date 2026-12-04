/**
 * Shared navigation-rail axis geometry.
 *
 * Single source for the horizontal axis the right-side MessageOutline compact
 * rail's tick is visually centered on (measured from the chat column's right
 * edge, clear of the 6px scrollbar gutter).
 *
 * Static CSS provenance (no measurement subscriptions):
 * - Right-side rail center from right edge: `NAV_SCROLLBAR_GUTTER_PX` (6px
 *   reserved `#messages` scrollbar) + `NAV_GUTTER_INSET_PX` (outline container
 *   right inset, 4px) + `NAV_RAIL_BODY_INLINE_PAD_PX` (collapsed outline body
 *   right padding, 4px) + `NAV_RAIL_DOT_HALF_PX` (half of the 12px major
 *   tick, 6px) = 6 + 4 + 4 + 6 = 20.
 * - Bottom-left `TopicSegmentDrawer` keeps its historical inset
 *   (`INPUTBAR_OUTER_SIDE_PAD_PX` = 18px) regardless of navigation state because
 *   the navigation rail lives on the right side rather than above the drawer.
 */

import { COMPOSER_FLOATING_CONTROL_INSET_PX, COMPOSER_FLOATING_CONTROL_SIZE_PX } from './composerFloatingBand'

/** Reserved `#messages` scrollbar gutter on the right edge (`--scrollbar-width`). */
export const NAV_SCROLLBAR_GUTTER_PX = 6

/** Outline container right inset inside the navigation gutter (clear of scrollbar). */
export const NAV_GUTTER_INSET_PX = 4

/** Collapsed outline body right padding the compact rail sits inside. */
export const NAV_RAIL_BODY_INLINE_PAD_PX = 4

/** Half of the major tick width (12px major tick / 2). */
export const NAV_RAIL_DOT_HALF_PX = 6

/**
 * Visual center of the compact rail's dash, measured inward from the shared
 * chat-column right edge: scrollbar gutter + inset + body padding + dot half.
 */
export const NAV_RAIL_AXIS_PX =
  NAV_SCROLLBAR_GUTTER_PX + NAV_GUTTER_INSET_PX + NAV_RAIL_BODY_INLINE_PAD_PX + NAV_RAIL_DOT_HALF_PX

/** InputbarCore outer container side (and bottom) padding. */
export const INPUTBAR_OUTER_SIDE_PAD_PX = 18

/** Half of the floating control box both the anchor and trigger share. */
export const DRAWER_TRIGGER_HALF_PX = COMPOSER_FLOATING_CONTROL_SIZE_PX / 2

/**
 * In-flow anchor left inside the input container. Kept at the historical inset
 * now that the navigation rail sits on the right side.
 */
export const resolveTopicSegmentDrawerAnchorLeft = (_navigationOn: boolean): number =>
  COMPOSER_FLOATING_CONTROL_INSET_PX

/**
 * Fixed bottom-left left-offset of the drawer anchor inside `ChatCanvas`.
 * Because the navigation rail lives on the right side, the bottom-left drawer
 * stays aligned with `INPUTBAR_OUTER_SIDE_PAD_PX` regardless of `navigationOn`.
 */
export const resolveTopicSegmentDrawerCanvasLeft = (_navigationOn: boolean): number => INPUTBAR_OUTER_SIDE_PAD_PX
