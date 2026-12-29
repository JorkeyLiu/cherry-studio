/**
 * Local structural mutation regression for resident lifecycle invalidation.
 *
 * Verifies:
 *  - An unpaired local `topicSegments/replaceSegmentsForTopic` invalidates
 *    only the affected topic's resident claim and advances generation,
 *    leaving unrelated resident topics untouched.
 *  - Every unpaired local structural segment mutation family invalidates the
 *    originating resident claim via centralized rootReducer, not only via
 *    hooks/thunks. Metadata-only updateSegment is exempt.
 *  - The paired delete acknowledgment
 *    (`meta.isDeletePairedFollowUp:true` on replaceSegmentsForTopic) is the
 *    only local publish-style exemption: it installs the complete catalog
 *    while preserving residency, and an identical catalog is a
 *    state-identity no-op.
 */
import { configureStore } from '@reduxjs/toolkit'
import { getPhase4BoundScalars, getPhase4Snapshot } from '@renderer/services/phase4Observability'
import { getResidentDiagnostics, getResidentDiagnosticsFromState } from '@renderer/services/residentDiagnostics'
import { rootReducer } from '@renderer/store'
import { selectWindowBoundary } from '@renderer/store/__tests__/helpers/windowCompleteness'
import {
  bumpGeneration,
  clearEntry as clearResidentEntry,
  publishResidentComplete,
  resetAllResidentRegistry
} from '@renderer/store/residentRegistry'
import {
  addSegment,
  clearSegmentsForTopic,
  loadSegments,
  removeSegment,
  replaceSegmentsForTopic,
  updateSegment
} from '@renderer/store/topicSegment'
import type { FetchMessagesWindowResponse } from '@shared/chatDb'
import { beforeEach, describe, expect, it } from 'vitest'

function makeWindowResponse(topicId: string, messages: Array<{ id: string }>): FetchMessagesWindowResponse {
  const returnedCount = messages.length
  const firstMessageId = returnedCount > 0 ? messages[0].id : null
  const lastMessageId = returnedCount > 0 ? messages[returnedCount - 1].id : null
  return {
    messages: messages as unknown as FetchMessagesWindowResponse['messages'],
    blocks: [] as unknown as FetchMessagesWindowResponse['blocks'],
    window: {
      kind: 'latest',
      completeness: 'window',
      topicId,
      anchorMessageId: null,
      requested: { limit: 10 },
      firstMessageId,
      lastMessageId,
      returnedCount,
      hasMoreBefore: false,
      hasMoreAfter: false
    }
  } as unknown as FetchMessagesWindowResponse
}

function makeSegment(id: string, topicId: string, messageIds: string[] = ['m1']): any {
  return {
    id,
    topicId,
    name: 'Seg',
    messageIds,
    color: undefined,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sortOrder: 0,
    firstMessageId: messageIds.length > 0 ? messageIds[0] : null,
    lastMessageId: messageIds.length > 0 ? messageIds[messageIds.length - 1] : null,
    messageCount: messageIds.length
  }
}

function makeOrderedSegment(id: string, topicId: string, sortOrder: number, messageIds: string[]): any {
  return {
    id,
    topicId,
    name: `Seg-${id}`,
    messageIds,
    color: undefined,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sortOrder,
    firstMessageId: messageIds.length > 0 ? messageIds[0] : null,
    lastMessageId: messageIds.length > 0 ? messageIds[messageIds.length - 1] : null,
    messageCount: messageIds.length
  }
}

describe('resident segment invalidation — centralized LOCK-302', () => {
  let store: ReturnType<typeof configureStore>

  beforeEach(() => {
    store = configureStore({ reducer: rootReducer })
  })

  function establishResident(topicId: string, genSeed?: number) {
    store.dispatch(bumpGeneration(topicId))
    if (genSeed !== undefined) {
      // already bumped once; if need higher, bump again
      while ((store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration < genSeed) {
        store.dispatch(bumpGeneration(topicId))
      }
    }
    const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration as number
    const wr = makeWindowResponse(topicId, [{ id: `m-${topicId}` }])
    const seg = makeSegment(`seg-${topicId}`, topicId)
    store.dispatch(publishResidentComplete({ topicId, generation: gen, windowResponse: wr, segments: [seg] }))
    return gen
  }

  it('unpaired replaceSegmentsForTopic invalidates only affected resident and advances generation', () => {
    const genA = establishResident('t-a')
    const genB = establishResident('t-b')
    expect((store.getState() as any).residentRegistry.entries['t-a'].residentTopic).toBe(true)
    expect((store.getState() as any).residentRegistry.entries['t-b'].residentTopic).toBe(true)
    expect(genA).toBe(1)
    expect(genB).toBe(1)

    // unpaired local standalone replacement for t-a only
    const unpairedSeg = makeSegment('seg-a-unpaired', 't-a', ['m-a-2'])
    store.dispatch(replaceSegmentsForTopic({ topicId: 't-a', segments: [unpairedSeg] }) as any)

    const entryA = (store.getState() as any).residentRegistry.entries['t-a']
    const entryB = (store.getState() as any).residentRegistry.entries['t-b']
    expect(entryA.residentTopic).toBe(false)
    expect(entryA.chatData).toBe(false)
    expect(entryA.segments).toBe(true)
    expect(entryA.applicabilityGeneration).toBe(2)
    // t-b unchanged — per-topic isolation
    expect(entryB.residentTopic).toBe(true)
    expect(entryB.applicabilityGeneration).toBe(1)
    // projection updated for t-a
    expect((store.getState() as any).topicSegments.segmentsByTopic['t-a']).toEqual(['seg-a-unpaired'])
    expect((store.getState() as any).topicSegments.segmentsByTopic['t-b']).toEqual(['seg-t-b'])
  })

  it('paired delete-ack replace does NOT invalidate; unpaired replace does', () => {
    const gen = establishResident('t-delete-paired')
    expect((store.getState() as any).residentRegistry.entries['t-delete-paired'].residentTopic).toBe(true)

    // paired delete acknowledgment — must not invalidate, catalog installs
    const pairedSeg = makeSegment('seg-delete-paired', 't-delete-paired')
    store.dispatch({
      ...replaceSegmentsForTopic({ topicId: 't-delete-paired', segments: [pairedSeg] }),
      meta: { isDeletePairedFollowUp: true }
    } as any)
    let entry = (store.getState() as any).residentRegistry.entries['t-delete-paired']
    expect(entry.residentTopic).toBe(true)
    expect(entry.applicabilityGeneration).toBe(gen) // still 1
    expect((store.getState() as any).topicSegments.segmentsByTopic['t-delete-paired']).toEqual(['seg-delete-paired'])

    // unpaired replace of the same topic — must invalidate
    const unpairedSeg = makeSegment('seg-delete-unpaired', 't-delete-paired')
    store.dispatch(replaceSegmentsForTopic({ topicId: 't-delete-paired', segments: [unpairedSeg] }) as any)
    entry = (store.getState() as any).residentRegistry.entries['t-delete-paired']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(gen + 1)
  })

  it('paired delete-ack identical catalog is state-identity no-op (generation/flags/completeness unchanged)', () => {
    const gen = establishResident('t-delete-ident')
    const beforeState = store.getState() as any
    const beforeEntry = beforeState.residentRegistry.entries['t-delete-ident']
    expect(beforeEntry.residentTopic).toBe(true)
    expect(beforeEntry.chatData).toBe(true)
    expect(beforeEntry.segments).toBe(true)
    const beforeSegIdsRef = beforeState.topicSegments.segmentsByTopic['t-delete-ident']
    const beforeCompleteness = selectWindowBoundary('t-delete-ident', store)
    // Build field-identical incoming catalog from the current projection
    const entities = beforeState.topicSegments.segments.entities as Record<string, any>
    const identicalCatalog = (beforeSegIdsRef as string[]).map((id) => ({ ...entities[id] }))

    store.dispatch({
      ...replaceSegmentsForTopic({ topicId: 't-delete-ident', segments: identicalCatalog }),
      meta: { isDeletePairedFollowUp: true }
    } as any)

    const afterState = store.getState() as any
    expect(afterState).toBe(beforeState)
    expect(afterState.topicSegments.segmentsByTopic['t-delete-ident']).toBe(beforeSegIdsRef)
    const afterEntry = afterState.residentRegistry.entries['t-delete-ident']
    expect(afterEntry).toBe(beforeEntry)
    expect(afterEntry.applicabilityGeneration).toBe(gen)
    expect(afterEntry.residentTopic).toBe(true)
    expect(afterEntry.chatData).toBe(true)
    expect(afterEntry.segments).toBe(true)
    expect(selectWindowBoundary('t-delete-ident', store)).toBe(beforeCompleteness)
    void gen
  })

  it('paired delete-ack identical catalog is no-op while differing still preserves residency', () => {
    establishResident('t-delete-joint-ident')
    const beforeState = store.getState() as any
    const beforeEntry = beforeState.residentRegistry.entries['t-delete-joint-ident']
    const beforeSegIdsRef = beforeState.topicSegments.segmentsByTopic['t-delete-joint-ident']
    const entities = beforeState.topicSegments.segments.entities as Record<string, any>
    const identicalCatalog = (beforeSegIdsRef as string[]).map((id) => ({ ...entities[id] }))

    // Identical paired delete-ack — full no-op
    store.dispatch({
      ...replaceSegmentsForTopic({ topicId: 't-delete-joint-ident', segments: identicalCatalog }),
      meta: { isDeletePairedFollowUp: true }
    } as any)
    let afterState = store.getState() as any
    expect(afterState).toBe(beforeState)
    expect(afterState.residentRegistry.entries['t-delete-joint-ident']).toBe(beforeEntry)
    expect(afterState.residentRegistry.entries['t-delete-joint-ident'].applicabilityGeneration).toBe(
      beforeEntry.applicabilityGeneration
    )
    expect(afterState.residentRegistry.entries['t-delete-joint-ident'].residentTopic).toBe(true)

    // Differing paired delete-ack — catalog installs, residency preserved (no bump)
    const genBefore = (store.getState() as any).residentRegistry.entries['t-delete-joint-ident'].applicabilityGeneration
    const diffSeg = makeSegment('seg-delete-diff', 't-delete-joint-ident', ['m-diff'])
    const stateBeforeDiff = store.getState()
    store.dispatch({
      ...replaceSegmentsForTopic({ topicId: 't-delete-joint-ident', segments: [diffSeg] }),
      meta: { isDeletePairedFollowUp: true }
    } as any)
    afterState = store.getState() as any
    expect(afterState).not.toBe(stateBeforeDiff)
    const afterEntry = afterState.residentRegistry.entries['t-delete-joint-ident']
    expect(afterEntry.applicabilityGeneration).toBe(genBefore)
    expect(afterEntry.residentTopic).toBe(true)
    expect(afterEntry.chatData).toBe(true)
    expect(afterEntry.segments).toBe(true)
    expect(afterState.topicSegments.segmentsByTopic['t-delete-joint-ident']).toEqual(['seg-delete-diff'])
  })

  // ---- Local structural mutation families ----

  it('local addSegment (useTopicSegments.createSegment path) invalidates resident', () => {
    const gen = establishResident('t-add')
    const seg = makeSegment('seg-add-1', 't-add')
    store.dispatch(addSegment(seg))
    const entry = (store.getState() as any).residentRegistry.entries['t-add']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(gen + 1)
  })

  it('local removeSegment (useTopicSegments.deleteSegment path) invalidates resident', () => {
    establishResident('t-remove')
    // ensure segment exists to be removed
    const seg = makeSegment('seg-remove-1', 't-remove')
    store.dispatch(addSegment(seg))
    // need to re-establish resident after add invalidated it
    // bump and republish to get back to resident true at new gen
    const gen2 = (store.getState() as any).residentRegistry.entries['t-remove'].applicabilityGeneration as number
    const wr = makeWindowResponse('t-remove', [{ id: 'm-t-remove' }])
    store.dispatch(
      publishResidentComplete({ topicId: 't-remove', generation: gen2, windowResponse: wr, segments: [seg] })
    )
    expect((store.getState() as any).residentRegistry.entries['t-remove'].residentTopic).toBe(true)
    const beforeGen = (store.getState() as any).residentRegistry.entries['t-remove'].applicabilityGeneration as number
    store.dispatch(removeSegment('seg-remove-1'))
    const entry = (store.getState() as any).residentRegistry.entries['t-remove']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeGen + 1)
  })

  it('local updateSegment with messageIds (useTopicSegments.updateSegmentMessageIds path) invalidates, metadata-only does not', () => {
    establishResident('t-update')
    const seg = makeSegment('seg-update-1', 't-update', ['m1'])
    store.dispatch(addSegment(seg))
    // re-establish after add
    const gen2 = (store.getState() as any).residentRegistry.entries['t-update'].applicabilityGeneration as number
    const wr = makeWindowResponse('t-update', [{ id: 'm-t-update' }])
    store.dispatch(
      publishResidentComplete({ topicId: 't-update', generation: gen2, windowResponse: wr, segments: [seg] })
    )
    const beforeGen = (store.getState() as any).residentRegistry.entries['t-update'].applicabilityGeneration as number
    // structural: messageIds change
    store.dispatch(
      updateSegment({ id: 'seg-update-1', changes: { messageIds: ['m2'], updatedAt: new Date().toISOString() } })
    )
    let entry = (store.getState() as any).residentRegistry.entries['t-update']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeGen + 1)

    // re-establish again
    const gen3 = entry.applicabilityGeneration as number
    const wr2 = makeWindowResponse('t-update', [{ id: 'm-t-update' }])
    store.dispatch(
      publishResidentComplete({
        topicId: 't-update',
        generation: gen3,
        windowResponse: wr2,
        segments: [{ ...seg, messageIds: ['m2'] }]
      })
    )
    const beforeGen2 = (store.getState() as any).residentRegistry.entries['t-update'].applicabilityGeneration as number
    // metadata-only: name change should NOT invalidate (classification: non-structural)
    store.dispatch(
      updateSegment({ id: 'seg-update-1', changes: { name: 'NewName', updatedAt: new Date().toISOString() } })
    )
    entry = (store.getState() as any).residentRegistry.entries['t-update']
    expect(entry.residentTopic).toBe(true)
    expect(entry.applicabilityGeneration).toBe(beforeGen2) // unchanged
  })

  it('local loadSegments and clearSegmentsForTopic invalidate resident', () => {
    const gen = establishResident('t-load')
    const seg = makeSegment('seg-load-1', 't-load')
    // loadSegments path (direct dispatch)
    store.dispatch(loadSegments([seg]))
    let entry = (store.getState() as any).residentRegistry.entries['t-load']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(gen + 1)

    // re-establish
    const gen2 = entry.applicabilityGeneration as number
    const wr = makeWindowResponse('t-load', [{ id: 'm-t-load' }])
    store.dispatch(
      publishResidentComplete({ topicId: 't-load', generation: gen2, windowResponse: wr, segments: [seg] })
    )
    const beforeGen = (store.getState() as any).residentRegistry.entries['t-load'].applicabilityGeneration as number
    store.dispatch(clearSegmentsForTopic('t-load'))
    entry = (store.getState() as any).residentRegistry.entries['t-load']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeGen + 1)
  })

  it('local standalone replaceSegmentsForTopic invalidates immediately in same dispatch', () => {
    // standalone replace must invalidate atomically in same root dispatch, single bump, no observable resident true
    const gen = establishResident('t-replace')
    const seg = makeSegment('seg-replace-new', 't-replace')
    store.dispatch(replaceSegmentsForTopic({ topicId: 't-replace', segments: [seg] }) as any)
    const entry = (store.getState() as any).residentRegistry.entries['t-replace']
    expect(entry.residentTopic).toBe(false)
    expect(entry.chatData).toBe(false)
    expect(entry.segments).toBe(true)
    expect(entry.applicabilityGeneration).toBe(gen + 1)
    // projection updated
    expect((store.getState() as any).topicSegments.segmentsByTopic['t-replace']).toEqual(['seg-replace-new'])
  })

  it('narrow exemption: only the paired delete-ack replaceSegmentsForTopic retains residency; other structural actions carrying the same paired flag still invalidate', () => {
    // addSegment with the paired flag must still invalidate (not exempt)
    const genAdd = establishResident('t-exempt-add')
    const segAdd = makeSegment('seg-exempt-add', 't-exempt-add')
    store.dispatch({ ...addSegment(segAdd), meta: { isDeletePairedFollowUp: true } } as any)
    let entry = (store.getState() as any).residentRegistry.entries['t-exempt-add']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(genAdd + 1)

    // removeSegment with the paired flag must still invalidate
    establishResident('t-exempt-remove')
    const segRem = makeSegment('seg-exempt-rem', 't-exempt-remove')
    store.dispatch(addSegment(segRem) as any)
    // re-establish after add
    const genRemove2 = (store.getState() as any).residentRegistry.entries['t-exempt-remove'].applicabilityGeneration
    const wrRem = makeWindowResponse('t-exempt-remove', [{ id: 'm-t-exempt-remove' }])
    store.dispatch(
      publishResidentComplete({
        topicId: 't-exempt-remove',
        generation: genRemove2,
        windowResponse: wrRem,
        segments: [segRem]
      })
    )
    const beforeRemove = (store.getState() as any).residentRegistry.entries['t-exempt-remove'].applicabilityGeneration
    store.dispatch({ ...removeSegment('seg-exempt-rem'), meta: { isDeletePairedFollowUp: true } } as any)
    entry = (store.getState() as any).residentRegistry.entries['t-exempt-remove']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeRemove + 1)

    // updateSegment structural (messageIds) with the paired flag must still invalidate
    establishResident('t-exempt-update')
    const segUp = makeSegment('seg-exempt-up', 't-exempt-update', ['m1'])
    store.dispatch(addSegment(segUp) as any)
    const genUpdate2 = (store.getState() as any).residentRegistry.entries['t-exempt-update'].applicabilityGeneration
    const wrUp = makeWindowResponse('t-exempt-update', [{ id: 'm-t-exempt-update' }])
    store.dispatch(
      publishResidentComplete({
        topicId: 't-exempt-update',
        generation: genUpdate2,
        windowResponse: wrUp,
        segments: [segUp]
      })
    )
    const beforeUpdate = (store.getState() as any).residentRegistry.entries['t-exempt-update'].applicabilityGeneration
    store.dispatch({
      ...updateSegment({ id: 'seg-exempt-up', changes: { messageIds: ['m2'] } }),
      meta: { isDeletePairedFollowUp: true }
    } as any)
    entry = (store.getState() as any).residentRegistry.entries['t-exempt-update']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeUpdate + 1)

    // metadata-only updateSegment must remain exempt (non-structural)
    const genMeta = (store.getState() as any).residentRegistry.entries['t-exempt-update'].applicabilityGeneration
    const wrMeta = makeWindowResponse('t-exempt-update', [{ id: 'm-t-exempt-update' }])
    store.dispatch(
      publishResidentComplete({
        topicId: 't-exempt-update',
        generation: genMeta,
        windowResponse: wrMeta,
        segments: [{ ...segUp, messageIds: ['m2'] }]
      })
    )
    const beforeMeta = (store.getState() as any).residentRegistry.entries['t-exempt-update'].applicabilityGeneration
    store.dispatch({
      ...updateSegment({ id: 'seg-exempt-up', changes: { name: 'NewName' } }),
      meta: { isDeletePairedFollowUp: true }
    } as any)
    entry = (store.getState() as any).residentRegistry.entries['t-exempt-update']
    expect(entry.residentTopic).toBe(true)
    expect(entry.applicabilityGeneration).toBe(beforeMeta)

    // loadSegments with the paired flag must still invalidate
    establishResident('t-exempt-load')
    const segLoad = makeSegment('seg-exempt-load', 't-exempt-load')
    const beforeLoad = (store.getState() as any).residentRegistry.entries['t-exempt-load'].applicabilityGeneration
    store.dispatch({ ...loadSegments([segLoad]), meta: { isDeletePairedFollowUp: true } } as any)
    entry = (store.getState() as any).residentRegistry.entries['t-exempt-load']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeLoad + 1)

    // clearSegmentsForTopic with the paired flag must still invalidate
    establishResident('t-exempt-clear')
    const beforeClear = (store.getState() as any).residentRegistry.entries['t-exempt-clear'].applicabilityGeneration
    store.dispatch({ ...clearSegmentsForTopic('t-exempt-clear'), meta: { isDeletePairedFollowUp: true } } as any)
    entry = (store.getState() as any).residentRegistry.entries['t-exempt-clear']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeClear + 1)
  })

  it('local structural mutations (remove/update) invalidate the resident window', () => {
    const gen = establishResident('t-inbound-struct')
    // prepare segment for removal
    const seg = makeSegment('seg-inbound-struct-1', 't-inbound-struct')
    // Need the segment present before removal; add locally then re-establish.
    store.dispatch(addSegment(seg))
    const gen2 = (store.getState() as any).residentRegistry.entries['t-inbound-struct']
      .applicabilityGeneration as number
    const wr = makeWindowResponse('t-inbound-struct', [{ id: 'm-t-inbound-struct' }])
    store.dispatch(
      publishResidentComplete({ topicId: 't-inbound-struct', generation: gen2, windowResponse: wr, segments: [seg] })
    )
    const beforeGen = (store.getState() as any).residentRegistry.entries['t-inbound-struct']
      .applicabilityGeneration as number
    store.dispatch(removeSegment('seg-inbound-struct-1') as any)
    let entry = (store.getState() as any).residentRegistry.entries['t-inbound-struct']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeGen + 1)

    // re-establish for update test
    const seg2 = makeSegment('seg-inbound-update-1', 't-inbound-struct', ['m1'])
    store.dispatch(addSegment(seg2) as any)
    // Re-establish resident for the update subcase.
    const gen3 = (store.getState() as any).residentRegistry.entries['t-inbound-struct']
      .applicabilityGeneration as number
    const wr2 = makeWindowResponse('t-inbound-struct', [{ id: 'm-t-inbound-struct' }])
    store.dispatch(
      publishResidentComplete({ topicId: 't-inbound-struct', generation: gen3, windowResponse: wr2, segments: [seg2] })
    )
    const beforeGen2 = (store.getState() as any).residentRegistry.entries['t-inbound-struct']
      .applicabilityGeneration as number
    store.dispatch(updateSegment({ id: 'seg-inbound-update-1', changes: { messageIds: ['m2'] } }) as any)
    entry = (store.getState() as any).residentRegistry.entries['t-inbound-struct']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeGen2 + 1)

    void gen
  })

  it('segment-message deletion operation paths (syncSegmentsAfterMessageDeletion style) via remove/update invalidate', () => {
    const gen = establishResident('t-del-op')
    const seg = makeSegment('seg-del-1', 't-del-op', ['m1', 'm2'])
    store.dispatch(addSegment(seg))
    const gen2 = (store.getState() as any).residentRegistry.entries['t-del-op'].applicabilityGeneration as number
    const wr = makeWindowResponse('t-del-op', [{ id: 'm-t-del-op' }])
    store.dispatch(
      publishResidentComplete({ topicId: 't-del-op', generation: gen2, windowResponse: wr, segments: [seg] })
    )
    const beforeGen = (store.getState() as any).residentRegistry.entries['t-del-op'].applicabilityGeneration as number
    // Simulate syncSegmentsAfterMessageDeletion: remove when empty, update when partial
    // Here we simulate update to remove one messageId
    store.dispatch(
      updateSegment({ id: 'seg-del-1', changes: { messageIds: ['m1'], updatedAt: new Date().toISOString() } })
    )
    let entry = (store.getState() as any).residentRegistry.entries['t-del-op']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeGen + 1)

    // re-establish
    const gen3 = entry.applicabilityGeneration as number
    const wr2 = makeWindowResponse('t-del-op', [{ id: 'm-t-del-op' }])
    store.dispatch(
      publishResidentComplete({
        topicId: 't-del-op',
        generation: gen3,
        windowResponse: wr2,
        segments: [{ ...seg, messageIds: ['m1'] }]
      })
    )
    const beforeGen2 = (store.getState() as any).residentRegistry.entries['t-del-op'].applicabilityGeneration as number
    store.dispatch(removeSegment('seg-del-1'))
    entry = (store.getState() as any).residentRegistry.entries['t-del-op']
    expect(entry.residentTopic).toBe(false)
    expect(entry.applicabilityGeneration).toBe(beforeGen2 + 1)

    void gen
  })

  it('representative structural invalidation via public rootReducer proves scalar composition/completeness, generation recomputation, per-topic isolation, maxGeneration, and Phase4 parity/privacy', () => {
    // Isolate from prior tests — ensure store starts empty for scalar determinism
    store.dispatch(resetAllResidentRegistry())
    // Establish two resident topics with distinct generations: t-iso-a @1, t-iso-b @3
    const genA = establishResident('t-iso-a')
    expect(genA).toBe(1)
    // bump t-iso-b to gen 3 before publishing
    store.dispatch(bumpGeneration('t-iso-b'))
    store.dispatch(bumpGeneration('t-iso-b'))
    store.dispatch(bumpGeneration('t-iso-b'))
    const genBPre = (store.getState() as any).residentRegistry.entries['t-iso-b'].applicabilityGeneration as number
    expect(genBPre).toBe(3)
    const wrB = makeWindowResponse('t-iso-b', [{ id: 'm-t-iso-b' }])
    const segB = makeSegment('seg-t-iso-b', 't-iso-b')
    store.dispatch(
      publishResidentComplete({ topicId: 't-iso-b', generation: genBPre, windowResponse: wrB, segments: [segB] })
    )
    const genB = (store.getState() as any).residentRegistry.entries['t-iso-b'].applicabilityGeneration as number
    expect(genB).toBe(3)

    // Before: both resident true, scalar composition baseline
    const beforeDiag = getResidentDiagnosticsFromState(store.getState())
    expect(beforeDiag.entryCount).toBe(2)
    expect(beforeDiag.residentCount).toBe(2)
    expect(beforeDiag.chatDataCount).toBe(2)
    expect(beforeDiag.segmentsCount).toBe(2)
    expect(beforeDiag.incompleteCount).toBe(0)
    expect(beforeDiag.incompleteCount).toBe(beforeDiag.entryCount - beforeDiag.residentCount)
    expect(beforeDiag.maxGeneration).toBe(3)
    expect(beforeDiag.maxGeneration).toBe(Math.max(genA, genB))
    // composition invariants: residentCount <= min(chatData, segments)
    expect(beforeDiag.residentCount).toBeLessThanOrEqual(Math.min(beforeDiag.chatDataCount, beforeDiag.segmentsCount))
    // Phase4 parity before invalidation
    const snapBefore = getPhase4Snapshot(null, (store.getState() as any).residentRegistry.entries)
    expect(snapBefore.resident).toEqual(beforeDiag)
    const scalarsBefore = getPhase4BoundScalars(null, (store.getState() as any).residentRegistry.entries)
    expect(scalarsBefore.residentEntryCount).toBe(2)
    expect(scalarsBefore.residentResidentCount).toBe(2)
    expect(scalarsBefore.residentIncompleteCount).toBe(0)
    expect(scalarsBefore.residentMaxGeneration).toBe(3)
    // privacy: bounded scalar-only, no topic ids or payload retention
    const beforeJson = JSON.stringify(beforeDiag)
    expect(beforeJson).not.toContain('t-iso-a')
    expect(beforeJson).not.toContain('t-iso-b')
    expect(beforeJson).not.toContain('path')
    expect(beforeJson).not.toContain('credential')
    expect(Object.keys(beforeDiag).sort()).toEqual(
      ['chatDataCount', 'entryCount', 'incompleteCount', 'maxGeneration', 'residentCount', 'segmentsCount'].sort()
    )

    // Representative structural path via public rootReducer: unpaired addSegment for t-iso-a only
    const segNew = makeSegment('seg-iso-a-new', 't-iso-a', ['m-a-2'])
    store.dispatch(addSegment(segNew))

    const afterEntryA = (store.getState() as any).residentRegistry.entries['t-iso-a']
    const afterEntryB = (store.getState() as any).residentRegistry.entries['t-iso-b']
    // t-iso-a invalidated: generation+1, resident false, chatData false, segments true
    expect(afterEntryA.residentTopic).toBe(false)
    expect(afterEntryA.chatData).toBe(false)
    expect(afterEntryA.segments).toBe(true)
    expect(afterEntryA.applicabilityGeneration).toBe(genA + 1)
    expect(afterEntryA.applicabilityGeneration).toBe(2)
    // per-topic isolation: t-iso-b untouched
    expect(afterEntryB.residentTopic).toBe(true)
    expect(afterEntryB.applicabilityGeneration).toBe(3)
    expect((store.getState() as any).topicSegments.segmentsByTopic['t-iso-b']).toEqual(['seg-t-iso-b'])

    // After invalidation: scalar composition recomputed, maxGeneration still 3 (higher survivor remains)
    const afterDiag = getResidentDiagnosticsFromState(store.getState())
    expect(afterDiag.entryCount).toBe(2)
    expect(afterDiag.residentCount).toBe(1)
    expect(afterDiag.chatDataCount).toBe(1) // only t-iso-b
    expect(afterDiag.segmentsCount).toBe(2) // both have segments true (t-iso-a standalone marker)
    expect(afterDiag.incompleteCount).toBe(1)
    expect(afterDiag.incompleteCount).toBe(afterDiag.entryCount - afterDiag.residentCount)
    expect(afterDiag.maxGeneration).toBe(3)
    expect(afterDiag.residentCount).toBeLessThanOrEqual(Math.min(afterDiag.chatDataCount, afterDiag.segmentsCount)) // 1 <= 1
    // finite/non-negative, bounded keys
    for (const v of Object.values(afterDiag)) {
      expect(typeof v).toBe('number')
      expect(Number.isFinite(v)).toBe(true)
      expect(v).toBeGreaterThanOrEqual(0)
    }
    expect(Object.keys(afterDiag).sort()).toEqual(
      ['chatDataCount', 'entryCount', 'incompleteCount', 'maxGeneration', 'residentCount', 'segmentsCount'].sort()
    )
    // direct adapter equals fromState
    expect(getResidentDiagnostics((store.getState() as any).residentRegistry.entries)).toEqual(afterDiag)

    // Phase4 parity after invalidation
    const snapAfter = getPhase4Snapshot(null, (store.getState() as any).residentRegistry.entries)
    expect(snapAfter.resident).toEqual(afterDiag)
    expect(snapAfter.resident.residentCount).toBe(1)
    expect(snapAfter.resident.incompleteCount).toBe(1)
    expect(snapAfter.resident.maxGeneration).toBe(3)
    const scalarsAfter = getPhase4BoundScalars(null, (store.getState() as any).residentRegistry.entries)
    expect(scalarsAfter.residentEntryCount).toBe(2)
    expect(scalarsAfter.residentResidentCount).toBe(1)
    expect(scalarsAfter.residentChatDataCount).toBe(1)
    expect(scalarsAfter.residentSegmentsCount).toBe(2)
    expect(scalarsAfter.residentIncompleteCount).toBe(1)
    expect(scalarsAfter.residentMaxGeneration).toBe(3)
    // privacy after
    const afterJson = JSON.stringify(afterDiag)
    expect(afterJson).not.toContain('t-iso-a')
    expect(afterJson).not.toContain('t-iso-b')
    expect(afterJson).not.toContain('path')
    expect(JSON.stringify(snapAfter.resident)).not.toContain('t-iso-a')
    for (const v of Object.values(snapAfter.resident)) {
      expect(typeof v).toBe('number')
    }

    // Max-generation recomputation: clear highest-generation entry (t-iso-b @3) and prove recompute to 2
    store.dispatch(clearResidentEntry('t-iso-b'))
    expect((store.getState() as any).residentRegistry.entries['t-iso-b']).toBeUndefined()
    const afterClearDiag = getResidentDiagnosticsFromState(store.getState())
    expect(afterClearDiag.entryCount).toBe(1)
    expect(afterClearDiag.residentCount).toBe(0) // survivor t-iso-a is incomplete
    expect(afterClearDiag.chatDataCount).toBe(0)
    expect(afterClearDiag.segmentsCount).toBe(1)
    expect(afterClearDiag.incompleteCount).toBe(1)
    expect(afterClearDiag.incompleteCount).toBe(afterClearDiag.entryCount - afterClearDiag.residentCount)
    expect(afterClearDiag.maxGeneration).toBe(2) // recomputed from survivor
    expect(afterClearDiag.maxGeneration).toBeLessThan(afterDiag.maxGeneration)
    const snapAfterClear = getPhase4Snapshot(null, (store.getState() as any).residentRegistry.entries)
    expect(snapAfterClear.resident).toEqual(afterClearDiag)
    expect(snapAfterClear.resident.maxGeneration).toBe(2)
    const scalarsAfterClear = getPhase4BoundScalars(null, (store.getState() as any).residentRegistry.entries)
    expect(scalarsAfterClear.residentMaxGeneration).toBe(2)
    expect(scalarsAfterClear.residentEntryCount).toBe(1)
    expect(scalarsAfterClear.residentResidentCount).toBe(0)

    // privacy after clear
    expect(JSON.stringify(afterClearDiag)).not.toContain('t-iso-b')
    expect(JSON.stringify(snapAfterClear.resident)).not.toContain('t-iso-b')

    // cleanup for isolation
    store.dispatch(resetAllResidentRegistry())
    expect(getResidentDiagnosticsFromState(store.getState()).entryCount).toBe(0)
  })

  it('loadSegments preserves Main authority order (sortOrder then id)', () => {
    const topicId = 't-authority-order'
    const segB = makeOrderedSegment('seg-b', topicId, 1, ['m2'])
    const segA = makeOrderedSegment('seg-a', topicId, 0, ['m1'])
    // Input in reverse Main order; slice must still store authority order.
    store.dispatch(loadSegments([segB, segA]))
    expect((store.getState() as any).topicSegments.segmentsByTopic[topicId]).toEqual(['seg-a', 'seg-b'])
  })
})
