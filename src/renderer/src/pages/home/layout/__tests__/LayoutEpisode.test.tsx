/**
 * LayoutCoordinator episode tests (home scope, generic capability):
 * - boundary flip opens exactly one episode (operationId +1); a second flip
 *   while still animating stays in-flight (no extra operationId);
 * - completion converges: the final visual frame equals the idle semantic
 *   target (terminal convergence invariant);
 * - visual frames during an episode never re-render slot consumers;
 * - unmount unregisters the participant and a stale frame can never
 *   resurrect it in the semantic slot.
 */
import { act, render } from '@testing-library/react'
import React, { useEffect } from 'react'
import { describe, expect, it } from 'vitest'

import {
  COMPOSER_CAPSULE_HEIGHT_PX,
  COMPOSER_CAPSULE_WIDTH_PX,
  EXPANDED_TOP_PAD_PX,
  resolveComposerIslandPrediction
} from '../../Inputbar/components/composerIslandGeometry'
import {
  LayoutCoordinatorProvider,
  type LayoutEpisode,
  type LayoutSize,
  type LayoutSlotSummary,
  useLayoutEpisode,
  useLayoutSlot,
  useLayoutVisual
} from '../LayoutCoordinator'

const flushLayout = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
  })
}

const SETTLED: LayoutSize = { width: 300, height: 118 }
const PREDICTED: LayoutSize = { width: 300, height: 112 }

interface HarnessProps {
  boundaryKey: unknown
  currentRef: { current: LayoutSize }
}

const makeHarness = (onEpisode: (episode: LayoutEpisode) => void) => {
  const Harness = ({ boundaryKey, currentRef }: HarnessProps) => {
    const episode = useLayoutEpisode({
      id: 'composer-island',
      slot: 'composer',
      placement: 'vertical',
      boundaryKey,
      measureTarget: (_phase) => ({ ...SETTLED }),
      readCurrent: () => ({ ...currentRef.current }),
      invalidationKey: 'test-keys'
    })
    useEffect(() => {
      onEpisode(episode)
    }, [episode])
    return null
  }
  return Harness
}

const makeSlotProbe = (onSlot: (slot: LayoutSlotSummary, renders: number) => void) => {
  let renders = 0
  const Probe = React.memo(() => {
    renders += 1
    const slot = useLayoutSlot('composer')
    useEffect(() => {
      onSlot(slot, renders)
    }, [slot])
    return null
  })
  return Probe
}

describe('useLayoutEpisode', () => {
  it('opens one episode per boundary flip; in-flight reflips stay inside it', async () => {
    let episode: LayoutEpisode | null = null
    const seen: LayoutSlotSummary[] = []
    const Harness = makeHarness((value) => {
      episode = value
    })
    const Probe = makeSlotProbe((slot) => {
      seen.push(slot)
    })
    const tree = render(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={0} currentRef={{ current: { ...PREDICTED } }} />
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    const idleOp = seen.at(-1)?.operationId ?? 0
    expect(seen.at(-1)?.transitioning).toBe(false)

    tree.rerender(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={1} currentRef={{ current: { ...PREDICTED } }} />
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    const openedOp = seen.at(-1)?.operationId ?? 0
    expect(seen.at(-1)?.transitioning).toBe(true)
    expect(openedOp).toBe(idleOp + 1)

    // Rapid reversal while still animating: no new episode may open.
    tree.rerender(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={2} currentRef={{ current: { ...PREDICTED } }} />
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(seen.at(-1)?.transitioning).toBe(true)
    expect(seen.at(-1)?.operationId).toBe(openedOp)

    expect(episode).not.toBeNull()
    tree.unmount()
  })

  it('completion converges the visual final to the idle semantic target', async () => {
    let episode: LayoutEpisode | null = null
    const seen: LayoutSlotSummary[] = []
    const visuals: LayoutSize[] = []
    const currentRef = { current: { ...PREDICTED } }
    const Harness = makeHarness((value) => {
      episode = value
    })
    const Probe = makeSlotProbe((slot) => {
      seen.push(slot)
    })
    const VisualTap = () => {
      useLayoutVisual('composer', (size) => {
        visuals.push(size)
      })
      return null
    }
    const tree = render(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={0} currentRef={currentRef} />
        <Probe />
        <VisualTap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()

    tree.rerender(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={1} currentRef={currentRef} />
        <Probe />
        <VisualTap />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()

    // Mid-flight frames, then settle exactly on the idle fact.
    currentRef.current = { width: 300, height: 115 }
    await act(async () => {
      episode?.publishFrame()
    })
    currentRef.current = { ...SETTLED }
    await act(async () => {
      episode?.complete()
    })
    await flushLayout()

    expect(visuals.length).toBeGreaterThan(0)
    expect(visuals.at(-1)).toEqual(SETTLED)
    expect(seen.at(-1)?.transitioning).toBe(false)
    expect(seen.at(-1)?.width).toBe(SETTLED.width)
    expect(seen.at(-1)?.height).toBe(SETTLED.height)
    tree.unmount()
  })

  it('visual frames during an episode never re-render slot consumers', async () => {
    let episode: LayoutEpisode | null = null
    let renders = 0
    let lastOp = 0
    let lastRevision = 0
    const Harness = makeHarness((value) => {
      episode = value
    })
    const Probe = makeSlotProbe((slot, count) => {
      renders = count
      lastOp = slot.operationId
      lastRevision = slot.revision
    })
    const tree = render(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={0} currentRef={{ current: { ...PREDICTED } }} />
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    tree.rerender(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={1} currentRef={{ current: { ...PREDICTED } }} />
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    const settledRenders = renders
    const settledOp = lastOp
    const settledRevision = lastRevision

    await act(async () => {
      episode?.publishFrame()
      episode?.publishFrame()
      episode?.publishFrame()
    })
    await flushLayout()

    expect(renders).toBe(settledRenders)
    expect(lastOp).toBe(settledOp)
    expect(lastRevision).toBe(settledRevision)
    tree.unmount()
  })

  it('unmount unregisters and a stale frame never resurrects the slot', async () => {
    let episode: LayoutEpisode | null = null
    const seen: LayoutSlotSummary[] = []
    const currentRef = { current: { ...PREDICTED } }
    const Harness = makeHarness((value) => {
      episode = value
    })
    const Probe = makeSlotProbe((slot) => {
      seen.push(slot)
    })
    let showHarness = true
    const tree = render(
      <LayoutCoordinatorProvider>
        {showHarness && <Harness boundaryKey={0} currentRef={currentRef} />}
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect((seen.at(-1)?.participantIds ?? []).length).toBeGreaterThan(0)

    const stale = episode as LayoutEpisode | null
    showHarness = false
    tree.rerender(
      <LayoutCoordinatorProvider>
        {showHarness && <Harness boundaryKey={0} currentRef={currentRef} />}
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    expect(seen.at(-1)?.participantIds ?? []).toEqual([])

    await act(async () => {
      stale?.publishFrame()
    })
    await flushLayout()
    expect(seen.at(-1)?.participantIds ?? []).toEqual([])
    tree.unmount()
  })

  it('ignores unconverged completions and closes on the converged one', async () => {
    let episode: LayoutEpisode | null = null
    const seen: LayoutSlotSummary[] = []
    const currentRef = { current: { ...PREDICTED } }
    const Harness = makeHarness((value) => {
      episode = value
    })
    const Probe = makeSlotProbe((slot) => {
      seen.push(slot)
    })
    const tree = render(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={0} currentRef={currentRef} />
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    tree.rerender(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={1} currentRef={currentRef} />
        <Probe />
      </LayoutCoordinatorProvider>
    )
    await flushLayout()
    const openedOp = seen.at(-1)?.operationId ?? 0
    expect(seen.at(-1)?.transitioning).toBe(true)

    // Auxiliary/early completion while still mid-flight (|112-118| > eps):
    // must not stillborn-close the episode.
    await act(async () => {
      episode?.complete()
    })
    await flushLayout()
    expect(seen.at(-1)?.transitioning).toBe(true)
    expect(seen.at(-1)?.operationId).toBe(openedOp)

    // Hover-width rest (visual-only affordance, never in the semantic target)
    // must not veto the close: height converged is sufficient on a vertical
    // slot. Live evidence: collapsed island resting at 136px hover width
    // against the 124px semantic target must still close.
    currentRef.current = { width: SETTLED.width + 12, height: SETTLED.height }
    await act(async () => {
      episode?.complete()
    })
    await flushLayout()
    expect(seen.at(-1)?.transitioning).toBe(false)
    expect(seen.at(-1)?.width).toBe(SETTLED.width)
    expect(seen.at(-1)?.height).toBe(SETTLED.height)
    tree.unmount()
  })

  it('survives consecutive full cycles without sticking', async () => {
    let episode: LayoutEpisode | null = null
    const seen: LayoutSlotSummary[] = []
    const currentRef = { current: { ...PREDICTED } }
    const settledRef = { current: { ...SETTLED } }
    const Harness = ({ boundaryKey, currentRef: ref }: HarnessProps) => {
      const currentRef = ref
      const ep = useLayoutEpisode({
        id: 'composer-island',
        slot: 'composer',
        placement: 'vertical',
        boundaryKey,
        measureTarget: (_phase) => ({ ...settledRef.current }),
        readCurrent: () => ({ ...currentRef.current }),
        invalidationKey: 'test-keys'
      })
      useEffect(() => {
        episode = ep
      }, [ep])
      return null
    }
    const Probe = makeSlotProbe((slot) => {
      seen.push(slot)
    })
    let boundaryKey = 0
    const tree = render(
      <LayoutCoordinatorProvider>
        <Harness boundaryKey={boundaryKey} currentRef={currentRef} />
        <Probe />
      </LayoutCoordinatorProvider>
    )
    const cycle = async (key: unknown, settled: LayoutSize): Promise<void> => {
      boundaryKey = key as number
      tree.rerender(
        <LayoutCoordinatorProvider>
          <Harness boundaryKey={boundaryKey} currentRef={currentRef} />
          <Probe />
        </LayoutCoordinatorProvider>
      )
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(true)
      settledRef.current = { ...settled }
      currentRef.current = { ...settled }
      await act(async () => {
        episode?.complete()
      })
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(false)
    }
    await flushLayout()
    // Collapse-like cycle, expand-like cycle, collapse-like cycle again.
    const COLLAPSED: LayoutSize = { width: 300, height: 30 }
    await cycle(1, COLLAPSED)
    await cycle(2, SETTLED)
    await cycle(3, COLLAPSED)
    expect(seen.at(-1)?.height).toBe(COLLAPSED.height)
    tree.unmount()
  })

  describe('composer island box unity (production mechanics)', () => {
    /**
     * Fake island box wired with the production-identical formulas
     * (`InputbarCore.measureComposerTarget` + `readComposerCurrent`): collapsed
     * is the capsule constant; expanded idle reads the live shell box
     * (`offsetHeight`); the animating prediction is
     * `contentScrollH + EXPANDED_TOP_PAD_PX + live border residue`; the visual
     * channel reads the live shell rect. The numbers below are the sampled
     * terminal facts (ui-observe `composer-terminal`, obs-final run):
     * rest 118 = content 110 + pad 6 + residue 2; Motion-frozen snap frame
     * rect 112 / client 110.
     */
    interface FakeIslandBox {
      expanded: boolean
      contentScrollH: number
      shellH: number
      shellClientH: number
      width: number
    }

    const makeBoxHarness = (box: FakeIslandBox, onEpisode: (episode: LayoutEpisode) => void) => {
      const Harness = ({ boundaryKey }: { boundaryKey: unknown }) => {
        const episode = useLayoutEpisode({
          id: 'composer-island',
          slot: 'composer',
          placement: 'vertical',
          boundaryKey,
          measureTarget: (phase) => {
            if (!box.expanded) return { width: COMPOSER_CAPSULE_WIDTH_PX, height: COMPOSER_CAPSULE_HEIGHT_PX }
            if (phase === 'idle') return { width: box.width, height: Math.max(COMPOSER_CAPSULE_HEIGHT_PX, box.shellH) }
            const residue = Math.max(0, box.shellH - box.shellClientH)
            return { width: box.width, height: resolveComposerIslandPrediction(box.contentScrollH, residue) }
          },
          readCurrent: () => ({ width: box.width, height: box.shellH }),
          invalidationKey: 'box-keys'
        })
        useEffect(() => {
          onEpisode(episode)
        }, [episode])
        return null
      }
      return Harness
    }

    it('pins the inset coupling: prediction equals the settled box by construction', () => {
      expect(EXPANDED_TOP_PAD_PX).toBe(6)
      expect(COMPOSER_CAPSULE_WIDTH_PX).toBe(124)
      expect(COMPOSER_CAPSULE_HEIGHT_PX).toBe(30)
      // Rest fact 118 = content 110 + pad 6 + residue 2: the prediction must
      // reproduce it exactly, otherwise episodes could never converge.
      expect(resolveComposerIslandPrediction(110, 2)).toBe(110 + EXPANDED_TOP_PAD_PX + 2)
      expect(resolveComposerIslandPrediction(110, 2)).toBe(118)
    })

    it('expand rides through the Motion-frozen 112 frame and converges on 118', async () => {
      let episode: LayoutEpisode | null = null
      const seen: LayoutSlotSummary[] = []
      const visuals: LayoutSize[] = []
      const box: FakeIslandBox = {
        expanded: false,
        contentScrollH: 110,
        shellH: 30,
        shellClientH: 28,
        width: 300
      }
      const Harness = makeBoxHarness(box, (value) => {
        episode = value
      })
      const Probe = makeSlotProbe((slot) => {
        seen.push(slot)
      })
      const VisualTap = () => {
        useLayoutVisual('composer', (size) => {
          visuals.push(size)
        })
        return null
      }
      const tree = render(
        <LayoutCoordinatorProvider>
          <Harness boundaryKey={0} />
          <Probe />
          <VisualTap />
        </LayoutCoordinatorProvider>
      )
      await flushLayout()
      expect(seen.at(-1)?.height).toBe(30)

      // Expand flip: Motion shell not yet moved (30/28) — prediction locks 118.
      box.expanded = true
      tree.rerender(
        <LayoutCoordinatorProvider>
          <Harness boundaryKey={1} />
          <Probe />
          <VisualTap />
        </LayoutCoordinatorProvider>
      )
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(true)
      expect(seen.at(-1)?.height).toBe(118)

      // Motion-frozen snap frame (live f33 pre-numbers): rect 112 while the
      // settled box is 118 — completion here must NOT close the episode.
      box.shellH = 112
      box.shellClientH = 110
      const opBefore = seen.at(-1)?.operationId ?? 0
      await act(async () => {
        episode?.publishFrame()
        episode?.complete()
      })
      await flushLayout()
      expect(visuals.at(-1)).toEqual({ width: 300, height: 112 })
      expect(seen.at(-1)?.transitioning).toBe(true)
      expect(seen.at(-1)?.operationId).toBe(opBefore)

      // True rest (live f33 post-numbers): shell 118 converges on the lock.
      box.shellH = 118
      box.shellClientH = 116
      await act(async () => {
        episode?.publishFrame()
        episode?.complete()
      })
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(false)
      expect(seen.at(-1)?.height).toBe(118)
      expect(visuals.at(-1)).toEqual({ width: 300, height: 118 })
      tree.unmount()
    })

    it('in-flight reversal refreshes intent instead of sticking on the stale lock', async () => {
      let episode: LayoutEpisode | null = null
      const seen: LayoutSlotSummary[] = []
      const box: FakeIslandBox = {
        expanded: false,
        contentScrollH: 110,
        shellH: 30,
        shellClientH: 28,
        width: 300
      }
      const Harness = makeBoxHarness(box, (value) => {
        episode = value
      })
      const Probe = makeSlotProbe((slot) => {
        seen.push(slot)
      })
      const tree = render(
        <LayoutCoordinatorProvider>
          <Harness boundaryKey={0} />
          <Probe />
        </LayoutCoordinatorProvider>
      )
      await flushLayout()
      box.expanded = true
      tree.rerender(
        <LayoutCoordinatorProvider>
          <Harness boundaryKey={1} />
          <Probe />
        </LayoutCoordinatorProvider>
      )
      await flushLayout()
      const openedOp = seen.at(-1)?.operationId ?? 0
      expect(seen.at(-1)?.height).toBe(118)

      // Reverse mid-flight: same episode (no new operation), intent re-locks
      // to the capsule; closing on 30 must succeed, not wait for stale 118.
      box.expanded = false
      box.shellH = 30
      box.shellClientH = 28
      tree.rerender(
        <LayoutCoordinatorProvider>
          <Harness boundaryKey={2} />
          <Probe />
        </LayoutCoordinatorProvider>
      )
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(true)
      expect(seen.at(-1)?.operationId).toBe(openedOp)
      await act(async () => {
        episode?.complete()
      })
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(false)
      expect(seen.at(-1)?.height).toBe(30)
      tree.unmount()
    })

    it('content growth mid-flight tracks the latest intent', async () => {
      let episode: LayoutEpisode | null = null
      const seen: LayoutSlotSummary[] = []
      const box: FakeIslandBox = {
        expanded: false,
        contentScrollH: 110,
        shellH: 30,
        shellClientH: 28,
        width: 300
      }
      const Harness = makeBoxHarness(box, (value) => {
        episode = value
      })
      const Probe = makeSlotProbe((slot) => {
        seen.push(slot)
      })
      const tree = render(
        <LayoutCoordinatorProvider>
          <Harness boundaryKey={0} />
          <Probe />
        </LayoutCoordinatorProvider>
      )
      await flushLayout()
      box.expanded = true
      tree.rerender(
        <LayoutCoordinatorProvider>
          <Harness boundaryKey={1} />
          <Probe />
        </LayoutCoordinatorProvider>
      )
      await flushLayout()
      const openedOp = seen.at(-1)?.operationId ?? 0

      // Content grows mid-episode (textarea autoresize): invalidate like the
      // content ResizeObserver does; the slot tracks the new prediction with
      // no new episode.
      box.contentScrollH = 130
      await act(async () => {
        episode?.invalidate()
      })
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(true)
      expect(seen.at(-1)?.operationId).toBe(openedOp)
      expect(seen.at(-1)?.height).toBe(138)

      // Completing on the stale 118 box must not close; 138 converges.
      box.shellH = 118
      box.shellClientH = 116
      await act(async () => {
        episode?.complete()
      })
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(true)
      box.shellH = 138
      box.shellClientH = 136
      await act(async () => {
        episode?.complete()
      })
      await flushLayout()
      expect(seen.at(-1)?.transitioning).toBe(false)
      expect(seen.at(-1)?.height).toBe(138)
      tree.unmount()
    })
  })
})
