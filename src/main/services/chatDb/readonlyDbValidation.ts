/**
 * Shared readonly chat-DB validation gate for same-app backup restore.
 *
 * Runs one fixed gate sequence on a candidate database: open, integrity,
 * foreign keys, migration-state compatibility, derived search-projection
 * presence/parity, and minimum application-layer sample reads.
 * Failures resolve to a bounded gate name plus a safe machine sub-code — never
 * raw messages, paths, or stack traces.
 *
 * Read-only contract: every gate runs on a strictly readonly connection, and
 * the candidate file is never opened writable. A check that SQLite classifies
 * as a write (the FTS5 rank-1 integrity check) is therefore not part of this
 * gate; it belongs to a stage that owns a writable disposable copy.
 *
 * Main-only module. Not exposed over IPC/preload/renderer.
 */

import { ChatDbAggregateService } from '@main/services/chatDb/ChatDbAggregateService'
import {
  FTS_SMOKE_TOKEN,
  MESSAGE_BLOCKS_FTS_TABLE,
  MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER,
  MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER,
  MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX,
  MESSAGE_BLOCKS_NORMALIZED_TABLE,
  MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER,
  MIGRATION_004_PARITY_FTS_OUTER_SQL,
  MIGRATION_022_KEY,
  MIGRATIONS
} from '@main/services/chatDb/migration'
import { createRepositories } from '@main/services/chatDb/repository/factory'
import * as schema from '@main/services/chatDb/schema'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'

import { LEGACY_NAVIGATION_PROJECTION_STATE_KEY } from './backupArtifactNames'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The six readonly validation gates, in execution order. */
export type ReadonlyChatDbValidationGate =
  | 'open'
  | 'integrity'
  | 'foreign-keys'
  | 'migration'
  | 'search-projection'
  | 'sample-reads'

/** One validation rejection (bounded, safe fields only). */
export interface ReadonlyChatDbValidationFailure {
  readonly gate: ReadonlyChatDbValidationGate
  readonly safeCode: string | null
}

/** Extract a safe machine code from an unknown error (no messages/paths). */
function safeErrorCode(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && /^[A-Z0-9_]{2,64}$/.test(code)) return code
    if (error instanceof Error && error.name.length > 0) return error.name
  }
  return 'UNKNOWN'
}

// ---------------------------------------------------------------------------
// Individual gates
// ---------------------------------------------------------------------------

/**
 * Exact retired-history keys tolerated as already-applied state.
 *
 * These are the multi-device sync additive migrations that no longer exist in
 * the registry. Existing local databases that ran them still carry their
 * `migration_state` rows (and their inert, never-dropped tables), so exact
 * matching tolerates these keys only — no prefix/pattern allowance is granted,
 * so an older core version (missing a current key) still fails, and any
 * unrelated unknown key is still rejected. Values are never inspected.
 */
const RETIRED_SYNC_MIGRATION_STATE_KEYS: ReadonlySet<string> = new Set([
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
])

/**
 * Exact allowlist of registered migration keys whose absence from a backup's
 * `migration_state` is still restorable, because the running app applies them
 * at next startup and their own fail-closed preflight re-verifies every
 * precondition before touching data.
 *
 * This is a set of individual keys, not a prefix or version-range rule: an
 * older core version that is missing any other registered key still fails.
 * Absence is additionally bounded by *shape*: the derived search object must
 * still be in the generation that key upgrades from (see
 * {@link checkUpgradeShapeCoherence}), so "accepted" means "this build can
 * actually apply the pending key", not merely "the key happens to be missing".
 */
const UPGRADEABLE_PENDING_MIGRATION_KEYS: ReadonlySet<string> = new Set([MIGRATION_022_KEY])

/**
 * Exact migration compatibility: the applied `migration_state` keys must
 * equal the registered MIGRATIONS keys as a set. A missing key means the file
 * is behind the running schema; an unknown key means it is ahead of it.
 *
 * Operational exceptions tolerate pre-existing local state by exact match
 * only: the retired import handoff used a versioned one-shot key in existing
 * local databases, the retired multi-device sync migrations (005–014) are no
 * longer registered, and the current generation keys in
 * {@link UPGRADEABLE_PENDING_MIGRATION_KEYS} may be pending (an older backup is
 * upgraded at startup). None of these is a prefix/pattern allowance, so an
 * older core version (missing any other current key) still fails, and their
 * values are never inspected.
 */
function checkMigrationCompatibility(sqlite: Database.Database): ReadonlyChatDbValidationFailure | null {
  const table = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_state'`)
    .get() as { name: string } | undefined
  if (table === undefined) {
    return { gate: 'migration', safeCode: 'MIGRATION_STATE_TABLE_MISSING' }
  }

  const rows = sqlite.prepare('SELECT key FROM migration_state').all() as Array<{ key: unknown }>
  const applied = new Set<string>()
  for (const row of rows) {
    if (typeof row.key !== 'string') {
      return { gate: 'migration', safeCode: 'MIGRATION_KEY_NOT_TEXT' }
    }
    applied.add(row.key)
  }

  const pendingUpgradeKeys = new Set<string>()
  for (const migration of MIGRATIONS) {
    if (!applied.has(migration.key)) {
      if (!UPGRADEABLE_PENDING_MIGRATION_KEYS.has(migration.key)) {
        return { gate: 'migration', safeCode: 'MIGRATION_KEY_MISSING' }
      }
      pendingUpgradeKeys.add(migration.key)
      continue
    }
    applied.delete(migration.key)
  }
  applied.delete(LEGACY_NAVIGATION_PROJECTION_STATE_KEY)
  for (const retiredKey of RETIRED_SYNC_MIGRATION_STATE_KEYS) applied.delete(retiredKey)
  if (applied.size > 0) {
    return { gate: 'migration', safeCode: 'MIGRATION_KEY_UNKNOWN' }
  }

  return checkUpgradeShapeCoherence(sqlite, pendingUpgradeKeys)
}

/**
 * Key/shape coherence for the current derived-search generation.
 *
 * A pending upgradeable key is restorable only when the database is in the
 * exact pre-upgrade shape that key was written for, and a fully keyed database
 * must not still be in that pre-upgrade shape: the recorded keys and the
 * objects would disagree, and because the migration will never run again the
 * mismatch would persist and silently degrade search.
 *
 * Migration 022 upgrades the migration-004 content-bearing FTS object
 * (private `_content` shadow) to an external-content object over
 * `message_blocks_normalized`. The generation is therefore read from the
 * schema, never from `migration_state`.
 */
function checkUpgradeShapeCoherence(
  sqlite: Database.Database,
  pendingUpgradeKeys: ReadonlySet<string>
): ReadonlyChatDbValidationFailure | null {
  const contentBearing = isContentBearingFtsGeneration(sqlite)

  if (pendingUpgradeKeys.size === 0) {
    return contentBearing ? { gate: 'migration', safeCode: 'MIGRATION_SHAPE_MISMATCH' } : null
  }

  const onlyPendingKeyIsCurrentGeneration = pendingUpgradeKeys.size === 1 && pendingUpgradeKeys.has(MIGRATION_022_KEY)
  if (onlyPendingKeyIsCurrentGeneration && contentBearing) {
    return null
  }
  return { gate: 'migration', safeCode: 'MIGRATION_SHAPE_MISMATCH' }
}

/**
 * Derived search-projection gate. Bounded cost and not a full content
 * recompute. Checks, in order:
 *
 *   1. required objects: the derived normalized table, its message_id index,
 *      the FTS5 table, and the three sync triggers exist with the exact
 *      expected type (names from the migration constants);
 *   2. count parity: canonical predicate (`type='main_text'` + non-null
 *      content) vs normalized table vs FTS table;
 *   3. messageId parity: one indexed LEFT JOIN counting normalized rows
 *      without a canonical block or with a differing message_id;
 *   4. fixed synthetic MATCH smoke — MATCH must execute;
 *   5. upgrade precondition: when the FTS object is still the migration-004
 *      content-bearing generation (a pre-022 backup that will be upgraded at
 *      next startup), the rowid/block_id/content bijection that migration 022's
 *      preflight requires is verified here too — so an accepted backup is
 *      guaranteed to be upgradeable rather than failing the app at launch.
 *      Index-internal drift is invisible to these checks (PRAGMA
 *      integrity_check and COUNT(*) are blind to it) and needs a writable
 *      connection, so it is not part of this readonly gate.
 *
 * Safe sub-codes are fixed constants (optionally with the missing object
 * name appended) — never content, paths, or SQL.
 */
function checkSearchProjection(sqlite: Database.Database): ReadonlyChatDbValidationFailure | null {
  const required: ReadonlyArray<{ name: string; type: 'table' | 'index' | 'trigger' }> = [
    { name: MESSAGE_BLOCKS_NORMALIZED_TABLE, type: 'table' },
    { name: MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX, type: 'index' },
    { name: MESSAGE_BLOCKS_FTS_TABLE, type: 'table' },
    { name: MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER, type: 'trigger' },
    { name: MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER, type: 'trigger' },
    { name: MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER, type: 'trigger' }
  ]
  const placeholders = required.map(() => '?').join(',')
  const master = new Map(
    (
      sqlite
        .prepare(`SELECT name, type FROM sqlite_master WHERE name IN (${placeholders})`)
        .all(...required.map((o) => o.name)) as Array<{ name: string; type: string }>
    ).map((r) => [r.name, r.type])
  )
  for (const obj of required) {
    if (master.get(obj.name) !== obj.type) {
      return { gate: 'search-projection', safeCode: `OBJECT_MISSING_${obj.name.toUpperCase()}` }
    }
  }

  const countOf = (sql: string): number => {
    const row = sqlite.prepare(sql).get() as { n: unknown }
    return typeof row.n === 'number' ? row.n : -1
  }
  const canonicalCount = countOf(
    `SELECT COUNT(*) AS n FROM message_blocks WHERE type = 'main_text' AND content IS NOT NULL`
  )
  const normalizedCount = countOf(`SELECT COUNT(*) AS n FROM message_blocks_normalized`)
  const ftsCount = countOf(`SELECT COUNT(*) AS n FROM message_blocks_fts`)
  if (canonicalCount !== normalizedCount || canonicalCount !== ftsCount) {
    return { gate: 'search-projection', safeCode: 'COUNT_MISMATCH' }
  }

  const badMessageIds = countOf(
    `SELECT COUNT(*) AS n FROM message_blocks_normalized n
     LEFT JOIN message_blocks mb ON mb.id = n.block_id
     WHERE mb.id IS NULL OR n.message_id != mb.message_id`
  )
  if (badMessageIds > 0) {
    return { gate: 'search-projection', safeCode: 'MESSAGE_ID_MISMATCH' }
  }

  try {
    const rows = sqlite
      .prepare(`SELECT block_id FROM ${MESSAGE_BLOCKS_FTS_TABLE} WHERE ${MESSAGE_BLOCKS_FTS_TABLE} MATCH ?`)
      .all(FTS_SMOKE_TOKEN)
    if (!Array.isArray(rows)) {
      return { gate: 'search-projection', safeCode: 'MATCH_EXECUTION_FAILED' }
    }
  } catch {
    return { gate: 'search-projection', safeCode: 'MATCH_EXECUTION_FAILED' }
  }

  // Pre-upgrade generation: the same bijection migration 022's preflight
  // requires. Only run when the content-bearing `_content` shadow is present,
  // i.e. the backup has not been upgraded yet.
  if (isContentBearingFtsGeneration(sqlite)) {
    try {
      const parity = sqlite.prepare(MIGRATION_004_PARITY_FTS_OUTER_SQL).get() as {
        fts_without_normalized: number
        block_id_mismatch: number
        content_mismatch: number
      }
      if (parity.fts_without_normalized > 0 || parity.block_id_mismatch > 0) {
        return { gate: 'search-projection', safeCode: 'FTS_ROWID_MISMATCH' }
      }
      if (parity.content_mismatch > 0) {
        return { gate: 'search-projection', safeCode: 'FTS_CONTENT_MISMATCH' }
      }
    } catch {
      return { gate: 'search-projection', safeCode: 'FTS_PARITY_UNREADABLE' }
    }
  }

  return null
}

/**
 * True when the FTS object is the migration-004 content-bearing generation.
 * FTS5 creates a `_content` shadow table only for content-bearing tables; an
 * external-content table never has one. Detected from the schema, never from
 * migration_state, so it also classifies a database whose keys are missing.
 */
function isContentBearingFtsGeneration(sqlite: Database.Database): boolean {
  const row = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(`${MESSAGE_BLOCKS_FTS_TABLE}_content`) as { name: string } | undefined
  return row !== undefined
}

/**
 * Minimum application-layer reads through the same repository/aggregate read
 * path production uses: topic count, first topic page, per-topic aggregate raw
 * read, and per-topic segment membership reads. Zero rows is a valid (empty
 * but migrated) database.
 */
function runSampleReads(sqlite: Database.Database, sampleCount: number): ReadonlyChatDbValidationFailure | null {
  try {
    const db = drizzle(sqlite, { schema })
    const repositories = createRepositories(db)
    const aggregate = new ChatDbAggregateService(db)

    const topicCount = repositories.topics.count()
    if (!Number.isInteger(topicCount) || topicCount < 0) {
      return { gate: 'sample-reads', safeCode: 'TOPIC_COUNT_INVALID' }
    }

    const page = repositories.topics.listPage({ limit: sampleCount, direction: 'asc' })
    for (const topic of page.items) {
      const raw = aggregate.getRawTopic(topic.id)
      if (!raw.ok) {
        return { gate: 'sample-reads', safeCode: raw.error.code }
      }
      if (raw.value === null || !Array.isArray(raw.value.messages)) {
        return { gate: 'sample-reads', safeCode: 'TOPIC_NOT_READABLE' }
      }
      const segments = repositories.segments.listByTopic(topic.id)
      for (const segment of segments.slice(0, sampleCount)) {
        const messageIds = repositories.segments.getMessageIds(segment.id)
        if (!Array.isArray(messageIds)) {
          return { gate: 'sample-reads', safeCode: 'SEGMENT_NOT_READABLE' }
        }
      }
    }
    return null
  } catch (error) {
    return { gate: 'sample-reads', safeCode: safeErrorCode(error) }
  }
}

// ---------------------------------------------------------------------------
// Full readonly gate sequence
// ---------------------------------------------------------------------------

/**
 * Full readonly validation gate. Opens `dbPath` strictly readonly for every
 * gate and never writes to the candidate file. Returns the first failed gate
 * or null when every gate passes.
 */
export function validateReadonlyChatDb(dbPath: string, sampleCount: number): ReadonlyChatDbValidationFailure | null {
  let sqlite: Database.Database | null = null
  try {
    try {
      sqlite = new Database(dbPath, { readonly: true, fileMustExist: true })
    } catch (error) {
      return { gate: 'open', safeCode: safeErrorCode(error) }
    }

    try {
      const rows = sqlite.pragma('integrity_check') as Array<Record<string, unknown>>
      if (!(rows.length === 1 && rows[0]?.integrity_check === 'ok')) {
        // Raw integrity output may reference internal structures — only
        // the finding count is reported.
        return { gate: 'integrity', safeCode: `FINDINGS_${rows.length}` }
      }
    } catch (error) {
      return { gate: 'integrity', safeCode: safeErrorCode(error) }
    }

    try {
      const violations = sqlite.pragma('foreign_key_check') as unknown[]
      if (violations.length > 0) {
        return { gate: 'foreign-keys', safeCode: `VIOLATIONS_${violations.length}` }
      }
    } catch (error) {
      return { gate: 'foreign-keys', safeCode: safeErrorCode(error) }
    }

    try {
      const migrationFailure = checkMigrationCompatibility(sqlite)
      if (migrationFailure !== null) return migrationFailure
    } catch (error) {
      return { gate: 'migration', safeCode: safeErrorCode(error) }
    }

    try {
      const searchProjectionFailure = checkSearchProjection(sqlite)
      if (searchProjectionFailure !== null) return searchProjectionFailure
    } catch (error) {
      return { gate: 'search-projection', safeCode: safeErrorCode(error) }
    }

    return runSampleReads(sqlite, sampleCount)
  } finally {
    try {
      sqlite?.close()
    } catch {
      // Validation handle close failure is not a gate result.
    }
  }
}
