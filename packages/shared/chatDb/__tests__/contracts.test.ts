import { describe, expect, it } from 'vitest'

import {
  type ChatDbChannel,
  chatDbContracts,
  getContract,
  MAX_ARRAY_LENGTH,
  validateChatDbRequest,
  validateChatDbResult,
  ValidationError
} from '../index'

// ===========================================================================
// Contract registry completeness
// ===========================================================================

describe('chatDbContracts', () => {
  const expectedChannels = [
    // Original 13 commands
    'chatdb:fetch-messages',
    'chatdb:get-raw-topic',
    'chatdb:topic-exists',
    'chatdb:ensure-topic',
    'chatdb:append-message',
    'chatdb:update-message',
    'chatdb:update-message-and-blocks',
    // PERF-100: one atomic multi-model answer-tab selection
    'chatdb:select-answer-message',
    // BRANCH-12: one atomic multi-model useful selection
    'chatdb:select-useful-answer',
    // One atomic whole-turn fold/unfold (stable group ids, Main-resolved turns)
    'chatdb:set-turn-folds',
    'chatdb:delete-message',
    'chatdb:delete-messages',
    'chatdb:update-blocks',
    'chatdb:update-single-block',
    'chatdb:bulk-add-blocks',
    'chatdb:delete-blocks',
    // Phase 5.1A: segment + reorder + file-reference commands
    'chatdb:list-segments',
    'chatdb:upsert-segment',
    'chatdb:update-segment-metadata',
    'chatdb:delete-segment',
    'chatdb:replace-segment-membership',
    'chatdb:reorder-messages',
    'chatdb:reorder-answer-group',
    'chatdb:list-file-refs-by-file',
    'chatdb:count-file-refs-by-file',
    'chatdb:list-blocks-by-file',
    // Phase 5.1B: topic lifecycle + compound mutations
    'chatdb:update-topic-metadata',
    'chatdb:soft-delete-topic',
    'chatdb:restore-topic',
    'chatdb:list-trash-topics',
    'chatdb:hard-delete-topic',
    'chatdb:purge-expired-topics',
    'chatdb:clone-messages-to-topic',
    'chatdb:reset-messages-for-resend',
    'chatdb:resend-user-messages',
    'chatdb:regenerate-assistant-message',
    'chatdb:delete-messages-with-segments',
    'chatdb:delete-messages-with-dependents',
    'chatdb:paste-messages-to-topic',
    // Phase 5.1B-2: search
    'chatdb:search-messages',
    // Phase 5.2B: atomic assistant empty-trash
    'chatdb:empty-trash-topics',
    // Phase 5.3: ownership transfer + assistant reset
    'chatdb:transfer-topic-ownership',
    'chatdb:reset-assistant-topics',
    // S6.1: windowed reads
    'chatdb:fetch-messages-window',
    // S6.2b R-05: authoritative answer-group READ
    'chatdb:fetch-answer-group',
    // S6.2c-1: branch by stable anchor
    'chatdb:branch-messages-to-topic',
    // Topic-internal branches (local-only, no prefix cloning)
    'chatdb:create-branch',
    'chatdb:list-branches',
    'chatdb:rename-branch',
    'chatdb:delete-branch',
    'chatdb:move-selected-turns-to-new-branch',
    // S6.2c-2: Main-authoritative insert after stable anchor
    'chatdb:insert-messages-after-anchor',
    'chatdb:insert-message-groups',
    // S6.3 R-06: authoritative context closure READ
    'chatdb:fetch-context-closure',
    // Authority context-closure resolver (additive; preserves fetch-context-closure)
    'chatdb:resolve-context-closure',
    // One-shot whole-topic snapshot READ (topic exports / knowledge)
    'chatdb:fetch-whole-topic-snapshot',
    // Group-scoped clipboard READ (copy/cut; selected groups only)
    'chatdb:fetch-clipboard-groups',
    // Tree-preserving clipboard (opt-in include child branches)
    'chatdb:fetch-clipboard-tree',
    'chatdb:paste-clipboard-tree',
    'chatdb:replay-clipboard-tree',
    'chatdb:delete-clipboard-tree',
    // Bounded naming/activity authority reads (naming + rate-limit; never whole-topic)
    'chatdb:fetch-topic-naming-context',
    'chatdb:fetch-topic-activity',
    // Batched authoritative latest-message-instant READ (topic ordering)
    'chatdb:fetch-topic-message-times',
    // Standalone topic JSON data exchange (whole-logical-topic export/import)
    'chatdb:export-topic-data',
    'chatdb:import-topic-data',
    // Cross-topic history references (local-only live shared prefix)
    // Cross-topic history references (local-only live shared prefix)
    'chatdb:create-referenced-topic',
    // Operation-scoped branch undo/redo replay (branch create/move/delete/rename)
    'chatdb:replay-branch-operation'
  ]

  it('has entries for all expected channels', () => {
    for (const channel of expectedChannels) {
      expect(chatDbContracts).toHaveProperty(channel)
    }
  })

  it('has exactly the expected number of contracts', () => {
    expect(Object.keys(chatDbContracts)).toHaveLength(expectedChannels.length)
  })

  it('every contract has allowedKeys, validate, and validateResult', () => {
    for (const [, contract] of Object.entries(chatDbContracts)) {
      expect(contract.allowedKeys).toBeInstanceOf(Set)
      expect(typeof contract.validate).toBe('function')
      expect(typeof contract.validateResult).toBe('function')
    }
  })
})

// ===========================================================================
// getContract
// ===========================================================================

describe('getContract', () => {
  it('returns contract for valid channel', () => {
    const contract = getContract('chatdb:fetch-messages')
    expect(contract).toBeDefined()
    expect(typeof contract.validate).toBe('function')
  })
})

// ===========================================================================
// Per-command validation: valid requests
// ===========================================================================

describe('validateChatDbRequest — valid payloads', () => {
  it('fetch-messages: { topicId }', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-messages', { topicId: 'topic-1' })).not.toThrow()
  })

  it('get-raw-topic: { topicId }', () => {
    expect(() => validateChatDbRequest('chatdb:get-raw-topic', { topicId: 'topic-1' })).not.toThrow()
  })

  it('topic-exists: { topicId }', () => {
    expect(() => validateChatDbRequest('chatdb:topic-exists', { topicId: 'topic-1' })).not.toThrow()
  })

  it('ensure-topic: { topicId }', () => {
    expect(() => validateChatDbRequest('chatdb:ensure-topic', { topicId: 'topic-1' })).not.toThrow()
  })

  it('ensure-topic: { topicId, assistantId }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:ensure-topic', {
        topicId: 'topic-1',
        assistantId: 'asst-1'
      })
    ).not.toThrow()
  })

  it('ensure-topic accepts an initial name', () => {
    expect(() =>
      validateChatDbRequest('chatdb:ensure-topic', { topicId: 'topic-1', assistantId: 'asst-1', name: 'Named topic' })
    ).not.toThrow()
  })

  it('ensure-topic rejects a non-string name', () => {
    expect(() => validateChatDbRequest('chatdb:ensure-topic', { topicId: 'topic-1', name: 42 })).toThrow(
      ValidationError
    )
  })

  it('append-message: minimal', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 'topic-1',
        message: { id: 'msg-1' },
        blocks: []
      })
    ).not.toThrow()
  })

  it('append-message: with blocks and insertIndex', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 'topic-1',
        message: { id: 'msg-1', role: 'user', content: 'hello' },
        blocks: [{ id: 'blk-1', messageId: 'msg-1', type: 'text', content: 'hello' }],
        insertIndex: 0
      })
    ).not.toThrow()
  })

  it('update-message: partial updates', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 'topic-1',
        messageId: 'msg-1',
        updates: { content: 'updated', status: 'done' }
      })
    ).not.toThrow()
  })

  it('update-message: null clears field', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 'topic-1',
        messageId: 'msg-1',
        updates: { content: null }
      })
    ).not.toThrow()
  })

  // --- update-message: optional conditional usage mode ----------------------

  it('update-message: accepts a conditional usage request with exactly the usage patch', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 'topic-1',
        messageId: 'msg-1',
        updates: { usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 5 } },
        usageCondition: { textContents: ['hello'], fileIds: ['file-1'] }
      })
    ).not.toThrow()
    // Empty snapshot arrays are the legitimate "no text / no attachment" case.
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 'topic-1',
        messageId: 'msg-1',
        updates: { usage: { total_tokens: 0 } },
        usageCondition: { textContents: [], fileIds: [] }
      })
    ).not.toThrow()
  })

  it('update-message: conditional mode rejects any patch other than exactly usage', () => {
    const condition = { textContents: ['hello'], fileIds: [] }
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 'topic-1',
        messageId: 'msg-1',
        updates: { usage: { total_tokens: 5 }, content: 'edited' },
        usageCondition: condition
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 'topic-1',
        messageId: 'msg-1',
        updates: { content: 'edited' },
        usageCondition: condition
      })
    ).toThrow(ValidationError)
    // `usage` must be a JSON object, not a scalar.
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 'topic-1',
        messageId: 'msg-1',
        updates: { usage: 5 },
        usageCondition: condition
      })
    ).toThrow(ValidationError)
  })

  it('update-message: conditional mode validates the condition shape', () => {
    const usagePatch = { updates: { usage: { total_tokens: 5 } }, topicId: 'topic-1', messageId: 'msg-1' }
    expect(() =>
      validateChatDbRequest('chatdb:update-message', { ...usagePatch, usageCondition: { textContents: ['a'] } })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        ...usagePatch,
        usageCondition: { textContents: ['a'], fileIds: [], extra: true }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        ...usagePatch,
        usageCondition: { textContents: [''], fileIds: [] }
      })
    ).toThrow(ValidationError)
    expect(() => validateChatDbRequest('chatdb:update-message', { ...usagePatch, usageCondition: null })).toThrow(
      ValidationError
    )
  })

  it('update-message: accepts a null result (ordinary) and a conditional usage outcome', () => {
    expect(() => validateChatDbResult('chatdb:update-message', { ok: true, value: null })).not.toThrow()
    expect(() => validateChatDbResult('chatdb:update-message', { ok: true, value: { applied: true } })).not.toThrow()
    for (const rejection of ['target-missing', 'not-user-message', 'usage-present', 'source-changed']) {
      expect(() =>
        validateChatDbResult('chatdb:update-message', { ok: true, value: { applied: false, rejection } })
      ).not.toThrow()
    }
  })

  it('update-message: rejects malformed conditional usage outcomes', () => {
    const bad = [
      { applied: true, rejection: 'usage-present' }, // rejection must be absent when applied
      { applied: false }, // rejection required when rejected
      { applied: false, rejection: 'unknown-code' },
      { applied: 'yes' },
      { applied: true, extra: 1 },
      'applied'
    ]
    for (const value of bad) {
      expect(() => validateChatDbResult('chatdb:update-message', { ok: true, value })).toThrow(ValidationError)
    }
  })

  it('update-message-and-blocks: minimal', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message-and-blocks', {
        topicId: 'topic-1',
        messageUpdates: { id: 'msg-1' },
        blocksToUpdate: []
      })
    ).not.toThrow()
  })

  it('update-message-and-blocks: with blocks', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message-and-blocks', {
        topicId: 'topic-1',
        messageUpdates: { id: 'msg-1', content: 'updated' },
        blocksToUpdate: [{ id: 'blk-1', messageId: 'msg-1', content: 'new' }]
      })
    ).not.toThrow()
  })

  it('select-answer-message: minimal valid selected-only request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:select-answer-message', {
        topicId: 'topic-1',
        selectedMessageId: 'a-2'
      })
    ).not.toThrow()
  })

  it('delete-messages-with-dependents: { topicId, messageIds } plural roots', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-dependents', {
        topicId: 'topic-1',
        messageIds: ['msg-1']
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-dependents', {
        topicId: 'topic-1',
        messageIds: ['u1', 'u2']
      })
    ).not.toThrow()
  })

  it('delete-message: { topicId, messageId }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-message', {
        topicId: 'topic-1',
        messageId: 'msg-1'
      })
    ).not.toThrow()
  })

  it('delete-messages: { topicId, messageIds }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages', {
        topicId: 'topic-1',
        messageIds: ['msg-1', 'msg-2']
      })
    ).not.toThrow()
  })

  it('update-blocks: with blocks array', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-blocks', {
        blocks: [{ id: 'blk-1', messageId: 'msg-1' }]
      })
    ).not.toThrow()
  })

  it('update-blocks: empty array', () => {
    expect(() => validateChatDbRequest('chatdb:update-blocks', { blocks: [] })).not.toThrow()
  })

  it('update-single-block: { blockId, updates }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        blockId: 'blk-1',
        updates: { content: 'new content' }
      })
    ).not.toThrow()
  })

  it('bulk-add-blocks: with blocks array', () => {
    expect(() =>
      validateChatDbRequest('chatdb:bulk-add-blocks', {
        blocks: [{ id: 'blk-1', messageId: 'msg-1' }]
      })
    ).not.toThrow()
  })

  it('delete-blocks: { blockIds }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-blocks', {
        blockIds: ['blk-1', 'blk-2']
      })
    ).not.toThrow()
  })

  // Phase 5.1A: segment commands
  it('list-segments: { topicId }', () => {
    expect(() => validateChatDbRequest('chatdb:list-segments', { topicId: 'topic-1' })).not.toThrow()
  })

  it('upsert-segment: minimal', () => {
    expect(() =>
      validateChatDbRequest('chatdb:upsert-segment', {
        segmentId: 'seg-1',
        topicId: 'topic-1',
        messageIds: [],
        branchId: null
      })
    ).not.toThrow()
  })

  it('upsert-segment: with name, messageIds, color', () => {
    expect(() =>
      validateChatDbRequest('chatdb:upsert-segment', {
        segmentId: 'seg-1',
        topicId: 'topic-1',
        name: 'My Segment',
        messageIds: ['msg-1', 'msg-2'],
        color: '#ff0000',
        branchId: 'branch-1'
      })
    ).not.toThrow()
  })

  it('update-segment-metadata: { segmentId }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-segment-metadata', {
        segmentId: 'seg-1',
        branchId: null
      })
    ).not.toThrow()
  })

  it('update-segment-metadata: with name and color', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-segment-metadata', {
        segmentId: 'seg-1',
        name: 'Updated Name',
        color: '#00ff00',
        branchId: 'branch-1'
      })
    ).not.toThrow()
  })

  it('update-segment-metadata: folded presentation flag (boolean sets, null clears)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-segment-metadata', {
        segmentId: 'seg-1',
        folded: true,
        branchId: null
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-segment-metadata', {
        segmentId: 'seg-1',
        folded: false,
        branchId: 'branch-1'
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-segment-metadata', {
        segmentId: 'seg-1',
        folded: null,
        branchId: null
      })
    ).not.toThrow()
    // Expanding/collapsing is an explicit boolean — never a truthy string.
    expect(() =>
      validateChatDbRequest('chatdb:update-segment-metadata', {
        segmentId: 'seg-1',
        folded: 'false',
        branchId: null
      })
    ).toThrow(ValidationError)
  })

  it('delete-segment: { segmentId, branchId }', () => {
    expect(() => validateChatDbRequest('chatdb:delete-segment', { segmentId: 'seg-1', branchId: null })).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:delete-segment', { segmentId: 'seg-1', branchId: 'branch-1' })
    ).not.toThrow()
  })

  it('replace-segment-membership: { segmentId, messageIds }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:replace-segment-membership', {
        segmentId: 'seg-1',
        messageIds: ['msg-1', 'msg-2', 'msg-3'],
        branchId: null
      })
    ).not.toThrow()
  })

  it('replace-segment-membership: empty messageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:replace-segment-membership', {
        segmentId: 'seg-1',
        messageIds: [],
        branchId: 'branch-1'
      })
    ).not.toThrow()
  })

  // Group-mutation writers must state the route they address: `null` is the topic
  // main route, a non-empty string is that branch's effective route. Omission is
  // not a route — it is rejected at the contract boundary, so a writer can never
  // silently fall back to the main route.
  describe('segment group mutations require an explicit route', () => {
    const groupMutationRequests: { channel: ChatDbChannel; request: Record<string, unknown> }[] = [
      {
        channel: 'chatdb:upsert-segment',
        request: { segmentId: 'seg-1', topicId: 'topic-1', messageIds: ['msg-1'] }
      },
      {
        channel: 'chatdb:update-segment-metadata',
        request: { segmentId: 'seg-1', name: 'Renamed' }
      },
      { channel: 'chatdb:delete-segment', request: { segmentId: 'seg-1' } },
      {
        channel: 'chatdb:replace-segment-membership',
        request: { segmentId: 'seg-1', messageIds: ['msg-1'] }
      }
    ]

    for (const { channel, request } of groupMutationRequests) {
      it(`${channel}: rejects an absent route`, () => {
        expect(() => validateChatDbRequest(channel, { ...request })).toThrow(ValidationError)
      })

      it(`${channel}: rejects an undefined route`, () => {
        expect(() => validateChatDbRequest(channel, { ...request, branchId: undefined })).toThrow(ValidationError)
      })

      it(`${channel}: rejects an empty-string route`, () => {
        expect(() => validateChatDbRequest(channel, { ...request, branchId: '' })).toThrow(ValidationError)
      })

      it(`${channel}: accepts the explicit main route`, () => {
        expect(() => validateChatDbRequest(channel, { ...request, branchId: null })).not.toThrow()
      })

      it(`${channel}: accepts a branch route`, () => {
        expect(() => validateChatDbRequest(channel, { ...request, branchId: 'branch-1' })).not.toThrow()
      })
    }
  })

  // Phase 5.1A: message reorder
  it('reorder-messages: { topicId, messageIds }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-messages', {
        topicId: 'topic-1',
        messageIds: ['msg-3', 'msg-1', 'msg-2']
      })
    ).not.toThrow()
  })

  // Answer-group authority reorder (additive semantic command)
  it('reorder-answer-group: { topicId, anchorMessageId, orderedMessageIds }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-answer-group', {
        topicId: 'topic-1',
        anchorMessageId: 'a-1',
        orderedMessageIds: ['a-2', 'a-1']
      })
    ).not.toThrow()
  })

  // Phase 5.1A: file reference queries
  it('list-file-refs-by-file: { fileId }', () => {
    expect(() => validateChatDbRequest('chatdb:list-file-refs-by-file', { fileId: 'file-1' })).not.toThrow()
  })

  it('count-file-refs-by-file: { fileId }', () => {
    expect(() => validateChatDbRequest('chatdb:count-file-refs-by-file', { fileId: 'file-1' })).not.toThrow()
  })

  it('list-blocks-by-file: { fileId }', () => {
    expect(() => validateChatDbRequest('chatdb:list-blocks-by-file', { fileId: 'file-1' })).not.toThrow()
  })

  // Phase 5.1B: topic lifecycle
  it('update-topic-metadata: { topicId }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', name: 'New Name' })
    ).not.toThrow()
  })

  it('update-topic-metadata: { topicId, pinned }', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', pinned: true })).not.toThrow()
  })

  it('update-topic-metadata: { topicId, prompt, isAutoNamingEligible }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', {
        topicId: 't1',
        prompt: 'Hello',
        isAutoNamingEligible: true
      })
    ).not.toThrow()
  })

  it('update-topic-metadata: rejects the internal L2 retention marker key (LOCK-TRASH-4 — not renderer mutable)', () => {
    // The `l2TrashRetentionStartedAt` overflow key is importer-owned; the
    // renderer metadata patch boundary must reject any attempt to set it.
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', {
        topicId: 't1',
        l2TrashRetentionStartedAt: '2099-01-01T00:00:00.000Z'
      })
    ).toThrow(ValidationError)
  })

  it('soft-delete-topic: { topicId }', () => {
    expect(() => validateChatDbRequest('chatdb:soft-delete-topic', { topicId: 't1' })).not.toThrow()
  })

  it('soft-delete-topic accepts the current topic name', () => {
    expect(() =>
      validateChatDbRequest('chatdb:soft-delete-topic', { topicId: 't1', name: 'Named topic' })
    ).not.toThrow()
  })

  it('soft-delete-topic rejects a non-string name', () => {
    expect(() => validateChatDbRequest('chatdb:soft-delete-topic', { topicId: 't1', name: false })).toThrow(
      ValidationError
    )
  })

  it('restore-topic: { topicId }', () => {
    expect(() => validateChatDbRequest('chatdb:restore-topic', { topicId: 't1' })).not.toThrow()
  })

  it('list-trash-topics: {}', () => {
    expect(() => validateChatDbRequest('chatdb:list-trash-topics', {})).not.toThrow()
  })

  it('list-trash-topics: { assistantId, limit, cursor }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:list-trash-topics', {
        assistantId: 'a1',
        limit: 10,
        cursor: 'abc'
      })
    ).not.toThrow()
  })

  it('hard-delete-topic: { topicId }', () => {
    expect(() => validateChatDbRequest('chatdb:hard-delete-topic', { topicId: 't1' })).not.toThrow()
  })

  it('purge-expired-topics: { cutoffTimestamp }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: '2025-01-01T00:00:00.000Z' })
    ).not.toThrow()
  })

  // Phase 5.2B: atomic assistant empty-trash (LOCK-531)
  it('empty-trash-topics: { assistantId }', () => {
    expect(() => validateChatDbRequest('chatdb:empty-trash-topics', { assistantId: 'a1' })).not.toThrow()
  })

  // Phase 5.1B: compound mutations
  it('clone-messages-to-topic: { targetTopicId, entries }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:clone-messages-to-topic', {
        targetTopicId: 't1',
        entries: [{ message: { id: 'm1' }, blocks: [{ id: 'b1', messageId: 'm1' }] }]
      })
    ).not.toThrow()
  })

  it('reset-messages-for-resend: { topicId, messages, blockIdsToDelete }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reset-messages-for-resend', {
        topicId: 't1',
        messages: [{ message: { id: 'm1' }, blocks: [] }],
        blockIdsToDelete: ['b1']
      })
    ).not.toThrow()
  })

  it('delete-messages-with-segments: { topicId, messageIds }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-segments', {
        topicId: 't1',
        messageIds: ['m1']
      })
    ).not.toThrow()
  })

  it('paste-messages-to-topic: { topicId, entries }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:paste-messages-to-topic', {
        topicId: 't1',
        entries: [{ message: { id: 'm1' }, blocks: [{ id: 'b1', messageId: 'm1' }] }]
      })
    ).not.toThrow()
  })

  it('paste-messages-to-topic: { topicId, entries, insertIndex }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:paste-messages-to-topic', {
        topicId: 't1',
        entries: [],
        insertIndex: 0
      })
    ).not.toThrow()
  })

  // Phase 5.3: ownership transfer + assistant reset
  it('transfer-topic-ownership: { topicId, assistantId }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:transfer-topic-ownership', { topicId: 't1', assistantId: 'a1' })
    ).not.toThrow()
  })

  it('reset-assistant-topics: { assistantId, replacementTopicId }', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reset-assistant-topics', { assistantId: 'a1', replacementTopicId: 't2' })
    ).not.toThrow()
  })
})

// ===========================================================================
// Per-command validation: invalid requests
// ===========================================================================

describe('validateChatDbRequest — invalid payloads', () => {
  it('rejects non-object request', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-messages', 'bad')).toThrow(ValidationError)
  })

  it('rejects null request', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-messages', null)).toThrow(ValidationError)
  })

  it('rejects unknown properties', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-messages', {
        topicId: 't1',
        unknownProp: true
      })
    ).toThrow(ValidationError)
  })

  it('rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-messages', {})).toThrow(ValidationError)
  })

  it('rejects empty topicId', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-messages', { topicId: '' })).toThrow(ValidationError)
  })

  it('append-message: rejects missing message', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't1',
        blocks: []
      })
    ).toThrow(ValidationError)
  })

  it('append-message: rejects message without id', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't1',
        message: { role: 'user' },
        blocks: []
      })
    ).toThrow(ValidationError)
  })

  it('append-message: rejects block without id', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't1',
        message: { id: 'm1' },
        blocks: [{ messageId: 'm1' }]
      })
    ).toThrow(ValidationError)
  })

  it('append-message: rejects non-integer insertIndex', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't1',
        message: { id: 'm1' },
        blocks: [],
        insertIndex: 1.5
      })
    ).toThrow(ValidationError)
  })

  it('update-message: rejects non-object updates', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 't1',
        messageId: 'm1',
        updates: 'bad'
      })
    ).toThrow(ValidationError)
  })

  it('update-message-and-blocks: rejects messageUpdates without id', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message-and-blocks', {
        topicId: 't1',
        messageUpdates: { content: 'x' },
        blocksToUpdate: []
      })
    ).toThrow(ValidationError)
  })

  // Cross-process authority select-answer-message: selected-ID-only requests
  it('select-answer-message: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:select-answer-message', { selectedMessageId: 'a-1' })).toThrow(
      ValidationError
    )
  })

  it('select-answer-message: rejects missing selectedMessageId', () => {
    expect(() => validateChatDbRequest('chatdb:select-answer-message', { topicId: 't1' })).toThrow(ValidationError)
  })

  it('select-answer-message: rejects empty-string IDs', () => {
    expect(() =>
      validateChatDbRequest('chatdb:select-answer-message', { topicId: '', selectedMessageId: 'a-1' })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:select-answer-message', { topicId: 't1', selectedMessageId: '' })
    ).toThrow(ValidationError)
  })

  it('select-answer-message: rejects legacy messageIds key (unknown key fail-closed)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:select-answer-message', {
        topicId: 't1',
        selectedMessageId: 'a-1',
        messageIds: ['a-1']
      })
    ).toThrow(ValidationError)
  })

  it('select-answer-message: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:select-answer-message', {
        topicId: 't1',
        selectedMessageId: 'a-1',
        foldSelected: true
      })
    ).toThrow(ValidationError)
  })

  // BRANCH-12 select-useful-answer: toggled-ID-only requests
  it('select-useful-answer: minimal valid toggled-only request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:select-useful-answer', {
        topicId: 'topic-1',
        messageId: 'a-2'
      })
    ).not.toThrow()
  })

  it('select-useful-answer: rejects missing/empty IDs and unknown keys', () => {
    expect(() => validateChatDbRequest('chatdb:select-useful-answer', { messageId: 'a-1' })).toThrow(ValidationError)
    expect(() => validateChatDbRequest('chatdb:select-useful-answer', { topicId: 't1' })).toThrow(ValidationError)
    expect(() => validateChatDbRequest('chatdb:select-useful-answer', { topicId: '', messageId: 'a-1' })).toThrow(
      ValidationError
    )
    expect(() => validateChatDbRequest('chatdb:select-useful-answer', { topicId: 't1', messageId: '' })).toThrow(
      ValidationError
    )
    expect(() =>
      validateChatDbRequest('chatdb:select-useful-answer', {
        topicId: 't1',
        messageId: 'a-1',
        useful: true
      })
    ).toThrow(ValidationError)
  })

  it('select-useful-answer: accepts a set useful result and a cleared (null) result', () => {
    expect(() =>
      validateChatDbResult('chatdb:select-useful-answer', {
        ok: true,
        value: { topicId: 't1', askId: 'u1', usefulMessageId: 'a-2', messageIds: ['a-1', 'a-2'] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:select-useful-answer', {
        ok: true,
        value: { topicId: 't1', askId: 'u1', usefulMessageId: null, messageIds: ['a-1', 'a-2'] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('select-useful-answer: rejects useful IDs outside the group and duplicates', () => {
    expect(() =>
      validateChatDbResult('chatdb:select-useful-answer', {
        ok: true,
        value: { topicId: 't1', askId: 'u1', usefulMessageId: 'a-9', messageIds: ['a-1', 'a-2'] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:select-useful-answer', {
        ok: true,
        value: { topicId: 't1', askId: 'u1', usefulMessageId: 'a-1', messageIds: ['a-1', 'a-1'] }
      })
    ).toThrow(ValidationError)
  })

  // Turn-level fold: stable group ids + one boolean; Main resolves whole turns
  it('set-turn-folds: accepts a group-id selection with one boolean state', () => {
    expect(() =>
      validateChatDbRequest('chatdb:set-turn-folds', {
        topicId: 't1',
        selectedGroupIds: ['u1', 'u2'],
        folded: true
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:set-turn-folds', {
        topicId: 't1',
        branchId: 'b1',
        selectedGroupIds: ['u1'],
        folded: false
      })
    ).not.toThrow()
  })

  it('set-turn-folds: rejects empty IDs, empty selection, non-boolean state and unknown keys', () => {
    expect(() => validateChatDbRequest('chatdb:set-turn-folds', { selectedGroupIds: ['u1'], folded: true })).toThrow(
      ValidationError
    )
    expect(() =>
      validateChatDbRequest('chatdb:set-turn-folds', { topicId: '', selectedGroupIds: ['u1'], folded: true })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:set-turn-folds', { topicId: 't1', selectedGroupIds: [], folded: true })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:set-turn-folds', { topicId: 't1', selectedGroupIds: [''], folded: true })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:set-turn-folds', { topicId: 't1', selectedGroupIds: ['u1'], folded: 'yes' })
    ).toThrow(ValidationError)
    // No per-message/positional form can express a partial turn.
    expect(() =>
      validateChatDbRequest('chatdb:set-turn-folds', {
        topicId: 't1',
        selectedGroupIds: ['u1'],
        folded: true,
        messageIds: ['u1']
      })
    ).toThrow(ValidationError)
  })

  it('set-turn-folds: accepts a whole-turn result and rejects partial or inconsistent ones', () => {
    expect(() =>
      validateChatDbResult('chatdb:set-turn-folds', {
        ok: true,
        value: {
          topicId: 't1',
          folded: true,
          turns: [
            { groupId: 'u1', messageIds: ['u1', 'a1'], folded: true },
            { groupId: 'u2', messageIds: ['u2', 'a2'], folded: true }
          ],
          affectedMessageIds: ['u1', 'a1', 'u2', 'a2']
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
    // A turn's state must equal the requested state.
    expect(() =>
      validateChatDbResult('chatdb:set-turn-folds', {
        ok: true,
        value: {
          topicId: 't1',
          folded: true,
          turns: [{ groupId: 'u1', messageIds: ['u1', 'a1'], folded: false }],
          affectedMessageIds: ['u1', 'a1']
        }
      })
    ).toThrow(ValidationError)
    // affectedMessageIds must equal the written turn membership.
    expect(() =>
      validateChatDbResult('chatdb:set-turn-folds', {
        ok: true,
        value: {
          topicId: 't1',
          folded: true,
          turns: [{ groupId: 'u1', messageIds: ['u1', 'a1'], folded: true }],
          affectedMessageIds: ['u1']
        }
      })
    ).toThrow(ValidationError)
    // One message may belong to only one resolved turn.
    expect(() =>
      validateChatDbResult('chatdb:set-turn-folds', {
        ok: true,
        value: {
          topicId: 't1',
          folded: true,
          turns: [
            { groupId: 'u1', messageIds: ['u1', 'a1'], folded: true },
            { groupId: 'u2', messageIds: ['a1', 'u2'], folded: true }
          ],
          affectedMessageIds: ['u1', 'a1', 'u2']
        }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:delete-messages-with-dependents', { messageIds: ['m1'] })).toThrow(
      ValidationError
    )
  })

  it('delete-messages-with-dependents: rejects missing messageIds', () => {
    expect(() => validateChatDbRequest('chatdb:delete-messages-with-dependents', { topicId: 't1' })).toThrow(
      ValidationError
    )
  })

  it('delete-messages-with-dependents: rejects empty messageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-dependents', { topicId: 't1', messageIds: [] })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects duplicate root IDs', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-dependents', { topicId: 't1', messageIds: ['m1', 'm1'] })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects empty-string IDs', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-dependents', { topicId: '', messageIds: ['m1'] })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-dependents', { topicId: 't1', messageIds: [''] })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects legacy singular key and unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-dependents', {
        topicId: 't1',
        messageIds: ['m1'],
        messageId: 'm1'
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages: rejects non-string array', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages', {
        topicId: 't1',
        messageIds: [42]
      })
    ).toThrow(ValidationError)
  })

  it('delete-blocks: rejects non-array blockIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-blocks', {
        blockIds: 'not-array'
      })
    ).toThrow(ValidationError)
  })

  it('rejects values with non-JSON-safe content (Date)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 't1',
        messageId: 'm1',
        updates: { createdAt: new Date() }
      })
    ).toThrow(ValidationError)
  })

  it('rejects values with undefined in updates', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 't1',
        messageId: 'm1',
        updates: { content: undefined }
      })
    ).toThrow(ValidationError)
  })

  // Phase 5.1A: segment command invalid payloads
  it('list-segments: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:list-segments', {})).toThrow(ValidationError)
  })

  it('upsert-segment: rejects missing segmentId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:upsert-segment', {
        topicId: 't1',
        messageIds: []
      })
    ).toThrow(ValidationError)
  })

  it('upsert-segment: rejects missing topicId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:upsert-segment', {
        segmentId: 'seg-1',
        messageIds: []
      })
    ).toThrow(ValidationError)
  })

  it('upsert-segment: rejects non-array messageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:upsert-segment', {
        segmentId: 'seg-1',
        topicId: 't1',
        messageIds: 'not-array'
      })
    ).toThrow(ValidationError)
  })

  it('upsert-segment: rejects non-string in messageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:upsert-segment', {
        segmentId: 'seg-1',
        topicId: 't1',
        messageIds: [42]
      })
    ).toThrow(ValidationError)
  })

  it('update-segment-metadata: rejects missing segmentId', () => {
    expect(() => validateChatDbRequest('chatdb:update-segment-metadata', {})).toThrow(ValidationError)
  })

  it('delete-segment: rejects missing segmentId', () => {
    expect(() => validateChatDbRequest('chatdb:delete-segment', {})).toThrow(ValidationError)
  })

  it('replace-segment-membership: rejects missing segmentId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:replace-segment-membership', {
        messageIds: []
      })
    ).toThrow(ValidationError)
  })

  it('replace-segment-membership: rejects non-array messageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:replace-segment-membership', {
        segmentId: 'seg-1',
        messageIds: 'not-array'
      })
    ).toThrow(ValidationError)
  })

  it('reorder-messages: rejects missing topicId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-messages', {
        messageIds: []
      })
    ).toThrow(ValidationError)
  })

  it('reorder-messages: rejects non-array messageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-messages', {
        topicId: 't1',
        messageIds: 'not-array'
      })
    ).toThrow(ValidationError)
  })

  it('reorder-answer-group: rejects missing anchorMessageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-answer-group', {
        topicId: 't1',
        orderedMessageIds: ['a-1']
      })
    ).toThrow(ValidationError)
  })

  it('reorder-answer-group: rejects empty orderedMessageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-answer-group', {
        topicId: 't1',
        anchorMessageId: 'a-1',
        orderedMessageIds: []
      })
    ).toThrow(ValidationError)
  })

  it('reorder-answer-group: rejects duplicate orderedMessageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-answer-group', {
        topicId: 't1',
        anchorMessageId: 'a-1',
        orderedMessageIds: ['a-1', 'a-1']
      })
    ).toThrow(ValidationError)
  })

  it('reorder-answer-group: rejects legacy messageIds key (unknown key fail-closed)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-answer-group', {
        topicId: 't1',
        anchorMessageId: 'a-1',
        orderedMessageIds: ['a-1'],
        messageIds: ['a-1']
      })
    ).toThrow(ValidationError)
  })

  it('reorder-answer-group: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reorder-answer-group', {
        topicId: 't1',
        anchorMessageId: 'a-1',
        orderedMessageIds: ['a-1'],
        extra: 'nope'
      })
    ).toThrow(ValidationError)
  })

  it('list-file-refs-by-file: rejects missing fileId', () => {
    expect(() => validateChatDbRequest('chatdb:list-file-refs-by-file', {})).toThrow(ValidationError)
  })

  it('count-file-refs-by-file: rejects missing fileId', () => {
    expect(() => validateChatDbRequest('chatdb:count-file-refs-by-file', {})).toThrow(ValidationError)
  })

  it('list-blocks-by-file: rejects missing fileId', () => {
    expect(() => validateChatDbRequest('chatdb:list-blocks-by-file', {})).toThrow(ValidationError)
  })

  // Phase 5.1B: topic lifecycle invalid payloads
  it('update-topic-metadata: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', {})).toThrow(ValidationError)
  })

  it('update-topic-metadata: rejects identity field (id)', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', id: 't1' })).toThrow(
      ValidationError
    )
  })

  it('update-topic-metadata: rejects identity field (assistantId)', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', assistantId: 'a1' })).toThrow(
      ValidationError
    )
  })

  it('soft-delete-topic: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:soft-delete-topic', {})).toThrow(ValidationError)
  })

  it('restore-topic: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:restore-topic', {})).toThrow(ValidationError)
  })

  it('list-trash-topics: rejects invalid limit', () => {
    expect(() => validateChatDbRequest('chatdb:list-trash-topics', { limit: -1 })).toThrow(ValidationError)
  })

  it('hard-delete-topic: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:hard-delete-topic', {})).toThrow(ValidationError)
  })

  it('purge-expired-topics: rejects missing cutoffTimestamp', () => {
    expect(() => validateChatDbRequest('chatdb:purge-expired-topics', {})).toThrow(ValidationError)
  })

  // Phase 5.2B: atomic assistant empty-trash (LOCK-531)
  it('empty-trash-topics: rejects missing assistantId', () => {
    expect(() => validateChatDbRequest('chatdb:empty-trash-topics', {})).toThrow(ValidationError)
  })

  it('empty-trash-topics: rejects empty assistantId', () => {
    expect(() => validateChatDbRequest('chatdb:empty-trash-topics', { assistantId: '' })).toThrow(ValidationError)
  })

  it('empty-trash-topics: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:empty-trash-topics', { assistantId: 'a1', cutoffTimestamp: 'x' })
    ).toThrow(ValidationError)
  })

  // Phase 5.1B: compound mutation invalid payloads
  it('clone-messages-to-topic: rejects missing targetTopicId', () => {
    expect(() => validateChatDbRequest('chatdb:clone-messages-to-topic', { entries: [] })).toThrow(ValidationError)
  })

  it('clone-messages-to-topic: rejects entry with missing message.id', () => {
    expect(() =>
      validateChatDbRequest('chatdb:clone-messages-to-topic', {
        targetTopicId: 't1',
        entries: [{ message: {}, blocks: [] }]
      })
    ).toThrow(ValidationError)
  })

  it('clone-messages-to-topic: rejects block without messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:clone-messages-to-topic', {
        targetTopicId: 't1',
        entries: [{ message: { id: 'm1' }, blocks: [{ id: 'b1' }] }]
      })
    ).toThrow(ValidationError)
  })

  it('reset-messages-for-resend: rejects missing topicId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:reset-messages-for-resend', { messages: [], blockIdsToDelete: [] })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-segments: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:delete-messages-with-segments', { messageIds: [] })).toThrow(
      ValidationError
    )
  })

  it('delete-messages-with-segments: rejects non-array messageIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-messages-with-segments', { topicId: 't1', messageIds: 'bad' })
    ).toThrow(ValidationError)
  })

  it('paste-messages-to-topic: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:paste-messages-to-topic', { entries: [] })).toThrow(ValidationError)
  })

  it('paste-messages-to-topic: rejects negative insertIndex', () => {
    expect(() =>
      validateChatDbRequest('chatdb:paste-messages-to-topic', {
        topicId: 't1',
        entries: [],
        insertIndex: -1
      })
    ).toThrow(ValidationError)
  })

  // Phase 5.3: ownership transfer + assistant reset invalid payloads
  it('transfer-topic-ownership: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:transfer-topic-ownership', { assistantId: 'a1' })).toThrow(
      ValidationError
    )
  })

  it('transfer-topic-ownership: rejects missing assistantId', () => {
    expect(() => validateChatDbRequest('chatdb:transfer-topic-ownership', { topicId: 't1' })).toThrow(ValidationError)
  })

  it('reset-assistant-topics: rejects missing assistantId', () => {
    expect(() => validateChatDbRequest('chatdb:reset-assistant-topics', { replacementTopicId: 't2' })).toThrow(
      ValidationError
    )
  })

  it('reset-assistant-topics: rejects missing replacementTopicId', () => {
    expect(() => validateChatDbRequest('chatdb:reset-assistant-topics', { assistantId: 'a1' })).toThrow(ValidationError)
  })
})

// ===========================================================================
// JSON round-trip: request survives JSON.stringify/parse
// ===========================================================================

describe('JSON round-trip', () => {
  it('append-message request survives round-trip', () => {
    const original = {
      topicId: 'topic-1',
      message: {
        id: 'msg-1',
        role: 'user',
        content: 'hello',
        blocks: ['blk-1'],
        createdAt: '2026-07-20T00:00:00Z',
        status: 'sent',
        overflow: { custom: 'data', nested: { a: [1, 2, 3] } }
      },
      blocks: [
        {
          id: 'blk-1',
          messageId: 'msg-1',
          type: 'text',
          content: 'hello',
          sortOrder: 0
        }
      ],
      insertIndex: 2
    }

    const roundTripped = JSON.parse(JSON.stringify(original))
    expect(() => validateChatDbRequest('chatdb:append-message', roundTripped)).not.toThrow()
    expect(roundTripped).toEqual(original)
  })

  it('update-message-and-blocks survives round-trip', () => {
    const original = {
      topicId: 'topic-1',
      messageUpdates: {
        id: 'msg-1',
        content: 'updated content',
        status: 'done',
        overflow: { model: 'gpt-4', tokens: 150 }
      },
      blocksToUpdate: [
        { id: 'blk-1', messageId: 'msg-1', content: 'new block content' },
        { id: 'blk-2', messageId: 'msg-1', type: 'image', content: null }
      ]
    }

    const roundTripped = JSON.parse(JSON.stringify(original))
    expect(() => validateChatDbRequest('chatdb:update-message-and-blocks', roundTripped)).not.toThrow()
    expect(roundTripped).toEqual(original)
  })

  it('select-answer-message survives round-trip', () => {
    const original = {
      topicId: 'topic-1',
      selectedMessageId: 'a-2'
    }

    const roundTripped = JSON.parse(JSON.stringify(original))
    expect(() => validateChatDbRequest('chatdb:select-answer-message', roundTripped)).not.toThrow()
    expect(roundTripped).toEqual(original)
  })

  it('delete-messages-with-dependents survives round-trip', () => {
    const original = { topicId: 'topic-1', messageIds: ['m-1', 'm-2'] }
    const roundTripped = JSON.parse(JSON.stringify(original))
    expect(() => validateChatDbRequest('chatdb:delete-messages-with-dependents', roundTripped)).not.toThrow()
    expect(roundTripped).toEqual(original)
  })

  it('fetch-messages response shape round-trips', () => {
    const response = {
      messages: [
        { id: 'msg-1', role: 'user', content: 'hello' },
        { id: 'msg-2', role: 'assistant', content: 'hi there' }
      ],
      blocks: [
        { id: 'blk-1', messageId: 'msg-1', type: 'text', content: 'hello' },
        { id: 'blk-2', messageId: 'msg-2', type: 'text', content: 'hi there' }
      ]
    }

    const roundTripped = JSON.parse(JSON.stringify(response))
    expect(roundTripped).toEqual(response)
  })
})

// ===========================================================================
// Contract allowedKeys completeness
// ===========================================================================

describe('contract allowedKeys', () => {
  it('fetch-messages has exactly topicId, branchId', () => {
    const keys = getContract('chatdb:fetch-messages').allowedKeys
    expect(keys).toEqual(new Set(['topicId', 'branchId']))
  })

  it('append-message has exactly topicId, branchId, message, blocks, insertIndex, diagnostics, resendAttemptId', () => {
    const keys = getContract('chatdb:append-message').allowedKeys
    expect(keys).toEqual(
      new Set(['topicId', 'branchId', 'message', 'blocks', 'insertIndex', 'diagnostics', 'resendAttemptId'])
    )
  })

  it('update-message-and-blocks has exactly topicId, branchId, messageUpdates, blocksToUpdate, blockIdsToDelete, resendAttemptId', () => {
    const keys = getContract('chatdb:update-message-and-blocks').allowedKeys
    expect(keys).toEqual(
      new Set(['topicId', 'branchId', 'messageUpdates', 'blocksToUpdate', 'blockIdsToDelete', 'resendAttemptId'])
    )
  })

  it('select-answer-message has exactly topicId, branchId, selectedMessageId', () => {
    const keys = getContract('chatdb:select-answer-message').allowedKeys
    expect(keys).toEqual(new Set(['topicId', 'branchId', 'selectedMessageId']))
  })

  it('delete-messages-with-dependents has exactly topicId, branchId, messageIds', () => {
    const keys = getContract('chatdb:delete-messages-with-dependents').allowedKeys
    expect(keys).toEqual(new Set(['topicId', 'branchId', 'messageIds']))
  })

  it('ensure-topic has topicId, assistantId, name, and isAutoNamingEligible keys', () => {
    const keys = getContract('chatdb:ensure-topic').allowedKeys
    expect(keys).toEqual(new Set(['topicId', 'assistantId', 'name', 'isAutoNamingEligible']))
  })

  it('update-blocks has exactly blocks, contentMirror, diagnostics, resendAttemptId, and addressed route context', () => {
    const keys = getContract('chatdb:update-blocks').allowedKeys
    expect(keys).toEqual(new Set(['blocks', 'contentMirror', 'diagnostics', 'resendAttemptId', 'topicId', 'branchId']))
  })

  it('update-single-block has exactly blockId, updates, contentMirror, diagnostics, resendAttemptId, and addressed route context', () => {
    const keys = getContract('chatdb:update-single-block').allowedKeys
    expect(keys).toEqual(
      new Set(['blockId', 'updates', 'contentMirror', 'diagnostics', 'resendAttemptId', 'topicId', 'branchId'])
    )
  })

  it('bulk-add-blocks has exactly blocks, resendAttemptId, and addressed route context', () => {
    const keys = getContract('chatdb:bulk-add-blocks').allowedKeys
    expect(keys).toEqual(new Set(['blocks', 'resendAttemptId', 'topicId', 'branchId']))
  })

  it('delete-blocks has exactly blockIds and addressed route context', () => {
    const keys = getContract('chatdb:delete-blocks').allowedKeys
    expect(keys).toEqual(new Set(['blockIds', 'topicId', 'branchId']))
  })
})

// ===========================================================================
// Block object messageId validation (Fix 1: DTO/validator contract)
// ===========================================================================

describe('block objects require messageId', () => {
  it('append-message: rejects block without messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't1',
        message: { id: 'm1' },
        blocks: [{ id: 'b1' }]
      })
    ).toThrow(ValidationError)
  })

  it('append-message: accepts block with id and messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't1',
        message: { id: 'm1' },
        blocks: [{ id: 'b1', messageId: 'm1' }]
      })
    ).not.toThrow()
  })

  it('append-message: rejects block with empty messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't1',
        message: { id: 'm1' },
        blocks: [{ id: 'b1', messageId: '' }]
      })
    ).toThrow(ValidationError)
  })

  it('update-message-and-blocks: rejects block without messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message-and-blocks', {
        topicId: 't1',
        messageUpdates: { id: 'm1' },
        blocksToUpdate: [{ id: 'b1', content: 'x' }]
      })
    ).toThrow(ValidationError)
  })

  it('update-message-and-blocks: accepts block with id and messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message-and-blocks', {
        topicId: 't1',
        messageUpdates: { id: 'm1' },
        blocksToUpdate: [{ id: 'b1', messageId: 'm1', content: 'x' }]
      })
    ).not.toThrow()
  })

  it('update-blocks: rejects block without messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-blocks', {
        blocks: [{ id: 'b1' }]
      })
    ).toThrow(ValidationError)
  })

  it('update-blocks: accepts block with id and messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-blocks', {
        blocks: [{ id: 'b1', messageId: 'm1' }]
      })
    ).not.toThrow()
  })

  it('bulk-add-blocks: rejects block without messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:bulk-add-blocks', {
        blocks: [{ id: 'b1', type: 'text', content: 'x' }]
      })
    ).toThrow(ValidationError)
  })

  it('bulk-add-blocks: accepts block with id and messageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:bulk-add-blocks', {
        blocks: [{ id: 'b1', messageId: 'm1', type: 'text' }]
      })
    ).not.toThrow()
  })

  it('update-single-block: does NOT require messageId in updates patch', () => {
    // updates is a partial patch, not a full block — messageId is NOT required
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        blockId: 'b1',
        updates: { content: 'new' }
      })
    ).not.toThrow()
  })
})

// ===========================================================================
// append-message: optional diagnostics correlation metadata (LOCK-004)
// ===========================================================================

describe('append-message diagnostics correlation metadata', () => {
  const baseRequest = {
    topicId: 't1',
    message: { id: 'm1', content: 'hi' },
    blocks: [{ id: 'b1', messageId: 'm1', content: 'hi' }]
  }

  it('accepts a full diagnostics object with correlationId and ordinal', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        ...baseRequest,
        diagnostics: { correlationId: 'snd-abc-123', ordinal: 1 }
      })
    ).not.toThrow()
  })

  it('accepts diagnostics with only correlationId (ordinal absent)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        ...baseRequest,
        diagnostics: { correlationId: 'snd-abc-123' }
      })
    ).not.toThrow()
  })

  it('accepts diagnostics with only ordinal (correlationId absent)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        ...baseRequest,
        diagnostics: { ordinal: 2 }
      })
    ).not.toThrow()
  })

  it('rejects diagnostics with unknown properties', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        ...baseRequest,
        diagnostics: { correlationId: 'snd-abc', message: 'leak' }
      })
    ).toThrow(ValidationError)
  })

  it('rejects empty correlationId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        ...baseRequest,
        diagnostics: { correlationId: '' }
      })
    ).toThrow(ValidationError)
  })

  it('rejects over-length correlationId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        ...baseRequest,
        diagnostics: { correlationId: 'x'.repeat(65) }
      })
    ).toThrow(ValidationError)
  })

  it('rejects non-integer, zero, negative, or oversized ordinal', () => {
    for (const ordinal of [0, -1, 1.5, 101, '1']) {
      expect(() =>
        validateChatDbRequest('chatdb:append-message', {
          ...baseRequest,
          diagnostics: { ordinal }
        })
      ).toThrow(ValidationError)
    }
  })

  it('rejects non-object diagnostics and null diagnostics', () => {
    for (const diagnostics of ['snd-abc', 1, true, null, ['snd-abc']]) {
      expect(() =>
        validateChatDbRequest('chatdb:append-message', {
          ...baseRequest,
          diagnostics
        })
      ).toThrow(ValidationError)
    }
  })

  it('rejects diagnostics on non-append channels (allowedKeys not widened)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-message', {
        topicId: 't1',
        messageId: 'm1',
        updates: { content: 'x' },
        diagnostics: { correlationId: 'snd-abc' }
      })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// streaming write channels: optional diagnostics correlation metadata
// (PERF-STREAM-ATTR-001, LOCK-STREAM-ATTR-001)
// ===========================================================================

describe('streaming write diagnostics correlation metadata', () => {
  const singleBlockBase = {
    blockId: 'b1',
    updates: { content: 'new' }
  }
  const blocksBase = {
    blocks: [{ id: 'b1', messageId: 'm1', content: 'hi' }]
  }

  it('update-single-block accepts a full diagnostics object', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...singleBlockBase,
        diagnostics: { correlationId: 'snd-abc-123', ordinal: 1 }
      })
    ).not.toThrow()
  })

  it('update-single-block accepts diagnostics with only correlationId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...singleBlockBase,
        diagnostics: { correlationId: 'snd-abc-123' }
      })
    ).not.toThrow()
  })

  it('update-blocks accepts a full diagnostics object', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-blocks', {
        ...blocksBase,
        diagnostics: { correlationId: 'snd-abc-123', ordinal: 2 }
      })
    ).not.toThrow()
  })

  it('update-blocks accepts diagnostics with only ordinal', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-blocks', {
        ...blocksBase,
        diagnostics: { ordinal: 3 }
      })
    ).not.toThrow()
  })

  it('update-single-block rejects diagnostics with unknown properties', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...singleBlockBase,
        diagnostics: { correlationId: 'snd-abc', message: 'leak' }
      })
    ).toThrow(ValidationError)
  })

  it('update-blocks rejects empty correlationId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-blocks', {
        ...blocksBase,
        diagnostics: { correlationId: '' }
      })
    ).toThrow(ValidationError)
  })

  it('update-single-block rejects over-length correlationId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...singleBlockBase,
        diagnostics: { correlationId: 'x'.repeat(65) }
      })
    ).toThrow(ValidationError)
  })

  it('update-blocks rejects non-integer, zero, negative, or oversized ordinal', () => {
    for (const ordinal of [0, -1, 1.5, 101, '1']) {
      expect(() =>
        validateChatDbRequest('chatdb:update-blocks', {
          ...blocksBase,
          diagnostics: { ordinal }
        })
      ).toThrow(ValidationError)
    }
  })

  it('update-single-block rejects non-object diagnostics and null diagnostics', () => {
    for (const diagnostics of ['snd-abc', 1, true, null, ['snd-abc']]) {
      expect(() =>
        validateChatDbRequest('chatdb:update-single-block', {
          ...singleBlockBase,
          diagnostics
        })
      ).toThrow(ValidationError)
    }
  })

  it('absents diagnostics preserves the exact prior accepted shapes', () => {
    expect(() => validateChatDbRequest('chatdb:update-single-block', singleBlockBase)).not.toThrow()
    expect(() => validateChatDbRequest('chatdb:update-blocks', blocksBase)).not.toThrow()
  })
})

// ===========================================================================
// Result validation: positive cases (all commands)
// ===========================================================================

describe('validateChatDbResult — valid success envelopes', () => {
  it('fetch-messages: valid response with messages and blocks', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: {
          messages: [{ id: 'm1', role: 'user' }],
          blocks: [{ id: 'b1', messageId: 'm1', type: 'text' }]
        }
      })
    ).not.toThrow()
  })

  it('fetch-messages: valid empty response', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: { messages: [], blocks: [] }
      })
    ).not.toThrow()
  })

  it('get-raw-topic: null value (not found)', () => {
    expect(() => validateChatDbResult('chatdb:get-raw-topic', { ok: true, value: null })).not.toThrow()
  })

  it('get-raw-topic: object value with id and messages', () => {
    expect(() =>
      validateChatDbResult('chatdb:get-raw-topic', {
        ok: true,
        value: { id: 'topic-1', messages: [{ id: 'm1' }] }
      })
    ).not.toThrow()
  })

  it('topic-exists: boolean true', () => {
    expect(() => validateChatDbResult('chatdb:topic-exists', { ok: true, value: true })).not.toThrow()
  })

  it('topic-exists: boolean false', () => {
    expect(() => validateChatDbResult('chatdb:topic-exists', { ok: true, value: false })).not.toThrow()
  })

  it('ensure-topic: null value', () => {
    expect(() => validateChatDbResult('chatdb:ensure-topic', { ok: true, value: null })).not.toThrow()
  })

  it('append-message: accepts a Main-issued creation acknowledgment', () => {
    expect(() =>
      validateChatDbResult('chatdb:append-message', {
        ok: true,
        value: {
          topicId: 't-1',
          branchId: null,
          messageId: 'm-1',
          createdMessageIds: ['m-1'],
          mutableMessageIds: ['m-1']
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] },
          structure: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('append-message: rejects a null success value', () => {
    expect(() => validateChatDbResult('chatdb:append-message', { ok: true, value: null })).toThrow(ValidationError)
  })

  it('update-message: null value', () => {
    expect(() => validateChatDbResult('chatdb:update-message', { ok: true, value: null })).not.toThrow()
  })

  it('select-answer-message: accepts authoritative group response', () => {
    expect(() =>
      validateChatDbResult('chatdb:select-answer-message', {
        ok: true,
        value: { topicId: 't1', askId: 'ask-1', selectedMessageId: 'a-2', messageIds: ['a-1', 'a-2'] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('select-answer-message: rejects null success value', () => {
    expect(() => validateChatDbResult('chatdb:select-answer-message', { ok: true, value: null })).toThrow(
      ValidationError
    )
  })

  it('select-answer-message: rejects selected missing from messageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:select-answer-message', {
        ok: true,
        value: { topicId: 't1', askId: 'ask-1', selectedMessageId: 'a-9', messageIds: ['a-1', 'a-2'] }
      })
    ).toThrow(ValidationError)
  })

  it('select-answer-message: rejects duplicate messageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:select-answer-message', {
        ok: true,
        value: { topicId: 't1', askId: 'ask-1', selectedMessageId: 'a-1', messageIds: ['a-1', 'a-1'] }
      })
    ).toThrow(ValidationError)
  })

  it('select-answer-message: rejects empty messageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:select-answer-message', {
        ok: true,
        value: { topicId: 't1', askId: 'ask-1', selectedMessageId: 'a-1', messageIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('select-answer-message: rejects unknown keys in result', () => {
    expect(() =>
      validateChatDbResult('chatdb:select-answer-message', {
        ok: true,
        value: {
          topicId: 't1',
          askId: 'ask-1',
          selectedMessageId: 'a-1',
          messageIds: ['a-1'],
          foldSelected: true
        }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: accepts full semantic response', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't1',
          branchId: null,
          branches: [],
          deletedMessageIds: ['u1', 'a1'],
          deletedBlockIds: ['b1'],
          previousUserMessageIds: ['u1', 'u2'],
          remainingUserMessageIds: ['u2'],
          segments: [],
          restoreGroups: [
            {
              entries: [
                { message: { id: 'u1' }, blocks: [{ id: 'b1', messageId: 'u1' }] },
                { message: { id: 'a1' }, blocks: [] }
              ],
              positionIndex: 0,
              anchorMessageId: 'u2'
            }
          ],
          segmentSnapshots: [],
          boundarySnapshots: []
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('delete-messages-with-dependents: accepts multi-group noncontiguous restore with tail null anchor', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't1',
          branchId: null,
          branches: [],
          deletedMessageIds: ['u1', 'u3'],
          deletedBlockIds: [],
          previousUserMessageIds: ['u1', 'u2', 'u3'],
          remainingUserMessageIds: ['u2'],
          segments: [],
          restoreGroups: [
            {
              entries: [{ message: { id: 'u1' }, blocks: [] }],
              positionIndex: 0,
              anchorMessageId: 'u2'
            },
            {
              entries: [{ message: { id: 'u3' }, blocks: [] }],
              positionIndex: 4,
              anchorMessageId: null
            }
          ],
          segmentSnapshots: [
            {
              id: 's1',
              topicId: 't1',
              name: null,
              messageIds: ['u1', 'u2'],
              headerMessageId: 'u1',
              ownerTopicId: 't1',
              ownerBranchId: null,
              createdAt: null,
              updatedAt: null,
              sortOrder: 0,
              firstMessageId: 'u1',
              lastMessageId: 'u2',
              messageCount: 2
            }
          ],
          boundarySnapshots: [{ kind: 'branch', id: 'branch-1', anchorMessageId: 'u1', expectedAnchorMessageId: 'u2' }]
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('delete-messages-with-dependents: requires the complete branch catalog', () => {
    const base = {
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 't1',
      branchId: null,
      deletedMessageIds: ['m1'],
      deletedBlockIds: [],
      previousUserMessageIds: ['m1'],
      remainingUserMessageIds: [],
      segments: [],
      restoreGroups: [{ entries: [{ message: { id: 'm1' }, blocks: [] }], positionIndex: 0, anchorMessageId: null }],
      segmentSnapshots: [],
      boundarySnapshots: []
    }
    const branch = {
      id: 'b-1',
      topicId: 't1',
      parentBranchId: null,
      anchorMessageId: 'm0',
      name: null,
      createdAt: null,
      updatedAt: null
    }
    // A populated same-topic catalog validates.
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: { ...base, branches: [branch] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
    // Missing catalog never validates (no silent clear downstream).
    const noCatalog: Record<string, unknown> = { ...base, branches: [] as unknown[] }
    delete noCatalog.branches
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', { ok: true, value: noCatalog })
    ).toThrow(ValidationError)
    // Cross-topic entries, duplicate ids, and unknown keys all fail closed.
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: { ...base, branches: [{ ...branch, topicId: 't-x' }] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: { ...base, branches: [branch, branch] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: { ...base, branches: [{ ...branch, extra: 1 }] }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects empty deletedMessageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't1',
          branchId: null,
          branches: [],
          deletedMessageIds: [],
          deletedBlockIds: [],
          previousUserMessageIds: ['u1'],
          remainingUserMessageIds: [],
          segments: [],
          restoreGroups: [],
          segmentSnapshots: [],
          boundarySnapshots: []
        }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects duplicate deletedMessageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't1',
          branchId: null,
          branches: [],
          deletedMessageIds: ['m1', 'm1'],
          deletedBlockIds: [],
          previousUserMessageIds: ['m1'],
          remainingUserMessageIds: [],
          segments: [],
          restoreGroups: [
            { entries: [{ message: { id: 'm1' }, blocks: [] }], positionIndex: 0, anchorMessageId: null }
          ],
          segmentSnapshots: [],
          boundarySnapshots: []
        }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects unknown keys in result', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't1',
          branchId: null,
          branches: [],
          deletedMessageIds: ['m1'],
          deletedBlockIds: [],
          previousUserMessageIds: ['m1'],
          remainingUserMessageIds: [],
          segments: [],
          restoreGroups: [
            { entries: [{ message: { id: 'm1' }, blocks: [] }], positionIndex: 0, anchorMessageId: null }
          ],
          segmentSnapshots: [],
          extra: 1
        }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects unknown keys in restore groups and entries', () => {
    const base = {
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 't1',
      branchId: null,
      branches: [],
      deletedMessageIds: ['m1'],
      deletedBlockIds: [],
      previousUserMessageIds: ['m1'],
      remainingUserMessageIds: [],
      segments: [],
      segmentSnapshots: [],
      boundarySnapshots: []
    }
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          ...base,
          restoreGroups: [
            { entries: [{ message: { id: 'm1' }, blocks: [] }], positionIndex: 0, anchorMessageId: null, extra: 1 }
          ]
        }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          ...base,
          restoreGroups: [
            {
              entries: [{ message: { id: 'm1' }, blocks: [], extra: 1 }],
              positionIndex: 0,
              anchorMessageId: null
            }
          ]
        }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects restore groups that do not cover the deleted set', () => {
    const base = {
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 't1',
      branchId: null,
      branches: [],
      deletedMessageIds: ['m1', 'm2'],
      deletedBlockIds: [],
      previousUserMessageIds: ['m1'],
      remainingUserMessageIds: [],
      segments: [],
      segmentSnapshots: [],
      boundarySnapshots: []
    }
    // Missing m2 coverage.
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          ...base,
          restoreGroups: [{ entries: [{ message: { id: 'm1' }, blocks: [] }], positionIndex: 0, anchorMessageId: null }]
        }
      })
    ).toThrow(ValidationError)
    // Entry outside the deleted set.
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          ...base,
          restoreGroups: [
            {
              entries: [
                { message: { id: 'm1' }, blocks: [] },
                { message: { id: 'mX' }, blocks: [] }
              ],
              positionIndex: 0,
              anchorMessageId: null
            }
          ]
        }
      })
    ).toThrow(ValidationError)
    // Anchor must be a surviving message.
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          ...base,
          restoreGroups: [
            {
              entries: [
                { message: { id: 'm1' }, blocks: [] },
                { message: { id: 'm2' }, blocks: [] }
              ],
              positionIndex: 0,
              anchorMessageId: 'm2'
            }
          ]
        }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects duplicate segment ids', () => {
    const seg = {
      id: 's1',
      topicId: 't1',
      name: null,
      messageIds: [],
      createdAt: null,
      updatedAt: null,
      sortOrder: 0,
      firstMessageId: null,
      lastMessageId: null,
      messageCount: 0
    }
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't1',
          branchId: null,
          branches: [],
          deletedMessageIds: ['m1'],
          deletedBlockIds: [],
          previousUserMessageIds: ['m1'],
          remainingUserMessageIds: [],
          segments: [seg, seg],
          restoreGroups: [
            { entries: [{ message: { id: 'm1' }, blocks: [] }], positionIndex: 0, anchorMessageId: null }
          ],
          segmentSnapshots: [],
          boundarySnapshots: []
        }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-dependents: rejects duplicate segment snapshot ids and unknown segment keys', () => {
    const seg = {
      id: 's1',
      topicId: 't1',
      name: null,
      messageIds: ['m1'],
      createdAt: null,
      updatedAt: null,
      sortOrder: 0,
      firstMessageId: 'm1',
      lastMessageId: 'm1',
      messageCount: 1
    }
    const base = {
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 't1',
      branchId: null,
      branches: [],
      deletedMessageIds: ['m1'],
      deletedBlockIds: [],
      previousUserMessageIds: ['m1'],
      remainingUserMessageIds: [],
      segments: [],
      restoreGroups: [{ entries: [{ message: { id: 'm1' }, blocks: [] }], positionIndex: 0, anchorMessageId: null }]
    }
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: { ...base, segmentSnapshots: [seg, seg] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-dependents', {
        ok: true,
        value: { ...base, segmentSnapshots: [{ ...seg, extra: 1 }] }
      })
    ).toThrow(ValidationError)
  })

  it('update-message-and-blocks: valid FileCleanupResult', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-message-and-blocks', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {}
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('update-message-and-blocks: rejects null value (FileCleanupResult required)', () => {
    expect(() => validateChatDbResult('chatdb:update-message-and-blocks', { ok: true, value: null })).toThrow(
      ValidationError
    )
  })

  it('delete-message: null value', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-message', {
        ok: true,
        value: null,
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('delete-messages: null value', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-messages', {
        ok: true,
        value: null,
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('update-blocks: null value', () => {
    expect(() => validateChatDbResult('chatdb:update-blocks', { ok: true, value: null })).not.toThrow()
  })

  it('update-single-block: null value', () => {
    expect(() => validateChatDbResult('chatdb:update-single-block', { ok: true, value: null })).not.toThrow()
  })

  it('bulk-add-blocks: null value', () => {
    expect(() => validateChatDbResult('chatdb:bulk-add-blocks', { ok: true, value: null })).not.toThrow()
  })

  it('delete-blocks: valid FileCleanupResult', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-blocks', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  it('delete-blocks: rejects null value (FileCleanupResult required)', () => {
    expect(() => validateChatDbResult('chatdb:delete-blocks', { ok: true, value: null })).toThrow(ValidationError)
  })

  // Phase 5.1A: segment commands
  it('list-segments: empty array', () => {
    expect(() => validateChatDbResult('chatdb:list-segments', { ok: true, value: [] })).not.toThrow()
  })

  it('list-segments: array with segments', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-segments', {
        ok: true,
        value: [
          {
            id: 'seg-1',
            topicId: 't1',
            name: 'Seg',
            messageIds: ['m1', 'm2'],
            headerMessageId: 'm1',
            ownerTopicId: 't1',
            ownerBranchId: null,
            createdAt: null,
            updatedAt: null,
            sortOrder: 0,
            firstMessageId: 'm1',
            lastMessageId: 'm2',
            messageCount: 2
          }
        ]
      })
    ).not.toThrow()
  })

  it('list-segments: segment wire carries the persisted folded presentation flag', () => {
    const wire = {
      id: 'seg-1',
      topicId: 't1',
      name: 'Seg',
      messageIds: ['m1', 'm2'],
      headerMessageId: 'm1',
      ownerTopicId: 't1',
      ownerBranchId: null,
      createdAt: null,
      updatedAt: null,
      sortOrder: 0,
      firstMessageId: 'm1',
      lastMessageId: 'm2',
      messageCount: 2
    }
    // Folded state rides the segment row's extra overflow and is part of the
    // declared wire surface (never an accidental pass-through key).
    expect(() =>
      validateChatDbResult('chatdb:list-segments', { ok: true, value: [{ ...wire, folded: true }] })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:list-segments', { ok: true, value: [{ ...wire, folded: false }] })
    ).not.toThrow()
    // An expanded group omits the flag entirely (JSON-safe, no `undefined` own property).
    expect(() => validateChatDbResult('chatdb:list-segments', { ok: true, value: [wire] })).not.toThrow()
    // Only a legal boolean is tolerated.
    expect(() =>
      validateChatDbResult('chatdb:list-segments', { ok: true, value: [{ ...wire, folded: 'yes' }] })
    ).toThrow(ValidationError)
  })
  it('upsert-segment: segment wire value', () => {
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: {
          id: 'seg-1',
          topicId: 't1',
          name: 'Seg',
          messageIds: ['m1'],
          headerMessageId: 'm1',
          ownerTopicId: 't1',
          ownerBranchId: null,
          color: '#ff0000',
          createdAt: null,
          updatedAt: null,
          sortOrder: 1,
          firstMessageId: 'm1',
          lastMessageId: 'm1',
          messageCount: 1
        },
        effects: {
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('update-segment-metadata: segment wire value', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-segment-metadata', {
        ok: true,
        value: {
          id: 'seg-1',
          topicId: 't1',
          name: 'Updated',
          messageIds: [],
          headerMessageId: null,
          ownerTopicId: 't1',
          ownerBranchId: null,
          createdAt: null,
          updatedAt: null,
          sortOrder: 0,
          firstMessageId: null,
          lastMessageId: null,
          messageCount: 0
        },
        effects: {
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('delete-segment: null value', () => {
    expect(() => validateChatDbResult('chatdb:delete-segment', { ok: true, value: null })).not.toThrow()
  })

  it('replace-segment-membership: segment wire value', () => {
    expect(() =>
      validateChatDbResult('chatdb:replace-segment-membership', {
        ok: true,
        value: {
          id: 'seg-1',
          topicId: 't1',
          name: 'Seg',
          messageIds: ['m1'],
          headerMessageId: 'm1',
          ownerTopicId: 't1',
          ownerBranchId: null,
          createdAt: null,
          updatedAt: null,
          sortOrder: 0,
          firstMessageId: 'm1',
          lastMessageId: 'm1',
          messageCount: 1
        }
      })
    ).not.toThrow()
  })

  it('replace-segment-membership: null (deleted)', () => {
    expect(() => validateChatDbResult('chatdb:replace-segment-membership', { ok: true, value: null })).not.toThrow()
  })

  it('segment authority catalog: accepts empty null/null/0 and omits optional color', () => {
    const emptyWire = {
      id: 'seg-e',
      topicId: 't1',
      name: null,
      messageIds: [],
      headerMessageId: null,
      ownerTopicId: 't1',
      ownerBranchId: null,
      createdAt: null,
      updatedAt: null,
      sortOrder: 0,
      firstMessageId: null,
      lastMessageId: null,
      messageCount: 0
    }
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: emptyWire,
        effects: {
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
    expect('color' in emptyWire).toBe(false)
    expect(JSON.parse(JSON.stringify(emptyWire))).toEqual(emptyWire)
  })

  it('segment authority catalog: rejects missing derived fields', () => {
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: { id: 'seg-1', topicId: 't1', name: 'Seg', messageIds: ['m1'], createdAt: null, updatedAt: null }
      })
    ).toThrow(ValidationError)
  })

  it('segment authority catalog: rejects count/bounds mismatch', () => {
    const base = {
      id: 'seg-1',
      topicId: 't1',
      name: 'Seg',
      messageIds: ['m1', 'm2'],
      createdAt: null,
      updatedAt: null,
      sortOrder: 0
    }
    // count mismatch
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: { ...base, firstMessageId: 'm1', lastMessageId: 'm2', messageCount: 1 }
      })
    ).toThrow(ValidationError)
    // first not endpoint
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: { ...base, firstMessageId: 'm2', lastMessageId: 'm2', messageCount: 2 }
      })
    ).toThrow(ValidationError)
    // last not endpoint
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: { ...base, firstMessageId: 'm1', lastMessageId: 'm1', messageCount: 2 }
      })
    ).toThrow(ValidationError)
    // non-null bounds on empty
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: {
          id: 'seg-1',
          topicId: 't1',
          name: 'Seg',
          messageIds: [],
          createdAt: null,
          updatedAt: null,
          sortOrder: 0,
          firstMessageId: 'm1',
          lastMessageId: null,
          messageCount: 0
        }
      })
    ).toThrow(ValidationError)
  })

  it('segment authority catalog: rejects negative/non-integer sortOrder and unknown keys', () => {
    const good = {
      id: 'seg-1',
      topicId: 't1',
      name: 'Seg',
      messageIds: ['m1'],
      createdAt: null,
      updatedAt: null,
      firstMessageId: 'm1',
      lastMessageId: 'm1',
      messageCount: 1
    }
    for (const bad of [-1, 1.5, Number.NaN, '0' as unknown as number]) {
      expect(() =>
        validateChatDbResult('chatdb:upsert-segment', { ok: true, value: { ...good, sortOrder: bad } })
      ).toThrow(ValidationError)
    }
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: { ...good, sortOrder: 0, extra: 1 }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:list-segments', {
        ok: true,
        value: [{ ...good, sortOrder: 0, extra: 1 }]
      })
    ).toThrow(ValidationError)
  })

  // Phase 5.1A: message reorder
  it('reorder-messages: null value', () => {
    expect(() =>
      validateChatDbResult('chatdb:reorder-messages', {
        ok: true,
        value: null,
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  // Answer-group authority reorder (additive semantic command)
  it('reorder-answer-group: accepts authoritative group order response', () => {
    expect(() =>
      validateChatDbResult('chatdb:reorder-answer-group', {
        ok: true,
        value: { topicId: 't1', askId: 'ask-1', anchorMessageId: 'a-1', orderedMessageIds: ['a-2', 'a-1'] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('reorder-answer-group: rejects null success value', () => {
    expect(() => validateChatDbResult('chatdb:reorder-answer-group', { ok: true, value: null })).toThrow(
      ValidationError
    )
  })

  it('reorder-answer-group: rejects anchor missing from orderedMessageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:reorder-answer-group', {
        ok: true,
        value: { topicId: 't1', askId: 'ask-1', anchorMessageId: 'a-9', orderedMessageIds: ['a-1', 'a-2'] }
      })
    ).toThrow(ValidationError)
  })

  it('reorder-answer-group: rejects duplicate orderedMessageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:reorder-answer-group', {
        ok: true,
        value: { topicId: 't1', askId: 'ask-1', anchorMessageId: 'a-1', orderedMessageIds: ['a-1', 'a-1'] }
      })
    ).toThrow(ValidationError)
  })

  it('reorder-answer-group: rejects empty orderedMessageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:reorder-answer-group', {
        ok: true,
        value: { topicId: 't1', askId: 'ask-1', anchorMessageId: 'a-1', orderedMessageIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('reorder-answer-group: rejects unknown keys in result', () => {
    expect(() =>
      validateChatDbResult('chatdb:reorder-answer-group', {
        ok: true,
        value: {
          topicId: 't1',
          askId: 'ask-1',
          anchorMessageId: 'a-1',
          orderedMessageIds: ['a-1'],
          messageIds: ['a-1']
        }
      })
    ).toThrow(ValidationError)
  })

  // Phase 5.1A: file reference queries
  it('list-file-refs-by-file: empty array', () => {
    expect(() => validateChatDbResult('chatdb:list-file-refs-by-file', { ok: true, value: [] })).not.toThrow()
  })

  it('list-file-refs-by-file: array with refs', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-file-refs-by-file', {
        ok: true,
        value: [
          { id: 'fr-1', blockId: 'b1', fileId: 'f1', fileName: 'test.pdf', filePath: null, fileType: null, count: 1 }
        ]
      })
    ).not.toThrow()
  })

  it('count-file-refs-by-file: number value', () => {
    expect(() => validateChatDbResult('chatdb:count-file-refs-by-file', { ok: true, value: 5 })).not.toThrow()
  })

  it('count-file-refs-by-file: zero', () => {
    expect(() => validateChatDbResult('chatdb:count-file-refs-by-file', { ok: true, value: 0 })).not.toThrow()
  })

  it('list-blocks-by-file: empty array', () => {
    expect(() => validateChatDbResult('chatdb:list-blocks-by-file', { ok: true, value: [] })).not.toThrow()
  })

  it('list-blocks-by-file: array with blocks', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-blocks-by-file', {
        ok: true,
        value: [{ id: 'b1', messageId: 'm1', type: 'file' }]
      })
    ).not.toThrow()
  })

  // Phase 5.1B: topic lifecycle result validation
  it('update-topic-metadata: returns topic wire', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-topic-metadata', {
        ok: true,
        value: { id: 't1', name: 'New Name' }
      })
    ).not.toThrow()
  })

  it('soft-delete-topic: void result', () => {
    expect(() =>
      validateChatDbResult('chatdb:soft-delete-topic', {
        ok: true,
        value: null,
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  // LOCK-532: restore returns the atomically restored TopicWire or null.
  it('restore-topic: null result (no deleted row restored)', () => {
    expect(() =>
      validateChatDbResult('chatdb:restore-topic', {
        ok: true,
        value: null,
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('restore-topic: returns restored topic wire', () => {
    expect(() =>
      validateChatDbResult('chatdb:restore-topic', {
        ok: true,
        value: {
          id: 't1',
          assistantId: 'a1',
          name: 'Restored',
          pinned: false,
          prompt: 'p',
          isAutoNamingEligible: true,
          deletedAt: null
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('restore-topic: rejects non-object non-null value', () => {
    expect(() => validateChatDbResult('chatdb:restore-topic', { ok: true, value: 't1' })).toThrow(ValidationError)
    expect(() => validateChatDbResult('chatdb:restore-topic', { ok: true, value: ['t1'] })).toThrow(ValidationError)
  })

  it('restore-topic: rejects wire with missing id or bad field types', () => {
    expect(() => validateChatDbResult('chatdb:restore-topic', { ok: true, value: { name: 'x' } })).toThrow(
      ValidationError
    )
    expect(() =>
      validateChatDbResult('chatdb:restore-topic', { ok: true, value: { id: 't1', pinned: 'yes' } })
    ).toThrow(ValidationError)
  })

  // Phase 5.2B: atomic assistant empty-trash (LOCK-531)
  it('empty-trash-topics: returns aggregate file cleanup result', () => {
    expect(() =>
      validateChatDbResult('chatdb:empty-trash-topics', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: 0 }, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  it('empty-trash-topics: rejects malformed cleanup result', () => {
    expect(() =>
      validateChatDbResult('chatdb:empty-trash-topics', {
        ok: true,
        value: { affectedFileIds: 'f1', remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('list-trash-topics: returns paginated items', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: { items: [{ id: 't1' }], hasMore: false }
      })
    ).not.toThrow()
  })

  it('list-trash-topics: returns items with cursor', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: { items: [{ id: 't1' }], nextCursor: 'abc', hasMore: true }
      })
    ).not.toThrow()
  })

  it('hard-delete-topic: returns file cleanup result', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1', 'f2'], remainingReferenceCounts: { f1: 0, f2: 1 }, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  it('hard-delete-topic: returns empty cleanup', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  it('purge-expired-topics: returns file cleanup result', () => {
    expect(() =>
      validateChatDbResult('chatdb:purge-expired-topics', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  // Phase 5.3: ownership transfer + assistant reset
  it('transfer-topic-ownership: void result', () => {
    expect(() => validateChatDbResult('chatdb:transfer-topic-ownership', { ok: true, value: null })).not.toThrow()
  })

  it('reset-assistant-topics: valid result with cleanup and replacementTopic', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-assistant-topics', {
        ok: true,
        value: {
          cleanup: { affectedFileIds: [], remainingReferenceCounts: {} },
          replacementTopic: { id: 't1', name: 'New' },
          deletedTopicIds: []
        }
      })
    ).not.toThrow()
  })

  it('reset-assistant-topics: rejects null cleanup', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-assistant-topics', {
        ok: true,
        value: { cleanup: null, replacementTopic: { id: 't1', name: 'New' } }
      })
    ).toThrow(ValidationError)
  })

  it('reset-assistant-topics: rejects null replacementTopic', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-assistant-topics', {
        ok: true,
        value: {
          cleanup: { affectedFileIds: [], remainingReferenceCounts: {} },
          replacementTopic: null,
          deletedTopicIds: []
        }
      })
    ).toThrow(ValidationError)
  })

  it('reset-assistant-topics: valid result with deletedTopicIds excluding replacementTopic.id', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-assistant-topics', {
        ok: true,
        value: {
          cleanup: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: 0 } },
          replacementTopic: { id: 't-new', name: 'New' },
          deletedTopicIds: ['t-old-1', 't-old-2']
        }
      })
    ).not.toThrow()
  })

  it('reset-assistant-topics: rejects malformed envelope where deletedTopicIds contains replacementTopic.id', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-assistant-topics', {
        ok: true,
        value: {
          cleanup: { affectedFileIds: [], remainingReferenceCounts: {} },
          replacementTopic: { id: 't-new', name: 'New' },
          deletedTopicIds: ['t-old-1', 't-new']
        }
      })
    ).toThrow(ValidationError)
  })

  // Phase 5.1B: compound mutation result validation
  it('clone-messages-to-topic: void result', () => {
    expect(() =>
      validateChatDbResult('chatdb:clone-messages-to-topic', {
        ok: true,
        value: null,
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('reset-messages-for-resend: returns file cleanup result plus the strictly-closed attempt mapping', () => {
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', {
        ok: true,
        value: {
          affectedFileIds: ['f1'],
          remainingReferenceCounts: { f1: 0 },
          attempts: [{ messageId: 'm-1', attemptId: 'attempt-1', attemptRevision: 1, attemptEpoch: 'epoch-1' }]
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
    // Unknown value keys (e.g. deletedTopicIds) fail closed under the new response shape.
    expect(() =>
      validateChatDbResult('chatdb:reset-messages-for-resend', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: 0 }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('delete-messages-with-segments: returns file cleanup result', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-segments', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })

  it('paste-messages-to-topic: returns file cleanup result', () => {
    expect(() =>
      validateChatDbResult('chatdb:paste-messages-to-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t1'] },
          navigation: { scope: 'topics', topicIds: ['t1'] },
          structure: { scope: 'topics', topicIds: ['t1'] }
        }
      })
    ).not.toThrow()
  })
})

// ===========================================================================
// Result validation: valid failure envelopes
// ===========================================================================

describe('validateChatDbResult — valid failure envelopes', () => {
  const validFailure = {
    ok: false,
    error: { code: 'NOT_FOUND', message: 'Topic not found', retryable: false }
  }

  it('accepts valid failure for any command', () => {
    const channels = Object.keys(chatDbContracts) as Array<keyof typeof chatDbContracts>
    for (const channel of channels) {
      expect(() => validateChatDbResult(channel, { ...validFailure })).not.toThrow()
    }
  })

  it('accepts failure with details', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: false,
        error: {
          code: 'STORAGE_ERROR',
          message: 'Disk full',
          retryable: true,
          details: { path: '/data/db.sqlite' }
        }
      })
    ).not.toThrow()
  })
})

// ===========================================================================
// Result validation: negative cases (command-specific)
// ===========================================================================

describe('validateChatDbResult — invalid envelopes', () => {
  it('rejects void result with non-null value for ensure-topic', () => {
    expect(() => validateChatDbResult('chatdb:ensure-topic', { ok: true, value: 'unexpected' })).toThrow(
      ValidationError
    )
  })

  it('rejects a malformed creation acknowledgment for append-message', () => {
    expect(() => validateChatDbResult('chatdb:append-message', { ok: true, value: 42 })).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:append-message', {
        ok: true,
        value: { topicId: 't-1', branchId: null, messageId: 'm-1', createdMessageIds: [], mutableMessageIds: ['m-1'] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects void result with non-null value for delete-message', () => {
    expect(() => validateChatDbResult('chatdb:delete-message', { ok: true, value: {} })).toThrow(ValidationError)
  })

  it('rejects topic-exists with non-boolean value', () => {
    expect(() => validateChatDbResult('chatdb:topic-exists', { ok: true, value: 'yes' })).toThrow(ValidationError)
    expect(() => validateChatDbResult('chatdb:topic-exists', { ok: true, value: 1 })).toThrow(ValidationError)
    expect(() => validateChatDbResult('chatdb:topic-exists', { ok: true, value: null })).toThrow(ValidationError)
  })

  it('rejects fetch-messages with non-array messages', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: { messages: 'bad', blocks: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects fetch-messages with non-array blocks', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: { messages: [], blocks: 'bad' }
      })
    ).toThrow(ValidationError)
  })

  it('rejects fetch-messages with non-object element in messages', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: { messages: ['bad'], blocks: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects fetch-messages with unknown key in value', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: { messages: [], blocks: [], extra: true }
      })
    ).toThrow(ValidationError)
  })

  it('rejects fetch-messages with null value instead of object', () => {
    expect(() => validateChatDbResult('chatdb:fetch-messages', { ok: true, value: null })).toThrow(ValidationError)
  })

  it('rejects get-raw-topic with non-null non-object value', () => {
    expect(() => validateChatDbResult('chatdb:get-raw-topic', { ok: true, value: 'bad' })).toThrow(ValidationError)
  })

  it('rejects get-raw-topic with object missing id', () => {
    expect(() =>
      validateChatDbResult('chatdb:get-raw-topic', {
        ok: true,
        value: { messages: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects get-raw-topic with object missing messages', () => {
    expect(() =>
      validateChatDbResult('chatdb:get-raw-topic', {
        ok: true,
        value: { id: 't1' }
      })
    ).toThrow(ValidationError)
  })

  it('rejects get-raw-topic with unknown key in value', () => {
    expect(() =>
      validateChatDbResult('chatdb:get-raw-topic', {
        ok: true,
        value: { id: 't1', messages: [], extra: true }
      })
    ).toThrow(ValidationError)
  })

  it('rejects result with non-object ok=false error', () => {
    expect(() => validateChatDbResult('chatdb:fetch-messages', { ok: false, error: 'bad' })).toThrow(ValidationError)
  })

  it('rejects result with ok not boolean', () => {
    expect(() => validateChatDbResult('chatdb:fetch-messages', { ok: 1, value: null })).toThrow(ValidationError)
  })

  it('rejects success result with unknown envelope key', () => {
    expect(() => validateChatDbResult('chatdb:ensure-topic', { ok: true, value: null, extra: true })).toThrow(
      ValidationError
    )
  })

  it('rejects failure result with unknown envelope key', () => {
    expect(() =>
      validateChatDbResult('chatdb:ensure-topic', {
        ok: false,
        error: { code: 'ERR', message: 'm', retryable: false },
        extra: true
      })
    ).toThrow(ValidationError)
  })

  it('rejects failure with empty error code', () => {
    expect(() =>
      validateChatDbResult('chatdb:ensure-topic', {
        ok: false,
        error: { code: '', message: 'm', retryable: false }
      })
    ).toThrow(ValidationError)
  })

  it('rejects failure with empty error message', () => {
    expect(() =>
      validateChatDbResult('chatdb:ensure-topic', {
        ok: false,
        error: { code: 'ERR', message: '', retryable: false }
      })
    ).toThrow(ValidationError)
  })

  it('rejects failure with non-boolean retryable', () => {
    expect(() =>
      validateChatDbResult('chatdb:ensure-topic', {
        ok: false,
        error: { code: 'ERR', message: 'm', retryable: 'yes' }
      })
    ).toThrow(ValidationError)
  })

  it('rejects failure with unknown error key', () => {
    expect(() =>
      validateChatDbResult('chatdb:ensure-topic', {
        ok: false,
        error: { code: 'ERR', message: 'm', retryable: false, extra: true }
      })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// LOCK-LB-5: fetchMessages result uses the block profile for `blocks` while
// message objects and every other contract retain the generic 1 MiB caps.
// ===========================================================================

describe('fetch-messages block profile (LOCK-LB-5)', () => {
  it('accepts a blocks array carrying a >1 MiB string', () => {
    const big = 'x'.repeat(3 * 1024 * 1024) // 3 MiB UTF-8 — above generic 1 MiB
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: {
          messages: [{ id: 'm1', role: 'user', blocks: ['b1'] }],
          blocks: [{ id: 'b1', messageId: 'm1', type: 'main_text', content: big, status: 'success' }]
        }
      })
    ).not.toThrow()
  })

  it('accepts a blocks array at exactly the 16 MiB per-row budget', () => {
    const half = 'x'.repeat(8 * 1024 * 1024 - 1)
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: {
          messages: [],
          blocks: [{ a: half, b: half }]
        }
      })
    ).not.toThrow()
  })

  it('rejects a blocks string above the 8 MiB profile cap', () => {
    const tooBig = 'x'.repeat(8 * 1024 * 1024 + 1)
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: {
          messages: [],
          blocks: [{ id: 'b1', content: tooBig }]
        }
      })
    ).toThrow(/UTF-8 bytes exceeds maximum/)
  })

  it('rejects a blocks row above the 16 MiB cumulative cap', () => {
    const eight = 'x'.repeat(8 * 1024 * 1024)
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: {
          messages: [],
          blocks: [{ a: eight, b: eight }]
        }
      })
    ).toThrow(/Row cumulative UTF-8 size/)
  })

  it('rejects a blocks result above the 64 MiB aggregate cap', () => {
    // 11 × ~6 MiB ≈ 66 MiB across the whole blocks result.
    const blocks = Array.from({ length: 11 }, (_, i) => ({ id: `b${i}`, content: 'x'.repeat(6 * 1024 * 1024) }))
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: { messages: [], blocks }
      })
    ).toThrow(/Aggregate UTF-8 size/)
  })

  it('keeps message objects on the generic 1 MiB caps (LOCK-LB-5)', () => {
    const big = 'x'.repeat(1024 * 1024 + 1)
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: {
          messages: [{ id: 'm1', content: big }],
          blocks: []
        }
      })
    ).toThrow(/String length .* exceeds maximum/)
  })

  it('keeps message objects JSON-safe under the generic caps even when blocks are large', () => {
    const big = 'x'.repeat(2 * 1024 * 1024)
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: {
          messages: [{ id: 'm1', content: new Date() }],
          blocks: [{ id: 'b1', content: big }]
        }
      })
    ).toThrow(ValidationError)
  })

  it('keeps blocks JSON-safe under the profile rejection set', () => {
    const big = 'x'.repeat(2 * 1024 * 1024)
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: {
          messages: [],
          blocks: [{ id: 'b1', content: big, bad: undefined }]
        }
      })
    ).toThrow(ValidationError)
  })

  it('keeps failure envelopes structurally validated for fetch-messages', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: false,
        error: { code: 'ERR', message: 'm', retryable: false }
      })
    ).not.toThrow()
  })

  it('does not widen ANY other contract — large blocks still reject at 1 MiB (LOCK-LB-5)', () => {
    const big = 'x'.repeat(1024 * 1024 + 1)
    // append-message request with a large block
    expect(() =>
      validateChatDbRequest('chatdb:append-message', {
        topicId: 't1',
        message: { id: 'm1', role: 'user' },
        blocks: [{ id: 'b1', messageId: 'm1', content: big }]
      })
    ).toThrow(ValidationError)
    // bulk-add-blocks request with a large block
    expect(() =>
      validateChatDbRequest('chatdb:bulk-add-blocks', {
        blocks: [{ id: 'b1', messageId: 'm1', content: big }]
      })
    ).toThrow(ValidationError)
    // get-raw-topic result with a large embedded message string
    expect(() =>
      validateChatDbResult('chatdb:get-raw-topic', {
        ok: true,
        value: { id: 't1', messages: [{ id: 'm1', content: big }] }
      })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// LOCK-LB-8: fetchMessages success value must be a PLAIN object (Object.prototype
// or null prototype) with exact keys only; >100k arrays reject via LOCK-LB-7.
// ===========================================================================

describe('fetch-messages success-value plain-object and cardinality (LOCK-LB-8/7)', () => {
  it('rejects a class instance as the success value', () => {
    class FetchValue {
      messages: unknown[] = []
      blocks: unknown[] = []
    }
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: new FetchValue() as never
      })
    ).toThrow(/plain object/)
  })

  it('accepts a null-prototype success value', () => {
    const value = Object.create(null) as Record<string, unknown>
    value.messages = []
    value.blocks = []
    expect(() => validateChatDbResult('chatdb:fetch-messages', { ok: true, value })).not.toThrow()
  })

  it('rejects a >100k messages array (generic cardinality)', () => {
    const shared = { id: 'm1' }
    const oversizedMessages = new Array(MAX_ARRAY_LENGTH + 1).fill(shared)
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: { messages: oversizedMessages, blocks: [] }
      })
    ).toThrow(/Array length .* exceeds maximum/)
  })

  it('rejects a >100k blocks array (block-profile cardinality)', () => {
    const shared = { id: 'b1' }
    const oversizedBlocks = new Array(MAX_ARRAY_LENGTH + 1).fill(shared)
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages', {
        ok: true,
        value: { messages: [], blocks: oversizedBlocks }
      })
    ).toThrow(/Array length .* exceeds maximum/)
  })
})

// ===========================================================================
// S6.2b R-05: fetch-answer-group contract
// ===========================================================================

describe('fetch-answer-group contract (S6.2b R-05)', () => {
  it('fetch-answer-group: accepts minimal valid request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-answer-group', { topicId: 't1', anchorMessageId: 'a1' })
    ).not.toThrow()
  })

  it('fetch-answer-group: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-answer-group', { anchorMessageId: 'a1' } as any)).toThrow(
      ValidationError
    )
  })

  it('fetch-answer-group: rejects missing anchorMessageId', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-answer-group', { topicId: 't1' } as any)).toThrow(ValidationError)
  })

  it('fetch-answer-group: rejects empty-string ids', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-answer-group', { topicId: '', anchorMessageId: 'a1' })).toThrow(
      ValidationError
    )
    expect(() => validateChatDbRequest('chatdb:fetch-answer-group', { topicId: 't1', anchorMessageId: '' })).toThrow(
      ValidationError
    )
  })

  it('fetch-answer-group: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-answer-group', {
        topicId: 't1',
        anchorMessageId: 'a1',
        extra: 'nope'
      } as any)
    ).toThrow(ValidationError)
  })

  it('fetch-answer-group: accepts valid result with completeness answer-group', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-answer-group', {
        ok: true,
        value: {
          completeness: 'answer-group',
          topicId: 't1',
          anchorMessageId: 'a2',
          askId: 'ask-1',
          messageIds: ['a1', 'a2', 'a3']
        }
      })
    ).not.toThrow()
  })

  it('fetch-answer-group: rejects result missing completeness', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-answer-group', {
        ok: true,
        value: { topicId: 't1', anchorMessageId: 'a2', askId: 'ask-1', messageIds: ['a2'] } as any
      })
    ).toThrow(ValidationError)
  })

  it('fetch-answer-group: rejects wrong completeness', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-answer-group', {
        ok: true,
        value: {
          completeness: 'window' as any,
          topicId: 't1',
          anchorMessageId: 'a2',
          askId: 'ask-1',
          messageIds: ['a2']
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-answer-group: rejects messageIds not including anchor', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-answer-group', {
        ok: true,
        value: {
          completeness: 'answer-group',
          topicId: 't1',
          anchorMessageId: 'a2',
          askId: 'ask-1',
          messageIds: ['a1', 'a3']
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-answer-group: rejects duplicate messageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-answer-group', {
        ok: true,
        value: {
          completeness: 'answer-group',
          topicId: 't1',
          anchorMessageId: 'a2',
          askId: 'ask-1',
          messageIds: ['a2', 'a2']
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-answer-group: rejects empty messageIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-answer-group', {
        ok: true,
        value: {
          completeness: 'answer-group',
          topicId: 't1',
          anchorMessageId: 'a2',
          askId: 'ask-1',
          messageIds: []
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-answer-group: rejects unknown keys in result', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-answer-group', {
        ok: true,
        value: {
          completeness: 'answer-group',
          topicId: 't1',
          anchorMessageId: 'a2',
          askId: 'ask-1',
          messageIds: ['a2'],
          extra: 'nope'
        } as any
      })
    ).toThrow(ValidationError)
  })

  it('fetch-answer-group: rejects empty askId', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-answer-group', {
        ok: true,
        value: {
          completeness: 'answer-group',
          topicId: 't1',
          anchorMessageId: 'a2',
          askId: '',
          messageIds: ['a2']
        }
      })
    ).toThrow(ValidationError)
  })
})

describe('branch-messages-to-topic contract (S6.2c-1)', () => {
  it('branch-messages-to-topic: accepts minimal valid request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:branch-messages-to-topic', {
        sourceTopicId: 't-src',
        targetTopicId: 't-dst',
        anchorMessageId: 'm-anchor'
      })
    ).not.toThrow()
  })

  it('branch-messages-to-topic: accepts request with optional assistantId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:branch-messages-to-topic', {
        sourceTopicId: 't-src',
        targetTopicId: 't-dst',
        anchorMessageId: 'm-anchor',
        assistantId: 'a-1'
      })
    ).not.toThrow()
  })

  it('branch-messages-to-topic: rejects missing sourceTopicId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:branch-messages-to-topic', {
        targetTopicId: 't-dst',
        anchorMessageId: 'm-anchor'
      } as any)
    ).toThrow(ValidationError)
  })

  it('branch-messages-to-topic: rejects empty anchorMessageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:branch-messages-to-topic', {
        sourceTopicId: 't-src',
        targetTopicId: 't-dst',
        anchorMessageId: ''
      })
    ).toThrow(ValidationError)
  })

  it('branch-messages-to-topic: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:branch-messages-to-topic', {
        sourceTopicId: 't-src',
        targetTopicId: 't-dst',
        anchorMessageId: 'm-anchor',
        extra: 'nope'
      } as any)
    ).toThrow(ValidationError)
  })

  it('branch-messages-to-topic: rejects numeric index in request (no index field allowed)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:branch-messages-to-topic', {
        sourceTopicId: 't-src',
        targetTopicId: 't-dst',
        anchorMessageId: 'm-anchor',
        branchPointIndex: 2
      } as any)
    ).toThrow(ValidationError)
  })

  it('branch-messages-to-topic: accepts valid result with messages and blocks', () => {
    expect(() =>
      validateChatDbResult('chatdb:branch-messages-to-topic', {
        ok: true,
        value: { messages: [], blocks: [] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] },
          structure: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('branch-messages-to-topic: rejects result with unknown keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:branch-messages-to-topic', {
        ok: true,
        value: { messages: [], blocks: [], extra: 'nope' } as any
      })
    ).toThrow(ValidationError)
  })

  it('branch-messages-to-topic: rejects result with non-array messages', () => {
    expect(() =>
      validateChatDbResult('chatdb:branch-messages-to-topic', {
        ok: true,
        value: { messages: 'not-array' as any, blocks: [] }
      })
    ).toThrow(ValidationError)
  })
})

describe('create-branch contract (topic-internal branches)', () => {
  const branchWire = {
    id: 'b-1',
    topicId: 't-1',
    parentBranchId: null,
    anchorMessageId: 'm-anchor',
    name: 'B1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }

  it('create-branch: accepts minimal valid request (main-route parent)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:create-branch', {
        topicId: 't-1',
        anchorMessageId: 'm-anchor'
      })
    ).not.toThrow()
  })

  it('create-branch: accepts request with parent branch and name', () => {
    expect(() =>
      validateChatDbRequest('chatdb:create-branch', {
        topicId: 't-1',
        parentBranchId: 'b-parent',
        anchorMessageId: 'm-anchor',
        name: 'B1'
      })
    ).not.toThrow()
  })

  it('create-branch: rejects missing anchorMessageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:create-branch', {
        topicId: 't-1'
      } as any)
    ).toThrow(ValidationError)
  })

  it('create-branch: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:create-branch', {
        topicId: 't-1',
        anchorMessageId: 'm-anchor',
        branchPointIndex: 2
      } as any)
    ).toThrow(ValidationError)
  })

  it('create-branch: accepts valid result with branch node and effective messages/blocks', () => {
    expect(() =>
      validateChatDbResult('chatdb:create-branch', {
        ok: true,
        value: {
          branch: branchWire,
          messages: [],
          blocks: [],
          branches: [branchWire]
        },
        effects: {
          structure: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('create-branch: requires the complete branch catalog', () => {
    const base = {
      branch: branchWire,
      messages: [],
      blocks: []
    }
    // Missing catalog never validates (no silent clear downstream).
    expect(() => validateChatDbResult('chatdb:create-branch', { ok: true, value: base })).toThrow(ValidationError)
    // Cross-topic entries, duplicate ids, and unknown keys all fail closed.
    expect(() =>
      validateChatDbResult('chatdb:create-branch', {
        ok: true,
        value: { ...base, branches: [{ ...branchWire, topicId: 't-x' }] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:create-branch', {
        ok: true,
        value: { ...base, branches: [branchWire, branchWire] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:create-branch', {
        ok: true,
        value: { ...base, branches: [{ ...branchWire, extra: 1 }] }
      })
    ).toThrow(ValidationError)
  })

  it('create-branch: rejects result with unknown keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:create-branch', {
        ok: true,
        value: {
          branch: branchWire,
          messages: [],
          blocks: [],
          extra: 'nope'
        } as any
      })
    ).toThrow(ValidationError)
  })
})

describe('list-branches contract (topic-internal branches)', () => {
  const branchWire = {
    id: 'b-1',
    topicId: 't-1',
    parentBranchId: null,
    anchorMessageId: 'm-anchor',
    name: 'B1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }

  it('list-branches: accepts minimal valid request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:list-branches', {
        topicId: 't-1'
      })
    ).not.toThrow()
  })

  it('list-branches: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:list-branches', {} as any)).toThrow(ValidationError)
  })

  it('list-branches: rejects unknown keys', () => {
    expect(() => validateChatDbRequest('chatdb:list-branches', { topicId: 't-1', extra: 'nope' } as any)).toThrow(
      ValidationError
    )
  })

  it('list-branches: accepts valid result (empty = never branched)', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-branches', {
        ok: true,
        value: { topicId: 't-1', branches: [] }
      })
    ).not.toThrow()
  })

  it('list-branches: accepts valid result with branch nodes', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-branches', {
        ok: true,
        value: { topicId: 't-1', branches: [branchWire] }
      })
    ).not.toThrow()
  })

  it('list-branches: rejects result with unknown keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-branches', {
        ok: true,
        value: { topicId: 't-1', branches: [], extra: 'nope' }
      } as any)
    ).toThrow(ValidationError)
  })
})

describe('rename-branch contract (topic-internal branches)', () => {
  const branchWire = {
    id: 'b-1',
    topicId: 't-1',
    parentBranchId: null,
    anchorMessageId: 'm-anchor',
    name: 'Renamed',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }

  it('rename-branch: accepts minimal valid request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:rename-branch', {
        topicId: 't-1',
        branchId: 'b-1',
        name: 'Renamed'
      })
    ).not.toThrow()
  })

  it('rename-branch: rejects missing name', () => {
    expect(() => validateChatDbRequest('chatdb:rename-branch', { topicId: 't-1', branchId: 'b-1' } as any)).toThrow(
      ValidationError
    )
  })

  it('rename-branch: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:rename-branch', {
        topicId: 't-1',
        branchId: 'b-1',
        name: 'Renamed',
        extra: 'nope'
      } as any)
    ).toThrow(ValidationError)
  })

  it('rename-branch: accepts valid result', () => {
    expect(() =>
      validateChatDbResult('chatdb:rename-branch', {
        ok: true,
        value: { branch: branchWire },
        effects: {
          structure: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('rename-branch: rejects result with unknown keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:rename-branch', {
        ok: true,
        value: { branch: branchWire, extra: 'nope' }
      } as any)
    ).toThrow(ValidationError)
  })
})

describe('delete-branch contract (topic-internal branches)', () => {
  it('delete-branch: accepts minimal valid request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-branch', {
        topicId: 't-1',
        branchId: 'b-1'
      })
    ).not.toThrow()
  })

  it('delete-branch: rejects missing branchId', () => {
    expect(() => validateChatDbRequest('chatdb:delete-branch', { topicId: 't-1' } as any)).toThrow(ValidationError)
  })

  it('delete-branch: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:delete-branch', { topicId: 't-1', branchId: 'b-1', extra: 'nope' } as any)
    ).toThrow(ValidationError)
  })

  it('delete-branch: accepts valid subtree result', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-branch', {
        ok: true,
        value: {
          topicId: 't-1',
          branches: [],
          affectedFileIds: [],
          remainingReferenceCounts: {},
          deletedBranchIds: ['b-1'],
          deletedMessageIds: [],
          deletedBlockIds: [],
          historySnapshot: {
            kind: 'delete',
            rootBranchId: 'b-1',
            branches: [
              {
                id: 'b-1',
                parentBranchId: null,
                anchorMessageId: 'm-0',
                name: null,
                createdAt: null,
                updatedAt: null,
                overflow: {}
              }
            ],
            messages: [],
            blocks: [],
            fileReferences: [],
            segments: [],
            segmentsAfter: [],
            segmentOrder: [],
            boundaries: []
          }
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] },
          structure: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('delete-branch: requires topic echo plus the complete branch catalog', () => {
    const deletedBranchWire = {
      id: 'b-2',
      topicId: 't-1',
      parentBranchId: null,
      anchorMessageId: 'm-0',
      name: null,
      createdAt: null,
      updatedAt: null
    }
    const base = {
      affectedFileIds: [],
      remainingReferenceCounts: {},
      deletedBranchIds: ['b-1'],
      deletedMessageIds: [],
      deletedBlockIds: [],
      historySnapshot: {
        kind: 'delete',
        rootBranchId: 'b-1',
        branches: [
          {
            id: 'b-1',
            parentBranchId: null,
            anchorMessageId: 'm-0',
            name: null,
            createdAt: null,
            updatedAt: null,
            overflow: {}
          }
        ],
        messages: [],
        blocks: [],
        fileReferences: [],
        segments: [],
        segmentsAfter: [],
        segmentOrder: [],
        boundaries: []
      }
    }
    // Populated same-topic catalog validates.
    expect(() =>
      validateChatDbResult('chatdb:delete-branch', {
        ok: true,
        value: { ...base, topicId: 't-1', branches: [deletedBranchWire] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] },
          structure: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
    // Missing topic echo or catalog never validates (no silent clear downstream).
    const noTopic: Record<string, unknown> = { ...base, topicId: 't-1', branches: [] as unknown[] }
    delete noTopic.topicId
    expect(() => validateChatDbResult('chatdb:delete-branch', { ok: true, value: noTopic })).toThrow(ValidationError)
    const noCatalog: Record<string, unknown> = { ...base, topicId: 't-1', branches: [] as unknown[] }
    delete noCatalog.branches
    expect(() => validateChatDbResult('chatdb:delete-branch', { ok: true, value: noCatalog })).toThrow(ValidationError)
    // Cross-topic entries, duplicate ids, and unknown keys all fail closed.
    expect(() =>
      validateChatDbResult('chatdb:delete-branch', {
        ok: true,
        value: { ...base, topicId: 't-1', branches: [{ ...deletedBranchWire, topicId: 't-x' }] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:delete-branch', {
        ok: true,
        value: { ...base, topicId: 't-1', branches: [deletedBranchWire, deletedBranchWire] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:delete-branch', {
        ok: true,
        value: { ...base, topicId: 't-1', branches: [{ ...deletedBranchWire, extra: 1 }] }
      })
    ).toThrow(ValidationError)
  })

  it('delete-branch: rejects result with unknown keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:delete-branch', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          deletedBranchIds: ['b-1'],
          deletedMessageIds: [],
          deletedBlockIds: [],
          extra: 'nope'
        }
      } as any)
    ).toThrow(ValidationError)
  })
})

describe('insert-messages-after-anchor contract (S6.2c-2)', () => {
  it('insert-messages-after-anchor: accepts minimal valid batch request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:insert-messages-after-anchor', {
        topicId: 't-1',
        afterMessageId: 'm-anchor',
        entries: [{ message: { id: 'm-new' }, blocks: [] }]
      })
    ).not.toThrow()
  })

  it('insert-messages-after-anchor: accepts two-entry batch (user+assistant)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:insert-messages-after-anchor', {
        topicId: 't-1',
        afterMessageId: 'm-anchor',
        entries: [
          { message: { id: 'm-u1', topicId: 't-1' }, blocks: [{ id: 'b-u1', messageId: 'm-u1' }] },
          { message: { id: 'm-a1', topicId: 't-1' }, blocks: [{ id: 'b-a1', messageId: 'm-a1' }] }
        ]
      })
    ).not.toThrow()
  })

  it('insert-messages-after-anchor: rejects missing topicId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:insert-messages-after-anchor', {
        afterMessageId: 'm-anchor',
        entries: [{ message: { id: 'm-new' }, blocks: [] }]
      } as any)
    ).toThrow(ValidationError)
  })

  it('insert-messages-after-anchor: rejects empty afterMessageId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:insert-messages-after-anchor', {
        topicId: 't-1',
        afterMessageId: '',
        entries: [{ message: { id: 'm-new' }, blocks: [] }]
      })
    ).toThrow(ValidationError)
  })

  it('insert-messages-after-anchor: rejects empty entries', () => {
    expect(() =>
      validateChatDbRequest('chatdb:insert-messages-after-anchor', {
        topicId: 't-1',
        afterMessageId: 'm-anchor',
        entries: []
      })
    ).toThrow(ValidationError)
  })

  it('insert-messages-after-anchor: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:insert-messages-after-anchor', {
        topicId: 't-1',
        afterMessageId: 'm-anchor',
        entries: [{ message: { id: 'm-new' }, blocks: [] }],
        insertIndex: 2
      } as any)
    ).toThrow(ValidationError)
  })

  it('insert-messages-after-anchor: rejects numeric index field (no insertIndex allowed)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:insert-messages-after-anchor', {
        topicId: 't-1',
        afterMessageId: 'm-anchor',
        entries: [{ message: { id: 'm-new' }, blocks: [] }],
        extra: 'nope'
      } as any)
    ).toThrow(ValidationError)
  })

  it('insert-messages-after-anchor: accepts valid authoritative insert result', () => {
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't-1',
          branchId: 'b-1',
          afterMessageId: 'm-anchor',
          insertedMessages: [{ id: 'm-n1' }],
          insertedBlocks: [{ id: 'blk-n1', messageId: 'm-n1' }],
          insertedMessageIds: ['m-n1'],
          patchedMessageIds: [],
          beforeMessageId: 'm-anchor',
          nextMessageId: 'm-next',
          mutableMessageIds: ['m-n1']
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] },
          structure: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('insert-messages-after-anchor: accepts empty-insert result with null placement', () => {
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't-1',
          branchId: null,
          afterMessageId: 'm-anchor',
          insertedMessages: [],
          insertedBlocks: [],
          insertedMessageIds: [],
          patchedMessageIds: ['m-existing'],
          beforeMessageId: null,
          nextMessageId: null,
          mutableMessageIds: []
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-1'] },
          navigation: { scope: 'topics', topicIds: ['t-1'] },
          structure: { scope: 'topics', topicIds: ['t-1'] }
        }
      })
    ).not.toThrow()
  })

  it('insert-messages-after-anchor: rejects legacy cleanup-only result (canonical fields required)', () => {
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {} }
      })
    ).toThrow(ValidationError)
  })

  it('insert-messages-after-anchor: rejects result with malformed affectedFileIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: {
          affectedFileIds: 'not-array' as any,
          remainingReferenceCounts: {},
          topicId: 't-1',
          branchId: null,
          afterMessageId: 'm-anchor',
          insertedMessages: [],
          insertedBlocks: [],
          insertedMessageIds: [],
          patchedMessageIds: [],
          beforeMessageId: null,
          nextMessageId: null,
          mutableMessageIds: []
        }
      })
    ).toThrow(ValidationError)
  })

  it('insert-messages-after-anchor: rejects mutability outside inserted ids', () => {
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't-1',
          branchId: null,
          afterMessageId: 'm-anchor',
          insertedMessages: [{ id: 'm-n1' }],
          insertedBlocks: [],
          insertedMessageIds: ['m-n1'],
          patchedMessageIds: [],
          beforeMessageId: 'm-anchor',
          nextMessageId: null,
          mutableMessageIds: ['m-other']
        }
      })
    ).toThrow(ValidationError)
  })

  it('insert-messages-after-anchor: rejects patched/inserted overlap', () => {
    expect(() =>
      validateChatDbResult('chatdb:insert-messages-after-anchor', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          topicId: 't-1',
          branchId: null,
          afterMessageId: 'm-anchor',
          insertedMessages: [{ id: 'm-n1' }],
          insertedBlocks: [],
          insertedMessageIds: ['m-n1'],
          patchedMessageIds: ['m-n1'],
          beforeMessageId: 'm-anchor',
          nextMessageId: null,
          mutableMessageIds: ['m-n1']
        }
      })
    ).toThrow(ValidationError)
  })
})

describe('fetch-whole-topic-snapshot contract (one-shot exports/knowledge)', () => {
  it('fetch-whole-topic-snapshot: accepts minimal valid request', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: 't1' })).not.toThrow()
  })

  it('fetch-whole-topic-snapshot: rejects missing topicId', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', {} as any)).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects empty topicId', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: '' })).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects unknown keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: 't1', extra: 'nope' } as any)
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: accepts valid non-empty result with exact metadata', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [{ id: 'm1' }, { id: 'm2' }],
          blocks: [{ id: 'b1', messageId: 'm1' }],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: 'm1',
            lastMessageId: 'm2',
            returnedCount: 2,
            foldedMessageIds: ['m2']
          }
        }
      })
    ).not.toThrow()
  })

  it('fetch-whole-topic-snapshot: accepts valid empty result with null bounds', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [],
          blocks: [],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: null,
            lastMessageId: null,
            returnedCount: 0,
            foldedMessageIds: []
          }
        }
      })
    ).not.toThrow()
  })

  it('fetch-whole-topic-snapshot: the folded exclusion set is a typed required field', () => {
    const value = (snapshot: Record<string, unknown>) => ({
      ok: true,
      value: {
        messages: [{ id: 'm1' }, { id: 'm2' }],
        blocks: [],
        snapshot: {
          completeness: 'whole-topic',
          topicId: 't1',
          firstMessageId: 'm1',
          lastMessageId: 'm2',
          returnedCount: 2,
          ...snapshot
        }
      }
    })
    // Missing / malformed / duplicated exclusion lists fail closed instead of
    // letting a caller guess (a guess can leak a folded body).
    const missing: any = value({})
    delete missing.value.snapshot.foldedMessageIds
    expect(() => validateChatDbResult('chatdb:fetch-whole-topic-snapshot', missing)).toThrow(ValidationError)
    expect(() => validateChatDbResult('chatdb:fetch-whole-topic-snapshot', value({ foldedMessageIds: 'm2' }))).toThrow(
      ValidationError
    )
    expect(() => validateChatDbResult('chatdb:fetch-whole-topic-snapshot', value({ foldedMessageIds: [''] }))).toThrow(
      ValidationError
    )
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', value({ foldedMessageIds: ['m1', 'm1'] }))
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects wrong completeness', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [{ id: 'm1' }],
          blocks: [],
          snapshot: {
            completeness: 'window' as any,
            topicId: 't1',
            firstMessageId: 'm1',
            lastMessageId: 'm1',
            returnedCount: 1
          }
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects returnedCount mismatch', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [{ id: 'm1' }, { id: 'm2' }],
          blocks: [],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: 'm1',
            lastMessageId: 'm2',
            returnedCount: 1
          }
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects non-empty snapshot with null bounds', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [{ id: 'm1' }],
          blocks: [],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: null,
            lastMessageId: null,
            returnedCount: 1
          }
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects empty snapshot with non-null bounds', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [],
          blocks: [],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: 'm1',
            lastMessageId: 'm1',
            returnedCount: 0
          }
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects first/last mismatch', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [{ id: 'm1' }, { id: 'm2' }],
          blocks: [],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: 'mX',
            lastMessageId: 'm2',
            returnedCount: 2
          }
        }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [{ id: 'm1' }, { id: 'm2' }],
          blocks: [],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: 'm1',
            lastMessageId: 'mY',
            returnedCount: 2
          }
        }
      })
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects unknown keys in value and snapshot', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [],
          blocks: [],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: null,
            lastMessageId: null,
            returnedCount: 0
          },
          extra: 'nope'
        } as any
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [],
          blocks: [],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: null,
            lastMessageId: null,
            returnedCount: 0,
            generation: 1
          } as any
        }
      })
    ).toThrow(ValidationError)
  })

  // -------------------------------------------------------------------------
  // Explicit payload projection (one whole-route read, narrowed rows)
  // -------------------------------------------------------------------------

  it('fetch-whole-topic-snapshot: absent projection stays the default full request', () => {
    expect(() => validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: 't1' })).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: 't1', branchId: 'br1' })
    ).not.toThrow()
  })

  it('fetch-whole-topic-snapshot: accepts both declared projection values', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: 't1', projection: 'full' })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', {
        topicId: 't1',
        branchId: 'br1',
        projection: 'conversation-navigation'
      })
    ).not.toThrow()
  })

  it('fetch-whole-topic-snapshot: rejects an unknown projection value', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: 't1', projection: 'window' } as any)
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: 't1', projection: null } as any)
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:fetch-whole-topic-snapshot', { topicId: 't1', projection: 1 } as any)
    ).toThrow(ValidationError)
  })

  const navResponse = (value?: { messages?: unknown[]; blocks?: unknown[]; snapshot?: Record<string, unknown> }) => ({
    ok: true,
    value: {
      messages: value?.messages ?? [
        { id: 'm1', role: 'user', blocks: ['b1', 'b2'], folded: true },
        { id: 'm2', role: 'assistant' },
        { id: 'm3', role: 'user', blocks: [] }
      ],
      blocks: value?.blocks ?? [
        { id: 'b1', messageId: 'm1', type: 'main_text', content: 'hello' },
        { id: 'b2', messageId: 'm1', type: 'file', content: null, file: { type: 'image', ext: 'png' } }
      ],
      snapshot: {
        completeness: 'whole-topic',
        topicId: 't1',
        firstMessageId: 'm1',
        lastMessageId: 'm3',
        returnedCount: 3,
        foldedMessageIds: ['m1'],
        projection: 'conversation-navigation',
        ...value?.snapshot
      }
    }
  })

  it('fetch-whole-topic-snapshot: accepts a well-formed conversation-navigation result', () => {
    expect(() => validateChatDbResult('chatdb:fetch-whole-topic-snapshot', navResponse())).not.toThrow()
    // Skeleton-only roles plus null classification fields are valid narrow rows.
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [
            { id: 'm0', role: 'system' },
            { id: 'm1', role: 'user', blocks: ['b1', 'b2'] },
            { id: 'm2', role: 'assistant' }
          ],
          blocks: [
            { id: 'b1', messageId: 'm1', type: null, content: null },
            { id: 'b2', messageId: 'm1', type: 'file', content: null, file: { type: null, ext: null } }
          ],
          snapshot: { firstMessageId: 'm0', lastMessageId: 'm2', returnedCount: 3 }
        })
      )
    ).not.toThrow()
    // Empty narrow payload keeps the same whole-topic envelope.
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [],
          blocks: [],
          snapshot: {
            firstMessageId: null,
            lastMessageId: null,
            returnedCount: 0,
            foldedMessageIds: []
          }
        })
      )
    ).not.toThrow()
  })

  it('fetch-whole-topic-snapshot: an undeclared (full) result is unchanged', () => {
    // Same rows the pre-projection contract accepted: complete message rows and
    // arbitrary block overflow, no projection marker.
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', {
        ok: true,
        value: {
          messages: [{ id: 'm1', role: 'user', blocks: [], extra: { any: 1 } }],
          blocks: [{ id: 'b1', messageId: 'm1', type: 'file', overflow: { path: '/tmp/a.png' } }],
          snapshot: {
            completeness: 'whole-topic',
            topicId: 't1',
            firstMessageId: 'm1',
            lastMessageId: 'm1',
            returnedCount: 1,
            foldedMessageIds: []
          }
        }
      })
    ).not.toThrow()
  })

  it('fetch-whole-topic-snapshot: rejects a declared projection other than conversation-navigation', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', navResponse({ snapshot: { projection: 'full' } }))
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:fetch-whole-topic-snapshot', navResponse({ snapshot: { projection: 'window' } }))
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects a user row without its ordered block ids', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({ messages: [{ id: 'm1', role: 'user' }], blocks: [], snapshot: { returnedCount: 1 } })
      )
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: ['b1', 'b1'] }],
          blocks: [],
          snapshot: { returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({ messages: [{ id: 'm1', role: 'user', blocks: [1] }], blocks: [], snapshot: { returnedCount: 1 } })
      )
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: folded is an absent-or-true marker only', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: [], folded: false }],
          blocks: [],
          snapshot: { returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects unknown keys in narrow rows', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: ['b1'], preview: 'x' }],
          blocks: [{ id: 'b1', messageId: 'm1', type: 'main_text', content: 'x' }],
          snapshot: { returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: ['b1'] }],
          blocks: [{ id: 'b1', messageId: 'm1', type: 'main_text', content: 'x', overflow: {} }],
          snapshot: { returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: ['b1'] }],
          blocks: [
            { id: 'b1', messageId: 'm1', type: 'file', content: null, file: { type: 'image', ext: 'png', path: '/x' } }
          ],
          snapshot: { returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects skeleton rows carrying narrow payload keys', () => {
    // A skeleton user row with its blocks is the well-formed counterpart.
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [
            { id: 'm1', role: 'user', blocks: ['b1'] },
            { id: 'm3', role: 'user', blocks: [] }
          ],
          blocks: [{ id: 'b1', messageId: 'm1', type: 'main_text', content: 'x' }],
          snapshot: { firstMessageId: 'm1', lastMessageId: 'm3', returnedCount: 2 }
        })
      )
    ).not.toThrow()
    for (const row of [
      { id: 'm2', role: 'assistant', blocks: ['b1'] },
      { id: 'm2b', role: 'assistant', folded: true },
      { id: 'm2c', role: 'assistant', content: 'x' },
      { id: 'm2d', role: 'assistant', messageId: 'm2d' },
      { id: 'm2e', role: 'tool' }
    ]) {
      expect(() =>
        validateChatDbResult(
          'chatdb:fetch-whole-topic-snapshot',
          navResponse({
            messages: [row, { id: 'm3', role: 'user', blocks: [] }],
            blocks: [],
            snapshot: { firstMessageId: row.id, lastMessageId: 'm3', returnedCount: 2 }
          })
        )
      ).toThrow(ValidationError)
    }
  })

  it('fetch-whole-topic-snapshot: rejects file metadata on non-FILE blocks', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: ['b1'] }],
          blocks: [{ id: 'b1', messageId: 'm1', type: 'main_text', content: 'x', file: { type: 'image' } }],
          snapshot: { returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects narrow blocks that do not belong to a returned user message', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [
            { id: 'm1', role: 'user', blocks: [] },
            { id: 'm2', role: 'assistant' }
          ],
          blocks: [{ id: 'b9', messageId: 'm2', type: 'main_text', content: 'x' }],
          snapshot: { lastMessageId: 'm2', returnedCount: 2 }
        })
      )
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: [] }],
          blocks: [{ id: 'b9', messageId: 'absent', type: 'main_text', content: 'x' }],
          snapshot: { lastMessageId: 'm1', returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
  })

  it('fetch-whole-topic-snapshot: rejects narrow block membership/order that contradicts the user row', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: ['b1'] }],
          blocks: [
            { id: 'b1', messageId: 'm1', type: 'main_text', content: 'x' },
            { id: 'b2', messageId: 'm1', type: 'main_text', content: 'y' }
          ],
          snapshot: { returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult(
        'chatdb:fetch-whole-topic-snapshot',
        navResponse({
          messages: [{ id: 'm1', role: 'user', blocks: ['b1', 'b2'] }],
          blocks: [
            { id: 'b2', messageId: 'm1', type: 'main_text', content: 'y' },
            { id: 'b1', messageId: 'm1', type: 'main_text', content: 'x' }
          ],
          snapshot: { returnedCount: 1 }
        })
      )
    ).toThrow(ValidationError)
  })
})

describe('topic-data JSON exchange contracts (whole-logical-topic export/import)', () => {
  const emptyPayload = {
    format: 'cherry-chat-topic-data',
    version: 1,
    exportedAt: '2026-10-13T00:00:00.000Z',
    topic: { name: 'T' },
    messages: [],
    blocks: [],
    branches: [],
    segments: [],
    fileReferences: []
  }

  it('export-topic-data: accepts minimal valid request', () => {
    expect(() => validateChatDbRequest('chatdb:export-topic-data', { topicId: 't1' })).not.toThrow()
  })

  it('export-topic-data: rejects missing/empty topicId and unknown keys', () => {
    expect(() => validateChatDbRequest('chatdb:export-topic-data', {} as any)).toThrow(ValidationError)
    expect(() => validateChatDbRequest('chatdb:export-topic-data', { topicId: '' })).toThrow(ValidationError)
    expect(() => validateChatDbRequest('chatdb:export-topic-data', { topicId: 't1', extra: 1 } as any)).toThrow(
      ValidationError
    )
  })

  it('export-topic-data: accepts a valid payload result', () => {
    expect(() =>
      validateChatDbResult('chatdb:export-topic-data', { ok: true, value: { payload: emptyPayload } })
    ).not.toThrow()
  })

  it('export-topic-data: rejects wrong format/version and unknown keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:export-topic-data', {
        ok: true,
        value: { payload: { ...emptyPayload, format: 'other' } }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:export-topic-data', {
        ok: true,
        value: { payload: { ...emptyPayload, version: 2 } }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:export-topic-data', {
        ok: true,
        value: { payload: { ...emptyPayload, extra: 1 } }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:export-topic-data', { ok: true, value: { payload: emptyPayload, extra: 1 } })
    ).toThrow(ValidationError)
  })

  it('import-topic-data: accepts minimal valid request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:import-topic-data', { payload: emptyPayload, assistantId: 'a1' })
    ).not.toThrow()
  })

  it('import-topic-data: rejects missing assistantId and unknown keys', () => {
    expect(() => validateChatDbRequest('chatdb:import-topic-data', { payload: emptyPayload } as any)).toThrow(
      ValidationError
    )
    expect(() => validateChatDbRequest('chatdb:import-topic-data', { payload: emptyPayload, assistantId: '' })).toThrow(
      ValidationError
    )
    expect(() =>
      validateChatDbRequest('chatdb:import-topic-data', { payload: emptyPayload, assistantId: 'a1', extra: 1 } as any)
    ).toThrow(ValidationError)
  })

  it('import-topic-data: accepts a valid counts result', () => {
    expect(() =>
      validateChatDbResult('chatdb:import-topic-data', {
        ok: true,
        value: {
          topic: { id: 't-new' },
          messageCount: 2,
          blockCount: 2,
          branchCount: 1,
          segmentCount: 0,
          fileReferenceCount: 0
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-new'] },
          navigation: { scope: 'topics', topicIds: ['t-new'] },
          structure: { scope: 'topics', topicIds: ['t-new'] }
        }
      })
    ).not.toThrow()
  })

  it('import-topic-data: rejects negative counts and unknown keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:import-topic-data', {
        ok: true,
        value: {
          topic: { id: 't-new' },
          messageCount: -1,
          blockCount: 0,
          branchCount: 0,
          segmentCount: 0,
          fileReferenceCount: 0
        }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:import-topic-data', {
        ok: true,
        value: {
          topic: { id: 't-new' },
          messageCount: 0,
          blockCount: 0,
          branchCount: 0,
          segmentCount: 0,
          fileReferenceCount: 0,
          extra: 1
        } as any
      })
    ).toThrow(ValidationError)
  })

  it('topic-data: large block content uses the block profile (not the generic 1 MiB cap)', () => {
    const largeContent = 'x'.repeat(1_048_576 + 16)
    const payload = {
      ...emptyPayload,
      blocks: [{ id: 'b1', messageId: 'm1', content: largeContent, sortOrder: 0 }]
    }
    expect(() => validateChatDbResult('chatdb:export-topic-data', { ok: true, value: { payload } })).not.toThrow()
    expect(() => validateChatDbRequest('chatdb:import-topic-data', { payload, assistantId: 'a1' })).not.toThrow()
  })
})

describe('fetch-clipboard-groups contract (group-scoped copy/cut)', () => {
  it('fetch-clipboard-groups: accepts minimal valid request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-clipboard-groups', { topicId: 't1', groupIds: ['u1'] })
    ).not.toThrow()
  })

  it('fetch-clipboard-groups: rejects empty/missing/duplicate groupIds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-clipboard-groups', { topicId: 't1', groupIds: [] } as any)
    ).toThrow(ValidationError)
    expect(() => validateChatDbRequest('chatdb:fetch-clipboard-groups', { topicId: 't1' } as any)).toThrow(
      ValidationError
    )
    expect(() =>
      validateChatDbRequest('chatdb:fetch-clipboard-groups', { topicId: 't1', groupIds: ['u1', 'u1'] } as any)
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:fetch-clipboard-groups', { topicId: '', groupIds: ['u1'] } as any)
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:fetch-clipboard-groups', { topicId: 't1', groupIds: ['u1'], extra: 1 } as any)
    ).toThrow(ValidationError)
  })

  it('fetch-clipboard-groups: accepts valid non-empty and empty results', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-groups', {
        ok: true,
        value: {
          messages: [{ id: 'u1' }, { id: 'a1' }],
          blocks: [{ id: 'b1', messageId: 'u1' }],
          groups: [{ groupId: 'u1', messageIds: ['u1', 'a1'], positionIndex: 0 }],
          clipboard: {
            completeness: 'clipboard-groups',
            topicId: 't1',
            requestedCount: 1,
            returnedCount: 1,
            returnedMessageCount: 2,
            firstMessageId: 'u1',
            lastMessageId: 'a1'
          }
        }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-groups', {
        ok: true,
        value: {
          messages: [],
          blocks: [],
          groups: [],
          clipboard: {
            completeness: 'clipboard-groups',
            topicId: 't1',
            requestedCount: 2,
            returnedCount: 0,
            returnedMessageCount: 0,
            firstMessageId: null,
            lastMessageId: null
          }
        }
      })
    ).not.toThrow()
  })

  it('fetch-clipboard-groups: rejects count/bound mismatches and unknown keys', () => {
    const base = {
      messages: [{ id: 'u1' }],
      blocks: [],
      groups: [{ groupId: 'u1', messageIds: ['u1'], positionIndex: 0 }],
      clipboard: {
        completeness: 'clipboard-groups',
        topicId: 't1',
        requestedCount: 1,
        returnedCount: 1,
        returnedMessageCount: 1,
        firstMessageId: 'u1',
        lastMessageId: 'u1'
      }
    }
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-groups', {
        ok: true,
        value: { ...base, clipboard: { ...base.clipboard, returnedCount: 0 } } as any
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-groups', {
        ok: true,
        value: { ...base, clipboard: { ...base.clipboard, completeness: 'whole-topic' } } as any
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-groups', {
        ok: true,
        value: { ...base, extra: 1 } as any
      })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// Coverage consistency: every command must have both request and result validation
// ===========================================================================

describe('coverage consistency', () => {
  const allChannels = [
    // Original 13 commands
    'chatdb:fetch-messages',
    'chatdb:get-raw-topic',
    'chatdb:topic-exists',
    'chatdb:ensure-topic',
    'chatdb:append-message',
    'chatdb:update-message',
    'chatdb:update-message-and-blocks',
    // PERF-100: one atomic multi-model answer-tab selection
    'chatdb:select-answer-message',
    // BRANCH-12: one atomic multi-model useful selection
    'chatdb:select-useful-answer',
    // One atomic whole-turn fold/unfold (stable group ids, Main-resolved turns)
    'chatdb:set-turn-folds',
    'chatdb:delete-message',
    'chatdb:delete-messages',
    'chatdb:update-blocks',
    'chatdb:update-single-block',
    'chatdb:bulk-add-blocks',
    'chatdb:delete-blocks',
    // Phase 5.1A: segment + reorder + file-reference commands
    'chatdb:list-segments',
    'chatdb:upsert-segment',
    'chatdb:update-segment-metadata',
    'chatdb:delete-segment',
    'chatdb:replace-segment-membership',
    'chatdb:reorder-messages',
    'chatdb:reorder-answer-group',
    'chatdb:list-file-refs-by-file',
    'chatdb:count-file-refs-by-file',
    'chatdb:list-blocks-by-file',
    // Phase 5.1B: topic lifecycle
    'chatdb:update-topic-metadata',
    'chatdb:soft-delete-topic',
    'chatdb:restore-topic',
    'chatdb:list-trash-topics',
    'chatdb:hard-delete-topic',
    'chatdb:purge-expired-topics',
    // Phase 5.2B: atomic assistant empty-trash
    'chatdb:empty-trash-topics',
    // Phase 5.3: ownership transfer + assistant reset
    'chatdb:transfer-topic-ownership',
    'chatdb:reset-assistant-topics',
    // Phase 5.1B: compound mutations
    'chatdb:clone-messages-to-topic',
    'chatdb:reset-messages-for-resend',
    'chatdb:resend-user-messages',
    'chatdb:regenerate-assistant-message',
    'chatdb:delete-messages-with-segments',
    'chatdb:delete-messages-with-dependents',
    'chatdb:paste-messages-to-topic',
    // Phase 5.1B-2: search
    'chatdb:search-messages',
    // S6.1: windowed reads
    'chatdb:fetch-messages-window',
    // S6.2b R-05: authoritative answer-group READ
    'chatdb:fetch-answer-group',
    // S6.2c-1: branch by stable anchor
    'chatdb:branch-messages-to-topic',
    // Topic-internal branches (local-only, no prefix cloning)
    'chatdb:create-branch',
    'chatdb:list-branches',
    'chatdb:rename-branch',
    'chatdb:delete-branch',
    'chatdb:move-selected-turns-to-new-branch',
    // S6.2c-2: insert after stable anchor
    'chatdb:insert-messages-after-anchor',
    // Stable insert-message-groups (paste/redo/delete-undo authority)
    'chatdb:insert-message-groups',
    // S6.3 R-06: authoritative context closure READ
    'chatdb:fetch-context-closure',
    // Authority context-closure resolver (additive)
    'chatdb:resolve-context-closure',
    // One-shot whole-topic snapshot READ
    'chatdb:fetch-whole-topic-snapshot',
    // Group-scoped clipboard READ (copy/cut; selected groups only)
    'chatdb:fetch-clipboard-groups',
    // Tree-preserving clipboard (opt-in include child branches)
    'chatdb:fetch-clipboard-tree',
    'chatdb:paste-clipboard-tree',
    'chatdb:replay-clipboard-tree',
    'chatdb:delete-clipboard-tree',
    // Bounded naming/activity authority reads (naming + rate-limit; never whole-topic)
    'chatdb:fetch-topic-naming-context',
    'chatdb:fetch-topic-activity',
    // Batched authoritative latest-message-instant READ (topic ordering)
    'chatdb:fetch-topic-message-times',
    // Standalone topic JSON data exchange (whole-logical-topic export/import)
    'chatdb:export-topic-data',
    'chatdb:import-topic-data',
    // Cross-topic history references (local-only live shared prefix)
    // Cross-topic history references (local-only live shared prefix)
    'chatdb:create-referenced-topic',
    // Operation-scoped branch undo/redo replay (branch create/move/delete/rename)
    'chatdb:replay-branch-operation'
  ] as const

  it('every contract has validateResult (cannot silently omit result validation)', () => {
    for (const channel of allChannels) {
      const contract = getContract(channel)
      expect(typeof contract.validateResult).toBe('function')
    }
  })

  it('every contract has validate (cannot silently omit request validation)', () => {
    for (const channel of allChannels) {
      const contract = getContract(channel)
      expect(typeof contract.validate).toBe('function')
    }
  })

  it('contract count matches channel count (no orphaned or missing contracts)', () => {
    expect(Object.keys(chatDbContracts)).toHaveLength(allChannels.length)
  })

  it('all channels are tested for result validation (positive)', () => {
    // This test documents that all 24 channels have result validation tests above.
    // If a new channel is added, this list must be updated.
    const testedChannels = new Set(allChannels)
    for (const channel of Object.keys(chatDbContracts)) {
      expect(testedChannels.has(channel as (typeof allChannels)[number])).toBe(true)
    }
  })
})

// ===========================================================================
// Phase 5.1B-1 Audit Finding 1: Purge cutoff ISO 8601 validation
// ===========================================================================

describe('purge-expired-topics: cutoffTimestamp validation', () => {
  it('accepts canonical ISO 8601 timestamp', () => {
    expect(() =>
      validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: '2025-01-01T00:00:00.000Z' })
    ).not.toThrow()
  })

  it('rejects timestamp without Z suffix', () => {
    expect(() =>
      validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: '2025-01-01T00:00:00.000+00:00' })
    ).toThrow(ValidationError)
  })

  it('rejects timestamp without milliseconds', () => {
    expect(() =>
      validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: '2025-01-01T00:00:00Z' })
    ).toThrow(ValidationError)
  })

  it('rejects non-ISO format', () => {
    expect(() => validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: '2025-01-01' })).toThrow(
      ValidationError
    )
  })

  it('rejects date-only format', () => {
    expect(() => validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: '01/01/2025' })).toThrow(
      ValidationError
    )
  })

  it('rejects non-string cutoffTimestamp', () => {
    expect(() => validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: 12345 })).toThrow(
      ValidationError
    )
  })

  it('rejects invalid date string', () => {
    expect(() =>
      validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: '2025-13-01T00:00:00.000Z' })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// LOCK-PRIV-TRASH: purge cutoff validation error privacy
//
// Noncanonical/invalid purge cutoff values must never be interpolated into
// validation errors, Main logs, or IPC error responses — static messages
// only. Validation rule and error code are unchanged.
// ===========================================================================

describe('purge-expired-topics: cutoffTimestamp error privacy (LOCK-PRIV-TRASH)', () => {
  const FORMAT_SENTINEL = 'PRIVSENTINEL-7F3A9C2B-format'
  const DATE_SENTINEL = '2099-13-01T00:00:00.000Z'

  it('format-rejection message is static and omits the supplied value', () => {
    let message = ''
    try {
      validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: FORMAT_SENTINEL })
      throw new Error('expected validation to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError)
      message = (error as Error).message
    }
    // Fixed path/family text present…
    expect(message).toContain('Expected canonical ISO 8601 timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)')
    // …and the supplied value is never echoed.
    expect(message).not.toContain(FORMAT_SENTINEL)
  })

  it('invalid-date message is static and omits the supplied value', () => {
    let message = ''
    try {
      validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: DATE_SENTINEL })
      throw new Error('expected validation to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError)
      message = (error as Error).message
    }
    expect(message).toContain('Invalid ISO 8601 timestamp (date out of range)')
    expect(message).not.toContain(DATE_SENTINEL)
  })

  it('non-string rejection message is static (type only, no value)', () => {
    let message = ''
    try {
      validateChatDbRequest('chatdb:purge-expired-topics', { cutoffTimestamp: 12345 })
      throw new Error('expected validation to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError)
      message = (error as Error).message
    }
    expect(message).toContain('Expected a string, got number')
    expect(message).not.toContain('12345')
  })
})

// ===========================================================================
// Phase 5.1B-1 Audit Finding 7: Metadata type validation
// ===========================================================================

describe('update-topic-metadata: field type validation', () => {
  it('accepts valid string name', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', name: 'New Name' })
    ).not.toThrow()
  })

  it('accepts null name', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', name: null })).not.toThrow()
  })

  it('rejects numeric name', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', name: 42 })).toThrow(
      ValidationError
    )
  })

  it('rejects boolean name', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', name: true })).toThrow(
      ValidationError
    )
  })

  it('rejects object name', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', name: { key: 'value' } })
    ).toThrow(ValidationError)
  })

  it('accepts valid boolean pinned', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', pinned: true })).not.toThrow()
  })

  it('accepts null pinned', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', pinned: null })).not.toThrow()
  })

  it('rejects string pinned', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', pinned: 'yes' })).toThrow(
      ValidationError
    )
  })

  it('rejects numeric pinned', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', pinned: 1 })).toThrow(
      ValidationError
    )
  })

  it('accepts valid string prompt', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', prompt: 'Hello' })
    ).not.toThrow()
  })

  it('accepts null prompt', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', prompt: null })).not.toThrow()
  })

  it('rejects numeric prompt', () => {
    expect(() => validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', prompt: 42 })).toThrow(
      ValidationError
    )
  })

  it('accepts valid boolean isAutoNamingEligible', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', isAutoNamingEligible: true })
    ).not.toThrow()
  })

  it('accepts null isAutoNamingEligible', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', isAutoNamingEligible: null })
    ).not.toThrow()
  })

  it('rejects string isAutoNamingEligible', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', isAutoNamingEligible: 'yes' })
    ).toThrow(ValidationError)
  })

  it('rejects numeric isAutoNamingEligible', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-topic-metadata', { topicId: 't1', isAutoNamingEligible: 1 })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// Phase 5.1B-1 Audit Finding 7: TopicWire result field validation
// ===========================================================================

describe('update-topic-metadata result: TopicWire field type validation', () => {
  it('rejects result with numeric name', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-topic-metadata', {
        ok: true,
        value: { id: 't1', name: 42 }
      })
    ).toThrow(ValidationError)
  })

  it('rejects result with string pinned', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-topic-metadata', {
        ok: true,
        value: { id: 't1', pinned: 'yes' }
      })
    ).toThrow(ValidationError)
  })

  it('rejects result with numeric prompt', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-topic-metadata', {
        ok: true,
        value: { id: 't1', prompt: 42 }
      })
    ).toThrow(ValidationError)
  })

  it('rejects result with string isAutoNamingEligible', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-topic-metadata', {
        ok: true,
        value: { id: 't1', isAutoNamingEligible: 'yes' }
      })
    ).toThrow(ValidationError)
  })

  it('accepts result with valid TopicWire fields', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-topic-metadata', {
        ok: true,
        value: { id: 't1', name: 'Name', pinned: true, prompt: 'prompt', isAutoNamingEligible: false }
      })
    ).not.toThrow()
  })

  it('accepts result with null TopicWire fields', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-topic-metadata', {
        ok: true,
        value: { id: 't1', name: null, pinned: null, prompt: null, isAutoNamingEligible: null }
      })
    ).not.toThrow()
  })
})

// ===========================================================================
// Phase 5.1B-1 Audit Finding 7: list-trash-topics TopicWire field validation
// ===========================================================================

describe('list-trash-topics result: TopicWire field type validation', () => {
  it('rejects item with numeric name', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: { items: [{ id: 't1', name: 42 }], hasMore: false }
      })
    ).toThrow(ValidationError)
  })

  it('rejects item with string pinned', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: { items: [{ id: 't1', pinned: 'yes' }], hasMore: false }
      })
    ).toThrow(ValidationError)
  })

  it('rejects item with numeric prompt', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: { items: [{ id: 't1', prompt: 42 }], hasMore: false }
      })
    ).toThrow(ValidationError)
  })

  it('rejects item with string isAutoNamingEligible', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: { items: [{ id: 't1', isAutoNamingEligible: 'yes' }], hasMore: false }
      })
    ).toThrow(ValidationError)
  })

  it('accepts items with valid TopicWire fields', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: {
          items: [{ id: 't1', name: 'Name', pinned: true, prompt: 'p', isAutoNamingEligible: false }],
          hasMore: false
        }
      })
    ).not.toThrow()
  })

  it('accepts items with null TopicWire fields', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: {
          items: [{ id: 't1', name: null, pinned: null, prompt: null, isAutoNamingEligible: null }],
          hasMore: false
        }
      })
    ).not.toThrow()
  })

  it('rejects item without id', () => {
    expect(() =>
      validateChatDbResult('chatdb:list-trash-topics', {
        ok: true,
        value: { items: [{ name: 'Name' }], hasMore: false }
      })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// Phase 5.1B-1 Audit Finding (accepted-risk gap): FileCleanupResult validation
// ===========================================================================

describe('FileCleanupResult — affectedFileIds element validation', () => {
  it('accepts valid string IDs', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: {
          affectedFileIds: ['file-1', 'file-2'],
          remainingReferenceCounts: { 'file-1': 0, 'file-2': 1 },
          deletedTopicIds: []
        }
      })
    ).not.toThrow()
  })

  it('accepts empty affectedFileIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  it('rejects affectedFileIds with number element', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [42], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects affectedFileIds with boolean element', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [true], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects affectedFileIds with null element', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [null], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects affectedFileIds with empty string element', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [''], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects affectedFileIds with object element', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [{ id: 'f1' }], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects non-array affectedFileIds', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: 'not-array', remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })
})

describe('FileCleanupResult — remainingReferenceCounts validation', () => {
  it('accepts valid counts with zero', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: 0 }, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  it('accepts valid counts with positive integers', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1', 'f2'], remainingReferenceCounts: { f1: 5, f2: 100 }, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  it('accepts empty remainingReferenceCounts', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).not.toThrow()
  })

  it('rejects remainingReferenceCounts as array', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: [], deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts as null', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: null, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts as string', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: 'bad', deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts with negative value', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: -1 }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts with fractional value', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: 1.5 }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts with NaN value', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: NaN }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts with Infinity value', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: Infinity }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts with string value', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: 'zero' }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts with boolean value', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: true }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts with null value', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { f1: null }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects remainingReferenceCounts with empty key', () => {
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: ['f1'], remainingReferenceCounts: { '': 0 }, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })
})

// ---------------------------------------------------------------------------
// Phase 5.1B-2: search-messages strict wire validation
// ---------------------------------------------------------------------------

describe('search-messages: strict request/cursor/response validation', () => {
  const validRequest = { keywords: 'hello', matchMode: 'substring', sortOrder: 'newest' }

  const validItem = {
    blockId: 'b1',
    messageId: 'm1',
    topicId: 't1',
    topicName: null,
    rawContent: 'hello world',
    messageCreatedAt: '2026-01-01T00:00:00.000Z'
  }

  const validResponse = { items: [validItem], hasMore: false, totalCount: 1 }

  // --- request cursor format ---

  it('accepts request without cursor', () => {
    expect(() => validateChatDbRequest('chatdb:search-messages', validRequest)).not.toThrow()
  })

  it('accepts canonical base64url cursor', () => {
    expect(() =>
      validateChatDbRequest('chatdb:search-messages', { ...validRequest, cursor: 'MjAyNi0wMS0wMVQwMDowMA' })
    ).not.toThrow()
  })

  it('rejects empty-string cursor', () => {
    expect(() => validateChatDbRequest('chatdb:search-messages', { ...validRequest, cursor: '' })).toThrow(
      ValidationError
    )
  })

  it('rejects non-base64url cursor (spaces / punctuation)', () => {
    expect(() => validateChatDbRequest('chatdb:search-messages', { ...validRequest, cursor: 'not a cursor!' })).toThrow(
      ValidationError
    )
    expect(() => validateChatDbRequest('chatdb:search-messages', { ...validRequest, cursor: 'a+b/c=' })).toThrow(
      ValidationError
    )
  })

  it('rejects non-string cursor', () => {
    expect(() => validateChatDbRequest('chatdb:search-messages', { ...validRequest, cursor: 42 })).toThrow(
      ValidationError
    )
  })

  // --- response shape ---

  it('accepts a valid response', () => {
    expect(() => validateChatDbResult('chatdb:search-messages', { ok: true, value: validResponse })).not.toThrow()
  })

  it('accepts response with canonical nextCursor', () => {
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, hasMore: true, nextCursor: 'YWJjZGVm' }
      })
    ).not.toThrow()
  })

  it('rejects non-canonical nextCursor', () => {
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, nextCursor: 'has spaces' }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, nextCursor: '' }
      })
    ).toThrow(ValidationError)
  })

  it('rejects unknown keys in response value', () => {
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, extraField: true }
      })
    ).toThrow(ValidationError)
  })

  it('rejects non-boolean hasMore', () => {
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, hasMore: 'yes' }
      })
    ).toThrow(ValidationError)
  })

  it('rejects non-finite / negative / fractional totalCount', () => {
    for (const bad of [-1, 1.5, 'many']) {
      expect(() =>
        validateChatDbResult('chatdb:search-messages', {
          ok: true,
          value: { ...validResponse, totalCount: bad }
        })
      ).toThrow(ValidationError)
    }
  })

  it('rejects item with missing/empty IDs', () => {
    for (const patch of [{ blockId: '' }, { messageId: '' }, { topicId: 7 }]) {
      expect(() =>
        validateChatDbResult('chatdb:search-messages', {
          ok: true,
          value: { ...validResponse, items: [{ ...validItem, ...patch }] }
        })
      ).toThrow(ValidationError)
    }
  })

  it('rejects item with non-nullable-conformant topicName / messageCreatedAt', () => {
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, items: [{ ...validItem, topicName: 42 }] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, items: [{ ...validItem, messageCreatedAt: false }] }
      })
    ).toThrow(ValidationError)
  })

  it('accepts item with null topicName and null messageCreatedAt', () => {
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, items: [{ ...validItem, topicName: null, messageCreatedAt: null }] }
      })
    ).not.toThrow()
  })

  it('rejects item with non-string rawContent', () => {
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, items: [{ ...validItem, rawContent: null }] }
      })
    ).toThrow(ValidationError)
  })

  it('rejects item with unknown keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:search-messages', {
        ok: true,
        value: { ...validResponse, items: [{ ...validItem, snippet: 'x' }] }
      })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// Cross-topic history reference contract (create-referenced-topic)
// ===========================================================================

describe('create-referenced-topic contract', () => {
  const validReference = {
    targetTopicId: 't-dst',
    sourceTopicId: 't-src',
    sourceBranchId: null,
    anchorMessageId: 'm-a',
    sourceName: 'Source',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }

  it('accepts a minimal valid request', () => {
    expect(() =>
      validateChatDbRequest('chatdb:create-referenced-topic', {
        sourceTopicId: 't-src',
        targetTopicId: 't-dst',
        anchorMessageId: 'm-a'
      })
    ).not.toThrow()
  })

  it('accepts optional source branch, assistant, and name', () => {
    expect(() =>
      validateChatDbRequest('chatdb:create-referenced-topic', {
        sourceTopicId: 't-src',
        branchId: 'br-1',
        targetTopicId: 't-dst',
        anchorMessageId: 'm-a',
        assistantId: 'asst-1',
        name: 'Target'
      })
    ).not.toThrow()
  })

  it('rejects missing sourceTopicId and non-branch branchId', () => {
    expect(() =>
      validateChatDbRequest('chatdb:create-referenced-topic', { targetTopicId: 't', anchorMessageId: 'm' })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:create-referenced-topic', {
        sourceTopicId: 't-src',
        branchId: 42,
        targetTopicId: 't-dst',
        anchorMessageId: 'm'
      })
    ).toThrow(ValidationError)
  })

  it('rejects unknown request keys', () => {
    expect(() =>
      validateChatDbRequest('chatdb:create-referenced-topic', {
        sourceTopicId: 't-src',
        targetTopicId: 't-dst',
        anchorMessageId: 'm-a',
        copyMessages: true
      })
    ).toThrow(ValidationError)
  })

  it('accepts a valid result with the reference wire and effective prefix', () => {
    expect(() =>
      validateChatDbResult('chatdb:create-referenced-topic', {
        ok: true,
        value: { topicId: 't-dst', reference: validReference, messages: [], blocks: [] },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-dst'] },
          navigation: { scope: 'topics', topicIds: ['t-dst'] },
          structure: { scope: 'topics', topicIds: ['t-dst'] }
        }
      })
    ).not.toThrow()
  })

  it('accepts a null sourceName (source gone) and a branch source', () => {
    expect(() =>
      validateChatDbResult('chatdb:create-referenced-topic', {
        ok: true,
        value: {
          topicId: 't-dst',
          reference: { ...validReference, sourceBranchId: 'br-1', sourceName: null },
          messages: [],
          blocks: []
        },
        effects: {
          closure: { scope: 'topics', topicIds: ['t-dst'] },
          navigation: { scope: 'topics', topicIds: ['t-dst'] },
          structure: { scope: 'topics', topicIds: ['t-dst'] }
        }
      })
    ).not.toThrow()
  })

  it('rejects result with unknown keys and a bad reference', () => {
    expect(() =>
      validateChatDbResult('chatdb:create-referenced-topic', {
        ok: true,
        value: { topicId: 't-dst', reference: validReference, messages: [], blocks: [], extra: 1 }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:create-referenced-topic', {
        ok: true,
        value: { topicId: 't-dst', reference: { ...validReference, anchorMessageId: '' }, messages: [], blocks: [] }
      })
    ).toThrow(ValidationError)
  })
})

describe('fetch-messages-window reference metadata contract', () => {
  const baseWindow = {
    kind: 'latest',
    completeness: 'window',
    topicId: 't-dst',
    requested: { limit: 5 },
    firstMessageId: null,
    lastMessageId: null,
    returnedCount: 0,
    hasMoreBefore: false,
    hasMoreAfter: false
  }

  it('accepts an absent reference and a null reference', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages-window', {
        ok: true,
        value: { messages: [], blocks: [], window: baseWindow, mutableMessageIds: [] }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages-window', {
        ok: true,
        value: { messages: [], blocks: [], window: baseWindow, mutableMessageIds: [], reference: null }
      })
    ).not.toThrow()
  })

  it('accepts available and missing reference metadata', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages-window', {
        ok: true,
        value: {
          messages: [],
          blocks: [],
          window: baseWindow,
          mutableMessageIds: [],
          reference: {
            sourceTopicId: 't-src',
            sourceBranchId: null,
            anchorMessageId: 'm-a',
            sourceName: 'Source',
            status: 'available',
            boundaryMessageId: 'm-a'
          }
        }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages-window', {
        ok: true,
        value: {
          messages: [],
          blocks: [],
          window: baseWindow,
          mutableMessageIds: [],
          reference: {
            sourceTopicId: 't-src',
            sourceBranchId: null,
            anchorMessageId: 'm-a',
            sourceName: null,
            status: 'missing',
            boundaryMessageId: null
          }
        }
      })
    ).not.toThrow()
  })

  const validateReference = (reference: unknown): void => {
    validateChatDbResult('chatdb:fetch-messages-window', {
      ok: true,
      value: { messages: [], blocks: [], window: baseWindow, mutableMessageIds: [], reference }
    })
  }
  const singleReference = {
    sourceTopicId: 't-src',
    sourceBranchId: null,
    anchorMessageId: 'm-a',
    sourceName: 'Source',
    status: 'available',
    boundaryMessageId: 'm-a'
  }
  const layeredReference = {
    ...singleReference,
    layers: [
      { ...singleReference, targetTopicId: 't-dst' },
      {
        targetTopicId: 't-src',
        sourceTopicId: 't-root',
        sourceBranchId: null,
        anchorMessageId: 'm-a',
        sourceName: 'Root',
        status: 'available',
        boundaryMessageId: 'm-a'
      }
    ]
  }

  it('accepts materialized reference layers (nearest first, distinct relation targets)', () => {
    expect(() => validateReference(layeredReference)).not.toThrow()
    // A single layer is a legal chain too.
    expect(() => validateReference({ ...singleReference, layers: [layeredReference.layers[0]] })).not.toThrow()
  })

  it('rejects unknown keys, an empty layer list, and duplicate layer targets', () => {
    expect(() =>
      validateReference({
        ...layeredReference,
        layers: [{ ...layeredReference.layers[0], extra: 1 }, layeredReference.layers[1]]
      })
    ).toThrow(ValidationError)
    expect(() => validateReference({ ...layeredReference, layers: [] })).toThrow(ValidationError)
    expect(() =>
      validateReference({
        ...layeredReference,
        layers: [layeredReference.layers[0], { ...layeredReference.layers[1], targetTopicId: 't-dst' }]
      })
    ).toThrow(ValidationError)
  })

  it('rejects a first layer that does not mirror the relation metadata', () => {
    expect(() =>
      validateReference({
        ...layeredReference,
        layers: [{ ...layeredReference.layers[0], targetTopicId: 't-other' }, layeredReference.layers[1]]
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateReference({
        ...layeredReference,
        layers: [{ ...layeredReference.layers[0], anchorMessageId: 'm-other' }, layeredReference.layers[1]]
      })
    ).toThrow(ValidationError)
  })

  it('rejects an unmaterialized ancestor layer (missing status or null boundary)', () => {
    expect(() =>
      validateReference({
        ...layeredReference,
        layers: [
          layeredReference.layers[0],
          { ...layeredReference.layers[1], status: 'missing', boundaryMessageId: null }
        ]
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateReference({
        ...layeredReference,
        layers: [layeredReference.layers[0], { ...layeredReference.layers[1], boundaryMessageId: null }]
      })
    ).toThrow(ValidationError)
  })

  it('rejects an invalid reference status', () => {
    expect(() =>
      validateChatDbResult('chatdb:fetch-messages-window', {
        ok: true,
        value: {
          messages: [],
          blocks: [],
          window: baseWindow,
          mutableMessageIds: [],
          reference: {
            sourceTopicId: 't-src',
            sourceBranchId: null,
            anchorMessageId: 'm-a',
            sourceName: 'Source',
            status: 'stale',
            boundaryMessageId: 'm-a'
          }
        }
      })
    ).toThrow(ValidationError)
  })
})

// ===========================================================================
// Standalone topic-data payload: optional history-snapshot provenance
// ===========================================================================

describe('topic-data payload historySnapshot validation', () => {
  function basePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      format: 'cherry-chat-topic-data',
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      topic: { name: 'T', createdAt: null, updatedAt: null },
      messages: [],
      blocks: [],
      branches: [],
      segments: [],
      fileReferences: [],
      ...overrides
    }
  }

  it('accepts an absent historySnapshot (ordinary topic / legacy export)', () => {
    expect(() =>
      validateChatDbRequest('chatdb:import-topic-data', { payload: basePayload(), assistantId: 'a1' })
    ).not.toThrow()
  })

  it('accepts both defined historySnapshot statuses', () => {
    for (const status of ['materialized', 'missing'] as const) {
      const payload = basePayload({ historySnapshot: { status } })
      expect(() => validateChatDbRequest('chatdb:import-topic-data', { payload, assistantId: 'a1' })).not.toThrow()
      // Export result path uses the same payload validator.
      expect(() => validateChatDbResult('chatdb:export-topic-data', { ok: true, value: { payload } })).not.toThrow()
    }
  })

  it('rejects an unknown key inside historySnapshot (no source identity is representable)', () => {
    const payload = basePayload({
      historySnapshot: { status: 'materialized', sourceTopicId: 'src-1' }
    })
    expect(() => validateChatDbRequest('chatdb:import-topic-data', { payload, assistantId: 'a1' })).toThrow(
      ValidationError
    )
  })

  it('rejects an unknown / missing / non-string status', () => {
    const badStatus = basePayload({ historySnapshot: { status: 'live' } })
    expect(() => validateChatDbRequest('chatdb:import-topic-data', { payload: badStatus, assistantId: 'a1' })).toThrow(
      ValidationError
    )
    const missingStatus = basePayload({ historySnapshot: {} })
    expect(() =>
      validateChatDbRequest('chatdb:import-topic-data', { payload: missingStatus, assistantId: 'a1' })
    ).toThrow(ValidationError)
    const nonObject = basePayload({ historySnapshot: 'materialized' })
    expect(() => validateChatDbRequest('chatdb:import-topic-data', { payload: nonObject, assistantId: 'a1' })).toThrow(
      ValidationError
    )
  })
})

// ===========================================================================
// Tree-preserving clipboard (opt-in include child branches)
// ===========================================================================

describe('tree-preserving clipboard contracts', () => {
  function messageWire(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id,
      topicId: 't1',
      branchId: null,
      role: 'user',
      content: `c-${id}`,
      status: 'success',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...overrides
    }
  }

  function treePayload(): Record<string, unknown> {
    return {
      source: { topicId: 't1', branchId: null },
      roots: [{ groupId: 'uA', messageIds: ['uA'], positionIndex: 0 }],
      messages: [messageWire('uA')],
      blocks: [
        {
          id: 'b-uA',
          messageId: 'uA',
          type: 'main_text',
          content: 'text',
          status: 'success',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ],
      branches: [
        {
          sourceBranchId: 'f1',
          parentSourceBranchId: null,
          anchorMessageId: 'uA',
          name: 'Fork',
          depth: 1,
          overflow: {}
        }
      ],
      segments: [
        {
          sourceSegmentId: 's1',
          name: null,
          sortOrder: 0,
          headerMessageId: 'uA',
          memberIds: ['uA'],
          overflow: {}
        }
      ]
    }
  }

  function clipboardMeta(): Record<string, unknown> {
    return {
      completeness: 'clipboard-tree',
      topicId: 't1',
      branchId: null,
      requestedCount: 1,
      returnedCount: 1,
      returnedMessageCount: 1,
      returnedBranchCount: 1,
      returnedSegmentCount: 1,
      ownedRootMessageIds: ['uA'],
      inheritedRootMessageIds: [],
      firstMessageId: 'uA',
      lastMessageId: 'uA'
    }
  }

  function snapshot(): Record<string, unknown> {
    return {
      kind: 'clipboard-tree',
      mode: 'cut',
      idMap: [{ kind: 'message', sourceId: 'uA', targetId: 'n-uA' }],
      placement: {
        topicId: 't2',
        branchId: null,
        intent: { kind: 'topic-tail' },
        ownerIndex: 0,
        prevOwnerMessageId: null,
        nextOwnerMessageId: null
      },
      inserted: {
        messages: [messageWire('n-uA', { topicId: 't2', blocks: ['n-b-uA'] })],
        blocks: [
          {
            id: 'n-b-uA',
            messageId: 'n-uA',
            type: 'main_text',
            content: 'text',
            status: 'success',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z'
          }
        ],
        branches: [],
        segments: []
      },
      sourceRemoved: {
        topicId: 't1',
        branchId: null,
        branches: [],
        messages: [
          {
            id: 'uA',
            topicId: 't1',
            branchId: null,
            role: 'user',
            content: 'c-uA',
            status: 'success',
            askId: null,
            model: null,
            modelId: null,
            assistantId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            sortOrder: 0,
            overflow: {}
          }
        ],
        blocks: [],
        fileReferences: [],
        segments: [],
        segmentsAfter: [],
        segmentOrder: [],
        ownerOrders: [{ branchId: null, orderedIds: ['uA'] }],
        boundaries: []
      }
    }
  }

  const fileCleanup = { affectedFileIds: ['file-1'], remainingReferenceCounts: { 'file-1': 0 } }

  it('fetch accepts a complete closure and rejects a malformed payload', () => {
    expect(() =>
      validateChatDbRequest('chatdb:fetch-clipboard-tree', { topicId: 't1', branchId: null, groupIds: ['uA'] })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-tree', {
        ok: true,
        value: { tree: treePayload(), clipboard: clipboardMeta() }
      })
    ).not.toThrow()

    // Request guards.
    expect(() => validateChatDbRequest('chatdb:fetch-clipboard-tree', { topicId: 't1', groupIds: [] })).toThrow(
      ValidationError
    )
    expect(() =>
      validateChatDbRequest('chatdb:fetch-clipboard-tree', { topicId: 't1', groupIds: ['uA', 'uA'] })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:fetch-clipboard-tree', { topicId: 't1', groupIds: ['uA'], extra: 1 })
    ).toThrow(ValidationError)

    // Result guards: a tree payload is closed and self-contained.
    const danglingAnchor = treePayload()
    ;(danglingAnchor.branches as Record<string, unknown>[])[0].anchorMessageId = 'not-in-payload'
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-tree', {
        ok: true,
        value: { tree: danglingAnchor, clipboard: clipboardMeta() }
      })
    ).toThrow(ValidationError)
    const partialSegment = treePayload()
    ;(partialSegment.segments as Record<string, unknown>[])[0].memberIds = ['uA', 'not-in-payload']
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-tree', {
        ok: true,
        value: { tree: partialSegment, clipboard: clipboardMeta() }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:fetch-clipboard-tree', {
        ok: true,
        value: { tree: treePayload(), clipboard: { ...clipboardMeta(), completeness: 'window' } }
      })
    ).toThrow(ValidationError)
  })

  it('paste requires an explicit target route and a valid mode', () => {
    expect(() =>
      validateChatDbRequest('chatdb:paste-clipboard-tree', {
        mode: 'copy',
        payload: treePayload(),
        target: { topicId: 't2', branchId: null, intent: { kind: 'topic-tail' } }
      })
    ).not.toThrow()
    // A tree paste never guesses its destination route.
    expect(() =>
      validateChatDbRequest('chatdb:paste-clipboard-tree', {
        mode: 'copy',
        payload: treePayload(),
        target: { topicId: 't2', intent: { kind: 'topic-tail' } }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:paste-clipboard-tree', {
        mode: 'move',
        payload: treePayload(),
        target: { topicId: 't2', branchId: null, intent: { kind: 'topic-tail' } }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:paste-clipboard-tree', {
        mode: 'copy',
        payload: treePayload(),
        target: { topicId: 't2', branchId: null, intent: { kind: 'topic-tail', messageId: 'x' } }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:paste-clipboard-tree', {
        ok: true,
        value: fileCleanup,
        effects: {
          closure: { scope: 'topics', topicIds: ['t2'] },
          navigation: { scope: 'topics', topicIds: ['t2'] },
          structure: { scope: 'topics', topicIds: ['t2'] }
        }
      })
    ).not.toThrow()
  })

  it('replay accepts both directions and rejects an inconsistent snapshot', () => {
    expect(() =>
      validateChatDbRequest('chatdb:replay-clipboard-tree', { direction: 'undo', snapshot: snapshot() })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:replay-clipboard-tree', { direction: 'redo', snapshot: snapshot() })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:replay-clipboard-tree', { direction: 'sideways', snapshot: snapshot() })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:replay-clipboard-tree', {
        direction: 'undo',
        snapshot: { ...snapshot(), kind: 'delete' }
      })
    ).toThrow(ValidationError)
    // A cut snapshot must carry its source removal rows.
    expect(() =>
      validateChatDbRequest('chatdb:replay-clipboard-tree', {
        direction: 'undo',
        snapshot: { ...snapshot(), sourceRemoved: null }
      })
    ).toThrow(ValidationError)
    // Post-cut segment state must cover every touched segment.
    expect(() =>
      validateChatDbRequest('chatdb:replay-clipboard-tree', {
        direction: 'undo',
        snapshot: {
          ...snapshot(),
          sourceRemoved: { ...(snapshot().sourceRemoved as Record<string, unknown>), segmentsAfter: [{ id: 's1' }] }
        }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:replay-clipboard-tree', {
        ok: true,
        value: fileCleanup,
        effects: {
          closure: { scope: 'topics', topicIds: ['t2'] },
          navigation: { scope: 'topics', topicIds: ['t2'] },
          structure: { scope: 'topics', topicIds: ['t2'] }
        }
      })
    ).not.toThrow()
  })
})

// ===========================================================================
// Authority-mutation ack effects (minimal slice: append + update only)
// ---------------------------------------------------------------------------
// `contextInvalidation: { scope: 'topics', topicIds }` is a REQUIRED
// topic-scoped notification on every success of the two migrated channels —
// including a patch-existing/missing-row no-op (notification, not an
// exactly-once proof of a true change). The non-empty unique set includes the
// source where the ack echoes it. Rollback/conflict/failure carry no metadata.
// Every other FileCleanup-family channel rejects the field while keeping its
// original shape acceptance (no global family widening, no drift).
// ===========================================================================
// Authority-mutation ack effects (envelope-only model)
// ---------------------------------------------------------------------------
// Every covered mutation stamps typed consumer sets on the success envelope:
// `effects: { closure?, navigation?, structure? }`, each a non-empty unique
// topic set with scope 'topics'. The legacy `value.contextInvalidation` field
// is rejected everywhere (unknown key in the success value). Rollback /
// conflict / failure carry no metadata. Channels without a matrix entry
// (reads, related writes, deletion-broadcast channels) accept absent effects.
// ===========================================================================

describe('authority-mutation ack effects', () => {
  const topics = (...ids: string[]) => ({ scope: 'topics', topicIds: ids })
  const cns = (...ids: string[]) => ({
    closure: topics(...ids),
    navigation: topics(...ids),
    structure: topics(...ids)
  })
  const cn = (...ids: string[]) => ({ closure: topics(...ids), navigation: topics(...ids) })

  const appendAck = (effects: unknown) => ({
    ok: true,
    value: {
      topicId: 't-1',
      branchId: null,
      messageId: 'm-1',
      createdMessageIds: ['m-1'],
      mutableMessageIds: ['m-1']
    },
    effects
  })

  const updateAck = (effects: unknown) => ({
    ok: true,
    value: { affectedFileIds: [], remainingReferenceCounts: {} },
    effects
  })

  it('accepts a non-empty unique topic set on both migrated channels', () => {
    expect(() => validateChatDbResult('chatdb:append-message', appendAck(cns('t-1', 't-2')))).not.toThrow()
    expect(() => validateChatDbResult('chatdb:update-message-and-blocks', updateAck(cn('t-1', 't-2')))).not.toThrow()
  })

  it('append-message: rejects a topic set that omits the echoed source', () => {
    expect(() => validateChatDbResult('chatdb:append-message', appendAck(cns('t-2')))).toThrow(ValidationError)
  })

  it('append-message: rejects a missing effect', () => {
    expect(() =>
      validateChatDbResult('chatdb:append-message', {
        ok: true,
        value: {
          topicId: 't-1',
          branchId: null,
          messageId: 'm-1',
          createdMessageIds: ['m-1'],
          mutableMessageIds: ['m-1']
        }
      })
    ).toThrow(ValidationError)
  })

  it('append-message: rejects malformed, empty, duplicate, and unknown-consumer effects', () => {
    const partial = { navigation: topics('t-1'), structure: topics('t-1') }
    for (const effects of [
      null,
      'all',
      ['all'],
      {},
      { revision: 3 },
      { closure: topics('t-1') },
      { closure: { scope: 'topics', topicIds: [] as string[] }, navigation: topics('t-1'), structure: topics('t-1') },
      { closure: topics(''), navigation: topics('t-1'), structure: topics('t-1') },
      { closure: topics('t-1', 't-1'), navigation: topics('t-1'), structure: topics('t-1') },
      {
        closure: { scope: 'topics', topicIds: ['t-1', 42 as unknown as string] },
        navigation: topics('t-1'),
        structure: topics('t-1')
      },
      { closure: { scope: 'topics' }, navigation: topics('t-1'), structure: topics('t-1') },
      {
        closure: { scope: 'all', topicIds: ['t-1'] },
        navigation: topics('t-1'),
        structure: topics('t-1')
      },
      {
        closure: { scope: 'topics', topicIds: ['t-1'], revision: 3 },
        navigation: topics('t-1'),
        structure: topics('t-1')
      },
      { ...partial }
    ]) {
      expect(() => validateChatDbResult('chatdb:append-message', appendAck(effects))).toThrow(ValidationError)
    }
  })

  it('append-message: rejects unknown keys inside an effect set', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:append-message',
        appendAck({ ...cns('t-1'), closure: { scope: 'topics', topicIds: ['t-1'], revision: 3 } })
      )
    ).toThrow(ValidationError)
  })

  it('append-message: rejects unknown top-level value keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:append-message', {
        ok: true,
        value: {
          topicId: 't-1',
          branchId: null,
          messageId: 'm-1',
          createdMessageIds: ['m-1'],
          mutableMessageIds: ['m-1'],
          revision: 3
        },
        effects: cns('t-1')
      })
    ).toThrow(ValidationError)
  })

  it('update-message-and-blocks: rejects a missing effect', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-message-and-blocks', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {} }
      })
    ).toThrow(ValidationError)
  })

  it('update-message-and-blocks: rejects malformed, empty, duplicate, and unknown-consumer effects', () => {
    for (const effects of [
      null,
      'all',
      {},
      { revision: 3 },
      { closure: topics('t-1') },
      { closure: { scope: 'topics', topicIds: [] as string[] }, navigation: topics('t-1') },
      { closure: topics('   '), navigation: topics('t-1') },
      { closure: { scope: 'topics', topicIds: ['t-1', 42 as unknown as string] }, navigation: topics('t-1') },
      { closure: topics('t-1', 't-1'), navigation: topics('t-1') },
      { closure: { scope: 'topics' }, navigation: topics('t-1') },
      { navigation: topics('t-1') }
    ]) {
      expect(() => validateChatDbResult('chatdb:update-message-and-blocks', updateAck(effects))).toThrow(
        ValidationError
      )
    }
  })

  it('update-message-and-blocks: rejects unknown keys inside an effect set', () => {
    expect(() =>
      validateChatDbResult(
        'chatdb:update-message-and-blocks',
        updateAck({ ...cn('t-1'), closure: { scope: 'topics', topicIds: ['t-1'], revision: 3 } })
      )
    ).toThrow(ValidationError)
  })

  it('update-message-and-blocks: rejects unknown top-level value keys', () => {
    expect(() =>
      validateChatDbResult('chatdb:update-message-and-blocks', {
        ok: true,
        value: {
          affectedFileIds: [],
          remainingReferenceCounts: {},
          deletedTopicIds: []
        },
        effects: cn('t-1')
      })
    ).toThrow(ValidationError)
  })

  it('FileCleanup channels reject the legacy value field and enforce envelope effects', () => {
    const withLegacy = (extra: Record<string, unknown> = {}) => ({
      ok: true,
      value: {
        affectedFileIds: [],
        remainingReferenceCounts: {},
        ...extra,
        contextInvalidation: { scope: 'topics', topicIds: ['t-1'] }
      }
    })
    expect(() => validateChatDbResult('chatdb:delete-blocks', withLegacy())).toThrow(ValidationError)
    expect(() => validateChatDbResult('chatdb:delete-messages-with-segments', withLegacy())).toThrow(ValidationError)
    expect(() => validateChatDbResult('chatdb:paste-messages-to-topic', withLegacy())).toThrow(ValidationError)
    expect(() => validateChatDbResult('chatdb:hard-delete-topic', withLegacy({ deletedTopicIds: [] }))).toThrow(
      ValidationError
    )
    // Optional-sets delete-blocks and broadcast-only hard-delete-topic omit effects.
    expect(() =>
      validateChatDbResult('chatdb:delete-blocks', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:hard-delete-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).not.toThrow()
    // Required FileCleanup channels need their envelope sets; the source
    // topic is echoed in the value here only where the shape carries one.
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-segments', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] },
        effects: cns('t-1')
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:paste-messages-to-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] },
        effects: cns('t-1')
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:delete-messages-with-segments', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbResult('chatdb:paste-messages-to-topic', {
        ok: true,
        value: { affectedFileIds: [], remainingReferenceCounts: {}, deletedTopicIds: [] }
      })
    ).toThrow(ValidationError)
  })

  it('failure envelopes carry no success metadata', () => {
    const conflict = { ok: false, error: { code: 'TEST_CONFLICT', message: 'conflict', retryable: false } }
    expect(() => validateChatDbResult('chatdb:append-message', conflict)).not.toThrow()
    expect(() => validateChatDbResult('chatdb:update-message-and-blocks', conflict)).not.toThrow()
  })
})
