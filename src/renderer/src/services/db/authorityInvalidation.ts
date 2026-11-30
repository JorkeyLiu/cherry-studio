/**
 * Authority-mutation success-envelope effects consumption (single renderer owner).
 *
 * Consumed exactly once per successful Main ack, AFTER the typed IPC success
 * (the `unwrap` in the data source throws first, so a structured failure or
 * transport rejection never reaches here and publishes nothing) and BEFORE
 * any local route-currency / loaded / projection guard. The terminal
 * `onAckPersisted` hook still runs before this consumption (records
 * `recordTerminalPersisted`), and projection dispatches run after.
 *
 * The envelope carries one conservative affected-topic set per projection
 * consumer (`ChatDbMutationEffects`): closure reuses `bumpAndInvalidateTopics`
 * (Main-resolved source plus transitive outgoing reference targets; unknown
 * ownership falls back to the global bump), while navigation and structure
 * advance their own NARROW topic-scoped tokens (never the closure total
 * token, never read by another consumer).
 *
 * Fail-closed: a malformed effect, or a channel-required effect that is
 * missing, notifies ALL topics in ALL THREE namespaces (never a silent
 * no-op success) and returns false. A non-ok/defensive input publishes
 * nothing and returns false. Absent effects on an exempt/no-entry channel
 * (reads, pure metadata, usage-condition no-op, trusted content mirror) are
 * a legal no-op returning true.
 */
import { bumpAndInvalidateAll, bumpAndInvalidateTopics } from '@renderer/services/contextClosure'
import type { ChatDbMutationEffects, ChatDbResult, TopicAffectedSet } from '@shared/chatDb'
import { validateMutationEffectsForChannel } from '@shared/chatDb'

import {
  notifyNavigationAll,
  notifyNavigationTopics,
  notifyStructureAll,
  notifyStructureTopics
} from './projectionTokens'

/**
 * Local closed-set shape check for one consumer's affected-topic set.
 * Closed-set: exactly `{ scope: 'topics', topicIds }`, with a non-empty,
 * duplicate-free list of non-empty topic IDs. Never a revision.
 */
export function isTopicAffectedSet(value: unknown): value is TopicAffectedSet {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
  if (keys.length !== 2 || !keys.includes('scope') || !keys.includes('topicIds')) return false
  if (rec.scope !== 'topics' || !Array.isArray(rec.topicIds) || rec.topicIds.length === 0) return false
  const seen = new Set<string>()
  for (const id of rec.topicIds) {
    if (typeof id !== 'string' || id.trim().length === 0 || seen.has(id)) return false
    seen.add(id)
  }
  return true
}

/** Fail-closed broadcast: every consumer notifies all topics. */
function failClosedBroadcastAll(): void {
  try {
    bumpAndInvalidateAll()
  } catch {
    // Best-effort; never break the write path.
  }
  try {
    notifyNavigationAll()
  } catch {
    // Best-effort; never break the write path.
  }
  try {
    notifyStructureAll()
  } catch {
    // Best-effort; never break the write path.
  }
}

function consumePresentSet(set: unknown, notify: (topicIds: readonly string[]) => void): boolean {
  if (!isTopicAffectedSet(set)) return false
  try {
    notify(set.topicIds)
  } catch {
    // Best-effort; generation already advanced or notify failed.
  }
  return true
}

/**
 * Consume one successful mutation ack's envelope effects exactly once.
 *
 * Returns true only when the envelope is a success and every present effect
 * is well-formed (absent effects on an exempt/no-entry channel return true
 * with zero publication). Returns false and broadcasts globally on any
 * malformed effect or channel-required-but-missing effect. A non-ok result
 * (or defensive non-envelope) publishes nothing and returns false.
 */
export function consumeMutationEffects(result: ChatDbResult<unknown> | null | undefined, channel: string): boolean {
  try {
    if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== true) return false
    validateMutationEffectsForChannel(channel, result)
    const effects = (result as unknown as { effects?: unknown }).effects as ChatDbMutationEffects | undefined
    if (effects === undefined) return true
    if (effects === null || typeof effects !== 'object' || Array.isArray(effects)) {
      failClosedBroadcastAll()
      return false
    }
    let valid = true
    if ('closure' in effects && effects.closure !== undefined) {
      if (!consumePresentSet(effects.closure, bumpAndInvalidateTopics)) valid = false
    }
    if ('navigation' in effects && effects.navigation !== undefined) {
      if (!consumePresentSet(effects.navigation, notifyNavigationTopics)) valid = false
    }
    if ('structure' in effects && effects.structure !== undefined) {
      if (!consumePresentSet(effects.structure, notifyStructureTopics)) valid = false
    }
    if (!valid) failClosedBroadcastAll()
    return valid
  } catch {
    // Channel-required-but-missing, disallowed, or source-topic-violating
    // effects (thrown by the shared validator), or any defensive failure:
    // a successful persistence is never silently treated as unobserved.
    failClosedBroadcastAll()
    return false
  }
}
