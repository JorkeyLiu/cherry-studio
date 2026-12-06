import { createAction, createSlice, type PayloadAction } from '@reduxjs/toolkit'
import type { TopicSegment } from '@renderer/types/topicSegment'
import type { FetchMessagesWindowResponse } from '@shared/chatDb'

/**
 * Renderer-local boundary metadata of the topic's most recently published read
 * window: the Main-declared `hasMoreBefore` / `hasMoreAfter` of that single
 * response, retained so viewport assembly keeps its pagination boundary.
 *
 * Explicitly distinct from (never merged with, PROJ-4):
 * - whole-topic completeness — a window boundary never claims a whole topic;
 * - the viewport `MessageWindow` — no group ranges, display budget or
 *   `hasMoreOlder` / `hasMoreNewer` derivation lives here;
 * - the originating `'window'` capability itself — this is a retained
 *   projection record, not a live Main response.
 *
 * Window intent stays verbatim: a `latest` window and an `around` window each
 * publish their own `hasMoreBefore` / `hasMoreAfter`; these are never relabeled
 * as older/newer traversal facts.
 *
 * Route and endpoint scope: the record also carries the route the read
 * addressed, the existing route-generation token, and the first/last row of
 * the read window those two flags describe. A boundary is only usable for the
 * same topic + route (and the same route generation) and only for the
 * projection edge it was declared on: a `false` declared at row A never speaks
 * about a projection whose oldest row is not A. Consumers apply each flag
 * through the viewport's edge-scoping gate, so a retained record can never
 * claim a page the read did not declare.
 * Non-persistent and never StoreSync'ed (resident-registry slice contract): a
 * projection record that is discardable and rebuildable, never a second
 * authority.
 */
export interface ResidentWindowCompleteness {
  hasMoreBefore: boolean
  hasMoreAfter: boolean
  /** Route the read addressed (null = main route). */
  route: string | null
  /**
   * Existing route-generation token (`topicBranch/routeGenerationByTopic`)
   * captured when the read was committed. Absent = unrecorded (legacy record).
   */
  routeGeneration?: number
  /** First row of the read window `hasMoreBefore` was declared for. */
  oldestMessageId?: string
  /** Last row of the read window `hasMoreAfter` was declared for. */
  newestMessageId?: string
}

export interface ResidentEntry {
  chatData: boolean
  segments: boolean
  residentTopic: boolean
  applicabilityGeneration: number
  /**
   * Latest published read-window boundary for this topic (absent = never
   * published). Written only by the joint resident-complete publication, so a
   * rejected/discarded publication never writes it, and retained across
   * residency invalidations exactly like the resident window it bounds.
   */
  windowCompleteness?: ResidentWindowCompleteness
}

export interface ResidentRegistryState {
  entries: Record<string, ResidentEntry>
}

const initialState: ResidentRegistryState = {
  entries: {}
}

export interface JointPublishPayload {
  topicId: string
  generation: number
  windowResponse: FetchMessagesWindowResponse
  segments: TopicSegment[]
  /**
   * Requested route key for the published window (null = main). Optional for
   * backward compatibility; absent clears capability fail-closed.
   */
  route?: string | null
  /** Route-generation token captured for the published read (optional). */
  routeGeneration?: number
}

export const JOINT_PUBLISH_COMPLETE = 'resident/jointPublishComplete'

export const publishResidentComplete = createAction<JointPublishPayload>(JOINT_PUBLISH_COMPLETE)

/**
 * Window-boundary publication for a committed Main window read.
 *
 * The joint publication installs residency and carries the read's boundary;
 * a route window read (`loadRouteMessagesThunk` and its deferred commit sites)
 * installs the projection WITHOUT a residency claim, so it publishes its own
 * boundary here. Both publishers write the same record through the same
 * reducer helper, so route loads, initial assembly and restore all read one
 * route/endpoint-scoped fact instead of relying on a later repair.
 *
 * No applicability-generation fence: this record is a route-tagged read fact,
 * never a residency claim. Currency is enforced by the reading thunk's own
 * supersession/deletion/route guards, and a foreign route (or an advanced
 * route generation) is rejected by the selector.
 */
export const WINDOW_BOUNDARY_PUBLISH = 'resident/windowBoundaryPublish'

/** The Main window meta a boundary declaration is taken from. */
export interface WindowBoundarySource {
  hasMoreBefore?: boolean
  hasMoreAfter?: boolean
  firstMessageId?: string | null
  lastMessageId?: string | null
}

export interface WindowBoundaryPublishPayload {
  topicId: string
  /** Route the read addressed (null = main route). */
  route: string | null
  /** Route-generation token captured at dispatch (absent = unrecorded). */
  routeGeneration?: number
  window: WindowBoundarySource
}

export const publishWindowBoundary = createAction<WindowBoundaryPublishPayload>(WINDOW_BOUNDARY_PUBLISH)

/**
 * Single boundary writer shared by both publications. An absent window payload
 * leaves the retained boundary untouched (only a present window response
 * writes). Identical values keep the existing object reference.
 */
const writeWindowBoundary = (
  entry: ResidentEntry,
  window: WindowBoundarySource | null | undefined,
  route: string | null,
  routeGeneration?: number
): void => {
  if (!window) return
  const oldestMessageId =
    typeof window.firstMessageId === 'string' && window.firstMessageId.length > 0 ? window.firstMessageId : undefined
  const newestMessageId =
    typeof window.lastMessageId === 'string' && window.lastMessageId.length > 0 ? window.lastMessageId : undefined
  const next: ResidentWindowCompleteness = {
    hasMoreBefore: !!window.hasMoreBefore,
    hasMoreAfter: !!window.hasMoreAfter,
    route: route ?? null,
    ...(typeof routeGeneration === 'number' && Number.isFinite(routeGeneration) ? { routeGeneration } : {}),
    ...(oldestMessageId ? { oldestMessageId } : {}),
    ...(newestMessageId ? { newestMessageId } : {})
  }
  const prev = entry.windowCompleteness
  if (
    prev &&
    prev.hasMoreBefore === next.hasMoreBefore &&
    prev.hasMoreAfter === next.hasMoreAfter &&
    (prev.route ?? null) === next.route &&
    prev.routeGeneration === next.routeGeneration &&
    prev.oldestMessageId === next.oldestMessageId &&
    prev.newestMessageId === next.newestMessageId
  ) {
    return
  }
  entry.windowCompleteness = next
}

/**
 * Authority-backed local segment-catalog publication (segment-only).
 *
 * ONE explicit path that can preserve an unchanged resident message
 * projection after a segment-only mutation (create/dissolve/membership and
 * shared restore/copy/cut convergence). Carries the complete Main catalog
 * (PROJ-10/I-5) plus applicability-generation and resident-window provenance.
 * Route-neutral catalog vs route-local window: the catalog list is neutral;
 * `messageIds` protects the current loaded window (null = no resident window
 * to protect, never re-residents). Raw unpaired/fromSync structural actions
 * keep invalidating; never spoof isJointFollowUp/isDeletePairedFollowUp here.
 */
export const SEGMENT_CATALOG_PUBLISH_COMPLETE = 'resident/segmentCatalogPublishComplete'

export interface SegmentCatalogPublishPayload {
  topicId: string
  generation: number
  segments: TopicSegment[]
  /** Current resident window at publish time; null when nonresident. */
  messageIds: readonly string[] | null
  /**
   * Content-aware applicability token (small typed token, no new cache).
   * - `route`: addressed route provenance at capture (null = main). When
   *   present the root guard requires the current active route to match.
   * - `baseFingerprint`: authority-field fingerprint of the catalog at capture.
   *   When present the root guard requires the current catalog to still equal
   *   the captured base (prevents an older list overwriting a newer accepted
   *   snapshot even with identical IDs).
   * Absent fields retain the legacy gen+window check (backward compat).
   */
  route?: string | null
  baseFingerprint?: string
  /**
   * Existing route-generation token (`topicBranch/routeGenerationByTopic`).
   * When present the root guard requires the current token to still equal
   * the captured token, so an away-and-back excursion (identical route value
   * but bumped generation) discards without touching the successor window.
   * Absent retains the legacy gen+window/route/catalog check.
   */
  routeGeneration?: number
}

export const publishSegmentCatalogComplete = createAction<SegmentCatalogPublishPayload>(
  SEGMENT_CATALOG_PUBLISH_COMPLETE
)

/**
 * Authority-field fingerprint for a segment catalog (order-sensitive).
 * Covers every authority field compared by the root identical-receive guard
 * (id/topicId/name/color/sortOrder/first/last/count/membership), never
 * names-only. Empty readbacks are filtered like the slice (no phantoms).
 */
export const fingerprintSegmentCatalog = (segments: unknown): string => {
  try {
    if (!Array.isArray(segments)) return ''
    const isEmpty = (s: any) =>
      !s ||
      s.messageCount === 0 ||
      !Array.isArray(s.messageIds) ||
      s.messageIds.length === 0 ||
      s.firstMessageId === null ||
      s.lastMessageId === null
    const ordered = [...segments]
      .filter((s) => !isEmpty(s))
      .sort((x: any, y: any) => {
        const ax = typeof x?.sortOrder === 'number' && Number.isFinite(x.sortOrder) ? x.sortOrder : Infinity
        const bx = typeof y?.sortOrder === 'number' && Number.isFinite(y.sortOrder) ? y.sortOrder : Infinity
        if (ax !== bx) return ax - bx
        const ai = typeof x?.id === 'string' ? x.id : ''
        const bi = typeof y?.id === 'string' ? y.id : ''
        return ai < bi ? -1 : ai > bi ? 1 : 0
      })
    return ordered
      .map((s: any) => {
        const ids = Array.isArray(s.messageIds) ? s.messageIds.join(',') : ''
        return [
          s.id,
          s.topicId,
          s.name,
          s.color ?? '',
          // Folded presentation state is part of catalog identity: a fold
          // toggle must be publishable, not treated as an identical snapshot.
          s.folded === true ? 'folded' : 'expanded',
          s.sortOrder,
          s.firstMessageId,
          s.lastMessageId,
          s.messageCount,
          ids,
          s.createdAt ?? '',
          s.updatedAt ?? ''
        ].join('|')
      })
      .join(';')
  } catch {
    return ''
  }
}

/**
 * Guard for the segment-catalog publication. True = discard (fail closed,
 * never install stale catalog, never restore residency from stale data).
 * - malformed payload -> discard
 * - generation mismatch (bumped/evicted) -> discard
 * - resident: requires payload window to exactly equal the current loaded
 *   window; null payload window or missing/unequal current window -> discard
 * - nonresident: requires payload window null (never re-resident); a
 *   non-null payload window for a nonresident topic -> discard
 * - route provenance (when present): current active route must equal the
 *   captured route (a route switch discards, never invalidates the successor)
 * - route generation (when present, existing `routeGenerationByTopic` token):
 *   current token must equal the captured token, so an away-and-back with an
 *   identical route value still discards without touching the successor
 * - catalog identity (when present): current catalog fingerprint must still
 *   equal the captured base (a newer accepted catalog discards the older
 *   list even with identical IDs/content)
 */
export const shouldDiscardSegmentCatalogPublish = (state: unknown, payload: unknown): boolean => {
  const p = payload as Partial<SegmentCatalogPublishPayload> | undefined
  const topicId = p?.topicId
  const generation = p?.generation
  const segments = p?.segments
  const messageIds = p?.messageIds
  if (typeof topicId !== 'string' || topicId.length === 0) return true
  if (typeof generation !== 'number' || !Number.isFinite(generation)) return true
  if (!Array.isArray(segments)) return true
  const entry = (state as any)?.residentRegistry?.entries?.[topicId]
  const currentGen: number = entry?.applicabilityGeneration ?? 0
  if (currentGen !== generation) return true
  // Route provenance: a switch away (including away-and-back with a live
  // generation change handled above) discards the older publication without
  // touching the successor window.
  if (typeof p?.route !== 'undefined') {
    try {
      const curRoute = (state as any)?.topicBranch?.activeBranchIdByTopic?.[topicId] ?? null
      const want = p?.route ?? null
      const cur = (curRoute as string | null) ?? null
      if (cur !== want) return true
    } catch {
      return true
    }
  }
  // Route generation (existing token, no new state machine): an
  // away-and-back excursion bumps the token twice while the route value
  // returns identical, so the older publication still discards.
  if (typeof p?.routeGeneration === 'number') {
    try {
      const raw = (state as any)?.topicBranch?.routeGenerationByTopic?.[topicId]
      const curGen = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
      if (curGen !== p?.routeGeneration) return true
    } catch {
      return true
    }
  }
  // Catalog identity: the current catalog must still equal the captured base.
  // A newer accepted snapshot (even with identical IDs) discards the older
  // list instead of regressing it.
  if (typeof p?.baseFingerprint === 'string') {
    try {
      const ids: string[] = (state as any)?.topicSegments?.segmentsByTopic?.[topicId] ?? []
      const entities = (state as any)?.topicSegments?.segments?.entities ?? {}
      const current = ids.map((id: string) => entities[id]).filter(Boolean)
      if (fingerprintSegmentCatalog(current) !== p.baseFingerprint) return true
    } catch {
      return true
    }
  }
  const currentResident: boolean = !!entry?.residentTopic
  const currentIds: unknown = (state as any)?.messages?.messageIdsByTopic?.[topicId]
  if (currentResident) {
    if (!Array.isArray(messageIds)) return true
    if (!Array.isArray(currentIds)) return true
    if ((messageIds as readonly string[]).length !== (currentIds as string[]).length) return true
    for (let i = 0; i < (messageIds as readonly string[]).length; i++) {
      if ((messageIds as readonly string[])[i] !== (currentIds as string[])[i]) return true
    }
    return false
  }
  // Nonresident: must not carry a window (never re-resident from stale data).
  if (messageIds !== null && messageIds !== undefined) return true
  return false
}

export const RETENTION_EVICT = 'retention/evictTopic'
export const RETENTION_EVICT_MANY = 'retention/evictTopics'
/**
 * Dedicated renderer-local retention fencing action.
 *
 * Advances only the renderer applicability generation to fence in-flight
 * staged fetches that captured a prior generation. This is not an
 * authoritative deletion generation and must never be confused with
 * topicDeletionInvalidation's deletion generation. Retention eviction
 * removes only renderer projections (messages/blocks/segments/window
 * completeness/context closure) while preserving scroll snapshots and
 * without touching SQLite or terminating streams.
 *
 * `retentionEvictMany` is the batched form of the same action: one dispatch
 * for a whole victim set, with the per-topic generation/window/entry semantics
 * identical to `retentionEvict` (below). Never StoreSync'ed, renderer-local.
 */
export const retentionEvict = createAction<string>(RETENTION_EVICT)
export const retentionEvictMany = createAction<string[]>(RETENTION_EVICT_MANY)

/**
 * Apply retention eviction semantics to one topic: advance its applicability
 * generation, drop chat/segment/residency claims and the retained read-window
 * boundary. Exit is never `clearEntry` — an evicted topic keeps a generation
 * fence so a stale in-flight publication still discards.
 */
function applyRetentionEvictionToEntry(state: ResidentRegistryState, topicId: string): void {
  const prev = state.entries[topicId]
  const nextGen = (prev?.applicabilityGeneration ?? 0) + 1
  // Retention eviction is the other explicit clearing mechanism for the
  // retained read-window boundary (the projection is reclaimed, not fenced).
  state.entries[topicId] = {
    chatData: false,
    segments: false,
    residentTopic: false,
    applicabilityGeneration: nextGen
  }
}

const residentRegistrySlice = createSlice({
  name: 'residentRegistry',
  initialState,
  reducers: {
    bumpGeneration(state, action: PayloadAction<string>) {
      const topicId = action.payload
      const prev = state.entries[topicId]
      const nextGen = (prev?.applicabilityGeneration ?? 0) + 1
      state.entries[topicId] = {
        chatData: false,
        segments: false,
        residentTopic: false,
        applicabilityGeneration: nextGen,
        // Residency invalidation never drops the retained read-window boundary;
        // only deletion and retention eviction do.
        ...(prev?.windowCompleteness ? { windowCompleteness: prev.windowCompleteness } : {})
      }
    },
    invalidateForDeletion(state, action: PayloadAction<string>) {
      const topicId = action.payload
      const prev = state.entries[topicId]
      const nextGen = (prev?.applicabilityGeneration ?? 0) + 1
      // Hard deletion is the single clearing mechanism for this topic's
      // retained read-window boundary: the boundary dies with the topic.
      state.entries[topicId] = {
        chatData: false,
        segments: false,
        residentTopic: false,
        applicabilityGeneration: nextGen
      }
    },
    clearEntry(state, action: PayloadAction<string>) {
      delete state.entries[action.payload]
    },
    resetAll(state) {
      state.entries = {}
    },
    markSegmentsLoaded(state, action: PayloadAction<string>) {
      const topicId = action.payload
      const entry = state.entries[topicId]
      // Standalone segment replacement must invalidate the joint completeness claim
      // and advance applicabilityGeneration (LOCK-302). Only a same-generation
      // staged validated chat-data+segment pair may establish or retain
      // joint residency; standalone success leaves the topic non-resident
      // until the next paired joint republish.
      if (!entry) {
        state.entries[topicId] = {
          chatData: false,
          segments: true,
          residentTopic: false,
          applicabilityGeneration: 1
        }
        return
      }
      const nextGen = (entry.applicabilityGeneration ?? 0) + 1
      state.entries[topicId] = {
        chatData: false,
        segments: true,
        residentTopic: false,
        applicabilityGeneration: nextGen,
        // Standalone segment publications never clear the read-window boundary.
        ...(entry.windowCompleteness ? { windowCompleteness: entry.windowCompleteness } : {})
      }
    }
  },
  extraReducers: (builder) => {
    builder.addCase(publishResidentComplete, (state, action) => {
      const { topicId, generation, windowResponse } = action.payload
      const entry = state.entries[topicId]
      if (!entry) return
      if (entry.applicabilityGeneration !== generation) return
      entry.chatData = true
      entry.segments = true
      entry.residentTopic = true
      // The read-window boundary rides the publication that installs the
      // resident window, so it is written only after the generation guard
      // passed: a discarded/stale publication never touches it. Route,
      // route generation and the read's own first/last row are part of the
      // record, so it can never be applied to a different route or projection.
      // An absent window payload leaves the retained boundary untouched.
      writeWindowBoundary(entry, windowResponse?.window, action.payload.route ?? null, action.payload.routeGeneration)
    })
    builder.addCase(publishWindowBoundary, (state, action) => {
      const { topicId, route, routeGeneration, window } = action.payload
      const entry = state.entries[topicId]
      // A boundary is a read fact about a resident projection, never a reason
      // to create residency: a topic without an entry (never registered or
      // evicted) publishes nothing and stays fail-closed.
      if (!entry) return
      writeWindowBoundary(entry, window, route ?? null, routeGeneration)
    })
    builder.addCase(publishSegmentCatalogComplete, (state, action) => {
      // Slice-local guard (generation only; full window provenance is enforced
      // by the root guard before appReducer). Valid publication preserves:
      // resident stays resident with no generation bump; nonresident installs
      // the catalog marker without claiming residency; missing entry with
      // generation 0 creates the nonresident marker; evicted (missing with
      // generation >0) or mismatched generation discards.
      const { topicId, generation } = action.payload
      const entry = state.entries[topicId]
      if (!entry) {
        if (generation !== 0) return
        state.entries[topicId] = {
          chatData: false,
          segments: true,
          residentTopic: false,
          applicabilityGeneration: 0
        }
        return
      }
      if ((entry.applicabilityGeneration ?? 0) !== generation) return
      if (entry.residentTopic) return
      entry.segments = true
    })
    builder.addCase(retentionEvict, (state, action) => {
      applyRetentionEvictionToEntry(state, action.payload)
    })
    builder.addCase(retentionEvictMany, (state, action) => {
      const topicIds: unknown = action.payload
      if (!Array.isArray(topicIds)) return
      for (const topicId of topicIds) {
        if (typeof topicId !== 'string' || topicId.length === 0) continue
        applyRetentionEvictionToEntry(state, topicId)
      }
    })
  }
})

export const {
  bumpGeneration,
  invalidateForDeletion,
  clearEntry,
  resetAll: resetAllResidentRegistry,
  markSegmentsLoaded
} = residentRegistrySlice.actions

export default residentRegistrySlice.reducer

// Selectors
export const selectResidentEntry = (
  state: { residentRegistry: ResidentRegistryState },
  topicId: string
): ResidentEntry | undefined => state.residentRegistry.entries[topicId]

export const selectIsResident = (state: { residentRegistry: ResidentRegistryState }, topicId: string): boolean =>
  !!state.residentRegistry.entries[topicId]?.residentTopic

export const selectGeneration = (state: { residentRegistry: ResidentRegistryState }, topicId: string): number =>
  state.residentRegistry.entries[topicId]?.applicabilityGeneration ?? 0

/**
 * Route-scoped read of the topic's retained read-window boundary.
 *
 * The record is usable only for the same route (branch key; null = main) and,
 * when the record carries one, the same existing route-generation token. A
 * record written by another route's read — the direct case after a route
 * switch (e.g. moving messages into a new branch) — is not authority for the
 * displayed projection and must fall back to the caller's own default instead
 * of claiming a paging end. Endpoint correspondence is applied by the viewport
 * edge-scoping gate (a flag never speaks for an edge the read did not declare).
 */
export const selectRouteWindowBoundary = (
  state: {
    residentRegistry: ResidentRegistryState
    topicBranch?: { routeGenerationByTopic?: Record<string, number> }
  },
  topicId: string,
  route: string | null,
  routeGeneration?: number
): ResidentWindowCompleteness | undefined => {
  const record = state.residentRegistry.entries[topicId]?.windowCompleteness
  if (!record) return undefined
  if ((record.route ?? null) !== (route ?? null)) return undefined
  if (record.routeGeneration !== undefined) {
    // Caller-supplied current token wins; a store read is the fallback so the
    // selector also works from a plain state argument.
    const current =
      typeof routeGeneration === 'number' && Number.isFinite(routeGeneration)
        ? routeGeneration
        : (() => {
            const raw = state.topicBranch?.routeGenerationByTopic?.[topicId]
            return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
          })()
    if (current !== record.routeGeneration) return undefined
  }
  return record
}

// Helpers for non-Redux contexts (tests) — direct map access is via Redux state
export const isResidentTopic = (entry: ResidentEntry | undefined): boolean => !!entry?.residentTopic

/**
 * Production guarded publication check for the single joint resident-complete action.
 * Returns true if the joint publication should be discarded (stale/missing entry
 * or generation mismatch). Extracted so the same guard can be exercised by the
 * root reducer and by integration tests without duplicating logic.
 */
export const shouldDiscardJointPublish = (state: unknown, payload: unknown): boolean => {
  const p = payload as Partial<JointPublishPayload> | undefined
  const topicId = p?.topicId
  const generation = p?.generation
  const entry = (state as any)?.residentRegistry?.entries?.[topicId as string]
  const currentGen: number | undefined = entry?.applicabilityGeneration
  if (
    typeof topicId !== 'string' ||
    typeof generation !== 'number' ||
    entry === undefined ||
    currentGen !== generation
  ) {
    return true
  }
  return false
}
