/**
 * Resend execution identity isolation (F1) + finalization quiescence (F2).
 *
 * F1: the Main-authoritative attempt is captured into the resend/regenerate
 * execution closure and threaded explicitly — no messageId-keyed lookup feeds
 * any write path. Overlapping executions keep their own immutable ids, so a
 * superseded execution's residual writes still carry the old id and fail
 * closed in Main instead of adopting the new one.
 *
 * F2: the success-final message write awaits BlockManager quiescence (pending
 * throttled trailing flushes + in-flight DB writes) before running, so the
 * Main issuer can never observe a partially flushed streaming state.
 */

import {
  claimAssistantExecutionForStart,
  createAssistantExecutionIdentity,
  getLatestAssistantExecution,
  installAcceptedAssistantExecution,
  resetAssistantExecutionMirrorForTests
} from '@renderer/services/assistantExecutionMirror'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import {
  getComposedOverlayBlocks,
  resetExecutionOverlayForTests,
  routeKeyForExecutionOverlay,
  subscribeExecutionOverlay
} from '@renderer/services/executionOverlayRegistry'
import { BlockManager } from '@renderer/services/messageStreaming/BlockManager'
import { createCallbacks } from '@renderer/services/messageStreaming/callbacks'
import { AssistantExecutionState } from '@renderer/services/messageStreaming/executionState'
import { WriteBarrier } from '@renderer/services/messageStreaming/writeBarrier'
import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus, MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { abortCompletion, abortMap, addAbortController, removeAbortController } from '@renderer/utils/abortController'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// --- Mocks ----------------------------------------------------------------

const { mocks } = vi.hoisted(() => ({
  mocks: {
    resetMessagesForResend: vi.fn(),
    resendUserMessages: vi.fn(),
    regenerateAssistantMessage: vi.fn(),
    appendMessage: vi.fn(),
    updateMessage: vi.fn(),
    updateMessageAndBlocks: vi.fn(),
    updateBlocks: vi.fn(),
    updateSingleBlock: vi.fn(),
    bulkAddBlocks: vi.fn(),
    consumeFileCleanupResult: vi.fn(),
    selectLoadedMessagesForTopic: vi.fn(),
    transformMessagesAndFetch: vi.fn(),
    autoRenameTopic: vi.fn(),
    computeContextInfo: vi.fn(),
    getAssistantSettings: vi.fn(),
    estimateMessagesUsage: vi.fn(),
    estimateUserPromptUsage: vi.fn()
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      silly: vi.fn()
    })
  }
}))

vi.mock('@renderer/services/db', () => ({
  dbService: {
    resetMessagesForResend: mocks.resetMessagesForResend,
    resendUserMessages: mocks.resendUserMessages,
    regenerateAssistantMessage: mocks.regenerateAssistantMessage,
    appendMessage: mocks.appendMessage,
    updateMessage: mocks.updateMessage,
    updateMessageAndBlocks: mocks.updateMessageAndBlocks,
    updateBlocks: mocks.updateBlocks,
    updateSingleBlock: mocks.updateSingleBlock,
    bulkAddBlocks: mocks.bulkAddBlocks
  }
}))

vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  consumeFileCleanupResult: mocks.consumeFileCleanupResult
}))

vi.mock('@renderer/store/assistants', () => ({
  updateTopicUpdatedAt: vi.fn()
}))

vi.mock('@renderer/utils/queue', () => ({
  hasTopicPendingRequests: () => false,
  // Execute queued tasks inline so closure capture is observable.
  getTopicQueue: () => ({ add: (task: () => Promise<unknown>) => task() }),
  waitForTopicQueue: vi.fn()
}))

vi.mock('swr', () => ({
  mutate: vi.fn()
}))

vi.mock('i18next', () => ({
  default: {
    use: vi.fn().mockReturnThis(),
    init: vi.fn(),
    t: (k: string) => k
  },
  t: (k: string) => k
}))

vi.mock('@renderer/services/ApiService', () => ({
  transformMessagesAndFetch: mocks.transformMessagesAndFetch
}))

vi.mock('@renderer/hooks/useTopic', () => ({
  autoRenameTopic: mocks.autoRenameTopic
}))

vi.mock('@renderer/services/TokenService', () => ({
  estimateMessagesUsage: mocks.estimateMessagesUsage,
  estimateUserPromptUsage: mocks.estimateUserPromptUsage
}))

vi.mock('@renderer/services/contextInfoService', () => ({
  computeContextInfo: mocks.computeContextInfo
}))

vi.mock('@renderer/services/AssistantService', () => ({
  getAssistantSettings: mocks.getAssistantSettings
}))

const createMessage = (overrides: Partial<Message> & Record<string, unknown> = {}): Message =>
  ({
    id: 'assistant-1',
    role: 'assistant',
    assistantId: 'assistant-1',
    topicId: 'topic-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: AssistantMessageStatus.PENDING,
    blocks: [],
    askId: 'user-msg-1',
    model: { id: 'model-1', provider: 'test-provider', name: 'test-model', group: 'test-group' } as any,
    modelId: 'model-1',
    ...overrides
  }) as unknown as Message

const createUserMessage = (overrides: Partial<Message> = {}): Message =>
  ({
    id: 'user-msg-1',
    role: 'user',
    assistantId: 'assistant-1',
    topicId: 'topic-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    blocks: ['user-block-1'],
    ...overrides
  }) as unknown as Message

interface StoreState {
  messages: {
    entities: Record<string, Message>
    messageIdsByTopic: Record<string, string[]>
    mutableMessageIdsByTopic?: Record<string, string[]>
    mutableRouteByTopic?: Record<string, string | null>
  }
  messageBlocks: { entities: Record<string, any> }
  assistants: { assistants: Array<{ id: string }> }
  topicBranch?: { activeBranchIdByTopic: Record<string, string> }
}

let storeState: StoreState

vi.mock('@renderer/store', () => ({
  default: {
    dispatch: vi.fn(),
    getState: () => storeState
  }
}))

vi.mock('@renderer/store/newMessage', () => ({
  newMessagesActions: {
    addMessage: vi.fn((p: unknown) => ({ type: 'addMessage', p })),
    updateMessage: vi.fn((p: unknown) => ({ type: 'updateMessage', p })),
    setTopicLoading: vi.fn((p: unknown) => ({ type: 'setTopicLoading', p })),
    setTopicFulfilled: vi.fn((p: unknown) => ({ type: 'setTopicFulfilled', p })),
    upsertBlockReference: vi.fn((p: unknown) => ({ type: 'upsertBlockReference', p }))
  },
  selectLoadedMessagesForTopic: mocks.selectLoadedMessagesForTopic
}))

vi.mock('@renderer/store/messageBlock', () => ({
  removeManyBlocks: vi.fn((p: unknown) => ({ type: 'removeManyBlocks', p })),
  updateOneBlock: vi.fn((p: unknown) => ({ type: 'updateOneBlock', p })),
  upsertManyBlocks: vi.fn(),
  upsertOneBlock: vi.fn((p: unknown) => ({ type: 'upsertOneBlock', p })),
  messageBlocksSelectors: {
    selectById: (state: any, id: string) => state?.messageBlocks?.entities?.[id]
  }
}))

// --- Helpers --------------------------------------------------------------

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// BRANCH-9/12: renderer resend prechecks run against the Main-authoritative
// window capability. Mirror the loaded projection into an owned main-route
// capability so thunks under test reach their DB contracts.
function syncMainRouteCap(topicId = 'topic-1'): void {
  const ids = [...(storeState.messages.messageIdsByTopic[topicId] ?? [])]
  storeState.messages.mutableMessageIdsByTopic = { [topicId]: ids }
  storeState.messages.mutableRouteByTopic = { [topicId]: null }
  storeState.topicBranch = { activeBranchIdByTopic: {} }
}

/** Drain the microtask queue (deeper than a single tick). */
const flushMicrotasks = (): Promise<void> => new Promise((r) => setImmediate(r))

// --- Tests ----------------------------------------------------------------

describe('F1: execution closure owns the attempt (no shared lookup)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAssistantExecutionMirrorForTests()
    storeState = {
      messages: { entities: {}, messageIdsByTopic: {} },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] }
    }
    mocks.transformMessagesAndFetch.mockResolvedValue(undefined)
    mocks.selectLoadedMessagesForTopic.mockImplementation(() => [])
    mocks.updateBlocks.mockResolvedValue(undefined)
    mocks.updateMessage.mockResolvedValue(undefined)
  })

  it('routes per-message attempts into their own execution closures', async () => {
    const { resendMessageThunk } = await import('../messageThunk')
    const userMsg = createUserMessage()
    const assistantA = createMessage({ id: 'assistant-A', askId: userMsg.id, blocks: [] })
    const assistantB = createMessage({ id: 'assistant-B', askId: userMsg.id, blocks: [] })
    storeState.messages.entities[userMsg.id] = userMsg
    storeState.messages.entities[assistantA.id] = assistantA
    storeState.messages.entities[assistantB.id] = assistantB
    storeState.messages.messageIdsByTopic['topic-1'] = [userMsg.id, assistantA.id, assistantB.id]
    syncMainRouteCap()
    storeState.messageBlocks.entities['block-A'] = { id: 'block-A', messageId: 'assistant-A' }
    storeState.messageBlocks.entities['block-B'] = { id: 'block-B', messageId: 'assistant-B' }
    storeState.assistants.assistants = [{ id: 'assistant-1', topics: [], settings: {}, prompt: '' } as never]
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, assistantA, assistantB])
    mocks.resendUserMessages.mockResolvedValue({
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 'topic-1',
      askId: userMsg.id,
      userMessage: userMsg,
      userBlocks: [],
      executionMessages: [
        { message: assistantA, blocks: [] },
        { message: assistantB, blocks: [] }
      ],
      removedBlockIds: [],
      createdMessageIds: [],
      attempts: [
        { messageId: 'assistant-A', attemptId: 'attempt-A', attemptRevision: 2, attemptEpoch: 'test-epoch' },
        { messageId: 'assistant-B', attemptId: 'attempt-B', attemptRevision: 3, attemptEpoch: 'test-epoch' }
      ]
    })

    const dispatch = vi.fn()
    const getState = () => storeState as never
    await resendMessageThunk('topic-1', userMsg, {
      id: 'assistant-1',
      model: { id: 'm1', provider: 'p', name: 'n', group: 'g' },
      topics: [],
      settings: {}
    } as never)(dispatch, getState as never)
    expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(2)

    // Each captured execution writes with exactly its own attempt.
    const calls = mocks.transformMessagesAndFetch.mock.calls as Array<[any, any]>
    expect(calls).toHaveLength(2)
    for (const [fetchArgs] of calls) {
      const manager = fetchArgs.blockManager as BlockManager
      const targetBlock = fetchArgs.assistantMsgId === 'assistant-A' ? 'block-A' : 'block-B'
      const expected = fetchArgs.assistantMsgId === 'assistant-A' ? 'attempt-A' : 'attempt-B'
      manager.smartBlockUpdate(
        targetBlock,
        { content: 'x', status: MessageBlockStatus.SUCCESS },
        MessageBlockType.MAIN_TEXT,
        true
      )
      await flushMicrotasks()
      const blockCalls = mocks.updateBlocks.mock.calls.filter(
        ([blocks]) => (blocks as Array<{ id: string }>)[0]?.id === targetBlock
      )
      expect(blockCalls.length).toBeGreaterThan(0)
      for (const [, , attempt] of blockCalls) {
        expect(attempt).toBe(expected)
      }
    }
  })

  it('subscribed overlay deltas capture ordered blocks without a full execution snapshot', async () => {
    const { resendMessageThunk } = await import('../messageThunk')
    const userMsg = createUserMessage()
    const assistantA = createMessage({ id: 'assistant-A', askId: userMsg.id, blocks: ['block-A'] })
    storeState.messages.entities[userMsg.id] = userMsg
    storeState.messages.entities[assistantA.id] = assistantA
    storeState.messages.messageIdsByTopic['topic-1'] = [userMsg.id, assistantA.id]
    syncMainRouteCap()
    storeState.messageBlocks.entities['block-A'] = { id: 'block-A', messageId: 'assistant-A' }
    storeState.assistants.assistants = [{ id: 'assistant-1', topics: [], settings: {}, prompt: '' } as never]
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, assistantA])
    mocks.resendUserMessages.mockResolvedValue({
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 'topic-1',
      askId: userMsg.id,
      userMessage: userMsg,
      userBlocks: [],
      executionMessages: [{ message: assistantA, blocks: [] }],
      removedBlockIds: [],
      createdMessageIds: [],
      attempts: [{ messageId: 'assistant-A', attemptId: 'attempt-A', attemptRevision: 4, attemptEpoch: 'test-epoch' }]
    })

    // Real overlay route subscribed before the execution starts, so every
    // subscribed delta captures. Evidence is recorded during the live fetch
    // and only asserted after the thunk settles — assertions inside the
    // fetch mock would be swallowed by the production catch.
    const routeKey = routeKeyForExecutionOverlay('topic-1', null)
    const listener = vi.fn()
    const unsubscribe = subscribeExecutionOverlay(routeKey, listener)
    const snapshotSpy = vi.spyOn(AssistantExecutionState.prototype, 'snapshot')
    const evidence: { listenerCalls?: number; composedContent?: unknown; snapshotCalls?: number } = {}
    mocks.transformMessagesAndFetch.mockImplementation(async (fetchArgs: any) => {
      const manager = fetchArgs.blockManager as BlockManager
      manager.smartBlockUpdate('block-A', { content: 'x' }, MessageBlockType.MAIN_TEXT, true)
      evidence.listenerCalls = listener.mock.calls.length
      evidence.composedContent = (
        getComposedOverlayBlocks(routeKey, ['block-A']).get('block-A') as { content?: unknown }
      )?.content
      evidence.snapshotCalls = snapshotSpy.mock.calls.length
    })
    try {
      const dispatch = vi.fn()
      const getState = () => storeState as never
      await resendMessageThunk('topic-1', userMsg, {
        id: 'assistant-1',
        model: { id: 'm1', provider: 'p', name: 'n', group: 'g' },
        topics: [],
        settings: {}
      } as never)(dispatch, getState as never)
    } finally {
      snapshotSpy.mockRestore()
      unsubscribe()
      resetExecutionOverlayForTests()
    }

    expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(1)
    // Non-vacuous: the subscribed delta really notified and recaptured.
    expect(evidence.listenerCalls).toBeGreaterThan(0)
    expect(evidence.composedContent).toBe('x')
    // At capture time (pre-terminal) the overlay supplier needed no full snapshot.
    expect(evidence.snapshotCalls).toBe(0)
  })

  it('a superseded execution keeps carrying its own stale id (never adopts the new one)', async () => {
    const { saveUpdatedBlockToDB } = await import('../messageThunk')
    // Execution A (attempt-A) starts a streaming write and suspends it.
    const gateA = deferred<void>()
    mocks.updateBlocks.mockReturnValueOnce(gateA.promise)
    const barrierA = new WriteBarrier()
    const execA = { attempt: 'attempt-A', barrier: barrierA }
    const managerA = new BlockManager({
      dispatch: vi.fn(),
      getState: () => storeState as never,
      saveUpdatedBlockToDB: (bid, mid, tid, local) => saveUpdatedBlockToDB(bid, mid, tid, local, execA.attempt),
      saveUpdatesToDB: async () => {},
      assistantMsgId: 'assistant-1',
      topicId: 'topic-1',
      barrier: execA.barrier,
      executionState: new AssistantExecutionState(
        { id: 'assistant-1', topicId: 'topic-1', role: 'assistant', blocks: [] } as never,
        []
      ),
      throttledBlockUpdate: vi.fn(),
      flushAllThrottledUpdates: vi.fn(),
      cancelThrottledBlockUpdate: vi.fn(),
      drainMirrors: vi.fn()
    })
    storeState.messageBlocks.entities['block-A1'] = { id: 'block-A1', messageId: 'assistant-1' }
    managerA.smartBlockUpdate('block-A1', { content: 'A-partial' }, MessageBlockType.MAIN_TEXT, true)
    await flushMicrotasks()
    expect(mocks.updateBlocks).toHaveBeenCalledTimes(1)

    // Execution B supersedes (attempt-B) and completes normally.
    const barrierB = new WriteBarrier()
    const execB = { attempt: 'attempt-B', barrier: barrierB }
    const managerB = new BlockManager({
      dispatch: vi.fn(),
      getState: () => storeState as never,
      saveUpdatedBlockToDB: (bid, mid, tid, local) => saveUpdatedBlockToDB(bid, mid, tid, local, execB.attempt),
      saveUpdatesToDB: async () => {},
      assistantMsgId: 'assistant-1',
      topicId: 'topic-1',
      barrier: execB.barrier,
      executionState: new AssistantExecutionState(
        { id: 'assistant-1', topicId: 'topic-1', role: 'assistant', blocks: [] } as never,
        []
      ),
      throttledBlockUpdate: vi.fn(),
      flushAllThrottledUpdates: vi.fn(),
      cancelThrottledBlockUpdate: vi.fn(),
      drainMirrors: vi.fn()
    })
    storeState.messageBlocks.entities['block-B1'] = { id: 'block-B1', messageId: 'assistant-1' }
    managerB.smartBlockUpdate('block-B1', { content: 'B-final' }, MessageBlockType.MAIN_TEXT, true)
    await flushMicrotasks()

    // Release A's residual write: it still carries attempt-A.
    gateA.resolve()
    await flushMicrotasks()
    const attempts = mocks.updateBlocks.mock.calls.map((c) => (c as unknown[])[2])
    expect(attempts).toEqual(['attempt-A', 'attempt-B'])
    // Neither execution cleared or consulted the other.
    await managerA.quiesceWrites()
    await managerB.quiesceWrites()
    expect(barrierA.pendingCount).toBe(0)
    expect(barrierB.pendingCount).toBe(0)
  })

  it('reset without a mapping fails closed: no execution, no projection, no carrier-less write', async () => {
    const { resendMessageThunk } = await import('../messageThunk')
    mocks.resendUserMessages.mockResolvedValueOnce({
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 'topic-1',
      askId: 'user-msg-1',
      userMessage: createUserMessage(),
      userBlocks: [],
      executionMessages: [
        { message: createMessage({ id: 'assistant-1', askId: 'user-msg-1', blocks: [] }), blocks: [] }
      ],
      removedBlockIds: [],
      createdMessageIds: [],
      attempts: []
    })
    const userMsg = createUserMessage()
    const assistantMsg = createMessage({ id: 'assistant-1', askId: userMsg.id, blocks: [] })
    storeState.messages.entities[userMsg.id] = userMsg
    storeState.messages.entities[assistantMsg.id] = assistantMsg
    storeState.messages.messageIdsByTopic['topic-1'] = [userMsg.id, assistantMsg.id]
    syncMainRouteCap()
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, assistantMsg])
    const dispatch = vi.fn()
    const getState = () => storeState as never
    await expect(
      resendMessageThunk('topic-1', userMsg, {
        id: 'assistant-1',
        model: { id: 'm1', provider: 'p', name: 'n', group: 'g' },
        topics: [],
        settings: {}
      } as never)(dispatch, getState as never)
    ).rejects.toThrow('Missing attempt mapping')
    // Fail closed: nothing queued/executed, no undefined-carrier DB write, and
    // the loaded row was never projected from the unmapped ack.
    expect(mocks.transformMessagesAndFetch).not.toHaveBeenCalled()
    expect(mocks.updateBlocks).not.toHaveBeenCalled()
    expect(mocks.updateMessage).not.toHaveBeenCalled()
    const dispatchedTypes = dispatch.mock.calls.map(([a]: any[]) => a?.type)
    expect(dispatchedTypes).not.toContain('updateMessage')
  })

  it('explicit updateMessageAndBlocksThunk never carries an execution attempt', async () => {
    const { resendMessageThunk, updateMessageAndBlocksThunk } = await import('../messageThunk')
    const userMsg = createUserMessage()
    const assistantMsg = createMessage({ id: 'assistant-1', askId: userMsg.id })
    storeState.messages.entities[userMsg.id] = userMsg
    storeState.messages.entities[assistantMsg.id] = assistantMsg
    storeState.messages.messageIdsByTopic['topic-1'] = [userMsg.id, assistantMsg.id]
    syncMainRouteCap()
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, assistantMsg])
    mocks.resendUserMessages.mockResolvedValue({
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 'topic-1',
      askId: userMsg.id,
      userMessage: userMsg,
      userBlocks: [],
      executionMessages: [{ message: assistantMsg, blocks: [] }],
      removedBlockIds: [],
      createdMessageIds: [],
      attempts: [
        { messageId: 'assistant-1', attemptId: 'attempt-ctx-1', attemptRevision: 5, attemptEpoch: 'test-epoch' }
      ]
    })
    const dispatch = vi.fn()
    const getState = () => storeState as never
    await resendMessageThunk('topic-1', userMsg, {
      id: 'assistant-1',
      model: { id: 'm1', provider: 'p', name: 'n', group: 'g' },
      topics: [],
      settings: {}
    } as never)(dispatch, getState as never)

    mocks.updateMessageAndBlocks.mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
    const editUpdates = { id: 'assistant-1', content: 'edit' } as never
    await updateMessageAndBlocksThunk('topic-1', editUpdates, [])(vi.fn())
    expect(mocks.updateMessageAndBlocks).toHaveBeenCalledWith('topic-1', editUpdates, [], [], undefined, null)
  })
})

describe('per-execution abort callback registration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAssistantExecutionMirrorForTests()
    abortMap.delete('user-msg-1')
    storeState = {
      messages: { entities: {}, messageIdsByTopic: {} },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] }
    }
    mocks.transformMessagesAndFetch.mockResolvedValue(undefined)
    mocks.selectLoadedMessagesForTopic.mockImplementation(() => [])
    mocks.updateBlocks.mockResolvedValue(undefined)
    mocks.updateMessage.mockResolvedValue(undefined)
    mocks.updateMessageAndBlocks.mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
  })

  async function runSingleExecution(
    transformImpl: (fetchArgs: any) => Promise<void>
  ): Promise<ReturnType<typeof vi.fn>> {
    const { resendMessageThunk } = await import('../messageThunk')
    const userMsg = createUserMessage()
    const assistantA = createMessage({ id: 'assistant-A', askId: userMsg.id, blocks: ['block-A'] })
    storeState.messages.entities[userMsg.id] = userMsg
    storeState.messages.entities[assistantA.id] = assistantA
    storeState.messages.messageIdsByTopic['topic-1'] = [userMsg.id, assistantA.id]
    syncMainRouteCap()
    storeState.messageBlocks.entities['block-A'] = { id: 'block-A', messageId: 'assistant-A' }
    storeState.assistants.assistants = [{ id: 'assistant-1', topics: [], settings: {}, prompt: '' } as never]
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, assistantA])
    mocks.resendUserMessages.mockResolvedValue({
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 'topic-1',
      askId: userMsg.id,
      userMessage: userMsg,
      userBlocks: [],
      executionMessages: [{ message: assistantA, blocks: [] }],
      removedBlockIds: [],
      createdMessageIds: [],
      attempts: [{ messageId: 'assistant-A', attemptId: 'attempt-A', attemptRevision: 6, attemptEpoch: 'test-epoch' }]
    })
    mocks.transformMessagesAndFetch.mockImplementation(transformImpl)
    const dispatch = vi.fn()
    const getState = () => storeState as never
    await resendMessageThunk('topic-1', userMsg, {
      id: 'assistant-1',
      model: { id: 'm1', provider: 'p', name: 'n', group: 'g' },
      topics: [],
      settings: {}
    } as never)(dispatch, getState as never)
    // The queue task runs inline but settles on later microtasks; drain them
    // so the execution finally (terminal join + abort unregister) has run.
    await flushMicrotasks()
    await flushMicrotasks()
    return dispatch
  }

  it('unregisters its abort callback on success, preserving a second same-askId registration', async () => {
    const secondAbort = vi.fn()
    const evidence: { registered?: Array<() => void> } = {}
    try {
      await runSingleExecution(async () => {
        // Evidence is recorded, not asserted, inside the fetch: assertions
        // there would be swallowed by the production catch.
        evidence.registered = [...(abortMap.get('user-msg-1') ?? [])]
        addAbortController('user-msg-1', secondAbort)
      })

      expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(1)
      expect(evidence.registered).toHaveLength(1)
      // Only this execution's callback was removed; the second registration
      // under the same askId survives untouched.
      expect(abortMap.get('user-msg-1')).toEqual([secondAbort])
      // Removal is idempotent: unregistering the same callback again no-ops.
      expect(() => removeAbortController('user-msg-1', evidence.registered![0])).not.toThrow()
      expect(abortMap.get('user-msg-1')).toEqual([secondAbort])
      // The preserved registration is still the live abort path for the askId.
      abortCompletion('user-msg-1')
      expect(secondAbort).toHaveBeenCalledTimes(1)
      expect(abortMap.get('user-msg-1')).toEqual([])
    } finally {
      abortMap.delete('user-msg-1')
      resetExecutionOverlayForTests()
    }
  })

  it('unregisters its abort callback on failure without dispatching loading false from the execution catch', async () => {
    const secondAbort = vi.fn()
    const evidence: { registered?: Array<() => void> } = {}
    try {
      const dispatch = await runSingleExecution(async () => {
        evidence.registered = [...(abortMap.get('user-msg-1') ?? [])]
        addAbortController('user-msg-1', secondAbort)
        throw new Error('provider boom')
      })

      expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(1)
      expect(evidence.registered).toHaveLength(1)
      expect(abortMap.get('user-msg-1')).toEqual([secondAbort])
      // Non-vacuous: the execution did dispatch loading true...
      const dispatched = dispatch.mock.calls.map(([action]: any[]) => action)
      expect(dispatched.some((a: any) => a?.type === 'setTopicLoading' && a?.p?.loading === true)).toBe(true)
      // ...but its catch must not release loading; the queue-idle finish
      // owner (finishTopicLoading via the store) owns that release.
      expect(dispatched.some((a: any) => a?.type === 'setTopicLoading' && a?.p?.loading === false)).toBe(false)
    } finally {
      abortMap.delete('user-msg-1')
      resetExecutionOverlayForTests()
    }
  })
})

describe('F2: success-final awaits quiescence', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAssistantExecutionMirrorForTests()
    storeState = {
      messages: { entities: {}, messageIdsByTopic: {} },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] }
    }
    mocks.transformMessagesAndFetch.mockResolvedValue(undefined)
    mocks.selectLoadedMessagesForTopic.mockImplementation(() => [])
    mocks.getAssistantSettings.mockReturnValue({})
    mocks.computeContextInfo.mockReturnValue({ uiMessages: [] })
    mocks.updateBlocks.mockResolvedValue(undefined)
    mocks.updateMessage.mockResolvedValue(undefined)
    mocks.updateMessageAndBlocks.mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
  })

  it('quiesce flushes all pending writes and resolves only after pending writes settle', async () => {
    const { updateBlocks } = await import('../messageThunk')
    const barrier = new WriteBarrier()
    const gate = deferred<void>()
    mocks.updateBlocks.mockReturnValueOnce(gate.promise)
    const flushFn = vi.fn()
    const throttledFn = vi.fn()
    const manager = new BlockManager({
      dispatch: vi.fn(),
      getState: () => storeState as never,
      saveUpdatedBlockToDB: async () => {},
      saveUpdatesToDB: async () => {},
      assistantMsgId: 'assistant-1',
      topicId: 'topic-1',
      barrier,
      executionState: new AssistantExecutionState(
        { id: 'assistant-1', topicId: 'topic-1', role: 'assistant', blocks: [] } as never,
        []
      ),
      throttledBlockUpdate: throttledFn,
      flushAllThrottledUpdates: flushFn,
      cancelThrottledBlockUpdate: vi.fn(),
      drainMirrors: vi.fn()
    })
    // Throttled-path write pends in the scheduler; immediate path suspends a write.
    manager.smartBlockUpdate('b-t', { content: 'streaming' }, MessageBlockType.MAIN_TEXT)
    expect(throttledFn).toHaveBeenCalledTimes(1)
    storeState.messageBlocks.entities['b-q'] = { id: 'b-q', messageId: 'assistant-1' }
    void barrier.track(updateBlocks([{ id: 'b-q', messageId: 'assistant-1' }] as never))
    expect(barrier.pendingCount).toBe(1)
    let settled = false
    const q = manager.quiesceWrites().then(() => {
      settled = true
    })
    await flushMicrotasks()
    expect(settled).toBe(false)
    expect(flushFn).toHaveBeenCalledTimes(1)
    gate.resolve()
    await q
    expect(settled).toBe(true)
    expect(barrier.pendingCount).toBe(0)
  })

  it('onComplete holds the success-final atomic commit until the suspended block write lands', async () => {
    const assistantMsg = createMessage({
      id: 'assistant-1',
      status: AssistantMessageStatus.SUCCESS,
      blocks: ['b-final'],
      content: 'final answer'
    })
    storeState.messages.entities['assistant-1'] = assistantMsg
    storeState.messageBlocks.entities['b-final'] = {
      id: 'b-final',
      messageId: 'assistant-1',
      content: 'final answer',
      status: MessageBlockStatus.SUCCESS
    }
    mocks.selectLoadedMessagesForTopic.mockReturnValue([assistantMsg])

    const barrier = new WriteBarrier()
    const gate = deferred<void>()
    mocks.updateBlocks.mockReturnValueOnce(gate.promise)

    const { saveUpdatesToDB, saveUpdatedBlockToDB, saveFinalMessageAndBlocksAtomically } = await import(
      '../messageThunk'
    )
    const attempt = 'attempt-F2'
    const manager = new BlockManager({
      dispatch: vi.fn(),
      getState: () => storeState as never,
      saveUpdatedBlockToDB: (bid, mid, tid, local) => saveUpdatedBlockToDB(bid, mid, tid, local, attempt),
      saveUpdatesToDB: (mid, tid, mu, blocks) => saveUpdatesToDB(mid, tid, mu, blocks, attempt),
      assistantMsgId: 'assistant-1',
      topicId: 'topic-1',
      barrier,
      executionState: new AssistantExecutionState(assistantMsg, []),
      throttledBlockUpdate: vi.fn(),
      flushAllThrottledUpdates: vi.fn(),
      cancelThrottledBlockUpdate: vi.fn(),
      drainMirrors: vi.fn()
    })
    const callbacks = createCallbacks({
      blockManager: manager,
      dispatch: vi.fn(),
      getState: () => storeState as never,
      topicId: 'topic-1',
      assistantMsgId: 'assistant-1',
      saveUpdatesToDB: (mid: string, tid: string, mu: any, blocks: any[]) =>
        saveUpdatesToDB(mid, tid, mu, blocks, attempt),
      // Fix B: the success-final checkpoint is the single-transaction helper.
      saveFinalUpdatesAtomically: (mid: string, tid: string, mu: any, blocks: any[]) =>
        saveFinalMessageAndBlocksAtomically(tid, mid, mu, blocks, attempt),
      assistant: { id: 'assistant-1', settings: {}, topics: [] } as never
    })

    // Suspend the final block write through the immediate completion path.
    manager.smartBlockUpdate(
      'b-final',
      { content: 'final answer', status: MessageBlockStatus.SUCCESS },
      MessageBlockType.MAIN_TEXT,
      true
    )
    await flushMicrotasks()
    expect(mocks.updateBlocks).toHaveBeenCalledTimes(1)

    // Trigger onComplete while the block write is still suspended.
    const done = callbacks.onComplete(AssistantMessageStatus.SUCCESS, {
      usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 },
      metrics: { completion_tokens: 5 }
    } as never)
    await flushMicrotasks()
    expect(mocks.updateMessage).not.toHaveBeenCalled()
    expect(mocks.updateMessageAndBlocks).not.toHaveBeenCalled()

    // Release: the block write lands first, then the single atomic
    // success-final commit (message success + all final blocks) follows.
    gate.resolve()
    await done
    const firstBlockCall = mocks.updateBlocks.mock.calls[0] as unknown[]
    expect((firstBlockCall[0] as Array<{ content: string }>)[0].content).toBe('final answer')
    expect(firstBlockCall[2]).toBe(attempt)
    // No message-only final save: exactly one atomic commit.
    expect(mocks.updateMessage).not.toHaveBeenCalled()
    expect(mocks.updateMessageAndBlocks).toHaveBeenCalledTimes(1)
    const [atomicTopic, atomicUpdates, atomicBlocks, atomicDeletes, finalAttempt] = mocks.updateMessageAndBlocks.mock
      .calls[0] as unknown as [string, Record<string, unknown>, Array<Record<string, unknown>>, string[], string]
    expect(atomicTopic).toBe('topic-1')
    expect(atomicUpdates.id).toBe('assistant-1')
    expect(atomicUpdates.status).toBe(AssistantMessageStatus.SUCCESS)
    expect(atomicBlocks.map((b) => b.id)).toEqual(['b-final'])
    expect(atomicDeletes).toEqual([])
    expect(finalAttempt).toBe(attempt)
  })
})

describe('Ordinary path without attempt/barrier: required flush + drain wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetAssistantExecutionMirrorForTests()
    storeState = {
      messages: { entities: {}, messageIdsByTopic: {} },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] }
    }
  })

  it('tolerates save mocks returning nothing and flushes the pending trailing write (never cancels)', () => {
    const dispatch = vi.fn()
    const flushFn = vi.fn()
    const cancelFn = vi.fn()
    // Loaded parity: the message stays loaded so the Redux mirror still lands.
    storeState.messages.entities['assistant-1'] = createMessage({ id: 'assistant-1' })
    const manager = new BlockManager({
      dispatch,
      getState: () => storeState as never,
      // Test wiring: bare vi.fn() returns undefined, like the pre-F2
      // `void save(...)` fire-and-forget call sites tolerated.
      saveUpdatedBlockToDB: vi.fn(),
      saveUpdatesToDB: vi.fn(),
      assistantMsgId: 'assistant-1',
      topicId: 'topic-1',
      executionState: new AssistantExecutionState(
        { id: 'assistant-1', topicId: 'topic-1', role: 'assistant', blocks: [] } as never,
        []
      ),
      throttledBlockUpdate: vi.fn(),
      flushAllThrottledUpdates: flushFn,
      cancelThrottledBlockUpdate: cancelFn,
      drainMirrors: vi.fn()
    })
    expect(() => manager.smartBlockUpdate('b-legacy', { content: 'x' }, MessageBlockType.MAIN_TEXT, true)).not.toThrow()
    // Redux update still lands and the pending throttle is flushed (never cancelled).
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(flushFn).toHaveBeenCalledTimes(1)
    expect(cancelFn).not.toHaveBeenCalled()
  })

  it('handleBlockTransition with a barrier but a non-promise save resolves without tracking', async () => {
    const dispatch = vi.fn()
    const barrier = new WriteBarrier()
    storeState.messages.entities['assistant-1'] = createMessage({ id: 'assistant-1' })
    const manager = new BlockManager({
      dispatch,
      getState: () => storeState as never,
      saveUpdatedBlockToDB: vi.fn(),
      saveUpdatesToDB: vi.fn(),
      assistantMsgId: 'assistant-1',
      topicId: 'topic-1',
      barrier,
      executionState: new AssistantExecutionState(
        { id: 'assistant-1', topicId: 'topic-1', role: 'assistant', blocks: [] } as never,
        []
      ),
      throttledBlockUpdate: vi.fn(),
      flushAllThrottledUpdates: vi.fn(),
      cancelThrottledBlockUpdate: vi.fn(),
      drainMirrors: vi.fn()
    })
    await expect(
      manager.handleBlockTransition({ id: 'nb-legacy', messageId: 'assistant-1' } as never, MessageBlockType.MAIN_TEXT)
    ).resolves.toBeUndefined()
    expect(barrier.pendingCount).toBe(0)
    // Transition dispatches (message update + block upsert + block reference) all land.
    expect(dispatch.mock.calls.length).toBeGreaterThanOrEqual(3)
  })
})

describe('A3: latest Main-accepted execution wins (renderer mirror)', () => {
  const EPOCH = 'epoch-1'
  const ASSISTANT = {
    id: 'assistant-1',
    model: { id: 'm1', provider: 'p', name: 'n', group: 'g' },
    topics: [{ id: 'topic-1' }],
    settings: {}
  } as never

  beforeEach(() => {
    vi.clearAllMocks()
    resetAssistantExecutionMirrorForTests()
    abortMap.clear()
    storeState = {
      messages: { entities: {}, messageIdsByTopic: {} },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] }
    }
    mocks.transformMessagesAndFetch.mockResolvedValue(undefined)
    mocks.selectLoadedMessagesForTopic.mockImplementation(() => [])
    mocks.updateBlocks.mockResolvedValue(undefined)
    mocks.updateMessage.mockResolvedValue(undefined)
    mocks.updateMessageAndBlocks.mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
    mocks.consumeFileCleanupResult.mockResolvedValue(undefined)
  })

  const attempt = (messageId: string, attemptId: string, attemptRevision: number, attemptEpoch: string = EPOCH) => ({
    messageId,
    attemptId,
    attemptRevision,
    attemptEpoch
  })

  function setupLoadedAssistant(id = 'assistant-1') {
    const userMsg = createUserMessage()
    const assistantMsg = createMessage({ id, askId: userMsg.id, blocks: ['block-1'] })
    storeState.messages.entities[userMsg.id] = userMsg
    storeState.messages.entities[assistantMsg.id] = assistantMsg
    storeState.messages.messageIdsByTopic['topic-1'] = [userMsg.id, assistantMsg.id]
    syncMainRouteCap()
    storeState.messageBlocks.entities['block-1'] = { id: 'block-1', messageId: id }
    storeState.assistants.assistants = [
      { id: 'assistant-1', topics: [{ id: 'topic-1' }], settings: {}, prompt: '' } as never
    ]
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, assistantMsg])
    return { userMsg, assistantMsg }
  }

  const resendAckFor = (assistantMsg: Message, attempts: unknown[]) => ({
    affectedFileIds: [],
    remainingReferenceCounts: {},
    topicId: 'topic-1',
    askId: 'user-msg-1',
    userMessage: createUserMessage(),
    userBlocks: [],
    executionMessages: [{ message: assistantMsg, blocks: [] }],
    removedBlockIds: [],
    createdMessageIds: [],
    attempts
  })

  it('superseded execution: identity-scoped cancel, late stream/terminal/error writes suppressed, no loading release', async () => {
    const { resendMessageThunk } = await import('../messageThunk')
    const { userMsg, assistantMsg } = setupLoadedAssistant()
    const gateA = deferred<void>()
    const gateB = deferred<void>()
    const evidence: { fetchA?: any; fetchB?: any } = {}
    mocks.transformMessagesAndFetch.mockImplementation(async (fetchArgs: any) => {
      if (!evidence.fetchA) {
        evidence.fetchA = fetchArgs
        await gateA.promise
        return
      }
      evidence.fetchB = fetchArgs
      await gateB.promise
    })
    mocks.resendUserMessages.mockResolvedValueOnce(resendAckFor(assistantMsg, [attempt('assistant-1', 'attempt-A', 1)]))
    const dispatchA = vi.fn()
    const getState = () => storeState as never
    await resendMessageThunk('topic-1', userMsg, ASSISTANT)(dispatchA, getState as never)
    await flushMicrotasks()
    expect(evidence.fetchA).toBeDefined()
    const signalA = evidence.fetchA.options.signal as AbortSignal
    expect(signalA.aborted).toBe(false)

    // Newer Main-accepted reset (same epoch, higher revision) supersedes A.
    mocks.resendUserMessages.mockResolvedValueOnce(resendAckFor(assistantMsg, [attempt('assistant-1', 'attempt-B', 2)]))
    const dispatchB = vi.fn()
    await resendMessageThunk('topic-1', userMsg, ASSISTANT)(dispatchB, getState as never)
    await flushMicrotasks()
    expect(evidence.fetchB).toBeDefined()
    // Best-effort cancel reached only execution A, by identity.
    expect(signalA.aborted).toBe(true)

    // The winning execution writes with its own attempt.
    evidence.fetchB.blockManager.smartBlockUpdate('block-1', { content: 'B-final' }, MessageBlockType.MAIN_TEXT, true)
    await flushMicrotasks()
    const bAttempts = mocks.updateBlocks.mock.calls
      .filter(([blocks]: any[]) => (blocks as Array<{ id: string }>)[0]?.id === 'block-1')
      .map((c: any[]) => c[2])
    expect(bAttempts).toContain('attempt-B')

    // Late stale paths from A: stream write, error, terminal — all silent.
    const snapshot = {
      updateBlocks: mocks.updateBlocks.mock.calls.length,
      updateMessage: mocks.updateMessage.mock.calls.length,
      updateMessageAndBlocks: mocks.updateMessageAndBlocks.mock.calls.length,
      updateSingleBlock: mocks.updateSingleBlock.mock.calls.length
    }
    evidence.fetchA.callbacks.onError?.(new Error('late boom'))
    await evidence.fetchA.callbacks.onComplete?.(AssistantMessageStatus.SUCCESS, { usage: {} } as never)
    evidence.fetchA.blockManager.smartBlockUpdate('block-1', { content: 'stale-A' }, MessageBlockType.MAIN_TEXT, true)
    await flushMicrotasks()
    expect(mocks.updateBlocks.mock.calls.length).toBe(snapshot.updateBlocks)
    expect(mocks.updateMessage.mock.calls.length).toBe(snapshot.updateMessage)
    expect(mocks.updateMessageAndBlocks.mock.calls.length).toBe(snapshot.updateMessageAndBlocks)
    expect(mocks.updateSingleBlock.mock.calls.length).toBe(snapshot.updateSingleBlock)

    gateB.resolve()
    gateA.resolve()
    await flushMicrotasks()
    await flushMicrotasks()
    // Stale finally/terminal never released topic loading for the winner.
    for (const d of [dispatchA, dispatchB]) {
      const types = d.mock.calls.map(([a]: any[]) => a)
      expect(types.some((a: any) => a?.type === 'setTopicLoading' && a?.p?.loading === false)).toBe(false)
    }
  })

  it('reverse-revision ack (same epoch) is rejected: no projection, no queue, no cancel of the newer execution', async () => {
    const { resendMessageThunk } = await import('../messageThunk')
    const { userMsg, assistantMsg } = setupLoadedAssistant()
    const gate = deferred<void>()
    const evidence: { fetchArgs?: any } = {}
    mocks.transformMessagesAndFetch.mockImplementation(async (fetchArgs: any) => {
      evidence.fetchArgs = fetchArgs
      await gate.promise
    })
    mocks.resendUserMessages.mockResolvedValueOnce(
      resendAckFor(assistantMsg, [attempt('assistant-1', 'attempt-new', 5)])
    )
    const getState = () => storeState as never
    await resendMessageThunk('topic-1', userMsg, ASSISTANT)(vi.fn(), getState as never)
    await flushMicrotasks()
    const winnerSignal = evidence.fetchArgs.options.signal as AbortSignal

    // Older acceptance arrives late (reverse ACK).
    mocks.resendUserMessages.mockResolvedValueOnce(
      resendAckFor(assistantMsg, [attempt('assistant-1', 'attempt-old', 3)])
    )
    const dispatchStale = vi.fn()
    await resendMessageThunk('topic-1', userMsg, ASSISTANT)(dispatchStale, getState as never)
    await flushMicrotasks()

    expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(1)
    expect(winnerSignal.aborted).toBe(false)
    const staleTypes = dispatchStale.mock.calls.map(([a]: any[]) => a?.type)
    expect(staleTypes).not.toContain('updateMessage')
    // Cleanup ran exactly once — for the accepted rev-5 ack, not the stale one.
    expect(mocks.consumeFileCleanupResult).toHaveBeenCalledTimes(1)
    gate.resolve()
    await flushMicrotasks()
  })

  it('reset DB failure preserves the older accepted execution (no cancel, no supersession)', async () => {
    const { resendMessageThunk } = await import('../messageThunk')
    const { userMsg, assistantMsg } = setupLoadedAssistant()
    const gate = deferred<void>()
    const evidence: { fetchArgs?: any } = {}
    mocks.transformMessagesAndFetch.mockImplementation(async (fetchArgs: any) => {
      evidence.fetchArgs = fetchArgs
      await gate.promise
    })
    mocks.resendUserMessages.mockResolvedValueOnce(resendAckFor(assistantMsg, [attempt('assistant-1', 'attempt-A', 1)]))
    const getState = () => storeState as never
    await resendMessageThunk('topic-1', userMsg, ASSISTANT)(vi.fn(), getState as never)
    await flushMicrotasks()
    const signalA = evidence.fetchArgs.options.signal as AbortSignal

    mocks.resendUserMessages.mockRejectedValueOnce(new Error('db boom'))
    await expect(resendMessageThunk('topic-1', userMsg, ASSISTANT)(vi.fn(), getState as never)).rejects.toThrow(
      'db boom'
    )
    await flushMicrotasks()
    expect(signalA.aborted).toBe(false)
    expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(1)
    gate.resolve()
    await flushMicrotasks()
  })

  it('superseding one sibling cancels only that execution, never the same-ask sibling', async () => {
    const { resendMessageThunk, regenerateAssistantResponseThunk } = await import('../messageThunk')
    const userMsg = createUserMessage()
    const assistantA = createMessage({ id: 'assistant-A', askId: userMsg.id, blocks: ['block-A'] })
    const assistantB = createMessage({ id: 'assistant-B', askId: userMsg.id, blocks: ['block-B'] })
    storeState.messages.entities[userMsg.id] = userMsg
    storeState.messages.entities[assistantA.id] = assistantA
    storeState.messages.entities[assistantB.id] = assistantB
    storeState.messages.messageIdsByTopic['topic-1'] = [userMsg.id, assistantA.id, assistantB.id]
    syncMainRouteCap()
    storeState.messageBlocks.entities['block-A'] = { id: 'block-A', messageId: 'assistant-A' }
    storeState.messageBlocks.entities['block-B'] = { id: 'block-B', messageId: 'assistant-B' }
    storeState.assistants.assistants = [
      { id: 'assistant-1', topics: [{ id: 'topic-1' }], settings: {}, prompt: '' } as never
    ]
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, assistantA, assistantB])

    const gates = { 'assistant-A': deferred<void>(), 'assistant-B': deferred<void>() }
    const signals: Record<string, AbortSignal> = {}
    mocks.transformMessagesAndFetch.mockImplementation(async (fetchArgs: any) => {
      // Record only the FIRST signal per message (the ones supersession must reach).
      if (!(fetchArgs.assistantMsgId in signals)) signals[fetchArgs.assistantMsgId] = fetchArgs.options.signal
      await gates[fetchArgs.assistantMsgId as keyof typeof gates]?.promise
    })
    mocks.resendUserMessages.mockResolvedValueOnce({
      ...resendAckFor(assistantA, [attempt('assistant-A', 'attempt-A1', 1), attempt('assistant-B', 'attempt-B1', 2)]),
      executionMessages: [
        { message: assistantA, blocks: [] },
        { message: assistantB, blocks: [] }
      ]
    })
    const getState = () => storeState as never
    await resendMessageThunk('topic-1', userMsg, ASSISTANT)(vi.fn(), getState as never)
    await flushMicrotasks()
    expect(signals['assistant-A']).toBeDefined()
    expect(signals['assistant-B']).toBeDefined()

    // Regenerate ONLY assistant-A (same selected response retry).
    mocks.regenerateAssistantMessage.mockResolvedValueOnce({
      ...resendAckFor(assistantA, [attempt('assistant-A', 'attempt-A2', 3)])
    })
    gates['assistant-A'] = deferred<void>()
    await regenerateAssistantResponseThunk('topic-1', assistantA, ASSISTANT)(vi.fn(), getState as never)
    await flushMicrotasks()

    expect(signals['assistant-A'].aborted).toBe(true)
    expect(signals['assistant-B'].aborted).toBe(false)
    gates['assistant-A'].resolve()
    gates['assistant-B'].resolve()
    await flushMicrotasks()
  })

  it('initial send: genuine insert without a Main-minted attempt fails closed; with one it executes carrying it', async () => {
    const { sendMessage } = await import('../messageThunk')
    const userMsg = createUserMessage({ blocks: ['ub-1'] })
    const userBlocks = [
      { id: 'ub-1', messageId: userMsg.id, type: MessageBlockType.MAIN_TEXT, content: 'hi' }
    ] as never[]
    mocks.getAssistantSettings.mockReturnValue({
      contextWindowAnchor: { 'topic-1': { kind: 'active', groupKey: 'group-1' } }
    })
    const ackFor = (withAttempt: boolean) =>
      vi.fn(async (_topicId: string, message: any) => ({
        topicId: 'topic-1',
        messageId: message.id,
        branchId: null,
        createdMessageIds: [message.id],
        mutableMessageIds: [message.id],
        ...(withAttempt && message.role === 'assistant' ? { attempt: attempt(message.id, 'attempt-init', 1) } : {})
      }))
    const dispatch = vi.fn()
    const getState = () => storeState as never

    // Missing mapping on a genuinely inserted assistant: accepted user row,
    // but no provider execution and no bootstrapped carrier.
    mocks.appendMessage.mockImplementation(ackFor(false))
    const missing = await sendMessage(userMsg, userBlocks, ASSISTANT, 'topic-1')(dispatch, getState as never)
    await flushMicrotasks()
    expect(missing.accepted).toBe(true)
    expect(mocks.transformMessagesAndFetch).not.toHaveBeenCalled()

    // Minted mapping bound pre-queue: execution runs.
    mocks.appendMessage.mockImplementation(ackFor(true))
    const present = await sendMessage(userMsg, userBlocks, ASSISTANT, 'topic-1')(dispatch, getState as never)
    await flushMicrotasks()
    expect(present.accepted).toBe(true)
    expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(1)
  })
  // --- F1 audit residual: started-terminal races ---------------------------

  const enrichBlock = () => {
    storeState.messageBlocks.entities['block-1'] = {
      id: 'block-1',
      messageId: 'assistant-1',
      type: MessageBlockType.MAIN_TEXT,
      status: MessageBlockStatus.STREAMING,
      content: 'partial'
    }
    mocks.getAssistantSettings.mockReturnValue({})
    mocks.computeContextInfo.mockReturnValue({ uiMessages: [] })
  }

  const startExecutionA = async (dispatchA: ReturnType<typeof vi.fn>) => {
    const { resendMessageThunk } = await import('../messageThunk')
    const { userMsg, assistantMsg } = setupLoadedAssistant()
    enrichBlock()
    const gateA = deferred<void>()
    const gateB = deferred<void>()
    const evidence: { fetchA?: any; fetchB?: any } = {}
    mocks.transformMessagesAndFetch.mockImplementation(async (fetchArgs: any) => {
      if (!evidence.fetchA) {
        evidence.fetchA = fetchArgs
        await gateA.promise
        return
      }
      evidence.fetchB = fetchArgs
      await gateB.promise
    })
    mocks.resendUserMessages.mockResolvedValueOnce(resendAckFor(assistantMsg, [attempt('assistant-1', 'attempt-A', 1)]))
    const getState = () => storeState as never
    await resendMessageThunk('topic-1', userMsg, ASSISTANT)(dispatchA, getState as never)
    await flushMicrotasks()
    expect(evidence.fetchA).toBeDefined()
    const supersedeWithB = async () => {
      mocks.resendUserMessages.mockResolvedValueOnce(
        resendAckFor(assistantMsg, [attempt('assistant-1', 'attempt-B', 2)])
      )
      await resendMessageThunk('topic-1', userMsg, ASSISTANT)(vi.fn(), getState as never)
      await flushMicrotasks()
      expect(evidence.fetchB).toBeDefined()
    }
    return { userMsg, assistantMsg, gateA, gateB, evidence, supersedeWithB }
  }

  const terminalDispatches = (d: ReturnType<typeof vi.fn>) =>
    d.mock.calls
      .map(([a]: any[]) => a)
      .filter((a: any) => ['updateMessage', 'removeManyBlocks', 'updateOneBlock', 'upsertManyBlocks'].includes(a?.type))

  it('started onComplete gated at quiesce, then superseded: no final persist, no terminal Redux, no rename/emit', async () => {
    const dispatchA = vi.fn()
    const { gateA, gateB, evidence, supersedeWithB } = await startExecutionA(dispatchA)
    const emitSpy = vi.spyOn(EventEmitter, 'emit')
    try {
      const quiesceGate = deferred<void>()
      vi.spyOn(evidence.fetchA.blockManager, 'quiesceWrites').mockImplementationOnce(async () => {
        await quiesceGate.promise
      })
      const terminalBefore = terminalDispatches(dispatchA).length
      const done = evidence.fetchA.callbacks.onComplete(AssistantMessageStatus.SUCCESS, {
        metrics: {},
        usage: { total_tokens: 1, prompt_tokens: 1, completion_tokens: 1 }
      } as never)
      await flushMicrotasks()
      await supersedeWithB()
      const dispatchCountAtSupersede = dispatchA.mock.calls.length
      quiesceGate.resolve()
      await done
      await flushMicrotasks()
      expect(mocks.updateMessageAndBlocks).not.toHaveBeenCalled()
      expect(dispatchA.mock.calls.length).toBe(dispatchCountAtSupersede)
      expect(terminalDispatches(dispatchA)).toHaveLength(terminalBefore)
      expect(mocks.autoRenameTopic).not.toHaveBeenCalled()
      expect(emitSpy.mock.calls.filter(([e]: any[]) => e === EVENT_NAMES.MESSAGE_COMPLETE)).toEqual([])
    } finally {
      emitSpy.mockRestore()
      gateA.resolve()
      gateB.resolve()
      await flushMicrotasks()
    }
  })

  it('started onComplete gated at final save, then superseded: committed save does not resume into Redux/rename/emit', async () => {
    const dispatchA = vi.fn()
    const { gateA, gateB, evidence, supersedeWithB } = await startExecutionA(dispatchA)
    const emitSpy = vi.spyOn(EventEmitter, 'emit')
    try {
      const saveGate = deferred<void>()
      mocks.updateMessageAndBlocks.mockImplementationOnce(async () => {
        await saveGate.promise
        return { affectedFileIds: [], remainingReferenceCounts: {} }
      })
      const terminalBefore = terminalDispatches(dispatchA).length
      const done = evidence.fetchA.callbacks.onComplete(AssistantMessageStatus.SUCCESS, {
        metrics: {},
        usage: { total_tokens: 1, prompt_tokens: 1, completion_tokens: 1 }
      } as never)
      await flushMicrotasks()
      await flushMicrotasks()
      expect(mocks.updateMessageAndBlocks).toHaveBeenCalledTimes(1)
      await supersedeWithB()
      saveGate.resolve()
      await done
      await flushMicrotasks()
      expect(terminalDispatches(dispatchA)).toHaveLength(terminalBefore)
      expect(mocks.autoRenameTopic).not.toHaveBeenCalled()
      expect(emitSpy.mock.calls.filter(([e]: any[]) => e === EVENT_NAMES.MESSAGE_COMPLETE)).toEqual([])
    } finally {
      emitSpy.mockRestore()
      gateA.resolve()
      gateB.resolve()
      await flushMicrotasks()
    }
  })

  it('started onComplete gated at usage estimate, then superseded: no final persist reaches DB', async () => {
    const dispatchA = vi.fn()
    const { gateA, gateB, evidence, supersedeWithB } = await startExecutionA(dispatchA)
    try {
      const estimateGate = deferred<void>()
      mocks.estimateMessagesUsage.mockImplementationOnce(async () => {
        await estimateGate.promise
        return { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1 }
      })
      const terminalBefore = terminalDispatches(dispatchA).length
      const done = evidence.fetchA.callbacks.onComplete(AssistantMessageStatus.SUCCESS, {
        metrics: {},
        usage: { total_tokens: 0, prompt_tokens: 0, completion_tokens: 0 }
      } as never)
      await flushMicrotasks()
      await flushMicrotasks()
      expect(mocks.estimateMessagesUsage).toHaveBeenCalledTimes(1)
      await supersedeWithB()
      estimateGate.resolve()
      await done
      await flushMicrotasks()
      expect(mocks.updateMessageAndBlocks).not.toHaveBeenCalled()
      expect(terminalDispatches(dispatchA)).toHaveLength(terminalBefore)
      expect(mocks.autoRenameTopic).not.toHaveBeenCalled()
    } finally {
      gateA.resolve()
      gateB.resolve()
      await flushMicrotasks()
    }
  })

  it('started onError gated at quiesce, then superseded: no terminal Redux/persist/emit from the stale error path', async () => {
    const dispatchA = vi.fn()
    const { gateA, gateB, evidence, supersedeWithB } = await startExecutionA(dispatchA)
    const emitSpy = vi.spyOn(EventEmitter, 'emit')
    try {
      const quiesceGate = deferred<void>()
      vi.spyOn(evidence.fetchA.blockManager, 'quiesceWrites').mockImplementationOnce(async () => {
        await quiesceGate.promise
      })
      const terminalBefore = terminalDispatches(dispatchA).length
      const done = evidence.fetchA.callbacks.onError(new Error('late boom'))
      await flushMicrotasks()
      await supersedeWithB()
      const snapshot = {
        updateMessage: mocks.updateMessage.mock.calls.length,
        updateMessageAndBlocks: mocks.updateMessageAndBlocks.mock.calls.length,
        dispatch: dispatchA.mock.calls.length
      }
      quiesceGate.resolve()
      await done
      await flushMicrotasks()
      expect(dispatchA.mock.calls.length).toBe(snapshot.dispatch)
      expect(terminalDispatches(dispatchA)).toHaveLength(terminalBefore)
      expect(mocks.updateMessage.mock.calls.length).toBe(snapshot.updateMessage)
      expect(mocks.updateMessageAndBlocks.mock.calls.length).toBe(snapshot.updateMessageAndBlocks)
      expect(emitSpy.mock.calls.filter(([e]: any[]) => e === EVENT_NAMES.MESSAGE_COMPLETE)).toEqual([])
    } finally {
      emitSpy.mockRestore()
      gateA.resolve()
      gateB.resolve()
      await flushMicrotasks()
    }
  })

  it('queued-before-dequeue claim: superseded queued identity cannot start, latest can', async () => {
    const a = createAssistantExecutionIdentity('topic-1', 'assistant-1', 'attempt-A', 1, EPOCH)
    const b = createAssistantExecutionIdentity('topic-1', 'assistant-1', 'attempt-B', 2, EPOCH)
    expect(installAcceptedAssistantExecution(a)).toBe(true)
    expect(installAcceptedAssistantExecution(b)).toBe(true)
    // A dequeues late (already superseded at queue time): claim fails closed.
    expect(claimAssistantExecutionForStart(a)).toBe(false)
    expect(claimAssistantExecutionForStart(b)).toBe(true)
  })

  it('initial send: non-genuine (patched) ack without mapping publishes but starts no generation; legacy id-only mapping likewise', async () => {
    const { sendMessage } = await import('../messageThunk')
    const userMsg = createUserMessage({ blocks: ['ub-1'] })
    const userBlocks = [
      { id: 'ub-1', messageId: userMsg.id, type: MessageBlockType.MAIN_TEXT, content: 'hi' }
    ] as never[]
    mocks.getAssistantSettings.mockReturnValue({
      contextWindowAnchor: { 'topic-1': { kind: 'active', groupKey: 'group-1' } }
    })
    const ackFor = (attemptEntry: unknown) =>
      vi.fn(async (_topicId: string, message: any) => ({
        topicId: 'topic-1',
        messageId: message.id,
        branchId: null,
        // Patched/non-genuine ack: the assistant row already existed.
        createdMessageIds: message.role === 'assistant' ? [] : [message.id],
        mutableMessageIds: [message.id],
        ...(message.role === 'assistant' && attemptEntry ? { attempt: attemptEntry } : {})
      }))
    const dispatch = vi.fn()
    const getState = () => storeState as never

    // Missing mapping entirely.
    mocks.appendMessage.mockImplementation(ackFor(undefined))
    const missing = await sendMessage(userMsg, userBlocks, ASSISTANT, 'topic-1')(dispatch, getState as never)
    await flushMicrotasks()
    expect(missing.accepted).toBe(true)
    expect(mocks.transformMessagesAndFetch).not.toHaveBeenCalled()
    // Ack projection still published (user + assistant publish dispatches ran).
    expect(dispatch.mock.calls.length).toBeGreaterThan(0)
    // No identity was installed for the acknowledged assistant stub: nothing
    // exists for a later reset to supersede under a local fallback.
    const assistantStubId = mocks.appendMessage.mock.calls
      .map((c: any[]) => c[1])
      .filter((m: any) => m?.role === 'assistant')
      .at(-1)?.id
    expect(assistantStubId).toBeDefined()
    expect(getLatestAssistantExecution('topic-1', assistantStubId)).toBeUndefined()

    // Legacy id-only mapping (no revision/epoch) is unusable: still no generation.
    mocks.appendMessage.mockImplementation(ackFor({ messageId: 'whatever', attemptId: 'attempt-legacy' }))
    const legacy = await sendMessage(userMsg, userBlocks, ASSISTANT, 'topic-1')(dispatch, getState as never)
    await flushMicrotasks()
    expect(legacy.accepted).toBe(true)
    expect(mocks.transformMessagesAndFetch).not.toHaveBeenCalled()
  })
})
