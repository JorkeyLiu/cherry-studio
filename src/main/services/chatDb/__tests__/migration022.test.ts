/**
 * Migration 022 — FTS5 external content over message_blocks_normalized.
 *
 * Covers:
 * - A real migration-004 generation database (all earlier keys applied, FTS
 *   content-bearing) upgrades to external content with the duplicated
 *   `_content` shadow gone.
 * - The (rowid, block_id, normalized_content) projection is preserved exactly,
 *   so search results and result ordering are unchanged.
 * - `sqlite_sequence` is seeded so later inserts continue the rowid sequence.
 * - The FTS5 rank-1 integrity-check and the full readonly restore gate pass on
 *   the migrated database.
 * - The external-content triggers keep the index in agreement through insert,
 *   content update, type transition, delete and FK cascade from messages.
 * - Index drift after migration is detected by rank-1 and is invisible to
 *   COUNT(*) and to the readonly gate (which is why the drift check belongs to
 *   the writable staged copy).
 * - A postflight failure rolls the whole migration back (schema and keys), and
 *   a later re-run succeeds.
 */

import * as realFs from 'node:fs'
import * as realOs from 'node:os'
import * as realPath from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:os')
vi.unmock('node:path')
vi.unmock('node:crypto')

vi.mock('@main/config', () => ({
  DATA_PATH: '/mock/data'
}))

import type Database from 'better-sqlite3'

import { ftsTableExists, runFtsRank1IntegrityCheck } from '../ftsIntegrity'
import {
  MESSAGE_BLOCKS_FTS_TABLE,
  MIGRATION_022_KEY,
  type MigrationEntry,
  MIGRATIONS,
  runMigrations
} from '../migration'
import { validateReadonlyChatDb } from '../readonlyDbValidation'
import { SearchRepository } from '../repository/SearchRepository'
import {
  applyMigrationsBefore,
  countRows,
  hasContentBearingShadow,
  openGenerationDb,
  PRE_EXTERNAL_CONTENT_STOP_KEY,
  purgeFtsPostings,
  readProjectionTriples,
  seedProjectionRows,
  wrapGenerationDb
} from './migrationGenerationFixtures'
import { generateCorpus, hybridSearchAll, likeSearch, QUERY_FIXTURES } from './searchTestCorpus'

function makeTempDir(): string {
  return realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'chatdb-migration022-'))
}

function rmrf(dir: string): void {
  realFs.rmSync(dir, { recursive: true, force: true })
}

describe('Migration 022 — FTS5 external content', () => {
  let tempDir: string
  let dbPath: string
  let sqlite: Database.Database

  beforeEach(() => {
    tempDir = makeTempDir()
    dbPath = realPath.join(tempDir, 'chat.db')
    sqlite = openGenerationDb(dbPath)
    applyMigrationsBefore(wrapGenerationDb(sqlite), sqlite, PRE_EXTERNAL_CONTENT_STOP_KEY)
    seedProjectionRows(sqlite)
  })

  afterEach(() => {
    sqlite?.close()
    rmrf(tempDir)
  })

  it('upgrades a migration-004 generation database to external content without the _content shadow', () => {
    // Fixture guard: the pre-state really is the 004 generation.
    expect(hasContentBearingShadow(sqlite)).toBe(true)
    expect(MIGRATIONS.at(-1)?.key).toBe(MIGRATION_022_KEY)

    const applied = runMigrations(wrapGenerationDb(sqlite), sqlite)

    expect(applied).toBe(1)
    expect(hasContentBearingShadow(sqlite)).toBe(false)
    const ddl = (
      sqlite
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get(MESSAGE_BLOCKS_FTS_TABLE) as {
        sql: string
      }
    ).sql
    expect(ddl).toContain("content='message_blocks_normalized'")
    expect(ddl).toContain("content_rowid='rowid'")
    expect(ddl).toContain("tokenize='trigram'")
  })

  it('preserves the projection triples and seeds the rowid sequence', () => {
    const before = readProjectionTriples(sqlite)
    expect(before.length).toBeGreaterThan(0)

    runMigrations(wrapGenerationDb(sqlite), sqlite)

    const after = readProjectionTriples(sqlite)
    expect(after).toEqual(before)

    // sqlite_sequence must carry the highest rowid so a later insert takes MAX+1
    // and its FTS document follows it.
    const maxRowid = before.at(-1)!.rowid
    const sequence = sqlite.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'message_blocks_normalized'`).get() as
      | { seq: number }
      | undefined
    expect(sequence?.seq).toBe(maxRowid)

    sqlite
      .prepare(
        `INSERT INTO message_blocks (id, message_id, type, content, sort_order) VALUES (?, ?, 'main_text', ?, ?)`
      )
      .run('blk-after-upgrade', 'msg-topic-1', 'fresh external content', 3)

    const inserted = sqlite
      .prepare(`SELECT rowid, block_id FROM message_blocks_normalized WHERE block_id = ?`)
      .get('blk-after-upgrade') as { rowid: number; block_id: string }
    expect(inserted.rowid).toBe(maxRowid + 1)

    const ftsRowids = sqlite
      .prepare(`SELECT rowid FROM ${MESSAGE_BLOCKS_FTS_TABLE} WHERE ${MESSAGE_BLOCKS_FTS_TABLE} MATCH ?`)
      .all('external') as Array<{ rowid: number }>
    expect(ftsRowids.map((r) => r.rowid)).toContain(inserted.rowid)
  })

  it('passes the rank-1 integrity check and the full restore gate after migrating', () => {
    runMigrations(wrapGenerationDb(sqlite), sqlite)

    // rank-1 needs a writable connection; the migrated file is the live file here.
    expect(() => runFtsRank1IntegrityCheck(sqlite, MESSAGE_BLOCKS_FTS_TABLE)).not.toThrow()

    sqlite.pragma('wal_checkpoint(TRUNCATE)')
    sqlite.close()
    const failure = validateReadonlyChatDb(dbPath, 2)
    sqlite = openGenerationDb(dbPath)
    expect(failure).toBeNull()
  })

  it('keeps search results identical to the LIKE baseline before and after the upgrade', () => {
    sqlite.exec(`DELETE FROM message_blocks`)
    sqlite.exec(`DELETE FROM messages`)
    sqlite.exec(`DELETE FROM topics`)
    generateCorpus(sqlite, 60)

    const searchRepoBefore = new SearchRepository(sqlite)
    const before = QUERY_FIXTURES.map((fixture) => ({
      name: fixture.name,
      baseline: likeSearch(sqlite, fixture.keywords, fixture.matchMode).map((row) => row.block_id),
      hybrid: hybridSearchAll(searchRepoBefore, fixture.keywords, fixture.matchMode)
    }))

    runMigrations(wrapGenerationDb(sqlite), sqlite)

    const searchRepoAfter = new SearchRepository(sqlite)
    for (const entry of before) {
      const fixture = QUERY_FIXTURES.find((f) => f.name === entry.name)!
      expect(entry.hybrid).toEqual(entry.baseline)
      expect(hybridSearchAll(searchRepoAfter, fixture.keywords, fixture.matchMode)).toEqual(entry.hybrid)
    }
  })

  it('maintains the index through insert, update, type transition, delete and FK cascade', () => {
    runMigrations(wrapGenerationDb(sqlite), sqlite)

    const assertAgreement = (): void => {
      expect(countRows(sqlite, MESSAGE_BLOCKS_FTS_TABLE)).toBe(countRows(sqlite, 'message_blocks_normalized'))
      expect(() => runFtsRank1IntegrityCheck(sqlite, MESSAGE_BLOCKS_FTS_TABLE)).not.toThrow()
    }

    assertAgreement()

    // Insert
    sqlite
      .prepare(
        `INSERT INTO messages (id, topic_id, role, content, created_at, sort_order) VALUES (?, 'topic-1', 'user', ?, ?, 1)`
      )
      .run('msg-2', 'body', '2026-01-01T00:00:02.000Z')
    const insertBlock = sqlite.prepare(
      `INSERT INTO message_blocks (id, message_id, type, content, sort_order) VALUES (?, 'msg-2', ?, ?, 0)`
    )
    insertBlock.run('blk-main-2', 'main_text', 'vector embedding pipeline')
    insertBlock.run('blk-think-2', 'thinking', 'planning steps')
    assertAgreement()

    // Content update
    sqlite
      .prepare(`UPDATE message_blocks SET content = ? WHERE id = ?`)
      .run('rewritten content about tensors', 'blk-main-2')
    assertAgreement()
    const matches = sqlite
      .prepare(`SELECT block_id FROM ${MESSAGE_BLOCKS_FTS_TABLE} WHERE ${MESSAGE_BLOCKS_FTS_TABLE} MATCH ?`)
      .all('tensors') as Array<{ block_id: string }>
    expect(matches.map((m) => m.block_id)).toEqual(['blk-main-2'])

    // Type transition main_text → file: the normalized row and its postings go away
    sqlite.prepare(`UPDATE message_blocks SET type = 'file' WHERE id = ?`).run('blk-main-2')
    assertAgreement()
    expect(
      sqlite.prepare(`SELECT COUNT(*) AS n FROM message_blocks_normalized WHERE block_id = ?`).get('blk-main-2')
    ).toEqual({ n: 0 })

    // Delete
    sqlite.prepare(`DELETE FROM message_blocks WHERE id = ?`).run('blk-think-2')
    assertAgreement()

    // FK cascade: deleting the message removes its blocks and their postings
    sqlite.prepare(`DELETE FROM messages WHERE id = ?`).run('msg-2')
    assertAgreement()
    expect(
      sqlite
        .prepare(`SELECT COUNT(*) AS n FROM message_blocks_normalized WHERE block_id IN ('blk-main-2','blk-think-2')`)
        .get()
    ).toEqual({ n: 0 })
  })

  it('detects post-migration index drift with rank-1 only', () => {
    runMigrations(wrapGenerationDb(sqlite), sqlite)
    const normalizedCount = countRows(sqlite, 'message_blocks_normalized')

    purgeFtsPostings(sqlite)

    // COUNT(*) on an external-content FTS table reads the content table, so it
    // still reports agreement, and the readonly gate cannot see postings either.
    expect(countRows(sqlite, MESSAGE_BLOCKS_FTS_TABLE)).toBe(normalizedCount)
    expect(() => runFtsRank1IntegrityCheck(sqlite, MESSAGE_BLOCKS_FTS_TABLE)).toThrow()

    sqlite.pragma('wal_checkpoint(TRUNCATE)')
    sqlite.close()
    const gateFailure = validateReadonlyChatDb(dbPath, 2)
    sqlite = openGenerationDb(dbPath)
    expect(gateFailure).toBeNull()
  })

  it('rolls back the whole migration on a postflight failure and applies cleanly on a later run', () => {
    const originalEntry: MigrationEntry = MIGRATIONS[MIGRATIONS.length - 1]
    const projectionBefore = readProjectionTriples(sqlite)

    try {
      // Corrupting step after the rebuild: remove every posting while the content
      // table stays intact, so the 022 postflight rank-1 check must fail.
      MIGRATIONS[MIGRATIONS.length - 1] = {
        ...originalEntry,
        sql: [
          ...originalEntry.sql,
          `INSERT INTO ${MESSAGE_BLOCKS_FTS_TABLE}(${MESSAGE_BLOCKS_FTS_TABLE}, rowid, block_id, normalized_content)
           SELECT 'delete', rowid, block_id, normalized_content FROM message_blocks_normalized`
        ]
      }

      expect(() => runMigrations(wrapGenerationDb(sqlite), sqlite)).toThrow()

      // Whole migration rolled back: keys, schema and projection intact.
      const recorded = sqlite
        .prepare(`SELECT COUNT(*) AS n FROM migration_state WHERE key = ?`)
        .get(MIGRATION_022_KEY) as { n: number }
      expect(recorded.n).toBe(0)
      expect(hasContentBearingShadow(sqlite)).toBe(true)
      expect(readProjectionTriples(sqlite)).toEqual(projectionBefore)
      expect(ftsTableExists(sqlite, MESSAGE_BLOCKS_FTS_TABLE)).toBe(true)
    } finally {
      MIGRATIONS[MIGRATIONS.length - 1] = originalEntry
    }

    // Re-run succeeds from the untouched pre-state.
    expect(runMigrations(wrapGenerationDb(sqlite), sqlite)).toBe(1)
    expect(hasContentBearingShadow(sqlite)).toBe(false)
    expect(() => runFtsRank1IntegrityCheck(sqlite, MESSAGE_BLOCKS_FTS_TABLE)).not.toThrow()
  })

  it('is idempotent after 022 is applied', () => {
    expect(runMigrations(wrapGenerationDb(sqlite), sqlite)).toBe(1)
    expect(runMigrations(wrapGenerationDb(sqlite), sqlite)).toBe(0)
  })
})
