/**
 * Test-only fixtures for building a chat database in a specific migration
 * generation.
 *
 * Not a test file (Vitest collects only `*.test.ts`). Shared by the migration
 * 022, staged-restore and restore-acceptance tests so every one of them starts
 * from a real, trigger-maintained pre-022 database instead of hand-written
 * schema.
 */

import Database from 'better-sqlite3'
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3'

import { MIGRATION_022_KEY, MIGRATIONS, registerChatDbNormalize } from '../migration'
import * as schema from '../schema'

/** Migration key whose generation precedes the external-content FTS object. */
export const PRE_EXTERNAL_CONTENT_STOP_KEY = MIGRATION_022_KEY

/**
 * Apply every registered migration up to (excluding) `stopKey`, recording each
 * in `migration_state` exactly like `runMigrations` does.
 *
 * Preflight/postflight hooks run inside the same transaction and under the same
 * `foreign_keys` handling as production, so the resulting file is a genuine
 * generation-N database: real schema, real triggers, real index contents.
 */
export function applyMigrationsBefore(
  db: BetterSQLite3Database<typeof schema>,
  sqlite: Database.Database,
  stopKey: string
): void {
  registerChatDbNormalize(sqlite)

  db.run(/* sql */ `
    CREATE TABLE IF NOT EXISTS migration_state (
      key   TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    )
  `)

  const hadFkOn = sqlite.pragma('foreign_keys', { simple: true }) === 1
  if (hadFkOn) sqlite.pragma('foreign_keys = OFF')

  try {
    db.transaction((tx) => {
      for (const migration of MIGRATIONS) {
        if (migration.key === stopKey) break
        migration.preflight?.(sqlite)
        for (const stmt of migration.sql) tx.run(stmt)
        migration.postflight?.(sqlite)
        tx.insert(schema.migrationState)
          .values({ key: migration.key, value: migration.key, updatedAt: new Date().toISOString() })
          .run()
      }
    })
  } finally {
    if (hadFkOn) sqlite.pragma('foreign_keys = ON')
  }
}

/** Open a database handle configured like the live chat database. */
export function openGenerationDb(path: string): Database.Database {
  const sqlite = new Database(path)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  sqlite.pragma('synchronous = NORMAL')
  sqlite.pragma('busy_timeout = 5000')
  registerChatDbNormalize(sqlite)
  return sqlite
}

/** Wrap a raw handle in Drizzle with the chat schema. */
export function wrapGenerationDb(sqlite: Database.Database): BetterSQLite3Database<typeof schema> {
  return drizzle(sqlite, { schema })
}

/** Seed one topic with a main_text block, a thinking block and a non-text block. */
export function seedProjectionRows(sqlite: Database.Database, topicId = 'topic-1'): void {
  sqlite
    .prepare(`INSERT INTO topics (id, name, created_at) VALUES (?, ?, ?)`)
    .run(topicId, `Topic ${topicId}`, '2026-01-01T00:00:00.000Z')
  sqlite
    .prepare(
      `INSERT INTO messages (id, topic_id, role, content, created_at, sort_order) VALUES (?, ?, 'user', ?, ?, 0)`
    )
    .run(`msg-${topicId}`, topicId, 'message body', '2026-01-01T00:00:01.000Z')

  const insertBlock = sqlite.prepare(
    `INSERT INTO message_blocks (id, message_id, type, content, sort_order) VALUES (?, ?, ?, ?, ?)`
  )
  insertBlock.run(`blk-main-${topicId}`, `msg-${topicId}`, 'main_text', 'machine learning algorithm', 0)
  insertBlock.run(`blk-think-${topicId}`, `msg-${topicId}`, 'thinking', 'reasoning about gradients', 1)
  insertBlock.run(`blk-file-${topicId}`, `msg-${topicId}`, 'file', 'attachment reference', 2)
}

/** True when the FTS object still has the content-bearing `_content` shadow. */
export function hasContentBearingShadow(sqlite: Database.Database): boolean {
  const row = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_blocks_fts_content'`)
    .get() as { name: string } | undefined
  return row !== undefined
}

/** Capture the (rowid, block_id, normalized_content) projection triple. */
export function readProjectionTriples(
  sqlite: Database.Database
): Array<{ rowid: number; block_id: string; normalized_content: string }> {
  return sqlite
    .prepare(`SELECT rowid, block_id, normalized_content FROM message_blocks_normalized ORDER BY rowid`)
    .all() as Array<{ rowid: number; block_id: string; normalized_content: string }>
}

/**
 * Remove every posting from the external-content FTS index while leaving the
 * content table intact: the documented FTS5 'delete' command with the current
 * indexed values. Produces "missing posting" drift that only a rank-1
 * integrity-check can see.
 */
export function purgeFtsPostings(sqlite: Database.Database): void {
  sqlite.exec(`INSERT INTO message_blocks_fts(message_blocks_fts, rowid, block_id, normalized_content)
               SELECT 'delete', rowid, block_id, normalized_content FROM message_blocks_normalized`)
}

/** Count rows of a table, or 0 when the table does not exist. */
export function countRows(sqlite: Database.Database, table: string): number {
  const exists = sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
    | { name: string }
    | undefined
  if (exists === undefined) return 0
  return (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
}
