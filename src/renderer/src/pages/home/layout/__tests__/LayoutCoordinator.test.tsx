/**
 * LayoutCoordinator component tests (home scope):
 * - one participant publishes its slot;
 * - two vertical participants in one slot merge (width max, height sum);
 * - horizontal/overlay aggregation rules;
 * - same-frame updates publish once (one rAF batch);
 * - phase animating -> idle flips transitioning;
 * - unregister removes the slot;
 * - same-value invalidations never advance revision;
 * - a second dynamic participant merges without touching existing consumers;
 * - function-body render counts: unrelated-slot visual frames never re-render
 *   the composer consumer while the global consumer tracks the global revision.
 */
import { act, render } from '@testing-library/react'
import React, { useEffect } from 'react'
import { describe, expect, it } from 'vitest'

import {
  LayoutCoordinatorProvider,
  type LayoutPhase,
  type LayoutPlacement,
  type LayoutSize,
  type LayoutSlotSummary,
  type LayoutSnapshot,
  useLayoutParticipant,
  useLayoutSlot,
  useLayoutSnapshot
} from '../LayoutCoordinator'

interface ProbeProps {
  id: string
  slot: string
  placement: LayoutPlacement
  phase?: LayoutPhase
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

const flushLayout = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
  })
}

const latestSnapshot = (seen: LayoutSnapshot[]): LayoutSnapshot => seen[seen.length - 1]

const renderWithSpy = (ui: React.ReactNode): { seen: LayoutSnapshot[] } => {
  const seen: LayoutSnapshot[] = []
  const Spy = () => {
    const snapshot = useLayoutSnapshot()
    useEffect(() => {
      seen.push(snapshot)
    }, [snapshot])
    return null
  }
  render(
    <LayoutCoordinatorProvider>
      {ui}
      <Spy />
    </LayoutCoordinatorProvider>
  )
  return { seen }
}

describe('LayoutCoordinator', () => {
  it('publishes a single participant into its slot', async () => {
    const { seen } = renderWithSpy(
      <Probe id="composer-island" slot="composer" placement="vertical" size={{ width: 200, height: 60 }} />
    )
    await flushLayout()
    expect(seen.length).toBeGreaterThanOrEqual(2)
    const snapshot = latestSnapshot(seen)
    expect(snapshot.revision).toBe(1)
    expect(snapshot.operationId).toBe(1)
    expect(snapshot.transitioning).toBe(false)
    expect(snapshot.slots.composer).toEqual({
      width: 200,
      height: 60,
      participantIds: ['composer-island'],
      revision: 1,
      operationId: 1,
      transitioning: false
    })
  })

  it('merges two vertical participants in one slot (width max, height sum)', async () => {
    const { seen } = renderWithSpy(
      <>
        <Probe id="a" slot="composer" placement="vertical" size={{ width: 100, height: 40 }} />
        <Probe id="b" slot="composer" placement="vertical" size={{ width: 160, height: 70 }} />
      </>
    )
    await flushLayout()
    const snapshot = latestSnapshot(seen)
    expect(snapshot.slots.composer).toEqual({
      width: 160,
      height: 110,
      participantIds: ['a', 'b'],
      revision: 1,
      operationId: 1,
      transitioning: false
    })
  })

  it('aggregates horizontal (width sum, height max) and overlay (max/max) slots', async () => {
    const { seen } = renderWithSpy(
      <>
        <Probe id="h1" slot="row" placement="horizontal" size={{ width: 100, height: 40 }} />
        <Probe id="h2" slot="row" placement="horizontal" size={{ width: 160, height: 70 }} />
        <Probe id="o1" slot="float" placement="overlay" size={{ width: 100, height: 40 }} />
        <Probe id="o2" slot="float" placement="overlay" size={{ width: 160, height: 70 }} />
      </>
    )
    await flushLayout()
    const snapshot = latestSnapshot(seen)
    expect(snapshot.slots.row).toEqual({
      width: 260,
      height: 70,
      participantIds: ['h1', 'h2'],
      revision: 1,
      operationId: 1,
      transitioning: false
    })
    expect(snapshot.slots.float).toEqual({
      width: 160,
      height: 70,
      participantIds: ['o1', 'o2'],
      revision: 1,
      operationId: 1,
      transitioning: false
    })
  })

  it('batches same-frame updates into a single publish', async () => {
    const { seen } = renderWithSpy(
      <>
        <Probe id="a" slot="composer" placement="vertical" size={{ width: 100, height: 40 }} />
        <Probe id="b" slot="composer" placement="vertical" size={{ width: 160, height: 70 }} />
      </>
    )
    await flushLayout()
    const snapshot = latestSnapshot(seen)
    // One batched flush: exactly one real snapshot change.
    expect(snapshot.revision).toBe(1)
    expect(snapshot.operationId).toBe(1)
    expect(seen).toHaveLength(2)
  })

  it('phase animating opens an episode and idle closes it', async () => {
    const seen: LayoutSnapshot[] = []
    const Spy = () => {
      const snapshot = useLayoutSnapshot()
      useEffect(() => {
        seen.push(snapshot)
      }, [snapshot])
      return null
    }
    const ui = (phase: LayoutPhase) => (
      <LayoutCoordinatorProvider>
        <Probe
          id="composer-island"
          slot="composer"
          placement="vertical"
          phase={phase}
          size={{ width: 200, height: 60 }}
        />
        <Spy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui('animating'))
    await flushLayout()
    expect(latestSnapshot(seen).transitioning).toBe(true)
    const animatingRevision = latestSnapshot(seen).revision
    rerender(ui('idle'))
    await flushLayout()
    const snapshot = latestSnapshot(seen)
    expect(snapshot.transitioning).toBe(false)
    expect(snapshot.revision).toBe(animatingRevision + 1)
    expect(snapshot.operationId).toBeGreaterThan(1)
  })

  it('unmounting one participant updates the slot aggregate', async () => {
    const seen: LayoutSnapshot[] = []
    const Spy = () => {
      const snapshot = useLayoutSnapshot()
      useEffect(() => {
        seen.push(snapshot)
      }, [snapshot])
      return null
    }
    const ui = (withA: boolean) => (
      <LayoutCoordinatorProvider>
        {withA && <Probe id="a" slot="composer" placement="vertical" size={{ width: 100, height: 40 }} />}
        <Probe id="b" slot="composer" placement="vertical" size={{ width: 160, height: 70 }} />
        <Spy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui(true))
    await flushLayout()
    expect(latestSnapshot(seen).slots.composer).toEqual({
      width: 160,
      height: 110,
      participantIds: ['a', 'b'],
      revision: 1,
      operationId: 1,
      transitioning: false
    })
    const revisionBeforeUnmount = latestSnapshot(seen).revision
    rerender(ui(false))
    await flushLayout()
    const snapshot = latestSnapshot(seen)
    expect(snapshot.slots.composer).toEqual({
      width: 160,
      height: 70,
      participantIds: ['b'],
      revision: 2,
      operationId: 2,
      transitioning: false
    })
    expect(snapshot.revision).toBe(revisionBeforeUnmount + 1)
  })

  it('removing the last participant clears its slot key', async () => {
    const seen: LayoutSnapshot[] = []
    const Spy = () => {
      const snapshot = useLayoutSnapshot()
      useEffect(() => {
        seen.push(snapshot)
      }, [snapshot])
      return null
    }
    const ui = (withProbe: boolean) => (
      <LayoutCoordinatorProvider>
        {withProbe && (
          <Probe id="composer-island" slot="composer" placement="vertical" size={{ width: 200, height: 60 }} />
        )}
        <Spy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui(true))
    await flushLayout()
    expect(latestSnapshot(seen).slots.composer).toBeDefined()
    const revisionBeforeUnmount = latestSnapshot(seen).revision
    rerender(ui(false))
    await flushLayout()
    const snapshot = latestSnapshot(seen)
    expect(snapshot.slots.composer).toBeUndefined()
    expect(snapshot.revision).toBe(revisionBeforeUnmount + 1)
  })

  it('same-value invalidations never advance revision', async () => {
    let invalidate: (() => void) | null = null
    const Invalidator = () => {
      const participant = useLayoutParticipant({
        id: 'composer-island',
        slot: 'composer',
        placement: 'vertical',
        phase: 'idle',
        measure: () => ({ width: 200, height: 60 })
      })
      useEffect(() => {
        invalidate = () => participant.invalidate()
      }, [participant])
      return null
    }
    const { seen } = renderWithSpy(<Invalidator />)
    await flushLayout()
    expect(latestSnapshot(seen).revision).toBe(1)
    await act(async () => {
      invalidate?.()
      invalidate?.()
    })
    await flushLayout()
    expect(latestSnapshot(seen).revision).toBe(1)
    expect(latestSnapshot(seen).operationId).toBe(1)
  })

  it('a second dynamic participant merges without touching the existing slot consumer', async () => {
    const composerSeen: LayoutSlotSummary[] = []
    const snapshots: LayoutSnapshot[] = []
    const ComposerSpy = React.memo(() => {
      const slot = useLayoutSlot('composer')
      useEffect(() => {
        composerSeen.push(slot)
      }, [slot])
      return null
    })
    const SnapshotSpy = () => {
      const snapshot = useLayoutSnapshot()
      useEffect(() => {
        snapshots.push(snapshot)
      }, [snapshot])
      return null
    }
    const Harness = ({ extra }: { extra?: React.ReactNode }) => (
      <LayoutCoordinatorProvider>
        <Probe id="composer-island" slot="composer" placement="vertical" size={{ width: 200, height: 60 }} />
        {extra}
        <ComposerSpy />
        <SnapshotSpy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(<Harness />)
    await flushLayout()
    const composerBefore = composerSeen[composerSeen.length - 1]
    expect(composerBefore).toEqual({
      width: 200,
      height: 60,
      participantIds: ['composer-island'],
      revision: 1,
      operationId: 1,
      transitioning: false
    })
    const composerRenders = composerSeen.length
    // A new banner participant joins a different slot: no Chat/Messages change.
    rerender(
      <Harness extra={<Probe id="banner" slot="banner" placement="overlay" size={{ width: 320, height: 24 }} />} />
    )
    await flushLayout()
    const snapshot = snapshots[snapshots.length - 1]
    expect(snapshot.slots.banner).toEqual({
      width: 320,
      height: 24,
      participantIds: ['banner'],
      revision: 1,
      operationId: 1,
      transitioning: false
    })
    // The existing composer consumer never re-rendered: stable slot reference.
    expect(composerSeen).toHaveLength(composerRenders)
    expect(composerSeen[composerSeen.length - 1]).toBe(composerBefore)
  })

  it('unmeasurable and throwing participants contribute nothing and never break the pass', async () => {
    const Thrower = () => {
      useLayoutParticipant({
        id: 'thrower',
        slot: 'composer',
        placement: 'vertical',
        phase: 'idle',
        measure: () => {
          throw new Error('no geometry yet')
        }
      })
      return null
    }
    const { seen } = renderWithSpy(
      <>
        <Probe id="ghost" slot="composer" placement="vertical" size={null} />
        <Thrower />
        <Probe id="composer-island" slot="composer" placement="vertical" size={{ width: 200, height: 60 }} />
      </>
    )
    await flushLayout()
    expect(latestSnapshot(seen).slots.composer).toEqual({
      width: 200,
      height: 60,
      participantIds: ['composer-island'],
      revision: 1,
      operationId: 1,
      transitioning: false
    })
  })

  it('unrelated slot changes never advance the composer slot meta', async () => {
    const composerSeen: LayoutSlotSummary[] = []
    const ComposerSpy = () => {
      const slot = useLayoutSlot('composer')
      useEffect(() => {
        composerSeen.push(slot)
      }, [slot])
      return null
    }
    const ui = (bannerHeight: number) => (
      <LayoutCoordinatorProvider>
        <Probe id="composer-island" slot="composer" placement="vertical" size={{ width: 200, height: 60 }} />
        <Probe id="banner" slot="banner" placement="overlay" size={{ width: 320, height: bannerHeight }} />
        <ComposerSpy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui(24))
    await flushLayout()
    const composerBefore = composerSeen[composerSeen.length - 1]
    expect(composerBefore.revision).toBe(1)
    expect(composerBefore.operationId).toBe(1)
    expect(composerBefore.transitioning).toBe(false)
    const rendersBefore = composerSeen.length
    // The banner grows and animates while the composer sits idle.
    rerender(
      <LayoutCoordinatorProvider>
        <Probe id="composer-island" slot="composer" placement="vertical" size={{ width: 200, height: 60 }} />
        <Probe id="banner" slot="banner" placement="overlay" phase="animating" size={{ width: 320, height: 40 }} />
        <ComposerSpy />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    // The composer slot object is untouched: same reference, same meta.
    expect(composerSeen).toHaveLength(rendersBefore)
    const composerAfter = composerSeen[composerSeen.length - 1]
    expect(composerAfter).toBe(composerBefore)
    expect(composerAfter.revision).toBe(1)
    expect(composerAfter.operationId).toBe(1)
    expect(composerAfter.transitioning).toBe(false)
  })

  it('animating->idle flips transitioning without advancing composer revision/operationId', async () => {
    const composerSeen: LayoutSlotSummary[] = []
    const ComposerSpy = () => {
      const slot = useLayoutSlot('composer')
      useEffect(() => {
        composerSeen.push(slot)
      }, [slot])
      return null
    }
    const ui = (phase: LayoutPhase) => (
      <LayoutCoordinatorProvider>
        <Probe
          id="composer-island"
          slot="composer"
          placement="vertical"
          phase={phase}
          size={{ width: 200, height: 60 }}
        />
        <ComposerSpy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui('animating'))
    await flushLayout()
    const animating = composerSeen[composerSeen.length - 1]
    expect(animating.transitioning).toBe(true)
    expect(animating.revision).toBe(1)
    expect(animating.operationId).toBe(1)
    rerender(ui('idle'))
    await flushLayout()
    const idle = composerSeen[composerSeen.length - 1]
    expect(idle.transitioning).toBe(false)
    // Closing the episode advances neither counter.
    expect(idle.revision).toBe(animating.revision)
    expect(idle.operationId).toBe(animating.operationId)
  })

  it('in-animation target updates advance revision only, never operationId', async () => {
    const composerSeen: LayoutSlotSummary[] = []
    const ComposerSpy = () => {
      const slot = useLayoutSlot('composer')
      useEffect(() => {
        composerSeen.push(slot)
      }, [slot])
      return null
    }
    const ui = (height: number) => (
      <LayoutCoordinatorProvider>
        <Probe
          id="composer-island"
          slot="composer"
          placement="vertical"
          phase="animating"
          size={{ width: 200, height }}
        />
        <ComposerSpy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui(60))
    await flushLayout()
    const before = composerSeen[composerSeen.length - 1]
    expect(before.transitioning).toBe(true)
    rerender(ui(80))
    await flushLayout()
    const after = composerSeen[composerSeen.length - 1]
    expect(after.transitioning).toBe(true)
    expect(after.height).toBe(80)
    expect(after.revision).toBe(before.revision + 1)
    expect(after.operationId).toBe(before.operationId)
  })

  it('animating a second slot keeps the composer settle inputs stable', async () => {
    // Store-level analog of the Chat settle contract: the composer overlay
    // derives only from the composer slot, so a banner episode must not
    // change any of its step inputs (height/revision/transitioning/id).
    const composerSeen: LayoutSlotSummary[] = []
    const ComposerSpy = () => {
      const slot = useLayoutSlot('composer')
      useEffect(() => {
        composerSeen.push(slot)
      }, [slot])
      return null
    }
    const ui = (bannerPhase: LayoutPhase) => (
      <LayoutCoordinatorProvider>
        <Probe id="composer-island" slot="composer" placement="vertical" size={{ width: 200, height: 60 }} />
        <Probe id="banner" slot="banner" placement="overlay" phase={bannerPhase} size={{ width: 320, height: 24 }} />
        <ComposerSpy />
      </LayoutCoordinatorProvider>
    )
    const { rerender } = render(ui('idle'))
    await flushLayout()
    const rendersBefore = composerSeen.length
    const stepBefore = composerSeen[composerSeen.length - 1]
    rerender(ui('animating'))
    await flushLayout()
    expect(composerSeen).toHaveLength(rendersBefore)
    const stepAfter = composerSeen[composerSeen.length - 1]
    expect(stepAfter).toBe(stepBefore)
    expect([stepAfter.height, stepAfter.revision, stepAfter.transitioning, stepAfter.operationId]).toEqual([
      stepBefore.height,
      stepBefore.revision,
      stepBefore.transitioning,
      stepBefore.operationId
    ])
  })
  it('composer function-body renders stay flat across unrelated visual frames', async () => {
    // Core acceptance: true React function-component body counters (not
    // useEffect notification counts). A memo composer consumer subscribed via
    // useLayoutSlot('composer') must not execute its body when other slots
    // change size/phase or when the composer is invalidated with the same
    // size (the visual-frame analog: rAF/ResizeObserver ticks with no new
    // semantic target). A memo global consumer subscribed via
    // useLayoutSnapshot is the control: it re-renders as the global revision
    // advances. No business instrumentation: counters are test-local only.
    let composerBodyRenders = 0
    let globalBodyRenders = 0
    const composerSlotHolder: { current: LayoutSlotSummary | null } = { current: null }
    const globalSnapshotHolder: { current: LayoutSnapshot | null } = { current: null }
    let invalidateComposer: (() => void) | null = null

    const ComposerConsumer = React.memo(() => {
      composerBodyRenders += 1
      composerSlotHolder.current = useLayoutSlot('composer')
      return null
    })
    const GlobalConsumer = React.memo(() => {
      globalBodyRenders += 1
      globalSnapshotHolder.current = useLayoutSnapshot()
      return null
    })
    const ComposerProbe = ({ size, phase }: { size: LayoutSize; phase: LayoutPhase }) => {
      const participant = useLayoutParticipant({
        id: 'composer-island',
        slot: 'composer',
        placement: 'vertical',
        phase,
        measure: () => size,
        invalidationKey: `${size.width}x${size.height}|${phase}`
      })
      useEffect(() => {
        invalidateComposer = () => participant.invalidate()
      }, [participant])
      return null
    }
    const Harness = ({
      bannerSize,
      bannerPhase,
      composerSize,
      composerPhase
    }: {
      bannerSize: LayoutSize
      bannerPhase: LayoutPhase
      composerSize: LayoutSize
      composerPhase: LayoutPhase
    }) => (
      <LayoutCoordinatorProvider>
        <ComposerProbe size={composerSize} phase={composerPhase} />
        <Probe id="banner" slot="banner" placement="overlay" phase={bannerPhase} size={bannerSize} />
        <ComposerConsumer />
        <GlobalConsumer />
      </LayoutCoordinatorProvider>
    )
    const ui = (
      bannerSize: LayoutSize,
      bannerPhase: LayoutPhase,
      composerSize: LayoutSize,
      composerPhase: LayoutPhase
    ) => (
      <Harness
        bannerSize={bannerSize}
        bannerPhase={bannerPhase}
        composerSize={composerSize}
        composerPhase={composerPhase}
      />
    )
    const composerSize = (height: number): LayoutSize => ({ width: 200, height })
    const bannerSize = (height: number): LayoutSize => ({ width: 320, height })

    const { rerender } = render(ui(bannerSize(24), 'idle', composerSize(60), 'idle'))
    await flushLayout()
    expect(composerSlotHolder.current).not.toBeNull()
    expect(globalSnapshotHolder.current).not.toBeNull()
    const composerBase = composerBodyRenders
    const globalBase = globalBodyRenders
    const slotBase = composerSlotHolder.current as LayoutSlotSummary
    const snapshotBase = globalSnapshotHolder.current as LayoutSnapshot
    expect(slotBase.height).toBe(60)
    expect(slotBase.transitioning).toBe(false)

    // Drive many unrelated-slot visual frames: banner size + phase updates.
    // Each rerender + rAF flush is a real commit cycle for the banner while
    // the composer target never moves.
    const bannerHeights = [28, 32, 28, 36, 32, 40, 36, 44, 40, 48, 44, 52]
    for (let i = 0; i < bannerHeights.length; i += 1) {
      const phase: LayoutPhase = i % 2 === 0 ? 'animating' : 'idle'
      rerender(ui(bannerSize(bannerHeights[i]), phase, composerSize(60), 'idle'))
      await flushLayout()
    }
    // Repeated same-size composer invalidations: the per-frame tick analog
    // (ResizeObserver/rAF re-measure with an unchanged semantic target).
    await act(async () => {
      for (let i = 0; i < 30; i += 1) {
        invalidateComposer?.()
      }
    })
    await flushLayout()

    // The composer function body never re-executed: stable slot reference,
    // stable semantic meta. The global consumer re-rendered and the global
    // revision advanced on the banner episode traffic.
    expect(composerBodyRenders).toBe(composerBase)
    expect(composerSlotHolder.current).toBe(slotBase)
    expect((composerSlotHolder.current as LayoutSlotSummary).revision).toBe(slotBase.revision)
    expect((composerSlotHolder.current as LayoutSlotSummary).operationId).toBe(slotBase.operationId)
    expect((composerSlotHolder.current as LayoutSlotSummary).height).toBe(60)
    expect((composerSlotHolder.current as LayoutSlotSummary).transitioning).toBe(false)
    expect(globalBodyRenders).toBeGreaterThan(globalBase)
    expect((globalSnapshotHolder.current as LayoutSnapshot).revision).toBeGreaterThan(snapshotBase.revision)

    // The composer's own semantic target change re-renders at the boundary.
    rerender(ui(bannerSize(52), 'idle', composerSize(84), 'idle'))
    await flushLayout()
    expect(composerBodyRenders).toBeGreaterThanOrEqual(composerBase + 1)
    const grown = composerSlotHolder.current as LayoutSlotSummary
    expect(grown.height).toBe(84)
    expect(grown.revision).toBe(slotBase.revision + 1)
    expect(grown.operationId).toBe(slotBase.operationId + 1)
    const composerAfterGrow = composerBodyRenders

    // The composer's own episode open re-renders at the boundary.
    rerender(ui(bannerSize(52), 'idle', composerSize(84), 'animating'))
    await flushLayout()
    expect(composerBodyRenders).toBeGreaterThanOrEqual(composerAfterGrow + 1)
    const episode = composerSlotHolder.current as LayoutSlotSummary
    expect(episode.transitioning).toBe(true)
    expect(episode.operationId).toBe(grown.operationId + 1)
    expect(episode.revision).toBe(grown.revision)
    const composerAfterEpisode = composerBodyRenders

    // The composer's own episode close re-renders at the boundary.
    rerender(ui(bannerSize(52), 'idle', composerSize(84), 'idle'))
    await flushLayout()
    expect(composerBodyRenders).toBeGreaterThanOrEqual(composerAfterEpisode + 1)
    const settled = composerSlotHolder.current as LayoutSlotSummary
    expect(settled.transitioning).toBe(false)
    expect(settled.revision).toBe(episode.revision)
    expect(settled.operationId).toBe(episode.operationId)
  })
})
