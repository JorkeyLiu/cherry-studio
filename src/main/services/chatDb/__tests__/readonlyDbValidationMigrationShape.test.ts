/**
 * Readonly restore gate: key-bounded, shape-bounded acceptance of a predecessor
 * backup.
 *
 * A restore candidate may be one migration generation behind (currently the
 * pre-022 content-bearing FTS object). Accepting it is allowed only when the
 * database is in the exact pre-upgrade shape that pending key was written for:
 *
 * - pre-022 generation, 022 key absent  → accepted (it is upgraded at startup);
 * - pre-022 generation, 022 key present → rejected SHAPE_MISMATCH (the keys and
 *   the objects disagree, and the migration would never run again);
 * - post-022 generation, 022 key absent → rejected SHAPE_MISMATCH (the key is
 *   reported as missing but there is nothing for it to upgrade);
 * - any other missing key             → rejected MIGRATION_KEY_MISSING;
 * - any unknown key                    → rejected MIGRATION_KEY_UNKNOWN;
 * - fully migrated                     → accepted.
 *
 * The gate stays strictly readonly and no other key becomes tolerable.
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

import { MESSAGE_BLOCKS_NORMALIZED_TABLE, MIGRATION_022_KEY, MIGRATIONS } from '../migration'
import { validateReadonlyChatDb } from '../readonlyDbValidation'
import {
  applyMigrationsBefore,
  hasContentBearingShadow,
  openGenerationDb,
  PRE_EXTERNAL_CONTENT_STOP_KEY,
  seedProjectionRows,
  wrapGenerationDb
} from './migrationGenerationFixtures'

/** Stop key that never matches, i.e. "apply every registered migration". */
const APPLY_ALL_STOP_KEY = '__no_such_migration__'

/** Migration key immediately before the external-content migration. */
const PREVIOUS_MIGRATION_KEY = MIGRATIONS.at(-2)!.key

const SAMPLE_COUNT = 2

function makeTempDir(): string {
  return realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'chatdb-gate-shape-'))
}

function rmrf(dir: string): void {
  realFs.rmSync(dir, { recursive: true, force: true })
}

/**
 * Create a chat database in the stated generation, then checkpoint and close so
 * the readonly gate sees one sealed file.
 */
function buildChatDb(dbPath: string, options: { stopKey: string; mutate?: (sqlite: Database.Database) => void }): void {
  const sqlite = openGenerationDb(dbPath)
  try {
    applyMigrationsBefore(wrapGenerationDb(sqlite), sqlite, options.stopKey)
    seedProjectionRows(sqlite)
    options.mutate?.(sqlite)
    sqlite.pragma('wal_checkpoint(TRUNCATE)')
  } finally {
    sqlite.close()
  }
}

function deleteMigrationKey(sqlite: Database.Database, key: string): void {
  sqlite.prepare(`DELETE FROM migration_state WHERE key = ?`).run(key)
}

function insertMigrationKey(sqlite: Database.Database, key: string): void {
  sqlite
    .prepare(`INSERT INTO migration_state (key, value, updated_at) VALUES (?, ?, ?)`)
    .run(key, key, new Date().toISOString())
}

describe('readonly gate — migration key/shape coherence', () => {
  let tempDir: string
  let dbPath: string

  beforeEach(() => {
    tempDir = makeTempDir()
    dbPath = realPath.join(tempDir, 'chat.db')
  })

  afterEach(() => {
    rmrf(tempDir)
  })

  it('accepts a fully migrated database', () => {
    buildChatDb(dbPath, { stopKey: APPLY_ALL_STOP_KEY })

    expect(validateReadonlyChatDb(dbPath, SAMPLE_COUNT)).toBeNull()
  })

  it('accepts a pre-022 generation database whose 022 key is pending', () => {
    buildChatDb(dbPath, { stopKey: PRE_EXTERNAL_CONTENT_STOP_KEY })

    // Fixture guard: content-bearing generation, 022 not recorded.
    const sqlite = openGenerationDb(dbPath)
    expect(hasContentBearingShadow(sqlite)).toBe(true)
    expect(
      (
        sqlite.prepare(`SELECT COUNT(*) AS n FROM migration_state WHERE key = ?`).get(MIGRATION_022_KEY) as {
          n: number
        }
      ).n
    ).toBe(0)
    sqlite.close()

    expect(validateReadonlyChatDb(dbPath, SAMPLE_COUNT)).toBeNull()
  })

  it('rejects a pre-022 generation database that already records the 022 key', () => {
    buildChatDb(dbPath, {
      stopKey: PRE_EXTERNAL_CONTENT_STOP_KEY,
      mutate: (sqlite) => insertMigrationKey(sqlite, MIGRATION_022_KEY)
    })

    expect(validateReadonlyChatDb(dbPath, SAMPLE_COUNT)).toEqual({
      gate: 'migration',
      safeCode: 'MIGRATION_SHAPE_MISMATCH'
    })
  })

  it('rejects a post-022 database whose 022 key is missing', () => {
    buildChatDb(dbPath, {
      stopKey: APPLY_ALL_STOP_KEY,
      mutate: (sqlite) => deleteMigrationKey(sqlite, MIGRATION_022_KEY)
    })

    // Fixture guard: external shape, so there is nothing left for 022 to do.
    const sqlite = openGenerationDb(dbPath)
    expect(hasContentBearingShadow(sqlite)).toBe(false)
    sqlite.close()

    expect(validateReadonlyChatDb(dbPath, SAMPLE_COUNT)).toEqual({
      gate: 'migration',
      safeCode: 'MIGRATION_SHAPE_MISMATCH'
    })
  })

  it('rejects a pre-022 database missing the previous migration key', () => {
    buildChatDb(dbPath, {
      stopKey: PRE_EXTERNAL_CONTENT_STOP_KEY,
      mutate: (sqlite) => deleteMigrationKey(sqlite, PREVIOUS_MIGRATION_KEY)
    })

    expect(validateReadonlyChatDb(dbPath, SAMPLE_COUNT)).toEqual({
      gate: 'migration',
      safeCode: 'MIGRATION_KEY_MISSING'
    })
  })

  it('rejects an unknown migration key even in the accepted generation', () => {
    buildChatDb(dbPath, {
      stopKey: PRE_EXTERNAL_CONTENT_STOP_KEY,
      mutate: (sqlite) => insertMigrationKey(sqlite, '999_not_a_registered_migration')
    })

    expect(validateReadonlyChatDb(dbPath, SAMPLE_COUNT)).toEqual({
      gate: 'migration',
      safeCode: 'MIGRATION_KEY_UNKNOWN'
    })
  })

  it('rejects a pre-022 candidate whose search projection disagrees with its schema', () => {
    buildChatDb(dbPath, {
      stopKey: PRE_EXTERNAL_CONTENT_STOP_KEY,
      mutate: (sqlite) => sqlite.exec(`DELETE FROM ${MESSAGE_BLOCKS_NORMALIZED_TABLE}`)
    })

    // Shape acceptance is not a bypass of the projection gate.
    expect(validateReadonlyChatDb(dbPath, SAMPLE_COUNT)).toEqual({
      gate: 'search-projection',
      safeCode: 'COUNT_MISMATCH'
    })
  })
})
