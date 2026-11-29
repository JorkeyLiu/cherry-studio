/**
 * LayoutCoordinator episode-frame tests (home scope, generic capability):
 * - every visual tick of one episode carries the SAME semantic episode
 *   identity (transitioning/operationId/revision) without opening a new
 *   operation or re-rendering React consumers;
 * - frames are slot-isolated;
 * - unmount stops delivery; late subscribers converge on subscribe.
 */
import { act, render } from '@testing-library/react'
import React, { useEffect } from 'react'
import { describe, expect, it } from 'vitest'

import {
  LayoutCoordinatorProvider,
  type LayoutEpisodeFrame,
  type LayoutSize,
  useLayoutEpisodeFrame,
  useLayoutParticipant,
  useLayoutSlot,
  usePublishLayoutVisual
} from '../LayoutCoordinator'

const flushLayout = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
  })
}

const SemanticParticipant = ({
  id,
  slot,
  phase,
  size
}: {
  id: string
  slot: string
  phase: 'idle' | 'animating'
  size: LayoutSize
}) => {
  useLayoutParticipant({
    id,
    slot,
    placement: 'vertical',
    phase,
    measure: () => size,
    invalidationKey: `${size.width}x${size.height}x${phase}`
  })
  return null
}

describe('useLayoutEpisodeFrame', () => {
  it('carries the same episode identity across ticks without re-rendering slot consumers', async () => {
    let composerBodyRenders = 0
    let publish: ((size: LayoutSize) => boolean) | null = null
    const frames: LayoutEpisodeFrame[] = []

    const SlotConsumer = React.memo(() => {
      composerBodyRenders += 1
      useLayoutSlot('composer')
      return null
    })
    const Publisher = () => {
      const publishVisual = usePublishLayoutVisual('composer')
      useEffect(() => {
        publish = publishVisual
      }, [publishVisual])
      return null
    }
    const Tap = () => {
      useLayoutEpisodeFrame('composer', (frame) => {
        frames.push(frame)
      })
      return null
    }
    render(
      <LayoutCoordinatorProvider>
        <SemanticParticipant id="composer-island" slot="composer" phase="animating" size={{ width: 200, height: 60 }} />
        <SlotConsumer />
        <Publisher />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(publish).not.toBeNull()
    const rendersBefore = composerBodyRenders

    act(() => {
      for (let frame = 1; frame <= 10; frame += 1) {
        publish!({ width: 200, height: 60 + frame })
      }
    })

    // All 10 ticks arrived with one shared episode identity — the animating
    // slot's operation, not a new operation per frame.
    expect(frames).toHaveLength(10)
    const [first] = frames
    expect(first.transitioning).toBe(true)
    expect(first.revision).toBeGreaterThan(0)
    expect(first.operationId).toBeGreaterThan(0)
    for (const frame of frames) {
      expect(frame.transitioning).toBe(first.transitioning)
      expect(frame.operationId).toBe(first.operationId)
      expect(frame.revision).toBe(first.revision)
    }
    expect(frames[9].size).toEqual({ width: 200, height: 70 })
    // No React render on the slot consumer despite 10 frames.
    expect(composerBodyRenders).toBe(rendersBefore)
  })

  it('frames are slot-isolated', async () => {
    let publishComposer: ((size: LayoutSize) => boolean) | null = null
    let publishBanner: ((size: LayoutSize) => boolean) | null = null
    const composerFrames: LayoutEpisodeFrame[] = []

    const Publisher = ({ slot, capture }: { slot: string; capture: (fn: (size: LayoutSize) => boolean) => void }) => {
      const publishVisual = usePublishLayoutVisual(slot)
      useEffect(() => {
        capture(publishVisual)
      }, [publishVisual, capture])
      return null
    }
    const Tap = () => {
      useLayoutEpisodeFrame('composer', (frame) => {
        composerFrames.push(frame)
      })
      return null
    }
    render(
      <LayoutCoordinatorProvider>
        <Publisher
          slot="composer"
          capture={(fn) => {
            publishComposer = fn
          }}
        />
        <Publisher
          slot="banner"
          capture={(fn) => {
            publishBanner = fn
          }}
        />
        <Tap />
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
    expect(composerFrames[0].size).toEqual({ width: 200, height: 61 })
  })

  it('unmount stops delivery', async () => {
    let publish: ((size: LayoutSize) => boolean) | null = null
    const frames: LayoutEpisodeFrame[] = []

    const Publisher = () => {
      const publishVisual = usePublishLayoutVisual('composer')
      useEffect(() => {
        publish = publishVisual
      }, [publishVisual])
      return null
    }
    const Tap = () => {
      useLayoutEpisodeFrame('composer', (frame) => {
        frames.push(frame)
      })
      return null
    }
    const { rerender } = render(
      <LayoutCoordinatorProvider>
        <Publisher />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    act(() => {
      publish!({ width: 200, height: 61 })
    })
    expect(frames).toHaveLength(1)
    rerender(
      <LayoutCoordinatorProvider>
        <Publisher />
      </LayoutCoordinatorProvider>
    )
    act(() => {
      publish!({ width: 200, height: 62 })
      publish!({ width: 200, height: 63 })
    })
    expect(frames).toHaveLength(1)
  })

  it('a late subscriber converges on the current footprint with live identity', async () => {
    let publish: ((size: LayoutSize) => boolean) | null = null
    const lateFrames: LayoutEpisodeFrame[] = []

    const Publisher = () => {
      const publishVisual = usePublishLayoutVisual('composer')
      useEffect(() => {
        publish = publishVisual
      }, [publishVisual])
      return null
    }
    const LateTap = () => {
      useLayoutEpisodeFrame('composer', (frame) => {
        lateFrames.push(frame)
      })
      return null
    }
    const { rerender } = render(
      <LayoutCoordinatorProvider>
        <SemanticParticipant id="composer-island" slot="composer" phase="animating" size={{ width: 200, height: 60 }} />
        <Publisher />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    act(() => {
      publish!({ width: 200, height: 77 })
    })
    rerender(
      <LayoutCoordinatorProvider>
        <SemanticParticipant id="composer-island" slot="composer" phase="animating" size={{ width: 200, height: 60 }} />
        <Publisher />
        <LateTap />
      </LayoutCoordinatorProvider>
    )
    // Late mount converged immediately — no waiting for the next frame — with
    // the slot's live episode identity attached.
    expect(lateFrames).toHaveLength(1)
    expect(lateFrames[0].size).toEqual({ width: 200, height: 77 })
    expect(lateFrames[0].transitioning).toBe(true)
    expect(lateFrames[0].operationId).toBeGreaterThan(0)
  })
})
