/**
 * Paired delete-ack dedup: an identical catalog receive / window completeness
 * is not committed twice; a differing paired catalog still applies locally
 * without invalidating residency. Real store modules, no mocks.
 */
import { configureStore } from '@reduxjs/toolkit'
import { rootReducer } from '@renderer/store'
import { selectWindowBoundary } from '@renderer/store/__tests__/helpers/windowCompleteness'
import { bumpGeneration, publishResidentComplete } from '@renderer/store/residentRegistry'
import { replaceSegmentsForTopic } from '@renderer/store/topicSegment'
import { describe, expect, it } from 'vitest'

function makeWindowResponse(topicId: string, ids: string[]) {
  const messages = ids.map((id) => ({ id, topicId, blocks: [] }))
  return {
    messages,
    blocks: [],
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
  } as any
}

describe('paired catalog dedup', () => {
  it('identical paired catalog keeps state reference; differing paired catalog applies', () => {
    const store = configureStore({ reducer: rootReducer })
    const topicId = 't-dedup'
    store.dispatch(bumpGeneration(topicId))
    const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration as number
    const wr: any = makeWindowResponse(topicId, ['m-1'])
    const seg: any = {
      id: 'seg-1',
      topicId,
      name: 'Seg',
      messageIds: ['m-1'],
      createdAt: '2026-09-15T00:00:00.000Z',
      updatedAt: '2026-09-15T00:00:00.000Z',
      sortOrder: 0,
      firstMessageId: 'm-1',
      lastMessageId: 'm-1',
      messageCount: 1
    }
    store.dispatch(publishResidentComplete({ topicId, generation: gen, windowResponse: wr, segments: [seg] }))
    expect(selectWindowBoundary(topicId, store)).toEqual({
      hasMoreBefore: false,
      hasMoreAfter: false,
      route: null,
      oldestMessageId: 'm-1',
      newestMessageId: 'm-1'
    })
    const beforeState = store.getState()
    const beforeIdsRef = (beforeState as any).topicSegments.segmentsByTopic[topicId]
    store.dispatch({
      ...replaceSegmentsForTopic({ topicId, segments: [{ ...seg }] }),
      meta: { isDeletePairedFollowUp: true }
    } as any)
    const afterIdentical = store.getState()
    expect(afterIdentical).toBe(beforeState)
    expect((afterIdentical as any).topicSegments.segmentsByTopic[topicId]).toBe(beforeIdsRef)
    const firstCompleteness = selectWindowBoundary(topicId, store)
    store.dispatch(publishResidentComplete({ topicId, generation: gen, windowResponse: wr, segments: [{ ...seg }] }))
    // Same-value publication keeps the retained boundary reference (no spurious change).
    expect(selectWindowBoundary(topicId, store)).toBe(firstCompleteness)

    const seg2 = { ...seg, id: 'seg-2', messageIds: ['m-1'] }
    store.dispatch({
      ...replaceSegmentsForTopic({ topicId, segments: [seg, seg2] }),
      meta: { isDeletePairedFollowUp: true }
    } as any)
    const afterDiff = store.getState() as any
    expect(afterDiff.topicSegments.segmentsByTopic[topicId]).toEqual(['seg-1', 'seg-2'])
    expect(afterDiff.residentRegistry.entries[topicId].residentTopic).toBe(true)
  })

  it('identical window completeness write keeps the stored boundary reference', () => {
    const store = configureStore({ reducer: rootReducer })
    const topicId = 't-wc'
    store.dispatch(bumpGeneration(topicId))
    const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration as number
    const wr: any = makeWindowResponse(topicId, ['m-1'])
    store.dispatch(publishResidentComplete({ topicId, generation: gen, windowResponse: wr, segments: [] }))
    const first = selectWindowBoundary(topicId, store)
    expect(first).toEqual({
      hasMoreBefore: false,
      hasMoreAfter: false,
      route: null,
      oldestMessageId: 'm-1',
      newestMessageId: 'm-1'
    })
    store.dispatch(publishResidentComplete({ topicId, generation: gen, windowResponse: wr, segments: [] }))
    expect(selectWindowBoundary(topicId, store)).toBe(first)
  })
})
