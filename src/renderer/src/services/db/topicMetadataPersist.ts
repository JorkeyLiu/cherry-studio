/**
 * topicMetadataPersist — Phase 5.2B ordinary-chat metadata caller migration.
 *
 * Persists the four allowed topic metadata fields (name, pinned, prompt,
 * isAutoNamingEligible) to SQLite through SqliteMessageDataSource.updateTopicMetadata
 * BEFORE the Redux mutation is applied.
 *
 * Contract:
 * - LOCK-522: only name, pinned, prompt, isAutoNamingEligible may cross IPC;
 *   a missing topic (ERR_NOT_FOUND) propagates via ChatDbResultError.
 * - LOCK-524: no Dexie fallback, no client-side transaction chaining.
 * - LOCK-528: SQLite mutation must succeed before Redux mutation; on failure
 *   Redux is left unchanged and the error propagates to the caller.
 */

import store from '@renderer/store'
import type { Topic } from '@renderer/types'

import { SqliteMessageDataSource } from './SqliteMessageDataSource'

const sqliteSource = new SqliteMessageDataSource()

/**
 * Diff the changed metadata fields between the current Redux topic and the next
 * topic. Returns only the four allowed fields that actually differ.
 */
function diffMetadata(
  prev: Topic | undefined,
  next: Topic
): {
  name?: string
  pinned?: boolean
  prompt?: string
  isAutoNamingEligible?: boolean
} {
  const changed: {
    name?: string
    pinned?: boolean
    prompt?: string
    isAutoNamingEligible?: boolean
  } = {}

  if (prev?.name !== next.name) {
    changed.name = next.name
  }
  if (prev?.pinned !== next.pinned) {
    changed.pinned = next.pinned
  }
  if (prev?.prompt !== next.prompt) {
    changed.prompt = next.prompt
  }
  if (prev?.isAutoNamingEligible !== next.isAutoNamingEligible) {
    changed.isAutoNamingEligible = next.isAutoNamingEligible
  }

  return changed
}

/**
 * Bounded shared conditional name-write for automatic naming only.
 *
 * Name write guarded by the Main-authoritative preimage captured before the
 * summary await. The same conditional write also consumes automatic-naming
 * eligibility (`isAutoNamingEligible: false`): Main compares the preimage
 * inside the same transaction and returns the current wire unchanged on
 * mismatch (graceful no-op, nothing written), so a failed or stale write
 * never consumes eligibility. Never writes stale whole-topic flags; never
 * creates metadata. Missing topic throws ChatDbResultError (NOT_FOUND) so
 * callers treat it as a no-op.
 *
 * Returns the authoritative TopicWire so callers can detect a guarded no-op
 * (returned name !== requested name, or returned eligibility not consumed)
 * and skip the Redux projection update.
 */
export async function persistAutomaticTopicName(
  topicId: string,
  newName: string,
  expected: { expectedName?: string | null; expectedIsAutoNamingEligible?: boolean | null }
): Promise<{ name?: string | null; isAutoNamingEligible?: boolean | null }> {
  return sqliteSource.updateTopicMetadata(topicId, newName, undefined, undefined, false, expected)
}

/**
 * Persist a topic metadata update to SQLite.
 *
 * @throws {ChatDbResultError} on structured SQLite failure (e.g. ERR_NOT_FOUND).
 * @throws transport errors from the IPC bridge unchanged.
 */
export async function persistTopicMetadata(next: Topic): Promise<void> {
  const state = store.getState()
  const prev = state.assistants.assistants.find((a) => a.id === next.assistantId)?.topics.find((t) => t.id === next.id)

  const changed = diffMetadata(prev, next)

  // Nothing in the allowed metadata set changed; nothing to persist, but we
  // must not silently drop an unexpected field either.
  if (Object.keys(changed).length === 0) {
    return
  }

  // LOCK-528: SQLite mutation must succeed before Redux mutation.
  await sqliteSource.updateTopicMetadata(
    next.id,
    changed.name,
    changed.pinned,
    changed.prompt,
    changed.isAutoNamingEligible
  )
}
