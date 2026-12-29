import { loggerService } from '@logger'
import type { Message } from '@renderer/types/newMessage'
import type { FetchMessagesWindowRequest, FetchMessagesWindowResponse } from '@shared/chatDb'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { hydrateSelectionRangeResident, isSameResidentBase } from '../selectionRangeHydration'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), silly: vi.fn() }) }
}))

const TOPIC = 'hydration-topic'
const logger = loggerService.withContext('test')
void logger

/** Route of N turns; turn i = user `u{i}` + assistant `a{i}` (askId `u{i}`). */
function makeRoute(turnCount: number, branchOfTurn: (turn: number) => string | null = () => null): Message[] {
  const out: Message[] = []
  for (let turn = 0; turn < turnCount; turn++) {
    const branchId = branchOfTurn(turn)
    out.push({
      id: `u${turn}`,
      topicId: TOPIC,
      branchId,
      role: 'user',
      assistantId: 'assistant-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      blocks: []
    } as Message)
    out.push({
      id: `a${turn}`,
      topicId: TOPIC,
      branchId,
      askId: `u${turn}`,
      role: 'assistant',
      assistantId: 'assistant-1',
      createdAt: '2026-01-01T00:00:01.000Z',
      status: 'success',
      blocks: []
    } as Message)
  }
  return out
}

const turnMessages = (route: Message[], turn: number): Message[] =>
  route.filter((m) => m.id === `u${turn}` || m.id === `a${turn}`)

/** Main-like around stub: before/after count whole groups around the anchor group (1..100 enforced by contract). */
function makeMainStub(route: Message[], branchId: string | null) {
  const groupIndexOf = (messageId: string): number => {
    const idx = route.findIndex((m) => m.id === messageId)
    if (idx < 0) return -1
    const askId = route[idx].role === 'user' ? route[idx].id : route[idx].askId
    return route.findIndex((m) => m.id === askId) / 2
  }
  const readAroundWindow = vi.fn(async (req: FetchMessagesWindowRequest): Promise<FetchMessagesWindowResponse> => {
    if (req.kind !== 'around') throw new Error('around only')
    const anchorGroup = groupIndexOf(req.anchorMessageId)
    const startTurn = Math.max(0, anchorGroup - req.before)
    const endTurn = Math.min(route.length / 2 - 1, anchorGroup + req.after)
    const messages = route.slice(startTurn * 2, endTurn * 2 + 2)
    const mutableMessageIds = messages
      .filter((m) => (m.branchId ?? null) === (req.branchId ?? branchId))
      .map((m) => m.id)
    return {
      messages,
      blocks: [],
      mutableMessageIds,
      window: {
        kind: 'around',
        completeness: 'window',
        topicId: req.topicId,
        anchorMessageId: req.anchorMessageId,
        requested: { before: req.before, after: req.after },
        firstMessageId: messages[0]?.id ?? null,
        lastMessageId: messages[messages.length - 1]?.id ?? null,
        returnedCount: messages.length,
        hasMoreBefore: startTurn > 0,
        hasMoreAfter: endTurn < route.length / 2 - 1
      }
    } as unknown as FetchMessagesWindowResponse
  })
  return readAroundWindow
}

const coverageIds = (route: Message[], fromTurn: number, toTurn: number): string[] =>
  route.slice(fromTurn * 2, toTurn * 2 + 2).map((m) => m.id)

describe('hydrateSelectionRangeResident', () => {
  beforeEach(() => vi.clearAllMocks())

  /** Coverage must appear as one contiguous run; window overshoot beyond it is allowed (scroll parity). */
  function expectContiguousCoverage(messages: Message[], coverage: string[]) {
    const ids = messages.map((m) => m.id)
    const start = ids.indexOf(coverage[0])
    expect(start).toBeGreaterThanOrEqual(0)
    expect(ids.slice(start, start + coverage.length)).toEqual(coverage)
  }

  it('chains around reads beyond one 100-group page until predecessor..following are resident', async () => {
    const route = makeRoute(250)
    const readAroundWindow = makeMainStub(route, null)
    const existing = turnMessages(route, 240)
    // Selected span 10..240; coverage adds predecessor turn 9 and following turn 241.
    const result = await hydrateSelectionRangeResident({
      topicId: TOPIC,
      branchId: null,
      coverageMessageIds: coverageIds(route, 9, 241),
      predecessorMessageId: 'a9',
      firstSelectedMessageId: 'u10',
      predecessorAlreadyMutable: false,
      deps: { existingMessages: () => existing, readAroundWindow }
    })

    expect(result.status).toBe('hydrated')
    if (result.status !== 'hydrated') return
    expect(result.changed).toBe(true)
    // More than one bounded page was needed (233 groups cannot fit one 1..100 read).
    expect(readAroundWindow.mock.calls.length).toBeGreaterThanOrEqual(3)
    for (const call of readAroundWindow.mock.calls) {
      const req = call[0] as Extract<FetchMessagesWindowRequest, { kind: 'around' }>
      expect(req.before).toBeLessThanOrEqual(100)
      expect(req.after).toBeLessThanOrEqual(100)
    }
    expectContiguousCoverage(result.messages, coverageIds(route, 9, 241))
    expect(result.mutableMessageIds).toContain('a9')
    expect(new Set(result.mutableMessageIds).size).toBe(result.mutableMessageIds.length)
  })

  it('publishes resident rows for a mixed inherited selection but never invents their mutability', async () => {
    // Turns <100 are inherited ancestors (branchId null) on branch-a's effective route.
    const route = makeRoute(200, (turn) => (turn < 100 ? null : 'branch-a'))
    const readAroundWindow = makeMainStub(route, 'branch-a')
    const existing = turnMessages(route, 150)
    const result = await hydrateSelectionRangeResident({
      topicId: TOPIC,
      branchId: 'branch-a',
      coverageMessageIds: coverageIds(route, 89, 161),
      predecessorMessageId: 'a89',
      firstSelectedMessageId: 'u90',
      predecessorAlreadyMutable: false,
      deps: { existingMessages: () => existing, readAroundWindow }
    })

    expect(result.status).toBe('hydrated')
    if (result.status !== 'hydrated') return
    // Resident coverage is complete (inherited rows included)...
    expectContiguousCoverage(result.messages, coverageIds(route, 89, 161))
    // ...but Main's capability still excludes every inherited member, so the
    // whole-batch writable gate stays closed for the mixed selection.
    expect(result.mutableMessageIds).not.toContain('u95')
    expect(result.mutableMessageIds).not.toContain('a89')
    expect(result.mutableMessageIds).toContain('u100')
    expect(result.mutableMessageIds).toContain('a160')
  })

  it('aborts with no partial result when the request goes stale mid-chain', async () => {
    const route = makeRoute(250)
    const readAroundWindow = makeMainStub(route, null)
    let stale = false
    const countingRead = vi.fn(async (req: FetchMessagesWindowRequest) => {
      const out = await readAroundWindow(req)
      stale = true
      return out
    })
    const result = await hydrateSelectionRangeResident({
      topicId: TOPIC,
      branchId: null,
      coverageMessageIds: coverageIds(route, 9, 241),
      predecessorMessageId: 'a9',
      firstSelectedMessageId: 'u10',
      predecessorAlreadyMutable: false,
      deps: { existingMessages: () => turnMessages(route, 240), readAroundWindow: countingRead, isStale: () => stale }
    })

    expect(result.status).toBe('unavailable')
    expect(countingRead).toHaveBeenCalledTimes(1)
  })

  it('fails closed without any read when no coverage message is resident (disjoint seed)', async () => {
    const route = makeRoute(50)
    const readAroundWindow = makeMainStub(route, null)
    const result = await hydrateSelectionRangeResident({
      topicId: TOPIC,
      branchId: null,
      coverageMessageIds: coverageIds(route, 10, 20),
      predecessorMessageId: 'a9',
      firstSelectedMessageId: 'u10',
      predecessorAlreadyMutable: false,
      deps: { existingMessages: () => [], readAroundWindow }
    })

    expect(result.status).toBe('unavailable')
    expect(readAroundWindow).not.toHaveBeenCalled()
  })

  it('is a no-read no-change hydration when coverage is already resident and the predecessor is mutable', async () => {
    const route = makeRoute(50)
    const readAroundWindow = makeMainStub(route, null)
    const existing = coverageIds(route, 9, 21).map((id) => route.find((m) => m.id === id) as Message)
    const result = await hydrateSelectionRangeResident({
      topicId: TOPIC,
      branchId: null,
      coverageMessageIds: coverageIds(route, 9, 21),
      predecessorMessageId: 'a9',
      firstSelectedMessageId: 'u10',
      predecessorAlreadyMutable: true,
      deps: { existingMessages: () => existing, readAroundWindow }
    })

    expect(result.status).toBe('hydrated')
    if (result.status !== 'hydrated') return
    expect(result.changed).toBe(false)
    expect(readAroundWindow).not.toHaveBeenCalled()
  })

  it('publishes a capability-only predecessor refresh even when the read adds no new rows', async () => {
    const route = makeRoute(50)
    const readAroundWindow = makeMainStub(route, null)
    // Coverage rows are already resident, but the predecessor's mutability
    // has not been proven for this route yet.
    const existing = coverageIds(route, 9, 21).map((id) => route.find((m) => m.id === id) as Message)
    const result = await hydrateSelectionRangeResident({
      topicId: TOPIC,
      branchId: null,
      coverageMessageIds: coverageIds(route, 9, 21),
      predecessorMessageId: 'a9',
      firstSelectedMessageId: 'u10',
      predecessorAlreadyMutable: false,
      deps: { existingMessages: () => existing, readAroundWindow }
    })

    expect(result.status).toBe('hydrated')
    if (result.status !== 'hydrated') return
    // Exactly the one bounded predecessor refresh read, anchored at the span head.
    expect(readAroundWindow).toHaveBeenCalledTimes(1)
    const req = readAroundWindow.mock.calls[0][0]
    expect(req).toMatchObject({ kind: 'around', anchorMessageId: 'u10', before: 1, after: 1 })
    // The refresh added no rows, but the learned capability must be published.
    expect(result.changed).toBe(true)
    expect(result.mutableMessageIds).toContain('a9')
    expectContiguousCoverage(result.messages, coverageIds(route, 9, 21))
  })

  it('fails closed as stale when the resident base diverged while reads were in flight', async () => {
    const route = makeRoute(250)
    const readAroundWindow = makeMainStub(route, null)
    const seed = turnMessages(route, 240)
    let calls = 0
    // A same-route publication lands mid-hydration: same length/order, but one
    // entity was replaced (e.g. by paging/streaming). The stale-base merge
    // must never be published over it.
    const existingMessages = vi.fn(() => {
      calls += 1
      return calls === 1 ? seed : [{ ...seed[0] }, ...seed.slice(1)]
    })
    const result = await hydrateSelectionRangeResident({
      topicId: TOPIC,
      branchId: null,
      coverageMessageIds: coverageIds(route, 9, 241),
      predecessorMessageId: 'a9',
      firstSelectedMessageId: 'u10',
      predecessorAlreadyMutable: false,
      deps: { existingMessages, readAroundWindow }
    })

    expect(result).toEqual({ status: 'unavailable', reason: 'stale' })
  })

  it('treats resident-base identity as length + order + entity references', () => {
    const route = makeRoute(3)
    const base = route.slice(0, 3)
    expect(isSameResidentBase(base, [...base])).toBe(true)
    expect(isSameResidentBase(base, [{ ...base[0] }, ...base.slice(1)])).toBe(false)
    expect(isSameResidentBase(base, [...base, route[3]])).toBe(false)
    expect(isSameResidentBase(base, [base[1], base[0], base[2]])).toBe(false)
  })
})
