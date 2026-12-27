/**
 * Atomic single-append row + block projection (one dispatch, two slices).
 *
 * Verifies the `rootReducer` cross-slice patch for
 * `newMessages/applyAppendAcknowledgment` with a non-empty `blocks` payload:
 * - one dispatch installs the loaded row + capability AND its blocks;
 * - empty/absent blocks stay a row-only commit (zero block writes);
 * - a stale route changes nothing in either slice (dual zero-change);
 * - duplicate replay never duplicates the row and keeps blocks idempotent;
 * - a block addressed to another message fails the block patch closed
 *   (the row still commits);
 * - the block patch inherits the `upsertManyBlocks` stale-status filter
 *   (a terminal SUCCESS row is never revived by a stale PENDING replay).
 */
import { configureStore } from '@reduxjs/toolkit'
import { rootReducer } from '@renderer/store'
import { upsertManyBlocks } from '@renderer/store/messageBlock'
import { newMessagesActions } from '@renderer/store/newMessage'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('@renderer/services/db', () => ({
  dbService: {}
}))
vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  consumeFileCleanupResult: vi.fn(async () => {})
}))
vi.mock('@renderer/services/anchorService', () => ({
  transferAnchorsWithAuthorityGroupKeys: vi.fn(),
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

const msg = (id: string): Message => ({ id, topicId: 't1' }) as unknown as Message

const block = (id: string, messageId: string, status: MessageBlockStatus = MessageBlockStatus.SUCCESS): MessageBlock =>
  ({
    id,
    messageId,
    type: MessageBlockType.MAIN_TEXT,
    content: 'hi',
    status,
    createdAt: new Date().toISOString()
  }) as unknown as MessageBlock

function ackPayload(messageId: string, blocks?: MessageBlock[]) {
  return {
    topicId: 't1',
    route: null,
    message: msg(messageId),
    createdMessageIds: [messageId],
    mutableMessageIds: [messageId],
    ...(blocks !== undefined ? { blocks } : {})
  }
}

describe('applyAppendAcknowledgment atomic blocks (rootReducer)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('installs row + capability + blocks in one dispatch', () => {
    const store = configureStore({ reducer: rootReducer })
    store.dispatch(newMessagesActions.applyAppendAcknowledgment(ackPayload('u1', [block('b1', 'u1')]) as never))
    const s = store.getState() as any
    expect(s.messages.messageIdsByTopic['t1']).toEqual(['u1'])
    expect(s.messages.entities['u1']?.id).toBe('u1')
    expect(s.messages.mutableRouteByTopic['t1']).toBeNull()
    expect(s.messages.mutableMessageIdsByTopic['t1']).toEqual(['u1'])
    expect(s.messageBlocks.entities['b1']?.messageId).toBe('u1')
    expect(s.messageBlocks.ids).toContain('b1')
  })

  it('row-only commit writes no blocks when blocks are absent or empty', () => {
    const store = configureStore({ reducer: rootReducer })
    store.dispatch(newMessagesActions.applyAppendAcknowledgment(ackPayload('u1') as never))
    store.dispatch(newMessagesActions.applyAppendAcknowledgment(ackPayload('u2', []) as never))
    const s = store.getState() as any
    expect(s.messages.messageIdsByTopic['t1']).toEqual(['u1', 'u2'])
    expect(s.messageBlocks.ids).toEqual([])
  })

  it('stale route changes neither slice (dual zero-change)', () => {
    const store = configureStore({ reducer: rootReducer })
    store.dispatch(
      newMessagesActions.rebaseRouteMessages({
        topicId: 't1',
        messages: [msg('m0'), msg('c0')],
        route: 'b1',
        mutableMessageIds: ['c0']
      })
    )
    const before = store.getState()
    store.dispatch(
      newMessagesActions.applyAppendAcknowledgment({
        ...ackPayload('n1', [block('bn1', 'n1')]),
        route: 'other-branch'
      } as never)
    )
    const after = store.getState()
    expect(after).toBe(before)
    expect((after as any).messages.entities['n1']).toBeUndefined()
    expect((after as any).messages.mutableRouteByTopic['t1']).toBe('b1')
    expect((after as any).messageBlocks.entities['bn1']).toBeUndefined()
  })

  it('duplicate replay never duplicates the row and keeps blocks idempotent', () => {
    const store = configureStore({ reducer: rootReducer })
    const payload = ackPayload('u1', [block('b1', 'u1')]) as never
    store.dispatch(newMessagesActions.applyAppendAcknowledgment(payload))
    store.dispatch(newMessagesActions.applyAppendAcknowledgment(payload))
    const s = store.getState() as any
    expect(s.messages.messageIdsByTopic['t1']).toEqual(['u1'])
    expect(s.messages.mutableMessageIdsByTopic['t1']).toEqual(['u1'])
    expect(s.messageBlocks.ids.filter((id: string) => id === 'b1')).toHaveLength(1)
    expect(s.messageBlocks.entities['b1']?.messageId).toBe('u1')
  })

  it('mismatched block fails the block patch closed while the row commits', () => {
    const store = configureStore({ reducer: rootReducer })
    store.dispatch(
      newMessagesActions.applyAppendAcknowledgment(ackPayload('u1', [block('bx', 'someone-else')]) as never)
    )
    const s = store.getState() as any
    expect(s.messages.messageIdsByTopic['t1']).toEqual(['u1'])
    expect(s.messageBlocks.entities['bx']).toBeUndefined()
    expect(s.messageBlocks.ids).toEqual([])
  })

  it('block patch inherits the stale-status filter (terminal beats stale replay)', () => {
    const store = configureStore({ reducer: rootReducer })
    store.dispatch(upsertManyBlocks([block('b1', 'u1', MessageBlockStatus.SUCCESS)]))
    store.dispatch(
      newMessagesActions.applyAppendAcknowledgment(
        ackPayload('u1', [block('b1', 'u1', MessageBlockStatus.PENDING)]) as never
      )
    )
    const s = store.getState() as any
    expect(s.messages.messageIdsByTopic['t1']).toEqual(['u1'])
    expect(s.messageBlocks.entities['b1']?.status).toBe(MessageBlockStatus.SUCCESS)
  })
})
