import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus, UserMessageStatus } from '@renderer/types/newMessage'
import { describe, expect, it, vi } from 'vitest'

import { chooseNavigationWindow, resolveMessageNavigation, runMessageNavigationTransaction } from '../messageNavigation'
import {
  buildNavigationAroundRequest,
  ensureMessageLoaded,
  NAVIGATION_LOADER_AFTER,
  NAVIGATION_LOADER_BEFORE
} from '../messageNavigationLoader'
import { createTargetMessageWindow } from '../messageWindow'

const msg = (id: string, sortOrder?: number, role: Message['role'] = 'user'): Message => ({
  id,
  role,
  assistantId: 'assistant',
  topicId: 'topic-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  status: role === 'user' ? UserMessageStatus.SUCCESS : AssistantMessageStatus.SUCCESS,
  blocks: [],
  ...(sortOrder !== undefined ? { sortOrder } : {})
})

const blockFor = (messageId: string, n: number) => ({
  id: `block-${n}`,
  messageId,
  type: 'main_text',
  content: `content ${n}`
})

const makeWindowResponse = (
  request: { topicId: string; anchorMessageId: string; before: number; after: number },
  messages: Message[],
  blocks: unknown[] = [],
  mutableMessageIds?: string[],
  flags?: { hasMoreBefore: boolean; hasMoreAfter: boolean }
) => ({
  messages,
  blocks,
  ...(mutableMessageIds !== undefined ? { mutableMessageIds } : {}),
  window: {
    kind: 'around' as const,
    completeness: 'window' as const,
    topicId: request.topicId,
    anchorMessageId: request.anchorMessageId,
    requested: { before: request.before, after: request.after },
    firstMessageId: messages.length > 0 ? messages[0].id : null,
    lastMessageId: messages.length > 0 ? messages[messages.length - 1].id : null,
    returnedCount: messages.length,
    hasMoreBefore: flags?.hasMoreBefore ?? false,
    hasMoreAfter: flags?.hasMoreAfter ?? false
  }
})

const notFoundError = (code: string) => {
  const err = new Error(`missing ${code}`) as Error & { code: string; name: string }
  err.code = code
  // Mimic ChatDbResultError shape structurally (code contract, no heavy import).
  err.name = 'ChatDbResultError'
  return err
}

describe('messageNavigationLoader', () => {
  it('uses canonical around quotas before=10 after=19', () => {
    expect(NAVIGATION_LOADER_BEFORE).toBe(10)
    expect(NAVIGATION_LOADER_AFTER).toBe(19)
    const req = buildNavigationAroundRequest('topic-1', 'm-5')
    expect(req).toEqual({ kind: 'around', topicId: 'topic-1', anchorMessageId: 'm-5', before: 10, after: 19 })
  })

  it('resident fast path performs zero reads', async () => {
    const existing = [msg('m-1', 1), msg('m-2', 2)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-1', before: 10, after: 19 },
          existing as any
        ) as any
    )
    const result = await ensureMessageLoaded('topic-1', 'm-1', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(result).toEqual({ status: 'resident' })
    expect(read).not.toHaveBeenCalled()
  })

  it('missing target issues one around request anchored at target', async () => {
    const existing = [msg('m-30', 30), msg('m-31', 31)]
    const incoming = [msg('m-5', 5), msg('m-6', 6)]
    const read = vi.fn(
      async () =>
        makeWindowResponse({ topicId: 'topic-1', anchorMessageId: 'm-5', before: 10, after: 19 }, incoming as any, [
          blockFor('m-5', 5)
        ]) as any
    )
    const result = await ensureMessageLoaded('topic-1', 'm-5', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith({
      kind: 'around',
      topicId: 'topic-1',
      anchorMessageId: 'm-5',
      before: 10,
      after: 19
    })
    expect(result.status).toBe('loaded')
  })

  it('disjoint window never fabricates a route order: authoritative rebase replaces the projection', async () => {
    const existing = Array.from({ length: 5 }, (_, i) => msg(`m-${30 + i}`, 30 + i))
    // Adversarial owner-local sortOrder: a global sortOrder sort would reorder
    // this window, so the assertion below proves the window's own route order
    // is what gets published.
    const incoming = [msg('m-2', 90), msg('m-1', 12), msg('m-0', 77)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-2', before: 10, after: 19 },
          incoming as any
        ) as any
    )
    const result = await ensureMessageLoaded('topic-1', 'm-2', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(result.status).toBe('loaded')
    if (result.status !== 'loaded') return
    expect(result.rebased).toBe(true)
    // Exactly Main's window order — never a sortOrder/id sort, never a
    // concatenation with the disjoint resident run at a guessed end.
    expect(result.messages.map((m) => m.id)).toEqual(['m-2', 'm-1', 'm-0'])
    // The disjoint resident run is not retained: the read took the existing
    // authoritative route-window rebase, whose contract is that resident
    // coverage is exactly the window (nothing outside it is provable).
    for (const e of existing) expect(result.messages.some((m) => m.id === e.id)).toBe(false)
  })
  it('overlapping around window for a missing target splices in route order, never sorted', async () => {
    // Route-order splice, never a sort: adversarial owner-local sortOrder values
    // (6, 9, 8) would reorder the union, while the resident order and the
    // window's own run order are preserved verbatim.
    const tail = [msg('m-6', 6), msg('m-7', 7)]
    const windowAroundMissing = [msg('m-7', 9), msg('m-8', 8), msg('m-9', 90)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-9', before: 10, after: 19 },
          windowAroundMissing as any
        ) as any
    )
    const loaded = await ensureMessageLoaded('topic-1', 'm-9', {
      getExistingMessages: () => tail,
      readAroundWindow: read
    })
    expect(loaded.status).toBe('loaded')
    if (loaded.status !== 'loaded') return
    expect(loaded.rebased).toBeUndefined()
    // m-8/m-9 splice immediately after their shared resident neighbour m-7.
    expect(loaded.messages.map((m) => m.id)).toEqual(['m-6', 'm-7', 'm-8', 'm-9'])
    expect(new Set(loaded.messages.map((m) => m.id)).size).toBe(loaded.messages.length)
  })

  it('malformed/topic/kind/anchor mismatch fails closed as error (retryable)', async () => {
    const existing: Message[] = []
    const goodIncoming = [msg('m-1', 1)]

    const malformed = {
      messages: goodIncoming,
      blocks: [],
      window: {
        kind: 'around',
        completeness: 'whole-topic',
        topicId: 'topic-1',
        anchorMessageId: 'm-1',
        requested: { before: 10, after: 19 },
        firstMessageId: 'm-1',
        lastMessageId: 'm-1',
        returnedCount: 1,
        hasMoreBefore: false,
        hasMoreAfter: false
      }
    }
    expect(
      await ensureMessageLoaded('topic-1', 'm-1', {
        getExistingMessages: () => existing,
        readAroundWindow: vi.fn(async () => malformed as any)
      })
    ).toEqual({ status: 'error' })

    const wrongTopic = makeWindowResponse(
      { topicId: 'other', anchorMessageId: 'm-1', before: 10, after: 19 },
      goodIncoming as any
    )
    expect(
      await ensureMessageLoaded('topic-1', 'm-1', {
        getExistingMessages: () => existing,
        readAroundWindow: vi.fn(async () => wrongTopic as any)
      })
    ).toEqual({ status: 'error' })

    const wrongAnchor = makeWindowResponse(
      { topicId: 'topic-1', anchorMessageId: 'm-9', before: 10, after: 19 },
      goodIncoming as any
    )
    expect(
      await ensureMessageLoaded('topic-1', 'm-1', {
        getExistingMessages: () => existing,
        readAroundWindow: vi.fn(async () => wrongAnchor as any)
      })
    ).toEqual({ status: 'error' })

    const missingAnchorInMessages = makeWindowResponse(
      { topicId: 'topic-1', anchorMessageId: 'm-1', before: 10, after: 19 },
      [msg('m-2', 2)] as any
    )
    expect(
      await ensureMessageLoaded('topic-1', 'm-1', {
        getExistingMessages: () => existing,
        readAroundWindow: vi.fn(async () => missingAnchorInMessages as any)
      })
    ).toEqual({ status: 'error' })
  })

  it('explicit NOT_FOUND family maps to not-found', async () => {
    for (const code of ['NOT_FOUND', 'ERR_NOT_FOUND', 'TOPIC_NOT_FOUND']) {
      const result = await ensureMessageLoaded('topic-1', 'm-1', {
        getExistingMessages: () => [],
        readAroundWindow: vi.fn(async () => {
          throw notFoundError(code)
        })
      })
      expect(result).toEqual({ status: 'not-found' })
    }
  })

  it('transport/unknown errors map to error (preserve pending)', async () => {
    const transport = new Error('IPC transport failed')
    expect(
      await ensureMessageLoaded('topic-1', 'm-1', {
        getExistingMessages: () => [],
        readAroundWindow: vi.fn(async () => {
          throw transport
        })
      })
    ).toEqual({ status: 'error' })

    const unknownCode = Object.assign(new Error('boom'), { code: 'VALIDATION_ERROR' })
    expect(
      await ensureMessageLoaded('topic-1', 'm-1', {
        getExistingMessages: () => [],
        readAroundWindow: vi.fn(async () => {
          throw unknownCode
        })
      })
    ).toEqual({ status: 'error' })
  })

  it('stale before fetch cancels with zero reads', async () => {
    const read = vi.fn(
      async () =>
        makeWindowResponse({ topicId: 'topic-1', anchorMessageId: 'm-1', before: 10, after: 19 }, [
          msg('m-1', 1)
        ] as any) as any
    )
    const result = await ensureMessageLoaded('topic-1', 'm-1', {
      getExistingMessages: () => [],
      readAroundWindow: read,
      isStaleBeforeFetch: () => true
    })
    expect(result).toEqual({ status: 'cancelled' })
    expect(read).not.toHaveBeenCalled()
  })

  it('stale after fetch cancels without merge output', async () => {
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-1', before: 10, after: 19 },
          [msg('m-1', 1)] as any,
          [blockFor('m-1', 1)]
        ) as any
    )
    const result = await ensureMessageLoaded('topic-1', 'm-1', {
      getExistingMessages: () => [],
      readAroundWindow: read,
      isStaleAfterFetch: () => true
    })
    expect(result).toEqual({ status: 'cancelled' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('loaded result carries the Main window capability for atomic publish', async () => {
    const existing = [msg('m-30', 30)]
    const incoming = [msg('m-5', 5), msg('m-6', 6)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-5', before: 10, after: 19 },
          incoming as any,
          [],
          ['m-5']
        ) as any
    )
    const loaded = await ensureMessageLoaded('topic-1', 'm-5', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(loaded.status).toBe('loaded')
    if (loaded.status !== 'loaded') return
    expect(loaded.mutableMessageIds).toEqual(['m-5'])
  })

  it('missing capability fails closed as empty (union contributes nothing)', async () => {
    const existing = [msg('m-30', 30)]
    const incoming = [msg('m-5', 5)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-5', before: 10, after: 19 },
          incoming as any
        ) as any
    )
    const loaded = await ensureMessageLoaded('topic-1', 'm-5', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(loaded.status).toBe('loaded')
    if (loaded.status !== 'loaded') return
    expect(loaded.mutableMessageIds).toEqual([])
  })

  it('ensure then transaction succeeds from merged projection when target starts outside loaded messages', async () => {
    const loadedTail = Array.from({ length: 5 }, (_, i) => msg(`m-${30 + i}`, 30 + i))
    const incoming = [msg('m-4', 4), msg('m-5', 5), msg('m-6', 6)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-5', before: 10, after: 19 },
          incoming as any
        ) as any
    )
    const ensured = await ensureMessageLoaded('topic-1', 'm-5', {
      getExistingMessages: () => loadedTail,
      readAroundWindow: read
    })
    expect(ensured.status).toBe('loaded')
    if (ensured.status !== 'loaded') return
    expect(ensured.messages.some((m) => m.id === 'm-5')).toBe(true)

    // The Messages navigate path publishes merged messages+blocks, then runs
    // the existing transaction which resolves from the latest projection.
    const merged = ensured.messages
    const resolved = resolveMessageNavigation(merged, { kind: 'message', targetId: 'm-5', source: 'event' })
    expect(resolved).not.toBeNull()

    const effectiveWindow = createTargetMessageWindow(merged, 'm-5', 10, 19)
    const result = await runMessageNavigationTransaction(
      { kind: 'message', targetId: 'm-5', source: 'event' },
      {
        begin: async () => true,
        isCurrent: () => true,
        cancelLoadsAndTimers: () => {},
        resolve: (intent) => resolveMessageNavigation(merged, intent),
        prepareWindow: (r) => chooseNavigationWindow(merged, effectiveWindow, r, 10),
        applyWindow: async () => true,
        getTargetStatus: () => 'visible',
        revealTarget: async () => {},
        settleDom: async () => {},
        beginProgrammaticScroll: async () => true,
        scroll: () => 'success' as const,
        finish: () => {},
        cancel: () => {}
      }
    )
    expect(result).toBe('success')
  })

  it('disjoint rebase proves both projection boundary facts from the read itself', async () => {
    // Mid-history jump: the resident coverage (m-30…) shares no row with Main's
    // window (m-2…m-0), so the read takes the authoritative rebase and the
    // merged projection IS the window — both Main flags describe the merged
    // projection's own edges.
    const existing = Array.from({ length: 5 }, (_, i) => msg(`m-${30 + i}`, 30 + i))
    const incoming = [msg('m-2', 2), msg('m-1', 1), msg('m-0', 0)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-1', before: 10, after: 19 },
          incoming as any,
          [],
          undefined,
          { hasMoreBefore: true, hasMoreAfter: true }
        ) as any
    )
    const loaded = await ensureMessageLoaded('topic-1', 'm-1', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(loaded.status).toBe('loaded')
    if (loaded.status !== 'loaded') return
    expect(loaded.rebased).toBe(true)
    expect(loaded.authoritative).toEqual(expect.objectContaining({ hasMoreBefore: true, hasMoreAfter: true }))
  })

  it('disjoint rebase carries an explicit closed edge verbatim', async () => {
    // Main closed the newer edge (this window already reached the topic's real
    // tail) but older rows remain: the rebase must keep that asymmetry instead
    // of flattening both directions to the derived geometry.
    const existing = Array.from({ length: 5 }, (_, i) => msg(`m-${30 + i}`, 30 + i))
    const incoming = [msg('m-2', 2), msg('m-1', 1), msg('m-0', 0)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-1', before: 10, after: 19 },
          incoming as any,
          [],
          undefined,
          { hasMoreBefore: true, hasMoreAfter: false }
        ) as any
    )
    const loaded = await ensureMessageLoaded('topic-1', 'm-1', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(loaded.status).toBe('loaded')
    if (loaded.status !== 'loaded') return
    expect(loaded.authoritative).toEqual(expect.objectContaining({ hasMoreBefore: true, hasMoreAfter: false }))
  })

  it('overlap merge proves only the projection edge the window still reached', async () => {
    // Resident rows exist before the window's oldest row, so that edge's flag
    // describes a narrower range than the merged projection: dropped. The
    // window's newest row IS the merged projection's newest row, so that flag
    // is the projection boundary's own fact and is carried.
    const existing = [msg('m-6', 6), msg('m-7', 7)]
    const incoming = [msg('m-7', 7), msg('m-8', 8), msg('m-9', 9)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-9', before: 10, after: 19 },
          incoming as any,
          [],
          undefined,
          { hasMoreBefore: false, hasMoreAfter: false }
        ) as any
    )
    const loaded = await ensureMessageLoaded('topic-1', 'm-9', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(loaded.status).toBe('loaded')
    if (loaded.status !== 'loaded') return
    expect(loaded.authoritative).toEqual(expect.objectContaining({ hasMoreAfter: false }))
  })

  it('overlap merge inside the projection proves no boundary fact at all', async () => {
    // Resident rows surround the window on BOTH sides: neither Main flag says
    // anything about the merged projection's edges.
    const existing = [msg('m-6', 6), msg('m-7', 7), msg('m-9', 9)]
    const incoming = [msg('m-7', 7), msg('m-8', 8)]
    const read = vi.fn(
      async () =>
        makeWindowResponse(
          { topicId: 'topic-1', anchorMessageId: 'm-8', before: 10, after: 19 },
          incoming as any,
          [],
          undefined,
          { hasMoreBefore: true, hasMoreAfter: true }
        ) as any
    )
    const loaded = await ensureMessageLoaded('topic-1', 'm-8', {
      getExistingMessages: () => existing,
      readAroundWindow: read
    })
    expect(loaded.status).toBe('loaded')
    if (loaded.status !== 'loaded') return
    expect(loaded.authoritative).toBeUndefined()
  })
})
