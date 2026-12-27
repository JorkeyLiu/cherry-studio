/**
 * Only-unavailable finalization of an ordinary send.
 *
 * Reported defect: a message whose attachments are all provably unavailable on
 * this device (file removed outside the app / imported without payload) was
 * reported through the request-error channel, which rendered an inline failed
 * answer after the top notice.
 *
 * Required lifecycle, proven here end to end at the send entry point:
 * - the user message is still persisted and published (the turn stays visible);
 * - no assistant stub is appended, so no empty/failed answer row exists;
 * - no provider request is queued at all;
 * - the top notice is emitted exactly once;
 * - the topic loading state is returned to not-loading (nothing sticks);
 * - text-only and text+usable-attachment sends keep the unchanged path.
 */
import type { FileMetadata } from '@renderer/types'
import type { FileMessageBlock, Message, MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType, UserMessageStatus } from '@renderer/types/newMessage'
import PQueue from 'p-queue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks, queueState } = vi.hoisted(() => {
  const queueState = { size: 0, pending: 0, realQueue: null as PQueue | null }
  const mocks = {
    ensureTopicAnchorEstablished: vi.fn(),
    appendMessage: vi.fn(),
    fetchMessagesWindow: vi.fn(),
    applyAppendAck: vi.fn((p: unknown) => ({ type: 'newMessages/applyAppendAcknowledgment', payload: p })),
    applyAppendAcks: vi.fn((p: unknown) => ({ type: 'newMessages/applyAppendAcknowledgments', payload: p })),
    upsertManyBlocks: vi.fn((p: unknown) => ({ type: 'upsertManyBlocks', payload: p })),
    updateTopicUpdatedAt: vi.fn((p: unknown) => ({ type: 'updateTopicUpdatedAt', payload: p })),
    setTopicLoading: vi.fn((p: unknown) => ({ type: 'newMessages/setTopicLoading', payload: p })),
    setTopicFulfilled: vi.fn((p: unknown) => ({ type: 'newMessages/setTopicFulfilled', payload: p })),
    queueAdd: vi.fn(),
    waitForTopicQueue: vi.fn(async () => undefined),
    transformMessagesAndFetch: vi.fn(),
    toastError: vi.fn(),
    exists: vi.fn(),
    asstCounter: 0
  }
  return { mocks, queueState }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('@renderer/services/anchorService', () => ({
  ensureTopicAnchorEstablished: mocks.ensureTopicAnchorEstablished,
  buildGroupList: vi.fn(() => []),
  transferAnchorsAfterDeletion: vi.fn(),
  anchorKeyForRoute: (topicId: string, route: string | null) => (route ? `${topicId}:${route}` : topicId),
  transferAnchorsWithAuthorityGroupKeys: vi.fn()
}))

vi.mock('@renderer/services/db', () => ({
  dbService: {
    appendMessage: mocks.appendMessage,
    fetchMessagesWindow: mocks.fetchMessagesWindow,
    updateMessage: vi.fn(),
    updateBlocks: vi.fn(),
    updateSingleBlock: vi.fn(),
    bulkAddBlocks: vi.fn(),
    updateMessageAndBlocks: vi.fn()
  }
}))

vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  consumeFileCleanupResult: vi.fn(),
  restoreOrdinaryTopic: vi.fn(),
  softDeleteOrdinaryTopic: vi.fn()
}))

vi.mock('@renderer/utils/messageUtils/create', () => ({
  createAssistantMessage: vi.fn((_assistantId: string, topicId: string) => {
    mocks.asstCounter += 1
    return {
      id: `asst-${topicId}-${mocks.asstCounter}`,
      assistantId: _assistantId,
      topicId,
      role: 'assistant',
      askId: 'user-1',
      status: 'pending',
      blocks: []
    }
  }),
  createTranslationBlock: vi.fn(),
  resetAssistantMessage: vi.fn()
}))

vi.mock('@renderer/store/messageBlock', () => ({
  upsertManyBlocks: mocks.upsertManyBlocks,
  removeManyBlocks: vi.fn(),
  updateOneBlock: vi.fn(),
  upsertOneBlock: vi.fn(),
  messageBlocksSelectors: { selectById: () => undefined }
}))

vi.mock('@renderer/store/assistants', () => ({
  updateTopicUpdatedAt: mocks.updateTopicUpdatedAt
}))

vi.mock('@renderer/utils/queue', () => ({
  getTopicQueue: () => ({
    add: mocks.queueAdd,
    get size() {
      return queueState.realQueue?.size ?? queueState.size
    },
    get pending() {
      return queueState.realQueue?.pending ?? queueState.pending
    }
  }),
  waitForTopicQueue: mocks.waitForTopicQueue
}))

vi.mock('@renderer/utils/abortController', () => ({
  addAbortController: vi.fn(),
  removeAbortController: vi.fn()
}))

vi.mock('@renderer/services/ApiService', () => ({
  transformMessagesAndFetch: mocks.transformMessagesAndFetch
}))

vi.mock('@renderer/services/messageStreaming/callbacks', () => ({
  createCallbacks: vi.fn(() => ({}))
}))

vi.mock('@renderer/services/messageStreaming/BlockManager', () => ({
  BlockManager: class MockBlockManager {}
}))

vi.mock('@renderer/services/messageStreaming/executionState', () => ({
  createAssistantExecutionState: vi.fn(() => ({}))
}))

vi.mock('@renderer/services/messageStreaming/writeBarrier', () => ({
  WriteBarrier: class MockWriteBarrier {
    track = vi.fn()
  }
}))

vi.mock('@renderer/services/StreamProcessingService', () => ({
  createStreamProcessor: vi.fn(() => vi.fn())
}))

vi.mock('@renderer/services/SpanManagerService', () => ({
  endSpan: vi.fn()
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

vi.mock('@renderer/i18n', () => ({
  default: { t: (k: string) => k }
}))

interface StoreState {
  assistants: {
    assistants: Array<{
      id: string
      prompt?: string
      settings?: Record<string, unknown>
      topics?: Array<{ id: string }>
    }>
  }
  messages: {
    entities: Record<string, Message>
    messageIdsByTopic: Record<string, string[]>
    loadingByTopic: Record<string, boolean>
    fulfilledByTopic: Record<string, boolean>
    currentTopicId: string | null
  }
  messageBlocks: { entities: Record<string, MessageBlock> }
  topicBranch?: {
    branchesByTopic: Record<string, unknown[]>
    activeBranchIdByTopic: Record<string, string | null>
    routeGenerationByTopic: Record<string, number>
  }
}

let storeState: StoreState

vi.mock('@renderer/store', () => ({
  default: {
    dispatch: vi.fn(),
    getState: () => storeState
  },
  useAppDispatch: () => vi.fn()
}))

vi.mock('@renderer/store/newMessage', () => ({
  newMessagesActions: {
    addMessage: vi.fn((p: unknown) => ({ type: 'newMessages/addMessage', payload: p })),
    applyAppendAcknowledgment: mocks.applyAppendAck,
    applyAppendAcknowledgments: mocks.applyAppendAcks,
    messagesReceived: vi.fn(),
    setTopicLoading: mocks.setTopicLoading,
    setTopicFulfilled: mocks.setTopicFulfilled
  },
  selectLoadedMessagesForTopic: () => []
}))

// --- Helpers --------------------------------------------------------------

const TS = '2026-01-01T00:00:00.000Z'

function storedFile(id: string): FileMetadata {
  return {
    id,
    origin_name: `${id}.pdf`,
    name: `${id}.pdf`,
    path: `/managed/files/${id}.pdf`,
    created_at: TS,
    size: 2048,
    ext: '.pdf',
    type: 'document',
    count: 1
  } as unknown as FileMetadata
}

function fileBlock(messageId: string, id: string): FileMessageBlock {
  return {
    id: `block-${id}`,
    messageId,
    type: MessageBlockType.FILE,
    createdAt: TS,
    updatedAt: TS,
    status: MessageBlockStatus.SUCCESS,
    file: storedFile(id)
  } as unknown as FileMessageBlock
}

const userMessage = (blocks: string[]): Message =>
  ({
    id: 'user-1',
    role: 'user',
    assistantId: 'asst-1',
    topicId: 't-1',
    status: UserMessageStatus.SUCCESS,
    blocks
  }) as unknown as Message

const makeAssistant = () => ({ id: 'asst-1', settings: { contextCount: 5 } })

function freshState(): StoreState {
  return {
    assistants: { assistants: [{ id: 'asst-1', settings: { contextCount: 5 }, topics: [{ id: 't-1' }] }] },
    messages: {
      entities: {},
      messageIdsByTopic: { 't-1': [] },
      loadingByTopic: {},
      fulfilledByTopic: {},
      currentTopicId: null
    },
    messageBlocks: { entities: {} },
    topicBranch: {
      branchesByTopic: {},
      activeBranchIdByTopic: {},
      routeGenerationByTopic: {}
    }
  }
}

function echoAck(
  topicId: string,
  message: { id: string },
  _b: unknown,
  _i: unknown,
  _c: unknown,
  _a: unknown,
  branchId: unknown
) {
  return {
    topicId,
    branchId: (branchId as string | null | undefined) ?? null,
    messageId: message.id,
    createdMessageIds: [message.id],
    mutableMessageIds: [message.id]
  }
}

// --- Tests ----------------------------------------------------------------

describe('sendMessage — only-unavailable attachments finish the send cleanly', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.asstCounter = 0
    mocks.appendMessage.mockImplementation(echoAck as never)
    mocks.queueAdd.mockImplementation(async () => {})
    mocks.transformMessagesAndFetch.mockResolvedValue(undefined)
    mocks.exists.mockResolvedValue(false)
    mocks.waitForTopicQueue.mockImplementation(async () => undefined)
    queueState.size = 0
    queueState.pending = 0
    queueState.realQueue = null
    storeState = freshState()
    ;(window as any).toast = { error: mocks.toastError, success: vi.fn(), warning: vi.fn(), info: vi.fn() }
    ;(window as any).api = { file: { exists: mocks.exists } }
  })

  it('finalizes without an assistant stub, provider request, or error chunk', { timeout: 60_000 }, async () => {
    const { sendMessage } = await import('../messageThunk')
    const dispatch = vi.fn()
    const block = fileBlock('user-1', 'missing-doc')

    await sendMessage(
      userMessage([block.id]),
      [block],
      makeAssistant() as never,
      't-1'
    )(dispatch, () => storeState as never)

    // The user message itself is still persisted and published: the turn stays
    // visible, and only the send is skipped.
    expect(mocks.appendMessage).toHaveBeenCalledTimes(1)
    expect(mocks.applyAppendAck).toHaveBeenCalledTimes(1)
    expect(mocks.applyAppendAck.mock.calls[0][0]).toEqual(
      expect.objectContaining({ message: expect.objectContaining({ id: 'user-1' }) })
    )

    // No assistant row was created, so no empty or failed answer can render.
    expect(
      mocks.appendMessage.mock.calls.some((call) => String((call[1] as { id: string }).id).startsWith('asst-'))
    ).toBe(false)

    // No provider execution was queued or started: nothing can produce an
    // inline error block.
    expect(mocks.queueAdd).not.toHaveBeenCalled()
    expect(mocks.transformMessagesAndFetch).not.toHaveBeenCalled()

    // The existing top notice is the whole user-visible result, emitted once.
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).toHaveBeenCalledWith('message.error.attachment.unavailable_skipped')

    // Loading does not stick.
    expect(mocks.setTopicLoading).toHaveBeenCalledWith({ topicId: 't-1', loading: false })
    expect(mocks.setTopicLoading).not.toHaveBeenCalledWith({ topicId: 't-1', loading: true })
  })

  it('a text-only send keeps the unchanged path (assistant stub + queued request)', { timeout: 60_000 }, async () => {
    const { sendMessage } = await import('../messageThunk')
    const dispatch = vi.fn()
    const textBlock = {
      id: 'block-text',
      messageId: 'user-1',
      type: MessageBlockType.MAIN_TEXT,
      content: 'hello',
      createdAt: TS,
      updatedAt: TS,
      status: MessageBlockStatus.SUCCESS
    } as unknown as MessageBlock

    await sendMessage(
      userMessage([textBlock.id]),
      [textBlock],
      makeAssistant() as never,
      't-1'
    )(dispatch, () => storeState as never)

    expect(mocks.appendMessage).toHaveBeenCalledTimes(2)
    expect(mocks.queueAdd).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('a missing attachment alongside text still sends the text (notice, no skip)', { timeout: 60_000 }, async () => {
    const { sendMessage } = await import('../messageThunk')
    const dispatch = vi.fn()
    const textBlock = {
      id: 'block-text-2',
      messageId: 'user-1',
      type: MessageBlockType.MAIN_TEXT,
      content: 'question',
      createdAt: TS,
      updatedAt: TS,
      status: MessageBlockStatus.SUCCESS
    } as unknown as MessageBlock
    const block = fileBlock('user-1', 'missing-doc-2')

    await sendMessage(
      userMessage([textBlock.id, block.id]),
      [textBlock, block],
      makeAssistant() as never,
      't-1'
    )(dispatch, () => storeState as never)

    // The request is attempted: the request boundary skips the missing
    // attachment and emits the single notice there.
    expect(mocks.appendMessage).toHaveBeenCalledTimes(2)
    expect(mocks.queueAdd).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it(
    'finishTopicLoading waits out the idle-boundary re-check before releasing loading',
    { timeout: 60_000 },
    async () => {
      const { sendMessage } = await import('../messageThunk')
      const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
      // Gate every queue-wait round so the finish owner parks deterministically
      // at each idle boundary instead of racing microtasks. The mock mirrors
      // the production `waitForTopicQueue` contract: after each idle it
      // re-checks size+pending and only returns once the queue is drained
      // (the production loop itself is covered by the real-PQueue tests in
      // utils/__tests__/queue.test.ts).
      const waitGates: Array<() => void> = []
      mocks.waitForTopicQueue.mockImplementation(async () => {
        while (true) {
          await new Promise<void>((resolve) => {
            waitGates.push(resolve)
          })
          if (queueState.pending + queueState.size === 0) return
        }
      })
      // A task is still pending when the first idle boundary is reached.
      queueState.pending = 1
      const dispatch = vi.fn()
      const textBlock = {
        id: 'block-text-finish',
        messageId: 'user-1',
        type: MessageBlockType.MAIN_TEXT,
        content: 'hello',
        createdAt: TS,
        updatedAt: TS,
        status: MessageBlockStatus.SUCCESS
      } as unknown as MessageBlock

      await sendMessage(
        userMessage([textBlock.id]),
        [textBlock],
        makeAssistant() as never,
        't-1'
      )(dispatch, () => storeState as never)

      // The finish owner is parked at the first wait; nothing released yet.
      expect(waitGates).toHaveLength(1)
      expect(mocks.setTopicLoading).not.toHaveBeenCalledWith({ topicId: 't-1', loading: false })

      // Idle boundary reached, but the re-check sees the pending task: the
      // wait must continue instead of releasing false/fulfilled.
      waitGates[0]()
      await tick()
      expect(waitGates).toHaveLength(2)
      expect(mocks.setTopicLoading).not.toHaveBeenCalledWith({ topicId: 't-1', loading: false })
      expect(mocks.setTopicFulfilled).not.toHaveBeenCalledWith({ topicId: 't-1', fulfilled: true })

      // Queue truly drained: the re-check passes and loading is released.
      queueState.pending = 0
      waitGates[1]()
      await tick()
      expect(mocks.setTopicLoading).toHaveBeenCalledWith({ topicId: 't-1', loading: false })
      expect(mocks.setTopicFulfilled).toHaveBeenCalledWith({ topicId: 't-1', fulfilled: true })
    }
  )

  it(
    'two genuinely running same-topic tasks: loading is released only after the second settles',
    { timeout: 60_000 },
    async () => {
      const { sendMessage } = await import('../messageThunk')
      const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
      // Bounded condition waits (never fixed sleeps): each execution parks on
      // its own provider gate, so the condition is reached exactly when the
      // gated task settles — no timing races.
      const until = async (condition: () => boolean): Promise<void> => {
        for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) {
          await tick()
        }
        expect(condition()).toBe(true)
      }
      // A real PQueue (the same class the production topic queue wraps, with
      // its default concurrency) backs getTopicQueue for this test only, so
      // both sends are genuinely admitted and running concurrently.
      const realQueue = new PQueue()
      queueState.realQueue = realQueue
      mocks.queueAdd.mockImplementation((task: unknown) => {
        const admitted = realQueue.add(task as () => Promise<unknown>)
        void admitted.catch(() => undefined)
        return admitted
      })
      mocks.waitForTopicQueue.mockImplementation(async () => {
        await realQueue.onIdle()
      })
      const providerGates: Array<() => void> = []
      mocks.transformMessagesAndFetch.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            providerGates.push(resolve)
          })
      )
      const textBlock = (id: string, messageId: string): MessageBlock =>
        ({
          id,
          messageId,
          type: MessageBlockType.MAIN_TEXT,
          content: 'hello',
          createdAt: TS,
          updatedAt: TS,
          status: MessageBlockStatus.SUCCESS
        }) as unknown as MessageBlock
      const dispatch = vi.fn()
      const getState = () => storeState as never
      try {
        await sendMessage(
          { ...userMessage(['block-conc-1']), id: 'user-conc-1' },
          [textBlock('block-conc-1', 'user-conc-1')],
          makeAssistant() as never,
          't-1'
        )(dispatch, getState)
        await sendMessage(
          { ...userMessage(['block-conc-2']), id: 'user-conc-2' },
          [textBlock('block-conc-2', 'user-conc-2')],
          makeAssistant() as never,
          't-1'
        )(dispatch, getState)

        // Both sends were admitted to the same real queue and both executions
        // are genuinely running (pending, not serialized behind one another):
        // each is parked at its own provider gate.
        await until(() => providerGates.length === 2)
        expect(mocks.queueAdd).toHaveBeenCalledTimes(2)
        expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(2)
        expect(realQueue.pending).toBe(2)
        expect(realQueue.size).toBe(0)

        // The first execution settles while the second remains running; the
        // finish owners must not release loading/fulfilled yet.
        providerGates[0]()
        await until(() => realQueue.pending === 1)
        await tick()
        expect(mocks.setTopicLoading).not.toHaveBeenCalledWith({ topicId: 't-1', loading: false })
        expect(mocks.setTopicFulfilled).not.toHaveBeenCalledWith({ topicId: 't-1', fulfilled: true })

        // Only once the second execution settles does the queue drain and the
        // finish owner release loading/fulfilled.
        providerGates[1]()
        await until(() => realQueue.pending === 0 && realQueue.size === 0)
        await until(() =>
          mocks.setTopicLoading.mock.calls.some((call) => {
            const payload = call[0] as { topicId?: string; loading?: boolean }
            return payload.topicId === 't-1' && payload.loading === false
          })
        )
        expect(mocks.setTopicLoading).toHaveBeenCalledWith({ topicId: 't-1', loading: false })
        expect(mocks.setTopicFulfilled).toHaveBeenCalledWith({ topicId: 't-1', fulfilled: true })
      } finally {
        for (const release of providerGates) release()
        queueState.realQueue = null
      }
    }
  )
})
