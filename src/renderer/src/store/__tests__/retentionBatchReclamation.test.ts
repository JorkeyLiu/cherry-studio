import {
  clearAllContextClosureCache,
  getAllCachedTopicIds,
  resetAllClosureStateForTests,
  setCachedContextClosureWithFingerprint
} from '@renderer/services/contextClosure'
import type { FetchContextClosureResponse } from '@shared/chatDb'
import { beforeEach, describe, expect, it } from 'vitest'

import { rootReducer } from '../index'
import { messageBlocksSlice } from '../messageBlock'
import { newMessagesActions } from '../newMessage'
import { retentionEvict, retentionEvictMany } from '../residentRegistry'
import topicSegmentReducer, { replaceSegmentsForTopic } from '../topicSegment'

const appReducer: any = rootReducer

function msg(id: string, topicId: string, blocks: string[] = []): any {
  return { id, topicId, role: 'user', content: id, status: 'success', blocks }
}
function block(id: string, messageId: string): any {
  return { id, messageId, type: 'main_text', content: id, status: 'success' }
}
/** Real TopicSegment catalog row (authority membership shape, not a stub). */
function seg(id: string, topicId: string, sortOrder: number, messageIds: string[]): any {
  return {
    id,
    topicId,
    name: id,
    messageIds,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sortOrder,
    firstMessageId: messageIds[0] ?? null,
    lastMessageId: messageIds[messageIds.length - 1] ?? null,
    messageCount: messageIds.length
  }
}
function closure(topicId: string): FetchContextClosureResponse {
  return {
    messages: [{ id: 'u1', role: 'user' } as any],
    blocks: [],
    closure: {
      completeness: 'context-closure',
      topicId,
      anchorGroupKey: 'u1',
      firstMessageId: 'u1',
      lastMessageId: 'u1',
      returnedCount: 1,
      totalTurnCount: 1,
      selectedTurnCount: 1,
      foldedMessageIds: [],
      boundaryMessageId: null
    }
  }
}

/**
 * Three topics: victimA and victimB hold blocks that only they reference; topicKeep
 * lists a stable ID that victimA also lists and owns the only surviving
 * reference to a block whose `messageId` belongs to that shared row.
 */
function seed(state: any): any {
  state = appReducer(state, { type: '@@INIT' })
  state = appReducer(
    state,
    newMessagesActions.messagesReceived({
      topicId: 'victimA',
      messages: [msg('a1', 'victimA', ['b-a1']), msg('shared', 'victimA', [])]
    })
  )
  state = appReducer(
    state,
    newMessagesActions.messagesReceived({
      topicId: 'victimB',
      messages: [msg('b1', 'victimB', ['b-b1'])]
    })
  )
  state = appReducer(
    state,
    newMessagesActions.messagesReceived({
      topicId: 'topicKeep',
      messages: [msg('k1', 'topicKeep', ['b-k1']), msg('shared', 'topicKeep', [])]
    })
  )
  state = appReducer(
    state,
    messageBlocksSlice.actions.upsertManyBlocks([
      block('b-a1', 'a1'),
      block('b-b1', 'b1'),
      block('b-k1', 'k1'),
      block('b-shared', 'shared')
    ])
  )
  // Real segment index + catalog for the same fixture: each victim owns one
  // catalog, topicKeep owns the one that must survive the reclaim. Installed by
  // applying the topicSegments slice reducer directly, so the fixture gains this
  // fact without the root-level unpaired-segment invalidation that would bump the
  // applicability generations the tests below assert on.
  let topicSegments = state.topicSegments
  topicSegments = topicSegmentReducer(
    topicSegments,
    replaceSegmentsForTopic({ topicId: 'victimA', segments: [seg('seg-a', 'victimA', 0, ['a1'])] })
  )
  topicSegments = topicSegmentReducer(
    topicSegments,
    replaceSegmentsForTopic({ topicId: 'victimB', segments: [seg('seg-b', 'victimB', 0, ['b1'])] })
  )
  topicSegments = topicSegmentReducer(
    topicSegments,
    replaceSegmentsForTopic({ topicId: 'topicKeep', segments: [seg('seg-k', 'topicKeep', 0, ['k1'])] })
  )
  return { ...state, topicSegments }
}

function entityKeys(state: any): string[] {
  return Object.keys(state.messageBlocks.entities).sort()
}
function messageKeys(state: any): string[] {
  return Object.keys(state.messages.entities).sort()
}
function topicKeys(state: any): string[] {
  return Object.keys(state.messages.messageIdsByTopic).sort()
}
function assertIdsEntitiesSynced(state: any): void {
  const entities = Object.keys(state.messageBlocks.entities)
  expect([...state.messageBlocks.ids].sort()).toEqual(entities.sort())
}

describe('retention eviction batch reclamation', () => {
  beforeEach(() => {
    resetAllClosureStateForTests()
    clearAllContextClosureCache()
  })

  it('reclaims a whole victim batch in one dispatch and preserves survivor references', () => {
    let state = seed(undefined)
    // `shared` is a stable ID listed by victimA and topicKeep; `b-shared` belongs
    // to it reverse-wise only (no message.blocks entry anywhere).
    expect(state.messages.entities['shared']).toBeTruthy()
    const keepRef = state.messages.messageIdsByTopic['topicKeep']

    state = appReducer(state, retentionEvictMany(['victimA', 'victimB']))

    // Victim-exclusive entities and blocks are gone.
    expect(state.messages.entities['a1']).toBeUndefined()
    expect(state.messages.entities['b1']).toBeUndefined()
    expect(state.messages.messageIdsByTopic['victimA']).toBeUndefined()
    expect(state.messages.messageIdsByTopic['victimB']).toBeUndefined()
    expect(entityKeys(state)).toEqual(['b-k1', 'b-shared'])
    // Shared stable ID survives because topicKeep still lists it; its reverse-only
    // block survives with it.
    expect(state.messages.entities['shared']).toBeTruthy()
    // Non-target projection is untouched by reference identity.
    expect(state.messages.messageIdsByTopic['topicKeep']).toBe(keepRef)
    assertIdsEntitiesSynced(state)
    // Per-topic applicability generation advanced for every victim.
    expect(state.residentRegistry.entries['victimA'].applicabilityGeneration).toBe(1)
    expect(state.residentRegistry.entries['victimB'].applicabilityGeneration).toBe(1)
    expect(state.residentRegistry.entries['victimA'].residentTopic).toBe(false)
  })

  it('reaches the same final projection as sequential single-topic evictions', () => {
    const sequentialSeed = seed(undefined)
    const batchedSeed = seed(undefined)
    const keepIndexRef = batchedSeed.topicSegments.segmentsByTopic['topicKeep']
    const keepCatalogRef = batchedSeed.topicSegments.segments.entities['seg-k']
    // The fixture really carries those catalogs, so the post-eviction absence
    // assertions below cannot pass vacuously.
    expect(batchedSeed.topicSegments.segmentsByTopic['victimA']).toEqual(['seg-a'])
    expect(batchedSeed.topicSegments.segmentsByTopic['victimB']).toEqual(['seg-b'])
    expect(batchedSeed.topicSegments.segments.entities['seg-a']).toBeTruthy()
    expect(batchedSeed.topicSegments.segments.entities['seg-b']).toBeTruthy()

    const sequential = appReducer(appReducer(sequentialSeed, retentionEvict('victimA')), retentionEvict('victimB'))
    const batched = appReducer(batchedSeed, retentionEvictMany(['victimA', 'victimB']))

    expect(entityKeys(batched)).toEqual(entityKeys(sequential))
    expect(messageKeys(batched)).toEqual(messageKeys(sequential))
    expect(topicKeys(batched)).toEqual(topicKeys(sequential))
    expect(batched.residentRegistry.entries['victimA'].applicabilityGeneration).toBe(
      sequential.residentRegistry.entries['victimA'].applicabilityGeneration
    )
    expect(batched.residentRegistry.entries['victimB'].applicabilityGeneration).toBe(
      sequential.residentRegistry.entries['victimB'].applicabilityGeneration
    )
    assertIdsEntitiesSynced(batched)

    // Real segment index/catalog effect: every victim leaves both the index (key
    // removed, never an empty placeholder) and the catalog entity table, in the
    // single-topic and the batched path alike.
    for (const after of [sequential, batched]) {
      expect(after.topicSegments.segmentsByTopic['victimA']).toBeUndefined()
      expect(after.topicSegments.segmentsByTopic['victimB']).toBeUndefined()
      expect(after.topicSegments.segments.entities['seg-a']).toBeUndefined()
      expect(after.topicSegments.segments.entities['seg-b']).toBeUndefined()
    }
    // The surviving topic's index and catalog entries keep their reference
    // identity, and single/batch converge on the same segment state.
    expect(batched.topicSegments.segmentsByTopic['topicKeep']).toBe(keepIndexRef)
    expect(batched.topicSegments.segments.entities['seg-k']).toBe(keepCatalogRef)
    expect(batched.topicSegments).toEqual(sequential.topicSegments)
  })

  it('keeps the single-topic retention action working unchanged', () => {
    let state = seed(undefined)
    state = appReducer(state, retentionEvict('victimA'))
    expect(state.messages.messageIdsByTopic['victimA']).toBeUndefined()
    expect(state.messages.entities['a1']).toBeUndefined()
    // topicKeep still lists `shared`, so the row and its reverse-only block stay.
    expect(state.messages.entities['shared']).toBeTruthy()
    // victimB is still loaded, so its message and block stay.
    expect(entityKeys(state)).toEqual(['b-b1', 'b-k1', 'b-shared'])
    expect(state.residentRegistry.entries['victimB']).toBeUndefined()
  })

  it('clears the closure cache for every victim of the batch (single owner)', () => {
    setCachedContextClosureWithFingerprint('victimA', closure('victimA'), 'fp-a')
    setCachedContextClosureWithFingerprint('victimB', closure('victimB'), 'fp-b')
    setCachedContextClosureWithFingerprint('topicKeep', closure('topicKeep'), 'fp-k')

    let state = seed(undefined)
    state = appReducer(state, retentionEvictMany(['victimA', 'victimB']))

    const cached = getAllCachedTopicIds()
    expect(cached).not.toContain('victimA')
    expect(cached).not.toContain('victimB')
    expect(cached).toContain('topicKeep')
    expect(state.messages.messageIdsByTopic['topicKeep']['length']).toBeGreaterThan(0)
  })

  it('ignores malformed batch payloads without touching the projection', () => {
    const state = seed(undefined)
    const next = appReducer(state, retentionEvictMany([] as any))
    expect(entityKeys(next)).toEqual(entityKeys(state))
    expect(messageKeys(next)).toEqual(messageKeys(state))
  })
})
