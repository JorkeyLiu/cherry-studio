/**
 * Loaded-projection semantic/type barrier — focused selector/hook regression.
 *
 * Ordinary renderer Redux message data is a bounded loaded projection of the
 * resident topic, never the whole topic. These tests pin the explicit API
 * against REAL reducers (messages + residentRegistry + messageBlocks):
 *
 * - `undefined` when the topic is not a complete resident projection or
 *   `messageIdsByTopic[topicId]` is absent; a resident topic with an explicit
 *   `[]` returns a defined empty projection.
 * - Reference stability (acceptance-critical): unrelated-topic entity
 *   updates, unrelated block updates, loading/displayCount changes, and
 *   alternate-topic calls must not create new arrays/projection objects for
 *   an unchanged topic. Same-topic entity/ID changes must update.
 * - Projection discriminator (`completeness: 'loaded-projection'`) and the
 *   stored-ID-ref contract.
 */

import { combineReducers, configureStore } from '@reduxjs/toolkit'
import type { RootState } from '@renderer/store'
import { messageBlocksSlice, upsertManyBlocks } from '@renderer/store/messageBlock'
import messagesReducer, {
  EMPTY_LOADED_MESSAGES,
  newMessagesActions,
  selectLoadedMessageIdsForTopic,
  selectLoadedMessagesForTopic,
  selectLoadedTopicProjection
} from '@renderer/store/newMessage'
import residentRegistryReducer, {
  bumpGeneration,
  publishResidentComplete,
  resetAllResidentRegistry,
  retentionEvict
} from '@renderer/store/residentRegistry'
import type { Message } from '@renderer/types/newMessage'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

// Hook section only: keep the real slices/selectors, but stub the heavy
// module graph of useMessageOperations (thunks/services) like the dedicated
// hook tests do. `useAppSelector` passes through to react-redux so the hooks
// subscribe to the real test store provided below.
vi.mock('@renderer/store', async () => {
  const reactRedux = await import('react-redux')
  return {
    default: { getState: () => ({}), dispatch: vi.fn() },
    useAppDispatch: () => vi.fn(),
    useAppSelector: reactRedux.useSelector
  }
})
vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({ consumeFileCleanupResult: vi.fn() }))
vi.mock('@renderer/store/thunk/messageThunk', () => ({
  appendAssistantResponseThunk: vi.fn(),
  branchMessagesToTopicThunk: vi.fn(),
  deleteSingleMessageThunk: vi.fn(),
  initiateTranslationThunk: vi.fn(),
  regenerateAssistantResponseThunk: vi.fn(),
  resendMessageThunk: vi.fn(),
  resendUserMessageWithEditThunk: vi.fn(),
  selectAnswerMessageThunk: vi.fn(),
  updateMessageAndBlocksThunk: vi.fn(),
  updateTranslationBlockThunk: vi.fn()
}))
vi.mock('@renderer/services/ClipboardService', () => ({ deleteSingleMessage: vi.fn() }))
vi.mock('@renderer/services/EventService', () => ({ EVENT_NAMES: {}, EventEmitter: { emit: vi.fn() } }))
vi.mock('@renderer/services/SpanManagerService', () => ({
  appendMessageTrace: vi.fn(),
  pauseTrace: vi.fn(),
  restartTrace: vi.fn()
}))
vi.mock('@renderer/services/TokenService', () => ({ estimateUserPromptUsage: vi.fn() }))
vi.mock('@renderer/utils/messageUtils/usage', () => ({ estimateMessageBlocksUsage: vi.fn() }))

const rootReducer = combineReducers({
  messages: messagesReducer,
  messageBlocks: messageBlocksSlice.reducer,
  residentRegistry: residentRegistryReducer
})

type TestState = ReturnType<typeof rootReducer>
const asRoot = (state: TestState): RootState => state as unknown as RootState

const makeMessage = (id: string, topicId = 'topic-a', overrides: Partial<Message> = {}): Message =>
  ({
    id,
    topicId,
    role: 'user',
    assistantId: 'assistant-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success',
    blocks: [],
    ...overrides
  }) as unknown as Message

const TOPIC_A = 'topic-a'
const TOPIC_B = 'topic-b'

/** Seed a topic via the real publication path and mark it resident. */
function seedResidentTopic(state: TestState, topicId: string, messages: Message[]): TestState {
  let next = rootReducer(state, newMessagesActions.messagesReceived({ topicId, messages }))
  next = rootReducer(next, bumpGeneration(topicId))
  const generation = next.residentRegistry.entries[topicId].applicabilityGeneration
  next = rootReducer(
    next,
    publishResidentComplete({ topicId, generation, windowResponse: { messages, blocks: [] } as never, segments: [] })
  )
  return next
}

function seedBase(): TestState {
  let state = rootReducer(undefined, { type: '@@INIT' } as never)
  state = seedResidentTopic(state, TOPIC_A, [makeMessage('a-1'), makeMessage('a-2')])
  state = seedResidentTopic(state, TOPIC_B, [makeMessage('b-1', TOPIC_B)])
  return state
}

describe('loaded projection selectors (real reducers)', () => {
  it('returns undefined when the topic is not a complete resident projection', () => {
    let state = rootReducer(undefined, { type: '@@INIT' } as never)
    // Loaded IDs exist but residency was never established.
    state = rootReducer(
      state,
      newMessagesActions.messagesReceived({ topicId: TOPIC_A, messages: [makeMessage('a-1')] })
    )
    const root = asRoot(state)
    expect(selectLoadedMessageIdsForTopic(root, TOPIC_A)).toBeUndefined()
    expect(selectLoadedMessagesForTopic(root, TOPIC_A)).toBeUndefined()
    expect(selectLoadedTopicProjection(root, TOPIC_A)).toBeUndefined()
  })

  it('returns undefined when messageIdsByTopic[topicId] is absent despite residency', () => {
    const seeded = seedBase()
    // Synthetic: residency holds but the topic has no loaded ID list.
    const state: TestState = {
      ...seeded,
      messages: { ...seeded.messages, messageIdsByTopic: { ...seeded.messages.messageIdsByTopic } }
    }
    delete state.messages.messageIdsByTopic[TOPIC_A]
    const root = asRoot(state)
    expect(selectLoadedMessageIdsForTopic(root, TOPIC_A)).toBeUndefined()
    expect(selectLoadedMessagesForTopic(root, TOPIC_A)).toBeUndefined()
    expect(selectLoadedTopicProjection(root, TOPIC_A)).toBeUndefined()
  })

  it('returns a defined empty projection for a resident topic with explicit []', () => {
    let state = rootReducer(undefined, { type: '@@INIT' } as never)
    state = seedResidentTopic(state, TOPIC_A, [])
    const root = asRoot(state)
    const ids = selectLoadedMessageIdsForTopic(root, TOPIC_A)
    const messages = selectLoadedMessagesForTopic(root, TOPIC_A)
    const projection = selectLoadedTopicProjection(root, TOPIC_A)
    expect(ids).toBeDefined()
    expect(ids).toHaveLength(0)
    expect(ids).toBe(state.messages.messageIdsByTopic[TOPIC_A])
    expect(messages).toBeDefined()
    expect(messages).toBe(EMPTY_LOADED_MESSAGES)
    expect(projection).toBeDefined()
    expect(projection!.completeness).toBe('loaded-projection')
    expect(projection!.topicId).toBe(TOPIC_A)
    expect(projection!.messageIds).toBe(state.messages.messageIdsByTopic[TOPIC_A])
    expect(projection!.messages).toBe(EMPTY_LOADED_MESSAGES)
  })

  it('exposes the stored ID ref and the projection discriminator', () => {
    const state = seedBase()
    const root = asRoot(state)
    const ids = selectLoadedMessageIdsForTopic(root, TOPIC_A)
    expect(ids).toBe(state.messages.messageIdsByTopic[TOPIC_A])
    const messages = selectLoadedMessagesForTopic(root, TOPIC_A)
    expect(messages!.map((m) => m.id)).toEqual(['a-1', 'a-2'])
    const projection = selectLoadedTopicProjection(root, TOPIC_A)
    expect(projection!.completeness).toBe('loaded-projection')
    expect(projection!.topicId).toBe(TOPIC_A)
    expect(projection!.messageIds).toBe(state.messages.messageIdsByTopic[TOPIC_A])
    expect(projection!.messages).toBe(messages)
  })

  it('returns undefined after retention eviction or generation invalidation', () => {
    const seeded = seedBase()
    const evicted = rootReducer(seeded, retentionEvict(TOPIC_A))
    const evictedRoot = asRoot(evicted)
    expect(selectLoadedMessageIdsForTopic(evictedRoot, TOPIC_A)).toBeUndefined()
    expect(selectLoadedMessagesForTopic(evictedRoot, TOPIC_A)).toBeUndefined()
    expect(selectLoadedTopicProjection(evictedRoot, TOPIC_A)).toBeUndefined()

    const invalidated = rootReducer(seeded, bumpGeneration(TOPIC_A))
    const invalidatedRoot = asRoot(invalidated)
    expect(selectLoadedMessageIdsForTopic(invalidatedRoot, TOPIC_A)).toBeUndefined()
    expect(selectLoadedMessagesForTopic(invalidatedRoot, TOPIC_A)).toBeUndefined()
    expect(selectLoadedTopicProjection(invalidatedRoot, TOPIC_A)).toBeUndefined()

    // The unrelated resident topic is unaffected by either path.
    expect(selectLoadedMessagesForTopic(evictedRoot, TOPIC_B)).toBeDefined()
    expect(selectLoadedMessagesForTopic(invalidatedRoot, TOPIC_B)).toBeDefined()
  })

  it('keeps reference stability across unrelated-topic entity updates', () => {
    const state = seedBase()
    const root = asRoot(state)
    const messagesBefore = selectLoadedMessagesForTopic(root, TOPIC_A)
    const projectionBefore = selectLoadedTopicProjection(root, TOPIC_A)
    const next = rootReducer(
      state,
      newMessagesActions.updateMessage({ topicId: TOPIC_B, messageId: 'b-1', updates: { updatedAt: '2026-02-02' } })
    )
    const nextRoot = asRoot(next)
    expect(selectLoadedMessagesForTopic(nextRoot, TOPIC_A)).toBe(messagesBefore)
    expect(selectLoadedTopicProjection(nextRoot, TOPIC_A)).toBe(projectionBefore)
  })

  it('keeps reference stability across unrelated block updates and loading/displayCount changes', () => {
    const state = seedBase()
    const root = asRoot(state)
    const messagesBefore = selectLoadedMessagesForTopic(root, TOPIC_A)
    const projectionBefore = selectLoadedTopicProjection(root, TOPIC_A)
    let next = rootReducer(state, upsertManyBlocks([{ id: 'unrelated', messageId: 'b-1' } as never]))
    next = rootReducer(next, newMessagesActions.setTopicLoading({ topicId: TOPIC_B, loading: true }))
    next = rootReducer(next, newMessagesActions.setTopicLoading({ topicId: TOPIC_A, loading: true }))
    next = rootReducer(next, newMessagesActions.setDisplayCount(42))
    const nextRoot = asRoot(next)
    expect(selectLoadedMessagesForTopic(nextRoot, TOPIC_A)).toBe(messagesBefore)
    expect(selectLoadedTopicProjection(nextRoot, TOPIC_A)).toBe(projectionBefore)
  })

  it('keeps reference stability across alternate-topic calls', () => {
    const state = seedBase()
    const root = asRoot(state)
    const aMessages = selectLoadedMessagesForTopic(root, TOPIC_A)
    const aProjection = selectLoadedTopicProjection(root, TOPIC_A)
    selectLoadedMessagesForTopic(root, TOPIC_B)
    selectLoadedTopicProjection(root, TOPIC_B)
    selectLoadedMessageIdsForTopic(root, TOPIC_B)
    expect(selectLoadedMessagesForTopic(root, TOPIC_A)).toBe(aMessages)
    expect(selectLoadedTopicProjection(root, TOPIC_A)).toBe(aProjection)
  })

  it('updates on same-topic entity and ID changes', () => {
    const state = seedBase()
    const root = asRoot(state)
    const messagesBefore = selectLoadedMessagesForTopic(root, TOPIC_A)
    const projectionBefore = selectLoadedTopicProjection(root, TOPIC_A)

    const updated = rootReducer(
      state,
      newMessagesActions.updateMessage({ topicId: TOPIC_A, messageId: 'a-1', updates: { updatedAt: '2026-03-03' } })
    )
    const updatedRoot = asRoot(updated)
    const messagesAfter = selectLoadedMessagesForTopic(updatedRoot, TOPIC_A)
    expect(messagesAfter).not.toBe(messagesBefore)
    expect(messagesAfter!.find((m) => m.id === 'a-1')!.updatedAt).toBe('2026-03-03')
    expect(selectLoadedTopicProjection(updatedRoot, TOPIC_A)).not.toBe(projectionBefore)

    const extended = rootReducer(
      updated,
      newMessagesActions.addMessage({ topicId: TOPIC_A, message: makeMessage('a-3') })
    )
    const extendedRoot = asRoot(extended)
    expect(selectLoadedMessagesForTopic(extendedRoot, TOPIC_A)).not.toBe(messagesAfter)
    expect(selectLoadedMessagesForTopic(extendedRoot, TOPIC_A)!.map((m) => m.id)).toEqual(['a-1', 'a-2', 'a-3'])
  })
})

describe('loaded projection hooks (real store)', () => {
  it('preserve undefined at the boundary and stabilize across unrelated updates', async () => {
    const { renderHook, act } = await import('@testing-library/react')
    const { Provider } = await import('react-redux')
    const { createElement } = await import('react')
    const { useLoadedTopicMessages, useLoadedTopicProjection } = await import('@renderer/hooks/useMessageOperations')
    const store = configureStore({ reducer: rootReducer, middleware: (g) => g({ serializableCheck: false }) })
    store.dispatch(newMessagesActions.messagesReceived({ topicId: TOPIC_A, messages: [makeMessage('a-1')] }))

    const wrapper = ({ children }: { children: ReactNode }) => createElement(Provider, { store, children })
    const messagesHook = renderHook(() => useLoadedTopicMessages(TOPIC_A), { wrapper })
    const projectionHook = renderHook(() => useLoadedTopicProjection(TOPIC_A), { wrapper })
    // Not resident yet: both hooks stay `undefined` at the API boundary.
    expect(messagesHook.result.current).toBeUndefined()
    expect(projectionHook.result.current).toBeUndefined()

    act(() => {
      store.dispatch(bumpGeneration(TOPIC_A))
      const generation = store.getState().residentRegistry.entries[TOPIC_A].applicabilityGeneration
      store.dispatch(
        publishResidentComplete({
          topicId: TOPIC_A,
          generation,
          windowResponse: { messages: [makeMessage('a-1')], blocks: [] } as never,
          segments: []
        })
      )
    })
    const messagesAfterResident = messagesHook.result.current
    const projectionAfterResident = projectionHook.result.current
    expect(messagesAfterResident!.map((m) => m.id)).toEqual(['a-1'])
    expect(projectionAfterResident!.completeness).toBe('loaded-projection')

    // Unrelated-topic entity update + loading change must not create new refs.
    act(() => {
      store.dispatch(newMessagesActions.messagesReceived({ topicId: TOPIC_B, messages: [makeMessage('b-1', TOPIC_B)] }))
      store.dispatch(newMessagesActions.setTopicLoading({ topicId: TOPIC_B, loading: true }))
    })
    expect(messagesHook.result.current).toBe(messagesAfterResident)
    expect(projectionHook.result.current).toBe(projectionAfterResident)
  })
})

describe('loaded projection per-topic tail-append cache', () => {
  it('reuses old element refs on pure tail append; repeated selects share refs', () => {
    const state = seedBase()
    const root = asRoot(state)
    const before = selectLoadedMessagesForTopic(root, TOPIC_A)!
    const projBefore = selectLoadedTopicProjection(root, TOPIC_A)!
    // Repeated selects on the same state share refs.
    expect(selectLoadedMessagesForTopic(root, TOPIC_A)).toBe(before)
    expect(selectLoadedTopicProjection(root, TOPIC_A)).toBe(projBefore)

    const extended = rootReducer(
      state,
      newMessagesActions.addMessage({ topicId: TOPIC_A, message: makeMessage('a-3') })
    )
    const extRoot = asRoot(extended)
    const after = selectLoadedMessagesForTopic(extRoot, TOPIC_A)!
    const projAfter = selectLoadedTopicProjection(extRoot, TOPIC_A)!
    expect(after.map((m) => m.id)).toEqual(['a-1', 'a-2', 'a-3'])
    // Old elements reused by identity; array and projection rebuilt on the stored IDs ref.
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])
    expect(after).not.toBe(before)
    expect(projAfter).not.toBe(projBefore)
    expect(projAfter.messageIds).toBe(extended.messages.messageIdsByTopic[TOPIC_A])
    expect(projAfter.messages).toBe(after)
    // Repeated selects on the new state are stable again.
    expect(selectLoadedMessagesForTopic(extRoot, TOPIC_A)).toBe(after)
    expect(selectLoadedTopicProjection(extRoot, TOPIC_A)).toBe(projAfter)
  })

  it('rebuilds on entity update but keeps untouched element refs', () => {
    const state = seedBase()
    const root = asRoot(state)
    const before = selectLoadedMessagesForTopic(root, TOPIC_A)!
    const updated = rootReducer(
      state,
      newMessagesActions.updateMessage({ topicId: TOPIC_A, messageId: 'a-1', updates: { updatedAt: '2026-03-03' } })
    )
    const after = selectLoadedMessagesForTopic(asRoot(updated), TOPIC_A)!
    expect(after).not.toBe(before)
    expect(after[0]).not.toBe(before[0])
    expect(after[0].updatedAt).toBe('2026-03-03')
    expect(after[1]).toBe(before[1])
  })

  it('rebuilds on remove and reorder with stable surviving refs', () => {
    const state = seedBase()
    const root = asRoot(state)
    const before = selectLoadedMessagesForTopic(root, TOPIC_A)!

    const removed = rootReducer(state, newMessagesActions.removeMessage({ topicId: TOPIC_A, messageId: 'a-1' }))
    const removedMessages = selectLoadedMessagesForTopic(asRoot(removed), TOPIC_A)!
    expect(removedMessages.map((m) => m.id)).toEqual(['a-2'])
    expect(removedMessages[0]).toBe(before[1])

    const reordered = rootReducer(
      state,
      newMessagesActions.reorderLoadedMessageIdsForTopic({
        topicId: TOPIC_A,
        groupMessageIds: ['a-1', 'a-2'],
        orderedMessageIds: ['a-2', 'a-1']
      })
    )
    const reorderedMessages = selectLoadedMessagesForTopic(asRoot(reordered), TOPIC_A)!
    expect(reorderedMessages.map((m) => m.id)).toEqual(['a-2', 'a-1'])
    expect(reorderedMessages[0]).toBe(before[1])
    expect(reorderedMessages[1]).toBe(before[0])
  })

  it('rebuilds on rebase to a new window', () => {
    const state = seedBase()
    const root = asRoot(state)
    const before = selectLoadedMessagesForTopic(root, TOPIC_A)!
    expect(before.map((m) => m.id)).toEqual(['a-1', 'a-2'])

    const rebased = rootReducer(
      state,
      newMessagesActions.rebaseRouteMessages({ topicId: TOPIC_A, messages: [makeMessage('a-2'), makeMessage('a-3')] })
    )
    const rebasedRoot = asRoot(rebased)
    expect(selectLoadedMessageIdsForTopic(rebasedRoot, TOPIC_A)).toEqual(['a-2', 'a-3'])
    const rebasedMessages = selectLoadedMessagesForTopic(rebasedRoot, TOPIC_A)!
    expect(rebasedMessages.map((m) => m.id)).toEqual(['a-2', 'a-3'])
    const projection = selectLoadedTopicProjection(rebasedRoot, TOPIC_A)!
    expect(projection.messageIds).toBe(rebased.messages.messageIdsByTopic[TOPIC_A])
    expect(projection.messages).toBe(rebasedMessages)
  })

  it('drops the entry on retention evict: reseed rebuilds, other topics unaffected', () => {
    const seeded = seedBase()
    const projBefore = selectLoadedTopicProjection(asRoot(seeded), TOPIC_A)!
    expect(projBefore).toBeDefined()

    const evicted = rootReducer(seeded, retentionEvict(TOPIC_A))
    const evictedRoot = asRoot(evicted)
    expect(selectLoadedMessagesForTopic(evictedRoot, TOPIC_A)).toBeUndefined()
    expect(selectLoadedTopicProjection(evictedRoot, TOPIC_A)).toBeUndefined()

    const reseeded = seedResidentTopic(evicted, TOPIC_A, [makeMessage('a-1'), makeMessage('a-2')])
    const projAfter = selectLoadedTopicProjection(asRoot(reseeded), TOPIC_A)!
    expect(projAfter).toBeDefined()
    expect(projAfter).not.toBe(projBefore)
    expect(projAfter.messages.map((m) => m.id)).toEqual(['a-1', 'a-2'])
    // The unrelated resident topic is unaffected by either path.
    expect(selectLoadedMessagesForTopic(asRoot(reseeded), TOPIC_B)!.map((m) => m.id)).toEqual(['b-1'])
  })

  it('drops all entries on residency reset: reseed rebuilds', () => {
    const seeded = seedBase()
    const projABefore = selectLoadedTopicProjection(asRoot(seeded), TOPIC_A)!
    const projBBefore = selectLoadedTopicProjection(asRoot(seeded), TOPIC_B)!

    const reset = rootReducer(seeded, resetAllResidentRegistry())
    const resetRoot = asRoot(reset)
    expect(selectLoadedMessagesForTopic(resetRoot, TOPIC_A)).toBeUndefined()
    expect(selectLoadedTopicProjection(resetRoot, TOPIC_A)).toBeUndefined()
    expect(selectLoadedMessagesForTopic(resetRoot, TOPIC_B)).toBeUndefined()

    let reseeded = seedResidentTopic(reset, TOPIC_A, [makeMessage('a-1'), makeMessage('a-2')])
    reseeded = seedResidentTopic(reseeded, TOPIC_B, [makeMessage('b-1', TOPIC_B)])
    const reseededRoot = asRoot(reseeded)
    const projAAfter = selectLoadedTopicProjection(reseededRoot, TOPIC_A)!
    const projBAfter = selectLoadedTopicProjection(reseededRoot, TOPIC_B)!
    expect(projAAfter).not.toBe(projABefore)
    expect(projBAfter).not.toBe(projBBefore)
    expect(projAAfter.messages.map((m) => m.id)).toEqual(['a-1', 'a-2'])
    expect(projBAfter.messages.map((m) => m.id)).toEqual(['b-1'])
  })

  it('keeps per-topic entries isolated across route switch', () => {
    const state = seedBase()
    const root = asRoot(state)
    const bBefore = selectLoadedMessagesForTopic(root, TOPIC_B)!
    const bProjBefore = selectLoadedTopicProjection(root, TOPIC_B)!

    // Activity on topic A (the "route switch" away and back) must not disturb B.
    const extended = rootReducer(
      state,
      newMessagesActions.addMessage({ topicId: TOPIC_A, message: makeMessage('a-3') })
    )
    const extRoot = asRoot(extended)
    expect(selectLoadedMessagesForTopic(extRoot, TOPIC_A)!.map((m) => m.id)).toEqual(['a-1', 'a-2', 'a-3'])
    expect(selectLoadedMessagesForTopic(extRoot, TOPIC_B)).toBe(bBefore)
    expect(selectLoadedTopicProjection(extRoot, TOPIC_B)).toBe(bProjBefore)
  })

  it('does not serve or pollute the cache for non-resident topics', () => {
    let state = rootReducer(undefined, { type: '@@INIT' } as never)
    state = rootReducer(
      state,
      newMessagesActions.messagesReceived({ topicId: TOPIC_A, messages: [makeMessage('a-1'), makeMessage('a-2')] })
    )
    // Loaded IDs exist but residency was never established: undefined, no entry.
    const root = asRoot(state)
    expect(selectLoadedMessagesForTopic(root, TOPIC_A)).toBeUndefined()
    expect(selectLoadedTopicProjection(root, TOPIC_A)).toBeUndefined()

    // Establish residency reusing the exact same entity refs; the resident
    // select must serve fresh correct data (no stale pollution).
    const entities = state.messages.entities
    const resident = (() => {
      const next = rootReducer(state, bumpGeneration(TOPIC_A))
      const generation = next.residentRegistry.entries[TOPIC_A].applicabilityGeneration
      return rootReducer(
        next,
        publishResidentComplete({
          topicId: TOPIC_A,
          generation,
          windowResponse: { messages: [entities['a-1'], entities['a-2']], blocks: [] } as never,
          segments: []
        })
      )
    })()
    const residentRoot = asRoot(resident)
    const messages = selectLoadedMessagesForTopic(residentRoot, TOPIC_A)!
    expect(messages.map((m) => m.id)).toEqual(['a-1', 'a-2'])
    // Adapter upsert shallow-merges on publish, so pin against the resident entities.
    expect(messages[0]).toBe(resident.messages.entities['a-1'])
    expect(messages[1]).toBe(resident.messages.entities['a-2'])
    const projection = selectLoadedTopicProjection(residentRoot, TOPIC_A)!
    expect(projection.messageIds).toBe(resident.messages.messageIdsByTopic[TOPIC_A])
    expect(projection.messages).toBe(messages)
  })
})

describe('loaded projection cache invalidation on topic removal', () => {
  it('drops the entry on whole-topic removeMessages; reseed rebuilds without old refs', () => {
    const state = seedBase()
    const root = asRoot(state)
    const before = selectLoadedMessagesForTopic(root, TOPIC_A)!
    const projBefore = selectLoadedTopicProjection(root, TOPIC_A)!
    const oldFirst = before[0]

    // Topic-deletion funnel: remove every message of the topic at once.
    const removed = rootReducer(
      state,
      newMessagesActions.removeMessages({ topicId: TOPIC_A, messageIds: ['a-1', 'a-2'] })
    )
    const removedRoot = asRoot(removed)
    // Resident topic with explicit [] still yields a defined empty projection.
    expect(selectLoadedMessageIdsForTopic(removedRoot, TOPIC_A)).toEqual([])
    expect(selectLoadedMessagesForTopic(removedRoot, TOPIC_A)).toBe(EMPTY_LOADED_MESSAGES)

    // Reseed the same topic: the rebuilt projection must not reuse the
    // deleted entry — new object, new element refs, no stale content.
    const reseeded = seedResidentTopic(removed, TOPIC_A, [makeMessage('a-1'), makeMessage('a-2')])
    const projAfter = selectLoadedTopicProjection(asRoot(reseeded), TOPIC_A)!
    expect(projAfter).not.toBe(projBefore)
    expect(projAfter.messages).not.toBe(before)
    expect(projAfter.messages.map((m) => m.id)).toEqual(['a-1', 'a-2'])
    expect(projAfter.messages[0]).not.toBe(oldFirst)
    expect(projAfter.messages).toBe(selectLoadedMessagesForTopic(asRoot(reseeded), TOPIC_A))
  })

  it('keeps partial removeMessages observable without pinning removed refs', () => {
    const state = seedBase()
    const root = asRoot(state)
    const before = selectLoadedMessagesForTopic(root, TOPIC_A)!

    const removed = rootReducer(state, newMessagesActions.removeMessages({ topicId: TOPIC_A, messageIds: ['a-1'] }))
    const after = selectLoadedMessagesForTopic(asRoot(removed), TOPIC_A)!
    expect(after.map((m) => m.id)).toEqual(['a-2'])
    // Surviving element keeps its ref; the removed message is gone.
    expect(after[0]).toBe(before[1])
    expect(after).not.toContain(before[0])
  })
})
