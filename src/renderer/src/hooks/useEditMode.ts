import { loggerService } from '@logger'
import {
  copyMessages,
  cutMessages,
  deleteSelectedMessages,
  deleteTreeSelectedMessages,
  pasteMessages
} from '@renderer/services/ClipboardService'
import { executeRedo, executeUndo } from '@renderer/services/UndoService'

const logger = loggerService.withContext('useEditMode')
import store, { useAppDispatch, useAppSelector, useAppStore } from '@renderer/store'
import {
  clearSelection,
  finishProcessing,
  publishSelection,
  startProcessing,
  toggleEditMode as toggleEditModeAction
} from '@renderer/store/editMode'
import { requireEditSelectionMutable, selectIsEditSelectionMutable } from '@renderer/store/editSelection'
import { selectLoadedMessagesForTopic } from '@renderer/store/newMessage'
import { selectActiveBranchId } from '@renderer/store/topicBranch'
import type { EditSelectionBoundaryPageRequest, EditSelectionWindowRead } from '@renderer/types/editMode'
import type { PreparedEditSelection } from '@renderer/types/editMode'
import type { Message } from '@renderer/types/newMessage'
import {
  capturePreparedEditSelectionFreshness,
  createPendingPreparedEditSelection,
  isPreparedEditSelectionFresh,
  isSamePreparedEditSelectionFreshness,
  prepareEditSelection
} from '@renderer/utils/editSelectionPreparation'
import { loadWholeTopicSnapshot, type WholeTopicSnapshot } from '@renderer/utils/topicSnapshot'
import i18n from 'i18next'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { getGroupIndex, getMessageGroups, type MessageGroup, useMessageGroups } from './useMessageGroup'

function sameGroupIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function pendingPreparedSelection(
  state: Parameters<typeof createPendingPreparedEditSelection>[0],
  input: Parameters<typeof createPendingPreparedEditSelection>[1]
): ReturnType<typeof createPendingPreparedEditSelection> {
  try {
    return createPendingPreparedEditSelection(state, input)
  } catch {
    return {
      status: 'pending',
      topicId: input.topicId,
      branchId: input.branchId ?? null,
      selectedGroupIds: [...(input.selectedGroupIds ?? [])],
      provenance: null,
      freshness: {
        routeGeneration: 0,
        residentLoadedIds: null,
        residentEntityRefs: {},
        residentBlockRefs: {},
        residentMutableIds: null,
        residentMutableRoute: null,
        residentMutableRouteKnown: false
      }
    }
  }
}

export function useCreateEditMode(
  topicId: string,
  scrollToGroup?: (askId: string) => void,
  visibleGroupIds?: Set<string>,
  requestBoundaryPage?: EditSelectionBoundaryPageRequest,
  readAroundWindow?: EditSelectionWindowRead
) {
  const dispatch = useAppDispatch()

  // State — precise selectors
  const isEnabled = useAppSelector((state) => state.editMode.enabled)
  const isProcessing = useAppSelector((state) => state.editMode.isProcessing)
  const selectedGroupIds = useAppSelector((state) => state.editMode.selectedGroupIds)
  const anchorGroupId = useAppSelector((state) => state.editMode.anchorGroupId)
  const focusedGroupId = useAppSelector((state) => state.editMode.focusedGroupId)
  const clipboard = useAppSelector((state) => state.clipboard)
  const undoStack = useAppSelector((state) => state.undoStack)
  // Explicit clipboard content kinds (stable scalars for the memo deps).
  const treeClipboard = clipboard.tree ?? null
  const hasTreeClipboard = treeClipboard !== null
  const hasClipboardContent = clipboard.items.length > 0 || hasTreeClipboard
  // Bounded loaded projection: resident topic only. The `?? []` fallback is
  // memoized so the edit-group memo keeps a stable identity while non-resident
  // (`undefined` stays at the API boundary).
  const loadedMessages = useAppSelector((state) => selectLoadedMessagesForTopic(state, topicId))
  const activeBranchId = useAppSelector((state) => selectActiveBranchId(state, topicId))
  const messages = useMemo(() => (loadedMessages ?? []) as Message[], [loadedMessages])

  // 消息组
  const allGroups = useMessageGroups(messages)
  // 使用已渲染的组（分页可见），若未传则使用全部。这个更窄的集合只限定
  // 点击/键盘导航的落点范围，不代表选择集本身。
  const groups = useMemo(() => {
    if (!visibleGroupIds) return allGroups
    return allGroups.filter((g) => visibleGroupIds.has(g.askId))
  }, [allGroups, visibleGroupIds])

  const appStore = useAppStore()
  // Caller-local prepared selection: the single shared result every gesture
  // (click/block/Shift/Ctrl-Meta/Ctrl+Shift/keyboard/select-all retention)
  // converges on. Preparation never publishes into Redux — the resident
  // projection stays bounded whether or not the selection is still resident,
  // and mutability is Main's window capability carried by the proof, never
  // renderer owner inference. Status stays explicit: pending while a read is
  // in flight, unavailable when it cannot resolve, read-only when Main proves
  // members non-mutable through this route, ready when fully writable.
  const [preparedSelection, setPreparedSelection] = useState<PreparedEditSelection>(() =>
    pendingPreparedSelection(appStore.getState(), {
      topicId,
      branchId: activeBranchId ?? null,
      selectedGroupIds: []
    })
  )
  const [sourceGeneration, setSourceGeneration] = useState(0)
  const prepareTokenRef = useRef(0)
  const readAroundRef = useRef(readAroundWindow)
  readAroundRef.current = readAroundWindow
  // Single-flight preparation coalescing (see the preparation lifecycle
  // effect): at most one bounded preparation per final member list is in
  // flight; freshness-only bumps flag one follow-up on it.
  const prepFlightRef = useRef<{ key: string; followUp: boolean } | null>(null)
  const sourceGenerationRef = useRef(0)
  // One caller-local whole-route snapshot per route, shared by range
  // resolution and the preparation that follows it (no duplicate read).
  // Evicted whenever the route-relevant resident source changes (deletion,
  // streaming, paging, capability refresh) so a later gesture re-reads once
  // instead of reusing a stale order proof; a rejected read is evicted too.
  const snapshotCacheRef = useRef<{ key: string; promise: Promise<WholeTopicSnapshot> } | null>(null)
  // Gesture-local snapshot reads stay separate from preparation reads above:
  // a background preparation must never satisfy (and thereby swallow) a new
  // range gesture. Concurrent gestures on one route share the single
  // in-flight gesture read; it is evicted as soon as it settles, so the
  // next gesture always issues its own read.
  const gestureSnapshotRef = useRef<{ key: string; promise: Promise<WholeTopicSnapshot> } | null>(null)
  // Last whole-route range resolution (caller-local): the exact selection it
  // produced plus its groups. Display projection only - preparation/mutability
  // never read this; it keeps a just-published cross-window range visible while
  // its proof is still pending or unavailable.
  const rangeGroupsRef = useRef<{
    topicId: string
    branchId: string | null
    selectedGroupIds: string[]
    groups: MessageGroup[]
  } | null>(null)
  const loadSnapshotCached = useCallback((snapshotTopicId: string, branchId: string | null) => {
    const key = `${snapshotTopicId}::${branchId ?? 'main'}`
    const cached = snapshotCacheRef.current
    if (cached && cached.key === key) return cached.promise
    const promise: Promise<WholeTopicSnapshot> = Promise.resolve(
      loadWholeTopicSnapshot(snapshotTopicId, branchId)
    ).then((snapshot) => {
      if (!snapshot || !Array.isArray(snapshot.messages)) throw new Error('Whole-topic snapshot unavailable')
      return snapshot
    })
    promise.catch(() => {
      if (snapshotCacheRef.current?.promise === promise) snapshotCacheRef.current = null
    })
    snapshotCacheRef.current = { key, promise }
    return promise
  }, [])
  // Range gestures read through their own gesture-local flight, never the
  // preparation cache: a settled (or still pending) preparation read must
  // not swallow a new gesture, and a preparation rejection predating the
  // gesture must not fail it. Concurrent gestures on one route share the
  // single in-flight gesture read (issued synchronously on the first
  // gesture); the entry is evicted on settle so the range token alone
  // decides which intent commits and the next gesture re-reads.
  const loadSnapshotForRange = useCallback((snapshotTopicId: string, branchId: string | null) => {
    const key = `${snapshotTopicId}::${branchId ?? 'main'}`
    const cached = gestureSnapshotRef.current
    if (cached && cached.key === key) return cached.promise
    const promise: Promise<WholeTopicSnapshot> = Promise.resolve(
      loadWholeTopicSnapshot(snapshotTopicId, branchId)
    ).then((snapshot) => {
      if (!snapshot || !Array.isArray(snapshot.messages)) throw new Error('Whole-topic snapshot unavailable')
      return snapshot
    })
    gestureSnapshotRef.current = { key, promise }
    const evict = () => {
      if (gestureSnapshotRef.current?.promise === promise) gestureSnapshotRef.current = null
    }
    void promise.then(evict, evict)
    return promise
  }, [])
  // Route-relevant source watcher: compares the core freshness snapshot
  // (loaded ids/array identity, loaded entity references, capability
  // array/route, route generation) — never whole-store identity — so only
  // resident delete/stream/page/capability changes force re-preparation.
  // Own editMode-only changes (selection publish, startProcessing) do not
  // move this snapshot and therefore never invalidate a proof.
  useEffect(() => {
    let last: ReturnType<typeof capturePreparedEditSelectionFreshness> | null = null
    try {
      last = capturePreparedEditSelectionFreshness(appStore.getState(), topicId)
    } catch {
      last = null
    }
    return appStore.subscribe(() => {
      let next: ReturnType<typeof capturePreparedEditSelectionFreshness>
      try {
        next = capturePreparedEditSelectionFreshness(appStore.getState(), topicId)
      } catch {
        return
      }
      if (last === null || !isSamePreparedEditSelectionFreshness(last, next)) {
        snapshotCacheRef.current = null
        gestureSnapshotRef.current = null
        setSourceGeneration((generation) => generation + 1)
      }
      last = next
    })
  }, [appStore, topicId])
  // Preparation lifecycle: one bounded preparation per final member list.
  // A stale async result (route/selection/source moved, unmounted) is
  // discarded; source bumps during flight coalesce into exactly one
  // follow-up re-preparation (below), never a parallel read.
  useEffect(() => {
    if (!isEnabled || selectedGroupIds.length === 0) {
      setPreparedSelection((previous) =>
        previous.status === 'pending' && previous.topicId === topicId && previous.selectedGroupIds.length === 0
          ? previous
          : pendingPreparedSelection(appStore.getState(), {
              topicId,
              branchId: activeBranchId ?? null,
              selectedGroupIds: []
            })
      )
      return
    }
    const requestedTopicId = topicId
    const requestedBranchId = activeBranchId ?? null
    const requestedSelection = [...selectedGroupIds]
    sourceGenerationRef.current = sourceGeneration
    const flightKey = `${requestedTopicId}::${requestedBranchId ?? 'main'}::${requestedSelection.join('\u0001')}`
    setPreparedSelection((previous) =>
      previous.topicId === requestedTopicId &&
      (previous.branchId ?? null) === requestedBranchId &&
      sameGroupIds(previous.selectedGroupIds, requestedSelection) &&
      previous.status === 'pending'
        ? previous
        : pendingPreparedSelection(appStore.getState(), {
            topicId: requestedTopicId,
            branchId: requestedBranchId,
            selectedGroupIds: requestedSelection
          })
    )
    // Coalesce re-preparation: while a bounded preparation for this exact
    // selection is in flight, freshness-only bumps (streaming chunks)
    // flag a single follow-up instead of enqueueing superseded reads; the
    // in-flight loop re-prepares once with the newest freshness. Requests
    // are merged here, before they ever reach the Main window queue.
    const activeFlight = prepFlightRef.current
    if (activeFlight && activeFlight.key === flightKey) {
      activeFlight.followUp = true
      return
    }
    const flight = { key: flightKey, followUp: false }
    prepFlightRef.current = flight
    void (async () => {
      try {
        for (;;) {
          flight.followUp = false
          const token = ++prepareTokenRef.current
          const generationAtStart = sourceGenerationRef.current
          const prepared = await prepareEditSelection(
            { topicId: requestedTopicId, branchId: requestedBranchId, selectedGroupIds: requestedSelection },
            {
              getState: appStore.getState,
              // Only a genuinely wired reader counts: an unconditional wrapper
              // would force the bounded Main path (and its snapshot fallback)
              // even where no reader exists, defeating the utility's
              // no-reader resident path. Production always wires a reader.
              readAroundWindow: readAroundRef.current
                ? async (request) => {
                    const read = readAroundRef.current
                    if (!read) throw new Error('Edit selection around-window read unavailable')
                    return read(request)
                  }
                : undefined,
              loadWholeTopicSnapshot: (snapshotTopicId, branchId) => loadSnapshotCached(snapshotTopicId, branchId)
            }
          )
          if (
            prepFlightRef.current === flight &&
            token === prepareTokenRef.current &&
            generationAtStart === sourceGenerationRef.current
          ) {
            const liveState = appStore.getState()
            if (
              liveState.editMode.enabled &&
              liveRef.current.topicId === requestedTopicId &&
              liveRef.current.branchId === requestedBranchId &&
              sameGroupIds(liveState.editMode.selectedGroupIds ?? [], requestedSelection) &&
              !(prepared.status === 'unavailable' && prepared.reason === 'stale')
            ) {
              setPreparedSelection(prepared)
            }
          }
          if (!flight.followUp || prepFlightRef.current !== flight) break
        }
      } finally {
        if (prepFlightRef.current === flight) prepFlightRef.current = null
      }
    })()
  }, [appStore, activeBranchId, isEnabled, loadSnapshotCached, selectedGroupIds, sourceGeneration, topicId])
  // Unmount-only invalidation for the preparation flight: clearing the
  // flight identity discards any in-flight result (the loop's apply guard
  // requires identity). Effect re-runs for coalesced freshness bumps
  // intentionally return no cleanup (see above).
  useEffect(() => {
    return () => {
      prepFlightRef.current = null
    }
  }, [])
  // 发起时状态快照 + 单飞令牌：迟到结果只允许落到发起请求时的那一份意图上。
  const rangeRequestTokenRef = useRef(0)
  const selectionIntentTokenRef = useRef(0)
  const liveRef = useRef({ topicId, branchId: activeBranchId })
  liveRef.current = { topicId, branchId: activeBranchId }

  // W3: 切换 topic 时清空选择
  useEffect(() => {
    dispatch(clearSelection())
    snapshotCacheRef.current = null
    gestureSnapshotRef.current = null
  }, [topicId, dispatch])

  // BRANCH-12: route 切换清空选择 — 避免残留计数误导写门禁；prepared 校验
  // 的 route 不匹配本身也会使写 fail-closed（双保险）。
  useEffect(() => {
    dispatch(clearSelection())
    snapshotCacheRef.current = null
    gestureSnapshotRef.current = null
  }, [activeBranchId, dispatch])

  // Shared mutability gate: the prepared proof validated against fresh state
  // and the exact current member list. Pending/unavailable/read-only/stale
  // all fail closed; Copy stays ungated (authority read).
  const isSelectionMutable = useAppSelector((state) =>
    selectIsEditSelectionMutable(state, topicId, selectedGroupIds, preparedSelection)
  )

  // Selected groups for display: a fresh resolved preparation (ready or
  // read-only) is authoritative for membership/order — including groups a
  // navigation evicted from the resident window. While pending/unavailable
  // or stale this is a stable VISUAL fallback over the loaded projection
  // only; it never grants write capability (the gate above stays closed).
  // Freshness is re-checked against live state on every recompute; a
  // source-generation bump always replaces the prepared proof (or the
  // loaded groups), so those two identities — not the generation counter
  // itself — drive this memo.
  const selectedGroups = useMemo(() => {
    if (selectedGroupIds.length === 0) return []
    if (
      (preparedSelection.status === 'ready' || preparedSelection.status === 'read-only') &&
      preparedSelection.topicId === topicId &&
      (preparedSelection.branchId ?? null) === (activeBranchId ?? null) &&
      sameGroupIds(preparedSelection.selectedGroupIds, selectedGroupIds) &&
      isPreparedEditSelectionFresh(appStore.getState(), preparedSelection, selectedGroupIds)
    ) {
      return preparedSelection.groups
    }
    const range = rangeGroupsRef.current
    if (
      range &&
      range.topicId === topicId &&
      (range.branchId ?? null) === (activeBranchId ?? null) &&
      sameGroupIds(range.selectedGroupIds, selectedGroupIds)
    ) {
      return range.groups
    }
    const loadedByAskId = new Map(allGroups.map((group) => [group.askId, group]))
    const resolved: MessageGroup[] = []
    for (const askId of selectedGroupIds) {
      const group = loadedByAskId.get(askId)
      if (group) resolved.push(group)
    }
    return resolved
  }, [allGroups, appStore, activeBranchId, preparedSelection, selectedGroupIds, topicId])

  // Toggle 编辑模式
  const toggleEditMode = useCallback(
    (enabled: boolean) => {
      dispatch(toggleEditModeAction(enabled))
    },
    [dispatch]
  )

  /**
   * 标记一次新的选择意图：推进令牌，使在途的跨窗口范围请求在落地时失效。
   * 只在本 hook 的选择入口调用（点击/清空/键盘选区），不引入跨进程状态。
   */
  const noteSelectionIntent = useCallback(() => {
    selectionIntentTokenRef.current += 1
  }, [])

  /**
   * The common selection-intent publication: every gesture computes its FINAL
   * member list (exact order) and lands here. One atomic reducer pass
   * publishes members + stable anchor/focus ids (+ visible indexes as
   * derivations, null when an endpoint is outside the rendered window).
   * The preparation effect then re-prepares exactly this final list —
   * preparation is never a per-gesture special case.
   */
  const publishSelectionIntent = useCallback(
    (next: { selectedGroupIds: readonly string[]; anchorGroupId: string | null; focusedGroupId: string | null }) => {
      const visibleIndex = (groupId: string | null): number | null => {
        if (!groupId) return null
        const index = getGroupIndex(groups, groupId)
        return index >= 0 ? index : null
      }
      dispatch(
        publishSelection({
          selectedGroupIds: [...new Set(next.selectedGroupIds.filter((id) => typeof id === 'string' && id.length > 0))],
          anchorGroupId: next.anchorGroupId,
          focusedGroupId: next.focusedGroupId,
          anchorIndex: visibleIndex(next.anchorGroupId),
          focusedIndex: visibleIndex(next.focusedGroupId)
        })
      )
    },
    [dispatch, groups]
  )

  /**
   * Cross-window Shift range resolution. Anchor and targets are stable group
   * ids; when either endpoint is outside the rendered window the visible
   * slice cannot see the interval, so the caller-local complete-route
   * snapshot (shared with the preparation that follows — one read) resolves
   * the real closed interval by stable id, never by display index or string
   * order. The result publishes through the SAME common intent as every
   * other gesture; capability is then judged by preparation on the final
   * member list (including any retained Ctrl baseline), never by ingesting
   * the snapshot span into Redux. Late results fail closed: exit, topic/
   * route move, anchor/baseline/intent change, or deletion-source change
   * discards the whole intent and publishes nothing partial.
   */
  const requestRangeFromSnapshot = useCallback(
    (targetAskIds: readonly string[], anchorId: string, isCtrl: boolean) => {
      const token = rangeRequestTokenRef.current + 1
      rangeRequestTokenRef.current = token
      const requestedTopicId = liveRef.current.topicId
      const requestedBranchId = liveRef.current.branchId
      const requestedRouteKey = `${requestedTopicId}::${requestedBranchId ?? 'main'}`
      const baselineSelection = [...(appStore.getState().editMode.selectedGroupIds ?? [])]
      // A cross-window Shift click never moves the keyboard focus endpoint:
      // the stable focus id captured here is republished unchanged (its
      // numeric index is re-derived, null while offscreen).
      const baselineFocusedId = appStore.getState().editMode.focusedGroupId ?? null
      const intentToken = selectionIntentTokenRef.current
      const isStale = (): boolean => {
        if (token !== rangeRequestTokenRef.current) return true
        if (intentToken !== selectionIntentTokenRef.current) return true
        const editState = appStore.getState().editMode
        if (!editState.enabled) return true
        if (liveRef.current.topicId !== requestedTopicId || liveRef.current.branchId !== requestedBranchId) return true
        if (editState.anchorGroupId !== anchorId) return true
        if (!sameGroupIds(editState.selectedGroupIds ?? [], baselineSelection)) return true
        return false
      }
      void (async () => {
        let snapshot: WholeTopicSnapshot
        try {
          snapshot = await loadSnapshotForRange(requestedTopicId, requestedBranchId)
        } catch (error) {
          if (isStale()) return
          logger.warn('[handleGroupClick] Complete route snapshot unavailable; shift range not applied', error as Error)
          return
        }
        if (isStale()) return
        const completeGroups = getMessageGroups(snapshot.messages)
        const anchorIndex = getGroupIndex(completeGroups, anchorId)
        const targetIndices = targetAskIds
          .map((askId) => getGroupIndex(completeGroups, askId))
          .filter((index) => index >= 0)
        if (anchorIndex < 0 || targetIndices.length === 0) {
          logger.warn(
            `[handleGroupClick] Shift range endpoints missing from route ${requestedRouteKey}; selection unchanged`
          )
          return
        }
        const nearestTargetIndex = targetIndices.reduce((nearest, index) =>
          Math.abs(index - anchorIndex) < Math.abs(nearest - anchorIndex) ? index : nearest
        )
        const start = Math.min(anchorIndex, nearestTargetIndex)
        const end = Math.max(anchorIndex, nearestTargetIndex)
        const rangeAskIds = [
          ...new Set([...completeGroups.slice(start, end + 1).map((group) => group.askId), ...targetAskIds])
        ]
        const nextSelection = isCtrl ? [...new Set([...baselineSelection, ...rangeAskIds])] : rangeAskIds
        if (isStale()) return
        rangeGroupsRef.current = {
          topicId: requestedTopicId,
          branchId: requestedBranchId,
          selectedGroupIds: [...nextSelection],
          groups: completeGroups.slice(start, end + 1)
        }
        publishSelectionIntent({
          selectedGroupIds: nextSelection,
          anchorGroupId: anchorId,
          focusedGroupId: baselineFocusedId ?? anchorId
        })
      })()
    },
    [appStore, loadSnapshotForRange, publishSelectionIntent]
  )

  // Click selection: plain / Ctrl-Meta toggle / Shift range / Ctrl+Shift
  // union all compute a final member list and publish through the common
  // intent; preparation then judges that exact list. A retained baseline
  // (selected before a navigation evicted it) is part of the final list for
  // Ctrl and Ctrl+Shift alike, so it is re-prepared from Main reads.
  const handleGroupClick = useCallback(
    (askId: string, isCtrl: boolean, isShift: boolean) => {
      if (!isEnabled) return
      noteSelectionIntent()
      if (isShift) {
        if (!anchorGroupId) return
        const anchorGroupIndex = getGroupIndex(groups, anchorGroupId)
        const targetGroupIndex = getGroupIndex(groups, askId)
        if (anchorGroupIndex < 0 || targetGroupIndex < 0) {
          requestRangeFromSnapshot([askId], anchorGroupId, isCtrl)
          return
        }
        const start = Math.min(anchorGroupIndex, targetGroupIndex)
        const end = Math.max(anchorGroupIndex, targetGroupIndex)
        const rangeAskIds = groups.slice(start, end + 1).map((g) => g.askId)
        publishSelectionIntent({
          selectedGroupIds: isCtrl ? [...selectedGroupIds, ...rangeAskIds] : rangeAskIds,
          anchorGroupId,
          focusedGroupId: askId
        })
        return
      }
      if (getGroupIndex(groups, askId) === -1) return
      let nextSelection: string[]
      if (isCtrl) {
        nextSelection = selectedGroupIds.includes(askId)
          ? selectedGroupIds.filter((id) => id !== askId)
          : [...selectedGroupIds, askId]
      } else if (selectedGroupIds.includes(askId) && selectedGroupIds.length === 1) {
        nextSelection = []
      } else {
        nextSelection = [askId]
      }
      publishSelectionIntent({ selectedGroupIds: nextSelection, anchorGroupId: askId, focusedGroupId: askId })
    },
    [
      groups,
      selectedGroupIds,
      anchorGroupId,
      isEnabled,
      requestRangeFromSnapshot,
      noteSelectionIntent,
      publishSelectionIntent
    ]
  )

  /**
   * Batch selection gesture: the SAME edit-selection semantics as one turn
   * click, applied to a group of whole turns that compose ONE selection object
   * (a folded block).
   *
   * It is a member of this hook, not a caller-side composition, because the
   * selection state it must keep coherent — anchor, focus, last index and the
   * selection-intent generation — is owned here. Selecting a block with the bare
   * `setSelectedGroupIds` action and no anchor/focus/index update left Shift
   * extending from a stale anchor, so the exact same bookkeeping as
   * `handleGroupClick` runs here, in the same order (`setLastSelectedIndex` /
   * `setFocusedIndex` reset the paired id, so ids are dispatched after them).
   *
   * Turning the block into a selection must never depend on how much of the
   * route is currently rendered: the ids are stable whole-turn ids supplied by
   * the block's authority data, and an endpoint outside the rendered window is
   * resolved through the same complete-route snapshot the single-turn Shift path
   * uses.
   */
  const handleBlockSelect = useCallback(
    (askIds: readonly string[], modifiers: { isCtrl?: boolean; isShift?: boolean } = {}) => {
      if (!isEnabled) return
      const blockIds = [...new Set(askIds.filter((id) => id !== ''))]
      if (blockIds.length === 0) return
      const isCtrl = modifiers.isCtrl === true
      const isShift = modifiers.isShift === true
      // One gesture, one intent: an in-flight cross-window range request can no
      // longer land on top of this selection.
      noteSelectionIntent()

      if (isShift) {
        // Shift (with or without Ctrl) extends from the existing anchor. A plain
        // Shift REPLACES with the range, Ctrl+Shift UNIONS it — exactly the
        // single-turn rules. No anchor means no range: the gesture is ignored
        // rather than inventing an anchor.
        if (!anchorGroupId) return
        const anchorGroupIndex = getGroupIndex(groups, anchorGroupId)
        const blockIndices = blockIds.map((askId) => getGroupIndex(groups, askId)).filter((index) => index >= 0)
        if (anchorGroupIndex < 0 || blockIndices.length === 0) {
          requestRangeFromSnapshot(blockIds, anchorGroupId, isCtrl)
          return
        }
        // Range to the endpoint nearest the anchor, then carry the whole block:
        // reaching only the far end would silently drop the block's other turns.
        const nearestIndex = blockIndices.reduce((nearest, index) =>
          Math.abs(index - anchorGroupIndex) < Math.abs(nearest - anchorGroupIndex) ? index : nearest
        )
        const start = Math.min(anchorGroupIndex, nearestIndex)
        const end = Math.max(anchorGroupIndex, nearestIndex)
        const rangeAskIds = [...new Set([...groups.slice(start, end + 1).map((g) => g.askId), ...blockIds])]
        publishSelectionIntent({
          selectedGroupIds: isCtrl ? [...selectedGroupIds, ...rangeAskIds] : rangeAskIds,
          anchorGroupId,
          focusedGroupId: groups[nearestIndex]?.askId ?? blockIds[0]
        })
        return
      }
      let nextSelection: string[]
      if (isCtrl) {
        const allSelected = blockIds.every((id) => selectedGroupIds.includes(id))
        nextSelection = allSelected
          ? selectedGroupIds.filter((id) => !blockIds.includes(id))
          : [...selectedGroupIds, ...blockIds]
      } else {
        const isExactlyTheSelection =
          selectedGroupIds.length === blockIds.length && blockIds.every((id) => selectedGroupIds.includes(id))
        nextSelection = isExactlyTheSelection ? [] : blockIds
      }
      publishSelectionIntent({
        selectedGroupIds: nextSelection,
        anchorGroupId: blockIds[0],
        focusedGroupId: blockIds[0]
      })
    },
    [
      groups,
      selectedGroupIds,
      anchorGroupId,
      isEnabled,
      requestRangeFromSnapshot,
      noteSelectionIntent,
      publishSelectionIntent
    ]
  )

  /**
   * Select-all over the DISPLAYED window only (the context menu's Select All):
   * publishes every rendered group id through the same common intent as every
   * other gesture, with the first rendered group as the stable anchor/focus
   * endpoint. The old bare setSelectedGroupIds left a stale anchor/focus
   * (possibly outside the new selection) for the next Shift/keyboard step and
   * never advanced the selection-intent token, so a late cross-window range
   * could land on top of it. Empty window publishes an empty selection with
   * null endpoints rather than inventing an anchor.
   */
  const handleSelectVisibleGroups = useCallback(() => {
    if (!isEnabled) return
    noteSelectionIntent()
    rangeRequestTokenRef.current += 1
    const visibleIds = groups.map((group) => group.askId)
    const firstVisibleId = visibleIds[0] ?? null
    publishSelectionIntent({
      selectedGroupIds: visibleIds,
      anchorGroupId: firstVisibleId,
      focusedGroupId: firstVisibleId
    })
  }, [groups, isEnabled, noteSelectionIntent, publishSelectionIntent])

  // 复制
  const handleCopy = useCallback(() => {
    if (isProcessing) return
    if (!isEnabled || selectedGroupIds.length === 0) return
    dispatch(startProcessing())
    // Authority-complete clipboard read (caller-local whole-topic snapshot).
    // Fire-and-forget: copy is read-only apart from the clipboard publication
    // and reports expected snapshot failures as a zero count
    // (no success toast), matching the existing zero-selection semantics.
    // Unexpected rejections are logged via loggerService (never console).
    // The lock always releases in finally.
    void (async () => {
      try {
        const count = await copyMessages(dispatch, topicId, selectedGroupIds, activeBranchId)
        if (count > 0) {
          window.toast.success(i18n.t('chat.edit.copied', { count }))
        }
      } catch (error) {
        logger.error('[handleCopy] Unexpected copy failure', error as Error)
      } finally {
        dispatch(finishProcessing())
      }
    })()
  }, [dispatch, isEnabled, isProcessing, topicId, selectedGroupIds, activeBranchId])

  // 剪切
  const handleCut = useCallback(() => {
    if (isProcessing) return
    if (!isEnabled || selectedGroupIds.length === 0) return
    // BRANCH-12: 选集不可变时零 clipboard cut、零 Main mutation、零 Redux
    // 变化。Copy 保持允许；cut 的 clipboard 发布本身即写意图，故同样阻断。
    try {
      requireEditSelectionMutable(store.getState(), topicId, selectedGroupIds, preparedSelection)
    } catch (error) {
      logger.warn('[handleCut] Selection is immutable through this route; cut refused', error as Error)
      return
    }
    dispatch(startProcessing())
    // Same authority-complete publication as copy (mode `cut`); the source
    // deletion itself happens at paste time. Failure semantics as handleCopy.
    void (async () => {
      try {
        const count = await cutMessages(
          dispatch,
          store.getState,
          topicId,
          selectedGroupIds,
          activeBranchId,
          undefined,
          preparedSelection
        )
        if (count > 0) {
          window.toast.success(i18n.t('chat.edit.cut', { count }))
        }
      } catch (error) {
        logger.error('[handleCut] Unexpected cut failure', error as Error)
      } finally {
        dispatch(finishProcessing())
      }
    })()
  }, [dispatch, isEnabled, isProcessing, topicId, selectedGroupIds, activeBranchId, preparedSelection])

  // 复制（连带子分支）— opt-in tree closure. Same selection and same authority
  // read discipline as the ordinary copy; only the capture kind differs, which
  // paste honors explicitly.
  const handleCopyWithChildren = useCallback(() => {
    if (isProcessing) return
    if (!isEnabled || selectedGroupIds.length === 0) return
    dispatch(startProcessing())
    void (async () => {
      try {
        const count = await copyMessages(dispatch, topicId, selectedGroupIds, activeBranchId, {
          includeChildBranches: true
        })
        if (count > 0) {
          window.toast.success(i18n.t('chat.edit.copied', { count }))
        }
      } catch (error) {
        logger.error('[handleCopyWithChildren] Unexpected tree copy failure', error as Error)
      } finally {
        dispatch(finishProcessing())
      }
    })()
  }, [dispatch, isEnabled, isProcessing, topicId, selectedGroupIds, activeBranchId])

  // 剪切（连带子分支）— same cut permissions as the ordinary cut; the whole
  // closure is Main-evaluated, and a selection Main reports as inherited
  // (copy-only) stays uncuttable.
  const handleCutWithChildren = useCallback(() => {
    if (isProcessing) return
    if (!isEnabled || selectedGroupIds.length === 0) return
    try {
      requireEditSelectionMutable(store.getState(), topicId, selectedGroupIds, preparedSelection)
    } catch (error) {
      logger.warn('[handleCutWithChildren] Selection is immutable through this route; cut refused', error as Error)
      return
    }
    dispatch(startProcessing())
    void (async () => {
      try {
        const count = await cutMessages(
          dispatch,
          store.getState,
          topicId,
          selectedGroupIds,
          activeBranchId,
          {
            includeChildBranches: true
          },
          preparedSelection
        )
        if (count > 0) {
          window.toast.success(i18n.t('chat.edit.cut', { count }))
        } else {
          // Nothing was captured: the closure is copy-only, or the authority
          // read failed. Report it instead of a silent no-op.
          window.toast.error(i18n.t('chat.edit.treeCutUnavailable'))
        }
      } catch (error) {
        logger.error('[handleCutWithChildren] Unexpected tree cut failure', error as Error)
        window.toast.error(i18n.t('chat.edit.treeCutUnavailable'))
      } finally {
        dispatch(finishProcessing())
      }
    })()
  }, [dispatch, isEnabled, isProcessing, topicId, selectedGroupIds, activeBranchId, preparedSelection])

  // 粘贴
  const handlePaste = useCallback(async () => {
    if (isProcessing) return
    if (!isEnabled) return
    dispatch(startProcessing())
    try {
      // A tree capture carries no ordinary items but is a complete clipboard
      // payload; the emptiness gate must honor the explicit content kind.
      if (!hasClipboardContent) {
        window.toast.info(i18n.t('chat.edit.clipboardEmpty'))
        return
      }
      // Find the visually last selected group (highest position in topic)
      let lastSelectedAskId = ''
      if (selectedGroupIds.length > 0) {
        let maxIndex = -1
        for (const askId of selectedGroupIds) {
          const groupIndex = groups.findIndex((g) => g.askId === askId)
          if (groupIndex > maxIndex) {
            maxIndex = groupIndex
            lastSelectedAskId = askId
          }
        }
        if (!lastSelectedAskId) {
          lastSelectedAskId = selectedGroupIds[selectedGroupIds.length - 1]
        }
      }
      const count = await pasteMessages(dispatch, store.getState, topicId, lastSelectedAskId)
      if (count > 0) {
        window.toast.success(i18n.t('chat.edit.pasted', { count }))
      }
      dispatch(clearSelection())
    } finally {
      dispatch(finishProcessing())
    }
  }, [dispatch, isEnabled, isProcessing, topicId, hasClipboardContent, selectedGroupIds, groups])

  // 删除
  const handleDelete = useCallback(async () => {
    if (isProcessing) return
    if (!isEnabled || selectedGroupIds.length === 0) return
    // BRANCH-12: 选集不可变时零 Main mutation、零 Redux 变化。
    // 含一个 non-owned 即整体阻断（require 内逐成员验证，不跳过）。
    try {
      requireEditSelectionMutable(store.getState(), topicId, selectedGroupIds, preparedSelection)
    } catch (error) {
      logger.warn('[handleDelete] Selection is immutable through this route; delete refused', error as Error)
      return
    }
    dispatch(startProcessing())
    try {
      const count = await deleteSelectedMessages(dispatch, store.getState, topicId, selectedGroupIds, preparedSelection)
      if (count > 0) {
        window.toast.success(i18n.t('chat.edit.deleted', { count }))
      }
      dispatch(clearSelection())
    } finally {
      dispatch(finishProcessing())
    }
  }, [dispatch, isEnabled, isProcessing, topicId, selectedGroupIds, preparedSelection])

  // 删除（连带子分支）— same delete permissions as the ordinary delete; the
  // whole closure is Main-evaluated in ONE delete transaction (no clipboard
  // write, no paste), and a Main refusal surfaces as an error toast.
  const handleDeleteWithChildren = useCallback(() => {
    if (isProcessing) return
    if (!isEnabled || selectedGroupIds.length === 0) return
    try {
      requireEditSelectionMutable(store.getState(), topicId, selectedGroupIds, preparedSelection)
    } catch (error) {
      logger.warn(
        '[handleDeleteWithChildren] Selection is immutable through this route; delete refused',
        error as Error
      )
      return
    }
    dispatch(startProcessing())
    void (async () => {
      try {
        const count = await deleteTreeSelectedMessages(
          dispatch,
          store.getState,
          topicId,
          selectedGroupIds,
          activeBranchId,
          preparedSelection
        )
        if (count > 0) {
          window.toast.success(i18n.t('chat.edit.deleted', { count }))
          dispatch(clearSelection())
        } else {
          // Nothing was deleted: the closure is copy-only, the route moved, or
          // the authority read failed. Report it instead of a silent no-op.
          window.toast.error(i18n.t('chat.edit.treeDeleteUnavailable'))
        }
      } catch (error) {
        logger.error('[handleDeleteWithChildren] Unexpected tree delete failure', error as Error)
        window.toast.error(i18n.t('chat.edit.treeDeleteUnavailable'))
      } finally {
        dispatch(finishProcessing())
      }
    })()
  }, [dispatch, isEnabled, isProcessing, topicId, selectedGroupIds, activeBranchId, preparedSelection])

  // 撤销 — the hook's own topic is the displayed one: its route converges in
  // place while any other affected topic is evicted, never reloaded.
  const handleUndo = useCallback(async () => {
    if (isProcessing) return
    dispatch(startProcessing())
    try {
      const outcome = await executeUndo(dispatch, store.getState, topicId)
      if (outcome.status === 'success') {
        window.toast.success(i18n.t('chat.edit.undone'))
      } else if (outcome.status === 'failed') {
        // Explicit, localized failure: the action stays on the stack so the
        // user can retry, and nothing claims the undo happened.
        window.toast.error(i18n.t('chat.edit.undo_failed'))
      }
    } finally {
      dispatch(finishProcessing())
    }
  }, [dispatch, isProcessing, topicId])

  // 重做
  const handleRedo = useCallback(async () => {
    if (isProcessing) return
    dispatch(startProcessing())
    try {
      const outcome = await executeRedo(dispatch, store.getState, topicId)
      if (outcome.status === 'success') {
        window.toast.success(i18n.t('chat.edit.redone'))
      } else if (outcome.status === 'failed') {
        window.toast.error(i18n.t('chat.edit.redo_failed'))
      }
    } finally {
      dispatch(finishProcessing())
    }
  }, [dispatch, isProcessing, topicId])

  /**
   * Offscreen keyboard step: the stable anchor/focused ids captured at the
   * gesture are resolved in the caller-local complete-route snapshot (the
   * same cached read range resolution and preparation share), stepped one
   * group in the pressed direction, and published through the common
   * intent. There is deliberately NO numeric-index fallback: an evicted id
   * that the snapshot cannot resolve — or a step past the route edge —
   * changes nothing. Route/selection/intent movement during the read
   * discards the whole step.
   */
  const stepKeyboardSelectionFromSnapshot = useCallback(
    (direction: 'up' | 'down', extend: boolean) => {
      const editStateAtStart = appStore.getState().editMode
      const anchorId = editStateAtStart.anchorGroupId ?? null
      const focusedId = editStateAtStart.focusedGroupId ?? null
      if (!focusedId || (extend && !anchorId)) return
      const requestedTopicId = liveRef.current.topicId
      const requestedBranchId = liveRef.current.branchId
      const baselineSelection = [...(editStateAtStart.selectedGroupIds ?? [])]
      const intentToken = selectionIntentTokenRef.current
      const isStale = (): boolean => {
        if (intentToken !== selectionIntentTokenRef.current) return true
        const editState = appStore.getState().editMode
        if (!editState.enabled) return true
        if (liveRef.current.topicId !== requestedTopicId || liveRef.current.branchId !== requestedBranchId) return true
        if (editState.focusedGroupId !== focusedId) return true
        if (extend && editState.anchorGroupId !== anchorId) return true
        if (!sameGroupIds(editState.selectedGroupIds ?? [], baselineSelection)) return true
        return false
      }
      void (async () => {
        let snapshot: WholeTopicSnapshot
        try {
          snapshot = await loadSnapshotCached(requestedTopicId, requestedBranchId)
        } catch (error) {
          if (isStale()) return
          logger.warn('[handleKeyboardSelection] Complete route snapshot unavailable; step not applied', error as Error)
          return
        }
        if (isStale()) return
        const completeGroups = getMessageGroups(snapshot.messages)
        const focusedIndex = getGroupIndex(completeGroups, focusedId)
        const anchorIndex = extend && anchorId ? getGroupIndex(completeGroups, anchorId) : focusedIndex
        if (focusedIndex < 0 || anchorIndex < 0) return
        const newFocusIndex = focusedIndex + (direction === 'up' ? -1 : 1)
        if (newFocusIndex < 0 || newFocusIndex >= completeGroups.length) return
        const newFocusedGroupId = completeGroups[newFocusIndex]?.askId
        if (!newFocusedGroupId) return
        if (extend) {
          const start = Math.min(anchorIndex, newFocusIndex)
          const end = Math.max(anchorIndex, newFocusIndex)
          publishSelectionIntent({
            selectedGroupIds: completeGroups.slice(start, end + 1).map((g) => g.askId),
            anchorGroupId: anchorId,
            focusedGroupId: newFocusedGroupId
          })
        } else {
          publishSelectionIntent({
            selectedGroupIds: [newFocusedGroupId],
            anchorGroupId: newFocusedGroupId,
            focusedGroupId: newFocusedGroupId
          })
        }
        scrollToGroup?.(newFocusedGroupId)
      })()
    },
    [appStore, loadSnapshotCached, publishSelectionIntent, scrollToGroup]
  )

  // Bare-arrow single-selection cursor: steps from the stable focused id
  // only. Visible endpoint steps synchronously; an endpoint evicted from
  // the rendered window resolves through the whole-route snapshot above.
  // No endpoints at all seeds the cursor at the first visible group; a
  // clamped visible edge changes nothing.
  const handleMoveFocus = useCallback(
    (direction: 'up' | 'down') => {
      const resolvedFocusIndex = focusedGroupId
        ? getGroupIndex(groups, focusedGroupId)
        : anchorGroupId
          ? getGroupIndex(groups, anchorGroupId)
          : -1
      if (resolvedFocusIndex < 0) {
        // No endpoints at all: seed the cursor at the first visible group.
        // An existing offscreen endpoint still resolves via the snapshot.
        if (!focusedGroupId && !anchorGroupId) {
          const firstGroup = groups[0]
          if (!firstGroup) return
          noteSelectionIntent()
          publishSelectionIntent({
            selectedGroupIds: [firstGroup.askId],
            anchorGroupId: firstGroup.askId,
            focusedGroupId: firstGroup.askId
          })
          scrollToGroup?.(firstGroup.askId)
          return
        }
        noteSelectionIntent()
        stepKeyboardSelectionFromSnapshot(direction, false)
        return
      }
      const newIndex =
        direction === 'up' ? Math.max(resolvedFocusIndex - 1, 0) : Math.min(resolvedFocusIndex + 1, groups.length - 1)
      if (newIndex === resolvedFocusIndex) return
      const targetGroup = groups[newIndex]
      if (!targetGroup) return
      noteSelectionIntent()
      publishSelectionIntent({
        selectedGroupIds: [targetGroup.askId],
        anchorGroupId: targetGroup.askId,
        focusedGroupId: targetGroup.askId
      })
      scrollToGroup?.(targetGroup.askId)
    },
    [
      groups,
      anchorGroupId,
      focusedGroupId,
      scrollToGroup,
      noteSelectionIntent,
      publishSelectionIntent,
      stepKeyboardSelectionFromSnapshot
    ]
  )

  // Shift+arrow range step from the ORIGINAL stable anchor id. Both
  // endpoints visible: step synchronously, and at the visible edge retain
  // the bounded boundary-page request with no selection change (the next
  // repeat continues once the page lands). Either endpoint evicted: the
  // snapshot step above resolves by stable id. No numeric fallback.
  const handleExtendSelection = useCallback(
    (direction: 'up' | 'down') => {
      if (groups.length === 0) return
      const resolvedAnchorIndex = anchorGroupId ? getGroupIndex(groups, anchorGroupId) : -1
      const resolvedFocusIndex = focusedGroupId ? getGroupIndex(groups, focusedGroupId) : -1
      // Empty endpoints (no selection yet) seed the anchor/focus from the
      // first visible group's stable id. An existing endpoint that is
      // merely offscreen keeps resolving by stable id via the snapshot
      // step below — never a numeric fallback.
      const anchorIndex =
        resolvedAnchorIndex >= 0
          ? resolvedAnchorIndex
          : resolvedFocusIndex >= 0
            ? resolvedFocusIndex
            : !anchorGroupId && !focusedGroupId
              ? 0
              : -1
      const currentFocus = resolvedFocusIndex >= 0 ? resolvedFocusIndex : anchorIndex
      if (anchorIndex < 0 || currentFocus < 0) {
        noteSelectionIntent()
        stepKeyboardSelectionFromSnapshot(direction, true)
        return
      }
      const newFocus =
        direction === 'up' ? Math.max(currentFocus - 1, 0) : Math.min(currentFocus + 1, groups.length - 1)
      if (newFocus === currentFocus) {
        if (!requestBoundaryPage) return
        try {
          void requestBoundaryPage(direction === 'up' ? 'older' : 'newer').catch(() => {})
        } catch {
          // fail-closed: paging failure must not interrupt key handling
        }
        return
      }
      const start = Math.min(anchorIndex, newFocus)
      const end = Math.max(anchorIndex, newFocus)
      noteSelectionIntent()
      publishSelectionIntent({
        selectedGroupIds: groups.slice(start, end + 1).map((g) => g.askId),
        anchorGroupId: groups[anchorIndex]?.askId ?? anchorGroupId,
        focusedGroupId: groups[newFocus]?.askId ?? null
      })
      const boundaryGroup = groups[newFocus]
      if (boundaryGroup) {
        scrollToGroup?.(boundaryGroup.askId)
      }
    },
    [
      groups,
      anchorGroupId,
      focusedGroupId,
      scrollToGroup,
      requestBoundaryPage,
      noteSelectionIntent,
      publishSelectionIntent,
      stepKeyboardSelectionFromSnapshot
    ]
  )

  // 清除选区（不退出编辑模式）
  const handleClearSelection = useCallback(() => {
    noteSelectionIntent()
    dispatch(clearSelection())
  }, [dispatch, noteSelectionIntent])

  // stable clearSelection
  const stableClearSelection = useCallback(() => {
    noteSelectionIntent()
    dispatch(clearSelection())
  }, [dispatch, noteSelectionIntent])

  return useMemo(
    () => ({
      // State
      isEnabled,
      selectedGroupIds,
      selectedGroups,
      groups,
      // Either content kind is a usable clipboard: ordinary groups or one
      // opt-in tree capture.
      hasClipboard: hasClipboardContent,
      canUndo: undoStack.undoStack.length > 0,
      canRedo: undoStack.redoStack.length > 0,
      // In-flight history replay: undo/redo controls stay disabled until the
      // authority command and its projection convergence settled.
      isProcessing,
      // BRANCH-12: selection writability — Cut/Delete/segment write gate;
      // Copy/Paste intent is not gated here (paste source delete is
      // finally validated by Main).
      isSelectionMutable,
      // Caller-local prepared proof (never published into Redux): consumers
      // re-validate it against fresh state before any write.
      preparedSelection,

      // Actions
      toggleEditMode,
      handleGroupClick,
      handleBlockSelect,
      handleSelectVisibleGroups,
      handleCopy,
      handleCut,
      handleCopyWithChildren,
      handleCutWithChildren,
      handlePaste,
      handleDelete,
      handleDeleteWithChildren,
      handleMoveFocus,
      handleExtendSelection,
      handleClearSelection,
      handleUndo,
      handleRedo,
      clearSelection: stableClearSelection
    }),
    [
      isEnabled,
      selectedGroupIds,
      selectedGroups,
      groups,
      hasClipboardContent,
      undoStack.undoStack.length,
      undoStack.redoStack.length,
      isProcessing,
      isSelectionMutable,
      preparedSelection,
      toggleEditMode,
      handleGroupClick,
      handleBlockSelect,
      handleSelectVisibleGroups,
      handleCopy,
      handleCut,
      handleCopyWithChildren,
      handleCutWithChildren,
      handlePaste,
      handleDelete,
      handleDeleteWithChildren,
      handleMoveFocus,
      handleExtendSelection,
      handleClearSelection,
      handleUndo,
      handleRedo,
      stableClearSelection
    ]
  )
}
