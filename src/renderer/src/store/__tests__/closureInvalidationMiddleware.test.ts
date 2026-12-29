import {
  bumpAndInvalidateAll,
  computeClosureFingerprint,
  getClosureLoadGeneration,
  getFreshValidatedClosure,
  getGlobalBlockGeneration,
  resetAllClosureStateForTests,
  setCachedContextClosureWithFingerprint
} from '@renderer/services/contextClosure'
import { consumeMutationEffects } from '@renderer/services/db/authorityInvalidation'
import { closureInvalidationMiddleware } from '@renderer/store'
import { markClosureReadOnly, withAuthorityHandled, withClosureTopics } from '@renderer/store/closureOwnership'
import { removeManyBlocks, upsertManyBlocks } from '@renderer/store/messageBlock'
import { newMessagesActions } from '@renderer/store/newMessage'
import type { FetchContextClosureResponse } from '@shared/chatDb'
import { beforeEach, describe, expect, it } from 'vitest'

function makeResp(topicId: string, anchor: string, ids: string[] = ['u1', 'a1']): FetchContextClosureResponse {
  const messages = ids.map((id) => ({
    id,
    role: id.startsWith('u') ? 'user' : 'assistant',
    topicId,
    ...(id.startsWith('a') ? { askId: 'u1' } : {})
  }))
  return {
    messages: messages as any,
    blocks: [],
    closure: {
      completeness: 'context-closure' as const,
      topicId,
      anchorGroupKey: anchor,
      firstMessageId: ids[0] ?? null,
      lastMessageId: ids[ids.length - 1] ?? null,
      returnedCount: ids.length,
      totalTurnCount: 1,
      selectedTurnCount: 1,
      foldedMessageIds: [],
      boundaryMessageId: null
    }
  } as any
}

function seedFresh(topicId: string, anchor = 'u1', ids: string[] = ['u1', 'a1']): string {
  const viewportMsgs = ids.map((id) => ({
    id,
    role: id.startsWith('u') ? 'user' : 'assistant',
    topicId,
    blocks: [] as string[]
  }))
  const fp = computeClosureFingerprint(viewportMsgs as any)
  setCachedContextClosureWithFingerprint(topicId, makeResp(topicId, anchor, ids), fp)
  expect(getFreshValidatedClosure(topicId, anchor, fp)).not.toBeNull()
  return fp
}

function runMiddleware(action: unknown): unknown {
  const next = (a: unknown): unknown => a
  return (closureInvalidationMiddleware as any)({} as any)(next)(action)
}

describe('closureInvalidationMiddleware topic scoping (Task A)', () => {
  beforeEach(() => {
    resetAllClosureStateForTests()
  })

  it('topic A mutation clears only A; topic B cache stays hittable', () => {
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')
    const genBBefore = getClosureLoadGeneration('topicB')

    runMiddleware(withClosureTopics({ type: 'messageBlocks/upsertManyBlocks', payload: [] }, 'topicA'))

    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).not.toBeNull()
    expect(getClosureLoadGeneration('topicB')).toBe(genBBefore)
  })

  it('topic B in-flight closure result is not discarded by an A mutation', () => {
    seedFresh('topicB')
    // Simulate a B fetch already in flight: capture publication guards.
    const generationAtFetch = getClosureLoadGeneration('topicB')
    const globalAtFetch = getGlobalBlockGeneration()

    runMiddleware(withClosureTopics({ type: 'messageBlocks/updateOneBlock', payload: { id: 'b1' } }, 'topicA'))

    // The hook discards staged B publication only when these advance.
    expect(getClosureLoadGeneration('topicB')).toBe(generationAtFetch)
    expect(getGlobalBlockGeneration()).toBe(globalAtFetch)
  })

  it.each([
    ['absent meta', { type: 'messageBlocks/upsertManyBlocks', payload: [] }],
    ['empty ownership', withClosureTopics({ type: 'messageBlocks/upsertManyBlocks', payload: [] }, [])],
    [
      'non-array ownership',
      { type: 'messageBlocks/upsertManyBlocks', payload: [], meta: { closureTopicIds: 'topicA' } }
    ],
    ['blank ids only', { type: 'messageBlocks/upsertManyBlocks', payload: [], meta: { closureTopicIds: ['', 42] } }]
  ])('unknown ownership (%s) globally invalidates', (_label, action) => {
    resetAllClosureStateForTests()
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')

    runMiddleware(action)

    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).toBeNull()
  })

  it('explicit multi-topic ownership invalidates each named topic only', () => {
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')
    const fpC = seedFresh('topicC')

    runMiddleware(
      withClosureTopics({ type: 'messageBlocks/removeManyBlocks', payload: ['b1'] }, ['topicA', 'topicB', 'topicA'])
    )

    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).toBeNull()
    expect(getFreshValidatedClosure('topicC', 'u1', fpC)).not.toBeNull()
  })

  it('closure hydration upsert for A causes no global flush of B', () => {
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')
    const globalBefore = getGlobalBlockGeneration()

    // Hydration publication path (useContextClosure): blocks for A only.
    runMiddleware(withClosureTopics({ type: 'messageBlocks/upsertManyBlocks', payload: [{ id: 'b-a' }] }, 'topicA'))

    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).not.toBeNull()
    expect(getGlobalBlockGeneration()).toBe(globalBefore)
    // A was just hydrated-then-invalidated atomically; refetch repopulates it.
    const refetchedFp = seedFresh('topicA')
    expect(getFreshValidatedClosure('topicA', 'u1', refetchedFp)).not.toBeNull()
    expect(fpA).toBe(refetchedFp)
  })

  it.each([
    ['messageBlocks/setMessageBlocksLoading', 'loading'],
    ['messageBlocks/setMessageBlocksError', 'boom']
  ])('loading/error marker %s never invalidates', (type, payload) => {
    resetAllClosureStateForTests()
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')

    runMiddleware({ type, payload })
    runMiddleware(withClosureTopics({ type, payload }, 'topicA'))

    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).not.toBeNull()
  })

  it('read-only window/closure hydration never invalidates (viewport independence)', () => {
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')

    // Read-only block hydrations (window reads, closure hydration) retain.
    runMiddleware(
      markClosureReadOnly(
        withClosureTopics({ type: 'messageBlocks/upsertManyBlocks', payload: [{ id: 'b-win' }] }, 'topicA')
      )
    )
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).not.toBeNull()

    // Read-only message projections (latest/around/load-more) retain.
    for (const type of [
      'newMessages/rebaseRouteMessages',
      'newMessages/messagesWindowMerged',
      'newMessages/messagesReceived',
      'newMessages/setTopicLoading',
      'newMessages/setTopicFulfilled',
      'newMessages/mergeRouteMutability',
      'newMessages/invalidateRouteMutability'
    ]) {
      runMiddleware({ type, payload: { topicId: 'topicA', messages: [] } })
    }
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).not.toBeNull()

    // Genuine mutations still invalidate (safe default, no marker).
    runMiddleware({ type: 'newMessages/addMessage', payload: { topicId: 'topicA', message: { id: 'u9' } } })
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).not.toBeNull()
  })

  it('ownership metadata merges with (never replaces) existing caller meta', () => {
    const action = withClosureTopics(
      { type: 'messageBlocks/upsertManyBlocks', payload: [], meta: { callerTag: 'local-test' } },
      'topicA'
    )
    expect((action as any).meta.callerTag).toBe('local-test')
    expect((action as any).meta.closureTopicIds).toEqual(['topicA'])
  })
})

describe('closureInvalidationMiddleware authority-handled dedup (minimal slice)', () => {
  beforeEach(() => {
    resetAllClosureStateForTests()
  })

  it('a marked same-ack applyAppendAcknowledgment does not infer a second invalidation', () => {
    const fpA = seedFresh('topicA')
    runMiddleware(
      withAuthorityHandled(
        newMessagesActions.applyAppendAcknowledgment({
          topicId: 'topicA',
          route: null,
          message: { id: 'u9', topicId: 'topicA' },
          createdMessageIds: ['u9'],
          mutableMessageIds: ['u9']
        } as any)
      )
    )
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()
  })

  it('does not invalidate again after the ack consumer already handled source and reference targets', () => {
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')
    const fpC = seedFresh('topicC')
    expect(
      consumeMutationEffects(
        {
          ok: true,
          value: {
            topicId: 'topicA',
            branchId: null,
            messageId: 'u9',
            createdMessageIds: ['u9'],
            mutableMessageIds: ['u9']
          },
          effects: {
            closure: { scope: 'topics', topicIds: ['topicA', 'topicB'] },
            navigation: { scope: 'topics', topicIds: ['topicA', 'topicB'] },
            structure: { scope: 'topics', topicIds: ['topicA', 'topicB'] }
          }
        },
        'chatdb:append-message'
      )
    ).toBe(true)
    const generationA = getClosureLoadGeneration('topicA')
    const generationB = getClosureLoadGeneration('topicB')
    const generationC = getClosureLoadGeneration('topicC')

    runMiddleware(
      withAuthorityHandled(
        newMessagesActions.applyAppendAcknowledgment({
          topicId: 'topicA',
          route: null,
          message: { id: 'u9', topicId: 'topicA' },
          createdMessageIds: ['u9'],
          mutableMessageIds: ['u9']
        } as any)
      )
    )
    runMiddleware(
      withAuthorityHandled(withClosureTopics(upsertManyBlocks([{ id: 'b9', messageId: 'u9' }] as any), 'topicB'))
    )

    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).toBeNull()
    expect(getFreshValidatedClosure('topicC', 'u1', fpC)).not.toBeNull()
    expect(getClosureLoadGeneration('topicA')).toBe(generationA)
    expect(getClosureLoadGeneration('topicB')).toBe(generationB)
    expect(getClosureLoadGeneration('topicC')).toBe(generationC)
  })

  it('an unmarked same-ack action keeps the fail-closed inference', () => {
    const fpA = seedFresh('topicA')
    runMiddleware(
      newMessagesActions.applyAppendAcknowledgment({
        topicId: 'topicA',
        route: null,
        message: { id: 'u9', topicId: 'topicA' },
        createdMessageIds: ['u9'],
        mutableMessageIds: ['u9']
      } as any)
    )
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
  })

  it('a marked same-ack block upsert does not infer; the unmarked twin still does', () => {
    const fpA = seedFresh('topicA')
    const blk = { id: 'b1', messageId: 'u1' }
    runMiddleware(withAuthorityHandled(withClosureTopics(upsertManyBlocks([blk] as any), 'topicA')))
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()

    const fpA2 = seedFresh('topicA')
    runMiddleware(withClosureTopics(upsertManyBlocks([blk] as any), 'topicA'))
    expect(getFreshValidatedClosure('topicA', 'u1', fpA2)).toBeNull()
  })

  it('a marked same-ack plural message commit does not infer; the unmarked twin still does', () => {
    const fpA = seedFresh('topicA')
    runMiddleware(
      withAuthorityHandled(
        newMessagesActions.updateManyMessages({
          topicId: 'topicA',
          updates: [{ messageId: 'a1', updates: { foldSelected: true } }]
        } as any)
      )
    )
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()

    const fpA2 = seedFresh('topicA')
    runMiddleware(
      newMessagesActions.updateManyMessages({
        topicId: 'topicA',
        updates: [{ messageId: 'a1', updates: { foldSelected: true } }]
      } as any)
    )
    expect(getFreshValidatedClosure('topicA', 'u1', fpA2)).toBeNull()
  })

  it('a marked same-ack singular message commit does not infer; the unmarked twin still does', () => {
    const fpA = seedFresh('topicA')
    // The `updateMessage` helper publishes the row after the data source
    // already consumed this write's Main effects.
    runMiddleware(
      withAuthorityHandled(
        newMessagesActions.updateMessage({
          topicId: 'topicA',
          messageId: 'a1',
          updates: { foldSelected: true }
        } as any)
      )
    )
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()

    const fpA2 = seedFresh('topicA')
    runMiddleware(
      newMessagesActions.updateMessage({
        topicId: 'topicA',
        messageId: 'a1',
        updates: { foldSelected: true }
      } as any)
    )
    expect(getFreshValidatedClosure('topicA', 'u1', fpA2)).toBeNull()
  })

  it('a marked same-ack block removal does not infer; the unmarked twin still does', () => {
    const fpA = seedFresh('topicA')
    runMiddleware(withAuthorityHandled(withClosureTopics(removeManyBlocks(['b1'] as any), 'topicA')))
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()

    const fpA2 = seedFresh('topicA')
    runMiddleware(withClosureTopics(removeManyBlocks(['b1'] as any), 'topicA'))
    expect(getFreshValidatedClosure('topicA', 'u1', fpA2)).toBeNull()
  })

  it('scope-all invalidation clears every accepted route; the loading marker still creates no loop', () => {
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')
    bumpAndInvalidateAll()

    // Every route's accepted closure must be re-read from Main (conservative
    // scope: cross-branch/reference effects are not precisely known).
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).toBeNull()

    // A loading marker must never become the thing that triggers a new read.
    const fpAfter = seedFresh('topicA')
    runMiddleware({ type: 'newMessages/setTopicLoading', payload: { topicId: 'topicA', loading: false } })
    expect(getFreshValidatedClosure('topicA', 'u1', fpAfter)).not.toBeNull()
  })

  it('a stray marker on a non-family type fails closed to inference', () => {
    const fpA = seedFresh('topicA')
    runMiddleware(withAuthorityHandled({ type: 'newMessages/addMessage', payload: { topicId: 'topicA' } }))
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
  })

  it('a marked same-ack delete projection does not infer; the unmarked twin still does', () => {
    const fpA = seedFresh('topicA')
    const fpB = seedFresh('topicB')
    const genABefore = getClosureLoadGeneration('topicA')
    const genBBefore = getClosureLoadGeneration('topicB')

    // Post-ack delete convergence: the source/reference targets were already
    // invalidated from the envelope effects, so the row removal adds nothing.
    runMiddleware(
      withAuthorityHandled(newMessagesActions.removeMessages({ topicId: 'topicA', messageIds: ['u1', 'a1'] } as any))
    )
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).not.toBeNull()
    expect(getClosureLoadGeneration('topicA')).toBe(genABefore)
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).not.toBeNull()
    expect(getClosureLoadGeneration('topicB')).toBe(genBBefore)

    // An unmarked removal (no consumed delete ack behind it) keeps the
    // conservative topic-scoped inference.
    runMiddleware(newMessagesActions.removeMessages({ topicId: 'topicA', messageIds: ['u1', 'a1'] } as any))
    expect(getFreshValidatedClosure('topicA', 'u1', fpA)).toBeNull()
    expect(getClosureLoadGeneration('topicA')).toBeGreaterThan(genABefore)
    expect(getFreshValidatedClosure('topicB', 'u1', fpB)).not.toBeNull()
    expect(getClosureLoadGeneration('topicB')).toBe(genBBefore)
  })
})
