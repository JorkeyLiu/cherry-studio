/**
 * Render-target preflight at the window-entry boundary (entry-order harness).
 *
 * The race: a render already moved `topicIdRef`/`routeRef` to the new
 * selection while the effect that would re-request the controller has not run
 * yet. A window fetch resolving in that gap finds the OLD session still
 * current (`fetch-hold`, ownership held), so the controller's own transitional
 * acceptance rule alone would accept a window that no longer belongs to what
 * is rendered — and because an accepted apply advances the phase, the later
 * refusal stranded the epoch with no dispatched window and no armed plan.
 *
 * `Messages` carries too much state to hold a window read open across the
 * render→effect gap here, so this harness replays the production entry order
 * (the production call order itself is pinned by
 * `Messages.chromeCoCommitWiring.test.ts`) with the REAL controller and the
 * REAL target-currency primitive (`isRestoreTargetValid`, the same four facts
 * the production preflight passes). It reproduces the app facts — refs already
 * moved, session still current — and asserts the approved contract:
 * - a refused entry does not advance the phase, does not publish, does not arm;
 * - the caller's refusal branch terminates THIS epoch exactly once while the
 *   previous lawful displayed route/snapshot stands;
 * - the transition slot is not stranded: the next request accepts its window.
 */
import { describe, expect, it } from 'vitest'

import { isRestoreTargetValid } from '../positionStabilizer'
import { RouteViewportController } from '../routeViewportController'

type Refs = { topicId: string; route: string | null; mounted: boolean }
type EntryLog = { published: number; dispatched: number; armed: number }

const wid = (n: string): string => `oldest::newest::${n}`

const newLog = (): EntryLog => ({ published: 0, dispatched: 0, armed: 0 })

const renderTargetCurrent = (
  refs: Refs,
  controller: RouteViewportController,
  epoch: number,
  topicIdAtStart: string,
  routeAtStart: string | null
): boolean =>
  isRestoreTargetValid({
    topicMatch: refs.topicId === topicIdAtStart,
    routeMatch: refs.route === routeAtStart,
    mounted: refs.mounted,
    epochCurrent: controller.isSessionCurrent(epoch)
  })

/**
 * Production order of the shared route-window entry: render-target preflight →
 * controller apply → joint publish → window dispatch → plan arm.
 */
const commitRouteWindow = (
  refs: Refs,
  controller: RouteViewportController,
  log: EntryLog,
  epoch: number,
  topicIdAtStart: string,
  routeAtStart: string | null,
  windowId: string,
  onPublish: () => void
): boolean => {
  if (!renderTargetCurrent(refs, controller, epoch, topicIdAtStart, routeAtStart)) return false
  if (!controller.applyTransitionWindow(epoch, { topicId: topicIdAtStart, route: routeAtStart }, windowId)) return false
  onPublish()
  log.published += 1
  log.dispatched += 1 // window/apply
  log.armed += 1 // plan delivery: ref → settle old ack → new ack → seq
  return true
}

/**
 * Production order of a visible fast path (divider/top): domain narrowing →
 * render-target preflight → controller apply → joint publish → window dispatch
 * → own driver arm.
 */
const commitVisibleRebase = (
  refs: Refs,
  controller: RouteViewportController,
  log: EntryLog,
  epoch: number,
  topicIdAtStart: string,
  routeAtStart: string | null,
  windowId: string,
  windowNonEmpty: boolean,
  onPublish: () => void
): boolean => {
  if (!windowNonEmpty) return false
  if (!renderTargetCurrent(refs, controller, epoch, topicIdAtStart, routeAtStart)) return false
  if (!controller.applyVisibleRebaseWindow(epoch, { topicId: topicIdAtStart, route: routeAtStart }, windowId))
    return false
  onPublish()
  log.published += 1
  log.dispatched += 1
  log.armed += 1
  return true
}

describe('window-entry render-target preflight (refs moved while the session still owns)', () => {
  it('refuses the stale render target without advancing the phase, publishing, or arming', () => {
    const controller = new RouteViewportController({ topicId: 'topic-a', route: null })
    const epoch = controller.request({ kind: 'generic', topicId: 'topic-a', targetRoute: 'branch-a' }).epoch
    const log = newLog()
    const renderedBefore = controller.renderedProvenance
    // The render already moved the selection to topic B; the effect that would
    // re-request the controller has not run, so the session is still current.
    const refs: Refs = { topicId: 'topic-b', route: null, mounted: true }
    expect(controller.isSessionCurrent(epoch)).toBe(true)
    // The controller's own rule alone would have accepted the stale window.
    expect(controller.canAcceptTransitionWindow(epoch, { topicId: 'topic-a', route: 'branch-a' }, wid('stale'))).toBe(
      true
    )
    let publishedWith = ''
    const accepted = commitRouteWindow(refs, controller, log, epoch, 'topic-a', 'branch-a', wid('stale'), () => {
      publishedWith = 'topic-a/branch-a'
    })
    expect(accepted).toBe(false)
    // Refused entry: no phase change, no bound window, no publish, no arm.
    expect(controller.currentPhase).toBe('fetch-hold')
    expect(controller.renderedProvenance).toEqual(renderedBefore)
    expect(log).toEqual({ published: 0, dispatched: 0, armed: 0 })
    expect(publishedWith).toBe('')
  })

  it('the same refusal terminates this epoch exactly once and keeps the previous lawful displayed route', () => {
    const controller = new RouteViewportController({ topicId: 'topic-a', route: 'branch-a' })
    const epoch = controller.request({ kind: 'generic', topicId: 'topic-a', targetRoute: 'branch-b' }).epoch
    const log = newLog()
    const refs: Refs = { topicId: 'topic-b', route: null, mounted: true }
    expect(commitRouteWindow(refs, controller, log, epoch, 'topic-a', 'branch-b', wid('stale'), () => undefined)).toBe(
      false
    )
    // Caller's refusal branch (the production `failVisibleTransition` path):
    // explicit terminal for THIS epoch, one release, no commit.
    expect(controller.terminate(epoch, 'fail-visible')).toEqual({ terminated: true, didRelease: true })
    expect(controller.currentPhase).toBe('terminal')
    expect(controller.releaseCount).toBe(1)
    expect(controller.displayedRoute).toEqual({ topicId: 'topic-a', route: 'branch-a' })
    expect(
      controller.commitStable(epoch, { messageId: 'x', intraRowOffset: 0, scrollTop: -1, isAtBottom: false }).committed
    ).toBe(false)
    // Not stranded: the next genuine request starts a fresh session that does
    // accept its own window (publish once, arm once, phase advances).
    const nextRefs: Refs = { topicId: 'topic-b', route: null, mounted: true }
    const next = controller.request({ kind: 'generic', topicId: 'topic-b', targetRoute: null })
    expect(
      commitRouteWindow(nextRefs, controller, log, next.epoch, 'topic-b', null, wid('fresh'), () => undefined)
    ).toBe(true)
    expect(controller.currentPhase).toBe('positioning')
    expect(log).toEqual({ published: 1, dispatched: 1, armed: 1 })
  })

  it('a visible fast path refuses the stale render target before the rebase and stops publishing', () => {
    const controller = new RouteViewportController({ topicId: 'topic-a', route: null })
    const epoch = controller.request({ kind: 'top', topicId: 'topic-a', targetRoute: 'branch-a', saved: null }).epoch
    const log = newLog()
    const refs: Refs = { topicId: 'topic-b', route: null, mounted: true }
    const renderedBefore = controller.renderedProvenance
    expect(
      controller.canAcceptVisibleRebaseWindow(epoch, { topicId: 'topic-a', route: 'branch-a' }, wid('stale'))
    ).toBe(true)
    expect(
      commitVisibleRebase(refs, controller, log, epoch, 'topic-a', 'branch-a', wid('stale'), true, () => undefined)
    ).toBe(false)
    // Not `aligned`: the visible apply never ran, nothing was published or armed.
    expect(controller.currentPhase).toBe('fetch-hold')
    expect(controller.renderedProvenance).toEqual(renderedBefore)
    expect(log).toEqual({ published: 0, dispatched: 0, armed: 0 })
    // The legal case still advances exactly once (same intent, refs current).
    const legalRefs: Refs = { topicId: 'topic-a', route: 'branch-a', mounted: true }
    expect(
      commitVisibleRebase(legalRefs, controller, log, epoch, 'topic-a', 'branch-a', wid('ok'), true, () => undefined)
    ).toBe(true)
    expect(controller.currentPhase).toBe('aligned')
    expect(log).toEqual({ published: 1, dispatched: 1, armed: 1 })
  })

  it('an unmounted component refuses the entry even when refs and session agree', () => {
    const controller = new RouteViewportController({ topicId: 'topic-a', route: null })
    const epoch = controller.request({ kind: 'generic', topicId: 'topic-a', targetRoute: null }).epoch
    const log = newLog()
    const refs: Refs = { topicId: 'topic-a', route: null, mounted: false }
    expect(commitRouteWindow(refs, controller, log, epoch, 'topic-a', null, wid('w'), () => undefined)).toBe(false)
    expect(controller.currentPhase).toBe('fetch-hold')
    expect(log).toEqual({ published: 0, dispatched: 0, armed: 0 })
    // Mounted again: the same window is accepted.
    refs.mounted = true
    expect(commitRouteWindow(refs, controller, log, epoch, 'topic-a', null, wid('w'), () => undefined)).toBe(true)
    expect(log).toEqual({ published: 1, dispatched: 1, armed: 1 })
  })
})
