/**
 * Layout operation consumer binding (generic contract, second participant):
 * one binding per origin over one local cursor, proved with a non-composer
 * origin (`notice-banner`) against the real controller — no keeper, no DOM.
 *
 * - the caller-injected reason pins begin sources and settles (empty token
 *   fails fast);
 * - visual frames share the semantic op and never begin/end it; the terminal
 *   residual settles exactly once under the same op;
 * - route mismatch and user intent fail closed (no settle, cursor cleared,
 *   same-animation frames never resume; a new animation may begin);
 * - a composer binding and a banner binding on one controller stay
 *   isolated: each settles only its own token, and a superseded origin's
 *   stale frames settle nothing under the live episode.
 *
 * Keeper behavior is intentionally out of scope here: the keeper discards the
 * reason (explicit settle only carries operationId + routeKey gates), so its
 * bottom-pin / row-anchor proofs live in `composerVisualFootprint`, which is
 * reason-agnostic by construction.
 */
import { describe, expect, it } from 'vitest'

import { COMPOSER_OVERLAY_SETTLE_REASON, createComposerOverlayBinding } from '../composerOverlayGeometry'
import {
  createLayoutOperationBinding,
  type LayoutOperationLocalState,
  type LayoutOperationPorts,
  type LayoutVisualFramePorts,
  stepLayoutOperation,
  stepLayoutVisualFrame
} from '../layoutOperation'
import { RouteViewportController, routeViewportKey } from '../routeViewportController'

const ROUTE = routeViewportKey('t1', null)
const OTHER_ROUTE = routeViewportKey('t1', 'other')
const BANNER_REASON = 'notice-banner'

const freshLocal = (): LayoutOperationLocalState => ({
  op: null,
  opTransitionId: 0,
  lastSettledRevision: 0
})

interface RecordedPorts extends LayoutOperationPorts {
  begins: string[]
  settles: { reason: string; id: number }[]
}

const wirePorts = (controller: RouteViewportController): RecordedPorts => {
  const begins: string[] = []
  const settles: { reason: string; id: number }[] = []
  const ports: RecordedPorts = {
    begins,
    settles,
    isCurrent: (op) => controller.isCurrentLayoutOperation(op),
    begin: (source, routeKey) => {
      begins.push(source)
      return controller.beginLayoutOperation(source, routeKey)
    },
    advance: (op, revision) => controller.advanceLayoutOperation(op, revision),
    end: (op) => controller.endLayoutOperation(op),
    settle: (reason, op) => {
      settles.push({ reason, id: op.id })
    }
  }
  return ports
}

const visualOf = (ports: RecordedPorts): LayoutVisualFramePorts => ({
  isCurrent: (op) => ports.isCurrent(op),
  settle: (reason, op) => ports.settle(reason, op)
})

const liveId = (controller: RouteViewportController): number | null =>
  controller.getCurrentLayoutOperation()?.id ?? null

describe('layout operation consumer binding', () => {
  it('rejects an empty origin token at creation and at each raw step', () => {
    expect(() => createLayoutOperationBinding('')).toThrow(TypeError)
    const ports = wirePorts(new RouteViewportController({ topicId: 't1', route: null }))
    expect(() =>
      stepLayoutOperation(
        ports,
        ROUTE,
        '',
        { height: 40, revision: 1, transitioning: false, transitionId: 0 },
        freshLocal()
      )
    ).toThrow(TypeError)
    expect(() =>
      stepLayoutVisualFrame(
        visualOf(ports),
        ROUTE,
        '',
        { height: 40, transitioning: true, transitionId: 1 },
        freshLocal()
      )
    ).toThrow(TypeError)
  })

  it('the composer adapter pins the composer token on the shared contract', () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    const ports = wirePorts(controller)
    const composer = createComposerOverlayBinding()
    expect(composer.reason).toBe(COMPOSER_OVERLAY_SETTLE_REASON)
    expect(composer.reason).toBe('composer-overlay')
    composer.stepSemantic(ports, ROUTE, { height: 120, revision: 1, transitioning: false, transitionId: 0 })
    expect(ports.begins).toEqual(['composer-overlay'])
    expect(ports.settles).toEqual([{ reason: 'composer-overlay', id: 1 }])
    expect(composer.local.op).toBeNull()
    expect(liveId(controller)).toBeNull()
  })

  it('banner visual frames share the semantic op, never begin/end; terminal residual settles once', () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    const ports = wirePorts(controller)
    const visual = visualOf(ports)
    const banner = createLayoutOperationBinding(BANNER_REASON)
    expect(banner.reason).toBe(BANNER_REASON)

    banner.stepSemantic(ports, ROUTE, { height: 40, revision: 1, transitioning: true, transitionId: 11 })
    expect(ports.begins).toEqual([BANNER_REASON])
    const op = liveId(controller)
    expect(op).not.toBeNull()

    for (const height of [44, 52, 61]) {
      banner.stepVisual(visual, ROUTE, { height, transitioning: true, transitionId: 11 })
    }
    // No second begin, no end: one live op for the whole episode, every
    // settle under it with the banner token.
    expect(ports.begins).toHaveLength(1)
    expect(liveId(controller)).toBe(op)
    expect(ports.settles.map((settle) => settle.id)).toEqual([op, op, op, op])
    expect(ports.settles.map((settle) => settle.reason)).toEqual([
      BANNER_REASON,
      BANNER_REASON,
      BANNER_REASON,
      BANNER_REASON
    ])

    // Terminal residual (61 -> 63) settles once under the SAME op, then the
    // episode ends and the cursor clears.
    banner.stepSemantic(ports, ROUTE, { height: 63, revision: 1, transitioning: false, transitionId: 11 })
    expect(ports.settles).toHaveLength(5)
    expect(ports.settles.at(-1)).toEqual({ reason: BANNER_REASON, id: op })
    expect(liveId(controller)).toBeNull()
    expect(banner.local.op).toBeNull()

    // A repeated close settles nothing and moves nothing.
    banner.stepSemantic(ports, ROUTE, { height: 63, revision: 1, transitioning: false, transitionId: 11 })
    expect(ports.settles).toHaveLength(5)
    expect(ports.begins).toHaveLength(1)
  })

  it('banner route mismatch and user intent fail closed; a new animation may begin', () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    const ports = wirePorts(controller)
    const visual = visualOf(ports)
    const banner = createLayoutOperationBinding(BANNER_REASON)
    banner.stepSemantic(ports, ROUTE, { height: 40, revision: 1, transitioning: true, transitionId: 11 })
    expect(ports.settles).toHaveLength(1)

    // A frame scoped to another route settles nothing and clears the cursor.
    banner.stepVisual(visual, OTHER_ROUTE, { height: 48, transitioning: true, transitionId: 11 })
    expect(ports.settles).toHaveLength(1)
    expect(banner.local.op).toBeNull()

    // Reopen, then a genuine user intent cancels the episode: remaining
    // frames of the same animation settle nothing and begin nothing.
    banner.stepSemantic(ports, ROUTE, { height: 40, revision: 2, transitioning: true, transitionId: 12 })
    expect(ports.settles).toHaveLength(2)
    controller.declareUserIntent()
    banner.stepVisual(visual, ROUTE, { height: 48, transitioning: true, transitionId: 12 })
    banner.stepSemantic(ports, ROUTE, { height: 52, revision: 3, transitioning: true, transitionId: 12 })
    expect(ports.settles).toHaveLength(2)
    expect(ports.begins).toHaveLength(2)

    // A new logical animation may begin a fresh episode.
    banner.stepSemantic(ports, ROUTE, { height: 60, revision: 4, transitioning: true, transitionId: 13 })
    expect(ports.settles).toHaveLength(3)
    expect(ports.begins).toHaveLength(3)
    expect(ports.settles.at(-1)?.reason).toBe(BANNER_REASON)
  })

  it('composer and banner bindings stay isolated on one controller', () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    const composerPorts = wirePorts(controller)
    const bannerPorts = wirePorts(controller)
    const composer = createComposerOverlayBinding()
    const banner = createLayoutOperationBinding(BANNER_REASON)

    composer.stepSemantic(composerPorts, ROUTE, {
      height: 96,
      revision: 1,
      transitioning: true,
      transitionId: 21
    })
    const composerOp = liveId(controller)
    expect(composerOp).not.toBeNull()

    // The banner episode supersedes the composer one (single active slot):
    // a new op, a new token.
    banner.stepSemantic(bannerPorts, ROUTE, { height: 40, revision: 1, transitioning: true, transitionId: 22 })
    const bannerOp = liveId(controller)
    expect(bannerOp).not.toBeNull()
    expect(bannerOp).not.toBe(composerOp)

    // Stale composer frames of the superseded episode settle nothing and
    // clear only the composer cursor — the banner episode survives them.
    composer.stepVisual(visualOf(composerPorts), ROUTE, {
      height: 110,
      transitioning: true,
      transitionId: 21
    })
    expect(composerPorts.settles).toHaveLength(1)
    expect(composer.local.op).toBeNull()
    expect(banner.local.op).not.toBeNull()
    expect(liveId(controller)).toBe(bannerOp)

    // Banner frames settle only under the banner op with the banner token.
    banner.stepVisual(visualOf(bannerPorts), ROUTE, { height: 48, transitioning: true, transitionId: 22 })
    expect(bannerPorts.settles.map((settle) => settle.reason)).toEqual([BANNER_REASON, BANNER_REASON])
    expect(bannerPorts.settles.map((settle) => settle.id)).toEqual([bannerOp, bannerOp])

    // A fresh composer animation works again with its own token, disjoint ids.
    composer.stepSemantic(composerPorts, ROUTE, {
      height: 120,
      revision: 2,
      transitioning: true,
      transitionId: 23
    })
    const composerOp2 = liveId(controller)
    expect(composerOp2).not.toBe(bannerOp)
    expect(composerPorts.settles.map((settle) => settle.reason)).toEqual(['composer-overlay', 'composer-overlay'])
    const composerIds = new Set(composerPorts.settles.map((settle) => settle.id))
    const bannerIds = new Set(bannerPorts.settles.map((settle) => settle.id))
    for (const id of composerIds) {
      expect(bannerIds.has(id)).toBe(false)
    }
  })
})
