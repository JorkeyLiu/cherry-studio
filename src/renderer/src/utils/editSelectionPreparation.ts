import { loggerService } from '@logger'
import { getMessageGroups, type MessageGroup } from '@renderer/hooks/useMessageGroup'
import { getMessageGroupSemanticKey } from '@renderer/pages/home/Messages/messageGroups'
import { isValidWindowResponse } from '@renderer/services/windowCoverage'
import type {
  PreparedEditSelection,
  PreparedEditSelectionBase,
  PreparedEditSelectionFreshness,
  PreparedEditSelectionProvenance,
  PreparedEditSelectionStaleReason,
  PreparedEditSelectionStatus,
  PreparedEditSelectionUnavailableReason,
  PreparedEditSelectionValidation,
  PreparedNeighborBoundary,
  PreparedWholeTopicSnapshot,
  PrepareEditSelectionDeps,
  PrepareEditSelectionInput,
  ResolvedPreparedEditSelection
} from '@renderer/types/editSelectionPreparation'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import type { FetchMessagesWindowRequest, FetchMessagesWindowResponse } from '@shared/chatDb'

import type { RootState } from '../store/index'
import { selectActiveBranchId, selectRouteGeneration } from '../store/topicBranch'

// The pure prepared-selection types live in the types layer
// (`@renderer/types/editSelectionPreparation`) so node-included type modules
// never import this runtime implementation; re-exported here so existing
// `@renderer/utils/editSelectionPreparation` type imports keep working.
export type {
  PreparedEditSelection,
  PreparedEditSelectionFreshness,
  PreparedEditSelectionProvenance,
  PreparedEditSelectionStaleReason,
  PreparedEditSelectionStatus,
  PreparedEditSelectionUnavailableReason,
  PreparedEditSelectionValidation,
  PreparedNeighborBoundary,
  PrepareEditSelectionDeps,
  PrepareEditSelectionInput,
  ResolvedPreparedEditSelection
}

const preparationLogger = loggerService.withContext('editSelectionPreparation')

/**
 * Caller-local edit-selection preparation.
 *
 * Resolves a selection (`selectedGroupIds`, askIds) into an explicit,
 * short-lived value that is independent of whether the selected rows are
 * still resident in Redux. When a Main reader is supplied it is
 * authoritative: a single-group selection is proven by one bounded
 * `around` read anchored at the group head (complete group + adjacent
 * groups), and multi-group selections keep the existing snapshot-order +
 * bounded-read path. Resident adjacency/capability are never used for
 * continuity or permission in that case, because the loaded projection
 * may have gaps and its mutable union may be stale. The resident path is
 * retained only when no reader is supplied (test compatibility). Nothing
 * here ever dispatches to Redux, and mutability is only ever the
 * Main-published per-window `mutableMessageIds` (plus, on the no-reader
 * resident path, an already Main-published resident capability for the
 * same route) — owner fields on message rows are never used to invent
 * capability. On the Main path resident capability never seeds the
 * determination at all: only ids a fresh window actually returned are
 * decided (newest window wins per id), so a resident mutable positive
 * for an id no window covered cannot leak into the result, and a
 * response without a `mutableMessageIds` array is invalid rather than
 * an empty determination.
 *
 * Every provenance kind carries the same freshness anchor (route
 * generation + resident loaded-id array identity + resident entity
 * references, including explicit missing-entity entries + loaded-topic
 * block references + resident capability identity): deletion, streaming
 * publication, paging, or route changes replace those references and
 * invalidate the whole prepared value, whatever source produced it.
 * Consumers re-prepare on invalidation; preparation itself never retries.
 *
 * Known limit: a Main-side mutation touching only nonresident rows changes
 * no resident reference and does not advance the route generation (that
 * generation moves on route/catalog changes only), so it cannot invalidate
 * a prepared value here — the terminal Main check at execution remains
 * the guard for that case. No persistent invalidation contract is invented
 * for it.
 */

// ---------------------------------------------------------------------------
// Tolerant state accessors (partial states in tests stay fail-closed)
// ---------------------------------------------------------------------------

type MessagesSliceShape = {
  entities?: Record<string, Message | undefined>
  messageIdsByTopic?: Record<string, string[]>
  mutableMessageIdsByTopic?: Record<string, string[]>
  mutableRouteByTopic?: Record<string, string | null>
}

function messagesSlice(state: RootState): MessagesSliceShape | null {
  try {
    return (state as unknown as { messages?: MessagesSliceShape }).messages ?? null
  } catch {
    return null
  }
}

function loadedIdsRef(state: RootState, topicId: string): readonly string[] | null {
  const ids = messagesSlice(state)?.messageIdsByTopic?.[topicId]
  return Array.isArray(ids) ? ids : null
}

function entitiesRef(state: RootState): Record<string, Message | undefined> | null {
  const entities = messagesSlice(state)?.entities
  return entities && typeof entities === 'object' ? entities : null
}

function mutableIdsRef(state: RootState, topicId: string): readonly string[] | null {
  const ids = messagesSlice(state)?.mutableMessageIdsByTopic?.[topicId]
  return Array.isArray(ids) ? ids : null
}

function mutableRouteOf(state: RootState, topicId: string): { known: boolean; route: string | null } {
  const record = messagesSlice(state)?.mutableRouteByTopic
  if (!record || typeof record !== 'object' || !Object.prototype.hasOwnProperty.call(record, topicId)) {
    return { known: false, route: null }
  }
  const route = record[topicId]
  return { known: true, route: typeof route === 'string' ? route : null }
}

function loadedMessages(state: RootState, topicId: string): Message[] | null {
  const ids = loadedIdsRef(state, topicId)
  if (!ids) return null
  const entities = entitiesRef(state)
  if (!entities) return null
  const out: Message[] = []
  for (const id of ids) {
    const m = entities[id]
    if (m) out.push(m)
  }
  return out
}

function blockEntitiesOf(state: RootState): Record<string, MessageBlock> | null {
  try {
    const entities = (state as unknown as { messageBlocks?: { entities?: Record<string, MessageBlock> } }).messageBlocks
      ?.entities
    return entities && typeof entities === 'object' ? entities : null
  } catch {
    return null
  }
}

/**
 * Block ids precisely associated with a message (`Message.blocks` — the same
 * association the UI renders through `selectMessageBlocksByIds`). Freshness
 * capture and resident block collection resolve blocks only through this
 * list, so neither scans block entities of other topics/messages on every
 * dispatch; a missing/non-array list resolves to no blocks.
 */
function listedBlockIds(message: Message | undefined): readonly string[] {
  const ids = message?.blocks
  return Array.isArray(ids) ? ids : []
}

function residentBlocksFor(state: RootState, orderedMessageIds: readonly string[]): MessageBlock[] {
  try {
    const blockEntities = blockEntitiesOf(state)
    const messageEntities = entitiesRef(state)
    if (!blockEntities || !messageEntities) return []
    const out: MessageBlock[] = []
    const seen = new Set<string>()
    for (const messageId of orderedMessageIds) {
      for (const blockId of listedBlockIds(messageEntities[messageId])) {
        if (typeof blockId !== 'string' || seen.has(blockId)) continue
        seen.add(blockId)
        const block = blockEntities[blockId]
        if (block) out.push(block)
      }
    }
    return out
  } catch {
    return []
  }
}

function activeBranchOf(state: RootState, topicId: string): string | null {
  try {
    return selectActiveBranchId(state, topicId) ?? null
  } catch {
    return null
  }
}

function routeGenerationOf(state: RootState, topicId: string): number {
  try {
    return selectRouteGeneration(state, topicId)
  } catch {
    return 0
  }
}

// ---------------------------------------------------------------------------
// Freshness
// ---------------------------------------------------------------------------

/**
 * Block references for the blocks listed by loaded messages of this topic,
 * keyed by block id. Resolved precisely through each message's `blocks` id
 * list (never by scanning every topic's block entities): a listed block
 * appearing, disappearing, or being replaced changes the key set or a
 * reference here, which is exactly the invalidation the captured refs promise.
 */
function residentBlockRefsOf(state: RootState, loadedIds: readonly string[] | null): Record<string, MessageBlock> {
  const refs: Record<string, MessageBlock> = {}
  if (!loadedIds || loadedIds.length === 0) return refs
  try {
    const blockEntities = blockEntitiesOf(state)
    const messageEntities = entitiesRef(state)
    if (!blockEntities || !messageEntities) return refs
    for (const messageId of loadedIds) {
      for (const blockId of listedBlockIds(messageEntities[messageId])) {
        if (typeof blockId !== 'string' || Object.prototype.hasOwnProperty.call(refs, blockId)) continue
        const block = blockEntities[blockId]
        if (block) refs[blockId] = block
      }
    }
  } catch {
    return {}
  }
  return refs
}

function captureFreshness(state: RootState, topicId: string): PreparedEditSelectionFreshness {
  const loadedIds = loadedIdsRef(state, topicId)
  const entities = entitiesRef(state)
  const residentEntityRefs: Record<string, Message | undefined> = {}
  if (loadedIds && entities) {
    for (const id of loadedIds) {
      // Record missing entities explicitly (`undefined` entry): appearance
      // later must invalidate even if the loaded-array reference is reused.
      residentEntityRefs[id] = entities[id]
    }
  }
  const mutableRoute = mutableRouteOf(state, topicId)
  return {
    routeGeneration: routeGenerationOf(state, topicId),
    residentLoadedIds: loadedIds,
    residentEntityRefs,
    residentBlockRefs: residentBlockRefsOf(state, loadedIds),
    residentMutableIds: mutableIdsRef(state, topicId),
    residentMutableRoute: mutableRoute.route,
    residentMutableRouteKnown: mutableRoute.known
  }
}

/**
 * Strict freshness for EVERY provenance kind: route identity, route
 * generation, and the captured resident ids/entities/capability references
 * must all still be identical. A delete/stream/page publication replaces
 * those references, so a stale proof can never escape — consumers
 * re-prepare instead.
 */
function freshnessStaleReason(
  state: RootState,
  topicId: string,
  branchId: string | null,
  freshness: PreparedEditSelectionFreshness
): PreparedEditSelectionStaleReason | null {
  if (activeBranchOf(state, topicId) !== branchId) return 'route-mismatch'
  if (routeGenerationOf(state, topicId) !== freshness.routeGeneration) return 'route-generation'
  if (loadedIdsRef(state, topicId) !== freshness.residentLoadedIds) return 'resident-source-changed'
  if (mutableIdsRef(state, topicId) !== freshness.residentMutableIds) return 'resident-source-changed'
  const mutableRoute = mutableRouteOf(state, topicId)
  if (mutableRoute.known !== freshness.residentMutableRouteKnown) return 'resident-source-changed'
  if (mutableRoute.known && mutableRoute.route !== freshness.residentMutableRoute) {
    return 'resident-source-changed'
  }
  const entities = entitiesRef(state)
  for (const [id, ref] of Object.entries(freshness.residentEntityRefs)) {
    if (!entities || entities[id] !== ref) return 'resident-source-changed'
  }
  // Blocks: key set + references for loaded-topic blocks must be unchanged,
  // so a replaced/added/removed block invalidates resident-derived content.
  const capturedBlocks = freshness.residentBlockRefs ?? {}
  const currentBlocks = residentBlockRefsOf(state, freshness.residentLoadedIds)
  const capturedBlockIds = Object.keys(capturedBlocks)
  if (capturedBlockIds.length !== Object.keys(currentBlocks).length) return 'resident-source-changed'
  for (const id of capturedBlockIds) {
    if (currentBlocks[id] !== capturedBlocks[id]) return 'resident-source-changed'
  }
  return null
}

/**
 * The one freshness snapshot source shared by preparation lifecycle and
 * validation, so the hook's re-prepare dependencies and the validator can
 * never drift. Anchored only to route-relevant identities (this topic's
 * loaded id array, its loaded entity references, this topic's capability
 * array/route, and the route generation) — never to whole-store or
 * cross-topic object identities.
 */
export function capturePreparedEditSelectionFreshness(
  state: RootState,
  topicId: string
): PreparedEditSelectionFreshness {
  return captureFreshness(state, topicId)
}

export function isPreparedEditSelectionFreshnessCurrent(
  state: RootState,
  topicId: string,
  branchId: string | null,
  freshness: PreparedEditSelectionFreshness
): boolean {
  return freshnessStaleReason(state, topicId, branchId, freshness) === null
}

export function isSamePreparedEditSelectionFreshness(
  a: PreparedEditSelectionFreshness,
  b: PreparedEditSelectionFreshness
): boolean {
  if (a.routeGeneration !== b.routeGeneration) return false
  if (a.residentLoadedIds !== b.residentLoadedIds) return false
  if (a.residentMutableIds !== b.residentMutableIds) return false
  if (a.residentMutableRouteKnown !== b.residentMutableRouteKnown) return false
  if (a.residentMutableRouteKnown && a.residentMutableRoute !== b.residentMutableRoute) return false
  const aRefs = a.residentEntityRefs
  const bRefs = b.residentEntityRefs
  const aIds = Object.keys(aRefs)
  if (aIds.length !== Object.keys(bRefs).length) return false
  for (const id of aIds) {
    if (!Object.prototype.hasOwnProperty.call(bRefs, id) || bRefs[id] !== aRefs[id]) return false
  }
  const aBlocks = a.residentBlockRefs ?? {}
  const bBlocks = b.residentBlockRefs ?? {}
  const aBlockIds = Object.keys(aBlocks)
  if (aBlockIds.length !== Object.keys(bBlocks).length) return false
  for (const id of aBlockIds) if (bBlocks[id] !== aBlocks[id]) return false
  return true
}

function sameIdSequence(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export function validatePreparedEditSelection(
  state: RootState,
  prepared: PreparedEditSelection,
  expected?: { topicId?: string; selectedGroupIds?: readonly string[] }
): PreparedEditSelectionValidation {
  try {
    if (expected?.topicId !== undefined && expected.topicId !== prepared.topicId) {
      return { status: 'stale', reason: 'topic-mismatch' }
    }
    if (
      expected?.selectedGroupIds !== undefined &&
      !sameIdSequence(expected.selectedGroupIds, prepared.selectedGroupIds)
    ) {
      return { status: 'stale', reason: 'selection-mismatch' }
    }
    const stale = freshnessStaleReason(state, prepared.topicId, prepared.branchId, prepared.freshness)
    if (stale) return { status: 'stale', reason: stale }
    if (prepared.status === 'pending') return { status: 'pending', reason: 'selection preparation is pending' }
    if (prepared.status === 'unavailable') {
      return { status: 'unavailable', reason: `selection preparation unavailable: ${prepared.reason}` }
    }
    if (prepared.status === 'read-only') {
      return {
        status: 'read-only',
        reason: 'selection is not mutable through this route',
        prepared
      }
    }
    return { status: 'ready', prepared }
  } catch {
    return { status: 'stale', reason: 'resident-source-changed' }
  }
}

export function isPreparedEditSelectionFresh(
  state: RootState,
  prepared: PreparedEditSelection,
  selectedGroupIds?: readonly string[]
): boolean {
  try {
    if (selectedGroupIds !== undefined && !sameIdSequence(selectedGroupIds, prepared.selectedGroupIds)) return false
    return freshnessStaleReason(state, prepared.topicId, prepared.branchId, prepared.freshness) === null
  } catch {
    return false
  }
}

export function resolvePreparedEditSelectionMessageIds(
  state: RootState,
  prepared: PreparedEditSelection,
  selectedGroupIds?: readonly string[]
): string[] | null {
  const validation = validatePreparedEditSelection(state, prepared, { selectedGroupIds })
  return validation.status === 'ready' ? [...validation.prepared.selectedMessageIds] : null
}

export function requirePreparedEditSelectionMutable(
  state: RootState,
  prepared: PreparedEditSelection,
  selectedGroupIds?: readonly string[]
): string[] {
  const validation = validatePreparedEditSelection(state, prepared, { selectedGroupIds })
  if (validation.status !== 'ready') {
    throw new Error(`Prepared edit selection is ${validation.status}: ${validation.reason}`)
  }
  return [...validation.prepared.selectedMessageIds]
}

// ---------------------------------------------------------------------------
// Preparation
// ---------------------------------------------------------------------------

function baseOf(
  topicId: string,
  branchId: string | null,
  selectedGroupIds: readonly string[],
  freshness: PreparedEditSelectionFreshness
): PreparedEditSelectionBase {
  return {
    topicId,
    branchId,
    selectedGroupIds: [...selectedGroupIds],
    freshness,
    provenance: null
  }
}

export function createPendingPreparedEditSelection(
  state: RootState,
  input: PrepareEditSelectionInput
): PreparedEditSelection {
  const base = baseOf(
    input.topicId,
    input.branchId ?? null,
    input.selectedGroupIds ?? [],
    captureFreshness(state, input.topicId)
  )
  return { ...base, status: 'pending' }
}

const clampGroupCount = (n: number): number => Math.min(100, Math.max(1, Math.floor(n) || 1))

/**
 * Viewport groups between two rows of `ordered`, counted with Main's
 * grouping (consecutive same-askId assistant run = one group; every
 * other row alone) via the shared semantic key. Counts groups after
 * `fromId` up to and including `toId`'s group when `toId` follows, or
 * the symmetric count before when it precedes; 0 within one group,
 * null when either row is absent. This is the exact unit Main's
 * `around` before/after count — renderer whole turns are not.
 */
function viewportGroupDistance(ordered: readonly Message[], fromId: string, toId: string): number | null {
  const fromIndex = ordered.findIndex((m) => m?.id === fromId)
  const toIndex = ordered.findIndex((m) => m?.id === toId)
  if (fromIndex < 0 || toIndex < 0) return null
  if (fromIndex === toIndex) return 0
  const step = toIndex > fromIndex ? 1 : -1
  let previousKey = getMessageGroupSemanticKey(ordered[fromIndex])
  let count = 0
  for (let i = fromIndex + step; step > 0 ? i <= toIndex : i >= toIndex; i += step) {
    const key = getMessageGroupSemanticKey(ordered[i])
    if (key !== previousKey) {
      count++
      previousKey = key
    }
  }
  return count
}

/**
 * Resident group proven intact within the loaded list: head is the ask
 * message and the group's members occupy exactly the consecutive loaded
 * slice starting at `startIndex`. `getMessageGroups` merges a late
 * assistant into its earlier group even across an intervening group, so
 * head==askId alone (orphan/interleaved runs) is not proof. Note the slice
 * has no typed coverage record in the messages slice (no per-topic
 * completeness/hasMore fields), so this proves loaded adjacency only —
 * see the tail-group exclusion at the resident fast path.
 */
function groupSliceContiguous(group: MessageGroup, ordered: readonly Message[]): boolean {
  if (group.messages.length === 0 || group.messages[0].id !== group.askId) return false
  if (group.startIndex < 0 || group.startIndex + group.messages.length > ordered.length) return false
  for (let i = 0; i < group.messages.length; i++) {
    if (ordered[group.startIndex + i]?.id !== group.messages[i].id) return false
  }
  return true
}

function indexByAskId(groups: MessageGroup[]): Map<string, number> {
  const map = new Map<string, number>()
  groups.forEach((group, index) => {
    if (!map.has(group.askId)) map.set(group.askId, index)
  })
  return map
}

function runsOfIndexes(sortedIndexes: readonly number[]): number[][] {
  const runs: number[][] = []
  for (const index of sortedIndexes) {
    const last = runs[runs.length - 1]
    if (last && last[last.length - 1] === index - 1) last.push(index)
    else runs.push([index])
  }
  return runs
}

/**
 * Splice a contiguous Main window segment into a route-ordered resident
 * list. The overlap slice must agree exactly (same ids, same order) or the
 * window is disjoint from the resident base and the merge fails closed.
 */
function mergeWindowSegment(ordered: Message[], incoming: Message[], anchorMessageId: string): Message[] | null {
  const residentIndex = new Map(ordered.map((m, i) => [m.id, i] as const))
  const incomingIds = incoming.map((m) => m.id)
  if (new Set(incomingIds).size !== incomingIds.length) return null
  let firstSharedWin = -1
  let lastSharedWin = -1
  incomingIds.forEach((id, i) => {
    if (residentIndex.has(id)) {
      if (firstSharedWin < 0) firstSharedWin = i
      lastSharedWin = i
    }
  })
  if (firstSharedWin < 0 || !incomingIds.includes(anchorMessageId)) return null
  const firstResident = residentIndex.get(incomingIds[firstSharedWin]) as number
  const lastResident = residentIndex.get(incomingIds[lastSharedWin]) as number
  const residentSlice = ordered.slice(firstResident, lastResident + 1).map((m) => m.id)
  const windowSlice = incomingIds.slice(firstSharedWin, lastSharedWin + 1)
  if (!sameIdSequence(residentSlice, windowSlice)) return null
  return [...ordered.slice(0, firstResident), ...incoming, ...ordered.slice(lastResident + 1)]
}

export async function prepareEditSelection(
  input: PrepareEditSelectionInput,
  deps: PrepareEditSelectionDeps
): Promise<PreparedEditSelection> {
  const topicId = input.topicId
  const branchId = input.branchId ?? null
  const includePredecessor = input.includePredecessor ?? true
  const includeFollowing = input.includeFollowing ?? true
  const selectedGroupIds = input.selectedGroupIds ?? []
  const initialState = deps.getState() as RootState
  const freshness = captureFreshness(initialState, topicId)
  const base = baseOf(topicId, branchId, selectedGroupIds, freshness)
  const unavailable = (reason: PreparedEditSelectionUnavailableReason): PreparedEditSelection => ({
    ...base,
    status: 'unavailable',
    reason
  })
  const isStaleNow = (): boolean =>
    freshnessStaleReason(deps.getState() as RootState, topicId, branchId, freshness) !== null

  try {
    if (typeof topicId !== 'string' || topicId.length === 0) return unavailable('empty-selection')
    if (!Array.isArray(selectedGroupIds) || selectedGroupIds.length === 0) return unavailable('empty-selection')
    if (selectedGroupIds.some((id) => typeof id !== 'string' || id.length === 0)) {
      return unavailable('empty-selection')
    }
    if (new Set(selectedGroupIds).size !== selectedGroupIds.length) return unavailable('duplicate-selection')
    if (activeBranchOf(initialState, topicId) !== branchId) return unavailable('route-mismatch')

    // Resident resolution attempt (zero IPC when it proves everything).
    const residentMutable = mutableIdsRef(initialState, topicId)
    const residentRoute = mutableRouteOf(initialState, topicId)
    const residentCapabilityKnown = residentMutable !== null && residentRoute.known && residentRoute.route === branchId
    const residentOrdered = loadedMessages(initialState, topicId)
    const residentGroups = residentOrdered ? getMessageGroups(residentOrdered) : null
    const residentIndex = residentGroups ? indexByAskId(residentGroups) : null
    const residentIndexes = residentIndex
      ? selectedGroupIds.map((id) => residentIndex.get(id) ?? -1)
      : selectedGroupIds.map(() => -1)
    // Resident completeness is deliberately narrower than "head present":
    // every selected group must be slice-contiguous in the loaded list AND
    // must not be the last loaded group. The tail group is where a cropped
    // window or the insert reducer's conservative append fallback
    // (`applyInsertedMessagesAfterAnchor`, no exact position claimed) can
    // leave an apparently intact but positionally uncertain run, and the
    // slice carries no typed coverage to distinguish it — so tail groups
    // go through Main verification. Interior groups (the normal fully
    // loaded case) stay zero-IPC.
    const residentComplete =
      residentGroups !== null &&
      residentOrdered !== null &&
      residentIndexes.every((i) => i >= 0 && i < residentGroups.length - 1) &&
      selectedGroupIds.every((id) => {
        const group = residentGroups[residentIndex?.get(id) as number]
        return groupSliceContiguous(group, residentOrdered)
      })
    const sortedResidentIndexes = [...residentIndexes].filter((i) => i >= 0).sort((a, b) => a - b)
    const residentPredecessorKnown =
      residentComplete &&
      sortedResidentIndexes.length === selectedGroupIds.length &&
      sortedResidentIndexes[0] > 0 &&
      residentGroups !== null &&
      residentOrdered !== null &&
      groupSliceContiguous(residentGroups[sortedResidentIndexes[0] - 1], residentOrdered)
    const residentFollowingKnown =
      residentComplete &&
      sortedResidentIndexes.length === selectedGroupIds.length &&
      sortedResidentIndexes[sortedResidentIndexes.length - 1] < residentGroups.length - 1 &&
      residentGroups !== null &&
      residentOrdered !== null &&
      groupSliceContiguous(residentGroups[sortedResidentIndexes[sortedResidentIndexes.length - 1] + 1], residentOrdered)

    const buildResolved = (args: {
      orderedGroups: MessageGroup[]
      draftIndexes: number[]
      predecessorBoundary: PreparedNeighborBoundary
      followingBoundary: PreparedNeighborBoundary
      mutableUnion: ReadonlySet<string>
      blocks: MessageBlock[]
      provenance: PreparedEditSelectionProvenance
    }): PreparedEditSelection => {
      const sorted = [...args.draftIndexes].sort((a, b) => a - b)
      const selectedGroups = sorted.map((i) => args.orderedGroups[i])
      const messages = selectedGroups.flatMap((g) => g.messages)
      const predecessorGroup = sorted[0] > 0 ? args.orderedGroups[sorted[0] - 1] : null
      const followingGroup =
        sorted[sorted.length - 1] < args.orderedGroups.length - 1
          ? args.orderedGroups[sorted[sorted.length - 1] + 1]
          : null
      const predecessorMessageId = predecessorGroup?.messages[predecessorGroup.messages.length - 1]?.id ?? null
      const followingMessageId = followingGroup?.messages[0]?.id ?? null
      const coverageIds = new Set<string>()
      for (const g of selectedGroups) for (const m of g.messages) coverageIds.add(m.id)
      if (predecessorGroup) for (const m of predecessorGroup.messages) coverageIds.add(m.id)
      if (followingGroup) for (const m of followingGroup.messages) coverageIds.add(m.id)
      const orderedCoverage: string[] = []
      const seenCoverage = new Set<string>()
      const pushCoverage = (group: MessageGroup | null) => {
        if (!group) return
        for (const m of group.messages) {
          if (!seenCoverage.has(m.id)) {
            seenCoverage.add(m.id)
            orderedCoverage.push(m.id)
          }
        }
      }
      pushCoverage(predecessorGroup)
      for (const m of messages) {
        if (!seenCoverage.has(m.id)) {
          seenCoverage.add(m.id)
          orderedCoverage.push(m.id)
        }
      }
      pushCoverage(followingGroup)
      const mutableMessageIds = orderedCoverage.filter((id) => args.mutableUnion.has(id))
      const ready = messages.every((m) => args.mutableUnion.has(m.id))
      const isContiguous = sorted.every((value, i) => i === 0 || value === sorted[i - 1] + 1)
      return {
        ...base,
        status: ready ? 'ready' : 'read-only',
        groups: selectedGroups,
        messages,
        selectedMessageIds: messages.map((m) => m.id),
        selectedGroupIndexes: sorted,
        isContiguous,
        blocks: args.blocks.filter((b) => coverageIds.has(b.messageId)),
        predecessorGroup,
        predecessorMessageId,
        predecessorMutable: predecessorMessageId !== null && args.mutableUnion.has(predecessorMessageId),
        predecessorBoundary: predecessorGroup ? 'known' : args.predecessorBoundary,
        followingGroup,
        followingMessageId,
        followingMutable: followingMessageId !== null && args.mutableUnion.has(followingMessageId),
        followingBoundary: followingGroup ? 'known' : args.followingBoundary,
        mutableMessageIds,
        provenance: args.provenance
      }
    }

    const readAroundWindow = deps.readAroundWindow
    const hasMainReader = typeof readAroundWindow === 'function'
    if (
      !hasMainReader &&
      residentComplete &&
      residentCapabilityKnown &&
      (!includePredecessor || residentPredecessorKnown) &&
      (!includeFollowing || residentFollowingKnown) &&
      residentGroups &&
      residentOrdered
    ) {
      const mutableUnion = new Set<string>(residentMutable)
      const sorted = sortedResidentIndexes
      const coverageForBlocks: string[] = []
      if (residentPredecessorKnown) {
        for (const m of residentGroups[sorted[0] - 1].messages) coverageForBlocks.push(m.id)
      }
      for (const i of sorted) for (const m of residentGroups[i].messages) coverageForBlocks.push(m.id)
      if (residentFollowingKnown) {
        for (const m of residentGroups[sorted[sorted.length - 1] + 1].messages) coverageForBlocks.push(m.id)
      }
      return buildResolved({
        orderedGroups: residentGroups,
        draftIndexes: sorted,
        predecessorBoundary: sorted[0] > 0 ? 'known' : 'unknown',
        followingBoundary: sorted[sorted.length - 1] < residentGroups.length - 1 ? 'known' : 'unknown',
        mutableUnion,
        blocks: residentBlocksFor(initialState, coverageForBlocks),
        provenance: { kind: 'resident', mutableRoute: branchId }
      })
    }
    // No-reader compatibility above is the only resident proof: without a
    // Main reader, fail closed here instead of spending a snapshot read
    // whose order alone can never prove membership or mutability.
    if (!hasMainReader || !readAroundWindow) return unavailable('read-failed')

    // Main path. A whole-topic snapshot is loaded only when a selected group
    // is absent resident (order/range unknown); otherwise bounded around
    // reads anchored at resident runs suffice.
    const needSnapshot = residentIndexes.some((i) => i < 0)
    let ordered: Message[]
    let snapshotBlocks: MessageBlock[] = []
    if (needSnapshot) {
      if (typeof deps.loadWholeTopicSnapshot !== 'function') return unavailable('read-failed')
      let snapshot: PreparedWholeTopicSnapshot
      try {
        snapshot = await deps.loadWholeTopicSnapshot(topicId, branchId)
      } catch (error) {
        preparationLogger.warn('[prepareEditSelection] whole-topic snapshot read failed; unavailable', error as Error)
        return unavailable('read-failed')
      }
      if (isStaleNow()) return unavailable('stale')
      if (
        !snapshot ||
        snapshot.snapshot?.topicId !== topicId ||
        snapshot.snapshot?.completeness !== 'whole-topic' ||
        !Array.isArray(snapshot.messages)
      ) {
        return unavailable('invalid-response')
      }
      ordered = snapshot.messages
      snapshotBlocks = Array.isArray(snapshot.blocks) ? snapshot.blocks : []
    } else {
      ordered = residentOrdered as Message[]
    }

    const workingGroups = getMessageGroups(ordered)
    const workingIndex = indexByAskId(workingGroups)
    if (selectedGroupIds.some((id) => !workingIndex.has(id))) return unavailable('unresolved-group')
    const allIndexes = selectedGroupIds.map((id) => workingIndex.get(id) as number).sort((a, b) => a - b)
    const runs = runsOfIndexes(allIndexes)

    // Only Main window reads decide mutability on this path. The union
    // starts empty (resident capability never seeds it, so an id no fresh
    // window returned cannot inherit a stale resident positive); every
    // window read below overrides its window ids outright (add AND
    // delete), so the newest determination wins per id.
    const mutableUnion = new Set<string>()
    const determined = new Set<string>()
    const collectedBlocks = new Map<string, MessageBlock>()
    for (const block of snapshotBlocks) if (block && typeof block.id === 'string') collectedBlocks.set(block.id, block)
    const anchorMessageIds: string[] = []
    let firstRunReadDone = false
    let lastRunReadDone = false

    for (let runNo = 0; runNo < runs.length; runNo++) {
      const run = runs[runNo]
      const isFirstRun = runNo === 0
      const isLastRun = runNo === runs.length - 1
      const runSelectedIds = run.flatMap((gi) => workingGroups[gi].messages.map((m) => m.id))
      const predecessorId =
        isFirstRun && run[0] > 0
          ? workingGroups[run[0] - 1].messages[workingGroups[run[0] - 1].messages.length - 1]?.id
          : null
      const followingIdx = isLastRun ? run[run.length - 1] + 1 : null
      const followingId =
        followingIdx !== null && followingIdx < workingGroups.length
          ? workingGroups[followingIdx].messages[0]?.id
          : null
      const neededDetermined = new Set<string>(runSelectedIds)
      if (includePredecessor && predecessorId) neededDetermined.add(predecessorId)
      if (includeFollowing && followingId) neededDetermined.add(followingId)
      // Coverage targets in row ids, converted to Main's viewport-group
      // counts below: the run's last row, or — on the last run when the
      // following neighbor is requested — that group's last row (which
      // necessarily includes its first row); the predecessor group's
      // first row on the first run (which necessarily includes the
      // predecessor row itself).
      const afterTargetGroup =
        isLastRun && includeFollowing && followingIdx !== null && followingIdx < workingGroups.length
          ? workingGroups[followingIdx]
          : workingGroups[run[run.length - 1]]
      const afterTargetId = afterTargetGroup.messages[afterTargetGroup.messages.length - 1]?.id ?? null
      const predecessorFirstId =
        isFirstRun && includePredecessor && run[0] > 0 ? workingGroups[run[0] - 1].messages[0]?.id : undefined

      let anchorGroupIndex = run[0]
      let guard = 0
      for (;;) {
        if ([...neededDetermined].every((id) => determined.has(id))) break
        if (isStaleNow()) return unavailable('stale')
        if (++guard > run.length + 1) return unavailable('no-progress')
        // Anchor at the group's actual head message, never at its askId:
        // an orphan assistant group carries the missing ask's id as
        // askId while its head (and only valid anchor) is the assistant.
        const anchorMessageId = workingGroups[anchorGroupIndex].messages[0]?.id
        if (!anchorMessageId) return unavailable('unresolved-group')
        // Main counts complete viewport groups adjacent to the anchor's
        // entire viewport group, not renderer whole turns: a user anchor's
        // answer run is the first group after it, a consecutive
        // same-askId assistant run is one group however many rows it has,
        // and each following turn contributes its user group plus its
        // answer group. Counting viewport groups between the anchor row
        // and the coverage target row therefore covers the anchor turn's
        // answer, the run remainder, and the following group's first row
        // (and, symmetrically, the whole predecessor group before).
        // `clampGroupCount` caps each read at 100 groups; the advancement
        // below re-anchors at the first undetermined group, so longer
        // spans advance in bounded steps instead of over-requesting.
        const beforeTargetId = anchorGroupIndex === run[0] ? predecessorFirstId : undefined
        const before = clampGroupCount(
          beforeTargetId ? (viewportGroupDistance(ordered, anchorMessageId, beforeTargetId) ?? 1) : 1
        )
        const after = clampGroupCount(
          afterTargetId ? (viewportGroupDistance(ordered, anchorMessageId, afterTargetId) ?? 1) : 1
        )
        const request: FetchMessagesWindowRequest = {
          kind: 'around',
          topicId,
          branchId,
          anchorMessageId,
          before,
          after
        }
        let response: FetchMessagesWindowResponse
        try {
          response = await readAroundWindow(request)
        } catch (error) {
          preparationLogger.warn('[prepareEditSelection] around window read failed; unavailable', error as Error)
          return unavailable('read-failed')
        }
        if (isStaleNow()) return unavailable('stale')
        if (!isValidWindowResponse(request, response)) {
          preparationLogger.error('[prepareEditSelection] malformed window response; unavailable')
          return unavailable('invalid-response')
        }
        const incoming = (response.messages ?? []) as unknown as Message[]
        if (!incoming.some((m) => m?.id === anchorMessageId)) return unavailable('invalid-response')
        if (!needSnapshot) {
          const merged = mergeWindowSegment(ordered, incoming, anchorMessageId)
          if (!merged) {
            preparationLogger.warn('[prepareEditSelection] window disjoint from resident base; unavailable')
            return unavailable('disjoint')
          }
          ordered = merged
        }
        anchorMessageIds.push(anchorMessageId)
        if (isFirstRun) firstRunReadDone = true
        if (isLastRun) lastRunReadDone = true
        const beforeDetermined = determined.size
        for (const m of incoming) if (m && typeof m.id === 'string') determined.add(m.id)
        const rawMutable = (response as unknown as { mutableMessageIds?: unknown }).mutableMessageIds
        // Strict for preparation: an absent capability array is NOT an
        // empty determination — the shared window validator tolerates it
        // for legacy fixtures, but here it would silently inherit whatever
        // older determination exists. Fail the whole preparation.
        if (!Array.isArray(rawMutable)) {
          preparationLogger.error('[prepareEditSelection] window response lacks mutableMessageIds array; unavailable')
          return unavailable('invalid-response')
        }
        // Newest Main determination wins per id: a fresh window that omits
        // a previously mutable id is a downgrade, never inherited. This
        // overrides both the resident seed and any overlapping earlier
        // window read for every id present in this window.
        const freshMutable = new Set<string>()
        for (const id of rawMutable) if (typeof id === 'string' && id.length > 0) freshMutable.add(id)
        for (const m of incoming) {
          if (!m || typeof m.id !== 'string') continue
          if (freshMutable.has(m.id)) mutableUnion.add(m.id)
          else mutableUnion.delete(m.id)
        }
        for (const block of (response.blocks ?? []) as unknown as MessageBlock[]) {
          if (block && typeof block.id === 'string') collectedBlocks.set(block.id, block)
        }
        if ([...neededDetermined].every((id) => determined.has(id))) break
        // Advance the anchor to the first still-undetermined selected group.
        const nextIndex = run.find((gi) =>
          workingGroups[gi].messages.some((m) => neededDetermined.has(m.id) && !determined.has(m.id))
        )
        if (nextIndex === undefined || nextIndex === anchorGroupIndex) {
          if (determined.size === beforeDetermined) return unavailable('no-progress')
          // Undetermined ids remain but no later group can anchor them (the
          // run tail is beyond this window and the next read anchored here
          // still did not arrive): fail closed rather than loop.
          if (run[run.length - 1] === anchorGroupIndex) return unavailable('disjoint')
          anchorGroupIndex = run[run.length - 1]
          continue
        }
        anchorGroupIndex = nextIndex
      }
    }

    if (isStaleNow()) return unavailable('stale')

    const finalGroups = getMessageGroups(ordered)
    const finalIndex = indexByAskId(finalGroups)
    if (selectedGroupIds.some((id) => !finalIndex.has(id))) return unavailable('unresolved-group')
    const finalIndexes = selectedGroupIds.map((id) => finalIndex.get(id) as number)

    const firstSelected = Math.min(...finalIndexes)
    const lastSelected = Math.max(...finalIndexes)
    const predecessorBoundary: PreparedNeighborBoundary =
      firstSelected > 0 ? 'known' : needSnapshot || firstRunReadDone ? 'route-start' : 'unknown'
    const followingBoundary: PreparedNeighborBoundary =
      lastSelected < finalGroups.length - 1 ? 'known' : needSnapshot || lastRunReadDone ? 'route-end' : 'unknown'
    // Requested neighbors must be proven: a known neighbor group must exist
    // in the final order, or the boundary must be a proven route edge.
    if (includePredecessor && firstSelected === 0 && predecessorBoundary === 'unknown') {
      return unavailable('disjoint')
    }
    if (includeFollowing && lastSelected >= finalGroups.length - 1 && followingBoundary === 'unknown') {
      return unavailable('disjoint')
    }

    return buildResolved({
      orderedGroups: finalGroups,
      draftIndexes: finalIndexes,
      predecessorBoundary,
      followingBoundary,
      mutableUnion,
      blocks: [...collectedBlocks.values()],
      provenance: needSnapshot
        ? { kind: 'whole-topic-order+main-window', anchorMessageIds }
        : { kind: 'main-window', anchorMessageIds }
    })
  } catch (error) {
    preparationLogger.error('[prepareEditSelection] unexpected failure; unavailable', error as Error)
    return unavailable('read-failed')
  }
}
