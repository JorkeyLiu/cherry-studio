/**
 * resendMessageThunk / regenerateAssistantResponseThunk — Phase 5.3 blocker fixes.
 *
 * LOCK-001: resend/regenerate consumes FileCleanupResult exactly once.
 * Redux block removal uses cancelThrottledBlockUpdate + removeManyBlocks directly.
 */

import { CLOSURE_AUTHORITY_HANDLED_META_KEY } from '@renderer/store/closureOwnership'
import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus } from '@renderer/types/newMessage'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// --- Mocks ----------------------------------------------------------------

const { mocks } = vi.hoisted(() => ({
  mocks: {
    resendUserMessages: vi.fn(),
    regenerateAssistantMessage: vi.fn(),
    consumeFileCleanupResult: vi.fn(),
    removeManyBlocks: vi.fn((p: unknown) => ({ type: 'removeManyBlocks', p })),
    selectLoadedMessagesForTopic: vi.fn(),
    dispatch: vi.fn()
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
    resendUserMessages: mocks.resendUserMessages,
    regenerateAssistantMessage: mocks.regenerateAssistantMessage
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
  getTopicQueue: () => ({ add: vi.fn() }),
  waitForTopicQueue: vi.fn()
}))

vi.mock('@renderer/utils/abortController', () => ({
  addAbortController: vi.fn()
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

// --- Helpers --------------------------------------------------------------

const createMessage = (overrides: Partial<Message> = {}): Message =>
  ({
    id: 'msg-1',
    role: 'assistant',
    assistantId: 'assistant-1',
    topicId: 'topic-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: AssistantMessageStatus.SUCCESS,
    blocks: ['block-1', 'block-2'],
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

const emptyCleanup = { affectedFileIds: [], remainingReferenceCounts: {} as Record<string, number> }

interface StoreState {
  messages: {
    entities: Record<string, Message>
    messageIdsByTopic: Record<string, string[]>
    mutableMessageIdsByTopic?: Record<string, string[]>
    mutableRouteByTopic?: Record<string, string | null>
  }
  messageBlocks: { entities: Record<string, unknown> }
  assistants: { assistants: Array<{ id: string }> }
  topicBranch?: { activeBranchIdByTopic: Record<string, string> }
}

let storeState: StoreState

// BRANCH-9/12: renderer resend/regenerate prechecks run against the
// Main-authoritative window capability. Mirror the loaded projection into an
// owned main-route capability so thunks under test reach their DB contracts.
function syncMainRouteCap(topicId = 'topic-1'): void {
  const ids = [...(storeState.messages.messageIdsByTopic[topicId] ?? [])]
  storeState.messages.mutableMessageIdsByTopic = { [topicId]: ids }
  storeState.messages.mutableRouteByTopic = { [topicId]: null }
  storeState.topicBranch = { activeBranchIdByTopic: {} }
}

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
    setTopicFulfilled: vi.fn((p: unknown) => ({ type: 'setTopicFulfilled', p }))
  },
  selectLoadedMessagesForTopic: mocks.selectLoadedMessagesForTopic
}))

vi.mock('@renderer/store/messageBlock', () => ({
  removeManyBlocks: mocks.removeManyBlocks,
  updateOneBlock: vi.fn(),
  upsertManyBlocks: vi.fn(),
  upsertOneBlock: vi.fn()
}))

// --- Tests ----------------------------------------------------------------

describe('resendMessageThunk — no legacy double cleanup (LOCK-001)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storeState = {
      messages: {
        entities: {},
        messageIdsByTopic: {}
      },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] }
    }
  })

  it('consumes FileCleanupResult exactly once on resend', { timeout: 60_000 }, async () => {
    const userMsg = createUserMessage()
    const asstMsg = createMessage()

    storeState.messages.entities = {
      'user-msg-1': userMsg,
      'msg-1': asstMsg
    }
    storeState.messages.messageIdsByTopic = {
      'topic-1': ['user-msg-1', 'msg-1']
    }
    syncMainRouteCap()
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, asstMsg])
    mocks.resendUserMessages.mockResolvedValue({
      ...emptyCleanup,
      topicId: 'topic-1',
      askId: 'user-msg-1',
      userMessage: userMsg,
      userBlocks: [],
      executionMessages: [{ message: asstMsg, blocks: [] }],
      removedBlockIds: [],
      createdMessageIds: [],
      attempts: [{ messageId: 'msg-1', attemptId: 'att-1', attemptRevision: 2, attemptEpoch: 'test-epoch' }]
    })

    const { resendMessageThunk } = await import('../messageThunk')
    const dispatch = vi.fn()

    await resendMessageThunk('topic-1', userMsg, {
      id: 'assistant-1',
      model: { id: 'm1', provider: 'p', name: 'n', group: 'g' }
    } as any)(dispatch, () => storeState as any)

    // consumeFileCleanupResult called exactly once
    expect(mocks.consumeFileCleanupResult).toHaveBeenCalledTimes(1)
    expect(mocks.consumeFileCleanupResult.mock.calls[0][0]).toMatchObject(emptyCleanup)
  })

  it('Redux removeManyBlocks is dispatched for old blocks', { timeout: 60_000 }, async () => {
    const userMsg = createUserMessage()
    const asstMsg = createMessage({ blocks: ['old-block-1', 'old-block-2'] })

    storeState.messages.entities = {
      'user-msg-1': userMsg,
      'msg-1': asstMsg
    }
    storeState.messages.messageIdsByTopic = {
      'topic-1': ['user-msg-1', 'msg-1']
    }
    syncMainRouteCap()
    storeState.messageBlocks.entities = {
      'old-block-1': { id: 'old-block-1' },
      'old-block-2': { id: 'old-block-2' }
    }
    mocks.selectLoadedMessagesForTopic.mockReturnValue([asstMsg])
    mocks.resendUserMessages.mockResolvedValue({
      ...emptyCleanup,
      topicId: 'topic-1',
      askId: 'user-msg-1',
      userMessage: userMsg,
      userBlocks: [],
      executionMessages: [{ message: asstMsg, blocks: [] }],
      removedBlockIds: ['old-block-1', 'old-block-2'],
      createdMessageIds: [],
      attempts: [{ messageId: 'msg-1', attemptId: 'att-1', attemptRevision: 3, attemptEpoch: 'test-epoch' }]
    })

    const { resendMessageThunk } = await import('../messageThunk')
    const dispatch = vi.fn()

    await resendMessageThunk('topic-1', userMsg, {
      id: 'assistant-1',
      model: { id: 'm1', provider: 'p', name: 'n', group: 'g' }
    } as any)(dispatch, () => storeState as any)

    // removeManyBlocks should be called for old blocks
    expect(mocks.removeManyBlocks).toHaveBeenCalledWith(['old-block-1', 'old-block-2'])

    // Same-ack projection: the resend ack's envelope effects were already
    // consumed, so the loaded-row and block-removal commits carry the handled
    // marker and infer no second closure invalidation.
    const actions = dispatch.mock.calls.map(([action]) => action)
    expect(actions.find((action) => action?.type === 'updateMessage')?.meta?.[CLOSURE_AUTHORITY_HANDLED_META_KEY]).toBe(
      true
    )
    expect(
      actions.find((action) => action?.type === 'removeManyBlocks')?.meta?.[CLOSURE_AUTHORITY_HANDLED_META_KEY]
    ).toBe(true)
    const unmarkedProjections = actions.filter(
      (action) =>
        ['updateMessage', 'removeManyBlocks'].includes(action?.type) &&
        action?.meta?.[CLOSURE_AUTHORITY_HANDLED_META_KEY] !== true
    )
    expect(unmarkedProjections).toEqual([])
  })
})

describe('regenerateAssistantResponseThunk — no legacy double cleanup (LOCK-001)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storeState = {
      messages: {
        entities: {},
        messageIdsByTopic: {}
      },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] }
    }
  })

  it('consumes FileCleanupResult exactly once on regenerate', { timeout: 60_000 }, async () => {
    const userMsg = createUserMessage()
    const asstMsg = createMessage({ id: 'asst-1', blocks: ['block-1', 'block-2'] })

    storeState.messages.entities = {
      'asst-1': asstMsg,
      'user-msg-1': userMsg
    }
    storeState.messages.messageIdsByTopic = {
      'topic-1': ['user-msg-1', 'asst-1']
    }
    syncMainRouteCap()
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, asstMsg])
    mocks.regenerateAssistantMessage.mockResolvedValue({
      ...emptyCleanup,
      topicId: 'topic-1',
      askId: 'user-msg-1',
      userMessage: userMsg,
      userBlocks: [],
      executionMessages: [{ message: asstMsg, blocks: [] }],
      removedBlockIds: [],
      createdMessageIds: [],
      attempts: [{ messageId: 'asst-1', attemptId: 'att-1', attemptRevision: 4, attemptEpoch: 'test-epoch' }]
    })

    const { regenerateAssistantResponseThunk } = await import('../messageThunk')
    const dispatch = vi.fn()

    await regenerateAssistantResponseThunk('topic-1', asstMsg, {
      id: 'assistant-1',
      model: { id: 'm1', provider: 'p', name: 'n', group: 'g' }
    } as any)(dispatch, () => storeState as any)

    // consumeFileCleanupResult called exactly once
    expect(mocks.consumeFileCleanupResult).toHaveBeenCalledTimes(1)
    expect(mocks.consumeFileCleanupResult.mock.calls[0][0]).toMatchObject(emptyCleanup)
  })

  it('regenerate same-ack projections carry the authority-handled marker', { timeout: 60_000 }, async () => {
    const userMsg = createUserMessage()
    const asstMsg = createMessage({ id: 'asst-1', blocks: ['block-1', 'block-2'] })

    storeState.messages.entities = {
      'asst-1': asstMsg,
      'user-msg-1': userMsg
    }
    storeState.messages.messageIdsByTopic = { 'topic-1': ['user-msg-1', 'asst-1'] }
    syncMainRouteCap()
    storeState.messageBlocks.entities = { 'old-block-1': { id: 'old-block-1' } }
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, asstMsg])
    mocks.regenerateAssistantMessage.mockResolvedValue({
      ...emptyCleanup,
      topicId: 'topic-1',
      askId: 'user-msg-1',
      userMessage: userMsg,
      userBlocks: [],
      executionMessages: [{ message: asstMsg, blocks: [] }],
      removedBlockIds: ['old-block-1'],
      createdMessageIds: [],
      attempts: [{ messageId: 'asst-1', attemptId: 'att-1', attemptRevision: 5, attemptEpoch: 'test-epoch' }]
    })

    const { regenerateAssistantResponseThunk } = await import('../messageThunk')
    const dispatch = vi.fn()

    await regenerateAssistantResponseThunk('topic-1', asstMsg, {
      id: 'assistant-1',
      model: { id: 'm1', provider: 'p', name: 'n', group: 'g' }
    } as any)(dispatch, () => storeState as any)

    // The regenerate ack's envelope effects were already consumed, so both
    // same-ack projection commits carry the marker and add no second closure bump.
    expect(mocks.removeManyBlocks).toHaveBeenCalledWith(['old-block-1'])
    const actions = dispatch.mock.calls.map(([action]) => action)
    expect(actions.find((action) => action?.type === 'updateMessage')?.meta?.[CLOSURE_AUTHORITY_HANDLED_META_KEY]).toBe(
      true
    )
    expect(
      actions.find((action) => action?.type === 'removeManyBlocks')?.meta?.[CLOSURE_AUTHORITY_HANDLED_META_KEY]
    ).toBe(true)
  })
})

// --- LOCK-005: resendUserMessageWithEditThunk failure propagation ---

describe('resendUserMessageWithEditThunk — failure propagation (LOCK-005)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storeState = {
      messages: {
        entities: {},
        messageIdsByTopic: {}
      },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] }
    }
  })

  it('rethrows resendMessageThunk failure so caller (MessageEditor) can retry', { timeout: 60_000 }, async () => {
    const userMsg = createUserMessage()
    const asstMsg = createMessage()

    storeState.messages.entities = {
      'user-msg-1': userMsg,
      'msg-1': asstMsg
    }
    storeState.messages.messageIdsByTopic = {
      'topic-1': ['user-msg-1', 'msg-1']
    }
    syncMainRouteCap()
    mocks.selectLoadedMessagesForTopic.mockReturnValue([userMsg, asstMsg])
    mocks.resendUserMessages.mockRejectedValue(new Error('DB write failed'))

    const { resendUserMessageWithEditThunk } = await import('../messageThunk')
    // LOCK-005: dispatch mock must execute thunks to propagate rejection
    const dispatch = vi.fn((action: any) => {
      if (typeof action === 'function') {
        return action(dispatch, () => storeState as any)
      }
      return action
    })

    // LOCK-005: Error must propagate — caller catches and keeps editor open
    await expect(
      resendUserMessageWithEditThunk('topic-1', userMsg, {
        id: 'assistant-1',
        model: { id: 'm1', provider: 'p', name: 'n', group: 'g' }
      } as any)(dispatch)
    ).rejects.toThrow('DB write failed')
  })
})
