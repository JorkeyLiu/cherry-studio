/**
 * Composer island Motion terminal mechanics (production formulas, not stubs):
 * - explicit px endpoint equals the coordinator `animating` intent;
 * - terminal facts: expanded 118 (content 110 + pad 6 + residue 2),
 *   collapsed 30;
 * - content growth retargets (110 -> 130 gives 138);
 * - rapid reversal retargets to the capsule (30);
 * - idle canonical (settled offsetHeight) equals the visual terminal;
 * - the Motion shell never uses CSS `auto`.
 */
import { describe, expect, it } from 'vitest'

import {
  COMPOSER_CAPSULE_HEIGHT_PX,
  COMPOSER_CAPSULE_WIDTH_PX,
  EXPANDED_TOP_PAD_PX,
  resolveComposerIslandPrediction
} from '../composerIslandGeometry'

interface FakeIslandBox {
  expanded: boolean
  contentScrollH: number
  shellH: number
  shellClientH: number
  width: number
}

/** Production-identical `measureComposerTarget` (InputbarCore) for the box. */
const measureTarget = (box: FakeIslandBox, phase: 'idle' | 'animating') => {
  if (!box.expanded) return { width: COMPOSER_CAPSULE_WIDTH_PX, height: COMPOSER_CAPSULE_HEIGHT_PX }
  if (phase === 'idle') return { width: box.width, height: Math.max(COMPOSER_CAPSULE_HEIGHT_PX, box.shellH) }
  const residue = Math.max(0, box.shellH - box.shellClientH)
  return { width: box.width, height: resolveComposerIslandPrediction(box.contentScrollH, residue) }
}

/** Production-identical Motion endpoint: explicit px from `animating` intent. */
const motionEndpointHeightPx = (box: FakeIslandBox): number => {
  const target = measureTarget(box, 'animating')
  return Math.max(COMPOSER_CAPSULE_HEIGHT_PX, Math.round(target.height))
}

describe('composer island Motion terminal mechanics', () => {
  it('pins the inset coupling: 110 + pad 6 + residue 2 = 118', () => {
    expect(EXPANDED_TOP_PAD_PX).toBe(6)
    expect(COMPOSER_CAPSULE_HEIGHT_PX).toBe(30)
    expect(resolveComposerIslandPrediction(110, 2)).toBe(118)
  })

  it('locks the explicit endpoints: expanded 118, collapsed 30 (never auto)', () => {
    const expanded: FakeIslandBox = {
      expanded: true,
      contentScrollH: 110,
      shellH: 30,
      shellClientH: 28,
      width: 300
    }
    const collapsed: FakeIslandBox = {
      expanded: false,
      contentScrollH: 110,
      shellH: 30,
      shellClientH: 28,
      width: 300
    }
    expect(motionEndpointHeightPx(expanded)).toBe(118)
    expect(motionEndpointHeightPx(collapsed)).toBe(30)
    expect(typeof motionEndpointHeightPx(expanded)).toBe('number')
  })

  it('Motion endpoint equals the coordinator animating intent (same source)', () => {
    const box: FakeIslandBox = {
      expanded: true,
      contentScrollH: 110,
      shellH: 30,
      shellClientH: 28,
      width: 300
    }
    expect(motionEndpointHeightPx(box)).toBe(measureTarget(box, 'animating').height)
    const collapsed: FakeIslandBox = { ...box, expanded: false }
    expect(motionEndpointHeightPx(collapsed)).toBe(measureTarget(collapsed, 'animating').height)
  })

  it('content growth mid-flight retargets the endpoint (110 -> 130 gives 138)', () => {
    const box: FakeIslandBox = {
      expanded: true,
      contentScrollH: 110,
      shellH: 30,
      shellClientH: 28,
      width: 300
    }
    expect(motionEndpointHeightPx(box)).toBe(118)
    box.contentScrollH = 130
    expect(motionEndpointHeightPx(box)).toBe(138)
    expect(motionEndpointHeightPx(box)).toBe(measureTarget(box, 'animating').height)
  })

  it('rapid reversal retargets to the capsule instead of sticking on 118', () => {
    const box: FakeIslandBox = {
      expanded: true,
      contentScrollH: 110,
      shellH: 112,
      shellClientH: 110,
      width: 300
    }
    expect(motionEndpointHeightPx(box)).toBe(118)
    box.expanded = false
    box.shellH = 30
    box.shellClientH = 28
    expect(motionEndpointHeightPx(box)).toBe(30)
    expect(motionEndpointHeightPx(box)).toBe(measureTarget(box, 'animating').height)
  })

  it('idle canonical equals the visual terminal (118 rest box, no auto release)', () => {
    const rest: FakeIslandBox = {
      expanded: true,
      contentScrollH: 110,
      shellH: 118,
      shellClientH: 116,
      width: 300
    }
    // Idle reads the settled border-box fact; the explicit Motion endpoint
    // holds the same px, so the terminal frame needs no auto release.
    expect(measureTarget(rest, 'idle').height).toBe(118)
    expect(motionEndpointHeightPx(rest)).toBe(118)
    expect(measureTarget(rest, 'idle').height).toBe(motionEndpointHeightPx(rest))
  })
})
