/**
 * Concurrent group-slot viewport binding (integration, home scope):
 * two sources animate the SAME group slot at once while the viewport
 * consumes one geometry and one operation:
 * - both sources transitioning -> the slot summary carries a single
 *   operationId and the shared binding opens exactly one operation;
 *   every visual frame settles under that same op;
 * - one source idle -> the group still transitions, the binding op stays
 *   live, nothing ends;
 * - the last idle -> one terminal settle (visual-to-semantic residual)
 *   under the SAME op, then exactly one end;
 * - route mismatch / user intent -> residual frames from BOTH sources
 *   settle nothing (fail-closed, no resume);
 * - the bottom pin and the non-bottom anchor are both driven by the single
 *   aggregate geometry (vertical sum of the two footprints).
 */
import { act, render } from '@testing-library/react'
import React, { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  LayoutCoordinatorProvider,
  type LayoutEpisodeFrame,
  type LayoutPhase,
  type LayoutSlotSummary,
  useLayoutEpisodeFrame,
  useLayoutParticipant,
  useLayoutSlot,
  usePublishLayoutVisual
} from '../../layout/LayoutCoordinator'
import {
  createLayoutOperationBinding,
  type LayoutOperationBinding,
  type LayoutOperationPorts,
  type LayoutVisualFramePorts
} from '../layoutOperation'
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
const GROUP_REASON = 'layout-concurrent-group'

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

const flushLayout = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
  })
}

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

describe('concurrent group slot through one viewport binding', () => {
  it('two transitioning sources share one operation; staged idles keep it open; the last idle terminal-settles and ends; the bottom pin tracks the aggregate', async () => {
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

    const binding: LayoutOperationBinding = createLayoutOperationBinding(GROUP_REASON)
    const settleOpIds: number[] = []
    const beginOpIds: number[] = []
    const endOpIds: number[] = []
    let settles = 0
    const ports: LayoutOperationPorts = {
      isCurrent: (op: LayoutOperationRef) => controller.isCurrentLayoutOperation(op),
      begin: (source: string, routeKey: string) => {
        const op = controller.beginLayoutOperation(source, routeKey)
        beginOpIds.push(op.id)
        return op
      },
      advance: (op: LayoutOperationRef, revision: number) => controller.advanceLayoutOperation(op, revision),
      end: (op: LayoutOperationRef) => {
        const ended = controller.endLayoutOperation(op)
        if (ended) endOpIds.push(op.id)
        return ended
      },
      settle: (reason: string, op: LayoutOperationRef) => {
        settles += 1
        settleOpIds.push(op.id)
        expect(reason).toBe(GROUP_REASON)
        maintainer.current?.requestHold(reason, op)
      }
    }
    const visualPorts: LayoutVisualFramePorts = { isCurrent: ports.isCurrent, settle: ports.settle }

    const publishes = new Map<string, (size: { width: number; height: number }) => boolean>()
    const box: { current: LayoutSlotSummary | null } = { current: null }
    const frameHeights: number[] = []

    const Source = ({
      id,
      phase,
      width,
      height
    }: {
      id: string
      phase: LayoutPhase
      width: number
      height: number
    }) => {
      useLayoutParticipant({
        id,
        slot: 'group',
        placement: 'vertical',
        phase,
        measure: () => ({ width, height }),
        invalidationKey: `${phase}:${width}x${height}`
      })
      const publish = usePublishLayoutVisual('group', id)
      useEffect(() => {
        publishes.set(id, publish)
      }, [id, publish])
      return null
    }
    const SemanticPump = () => {
      const summary = useLayoutSlot('group')
      box.current = summary
      return null
    }
    const FrameSink = () => {
      useLayoutEpisodeFrame('group', (frame: LayoutEpisodeFrame) => {
        frameHeights.push(frame.size.height)
        binding.stepVisual(visualPorts, ROUTE_KEY, {
          height: frame.size.height,
          transitioning: frame.transitioning,
          transitionId: frame.operationId
        })
      })
      return null
    }
    const pump = (): void => {
      const summary = box.current
      expect(summary).not.toBeNull()
      binding.stepSemantic(ports, ROUTE_KEY, {
        height: summary!.height,
        revision: summary!.revision,
        transitioning: summary!.transitioning,
        transitionId: summary!.operationId
      })
    }

    const ui = (aPhase: LayoutPhase, bPhase: LayoutPhase) => (
      <LayoutCoordinatorProvider>
        <Source id="a" phase={aPhase} width={300} height={100} />
        <Source id="b" phase={bPhase} width={300} height={150} />
        <SemanticPump />
        <FrameSink />
      </LayoutCoordinatorProvider>
    )
    const rendered = render(ui('animating', 'animating'))
    await flushLayout()

    // Both sources transitioning under one semantic identity: exactly one op.
    const firstOpId = box.current!.operationId
    expect(box.current!.transitioning).toBe(true)
    expect(box.current!.height).toBe(250)
    act(() => {
      pump()
    })
    expect(beginOpIds).toHaveLength(1)
    expect(settles).toBe(1)
    expect(settleOpIds).toEqual([beginOpIds[0]])
    expect(binding.local.opTransitionId).toBe(firstOpId)

    // Frames from either source settle under that same op; the keeper pins the
    // new bottom computed from the single aggregate footprint (vertical sum).
    act(() => {
      surface.setScrollHeight(HEIGHT_BEFORE + 10)
      expect(publishes.get('a')!({ width: 300, height: 110 })).toBe(true)
    })
    expect(frameHeights.at(-1)).toBe(260)
    expect(settles).toBe(2)
    expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + 10 - CLIENT_HEIGHT)
    act(() => {
      surface.setScrollHeight(HEIGHT_BEFORE + 30)
      expect(publishes.get('b')!({ width: 300, height: 170 })).toBe(true)
    })
    expect(frameHeights.at(-1)).toBe(280)
    expect(settles).toBe(3)
    expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + 30 - CLIENT_HEIGHT)
    expect(new Set(settleOpIds).size).toBe(1)
    expect(box.current!.operationId).toBe(firstOpId)

    // One source idle: the phase flip re-registers a, so its visual drops
    // (280 -> 170) and the re-register falls back to its semantic measure —
    // never the stale frame (170 -> 270). Both converge under the SAME op;
    // the group still transitions, the op stays live, nothing ends.
    rendered.rerender(ui('idle', 'animating'))
    await flushLayout()
    expect(frameHeights.slice(-2)).toEqual([170, 270])
    expect(settles).toBe(5)
    expect(new Set(settleOpIds).size).toBe(1)
    expect(box.current!.transitioning).toBe(true)
    expect(box.current!.operationId).toBe(firstOpId)
    act(() => {
      pump()
    })
    expect(settles).toBe(5)
    expect(endOpIds).toHaveLength(0)
    expect(binding.local.op).not.toBeNull()

    // The survivor keeps animating under the same op (a's semantic 100 +
    // b's live 180 = 280); the pin keeps tracking the aggregate.
    act(() => {
      surface.setScrollHeight(HEIGHT_BEFORE + 30)
      expect(publishes.get('b')!({ width: 300, height: 180 })).toBe(true)
    })
    expect(frameHeights.at(-1)).toBe(280)
    expect(settles).toBe(6)
    expect(new Set(settleOpIds).size).toBe(1)
    expect(surface.container.scrollTop).toBe(HEIGHT_BEFORE + 30 - CLIENT_HEIGHT)

    // The last idle converges the aggregate to the semantic final under the
    // SAME op (280 -> 100 on b's unregister, 100 -> 250 on the semantic
    // fallback re-register — no stale frame reuse), then the pump ends the
    // episode exactly once with no duplicate settle: one begin, one end,
    // one op id. The converged close itself moves nothing.
    rendered.rerender(ui('idle', 'idle'))
    await flushLayout()
    expect(frameHeights.slice(-2)).toEqual([100, 250])
    expect(settles).toBe(8)
    expect(new Set(settleOpIds).size).toBe(1)
    expect(box.current!.transitioning).toBe(false)
    expect(box.current!.operationId).toBe(firstOpId)
    const pinnedTop = surface.container.scrollTop
    act(() => {
      surface.setScrollHeight(HEIGHT_BEFORE)
      pump()
    })
    expect(settles).toBe(8)
    expect(new Set(settleOpIds).size).toBe(1)
    expect(endOpIds).toEqual(beginOpIds)
    expect(binding.local.op).toBeNull()
    expect(surface.container.scrollTop).toBe(pinnedTop)
    keeper.unmount()
    rendered.unmount()
  })

  it('away from bottom the anchor never moves and route/user cancels fail-close residual frames from both sources', async () => {
    const controller = new RouteViewportController({ topicId: 't1', route: null })
    driveStableMessage(controller, 'm2', -60)
    rects.set('m1', { top: -460, height: 400 })
    rects.set('m2', { top: -60, height: 40 })
    rects.set('m3', { top: -20, height: 400 })
    const surface = buildSurface(0, 2000)
    const maintainer: { current: StableVisualAnchorMaintainer | null } = { current: null }
    const keeper = renderKeeper(controller, surface.ref, maintainer)
    expect(maintainer.current).not.toBeNull()

    const binding: LayoutOperationBinding = createLayoutOperationBinding(GROUP_REASON)
    let settles = 0
    const ports: LayoutOperationPorts = {
      isCurrent: (op: LayoutOperationRef) => controller.isCurrentLayoutOperation(op),
      begin: (source: string, routeKey: string) => controller.beginLayoutOperation(source, routeKey),
      advance: (op: LayoutOperationRef, revision: number) => controller.advanceLayoutOperation(op, revision),
      end: (op: LayoutOperationRef) => controller.endLayoutOperation(op),
      settle: (reason: string, op: LayoutOperationRef) => {
        settles += 1
        maintainer.current?.requestHold(reason, op)
      }
    }
    const visualPorts: LayoutVisualFramePorts = { isCurrent: ports.isCurrent, settle: ports.settle }

    const publishes = new Map<string, (size: { width: number; height: number }) => boolean>()
    const box: { current: LayoutSlotSummary | null } = { current: null }
    const Source = ({ id, width, height }: { id: string; width: number; height: number }) => {
      useLayoutParticipant({
        id,
        slot: 'group',
        placement: 'vertical',
        phase: 'animating',
        measure: () => ({ width, height }),
        invalidationKey: `${width}x${height}`
      })
      const publish = usePublishLayoutVisual('group', id)
      useEffect(() => {
        publishes.set(id, publish)
      }, [id, publish])
      return null
    }
    const SemanticPump = () => {
      const summary = useLayoutSlot('group')
      box.current = summary
      return null
    }
    const FrameSink = () => {
      useLayoutEpisodeFrame('group', (frame: LayoutEpisodeFrame) => {
        binding.stepVisual(visualPorts, ROUTE_KEY, {
          height: frame.size.height,
          transitioning: frame.transitioning,
          transitionId: frame.operationId
        })
      })
      return null
    }

    render(
      <LayoutCoordinatorProvider>
        <Source id="a" width={300} height={100} />
        <Source id="b" width={300} height={150} />
        <SemanticPump />
        <FrameSink />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    const opId = box.current!.operationId
    act(() => {
      binding.stepSemantic(ports, ROUTE_KEY, {
        height: box.current!.height,
        revision: box.current!.revision,
        transitioning: box.current!.transitioning,
        transitionId: opId
      })
    })
    expect(settles).toBe(1)
    const rowOffset = (): number => (rects.get('m2')?.top ?? 0) - surface.container.scrollTop

    // Padding-only growth below the anchor from both sources: zero row
    // displacement, no scroll change, no auto-follow — one shared op.
    act(() => {
      surface.setScrollHeight(2010)
      publishes.get('a')!({ width: 300, height: 110 })
    })
    act(() => {
      surface.setScrollHeight(2030)
      publishes.get('b')!({ width: 300, height: 170 })
    })
    expect(settles).toBe(3)
    expect(surface.container.scrollTop).toBe(0)
    expect(rowOffset()).toBe(-60)

    // A route-mismatched frame settles nothing and retires the episode.
    act(() => {
      binding.stepVisual(visualPorts, 'topic-t1::other', { height: 999, transitioning: true, transitionId: opId })
    })
    expect(settles).toBe(3)

    // Residual frames from BOTH sources after the route cancel settle
    // nothing; a semantic re-pump never resumes the retired episode.
    act(() => {
      publishes.get('a')!({ width: 300, height: 120 })
      publishes.get('b')!({ width: 300, height: 190 })
      binding.stepSemantic(ports, ROUTE_KEY, {
        height: box.current!.height,
        revision: box.current!.revision,
        transitioning: box.current!.transitioning,
        transitionId: box.current!.operationId
      })
    })
    expect(settles).toBe(3)
    expect(surface.container.scrollTop).toBe(0)
    expect(rowOffset()).toBe(-60)

    // A genuine user intent cancels too: later frames from both sources
    // settle nothing and move nothing.
    controller.declareUserIntent()
    act(() => {
      publishes.get('a')!({ width: 300, height: 130 })
      publishes.get('b')!({ width: 300, height: 200 })
    })
    expect(settles).toBe(3)
    expect(surface.container.scrollTop).toBe(0)
    expect(rowOffset()).toBe(-60)
    keeper.unmount()
  })
})
