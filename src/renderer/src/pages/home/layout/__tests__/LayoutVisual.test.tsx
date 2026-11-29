/**
 * LayoutCoordinator visual-channel tests (home scope, generic capability):
 * - per-frame `publishVisual` never re-renders React slot/snapshot consumers
 *   and never advances semantic revision/operationId;
 * - visual subscribers receive every aggregate change in order; late
 *   subscribers converge immediately on the current aggregate;
 * - invalid (NaN/negative) publishes are dropped; same-value publishes dedup;
 * - visual publishes are slot-isolated;
 * - the channel is reusable opt-in: the Chat canvas consumes composer frames
 *   via the episode-frame protocol (visual tail inset while transitioning,
 *   semantic reservation otherwise); a non-subscriber stays untouched.
 */
import { act, render } from '@testing-library/react'
import React, { useEffect } from 'react'
import { describe, expect, it } from 'vitest'

import {
  LayoutCoordinatorProvider,
  type LayoutSize,
  type LayoutSlotSummary,
  type LayoutSnapshot,
  useLayoutParticipant,
  useLayoutSlot,
  useLayoutSnapshot,
  useLayoutVisual,
  usePublishLayoutVisual
} from '../LayoutCoordinator'

const flushLayout = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
  })
}

const SemanticProbe = ({ id, slot, size }: { id: string; slot: string; size: LayoutSize }) => {
  useLayoutParticipant({
    id,
    slot,
    placement: 'vertical',
    phase: 'idle',
    measure: () => size,
    invalidationKey: `${size.width}x${size.height}`
  })
  return null
}

/** Registered participant with no measurable box: no semantic fallback. */
const NullProbe = ({ id, slot }: { id: string; slot: string }) => {
  useLayoutParticipant({
    id,
    slot,
    placement: 'vertical',
    phase: 'idle',
    measure: () => null,
    invalidationKey: 'null'
  })
  return null
}

describe('LayoutCoordinator visual channel', () => {
  it('visual frames never re-render slot/snapshot consumers nor advance semantic meta', async () => {
    let composerBodyRenders = 0
    let globalBodyRenders = 0
    const composerSeen: LayoutSlotSummary[] = []
    const globalSeen: LayoutSnapshot[] = []
    let publish: ((size: LayoutSize) => boolean) | null = null
    const visualFrames: LayoutSize[] = []

    const ComposerConsumer = React.memo(() => {
      composerBodyRenders += 1
      const slot = useLayoutSlot('composer')
      useEffect(() => {
        composerSeen.push(slot)
      }, [slot])
      return null
    })
    const GlobalConsumer = React.memo(() => {
      globalBodyRenders += 1
      const snapshot = useLayoutSnapshot()
      useEffect(() => {
        globalSeen.push(snapshot)
      }, [snapshot])
      return null
    })
    const Publisher = () => {
      const publishVisual = usePublishLayoutVisual('composer', 'composer-island')
      useEffect(() => {
        publish = publishVisual
      }, [publishVisual])
      return null
    }
    const VisualTap = () => {
      useLayoutVisual('composer', (size) => {
        visualFrames.push(size)
      })
      return null
    }
    render(
      <LayoutCoordinatorProvider>
        <SemanticProbe id="composer-island" slot="composer" size={{ width: 200, height: 60 }} />
        <ComposerConsumer />
        <GlobalConsumer />
        <Publisher />
        <VisualTap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(publish).not.toBeNull()
    const composerRendersBefore = composerBodyRenders
    const globalRendersBefore = globalBodyRenders
    const composerSeenBefore = composerSeen.length
    const globalSeenBefore = globalSeen.length
    const semanticBefore = composerSeen[composerSeen.length - 1]
    const snapshotBefore = globalSeen[globalSeen.length - 1]

    act(() => {
      for (let frame = 1; frame <= 30; frame += 1) {
        expect(publish!({ width: 200, height: 60 + frame })).toBe(true)
      }
    })

    // No React render on either consumer despite 30 frames.
    expect(composerBodyRenders).toBe(composerRendersBefore)
    expect(globalBodyRenders).toBe(globalRendersBefore)
    expect(composerSeen).toHaveLength(composerSeenBefore)
    expect(globalSeen).toHaveLength(globalSeenBefore)
    // Semantic meta untouched: same slot reference, same counters.
    const semanticAfter = composerSeen[composerSeen.length - 1]
    expect(semanticAfter).toBe(semanticBefore)
    expect(semanticAfter.revision).toBe(semanticBefore.revision)
    expect(semanticAfter.operationId).toBe(semanticBefore.operationId)
    expect(globalSeen[globalSeen.length - 1]).toBe(snapshotBefore)
    // Subscribing converged immediately on the semantic-fallback aggregate;
    // every changed frame after that reached the subscriber in order.
    expect(visualFrames).toHaveLength(31)
    expect(visualFrames[0]).toEqual({ width: 200, height: 60 })
    expect(visualFrames[1]).toEqual({ width: 200, height: 61 })
    expect(visualFrames[30]).toEqual({ width: 200, height: 90 })
  })

  it('drops invalid publishes and dedups same-value publishes', async () => {
    let publish: ((size: LayoutSize) => boolean) | null = null
    let notifications = 0
    const Publisher = () => {
      const publishVisual = usePublishLayoutVisual('composer', 'drop-probe')
      useEffect(() => {
        publish = publishVisual
      }, [publishVisual])
      return null
    }
    const VisualTap = () => {
      useLayoutVisual('composer', () => {
        notifications += 1
      })
      return null
    }
    render(
      <LayoutCoordinatorProvider>
        <NullProbe id="drop-probe" slot="composer" />
        <Publisher />
        <VisualTap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(publish).not.toBeNull()
    let first: boolean = false
    let second: boolean = false
    let nanHeight: boolean = false
    let negative: boolean = false
    act(() => {
      first = publish!({ width: 200, height: 60 })
      second = publish!({ width: 200, height: 60 })
      nanHeight = publish!({ width: 200, height: NaN })
      negative = publish!({ width: 200, height: -1 })
    })
    expect(first).toBe(true)
    expect(second).toBe(false)
    expect(nanHeight).toBe(false)
    expect(negative).toBe(false)
    expect(notifications).toBe(1)
  })

  it('visual publishes are slot-isolated and late subscribers converge immediately', async () => {
    let publishComposer: ((size: LayoutSize) => boolean) | null = null
    let publishBanner: ((size: LayoutSize) => boolean) | null = null
    const composerFrames: LayoutSize[] = []
    const Publisher = ({
      slot,
      participantId,
      capture
    }: {
      slot: string
      participantId: string
      capture: (fn: (size: LayoutSize) => boolean) => void
    }) => {
      const publishVisual = usePublishLayoutVisual(slot, participantId)
      useEffect(() => {
        capture(publishVisual)
      }, [publishVisual, capture])
      return null
    }
    const ComposerTap = () => {
      useLayoutVisual('composer', (size) => {
        composerFrames.push(size)
      })
      return null
    }
    const { rerender } = render(
      <LayoutCoordinatorProvider>
        <NullProbe id="composer-pub" slot="composer" />
        <NullProbe id="banner-pub" slot="banner" />
        <Publisher
          slot="composer"
          participantId="composer-pub"
          capture={(fn) => {
            publishComposer = fn
          }}
        />
        <Publisher
          slot="banner"
          participantId="banner-pub"
          capture={(fn) => {
            publishBanner = fn
          }}
        />
        <ComposerTap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    act(() => {
      publishBanner!({ width: 320, height: 24 })
      publishBanner!({ width: 320, height: 40 })
    })
    expect(composerFrames).toHaveLength(0)
    act(() => {
      publishComposer!({ width: 200, height: 61 })
    })
    expect(composerFrames).toHaveLength(1)

    const lateFrames: LayoutSize[] = []
    const LateTap = () => {
      useLayoutVisual('composer', (size) => {
        lateFrames.push(size)
      })
      return null
    }
    // Late subscriber on the SAME store immediately receives the current
    // value on subscribe (no waiting for the next frame).
    rerender(
      <LayoutCoordinatorProvider>
        <NullProbe id="composer-pub" slot="composer" />
        <NullProbe id="banner-pub" slot="banner" />
        <Publisher
          slot="composer"
          participantId="composer-pub"
          capture={(fn) => {
            publishComposer = fn
          }}
        />
        <Publisher
          slot="banner"
          participantId="banner-pub"
          capture={(fn) => {
            publishBanner = fn
          }}
        />
        <ComposerTap />
        <LateTap />
      </LayoutCoordinatorProvider>
    )
    expect(lateFrames).toEqual([{ width: 200, height: 61 }])
  })

  it('opt-in follower drives DOM from frames while the non-follower stays untouched', async () => {
    // The Chat canvas consumes composer frames via the episode-frame protocol
    // (visual tail inset while transitioning, semantic otherwise); here the
    // analog non-subscriber never subscribes, so identical frames must leave
    // its vars alone; an opt-in follower applies them.
    let publish: ((size: LayoutSize) => boolean) | null = null
    const CANVAS_HEIGHT = '31px'
    const Publisher = () => {
      const publishVisual = usePublishLayoutVisual('composer', 'composer-island')
      useEffect(() => {
        publish = publishVisual
      }, [publishVisual])
      return null
    }
    const Follower = ({ target }: { target: { current: HTMLDivElement | null } }) => {
      useLayoutVisual(
        'composer',
        React.useCallback(
          (size: LayoutSize) => {
            target.current?.style.setProperty('--follow-h', `${size.height}px`)
          },
          [target]
        )
      )
      return null
    }
    const followerHost = document.createElement('div')
    const followerTarget = { current: followerHost as HTMLDivElement | null }
    const { container } = render(
      <LayoutCoordinatorProvider>
        <SemanticProbe id="composer-island" slot="composer" size={{ width: 200, height: 60 }} />
        <Publisher />
        <Follower target={followerTarget} />
      </LayoutCoordinatorProvider>
    )
    // A surface that never subscribes: identical frames must leave its vars alone.
    const canvas = document.createElement('div')
    canvas.style.setProperty('--follow-h', CANVAS_HEIGHT)
    container.appendChild(canvas)
    await flushLayout()
    act(() => {
      for (let frame = 1; frame <= 10; frame += 1) {
        publish!({ width: 200, height: 60 + frame })
      }
    })
    // Non-follower untouched by all 10 frames.
    expect(canvas.style.getPropertyValue('--follow-h')).toBe(CANVAS_HEIGHT)
    // Opt-in follower applied the latest frame.
    expect(followerHost.style.getPropertyValue('--follow-h')).toBe('70px')
  })
})
