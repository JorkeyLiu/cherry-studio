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
}

export interface StreamingAutoStopDecision {
  /** Following to the bottom would move the row start above the viewport top. */
  stop: boolean
  /** Clamped scrollTop that lands the row start at the viewport top. */
  clampedScrollTop: number
}

/**
 * Decide whether bottom-follow must stop before this write. Returns null on
 * non-finite geometry (fail-closed: the keeper keeps its ordinary behavior).
 * A short reply whose bottom still sits below the row start never stops.
 */
export const planStreamingAutoStop = (
  input: StreamingAutoStopInput | null | undefined
): StreamingAutoStopDecision | null => {
  if (!input) return null
  const { bottomTarget, scrollTop, rowViewportTop } = input
  if (!Number.isFinite(bottomTarget) || !Number.isFinite(scrollTop) || !Number.isFinite(rowViewportTop)) return null
  // Row top in content coordinates: growth below the row never moves it, so
  // this is the stable clamp point for the rest of the current response.
  const rowDocTop = scrollTop + rowViewportTop
  if (!Number.isFinite(rowDocTop)) return null
  if (bottomTarget > rowDocTop) return { stop: true, clampedScrollTop: rowDocTop }
  return { stop: false, clampedScrollTop: bottomTarget }
}
