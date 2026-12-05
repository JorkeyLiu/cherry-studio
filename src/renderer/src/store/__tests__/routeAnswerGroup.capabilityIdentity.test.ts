/**
 * Route capability snapshot — result identity (pure, no DOM).
 * `selectRouteCapability` projects four store values into one snapshot that
 * downstream hooks/callbacks consume as a dependency (the fold-unfold
 * capability of the message flow). Identical inputs must therefore yield the
 * SAME snapshot reference — including across new store versions produced by an
 * update that touches nothing the snapshot reads — while any real capability
 * change (route switch, replaced ids, in-place mutation) must still produce the
 * new values. The identity is a memo aid, never a cache of stale capability.
 */
import type { RootState } from '@renderer/store'
import { describe, expect, it } from 'vitest'

import { requireIdsMutableForRoute, selectRouteCapability } from '../routeAnswerGroup'

interface CapabilityStateInput {
  activeRoute?: string | null
  mutableRoute?: string | null
  mutableIds?: string[]
  loadedIds?: string[]
}

// Minimal store shape the selector reads (state objects are opaque casts).
// Slices are built once per scenario so several store versions can share the
// ones they do not write, exactly like `combineReducers` + Immer identity.
interface CapabilitySlices {
  topicBranch: { activeBranchIdByTopic: Record<string, string | null> }
  messages: {
    mutableRouteByTopic: Record<string, string | null>
    mutableMessageIdsByTopic: Record<string, string[]>
    messageIdsByTopic: Record<string, string[]>
  }
}

const makeSlices = (input: CapabilityStateInput): CapabilitySlices => ({
  topicBranch: { activeBranchIdByTopic: input.activeRoute === undefined ? {} : { t1: input.activeRoute } },
  messages: {
    mutableRouteByTopic: input.mutableRoute === undefined ? {} : { t1: input.mutableRoute },
    mutableMessageIdsByTopic: input.mutableIds === undefined ? {} : { t1: input.mutableIds },
    messageIdsByTopic: input.loadedIds === undefined ? {} : { t1: input.loadedIds }
  }
})

/**
 * One store version after a dispatch: the Redux root object is re-created and
 * only the written slice is replaced, so untouched slices stay by reference.
 */
const storeVersion = (slices: CapabilitySlices, written: Record<string, unknown> = {}): RootState =>
  ({ ...slices, ...written }) as unknown as RootState

const makeState = (input: CapabilityStateInput): RootState => storeVersion(makeSlices(input))

describe('selectRouteCapability — reference stability', () => {
  it('returns the same snapshot for repeated reads of one state object', () => {
    const state = makeState({ activeRoute: null, mutableRoute: null, mutableIds: ['m1'], loadedIds: ['m1'] })

    const first = selectRouteCapability(state, 't1')
    const second = selectRouteCapability(state, 't1')
    const third = selectRouteCapability(state, 't1')

    expect(second).toBe(first)
    expect(third).toBe(first)
  })

  it('keeps the capability values intact (identity is not a semantics change)', () => {
    const state = makeState({
      activeRoute: 'b-1',
      mutableRoute: 'b-1',
      mutableIds: ['m1', 'm2'],
      loadedIds: ['m1', 'm2']
    })
    const snapshot = selectRouteCapability(state, 't1')

    expect(snapshot).toEqual({
      activeRoute: 'b-1',
      mutableRoute: 'b-1',
      mutableIds: ['m1', 'm2'],
      loadedIds: ['m1', 'm2']
    })
    // The same snapshot still answers the real precheck identically: both
    // loaded members pass, an unloaded id fails closed.
    expect(() => requireIdsMutableForRoute(snapshot, 't1', ['m1', 'm2'])).not.toThrow()
    expect(() => requireIdsMutableForRoute(snapshot, 't1', ['m3'])).toThrow(/immutable through this route/)
  })

  it('returns one stable snapshot per topic on the same state object', () => {
    const state = makeState({ activeRoute: null, mutableRoute: null, mutableIds: [], loadedIds: [] })

    const t1First = selectRouteCapability(state, 't1')
    const t2First = selectRouteCapability(state, 't2')
    const t1Again = selectRouteCapability(state, 't1')
    const t2Again = selectRouteCapability(state, 't2')

    expect(t1First).not.toBe(t2First)
    expect(t1Again).toBe(t1First)
    expect(t2Again).toBe(t2First)
  })

  it('keeps the same snapshot across store versions that write only an unrelated slice', () => {
    const slices = makeSlices({
      activeRoute: 'b-1',
      mutableRoute: 'b-1',
      mutableIds: ['m1'],
      loadedIds: ['m1']
    })

    // Two dispatches that leave `messages`/`topicBranch` untouched (a settings
    // or UI write): each hands back a new root state object, same slices.
    const versionA = storeVersion(slices)
    const versionB = storeVersion(slices, { settings: { fontSize: 14 } })
    const versionC = storeVersion(slices, { editMode: { enabled: true } })

    const snapshotA = selectRouteCapability(versionA, 't1')
    const snapshotB = selectRouteCapability(versionB, 't1')
    const snapshotC = selectRouteCapability(versionC, 't1')

    expect(snapshotB).toBe(snapshotA)
    expect(snapshotC).toBe(snapshotA)
    expect(snapshotC).toEqual({
      activeRoute: 'b-1',
      mutableRoute: 'b-1',
      mutableIds: ['m1'],
      loadedIds: ['m1']
    })
  })

  it('follows a capability change carried by another slice of a new store version', () => {
    // The active route lives in the topicBranch slice, so a route switch keeps
    // the messages slice (and therefore the cache bucket) identical: only the
    // value comparison can catch it.
    const slices = makeSlices({ activeRoute: null, mutableRoute: 'b-1', mutableIds: ['m1'], loadedIds: ['m1'] })
    const before = selectRouteCapability(storeVersion(slices), 't1')

    const switched = storeVersion(slices, { topicBranch: { activeBranchIdByTopic: { t1: 'b-1' } } })
    const after = selectRouteCapability(switched, 't1')

    expect(after).not.toBe(before)
    expect(after.activeRoute).toBe('b-1')
    expect(after.mutableIds).toBe(before.mutableIds)
    expect(() => requireIdsMutableForRoute(after, 't1', ['m1'])).not.toThrow()
  })

  it('allocates a fresh equal snapshot when a messages write replaces the slice', () => {
    // Conservative boundary: the capability inputs live in the messages slice,
    // so any write to that slice reallocates even when this topic's values are
    // unchanged. Reallocation is safe; a stale reuse would not be.
    const slices = makeSlices({ activeRoute: 'b-1', mutableRoute: 'b-1', mutableIds: ['m1'], loadedIds: ['m1'] })
    const snapshotA = selectRouteCapability(storeVersion(slices), 't1')
    const written = storeVersion(slices, {
      messages: { ...slices.messages, messageIdsByTopic: { ...slices.messages.messageIdsByTopic, t2: ['m9'] } }
    })
    const snapshotB = selectRouteCapability(written, 't1')

    expect(snapshotB).toEqual(snapshotA)
    expect(snapshotB).not.toBe(snapshotA)
    expect(snapshotB.loadedIds).toBe(snapshotA.loadedIds)
  })

  it('follows a real capability change on the same state object (no stale reuse)', () => {
    const state = makeState({ activeRoute: null, mutableRoute: null, mutableIds: ['m1'], loadedIds: ['m1'] })
    const before = selectRouteCapability(state, 't1')
    const slice = (state as unknown as { messages: { mutableMessageIdsByTopic: Record<string, string[]> } }).messages

    // In-place replacement (a store object reused across an update): the
    // resolved values differ, so the snapshot must be rebuilt, never reused.
    slice.mutableMessageIdsByTopic.t1 = ['m1', 'm2']
    const after = selectRouteCapability(state, 't1')

    expect(after).not.toBe(before)
    expect(after.mutableIds).toEqual(['m1', 'm2'])
    expect(() => requireIdsMutableForRoute(after, 't1', ['m2'])).toThrow(/immutable through this route/)
  })

  it('fails closed through one shared snapshot for an unreadable store', () => {
    const brokenState = null as unknown as RootState

    const first = selectRouteCapability(brokenState, 't1')
    const second = selectRouteCapability(brokenState, 't1')

    expect(second).toBe(first)
    expect(first.activeRoute).toBeNull()
    expect(first.mutableIds).toBeUndefined()
    expect(() => requireIdsMutableForRoute(first, 't1', ['m1'])).toThrow(/unknown through this route/)
  })
})
