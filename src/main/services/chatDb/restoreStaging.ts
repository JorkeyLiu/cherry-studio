/**
 * Pre-swap preparation of a staged restore chat database.
 *
 * A same-app restore is staged into `*.restore` directories and swapped into
 * place on the next startup (see BackupManager). The staged copy is a
 * disposable, app-generated artifact, so it is the only place where the
 * candidate database may be opened writable: this module migrates it to the
 * current schema and verifies the migrated result BEFORE the live Data
 * directory is replaced. The live database is never opened here.
 *
 * Why here and not at `chatDbService.init()`: the swap deletes the previous
 * live Data directory before the rename, so a migration failure after the swap
 * has no recovery path — the app would fail the same way on every later start
 * with no usable database. Preparing the candidate first makes "the swap only
 * happens for a database that already migrated and validated" true by
 * construction.
 *
 * Verification order:
 *   0. readability: open and issue one trivial read. better-sqlite3 opens
 *      lazily, so a non-database file only fails here (`SQLITE_NOTADB`) — that
 *      is `chat-db-unreadable`, not a migration failure;
 *   1. migrate the staged copy (same `runMigrations` path the live DB uses,
 *      including its fail-closed preflight/postflight hooks) —
 *      `chat-db-migration-failed`;
 *   2. FTS5 rank-1 integrity check on the migrated index (needs a writable
 *      connection — see `ftsIntegrity`). Classified as `chat-db-index-drift`,
 *      NOT as a migration failure: a database that is already at the current
 *      schema has nothing to migrate, so reporting "could not be upgraded"
 *      there would be false;
 *   3. the full readonly restore gate on the migrated file (integrity,
 *      foreign keys, migration-key completeness, search projection parity,
 *      sample reads) — `chat-db-validation-failed`, because a backup's own gate
 *      ran on the pre-migration shape.
 *
 * Main-only module. Not exposed over IPC/preload/renderer.
 */

import { loggerService } from '@logger'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { ftsTableExists, runFtsRank1IntegrityCheck } from './ftsIntegrity'
import { MESSAGE_BLOCKS_FTS_TABLE, registerChatDbNormalize, runMigrations } from './migration'
import { validateReadonlyChatDb } from './readonlyDbValidation'
import * as schema from './schema'

const logger = loggerService.withContext('StagedRestore')

/**
 * Bounded rejection reasons for a staged restore. These are machine codes —
 * never paths, SQL, or user content — and they are the only failure vocabulary
 * that reaches the user-visible message.
 */
export type RestoreRejectionReason =
  | 'chat-db-missing'
  | 'chat-db-unreadable'
  | 'chat-db-migration-failed'
  | 'chat-db-index-drift'
  | 'chat-db-validation-failed'
  | 'restore-marker-failed'

/** Result of preparing (migrating + validating) a staged restore database. */
export type StagedRestorePreparation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: RestoreRejectionReason }

/** Sample-read count used by the restore gate (matches the restore staging gate). */
const RESTORE_GATE_SAMPLE_COUNT = 2

/**
 * Migrate and validate the staged restore database at `stagingChatDbPath`.
 *
 * The file is a disposable copy owned by the restore pipeline, so it is opened
 * writable. Every failure is classified into a bounded reason; nothing is
 * thrown, because the caller's decision is always "reject this staging and
 * keep the live database".
 */
export function prepareStagedRestoreChatDb(stagingChatDbPath: string): StagedRestorePreparation {
  let sqlite: Database.Database | null = null
  let appliedCount = 0

  try {
    sqlite = new Database(stagingChatDbPath, { fileMustExist: true })
  } catch (error) {
    logger.error('Staged restore database could not be opened', error as Error)
    return { ok: false, reason: 'chat-db-unreadable' }
  }

  // Readability of the staged file is classified separately from migration
  // outcome: better-sqlite3 opens lazily, so a non-database file only fails on
  // the first statement (SQLITE_NOTADB). Both are bounded reasons, but the
  // distinction keeps "this file is not a database" out of "the migration
  // failed".
  try {
    // Same handle configuration the live initialisation applies, minus WAL (the
    // staged file is a standalone copy and is rewritten by the swap anyway).
    sqlite.pragma('foreign_keys = ON')
    sqlite.pragma('busy_timeout = 5000')
    sqlite.prepare(`SELECT COUNT(*) AS n FROM sqlite_master`).get()
  } catch (error) {
    logger.error('Staged restore database is not readable', error as Error)
    try {
      sqlite?.close()
    } catch {
      // Close failure of the staging handle is not a classification.
    }
    return { ok: false, reason: 'chat-db-unreadable' }
  }

  try {
    try {
      // Migration 003/004 backfills and every sync trigger call
      // chatdb_normalize, so it must be registered before migrations run
      // (LOCK-5126).
      registerChatDbNormalize(sqlite)
      appliedCount = runMigrations(drizzle(sqlite, { schema }), sqlite)
    } catch (error) {
      logger.error('Staged restore database migration failed', error as Error)
      return { ok: false, reason: 'chat-db-migration-failed' }
    }

    // Cross-check the migrated FTS index against its content. Required because
    // the index-drift check needs a writable connection and the readonly gate
    // cannot perform it. Kept out of the migration catch: this can fail on a
    // database that needed no migration at all.
    if (ftsTableExists(sqlite, MESSAGE_BLOCKS_FTS_TABLE)) {
      try {
        runFtsRank1IntegrityCheck(sqlite, MESSAGE_BLOCKS_FTS_TABLE)
      } catch (error) {
        logger.error('Staged restore database search index is inconsistent with its content', error as Error)
        return { ok: false, reason: 'chat-db-index-drift' }
      }
    }
  } finally {
    try {
      sqlite?.close()
    } catch {
      // Close failure of the staging handle is not a classification.
    }
  }

  // The backup's own gate ran on the pre-migration shape; re-run the full gate
  // on the migrated copy so an accepted staging is one this build can open.
  const validationFailure = validateReadonlyChatDb(stagingChatDbPath, RESTORE_GATE_SAMPLE_COUNT)
  if (validationFailure !== null) {
    logger.error('Staged restore database failed post-migration validation', {
      gate: validationFailure.gate,
      safeCode: validationFailure.safeCode
    })
    return { ok: false, reason: 'chat-db-validation-failed' }
  }

  logger.info(`Staged restore database prepared (${appliedCount} migration(s) applied, validation passed)`)
  return { ok: true }
}
