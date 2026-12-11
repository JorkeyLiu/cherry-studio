/**
 * FTS5 index integrity helpers shared by the migration, the readonly restore
 * validation gate, and the backup snapshot gate.
 *
 * FTS5 exposes its integrity check only as a special INSERT statement:
 *
 *   INSERT INTO <fts>(<fts>, rank) VALUES('integrity-check', 1)
 *
 * rank 0 checks only the internal consistency of the index. rank 1
 * additionally cross-checks every index posting against the content table, so
 * it detects both missing postings and stale/extra postings. This matters for
 * external-content tables: `SELECT COUNT(*) FROM <fts>` reads the content
 * table (blind to index drift), and `PRAGMA integrity_check` does not inspect
 * FTS postings.
 *
 * The statement performs no data mutation (verified: the database file bytes
 * are unchanged after execution), but SQLite classifies it as a write, so it
 * requires a writable connection. Callers that validate a disposable copy may
 * therefore open a narrow writable handle solely for this check.
 */

import type Database from 'better-sqlite3'

/** FTS5 integrity-check rank that cross-checks the index against content. */
export const FTS_INTEGRITY_CHECK_RANK = 1

/**
 * Build the FTS5 integrity-check statement for `table`.
 *
 * `table` is always one of this codebase's fixed object-name constants, never
 * user input, so it is safe to interpolate as an identifier.
 */
export function ftsIntegrityCheckSql(table: string): string {
  return `INSERT INTO ${table}(${table}, rank) VALUES('integrity-check', ?)`
}

/**
 * Execute the FTS5 rank-1 integrity check on `table` using `sqlite`.
 *
 * Throws the underlying SQLite error when the index has drifted from the
 * content table (e.g. `database disk image is malformed`). The connection
 * must be writable; see the module header.
 */
export function runFtsRank1IntegrityCheck(sqlite: Database.Database, table: string): void {
  sqlite.prepare(ftsIntegrityCheckSql(table)).run(FTS_INTEGRITY_CHECK_RANK)
}

/** True when a virtual/ordinary table named `table` exists in the schema. */
export function ftsTableExists(sqlite: Database.Database, table: string): boolean {
  const row = sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
    | { name: string }
    | undefined
  return row !== undefined
}
