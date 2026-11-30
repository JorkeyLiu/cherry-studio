/**
 * Trusted content-mirror boundary (single rule source).
 *
 * The renderer election (`isTrustedContentMirrorPatch`) and the Main
 * in-transaction gate both read these sets. The renderer may only elect a
 * patch that Main can accept, so every non-eligible case below must return
 * `false` — never a silent exemption for an unknown/absent type, a structural
 * key, or a terminal status.
 */

import { describe, expect, it } from 'vitest'

import {
  CONTENT_MIRROR_ELIGIBLE_BLOCK_TYPES,
  CONTENT_MIRROR_PATCH_KEYS,
  CONTENT_MIRROR_TERMINAL_STATUSES,
  isTrustedContentMirrorPatch
} from '../contentMirror'

describe('content-mirror rule source', () => {
  it('allowlists exactly the content-bearing streaming types and display keys', () => {
    expect([...CONTENT_MIRROR_ELIGIBLE_BLOCK_TYPES].sort()).toEqual(['main_text', 'thinking'])
    expect([...CONTENT_MIRROR_PATCH_KEYS].sort()).toEqual([
      'citationReferences',
      'content',
      'status',
      'thinking_millsec'
    ])
    expect([...CONTENT_MIRROR_TERMINAL_STATUSES].sort()).toEqual(['error', 'success'])
  })

  it('accepts non-terminal content-only deltas of eligible block types', () => {
    expect(isTrustedContentMirrorPatch('main_text', { content: 'delta' })).toBe(true)
    expect(isTrustedContentMirrorPatch('thinking', { content: 'delta', status: 'streaming' })).toBe(true)
    expect(isTrustedContentMirrorPatch('thinking', { thinking_millsec: 12 })).toBe(true)
    expect(isTrustedContentMirrorPatch('main_text', { citationReferences: { citationBlockId: 'c1' } })).toBe(true)
  })

  it('rejects non-eligible, unknown or absent block types (positive allowlist, never inferred)', () => {
    for (const blockType of ['tool', 'citation', 'image', 'file', 'video', 'code', 'translation', '']) {
      expect(isTrustedContentMirrorPatch(blockType, { content: 'delta' })).toBe(false)
    }
    expect(isTrustedContentMirrorPatch(undefined, { content: 'delta' })).toBe(false)
    expect(isTrustedContentMirrorPatch(null, { content: 'delta' })).toBe(false)
  })

  it('rejects structural keys even on an eligible block type', () => {
    expect(isTrustedContentMirrorPatch('main_text', { metadata: { any: 1 } })).toBe(false)
    expect(isTrustedContentMirrorPatch('main_text', { content: 'delta', type: 'thinking' })).toBe(false)
    expect(isTrustedContentMirrorPatch('main_text', { content: 'delta', id: 'other' })).toBe(false)
    expect(isTrustedContentMirrorPatch('main_text', { content: 'delta', sortOrder: 3 })).toBe(false)
    expect(isTrustedContentMirrorPatch('tool', { status: 'pending', metadata: { rawMcpToolResponse: {} } })).toBe(false)
  })

  it('rejects terminal statuses and malformed/empty patches', () => {
    expect(isTrustedContentMirrorPatch('main_text', { content: 'delta', status: 'success' })).toBe(false)
    expect(isTrustedContentMirrorPatch('thinking', { content: 'delta', status: 'error' })).toBe(false)
    expect(isTrustedContentMirrorPatch('main_text', { status: 42 })).toBe(false)
    expect(isTrustedContentMirrorPatch('main_text', {})).toBe(false)
    expect(isTrustedContentMirrorPatch('main_text', null)).toBe(false)
    expect(isTrustedContentMirrorPatch('main_text', 'delta')).toBe(false)
  })
})
