/**
 * Anchor establishment + compatibility-repair hooks in the message thunks.
 *
 * First establishment (docs/adr/context-window.md §6): ordinary `sendMessage`
 * establishes the topic anchor AFTER the user message is persisted and added to
 * Redux and BEFORE the assistant response is queued, so the first request
 * resolves the same position — but only for a route that has no anchor yet. An
 * already anchored route is skipped at this callsite (no authority round trip
 * per send); the service itself keeps its original behavior for activation and
 * explicit repair.
 *
 * Compatibility repair (docs/adr/context-window.md §10): `loadTopicMessagesThunk`
 * initializes a missing/unresolvable anchor exactly once AFTER the joint
 * publication that made the topic resident — on BOTH the fetch path (after
 * `publishResidentComplete`) and the cached path (a complete resident entry,
 * e.g. a fresh branch pre-populated by `cloneMessagesToNewTopicThunk`, runs
 * repair BEFORE the cached early return). An index without a complete resident
 * entry is NOT a cache hit: it falls through to the fetch path. No render
 * effects exist.
 *
 * The actual persisted-result semantics (valid anchor → no write, empty topic
 * → no write) are proven against the REAL `ensureTopicAnchorEstablished` in
 * `messageThunk.cachedAnchorRepair.test.ts`; this file proves the call
 * sequence with the hook mocked.
 */
import type * as AnchorServiceModule from '@renderer/services/anchorService'
import { JOINT_PUBLISH_COMPLETE } from '@renderer/store/residentRegistry'
import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus, UserMessageStatus } from '@renderer/types/newMessage'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type ChatReadFixture, createChatReadFixture } from './helpers/chatReadStoreFixture'

// --- Mocks ----------------------------------------------------------------

const { mocks } = vi.hoisted(() => {
  let assistantStubCounter = 0
  return {
    mocks: {
      ensureTopicAnchorEstablished: vi.fn(),
      appendMessage: vi.fn(),
      insertMessagesAfterAnchor: vi.fn(),
      addMessage: vi.fn((p: unknown) => ({ type: 'newMessages/addMessage', payload: p })),
      upsertManyBlocks: vi.fn(),
      updateTopicUpdatedAt: vi.fn((p: unknown) => ({ type: 'updateTopicUpdatedAt', payload: p })),
      messagesReceived: vi.fn((p: unknown) => ({ type: 'newMessages/messagesReceived', payload: p })),
      createAssistantMessage: vi.fn((assistantId: string, topicId: string) => ({
        // Unique per stub (production ids are unique): multi-model siblings are
        // distinct message rows and must never mirror-collide.
        id: `asst-${topicId}-${++assistantStubCounter}`,
        assistantId,
        topicId,
        role: 'assistant',
        askId: 'user-1',
        status: AssistantMessageStatus.PENDING,
        blocks: []
      })),
      setTopicLoading: vi.fn((p: unknown) => ({ type: 'newMessages/setTopicLoading', payload: p })),
      setCurrentTopicId: vi.fn((p: unknown) => ({ type: 'newMessages/setCurrentTopicId', payload: p })),
      applyAppendAck: vi.fn((p: unknown) => ({ type: 'newMessages/applyAppendAcknowledgment', payload: p })),
      loadTopicSegmentsThunk: vi.fn(),
      queueAdd: vi.fn(),
      transformMessagesAndFetch: vi.fn(),
      applyInserted: vi.fn((p: unknown) => ({ type: 'newMessages/applyInsertedMessagesAfterAnchor', payload: p }))
    }
  }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

// Only the establishment hook is stubbed. The route-key helper stays REAL (the
// send callsite reads it), so the key derivation is never duplicated in tests.
vi.mock('@renderer/services/anchorService', async () => {
  const actual = await vi.importActual<typeof AnchorServiceModule>('@renderer/services/anchorService')
  return {
    anchorKeyForRoute: actual.anchorKeyForRoute,
    ensureTopicAnchorEstablished: mocks.ensureTopicAnchorEstablished,
    buildGroupList: vi.fn(() => []),
    transferAnchorsAfterDeletion: vi.fn()
  }
})

vi.mock('@renderer/services/db', () => ({
  dbService: {
    appendMessage: mocks.appendMessage,
    insertMessagesAfterAnchor: mocks.insertMessagesAfterAnchor,
    fetchMessages: vi.fn(),
    fetchMessagesWindow: vi.fn(async (req: any) => ({
      messages: [],
      blocks: [],
      window: {
        kind: req.kind,
        completeness: 'window',
        topicId: req.topicId,
        anchorMessageId: req.anchorMessageId ?? null,
        requested: req.kind === 'latest' ? { limit: req.limit } : { before: req.before, after: req.after },
        firstMessageId: null,
        lastMessageId: null,
        returnedCount: 0,
        hasMoreBefore: false,
        hasMoreAfter: false
      },
      // Bundled-structure mirror of Main: the bootstrap always requests the
      // structure, and an empty catalog is a valid known-empty signal.
      ...(req.includeStructure === true
        ? {
            structure: {
              catalog: [],
              route: { topicId: req.topicId, branchId: req.branchId ?? null, qualifications: [] }
            }
          }
        : {})
    })),
    deleteMessagesWithSegments: vi.fn(),
    resetMessagesForResend: vi.fn(),
    updateMessageAndBlocks: vi.fn(),
    selectAnswerMessage: vi.fn().mockResolvedValue(undefined),
    updateMessage: vi.fn(),
    listBlocksByFile: vi.fn(),
    deleteBlocks: vi.fn()
  }
}))

vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  consumeFileCleanupResult: vi.fn(),
  restoreOrdinaryTopic: vi.fn(),
  softDeleteOrdinaryTopic: vi.fn()
}))

vi.mock('@renderer/utils/messageUtils/create', () => ({
  createAssistantMessage: mocks.createAssistantMessage,
  createTranslationBlock: vi.fn(),
  resetAssistantMessage: vi.fn()
}))

vi.mock('@renderer/store/messageBlock', async () => {
  const actual = await vi.importActual<any>('@renderer/store/messageBlock')
  return {
    // Real slice reducer: the read-path fixture publishes through it.
    default: actual.default,
    upsertManyBlocks: mocks.upsertManyBlocks,
    removeManyBlocks: vi.fn(),
    updateOneBlock: vi.fn(),
    upsertOneBlock: vi.fn()
  }
})

vi.mock('@renderer/store/assistants', () => ({
  updateTopicUpdatedAt: mocks.updateTopicUpdatedAt
}))

vi.mock('@renderer/store/thunk/topicSegmentThunk', () => ({
  loadTopicSegmentsThunk: mocks.loadTopicSegmentsThunk
}))

vi.mock('@renderer/utils/queue', () => ({
  hasTopicPendingRequests: () => false,
  getTopicQueue: () => ({ add: mocks.queueAdd }),
  waitForTopicQueue: vi.fn()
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

// Legacy send-path tests below drive their own minimal state object; the
// read-path (loadTopicMessagesThunk) cases use the real-reducer fixture instead.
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
    mutableMessageIdsByTopic?: Record<string, string[]>
    mutableRouteByTopic?: Record<string, string | null>
    loadingByTopic: Record<string, boolean>
    fulfilledByTopic: Record<string, boolean>
    currentTopicId: string | null
  }
  topicBranch?: {
    branchesByTopic: Record<string, unknown[]>
    activeBranchIdByTopic: Record<string, string>
    routeGenerationByTopic: Record<string, number>
  }
}

let storeState: StoreState
let fixture: ChatReadFixture

vi.mock('@renderer/store', () => ({
  default: {
    dispatch: vi.fn(),
    getState: () => storeState
  },
  useAppDispatch: () => vi.fn()
}))

vi.mock('@renderer/store/newMessage', async () => {
  const actual = await vi.importActual<any>('@renderer/store/newMessage')
  return {
    ...actual,
    newMessagesActions: {
      ...actual.newMessagesActions,
      addMessage: mocks.addMessage,
      messagesReceived: mocks.messagesReceived,
      setTopicLoading: mocks.setTopicLoading,
      setTopicFulfilled: vi.fn((p: unknown) => ({ type: 'newMessages/setTopicFulfilled', payload: p })),
      setCurrentTopicId: mocks.setCurrentTopicId,
      insertMessageAtIndex: vi.fn((p: unknown) => ({ type: 'newMessages/insertMessageAtIndex', payload: p })),
      applyInsertedMessagesAfterAnchor: mocks.applyInserted,
      applyAppendAcknowledgment: mocks.applyAppendAck
    },
    selectLoadedMessagesForTopic: () => []
  }
})

// --- Helpers --------------------------------------------------------------

const createUserMessage = (): Message =>
  ({
    id: 'user-1',
    role: 'user',
    assistantId: 'asst-1',
    topicId: 'topic-1',
    status: UserMessageStatus.SUCCESS,
    blocks: ['block-1'],
    mentions: undefined
  }) as unknown as Message

const makeAssistant = () => ({ id: 'asst-1', settings: { contextCount: 5 } })

// Simulates the deep freeze Immer autoFreeze applies to Redux state: the
// request path must never receive (or mutate) one of these objects.
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

// --- Tests ----------------------------------------------------------------

let echoAttemptRevision = 0

describe('messageThunk anchor hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Ordinary-send appends resolve a Main-issued creation acknowledgment
    // echoing the request route + identity (the thunk publishes row +
    // capability atomically from it; failures publish nothing).
    mocks.appendMessage.mockImplementation(
      async (
        topicId: string,
        message: { id: string },
        _blocks: unknown,
        _index: unknown,
        _sendContext: unknown,
        _attempt: unknown,
        branchId: unknown
      ) => ({
        topicId,
        branchId: (branchId as string | null | undefined) ?? null,
        messageId: message.id,
        createdMessageIds: [message.id],
        mutableMessageIds: [message.id],
        ...((message as { role?: string }).role === 'assistant'
          ? {
              attempt: {
                messageId: message.id,
                attemptId: `attempt-init-${message.id}`,
                attemptRevision: ++echoAttemptRevision,
                attemptEpoch: 'test-epoch'
              }
            }
          : {})
      })
    )
    mocks.insertMessagesAfterAnchor.mockImplementation(
      async (_topicId: string, _anchorId: string, entries: Array<{ message: { id: string } }>) => {
        const newId = entries[0].message.id
        return {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 'topic-1',
          branchId: null,
          afterMessageId: 'asst-msg-1',
          insertedMessages: [{ id: newId, topicId: 'topic-1', role: 'assistant', blocks: [] }],
          insertedBlocks: [],
          insertedMessageIds: [newId],
          patchedMessageIds: [],
          beforeMessageId: 'asst-msg-1',
          nextMessageId: null,
          mutableMessageIds: [newId],
          attempts: [
            {
              messageId: newId,
              attemptId: `attempt-append-${newId}`,
              attemptRevision: ++echoAttemptRevision,
              attemptEpoch: 'test-epoch'
            }
          ]
        }
      }
    )
    storeState = {
      assistants: { assistants: [{ id: 'asst-1', settings: { contextCount: 5 }, topics: [{ id: 'topic-1' }] }] },
      messages: {
        entities: {},
        messageIdsByTopic: { 'topic-1': [] },
        loadingByTopic: {},
        fulfilledByTopic: {},
        currentTopicId: null
      }
    }
    // Read-path cases drive the real reducers (messages/messageBlocks/
    // topicSegments/residentRegistry) instead of a hand-rolled index, so a
    // cache hit is a genuine complete resident entry.
    fixture = createChatReadFixture([{ id: 'asst-1', settings: { contextCount: 5 }, topics: [{ id: 'topic-1' }] }])
  })

  describe('sendMessage first establishment', () => {
    it(
      'persists the topic anchor AFTER the user message reaches Redux and BEFORE queueing the response',
      { timeout: 60_000 },
      async () => {
        const { sendMessage } = await import('../messageThunk')
        const dispatch = vi.fn()
        const getState = () => storeState as never

        await sendMessage(createUserMessage(), [], makeAssistant() as never, 'topic-1')(dispatch, getState)

        // User message persisted first (SQLite append), then the atomic
        // ack publication (row + capability), then anchor establishment.
        expect(mocks.appendMessage).toHaveBeenCalled()
        expect(mocks.applyAppendAck).toHaveBeenCalledWith({
          topicId: 'topic-1',
          route: null,
          message: expect.anything(),
          createdMessageIds: ['user-1'],
          mutableMessageIds: ['user-1']
        })

        const ackCall = mocks.applyAppendAck.mock.invocationCallOrder[0]
        const establishCall = mocks.ensureTopicAnchorEstablished.mock.invocationCallOrder[0]
        expect(establishCall).toBeGreaterThan(ackCall)

        expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledWith(
          expect.any(Function),
          expect.any(Function),
          'asst-1',
          'topic-1',
          null
        )

        // Response is queued (not started) after establishment.
        expect(mocks.queueAdd).toHaveBeenCalledTimes(1)

        // Ordering contract (docs/adr/context-window.md §6): the assistant stub
        // is appended only AFTER the anchor work, so the first request resolves
        // the just-established anchor even though its assistant snapshot
        // predates this dispatch.
        const assistantAppendCall = mocks.appendMessage.mock.invocationCallOrder[1]
        const queueCall = mocks.queueAdd.mock.invocationCallOrder[0]
        expect(establishCall).toBeLessThan(assistantAppendCall)
        expect(establishCall).toBeLessThan(queueCall)
      }
    )

    it('never queues the response while first establishment is still pending', { timeout: 60_000 }, async () => {
      let releaseEstablishment!: () => void
      mocks.ensureTopicAnchorEstablished.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseEstablishment = resolve
          })
      )
      const { sendMessage } = await import('../messageThunk')
      const dispatch = vi.fn()
      const getState = () => storeState as never

      const send = sendMessage(createUserMessage(), [], makeAssistant() as never, 'topic-1')(dispatch, getState)
      // Give the send every chance to run ahead while establishment is held.
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledTimes(1)
      expect(mocks.queueAdd).not.toHaveBeenCalled()

      releaseEstablishment()
      await send
      expect(mocks.queueAdd).toHaveBeenCalledTimes(1)
    })

    it('passes the active branch route to anchor establishment', { timeout: 60_000 }, async () => {
      ;(storeState as StoreState & { topicBranch?: unknown }).topicBranch = {
        branchesByTopic: {},
        activeBranchIdByTopic: { 'topic-1': 'branch-7' },
        routeGenerationByTopic: {}
      }

      const { sendMessage } = await import('../messageThunk')
      const dispatch = vi.fn()
      const getState = () => storeState as never

      await sendMessage(createUserMessage(), [], makeAssistant() as never, 'topic-1')(dispatch, getState)

      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        'asst-1',
        'topic-1',
        'branch-7'
      )
    })

    it('never re-establishes an already anchored route on an ordinary send (no authority call)', async () => {
      // The store already owns an established anchor for this route (e.g. an
      // earlier send in this session); the captured send snapshot predates it.
      storeState.assistants.assistants = [
        {
          id: 'asst-1',
          settings: { contextCount: 5, contextWindowAnchor: { 'topic-1': { kind: 'active', groupKey: 'u1' } } },
          topics: [{ id: 'topic-1' }]
        }
      ]
      const { sendMessage } = await import('../messageThunk')
      const dispatch = vi.fn()
      const getState = () => storeState as never

      await sendMessage(createUserMessage(), [], makeAssistant() as never, 'topic-1')(dispatch, getState)

      // No establishment query at all — the anchor is a one-time command and the
      // guard reads the LATEST store settings, not the captured snapshot.
      expect(mocks.ensureTopicAnchorEstablished).not.toHaveBeenCalled()
      // The send itself is completely unaffected.
      expect(mocks.appendMessage).toHaveBeenCalledTimes(2)
      expect(mocks.applyAppendAck).toHaveBeenCalledTimes(2)
      expect(mocks.queueAdd).toHaveBeenCalledTimes(1)
    })

    it('a stored-but-not-established entry still goes through the service (repair stays reachable)', async () => {
      // Only an active non-empty group key counts as established. Anything else
      // is left to `ensureTopicAnchorEstablished`, whose resolver keeps repairing
      // an unusable anchor (docs/adr/context-window.md §10).
      storeState.assistants.assistants = [
        {
          id: 'asst-1',
          settings: { contextCount: 5, contextWindowAnchor: { 'topic-1': { kind: 'inactive', groupKey: 'u1' } } },
          topics: [{ id: 'topic-1' }]
        }
      ]
      const { sendMessage } = await import('../messageThunk')
      const dispatch = vi.fn()
      const getState = () => storeState as never

      await sendMessage(createUserMessage(), [], makeAssistant() as never, 'topic-1')(dispatch, getState)

      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledTimes(1)
      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        'asst-1',
        'topic-1',
        null
      )
    })

    it('anchors are per route: a main-route anchor does not satisfy the active branch route', async () => {
      storeState.assistants.assistants = [
        {
          id: 'asst-1',
          settings: { contextCount: 5, contextWindowAnchor: { 'topic-1': { kind: 'active', groupKey: 'u1' } } },
          topics: [{ id: 'topic-1' }]
        }
      ]
      ;(storeState as StoreState & { topicBranch?: unknown }).topicBranch = {
        branchesByTopic: {},
        activeBranchIdByTopic: { 'topic-1': 'branch-7' },
        routeGenerationByTopic: {}
      }
      const { sendMessage } = await import('../messageThunk')
      const dispatch = vi.fn()
      const getState = () => storeState as never

      await sendMessage(createUserMessage(), [], makeAssistant() as never, 'topic-1')(dispatch, getState)

      // The branch route key has no anchor yet → establishment still runs for it.
      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledTimes(1)
      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        'asst-1',
        'topic-1',
        'branch-7'
      )
    })
  })

  describe('first-send frozen assistant snapshot (writable, fresh anchor, caller model override)', () => {
    it(
      'hands request preparation a writable snapshot carrying the fresh anchor and the caller model override — never the frozen Redux assistant',
      { timeout: 60_000 },
      async () => {
        // Capture the queued response task (mirrors the production queue) so
        // fetchAndProcessAssistantResponseImpl runs against the frozen state.
        let queuedTask: (() => Promise<void>) | undefined
        mocks.queueAdd.mockImplementation(async (task: () => Promise<void>) => {
          queuedTask = task
        })

        // Post-establishment Redux assistant: deeply frozen (Immer autoFreeze),
        // carrying the just-persisted anchor for topic-1, and configured with
        // the STORE model — which differs from the caller's model override so
        // a wholesale-fresh spread regression is caught.
        const freshAssistant = deepFreeze({
          id: 'asst-1',
          name: 'asst-1',
          prompt: 'base prompt',
          type: 'assistant',
          topics: [{ id: 'topic-1' }],
          model: { id: 'store-model', name: 'Store Model' },
          settings: {
            contextCount: 5,
            contextWindowAnchor: { 'topic-1': { kind: 'active', groupKey: 'u1' } }
          }
        })
        storeState = {
          assistants: { assistants: [freshAssistant] },
          messages: {
            entities: {},
            messageIdsByTopic: { 'topic-1': [] },
            loadingByTopic: {},
            fulfilledByTopic: {},
            currentTopicId: null
          }
        }

        // The captured (pre-establishment) assistant snapshot the thunk
        // receives. It is a REAL topic-carrying assistant (Audit F2: the
        // previous fixture lacked `topics` and could fail before the intended
        // assertions) and carries a caller-specific model override — the
        // multi-model mention / append-model / grouped resend shape.
        const staleAssistant = {
          id: 'asst-1',
          name: 'asst-1',
          prompt: 'base prompt',
          type: 'assistant',
          topics: [{ id: 'topic-1' }],
          model: { id: 'caller-model', name: 'Caller Model' },
          settings: { contextCount: 5 }
        }

        const { sendMessage } = await import('../messageThunk')
        const dispatch = vi.fn()
        const getState = () => storeState as never

        await sendMessage(createUserMessage(), [], staleAssistant as never, 'topic-1')(dispatch, getState)
        await queuedTask?.()

        // Request preparation was reached with a single queued response.
        expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(1)
        const requestAssistant = mocks.transformMessagesAndFetch.mock.calls[0][0].assistant as Record<string, unknown>

        // The assistant handed to request preparation is a writable
        // snapshot — NOT the frozen Redux object.
        expect(Object.isFrozen(requestAssistant)).toBe(false)

        // The fresh store settings won, so the snapshot carries the
        // just-persisted anchor (not the stale captured assistant's absence).
        const settings = requestAssistant.settings as { contextWindowAnchor?: Record<string, unknown> }
        expect(settings.contextWindowAnchor?.['topic-1']).toEqual({ kind: 'active', groupKey: 'u1' })

        // The caller-specific model override survives the narrow merge
        // even though the store model differs (regression: a wholesale
        // `...freshAssistant` spread would clobber it with 'store-model').
        expect(requestAssistant.model).toEqual({ id: 'caller-model', name: 'Caller Model' })

        // The Redux-owned object is untouched and still frozen.
        expect(Object.isFrozen(freshAssistant)).toBe(true)
        expect((freshAssistant as { prompt: string }).prompt).toBe('base prompt')

        // Request preparation's prompt mutation (ApiService line ~197) now
        // succeeds on the snapshot and never reaches the frozen Redux object.
        ;(requestAssistant as { prompt: string }).prompt = 'replaced prompt'
        expect(requestAssistant.prompt).toBe('replaced prompt')
        expect((freshAssistant as { prompt: string }).prompt).toBe('base prompt')
      }
    )

    it(
      'preserves the append-model override through appendAssistantResponseThunk while the request resolves the fresh anchor',
      { timeout: 60_000 },
      async () => {
        // Capture the queued response task (mirrors the production queue) so
        // fetchAndProcessAssistantResponseImpl runs against the frozen state.
        let queuedTask: (() => Promise<void>) | undefined
        mocks.queueAdd.mockImplementation(async (task: () => Promise<void>) => {
          queuedTask = task
        })

        // Post-establishment Redux assistant: deeply frozen with the
        // just-persisted anchor and the STORE model.
        const freshAssistant = deepFreeze({
          id: 'asst-1',
          name: 'asst-1',
          prompt: 'base prompt',
          type: 'assistant',
          topics: [{ id: 'topic-1' }],
          model: { id: 'store-model', name: 'Store Model' },
          settings: {
            contextCount: 5,
            contextWindowAnchor: { 'topic-1': { kind: 'active', groupKey: 'u1' } }
          }
        })
        storeState = {
          assistants: { assistants: [freshAssistant] },
          messages: {
            entities: {
              'user-1': createUserMessage(),
              'asst-msg-1': {
                id: 'asst-msg-1',
                role: 'assistant',
                assistantId: 'asst-1',
                topicId: 'topic-1',
                createdAt: '2026-01-01T00:00:00.000Z',
                askId: 'user-1',
                status: AssistantMessageStatus.SUCCESS,
                blocks: []
              }
            },
            messageIdsByTopic: { 'topic-1': ['user-1', 'asst-msg-1'] },
            // BRANCH-12 join-group precheck: the anchor group members are owned
            // through the main route so the append path reaches stub
            // persistence + queueing.
            mutableMessageIdsByTopic: { 'topic-1': ['user-1', 'asst-msg-1'] },
            mutableRouteByTopic: { 'topic-1': null },
            loadingByTopic: {},
            fulfilledByTopic: {},
            currentTopicId: null
          }
        }

        const staleAssistant = {
          id: 'asst-1',
          name: 'asst-1',
          prompt: 'base prompt',
          type: 'assistant',
          topics: [{ id: 'topic-1' }],
          model: { id: 'store-model', name: 'Store Model' },
          settings: { contextCount: 5 }
        }

        const { appendAssistantResponseThunk } = await import('../messageThunk')
        const dispatch = vi.fn()
        const getState = () => storeState as never

        await appendAssistantResponseThunk(
          'topic-1',
          'asst-msg-1',
          { id: 'append-model', provider: 'test-provider', name: 'Append Model', group: 'test-group' },
          staleAssistant as never
        )(dispatch, getState)
        await queuedTask?.()

        expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(1)
        const requestAssistant = mocks.transformMessagesAndFetch.mock.calls[0][0].assistant as Record<string, unknown>

        // The append-model override reaches request preparation.
        expect(requestAssistant.model).toMatchObject({ id: 'append-model', name: 'Append Model' })

        // The fresh anchor is observed by the appended request.
        const settings = requestAssistant.settings as { contextWindowAnchor?: Record<string, unknown> }
        expect(settings.contextWindowAnchor?.['topic-1']).toEqual({ kind: 'active', groupKey: 'u1' })

        // The Redux-owned object is untouched and still frozen.
        expect(Object.isFrozen(freshAssistant)).toBe(true)
      }
    )

    it(
      'appendAssistantResponseThunk away-and-back publishes nothing (generation guard)',
      { timeout: 60_000 },
      async () => {
        mocks.insertMessagesAfterAnchor.mockImplementation(async () => {
          const tb = (storeState as unknown as { topicBranch?: Record<string, unknown> }).topicBranch as
            | { activeBranchIdByTopic?: Record<string, string | null>; routeGenerationByTopic?: Record<string, number> }
            | undefined
          if (tb) {
            tb.activeBranchIdByTopic = { ...tb.activeBranchIdByTopic, 'topic-1': 'b1' }
            tb.routeGenerationByTopic = { ...tb.routeGenerationByTopic, 'topic-1': 1 }
            tb.activeBranchIdByTopic = { ...tb.activeBranchIdByTopic, 'topic-1': null }
            tb.routeGenerationByTopic = { ...tb.routeGenerationByTopic, 'topic-1': 2 }
          }
          return {
            affectedFileIds: [],
            remainingReferenceCounts: {},
            topicId: 'topic-1',
            branchId: null,
            afterMessageId: 'asst-msg-1',
            insertedMessages: [{ id: 'asst-new', topicId: 'topic-1', role: 'assistant', blocks: [] }],
            insertedBlocks: [{ id: 'b-new', messageId: 'asst-new', type: 'main_text', content: 'hi' }],
            insertedMessageIds: ['asst-new'],
            patchedMessageIds: [],
            beforeMessageId: 'asst-msg-1',
            nextMessageId: null,
            mutableMessageIds: ['asst-new']
          }
        })
        storeState = {
          assistants: { assistants: [{ id: 'asst-1', settings: { contextCount: 5 }, topics: [{ id: 'topic-1' }] }] },
          messages: {
            entities: {
              'user-1': createUserMessage(),
              'asst-msg-1': {
                id: 'asst-msg-1',
                role: 'assistant',
                assistantId: 'asst-1',
                topicId: 'topic-1',
                createdAt: '2026-01-01T00:00:00.000Z',
                askId: 'user-1',
                status: AssistantMessageStatus.SUCCESS,
                blocks: []
              }
            },
            messageIdsByTopic: { 'topic-1': ['user-1', 'asst-msg-1'] },
            mutableMessageIdsByTopic: { 'topic-1': ['user-1', 'asst-msg-1'] },
            mutableRouteByTopic: { 'topic-1': null },
            loadingByTopic: {},
            fulfilledByTopic: {},
            currentTopicId: null
          },
          topicBranch: {
            branchesByTopic: {},
            activeBranchIdByTopic: {},
            routeGenerationByTopic: {}
          }
        } as unknown as typeof storeState
        const { appendAssistantResponseThunk } = await import('../messageThunk')
        const dispatch = vi.fn()
        await appendAssistantResponseThunk(
          'topic-1',
          'asst-msg-1',
          { id: 'append-model', provider: 'test-provider', name: 'Append Model', group: 'test-group' },
          { id: 'asst-1', settings: { contextCount: 5 } } as never
        )(dispatch, () => storeState as never)
        expect(mocks.applyInserted).not.toHaveBeenCalled()
        expect(mocks.upsertManyBlocks).not.toHaveBeenCalled()
      }
    )

    it(
      'preserves each mention model override through the multi-model send path while every request resolves the fresh anchor',
      { timeout: 60_000 },
      async () => {
        // Capture all queued response tasks (one per mentioned model).
        const queuedTasks: Array<() => Promise<void>> = []
        mocks.queueAdd.mockImplementation(async (task: () => Promise<void>) => {
          queuedTasks.push(task)
        })

        const freshAssistant = deepFreeze({
          id: 'asst-1',
          name: 'asst-1',
          prompt: 'base prompt',
          type: 'assistant',
          topics: [{ id: 'topic-1' }],
          model: { id: 'store-model', name: 'Store Model' },
          settings: {
            contextCount: 5,
            contextWindowAnchor: { 'topic-1': { kind: 'active', groupKey: 'u1' } }
          }
        })
        storeState = {
          assistants: { assistants: [freshAssistant] },
          messages: {
            entities: {},
            messageIdsByTopic: { 'topic-1': [] },
            loadingByTopic: {},
            fulfilledByTopic: {},
            currentTopicId: null
          }
        }

        const staleAssistant = {
          id: 'asst-1',
          name: 'asst-1',
          prompt: 'base prompt',
          type: 'assistant',
          topics: [{ id: 'topic-1' }],
          model: { id: 'caller-model', name: 'Caller Model' },
          settings: { contextCount: 5 }
        }

        const mentionA = { id: 'mention-a', provider: 'test-provider', name: 'Mention A', group: 'test-group' }
        const mentionB = { id: 'mention-b', provider: 'test-provider', name: 'Mention B', group: 'test-group' }

        const { sendMessage } = await import('../messageThunk')
        const dispatch = vi.fn()
        const getState = () => storeState as never

        const userMessage: Message = { ...createUserMessage(), mentions: [mentionA, mentionB] }
        await sendMessage(userMessage, [], staleAssistant as never, 'topic-1')(dispatch, getState)
        await Promise.all(queuedTasks.map((task) => task()))

        // One request per mentioned model, each carrying its own model override.
        expect(mocks.transformMessagesAndFetch).toHaveBeenCalledTimes(2)
        const requestedModelIds = mocks.transformMessagesAndFetch.mock.calls.map(
          (call) => (call[0].assistant as { model: { id: string } }).model.id
        )
        expect(requestedModelIds).toEqual(['mention-a', 'mention-b'])

        // Every mention request still resolves the fresh anchor.
        for (const call of mocks.transformMessagesAndFetch.mock.calls) {
          const settings = call[0].assistant.settings as { contextWindowAnchor?: Record<string, unknown> }
          expect(settings.contextWindowAnchor?.['topic-1']).toEqual({ kind: 'active', groupKey: 'u1' })
        }

        // The Redux-owned object is untouched and still frozen.
        expect(Object.isFrozen(freshAssistant)).toBe(true)
      }
    )
  })

  describe('mergeRequestAssistantSnapshot narrow merge', () => {
    // Direct boundary tests of the exported merge helper: the common
    // function every caller path (sendMessage, multi-model mention, append
    // model, grouped resend/regenerate) funnels through.

    const makeFresh = (overrides: Record<string, unknown> = {}) =>
      deepFreeze({
        id: 'asst-1',
        name: 'asst-1',
        prompt: 'fresh base prompt',
        type: 'assistant',
        topics: [{ id: 'topic-1', prompt: 'topic prompt' }],
        model: { id: 'store-model', name: 'Store Model' },
        settings: {
          contextCount: 7,
          contextWindowAnchor: { 'topic-1': { kind: 'active', groupKey: 'u1' } }
        },
        ...overrides
      })

    const makeOrig = (overrides: Record<string, unknown> = {}) => ({
      id: 'asst-1',
      name: 'asst-1',
      prompt: 'caller base prompt',
      type: 'assistant',
      topics: [{ id: 'topic-1' }],
      model: { id: 'caller-model', name: 'Caller Model' },
      settings: { contextCount: 5 },
      ...overrides
    })

    it('retains the caller model override when the store model differs', async () => {
      const { mergeRequestAssistantSnapshot } = await import('../messageThunk')
      const merged = mergeRequestAssistantSnapshot(makeOrig() as never, makeFresh() as never, 'topic-1')

      // Caller request configuration wins for non-settings fields.
      expect(merged.model).toEqual({ id: 'caller-model', name: 'Caller Model' })
      // Only the settings surface is refreshed from the store.
      expect(merged.settings).toEqual(makeFresh().settings)
    })

    it('takes the fresh anchor-bearing settings surface (and only that)', async () => {
      const { mergeRequestAssistantSnapshot } = await import('../messageThunk')
      const fresh = makeFresh()
      const merged = mergeRequestAssistantSnapshot(makeOrig() as never, fresh as never, 'topic-1')

      // The merged settings object IS the fresh store settings object
      // (identity, not a copy) — the anchor is observed by reference.
      expect(merged.settings).toBe(fresh.settings)
      expect(
        (merged.settings as { contextWindowAnchor: Record<string, unknown> }).contextWindowAnchor['topic-1']
      ).toEqual({ kind: 'active', groupKey: 'u1' })
      // The stale caller settings (no anchor) are replaced, not merged.
      expect((merged.settings as { contextCount: number }).contextCount).toBe(7)
    })

    it('returns an independently writable top-level object even when both inputs are frozen', async () => {
      const { mergeRequestAssistantSnapshot } = await import('../messageThunk')
      const merged = mergeRequestAssistantSnapshot(makeOrig() as never, makeFresh() as never, 'topic-1')

      expect(Object.isFrozen(merged)).toBe(false)
      // Request preparation writes `prompt` on the snapshot.
      merged.prompt = 'replaced prompt'
      expect(merged.prompt).toBe('replaced prompt')
    })

    it('never mutates the frozen store object', async () => {
      const { mergeRequestAssistantSnapshot } = await import('../messageThunk')
      const fresh = makeFresh()
      const merged = mergeRequestAssistantSnapshot(makeOrig() as never, fresh as never, 'topic-1')

      expect(Object.isFrozen(fresh)).toBe(true)
      ;(merged as { prompt: string }).prompt = 'replaced prompt'
      expect((fresh as { prompt: string }).prompt).toBe('fresh base prompt')
      expect((merged as { settings: { contextCount: number } }).settings.contextCount).toBe(7)
      expect((fresh as { settings: { contextCount: number } }).settings.contextCount).toBe(7)
    })

    it('strips removed backend capabilities from caller-only fields', async () => {
      const { mergeRequestAssistantSnapshot } = await import('../messageThunk')
      const fresh = makeFresh()
      const merged = mergeRequestAssistantSnapshot(
        makeOrig({ mcpMode: 'auto', enableWebSearch: true, enableMemory: true } as never) as never,
        fresh as never,
        'topic-1'
      )

      expect((merged as Record<string, unknown>).mcpMode).toBeUndefined()
      expect((merged as Record<string, unknown>).enableWebSearch).toBeUndefined()
      expect((merged as Record<string, unknown>).enableMemory).toBeUndefined()
      // Fresh-only fields still win on the settings surface only.
      expect(merged.settings).toBe(fresh.settings)
    })

    it('composes the topic prompt from the fresh assistant and keeps the fresh base prompt', async () => {
      const { mergeRequestAssistantSnapshot } = await import('../messageThunk')
      const merged = mergeRequestAssistantSnapshot(makeOrig() as never, makeFresh() as never, 'topic-1')

      expect(merged.prompt).toBe('fresh base prompt\ntopic prompt')
    })

    it('keeps the fresh base prompt when the topic carries no prompt', async () => {
      const { mergeRequestAssistantSnapshot } = await import('../messageThunk')
      const fresh = makeFresh({ topics: [{ id: 'topic-1' }] })
      const merged = mergeRequestAssistantSnapshot(makeOrig() as never, fresh as never, 'topic-1')

      expect(merged.prompt).toBe('fresh base prompt')
    })

    it('falls back safely when fresh and orig are the same object (assistant not in store)', async () => {
      const { mergeRequestAssistantSnapshot } = await import('../messageThunk')
      const assistant = deepFreeze(makeFresh())
      const merged = mergeRequestAssistantSnapshot(assistant as never, assistant as never, 'topic-1')

      // Still a writable independent clone — never the frozen input.
      expect(merged).not.toBe(assistant)
      expect(Object.isFrozen(merged)).toBe(false)
      expect(merged.model).toEqual({ id: 'store-model', name: 'Store Model' })
      expect(merged.settings).toBe(assistant.settings)
      expect(merged.prompt).toBe('fresh base prompt\ntopic prompt')
    })
  })

  describe('loadTopicMessagesThunk compatibility repair', () => {
    // The dbService mock already answers with a valid empty structured `latest`
    // window that echoes the requested limit — the shape Main returns for a
    // known-empty topic — so a cold load publishes a real (empty) resident
    // window without a per-case stub.

    // The joint publication is the only runtime publication, so the call
    // sequence is measured on it (the segment follow-up carries a different
    // action type and never counts as the publication).
    const jointPublishOrder = (dispatch: ReturnType<typeof vi.fn>) => {
      const index = dispatch.mock.calls.findIndex(
        ([action]) => (action as { type?: string } | undefined)?.type === JOINT_PUBLISH_COMPLETE
      )
      expect(index).toBeGreaterThanOrEqual(0)
      return dispatch.mock.invocationCallOrder[index]
    }

    it('publishes the resident window and then runs the repair for the topic-owning assistant', async () => {
      const { loadTopicMessagesThunk } = await import('../messageThunk')
      // Dispatches reach the real reducers: the publication must actually land,
      // not merely be attempted.
      const dispatch = vi.fn((action: unknown) => fixture.dispatch(action as never))
      const getState = () => fixture.getState() as never

      await loadTopicMessagesThunk('topic-1')(dispatch, getState)

      // The registry-less legacy two-dispatch publication is gone.
      expect(mocks.messagesReceived).not.toHaveBeenCalled()
      const publishOrder = jointPublishOrder(dispatch)
      const repairOrder = mocks.ensureTopicAnchorEstablished.mock.invocationCallOrder[0]
      expect(publishOrder).toBeLessThan(repairOrder)
      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        'asst-1',
        'topic-1',
        null
      )
      // Cold topic → initial generation bump → guarded joint publication: the
      // complete resident entry exists and the empty window is projected.
      const entry = fixture.getState().residentRegistry.entries['topic-1']
      expect(entry?.applicabilityGeneration).toBe(1)
      expect(entry?.residentTopic).toBe(true)
      expect(entry?.chatData).toBe(true)
      expect(entry?.segments).toBe(true)
      expect(fixture.getState().messages.messageIdsByTopic['topic-1']).toEqual([])
      // Joint publication loads segments atomically; no separate fire-and-forget segment load
      expect(mocks.loadTopicSegmentsThunk).not.toHaveBeenCalled()
    })

    it('runs repair for a COMPLETE resident topic before the cached early return (no refetch)', async () => {
      const { dbService } = await import('@renderer/services/db')
      const { loadTopicMessagesThunk } = await import('../messageThunk')
      // Real cache-hit precondition: a complete resident entry plus its window.
      fixture.seedResidentComplete('topic-1', [{ id: 'user-1', role: 'user', topicId: 'topic-1', blocks: [] } as never])
      const dispatch = vi.fn((action: unknown) => fixture.dispatch(action as never))
      const getState = () => fixture.getState() as never

      await loadTopicMessagesThunk('topic-1')(dispatch, getState)

      // Cached path: no refetch and no second publication, but the repair hook
      // still runs so a pre-populated branch/cached topic missing an anchor is
      // initialized.
      expect(vi.mocked(dbService.fetchMessagesWindow)).not.toHaveBeenCalled()
      expect(
        dispatch.mock.calls.some(
          ([action]) => (action as { type?: string } | undefined)?.type === JOINT_PUBLISH_COMPLETE
        )
      ).toBe(false)
      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledTimes(1)
      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        'asst-1',
        'topic-1',
        null
      )
    })

    it('an index-only (cold) empty topic is not a cache hit — it falls through to the fetch path', async () => {
      // Present-empty index without any resident entry: a cold projection, not
      // a cache hit (the deleted registry-less branch used to treat it as one).
      fixture.seedCachedIndexOnly('topic-1', [])
      expect(fixture.getState().residentRegistry.entries['topic-1']).toBeUndefined()

      const { dbService } = await import('@renderer/services/db')
      const { loadTopicMessagesThunk } = await import('../messageThunk')
      const dispatch = vi.fn((action: unknown) => fixture.dispatch(action as never))
      const getState = () => fixture.getState() as never

      await loadTopicMessagesThunk('topic-1')(dispatch, getState)

      expect(vi.mocked(dbService.fetchMessagesWindow)).toHaveBeenCalled()
      // The fetch path publishes the resident window first; the repair hook is
      // invoked after it and no-ops on empty turns (proven by the
      // ensureTopicAnchorEstablished unit tests).
      expect(jointPublishOrder(dispatch)).toBeLessThan(mocks.ensureTopicAnchorEstablished.mock.invocationCallOrder[0])
      expect(mocks.ensureTopicAnchorEstablished).toHaveBeenCalledTimes(1)
      const entry = fixture.getState().residentRegistry.entries['topic-1']
      expect(entry?.applicabilityGeneration).toBe(1)
      expect(entry?.residentTopic).toBe(true)
      expect(entry?.chatData).toBe(true)
      expect(entry?.segments).toBe(true)
    })

    it('skips repair when no assistant owns the topic', async () => {
      fixture.setAssistants([])
      const { dbService } = await import('@renderer/services/db')
      const { loadTopicMessagesThunk } = await import('../messageThunk')
      const dispatch = vi.fn((action: unknown) => fixture.dispatch(action as never))
      const getState = () => fixture.getState() as never

      await loadTopicMessagesThunk('topic-1')(dispatch, getState)

      expect(vi.mocked(dbService.fetchMessagesWindow)).toHaveBeenCalled()
      // The publication still lands; only the anchor work is skipped.
      jointPublishOrder(dispatch)
      expect(fixture.getState().residentRegistry.entries['topic-1']?.residentTopic).toBe(true)
      expect(mocks.ensureTopicAnchorEstablished).not.toHaveBeenCalled()
    })
  })
})
