import { clearAllContextClosureCache, resetAllClosureStateForTests } from '@renderer/services/contextClosure'
import {
  invalidateTopicsDeletion,
  resetAllDeletionGenerationsForTests
} from '@renderer/services/topicDeletionInvalidation'
import store from '@renderer/store'
import { removeManyBlocks, upsertManyBlocks } from '@renderer/store/messageBlock'
import { newMessagesActions } from '@renderer/store/newMessage'
import { beforeEach, describe, expect, it } from 'vitest'

function msg(id: string, topicId: string, blocks: string[] = []): any {
  return { id, topicId, role: 'user', content: id, status: 'success', blocks }
}
function block(id: string, messageId: string): any {
  return { id, messageId, type: 'main_text', content: id, status: 'success' }
}

function messageKeys(): string[] {
  return Object.keys(store.getState().messages.entities).sort()
}
function blockKeys(): string[] {
  return Object.keys(store.getState().messageBlocks.entities).sort()
}
function expectBlockIdsEntitiesSynced(): void {
  expect([...store.getState().messageBlocks.ids].sort()).toEqual(blockKeys())
}

describe('topicDeletion hard purge — shared stable IDs and reverse-only blocks', () => {
  beforeEach(() => {
    resetAllDeletionGenerationsForTests()
    resetAllClosureStateForTests()
    clearAllContextClosureCache()
    const state = store.getState()
    for (const tid of Object.keys(state.messages.messageIdsByTopic)) {
      const mids = state.messages.messageIdsByTopic[tid]
      if (mids?.length) store.dispatch(newMessagesActions.removeMessages({ topicId: tid, messageIds: mids }))
      store.dispatch(newMessagesActions.setTopicLoading({ topicId: tid, loading: false }))
      store.dispatch(newMessagesActions.setTopicFulfilled({ topicId: tid, fulfilled: false }))
    }
    const blockIds = Object.keys(store.getState().messageBlocks.entities)
    if (blockIds.length) store.dispatch(removeManyBlocks(blockIds))
  })

  it('keeps the message entity and reverse-only block of a stable ID another loaded topic still lists', () => {
    const tDel = 'ts-del'
    const tKeep = 'ts-keep'
    // The deleted topic lists `shared-m` too; neither topic's message row
    // carries the block list (partial projection) — only `block.messageId`
    // proves ownership of `b-shared`.
    store.dispatch(
      newMessagesActions.messagesReceived({
        topicId: tDel,
        messages: [msg('del-1', tDel, ['b-del']), msg('shared-m', tDel, [])]
      })
    )
    store.dispatch(
      newMessagesActions.messagesReceived({
        topicId: tKeep,
        messages: [msg('keep-1', tKeep, ['b-keep']), msg('shared-m', tKeep, [])]
      })
    )
    store.dispatch(
      upsertManyBlocks([block('b-del', 'del-1'), block('b-keep', 'keep-1'), block('b-shared', 'shared-m')])
    )

    const keepListingBefore = store.getState().messages.messageIdsByTopic[tKeep]
    invalidateTopicsDeletion([tDel])

    // Deleted-topic-exclusive row and its block leave the projection.
    expect(store.getState().messages.entities['del-1']).toBeUndefined()
    expect(store.getState().messageBlocks.entities['b-del']).toBeUndefined()
    expect(store.getState().messages.messageIdsByTopic[tDel] ?? []).toEqual([])
    // Shared stable ID: still listed by the surviving topic, so its entity and
    // its reverse-only block stay.
    expect(store.getState().messages.entities['shared-m']).toBeTruthy()
    expect(store.getState().messageBlocks.entities['b-shared']).toBeTruthy()
    expect(store.getState().messages.entities['keep-1']).toBeTruthy()
    expect(store.getState().messageBlocks.entities['b-keep']).toBeTruthy()
    // Non-target references are untouched.
    expect(store.getState().messages.messageIdsByTopic[tKeep]).toBe(keepListingBefore as any)
    expectBlockIdsEntitiesSynced()
  })

  it('reclaims a stable ID and its reverse-only block once every loaded topic listing it is purged', () => {
    const tDelA = 'ts-del-a'
    const tDelB = 'ts-del-b'
    const tKeep = 'ts-keep-2'
    store.dispatch(
      newMessagesActions.messagesReceived({
        topicId: tDelA,
        messages: [msg('a-1', tDelA, ['b-a']), msg('shared-multi', tDelA, [])]
      })
    )
    store.dispatch(
      newMessagesActions.messagesReceived({
        topicId: tDelB,
        messages: [msg('b-1', tDelB, ['b-b']), msg('shared-multi', tDelB, [])]
      })
    )
    store.dispatch(newMessagesActions.messagesReceived({ topicId: tKeep, messages: [msg('k-1', tKeep, ['b-k'])] }))
    store.dispatch(
      upsertManyBlocks([
        block('b-a', 'a-1'),
        block('b-b', 'b-1'),
        block('b-k', 'k-1'),
        block('b-shared-multi', 'shared-multi')
      ])
    )

    invalidateTopicsDeletion([tDelA, tDelB])

    // No loaded topic lists `shared-multi` any more: row and reverse-only block
    // are reclaimed by the same derivation as the single-victim case.
    expect(store.getState().messages.entities['shared-multi']).toBeUndefined()
    expect(store.getState().messageBlocks.entities['b-shared-multi']).toBeUndefined()
    expect(store.getState().messages.entities['a-1']).toBeUndefined()
    expect(store.getState().messages.entities['b-1']).toBeUndefined()
    expect(store.getState().messageBlocks.entities['b-a']).toBeUndefined()
    expect(store.getState().messageBlocks.entities['b-b']).toBeUndefined()
    // Surviving topic untouched, ids/entities still synced.
    expect(messageKeys()).toEqual(['k-1'])
    expect(blockKeys()).toEqual(['b-k'])
    expectBlockIdsEntitiesSynced()
  })

  it('leaves a surviving topic listing intact while purging two deleted topics', () => {
    const tDelA = 'ts-del-a2'
    const tDelB = 'ts-del-b2'
    const tKeep = 'ts-keep-3'
    store.dispatch(newMessagesActions.messagesReceived({ topicId: tDelA, messages: [msg('a2-1', tDelA, ['b-a2'])] }))
    store.dispatch(newMessagesActions.messagesReceived({ topicId: tDelB, messages: [msg('b2-1', tDelB, ['b-b2'])] }))
    store.dispatch(
      newMessagesActions.messagesReceived({
        topicId: tKeep,
        messages: [msg('k2-1', tKeep, ['b-k2']), msg('k2-2', tKeep, [])]
      })
    )
    store.dispatch(upsertManyBlocks([block('b-a2', 'a2-1'), block('b-b2', 'b2-1'), block('b-k2', 'k2-1')]))

    const keepListingBefore = store.getState().messages.messageIdsByTopic[tKeep]
    invalidateTopicsDeletion([tDelA, tDelB])

    expect(store.getState().messages.messageIdsByTopic[tKeep]).toBe(keepListingBefore)
    expect(messageKeys()).toEqual(['k2-1', 'k2-2'])
    expect(blockKeys()).toEqual(['b-k2'])
    expectBlockIdsEntitiesSynced()
  })
})
