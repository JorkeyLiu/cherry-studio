/**
 * Production `finishTopicLoading` against the REAL per-topic queue.
 *
 * The queue module is not mocked here: send admission, idle reclamation and
 * the finish owner's boundary re-check all run through the production
 * `queue.ts`. Two idle-boundary admissions must not lose the topic loading
 * state to the first finish: work admitted from a second `onIdle()`
 * continuation on the replacement queue, and work admitted synchronously
 * from the queue-idle callback during the idle emission. A send with
 * nothing executable must neither create a queue nor stick loading.
 */
import type { FileMetadata } from '@renderer/types'
import type { FileMessageBlock, Message, MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType, UserMessageStatus } from '@renderer/types/newMessage'
import { __test_getTopicQueue, __test_hasTopicQueue, clearAllQueues, getTopicQueue } from '@renderer/utils/queue'
import { registerQueueIdleCallback } from '@renderer/utils/queueIdle'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks } = vi.hoisted(() => {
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
    transformMessagesAndFetch: vi.fn(),
    toastError: vi.fn(),
    exists: vi.fn(),
    asstCounter: 0
  }
  return { mocks }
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
  endSpan: vi.fn(),
  endTrace: vi.fn()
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

const TS = '2026-01-01T00:00:00.000Z'

function storedFile(id: string): FileMetadata {
  return {
    id,
    origin_name: `${id}.pdf`,
    name: `${id}.pdf`,
    path: `/managed/files/${id}.pdf`,
    createdAt: TS,
    updatedAt: TS,
    status: MessageBlockStatus.SUCCESS,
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

function textBlock(id: string, messageId: string): MessageBlock {
  return {
    id,
    messageId,
    type: MessageBlockType.MAIN_TEXT,
    content: 'hello',
    createdAt: TS,
    updatedAt: TS,
    status: MessageBlockStatus.SUCCESS
  } as unknown as MessageBlock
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

let echoAttemptRevision = 0

function echoAck(
  topicId: string,
  message: { id: string },
  _b: unknown,
  _i: unknown,
  _c: unknown,
  _a: unknown,
  branchId: unknown
) {
  const isAssistant = (message as { role?: string }).role === 'assistant'
  return {
    topicId,
    branchId: (branchId as string | null | undefined) ?? null,
    messageId: message.id,
    createdMessageIds: [message.id],
    mutableMessageIds: [message.id],
    ...(isAssistant
      ? {
          attempt: {
            messageId: message.id,
            attemptId: `attempt-init-${message.id}`,
            attemptRevision: ++echoAttemptRevision,
            attemptEpoch: 'test-epoch'
          }
        }
      : {})
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const until = async (condition: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await tick()
  }
  expect(condition()).toBe(true)
}

const gate = (): { promise: Promise<void>; release: () => void } => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

const loadingReleased = (): boolean =>
  mocks.setTopicLoading.mock.calls.some((call) => {
    const payload = call[0] as { topicId?: string; loading?: boolean }
    return payload.topicId === 't-1' && payload.loading === false
  })

describe('finishTopicLoading — real queue idle-boundary admission', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.asstCounter = 0
    mocks.appendMessage.mockImplementation(echoAck as never)
    mocks.transformMessagesAndFetch.mockResolvedValue(undefined)
    mocks.exists.mockResolvedValue(false)
    clearAllQueues()
    storeState = freshState()
    ;(window as any).toast = { error: mocks.toastError, success: vi.fn(), warning: vi.fn(), info: vi.fn() }
    ;(window as any).api = { file: { exists: mocks.exists } }
  })

  it(
    'does not release loading when a second onIdle continuation admits gated work on the replacement queue',
    { timeout: 60_000 },
    async () => {
      const { sendMessage } = await import('../messageThunk')
      const providerGates: Array<() => void> = []
      mocks.transformMessagesAndFetch.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            providerGates.push(resolve)
          })
      )
      const second = gate()
      const dispatch = vi.fn()
      const block = textBlock('block-finish-boundary', 'user-1')

      try {
        await sendMessage(
          userMessage([block.id]),
          [block],
          makeAssistant() as never,
          't-1'
        )(dispatch, () => storeState as never)
        // The execution is genuinely running on the real topic queue, and
        // the send finally has already started (and parked) the finish owner.
        await until(() => providerGates.length === 1)
        const firstQueue = __test_getTopicQueue('t-1')
        expect(firstQueue).toBeDefined()

        // Register the boundary admission AFTER the finish owner parked:
        // its continuation runs after the first queue goes idle and admits
        // gated work onto the replacement queue.
        let admitted = false
        void firstQueue!.onIdle().then(() => {
          admitted = true
          void getTopicQueue('t-1').add(async () => {
            await second.promise
          })
        })

        providerGates[0]()
        await until(() => admitted)
        await tick()
        await tick()

        expect(__test_getTopicQueue('t-1')).not.toBe(firstQueue)
        expect(__test_getTopicQueue('t-1')!.pending).toBe(1)
        expect(loadingReleased()).toBe(false)
        expect(mocks.setTopicFulfilled).not.toHaveBeenCalledWith({ topicId: 't-1', fulfilled: true })

        second.release()
        await until(() => loadingReleased())
        expect(mocks.setTopicFulfilled).toHaveBeenCalledWith({ topicId: 't-1', fulfilled: true })
      } finally {
        for (const release of providerGates) release()
        second.release()
        await tick()
        clearAllQueues()
      }
    }
  )

  it(
    'does not release loading when the queue-idle callback synchronously admits gated work on the replacement queue',
    { timeout: 60_000 },
    async () => {
      const { sendMessage } = await import('../messageThunk')
      const providerGates: Array<() => void> = []
      mocks.transformMessagesAndFetch.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            providerGates.push(resolve)
          })
      )
      const second = gate()
      let admitted = false
      const unsubscribe = registerQueueIdleCallback((topicId) => {
        if (topicId !== 't-1' || admitted) return
        admitted = true
        void getTopicQueue('t-1').add(async () => {
          await second.promise
        })
      })
      const dispatch = vi.fn()
      const block = textBlock('block-finish-callback', 'user-1')

      try {
        await sendMessage(
          userMessage([block.id]),
          [block],
          makeAssistant() as never,
          't-1'
        )(dispatch, () => storeState as never)
        await until(() => providerGates.length === 1)
        const firstQueue = __test_getTopicQueue('t-1')
        expect(firstQueue).toBeDefined()

        providerGates[0]()
        await until(() => admitted)
        await tick()
        await tick()

        expect(__test_getTopicQueue('t-1')).not.toBe(firstQueue)
        expect(__test_getTopicQueue('t-1')!.pending).toBe(1)
        expect(loadingReleased()).toBe(false)
        expect(mocks.setTopicFulfilled).not.toHaveBeenCalledWith({ topicId: 't-1', fulfilled: true })

        second.release()
        await until(() => loadingReleased())
        expect(mocks.setTopicFulfilled).toHaveBeenCalledWith({ topicId: 't-1', fulfilled: true })
      } finally {
        unsubscribe()
        for (const release of providerGates) release()
        second.release()
        await tick()
        clearAllQueues()
      }
    }
  )

  it('creates no queue and still releases loading when nothing is executable', { timeout: 60_000 }, async () => {
    const { sendMessage } = await import('../messageThunk')
    const dispatch = vi.fn()
    const block = fileBlock('user-1', 'missing-doc')

    await sendMessage(
      userMessage([block.id]),
      [block],
      makeAssistant() as never,
      't-1'
    )(dispatch, () => storeState as never)
    await tick()
    await tick()
    await tick()

    expect(mocks.transformMessagesAndFetch).not.toHaveBeenCalled()
    expect(__test_hasTopicQueue('t-1')).toBe(false)
    expect(loadingReleased()).toBe(true)
  })
})
