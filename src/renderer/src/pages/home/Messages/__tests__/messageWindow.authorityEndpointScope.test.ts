import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus, UserMessageStatus } from '@renderer/types/newMessage'
import type { FetchMessagesWindowMeta } from '@shared/chatDb'
import { describe, expect, it } from 'vitest'

import {
  applyWindowTransition,
  createLatestMessageWindow,
  derivePaginationWindow,
  isHistoryHeadLoaded,
  type MessageWindow,
  readWindowAuthority,
  reconcileMessageWindow,
  type WindowTransitionAuthority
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

const projection = (prefix: string, count: number): Message[] =>
  Array.from({ length: count }, (_, i) => message(`${prefix}${i}`))

const ids = (window: MessageWindow): string[] => window.displayMessages.map(({ id }) => id)

describe('window authority: endpoint scope of a retained read boundary', () => {
  it('never records a declaration made for other projection edges as this projection paging end', () => {
    const messages = projection('m', 6)
    // A boundary retained for a DIFFERENT projection (another route / another
    // read window): its rows are not this projection's rows.
    const window = createLatestMessageWindow(messages, 10, {
      hasMoreBefore: false,
      hasMoreAfter: false,
      oldestMessageId: 'other-0',
      newestMessageId: 'other-5'
    })

    // The declaration is unknown fact here: it must not become this window's
    // authoritative completeness, and it must not claim this is the route head.
    expect(window.authoritativeHasMoreBefore).toBeUndefined()
    expect(window.authoritativeHasMoreAfter).toBeUndefined()
    expect(window.authoritativeOldestMessageId).toBeUndefined()
    expect(window.authoritativeNewestMessageId).toBeUndefined()
    expect(isHistoryHeadLoaded(window)).toBe(false)
  })

  it('keeps a declaration whose declared rows are this projection own edges', () => {
    const messages = projection('m', 6)
    const window = createLatestMessageWindow(messages, 10, {
      hasMoreBefore: false,
      hasMoreAfter: false,
      oldestMessageId: 'm0',
      newestMessageId: 'm5'
    })

    expect(window.authoritativeHasMoreBefore).toBe(false)
    expect(window.authoritativeHasMoreAfter).toBe(false)
    expect(window.authoritativeOldestMessageId).toBe('m0')
    expect(window.authoritativeNewestMessageId).toBe('m5')
    expect(window.hasMoreOlder).toBe(false)
    expect(isHistoryHeadLoaded(window)).toBe(true)
  })

  it('drops the carried paging end once a reconcile derives from a projection with a different boundary row', () => {
    const previousProjection = projection('a', 6)
    const committed: MessageWindow = createLatestMessageWindow(previousProjection, 10, {
      hasMoreBefore: false,
      hasMoreAfter: false
    })
    expect(committed.authoritativeOldestMessageId).toBe('a0')
    expect(committed.authoritativeNewestMessageId).toBe('a5')
    expect(isHistoryHeadLoaded(committed)).toBe(true)

    // The loaded projection was rebound to another route's rows (the moved
    // suffix lands under a new owner): the committed window is reconciled
    // against rows that its retained declaration never spoke about.
    const reboundProjection = projection('b', 8)
    const reconciled = reconcileMessageWindow(reboundProjection, previousProjection, committed)

    expect(reconciled.authoritativeHasMoreBefore).toBeUndefined()
    expect(reconciled.authoritativeHasMoreAfter).toBeUndefined()
    expect(isHistoryHeadLoaded(reconciled)).toBe(false)
  })

  it('keeps the carried paging end while the projection boundary row is unchanged', () => {
    const projectionAtFirst = projection('a', 6)
    const committed = createLatestMessageWindow(projectionAtFirst, 10, {
      hasMoreBefore: false,
      hasMoreAfter: false
    })
    // Same oldest row (a0) and same newest row (a5), fresh entities only.
    const refreshed = projectionAtFirst.map((entity) => ({ ...entity }))
    const reconciled = reconcileMessageWindow(refreshed, projectionAtFirst, committed)

    expect(reconciled.authoritativeHasMoreBefore).toBe(false)
    expect(isHistoryHeadLoaded(reconciled)).toBe(true)
  })

  it('keeps local resident rows traversable when the read reported the database end', () => {
    const messages = projection('m', 10)
    // Main declared no older page at m0, and the window displays only the newest
    // four groups: the resident older rows stay locally reachable, so the
    // authority never suppresses local traversal.
    const declared: WindowTransitionAuthority = {
      hasMoreBefore: false,
      hasMoreAfter: false,
      oldestMessageId: 'm0',
      newestMessageId: 'm9'
    }
    const window = createLatestMessageWindow(messages, 4, declared)

    expect(ids(window)).toEqual(['m9', 'm8', 'm7', 'm6'])
    expect(window.authoritativeHasMoreBefore).toBe(false)
    expect(window.hasMoreOlder).toBe(true)
    expect(isHistoryHeadLoaded(window)).toBe(false)
  })
  it('pins a caller-local flags-only declaration to the projection it was built for, without claiming a read', () => {
    const messages = projection('m', 6)
    // Local input with no rows (a caller building this very range): the historic
    // compatibility contract pins the flags to the receiving projection's own
    // boundary, and the window records that row as where they apply. It stays a
    // local declaration — never Main read provenance.
    const window = createLatestMessageWindow(messages, 10, { hasMoreBefore: true, hasMoreAfter: false })

    expect(window.authoritativeHasMoreBefore).toBe(true)
    expect(window.authoritativeOldestMessageId).toBe('m0')
    expect(window.authoritativeNewestMessageId).toBe('m5')
    expect(window.hasMoreNewer).toBe(false)
  })
})

describe('window authority: Main read provenance through restore and pagination', () => {
  // A Main window read declares its completeness flags for the rows it
  // returned. The declaration carries those rows so the viewport can tell
  // whether the read's edge IS the projection's edge; a read that declared a
  // different edge never becomes this projection's paging end.
  const readMeta = (overrides: Partial<FetchMessagesWindowMeta>): FetchMessagesWindowMeta => ({
    kind: 'around',
    completeness: 'window',
    topicId: 'topic',
    anchorMessageId: null,
    requested: { limit: 20 },
    firstMessageId: null,
    lastMessageId: null,
    returnedCount: 0,
    hasMoreBefore: false,
    hasMoreAfter: false,
    ...overrides
  })

  it('refuses a read that returned no row as a paging end for a populated projection', () => {
    const messages = projection('m', 10)
    const transition = applyWindowTransition({
      kind: 'latest',
      messages,
      budget: 4,
      authoritative: readWindowAuthority(
        readMeta({ firstMessageId: null, lastMessageId: null, hasMoreBefore: false, hasMoreAfter: false })
      )
    })
    const window = transition.kind === 'window' ? transition.window : null

    expect(window?.authoritativeHasMoreBefore).toBeUndefined()
    expect(window?.authoritativeHasMoreAfter).toBeUndefined()
    expect(isHistoryHeadLoaded(window)).toBe(false)
    // The bounded viewport omitted resident older rows: they stay traversable
    // locally even though the read reported the database end.
    expect(window?.hasMoreOlder).toBe(true)
  })

  it('keeps local traversal when a restore read declared a narrower older edge', () => {
    const messages = projection('m', 10)
    const restored = applyWindowTransition({
      kind: 'restore',
      loaded: messages,
      anchors: ['m9'],
      older: 3,
      newer: 3,
      // The read returned m4..m9, so its `hasMoreBefore: false` is a fact about
      // m4 only — not about this projection's head m0.
      authoritative: readWindowAuthority(
        readMeta({ firstMessageId: 'm4', lastMessageId: 'm9', hasMoreBefore: false, hasMoreAfter: false })
      )
    })
    const window = restored.kind === 'restored' ? restored.window : null

    expect(window?.authoritativeHasMoreBefore).toBeUndefined()
    // The newest edge did match (m9 IS this projection's tail), so that flag is
    // still this projection's own fact.
    expect(window?.authoritativeHasMoreAfter).toBe(false)
    expect(window?.hasMoreOlder).toBe(true)
    expect(isHistoryHeadLoaded(window)).toBe(false)
  })

  it('applies a restore read whose declared edges are this projection own edges', () => {
    const messages = projection('m', 10)
    const restored = applyWindowTransition({
      kind: 'restore',
      loaded: messages,
      anchors: ['m9'],
      older: 3,
      newer: 0,
      authoritative: readWindowAuthority(
        readMeta({ firstMessageId: 'm0', lastMessageId: 'm9', hasMoreBefore: false, hasMoreAfter: false })
      )
    })
    const window = restored.kind === 'restored' ? restored.window : null

    expect(window?.authoritativeHasMoreBefore).toBe(false)
    expect(window?.authoritativeOldestMessageId).toBe('m0')
    expect(window?.authoritativeNewestMessageId).toBe('m9')
    expect(window?.hasMoreOlder).toBe(false)
    expect(isHistoryHeadLoaded(window)).toBe(true)
  })

  const paginateOlder = (meta: FetchMessagesWindowMeta, messages: Message[], currentWindow: MessageWindow) => {
    const transition = derivePaginationWindow({
      direction: 'older',
      messages,
      currentWindow,
      additionalGroupCount: 2,
      responseWindow: readWindowAuthority(meta)
    })
    return transition.status === 'accepted' ? transition.window : null
  }

  it('pages onto resident rows without adopting a page read edge that is not the projection edge', () => {
    // Twelve resident rows; the bounded viewport shows the newest eight so the
    // projection keeps a resident older prefix the page read did not cover.
    const messages = projection('m', 12)
    const window = paginateOlder(
      readMeta({ firstMessageId: 'm3', lastMessageId: 'm8', hasMoreBefore: false, hasMoreAfter: false }),
      messages,
      createLatestMessageWindow(messages, 8)
    )

    expect(ids(window as MessageWindow)).toEqual(['m11', 'm10', 'm9', 'm8', 'm7', 'm6', 'm5', 'm4', 'm3', 'm2'])
    // The read only proved m3 was its own oldest row, so it cannot declare this
    // projection's head: the resident prefix stays locally traversable.
    expect(window?.authoritativeHasMoreBefore).toBeUndefined()
    expect(window?.hasMoreOlder).toBe(true)
    expect(isHistoryHeadLoaded(window)).toBe(false)
  })

  it('pages onto resident rows and stops when the page read reached the projection head', () => {
    const messages = projection('m', 12)
    const window = paginateOlder(
      readMeta({ firstMessageId: 'm0', lastMessageId: 'm3', hasMoreBefore: false, hasMoreAfter: false }),
      messages,
      createLatestMessageWindow(messages, 10)
    )

    expect(ids(window as MessageWindow)).toHaveLength(12)
    expect(window?.authoritativeHasMoreBefore).toBe(false)
    expect(window?.authoritativeOldestMessageId).toBe('m0')
    expect(window?.hasMoreOlder).toBe(false)
    expect(isHistoryHeadLoaded(window)).toBe(true)
  })
})
