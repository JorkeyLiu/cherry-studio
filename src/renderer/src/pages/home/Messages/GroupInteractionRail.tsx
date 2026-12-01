import { styled } from 'styled-components'

/**
 * Shared interaction-rail primitives extracted from the message-group edge
 * (`TopicSegmentLine`: `GroupRail` / `RailLine` / `RailHitTarget`).
 *
 * This file owns the ONLY stroke / hit / hover / focus styling for group and
 * fold rails:
 * - visible line: 1px wide (`INTERACTION_RAIL_LINE_WIDTH_PX`), square ends,
 *   neutral at rest and restoring `$activeColor || $color` on hover/focus —
 *   never a width change, never a background band, never a tooltip.
 * - hit target: transparent 8px (`INTERACTION_RAIL_HIT_WIDTH_PX`) overlay,
 *   the only keyboard focus outline.
 *
 * Semantics stay with the caller: the group rail opens the group menu while
 * the fold rail expands/collapses the browse view. Neither behavior nor any
 * tooltip lives here.
 */

export const INTERACTION_RAIL_LINE_WIDTH_PX = 1
export const INTERACTION_RAIL_HIT_WIDTH_PX = 8
/**
 * Transverse outset of every rail box from its host body edge. It matches the
 * inner rail gutter inside ScrollContainer so the 1px line (left-aligned in
 * its box, never centered) plus the 8px hit target (overflowing rightward
 * only) paint inside the scrollport without touching `overflow-x` or
 * message-body x.
 */
export const INTERACTION_RAIL_OUTSET_PX = 10

export const INTERACTION_RAIL_COLLAPSED_HEIGHT_PX = 20

const NEUTRAL_RAIL_IDLE_COLOR = 'color-mix(in srgb, var(--color-text-3) 38%, transparent)'

/**
 * The rail's painted line: 1px wide, square ends. `$active` is the single
 * hover/focus state of the owning region: neutral gray at rest, restoring the
 * caller's semantic color (`$activeColor || $color`) on hover/focus.
 */
export const InteractionRailLine = styled.div<{ $color: string; $active: boolean; $activeColor?: string }>`
   display: block;
   box-sizing: border-box;
   position: absolute;
   inset: 0;
   width: ${INTERACTION_RAIL_LINE_WIDTH_PX}px;
   background-color: ${(props) => (props.$active ? (props.$activeColor ?? props.$color) : NEUTRAL_RAIL_IDLE_COLOR)};
   transition: background-color 0.16s ease;

   @media (prefers-reduced-motion: reduce) {
     transition: none;
   }
 `

/**
 * Transparent hit target laid exactly over the rail line (2px) plus 6px of
 * adjacent gutter. It paints nothing on hover: the visible affordance stays
 * the ONE line brightening above. Keyboard focus keeps its own outline.
 */
export const InteractionRailHitTarget = styled.button`
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: ${INTERACTION_RAIL_HIT_WIDTH_PX}px;
  padding: 0;
  margin: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  pointer-events: auto;
  z-index: 1;

  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
`
