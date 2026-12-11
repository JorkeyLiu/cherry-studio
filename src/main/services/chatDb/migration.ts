import { loggerService } from '@logger'
import { normalizeSearchText } from '@shared/searchTextNormalization'
import type Database from 'better-sqlite3'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'

import { runFtsRank1IntegrityCheck } from './ftsIntegrity'
import { migrationState } from './schema'

const logger = loggerService.withContext('ChatDbMigration')

// ---------------------------------------------------------------------------
// Shared scalar function registration — LOCK-5126
//
// Every writable connection that may mutate `message_blocks` must have
// `chatdb_normalize()` registered before any trigger can fire. This
// helper is the single source of truth for registration. It is safe to
// call multiple times on the same handle (re-registration overwrites).
//
// Exported for use by callers that open standalone writable connections
// (e.g. test helpers, backup/restore) without duplicating the
// normalization lambda.
// ---------------------------------------------------------------------------

/**
 * Register the `chatdb_normalize()` scalar function on a raw better-sqlite3
 * connection. Required before migration 003 and by any writable connection
 * whose triggers may call the function. Idempotent — safe to call multiple
 * times on the same handle.
 *
 * @param rawSqlite  Raw better-sqlite3 Database handle.
 */
export function registerChatDbNormalize(rawSqlite: Database.Database): void {
  if (typeof rawSqlite.function === 'function') {
    rawSqlite.function('chatdb_normalize', (content: string | null) => {
      if (content === null || content === undefined) return ''
      return normalizeSearchText(String(content))
    })
  }
}

// ---------------------------------------------------------------------------
// Migration definition — each entry maps a version key to its SQL.
//
// Design decision: SQL is stored as inline string constants to ensure
// build-safety. The previous __dirname + fs.readFileSync approach is
// incompatible with electron-vite bundling (compiled output has no
// access to source-tree .sql files). Inline constants are deterministic,
// tree-shakeable, and guaranteed to survive bundling.
// ---------------------------------------------------------------------------

export interface MigrationEntry {
  /** Unique version key stored in migration_state */
  key: string
  /** Human-readable description for logging */
  description: string
  /** SQL statements to execute (each statement in its own array element) */
  sql: string[]
  /**
   * Optional preflight hook executed INSIDE the migration transaction, BEFORE
   * any of `sql` runs (and therefore before any DDL). It receives the raw
   * better-sqlite3 handle, which shares the open transaction. A throw rolls
   * the whole migration back and leaves the migration unrecorded (fail
   * closed). Used by migration 004 to verify FTS/normalized rowid parity
   * before touching the derived projection (LOCK-001/003).
   */
  preflight?: (rawSqlite: Database.Database) => void
  /**
   * Optional postflight hook executed INSIDE the migration transaction, AFTER
   * every `sql` statement has run and BEFORE the migration is recorded. It
   * receives the raw better-sqlite3 handle sharing the open transaction. A
   * throw rolls the whole migration back and leaves it unrecorded (fail
   * closed). Used by migration 022 to re-verify the rebuilt external-content
   * FTS index against its content before committing.
   */
  postflight?: (rawSqlite: Database.Database) => void
}

// ===========================================================================
// Derived search projection — single source of truth (LOCK-FTS-2)
// ===========================================================================
//
// Two generations exist here. Migration 004 (`004_fts_rowid_identity`)
// established the rowid-identity schema with a CONTENT-BEARING FTS table; the
// constants in this section are that generation's DDL and stay byte-identical
// because migration 004 is frozen. Migration 022
// (`022_fts_external_content`) is the CURRENT generation: it rebuilds the FTS
// object as external content over `message_blocks_normalized` (see the
// MIGRATION_022 / `*_EXTERNAL_CONTENT_SQL` constants).
//
// The two `DERIVED_PROJECTION_*` arrays below are the full drop+rebuild
// sequence for the derived projection. They are currently UNREFERENCED: no
// migration, service, or test executes them, and the candidate-local helper
// that used to own them belongs to the retired external-app import pipeline.
// They are kept only as the reference sequence for recreating the projection
// from scratch, and are NOT a migration path.
//
// Migration 003 was frozen byte-identically into the MIGRATION_003_* legacy
// constants below: 003 created the ORIGINAL schema (block_id TEXT PRIMARY
// KEY, FTS rows addressed by UNINDEXED block_id). 004 rebuilds that schema —
// normalized rows gain a stable integer rowid (INTEGER PRIMARY KEY
// AUTOINCREMENT) that is reused as the FTS5 rowid, so INSERT/UPDATE/DELETE
// address exactly one FTS document via indexed rowid instead of a full
// virtual-table scan of UNINDEXED block_id (LOCK-003).
//
// Object names are exported for object-inventory tests.
// ===========================================================================

/** Normalized content projection table created by migration 004 (current schema). */
export const MESSAGE_BLOCKS_NORMALIZED_TABLE = 'message_blocks_normalized'

/** FTS5 trigram virtual table over normalized content created by migration 004 (current schema). */
export const MESSAGE_BLOCKS_FTS_TABLE = 'message_blocks_fts'

/** Index on message_blocks_normalized(message_id) created by migration 004 (current schema). */
export const MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX = 'message_blocks_normalized_message_id_idx'

/** INSERT sync trigger created by migration 004 (current schema). */
export const MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER = 'message_blocks_normalized_insert'

/** UPDATE sync trigger created by migration 004 (current schema). */
export const MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER = 'message_blocks_normalized_update'

/** DELETE sync trigger created by migration 004 (current schema). */
export const MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER = 'message_blocks_normalized_delete'

/**
 * Fixed synthetic FTS MATCH smoke token (LOCK-SP-4). The candidate verifier
 * and the readonly promotion gate both execute `MATCH ?` with this fixed
 * token to prove the FTS5 virtual table is functionally queryable. It is a
 * single lowercase alphanumeric word (trigram-tokenizer safe) that is NOT
 * expected to match source content — a MATCH execution that does not throw
 * proves the operator runs; completeness is proven by the structural/count/
 * parity checks. Single source of truth so the verifier and the readonly
 * gate cannot drift.
 */
export const FTS_SMOKE_TOKEN = 'chatdbsmoketoken'

// ---------------------------------------------------------------------------
// FROZEN migration 003 statements (historical schema — never edit)
//
// Byte-identical copies of the original migration 003 DDL/backfill/trigger
// strings. Migration 003 MUST keep creating this original schema for
// existing databases that stopped at 003; migration 004 then upgrades it.
// These constants are referenced ONLY by the 003 entry — the current schema
// constants below belong to migration 004 / the candidate rebuild.
// ---------------------------------------------------------------------------

/** Migration 003 CREATE TABLE (block_id TEXT PRIMARY KEY — original schema). */
export const MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_SQL = `CREATE TABLE IF NOT EXISTS message_blocks_normalized (
        block_id TEXT PRIMARY KEY REFERENCES message_blocks(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        normalized_content TEXT NOT NULL
      )`

/** Migration 003 CREATE INDEX. */
export const MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX_SQL = `CREATE INDEX IF NOT EXISTS message_blocks_normalized_message_id_idx ON message_blocks_normalized(message_id)`

/** Migration 003 CREATE VIRTUAL TABLE (block_id UNINDEXED — original schema). */
export const MIGRATION_003_CREATE_MESSAGE_BLOCKS_FTS_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS message_blocks_fts USING fts5(
        block_id UNINDEXED,
        normalized_content,
        tokenize='trigram'
      )`

/** Migration 003 backfill of message_blocks_normalized from canonical rows. */
export const MIGRATION_003_BACKFILL_MESSAGE_BLOCKS_NORMALIZED_SQL = `INSERT INTO message_blocks_normalized (block_id, message_id, normalized_content)
       SELECT
         mb.id,
         mb.message_id,
         chatdb_normalize(mb.content)
       FROM message_blocks mb
       WHERE mb.type = 'main_text' AND mb.content IS NOT NULL`

/** Migration 003 backfill of message_blocks_fts (auto rowids, block_id scan deletes). */
export const MIGRATION_003_BACKFILL_MESSAGE_BLOCKS_FTS_SQL = `INSERT INTO message_blocks_fts (block_id, normalized_content)
       SELECT
         mb.id,
         chatdb_normalize(mb.content)
       FROM message_blocks mb
       WHERE mb.type = 'main_text' AND mb.content IS NOT NULL`

/** Migration 003 INSERT sync trigger (block_id-based FTS deletes). */
export const MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_insert
       AFTER INSERT ON message_blocks
       BEGIN
         DELETE FROM message_blocks_normalized WHERE block_id = NEW.id;
         DELETE FROM message_blocks_fts WHERE block_id = NEW.id;
         INSERT INTO message_blocks_normalized (block_id, message_id, normalized_content)
         SELECT NEW.id, NEW.message_id, chatdb_normalize(NEW.content)
         WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
         INSERT INTO message_blocks_fts (block_id, normalized_content)
         SELECT NEW.id, chatdb_normalize(NEW.content)
         WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
       END`

/** Migration 003 UPDATE sync trigger (block_id-based FTS deletes). */
export const MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_update
       AFTER UPDATE OF content, type, message_id ON message_blocks
       BEGIN
         DELETE FROM message_blocks_normalized WHERE block_id = NEW.id;
         DELETE FROM message_blocks_fts WHERE block_id = NEW.id;
         INSERT INTO message_blocks_normalized (block_id, message_id, normalized_content)
         SELECT NEW.id, NEW.message_id, chatdb_normalize(NEW.content)
         WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
         INSERT INTO message_blocks_fts (block_id, normalized_content)
         SELECT NEW.id, chatdb_normalize(NEW.content)
         WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
       END`

/** Migration 003 DELETE sync trigger (block_id-based FTS deletes). */
export const MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_delete
       AFTER DELETE ON message_blocks
       BEGIN
         DELETE FROM message_blocks_normalized WHERE block_id = OLD.id;
         DELETE FROM message_blocks_fts WHERE block_id = OLD.id;
       END`

// ---------------------------------------------------------------------------
// Migration 004 (frozen generation) schema constants
//
// rowid identity design (LOCK-003/004): `message_blocks_normalized` gains a
// stable integer PRIMARY KEY (`rowid INTEGER PRIMARY KEY AUTOINCREMENT`) that
// is ALWAYS reused as the `message_blocks_fts` rowid. Triggers therefore
// delete exactly the prior FTS document with `WHERE rowid = (SELECT rowid
// FROM message_blocks_normalized WHERE block_id = ...)` — an indexed lookup
// on the unique block_id plus a direct FTS5 rowid delete — never a scan of
// the UNINDEXED block_id column. FTS content/search semantics are unchanged.
//
// Frozen with migration 004: the CURRENT FTS definition is
// `CREATE_MESSAGE_BLOCKS_FTS_EXTERNAL_CONTENT_SQL` (migration 022).
// ---------------------------------------------------------------------------

/**
 * CREATE TABLE for the normalized projection (LOCK-FTS-2 single source;
 * migration 004 schema — rowid INTEGER PRIMARY KEY AUTOINCREMENT reused as
 * the FTS rowid, block_id UNIQUE for indexed trigger lookups).
 */
export const CREATE_MESSAGE_BLOCKS_NORMALIZED_SQL = `CREATE TABLE IF NOT EXISTS message_blocks_normalized (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        block_id TEXT NOT NULL UNIQUE REFERENCES message_blocks(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        normalized_content TEXT NOT NULL
      )`

/**
 * CREATE INDEX on message_id for joins (LOCK-FTS-2 single source).
 */
export const CREATE_MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX_SQL = `CREATE INDEX IF NOT EXISTS message_blocks_normalized_message_id_idx ON message_blocks_normalized(message_id)`

/**
 * CREATE VIRTUAL TABLE for the FTS5 trigram index — the migration 004
 * generation (content-bearing, duplicated `_content` shadow). Migration 022
 * replaces it with `CREATE_MESSAGE_BLOCKS_FTS_EXTERNAL_CONTENT_SQL`, so no
 * migration or service references this constant any more; it is kept to
 * document the frozen generation. `block_id UNINDEXED` is retained in both
 * generations: it is carried as a projection column for search results, never
 * scanned — FTS rows are addressed by rowid.
 */
export const CREATE_MESSAGE_BLOCKS_FTS_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS message_blocks_fts USING fts5(
        block_id UNINDEXED,
        normalized_content,
        tokenize='trigram'
      )`

/**
 * Backfill of message_blocks_normalized from canonical MAIN_TEXT rows with
 * non-null content (LOCK-FTS-2 single source). Rowids are auto-assigned.
 */
export const BACKFILL_MESSAGE_BLOCKS_NORMALIZED_SQL = `INSERT INTO message_blocks_normalized (block_id, message_id, normalized_content)
       SELECT
         mb.id,
         mb.message_id,
         chatdb_normalize(mb.content)
       FROM message_blocks mb
       WHERE mb.type = 'main_text' AND mb.content IS NOT NULL`

/**
 * Backfill of message_blocks_fts with EXPLICIT rowids taken from the
 * normalized table (LOCK-FTS-2 single source; LOCK-003 rowid identity).
 * Reading rowid from message_blocks_normalized guarantees FTS rowid ===
 * normalized rowid regardless of insertion order — no scan-order reliance.
 *
 * Like `CREATE_MESSAGE_BLOCKS_FTS_SQL` above, this is the 004 generation and is
 * no longer referenced: migration 004 leaves the 003-built FTS table intact,
 * and migration 022 rebuilds the index from external content instead.
 */
export const BACKFILL_MESSAGE_BLOCKS_FTS_SQL = `INSERT INTO message_blocks_fts (rowid, block_id, normalized_content)
       SELECT
         rowid,
         block_id,
         normalized_content
       FROM message_blocks_normalized`

/**
 * INSERT sync trigger (LOCK-FTS-6: post-rebuild behavior must match a
 * trigger-maintained DB). FTS delete uses the indexed rowid lookup.
 */
export const CREATE_MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_insert
       AFTER INSERT ON message_blocks
       BEGIN
         DELETE FROM message_blocks_fts WHERE rowid = (
           SELECT rowid FROM message_blocks_normalized WHERE block_id = NEW.id
         );
         DELETE FROM message_blocks_normalized WHERE block_id = NEW.id;
         INSERT INTO message_blocks_normalized (block_id, message_id, normalized_content)
         SELECT NEW.id, NEW.message_id, chatdb_normalize(NEW.content)
         WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
         INSERT INTO message_blocks_fts (rowid, block_id, normalized_content)
         SELECT last_insert_rowid(), NEW.id, chatdb_normalize(NEW.content)
         WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
       END`

/**
 * UPDATE sync trigger for content/type/message_id (LOCK-FTS-6). The prior
 * FTS document is removed by rowid via the indexed block_id lookup, then
 * both projection rows are re-inserted with the same fresh rowid.
 */
export const CREATE_MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_update
       AFTER UPDATE OF content, type, message_id ON message_blocks
       BEGIN
         DELETE FROM message_blocks_fts WHERE rowid = (
           SELECT rowid FROM message_blocks_normalized WHERE block_id = OLD.id
         );
         DELETE FROM message_blocks_normalized WHERE block_id = OLD.id;
         INSERT INTO message_blocks_normalized (block_id, message_id, normalized_content)
         SELECT NEW.id, NEW.message_id, chatdb_normalize(NEW.content)
         WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
         INSERT INTO message_blocks_fts (rowid, block_id, normalized_content)
         SELECT last_insert_rowid(), NEW.id, chatdb_normalize(NEW.content)
         WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
       END`

/**
 * DELETE sync trigger (LOCK-FTS-6). BEFORE DELETE: fires BEFORE the FK
 * CASCADE on message_blocks_normalized can remove the row, so the rowid
 * lookup still resolves. Removes exactly the prior block's FTS document via
 * indexed rowid lookup — no UNINDEXED block_id scan — then the normalized
 * row (cascade becomes a no-op). An AFTER DELETE trigger cannot work here:
 * the cascade deletes the normalized row first, leaving the rowid subquery
 * with NULL (LOCK-003 verified).
 */
export const CREATE_MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_delete
       BEFORE DELETE ON message_blocks
       BEGIN
         DELETE FROM message_blocks_fts WHERE rowid = (
           SELECT rowid FROM message_blocks_normalized WHERE block_id = OLD.id
         );
         DELETE FROM message_blocks_normalized WHERE block_id = OLD.id;
       END`

// ===========================================================================
// Migration 022 (current derived-projection generation) — FTS5
// external-content over message_blocks_normalized
// ===========================================================================
//
// Migration 004 left the FTS5 trigram table as a normal content-bearing table:
// FTS5 duplicated every normalized document into its private `_content` shadow
// table. Migration 022 rebuilds it as an external-content table whose content
// is `message_blocks_normalized` (content_rowid = its INTEGER PRIMARY KEY
// rowid), removing the duplicate `_content` shadow while preserving the exact
// (rowid, block_id, normalized_content) projection and every search semantic.
//
// External-content synchronization differs from a content-bearing table: FTS5
// no longer owns the content rows, so a delete must remove the index postings
// using the OLD indexed values BEFORE the content row disappears:
//
//   INSERT INTO message_blocks_fts(message_blocks_fts, rowid, block_id,
//                                 normalized_content)
//     SELECT 'delete', rowid, block_id, normalized_content
//     FROM message_blocks_normalized WHERE block_id = ...;
//
// A plain `DELETE FROM message_blocks_fts WHERE rowid = ...` cannot work in
// external-content mode. Trigger order therefore matters: INSERT/UPDATE are
// AFTER triggers that issue the FTS 'delete' before deleting/reinserting the
// normalized row, and DELETE is a BEFORE trigger because the
// message_blocks_normalized FK CASCADE would otherwise remove the content row
// before the old values could be read.

/** Migration 022 version key. */
export const MIGRATION_022_KEY = '022_fts_external_content'

/**
 * External-content FTS5 table over the normalized projection. `block_id` stays
 * UNINDEXED and is projected from the content table at query time; rowids are
 * the normalized INTEGER PRIMARY KEY rowids.
 */
export const CREATE_MESSAGE_BLOCKS_FTS_EXTERNAL_CONTENT_SQL = `CREATE VIRTUAL TABLE message_blocks_fts USING fts5(
        block_id UNINDEXED,
        normalized_content,
        content='message_blocks_normalized',
        content_rowid='rowid',
        tokenize='trigram'
      )`

/** FTS5 'rebuild' command: reconstruct the index from the external content. */
export const REBUILD_MESSAGE_BLOCKS_FTS_EXTERNAL_CONTENT_SQL = `INSERT INTO message_blocks_fts(message_blocks_fts) VALUES('rebuild')`

/**
 * INSERT sync trigger for external content. The FTS 'delete' uses the old
 * indexed values while the normalized row is still present; the FTS insert
 * reuses the rowid of the just-inserted normalized row.
 */
export const CREATE_MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER_EXTERNAL_CONTENT_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_insert
      AFTER INSERT ON message_blocks
      BEGIN
        INSERT INTO message_blocks_fts(message_blocks_fts, rowid, block_id, normalized_content)
        SELECT 'delete', rowid, block_id, normalized_content
        FROM message_blocks_normalized WHERE block_id = NEW.id;
        DELETE FROM message_blocks_normalized WHERE block_id = NEW.id;
        INSERT INTO message_blocks_normalized (block_id, message_id, normalized_content)
        SELECT NEW.id, NEW.message_id, chatdb_normalize(NEW.content)
        WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
        INSERT INTO message_blocks_fts (rowid, block_id, normalized_content)
        SELECT rowid, block_id, normalized_content
        FROM message_blocks_normalized WHERE block_id = NEW.id;
      END`

/** UPDATE sync trigger for content/type/message_id (external content). */
export const CREATE_MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER_EXTERNAL_CONTENT_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_update
      AFTER UPDATE OF content, type, message_id ON message_blocks
      BEGIN
        INSERT INTO message_blocks_fts(message_blocks_fts, rowid, block_id, normalized_content)
        SELECT 'delete', rowid, block_id, normalized_content
        FROM message_blocks_normalized WHERE block_id = OLD.id;
        DELETE FROM message_blocks_normalized WHERE block_id = OLD.id;
        INSERT INTO message_blocks_normalized (block_id, message_id, normalized_content)
        SELECT NEW.id, NEW.message_id, chatdb_normalize(NEW.content)
        WHERE NEW.type = 'main_text' AND NEW.content IS NOT NULL;
        INSERT INTO message_blocks_fts (rowid, block_id, normalized_content)
        SELECT rowid, block_id, normalized_content
        FROM message_blocks_normalized WHERE block_id = NEW.id;
      END`

/**
 * DELETE sync trigger (external content). BEFORE DELETE: the FK CASCADE on
 * message_blocks_normalized would remove the content row first, so the old
 * indexed values must be read and removed from the index while they exist.
 */
export const CREATE_MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER_EXTERNAL_CONTENT_SQL = `CREATE TRIGGER IF NOT EXISTS message_blocks_normalized_delete
      BEFORE DELETE ON message_blocks
      BEGIN
        INSERT INTO message_blocks_fts(message_blocks_fts, rowid, block_id, normalized_content)
        SELECT 'delete', rowid, block_id, normalized_content
        FROM message_blocks_normalized WHERE block_id = OLD.id;
        DELETE FROM message_blocks_normalized WHERE block_id = OLD.id;
      END`

/**
 * Derived-object drops in the mandatory safe order (LOCK-FTS-3/4): triggers
 * first (they reference the tables), then the FTS virtual table, then the
 * normalized table (its message_id index auto-drops with the table).
 * Candidate-only — migrations never drop the derived objects.
 */
export const DERIVED_PROJECTION_DROP_SQL: readonly string[] = [
  `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER}`,
  `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER}`,
  `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER}`,
  `DROP TABLE IF EXISTS ${MESSAGE_BLOCKS_FTS_TABLE}`,
  `DROP TABLE IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_TABLE}`
]

/**
 * Complete candidate rebuild sequence: drop-if-exists in safe order →
 * recreate the normalized table/index → create the external-content FTS table
 * and rebuild its index from the content table → recreate the three sync
 * triggers in external-content order.
 *
 * Currently UNREFERENCED (see the section header): the candidate-local helper
 * from the retired external-app import pipeline is gone, so nothing executes
 * this array. It describes the current-generation projection produced by
 * migration 022 — not a byte-for-byte copy of an existing database file.
 */
export const DERIVED_PROJECTION_REBUILD_SQL: readonly string[] = [
  ...DERIVED_PROJECTION_DROP_SQL,
  CREATE_MESSAGE_BLOCKS_NORMALIZED_SQL,
  CREATE_MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX_SQL,
  BACKFILL_MESSAGE_BLOCKS_NORMALIZED_SQL,
  CREATE_MESSAGE_BLOCKS_FTS_EXTERNAL_CONTENT_SQL,
  REBUILD_MESSAGE_BLOCKS_FTS_EXTERNAL_CONTENT_SQL,
  CREATE_MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER_EXTERNAL_CONTENT_SQL,
  CREATE_MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER_EXTERNAL_CONTENT_SQL,
  CREATE_MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER_EXTERNAL_CONTENT_SQL
]
// ===========================================================================
// Migration 004 preflight — FTS/normalized rowid parity (LOCK-001/002/003)
// ===========================================================================
//
// Migration 004 (frozen generation) no longer rebuilds the FTS trigram index for
// existing 003 databases: it verifies that the frozen 003 projections are
// mutually consistent FIRST, then rebuilds only `message_blocks_normalized`
// (preserving explicit rowids) and installs the rowid-addressable triggers,
// leaving `message_blocks_fts` physically intact (LOCK-002).
//
// The preflight establishes the exact bijection the current triggers rely on
// (LOCK-001 — never silently depend on rowid parity):
//
//   1. FTS outer scan — `message_blocks_fts` scanned ONCE, each row probing
//      `message_blocks_normalized` by rowid (indexed INTEGER PRIMARY KEY):
//        - `fts_without_normalized`: FTS documents whose rowid has no
//          normalized partner (orphan/missing normalized row, or FTS rowid
//          drift).
//        - `block_id_mismatch`: documents whose rowid exists in normalized
//          but whose block_id differs (rowid-addressable drift).
//      The FTS table sits on the LEFT of a LEFT JOIN, so the access plan is
//      deterministic at every scale: one FTS virtual-table scan with indexed
//      rowid probes into normalized — never an optimizer-chosen per-row FTS
//      re-scan (the anti-join shape is planner-dependent and must not be
//      relied on).
//   2. Row-count equality — `SELECT COUNT(*)` from both tables. Combined
//      with check 1 this closes the normalized→FTS direction: with
//      `fts_without_normalized = 0`, every FTS row has a distinct normalized
//      partner (FTS rowids are unique, so the mapping is injective →
//      F ≤ N); `N == F` therefore forces the mapping to be surjective too —
//      every normalized row HAS an FTS document at the same rowid. Both
//      COUNT(*) reads are index/docid iterations (no content reads).
//
// When all three conditions hold the two tables are in bijective
// (rowid, block_id) identity: every rowid is present in both tables, block_id
// agrees at every rowid, and row counts are equal — exactly the count/
// identity assumptions the rowid-addressed INSERT/UPDATE/DELETE triggers make
// (one FTS document per normalized row, addressed by the indexed rowid lookup
// instead of a scan of the UNINDEXED block_id).
//
// Complexity: the FTS `_content` projection is read exactly once (block_id is
// UNINDEXED in the frozen 003 schema, so a full virtual-table scan is
// unavoidable) plus O(rows) indexed rowid probes into normalized and two
// count iterations — O(rows · log rows) total, with NO rows materialized
// into JS (all checks run as aggregate SQL inside SQLite).
// ===========================================================================

/**
 * FTS outer parity query: counts FTS documents with no normalized rowid
 * partner, rowid-matched rows whose block_id differs, and rowid-matched rows
 * whose normalized content differs. One FTS scan plus indexed rowid probes
 * into `message_blocks_normalized`. The FTS table is the LEFT side of the
 * LEFT JOIN, so the plan is a stable single FTS scan at every scale — never
 * an optimizer-chosen per-row FTS re-scan. The content comparison reads
 * `f.normalized_content` (an FTS5 content shadow-table read) on the rows the
 * scan already visits — MARGINAL cost, no second scan (LOCK-001: no new FTS
 * full scan; the expected 120k-row preflight stays well under 10s).
 */
export const MIGRATION_004_PARITY_FTS_OUTER_SQL = `SELECT
  COALESCE(SUM(CASE WHEN n.rowid IS NULL THEN 1 ELSE 0 END), 0) AS fts_without_normalized,
  COALESCE(SUM(CASE WHEN n.rowid IS NOT NULL AND f.block_id IS NOT n.block_id THEN 1 ELSE 0 END), 0) AS block_id_mismatch,
  COALESCE(SUM(CASE WHEN n.rowid IS NOT NULL AND f.normalized_content IS NOT n.normalized_content THEN 1 ELSE 0 END), 0) AS content_mismatch
FROM message_blocks_fts f
LEFT JOIN message_blocks_normalized n ON n.rowid = f.rowid`

/** Normalized row count (index iteration — no content reads). */
export const MIGRATION_004_PARITY_NORMALIZED_COUNT_SQL = `SELECT COUNT(*) AS n FROM message_blocks_normalized`

/** FTS document count (docid iteration — no content reads). */
export const MIGRATION_004_PARITY_FTS_COUNT_SQL = `SELECT COUNT(*) AS n FROM message_blocks_fts`

/**
 * Canonical MAIN_TEXT count: `message_blocks` rows the projection triggers are
 * defined to mirror (`type = 'main_text' AND content IS NOT NULL`). A plain
 * b-tree table scan (no FTS interaction) — catches jointly stale projections
 * where BOTH derived tables agree with each other but disagree with the
 * canonical source (e.g. rows inserted while the sync triggers were absent).
 */
export const MIGRATION_004_PARITY_CANONICAL_COUNT_SQL = `SELECT COUNT(*) AS n FROM message_blocks WHERE type = 'main_text' AND content IS NOT NULL`

/**
 * FTS MATCH smoke (LOCK-SP-4 pattern): executes `MATCH ?` with the fixed
 * synthetic {@link FTS_SMOKE_TOKEN} to prove the FTS5 virtual table is
 * functionally queryable. A bounded trigram index lookup (`SCAN message_blocks_fts
 * VIRTUAL TABLE INDEX 0:M2`), never a full scan. A broken/unqueryable index
 * (e.g. the FTS object replaced by a non-FTS table, or a corrupt pre-state)
 * throws here while the structural/count checks above still pass — the smoke
 * is what fails the preflight closed.
 */
export const MIGRATION_004_FTS_SMOKE_SQL = `SELECT block_id FROM message_blocks_fts WHERE message_blocks_fts MATCH ? LIMIT 1`

/**
 * Result of the migration 004 FTS rowid parity preflight. All fields are
 * counts only — never block IDs, content, or paths (LOCK-PRIV).
 */
export interface FtsRowidParityResult {
  /** FTS documents whose rowid has no `message_blocks_normalized` partner. */
  ftsRowsWithoutNormalized: number
  /** Rowid-matched rows whose block_id differs between the two tables. */
  blockIdMismatches: number
  /** Rowid-matched rows whose normalized content differs between the two tables. */
  normalizedContentMismatches: number
  /** `message_blocks_normalized` row count. */
  normalizedRowCount: number
  /** `message_blocks_fts` document count. */
  ftsRowCount: number
  /**
   * Canonical MAIN_TEXT (`type = 'main_text' AND content IS NOT NULL`) row
   * count. Both derived projections must equal it; a mismatch means the two
   * projections are jointly stale relative to the canonical source.
   */
  canonicalMainTextRowCount: number
}

/**
 * Typed failure raised by migration 004's parity preflight (LOCK-003). The
 * message is a fixed, count-only classification of the drift — never block
 * IDs, content, SQL, or paths. Throwing inside the migration transaction
 * rolls the whole migration back atomically (004 stays unrecorded).
 *
 * When the failure source is a raw SQLite error (missing/unreadable/malformed
 * pre-state), the original error is preserved on `cause` for diagnostics but
 * is NEVER rendered into the outward message — the outward surface stays
 * count-only and identifier-free (LOCK-PRIV).
 */
export class MigrationFtsParityError extends Error {
  constructor(detail: string, cause?: unknown) {
    super(
      `Migration 004 FTS rowid parity preflight failed: ${detail}. ` +
        'The migration was rolled back; no projection changes were made.'
    )
    this.name = 'MigrationFtsParityError'
    if (cause !== undefined) {
      this.cause = cause
    }
  }
}

/**
 * Verify bidirectional (rowid, block_id, normalized_content) identity between
 * the frozen 003 projections on a pre-004 database, plus canonical-source
 * count parity and an FTS MATCH smoke. Pure read — never modifies state.
 *
 * Fails closed with a typed {@link MigrationFtsParityError} when any query
 * cannot execute (missing/unreadable/malformed pre-state, including a broken
 * FTS index the MATCH smoke cannot run), so a raw SQLite error (which can
 * carry object names) never escapes — the raw error is preserved as `cause`.
 *
 * @param rawSqlite  Raw better-sqlite3 handle of the pre-004 database.
 */
export function verifyFtsRowidParity(rawSqlite: Database.Database): FtsRowidParityResult {
  let ftsOuter: { fts_without_normalized: number; block_id_mismatch: number; content_mismatch: number }
  let normalizedCount: { n: number }
  let ftsCount: { n: number }
  let canonicalCount: { n: number }
  try {
    ftsOuter = rawSqlite.prepare(MIGRATION_004_PARITY_FTS_OUTER_SQL).get() as {
      fts_without_normalized: number
      block_id_mismatch: number
      content_mismatch: number
    }
    normalizedCount = rawSqlite.prepare(MIGRATION_004_PARITY_NORMALIZED_COUNT_SQL).get() as { n: number }
    ftsCount = rawSqlite.prepare(MIGRATION_004_PARITY_FTS_COUNT_SQL).get() as { n: number }
    canonicalCount = rawSqlite.prepare(MIGRATION_004_PARITY_CANONICAL_COUNT_SQL).get() as { n: number }
    // LOCK-SP-4-style FTS MATCH smoke: a MATCH execution that does not throw
    // proves the FTS5 virtual table is functionally queryable. Bounded trigram
    // lookup; a broken/unqueryable FTS throws here and fails the preflight.
    rawSqlite.prepare(MIGRATION_004_FTS_SMOKE_SQL).get(FTS_SMOKE_TOKEN)
  } catch (cause) {
    throw new MigrationFtsParityError('the projection tables are missing or unreadable (malformed pre-state)', cause)
  }
  return {
    ftsRowsWithoutNormalized: ftsOuter.fts_without_normalized,
    blockIdMismatches: ftsOuter.block_id_mismatch,
    normalizedContentMismatches: ftsOuter.content_mismatch,
    normalizedRowCount: normalizedCount.n,
    ftsRowCount: ftsCount.n,
    canonicalMainTextRowCount: canonicalCount.n
  }
}

/**
 * Unique structural index created by migration 021: a message belongs to at
 * most one group, enforced at the SQL level in addition to the
 * transaction-level guards on every membership writer. The legacy
 * per-message lookup index is intentionally kept (same both-indexes pattern
 * as file_references block/file lookups) so earlier migration assertions
 * stay byte-accurate; the planner uses the unique index for enforcement.
 */
export const TOPIC_SEGMENT_MESSAGES_MESSAGE_ID_UNIQ_INDEX = 'topic_segment_messages_message_id_uniq'

export interface SegmentSingleMembershipResult {
  /** Messages filed under more than one group. */
  multiFiledCount: number
}

/**
 * Typed failure raised by migration 021's single-membership preflight. The
 * message is a fixed, count-only classification — never message or group
 * IDs. Throwing inside the migration transaction rolls the whole migration
 * back atomically (021 stays unrecorded) and, crucially, performs no repair:
 * legacy overlaps are surfaced, never silently merged or deleted.
 */
export class MigrationSegmentMembershipError extends Error {
  constructor(detail: string, cause?: unknown) {
    super(
      `Migration 021 single-membership preflight failed: ${detail}. ` +
        'The migration was rolled back; no membership changes were made and no overlap was repaired.'
    )
    this.name = 'MigrationSegmentMembershipError'
    if (cause !== undefined) {
      this.cause = cause
    }
  }
}

/**
 * Verify single membership on a pre-021 database: no message may be filed
 * under more than one group. Pure read — never modifies state.
 *
 * Fails closed with a typed {@link MigrationSegmentMembershipError} when any
 * message is multi-filed, or when the membership table cannot be read
 * (missing/unreadable pre-state).
 *
 * @param rawSqlite  Raw better-sqlite3 handle of the pre-021 database.
 */
export function verifySegmentSingleMembership(rawSqlite: Database.Database): SegmentSingleMembershipResult {
  let rows: Array<{ n: number }>
  try {
    rows = rawSqlite
      .prepare(
        `SELECT COUNT(*) AS n FROM (SELECT message_id FROM topic_segment_messages GROUP BY message_id HAVING COUNT(DISTINCT segment_id) > 1)`
      )
      .all() as Array<{ n: number }>
  } catch (cause) {
    throw new MigrationSegmentMembershipError(
      'the membership table is missing or unreadable (malformed pre-state)',
      cause
    )
  }
  const multiFiledCount = rows[0]?.n ?? 0
  if (multiFiledCount > 0) {
    throw new MigrationSegmentMembershipError(
      `${multiFiledCount} message(s) filed under more than one group — resolve overlaps before upgrading; nothing was changed`
    )
  }
  return { multiFiledCount: 0 }
}

/**
 * Migration 022 postflight projection-drift probe: normalized rows whose
 * `block_id` has no canonical block, or whose `message_id` disagrees with the
 * canonical block's. `block_id`/`message_id` are projected from the content
 * table in external-content mode, so agreement must be read against the
 * canonical row. Count only — never block IDs or content.
 *
 * The three count probes this verifier uses are the migration-004 parity
 * constants ({@link MIGRATION_004_PARITY_CANONICAL_COUNT_SQL},
 * {@link MIGRATION_004_PARITY_NORMALIZED_COUNT_SQL},
 * {@link MIGRATION_004_PARITY_FTS_COUNT_SQL}); this is the one probe 022 adds.
 */
export const MIGRATION_022_POSTFLIGHT_PROJECTION_DRIFT_SQL = `SELECT COUNT(*) AS n FROM message_blocks_normalized n
         LEFT JOIN message_blocks mb ON mb.id = n.block_id
         WHERE mb.id IS NULL OR n.message_id != mb.message_id`
/**
 * Typed failure raised by migration 022's preflight/postflight. The message is
 * a fixed, count-only classification — never block IDs or content. Throwing
 * inside the migration transaction rolls the whole migration back atomically
 * (022 stays unrecorded) and leaves the migration-004 projection intact.
 */
export class MigrationFtsExternalContentError extends Error {
  constructor(detail: string, cause?: unknown) {
    super(
      `Migration 022 FTS external-content check failed: ${detail}. ` +
        'The migration was rolled back; the existing search projection was not changed.'
    )
    this.name = 'MigrationFtsExternalContentError'
    if (cause !== undefined) {
      this.cause = cause
    }
  }
}

/**
 * Verify that the external-content FTS index agrees with its content table and
 * with the canonical MAIN_TEXT rows. Pure read except for the FTS5
 * integrity-check special command, which mutates nothing.
 *
 * Fails closed with {@link MigrationFtsExternalContentError} on count drift,
 * on block_id/message_id projection drift, or when FTS5 reports index drift
 * (rank-1 integrity-check) / an unreadable index.
 *
 * @param rawSqlite  Raw better-sqlite3 handle inside the migration transaction.
 */
export function verifyFtsExternalContentIntegrity(rawSqlite: Database.Database): void {
  let canonicalCount: { n: number }
  let normalizedCount: { n: number }
  let ftsCount: { n: number }
  let projectionDrift: { n: number }
  try {
    canonicalCount = rawSqlite.prepare(MIGRATION_004_PARITY_CANONICAL_COUNT_SQL).get() as { n: number }
    normalizedCount = rawSqlite.prepare(MIGRATION_004_PARITY_NORMALIZED_COUNT_SQL).get() as { n: number }
    ftsCount = rawSqlite.prepare(MIGRATION_004_PARITY_FTS_COUNT_SQL).get() as { n: number }
    // block_id / message_id are projected from the content table in
    // external-content mode, so an agreement check must read them back through
    // the canonical row.
    projectionDrift = rawSqlite.prepare(MIGRATION_022_POSTFLIGHT_PROJECTION_DRIFT_SQL).get() as { n: number }
  } catch (cause) {
    throw new MigrationFtsExternalContentError(
      'the projection tables are missing or unreadable (malformed pre-state)',
      cause
    )
  }

  const drift: string[] = []
  if (canonicalCount.n !== normalizedCount.n) {
    drift.push(`${canonicalCount.n} canonical MAIN_TEXT row(s) vs ${normalizedCount.n} normalized row(s)`)
  }
  if (canonicalCount.n !== ftsCount.n) {
    drift.push(`${canonicalCount.n} canonical MAIN_TEXT row(s) vs ${ftsCount.n} FTS document(s)`)
  }
  if (projectionDrift.n > 0) {
    drift.push(`${projectionDrift.n} normalized row(s) without a canonical block or with a different message_id`)
  }

  // rank-1 integrity-check additionally cross-checks every index posting
  // against the content table — the only probe that sees external-content
  // index drift (COUNT(*)/rank-0/PRAGMA integrity_check are all blind to it).
  try {
    runFtsRank1IntegrityCheck(rawSqlite, MESSAGE_BLOCKS_FTS_TABLE)
  } catch (cause) {
    throw new MigrationFtsExternalContentError(
      'the FTS index does not agree with its content table (index drift or malformed index)',
      cause
    )
  }

  if (drift.length > 0) {
    throw new MigrationFtsExternalContentError(drift.join('; '))
  }
}

/**
 * Registry of all known migrations in execution order.
 * New migrations MUST be appended at the end. Never reorder or remove entries.
 */
export const MIGRATIONS: MigrationEntry[] = [
  {
    key: '001_initial_schema',
    description:
      'Create initial chat.db schema: topics, messages, message_blocks, topic_segments, topic_segment_messages, file_references',
    sql: [
      `CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        assistant_id TEXT,
        name TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT,
        extra TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL REFERENCES topics(id),
        role TEXT,
        content TEXT,
        status TEXT,
        ask_id TEXT,
        model TEXT,
        created_at TEXT,
        sort_order INTEGER,
        extra TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS messages_topic_id_sort_order_idx ON messages(topic_id, sort_order)`,
      `CREATE TABLE IF NOT EXISTS message_blocks (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id),
        type TEXT,
        content TEXT,
        sort_order INTEGER,
        extra TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS message_blocks_message_id_sort_order_idx ON message_blocks(message_id, sort_order)`,
      `CREATE TABLE IF NOT EXISTS topic_segments (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL REFERENCES topics(id),
        sort_order INTEGER,
        extra TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS topic_segments_topic_id_sort_order_idx ON topic_segments(topic_id, sort_order)`,
      `CREATE TABLE IF NOT EXISTS topic_segment_messages (
        segment_id TEXT NOT NULL REFERENCES topic_segments(id),
        message_id TEXT NOT NULL REFERENCES messages(id),
        sort_order INTEGER,
        PRIMARY KEY (segment_id, message_id)
      )`,
      `CREATE TABLE IF NOT EXISTS file_references (
        id TEXT PRIMARY KEY,
        message_id TEXT REFERENCES messages(id),
        file_id TEXT NOT NULL,
        file_name TEXT,
        file_path TEXT,
        file_type TEXT,
        count INTEGER,
        extra TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS file_references_message_id_idx ON file_references(message_id)`,
      `CREATE INDEX IF NOT EXISTS file_references_file_id_idx ON file_references(file_id)`
    ]
  },

  // =========================================================================
  // 002 — Corrective schema migration (append-only, never edit 001)
  // =========================================================================
  //
  // Changes:
  // - messages: add assistant_id, model_id, updated_at; sort_order NOT NULL DEFAULT 0; CASCADE on topic_id FK
  // - message_blocks: add status, created_at, updated_at; sort_order NOT NULL DEFAULT 0; CASCADE on message_id FK
  // - topic_segments: add name, created_at, updated_at; sort_order NOT NULL DEFAULT 0; CASCADE on topic_id FK
  // - topic_segment_messages: sort_order NOT NULL DEFAULT 0; CASCADE on both FKs; add indexes
  // - file_references: replace message_id with block_id (NOT NULL), CASCADE, UNIQUE(block_id, file_id)
  // - indexes: topics trash, messages assistant_id, segment order, message cleanup, file block/file
  //
  // Migration policy for file_references block_id derivation:
  //   Existing001 file_references link to messages, not blocks. We derive
  //   block_id by joining message_blocks on message_id and matching the
  //   file block's extra JSON file.id to the file_reference's file_id.
  //   Rows where no matching block can be found are dropped (orphaned
  //   references). This is safe because001 has not been released in
  //   production; any existing data is test/development data.
  //
  // Technique: safe SQLite table-rebuild (CREATE new → INSERT SELECT →
  // DROP old → RENAME new). PRAGMA defer_foreign_keys defers FK checks
  // until COMMIT so DROP TABLE succeeds mid-migration.
  // =========================================================================
  {
    key: '002_corrective_schema',
    description: 'Corrective schema: explicit columns, CASCADE FKs, block_id file references, indexes',
    sql: [
      // NOTE: FK enforcement is temporarily disabled at the raw sqlite level
      // by runMigrations() before executing this migration. This is necessary
      // because Drizzle uses SAVEPOINT internally, making PRAGMA defer_foreign_keys
      // ineffective.

      // ---- messages rebuild ----
      `CREATE TABLE "messages_new" (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        role TEXT,
        content TEXT,
        status TEXT,
        ask_id TEXT,
        model TEXT,
        model_id TEXT,
        assistant_id TEXT,
        created_at TEXT,
        updated_at TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        extra TEXT
      )`,
      `INSERT INTO "messages_new"
        (id, topic_id, role, content, status, ask_id, model, model_id, assistant_id, created_at, updated_at, sort_order, extra)
       SELECT
        id, topic_id, role, content, status, ask_id, model,
        json_extract(extra, '$.modelId'),
        json_extract(extra, '$.assistantId'),
        created_at,
        COALESCE(json_extract(extra, '$.updatedAt'), created_at),
        COALESCE(sort_order, 0),
        extra
       FROM "messages"`,
      'DROP TABLE "messages"',
      'ALTER TABLE "messages_new" RENAME TO "messages"',

      // ---- message_blocks rebuild ----
      `CREATE TABLE "message_blocks_new" (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        type TEXT,
        content TEXT,
        status TEXT,
        created_at TEXT,
        updated_at TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        extra TEXT
      )`,
      `INSERT INTO "message_blocks_new"
        (id, message_id, type, content, status, created_at, updated_at, sort_order, extra)
       SELECT
        id, message_id, type, content,
        json_extract(extra, '$.status'),
        json_extract(extra, '$.createdAt'),
        json_extract(extra, '$.updatedAt'),
        COALESCE(sort_order, 0),
        extra
       FROM "message_blocks"`,
      'DROP TABLE "message_blocks"',
      'ALTER TABLE "message_blocks_new" RENAME TO "message_blocks"',

      // ---- topic_segments rebuild ----
      `CREATE TABLE "topic_segments_new" (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        name TEXT,
        created_at TEXT,
        updated_at TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        extra TEXT
      )`,
      `INSERT INTO "topic_segments_new"
        (id, topic_id, name, created_at, updated_at, sort_order, extra)
       SELECT
        id, topic_id,
        json_extract(extra, '$.name'),
        json_extract(extra, '$.createdAt'),
        json_extract(extra, '$.updatedAt'),
        COALESCE(sort_order, 0),
        extra
       FROM "topic_segments"`,
      'DROP TABLE "topic_segments"',
      'ALTER TABLE "topic_segments_new" RENAME TO "topic_segments"',

      // ---- topic_segment_messages rebuild ----
      `CREATE TABLE "topic_segment_messages_new" (
        segment_id TEXT NOT NULL REFERENCES topic_segments(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (segment_id, message_id)
      )`,
      `INSERT INTO "topic_segment_messages_new" (segment_id, message_id, sort_order)
       SELECT segment_id, message_id, COALESCE(sort_order, 0)
       FROM "topic_segment_messages"`,
      'DROP TABLE "topic_segment_messages"',
      'ALTER TABLE "topic_segment_messages_new" RENAME TO "topic_segment_messages"',

      // ---- file_references rebuild (message_id → block_id) ----
      //
      // Two-phase deterministic resolution:
      //   Phase 1 — Resolve each001 reference to exactly one eligible
      //     file block using ROW_NUMBER() PARTITION BY fr.id
      //     ORDER BY mb.sort_order ASC, mb.id ASC. This guarantees
      //     a single, deterministic block per reference even when
      //     multiple file blocks in the same message match the file_id.
      //   Phase 2 — Collapse duplicate references by the resulting
      //     (block_id, file_id) using lowest reference id (deterministic
      //     winner). The winner's complete metadata is preserved.
      //
      // Orphan rows (no matching block) are dropped by the INNER JOIN.
      // The result is at most one row per (block_id, file_id) pair.
      `CREATE TABLE "file_references_new" (
        id TEXT PRIMARY KEY,
        block_id TEXT NOT NULL REFERENCES message_blocks(id) ON DELETE CASCADE,
        file_id TEXT NOT NULL,
        file_name TEXT,
        file_path TEXT,
        file_type TEXT,
        count INTEGER,
        extra TEXT
      )`,
      `INSERT INTO "file_references_new"
        (id, block_id, file_id, file_name, file_path, file_type, count, extra)
       WITH resolved_refs AS (
         SELECT
           fr.id AS ref_id,
           mb.block_id,
           fr.file_id,
           fr.file_name,
           fr.file_path,
           fr.file_type,
           fr.count,
           fr.extra,
           ROW_NUMBER() OVER (
             PARTITION BY fr.id
             ORDER BY mb.sort_order ASC, mb.block_id ASC
           ) AS block_rn
         FROM "file_references" fr
         INNER JOIN (
           SELECT
             message_id,
             json_extract(extra, '$.file.id') AS derived_file_id,
             id AS block_id,
             sort_order
           FROM "message_blocks"
           WHERE type = 'file'
         ) mb
           ON mb.message_id = fr.message_id
           AND mb.derived_file_id = fr.file_id
       ),
       deduplicated AS (
         SELECT
           ref_id,
           block_id,
           file_id,
           file_name,
           file_path,
           file_type,
           count,
           extra,
           ROW_NUMBER() OVER (
             PARTITION BY block_id, file_id
             ORDER BY ref_id ASC
           ) AS rn
         FROM resolved_refs
         WHERE block_rn = 1
       )
       SELECT ref_id, block_id, file_id, file_name, file_path, file_type, count, extra
       FROM deduplicated
       WHERE rn = 1`,
      'DROP TABLE "file_references"',
      'ALTER TABLE "file_references_new" RENAME TO "file_references"',

      // ---- indexes ----
      // topics: trash filtering
      'CREATE INDEX IF NOT EXISTS topics_deleted_at_idx ON topics(deleted_at)',

      // messages: topic sort order (recreated after table rebuild)
      'CREATE INDEX IF NOT EXISTS messages_topic_id_sort_order_idx ON messages(topic_id, sort_order)',
      // messages: assistant queries
      'CREATE INDEX IF NOT EXISTS messages_assistant_id_idx ON messages(assistant_id)',

      // message_blocks: message sort order (recreated after table rebuild)
      'CREATE INDEX IF NOT EXISTS message_blocks_message_id_sort_order_idx ON message_blocks(message_id, sort_order)',

      // topic_segments: topic sort order (recreated after table rebuild)
      'CREATE INDEX IF NOT EXISTS topic_segments_topic_id_sort_order_idx ON topic_segments(topic_id, sort_order)',

      // topic_segment_messages: segment order + message cleanup
      'CREATE INDEX IF NOT EXISTS topic_segment_messages_segment_id_sort_order_idx ON topic_segment_messages(segment_id, sort_order)',
      'CREATE INDEX IF NOT EXISTS topic_segment_messages_message_id_idx ON topic_segment_messages(message_id)',

      // file_references: block and file lookups, uniqueness via named index
      'CREATE INDEX IF NOT EXISTS file_references_block_id_idx ON file_references(block_id)',
      'CREATE INDEX IF NOT EXISTS file_references_file_id_idx ON file_references(file_id)',
      'CREATE UNIQUE INDEX IF NOT EXISTS file_references_block_id_file_id_uniq ON file_references(block_id, file_id)'
    ]
  },

  // =========================================================================
  // 003 — FTS5 normalized search projection (Phase 5.1B-2) — FROZEN
  // =========================================================================
  //
  // Adds a normalized content projection for FTS5 trigram search.
  //
  // Tables:
  // - message_blocks_normalized: stores normalized (markdown-stripped, CRLF→LF)
  //   content for each MAIN_TEXT block. Contains block_id, message_id, and
  //   normalized_content columns (block_id TEXT PRIMARY KEY).
  // - message_blocks_fts: FTS5 trigram virtual table over normalized_content.
  //
  // Triggers:
  // - message_blocks_normalized_insert: fires on INSERT into message_blocks.
  //   For MAIN_TEXT blocks, calls chatdb_normalize() to populate normalized_content.
  // - message_blocks_normalized_update: fires on UPDATE of content/type in message_blocks.
  //   For MAIN_TEXT blocks, calls chatdb_normalize() to refresh normalized_content.
  //   For non-MAIN_TEXT or type transitions, deletes the projection row.
  // - message_blocks_normalized_delete: fires on DELETE from message_blocks.
  //   Removes the projection row.
  //
  // The chatdb_normalize() scalar function must be registered on the raw
  // better-sqlite3 connection before this migration runs. It reproduces
  // normalizeText(stripMarkdownFormatting(content)).
  //
  // LOCK-5125: FTS is a candidate accelerator, not semantic authority.
  // Every result must pass the shared exact regex matcher.
  //
  // FROZEN (LOCK-FTS-2/-6 historical): this entry is assembled from the
  // MIGRATION_003_* legacy constants and is byte-identical to the released
  // migration. NEVER edit it. Migration 004 upgrades the schema it creates
  // (stable FTS rowid identity) and migration 022 replaces its FTS object with
  // external content; the CREATE_MESSAGE_BLOCKS_*_SQL constants belong to the
  // frozen 004 generation.
  // =========================================================================

  {
    key: '003_fts5_normalized_search',
    description: 'FTS5 normalized search projection: block_normalized table, trigram FTS, and synchronization triggers',
    sql: [
      MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_SQL,
      MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX_SQL,
      MIGRATION_003_CREATE_MESSAGE_BLOCKS_FTS_SQL,
      MIGRATION_003_BACKFILL_MESSAGE_BLOCKS_NORMALIZED_SQL,
      MIGRATION_003_BACKFILL_MESSAGE_BLOCKS_FTS_SQL,
      MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER_SQL,
      MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER_SQL,
      MIGRATION_003_CREATE_MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER_SQL
    ]
  },

  // =========================================================================
  // 004 — FTS rowid identity (LOCK-001/002/003/004)
  // =========================================================================
  //
  // Problem: migration 003's FTS sync triggers remove a block's FTS document
  // with `DELETE FROM message_blocks_fts WHERE block_id = NEW.id`. block_id
  // is UNINDEXED in the FTS5 virtual table, so every streaming
  // block-content update scans the ENTIRE virtual table (measured ~1.6–2.4s
  // at 2.15GB/120k rows, growing past 4s after churn — ~95–99% of the
  // update cost; see the phase benchmarks).
  //
  // Fix (collision-free, no hashes): give every normalized row a stable
  // integer PRIMARY KEY (`rowid INTEGER PRIMARY KEY AUTOINCREMENT`) and reuse
  // that rowid as the `message_blocks_fts` rowid. Triggers then remove the
  // exact prior FTS document via
  //   DELETE FROM message_blocks_fts WHERE rowid = (
  //     SELECT rowid FROM message_blocks_normalized WHERE block_id = OLD.id
  //   )
  // — an indexed lookup on the UNIQUE block_id plus a direct FTS5 rowid
  // delete (O(log n)); no full virtual-table scan. FTS content, the
  // `block_id` projection column, search semantics, and the shared exact
  // regex matcher (LOCK-5125) are unchanged.
  //
  // Existing-003 databases — verified no-rebuild (LOCK-002):
  //   For every pre-004 DB, the preflight FIRST verifies bidirectional
  //   (rowid, block_id) identity between `message_blocks_normalized` and
  //   `message_blocks_fts` (verifyFtsRowidParity — LOCK-001). The frozen 003
  //   DDL/triggers make this parity a structural invariant (identical
  //   backfill scans + identical per-trigger DELETE+INSERT sequences with
  //   empirically identical rowid allocators), but the migration never
  //   silently depends on it: drift or a malformed pre-state fails closed
  //   with a typed MigrationFtsParityError and a full transaction rollback
  //   (LOCK-003). On verified parity the FTS virtual table is left physically
  //   intact — no DROP/CREATE, no trigram backfill; only
  //   `message_blocks_normalized` is rebuilt into the stable AUTOINCREMENT
  //   rowid mapping (explicit rowids preserved, sqlite_sequence auto-seeded
  //   to MAX by SQLite's documented explicit-rowid behavior) and the current
  //   triggers are installed.
  //
  // Migration steps (all inside one transaction; rollback-safe):
  //   [preflight] Verify FTS/normalized (rowid, block_id) identity — fail
  //               closed (typed error + rollback) on any drift/malformed state.
  //   1. Drop the three sync triggers (they reference the tables being
  //      rebuilt and are replaced with rowid-identity versions).
  //   2. Rebuild message_blocks_normalized only: RENAME the old (003) table
  //      aside, CREATE the new rowid-identity table from the current
  //      constant, INSERT SELECT with EXPLICIT rowid (rowids preserved —
  //      AUTOINCREMENT's sqlite_sequence is seeded to MAX by SQLite's
  //      documented explicit-rowid behavior), DROP the old table, recreate
  //      the message_id index.
  //   3. Recreate the three sync triggers from the current constants.
  //   message_blocks_fts is NOT touched: verified parity guarantees its
  //   (rowid, block_id) content already matches the rebuilt normalized table.
  //
  // Fresh databases (LOCK-004): the fresh 001→002→003 path lands in the same
  // verified state (003 backfills both tables in lockstep, so parity holds and
  // 004 takes the no-rebuild path). Migration 022 later replaces the FTS object
  // with external content; that is a separate migration, not a 004 branch.
  //
  // Idempotence: recorded in migration_state exactly once; every statement
  // is IF EXISTS/IF NOT EXISTS safe; a mid-migration failure (including the
  // parity preflight) rolls back the whole transaction, leaving the pre-004
  // schema intact and 004 unrecorded (re-run resumes from the untouched
  // state).
  // =========================================================================

  {
    key: '004_fts_rowid_identity',
    description:
      'Stable FTS rowid identity: parity-verified no-rebuild — normalized projection rebuilt with INTEGER PRIMARY KEY rowid reused as the FTS rowid, FTS index kept physically intact; triggers delete by indexed rowid instead of scanning UNINDEXED block_id',
    preflight: (rawSqlite) => {
      const parity = verifyFtsRowidParity(rawSqlite)
      const drift: string[] = []
      if (parity.ftsRowsWithoutNormalized > 0) {
        drift.push(`${parity.ftsRowsWithoutNormalized} FTS document(s) with no normalized rowid`)
      }
      if (parity.normalizedRowCount !== parity.ftsRowCount) {
        drift.push(
          `${parity.normalizedRowCount} normalized row(s) vs ${parity.ftsRowCount} FTS document(s) — row counts differ`
        )
      }
      if (parity.canonicalMainTextRowCount !== parity.normalizedRowCount) {
        drift.push(
          `${parity.canonicalMainTextRowCount} canonical MAIN_TEXT row(s) vs ${parity.normalizedRowCount} normalized row(s) — jointly stale projections`
        )
      }
      if (parity.blockIdMismatches > 0) {
        drift.push(`${parity.blockIdMismatches} rowid-matched row(s) with a different block_id`)
      }
      if (parity.normalizedContentMismatches > 0) {
        drift.push(`${parity.normalizedContentMismatches} rowid-matched row(s) with different normalized content`)
      }
      if (drift.length > 0) {
        throw new MigrationFtsParityError(drift.join('; '))
      }
    },
    sql: [
      `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER}`,
      `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER}`,
      `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER}`,
      `ALTER TABLE message_blocks_normalized RENAME TO message_blocks_normalized_mig_old`,
      CREATE_MESSAGE_BLOCKS_NORMALIZED_SQL,
      `INSERT INTO message_blocks_normalized (rowid, block_id, message_id, normalized_content)
       SELECT rowid, block_id, message_id, normalized_content
       FROM message_blocks_normalized_mig_old`,
      `DROP TABLE message_blocks_normalized_mig_old`,
      CREATE_MESSAGE_BLOCKS_NORMALIZED_MESSAGE_ID_INDEX_SQL,
      CREATE_MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER_SQL,
      CREATE_MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER_SQL,
      CREATE_MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER_SQL
    ]
  },
  {
    key: '015_thinking_block_order_repair',
    description:
      'Additive compatibility repair for inverted THINKING/MAIN_TEXT order: for assistant messages with exactly two blocks consisting of one thinking and one main_text, canonical order is thinking then main_text; repair only rows whose current authoritative order (sort_order ASC, id ASC) is main_text then thinking',
    sql: [
      `WITH candidate AS (
        SELECT mb.message_id
        FROM message_blocks mb
        JOIN messages m ON m.id = mb.message_id
        WHERE m.role = 'assistant'
        GROUP BY mb.message_id
        HAVING COUNT(*) = 2
          AND SUM(CASE WHEN type = 'thinking' THEN 1 ELSE 0 END) = 1
          AND SUM(CASE WHEN type = 'main_text' THEN 1 ELSE 0 END) = 1
      ),
      ranked AS (
        SELECT id, message_id, type, sort_order,
               ROW_NUMBER() OVER (PARTITION BY message_id ORDER BY sort_order ASC, id ASC) AS rn
        FROM message_blocks
        WHERE message_id IN (SELECT message_id FROM candidate)
      ),
      inverted AS (
        SELECT r1.message_id, r1.id AS main_id, r2.id AS thinking_id
        FROM ranked r1
        JOIN ranked r2 ON r1.message_id = r2.message_id
        WHERE r1.rn = 1 AND r2.rn = 2 AND r1.type = 'main_text' AND r2.type = 'thinking'
      )
      UPDATE message_blocks SET sort_order = CASE
        WHEN id IN (SELECT thinking_id FROM inverted) THEN 0
        WHEN id IN (SELECT main_id FROM inverted) THEN 1
        ELSE sort_order
      END
      WHERE id IN (SELECT thinking_id FROM inverted UNION ALL SELECT main_id FROM inverted)`
    ]
  },
  {
    key: '016_topic_branches',
    description:
      'Topic-internal branch model: topic_branches stores one row per internal branch node (id PK, topic_id CASCADE, nullable parent_branch_id self-CASCADE, anchor_message_id, name, timestamps); messages gains nullable branch_id (NULL = main route, non-NULL = owned by that branch, CASCADE on branch delete). Drops the unshipped wrong child-topic lineage table if present (disposable, never released). Existing topics/messages become main-route (branch_id NULL); no backfill. FTS/triggers untouched.',
    sql: [
      `DROP TABLE IF EXISTS topic_branches`,
      `CREATE TABLE IF NOT EXISTS topic_branches (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        parent_branch_id TEXT REFERENCES topic_branches(id) ON DELETE CASCADE,
        anchor_message_id TEXT NOT NULL,
        name TEXT,
        created_at TEXT,
        updated_at TEXT,
        extra TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS topic_branches_topic_id_idx ON topic_branches(topic_id)`,
      `CREATE INDEX IF NOT EXISTS topic_branches_parent_branch_id_idx ON topic_branches(parent_branch_id)`,
      `CREATE INDEX IF NOT EXISTS topic_branches_anchor_message_id_idx ON topic_branches(anchor_message_id)`,
      `ALTER TABLE messages ADD COLUMN branch_id TEXT REFERENCES topic_branches(id) ON DELETE CASCADE`,
      `CREATE INDEX IF NOT EXISTS messages_branch_id_idx ON messages(branch_id)`,
      `CREATE INDEX IF NOT EXISTS messages_topic_id_branch_id_sort_order_idx ON messages(topic_id, branch_id, sort_order)`
    ]
  },
  {
    key: '017_cleanup_route_message_overlay',
    description:
      'Idempotent cleanup of the unshipped 017 route-local mutation overlay model (never released): drops the ghost message_route_overlays table and its indexes if present and clears the stale 017_route_message_overlay migration_state row. Fresh databases are a no-op; old dev databases recover the branch_id-ownership + topic_branches-ancestry model. The 017 number is burned and never reused; the next future migration must be 018.',
    sql: [
      `DROP TABLE IF EXISTS message_route_overlays`,
      `DROP INDEX IF EXISTS message_route_overlays_topic_id_idx`,
      `DROP INDEX IF EXISTS message_route_overlays_route_key_idx`,
      `DROP INDEX IF EXISTS message_route_overlays_message_id_idx`,
      `DROP INDEX IF EXISTS message_route_overlays_topic_route_message_idx`,
      `DROP INDEX IF EXISTS message_route_overlays_topic_route_idx`,
      `DELETE FROM migration_state WHERE key='017_route_message_overlay'`
    ]
  },
  {
    key: '018_topic_references',
    description:
      'Cross-topic history reference (Reference/Copy = Reference): topic_references stores one row per reference target topic (target_topic_id PK, CASCADE on target delete) with the source topic id (plain TEXT, deliberately NOT a FK and NOT CASCADE so deleting the source never deletes the target), nullable source branch route, and the precise anchor endpoint message id. The target effective route begins with a live stable-ID prefix of the source route through the anchor; no message/block/file duplication and no COW. Local-only. Additive; existing topics/messages are unaffected (no reference rows). FTS/triggers untouched.',
    sql: [
      `CREATE TABLE IF NOT EXISTS topic_references (
        target_topic_id TEXT PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
        source_topic_id TEXT NOT NULL,
        source_branch_id TEXT,
        anchor_message_id TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT,
        extra TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS topic_references_source_topic_id_idx ON topic_references(source_topic_id)`
    ]
  },
  {
    key: '019_retire_segment_fold',
    description:
      'Retire the group-level collapse marker: a collapsed message group is no longer a context mutation, so `topic_segments.extra.folded` is inert data and is removed here. Only that one segment overflow key is touched — every other segment extra key (color, foldSelected, useful, unknown) and every membership row survive byte-semantics-preserved, and `messages.extra` is never rewritten, so message-level fold markers are untouched. Idempotent: a re-run matches no rows (the key is gone) and rewriting a row without the key would be a no-op; NULL/non-JSON extra is skipped. Groups therefore reappear expanded on the next read.',
    sql: [
      `UPDATE topic_segments
         SET extra = json_remove(extra, '$.folded')
       WHERE extra IS NOT NULL
         AND json_valid(extra)
         AND json_type(extra, '$.folded') IS NOT NULL`
    ]
  },
  {
    key: '020_topic_segment_header_identity',
    description:
      'Give a message group a persisted, stable head identity: `topic_segments.header_message_id` is the group member that was first at creation, and it is never re-derived from a rendered window or recomputed when membership changes. Additive nullable column (no table rebuild); existing groups are backfilled deterministically from authority membership order (`sort_order ASC, message_id ASC` first member). A group whose head row later leaves the group is repaired to its first surviving member by Main, so a NULL head only ever means "this group has no resolvable member" (empty membership), never a silently different identity. Membership rows, segment overflow keys and messages are untouched.',
    sql: [
      `ALTER TABLE topic_segments ADD COLUMN header_message_id TEXT`,
      `UPDATE topic_segments
          SET header_message_id = (
                SELECT m.message_id
                  FROM topic_segment_messages m
                 WHERE m.segment_id = topic_segments.id
                 ORDER BY m.sort_order ASC, m.message_id ASC
                 LIMIT 1
              )
        WHERE header_message_id IS NULL`
    ]
  },
  {
    key: '021_topic_segment_single_membership',
    description:
      'Enforce the single-membership invariant at the SQL level: a unique index on topic_segment_messages(message_id) so a message can be filed under at most one group. The fail-closed preflight rejects any pre-existing multi-filed message before DDL and performs no repair — overlaps are surfaced, never silently merged or deleted. The legacy per-message lookup index is kept; no membership row, segment row, or message is rewritten.',
    preflight: (rawSqlite) => {
      verifySegmentSingleMembership(rawSqlite)
    },
    sql: [
      `CREATE UNIQUE INDEX IF NOT EXISTS ${TOPIC_SEGMENT_MESSAGES_MESSAGE_ID_UNIQ_INDEX} ON topic_segment_messages(message_id)`
    ]
  },

  // =========================================================================
  // 022 — FTS5 external content (current derived-projection generation)
  // =========================================================================
  //
  // Upgrades the migration-004 FTS generation from a content-bearing FTS5
  // table (private `_content` shadow duplicating every normalized document) to
  // an external-content table over `message_blocks_normalized`.
  //
  // Safety:
  //   [preflight] Re-verify the migration-004 invariants (FTS/normalized rowid
  //               bijection, block_id/content agreement, canonical count
  //               parity, FTS MATCH smoke) — fail closed on any drift/malformed
  //               pre-state BEFORE any DDL.
  //   1. Drop the three sync triggers.
  //   2. Drop the content-bearing FTS virtual table (its `_content` shadow goes
  //      with it; `message_blocks_normalized` — the single stored copy — is
  //      never dropped or rewritten, so rowids and their meaning are preserved).
  //   3. Create the external-content FTS virtual table and rebuild the index
  //      from the content table.
  //   4. Recreate the three sync triggers in external-content order
  //      ('delete' with the OLD indexed values before the content row changes).
  //   [postflight] Cross-check the rebuilt index against its content: canonical
  //               count parity, projection agreement, and the FTS5 rank-1
  //               integrity-check. A throw rolls everything back.
  //
  // Rollback: every step runs in the migration transaction, so a failure at any
  // point (including the postflight) restores the untouched migration-004
  // schema and leaves 022 unrecorded; a re-run resumes from that state.
  //
  // Search semantics are unchanged: block_id is still projected for results,
  // MATCH still runs over normalized_content with the trigram tokenizer, and
  // SearchRepository's LIKE fallback and exact regex filter are untouched.
  // =========================================================================
  {
    key: MIGRATION_022_KEY,
    description:
      'FTS5 external content: rebuild message_blocks_fts over message_blocks_normalized (content=message_blocks_normalized, content_rowid=rowid) to remove the duplicated FTS _content shadow, with external-content sync triggers (delete by old indexed values before the content row changes) and a rank-1 integrity-check postflight',
    preflight: (rawSqlite) => {
      const parity = verifyFtsRowidParity(rawSqlite)
      const drift: string[] = []
      if (parity.ftsRowsWithoutNormalized > 0) {
        drift.push(`${parity.ftsRowsWithoutNormalized} FTS document(s) with no normalized rowid`)
      }
      if (parity.normalizedRowCount !== parity.ftsRowCount) {
        drift.push(
          `${parity.normalizedRowCount} normalized row(s) vs ${parity.ftsRowCount} FTS document(s) — row counts differ`
        )
      }
      if (parity.canonicalMainTextRowCount !== parity.normalizedRowCount) {
        drift.push(
          `${parity.canonicalMainTextRowCount} canonical MAIN_TEXT row(s) vs ${parity.normalizedRowCount} normalized row(s)`
        )
      }
      if (parity.blockIdMismatches > 0) {
        drift.push(`${parity.blockIdMismatches} rowid-matched row(s) with a different block_id`)
      }
      if (parity.normalizedContentMismatches > 0) {
        drift.push(`${parity.normalizedContentMismatches} rowid-matched row(s) with different normalized content`)
      }
      if (drift.length > 0) {
        throw new MigrationFtsExternalContentError(drift.join('; '))
      }
    },
    postflight: (rawSqlite) => {
      verifyFtsExternalContentIntegrity(rawSqlite)
    },
    sql: [
      `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER}`,
      `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER}`,
      `DROP TRIGGER IF EXISTS ${MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER}`,
      `DROP TABLE IF EXISTS ${MESSAGE_BLOCKS_FTS_TABLE}`,
      CREATE_MESSAGE_BLOCKS_FTS_EXTERNAL_CONTENT_SQL,
      REBUILD_MESSAGE_BLOCKS_FTS_EXTERNAL_CONTENT_SQL,
      CREATE_MESSAGE_BLOCKS_NORMALIZED_INSERT_TRIGGER_EXTERNAL_CONTENT_SQL,
      CREATE_MESSAGE_BLOCKS_NORMALIZED_UPDATE_TRIGGER_EXTERNAL_CONTENT_SQL,
      CREATE_MESSAGE_BLOCKS_NORMALIZED_DELETE_TRIGGER_EXTERNAL_CONTENT_SQL
    ]
  }
]

/**
 * Run all pending migrations against the provided Drizzle database instance.
 *
 * - Creates `migration_state` table if it does not exist (idempotent).
 * - Reads applied migration keys.
 * - Executes each unapplied migration's SQL inside a transaction.
 * - Records the key in `migration_state` after successful execution.
 * - If a registered migration's SQL is empty, throws (fail-fast).
 * - If a registered migration is in the registry but missing from MIGRATIONS
 *   (i.e. key not found), the registry entry is skipped with a warning —
 *   this handles forward-compatibility for future migration additions.
 *
 * @param db         Drizzle database instance (for schema-aware queries).
 * @param rawSqlite  Raw better-sqlite3 Database handle. Required for direct
 *                   PRAGMA control (foreign_keys). Fail-fast if unavailable.
 * @returns Number of migrations applied.
 */
export function runMigrations(db: BetterSQLite3Database<any>, rawSqlite: Database.Database): number {
  if (!rawSqlite) {
    throw new Error(
      'runMigrations requires a raw better-sqlite3 Database handle for FK control. ' +
        'Pass the sqlite instance as the second argument.'
    )
  }
  // Ensure migration_state table exists (idempotent)
  db.run(/* sql */ `
    CREATE TABLE IF NOT EXISTS migration_state (
      key   TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    )
  `)

  // Fetch already-applied migration keys
  const rows = db.select().from(migrationState).all()
  const applied = new Set(rows.map((r) => r.key))

  let appliedCount = 0

  // Register chatdb_normalize scalar function for FTS5 triggers.
  // Uses the shared helper (LOCK-5126) — single source of truth.
  registerChatDbNormalize(rawSqlite)

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.key)) {
      continue
    }

    if (migration.sql.length === 0) {
      throw new Error(`Migration "${migration.key}" has no SQL statements — this is a programming error`)
    }

    logger.info(`Applying migration: ${migration.key} — ${migration.description}`)

    // Table-rebuild migrations require FK enforcement to be disabled.
    // Drizzle uses SAVEPOINT internally for db.transaction(), making
    // PRAGMA defer_foreign_keys ineffective inside the transaction.
    // We disable FK enforcement at the raw better-sqlite3 handle level
    // for the duration of the migration and restore it afterwards.
    const hadFkOn = rawSqlite.pragma('foreign_keys', { simple: true }) === 1

    if (hadFkOn) {
      rawSqlite.pragma('foreign_keys = OFF')
    }

    try {
      // Execute migration + record in a single transaction
      db.transaction((tx) => {
        // LOCK-001/003: preflight runs INSIDE the transaction, before any
        // SQL/DDL. A throw here (e.g. FTS rowid parity drift) rolls back the
        // whole migration and leaves the migration unrecorded — fail closed.
        migration.preflight?.(rawSqlite)

        for (const stmt of migration.sql) {
          tx.run(stmt)
        }

        // Postflight runs INSIDE the same transaction, after all SQL/DDL and
        // before the migration is recorded. A throw (e.g. the rebuilt FTS index
        // disagreeing with its content) rolls everything back — fail closed.
        migration.postflight?.(rawSqlite)

        tx.insert(migrationState)
          .values({
            key: migration.key,
            value: migration.key,
            updatedAt: new Date().toISOString()
          })
          .run()
      })
    } finally {
      // Re-enable FK enforcement after migration, regardless of success/failure
      if (hadFkOn) {
        rawSqlite.pragma('foreign_keys = ON')
      }
    }

    appliedCount++
    logger.info(`Migration applied: ${migration.key}`)
  }

  return appliedCount
}
