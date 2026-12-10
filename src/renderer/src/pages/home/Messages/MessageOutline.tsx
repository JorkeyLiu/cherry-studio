import { frostedPopoverSurface } from '@renderer/assets/styles/glassSurface'
import Scrollbar from '@renderer/components/Scrollbar'
import type { FC, KeyboardEvent } from 'react'
import React, { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import styled from 'styled-components'

import {
  buildNavGroupNodes,
  NAV_GROUP_GUTTER_PX,
  NAV_GROUP_LANE_STEP_PX,
  NAV_GROUP_NODE_RADIUS_PX,
  NAV_GROUP_SPINE_OFFSET_PX,
  NAV_GROUP_TEXT_GAP_PX,
  type NavGroupNodeGeometry,
  type NavGroupRun,
  snapGroupCoord
} from './navGroupRuns'
import {
  NAV_GUTTER_INSET_PX,
  NAV_RAIL_BODY_INLINE_PAD_PX as BODY_INLINE_PADDING_PX,
  NAV_SCROLLBAR_GUTTER_PX
} from './navRailGeometry'
import { findFirstIndexWhere, findLastIndexWhere } from './navRowSearch'
export interface MessageOutlineEntry {
  id: string
  text: string
}

export interface MessageOutlineFork {
  label: string
  taken: boolean
}

interface MessageOutlineProps {
  entries: MessageOutlineEntry[]
  onNavigate: (id: string) => void
  activeId?: string | null
  /**
   * Rows that follow a fork: `forkAfter.has(id)` draws one non-interactive
   * textless divider row directly AFTER that message row. `label` is kept as
   * the row's `title`/accessible name only, never painted as text. `taken`
   * selects the current route's 60%-wide dashed rule or an available fork's
   * three centered dots. Neither form paints text or adds a label width.
   * Keys are message ids that exist in `entries` (the caller owns that filter).
   */
  forkAfter?: ReadonlyMap<string, MessageOutlineFork>
  /**
   * Group runs to draw as node links in the rail's left whitespace.
   * Pure data in: geometry is measured from the rows at layout time.
   */
  groupRuns?: readonly NavGroupRun[]
  /**
   * Row the textless solid context divider sits ABOVE (already resolved to an
   * outline row by the caller); null draws no divider.
   */
  contextRowId?: string | null
}

/**
 * The default group runs. A `[]` written inline in the parameter list would be
 * a NEW array on every render, and the overlay measurement keys on that array's
 * identity: it would re-measure the rail's edge markers on every render, for a
 * run list that did not change. One shared empty array keeps "no runs" a stable
 * input, so the overlay measures only when a row, a run or the switch changes.
 */
const NO_GROUP_RUNS: readonly NavGroupRun[] = []

/** Idle window before follow resumes after a manual wheel/pointer/key interaction. */
const FOLLOW_RESUME_IDLE_MS = 800

/**
 * Expand/collapse transition: one 180ms ease-out over the SHELL only — the
 * panel's measured width, the body's measured height, the halo's capped
 * height, padding, shadow and the
 * glass surface's opacity, and the staged marker handoff (dot <-> text, group
 * nodes, divider opacity). The glass gradient/backdrop-filter ride on the
 * surface layer's opacity (see `MessageOutlineSurface`), never on the body's
 * own background, so closing fades the frosted glass out over the same 180ms
 * the shell narrows in instead of dropping it in the `expanded` commit.
 * panel each keep ONE stable height and gap (6px/3px compact, 24px/4px open,
 * see `ROW_HEIGHT_COLLAPSED_PX`/`ROW_HEIGHT_EXPANDED_PX`), and the commit
 * that flips `expanded` swaps them, so the internal layout never re-lays out
 * frame by frame while the shell moves around it. Interpolating every
 * historical row's height and the content gap would squeeze the whole list
 * on every frame of the switch — the cost a long route pays as hundreds of
 * milliseconds of long tasks at 500 rows — and would paint half-cut text
 * inside shrinking rows while the panel narrows. Instead the content hands
 * off by opacity (see below) and the shell's clip moves around rows that are
 * already at their destination geometry. Because the row geometry lands in
 * one commit, an interrupted switch still reverses every animated shell
 * property from wherever it currently is, in either direction.
 *
 * The shell's height is measured the same way its width is (see
 * `measureShellGeometry`): the body's explicit height targets the endpoint
 * of the state being entered, so the swapped rows' intrinsic height never
 * grabs the shell at `t=0` — on a short list the box keeps animating between
 * the two measured endpoints and the final intrinsic height only coincides
 * with the destination endpoint, never pre-empts it. The halo's `max-height`
 * transition stays as the cap guard the explicit endpoint already respects.
 */
const EXPAND_TRANSITION_MS = 180
/**
 * Marker handoff phases inside the 180ms geometry switch: the outgoing layer
 * fades in 40ms, the incoming layer waits 40ms then fades over 140ms, so the
 * two are never both clearly visible and a reversal starts from the current
 * value with at most ~40ms of blank. Expand: dot 40ms out, text/nodes/divider
 * 40ms delay + 140ms in. Collapse: text/nodes/divider 40ms out, dot 40ms
 * delay + 140ms in.
 */
const MARKER_FADE_OUT_MS = 40
const CONTENT_FADE_DELAY_MS = 40
const CONTENT_FADE_IN_MS = 140
/**
 * The two STABLE row pitches, as content heights: the compact tick column
 * (6px row + 3px gap) and the open panel (24px row + 4px gap, see
 * `EXPANDED_ROW_GAP_PX`). The switch swaps one for the other in the commit
 * that flips `expanded` and never interpolates them (see
 * `EXPAND_TRANSITION_MS`), so the row list is laid out once per switch instead
 * of once per frame. `ROW_HEIGHT_COLLAPSED_PX` is also the collapsed rail's
 * tick height, which the overflow markers share.
 */
const ROW_HEIGHT_COLLAPSED_PX = 6
const ROW_HEIGHT_EXPANDED_PX = 24
/**
 * Collapse grace margin: expansion is immediate, and the halo is only a thin
 * ring around the body, so a pointer moving off the open panel can cross a gap
 * on its way to it — and a hand is not still. Shrinking the moment the pointer
 * left made it trivial to drop the panel mid-travel, so leaving waits this
 * margin first.
 */
const COLLAPSE_GRACE_MS = 160

/**
 * The switch's settle window: its own timeline plus one frame of slack. The
 * timer is armed in the commit that changes the width target, and the browser
 * may start interpolating on the following frame, so the two cannot drift
 * apart. Two things wait it out, both because they belong to the settled
 * switch rather than to a frame in the middle of it:
 *
 * 1. The body's scrollbar is withheld for its length and revealed after it. The
 *    bar is painted on the body's right edge, and that edge is exactly what the
 *    switch animates: left painted, it is carried across the opening panel
 *    (~151px over ~165ms on a 320px column) instead of appearing where it
 *    belongs. Only the paint is withheld: the body keeps `overflow-y: auto` and
 *    its reserved gutter, so measurement, scroll range and `scrollTop` are
 *    untouched by it.
 * 2. The rows take the pointer only after it (see `contentInteractive`): while
 *    the switch is in flight every row is still moving under the pointer, so
 *    nothing in the panel may hover, show a native tooltip, offer a pointer
 *    cursor or navigate.
 */
const EXPAND_SETTLE_SLACK_MS = 16
const EXPAND_SETTLE_DELAY_MS = EXPAND_TRANSITION_MS + EXPAND_SETTLE_SLACK_MS

/**
 * Compact rail width, as a content width: the collapsed panel is the tick slot
 * the collapsed rows sit in — the 12px major tick plus its 2px right margin
 * (matching 6px minor ticks + 8px right margin so row text never shifts). The
 * body's own 4px left padding sits beside it (4px inset + 4px padding + 14px
 * slot = 22px rail, plus 2px clearance = 24px gutter).
 *
 * The visual strip is not the hover target: that is the whole gutter below.
 */
const TICK_MINOR_WIDTH_PX = 6
const TICK_MAJOR_WIDTH_PX = 12
const TICK_THICKNESS_PX = 1.5
const TICK_SLOT_WIDTH_PX = 14
const TICK_MAJOR_INTERVAL = 2
const COLLAPSED_ROW_GAP_PX = 3
/** Open-panel content gap; the compact rail's is `COLLAPSED_ROW_GAP_PX`. */
const EXPANDED_ROW_GAP_PX = 4
const RAIL_CONTENT_WIDTH_PX = TICK_SLOT_WIDTH_PX
const EXPANDED_BODY_PADDING_PX = 8
const COLLAPSED_MAX_HEIGHT_VH = 28
// Exact 24 collapsed rows (24 * 6 + 23 * 3 = 213px) so the box stops cleanly
// on a full row boundary without slicing the bottom visible tick.
const COLLAPSED_MAX_HEIGHT_PX = 213
const EXPANDED_MAX_HEIGHT_VH = 45
const EXPANDED_MAX_HEIGHT_PX = 420
/**
 * The navigation gutter the reading area reserves on its left: the Chat
 * message row owns it as its own left padding so no message box ever covers
 * the rail strip, while ScrollContainer balances the right inset inside
 * `#messages` so the scrollbar stays on the right edge and the reading column
 * stays centered with ComposerPlane.
 */
export const NAV_GUTTER_WIDTH_PX = 24
/**
 * The outline's hover halo: how far the pointer surface reaches past the body's
 * own box, on every side. The body is the drawn navigator — the compact rail, or
 * the open panel — and its height is its rows' height rather than the reading
 * area's, so the halo hugs that box: the outline opens from just around the rail,
 * and a pointer well above or below it is chat territory instead.
 */
const OUTLINE_HALO_PAD_PX = 10
/**
 * Expanded panel cap: the reading column minus the inset the body has always
 * reserved, and never more than this. It is a cap on the *column*, not a width
 * for every screen — the expanded panel itself is measured from its content.
 */
const OUTLINE_MAX_WIDTH_PX = 320
const OUTLINE_MAX_WIDTH_INSET_PX = 24
/**
 * Expanded panel floor: the open panel never squeezes below this, so a short
 * label still reads at a stable width and the current-row change (a pure
 * color swap) cannot jitter the width. A narrow column wins: when the cap
 * itself is below the floor, the cap is the width.
 */
const OUTLINE_MIN_WIDTH_PX = 200
/**
 * Divider rows (context solid, fork dashed or dotted): textless markers on a
 * compact 8px row. The taken fork keeps a 1px rule at 60% of the usable width;
 * an available fork is three centered 2px dots. Footprint math (expanded,
 * flex column gap 4px): row 8px + margins -2px*2 = 4px effective, plus the
 * two 4px gaps minus the one baseline gap the rows would have anyway =
 * 4 + 4 = 8px extra beyond a plain row gap, 12px total block with neighbors.
 * Collapsed: height 0 + margins -1px*2 = -2px effective, plus 2px+2px gaps
 * minus the baseline 2px = 0 extra, so the dot column keeps its rhythm.
 * Height/margin are static per state (the switch swaps them in one commit, see
 * `EXPAND_TRANSITION_MS`); only opacity follows the content handoff (40ms out /
 * 40ms delay + 140ms in). They never carry text, so they never take part in
 * width measurement.
 */
const DIVIDER_ROW_HEIGHT_PX = 8
const DIVIDER_ROW_MARGIN_EXPANDED_PX = -2
const DIVIDER_ROW_MARGIN_COLLAPSED_PX = -1
const DIVIDER_LINE_WIDTH_PERCENT = 60
const FORK_DOT_SIZE_PX = 2
const FORK_DOT_GAP_PX = 3

/**
 * Sub-pixel tolerance for "this row is where it was": layout reports fractional
 * geometry, and chasing that would write the scroll offset every frame for
 * nothing.
 */
const POSITION_TOLERANCE_PX = 0.5

/**
 * "The reader is at the end of the list": the scroll offset is within this
 * distance of the content end. Fractional layout means an end reached by a drag
 * or a reveal reports a fraction of a pixel short, while anything further in —
 * the shortest row is 12px, so a whole row or more — is a browse position
 * inside the last page, not the end of it.
 */
const BOTTOM_DISTANCE_TOLERANCE_PX = 1

/**
 * `prefers-reduced-motion`: every transition of the switch is disabled, so the
 * switch is settled by the very next layout. The compensation below uses this
 * to correct once and go straight back to the follow instead of holding the
 * scroll for a transition that will never run.
 */
const prefersReducedMotion = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false

/**
 * The body's own horizontal padding (each side, while expanded) — shared from
 * `./navRailGeometry` (single source with the drawer rail alignment). The
 * panel's cap has to leave room for it plus the reserved scrollbar gutter,
 * because the body's `max-width` clamps its *border* box: a panel sized to the
 * whole cap would push its own right edge past the clamp and be clipped there
 * instead of ellipsizing.
 */

interface GeometryAnchor {
  /**
   * `row` holds one row's top at `offset` below the body's top; `end` holds the
   * list end's distance to the body's bottom at `offset`, for a reader standing
   * at the end whose visible rows all grow toward that edge.
   */
  mode: 'row' | 'end'
  /**
   * Row whose on-screen position is held (`row`), or whose height is the
   * switch's settle signal (`end`).
   */
  row: HTMLElement
  /** Row top, or distance to the content end, in px, when the switch began. */
  offset: number
}

/** The single transient geometry compensation in flight, if any. */
interface GeometryCompensation {
  raf: number
  anchor: GeometryAnchor
}

/**
 * Render-batch row index contract: row IDs never pass through the selector
 * parser, and hot paths never scan the DOM per lookup. The component maintains
 * `rowIndexRef` (id -> row) plus `rowOrderRef` (document order) from one
 * `querySelectorAll` per commit; every lookup below is an O(1) map read plus an
 * `isConnected` guard, so a removed row can never resolve stale.
 */

/**
 * "The box shows all of this tick": its top and bottom both sit inside the box
 * exactly, with no tolerance of its own. The continuation markers state that
 * the tick they sit a pitch from is entirely visible, so a tick the edge cuts by
 * a quarter pixel is still cut and the marker has to skip it — a tolerance here
 * would quietly turn that cut tick into the anchor.
 */
const isWholeInside = (rect: DOMRect | null, boxRect: DOMRect): rect is DOMRect =>
  rect !== null && rect.height > 0 && rect.top >= boxRect.top && rect.bottom <= boxRect.bottom

/**
 * A row counts as readable when the body shows all of it. A row cut by the
 * body's edge is only half readable, so follow still repairs that one. Unlike
 * the tick rule above this is a "can the reader read it" question, and
 * `POSITION_TOLERANCE_PX` absorbs the fraction a box laid out exactly on the
 * edge reports outside it; the two duties keep their own predicates rather than
 * sharing one that would be wrong for both.
 */
const isFullyVisible = (row: HTMLElement, containerRect: DOMRect) => {
  const rowRect = row.getBoundingClientRect()
  return (
    rowRect.height > 0 &&
    rowRect.top >= containerRect.top - POSITION_TOLERANCE_PX &&
    rowRect.bottom <= containerRect.bottom + POSITION_TOLERANCE_PX
  )
}
/**
 * The reference a geometry switch holds still. At the end of the list that is
 * the list end itself: the reader's view is the last row and the gap under it,
 * every row they can see grows toward that edge, and no single row top can
 * represent the growth below it. Elsewhere the active row is the one the reader
 * is looking at, so it wins whenever it is on screen. A hidden active row is
 * not dragged anywhere by a geometry change while the reader is browsing — the
 * row already on screen wins then, so the browse position survives the switch.
 * A hidden active row with follow unpaused is follow's own intent: it is
 * centered first, and that centered position is what the switch holds.
 */
const resolveGeometryAnchor = (
  container: HTMLElement,
  rows: readonly HTMLElement[],
  findRowById: (id: string) => HTMLElement | null,
  activeId: string | null | undefined,
  paused: boolean
): GeometryAnchor | null => {
  const containerRect = container.getBoundingClientRect()
  const containerHeight = containerRect.height || containerRect.bottom - containerRect.top
  if (containerHeight <= 0) return null
  // `rows` arrives in document order from the render-batch row index: no DOM
  // scan here. A row that left the list is already absent from the index, and
  // the `isConnected` guard at lookup time covers the commit in between.
  // Genuinely at the end of the list: hold that end instead of a row top, so
  // the rows grow into the space the body already reserved and the last row
  // stays whole rather than the switch chasing a row the growth pushes past the
  // edge.
  const bottomDistance = container.scrollHeight - container.clientHeight - container.scrollTop
  const endRow = rows[rows.length - 1]
  if (endRow && bottomDistance <= BOTTOM_DISTANCE_TOLERANCE_PX) {
    return { mode: 'end', row: endRow, offset: Math.max(bottomDistance, 0) }
  }
  const activeRow = activeId ? findRowById(activeId) : null
  if (activeRow && !paused && !isFullyVisible(activeRow, containerRect)) {
    const activeRect = activeRow.getBoundingClientRect()
    const rowHeight = activeRect.height || activeRect.bottom - activeRect.top
    return { mode: 'row', row: activeRow, offset: Math.max((containerHeight - rowHeight) / 2, 0) }
  }
  if (activeRow && isFullyVisible(activeRow, containerRect)) {
    return { mode: 'row', row: activeRow, offset: activeRow.getBoundingClientRect().top - containerRect.top }
  }
  // Browsing, or an anchor that is not in the list: hold the first row in view.
  // Rows are laid out in document order, so "the first row in the box" is two
  // monotone band questions, never the intersection itself: `bottom > boxTop`
  // starts holding at the first row whose bottom is past the box top and holds
  // for every row below it (a suffix), and `top < boxBottom` holds for every
  // row above the box bottom and stops there (a prefix). Reading the combined
  // `height > 0 && bottom > boxTop && top < boxBottom` predicate as monotone
  // would be wrong: it holds only inside the band (false above it, false below
  // it), so a bounded search can land past the band and report that nothing is
  // in view. Two searches plus a walk inside the band keep the cost at O(log n)
  // rect reads on a long route.
  const firstBelowTop = findFirstIndexWhere(
    rows.length,
    (index) => rows[index].getBoundingClientRect().bottom > containerRect.top
  )
  if (firstBelowTop < 0) return null
  const lastAboveBottom = findLastIndexWhere(
    rows.length,
    (index) => rows[index].getBoundingClientRect().top < containerRect.bottom
  )
  // `rows` holds only rows still in the list, so document order and the
  // monotone edges are intact. A row no commit has laid out yet (zero height)
  // can sit at the band's edge: the walk steps over it and never leaves the
  // band, so it costs no more than the rows the box shows.
  let visibleIndex = firstBelowTop
  while (visibleIndex <= lastAboveBottom && rows[visibleIndex].getBoundingClientRect().height <= 0) {
    visibleIndex += 1
  }
  if (visibleIndex > lastAboveBottom) return null
  const visibleRow = rows[visibleIndex]
  // The band walk settles on a laid-out row; the guard covers a row detached
  // between commits, whose zeroed rect must not become an anchor.
  if (!visibleRow.isConnected) return null
  return { mode: 'row', row: visibleRow, offset: visibleRow.getBoundingClientRect().top - containerRect.top }
}

/**
 * One correction: put the reference back where it was. Only the body's
 * scrollTop moves, so this neither resizes content nor re-triggers the
 * ResizeObserver, and the browser clamps at the content ends — a row near the
 * start or the end of the list rides that edge instead of an arbitrary offset.
 * A row reference holds that row's top; an end reference holds the distance
 * between the content end and the body's bottom, the only reference that
 * survives the rows below the reader growing toward that edge.
 */
const applyGeometryAnchor = (container: HTMLElement, anchor: GeometryAnchor) => {
  // A row that left the list has no geometry to hold. An end reference measures
  // the content end instead, so it also survives a replaced row list.
  if (anchor.mode === 'row' && !anchor.row.isConnected) return
  // A body without overflow has nothing to scroll.
  if (container.scrollHeight <= container.clientHeight + 1) return
  const drift =
    anchor.mode === 'end'
      ? container.scrollHeight - container.clientHeight - anchor.offset - container.scrollTop
      : anchor.row.getBoundingClientRect().top - (container.getBoundingClientRect().top + anchor.offset)
  if (Math.abs(drift) < POSITION_TOLERANCE_PX) return
  container.scrollTop += drift
}

/**
 * MessageOutline presentation restored from f2b83d806c with an approved
 * compact size fix: text is a fixed 13px (was $level-derived 15px at
 * level 1) and the body is capped at max-width min(320px, calc(100% - 24px))
 * / max-height min(100%, 45vh, 420px) (was 50% / min(100%, 70vh)).
 * The body is vertically centered in the chat reading area by pure CSS flex
 * layout on the container (align-items center over the full reading height),
 * never by a per-count estimated top offset, JS measurement, or transform
 * (a ResizeObserver only re-runs the anchor follow so edge-band geometry
 * is measured at the post-transition actual size).
 * Compact rows are 6px high with a 3px gap; entering the body swaps them for the
 * original 24px row / 4px gap / dot-text geometry and leaving restores the compact
 * rail after a short grace, with DOM, positioning, single-line ellipsis, trigger
 * area and navigation behavior unchanged.
 *
 * The switch is ONE reversible transition, not a state swap with animations
 * bolted on. Entering is immediate and leaving waits COLLAPSE_GRACE_MS, but past
 * that point both directions interpolate the same CONTAINER-level properties
 * from whatever the screen currently shows: the panel's width and the body's
 * height (both measured endpoints, see `measureShellGeometry`), the halo's
 * capped height, the body's padding, background
 * and shadow, and the staged opacity handoff of the markers (dot <-> text, group
 * nodes, divider rows). The row list's own geometry is NOT interpolated: each
 * state has one stable row height and gap, swapped in the commit that flips
 * `expanded` (see `EXPAND_TRANSITION_MS`), so the whole historical row list is
 * laid out once per switch instead of once per frame — the difference between a
 * smooth switch at 46 rows and one that costs hundreds of milliseconds of long
 * tasks at 500. Nothing is held back for later, so a pointer that leaves and
 * returns mid-collapse turns the running shell transition around in place. The
 * content beside the panel keeps its own intrinsic width in both states, so the
 * panel's animation moves a clip and never reflows the rows; the one thing the
 * switch still moves under the reader is the body's capped box, which the
 * geometry compensation below follows.
 * $level props stay because dot size/padding still use them.
 * prefers-reduced-motion disables every transition, so the same switch settles in
 * the frame it is applied instead of waiting out a timeline.
 * The body's own scrollbar is the one thing the switch does not interpolate:
 * it is painted on the very edge the width animates, so it is withheld for the
 * transition's window and revealed once the panel has settled at its final
 * width (see `EXPAND_SETTLE_DELAY_MS`).
 * The rows take the pointer on that same settlement and not a frame earlier:
 * until then the content is transparent to hit testing, so a row cannot
 * highlight, offer a pointer cursor, show its native tooltip or navigate while
 * the switch is still moving — the hover that started the expansion is only a
 * hover until the switch is over. Closing shuts the gate in the commit that
 * starts the collapse. Keyboard navigation is not part of this gate: rows stay
 * focusable and Enter/Space keep navigating.
 * The hover surface is a halo around the drawn body, not the reserved gutter
 * itself: the body's box grown by `OUTLINE_HALO_PAD_PX` on every side, so the
 * outline opens from just around the rail and the reading area above and below
 * it stays conversation. Entering the halo anywhere opens the outline, staying
 * over the halo or the panel keeps it open (they are one surface — the container
 * owns the enter/leave pair), and the rail's own position and size are untouched
 * because the halo's padding is cancelled by its negative margin.
 * A fork marker (`forkAfter`) is a separate NON-interactive row inserted
 * directly after the marked message row: it is never a navigation target (no
 * role, stable id, tab stop, handler or active highlight), so the marked
 * message row keeps its own hitbox and stays reachable. Expanded it is an 8px
 * textless marker row; collapsed it compresses to zero and stays hidden.
 * A taken fork keeps the current route's dashed 1px rule at 60% width. An
 * available fork is three 2px dots centered by flex with a 3px gap; it has no
 * endpoint and no 60%-wide rule. Both forms use `--color-text-3` at 0.4
 * opacity, so neither changes row geometry or neighboring message spacing.
 * The caller's label is the message flow's own two states (`forkMarkerLabel`):
 * the branch this route travels at the fork, or the fork's children-here count
 * when the route took none. It stays in `title`/accessible name only — never
 * painted, never a caret or interaction — in both compact and expanded states.
 *
 * Active highlight (`activeId`) is theme-colored with `aria-current` and the
 * outline container follows it only when the row is NOT fully visible inside
 * the body: a row the reader can already see keeps the position it has, so only
 * the outline container's own scrollTop ever moves, and only for a row past the
 * box edge or cut by it — never `scrollIntoView`, which would move the chat.
 * An expand/collapse switch swaps the whole row list's stable geometry in one
 * commit and then animates the shell (panel width, body height, halo height) around it while
 * a long list keeps its scroll range, so both directions hold one row's
 * on-screen position
 * for the switch's settle window (which row wins, and why it need not be the
 * active one, is decided in `resolveGeometryAnchor`): the row never leaves the
 * box, so there is no drift and nothing to snap back.
 * At the end of the list the window holds the list end's distance to the box
 * bottom instead of a row top: there the rows the reader sees are the ones
 * pushed toward that edge, so the last row stays whole and the grown scroll
 * range is reached instead of left short.
 * Manual wheel/pointer/key interaction pauses follow until a short idle window
 * passes; drag releases on document `pointerup`. A paused interaction defers
 * the follow instead of dropping it, and an interrupted geometry switch hands
 * its reveal to that same deferred path.
 */
const MessageOutline: FC<MessageOutlineProps> = ({
  entries,
  onNavigate,
  activeId,
  forkAfter,
  groupRuns = NO_GROUP_RUNS,
  contextRowId = null
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const followPausedRef = useRef(false)
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rafRef = useRef<number | null>(null)
  // Follow intent that arrived while the user was in control of the outline.
  // The interaction pause below suppresses the motion, never the intent: when
  // its idle window closes, follow lands on the anchor that is current then.
  const pendingFollowRef = useRef(false)
  // Expansion is a JS state machine (not CSS :hover) so leaving can wait for
  // COLLAPSE_GRACE_MS while entering stays immediate.
  const [expanded, setExpanded] = useState(false)
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const geometryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The single transient compensation in flight (see
  // `holdGeometryThroughSwitch`): while it is set, it — not the follow — owns
  // the body's scrollTop.
  const geometryCompensationRef = useRef<GeometryCompensation | null>(null)
  // The switch reference taken in the pointer handler (see
  // `captureSwitchAnchor`), waiting for the commit that applies the new row
  // geometry. Non-null means "a switch is on its way": the layout effect that
  // opens the compensation window consumes it, so the window is measured from
  // the commit and the reference itself from before it.
  const pendingSwitchAnchorRef = useRef<{ anchor: GeometryAnchor | null } | null>(null)
  // Anchor read by the deferred paths (geometry settle, pause expiry). Both run
  // after the render that armed them, where the prop closure would still hold
  // the previous anchor — a late anchor change must win.
  const latestActiveIdRef = useRef<string | null | undefined>(activeId)
  latestActiveIdRef.current = activeId

  // Measured presentation widths (see `measureShellGeometry`): the expanded
  // panel's own width and the column cap it may not exceed. Both are read from
  // layout, never modelled per screen.
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [panelWidthPx, setPanelWidthPx] = useState(RAIL_CONTENT_WIDTH_PX)
  const [panelCapPx, setPanelCapPx] = useState<number | null>(null)
  // The body's explicit height endpoint for the current state (see
  // `measureShellGeometry`): `null` only until the first measurement lands,
  // when the body is still auto-sized at exactly that endpoint. From then on
  // the height is a measured px target in both states, so the 180ms shell
  // transition interpolates it like the panel width instead of letting the
  // swapped rows' intrinsic height decide the box at `t=0`.
  const [shellHeightPx, setShellHeightPx] = useState<number | null>(null)
  // Group-run count for the width measurement below, which is a stable empty-
  // dep callback: the ref carries the current count without re-subscribing
  // the ResizeObserver on every row list change.
  const groupRunsCountRef = useRef(0)
  groupRunsCountRef.current = groupRuns.length
  // Overflow edge state for the collapsed dashes: true when that edge both
  // continues past the box AND has an anchor the marker can be placed from —
  // one whole tick the dashed row can sit a pitch away from. The two are one
  // fact ("this rail has a continuation cue to paint here"), so this state is
  // also the paint gate: an edge without an anchor stays false and the rail
  // paints nothing there instead of a dash it cannot place.
  const [overflowEdges, setOverflowEdges] = useState<{ top: boolean; bottom: boolean }>({ top: false, bottom: false })
  // Read by measurement paths that run outside the render which set it.
  const latestExpandedRef = useRef(expanded)
  latestExpandedRef.current = expanded
  // Last written marker offsets (see `writeOverflowMarkers`): a scroll that
  // still lands on the same two ticks writes nothing, so the halo's custom
  // properties are never re-invalidated for a value that did not move.
  const overflowMarkerRef = useRef<{ topY: number | null; bottomOffset: number | null }>({
    topY: null,
    bottomOffset: null
  })
  /**
   * Resolve the collapsed rail's continuation markers: the outermost tick the
   * body shows WHOLE at each edge, and the dashed row one collapsed pitch away
   * from it.
   *
   * The marker is not a flag drawn at the box edge; it is the next tick of the
   * rail's own rhythm, so it can only be placed relative to a tick the reader
   * sees. A tick the edge cuts is not a place the rail continues from: anchoring
   * to it draws the dash where no tick is and leaves the first whole tick a
   * pitch further in. Both edges therefore ask one question — the outermost
   * whole tick — and differ only in which edge of that tick the pitch is
   * measured from.
   *
   * Bounded, never swept. Rows are laid out in document order, so "the first
   * tick below the box top" and "the last tick above the box bottom" are
   * monotone band questions, and the row index answers each in O(log n) rect
   * reads instead of one read per row on every scroll: a 500-row route costs
   * the same as a 46-row one. Whole-tick containment is the walk inside that
   * band — it cannot be a third monotone search, because it is false below the
   * band, true inside it and false again at the tick the far edge cuts. Only
   * the two resolved rows' own dots are measured, for the exact pitch the
   * dashed rule shares with the ticks, and the probes are memoized so a
   * resolved edge is never measured twice.
   *
   * Returns which edges found a whole tick to anchor to. An edge with none — no
   * whole tick in view, a box shorter than one tick, rows no commit has laid
   * out — draws no marker, so the caller withholds that edge rather than
   * painting a dash the rail cannot place.
   */
  const writeOverflowMarkers = useCallback((halo: HTMLElement, container: HTMLElement) => {
    const rows = rowOrderRef.current
    if (rows.length === 0) return { top: false, bottom: false }
    const haloRect = halo.getBoundingClientRect()
    const bodyRect = container.getBoundingClientRect()
    if (haloRect.height <= 0 || bodyRect.height <= 0) return { top: false, bottom: false }
    const pitch = ROW_HEIGHT_COLLAPSED_PX + COLLAPSED_ROW_GAP_PX
    // A row's dot is its first child. A row or dot that left the list between
    // commits resolves to no rect, so it can never satisfy the whole-tick rule
    // and never becomes the written edge.
    const dotRects = new Map<number, DOMRect | null>()
    const dotRectOf = (index: number) => {
      const cached = dotRects.get(index)
      if (cached !== undefined) return cached
      const row = rows[index]
      const dot = row.isConnected ? row.firstElementChild : null
      const rect = dot && dot.isConnected ? dot.getBoundingClientRect() : null
      dotRects.set(index, rect)
      return rect
    }
    // Wholly inside is exact containment, and under normal layout every dot's
    // top and bottom grow with its index: `top >= boxTop` starts holding at the
    // first uncut tick (a suffix) and `bottom <= boxBottom` stops holding at the
    // last one (a prefix). Two binary searches therefore name the outermost whole
    // tick at either edge in O(log n) rect reads, and the memoized rect makes
    // verifying each candidate cost nothing extra.
    const firstWholeIndex = findFirstIndexWhere(rows.length, (index) => {
      const rect = dotRectOf(index)
      return rect !== null && rect.top >= bodyRect.top
    })
    const lastWholeIndex = findLastIndexWhere(rows.length, (index) => {
      const rect = dotRectOf(index)
      return rect !== null && rect.bottom <= bodyRect.bottom
    })
    // The searches are only answerable under that layout premise. A dot no
    // commit has laid out resolves to no rect, and a dot laid out degenerate
    // resolves to a zero-height one; either breaks monotonicity around its own
    // probe, so the candidate is verified once rather than trusted: no rect, no
    // height, or anything the box does not contain exactly leaves this edge
    // without an anchor. The edge is then withheld (see `updateOverflowEdges`)
    // instead of walking inward for a replacement, because that walk is a linear
    // scan the moment the unmeasurable region is large.
    const anchorOf = (index: number): DOMRect | null => {
      const rect = index >= 0 ? dotRectOf(index) : null
      return isWholeInside(rect, bodyRect) ? rect : null
    }
    const topAnchor = anchorOf(firstWholeIndex)
    const bottomAnchor = anchorOf(lastWholeIndex)
    const written = overflowMarkerRef.current
    if (topAnchor) {
      const topY = topAnchor.top - haloRect.top - pitch
      if (written.topY === null || Math.abs(written.topY - topY) > POSITION_TOLERANCE_PX) {
        halo.style.setProperty('--nav-overflow-top-y', `${topY}px`)
        written.topY = topY
      }
    }
    if (bottomAnchor) {
      const bottomOffset = haloRect.bottom - bottomAnchor.bottom - pitch
      if (written.bottomOffset === null || Math.abs(written.bottomOffset - bottomOffset) > POSITION_TOLERANCE_PX) {
        halo.style.setProperty('--nav-overflow-bottom-offset', `${bottomOffset}px`)
        written.bottomOffset = bottomOffset
      }
    }
    return { top: topAnchor !== null, bottom: bottomAnchor !== null }
  }, [])
  const updateOverflowEdges = useCallback(() => {
    const container = containerRef.current
    if (!container) return
    const hasOverflow = container.scrollHeight > container.clientHeight + 2
    const extendsAbove = hasOverflow && container.scrollTop > 2
    const extendsBelow = hasOverflow && container.scrollHeight - container.clientHeight - container.scrollTop > 2
    // The continuation dashes paint on the collapsed rail alone, so the open
    // panel resolves no tick geometry: its scroll only maintains the flags, and
    // the commit that collapses back resolves the markers before it paints
    // (same layout effect, see `expanded`). A collapsed resolve also reports
    // which edges found a whole tick, because that placement is part of what the
    // edge means: no anchor, no cue.
    let anchored: { top: boolean; bottom: boolean } | null = null
    if (hasOverflow && !latestExpandedRef.current) {
      const halo = container.parentElement
      if (halo) anchored = writeOverflowMarkers(halo, container)
    }
    const next = {
      top: extendsAbove && (anchored === null || anchored.top),
      bottom: extendsBelow && (anchored === null || anchored.bottom)
    }
    setOverflowEdges((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next))
  }, [writeOverflowMarkers])

  // Render-batch row index: no state, no observers, no timers, no global
  // cache. One `querySelectorAll` per commit rebuilds id -> row plus a
  // document-order array; every hot path below reads it O(1). The
  // `isConnected` guard at lookup time drops rows removed between commits,
  // and rebuilding on every row-DOM input (entries/fold filter/route switch
  // via `entries`, dividers via `forkAfter`/`contextRowId`) synchronously
  // removes stale ids. Same element references and DOM order are preserved;
  // SVG overlay and geometry anchors still measure only real rects, never
  // estimated or unmounted rows.
  const rowIndexRef = useRef<Map<string, HTMLElement>>(new Map())
  const rowOrderRef = useRef<HTMLElement[]>([])
  useLayoutEffect(() => {
    const content = contentRef.current
    const next = new Map<string, HTMLElement>()
    const order: HTMLElement[] = []
    if (content) {
      const rows = content.querySelectorAll<HTMLElement>('[data-message-id]')
      rows.forEach((row) => {
        const id = row.dataset.messageId
        if (!id || next.has(id)) return
        next.set(id, row)
        order.push(row)
      })
    }
    rowIndexRef.current = next
    rowOrderRef.current = order
  }, [entries, forkAfter, contextRowId])
  // Whether the body's scrollbar may be painted, and whether the rows may take
  // the pointer (see `EXPAND_SETTLE_DELAY_MS`). It is derived from `expanded`
  // in the same render that starts the width transition, so both directions
  // clear it on their first frame: opening paints nothing and accepts nothing
  // at the compact edge, and closing drops both before the panel narrows. Only
  // the settle is deferred, so only the settle needs a timer.
  const [scrollbarSettled, setScrollbarSettled] = useState(false)
  const scrollbarTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /**
   * The rows' pointer gate: content reacts to the pointer only once the switch
   * has fully settled, so the one hover that starts an expansion cannot also
   * highlight, tooltip or activate whatever row happens to be under it while
   * rows are still moving.
   *
   * It is read as the pair the effect above already maintains — `expanded` is
   * the switch's direction and `scrollbarSettled` is "its final width is on
   * screen" — rather than as a second timer of its own, so the two cannot
   * disagree about when the switch ended. The pair also gives both required
   * edges for free: the commit that starts a collapse clears `expanded`, so the
   * gate is shut before the panel moves back, and any restarted width target
   * clears `scrollbarSettled` in that same commit.
   */
  const contentInteractive = expanded && scrollbarSettled

  /**
   * The width the expanded panel needs, measured instead of decided.
   *
   * The panel cannot be `max-content`: a keyword cannot be interpolated with the
   * compact rail, so one frame would carry the whole 141px step — the switch
   * would not be a transition at all. It cannot be a fixed number either. So it
   * is read back from layout: the content box is laid out at its own intrinsic
   * width in *both* states (the panel clips it while compact, and never reflows
   * it for the animation), which is exactly the width the expanded panel ends
   * at, and it follows short, long and streaming-updated text with no model of
   * its own.
   *
   * Two adjustments on top of the content box: the group gutter (the rail's
   * left whitespace the node links live in) is reserved while at least one run
   * is drawn, and the result is clamped to the floor — except when the narrow
   * column's own cap sits below it, in which case the cap wins. The cap is the
   * body's own — the reading column's cap minus the padding and the stable
   * scrollbar gutter the body reserves around the panel, so the panel never
   * pushes past the body's `max-width` clamp (which would clip it instead of
   * ellipsizing the row at that edge). Divider rows carry no text, so they
   * never take part in the WIDTH measurement (they still take part in the
   * height one below — they occupy vertical space).
   *
   * The same pass measures the shell's height endpoint, for the same reason:
   * a `height` target the browser can interpolate between the two states'
   * resting heights, instead of the box being whatever the just-swapped
   * intrinsic content height says at `t=0`. The endpoint is the content's
   * own height for the entering state — read from its rect, which the body's
   * explicit height never feeds back into (rows have fixed heights and the
   * body only clips/scrolls them) — plus the entering state's vertical body
   * padding, clamped to that state's own cap (the same constants the halo's
   * `max-height` carries, resolved against the host height and the viewport
   * exactly as the CSS `min(100%, vh, px)` cap resolves). On a long list the
   * endpoint is therefore the cap; on a short list it is the intrinsic
   * height, and the transition between the two endpoints is the shell's
   * height in both directions — symmetric with the width, with no
   * direction-specific timing anywhere.
   */
  const measureShellGeometry = useCallback((expandedTarget: boolean) => {
    const container = containerRef.current
    const content = contentRef.current
    // The reading-area-sized container, one level above the body's halo: the
    // halo is sized by the body, so measuring it would close the loop this
    // measurement feeds.
    const host = container?.parentElement?.parentElement
    if (!container || !content || !host) return
    const hostRect = host.getBoundingClientRect()
    if (hostRect.width <= 0) return
    const bodyCap = Math.min(OUTLINE_MAX_WIDTH_PX, hostRect.width - OUTLINE_MAX_WIDTH_INSET_PX)
    const bodyChrome = 2 * EXPANDED_BODY_PADDING_PX + Math.max(container.offsetWidth - container.clientWidth, 0)
    const cap = Math.max(RAIL_CONTENT_WIDTH_PX, bodyCap - bodyChrome)
    setPanelCapPx((previous) => (previous === cap ? previous : cap))
    const contentRect = content.getBoundingClientRect()
    if (contentRect.height > 0) {
      const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 0
      const capHeight = Math.min(
        ...(hostRect.height > 0 ? [hostRect.height] : []),
        ...(viewportHeight > 0
          ? [((expandedTarget ? EXPANDED_MAX_HEIGHT_VH : COLLAPSED_MAX_HEIGHT_VH) / 100) * viewportHeight]
          : []),
        expandedTarget ? EXPANDED_MAX_HEIGHT_PX : COLLAPSED_MAX_HEIGHT_PX
      )
      const intrinsicHeight = contentRect.height + (expandedTarget ? 2 * EXPANDED_BODY_PADDING_PX : 0)
      const height = Math.min(intrinsicHeight, capHeight)
      if (height > 0) {
        setShellHeightPx((previous) =>
          previous == null || Math.abs(previous - height) >= POSITION_TOLERANCE_PX ? height : previous
        )
      }
    }
    if (!expandedTarget) return
    const needed = contentRect.width
    if (needed <= 0) return
    const floor = Math.min(OUTLINE_MIN_WIDTH_PX, cap)
    const width = Math.min(Math.max(needed, floor), cap)
    setPanelWidthPx((previous) => (Math.abs(previous - width) < 0.5 ? previous : width))
  }, [])

  // Before paint: the first frame of the switch already animates towards the
  // shell size this state really needs, so entering never opens towards a
  // stale one and the height starts from the previous state's explicit
  // endpoint rather than from the new rows' intrinsic height.
  useLayoutEffect(() => {
    measureShellGeometry(expanded)
  }, [expanded, measureShellGeometry])

  // The switch's settled signal (see `EXPAND_SETTLE_DELAY_MS`), which drives
  // both the scrollbar's paint window and the rows' pointer gate. Any change of
  // the width or height target — opening, closing, and a re-measure while open
  // (including a host-height change that redirects the height endpoint) — clears
  // it and re-arms the timer, so a reversal can never settle on an edge that is
  // still moving and a rapid re-entry restarts the settlement instead of
  // inheriting the first window's. Running before paint keeps the clear in the
  // same frame as the transition, and clearing at the head of every run (plus on
  // unmount) keeps at most one settle timer alive.
  useLayoutEffect(() => {
    if (scrollbarTimerRef.current) {
      clearTimeout(scrollbarTimerRef.current)
      scrollbarTimerRef.current = null
    }
    if (!expanded) {
      // Compact paints no scrollbar anyway (`overflow-y: hidden`), so there is
      // nothing to wait for: a pending settle is dropped, not rescheduled.
      setScrollbarSettled(false)
      return
    }
    if (prefersReducedMotion()) {
      // No timeline runs, so the final edge is already on screen: settle now
      // rather than arm a timer nothing will turn back off.
      setScrollbarSettled(true)
      return
    }
    setScrollbarSettled(false)
    scrollbarTimerRef.current = setTimeout(() => {
      scrollbarTimerRef.current = null
      setScrollbarSettled(true)
    }, EXPAND_SETTLE_DELAY_MS)
  }, [expanded, panelWidthPx, shellHeightPx])

  // The content's box changes when its text does, and the column when the
  // window or the layout column does: both are measurement inputs. Neither is
  // driven by the shell's animated size — the content is intrinsically sized,
  // the panel clips its width and the body clips/scrolls its height — so
  // observing them cannot feed back into the transition.
  useEffect(() => {
    const content = contentRef.current
    const host = containerRef.current?.parentElement?.parentElement
    if (!content || !host || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measureShellGeometry(latestExpandedRef.current))
    observer.observe(content)
    observer.observe(host)
    return () => observer.disconnect()
  }, [measureShellGeometry])
  // Group overlay geometry: one READ pass over the runs, then one WRITE pass.
  //
  // The node links live in an SVG overlay that scrolls with the content, so
  // every line/node is positioned from row rects relative to the content box
  // (scroll-invariant) — no scroll listener, no React state, no re-render.
  // The lane X derives from the measured row-text edge: the first lane's
  // line sits NAV_GROUP_TEXT_GAP_PX + NAV_GROUP_SPINE_OFFSET_PX left of the
  // text, deeper lanes step further left in the rail's own whitespace and
  // never touch the text.
  // All coordinates snap to half pixels next to the 1px stroke so the line
  // stays a single crisp stroke instead of straddling two device rows.
  // Nodes paint over the line center-to-center with the panel surface as
  // fill, so the line never shows through: the ends and the interior rows of
  // a three-or-more-row run paint the same node.
  //
  // Measured on the commits that change the row list, the runs or the switch
  // state — never on a frame. Row heights are stable per state (see
  // `EXPAND_TRANSITION_MS`) and these coordinates are content-space, so those
  // commits are the whole set of events that can move a row's center; the
  // switch itself animates a container clip and opacity, neither of which
  // moves one. A per-frame re-measure would walk every row of every run for a
  // value that cannot have changed — the cost this replaces, not the place to
  // move it.
  //
  // Every read happens before any attribute write, so the whole overlay —
  // every resolved center and every node element — shares one layout instead
  // of flushing once per run.
  const updateGroupOverlay = useCallback(() => {
    const content = contentRef.current
    if (!content || groupRuns.length === 0) return
    const contentRect = content.getBoundingClientRect()
    if (contentRect.width <= 0 && contentRect.height <= 0) return
    const textEl = content.querySelector<HTMLElement>('[data-outline-row-text]')
    const textStart = textEl != null ? textEl.getBoundingClientRect().left - contentRect.left : contentRect.width
    // Read phase: resolve every run's centers, its node geometry and the
    // elements those are written to.
    const plans: {
      spineX: number
      line: SVGLineElement | null
      geometry: NavGroupNodeGeometry
      firstNode: SVGCircleElement | null
      lastNode: SVGCircleElement | null
      middleNodes: SVGCircleElement[]
    }[] = []
    for (const run of groupRuns) {
      const group = content.querySelector<SVGGElement>(`[data-group-run="${run.segmentId}"]`)
      if (!group) continue
      const centers: number[] = []
      for (const rowId of run.rowIds) {
        // O(1) render-batch index read: no `querySelectorAll` row scan. A row
        // removed by entries/fold/route cleanup is already absent, and the
        // `isConnected` guard covers the commit in between — never stale.
        const row = rowIndexRef.current.get(rowId) ?? null
        if (!row || !row.isConnected) continue
        const rect = row.getBoundingClientRect()
        if (rect.height <= 0) continue
        centers.push(snapGroupCoord(rect.top - contentRect.top + rect.height / 2))
      }
      plans.push({
        spineX: snapGroupCoord(
          textStart - NAV_GROUP_TEXT_GAP_PX - NAV_GROUP_SPINE_OFFSET_PX - run.lane * NAV_GROUP_LANE_STEP_PX
        ),
        line: group.querySelector<SVGLineElement>('[data-group-run-line]'),
        geometry: buildNavGroupNodes(centers),
        firstNode: group.querySelector<SVGCircleElement>('[data-group-run-node="first"]'),
        lastNode: group.querySelector<SVGCircleElement>('[data-group-run-node="last"]'),
        middleNodes: Array.from(group.querySelectorAll<SVGCircleElement>('[data-group-run-node="middle"]'))
      })
    }
    // Write phase: attributes only, onto elements whose geometry is already read.
    for (const plan of plans) {
      const { line, geometry, firstNode, lastNode, spineX } = plan
      if (line) {
        if (!geometry.line) {
          line.setAttribute('visibility', 'hidden')
        } else {
          line.setAttribute('visibility', 'visible')
          line.setAttribute('x1', `${spineX}`)
          line.setAttribute('x2', `${spineX}`)
          line.setAttribute('y1', `${geometry.line.y1}`)
          line.setAttribute('y2', `${geometry.line.y2}`)
        }
      }
      // One placement for every node of the run: the ends and the interior
      // nodes are the same node, so a run whose interior rows did not resolve
      // hides them exactly like an unresolvable end node.
      const placeNode = (node: SVGCircleElement | null, cy: number | undefined) => {
        if (!node) return
        if (cy === undefined) {
          node.setAttribute('visibility', 'hidden')
          return
        }
        node.setAttribute('visibility', 'visible')
        node.setAttribute('cx', `${spineX}`)
        node.setAttribute('cy', `${cy}`)
      }
      placeNode(firstNode, geometry.nodes[0])
      placeNode(lastNode, geometry.nodes[1])
      for (let i = 0; i < plan.middleNodes.length; i++) placeNode(plan.middleNodes[i], geometry.middleNodes[i])
    }
  }, [groupRuns])
  // Geometry follows layout, never a frame: one measurement per commit that can
  // move a row's content-space center — the row list, the runs, or the switch
  // state. The collapsed rail's edge markers resolve in the same effect, so the
  // two decorations read one layout instead of one each.
  useLayoutEffect(() => {
    updateGroupOverlay()
    updateOverflowEdges()
  }, [expanded, entries, forkAfter, contextRowId, groupRuns, updateGroupOverlay, updateOverflowEdges])

  // Container-local follow: the outline's own scrollTop moves only for an
  // active row that is not fully visible inside the body. A row the reader can
  // already see keeps the exact position it has, so reading the rail never
  // re-centers a visible highlight — and a geometry switch has nothing to snap
  // back afterwards. The browser clamps scrollTop at the content ends, so
  // first/last rows rest at the boundary instead of centering.
  // The target is always the reading anchor — never the hovered row — so
  // expansion can never scroll to a wrong item.
  const revealActiveRow = useCallback(
    (targetId: string) => {
      if (followPausedRef.current) return
      // A geometry switch owns the scroll for its own duration: a mid-transition
      // follow would measure half-grown rows and fight the compensation.
      if (geometryCompensationRef.current) return
      const container = containerRef.current
      if (!container) return
      // O(1) render-batch index read: no `querySelectorAll` scan per follow. A
      // row removed by entries/fold/route cleanup is already absent, and the
      // `isConnected` guard covers the commit in between — never stale.
      const row = rowIndexRef.current.get(targetId) ?? null
      if (!row || !row.isConnected) return
      const containerRect = container.getBoundingClientRect()
      const containerHeight = containerRect.height || containerRect.bottom - containerRect.top
      if (containerHeight <= 0) return
      // No scrollable overflow (short list): centering is meaningless.
      if (container.scrollHeight <= container.clientHeight + 1) return
      if (isFullyVisible(row, containerRect)) return
      const rowRect = row.getBoundingClientRect()
      const rowCenter = (rowRect.top + rowRect.bottom) / 2
      const containerCenter = (containerRect.top + containerRect.bottom) / 2
      container.scrollTop += rowCenter - containerCenter
      updateOverflowEdges()
    },
    [updateOverflowEdges]
  )

  /** Run the follow on the next frame, replacing any still-scheduled frame. */
  const scheduleFollow = useCallback(
    (targetId: string) => {
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null
        revealActiveRow(targetId)
      })
    },
    [revealActiveRow]
  )

  /**
   * Follow intent. While the user is browsing the outline the motion is held,
   * not dropped: the idle window below resumes onto whatever anchor is current
   * at that moment, so a reveal never waits for an unrelated rerender.
   */
  const requestFollow = useCallback(
    (targetId: string | null | undefined) => {
      const id = targetId ?? latestActiveIdRef.current
      if (!id) return
      if (followPausedRef.current) {
        pendingFollowRef.current = true
        return
      }
      pendingFollowRef.current = false
      scheduleFollow(id)
    },
    [scheduleFollow]
  )

  /** Idle window closed: resume follow, landing any intent it was holding. */
  const resumeFollow = useCallback(() => {
    followPausedRef.current = false
    if (!pendingFollowRef.current) return
    pendingFollowRef.current = false
    const targetId = latestActiveIdRef.current
    if (targetId) scheduleFollow(targetId)
  }, [scheduleFollow])

  const scheduleResume = useCallback(() => {
    if (resumeTimerRef.current) {
      clearTimeout(resumeTimerRef.current)
      resumeTimerRef.current = null
    }
    resumeTimerRef.current = setTimeout(() => {
      resumeTimerRef.current = null
      resumeFollow()
    }, FOLLOW_RESUME_IDLE_MS)
  }, [resumeFollow])

  /**
   * Drop the transient compensation. A switch that was interrupted still owes
   * the reader a reveal, so that intent is handed to the deferred follow path
   * (`pendingFollowRef`) instead of being dropped, exactly like a follow that
   * arrives while the reader is in control of the outline.
   */
  const stopGeometryCompensation = useCallback((deferFollow: boolean) => {
    const current = geometryCompensationRef.current
    if (current) {
      geometryCompensationRef.current = null
      if (current.raf) cancelAnimationFrame(current.raf)
      if (deferFollow) pendingFollowRef.current = true
    }
    if (geometryTimerRef.current) {
      clearTimeout(geometryTimerRef.current)
      geometryTimerRef.current = null
    }
  }, [])

  const pauseFollow = useCallback(() => {
    followPausedRef.current = true
    stopGeometryCompensation(true)
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    scheduleResume()
  }, [scheduleResume, stopGeometryCompensation])

  /**
   * Read the reference the switch must hold, from the geometry the reader is
   * looking at right now.
   *
   * Called in the pointer handler, before the state change: the only place where
   * the pre-switch geometry is still on screen.
   */
  const resolveSwitchAnchor = useCallback((): GeometryAnchor | null => {
    const container = containerRef.current
    if (!container) return null
    // Indexed rows in document order: one filter over live refs, no DOM scan.
    const anchorRows = rowOrderRef.current.filter((row) => row.isConnected)
    const findIndexedRow = (id: string) => {
      const candidate = rowIndexRef.current.get(id) ?? null
      return candidate && candidate.isConnected ? candidate : null
    }
    return resolveGeometryAnchor(
      container,
      anchorRows,
      findIndexedRow,
      latestActiveIdRef.current,
      followPausedRef.current
    )
  }, [])

  /**
   * Take the reference for a switch that is about to commit.
   *
   * It also drops any window the interrupted switch was holding, so a reversal
   * never keeps correcting towards a reference the previous direction chose. The
   * window itself opens at the commit (see the layout effect below), never here.
   */
  const captureSwitchAnchor = useCallback(() => {
    stopGeometryCompensation(false)
    pendingSwitchAnchorRef.current = { anchor: resolveSwitchAnchor() }
  }, [resolveSwitchAnchor, stopGeometryCompensation])

  /**
   * Hold one row's on-screen position across the switch.
   *
   * The switch swaps the row list's geometry in one commit (the compact rail's
   * 6px/3px pitches for the panel's 24px/4px, see `EXPAND_TRANSITION_MS`) while a
   * long list keeps the body at its capped height, so a retained scrollTop would
   * carry the row the reader is looking at out of the box and the follow could
   * only snap it back afterwards. Instead, that row's pre-switch position
   * (`captureSwitchAnchor`) is re-applied on every frame of the switch: the row
   * stays where it is drawn and the scroll offset absorbs the layout change.
   * Geometry is read inside each frame callback, which measures the geometry
   * that frame is about to paint, so the correction lands before the paint and
   * no frame shows the drift.
   *
   * This half runs in the layout effect of the commit that applies the new
   * geometry — never in the handler that asked for it. A commit can land a
   * frame or more after its event (React's batching, a busy main thread), and a
   * window measured from the event would spend that delay out of its own length:
   * it would end the compensation, and open the pointer/scrollbar gate, while
   * the transition it is holding is still running. One clock — the switch's
   * settle (`EXPAND_SETTLE_DELAY_MS`, the same constant the pointer gate and the
   * scrollbar reveal share) — but started where the transition starts.
   *
   * What still moves the rows under the reader is the body's own capped-height
   * animation, and that is over exactly when the switch settles, so the window
   * is the switch's settle and not a clock of its own. It costs one row's rect
   * per frame: the row list's own layout is never re-measured here.
   *
   * A reader who is at the end of the list has no row top to hold: the rows
   * above the end are the ones pushed toward that edge, so this window holds
   * the end's own distance to the box bottom instead
   * (`resolveGeometryAnchor` picks that reference).
   *
   * The last frame corrects once more and hands the scroll back to the ordinary
   * follow: for a row the compensation kept visible that follow writes nothing,
   * and for one it could not hold (a list edge, a replaced row list) it reveals
   * the row as usual. A paused browse still defers its reveal; a gesture or an
   * unmount drops the compensation.
   */
  const holdGeometryThroughSwitch = useCallback(
    (anchor: GeometryAnchor | null) => {
      stopGeometryCompensation(false)
      const container = containerRef.current
      let done = false
      const finish = () => {
        if (done) return
        done = true
        if (geometryTimerRef.current) {
          clearTimeout(geometryTimerRef.current)
          geometryTimerRef.current = null
        }
        const current = geometryCompensationRef.current
        const liveContainer = containerRef.current
        if (current) {
          geometryCompensationRef.current = null
          if (current.raf) cancelAnimationFrame(current.raf)
          // Settled geometry: the last correction of the switch.
          if (liveContainer) {
            applyGeometryAnchor(liveContainer, current.anchor)
            updateOverflowEdges()
          }
        }
        requestFollow(latestActiveIdRef.current)
      }
      // Reduced motion: the switch is settled the moment it is applied, so there
      // is no window to hold and nothing to wait out. Correct once and hand the
      // scroll straight back to the follow — no frame loop, no settle timer.
      if (prefersReducedMotion()) {
        const liveContainer = containerRef.current
        if (anchor && liveContainer && liveContainer.scrollHeight > liveContainer.clientHeight + 1) {
          applyGeometryAnchor(liveContainer, anchor)
          updateOverflowEdges()
        }
        requestFollow(latestActiveIdRef.current)
        return
      }
      // The window is the switch's own settle: the body's capped-height
      // animation is what still moves the rows, and it ends there. No second
      // clock, and no row-height probe — the row geometry is already final.
      geometryTimerRef.current = setTimeout(() => {
        geometryTimerRef.current = null
        finish()
      }, EXPAND_SETTLE_DELAY_MS)
      // No body, or no scroll range (short list): there is nothing to compensate.
      if (!anchor || !container) return
      if (container.scrollHeight <= container.clientHeight + 1) return
      const state: GeometryCompensation = { raf: 0, anchor }
      geometryCompensationRef.current = state
      const tick = () => {
        if (geometryCompensationRef.current !== state) return
        const liveContainer = containerRef.current
        if (!liveContainer) return
        applyGeometryAnchor(liveContainer, state.anchor)
        state.raf = requestAnimationFrame(tick)
      }
      state.raf = requestAnimationFrame(tick)
    },
    [requestFollow, stopGeometryCompensation, updateOverflowEdges]
  )

  // The window opens at the commit, not at the event: the layout effect runs in
  // the same frame the new row geometry is applied, which is where the
  // transition starts and therefore where its settle is measured from. The
  // pending capture is consumed here and nowhere else.
  useLayoutEffect(() => {
    const pending = pendingSwitchAnchorRef.current
    if (!pending) return
    pendingSwitchAnchorRef.current = null
    holdGeometryThroughSwitch(pending.anchor)
  }, [expanded, holdGeometryThroughSwitch])

  // Drag release anywhere releases the pause via the idle window; RAF, timers
  // and any compensation still in flight are cleaned up on unmount.
  useEffect(() => {
    const handlePointerUp = () => {
      if (followPausedRef.current) scheduleResume()
    }
    document.addEventListener('pointerup', handlePointerUp)
    return () => {
      document.removeEventListener('pointerup', handlePointerUp)
      pendingFollowRef.current = false
      stopGeometryCompensation(false)
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current)
        resumeTimerRef.current = null
      }
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      if (collapseTimerRef.current) {
        clearTimeout(collapseTimerRef.current)
        collapseTimerRef.current = null
      }
      if (scrollbarTimerRef.current) {
        clearTimeout(scrollbarTimerRef.current)
        scrollbarTimerRef.current = null
      }
    }
  }, [scheduleResume, stopGeometryCompensation])

  // Reading-anchor follow: a changed anchor is always a follow intent (held
  // while the user browses, landed on resume). A row-list change is only
  // followed while the user is not browsing — the caller memoizes `entries`
  // on its items, so a new identity here always means real content change,
  // and streaming must never take over a paused outline.
  const previousActiveIdRef = useRef<string | null | undefined>(activeId)
  useEffect(() => {
    const anchorChanged = previousActiveIdRef.current !== activeId
    previousActiveIdRef.current = activeId
    if (!activeId) return
    if (!anchorChanged && followPausedRef.current) return
    requestFollow(activeId)
  }, [activeId, entries, requestFollow])

  // A body-box change (a short list: the box itself grows or shrinks) still
  // re-runs the follow, so the active row is measured at the size the box ends
  // at. An expand/collapse switch also fires this observer — the body's content
  // width changes even while its height stays capped — but the geometry
  // compensation owns the scroll for that window, so the follow stays out of
  // its way instead of splitting the transition across two writers.
  // Scrolling never resizes content, so this cannot self-trigger.
  useEffect(() => {
    const container = containerRef.current
    if (!container || !activeId) return
    if (typeof ResizeObserver === 'undefined') return
    let raf = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        revealActiveRow(activeId)
        updateOverflowEdges()
      })
    })
    observer.observe(container)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(raf)
    }
  }, [activeId, revealActiveRow, updateOverflowEdges])

  if (!entries.length) return null

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>, id: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onNavigate(id)
    }
  }

  // Entering expands at once, replacing the CSS :hover it used to rely on. The
  // switch holds the row on screen still for its length instead of letting the
  // taller rows drift it out of the box.
  //
  // The handler sits on the container, not on the body: the container has no
  // hit box of its own (`pointer-events: none`) and only its interactive
  // descendants feed it, so it is the one surface that spans the halo AND the
  // rail/panel inside it. Moving between those two is therefore a move inside
  // one surface — no leave, no grace, no collapse — and only leaving both
  // reaches the leave path below.
  const handleSurfaceMouseEnter = () => {
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current)
      collapseTimerRef.current = null
    }
    // Already open: this is a re-entry inside the grace margin, so the collapse
    // is cancelled and no commit follows. There is no upcoming switch to wait
    // for, and the transition still running is the one the window has to hold,
    // so it is reopened here from the geometry on screen now.
    if (latestExpandedRef.current) {
      holdGeometryThroughSwitch(resolveSwitchAnchor())
      return
    }
    captureSwitchAnchor()
    setExpanded(true)
  }

  // Leaving only starts the collapse; the grace margin above is the travel
  // slack for a pointer that crosses the gap between the halo and the panel.
  // The collapse holds the same on-screen row instead of keeping a scroll
  // offset that only made sense at the expanded row heights, so the compact rail
  // ends up showing the row the reader was looking at rather than snapping it
  // back afterwards. The reference is taken when the collapse really starts
  // (the grace margin is travel time, not switch time) and the window opens at
  // the commit that applies the compact geometry.
  const handleSurfaceMouseLeave = () => {
    if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current)
    collapseTimerRef.current = setTimeout(() => {
      collapseTimerRef.current = null
      if (!latestExpandedRef.current) return
      captureSwitchAnchor()
      setExpanded(false)
    }, COLLAPSE_GRACE_MS)
  }

  const minContentWidth = panelCapPx == null ? OUTLINE_MIN_WIDTH_PX : Math.min(OUTLINE_MIN_WIDTH_PX, panelCapPx)
  const hasGroupRuns = groupRuns.length > 0

  return (
    <MessageOutlineContainer
      data-testid="conversation-navigation"
      data-expanded={expanded ? 'true' : 'false'}
      onMouseEnter={handleSurfaceMouseEnter}
      onMouseLeave={handleSurfaceMouseLeave}>
      {/*
        The hover halo (see `MessageOutlineHalo`): the body's own box grown by
        `OUTLINE_HALO_PAD_PX` on every side, so the rail answers the pointer from
        just around itself instead of claiming the reading area's full height. It
        wraps the body — the one position from which a box can take the body's
        size — and the container's handlers still own entering and leaving, so
        the ring, the rail and the open panel are one surface for the pointer.
      */}
      <MessageOutlineHalo
        data-testid="conversation-nav-hitzone"
        data-expanded={expanded ? 'true' : 'false'}
        data-overflow-top={overflowEdges.top ? 'true' : 'false'}
        data-overflow-bottom={overflowEdges.bottom ? 'true' : 'false'}>
        {/*
          The glass surface (see `MessageOutlineSurface`): a non-scrolling layer
          exactly under the body's border box, carrying the frosted gradient and
          backdrop-filter. It is mounted in both states and only its opacity
          follows the switch, so closing fades the glass out over the same
          180ms the shell narrows in instead of dropping it in one commit.
        */}
        <MessageOutlineSurface aria-hidden="true" data-testid="conversation-nav-surface" />
        <MessageOutlineBody
          ref={containerRef}
          style={shellHeightPx == null ? undefined : { height: shellHeightPx }}
          $expanded={expanded}
          // Painted only where the switch has finished: compact never paints one,
          // and an open panel only once its final width is on screen.
          $scrollbarVisible={expanded && scrollbarSettled}
          onScroll={updateOverflowEdges}
          onWheel={pauseFollow}
          onPointerDown={pauseFollow}
          onKeyDownCapture={pauseFollow}>
          {/*
            One measured width, one animated box. The panel is the only thing the
            switch interpolates horizontally; the content beside it keeps its own
            intrinsic width in both states, so the panel clips a stable layout
            instead of reflowing every row on every frame of the transition.
          */}
          <MessageOutlinePanel
            data-testid="conversation-nav-panel"
            // Projected for the CSS pointer gate (see `MessageOutlineContent`):
            // the rows take the pointer only once the switch has settled.
            data-outline-interactive={contentInteractive ? 'ready' : 'blocked'}
            style={{ width: expanded ? panelWidthPx : RAIL_CONTENT_WIDTH_PX }}>
            <MessageOutlineContent
              ref={contentRef}
              $hasGroupRuns={hasGroupRuns}
              style={
                panelCapPx == null ? { minWidth: minContentWidth } : { minWidth: minContentWidth, maxWidth: panelCapPx }
              }>
              {/*Group overlay: one node link per run — a single 1px vertical line joining the first/last row centers with one hollow node at each end, plus an identical hollow node at every interior row when the run has three rows or more (no hooks; a single-row run is one node with no line, a two-row run is its two ends alone). No viewBox: user units are CSS px aligned to the content box (scrolls with it); stroke never distorts on resize. Geometry is written straight to line/circle attributes (see `updateGroupOverlay`) — no React state, mount once, opacity follows the handoff. Every node is the same 6px hollow ring — 1px group stroke, panel-surface fill — painted over the line, so the line never shows through.*/}
              <MessageOutlineGroupOverlay
                aria-hidden="true"
                data-testid="conversation-nav-group-overlay"
                data-expanded={expanded ? 'true' : 'false'}>
                {groupRuns.map((run) => (
                  <g
                    key={run.segmentId}
                    data-group-run={run.segmentId}
                    stroke={run.color}
                    strokeOpacity={0.7}
                    strokeWidth={1}>
                    {run.rowIds.length > 1 ? (
                      <line
                        data-group-run-line
                        x1={0}
                        y1={0}
                        x2={0}
                        y2={0}
                        visibility="hidden"
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null}
                    <circle
                      data-group-run-node="first"
                      cx={0}
                      cy={0}
                      r={NAV_GROUP_NODE_RADIUS_PX}
                      visibility="hidden"
                      fill="var(--color-background)"
                      vectorEffect="non-scaling-stroke"
                    />
                    {run.rowIds.length > 1 ? (
                      <circle
                        data-group-run-node="last"
                        cx={0}
                        cy={0}
                        r={NAV_GROUP_NODE_RADIUS_PX}
                        visibility="hidden"
                        fill="var(--color-background)"
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null}
                    {/*Interior nodes: the same hollow node the ends use, at every row center between them, so a run of three or more rows reads as a linked chain rather than its endpoints alone. Mounted from the run's own row count and positioned by `updateGroupOverlay` on every layout tick; radius, 1px group stroke and panel-surface fill are shared constants, so every node in the chain is the same 6px ring. Painted after the line, like the ends.*/}
                    {run.rowIds.length > 2
                      ? run.rowIds
                          .slice(1, -1)
                          .map((rowId) => (
                            <circle
                              key={rowId}
                              data-group-run-node="middle"
                              cx={0}
                              cy={0}
                              r={NAV_GROUP_NODE_RADIUS_PX}
                              visibility="hidden"
                              fill="var(--color-background)"
                              vectorEffect="non-scaling-stroke"
                            />
                          ))
                      : null}
                  </g>
                ))}
              </MessageOutlineGroupOverlay>
              {entries.map((entry, index) => {
                const isActive = activeId != null && entry.id === activeId
                const isMajor = index % TICK_MAJOR_INTERVAL === 0
                const fork = forkAfter?.get(entry.id)
                const hasContext = contextRowId != null && entry.id === contextRowId
                return (
                  <Fragment key={entry.id}>
                    {hasContext ? (
                      <MessageOutlineDividerRow
                        aria-hidden="true"
                        data-testid="conversation-nav-context"
                        data-divider="context">
                        <MessageOutlineDividerLine $variant="solid" />
                      </MessageOutlineDividerRow>
                    ) : null}
                    <MessageOutlineItem
                      $active={isActive}
                      $major={isMajor}
                      data-tick-scale={isMajor ? 'major' : 'minor'}
                      // Pointer navigation waits for the settled switch. The
                      // pointer-events gate already keeps a real click off the row
                      // while it is closed; this guard covers the one window hit
                      // testing cannot — a press that started on the row before
                      // the gate shut (a collapse under the held button). Keyboard
                      // activation is untouched: it is the keydown handler above,
                      // never a synthesized click.
                      onClick={() => {
                        if (!contentInteractive) return
                        onNavigate(entry.id)
                      }}
                      onKeyDown={(event) => handleKeyDown(event, entry.id)}
                      tabIndex={0}
                      role="button"
                      aria-label={entry.text}
                      aria-current={isActive ? true : undefined}
                      data-testid={`conversation-nav-item-${entry.id}`}
                      data-message-id={entry.id}
                      title={entry.text}>
                      <MessageOutlineItemDot $level={1} />
                      <MessageOutlineItemText $level={1} $miniLevel={1} data-outline-row-text>
                        {entry.text}
                      </MessageOutlineItemText>
                    </MessageOutlineItem>
                    {/*Fork divider: a separate textless row directly AFTER the marked message row — never a message row itself (no stable id, role, tab stop or handler), so it can never be a navigation target, a highlight winner or a follow target. Decorative only (`aria-hidden`): the message row next to it is the navigation entry. The caller's label stays in `title`/accessible name only; the dashed rule or three dots carry the taken/available state without painted text.*/}
                    {fork !== undefined ? (
                      <MessageOutlineDividerRow
                        aria-hidden="true"
                        aria-label={fork.label}
                        title={fork.label}
                        data-testid="conversation-nav-fork"
                        data-divider="fork"
                        data-fork-state={fork.taken ? 'taken' : 'available'}
                        key={`fork-${entry.id}`}>
                        {fork.taken ? (
                          <MessageOutlineDividerLine $variant="dashed" data-fork-line="dashed" />
                        ) : (
                          <MessageOutlineForkDots data-fork-line="dots">
                            <span data-fork-dot />
                            <span data-fork-dot />
                            <span data-fork-dot />
                          </MessageOutlineForkDots>
                        )}
                      </MessageOutlineDividerRow>
                    ) : null}
                  </Fragment>
                )
              })}
            </MessageOutlineContent>
          </MessageOutlinePanel>
        </MessageOutlineBody>
      </MessageOutlineHalo>
    </MessageOutlineContainer>
  )
}

const MessageOutlineContainer = styled.div`
  position: absolute;
  // Right-edge inset keeps the rail clear of the 6px #messages scrollbar
  // plus NAV_GUTTER_INSET_PX; the body's halo reaches back over the inset
  // without overlapping the scrollbar.
  inset: 0 ${NAV_SCROLLBAR_GUTTER_PX + NAV_GUTTER_INSET_PX}px 0 0;
  // Single boundary layer contract: container stays click-through
  // (pointer-events: none) so only the compact halo receives pointer hits
  // above #messages (z-index 1 < BackToBottom z 6 and segment pill z 1000).
  // Expanded, the container rises to z 1001 (above segment chrome/fold
  // summaries, below drawer layers 1004/1005 and antd portals ~1030).
  pointer-events: none;
  user-select: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  z-index: 1;
  &[data-expanded='true'] {
    z-index: 1001;
  }
`

/**
 * The hover halo (see the render site): the body's box grown by
 * `OUTLINE_HALO_PAD_PX` on every side, and nothing else.
 *
 * It wraps the body instead of lying beside it because only an ancestor can take
 * its box from the body: the body's height is its own content's — rows and fork
 * markers — so an out-of-flow lane could not mirror it without being measured,
 * and a measurement would have to re-run on every row, panel width and text
 * change. The ring is this box's padding, pulled back out of the flex line by the
 * matching negative margin, so its margin box is exactly the body's old box: the
 * body is centered and placed precisely where it always was, and the ring is all
 * the pointer gained.
 *
 * `pointer-events: auto` is the whole point — the container is `none`, so this is
 * what gives the ring a hit box. The body is this box's child, so a pointer over
 * the rail or the open panel is over this element too: one surface for the whole
 * navigator, and moving ring -> panel is travel inside it, never a leave. It
 * carries no cursor of its own: over the ring the pointer is the reading area's
 * default, and the pointer cursor belongs to the settled rows alone.
 *
 * The two caps are the body's former constraints grown by the ring: this box is
 * the one whose percentages resolve against the container now, so its content box
 * is exactly the cap the body used to carry, and the body only has to shrink into
 * it (see `MessageOutlineBody`).
 */
const MessageOutlineHalo = styled.div`
  position: relative;
  align-self: center;
  flex: 0 1 auto;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  min-width: 0;
  min-height: 0;
  padding: ${OUTLINE_HALO_PAD_PX}px ${NAV_GUTTER_INSET_PX}px ${OUTLINE_HALO_PAD_PX}px ${OUTLINE_HALO_PAD_PX}px;
  margin: -${OUTLINE_HALO_PAD_PX}px -${NAV_GUTTER_INSET_PX}px -${OUTLINE_HALO_PAD_PX}px -${OUTLINE_HALO_PAD_PX}px;
  max-width: calc(min(${OUTLINE_MAX_WIDTH_PX}px, calc(100% - ${OUTLINE_MAX_WIDTH_INSET_PX}px)) + ${NAV_GUTTER_INSET_PX + OUTLINE_HALO_PAD_PX}px);
  max-height: calc(min(100%, ${COLLAPSED_MAX_HEIGHT_VH}vh, ${COLLAPSED_MAX_HEIGHT_PX}px) + ${2 * OUTLINE_HALO_PAD_PX}px);
  pointer-events: auto;
  transition: max-height ${EXPAND_TRANSITION_MS}ms ease-out;
  &[data-expanded='true'] {
    max-height: calc(min(100%, ${EXPANDED_MAX_HEIGHT_VH}vh, ${EXPANDED_MAX_HEIGHT_PX}px) + ${2 * OUTLINE_HALO_PAD_PX}px);
  }
  &::before,
  &::after {
    content: '';
    position: absolute;
    right: ${NAV_GUTTER_INSET_PX + BODY_INLINE_PADDING_PX}px;
    width: ${TICK_MAJOR_WIDTH_PX}px;
    height: ${TICK_THICKNESS_PX}px;
    pointer-events: none;
    opacity: 0;
    background: repeating-linear-gradient(to right, var(--color-text-3) 0 2px, transparent 2px 5px);
    transition: opacity ${MARKER_FADE_OUT_MS}ms ease-out;
  }
  &::before {
    top: var(
      --nav-overflow-top-y,
      ${OUTLINE_HALO_PAD_PX + ROW_HEIGHT_COLLAPSED_PX / 2 - (ROW_HEIGHT_COLLAPSED_PX + COLLAPSED_ROW_GAP_PX) - TICK_THICKNESS_PX / 2}px
    );
  }
  &::after {
    bottom: var(
      --nav-overflow-bottom-offset,
      ${OUTLINE_HALO_PAD_PX + ROW_HEIGHT_COLLAPSED_PX / 2 - (ROW_HEIGHT_COLLAPSED_PX + COLLAPSED_ROW_GAP_PX) - TICK_THICKNESS_PX / 2}px
    );
  }
  &[data-expanded='false'][data-overflow-top='true']::before,
  &[data-expanded='false'][data-overflow-bottom='true']::after {
    opacity: 1;
    transition: opacity ${CONTENT_FADE_IN_MS}ms ease-out ${CONTENT_FADE_DELAY_MS}ms;
  }
  @media (prefers-reduced-motion: reduce) {
    transition: none;
    &::before,
    &::after {
      transition: none;
    }
  }
`

/**
 * The frosted glass surface: the gradient background and backdrop-filter live
 * here, on their own layer, instead of on the body's `data-expanded` rule.
 * That rule removed both in the commit that flipped `expanded`, so on closing
 * the blur vanished at once while the panel width, halo height, padding and
 * shadow were still easing over 180ms — the shell kept shrinking around a
 * surface that was already gone, which reads as the window disappearing.
 *
 * This layer is a child of the halo (which never scrolls; the body's own
 * pseudo-elements would scroll with a long list, and the halo's two
 * pseudo-elements carry the overflow ticks) inset by exactly the halo's
 * padding, so its box is the body's border box at every frame of the switch:
 * the halo shrink-wraps the body, and the same width/height transitions that
 * move the body move this box around it. Only opacity (and the radius,
 * mirroring the body's 10px collapsed / 12px expanded corners) transitions,
 * on the same 180ms ease-out as the rest of the shell, in both directions:
 * expanded it is fully present; collapsing, the destination (base) rule holds
 * opacity 0 with an 180ms fade, so a reversal mid-fade turns around from the
 * drawn value. `visibility` flips with a delayed 0s on the way out so the
 * settled compact rail — the resting state — carries no backdrop-filter paint
 * at all. The body itself stays transparent-background and keeps its
 * padding/box-shadow transitions, so the rim shadows still paint over this
 * layer and the rows' clip, scroll and measurement are untouched.
 */
const MessageOutlineSurface = styled.div`
  position: absolute;
  top: ${OUTLINE_HALO_PAD_PX}px;
  right: ${NAV_GUTTER_INSET_PX}px;
  bottom: ${OUTLINE_HALO_PAD_PX}px;
  left: ${OUTLINE_HALO_PAD_PX}px;
  border-radius: 10px;
  pointer-events: none;
  opacity: 0;
  visibility: hidden;
  ${frostedPopoverSurface}
  transition:
    opacity ${EXPAND_TRANSITION_MS}ms ease-out,
    border-radius ${EXPAND_TRANSITION_MS}ms ease-out,
    visibility 0s linear ${EXPAND_TRANSITION_MS}ms;
  ${MessageOutlineHalo}[data-expanded='true'] & {
    opacity: 1;
    visibility: visible;
    border-radius: 12px;
    transition:
      opacity ${EXPAND_TRANSITION_MS}ms ease-out,
      border-radius ${EXPAND_TRANSITION_MS}ms ease-out,
      visibility 0s;
  }
  @media (prefers-reduced-motion: reduce) {
    transition: none;
    ${MessageOutlineHalo}[data-expanded='true'] & {
      transition: none;
    }
  }
`

const MessageOutlineItemDot = styled.div<{ $level: number }>`
   position: absolute;
   right: 0;
   top: 50%;
   transform: translateY(-50%);
   width: ${TICK_MINOR_WIDTH_PX}px;
   height: ${TICK_THICKNESS_PX}px;
   background: var(--color-text-3);
   border-radius: 1px;
   flex-shrink: 0;
   opacity: 1;
   transition:
     opacity ${CONTENT_FADE_IN_MS}ms ease-out ${CONTENT_FADE_DELAY_MS}ms,
     background-color ${EXPAND_TRANSITION_MS}ms ease-out;
 `

/**
 * Expanded text. It is mounted in both states and only its opacity switches:
 * `display` cannot animate, so a `display: none` collapse would replace the fade
 * with a pop, and the row would lose the text's width while the panel measures
 * itself. Compact it is fully transparent, and the panel's own clip keeps it out
 * of the compact rail, so nothing about it is visible before its fade starts.
 * Handoff: collapsed the text goes transparent in the commit itself — a 13px
 * glyph fading inside a 6px clipped row paints cut letters for the whole fade,
 * which is what the state switch must never show; expanded it waits 40ms then
 * fades over 140ms, so the dot and the text are never both clearly visible.
 * The text therefore never fades while the panel is narrowing around it: on
 * closing it is already gone in the commit that swaps the row geometry, and
 * on opening it only appears once the shell has room for whole glyphs.
 */
const MessageOutlineItemText = styled.div<{ $level: number; $miniLevel: number }>`
   flex: 1;
   min-width: 0;
   text-align: left;
   overflow: hidden;
   color: var(--color-text-3);
   opacity: 0;
   transition: none;
   padding: 2px 8px;
   padding-left: ${({ $level, $miniLevel }) => 8 + ($level - $miniLevel) * 8}px;
   font-size: 13px;
   white-space: nowrap;
   text-overflow: ellipsis;
 `

/**
 * The compact tick row. Its height is static per state — 6px on the rail, 24px
 * open (see `MessageOutlineBody`'s `data-expanded` rules) — and is swapped in
 * the commit that flips `expanded` rather than animated: a per-row height
 * transition would re-lay out the whole historical row list on every frame of
 * the switch. The row keeps `overflow: hidden` so the tick slot, the text and
 * the clip stay one box in both states.
 */
const MessageOutlineItem = styled.div<{ $active?: boolean; $major?: boolean }>`
   position: relative;
   height: ${ROW_HEIGHT_COLLAPSED_PX}px;
   display: flex;
   align-items: center;
   gap: 8px;
   flex-shrink: 0;
   overflow: hidden;
  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  /**
   * Everything that says "this is a clickable row" belongs to the settled
   * switch alone: data-outline-interactive is the panel's pointer gate (see
   * contentInteractive), so compact, expanding and collapsing rows carry no
   * pointer cursor and no hover recolor — the initial hover that starts an
   * expansion cannot also light up whatever row it landed on. The attribute is
   * read as an ancestor selector so the rule needs no forward reference to the
   * panel, and the gate is the only thing that ever writes it.
   *
   * Hover brightens the text alone (neutral, no background, no dot recolor);
   * the current row stays high-contrast neutral even while hovered.
   */
  [data-outline-interactive='ready'] & {
    cursor: pointer;
    &:hover {
      ${MessageOutlineItemText} {
        color: var(--color-text-1);
      }
    }
    &[aria-current='true']:hover {
      ${MessageOutlineItemText} {
        color: var(--color-text-1);
      }
    }
  }
  ${({ $major }) =>
    $major &&
    `
    ${MessageOutlineItemDot} {
      width: ${TICK_MAJOR_WIDTH_PX}px;
    }
  `}
  // The current row stays identifiable in both states through neutral contrast
  // alone: expanded the text takes high-contrast neutral with heavier weight,
  // while the collapsed rail keeps the tick's own alternating major/minor
  // length and changes only its color to --color-text-1.
  ${({ $active }) =>
    $active &&
    `
    ${MessageOutlineItemText} {
      color: var(--color-text-1);
      font-weight: 600;
    }
    ${MessageOutlineItemDot} {
      background: var(--color-text-1);
    }
  `}
`

/**
 * The panel: the one width the switch animates, and the box the compact rail
 * clips. It is not `max-content` (a keyword cannot be interpolated with the
 * compact width, so the whole step would land in one frame) and not a fixed size
 * either — the component measures the width it needs and writes it here, so the
 * browser can interpolate it, and an interrupted switch turns around from
 * whatever width is on screen at that moment.
 *
 * `justify-content: flex-end` pins `MessageOutlineContent`'s right edge to the
 * panel's right edge while `overflow: visible` keeps the intrinsic content
 * measurable and stationary during leftward expansion.
 */
const MessageOutlinePanel = styled.div`
  flex: 0 0 auto;
  display: flex;
  justify-content: flex-end;
  overflow: visible;
  transition: width ${EXPAND_TRANSITION_MS}ms ease-out;
`

/**
 * The measured content: as wide as its own rows at all times — short and long
 * previews, fork labels, streaming text, a resized column (the `max-width` the
 * component measures is the reading column's cap, so a row ellipsizes exactly
 * where the fully expanded panel ends). Its gap is the body's former row gap.
 *
 * It is also the pointer gate: while the panel reports blocked (see
 * contentInteractive) the whole content subtree is transparent to hit testing.
 * That is what "the rows do not react until the switch has settled" means
 * mechanically, and it covers every affordance at once rather than editing each
 * of them: no hover arm, no pointer cursor, no native title tooltip and no
 * click, because the browser never considers a row the element under the
 * pointer. Flipping back to auto is enough for a pointer that never moved to
 * pick up the row it is resting on — the browser re-runs hit testing when the
 * computed style changes — so a settled switch begins the item hover right
 * where the expansion hover ended.
 *
 * Only the content is gated, never the body: the body stays the panel's
 * surface for wheel scrolling and its scrollbar, and the halo around it stays
 * the pointer's way in.
 */
const MessageOutlineContent = styled.div<{ $hasGroupRuns?: boolean }>`
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  box-sizing: border-box;
  width: max-content;
  padding-left: ${({ $hasGroupRuns }) => ($hasGroupRuns ? NAV_GROUP_GUTTER_PX : 0)}px;
  position: relative;
  gap: ${COLLAPSED_ROW_GAP_PX}px;
  // Static per state (3px compact / 4px open): the switch swaps the gap in its
  // own commit instead of interpolating a whole-list re-layout per frame.
  ${MessageOutlinePanel}[data-outline-interactive='blocked'] & {
    pointer-events: none;
  }
`

/**
 * Group node-link overlay: one SVG spanning the content box (which it scrolls
 * with), carrying one vertical line plus the same hollow node at every row of
 * the run, ends and interior rows alike. It mounts once and only its opacity
 * follows the switch — collapsed the rail shows the
 * dots alone, expanded the dots fade out and the node links fade in over the
 * same 180ms ease-out, so the switch reverses from wherever it is with no
 * mount swap.
 */
const MessageOutlineGroupOverlay = styled.svg`
   position: absolute;
   inset: 0;
   width: 100%;
   height: 100%;
   overflow: visible;
   pointer-events: none;
   opacity: 0;
   transition: opacity ${MARKER_FADE_OUT_MS}ms ease-out 0ms;
   & line,
   & circle {
     vector-effect: non-scaling-stroke;
   }
 `

/**
 * Context/fork divider row: an 8px non-interactive row in the open panel,
 * centering one textless 1px rule at 60% of the usable width, with -2px top /
 * bottom margins so the block reads as one thin rule (4px effective + gaps =
 * 12px total) instead of a blank line. Collapsed it compresses to height 0
 * with -1px margins (0 extra beyond the ordinary row gap). Like the rows, its
 * height and margins are static per state — swapped in the commit that flips
 * `expanded`, never interpolated — while only opacity follows the content
 * handoff.
 * The DOM stays mounted so the switch reverses mid-flight. It is spacing, not
 * a message row — it carries no text, so it never takes part in width
 * measurement.
 * Decorative only (`aria-hidden` at the render site); the neighboring message
 * row stays the navigation entry. Adjacent context+fork rows stack as two thin
 * rules with their own gap and are never merged, so boundary semantics stay
 * untouched.
 */
const MessageOutlineDividerRow = styled.div`
   height: ${DIVIDER_ROW_HEIGHT_PX}px;
   margin-top: ${DIVIDER_ROW_MARGIN_EXPANDED_PX}px;
   margin-bottom: ${DIVIDER_ROW_MARGIN_EXPANDED_PX}px;
   align-self: stretch;
   display: flex;
   align-items: center;
   justify-content: center;
   flex-shrink: 0;
   overflow: hidden;
   pointer-events: none;
   opacity: 1;
   // Opacity only: the geometry is static per state (see the block comment).
   transition: opacity ${CONTENT_FADE_IN_MS}ms ease-out ${CONTENT_FADE_DELAY_MS}ms;
 `

/**
 * The context divider rule itself: a clearer solid 1px rule (~0.6). The taken
 * fork keeps the existing lighter dashed 1px rule (~0.4). Percentage widths
 * resolve against the content box, so an empty rule contributes nothing to the
 * intrinsic width the panel is measured from. Theme tokens only, no hard-coded
 * hex.
 */
const MessageOutlineDividerLine = styled.div<{ $variant: 'solid' | 'dashed' }>`
   width: ${DIVIDER_LINE_WIDTH_PERCENT}%;
   flex-shrink: 0;
   height: ${({ $variant }) => ($variant === 'solid' ? '1px' : '0')};
   background: ${({ $variant }) => ($variant === 'solid' ? 'var(--color-text-3)' : 'transparent')};
   border-top: ${({ $variant }) => ($variant === 'solid' ? 'none' : '1px dashed var(--color-text-3)')};
   opacity: ${({ $variant }) => ($variant === 'solid' ? 0.6 : 0.4)};
 `

/** Available fork: three centered dots, with no endpoint or length rule. */
const MessageOutlineForkDots = styled.div`
   display: flex;
   align-items: center;
   justify-content: center;
   gap: ${FORK_DOT_GAP_PX}px;
   flex-shrink: 0;
   opacity: 0.4;

   [data-fork-dot] {
     width: ${FORK_DOT_SIZE_PX}px;
     height: ${FORK_DOT_SIZE_PX}px;
     flex-shrink: 0;
     border-radius: 50%;
     background: var(--color-text-3);
   }
 `
/**
 * `$expanded` and `$scrollbarVisible` are transient props (styled-components
 * never forwards them to the DOM); they are projected onto `data-expanded` and
 * `data-outline-scrollbar` so the expanded geometry and the scrollbar's paint
 * window stay static CSS rules instead of per-render dynamic interpolations.
 *
 * The body is the clip and the scroll container, not the width owner: it is
 * intrinsically sized around the panel, so its 34px compact strip and its
 * expanded width both come from the one width the panel animates, plus this
 * box's own padding. Its shadow and padding are part of the same transition
 * as the rows, so the chrome eases in with them instead of appearing in one
 * frame; its background stays transparent in both states — the frosted glass
 * is the surface layer's (see `MessageOutlineSurface`), painted underneath
 * this box (`position: relative` + `z-index` keep it below the content while
 * the surface's backdrop-filter still applies behind the transparent body).
 *
 * Both caps live on the halo (see `MessageOutlineHalo`): this box's percentages
 * would resolve against the halo's auto-sized content box instead of the
 * container's definite one. The halo carries them, and this box only has to
 * shrink into what they leave — `flex` lets it, and an overflow that is not
 * `visible` is what keeps its automatic minimum size at zero.
 *
 * This box's height is the inline measured endpoint (see
 * `measureShellGeometry`), transitioning on the same 180ms as its width: the
 * rows inside swap geometry in the switch commit, but the box they sit in
 * moves between the two states' resting heights, so a short list's shell
 * never collapses to the new intrinsic height while its width is still
 * travelling. The halo shrink-wraps this box, so the glass surface and the
 * halo hitbox follow the same box.
 */
const MessageOutlineBody = styled(Scrollbar).attrs<{
  $expanded: boolean
  $scrollbarVisible: boolean
  'data-expanded'?: 'true' | 'false'
  'data-outline-scrollbar'?: 'visible' | 'hidden'
}>((props) => ({
  'data-expanded': props.$expanded ? 'true' : 'false',
  'data-outline-scrollbar': props.$scrollbarVisible ? 'visible' : 'hidden'
}))`
   min-height: 0;
   flex: 0 1 auto;
   position: relative;
   z-index: 1;
   overflow-x: hidden;
   overflow-y: hidden;
   scrollbar-gutter: auto;
   display: inline-flex;
   flex-direction: column;
   padding: 0 ${BODY_INLINE_PADDING_PX}px 0 0;
   border-radius: 10px;
   pointer-events: auto;
   background-color: transparent;
   box-shadow:
     inset 0 1px 0 0 rgba(255, 255, 255, 0),
     inset 0 0 0 1px rgba(128, 128, 128, 0),
     0 0 10px 0 rgba(128, 128, 128, 0);
   transition:
     padding ${EXPAND_TRANSITION_MS}ms ease-out,
     box-shadow ${EXPAND_TRANSITION_MS}ms ease-out,
     height ${EXPAND_TRANSITION_MS}ms ease-out;
   /**
    * Scoped to this body: the app's scrollbars stay classic and untouched, and
    * only this one element withholds its paint (see the reveal delay constant).
    * overflow-y is deliberately NOT part of it — the switch is a width
    * transition of this box, so the bar would be carried across the opening panel
    * instead of appearing on its final edge. Keeping the scroll container live
    * (auto) with its gutter reserved means the bar is merely invisible: scroll
    * range, client height and scrollTop are the same as when it is painted.
    */
   &[data-outline-scrollbar='hidden']::-webkit-scrollbar-thumb,
   &[data-outline-scrollbar='hidden']::-webkit-scrollbar-thumb:hover {
     background: transparent;
     transition: none;
   }
   &[data-expanded='true'] {
     padding: ${EXPANDED_BODY_PADDING_PX}px ${EXPANDED_BODY_PADDING_PX}px ${EXPANDED_BODY_PADDING_PX}px ${EXPANDED_BODY_PADDING_PX}px;
     overflow-y: auto;
     scrollbar-gutter: stable;
     border-radius: 12px;
     box-shadow:
       inset 0 1px 0 0 var(--glass-rim-top),
       inset 0 0 0 1px var(--glass-rim-side),
       var(--glass-shadow-popover);
     transition:
       padding ${EXPAND_TRANSITION_MS}ms ease-out,
       box-shadow ${EXPAND_TRANSITION_MS}ms ease-out,
       height ${EXPAND_TRANSITION_MS}ms ease-out;
     /* Static per state, no geometry transition: the whole row list is laid out
        once here, in the commit that flips the expanded flag, and the switch then
        only animates the shell around it. */
     ${MessageOutlineContent} {
       gap: ${EXPANDED_ROW_GAP_PX}px;
     }
     ${MessageOutlineItem} {
       height: ${ROW_HEIGHT_EXPANDED_PX}px;
     }
     ${MessageOutlineItemText} {
       opacity: 1;
       transition: opacity ${CONTENT_FADE_IN_MS}ms ease-out ${CONTENT_FADE_DELAY_MS}ms;
     }
     ${MessageOutlineItemDot} {
       opacity: 0;
       transition: opacity ${MARKER_FADE_OUT_MS}ms ease-out 0ms;
     }
     ${MessageOutlineGroupOverlay} {
       opacity: 1;
       transition: opacity ${CONTENT_FADE_IN_MS}ms ease-out ${CONTENT_FADE_DELAY_MS}ms;
     }
     // Divider geometry is static per state too; only its opacity is part of the
     // handoff.
     ${MessageOutlineDividerRow} {
      opacity: 1;
      transition: opacity ${CONTENT_FADE_IN_MS}ms ease-out ${CONTENT_FADE_DELAY_MS}ms;
     }
   }
  &[data-expanded='false'] {
    ${MessageOutlineDividerRow} {
      height: 0;
      margin-top: ${DIVIDER_ROW_MARGIN_COLLAPSED_PX}px;
      margin-bottom: ${DIVIDER_ROW_MARGIN_COLLAPSED_PX}px;
      opacity: 0;
      transition: opacity ${MARKER_FADE_OUT_MS}ms ease-out 0ms;
    }
  }
   @media (prefers-reduced-motion: reduce) {
     transition: none;
    // The expanded rule's transition outranks the bare body rule above, so
    // it repeats here at equal specificity, later in the file — otherwise
    // opening would still animate padding/shadow/height under reduced motion.
    &[data-expanded='true'] {
      transition: none;
    }
     ${MessageOutlinePanel} {
       transition: none;
     }
    // Rows and content carry no transition of their own (static geometry), so
    // nothing to drop there: the shell's width/height, the marker handoff and
    // the divider opacity are what reduced motion settles. The divider's
    // collapsed rule carries its [data-expanded='false'] selector, which
    // outranks a bare descendant override, so that one override repeats the
    // attribute selector — equal specificity, later in this block — or
    // reduced-motion users would still see the divider fade on closing.
    ${MessageOutlineItemText} {
      transition: none;
    }
    ${MessageOutlineItemDot} {
      transition: none;
    }
   ${MessageOutlineGroupOverlay} {
     transition: none;
   }
   ${MessageOutlineDividerRow} {
     transition: none;
   }
   &[data-expanded='false'] {
     ${MessageOutlineDividerRow} {
       transition: none;
     }
   }
   ${MessageOutlineDividerLine} {
     transition: none;
   }
  }
`

export default React.memo(MessageOutline)
