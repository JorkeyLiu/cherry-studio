/**
 * Real-global-store loading ownership for superseded executions.
 *
 * Drives the production send + regenerate thunks against the REAL singleton
 * Redux store (`@renderer/store`, real rootReducer) and the REAL per-topic
 * queue. The stale first execution finishing must not clear
 * `messages.loadingByTopic` in the real store while the winning execution
 * is still running; only the queue-idle finish owner releases it.
 */
import { resetAssistantExecutionMirrorForTests } from '@renderer/services/assistantExecutionMirror'
import realStore from '@renderer/store'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockType, UserMessageStatus } from '@renderer/types/newMessage'
import { clearAllQueues } from '@renderer/utils/queue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks } = vi.hoisted(() => ({
  mocks: {
    ensureTopicAnchorEstablished: vi.fn(),
    appendMessage: vi.fn(),
    fetchMessagesWindow: vi.fn(),
    regenerateAssistantMessage: vi.fn(),
    transformMessagesAndFetch: vi.fn(),
    asstCounter: 0,
    echoAttemptRevision: 0
  }
}))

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
    regenerateAssistantMessage: mocks.regenerateAssistantMessage,
    updateMessage: vi.fn().mockResolvedValue(undefined),
    updateBlocks: vi.fn().mockResolvedValue(undefined),
    updateSingleBlock: vi.fn().mockResolvedValue(undefined),
    bulkAddBlocks: vi.fn().mockResolvedValue(undefined),
    updateMessageAndBlocks: vi.fn().mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
  }
}))

vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  consumeFileCleanupResult: vi.fn().mockResolvedValue(undefined),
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

vi.mock('@renderer/utils/abortController', () => ({
  addAbortController: vi.fn(),
  removeAbortController: vi.fn(),
  abortMap: new Map(),
  abortCompletion: vi.fn()
}))

vi.mock('@renderer/services/ApiService', () => ({
  transformMessagesAndFetch: mocks.transformMessagesAndFetch
}))

vi.mock('@renderer/services/messageStreaming/callbacks', () => ({
  createCallbacks: vi.fn(() => ({}))
}))

vi.mock('@renderer/services/messageStreaming/BlockManager', () => ({
  BlockManager: class MockBlockManager {
    awaitTerminal = vi.fn().mockResolvedValue(undefined)
  }
}))

vi.mock('@renderer/services/messageStreaming/executionState', () => ({
  createAssistantExecutionState: vi.fn(() => ({
    getOrderedBlocks: () => [],
    getBlock: () => undefined,
    snapshot: () => ({ blocks: [] })
  }))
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

const TOPIC = 't-real-loading'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const until = async (condition: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 300 && !condition(); attempt += 1) {
    await tick()
  }
  expect(condition()).toBe(true)
}

function echoAck(
  _topicId: string,
  message: { id: string; role?: string },
  _b: unknown,
  _i: unknown,
  _c: unknown,
  _a: unknown,
  branchId: unknown
) {
  const isAssistant = message.role === 'assistant'
  return {
    topicId: TOPIC,
    branchId: (branchId as string | null | undefined) ?? null,
    messageId: message.id,
    createdMessageIds: [message.id],
    mutableMessageIds: [message.id],
    ...(isAssistant
      ? {
          attempt: {
            messageId: message.id,
            attemptId: `attempt-init-${message.id}`,
            attemptRevision: ++mocks.echoAttemptRevision,
            attemptEpoch: 'test-epoch'
          }
        }
      : {})
  }
}

const loadingOf = (): boolean => {
  const state = realStore.getState() as unknown as {
    messages: { loadingByTopic: Record<string, boolean> }
  }
  return state.messages.loadingByTopic[TOPIC] === true
}

describe('real global store — stale execution never releases loading; queue-idle finish owner does', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.asstCounter = 0
    mocks.echoAttemptRevision = 0
    mocks.appendMessage.mockImplementation(echoAck as never)
    mocks.ensureTopicAnchorEstablished.mockResolvedValue(undefined)
    clearAllQueues()
    resetAssistantExecutionMirrorForTests()
    ;(window as any).toast = { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }
  })

  it(
    'superseded first execution finishing leaves real loading=true while the winner runs; idle finish releases it',
    { timeout: 60_000 },
    async () => {
      const { sendMessage, regenerateAssistantResponseThunk } = await import('../messageThunk')
      const gates: Array<() => void> = []
      mocks.transformMessagesAndFetch.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            gates.push(resolve)
          })
      )

      const userBlock = {
        id: 'rb-1',
        messageId: 'user-1',
        topicId: TOPIC,
        type: MessageBlockType.MAIN_TEXT,
        content: 'hi',
        status: 'success'
      } as unknown as MessageBlock
      const userMessage = {
        id: 'user-1',
        role: 'user',
        assistantId: 'asst-1',
        topicId: TOPIC,
        status: UserMessageStatus.SUCCESS,
        blocks: ['rb-1']
      } as unknown as Message
      const assistant = {
        id: 'asst-1',
        settings: { contextCount: 5 },
        topics: [{ id: TOPIC }],
        model: { id: 'm1', provider: 'p', name: 'n', group: 'g' }
      } as never

      const dispatch = realStore.dispatch as never
      const getState = realStore.getState as never

      await sendMessage(userMessage, [userBlock], assistant, TOPIC)(dispatch, getState)
      await until(() => gates.length === 1)
      expect(loadingOf()).toBe(true)

      const assistantStub = mocks.appendMessage.mock.calls
        .map((c: any[]) => c[1])
        .filter((m: any) => m?.role === 'assistant')
        .at(-1)
      expect(assistantStub).toBeDefined()
      const realState = realStore.getState() as unknown as any
      expect(realState.messages.entities[assistantStub.id]).toBeDefined()
      expect(realState.messages.mutableMessageIdsByTopic[TOPIC]).toContain(assistantStub.id)

      // Main-accepted regenerate for the SAME assistant message (rev 2 > rev 1).
      mocks.regenerateAssistantMessage.mockResolvedValue({
        affectedFileIds: [],
        remainingReferenceCounts: {},
        topicId: TOPIC,
        askId: 'user-1',
        userMessage,
        userBlocks: [userBlock],
        executionMessages: [{ message: { ...assistantStub, status: 'pending', blocks: [] }, blocks: [] }],
        removedBlockIds: [],
        createdMessageIds: [],
        mutableMessageIds: [assistantStub.id],
        attempts: [
          {
            messageId: assistantStub.id,
            attemptId: 'attempt-regen-2',
            attemptRevision: 2,
            attemptEpoch: 'test-epoch'
          }
        ]
      })
      await regenerateAssistantResponseThunk(TOPIC, assistantStub as never, assistant)(dispatch, getState)
      // Winner queued behind the still-running first execution on the real queue.
      expect(mocks.regenerateAssistantMessage).toHaveBeenCalledTimes(1)

      // First (now superseded) execution finishes: its finally/terminal must NOT
      // release loading in the real store while the winner runs.
      gates[0]()
      await until(() => gates.length === 2)
      await tick()
      await tick()
      expect(loadingOf()).toBe(true)

      // Winner finishes; the queue goes idle and the finish owner releases.
      gates[1]()
      await until(() => !loadingOf())
    }
  )
})
