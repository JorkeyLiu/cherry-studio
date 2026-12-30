import { createMessageViewportGroupModel } from '@renderer/pages/home/Messages/messageGroups'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import type {
  FetchMessagesAroundWindowRequest,
  FetchMessagesWindowRequest,
  FetchMessagesWindowResponse
} from '@shared/chatDb'
import { describe, expect, it, vi } from 'vitest'

import {
  capturePreparedEditSelectionFreshness,
  createPendingPreparedEditSelection,
  isPreparedEditSelectionFreshnessCurrent,
  isSamePreparedEditSelectionFreshness,
  prepareEditSelection,
  type PrepareEditSelectionDeps,
  requirePreparedEditSelectionMutable,
  resolvePreparedEditSelectionMessageIds,
  validatePreparedEditSelection
} from '../editSelectionPreparation'

const TOPIC = 't1'
const TURNS: string[][] = [
  ['u1', 'a1'],
  ['u2', 'a2', 'a3'],
  ['u3', 'a4'],
  ['u4', 'a5'],
  ['u5', 'a6']
]

function routeMessages(): Message[] {
  const out: Message[] = []
  for (const turn of TURNS) {
    turn.forEach((id, i) => {
      out.push({
        id,
        topicId: TOPIC,
        role: i === 0 ? 'user' : 'assistant',
        ...(i === 0 ? {} : { askId: turn[0] }),
        blocks: [`b-${id}`]
      } as unknown as Message)
    })
  }
  return out
}

function turnIds(from: number, toExclusive: number): string[] {
  return TURNS.slice(from, toExclusive).flat()
}

function blockFor(messageId: string): MessageBlock {
  return { id: `b-${messageId}`, messageId, type: 'text', content: `content-${messageId}` } as unknown as MessageBlock
}

function makeState(opts: {
  route: Message[]
  loadedIds: string[]
  mutableIds?: string[]
  mutableRouteKnown?: boolean
  activeRoute?: string | null
  routeGeneration?: number
  entities?: Record<string, Message>
  blocks?: Record<string, MessageBlock>
}) {
  const entities = opts.entities ?? Object.fromEntries(opts.route.map((m) => [m.id, m]))
  const blocks = opts.blocks ?? Object.fromEntries(opts.route.map((m) => [`b-${m.id}`, blockFor(m.id)]))
  return {
    messages: {
      entities,
      messageIdsByTopic: { [TOPIC]: opts.loadedIds },
      mutableMessageIdsByTopic: opts.mutableIds === undefined ? {} : { [TOPIC]: opts.mutableIds },
      mutableRouteByTopic: opts.mutableRouteKnown === false ? {} : { [TOPIC]: opts.activeRoute ?? null }
    },
    topicBranch: {
      activeBranchIdByTopic: opts.activeRoute ? { [TOPIC]: opts.activeRoute } : {},
      routeGenerationByTopic: { [TOPIC]: opts.routeGeneration ?? 0 }
    },
    messageBlocks: { entities: blocks },
    editMode: { selectedGroupIds: [] }
  } as never
}
/**
 * Fake Main `around` read over the full route with a mutable set.
 * Mirrors Main's real grouping (`windowGroupKeyOf` / shared contract):
 * `before`/`after` count complete viewport groups adjacent to the
 * anchor's entire viewport group — a user row alone, and a consecutive
 * same-askId assistant run as one group — never renderer whole turns.
 */
function fakeWindowRead(route: Message[], mutable: ReadonlySet<string>) {
  return vi.fn(async (req: FetchMessagesWindowRequest) => {
    if (req.kind !== 'around') throw new Error('expected around')
    const groups = createMessageViewportGroupModel(route).groups
    const anchorIdx = groups.findIndex((g) => g.messages.some((m) => m.id === req.anchorMessageId))
    if (anchorIdx < 0) throw new Error('anchor not found')
    const start = Math.max(0, anchorIdx - req.before)
    const end = Math.min(groups.length - 1, anchorIdx + req.after)
    const messages = groups.slice(start, end + 1).flatMap((g) => g.messages)
    const response = {
      messages,
      blocks: messages.map((m) => blockFor(m.id)),
      window: {
        kind: 'around',
        completeness: 'window',
        topicId: TOPIC,
        anchorMessageId: req.anchorMessageId,
        requested: { before: req.before, after: req.after },
        firstMessageId: messages[0]?.id ?? null,
        lastMessageId: messages[messages.length - 1]?.id ?? null,
        returnedCount: messages.length,
        hasMoreBefore: start > 0,
        hasMoreAfter: end < groups.length - 1
      },
      mutableMessageIds: messages.filter((m) => mutable.has(m.id)).map((m) => m.id)
    }
    return response as unknown as FetchMessagesWindowResponse
  })
}

function fakeSnapshot(route: Message[]) {
  return vi.fn(async () => ({
    messages: route,
    blocks: route.map((m) => blockFor(m.id)),
    blocksById: new Map(route.map((m) => [`b-${m.id}`, blockFor(m.id)])),
    snapshot: {
      completeness: 'whole-topic',
      topicId: TOPIC,
      firstMessageId: route[0]?.id ?? null,
      lastMessageId: route[route.length - 1]?.id ?? null,
      returnedCount: route.length,
      foldedMessageIds: []
    }
  }))
}

function depsFor(
  state: unknown,
  route: Message[],
  mutable: ReadonlySet<string>,
  getState?: () => unknown
): {
  deps: PrepareEditSelectionDeps
  read: ReturnType<typeof fakeWindowRead>
  snapshot: ReturnType<typeof fakeSnapshot>
} {
  const read = fakeWindowRead(route, mutable)
  const snapshot = fakeSnapshot(route)
  return {
    deps: {
      getState: (getState ?? (() => state)) as PrepareEditSelectionDeps['getState'],
      readAroundWindow: read,
      loadWholeTopicSnapshot: snapshot as unknown as PrepareEditSelectionDeps['loadWholeTopicSnapshot']
    },
    read,
    snapshot
  }
}

const ALL_IDS = turnIds(0, 5)

describe('prepareEditSelection', () => {
  it('with a reader, a resident-complete single selection is proven by one bounded Main read, never a snapshot', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] }, deps)
    expect(read).toHaveBeenCalledTimes(1)
    // Viewport counts: before = predecessor turn's answer run + its user
    // row; after = selected answers run + following user row + its answer.
    expect(read.mock.calls[0][0]).toMatchObject({ kind: 'around', anchorMessageId: 'u2', before: 2, after: 3 })
    expect(snapshot).not.toHaveBeenCalled()
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.provenance).toEqual({ kind: 'main-window', anchorMessageIds: ['u2'] })
    expect(prepared.selectedMessageIds).toEqual(['u2', 'a2', 'a3'])
    expect(prepared.selectedGroupIndexes).toEqual([1])
    expect(prepared.isContiguous).toBe(true)
    expect(prepared.predecessorMessageId).toBe('a1')
    expect(prepared.predecessorMutable).toBe(true)
    expect(prepared.predecessorBoundary).toBe('known')
    expect(prepared.followingGroup?.askId).toBe('u3')
    expect(prepared.followingMutable).toBe(true)
    expect(prepared.blocks.map((b) => b.id)).toEqual(
      expect.arrayContaining(['b-u2', 'b-a2', 'b-a3', 'b-u1', 'b-a1', 'b-u3', 'b-a4'])
    )
    expect(resolvePreparedEditSelectionMessageIds(state, prepared, ['u2'])).toEqual(['u2', 'a2', 'a3'])
    expect(requirePreparedEditSelectionMutable(state, prepared, ['u2'])).toEqual(['u2', 'a2', 'a3'])
  })

  it('Main read-only determination wins over resident mutable positives; mutability is never owner-inferred', async () => {
    const route = routeMessages().map((m) => ({ ...(m as object), branchId: 'someone-else' }) as unknown as Message)
    const mainMutable = ALL_IDS.filter((id) => id !== 'a2')
    // Resident capability claims everything mutable; Main denies a2.
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
    const { deps, read, snapshot } = depsFor(state, route, new Set(mainMutable))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] }, deps)
    expect(read).toHaveBeenCalledTimes(1)
    expect(snapshot).not.toHaveBeenCalled()
    expect(prepared.status).toBe('read-only')
    if (prepared.status === 'pending' || prepared.status === 'unavailable') throw new Error('unreachable')
    expect(prepared.groups[0].messages.map((m) => m.id)).toEqual(['u2', 'a2', 'a3'])
    expect(prepared.mutableMessageIds).toEqual(['u1', 'a1', 'u2', 'a3', 'u3', 'a4'])
    expect(validatePreparedEditSelection(state, prepared).status).toBe('read-only')
    expect(resolvePreparedEditSelectionMessageIds(state, prepared, ['u2'])).toBeNull()
    expect(() => requirePreparedEditSelectionMutable(state, prepared, ['u2'])).toThrow(/read-only/)
  })

  it('without a reader, a resident-complete selection still resolves on the resident path', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
    const snapshot = fakeSnapshot(route)
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] },
      {
        getState: () => state,
        loadWholeTopicSnapshot: snapshot as unknown as PrepareEditSelectionDeps['loadWholeTopicSnapshot']
      }
    )
    expect(snapshot).not.toHaveBeenCalled()
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.provenance).toEqual({ kind: 'resident', mutableRoute: null })
    expect(prepared.selectedMessageIds).toEqual(['u2', 'a2', 'a3'])
  })

  it('without a reader, a resident-incomplete selection fails closed without spending a snapshot', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableRouteKnown: false })
    const snapshot = fakeSnapshot(route)
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] },
      {
        getState: () => state,
        loadWholeTopicSnapshot: snapshot as unknown as PrepareEditSelectionDeps['loadWholeTopicSnapshot']
      }
    )
    expect(snapshot).not.toHaveBeenCalled()
    expect(prepared).toMatchObject({ status: 'unavailable', reason: 'read-failed' })
  })

  it('resident mutable positives never leak into ids no Main window covered', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2', 'u3'], includeFollowing: false },
      deps
    )
    expect(snapshot).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toMatchObject({ kind: 'around', anchorMessageId: 'u2', before: 2, after: 3 })
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    // The window ends at a4; u4/a5 were never Main-determined, so the
    // resident ALL-mutable claim must not surface for them.
    expect(prepared.followingGroup?.askId).toBe('u4')
    expect(prepared.followingMutable).toBe(false)
    expect(prepared.mutableMessageIds).toEqual(['u1', 'a1', 'u2', 'a2', 'a3', 'u3', 'a4'])
  })

  it('orphan group anchors at its actual head message, not at its askId', async () => {
    const route = routeMessages().filter((m) => m.id !== 'u2')
    const loadedIds = route.map((m) => m.id)
    const state = makeState({ route, loadedIds, mutableIds: loadedIds })
    const { deps, read, snapshot } = depsFor(state, route, new Set(loadedIds))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] }, deps)
    expect(snapshot).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toMatchObject({ kind: 'around', anchorMessageId: 'a2', before: 2, after: 2 })
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.provenance).toEqual({ kind: 'main-window', anchorMessageIds: ['a2'] })
    expect(prepared.selectedMessageIds).toEqual(['a2', 'a3'])
    expect(prepared.predecessorGroup?.askId).toBe('u1')
    expect(prepared.followingGroup?.askId).toBe('u3')
  })

  it('pending placeholder validates as pending and resolves nothing', () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
    const pending = createPendingPreparedEditSelection(state, {
      topicId: TOPIC,
      branchId: null,
      selectedGroupIds: ['u1']
    })
    expect(pending.status).toBe('pending')
    expect(validatePreparedEditSelection(state, pending).status).toBe('pending')
    expect(resolvePreparedEditSelectionMessageIds(state, pending, ['u1'])).toBeNull()
  })

  it('rejects route mismatch, empty, and duplicate selections before any read', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS, activeRoute: 'b1' })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const mismatched = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u1'] }, deps)
    expect(mismatched).toMatchObject({ status: 'unavailable', reason: 'route-mismatch' })
    const empty = await prepareEditSelection({ topicId: TOPIC, branchId: 'b1', selectedGroupIds: [] }, deps)
    expect(empty).toMatchObject({ status: 'unavailable', reason: 'empty-selection' })
    const dup = await prepareEditSelection({ topicId: TOPIC, branchId: 'b1', selectedGroupIds: ['u1', 'u1'] }, deps)
    expect(dup).toMatchObject({ status: 'unavailable', reason: 'duplicate-selection' })
    expect(read).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('capability-unknown resident selection uses one bounded Main read, never a snapshot', async () => {
    const route = routeMessages()
    const loadedIds = turnIds(1, 4) // u2..u4 groups resident
    const state = makeState({ route, loadedIds, mutableRouteKnown: false })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u3'] }, deps)
    expect(snapshot).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toMatchObject({ kind: 'around', anchorMessageId: 'u3', before: 2, after: 3 })
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.provenance).toEqual({ kind: 'main-window', anchorMessageIds: ['u3'] })
    expect(prepared.predecessorGroup?.askId).toBe('u2')
    expect(prepared.followingGroup?.askId).toBe('u4')
  })

  it('window-edge selection does not assume route start: Main neighbor proof resolves the predecessor', async () => {
    const route = routeMessages()
    const loadedIds = turnIds(1, 5) // u2..u5 resident; u2 is the window head, predecessor unknown resident-side
    const state = makeState({ route, loadedIds, mutableIds: ALL_IDS })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] }, deps)
    expect(snapshot).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.predecessorGroup?.askId).toBe('u1')
    expect(prepared.predecessorMessageId).toBe('a1')
    expect(prepared.predecessorBoundary).toBe('known')
  })

  it('route-start predecessor is proven by the Main read, not assumed from the window head', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableRouteKnown: false })
    const { deps, read } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u1'] }, deps)
    expect(read).toHaveBeenCalledTimes(1)
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.predecessorGroup).toBeNull()
    expect(prepared.predecessorMessageId).toBeNull()
    expect(prepared.predecessorBoundary).toBe('route-start')
    expect(prepared.followingGroup?.askId).toBe('u2')
  })

  it('nonresident selection: one snapshot for order plus one bounded read per run, read-only when Main denies one member', async () => {
    const route = routeMessages()
    const loadedIds = turnIds(3, 5) // only u4,u5 resident
    const mutable = new Set(ALL_IDS.filter((id) => id !== 'a4'))
    const state = makeState({ route, loadedIds, mutableIds: [], mutableRouteKnown: true })
    const { deps, read, snapshot } = depsFor(state, route, mutable)
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['u3', 'u2'] },
      deps
    )
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toMatchObject({ kind: 'around', anchorMessageId: 'u2', before: 2, after: 5 })
    expect(prepared.status).toBe('read-only')
    if (prepared.status === 'pending' || prepared.status === 'unavailable') throw new Error('unreachable')
    // Route order regardless of selection input order.
    expect(prepared.selectedGroupIds).toEqual(['u3', 'u2'])
    expect(prepared.selectedMessageIds).toEqual(['u2', 'a2', 'a3', 'u3', 'a4'])
    expect(prepared.selectedGroupIndexes).toEqual([1, 2])
    expect(prepared.isContiguous).toBe(true)
    expect(prepared.predecessorGroup?.askId).toBe('u1')
    expect(prepared.predecessorMutable).toBe(true)
    expect(prepared.followingGroup?.askId).toBe('u4')
    expect(prepared.provenance).toEqual({
      kind: 'whole-topic-order+main-window',
      anchorMessageIds: ['u2']
    })
    // Caller-local only: the resident state object is untouched.
    expect(
      (state as { messages: { messageIdsByTopic: Record<string, string[]> } }).messages.messageIdsByTopic[TOPIC]
    ).toBe(loadedIds)
  })

  it('disjoint selected runs stay disjoint and report isContiguous=false with absolute indexes', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: turnIds(4, 5), mutableIds: [], mutableRouteKnown: true })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2', 'u4'] },
      deps
    )
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(read.mock.calls.map((c) => (c[0].kind === 'around' ? c[0].anchorMessageId : null))).toEqual(['u2', 'u4'])
    // Per-run viewport counts: u2 run needs only its answer group after;
    // u4 run needs its answer group plus the following turn's two groups.
    expect(
      read.mock.calls.map((c) =>
        c[0].kind === 'around' ? { anchor: c[0].anchorMessageId, before: c[0].before, after: c[0].after } : null
      )
    ).toEqual([
      { anchor: 'u2', before: 2, after: 1 },
      { anchor: 'u4', before: 1, after: 3 }
    ])
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.selectedGroupIndexes).toEqual([1, 3])
    expect(prepared.isContiguous).toBe(false)
    expect(prepared.selectedMessageIds).toEqual(['u2', 'a2', 'a3', 'u4', 'a5'])
  })

  it('intermediate single turn resolves in one viewport-bounded read', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u3'] }, deps)
    expect(snapshot).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toMatchObject({ kind: 'around', anchorMessageId: 'u3', before: 2, after: 3 })
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.selectedMessageIds).toEqual(['u3', 'a4'])
    expect(prepared.predecessorMessageId).toBe('a3')
    expect(prepared.predecessorMutable).toBe(true)
    expect(prepared.followingGroup?.askId).toBe('u4')
    expect(prepared.followingMutable).toBe(true)
  })

  it('adjacent two turns resolve in one viewport-bounded read anchored at the first turn', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2', 'u3'] },
      deps
    )
    expect(snapshot).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    // after: B answers run + C user + C answers run + D user + D answers.
    expect(read.mock.calls[0][0]).toMatchObject({ kind: 'around', anchorMessageId: 'u2', before: 2, after: 5 })
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.selectedMessageIds).toEqual(['u2', 'a2', 'a3', 'u3', 'a4'])
    expect(prepared.isContiguous).toBe(true)
    expect(prepared.predecessorMessageId).toBe('a1')
    expect(prepared.followingGroup?.askId).toBe('u4')
    expect(prepared.followingMutable).toBe(true)
  })

  it('multi-answer turns count each consecutive answer run as one viewport group', async () => {
    const msg = (id: string, role: string, askId?: string) =>
      ({ id, topicId: TOPIC, role, ...(askId ? { askId } : {}), blocks: [`b-${id}`] }) as unknown as Message
    const route = [
      msg('uA', 'user'),
      msg('aA', 'assistant', 'uA'),
      msg('uB', 'user'),
      msg('aB1', 'assistant', 'uB'),
      msg('aB2', 'assistant', 'uB'),
      msg('aB3', 'assistant', 'uB'),
      msg('uC', 'user'),
      msg('aC1', 'assistant', 'uC'),
      msg('aC2', 'assistant', 'uC'),
      msg('uD', 'user'),
      msg('aD', 'assistant', 'uD')
    ]
    const loadedIds = route.map((m) => m.id)
    const state = makeState({ route, loadedIds, mutableIds: loadedIds })
    const { deps, read, snapshot } = depsFor(state, route, new Set(loadedIds))
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['uB', 'uC'] },
      deps
    )
    expect(snapshot).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    // Three B answers and two C answers are one viewport group each, so
    // after = B run + uC + C run + uD + D run = 5, not a per-row count.
    expect(read.mock.calls[0][0]).toMatchObject({ kind: 'around', anchorMessageId: 'uB', before: 2, after: 5 })
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.selectedMessageIds).toEqual(['uB', 'aB1', 'aB2', 'aB3', 'uC', 'aC1', 'aC2'])
    expect(prepared.predecessorMessageId).toBe('aA')
    expect(prepared.followingGroup?.askId).toBe('uD')
    expect(prepared.followingMutable).toBe(true)
  })

  it('long selection beyond 100 viewport groups advances in bounded reads', async () => {
    const msg = (id: string, role: string, askId?: string) =>
      ({ id, topicId: TOPIC, role, ...(askId ? { askId } : {}), blocks: [`b-${id}`] }) as unknown as Message
    const route: Message[] = []
    for (let i = 0; i < 130; i++) {
      route.push(msg(`u${i}`, 'user'), msg(`a${i}`, 'assistant', `u${i}`))
    }
    const loadedIds = route.map((m) => m.id)
    const state = makeState({ route, loadedIds, mutableIds: loadedIds })
    const { deps, read, snapshot } = depsFor(state, route, new Set(loadedIds))
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: route.filter((m) => m.role === 'user').map((m) => m.id) },
      deps
    )
    expect(snapshot).not.toHaveBeenCalled()
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('unreachable')
    expect(prepared.selectedMessageIds).toHaveLength(260)
    expect(prepared.selectedMessageIds[0]).toBe('u0')
    expect(prepared.selectedMessageIds[259]).toBe('a129')
    // Each read is capped at 100 viewport groups; the anchor advances to
    // the first undetermined turn instead of requesting the whole span.
    expect(read.mock.calls.map((c) => (c[0].kind === 'around' ? c[0].anchorMessageId : null))).toEqual([
      'u0',
      'u50',
      'u100'
    ])
    for (const [req] of read.mock.calls) {
      if (req.kind !== 'around') throw new Error('expected around')
      expect(req.after).toBeGreaterThanOrEqual(1)
      expect(req.after).toBeLessThanOrEqual(100)
      expect(req.before).toBeGreaterThanOrEqual(1)
      expect(req.before).toBeLessThanOrEqual(100)
    }
    expect(prepared.provenance).toEqual({ kind: 'main-window', anchorMessageIds: ['u0', 'u50', 'u100'] })
  })

  it('unresolved group in the snapshot fails atomically with no partial payload and no window reads', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: [], mutableRouteKnown: false })
    const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['ghost'] }, deps)
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(read).not.toHaveBeenCalled()
    expect(prepared).toMatchObject({ status: 'unavailable', reason: 'unresolved-group' })
    expect('groups' in prepared).toBe(false)
    expect('messages' in prepared).toBe(false)
  })

  it('a failed Main read fails the whole preparation (no partial result, no retry)', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableRouteKnown: false })
    const read = vi.fn(async () => {
      throw new Error('transport down')
    })
    const snapshot = fakeSnapshot(route)
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] },
      {
        getState: () => state,
        readAroundWindow: read as never,
        loadWholeTopicSnapshot: snapshot as unknown as PrepareEditSelectionDeps['loadWholeTopicSnapshot']
      }
    )
    expect(read).toHaveBeenCalledTimes(1)
    expect(prepared).toMatchObject({ status: 'unavailable', reason: 'read-failed' })
  })

  it('source change during the async reads returns unavailable/stale instead of a stale proof', async () => {
    const route = routeMessages()
    const loadedIds = ALL_IDS
    let current: unknown = makeState({ route, loadedIds, mutableRouteKnown: false })
    const baseRead = fakeWindowRead(route, new Set(ALL_IDS))
    const read = vi.fn(async (req: FetchMessagesWindowRequest) => {
      const res = await baseRead(req)
      // A deletion/streaming publication lands while the read is in flight:
      // new loaded array + entity removed.
      current = makeState({
        route,
        loadedIds: loadedIds.filter((id) => id !== 'a2'),
        mutableRouteKnown: false
      })
      return res
    })
    const snapshot = fakeSnapshot(route)
    const prepared = await prepareEditSelection(
      { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] },
      {
        getState: () => current as never,
        readAroundWindow: read as never,
        loadWholeTopicSnapshot: snapshot as unknown as PrepareEditSelectionDeps['loadWholeTopicSnapshot']
      }
    )
    expect(prepared).toMatchObject({ status: 'unavailable', reason: 'stale' })
  })
})

describe('prepared freshness (shared capture/compare source)', () => {
  it('invalidates on entity replacement, loaded-array replacement, route generation, and selection mismatch — for every provenance', async () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableRouteKnown: false })
    const { deps } = depsFor(state, route, new Set(ALL_IDS))
    const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] }, deps)
    expect(prepared.status).toBe('ready')
    const s = state as {
      messages: { messageIdsByTopic: Record<string, string[]>; entities: Record<string, Message> }
    }
    expect(validatePreparedEditSelection(state, prepared).status).toBe('ready')

    const replacedEntity = makeState({
      route,
      loadedIds: s.messages.messageIdsByTopic[TOPIC],
      mutableRouteKnown: false,
      entities: { ...s.messages.entities, a2: { ...s.messages.entities['a2'] } as Message }
    })
    expect(validatePreparedEditSelection(replacedEntity, prepared)).toMatchObject({
      status: 'stale',
      reason: 'resident-source-changed'
    })

    const newLoadedArray = makeState({
      route,
      loadedIds: [...s.messages.messageIdsByTopic[TOPIC]],
      mutableRouteKnown: false,
      entities: s.messages.entities
    })
    expect(validatePreparedEditSelection(newLoadedArray, prepared)).toMatchObject({
      status: 'stale',
      reason: 'resident-source-changed'
    })

    const bumpedGen = makeState({
      route,
      loadedIds: s.messages.messageIdsByTopic[TOPIC],
      mutableRouteKnown: false,
      entities: s.messages.entities,
      routeGeneration: 3
    })
    expect(validatePreparedEditSelection(bumpedGen, prepared)).toMatchObject({
      status: 'stale',
      reason: 'route-generation'
    })

    expect(validatePreparedEditSelection(state, prepared, { selectedGroupIds: ['u3'] })).toMatchObject({
      status: 'stale',
      reason: 'selection-mismatch'
    })
    expect(validatePreparedEditSelection(state, prepared, { topicId: 'other' })).toMatchObject({
      status: 'stale',
      reason: 'topic-mismatch'
    })
  })

  it('freshness capture/compare is route-relevant only: unrelated slice churn keeps the same snapshot', () => {
    const route = routeMessages()
    const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
    const captured = capturePreparedEditSelectionFreshness(state, TOPIC)
    expect(isPreparedEditSelectionFreshnessCurrent(state, TOPIC, null, captured)).toBe(true)
    expect(isSamePreparedEditSelectionFreshness(captured, capturePreparedEditSelectionFreshness(state, TOPIC))).toBe(
      true
    )

    // Loaded-topic block references ARE freshness-relevant now (prepared
    // blocks ride on them); genuinely unrelated churn (ambient selection
    // copy) must still keep the snapshot identical.
    const unrelatedChurn = {
      ...(state as object),
      editMode: { selectedGroupIds: ['u1'] }
    } as never
    expect(isPreparedEditSelectionFreshnessCurrent(unrelatedChurn, TOPIC, null, captured)).toBe(true)
    expect(
      isSamePreparedEditSelectionFreshness(captured, capturePreparedEditSelectionFreshness(unrelatedChurn, TOPIC))
    ).toBe(true)

    const s = state as {
      messages: {
        messageIdsByTopic: Record<string, string[]>
        entities: Record<string, Message>
        mutableMessageIdsByTopic: Record<string, string[]>
      }
    }
    const paged = makeState({
      route,
      loadedIds: [...s.messages.messageIdsByTopic[TOPIC]],
      mutableIds: s.messages.mutableMessageIdsByTopic[TOPIC],
      entities: s.messages.entities
    })
    expect(isSamePreparedEditSelectionFreshness(captured, capturePreparedEditSelectionFreshness(paged, TOPIC))).toBe(
      false
    )
  })

  describe('mutable precedence, strict capability shape, and resident adjacency', () => {
    it('fresh Main read downgrades a resident mutable positive (newest determination wins)', async () => {
      const route = routeMessages()
      // Resident capability says everything is mutable, but u5 is the loaded
      // omits a6 and must win over the resident seed.
      const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
      const freshMutable = new Set(ALL_IDS.filter((id) => id !== 'a6'))
      const { deps, read, snapshot } = depsFor(state, route, freshMutable)
      const prepared = await prepareEditSelection(
        { topicId: TOPIC, branchId: null, selectedGroupIds: ['u5'], includeFollowing: false },
        deps
      )
      expect(snapshot).not.toHaveBeenCalled()
      expect(read).toHaveBeenCalledTimes(1)
      expect(prepared.status).toBe('read-only')
      if (prepared.status === 'pending' || prepared.status === 'unavailable') throw new Error('unreachable')
      expect(prepared.selectedMessageIds).toEqual(['u5', 'a6'])
      expect(prepared.mutableMessageIds).toEqual(['u4', 'a5', 'u5'])
      expect(prepared.predecessorGroup?.askId).toBe('u4')
      expect(prepared.predecessorMutable).toBe(true)
      expect(prepared.provenance?.kind).toBe('main-window')
    })

    it('overlapping later read downgrades an id an earlier read called mutable', async () => {
      const route = routeMessages()
      const loadedIds = turnIds(1, 3) // u2,u3 groups resident
      const state = makeState({ route, loadedIds, mutableRouteKnown: false })
      const groups = createMessageViewportGroupModel(route).groups
      const windowFor = (
        req: FetchMessagesAroundWindowRequest,
        start: number,
        end: number,
        mutable: ReadonlySet<string>
      ) => {
        const messages = groups.slice(start, end + 1).flatMap((g) => g.messages)
        return {
          messages,
          blocks: messages.map((m) => blockFor(m.id)),
          window: {
            kind: 'around',
            completeness: 'window',
            topicId: TOPIC,
            anchorMessageId: req.anchorMessageId,
            requested: { before: req.before, after: req.after },
            firstMessageId: messages[0]?.id ?? null,
            lastMessageId: messages[messages.length - 1]?.id ?? null,
            returnedCount: messages.length,
            hasMoreBefore: start > 0,
            hasMoreAfter: end < groups.length - 1
          },
          mutableMessageIds: messages.filter((m) => mutable.has(m.id)).map((m) => m.id)
        } as unknown as FetchMessagesWindowResponse
      }
      // Scripted viewport slices (complete groups, Main semantics): read 1
      // anchored at u2 returns viewport groups [a1]..[a2,a3] (a3 mutable);
      // read 2 anchored at u3 returns [a2,a3]..[u4] and now denies a3.
      // Newest must win.
      const read = vi.fn(async (req: FetchMessagesWindowRequest) => {
        if (req.kind !== 'around') throw new Error('expected around')
        if (req.anchorMessageId === 'u2') return windowFor(req, 1, 3, new Set(ALL_IDS))
        return windowFor(req, 3, 6, new Set(ALL_IDS.filter((id) => id !== 'a3')))
      })
      const snapshot = fakeSnapshot(route)
      const prepared = await prepareEditSelection(
        { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2', 'u3'] },
        {
          getState: () => state,
          readAroundWindow: read as never,
          loadWholeTopicSnapshot: snapshot as unknown as PrepareEditSelectionDeps['loadWholeTopicSnapshot']
        }
      )
      expect(snapshot).not.toHaveBeenCalled()
      expect(read).toHaveBeenCalledTimes(2)
      expect(prepared.status).toBe('read-only')
      if (prepared.status === 'pending' || prepared.status === 'unavailable') throw new Error('unreachable')
      expect(prepared.selectedMessageIds).toEqual(['u2', 'a2', 'a3', 'u3', 'a4'])
      expect(prepared.mutableMessageIds).not.toContain('a3')
    })

    it('window response without a mutableMessageIds array is invalid-response, never inherited', async () => {
      const route = routeMessages()
      const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
      const base = fakeWindowRead(route, new Set(ALL_IDS))
      const read = vi.fn(async (req: FetchMessagesWindowRequest) => {
        const res = (await base(req)) as unknown as Record<string, unknown>
        delete res.mutableMessageIds
        return res as unknown as FetchMessagesWindowResponse
      })
      const prepared = await prepareEditSelection(
        { topicId: TOPIC, branchId: null, selectedGroupIds: ['u5'], includeFollowing: false },
        {
          getState: () => state,
          readAroundWindow: read as never,
          loadWholeTopicSnapshot: fakeSnapshot(route) as unknown as PrepareEditSelectionDeps['loadWholeTopicSnapshot']
        }
      )
      expect(read).toHaveBeenCalledTimes(1)
      expect(prepared).toMatchObject({ status: 'unavailable', reason: 'invalid-response' })
    })

    it('interleaved resident group is not trusted on head==askId alone; Main verification is attempted', async () => {
      const route = routeMessages()
      // a2/a3 sit after the u3 group in the loaded list: getMessageGroups
      // still merges them into u2, but the slice is not contiguous.
      const loadedIds = ['u1', 'a1', 'u2', 'u3', 'a4', 'a2', 'a3', 'u4', 'a5', 'u5', 'a6']
      const state = makeState({ route, loadedIds, mutableIds: ALL_IDS })
      const { deps, read, snapshot } = depsFor(state, route, new Set(ALL_IDS))
      const prepared = await prepareEditSelection(
        { topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'], includeFollowing: false },
        deps
      )
      expect(snapshot).not.toHaveBeenCalled()
      expect(read).toHaveBeenCalledTimes(1)
      // The route-ordered Main window cannot splice onto the scrambled
      // resident slice, and preparation fails closed instead of trusting it.
      expect(prepared).toMatchObject({ status: 'unavailable', reason: 'disjoint' })
    })

    it('missing-entity loaded ids are captured explicitly and their appearance invalidates freshness', () => {
      const route = routeMessages()
      const loadedIds = [...ALL_IDS, 'ghost']
      const state = makeState({ route, loadedIds, mutableIds: ALL_IDS })
      const captured = capturePreparedEditSelectionFreshness(state, TOPIC)
      expect(Object.prototype.hasOwnProperty.call(captured.residentEntityRefs, 'ghost')).toBe(true)
      expect(captured.residentEntityRefs['ghost']).toBeUndefined()
      expect(isPreparedEditSelectionFreshnessCurrent(state, TOPIC, null, captured)).toBe(true)

      const s = state as { messages: { entities: Record<string, Message> } }
      const appeared = {
        ...(state as object),
        messages: {
          ...(s.messages as object),
          entities: { ...s.messages.entities, ghost: { id: 'ghost', topicId: TOPIC, role: 'user' } as Message }
        }
      } as never
      expect(isPreparedEditSelectionFreshnessCurrent(appeared, TOPIC, null, captured)).toBe(false)
      expect(
        isSamePreparedEditSelectionFreshness(captured, capturePreparedEditSelectionFreshness(appeared, TOPIC))
      ).toBe(false)
    })

    it('loaded-topic block replacement or addition invalidates a prepared result for every provenance', async () => {
      const route = routeMessages()
      const state = makeState({ route, loadedIds: ALL_IDS, mutableIds: ALL_IDS })
      const { deps } = depsFor(state, route, new Set(ALL_IDS))
      const prepared = await prepareEditSelection({ topicId: TOPIC, branchId: null, selectedGroupIds: ['u2'] }, deps)
      expect(prepared.status).toBe('ready')
      expect(validatePreparedEditSelection(state, prepared).status).toBe('ready')

      const s = state as {
        messages: { messageIdsByTopic: Record<string, string[]>; entities: Record<string, Message> }
        messageBlocks: { entities: Record<string, MessageBlock> }
      }
      const replacedBlock = makeState({
        route,
        loadedIds: s.messages.messageIdsByTopic[TOPIC],
        mutableIds: ALL_IDS,
        entities: s.messages.entities,
        blocks: { ...s.messageBlocks.entities, 'b-a2': { ...s.messageBlocks.entities['b-a2'] } }
      })
      expect(validatePreparedEditSelection(replacedBlock, prepared)).toMatchObject({
        status: 'stale',
        reason: 'resident-source-changed'
      })

      // A formerly listed-but-missing block appearing changes the captured
      // key set for loaded-topic blocks and invalidates.
      const appearedBlock = makeState({
        route,
        loadedIds: s.messages.messageIdsByTopic[TOPIC],
        mutableIds: ALL_IDS,
        entities: {
          ...s.messages.entities,
          a3: { ...s.messages.entities['a3'], blocks: ['b-a3', 'b-a3-late'] }
        },
        blocks: {
          ...s.messageBlocks.entities,
          'b-a3-late': { id: 'b-a3-late', messageId: 'a3', type: 'text', content: 'late' } as unknown as MessageBlock
        }
      })
      expect(validatePreparedEditSelection(appearedBlock, prepared)).toMatchObject({
        status: 'stale',
        reason: 'resident-source-changed'
      })

      // Blocks not listed by any loaded message are never scanned into the
      // freshness refs, so an unrelated topic's block churn stays invisible.
      const unrelatedBlock = makeState({
        route,
        loadedIds: s.messages.messageIdsByTopic[TOPIC],
        mutableIds: ALL_IDS,
        entities: s.messages.entities,
        blocks: {
          ...s.messageBlocks.entities,
          'b-other': { id: 'b-other', messageId: 'someone-else', type: 'text', content: 'x' } as unknown as MessageBlock
        }
      })
      expect(validatePreparedEditSelection(unrelatedBlock, prepared).status).toBe('ready')
    })
  })
})
