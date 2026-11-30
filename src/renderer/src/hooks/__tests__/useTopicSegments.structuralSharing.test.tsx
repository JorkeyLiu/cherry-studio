/**
 * Structural sharing of the per-topic segment projection.
 *
 * `useTopicSegments(topicId)` subscribes to the entity map plus the addressed
 * topic's id list with element-level comparison, so:
 * - an update to an entity of ANOTHER topic (B changes) keeps topic A's
 *   `segmentsForTopic` array reference (no unrelated re-render),
 * - an update to an addressed entity (A truly changes, including an
 *   `updateSegment` field change) yields a new array reference,
 * - an unrelated store update / plain re-render keeps the reference (no-op
 *   stable),
 * - switching the hook's topicId addresses the new topic's catalog while the
 *   previous topic's reference stays stable under other-topic writes.
 *
 * Authority behavior is unchanged: entity order follows the authority catalog,
 * `orderedSegmentsForTopic` sorts by `(sortOrder, id)`, boundaries come from
 * authority fields, membership lookups stay on full `messageIds`.
 */
import { configureStore } from '@reduxjs/toolkit'
import { act, renderHook } from '@testing-library/react'
import { createElement } from 'react'
import { Provider } from 'react-redux'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), silly: vi.fn() }) }
}))

vi.mock('@renderer/services/db', () => ({
  dbService: {
    upsertSegment: vi.fn(),
    updateSegmentMetadata: vi.fn(),
    replaceSegmentMembership: vi.fn(),
    deleteSegment: vi.fn(),
    listSegments: vi.fn()
  }
}))

vi.mock('@renderer/utils/topicSegmentColor', () => ({
  getSegmentColor: (id: string) => `color-${id}`
}))

import { rootReducer } from '@renderer/store'
import { replaceSegmentsForTopic, updateSegment } from '@renderer/store/topicSegment'

import { useTopicSegments } from '../useTopicSegments'

function seg(id: string, topicId: string, sortOrder: number, messageIds: string[]): any {
  return {
    id,
    topicId,
    name: id,
    messageIds: [...messageIds],
    color: `color-${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sortOrder,
    firstMessageId: messageIds[0] ?? null,
    lastMessageId: messageIds[messageIds.length - 1] ?? null,
    messageCount: messageIds.length
  }
}

function setupCatalogs(): ReturnType<typeof configureStore> {
  const store = configureStore({ reducer: rootReducer })
  store.dispatch(
    replaceSegmentsForTopic({
      topicId: 't1',
      segments: [seg('seg-a1', 't1', 0, ['m1']), seg('seg-b1', 't1', 1, ['m2'])]
    })
  )
  store.dispatch(
    replaceSegmentsForTopic({
      topicId: 't2',
      segments: [seg('seg-c2', 't2', 0, ['m9'])]
    })
  )
  return store
}

function wrapperFor(store: ReturnType<typeof configureStore>): ({ children }: { children: React.ReactNode }) => any {
  return ({ children }: { children: React.ReactNode }) => createElement(Provider, { store, children } as any)
}

describe('useTopicSegments structural sharing', () => {
  it('keeps topic A array reference when another topic entity changes', () => {
    const store = setupCatalogs()
    const { result } = renderHook(({ topicId }: { topicId: string }) => useTopicSegments(topicId), {
      wrapper: wrapperFor(store),
      initialProps: { topicId: 't1' }
    })
    expect(result.current.segmentsForTopic.map((s) => s.id)).toEqual(['seg-a1', 'seg-b1'])
    const before = result.current.segmentsForTopic

    // B (topic t2) renames: t1's addressed entities are untouched.
    act(() => {
      store.dispatch(updateSegment({ id: 'seg-c2', changes: { name: 'c2-renamed' } }))
    })
    const after = result.current.segmentsForTopic
    expect(after).toBe(before)
    // Cross-topic read still sees the new field through the same helper.
    expect(result.current.getSegmentsForTopic('t2').map((s) => s.name)).toEqual(['c2-renamed'])
  })

  it('yields a new array reference when an addressed entity truly changes', () => {
    const store = setupCatalogs()
    const { result } = renderHook(({ topicId }: { topicId: string }) => useTopicSegments(topicId), {
      wrapper: wrapperFor(store),
      initialProps: { topicId: 't1' }
    })
    const before = result.current.segmentsForTopic
    const untouchedBefore = before.find((s) => s.id === 'seg-b1')

    // `updateSegment` field change on an addressed entity (name).
    act(() => {
      store.dispatch(updateSegment({ id: 'seg-a1', changes: { name: 'a1-renamed' } }))
    })
    const after = result.current.segmentsForTopic
    expect(after).not.toBe(before)
    expect(after.map((s) => s.id)).toEqual(['seg-a1', 'seg-b1'])
    expect(after.find((s) => s.id === 'seg-a1')?.name).toBe('a1-renamed')
    // The untouched addressed entity keeps its reference (element sharing).
    expect(after.find((s) => s.id === 'seg-b1')).toBe(untouchedBefore)
  })

  it('re-sorts the ordered projection on an addressed sortOrder change without touching entity order', () => {
    const store = setupCatalogs()
    const { result } = renderHook(({ topicId }: { topicId: string }) => useTopicSegments(topicId), {
      wrapper: wrapperFor(store),
      initialProps: { topicId: 't1' }
    })
    expect(result.current.orderedSegmentsForTopic.map((s) => s.id)).toEqual(['seg-a1', 'seg-b1'])

    act(() => {
      store.dispatch(updateSegment({ id: 'seg-b1', changes: { sortOrder: -1 } }))
    })
    // Authority catalog order (entity order) is untouched by the field change.
    expect(result.current.segmentsForTopic.map((s) => s.id)).toEqual(['seg-a1', 'seg-b1'])
    // The ordered projection re-sorts by (sortOrder, id).
    expect(result.current.orderedSegmentsForTopic.map((s) => s.id)).toEqual(['seg-b1', 'seg-a1'])
  })

  it('stays stable across no-op updates and plain re-renders', () => {
    const store = setupCatalogs()
    const { result, rerender } = renderHook(({ topicId }: { topicId: string }) => useTopicSegments(topicId), {
      wrapper: wrapperFor(store),
      initialProps: { topicId: 't1' }
    })
    const before = result.current.segmentsForTopic
    const orderedBefore = result.current.orderedSegmentsForTopic

    rerender({ topicId: 't1' })
    expect(result.current.segmentsForTopic).toBe(before)
    expect(result.current.orderedSegmentsForTopic).toBe(orderedBefore)

    // Unknown action changes nothing: same reference after the store settles.
    act(() => {
      store.dispatch({ type: '@@structural-sharing/noop' })
    })
    rerender({ topicId: 't1' })
    expect(result.current.segmentsForTopic).toBe(before)
  })

  it('addresses the new topic on topic switch and isolates the old reference', () => {
    const store = setupCatalogs()
    const { result, rerender } = renderHook(({ topicId }: { topicId: string }) => useTopicSegments(topicId), {
      wrapper: wrapperFor(store),
      initialProps: { topicId: 't1' }
    })
    const t1Before = result.current.segmentsForTopic
    expect(t1Before.map((s) => s.id)).toEqual(['seg-a1', 'seg-b1'])

    rerender({ topicId: 't2' })
    expect(result.current.segmentsForTopic.map((s) => s.id)).toEqual(['seg-c2'])
    const t2Ref = result.current.segmentsForTopic

    // A t1 write must not move the t2 projection.
    act(() => {
      store.dispatch(updateSegment({ id: 'seg-a1', changes: { name: 'a1-late' } }))
    })
    expect(result.current.segmentsForTopic).toBe(t2Ref)
    expect(result.current.segmentsForTopic.map((s) => s.id)).toEqual(['seg-c2'])
    // And the t1 catalog still converges through a fresh read.
    expect(result.current.getSegmentsForTopic('t1').find((s) => s.id === 'seg-a1')?.name).toBe('a1-late')
  })
})
