import { loggerService } from '@logger'
import { createSelector } from '@reduxjs/toolkit'
import { dbService } from '@renderer/services/db'
import { type RootState, useAppDispatch, useAppSelector, useAppStore } from '@renderer/store'
import { requireIdsMutableForRoute, selectRouteCapability } from '@renderer/store/routeAnswerGroup'
import { selectActiveBranchId } from '@renderer/store/topicBranch'
import { selectTopicSegmentsForIds } from '@renderer/store/topicSegment'
import type { TopicSegment } from '@renderer/types/topicSegment'
import { uuid } from '@renderer/utils'
import { convergeTopicSegmentCatalog, mapSegmentWireToTopicSegment } from '@renderer/utils/topicSegmentCatalog'
import { getSegmentColor } from '@renderer/utils/topicSegmentColor'
import { useCallback, useMemo } from 'react'
import { shallowEqual } from 'react-redux'

/**
 * Compatibility helper: index of first messageId present in a loaded index map.
 * NOT an authority catalog primitive — catalog ordering/boundaries/navigation
 * must use authority sortOrder/firstMessageId/lastMessageId/messageCount.
 * Retained only for explicit loaded-local continuity callers; unused by catalog.
 */
export function getSegmentFirstMessageIndex(messageIds: string[], indexMap: Map<string, number>): number {
  for (const id of messageIds) {
    const index = indexMap.get(id)
    if (index !== undefined) return index
  }
  return Infinity
}

const logger = loggerService.withContext('useTopicSegments')

/** Stable empty id list: avoids a fresh `[]` per selector call while unloaded. */
const EMPTY_MESSAGE_IDS: string[] = []

/**
 * Shared per-topic membership index: `messageId -> owning segment id`.
 *
 * It projects the SAME two slices `selectTopicSegmentsForIds` reads (the
 * entity map plus the addressed topic's authority-ordered id list) and
 * resolves overlap exactly like `isMessageInSegment`: the first segment in
 * authority catalog order that contains the id owns it.
 *
 * Sharing is the point. One derivation is memoized on the two input
 * references, so every per-message consumer of the topic pays one `Map.get`
 * instead of its own index build plus its own catalog sort — and a store
 * change that leaves the catalog untouched rebuilds nothing: an ordinary tail
 * append only rewrites `messages.messageIdsByTopic` (which this selector never
 * reads) and the id list plus entity map keep their references. Reselect keeps
 * the last inputs only, so alternating topics across one store change cost a
 * rebuild, never correctness.
 */
export const selectSegmentMembershipIndex = createSelector(
  [
    (state: RootState) => state.topicSegments.segments.entities,
    (state: RootState, topicId: string) => state.topicSegments.segmentsByTopic[topicId]
  ],
  (entities, ids): ReadonlyMap<string, string> => {
    const index = new Map<string, string>()
    if (!ids || ids.length === 0) return index
    for (const id of ids) {
      const segment = entities?.[id]
      if (!segment) continue
      for (const messageId of segment.messageIds) {
        // First segment in authority catalog order wins; a later overlapping
        // group never re-owns a message an earlier one already holds.
        if (!index.has(messageId)) index.set(messageId, segment.id)
      }
    }
    return index
  }
)

/**
 * Owning segment id of ONE message (`null` when it belongs to no group).
 * The narrow, per-message read for headers: no loaded-window index, no per-call
 * sort, no subscription of its own (callers subscribe to the result).
 */
export function selectMessageSegmentId(state: RootState, topicId: string, messageId: string): string | null {
  return selectSegmentMembershipIndex(state, topicId).get(messageId) ?? null
}

export function useTopicSegments(topicId: string) {
  const dispatch = useAppDispatch()
  const appStore = useAppStore()

  // Local structural sharing: per-hook-instance memoized projection over the
  // entity map plus the addressed topic's id list. Same inputs return the same
  // array (no dev-memoization warning, no global cache — the one-entry cache
  // lives and dies with this hook call). Element-level comparison keeps the
  // prior reference when an unrelated entity changes (B changes, A stable),
  // while an addressed entity change yields a new array (A changes).
  const selectSegmentsForTopic = useMemo(
    () =>
      createSelector(
        [
          (state: RootState) => state.topicSegments.segments.entities,
          (state: RootState) => state.topicSegments.segmentsByTopic[topicId]
        ],
        (entities, ids) => selectTopicSegmentsForIds(entities, ids)
      ),
    [topicId]
  )
  const segmentsForTopic = useAppSelector(selectSegmentsForTopic, shallowEqual)

  const messageIdsForTopic = useAppSelector((state) => state.messages.messageIdsByTopic[topicId] ?? EMPTY_MESSAGE_IDS)
  const activeBranchId = useAppSelector((state) => selectActiveBranchId(state, topicId))
  // BRANCH-12 capability snapshot from the same store the UI reads —
  // every member must be owned through the active route (zero IPC calls otherwise).
  const routeCapability = useAppSelector((state) => selectRouteCapability(state, topicId))

  const messageIndexById = useMemo(() => {
    const map = new Map<string, number>()
    messageIdsForTopic.forEach((id, index) => map.set(id, index))
    return map
  }, [messageIdsForTopic])

  const orderedSegmentsForTopic = useMemo(() => {
    // Authority catalog order: Main sortOrder asc, then stable id.
    // Never derived from loaded messageIdsByTopic/windowed indexes.
    return [...segmentsForTopic].sort((a, b) => {
      const ao = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder) ? a.sortOrder : Infinity
      const bo = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder) ? b.sortOrder : Infinity
      if (ao !== bo) return ao - bo
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
  }, [segmentsForTopic])

  const getSegmentsForTopic = useCallback(
    (tid: string) => {
      const state = appStore.getState()
      return selectTopicSegmentsForIds(state.topicSegments.segments.entities, state.topicSegments.segmentsByTopic[tid])
    },
    [appStore]
  )

  const createSegment = useCallback(
    async (tid: string, name: string, messageIds: string[]): Promise<TopicSegment> => {
      // BRANCH-12: every member must be owned through the active route.
      // Fail closed with
      // zero IPC calls; Main validates the addressed route atomically.
      // Cross-topic intents stay Main-decided (this hook only holds the
      // capability of its own topic).
      if (tid === topicId) {
        requireIdsMutableForRoute(routeCapability, tid, messageIds)
      }
      // DB-first with read-after catalog convergence through the ONE explicit
      // segment-catalog publication path (preserves the resident message
      // window, installs the full authority catalog, no transient blank).
      // Genuine list failure throws typed after fenced invalidation; stale
      // reads discard silently — never a fabricated single-wire success.
      const id = uuid()
      const color = getSegmentColor(id)
      const wire = await dbService.upsertSegment({
        segmentId: id,
        topicId: tid,
        name,
        messageIds,
        color,
        branchId: tid === topicId ? activeBranchId : null
      })
      const segment = mapSegmentWireToTopicSegment(wire)
      await convergeTopicSegmentCatalog(dispatch, tid, appStore.getState)
      logger.info(`Created segment "${name}" with ${segment.messageCount} messages`)
      return segment
    },
    [dispatch, topicId, activeBranchId, routeCapability, appStore]
  )

  const updateSegmentName = useCallback(
    async (segmentId: string, name: string) => {
      // DB-first metadata mutation converged through the ONE shared authority
      // catalog publication (preserves the resident window, installs the full
      // catalog). Never a raw `updateSegment` with messageIds — that would
      // invalidate residency and blank until reload.
      const before = appStore.getState() as any
      const existing = before?.topicSegments?.segments?.entities?.[segmentId]
      const tid: string = typeof existing?.topicId === 'string' ? existing.topicId : topicId
      // Group metadata is addressed by the route the caller writes through:
      // the rename reaches the group through the active route of this topic
      // (main route when null), exactly like every other segment write. Main
      // still decides ownership atomically — a non-owner route fails closed.
      await dbService.updateSegmentMetadata({ segmentId, name, branchId: activeBranchId })
      await convergeTopicSegmentCatalog(dispatch, tid, appStore.getState)
    },
    [dispatch, appStore, topicId, activeBranchId]
  )

  const updateSegmentMessageIds = useCallback(
    async (segmentId: string, newMessageIds: string[]) => {
      // BRANCH-12: membership replacement mutates message relations —
      // fail closed with zero IPC calls unless every member is owned.
      // The segment's topic is the hook topic; Main validates atomically.
      requireIdsMutableForRoute(routeCapability, topicId, newMessageIds)
      // DB-first with catalog convergence through the preserving publication
      // path (empty membership deletes in Main; the converged list reflects
      // it). No raw update/remove — those would invalidate the resident
      // window and blank until reload.
      await dbService.replaceSegmentMembership({
        segmentId,
        messageIds: newMessageIds,
        branchId: activeBranchId
      })
      await convergeTopicSegmentCatalog(dispatch, topicId, appStore.getState)
    },
    [dispatch, activeBranchId, routeCapability, topicId, appStore]
  )
  const deleteSegment = useCallback(
    async (segmentId: string) => {
      // DB-first dissolve with catalog convergence through the preserving
      // publication path. No raw remove — it would invalidate residency.
      const before = appStore.getState() as any
      const existing = before?.topicSegments?.segments?.entities?.[segmentId]
      const tid: string = typeof existing?.topicId === 'string' ? existing.topicId : topicId
      await dbService.deleteSegment({ segmentId, branchId: activeBranchId })
      await convergeTopicSegmentCatalog(dispatch, tid, appStore.getState)
      logger.info(`Deleted segment ${segmentId}`)
    },
    [dispatch, appStore, topicId, activeBranchId]
  )
  const getSegmentForMessage = useCallback(
    (messageId: string): TopicSegment | undefined => {
      return segmentsForTopic.find((seg) => seg.messageIds.includes(messageId))
    },
    [segmentsForTopic]
  )

  const getSegmentMessageRange = useCallback(
    (segmentId: string): { firstMessageId: string; lastMessageId: string } | undefined => {
      // Authority boundaries: never array endpoints/loaded indexes.
      const segment = appStore.getState().topicSegments.segments.entities[segmentId]
      if (!segment || segment.firstMessageId === null || segment.lastMessageId === null) return undefined
      return {
        firstMessageId: segment.firstMessageId,
        lastMessageId: segment.lastMessageId
      }
    },
    [appStore]
  )

  const isMessageFirstInSegment = useCallback(
    (messageId: string): TopicSegment | undefined => {
      // Authority first boundary; membership includes stays on full messageIds.
      return segmentsForTopic.find((seg) => seg.firstMessageId === messageId)
    },
    [segmentsForTopic]
  )

  const isMessageLastInSegment = useCallback(
    (messageId: string): TopicSegment | undefined => {
      // Authority last boundary; membership includes stays on full messageIds.
      return segmentsForTopic.find((seg) => seg.lastMessageId === messageId)
    },
    [segmentsForTopic]
  )

  const isMessageInSegment = useCallback(
    (messageId: string): TopicSegment | undefined => {
      return segmentsForTopic.find((seg) => seg.messageIds.includes(messageId))
    },
    [segmentsForTopic]
  )

  return useMemo(
    () => ({
      segmentsForTopic,
      orderedSegmentsForTopic,
      messageIndexById,
      getSegmentsForTopic,
      createSegment,
      updateSegmentName,
      updateSegmentMessageIds,
      deleteSegment,
      getSegmentForMessage,
      getSegmentMessageRange,
      isMessageFirstInSegment,
      isMessageLastInSegment,
      isMessageInSegment
    }),
    [
      segmentsForTopic,
      orderedSegmentsForTopic,
      messageIndexById,
      getSegmentsForTopic,
      createSegment,
      updateSegmentName,
      updateSegmentMessageIds,
      deleteSegment,
      getSegmentForMessage,
      getSegmentMessageRange,
      isMessageFirstInSegment,
      isMessageLastInSegment,
      isMessageInSegment
    ]
  )
}
