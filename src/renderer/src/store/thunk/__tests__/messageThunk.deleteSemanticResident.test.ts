/**
 * Natural-boundary delete thunk — paired follow-up meta and resident preservation.
 *
 * Proves:
 *  - executeDeleteMessagesWithDependents dispatches replaceSegmentsForTopic with
 *    meta.isDeletePairedFollowUp:true (narrowly named paired exemption)
 *  - Full authority segments are consumed
 *  - Resident remains resident, loaded becomes N-1 not []
 *  - Standalone replace still invalidates (separate store test, but thunk re-uses same slice)
 */
import { configureStore } from '@reduxjs/toolkit'
import { rootReducer } from '@renderer/store'
import {
  capturePreparedEditSelectionFreshness,
  type ResolvedPreparedEditSelection
} from '@renderer/store/editSelection'
import { bumpGeneration, publishResidentComplete } from '@renderer/store/residentRegistry'
import type { FetchMessagesWindowResponse } from '@shared/chatDb'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks } = vi.hoisted(() => ({
  mocks: {
    deleteMessagesWithDependents: vi.fn(),
    consumeFileCleanupResult: vi.fn(async () => {}),
    transferAnchorsWithAuthorityGroupKeys: vi.fn()
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('@renderer/services/db', () => ({
  dbService: { deleteMessagesWithDependents: mocks.deleteMessagesWithDependents }
}))
vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  consumeFileCleanupResult: mocks.consumeFileCleanupResult
}))
vi.mock('@renderer/services/anchorService', () => ({
  transferAnchorsWithAuthorityGroupKeys: mocks.transferAnchorsWithAuthorityGroupKeys,
  buildGroupList: vi.fn(() => []),
  transferAnchorsAfterDeletion: vi.fn()
}))
vi.mock('@renderer/store/thunk/topicSegmentThunk', () => ({ loadTopicSegmentsThunk: vi.fn() }))
vi.mock('@renderer/utils/queue', () => ({
  hasTopicPendingRequests: () => false,
  getTopicQueue: () => ({ add: vi.fn() }),
  waitForTopicQueue: vi.fn()
}))
vi.mock('@renderer/utils/abortController', () => ({ addAbortController: vi.fn() }))
vi.mock('swr', () => ({ mutate: vi.fn() }))
vi.mock('i18next', () => ({
  default: { use: vi.fn().mockReturnThis(), init: vi.fn(), t: (k: string) => k },
  t: (k: string) => k
}))

function makeWindowResponse(topicId: string, messages: Array<{ id: string }>): FetchMessagesWindowResponse {
  return {
    messages: messages as unknown as FetchMessagesWindowResponse['messages'],
    blocks: [] as unknown as FetchMessagesWindowResponse['blocks'],
    // BRANCH-9/12: publish the Main-authoritative route capability together
    // with the resident window so guarded thunks reach their DB contract.
    mutableMessageIds: messages.map((m) => m.id),
    window: {
      kind: 'latest',
      completeness: 'window',
      topicId,
      anchorMessageId: null,
      requested: { limit: 10 },
      firstMessageId: messages[0]?.id ?? null,
      lastMessageId: messages[messages.length - 1]?.id ?? null,
      returnedCount: messages.length,
      hasMoreBefore: false,
      hasMoreAfter: false
    }
  } as unknown as FetchMessagesWindowResponse
}
function makeSegment(id: string, topicId: string, mids: string[]): any {
  return {
    id,
    topicId,
    name: 'Seg',
    messageIds: mids,
    color: undefined,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sortOrder: 0,
    firstMessageId: mids[0] ?? null,
    lastMessageId: mids[mids.length - 1] ?? null,
    messageCount: mids.length
  }
}

/** Fully-formed ready proof for a group (x1/x2) that is NOT in the resident
 * window, with freshness captured from the live store state. */
function nonresidentPrepared(state: unknown, topicId: string): ResolvedPreparedEditSelection {
  const x1 = { id: 'x1', topicId, role: 'user' } as any
  const x2 = { id: 'x2', topicId, role: 'assistant', askId: 'x1' } as any
  const group = { askId: 'x1', messages: [x1, x2], startIndex: 0 }
  return {
    topicId,
    branchId: null,
    selectedGroupIds: ['x1'],
    freshness: capturePreparedEditSelectionFreshness(state as never, topicId),
    provenance: { kind: 'main-window', anchorMessageIds: ['x1'] },
    status: 'ready',
    groups: [group],
    messages: group.messages,
    selectedMessageIds: ['x1', 'x2'],
    selectedGroupIndexes: [0],
    isContiguous: true,
    blocks: [],
    predecessorGroup: null,
    predecessorMessageId: null,
    predecessorMutable: false,
    predecessorBoundary: 'unknown',
    followingGroup: null,
    followingMessageId: null,
    followingMutable: false,
    followingBoundary: 'unknown',
    mutableMessageIds: ['x1', 'x2']
  } as unknown as ResolvedPreparedEditSelection
}

function residentStore(topicId: string, segBefore: any) {
  const store = configureStore({ reducer: rootReducer })
  store.dispatch(bumpGeneration(topicId))
  const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration
  const wr = makeWindowResponse(topicId, [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }] as any)
  store.dispatch(publishResidentComplete({ topicId, generation: gen, windowResponse: wr, segments: [segBefore] }))
  return store
}
describe('delete thunk — narrow paired follow-up retains residency', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('executeDeleteMessagesWithDependents dispatches paired replace with isDeletePairedFollowUp and retains resident, N-1, authority segments', async () => {
    const topicId = 't-thunk-semantic'
    // Real store with resident
    const store = configureStore({ reducer: rootReducer })
    store.dispatch(bumpGeneration(topicId))
    const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration
    const wr = makeWindowResponse(topicId, [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }] as any)
    const segBefore = makeSegment('seg-1', topicId, ['m1', 'm2', 'm3'])
    store.dispatch(publishResidentComplete({ topicId, generation: gen, windowResponse: wr, segments: [segBefore] }))
    expect((store.getState() as any).residentRegistry.entries[topicId].residentTopic).toBe(true)
    // Need actual message entities for dispatch check: publishResidentComplete already inserted via extraReducer
    // Ensure messages are present
    const beforeIds = (store.getState() as any).messages.messageIdsByTopic[topicId]
    expect(beforeIds).toEqual(['m1', 'm2', 'm3'])

    const authoritySegments = [makeSegment('seg-1', topicId, ['m1', 'm3'])]
    const response = {
      affectedFileIds: [],
      remainingReferenceCounts: {},
      deletedMessageIds: ['m2'],
      deletedBlockIds: ['b2'],
      previousUserMessageIds: ['m1'],
      remainingUserMessageIds: ['m1', 'm3'],
      segments: authoritySegments,
      restoreGroups: [],
      segmentSnapshots: []
    }
    mocks.deleteMessagesWithDependents.mockResolvedValue(response)

    const { executeDeleteMessagesWithDependents } = await import('../messageThunk')

    const result = await executeDeleteMessagesWithDependents(store.dispatch, store.getState as any, topicId, ['m2'])

    // Thunk returned authority-derived undo parts
    expect(result.response).toBe(response)
    // Verify dispatch sequence via store state: resident retained, N-1, segments authority
    const after = store.getState() as any
    expect(after.residentRegistry.entries[topicId].residentTopic).toBe(true)
    expect(after.residentRegistry.entries[topicId].applicabilityGeneration).toBe(gen)
    expect(after.messages.messageIdsByTopic[topicId]).toEqual(['m1', 'm3'])
    expect(after.messages.messageIdsByTopic[topicId].length).toBe(2)
    // Authority segments consumed
    expect(after.topicSegments.segments.entities['seg-1'].messageIds).toEqual(['m1', 'm3'])
    // Anchors called with authority group keys on the main (null) route
    expect(mocks.transferAnchorsWithAuthorityGroupKeys).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Function),
      topicId,
      ['m1'],
      ['m1', 'm3'],
      null
    )

    // Additionally prove the dispatched replaceSegmentsForTopic action carried the narrow meta
    // Do isolated dispatch capture with mock dispatch
    const dispatchCaptures: any[] = []
    const captureDispatch = (a: any) => {
      dispatchCaptures.push(a)
      return store.dispatch(a)
    }
    // Reset store to same initial for capture
    const store2 = configureStore({ reducer: rootReducer })
    store2.dispatch(bumpGeneration(topicId))
    const gen2 = (store2.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration
    const wr2 = makeWindowResponse(topicId, [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }] as any)
    store2.dispatch(publishResidentComplete({ topicId, generation: gen2, windowResponse: wr2, segments: [segBefore] }))
    mocks.deleteMessagesWithDependents.mockResolvedValueOnce(response)
    await executeDeleteMessagesWithDependents(captureDispatch as any, store2.getState as any, topicId, ['m2'])
    const replaceAction = dispatchCaptures.find((a) => a?.type === 'topicSegments/replaceSegmentsForTopic')
    expect(replaceAction).toBeDefined()
    expect(replaceAction.meta?.isDeletePairedFollowUp).toBe(true)
  })

  it('standalone replace without paired flag still invalidates (thunk slice sanity)', async () => {
    const topicId = 't-thunk-standalone'
    const store = configureStore({ reducer: rootReducer })
    store.dispatch(bumpGeneration(topicId))
    const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration
    const wr = makeWindowResponse(topicId, [{ id: 'm1' }] as any)
    store.dispatch(
      publishResidentComplete({
        topicId,
        generation: gen,
        windowResponse: wr,
        segments: [makeSegment('seg-1', topicId, ['m1'])]
      })
    )
    const { replaceSegmentsForTopic } = await import('@renderer/store/topicSegment')
    store.dispatch(replaceSegmentsForTopic({ topicId, segments: [makeSegment('seg-1', topicId, ['m1', 'm2'])] }) as any)
    const after = store.getState() as any
    expect(after.residentRegistry.entries[topicId].residentTopic).toBe(false)
    expect(after.residentRegistry.entries[topicId].applicabilityGeneration).toBe(gen + 1)
  })

  it('valid nonresident prepared proof reaches delete IPC exactly once', async () => {
    const topicId = 't-thunk-nonresident-delete'
    const segBefore = makeSegment('seg-1', topicId, ['m1', 'm2', 'm3'])
    const store = residentStore(topicId, segBefore)
    // The proven group is outside the resident window: legacy resident gate would fail.
    expect((store.getState() as any).messages.messageIdsByTopic[topicId]).not.toContain('x1')
    const prepared = nonresidentPrepared(store.getState(), topicId)
    mocks.deleteMessagesWithDependents.mockResolvedValue({
      affectedFileIds: [],
      remainingReferenceCounts: {},
      deletedMessageIds: ['x1', 'x2'],
      deletedBlockIds: [],
      previousUserMessageIds: ['m1'],
      remainingUserMessageIds: ['m1', 'm2', 'm3'],
      segments: [segBefore],
      restoreGroups: [],
      segmentSnapshots: []
    })
    const { executeDeleteMessagesWithDependents } = await import('../messageThunk')
    const result = await executeDeleteMessagesWithDependents(
      store.dispatch,
      store.getState as any,
      topicId,
      ['x1'],
      prepared
    )
    expect(result.response.deletedMessageIds).toEqual(['x1', 'x2'])
    expect(mocks.deleteMessagesWithDependents).toHaveBeenCalledOnce()
    expect(mocks.deleteMessagesWithDependents).toHaveBeenCalledWith(topicId, ['x1'], null)
  })

  it('stale prepared proof makes zero delete IPC', async () => {
    const topicId = 't-thunk-stale-delete'
    const segBefore = makeSegment('seg-1', topicId, ['m1', 'm2', 'm3'])
    const store = residentStore(topicId, segBefore)
    const prepared = nonresidentPrepared(store.getState(), topicId)
    // Republish the resident window: this replaces the captured loaded-array
    // and entity references, so the captured proof is stale.
    const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration
    store.dispatch(
      publishResidentComplete({
        topicId,
        generation: gen,
        windowResponse: makeWindowResponse(topicId, [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }] as any),
        segments: [segBefore]
      })
    )
    mocks.deleteMessagesWithDependents.mockResolvedValue({
      affectedFileIds: [],
      remainingReferenceCounts: {},
      deletedMessageIds: ['x1', 'x2'],
      deletedBlockIds: [],
      previousUserMessageIds: ['m1'],
      remainingUserMessageIds: ['m1', 'm2', 'm3'],
      segments: [segBefore],
      restoreGroups: [],
      segmentSnapshots: []
    })
    const { executeDeleteMessagesWithDependents } = await import('../messageThunk')
    await expect(
      executeDeleteMessagesWithDependents(store.dispatch, store.getState as any, topicId, ['x1'], prepared)
    ).rejects.toThrow(/Prepared edit selection is (stale|unavailable)/)
    expect(mocks.deleteMessagesWithDependents).not.toHaveBeenCalled()
  })
})
