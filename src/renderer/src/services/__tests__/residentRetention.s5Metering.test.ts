/**
 * S5 metering — a local change to topic A must not force unrelated topic B
 * through canonicalize/serialization again, while the cached bytes must stay
 * exactly the canonical bytes of the current projection (fail-closed).
 *
 * The canonicalize call count is the meter: every test dispatches through the
 * real store subscriber + real enforceRetention, so a cache that merely
 * survives in the map but is not trusted at enforce time still shows up here.
 */
import { configureStore } from '@reduxjs/toolkit'
import * as retention from '@renderer/services/residentRetention'
import { RETENTION_MAX_BYTES } from '@renderer/services/residentRetentionPolicy'
import { rootReducer } from '@renderer/store'
import { messageBlocksSlice } from '@renderer/store/messageBlock'
import { newMessagesActions } from '@renderer/store/newMessage'
import { bumpGeneration, publishResidentComplete } from '@renderer/store/residentRegistry'
import type * as LogicalPayloadModule from '@shared/chatDb/logicalPayload'
import { canonicalizeLogicalPayload } from '@shared/chatDb/logicalPayload'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))
vi.mock('@renderer/services/SpanManagerService', () => ({ startTrace: vi.fn(), endTrace: vi.fn() }))
vi.mock('@renderer/services/db', () => ({
  dbService: {
    appendMessage: vi.fn().mockResolvedValue(undefined),
    fetchMessagesWindow: vi.fn().mockResolvedValue({ messages: [], blocks: [], window: {} as any }),
    listSegments: vi.fn().mockResolvedValue([]),
    branchMessagesToTopic: vi.fn(),
    cloneMessagesToTopic: vi.fn(),
    updateMessageAndBlocks: vi.fn().mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} }),
    deleteMessagesWithSegments: vi.fn().mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} }),
    resetMessagesForResend: vi.fn().mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} }),
    selectAnswerMessage: vi.fn().mockResolvedValue(undefined),
    insertMessagesAfterAnchor: vi.fn().mockResolvedValue(undefined),
    updateFileCount: vi.fn().mockResolvedValue(undefined),
    getRawTopic: vi.fn().mockResolvedValue(undefined)
  }
}))
vi.mock('@renderer/hooks/useModel', () => ({ getModel: vi.fn(() => undefined) }))
vi.mock('@shared/chatDb/logicalPayload', async (importOriginal) => {
  const actual = await importOriginal<typeof LogicalPayloadModule>()
  return {
    ...actual,
    canonicalizeLogicalPayload: vi.fn(actual.canonicalizeLogicalPayload)
  }
})

function makeWindowResponse(topicId: string, ids: string[], blockContent = 'hi'): any {
  return {
    messages: ids.map((id) => ({ id, topicId, blocks: [`b-${id}`] })) as any,
    blocks: ids.map((id) => ({ id: `b-${id}`, messageId: id, type: 'main_text', content: blockContent })) as any,
    window: {
      kind: 'latest',
      completeness: 'window',
      topicId,
      anchorMessageId: null,
      requested: { limit: 10 },
      firstMessageId: ids[0] ?? null,
      lastMessageId: ids[ids.length - 1] ?? null,
      returnedCount: ids.length,
      hasMoreBefore: false,
      hasMoreAfter: false
    }
  }
}

function buildStore() {
  return configureStore({ reducer: rootReducer })
}

function seedResident(store: ReturnType<typeof buildStore>, topicId: string, messageIds = ['m1']) {
  store.dispatch(bumpGeneration(topicId))
  const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration
  store.dispatch(
    publishResidentComplete({
      topicId,
      generation: gen,
      windowResponse: makeWindowResponse(topicId, messageIds),
      segments: [] as any
    })
  )
}

/** Canonical bytes computed straight from the live projection (independent oracle). */
function oracleBytes(topicId: string, state: any): number {
  const entry = state.residentRegistry.entries[topicId]
  const messageIds: string[] = state.messages.messageIdsByTopic[topicId] ?? []
  const messages = messageIds.map((id) => state.messages.entities[id])
  const seen = new Set<string>()
  const blocks: any[] = []
  for (const m of messages) {
    const bids = m.blocks as unknown
    if (Array.isArray(bids)) {
      for (const bid of bids as unknown[]) {
        if (typeof bid !== 'string' || seen.has(bid)) continue
        blocks.push(state.messageBlocks.entities[bid])
        seen.add(bid)
      }
    }
  }
  const msgIdSet = new Set(messageIds)
  for (const b of Object.values(state.messageBlocks.entities) as any[]) {
    if (!b) continue
    const mid = b.messageId
    const bid = b.id
    if (typeof mid === 'string' && msgIdSet.has(mid) && typeof bid === 'string' && !seen.has(bid)) {
      blocks.push(b)
      seen.add(bid)
    }
  }
  const segsByTopic: string[] = state.topicSegments.segmentsByTopic[topicId] ?? []
  const segments = segsByTopic.map((sid) => state.topicSegments.segments.entities[sid])
  return canonicalizeLogicalPayload({
    topicId,
    messages,
    blocks,
    segments,
    completeness: { chatData: !!entry.chatData, segments: !!entry.segments, residentTopic: !!entry.residentTopic },
    applicabilityGeneration: entry.applicabilityGeneration ?? 0
  }).byteLength
}

const NOW = 1_700_000_000_000
const canonSpy = vi.mocked(canonicalizeLogicalPayload)

function primeTwoTopics(store: ReturnType<typeof buildStore>) {
  seedResident(store, 't-a', ['m-a1'])
  seedResident(store, 't-b', ['m-b1'])
  retention.startResidentRetention(store as any)
  store.dispatch(newMessagesActions.setCurrentTopicId(null as any))
  retention.setRetentionLastAccessForTests('t-a', NOW - 1000)
  retention.setRetentionLastAccessForTests('t-b', NOW - 1000)
  // Prime both byte caches through the real subscriber/enforce path (no victims expected).
  expect(retention.enforceRetention(NOW, store as any)).toEqual([])
  expect(retention.__test_getByteCacheMap().has('t-a')).toBe(true)
  expect(retention.__test_getByteCacheMap().has('t-b')).toBe(true)
  canonSpy.mockClear()
}

describe('S5 residentRetention metering — cross-topic isolation with exact canonical bytes', () => {
  beforeEach(() => {
    retention.resetRetentionForTests()
    retention.resetResidentRetentionDiagnosticsForTests()
    retention.stopResidentRetention()
    ;(globalThis as any).window = (globalThis as any).window ?? {}
    vi.clearAllMocks()
  })

  it('local change to A does not re-canonicalize B at enforce; B bytes stay exact', () => {
    const store = buildStore()
    primeTwoTopics(store)
    const bBytesBefore = retention.__test_getByteCacheMap().get('t-b')?.bytes
    expect(bBytesBefore).toBe(oracleBytes('t-b', store.getState()))
    canonSpy.mockClear()

    // Local mutation of A only: replace A's block entity (same generation).
    store.dispatch(
      messageBlocksSlice.actions.upsertOneBlock({
        id: 'b-m-a1',
        messageId: 'm-a1',
        type: 'main_text',
        content: 'A changed locally',
        status: 'success',
        createdAt: new Date().toISOString()
      } as any)
    )
    expect(retention.enforceRetention(NOW, store as any)).toEqual([])

    const bCalls = canonSpy.mock.calls.filter(([input]) => (input as any).topicId === 't-b')
    expect(bCalls).toHaveLength(0)
    // A's own bytes must reflect the new content exactly (recomputed once).
    expect(retention.__test_getByteCacheMap().get('t-a')?.bytes).toBe(oracleBytes('t-a', store.getState()))
    expect(retention.__test_getByteCacheMap().get('t-b')?.bytes).toBe(bBytesBefore)
    retention.stopResidentRetention()
  })

  it('same-generation replacement of B entity (same ID, new object) is detected at enforce', () => {
    const store = buildStore()
    primeTwoTopics(store)
    const stateBefore = store.getState() as any
    const oldEntity = stateBefore.messageBlocks.entities['b-m-b1']
    store.dispatch(
      messageBlocksSlice.actions.upsertOneBlock({
        ...oldEntity,
        content: 'B replaced in same generation, much longer content here'
      })
    )
    const stateAfter = store.getState() as any
    expect(stateAfter.messageBlocks.entities['b-m-b1']).not.toBe(oldEntity)
    expect(retention.enforceRetention(NOW, store as any)).toEqual([])
    expect(retention.__test_getByteCacheMap().get('t-b')?.bytes).toBe(oracleBytes('t-b', stateAfter))
    retention.stopResidentRetention()
  })

  it('new orphan block for B (messageId in B, unreferenced) fails closed: recompute rejects, B evicted, A not re-canonicalized', () => {
    const store = buildStore()
    primeTwoTopics(store)
    store.dispatch(
      messageBlocksSlice.actions.upsertOneBlock({
        id: 'b-orphan-b',
        messageId: 'm-b1',
        type: 'main_text',
        content: 'orphan payload that must be counted',
        status: 'success',
        createdAt: new Date().toISOString()
      } as any)
    )
    // Canonical bidirectional membership rejects the orphan (preserved exact
    // semantics): byte accounting fails closed and B is evicted as oversized.
    // A is untouched and must not be re-canonicalized by B's anomaly.
    canonSpy.mockClear()
    const victims = retention.enforceRetention(NOW, store as any)
    expect(victims).toContain('t-b')
    expect(victims).not.toContain('t-a')
    expect(canonSpy.mock.calls.some(([input]) => (input as any).topicId === 't-b')).toBe(true)
    expect(canonSpy.mock.calls.some(([input]) => (input as any).topicId === 't-a')).toBe(false)
    retention.stopResidentRetention()
  })

  it('missing indexed entity fails closed (oversized + evicted), never a stale small cache', () => {
    const store = buildStore()
    primeTwoTopics(store)
    store.dispatch(messageBlocksSlice.actions.removeOneBlock('b-m-b1' as any))
    const victims = retention.enforceRetention(NOW, store as any)
    expect(victims).toContain('t-b')
    expect(victims).not.toContain('t-a')
    retention.stopResidentRetention()
  })

  it('anomaly repair: entity restored after fail-closed eviction recomputes exact bytes on reload', () => {
    const store = buildStore()
    primeTwoTopics(store)
    store.dispatch(messageBlocksSlice.actions.removeOneBlock('b-m-b1' as any))
    expect(retention.enforceRetention(NOW, store as any)).toContain('t-b')
    // Repair + reload same topic id: bump + publish restores residency.
    seedResident(store, 't-b', ['m-b1'])
    // Joint publication reactivates the topic; deactivate before enforce.
    store.dispatch(newMessagesActions.setCurrentTopicId(null as any))
    retention.setRetentionLastAccessForTests('t-b', NOW - 1000)
    canonSpy.mockClear()
    expect(retention.enforceRetention(NOW, store as any)).toEqual([])
    expect(retention.__test_getByteCacheMap().get('t-b')?.bytes).toBe(oracleBytes('t-b', store.getState()))
    retention.stopResidentRetention()
  })

  it('failClosed sentinel at same generation is never trusted after repair — recomputes exact bytes', () => {
    const store = buildStore()
    primeTwoTopics(store)
    const origBlock = (store.getState() as any).messageBlocks.entities['b-m-b1']
    // Break B (missing entity) and compute directly: fail-closed sentinel is
    // cached at the SAME applicability generation, without evicting.
    store.dispatch(messageBlocksSlice.actions.removeOneBlock('b-m-b1' as any))
    const genBefore = (store.getState() as any).residentRegistry.entries['t-b'].applicabilityGeneration
    expect(retention.__test_computeBytes('t-b', store.getState())).toBe(RETENTION_MAX_BYTES + 1)
    expect(retention.__test_getByteCacheMap().get('t-b')?.failClosed).toBe(true)
    // Repair the entity in place — same generation, same id, restored object.
    store.dispatch(messageBlocksSlice.actions.upsertOneBlock(origBlock))
    expect((store.getState() as any).residentRegistry.entries['t-b'].applicabilityGeneration).toBe(genBefore)
    canonSpy.mockClear()
    // The sentinel must not be trusted as a hit: enforce re-canonicalizes B
    // and lands on the exact repaired bytes (not the oversized sentinel).
    expect(retention.enforceRetention(NOW, store as any)).toEqual([])
    expect(canonSpy.mock.calls.some(([input]) => (input as any).topicId === 't-b')).toBe(true)
    const cached = retention.__test_getByteCacheMap().get('t-b')
    expect(cached?.failClosed).toBe(false)
    expect(cached?.bytes).toBe(oracleBytes('t-b', store.getState()))
    retention.stopResidentRetention()
  })

  it('shared block entity across topics: change recomputes only the dependent topic that references it', () => {
    const store = buildStore()
    primeTwoTopics(store)
    // Make A also reference B's block id via its message (shared dependency).
    store.dispatch(
      newMessagesActions.updateMessage({
        topicId: 't-a',
        messageId: 'm-a1',
        updates: { blocks: ['b-m-a1', 'b-m-b1'] }
      } as any)
    )
    canonSpy.mockClear()
    // Replace the shared block entity — both A and B depend on it.
    const shared = (store.getState() as any).messageBlocks.entities['b-m-b1']
    store.dispatch(messageBlocksSlice.actions.upsertOneBlock({ ...shared, content: 'shared block replaced with new' }))
    // B depends on the replaced entity: it must be re-canonicalized exactly.
    // A references a block owned by B's message — canonicalize rejects that
    // contradictory membership, so A fails closed (oversized) and is evicted.
    const victims = retention.enforceRetention(NOW, store as any)
    expect(victims).toContain('t-a')
    expect(canonSpy.mock.calls.some(([input]) => (input as any).topicId === 't-b')).toBe(true)
    expect(retention.__test_getByteCacheMap().get('t-b')?.bytes).toBe(oracleBytes('t-b', store.getState()))
    retention.stopResidentRetention()
  })

  it('fail-closed byte sentinel stays exactly RETENTION_MAX_BYTES + 1', () => {
    const store = buildStore()
    seedResident(store, 't-missing-msg-s5', ['m-x1', 'm-x2'])
    retention.startResidentRetention(store as any)
    store.dispatch(newMessagesActions.setCurrentTopicId(null as any))
    retention.invalidateRetentionByteCache('t-missing-msg-s5')
    const corrupted = JSON.parse(JSON.stringify(store.getState()))
    expect(corrupted.messages.messageIdsByTopic['t-missing-msg-s5']).toContain('m-x2')
    delete corrupted.messages.entities['m-x2']
    expect(retention.__test_computeBytes('t-missing-msg-s5', corrupted)).toBe(RETENTION_MAX_BYTES + 1)
    retention.stopResidentRetention()
  })
})
