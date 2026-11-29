/**
 * Layout operation settle step (pure decision logic): one logical layout
 * operation owns one layout height episode.
 *
 * - a non-animated height change is one short operation
 *   (begin/advance → settle → end);
 * - animated frames share one operation with a monotonic revision;
 * - after a user declare cancels the operation, remaining frames of the SAME
 *   animation never resume it, while a NEW animation may begin;
 * - unrelated re-runs (same revision, no transition change) settle nothing.
 */
import { describe, expect, it, vi } from 'vitest'

import {
  LAYOUT_VISUAL_FRAME_EPSILON_PX,
  type LayoutOperationGeometry,
  type LayoutOperationLocalState,
  type LayoutVisualFrameGeometry,
  stepLayoutOperation,
  stepLayoutVisualFrame
} from '../layoutOperation'
import type { LayoutOperationRef } from '../routeViewportController'

interface FakeController {
  isCurrent: (op: LayoutOperationRef) => boolean
  begin: (source: string, routeKey: string) => LayoutOperationRef
  advance: (op: LayoutOperationRef, revision: number) => boolean
  end: (op: LayoutOperationRef) => boolean
}

const makeController = (): FakeController & { live: LayoutOperationRef | null; log: string[] } => {
  let seq = 0
  const state: { live: LayoutOperationRef | null; log: string[] } = { live: null, log: [] }
  const api: FakeController & { live: LayoutOperationRef | null; log: string[] } = {
    get live() {
      return state.live
    },
    log: state.log,
    isCurrent: (op) => state.live !== null && state.live.id === op.id,
    begin: (source, routeKey) => {
      seq += 1
      const op: LayoutOperationRef = { id: seq, source, revision: 0, routeKey }
      state.live = op
      state.log.push(`begin:${op.id}`)
      return op
    },
    advance: (op, revision) => {
      if (!api.isCurrent(op)) return false
      state.live = { ...op, revision }
      state.log.push(`advance:${op.id}:${revision}`)
      return true
    },
    end: (op) => {
      if (!api.isCurrent(op)) return false
      state.live = null
      state.log.push(`end:${op.id}`)
      return true
    }
  }
  return api
}

const freshLocal = (): LayoutOperationLocalState => ({
  op: null,
  opTransitionId: 0,
  lastSettledRevision: 0
})

const ROUTE_KEY = 'topic-t1::main'

// Neutral caller-injected origin token: these tests pin the generic machine,
// never a composer identity (composer wiring lives in the binding test).
const REASON = 'test-slot'

const run = (
  ctrl: FakeController,
  settle: (reason: string, op: LayoutOperationRef) => void,
  local: LayoutOperationLocalState,
  geometry: LayoutOperationGeometry
): void => {
  stepLayoutOperation(
    {
      isCurrent: (op) => ctrl.isCurrent(op),
      begin: (source, routeKey) => ctrl.begin(source, routeKey),
      advance: (op, revision) => ctrl.advance(op, revision),
      end: (op) => ctrl.end(op),
      settle
    },
    ROUTE_KEY,
    REASON,
    geometry,
    local
  )
}

describe('layout operation settle step', () => {
  it('a non-animated height change is one short operation (begin/settle/end)', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 120, revision: 1, transitioning: false, transitionId: 0 })
    expect(ctrl.log).toEqual(['begin:1', 'advance:1:1', 'end:1'])
    expect(settle).toHaveBeenCalledTimes(1)
    expect(settle).toHaveBeenCalledWith(REASON, expect.objectContaining({ id: 1 }))
    expect(local.op).toBeNull()
  })

  it('animated frames share one operation and settle every new revision', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    run(ctrl, settle, local, { height: 120, revision: 2, transitioning: true, transitionId: 7 })
    run(ctrl, settle, local, { height: 144, revision: 3, transitioning: true, transitionId: 7 })
    expect(ctrl.log).toEqual(['begin:1', 'advance:1:1', 'advance:1:2', 'advance:1:3'])
    expect(settle).toHaveBeenCalledTimes(3)
    // The animation end settles nothing new but ends the shared operation.
    run(ctrl, settle, local, { height: 144, revision: 3, transitioning: false, transitionId: 7 })
    expect(ctrl.log).toEqual(['begin:1', 'advance:1:1', 'advance:1:2', 'advance:1:3', 'advance:1:3', 'end:1'])
    expect(settle).toHaveBeenCalledTimes(3)
    expect(local.op).toBeNull()
  })

  it('a cancelled operation never resumes on remaining frames of the same animation', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(1)
    // Genuine user input cancels the operation mid-animation.
    const live = ctrl.live
    expect(live).not.toBeNull()
    ctrl.end(live as LayoutOperationRef)
    // Simulate the declare-cancel: the controller no longer treats it current.
    run(ctrl, settle, local, { height: 120, revision: 2, transitioning: true, transitionId: 7 })
    run(ctrl, settle, local, { height: 144, revision: 3, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(1)
    expect(ctrl.log.filter((entry) => entry.startsWith('begin:'))).toHaveLength(1)
    // The animation end only clears local state, never settles or ends again.
    run(ctrl, settle, local, { height: 144, revision: 3, transitioning: false, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(1)
    expect(local.op).toBeNull()
  })

  it('a new animation may begin after a cancellation', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    const live = ctrl.live
    ctrl.end(live as LayoutOperationRef)
    run(ctrl, settle, local, { height: 120, revision: 2, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(1)
    // A new logical animation (new transition id) begins a fresh operation.
    run(ctrl, settle, local, { height: 160, revision: 3, transitioning: true, transitionId: 8 })
    expect(settle).toHaveBeenCalledTimes(2)
    expect(ctrl.log.filter((entry) => entry.startsWith('begin:'))).toHaveLength(2)
    run(ctrl, settle, local, { height: 160, revision: 3, transitioning: false, transitionId: 8 })
    expect(local.op).toBeNull()
  })

  it('unrelated re-runs with no new revision settle nothing and begin nothing', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    // Mount-time geometry with no proven change.
    run(ctrl, settle, local, { height: 56, revision: 0, transitioning: false, transitionId: 0 })
    expect(ctrl.log).toEqual([])
    expect(settle).not.toHaveBeenCalled()
    // A re-run with identical geometry (e.g. topic-switch re-render).
    run(ctrl, settle, local, { height: 120, revision: 1, transitioning: false, transitionId: 0 })
    expect(settle).toHaveBeenCalledTimes(1)
    run(ctrl, settle, local, { height: 120, revision: 1, transitioning: false, transitionId: 0 })
    expect(settle).toHaveBeenCalledTimes(1)
    expect(ctrl.log.filter((entry) => entry.startsWith('begin:'))).toHaveLength(1)
  })
})

const runVisual = (
  ctrl: FakeController,
  settle: (reason: string, op: LayoutOperationRef) => void,
  local: LayoutOperationLocalState,
  geometry: LayoutVisualFrameGeometry,
  routeKey: string = ROUTE_KEY
): void => {
  stepLayoutVisualFrame(
    {
      isCurrent: (op) => ctrl.isCurrent(op),
      settle
    },
    routeKey,
    REASON,
    geometry,
    local
  )
}

const settleOpIds = (settle: { mock: { calls: unknown[][] } }): number[] =>
  settle.mock.calls.map((call) => (call[1] as LayoutOperationRef).id)

describe('visual frame settle step', () => {
  it('a frame with no live episode settles nothing and opens nothing', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    expect(settle).not.toHaveBeenCalled()
    expect(ctrl.log).toEqual([])
    expect(local.op).toBeNull()
  })

  it('changed footprints settle under the SAME operation the semantic path opened', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(1)
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 130, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 160, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(4)
    expect(settleOpIds(settle)).toEqual([1, 1, 1, 1])
    // The visual path never begins: exactly one begin for the whole episode.
    expect(ctrl.log.filter((entry) => entry.startsWith('begin:'))).toEqual(['begin:1'])
  })

  it('sub-epsilon requantization settles nothing; larger deltas settle', () => {
    expect(LAYOUT_VISUAL_FRAME_EPSILON_PX).toBe(0.5)
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    // Identical and within-epsilon repeats settle nothing.
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 110.5, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    runVisual(ctrl, settle, local, { height: 110.6, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(3)
  })

  it('frames from another logical animation settle nothing under this episode', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    // A foreign transition id is stale for this episode — no settle, and the
    // live episode survives it.
    runVisual(ctrl, settle, local, { height: 200, transitioning: true, transitionId: 8 })
    expect(settle).toHaveBeenCalledTimes(2)
    expect(local.op).not.toBeNull()
    runVisual(ctrl, settle, local, { height: 120, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(3)
  })

  it('a non-transitioning frame settles nothing (semantic close owns the handoff)', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    runVisual(ctrl, settle, local, { height: 110, transitioning: false, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    expect(local.op).not.toBeNull()
  })

  it('a cancelled episode never resumes on later frames of the same animation', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    const live = ctrl.live
    expect(live).not.toBeNull()
    // Genuine user input cancels the operation mid-animation.
    ctrl.end(live as LayoutOperationRef)
    runVisual(ctrl, settle, local, { height: 120, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 140, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(1)
    expect(local.op).toBeNull()
  })

  it('invalid heights settle nothing and keep state', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    for (const height of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      runVisual(ctrl, settle, local, { height, transitioning: true, transitionId: 7 })
    }
    expect(settle).toHaveBeenCalledTimes(1)
    expect(local.op).not.toBeNull()
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
  })

  it('a route mismatch clears the cursor and settles nothing', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 120, transitioning: true, transitionId: 7 }, 'topic-t1::other')
    expect(settle).toHaveBeenCalledTimes(1)
    expect(local.op).toBeNull()
    // The cleared episode never resumes on the original route either.
    runVisual(ctrl, settle, local, { height: 140, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(1)
  })

  it('the semantic end hands off with no duplicate settle; a fresh episode still settles', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    // Animation end carries no newer revision: ends, settles nothing new.
    run(ctrl, settle, local, { height: 110, revision: 1, transitioning: false, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    expect(local.op).toBeNull()
    // Post-close frames (settled or live-flagged) never settle again.
    runVisual(ctrl, settle, local, { height: 110, transitioning: false, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 120, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    // A fresh episode begins normally — and its first visual frame settles
    // even within epsilon of the previous episode's final (cursor reset).
    run(ctrl, settle, local, { height: 96, revision: 2, transitioning: true, transitionId: 8 })
    expect(settle).toHaveBeenCalledTimes(3)
    runVisual(ctrl, settle, local, { height: 110.2, transitioning: true, transitionId: 8 })
    expect(settle).toHaveBeenCalledTimes(4)
    expect(settleOpIds(settle)).toEqual([1, 1, 2, 2])
  })
  it('the semantic end settles a visual-to-semantic terminal residual once under the same op', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    // The close carries no newer revision, but the last visual footprint
    // (110) sits 2px off the semantic final (112): one residual settle under
    // the SAME operation so the keeper pins it, then the episode ends.
    run(ctrl, settle, local, { height: 112, revision: 1, transitioning: false, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(3)
    expect(settleOpIds(settle)).toEqual([1, 1, 1])
    expect(local.op).toBeNull()
    // A repeated close is the cancelled-end path: clears the cursor, never
    // settles again.
    run(ctrl, settle, local, { height: 112, revision: 1, transitioning: false, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(3)
  })

  it('a converged end settles even sub-epsilon residue once, keeping the handoff continuous', () => {
    const ctrl = makeController()
    const settle = vi.fn()
    const local = freshLocal()
    run(ctrl, settle, local, { height: 96, revision: 1, transitioning: true, transitionId: 7 })
    runVisual(ctrl, settle, local, { height: 110, transitioning: true, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(2)
    // 0.4px live-rect residue against the settled box: with the continuous
    // handoff any nonzero residual settles once under the SAME operation so
    // the keeper pins the exact final instead of hanging a frame behind.
    run(ctrl, settle, local, { height: 110.4, revision: 1, transitioning: false, transitionId: 7 })
    expect(settle).toHaveBeenCalledTimes(3)
    expect(settleOpIds(settle)).toEqual([1, 1, 1])
    expect(local.op).toBeNull()
  })
})
