/**
 * Overlay delta propagation + subscription lifecycle for the accepted context
 * presentation.
 *
 * Real presentation hook + real shared derivation + real overlay registry +
 * real history-estimate session; only the closure read (`useContextClosure`)
 * and the two token estimators are injected. The only other seam is a
 * test-level wrapper around the registry's subscribe/unsubscribe pair, which
 * records the subscription lifecycle without instrumenting production code.
 *
 * Proves the propagation boundary:
 *
 * - a content-only delta from an execution outside the accepted message roster
 *   never rebuilds the shared derivation nor re-runs the estimate pass — the
 *   registry composes an accepted member body (non-empty overlay) and answers
 *   with the same composed map while those bodies do not move;
 * - a delta on a block outside the accepted roster (even when the same
 *   execution carries an accepted member body) never rebuilds them either;
 * - a delta that changes an accepted member body updates the composed body
 *   and re-estimates only the affected message;
 * - a structural change (new accepted closure: counts + member roster) still
 *   takes the full path.
 *
 * And proves the subscription lifecycle: one stable subscription per route
 * across notify/render cycles (the composed map, and therefore the derived
 * presentation, survives them), with an explicit teardown of the old route and
 * a fresh subscribe when the route changes.
 *
 * Evidence is call-count and reference identity only — no timing claim. The
 * history session's own reuse granularity is proven in
 * `usePromptTokenEstimate.session.test.ts`; here the composed snapshot
 * identity decides whether the Inputbar estimate pass runs at all.
 */
import { configureStore } from '@reduxjs/toolkit'
import type * as ExecutionOverlayRegistryModule from '@renderer/services/executionOverlayRegistry'
import {
  getExecutionOverlayDiagnostics,
  registerExecutionOverlay,
  resetExecutionOverlayForTests,
  routeKeyForExecutionOverlay
} from '@renderer/services/executionOverlayRegistry'
import type { EstimateHistoryMessageFn } from '@renderer/services/historyTokenEstimateSession'
import messageBlocksReducer from '@renderer/store/messageBlock'
import { MessageBlockType } from '@renderer/types/newMessage'
import type { FetchContextClosureResponse } from '@shared/chatDb'
import { act, renderHook } from '@testing-library/react'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  closure: null as unknown,
  loadedByTopic: new Map<string, unknown[]>(),
  branchId: null as string | null
}))

/** Route keys handed to the registry by the subscription path, in call order. */
const overlayCalls = vi.hoisted(() => ({
  subscribes: [] as string[],
  unsubscribes: [] as string[]
}))

// Test-level subscription observation: the registry module stays the real
// implementation (composition, caching, retention, and cleanup untouched); only
// the subscribe/unsubscribe pair is recorded. No production instrumentation.
vi.mock('@renderer/services/executionOverlayRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof ExecutionOverlayRegistryModule>()
  return {
    ...actual,
    subscribeExecutionOverlay: (routeKey: string, listener: () => void) => {
      overlayCalls.subscribes.push(routeKey)
      const release = actual.subscribeExecutionOverlay(routeKey, listener)
      let released = false
      return () => {
        if (released) return
        released = true
        overlayCalls.unsubscribes.push(routeKey)
        release()
      }
    }
  }
})

// Identity-only closure input (the real hook owns cache/freshness/acceptance;
// this suite drives accepted-closure replacement through the hoisted value).
vi.mock('@renderer/hooks/useContextClosure', () => ({
  useContextClosure: () => ({ closure: hoisted.closure, loading: false })
}))

vi.mock('@renderer/hooks/useMessageOperations', () => ({
  useLoadedTopicMessages: (topicId: string) => hoisted.loadedByTopic.get(topicId) ?? []
}))

const { useContextPresentation } = await import('../useContextPresentation')
const { usePromptTokenEstimate } = await import('../../pages/home/Inputbar/hooks/usePromptTokenEstimate')

const TOPIC = 't-overlay-propagation'
const ANCHOR = 'u1'
const TS = '2026-06-01T00:00:00.000Z'

const ASSISTANT = {
  id: 'asst-1',
  name: 'asst',
  prompt: '',
  settings: { contextCount: 10, contextWindowAnchor: { [TOPIC]: { kind: 'active', groupKey: ANCHOR } } }
} as any

// Stable hook inputs: a new array/string each render would re-run the estimate
// effect by itself and hide the propagation fact under test.
const STABLE_FILES: any[] = []
const STABLE_TEXT = 'draft'

interface EstimateRecord {
  messageId: string
  content: string
}

const estimates: EstimateRecord[] = []
let draftPasses = 0

/** Per-message estimator: records the exact snapshot-closed body it was given. */
const estimateHistoryMessage: EstimateHistoryMessageFn = (message, options) => {
  const snapshot = options.snapshotBlocks
  const blockIds = (message.blocks ?? []).slice()
  estimates.push({
    messageId: message.id,
    content: blockIds.map((id) => (snapshot?.get(id) as { content?: string } | undefined)?.content ?? '').join('')
  })
  return Promise.resolve(blockIds.length)
}

/** Draft estimator: one call == one history+draft estimate pass. */
const estimateDraft = () => {
  draftPasses += 1
  return Promise.resolve({ textTokens: 0, imageTokens: 0, fileTokens: 0, totalTokens: 0 })
}

function makeClosure(
  rows: Array<{ id: string; role: 'user' | 'assistant'; body: string }>,
  counts: { total: number; selected: number }
): FetchContextClosureResponse {
  const messages = rows.map((row, index) => ({
    id: row.id,
    role: row.role,
    topicId: TOPIC,
    blocks: [`${row.id}-block`],
    createdAt: TS,
    status: 'success',
    ...(row.role === 'assistant' ? { askId: rows[index - 1]?.id } : {})
  }))
  const blocks = rows.map((row) => ({
    id: `${row.id}-block`,
    messageId: row.id,
    type: MessageBlockType.MAIN_TEXT,
    content: row.body,
    status: 'success'
  }))
  return {
    messages,
    blocks,
    closure: {
      completeness: 'context-closure',
      topicId: TOPIC,
      anchorGroupKey: ANCHOR,
      firstMessageId: rows[0]?.id ?? null,
      lastMessageId: rows[rows.length - 1]?.id ?? null,
      returnedCount: rows.length,
      totalTurnCount: counts.total,
      selectedTurnCount: counts.selected,
      foldedMessageIds: [],
      boundaryMessageId: null
    }
  } as any
}

const twoMessageClosure = () =>
  makeClosure(
    [
      { id: 'u1', role: 'user', body: 'question' },
      { id: 'a1', role: 'assistant', body: 'closure-body' }
    ],
    { total: 1, selected: 1 }
  )

const fourMessageClosure = () =>
  makeClosure(
    [
      { id: 'u1', role: 'user', body: 'question' },
      { id: 'a1', role: 'assistant', body: 'closure-body' },
      { id: 'u2', role: 'user', body: 'follow-up' },
      { id: 'a2', role: 'assistant', body: 'second-body' }
    ],
    { total: 2, selected: 2 }
  )

function makeStore() {
  return configureStore({ reducer: { messageBlocks: messageBlocksReducer } })
}

let store: ReturnType<typeof makeStore>

const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>

/** Production wiring: one accepted presentation, Inputbar estimate on top of it. */
function usePresentationWithEstimate() {
  const topicMessages = (hoisted.loadedByTopic.get(TOPIC) ?? []) as any[]
  const branchId = hoisted.branchId
  const { sharedContextInfo } = useContextPresentation({
    topicId: TOPIC,
    anchorGroupKey: ANCHOR,
    branchId,
    topicMessages,
    assistant: ASSISTANT
  })
  const estimateTokenCount = usePromptTokenEstimate({
    assistant: ASSISTANT,
    tokenEstimationMessages: sharedContextInfo.tokenEstimationMessages,
    blockSnapshot: sharedContextInfo.blockSnapshot,
    text: STABLE_TEXT,
    files: STABLE_FILES,
    routeIdentity: { topicId: TOPIC, branchId, anchorGroupKey: sharedContextInfo.anchorGroupKey },
    estimateHistoryMessage,
    estimateDraft
  })
  return { info: sharedContextInfo, estimateTokenCount }
}

/** Deterministic debounce advance (fake timers): one quiet estimate pass. */
async function settle(ms = 260) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
    }
  })
}

/** Rendered instances, unmounted explicitly so no subscription or entry survives a case. */
const rendered: Array<{ unmount: () => void }> = []

const renderPresentation = () => {
  const instance = renderHook(() => usePresentationWithEstimate(), { wrapper })
  rendered.push(instance)
  return instance
}

function mainTextBlock(id: string, messageId: string, content: string): any {
  return { id, messageId, type: MessageBlockType.MAIN_TEXT, content, status: 'streaming' }
}

/** Route-scoped live execution whose snapshot supplier is driven by this suite. */
function registerLiveExecution(messageId: string, snapshot: () => { blocks: any[] }) {
  return registerExecutionOverlay({ topicId: TOPIC, route: null, messageId, snapshot })
}

describe('accepted context presentation: overlay delta propagation boundary', () => {
  beforeEach(() => {
    // Module-level registry state is shared by the whole file: every case starts
    // from no entries, no listeners, and no composed cache.
    resetExecutionOverlayForTests()
    overlayCalls.subscribes.length = 0
    overlayCalls.unsubscribes.length = 0
    vi.useFakeTimers()
    hoisted.closure = twoMessageClosure()
    hoisted.branchId = null
    hoisted.loadedByTopic.clear()
    hoisted.loadedByTopic.set(TOPIC, [
      { id: 'u1', role: 'user', topicId: TOPIC, blocks: ['u1-block'], createdAt: TS, status: 'success' },
      {
        id: 'a1',
        role: 'assistant',
        askId: 'u1',
        topicId: TOPIC,
        blocks: ['a1-block'],
        createdAt: TS,
        status: 'success'
      }
    ])
    estimates.length = 0
    draftPasses = 0
    store = makeStore()
  })

  afterEach(() => {
    // Strict teardown: unmount every rendered hook (dropping its subscription
    // and the UI-held snapshot), then reset the shared registry module so no
    // live entry, listener, version, or composed cache crosses into the next case.
    for (const instance of rendered.splice(0)) {
      instance.unmount()
    }
    resetExecutionOverlayForTests()
    overlayCalls.subscribes.length = 0
    overlayCalls.unsubscribes.length = 0
    vi.useRealTimers()
  })

  it('content-only delta from an execution outside the accepted message roster rebuilds nothing', async () => {
    const { result } = renderPresentation()
    await settle()
    expect(estimates.map((record) => record.messageId)).toEqual(['u1', 'a1'])
    expect(draftPasses).toBe(1)

    // The execution belongs to a message the accepted roster does not list, yet
    // its snapshot carries an accepted member body with a fixed reference — so
    // every delta composes through the registry's non-empty path, never through
    // the empty-overlay shortcut, while only the non-member body moves.
    const memberBody = mainTextBlock('a1-block', 'a1', 'live-body')
    let sideContent = 'live-side-1'
    const handle = registerLiveExecution('a2', () => ({
      blocks: [memberBody, mainTextBlock('a2-block', 'a2', sideContent)]
    }))
    act(() => {
      handle.notifyDelta()
    })
    await settle()

    // The overlay is genuinely in effect: the accepted member body is composed
    // into the snapshot (non-empty composed map).
    const overlaidInfo = result.current.info
    const overlaidSnapshot = overlaidInfo.blockSnapshot
    expect((overlaidSnapshot.get('a1-block') as any)?.content).toBe('live-body')
    const estimatesAfterOverlay = estimates.length
    const draftsAfterOverlay = draftPasses

    // Later deltas move only the non-member block.
    sideContent = 'live-side-2'
    act(() => {
      handle.notifyDelta()
    })
    sideContent = 'live-side-3'
    act(() => {
      handle.notifyDelta()
    })
    await settle()

    expect(result.current.info).toBe(overlaidInfo)
    expect(result.current.info.blockSnapshot).toBe(overlaidSnapshot)
    expect(result.current.info.tokenEstimationMessages).toBe(overlaidInfo.tokenEstimationMessages)
    expect(estimates.length).toBe(estimatesAfterOverlay)
    expect(draftPasses).toBe(draftsAfterOverlay)
    act(() => {
      handle.dispose()
    })
  })

  it('delta on a block outside the accepted roster keeps the presentation and the estimate pass stable', async () => {
    const { result } = renderPresentation()
    await settle()
    const acceptedInfo = result.current.info

    // The execution carries an accepted member body (fixed reference) plus a
    // streaming block the closure roster does not list.
    const memberBody = mainTextBlock('a1-block', 'a1', 'live-body')
    let streamSideBlock: any = { id: 'a1-thinking', messageId: 'a1', type: MessageBlockType.THINKING, content: 't1' }
    const handle = registerLiveExecution('a1', () => ({ blocks: [memberBody, streamSideBlock] }))

    act(() => {
      handle.notifyDelta()
    })
    await settle()
    // The accepted member body is genuinely overlaid: this is a real change.
    expect(result.current.info).not.toBe(acceptedInfo)
    expect((result.current.info.blockSnapshot.get('a1-block') as any)?.content).toBe('live-body')
    const overlaidInfo = result.current.info
    const overlaidSnapshot = overlaidInfo.blockSnapshot
    const estimatesAfterOverlay = estimates.length
    const draftsAfterOverlay = draftPasses

    // Later deltas move only the non-member block.
    streamSideBlock = { ...streamSideBlock, content: 't2' }
    act(() => {
      handle.notifyDelta()
    })
    streamSideBlock = { ...streamSideBlock, content: 't3' }
    act(() => {
      handle.notifyDelta()
    })
    await settle()

    expect(result.current.info).toBe(overlaidInfo)
    expect(result.current.info.blockSnapshot).toBe(overlaidSnapshot)
    expect(result.current.info.tokenEstimationMessages).toBe(overlaidInfo.tokenEstimationMessages)
    expect(estimates.length).toBe(estimatesAfterOverlay)
    expect(draftPasses).toBe(draftsAfterOverlay)
    act(() => {
      handle.dispose()
    })
  })

  it('delta on an accepted member body updates the body and re-estimates only that message', async () => {
    const { result } = renderPresentation()
    await settle()

    let memberBody = mainTextBlock('a1-block', 'a1', 'live-body')
    const handle = registerLiveExecution('a1', () => ({ blocks: [memberBody] }))
    act(() => {
      handle.notifyDelta()
    })
    await settle()
    const overlaidInfo = result.current.info
    const estimatesBefore = estimates.length

    memberBody = mainTextBlock('a1-block', 'a1', 'live-body-2')
    act(() => {
      handle.notifyDelta()
    })
    await settle()

    expect(result.current.info).not.toBe(overlaidInfo)
    expect((result.current.info.blockSnapshot.get('a1-block') as any)?.content).toBe('live-body-2')
    const newEstimates = estimates.slice(estimatesBefore)
    expect(newEstimates.map((record) => record.messageId)).toEqual(['a1'])
    expect(newEstimates[0].content).toBe('live-body-2')
    act(() => {
      handle.dispose()
    })
  })

  it('structural change (new accepted closure: counts and member roster) takes the full path', async () => {
    const { result, rerender } = renderPresentation()
    await settle()
    const acceptedInfo = result.current.info
    expect(acceptedInfo.contextCount).toEqual({ current: 1, max: 1 })
    const estimatesBefore = estimates.length

    hoisted.closure = fourMessageClosure()
    rerender()
    await settle()

    expect(result.current.info).not.toBe(acceptedInfo)
    expect(result.current.info.contextCount).toEqual({ current: 2, max: 2 })
    expect(result.current.info.blockSnapshot.has('a2-block')).toBe(true)
    const newEstimates = estimates.slice(estimatesBefore)
    expect(newEstimates.map((record) => record.messageId).sort()).toEqual(['a1', 'a2', 'u1', 'u2'])
  })

  it('subscription: one stable identity per route across notify/render cycles, explicit re-subscribe on route change', async () => {
    const { result, rerender } = renderPresentation()
    await settle()

    const routeKey = routeKeyForExecutionOverlay(TOPIC, null)
    // Mount subscribes exactly once and holds one route.
    expect(overlayCalls.subscribes).toEqual([routeKey])
    expect(overlayCalls.unsubscribes).toEqual([])
    expect(getExecutionOverlayDiagnostics().subscribedRouteCount).toBe(1)

    const memberBody = mainTextBlock('a1-block', 'a1', 'live-body')
    const handle = registerLiveExecution('a1', () => ({ blocks: [memberBody] }))
    act(() => {
      handle.notifyDelta()
    })
    await settle()
    const composedSnapshot = result.current.info.blockSnapshot
    const composedInfo = result.current.info

    // A second delta re-renders the hook through the version subscription.
    act(() => {
      handle.notifyDelta()
    })
    await settle()

    // No teardown happened across those render cycles, and the route's composed
    // cache was not dropped: the composed snapshot, and therefore the derived
    // presentation, keeps its reference. A re-subscribe here would have cleared
    // the composed cache and produced a new map with identical bodies.
    expect(result.current.info).toBe(composedInfo)
    expect(result.current.info.blockSnapshot).toBe(composedSnapshot)
    expect(overlayCalls.subscribes).toEqual([routeKey])
    expect(overlayCalls.unsubscribes).toEqual([])
    expect(getExecutionOverlayDiagnostics().subscribedRouteCount).toBe(1)

    // Route change: the old route is torn down exactly once and the new route
    // subscribes exactly once.
    hoisted.branchId = 'branch-b'
    rerender()
    await settle()
    const nextRouteKey = routeKeyForExecutionOverlay(TOPIC, 'branch-b')
    expect(overlayCalls.unsubscribes).toEqual([routeKey])
    expect(overlayCalls.subscribes).toEqual([routeKey, nextRouteKey])
    expect(getExecutionOverlayDiagnostics().subscribedRouteCount).toBe(1)
    // The old route's execution no longer reaches this route: the presentation
    // falls back to the accepted closure bodies.
    expect((result.current.info.blockSnapshot.get('a1-block') as any)?.content).toBe('closure-body')
    act(() => {
      handle.dispose()
    })
  })
})
