import type { Message } from '@renderer/types/newMessage'
import { describe, expect, it } from 'vitest'

import {
  capturePreparedEditSelectionFreshness,
  createPendingPreparedEditSelection,
  type PreparedEditSelection,
  requireEditSelectionMutable,
  type ResolvedPreparedEditSelection,
  resolveEditSelectionMessageIds,
  selectIsEditSelectionMutable
} from '../editSelection'

const TOPIC = 't1'

function messages(): Message[] {
  const defs: Array<[string, string, string?]> = [
    ['u1', 'user'],
    ['a1', 'assistant', 'u1'],
    ['u2', 'user'],
    ['a2', 'assistant', 'u2'],
    ['a3', 'assistant', 'u2']
  ]
  return defs.map(
    ([id, role, askId]) => ({ id, topicId: TOPIC, role, ...(askId ? { askId } : {}) }) as unknown as Message
  )
}

function makeState(opts: { loadedIds: string[]; mutableIds?: string[]; routeGeneration?: number }) {
  const route = messages()
  return {
    messages: {
      entities: Object.fromEntries(route.map((m) => [m.id, m])),
      messageIdsByTopic: { [TOPIC]: opts.loadedIds },
      mutableMessageIdsByTopic: opts.mutableIds === undefined ? {} : { [TOPIC]: opts.mutableIds },
      mutableRouteByTopic: { [TOPIC]: null }
    },
    topicBranch: {
      activeBranchIdByTopic: {},
      routeGenerationByTopic: { [TOPIC]: opts.routeGeneration ?? 0 }
    },
    editMode: { selectedGroupIds: ['u2'] }
  } as never
}

function resolvedPrepared(
  state: unknown,
  status: 'ready' | 'read-only',
  overrides: Partial<ResolvedPreparedEditSelection> = {}
): ResolvedPreparedEditSelection {
  const route = messages()
  const group = { askId: 'u2', messages: route.slice(2) }
  return {
    topicId: TOPIC,
    branchId: null,
    selectedGroupIds: ['u2'],
    freshness: capturePreparedEditSelectionFreshness(state as never, TOPIC),
    provenance: { kind: 'resident', mutableRoute: null },
    status,
    groups: [group],
    messages: group.messages,
    selectedMessageIds: ['u2', 'a2', 'a3'],
    selectedGroupIndexes: [1],
    isContiguous: true,
    blocks: [],
    predecessorGroup: { askId: 'u1', messages: route.slice(0, 2) },
    predecessorMessageId: 'a1',
    predecessorMutable: true,
    predecessorBoundary: 'known',
    followingGroup: null,
    followingMessageId: null,
    followingMutable: false,
    followingBoundary: 'route-end',
    mutableMessageIds: ['u2', 'a2', 'a3'],
    ...overrides
  } as ResolvedPreparedEditSelection
}

const ALL = ['u1', 'a1', 'u2', 'a2', 'a3']

describe('edit-selection gates with explicit prepared proof', () => {
  it('omitted prepared argument preserves the resident fallback exactly', () => {
    const state = makeState({ loadedIds: ALL, mutableIds: ALL })
    expect(resolveEditSelectionMessageIds(state, TOPIC, ['u2'])).toEqual(['u2', 'a2', 'a3'])
    expect(selectIsEditSelectionMutable(state, TOPIC, ['u2'])).toBe(true)
    expect(selectIsEditSelectionMutable(state, TOPIC)).toBe(true)
    expect(requireEditSelectionMutable(state, TOPIC, ['u2'])).toEqual(['u2', 'a2', 'a3'])

    const readonlyState = makeState({ loadedIds: ALL, mutableIds: ['u1', 'a1'] })
    expect(selectIsEditSelectionMutable(readonlyState, TOPIC, ['u2'])).toBe(false)
    expect(() => requireEditSelectionMutable(readonlyState, TOPIC, ['u2'])).toThrow(/immutable/)
  })

  it('explicit null prohibits any resident fallback even when residence is valid', () => {
    const state = makeState({ loadedIds: ALL, mutableIds: ALL })
    expect(resolveEditSelectionMessageIds(state, TOPIC, ['u2'], null)).toBeNull()
    expect(selectIsEditSelectionMutable(state, TOPIC, ['u2'], null)).toBe(false)
    expect(() => requireEditSelectionMutable(state, TOPIC, ['u2'], null)).toThrow(/immutable/)
  })

  it('ready prepared resolves route-order ids even when the selection is not resident', () => {
    const state = makeState({ loadedIds: ['u1', 'a1'], mutableIds: ['u1', 'a1'] })
    const prepared = resolvedPrepared(state, 'ready')
    expect(resolveEditSelectionMessageIds(state, TOPIC, ['u2'], prepared)).toEqual(['u2', 'a2', 'a3'])
    expect(selectIsEditSelectionMutable(state, TOPIC, ['u2'], prepared)).toBe(true)
    expect(selectIsEditSelectionMutable(state, TOPIC, undefined, prepared)).toBe(true)
    expect(requireEditSelectionMutable(state, TOPIC, ['u2'], prepared)).toEqual(['u2', 'a2', 'a3'])
    // Resident fallback alone would fail here (u2 not loaded).
    expect(resolveEditSelectionMessageIds(state, TOPIC, ['u2'])).toBeNull()
  })

  it('pending, unavailable, and read-only prepared values are denied by every gate', () => {
    const state = makeState({ loadedIds: ALL, mutableIds: ALL })

    const pending = createPendingPreparedEditSelection(state, {
      topicId: TOPIC,
      branchId: null,
      selectedGroupIds: ['u2']
    })
    expect(resolveEditSelectionMessageIds(state, TOPIC, ['u2'], pending)).toBeNull()
    expect(selectIsEditSelectionMutable(state, TOPIC, ['u2'], pending)).toBe(false)

    const unavailable: PreparedEditSelection = {
      ...resolvedPrepared(state, 'ready'),
      status: 'unavailable',
      reason: 'unresolved-group'
    }
    expect(selectIsEditSelectionMutable(state, TOPIC, ['u2'], unavailable)).toBe(false)
    expect(() => requireEditSelectionMutable(state, TOPIC, ['u2'], unavailable)).toThrow(/unavailable/)

    const readOnly = resolvedPrepared(state, 'read-only')
    expect(resolveEditSelectionMessageIds(state, TOPIC, ['u2'], readOnly)).toBeNull()
    expect(selectIsEditSelectionMutable(state, TOPIC, ['u2'], readOnly)).toBe(false)
    expect(() => requireEditSelectionMutable(state, TOPIC, ['u2'], readOnly)).toThrow(/read-only/)
  })

  it('stale prepared proof is denied after a resident source change', () => {
    const state = makeState({ loadedIds: ALL, mutableIds: ALL })
    const prepared = resolvedPrepared(state, 'ready')

    const pagingChanged = makeState({ loadedIds: [...ALL], mutableIds: ALL })
    expect(resolveEditSelectionMessageIds(pagingChanged, TOPIC, ['u2'], prepared)).toBeNull()
    expect(selectIsEditSelectionMutable(pagingChanged, TOPIC, ['u2'], prepared)).toBe(false)
    expect(() => requireEditSelectionMutable(pagingChanged, TOPIC, ['u2'], prepared)).toThrow(/stale/)

    const genChanged = makeState({
      loadedIds: (state as { messages: { messageIdsByTopic: Record<string, string[]> } }).messages.messageIdsByTopic[
        TOPIC
      ],
      mutableIds: ALL,
      routeGeneration: 2
    })
    expect(selectIsEditSelectionMutable(genChanged, TOPIC, ['u2'], prepared)).toBe(false)
  })

  it('selection and topic mismatch against prepared proof are denied', () => {
    const state = makeState({ loadedIds: ALL, mutableIds: ALL })
    const prepared = resolvedPrepared(state, 'ready')
    expect(resolveEditSelectionMessageIds(state, TOPIC, ['u1'], prepared)).toBeNull()
    expect(selectIsEditSelectionMutable(state, TOPIC, ['u1'], prepared)).toBe(false)
    expect(selectIsEditSelectionMutable(state, 'other-topic', ['u2'], prepared)).toBe(false)
    expect(() => requireEditSelectionMutable(state, TOPIC, ['u1'], prepared)).toThrow(/stale/)
  })
})
