import { describe, expect, it } from 'vitest'

import { validateChatDbRequest, validateChatDbResult } from '../index'

/**
 * Resend attempt technical carrier (SYNC-DATA-055 issuer slice):
 * optional `resendAttemptId` on the six protected write requests plus the
 * strictly-closed per-message attempt mapping on the reset success response.
 * IpcChannel strings unchanged; unknown keys still fail closed.
 */

const ATTEMPT = 'attempt-issuer-1'
const EPOCH = 'epoch-1'
/** Strictly-closed mapping entry with Main issuance ordering. */
const mapping = (messageId: string, attemptId: string, attemptRevision = 1, attemptEpoch: string = EPOCH) => ({
  messageId,
  attemptId,
  attemptRevision,
  attemptEpoch
})

describe('resend attempt carrier — six protected write requests', () => {
  it('append-message accepts an omitted carrier (ordinary path unchanged)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't-1',
        message: { id: 'm-1' },
        blocks: []
      })
    ).not.toThrow()
  })

  it('append-message accepts a well-formed carrier', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't-1',
        message: { id: 'm-1' },
        blocks: [],
        resendAttemptId: ATTEMPT
      })
    ).not.toThrow()
  })

  it('update-message accepts a well-formed carrier and rejects colon/empty/unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 't-1',
        messageId: 'm-1',
        updates: { content: 'x' },
        resendAttemptId: ATTEMPT
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 't-1',
        messageId: 'm-1',
        updates: { content: 'x' },
        resendAttemptId: 'bad:colon'
      })
    ).toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 't-1',
        messageId: 'm-1',
        updates: { content: 'x' },
        resendAttemptId: ''
      })
    ).toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 't-1',
        messageId: 'm-1',
        updates: { content: 'x' },
        resendAttemptId: ATTEMPT,
        askId: 'm-user-1'
      })
    ).toThrow()
  })

  it('update-message-and-blocks accepts a well-formed carrier and rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message-and-blocks', {
        topicId: 't-1',
        messageUpdates: { id: 'm-1' },
        blocksToUpdate: [],
        resendAttemptId: ATTEMPT
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-message-and-blocks', {
        topicId: 't-1',
        messageUpdates: { id: 'm-1' },
        blocksToUpdate: [],
        resendAttemptId: ATTEMPT,
        extra: 'nope'
      })
    ).toThrow()
  })

  it('block write requests accept a well-formed carrier and reject malformed ones', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-blocks', {
        blocks: [{ id: 'b-1', messageId: 'm-1' }],
        resendAttemptId: ATTEMPT
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        blockId: 'b-1',
        updates: { content: 'x' },
        resendAttemptId: ATTEMPT
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:bulk-add-blocks', {
        blocks: [{ id: 'b-1', messageId: 'm-1' }],
        resendAttemptId: ATTEMPT
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:bulk-add-blocks', {
        blocks: [{ id: 'b-1', messageId: 'm-1' }],
        resendAttemptId: 'has:colon'
      })
    ).toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-blocks', {
        blocks: [{ id: 'b-1', messageId: 'm-1' }],
        diagnostics: { correlationId: 'x', ordinal: 1 },
        resendAttemptId: ATTEMPT
      })
    ).not.toThrow()
  })
})

describe('resend attempt mapping — reset success response roundtrip', () => {
  const cleanup = { affectedFileIds: ['f-1'], remainingReferenceCounts: { 'f-1': 0 } }

  it('accepts cleanup facts plus a strictly-closed mapping', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', {
        ok: true,
        value: { ...cleanup, attempts: [mapping('m-1', ATTEMPT)] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('accepts an empty mapping (no messages reset)', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', {
        ok: true,
        value: { ...cleanup, attempts: [] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('rejects a missing mapping, unknown value keys, and non-closed entries', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', { ok: true, value: { ...cleanup } })
    ).toThrow()
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', {
        ok: true,
        value: { ...cleanup, attempts: [], watermark: 3 }
      })
    ).toThrow()
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', {
        ok: true,
        value: { ...cleanup, attempts: [{ ...mapping('m-1', ATTEMPT), askId: 'u-1' }] }
      })
    ).toThrow()
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', {
        ok: true,
        value: { ...cleanup, attempts: [mapping('m-1', 'bad:colon')] }
      })
    ).toThrow()
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', {
        ok: true,
        value: {
          ...cleanup,
          attempts: [mapping('m-1', ATTEMPT), mapping('m-1', 'attempt-2', 2)]
        }
      })
    ).toThrow()
  })
})

describe('attempt issuance ordering — revision/epoch are closed and distinct', () => {
  const cleanup = { affectedFileIds: [], remainingReferenceCounts: {} }
  const resetResult = (attempts: unknown) => ({
    ok: true,
    value: { ...cleanup, attempts },
    effects: {
      closure: { scope: 'topics', topicIds: ['t-1'] },
      navigation: { scope: 'topics', topicIds: ['t-1'] }
    }
  })

  it('accepts distinct (epoch, revision) pairs across messages', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:reset-messages-for-resend',
        resetResult([mapping('m-1', ATTEMPT, 3), mapping('m-2', 'attempt-2', 7)])
      )
    ).not.toThrow()
    // Same revision under a different epoch is a different connection lineage.
    expect(() =>
      validateChatDbResult(
        'chatdb:reset-messages-for-resend',
        resetResult([mapping('m-1', ATTEMPT, 3), mapping('m-2', 'attempt-2', 3, 'epoch-2')])
      )
    ).not.toThrow()
  })

  it('rejects duplicate (epoch, revision), non-positive/non-integer revisions, and bad epochs', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:reset-messages-for-resend',
        resetResult([mapping('m-1', ATTEMPT, 3), mapping('m-2', 'attempt-2', 3)])
      )
    ).toThrow()
    for (const badRevision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        validateChatDbResult('chatdb:reset-messages-for-resend', resetResult([mapping('m-1', ATTEMPT, badRevision)]))
      ).toThrow()
    }
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', resetResult([mapping('m-1', ATTEMPT, 1, 'bad:epoch')]))
    ).toThrow()
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', resetResult([mapping('m-1', ATTEMPT, 1, '')]))
    ).toThrow()
    // Missing ordering fields reject (closed 4-key entry).
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', resetResult([{ messageId: 'm-1', attemptId: ATTEMPT }]))
    ).toThrow()
  })
})

describe('initial-generation attempt acks', () => {
  const appendEffects = {
    closure: { scope: 'topics', topicIds: ['t-1'] },
    navigation: { scope: 'topics', topicIds: ['t-1'] },
    structure: { scope: 'topics', topicIds: ['t-1'] }
  }
  const appendValue = (extra: Record<string, unknown>) => ({
    topicId: 't-1',
    branchId: null,
    messageId: 'm-1',
    createdMessageIds: ['m-1'],
    mutableMessageIds: ['m-1'],
    ...extra
  })

  it('append-message accepts an attempt only for the genuinely created message', () => {
    expect(() =>
      validateChatDbResult('chatdb:append-message', {
        ok: true,
        value: appendValue({ attempt: mapping('m-1', ATTEMPT) }),
        effects: appendEffects
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:append-message', {
        ok: true,
        value: appendValue({ attempt: mapping('m-2', ATTEMPT) }),
        effects: appendEffects
      })
    ).toThrow()
    expect(() =>
      validateChatDbResult('chatdb:append-message', {
        ok: true,
        value: { ...appendValue({ attempt: mapping('m-1', ATTEMPT) }), createdMessageIds: [], mutableMessageIds: [] },
        effects: appendEffects
      })
    ).toThrow()
    expect(() =>
      validateChatDbResult('chatdb:append-message', {
        ok: true,
        value: appendValue({ attempt: { ...mapping('m-1', ATTEMPT), extra: 1 } }),
        effects: appendEffects
      })
    ).toThrow()
  })

  const insertValue = (extra: Record<string, unknown>) => ({
    affectedFileIds: [],
    remainingReferenceCounts: {},
    topicId: 't-1',
    branchId: null,
    afterMessageId: 'm-0',
    insertedMessages: [{ id: 'm-1' }],
    insertedBlocks: [],
    insertedMessageIds: ['m-1'],
    patchedMessageIds: [],
    beforeMessageId: 'm-0',
    nextMessageId: null,
    mutableMessageIds: ['m-1'],
    ...extra
  })
  const insertEffects = {
    closure: { scope: 'topics', topicIds: ['t-1'] },
    navigation: { scope: 'topics', topicIds: ['t-1'] },
    structure: { scope: 'topics', topicIds: ['t-1'] }
  }

  it('insert-messages-after-anchor accepts attempts only for genuinely inserted ids', () => {
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: insertValue({ attempts: [mapping('m-1', ATTEMPT, 5)] }),
        effects: insertEffects
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: insertValue({ attempts: [mapping('m-9', ATTEMPT, 5)] }),
        effects: insertEffects
      })
    ).toThrow()
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: insertValue({ attempts: [mapping('m-1', ATTEMPT, 0)] }),
        effects: insertEffects
      })
    ).toThrow()
  })
})

describe('superseded carrier failure envelope', () => {
  it('accepts the SUPERSEDED_ERROR failure shape on a carrier write channel', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-message', {
        ok: false,
        error: {
          code: 'SUPERSEDED_ERROR',
          message: 'Resend attempt is not the current authority for its target',
          retryable: false,
          details: { reason: 'superseded', resendAttemptId: ATTEMPT }
        }
      })
    ).not.toThrow()
  })
})
