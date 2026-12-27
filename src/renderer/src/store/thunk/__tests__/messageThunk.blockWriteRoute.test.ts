/**
 * Block-only write route threading (cross-topic reference boundary).
 *
 * Block-only writes (`updateBlocks` / `updateSingleBlock` / `bulkAddBlocks` /
 * `deleteBlocks`) carry no inherent route. When the UI/store knows the addressed
 * route it must ride with the write so Main can verify each block's parent
 * against the addressed tuple and reject a foreign cross-topic prefix write.
 *
 * Two invariants are locked here:
 * 1. The thunk adapters forward the addressed route tuple they are given
 *    (translation carries the active-topic target route).
 * 2. A source background stream (SSE execution / throttled streaming) carries
 *    its PINNED execution route, never the active route re-resolved at write
 *    time; an explicitly pinned main route (null) is preserved.
 *
 * The route stays optional so existing callers that omit it are unchanged
 * (canonical parent resolution in Main).
 */

import type { MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus } from '@renderer/types/newMessage'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
    getAssistantSettings: vi.fn()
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
  getTopicQueue: () => ({ add: (task: () => Promise<unknown>) => task() }),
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

vi.mock('@renderer/services/ApiService', () => ({
  transformMessagesAndFetch: mocks.transformMessagesAndFetch
}))

vi.mock('@renderer/hooks/useTopic', () => ({
  autoRenameTopic: mocks.autoRenameTopic
}))

vi.mock('@renderer/services/contextInfoService', () => ({
  computeContextInfo: mocks.computeContextInfo
}))

vi.mock('@renderer/services/AssistantService', () => ({
  getAssistantSettings: mocks.getAssistantSettings
}))

interface StoreState {
  messages: {
    entities: Record<string, any>
    messageIdsByTopic: Record<string, string[]>
    mutableMessageIdsByTopic?: Record<string, string[]>
    mutableRouteByTopic?: Record<string, string | null>
  }
  messageBlocks: { entities: Record<string, any> }
  assistants: { assistants: Array<{ id: string }> }
  topicBranch: { activeBranchIdByTopic: Record<string, string | null> }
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

const flushMicrotasks = (): Promise<void> => new Promise((r) => setImmediate(r))

const block = (id: string, messageId = 'm-1') => ({ id, messageId }) as unknown as MessageBlock

describe('block-only write route threading', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storeState = {
      messages: { entities: {}, messageIdsByTopic: {} },
      messageBlocks: { entities: {} },
      assistants: { assistants: [] },
      topicBranch: { activeBranchIdByTopic: {} }
    }
    mocks.updateBlocks.mockResolvedValue(undefined)
    mocks.updateSingleBlock.mockResolvedValue(undefined)
    mocks.bulkAddBlocks.mockResolvedValue(undefined)
    // Deterministic RAF so the throttler's DB write is observable without a
    // real animation frame.
    vi.stubGlobal(
      'requestAnimationFrame',
      (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number
    )
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
  })

  it('forwards the addressed route tuple through every block-only wrapper', async () => {
    const { updateBlocks, updateSingleBlock, bulkAddBlocks } = await import('../messageThunk')
    const route = { topicId: 'topic-1', branchId: 'br-1' }

    await updateBlocks([block('b1')], undefined, 'attempt-1', route)
    expect(mocks.updateBlocks).toHaveBeenCalledWith([block('b1')], undefined, 'attempt-1', route, undefined)

    await updateSingleBlock('b1', { content: 'x' } as never, undefined, 'attempt-1', route)
    expect(mocks.updateSingleBlock).toHaveBeenCalledWith(
      'b1',
      { content: 'x' },
      undefined,
      'attempt-1',
      route,
      undefined
    )

    await bulkAddBlocks([block('b2')], 'attempt-1', route)
    expect(mocks.bulkAddBlocks).toHaveBeenCalledWith([block('b2')], 'attempt-1', route)
  })

  it('keeps the route optional for existing callers (canonical parent resolution)', async () => {
    const { updateBlocks } = await import('../messageThunk')
    await updateBlocks([block('b-legacy')])
    expect(mocks.updateBlocks).toHaveBeenCalledWith([block('b-legacy')], undefined, undefined, undefined, undefined)
  })

  it('translation update thunk carries the addressed target route', async () => {
    const { updateTranslationBlockThunk } = await import('../messageThunk')
    const route = { topicId: 'topic-1', branchId: 'br-target' }
    await updateTranslationBlockThunk('b-tr', 'hello', false, route)(vi.fn() as never)

    expect(mocks.updateSingleBlock).toHaveBeenCalledWith(
      'b-tr',
      { content: 'hello', status: MessageBlockStatus.STREAMING },
      undefined,
      undefined,
      route,
      undefined
    )
  })

  it('throttled streaming write carries the execution context route', async () => {
    const { StreamWriteScheduler } = await import('@renderer/services/messageStreaming/streamWriteScheduler')
    const { updateSingleBlock } = await import('../messageThunk')
    // Execution-scoped scheduler bound to the pinned source route, mirroring
    // the SSE construction site (no per-call context needed).
    const scheduler = new StreamWriteScheduler({
      throttleMs: 50,
      topicId: 'topic-1',
      branchId: 'br-src',
      isLoaded: () => true,
      performWrite: (id, blockUpdate, target) =>
        updateSingleBlock(
          id,
          blockUpdate,
          undefined,
          target.resendAttemptId,
          target.topicId ? { topicId: target.topicId, branchId: target.branchId } : undefined
        ),
      mirrorToRedux: () => {}
    })
    scheduler.schedule('b-throttle-1', { content: 'chunk' })
    scheduler.flush('b-throttle-1')
    await flushMicrotasks()
    scheduler.dispose()

    expect(mocks.updateSingleBlock).toHaveBeenCalledWith(
      'b-throttle-1',
      { content: 'chunk' },
      undefined,
      undefined,
      { topicId: 'topic-1', branchId: 'br-src' },
      undefined
    )
  })

  it('source stream message+block save carries the PINNED route, never the active route', async () => {
    const { saveUpdatesToDB } = await import('../messageThunk')
    // The user has since switched to a different branch on the same topic.
    storeState.topicBranch.activeBranchIdByTopic['topic-1'] = 'br-active'

    await saveUpdatesToDB('m-1', 'topic-1', {}, [block('b1')], undefined, 'br-src')

    expect(mocks.updateBlocks).toHaveBeenCalledWith(
      [block('b1')],
      undefined,
      undefined,
      {
        topicId: 'topic-1',
        branchId: 'br-src'
      },
      undefined
    )
  })

  it('source stream single-block save preserves an explicitly pinned main route (null)', async () => {
    const { saveUpdatedBlockToDB } = await import('../messageThunk')
    // Single-block saves carry the explicit execution block; Redux is never
    // consulted. The active route is a branch, but the pinned execution
    // route is main-route null.
    storeState.topicBranch.activeBranchIdByTopic['topic-1'] = 'br-active'

    await saveUpdatedBlockToDB('b-x', 'm-1', 'topic-1', block('b-x'), 'attempt-1', null)

    expect(mocks.updateBlocks).toHaveBeenCalledWith(
      [block('b-x')],
      undefined,
      'attempt-1',
      {
        topicId: 'topic-1',
        branchId: null
      },
      undefined
    )
  })

  it('the streaming block-write seam forwards only the elected content-mirror flag', async () => {
    const { updateBlocks, updateSingleBlock, writeStreamBlockWrite } = await import('../messageThunk')
    const route = { topicId: 'topic-1', branchId: 'br-1' }

    // Elected eligible delta (BlockManager proved content-only non-terminal):
    // Main persists it and publishes no mutation effects. Both production
    // schedulers (ordinary execution and IM channel stream) wire their
    // `performWrite` to this seam.
    await writeStreamBlockWrite('b-mirror', { content: 'delta' } as never, {
      resendAttemptId: 'attempt-1',
      topicId: 'topic-1',
      branchId: 'br-1',
      contentMirror: true
    })
    expect(mocks.updateSingleBlock).toHaveBeenLastCalledWith(
      'b-mirror',
      { content: 'delta' },
      undefined,
      'attempt-1',
      route,
      { contentMirror: true }
    )

    // The seam never invents the exemption: an unelected delta through the
    // same scheduler path is an ordinary write that persists and stamps
    // effects (e.g. tool argument streaming, citations, attachments).
    await writeStreamBlockWrite(
      'b-tool',
      { status: MessageBlockStatus.PENDING, metadata: { rawMcpToolResponse: {} } } as never,
      {
        resendAttemptId: 'attempt-1',
        topicId: 'topic-1',
        branchId: 'br-1',
        contentMirror: false
      }
    )
    expect(mocks.updateSingleBlock).toHaveBeenLastCalledWith(
      'b-tool',
      { status: MessageBlockStatus.PENDING, metadata: { rawMcpToolResponse: {} } },
      undefined,
      'attempt-1',
      route,
      undefined
    )

    // Ordinary block writes never carry the exemption (safe default: effects).
    await updateSingleBlock('b-ordinary', { content: 'x' } as never, undefined, undefined, route)
    expect(mocks.updateSingleBlock).toHaveBeenLastCalledWith(
      'b-ordinary',
      { content: 'x' },
      undefined,
      undefined,
      route,
      undefined
    )
    await updateBlocks([block('b-bulk')], undefined, undefined, route)
    expect(mocks.updateBlocks).toHaveBeenLastCalledWith([block('b-bulk')], undefined, undefined, route, undefined)
  })

  it('BlockManager elects the exemption from block type and patch keys only', async () => {
    const { BlockManager } = await import('@renderer/services/messageStreaming/BlockManager')
    const { AssistantExecutionState } = await import('@renderer/services/messageStreaming/executionState')
    const { StreamWriteScheduler } = await import('@renderer/services/messageStreaming/streamWriteScheduler')
    const { writeStreamBlockWrite } = await import('../messageThunk')
    const { MessageBlockType } = await import('@renderer/types/newMessage')

    // Production composition: BlockManager classification -> scheduler ->
    // trusted seam -> dbService. No inference outside the type-aware caller.
    const scheduler = new StreamWriteScheduler({
      throttleMs: 0,
      topicId: 'topic-1',
      branchId: 'br-1',
      performWrite: writeStreamBlockWrite,
      mirrorToRedux: () => {}
    })
    const executionState = new AssistantExecutionState({ id: 'm-1', topicId: 'topic-1', blocks: [] } as never, [])
    executionState.upsertBlock({
      id: 'b-text',
      messageId: 'm-1',
      type: MessageBlockType.MAIN_TEXT,
      content: 'seed',
      status: MessageBlockStatus.STREAMING
    } as MessageBlock)
    executionState.upsertBlock({
      id: 'b-tool',
      messageId: 'm-1',
      type: MessageBlockType.TOOL,
      content: '',
      status: MessageBlockStatus.STREAMING
    } as MessageBlock)
    const manager = new BlockManager({
      dispatch: vi.fn() as never,
      getState: () => storeState as never,
      saveUpdatedBlockToDB: vi.fn().mockResolvedValue(undefined),
      saveUpdatesToDB: vi.fn().mockResolvedValue(undefined),
      assistantMsgId: 'm-1',
      topicId: 'topic-1',
      executionState,
      throttledBlockUpdate: (id: string, blockUpdate: any, mirrorEligible?: boolean) =>
        scheduler.schedule(id, blockUpdate, mirrorEligible === true),
      flushAllThrottledUpdates: () => scheduler.flushAll(),
      cancelThrottledBlockUpdate: (id: string) => scheduler.cancel(id),
      drainMirrors: () => scheduler.drainMirrors()
    })

    // Text/thinking deltas are content-only by construction: exempt.
    manager.smartBlockUpdate('b-text', { content: 'text-delta' }, MessageBlockType.MAIN_TEXT)
    expect(mocks.updateSingleBlock).toHaveBeenLastCalledWith(
      'b-text',
      { content: 'text-delta' },
      undefined,
      undefined,
      { topicId: 'topic-1', branchId: 'br-1' },
      { contentMirror: true }
    )

    // Tool argument streaming reaches the ordinary persisting path (Main
    // stamps and returns its effects) instead of a rejected mirror write.
    manager.smartBlockUpdate(
      'b-tool',
      { status: MessageBlockStatus.PENDING, metadata: { rawMcpToolResponse: {} } },
      MessageBlockType.TOOL
    )
    expect(mocks.updateSingleBlock).toHaveBeenLastCalledWith(
      'b-tool',
      { status: MessageBlockStatus.PENDING, metadata: { rawMcpToolResponse: {} } },
      undefined,
      undefined,
      { topicId: 'topic-1', branchId: 'br-1' },
      undefined
    )

    // A structurally significant patch on an eligible type (not content-only)
    // is not exempt either.
    manager.smartBlockUpdate(
      'b-text',
      { content: 'text-delta', metadata: { any: 1 } } as never,
      MessageBlockType.MAIN_TEXT
    )
    // The same-block structural patch is queued behind the still-in-flight
    // leading text write by the singleflight chain. Wait for that chain to
    // release its next snapshot before asserting the ordinary write route.
    await flushMicrotasks()
    expect(mocks.updateSingleBlock).toHaveBeenLastCalledWith(
      'b-text',
      { content: 'text-delta', metadata: { any: 1 } },
      undefined,
      undefined,
      { topicId: 'topic-1', branchId: 'br-1' },
      undefined
    )
    scheduler.dispose()
  })

  it('terminal atomic save never carries a content-mirror exemption', async () => {
    const { saveFinalMessageAndBlocksAtomically } = await import('../messageThunk')
    const finalAck = { affectedFileIds: [], remainingReferenceCounts: {} }
    mocks.updateMessageAndBlocks.mockResolvedValue(finalAck)

    const response = await saveFinalMessageAndBlocksAtomically('topic-1', 'm-1', { id: 'm-1' }, [block('b1')])

    expect(mocks.updateMessageAndBlocks).toHaveBeenCalledTimes(1)
    const args = mocks.updateMessageAndBlocks.mock.calls[0] as unknown[]
    // The terminal checkpoint is an ordinary atomic mutation: no post-persist
    // hook is invented here and no mirror exemption rides the request.
    expect(args[6]).toBeUndefined()
    expect(args[7]).toBeUndefined()
    expect(JSON.stringify(args)).not.toContain('contentMirror')
    expect(response).toEqual(finalAck)
  })
})
