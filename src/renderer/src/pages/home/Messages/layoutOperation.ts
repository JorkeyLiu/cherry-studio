import type { LayoutOperationRef } from './routeViewportController'

/**
 * Generic layout operation step (pure state machine, no timers, no rAF).
 *
 * Generalized from the floating composer overlay episode: one logical layout
 * operation owns one layout height episode, settled synchronously through the
 * caller's ports.
 *
 * - A height change outside any animation is one short operation
 *   (begin/advance → settle → end).
 * - Animated frames (`transitioning`, same `transitionId`) share one
 *   operation and settle every new revision; the animation end settles only a
 *   visual-to-semantic terminal residual (if the last visual footprint still
 *   differs from the semantic final) and ends the shared operation.
 * - After a genuine declare cancels the operation, remaining frames of the
 *   SAME animation never resume it (no settle, no new begin); a NEW animation
 *   (new `transitionId`) may begin a fresh operation.
 * - Unrelated re-runs (same revision, no transition change) settle nothing
 *   and begin nothing. The end of a cancelled animation only clears the local
 *   cursor, never settles or ends again.
 *
 * Local state only — the controller owns the operation truth, the caller
 * keeps one cursor per layout surface.
 */

/**
 * Layout geometry: the measured target size plus the identity of the logical
 * height episode it belongs to.
 *
 * `revision` advances ONLY on a real size change (same-size reports are a
 * no-op); `transitioning`/`transitionId` name the logical height animation
 * in flight. Together they let one logical layout operation own one layout
 * episode: animated frames share one operation, a non-animated change is one
 * short operation.
 */
export interface LayoutOperationGeometry {
  height: number
  revision: number
  transitioning: boolean
  transitionId: number
}

/**
 * Caller-local episode cursor for `stepLayoutOperation`: the live operation
 * (null when no episode is open), the transition id it belongs to, and the
 * last settled geometry revision.
 */
export interface LayoutOperationLocalState {
  op: LayoutOperationRef | null
  opTransitionId: number
  lastSettledRevision: number
  /**
   * Last visual footprint height settled under the live episode (imperative
   * per-frame path, never a React revision). Reset whenever the episode
   * cursor clears or a new episode begins, so the first frame of a fresh
   * episode always settles and stale episodes never resume.
   */
  lastVisualHeight?: number | null
}

/** Settle reason for the explicit layout entry: the only causal entry for layout-driven padding changes. */
export const LAYOUT_OPERATION_SETTLE_REASON = 'composer-overlay'

export const stepLayoutOperation = (
  ports: {
    isCurrent: (op: LayoutOperationRef) => boolean
    begin: (source: string, routeKey: string) => LayoutOperationRef
    advance: (op: LayoutOperationRef, revision: number) => boolean
    end: (op: LayoutOperationRef) => boolean
    settle: (reason: string, op: LayoutOperationRef) => void
  },
  routeKey: string,
  geometry: LayoutOperationGeometry,
  local: LayoutOperationLocalState
): void => {
  // A locally held operation the controller no longer treats as current was
  // cancelled (genuine declare, supersession, invalidation): drop it. The
  // transition id stays so remaining frames of the same cancelled animation
  // are recognized below and never resume it.
  if (local.op !== null && !ports.isCurrent(local.op)) {
    local.op = null
    local.lastVisualHeight = null
  }
  if (local.op !== null) {
    const live = local.op
    // A newer logical animation while an episode is still open supersedes it:
    // end the stale episode and fall through to begin a fresh one below.
    if (geometry.transitionId !== local.opTransitionId) {
      try {
        ports.end(live)
      } catch {}
      local.op = null
      local.lastVisualHeight = null
    } else if (!geometry.transitioning) {
      // Animation end: settle a newer final revision first when the last frame
      // carried one, then end the shared operation. When the end carries no
      // newer revision, ANY visual-to-semantic terminal residual settles once
      // (exact nonzero comparison, not the frame epsilon): the visual channel
      // is continuous fractional px while the semantic final is the settled
      // integer box, so a sub-epsilon residual is the normal case at rest —
      // skipping it would strand a <=1px tail offset with no further settle
      // to absorb it. That residual settles once under the SAME operation so
      // the keeper pins it in the same commit — no second episode, and no
      // duplicate settle when already converged.
      if (geometry.revision > local.lastSettledRevision) {
        if (ports.advance(live, geometry.revision)) {
          ports.settle(LAYOUT_OPERATION_SETTLE_REASON, live)
          local.lastSettledRevision = geometry.revision
        }
      } else if (
        typeof local.lastVisualHeight === 'number' &&
        typeof geometry.height === 'number' &&
        Number.isFinite(geometry.height) &&
        geometry.height !== local.lastVisualHeight
      ) {
        if (ports.advance(live, local.lastSettledRevision)) {
          ports.settle(LAYOUT_OPERATION_SETTLE_REASON, live)
        }
      } else {
        try {
          ports.advance(live, local.lastSettledRevision)
        } catch {}
      }
      try {
        ports.end(live)
      } catch {}
      local.op = null
      local.lastVisualHeight = null
      return
    } else if (geometry.revision > local.lastSettledRevision) {
      if (ports.advance(live, geometry.revision)) {
        ports.settle(LAYOUT_OPERATION_SETTLE_REASON, live)
        local.lastSettledRevision = geometry.revision
      } else {
        local.op = null
        local.lastVisualHeight = null
      }
      return
    } else {
      // Same-revision animation frame: nothing new to settle, wait for the
      // next revision or the animation end.
      return
    }
  }
  // No live episode here (never begun, normally ended, or cancelled above).
  // The end of a cancelled animation only clears the local cursor — it never
  // settles under a stale identity.
  if (!geometry.transitioning && geometry.transitionId !== 0 && geometry.transitionId === local.opTransitionId) {
    local.opTransitionId = 0
    local.lastVisualHeight = null
    return
  }
  // No new revision, no new transition: an unrelated re-run settles nothing.
  if (geometry.revision <= local.lastSettledRevision) return
  if (geometry.transitioning) {
    // Remaining frames of the same cancelled animation never resume it; only
    // a NEW animation (new transition id) begins a fresh operation.
    if (geometry.transitionId === local.opTransitionId && local.opTransitionId !== 0) return
    const op = ports.begin(LAYOUT_OPERATION_SETTLE_REASON, routeKey)
    local.op = op
    local.opTransitionId = geometry.transitionId
    local.lastVisualHeight = null
    if (ports.advance(op, geometry.revision)) {
      ports.settle(LAYOUT_OPERATION_SETTLE_REASON, op)
      local.lastSettledRevision = geometry.revision
    } else {
      local.op = null
      local.lastVisualHeight = null
    }
    return
  }
  // A non-animated height change is one short operation: settle synchronously
  // (the caller's layout phase already publishes the new padding) and end
  // immediately so the final write's echo is retained for the follow-up
  // native scroll.
  const op = ports.begin(LAYOUT_OPERATION_SETTLE_REASON, routeKey)
  if (ports.advance(op, geometry.revision)) {
    ports.settle(LAYOUT_OPERATION_SETTLE_REASON, op)
    local.lastSettledRevision = geometry.revision
  }
  try {
    ports.end(op)
  } catch {}
  local.op = null
  local.lastVisualHeight = null
  local.opTransitionId = geometry.transitionId
}
/**
 * Visual-frame layout geometry: the slot's live per-frame footprint plus the
 * semantic episode identity it belongs to. Unlike the revision-based
 * `LayoutOperationGeometry` above, frames carry no revision of their own —
 * the same height reported twice settles once (epsilon-deduped below).
 */
export interface LayoutVisualFrameGeometry {
  height: number
  transitioning: boolean
  transitionId: number
}

/**
 * Visual-frame settle ports. Deliberately minimal: a visual tick may only
 * settle under the operation the semantic path already opened — it can never
 * begin or end an episode of its own.
 */
export interface LayoutVisualFramePorts {
  isCurrent: (op: LayoutOperationRef) => boolean
  settle: (reason: string, op: LayoutOperationRef) => void
}

/**
 * Visual-frame dedupe tolerance (px): subpixel requantization of an
 * unchanged footprint settles nothing. Real in-flight deltas are an order
 * of magnitude larger, so this never masks a live animation.
 */
export const LAYOUT_VISUAL_FRAME_EPSILON_PX = 0.5

/**
 * Visual-frame layout step (pure decision logic, no timers, no rAF).
 *
 * Settles the caller's reason under the SAME operation the semantic
 * `stepLayoutOperation` path opened, once per changed footprint height:
 *
 * - No live episode (never begun, normally ended, cancelled) settles
 *   nothing — a frame never opens an operation.
 * - A route mismatch or a controller that no longer treats the held
 *   operation as current clears the cursor: stale frames (user intent,
 *   supersession, route change, unmount-driven invalidation) never resume.
 * - A non-transitioning frame settles nothing: the semantic close owns the
 *   terminal handoff, so the end never settles twice.
 * - A frame from another logical animation (transition id mismatch)
 *   settles nothing under this episode.
 * - A footprint within epsilon of the last settled one settles nothing.
 */
export const stepLayoutVisualFrame = (
  ports: LayoutVisualFramePorts,
  routeKey: string,
  reason: string,
  geometry: LayoutVisualFrameGeometry,
  local: LayoutOperationLocalState
): void => {
  const height = geometry.height
  if (typeof height !== 'number' || !Number.isFinite(height) || height < 0) return
  const live = local.op
  if (live === null) return
  if (live.routeKey !== routeKey || !ports.isCurrent(live)) {
    local.op = null
    local.lastVisualHeight = null
    return
  }
  if (!geometry.transitioning) return
  if (geometry.transitionId !== local.opTransitionId) return
  const prev = local.lastVisualHeight
  if (typeof prev === 'number' && Math.abs(height - prev) <= LAYOUT_VISUAL_FRAME_EPSILON_PX) return
  ports.settle(reason, live)
  local.lastVisualHeight = height
}
