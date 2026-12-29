/**
 * Local joint-publication contract — real rootReducer/store, no transport.
 *
 * Observable local behavior after the cross-window action sync chain was
 * removed: one joint dispatch installs messages/messageBlocks/topicSegments/
 * residentRegistry atomically (a single subscriber notification already sees
 * all four slices consistent), a stale-generation joint payload is rejected
 * as a whole (state identity preserved), and the paired delete-ack catalog
 * install preserves residency with no transient blank projection.
 */
import { configureStore } from '@reduxjs/toolkit'
import { rootReducer } from '@renderer/store'
import { selectWindowBoundary } from '@renderer/store/__tests__/helpers/windowCompleteness'
import { newMessagesActions } from '@renderer/store/newMessage'
import { bumpGeneration, publishResidentComplete } from '@renderer/store/residentRegistry'
import { replaceSegmentsForTopic } from '@renderer/store/topicSegment'
import type { FetchMessagesWindowResponse } from '@shared/chatDb'
import { beforeEach, describe, expect, it } from 'vitest'

function makeWindowResponse(topicId: string, ids: string[]): FetchMessagesWindowResponse {
  return {
    messages: ids.map((id) => ({ id, topicId, blocks: [] })) as unknown as FetchMessagesWindowResponse['messages'],
    blocks: ids.map((id) => ({
      id: `block-${id}`,
      messageId: id,
      type: 'main_text',
      content: 'hi'
    })) as unknown as FetchMessagesWindowResponse['blocks'],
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
  } as unknown as FetchMessagesWindowResponse
}

function makeSegment(id: string, topicId: string, messageIds: string[]): any {
  return {
    id,
    topicId,
    name: 'Seg',
    messageIds,
    color: undefined,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sortOrder: 0,
    firstMessageId: messageIds[0] ?? null,
    lastMessageId: messageIds[messageIds.length - 1] ?? null,
    messageCount: messageIds.length
  }
}

describe('local joint publication contract (real rootReducer)', () => {
  let store: ReturnType<typeof configureStore>

  beforeEach(() => {
    store = configureStore({ reducer: rootReducer })
  })

  function establish(topicId: string, ids: string[], segments: any[]): number {
    store.dispatch(bumpGeneration(topicId))
    const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration as number
    store.dispatch(
      publishResidentComplete({ topicId, generation: gen, windowResponse: makeWindowResponse(topicId, ids), segments })
    )
    return gen
  }

  it('one joint dispatch: a single subscriber notification already sees all four slices consistent', () => {
    const topicId = 't-joint-local'
    store.dispatch(bumpGeneration(topicId))
    const gen = (store.getState() as any).residentRegistry.entries[topicId].applicabilityGeneration as number

    const snapshots: any[] = []
    const unsubscribe = store.subscribe(() => {
      snapshots.push(
        (store.getState() as any).residentRegistry.entries[topicId] ? structuredClone(store.getState()) : null
      )
    })
    store.dispatch(
      publishResidentComplete({
        topicId,
        generation: gen,
        windowResponse: makeWindowResponse(topicId, ['m-1', 'm-2']),
        segments: [makeSegment('seg-joint', topicId, ['m-1'])]
      })
    )
    unsubscribe()

    // Exactly one notification for the joint dispatch — no intermediate frame
    // where some slices are installed and others are not.
    expect(snapshots.length).toBe(1)
    const seen = snapshots[0]
    expect(seen.messages.messageIdsByTopic[topicId]).toEqual(['m-1', 'm-2'])
    expect(seen.messageBlocks.entities['block-m-1']).toBeDefined()
    expect(seen.topicSegments.segmentsByTopic[topicId]).toEqual(['seg-joint'])
    expect(seen.residentRegistry.entries[topicId].residentTopic).toBe(true)
    expect(selectWindowBoundary(topicId, store)).toEqual({
      hasMoreBefore: false,
      hasMoreAfter: false,
      route: null,
      oldestMessageId: 'm-1',
      newestMessageId: 'm-2'
    })
  })

  it('stale-generation joint payload is rejected as a whole (state identity preserved)', () => {
    const topicId = 't-joint-stale'
    establish(topicId, ['m-1'], [makeSegment('seg-1', topicId, ['m-1'])])
    const before = store.getState()

    store.dispatch(
      publishResidentComplete({
        topicId,
        generation: 999,
        windowResponse: makeWindowResponse(topicId, ['m-stale']),
        segments: [makeSegment('seg-stale', topicId, ['m-stale'])]
      })
    )

    expect(store.getState()).toBe(before)
    const after = store.getState() as any
    expect(after.messages.entities['m-stale']).toBeUndefined()
    expect(after.topicSegments.segments.entities['seg-stale']).toBeUndefined()
    expect(after.messages.messageIdsByTopic[topicId]).toEqual(['m-1'])
  })

  it('paired delete-ack install preserves catalog/residency with no transient blank observed', () => {
    const topicId = 't-joint-delete'
    const gen = establish(topicId, ['m-1', 'm-2', 'm-3'], [makeSegment('seg-1', topicId, ['m-1', 'm-2', 'm-3'])])

    const observed: Array<{ resident: boolean; ids: string[] | undefined }> = []
    const unsubscribe = store.subscribe(() => {
      const s = store.getState() as any
      observed.push({
        resident: !!s.residentRegistry.entries[topicId]?.residentTopic,
        ids: s.messages.messageIdsByTopic[topicId] as string[] | undefined
      })
    })
    store.dispatch(newMessagesActions.removeMessages({ topicId, messageIds: ['m-2'] }))
    store.dispatch({
      ...replaceSegmentsForTopic({ topicId, segments: [makeSegment('seg-1', topicId, ['m-1', 'm-3'])] }),
      meta: { isDeletePairedFollowUp: true }
    } as any)
    unsubscribe()

    // Every observed frame after the delete keeps a defined N-1 projection.
    expect(observed.length).toBeGreaterThan(0)
    for (const frame of observed) {
      expect(frame.resident).toBe(true)
      expect(frame.ids).toBeDefined()
      expect(frame.ids).not.toEqual([])
    }
    const after = store.getState() as any
    expect(after.residentRegistry.entries[topicId].applicabilityGeneration).toBe(gen)
    expect(after.messages.messageIdsByTopic[topicId]).toEqual(['m-1', 'm-3'])
    expect(after.topicSegments.segments.entities['seg-1'].messageIds).toEqual(['m-1', 'm-3'])
  })
})
