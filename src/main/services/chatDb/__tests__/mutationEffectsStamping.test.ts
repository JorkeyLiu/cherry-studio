/**
 * Focused mutation-effects stamping tests (projection contract, Main layer).
 *
 * Pins the request-dependent exempt paths the shared result-only validator
 * cannot see: trusted `contentMirror` writes carry no effects, failures carry
 * zero effects, and optional-sets channels omit effects exactly on their
 * no-op sub-modes. Ordinary paths stamp per the channel matrix.
 */

import * as realFs from 'node:fs'
import * as realOs from 'node:os'
import * as realPath from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:os')
vi.unmock('node:path')
vi.unmock('node:crypto')

vi.mock('@main/config', () => ({ DATA_PATH: '/mock/data' }))

import { isSuccess, validateChatDbResult } from '@shared/chatDb'
import Database from 'better-sqlite3'
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3'

import { ChatDbAggregateService } from '../ChatDbAggregateService'
import { runMigrations } from '../migration'
import * as schema from '../schema'

function makeTempDir(): string {
  return realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'chatdb-fx-'))
}
function rmrf(dir: string): void {
  realFs.rmSync(dir, { recursive: true, force: true })
}

let counter = 0
function uid(): string {
  return `fx${++counter}-${Date.now()}`
}

function okValue<T>(result: { ok: boolean; value?: T; error?: unknown }): T {
  if (!isSuccess(result as any)) throw new Error(`Expected success, got: ${JSON.stringify((result as any).error)}`)
  return (result as any).value as T
}

function makeMessageJson(topicId: string, overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: `m-${uid()}`,
    topicId,
    role: 'user',
    content: 'Hello',
    status: 'success',
    createdAt: new Date().toISOString(),
    ...overrides
  }
}

function makeBlockJson(
  messageId: string,
  type = 'main_text',
  overrides?: Record<string, unknown>
): Record<string, unknown> {
  return {
    id: `b-${uid()}`,
    messageId,
    type,
    content: 'Block content',
    status: 'success',
    createdAt: new Date().toISOString(),
    ...overrides
  }
}

function blockContent(agg: ChatDbAggregateService, topicId: string, blockId: string): string | null {
  const fetched = okValue<{ blocks: Array<{ id: string; content: string | null }> }>(agg.fetchMessages(topicId) as any)
  return fetched.blocks.find((b) => b.id === blockId)?.content ?? null
}

function blockType(agg: ChatDbAggregateService, topicId: string, blockId: string): string | null {
  const fetched = okValue<{ blocks: Array<{ id: string; type: string | null }> }>(agg.fetchMessages(topicId) as any)
  return fetched.blocks.find((b) => b.id === blockId)?.type ?? null
}

describe('mutation effects stamping (focused)', () => {
  let tmpDir: string
  let sqlite: Database.Database
  let db: BetterSQLite3Database<typeof schema>
  let agg: ChatDbAggregateService

  beforeEach(() => {
    tmpDir = makeTempDir()
    sqlite = new Database(realPath.join(tmpDir, 'test.db'))
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('foreign_keys = ON')
    sqlite.pragma('synchronous = NORMAL')
    sqlite.pragma('busy_timeout = 5000')
    db = drizzle(sqlite, { schema })
    runMigrations(db, sqlite)
    agg = new ChatDbAggregateService(db)
  })

  afterEach(() => {
    try {
      sqlite.close()
    } catch {
      // ignore
    }
    rmrf(tmpDir)
  })

  // =========================================================================
  // Trusted content-mirror exempt path (update-blocks)
  // =========================================================================

  it('updateBlocks with contentMirror:true stamps no effects on a content-only non-terminal write', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const committed = okValue<{ blocks: Record<string, unknown>[] }>(agg.fetchMessages(topicId) as any).blocks.find(
      (b) => b.id === blk.id
    )
    expect(committed).toBeDefined()
    const result = agg.updateBlocks([{ ...(committed as object), content: 'chunk-2' } as any], undefined, {
      contentMirror: true
    })
    expect(result.ok).toBe(true)
    expect(result).not.toHaveProperty('effects')
    expect(() => validateChatDbResult('chatdb:update-blocks', result)).not.toThrow()
    expect(blockContent(agg, topicId, blk.id as string)).toBe('chunk-2')
  })

  it('updateSingleBlock with contentMirror:true stamps no effects on a content-only non-terminal patch', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const result = agg.updateSingleBlock(blk.id as string, { content: 'chunk-2' } as any, undefined, {
      contentMirror: true
    })
    expect(result.ok).toBe(true)
    expect(result).not.toHaveProperty('effects')
    expect(() => validateChatDbResult('chatdb:update-single-block', result)).not.toThrow()
    expect(blockContent(agg, topicId, blk.id as string)).toBe('chunk-2')
  })

  it('updateBlocks mirror fails closed with zero effects on terminal pre-state', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'success', content: 'final' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const committed = okValue<{ blocks: Record<string, unknown>[] }>(agg.fetchMessages(topicId) as any).blocks.find(
      (b) => b.id === blk.id
    )
    const result = agg.updateBlocks([{ ...(committed as object), content: 'sneaky' } as any], undefined, {
      contentMirror: true
    })
    expect(result.ok).toBe(false)
    expect(result).not.toHaveProperty('effects')
    expect(blockContent(agg, topicId, blk.id as string)).toBe('final')
  })

  it('updateBlocks mirror fails closed with zero effects on a type change', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const committed = okValue<{ blocks: Record<string, unknown>[] }>(agg.fetchMessages(topicId) as any).blocks.find(
      (b) => b.id === blk.id
    )
    const result = agg.updateBlocks(
      [{ ...(committed as object), type: 'file', content: 'chunk-2' } as any],
      undefined,
      { contentMirror: true }
    )
    expect(result.ok).toBe(false)
    expect(result).not.toHaveProperty('effects')
    expect(blockType(agg, topicId, blk.id as string)).toBe('main_text')
    expect(blockContent(agg, topicId, blk.id as string)).toBe('chunk-1')
  })

  it('updateSingleBlock mirror fails closed with zero effects on a terminal status patch', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const result = agg.updateSingleBlock(blk.id as string, { status: 'success' } as any, undefined, {
      contentMirror: true
    })
    expect(result.ok).toBe(false)
    expect(result).not.toHaveProperty('effects')
    expect(blockContent(agg, topicId, blk.id as string)).toBe('chunk-1')
  })

  it('updateBlocks mirror fails closed with zero effects on an attachment type', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'file', {
      status: 'streaming',
      content: null,
      file: { id: 'f-1', name: 'a.pdf', path: '/a.pdf', type: 'application/pdf' }
    })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const committed = okValue<{ blocks: Record<string, unknown>[] }>(agg.fetchMessages(topicId) as any).blocks.find(
      (b) => b.id === blk.id
    )
    const result = agg.updateBlocks([{ ...(committed as object), content: 'text?' } as any], undefined, {
      contentMirror: true
    })
    expect(result.ok).toBe(false)
    expect(result).not.toHaveProperty('effects')
  })

  // =========================================================================
  // Ordinary block writes still stamp (control)
  // =========================================================================

  it('ordinary updateBlocks stamps closure only for a text write', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string)
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const result = agg.updateBlocks([{ ...blk, content: 'Updated' }] as any)
    expect(result.ok).toBe(true)
    if (!isSuccess(result)) throw new Error('expected success')
    expect(result.effects?.closure).toEqual({ scope: 'topics', topicIds: [topicId] })
    expect(result.effects).not.toHaveProperty('navigation')
    expect(() => validateChatDbResult('chatdb:update-blocks', result)).not.toThrow()
  })

  it('ordinary updateBlocks stamps closure+navigation when attachment state moves', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'file', {
      file: { id: 'f-2', name: 'b.pdf', path: '/b.pdf', type: 'application/pdf' }
    })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const result = agg.updateBlocks([{ ...blk, content: 'caption' }] as any)
    expect(result.ok).toBe(true)
    if (!isSuccess(result)) throw new Error('expected success')
    expect(result.effects?.closure).toEqual({ scope: 'topics', topicIds: [topicId] })
    expect(result.effects?.navigation).toEqual({ scope: 'topics', topicIds: [topicId] })
    expect(() => validateChatDbResult('chatdb:update-blocks', result)).not.toThrow()
  })

  it('updateSingleBlock on a missing block is a no-op with no effects', () => {
    const result = agg.updateSingleBlock('nonexistent', { content: 'x' } as any)
    expect(result.ok).toBe(true)
    expect(result).not.toHaveProperty('effects')
    expect(() => validateChatDbResult('chatdb:update-single-block', result)).not.toThrow()
  })

  it('ordinary updateSingleBlock stamps closure for a text-only write', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    const result = agg.updateSingleBlock(blk.id as string, { content: 'chunk-2' } as any)
    expect(result.ok).toBe(true)
    if (!isSuccess(result)) throw new Error('expected success')
    expect(result.effects?.closure).toEqual({ scope: 'topics', topicIds: [topicId] })
    expect(result.effects).not.toHaveProperty('navigation')
    expect(result.effects).not.toHaveProperty('structure')
    expect(() => validateChatDbResult('chatdb:update-single-block', result)).not.toThrow()
  })

  it('updateBlocks mirror rejects reparenting with zero writes and zero effects', () => {
    const topicId = `t-${uid()}`
    const source = makeMessageJson(topicId)
    const destination = makeMessageJson(topicId)
    const blk = makeBlockJson(source.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, source as any, [blk as any]).ok).toBe(true)
    expect(agg.appendMessage(topicId, destination as any, []).ok).toBe(true)
    const committed = okValue<{ blocks: Record<string, unknown>[] }>(agg.fetchMessages(topicId) as any).blocks.find(
      (b) => b.id === blk.id
    )

    const result = agg.updateBlocks(
      [{ ...(committed as object), messageId: destination.id, content: 'chunk-2' } as any],
      undefined,
      { contentMirror: true }
    )
    expect(result.ok).toBe(false)
    expect(result).not.toHaveProperty('effects')
    const fetched = okValue<{ blocks: Array<{ id: string; messageId: string; content: string | null }> }>(
      agg.fetchMessages(topicId) as any
    )
    expect(fetched.blocks.find((b) => b.id === blk.id)).toMatchObject({ messageId: source.id, content: 'chunk-1' })
  })

  // =========================================================================
  // Optional-sets segment channels: no-op omits, real write stamps structure
  // =========================================================================

  it('deleteSegment on a missing row is a no-op with no effects', () => {
    const result = agg.deleteSegment({ segmentId: 'seg-missing', branchId: null })
    expect(result.ok).toBe(true)
    expect(result).not.toHaveProperty('effects')
    expect(() => validateChatDbResult('chatdb:delete-segment', result)).not.toThrow()
  })

  it('deleteSegment on a real row stamps structure', () => {
    const topicId = `t-${uid()}`
    const m1 = makeMessageJson(topicId)
    expect(agg.appendMessage(topicId, m1 as any, []).ok).toBe(true)
    const segId = `seg-${uid()}`
    expect(
      agg.upsertSegment({ segmentId: segId, topicId, name: 's', messageIds: [m1.id as string], branchId: null }).ok
    ).toBe(true)

    const result = agg.deleteSegment({ segmentId: segId, branchId: null })
    expect(result.ok).toBe(true)
    if (!isSuccess(result)) throw new Error('expected success')
    expect(result.effects?.structure).toEqual({ scope: 'topics', topicIds: [topicId] })
    expect(result.effects).not.toHaveProperty('closure')
    expect(() => validateChatDbResult('chatdb:delete-segment', result)).not.toThrow()
  })

  it('replaceSegmentMembership on a missing row fails closed with zero effects', () => {
    const result = agg.replaceSegmentMembership({ segmentId: 'seg-missing', messageIds: [], branchId: null })
    expect(result.ok).toBe(false)
    expect(result).not.toHaveProperty('effects')
  })

  it('replaceSegmentMembership on a real row stamps structure', () => {
    const topicId = `t-${uid()}`
    const m1 = makeMessageJson(topicId)
    const m2 = makeMessageJson(topicId)
    expect(agg.appendMessage(topicId, m1 as any, []).ok).toBe(true)
    expect(agg.appendMessage(topicId, m2 as any, []).ok).toBe(true)
    const segId = `seg-${uid()}`
    expect(
      agg.upsertSegment({
        segmentId: segId,
        topicId,
        name: 's',
        messageIds: [m1.id as string, m2.id as string],
        branchId: null
      }).ok
    ).toBe(true)

    const result = agg.replaceSegmentMembership({
      segmentId: segId,
      messageIds: [m2.id as string],
      branchId: null
    })
    expect(result.ok).toBe(true)
    if (!isSuccess(result)) throw new Error('expected success')
    expect(result.effects?.structure).toEqual({ scope: 'topics', topicIds: [topicId] })
    expect(() => validateChatDbResult('chatdb:replace-segment-membership', result)).not.toThrow()
  })

  it('contentMirror:false remains an ordinary write and stamps closure', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)
    const committed = okValue<{ blocks: Record<string, unknown>[] }>(agg.fetchMessages(topicId) as any).blocks.find(
      (b) => b.id === blk.id
    )

    const result = agg.updateBlocks([{ ...(committed as object), content: 'chunk-2' } as any], undefined, {
      contentMirror: false
    })
    expect(result.ok).toBe(true)
    if (!isSuccess(result)) throw new Error('expected success')
    expect(result.effects?.closure).toEqual({ scope: 'topics', topicIds: [topicId] })
    expect(result.effects).not.toHaveProperty('navigation')
  })

  it('ordinary updateMessage stamps closure+navigation while an empty patch stamps nothing', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    expect(agg.appendMessage(topicId, msg as any, []).ok).toBe(true)

    const ordinary = agg.updateMessage(topicId, msg.id as string, { content: 'Edited' } as any)
    expect(ordinary.ok).toBe(true)
    if (!isSuccess(ordinary)) throw new Error('expected success')
    expect(ordinary.effects).toEqual({
      closure: { scope: 'topics', topicIds: [topicId] },
      navigation: { scope: 'topics', topicIds: [topicId] }
    })
    expect(() => validateChatDbResult('chatdb:update-message', ordinary)).not.toThrow()

    const empty = agg.updateMessage(topicId, msg.id as string, {} as any)
    expect(empty.ok).toBe(true)
    expect(empty).not.toHaveProperty('effects')
    expect(() => validateChatDbResult('chatdb:update-message', empty)).not.toThrow()
  })

  it('pure topic metadata writes carry no projection effects', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    expect(agg.appendMessage(topicId, msg as any, []).ok).toBe(true)

    const renamed = agg.updateTopicMetadata(topicId, 'Renamed')
    expect(renamed.ok).toBe(true)
    expect(renamed).not.toHaveProperty('effects')
    expect(() => validateChatDbResult('chatdb:update-topic-metadata', renamed)).not.toThrow()

    const pinned = agg.updateTopicMetadata(topicId, undefined, true)
    expect(pinned.ok).toBe(true)
    expect(pinned).not.toHaveProperty('effects')
  })

  // =========================================================================
  // Mirror writes never depend on the pre-transaction reference read
  // =========================================================================

  it('mirror updateBlocks persists with no effects when the reference read fails', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)
    const committed = okValue<{ blocks: Record<string, unknown>[] }>(agg.fetchMessages(topicId) as any).blocks.find(
      (b) => b.id === blk.id
    )

    // A mirror write carries no effects, so the affected-topic reference union
    // (which fails closed) must not be read at all.
    agg.listReferenceTargets = (() => ({ ok: false, error: new Error('ref read down') })) as never

    const result = agg.updateBlocks([{ ...(committed as object), content: 'chunk-2' } as any], undefined, {
      contentMirror: true
    })
    expect(result.ok).toBe(true)
    expect(result).not.toHaveProperty('effects')
    expect(blockContent(agg, topicId, blk.id as string)).toBe('chunk-2')
  })

  it('mirror updateSingleBlock persists with no effects when the reference read fails', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)

    agg.listReferenceTargets = (() => ({ ok: false, error: new Error('ref read down') })) as never

    const result = agg.updateSingleBlock(blk.id as string, { content: 'chunk-2' } as any, undefined, {
      contentMirror: true
    })
    expect(result.ok).toBe(true)
    expect(result).not.toHaveProperty('effects')
    expect(blockContent(agg, topicId, blk.id as string)).toBe('chunk-2')
  })

  it('ordinary block writes still fail closed with zero writes when the reference read fails', () => {
    const topicId = `t-${uid()}`
    const msg = makeMessageJson(topicId)
    const blk = makeBlockJson(msg.id as string, 'main_text', { status: 'streaming', content: 'chunk-1' })
    expect(agg.appendMessage(topicId, msg as any, [blk as any]).ok).toBe(true)
    const committed = okValue<{ blocks: Record<string, unknown>[] }>(agg.fetchMessages(topicId) as any).blocks.find(
      (b) => b.id === blk.id
    )

    agg.listReferenceTargets = (() => ({ ok: false, error: new Error('ref read down') })) as never

    const blocksResult = agg.updateBlocks([{ ...(committed as object), content: 'chunk-2' } as any])
    expect(blocksResult.ok).toBe(false)
    expect(blocksResult).not.toHaveProperty('effects')
    expect(blockContent(agg, topicId, blk.id as string)).toBe('chunk-1')

    const singleResult = agg.updateSingleBlock(blk.id as string, { content: 'chunk-3' } as any)
    expect(singleResult.ok).toBe(false)
    expect(singleResult).not.toHaveProperty('effects')
    expect(blockContent(agg, topicId, blk.id as string)).toBe('chunk-1')
  })
})
