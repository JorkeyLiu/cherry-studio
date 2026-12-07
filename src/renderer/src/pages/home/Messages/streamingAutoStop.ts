/**
 * Bounded streaming auto-stop planner (pure geometry only).
 *
 * While a short assistant reply is streaming the viewport follows the
 * physical bottom. Once following growth would push the START of that
 * assistant row above the usable viewport top, the keeper clamps at the row
 * start and hands the viewport to anchored reading. This is an automatic
 * STOP: nothing here (or in the keeper) ever resumes following on passive
 * growth — only explicit back-to-bottom, a deliberate physical-bottom user
 * scroll, or a new send does that, through the existing controller paths.
 *
 * The usable viewport top is the scroll host's top clearance (its
 * scroll-padding-top), not the raw scrollport edge: the floating chat titlebar
 * paints over the first `viewportInset` pixels, so a row parked at offset 0
 * would have its avatar/model heading hidden underneath it.
 *
 * No DOM reads, no scroll writes, no clocks, no store access. The keeper
 * supplies one synchronous geometry sample and applies the returned target
 * through its single scroll writer.
 */

export interface StreamingAutoStopInput {
  /** Physical bottom scrollTop the keeper would otherwise write this frame. */
  bottomTarget: number
  /** Container scrollTop read in the same synchronous block as the row. */
  scrollTop: number
  /** Row top minus container top, read in that same block. */
  rowViewportTop: number
  /** Usable top clearance of the scroll host (its scroll-padding-top), >= 0. */
  viewportInset: number
}

export interface StreamingAutoStopDecision {
  /** Following to the bottom would move the row start above the usable top. */
  stop: boolean
  /** Clamped scrollTop that lands the row start on the usable top line (or the reachable edge). */
  clampedScrollTop: number
}

/**
 * Numeric usable top inset from a scroll host's computed scroll-padding-top.
 * Missing, non-numeric, non-finite, or negative values fall back to 0 so an
 * unreadable style never invents clearance (fail-closed to the raw edge).
 */
export const resolveViewportTopInset = (raw: string | null | undefined): number => {
  if (typeof raw !== 'string') return 0
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/**
 * Decide whether bottom-follow must stop before this write. Returns null on
 * non-finite geometry (fail-closed: the keeper keeps its ordinary behavior).
 * A short reply whose bottom still sits below the usable top line never stops.
 */
export const planStreamingAutoStop = (
  input: StreamingAutoStopInput | null | undefined
): StreamingAutoStopDecision | null => {
  if (!input) return null
  const { bottomTarget, scrollTop, rowViewportTop, viewportInset } = input
  if (!Number.isFinite(bottomTarget) || !Number.isFinite(scrollTop) || !Number.isFinite(rowViewportTop)) return null
  const inset = Number.isFinite(viewportInset) && viewportInset > 0 ? viewportInset : 0
  // Row top in content coordinates: growth below the row never moves it, so
  // this is the stable clamp point for the rest of the current response.
  const rowDocTop = scrollTop + rowViewportTop
  if (!Number.isFinite(rowDocTop)) return null
  // Scroll position at which the row start sits exactly on the usable top
  // line. Following any further would slide the row under the floating band.
  const stopAt = rowDocTop - inset
  if (bottomTarget > stopAt) {
    // Reachable scroll range only: never request a negative position, and
    // never exceed this frame's physical bottom.
    const clampedScrollTop = Math.min(Math.max(stopAt, 0), Math.max(bottomTarget, 0))
    return { stop: true, clampedScrollTop }
  }
  return { stop: false, clampedScrollTop: bottomTarget }
}
