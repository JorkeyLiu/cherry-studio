/**
 * Resend-attempt TEMP authority (latest Main-accepted generation wins).
 *
 * Real better-sqlite3, no repository mocks. Proves, against actual authority
 * rows after each call:
 *   - all three issuance paths mint mappings with strictly increasing
 *     attemptRevision on one attemptEpoch; the latest reset supersedes;
 *   - all six carrier entrances accept the current attempt and reject a
 *     stale one with SUPERSEDED_ERROR, zero writes on rejection;
 *   - mixed batches reject atomically (no partial writes);
 *   - unknown attempt and attempt/message mismatch fail closed;
 *   - a rolled-back reset restores the previous authority and counter;
 *   - delete/recreate of the same id never inherits, revision never rewinds;
 *   - a second service instance over the same connection shares authority,
 *     a different connection/DB never inherits it;
 *   - initial append/insert mint only for genuinely created assistants;
 *   - ordinary no-carrier writes remain accepted everywhere.
 */
import * as realFs from 'node:fs'
import * as realOs from 'node:os'
import * as realPath from 'node:path'

import { isSuccess } from '@shared/chatDb'
import Database from 'better-sqlite3'
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:os')
vi.unmock('node:path')
vi.unmock('node:crypto')
vi.mock('@main/config', () => ({ DATA_PATH: '/mock/data' }))
const { mockCleanTopic } = vi.hoisted(() => ({ mockCleanTopic: vi.fn() }))
vi.mock('../../SpanCacheService', () => ({ spanCacheService: { cleanTopic: mockCleanTopic } }))

import { ChatDbAggregateService } from '../ChatDbAggregateService'
import { runMigrations } from '../migration'
import * as schema from '../schema'

function makeTempDir(): string {
  return realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'chatdb-attempt-'))
}
function rmrf(dir: string): void {
  realFs.rmSync(dir, { recursive: true, force: true })
}
let counter = 0
function uid(): string {
  return `s${++counter}-${Date.now()}`
}
function okValue<T>(r: { ok: boolean; value?: T; error?: unknown }): T {
  if (!isSuccess(r as never))
    throw new Error(`Expected success: ${JSON.stringify((r as never as { error?: unknown }).error)}`)
  return (r as never as { value: T }).value
}
function supersededReason(r: { ok: boolean; error?: unknown }): string {
  expect(r.ok).toBe(false)
  const e = (r as never as { error: { code: string; retryable: boolean; details?: { reason?: string } } }).error
  expect(e.code).toBe('SUPERSEDED_ERROR')
  expect(e.retryable).toBe(false)
  return String(e.details?.reason)
}
const MODEL_A = { id: 'model-a', provider: 'p', name: 'A', group: 'g' }

function userMsg(topicId: string, id: string) {
  return {
    id,
    topicId,
    role: 'user',
    status: 'success',
    createdAt: new Date().toISOString(),
    blocks: []
  }
}
function asstMsg(topicId: string, id: string, askId: string) {
  return {
    id,
    topicId,
    role: 'assistant',
    assistantId: 'as-1',
    askId,
    status: 'success',
    createdAt: new Date().toISOString(),
    model: MODEL_A as never,
    modelId: 'model-a',
    blocks: []
  }
}
function blk(messageId: string, id: string, content?: string) {
  return {
    id,
    messageId,
    type: 'main_text',
    content: content ?? `c-${id}`,
    status: 'success',
    createdAt: new Date().toISOString()
  }
}

describe('resend attempt authority', () => {
  let tmpDir: string
  let sqlite: Database.Database
  let db: BetterSQLite3Database<typeof schema>
  let agg: ChatDbAggregateService
  beforeEach(() => {
    tmpDir = makeTempDir()
    sqlite = new Database(realPath.join(tmpDir, 't.db'))
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('foreign_keys = ON')
    db = drizzle(sqlite, { schema })
    runMigrations(db, sqlite)
    // Deliberately no sqlite arg: authority must resolve via the raw $client.
    agg = new ChatDbAggregateService(db)
    mockCleanTopic.mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => {
    try {
      sqlite.close()
    } catch {}
    rmrf(tmpDir)
  })

  /** Seed u1 + a1(ba1) + a2(ba2); return a1's initial minted attempt. */
  function seed(service: ChatDbAggregateService = agg) {
    const t = `t-${uid()}`
    service.ensureTopic(t, 'as-1')
    const userAck = okValue(service.appendMessage(t, userMsg(t, 'u1') as never, [blk('u1', 'bu1') as never]))
    const a1Ack = okValue(service.appendMessage(t, asstMsg(t, 'a1', 'u1') as never, [blk('a1', 'ba1') as never]))
    const a2Ack = okValue(service.appendMessage(t, asstMsg(t, 'a2', 'u1') as never, [blk('a2', 'ba2') as never]))
    return { t, userAck, a1Ack, a2Ack }
  }

  function blockContent(topicId: string, blockId: string, service: ChatDbAggregateService = agg): unknown {
    const fetched = okValue(service.fetchMessages(topicId))
    const row = (fetched.blocks as Record<string, unknown>[]).find((b) => b.id === blockId)
    return row?.content
  }

  function regenerate(service: ChatDbAggregateService, t: string, mid: string) {
    const v = okValue(service.regenerateAssistantMessage(t, mid, 'as-1', MODEL_A as never))
    expect(v.attempts).toHaveLength(1)
    return v.attempts[0]
  }

  it('initial append mints only for genuinely created assistants, usable as carrier', () => {
    const { t, userAck, a1Ack } = seed()
    expect('attempt' in userAck).toBe(false)
    expect(a1Ack.attempt).toBeDefined()
    expect(a1Ack.attempt?.messageId).toBe('a1')
    expect(a1Ack.attempt?.attemptRevision).toBeGreaterThanOrEqual(1)
    expect(Number.isSafeInteger(a1Ack.attempt?.attemptRevision)).toBe(true)
    expect(typeof a1Ack.attempt?.attemptEpoch).toBe('string')
    expect(a1Ack.attempt?.attemptEpoch.length).toBeGreaterThan(0)
    // Patching the same assistant id back in mints nothing.
    const patchAck = okValue(agg.appendMessage(t, asstMsg(t, 'a1', 'u1') as never, []))
    expect('attempt' in patchAck).toBe(false)
    // The minted initial attempt authorizes a carrier write.
    const w = agg.updateSingleBlock('ba1', { content: 'initial-ok' } as never, undefined, {
      resendAttemptId: a1Ack.attempt!.attemptId
    })
    expect(w.ok).toBe(true)
    expect(blockContent(t, 'ba1')).toBe('initial-ok')
  })

  it('all three issuance paths share one epoch with strictly increasing revisions; latest wins', () => {
    const { t, a1Ack } = seed()
    const initial = a1Ack.attempt!
    const viaRegen = regenerate(agg, t, 'a1')
    const viaReset = okValue(
      agg.resetMessagesForResend(t, [{ message: { id: 'a1', status: 'pending', blocks: [] } as never, blocks: [] }], [])
    ).attempts[0]
    const viaResend = okValue(agg.resendUserMessages(t, 'u1', 'as-1', MODEL_A as never)).attempts.find(
      (a) => a.messageId === 'a1'
    )!
    const revisions = [
      initial.attemptRevision,
      viaRegen.attemptRevision,
      viaReset.attemptRevision,
      viaResend.attemptRevision
    ]
    for (let i = 1; i < revisions.length; i++) expect(revisions[i]).toBeGreaterThan(revisions[i - 1])
    expect(new Set([initial, viaRegen, viaReset, viaResend].map((a) => a.attemptEpoch)).size).toBe(1)
    // Every earlier generation is superseded; only the latest writes.
    for (const stale of [initial, viaRegen, viaReset]) {
      const r = agg.updateMessage(t, 'a1', { content: `stale-${stale.attemptRevision}` } as never, {
        resendAttemptId: stale.attemptId
      })
      expect(supersededReason(r)).toBe('superseded')
    }
    const ok = agg.updateMessage(t, 'a1', { content: 'latest' } as never, { resendAttemptId: viaResend.attemptId })
    expect(ok.ok).toBe(true)
  })

  it('all six carrier entrances accept current and reject stale with zero writes', () => {
    const { t } = seed()
    const stale = regenerate(agg, t, 'a1')
    const current = regenerate(agg, t, 'a1')
    const withStale = { resendAttemptId: stale.attemptId }
    const withCurrent = { resendAttemptId: current.attemptId }

    // 1. appendMessage on the existing row
    expect(
      supersededReason(agg.appendMessage(t, asstMsg(t, 'a1', 'u1') as never, [], undefined, undefined, withStale))
    ).toBe('superseded')
    expect(agg.appendMessage(t, asstMsg(t, 'a1', 'u1') as never, [], undefined, undefined, withCurrent).ok).toBe(true)

    // 2. updateMessage (including the empty-patch carrier path)
    expect(supersededReason(agg.updateMessage(t, 'a1', { content: 'nope' } as never, withStale))).toBe('superseded')
    expect(supersededReason(agg.updateMessage(t, 'a1', {} as never, withStale))).toBe('superseded')
    expect(agg.updateMessage(t, 'a1', { content: 'yes' } as never, withCurrent).ok).toBe(true)

    // 3. updateMessageAndBlocks
    const umbMsg = { ...asstMsg(t, 'a1', 'u1'), content: 'umb-nope' }
    expect(supersededReason(agg.updateMessageAndBlocks(t, umbMsg as never, [], [], withStale))).toBe('superseded')
    expect(agg.updateMessageAndBlocks(t, umbMsg as never, [], [], withCurrent).ok).toBe(true)

    // 4. updateBlocks
    expect(supersededReason(agg.updateBlocks([blk('a1', 'ba1', 'nope') as never], undefined, withStale))).toBe(
      'superseded'
    )
    expect(blockContent(t, 'ba1')).not.toBe('nope')
    expect(agg.updateBlocks([blk('a1', 'ba1', 'yes-blocks') as never], undefined, withCurrent).ok).toBe(true)
    expect(blockContent(t, 'ba1')).toBe('yes-blocks')

    // 5. updateSingleBlock
    expect(supersededReason(agg.updateSingleBlock('ba1', { content: 'nope' } as never, undefined, withStale))).toBe(
      'superseded'
    )
    expect(agg.updateSingleBlock('ba1', { content: 'yes-single' } as never, undefined, withCurrent).ok).toBe(true)
    expect(blockContent(t, 'ba1')).toBe('yes-single')

    // 6. bulkAddBlocks
    expect(supersededReason(agg.bulkAddBlocks([blk('a1', 'bx1') as never], withStale))).toBe('superseded')
    expect(blockContent(t, 'bx1')).toBeUndefined()
    expect(agg.bulkAddBlocks([blk('a1', 'bx1') as never], withCurrent).ok).toBe(true)
    expect(blockContent(t, 'bx1')).toBe('c-bx1')
  })

  it('conditional usage write obeys the carrier', () => {
    const { t } = seed()
    const resetFor = (content: string) =>
      okValue(agg.resetMessagesForResend(t, [{ message: { id: 'u1', content, blocks: [] } as never, blocks: [] }], []))
        .attempts[0]
    const stale = resetFor('prompt-v1')
    const current = resetFor('prompt-v2')
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    // Source snapshot must match authority blocks for the accepted path.
    const fetched = okValue(agg.fetchMessages(t))
    const bu1 = (fetched.blocks as Record<string, unknown>[]).find((b) => b.id === 'bu1')
    const source = { textContents: [String(bu1?.content ?? '')], fileIds: [] }
    const rejected = agg.updateMessage(t, 'u1', { usage } as never, {
      usageCondition: source,
      resendAttemptId: stale.attemptId
    })
    expect(supersededReason(rejected)).toBe('superseded')
    const accepted = agg.updateMessage(t, 'u1', { usage } as never, {
      usageCondition: source,
      resendAttemptId: current.attemptId
    })
    expect(accepted.ok).toBe(true)
  })

  it('mixed batch rejects atomically: no partial writes', () => {
    const { t } = seed()
    const a1Current = regenerate(agg, t, 'a1')
    regenerate(agg, t, 'a2')
    // Regenerate removed the blocks; restore them with ordinary writes.
    expect(agg.updateBlocks([blk('a1', 'ba1') as never, blk('a2', 'ba2') as never]).ok).toBe(true)
    const mixed = agg.updateBlocks(
      [blk('a1', 'ba1', 'mixed-a1') as never, blk('a2', 'ba2', 'mixed-a2') as never],
      undefined,
      { resendAttemptId: a1Current.attemptId }
    )
    // a1 accepts the carrier, a2 has a different current attempt -> superseded.
    expect(supersededReason(mixed)).toBe('superseded')
    expect(blockContent(t, 'ba1')).toBe('c-ba1')
    expect(blockContent(t, 'ba2')).toBe('c-ba2')
    // Mixed bulkAdd likewise writes nothing.
    const mixedBulk = agg.bulkAddBlocks([blk('a1', 'mx1') as never, blk('a2', 'mx2') as never], {
      resendAttemptId: a1Current.attemptId
    })
    expect(supersededReason(mixedBulk)).toBe('superseded')
    expect(blockContent(t, 'mx1')).toBeUndefined()
    expect(blockContent(t, 'mx2')).toBeUndefined()
  })

  it('unknown attempt and attempt/message mismatch fail closed', () => {
    const { t } = seed()
    const a1Current = regenerate(agg, t, 'a1')
    expect(
      supersededReason(agg.updateMessage(t, 'a1', { content: 'x' } as never, { resendAttemptId: 'never-issued' }))
    ).toBe('superseded')
    // Unknown attempt on a target with no authority row: unknown-attempt.
    expect(
      supersededReason(agg.updateMessage(t, 'u1', { content: 'x' } as never, { resendAttemptId: 'never-issued' }))
    ).toBe('unknown-attempt')
    // u1 has no authority row: an attempt issued for a1 presented for u1 mismatches.
    expect(
      supersededReason(agg.updateMessage(t, 'u1', { content: 'x' } as never, { resendAttemptId: a1Current.attemptId }))
    ).toBe('attempt-message-mismatch')
    // A brand-new row presented with any caller carrier rejects (no bootstrap).
    expect(
      supersededReason(
        agg.appendMessage(t, asstMsg(t, 'a9', 'u1') as never, [], undefined, undefined, {
          resendAttemptId: a1Current.attemptId
        })
      )
    ).toBe('attempt-message-mismatch')
  })

  it('empty-target carrier writes: known attempt passes as no-op, unknown rejects', () => {
    const { t } = seed()
    const current = regenerate(agg, t, 'a1')
    expect(agg.updateBlocks([], undefined, { resendAttemptId: current.attemptId }).ok).toBe(true)
    expect(supersededReason(agg.updateBlocks([], undefined, { resendAttemptId: 'never-issued' }))).toBe(
      'unknown-attempt'
    )
    expect(
      agg.updateSingleBlock('missing-block', { content: 'x' } as never, undefined, {
        resendAttemptId: current.attemptId
      }).ok
    ).toBe(true)
    expect(
      supersededReason(
        agg.updateSingleBlock('missing-block', { content: 'x' } as never, undefined, {
          resendAttemptId: 'never-issued'
        })
      )
    ).toBe('unknown-attempt')
  })

  it('rolled-back reset restores previous authority and the monotonic counter', () => {
    const { t } = seed()
    const current = regenerate(agg, t, 'a1')
    const failed = agg.resetMessagesForResend(
      t,
      [
        { message: { id: 'a1', status: 'pending', blocks: [] } as never, blocks: [] },
        { message: { status: 'pending', blocks: [] } as never, blocks: [] }
      ],
      []
    )
    expect(failed.ok).toBe(false)
    // Previous generation still current after the rollback (regenerate had
    // removed ba1, so prove it with a carrier upsert of the same block id)...
    expect(
      agg.updateBlocks([blk('a1', 'ba1', 'still-current') as never], undefined, {
        resendAttemptId: current.attemptId
      }).ok
    ).toBe(true)
    expect(blockContent(t, 'ba1')).toBe('still-current')
    // ...and the counter rolled back too: next revision continues exactly.
    const next = regenerate(agg, t, 'a1')
    expect(next.attemptRevision).toBe(current.attemptRevision + 1)
    expect(next.attemptEpoch).toBe(current.attemptEpoch)
  })

  it('delete/recreate never inherits and revision never rewinds', () => {
    const { t } = seed()
    const current = regenerate(agg, t, 'a1')
    expect(agg.deleteMessage(t, 'a1').ok).toBe(true)
    // Authority row removed by the TEMP delete trigger: old attempt is unknown.
    expect(
      supersededReason(agg.updateMessage(t, 'a1', { content: 'x' } as never, { resendAttemptId: current.attemptId }))
    ).toBe('unknown-attempt')
    // Recreate same id: fresh initial mint, strictly greater revision.
    const ack = okValue(agg.appendMessage(t, asstMsg(t, 'a1', 'u1') as never, [blk('a1', 'ba1') as never]))
    expect(ack.attempt).toBeDefined()
    expect(ack.attempt!.attemptRevision).toBeGreaterThan(current.attemptRevision)
    expect(ack.attempt!.attemptEpoch).toBe(current.attemptEpoch)
    // Old generation stays rejected (now superseded by the recreated mint).
    expect(
      supersededReason(agg.updateMessage(t, 'a1', { content: 'x' } as never, { resendAttemptId: current.attemptId }))
    ).toBe('superseded')
  })

  it('service recreation over the same connection shares authority; a different connection does not', () => {
    const { t } = seed()
    const current = regenerate(agg, t, 'a1')
    const agg2 = new ChatDbAggregateService(db)
    expect(
      agg2.updateSingleBlock('ba1', { content: 'via-second-instance' } as never, undefined, {
        resendAttemptId: current.attemptId
      }).ok
    ).toBe(true)
    const viaSecond = regenerate(agg2, t, 'a1')
    expect(viaSecond.attemptRevision).toBeGreaterThan(current.attemptRevision)
    expect(viaSecond.attemptEpoch).toBe(current.attemptEpoch)
    // The first instance now sees the second instance's generation as current.
    expect(
      supersededReason(agg.updateMessage(t, 'a1', { content: 'x' } as never, { resendAttemptId: current.attemptId }))
    ).toBe('superseded')

    // Different connection/DB: no inheritance, different epoch.
    const tmp2 = makeTempDir()
    const sqlite2 = new Database(realPath.join(tmp2, 't2.db'))
    try {
      sqlite2.pragma('foreign_keys = ON')
      const db2 = drizzle(sqlite2, { schema })
      runMigrations(db2, sqlite2)
      const agg3 = new ChatDbAggregateService(db2)
      const seeded2 = seed(agg3)
      expect(
        supersededReason(
          agg3.updateMessage(seeded2.t, 'u1', { content: 'x' } as never, { resendAttemptId: viaSecond.attemptId })
        )
      ).toBe('unknown-attempt')
      const foreign = regenerate(agg3, seeded2.t, 'a1')
      expect(foreign.attemptEpoch).not.toBe(viaSecond.attemptEpoch)
      expect(
        supersededReason(
          agg3.updateMessage(seeded2.t, 'a1', { content: 'x' } as never, { resendAttemptId: viaSecond.attemptId })
        )
      ).toBe('superseded')
    } finally {
      try {
        sqlite2.close()
      } catch {}
      rmrf(tmp2)
    }
  })

  it('insertMessagesAfterAnchor mints for genuinely inserted assistants only, in order', () => {
    const { t } = seed()
    const inserted = okValue(
      agg.insertMessagesAfterAnchor(t, 'a1', [
        { message: asstMsg(t, 'a3', 'u1') as never, blocks: [blk('a3', 'ba3') as never] },
        { message: userMsg(t, 'u2') as never, blocks: [] },
        { message: asstMsg(t, 'a4', 'u1') as never, blocks: [blk('a4', 'ba4') as never] }
      ])
    )
    expect(inserted.attempts?.map((a) => a.messageId)).toEqual(['a3', 'a4'])
    expect(inserted.attempts![0].attemptRevision).toBeLessThan(inserted.attempts![1].attemptRevision)
    // Minted attempts authorize carrier writes.
    expect(
      agg.updateSingleBlock('ba3', { content: 'carrier-ok' } as never, undefined, {
        resendAttemptId: inserted.attempts![0].attemptId
      }).ok
    ).toBe(true)
    // Pure patch of a pre-existing row carries no attempts key.
    const patched = okValue(
      agg.insertMessagesAfterAnchor(t, 'a1', [{ message: asstMsg(t, 'a1', 'u1') as never, blocks: [] }])
    )
    expect('attempts' in patched).toBe(false)
    expect(patched.patchedMessageIds).toContain('a1')
    // Mixed patch + genuine insert: attempts only for the genuine insert.
    const mixed = okValue(
      agg.insertMessagesAfterAnchor(t, 'a1', [
        { message: asstMsg(t, 'a1', 'u1') as never, blocks: [] },
        { message: asstMsg(t, 'a5', 'u1') as never, blocks: [] }
      ])
    )
    expect(mixed.attempts?.map((a) => a.messageId)).toEqual(['a5'])
  })

  it('cross-parent upserts authorize the stored parent too (SUPERSEDED, zero writes)', () => {
    const { t } = seed()
    const a1Current = regenerate(agg, t, 'a1')
    regenerate(agg, t, 'a2')
    // Regenerate removed blocks/files; restore with ordinary writes.
    expect(agg.updateBlocks([blk('a1', 'ba1') as never, blk('a2', 'ba2') as never]).ok).toBe(true)
    const forA1 = { resendAttemptId: a1Current.attemptId }
    const storedParent = (blockId: string): unknown => {
      const fetched = okValue(agg.fetchMessages(t))
      return (fetched.blocks as Record<string, unknown>[]).find((b) => b.id === blockId)?.messageId
    }
    // updateBlocks: supplied parent a1 accepts, stored parent a2 does not.
    expect(supersededReason(agg.updateBlocks([blk('a1', 'ba2', 'cross') as never], undefined, forA1))).toBe(
      'superseded'
    )
    expect(blockContent(t, 'ba2')).toBe('c-ba2')
    expect(storedParent('ba2')).toBe('a2')
    // appendMessage: block ids are force-stamped to the appended message, so
    // only the stored-parent lookup can catch the cross-parent block.
    expect(
      supersededReason(
        agg.appendMessage(
          t,
          asstMsg(t, 'a1', 'u1') as never,
          [blk('a1', 'ba2', 'cross') as never],
          undefined,
          undefined,
          forA1
        )
      )
    ).toBe('superseded')
    expect(blockContent(t, 'ba2')).toBe('c-ba2')
    expect(storedParent('ba2')).toBe('a2')
    // updateMessageAndBlocks: same cross-parent upsert target.
    expect(
      supersededReason(
        agg.updateMessageAndBlocks(
          t,
          { ...asstMsg(t, 'a1', 'u1'), content: 'umb-cross' } as never,
          [blk('a1', 'ba2', 'cross') as never],
          [],
          forA1
        )
      )
    ).toBe('superseded')
    expect(blockContent(t, 'ba2')).toBe('c-ba2')
    expect(storedParent('ba2')).toBe('a2')
    // bulkAddBlocks: existing id under another parent supersedes, not conflict.
    expect(supersededReason(agg.bulkAddBlocks([blk('a1', 'ba2', 'cross') as never], forA1))).toBe('superseded')
    expect(blockContent(t, 'ba2')).toBe('c-ba2')
    expect(storedParent('ba2')).toBe('a2')
  })

  it('mixed UMB with delete parent under another attempt rejects with zero writes', () => {
    const { t } = seed()
    const a1Current = regenerate(agg, t, 'a1')
    regenerate(agg, t, 'a2')
    expect(agg.updateBlocks([blk('a1', 'ba1') as never, blk('a2', 'ba2') as never]).ok).toBe(true)
    // Upsert targets a1 (accepts), delete targets ba2 whose stored parent a2
    // does not accept a1Current -> whole UMB rejects atomically.
    const mixed = agg.updateMessageAndBlocks(
      t,
      { ...asstMsg(t, 'a1', 'u1'), content: 'should-not-persist' } as never,
      [blk('a1', 'ba1', 'should-not-persist') as never],
      ['ba2'],
      { resendAttemptId: a1Current.attemptId }
    )
    expect(supersededReason(mixed)).toBe('superseded')
    expect(blockContent(t, 'ba1')).toBe('c-ba1')
    // Delete did not apply either.
    expect(blockContent(t, 'ba2')).toBe('c-ba2')
    const fetched = okValue(agg.fetchMessages(t))
    const a1Row = (fetched.messages as Record<string, unknown>[]).find((m) => m.id === 'a1')
    expect(a1Row?.content).not.toBe('should-not-persist')
  })

  it('ordinary no-carrier writes remain accepted on every entrance', () => {
    const { t } = seed()
    regenerate(agg, t, 'a1')
    expect(agg.appendMessage(t, asstMsg(t, 'a1', 'u1') as never, []).ok).toBe(true)
    expect(agg.updateMessage(t, 'a1', { content: 'edit' } as never).ok).toBe(true)
    expect(agg.updateMessageAndBlocks(t, { ...asstMsg(t, 'a1', 'u1'), content: 'edit2' } as never, [], []).ok).toBe(
      true
    )
    expect(agg.updateBlocks([blk('a1', 'ba1', 'translate') as never]).ok).toBe(true)
    expect(agg.updateSingleBlock('ba1', { content: 'translate2' } as never).ok).toBe(true)
    expect(agg.bulkAddBlocks([blk('a1', 'bz1') as never]).ok).toBe(true)
    expect(blockContent(t, 'ba1')).toBe('translate2')
  })
})
