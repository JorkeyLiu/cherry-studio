import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus, UserMessageStatus } from '@renderer/types/newMessage'
import { describe, expect, it, vi } from 'vitest'

import {
  applyFlowScroll,
  type BootstrapDecisionInput,
  canHandleUserViewportScroll,
  chooseNavigationWindow,
  computeFlowMessageScrollTop,
  computeRestoreMessageScrollTop,
  type MessageNavigationIntent,
  planSearchMatchScroll,
  resolveAdjacentUserMessage,
  resolveBootstrapDecision,
  resolveFlowScrollTarget,
  resolveMessageNavigation,
  resolveMessageRowIdForNode,
  resolveUnobscuredReadingBand,
  runMessageNavigationTransaction,
  SEARCH_MATCH_ANIMATION_MIN_DISTANCE_PX,
  SEARCH_MATCH_READING_PADDING_PX,
  shouldPersistNavigationResult
} from '../messageNavigation'
import { ensureMessageLoaded } from '../messageNavigationLoader'
import {
  createLatestMessageWindow,
  createOldestMessageWindow,
  createTargetMessageWindow,
  derivePaginationWindow,
  type MessageWindow
} from '../messageWindow'

const message = (id: string, role: Message['role'] = 'user', askId?: string): Message => ({
  id,
  role,
  askId,
  assistantId: 'assistant',
  topicId: 'topic',
  createdAt: '2026-07-19T00:00:00.000Z',
  status: role === 'user' ? UserMessageStatus.SUCCESS : AssistantMessageStatus.SUCCESS,
  blocks: []
})

const messages = Array.from({ length: 60 }, (_, index) => message(`m${index}`))

const transaction = (intent: MessageNavigationIntent, options: { hidden?: boolean; current?: () => boolean } = {}) => {
  let effectiveWindow: MessageWindow = createTargetMessageWindow(messages, 'm10', 10, 19)
  let hidden = options.hidden ?? false
  const applyWindow = vi.fn(async (_token, window: MessageWindow) => {
    effectiveWindow = window
    return true
  })
  const scrollCalls: Array<{ resolved: { kind: string }; top?: number }> = []
  // 5000px of scroll travel (clientHeight 0): the promised targets are the
  // container's own numbers, not a second formula.
  const flowContainer = { scrollHeight: 5000, clientHeight: 0, scrollTop: 0, scrollTo: vi.fn() }
  const scroll = vi.fn((resolved) => {
    const scrollTarget = resolveFlowScrollTarget(resolved, flowContainer)
    scrollCalls.push({ resolved, top: scrollTarget?.top })
    return 'success' as const
  })
  const cancelLoadsAndTimers = vi.fn()
  const revealTarget = vi.fn(async () => {
    hidden = false
  })
  const finish = vi.fn()
  const cancel = vi.fn()

  const result = runMessageNavigationTransaction(intent, {
    begin: vi.fn(async () => true),
    isCurrent: options.current ?? (() => true),
    cancelLoadsAndTimers,
    resolve: (requested) => resolveMessageNavigation(messages, requested),
    prepareWindow: (resolved) => chooseNavigationWindow(messages, effectiveWindow, resolved, 10),
    applyWindow,
    getTargetStatus: (targetId) =>
      hidden ? 'hidden' : effectiveWindow.displayMessages.some((m) => m.id === targetId) ? 'visible' : 'missing',
    revealTarget,
    settleDom: async () => {},
    beginProgrammaticScroll: async () => true,
    scroll,
    finish,
    cancel
  })

  return { result, applyWindow, scroll, scrollCalls, cancelLoadsAndTimers, revealTarget, finish, cancel }
}

describe('message navigation transaction', () => {
  it('jumps from an older window to a newer target with one target window, without progressive loading', async () => {
    const olderWindow = createTargetMessageWindow(messages, 'm10', 10, 19)
    const resolved = resolveMessageNavigation(messages, { kind: 'message', targetId: 'm50', source: 'event' })!
    const window = chooseNavigationWindow(messages, olderWindow, resolved, 20)!

    expect(window.displayMessages.some((item) => item.id === 'm50')).toBe(true)
    expect(window.range).toEqual({ oldestGroupIndex: 30, newestGroupIndex: 59 })

    const run = transaction({ kind: 'message', targetId: 'm50', source: 'event' })
    expect(await run.result).toBe('success')
    expect(run.applyWindow).toHaveBeenCalledOnce()
    expect(run.cancelLoadsAndTimers).toHaveBeenCalledTimes(2)
    expect(run.scroll).toHaveBeenCalledOnce()
  })

  it('creates the same target window for reverse navigation and saved restoration', () => {
    const current = createTargetMessageWindow(messages, 'm50', 10, 19)
    const event = resolveMessageNavigation(messages, { kind: 'message', targetId: 'm5', source: 'event' })!
    const restore = resolveMessageNavigation(messages, { kind: 'message', targetId: 'm5', source: 'restore' })!

    expect(chooseNavigationWindow(messages, current, event, 20)).toEqual(
      chooseNavigationWindow(messages, current, restore, 20)
    )
  })

  it('keeps the current window when the target is already rendered', () => {
    const current = createTargetMessageWindow(messages, 'm30', 10, 19)
    const resolved = resolveMessageNavigation(messages, { kind: 'message', targetId: 'm31', source: 'event' })!

    expect(chooseNavigationWindow(messages, current, resolved, 20)).toBeNull()
  })

  it('reveals a folded target before scrolling', async () => {
    const run = transaction({ kind: 'message', targetId: 'm20', source: 'group' }, { hidden: true })

    expect(await run.result).toBe('success')
    expect(run.revealTarget).toHaveBeenCalledWith('m20')
    expect(run.scroll).toHaveBeenCalledOnce()
  })

  it('stops a stale navigation after an awaited stage', async () => {
    let checks = 0
    const run = transaction({ kind: 'message', targetId: 'm20', source: 'event' }, { current: () => ++checks < 3 })

    expect(await run.result).toBe('cancelled')
    expect(run.scroll).not.toHaveBeenCalled()
  })

  it('isolates pending intents to the messages supplied by the current topic', () => {
    expect(
      resolveMessageNavigation(messages, { kind: 'message', targetId: 'other-topic', source: 'pending' })
    ).toBeNull()
  })

  it('suppresses loaders and position saving during window and programmatic navigation scrolls', () => {
    expect(
      canHandleUserViewportScroll({
        navigation: {
          generation: 1,
          token: {},
          targetId: 'm20',
          source: 'event',
          alignment: 'start',
          phase: 'preparing'
        },
        scrollMode: 'user'
      })
    ).toBe(false)
    expect(
      canHandleUserViewportScroll({
        navigation: {
          generation: 1,
          token: null,
          targetId: null,
          source: null,
          alignment: 'start',
          phase: 'idle'
        },
        scrollMode: 'programmatic'
      })
    ).toBe(false)
  })

  it('resolves and executes the top intent through the transaction (oldest window)', async () => {
    const olderWindow = createTargetMessageWindow(messages, 'm10', 10, 19)
    const resolved = resolveMessageNavigation(messages, { kind: 'top', source: 'imperative' })!
    expect(resolved).toEqual({ kind: 'top' })

    const window = chooseNavigationWindow(messages, olderWindow, resolved, 10)!
    expect(window.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 9 })
    expect(window.edge).toBe('fixed')

    const run = transaction({ kind: 'top', source: 'imperative' })
    expect(await run.result).toBe('success')
    expect(run.applyWindow).toHaveBeenCalledOnce()
    expect(run.scroll).toHaveBeenCalledOnce()
  })

  it('resolves and executes the bottom intent with imperative source through the transaction', async () => {
    const olderWindow = createTargetMessageWindow(messages, 'm10', 10, 19)
    const resolved = resolveMessageNavigation(messages, { kind: 'bottom', source: 'imperative' })!
    expect(resolved).toEqual({ kind: 'bottom' })

    const window = chooseNavigationWindow(messages, olderWindow, resolved, 10)!
    expect(window.edge).toBe('latest')

    const run = transaction({ kind: 'bottom', source: 'imperative' })
    expect(await run.result).toBe('success')
    expect(run.applyWindow).toHaveBeenCalledOnce()
    expect(run.scroll).toHaveBeenCalledOnce()
  })

  it('top intent creates an oldest window that includes the very first group', () => {
    const window = createOldestMessageWindow(messages, 10)
    expect(window.range?.oldestGroupIndex).toBe(0)
    expect(window.displayMessages.some((m) => m.id === 'm0')).toBe(true)
    expect(window.hasMoreOlder).toBe(false)
    expect(window.hasMoreNewer).toBe(true)
  })

  it('bottom intent from imperative source produces the same window as from restore source', () => {
    const olderWindow = createTargetMessageWindow(messages, 'm10', 10, 19)
    const imperative = resolveMessageNavigation(messages, { kind: 'bottom', source: 'imperative' })!
    const restore = resolveMessageNavigation(messages, { kind: 'bottom', source: 'restore' })!

    expect(chooseNavigationWindow(messages, olderWindow, imperative, 20)).toEqual(
      chooseNavigationWindow(messages, olderWindow, restore, 20)
    )
  })

  it('top intent cancels stale navigation after window switch', async () => {
    let checks = 0
    const run = transaction({ kind: 'top', source: 'imperative' }, { current: () => ++checks < 3 })

    expect(await run.result).toBe('cancelled')
    expect(run.scroll).not.toHaveBeenCalled()
  })

  it('scroll adapter: top intent produces the oldest-edge scrollTop of 0', async () => {
    const run = transaction({ kind: 'top', source: 'imperative' })
    expect(await run.result).toBe('success')
    expect(run.scrollCalls).toHaveLength(1)
    expect(run.scrollCalls[0].resolved.kind).toBe('top')
    expect(run.scrollCalls[0].top).toBe(0)
  })

  it('scroll adapter: bottom intent produces the newest-edge scrollTop (full travel)', async () => {
    const run = transaction({ kind: 'bottom', source: 'imperative' })
    expect(await run.result).toBe('success')
    expect(run.scrollCalls).toHaveLength(1)
    expect(run.scrollCalls[0].resolved.kind).toBe('bottom')
    expect(run.scrollCalls[0].top).toBe(5000)
  })
})

describe('resolveFlowScrollTarget', () => {
  // 4000px of scroll travel (4800px of content in an 800px viewport).
  const container = { scrollHeight: 4800, clientHeight: 800, scrollTop: 0, scrollTo: vi.fn() }

  it('returns { top: 0 } for top kind (oldest edge)', () => {
    const target = resolveFlowScrollTarget({ kind: 'top' }, container)
    expect(target).toEqual({ top: 0 })
  })

  it('returns { top: travel } for bottom kind (newest edge)', () => {
    const target = resolveFlowScrollTarget({ kind: 'bottom' }, container)
    expect(target).toEqual({ top: 4000 })
  })

  it('returns { top: <value> } for scrollTop kind, clamped into the real range', () => {
    expect(resolveFlowScrollTarget({ kind: 'scrollTop', scrollTop: 1500 }, container)).toEqual({ top: 1500 })
    expect(resolveFlowScrollTarget({ kind: 'scrollTop', scrollTop: 9000 }, container)).toEqual({ top: 4000 })
    expect(resolveFlowScrollTarget({ kind: 'scrollTop', scrollTop: -1500 }, container)).toEqual({ top: 0 })
  })

  it('returns null for message kind (requires DOM element lookup)', () => {
    const target = resolveFlowScrollTarget({ kind: 'message', targetId: 'm1', alignment: 'start' }, container)
    expect(target).toBeNull()
  })

  it('handles a zero-travel container gracefully (top and bottom both 0)', () => {
    const flat = { scrollHeight: 800, clientHeight: 800, scrollTop: 0, scrollTo: vi.fn() }
    expect(resolveFlowScrollTarget({ kind: 'top' }, flat)).toEqual({ top: 0 })
    expect(resolveFlowScrollTarget({ kind: 'bottom' }, flat)).toEqual({ top: 0 })
  })
})

describe('applyFlowScroll — production scroll adapter', () => {
  const makeContainer = (scrollHeight = 4000) => ({
    scrollHeight,
    clientHeight: 800,
    scrollTop: 0,
    scrollTo: vi.fn()
  })

  it('top: calls container.scrollTo with the oldest edge (0)', () => {
    const container = makeContainer(5000)
    expect(applyFlowScroll({ kind: 'top' }, container, vi.fn())).toBe('success')
    expect(container.scrollTo).toHaveBeenCalledOnce()
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 0 })
  })

  it('bottom: calls container.scrollTo with the container travel (scrollHeight - clientHeight)', () => {
    const container = makeContainer(5000)
    expect(applyFlowScroll({ kind: 'bottom' }, container, vi.fn())).toBe('success')
    expect(container.scrollTo).toHaveBeenCalledOnce()
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 5000 - 800 })
  })

  it('scrollTop: passes a reachable position through and clamps the rest', () => {
    const container = makeContainer(5000)
    expect(applyFlowScroll({ kind: 'scrollTop', scrollTop: 1800 }, container, vi.fn())).toBe('success')
    expect(container.scrollTo).toHaveBeenCalledOnce()
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 1800 })
    const beyond = makeContainer(5000)
    expect(applyFlowScroll({ kind: 'scrollTop', scrollTop: 9000 }, beyond, vi.fn())).toBe('success')
    expect(beyond.scrollTo).toHaveBeenCalledWith({ top: 5000 - 800 })
  })

  it('message: delegates to scrollElementIntoView callback with targetId and alignment', () => {
    const container = makeContainer()
    const scrollIntoView = vi.fn(() => 'success' as const)
    expect(
      applyFlowScroll({ kind: 'message', targetId: 'msg-42', alignment: 'center' }, container, scrollIntoView)
    ).toBe('success')
    expect(container.scrollTo).not.toHaveBeenCalled()
    expect(scrollIntoView).toHaveBeenCalledOnce()
    expect(scrollIntoView).toHaveBeenCalledWith('msg-42', 'center')
  })

  it('message: default alignment is start when not specified in resolved', () => {
    const scrollIntoView = vi.fn(() => 'success' as const)
    expect(
      applyFlowScroll({ kind: 'message', targetId: 'msg-10', alignment: 'start' }, makeContainer(), scrollIntoView)
    ).toBe('success')
    expect(scrollIntoView).toHaveBeenCalledWith('msg-10', 'start')
  })

  it('message: propagates not-found when the row callback reports missing target', () => {
    const container = makeContainer()
    const scrollIntoView = vi.fn(() => 'not-found' as const)
    expect(
      applyFlowScroll({ kind: 'message', targetId: 'msg-missing', alignment: 'start' }, container, scrollIntoView)
    ).toBe('not-found')
    expect(container.scrollTo).not.toHaveBeenCalled()
  })

  it('message: propagates cancelled when the row callback reports currency refusal', () => {
    const container = makeContainer()
    const scrollIntoView = vi.fn(() => 'cancelled' as const)
    expect(
      applyFlowScroll({ kind: 'message', targetId: 'msg-stale', alignment: 'start' }, container, scrollIntoView)
    ).toBe('cancelled')
  })

  it('null container: cancelled for top (no scrollTo, no scrollIntoView)', () => {
    const scrollIntoView = vi.fn()
    expect(applyFlowScroll({ kind: 'top' }, null, scrollIntoView)).toBe('cancelled')
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('undefined container: cancelled for bottom', () => {
    const scrollIntoView = vi.fn()
    expect(applyFlowScroll({ kind: 'bottom' }, undefined, scrollIntoView)).toBe('cancelled')
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('null container with message kind: still calls scrollElementIntoView', () => {
    const scrollIntoView = vi.fn(() => 'success' as const)
    expect(applyFlowScroll({ kind: 'message', targetId: 'msg-5', alignment: 'end' }, null, scrollIntoView)).toBe(
      'success'
    )
    expect(scrollIntoView).toHaveBeenCalledWith('msg-5', 'end')
  })

  it('top with a zero-travel container: calls scrollTo with 0', () => {
    const container = makeContainer(0)
    expect(applyFlowScroll({ kind: 'top' }, container, vi.fn())).toBe('success')
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 0 })
  })

  it('each kind produces exactly one scrollTo or one scrollIntoView, never both', () => {
    const kinds = [
      { kind: 'top' as const },
      { kind: 'bottom' as const },
      { kind: 'scrollTop' as const, scrollTop: 100 },
      { kind: 'message' as const, targetId: 'm1', alignment: 'start' as const }
    ]

    for (const resolved of kinds) {
      const container = makeContainer()
      const scrollIntoView = vi.fn()
      applyFlowScroll(resolved, container, scrollIntoView)

      if (resolved.kind === 'message') {
        expect(container.scrollTo).not.toHaveBeenCalled()
        expect(scrollIntoView).toHaveBeenCalledOnce()
      } else {
        expect(container.scrollTo).toHaveBeenCalledOnce()
        expect(scrollIntoView).not.toHaveBeenCalled()
      }
    }
  })
})

describe('computeRestoreMessageScrollTop — saved-offset restore geometry', () => {
  // Topic away/back regression shape in normal-flow coordinates: 9426px of
  // travel, the row content offset 561px above the current top (8865) with the
  // saved stable intra-row offset -91 (row top 91px above the container top),
  // so the landing scrollTop is 8865 + 91 = 8956.
  const RESTORE = {
    elementTopWithinContainer: 8865,
    restoreOffset: -91,
    maxScrollTop: 9426
  }

  it('lands the row exactly at its saved offset', () => {
    expect(computeRestoreMessageScrollTop(RESTORE)).toBe(8956)
  })

  it('already-placed geometry is the identity (caller skips the write within 1px)', () => {
    const top = computeRestoreMessageScrollTop({ ...RESTORE, elementTopWithinContainer: 8865 })
    expect(top).not.toBeNull()
    // scrollTop 8956 already holds offset -91: |8956 - 8956| = 0, no write.
    expect(Math.abs(8956 - top!)).toBeLessThanOrEqual(1)
  })

  it('clamps beyond-oldest targets to the oldest edge (0)', () => {
    expect(computeRestoreMessageScrollTop({ ...RESTORE, elementTopWithinContainer: -10574 })).toBe(0)
  })

  it('clamps beyond-newest targets to the newest edge (maxScrollTop)', () => {
    expect(computeRestoreMessageScrollTop({ ...RESTORE, elementTopWithinContainer: 9476 })).toBe(RESTORE.maxScrollTop)
  })

  it('returns null for a missing offset (caller keeps its alignment path)', () => {
    expect(computeRestoreMessageScrollTop({ ...RESTORE, restoreOffset: null })).toBeNull()
    expect(computeRestoreMessageScrollTop({ ...RESTORE, restoreOffset: undefined })).toBeNull()
  })

  it('returns null for a non-finite offset or geometry (fail-closed)', () => {
    expect(computeRestoreMessageScrollTop({ ...RESTORE, restoreOffset: NaN })).toBeNull()
    expect(
      computeRestoreMessageScrollTop({ ...RESTORE, elementTopWithinContainer: Number.POSITIVE_INFINITY })
    ).toBeNull()
    expect(computeRestoreMessageScrollTop({ ...RESTORE, maxScrollTop: NaN })).toBeNull()
  })
})

describe('resolveMessageNavigation restore offset pass-through', () => {
  it('carries a finite restoreOffset to the resolved navigation', () => {
    const resolved = resolveMessageNavigation(messages, {
      kind: 'message',
      targetId: 'm10',
      source: 'restore',
      restoreOffset: -91
    })
    expect(resolved).toEqual({ kind: 'message', targetId: 'm10', alignment: 'start', restoreOffset: -91 })
  })

  it('normalizes a missing offset to null (explicit path unchanged)', () => {
    const resolved = resolveMessageNavigation(messages, { kind: 'message', targetId: 'm10', source: 'event' })
    expect(resolved).toEqual({ kind: 'message', targetId: 'm10', alignment: 'start', restoreOffset: null })
  })

  it('drops a non-finite offset to null (fail-closed, never NaN geometry)', () => {
    const resolved = resolveMessageNavigation(messages, {
      kind: 'message',
      targetId: 'm10',
      source: 'restore',
      restoreOffset: NaN
    })
    expect(resolved).toEqual({ kind: 'message', targetId: 'm10', alignment: 'start', restoreOffset: null })
  })
})

describe('computeFlowMessageScrollTop — explicit resident-row geometry', () => {
  // Reproduces the verified delivery defect in normal-flow coordinates: a
  // resident oldest row far ABOVE the viewport (content offset 69 of 12142px
  // travel in an 802px container) must be scrolled up to, never left at the
  // newest edge. 12142 - 12073 = 69.
  const OLDEST = {
    elementTopWithinContainer: 69,
    containerClientHeight: 802,
    elementHeight: 120,
    maxScrollTop: 12142
  }

  it('start: oldest resident row scrolls to its exact content offset (finite, positive, moved)', () => {
    const top = computeFlowMessageScrollTop({ ...OLDEST, alignment: 'start' })
    expect(top).not.toBeNull()
    expect(Number.isFinite(top!)).toBe(true)
    expect(top!).toBeGreaterThan(0)
    expect(top!).toBe(OLDEST.elementTopWithinContainer)
  })

  it('start: an offset beyond the oldest edge clamps to that edge (0)', () => {
    const top = computeFlowMessageScrollTop({
      ...OLDEST,
      alignment: 'start',
      elementTopWithinContainer: -858
    })
    expect(top).toBe(0)
  })

  it('start: mid-list row lands exactly at its content offset', () => {
    const top = computeFlowMessageScrollTop({
      elementTopWithinContainer: 6596,
      containerClientHeight: 802,
      elementHeight: 120,
      alignment: 'start',
      maxScrollTop: 12142
    })
    expect(top).toBe(6596)
  })

  it('center/end: offset by the free space around the row', () => {
    const base = {
      elementTopWithinContainer: 6596,
      containerClientHeight: 802,
      elementHeight: 120,
      maxScrollTop: 12142
    }
    expect(computeFlowMessageScrollTop({ ...base, alignment: 'center' })).toBe(6596 - (802 - 120) / 2)
    expect(computeFlowMessageScrollTop({ ...base, alignment: 'end' })).toBe(6596 - (802 - 120))
  })

  it('newest resident row clamps at the newest edge (never beyond travel)', () => {
    const top = computeFlowMessageScrollTop({
      elementTopWithinContainer: 12092,
      containerClientHeight: 802,
      elementHeight: 120,
      alignment: 'start',
      maxScrollTop: 12142
    })
    expect(top).toBe(12092)
    const belowNewest = computeFlowMessageScrollTop({
      elementTopWithinContainer: 12172,
      containerClientHeight: 802,
      elementHeight: 120,
      alignment: 'start',
      maxScrollTop: 12142
    })
    expect(belowNewest).toBe(12142)
  })

  it('non-finite input fails closed with null (caller skips the write)', () => {
    expect(computeFlowMessageScrollTop({ ...OLDEST, alignment: 'start', elementTopWithinContainer: NaN })).toBeNull()
    expect(
      computeFlowMessageScrollTop({ ...OLDEST, alignment: 'start', maxScrollTop: Number.POSITIVE_INFINITY })
    ).toBeNull()
  })
})

const baseInput: BootstrapDecisionInput = {
  phase: 'idle',
  isTopicReadBusy: false,
  topicId: 'topic-1',
  pending: null,
  savedPosition: null,
  savedRestoreHandled: false
}

describe('resolveBootstrapDecision', () => {
  it('returns wait when the window read is busy (read-busy only, never generation)', () => {
    expect(resolveBootstrapDecision({ ...baseInput, isTopicReadBusy: true })).toEqual({ action: 'wait' })
  })

  it('returns done when phase is already done', () => {
    expect(resolveBootstrapDecision({ ...baseInput, phase: 'done' })).toEqual({ action: 'done' })
  })

  it('returns wait when pending navigation is in flight', () => {
    expect(resolveBootstrapDecision({ ...baseInput, phase: 'pending-in-flight' })).toEqual({ action: 'wait' })
  })

  it('selects matching pending over saved restore', () => {
    const decision = resolveBootstrapDecision({
      ...baseInput,
      pending: { messageId: 'msg-42', topicId: 'topic-1' },
      savedPosition: { scrollTop: 100, anchorId: 'msg-5', isAtBottom: false }
    })

    expect(decision).toEqual({
      action: 'pending',
      intent: { kind: 'message', targetId: 'msg-42', source: 'pending' }
    })
  })

  it('does not consume pending for a different topic', () => {
    const decision = resolveBootstrapDecision({
      ...baseInput,
      pending: { messageId: 'msg-42', topicId: 'other-topic' },
      savedPosition: { scrollTop: 100, anchorId: 'msg-5', isAtBottom: false }
    })

    expect(decision.action).toBe('restore')
    if (decision.action === 'restore') {
      expect(decision.intent).toEqual({ kind: 'message', targetId: 'msg-5', source: 'restore', restoreOffset: null })
    }
  })

  it('passes the saved negative intra-row offset through the restore intent (no start pin)', () => {
    // Regression shape of the topic away/back duplicate write: savedOff -91
    // must ride the intent so the transaction scroll converges on the stable
    // offset instead of start-aligning the row at 0.
    const decision = resolveBootstrapDecision({
      ...baseInput,
      savedPosition: {
        scrollTop: -470,
        anchorId: 'msg-10',
        messageId: 'msg-10',
        intraRowOffset: -91,
        isAtBottom: false
      }
    })

    expect(decision).toEqual({
      action: 'restore',
      intent: { kind: 'message', targetId: 'msg-10', source: 'restore', restoreOffset: -91 }
    })
  })

  it('selects saved restore when no matching pending exists', () => {
    const decision = resolveBootstrapDecision({
      ...baseInput,
      savedPosition: { scrollTop: 50, anchorId: 'msg-10', isAtBottom: false }
    })

    expect(decision).toEqual({
      action: 'restore',
      intent: { kind: 'message', targetId: 'msg-10', source: 'restore', restoreOffset: null }
    })
  })

  it('selects bottom restore when saved position is at bottom', () => {
    const decision = resolveBootstrapDecision({
      ...baseInput,
      savedPosition: { scrollTop: 0, anchorId: null, isAtBottom: true }
    })

    expect(decision).toEqual({
      action: 'restore',
      intent: { kind: 'bottom', source: 'restore' }
    })
  })

  it('selects scrollTop restore when saved position has scrollTop but no anchor', () => {
    const decision = resolveBootstrapDecision({
      ...baseInput,
      savedPosition: { scrollTop: 350, anchorId: null, isAtBottom: false }
    })

    expect(decision).toEqual({
      action: 'restore',
      intent: { kind: 'scrollTop', scrollTop: 350, source: 'restore' }
    })
  })

  it('skips restore when already handled and falls through to done', () => {
    const decision = resolveBootstrapDecision({
      ...baseInput,
      savedPosition: { scrollTop: 100, anchorId: 'msg-5', isAtBottom: false },
      savedRestoreHandled: true
    })

    expect(decision).toEqual({ action: 'done' })
  })

  it('returns done when no pending and no saved position', () => {
    expect(resolveBootstrapDecision(baseInput)).toEqual({ action: 'done' })
  })

  it('cancelled pending allows idle phase to retry on next trigger', () => {
    // Simulate: first call selects pending → sets phase to pending-in-flight
    const first = resolveBootstrapDecision({
      ...baseInput,
      pending: { messageId: 'msg-42', topicId: 'topic-1' }
    })
    expect(first.action).toBe('pending')

    // Simulate: pending cancelled → component sets phase to 'done' (ownership terminated).
    // The pure function still handles phase='idle' → returns 'pending', but the component
    // no longer resets to 'idle' after cancellation (it sets 'done' to prevent busy-loop).
    // This test verifies the pure function contract for phase='idle':
    const afterCancel = resolveBootstrapDecision({
      ...baseInput,
      phase: 'idle',
      pending: { messageId: 'msg-42', topicId: 'topic-1' }
    })
    expect(afterCancel.action).toBe('pending')
  })

  it('new pending arriving after done is not consumed by the bootstrap', () => {
    const decision = resolveBootstrapDecision({
      ...baseInput,
      phase: 'done',
      pending: { messageId: 'msg-new', topicId: 'topic-1' }
    })

    expect(decision).toEqual({ action: 'done' })
  })

  it('pending with wrong topicId is ignored and falls through to a restore with the saved offset', () => {
    const decision = resolveBootstrapDecision({
      ...baseInput,
      pending: { messageId: 'msg-42', topicId: 'wrong-topic' },
      savedPosition: { scrollTop: 200, anchorId: 'msg-10', intraRowOffset: -40, isAtBottom: false }
    })

    expect(decision).toEqual({
      action: 'restore',
      intent: { kind: 'message', targetId: 'msg-10', source: 'restore', restoreOffset: -40 }
    })
  })

  it('read-busy completion allows pending to proceed (wait → pending on next run)', () => {
    // First call: window read busy → wait
    const readBusy = resolveBootstrapDecision({
      ...baseInput,
      isTopicReadBusy: true,
      pending: { messageId: 'msg-42', topicId: 'topic-1' }
    })
    expect(readBusy).toEqual({ action: 'wait' })

    // Read settles → pending is selected
    const readSettled = resolveBootstrapDecision({
      ...baseInput,
      isTopicReadBusy: false,
      pending: { messageId: 'msg-42', topicId: 'topic-1' }
    })
    expect(readSettled).toEqual({
      action: 'pending',
      intent: { kind: 'message', targetId: 'msg-42', source: 'pending' }
    })
  })

  it('new pending identity after done phase gets no special treatment from bootstrap (handled by NAVIGATE_TO_MESSAGE event)', () => {
    // First pending handled → phase done
    const firstDone = resolveBootstrapDecision({
      ...baseInput,
      phase: 'done',
      pending: { messageId: 'msg-old', topicId: 'topic-1' }
    })
    expect(firstDone).toEqual({ action: 'done' })

    // New pending identity arrives → bootstrap still returns done (event handler owns it)
    const newPending = resolveBootstrapDecision({
      ...baseInput,
      phase: 'done',
      pending: { messageId: 'msg-new', topicId: 'topic-1' }
    })
    expect(newPending).toEqual({ action: 'done' })
  })

  it('pending with matching topicId but any messageId is selected by bootstrap (messageId checked at handler level)', () => {
    // The bootstrap decision only checks topicId, not messageId.
    // The NAVIGATE_TO_MESSAGE handler is responsible for exact messageId matching.
    const decision = resolveBootstrapDecision({
      ...baseInput,
      pending: { messageId: 'any-message', topicId: 'topic-1' }
    })

    expect(decision).toEqual({
      action: 'pending',
      intent: { kind: 'message', targetId: 'any-message', source: 'pending' }
    })
  })
})

describe('resolveAdjacentUserMessage', () => {
  const msg = (id: string, role: Message['role'] = 'user'): Message => ({
    id,
    role,
    assistantId: 'assistant',
    topicId: 'topic',
    createdAt: '2026-07-19T00:00:00.000Z',
    status: role === 'user' ? UserMessageStatus.SUCCESS : AssistantMessageStatus.SUCCESS,
    blocks: []
  })

  it('finds next user message in a multi-model assistant topic', () => {
    const sequence: Message[] = [
      msg('u1'),
      msg('a1', 'assistant'),
      msg('a2', 'assistant'),
      msg('u2'),
      msg('a3', 'assistant'),
      msg('u3')
    ]
    expect(resolveAdjacentUserMessage(sequence, 'u1', 'newer')).toBe('u2')
    expect(resolveAdjacentUserMessage(sequence, 'u2', 'newer')).toBe('u3')
  })

  it('finds previous user message in a multi-model assistant topic', () => {
    const sequence: Message[] = [
      msg('u1'),
      msg('a1', 'assistant'),
      msg('a2', 'assistant'),
      msg('u2'),
      msg('a3', 'assistant'),
      msg('u3')
    ]
    expect(resolveAdjacentUserMessage(sequence, 'u3', 'older')).toBe('u2')
    expect(resolveAdjacentUserMessage(sequence, 'u2', 'older')).toBe('u1')
  })

  it('returns null at true first boundary (oldest user message)', () => {
    const sequence: Message[] = [msg('u1'), msg('a1', 'assistant'), msg('u2')]
    expect(resolveAdjacentUserMessage(sequence, 'u1', 'older')).toBeNull()
  })

  it('returns null at true last boundary (newest user message)', () => {
    const sequence: Message[] = [msg('u1'), msg('a1', 'assistant'), msg('u2')]
    expect(resolveAdjacentUserMessage(sequence, 'u2', 'newer')).toBeNull()
  })

  it('handles single user message topic — returns null in both directions', () => {
    const sequence: Message[] = [msg('u1'), msg('a1', 'assistant')]
    expect(resolveAdjacentUserMessage(sequence, 'u1', 'newer')).toBeNull()
    expect(resolveAdjacentUserMessage(sequence, 'u1', 'older')).toBeNull()
  })

  it('returns null when current message is not found', () => {
    const sequence: Message[] = [msg('u1'), msg('a1', 'assistant'), msg('u2')]
    expect(resolveAdjacentUserMessage(sequence, 'nonexistent', 'newer')).toBeNull()
    expect(resolveAdjacentUserMessage(sequence, 'nonexistent', 'older')).toBeNull()
  })
})

describe('navigation result contract', () => {
  it('calls cancel (not finish) when target is not found', async () => {
    const run = transaction({ kind: 'message', targetId: 'nonexistent', source: 'event' })
    expect(await run.result).toBe('not-found')
    expect(run.cancel).toHaveBeenCalled()
    expect(run.finish).not.toHaveBeenCalled()
  })

  it('does not call finish when navigation is cancelled by stale token', async () => {
    let checks = 0
    const run = transaction({ kind: 'message', targetId: 'm20', source: 'event' }, { current: () => ++checks < 2 })
    expect(await run.result).toBe('cancelled')
    expect(run.finish).not.toHaveBeenCalled()
  })

  it('returns success for all source kinds — persistence eligibility is decided by the caller', async () => {
    const intents: MessageNavigationIntent[] = [
      { kind: 'bottom', source: 'imperative' },
      { kind: 'top', source: 'imperative' },
      { kind: 'message', targetId: 'm15', source: 'imperative' },
      { kind: 'message', targetId: 'm15', source: 'event' },
      { kind: 'message', targetId: 'm15', source: 'pending' },
      { kind: 'message', targetId: 'm15', source: 'group' },
      { kind: 'message', targetId: 'm15', source: 'restore' }
    ]

    for (const intent of intents) {
      const run = transaction(intent)
      expect(await run.result).toBe('success')
      expect(run.finish).toHaveBeenCalledOnce()
    }
  })
})

describe('shouldPersistNavigationResult', () => {
  it('returns true for success', () => {
    expect(shouldPersistNavigationResult('success')).toBe(true)
  })

  it('returns false for cancelled', () => {
    expect(shouldPersistNavigationResult('cancelled')).toBe(false)
  })

  it('returns false for not-found', () => {
    expect(shouldPersistNavigationResult('not-found')).toBe(false)
  })
})

describe('transaction scroll outcome — production no-op skip contract', () => {
  const baseDeps = () => {
    const effectiveWindow = createTargetMessageWindow(messages, 'm10', 10, 19)
    return {
      begin: vi.fn(async () => true),
      isCurrent: () => true,
      cancelLoadsAndTimers: vi.fn(),
      resolve: (requested: MessageNavigationIntent) => resolveMessageNavigation(messages, requested),
      prepareWindow: (resolved: Parameters<typeof chooseNavigationWindow>[2]) =>
        chooseNavigationWindow(messages, effectiveWindow, resolved, 10),
      applyWindow: vi.fn(async () => true),
      getTargetStatus: () => 'visible' as const,
      revealTarget: vi.fn(async () => {}),
      settleDom: vi.fn(async () => {}),
      beginProgrammaticScroll: vi.fn(async () => true),
      finish: vi.fn(),
      cancel: vi.fn()
    }
  }

  it('cancelled scroll skips finish, cancels, and never persists (currency refusal)', async () => {
    const deps = baseDeps()
    const result = await runMessageNavigationTransaction(
      { kind: 'message', targetId: 'm15', source: 'event' },
      { ...deps, scroll: vi.fn(() => 'cancelled' as const) }
    )
    expect(result).toBe('cancelled')
    expect(deps.cancel).toHaveBeenCalledOnce()
    expect(deps.finish).not.toHaveBeenCalled()
    expect(shouldPersistNavigationResult(result)).toBe(false)
  })

  it('not-found scroll skips finish, cancels, and never persists (missing physical target)', async () => {
    const deps = baseDeps()
    const result = await runMessageNavigationTransaction(
      { kind: 'message', targetId: 'm15', source: 'pending' },
      { ...deps, scroll: vi.fn(() => 'not-found' as const) }
    )
    expect(result).toBe('not-found')
    expect(deps.cancel).toHaveBeenCalledOnce()
    expect(deps.finish).not.toHaveBeenCalled()
    expect(shouldPersistNavigationResult(result)).toBe(false)
  })

  it('explicit bottom scroll success still finishes and persists', async () => {
    const deps = baseDeps()
    const result = await runMessageNavigationTransaction(
      { kind: 'bottom', source: 'imperative' },
      { ...deps, scroll: vi.fn(() => 'success' as const) }
    )
    expect(result).toBe('success')
    expect(deps.finish).toHaveBeenCalledOnce()
    expect(deps.cancel).not.toHaveBeenCalled()
    expect(shouldPersistNavigationResult(result)).toBe(true)
  })

  it('void scroll (focused legacy mock) stays success for compatibility', async () => {
    const deps = baseDeps()
    const result = await runMessageNavigationTransaction(
      { kind: 'message', targetId: 'm15', source: 'event' },

      { ...deps, scroll: vi.fn(() => undefined as any) }
    )
    expect(result).toBe('success')
    expect(deps.finish).toHaveBeenCalledOnce()
  })
})

describe('resident selection follow through the transaction', () => {
  const resolved = resolveMessageNavigation(messages, {
    kind: 'message',
    targetId: 'm31',
    source: 'group'
  })!

  it('writes the geometry before any dispatch and never touches window/reveal/settle', async () => {
    const order: string[] = []
    const spies = {
      scroll: vi.fn(() => {
        order.push('scroll')
        return 'success' as const
      }),
      begin: vi.fn(() => {
        order.push('begin')
        return true
      }),
      finish: vi.fn(() => order.push('finish')),
      cancel: vi.fn(() => order.push('cancel')),
      prepareWindow: vi.fn(() => ({ displayMessages: messages }) as unknown as MessageWindow),
      applyWindow: vi.fn(async () => true),
      getTargetStatus: vi.fn(() => 'visible' as const),
      revealTarget: vi.fn(async () => {}),
      settleDom: vi.fn(async () => {}),
      beginProgrammaticScroll: vi.fn(() => true),
      cancelLoadsAndTimers: vi.fn()
    }

    const result = await runMessageNavigationTransaction(
      { kind: 'message', targetId: 'm31', source: 'group' },
      {
        resident: true,
        isCurrent: () => {
          order.push('isCurrent')
          return true
        },
        resolve: () => resolved,
        ...spies
      }
    )

    expect(result).toBe('success')
    // The write is the first thing that happens in the whole transaction.
    expect(order).toEqual(['scroll', 'begin', 'finish'])
    expect(spies.scroll).toHaveBeenCalledOnce()
    // Nothing the barrier exists for is even consulted.
    expect(spies.prepareWindow).not.toHaveBeenCalled()
    expect(spies.applyWindow).not.toHaveBeenCalled()
    expect(spies.getTargetStatus).not.toHaveBeenCalled()
    expect(spies.revealTarget).not.toHaveBeenCalled()
    expect(spies.settleDom).not.toHaveBeenCalled()
    expect(spies.beginProgrammaticScroll).not.toHaveBeenCalled()
    expect(spies.cancelLoadsAndTimers).not.toHaveBeenCalled()
  })

  it('reports the truthful outcome of the write (cancelled keeps no finish, missing target cancels)', async () => {
    const cancel = vi.fn()
    const finish = vi.fn()

    const cancelled = await runMessageNavigationTransaction(
      { kind: 'message', targetId: 'm31', source: 'group' },
      {
        resident: true,
        begin: () => true,
        cancel,
        finish,
        isCurrent: () => true,
        resolve: () => resolved,
        prepareWindow: () => null,
        applyWindow: async () => true,
        getTargetStatus: () => 'visible',
        revealTarget: async () => {},
        settleDom: async () => {},
        beginProgrammaticScroll: () => true,
        cancelLoadsAndTimers: () => {},
        scroll: () => 'cancelled'
      }
    )
    expect(cancelled).toBe('cancelled')
    expect(finish).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()

    const missing = await runMessageNavigationTransaction(
      { kind: 'message', targetId: 'm31', source: 'group' },
      {
        resident: true,
        begin: () => true,
        cancel: vi.fn(),
        finish: vi.fn(),
        isCurrent: () => true,
        resolve: () => null,
        prepareWindow: () => null,
        applyWindow: async () => true,
        getTargetStatus: () => 'missing',
        revealTarget: async () => {},
        settleDom: async () => {},
        beginProgrammaticScroll: () => true,
        cancelLoadsAndTimers: () => {},
        scroll: vi.fn(() => 'success' as const)
      }
    )
    expect(missing).toBe('not-found')
  })
})

describe('resolveMessageRowIdForNode (search-match row resolution)', () => {
  const build = () => {
    const container = document.createElement('div')
    container.id = 'messages'
    container.innerHTML =
      '<div id="message-m1" data-message-id="m1" class="message message-assistant">' +
      '<div class="message-content-container"><p id="hit-a">first hit</p><p id="hit-b">second hit</p></div>' +
      '</div>' +
      '<div id="message-group-g1" class="message-group">' +
      '<div id="message-m2" data-message-id="m2" class="message message-assistant">' +
      '<div class="message-content-container"><p id="hit-c">grouped hit</p></div>' +
      '</div>' +
      '</div>'
    document.body.appendChild(container)
    return container
  }

  it('resolves the owning row from text and element nodes, per hit inside one row', () => {
    const container = build()
    const hitA = container.querySelector('#hit-a')!
    const hitB = container.querySelector('#hit-b')!
    expect(resolveMessageRowIdForNode(hitA.firstChild, container)).toBe('m1')
    expect(resolveMessageRowIdForNode(hitB, container)).toBe('m1')
    // Two hits in the same row resolve to the same row identity.
    expect(resolveMessageRowIdForNode(hitA.firstChild, container)).toBe(
      resolveMessageRowIdForNode(hitB.firstChild, container)
    )
    container.remove()
  })

  it('skips group wrappers and never crosses the container boundary', () => {
    const container = build()
    const grouped = container.querySelector('#hit-c')!
    expect(resolveMessageRowIdForNode(grouped.firstChild, container)).toBe('m2')
    // The group wrapper itself is not a row.
    expect(resolveMessageRowIdForNode(container.querySelector('#message-group-g1'), container)).toBeNull()
    // The container is the boundary: nothing above it is consulted.
    expect(resolveMessageRowIdForNode(container, container)).toBeNull()
    // A node outside the container has no row.
    const outside = document.createElement('div')
    outside.id = 'message-outside'
    document.body.appendChild(outside)
    expect(resolveMessageRowIdForNode(outside, container)).toBeNull()
    outside.remove()
    container.remove()
  })

  it('fails closed for missing inputs', () => {
    const container = document.createElement('div')
    expect(resolveMessageRowIdForNode(null, container)).toBeNull()
    expect(resolveMessageRowIdForNode(document.createTextNode('x'), null)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Search match landing (Cmd/Ctrl+F)
// ---------------------------------------------------------------------------

const CONTAINER_HEIGHT = 600
const CONTAINER_SCROLL_HEIGHT = 5000
/** Newest-edge resting position: the container's whole scroll travel. */
const MAX_SCROLL_TOP = CONTAINER_SCROLL_HEIGHT - CONTAINER_HEIGHT
/** Reading position 2000px up from the newest edge (the old -2000 shape). */
const READING_SCROLL_TOP = MAX_SCROLL_TOP - 2000

/** Band derived the way production derives it: from real measured rectangles. */
const bandFor = (overlayBottom: number | null, paddingPx?: number) =>
  resolveUnobscuredReadingBand({
    containerTop: 100,
    containerHeight: CONTAINER_HEIGHT,
    obscurer: overlayBottom === null ? null : { top: 85, bottom: overlayBottom },
    paddingPx
  })

/** Band of a viewport whose search panel covers the first 44px of content. */
const COVERED_BAND = {
  top: 44 + SEARCH_MATCH_READING_PADDING_PX,
  height: CONTAINER_HEIGHT - 44 - SEARCH_MATCH_READING_PADDING_PX * 2
}

describe('unobscured reading band', () => {
  it('removes exactly the strip the search panel covers, plus readability padding', () => {
    expect(bandFor(100 + 44)).toEqual(COVERED_BAND)
  })

  it('keeps the whole container when no panel covers it', () => {
    const unpadded = { top: 0, height: CONTAINER_HEIGHT }
    expect(bandFor(null, 0)).toEqual(unpadded)
    // A panel floating entirely above the container hides nothing.
    expect(bandFor(90, 0)).toEqual(unpadded)
    // Padding insets both ends of whatever band remains.
    expect(bandFor(null)).toEqual({
      top: SEARCH_MATCH_READING_PADDING_PX,
      height: CONTAINER_HEIGHT - SEARCH_MATCH_READING_PADDING_PX * 2
    })
  })

  it('fails closed when nothing readable remains or a rect is unmeasurable', () => {
    expect(bandFor(100 + CONTAINER_HEIGHT)).toBeNull()
    expect(
      resolveUnobscuredReadingBand({ containerTop: Number.NaN, containerHeight: CONTAINER_HEIGHT, obscurer: null })
    ).toBeNull()
    expect(resolveUnobscuredReadingBand({ containerTop: 100, containerHeight: 0, obscurer: null })).toBeNull()
  })
})

describe('search match landing plan', () => {
  const planAt = (overrides: Partial<Parameters<typeof planSearchMatchScroll>[0]> = {}) =>
    planSearchMatchScroll({
      matchTopOffset: 0,
      matchHeight: 20,
      containerClientHeight: CONTAINER_HEIGHT,
      currentScrollTop: READING_SCROLL_TOP,
      maxScrollTop: MAX_SCROLL_TOP,
      band: COVERED_BAND,
      ...overrides
    })

  it('centres the hit inside the unobscured band, not in the whole container', () => {
    const currentScrollTop = READING_SCROLL_TOP
    const matchTopOffset = 900 // far below the visible area
    const plan = planAt({ matchTopOffset, currentScrollTop })
    expect(plan?.kind).toBe('scroll')
    const { top } = plan as { kind: 'scroll'; top: number }
    const onScreenTop = matchTopOffset + currentScrollTop - top
    // Hit CENTRE lands on the band centre ...
    expect(onScreenTop + 10).toBeCloseTo(COVERED_BAND.top + COVERED_BAND.height / 2, 6)
    // ... which is below the covered strip, not merely inside the container.
    expect(onScreenTop).toBeGreaterThan(COVERED_BAND.top)
  })

  it('agrees with container centring when nothing is covered', () => {
    const uncovered = { top: 0, height: CONTAINER_HEIGHT }
    const centring = computeFlowMessageScrollTop({
      elementTopWithinContainer: 900 + READING_SCROLL_TOP,
      containerClientHeight: CONTAINER_HEIGHT,
      elementHeight: 20,
      alignment: 'center',
      maxScrollTop: MAX_SCROLL_TOP
    })
    const plan = planAt({ matchTopOffset: 900, band: uncovered })
    expect(plan).toMatchObject({ kind: 'scroll', top: centring })
  })

  it('leaves a hit that is already clearly readable alone', () => {
    expect(planAt({ matchTopOffset: 300 })).toEqual({ kind: 'visible' })
  })

  it('pulls a hit out from under the search panel', () => {
    const plan = planAt({ matchTopOffset: 20 }) as { kind: string; top: number }
    expect(plan.kind).toBe('scroll')
    // Post-write on-screen position of the hit is clear of the covered strip.
    expect(20 + READING_SCROLL_TOP - plan.top).toBeGreaterThan(COVERED_BAND.top)
  })

  it('clamps at the oldest edge and still reports the real distance', () => {
    const plan = planAt({ matchTopOffset: -3000 }) as { top: number; distance: number; animate: boolean }
    expect(plan.top).toBe(0)
    expect(plan.distance).toBeCloseTo(READING_SCROLL_TOP, 6)
    expect(plan.animate).toBe(true)
  })

  it('does not animate reduced-motion users or a sub-threshold correction', () => {
    expect(planAt({ matchTopOffset: 900, reducedMotion: true })).toMatchObject({ animate: false })
    // Parked 3px shy of the newest edge: the plan clamps to that edge, a few
    // pixels away.
    const tiny = planAt({ matchTopOffset: 583, currentScrollTop: MAX_SCROLL_TOP - 3 })
    expect(tiny).toMatchObject({ kind: 'scroll', top: MAX_SCROLL_TOP, animate: false })
    expect((tiny as { distance: number }).distance).toBeLessThan(SEARCH_MATCH_ANIMATION_MIN_DISTANCE_PX)
  })

  it('fails closed for unmeasurable input', () => {
    expect(planAt({ matchTopOffset: Number.NaN })).toBeNull()
    expect(planAt({ band: { top: 0, height: 0 } })).toBeNull()
  })
})

describe('moving scroll completion inside the navigation transaction', () => {
  const movingScrollTransaction = (
    intent: MessageNavigationIntent,
    scroll: unknown,
    options: { current?: () => boolean } = {}
  ) => {
    const finish = vi.fn()
    const cancel = vi.fn()
    const beginTokens: unknown[] = []
    const result = runMessageNavigationTransaction(intent, {
      begin: vi.fn(async (token) => {
        beginTokens.push(token)
        return true
      }),
      isCurrent: () => (options.current ? options.current() : true),
      cancelLoadsAndTimers: vi.fn(),
      resolve: (requested) => resolveMessageNavigation(messages, requested),
      prepareWindow: (resolved) => chooseNavigationWindow(messages, null, resolved, 60),
      applyWindow: vi.fn(async () => true),
      getTargetStatus: () => 'visible',
      revealTarget: vi.fn(async () => {}),
      settleDom: async () => {},
      beginProgrammaticScroll: async () => true,
      scroll: scroll as Parameters<typeof runMessageNavigationTransaction>[1]['scroll'],
      finish,
      cancel
    })
    return { result, finish, cancel, beginTokens }
  }

  const waitForScrollCall = async (scroll: { mock: { calls: unknown[] } }) => {
    for (let attempt = 0; attempt < 50 && scroll.mock.calls.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(scroll.mock.calls.length).toBeGreaterThan(0)
  }

  it('stays open until a moving write reports completion, then finishes once', async () => {
    let release: (outcome: string) => void = () => {}
    const scroll = vi.fn(() => new Promise<string>((resolve) => (release = resolve)))
    const run = movingScrollTransaction({ kind: 'message', targetId: 'm50', source: 'event' }, scroll)

    await waitForScrollCall(scroll)
    // Still travelling: the transaction must not finish (no anchor/snapshot yet).
    expect(run.finish).not.toHaveBeenCalled()

    release('success')
    await expect(run.result).resolves.toBe('success')
    expect(run.finish).toHaveBeenCalledOnce()
  })

  it('cancels without finishing when the movement is interrupted', async () => {
    const scroll = vi.fn(async () => 'cancelled' as const)
    const run = movingScrollTransaction({ kind: 'message', targetId: 'm50', source: 'event' }, scroll)

    await expect(run.result).resolves.toBe('cancelled')
    expect(run.finish).not.toHaveBeenCalled()
    expect(run.cancel).toHaveBeenCalled()
  })

  it('cancels without finishing when a newer navigation supersedes the movement', async () => {
    let current = true
    let release: (outcome: string) => void = () => {}
    const scroll = vi.fn(() => new Promise<string>((resolve) => (release = resolve)))
    const run = movingScrollTransaction({ kind: 'message', targetId: 'm50', source: 'event' }, scroll, {
      current: () => current
    })

    await waitForScrollCall(scroll)
    current = false
    release('success')

    await expect(run.result).resolves.toBe('cancelled')
    expect(run.finish).not.toHaveBeenCalled()
  })

  it('hands the navigation token to the write so it can observe supersession', async () => {
    const seen: unknown[] = []
    const scroll = vi.fn((_resolved, token) => {
      seen.push(token)
      return 'success' as const
    })
    const run = movingScrollTransaction({ kind: 'message', targetId: 'm50', source: 'event' }, scroll)

    await expect(run.result).resolves.toBe('success')
    expect(seen).toHaveLength(1)
    expect(run.beginTokens).toHaveLength(1)
    expect(seen[0]).toBe(run.beginTokens[0])
    expect(run.finish).toHaveBeenCalledOnce()
  })

  describe('a positioning navigation that reproduces the committed range publishes nothing', () => {
    it('a re-derived identical newest range keeps the committed authoritative directions', () => {
      // Same-topic reopen at the saved bottom: the freshly published projection
      // is the authoritative latest read (older rows exist in Main), and the
      // initial window committed with that completeness. The restore then
      // resolves to `bottom` and re-derives the SAME newest rows. Publishing
      // that geometry-only copy would drop the proven older direction and
      // scrolling up could never load older messages again.
      const projection = messages.slice(10, 30)
      const committed = createLatestMessageWindow(projection, 10, { hasMoreBefore: true, hasMoreAfter: false })
      expect(committed.displayMessages.map((m) => m.id).sort()).toEqual(
        projection
          .slice(-10)
          .map((m) => m.id)
          .sort()
      )
      expect(committed.hasMoreOlder).toBe(true)
      expect(committed.authoritativeHasMoreBefore).toBe(true)

      const resolved = resolveMessageNavigation(projection, { kind: 'bottom', source: 'event' })!
      expect(chooseNavigationWindow(projection, committed, resolved, 10)).toBeNull()

      // A genuine positioning change (a smaller committed range) still publishes
      // the derived window: only the zero-delta case is suppressed.
      const narrower = createLatestMessageWindow(projection.slice(-2), 2)
      expect(chooseNavigationWindow(projection, narrower, resolved, 10)).not.toBeNull()
    })
  })
  /**
   * Real user bug regression: a far, disjoint jump into mid-history left the
   * committed window believing it sat at the topic's newest row (the around read
   * rebased the projection and its own Main completeness was dropped), so the
   * viewport refused every newer page and the user could never scroll back down
   * to the actual tail. These cases compose the production path — loader around
   * read → merged projection → navigation window → ordinary newer pagination —
   * instead of asserting one pure helper in isolation.
   */
  describe('mid-history navigation keeps the read-proven paging directions', () => {
    const aroundResponse = (
      messagesInWindow: Message[],
      anchorMessageId: string,
      flags: { hasMoreBefore: boolean; hasMoreAfter: boolean }
    ) => ({
      messages: messagesInWindow,
      blocks: [],
      mutableMessageIds: [],
      window: {
        kind: 'around' as const,
        completeness: 'window' as const,
        topicId: 'topic',
        anchorMessageId,
        requested: { before: 10, after: 19 },
        firstMessageId: messagesInWindow[0]?.id ?? null,
        lastMessageId: messagesInWindow.at(-1)?.id ?? null,
        returnedCount: messagesInWindow.length,
        hasMoreBefore: flags.hasMoreBefore,
        hasMoreAfter: flags.hasMoreAfter
      }
    })

    it('a disjoint mid-history jump retains both directions, and newer pages reach the real tail', async () => {
      // Route state before the jump: the newest 20 rows (m40..m59) are resident.
      const resident = messages.slice(40, 60)
      // The user picks an older message far above it. Main answers with its own
      // window around the target: m10..m39 (10 older / 19 newer groups). The
      // window shares no id with the resident run, so the loader takes the
      // authoritative rebase.
      const window = messages.slice(10, 40)
      const ensured = await ensureMessageLoaded('topic', 'm20', {
        getExistingMessages: () => resident,
        // Structural stand-in for the Main response (no IPC surface in a unit test).
        readAroundWindow: async () => aroundResponse(window, 'm20', { hasMoreBefore: true, hasMoreAfter: true }) as any
      })
      expect(ensured.status).toBe('loaded')
      if (ensured.status !== 'loaded') return
      expect(ensured.rebased).toBe(true)
      const merged = ensured.messages

      const committedBeforeJump = createTargetMessageWindow(resident, 'm50', 10, 19)
      const resolved = resolveMessageNavigation(merged, { kind: 'message', targetId: 'm20', source: 'event' })!
      const target = chooseNavigationWindow(merged, committedBeforeJump, resolved, 10, ensured.authoritative)!

      expect(target.displayMessages.some((m) => m.id === 'm20')).toBe(true)
      // Rows exist before m10 and after m39 on the route, so BOTH directions stay
      // pageable. Without the read-proven boundary facts the display's own
      // geometry would report the rebased newest row (m39) as the tail and close
      // the newer direction — the reported bug.
      expect(target.hasMoreOlder).toBe(true)
      expect(target.hasMoreNewer).toBe(true)

      // User scrolls down: Main serves the next newer page (m40..m59) and reports
      // that it reached the real tail.
      const projectionWithNewerPage = [...merged, ...resident]
      const firstNewerPage = derivePaginationWindow({
        direction: 'newer',
        messages: projectionWithNewerPage,
        currentWindow: target,
        additionalGroupCount: 20,
        responseWindow: { hasMoreAfter: false }
      })
      expect(firstNewerPage.status).toBe('accepted')
      if (firstNewerPage.status !== 'accepted') return

      // The page really reached the newest row, the untouched older edge keeps
      // its traversability, and the closed newer edge is taken from Main verbatim.
      expect(firstNewerPage.window.displayMessages[0]?.id).toBe('m59')
      expect(firstNewerPage.window.hasMoreNewer).toBe(false)
      expect(firstNewerPage.window.hasMoreOlder).toBe(true)
      expect(firstNewerPage.window.authoritativeHasMoreAfter).toBe(false)
      expect(firstNewerPage.window.authoritativeHasMoreBefore).toBe(true)

      // No page beyond the real tail: a further newer request keeps the closed
      // edge closed and invents no row.
      const beyondTail = derivePaginationWindow({
        direction: 'newer',
        messages: projectionWithNewerPage,
        currentWindow: firstNewerPage.window,
        additionalGroupCount: 20,
        responseWindow: { hasMoreAfter: false }
      })
      if (beyondTail.status !== 'accepted') return
      expect(beyondTail.window.hasMoreNewer).toBe(false)
      expect(beyondTail.window.displayMessages[0]?.id).toBe('m59')
    })

    it('a resident jump without a read derives no boundary claim (never borrows a stored interior flag)', () => {
      // Committed window over the resident projection whose stored older-edge fact
      // described rows before m20 — an interior range, not the projection's own
      // oldest row. A zero-read resident jump rebuilds the window for a target the
      // display does not contain; that stored claim must not be re-applied to the
      // new window's edges, so only local geometry decides them.
      const committed = createTargetMessageWindow(messages, 'm30', 10, 19, { hasMoreBefore: true })
      expect(committed.displayMessages.at(-1)?.id).toBe('m20')
      expect(committed.hasMoreOlder).toBe(true)
      expect(committed.authoritativeHasMoreBefore).toBe(true)

      const resolved = resolveMessageNavigation(messages, { kind: 'message', targetId: 'm55', source: 'event' })!
      const rebuilt = chooseNavigationWindow(messages, committed, resolved, 10)!
      expect(rebuilt.displayMessages.some((m) => m.id === 'm55')).toBe(true)
      expect(rebuilt.authoritativeHasMoreBefore).toBeUndefined()
      expect(rebuilt.authoritativeHasMoreAfter).toBeUndefined()
      // Geometry alone: older rows are resident, and this display reaches the
      // resident tail — which this navigation never read, so it claims nothing.
      expect(rebuilt.hasMoreOlder).toBe(true)
      expect(rebuilt.hasMoreNewer).toBe(false)
    })

    it('a target the display already holds still takes the read-proven direction the display lost', () => {
      // The around projection was already published (and reconciled into a
      // window over that projection), so the target row IS displayed when the
      // transaction resolves — the reported far jump. The committed window can
      // only read its own newest row as the route tail, so the navigation's own
      // read is the sole evidence that newer rows exist.
      const projection = messages.slice(10, 40)
      const residentWhole = createLatestMessageWindow(projection, 30)
      expect(residentWhole.displayMessages.some((m) => m.id === 'm20')).toBe(true)
      expect(residentWhole.hasMoreNewer).toBe(false)
      expect(residentWhole.authoritativeHasMoreAfter).toBeUndefined()

      const resolved = resolveMessageNavigation(projection, { kind: 'message', targetId: 'm20', source: 'event' })!
      const repaired = chooseNavigationWindow(projection, residentWhole, resolved, 10, {
        hasMoreBefore: true,
        hasMoreAfter: true
      })
      expect(repaired).not.toBeNull()
      expect([repaired?.hasMoreOlder, repaired?.hasMoreNewer]).toEqual([true, true])
      expect(repaired?.authoritativeHasMoreAfter).toBe(true)
      expect(repaired?.displayMessages.some((m) => m.id === 'm20')).toBe(true)

      // Identical paging facts publish nothing: no churn for a displayed target
      // whose committed window already carries the same directions.
      const alreadyWhole = createTargetMessageWindow(projection, 'm20', 10, 19, {
        hasMoreBefore: true,
        hasMoreAfter: true
      })
      expect(
        chooseNavigationWindow(projection, alreadyWhole, resolved, 10, { hasMoreBefore: true, hasMoreAfter: true })
      ).toBeNull()
      // And a displayed target without any read authority keeps the committed
      // window untouched (the resident path never borrows a stored fact).
      expect(chooseNavigationWindow(projection, residentWhole, resolved, 10)).toBeNull()
    })
  })
})
