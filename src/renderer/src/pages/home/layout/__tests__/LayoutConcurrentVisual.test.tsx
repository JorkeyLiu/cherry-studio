/**
 * LayoutCoordinator concurrent visual aggregation tests (home scope):
 * same surface = same slot — two participants of one slot animate at once
 * while the viewport consumes one geometry and one operation:
 * - two vertical participants merge visual heights (widths max), overlay
 *   takes max/max, horizontal sums widths (heights max) — the semantic
 *   placement rules, per participant;
 * - a registered participant with no frame yet falls back to its latest
 *   semantic measure (no height jump when the second animator joins);
 *   unmeasurable participants contribute nothing;
 * - unregister drops that participant's frame and recomputes from the
 *   survivor; complete keeps the final until the semantic handoff;
 *   re-registration never reuses a stale frame; stale frames after
 *   unregister are dropped; an emptied slot reads null for late subscribers;
 * - visual updates never re-render slot/snapshot consumers and never advance
 *   semantic meta; slots stay isolated.
 */
import { act, render } from '@testing-library/react'
import React, { useEffect } from 'react'
import { describe, expect, it } from 'vitest'

import {
  LayoutCoordinatorProvider,
  type LayoutEpisode,
  type LayoutPlacement,
  type LayoutSize,
  type LayoutSlotSummary,
  useLayoutEpisode,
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

interface ProbeProps {
  id: string
  slot: string
  placement: LayoutPlacement
  phase?: 'idle' | 'animating'
  size: LayoutSize | null
}

const Probe = ({ id, slot, placement, phase = 'idle', size }: ProbeProps) => {
  useLayoutParticipant({
    id,
    slot,
    placement,
    phase,
    measure: () => size,
    invalidationKey: size ? `${size.width}x${size.height}` : 'null'
  })
  return null
}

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

describe('LayoutCoordinator concurrent visual aggregation', () => {
  it('two vertical participants merge visual heights and max widths', async () => {
    let publishA: ((size: LayoutSize) => boolean) | null = null
    let publishB: ((size: LayoutSize) => boolean) | null = null
    const frames: LayoutSize[] = []
    const Tap = () => {
      useLayoutVisual('composer', (size) => {
        frames.push(size)
      })
      return null
    }
    render(
      <LayoutCoordinatorProvider>
        <Probe id="a" slot="composer" placement="vertical" size={{ width: 100, height: 40 }} />
        <Probe id="b" slot="composer" placement="vertical" size={{ width: 160, height: 70 }} />
        <Publisher
          slot="composer"
          participantId="a"
          capture={(fn) => {
            publishA = fn
          }}
        />
        <Publisher
          slot="composer"
          participantId="b"
          capture={(fn) => {
            publishB = fn
          }}
        />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    // Subscribing converged on the semantic-fallback aggregate (40 + 70).
    expect(frames).toEqual([{ width: 160, height: 110 }])

    // A animates alone first: B still contributes its semantic fallback, so
    // the aggregate never jump-cuts to A alone.
    expect(publishA!({ width: 100, height: 50 })).toBe(true)
    expect(frames.at(-1)).toEqual({ width: 160, height: 120 })

    // B joins mid-flight: heights sum, widths max — same rules as semantic.
    expect(publishB!({ width: 160, height: 80 })).toBe(true)
    expect(frames.at(-1)).toEqual({ width: 160, height: 130 })
    expect(frames).toEqual([
      { width: 160, height: 110 },
      { width: 160, height: 120 },
      { width: 160, height: 130 }
    ])

    // Same-value republish dedups at the aggregate level.
    expect(publishB!({ width: 160, height: 80 })).toBe(false)
    expect(frames).toHaveLength(3)
  })

  it('overlay takes max/max and horizontal sums widths', async () => {
    let publishO1: ((size: LayoutSize) => boolean) | null = null
    let publishO2: ((size: LayoutSize) => boolean) | null = null
    let publishH1: ((size: LayoutSize) => boolean) | null = null
    let publishH2: ((size: LayoutSize) => boolean) | null = null
    const overlayFrames: LayoutSize[] = []
    const rowFrames: LayoutSize[] = []
    const OverlayTap = () => {
      useLayoutVisual('float', (size) => {
        overlayFrames.push(size)
      })
      return null
    }
    const RowTap = () => {
      useLayoutVisual('row', (size) => {
        rowFrames.push(size)
      })
      return null
    }
    render(
      <LayoutCoordinatorProvider>
        <Probe id="o1" slot="float" placement="overlay" size={{ width: 100, height: 40 }} />
        <Probe id="o2" slot="float" placement="overlay" size={{ width: 160, height: 70 }} />
        <Probe id="h1" slot="row" placement="horizontal" size={{ width: 100, height: 40 }} />
        <Probe id="h2" slot="row" placement="horizontal" size={{ width: 160, height: 70 }} />
        <Publisher
          slot="float"
          participantId="o1"
          capture={(fn) => {
            publishO1 = fn
          }}
        />
        <Publisher
          slot="float"
          participantId="o2"
          capture={(fn) => {
            publishO2 = fn
          }}
        />
        <Publisher
          slot="row"
          participantId="h1"
          capture={(fn) => {
            publishH1 = fn
          }}
        />
        <Publisher
          slot="row"
          participantId="h2"
          capture={(fn) => {
            publishH2 = fn
          }}
        />
        <OverlayTap />
        <RowTap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    act(() => {
      publishO1!({ width: 100, height: 50 })
      publishO2!({ width: 160, height: 80 })
      publishH1!({ width: 100, height: 50 })
      publishH2!({ width: 160, height: 80 })
    })
    expect(overlayFrames.at(-1)).toEqual({ width: 160, height: 80 })
    expect(rowFrames.at(-1)).toEqual({ width: 260, height: 80 })
  })

  it('unmeasurable participants contribute nothing and slots stay isolated', async () => {
    let publishGhost: ((size: LayoutSize) => boolean) | null = null
    let publishReal: ((size: LayoutSize) => boolean) | null = null
    let publishBanner: ((size: LayoutSize) => boolean) | null = null
    const composerFrames: LayoutSize[] = []
    const ComposerTap = () => {
      useLayoutVisual('composer', (size) => {
        composerFrames.push(size)
      })
      return null
    }
    render(
      <LayoutCoordinatorProvider>
        <Probe id="ghost" slot="composer" placement="vertical" size={null} />
        <Probe id="real" slot="composer" placement="vertical" size={{ width: 200, height: 60 }} />
        <Probe id="banner" slot="banner" placement="overlay" size={{ width: 320, height: 24 }} />
        <Publisher
          slot="composer"
          participantId="ghost"
          capture={(fn) => {
            publishGhost = fn
          }}
        />
        <Publisher
          slot="composer"
          participantId="real"
          capture={(fn) => {
            publishReal = fn
          }}
        />
        <Publisher
          slot="banner"
          participantId="banner"
          capture={(fn) => {
            publishBanner = fn
          }}
        />
        <ComposerTap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    // Only the measurable participant seeds the aggregate.
    expect(composerFrames).toEqual([{ width: 200, height: 60 }])

    act(() => {
      // A published frame is itself a measurement: once the ghost animates,
      // its frame joins the aggregate (vertical sum with the survivor).
      expect(publishGhost!({ width: 200, height: 999 })).toBe(true)
      // A frame on another slot never notifies this slot's tap.
      publishBanner!({ width: 320, height: 40 })
    })
    expect(composerFrames.at(-1)).toEqual({ width: 200, height: 1059 })

    act(() => {
      expect(publishReal!({ width: 200, height: 77 })).toBe(true)
    })
    expect(composerFrames.at(-1)).toEqual({ width: 200, height: 1076 })
  })

  it('unregister recomputes from the survivor; stale frames are dropped; empty slot reads null', async () => {
    let publishA: ((size: LayoutSize) => boolean) | null = null
    let publishB: ((size: LayoutSize) => boolean) | null = null
    const frames: LayoutSize[] = []
    const Tap = () => {
      useLayoutVisual('composer', (size) => {
        frames.push(size)
      })
      return null
    }
    const ui = (withA: boolean, withB: boolean) => (
      <LayoutCoordinatorProvider>
        {withA && <Probe id="a" slot="composer" placement="vertical" size={{ width: 100, height: 40 }} />}
        {withB && <Probe id="b" slot="composer" placement="vertical" size={{ width: 160, height: 70 }} />}
        <Publisher
          slot="composer"
          participantId="a"
          capture={(fn) => {
            publishA = fn
          }}
        />
        <Publisher
          slot="composer"
          participantId="b"
          capture={(fn) => {
            publishB = fn
          }}
        />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui(true, true))
    await flushLayout()
    act(() => {
      publishA!({ width: 100, height: 50 })
      publishB!({ width: 160, height: 80 })
    })
    expect(frames.at(-1)).toEqual({ width: 160, height: 130 })

    // A leaves: its frame is dropped and the aggregate recomputes from B.
    rerender(ui(false, true))
    await flushLayout()
    expect(frames.at(-1)).toEqual({ width: 160, height: 80 })

    // A's stale closure can never resurrect its frame.
    await act(async () => {
      expect(publishA!({ width: 100, height: 50 })).toBe(false)
    })
    await flushLayout()
    expect(frames.at(-1)).toEqual({ width: 160, height: 80 })

    // The last participant leaves: no visual state survives for the slot.
    rerender(ui(false, false))
    await flushLayout()
    const lateFrames: LayoutSize[] = []
    const LateTap = () => {
      useLayoutVisual('composer', (size) => {
        lateFrames.push(size)
      })
      return null
    }
    rerender(
      <LayoutCoordinatorProvider>
        <Publisher
          slot="composer"
          participantId="a"
          capture={(fn) => {
            publishA = fn
          }}
        />
        <Publisher
          slot="composer"
          participantId="b"
          capture={(fn) => {
            publishB = fn
          }}
        />
        <Tap />
        <LateTap />
      </LayoutCoordinatorProvider>
    )
    expect(lateFrames).toHaveLength(0)
    expect(frames.at(-1)).toEqual({ width: 160, height: 80 })
  })

  it('concurrent visual updates never re-render slot/snapshot consumers', async () => {
    let composerBodyRenders = 0
    let globalBodyRenders = 0
    let publishA: ((size: LayoutSize) => boolean) | null = null
    let publishB: ((size: LayoutSize) => boolean) | null = null
    const ComposerConsumer = React.memo(() => {
      composerBodyRenders += 1
      useLayoutSlot('composer')
      return null
    })
    const GlobalConsumer = React.memo(() => {
      globalBodyRenders += 1
      useLayoutSnapshot()
      return null
    })
    const Tap = () => {
      useLayoutVisual('composer', () => {})
      return null
    }
    render(
      <LayoutCoordinatorProvider>
        <Probe id="a" slot="composer" placement="vertical" size={{ width: 100, height: 40 }} />
        <Probe id="b" slot="composer" placement="vertical" size={{ width: 160, height: 70 }} />
        <Publisher
          slot="composer"
          participantId="a"
          capture={(fn) => {
            publishA = fn
          }}
        />
        <Publisher
          slot="composer"
          participantId="b"
          capture={(fn) => {
            publishB = fn
          }}
        />
        <ComposerConsumer />
        <GlobalConsumer />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    const composerBase = composerBodyRenders
    const globalBase = globalBodyRenders
    act(() => {
      for (let frame = 1; frame <= 15; frame += 1) {
        publishA!({ width: 100, height: 40 + frame })
        publishB!({ width: 160, height: 70 + frame })
      }
    })
    expect(composerBodyRenders).toBe(composerBase)
    expect(globalBodyRenders).toBe(globalBase)
  })

  it('two episodes share one slot operation; one idle keeps it open; last idle settles terminal', async () => {
    interface Box {
      expanded: boolean
      collapsed: LayoutSize
      expandedSize: LayoutSize
      current: LayoutSize
    }
    const boxA: Box = {
      expanded: false,
      collapsed: { width: 100, height: 30 },
      expandedSize: { width: 100, height: 80 },
      current: { width: 100, height: 30 }
    }
    const boxB: Box = {
      expanded: false,
      collapsed: { width: 100, height: 20 },
      expandedSize: { width: 100, height: 60 },
      current: { width: 100, height: 20 }
    }
    let episodeA: LayoutEpisode | null = null
    let episodeB: LayoutEpisode | null = null
    const seen: LayoutSlotSummary[] = []
    const frames: LayoutSize[] = []
    const makeHarness = (id: string, box: Box, onEpisode: (episode: LayoutEpisode) => void) => {
      const Harness = ({ boundaryKey }: { boundaryKey: unknown }) => {
        const episode = useLayoutEpisode({
          id,
          slot: 'duo',
          placement: 'vertical',
          boundaryKey,
          measureTarget: () => (box.expanded ? { ...box.expandedSize } : { ...box.collapsed }),
          readCurrent: () => ({ ...box.current }),
          invalidationKey: 'duo-keys'
        })
        useEffect(() => {
          onEpisode(episode)
        }, [episode])
        return null
      }
      return Harness
    }
    const HarnessA = makeHarness('a', boxA, (episode) => {
      episodeA = episode
    })
    const HarnessB = makeHarness('b', boxB, (episode) => {
      episodeB = episode
    })
    const SlotSpy = () => {
      const slot = useLayoutSlot('duo')
      useEffect(() => {
        seen.push(slot)
      }, [slot])
      return null
    }
    const Tap = () => {
      useLayoutVisual('duo', (size) => {
        frames.push(size)
      })
      return null
    }
    const tree = render(
      <LayoutCoordinatorProvider>
        <HarnessA boundaryKey={0} />
        <HarnessB boundaryKey={0} />
        <SlotSpy />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(seen.at(-1)?.transitioning).toBe(false)
    expect(seen.at(-1)?.height).toBe(50)
    const idleOp = seen.at(-1)?.operationId ?? 0
    expect(frames.at(-1)).toEqual({ width: 100, height: 50 })

    // A opens an episode: one new operation.
    boxA.expanded = true
    tree.rerender(
      <LayoutCoordinatorProvider>
        <HarnessA boundaryKey={1} />
        <HarnessB boundaryKey={0} />
        <SlotSpy />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(seen.at(-1)?.transitioning).toBe(true)
    expect(seen.at(-1)?.operationId).toBe(idleOp + 1)
    const groupOp = seen.at(-1)?.operationId ?? 0

    // A animates while B still rests on its fallback: no jump-cut.
    boxA.current = { width: 100, height: 55 }
    await act(async () => {
      expect(episodeA?.publishFrame()).toBe(true)
    })
    expect(frames.at(-1)).toEqual({ width: 100, height: 75 })

    // B joins the in-flight group: no second operation opens.
    boxB.expanded = true
    tree.rerender(
      <LayoutCoordinatorProvider>
        <HarnessA boundaryKey={1} />
        <HarnessB boundaryKey={1} />
        <SlotSpy />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(seen.at(-1)?.transitioning).toBe(true)
    expect(seen.at(-1)?.operationId).toBe(groupOp)

    boxB.current = { width: 100, height: 40 }
    await act(async () => {
      expect(episodeB?.publishFrame()).toBe(true)
    })
    expect(frames.at(-1)).toEqual({ width: 100, height: 95 })

    // A converges and closes: the group stays open on B alone.
    boxA.current = { width: 100, height: 80 }
    await act(async () => {
      episodeA?.complete()
    })
    await flushLayout()
    expect(frames.at(-1)).toEqual({ width: 100, height: 120 })
    expect(seen.at(-1)?.transitioning).toBe(true)
    expect(seen.at(-1)?.operationId).toBe(groupOp)

    // B converges and closes: terminal settle under the SAME operation.
    boxB.current = { width: 100, height: 60 }
    await act(async () => {
      episodeB?.complete()
    })
    await flushLayout()
    expect(frames.at(-1)).toEqual({ width: 100, height: 140 })
    expect(seen.at(-1)?.transitioning).toBe(false)
    expect(seen.at(-1)?.operationId).toBe(groupOp)
    expect(seen.at(-1)?.height).toBe(140)

    // A is gone: its stale frame is dropped, B's retained final stands.
    tree.rerender(
      <LayoutCoordinatorProvider>
        <HarnessB boundaryKey={1} />
        <SlotSpy />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(seen.at(-1)?.participantIds).toEqual(['b'])
    await act(async () => {
      expect(episodeA?.publishFrame()).toBe(false)
    })
    await flushLayout()
    expect(frames.at(-1)).toEqual({ width: 100, height: 60 })

    // A returns fresh: no stale frame is reused, the semantic fallback seeds it.
    tree.rerender(
      <LayoutCoordinatorProvider>
        <HarnessA boundaryKey={1} />
        <HarnessB boundaryKey={1} />
        <SlotSpy />
        <Tap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(frames.at(-1)).toEqual({ width: 100, height: 140 })

    tree.unmount()
  })
})
