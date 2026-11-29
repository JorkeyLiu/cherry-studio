import { COMPOSER_FLOATING_CONTROL_BAND_PX } from './composerFloatingBand'
import {
  createLayoutOperationBinding,
  type LayoutOperationBinding,
  type LayoutOperationGeometry,
  type LayoutOperationLocalState,
  type LayoutOperationPorts,
  stepLayoutOperation
} from './layoutOperation'

/**
 * Floating composer overlay geometry (single measurement source).
 *
 * The bottom composer (Inputbar) no longer occupies message-flow height: it
 * floats over the bottom of the chat canvas as one measured box
 * (`ComposerPlane`). A LayoutCoordinator participant on the composer island
 * publishes that box's semantic target height (not per-frame visual values);
 * the tail clearance the scroll content keeps is that height plus the
 * existing floating-control band (`composerFloatingBand`, 32px), published
 * as local CSS vars on the canvas. The portaled drawer trigger
 * (document.body) is never measured and the band is never added twice: the
 * measured box is the in-flow composer only.
 *
 * The viewport step never writes `scrollTop`, never focuses, never writes
 * snapshots — padding changes flow through the existing shared keeper/follow
 * paths. Local state only, no Redux, no persistence.
 */
/**
 * Fixed composer reservation (single product fact): the expanded composer
 * always floats, so the bottom reserves nothing extra. The tail reservation
 * is the collapsed-capsule projection in every state — capsule 30px plus
 * the existing floating-control band (32px) = 62px — whether initial
 * expanded, animating, settled, at the bottom or away. Collapsed keeps its
 * original 30 + 32. The generic LayoutCoordinator visual channel stays
 * available, but Chat no longer consumes expanded heights for CSS/keeper
 * input, and the 118-vs-30 semantic close never opens an extra settle.
 * Literal (not imported) to avoid a Messages<->Inputbar module cycle:
 * `composerIslandGeometry` owns the capsule fact and the reservation test
 * pins equality with `COMPOSER_CAPSULE_HEIGHT_PX`.
 */
export const COMPOSER_RESERVATION_HEIGHT_PX = 30
export const COMPOSER_RESERVATION_TAIL_INSET_PX = COMPOSER_RESERVATION_HEIGHT_PX + COMPOSER_FLOATING_CONTROL_BAND_PX

/** Fixed tail inset for the reservation above (ignores any live height). */
export const resolveComposerReservationTailInset = (): number => COMPOSER_RESERVATION_TAIL_INSET_PX

/**
 * Project any composer semantic geometry onto the fixed reservation:
 * constant height, no revision, never transitioning. A constant revision-0
 * geometry never opens a layout operation (`stepLayoutOperation` treats it
 * as a mount-time no-op), so expanded<->collapsed flips settle nothing.
 */
export const toComposerReservationGeometry = (_semantic?: ComposerOverlayGeometry): ComposerOverlayGeometry => ({
  height: COMPOSER_RESERVATION_HEIGHT_PX,
  revision: 0,
  transitioning: false,
  transitionId: 0
})
/** CSS var on the chat canvas: the composer border-box height. */
export const COMPOSER_OVERLAY_HEIGHT_VAR = '--composer-overlay-height'

/** CSS var on the chat canvas: scroll-content tail + button clearance. */
export const COMPOSER_TAIL_INSET_VAR = '--composer-tail-inset'

/**
 * Normal bottom spacing between the composer outer box and the canvas bottom
 * edge. Mirrors the InputbarCore container bottom padding (12px): the plane
 * sits at bottom:0 so this padding is the single owner of the gap, the
 * measured box already includes it, and the tail inset never adds it twice.
 * Kept apart from the floating-control band: the gap is window spacing, the
 * band is the nav-trigger strip — one never substitutes for the other.
 */
export const COMPOSER_OVERLAY_BOTTOM_GAP_PX = 12

/**
 * Tail clearance for a composer box height: the actual in-flow box
 * plus the existing floating-control band. Non-finite/non-positive input
 * falls back to the band alone (pre-measure first paint), never to zero —
 * the trigger strip is always reserved.
 */
export const resolveComposerTailInset = (measuredHeightPx: unknown): number => {
  if (typeof measuredHeightPx !== 'number' || !Number.isFinite(measuredHeightPx) || measuredHeightPx <= 0) {
    return COMPOSER_FLOATING_CONTROL_BAND_PX
  }
  return measuredHeightPx + COMPOSER_FLOATING_CONTROL_BAND_PX
}
/**
 * Visual footprint continuity note (ui-observe `composer-tail`, real Chromium
 * readings over a scrollable topic): `scrollTop`/`scrollHeight`/`clientHeight`
 * read back as integers, but the live overlay rect is fractional every frame
 * of an animation (e.g. 112.78, 116.17, 117.36px) and CSS accepts fractional
 * px insets. Rounding the visual footprint to integers (`Math.round`) does
 * NOT make the pins exact — it manufactures a 1px staircase: each stair moves
 * `maxScrollTop` by a whole px while the keeper tolerates <=1px off bottom,
 * so the tail alternates exact/1px-off frame by frame and hangs a full px at
 * the close before snapping. The visual channel therefore stays fractional
 * end to end; continuity is owned by the unified generic mechanisms (the
 * coordinator's visual channel, the frame epsilon dedupe in
 * `stepLayoutVisualFrame`, the keeper's fractional hold plus its exact-pin on
 * explicit episode settles), never by per-consumer rounding. Garbage still
 * fail-closes downstream in `stepLayoutVisualFrame` (non-finite/negative
 * publishes nothing), so no local sanitizer is needed here.
 */

/**
 * Read the published tail inset (px) off an element inheriting the canvas
 * vars (e.g. `#messages`). Fail-closed 0: unset var, unmeasurable style, or
 * garbage never invents an inset — callers treat 0 as "no overlay info".
 */
export const readComposerTailInsetPx = (from: Element | null | undefined): number => {
  try {
    if (!from) return 0
    const computed = window.getComputedStyle(from)
    if (!computed) return 0
    const raw = computed.getPropertyValue(COMPOSER_TAIL_INSET_VAR)
    if (typeof raw !== 'string' || raw.length === 0) return 0
    const value = Number.parseFloat(raw)
    if (!Number.isFinite(value) || value < 0) return 0
    return value
  } catch {
    return 0
  }
}

/**
 * Composer overlay geometry: the semantic target height plus the identity of
 * the logical height episode it belongs to (see `LayoutOperationGeometry`).
 * Deriving it from the LayoutCoordinator snapshot keeps one measured truth:
 * per-frame Motion values never reach React, only settled targets do.
 */
export type ComposerOverlayGeometry = LayoutOperationGeometry

/**
 * Settle reason for the explicit composer overlay entry: the only causal
 * entry for composer-padding changes (the container observer never holds for
 * padding-only shapes). Owned by this composer adapter — the generic layer
 * never names it; the adapter injects it into every generic step.
 */
export const COMPOSER_OVERLAY_SETTLE_REASON = 'composer-overlay'

/**
 * Chat-local episode cursor for `stepComposerOverlayOperation` (see
 * `LayoutOperationLocalState`).
 */
export type ComposerOverlayLocalState = LayoutOperationLocalState

/**
 * One step of the composer overlay settle state machine: the generic
 * `stepLayoutOperation` with the composer origin token injected. Kept so
 * existing viewport call sites migrate without behavior change.
 */
export const stepComposerOverlayOperation = (
  ports: LayoutOperationPorts,
  routeKey: string,
  geometry: ComposerOverlayGeometry,
  local: ComposerOverlayLocalState
): void => stepLayoutOperation(ports, routeKey, COMPOSER_OVERLAY_SETTLE_REASON, geometry, local)

/**
 * One consumer binding for the composer overlay origin: the shared generic
 * cursor contract with the composer token pinned. Chat keeps one of these
 * per canvas instead of hand-combining the semantic/visual steps.
 */
export const createComposerOverlayBinding = (initial?: ComposerOverlayLocalState): LayoutOperationBinding =>
  createLayoutOperationBinding(COMPOSER_OVERLAY_SETTLE_REASON, initial)
