/**
 * Dequeue-time staleness guard for window reads (S1 rapid topic switching).
 *
 * The per-topic FIFO serializer (`runTopicWindowRead`, REAL here — no mock)
 * only orders reads: a read superseded while QUEUED behind an in-flight read
 * used to start its fetch anyway and be discarded only after the response
 * arrived. The dequeue guard must skip provably-stale reads at the moment
 * they leave the queue — before `dbService.fetchMessagesWindow` is called —
 * using only irreversible signals captured at dispatch:
 *
 * - the shared per-topic request sequence (`latestLoadTopicMessagesRequestByTopic`),
 * - the deletion generation (monotonic, never reset outside tests),
 * - the route generation (advanced by every route switch, incl. A→B→A),
 * - (loadTopic only) the resident applicability generation it captured.
 *
 * Reversible state is deliberately NOT a dequeue signal: `currentTopicId`
 * and the active-route string can return to their captured values on a
 * same-topic revisit (A→B→A with no newer read), so a read gated only by
 * those must still fetch. The full post-response guard set (including the
 * string checks) stays exactly as before for reads already in flight.
 *
 * A skipped read resolves void (never rejects) and records NO resident-read
 * diagnostics: the discard/latency counters only count attempts that were
 * actually sent and reached staged/publication validation, so a skip must
 * not masquerade as a return-time discard, and in-flight twins keep their
 * exact single record. Skipped reads still run every cleanup path
 * (window-read completion, pending-restore identity removal, queue reclaim).
 */
import {
  getResidentReadDiagnostics,
  resetResidentReadDiagnosticsForTests
} from '@renderer/services/residentReadDiagnostics'
import type * as NewMessageModule from '@renderer/store/newMessage'
import { __test_hasWindowReadQueue, getWindowReadQueueDepth } from '@renderer/utils/windowReadQueue'
import type { FetchMessagesWindowRequest, FetchMessagesWindowResponse } from '@shared/chatDb'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mocks, deletionState } = vi.hoisted(() => ({
  mocks: {
    fetchMessagesWindow: vi.fn(),
    fetchMessages: vi.fn(),
    listSegments: vi.fn(async () => []),
    upsertManyBlocks: vi.fn((p: unknown) => ({ type: 'messageBlocks/upsertManyBlocks', payload: p })),
    messagesReceived: vi.fn((p: unknown) => ({ type: 'newMessages/messagesReceived', payload: p })),
    setTopicLoading: vi.fn((p: unknown) => ({ type: 'newMessages/setTopicLoading', payload: p })),
    setCurrentTopicId: vi.fn((p: unknown) => ({ type: 'newMessages/setCurrentTopicId', payload: p })),
    bumpGeneration: vi.fn((p: unknown) => ({ type: 'residentRegistry/bumpGeneration', payload: p })),
    publishResidentComplete: vi.fn((p: unknown) => ({ type: 'resident/jointPublishComplete', payload: p }))
  },
  deletionState: { gen: 0 }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('@renderer/services/db/sendTimingDiagnostics', () => ({
  createSendDiagnosticsContext: vi.fn(() => ({ correlationId: 'c', ordinal: 1 })),
  elapsedMs: vi.fn(() => 0)
}))

vi.mock('@renderer/services/anchorService', () => ({
  ensureTopicAnchorEstablished: vi.fn(),
  anchorKeyForRoute: (t: string, b?: string | null) => (typeof b === 'string' && b.length > 0 ? `${t}:${b}` : t),
  buildGroupList: vi.fn(() => []),
  transferAnchorsAfterDeletion: vi.fn()
}))

vi.mock('@renderer/services/AssistantService', () => ({
  getAssistantSettings: (a: any) => a?.settings ?? {},
  getDefaultAssistant: vi.fn(),
  getDefaultTopic: vi.fn()
}))

vi.mock('@renderer/services/db', () => ({
  dbService: {
    fetchMessagesWindow: mocks.fetchMessagesWindow,
    listSegments: mocks.listSegments,
    fetchMessages: mocks.fetchMessages,
    appendMessage: vi.fn(),
    deleteMessagesWithSegments: vi.fn(),
    resetMessagesForResend: vi.fn(),
    updateMessageAndBlocks: vi.fn(),
    selectAnswerMessage: vi.fn(),
    updateMessage: vi.fn(),
    resolveContextClosure: vi.fn(),
    createBranch: vi.fn(),
    listBranches: vi.fn()
  }
}))

vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({ consumeFileCleanupResult: vi.fn() }))

vi.mock('@renderer/services/topicDeletionInvalidation', () => ({
  captureDeletionGeneration: vi.fn(() => deletionState.gen),
  getDeletionGeneration: vi.fn(() => deletionState.gen),
  isDeletionStale: vi.fn((_t: string, captured: number) => captured !== deletionState.gen)
}))

vi.mock('@renderer/store/messageBlock', () => ({
  default: (state = { entities: {}, ids: [] } as any) => state,
  upsertManyBlocks: mocks.upsertManyBlocks,
  removeManyBlocks: vi.fn(),
  updateOneBlock: vi.fn(),
  upsertOneBlock: vi.fn()
}))

vi.mock('@renderer/store/assistants', () => ({
  default: (state = {} as any) => state,
  updateTopicUpdatedAt: vi.fn(),
  updateAssistantSettings: vi.fn((p: unknown) => ({ type: 'updateAssistantSettings', payload: p }))
}))

vi.mock('@renderer/store/index', () => ({
  default: { dispatch: vi.fn(), getState: () => ({}) as any },
  useAppDispatch: () => vi.fn()
}))

vi.mock('@renderer/store/residentRegistry', async () => {
  const actual = await vi.importActual<any>('@renderer/store/residentRegistry')
  return {
    ...actual,
    bumpGeneration: mocks.bumpGeneration,
    publishResidentComplete: mocks.publishResidentComplete,
    JOINT_PUBLISH_COMPLETE: 'resident/jointPublishComplete'
  }
})

vi.mock('@renderer/store/thunk/topicSegmentThunk', () => ({
  loadTopicSegmentsThunk: vi.fn(() => () => Promise.resolve())
}))

vi.mock('@renderer/aiCore/chunk/AiSdkToChunkAdapter', () => ({ AiSdkToChunkAdapter: class {} }))

vi.mock('@renderer/utils/queue', () => ({
  hasTopicPendingRequests: () => false,
  getTopicQueue: () => ({ add: vi.fn() }),
  waitForTopicQueue: vi.fn()
}))

vi.mock('@renderer/hooks/useModel', () => ({ getModel: vi.fn() }))

vi.mock('@renderer/services/ApiService', () => ({ transformMessagesAndFetch: vi.fn() }))

vi.mock('@renderer/services/messageStreaming/BlockManager', () => ({ BlockManager: class {} }))

vi.mock('@renderer/services/messageStreaming/callbacks', () => ({ createCallbacks: vi.fn(() => ({})) }))

vi.mock('@renderer/services/StreamProcessingService', () => ({ createStreamProcessor: vi.fn(() => vi.fn()) }))

vi.mock('@renderer/services/SpanManagerService', () => ({ endSpan: vi.fn() }))

vi.mock('@renderer/utils/abortController', () => ({ addAbortController: vi.fn() }))

vi.mock('@renderer/utils/messageUtils/create', () => ({
  createAssistantMessage: vi.fn((aId: string, tId: string) => ({
    id: `asst-${tId}`,
    assistantId: aId,
    topicId: tId,
    role: 'assistant',
    askId: 'user-1',
    status: 'pending',
    blocks: []
  })),
  createTranslationBlock: vi.fn(),
  resetAssistantMessage: vi.fn((m: any) => m)
}))

vi.mock('swr', () => ({ mutate: vi.fn() }))

vi.mock('i18next', () => ({
  default: { use: vi.fn().mockReturnThis(), init: vi.fn(), t: (k: string) => k } as any,
  t: (k: string) => k
}))

vi.mock('@renderer/store/newMessage', async () => {
  const actual = await vi.importActual<typeof NewMessageModule>('@renderer/store/newMessage')
  return {
    ...actual,
    newMessagesActions: {
      ...actual.newMessagesActions,
      messagesReceived: mocks.messagesReceived,
      setTopicLoading: mocks.setTopicLoading,
      setCurrentTopicId: mocks.setCurrentTopicId
    }
  }
})

function makeWindowResponse(
  request: FetchMessagesWindowRequest,
  messages: Array<{ id: string } & Record<string, unknown>>
): FetchMessagesWindowResponse {
  const returnedCount = messages.length
  const withStructure =
    (request as { includeStructure?: unknown }).includeStructure === true
      ? {
          structure: {
            catalog: [],
            route: {
              topicId: request.topicId,
              branchId: (request as { branchId?: string | null }).branchId ?? null,
              qualifications: []
            }
          }
        }
      : {}
  return {
    messages: messages as unknown as FetchMessagesWindowResponse['messages'],
    blocks: [] as unknown as FetchMessagesWindowResponse['blocks'],
    window: {
      kind: request.kind,
      completeness: 'window',
      topicId: request.topicId,
      anchorMessageId: request.kind === 'around' ? (request as any).anchorMessageId : null,
      requested:
        request.kind === 'latest'
          ? { limit: (request as any).limit }
          : { before: (request as any).before, after: (request as any).after },
      firstMessageId: returnedCount > 0 ? messages[0].id : null,
      lastMessageId: returnedCount > 0 ? messages[returnedCount - 1].id : null,
      returnedCount,
      hasMoreBefore: false,
      hasMoreAfter: false
    } as FetchMessagesWindowResponse['window'],
    ...withStructure
  } as unknown as FetchMessagesWindowResponse
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

interface DeferredFetch {
  req: FetchMessagesWindowRequest
  resolve: (v: FetchMessagesWindowResponse) => void
  reject: (e: Error) => void
}

function installDeferredFetch(): DeferredFetch[] {
  const deferreds: DeferredFetch[] = []
  mocks.fetchMessagesWindow.mockImplementation(
    (req: FetchMessagesWindowRequest) =>
      new Promise<FetchMessagesWindowResponse>((resolve, reject) => {
        deferreds.push({ req, resolve, reject })
      })
  )
  return deferreds
}

/** Resolve each fetch as it starts (bounded), so a pre-fix run that over-fetches still settles and fails on counts, not on a hang. */
async function drainFetches(
  deferreds: DeferredFetch[],
  idsForIndex: (i: number, req: FetchMessagesWindowRequest) => string[]
): Promise<void> {
  let resolved = 0
  for (let round = 0; round < 12; round++) {
    await flush()
    if (resolved >= deferreds.length) break
    while (resolved < deferreds.length) {
      const d = deferreds[resolved]
      d.resolve(
        makeWindowResponse(
          d.req,
          idsForIndex(resolved, d.req).map((id) => ({ id }))
        )
      )
      resolved++
    }
  }
  await flush()
}

function execDispatch(getState: () => any) {
  const seen: any[] = []
  const exec: any = (action: any) => {
    seen.push(action)
    if (typeof action === 'function') return action(exec, getState)
    return action
  }
  return { exec, seen }
}

const seqsOf = (seen: any[], prefix: string): number[] =>
  seen
    .filter((a) => typeof a?.type === 'string' && a.type.includes(prefix))
    .map((a) => a.payload.requestSeq)
    .sort((x: number, y: number) => x - y)

function expectCleanup(topic: string, seen: any[]): void {
  expect(seqsOf(seen, 'completeWindowRead')).toEqual(seqsOf(seen, 'registerWindowRead'))
  expect(getWindowReadQueueDepth(topic)).toBe(0)
  expect(__test_hasWindowReadQueue(topic)).toBe(false)
}

describe('dequeue guard — provably stale window reads never start their fetch', () => {
  let storeState: any

  function makeState(topic: string, opts: { branch?: string | null; routeGen?: number } = {}) {
    return {
      assistants: { assistants: [{ id: 'asst-1', topics: [{ id: topic }] }] },
      messages: {
        entities: {},
        messageIdsByTopic: { [topic]: [] },
        loadingByTopic: {},
        fulfilledByTopic: {},
        currentTopicId: topic,
        displayCount: 10
      },
      messageBlocks: { entities: {} },
      topicBranch: {
        branchesByTopic: {},
        activeBranchIdByTopic: { [topic]: opts.branch ?? null },
        routeGenerationByTopic: { [topic]: opts.routeGen ?? 0 },
        catalogRevisionByTopic: {},
        catalogFetchSeqByTopic: {}
      },
      residentRegistry: { entries: {} }
    } as any
  }

  function setRoute(topic: string, branch: string | null, routeGen: number): void {
    storeState.topicBranch.activeBranchIdByTopic[topic] = branch
    storeState.topicBranch.routeGenerationByTopic[topic] = routeGen
  }

  beforeEach(() => {
    vi.clearAllMocks()
    deletionState.gen = 0
    resetResidentReadDiagnosticsForTests()
    mocks.bumpGeneration.mockImplementation((topicId: unknown) => {
      const tid = topicId as string
      const prev = storeState.residentRegistry.entries[tid]
      const next = (prev?.applicabilityGeneration ?? 0) + 1
      storeState.residentRegistry.entries[tid] = {
        chatData: false,
        segments: false,
        residentTopic: false,
        applicabilityGeneration: next
      }
      return { type: 'residentRegistry/bumpGeneration', payload: tid }
    })
    mocks.publishResidentComplete.mockImplementation((payload: unknown) => {
      const p = payload as any
      const entry = storeState.residentRegistry.entries[p.topicId]
      if (entry && entry.applicabilityGeneration === p.generation) {
        entry.chatData = true
        entry.segments = true
        entry.residentTopic = true
      }
      return { type: 'resident/jointPublishComplete', payload: p }
    })
  })

  it(
    'A1 in flight, A2/A3 queued: only A1 and A3 fetch; A2 resolves void (not an error) with cleanup intact',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-a1a3-route'
      storeState = makeState(topic, { branch: 'b1', routeGen: 5 })
      const { loadRouteMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const p1 = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 10, deferPublish: true }))
      const p2 = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 20, deferPublish: true }))
      const p3 = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 30, deferPublish: true }))

      await flush()
      expect(deferreds).toHaveLength(1)
      expect(mocks.fetchMessagesWindow).toHaveBeenCalledTimes(1)

      await drainFetches(deferreds, (_i, req) => [`m-after-limit-${(req as any).limit}`])
      const [r1, r2, r3] = await Promise.all([p1, p2, p3])

      // Exactly A1 (in flight) and A3 (newest queued) fetched; A2 never started.
      expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].limit)).toEqual([10, 30])
      expect(r1).toBeUndefined()
      expect(r2).toBeUndefined()
      expect(r3).toBeDefined()
      expect(r3.window.requested.limit).toBe(30)
      // Only the fetched A1 records a discard (superseded at response); the
      // skipped A2 records nothing.
      expect(getResidentReadDiagnostics()).toMatchObject({ discardedCount: 1, discardedSuperseded: 1 })
      expectCleanup(topic, seen)
    }
  )

  it(
    'route-generation A→B→A with no newer read: queued read is skipped even though the route string returned',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-routeaba'
      storeState = makeState(topic, { branch: 'b1', routeGen: 5 })
      const { loadRouteMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const pBlocker = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 11, deferPublish: true }))
      const pVictim = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 22, deferPublish: true }))

      await flush()
      expect(deferreds).toHaveLength(1)

      // Same-topic branch excursion A→B→A: string returns to b1, generation advanced twice, no new read dispatched.
      setRoute(topic, 'b2', 6)
      setRoute(topic, 'b1', 7)

      await drainFetches(deferreds, (_i, req) => [`m-${(req as any).limit}`])
      const [rBlocker, rVictim] = await Promise.all([pBlocker, pVictim])

      expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].limit)).toEqual([11])
      expect(rBlocker).toBeUndefined()
      expect(rVictim).toBeUndefined()
      // Blocker fetched and was superseded (1); the skipped victim adds no
      // generationMismatch record of its own.
      expect(getResidentReadDiagnostics()).toMatchObject({
        discardedCount: 1,
        discardedSuperseded: 1,
        discardedGenerationMismatch: 0
      })
      expectCleanup(topic, seen)
    }
  )

  it(
    'current-topic excursion A→B→A (reversible, no generation/sequence change): queued read still fetches and returns',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-currentaba'
      storeState = makeState(topic, { branch: 'b1', routeGen: 5 })
      const { loadRouteMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const pBlocker = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 11, deferPublish: true }))
      const pVictim = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 22, deferPublish: true }))

      await flush()
      expect(deferreds).toHaveLength(1)

      storeState.messages.currentTopicId = 'some-other-topic'
      storeState.messages.currentTopicId = topic

      await drainFetches(deferreds, (_i, req) => [`m-${(req as any).limit}`])
      const victim = await pVictim
      await pBlocker

      expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].limit)).toEqual([11, 22])
      expect(victim).toBeDefined()
      expect(victim.messages.map((m: any) => m.id)).toEqual(['m-22'])
      expect(getResidentReadDiagnostics()).toMatchObject({ discardedCount: 1, discardedSuperseded: 1 })
      expectCleanup(topic, seen)
    }
  )

  it('deletion generation advanced while queued: read is skipped without fetching', { timeout: 60_000 }, async () => {
    const topic = 'dq-deletion'
    storeState = makeState(topic, { branch: 'b1', routeGen: 5 })
    const { loadRouteMessagesThunk } = await import('../messageThunk')
    const getState = () => storeState
    const { exec, seen } = execDispatch(getState)
    const deferreds = installDeferredFetch()

    const pBlocker = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 11, deferPublish: true }))
    const pVictim = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 22, deferPublish: true }))

    await flush()
    expect(deferreds).toHaveLength(1)

    deletionState.gen = 1

    await drainFetches(deferreds, (_i, req) => [`m-${(req as any).limit}`])
    const [rBlocker, rVictim] = await Promise.all([pBlocker, pVictim])

    expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].limit)).toEqual([11])
    expect(rBlocker).toBeUndefined()
    expect(rVictim).toBeUndefined()
    // Only the fetched blocker records a discard at response (superseded is
    // checked before deletion); the skipped victim records nothing.
    expect(getResidentReadDiagnostics()).toMatchObject({
      discardedCount: 1,
      discardedSuperseded: 1,
      discardedDeletedDuringFetch: 0
    })
    expectCleanup(topic, seen)
  })

  it(
    'in-flight fetch rejects: queued superseded read is skipped (not an error) and the newest read still advances',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-failure-forward'
      storeState = makeState(topic, { branch: 'b1', routeGen: 5 })
      const { loadRouteMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const p1 = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 10, deferPublish: true }))
      const p1Outcome = (p1 as Promise<unknown>).then(
        () => 'resolved',
        (e: Error) => `rejected:${e.message}`
      )
      const p2 = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 20, deferPublish: true }))
      const p3 = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 30, deferPublish: true }))

      await flush()
      expect(deferreds).toHaveLength(1)
      deferreds[0].reject(new Error('transport fail'))

      await drainFetches(deferreds, (_i, req) => [`m-${(req as any).limit}`])
      const [o1, r2, r3] = await Promise.all([p1Outcome, p2, p3])

      expect(o1).toBe('rejected:transport fail')
      expect(r2).toBeUndefined()
      expect(r3).toBeDefined()
      expect(r3.window.requested.limit).toBe(30)
      expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].limit)).toEqual([10, 30])
      expect(getResidentReadDiagnostics().discardedCount).toBe(0)
      expectCleanup(topic, seen)
    }
  )

  it(
    'loadTopicMessages: L1 in flight, L2/L3 queued — only L1 and L3 fetch, L3 publishes',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-loadseq'
      storeState = makeState(topic)
      const { loadTopicMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      storeState.messages.displayCount = 10
      const p1 = exec(loadTopicMessagesThunk(topic))
      storeState.messages.displayCount = 20
      const p2 = exec(loadTopicMessagesThunk(topic))
      storeState.messages.displayCount = 30
      const p3 = exec(loadTopicMessagesThunk(topic))

      await flush()
      expect(deferreds).toHaveLength(1)

      await drainFetches(deferreds, (_i, req) => [`m-limit-${(req as any).limit}`])
      await Promise.all([p1, p2, p3])

      expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].limit)).toEqual([10, 30])
      expect(mocks.publishResidentComplete).toHaveBeenCalledTimes(1)
      const payload = mocks.publishResidentComplete.mock.calls[0][0] as any
      expect(payload.windowResponse.messages.map((m: any) => m.id)).toEqual(['m-limit-30'])
      // Fetched L1 discarded + fetched L3 staged: 2 staged, 1 discard. The
      // skipped L2 contributes to neither counter.
      expect(getResidentReadDiagnostics()).toMatchObject({
        discardedCount: 1,
        discardedSuperseded: 1,
        stagedCount: 2,
        stagedSuccessCount: 2
      })
      expectCleanup(topic, seen)
    }
  )

  it(
    'loadTopicMessages queued behind a blocker: route-generation ABA before dequeue skips its fetch, publishes nothing',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-loadroutegen'
      storeState = makeState(topic, { branch: 'b1', routeGen: 5 })
      const { loadRouteMessagesThunk, loadTopicMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const pBlocker = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 11, deferPublish: true }))
      const pLoad = exec(loadTopicMessagesThunk(topic))

      await flush()
      expect(deferreds).toHaveLength(1)

      setRoute(topic, 'b2', 6)
      setRoute(topic, 'b1', 7)

      await drainFetches(deferreds, (_i, req) => [`m-${(req as any).limit}`])
      await Promise.all([pBlocker, pLoad])

      expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].limit)).toEqual([11])
      expect(mocks.publishResidentComplete).not.toHaveBeenCalled()
      // The fetched blocker alone records its route-generation discard (1);
      // the skipped bootstrap adds neither a discard nor a staged record.
      expect(getResidentReadDiagnostics()).toMatchObject({
        discardedCount: 1,
        discardedGenerationMismatch: 1,
        stagedCount: 0
      })
      expectCleanup(topic, seen)
    }
  )

  it(
    'adopted restore goes stale before dequeue (route ABA): restore never fetches, adopting bootstrap refetches latest under its own captures',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-adoptaba'
      storeState = makeState(topic, { branch: 'b1', routeGen: 5 })
      const { loadRouteMessagesThunk, loadTopicMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const pBlocker = exec(loadRouteMessagesThunk(topic, 'b1', { kind: 'latest', limit: 11, deferPublish: true }))
      await flush()
      expect(deferreds).toHaveLength(1)

      // Same-route around restore queued behind the blocker; bootstrap adopts its shared promise.
      const pRestore = exec(
        loadRouteMessagesThunk(topic, 'b1', {
          kind: 'around',
          anchorMessageId: 'm7',
          before: 10,
          after: 19,
          deferPublish: true
        })
      )
      setRoute(topic, 'b2', 6)
      setRoute(topic, 'b1', 7)
      const pLoad = exec(loadTopicMessagesThunk(topic))

      await drainFetches(deferreds, (_i, req) => [`m-${(req as any).limit ?? (req as any).kind}`])
      const restoreResult = await pRestore
      await Promise.all([pBlocker, pLoad])

      expect(restoreResult).toBeUndefined()
      // Blocker fetch + bootstrap fallback latest fetch; NO around fetch ever started.
      expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].kind)).toEqual(['latest', 'latest'])
      expect(mocks.fetchMessagesWindow.mock.calls[1][0].includeStructure).toBe(true)
      expect(mocks.publishResidentComplete).toHaveBeenCalledTimes(1)
      const payload = mocks.publishResidentComplete.mock.calls[0][0] as any
      expect(payload.windowResponse.messages.map((m: any) => m.id)).toEqual(['m-10'])
      // Blocker fetched+discarded (1); restore skip and bootstrap fallback
      // fetch add exactly one staged success and no further discard.
      expect(getResidentReadDiagnostics()).toMatchObject({
        discardedCount: 1,
        discardedSuperseded: 1,
        stagedCount: 1,
        stagedSuccessCount: 1
      })
      // Refcounted cleanup: restore seq registered twice (route + adopting bootstrap), completed twice.
      expectCleanup(topic, seen)
    }
  )

  it(
    'resident-only invalidation while queued: bootstrap read is skipped, fetched twin keeps its single discard/staged record',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-residentonly'
      storeState = makeState(topic)
      const { loadTopicMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const p1 = exec(loadTopicMessagesThunk(topic))
      const p2 = exec(loadTopicMessagesThunk(topic))

      await flush()
      expect(deferreds).toHaveLength(1)

      // External resident advance only: seq, deletion and route generation
      // all still match the queued read; solely its resident generation moved.
      storeState.residentRegistry.entries[topic].applicabilityGeneration += 1

      await drainFetches(deferreds, (_i, req) => [`m-${(req as any).limit}`])
      await Promise.all([p1, p2])

      expect(mocks.fetchMessagesWindow).toHaveBeenCalledTimes(1)
      expect(mocks.publishResidentComplete).not.toHaveBeenCalled()
      // Fetched L1: staged success + superseded at response (seq guard runs
      // before the resident guard). Skipped L2: neither counter moves, so
      // generationMismatch stays at the fetched twin's zero contribution.
      expect(getResidentReadDiagnostics()).toMatchObject({
        discardedCount: 1,
        discardedSuperseded: 1,
        discardedGenerationMismatch: 0,
        stagedCount: 1,
        stagedSuccessCount: 1
      })
      expectCleanup(topic, seen)
    }
  )

  it(
    'bootstrap deletion generation advanced while queued: queued bootstrap is skipped without fetch, staged or discard record',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-bootstrapdeletion'
      storeState = makeState(topic)
      const { loadTopicMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const p1 = exec(loadTopicMessagesThunk(topic))
      const p2 = exec(loadTopicMessagesThunk(topic))

      await flush()
      expect(deferreds).toHaveLength(1)

      deletionState.gen = 1

      await drainFetches(deferreds, (_i, req) => [`m-${(req as any).limit}`])
      await Promise.all([p1, p2])

      expect(mocks.fetchMessagesWindow).toHaveBeenCalledTimes(1)
      expect(mocks.publishResidentComplete).not.toHaveBeenCalled()
      // Fetched L1 alone: staged success + superseded at response (seq guard
      // runs before deletion). Skipped L2 records nothing.
      expect(getResidentReadDiagnostics()).toMatchObject({
        discardedCount: 1,
        discardedSuperseded: 1,
        discardedDeletedDuringFetch: 0,
        stagedCount: 1,
        stagedSuccessCount: 1
      })
      expectCleanup(topic, seen)
    }
  )

  it(
    'adopted restore rejects: bootstrap fallback latest is validated as latest (not as the around request) and publishes',
    { timeout: 60_000 },
    async () => {
      const topic = 'dq-restorereject'
      storeState = makeState(topic, { branch: 'b1', routeGen: 5 })
      const { loadRouteMessagesThunk, loadTopicMessagesThunk } = await import('../messageThunk')
      const getState = () => storeState
      const { exec, seen } = execDispatch(getState)
      const deferreds = installDeferredFetch()

      const pRestore = exec(
        loadRouteMessagesThunk(topic, 'b1', {
          kind: 'around',
          anchorMessageId: 'm7',
          before: 10,
          after: 19,
          deferPublish: true
        })
      )
      const restoreOutcome = (pRestore as Promise<unknown>).then(
        () => 'resolved',
        (e: Error) => `rejected:${e.message}`
      )
      // Child-before-parent: bootstrap adopts the in-flight around restore.
      const pLoad = exec(loadTopicMessagesThunk(topic))

      await flush()
      expect(deferreds).toHaveLength(1)
      expect(deferreds[0].req.kind).toBe('around')

      deferreds[0].reject(new Error('restore transport fail'))
      await drainFetches(deferreds, (_i, req) => [`m-fallback-${req.kind}`])
      const outcome = await restoreOutcome
      await pLoad

      expect(outcome).toBe('rejected:restore transport fail')
      expect(mocks.fetchMessagesWindow.mock.calls.map((c: any[]) => c[0].kind)).toEqual(['around', 'latest'])
      expect(mocks.fetchMessagesWindow.mock.calls[1][0].includeStructure).toBe(true)
      expect(mocks.publishResidentComplete).toHaveBeenCalledTimes(1)
      const payload = mocks.publishResidentComplete.mock.calls[0][0] as any
      expect(payload.windowResponse.window.kind).toBe('latest')
      expect(payload.windowResponse.messages.map((m: any) => m.id)).toEqual(['m-fallback-latest'])
      // Rejected restore records no discard; the fallback fetch alone is staged.
      expect(getResidentReadDiagnostics()).toMatchObject({
        discardedCount: 0,
        stagedCount: 1,
        stagedSuccessCount: 1
      })
      expectCleanup(topic, seen)
    }
  )
})
