/**
 * Composer per-frame visual idle contract (source-level guard):
 * - The Motion island shell performs no per-frame visual publish: with no
 *   `onUpdate` wired, `readComposerCurrent` (island getBoundingClientRect)
 *   and the coordinator visual aggregate can never fire from animation
 *   frames. Chat reserves the fixed collapsed-capsule tail (62px) and
 *   consumes no composer episode, so per-frame publishes had no reader.
 * - The episode lifecycle is retained: `useLayoutEpisode` with the composer
 *   slot, boundary key, canonical/live measurement, keyed invalidation, the
 *   content ResizeObserver freshness path, and the completion handoff that
 *   converges the visual final and settles the phase.
 * - The generic LayoutCoordinator visual capability is untouched (other
 *   slots keep publishing); only this callsite went idle.
 * - Animation appearance is unchanged: explicit px endpoints, island spring,
 *   hover/tap affordances.
 */
import * as fs from 'node:fs'

import { describe, expect, it } from 'vitest'

const inputbarCoreSrc = () =>
  fs.readFileSync('src/renderer/src/pages/home/Inputbar/components/InputbarCore.tsx', 'utf8')
const coordinatorSrc = () => fs.readFileSync('src/renderer/src/pages/home/layout/LayoutCoordinator.tsx', 'utf8')
const chatSrc = () => fs.readFileSync('src/renderer/src/pages/home/Chat.tsx', 'utf8')

/** Strip `//` line comments so prose may name a token without asserting it. */
const codeOnly = (src: string): string =>
  src
    .split('\n')
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .join('\n')

describe('composer per-frame visual idle', () => {
  it('wires no per-frame animation callback, so no frame ever reads/publishes composer geometry', () => {
    const src = codeOnly(inputbarCoreSrc())
    // No Motion per-frame hook on the island shell: publishFrame/readCurrent
    // (the getBoundingClientRect aggregate path) cannot fire per frame.
    expect(src).not.toMatch(/onUpdate/)
    expect(src).not.toMatch(/publishFrame/)
  })

  it('keeps the completion handoff and the episode begin/end state machine', () => {
    const src = codeOnly(inputbarCoreSrc())
    expect(src).toMatch(/onAnimationComplete=\{composerEpisode\.complete\}/)
    expect(src).toMatch(/useLayoutEpisode\(\{/)
    expect(src).toMatch(/slot:\s*'composer'/)
    expect(src).toMatch(/boundaryKey:\s*isExpanded/)
    expect(src).toMatch(/measureTarget:\s*measureComposerTarget/)
    expect(src).toMatch(/readCurrent:\s*readComposerCurrent/)
    expect(src).toMatch(/invalidationKey:/)
    // Freshness semantics retained: content-box ResizeObserver re-measures
    // the semantic target and retargets the Motion endpoint mid-flight.
    expect(src).toMatch(/new ResizeObserver/)
    expect(src).toMatch(/composerEpisode\.invalidate\(\)/)
    expect(src).toMatch(/refreshComposerMotionTarget\(\)/)
  })

  it('leaves the generic LayoutCoordinator visual capability intact', () => {
    const src = codeOnly(coordinatorSrc())
    expect(src).toMatch(/publishFrame/)
    expect(src).toMatch(/subscribeVisual/)
    expect(src).toMatch(/getVisual/)
    expect(src).toMatch(/useLayoutVisual/)
    expect(src).toMatch(/useLayoutEpisodeFrame/)
    expect(src).toMatch(/useLayoutSlot/)
  })

  it('changes no animation appearance: endpoints, spring, hover/tap affordances', () => {
    const src = codeOnly(inputbarCoreSrc())
    expect(src).toMatch(/width: isExpanded \? \(expandedWidthPx \?\? '80%'\) : COMPOSER_CAPSULE_WIDTH_PX/)
    expect(src).toMatch(/height: isExpanded \? composerAnimHeightPx : COMPOSER_CAPSULE_HEIGHT_PX/)
    expect(src).toMatch(/transition=\{ISLAND_TRANSITION\}/)
    expect(src).toMatch(/whileHover=/)
    expect(src).toMatch(/whileTap=/)
  })

  it('Chat still consumes no composer episode (fixed 62px tail reservation)', () => {
    const chat = codeOnly(chatSrc())
    expect(chat).not.toMatch(/useLayoutSlot\('composer'\)/)
    expect(chat).not.toMatch(/useLayoutEpisodeFrame\('composer'\)/)
    expect(chat).toMatch(/COMPOSER_RESERVATION_HEIGHT_PX/)
  })
})
