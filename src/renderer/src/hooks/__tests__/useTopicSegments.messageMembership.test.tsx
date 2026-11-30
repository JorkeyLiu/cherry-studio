/**
 * Shared per-topic membership index (`selectSegmentMembershipIndex` /
 * `selectMessageSegmentId`) — the narrow read the message header uses instead
 * of subscribing to the topic's whole loaded id list.
 *
 * Pins three things:
 * - the index resolves overlap by the SAME rule as `isMessageInSegment` (the
 *   first segment in authority catalog order owns the message),
 * - a message in no group (or in an unknown topic) fails closed to `null`,
 * - one derivation is shared and it is NOT rebuilt by a publication that leaves
 *   the segment catalog untouched: an ordinary append rewrites
 *   `messages.messageIdsByTopic` with a new array, which this projection never
 *   reads.
 */
import { configureStore } from '@reduxjs/toolkit'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), silly: vi.fn() }) }
}))

vi.mock('@renderer/services/db', () => ({
  dbService: {
    upsertSegment: vi.fn(),
    updateSegmentMetadata: vi.fn(),
    replaceSegmentMembership: vi.fn(),
    deleteSegment: vi.fn(),
    listSegments: vi.fn()
  }
}))

vi.mock('@renderer/utils/topicSegmentColor', () => ({
  getSegmentColor: (id: string) => `color-${id}`
}))

import { rootReducer } from '@renderer/store'
import { newMessagesActions } from '@renderer/store/newMessage'
import { removeSegment, replaceSegmentsForTopic } from '@renderer/store/topicSegment'
import type { TopicSegment } from '@renderer/types/topicSegment'

import { getSegmentFirstMessageIndex, selectMessageSegmentId, selectSegmentMembershipIndex } from '../useTopicSegments'

function makeStore() {
  return configureStore({ reducer: rootReducer })
}

function seg(id: string, sortOrder: number, messageIds: string[], topicId = 't1'): TopicSegment {
  return {
    id,
    topicId,
    name: id,
    messageIds: [...messageIds],
    color: `color-${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sortOrder,
    firstMessageId: messageIds[0] ?? null,
    lastMessageId: messageIds[messageIds.length - 1] ?? null,
    messageCount: messageIds.length
  }
}

function appendMessage(store: ReturnType<typeof makeStore>, topicId: string, id: string) {
  store.dispatch(
    newMessagesActions.applyAppendAcknowledgment({
      topicId,
      route: null,
      message: { id } as never,
      createdMessageIds: [id],
      mutableMessageIds: [id]
    })
  )
}

describe('shared segment membership index', () => {
  it('resolves overlap by authority catalog order, exactly like isMessageInSegment', () => {
    const store = makeStore()
    store.dispatch(
      replaceSegmentsForTopic({
        topicId: 't1',
        segments: [seg('seg-late', 1, ['m2', 'm3']), seg('seg-first', 0, ['m1', 'm2'])]
      })
    )

    // Both groups contain m2; the earliest catalog entry owns it, the rule
    // `isMessageInSegment`'s `find` applies over the same ordered projection.
    expect(selectMessageSegmentId(store.getState(), 't1', 'm2')).toBe('seg-first')
    expect(selectMessageSegmentId(store.getState(), 't1', 'm3')).toBe('seg-late')
    expect(selectMessageSegmentId(store.getState(), 't1', 'm1')).toBe('seg-first')
  })

  it('fails closed to null for a message in no group and for an unknown topic', () => {
    const store = makeStore()
    store.dispatch(replaceSegmentsForTopic({ topicId: 't1', segments: [seg('seg-1', 0, ['m1'])] }))

    expect(selectMessageSegmentId(store.getState(), 't1', 'm9')).toBeNull()
    expect(selectMessageSegmentId(store.getState(), 't1', '')).toBeNull()
    expect(selectMessageSegmentId(store.getState(), 'known-but-empty', 'm1')).toBeNull()
    expect(selectSegmentMembershipIndex(store.getState(), 'known-but-empty').size).toBe(0)
  })

  it('shares one derivation per (catalog, id list) and is not rebuilt by an append', () => {
    const store = makeStore()
    store.dispatch(replaceSegmentsForTopic({ topicId: 't1', segments: [seg('seg-1', 0, ['m1', 'm2'])] }))

    const first = selectSegmentMembershipIndex(store.getState(), 't1')
    // A second read (a second header asking) is the same projection, not a
    // fresh index build.
    expect(selectSegmentMembershipIndex(store.getState(), 't1')).toBe(first)
    expect(selectMessageSegmentId(store.getState(), 't1', 'm1')).toBe('seg-1')

    const idsBefore = store.getState().messages.messageIdsByTopic['t1'] ?? []
    appendMessage(store, 't1', 'm3')
    const idsAfter = store.getState().messages.messageIdsByTopic['t1']
    // The append is the real new-array publication the header used to
    // subscribe to; the membership projection keeps its identity.
    expect(idsAfter).toEqual([...idsBefore, 'm3'])
    expect(idsAfter).not.toBe(idsBefore)
    expect(selectSegmentMembershipIndex(store.getState(), 't1')).toBe(first)
    expect(selectMessageSegmentId(store.getState(), 't1', 'm3')).toBeNull()
    expect(selectMessageSegmentId(store.getState(), 't1', 'm1')).toBe('seg-1')
  })

  it('re-derives after membership create, replacement and removal', () => {
    const store = makeStore()
    store.dispatch(replaceSegmentsForTopic({ topicId: 't1', segments: [seg('seg-1', 0, ['m1', 'm2'])] }))
    expect(selectMessageSegmentId(store.getState(), 't1', 'm4')).toBeNull()

    store.dispatch(replaceSegmentsForTopic({ topicId: 't1', segments: [seg('seg-1', 0, ['m2', 'm4'])] }))
    expect(selectMessageSegmentId(store.getState(), 't1', 'm1')).toBeNull()
    expect(selectMessageSegmentId(store.getState(), 't1', 'm4')).toBe('seg-1')

    store.dispatch(removeSegment('seg-1'))
    expect(selectMessageSegmentId(store.getState(), 't1', 'm4')).toBeNull()
    expect(selectSegmentMembershipIndex(store.getState(), 't1').size).toBe(0)
  })

  it('keeps the retained loaded-local helper semantics (unrelated to the index)', () => {
    const indexMap = new Map([
      ['m2', 3],
      ['m3', 4]
    ])
    expect(getSegmentFirstMessageIndex(['m1', 'm2'], indexMap)).toBe(3)
    expect(getSegmentFirstMessageIndex(['m9'], indexMap)).toBe(Infinity)
  })
})
