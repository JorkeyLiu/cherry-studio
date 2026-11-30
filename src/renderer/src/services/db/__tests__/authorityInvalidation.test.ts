import {
  computeClosureFingerprint,
  getCachedContextClosure,
  getClosureLoadGeneration,
  getFreshValidatedClosure,
  getGlobalBlockGeneration,
  isAcceptedClosureForRoute,
  resetAllClosureStateForTests,
  setCachedContextClosureWithFingerprint,
  subscribeClosureInvalidations
} from '@renderer/services/contextClosure'
import type {
  AppendMessageResponse,
  ChatDbMutationEffects,
  ChatDbResult,
  FetchContextClosureResponse,
  UpdateMessageAndBlocksResponse
} from '@shared/chatDb'
import { fail, ok, withMutationEffects } from '@shared/chatDb'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { consumeMutationEffects, isTopicAffectedSet } from '../authorityInvalidation'
import { getNavigationToken, getStructureToken, resetProjectionTokensForTests } from '../projectionTokens'

const source = 't-source'
const target = 't-target'
const unrelated = 't-unrelated'
const sourceBranch = 'b-source'
const uncachedBranch = 'b-in-flight'
const anchor = 'u1'

function makeResp(topicId: string, messageId = 'u1'): FetchContextClosureResponse {
  return {
    messages: [
      { id: messageId, role: 'user', topicId, blocks: [] },
      { id: `a-${messageId}`, role: 'assistant', askId: messageId, topicId, blocks: [] }
    ],
    blocks: [],
    closure: {
      completeness: 'context-closure',
      topicId,
      anchorGroupKey: messageId,
      firstMessageId: messageId,
      lastMessageId: `a-${messageId}`,
      returnedCount: 2,
      totalTurnCount: 1,
      selectedTurnCount: 1,
      foldedMessageIds: [],
      boundaryMessageId: null
    }
  } as FetchContextClosureResponse
}

function topicSet(...topicIds: string[]): { scope: 'topics'; topicIds: string[] } {
  return { scope: 'topics', topicIds }
}

function appendEnvelope(topicIds: string[]): ChatDbResult<AppendMessageResponse> {
  const value: AppendMessageResponse = {
    topicId: source,
    branchId: null,
    messageId: 'm-1',
    createdMessageIds: ['m-1'],
    mutableMessageIds: ['m-1']
  }
  const effects: ChatDbMutationEffects = {
    closure: topicSet(...topicIds),
    navigation: topicSet(...topicIds),
    structure: topicSet(...topicIds)
  }
  return withMutationEffects(ok(value), effects)
}

function updateEnvelope(topicIds: string[]): ChatDbResult<UpdateMessageAndBlocksResponse> {
  const value: UpdateMessageAndBlocksResponse = { affectedFileIds: [], remainingReferenceCounts: {} }
  const effects: ChatDbMutationEffects = {
    closure: topicSet(...topicIds),
    navigation: topicSet(...topicIds)
  }
  return withMutationEffects(ok(value), effects)
}

function seedFresh(topicId: string, branchId?: string | null): FetchContextClosureResponse {
  const response = makeResp(topicId)
  const fingerprint = computeClosureFingerprint(response.messages as any)
  setCachedContextClosureWithFingerprint(topicId, response, fingerprint, branchId)
  expect(getFreshValidatedClosure(topicId, anchor, fingerprint, branchId)).toBe(response)
  return response
}

function seedRoutes(): void {
  seedFresh(source)
  seedFresh(source, sourceBranch)
  seedFresh(target)
  seedFresh(unrelated)
  // Registered but never cached: this is the in-flight branch race boundary.
  expect(getClosureLoadGeneration(source, uncachedBranch)).toBe(0)
}

describe('isTopicAffectedSet', () => {
  it('accepts exactly a non-empty duplicate-free topic set', () => {
    expect(isTopicAffectedSet({ scope: 'topics', topicIds: [source, target] })).toBe(true)
  })

  it('rejects the legacy global shape, malformed sets, unknown keys, and non-objects', () => {
    for (const v of [
      {},
      { scope: 'all' },
      { scope: 'partial', topicIds: [source] },
      { scope: 'topics' },
      { scope: 'topics', topicIds: [] },
      { scope: 'topics', topicIds: source },
      { scope: 'topics', topicIds: [''] },
      { scope: 'topics', topicIds: ['  '] },
      { scope: 'topics', topicIds: [42] },
      { scope: 'topics', topicIds: [source, source] },
      { scope: 'topics', topicIds: [source], revision: 1 }
    ]) {
      expect(isTopicAffectedSet(v)).toBe(false)
    }
    for (const v of [null, undefined, 'topics', 42, [], new Date()]) {
      expect(isTopicAffectedSet(v)).toBe(false)
    }
  })
})

describe('consumeMutationEffects', () => {
  beforeEach(() => {
    resetAllClosureStateForTests()
    resetProjectionTokensForTests()
    seedRoutes()
  })

  it('consumes a full success envelope narrowly: only acknowledged topics advance in every namespace', () => {
    const unrelatedClosure = getCachedContextClosure(unrelated)
    const sourceGenBefore = getClosureLoadGeneration(source)
    const targetGenBefore = getClosureLoadGeneration(target)
    const uncachedGenBefore = getClosureLoadGeneration(source, uncachedBranch)
    const unrelatedGenBefore = getClosureLoadGeneration(unrelated)
    const unrelatedNavBefore = getNavigationToken(unrelated)
    const unrelatedStructBefore = getStructureToken(unrelated)
    const globalBefore = getGlobalBlockGeneration()
    const listener = vi.fn()
    const unsubscribe = subscribeClosureInvalidations(listener)

    expect(consumeMutationEffects(appendEnvelope([source, target]), 'chatdb:append-message')).toBe(true)
    unsubscribe()

    // Closure: source route(s) + target bumped exactly once; unrelated untouched.
    expect(getClosureLoadGeneration(source)).toBe(sourceGenBefore + 1)
    expect(getClosureLoadGeneration(source, sourceBranch)).toBe(1)
    expect(getClosureLoadGeneration(source, uncachedBranch)).toBe(uncachedGenBefore + 1)
    expect(getClosureLoadGeneration(target)).toBe(targetGenBefore + 1)
    expect(getClosureLoadGeneration(unrelated)).toBe(unrelatedGenBefore)
    expect(getCachedContextClosure(source)).toBeNull()
    expect(getCachedContextClosure(source, sourceBranch)).toBeNull()
    expect(getCachedContextClosure(target)).toBeNull()
    expect(getCachedContextClosure(unrelated)).toBe(unrelatedClosure)
    expect(getFreshValidatedClosure(unrelated, anchor)).toBe(unrelatedClosure)
    // Narrow notification: no global bump, no unrelated navigation/structure churn.
    expect(getGlobalBlockGeneration()).toBe(globalBefore)
    expect(getNavigationToken(unrelated)).toBe(unrelatedNavBefore)
    expect(getStructureToken(unrelated)).toBe(unrelatedStructBefore)
    // Acknowledged topics advanced in the narrow namespaces.
    expect(getNavigationToken(source)).not.toBe('0:0')
    expect(getStructureToken(target)).not.toBe('0:0')
    expect(listener).toHaveBeenCalledOnce()
  })

  it('consumes an update envelope without a structure set (allowed omission)', () => {
    expect(consumeMutationEffects(updateEnvelope([source, target]), 'chatdb:update-message-and-blocks')).toBe(true)
    expect(getClosureLoadGeneration(source)).toBe(1)
    expect(getClosureLoadGeneration(target)).toBe(1)
    expect(getClosureLoadGeneration(unrelated)).toBe(0)
    expect(getGlobalBlockGeneration()).toBe(0)
  })

  it('publishes nothing for a Main failure (unwrap throws first; failure never carries effects)', () => {
    const before = getGlobalBlockGeneration()
    const navBefore = getNavigationToken(source)
    const structBefore = getStructureToken(source)
    expect(consumeMutationEffects(fail('STORAGE_ERROR', 'nope'), 'chatdb:append-message')).toBe(false)
    expect(getGlobalBlockGeneration()).toBe(before)
    expect(getClosureLoadGeneration(source)).toBe(0)
    expect(getNavigationToken(source)).toBe(navBefore)
    expect(getStructureToken(source)).toBe(structBefore)
  })

  it('publishes nothing for transport/defensive non-envelopes', () => {
    const before = getGlobalBlockGeneration()
    expect(consumeMutationEffects(null, 'chatdb:append-message')).toBe(false)
    expect(consumeMutationEffects(undefined, 'chatdb:update-message-and-blocks')).toBe(false)
    expect(consumeMutationEffects(42 as never, 'chatdb:append-message')).toBe(false)
    expect(getGlobalBlockGeneration()).toBe(before)
    expect(getClosureLoadGeneration(source)).toBe(0)
    expect(getFreshValidatedClosure(source, anchor)).not.toBeNull()
  })

  it('fail-closes globally in all three namespaces for a malformed effect set', () => {
    const malformed = withMutationEffects(ok({ topicId: source }), {
      closure: { scope: 'partial', topicIds: [source] },
      navigation: topicSet(source),
      structure: topicSet(source)
    } as unknown as ChatDbMutationEffects)
    Object.freeze(malformed)
    const before = getGlobalBlockGeneration()
    const navBefore = getNavigationToken(unrelated)
    const structBefore = getStructureToken(unrelated)
    expect(consumeMutationEffects(malformed, 'chatdb:append-message')).toBe(false)
    expect(getGlobalBlockGeneration()).toBe(before + 1)
    expect(getNavigationToken(unrelated)).not.toBe(navBefore)
    expect(getStructureToken(unrelated)).not.toBe(structBefore)
  })

  it('fail-closes globally when a required effect is missing (append without effects)', () => {
    const bare = ok({
      topicId: source,
      branchId: null,
      messageId: 'm-1',
      createdMessageIds: ['m-1'],
      mutableMessageIds: ['m-1']
    })
    const before = getGlobalBlockGeneration()
    expect(consumeMutationEffects(bare, 'chatdb:append-message')).toBe(false)
    expect(getGlobalBlockGeneration()).toBe(before + 1)
  })

  it('treats absent effects on an optional-sets channel as a legal no-op (usage-condition exempt path)', () => {
    const before = getGlobalBlockGeneration()
    expect(consumeMutationEffects(ok(null), 'chatdb:update-message')).toBe(true)
    expect(getGlobalBlockGeneration()).toBe(before)
    expect(getClosureLoadGeneration(source)).toBe(0)
  })

  it('treats absent effects on a no-entry channel as a legal no-op (pure topic metadata)', () => {
    const before = getGlobalBlockGeneration()
    expect(consumeMutationEffects(ok({ id: source, messages: [] }), 'chatdb:update-topic-metadata')).toBe(true)
    expect(getGlobalBlockGeneration()).toBe(before)
    expect(getClosureLoadGeneration(source)).toBe(0)
  })

  it('notifies both source and reference target while unrelated topics stay fresh', () => {
    const value: AppendMessageResponse = {
      topicId: source,
      branchId: null,
      messageId: 'm-1',
      createdMessageIds: ['m-1'],
      mutableMessageIds: ['m-1']
    }
    const envelope = withMutationEffects(ok(value), {
      closure: topicSet(source, target),
      navigation: topicSet(source, target),
      structure: topicSet(source, target)
    })
    expect(consumeMutationEffects(envelope, 'chatdb:append-message')).toBe(true)
    expect(getClosureLoadGeneration(source)).toBe(1)
    expect(getClosureLoadGeneration(target)).toBe(1)
    expect(getClosureLoadGeneration(unrelated)).toBe(0)
    expect(getGlobalBlockGeneration()).toBe(0)
  })

  it('fail-closes when a present set omits the source topic echoed by the value', () => {
    const value: AppendMessageResponse = {
      topicId: source,
      branchId: null,
      messageId: 'm-1',
      createdMessageIds: ['m-1'],
      mutableMessageIds: ['m-1']
    }
    const envelope = withMutationEffects(ok(value), {
      closure: topicSet(target),
      navigation: topicSet(target),
      structure: topicSet(target)
    })
    const before = getGlobalBlockGeneration()
    expect(consumeMutationEffects(envelope, 'chatdb:append-message')).toBe(false)
    expect(getGlobalBlockGeneration()).toBe(before + 1)
  })

  it('fail-closes when a channel-disallowed effect key is present (structure on update-blocks)', () => {
    const envelope = withMutationEffects(ok(null), {
      closure: topicSet(source),
      structure: topicSet(source)
    })
    const before = getGlobalBlockGeneration()
    expect(consumeMutationEffects(envelope, 'chatdb:update-blocks')).toBe(false)
    expect(getGlobalBlockGeneration()).toBe(before + 1)
  })

  it('rejects stale affected in-flight publication but permits unrelated publication', async () => {
    const sourceAtFetch = getClosureLoadGeneration(source, uncachedBranch)
    const unrelatedAtFetch = getClosureLoadGeneration(unrelated)
    const globalAtFetch = getGlobalBlockGeneration()

    expect(consumeMutationEffects(appendEnvelope([source, target]), 'chatdb:append-message')).toBe(true)

    const publish = async (topicId: string, branchId: string | null, generationAtFetch: number) => {
      const response = makeResp(topicId, 'u-new')
      const fingerprint = computeClosureFingerprint(response.messages as any)
      if (getClosureLoadGeneration(topicId, branchId) !== generationAtFetch) return false
      if (getGlobalBlockGeneration() !== globalAtFetch) return false
      setCachedContextClosureWithFingerprint(topicId, response, fingerprint, branchId)
      return true
    }

    await expect(publish(source, uncachedBranch, sourceAtFetch)).resolves.toBe(false)
    expect(getCachedContextClosure(source, uncachedBranch)).toBeNull()
    await expect(publish(unrelated, null, unrelatedAtFetch)).resolves.toBe(true)
    expect(getFreshValidatedClosure(unrelated, 'u-new')?.closure.topicId).toBe(unrelated)
  })

  it('retains an already-accepted UI closure while strict cache freshness requires revalidation', () => {
    const accepted = getCachedContextClosure(source)
    expect(consumeMutationEffects(appendEnvelope([source, target]), 'chatdb:append-message')).toBe(true)
    expect(getFreshValidatedClosure(source, anchor)).toBeNull()
    expect(isAcceptedClosureForRoute(accepted, source, anchor)).toBe(true)
  })
})
