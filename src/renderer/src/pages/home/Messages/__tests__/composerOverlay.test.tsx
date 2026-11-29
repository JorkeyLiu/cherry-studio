import { act, render } from '@testing-library/react'
import React, { useEffect } from 'react'
import { describe, expect, it } from 'vitest'

import { COMPOSER_CAPSULE_HEIGHT_PX } from '../../Inputbar/components/composerIslandGeometry'
import { LayoutCoordinatorProvider, useLayoutParticipant, useLayoutSlot } from '../../layout/LayoutCoordinator'
import { COMPOSER_FLOATING_CONTROL_BAND_PX } from '../composerFloatingBand'
import {
  COMPOSER_OVERLAY_HEIGHT_VAR,
  COMPOSER_RESERVATION_HEIGHT_PX,
  COMPOSER_RESERVATION_TAIL_INSET_PX,
  COMPOSER_TAIL_INSET_VAR,
  readComposerTailInsetPx,
  resolveComposerReservationTailInset,
  resolveComposerTailInset,
  toComposerReservationGeometry
} from '../composerOverlayGeometry'
import { distanceFromBottom, maxScrollTop, readScrollMetrics } from '../flowScrollGeometry'
import { stepLayoutOperation } from '../layoutOperation'
import { resolveUnobscuredReadingBand, SEARCH_MATCH_READING_PADDING_PX } from '../messageNavigation'
import type { LayoutOperationRef } from '../routeViewportController'

describe('composerOverlayGeometry tail inset (pure)', () => {
  it('adds the measured composer height to the existing control band', () => {
    expect(resolveComposerTailInset(120)).toBe(120 + COMPOSER_FLOATING_CONTROL_BAND_PX)
    expect(resolveComposerTailInset(40)).toBe(40 + COMPOSER_FLOATING_CONTROL_BAND_PX)
  })

  it('falls back to the band alone before the first measure (never zero, never double-counted)', () => {
    expect(resolveComposerTailInset(0)).toBe(COMPOSER_FLOATING_CONTROL_BAND_PX)
    expect(resolveComposerTailInset(-5)).toBe(COMPOSER_FLOATING_CONTROL_BAND_PX)
    expect(resolveComposerTailInset(Number.NaN)).toBe(COMPOSER_FLOATING_CONTROL_BAND_PX)
    expect(resolveComposerTailInset(undefined)).toBe(COMPOSER_FLOATING_CONTROL_BAND_PX)
    expect(resolveComposerTailInset('120' as unknown as number)).toBe(COMPOSER_FLOATING_CONTROL_BAND_PX)
  })

  it('publishes the vars the scroll tail reads (single-source names)', () => {
    expect(COMPOSER_OVERLAY_HEIGHT_VAR).toBe('--composer-overlay-height')
    expect(COMPOSER_TAIL_INSET_VAR).toBe('--composer-tail-inset')
  })

  it('reads the published tail inset off an element inheriting the canvas vars', () => {
    const el = document.createElement('div')
    el.style.setProperty(COMPOSER_TAIL_INSET_VAR, '152px')
    document.body.appendChild(el)
    expect(readComposerTailInsetPx(el)).toBe(152)
    el.remove()
  })

  it('readComposerTailInsetPx fails closed to 0 (unset var, garbage, missing element)', () => {
    expect(readComposerTailInsetPx(document.createElement('div'))).toBe(0)
    expect(readComposerTailInsetPx(null)).toBe(0)
    expect(readComposerTailInsetPx(undefined)).toBe(0)
    const garbage = document.createElement('div')
    garbage.style.setProperty(COMPOSER_TAIL_INSET_VAR, 'not-a-length')
    document.body.appendChild(garbage)
    expect(readComposerTailInsetPx(garbage)).toBe(0)
    garbage.remove()
  })
})

describe('composer slot via LayoutCoordinator (provider + participant integration)', () => {
  const flushLayout = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
  }

  const Island = ({ targetHeight }: { targetHeight: number }) => {
    const ref = React.useRef<HTMLDivElement | null>(null)
    // The island publishes its semantic target height; Motion's per-frame
    // inline styles never reach React, so only these targets publish.
    // Like production InputbarCore, a semantic key (the target height)
    // re-registers the participant — no ResizeObserver state hook, no
    // per-render invalidate.
    useLayoutParticipant({
      id: 'composer-island',
      slot: 'composer',
      placement: 'vertical',
      phase: 'idle',
      measure: () => (ref.current ? { width: 200, height: targetHeight } : null),
      invalidationKey: targetHeight
    })
    return <div ref={ref} data-testid="composer-island" />
  }

  const renderIsland = (targetHeight: number) => {
    const seenHeights: number[] = []
    const SlotSpy = () => {
      const slot = useLayoutSlot('composer')
      useEffect(() => {
        seenHeights.push(slot.height)
      }, [slot])
      return null
    }
    const ui = (height: number) => (
      <LayoutCoordinatorProvider>
        <Island targetHeight={height} />
        <SlotSpy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui(targetHeight))
    const lastHeight = (): number => seenHeights[seenHeights.length - 1]
    return { seenHeights, rerender, ui, lastHeight }
  }

  it('publishes the participant target height as the composer slot', async () => {
    const { lastHeight } = renderIsland(120)
    await flushLayout()
    // The pre-measure empty slot plus the first published target.
    expect(lastHeight()).toBe(120)
  })

  it('follows island target growth without a ResizeObserver state hook', async () => {
    const { lastHeight, rerender, ui } = renderIsland(120)
    await flushLayout()
    expect(lastHeight()).toBe(120)
    rerender(ui(200))
    await flushLayout()
    expect(lastHeight()).toBe(200)
  })

  it('ignores same-height reports (no state churn)', async () => {
    const { seenHeights, rerender, ui } = renderIsland(120)
    await flushLayout()
    const calls = seenHeights.length
    rerender(ui(120))
    await flushLayout()
    expect(seenHeights.length).toBe(calls)
    expect(seenHeights[seenHeights.length - 1]).toBe(120)
  })
})

describe('composer overlay tail geometry (last message clears the float)', () => {
  const tailInsetFor = (measuredComposerHeight: number): number => resolveComposerTailInset(measuredComposerHeight)

  it('at the real bottom the last row sits exactly one tail inset above the viewport edge', () => {
    const tail = tailInsetFor(120)
    const contentHeight = 848
    // scrollHeight carries the padded tail (content + inset), like the
    // ScrollContainer bottom padding does.
    const metrics = readScrollMetrics({ scrollTop: 0, scrollHeight: contentHeight + tail, clientHeight: 400 })
    const bottom = maxScrollTop(metrics)
    const atBottom = readScrollMetrics({ scrollTop: bottom, scrollHeight: contentHeight + tail, clientHeight: 400 })
    expect(distanceFromBottom(atBottom)).toBe(0)
    // Viewport bottom edge in content coordinates minus the last content row
    // bottom leaves exactly the reserved inset: the float covers nothing.
    const viewportBottom = atBottom.scrollTop + atBottom.clientHeight
    expect(viewportBottom - contentHeight).toBe(tail)
  })

  it('a short composer still reserves band plus box (never just the band)', () => {
    const tail = tailInsetFor(40)
    expect(tail).toBe(40 + COMPOSER_FLOATING_CONTROL_BAND_PX)
    expect(tail).toBeGreaterThan(COMPOSER_FLOATING_CONTROL_BAND_PX)
    const contentHeight = 500
    const metrics = readScrollMetrics({
      scrollTop: contentHeight + tail - 300,
      scrollHeight: contentHeight + tail,
      clientHeight: 300
    })
    expect(distanceFromBottom(metrics)).toBe(0)
    expect(metrics.scrollTop + metrics.clientHeight - contentHeight).toBe(tail)
  })

  it('pre-measure the band alone keeps the control trigger strip inside the scrollport', () => {
    const tail = tailInsetFor(0)
    expect(tail).toBe(COMPOSER_FLOATING_CONTROL_BAND_PX)
    const contentHeight = 900
    const metrics = readScrollMetrics({
      scrollTop: contentHeight + tail - 400,
      scrollHeight: contentHeight + tail,
      clientHeight: 400
    })
    expect(distanceFromBottom(metrics)).toBe(0)
  })
})

describe('unobscured reading band with the composer overlay inset', () => {
  it('defaults to the legacy band (no overlay info changes nothing)', () => {
    const band = resolveUnobscuredReadingBand({ containerTop: 0, containerHeight: 800, obscurer: null })
    expect(band).toEqual({ top: SEARCH_MATCH_READING_PADDING_PX, height: 800 - SEARCH_MATCH_READING_PADDING_PX * 2 })
  })

  it('subtracts the tail inset from the visible height only', () => {
    const tail = resolveComposerTailInset(120)
    const band = resolveUnobscuredReadingBand({
      containerTop: 0,
      containerHeight: 800,
      obscurer: null,
      bottomInsetPx: tail
    })
    expect(band).toEqual({
      top: SEARCH_MATCH_READING_PADDING_PX,
      height: 800 - tail - SEARCH_MATCH_READING_PADDING_PX * 2
    })
    expect(band!.height).toBeGreaterThan(0)
  })

  it('fails closed when the overlay covers the whole band', () => {
    expect(
      resolveUnobscuredReadingBand({ containerTop: 0, containerHeight: 100, obscurer: null, bottomInsetPx: 100 })
    ).toBeNull()
    expect(
      resolveUnobscuredReadingBand({ containerTop: 0, containerHeight: 800, obscurer: null, bottomInsetPx: 900 })
    ).toBeNull()
  })
})

describe('composer fixed reservation (expanded always floats)', () => {
  it('equals the collapsed capsule projection: 30 + 32 = 62px', () => {
    expect(COMPOSER_RESERVATION_HEIGHT_PX).toBe(COMPOSER_CAPSULE_HEIGHT_PX)
    expect(COMPOSER_RESERVATION_HEIGHT_PX).toBe(30)
    expect(COMPOSER_FLOATING_CONTROL_BAND_PX).toBe(32)
    expect(COMPOSER_RESERVATION_TAIL_INSET_PX).toBe(62)
    expect(resolveComposerReservationTailInset()).toBe(62)
  })

  it('projects any semantic height (118 expanded, 30 collapsed) onto the fixed geometry', () => {
    for (const semantic of [
      { height: 118, revision: 5, transitioning: false, transitionId: 7 },
      { height: 112.78, revision: 6, transitioning: true, transitionId: 8 },
      { height: 30, revision: 1, transitioning: false, transitionId: 0 },
      { height: 30, revision: 2, transitioning: true, transitionId: 9 }
    ]) {
      expect(toComposerReservationGeometry(semantic)).toEqual({
        height: 30,
        revision: 0,
        transitioning: false,
        transitionId: 0
      })
    }
  })

  it('the projected reservation never opens a layout operation: expanded<->collapsed flips settle nothing', () => {
    let begins = 0
    let settles = 0
    const ports = {
      isCurrent: () => true,
      begin: (_source: string, routeKey: string): LayoutOperationRef => {
        begins += 1
        return { id: begins, source: 'composer-overlay', revision: 0, routeKey }
      },
      advance: () => true,
      end: () => true,
      settle: () => {
        settles += 1
      }
    }
    const local = { op: null, opTransitionId: 0, lastSettledRevision: 0 }
    // Initial expanded, mid-animation frame, settled expanded, collapsed
    // close (the old 118-vs-30 flip), bottom or away: the reservation input
    // is constant revision-0, so every step is a mount-time no-op.
    for (const semantic of [
      { height: 118, revision: 5, transitioning: false, transitionId: 0 },
      { height: 112.78, revision: 6, transitioning: true, transitionId: 8 },
      { height: 118, revision: 5, transitioning: false, transitionId: 8 },
      { height: 30, revision: 9, transitioning: false, transitionId: 0 }
    ]) {
      stepLayoutOperation(ports, 'topic-t1::main', 'composer-overlay', toComposerReservationGeometry(semantic), local)
    }
    expect(begins).toBe(0)
    expect(settles).toBe(0)
    expect(local.op).toBeNull()
  })

  it('the fixed 62px tail keeps the last row clear at the physical bottom', () => {
    const tail = resolveComposerReservationTailInset()
    const contentHeight = 848
    const metrics = readScrollMetrics({ scrollTop: 0, scrollHeight: contentHeight + tail, clientHeight: 400 })
    const bottom = maxScrollTop(metrics)
    const atBottom = readScrollMetrics({ scrollTop: bottom, scrollHeight: contentHeight + tail, clientHeight: 400 })
    expect(distanceFromBottom(atBottom)).toBe(0)
    expect(atBottom.scrollTop + atBottom.clientHeight - contentHeight).toBe(62)
  })
})
