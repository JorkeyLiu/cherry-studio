import { loggerService } from '@logger'
import { isValidWindowResponse } from '@renderer/services/windowCoverage'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import type { FetchMessagesWindowRequest, FetchMessagesWindowResponse } from '@shared/chatDb'

import { clampWindowCount, mergeWindowIntoTopic } from './messageWindow'

const hydrationLogger = loggerService.withContext('selectionRangeHydration')

/**
 * Ordered Main-window hydration for a cross-window edit-selection range.
 *
 * A Shift range whose anchor was left behind by a navigation jump spans rows
 * Main has already published once but the resident projection no longer holds.
 * The loaded-only write gates (BRANCH-9/BRANCH-12) therefore fail closed for
 * the whole batch even though the same selection works after manually
 * scrolling the interval into the projection. This loader reproduces the
 * scroll outcome without scrolling and without loading the whole route:
 *
 * - Coverage is exactly the closed selected span plus the neighbouring
 *   predecessor group (the move-to-new-branch anchor) and the following group
 *   where they exist — never the whole thread.
 * - Rows are fetched through the ordinary Main `around` window reads
 *   (bounded 1..100 groups per side, FIFO-serialized by the caller), chained
 *   from a resident coverage seed: each step anchors at the furthest resident
 *   coverage row toward the missing edge. Intervals longer than one page
 *   therefore take several chained reads.
 * - Assembly is caller-local until coverage is complete: steps splice into a
 *   local merged list through the same authoritative `mergeWindowIntoTopic`
 *   the pagination path uses, and NOTHING is returned for publication until
 *   every coverage row is resident. A stale request, a malformed response, a
 *   disjoint seed, or a step that makes no progress fails closed with no
 *   partial (disjoint) result — the caller publishes nothing.
 * - Mutability is never derived here: the returned capability is exactly the
 *   union of the Main-published per-window `mutableMessageIds`. Inherited
 *   rows become resident but stay non-mutable, so a mixed selection remains
 *   blocked by the existing whole-batch gate. A capability-only refresh (a
 *   read that adds no new rows but proves the predecessor mutable) still
 *   counts as `changed`, so the caller publishes it instead of discarding
 *   the learned capability.
 * - The resident base is guarded at commit: the seed captured at entry is
 *   re-read before returning, and any divergence (same-route paging,
 *   streaming, or navigation publishing new rows or replacing entities
 *   while the chained reads were in flight) fails closed as stale. The
 *   caller must publish nothing in that case rather than overwrite the
 *   newer projection with the stale-base merge.
 * - The bounded DISPLAY window is untouched: this only grows the resident
 *   projection (the same distinction pagination already makes), and the
 *   viewport reconcile keeps the clicked reading row.
 */

export interface SelectionRangeHydrationDeps {
  /** Current resident projection for the topic (stable-ID ordered). */
  existingMessages: () => Message[]
  /** Executes one around-window read (production: FIFO `runTopicWindowRead` + `fetchMessagesWindow`). */
  readAroundWindow: (request: FetchMessagesWindowRequest) => Promise<FetchMessagesWindowResponse>
  /** Caller-owned staleness (topic/route/generation/intent). Checked before and after every read. */
  isStale?: () => boolean
}

export interface SelectionRangeHydrationInput {
  topicId: string
  branchId?: string | null
  /** Ordered message ids to make resident: [predecessor?, ...selected span, following?]. */
  coverageMessageIds: readonly string[]
  /** Last message id of the predecessor group, or null when the span starts the route. */
  predecessorMessageId: string | null
  /** First message id of the selected span (anchor for the predecessor capability refresh). */
  firstSelectedMessageId: string
  /** True when the resident capability already proves the predecessor mutable for this route. */
  predecessorAlreadyMutable: boolean
  deps: SelectionRangeHydrationDeps
}

export type SelectionRangeHydrationResult =
  | {
      status: 'hydrated'
      /** Complete resident list (existing ∪ coverage) in authoritative order. */
      messages: Message[]
      blocks: MessageBlock[]
      /** Union of the Main-published capabilities of every read this hydration performed. */
      mutableMessageIds: string[]
      /** False when coverage (and the predecessor capability) was already resident: publish nothing. A capability-only refresh (no new rows) still counts as changed so the learned mutability is published. */
      changed: boolean
    }
  | { status: 'unavailable'; reason: 'stale' | 'disjoint' | 'no-progress' | 'invalid' | 'read-failed' }

/**
 * Resident-base identity: same length, same order, same entity references.
 * A same-route publication during hydration (paging, streaming, navigation)
 * either changes the id sequence or replaces an entity object, so any
 * divergence means the stale-base merge must not be published.
 */
export function isSameResidentBase(a: readonly Message[], b: readonly Message[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

const PAGE_GROUPS = clampWindowCount(100)

export async function hydrateSelectionRangeResident(
  input: SelectionRangeHydrationInput
): Promise<SelectionRangeHydrationResult> {
  const { topicId, branchId, coverageMessageIds, predecessorMessageId, firstSelectedMessageId } = input
  const { existingMessages, readAroundWindow, isStale } = input.deps
  const coverage = [...coverageMessageIds]
  if (coverage.length === 0) return { status: 'unavailable', reason: 'invalid' }

  const seedMessages: Message[] = [...(existingMessages() ?? [])]
  let merged: Message[] = [...seedMessages]
  const blocksById = new Map<string, MessageBlock>()
  const mutable = new Set<string>()
  let changed = false

  const residentCoverageIndex = (fromEnd: boolean): number => {
    const resident = new Set(merged.map((m) => m.id))
    if (fromEnd) {
      for (let i = coverage.length - 1; i >= 0; i--) if (resident.has(coverage[i])) return i
      return -1
    }
    for (let i = 0; i < coverage.length; i++) if (resident.has(coverage[i])) return i
    return -1
  }
  const coverageResidentCount = (): number => {
    const resident = new Set(merged.map((m) => m.id))
    return coverage.filter((id) => resident.has(id)).length
  }

  const readStep = async (
    anchorMessageId: string,
    before: number,
    after: number
  ): Promise<SelectionRangeHydrationResult | null> => {
    if (isStale?.()) return { status: 'unavailable', reason: 'stale' }
    const request: FetchMessagesWindowRequest = {
      kind: 'around',
      topicId,
      branchId: branchId ?? null,
      anchorMessageId,
      before: clampWindowCount(before),
      after: clampWindowCount(after)
    }
    let response: FetchMessagesWindowResponse
    try {
      response = await readAroundWindow(request)
    } catch (error) {
      hydrationLogger.warn('[hydrateSelectionRangeResident] window read failed; hydration unavailable', error as Error)
      return { status: 'unavailable', reason: 'read-failed' }
    }
    if (isStale?.()) return { status: 'unavailable', reason: 'stale' }
    if (!isValidWindowResponse(request, response)) {
      hydrationLogger.error('[hydrateSelectionRangeResident] malformed window response; hydration unavailable')
      return { status: 'unavailable', reason: 'invalid' }
    }
    if (response.window.topicId !== topicId || response.window.kind !== 'around') {
      return { status: 'unavailable', reason: 'invalid' }
    }
    const incoming = (response.messages ?? []) as unknown as Message[]
    if (!incoming.some((m) => m?.id === anchorMessageId)) {
      return { status: 'unavailable', reason: 'invalid' }
    }
    const merge = mergeWindowIntoTopic(merged, incoming, anchorMessageId)
    if (merge.status !== 'merged') {
      hydrationLogger.warn('[hydrateSelectionRangeResident] window does not splice at its anchor; unavailable', {
        status: merge.status
      } as never)
      return { status: 'unavailable', reason: 'disjoint' }
    }
    merged = merge.messages
    if (merge.addedIds.length > 0) changed = true
    for (const block of (response.blocks ?? []) as unknown as MessageBlock[]) {
      if (block && typeof block.id === 'string' && !blocksById.has(block.id)) {
        blocksById.set(block.id, block)
        changed = true
      }
    }
    const rawMutable = (response as unknown as { mutableMessageIds?: unknown }).mutableMessageIds
    if (Array.isArray(rawMutable)) {
      for (const id of rawMutable) {
        // Capability learned from this read counts as a change even when the
        // read added no new rows (predecessor refresh on resident rows):
        // otherwise the caller skips publication and discards provenance
        // Main just proved, leaving the whole-batch gate closed.
        if (typeof id === 'string' && id.length > 0 && !mutable.has(id)) {
          mutable.add(id)
          changed = true
        }
      }
    }
    return null
  }

  // No resident coverage row: there is no provable splice position, and
  // publishing a disjoint island would fabricate route order. Fail closed.
  if (residentCoverageIndex(false) < 0) return { status: 'unavailable', reason: 'disjoint' }

  // Newer edge: step from the furthest resident coverage row toward the end.
  while (!new Set(merged.map((m) => m.id)).has(coverage[coverage.length - 1])) {
    const anchorIndex = residentCoverageIndex(true)
    if (anchorIndex < 0) return { status: 'unavailable', reason: 'disjoint' }
    const before = coverageResidentCount()
    const failure = await readStep(coverage[anchorIndex], 1, PAGE_GROUPS)
    if (failure) return failure
    if (coverageResidentCount() <= before) return { status: 'unavailable', reason: 'no-progress' }
  }

  // Older edge: step from the nearest resident coverage row toward the start.
  while (!new Set(merged.map((m) => m.id)).has(coverage[0])) {
    const anchorIndex = residentCoverageIndex(false)
    if (anchorIndex < 0) return { status: 'unavailable', reason: 'disjoint' }
    const before = coverageResidentCount()
    const failure = await readStep(coverage[anchorIndex], PAGE_GROUPS, 1)
    if (failure) return failure
    if (coverageResidentCount() <= before) return { status: 'unavailable', reason: 'no-progress' }
  }

  // Predecessor capability: the move anchor must be Main-proven mutable for
  // the addressed route. When an earlier step's window already carried it (or
  // the resident capability already proves it), no extra read is spent;
  // otherwise one bounded read anchored at the span head refreshes exactly
  // that edge. An inherited predecessor simply never enters the union — the
  // existing gate then blocks the move, unchanged.
  if (
    predecessorMessageId !== null &&
    !input.predecessorAlreadyMutable &&
    !mutable.has(predecessorMessageId) &&
    merged.some((m) => m.id === firstSelectedMessageId)
  ) {
    const failure = await readStep(firstSelectedMessageId, 1, 1)
    if (failure) return failure
  }

  if (coverageResidentCount() !== coverage.length) return { status: 'unavailable', reason: 'no-progress' }

  // Commit-time base guard (synchronous with the return; the caller
  // publishes immediately after with no await in between): if the resident
  // base diverged from the seed while reads were in flight, the merged
  // result is built on a stale projection and publishing it would drop
  // newer rows or resurrect replaced entities. Fail closed instead.
  if (isStale?.()) return { status: 'unavailable', reason: 'stale' }
  if (!isSameResidentBase(seedMessages, existingMessages() ?? [])) {
    return { status: 'unavailable', reason: 'stale' }
  }

  return {
    status: 'hydrated',
    messages: merged,
    blocks: [...blocksById.values()],
    mutableMessageIds: [...mutable],
    changed
  }
}
