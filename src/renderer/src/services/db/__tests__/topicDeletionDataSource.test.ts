import type * as AssistantsModule from '@renderer/store/assistants'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/store/assistants', async (importOriginal) => {
  const actual = await importOriginal<typeof AssistantsModule>()
  return {
    ...actual,
    updateTopicUpdatedAt: vi.fn((p: any) => ({ type: 'updateTopicUpdatedAt', payload: p }))
  }
})

import {
  clearAllContextClosureCache,
  getCachedContextClosure,
  resetAllClosureStateForTests,
  setCachedContextClosureWithFingerprint
} from '@renderer/services/contextClosure'
import {
  getDeletionGeneration,
  resetAllDeletionGenerationsForTests
} from '@renderer/services/topicDeletionInvalidation'
import { primeWindowBoundary, selectWindowBoundary } from '@renderer/store/__tests__/helpers/windowCompleteness'
import type { FetchContextClosureResponse } from '@shared/chatDb'

import { ChatDbResultError, SqliteMessageDataSource } from '../SqliteMessageDataSource'

function makeClosure(topicId: string): FetchContextClosureResponse {
  return {
    messages: [{ id: 'u1', role: 'user' } as any, { id: 'a1', role: 'assistant', askId: 'u1' } as any],
    blocks: [],
    closure: {
      completeness: 'context-closure',
      topicId,
      anchorGroupKey: 'u1',
      firstMessageId: 'u1',
      lastMessageId: 'a1',
      returnedCount: 2,
      totalTurnCount: 1,
      selectedTurnCount: 1,
      foldedMessageIds: [],
      boundaryMessageId: null
    }
  }
}

function successResult<T>(value: T) {
  return { ok: true as const, value }
}
function failResult(code = 'STORAGE_ERROR') {
  return { ok: false as const, error: { code, message: 'fail', retryable: false } }
}

describe('SqliteMessageDataSource deletion invalidation integration', () => {
  let api: any
  let ds: SqliteMessageDataSource

  beforeEach(() => {
    resetAllDeletionGenerationsForTests()
    resetAllClosureStateForTests()
    clearAllContextClosureCache()
    api = {
      hardDeleteTopic: vi.fn(),
      purgeExpiredTopics: vi.fn(),
      emptyTrashTopics: vi.fn(),
      resetAssistantTopics: vi.fn(),
      softDeleteTopic: vi.fn()
    }
    ds = new SqliteMessageDataSource(api)
  })

  it('single hardDelete with authoritative IDs invalidates only that topic after success', async () => {
    const topicId = 't-single'
    primeWindowBoundary(topicId, { hasMoreBefore: true, hasMoreAfter: false })
    setCachedContextClosureWithFingerprint(topicId, makeClosure(topicId), 'fp')
    api.hardDeleteTopic.mockResolvedValue(
      successResult({ affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [topicId] })
    )
    const result = await ds.hardDeleteTopic(topicId)
    expect(result.deletedTopicIds).toEqual([topicId])
    expect(selectWindowBoundary(topicId)).toBeUndefined()
    expect(getCachedContextClosure(topicId)).toBeNull()
    expect(getDeletionGeneration(topicId)).toBe(1)
  })

  it('does not invalidate when hardDelete returns empty deletedTopicIds (absent topic)', async () => {
    const topicId = 't-absent'
    primeWindowBoundary(topicId, { hasMoreBefore: true, hasMoreAfter: false })
    api.hardDeleteTopic.mockResolvedValue(
      successResult({ affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] })
    )
    await ds.hardDeleteTopic(topicId)
    expect(selectWindowBoundary(topicId)).toBeDefined()
    expect(getDeletionGeneration(topicId)).toBe(0)
  })

  it('bulk purge invalidates all authoritative IDs', async () => {
    const ids = ['t-purge-1', 't-purge-2']
    for (const id of ids) primeWindowBoundary(id, { hasMoreBefore: true, hasMoreAfter: true })
    api.purgeExpiredTopics.mockResolvedValue(
      successResult({ affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: ids })
    )
    await ds.purgeExpiredTopics(new Date().toISOString())
    for (const id of ids) {
      expect(selectWindowBoundary(id)).toBeUndefined()
      expect(getDeletionGeneration(id)).toBe(1)
    }
  })

  it('emptyTrash bulk invalidates all', async () => {
    const ids = ['t-empty-1', 't-empty-2', 't-empty-3']
    for (const id of ids) primeWindowBoundary(id, { hasMoreBefore: false, hasMoreAfter: false })
    api.emptyTrashTopics.mockResolvedValue(
      successResult({ affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: ids })
    )
    await ds.emptyTrashTopics('assistant-1')
    for (const id of ids) expect(selectWindowBoundary(id)).toBeUndefined()
  })

  it('resetAssistant invalidates deleted IDs but not replacement', async () => {
    const deleted = ['t-del-1', 't-del-2']
    const replacement = 't-repl'
    for (const id of [...deleted, replacement]) primeWindowBoundary(id, { hasMoreBefore: true, hasMoreAfter: true })
    api.resetAssistantTopics.mockResolvedValue(
      successResult({
        cleanup: { affectedFileIds: [], remainingReferenceCounts: {} },
        replacementTopic: { id: replacement, name: 'new' },
        deletedTopicIds: deleted
      })
    )
    await ds.resetAssistantTopics('asst-1', replacement)
    for (const id of deleted) expect(selectWindowBoundary(id)).toBeUndefined()
    expect(selectWindowBoundary(replacement)).toBeDefined()
  })

  it('failure retention: hardDelete failure does not invalidate', async () => {
    const topicId = 't-fail-retention'
    primeWindowBoundary(topicId, { hasMoreBefore: true, hasMoreAfter: false })
    api.hardDeleteTopic.mockResolvedValue(failResult())
    await expect(ds.hardDeleteTopic(topicId)).rejects.toBeInstanceOf(ChatDbResultError)
    expect(selectWindowBoundary(topicId)).toBeDefined()
    expect(getDeletionGeneration(topicId)).toBe(0)
  })

  it('soft-delete keeps the resident window and deletion generation while the affected closure consumer refreshes', async () => {
    const topicId = 't-soft'
    const unrelatedTopicId = 't-soft-unrelated'
    primeWindowBoundary(topicId, { hasMoreBefore: true, hasMoreAfter: false })
    primeWindowBoundary(unrelatedTopicId, { hasMoreBefore: false, hasMoreAfter: true })
    setCachedContextClosureWithFingerprint(topicId, makeClosure(topicId), 'fp')
    setCachedContextClosureWithFingerprint(unrelatedTopicId, makeClosure(unrelatedTopicId), 'fp')
    // Main's soft-delete effect matrix: required closure + navigation +
    // structure for the source topic and its transitive reference targets. The
    // source entry is a conservative superset; trashed rows stay intact, so the
    // loaded projection is retained and no authoritative deletion broadcast
    // happens (that is hard-delete/trash-empty territory).
    api.softDeleteTopic.mockResolvedValue({
      ok: true,
      value: null,
      effects: {
        closure: { scope: 'topics', topicIds: [topicId] },
        navigation: { scope: 'topics', topicIds: [topicId] },
        structure: { scope: 'topics', topicIds: [topicId] }
      }
    })
    await ds.softDeleteTopic(topicId)
    // Resident (loaded) projection + its window boundary stay: soft delete is
    // not a deletion capability.
    expect(selectWindowBoundary(topicId)).toBeDefined()
    expect(getDeletionGeneration(topicId)).toBe(0)
    // The closure consumer does refresh, but only for the affected topic set:
    // an unrelated topic keeps its cached closure (no fail-closed broadcast).
    expect(getCachedContextClosure(topicId)).toBeNull()
    expect(getCachedContextClosure(unrelatedTopicId)).not.toBeNull()
    expect(selectWindowBoundary(unrelatedTopicId)).toBeDefined()
  })

  it('soft-delete failure publishes zero signal: closure cache and resident window retained', async () => {
    const topicId = 't-soft-fail'
    primeWindowBoundary(topicId, { hasMoreBefore: true, hasMoreAfter: false })
    setCachedContextClosureWithFingerprint(topicId, makeClosure(topicId), 'fp')
    api.softDeleteTopic.mockResolvedValue(failResult())
    await expect(ds.softDeleteTopic(topicId)).rejects.toBeInstanceOf(ChatDbResultError)
    // A rejected mutation never reaches effect consumption.
    expect(selectWindowBoundary(topicId)).toBeDefined()
    expect(getCachedContextClosure(topicId)).not.toBeNull()
    expect(getDeletionGeneration(topicId)).toBe(0)
  })

  it('purge failure retention: no invalidation on failure', async () => {
    const topicId = 't-purge-fail'
    primeWindowBoundary(topicId, { hasMoreBefore: true, hasMoreAfter: false })
    api.purgeExpiredTopics.mockResolvedValue(failResult())
    await expect(ds.purgeExpiredTopics(new Date().toISOString())).rejects.toBeInstanceOf(ChatDbResultError)
    expect(selectWindowBoundary(topicId)).toBeDefined()
  })
})
