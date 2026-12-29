import { loggerService } from '@logger'

const logger = loggerService.withContext('AssistantExecutionMirror')

/**
 * Renderer mirror of the latest Main-accepted execution per assistant message.
 *
 * One assistant message row can be regenerated repeatedly: each Main-accepted
 * reset mints a new execution attempt for the same stable message id, and at
 * most one of those executions may write (DB, overlay, Redux mirror) at a
 * time. This module records, per (topic, assistant message), the identity of
 * the latest accepted execution so the execution lifecycle in `messageThunk`
 * can:
 *
 * - install the mirror from a reset acknowledgment BEFORE any projection,
 *   overlay, or DB mutation derived from that acknowledgment;
 * - reject a reverse-order acknowledgment (an older acceptance arriving
 *   after a newer one) without installing, projecting, queueing, or
 *   cancelling the newer execution — revision comparison is valid only
 *   within one attempt epoch (one Main connection); revisions never
 *   compare across epochs and a new epoch never inherits the old order;
 * - cancel only the superseded execution, by its own identity-scoped abort
 *   callback, never by a shared ask identifier;
 * - let every stale path (queued start, stream write, terminal, error,
 *   abort, finally) recognize itself as stale and exit normally.
 *
 * Every Main-minted execution (initial insert, reset, regenerate) binds its
 * acknowledgment mapping — attempt id, per-connection monotonic revision,
 * and that connection's epoch — into an identity installed before queueing,
 * so a later reset supersedes the original run instead of being bypassed
 * by it, and the Main attempt id threaded into DB writes is exactly the
 * ack-minted one. The renderer never bootstraps an unknown attempt id.
 */
export interface AssistantExecutionIdentity {
  /** Renderer-local unique id (diagnostics only; object identity is authority). */
  readonly id: string
  readonly topicId: string
  readonly messageId: string
  /** Main-minted attempt id for this execution; absent only on legacy local-only executions. */
  readonly attemptId?: string
  /**
   * Per-connection monotonic TEMP revision from the Main attempt mapping.
   * Compared only against another revision carrying the same
   * `attemptEpoch`; a strictly greater same-epoch revision supersedes.
   */
  readonly attemptRevision?: number
  /** Main connection epoch (UUID per SQLite connection) the revision belongs to. */
  readonly attemptEpoch?: string
}

interface MirrorEntry {
  identity: AssistantExecutionIdentity
  /** Identity-scoped abort callback of the owning execution, when registered. */
  abort: (() => void) | null
}

const latestByMessage = new Map<string, MirrorEntry>()
/**
 * Identity-scoped abort callbacks keyed by the mirror-local identity id.
 * Kept for every execution that registered one, including an execution
 * already superseded before it attached, so cancelling an identity reaches
 * exactly that execution and never a same-ask sibling.
 */
const abortByIdentityId = new Map<string, () => void>()
let nextIdentityId = 1

const keyOf = (topicId: string, messageId: string): string => JSON.stringify([topicId, messageId])

export const createAssistantExecutionIdentity = (
  topicId: string,
  messageId: string,
  attemptId?: string,
  attemptRevision?: number,
  attemptEpoch?: string
): AssistantExecutionIdentity => ({
  id: `assistant-execution-${nextIdentityId++}`,
  topicId,
  messageId,
  ...(attemptId !== undefined ? { attemptId } : {}),
  ...(attemptRevision !== undefined ? { attemptRevision } : {}),
  ...(attemptEpoch !== undefined ? { attemptEpoch } : {})
})

/**
 * True only when `incoming` is provably not newer than `existing`: both carry
 * a revision in the SAME attempt epoch and the incoming revision does not
 * exceed the installed one. Revisions from different epochs (different Main
 * connections) never compare and never inherit each other's order.
 */
const isNotNewerThan = (incoming: AssistantExecutionIdentity, existing: AssistantExecutionIdentity): boolean =>
  incoming.attemptRevision !== undefined &&
  existing.attemptRevision !== undefined &&
  incoming.attemptEpoch !== undefined &&
  incoming.attemptEpoch === existing.attemptEpoch &&
  incoming.attemptRevision <= existing.attemptRevision

const cancelEntryBestEffort = (entry: MirrorEntry | undefined): void => {
  const abort = entry?.abort ?? (entry ? abortByIdentityId.get(entry.identity.id) : undefined)
  if (!abort) return
  try {
    abort()
  } catch (error) {
    logger.warn('Best-effort cancellation of a superseded execution failed.', error as Error)
  }
}

/**
 * Install an identity accepted by Main (reset acknowledgment) as the latest
 * execution for its message, cancelling the previously latest execution by
 * identity. Returns false without installing or cancelling anything when the
 * identity is not strictly newer in the same attempt epoch (reverse-order
 * acknowledgment). Cross-epoch identities never compare revisions.
 */
export const installAcceptedAssistantExecution = (identity: AssistantExecutionIdentity): boolean => {
  const key = keyOf(identity.topicId, identity.messageId)
  const existing = latestByMessage.get(key)
  if (existing && existing.identity !== identity && isNotNewerThan(identity, existing.identity)) {
    return false
  }
  latestByMessage.set(key, { identity, abort: existing?.identity === identity ? existing.abort : null })
  if (existing && existing.identity !== identity) {
    cancelEntryBestEffort(existing)
  }
  return true
}

/**
 * Install a freshly minted ordinary (initial) execution identity at its
 * stub-acknowledgment issuance point. A genuinely new assistant message has
 * no prior execution; installing unconditionally keeps the issuance seam
 * identical in shape to the reset seam.
 */
export const installInitialAssistantExecution = (identity: AssistantExecutionIdentity): void => {
  const key = keyOf(identity.topicId, identity.messageId)
  const existing = latestByMessage.get(key)
  // Same same-epoch revision guard as reset installation: a stale initial ack
  // never displaces or cancels a newer accepted execution.
  if (existing && existing.identity !== identity && isNotNewerThan(identity, existing.identity)) {
    return
  }
  latestByMessage.set(key, { identity, abort: null })
  if (existing && existing.identity !== identity) {
    cancelEntryBestEffort(existing)
  }
}

/**
 * Claim the mirror slot at execution start (queue dequeue). Installs the
 * identity when no execution is recorded yet (legacy callers that minted no
 * issuance identity); returns false when a different, newer execution is
 * already installed, so a superseded queued execution exits before creating
 * any overlay, loading state, or provider request.
 */
export const claimAssistantExecutionForStart = (identity: AssistantExecutionIdentity): boolean => {
  const key = keyOf(identity.topicId, identity.messageId)
  const existing = latestByMessage.get(key)
  if (!existing) {
    latestByMessage.set(key, { identity, abort: null })
    return true
  }
  return existing.identity === identity
}

export const isLatestAssistantExecution = (identity: AssistantExecutionIdentity): boolean =>
  latestByMessage.get(keyOf(identity.topicId, identity.messageId))?.identity === identity

export const getLatestAssistantExecution = (
  topicId: string,
  messageId: string
): AssistantExecutionIdentity | undefined => latestByMessage.get(keyOf(topicId, messageId))?.identity

/**
 * Attach the execution's own abort callback to its identity so supersession
 * cancels exactly this execution. Registration is stored even when the
 * identity is no longer latest; cancellation of a stale identity is a
 * best-effort no-op for the mirror itself.
 */
export const attachAssistantExecutionAbort = (identity: AssistantExecutionIdentity, abort: () => void): void => {
  abortByIdentityId.set(identity.id, abort)
  const entry = latestByMessage.get(keyOf(identity.topicId, identity.messageId))
  if (entry && entry.identity === identity) {
    entry.abort = abort
  }
}

/** Best-effort, identity-scoped cancellation of exactly one execution. */
export const cancelAssistantExecution = (identity: AssistantExecutionIdentity): void => {
  const abort = abortByIdentityId.get(identity.id)
  if (!abort) return
  try {
    abort()
  } catch (error) {
    logger.warn('Best-effort cancellation of a superseded execution failed.', error as Error)
  }
}

/**
 * Release the mirror slot when its owning execution finishes, only when the
 * finishing identity is still the installed one. A stale execution finishing
 * late never clears the newer execution's slot.
 */
export const clearAssistantExecutionIfLatest = (identity: AssistantExecutionIdentity): void => {
  const key = keyOf(identity.topicId, identity.messageId)
  if (latestByMessage.get(key)?.identity === identity) {
    latestByMessage.delete(key)
  }
  abortByIdentityId.delete(identity.id)
}

/** Test/diagnostic reset: drops every mirrored execution. */
export const resetAssistantExecutionMirrorForTests = (): void => {
  latestByMessage.clear()
  abortByIdentityId.clear()
  nextIdentityId = 1
}
