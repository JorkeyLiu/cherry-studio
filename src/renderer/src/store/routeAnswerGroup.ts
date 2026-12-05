import type { Message } from '@renderer/types/newMessage'

import type { RootState } from './index'
import { selectActiveBranchId } from './topicBranch'

/**
 * BRANCH-4/9/12: renderer-side answer-group capability helpers.
 *
 * Main SQLite is the final authority (it resolves the complete group,
 * including window-outside members, in one transaction). These helpers are
 * the renderer precheck + UI capability layer only:
 *
 * - single-message checks (`isMutableForActiveRoute`) stay for mutations
 *   that touch exactly one message;
 * - group mutations (select/fold, useful, reorder, append multi-model,
 *   retry-all) must resolve the LOADED assistant members and require every
 *   loaded member mutable through the active route (owner equality).
 *   Reading the loaded user root never requires mutability (BRANCH-12);
 *   only actually-written members gate the UI.
 * - window-outside members are unknown to the renderer; the Main guard is
 *   the authoritative query for them. UI treats unknown capability as
 *   fail-closed (hidden/disabled).
 */

type MessagesSliceShape = {
  mutableRouteByTopic?: Record<string, string | null>
  mutableMessageIdsByTopic?: Record<string, string[]>
  messageIdsByTopic?: Record<string, string[]>
}
/** Shared stable empty shape for a store without a readable messages slice. */
const NO_MESSAGES_SLICE: MessagesSliceShape = Object.freeze({})

function messagesSliceOf(state: RootState): MessagesSliceShape {
  return (state as unknown as { messages?: MessagesSliceShape }).messages ?? NO_MESSAGES_SLICE
}

/**
 * Active route of a logical topic for branch-aware writes/reads
 * (null = main route). Single source: the topicBranch slice. Never throws —
 * an unreadable store resolves to the main route.
 */
export const activeRouteOf = (getState: (() => RootState) | undefined, topicId: string): string | null => {
  try {
    if (typeof getState !== 'function') return null
    return selectActiveBranchId(getState(), topicId)
  } catch {
    return null
  }
}

/**
 * Addressed route of a logical topic for an authoritative group mutation
 * (null = main route). This is the fail-closed counterpart of
 * `activeRouteOf`: a writer that cannot resolve the route it addresses must
 * never fall back to the main route, so an unreadable store throws instead of
 * guessing. A resolved `null` is a real main-route statement, not a default.
 */
export const requireActiveRouteOf = (getState: (() => RootState) | undefined, topicId: string): string | null => {
  if (typeof getState !== 'function') {
    throw new Error(`Cannot resolve the addressed route of topic ${topicId} for a group mutation`)
  }
  try {
    return selectActiveBranchId(getState(), topicId)
  } catch (error) {
    throw new Error(
      `Cannot resolve the addressed route of topic ${topicId} for a group mutation: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
}

/**
 * Renderer precheck against the Main-authoritative window capability
 * (mutableMessageIds). Fail-closed: unknown/stale capability, route mismatch,
 * or non-resident IDs are immutable. Never guesses from branchId alone.
 * Thunk entries precheck here; the Main guard remains authoritative and its
 * failure keeps the existing toast path.
 */
export const isMutableForActiveRoute = (state: RootState, topicId: string, messageId: string): boolean => {
  try {
    const route = selectActiveBranchId(state, topicId)
    const slice = messagesSliceOf(state)
    const storedRoute = slice.mutableRouteByTopic?.[topicId] ?? null
    if (storedRoute !== route) return false
    const mutable = slice.mutableMessageIdsByTopic?.[topicId]
    const loaded = slice.messageIdsByTopic?.[topicId]
    if (!Array.isArray(mutable) || !Array.isArray(loaded)) return false
    const membership = routeMembership(loaded, mutable)
    return membership.mutable.has(messageId) && membership.loaded.has(messageId)
  } catch {
    return false
  }
}

/** Throw fail-closed when the message is not mutable through the active route. */
export const requireMutableForActiveRoute = (state: RootState, topicId: string, messageId: string): void => {
  if (!isMutableForActiveRoute(state, topicId, messageId)) {
    throw new Error(`Message ${messageId} is immutable through this route`)
  }
}

/** Loaded-projection answer group resolved around one member/root ID. */
export interface LoadedAnswerGroup {
  /** Group key: the user root ID (assistant `askId`). */
  askId: string
  /** User root ID when it is in the loaded projection; null otherwise (window-outside/orphan). */
  userRootId: string | null
  /** Loaded assistant member IDs (loaded order). */
  memberIds: string[]
  /** All loaded IDs forming the group (root first when loaded, then members). */
  allIds: string[]
}

/**
 * Resolve the loaded answer group for `memberOrRootId` from the current
 * loaded projection. Returns null when the ID is unknown, has no group key
 * (non-assistant without answers / role without askId), or the loaded
 * projection is absent.
 *
 * The user root joins `allIds` only when it is loaded; a window-outside
 * root stays unknown to the renderer and is decided by the Main guard.
 */
export function resolveLoadedAnswerGroup(
  state: RootState,
  topicId: string,
  memberOrRootId: string
): LoadedAnswerGroup | null {
  try {
    const slice = messagesSliceOf(state)
    const loaded = slice.messageIdsByTopic?.[topicId]
    if (!Array.isArray(loaded) || loaded.length === 0) return null
    const entities = (state as unknown as { messages?: { entities?: Record<string, Message | undefined> } }).messages
      ?.entities
    if (!entities) return null
    const seed = entities[memberOrRootId]
    let askId: string | null = null
    if (seed) {
      if (seed.role === 'assistant' && typeof seed.askId === 'string' && seed.askId.length > 0) {
        askId = seed.askId
      } else if (seed.id === memberOrRootId) {
        // A user/system root addresses its own group key.
        askId = seed.id
      }
    }
    if (!askId) return null
    const index = answerGroupIndex(loaded, entities)
    return index.groups.get(askId) ?? null
  } catch {
    return null
  }
}

interface AnswerGroupIndex {
  groups: Map<string, LoadedAnswerGroup>
  membersByAskId: Map<string, string[]>
}

const answerGroupIndexes = new WeakMap<object, WeakMap<object, AnswerGroupIndex>>()

function answerGroupIndex(loaded: string[], entities: Record<string, Message | undefined>): AnswerGroupIndex {
  let byLoadedIds = answerGroupIndexes.get(entities)
  if (!byLoadedIds) {
    byLoadedIds = new WeakMap()
    answerGroupIndexes.set(entities, byLoadedIds)
  }
  const cached = byLoadedIds.get(loaded)
  if (cached) return cached

  const membersByAskId = new Map<string, string[]>()
  const loadedIds = new Set(loaded)
  for (const id of loaded) {
    const message = entities[id]
    if (!message || message.role !== 'assistant' || typeof message.askId !== 'string') continue
    const members = membersByAskId.get(message.askId) ?? []
    members.push(id)
    membersByAskId.set(message.askId, members)
  }

  const groups = new Map<string, LoadedAnswerGroup>()
  for (const [askId, memberIds] of membersByAskId) {
    const root = entities[askId]
    const userRootId = root && loadedIds.has(askId) ? askId : null
    groups.set(askId, {
      askId,
      userRootId,
      memberIds,
      allIds: userRootId ? [userRootId, ...memberIds] : [...memberIds]
    })
  }
  const index = { groups, membersByAskId }
  byLoadedIds.set(loaded, index)
  return index
}

const routeMemberships = new WeakMap<object, WeakMap<object, { loaded: Set<string>; mutable: Set<string> }>>()

function routeMembership(loaded: string[], mutable: string[]): { loaded: Set<string>; mutable: Set<string> } {
  let byMutableIds = routeMemberships.get(loaded)
  if (!byMutableIds) {
    byMutableIds = new WeakMap()
    routeMemberships.set(loaded, byMutableIds)
  }
  let membership = byMutableIds.get(mutable)
  if (!membership) {
    membership = { loaded: new Set(loaded), mutable: new Set(mutable) }
    byMutableIds.set(mutable, membership)
  }
  return membership
}

/**
 * Group-level capability: every loaded assistant member must be mutable
 * through the active route (BRANCH-12 actual-write-target). The loaded user
 * root is a read-only reference and never gates mutability. Unknown
 * capability, route mismatch, or any loaded immutable member fails closed.
 * Window-outside members are decided by the Main guard.
 */
export function isLoadedAnswerGroupMutable(state: RootState, topicId: string, group: LoadedAnswerGroup): boolean {
  for (const id of group.memberIds) {
    if (!isMutableForActiveRoute(state, topicId, id)) return false
  }
  return group.memberIds.length > 0
}

/** Throw fail-closed unless the loaded answer group is fully mutable. */
export function requireLoadedAnswerGroupMutable(state: RootState, topicId: string, group: LoadedAnswerGroup): void {
  if (!isLoadedAnswerGroupMutable(state, topicId, group)) {
    throw new Error(`Answer group ${group.askId} is immutable through this route`)
  }
}

/**
 * Resolve + require in one step for thunk entries: unknown group or any
 * loaded immutable member throws fail-closed before any IPC call.
 */
export function requireAnswerGroupForMember(
  state: RootState,
  topicId: string,
  memberOrRootId: string
): LoadedAnswerGroup {
  const group = resolveLoadedAnswerGroup(state, topicId, memberOrRootId)
  if (!group) {
    throw new Error(`Answer group for ${memberOrRootId} is unknown through this route`)
  }
  requireLoadedAnswerGroupMutable(state, topicId, group)
  return group
}

/** Loaded assistant member IDs for one group key (loaded order; may be empty). */
export function loadedAnswerMemberIds(state: RootState, topicId: string, askId: string): string[] {
  try {
    const slice = messagesSliceOf(state)
    const loaded = slice.messageIdsByTopic?.[topicId]
    if (!Array.isArray(loaded) || loaded.length === 0) return []
    const entities = (state as unknown as { messages?: { entities?: Record<string, Message | undefined> } }).messages
      ?.entities
    if (!entities) return []
    return answerGroupIndex(loaded, entities).membersByAskId.get(askId) ?? []
  } catch {
    return []
  }
}

/**
 * Batch/resend precheck (A5): every LOADED answer member of `askId` must be
 * mutable through the active route. Vacuous-true when no member is loaded —
 * window-outside members are decided by the Main per-item guard, and the
 * caller must stop at the first Main failure without claiming atomicity.
 * Known-immutable loaded members throw fail-closed before any IPC call.
 */
export function requireLoadedAnswerMembersMutable(state: RootState, topicId: string, askId: string): void {
  for (const id of loadedAnswerMemberIds(state, topicId, askId)) {
    requireMutableForActiveRoute(state, topicId, id)
  }
}

/** Serializable capability snapshot for hooks without getState access. */
export interface RouteCapabilitySnapshot {
  activeRoute: string | null
  mutableRoute: string | null | undefined
  mutableIds: readonly string[] | undefined
  loadedIds: readonly string[] | undefined
}

/**
 * Fail-closed snapshot for an unreadable store. Shared so a failing read
 * never allocates and never invalidates a caller's memo.
 */
const NO_ROUTE_CAPABILITY: RouteCapabilitySnapshot = {
  activeRoute: null,
  mutableRoute: undefined,
  mutableIds: undefined,
  loadedIds: undefined
}

/**
 * Reference-stable snapshot cache keyed by the STORE-OWNED slice the snapshot
 * is resolved from — never by the store state object.
 *
 * The snapshot projects four values: the active route (from the topicBranch
 * slice) plus this topic's three message-slice references (loaded window,
 * mutable ids, mutable message route). Callers feed the result into memos whose
 * dependency identity is observed downstream (fold-unfold capability of the
 * message flow), so a freshly allocated object per selector call silently
 * defeats those memos even when the capability itself never changed.
 *
 * Keying by the state object is not sufficient: every dispatch re-creates the
 * Redux root state, so an update that touches only an unrelated slice would
 * still hand back a new object. The messages slice is the store owner of three
 * of the four values, and `combineReducers` keeps that slice reference
 * identical across dispatches that do not write it, so the entry survives
 * unrelated updates. The weak key ties the entry's lifetime to that slice; each
 * entry references only values that slice (or the current topicBranch slice)
 * already owns.
 */
const routeCapabilityBySlice = new WeakMap<object, Map<string, RouteCapabilitySnapshot>>()

const sameRouteCapability = (a: RouteCapabilitySnapshot, b: RouteCapabilitySnapshot): boolean =>
  a.activeRoute === b.activeRoute &&
  a.mutableRoute === b.mutableRoute &&
  a.mutableIds === b.mutableIds &&
  a.loadedIds === b.loadedIds

/**
 * Select the mutation capability snapshot for one topic (never throws).
 *
 * Identical resolved values ⇒ the same snapshot reference, across both repeated
 * reads and new store versions that leave the slice untouched. The active route
 * lives in another slice, so every hit is still value-compared: a route switch,
 * a replaced id array, or an in-place array/map mutation allocates a new
 * snapshot rather than serving a stale one. A messages write replaces the slice
 * object (and so its cache bucket) even when this topic's capability is
 * unchanged — conservative reallocation, never a stale value.
 */
export function selectRouteCapability(state: RootState, topicId: string): RouteCapabilitySnapshot {
  let slice: MessagesSliceShape
  let next: RouteCapabilitySnapshot
  try {
    slice = messagesSliceOf(state)
    next = {
      activeRoute: selectActiveBranchId(state, topicId),
      mutableRoute: slice.mutableRouteByTopic?.[topicId],
      mutableIds: slice.mutableMessageIdsByTopic?.[topicId],
      loadedIds: slice.messageIdsByTopic?.[topicId]
    }
  } catch {
    return NO_ROUTE_CAPABILITY
  }
  let byTopic = routeCapabilityBySlice.get(slice)
  if (!byTopic) {
    byTopic = new Map()
    routeCapabilityBySlice.set(slice, byTopic)
  }
  const cached = byTopic.get(topicId)
  if (cached && sameRouteCapability(cached, next)) return cached
  byTopic.set(topicId, next)
  return next
}

/**
 * Pure segment/batch precheck (B5): every member ID must be mutable through
 * the snapshot's active route. Unknown capability, route mismatch, or any
 * non-mutable/non-loaded member throws fail-closed with zero IPC calls.
 */
export function requireIdsMutableForRoute(snap: RouteCapabilitySnapshot, topicId: string, ids: string[]): void {
  const storedRoute = snap.mutableRoute ?? null
  if (storedRoute !== snap.activeRoute) {
    throw new Error(`Route capability for topic ${topicId} is unknown through this route`)
  }
  if (!Array.isArray(snap.mutableIds)) {
    throw new Error(`Route capability for topic ${topicId} is unknown through this route`)
  }
  const mutable = new Set(snap.mutableIds)
  const loaded = new Set(Array.isArray(snap.loadedIds) ? snap.loadedIds : [])
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || !mutable.has(id) || !loaded.has(id)) {
      throw new Error(`Message ${id} is immutable through this route`)
    }
  }
}

/**
 * Group-head ownership input: the Main-resolved stable head owner carried by
 * a catalog entity. Only these typed fields decide mutation authority — never
 * a loaded first member, never selection mutability, never head presence in
 * the current window.
 */
export interface SegmentHeadOwnership {
  readonly ownerTopicId?: string
  readonly ownerBranchId?: string | null
}

/**
 * Whether the addressed route owns the group head (mutation authority).
 *
 * Compares the Main-resolved head owner against the addressed route (topic
 * AND branch). Fail-closed: missing or invalid owner metadata is never owned.
 * A head that is absent from the window (or the route) does NOT change
 * ownership — absence only affects reachability (`headerInRoute`), which is
 * decided separately. Read and navigation stay available on non-owner routes;
 * only metadata/membership mutation is gated.
 */
export function isGroupHeadOwnedByRoute(
  segment: SegmentHeadOwnership | null | undefined,
  topicId: string,
  branchId: string | null
): boolean {
  try {
    if (!segment || typeof segment.ownerTopicId !== 'string') return false
    if (!('ownerBranchId' in segment)) return false
    return segment.ownerTopicId === topicId && (segment.ownerBranchId ?? null) === (branchId ?? null)
  } catch {
    return false
  }
}
