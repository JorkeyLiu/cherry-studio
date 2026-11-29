import { MessageBlockType } from '@renderer/types/newMessage'
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MessageOutlineEntry } from '../MessageOutline'

const seenEntries = vi.hoisted(() => ({ current: [] as MessageOutlineEntry[][] }))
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
  // Production i18n hands out a stable `t` across renders (it only changes on
  // language switch); a per-render closure here would defeat the items memo
  // the same way it would defeat any caller memo, so the harness mirrors
  // production with one shared function.
  useTranslation: () => ({ t: stableT })
}))

vi.mock('@renderer/utils/topicSnapshot', () => ({
  loadConversationNavigationSnapshot: (...args: unknown[]) => snapshotMocks.loadSnapshot(...args)
}))

vi.mock('../useBranchTree', () => ({
  useBranchTree: () => ({
    branches: [],
    activeNode: undefined,
    path: [],
    children: [],
    childrenByAnchor: new Map(),
    ownAnchorMessageId: null,
    routeGeneration: 0,
    hasBranches: false
  }),
  requestTopicBranches: vi.fn()
}))

vi.mock('../MessageOutline', () => ({
  default: ({ entries }: { entries: MessageOutlineEntry[] }) => {
    seenEntries.current.push(entries)
    return null
  }
}))

import ConversationNavigation from '../ConversationNavigation'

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

describe('ConversationNavigation entries stability', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    seenEntries.current = []
    const blocks = [textBlock('b1', 'u1', 'First question'), textBlock('b2', 'u2', 'Second question')]
    snapshotMocks.loadSnapshot.mockResolvedValue({
      messages: [userMsg('u1', ['b1']), userMsg('u2', ['b2'])],
      blocks,
      blocksById: new Map(blocks.map((b) => [(b as { id: string }).id, b]))
    })
  })

  it('keeps the MessageOutline entries reference stable across unrelated parent rerenders', async () => {
    const onNavigate = vi.fn()
    const { rerender } = render(<ConversationNavigation topicId="topic-1" onNavigate={onNavigate} />)

    // Snapshot load settles: the outline receives the mapped rows.
    await waitFor(() => expect(seenEntries.current.length).toBeGreaterThan(0))
    const settled = seenEntries.current[seenEntries.current.length - 1]
    expect(settled.map((entry) => entry.id)).toEqual(['u1', 'u2'])
    expect(settled.map((entry) => entry.text)).toEqual(['First question', 'Second question'])

    // Unrelated parent rerenders: new callback/anchor identities, same content.
    const countBefore = seenEntries.current.length
    await act(async () => {
      rerender(
        <ConversationNavigation
          topicId="topic-1"
          onNavigate={vi.fn()}
          readingAnchor={{ topicId: 'topic-1', route: 'main', messageId: 'u1', navigationTargetId: null } as never}
        />
      )
    })
    await act(async () => {
      rerender(
        <ConversationNavigation
          topicId="topic-1"
          onNavigate={vi.fn()}
          readingAnchor={{ topicId: 'topic-1', route: 'main', messageId: 'u2', navigationTargetId: null } as never}
        />
      )
    })

    // Every capture after settling is the identical array reference: the child
    // cannot mistake it for a content change (no index rebuild/follow restart).
    const after = seenEntries.current.slice(countBefore - 1)
    expect(after.length).toBeGreaterThan(0)
    for (const entries of after) {
      expect(entries).toBe(settled)
    }
  })
})
