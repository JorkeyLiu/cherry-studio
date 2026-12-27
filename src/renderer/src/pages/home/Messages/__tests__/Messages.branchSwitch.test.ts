import * as fs from 'node:fs'

import {
  __testSetPendingNavigate,
  clearPendingNavigate,
  getPendingNavigate,
  setPendingAnchorNavigate
} from '@renderer/services/MessagesService'
import { beforeEach, describe, expect, it } from 'vitest'
/**
 * Accurate function boundary for the divider-switch handler (replaces the
 * previous fixed 16000-char window, which silently dropped the atomic commit
 * calls after the handler body grew past the window): from the unique
 * `handleSelectRoute` declaration to its dedented `useCallback` close. Both
 * anchors fail closed (missing marker fails the test) instead of silently
 * truncating.
 */
function sliceDividerHandler(source: string): string {
  const start = source.indexOf('const handleSelectRoute = useCallback(')
  expect(start).toBeGreaterThanOrEqual(0)
  const close = '\n  )\n'
  const end = source.indexOf(close, start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end + close.length - 1)
}

/**
 * Pending-anchor bootstrap path (behavioral companion to the
 * Messages.trueBranchListener contract-grep suite).
 *
 * Topic bootstrap in Messages.tsx performs: savePosition(),
 * setPendingAnchorNavigate({ messageId: anchor, topicId }) with the SAME
 * logical topicId, then NAVIGATE_TO_MESSAGE(anchor) for anchor-vicinity
 * scroll (never bottom). Divider route switches preserve the visual
 * reference directly (no pending navigate); these tests pin the observable
 * behavior of the remaining pending mechanism: the anchor pending is set
 * for the logical topic, survives until the consumer clears it, and a newer
 * request overwrites a stale pending from another anchor.
 */
describe('branch divider switch pending-anchor path', () => {
  beforeEach(() => {
    __testSetPendingNavigate(null)
  })

  it('sets a pending anchor navigation for the same logical topic and shared anchor', () => {
    // Same call handleSelectRoute makes on divider switch.
    setPendingAnchorNavigate({ messageId: 'm1', topicId: 't-1' })
    expect(getPendingNavigate()).toEqual({ messageId: 'm1', topicId: 't-1' })
  })

  it('the route consumer clears only its own anchor (stale-anchor safety)', () => {
    setPendingAnchorNavigate({ messageId: 'm1', topicId: 't-1' })
    // A stale listener for another anchor cannot consume it.
    expect(clearPendingNavigate({ messageId: 'm1', topicId: 't-1' })).toBe(true)
    expect(getPendingNavigate()).toBeNull()
  })

  it('a newer route switch overwrites a stale pending (no cross-switch leak)', () => {
    setPendingAnchorNavigate({ messageId: 'm1', topicId: 't-1' })
    setPendingAnchorNavigate({ messageId: 'm2', topicId: 't-1' })
    expect(getPendingNavigate()).toEqual({ messageId: 'm2', topicId: 't-1' })
    expect(clearPendingNavigate({ messageId: 'm1', topicId: 't-1' })).toBe(false)
    expect(getPendingNavigate()).toEqual({ messageId: 'm2', topicId: 't-1' })
  })
})

/**
 * True incremental branch switch (windowed, no full fetch).
 *
 * STRUCTURAL guardrails only: they pin wiring shape, not behavior. Behavior
 * evidence lives in messageWindow.routeRebase.test.ts (rebase/viewport
 * choice) and messageThunk.routeSwitch.test.ts (windowed loads, around→latest
 * fallback, empty clear, staleness).
 *
 * Divider keeps the current visual position via fork-anchor around reads;
 * top-selector restores the target route snapshot via latest/around reads.
 * Both publish via atomic rebase without blank/reset or full-route fetch.
 */
describe('true branch incremental switch (windowed)', () => {
  const messagesSource = fs.readFileSync('src/renderer/src/pages/home/Messages/Messages.tsx', 'utf8')
  const thunkSource = fs.readFileSync('src/renderer/src/store/thunk/messageThunk.ts', 'utf8')

  it('divider switch reads around the fork anchor (not history snapshot, not bottom)', () => {
    const slice = sliceDividerHandler(messagesSource)
    // Production path delegates the fork-anchor around read (+latest fallback) to the deferred-only receipt entry
    expect(slice).toMatch(/dispatchDeferredRouteWindowRead/)
    expect(slice).toMatch(/deferPublish/)
    expect(slice).toMatch(/kind:\s*'around'/)
    expect(slice).toMatch(/anchorMessageId/)
    expect(slice).toMatch(/before.*after|NAVIGATION_VISUALLY_OLDER_GROUPS/)
    expect(slice).toMatch(/kind:\s*'latest'/)
    expect(slice).toMatch(/deferredBlocks|deferredMessages|deferredMutable/)
    expect(slice).toMatch(/publishDeferredProjection/)
    expect(slice).toMatch(/rebaseRouteMessages/)
    expect(slice).toMatch(/commitDividerVisibleAtomic|commitRouteWindowAtomic/)
    // The clicked divider's screen offset is captured synchronously and threaded
    // as the fetch-hold intent (captureDividerOffset → clickOffset); `wantOffset`
    // now names the downstream viewport-commit field outside this handler.
    expect(slice).toMatch(/clickOffset|captureDividerOffset/)
    expect(slice).toMatch(/dividerVisualAnchorOffset|dividerKey/)
    expect(slice).toMatch(/findViewportTopAnchorWithOffset/)
    // Double failure rolls back to the previous route (never new-active +
    // old-projection, never mixed pagination).
    expect(slice).toMatch(/prevRoute/)
    expect(slice).not.toMatch(/kind:\s*'bottom'/)
    const code = slice
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n')
    expect(code).not.toMatch(/setPendingAnchorNavigate/)
    expect(code).not.toMatch(/NAVIGATE_TO_MESSAGE/)
  })

  it('top-selector switch reads latest/around from the target snapshot (never overwrites it)', () => {
    const idx = messagesSource.indexOf('Top-selector route switch')
    expect(idx).toBeGreaterThanOrEqual(0)
    // Window covers the rapid-return retained-anchor block, the
    // retained-projection-first reactivation branch (same-route page resume,
    // no fetch), the validated-continuation pre-paint + passive second-chance
    // blocks, plus the windowed fetch choice below them (never overwrites
    // the target snapshot).
    const slice = messagesSource.slice(idx, idx + 48000)
    expect(slice).toMatch(/readTargetSnapshot/)
    // Single session: adopt the selector's in-flight top transition instead
    // of opening a second one.
    expect(slice).toMatch(/adoptFetchHold/)
    expect(slice).toMatch(/isAtBottom/)
    expect(slice).toMatch(/anchorId/)
    expect(slice).toMatch(/kind:\s*'latest'/)
    expect(slice).toMatch(/kind:\s*'around'/)
    const code = slice
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n')
    expect(code).not.toMatch(/savePosition\(\)/)
  })

  it('route loads are windowed only (no full fetchMessages) with atomic rebase', () => {
    // Function-boundary slices (fail closed on a missing anchor, never a
    // fixed-char window): the thunk delegates its read to the shared dequeue
    // helper, so pin both hops — thunk → helper → dbService.fetchMessagesWindow.
    const sliceFunction = (source: string, startMarker: string, endMarker: string): string => {
      const start = source.indexOf(startMarker)
      expect(start).toBeGreaterThanOrEqual(0)
      const end = source.indexOf(endMarker, start)
      expect(end).toBeGreaterThan(start)
      return source.slice(start, end)
    }
    const codeOnly = (slice: string): string =>
      slice
        .split('\n')
        .filter((l) => !l.trim().startsWith('//'))
        .join('\n')
    const thunkSlice = codeOnly(sliceFunction(thunkSource, 'export const loadRouteMessagesThunk =', '\n  }\n'))
    expect(thunkSlice).toMatch(/await\s+fetchWindowResponseAtDequeue\(/)
    expect(thunkSlice).toMatch(/rebaseRouteMessages/)
    expect(thunkSlice).not.toMatch(/fetchMessages\(/)
    const helperSlice = codeOnly(sliceFunction(thunkSource, 'function fetchWindowResponseAtDequeue(', '\n}\n'))
    expect(helperSlice).toMatch(/dbService\.fetchMessagesWindow\(request\)/)
    expect(helperSlice).not.toMatch(/fetchMessages\(/)
  })
})
