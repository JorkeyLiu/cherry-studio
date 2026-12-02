/**
 * Horizontal budget of the chat overlay titlebar's single row.
 *
 * The branch float (left) and the tool group float (right) share one band of a
 * definite width (the chat column). What the left float may use is therefore
 * decided by the space the right float really occupies — a measured box — and
 * never by the crumb the left float happens to have rendered.
 *
 * That separation is the whole point of this module. A crumb that starts
 * folding used to shrink the very container it was measured in, and the
 * shrunken container kept it folded: two self-consistent states, so the folded
 * one could latch and never come back on its own. The allocation below has no
 * crumb in its input, so the band decides the space first and the crumb only
 * reports what fits in it.
 */

/** Breathing room kept between the left float and the right tool group. */
export const TITLEBAR_ROW_GAP_PX = 8

/** CSS variable the band publishes the right group's reserved width as. */
export const TITLEBAR_RIGHT_RESERVE_VAR = '--chat-titlebar-right-reserve'

/** Test id of the right float's own box — the allocation's only measurement input. */
export const TITLEBAR_RIGHT_FLOAT_TESTID = 'chat-titlebar-right-float'

export type TitlebarRightReserveInput = {
  /** Width of the band the two floats share. */
  bandWidth: number
  /** Left edge of the right float, relative to the band. `null` = not laid out yet. */
  rightFloatLeft: number | null
  /** Gap between the two groups; defaults to {@link TITLEBAR_ROW_GAP_PX}. */
  gap?: number
}

/**
 * Width the band reserves for the right tool group: everything from its left
 * edge to the band's right edge, plus the row gap.
 *
 * Returns `null` when the measurement cannot support an allocation — not laid
 * out yet, a collapsed or non-finite box, or a right group that leaves no room
 * at all. The left float then keeps its content-sized read (the behavior before
 * this allocation) instead of taking a width that is not real space.
 */
export function resolveTitlebarRightReserve({
  bandWidth,
  rightFloatLeft,
  gap = TITLEBAR_ROW_GAP_PX
}: TitlebarRightReserveInput): number | null {
  if (!Number.isFinite(bandWidth) || bandWidth <= 0) return null
  if (rightFloatLeft === null || !Number.isFinite(rightFloatLeft)) return null
  if (!Number.isFinite(gap)) return null
  const reserve = bandWidth - rightFloatLeft + gap
  if (!Number.isFinite(reserve) || reserve <= 0 || reserve >= bandWidth) return null
  return reserve
}
