import { describe, expect, it } from 'vitest'

import { validateChatDbRequest, validateChatDbResult, ValidationError } from '../index'

const CNS = (t: string) => ({
  closure: { scope: 'topics', topicIds: [t] },
  navigation: { scope: 'topics', topicIds: [t] },
  structure: { scope: 'topics', topicIds: [t] }
})
const CN = (t: string) => ({
  closure: { scope: 'topics', topicIds: [t] },
  navigation: { scope: 'topics', topicIds: [t] }
})

describe('contentMirror request gate (update-single-block boundary)', () => {
  const base = { blockId: 'b-1' }

  it('accepts content-only and non-terminal status patches on the mirror path', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', { ...base, updates: { content: 'c' }, contentMirror: true })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...base,
        updates: { content: 'c', status: 'streaming' },
        contentMirror: true
      })
    ).not.toThrow()
  })

  it('rejects terminal status on the mirror path', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...base,
        updates: { status: 'success' },
        contentMirror: true
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...base,
        updates: { content: 'c', status: 'error' },
        contentMirror: true
      })
    ).toThrow(ValidationError)
  })

  it('rejects type changes and identity fields on the mirror path', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...base,
        updates: { type: 'file' },
        contentMirror: true
      })
    ).toThrow(ValidationError)
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...base,
        updates: { content: 'c', messageId: 'm-9' },
        contentMirror: true
      })
    ).toThrow(ValidationError)
  })

  it('leaves the ordinary path unconstrained and rejects non-boolean markers', () => {
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', { ...base, updates: { status: 'success' } })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...base,
        updates: { status: 'success' },
        contentMirror: false
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbRequest('chatdb:update-single-block', {
        ...base,
        updates: { content: 'c' },
        contentMirror: 'yes'
      })
    ).toThrow(ValidationError)
  })
})

describe('contentMirror request marker (update-blocks boundary)', () => {
  it('accepts a boolean marker and rejects anything else', () => {
    const blocks = [{ id: 'b-1', messageId: 'm-1' }]
    expect(() => validateChatDbRequest('chatdb:update-blocks', { blocks, contentMirror: true })).not.toThrow()
    expect(() => validateChatDbRequest('chatdb:update-blocks', { blocks, contentMirror: false })).not.toThrow()
    expect(() => validateChatDbRequest('chatdb:update-blocks', { blocks })).not.toThrow()
    expect(() => validateChatDbRequest('chatdb:update-blocks', { blocks, contentMirror: 1 })).toThrow(ValidationError)
  })
})

describe('optional-sets result effects: absent-ok, present-must-satisfy', () => {
  it('update-blocks accepts absent effects and closure(-only) sets, rejects the rest', () => {
    expect(() => validateChatDbResult('chatdb:update-blocks', { ok: true, value: null })).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:update-blocks', {
        ok: true,
        value: null,
        effects: { closure: { scope: 'topics', topicIds: ['t-1'] } }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:update-blocks', {
        ok: true,
        value: null,
        effects: CN('t-1')
      })
    ).not.toThrow()
    // navigation alone omits the required closure set
    expect(() =>
      validateChatDbResult('chatdb:update-blocks', {
        ok: true,
        value: null,
        effects: { navigation: { scope: 'topics', topicIds: ['t-1'] } }
      })
    ).toThrow(ValidationError)
    // structure is not an allowed consumer for block writes
    expect(() =>
      validateChatDbResult('chatdb:update-blocks', {
        ok: true,
        value: null,
        effects: CNS('t-1')
      })
    ).toThrow(ValidationError)
  })

  it('update-message accepts absent effects and requires closure+navigation when present', () => {
    expect(() => validateChatDbResult('chatdb:update-message', { ok: true, value: null })).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:update-message', { ok: true, value: null, effects: CN('t-1') })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:update-message', {
        ok: true,
        value: null,
        effects: { closure: { scope: 'topics', topicIds: ['t-1'] } }
      })
    ).toThrow(ValidationError)
  })

  it('delete-segment omits effects on the missing-row no-op and stamps structure on a real delete', () => {
    expect(() => validateChatDbResult('chatdb:delete-segment', { ok: true, value: null })).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:delete-segment', {
        ok: true,
        value: null,
        effects: { structure: { scope: 'topics', topicIds: ['t-9'] } }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:delete-segment', {
        ok: true,
        value: null,
        effects: { closure: { scope: 'topics', topicIds: ['t-9'] } }
      })
    ).toThrow(ValidationError)
  })

  it('replace-segment-membership accepts structure-only sets when present', () => {
    expect(() => validateChatDbResult('chatdb:replace-segment-membership', { ok: true, value: null })).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:replace-segment-membership', {
        ok: true,
        value: null,
        effects: { structure: { scope: 'topics', topicIds: ['t-9'] } }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:replace-segment-membership', {
        ok: true,
        value: null,
        effects: CNS('t-9')
      })
    ).toThrow(ValidationError)
  })

  it('bulk-add-blocks and delete-blocks accept absent effects', () => {
    expect(() => validateChatDbResult('chatdb:bulk-add-blocks', { ok: true, value: null })).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:bulk-add-blocks', {
        ok: true,
        value: null,
        effects: { closure: { scope: 'topics', topicIds: ['t-1'] } }
      })
    ).not.toThrow()
  })
})

describe('required channels reject disallowed consumers', () => {
  it('upsert-segment accepts structure and rejects closure', () => {
    const wire = {
      id: 'seg-1',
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
        value: wire,
        effects: { structure: { scope: 'topics', topicIds: ['t1'] } }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:upsert-segment', {
        ok: true,
        value: wire,
        effects: CNS('t1')
      })
    ).toThrow(ValidationError)
  })

  it('create-branch accepts structure and rejects closure', () => {
    const branch = {
      id: 'b-1',
      topicId: 't-1',
      parentBranchId: null,
      anchorMessageId: 'm-0',
      name: null,
      createdAt: null,
      updatedAt: null
    }
    const value = { branch, messages: [], blocks: [], branches: [branch] }
    expect(() =>
      validateChatDbResult('chatdb:create-branch', {
        ok: true,
        value,
        effects: { structure: { scope: 'topics', topicIds: ['t-1'] } }
      })
    ).not.toThrow()
    expect(() =>
      validateChatDbResult('chatdb:create-branch', {
        ok: true,
        value,
        effects: CNS('t-1')
      })
    ).toThrow(ValidationError)
  })
})
