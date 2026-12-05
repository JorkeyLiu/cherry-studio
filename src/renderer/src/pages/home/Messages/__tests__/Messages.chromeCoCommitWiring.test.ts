import * as fs from 'node:fs'

import { describe, expect, it } from 'vitest'

/**
 * STRUCTURAL wiring guard for the window+structure bundle co-commit — NOT a
 * behavior integration test.
 *
 * `Messages` is not mounted here (no existing harness mounts it), so this file
 * asserts the production source contract that unit tests cannot reach:
 * - every route-window pipeline reads through a deferred receipt
 *   (`dispatchDeferredRouteWindowRead`: fetch publishes nothing, the response
 *   is bound to its dispatch-source provenance), validates the receipt with
 *   `isDeferredRouteWindowReceiptCurrent` immediately before any commit, and
 *   refuses stale receipts with zero projection/chrome/window pollution;
 * - every deferred pipeline carries the bundled structure on the SAME receipt
 *   (`toDeferredJointPayload` exposes `structure`; no `fetchRouteChromeWires`,
 *   no `listSegments`, no second IPC, no store-catalog join), and a missing
 *   structure fails closed with no publish and no independent backfill;
 * - every atomic commit entry invokes its joint `onPublish` (blocks + rebase
 *   with mutable ids/cleared reference + provider-owned chrome accept,
 *   synchronously inside the commit, AFTER the stale guards and BEFORE
 *   `window/apply`), so the first visible frame already hosts the target
 *   route's groups and structure;
 * - chrome acceptance is a direct call into the provider's single owner
 *   (`acceptCommittedStructure` from `useChatRouteStructure` — no wrapper
 *   seam); `Messages` keeps neither local committed state nor a second
 *   projection writer (the real hook/provider suite proves acceptance itself).
 *
 * The derivation itself (structure → committed chrome, hook equivalence,
 * single-flight) is proven behaviorally in
 * `src/renderer/src/utils/__tests__/routeCommittedChrome.structure.test.ts`.
 */
describe('Messages chrome co-commit wiring (structural)', () => {
  const source = fs.readFileSync('src/renderer/src/pages/home/Messages/Messages.tsx', 'utf8')

  const sliceOf = (startMarker: string, endMarker: string): string => {
    const start = source.indexOf(startMarker)
    expect(start, `${startMarker} must exist`).toBeGreaterThanOrEqual(0)
    const end = source.indexOf(endMarker, start)
    expect(end, `${endMarker} must follow ${startMarker}`).toBeGreaterThan(start)
    return source.slice(start, end)
  }

  const windowCommitSlice = (): string =>
    sliceOf('const commitRouteWindowAtomic = useCallback(', 'const commitDividerVisibleAtomic = useCallback(')
  const dividerCommitSlice = (): string =>
    sliceOf('const commitDividerVisibleAtomic = useCallback(', 'const commitTopVisibleAtomic = useCallback(')
  const topCommitSlice = (): string =>
    sliceOf('const commitTopVisibleAtomic = useCallback(', 'const endDividerSearchTerminal = useCallback(')
  const bootstrapCommitSlice = (): string =>
    sliceOf('const commitBootstrapPositioningPlan = useCallback(', 'const commitDisplayedStable = useCallback(')
  const planDeliverySlice = (): string =>
    sliceOf('const armTransitionPlanDelivery = useCallback(', 'const isRenderTargetCurrent = useCallback(')

  it('forwards to the provider-owned writer without a second projection or local state', () => {
    // The thin `publishCommittedChrome` wrapper seam is gone: every pipeline
    // invokes the provider-owned writer directly, so there is no local
    // committed state and no second projection writer anywhere in Messages.
    expect(source).not.toContain('publishCommittedChrome')
    expect(source).not.toContain('projectCommittedChromeFromStructure')
    expect(source).not.toContain('setCommittedChrome')
    expect(source).not.toContain('const [committedChrome, setCommittedChrome]')
    expect(source).toContain('const { committedChrome, acceptCommittedStructure } = useChatRouteStructure()')
    // Divider + top + deletion joint publishes, the top hidden-fallback
    // commit, and the prepared-handoff accept: five direct writer call sites.
    expect((source.match(/acceptCommittedStructure\(/g) ?? []).length).toBeGreaterThanOrEqual(5)
  })

  it('no independent chrome fetch: no fetchRouteChromeWires, no listSegments, no wires join', () => {
    expect(source).not.toContain('fetchRouteChromeWires')
    expect(source).not.toContain('chromeWires')
    expect(source).not.toContain('ListSegmentsResponse')
    expect(source).not.toContain('listSegments')
  })

  it('the single route-window entry preflights the render target before the controller apply and still publishes before the window apply', () => {
    const slice = windowCommitSlice()
    const preflightIdx = slice.indexOf('isRenderTargetCurrent(fetchEpoch, topicIdAtStart, routeAtStart)')
    const applyIdx = slice.indexOf('controller.applyTransitionWindow(')
    const okIdx = slice.indexOf('if (!ok) {')
    const publishIdx = slice.indexOf('onPublish()')
    const windowApplyIdx = slice.indexOf("viewportDispatch({ type: 'window/apply', window })")
    const armIdx = slice.indexOf('armTransitionPlanDelivery(fetchEpoch')
    for (const [name, index] of Object.entries({ preflightIdx, applyIdx, okIdx, publishIdx, windowApplyIdx, armIdx })) {
      expect(index, `${name} must be present`).toBeGreaterThanOrEqual(0)
    }
    // Session currency, `fetch-hold`, and target match are the controller's ONE
    // acceptance rule (`canAcceptTransitionWindow`); this entry must not restate
    // them and must refuse on the apply's own result.
    expect(slice).not.toContain("controller.currentPhase !== 'fetch-hold'")
    expect(slice).not.toContain('const intent = controller.currentIntent')
    // The render-layer fact the controller cannot see (selected topic/route,
    // mount, session currency) is decided BEFORE the apply: an accepted apply
    // advances the phase, so a post-apply refusal would strand the epoch.
    expect(preflightIdx).toBeGreaterThanOrEqual(0)
    expect(preflightIdx).toBeLessThan(applyIdx)
    expect(applyIdx).toBeLessThan(okIdx)
    expect(okIdx).toBeLessThan(publishIdx)
    // The publish still runs synchronously inside the commit, after acceptance
    // and before the window is applied; the plan is armed through the one
    // shared handoff rule only after the window dispatch.
    expect(publishIdx).toBeLessThan(windowApplyIdx)
    expect(windowApplyIdx).toBeLessThan(armIdx)
    // One definition, two call sites (route commit + bootstrap commit).
    expect((source.match(/armTransitionPlanDelivery\(/g) ?? []).length).toBe(2)
  })

  it('both visible fast paths preflight the render target before the controller apply and still publish before the window apply', () => {
    for (const [name, slice, kind] of [
      ['divider', dividerCommitSlice(), 'divider'],
      ['top', topCommitSlice(), 'top']
    ] as const) {
      const preflightIdx = slice.indexOf('isRenderTargetCurrent(fetchEpoch, topicIdAtStart, routeAtStart)')
      const applyIdx = slice.indexOf('controller.applyVisibleRebaseWindow(')
      const okIdx = slice.indexOf('if (!ok) return null')
      const publishIdx = slice.indexOf('onPublish()')
      const windowApplyIdx = slice.indexOf("viewportDispatch({ type: 'window/apply', window })")
      for (const [entry, index] of Object.entries({ preflightIdx, applyIdx, okIdx, publishIdx, windowApplyIdx })) {
        expect(index, `${name}: ${entry} must be present`).toBeGreaterThanOrEqual(0)
      }
      // Session currency / `fetch-hold` / target match live in the controller.
      expect(slice, `${name}: no restated phase check`).not.toContain("controller.currentPhase !== 'fetch-hold'")
      expect(slice, `${name}: no restated target match`).not.toContain('intent.topicId !== topicIdAtStart')
      // Kind narrowing AND render-target currency run BEFORE the apply: an
      // accepted apply already advances the session to `aligned`, so a
      // post-apply refusal would strand an epoch with no window and no plan.
      const kindIdx = slice.indexOf(`intent.kind !== '${kind}'`)
      expect(kindIdx, `${name}: local kind narrowing`).toBeGreaterThanOrEqual(0)
      expect(kindIdx, `${name}: kind before preflight`).toBeLessThan(preflightIdx)
      expect(preflightIdx, `${name}: preflight before apply`).toBeLessThan(applyIdx)
      expect(okIdx, `${name}: refuse on apply result`).toBeGreaterThan(applyIdx)
      expect(okIdx, `${name}: acceptance before publish`).toBeLessThan(publishIdx)
      expect(publishIdx, `${name}: publish before window/apply`).toBeLessThan(windowApplyIdx)
    }
  })

  it('the bootstrap plan entry cannot arm a plan before a successful controller apply', () => {
    const slice = bootstrapCommitSlice()
    const preflightIdx = slice.indexOf('isRenderTargetCurrent(epoch, topicIdAtStart, routeAtStart)')
    const windowIdx = slice.indexOf('const window = viewportStateRef.current.window')
    const applyIdx = slice.indexOf('controller.applyTransitionWindow(')
    const armIdx = slice.indexOf('armTransitionPlanDelivery(epoch, topicIdAtStart, routeAtStart, plan)')
    for (const [name, index] of Object.entries({ preflightIdx, windowIdx, applyIdx, armIdx })) {
      expect(index, `${name} must be present`).toBeGreaterThanOrEqual(0)
    }
    // Same-domain narrowing stays before the apply: render-target currency
    // first, then the non-empty window identity the apply requires.
    expect(preflightIdx).toBeLessThan(windowIdx)
    expect(windowIdx).toBeLessThan(applyIdx)
    // Exactly one arm, and it is reachable only after the apply accepted:
    // the refusal returns between the two.
    expect((slice.match(/armTransitionPlanDelivery\(/g) ?? []).length).toBe(1)
    expect(applyIdx).toBeLessThan(armIdx)
    const refusalIdx = slice.indexOf('return false', applyIdx)
    expect(refusalIdx, 'apply refusal must return before the arm').toBeGreaterThan(applyIdx)
    expect(refusalIdx).toBeLessThan(armIdx)
  })

  it('plan delivery writes the plan ref, settles the previous ack, creates the new ack, then advances the sequence', () => {
    const slice = planDeliverySlice()
    const planRefIdx = slice.indexOf('transitionPlanRef.current = {')
    const oldAckIdx = slice.indexOf('settlePlanAck(null, false)')
    const ackPromiseIdx = slice.indexOf('const ackPromise = new Promise<boolean>(')
    const newAckIdx = slice.indexOf('planAckRef.current = {')
    const seqIdx = slice.indexOf('planSeqRef.current += 1')
    const setSeqIdx = slice.indexOf('setPlanSeq(planSeqRef.current)')
    for (const [name, index] of Object.entries({
      planRefIdx,
      oldAckIdx,
      ackPromiseIdx,
      newAckIdx,
      seqIdx,
      setSeqIdx
    })) {
      expect(index, `${name} must be present`).toBeGreaterThanOrEqual(0)
    }
    // The old plan's ack settles BEFORE the new ack exists (a replacement never
    // leaves the previous delivery hanging), and the plan ref is written first.
    expect(planRefIdx).toBeLessThan(oldAckIdx)
    expect(oldAckIdx).toBeLessThan(ackPromiseIdx)
    expect(ackPromiseIdx).toBeLessThan(newAckIdx)
    expect(newAckIdx).toBeLessThan(seqIdx)
    expect(seqIdx).toBeLessThan(setSeqIdx)
  })

  it('derives window identity from the one shared implementation', () => {
    expect(source).toContain("} from './messageWindow'")
    expect(source).toContain('  windowIdentityKey,')
    // No hand-rolled identity template left in Messages.
    expect(source).not.toContain('oldestMessageId ?? ')
    expect(source).not.toContain('::${window.displayMessages.length}')
  })

  it('the divider pipeline carries the bundled structure on the same receipt and publishes it first in the deferred batch', () => {
    // Deferred-only reads: the thunk publishes nothing; the joint commit below publishes.
    expect(source).toContain('deferredReceipt = await loadLatestWindow()')
    // The bundled structure rides the same receipt (explicit adapter, no silent
    // drop): required for the co-commit; missing fails closed with no publish
    // and no independent backfill.
    expect(source).toContain('const joint = toDeferredJointPayload(deferredReceipt)')
    expect(source).toContain('deferredStructure = joint.structure')
    expect(source).toContain("throw new Error('route structure missing in bundled window response')")
    // Acceptance happens after the joint publication dispatch (live getState
    // rebaseline) but still inside the same sync onPublish before window/apply.
    // The provider-owned writer is invoked directly (no wrapper seam).
    expect(source).toMatch(/const publishDeferredProjection = \(unionMessages\?: readonly Message\[\]\): void/)
    const batch = sliceOf('const publishDeferredProjection = (', 'if (restoreEpoch === null)')
    const publishIdx = batch.indexOf(
      'acceptCommittedStructure(\n          topicIdAtStart,\n          branchId,\n          deferredStructure,\n          deferredReference,\n          deferredReceipt?.routeGeneration\n        )'
    )
    const rebaseIdx = batch.indexOf('rebaseRouteMessages')
    expect(publishIdx).toBeGreaterThanOrEqual(0)
    expect(rebaseIdx).toBeGreaterThanOrEqual(0)
    expect(rebaseIdx).toBeLessThan(publishIdx)
    // The deferred projection reaches commits as onPublish in both entries:
    // the visible path wraps the union order, the hidden path passes the
    // batch itself (which publishes the target window order).
    expect(batch).toContain('() => publishDeferredProjection(unionOldestFirst)')
    expect(source).toMatch(/^\s*publishDeferredProjection$/m)
  })

  it('the top pipeline reads through a deferred receipt and every top commit carries the joint publish', () => {
    // Deferred-only read: publishes nothing; the joint commit below publishes.
    expect(source).toContain('topReceipt = await dispatchDeferredRouteWindowRead(')
    // Receipt late gate before any commit: a superseding request, route ABA,
    // deletion or generation advance refuses with zero pollution.
    expect(source).toContain('!isDeferredRouteWindowReceiptCurrent(() => store.getState(), topReceipt)')
    // Success-only window build from the authoritative deferred response
    // (never from the store — the deferred read published nothing).
    expect(source).toContain('const loaded = topJoint.messages')
    expect(source).toContain('const topJoint = toDeferredJointPayload(topReceipt)')
    // Missing bundled structure fails closed: no publish, no backfill.
    expect(source).toContain('if (!topJoint.structure) {')
    expect(source).toContain('const topChromeStructure = topJoint.structure')
    expect(source).toContain(
      'acceptCommittedStructure(\n          topicIdAtEffect,\n          routeAtEffect,\n          topChromeStructure,\n          topJoint.reference,\n          topReceipt?.routeGeneration\n        )'
    )
    expect(source).toContain('mutableMessageIds: [...topJoint.mutableMessageIds]')
    expect(source).toContain('reference: topJoint.reference ?? null')
    // Visible fast path + hidden restore commit share the idempotent closure;
    // the single-use hidden fallback publishes it bare (authoritative order)
    // and still carries the bundled structure.
    expect(source).toContain('() => publishTopJointProjection(unionOldestFirst)')
    expect((source.match(/publishTopJointProjection/g) ?? []).length).toBeGreaterThanOrEqual(3)
    expect(source).toContain('chromeStructure: topChromeStructure')
  })

  it('the deletion fallback reads through a deferred receipt and commits it as the joint onPublish, refusing stale epochs', () => {
    expect(source).toContain('deletionReceipt = await dispatchDeferredRouteWindowRead(')
    // Single late gate after the fetch, before any commit: a superseding
    // request, route ABA, deletion or generation advance refuses with zero
    const deletionGateChecks =
      source.split('isDeferredRouteWindowReceiptCurrent(() => store.getState(), deletionReceipt)').length - 1
    expect(deletionGateChecks).toBe(1)
    expect(source).toContain('const deletionJoint = toDeferredJointPayload(deletionReceipt)')
    // Missing bundled structure fails closed: no publish, no backfill.
    expect(source).toContain('if (!deletionJoint.structure) {')
    expect(source).toContain('const deletionChromeStructure = deletionJoint.structure')
    expect(source).toContain('deletionChromeStructure,')
    expect(source).toContain('deletionJoint.reference')
    expect(source).toContain('deletionReceipt?.routeGeneration')
    expect(source).toContain('mutableMessageIds: [...deletionJoint.mutableMessageIds]')
    expect(source).toContain('reference: deletionJoint.reference ?? null')
    const commit = sliceOf('deletionEpoch = commitRouteWindowAtomic(', 'if (deletionEpoch === null)')
    expect(commit).toContain('publishDeletionJointProjection')
  })
})
