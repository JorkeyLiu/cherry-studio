import { MessageBlockType } from '@renderer/types/newMessage'
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import ConversationNavigation from '../ConversationNavigation'

/**
 * Callback-chain stability for the memoized outline.
 *
 * Production wires `Chat (stable onNavigate) -> ConversationNavigation
 * (handleNavigate, dep on onNavigate) -> MessageOutline (React.memo)`. The
 * outline mock below keeps the production memo boundary (memo-wrapped render
 * counter) so these tests prove the real chain holds the memo instead of
 * only asserting the `entries` reference.
 */
const outlineSeen = vi.hoisted(() => ({
  renders: [] as Array<{ entries: unknown; onNavigate: (id: string) => void; activeId: unknown }>
}))
const stableT = vi.hoisted(() => {
  const t = (key: string) => {
    switch (key) {
      case 'chat.navigation.user_message_fallback':
        return 'Quoted message'
      case 'chat.navigation.user_attachment_fallback':
        return 'Attachment'
      case 'chat.navigation.user_message_link':
        return 'Link'
      default:
        return key
    }
  }
  return t
})
const snapshotMocks = vi.hoisted(() => ({ loadSnapshot: vi.fn() }))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) }
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: { MESSAGE_COMPLETE: 'message-complete' },
  EventEmitter: { on: vi.fn(() => vi.fn()), emit: vi.fn() }
}))

vi.mock('react-redux', () => ({
  // Stable primitive selections: unrelated parent rerenders never change these.
  useSelector: (fn: (state: unknown) => unknown) =>
    fn({
      topicBranch: { activeBranchIdByTopic: { 'topic-1': null } },
      topicActivity: { updatedAtByTopic: { 'topic-1': 't0' } }
    })
}))

vi.mock('react-i18next', () => ({
  // Production i18n hands out a stable `t` across renders; mirror it so the
  // harness never defeats a memo the way a per-render closure would.
  useTranslation: () => ({ t: stableT })
}))

vi.mock('@renderer/utils/topicSnapshot', () => ({
  loadConversationNavigationSnapshot: (...args: unknown[]) => snapshotMocks.loadSnapshot(...args)
}))

vi.mock('../useBranchTree', () => {
  // Factory-scoped constants: one stable identity across every render, the
  // way the memoized production hook holds them while the route is current.
  const childrenByAnchor = new Map()
  const path: never[] = []
  return {
    useBranchTree: () => ({
      branches: [],
      activeNode: undefined,
      path,
      children: [],
      childrenByAnchor,
      ownAnchorMessageId: null,
      routeGeneration: 0,
      hasBranches: false
    }),
    requestTopicBranches: vi.fn()
  }
})

vi.mock('../MessageOutline', async () => {
  const React = await import('react')
  const MockOutline = (props: { entries: unknown; onNavigate: (id: string) => void; activeId: unknown }) => {
    outlineSeen.renders.push(props)
    return null
  }
  // Same boundary as production (`export default React.memo(MessageOutline)`).
  return { default: React.memo(MockOutline) }
})

// Stable segment projection: mirrors the Chat-owned route-structure value,
// so the outline's group derivation stays put and the tests isolate the
// navigate-callback chain (the Chat fix under test).
const STABLE_SEGMENTS: readonly never[] = []

const userMsg = (id: string, blocks: string[]) =>
  ({
    id,
    role: 'user',
    topicId: 'topic-1',
    assistantId: 'asst-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success',
    blocks
  }) as never

const textBlock = (id: string, messageId: string, content: string) =>
  ({
    id,
    messageId,
    type: MessageBlockType.MAIN_TEXT,
    content,
    status: 'success',
    createdAt: '2026-01-01T00:00:00.000Z'
  }) as never

describe('ConversationNavigation navigate callback stability', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    outlineSeen.renders = []
    const blocks = [textBlock('b1', 'u1', 'First question'), textBlock('b2', 'u2', 'Second question')]
    snapshotMocks.loadSnapshot.mockResolvedValue({
      messages: [userMsg('u1', ['b1']), userMsg('u2', ['b2'])],
      blocks,
      blocksById: new Map(blocks.map((b) => [(b as { id: string }).id, b]))
    })
  })

  it('holds the memoized outline idle across unrelated parent rerenders with a stable navigate callback', async () => {
    const chatNavigate = vi.fn()
    const { rerender } = render(
      <ConversationNavigation topicId="topic-1" onNavigate={chatNavigate} segments={STABLE_SEGMENTS} />
    )

    await waitFor(() => expect(outlineSeen.renders.length).toBeGreaterThan(0))
    const settledCount = outlineSeen.renders.length
    const settledOnNavigate = outlineSeen.renders[settledCount - 1].onNavigate

    // Unrelated Chat state (composer input, timers) rerenders the parent with
    // the same stable callback identity the Chat fix guarantees.
    await act(async () => {
      rerender(<ConversationNavigation topicId="topic-1" onNavigate={chatNavigate} segments={STABLE_SEGMENTS} />)
    })
    await act(async () => {
      rerender(<ConversationNavigation topicId="topic-1" onNavigate={chatNavigate} segments={STABLE_SEGMENTS} />)
    })

    // Beyond the entries reference: the memoized outline never re-executed.
    expect(outlineSeen.renders.length).toBe(settledCount)
    expect(outlineSeen.renders[settledCount - 1].onNavigate).toBe(settledOnNavigate)

    // The real chain still forwards through the composed handler.
    outlineSeen.renders[settledCount - 1].onNavigate('u2')
    expect(chatNavigate).toHaveBeenCalledTimes(1)
    expect(chatNavigate).toHaveBeenCalledWith('u2')
  })

  it('re-executes the outline when the parent passes a fresh navigate closure per render (pre-fix pattern)', async () => {
    const chatNavigate = vi.fn()
    const { rerender } = render(
      <ConversationNavigation topicId="topic-1" onNavigate={(id) => chatNavigate(id)} segments={STABLE_SEGMENTS} />
    )

    await waitFor(() => expect(outlineSeen.renders.length).toBeGreaterThan(0))
    const settledCount = outlineSeen.renders.length

    // The pre-fix Chat shape: a new inline closure every render.
    await act(async () => {
      rerender(
        <ConversationNavigation topicId="topic-1" onNavigate={(id) => chatNavigate(id)} segments={STABLE_SEGMENTS} />
      )
    })

    // Control: this harness detects the exact memo break the Chat fix removes.
    expect(outlineSeen.renders.length).toBeGreaterThan(settledCount)

    // Even the fresh closure forwards to the latest Chat-side target.
    const latest = outlineSeen.renders[outlineSeen.renders.length - 1].onNavigate
    latest('u1')
    expect(chatNavigate).toHaveBeenCalledWith('u1')
  })

  it('updates the outline when the navigation target changes', async () => {
    const chatNavigate = vi.fn()
    const anchorU1 = { topicId: 'topic-1', route: 'main', messageId: 'u1', navigationTargetId: null } as never
    const anchorU2 = { topicId: 'topic-1', route: 'main', messageId: 'u2', navigationTargetId: null } as never
    const { rerender } = render(
      <ConversationNavigation
        topicId="topic-1"
        onNavigate={chatNavigate}
        segments={STABLE_SEGMENTS}
        readingAnchor={anchorU1}
      />
    )

    await waitFor(() => expect(outlineSeen.renders.length).toBeGreaterThan(0))
    const before = outlineSeen.renders.length
    expect(outlineSeen.renders[before - 1].activeId).toBe('u1')

    await act(async () => {
      rerender(
        <ConversationNavigation
          topicId="topic-1"
          onNavigate={chatNavigate}
          segments={STABLE_SEGMENTS}
          readingAnchor={anchorU2}
        />
      )
    })

    await waitFor(() => expect(outlineSeen.renders.length).toBeGreaterThan(before))
    expect(outlineSeen.renders[outlineSeen.renders.length - 1].activeId).toBe('u2')
  })
})
