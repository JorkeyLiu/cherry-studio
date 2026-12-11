/**
 * Pre-swap preparation of a staged restore chat database.
 *
 * The staged copy is the only writable place a restore candidate may be
 * opened, so this is where migration and the FTS5 rank-1 integrity check run —
 * before the live Data directory is replaced. These tests pin:
 *
 * - a pre-022 (migration-004 generation) staged copy is migrated to external
 *   content and then passes the full readonly gate;
 * - an already-current staged copy is accepted without applying migrations;
 * - index drift that is invisible to COUNT(*) and to the readonly gate is
 *   rejected here (the reason the check lives on the writable copy), and is
 *   reported as index drift — not as a failed migration, because an
 *   already-current database has nothing to migrate;
 * - a genuine migration failure on a pre-022 candidate is still reported as a
 *   migration failure, so the two reasons stay distinguishable;
 * - a missing search-projection object is rejected by the post-migration gate;
 * - unreadable candidates are classified as unreadable, not as migration
 *   failures, and are left byte-identical;
 * - every failure reason is bounded.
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
  MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX,
  MIGRATION_022_KEY,
  runMigrations
} from '../migration'
import { validateReadonlyChatDb } from '../readonlyDbValidation'
import { prepareStagedRestoreChatDb } from '../restoreStaging'
import {
  applyMigrationsBefore,
  hasContentBearingShadow,
  openGenerationDb,
  PRE_EXTERNAL_CONTENT_STOP_KEY,
  purgeFtsPostings,
  seedProjectionRows,
  wrapGenerationDb
} from './migrationGenerationFixtures'

/** Stop key that never matches, i.e. "apply every registered migration". */
const APPLY_ALL_STOP_KEY = '__no_such_migration__'

function makeTempDir(): string {
  return realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'chatdb-restore-staging-'))
}

function rmrf(dir: string): void {
  realFs.rmSync(dir, { recursive: true, force: true })
}

/**
 * Build the stated generation at `dbPath`, run `corrupt` on the handle, then
 * checkpoint and close so the bytes on disk are the state under test.
 */
function buildGeneration(
  dbPath: string,
  options: { stopKey: string; seed: boolean; corrupt?: (sqlite: Database.Database) => void }
): void {
  const sqlite = openGenerationDb(dbPath)
  try {
    applyMigrationsBefore(wrapGenerationDb(sqlite), sqlite, options.stopKey)
    if (options.seed) seedProjectionRows(sqlite)
    options.corrupt?.(sqlite)
    sqlite.pragma('wal_checkpoint(TRUNCATE)')
  } finally {
    sqlite.close()
  }
}

describe('prepareStagedRestoreChatDb', () => {
  let tempDir: string
  let dbPath: string

  beforeEach(() => {
    tempDir = makeTempDir()
    dbPath = realPath.join(tempDir, 'chat.db')
  })

  afterEach(() => {
    rmrf(tempDir)
  })

  it('migrates a pre-022 staged copy to external content and passes the full gate', () => {
    buildGeneration(dbPath, { stopKey: PRE_EXTERNAL_CONTENT_STOP_KEY, seed: true })

    // Fixture guard: the staged copy really is the content-bearing generation.
    const before = openGenerationDb(dbPath)
    expect(hasContentBearingShadow(before)).toBe(true)
    expect(
      (
        before.prepare(`SELECT COUNT(*) AS n FROM migration_state WHERE key = ?`).get(MIGRATION_022_KEY) as {
          n: number
        }
      ).n
    ).toBe(0)
    before.close()

    expect(prepareStagedRestoreChatDb(dbPath)).toEqual({ ok: true })

    // The staged copy — and therefore whatever gets swapped in — is now the
    // external-content generation, checked with a writable handle.
    const after = openGenerationDb(dbPath)
    try {
      expect(hasContentBearingShadow(after)).toBe(false)
      expect(ftsTableExists(after, MESSAGE_BLOCKS_FTS_TABLE)).toBe(true)
      expect(() => runFtsRank1IntegrityCheck(after, MESSAGE_BLOCKS_FTS_TABLE)).not.toThrow()
      expect(
        (
          after.prepare(`SELECT COUNT(*) AS n FROM migration_state WHERE key = ?`).get(MIGRATION_022_KEY) as {
            n: number
          }
        ).n
      ).toBe(1)
    } finally {
      after.close()
    }

    expect(validateReadonlyChatDb(dbPath, 2)).toBeNull()
  })

  it('accepts an already-current staged copy without applying a migration', () => {
    buildGeneration(dbPath, { stopKey: APPLY_ALL_STOP_KEY, seed: true })

    expect(prepareStagedRestoreChatDb(dbPath)).toEqual({ ok: true })

    const after = openGenerationDb(dbPath)
    try {
      expect(runMigrations(wrapGenerationDb(after), after)).toBe(0)
    } finally {
      after.close()
    }
  })

  it('rejects index drift that the readonly gate cannot see', () => {
    buildGeneration(dbPath, {
      stopKey: APPLY_ALL_STOP_KEY,
      seed: true,
      corrupt: purgeFtsPostings
    })

    // The drift is real but invisible to the readonly gate, which is exactly why
    // the rank-1 check has to run on the writable staged copy.
    expect(validateReadonlyChatDb(dbPath, 2)).toBeNull()

    const result = prepareStagedRestoreChatDb(dbPath)
    expect(result).toEqual({ ok: false, reason: 'chat-db-index-drift' })
    // This database needed no migration at all, so "could not be upgraded" would
    // be a false report for it.
    expect(result).not.toEqual({ ok: false, reason: 'chat-db-migration-failed' })
  })

  it('still reports a genuine migration failure as a migration failure', () => {
    buildGeneration(dbPath, {
      stopKey: PRE_EXTERNAL_CONTENT_STOP_KEY,
      seed: true,
      // Pre-022 generation with one normalized row removed: the 022 preflight
      // parity check fails, so the candidate cannot be migrated.
      corrupt: (sqlite) =>
        sqlite.exec(
          `DELETE FROM message_blocks_normalized WHERE rowid = (SELECT MIN(rowid) FROM message_blocks_normalized)`
        )
    })

    expect(prepareStagedRestoreChatDb(dbPath)).toEqual({ ok: false, reason: 'chat-db-migration-failed' })
  })

  it('rejects a candidate that fails the post-migration validation gate', () => {
    buildGeneration(dbPath, {
      stopKey: APPLY_ALL_STOP_KEY,
      seed: true,
      corrupt: (sqlite) => sqlite.exec(`DROP INDEX ${MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX}`)
    })

    expect(prepareStagedRestoreChatDb(dbPath)).toEqual({ ok: false, reason: 'chat-db-validation-failed' })
  })

  it('classifies a missing staged copy as unreadable', () => {
    expect(prepareStagedRestoreChatDb(dbPath)).toEqual({ ok: false, reason: 'chat-db-unreadable' })
    expect(realFs.existsSync(dbPath)).toBe(false)
  })

  it('classifies a non-database file as unreadable and leaves it untouched', () => {
    const garbage = Buffer.from('not a sqlite database, just text '.repeat(64))
    realFs.writeFileSync(dbPath, garbage)
    const bytesBefore = realFs.readFileSync(dbPath)

    expect(prepareStagedRestoreChatDb(dbPath)).toEqual({ ok: false, reason: 'chat-db-unreadable' })

    expect(realFs.readFileSync(dbPath).equals(bytesBefore)).toBe(true)
    expect(realFs.readdirSync(tempDir)).toEqual(['chat.db'])
  })
})
