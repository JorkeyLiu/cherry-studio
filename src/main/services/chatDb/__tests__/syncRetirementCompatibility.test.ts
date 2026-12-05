/**
 * Retirement of the multi-device sync migrations (005–014).
 *
 * - A fresh database must never create the sync tables or record the retired
 *   migration keys.
 * - An existing sync-era database (retired migration_state keys plus inert sync
 *   tables) must stay openable: chat data is preserved, the old tables are kept
 *   inert (never dropped) and readonly restore validation still passes.
 * - Compatibility is exact-key only: an unrelated unknown migration key or a
 *   missing core key is still refused by the readonly validator.
 */
import * as realFs from 'node:fs'
import * as realOs from 'node:os'
import * as realPath from 'node:path'

import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:os')
vi.unmock('node:path')
vi.unmock('node:crypto')
vi.mock('@main/config', () => ({ DATA_PATH: '/tmp' }))
vi.mock('../../SpanCacheService', () => ({
  spanCacheService: { cleanTopic: vi.fn().mockResolvedValue(undefined) }
}))

import { ChatDbAggregateService } from '../ChatDbAggregateService'
import { MIGRATIONS, runMigrations } from '../migration'
import { validateReadonlyChatDb } from '../readonlyDbValidation'
import * as schema from '../schema'

const RETIRED_SYNC_KEYS = [
  '005_sync_metadata',
  '006_sync_field_merge',
  '007_sync_pairing_trust',
  '008_sync_channel_reset',
  '009_sync_membership_clock',
  '010_sync_parent_order_frame',
  '011_sync_parent_order_frame_parent_id_unbounded',
  '012_sync_frame_high_water',
  '013_sync_stable_replace_register',
  '014_sync_resend_attempt'
] as const

/** Representative retired sync table (shape kept for inert-row preservation). */
const RETIRED_SYNC_OUTBOX_DDL = `CREATE TABLE IF NOT EXISTS sync_outbox (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  op TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT
)`

let tempDir: string
let sqlite: Database.Database | null = null

function dbPath(): string {
  return realPath.join(tempDir, 'chat.db')
}

function openDb(path: string): Database.Database {
  const s = new Database(path)
  s.pragma('journal_mode = WAL')
  s.pragma('foreign_keys = ON')
  return s
}

function tableNames(s: Database.Database): string[] {
  const rows = s.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
    name: string
  }>
  return rows.map((r) => r.name)
}

function migrationKeys(s: Database.Database): string[] {
  const rows = s.prepare('SELECT key FROM migration_state ORDER BY key').all() as Array<{ key: string }>
  return rows.map((r) => r.key)
}

/** Simulate an existing sync-era database: retired keys + inert sync tables/rows. */
function seedSyncEraResidue(s: Database.Database): void {
  const insertKey = s.prepare('INSERT OR REPLACE INTO migration_state (key, updated_at) VALUES (?, ?)')
  for (const key of RETIRED_SYNC_KEYS) insertKey.run(key, '2026-01-01T00:00:00.000Z')
  s.exec(RETIRED_SYNC_OUTBOX_DDL)
  s.prepare(
    'INSERT INTO sync_outbox (id, entity_type, op, entity_id, timestamp, device_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('op-1', 'message', 'upsert', 'm-1', 41, 'device-legacy', '{"entityId":"m-1"}', null)
}

function seedChatRows(s: Database.Database): void {
  s.prepare(`INSERT INTO topics (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(
    't-1',
    'Kept topic',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z'
  )
  s.prepare(
    `INSERT INTO messages (id, topic_id, role, content, status, sort_order, extra) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('m-1', 't-1', 'assistant', 'kept content', 'success', 0, null)
  s.prepare(
    `INSERT INTO message_blocks (id, message_id, type, content, sort_order, extra) VALUES (?, ?, ?, ?, ?, ?)`
  ).run('b-1', 'm-1', 'main_text', 'kept block', 0, null)
}

beforeEach(() => {
  tempDir = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'chatdb-sync-retirement-'))
  sqlite = null
})

afterEach(() => {
  try {
    sqlite?.close()
  } catch {}
  try {
    realFs.rmSync(tempDir, { recursive: true, force: true })
  } catch {}
})

it('fresh database creates no sync tables and records no retired sync keys', () => {
  const s = openDb(dbPath())
  sqlite = s
  const db = drizzle(s, { schema })
  const applied = runMigrations(db, s)
  expect(applied).toBe(MIGRATIONS.length)

  const names = tableNames(s)
  expect(names.filter((name) => name.startsWith('sync'))).toEqual([])

  const keys = migrationKeys(s)
  expect(keys).toEqual(MIGRATIONS.map((m) => m.key))
  expect(keys.filter((key) => RETIRED_SYNC_KEYS.includes(key as (typeof RETIRED_SYNC_KEYS)[number]))).toEqual([])
})

it('sync-era database opens, keeps chat data, keeps inert sync residue and passes readonly validation', () => {
  // Build a current fresh database, then simulate the sync-era residue an
  // older app version left behind in the same file.
  const s = openDb(dbPath())
  const db = drizzle(s, { schema })
  runMigrations(db, s)
  seedChatRows(s)
  seedSyncEraResidue(s)
  s.close()

  // Re-open exactly as the app does: migrations see every core key applied and
  // ignore the retired extras.
  const reopened = openDb(dbPath())
  sqlite = reopened
  const reopenedDb = drizzle(reopened, { schema })
  expect(runMigrations(reopenedDb, reopened)).toBe(0)

  // Never dropped, never rewritten: the retired key rows and their inert table
  // row survive verbatim.
  const keys = migrationKeys(reopened)
  for (const key of RETIRED_SYNC_KEYS) expect(keys).toContain(key)
  expect(tableNames(reopened)).toContain('sync_outbox')
  expect((reopened.prepare('SELECT COUNT(*) AS n FROM sync_outbox').get() as { n: number }).n).toBe(1)
  expect(
    (reopened.prepare(`SELECT entity_id FROM sync_outbox WHERE id = 'op-1'`).get() as { entity_id: string }).entity_id
  ).toBe('m-1')

  // Chat authority is intact and readable through the aggregate.
  const agg = new ChatDbAggregateService(reopenedDb as never, reopened)
  const fetched = agg.fetchMessages('t-1', null)
  expect(fetched.ok).toBe(true)
  if (fetched.ok) {
    expect(fetched.value.messages).toHaveLength(1)
    expect((fetched.value.messages[0] as { id?: string }).id).toBe('m-1')
  }

  // Same-era backup passes readonly restore validation.
  reopened.pragma('wal_checkpoint(TRUNCATE)')
  expect(validateReadonlyChatDb(dbPath(), 5)).toBeNull()
})

it('readonly validation still refuses an unrelated unknown migration key', () => {
  const s = openDb(dbPath())
  sqlite = s
  const db = drizzle(s, { schema })
  runMigrations(db, s)
  seedChatRows(s)
  s.prepare('INSERT INTO migration_state (key, updated_at) VALUES (?, ?)').run(
    '999_unrelated_foreign_migration',
    '2026-01-01T00:00:00.000Z'
  )
  s.pragma('wal_checkpoint(TRUNCATE)')

  expect(validateReadonlyChatDb(dbPath(), 5)).toEqual({ gate: 'migration', safeCode: 'MIGRATION_KEY_UNKNOWN' })
})

it('readonly validation still refuses a missing core migration key', () => {
  const s = openDb(dbPath())
  sqlite = s
  const db = drizzle(s, { schema })
  runMigrations(db, s)
  seedChatRows(s)
  s.prepare('DELETE FROM migration_state WHERE key = ?').run(MIGRATIONS[MIGRATIONS.length - 1].key)
  s.pragma('wal_checkpoint(TRUNCATE)')

  expect(validateReadonlyChatDb(dbPath(), 5)).toEqual({ gate: 'migration', safeCode: 'MIGRATION_KEY_MISSING' })
})
