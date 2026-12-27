import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus, UserMessageStatus } from '@renderer/types/newMessage'
import { describe, expect, it, vi } from 'vitest'

import type * as messageGroupsModule from '../messageGroups'
import { createMessageViewportGroupModel } from '../messageGroups'

const { buildCalls } = vi.hoisted(() => ({ buildCalls: { count: 0, inputLengths: [] as number[] } }))

vi.mock('../messageGroups', async (importOriginal) => {
  const actual = await importOriginal<typeof messageGroupsModule>()
  return {
    ...actual,
    createMessageViewportGroupModel: (messages: Message[]) => {
      buildCalls.count += 1
      buildCalls.inputLengths.push(messages.length)
      return actual.createMessageViewportGroupModel(messages)
    }
  }
})

import {
  createLatestMessageWindow,
  createOldestMessageWindow,
  derivePaginationWindow,
  MESSAGE_WINDOW_VIEWPORT_CAPACITY_CALIBRATION_DEFAULT,
  type MessageWindow,
  reconcileMessageWindow,
  reconcileWindowWithOutcome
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

const users = (count: number): Message[] => Array.from({ length: count }, (_, index) => message(`m${index}`))
const ids = (window: { displayMessages: Message[] }) => window.displayMessages.map(({ id }) => id)

const resetBuildCalls = () => {
  buildCalls.count = 0
  buildCalls.inputLengths = []
}

const expectSameWindow = (actual: MessageWindow, expected: MessageWindow) => {
  expect(actual.range).toEqual(expected.range)
  expect(actual.edge).toBe(expected.edge)
  expect(actual.displayMessages).toEqual(expected.displayMessages)
  expect(actual.displayGroups.map((group) => group.key)).toEqual(expected.displayGroups.map((group) => group.key))
  expect(actual.displayGroups.map((group) => group.semanticKey)).toEqual(
    expected.displayGroups.map((group) => group.semanticKey)
  )
  expect(actual.displayGroups.map((group) => group.range)).toEqual(expected.displayGroups.map((group) => group.range))
  expect(actual.displayGroups.map((group) => group.messages)).toEqual(
    expected.displayGroups.map((group) => group.messages)
  )
  expect(actual.groupCapacity).toBe(expected.groupCapacity)
  expect(actual.groupCount).toBe(expected.groupCount)
  expect(actual.hasMoreOlder).toBe(expected.hasMoreOlder)
  expect(actual.hasMoreNewer).toBe(expected.hasMoreNewer)
  expect(actual.oldestMessageId).toBe(expected.oldestMessageId)
  expect(actual.newestMessageId).toBe(expected.newestMessageId)
  expect(actual.authoritativeHasMoreBefore).toBe(expected.authoritativeHasMoreBefore)
  expect(actual.authoritativeHasMoreAfter).toBe(expected.authoritativeHasMoreAfter)
  expect(actual.authoritativeOldestMessageId).toBe(expected.authoritativeOldestMessageId)
  expect(actual.authoritativeNewestMessageId).toBe(expected.authoritativeNewestMessageId)
  expect(actual.boundedViewportObservability).toEqual(expected.boundedViewportObservability)
  expect(actual.paginationTarget).toBe(expected.paginationTarget)
}

describe('reconcile entity-only refresh', () => {
  it('refreshes latest-edge entities with zero group-model builds', () => {
    const v1: Message[] = [message('u1'), message('a1', 'assistant', 'q1'), message('a2', 'assistant', 'q1')]
    const win = createLatestMessageWindow(v1, 10)
    expect(win.groupCount).toBe(2)

    const v2u1: Message = { ...message('u1'), modelId: 'model-b', folded: true }
    const v2a1: Message = {
      ...message('a1', 'assistant', 'q1'),
      status: AssistantMessageStatus.ERROR,
      blocks: ['b9'],
      usage: { prompt_tokens: 3, completion_tokens: 7, total_tokens: 10 }
    }
    const v2a2: Message = { ...message('a2', 'assistant', 'q1'), blocks: ['b10'] }
    const v2: Message[] = [v2u1, v2a1, v2a2]

    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    // Same ordered ids with the same grouping identity: no model build at all.
    expect(buildCalls.count).toBe(0)
    expect(outcome.followsAppendedTail).toBe(false)

    const refreshed = outcome.window
    // The committed window carries the NEW refs, including hidden fields.
    expect(refreshed.displayMessages.find((m) => m.id === 'u1')).toBe(v2u1)
    expect(refreshed.displayMessages.find((m) => m.id === 'a1')).toBe(v2a1)
    expect(refreshed.displayMessages.find((m) => m.id === 'a2')).toBe(v2a2)
    expect(refreshed.displayMessages.find((m) => m.id === 'a1')?.status).toBe(AssistantMessageStatus.ERROR)
    expect(refreshed.displayMessages.find((m) => m.id === 'a1')?.blocks).toEqual(['b9'])
    expect(refreshed.displayMessages.find((m) => m.id === 'a1')?.usage?.total_tokens).toBe(10)
    expect(refreshed.displayMessages.find((m) => m.id === 'u1')?.folded).toBe(true)
    // Window coordination facts are preserved, not re-derived.
    expect(refreshed.range).toEqual(win.range)
    expect(refreshed.edge).toBe('latest')
    expect(refreshed.groupCapacity).toBe(win.groupCapacity)
    expect(refreshed.groupCount).toBe(2)
    expect(refreshed.hasMoreOlder).toBe(win.hasMoreOlder)
    expect(refreshed.hasMoreNewer).toBe(win.hasMoreNewer)
    expect(refreshed.authoritativeHasMoreBefore).toBe(win.authoritativeHasMoreBefore)
    expect(refreshed.authoritativeHasMoreAfter).toBe(win.authoritativeHasMoreAfter)
    expect(refreshed.boundedViewportObservability).toEqual(win.boundedViewportObservability)
    expect(refreshed.oldestMessageId).toBe(win.oldestMessageId)
    expect(refreshed.newestMessageId).toBe(win.newestMessageId)
    // Group structure (keys, order, ranges) is unchanged; members are new refs.
    expect(refreshed.displayGroups.map((group) => group.key)).toEqual(win.displayGroups.map((group) => group.key))
    expect(refreshed.displayGroups.map((group) => group.semanticKey)).toEqual(['message:user:u1', 'assistant:q1'])
    expect(refreshed.displayGroups.map((group) => group.range)).toEqual(win.displayGroups.map((group) => group.range))
    expect(refreshed.displayGroups.flatMap((group) => group.messages)).toEqual([v2u1, v2a1, v2a2])
  })

  it('refreshes a fixed-edge historical range without rebuilding', () => {
    const v1 = users(15)
    const win = createOldestMessageWindow(v1, 10)
    expect(win.edge).toBe('fixed')
    expect(win.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 9 })

    const v2 = v1.map((m, index) => (index === 3 || index === 14 ? { ...m, blocks: [`b${index}`] } : { ...m }))
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    expect(buildCalls.count).toBe(0)
    expect(outcome.followsAppendedTail).toBe(false)

    const refreshed = outcome.window
    expect(refreshed.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 9 })
    expect(refreshed.edge).toBe('fixed')
    // In-window entities are new refs; the out-of-window change stays out.
    expect(ids(refreshed)).toEqual(ids(win))
    expect(refreshed.displayMessages.find((m) => m.id === 'm3')).toBe(v2[3])
    expect(refreshed.displayMessages.find((m) => m.id === 'm3')?.blocks).toEqual(['b3'])
    expect(ids(refreshed)).not.toContain('m14')
  })

  it('regroups only the bounded displayed tail plus suffix on a strict-identity pure append', () => {
    const v1 = users(20)
    const win = createLatestMessageWindow(v1, 10)
    expect(win.range).toEqual({ oldestGroupIndex: 10, newestGroupIndex: 19 })
    const v2 = [...v1, message('m20')]

    resetBuildCalls()
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    expect(buildCalls.count).toBe(1)
    // The one builder pass covers the displayed tail (10 rows) plus the suffix.
    expect(buildCalls.inputLengths).toEqual([11])
    expect(outcome.followsAppendedTail).toBe(false)
    expect(ids(outcome.window)[0]).toBe('m20')
    expect(outcome.window.range).toEqual({ oldestGroupIndex: 10, newestGroupIndex: 20 })
  })

  it('falls back when prefix entities are cloned, preserving fresh refs and output', () => {
    const v1 = users(5)
    const win = createLatestMessageWindow(v1, 10)
    const clonedPrefix = v1.map((m) => ({ ...m }))
    const clonedAppend: Message[] = [...clonedPrefix, message('m5')]

    resetBuildCalls()
    const strict = reconcileWindowWithOutcome([...v1, message('m5')], v1, win)
    expect(buildCalls.inputLengths).toEqual([6])

    resetBuildCalls()
    const cloned = reconcileWindowWithOutcome(clonedAppend, v1, win)
    // Cloned prefix rows are not the same objects: full-length build, but the
    // derived window is identical and carries the fresh cloned refs.
    expect(buildCalls.inputLengths).toEqual([clonedAppend.length])
    expect(cloned.followsAppendedTail).toBe(false)
    expectSameWindow(cloned.window, strict.window)
    expect(cloned.window.displayMessages.find((m) => m.id === 'm0')).toBe(clonedPrefix[0])
    expect(cloned.window.displayMessages.find((m) => m.id === 'm0')?.blocks).toEqual([])
  })

  it('takes the full path on reorder and follows the new order', () => {
    const v1 = users(4)
    const win = createLatestMessageWindow(v1, 10)
    const v2 = [v1[0], v1[2], v1[1], v1[3]].map((m) => ({ ...m }))

    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(ids(outcome.window)).toEqual(['m3', 'm1', 'm2', 'm0'])
  })

  it('takes the full path on askId change and regroups', () => {
    const v1: Message[] = [message('u1'), message('a1', 'assistant', 'q1'), message('a2', 'assistant', 'q1')]
    const win = createLatestMessageWindow(v1, 10)
    expect(win.groupCount).toBe(2)

    const v2: Message[] = [
      { ...message('u1') },
      { ...message('a1', 'assistant', 'q1'), status: AssistantMessageStatus.ERROR, blocks: ['b9'] },
      { ...message('a2', 'assistant', 'q2') }
    ]
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(outcome.window.groupCount).toBe(3)
    expect(outcome.window.displayGroups.map((group) => group.messages.map(({ id }) => id))).toEqual([
      ['u1'],
      ['a1'],
      ['a2']
    ])
    expect(outcome.window.displayMessages.find((m) => m.id === 'a1')?.status).toBe(AssistantMessageStatus.ERROR)
  })

  it('takes the full path on delete and re-slices the newest capacity', () => {
    const v1 = users(6)
    const win = createLatestMessageWindow(v1, 4)
    expect(win.range).toEqual({ oldestGroupIndex: 2, newestGroupIndex: 5 })

    const v2 = [v1[0], v1[1], v1[2], v1[4], v1[5]].map((m) => ({ ...m }))
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(ids(outcome.window)).toEqual(['m5', 'm4', 'm2', 'm1'])
  })

  it('takes the full path when a reading row is held, keeping it resident', () => {
    const v1 = users(15)
    const win = createLatestMessageWindow(v1, 10)
    expect(win.range).toEqual({ oldestGroupIndex: 5, newestGroupIndex: 14 })

    const v2 = v1.map((m) => ({ ...m }))
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win, { retainMessageId: 'm2' })
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(ids(outcome.window)).toContain('m2')
  })

  it('covers a measured physical bottom on a strict-identity append and reports follow', () => {
    const v1 = users(20)
    const win = createLatestMessageWindow(v1, 10)
    const v2 = [...v1, message('m20')]

    resetBuildCalls()
    const outcome = reconcileWindowWithOutcome(v2, v1, win, { atPhysicalBottom: true })
    // Displayed tail (10 rows) plus the appended row; follow from the shared rule.
    expect(buildCalls.inputLengths).toEqual([11])
    expect(outcome.followsAppendedTail).toBe(true)
    expect(ids(outcome.window)[0]).toBe('m20')
  })

  it('takes the full path for a committed pagination target and retains it', () => {
    const v1 = users(30)
    const base = createLatestMessageWindow(v1, 10)
    const paged = derivePaginationWindow({
      direction: 'older',
      messages: v1,
      currentWindow: base,
      additionalGroupCount: 5,
      responseWindow: {}
    })
    expect(paged.status).toBe('accepted')
    if (paged.status !== 'accepted') throw new Error('unreachable')
    expect(paged.window.paginationTarget).toBe(true)

    const v2 = v1.map((m) => ({ ...m, blocks: m.id === 'm20' ? ['b20'] : [] }))
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, paged.window)
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(outcome.window.paginationTarget).toBe(true)
    expect(outcome.window.range).toEqual(paged.window.range)
    expect(outcome.window.displayMessages.find((m) => m.id === 'm20')).toBe(v2[20])
  })

  it('takes the full path when committed rows no longer resolve and rebuilds', () => {
    const v1 = users(5)
    const win = createLatestMessageWindow(v1, 10)
    const v2 = users(5).map((m) => ({ ...m, id: `n${m.id}` }))

    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(ids(outcome.window)).toEqual(['nm4', 'nm3', 'nm2', 'nm1', 'nm0'])
  })

  it('re-slices newest-capacity after retention releases instead of keeping the parked range', () => {
    const v1 = users(15)
    const win = createLatestMessageWindow(v1, 10)
    expect(win.range).toEqual({ oldestGroupIndex: 5, newestGroupIndex: 14 })

    // Round 1: a held reading row parks the latest window before the tail.
    buildCalls.count = 0
    const held = reconcileWindowWithOutcome(v1, v1, win, { retainMessageId: 'm2' })
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(held.window.range).toEqual({ oldestGroupIndex: 2, newestGroupIndex: 11 })
    expect(held.window.hasMoreNewer).toBe(true)

    // Round 2: the hold is released and only entities change (same ids).
    const v2 = v1.map((m) => (m.id === 'm14' ? { ...m, blocks: ['btail'] } : { ...m }))
    buildCalls.count = 0
    const released = reconcileWindowWithOutcome(v2, v1, held.window)
    // The parked range must not survive the release: the full derivation runs.
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(released.followsAppendedTail).toBe(false)
    expect(released.window.range).toEqual({ oldestGroupIndex: 5, newestGroupIndex: 14 })
    expect(released.window.hasMoreNewer).toBe(false)
    expect(released.window.newestMessageId).toBe('m14')
    expect(released.window.displayMessages.find((m) => m.id === 'm14')).toBe(v2[14])
    expect(released.window.displayMessages.find((m) => m.id === 'm14')?.blocks).toEqual(['btail'])
  })

  it('still refreshes a tail latest window with zero builds when authority reports more newer', () => {
    const v1 = users(15)
    const win = createLatestMessageWindow(v1, 10, { hasMoreBefore: false, hasMoreAfter: true })
    expect(win.range).toEqual({ oldestGroupIndex: 5, newestGroupIndex: 14 })
    // At the resident tail, yet the flag reads true from authority — the gate
    // must prove the tail by row identity, never by this flag.
    expect(win.hasMoreNewer).toBe(true)
    expect(win.newestMessageId).toBe('m14')

    const v2 = v1.map((m) => ({ ...m }))
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    expect(buildCalls.count).toBe(0)
    expect(outcome.window.range).toEqual({ oldestGroupIndex: 5, newestGroupIndex: 14 })
    expect(outcome.window.hasMoreNewer).toBe(true)
    expect(outcome.window.authoritativeHasMoreAfter).toBe(true)
    expect(outcome.window.displayMessages.find((m) => m.id === 'm14')).toBe(v2[14])
  })

  it('fills an underfilled fixed range on same-structure entities instead of preserving it', () => {
    // A route-switch residue: the committed fixed range no longer resolves in
    // the new projection, so the full derivation clamps the old indexes
    // ({0,4} of 15 groups) into an underfilled fixed window.
    const routeA = ['a0', 'a1', 'a2', 'a3', 'a4'].map((id) => message(id))
    const winA = createOldestMessageWindow(routeA, 10)
    expect(winA.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 4 })
    const v1 = users(15)
    const residue = reconcileWindowWithOutcome(v1, v1.slice(0, 5), winA)
    expect(residue.window.edge).toBe('fixed')
    expect(residue.window.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 4 })
    expect(residue.window.groupCount).toBe(5)

    // Same-structure entity update: the original fixed derivation fills the
    // under-capacity range toward newer ({0,4} → {0,9}).
    const v2 = v1.map((m) => (m.id === 'm8' ? { ...m, blocks: ['b8'] } : { ...m }))
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, residue.window)
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(outcome.window.edge).toBe('fixed')
    expect(outcome.window.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 9 })
    expect(ids(outcome.window)).toEqual(['m9', 'm8', 'm7', 'm6', 'm5', 'm4', 'm3', 'm2', 'm1', 'm0'])
    expect(outcome.window.displayMessages.find((m) => m.id === 'm8')?.blocks).toEqual(['b8'])
    expect(outcome.window.displayMessages.find((m) => m.id === 'm8')).toBe(v2[8])
  })

  it('conservatively rebuilds a cover-all small fixed window with identical output', () => {
    // Whole history under capacity: provably stable, but the simple
    // groupCount < capacity gate declines it — extra model builds, no semantic
    // change. This test locks that cost.
    const v1 = users(4)
    const win = createOldestMessageWindow(v1, 10)
    expect(win.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 3 })

    const v2 = v1.map((m) => ({ ...m, blocks: m.id === 'm1' ? ['b1'] : [] }))
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v2, v1, win)
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(outcome.window.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 3 })
    expect(outcome.window.edge).toBe('fixed')
    expect(ids(outcome.window)).toEqual(['m3', 'm2', 'm1', 'm0'])
    expect(outcome.window.displayMessages.find((m) => m.id === 'm1')).toBe(v2[1])
  })

  it('falls back to a newest-capacity rebuild for an empty committed window', () => {
    const empty = createLatestMessageWindow([], 10)
    expect(empty.range).toBeNull()

    const v1 = users(4)
    buildCalls.count = 0
    const outcome = reconcileWindowWithOutcome(v1, [], empty)
    expect(buildCalls.count).toBeGreaterThan(0)
    expect(ids(outcome.window)).toEqual(['m3', 'm2', 'm1', 'm0'])
    expect(outcome.window.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: 3 })
  })
})

describe('reconcile parked pure-append fast path', () => {
  const turn = (index: number): Message[] => [message(`u${index}`), message(`a${index}`, 'assistant', `u${index}`)]
  const conversation = (turnCount: number, from = 0): Message[] =>
    Array.from({ length: turnCount }, (_, offset) => turn(from + offset)).flat()

  it('staged user plus assistant stub: bounded tail build, identical to the full derivation', () => {
    const v1 = conversation(30)
    const win = createLatestMessageWindow(v1, 10)
    expect(win.range).toEqual({ oldestGroupIndex: 50, newestGroupIndex: 59 })

    // Staged send with strict prefix identity: the same entity objects, then
    // the new user row and its stub.
    const stub: Message = {
      ...message('a30', 'assistant', 'u30'),
      status: AssistantMessageStatus.PROCESSING,
      blocks: ['stub-block']
    }
    const v2: Message[] = [...v1, message('u30'), stub]

    resetBuildCalls()
    const fast = reconcileWindowWithOutcome(v2, v1, win)
    // One builder pass over the displayed tail (10 rows) plus the suffix (2).
    expect(buildCalls.inputLengths).toEqual([12])

    // Oracle: the same commit forced onto the full derivation by cloning one
    // prefix row (strict identity fails there) while restoring its content, so
    // the id-based full parked expansion derives the identical window.
    const oraclePrefix = v1.map((m, index) => (index === 0 ? { ...m } : m))
    const oracleMessages: Message[] = [...oraclePrefix, v2.at(-2) as Message, stub]
    resetBuildCalls()
    const evictedHold = reconcileWindowWithOutcome(oracleMessages, v1, win)
    expect(buildCalls.inputLengths).toEqual([v2.length])
    expectSameWindow(fast.window, evictedHold.window)
    expect(fast.followsAppendedTail).toBe(evictedHold.followsAppendedTail)
    expect(fast.window.displayMessages.find((m) => m.id === 'u30')).toBe(v2.at(-2))
    expect(fast.window.displayMessages.find((m) => m.id === 'a30')).toBe(stub)
    expect(fast.window.displayMessages.find((m) => m.id === 'a30')?.status).toBe(AssistantMessageStatus.PROCESSING)
    expect(fast.window.newestMessageId).toBe('a30')
    expect(fast.window.oldestMessageId).toBe(win.oldestMessageId)
  })

  it('staged send in two dispatches (user, then stub): production bottom follows on both', () => {
    const v1 = conversation(30)
    const win = createLatestMessageWindow(v1, 10)
    expect(win.range).toEqual({ oldestGroupIndex: 50, newestGroupIndex: 59 })

    const newUser = message('u30')
    const stub: Message = {
      ...message('a30', 'assistant', 'u30'),
      status: AssistantMessageStatus.PROCESSING,
      blocks: ['stub-block']
    }
    const afterUser: Message[] = [...v1, newUser]
    const afterStub: Message[] = [...afterUser, stub]

    // Dispatch 1: the user row lands. Bounded build [11], follow true.
    resetBuildCalls()
    const first = reconcileWindowWithOutcome(afterUser, v1, win, { atPhysicalBottom: true })
    expect(buildCalls.inputLengths).toEqual([11])
    expect(first.followsAppendedTail).toBe(true)
    expect(first.window.displayMessages.find((m) => m.id === 'u30')).toBe(newUser)
    expect(first.window.newestMessageId).toBe('u30')

    // Dispatch 2: the assistant stub lands on the dispatch-1 window.
    resetBuildCalls()
    const second = reconcileWindowWithOutcome(afterStub, afterUser, first.window, {
      atPhysicalBottom: true
    })
    expect(buildCalls.inputLengths).toEqual([12])
    expect(second.followsAppendedTail).toBe(true)
    expect(second.window.displayMessages.find((m) => m.id === 'a30')).toBe(stub)
    expect(second.window.newestMessageId).toBe('a30')
    expect(second.window.oldestMessageId).toBe(win.oldestMessageId)

    // Full-derivation oracle for dispatch 2 (one cloned prefix row), window
    // AND follow compared.
    const oracleMessages2: Message[] = [{ ...v1[0] }, ...afterStub.slice(1)]
    resetBuildCalls()
    const oracle2 = reconcileWindowWithOutcome(oracleMessages2, afterUser, first.window, {
      atPhysicalBottom: true
    })
    expect(buildCalls.inputLengths).toEqual([afterStub.length])
    expectSameWindow(second.window, oracle2.window)
    expect(second.followsAppendedTail).toBe(oracle2.followsAppendedTail)
    expect(oracle2.followsAppendedTail).toBe(true)

    // Reading (no measured bottom) on the same dispatch: same window, no follow.
    resetBuildCalls()
    const reading = reconcileWindowWithOutcome(afterStub, afterUser, first.window, {
      atPhysicalBottom: false
    })
    expect(buildCalls.inputLengths).toEqual([12])
    expect(reading.followsAppendedTail).toBe(false)
    expectSameWindow(reading.window, second.window)
  })

  it('merges a same-role/askId seam group and keeps a new group otherwise', () => {
    const v1: Message[] = [
      message('u1'),
      message('a1', 'assistant', 'u1'),
      message('u2'),
      message('a2', 'assistant', 'u2')
    ]
    const win = createLatestMessageWindow(v1, 10)
    expect(win.groupCount).toBe(4)

    const sameSeam: Message[] = [...v1, { ...message('a3', 'assistant', 'u2'), blocks: ['seam'] }]
    resetBuildCalls()
    const merged = reconcileWindowWithOutcome(sameSeam, v1, win)
    // Displayed tail (4 rows) plus the one appended row: exactly one bounded
    // build, the builder merging the seam group itself.
    expect(buildCalls.inputLengths).toEqual([5])
    expect(merged.window.groupCount).toBe(4)
    expect(merged.window.displayGroups.at(-1)?.messages.map((m) => m.id)).toEqual(['a2', 'a3'])
    expect(merged.window.displayGroups.at(-1)?.key).toBe('assistant:u2:a2')
    expect(merged.window.displayGroups.at(-1)?.range).toEqual({ start: 3, end: 4 })
    expect(merged.window.displayMessages.find((m) => m.id === 'a3')).toBe(sameSeam.at(-1))

    // Oracle equality: the controlled fallback (one cloned prefix row defeats
    // strict identity; the id-only full expansion is unchanged) derives the
    // identical seam-merged window from a full-length build.
    const seamOracleMessages: Message[] = [{ ...v1[0] }, ...v1.slice(1), sameSeam.at(-1) as Message]
    resetBuildCalls()
    const seamOracle = reconcileWindowWithOutcome(seamOracleMessages, v1, win)
    expect(buildCalls.inputLengths).toEqual([sameSeam.length])
    expectSameWindow(merged.window, seamOracle.window)

    const newGroup: Message[] = [...v1, message('u3'), message('a4', 'assistant', 'u3')]
    resetBuildCalls()
    const split = reconcileWindowWithOutcome(newGroup, v1, win)
    expect(buildCalls.inputLengths).toEqual([6])
    expect(split.window.groupCount).toBe(6)
    expect(split.window.displayGroups.map((group) => group.messages.map((m) => m.id))).toEqual([
      ['u1'],
      ['a1'],
      ['u2'],
      ['a2'],
      ['u3'],
      ['a4']
    ])
  })
  it('preserves authority scoping across the append on a strict-identity prefix', () => {
    const v1 = conversation(8)
    const scopedWin = createLatestMessageWindow(v1, 20, {
      provenance: 'read',
      hasMoreBefore: true,
      hasMoreAfter: false,
      oldestMessageId: 'u0',
      newestMessageId: 'a7'
    })
    expect(scopedWin.authoritativeHasMoreBefore).toBe(true)
    expect(scopedWin.authoritativeHasMoreAfter).toBe(false)

    const v2: Message[] = [...v1, message('u8'), message('a8', 'assistant', 'u8')]
    resetBuildCalls()
    const outcome = reconcileWindowWithOutcome(v2, v1, scopedWin)
    // Displayed tail (16 rows) plus the two appended rows.
    expect(buildCalls.inputLengths).toEqual([18])
    // Scoped newer fact was declared on the old tail a7: stale after append.
    expect(outcome.window.authoritativeHasMoreAfter).toBeUndefined()
    expect(outcome.window.authoritativeNewestMessageId).toBeUndefined()
    expect(outcome.window.hasMoreNewer).toBe(false)
    // Older scoped fact still names the projection head u0: pinned.
    expect(outcome.window.authoritativeHasMoreBefore).toBe(true)
    expect(outcome.window.authoritativeOldestMessageId).toBe('u0')
    expect(outcome.window.hasMoreOlder).toBe(true)

    // Unrowed (legacy) flags carry no declaring row, so the retained local
    // declaration stays pinned to the new projection edges.
    const unscopedWin: MessageWindow = {
      ...createLatestMessageWindow(v1, 20, { hasMoreBefore: false, hasMoreAfter: true }),
      authoritativeOldestMessageId: undefined,
      authoritativeNewestMessageId: undefined
    }
    resetBuildCalls()
    const unscoped = reconcileWindowWithOutcome(v2, v1, unscopedWin)
    expect(buildCalls.inputLengths).toEqual([18])
    expect(unscoped.window.authoritativeHasMoreBefore).toBe(false)
    expect(unscoped.window.authoritativeOldestMessageId).toBe('u0')
    expect(unscoped.window.authoritativeHasMoreAfter).toBe(true)
    expect(unscoped.window.authoritativeNewestMessageId).toBe('a8')
    expect(unscoped.window.hasMoreOlder).toBe(false)
    expect(unscoped.window.hasMoreNewer).toBe(true)
  })

  it('trims the older edge at the 200 cap identically to the full derivation', () => {
    const cap = MESSAGE_WINDOW_VIEWPORT_CAPACITY_CALIBRATION_DEFAULT
    const v1 = conversation(cap / 2 - 2)
    const win = createLatestMessageWindow(v1, cap)
    expect(win.groupCount).toBe(cap - 4)
    expect(win.range).toEqual({ oldestGroupIndex: 0, newestGroupIndex: cap - 5 })

    const v2: Message[] = [...v1, ...conversation(3, cap / 2 - 2)]
    resetBuildCalls()
    const fast = reconcileWindowWithOutcome(v2, v1, win)
    // Whole-history parity case (no saving claimed): the window displays the
    // entire projection, so the bounded tail equals the full projection here.
    expect(buildCalls.inputLengths).toEqual([v2.length])
    expect(fast.window.groupCount).toBe(cap)
    expect(fast.window.groupCapacity).toBe(cap)
    expect(fast.window.range).toEqual({ oldestGroupIndex: 2, newestGroupIndex: cap + 1 })
    expect(fast.window.boundedViewportObservability).toEqual({
      calibrationDefault: cap,
      boundedCapacity: cap,
      didTrim: true,
      trimmedGroups: 2,
      trimmedEdge: 'older'
    })
    expect(fast.window.hasMoreOlder).toBe(true)
    expect(fast.window.hasMoreNewer).toBe(false)

    // Oracle via the same controlled fallback as the staged case above.
    const oracleMessages: Message[] = [{ ...v1[0] }, ...v1.slice(1), ...v2.slice(v1.length)]
    resetBuildCalls()
    const oracle = reconcileWindowWithOutcome(oracleMessages, v1, win)
    expect(buildCalls.inputLengths).toEqual([v2.length])
    expectSameWindow(fast.window, oracle.window)
    expect(fast.followsAppendedTail).toBe(oracle.followsAppendedTail)
  })
  it('covers the production bottom, falls back for held rows, pagination, and non-append commits', () => {
    const v1 = conversation(6)
    const win = createLatestMessageWindow(v1, 20)
    const appended: Message[] = [...v1, message('u6'), message('a6', 'assistant', 'u6')]

    // Production shape: measured physical bottom, no held row. The fast path
    // covers it and the follow verdict comes from the shared rule; the
    // baseline (full derivation) derives the identical window and follow.
    resetBuildCalls()
    const bottom = reconcileWindowWithOutcome(appended, v1, win, { atPhysicalBottom: true })
    expect(buildCalls.inputLengths).toEqual([14])
    expect(bottom.followsAppendedTail).toBe(true)
    expect(ids(bottom.window)[0]).toBe('a6')

    const oracleMessages: Message[] = [{ ...v1[0] }, ...v1.slice(1), ...appended.slice(v1.length)]
    resetBuildCalls()
    const bottomOracle = reconcileWindowWithOutcome(oracleMessages, v1, win, {
      atPhysicalBottom: true
    })
    expect(buildCalls.inputLengths).toEqual([appended.length])
    expectSameWindow(bottom.window, bottomOracle.window)
    expect(bottomOracle.followsAppendedTail).toBe(true)

    // Reading at the bottom is untouched geometrically: same window, no follow.
    resetBuildCalls()
    const reading = reconcileWindowWithOutcome(appended, v1, win, { atPhysicalBottom: false })
    expect(buildCalls.inputLengths).toEqual([14])
    expect(reading.followsAppendedTail).toBe(false)
    expectSameWindow(reading.window, bottom.window)

    // A held reading row still owns the commit: full derivation, baseline
    // follow semantics (the held row is inside the newest range here).
    resetBuildCalls()
    const held = reconcileWindowWithOutcome(appended, v1, win, { retainMessageId: 'u1', atPhysicalBottom: true })
    expect(buildCalls.inputLengths).toEqual([appended.length])
    expect(held.window.displayMessages.map((m) => m.id)).toContain('u1')
    expect(held.followsAppendedTail).toBe(true)

    const paginated: MessageWindow = { ...win, paginationTarget: true }
    resetBuildCalls()
    const paged = reconcileWindowWithOutcome(appended, v1, paginated, { atPhysicalBottom: false })
    expect(buildCalls.inputLengths).toEqual([appended.length])
    expect(paged.window.paginationTarget).toBe(true)
    expect(ids(paged.window)).not.toContain('u6')
    expect(paged.followsAppendedTail).toBe(false)

    // Prefix role drift under the same id: not a pure append of the grouping.
    const drifted: Message[] = [...appended]
    const driftSource = appended[1]
    if (!driftSource) throw new Error('unreachable')
    drifted[1] = { ...driftSource, role: 'user', askId: undefined }
    resetBuildCalls()
    const drift = reconcileWindowWithOutcome(drifted, v1, win)
    expect(buildCalls.inputLengths).toEqual([drifted.length])
    expect(drift.window.displayMessages.find((m) => m.id === 'a0')?.role).toBe('user')

    // Duplicate suffix id: grouping ambiguity falls back.
    const duplicated: Message[] = [...v1, message('u6'), message('u6')]
    resetBuildCalls()
    reconcileWindowWithOutcome(duplicated, v1, win)
    // Bounded tail build detects the duplicate, then the full fallback builds.
    expect(buildCalls.inputLengths).toEqual([duplicated.length, duplicated.length])

    // Unparked window (displayed newest is not the previous tail): no extension.
    const unparked = reconcileMessageWindow(appended, v1, createOldestMessageWindow(v1, 4))
    expect(ids(unparked)).not.toContain('u6')
  })

  it('falls back to the full derivation for corrupted windows and non-append projections', () => {
    const base = conversation(6)
    const baseWindow = createLatestMessageWindow(base, 6)
    expect(baseWindow.range).toEqual({ oldestGroupIndex: 6, newestGroupIndex: 11 })
    const baseAppended: Message[] = [...base, message('u6'), message('a6', 'assistant', 'u6')]

    const withGroup = (
      patch: (group: MessageWindow['displayGroups'][number]) => MessageWindow['displayGroups'][number]
    ) => ({
      ...baseWindow,
      displayGroups: baseWindow.displayGroups.map((group, index) =>
        index === baseWindow.displayGroups.length - 1 ? patch(group) : group
      )
    })
    // Helper-consistent partial-oldest window: the committed range still ends
    // at the previous tail group, but the displayed tail starts mid-group (its
    // first group is a partial slice of the true group). The baseline
    // re-derives the full group; the fast path must fall back before building.
    // Built with the canonical builder over the partial slice, ranges shifted
    // to full-projection coordinates.
    // Helper-consistent partial-oldest window: a multi-assistant conversation
    // whose displayed tail starts at the SECOND assistant of one askId group,
    // i.e. mid-group. The committed range still ends at the previous tail
    // group and every committed group matches the canonical builder over the
    // partial slice; only the predecessor shares the first displayed row's
    // semantic key. The baseline re-derives the full group; the fast path
    // must fall back before building.
    const partialBase: Message[] = [...conversation(1), message('a0b', 'assistant', 'u0'), ...conversation(5, 1)]
    const partialPrevious = [...partialBase]
    const partialAppended: Message[] = [...partialBase, message('u6'), message('a6', 'assistant', 'u6')]
    const partialWindow: MessageWindow = (() => {
      const partialOffset = 2
      const partialSlice = partialBase.slice(partialOffset)
      const partialModel = createMessageViewportGroupModel(partialSlice)
      const partialGroups = partialModel.groups.map((group) => ({
        ...group,
        range: { start: group.range.start + partialOffset, end: group.range.end + partialOffset }
      }))
      return {
        ...createLatestMessageWindow(partialBase, 100),
        range: { oldestGroupIndex: 12 - partialGroups.length, newestGroupIndex: 11 },
        displayMessages: partialSlice.toReversed(),
        displayGroups: partialGroups,
        groupCount: partialGroups.length,
        oldestMessageId: partialSlice[0]?.id,
        newestMessageId: partialSlice.at(-1)?.id
      }
    })()

    const swappedDisplay = [...baseWindow.displayMessages]
    const swapFirst = swappedDisplay[1]
    const swapSecond = swappedDisplay[2]
    if (!swapFirst || !swapSecond) throw new Error('unreachable')
    swappedDisplay[1] = swapSecond
    swappedDisplay[2] = swapFirst

    const duplicatePrefixPrevious = base.map((m, index) => (index === 2 ? { ...m, id: 'a0' } : m))
    const reordered: Message[] = [...baseAppended]
    const reorderSource = reordered[2]
    if (!reorderSource) throw new Error('unreachable')
    const reorderTarget = baseAppended[3]
    if (!reorderTarget) throw new Error('unreachable')
    reordered[2] = reorderTarget
    reordered[3] = reorderSource
    const replaced: Message[] = baseAppended.map((m, index) => (index === 5 ? { ...m, id: 'a2x' } : m))

    // Bounded tail build (displayed 6 rows) precedes the full fallback for
    // the corrupted-window cases; pure non-append shapes never reach it.
    const boundedTail = 8
    const cases: {
      name: string
      messages: Message[]
      previous: Message[]
      window: MessageWindow
      expectedBuilds: number[]
    }[] = [
      {
        name: 'range oldest index',
        messages: baseAppended,
        previous: base,
        window: { ...baseWindow, range: { oldestGroupIndex: 5, newestGroupIndex: 11 } },
        // Scalar range proof fails before any build.
        expectedBuilds: [baseAppended.length]
      },
      {
        name: 'range newest index',
        messages: baseAppended,
        previous: base,
        window: { ...baseWindow, range: { oldestGroupIndex: 6, newestGroupIndex: 10 } },
        // displayGroups.length no longer matches the corrupted range.
        expectedBuilds: [baseAppended.length]
      },
      {
        name: 'group range start',
        messages: baseAppended,
        previous: base,
        window: withGroup((group) => ({ ...group, range: { ...group.range, start: group.range.start + 1 } })),
        expectedBuilds: [boundedTail, baseAppended.length]
      },
      {
        name: 'group range end',
        messages: baseAppended,
        previous: base,
        window: withGroup((group) => ({ ...group, range: { ...group.range, end: group.range.end + 1 } })),
        expectedBuilds: [boundedTail, baseAppended.length]
      },
      {
        name: 'group key',
        messages: baseAppended,
        previous: base,
        window: withGroup((group) => ({ ...group, key: 'bogus' })),
        expectedBuilds: [boundedTail, baseAppended.length]
      },
      {
        name: 'group semanticKey',
        messages: baseAppended,
        previous: base,
        window: withGroup((group) => ({ ...group, semanticKey: 'assistant:bogus' })),
        expectedBuilds: [boundedTail, baseAppended.length]
      },
      {
        name: 'display order',
        messages: baseAppended,
        previous: base,
        window: { ...baseWindow, displayMessages: swappedDisplay },
        expectedBuilds: [boundedTail, baseAppended.length]
      },
      {
        name: 'oldest boundary id',
        messages: baseAppended,
        previous: base,
        window: { ...baseWindow, oldestMessageId: 'nope' },
        expectedBuilds: [boundedTail, baseAppended.length]
      },
      {
        name: 'newest boundary id',
        messages: baseAppended,
        previous: base,
        window: { ...baseWindow, newestMessageId: 'nope' },
        expectedBuilds: [boundedTail, baseAppended.length]
      },
      {
        name: 'partial oldest group',
        messages: partialAppended,
        previous: partialPrevious,
        window: partialWindow,
        // Predecessor guard falls back before any bounded build.
        expectedBuilds: [partialAppended.length]
      },
      {
        name: 'duplicate prefix ids',
        messages: [...duplicatePrefixPrevious, message('u6'), message('a6', 'assistant', 'u6')],
        previous: duplicatePrefixPrevious,
        window: baseWindow,
        // The duplicate sits outside the displayed tail: the bounded build
        // never sees it, and the derived window is still identical (the
        // oracle comparison below proves it).
        expectedBuilds: [boundedTail]
      },
      {
        name: 'suffix collides with prefix id',
        messages: [...base, message('a5', 'assistant', 'u6')],
        previous: base,
        window: baseWindow,
        expectedBuilds: [boundedTail - 1, base.length + 1]
      },
      {
        name: 'reorder',
        messages: reordered,
        previous: base,
        window: baseWindow,
        expectedBuilds: [baseAppended.length]
      },
      {
        name: 'middle insertion',
        messages: [...base.slice(0, 4), message('uX'), ...base.slice(4), message('u6')],
        previous: base,
        window: baseWindow,
        expectedBuilds: [base.length + 2]
      },
      {
        name: 'deletion',
        messages: [...base.filter((_, index) => index !== 3), message('u6')],
        previous: base,
        window: baseWindow,
        expectedBuilds: [base.length]
      },
      {
        name: 'id replacement',
        messages: replaced,
        previous: base,
        window: baseWindow,
        expectedBuilds: [baseAppended.length]
      }
    ]

    for (const testCase of cases) {
      resetBuildCalls()
      const candidate = reconcileWindowWithOutcome(testCase.messages, testCase.previous, testCase.window)
      expect(buildCalls.inputLengths, testCase.name).toEqual(testCase.expectedBuilds)

      // Oracle: the same commit on the full derivation. A cloned first prefix
      // row defeats strict identity while restoring its content, so the
      // id-based full derivation is unchanged.
      const oracleMessages: Message[] = [{ ...testCase.messages[0] }, ...testCase.messages.slice(1)]
      resetBuildCalls()
      const oracle = reconcileWindowWithOutcome(oracleMessages, testCase.previous, testCase.window)
      expect(buildCalls.inputLengths, testCase.name).toEqual([testCase.messages.length])
      expectSameWindow(candidate.window, oracle.window)
      expect(candidate.followsAppendedTail).toBe(oracle.followsAppendedTail)
    }
  })
})
