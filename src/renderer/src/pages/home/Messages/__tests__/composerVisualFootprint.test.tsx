/**
 * Composer visual footprint through the shared keeper (integration):
 * per-frame tail growth settles under ONE layout operation and the keeper
 * — the sole scroll compensation owner — keeps the viewport correct:
 * - at physical bottom the bottom stays physically bottom (the tail inset
 *   tracks the visual footprint, the keeper pins the new maxScrollTop);
 * - away from bottom the row anchor never moves (padding-only growth below
 *   the anchor is zero displacement: no scroll change, no auto-follow);
 * - user intent / route mismatch stop stale frames;
 * - the semantic close hands off with no duplicate settle.
 */
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { COMPOSER_OVERLAY_SETTLE_REASON } from '../composerOverlayGeometry'
import { type LayoutOperationLocalState, stepLayoutOperation, stepLayoutVisualFrame } from '../layoutOperation'
import { suspendKeeperForAppendedTailBottom } from '../Messages'
import {
  RouteViewportContext,
  type RouteViewportContextValue,
  type StableVisualAnchorMaintainer,
  useStableVisualAnchor
} from '../routeViewportContext'
import { type LayoutOperationRef, RouteViewportController, routeViewportKey } from '../routeViewportController'

vi.mock('@renderer/services/scrollSnapshotCache', () => ({
  handleScrollSnapshotCleared: vi.fn(),
  handleScrollSnapshotRead: vi.fn(() => true),
  handleScrollSnapshotSaved: vi.fn(),
  isScrollSnapshotInvalidated: vi.fn(() => false)
}))

let store: Map<string, unknown>

const installKeyv = (): void => {
  ;(window as unknown as { keyv: unknown }).keyv = {
    get: (k: string) => store.get(k),
    set: (k: string, v: unknown) => {
      store.set(k, v)
    },
    remove: (k: string) => {
      store.delete(k)
    }
  }
  const CSSApi = (globalThis as unknown as { CSS?: { escape?: (v: string) => string } }).CSS
  if (!CSSApi?.escape) {
    vi.stubGlobal('CSS', { escape: (v: string) => v })
  }
}

class FakeResizeObserver {
  observe = (): void => {}
  unobserve = (): void => {}
  disconnect = (): void => {}
}

class FakeMutationObserver {
  observe = (): void => {}
  disconnect = (): void => {}
}

const rect = (top: number, height: number): DOMRect =>
  ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 300,
    width: 300,
    x: 0,
    y: top,
    toJSON: () => ({})
  }) as DOMRect

const rects = new Map<string, { top: number; height: number }>()

const CLIENT_HEIGHT = 403
const HEIGHT_BEFORE = 1724
const BOTTOM_BEFORE = HEIGHT_BEFORE - CLIENT_HEIGHT

interface Surface {
  container: HTMLDivElement
  ref: { current: HTMLDivElement | null }
  setScrollTop: (value: number) => void
  setScrollHeight: (value: number) => void
}

const buildSurface = (scrollTop: number, scrollHeight: number): Surface => {
  const container = document.createElement('div')
  container.id = 'messages'
  container.getBoundingClientRect = () => rect(0, CLIENT_HEIGHT)
  let top = scrollTop
  let height = scrollHeight
  Object.defineProperty(container, 'scrollTop', {
    get: () => top,
    set: (value: number) => {
      top = value
    },
    configurable: true
  })
  Object.defineProperty(container, 'scrollHeight', {
    get: () => height,
    set: (value: number) => {
      height = value
    },
    configurable: true
  })
  Object.defineProperty(container, 'clientHeight', { value: CLIENT_HEIGHT, configurable: true })
  const content = document.createElement('div')
  for (const id of ['m1', 'm2', 'm3']) {
    const row = document.createElement('div')
    row.id = `message-${id}`
    row.setAttribute('data-message-id', id)
    row.getBoundingClientRect = () => {
      const spec = rects.get(id) ?? { top: 0, height: 40 }
      return rect(spec.top, spec.height)
    }
    content.append(row)
  }
  container.append(content)
  document.body.append(container)
  return {
    container,
    ref: { current: container },
    setScrollTop: (value) => {
      top = value
    },
    setScrollHeight: (value) => {
      height = value
    }
  }
}

const renderKeeper = (
  controller: RouteViewportController,
  ref: { current: HTMLDivElement | null },
  maintainer: { current: StableVisualAnchorMaintainer | null }
): { unmount: () => void } => {
  const Harness = ({ containerRef }: { containerRef: { current: HTMLDivElement | null } }) => {
    const live = useStableVisualAnchor(containerRef as React.RefObject<HTMLElement | null>)
    if (maintainer) maintainer.current = live
    return null
  }
  const value: RouteViewportContextValue = {
    controller,
    version: 0,
    connectionGeneration: 0,
    notifyChanged: () => {},
    freezeDisplayed: () => false,
    readSnapshot: () => null,
    requestTopRoute: () => ({ epoch: controller.currentEpoch, fresh: true }),
    registerCapturer: () => {},
    viewportPhaseAttr: 'revealed'
  }
  const rendered = render(
    <RouteViewportContext value={value}>
      <Harness containerRef={ref} />
    </RouteViewportContext>
  )
  return { unmount: () => rendered.unmount() }
}

const TARGET = { topicId: 't1', route: null }
const ROUTE_KEY = routeViewportKey('t1', null)

const driveStableMessage = (controller: RouteViewportController, messageId: string, offset: number): void => {
  const { epoch } = controller.request({
    kind: 'top',
    topicId: 't1',
    targetRoute: null,
    saved: { scrollTop: -400, messageId, intraRowOffset: offset, isAtBottom: false }
  })
  controller.appliedWindow(epoch)
  controller.firstPositioned(epoch, 'placed')
  controller.revealed(epoch)
  const out = controller.commitStable(epoch, { messageId, intraRowOffset: offset, scrollTop: -400, isAtBottom: false })
  expect(out.committed).toBe(true)
}

const freshLocal = (): LayoutOperationLocalState => ({
  op: null,
  opTransitionId: 0,
  lastSettledRevision: 0
})

beforeEach(() => {
  store = new Map()
  rects.clear()
  document.body.innerHTML = ''
  installKeyv()
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('MutationObserver', FakeMutationObserver)
})

afterEach(() => {
  try {
    delete (window as unknown as { keyv?: unknown }).keyv
  } catch {}
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('composer visual footprint through the shared keeper', () => {
  it('at physical bottom every changed footprint settles under one op and the bottom stays pinned', () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    driveStableMessage(controller, 'm2', -60)
    rects.set('m1', { top: -460, height: 400 })
    rects.set('m2', { top: -60, height: 40 })
    rects.set('m3', { top: -20, height: 400 })
    const surface = buildSurface(BOTTOM_BEFORE, HEIGHT_BEFORE)
    const maintainer: { current: StableVisualAnchorMaintainer | null } = { current: null }
    const keeper = renderKeeper(controller, surface.ref, maintainer)
    expect(maintainer.current).not.toBeNull()
    expect(suspendKeeperForAppendedTailBottom(controller, TARGET)).toBe(true)
    expect(controller.getAnchorFor(TARGET)).toBeNull()

    const settleReasons: string[] = []
    const settleOpIds: number[] = []
    const ports = {
      isCurrent: (op: LayoutOperationRef) => controller.isCurrentLayoutOperation(op),
      begin: (source: string, routeKey: string) => controller.beginLayoutOperation(source, routeKey),
      advance: (op: LayoutOperationRef, revision: number) => controller.advanceLayoutOperation(op, revision),
      end: (op: LayoutOperationRef) => controller.endLayoutOperation(op),
      settle: (reason: string, op: LayoutOperationRef) => {
        settleReasons.push(reason)
        settleOpIds.push(op.id)
        maintainer.current?.requestHold(reason, op)
      }
    }
    const local = freshLocal()
    act(() => {
      stepLayoutOperation(
        ports,
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 96, revision: 1, transitioning: true, transitionId: 7 },
        local
      )
    })
    expect(settleReasons).toEqual([COMPOSER_OVERLAY_SETTLE_REASON])

    // Per-frame footprint growth: the tail grows while the scroll is unmoved.
    for (const height of [110, 130, 160]) {
      act(() => {
        surface.setScrollHeight(HEIGHT_BEFORE + (height - 96))
        stepLayoutVisualFrame(
          { isCurrent: ports.isCurrent, settle: ports.settle },
          ROUTE_KEY,
          COMPOSER_OVERLAY_SETTLE_REASON,
          { height, transitioning: true, transitionId: 7 },
          local
        )
      })
      // Still the physical bottom: the keeper pinned the new maxScrollTop.
      expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + (height - 96) - CLIENT_HEIGHT)
    }
    // One logical operation owns the whole episode: semantic + 3 visuals.
    expect(settleReasons).toEqual([
      COMPOSER_OVERLAY_SETTLE_REASON,
      COMPOSER_OVERLAY_SETTLE_REASON,
      COMPOSER_OVERLAY_SETTLE_REASON,
      COMPOSER_OVERLAY_SETTLE_REASON
    ])
    expect(new Set(settleOpIds).size).toBe(1)

    // The semantic close hands off with no duplicate settle; the pin stays.
    act(() => {
      stepLayoutOperation(
        ports,
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 160, revision: 1, transitioning: false, transitionId: 7 },
        local
      )
    })
    expect(settleReasons).toHaveLength(4)
    expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + 64 - CLIENT_HEIGHT)
    act(() => {
      stepLayoutVisualFrame(
        { isCurrent: ports.isCurrent, settle: ports.settle },
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 160, transitioning: false, transitionId: 7 },
        local
      )
    })
    expect(settleReasons).toHaveLength(4)
    expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + 64 - CLIENT_HEIGHT)
    keeper.unmount()
  })

  it('away from bottom the row anchor never moves and intent/route stops stale frames', () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    driveStableMessage(controller, 'm2', -60)
    rects.set('m1', { top: -460, height: 400 })
    rects.set('m2', { top: -60, height: 40 })
    rects.set('m3', { top: -20, height: 400 })
    const surface = buildSurface(0, 2000)
    const maintainer: { current: StableVisualAnchorMaintainer | null } = { current: null }
    const keeper = renderKeeper(controller, surface.ref, maintainer)
    expect(maintainer.current).not.toBeNull()

    let settles = 0
    const ports = {
      isCurrent: (op: LayoutOperationRef) => controller.isCurrentLayoutOperation(op),
      begin: (source: string, routeKey: string) => controller.beginLayoutOperation(source, routeKey),
      advance: (op: LayoutOperationRef, revision: number) => controller.advanceLayoutOperation(op, revision),
      end: (op: LayoutOperationRef) => controller.endLayoutOperation(op),
      settle: (reason: string, op: LayoutOperationRef) => {
        settles += 1
        maintainer.current?.requestHold(reason, op)
      }
    }
    const local = freshLocal()
    const rowOffset = (): number => (rects.get('m2')?.top ?? 0) - surface.container.scrollTop
    act(() => {
      stepLayoutOperation(
        ports,
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 96, revision: 1, transitioning: true, transitionId: 7 },
        local
      )
    })
    expect(settles).toBe(1)
    expect(surface.container.scrollTop).toBe(0)

    // Padding-only growth below the anchor: zero row displacement, no scroll
    // change, no auto-follow.
    for (const height of [110, 130, 160]) {
      act(() => {
        surface.setScrollHeight(2000 + (height - 96))
        stepLayoutVisualFrame(
          { isCurrent: ports.isCurrent, settle: ports.settle },
          ROUTE_KEY,
          COMPOSER_OVERLAY_SETTLE_REASON,
          { height, transitioning: true, transitionId: 7 },
          local
        )
      })
      expect(surface.container.scrollTop).toBe(0)
      expect(rowOffset()).toBe(-60)
    }
    expect(settles).toBe(4)

    // A genuine user intent cancels the episode: later frames settle nothing.
    controller.declareUserIntent()
    act(() => {
      stepLayoutVisualFrame(
        { isCurrent: ports.isCurrent, settle: ports.settle },
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 180, transitioning: true, transitionId: 7 },
        local
      )
    })
    expect(settles).toBe(4)
    expect(surface.container.scrollTop).toBe(0)
    expect(rowOffset()).toBe(-60)
    keeper.unmount()
  })

  it('a route mismatch stops frames without touching the viewport', () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    driveStableMessage(controller, 'm2', -60)
    rects.set('m1', { top: -460, height: 400 })
    rects.set('m2', { top: -60, height: 40 })
    rects.set('m3', { top: -20, height: 400 })
    const surface = buildSurface(0, 2000)
    const maintainer: { current: StableVisualAnchorMaintainer | null } = { current: null }
    const keeper = renderKeeper(controller, surface.ref, maintainer)
    expect(maintainer.current).not.toBeNull()

    let settles = 0
    const ports = {
      isCurrent: (op: LayoutOperationRef) => controller.isCurrentLayoutOperation(op),
      begin: (source: string, routeKey: string) => controller.beginLayoutOperation(source, routeKey),
      advance: (op: LayoutOperationRef, revision: number) => controller.advanceLayoutOperation(op, revision),
      end: (op: LayoutOperationRef) => controller.endLayoutOperation(op),
      settle: (reason: string, op: LayoutOperationRef) => {
        settles += 1
        maintainer.current?.requestHold(reason, op)
      }
    }
    const local = freshLocal()
    act(() => {
      stepLayoutOperation(
        ports,
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 96, revision: 1, transitioning: true, transitionId: 7 },
        local
      )
    })
    expect(settles).toBe(1)
    act(() => {
      stepLayoutVisualFrame(
        { isCurrent: ports.isCurrent, settle: ports.settle },
        'topic-t1::other',
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 120, transitioning: true, transitionId: 7 },
        local
      )
    })
    expect(settles).toBe(1)
    expect(surface.container.scrollTop).toBe(0)
    keeper.unmount()
  })
  it('fractional visual frames pin the continuous bottom and the close settles the residual exactly', () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    driveStableMessage(controller, 'm2', -60)
    rects.set('m1', { top: -460, height: 400 })
    rects.set('m2', { top: -60, height: 40 })
    rects.set('m3', { top: -20, height: 400 })
    const surface = buildSurface(BOTTOM_BEFORE, HEIGHT_BEFORE)
    const maintainer: { current: StableVisualAnchorMaintainer | null } = { current: null }
    const keeper = renderKeeper(controller, surface.ref, maintainer)
    expect(maintainer.current).not.toBeNull()
    expect(suspendKeeperForAppendedTailBottom(controller, TARGET)).toBe(true)
    expect(controller.getAnchorFor(TARGET)).toBeNull()

    const settleReasons: string[] = []
    const settleOpIds: number[] = []
    const ports = {
      isCurrent: (op: LayoutOperationRef) => controller.isCurrentLayoutOperation(op),
      begin: (source: string, routeKey: string) => controller.beginLayoutOperation(source, routeKey),
      advance: (op: LayoutOperationRef, revision: number) => controller.advanceLayoutOperation(op, revision),
      end: (op: LayoutOperationRef) => controller.endLayoutOperation(op),
      settle: (reason: string, op: LayoutOperationRef) => {
        settleReasons.push(reason)
        settleOpIds.push(op.id)
        maintainer.current?.requestHold(reason, op)
      }
    }
    const local = freshLocal()
    act(() => {
      stepLayoutOperation(
        ports,
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 96, revision: 1, transitioning: true, transitionId: 7 },
        local
      )
    })
    expect(settleReasons).toEqual([COMPOSER_OVERLAY_SETTLE_REASON])

    // Fractional live rects flow through unrounded: the keeper pins the
    // continuous bottom each frame, no whole-px steps.
    for (const height of [110.4, 130.6, 159.5]) {
      act(() => {
        surface.setScrollHeight(HEIGHT_BEFORE + (height - 96))
        stepLayoutVisualFrame(
          { isCurrent: ports.isCurrent, settle: ports.settle },
          ROUTE_KEY,
          COMPOSER_OVERLAY_SETTLE_REASON,
          { height, transitioning: true, transitionId: 7 },
          local
        )
      })
      // Continuous bottom pin, exact: scrollTop tracks the fractional max.
      expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + (height - 96) - CLIENT_HEIGHT)
    }
    expect(new Set(settleOpIds).size).toBe(1)

    // The semantic final (161) sits 1.5px above the last visual footprint
    // (159.5): the close settles that residual once under the SAME operation
    // and the keeper pins the exact physical bottom (dist == 0).
    // A repeated close settles nothing and moves nothing.
    act(() => {
      surface.setScrollHeight(HEIGHT_BEFORE + 65)
      stepLayoutOperation(
        ports,
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 161, revision: 1, transitioning: false, transitionId: 7 },
        local
      )
    })
    expect(settleReasons).toHaveLength(5)
    expect(new Set(settleOpIds).size).toBe(1)
    expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + 65 - CLIENT_HEIGHT)
    act(() => {
      stepLayoutOperation(
        ports,
        ROUTE_KEY,
        COMPOSER_OVERLAY_SETTLE_REASON,
        { height: 161, revision: 1, transitioning: false, transitionId: 7 },
        local
      )
    })
    expect(settleReasons).toHaveLength(5)
    expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + 65 - CLIENT_HEIGHT)
    keeper.unmount()
  })
})
