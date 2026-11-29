/**
 * Pure box geometry for the composer island (input side, dependency-free).
 *
 * The expanded top inset MUST equal the settled `padding-top: 6px` of the
 * expanded `InputBarContainer`: the animating prediction
 * (`content scrollHeight + inset + live border residue`) converges to the
 * settled border-box (`offsetHeight = content + padTop + border`) only when
 * both sides agree on this inset. Runtime terminal fact (ui-observe
 * `composer-terminal`): rest box 118 = content 110 + 6 pad + border residue.
 * If the CSS inset ever changes, update `EXPANDED_TOP_PAD_PX` here — the
 * unity tests fail otherwise, which is the point.
 */

export const EXPANDED_TOP_PAD_PX = 6

export const COMPOSER_CAPSULE_WIDTH_PX = 124
export const COMPOSER_CAPSULE_HEIGHT_PX = 30

/**
 * Canonical expanded target while animating: stable content box plus the
 * expanded top inset plus the live border residue. Never reads the
 * transitioning padTop (it is mid-CSS-transition in flight); converges to
 * the settled `offsetHeight` at rest by construction.
 */
export const resolveComposerIslandPrediction = (contentScrollH: number, borderResidueH: number): number =>
  Math.max(COMPOSER_CAPSULE_HEIGHT_PX, contentScrollH + EXPANDED_TOP_PAD_PX + borderResidueH)
