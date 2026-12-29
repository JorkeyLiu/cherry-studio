import { loggerService } from '@logger'
import { mutedAuxiliaryTextStyles } from '@renderer/assets/styles/controlLuminance'
import EditModeActionBar from '@renderer/components/EditModeActionBar'
import { LoadingIcon } from '@renderer/components/Icons'
import { LOAD_MORE_COUNT } from '@renderer/config/constant'
import { EditModeProvider, useEditMode } from '@renderer/context/EditModeContext'
import { useAssistant } from '@renderer/hooks/useAssistant'
import { useChatContext } from '@renderer/hooks/useChatContext'
import { useClipboardKeyboard } from '@renderer/hooks/useClipboardKeyboard'
import { useMessageActionController } from '@renderer/hooks/useMessageActionController'
import { useLoadedTopicMessages, useMessageOperations } from '@renderer/hooks/useMessageOperations'
import { resolveChromeAuthoritySegment, useRetainedRouteSegments } from '@renderer/hooks/useRetainedRouteSegments'
import useScrollPosition, {
  commitSnapshotForRoute,
  normalizeSaved,
  routeScrollKey,
  type SavedScrollPosition
} from '@renderer/hooks/useScrollPosition'
import { useShortcut } from '@renderer/hooks/useShortcuts'
import { useTimer } from '@renderer/hooks/useTimer'
import { autoRenameTopic } from '@renderer/hooks/useTopic'
import { useTopicSegments } from '@renderer/hooks/useTopicSegments'
import { useTopicTransition } from '@renderer/hooks/useTopicTransition'
import BackToBottomButton from '@renderer/pages/home/Messages/BackToBottomButton'
import {
  createVisibleAnchorCache,
  findFirstVisibleMessage,
  findViewportTopAnchorWithOffset,
  getMessageRowById,
  isElementVisibleInViewport
} from '@renderer/pages/home/Messages/domVisibility'
import {
  FLOW_BOTTOM_THRESHOLD_PX,
  isAtBottom as isAtFlowBottom,
  isAtNewest as isAtFlowNewest,
  isAtOldest as isAtFlowOldest,
  isExactlyAtNewest,
  isExactlyAtOldest,
  maxScrollTop,
  readScrollMetrics
} from '@renderer/pages/home/Messages/flowScrollGeometry'
import { branchFromAnchorMessage } from '@renderer/pages/home/Messages/messageBranch'
import type { MessageViewportGroup } from '@renderer/pages/home/Messages/messageGroups'
import {
  applyFlowScroll,
  type BootstrapPhase,
  canHandleUserViewportScroll,
  chooseNavigationWindow,
  computeFlowMessageScrollTop,
  computeRestoreMessageScrollTop,
  findFoldedMarkerElement,
  handlePendingNavigateEvent,
  isSamePendingNavigateTarget,
  type MessageNavigationIntent,
  type MessageNavigationPrepareStatus,
  type MessageNavigationResult,
  type MessageNavigationScrollOutcome,
  type PendingNavigationOwner,
  prepareMessageNavigationTarget,
  resolveAdjacentUserMessage,
  resolveBootstrapDecision,
  resolveMessageNavigation,
  runMessageNavigationTransaction,
  shouldPersistNavigationResult
} from '@renderer/pages/home/Messages/messageNavigation'
import { ensureMessageLoaded } from '@renderer/pages/home/Messages/messageNavigationLoader'
import { createViewportProjectionCache } from '@renderer/pages/home/Messages/messageViewportProjection'
import {
  createMessageViewportState,
  type MessageViewportLoadDirection,
  type MessageViewportLoadToken,
  type MessageViewportNavigationToken,
  messageViewportReducer,
  type MessageViewportScrollMode,
  type MessageViewportScrollToken
} from '@renderer/pages/home/Messages/messageViewportReducer'
import {
  applyWindowTransition,
  canAdvancePaginationWindow,
  clampWindowCount,
  isHistoryHeadLoaded,
  mergeWindowIntoTopic,
  type MessageWindow
} from '@renderer/pages/home/Messages/messageWindow'
import SelectionBox from '@renderer/pages/home/Messages/SelectionBox'
import {
  hydrateSelectionRangeResident,
  isSameResidentBase
} from '@renderer/pages/home/Messages/selectionRangeHydration'
import { anchorKeyForRoute, ensureTopicAnchorEstablished } from '@renderer/services/anchorService'
import { getAssistantSettings, getDefaultTopic } from '@renderer/services/AssistantService'
import type { computeContextInfo } from '@renderer/services/contextInfoService'
import { dbService } from '@renderer/services/db/DbService'
import { ensureOrdinaryTopicOwnership } from '@renderer/services/db/topicTrashLifecycle'
import { consumeFileCleanupResult } from '@renderer/services/db/topicTrashLifecycle'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { clearPendingNavigate, getPendingNavigate, locateToMessageTarget } from '@renderer/services/MessagesService'
import {
  claimPaginationFetchLease,
  createPaginationFetchLease,
  isPaginationFetchLeaseFree,
  releasePaginationFetchLease
} from '@renderer/services/paginationFetchLease'
import {
  awaitOrdinaryPageFrame,
  createPaginationFrameWait,
  isFrameOrderedPublicationOrigin,
  type PaginationPageOrigin
} from '@renderer/services/paginationFrameWait'
import {
  captureResidentGeneration,
  captureRouteGeneration,
  isPaginationAttemptApplicable,
  shouldDiscardPaginationForResident
} from '@renderer/services/paginationResidentGuard'
import { handleScrollSnapshotCleared } from '@renderer/services/scrollSnapshotCache'
import {
  captureDeletionGeneration,
  getDeletionGeneration,
  isDeletionStale,
  subscribeDeletionGeneration
} from '@renderer/services/topicDeletionInvalidation'
import { isValidWindowResponse, isWindowCovering } from '@renderer/services/windowCoverage'
import store, { useAppDispatch, useAppSelector } from '@renderer/store'
import { markClosureReadOnly, withClosureTopics } from '@renderer/store/closureOwnership'
import { messageBlocksSelectors, updateOneBlock, upsertManyBlocks } from '@renderer/store/messageBlock'
import {
  newMessagesActions,
  readLoadedProjectionMessages,
  selectHistoryReferenceForTopic,
  selectIsTopicWindowReadBusy,
  selectLoadedMessagesForTopic,
  selectReferenceSourceNames
} from '@renderer/store/newMessage'
import { publishWindowBoundary, selectRouteWindowBoundary } from '@renderer/store/residentRegistry'
import { requireIdsMutableForRoute, selectRouteCapability } from '@renderer/store/routeAnswerGroup'
import {
  type DeferredRouteWindowReceipt,
  type DeferredRouteWindowRegistration,
  dispatchDeferredRouteWindowRead,
  isDeferredRouteWindowReceiptCurrent,
  loadRouteMessagesThunk,
  toDeferredChromeStructure,
  toDeferredJointPayload,
  updateMessageAndBlocksThunk
} from '@renderer/store/thunk/messageThunk'
import {
  activeBranchSet,
  deletionFallbackConsumed,
  selectActiveBranchId,
  selectDeletionFallbackIntent
} from '@renderer/store/topicBranch'
import type { Assistant, Topic } from '@renderer/types'
import type { EditSelectionBoundaryDirection, EditSelectionRangeHydrationRequestInput } from '@renderer/types/editMode'
import type { MessageBlock } from '@renderer/types/newMessage'
import { type Message, MessageBlockType } from '@renderer/types/newMessage'
import { captureScrollableAsBlob, removeSpecialCharactersForFileName } from '@renderer/utils'
import { saveExportImage } from '@renderer/utils/exportFile'
import { updateCodeBlock } from '@renderer/utils/markdown'
import { MESSAGE_SELECTION_ROOT_ATTRIBUTE } from '@renderer/utils/messageSelectionFocus'
import { getMainTextContent } from '@renderer/utils/messageUtils/find'
import { isTextLikeBlock } from '@renderer/utils/messageUtils/is'
import type { CommittedChromeProjection } from '@renderer/utils/routeCommittedChrome'
import { runTopicWindowRead } from '@renderer/utils/windowReadQueue'
import type {
  FetchMessagesWindowMeta,
  FetchMessagesWindowRequest,
  FetchMessagesWindowResponse,
  FetchMessagesWindowStructure,
  HistoryReferenceMeta
} from '@shared/chatDb'
import { last } from 'lodash'
import {
  memo,
  use,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'
import { UNSAFE_NavigationContext } from 'react-router-dom'
import styled from 'styled-components'

import { useChatRouteStructure } from '../ChatRouteStructure'
import { displayFrameKey, useAcceptedDisplayFrame, useRouteLocalFoldBrowse } from './acceptedDisplayFrame'
import { AnchorGroupProvider } from './anchorGroupContext'
import { type BootstrapPresentationFacts, waitForBootstrapRevealReady } from './bootstrapRevealGate'
import {
  buildDividerKey,
  captureDividerOffset,
  dividerRowTestId,
  type DividerSwitchInfo,
  ForkDivider
} from './BranchDividers'
import { readComposerTailInsetPx } from './composerOverlayGeometry'
import { decideDividerRestoreSearchStep, type DividerSearchTerminalReason } from './dividerRestoreSearch'
import {
  buildDividerSearchProgressFromVisible,
  buildDividerVisibleMessages,
  isDividerVisibleUnionExact,
  isDividerVisibleViewportOwned,
  planDividerVisibleRebase
} from './dividerVisibleRebase'
import EditModeActionBarHost from './EditModeActionBarHost'
/**
 * Loaded-route tracking uses the tagged `LoadedRouteState` from
 * `messageWindow` (renderer-local, no persistence): `{ route, loadFailed }`.
 * The double-failed signal is the explicit boolean, never a magic branchId
 * string, so it can never collide with a real route key.
 */
import MessageContextMenu from './MessageContextMenu'
import { renderEditFlowNodes } from './messageEditSelectionLayout'
import { buildMessageFlowNodesFromPlan, resolveForkDividers } from './messageFlowNodes'
import MessageGroup from './MessageGroup'
import { createMessageViewportGroupModel } from './messageGroups'
import {
  NAVIGATION_VISUALLY_NEWER_GROUPS,
  NAVIGATION_VISUALLY_OLDER_GROUPS,
  planSearchMatchScroll,
  resolveMessageRowIdForNode,
  resolveUnobscuredReadingBand,
  type SearchMatchLanding,
  type SearchMatchScrollPlan
} from './messageNavigation'
import { buildMessageRenderPlan } from './messageRenderPlan'
import { useCrossMessageSelectionGuard } from './messageSelectionGuard'
import {
  canonicalSavedAnchorId,
  chooseRouteWindowRequest,
  chooseTopFirstPositionPlan,
  claimLoadedRoute,
  decideDividerDoubleFailureRecovery,
  decideExternalDoubleFailureRecovery,
  decideTopRestoreAnchor,
  initLoadedRouteState,
  isLoadedRouteCurrent,
  isTopRestoreNotFoundError,
  isTopStableCommittable,
  localWindowAuthority,
  markLoadedRouteFailed,
  readWindowAuthority,
  windowIdentityKey,
  type WindowTransitionAuthority
} from './messageWindow'
import {
  browseDirectionForClampedInput,
  decideSelectionBoundaryPage,
  isRestoreTargetValid,
  shouldCancelStabilizerForKeyDown
} from './positionStabilizer'
import { ReferenceDivider } from './ReferenceDivider'
import {
  attemptFirstPosition,
  isFirstPlacementAwaitingAttempt,
  resolveTargetProjectionReadiness
} from './routeFirstPlacement'
import {
  buildRouteVisibleMessages,
  isRouteVisibleUnionExact,
  planTopVisibleRebase,
  resolveTopVisibleOffsetGate
} from './routeOverlapRebase'
import { decidePaginationCompensation, type PreferredRestoreAnchorSnapshot } from './routeRestoreAnchor'
import {
  alignRetainedViewportOnce,
  isBootstrapRestoreAnchorCommittable,
  shouldContinueRetainedViewport,
  shouldRestoreRetainedWindowInPlace,
  shouldTopPipelineRefuseDividerIntent,
  shouldUseRetainedAnchorOverride
} from './routeViewportActivation'
import {
  buildContainerCapturer,
  isCaptureContainerHidden,
  isViewportLayoutControlTarget,
  isViewportLayoutResizeKey,
  resolveRetainedViewportMessageId,
  type RouteRef,
  useOptionalRouteViewport,
  useStableVisualAnchor,
  type ViewportLayoutSettler,
  viewportPhaseAttrFor
} from './routeViewportContext'
import {
  declareUserIntentSession,
  displayedRouteKey,
  isSavedBottomIntent,
  RouteViewportController,
  type RouteViewportSnapshot
} from './routeViewportController'
import { SegmentGroupPresentationProvider } from './SegmentGroupPresentation'
import { MessagesContainer, MessagesWrapper, ScrollContainer } from './shared'
import {
  findActiveStreamingReplyId,
  hasActiveStreamingReply,
  shouldPauseStreamingOnPrimaryMouseDown
} from './streamingPause'
import TopicSegmentLine from './TopicSegmentLine'
import { requestTopicBranches, useBranchTree } from './useBranchTree'
import { createViewportCommitWaiter, VIEWPORT_COMMIT_TIMEOUT_MS } from './viewportCommitWaiter'
import {
  isViewportTransitionCurrent,
  type ViewportFirstPositionOutcome,
  type ViewportFirstPositionPlan,
  type ViewportTransitionPhase
} from './viewportTransition'

// Request-local receipt payload carried from the deferred around read to the
// final prepare apply. Never a module cache: the callback below only records
// it in the caller's navigation-local variable, and acceptance happens later
// inside `applyWindow` behind fresh currency + session guards.
interface DeferredNavigationStructureHandoff {
  receipt: DeferredRouteWindowReceipt
  structure: FetchMessagesWindowStructure | null
  reference: HistoryReferenceMeta | null
}

interface PrepareNavigationStructureHandoff extends DeferredNavigationStructureHandoff {
  topicId: string
  route: string | null
  sessionEpoch: number
}

/**
 * Terminal outcome of the shared target-load stage (`ensureNavigationTargetReady`)
 * plus the projection-boundary completeness the read itself proved.
 *
 * `authoritative` is present only when the around read's own Main window flags
 * describe the merged projection's edge rows (a disjoint rebase always does; an
 * overlap merge only on the edge the window still reached). Absent means the
 * stage proved no boundary fact, so the window derivation falls back to the
 * committed window's own edge-coincident fact or to local geometry.
 */
type NavigationTargetReadiness = {
  status: 'ready' | 'cancelled' | 'not-found' | 'error'
  authoritative?: WindowTransitionAuthority
}

/**
 * Bootstrap restore session source (renderer-local pure normalizer, no global
 * state): narrow the decision-time `SavedScrollPosition` to the controller
 * session snapshot shape. Null in = null out (no history); a finite scrollTop
 * is preserved, otherwise omitted (never fabricated). `messageId` falls back
 * to the legacy `anchorId` alias; undefined collapses to null so the
 * controller snapshot type holds.
 */
const toBootstrapSessionSaved = (saved: SavedScrollPosition | null | undefined): RouteViewportSnapshot | null => {
  if (!saved) return null
  const snapshot: RouteViewportSnapshot = {
    messageId: saved.messageId ?? saved.anchorId ?? null,
    intraRowOffset:
      typeof saved.intraRowOffset === 'number' && Number.isFinite(saved.intraRowOffset) ? saved.intraRowOffset : null,
    isAtBottom: saved.isAtBottom === true
  }
  if (typeof saved.scrollTop === 'number' && Number.isFinite(saved.scrollTop)) {
    snapshot.scrollTop = saved.scrollTop
  }
  return snapshot
}

/**
 * Read-only reading-anchor report (renderer-local, no persistence): the
 * current viewport-top anchor message id with its topic/branch route.
 * `messageId` null = no measurable row anchor. Never drives scrolling.
 */
export interface ReadingAnchorReport {
  topicId: string
  route: string | null
  messageId: string | null
  navigationTargetId: string | null
}
interface MessagesProps {
  assistant: Assistant
  topic: Topic
  setActiveTopic: (topic: Topic) => void
  onComponentUpdate?(): void
  onFirstUpdate?(): void
  /** Shared context projection computed once at Chat level (Phase 2B).
   *  Messages consumes boundaryMessageId and anchorGroupKey from this result. */
  sharedContextInfo: ReturnType<typeof computeContextInfo>
  /** Read-only viewport-top anchor report for the navigation highlight (Chat forwards it). */
  onReadingAnchor?: (report: ReadingAnchorReport) => void
}

export interface MessagesHandle {
  scrollToMessageById: (messageId: string) => void
  scrollToBottom: () => void
  scrollToTop: () => void
  scrollToContextBoundary: () => void
  previousUserMessage: (currentMessageId: string) => void
  nextUserMessage: (currentMessageId: string) => void
  /**
   * Positions the viewport on a chat search match and adopts the resulting
   * viewport as this route's stable reading position — the same explicit
   * navigation transaction (settle, fold reveal, window, snapshot, keeper
   * adoption) every other navigation uses, with the matched text as the landing
   * geometry and its row as the adopted anchor.
   *
   * A long movement is animated and the transaction stays open until it settles,
   * so the adopted snapshot is the settled position rather than a
   * pre-animation frame. Returns `false` when the match has no owning row in the
   * live container, so the caller keeps its own fallback.
   */
  scrollToSearchMatch: (match: SearchMatchLanding) => boolean
}

const logger = loggerService.withContext('Messages')

// ---------------------------------------------------------------------------
// Search match landing geometry (Cmd/Ctrl+F)
// ---------------------------------------------------------------------------

/**
 * Landing movement timing. The journey is driven frame by frame inside the
 * navigation transaction instead of by native smooth scrolling, so the
 * duration is explicit: a short hop and a long jump both feel deliberate, and
 * the whole movement is bounded (~420ms max). The flow scroller would make
 * native `behavior: 'smooth'` viable, so this manual animator is a removable
 * legacy path; navigation timing is intentionally left unchanged here.
 */
const SEARCH_MATCH_MOTION_MIN_DURATION_MS = 140
const SEARCH_MATCH_MOTION_MAX_DURATION_MS = 420
const SEARCH_MATCH_MOTION_MS_PER_PX = 0.05

/**
 * Fallback geometry height for a hit whose exact range can no longer be measured
 * (a re-render replaced the text node): the owning element is a whole paragraph,
 * so centring it would land on the paragraph rather than the hit. One text line
 * is the honest approximation.
 */
const SEARCH_MATCH_FALLBACK_LINE_HEIGHT_PX = 24

const prefersReducedMotion = (): boolean => {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches === true
  } catch {
    return false
  }
}

interface MeasuredRect {
  top: number
  bottom: number
  height: number
}

/** Measured rectangle of a live element, or `null` when it cannot be measured. */
const measureRect = (element: Element | null | undefined): MeasuredRect | null => {
  if (!element || !element.isConnected) return null
  try {
    const rect = element.getBoundingClientRect()
    if (!Number.isFinite(rect.top) || !Number.isFinite(rect.bottom) || !Number.isFinite(rect.height)) return null
    return { top: rect.top, bottom: rect.bottom, height: rect.height }
  } catch {
    return null
  }
}
/**
 * Measures one search hit and plans its landing.
 *
 * Every bound comes from real rectangles measured at write time — the scroll
 * container, the panel painted over it, and the hit itself — never from a
 * hard-coded header height, so the landed text follows the actual layout. The
 * exact matched RANGE is the primary geometry: several hits inside one paragraph
 * share an element, so only the range distinguishes them; the owning element and
 * then the row are fallbacks for a range that no longer measures.
 *
 * Returns `null` when nothing is measurable (caller reports not-found); a
 * `'visible'` plan means the hit is already clearly readable and must not be
 * moved.
 */
const planSearchMatchLanding = (args: {
  container: HTMLElement
  target: Element | null
  match: SearchMatchLanding
}): SearchMatchScrollPlan => {
  const { container, target, match } = args
  const containerRect = measureRect(container)
  if (!containerRect || container.clientHeight <= 0) return null

  const overlayRect = measureRect(match.overlay)
  // The floating composer overlay covers the container's bottom strip: read
  // the published tail inset off the container (same CSS var source as the
  // tail padding) so a hit landing near the tail centres in the visible band,
  // never under the composer. Fail-closed 0 keeps the legacy band.
  const band = resolveUnobscuredReadingBand({
    containerTop: containerRect.top,
    containerHeight: container.clientHeight,
    obscurer: overlayRect ? { top: overlayRect.top, bottom: overlayRect.bottom } : null,
    bottomInsetPx: readComposerTailInsetPx(container)
  }) ?? { top: 0, height: container.clientHeight }

  let matchTopOffset: number | null = null
  let matchHeight: number | null = null
  const range = match.range
  if (range && range.startContainer.isConnected) {
    try {
      const rects = range.getClientRects()
      const rect = rects.length > 0 ? rects[0] : range.getBoundingClientRect()
      if (rect && (rect.height > 0 || rect.width > 0)) {
        matchTopOffset = rect.top - containerRect.top
        matchHeight = rect.height > 0 ? rect.height : SEARCH_MATCH_FALLBACK_LINE_HEIGHT_PX
      }
    } catch {
      matchTopOffset = null
      matchHeight = null
    }
  }
  if (matchTopOffset === null || matchHeight === null) {
    const fallback = measureRect(match.element) ?? measureRect(target)
    if (!fallback) return null
    matchTopOffset = fallback.top - containerRect.top
    matchHeight = Math.min(
      fallback.height > 0 ? fallback.height : SEARCH_MATCH_FALLBACK_LINE_HEIGHT_PX,
      SEARCH_MATCH_FALLBACK_LINE_HEIGHT_PX
    )
  }

  return planSearchMatchScroll({
    matchTopOffset,
    matchHeight,
    containerClientHeight: container.clientHeight,
    currentScrollTop: container.scrollTop,
    maxScrollTop: maxScrollTop(readScrollMetrics(container)),
    band,
    reducedMotion: prefersReducedMotion()
  })
}

/**
 * SEND_MESSAGE topic guard (pure, focused-test entry): only the matching
 * topic may reposition this displayed route. Unrelated topic sends are
 * ignored. A missing/empty payload is treated as same-topic (legacy
 * emission without topicId still scrolls); an explicit mismatched topicId
 * never repositions.
 */
export const shouldHandleSendMessageForTopic = (
  payload: { topicId?: string } | undefined,
  currentTopicId: string
): boolean => {
  if (!payload || typeof payload.topicId !== 'string' || payload.topicId.length === 0) return true
  return payload.topicId === currentTopicId
}
/**
 * Post-scroll compensation-echo gate (pure, focused-test entry): the
 * controller's own compensation receipt (`consumeCompensationEcho === true`)
 * is programmatic movement in the same family as the existing
 * `suppressUserWriteRef` / `programmaticOwned` programmatic scrolls — it must
 * return before any user-takeover capture/adopt or edge pagination. A false
 * echo keeps the genuine user scroll path unchanged.
 */
export const shouldSkipScrollForCompensationEcho = (compensationEcho: boolean): boolean => compensationEcho === true

/**
 * Explicit send-to-bottom intent (SEND_MESSAGE) dependencies (focused-test
 * entry; production wires the live refs below). Every eventual DOM scroll and
 * every anchor adoption rechecks entry currency — no fabricated user gesture
 * is ever declared, and no genuine interaction session is ever closed.
 */
export interface SendBottomIntentDeps {
  controller: RouteViewportController
  navigateToBottom: () => Promise<MessageNavigationResult>
  captureSnapshot: () => {
    scrollTop: number
    messageId?: string | null
    anchorId?: string | null
    intraRowOffset?: number | null
    isAtBottom: boolean
  } | null
  commitSnapshot: (routeKey: string, snapshot: RouteViewportSnapshot) => void
  notifyViewport: () => void
  setSuppressUserWrite: (suppress: boolean) => void
  getSelectedTopicId: () => string
  getSelectedRoute: () => string | null
  getWindowId: () => string | null
  getActiveInteractionId?: () => number | null
  getActiveInteractionGeneration?: () => number | null
  getLastInteractionDeclareGeneration?: () => number | null
  isUnmounted: () => boolean
}

export type SendBottomIntentResult =
  | { outcome: 'ignored-unrelated-topic' }
  | { outcome: 'completed-bottom-adopted'; routeKey: string }
  | {
      outcome: 'aborted'
      reason:
        | 'unmounted'
        | 'topic-route-changed'
        | 'epoch-superseded'
        | 'owned-active'
        | 'user-intent'
        | 'navigate-not-success'
        | 'dirty-provenance'
        | 'displayed-changed'
        | 'window-cleared'
        | 'no-measurement'
        | 'adopt-rejected'
        | 'send-bottom-not-started'
    }

/**
 * Same-route programmatic bottom navigation for an accepted send.
 *
 * Binds at entry to the selected topic/route, the displayed route, the
 * controller epoch, the window identity, and the genuine interaction id. A
 * programmatic restore that owns the viewport at entry is sequenced
 * explicitly: the intent defers (cancellable local wait, existing owner
 * reads only) until the owner releases through its own API instead of
 * stealing or releasing its ownership, and every wait step rechecks
 * unmounted/topic/route/epoch plus a new genuine interaction so a
 * superseded send or a later real wheel aborts instead of touching the new
 * session. No fixed timeout silently loses an accepted send. Before the DOM
 * scroll the incompatible prior row keeper is suspended to the bottom
 * semantic (`beginSendBottom`) so keeper layout/mutation holds pin the
 * bottom through insertion instead of pulling back to the old reading row;
 * the measured bottom viewport is then adopted through the gesture-free
 * programmatic path. Genuine interaction sessions are never opened, closed,
 * or counted by this path; a later real wheel (new interaction id versus
 * entry) cancels the pending bottom work and its own scroll adopts normally
 * through `userTakeover` with no held-bottom fight (keeper bottom-hold is
 * gated on no live session). No write suppression blankets genuine input.
 */
export const runSendBottomIntent = async (
  payload: { topicId?: string } | undefined,
  currentTopicId: string,
  deps: SendBottomIntentDeps
): Promise<SendBottomIntentResult> => {
  if (!shouldHandleSendMessageForTopic(payload, currentTopicId)) {
    return { outcome: 'ignored-unrelated-topic' }
  }
  const entryTopicId = deps.getSelectedTopicId()
  if (
    payload &&
    typeof payload.topicId === 'string' &&
    payload.topicId.length > 0 &&
    entryTopicId !== payload.topicId
  ) {
    return { outcome: 'aborted', reason: 'topic-route-changed' }
  }
  const entryRoute = deps.getSelectedRoute()
  const entryDisplayed = deps.controller.displayedRoute
  const entryEpoch = deps.controller.currentEpoch
  const entryWindowId = deps.getWindowId()
  const readInteractionId = (): number | null => {
    try {
      if (typeof deps.getActiveInteractionId === 'function') return deps.getActiveInteractionId()
    } catch {}
    try {
      return deps.controller.activeInteractionToken?.interactionId ?? null
    } catch {
      return null
    }
  }
  // Monotonic declaration generation: a new real wheel while a session is
  // live reuses the same interaction id (refresh) but always bumps the
  // declaration count. Prefer the persistent count: closing a gesture that
  // started BEFORE this send clears the live generation to null, which is a
  // session end, not a new intent. Id-only or live-generation comparisons
  // would let a stale click's late scrollend veto the explicit send.
  const readInteractionGeneration = (): number | null => {
    try {
      if (typeof deps.getLastInteractionDeclareGeneration === 'function') {
        return deps.getLastInteractionDeclareGeneration()
      }
    } catch {}
    try {
      if (typeof deps.getActiveInteractionGeneration === 'function') return deps.getActiveInteractionGeneration()
    } catch {}
    try {
      return deps.controller.activeInteractionDeclareGeneration
    } catch {
      return null
    }
  }
  const entryInteractionId = readInteractionId()
  const entryInteractionGeneration = readInteractionGeneration()
  const hasNewUserIntent = (): boolean => {
    const generation = readInteractionGeneration()
    // With the persistent count, only a FRESH declaration after entry counts;
    // a pre-send session closing during the send leaves the count unchanged.
    // Callers injecting only the legacy live getter keep the id+generation gate.
    if (deps.getLastInteractionDeclareGeneration && entryInteractionGeneration !== null && generation !== null) {
      return generation !== entryInteractionGeneration
    }
    return readInteractionId() !== entryInteractionId || generation !== entryInteractionGeneration
  }
  const displayedMatchesEntry = (): boolean => {
    try {
      const cur = deps.controller.displayedRoute
      return cur.topicId === entryDisplayed.topicId && cur.route === entryDisplayed.route
    } catch {
      return false
    }
  }

  if (deps.controller.programmaticOwned) {
    for (;;) {
      if (deps.isUnmounted()) return { outcome: 'aborted', reason: 'unmounted' }
      if (deps.getSelectedTopicId() !== entryTopicId || deps.getSelectedRoute() !== entryRoute) {
        return { outcome: 'aborted', reason: 'topic-route-changed' }
      }
      if (hasNewUserIntent()) return { outcome: 'aborted', reason: 'user-intent' }
      if (!displayedMatchesEntry()) return { outcome: 'aborted', reason: 'displayed-changed' }
      if (!deps.controller.programmaticOwned) break
      if (deps.controller.currentEpoch !== entryEpoch) return { outcome: 'aborted', reason: 'epoch-superseded' }
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  }

  if (deps.isUnmounted()) return { outcome: 'aborted', reason: 'unmounted' }
  if (deps.getSelectedTopicId() !== entryTopicId || deps.getSelectedRoute() !== entryRoute) {
    return { outcome: 'aborted', reason: 'topic-route-changed' }
  }
  if (hasNewUserIntent()) return { outcome: 'aborted', reason: 'user-intent' }
  if (!displayedMatchesEntry()) return { outcome: 'aborted', reason: 'displayed-changed' }
  if (deps.controller.currentEpoch !== entryEpoch) return { outcome: 'aborted', reason: 'epoch-superseded' }
  if (deps.controller.programmaticOwned) return { outcome: 'aborted', reason: 'owned-active' }

  // Suspend the incompatible prior row keeper BEFORE the navigation scroll
  // runs: adopting the bottom semantic now lets keeper layout/mutation holds
  // pin the bottom edge through the insertion that follows instead of undoing
  // the scroll back to the old reading row. Fail-closed when the session
  // moved under us (owned/dirty/route/epoch) — no mutation on refusal paths
  // below except this bottom suspension which itself refuses then.
  if (!deps.controller.beginSendBottom({ topicId: entryTopicId, route: entryRoute }, { expectedEpoch: entryEpoch })) {
    if (deps.isUnmounted()) return { outcome: 'aborted', reason: 'unmounted' }
    if (deps.getSelectedTopicId() !== entryTopicId || deps.getSelectedRoute() !== entryRoute) {
      return { outcome: 'aborted', reason: 'topic-route-changed' }
    }
    if (deps.controller.currentEpoch !== entryEpoch) return { outcome: 'aborted', reason: 'epoch-superseded' }
    if (deps.controller.programmaticOwned) return { outcome: 'aborted', reason: 'owned-active' }
    if (!deps.controller.isDomProvenanceClean) return { outcome: 'aborted', reason: 'dirty-provenance' }
    return { outcome: 'aborted', reason: 'send-bottom-not-started' }
  }
  deps.notifyViewport()

  const result: MessageNavigationResult = await deps.navigateToBottom()
  if (!shouldPersistNavigationResult(result)) return { outcome: 'aborted', reason: 'navigate-not-success' }

  if (deps.isUnmounted()) return { outcome: 'aborted', reason: 'unmounted' }
  if (deps.getSelectedTopicId() !== entryTopicId || deps.getSelectedRoute() !== entryRoute) {
    return { outcome: 'aborted', reason: 'topic-route-changed' }
  }
  if (hasNewUserIntent()) return { outcome: 'aborted', reason: 'user-intent' }
  if (deps.controller.currentEpoch !== entryEpoch) return { outcome: 'aborted', reason: 'epoch-superseded' }
  if (deps.controller.programmaticOwned) return { outcome: 'aborted', reason: 'owned-active' }
  if (!deps.controller.isDomProvenanceClean) return { outcome: 'aborted', reason: 'dirty-provenance' }
  const curDisplayed = deps.controller.displayedRoute
  if (curDisplayed.topicId !== entryDisplayed.topicId || curDisplayed.route !== entryDisplayed.route) {
    return { outcome: 'aborted', reason: 'displayed-changed' }
  }
  // Same-route window growth (insertion/stream appending newest rows) keeps
  // the identity prefix but changes newest/length — that is expected and must
  // not abort. Only a cleared projection (window lost while entry had one)
  // aborts, since there is no proven window to adopt from.
  if (entryWindowId !== null && deps.getWindowId() === null) {
    return { outcome: 'aborted', reason: 'window-cleared' }
  }
  const measured = deps.captureSnapshot()
  if (!measured) return { outcome: 'aborted', reason: 'no-measurement' }
  const out = deps.controller.adoptProgrammaticViewport(
    { topicId: entryTopicId, route: entryRoute },
    {
      messageId: measured.messageId ?? null,
      intraRowOffset: measured.intraRowOffset ?? null,
      scrollTop: measured.scrollTop,
      isAtBottom: measured.isAtBottom
    },
    { expectedEpoch: entryEpoch }
  )
  if (!out.taken) return { outcome: 'aborted', reason: 'adopt-rejected' }
  try {
    deps.commitSnapshot(out.routeKey, {
      scrollTop: out.snapshot.scrollTop,
      messageId: out.snapshot.messageId,
      intraRowOffset: out.snapshot.intraRowOffset,
      isAtBottom: out.snapshot.isAtBottom
    })
  } catch {
    // fail-closed: controller state already advanced above
  }
  deps.notifyViewport()
  return { outcome: 'completed-bottom-adopted', routeKey: out.routeKey }
}

/**
 * Same-route geometry consequence of an authoritative append committed at the
 * true physical bottom (tree clipboard paste/replay, batch insertion).
 *
 * The `reconcile` window-transition intent decides to follow and mounts the appended tail; the
 * pinned bottom itself stays the shared keeper's. The keeper pins the bottom only
 * while it holds no row anchor, and a retained row anchor — the previous resident
 * tail an older-page pagination left behind, or a region/reading hold — keeps its
 * offset through the insertion and strands the appended rows below the fold. At
 * the measured physical bottom there is no reading position to preserve, so the
 * commit carries the SAME follow verdict from that single reconcile outcome and
 * suspends the row keeper to the bottom semantic BEFORE the rows mount, through
 * the existing explicit-bottom suspension (`beginSendBottom`) — no scroll write,
 * no new effect, no timeout: the keeper's own layout/mutation hold pins the new
 * bottom through the insertion that follows.
 *
 * Fail-closed and single-owner: an in-flight interaction hold outranks the bottom
 * (its captured region keeps the frame), and a route transition, non-adoptable
 * phase, dirty provenance, or route mismatch refuses the suspension — the owning
 * session, never this path, then decides geometry.
 */
export const suspendKeeperForAppendedTailBottom = (controller: RouteViewportController, target: RouteRef): boolean => {
  try {
    if (controller.activeInteractionIntent) return false
    // Nothing to suspend: the keeper already holds the bottom semantic (the
    // common steady state, e.g. one of many streaming tail commits at bottom).
    if (!controller.getAnchorFor(target)) return false
    return controller.beginSendBottom(target)
  } catch {
    return false
  }
}

/**
 * Publish the boundary of a route window read that was just committed.
 *
 * A deferred route read publishes no projection itself, so its commit site
 * publishes the read's own declaration (route + route generation + first/last
 * row) next to the rebase it commits. One writer for every Main window read
 * keeps the retained boundary describing the displayed route instead of the
 * route that happened to read last, so first-load assembly never inherits
 * another route's paging end and needs no later repair.
 */
const publishCommittedRouteWindowBoundary = (
  dispatch: (action: unknown) => unknown,
  topicId: string,
  route: string | null,
  responseWindow: FetchMessagesWindowMeta | null | undefined,
  routeGeneration?: number
): void => {
  if (!responseWindow) return
  try {
    dispatch(publishWindowBoundary({ topicId, route, routeGeneration, window: responseWindow }))
  } catch {
    // fail-closed: the projection commit already landed; the boundary record
    // stays at its previous value and is repaired by the next committed read.
  }
}
/**
 * Shared stable empty projections for the uncommitted window state. The
 * `?? []` fallback in `displayMessages`/`displayGroups` below would allocate
 * a fresh array on every render while `viewportState.window` is null, which
 * defeats the shallow prop comparison on `MessagesContent` (and the
 * grouped/render-plan memos inside it) even when nothing changed. These are
 * never mutated downstream (projection copies before reversing), so one
 * shared reference per shape is the honest empty value.
 */
const NO_DISPLAY_MESSAGES: Message[] = []
const NO_DISPLAY_GROUPS: MessageViewportGroup[] = []

interface MessagesContentProps {
  topic: Topic
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
  handleScrollPosition: () => void
  displayMessages: Message[]
  displayGroups: MessageViewportGroup[]
  /**
   * Route scope for the stable projection cache (`topicId::route`). A change
   * clears retained wrappers so a route switch never reuses another route's
   * projected entities; window trims evict through the bounded sweep.
   */
  viewportRouteKey: string
  /**
   * Displayed-route key (`topicId::route`) from the viewport controller: the
   * route the committed DOM belongs to. Group chrome co-commits with it
   * (never with the selected key alone). Optional: falls back to
   * `viewportRouteKey` on isolated mounts without a controller.
   */
  displayedRouteKey?: string
  /**
   * Displayed route (`controller.displayedRoute.route`, null = main) for the
   * committed window above. Fork-chrome relation inputs (children filter,
   * active path, taken) follow this, never the selected intent alone, so the
   * old window keeps its old dividers while a switch is pending. Optional:
   * falls back to the selected route on isolated mounts without a
   * controller. `activeBranchId` below stays the selected intent (target
   * loads, qualification, user actions).
   */
  displayedBranchId?: string | null
  /**
   * Window-commit co-committed target structure (same batch as its window).
   * Owned by the outer route pipeline; this projection only reads it.
   */
  committedChrome?: CommittedChromeProjection | null
  contextBoundaryMessageId: string | null
  /**
   * Render-plan resident divider key mirror for the cold-start gate. The plan
   * is derived inside this presentation component; the outer bootstrap owner
   * reads the current key asynchronously after commit. Optional for isolated
   * mounts that render `MessagesContent` without a bootstrap session.
   */
  contextBoundaryDividerKeyRef?: { current: string | null }
  /** Explicit pending vs ready-none: true while the displayed route's closure is not accepted yet (no boundary shown, distinct from an authoritative ready null). */
  isContextBoundaryPending?: boolean
  isLoadingMore: boolean
  isLoadingNewer: boolean
  registerMessageElement: (messageId: string, element: HTMLElement | null) => void
  /**
   * Fork-divider route switch (divider-visual-anchor navigation, never bottom).
   * `branchId` null = parent/original route at the fork, non-null = child
   * branch. The topic stays fixed; only the active route changes.
   * `info` carries the clicked divider's stable identity
   * (anchor + parent) and its synchronously captured pixel offset relative to
   * `#messages` top — the reliable visual invariant for this switch.
   */
  onSelectRoute: (branchId: string | null, anchorMessageId: string, info?: DividerSwitchInfo) => void
  /** Genuine user input (touch/pointer) while a stabilizer may be active: declares the session only. */
  onStabilizerUserInput?: (e?: React.PointerEvent | React.TouchEvent | React.MouseEvent) => void
  /** Direction-confirmed wheel input (upward wheel at the exact oldest edge may page; rest declares only). */
  onStabilizerWheel?: (e: React.WheelEvent) => void
  /** Keyboard scroll pre-cancel (Arrow/PageUp/PageDown/Home/End/Space, inputs excluded). */
  onStabilizerKeyDown?: (e: React.KeyboardEvent) => void
  /** Atomic viewport transition phase (diagnostic `data-viewport-phase`; hidden while positioning). */
  viewportPhase: ViewportTransitionPhase
  /** Canonical explicit bottom navigation (independent back-to-bottom button). */
  onScrollToBottom: () => void
  /**
   * Authoritative newer completeness for the current projection
   * (`viewportState.window.hasMoreNewer`, validated Main `hasMoreAfter` +
   * bounded-trim derivation). Forwarded to the back-to-bottom button so a
   * historical window parked at scrollTop 0 with newer beyond stays visible.
   */
  hasMoreNewer?: boolean
  /**
   * The current display window provably reaches the true history head: Main
   * reported no older page for this route (`window.authoritativeHasMoreBefore
   * === false`). A head fork divider is authoritative only under this fact; when
   * an older page is unloaded (or the fact is unknown) the head is offscreen and
   * no head divider is emitted. Passed as a bare boolean so no new persistence
   * or authority state is introduced.
   */
  historyHeadLoaded?: boolean
  /**
   * Route-local fold browse entries owned by the conversation surface: a block
   * key (the user opened that summary) or a member message id (navigation asked
   * to reveal that row). Read-only here — the block reports toggles upward.
   */
  expandedFoldSectionIds: ReadonlySet<string>
  onToggleExpandFoldSection: (sectionId: string) => void
}

const MessagesContentInner: React.FC<MessagesContentProps> = ({
  topic,
  scrollContainerRef,
  handleScrollPosition,
  displayMessages,
  displayGroups,
  viewportRouteKey,
  displayedRouteKey,
  displayedBranchId,
  committedChrome,
  contextBoundaryMessageId,
  contextBoundaryDividerKeyRef,
  isContextBoundaryPending,
  isLoadingMore,
  isLoadingNewer,
  registerMessageElement,
  onSelectRoute,
  onStabilizerUserInput,
  onStabilizerWheel,
  onStabilizerKeyDown,
  viewportPhase,
  onScrollToBottom,
  hasMoreNewer,
  historyHeadLoaded,
  expandedFoldSectionIds,
  onToggleExpandFoldSection
}) => {
  const { t } = useTranslation()
  const dispatch = useAppDispatch()
  // Router navigate is read from the navigation context directly (tolerating
  // absence outside a Router, e.g. unit tests) instead of `useNavigate()`,
  // which throws without a Router provider. Reference-source navigation fails
  // closed when no router is present.
  const navigationContext = use(UNSAFE_NavigationContext) as unknown as {
    navigator?: { push: (to: string, state?: unknown) => void }
  } | null
  // Cross-topic history reference (Reference submenu): the active topic's
  // topic-level reference metadata + live titles of every chain source + the
  // router navigate used only to jump to the captured source endpoint.
  const historyReference = useAppSelector((state) => selectHistoryReferenceForTopic(state, topic.id))
  // Live source titles, keyed by source topic (one per materialized layer):
  // current Redux topics win so a rename reflects immediately, with each
  // layer's refreshed authoritative name as fallback.
  const referenceSourceNames = useAppSelector((state) => selectReferenceSourceNames(state, topic.id))

  const { isEnabled: isEditMode, selectedGroupIds, handleGroupClick, handleBlockSelect } = useEditMode()
  // Segment snapshot: entity-order `segmentsForTopic` (never the sortOrder
  // catalog). Read-only here — the hook's behavior is unchanged; the plan
  // builds local per-build indexes from this snapshot each render.
  const { segmentsForTopic } = useTopicSegments(topic.id)
  // Main route-qualified group entries for the DISPLAYED route (same source the
  // drawer lists): the ONLY mutation-authority input for flow chrome. A group
  // with no entry here gates fail-closed to read-only in TopicSegmentLine.
  // The value is the chat surface's ONE route-structure read, shared with the
  // drawer through ChatRouteStructureProvider — never a second scoped read.
  // Display follows the committed window's route, never the selected key
  // alone: while a route switch is pending the accepted list is intentionally
  // empty for navigation surfaces, and the accepted projection can also land
  // before the window commits. In either skew direction the old window keeps
  // its old structure (never blanked, never the other route's), and the new
  // structure appears in the same transaction as its window. Mutation
  // authority additionally requires `isChromeAuthorityCurrent`: a retained
  // entry qualifies its own (displayed) route and must never back a write
  // affordance for the selected route.
  const {
    segments: routeScopedSegments,
    routeKey: routeProjectionKey,
    isCurrent: isRouteProjectionCurrent
  } = useChatRouteStructure()
  // Window-commit co-commit (Goal A): the target route's structure published
  // by the provider owner in the SAME sync batch as its window commit (see
  // acceptCommittedStructure). The
  // first visible frame of a route switch already hosts the target structure;
  // the scoped hook later accepts the identical projection with no visible
  // change. Never cleared per switch: keys carry topic+route, so a stale entry
  // can never match another route's displayed key.
  const { segments: chromeSegments, isDisplayCurrent: isChromeAuthorityCurrent } = useRetainedRouteSegments(
    topic.id,
    routeProjectionKey,
    routeScopedSegments,
    isRouteProjectionCurrent,
    displayedRouteKey ?? viewportRouteKey,
    committedChrome ?? null
  )
  const routeSegmentsById = useMemo(
    () => new Map(chromeSegments.map((entry) => [entry.id, entry] as const)),
    [chromeSegments]
  )

  // Folded-block browse state is owned by the conversation surface (`Messages`)
  // so navigation reveal and the block itself read the SAME route-local state;
  // this component only consumes it.
  const activeBranchId = useAppSelector((state) => selectActiveBranchId(state, topic.id))
  /**
   * Folded-block selection gesture (edit mode).
   *
   * A folded block is ONE selectable object made of whole turns, and it is
   * selected through the edit-mode hook's OWN batch gesture, so the selection
   * bookkeeping that makes Shift work — anchor, focus, last index and the
   * selection-intent generation — is updated by the code that owns it. Plain /
   * Ctrl-toggle / Shift / Ctrl+Shift and the keyboard path all take this route.
   */
  const handleFoldSectionSelect = useCallback(
    (askIds: string[], modifiers: { isCtrl: boolean; isShift: boolean }) => {
      handleBlockSelect(askIds, modifiers)
    },
    [handleBlockSelect]
  )
  // Stable lookup for the folded blocks: which whole turns are selected now.
  const selectedTurnAskIds = useMemo(() => new Set(selectedGroupIds), [selectedGroupIds])
  // Unfold-write capability for folded blocks: every block member must be
  // mutable through the active route (per actual message id — never per
  // segment owner). Fail-closed with zero IPC calls; the Main guard stays
  // authoritative for the atomic turn-fold write.
  const routeCapability = useAppSelector((state) => selectRouteCapability(state, topic.id))
  const isUnfoldAllowedForMessageIds = useCallback(
    (messageIds: readonly string[]) => {
      if (messageIds.length === 0) return false
      try {
        requireIdsMutableForRoute(routeCapability, topic.id, [...messageIds])
        return true
      } catch {
        return false
      }
    },
    [routeCapability, topic.id]
  )
  useClipboardKeyboard()
  // Boundary-aware native selection: ordinary within-message selection is
  // preserved; cross-message native ranges are cleared. Edit-mode native
  // text-selection suppression is owned by the interactive turn itself
  // (EditTurn), not by this list-level guard, so the list never forbids
  // selection across its whole subtree (segment chrome/rename field and
  // ordinary controls keep native selection).
  useCrossMessageSelectionGuard()

  // Displayed route for fork chrome: the committed window's route, never the
  // selected intent alone. `displayedBranchId` (the controller displayed
  // route) is null on main; only `undefined` (isolated mounts without a
  // controller) falls back to the selected route. While a route switch is
  // pending the selected key already advanced but the window — and its
  // dividers — still belong here, so every relation input below (children
  // filter, active path, taken) follows this. `activeBranchId` stays the
  // selected intent for target loads, qualification, and user actions.
  const displayBranchId = displayedBranchId !== undefined ? displayedBranchId : activeBranchId
  // Branch fork dividers for the displayed route: catalog for the logical
  // topic, breadcrumb path, and direct children across the addressed route
  // grouped by anchor. Sidebar stays flat logical topics.
  const displayBranchTree = useBranchTree(topic.id, displayBranchId)
  // Fork dividers of the displayed route, placed on the Main-authoritative
  // inheritance boundary (a resident message, or the history head of the
  // route whose fork inherits nothing). Pagination never promotes a divider
  // to the head: a boundary that is not loaded stays offscreen.
  const forkDividers = useMemo(
    () =>
      resolveForkDividers({
        displayMessageIds: new Set(displayMessages.map((m) => m.id)),
        childrenByAnchor: displayBranchTree.childrenByAnchor,
        activeBranchId: displayBranchId,
        activeRoutePath: displayBranchTree.path.map((b) => b.id),
        historyHeadLoaded
      }),
    [displayMessages, displayBranchTree.childrenByAnchor, displayBranchTree.path, displayBranchId, historyHeadLoaded]
  )
  const topicDisplayName = topic.name && topic.name.length > 0 ? topic.name : topic.id

  // Canonical viewport projection (S6.2a): displayGroups are precomputed
  // canonical groups (consecutive assistant messages sharing a non-empty askId
  // form one group; all other messages are singleton groups). Projection is
  // one-to-one (no cross-run merge/split), newest group first (projected list
  // order; the DOM render reverses once at the flow-node boundary), oldest
  // message first within each group, viewport-local indices
  // (0 = newest in displayMessages), and canonical keys (group.key) with
  // stable entity-derived Fragment keys.
  //
  // History isolation: the per-instance bounded cache reuses the previous
  // projected wrapper for referentially identical canonical entities whose
  // render-relevant position (newest or not) is unchanged, so an append or a
  // new stub only invalidates the brand-new group plus the former-newest
  // marker hand-off. Unchanged history groups keep referential identity down
  // to the memoized MessageGroup/MessageItem boundaries below.
  const projectionCacheRef = useRef<ReturnType<typeof createViewportProjectionCache> | null>(null)
  if (!projectionCacheRef.current) {
    projectionCacheRef.current = createViewportProjectionCache()
  }
  const groupedMessages = useMemo(() => {
    const cache = projectionCacheRef.current as ReturnType<typeof createViewportProjectionCache>
    const result = cache.project(displayMessages, displayGroups, viewportRouteKey)
    return result
  }, [displayGroups, displayMessages, viewportRouteKey])

  // Sixth-slice render plan: one local per-render derivation (no cross-update
  // cache, no stored old entities) precomputes group identity, message
  // id→group position, segment attribution/first/last, and the
  // selected/live/segment/layer tags. Segments, layers, the context divider
  // key, and reference placements all resolve from those rows; the flow
  // builder consumes them without re-deriving identities, per-group segment
  // scans, or divider id rescans. S3.3 merge semantics preserved: stable
  // render layers — edit-mode segmentation runs first, each segment is then
  // classified live/history, then contiguous runs of the same kind are merged
  // into layer runs. Selection segments are never split at a history/live
  // boundary; a mixed segment is live if any group is live. The legacy key is
  // retained for divider semantics while stable entity-derived keys are used
  // for React reconciliation (LOCK-S3.3-007).
  const renderPlan = useMemo(
    () =>
      buildMessageRenderPlan({
        groupedMessages,
        isEditMode,
        selectedGroupIds,
        segmentsForTopic,
        contextBoundaryMessageId,
        reference: historyReference,
        targetTopicId: topic.id
      }),
    [
      groupedMessages,
      isEditMode,
      selectedGroupIds,
      segmentsForTopic,
      contextBoundaryMessageId,
      historyReference,
      topic.id
    ]
  )

  // Mirror the plan's resident-divider decision for the outer cold-start
  // gate. The divider row is produced from this key below, so pairing the key
  // with the committed DOM node is more precise than either signal alone.
  if (contextBoundaryDividerKeyRef) {
    contextBoundaryDividerKeyRef.current = renderPlan.contextDividerGroupKey
  }

  // The plan also carries the history-reference placements (one per
  // materialized relation layer) and the context-window legacy group key —
  // consumed by the flow builder through the plan, never re-derived here.

  // Jump to the captured source endpoint of the clicked divider's OWN relation
  // (each chain layer navigates to its own source topic, branch and anchor).
  const onNavigateReferenceSource = useCallback(
    (reference: HistoryReferenceMeta) => {
      if (reference.status !== 'available') return
      const navigator = navigationContext?.navigator
      if (!navigator) return
      // Retain the captured source branch + exact stable anchor: select the
      // captured route on the source topic BEFORE navigating so the
      // topic-default active branch never wins, then navigate the stable ID
      // cross-topic.
      dispatch(activeBranchSet({ topicId: reference.sourceTopicId, branchId: reference.sourceBranchId }))
      const navigateCompat = ((to: string, opts?: { state?: unknown }) =>
        navigator.push(to, opts?.state)) as Parameters<typeof locateToMessageTarget>[0]
      void locateToMessageTarget(navigateCompat, {
        topicId: reference.sourceTopicId,
        messageId: reference.anchorMessageId
      })
    },
    [dispatch, navigationContext]
  )

  /**
   * Mounted message flow as ONE memoized element tree.
   *
   * `buildMessageFlowNodesFromPlan` and `renderEditFlowNodes` are pure over
   * their inputs, so identical inputs must yield identical nodes: an unrelated
   * re-render of this surface — viewport phase, the two loading indicators,
   * the pending-vs-ready context visual, or parent identity churn — then keeps
   * the SAME element objects and skips rebuilding every flow node and the
   * whole group-chrome composition.
   *
   * The dependency list is the exact closure: the render plan, the divider
   * inputs (fork dividers and the displayed branch structure), the topic and
   * displayed-route identities, every render callback, and all chrome/edit/
   * context values plus the translation function. Nothing viewport- or
   * loading-shaped appears: none of it reaches these nodes, so listing it
   * would only defeat the memo.
   */
  const flowContent = useMemo(() => {
    // Mounted message flow in newest→oldest render order: turn bodies and
    // independent boundary nodes as siblings. Turn runs are grouped
    // downstream in renderEditFlowNodes with boundary flush, so a boundary
    // always splits turns (even same askId) and stays outside turn click
    // capture — liveness stays on the child body nodes.
    // Flow-node construction (group order, fork/context placement, stable
    // identity, askIds, selection, layer identity) is the production builder
    // in messageFlowNodes; only the React pixels are supplied here. The plan
    // supplies precomputed per-group facts — no per-render re-derivation.
    const nodes = buildMessageFlowNodesFromPlan(renderPlan, {
      forkDividers,
      branchPath: displayBranchTree.path,
      branches: displayBranchTree.branches,
      topicDisplayName,
      renderForkBoundary: ({ anchorMessageId, taken, children, parentBranchId, parentLabel, placement }) => (
        <ForkDivider
          topicId={topic.id}
          anchorMessageId={anchorMessageId}
          taken={taken}
          children={children}
          parentBranchId={parentBranchId}
          parentLabel={parentLabel}
          activeBranchId={activeBranchId}
          placement={placement}
          onSelectRoute={onSelectRoute}
        />
      ),
      renderBody: ({ kind, stableGroupId, layerRunId, groupMessages }) => {
        // Folded groups: their member bodies leave the mounted flow entirely
        // (no placeholder row, no extra padding/margin). The run keeps its
        // entries, so the segment chrome still renders the collapsed label —
        // as out-of-flow paint at the seam of this now zero-height run.
        //
        // The exit/enter motion is presentation-only: the authority fold flag
        // already excludes (or restores) the members for the next request, so
        // keeping the body on screen for the fade/space motion can never put a
        // hidden row back into the context. A group whose membership is only
        // partially folded keeps the ordinary instant filter (the motion is
        // defined for a whole group body, never a partial run).
        //
        // A CLOSING body is presentation-only and must not leak into anything
        // durable: it is inert (see SegmentFoldTransition), it receives the
        // registry channel that owns no anchor (the identity change makes
        // MessageGroup's own effect cleanup unregister the ids it registered
        // while the body was live), and it offers no click/selection target.
        // Opening keeps the live channel: the authority already restored the
        // members, so the returning body is a real reading/selection target
        // from the first frame of the enter motion.
        //
        // No reserved tail slot exists any more: every group — the flow
        // terminal one included — owns a normal-flow slot row in both
        // presentation states (zero-height expanded sharing the first
        // message's band, its own 32px row collapsed; see TopicSegmentLine),
        // so a collapsed group
        // simply settles its BODY content to zero height below that row. The
        // collapsed label therefore always stays inside the scrollport without
        // opening a blank band, and no flow-order/window fact is needed here.
        if (groupMessages.length === 0) return null
        return (
          <div
            style={{ position: 'relative' }}
            data-layer-kind={kind}
            data-stable-group-id={stableGroupId}
            data-layer-run-id={layerRunId}>
            <MessageGroup
              messages={groupMessages}
              topic={topic}
              registerMessageElement={registerMessageElement}
              isEditMode={isEditMode}
              onGroupClick={handleGroupClick}
            />
          </div>
        )
      },
      renderContextBoundary: (legacyKey) => (
        <ContextWindowDivider data-context-boundary data-testid="context-boundary" data-context-legacy-key={legacyKey}>
          <ContextWindowDividerLine />
          <ContextWindowDividerText>{t('chat.context_window_start')}</ContextWindowDividerText>
          <ContextWindowDividerLine />
        </ContextWindowDivider>
      ),
      renderReferenceDivider: ({ reference, targetTopicId }) => (
        <ReferenceDivider
          reference={reference}
          targetTopicId={targetTopicId}
          sourceName={referenceSourceNames[reference.sourceTopicId] ?? reference.sourceName}
          onNavigateSource={() => onNavigateReferenceSource(reference)}
        />
      )
    })

    // Turn runs group adjacent mounted bodies of one Q&A turn under a
    // single interaction container with boundary flush; selected
    // contiguous ranges keep one atomic outline that wraps interior
    // boundaries — see renderEditFlowNodes. Segment chrome (vertical rule +
    // label) is group/segment identity, not turn content, so it renders on
    // the run chrome host as a sibling of the interactive turn.
    // The group presentation registry is created ABOVE the run/selection
    // composition: one manager (one shared ResizeObserver) owns every mounted
    // group's measured rail span, so the composition below stays a pure
    // projection (no per-run chrome, no per-run observer).
    return (
      <SegmentGroupPresentationProvider>
        {renderEditFlowNodes({
          nodes,
          isEditMode,
          onTurnClick: handleGroupClick,
          // ONE invocation per mounted group: the group's own boundary/rail
          // owner, rendered inside its elected header run host.
          // Display/authority split: the elected header row always mounts from
          // the displayed route's structure, but the header's mutation affordance
          // is live only when that structure is the selected route's accepted
          // projection. Otherwise the header renders read-only (fail-closed) —
          // a retained entry qualifies its own route, never the selected one.
          renderSegmentChrome: ({ segment, routeSegment, firstMounted, lastMounted, messageCount, turnCount }) => (
            <TopicSegmentLine
              segment={segment}
              routeSegment={resolveChromeAuthoritySegment(routeSegment, isChromeAuthorityCurrent)}
              isFirst={firstMounted}
              isLast={lastMounted}
              messageCount={messageCount}
              turnCount={turnCount}
            />
          ),
          routeSegmentsById,
          topicId: topic.id,
          expandedFoldSectionIds,
          onToggleExpandFoldSection,
          selectedTurnAskIds,
          onSelectFoldSection: handleFoldSectionSelect,
          isUnfoldAllowedForMessageIds
        })}
      </SegmentGroupPresentationProvider>
    )
  }, [
    activeBranchId,
    displayBranchTree.branches,
    displayBranchTree.path,
    expandedFoldSectionIds,
    forkDividers,
    handleFoldSectionSelect,
    handleGroupClick,
    isChromeAuthorityCurrent,
    isEditMode,
    isUnfoldAllowedForMessageIds,
    onNavigateReferenceSource,
    onSelectRoute,
    onToggleExpandFoldSection,
    referenceSourceNames,
    registerMessageElement,
    renderPlan,
    routeSegmentsById,
    selectedTurnAskIds,
    t,
    topic,
    topicDisplayName
  ])

  return (
    <MessagesWrapper>
      {isEditMode && (
        <EditModeActionBarHost>
          <EditModeActionBar />
        </EditModeActionBarHost>
      )}
      <MessagesContainer
        id="messages"
        className="messages-container"
        data-context-pending={isContextBoundaryPending ? 'true' : undefined}
        data-viewport-phase={viewportPhase}
        // Keyboard-focusable scroll host in normal mode: ordinary click/tab navigation reaches
        // the container so native PageUp/PageDown page #messages directly. Edit mode keeps it
        // programmatically focusable as the stable message-selection focus target.
        // No autofocus or custom scroll arithmetic — the existing container-scoped key handler observes native keys.
        tabIndex={isEditMode ? -1 : 0}
        // In edit mode this scroll host is the functional message-selection focus
        // landing (a real selection gesture hands focus here). The keyboard-default
        // policy keeps this landing instead of pointer-releasing it to the composer.
        {...{ [MESSAGE_SELECTION_ROOT_ATTRIBUTE]: isEditMode ? 'true' : undefined }}
        ref={scrollContainerRef}
        onScroll={handleScrollPosition}
        onWheel={onStabilizerWheel}
        onTouchStart={onStabilizerUserInput}
        onPointerDown={onStabilizerUserInput}
        onKeyDown={onStabilizerKeyDown}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            // Normal flow: DOM order equals visual order (oldest at the top,
            // newest at the bottom). The flow starts at the top of the scroll
            // host with its ordinary margins — there is no auto block-start
            // margin pushing a short flow to the host's end, so a new or short
            // conversation reads top-down from the first message instead of
            // being dropped to the bottom of an empty scrollport. The host
            // still takes the available height and owns the overflow, so long
            // content scrolls exactly as before. That replaces both the
            // previous reversed direction and the device-pixel `calc-size`
            // rounding wrapper: growing downward from a stable top needs no
            // fractional-zoom rounding hack.
            flexShrink: 0
          }}>
          {/* App-owned browse paging: this wrapper is layout-only (no chrome,
          no observation). Both edges are evaluated from live container
          geometry + committed viewport state on genuine user scroll/input
          (maybePageAtEdge) — never library latch events. */}
          <div data-older-paging="app-owned" style={{ overflow: 'visible' }}>
            <MessageContextMenu topicId={topic.id}>
              <ScrollContainer>
                {isLoadingMore && (
                  <LoaderContainer>
                    <LoadingIcon color="var(--color-text-2)" />
                  </LoaderContainer>
                )}
                {flowContent}
                {isLoadingNewer && (
                  <LoaderContainer>
                    <LoadingIcon color="var(--color-text-2)" />
                  </LoaderContainer>
                )}
              </ScrollContainer>
            </MessageContextMenu>
          </div>
        </div>
      </MessagesContainer>
      <BackToBottomButton
        onScrollToBottom={onScrollToBottom}
        containerRef={scrollContainerRef}
        hasMoreNewer={hasMoreNewer}
      />
    </MessagesWrapper>
  )
}

/**
 * Shallow prop memo: every parent-driven flow input arrives as a prop
 * (window lists, route keys, boundary/pending scalars, callbacks), so a
 * parent re-render with unchanged semantics — e.g. a new `sharedContextInfo`
 * identity whose boundary/anchor/pending scalars are identical — bails out
 * before the flow memo rebuilds the nodes. Flow inputs owned inside (edit
 * mode, branch tree, segments, reference, route capability) re-render from
 * their own subscriptions, never through this memo, so real-time updates and
 * the viewport/Main-authority governance are unaffected — and a re-render of
 * that kind still rebuilds nothing while its own inputs are unchanged.
 *
 * Exported as a focused test entry: the flow memo is observable only at this
 * boundary, because a prop the mounted `Messages` shell derives internally
 * (loading indicators, viewport phase) cannot be driven from outside it.
 */
export const MessagesContent: React.FC<MessagesContentProps> = memo(MessagesContentInner)

const Messages = ({
  ref,
  assistant,
  topic,
  setActiveTopic,
  onComponentUpdate,
  onFirstUpdate,
  sharedContextInfo,
  onReadingAnchor
}: MessagesProps & { ref?: React.RefObject<MessagesHandle | null> }) => {
  // Active route of this logical topic (null = main route). Switching
  // branches never changes the active topic, sidebar selection, or topic
  // ordering — only this route plus the loaded/viewport projection.
  // Declared before the scroll hook so the route-keyed snapshot key can
  // include it.
  const activeBranchId = useAppSelector((state) => selectActiveBranchId(state, topic.id))
  // Surface-owned structure: the committed window snapshot and its single
  // write entry live in ChatRouteStructureProvider, shared with the drawer.
  const { committedChrome, acceptCommittedStructure } = useChatRouteStructure()

  // One-shot deletion-fallback intent (branch subtree removal with active
  // fallback). Consumed exactly once by the deletion effect below with an
  // explicit `latest` reload; never the generic snapshot-around path.
  const deletionFallbackIntent = useAppSelector((state) => selectDeletionFallbackIntent(state, topic.id))
  // Single route viewport transition controller: component-scoped via the
  // conversation-surface provider (Chat), with a per-instance fallback so
  // isolated tests render without a provider. The controller SOLELY owns the
  // route transition epoch, intent, phase, programmatic ownership
  // (released exactly once), displayed-route provenance, and the active
  // visual anchor. Redux still owns only the SELECTED activeBranch;
  // messageViewportReducer still owns projection/window.
  const viewportCtx = useOptionalRouteViewport()
  const [, setLocalViewportVersion] = useState(0)
  const [localConnectionGeneration, setLocalConnectionGeneration] = useState(0)
  // Bumped when an authoritative history-reference invalidation arrives for
  // the active topic; the route effect depends on it and re-reads the window
  // with the existing viewport-intent-preserving external-invalidation path.
  const [referenceRefreshToken, setReferenceRefreshToken] = useState(0)
  const localControllerRef = useRef<RouteViewportController | null>(null)
  if (!localControllerRef.current && !viewportCtx) {
    localControllerRef.current = new RouteViewportController({ topicId: topic.id, route: activeBranchId })
  }
  const controller = viewportCtx?.controller ?? (localControllerRef.current as RouteViewportController)
  // Live context ref: adapter callbacks below read the CURRENT context at
  // call time under stable useCallback identities, so controller progress
  // notifies never recreate them — otherwise the route effect would re-run
  // mid-transition on every notify, open duplicate sessions, and ping-pong
  // epochs. The route effect runs on selected/topic change plus the explicit
  // reconnect connection-generation trigger; in-transition notifies only
  // re-render visuals/keeper (never restore: stable-clean/owned guards plus
  // no version dep).
  const viewportCtxRef = useRef(viewportCtx)
  viewportCtxRef.current = viewportCtx
  const notifyViewport = useCallback(() => {
    const live = viewportCtxRef.current
    if (live) {
      live.notifyChanged()
      return
    }
    setLocalViewportVersion((v) => v + 1)
  }, [])
  // Local fallback lifetime (isolated tests without a provider): the provider
  // owns attach/detach when present; this mirrors the resource lifetime only
  // for the fallback controller (single increment per mount, detach arms on
  // unmount). Ordinary local progress notifies above, never this signal.
  useEffect(() => {
    setLocalConnectionGeneration((g) => g + 1)
    return () => {
      try {
        localControllerRef.current?.detach()
      } catch {}
    }
  }, [])
  // Local suppression for imperative programmatic scrolls that are NOT route
  // transitions (e.g. new-branch landing bottom snap): while set, ordinary
  // scroll capture is dropped so the snap is never recorded as a user scroll.
  const suppressUserWriteRef = useRef(false)
  const viewportPhaseAttr =
    viewportCtx?.viewportPhaseAttr ??
    viewportPhaseAttrFor(
      controller.currentPhase,
      controller.currentIntent?.kind ?? null,
      controller.isActivationSession,
      controller.isActivationRequired,
      controller.isRetainedContinuation
    )
  // Explicit reconnect-activation trigger: the provider lifetime setup bumps
  // the connection generation on every Activity attach (local fallback bumps
  // once per mount above). The single TOP pipeline below depends ONLY on this
  // connection signal (plus selected topic/route) so a same-selected-route
  // reconnect retriggers the guarded own-target restore in the SAME effect
  // that loads it (never a second pipeline, never a loop: owned same-target
  // beyond-fetch-hold + stable-clean guards return). Ordinary controller
  // progress notifies (version) only re-render visuals/keeper, never restore.
  const viewportConnectionGeneration = viewportCtx?.connectionGeneration ?? localConnectionGeneration
  // Displayed-route key for group-chrome co-commit: the route the committed DOM
  // belongs to (`controller.displayedRoute`), read live per render like
  // `viewportPhaseAttr` above. Same `topicId::route` shape as
  // `viewportRouteKey` (selected intent). Falls back to the selected key when
  // the controller is unavailable (isolated mounts), which preserves the
  // previous selected-key behavior there.
  let displayedRouteKeyForChrome = `${topic.id}::${activeBranchId ?? 'main'}`
  try {
    const displayed = controller.displayedRoute
    if (displayed && typeof displayed.topicId === 'string' && displayed.topicId.length > 0) {
      displayedRouteKeyForChrome = `${displayed.topicId}::${displayed.route ?? 'main'}`
    }
  } catch {
    // Fallback above stands: fail-closed, never an invented route.
  }
  // Displayed route for fork chrome: the same `controller.displayedRoute`
  // provenance as the key above, as a branch id (null = main). Fork-divider
  // relation inputs follow this, never the selected intent alone, so the old
  // window keeps its old dividers while a switch is pending. Topic-guarded:
  // a displayed route of another topic never addresses this topic's tree.
  let displayedBranchIdForChrome: string | null = activeBranchId
  try {
    const displayed = controller.displayedRoute
    if (displayed && displayed.topicId === topic.id) {
      displayedBranchIdForChrome = displayed.route ?? null
    }
  } catch {
    // Fallback above stands: fail-closed, never an invented route.
  }
  // Accepted display frame: the single visual truth for the committed route.
  // `selectedFrameKey` is the Redux intent (target while a switch is in
  // flight); `displayedRouteKeyForChrome` above is the committed DOM's route.
  // The frame resolves the context visual (boundary/anchor/pending) for the
  // displayed route and retains it while the target loads, so the old window
  // never blanks or borrows the target's boundary. The persisted anchor of
  // the displayed route rejects stale retained visuals (deletion transfer,
  // branch inheritance, A→B→A revisits). Requests, token counts and
  // permissions keep using the selected authority and never read this frame.
  const selectedFrameKey = displayFrameKey(topic.id, activeBranchId ?? null)
  let persistedAnchorForDisplayedFrame: string | null = null
  try {
    const displayed = controller.displayedRoute
    if (displayed && displayed.topicId === topic.id) {
      const anchorRouteKey = anchorKeyForRoute(displayed.topicId, displayed.route ?? null)
      const persisted = getAssistantSettings(assistant).contextWindowAnchor?.[anchorRouteKey] as
        | { kind?: unknown; groupKey?: unknown }
        | undefined
      persistedAnchorForDisplayedFrame =
        persisted?.kind === 'active' && typeof persisted.groupKey === 'string' ? persisted.groupKey : null
    }
  } catch {
    persistedAnchorForDisplayedFrame = null
  }
  // Route-local fold browse state: owned by the conversation surface, reset on
  // the ACCEPTED display route change (never the selected intent alone), so an
  // expansion is never cleared from under the still-visible old window.
  const { expandedFoldSectionIds, toggleExpandFoldSection: handleToggleExpandFoldSection } =
    useRouteLocalFoldBrowse(displayedRouteKeyForChrome)
  // Route-keyed scroll snapshots: each branch route keeps its own browsing
  // position under `topic-<id>::<branch|main>`. User scrolls are adopted
  // SOLELY via the atomic `controller.userTakeover()` in `handleScroll`
  // below (single writer → `commitSnapshotForRoute` with the returned key).
  // The hook keeps only explicit non-scroll duties (saved reads, topic-change
  // save, capture); its throttled scroll writer is never called for route
  // viewports (no double write with the takeover path).
  // Live visible-visual anchor-row getter for viewport-top captures (stable
  // identity across renders; the implementation is assigned below once the
  // projection + registry refs exist). All captureSnapshot paths (hook,
  // keeper capturer, precommit, divider fallback, newer-load anchor) resolve
  // through the exact ordered core from these cached visible visual rows —
  // one canonical index, never a per-capture selector scan.
  const getOrderedAnchorRowsRef = useRef<() => readonly HTMLElement[]>(() => [])
  const {
    containerRef: scrollContainerRef,
    getSavedPosition,
    getSnapshotForRoute,
    savePosition,
    captureSnapshot
  } = useScrollPosition(`topic-${topic.id}::${activeBranchId ?? 'main'}`, {
    canWrite: () => {
      if (suppressUserWriteRef.current) return false
      // Explicit-save gate only (topic change / navigation persist): selected
      // must equal displayed and the controller must be unowned-clean, so no
      // key-change/stale-DOM gap can persist under the incoming key.
      const displayed = controller.displayedRoute
      if (displayed.topicId !== topic.id || displayed.route !== activeBranchId) return false
      return controller.canAcceptUserScrollWrite()
    },
    getOrderedRows: () => getOrderedAnchorRowsRef.current()
  })
  const getLegacyMainSavedPosition = useCallback(() => {
    try {
      // Coordinate-space gate (shared hook normalizer): a legacy topic-only
      // record predates the normal-flow conversion, so foreign numbers are
      // dropped (anchorless absent → downstream bottom/latest default) while
      // the stable anchor, intra-row offset, and bottom classification survive.
      return normalizeSaved(window.keyv.get(`scroll:topic-${topic.id}`))
    } catch {
      // fail-closed: no legacy fallback
      return null
    }
  }, [topic.id])
  const [viewportState, reduceViewport] = useReducer(messageViewportReducer, null, createMessageViewportState)
  const displayMessages = useMemo(
    () => viewportState.window?.displayMessages ?? NO_DISPLAY_MESSAGES,
    [viewportState.window]
  )
  const displayGroups = useMemo(() => viewportState.window?.displayGroups ?? NO_DISPLAY_GROUPS, [viewportState.window])
  const hasMoreNewer = viewportState.window?.hasMoreNewer ?? false
  // History-edge fact for head fork dividers: the displayed window provably
  // contains the true history head only when Main reported no older page AND the
  // display itself has no resident older page left to show. A newest-capacity
  // window omits resident older groups locally, so Main's exhausted edge alone
  // would promote the head fork above rows that really precede it. Unknown (fact
  // absent) counts as unknown, never as a head.
  const historyHeadLoaded = isHistoryHeadLoaded(viewportState.window)
  const isLoadingMore = viewportState.loading.older
  const isLoadingNewer = viewportState.loading.newer

  const { addTopic, updateAssistantSettings } = useAssistant(assistant.id)
  const { t } = useTranslation()
  const dispatch = useAppDispatch()
  // Bounded loaded projection: resident topic only. The `?? []` fallback is
  // memoized so viewport effects keep a stable identity while non-resident
  // (`undefined` stays at the API boundary).
  const loadedMessages = useLoadedTopicMessages(topic.id)
  const messages = useMemo(() => (loadedMessages ?? []) as Message[], [loadedMessages])
  // The route pipeline consumes the same topic-scoped Main receipt that the
  // content projection uses for reference dividers.
  const historyReference = useAppSelector((state) => selectHistoryReferenceForTopic(state, topic.id))
  const isTopicReadBusy = useAppSelector((state) => selectIsTopicWindowReadBusy(state, topic.id))
  const { displayCount, createTopicBranchByAnchor, createBranch, createReferencedTopicByAnchor } =
    useMessageOperations(topic)
  const { selectAnswer } = useMessageActionController()
  const { setTimeoutTimer, clearTimeoutTimer } = useTimer()

  const { isMultiSelectMode, handleSelectMessage } = useChatContext(topic)

  const messageElements = useRef<Map<string, HTMLElement>>(new Map())
  const messagesRef = useRef<Message[]>(messages)
  const previousMessagesRef = useRef<Message[]>(messages)
  // Live current-topic ref: assigned during render so async `isStale` guards
  // always read the current topic, never a closure-fixed `topic.id`.
  const topicIdRef = useRef(topic.id)
  topicIdRef.current = topic.id
  // Live active-route ref: pagination and navigation window reads address
  // the current route (topic + branch), never a closure-fixed branch.
  const routeRef = useRef<string | null>(activeBranchId)
  routeRef.current = activeBranchId
  // Route loaded into the viewport projection (mirrors activeBranchId for
  // locally initiated switches; diverges when the route changes externally —
  // branch deleted elsewhere, delete-fallback, catalog prune).
  const loadedRouteRef = useRef(initLoadedRouteState(activeBranchId))
  // Topic transitions own the projection reset (useTopicTransition); rebase
  // the loaded-route marker so a stale route from the previous topic never
  // triggers an invalidation reload for the new topic.
  const lastTopicForRouteRef = useRef(topic.id)
  // Displayed-route provenance is owned SOLELY by the controller (which route
  // the current committed DOM/window belongs to). Selected route is Redux
  // intent (`activeBranchId`/`routeRef`); the displayed route advances only
  // when the target is positioned and visible. Outgoing saves always write
  // under the DISPLAYED key, never the incoming selected route while old DOM
  // remains. During the incoming fetch the outgoing viewport stays visible;
  // controller ownership suppresses any write under the incoming identity.
  if (lastTopicForRouteRef.current !== topic.id) {
    lastTopicForRouteRef.current = topic.id
    loadedRouteRef.current = claimLoadedRoute(activeBranchId)
    // A topic change is not a route transition: sync the displayed route when
    // no transition owns it (a no-op while a transition is in flight).
    controller.syncDisplayed({ topicId: topic.id, route: activeBranchId })
    notifyViewport()
  }
  // Live container capturer for the controller's outgoing freeze (scoped to
  // this instance; unregistered on unmount). Persistent stable anchoring runs
  // in the keeper below (scoped observers, no polling).
  useEffect(() => {
    const register = viewportCtxRef.current?.registerCapturer
    if (register) {
      const capturer = buildContainerCapturer(scrollContainerRef, () => getOrderedAnchorRowsRef.current())
      register(capturer)
      return () => register(null)
    }
    return undefined
    // Register once per mount: the capturer reads the live container at call
    // time, so context version bumps must not re-register (stable identity).
  }, [scrollContainerRef])
  // Persistent stable visual anchor maintainer (component-scoped keeper):
  // the keeper never takes over, never writes snapshots, never changes the
  // anchor — it only compensates `scrollTop` to hold the active anchor
  // offset. Messages calls `requestHold` for no-intent scrolls (visual
  // compensation only); the atomic `userTakeover` path stays sole writer.
  // Event-time source for the streaming auto-stop keeper decision. Filled in
  // below once the live viewport projection ref exists; the keeper reads it at
  // hold time, so no React state or per-token store subscription is involved.
  const autoStopSourceRef = useRef<{ getActiveReplyId: () => string | null }>({ getActiveReplyId: () => null })
  const anchorMaintainer = useStableVisualAnchor(scrollContainerRef, autoStopSourceRef)
  const anchorMaintainerRef = useRef(anchorMaintainer)
  anchorMaintainerRef.current = anchorMaintainer

  // Layout-settlement bridge for JS-driven same-route space changes (fold
  // browse motion): the provider exposes a stable `settleLayout` command and
  // this component — the keeper's owner — registers the only settler, which
  // forwards to the maintainer's own `requestHold`. Same-holder/same-owner
  // wiring as the capturer above: no notify, no version, no snapshot, no
  // phase. Unregisters on unmount; the provider keeps the last registration
  // across Activity hide/show (the closure only forwards to the live hold).
  useEffect(() => {
    const register = viewportCtxRef.current?.registerLayoutSettler
    if (typeof register !== 'function') return undefined
    const settler: ViewportLayoutSettler = (reason, op) => {
      try {
        anchorMaintainerRef.current.requestHold(reason, op)
      } catch {}
    }
    register(settler)
    return () => {
      try {
        register(null)
      } catch {}
    }
    // Register once per mount, like the capturer above: the settler reads the
    // live maintainer at call time, so context version bumps must not
    // re-register (stable identity).
  }, [scrollContainerRef])
  // Transactional anchor-sample bridge (F1): the keeper's layout-space hold needs
  // a TRUE pair — the row's viewport offset and the container's scrollTop from the
  // SAME instant. Only this component measures such a pair when it publishes a
  // stable anchor, so it hands the pair over instead of letting the keeper pair a
  // published offset with a later scrollTop (which would charge unknown user
  // movement to layout and rewind it). Purely additive: the keeper stays the sole
  // owner of the hold baseline and the controller stays the sole anchor owner.
  const publishAnchorSample = useCallback(
    (
      ref: { topicId: string; route: string | null },
      sample: { messageId: string | null; intraRowOffset: number | null | undefined; scrollTop: number }
    ): void => {
      try {
        const { messageId, intraRowOffset, scrollTop } = sample
        if (typeof messageId !== 'string' || messageId.length === 0) return
        if (typeof intraRowOffset !== 'number' || !Number.isFinite(intraRowOffset)) return
        if (!Number.isFinite(scrollTop)) return
        anchorMaintainerRef.current.publishAnchorSample({
          topicId: ref.topicId,
          route: ref.route,
          messageId,
          viewportOffset: intraRowOffset,
          scrollTop
        })
      } catch {
        // fail-closed: no sample is published, the keeper falls back to its own
        // observation (it then holds nothing rather than a fabricated delta)
      }
    },
    []
  )
  // Live translation ref so `navigate` stays stable across renders (production
  // `t` is stable; test mocks return a new closure per render).
  const tRef = useRef(t)
  tRef.current = t
  // Last-wins navigation epoch: each `navigate` call supersedes prior ones.
  const navigateEpochRef = useRef(0)
  const viewportStateRef = useRef(viewportState)
  // S6.1: per-topic last window cache for coverage checks (fail-closed, generation-owned)
  const windowCacheRef = useRef<Map<string, FetchMessagesWindowResponse>>(new Map())
  const viewportCommitWaiterRef = useRef(createViewportCommitWaiter<typeof viewportState>())
  useLayoutEffect(() => {
    viewportStateRef.current = viewportState
    viewportCommitWaiterRef.current.notify(viewportState)
  }, [viewportState])
  // Streaming auto-stop candidate: the last active assistant reply of the
  // DISPLAYED route's live projection. Event/hold-time only (same pattern as
  // `attemptStreamingPause`): no store subscription, no per-token rerender.
  // Route and provenance are checked through the controller, and the block
  // status comes from the live store at read time.
  const getActiveStreamingReplyId = useCallback((): string | null => {
    try {
      const displayed = controller.displayedRoute
      if (displayed.topicId !== topicIdRef.current || displayed.route !== routeRef.current) return null
      const list = viewportStateRef.current.window?.displayMessages
      if (!list || list.length === 0) return null
      const entities = (
        store.getState() as unknown as {
          messageBlocks?: { entities?: Record<string, { status?: unknown }> }
        }
      ).messageBlocks?.entities
      return findActiveStreamingReplyId(list, (blockId) => entities?.[blockId]?.status)
    } catch {
      return null
    }
  }, [controller])
  autoStopSourceRef.current.getActiveReplyId = getActiveStreamingReplyId
  // S6.1: clear per-topic window cache on topic change / generation reset
  useEffect(() => {
    windowCacheRef.current.clear()
  }, [topic.id, viewportState.topicGeneration])
  const savedRestoreHandledRef = useRef(false)
  const bootstrapPhaseRef = useRef<BootstrapPhase>('idle')
  // Cold-start default/latest lane: the only lane with no controller session
  // to hold fetch-hold. Its very first paint would otherwise be visible while
  // presentation facts are still unsettled. This mount-only state hides that
  // first reveal through the SAME bootstrap gate; runtime topic switches,
  // activation sessions and pending/restore lanes keep their own controller
  // phase and never use this override.
  const [bootstrapDefaultHidden, setBootstrapDefaultHidden] = useState(() => {
    if (bootstrapPhaseRef.current !== 'idle' || isTopicReadBusy) return false
    const pendingAtMount = getPendingNavigate()
    const savedAtMount = savedRestoreHandledRef.current ? null : getSavedPosition()
    const decision = resolveBootstrapDecision({
      phase: bootstrapPhaseRef.current,
      isTopicReadBusy,
      topicId: topic.id,
      pending: pendingAtMount,
      savedPosition: savedAtMount,
      savedRestoreHandled: savedRestoreHandledRef.current
    })
    return decision.action === 'done'
  })
  // One exact-target owner coordinates the pending bootstrap and its search event.
  // Runtime-only and controller-local: no persisted flag, global registry, or clock.
  const pendingNavigationOwnerRef = useRef<
    (PendingNavigationOwner & { transitionEpoch: number; sessionEpoch?: number }) | null
  >(null)
  // S3.1 Blocker 4 correction: onFirstUpdateFiredRef must be declared before
  // useTopicTransition so the resetOnFirstUpdate callback can reference it.
  const onFirstUpdateFiredRef = useRef(false)

  // S3.1 Blocker 1 correction: viewportDispatch must be declared before
  // useTopicTransition consumes it, avoiding TDZ (temporal dead zone).
  const viewportDispatch = reduceViewport

  // S3.1: transition epoch — incremented on every topic transition (including
  // A→B→A revisits) so async completion guards can reject stale callbacks even
  // when the same topic ID reappears. A closure-captured topic.id guard alone
  // fails for A→B→A because the old closure's topic.id matches the revisited
  // topic.id.
  const transitionEpochRef = useRef(0)

  // Route transition truth lives SOLELY in `controller` (epoch, intent,
  // phase, ownership, displayed route, visual anchor). Validity is topic +
  // route + mounted + controller epoch still current — NEVER
  // `canHandleUserViewportScroll` (the anchoring token closes that gate by
  // design and would self-cancel). Genuine user input declares pending via
  // `controller.declareUserIntent()` and the scroll itself is adopted once via
  // `controller.userTakeover()`; programmatic compensation writes are
  // recognized by the stable-anchor keeper, never by timestamp windows.
  // Synchronous ordinary-page ownership guard, shared by BOTH pagination
  // directions: mirrors `loading[<direction>]` without the render-commit lag, so
  // two user-edge events landing in the same tick (wheel declare + its scroll,
  // key auto-repeat) start exactly one fetch. One lease instance covers the
  // single ordinary page read at a time (older or newer), because the accepted
  // window is derived from the committed window state whose mirror commits one
  // render later. The guard is a TOKEN-SCOPED lease, not a boolean: a
  // superseded/cancelled attempt can only release the ownership it still holds,
  // so a stale continuation can never free the lease of the attempt that
  // replaced it (which would let a third read start concurrently). Claimed on
  // start, ownership-released on every finish/cancel below, force-released by
  // the teardown/invalidation sites (unmount, deletion, topic transition,
  // cancel-all). Never a queue: an edge event arriving while busy follows the
  // committed state (guarded out here) instead of recording a second copy of
  // scroll intent — and the very next edge event starts the next page.
  // Frame-ordered ordinary publication (older user edge only): holds ONE queued
  // publication frame per opted-in attempt. It owns no page lifecycle — the
  // attempt keeps `loading`/lease/token — and is cancelled by `cancelActiveLoads`
  // (unmount, route change, deletion fallback) so a cancelled attempt can never
  // publish its response after the wait.
  const paginationFrameWaitRef = useRef(createPaginationFrameWait())
  const paginationFetchLeaseRef = useRef(createPaginationFetchLease())
  const unmountedRef = useRef(false)
  // Cold-start reveal gate facts are read by async bootstrap continuations,
  // so the live contextInfoService state is mirrored during render (a ref,
  // never a captured render closure that would go stale while the gate waits).
  // The divider key is computed inside MessagesContent *after* this render, so
  // it has its own live ref and is read directly by the fact source below.
  const bootstrapContextDividerKeyRef = useRef<string | null>(null)
  const bootstrapPresentationRef = useRef({
    topicId: topic.id,
    contextClosureDetermined: sharedContextInfo.closureDetermined === true,
    contextBoundaryMessageId: sharedContextInfo.boundaryMessageId ?? null,
    contextAnchorGroupKey: sharedContextInfo.anchorGroupKey ?? null,
    contextHasMessages: messages.length > 0
  })
  // In-flight top fetch pipeline marker (same-session duplicate-run guard).
  const routeFetchEpochRef = useRef<number | null>(null)
  // Authoritative Main→renderer history-reference invalidation: a SOURCE topic
  // that this target references changed (rename/mutation/delete/restore). For
  // the ACTIVE target only, mark the loaded route + DOM provenance stale and
  // bump the refresh token so the existing route effect re-reads the window
  // with its viewport-intent-preserving external-invalidation path (no new
  // lifecycle subsystem). Non-active targets converge on next activation
  // (pull), so a missed push is harmless.
  useEffect(() => {
    const subscribe = window.api?.chatDb?.onHistoryReferenceInvalidated
    if (typeof subscribe !== 'function') return
    const unsubscribe = subscribe((event) => {
      try {
        if (!event || !Array.isArray(event.targetTopicIds)) return
        const activeTopicId = topicIdRef.current
        if (!activeTopicId || !event.targetTopicIds.includes(activeTopicId)) return
        loadedRouteRef.current = markLoadedRouteFailed(routeRef.current)
        try {
          controller.markRenderedUnknown()
        } catch {
          // fail-closed: the reload below still republishes capability/metadata
        }
        routeFetchEpochRef.current = null
        setReferenceRefreshToken((n) => n + 1)
      } catch {
        // fail-closed: metadata still refreshes on the next activation
      }
    })
    return unsubscribe
  }, [controller])
  // First-position plan payload for the pre-paint layout reveal. Single
  // writer (the arm helpers below), never decision truth: every reader
  // re-gates on `controller.isSessionCurrent(epoch)`. Cleared only after the
  // owning session committed or terminated.
  const transitionPlanRef = useRef<{
    topicId: string
    routeId: string | null
    epoch: number
    plan: ViewportFirstPositionPlan
    /** Pre-paint first-position outcome (`searching` = intermediate edge parking). */
    outcome: ViewportFirstPositionOutcome | null
  } | null>(null)
  // First-placement reactive delivery + placement ack (bounded repair for the
  // branch→main dirty terminal): `transitionPlanRef` is ref-only (never
  // render state), so a recommitted plan can stay invisible to the pre-paint
  // layout effect when the window object, visual attr, and controller
  // primitives are all unchanged (retained same-window reactivation), and a
  // mutable controller read in an async completion can race React's render
  // commit (refused-while-`positioning` stable commit terminates the live
  // plan before it ever places). Every `commitRouteWindowAtomic` therefore
  // bumps `planSeq` (render state → the layout effect re-runs and attempts
  // the plan exactly once via `outcome`) and arms a per-epoch placement ack
  // that the layout effect settles on attempt; async completions await the
  // ack instead of completing/failing before placement. Supersession,
  // teardown, and terminal paths settle the previous ack unobserved (stale
  // no-op, never hangs, never disturbs the newer transaction).
  const [planSeq, setPlanSeq] = useState(0)
  const planSeqRef = useRef(0)
  const planAckRef = useRef<{ epoch: number; resolve: (observed: boolean) => void; promise: Promise<boolean> } | null>(
    null
  )
  // Divider restore search progress (binding invariant): while the requested
  // divider/shared anchor is outside the resident window, the restore stays in
  // a restoring/searching state under the owning session. Only the
  // resident→aligned→quiet path may commit the target route's stable
  // snapshot; terminal paths release exactly once with NO commit, preserving
  // the pre-existing target snapshot. Epoch truth is the controller's;
  // `ownerEpoch` is re-gated on every step — stale completions can never
  // commit. The new arm re-establishes the progress below.
  const dividerProgressRef = useRef<{
    ownerEpoch: number
    topicId: string
    routeId: string | null
    dividerKey: string
    anchorMessageId: string
    parentOfDivider: string | null
    sharedMessageId: string | null
    sharedOffset: number | null
    wantOffset: number | null
    pagesDriven: number
    lastLoadFailed: boolean
    drivenWindowKey: string | null
  } | null>(null)
  // Divider-only visible incremental rebase pending compensation (fast path).
  // Set synchronously with the visible window commit; the layout effect below
  // applies the synchronous first compensation (divider → wantOffset, explicit
  // shared fallback → sharedOffset), then a bounded quiet sequence (≥1 rAF)
  // revalidates + residual-corrects before the ONE stable commit. Ownership +
  // anchoring token stay held throughout. Cleared only after a successful
  // commit or a deliberate same-session fallback/termination (never cleared
  // ahead of a failed commit). Supersede/unmount cancels the quiet frame.
  const dividerVisibleRef = useRef<{
    ownerEpoch: number
    topicId: string
    routeId: string | null
    dividerKey: string
    anchorMessageId: string
    parentOfDivider: string | null
    sharedMessageId: string | null
    sharedOffset: number | null
    wantOffset: number
    windowId: string
    quietArmed: boolean
  } | null>(null)
  // Bounded quiet-frame handle for the visible rebase (at most two frames:
  // first quiet recheck, plus one residual recheck when a second correction
  // is written). Never a timer/stabilizer loop. Cancelled on
  // supersede/unmount/termination so stale callbacks stay inert.
  const dividerVisibleRafRef = useRef<number | null>(null)
  const cancelDividerVisibleQuiet = useCallback(() => {
    const handle = dividerVisibleRafRef.current
    dividerVisibleRafRef.current = null
    if (handle !== null) {
      try {
        cancelAnimationFrame(handle)
      } catch {}
    }
  }, [])
  // Top-only visible incremental rebase pending compensation (fast path).
  // Set synchronously with the visible union commit; the layout effect below
  // applies the synchronous first compensation to the target route's own saved
  // offset (never the divider click offset), then a bounded quiet sequence
  // (≥1 rAF) revalidates + residual-corrects before the ONE identity-stable
  // snapshot commit (`commitDisplayedStableWithAnchor`). Ownership + anchoring
  // token stay held throughout under the same controller session. Cleared
  // only after a successful commit or a deliberate termination (never cleared
  // ahead of a failed commit). Supersede/unmount cancels the quiet frame.
  // Never touches the divider search progress: lost residency falls back
  // through the existing top hidden terminal (fail-visible, preserve
  // snapshot), never divider search semantics.
  const topVisibleRef = useRef<{
    ownerEpoch: number
    topicId: string
    routeId: string | null
    anchorMessageId: string
    wantOffset: number
    windowId: string
    quietArmed: boolean
  } | null>(null)
  // Same-epoch top visible → hidden fallback payload (transient, single-use).
  // Stored synchronously when the visible union arms: the already-materialized
  // authoritative hidden target window + first-position plan + saved anchor
  // identity/offset for THIS epoch. Not a second controller truth (epoch,
  // intent, displayed, ownership all stay in the controller); consumed exactly
  // once by the fallback, cleared on success/terminal/supersede/unmount.
  const topHiddenFallbackRef = useRef<{
    ownerEpoch: number
    topicId: string
    routeId: string | null
    targetWindow: MessageWindow
    firstPlan: ViewportFirstPositionPlan
    anchorMessageId: string
    wantOffset: number
    isAtBottom: boolean
    chromeStructure: FetchMessagesWindowStructure | null
    chromeReference: HistoryReferenceMeta | null
    chromeRouteGeneration: number
  } | null>(null)
  const topVisibleRafRef = useRef<number | null>(null)
  const cancelTopVisibleQuiet = useCallback(() => {
    const handle = topVisibleRafRef.current
    topVisibleRafRef.current = null
    if (handle !== null) {
      try {
        cancelAnimationFrame(handle)
      } catch {}
    }
  }, [])
  const cancelAllVisibleQuiet = useCallback(() => {
    cancelDividerVisibleQuiet()
    cancelTopVisibleQuiet()
  }, [cancelDividerVisibleQuiet, cancelTopVisibleQuiet])
  /** End the viewport's current scroll token (single anchoring owner at a time). */
  const endViewportScrollToken = useCallback(() => {
    const token = viewportStateRef.current.scrollToken
    if (!token) return
    try {
      viewportDispatch({ type: 'scroll/end', token })
    } catch {}
  }, [viewportDispatch])
  /**
   * Settle the live first-placement ack (stale no-op on epoch mismatch, never
   * disturbs the newer transaction). `epoch === null` settles whatever is
   * live (commit-time supersession). Resolution wakes the awaiting async
   * completion, which re-gates currency before completing.
   */
  const settlePlanAck = useCallback((epoch: number | null, observed: boolean) => {
    const ack = planAckRef.current
    if (!ack) return
    if (epoch !== null && ack.epoch !== epoch) return
    planAckRef.current = null
    try {
      ack.resolve(observed)
    } catch {}
  }, [])
  /**
   * Arm exactly one delivery attempt for a freshly bound transition plan.
   *
   * The SINGLE handoff rule shared by the two entries that bind a plan (the
   * atomic route-window commit and the bootstrap positioning-plan commit), in
   * the order the ack contract requires: record the plan as current, supersede
   * any previous ack as UNOBSERVED (a stale wait must wake, never hang), create
   * this epoch's ack, then bump the reactive generation so the pre-paint layout
   * effect attempts this plan exactly once — even when the window object, the
   * visual attr, and the controller primitives are all unchanged (retained
   * same-window reactivation).
   *
   * Callers keep their own tails (reducer window apply, scroll token, notify)
   * and their own preconditions; only the plan/ack handoff lives here.
   */
  const armTransitionPlanDelivery = useCallback(
    (epoch: number, topicId: string, routeId: string | null, plan: ViewportFirstPositionPlan) => {
      transitionPlanRef.current = { topicId, routeId, epoch, plan, outcome: null }
      settlePlanAck(null, false)
      let ackResolve: (observed: boolean) => void = () => undefined
      const ackPromise = new Promise<boolean>((resolve) => {
        ackResolve = resolve
      })
      planAckRef.current = { epoch, resolve: ackResolve, promise: ackPromise }
      planSeqRef.current += 1
      setPlanSeq(planSeqRef.current)
    },
    [settlePlanAck]
  )
  /**
   * Render-target currency (side-effect free), the ONE statement of "the window
   * I fetched still belongs to what this component renders": same topic, same
   * route, still mounted, and the transition session still current. The
   * topic/route/mount/epoch terms are the shared `isRestoreTargetValid`
   * predicate — never a second hand-rolled boolean, never a swapped
   * `epochCurrent` (session currency, not bare epoch equality).
   *
   * Every window entry evaluates this BEFORE the controller apply: an accepted
   * apply advances the phase (fetch-hold → positioning/aligned), so a refusal
   * after it would leave an accepted epoch bound to a window that is never
   * dispatched and to a plan that is never armed. A refusal here mutates
   * nothing — no phase change, no publish, no arm — and the caller's existing
   * refusal branch explicitly terminates this epoch while the previous lawful
   * snapshot stands. Publishing stays where it belongs: after the accepted
   * apply, before the window dispatch.
   */
  const isRenderTargetCurrent = useCallback(
    (epoch: number, topicIdAtStart: string, routeAtStart: string | null): boolean =>
      isRestoreTargetValid({
        topicMatch: topicIdRef.current === topicIdAtStart,
        routeMatch: routeRef.current === routeAtStart,
        mounted: !unmountedRef.current,
        epochCurrent: controller.isSessionCurrent(epoch)
      }),
    [controller]
  )
  const failVisibleTransition = useCallback(
    (epoch: number) => {
      // Stale sessions are inert: never touch a newer session's token/phase.
      // A released-but-latest session (e.g. an `unplaced` first placement
      // that already terminalized inside the controller) still runs the
      // adoption below so the visible fallback becomes clean instead of
      // staying dirty indefinitely.
      if (epoch !== controller.currentEpoch) {
        return
      }
      const owned = controller.isSessionCurrent(epoch)
      cancelAllVisibleQuiet()
      if (owned) {
        controller.terminate(epoch, 'fail-visible')
      }
      // Deterministic own-target fallback: when the committed rendered window
      // is this session's own target AND the current selection, adopt it as
      // displayed so the terminal is clean (displayed == rendered) and a
      // future user scroll can save under the displayed-provenance target.
      // Guarded epoch + same-current target: pre-commit failures (rendered
      // bound to an older epoch or a cleared/empty window) adopt nothing, and
      // no snapshot is written — the pre-existing target snapshot is
      // preserved, never replaced by temporary fallback geometry.
      try {
        const rendered = controller.renderedProvenance
        if (
          rendered &&
          rendered.epoch === epoch &&
          rendered.topicId === topicIdRef.current &&
          rendered.routeId === routeRef.current &&
          (viewportStateRef.current.window?.displayMessages.length ?? 0) > 0
        ) {
          controller.adoptRenderedAsDisplayed(epoch)
        }
      } catch {
        // fail-closed: terminal still releases below
      }
      settlePlanAck(epoch, false)
      dividerProgressRef.current = null
      if (dividerVisibleRef.current?.ownerEpoch === epoch) dividerVisibleRef.current = null
      if (topVisibleRef.current?.ownerEpoch === epoch) topVisibleRef.current = null
      if (topHiddenFallbackRef.current?.ownerEpoch === epoch) topHiddenFallbackRef.current = null
      transitionPlanRef.current = null
      endViewportScrollToken()
      notifyViewport()
    },
    [cancelAllVisibleQuiet, controller, endViewportScrollToken, notifyViewport, settlePlanAck]
  )
  // Superseding teardown: terminate the current session (release exactly
  // once) so the next request starts clean. Never hides: callers own the
  // phase decision (arm re-hides, cancel fails visible).
  const tearDownViewportTransition = useCallback(() => {
    const epoch = controller.currentEpoch
    cancelAllVisibleQuiet()
    if (controller.programmaticOwned) {
      controller.terminate(epoch, 'superseded')
    }
    // The torn-down session's plan can never place: settle its ack
    // unobserved so any awaiting completion wakes and re-gates (stale no-op
    // for a newer session's ack by epoch mismatch).
    settlePlanAck(epoch, false)
    dividerProgressRef.current = null
    dividerVisibleRef.current = null
    topVisibleRef.current = null
    topHiddenFallbackRef.current = null
    transitionPlanRef.current = null
    endViewportScrollToken()
    notifyViewport()
  }, [cancelAllVisibleQuiet, controller, endViewportScrollToken, notifyViewport, settlePlanAck])
  /**
   * Bounded placement ack for async completions: while the current session's
   * plan is still awaiting its pre-paint placement attempt (`positioning` +
   * session-current + outcome unrecorded), wait for that explicit attempt
   * instead of committing or failing before it. The ack resolves via the
   * pre-paint layout effect of the same commit, or unobserved via
   * supersession/teardown/terminal — never polling, never an extra rAF,
   * never a forced render. Stale targets return false immediately; every
   * resumption re-gates currency before completing.
   */
  const awaitPlanPlacement = useCallback(
    async (epoch: number, isStillTarget: () => boolean): Promise<boolean> => {
      if (unmountedRef.current) return false
      if (!isStillTarget()) return false
      if (!isFirstPlacementAwaitingAttempt(controller, transitionPlanRef.current, epoch)) {
        return isStillTarget()
      }
      const ack = planAckRef.current
      if (!ack || ack.epoch !== epoch) return isStillTarget()
      try {
        await ack.promise
      } catch {
        return false
      }
      return isStillTarget()
    },
    [controller]
  )
  // NOTE: the former `armRouteTransition(plan, tid, route)` two-step arm has
  // been removed. Route-switch windows now commit ONLY via the single atomic
  // entry `commitRouteWindowAtomic` defined below in this component:
  // controller mark (epoch + target route + window identity → rendered) +
  // reducer dispatch + plan ref in ONE sync call; stale epochs refuse with no
  // dispatch, never tearing down the new session. Ordinary message
  // navigation / edit mode never enters that entry (not a route transition).
  // Bootstrap fetch: open the generic fetch-hold session the async navigation
  // reads under (hidden-but-measurable, never positioned yet). The navigation
  // transaction owns its own scroll token; this hold only owns the hook and
  // the hidden phase. No first-position plan is delivered here, so the
  // pre-paint layout effect cannot consume its exactly-once placement on the
  // stale (pre-navigation) projection.
  const beginBootstrapFetch = useCallback(
    (topicIdAtStart: string, routeAtStart: string | null, saved?: RouteViewportSnapshot | null) => {
      tearDownViewportTransition()
      // Ordinary topic bootstrap restore threads the decision-time saved
      // position as the session-carried restore source (never a live re-read:
      // the target snapshot may be overwritten mid-flight). Pending explicit
      // navigation passes no saved source, so it can never masquerade as a
      // saved restore at the final commit.
      const epoch = controller.request({
        kind: 'generic',
        topicId: topicIdAtStart,
        targetRoute: routeAtStart,
        saved: saved ?? null
      }).epoch
      notifyViewport()
      return epoch
    },
    [controller, tearDownViewportTransition, notifyViewport]
  )
  /**
   * Bootstrap positioning-plan commit: deliver the first-position plan for
   * the SAME session the caller opened with `beginBootstrapFetch`, only
   * after the navigation finished and the target projection is committed.
   * Never opens a new epoch; a stale/superseded session refuses with no
   * dispatch and never disturbs the newer owner (failVisible stays
   * epoch-gated and inert for them). The pre-paint layout effect (or the
   * awaiting completion below) then attempts the plan exactly once on the
   * target's own projection.
   */
  const commitBootstrapPositioningPlan = useCallback(
    (epoch: number, plan: ViewportFirstPositionPlan, topicIdAtStart: string, routeAtStart: string | null) => {
      if (!isRenderTargetCurrent(epoch, topicIdAtStart, routeAtStart)) return false
      const window = viewportStateRef.current.window
      if (!window || !Array.isArray(window.displayMessages)) return false
      const windowId = windowIdentityKey(window) ?? ''
      // Render-target currency (selected topic/route, mount, session) is decided
      // BEFORE the apply below: a stale target must not advance the phase, so
      // this entry never arms a plan without a successful apply right after it.
      // Session currency / `fetch-hold` phase / matching intent / non-empty
      // identity are the controller's ONE transition-window acceptance rule;
      // a refusal mutates nothing, so this entry does not restate the rule.
      if (!controller.applyTransitionWindow(epoch, { topicId: topicIdAtStart, route: routeAtStart }, windowId))
        return false
      armTransitionPlanDelivery(epoch, topicIdAtStart, routeAtStart, plan)
      notifyViewport()
      return true
    },
    [armTransitionPlanDelivery, controller, isRenderTargetCurrent, notifyViewport]
  )
  // Displayed-route/stable-snapshot coordinator (route-local viewports).
  // - Selected route = Redux intent (`routeRef`); displayed route =
  //   `controller.displayedRoute` (which route the current committed DOM
  //   belongs to).
  // - `saveDisplayedSnapshot` freezes the outgoing viewport under the
  //   DISPLAYED key synchronously before selected changes. Dropped while
  //   owned (transient): the existing stable snapshot stands.
  // - `beginFetchHold` opens the transition session (fetch-hold) across the
  //   incoming fetch (old viewport stays visible; no write may land under
  //   the incoming key). The positioning arm adopts it; rapid supersession
  //   terminates the old session (release exactly once) so stale fetches
  //   cannot arm or commit.
  // - `commitDisplayedStable` stores the final visible viewport under the
  //   target key on stable completion and advances the displayed route. A
  //   programmatic restore with no user input is itself a valid stable
  //   snapshot. Stale callers must gate on epoch (this helper re-checks
  //   topic/route/mounted/session currency).
  const displayedKeyFor = useCallback((tid: string, route: string | null): string => {
    return routeScrollKey(tid, route)
  }, [])
  const saveDisplayedSnapshot = useCallback((): boolean => {
    try {
      const live = viewportCtxRef.current
      if (live) {
        return live.freezeDisplayed()
      }
      // Isolated-render adapter for focused component tests (bare mount with
      // no provider): same controller-owned clean gate — dirty/owned states
      // preserve, never capture live DOM. Not a second production truth;
      // production Chat always provides the viewport context above.
      // Hidden-geometry guard (mirrors the provider capturer): never sample
      // display:none during detach; preserve the last legal snapshot instead.
      if (!controller.shouldCaptureOutgoing()) return false
      try {
        const liveContainer = scrollContainerRef.current as HTMLElement | null
        if (liveContainer) {
          // Positive hidden proof only (ancestor display:none / hidden /
          // disconnected); zero rects alone never prove hidden (jsdom).
          if (!liveContainer.isConnected) return false
          let el: HTMLElement | null = liveContainer
          while (el) {
            try {
              if (el.style?.display === 'none') return false
              if (el.hidden === true) return false
            } catch {}
            el = el.parentElement
          }
        }
      } catch {
        return false
      }
      const snapshot = captureSnapshot()
      if (!snapshot) return false
      return commitSnapshotForRoute(displayedRouteKey(controller.displayedRoute), snapshot)
    } catch {
      return false
    }
  }, [controller, captureSnapshot])
  const readTargetSnapshot = useCallback(
    (tid: string, route: string | null) => {
      try {
        const live = viewportCtxRef.current
        const out = live
          ? live.readSnapshot(displayedKeyFor(tid, route))
          : getSnapshotForRoute(displayedKeyFor(tid, route))
        return out
      } catch {
        return null
      }
    },
    [displayedKeyFor, getSnapshotForRoute]
  )
  const beginFetchHold = useCallback(
    (
      topicIdAtStart: string,
      incomingRoute: string | null,
      intent?: {
        kind: 'top' | 'divider' | 'generic'
        dividerKey?: string
        clickOffset?: number | null
        saved?: {
          scrollTop: number
          messageId: string | null
          intraRowOffset: number | null
          isAtBottom: boolean
        } | null
        snapshotInvalid?: boolean
      }
    ): number => {
      tearDownViewportTransition()
      const raw =
        intent?.saved !== undefined
          ? intent.saved
          : intent?.kind === 'top' || intent === undefined
            ? readTargetSnapshot(topicIdAtStart, incomingRoute)
            : null
      // Normalize the storage snapshot (optional fields) to the controller
      // snapshot shape (required nullable fields).
      const saved = raw
        ? {
            scrollTop: raw.scrollTop,
            messageId: raw.messageId ?? null,
            intraRowOffset: raw.intraRowOffset ?? null,
            isAtBottom: raw.isAtBottom
          }
        : null
      const { epoch } = controller.request({
        kind: intent?.kind ?? 'generic',
        topicId: topicIdAtStart,
        targetRoute: incomingRoute,
        dividerKey: intent?.dividerKey,
        clickOffset: intent?.clickOffset,
        saved,
        snapshotInvalid: intent?.snapshotInvalid
      })
      notifyViewport()
      return epoch
    },
    [controller, tearDownViewportTransition, notifyViewport, readTargetSnapshot]
  )
  /**
   * Adopt the in-flight fetch-hold session for the same topic/target (opened
   * by the top selector's controller request) instead of opening a second
   * one. Returns null when no adoptable session exists (external change,
   * deletion fallback, bootstrap) so the caller opens its own. TOP-specific:
   * never adopts a divider-owned session for the same target — divider
   * continue-here owns its clicked offset and must not be consumed by a
   * saved-snapshot TOP plan.
   */
  const adoptFetchHold = useCallback(
    (topicIdAtStart: string, incomingRoute: string | null): number | null => {
      if (shouldTopPipelineRefuseDividerIntent(controller, topicIdAtStart, incomingRoute)) return null
      const intent = controller.currentIntent
      if (
        controller.programmaticOwned &&
        controller.currentPhase === 'fetch-hold' &&
        intent !== null &&
        intent.topicId === topicIdAtStart &&
        intent.targetRoute === incomingRoute &&
        intent.kind !== 'divider'
      ) {
        return controller.currentEpoch
      }
      return null
    },
    [controller]
  )
  // Single-entry reconnect activation: NO separate hook ever opens a
  // transaction here. The single TOP pipeline below (connection-generation
  // dep) owns BOTH the guarded own-target `top` request AND the fetch →
  // window → measured layout/quiet/alignment → atomic reveal → stable commit
  // in the SAME bounded effect. Divider-owned sessions refuse there so a
  // generic activation never overwrites an explicit divider continuation.
  const commitDisplayedStable = useCallback(
    (tid: string, route: string | null, epoch: number): boolean => {
      // Topic/route/mounted/epoch currency is ONE shared predicate
      // (`isRestoreTargetValid`); this entry's epoch term stays exactly as it
      // was (session currency, not bare epoch equality).
      if (
        !isRestoreTargetValid({
          topicMatch: topicIdRef.current === tid,
          routeMatch: routeRef.current === route,
          mounted: !unmountedRef.current,
          epochCurrent: controller.isSessionCurrent(epoch)
        })
      ) {
        return false
      }
      const live = scrollContainerRef.current
      if (!live) {
        return false
      }
      const measured = captureSnapshot()
      if (!measured) {
        return false
      }
      const { commit } = controller.commitStable(epoch, {
        messageId: measured.messageId ?? null,
        intraRowOffset: measured.intraRowOffset ?? null,
        scrollTop: measured.scrollTop,
        isAtBottom: measured.isAtBottom
      })
      if (!commit) {
        return false
      }
      // Route-restore owner commit: publish the measured pair (identity + the
      // scrollTop measured with it) so the keeper's first observation after the
      // transition releases holds the committed position in layout space.
      publishAnchorSample(controller.displayedRoute, {
        messageId: measured.messageId ?? null,
        intraRowOffset: measured.intraRowOffset,
        scrollTop: measured.scrollTop
      })
      let stored = false
      try {
        stored = commitSnapshotForRoute(commit.routeKey, {
          scrollTop: commit.snapshot.scrollTop,
          anchorId: commit.snapshot.messageId,
          messageId: commit.snapshot.messageId,
          intraRowOffset: commit.snapshot.intraRowOffset,
          rawScrollTop: commit.snapshot.scrollTop,
          isAtBottom: commit.snapshot.isAtBottom
        })
      } catch {
        stored = false
      }
      transitionPlanRef.current = null
      endViewportScrollToken()
      notifyViewport()
      return stored
    },
    [controller, captureSnapshot, endViewportScrollToken, notifyViewport, publishAnchorSample, scrollContainerRef]
  )
  // Top-route identity commit (route-local stable viewport): the stable
  // snapshot is explicitly constructed from the already-applied anchor
  // identity + wantOffset. Only scrollTop/rawScrollTop/isAtBottom come from
  // the final live container measurement. Never a crossing-first capture:
  // an expanded window may surface a shared/foreign row at the viewport top
  // while the requested anchor is correctly placed at its offset. Failure
  // (stale topic/route/epoch/mounted, or unmeasurable container) commits
  // nothing so the prior snapshot stands. Programmatic restore needs no
  // user input to become stable. Top-selector path only; the divider path
  // keeps its own capture commit untouched.
  const commitDisplayedStableWithAnchor = useCallback(
    (tid: string, route: string | null, epoch: number, anchorId: string, wantOffset: number | null): boolean => {
      // Same single currency predicate as the capture-commit sibling
      // (`isRestoreTargetValid`), with this entry's own epoch term preserved.
      if (
        !isRestoreTargetValid({
          topicMatch: topicIdRef.current === tid,
          routeMatch: routeRef.current === route,
          mounted: !unmountedRef.current,
          epochCurrent: controller.isSessionCurrent(epoch)
        })
      ) {
        return false
      }
      const live = scrollContainerRef.current
      if (!live) {
        return false
      }
      let scrollTop = 0
      try {
        scrollTop = live.scrollTop
      } catch {
        return false
      }
      if (typeof scrollTop !== 'number' || !Number.isFinite(scrollTop)) {
        return false
      }
      let atBottom = false
      try {
        atBottom = isAtFlowBottom(readScrollMetrics(live), FLOW_BOTTOM_THRESHOLD_PX)
      } catch {
        atBottom = false
      }
      const { commit } = controller.commitStable(epoch, {
        messageId: anchorId,
        intraRowOffset: wantOffset,
        scrollTop,
        isAtBottom: atBottom
      })
      if (!commit) {
        return false
      }
      // The transition owner already placed the anchor at `wantOffset` with this
      // exact `scrollTop`: publish the pair so the keeper's first post-release
      // observation holds layout growth against the committed position.
      // Persist the COMMITTED snapshot (not the requested identity): a forced
      // bottom commit stores null/null/true, never the row.
      publishAnchorSample(
        { topicId: tid, route },
        {
          messageId: commit.snapshot.messageId,
          intraRowOffset: commit.snapshot.intraRowOffset,
          scrollTop: commit.snapshot.scrollTop
        }
      )
      let stored = false
      try {
        stored = commitSnapshotForRoute(commit.routeKey, {
          scrollTop: commit.snapshot.scrollTop,
          anchorId: commit.snapshot.messageId,
          messageId: commit.snapshot.messageId,
          intraRowOffset: commit.snapshot.intraRowOffset,
          rawScrollTop: commit.snapshot.scrollTop,
          isAtBottom: commit.snapshot.isAtBottom
        })
      } catch {
        stored = false
      }
      transitionPlanRef.current = null
      endViewportScrollToken()
      notifyViewport()
      return stored
    },
    [controller, endViewportScrollToken, notifyViewport, publishAnchorSample, scrollContainerRef]
  )
  // The top selector freezes through the controller (context request); this
  // instance only needs its live capturer registered (done above), so no
  // module-global saver registration exists anymore.
  // Pre-paint first-position + reveal: the single atomic step. Runs in the
  // layout phase so the target window's first paint already carries the
  // correct scroll. Post-reveal drift is held by the persistent stable
  // anchor keeper (scoped observers), not a stabilizer loop. Stale/missing
  // targets fail visible.
  useLayoutEffect(() => {
    // Reactive plan generation (bumped by every `commitRouteWindowAtomic`):
    // read so this pre-paint placement re-runs for each committed plan even
    // when the window object, visual attr, and controller primitives are
    // unchanged (retained same-window reactivation). Exactly-once is owned
    // by the recorded `outcome`, never by dep equality.
    void planSeq
    if (controller.currentPhase !== 'positioning') return
    const pending = transitionPlanRef.current
    if (!pending) {
      return
    }
    // Exactly-once per plan: an already-attempted plan never re-applies.
    if (pending.outcome !== null) {
      return
    }
    if (!controller.isSessionCurrent(pending.epoch)) return
    const live = scrollContainerRef.current
    const current = isViewportTransitionCurrent({
      topicMatch: topicIdRef.current === pending.topicId,
      routeMatch: routeRef.current === pending.routeId,
      epochCurrent: controller.isSessionCurrent(pending.epoch),
      mounted: !unmountedRef.current
    })
    if (!current || !live) {
      failVisibleTransition(pending.epoch)
      return
    }
    // Target-projection readiness (atomic-visibility boundary): only this
    // session's exact committed window may place and reveal - either its own
    // target rows or the Main-attested canonical reference prefix plus target
    // suffix. A projection still being read, not committed yet, or proven only
    // by a previous commit stays hidden with the plan unconsumed; the
    // projection/read/reference commits re-run this pass through the deps
    // below (no timer, no poll loop).
    const readiness = resolveTargetProjectionReadiness({
      pending,
      rendered: controller.renderedProvenance,
      window: viewportState.window,
      reference: historyReference,
      loadedProjection: loadedMessages,
      windowReadBusy: isTopicReadBusy
    })
    if (readiness === 'waiting') return
    if (readiness === 'observed-empty') {
      // Deterministic empty visible fallback (F1): an observed empty window
      // for the current target is a legitimate empty projection (empty topic /
      // deletion fallback tail), not a missing commit — fail visible exactly
      // once (releases, visible, no snapshot, ack settle false via
      // failVisible). No fake stable snapshot/anchor is invented.
      // Provenance-bound: only this transaction's actually committed target
      // window may take the empty fallback (placement ack armed for this epoch
      // + rendered provenance is that very window), so a transient/bootstrap-
      // old empty keeps waiting for the hydrate/nav commit instead of killing
      // it.
      const observedWindow = viewportState.window as {
        oldestMessageId?: unknown
        newestMessageId?: unknown
        displayMessages?: unknown[]
      } | null
      const ack = planAckRef.current
      const ackArmed = !!ack && ack.epoch === pending.epoch
      if (!ackArmed) return
      try {
        const rendered = controller.renderedProvenance
        const observedId = windowIdentityKey(observedWindow)
        const renderedMatches =
          !!rendered &&
          !!observedId &&
          rendered.epoch === pending.epoch &&
          rendered.topicId === pending.topicId &&
          rendered.routeId === pending.routeId &&
          rendered.windowId === observedId
        if (!renderedMatches) return
      } catch {
        return
      }
      failVisibleTransition(pending.epoch)
      return
    }
    // Shared attempt (records the explicit outcome on the plan + controller):
    // `searching` (edge-parked intermediate) keeps the restore in its
    // searching state — the projection below still reveals at the safe edge
    // so pagination can run, but no stable commit, intent clear, or ownership
    // release may follow until the requested identity is resident/aligned/
    // quiet (divider search coordinator owns that lifecycle). `refused`
    // (stale/wrong-phase) never touches the newer session: fail-visible is
    // epoch-gated and stays inert for them.
    let attempt: ViewportFirstPositionOutcome | 'refused'
    try {
      attempt = attemptFirstPosition(controller, pending, live)
    } catch {
      attempt = 'refused'
    }
    if (attempt === 'refused') {
      failVisibleTransition(pending.epoch)
      return
    }
    // Actual placement outcome/phase gates ack success (F2): unplaced or
    // terminal (including an activation attempt whose helper terminalized via
    // unplaced/exception) never acks true — fail visible preserving the prior
    // lawful snapshot (current-terminal own-target adoption iff valid rendered
    // nonempty via failVisible), settle false; stale stays inert via the epoch
    // gate. Only an actually placed/aligned or searching usable attempt may
    // ack success below. Phase is re-read (mutable controller truth may move
    // between the top guard and here; the cast defeats stale narrowing).
    if (attempt === 'unplaced' || (controller.currentPhase as string) === 'terminal') {
      failVisibleTransition(pending.epoch)
      return
    }
    if (
      topicIdRef.current !== pending.topicId ||
      routeRef.current !== pending.routeId ||
      !controller.isSessionCurrent(pending.epoch) ||
      unmountedRef.current
    ) {
      failVisibleTransition(pending.epoch)
      return
    }
    // Reveal tied to the same route/epoch: advance displayed only when the
    // target is positioned and visible. Ownership + scroll token stay held
    // until stable commit or terminal fallback (release exactly once there).
    //
    // Activation defers this reveal (F2): the retained window was placed
    // pre-paint while hidden, but effective alignment + projection coverage +
    // required layout settle are still unverified (folded anchor may need a
    // reveal, the projection commit may still be in flight, late layout may
    // move the anchor). The async activation continuation below verifies while
    // hidden (`positioning` via the activation aligned/searching mapping) and
    // calls `revealed()` only after the settle, immediately before the stable
    // commit. Ordinary transitions keep the immediate pre-paint reveal here.
    if (!controller.isActivationSession) {
      const revealedOk = controller.revealed(pending.epoch)
      if (!revealedOk) {
        // Epoch-gated: inert for a newer session, and adopts the committed
        // own-target render as displayed for a released-but-latest session
        // (e.g. an `unplaced` first placement) instead of leaving it dirty.
        failVisibleTransition(pending.epoch)
        return
      }
    }
    notifyViewport()
    // Placement ack: this plan's pre-paint attempt is now observed — wake any
    // awaiting async completion (same epoch only; stale no-op). Completions
    // re-gate currency before committing, so no false stable/reveal can land
    // before this positive placement. Terminal lost-race safety: a session
    // that terminalized between attempt and ack never acks true (re-read, see
    // above).
    if ((controller.currentPhase as string) === 'terminal') {
      failVisibleTransition(pending.epoch)
      return
    }
    settlePlanAck(pending.epoch, true)
    // Real-transaction trigger (retained same-window fix): the visual attr
    // (`positioning`) and the window object stay identical when a retained
    // window is recommitted (fetch-hold activation + positioning both map to
    // `positioning`, SAME window object), so neither can drive this pre-paint
    // placement. Depend on the primitive current phase/epoch instead: a
    // fetch-hold → positioning move or a new plan epoch reruns exactly once
    // via the current-plan gate above (stale epochs return inert, placed
    // sessions leave `positioning` so repeats are no-ops).
    //
    // Projection-readiness retry (atomic-visibility boundary): a waiting pass
    // (see `resolveTargetProjectionReadiness`) must re-run when the target
    // projection actually commits — the projected window, the topic's loaded
    // projection, the in-flight window-read fact, and the Main reference receipt
    // are therefore deps, not timers. Each is a real commit/read event of the
    // same session.
  }, [
    controller,
    controller.currentPhase,
    controller.currentEpoch,
    planSeq,
    viewportPhaseAttr,
    viewportState.window,
    loadedMessages,
    isTopicReadBusy,
    historyReference,
    failVisibleTransition,
    scrollContainerRef,
    notifyViewport,
    settlePlanAck
  ])
  // Layout lifetime (MUST stay layout + declared before the pre-paint
  // continuation below): the layout continuation consumes this marker, so the
  // reconnect setup must commit in the same layout phase before resumed
  // measurement. A passive marker stays stale-true through the show's layout
  // phase and the pre-paint fast path declines. Same cleanup meaning and same
  // resources as before; single controller owner stays the provider.
  useLayoutEffect(() => {
    // Symmetric connection: Activity hidden disconnects this effect (cleanup
    // below) while preserving state/refs/DOM; Activity visible reconnects by
    // re-running this setup plus the single TOP pipeline below. Single
    // controller owner: the provider `detach()` cancels the short-lived
    // transaction (epoch advance + exactly-once release, reactivation armed);
    // this instance clears only its UI-local transients here so parent/child
    // setup can never double-invalidate or ping-pong epochs. Old async
    // continuations stay inert via the detach epoch advance (fresh transaction
    // identity, not just this flag) plus the prompt same-lifetime flag below.
    // Isolated mounts without a provider own their fallback controller and
    // detach it directly. Stable deps only (no connection-generation dep) so
    // provider gen bumps re-render without re-running this teardown.
    unmountedRef.current = false
    // Stable lease object (created once by `useRef`): captured for the cleanup
    // so the teardown force-releases the same ownership it observed.
    const fetchLease = paginationFetchLeaseRef.current
    return () => {
      unmountedRef.current = true
      releasePaginationFetchLease(fetchLease)
      // UI-local teardown only (single controller owner is the provider):
      // clear the in-flight fetch marker so the reconnected session adopts a
      // fresh epoch, cancel quiet frames, drop divider/visible progress + the
      // pre-paint plan, and end the scroll token (never leaves hidden, never
      // leaks ownership). Stale `finally` blocks skip on epoch mismatch. HMR
      // disposes via the provider effect as well; both paths are idempotent.
      try {
        if (!viewportCtxRef.current) controller.detach()
      } catch {}
      routeFetchEpochRef.current = null
      cancelAllVisibleQuiet()
      dividerProgressRef.current = null
      dividerVisibleRef.current = null
      topVisibleRef.current = null
      topHiddenFallbackRef.current = null
      transitionPlanRef.current = null
      // No placement can follow unmount: settle the ack unobserved so any
      // awaiting completion wakes and re-gates (stale no-op, never hangs).
      settlePlanAck(controller.currentEpoch, false)
      endViewportScrollToken()
      notifyViewport()
    }
  }, [cancelAllVisibleQuiet, controller, endViewportScrollToken, notifyViewport, settlePlanAck])

  // Deletion epoch subscription — synchronously invalidate the mounted viewport
  // projection for this topic when authoritative hard deletion advances.
  // Clears the per-topic window cache, cancels pending timers/commit waiters,
  // and resets the local viewport window to an empty valid state while
  // advancing navigation/topic generations so stale local callbacks cannot
  // re-publish deleted content. Per-topic only; unrelated topics untouched.
  // Soft delete never bumps; failure preserves. Timers/waiters use existing
  // seams: clearTimeoutTimer for loadMoreMessages/loadNewerMessages and
  // viewportCommitWaiterRef.cancelAll for pending navigation commits.
  // Residual: if a timer callback already entered the queue before clear,
  // its generation/captured-deletion checks still discard before publication.
  useEffect(() => {
    const topicIdAtSubscribe = topic.id
    // Current-state-safe invalidation: if deletion already occurred before
    // subscription (generation nonzero), synchronously invalidate the local
    // viewport projection so no stale window is ever rendered. Otherwise
    // subscribe and re-check immediately around registration. Callback is
    // idempotent (topic/reset, cache delete, timer clear).
    const invalidate = () => {
      windowCacheRef.current.delete(topicIdAtSubscribe)
      releasePaginationFetchLease(paginationFetchLeaseRef.current)
      // Hard deletion invalidates in-flight positioning too: invalidate the
      // controller (releases ownership exactly once so later saves are not
      // blocked) and end the scroll token so the emptied viewport is never
      // left hidden by a stale transition.
      const epochBeforeInvalidate = controller.currentEpoch
      controller.invalidateAll()
      // The invalidated plan can never place: settle its ack unobserved so
      // any awaiting completion wakes and re-gates (epoch-exact, never
      // disturbs a newer session).
      settlePlanAck(epochBeforeInvalidate, false)
      cancelAllVisibleQuiet()
      dividerProgressRef.current = null
      dividerVisibleRef.current = null
      topVisibleRef.current = null
      topHiddenFallbackRef.current = null
      transitionPlanRef.current = null
      endViewportScrollToken()
      notifyViewport()
      clearTimeoutTimer('loadMoreMessages')
      clearTimeoutTimer('loadNewerMessages')
      viewportCommitWaiterRef.current.cancelAll()
      viewportDispatch({ type: 'topic/reset' })
    }
    if (getDeletionGeneration(topicIdAtSubscribe) !== 0) {
      invalidate()
      return subscribeDeletionGeneration(topicIdAtSubscribe, () => {
        invalidate()
      })
    }
    const unsub = subscribeDeletionGeneration(topicIdAtSubscribe, () => {
      invalidate()
    })
    // Re-check immediately after registration for race between check and subscribe
    if (getDeletionGeneration(topicIdAtSubscribe) !== 0) {
      invalidate()
    }
    return unsub
  }, [tearDownViewportTransition, topic.id, clearTimeoutTimer, viewportDispatch, settlePlanAck])

  // S3.1: Explicit topic transition coordinator. Detects topic prop changes
  // and orchestrates deterministic cleanup: viewport reset (generation
  // advance, stale rejection), timer clearing, bootstrap phase reset, and
  // saved-restore flag reset. Departure freeze is owned by the unified
  // switch entry (HomeViewportScope freezes BEFORE selected changes), so no
  // save callback remains here. The component
  // remains mounted across topic changes — no key-driven remount.
  useTopicTransition({
    topicId: topic.id,
    viewportDispatch,
    resetBootstrapPhase: () => {
      bootstrapPhaseRef.current = 'idle'
      pendingNavigationOwnerRef.current = null
      // A mount-only default-lane hide must never survive a runtime topic
      // switch; reveal immediately, leaving the switch on its own pipeline.
      setBootstrapDefaultHidden(false)
      // A topic change invalidates any armed positioning transition: tear it
      // down (release exactly once) and fail visible so the new topic never
      // starts hidden. The bootstrap effect below arms a fresh transition.
      tearDownViewportTransition()
      notifyViewport()
    },
    clearTimers: () => {
      releasePaginationFetchLease(paginationFetchLeaseRef.current)
      clearTimeoutTimer('loadMoreMessages')
      clearTimeoutTimer('loadNewerMessages')
    },
    resetSavedRestore: () => {
      savedRestoreHandledRef.current = false
    },
    resetOnFirstUpdate: () => {
      onFirstUpdateFiredRef.current = false
    },
    transitionEpochRef
  })

  // Unified context info: boundary message ID, context count, and the single
  // resolved anchor from the same pipeline that ConversationService uses to
  // prepare messages for the model.
  // Phase 2B: This is now the shared projection computed once at Chat level.
  const contextInfo = sharedContextInfo
  // Accepted display frame: the live SELECTED visual is adopted only when the
  // displayed route is settled; in flight the old window keeps its retained
  // visual (never blanks, never borrows the target's boundary). Same-route
  // anchor/fold/contextCount updates adopt on settle (no frozen display).
  const liveContextVisual = useMemo(
    () => ({
      boundaryMessageId: contextInfo.boundaryMessageId,
      anchorGroupKey: contextInfo.anchorGroupKey,
      pending: contextInfo.isAuthoritativePending === true
    }),
    [contextInfo.boundaryMessageId, contextInfo.anchorGroupKey, contextInfo.isAuthoritativePending]
  )
  const acceptedContextVisual = useAcceptedDisplayFrame({
    displayedKey: displayedRouteKeyForChrome,
    selectedKey: selectedFrameKey,
    live: liveContextVisual,
    persistedAnchorForDisplayed: persistedAnchorForDisplayedFrame
  })
  const contextBoundaryMessageId = acceptedContextVisual.boundaryMessageId
  const anchorGroupKey = acceptedContextVisual.anchorGroupKey
  // `buildMessageRenderPlan` decides whether the accepted boundary is resident
  // in the current window. MessagesContent mirrors its key into the live
  // divider ref read by the fact source; null means no divider belongs yet.
  bootstrapPresentationRef.current = {
    topicId: topic.id,
    contextClosureDetermined: sharedContextInfo.closureDetermined === true,
    contextBoundaryMessageId: acceptedContextVisual.boundaryMessageId,
    contextAnchorGroupKey: acceptedContextVisual.anchorGroupKey,
    contextHasMessages: messages.length > 0
  }

  const waitForNavigationCommit = useCallback((token: MessageViewportNavigationToken, generation: number) => {
    return viewportCommitWaiterRef.current.wait(
      viewportStateRef.current,
      (committedState) => {
        if (committedState.navigation.token === token) return true
        if (committedState.navigation.generation > generation) return false
        return null
      },
      VIEWPORT_COMMIT_TIMEOUT_MS
    )
  }, [])

  const beginScroll = useCallback(
    (mode: Exclude<MessageViewportScrollMode, 'user'>, token: MessageViewportScrollToken) => {
      const initialState = viewportStateRef.current
      const committed = viewportCommitWaiterRef.current.wait(
        initialState,
        (committedState) => {
          if (committedState.scrollToken === token && committedState.scrollMode === mode) return true
          if (committedState.topicGeneration !== initialState.topicGeneration) return false
          if (committedState.scrollGeneration > initialState.scrollGeneration + 1) return false
          return null
        },
        VIEWPORT_COMMIT_TIMEOUT_MS
      )
      viewportDispatch({ type: 'scroll/begin', mode, token })
      return committed
    },
    [viewportDispatch]
  )

  // Ordinary projection apply (bootstrap first-load / reconcile): NOT a route
  // transition — never switches provenance. Same-route window refreshes bump
  // the controller window generation (`noteSameRouteWindowUpdate`) and notify
  // the component-scoped maintainer in the layout phase so it re-resolves the
  // container-scoped live anchor and holds on the committed DOM. A dirty
  // topic-switch (rendered unknown after `syncDisplayed`) rebaselines clean
  // with the applied window as proof (`rebaseClean`) when nothing owns the
  // viewport (owned bootstrap commits instead). Navigation / edit-mode window
  // changes never enter the route-transition entry. Route-transition windows
  // still position programmatically — never keeper preemption.
  const applyMessageWindow = useCallback(
    (window: MessageWindow) => {
      viewportDispatch({ type: 'window/apply', window })
      try {
        const wid = windowIdentityKey(window) ?? ''
        if (wid.length === 0) return
        const target = { topicId: topicIdRef.current, route: routeRef.current }
        // Same-route refresh (reconcile/pagination): generation event only.
        // Notify so the keeper layout effect re-runs after the DOM commit and
        // reads the new committed rows (ordering: projection dispatch above +
        // this version bump batch into the same commit).
        if (controller.noteSameRouteWindowUpdate(target, wid)) {
          notifyViewport()
          return
        }
        // Dirty bootstrap (topic switch, no owner): rebase clean with proof.
        if (!controller.programmaticOwned) {
          controller.rebaseClean(target, wid)
          notifyViewport()
        }
      } catch {
        // fail-closed: projection already applied above
      }
    },
    [controller, notifyViewport, viewportDispatch]
  )

  const isCurrentNavigation = useCallback(
    (token: MessageViewportNavigationToken) => viewportStateRef.current.navigation.token === token,
    []
  )

  /**
   * Request ownership: the attempt may PUBLISH only while it owns the load
   * state (matching token + generation) AND that load is still active. A
   * cancelled attempt keeps no publishable ownership: `load/cancel` clears the
   * token and `load/finish` clears activity, so a late continuation of a
   * cancelled/superseded attempt can never match a current load again.
   */
  const isCurrentLoad = useCallback(
    (direction: MessageViewportLoadDirection, token: MessageViewportLoadToken, topicGeneration: number) => {
      const load = viewportStateRef.current.loads[direction]
      return load.active && load.token === token && load.topicGeneration === topicGeneration
    },
    []
  )

  /**
   * Completion identity for work that follows the attempt's own
   * `load/finish` (pointer compensation): same token + generation, without the
   * `active` requirement the attempt itself just cleared.
   */
  const isCurrentLoadCompletion = useCallback(
    (direction: MessageViewportLoadDirection, token: MessageViewportLoadToken, topicGeneration: number) => {
      const load = viewportStateRef.current.loads[direction]
      return load.token === token && load.topicGeneration === topicGeneration
    },
    []
  )

  const cancelActiveLoads = useCallback(() => {
    // A queued publication frame belongs to the attempt being cancelled: drop it
    // first so its wait settles `cancelled` and the frame never runs.
    paginationFrameWaitRef.current.cancelAll()
    releasePaginationFetchLease(paginationFetchLeaseRef.current)
    const state = viewportStateRef.current
    for (const direction of ['older', 'newer'] as const) {
      const load = state.loads[direction]
      if (load.active && load.token) {
        viewportDispatch({ type: 'load/cancel', direction, token: load.token, topicGeneration: load.topicGeneration })
      }
    }
  }, [viewportDispatch])

  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  useEffect(() => {
    const viewportCommitWaiter = viewportCommitWaiterRef.current

    return () => {
      viewportCommitWaiter.cancelAll()
      viewportDispatch({ type: 'navigation/cancel' })
      cancelActiveLoads()
    }
  }, [cancelActiveLoads, viewportDispatch])

  // Viewport-local canonical VISUAL ROW index (steady-scroll anchor path):
  // the committed window's visible rows in true visual order (oldest-first
  // top-to-bottom), built once per row/window/fold commit and reused for every
  // scroll capture. `registryVersionRef` tracks actual MessageGroup
  // mount/unmount (node replacement included); `foldVersionRef` tracks fold
  // selection flips (same nodes, new visibility); the window reference tracks
  // pagination/navigation/extension. Ordinary scrolling changes none of them,
  // so routine captures pay only the O(1) key check plus O(log N) geometry in
  // the ordered core — never a per-scroll membership scan. The cache itself
  // defers while the container is hidden, so deactivation never poisons the
  // index; reactivation rebuilds on the next visible capture.
  const registryVersionRef = useRef(0)
  const foldSigRef = useRef('')
  const foldVersionRef = useRef(0)
  const visualAnchorCacheRef = useRef(createVisibleAnchorCache())
  // Forward declaration: the reading-anchor scheduler is assigned below (it
  // needs the ordered-row/measurement refs). Registry callbacks invoked
  // before assignment are no-ops; the window/displayed effects re-measure.
  const scheduleReadingAnchorRef = useRef<() => void>(() => undefined)
  const registerMessageElement = useCallback((id: string, element: HTMLElement | null) => {
    if (element) {
      const prev = messageElements.current.get(id)
      if (prev === element) return
      messageElements.current.set(id, element)
      registryVersionRef.current += 1
    } else {
      if (!messageElements.current.has(id)) return
      messageElements.current.delete(id)
      registryVersionRef.current += 1
    }
    // Reading-anchor observe-only: registry mount/unmount changes the ordered
    // row membership. Coalesced next-frame re-measure only (no scroll, no
    // persist); the RAF dedup absorbs mount storms.
    try {
      scheduleReadingAnchorRef.current()
    } catch {}
  }, [])

  // Fold-selection signature commit (runs only on projection commits, never
  // per scroll): O(N) string work here keeps every scroll capture O(1).
  useLayoutEffect(() => {
    const display = viewportStateRef.current.window?.displayMessages
    if (!display || display.length === 0) {
      if (foldSigRef.current !== '') {
        foldSigRef.current = ''
        foldVersionRef.current += 1
      }
      return
    }
    let sig = ''
    try {
      const parts: string[] = []
      for (const m of display) {
        if (!m || typeof m.id !== 'string') continue
        parts.push(m.foldSelected ? `1${m.id}` : `0${m.id.slice(0, 8)}`)
      }
      sig = `${display.length}:${parts.join(',')}`
    } catch {
      sig = String(display.length)
    }
    if (sig !== foldSigRef.current) {
      foldSigRef.current = sig
      foldVersionRef.current += 1
    }
  }, [viewportState.window, messages])
  const getOrderedAnchorRows = useCallback((): readonly HTMLElement[] => {
    const win = viewportStateRef.current.window
    if (!win || win.displayMessages.length === 0) return []
    let container: HTMLElement | null = null
    try {
      container = scrollContainerRef.current
    } catch {
      container = null
    }
    try {
      return visualAnchorCacheRef.current.getVisibleRows({
        container,
        window: win,
        registry: messageElements.current,
        registryVersion: registryVersionRef.current,
        foldVersion: foldVersionRef.current
      })
    } catch {
      return []
    }
  }, [])
  getOrderedAnchorRowsRef.current = getOrderedAnchorRows
  // Read-only reading-anchor report (navigation highlight): observes the
  // viewport-top anchor only, never scrolls/persists. RAF coalescing + four
  // field ref dedup; stale-topic/foreign-route reports are dropped and old
  // pending-target reports are forbidden. `reportRoute` is the DISPLAYED
  // route (`branchId`, main = null). Callback via latest ref (no dep cycle).
  const onReadingAnchorRef = useRef(onReadingAnchor)
  onReadingAnchorRef.current = onReadingAnchor
  const readingAnchorLastRef = useRef<ReadingAnchorReport | null>(null)
  const readingAnchorRafRef = useRef<number | null>(null)
  const readingAnchorPendingTargetRef = useRef<{ navigateToken: number; targetId: string | null } | null>(null)
  const readingAnchorNavigateTokenRef = useRef(0)
  const measureReadingAnchor = useCallback((): ReadingAnchorReport | null => {
    let displayedTopicId: string
    let displayedRoute: string | null
    try {
      const displayed = controller.displayedRoute
      displayedTopicId = displayed.topicId
      displayedRoute = displayed.route
    } catch {
      return null
    }
    const selectedTopicId = topicIdRef.current
    const selectedRoute = routeRef.current
    if (displayedTopicId !== selectedTopicId || displayedRoute !== selectedRoute) return null
    // Actual scroll container: the `useScrollPosition` container ref is the
    // `#messages` host (MessagesContainer -> Scrollbar -> div). In isolated
    // mounts the mocked hook owns that ref; fall back to the live host by id
    // (mirror of BackToBottomButton's resolveContainer) so observe-only
    // measurement still reads real geometry.
    let container: HTMLElement | null = null
    try {
      container = scrollContainerRef.current
    } catch {
      container = null
    }
    if (!container || !container.isConnected) {
      try {
        const byId = document.getElementById('messages')
        if (byId instanceof HTMLElement && byId.isConnected) container = byId
        else if (!container?.isConnected) container = null
      } catch {
        if (!container?.isConnected) container = null
      }
    }
    if (!container)
      return { topicId: displayedTopicId, route: displayedRoute, messageId: null, navigationTargetId: null }
    let rows: readonly HTMLElement[] = []
    try {
      rows = getOrderedAnchorRowsRef.current()
    } catch {
      rows = []
    }
    let anchor: { messageId: string } | null = null
    try {
      anchor = findViewportTopAnchorWithOffset(container, { orderedRows: rows })
    } catch {
      anchor = null
    }
    // Click-settle sliver guard (reading-only, renderer-local): the scroll
    // lands the clicked row exactly at the viewport top, so the previous
    // answer keeps at most a 1px rounding sliver below the edge. The exact
    // crossing-first core truthfully reports that sliver, but visual reading
    // already belongs to the target below it. When the crossing row shows 1px
    // or less and the next visible row starts at/below the edge, prefer the
    // next row. Genuine residency (previous row still occupies depth) keeps
    // the crossing row, so natural cross-turn reading is unchanged.
    try {
      if (anchor) {
        const containerRect = container.getBoundingClientRect()
        const containerTop = containerRect.top
        const crossingId = anchor.messageId
        let crossingBottom = NaN
        try {
          const crossing = document.getElementById(`message-${crossingId}`)
          if (crossing instanceof HTMLElement) crossingBottom = crossing.getBoundingClientRect().bottom
        } catch {
          crossingBottom = NaN
        }
        const sliver = crossingBottom - containerTop
        if (Number.isFinite(sliver) && sliver > 0 && sliver <= 1) {
          // Next-row search over the ordered cache; when it is empty (rows
          // not yet registered) fall back to the same DOM membership the
          // exact scan uses. Same-id duplicates of the crossing row are
          // skipped by id, not by node identity.
          let candidates: readonly HTMLElement[] = rows
          if (candidates.length === 0) {
            try {
              const found: HTMLElement[] = []
              const list = container.querySelectorAll('[id^="message-"]:not([id^="message-group-"])')
              for (const el of list) {
                if (el instanceof HTMLElement) found.push(el)
              }
              candidates = found
            } catch {
              candidates = []
            }
          }
          let nextId: string | null = null
          let nextTop = Number.POSITIVE_INFINITY
          for (const row of candidates) {
            if (!(row instanceof HTMLElement)) continue
            const rawId = typeof row.id === 'string' ? row.id : ''
            const id = rawId.startsWith('message-') ? rawId.slice('message-'.length) : null
            if (!id || id === crossingId) continue
            let top = NaN
            let bottom = NaN
            try {
              const rect = row.getBoundingClientRect()
              top = rect.top
              bottom = rect.bottom
            } catch {
              continue
            }
            if (!Number.isFinite(top) || !Number.isFinite(bottom)) continue
            if (!(bottom - top > 0)) continue
            try {
              if (!isElementVisibleInViewport(row, containerRect)) continue
            } catch {
              continue
            }
            if (top >= containerTop && top < nextTop) {
              nextTop = top
              nextId = id
            }
          }
          if (nextId) anchor = { messageId: nextId }
        }
      }
    } catch {
      // fail-closed: keep the exact crossing anchor above
    }
    if (!anchor) {
      try {
        const fallback = findFirstVisibleMessage(container, messageElements.current, rows)
        if (fallback) {
          const rawId = typeof fallback.element.id === 'string' ? fallback.element.id : ''
          const messageId = rawId.startsWith('message-') ? rawId.slice('message-'.length) : null
          anchor = messageId ? { messageId } : null
        }
      } catch {
        anchor = null
      }
    }
    const pending = readingAnchorPendingTargetRef.current
    // Pending target is only valid while selected still equals displayed:
    // topic/route switches clear pending elsewhere, but re-gate here so a
    // stale in-flight navigate can never surface under the new identity.
    const navigationTargetId = pending && pending.targetId !== undefined ? (pending.targetId ?? null) : null
    return {
      topicId: displayedTopicId,
      route: displayedRoute,
      messageId: anchor?.messageId ?? null,
      navigationTargetId
    }
  }, [controller])
  const emitReadingAnchor = useCallback(() => {
    const report = measureReadingAnchor()
    if (!report) return
    const last = readingAnchorLastRef.current
    if (
      last &&
      last.topicId === report.topicId &&
      last.route === report.route &&
      last.messageId === report.messageId &&
      last.navigationTargetId === report.navigationTargetId
    ) {
      return
    }
    readingAnchorLastRef.current = report
    try {
      onReadingAnchorRef.current?.(report)
    } catch {}
  }, [measureReadingAnchor])
  const scheduleReadingAnchor = useCallback(() => {
    if (readingAnchorRafRef.current !== null) return
    try {
      readingAnchorRafRef.current = requestAnimationFrame(() => {
        readingAnchorRafRef.current = null
        emitReadingAnchor()
      })
    } catch {
      readingAnchorRafRef.current = null
    }
  }, [emitReadingAnchor])
  scheduleReadingAnchorRef.current = scheduleReadingAnchor
  const clearReadingAnchorPendingTarget = useCallback(
    (navigateToken: number | null) => {
      const pending = readingAnchorPendingTargetRef.current
      if (!pending) return
      if (navigateToken !== null && pending.navigateToken !== navigateToken) return
      readingAnchorPendingTargetRef.current = null
      scheduleReadingAnchor()
    },
    [scheduleReadingAnchor]
  )
  const cancelReadingAnchorPendingTargetForUser = useCallback(() => {
    if (!readingAnchorPendingTargetRef.current) return
    readingAnchorPendingTargetRef.current = null
    scheduleReadingAnchor()
  }, [scheduleReadingAnchor])
  useEffect(() => {
    return () => {
      const handle = readingAnchorRafRef.current
      readingAnchorRafRef.current = null
      if (handle !== null) {
        try {
          cancelAnimationFrame(handle)
        } catch {}
      }
    }
  }, [])

  /**
   * Switch foldSelected for the message group containing the target message.
   * Used by the centralized NAVIGATE_TO_MESSAGE handler to unfold hidden messages.
   * Event-time resolution via controller — explicit IDs only; no ref-derived
   * group array. Preserves imperative navigation/scroll exactly.
   *
   * PERF-100: ONE logical selection = ONE atomic Main SQLite command + ONE
   * plural Redux commit + exactly one updateTopicUpdatedAt dispatch.
   */
  const selectMessageForFold = useCallback(
    async (messageId: string) => {
      await selectAnswer({ topicId: topic.id, messageId })
    },
    [selectAnswer, topic.id]
  )

  useLayoutEffect(() => {
    // S3.1: Topic change detection is now owned by useTopicTransition.
    // This effect handles only window application for the current topic:
    //   Scenario 1: First load (empty viewport → apply latest window)
    //   Scenario 2: Reconcile existing window against updated messages
    // Layout-phase reconciliation: guarantees the viewport render projection
    // (displayMessages/displayGroups) is reconciled with the current loaded
    // projection before the browser can paint. Without this, a passive
    // effect would allow one paint where the stale group still selects the
    // deleted variant (now blockless) and fold CSS hides the survivor,
    // producing a blank interval. Paired delete retains resident projection
    // and must not reload/reset; only this local window reconciliation moves.
    // previousMessagesRef is co-located here (updated in the same layout
    // commit) so correctness does not depend on distant hook order; the
    // snapshot used for reconciliation is always the previous commit's
    // messages, and the ref is advanced synchronously before paint for the
    // next reconcilation.

    try {
      // Scenario 1: First load — the read boundary retained for the DISPLAYED
      // route (projection-owned resident-registry metadata, read from the same
      // state that carries the loaded projection; never a whole-topic claim,
      // never the viewport window).
      //
      // The record is usable only for the route (and route generation) the read
      // addressed: after a route change without a re-publish, another route's
      // boundary is not a paging end for this projection. Endpoint
      // correspondence rides the record's own first/last row, so the transition
      // applies each flag only on the projection edge that read declared.
      if (!viewportStateRef.current.window?.displayMessages.length) {
        const boundaryRecord = selectRouteWindowBoundary(
          store.getState(),
          topic.id,
          routeRef.current ?? null,
          captureRouteGeneration(() => store.getState(), topic.id)
        )
        // The retained record is a caller-derived declaration, not a read fact:
        // its rows are the projection boundary the flags were recorded on.
        const authoritative: WindowTransitionAuthority | undefined = boundaryRecord
          ? localWindowAuthority({
              hasMoreBefore: boundaryRecord.hasMoreBefore,
              hasMoreAfter: boundaryRecord.hasMoreAfter,
              oldestMessageId: boundaryRecord.oldestMessageId,
              newestMessageId: boundaryRecord.newestMessageId
            })
          : undefined
        const initialTransition = applyWindowTransition({
          kind: 'initial',
          messages,
          budget: displayCount,
          ...(authoritative ? { authoritative } : {})
        })
        if (initialTransition.kind === 'window') applyMessageWindow(initialTransition.window)
        return
      }

      // Scenario 2: Reconcile the existing fixed window against the latest
      // message objects. Only a window that previously touched the latest edge
      // follows newly appended messages, retaining its prior group capacity.
      const currentWindow = viewportStateRef.current.window
      if (!currentWindow) return
      // Divider-visible ownership: the visible commit applies the union window
      // and publishes the union order as the resident order in the same tick.
      // The ordinary reconcile below would re-derive that union against the
      // new projection (capacity-fill an older row, or drop preserved rows)
      // with no layout compensation under the owning session — displacing the
      // divider the first compensation just placed and tripping the quiet
      // identity gate into fail-visible. While this session owns the viewport
      // the union is the committed truth; positioning and the quiet commit
      // belong to it alone (single owner).
      // Single owner: while a divider-visible session owns this topic/route viewport,
      // the committed union window is the positioning truth and the ordinary
      // same-route reconcile must not re-derive it (predicate is epoch- and
      // route-scoped, so later mutations/streams on this route reconcile
      // normally once the session commits/terminates or is superseded).
      if (
        isDividerVisibleViewportOwned(dividerVisibleRef.current, topic.id, routeRef.current, (epoch) =>
          controller.isSessionCurrent(epoch)
        )
      ) {
        return
      }
      const currentDisplayMessages = currentWindow.displayMessages
      // Same-route insertion/append retention: the loaded projection can grow
      // while the shared keeper holds a clicked interaction region or the user's
      // reading row. A plain newest-capacity derivation would slide the window
      // past that row, unmount it, and let the arriving rows displace the view
      // (the region hold then fails closed with nothing to compensate). Naming
      // the held row keeps it resident inside the same bounded capacity by
      // trimming the far (newer) edge instead (retention in the reconcile intent).
      const retainMessageId = resolveRetainedViewportMessageId(controller)
      // Actual physical bottom of the scroll container, read in the SAME layout
      // phase as the reconcile (never the 50px snapshot vicinity). It is the only
      // follow intent a bounded reconcile may consume: at the true bottom an
      // authoritative same-route append (tree paste/replay, batch insertion)
      // carries the new tail into this window in its own commit, and the keeper's
      // existing bottom pin (no row anchor) holds it without any gesture. Reading
      // anywhere else keeps the committed range and its held row unchanged.
      let atPhysicalBottom = false
      try {
        const container = scrollContainerRef.current
        if (container) atPhysicalBottom = isExactlyAtNewest(readScrollMetrics(container))
      } catch {
        atPhysicalBottom = false
      }
      const expansionOptions = {
        ...(retainMessageId ? { retainMessageId } : {}),
        atPhysicalBottom
      }
      // One commit, one decision: the reconcile intent below derives the window
      // AND the appended-tail follow verdict from the SAME single-model pass,
      // so the keeper consequence can never disagree with the derivation.
      // Geometry consequence of that same decision, resolved before the rows
      // mount: following only mounts the appended tail, while the pinned bottom
      // stays the shared keeper's. A keeper that still holds a row anchor (the
      // previous resident tail an older-page pagination left behind is the
      // common case) keeps that row's offset through the insertion and leaves
      // the appended rows below the fold, so at the measured physical bottom —
      // where there is no reading position to preserve — the commit suspends the
      // row keeper to the bottom semantic first. Pure controller intent: the
      // keeper's own layout/mutation hold still owns the scroll write.
      const reconcileTransition = applyWindowTransition({
        kind: 'reconcile',
        messages,
        previousMessages: previousMessagesRef.current,
        currentWindow,
        options: expansionOptions
      })
      if (reconcileTransition.kind !== 'reconciled') return
      const reconciledWindow = reconcileTransition.window
      const newDisplayMessages = reconciledWindow.displayMessages

      if (
        !areMessageArraysIdentical(currentDisplayMessages, newDisplayMessages) ||
        currentWindow !== reconciledWindow
      ) {
        if (reconcileTransition.followsAppendedTail) {
          suspendKeeperForAppendedTailBottom(controller, { topicId: topic.id, route: routeRef.current })
        }
        applyMessageWindow(reconciledWindow)
      }
    } finally {
      // Advance previous snapshot synchronously in the same layout phase.
      previousMessagesRef.current = messages
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, displayCount])

  // Fold-marker grounding for navigation: marker-only, never auto-expand.
  // A folded row has no mounted `message-<id>` row; its collapsed block stands
  // in with `[data-folded-message-ids]` (token list including the hidden id).
  // Status/element below read that mounted marker from the DOM. No projection
  // refs are needed here; opening a block is manual-only via
  // `expandedFoldSectionIds` owned by the conversation surface.

  /**
   * Check the DOM status of a message element.
   * - 'visible': element exists and is displayed
   * - 'hidden': element exists but is hidden
   * - 'missing': element not in DOM (needs loading, or fold-hidden — see
   *   `navigationTargetStatus`)
   */
  const checkElement = useCallback((messageId: string): 'visible' | 'hidden' | 'missing' => {
    const el = document.getElementById(`message-${messageId}`)
    if (!el) return 'missing'
    if (window.getComputedStyle(el).display === 'none') return 'hidden'
    return 'visible'
  }, [])

  // Marker-only fold grounding: a hidden message is positioned on its mounted
  // collapsed marker, never by expanding. Selection ranges and keyboard moves
  // passing through a hidden member never expand it; only a manual expand
  // gesture (the block's own expand control) changes browse state. `settle`
  // below allows the mounted marker to settle; the transaction never fakes
  // `not-found`/`cancelled` for a mounted marker and never takes a parallel
  // scroll owner — the single navigation scroll remains the only writer.
  const resolveFoldMarkerInScope = useCallback(
    (messageId: string): HTMLElement | null => {
      try {
        const scope = scrollContainerRef.current ?? (typeof document !== 'undefined' ? document : null)
        if (!scope) return null
        return findFoldedMarkerElement(messageId, scope as unknown as Document)
      } catch {
        return null
      }
    },
    [scrollContainerRef]
  )
  /**
   * Physical element one navigation target is positioned on.
   * An existing `message-<id>` row wins; otherwise the mounted collapsed
   * marker standing in for that hidden id (if any). No second presentation
   * object is ever fabricated.
   */
  const resolveNavigationTargetElement = useCallback(
    (messageId: string): HTMLElement | null => getMessageRowById(messageId) ?? resolveFoldMarkerInScope(messageId),
    [resolveFoldMarkerInScope]
  )
  /**
   * Fold-aware navigation target status.
   * An existing row keeps exactly the existing `#message-<id>` semantics. A
   * row with no mounted element is `visible` when its collapsed marker is
   * mounted (the marker is the settled target), else `missing` (a genuinely
   * unloaded target the window has to load). There is no `hidden` answer on
   * this path: navigation never expands, so a hidden member is located via
   * its marker instead of being revealed.
   */
  const navigationTargetStatus = useCallback(
    (targetId: string): 'visible' | 'hidden' | 'missing' => {
      const status = checkElement(targetId)
      if (status !== 'missing') return status
      return resolveFoldMarkerInScope(targetId) ? 'visible' : 'missing'
    },
    [checkElement, resolveFoldMarkerInScope]
  )
  /**
   * Fold reveal is intentionally a no-op: navigation only locates the mounted
   * collapsed marker and never writes `expandedFoldSectionIds`. Only a manual
   * expand (the block's own control) opens a block; selection ranges and
   * keyboard moves through hidden members never expand.
   */
  const revealNavigationTarget = useCallback(async (_targetId: string): Promise<void> => undefined, [])

  const settleNavigationDom = useCallback(() => {
    return new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
  }, [])

  const cancelNavigationLoadsAndTimers = useCallback(() => {
    clearTimeoutTimer('loadMoreMessages')
    clearTimeoutTimer('loadNewerMessages')
    cancelActiveLoads()
  }, [cancelActiveLoads, clearTimeoutTimer])

  /**
   * Controlled progression for the search landing (Cmd/Ctrl+F).
   *
   * History: the viewport used to be a `column-reverse` scroller whose valid
   * `scrollTop` range was NEGATIVE (`0` was the newest bottom), and native
   * smooth scrolling (`scrollTo({ behavior: 'smooth' })`) accepted such a write
   * but never animated it. The scroller is now ordinary normal flow, where
   * native smooth scrolling is viable, so this manual animator is a REMOVABLE
   * legacy path: it is left in place unchanged so navigation timing stays
   * byte-identical in this stage. It produces one positional write per frame
   * along an ease-out curve, on the SAME scroll owner, inside the SAME
   * navigation transaction — no global `scroll-behavior`, no second scroll
   * owner, no suppression window.
   *
   * The returned promise IS the transaction's completion signal: it must not
   * finish — nor hand the viewport to the keeper/snapshot — while the viewport is
   * still travelling, otherwise it would record pre-animation geometry and
   * release ownership mid-flight.
   *
   * - `'completed'`: the final position was written (exactly `top`).
   * - `'interrupted'`: the user took the viewport over (wheel / touch / key on the
   *   container) or a newer navigation superseded this one. The step loop stops
   *   immediately and writes nothing more, so the user's own movement is never
   *   rewound and a superseded animation never continues toward the older hit.
   */
  const animateSearchMatchScroll = useCallback(
    (
      container: HTMLElement,
      top: number,
      token: MessageViewportNavigationToken
    ): Promise<'completed' | 'interrupted'> =>
      new Promise((resolve) => {
        const from = container.scrollTop
        if (!Number.isFinite(top) || !Number.isFinite(from)) {
          resolve('interrupted')
          return
        }
        const distance = Math.abs(top - from)
        const duration = Math.min(
          SEARCH_MATCH_MOTION_MAX_DURATION_MS,
          SEARCH_MATCH_MOTION_MIN_DURATION_MS + distance * SEARCH_MATCH_MOTION_MS_PER_PX
        )
        let settled = false
        let rafId = 0
        /**
         * Clock origin is the FIRST painted frame, not the call: the main thread
         * can be busy with the window/settle/commit work that preceded the write,
         * and a wall-clock origin would then find the whole duration already
         * elapsed and degrade the journey to a teleport.
         */
        let animationStart: number | null = null

        const cleanup = () => {
          if (rafId) cancelAnimationFrame(rafId)
          rafId = 0
          container.removeEventListener('wheel', onUserTakeover, true)
          container.removeEventListener('touchstart', onUserTakeover, true)
          container.removeEventListener('keydown', onUserTakeover, true)
        }

        const finish = (outcome: 'completed' | 'interrupted') => {
          if (settled) return
          settled = true
          cleanup()
          resolve(outcome)
        }

        const onUserTakeover = () => finish('interrupted')

        const step = () => {
          rafId = 0
          if (settled) return
          // Detached container or a newer navigation owns the viewport now:
          // stop where the movement currently is and never continue.
          if (!container.isConnected || !isCurrentNavigation(token)) {
            finish('interrupted')
            return
          }
          if (animationStart === null) animationStart = performance.now()
          const elapsed = performance.now() - animationStart
          if (elapsed >= duration) {
            try {
              container.scrollTop = top
            } catch {
              finish('interrupted')
              return
            }
            finish('completed')
            return
          }
          // Ease-out cubic: immediate departure, settling arrival. Monotonic, so
          // no frame ever passes the target and comes back.
          const progress = elapsed / duration
          const eased = 1 - (1 - progress) ** 3
          const nextTop = from + (top - from) * eased
          try {
            container.scrollTop = nextTop
          } catch {
            finish('interrupted')
            return
          }
          rafId = requestAnimationFrame(step)
        }

        container.addEventListener('wheel', onUserTakeover, true)
        container.addEventListener('touchstart', onUserTakeover, true)
        container.addEventListener('keydown', onUserTakeover, true)
        rafId = requestAnimationFrame(step)
      }),
    [isCurrentNavigation]
  )

  /**
   * Edit-selection follow eligibility: the resolved physical row of a `group`
   * intent is already resident AND visible in the displayed window, and the
   * controller would accept an interaction adoption right now (unowned, clean
   * DOM provenance, adoptable phase).
   *
   * This is exactly the condition under which the generic navigation
   * transaction has nothing left to do but wait: no window change is needed
   * (`chooseNavigationWindow` returns null for a displayed target), no fold
   * reveal is needed (visible), and no DOM settle is needed (already rendered).
   * Everything else — a target outside the displayed window, a collapsed row,
   * a detached container, an owned/dirty controller — keeps the existing
   * asynchronous navigation unchanged.
   */
  const canFollowResidentSelectionEndpoint = useCallback(
    (intent: Extract<MessageNavigationIntent, { kind: 'group' }>): boolean => {
      try {
        if (unmountedRef.current) return false
        if (!controller.canAcceptUserScrollWrite()) return false
        const resolved = resolveMessageNavigation(messagesRef.current, intent)
        if (!resolved || resolved.kind !== 'message') return false
        if (checkElement(resolved.targetId) !== 'visible') return false
        const live = scrollContainerRef.current
        return Boolean(live && live.isConnected)
      } catch {
        return false
      }
    },
    [checkElement, controller, scrollContainerRef]
  )

  const runTransaction = useCallback(
    /**
     * `residentFollow` selects the resident-follow transaction shape: the
     * endpoint row is already resident and visible, so the geometry write runs
     * before any dispatch, commit, frame, timer or reveal — nothing a repeat key
     * can outrun stands between the input and the scroll. Currency gates,
     * controller adoption and the keeper handoff are the SAME code as the
     * ordinary transaction; everything that needs a window change, a fold reveal
     * or a settle is gated out by `canFollowResidentSelectionEndpoint` and keeps
     * the unchanged asynchronous path.
     */
    (
      intent: MessageNavigationIntent,
      options?: {
        residentFollow?: boolean
        /**
         * Positioning-only landing element (search matches): the matched text
         * inside the target row. Resolved at write time and validated against
         * the live container; when it is unusable the transaction falls back
         * to the row. It never changes the adopted anchor identity — that
         * stays the target row, so the route keeps a stable reading position.
         */
        landing?: () => SearchMatchLanding | null
        /**
         * Projection-boundary completeness this navigation's own around read
         * proved (absent for a zero-read resident target, where the committed
         * window's own edge-coincident fact stands in). Stage-local to THIS
         * transaction: never stored, never reused by a later navigation.
         */
        windowAuthority?: WindowTransitionAuthority
      }
    ) => {
      const residentFollow = options?.residentFollow === true
      // Route/epoch currency bound at call time: the actual DOM scroll below
      // rechecks topic/route/controller-epoch/unmounted plus a new genuine
      // interaction before mutating, so a topic/branch swap or a later real
      // wheel across the transaction awaits cancels the stale scrollTo the
      // new container instead of scrolling it. Token-only `isCurrent` alone
      // cannot cover this (same token can survive a route swap).
      const topicAtStart = topicIdRef.current
      const routeAtStart = routeRef.current
      const ctrlEpochAtStart = controller.currentEpoch
      let interactionAtStart: number | null = null
      let interactionGenAtStart: number | null = null
      try {
        interactionAtStart = controller.activeInteractionToken?.interactionId ?? null
      } catch {
        interactionAtStart = null
      }
      try {
        interactionGenAtStart = controller.activeInteractionDeclareGeneration ?? null
      } catch {
        interactionGenAtStart = null
      }
      return runMessageNavigationTransaction(intent, {
        begin: (token, targetId, source, alignment) => {
          // Resident selection follow reports its own completion synchronously:
          // the geometry is already written by the time this runs (see
          // `resident`), so it only has to dispatch the same navigation state an
          // ordinary transaction would, and needs no commit to prove currency —
          // the begin dispatch itself supersedes any older navigation.
          if (residentFollow) {
            viewportDispatch({ type: 'navigation/begin', token, targetId, source, alignment })
            return true
          }
          const generation = viewportStateRef.current.navigation.generation
          const committed = waitForNavigationCommit(token, generation)
          viewportDispatch({ type: 'navigation/begin', token, targetId, source, alignment })
          return committed
        },
        isCurrent: isCurrentNavigation,
        cancelLoadsAndTimers: cancelNavigationLoadsAndTimers,
        resolve: (requestedIntent) => resolveMessageNavigation(messagesRef.current, requestedIntent),
        prepareWindow: (resolved) =>
          chooseNavigationWindow(
            messagesRef.current,
            viewportStateRef.current.window,
            resolved,
            displayCount,
            options?.windowAuthority
          ),
        applyWindow: (token, window) => {
          const initialState = viewportStateRef.current
          const committed = viewportCommitWaiterRef.current.wait(
            initialState,
            (committedState) => {
              if (committedState.navigation.token !== token) return false
              return committedState.window === window ? true : null
            },
            VIEWPORT_COMMIT_TIMEOUT_MS
          )
          viewportDispatch({ type: 'navigation/apply-window', token, window })
          return committed
        },
        getTargetStatus: navigationTargetStatus,
        revealTarget: revealNavigationTarget,
        settleDom: settleNavigationDom,
        beginProgrammaticScroll: async (token) => {
          viewportDispatch({ type: 'navigation/phase', token, phase: 'scrolling' })
          return beginScroll('programmatic', {})
        },
        scroll: (resolved, token) => {
          // Currency gate immediately before the DOM mutation: superseded
          // (topic/route/epoch/unmounted), detached container, or a new
          // genuine interaction since entry all skip the programmatic write
          // so the user's actual geometry wins and no stale scrollTo lands
          // on the new container. Skips return truthful outcomes so the
          // transaction cancels without finish/savePosition (no false success).
          // The same gate is re-evaluated after a moving (animated) write, so a
          // change DURING the movement cancels before the anchor/snapshot
          // handoff instead of adopting another route's geometry.
          const stillCurrent = (): boolean => {
            try {
              if (unmountedRef.current) return false
            } catch {
              return false
            }
            try {
              if (topicIdRef.current !== topicAtStart || routeRef.current !== routeAtStart) return false
            } catch {
              return false
            }
            try {
              if (controller.currentEpoch !== ctrlEpochAtStart) return false
            } catch {
              return false
            }
            try {
              const cur = controller.activeInteractionToken?.interactionId ?? null
              if (cur !== interactionAtStart) return false
            } catch {
              return false
            }
            try {
              const curGen = controller.activeInteractionDeclareGeneration ?? null
              if (curGen !== interactionGenAtStart) return false
            } catch {
              return false
            }
            try {
              const container = scrollContainerRef.current
              if (!container || !container.isConnected) return false
            } catch {
              return false
            }
            return true
          }
          if (!stillCurrent()) return 'cancelled' as const
          const live = scrollContainerRef.current
          if (!live) return 'cancelled' as const
          // Same-route message navigation live-anchor handoff (single
          // implementation, used by every message path): the scroll above moves
          // the viewport but never installs the post-scroll row anchor, so the
          // keeper would keep holding the old live anchor (bottom null or a
          // stale row) and pull back on the next Resize/Mutation. Install the
          // actual navigated row synchronously — before any keeper observer can
          // repin — through the existing gesture-free row keeper
          // (`adoptInteractionViewport`, which keeps the row even in bottom
          // vicinity, unlike the send/bottom programmatic path). Navigation
          // to a user ID is a reading row, never an auto-resume follow.
          // Fail-closed: currency skips above already returned without touching
          // the DOM, so reaching here proves entry currency; a
          // missing/unmeasurable physical target or a controller refusal
          // (owned/dirty/route/epoch/phase) adopts nothing and commits
          // nothing — never a false success. No new scroll
          // owner/controller/lifecycle/state.
          // `messageId` is the navigated message identity itself: fold is
          // message-level, so the anchor is always that stable row and the
          // route keeps a stable reading row. A row still hidden by a
          // collapsed block is never measured or adopted — the reveal above is
          // the only reason it could exist, and a missing/unmeasurable element
          // fails closed here.
          const adoptRowAnchor = (messageId: string): MessageNavigationScrollOutcome => {
            try {
              const targetEl = resolveNavigationTargetElement(messageId)
              if (!targetEl) return 'not-found' as const
              if (!targetEl.isConnected) return 'not-found' as const
              try {
                if (!live.contains(targetEl)) return 'not-found' as const
              } catch {
                return 'not-found' as const
              }
              try {
                if (window.getComputedStyle(targetEl).display === 'none') return 'not-found' as const
              } catch {
                return 'not-found' as const
              }
              let containerTop = NaN
              let targetTop = NaN
              try {
                containerTop = live.getBoundingClientRect().top
                targetTop = targetEl.getBoundingClientRect().top
              } catch {
                return 'not-found' as const
              }
              if (!Number.isFinite(containerTop) || !Number.isFinite(targetTop)) return 'not-found' as const
              const intraRowOffset = targetTop - containerTop
              if (!Number.isFinite(intraRowOffset)) return 'not-found' as const
              const postScrollTop = live.scrollTop
              if (typeof postScrollTop !== 'number' || !Number.isFinite(postScrollTop)) return 'not-found' as const
              let atBottom = false
              try {
                atBottom = isAtFlowBottom(readScrollMetrics(live), FLOW_BOTTOM_THRESHOLD_PX)
              } catch {
                atBottom = false
              }
              try {
                if (controller.currentEpoch !== ctrlEpochAtStart) return 'cancelled' as const
              } catch {
                return 'cancelled' as const
              }
              try {
                const curId = controller.activeInteractionToken?.interactionId ?? null
                if (curId !== interactionAtStart) return 'cancelled' as const
                const curGen = controller.activeInteractionDeclareGeneration ?? null
                if (curGen !== interactionGenAtStart) return 'cancelled' as const
              } catch {
                return 'cancelled' as const
              }
              const out = controller.adoptInteractionViewport(
                { topicId: topicAtStart, route: routeAtStart },
                {
                  messageId,
                  intraRowOffset,
                  scrollTop: postScrollTop,
                  isAtBottom: atBottom
                },
                { expectedEpoch: ctrlEpochAtStart }
              )
              if (!out || (out as { taken?: unknown }).taken !== true) return 'cancelled' as const
              const taken = out as {
                taken: true
                routeKey: string
                snapshot: {
                  scrollTop: number
                  messageId: string | null
                  intraRowOffset: number | null
                  isAtBottom: boolean
                }
              }
              try {
                commitSnapshotForRoute(taken.routeKey, {
                  scrollTop: taken.snapshot.scrollTop,
                  anchorId: taken.snapshot.messageId,
                  messageId: taken.snapshot.messageId,
                  intraRowOffset: taken.snapshot.intraRowOffset,
                  rawScrollTop: taken.snapshot.scrollTop,
                  isAtBottom: taken.snapshot.isAtBottom
                })
              } catch {
                // fail-closed: controller state already advanced above
              }
              try {
                notifyViewport()
              } catch {
                // fail-closed: keeper reads the live anchor on its next trigger
              }
              // Actually positioned + row adopted (clamped already-visible still
              // counts — no arbitrary delta required).
              return 'success' as const
            } catch {
              return 'cancelled' as const
            }
          }
          // Search match landing (Cmd/Ctrl+F): the hit owns its own geometry —
          // exact matched text, centred in the reading band the search panel
          // leaves visible — so it does NOT go through the row-alignment path
          // below. A movement worth seeing is driven frame by frame
          // (`animateSearchMatchScroll`) and this transaction stays open until it
          // completes, so the anchor/snapshot handoff reads the settled position,
          // never a frame captured before the movement started.
          const landing = resolved.kind === 'message' ? (options?.landing?.() ?? null) : null
          if (landing && resolved.kind === 'message') {
            const plan = planSearchMatchLanding({
              container: live,
              target: document.getElementById(`message-${resolved.targetId}`),
              match: landing
            })
            if (!plan) return 'not-found' as const
            if (plan.kind === 'scroll') {
              if (plan.animate) {
                // Hand the target row to the route keeper BEFORE the movement
                // starts. Without this the keeper still holds the previous
                // anchor (bottom), pins it, and reverts every intermediate
                // position — measured: each frame's write landed and was undone
                // before the next frame, collapsing the journey into a jump.
                // With the row adopted, the keeper's hold is layout-only
                // (displacement 0 for a pure scroll), so the movement survives;
                // the adoption is repeated on the settled position below.
                if (adoptRowAnchor(resolved.targetId) !== 'success') {
                  return 'cancelled' as const
                }
                return (async () => {
                  const motion = await animateSearchMatchScroll(live, plan.top, token)
                  if (motion !== 'completed') return 'cancelled' as const
                  // A completion racing the arrival of a newer navigation must
                  // not adopt from here either: only the current navigation may
                  // hand the viewport to the keeper.
                  if (!isCurrentNavigation(token)) return 'cancelled' as const
                  if (!stillCurrent()) return 'cancelled' as const
                  return adoptRowAnchor(resolved.targetId)
                })()
              }
              try {
                live.scrollTo({ top: plan.top })
              } catch {
                return 'cancelled' as const
              }
            }
            // Already clearly visible (or a short instant write): adopt the
            // resulting position without a journey.
            return adoptRowAnchor(resolved.targetId)
          }
          const scrollOutcome = applyFlowScroll(resolved, live, (targetId, alignment) => {
            // Element lookup is the navigated row itself (fold is message-level,
            // so a reveal has already mounted it): the arithmetic below positions
            // that row. No scrollTop is written outside this single arbiter.
            const target = resolveNavigationTargetElement(targetId)
            if (!target) return 'not-found' as const
            let containerRect: { top: number }
            let elRect: { top: number; height: number }
            try {
              containerRect = live.getBoundingClientRect()
              elRect = target.getBoundingClientRect()
            } catch {
              return 'not-found' as const
            }
            const elementTopWithinContainer = elRect.top - containerRect.top + live.scrollTop
            // Normal flow: the clamped write range is `[0, scrollHeight - clientHeight]`.
            const flowMaxScrollTop = live.scrollHeight - live.clientHeight
            // Saved-offset restore (bootstrap topic-mount recovery only): the
            // SAME transaction that armed the pre-paint first placement
            // converges on the passed-through stable offset — never `start`
            // alignment. When first placement already holds the offset, the
            // write is skipped (no second write after first placement); late
            // layout drift gets exactly one convergent correction here.
            // Explicit navigations carry no offset and keep the path below.
            if (resolved.kind === 'message' && typeof resolved.restoreOffset === 'number') {
              const restoreTop = computeRestoreMessageScrollTop({
                elementTopWithinContainer,
                restoreOffset: resolved.restoreOffset,
                maxScrollTop: flowMaxScrollTop
              })
              if (restoreTop === null) return 'not-found' as const
              if (Math.abs(live.scrollTop - restoreTop) <= 1) return 'success' as const
              try {
                live.scrollTo({ top: restoreTop })
              } catch {
                return 'cancelled' as const
              }
              return 'success' as const
            }
            const top = computeFlowMessageScrollTop({
              elementTopWithinContainer,
              containerClientHeight: live.clientHeight,
              elementHeight: elRect.height,
              alignment,
              maxScrollTop: flowMaxScrollTop
            })
            if (top === null) return 'not-found' as const
            try {
              live.scrollTo({ top })
            } catch {
              return 'cancelled' as const
            }
            return 'success' as const
          })
          if (scrollOutcome !== 'success') return scrollOutcome
          // Message paths install the navigated row as the reading anchor; the
          // explicit top/bottom/scrollTop kinds keep their existing semantics
          // (explicit bottom suspends via beginSendBottom elsewhere).
          if (resolved.kind === 'message') return adoptRowAnchor(resolved.targetId)
          // Explicit top/bottom/scrollTop canonical: success when written above.
          return 'success' as const
        },
        finish: (token) => viewportDispatch({ type: 'navigation/finish', token }),
        cancel: (token) => viewportDispatch({ type: 'navigation/cancel', token }),
        // Resident follow shape: geometry first, state dispatch afterwards (see
        // the transaction runner). The ordinary path keeps every barrier.
        resident: residentFollow
      })
    },
    [
      animateSearchMatchScroll,
      beginScroll,
      cancelNavigationLoadsAndTimers,
      controller,
      displayCount,
      isCurrentNavigation,
      navigationTargetStatus,
      notifyViewport,
      resolveNavigationTargetElement,
      revealNavigationTarget,
      scrollContainerRef,
      settleNavigationDom,
      viewportDispatch,
      waitForNavigationCommit
    ]
  )

  /**
   * Bounded wait until the Redux projection / React commit observably contains
   * the target (via `messagesRef`, which syncs in the `[messages]` effect after
   * render). Bounded by timeout, never infinite; no DOM scroll, no transaction
   * copy. Returns true when observable, false on stale/superseded/timeout.
   */
  const waitForProjectionCommit = useCallback(
    async (targetId: string, isStale: () => boolean, timeoutMs = 2000): Promise<boolean> => {
      const startedAt = Date.now()
      for (;;) {
        if (isStale()) return false
        if (messagesRef.current.some((m) => m.id === targetId)) return true
        if (Date.now() - startedAt >= timeoutMs) return false
        await new Promise<void>((resolve) => setTimeout(resolve, 16))
      }
    },
    []
  )

  // Route-local stable snapshots update from any stable viewport — user
  // scrolls via `handleScroll`, same-route imperative navigation via
  // `navigateAndSave` below, and programmatic restores via the explicit
  // stable commit on completion. No input-gated fence: a successful
  // programmatic restore is itself a valid stable viewport.
  /**
   * Shared target-load stage for message navigation (FULL + PREPARE stages).
   *
   * Canonical around-window ensure → atomic staged publication (blocks, then
   * merged messages + route capability in ONE Redux commit) → wait until the
   * Redux projection/React commit observably contains the target. No scroll,
   * no controller touch — both the executing transaction and the bootstrap
   * prepare entry run this SAME stage with the SAME publication shape.
   *
   * Bootstrap-PREPARE single flight (`viaRouteThunk: true`): only the
   * injected around read changes — it is served by the unique deferred entry
   * `dispatchDeferredRouteWindowRead` (the thunk publishes nothing, this
   * stage keeps its merge publication). The wrapper's sync prefix registers
   * the execution in `pendingRouteRestoreByTopic` BEFORE its first await
   * (map handoff point), so a later same-topic same-route
   * `loadTopicMessagesThunk` adopts the same in-flight read under the
   * shared requestSeq instead of fetching a competing latest — and a
   * completed loadTopic leaves no entry so this fetches fresh. The FULL
   * path omits the flag and keeps the direct window read unchanged.
   * Joint-resident adoption note: `loadTopicMessagesThunk` adopting the same
   * pending raw promise is the joint resident-bootstrap authority (its own
   * `publishResidentComplete` under the dispatch-source publication
   * generation), not a receipt steal of this stage's merge publish. Both
   * commits check the same generations; each publishes at most once under
   * its own authority, sharing the in-flight read without a second fetch,
   * deadlock, or duplicate publish.
   *
   * Terminal contract (never hangs): `ready` (resident or committed), stale
   * `cancelled`, authoritative missing `not-found` (single toast, same as the
   * legacy path), retryable `error` (mapped to `cancelled` so pending is
   * preserved). Stale/superseded completions never publish. No DB knowledge
   * leaks beyond the injected read.
   */
  const ensureNavigationTargetReady = useCallback(
    async (args: {
      targetId: string
      topicIdAtStart: string
      routeAtStart: string | null
      isStale: () => boolean
      // Bootstrap-PREPARE single-flight selector: when true the injected
      // around read is served by the unique deferred entry
      // `dispatchDeferredRouteWindowRead`. The FULL path omits it and keeps
      // the direct read.
      viaRouteThunk?: boolean
      // Proven-registration handoff: invoked synchronously inside the deferred
      // entry after it proved this dispatch's own registration (same-tick route
      // + promise identity), before the first await settles, so the prepare
      // baseline can adopt the dispatch-source applicability generation.
      // Receives only the proven registration — the caller neither reads the
      // pending map nor repeats the proof. Pure local baseline only; never
      // writes the resident registry.
      onDeferredRegistration?: (registration: DeferredRouteWindowRegistration) => void
      // Request-local structure handoff for the PREPARE deferred around
      // receipt. Called only after the committed projection is observable;
      // it records the payload for the final apply, never accepts it here.
      onDeferredStructureReady?: (handoff: DeferredNavigationStructureHandoff) => void
    }): Promise<NavigationTargetReadiness> => {
      const { targetId, topicIdAtStart, routeAtStart, isStale } = args
      // Deferred receipt for the PREPARE around read (merge publication only).
      // The response flows through `ensureMessageLoaded` for its canonical
      // union/rebase merge (loaded intersection + capability/hasMore
      // semantics preserved); `toDeferredJointPayload` is NOT used here.
      // The shared pure checker `isDeferredRouteWindowReceiptCurrent` guards
      // the final merge commit below.
      let viaRouteReceipt: DeferredRouteWindowReceipt | null = null
      const ensured = await ensureMessageLoaded(topicIdAtStart, targetId, {
        getExistingMessages: () => messagesRef.current,
        readAroundWindow: async (request) => {
          if (args.viaRouteThunk === true) {
            // Bootstrap-PREPARE single flight via the unique deferred entry.
            // The wrapper proves this dispatch's registration in its sync prefix
            // and hands it to the caller for local resident-baseline adoption;
            // the same receipt binds that registration for the final currency
            // check. Merge publication below stays the staged merge (never the
            // joint rebase payload).
            const receipt = await dispatchDeferredRouteWindowRead(
              dispatch,
              () => store.getState(),
              topicIdAtStart,
              routeAtStart,
              {
                kind: 'around',
                anchorMessageId: targetId,
                before: (request as { before?: number }).before ?? NAVIGATION_VISUALLY_OLDER_GROUPS,
                after: (request as { after?: number }).after ?? NAVIGATION_VISUALLY_NEWER_GROUPS
              },
              { onRegistrationProven: args.onDeferredRegistration }
            )
            if (!receipt) {
              // Thunk stale discard (superseded / route-moved / current-moved /
              // deleted / generation mismatch): the deferred thunk published
              // nothing — throw so the loader maps it to retryable `error`
              // (and the stage to `cancelled`, preserving pending). The
              // loader's own post-fetch stale gate runs first when it trips.
              throw new Error('around route read discarded as stale')
            }
            viaRouteReceipt = receipt
            return receipt.response
          }
          const { dbService } = await import('@renderer/services/db')
          // Navigation reads address the current route (never main by
          // default when a branch is active).
          const routedRequest: FetchMessagesWindowRequest = { ...request, branchId: routeAtStart }
          try {
            const response = (await runTopicWindowRead(topicIdAtStart, 'around', () =>
              dbService.fetchMessagesWindow(routedRequest)
            )) as unknown as FetchMessagesWindowResponse
            return response
          } catch (err) {
            // Rethrow: a rejected around read is never swallowed here.
            throw err
          }
        },
        isStaleBeforeFetch: () => isStale() || routeRef.current !== routeAtStart,
        isStaleAfterFetch: () => isStale() || routeRef.current !== routeAtStart
      })

      if (ensured.status === 'cancelled') return { status: 'cancelled' }
      if (ensured.status === 'resident') {
        if (isStale()) {
          return { status: 'cancelled' }
        }
        return { status: 'ready' }
      }
      if (ensured.status === 'not-found') {
        if (isStale()) {
          return { status: 'cancelled' }
        }
        // Authoritative missing: single user-visible toast per navigate call.
        // No retry loop here, so no toast storm. Pending clears via the
        // existing `result !== 'cancelled'` path in bootstrap/event handlers.
        window.toast.error(tRef.current('history.error.message_not_found'))
        return { status: 'not-found' }
      }
      if (ensured.status === 'error') {
        // Retryable transport/unknown/malformed: log already emitted in the
        // loader (privacy-safe, no IDs). Preserve pending by mapping to
        // `cancelled`; no user toast (no suitable generic key — log only).
        return { status: 'cancelled' }
      }

      if (isStale()) {
        return { status: 'cancelled' }
      }

      // Final receipt currency gate (PREPARE deferred path only): the same
      // receipt that carried the around read must still be current against
      // seq/route/topic/deletion/generation currency. Stale → zero merge
      // publication, preserving pending. Reuses the shared pure checker;
      // field building stays the loader's merge (never rebase payload).
      if (args.viaRouteThunk === true) {
        if (!viaRouteReceipt || !isDeferredRouteWindowReceiptCurrent(() => store.getState(), viaRouteReceipt)) {
          return { status: 'cancelled' }
        }
      }

      // Atomic staged publication (blocks then merged messages + route
      // capability in ONE Redux commit, synchronously with no interleaving
      // await). `messagesWindowMerged` unions the response-window capability
      // into the same-route resident set so no intermediate all-immutable
      // frame is published. No manual `messagesRef` assignment: the
      // transaction below runs only after the projection commit is observable.
      // Read-only window hydration: must not invalidate the semantic closure.
      if (ensured.blocks.length > 0) {
        dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(ensured.blocks), topicIdAtStart)))
      }
      dispatch(
        newMessagesActions.messagesWindowMerged({
          topicId: topicIdAtStart,
          messages: ensured.messages,
          route: routeAtStart,
          mutableMessageIds: ensured.mutableMessageIds ?? []
        })
      )

      const committed = await waitForProjectionCommit(targetId, isStale)
      if (!committed) {
        return { status: 'cancelled' }
      }
      if (isStale()) {
        return { status: 'cancelled' }
      }
      // Handoff only (no acceptance): the same receipt's structure travels
      // with THIS navigation to the final apply, where currency/session/
      // intent guards are re-checked before the provider sees it. Calling
      // this after the merge + projection wait keeps staged or cancelled
      // results out of the writer.
      // Widened deliberately: this closure-local receipt is assigned inside the
      // injected read above, which the checker does not track as a flow edge.
      const committedReceipt = viaRouteReceipt as DeferredRouteWindowReceipt | null
      if (args.viaRouteThunk === true && committedReceipt && args.onDeferredStructureReady) {
        args.onDeferredStructureReady({
          receipt: committedReceipt,
          structure: toDeferredChromeStructure(committedReceipt),
          reference: committedReceipt.response.reference ?? null
        })
      }

      return {
        status: 'ready',
        ...(ensured.authoritative ? { authoritative: ensured.authoritative } : {})
      }
    },
    [applyMessageWindow, dispatch, waitForProjectionCommit]
  )
  /**
   * Unified stable-ID navigation entry point (single assembly site).
   *
   * Resident targets run the existing transaction directly (zero reads).
   * Missing message-ID targets are first ensured through the canonical
   * around-window loader (target topic activated, Messages mounted): one
   * `fetchMessagesWindow({kind:'around'})` read, strictly validated and
   * atomically merged (message+blocks), published, then — only after the Redux
   * projection/React commit observably contains the target — the same existing
   * transaction resolves. Stale/superseded completions never publish nor
   * navigate. `error` (transport/unknown/malformed) maps to `cancelled` so the
   * pending identity is preserved; only authoritative `not-found`/`success`
   * clears pending. No DB knowledge in the transaction itself.
   */
  const navigate = useCallback(
    (intent: MessageNavigationIntent, landing?: () => SearchMatchLanding | null) => {
      // Explicit navigation invalidates any pending shared interaction hold:
      // the navigation owns viewport geometry from here.
      try {
        controller.clearInteractionIntent()
      } catch {}
      if (intent.kind === 'group') {
        // Edit-selection follow (Shift+Arrow / single-cursor movement): the
        // endpoint is a resident visible row in every ordinary case, and the
        // generic transaction's commit/frame/scroll barrier is what a repeat key
        // outruns. Resident endpoints therefore take the same transaction with
        // its barrier dependencies resolved synchronously; everything the
        // barrier exists for (window load, fold reveal, settle) is gated out by
        // `canFollowResidentSelectionEndpoint` and falls back to the unchanged
        // asynchronous navigation below.
        return runTransaction(intent, {
          residentFollow: canFollowResidentSelectionEndpoint(intent),
          landing
        })
      }
      if (intent.kind !== 'message') return runTransaction(intent, { landing })
      const targetId = intent.targetId
      if (messagesRef.current.some((m) => m.id === targetId)) return runTransaction(intent, { landing })

      return (async () => {
        const navigateEpochAtStart = ++navigateEpochRef.current
        const topicIdAtStart = topicIdRef.current
        const transitionEpochAtStart = transitionEpochRef.current
        const deletionGenAtStart = captureDeletionGeneration(topicIdAtStart)
        const residentGenAtStart = captureResidentGeneration(() => store.getState(), topicIdAtStart)

        const isStale = (): boolean => {
          // Live current-topic read: catches switches even when the closure
          // topic.id is fixed (A→B→A included via transition epoch below).
          // No viewport topicGeneration check here: the generation advances
          // asynchronously via topic/reset after a switch, so a bootstrap
          // navigate started with the pre-reset generation would falsely
          // self-stale when the reset commits. Transition epoch + live topic
          // already cover switches without this race.
          if (topicIdRef.current !== topicIdAtStart) return true
          if (navigateEpochRef.current !== navigateEpochAtStart) return true
          if (transitionEpochRef.current !== transitionEpochAtStart) return true
          if (isDeletionStale(topicIdAtStart, deletionGenAtStart)) return true
          if (
            shouldDiscardPaginationForResident(
              residentGenAtStart,
              captureResidentGeneration(() => store.getState(), topicIdAtStart)
            )
          ) {
            return true
          }
          return false
        }

        const routeAtStart = routeRef.current
        // Shared target-load stage (FULL path): ensure → publish → observable
        // projection. The bootstrap prepare entry below runs this SAME stage,
        // then its prepare-only transaction instead of the executing one here.
        const readiness = await ensureNavigationTargetReady({
          targetId,
          topicIdAtStart,
          routeAtStart,
          isStale
        })
        if (readiness.status === 'not-found') return 'not-found' as const
        if (readiness.status !== 'ready') return 'cancelled' as const

        return runTransaction(intent, {
          landing,
          ...(readiness.authoritative ? { windowAuthority: readiness.authoritative } : {})
        })
      })()
    },
    [canFollowResidentSelectionEndpoint, controller, ensureNavigationTargetReady, runTransaction]
  )

  /**
   * User-initiated navigate-and-save: runs a navigation transaction and
   * persists the resulting scroll position on success.
   *
   * Only call this from user-initiated navigation entry points
   * (button clicks, keyboard shortcuts, message navigation).
   * Internal triggers (SEND_MESSAGE, bootstrap restore)
   * must use `navigate` directly without persistence.
   */
  const navigateAndSave = useCallback(
    (intent: MessageNavigationIntent, landing?: () => SearchMatchLanding | null) => {
      // S3.1 Blocker 2 correction: capture the transition epoch at invocation
      // so a topic change during the async navigation suppresses persistence.
      // Without this, savePosition would write to the new topic's scroll key,
      // overwriting its position with stale data from the previous topic.
      const saveEpoch = transitionEpochRef.current
      const readingToken = ++readingAnchorNavigateTokenRef.current
      readingAnchorPendingTargetRef.current =
        intent.kind === 'message' ? { navigateToken: readingToken, targetId: intent.targetId } : null
      scheduleReadingAnchor()
      const pending = navigate(intent, landing)
      void Promise.resolve(pending).then((result) => {
        if (transitionEpochRef.current !== saveEpoch) return
        // Same-route user navigation: the resulting viewport is stable, so
        // persist it under the current (displayed) route key.
        if (shouldPersistNavigationResult(result)) savePosition()
      })
      void Promise.resolve(pending).finally(() => {
        clearReadingAnchorPendingTarget(readingToken)
      })
    },
    [navigate, savePosition, clearReadingAnchorPendingTarget, scheduleReadingAnchor]
  )
  /**
   * Bootstrap-only PREPARE navigation entry (explicit stage contract).
   *
   * Runs the shared target-load stage (`ensureNavigationTargetReady`: same
   * ensure → publish → observable-projection as the FULL path) and then the
   * prepare-only transaction (`prepareMessageNavigationTarget`: resolve →
   * window commit → settle → visibility gate, navigation token closed on
   * every exit). 0 scroll writes, 0 controller adoption — it can never hit
   * the owned-active refusal that the executing scroll path meets while the
   * bootstrap fetch-hold owns the viewport. The SAME bootstrap epoch then
   * goes to the existing first-placement → aligned → reveal → stable commit;
   * never a new epoch, never a release/re-acquire, never an owner relaxation.
   *
   * Terminal contract: `prepared` (projection committed, token closed),
   * `not-found` (authoritative missing, token closed), `cancelled`
   * (stale/throw, token closed) — never a permanently hidden transition.
   */
  const runPrepareOnlyTransaction = useCallback(
    (
      intent: MessageNavigationIntent,
      structureHandoff?: PrepareNavigationStructureHandoff,
      /**
       * Projection-boundary completeness the shared target-load stage proved for
       * the projection this window derives from (absent for a zero-read resident
       * target, where the committed window's own edge-coincident fact stands in).
       * Request-local to this prepare call; never stored or reused.
       */
      windowAuthority?: WindowTransitionAuthority
    ): Promise<MessageNavigationPrepareStatus> => {
      return prepareMessageNavigationTarget(intent, {
        begin: (token, targetId, source, alignment) => {
          const generation = viewportStateRef.current.navigation.generation
          const committed = waitForNavigationCommit(token, generation)
          viewportDispatch({ type: 'navigation/begin', token, targetId, source, alignment })
          return committed
        },
        isCurrent: isCurrentNavigation,
        cancelLoadsAndTimers: cancelNavigationLoadsAndTimers,
        resolve: (requestedIntent) => resolveMessageNavigation(messagesRef.current, requestedIntent),
        prepareWindow: (resolved) => {
          const prepared = chooseNavigationWindow(
            messagesRef.current,
            viewportStateRef.current.window,
            resolved,
            displayCount,
            windowAuthority
          )
          // A deferred around receipt may already have reached the ordinary
          // reconcile apply before this transaction resumes. In that case the
          // current window legitimately covers the target; reapply the SAME
          // window object so this transaction still has one guarded final
          // commit to co-accept its structure. Without a handoff this remains
          // the original zero-apply behavior.
          if (!prepared && structureHandoff && resolved.kind === 'message') {
            const currentWindow = viewportStateRef.current.window
            if (currentWindow?.displayMessages.some((message) => message.id === resolved.targetId)) {
              return currentWindow
            }
          }
          return prepared
        },
        applyWindow: (token, window) => {
          const initialState = viewportStateRef.current
          const committed = viewportCommitWaiterRef.current.wait(
            initialState,
            (committedState) => {
              if (committedState.navigation.token !== token) return false
              return committedState.window === window ? true : null
            },
            VIEWPORT_COMMIT_TIMEOUT_MS
          )
          // Final acceptance gate, immediately before the window is committed.
          // The handoff is request-local; revalidate it against live currency
          // and the same controller session/route intent that owns this
          // bootstrap transition. A cancelled/late/target-missing result
          // leaves the provider untouched (the window dispatch itself keeps
          // its existing semantics — never drop loaded messages or replace
          // the scroll path here). Provider accept and window/apply are in
          // the same synchronous batch, matching the four deferred sites.
          if (structureHandoff && isCurrentNavigation(token)) {
            const handoff = structureHandoff
            const routeIntent = controller.currentIntent
            try {
              if (
                handoff.topicId === handoff.receipt.topicId &&
                handoff.route === handoff.receipt.route &&
                handoff.topicId === topicIdRef.current &&
                handoff.route === routeRef.current &&
                controller.currentEpoch === handoff.sessionEpoch &&
                controller.isSessionCurrent(handoff.sessionEpoch) &&
                controller.currentPhase === 'fetch-hold' &&
                routeIntent !== null &&
                routeIntent.topicId === handoff.topicId &&
                routeIntent.targetRoute === handoff.route &&
                isDeferredRouteWindowReceiptCurrent(() => store.getState(), handoff.receipt) &&
                handoff.structure !== null
              ) {
                acceptCommittedStructure(
                  handoff.topicId,
                  handoff.route,
                  handoff.structure,
                  handoff.reference,
                  handoff.receipt.routeGeneration
                )
              }
            } catch {
              // Fail-closed: a malformed/stale handoff is never published.
            }
          }
          viewportDispatch({ type: 'navigation/apply-window', token, window })
          return committed
        },
        getTargetStatus: navigationTargetStatus,
        revealTarget: revealNavigationTarget,
        settleDom: settleNavigationDom,
        cancel: (token) => viewportDispatch({ type: 'navigation/cancel', token })
      }).then((result) => result.status)
    },
    [
      cancelNavigationLoadsAndTimers,
      controller,
      displayCount,
      isCurrentNavigation,
      navigationTargetStatus,
      acceptCommittedStructure,
      revealNavigationTarget,
      settleNavigationDom,
      viewportDispatch,
      waitForNavigationCommit
    ]
  )

  /**
   * Bootstrap prepare entry: shared staleness contract (per-call navigate
   * epoch + transition epoch + deletion/resident generations, same as the
   * FULL path), then the shared target-load stage, then the prepare-only
   * transaction. Non-message intents (bottom/top/scrollTop restores) take the
   * prepare-only transaction directly (zero reads, same as the FULL path).
   */
  const prepareNavigationTarget = useCallback(
    (intent: MessageNavigationIntent): Promise<MessageNavigationPrepareStatus> => {
      // Explicit navigation invalidates any pending shared interaction hold:
      // the navigation owns viewport geometry from here.
      try {
        controller.clearInteractionIntent()
      } catch {}
      if (intent.kind !== 'message') return runPrepareOnlyTransaction(intent)
      const targetId = intent.targetId
      if (messagesRef.current.some((m) => m.id === targetId)) return runPrepareOnlyTransaction(intent)

      return (async (): Promise<MessageNavigationPrepareStatus> => {
        const navigateEpochAtStart = ++navigateEpochRef.current
        const topicIdAtStart = topicIdRef.current
        const transitionEpochAtStart = transitionEpochRef.current
        const deletionGenAtStart = captureDeletionGeneration(topicIdAtStart)
        const residentGenAtStart = captureResidentGeneration(() => store.getState(), topicIdAtStart)
        // Request-local handoff slot for the deferred around receipt. Only
        // this navigation's closure can see it; no module state/cache/event.
        let structureHandoff: PrepareNavigationStructureHandoff | null = null
        const sessionEpoch = controller.currentEpoch
        // Adoptable baseline: starts at the pre-dispatch capture and moves to
        // the dispatch-source applicability generation only through the
        // registration the deferred entry itself proved for this dispatch. Any
        // unrelated resident advance still stales. Local variable only — never
        // dispatches or writes the resident registry.
        let residentGenBaseline = residentGenAtStart
        const isStale = (): boolean => {
          if (topicIdRef.current !== topicIdAtStart) return true
          if (navigateEpochRef.current !== navigateEpochAtStart) return true
          if (transitionEpochRef.current !== transitionEpochAtStart) return true
          if (isDeletionStale(topicIdAtStart, deletionGenAtStart)) return true
          if (
            shouldDiscardPaginationForResident(
              residentGenBaseline,
              captureResidentGeneration(() => store.getState(), topicIdAtStart)
            )
          ) {
            return true
          }
          return false
        }

        const routeAtStart = routeRef.current
        const readiness = await ensureNavigationTargetReady({
          targetId,
          topicIdAtStart,
          routeAtStart,
          isStale,
          viaRouteThunk: true,
          onDeferredRegistration: (registration) => {
            // Same-request adoption: the deferred entry hands over exactly the
            // registration it proved for this dispatch (route + promise
            // identity, same tick), so the local baseline needs no map read and
            // no second proof. An unrelated resident advance still stales; the
            // resident registry is never written.
            residentGenBaseline = registration.publicationGeneration
          },
          onDeferredStructureReady: (deferredHandoff) => {
            structureHandoff = {
              ...deferredHandoff,
              topicId: topicIdAtStart,
              route: routeAtStart,
              sessionEpoch
            }
          }
        })
        if (readiness.status === 'not-found') return 'not-found'
        if (readiness.status !== 'ready') return 'cancelled'

        return runPrepareOnlyTransaction(intent, structureHandoff ?? undefined, readiness.authoritative)
      })()
    },
    [controller, ensureNavigationTargetReady, runPrepareOnlyTransaction]
  )

  // 滚动到指定消息组
  const scrollToGroup = useCallback(
    (askId: string) => {
      navigateAndSave({ kind: 'group', groupId: askId, source: 'group' })
    },
    [navigateAndSave]
  )

  // 已渲染的消息组 id 集合，用于限制键盘选择范围
  const visibleGroupIds = useMemo(() => {
    return new Set(displayMessages.map((m) => (m.role === 'assistant' ? (m.askId ?? m.id) : m.id)).filter(Boolean))
  }, [displayMessages])

  // NOTE: 如果设置为平滑滚动会导致滚动条无法跟随生成的新消息保持在底部位置
  const scrollToBottom = useCallback(() => {
    // Explicit bottom navigation re-enables bottom follow: suspend any
    // incompatible prior row keeper to the bottom semantic BEFORE the
    // navigation scroll runs (same suspension as the send-bottom intent),
    // so keeper layout/mutation holds pin the bottom through the scroll
    // and subsequent insertion/stream instead of pulling back to the old
    // reading row. Fail-closed: when the suspension refuses (owned/dirty/
    // route/epoch drift) the navigation below still runs with its existing
    // behavior.
    try {
      const target = { topicId: topicIdRef.current, route: routeRef.current }
      if (controller.beginSendBottom(target, { expectedEpoch: controller.currentEpoch })) {
        notifyViewport()
      }
    } catch {
      // fail-closed: navigation below still runs
    }
    // Explicit back-to-bottom only re-enters follow for the CURRENT response;
    // the streaming auto-stop cap still applies. If that reply's top-edge
    // arrival is still ahead it stops at arrival; if already reached/passed it
    // follows to the reply's end without a yank. Set synchronously before the
    // navigation/keeper can observe growth; a new send clears it below.
    try {
      anchorMaintainerRef.current.noteManualBottomResume(getActiveStreamingReplyId())
    } catch {
      // fail-closed: navigation below still runs
    }
    navigateAndSave({ kind: 'bottom', source: 'imperative' })
  }, [controller, getActiveStreamingReplyId, navigateAndSave, notifyViewport])

  /**
   * Explicit send intent (SEND_MESSAGE): only the matching topic may
   * reposition this displayed route; unrelated topic sends are ignored. The
   * shared `runSendBottomIntent` binds entry topic/route/epoch/window plus
   * the genuine interaction id, suspends the prior row keeper to the bottom
   * semantic before scrolling, runs the currency-bound bottom navigation
   * (stale route/epoch or a later real wheel skips the scroll), then adopts
   * the bottom viewport through the gesture-free programmatic path so the
   * keeper pins the bottom (not the old reading position) through
   * insertion/stream. No synthetic user gesture is declared, no genuine
   * interaction session is closed, and no write-suppression blankets real
   * input by this path.
   */
  const autoScrollToBottom = useCallback(
    (payload?: { topicId?: string }) => {
      // A new send re-arms auto-stop for the incoming response. Unrelated
      // topic sends keep the current response's resume state untouched.
      if (!payload?.topicId || payload.topicId === topic.id) {
        try {
          anchorMaintainerRef.current.clearManualBottomResume()
        } catch {
          // fail-closed: send-bottom intent proceeds unchanged
        }
      }
      void runSendBottomIntent(payload, topic.id, {
        controller,
        navigateToBottom: () => navigate({ kind: 'send-bottom', source: 'imperative' }),
        captureSnapshot,
        commitSnapshot: (routeKey, snapshot) => {
          try {
            commitSnapshotForRoute(routeKey, {
              scrollTop: snapshot.scrollTop,
              anchorId: snapshot.messageId,
              messageId: snapshot.messageId,
              intraRowOffset: snapshot.intraRowOffset,
              rawScrollTop: snapshot.scrollTop,
              isAtBottom: snapshot.isAtBottom
            })
          } catch {
            // fail-closed: controller state already advanced above
          }
        },
        notifyViewport,
        setSuppressUserWrite: (suppress) => {
          suppressUserWriteRef.current = suppress
        },
        getSelectedTopicId: () => topicIdRef.current,
        getSelectedRoute: () => routeRef.current,
        getWindowId: () => {
          try {
            const w = viewportStateRef.current.window as {
              oldestMessageId?: unknown
              newestMessageId?: unknown
              displayMessages?: unknown[]
            } | null
            return windowIdentityKey(w)
          } catch {
            return null
          }
        },
        getActiveInteractionId: () => {
          try {
            return controller.activeInteractionToken?.interactionId ?? null
          } catch {
            return null
          }
        },
        getActiveInteractionGeneration: () => {
          try {
            return controller.activeInteractionDeclareGeneration
          } catch {
            return null
          }
        },
        getLastInteractionDeclareGeneration: () => {
          try {
            return controller.lastUserIntentDeclareGeneration
          } catch {
            return null
          }
        },
        isUnmounted: () => unmountedRef.current
      })
    },
    [captureSnapshot, controller, navigate, notifyViewport, topic.id]
  )

  const scrollToTop = useCallback(() => {
    navigateAndSave({ kind: 'top', source: 'imperative' })
  }, [navigateAndSave])

  const scrollToContextBoundary = useCallback(() => {
    if (contextBoundaryMessageId) {
      void navigate({ kind: 'message', targetId: contextBoundaryMessageId, source: 'imperative', alignment: 'start' })
    } else {
      // No boundary exists — fall through to topic oldest
      void navigate({ kind: 'top', source: 'imperative' })
    }
  }, [navigate, contextBoundaryMessageId])

  const scrollToMessageById = useCallback(
    (messageId: string) => {
      navigateAndSave({ kind: 'message', targetId: messageId, source: 'imperative' })
    },
    [navigateAndSave]
  )

  const previousUserMessage = useCallback(
    (currentMessageId: string) => {
      const targetId = resolveAdjacentUserMessage(messagesRef.current, currentMessageId, 'older')
      if (targetId) {
        navigateAndSave({ kind: 'message', targetId, source: 'imperative' })
      } else {
        navigateAndSave({ kind: 'top', source: 'imperative' })
      }
    },
    [navigateAndSave]
  )

  const nextUserMessage = useCallback(
    (currentMessageId: string) => {
      const targetId = resolveAdjacentUserMessage(messagesRef.current, currentMessageId, 'newer')
      if (targetId) {
        navigateAndSave({ kind: 'message', targetId, source: 'imperative' })
      } else {
        navigateAndSave({ kind: 'bottom', source: 'imperative' })
      }
    },
    [navigateAndSave]
  )

  /**
   * Chat search (Cmd/Ctrl+F) positioning entry point.
   *
   * A ContentSearch hit is a text range inside a rendered row, while the scroll
   * owner here is `#messages` and the reading position belongs to the viewport
   * navigation authority. A generic element scroll therefore targets the wrong
   * owner and is reverted by the route keeper (bottom pin / stale row anchor) on
   * the next layout or mutation pass. Routing the hit through the same explicit
   * navigation transaction — matched text as landing geometry, its row as the
   * adopted anchor — positions the exact hit under the search panel (including
   * several hits inside one long row), animates a long movement, and makes the
   * settled viewport this route's stable position, so it survives settle, growth,
   * next/previous hits and search close.
   *
   * The hit is handed over as a descriptor, not a resolved element: only the
   * transaction may measure it, and it must measure at write time.
   *
   * Returns `false` when the hit has no owning row in the live container, so the
   * caller keeps its generic fallback.
   */
  const scrollToSearchMatch = useCallback(
    (match: SearchMatchLanding): boolean => {
      try {
        if (!match) return false
        const container = scrollContainerRef.current
        if (!container || !container.isConnected) return false
        // Anchor identity comes from the row that owns the hit text; the range is
        // preferred because the element may be a whole paragraph shared by
        // several hits, while both resolve to the same owning row.
        const range = match.range && match.range.startContainer.isConnected ? match.range : null
        const anchorNode: Node | null = range ? range.startContainer : match.element
        if (!anchorNode) return false
        if (!container.contains(anchorNode)) return false
        const messageId = resolveMessageRowIdForNode(anchorNode, container)
        if (!messageId) return false
        navigateAndSave({ kind: 'message', targetId: messageId, source: 'imperative', alignment: 'start' }, () => match)
        return true
      } catch {
        return false
      }
    },
    [navigateAndSave, scrollContainerRef]
  )

  useImperativeHandle(ref, () => ({
    scrollToMessageById,
    scrollToBottom,
    scrollToTop,
    scrollToContextBoundary,
    previousUserMessage,
    nextUserMessage,
    scrollToSearchMatch
  }))

  useEffect(() => {
    const unsubscribes = [
      EventEmitter.on(EVENT_NAMES.SEND_MESSAGE, autoScrollToBottom),
      EventEmitter.on(EVENT_NAMES.SCROLL_TO_BOTTOM, scrollToBottom),
      EventEmitter.on(EVENT_NAMES.COPY_TOPIC_IMAGE, async () => {
        await captureScrollableAsBlob(scrollContainerRef, async (blob) => {
          if (blob) {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
          }
        })
      }),
      EventEmitter.on(EVENT_NAMES.EXPORT_TOPIC_IMAGE, async (targetTopic?: Topic) => {
        // The menu emits the topic it belongs to. Image export reads that
        // topic's complete snapshot from Main and renders it caller-locally, so
        // the resident windowed projection, the viewport window/pagination and
        // the live scroll container are neither the content source nor mutated.
        const exportTopic = targetTopic?.id ? targetTopic : topic
        // Route is bound to the same topic and frozen at export start: the
        // addressed topic's own active route is read once from the store, so a
        // target topic never borrows this topic's branch, and a route switch
        // during the async capture cannot change what this export renders.
        // `null` is the main route and is passed through unchanged.
        const exportBranchId = selectActiveBranchId(store.getState(), exportTopic.id)
        // Loaded on demand: the export renderer (and the message presentation
        // graph it reuses) is only needed when an image export actually runs.
        const { captureTopicExportImage } = await import('./topicExportImage')
        const outcome = await captureTopicExportImage({
          topic: exportTopic,
          branchId: exportBranchId,
          width: scrollContainerRef.current?.clientWidth
        })
        switch (outcome.status) {
          case 'busy':
            window.toast.warning(t('message.warn.export.exporting'))
            return
          case 'captured': {
            // Saving (and the export target directory) is owned by the shared
            // export helper; the capture only produces the PNG data URL.
            const saved = await saveExportImage(removeSpecialCharactersForFileName(exportTopic.name), outcome.dataUrl)
            if (saved) window.toast.success(t('chat.topics.export.image_saved'))
            return
          }
          case 'empty':
            logger.warn(`[EXPORT_TOPIC_IMAGE] topic ${exportTopic.id} has no messages to export`)
            return
          case 'too-large':
            // The capture helper already surfaced the explicit dimension
            // rejection through its own user-facing error.
            return
          case 'failed':
            logger.error('[EXPORT_TOPIC_IMAGE] failed to export topic image', outcome.error as Error)
            window.toast.error(t('message.error.unknown'))
        }
      }),
      EventEmitter.on(EVENT_NAMES.NEW_BRANCH, async (messageId: string) => {
        const newTopic = getDefaultTopic(assistant.id)
        newTopic.name = topic.name
        // A topic cloned from another topic starts protected: its inherited
        // title is not a fresh default, so automatic naming must not rename it.
        newTopic.isAutoNamingEligible = false

        try {
          // The branch topic must exist in SQLite with its
          // assistantId before it is exposed to Redux via addTopic below.
          await ensureOrdinaryTopicOwnership(newTopic.id, assistant.id, newTopic.name, false)
        } catch (error) {
          logger.error('Failed to establish SQLite ownership for branch topic', error as Error)
          return
        }

        await branchFromAnchorMessage(messagesRef.current, messageId, {
          createBranchByAnchor: async (anchorId) => {
            addTopic(newTopic)
            return await createTopicBranchByAnchor(topic.id, anchorId, newTopic)
          },
          onMessageNotFound: () => {
            logger.error(`[NEW_BRANCH] Message not found: ${messageId}`)
          },
          onSuccess: () => {
            setActiveTopic(newTopic)
            void Promise.resolve(autoRenameTopic(assistant, newTopic.id)).catch((error: unknown) =>
              logger.error('autoRenameTopic failed', error as Error)
            )
            // Branch inheritance (docs/adr/context-window.md §9) via the authority
            // resolver: one metadata-only `chatdb:resolve-context-closure`
            // (intent `inherit`, `detail: 'anchor'`) call maps the parent's
            // persisted anchor by index into the new branch with clamp,
            // falling back to the target default when the source anchor is
            // invalid. No loaded messageIds group lists. Main never persists
            // settings; only the non-stale returned anchor is persisted
            // (empty branch stays anchorless). Metadata-only anchor responses
            // carry no messages/blocks and never enter normal Redux.
            void (async () => {
              try {
                const latestAssistant = (() => {
                  try {
                    return store.getState().assistants.assistants.find((a) => a.id === assistant.id) ?? assistant
                  } catch {
                    return assistant
                  }
                })()
                const latestSettings = getAssistantSettings(latestAssistant)
                // In-chat Copy Topic clones the active route's effective
                // prefix: the source anchor is read under the route key and
                // resolved as that route's source branch.
                const sourceRoute = routeRef.current
                const sourceAnchorKey =
                  typeof sourceRoute === 'string' && sourceRoute.length > 0 ? `${topic.id}:${sourceRoute}` : topic.id
                const sourceAnchor = latestSettings.contextWindowAnchor?.[sourceAnchorKey]
                const sourceKey =
                  sourceAnchor && (sourceAnchor as { kind: string; groupKey: string }).kind === 'active'
                    ? (sourceAnchor as { kind: string; groupKey: string }).groupKey
                    : null
                const response = await dbService.resolveContextClosure({
                  topicId: newTopic.id,
                  intent: 'inherit',
                  sourceTopicId: topic.id,
                  sourceBranchId: sourceRoute,
                  sourceAnchorGroupKey: sourceKey,
                  contextCount: latestSettings.contextCount ?? null,
                  currentAnchorGroupKey: null,
                  detail: 'anchor'
                })
                const resolved = response.resolvedAnchorGroupKey
                if (resolved === null || resolved === undefined) {
                  return
                }
                // Stale guard: only persist when the new branch still has no
                // anchor (the inherit call captured a null target anchor).
                const freshAssistant = (() => {
                  try {
                    return store.getState().assistants.assistants.find((a) => a.id === assistant.id) ?? assistant
                  } catch {
                    return assistant
                  }
                })()
                const freshSettings = getAssistantSettings(freshAssistant)
                const freshAnchor = freshSettings.contextWindowAnchor?.[newTopic.id] as
                  | { kind: string; groupKey: string }
                  | undefined
                if (freshAnchor?.kind === 'active') {
                  return
                }
                updateAssistantSettings({
                  contextWindowAnchor: {
                    ...freshSettings.contextWindowAnchor,
                    [newTopic.id]: { kind: 'active', groupKey: resolved }
                  }
                })
              } catch (error) {
                // Inherit failure (NOT_FOUND/transport) preserves settings;
                // fall back to establishment so a non-empty branch still
                // receives an anchor without loaded-viewport decisions.
                try {
                  await ensureTopicAnchorEstablished(dispatch, store.getState, assistant.id, newTopic.id)
                } catch {
                  logger.error('[NEW_BRANCH] Failed to inherit context window anchor', error as Error)
                }
              }
            })()

            window.toast.success(t('chat.message.copy_topic.created'))
          },
          onFailure: () => {
            logger.error(`[NEW_BRANCH] Failed to create topic branch for topic ${newTopic.id}`)
            window.toast.error(t('message.branch.error'))
          }
        })
      }),
      // Cross-topic history reference creation (Reference submenu). READ-ONLY
      // SOURCE operation: Main atomically creates the target topic + its live
      // foreign prefix, so the DB row is NOT pre-created here (no orphan topic
      // on failure). The captured source route + endpoint ride as stable IDs.
      // Only after atomic creation succeeds is the target registered in Redux
      // and activated; the existing activation flow loads the window + Main
      // capability, which excludes the foreign prefix from mutation fail-closed.
      EventEmitter.on(EVENT_NAMES.NEW_REFERENCE_TOPIC, async (messageId: string) => {
        const capturedRoute = routeRef.current
        const newTopic = getDefaultTopic(assistant.id)
        newTopic.name = topic.name
        // A reference topic is a clone of the source's foreign prefix; its
        // inherited title is protected from automatic naming.
        newTopic.isAutoNamingEligible = false
        const created = await createReferencedTopicByAnchor(topic.id, capturedRoute, messageId, newTopic, assistant.id)
        if (!created) {
          logger.error(`[NEW_REFERENCE_TOPIC] Failed to create reference topic for ${messageId}`)
          window.toast.error(t('chat.message.reference.error'))
          return
        }
        addTopic(newTopic)
        setActiveTopic(newTopic)
        window.toast.success(t('chat.message.reference.created'))
      }),
      // Distinct TRUE branch creation (the ONLY true-branch creation method).
      // Forks one internal branch node at an anchor message owned by the
      // ACTIVE route (BRANCH-7 owner-only; inherited references reject
      // fail-closed with zero writes) with no prefix cloning and no sync
      // intent. New branches default to the localized New Branch name;
      // no auto-rename (the name is the branch identity shown on its fork
      // divider and the top breadcrumb). No edit-and-branch. Creating a
      // branch immediately selects it; the topic stays fixed (never
      // addTopic/setActiveTopic — branches are not topics).
      EventEmitter.on(EVENT_NAMES.NEW_TRUE_BRANCH, async (messageId: string) => {
        const defaultName = t('chat.topics.branch.default_name')
        const parentRoute = routeRef.current

        await branchFromAnchorMessage(messagesRef.current, messageId, {
          createBranchByAnchor: async (anchorId) => {
            const created = await createBranch(topic.id, parentRoute, anchorId, defaultName)
            if (created === null) return false
            // Immediately select the new route on the same logical topic,
            // then load its (empty-suffix) effective route via a windowed
            // `latest` read (never a fork-point read). Claimed locally so the
            // external-invalidation effect stays out of this path. The new
            // branch explicitly lands at latest/bottom (tail vicinity),
            // never above the fork point.
            loadedRouteRef.current = claimLoadedRoute(created.branchId)
            dispatch(activeBranchSet({ topicId: topic.id, branchId: created.branchId }))
            requestTopicBranches(dispatch, topic.id)
            const topicIdAtCreate = topic.id
            const newRoute = created.branchId
            const routeWindow = (await dispatch(
              loadRouteMessagesThunk(topicIdAtCreate, newRoute, { kind: 'latest' })
            )) as unknown as FetchMessagesWindowResponse | void
            if (topicIdRef.current !== topicIdAtCreate || routeRef.current !== newRoute) return true
            let newRouteAuthoritative: WindowTransitionAuthority | undefined = undefined
            try {
              const loaded = (selectLoadedMessagesForTopic(store.getState(), topicIdAtCreate) ?? []) as Message[]
              if (loaded.length > 0) {
                // The read's own declaration, carrying the rows it declared:
                // applied through the same edge-scoping gate as every other
                // authority source, so a tail that changed since the read never
                // borrows this read's paging end.
                const authoritative: WindowTransitionAuthority | undefined = routeWindow?.window
                  ? readWindowAuthority(routeWindow.window)
                  : undefined
                newRouteAuthoritative = authoritative
                const landingTransition = applyWindowTransition({
                  kind: 'latest',
                  messages: loaded,
                  budget: displayCount,
                  ...(authoritative ? { authoritative } : {})
                })
                if (landingTransition.kind !== 'window') return true
                const latestWindow = landingTransition.window
                // New-branch landing (route switch, no fetch-hold session):
                // provenance-bound rebase with window proof — never a bare
                // dispatch bypassing rendered. No snapshot write: the fresh
                // route keeps its deterministic bottom default until genuine
                // user scrolling establishes one.
                const wid = windowIdentityKey(latestWindow) ?? `newbranch-${topicIdAtCreate}`
                viewportDispatch({ type: 'window/apply', window: latestWindow })
                try {
                  if (!controller.programmaticOwned) {
                    controller.rebaseClean({ topicId: topicIdAtCreate, route: newRoute }, wid)
                    notifyViewport()
                  }
                } catch {
                  // fail-closed: projection already applied above
                }
              }
            } catch {
              // fail-closed: loaded projection already rebased; viewport keeps prior window
            }
            // Explicit latest/bottom positioning with local write suppression
            // so the bottom snap is never recorded as a user scroll.
            suppressUserWriteRef.current = true
            try {
              await navigate({ kind: 'bottom', source: 'imperative' })
            } finally {
              suppressUserWriteRef.current = false
            }
            // The creation selects the new route outside any fetch-hold session
            // (existing new-branch-landing semantics preserved): the rebase
            // above already proved rendered == displayed == new route, so
            // later freezes/keeper writes use the new route's key — never the
            // stale outgoing key. No snapshot write: the fresh route keeps
            // its deterministic bottom default until genuine user scrolling
            // establishes one.
            if (topicIdRef.current === topicIdAtCreate && routeRef.current === newRoute) {
              // The explicit bottom navigate above rebuilds its window via the
              // generic navigation path (derived flags only) and would discard
              // the authoritative paging flags just published. This is a
              // navigation re-assert, not a read: re-declare the same read's
              // declaration (its flags AND the rows it declared) through the
              // shared edge-scoping gate, so a tail that changed in between
              // keeps derived traversal instead of borrowing this read's end.
              // Same displayMessages identity (tail), flags only; stale guards
              // above already ensure route currency.
              try {
                if (newRouteAuthoritative) {
                  const reloaded = (selectLoadedMessagesForTopic(store.getState(), topicIdAtCreate) ?? []) as Message[]
                  if (reloaded.length > 0) {
                    const repairTransition = applyWindowTransition({
                      kind: 'latest',
                      messages: reloaded,
                      budget: displayCount,
                      authoritative: newRouteAuthoritative
                    })
                    if (repairTransition.kind === 'window') {
                      viewportDispatch({ type: 'window/apply', window: repairTransition.window })
                    }
                  }
                }
              } catch {
                // fail-closed: navigate's window stands; pagination stays derived
              }
              notifyViewport()
            }
            return true
          },
          onMessageNotFound: () => {
            logger.error(`[NEW_TRUE_BRANCH] Message not found: ${messageId}`)
          },
          onSuccess: () => {
            window.toast.success(t('chat.message.true_branch.created'))
          },
          onFailure: () => {
            logger.error(`[NEW_TRUE_BRANCH] Failed to create branch in topic ${topic.id}`)
            window.toast.error(t('message.true_branch.error'))
          }
        })
      }),
      EventEmitter.on(
        EVENT_NAMES.EDIT_CODE_BLOCK,
        async (data: { msgBlockId: string; codeBlockId: string; newContent: string }) => {
          const { msgBlockId, codeBlockId, newContent } = data

          const msgBlock = messageBlocksSelectors.selectById(store.getState(), msgBlockId)

          if (msgBlock && isTextLikeBlock(msgBlock) && msgBlock.type !== MessageBlockType.ERROR) {
            try {
              const updatedRaw = updateCodeBlock(msgBlock.content, codeBlockId, newContent)
              const updatedBlock: MessageBlock = {
                ...msgBlock,
                content: updatedRaw,
                updatedAt: new Date().toISOString()
              }

              // Persist FIRST (SQLite via atomic thunk), THEN update Redux.
              // If persistence fails, Redux is untouched — editor can retry.
              // consumeFileCleanupResult is consumed inside updateMessageAndBlocksThunk
              // when blockIdsToDelete are non-empty; for block-only upserts the cleanup
              // result is empty and consumed trivially.
              const cleanup = await dispatch(
                updateMessageAndBlocksThunk(topic.id, { id: msgBlock.messageId }, [updatedBlock])
              )
              // Consume FileCleanupResult exactly once at the caller.
              await consumeFileCleanupResult(cleanup)

              // Redux AFTER successful SQLite persistence
              dispatch(
                withClosureTopics(updateOneBlock({ id: msgBlockId, changes: { content: updatedRaw } }), topic.id)
              )

              window.toast.success(t('code_block.edit.save.success'))
            } catch (error) {
              logger.error(
                `Failed to save code block ${codeBlockId} content to message block ${msgBlockId}:`,
                error as Error
              )
              window.toast.error(t('code_block.edit.save.failed.label'))
            }
          } else {
            logger.error(
              `Failed to save code block ${codeBlockId} content to message block ${msgBlockId}: no such message block or the block doesn't have a content field`
            )
            window.toast.error(t('code_block.edit.save.failed.label'))
          }
        }
      ),
      EventEmitter.on(EVENT_NAMES.NAVIGATE_TO_MESSAGE, async (messageId: string) => {
        // Capture epoch for stale-completion rejection and ownership release.
        const navEpoch = transitionEpochRef.current
        if (unmountedRef.current || transitionEpochRef.current !== navEpoch || topicIdRef.current !== topic.id) {
          return
        }
        let eventOwner: (PendingNavigationOwner & { transitionEpoch: number }) | null = null
        const { source, result } = await handlePendingNavigateEvent(topic.id, messageId, {
          getPending: getPendingNavigate,
          isPendingInFlight: (pending) => {
            const owner = pendingNavigationOwnerRef.current
            return owner !== null && owner.transitionEpoch === navEpoch && isSamePendingNavigateTarget(owner, pending)
          },
          onStart: (target) => {
            const previous = pendingNavigationOwnerRef.current
            if (
              previous?.source === 'bootstrap' &&
              previous.transitionEpoch === navEpoch &&
              previous.sessionEpoch !== undefined &&
              !isSamePendingNavigateTarget(previous, target)
            ) {
              // A different explicit target supersedes bootstrap's fetch-hold.
              failVisibleTransition(previous.sessionEpoch)
            }
            eventOwner = { ...target, source: 'event', transitionEpoch: navEpoch }
            pendingNavigationOwnerRef.current = eventOwner
            bootstrapPhaseRef.current = 'pending-in-flight'
          },
          // Epoch-guard the clear so a stale matched event cannot consume a
          // current-transition pending identity.
          clearPending: (expected) => {
            if (transitionEpochRef.current !== navEpoch) return false
            return clearPendingNavigate(expected)
          },
          navigate,
          onDone: () => undefined,
          onEnd: (consumedPending, navigationResult) => {
            if (!eventOwner || pendingNavigationOwnerRef.current !== eventOwner) return
            pendingNavigationOwnerRef.current = null
            if (transitionEpochRef.current !== navEpoch) return
            // A completed explicit event owns this mount cycle. A cancelled or
            // failed event leaves a still-pending target retryable by bootstrap.
            bootstrapPhaseRef.current =
              consumedPending ||
              navigationResult === 'success' ||
              navigationResult === 'not-found' ||
              getPendingNavigate() === null
                ? 'done'
                : 'idle'
          }
        })
        if (transitionEpochRef.current !== navEpoch) {
          void source
          return
        }
        if (shouldPersistNavigationResult(result)) savePosition()
        void source
      })
    ]

    return () => unsubscribes.forEach((unsub) => unsub())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    assistant,
    dispatch,
    scrollToBottom,
    autoScrollToBottom,
    failVisibleTransition,
    navigate,
    savePosition,
    topic,
    createReferencedTopicByAnchor,
    addTopic,
    setActiveTopic
  ])

  // Single bootstrap presentation fact source. Both cold-start lanes below
  // call the same gate with these live facts; there is no per-call-site list
  // of presentation conditions. `filesPath` comes from the existing runtime
  // store; the gate consults the existing App_Info IPC only when it is empty.
  const getBootstrapPresentationFacts = useCallback((): BootstrapPresentationFacts => {
    const runtime = (store.getState() as unknown as { runtime?: { filesPath?: string } }).runtime
    const live = bootstrapPresentationRef.current
    return {
      topicId: live.topicId,
      filesPath: runtime?.filesPath,
      contextClosureDetermined: live.contextClosureDetermined,
      contextBoundaryMessageId: live.contextBoundaryMessageId,
      // MessagesContent computes the render plan after this outer render; read
      // its live mirror here so a resident boundary cannot be mistaken for an
      // out-of-window boundary on the first gate sample.
      contextBoundaryDividerKey: bootstrapContextDividerKeyRef.current,
      contextAnchorGroupKey: live.contextAnchorGroupKey,
      contextHasMessages: live.contextHasMessages
    }
  }, [bootstrapContextDividerKeyRef])

  const readBootstrapAppInfoFilesPath = useCallback(async (): Promise<string | null> => {
    try {
      const info = await window.api.getAppInfo()
      return typeof info?.filesPath === 'string' && info.filesPath.length > 0 ? info.filesPath : null
    } catch {
      // A failed read is a determined "no filesPath" outcome, never a hang.
      return null
    }
  }, [])

  // One guard factory for the two cold-start lanes: session epoch, topic,
  // route, mount AND the transition epoch. The gate is armed only here; runtime
  // topic switches / activation sessions / ordinary pending reveals use the
  // existing route pipeline and never enter this wait.
  const makeBootstrapRevealGuard = useCallback(
    (transitionEpochAtArm: number, sessionEpoch: number, routeAtArm: string | null, topicIdAtArm: string) => () =>
      transitionEpochRef.current === transitionEpochAtArm &&
      isRestoreTargetValid({
        topicMatch: topicIdRef.current === topicIdAtArm,
        routeMatch: routeRef.current === routeAtArm,
        mounted: !unmountedRef.current,
        epochCurrent: controller.currentEpoch === sessionEpoch
      }),
    [controller]
  )

  // Default/latest opens no controller session, so its guard has no session
  // epoch to compare: an unrelated controller session opened by the route
  // pipeline must not strand the mount-only hide. Transition epoch + topic +
  // route + mount still reject any callback that outlived this bootstrap.
  const makeBootstrapDefaultGuard = useCallback(
    (transitionEpochAtArm: number, routeAtArm: string | null, topicIdAtArm: string) => () =>
      transitionEpochRef.current === transitionEpochAtArm &&
      topicIdRef.current === topicIdAtArm &&
      routeRef.current === routeAtArm &&
      !unmountedRef.current,
    []
  )

  /**
   * Unified topic bootstrap: determines the initial navigation intent with strict priority.
   *   matching pending > saved restore > default (latest)
   * Only one transaction is started per mount cycle.
   */
  useEffect(() => {
    const pendingAtEffect = getPendingNavigate()
    // Decision-time saved source (single read): the bootstrap session and the
    // final stable commit reuse THIS object, never a live re-read that a
    // mid-flight write may have overwritten.
    const savedAtDecision = savedRestoreHandledRef.current ? null : getSavedPosition()
    const decision = resolveBootstrapDecision({
      phase: bootstrapPhaseRef.current,
      isTopicReadBusy,
      topicId: topic.id,
      pending: pendingAtEffect,
      savedPosition: savedAtDecision,
      savedRestoreHandled: savedRestoreHandledRef.current
    })

    if (decision.action === 'wait') return

    if (decision.action === 'done') {
      if (!bootstrapDefaultHidden) {
        bootstrapPhaseRef.current = 'done'
        return
      }
      // Default/latest cold-start lane: same unified gate, no new controller
      // session. The mount-only hide (see bootstrapDefaultHidden) keeps the
      // first reveal off-screen until presentation + geometry settle; this
      // continuation only releases it. Runtime switches never arm this state.
      const defaultTransitionEpoch = transitionEpochRef.current
      const defaultRouteAtArm = routeRef.current
      const stillDefaultTarget = makeBootstrapDefaultGuard(defaultTransitionEpoch, defaultRouteAtArm, topic.id)
      void waitForBootstrapRevealReady({
        container: scrollContainerRef.current,
        targetMessageId: null,
        isStillTarget: stillDefaultTarget,
        getPresentationFacts: getBootstrapPresentationFacts,
        readAppInfoFilesPath: readBootstrapAppInfoFilesPath
      }).then((settledForReveal) => {
        if (settledForReveal && stillDefaultTarget() && !unmountedRef.current) {
          bootstrapPhaseRef.current = 'done'
        }
        // Guard loss, supersession, timeout or normal settle all release the
        // mount-only hide; no stale callback can keep a later route hidden.
        setBootstrapDefaultHidden(false)
      })
      return
    }

    if (decision.action === 'pending') {
      const pending = pendingAtEffect!
      const activeOwner = pendingNavigationOwnerRef.current
      if (
        activeOwner?.source === 'event' &&
        activeOwner.transitionEpoch === transitionEpochRef.current &&
        isSamePendingNavigateTarget(activeOwner, pending)
      ) {
        return
      }
      bootstrapPhaseRef.current = 'pending-in-flight'
      // Capture the transition epoch at bootstrap start. If the topic changes
      // before async navigation completes (A→B→A included), reject completion.
      const bootstrapEpoch = transitionEpochRef.current
      // Atomic bootstrap: hide the target window until the pre-paint layout
      // reveal applies the first scroll. The transaction owns its own scroll
      // token; this arm only holds hook ownership + the hidden phase. Route-
      // local plan only: a missing pending target reveals at the deterministic
      // default (bottom) — never outgoing geometry.
      const pendingTarget = decision.intent.kind === 'message' ? decision.intent.targetId : null
      const pendingRouteAtArm = routeRef.current
      const pendingPlan: ViewportFirstPositionPlan = pendingTarget
        ? { kind: 'message', messageId: pendingTarget, wantOffset: null, fallbackScrollTop: null }
        : { kind: 'bottom' }
      // Fetch-hold only: the first-position plan is committed after the
      // navigation completes (same session, see below), so the pre-paint
      // attempt cannot consume it on the stale projection.
      const bootstrapRestoreEpoch = beginBootstrapFetch(topic.id, pendingRouteAtArm)
      const bootstrapOwner: PendingNavigationOwner & { transitionEpoch: number; sessionEpoch: number } = {
        ...pending,
        source: 'bootstrap',
        transitionEpoch: bootstrapEpoch,
        sessionEpoch: bootstrapRestoreEpoch
      }
      pendingNavigationOwnerRef.current = bootstrapOwner
      // Mount-level phase terminal for THIS bootstrap session. The phase is
      // mount-scoped while the session is not, so a session that ends without
      // consuming its armed pending must not close the mount while an
      // unconsumed pending identity is still retained (a newer exact target
      // included) — otherwise the retained intent can never be re-decided.
      // Only the still-installed owner may release: a newer owner (event or
      // bootstrap) owns both the owner slot and the phase. A released
      // transition epoch already reset the phase, so never write across it.
      const finishBootstrapPhase = (currencyLost: boolean): void => {
        if (pendingNavigationOwnerRef.current !== bootstrapOwner) return
        pendingNavigationOwnerRef.current = null
        if (transitionEpochRef.current !== bootstrapEpoch) return
        const livePending = getPendingNavigate()
        const retainedPending = livePending !== null && livePending.topicId === pending.topicId ? livePending : null
        const newerIntent = retainedPending !== null && !isSamePendingNavigateTarget(retainedPending, pending)
        // Same-target failure/cancel keeps its existing terminal (no retry);
        // a lost currency or a newer retained target stays retryable.
        bootstrapPhaseRef.current = retainedPending !== null && (currencyLost || newerIntent) ? 'idle' : 'done'
      }
      void prepareNavigationTarget(decision.intent)
        .then(
          async (result) => {
            // Owner loss: a newer owner (event or bootstrap) is in charge of
            // the phase, so this session releases nothing here.
            if (pendingNavigationOwnerRef.current !== bootstrapOwner) return
            if (controller.currentEpoch !== bootstrapRestoreEpoch) {
              // A newer session replaced ours in the same transition: the
              // retained pending (if any) stays retryable, never closed.
              finishBootstrapPhase(true)
              return
            }
            if (transitionEpochRef.current !== bootstrapEpoch) {
              failVisibleTransition(bootstrapRestoreEpoch)
              finishBootstrapPhase(true)
              return
            }
            // Cold-start reveal gate (pending lane, first placement only):
            // this session stays hidden in fetch-hold until the one shared
            // presentation + geometry gate says the first window is ready.
            // Delivering the plan only afterwards makes the ONE pre-paint
            // first placement measure final geometry, instead of revealing a
            // short window that a late divider/image/font then pushes down.
            // Runtime topic switches / activation / ordinary pending reveals
            // never enter this wait (see makeBootstrapRevealGuard).
            const stillPendingTarget = makeBootstrapRevealGuard(
              bootstrapEpoch,
              bootstrapRestoreEpoch,
              pendingRouteAtArm,
              topic.id
            )
            const settledForReveal = await waitForBootstrapRevealReady({
              container: scrollContainerRef.current,
              targetMessageId: pendingPlan.kind === 'message' ? pendingPlan.messageId : null,
              isStillTarget: stillPendingTarget,
              getPresentationFacts: getBootstrapPresentationFacts,
              readAppInfoFilesPath: readBootstrapAppInfoFilesPath
            })
            if (!settledForReveal || !stillPendingTarget()) {
              failVisibleTransition(bootstrapRestoreEpoch)
              finishBootstrapPhase(!controller.isSessionCurrent(bootstrapRestoreEpoch))
              return
            }
            // Same-session plan delivery: the prepare finished (it commits the
            // target projection) and this session is still current, so
            // move fetch-hold → positioning and deliver the plan. Never a new
            // epoch; a stale refusal fails visible without releasing a newer
            // owner (failVisible is epoch-gated inert for them).
            if (!commitBootstrapPositioningPlan(bootstrapRestoreEpoch, pendingPlan, topic.id, pendingRouteAtArm)) {
              if (!controller.isSessionCurrent(bootstrapRestoreEpoch)) {
                finishBootstrapPhase(true)
                return
              }
              // Same-epoch adoption: the route pipeline adopted this fetch-hold
              // and drove it past fetch-hold itself — never release another
              // driver's session; its own currency gates own the outcome.
              if (controller.currentPhase !== 'fetch-hold') {
                finishBootstrapPhase(false)
                return
              }
              failVisibleTransition(bootstrapRestoreEpoch)
              finishBootstrapPhase(false)
              return
            }
            // Placement evidence (never trust the 'success' string alone): only
            // the current transaction's actually placed target may commit. The
            // shared helper records outcome + phase together (exactly-once with
            // the pre-paint layout attempt); unplaced/refused/terminal fails
            // visible preserving the prior lawful snapshot.
            const pendingTransition = transitionPlanRef.current
            if (pendingTransition?.epoch === bootstrapRestoreEpoch) {
              // First position belongs to the pre-paint layout gate, exactly-once.
              // This completion must never attempt the plan itself: a direct
              // attempt records the outcome before the target projection commit
              // renders, so the layout pass would then exit on `outcome !== null`
              // and complete the placement on a projection that is not the
              // target's yet (the A->B->A stale-window reveal). Await the layout
              // attempt instead - resolved by the same plan ack (a real event:
              // pre-paint placement, or supersession/teardown settling it
              // unobserved), then re-gate currency exactly as before.
              const pendingRoute = pendingTransition.routeId
              const stillTarget = (): boolean =>
                isRestoreTargetValid({
                  topicMatch: topicIdRef.current === topic.id,
                  routeMatch: routeRef.current === pendingRoute,
                  mounted: !unmountedRef.current,
                  epochCurrent: controller.currentEpoch === bootstrapRestoreEpoch
                })
              const placementObserved = await awaitPlanPlacement(bootstrapRestoreEpoch, stillTarget)
              if (!placementObserved) {
                failVisibleTransition(bootstrapRestoreEpoch)
                finishBootstrapPhase(false)
                return
              }
              if (!stillTarget()) {
                failVisibleTransition(bootstrapRestoreEpoch)
                finishBootstrapPhase(false)
                return
              }
            } else if ((controller.currentPhase as string) !== 'aligned') {
              const phaseNow = controller.currentPhase as string
              if (phaseNow !== 'aligned' && phaseNow !== 'searching') {
                if (!controller.isSessionCurrent(bootstrapRestoreEpoch)) {
                  finishBootstrapPhase(true)
                  return
                }
                failVisibleTransition(bootstrapRestoreEpoch)
                finishBootstrapPhase(false)
                return
              }
            }
            if (result !== 'cancelled') {
              // Positive placement required: the attempt above (or the pre-paint
              // layout attempt it deduplicates) left aligned/searching. A success
              // string with an unplaced target never forces placed. Final empty
              // windows never commit (fail-visible preserves the lawful snapshot).
              const phaseNow = controller.currentPhase as string
              if (phaseNow !== 'aligned' && phaseNow !== 'searching') {
                failVisibleTransition(bootstrapRestoreEpoch)
                finishBootstrapPhase(false)
                return
              }
              if ((viewportStateRef.current.window?.displayMessages.length ?? 0) === 0) {
                failVisibleTransition(bootstrapRestoreEpoch)
                finishBootstrapPhase(false)
                return
              }
              if (
                topicIdRef.current !== topic.id ||
                !controller.isSessionCurrent(bootstrapRestoreEpoch) ||
                unmountedRef.current
              ) {
                failVisibleTransition(bootstrapRestoreEpoch)
                // A session that lost its currency leaves the retained pending
                // retryable; a withdrawing mount keeps the existing terminal.
                finishBootstrapPhase(!controller.isSessionCurrent(bootstrapRestoreEpoch))
                return
              }
              clearPendingNavigate(pending)
              finishBootstrapPhase(false)
              controller.revealed(bootstrapRestoreEpoch)
              notifyViewport()
              // Stable completion commit: the final visible viewport is the
              // route's stable snapshot (no user input required). Gated by the
              // same epoch; advances displayed provenance.
              commitDisplayedStable(topic.id, routeRef.current, bootstrapRestoreEpoch)
            } else {
              finishBootstrapPhase(false)
              // Cancelled transactions position nothing: terminate visibly
              // without committing (release exactly once).
              failVisibleTransition(bootstrapRestoreEpoch)
            }
          },
          (err: unknown) => {
            // Rethrow: the rejection bypass is never swallowed here.
            throw err
          }
        )
        .finally(() => {
          // Safety net only: every body exit releases through
          // `finishBootstrapPhase` (an owner loss leaves the newer owner in
          // charge and releases nothing here). A session that ended without
          // consuming its pending must not close the mount while that pending
          // identity is still retained.
          finishBootstrapPhase(true)
        })
      return
    }

    // action === 'restore'
    savedRestoreHandledRef.current = true
    bootstrapPhaseRef.current = 'done'
    // S3.1 Blocker 1 correction: capture the transition epoch for the restore
    // navigation so a stale completion does not persist under the wrong epoch.
    const restoreEpoch = transitionEpochRef.current
    // Atomic bootstrap restore: same hidden-until-positioned contract as route
    // switches. The saved intra-row offset rides in the plan so the pre-paint
    // reveal lands precisely; the transaction scroll afterwards converges.
    // Same-route fallback only: the target's own saved scrollTop, never
    // outgoing geometry. No snapshot → deterministic default below.
    // Decision-time saved source only (never a live re-read): the restore
    // session, the first-position plan offsets, and the final stable commit
    // below all reuse the same object decided above.
    const savedForPlan = savedAtDecision
    const restorePlan: ViewportFirstPositionPlan =
      decision.intent.kind === 'bottom'
        ? { kind: 'bottom' }
        : decision.intent.kind === 'message'
          ? {
              kind: 'message',
              messageId: decision.intent.targetId,
              wantOffset:
                typeof savedForPlan?.intraRowOffset === 'number' && Number.isFinite(savedForPlan.intraRowOffset)
                  ? savedForPlan.intraRowOffset
                  : null,
              fallbackScrollTop:
                savedForPlan && typeof savedForPlan.scrollTop === 'number' ? savedForPlan.scrollTop : null
            }
          : decision.intent.kind === 'scrollTop'
            ? { kind: 'scrollTop', scrollTop: decision.intent.scrollTop }
            : { kind: 'bottom' }
    // Fetch-hold only (see pending path above): the restore plan is
    // committed after the navigation completes, same session. The session
    // carries the decision-time saved source (normalized to the controller
    // snapshot shape); the pending path above carries none, so explicit
    // search/jump can never masquerade as a saved restore.
    const bootstrapRestoreEpoch = beginBootstrapFetch(topic.id, routeRef.current, toBootstrapSessionSaved(savedForPlan))
    // Immutable requested restore target: the identity + finite desired
    // offset captured from the plan BEFORE the async navigate. The
    // completion below must align + verify THIS row's geometry and commit
    // it explicitly; a live crossing-first capture would forge a neighbor
    // snapshot (row-offset 0) instead of the requested offset.
    const requestedRestoreId = restorePlan.kind === 'message' ? restorePlan.messageId : null
    const requestedRestoreOffset =
      restorePlan.kind === 'message' &&
      typeof restorePlan.wantOffset === 'number' &&
      Number.isFinite(restorePlan.wantOffset)
        ? restorePlan.wantOffset
        : null
    // Armed target route: the stale guard below must compare the CURRENT
    // route against THIS value, not against itself.
    const restoreRouteAtArm = routeRef.current
    void prepareNavigationTarget(decision.intent).then(
      async (result) => {
        if (controller.currentEpoch !== bootstrapRestoreEpoch) return
        if (transitionEpochRef.current !== restoreEpoch) {
          failVisibleTransition(bootstrapRestoreEpoch)
          return
        }
        // Cold-start reveal gate (saved-restore lane): the SAME single gate
        // as the pending lane. The hidden fetch-hold waits for first-window
        // presentation + geometry stillness, then the plan is delivered so
        // first placement (and the requested anchor's remeasure below) uses
        // final heights, not a pre-image/pre-divider container.
        const stillRestoreTarget = makeBootstrapRevealGuard(
          restoreEpoch,
          bootstrapRestoreEpoch,
          restoreRouteAtArm,
          topic.id
        )
        const settledForReveal = await waitForBootstrapRevealReady({
          container: scrollContainerRef.current,
          targetMessageId: restorePlan.kind === 'message' ? restorePlan.messageId : null,
          isStillTarget: stillRestoreTarget,
          getPresentationFacts: getBootstrapPresentationFacts,
          readAppInfoFilesPath: readBootstrapAppInfoFilesPath
        })
        if (!settledForReveal || !stillRestoreTarget()) {
          failVisibleTransition(bootstrapRestoreEpoch)
          return
        }
        // Same-session plan delivery (see pending path above): fetch-hold →
        // positioning with the requested restore plan, only now that the
        // prepare finished and the target projection is committed.
        if (!commitBootstrapPositioningPlan(bootstrapRestoreEpoch, restorePlan, topic.id, restoreRouteAtArm)) {
          if (!controller.isSessionCurrent(bootstrapRestoreEpoch)) return
          // Same-epoch adoption (see pending path above): never release
          // another driver's session.
          if (controller.currentPhase !== 'fetch-hold') return
          failVisibleTransition(bootstrapRestoreEpoch)
          return
        }
        // Same placement-evidence contract as the pending path above: never
        // trust the result string alone; unplaced/refused/terminal fails
        // visible preserving the prior lawful snapshot.
        const pendingTransition = transitionPlanRef.current
        if (pendingTransition?.epoch === bootstrapRestoreEpoch) {
          // Same contract as the pending path above: the pre-paint layout gate
          // owns first position exactly-once; this completion only awaits its
          // observation (never attempts the plan, never consumes it on a
          // projection the gate still classifies as not committed).
          const pendingRoute = pendingTransition.routeId
          const stillTarget = (): boolean =>
            isRestoreTargetValid({
              topicMatch: topicIdRef.current === topic.id,
              routeMatch: routeRef.current === pendingRoute,
              mounted: !unmountedRef.current,
              epochCurrent: controller.currentEpoch === bootstrapRestoreEpoch
            })
          const placementObserved = await awaitPlanPlacement(bootstrapRestoreEpoch, stillTarget)
          if (!placementObserved) {
            failVisibleTransition(bootstrapRestoreEpoch)
            return
          }
          if (!stillTarget()) {
            failVisibleTransition(bootstrapRestoreEpoch)
            return
          }
        } else if ((controller.currentPhase as string) !== 'aligned') {
          const phaseNow = controller.currentPhase as string
          if (phaseNow !== 'aligned' && phaseNow !== 'searching') {
            if (!controller.isSessionCurrent(bootstrapRestoreEpoch)) return
            failVisibleTransition(bootstrapRestoreEpoch)
            return
          }
        }
        // Stable completion commit (same epoch gate already checked above):
        // - Anchored restore (immutable requested id + finite desired offset):
        //   align + verify the REQUESTED row's actual geometry, then commit it
        //   explicitly via the identity commit. A failed/clamped/missing
        //   geometry fails visible preserving the prior lawful snapshot — never
        //   a fabricated identity commit, never a crossing-first capture.
        // - Anchorless/bottom/offset-less restores keep the existing
        //   capture/default commit below. Advances displayed provenance.
        if (result === 'prepared') {
          const phaseNow = controller.currentPhase as string
          if (phaseNow !== 'aligned' && phaseNow !== 'searching') {
            failVisibleTransition(bootstrapRestoreEpoch)
            return
          }
          if ((viewportStateRef.current.window?.displayMessages.length ?? 0) === 0) {
            failVisibleTransition(bootstrapRestoreEpoch)
            return
          }
          if (
            topicIdRef.current !== topic.id ||
            !controller.isSessionCurrent(bootstrapRestoreEpoch) ||
            unmountedRef.current
          ) {
            failVisibleTransition(bootstrapRestoreEpoch)
            return
          }
          if (requestedRestoreId !== null && requestedRestoreOffset !== null) {
            // Stale guard: the committed projection must still cover the
            // immutable requested target on the current route.
            let projectionCovers = false
            try {
              projectionCovers = messagesRef.current.some((m) => m.id === requestedRestoreId)
            } catch {
              projectionCovers = false
            }
            if (!projectionCovers) {
              failVisibleTransition(bootstrapRestoreEpoch)
              return
            }
            const liveForRestore = scrollContainerRef.current
            if (!liveForRestore) {
              failVisibleTransition(bootstrapRestoreEpoch)
              return
            }
            let restoreAligned = false
            let restoreDomResident = false
            let restoreRowVisible = false
            try {
              const rowEl = getMessageRowById(requestedRestoreId)
              restoreDomResident = rowEl !== null
              restoreRowVisible = checkElement(requestedRestoreId) === 'visible'
              if (rowEl && restoreRowVisible) {
                const aligned = alignRetainedViewportOnce({
                  container: liveForRestore,
                  rowEl,
                  anchorId: requestedRestoreId,
                  wantOffset: requestedRestoreOffset,
                  isAtBottom: false,
                  isRowVisible: true
                })
                restoreAligned = aligned.aligned
              } else {
                restoreAligned = false
              }
            } catch {
              restoreAligned = false
            }
            const restoreCommittable = isBootstrapRestoreAnchorCommittable({
              requestedId: requestedRestoreId,
              wantOffset: requestedRestoreOffset,
              projectionCovers,
              domResident: restoreDomResident,
              rowVisible: restoreRowVisible,
              topicMatch: topicIdRef.current === topic.id,
              routeMatch: routeRef.current === restoreRouteAtArm,
              epochCurrent: controller.isSessionCurrent(bootstrapRestoreEpoch),
              mounted: !unmountedRef.current,
              aligned: restoreAligned
            })
            if (!restoreCommittable) {
              failVisibleTransition(bootstrapRestoreEpoch)
              return
            }
            if (
              topicIdRef.current !== topic.id ||
              !controller.isSessionCurrent(bootstrapRestoreEpoch) ||
              unmountedRef.current
            ) {
              failVisibleTransition(bootstrapRestoreEpoch)
              return
            }
            controller.revealed(bootstrapRestoreEpoch)
            notifyViewport()
            // Final bootstrap restore commit consumes the canonical session
            // viewport intent (no out-of-band bottom flag).
            const anchoredCommitted = commitDisplayedStableWithAnchor(
              topic.id,
              routeRef.current,
              bootstrapRestoreEpoch,
              requestedRestoreId,
              requestedRestoreOffset
            )
            if (!anchoredCommitted && controller.isSessionCurrent(bootstrapRestoreEpoch)) {
              failVisibleTransition(bootstrapRestoreEpoch)
            }
            return
          }
          controller.revealed(bootstrapRestoreEpoch)
          notifyViewport()
          commitDisplayedStable(topic.id, routeRef.current, bootstrapRestoreEpoch)
        } else {
          failVisibleTransition(bootstrapRestoreEpoch)
        }
      },
      (err: unknown) => {
        // Rethrow: the rejection bypass is never swallowed here.
        throw err
      }
    )
  }, [
    beginBootstrapFetch,
    commitBootstrapPositioningPlan,
    awaitPlanPlacement,
    checkElement,
    commitDisplayedStable,
    commitDisplayedStableWithAnchor,
    failVisibleTransition,
    isTopicReadBusy,
    messages,
    prepareNavigationTarget,
    topic.id,
    getSavedPosition,
    scrollContainerRef,
    getBootstrapPresentationFacts,
    readBootstrapAppInfoFilesPath,
    makeBootstrapRevealGuard,
    makeBootstrapDefaultGuard,
    bootstrapDefaultHidden,
    controller
  ])

  // S3.1 Blocker 4: onFirstUpdate fires once per topic, not once ever.
  // useTopicTransition resets onFirstUpdateFiredRef via resetOnFirstUpdate
  // when the topic prop changes, allowing the effect to fire again for
  // the new topic. topic.id is a dependency so the effect re-runs after
  // the useLayoutEffect flag reset, letting the ref check see false.
  useEffect(() => {
    if (!onFirstUpdateFiredRef.current) {
      onFirstUpdateFiredRef.current = true
      onFirstUpdate?.()
    }
  }, [contextInfo, onFirstUpdate, topic.id])

  // ---- One ordinary bidirectional pagination path ---------------------------
  //
  // Browsing in either direction is ONE lifecycle. Edge input (wheel, touch,
  // scrollbar drag, keyboard page keys, post-scroll geometry) expresses a browse
  // DIRECTION; this single path owns request ownership, the apply-gate, the
  // accepted current-store merge, the bounded window derivation and the single
  // viewport application owner. Direction parameterizes only the request quota,
  // the edge anchor identity, the derived window edge and the timer key — never
  // lifecycle, ownership, completion or compensation semantics.
  //
  // Single-flight ownership is token-scoped and shared by BOTH directions (one
  // ordinary page read at a time): the accepted window is derived from the
  // committed window state, whose local mirror updates one render later, so two
  // concurrent page commits could derive the next window from a stale
  // predecessor. Continued browsing intent is never dropped: a claim fails only
  // while a page is genuinely in flight and the lease is released at every
  // terminal outcome, so the next edge event (or the restore owner's next step)
  // starts the next page.
  const startWindowPageLoad = useCallback(
    (
      direction: MessageViewportLoadDirection,
      preferred?: PreferredRestoreAnchorSnapshot | null,
      // Which entry started this page. Only the ordinary user edge in the
      // `older` direction opts into the frame-ordered publication wait; every
      // shared caller (selection boundary, restore-owned divider search,
      // route-transition prefetch) and every `newer` page keeps the synchronous
      // publication path unchanged.
      origin: PaginationPageOrigin = 'shared'
    ): Promise<boolean> => {
      const preferredSnapshot: PreferredRestoreAnchorSnapshot | null = preferred
        ? preferred.kind === 'divider-row'
          ? { kind: 'divider-row', dividerKey: preferred.dividerKey, targetOffset: preferred.targetOffset }
          : { kind: 'message-row', messageId: preferred.messageId, targetOffset: preferred.targetOffset }
        : null
      const currentState = viewportStateRef.current
      const currentWindow = currentState.window
      if (
        (direction === 'older' ? !currentWindow?.hasMoreOlder : !currentWindow?.hasMoreNewer) ||
        currentState.loading[direction] ||
        !isPaginationFetchLeaseFree(paginationFetchLeaseRef.current)
      ) {
        return Promise.resolve(false)
      }

      // Boundedness/retention pre-check (pure, cheap under capacity): when the
      // one-page bound and the live reading row cannot both hold, the page is
      // provably un-honorable, so no read is issued at all — the projection,
      // the traversability flags and the DOM stay exactly as they are. Normal
      // browsing moves the reading row, so the next gesture at the edge pages
      // again (and reclaims the accumulated overshoot).
      let liveReadingId: string | null = null
      try {
        const live = controller.getAnchorFor(controller.displayedRoute)
        liveReadingId = live && live.kind === 'message' ? live.messageId : null
      } catch {
        liveReadingId = null
      }
      // The early gate above already refused a missing window; this is the
      // type-level confirmation for the pure guard.
      if (!currentWindow) return Promise.resolve(false)
      const advanceGuard = canAdvancePaginationWindow({
        direction,
        messages: readLoadedProjectionMessages(store.getState(), topic.id),
        currentWindow,
        additionalGroupCount: LOAD_MORE_COUNT,
        retainMessageId: liveReadingId
      })
      if (!advanceGuard.allowed) {
        logger.silly(`[windowPage:${direction}] edge page declined: ${advanceGuard.reason}` as never)
        return Promise.resolve(false)
      }
      // The request anchor is the loaded edge of the committed window: the
      // response is guaranteed to carry it (window validation), which is what
      // makes the route-order merge position provable.
      const anchorId = direction === 'older' ? currentWindow?.oldestMessageId : currentWindow?.newestMessageId
      if (!anchorId) {
        logger.warn(`[windowPage:${direction}] missing stable anchor for R-03 around`)
        return Promise.resolve(false)
      }

      const loadToken = {}
      const topicGeneration = currentState.topicGeneration
      const topicIdAtStart = topic.id
      const routeAtStart = routeRef.current
      const routeCacheKey = `${topicIdAtStart}::${routeAtStart ?? ''}`
      const deletionGenAtStart = captureDeletionGeneration(topicIdAtStart)
      const capturedResidentGen = captureResidentGeneration(() => store.getState(), topicIdAtStart)
      const capturedRouteGen = captureRouteGeneration(() => store.getState(), topicIdAtStart)
      // Single-flight ownership: the claim IS the gate, so an attempt that was
      // superseded or cancelled can never free the lease of the attempt that
      // replaced it (a bare boolean could, letting a third read start).
      if (!claimPaginationFetchLease(paginationFetchLeaseRef.current, loadToken)) return Promise.resolve(false)
      viewportDispatch({ type: 'load/start', direction, token: loadToken })
      // Awaitable attempt handle: settles `true` once this exact attempt reached
      // a terminal outcome (commit, cancellation or refusal after the claim), so
      // a selection-edge caller can await the window it asked for instead of
      // guessing. `false` below means no attempt was started at all.
      let settleAttempt: (started: boolean) => void = () => {}
      const attemptSettled = new Promise<boolean>((resolve) => {
        settleAttempt = resolve
      })

      const container = scrollContainerRef.current

      // The loaded edge receives the whole page; the opposite edge keeps exactly
      // one group, which proves the response still overlaps the resident
      // projection around the shared request anchor.
      const before = direction === 'older' ? clampWindowCount(LOAD_MORE_COUNT) : 1
      const after = direction === 'older' ? 1 : clampWindowCount(LOAD_MORE_COUNT)
      const request: FetchMessagesWindowRequest = {
        kind: 'around',
        topicId: topicIdAtStart,
        branchId: routeAtStart,
        anchorMessageId: anchorId,
        before,
        after
      }

      // S6.1 coverage check — fail-closed: only reuse cached window if it fully covers the request for current topic/generation
      // Topic-deletion epoch check at local join boundary: discarding cached window if deleted during lifetime
      if (isDeletionStale(topicIdAtStart, deletionGenAtStart)) {
        windowCacheRef.current.delete(routeCacheKey)
      }
      const cachedWindow = windowCacheRef.current.get(routeCacheKey)
      if (cachedWindow && isWindowCovering(cachedWindow, request, topicIdAtStart)) {
        logger.silly(`[windowPage:${direction}] coverage hit, still fetching for authoritative window` as never)
      }

      // A failed restore-owned page terminates the divider search
      // (fail-visible release, no commit) instead of retry-looping: the
      // watcher re-steps on the load/cancel commit and observes the flag.
      const markRestoreLoadFailed = (): void => {
        const owning = dividerProgressRef.current
        if (
          owning &&
          owning.topicId === topicIdAtStart &&
          owning.routeId === routeAtStart &&
          controller.isSessionCurrent(owning.ownerEpoch)
        ) {
          owning.lastLoadFailed = true
        }
      }
      setTimeoutTimer(
        direction === 'older' ? 'loadMoreMessages' : 'loadNewerMessages',
        async () => {
          const lease = paginationFetchLeaseRef.current
          // Ownership-scoped release: only the attempt that still owns the
          // lease (this token) can free it, so a cancelled/superseded attempt
          // never releases a successor's in-flight ownership.
          const releaseOwned = () => {
            // Every terminal outcome releases ownership exactly once, so the
            // attempt handle settles even when a publication gate refused it.
            settleAttempt(true)
            return releasePaginationFetchLease(lease, loadToken)
          }
          if (!isCurrentLoad(direction, loadToken, topicGeneration)) {
            // Externally cancelled before the fetch ran (topic reset,
            // explicit cancel): release this attempt's ownership only.
            releaseOwned()
            return
          }
          try {
            const { dbService } = await import('@renderer/services/db')
            // Phase 5 bounded slice: same-topic window reads are FIFO-serialized
            // via runTopicWindowRead (bootstrap latest + around pagination share
            // the per-topic queue). The serializer only orders execution of the
            // IPC read; request ownership and request applicability are
            // re-decided at every publication boundary below.
            const response = await runTopicWindowRead(topicIdAtStart, request.kind, () =>
              dbService.fetchMessagesWindow(request)
            )

            // Publication gate: ownership (token + generation, active) AND
            // request applicability against the CURRENT store state — same
            // topic, same route VALUE, same route generation token (an
            // away-and-back excursion returns the same route value with a
            // bumped token and must discard), same viewport topic generation,
            // same resident applicability generation — plus the existing
            // deletion-invalidation guard. Any mismatch publishes nothing.
            // Re-provable: the frame-ordered publication wait below yields to a
            // real frame, so every state-dependent guard in here (ownership
            // token, route value + generation, resident applicability
            // generation, deletion epoch) is evaluated again after that wait.
            const evaluateAttemptApplicable = (): boolean =>
              isCurrentLoad(direction, loadToken, topicGeneration) &&
              isPaginationAttemptApplicable({
                state: store.getState(),
                request: {
                  topicId: topicIdAtStart,
                  route: routeAtStart,
                  routeGeneration: capturedRouteGen,
                  topicGeneration,
                  residentGeneration: capturedResidentGen
                },
                live: {
                  topicId: topic.id,
                  route: routeRef.current,
                  topicGeneration: viewportStateRef.current.topicGeneration
                }
              }) &&
              !isDeletionStale(topicIdAtStart, deletionGenAtStart)
            const attemptApplicable = evaluateAttemptApplicable()
            if (!attemptApplicable) {
              releaseOwned()
              viewportDispatch({ type: 'load/cancel', direction, token: loadToken, topicGeneration })
              return
            }

            if (!isValidWindowResponse(request, response as unknown as FetchMessagesWindowResponse)) {
              logger.error(
                `[windowPage:${direction}] malformed window response, fail-closed`,
                response.window as unknown as Error
              )
              markRestoreLoadFailed()
              releaseOwned()
              viewportDispatch({ type: 'load/cancel', direction, token: loadToken, topicGeneration })
              return
            }
            if (response.window.topicId !== topicIdAtStart || response.window.kind !== 'around') {
              logger.error(`[windowPage:${direction}] window topic/kind mismatch, fail-closed`)
              markRestoreLoadFailed()
              releaseOwned()
              viewportDispatch({ type: 'load/cancel', direction, token: loadToken, topicGeneration })
              return
            }

            // Frame-ordered ordinary publication (older user edge only): the
            // response has passed every state-dependent guard above, and it is
            // still not captured or committed in the task that resolved the
            // fetch. The attempt waits ONE frame here — after the guards, before
            // the instant precommit capture — so the page's growth is committed
            // in a frame the user actually paints instead of inside the
            // scroll-echo task that received the read. Everything shared
            // (selection boundary, restore-owned divider search, route
            // prefetch) and every `newer` page skips this branch entirely, with
            // no await and no microtask pause.
            if (isFrameOrderedPublicationOrigin(origin, direction)) {
              // Outcomes other than the frame (hidden document, cancelled or
              // superseded attempt) abandon this ordinary page exactly like any
              // other cancelled attempt — token-scoped release + `load/cancel` —
              // so the lease frees and the next genuine edge event pages again.
              // No timer, no late publication: a hidden document never publishes.
              const frameStep = await awaitOrdinaryPageFrame({
                origin,
                direction,
                gate: paginationFrameWaitRef.current,
                stillApplicable: evaluateAttemptApplicable
              })
              if (frameStep.step === 'abandon') {
                logger.silly(`[windowPage:${direction}] frame wait abandoned: ${frameStep.reason}` as never)
                releaseOwned()
                viewportDispatch({ type: 'load/cancel', direction, token: loadToken, topicGeneration })
                return
              }
            }
            // Precommit capture: CURRENT stable viewport-top identity + offset,
            // measured after the fetch resolved and all generation guards
            // passed, immediately BEFORE the authoritative merge/window
            // expansion below (any Redux dispatch can change the DOM).
            // Fetch-time user navigation is already reflected here, so no
            // request-time row is used and no staleness judgment is needed. A
            // missing row fails closed (no fake stable; the legal snapshot
            // stands and the existing visible recovery applies).
            // Transactional pair capture: the reading identity AND the container
            // scroll position, read in ONE synchronous block with no mutation in
            // between. The pair is what makes the published anchor sample
            // measurable in layout space (see `publishAnchorSample`); a stale
            // offset paired with a later scrollTop would charge unknown user
            // movement to layout and rewind it.
            let precommit: { messageId: string; intraRowOffset: number; scrollTop: number } | null = null
            try {
              const captureContainer = scrollContainerRef.current ?? container
              // Ordered-core precommit (same cached visible visual rows as every
              // other capture path; exceptional fallback inside on stale
              // geometry).
              const orderedRows = getOrderedAnchorRowsRef.current()
              const captured = captureContainer
                ? findViewportTopAnchorWithOffset(captureContainer, { orderedRows })
                : null
              const capturedScrollTop = captureContainer ? captureContainer.scrollTop : NaN
              precommit =
                captured && Number.isFinite(capturedScrollTop)
                  ? {
                      messageId: captured.messageId,
                      intraRowOffset: captured.intraRowOffset,
                      scrollTop: capturedScrollTop
                    }
                  : null
            } catch {
              precommit = null
            }

            // Accepted-result derivation BEFORE any commit: the merge is decided
            // against the CURRENT store projection read in this same synchronous
            // block (never the effect-mirrored `messagesRef`, which can lag one
            // commit behind), the viewport window is derived from the ACCEPTED
            // merge result, and every fail-closed outcome publishes nothing at
            // all (no merge commit followed by a half-state cancel).
            // Read-only window hydration: must not invalidate the semantic closure.
            windowCacheRef.current.set(routeCacheKey, response as unknown as FetchMessagesWindowResponse)
            const blocks = response.blocks as unknown as MessageBlock[]
            const incoming = response.messages as unknown as Message[]
            const merge = mergeWindowIntoTopic(
              readLoadedProjectionMessages(store.getState(), topicIdAtStart),
              incoming,
              anchorId
            )
            const windowAtCommit = viewportStateRef.current.window
            if (merge.status !== 'merged' || !windowAtCommit) {
              // The requested stable anchor is not resident in the current
              // projection (or the response does not carry it): no route-order
              // position is provable, so nothing is published. The existing
              // reload/rebase path owns recovery — window reconciliation
              // re-derives a resident anchor and the next edge event (or the
              // restore owner) pages again.
              logger.warn(`[windowPage:${direction}] page dropped, fail-closed: ${merge.status}`)
              markRestoreLoadFailed()
              releaseOwned()
              viewportDispatch({ type: 'load/cancel', direction, token: loadToken, topicGeneration })
              return
            }
            const acceptedMessages = merge.messages
            // Direction-parameterized bounded window transition, derived from
            // the accepted merge BEFORE publication: the loaded edge grows by
            // the page, the opposite-edge trim never crosses the live reading
            // row, and only the loaded edge takes the response's authoritative
            // completeness flag. A DECLINED transition (holding the live reading
            // row and staying inside the one-page bound cannot both hold) is
            // resolved here, before the atomic commit: nothing is published at
            // all, so the projection, the traversability flags and the DOM stay
            // exactly as they are — never a merge commit followed by a dropped
            // row. The bounded restore search observes `lastLoadFailed` and
            // terminates instead of waiting for a commit.
            const pageTransition = applyWindowTransition({
              kind: 'paginate',
              direction,
              messages: acceptedMessages,
              currentWindow: windowAtCommit,
              additionalGroupCount: LOAD_MORE_COUNT,
              responseWindow: readWindowAuthority(response.window),
              retainMessageId: precommit?.messageId ?? null
            })
            const transition =
              pageTransition.kind === 'paginated'
                ? pageTransition.transition
                : { status: 'declined' as const, reason: 'retention-exceeds-bound' as const }
            if (transition.status !== 'accepted') {
              logger.warn(`[windowPage:${direction}] page declined, nothing published: ${transition.reason}`)
              markRestoreLoadFailed()
              releaseOwned()
              viewportDispatch({ type: 'load/cancel', direction, token: loadToken, topicGeneration })
              return
            }
            const nextWindow = transition.window
            // ---- single atomic publication: no gate between the commits ----
            if (blocks.length > 0) {
              dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(blocks), topicIdAtStart)))
            }
            // install accepted ordered list + merged capability as single Redux transition
            dispatch(
              newMessagesActions.messagesWindowMerged({
                topicId: topicIdAtStart,
                messages: acceptedMessages,
                route: routeAtStart,
                mutableMessageIds: Array.isArray(
                  (response as unknown as { mutableMessageIds?: unknown }).mutableMessageIds
                )
                  ? ((response as unknown as { mutableMessageIds: string[] }).mutableMessageIds ?? [])
                  : []
              })
            )
            viewportDispatch({
              type: 'load/finish',
              direction,
              token: loadToken,
              topicGeneration,
              window: nextWindow
            })

            // Completion re-gate for the compensation writes only: the accepted
            // result is already published by the single commit above, so an
            // attempt superseded between the fetch resolve and those commits
            // skips the compensation instead of publishing it for a stale
            // window. Ownership here is token + generation — NOT `active`,
            // which this attempt's own `load/finish` above already cleared.
            if (!isCurrentLoadCompletion(direction, loadToken, topicGeneration)) {
              releaseOwned()
              return
            }
            if (topic.id !== topicIdAtStart || routeRef.current !== routeAtStart) {
              releaseOwned()
              return
            }
            const live = scrollContainerRef.current ?? container
            const esc =
              typeof CSS !== 'undefined' &&
              typeof (CSS as unknown as { escape?: (v: string) => string }).escape === 'function'
                ? (CSS as unknown as { escape: (v: string) => string }).escape
                : (v: string) => v
            const measurePreferred = (): number | null => {
              if (!preferredSnapshot || !live) return null
              try {
                if (preferredSnapshot.kind === 'divider-row') {
                  const row = document.querySelector(
                    `[data-divider-key="${esc(preferredSnapshot.dividerKey)}"]`
                  ) as HTMLElement | null
                  if (row && row.isConnected) {
                    return row.getBoundingClientRect().top - live.getBoundingClientRect().top
                  }
                  return null
                }
                const el = getMessageRowById(preferredSnapshot.messageId)
                if (el && el.isConnected) {
                  return el.getBoundingClientRect().top - live.getBoundingClientRect().top
                }
                return null
              } catch {
                return null
              }
            }
            // Viewport-top precommit fallback for the two SCOPED owners below
            // (restore search / route transition): they own their own geometry,
            // so the shared keeper must not compensate. Ordinary same-route
            // window growth never takes this path (single application owner).
            const measureFallbackDelta = (): number | null => {
              if (!precommit || !live) return null
              try {
                const el = getMessageRowById(precommit.messageId)
                if (!el || !el.isConnected) return null
                const liveRect = live.getBoundingClientRect()
                const rowTop = el.getBoundingClientRect().top
                if (!Number.isFinite(rowTop) || !Number.isFinite(liveRect.top)) return null
                return rowTop - liveRect.top - precommit.intraRowOffset
              } catch {
                return null
              }
            }
            const applyOwnedDirectDelta = (): void => {
              if (!live) return
              const decision = decidePaginationCompensation({
                preferred: preferredSnapshot,
                preferredCurrentOffset: preferredSnapshot ? measurePreferred() : null,
                fallbackDelta: measureFallbackDelta()
              })
              if (decision.kind === 'none') return
              try {
                live.scrollTop += decision.delta
                // Owned compensation is app movement too: publish the realized
                // position so its scroll echo can never page.
                controller.noteCompensationWrite(live.scrollTop)
              } catch {
                // fail-closed: the owning session owns the remainder
              }
            }
            // Restore-owned pagination (divider search active for this load's
            // topic/route/session): the search owns the scroll and the align
            // step owns completion. Apply the preferred compensation directly
            // synchronously and return — never the keeper path. The search
            // watcher re-steps when this window commits.
            const owningSearch = dividerProgressRef.current
            if (
              owningSearch &&
              owningSearch.topicId === topicIdAtStart &&
              owningSearch.routeId === routeAtStart &&
              controller.isSessionCurrent(owningSearch.ownerEpoch)
            ) {
              if (live && preferredSnapshot) applyOwnedDirectDelta()
              releaseOwned()
              return
            }
            // A route transition in flight owns compensation: a single direct
            // delta under its token, never a competing keeper write. The keeper
            // stays gated while owned.
            if (controller.programmaticOwned) {
              if (live && (precommit || preferredSnapshot)) applyOwnedDirectDelta()
              releaseOwned()
              return
            }
            // Ordinary same-route window growth — EITHER direction: ONE owner
            // (the stable-anchor keeper). The precommit reading identity was
            // captured BEFORE the merge dispatch above; publish it + the new
            // window identity through the existing same-route API so the keeper
            // holds it prepaint (including across a live user session via the
            // commit-scoped hold) and across late layout. No rAF, no scroll
            // token, no queue, no replay — the next genuine edge event pages
            // again from actual geometry. A null precommit keeps the existing
            // live anchor (still refreshes the window identity).
            try {
              const wid = windowIdentityKey(nextWindow) ?? ''
              // Publish the TRANSACTIONAL pair (reading identity + the scrollTop
              // measured with it) before the window generation triggers the
              // keeper, so the commit instant is held in layout space even when
              // the identity is new to the keeper and even while the user's
              // momentum keeps scrolling: the metric then subtracts exactly the
              // user's own movement instead of charging it to layout.
              publishAnchorSample(
                { topicId: topicIdAtStart, route: routeAtStart },
                {
                  messageId: precommit?.messageId ?? null,
                  intraRowOffset: precommit?.intraRowOffset ?? null,
                  scrollTop: precommit?.scrollTop ?? NaN
                }
              )
              controller.adoptOrdinaryPaginationWindow(
                { topicId: topicIdAtStart, route: routeAtStart },
                wid,
                precommit ? { messageId: precommit.messageId, offset: precommit.intraRowOffset } : null
              )
              notifyViewport()
            } catch {
              // fail-closed: projection already committed above
            }
            releaseOwned()
          } catch (err) {
            // Settle the attempt handle on EVERY terminal outcome, including the
            // superseded case whose release is owned by a successor.
            settleAttempt(true)
            logger.error(`[windowPage:${direction}] window fetch failed, fail-closed`, err as Error)
            if (isCurrentLoad(direction, loadToken, topicGeneration)) {
              markRestoreLoadFailed()
              releaseOwned()
              viewportDispatch({ type: 'load/cancel', direction, token: loadToken, topicGeneration })
            }
          }
        },
        50
      )
      return attemptSettled
    },
    [
      controller,
      dispatch,
      isCurrentLoad,
      isCurrentLoadCompletion,
      notifyViewport,
      publishAnchorSample,
      setTimeoutTimer,
      scrollContainerRef,
      topic.id,
      viewportDispatch
    ]
  )

  // One app-owned browse-edge gate for BOTH directions (replaces the former
  // external scroll-library `next`/latch). It fires ONLY from genuine user
  // navigation at the edge the direction is heading toward, decided against
  // ACTUAL geometry: the committed viewport must be user-eligible (navigation
  // idle + scrollMode user), a real user gesture session must be live
  // (programmatic compensation echoes and window-reconcile layout scrolls carry
  // no session and never start an ordinary page), no route transition owns the
  // viewport, no restore-owned divider search owns the route, and the live
  // container geometry must rest at the direction's edge per the single
  // normal-flow geometry primitive. Three entries share this gate:
  // - post-scroll (`handleScroll`): the primary path, edge vicinity;
  // - clamped pre-input (`maybePageOnClampedEdge`): a direction-confirmed
  //   wheel / page key parked at the EXACT clamped edge, where no scroll event
  //   can fire. Direction confirmation happens before entry; this gate re-proves
  //   session + eligibility + edge the same way;
  // - restore-owned divider search: drives `startWindowPageLoad` explicitly
  //   (never this gate) and is therefore excluded here by the live-session
  //   requirement plus the search-ownership check.
  // No dataLength latch, no queue, no replay, no throttle/debounce, no
  // scrollend latency: legitimate continued input (wheel bursts, key
  // auto-repeat, drag momentum) re-enters here on every event and traverses
  // newly loaded rows; paused input emits no events and therefore never chains
  // solely because content grew. A busy fetch/navigation follows the committed
  // state (guarded out here, and by the shared single-flight lease), never a
  // second queued copy of intent.
  const maybePageAtEdge = useCallback(
    (direction: MessageViewportLoadDirection) => {
      const container = scrollContainerRef.current
      if (!container) return
      const currentState = viewportStateRef.current
      const currentWindow = currentState.window
      if (
        (direction === 'older' ? !currentWindow?.hasMoreOlder : !currentWindow?.hasMoreNewer) ||
        currentState.loading[direction] ||
        !isPaginationFetchLeaseFree(paginationFetchLeaseRef.current)
      ) {
        return
      }
      if (!canHandleUserViewportScroll(currentState)) return
      if (controller.programmaticOwned) return
      const liveSearch = dividerProgressRef.current
      if (
        liveSearch &&
        liveSearch.topicId === topic.id &&
        liveSearch.routeId === routeRef.current &&
        liveSearch.ownerEpoch === controller.currentEpoch
      ) {
        return
      }
      let sessionLive = false
      try {
        sessionLive = controller.hasActiveUserInteraction()
      } catch {
        return
      }
      if (!sessionLive) return
      let atEdge = false
      try {
        const metrics = readScrollMetrics(container)
        atEdge = direction === 'older' ? isAtFlowOldest(metrics) : isAtFlowNewest(metrics)
      } catch {
        return
      }
      if (!atEdge) return
      // The ordinary user edge is the ONLY entry that opts into the
      // frame-ordered publication wait (and only for `older`); `newer` keeps
      // the synchronous path.
      void startWindowPageLoad(direction, null, 'ordinary-user-edge')
    },
    [controller, startWindowPageLoad, topic.id]
  )

  const maybePageOnClampedEdge = useCallback(
    (direction: MessageViewportLoadDirection) => {
      const container = scrollContainerRef.current
      if (!container) return
      let exact = false
      try {
        const metrics = readScrollMetrics(container)
        exact = direction === 'older' ? isExactlyAtOldest(metrics) : isExactlyAtNewest(metrics)
      } catch {
        return
      }
      if (!exact) return
      maybePageAtEdge(direction)
    },
    [maybePageAtEdge, scrollContainerRef]
  )

  // Edit-selection boundary intent (Shift+arrow selection edge). A selection
  // endpoint that cannot advance is parked on the DISPLAYED (rendered) edge —
  // a selection position, not a physical scroll position — so it has neither a
  // live user scroll session nor exact clamped-edge geometry. The selection
  // therefore names only the browse DIRECTION it needs (older for ArrowUp,
  // newer for ArrowDown) and that direction is served by the SAME ordinary
  // bounded page path (shared lease, token/generation guards, bounded-window
  // derivation, keeper compensation). Nothing here synthesizes a scroll, waits
  // for geometry or fakes a user gesture; a page already in flight absorbs
  // repeat auto-repeat instead of starting a second read, and an owned
  // navigation (which cancels in-flight page timers) or restore-owned divider
  // search is never fought. Resolves with the attempt handle so a caller can
  // await the committed window rather than guess.
  const requestSelectionBoundaryPage = useCallback(
    (direction: EditSelectionBoundaryDirection): Promise<boolean> => {
      const currentState = viewportStateRef.current
      const currentWindow = currentState.window
      if (!currentWindow) return Promise.resolve(false)
      let restoreSearchOwned = false
      try {
        const liveSearch = dividerProgressRef.current
        restoreSearchOwned = Boolean(
          liveSearch &&
            liveSearch.topicId === topic.id &&
            liveSearch.routeId === routeRef.current &&
            liveSearch.ownerEpoch === controller.currentEpoch
        )
      } catch {
        restoreSearchOwned = false
      }
      const decision = decideSelectionBoundaryPage({
        direction,
        hasMoreOlder: currentWindow.hasMoreOlder ?? false,
        hasMoreNewer: currentWindow.hasMoreNewer ?? false,
        loading: currentState.loading[direction] === true,
        paginationLeaseFree: isPaginationFetchLeaseFree(paginationFetchLeaseRef.current),
        programmaticOwned: controller.programmaticOwned,
        restoreSearchOwned
      })
      if (!decision.start) {
        logger.silly(`[editSelection:${direction}] boundary page declined: ${decision.reason}` as never)
        return Promise.resolve(false)
      }
      return startWindowPageLoad(direction)
    },
    [controller, startWindowPageLoad, topic.id]
  )

  // Cross-window edit-selection range hydration. The hook resolved the closed
  // span (plus predecessor/following neighbours) from a caller-local snapshot;
  // this viewport owner is the only surface that may publish it as resident,
  // through the same FIFO-serialized Main around-window reads and the same
  // atomic blocks+messagesWindowMerged commit the navigation/pagination paths
  // use. Publication happens only for a COMPLETE hydration while the request
  // is still current — stale/disjoint failures publish nothing. The bounded
  // display window is deliberately NOT re-derived here: resident growth is
  // reconciled by the ordinary same-route reconcile, which retains the
  // clicked reading row within capacity.
  const hydrateEditSelectionRange = useCallback(
    async (input: EditSelectionRangeHydrationRequestInput) => {
      const deletionGenAtStart = captureDeletionGeneration(input.topicId)
      // Resident-base snapshot, captured synchronously before any await: the
      // chained FIFO reads below take time, and a same-route publication
      // (paging, streaming, navigation) may land meanwhile. The loader
      // merges against THIS base, so base divergence is folded into
      // `isStale` — checked before/after every read and again synchronously
      // at the commit below — and aborts the hydration fail-closed instead
      // of publishing a stale-base merge that would drop newer rows or
      // resurrect replaced entities.
      const baseMessages = readLoadedProjectionMessages(store.getState(), input.topicId)
      const isStale = (): boolean =>
        input.isStale() ||
        topic.id !== input.topicId ||
        routeRef.current !== (input.branchId ?? null) ||
        isDeletionStale(input.topicId, deletionGenAtStart) ||
        !isSameResidentBase(baseMessages, readLoadedProjectionMessages(store.getState(), input.topicId))
      if (isStale()) return 'unavailable' as const
      const state = store.getState()
      const predecessorAlreadyMutable =
        input.predecessorMessageId !== null &&
        (state.messages.mutableRouteByTopic?.[input.topicId] ?? null) === (input.branchId ?? null) &&
        (state.messages.mutableMessageIdsByTopic?.[input.topicId] ?? []).includes(input.predecessorMessageId)
      const { dbService } = await import('@renderer/services/db')
      const result = await hydrateSelectionRangeResident({
        topicId: input.topicId,
        branchId: input.branchId,
        coverageMessageIds: input.coverageMessageIds,
        predecessorMessageId: input.predecessorMessageId,
        firstSelectedMessageId: input.firstSelectedMessageId,
        predecessorAlreadyMutable,
        deps: {
          existingMessages: () => baseMessages,
          readAroundWindow: (request) =>
            runTopicWindowRead(input.topicId, 'around', () => dbService.fetchMessagesWindow(request)),
          isStale
        }
      })
      if (result.status !== 'hydrated') return 'unavailable' as const
      // Final synchronous re-check immediately before publication: no await
      // between this gate and the commits below, so a route/topic/intent move
      // — or a same-route resident-base divergence — that landed during the
      // reads can never publish a stale range over a newer projection.
      if (isStale()) return 'unavailable' as const
      if (result.changed) {
        // Read-only window hydration: must not invalidate the semantic closure.
        if (result.blocks.length > 0) {
          dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(result.blocks), input.topicId)))
        }
        dispatch(
          newMessagesActions.messagesWindowMerged({
            topicId: input.topicId,
            messages: result.messages,
            route: input.branchId ?? null,
            mutableMessageIds: result.mutableMessageIds
          })
        )
      }
      return 'hydrated' as const
    },
    [topic.id]
  )

  // Capture-phase declaration (interaction token/session): genuine user
  // input opens/refreshes the controller-owned session and stops persistent
  // programmatic compensation until `scrollend` closes it. Never
  // terminates/releases the transition; multi-scroll gestures stay in one
  // session (each scroll updates the stable snapshot).
  const cancelActiveStabilizerForUser = useCallback(() => {
    // Real user input cancels a pending navigation target first (observe-only
    // reading-anchor reporting; the declaration below is unchanged).
    cancelReadingAnchorPendingTargetForUser()
    scheduleReadingAnchor()
    // Single declaration per gesture (shared with the capture-phase adapter):
    // the same input already opened/refreshed the live session there, so this
    // call refreshes it. A refresh changes only interaction counters the
    // projection does not render; publishing a viewport notification for it
    // re-rendered the whole mounted conversation once more per repeat. Only the
    // session-open transition (no live session yet — e.g. input whose capture
    // listener did not run) is an observable change and notifies.
    if (declareUserIntentSession(controller)) notifyViewport()
  }, [controller, notifyViewport, cancelReadingAnchorPendingTargetForUser, scheduleReadingAnchor])

  // Shared single-writer user-takeover commit (scroll path + streaming
  // click-to-pause path). ONLY the returned
  // `{taken:true, routeKey, snapshot}` authorizes the
  // `commitSnapshotForRoute` user-source write. Owned takeovers run the same
  // single session teardown in both callers (plan/search clear, token end).
  // `opts.bottomFollow` is opt-in ONLY for genuine user SCROLL landing at the
  // exact physical bottom (handleScroll); the click-pause path omits it and
  // keeps the row even at bottom. Default preserves the row (existing
  // behavior elsewhere).
  const adoptTakeoverSnapshot = useCallback(
    (
      measured: {
        messageId: string | null
        intraRowOffset: number | null
        scrollTop: number
        isAtBottom: boolean
        atPhysicalBottom: boolean
      },
      liveToken: { interactionId: number; epoch: number },
      opts?: { bottomFollow?: boolean }
    ) => {
      let liveWindowId: string | undefined
      try {
        const w = viewportStateRef.current.window
        liveWindowId = windowIdentityKey(w) ?? undefined
      } catch {
        liveWindowId = undefined
      }
      const out = controller.userTakeover(
        {
          messageId: measured.messageId,
          intraRowOffset: measured.intraRowOffset ?? null,
          scrollTop: measured.scrollTop,
          isAtBottom: measured.isAtBottom,
          atPhysicalBottom: measured.atPhysicalBottom
        },
        liveWindowId,
        liveToken,
        opts?.bottomFollow === true ? { bottomFollow: true } : undefined
      )
      if (!out.taken) return out
      // A genuine physical-bottom user scroll re-enters follow for THIS
      // response; it does not bypass the auto-stop cap. Click-pause
      // (no bottomFollow) and scroll-away takeovers never arm the resume state.
      if (opts?.bottomFollow === true) {
        try {
          anchorMaintainerRef.current.noteManualBottomResume(getActiveStreamingReplyId())
        } catch {
          // fail-closed: takeover state already advanced above
        }
      }
      // The takeover measured the real scroll result atomically (identity +
      // offset + scrollTop): publish that pair so the keeper's later holds use
      // the live reading row with a TRUE baseline instead of a fabricated one.
      publishAnchorSample(controller.displayedRoute, {
        messageId: out.snapshot.messageId,
        intraRowOffset: out.snapshot.intraRowOffset,
        scrollTop: out.snapshot.scrollTop
      })
      try {
        commitSnapshotForRoute(out.routeKey, {
          scrollTop: out.snapshot.scrollTop,
          anchorId: out.snapshot.messageId,
          messageId: out.snapshot.messageId,
          intraRowOffset: out.snapshot.intraRowOffset,
          rawScrollTop: out.snapshot.scrollTop,
          isAtBottom: out.snapshot.isAtBottom
        })
      } catch {
        // fail-closed: controller state already advanced above
      }
      // Takeover invalidated the old epoch: stale async continuations
      // are inert via epoch mismatch/session check. Clear only the old
      // session's plan/search/token, never a newer owner's. The user
      // interaction session itself stays live for momentum/drag scrolls
      // until `scrollend` (keeper) or the next programmatic request.
      if (out.reason === 'owned-takeover') {
        transitionPlanRef.current = null
        dividerProgressRef.current = null
        // Owned takeover ends the visible quiet session with it: cancel
        // its bounded frames and drop only the taken-over pending driver.
        // The controller already released ownership exactly once above;
        // the anchoring token ends here exactly once. A newer owned
        // session (if ever armed) is never touched.
        try {
          const h = dividerVisibleRafRef.current
          dividerVisibleRafRef.current = null
          if (h !== null) cancelAnimationFrame(h)
        } catch {}
        try {
          const pv = dividerVisibleRef.current
          if (pv && !(pv.ownerEpoch === controller.currentEpoch && controller.programmaticOwned)) {
            dividerVisibleRef.current = null
          }
        } catch {
          // fail-closed
        }
        endViewportScrollToken()
      }
      // Genuine userTakeover terminates a pending navigation target (real
      // user scroll/pause wins over the in-flight navigate; observe-only
      // re-measure follows, no scroll/persist change here).
      cancelReadingAnchorPendingTargetForUser()
      scheduleReadingAnchor()
      return out
    },
    [
      controller,
      endViewportScrollToken,
      getActiveStreamingReplyId,
      publishAnchorSample,
      cancelReadingAnchorPendingTargetForUser,
      scheduleReadingAnchor
    ]
  )

  // Bounded click-to-pause streaming follow: ANY primary mouse press bubbled
  // from inside #messages during an active DISPLAYED-route stream adopts
  // the current viewport as the stable row anchor through the shared
  // single-writer takeover above — no scroll, no geometry change, no stop of
  // generation, no change to the press's native control action. The keeper then holds the reading row through stream growth
  // instead of pinning the bottom. The press session is closed at once (a
  // no-scroll press never receives a `scrollend`; leaving it live would
  // suspend keeper compensation). All predicate reads are event-time only
  // (displayed route + live window + store block status): no new store
  // subscription. Returns true only when the pause took over.
  const attemptStreamingPause = useCallback((): boolean => {
    try {
      if (controller.programmaticOwned) return false
    } catch {
      return false
    }
    let displayedTopicId: string
    let displayedRoute: string | null
    try {
      const displayed = controller.displayedRoute
      displayedTopicId = displayed.topicId
      displayedRoute = displayed.route
    } catch {
      return false
    }
    if (displayedTopicId !== topicIdRef.current || displayedRoute !== routeRef.current) return false
    let displayList: ReadonlyArray<Message> | null = null
    try {
      displayList = viewportStateRef.current.window?.displayMessages ?? null
    } catch {
      return false
    }
    if (!displayList || displayList.length === 0) return false
    let streaming = false
    try {
      const state = store.getState()
      const entities = (state as unknown as { messageBlocks?: { entities?: Record<string, { status?: unknown }> } })
        .messageBlocks?.entities
      streaming = hasActiveStreamingReply(displayList, (blockId: string) => entities?.[blockId]?.status)
    } catch {
      return false
    }
    if (!streaming) return false
    let liveToken: { interactionId: number; epoch: number }
    try {
      liveToken = controller.declareUserIntent()
    } catch {
      return false
    }
    let measured: {
      scrollTop: number
      messageId?: string | null
      intraRowOffset?: number | null
      isAtBottom: boolean
      atPhysicalBottom: boolean
    } | null = null
    try {
      measured = captureSnapshot()
    } catch {
      measured = null
    }
    // Bottom capture must yield a real row: never fabricate an anchor and
    // never rewrite isAtBottom — an unmeasurable viewport stays following.
    // A real row anchor is kept EVEN when measured.isAtBottom is true (the
    // takeover below preserves row identity then), so only a missing row
    // refuses here.
    if (!measured || !measured.messageId) return false
    const out = adoptTakeoverSnapshot(
      {
        messageId: measured.messageId,
        intraRowOffset: measured.intraRowOffset ?? null,
        scrollTop: measured.scrollTop,
        isAtBottom: measured.isAtBottom,
        atPhysicalBottom: measured.atPhysicalBottom
      },
      liveToken
    )
    if (!out.taken) return false
    try {
      controller.clearUserIntent()
    } catch {}
    notifyViewport()
    return true
  }, [adoptTakeoverSnapshot, captureSnapshot, controller, notifyViewport])

  // Wheel/touch/pointer input declares intent even before the scroll event
  // fires. Programmatic compensation never emits these, so no self-cancel
  // risk. Scrollbar drag fires pointerDown first, so it is already covered.
  // The scroll itself is recorded via `handleScroll` below; no input-gated
  // fence exists — user input never authorizes persistence by itself, the
  // resulting stable viewport does.
  // Input declares the session ONLY and never pages by itself: navigation
  // paging is decided against actual post-scroll geometry in `handleScroll`
  // (`maybeLoadOlderAtEdge`). Pointer/touch/focus carry no navigation
  // direction and must never fetch — a mere pointerdown at the oldest edge
  // (focus, selection, away-bound follow-up) is not toward-older input.
  // Bounded exception: ANY primary mouse press bubbled from inside #messages
  // during an active displayed-route stream pauses follow via the shared
  // single-writer takeover (no scroll, no geometry change, no change to the
  // press's native action — no preventDefault/stopPropagation/inert); every
  // other press keeps the declare-only behavior below. Containment is
  // structural (this handler lives on #messages, so topbar/inputbar presses
  // never reach it). Bubble delivery suffices: no pointerdown stopPropagation
  // exists in the viewport subtree (only click/contextmenu/drop stoppers),
  // so ordinary buttons/links still bubble here.
  const handleStabilizerUserInput = useCallback(
    (e?: React.PointerEvent | React.TouchEvent | React.MouseEvent) => {
      // Layout-control press (trusted resize handle): same-arbiter
      // LAYOUTCONTROL, not user-scroll — neither streaming pause nor a
      // genuine-scroll session may open/clear the pending shared hold here.
      // Wheels stay genuine via the separate wheel path below.
      try {
        if (e) {
          const t = (e as unknown as { target?: unknown }).target ?? null
          if (isViewportLayoutControlTarget(t, scrollContainerRef.current)) return
        }
      } catch {
        // fail-closed to declare-only on helper errors
      }
      try {
        if (
          e &&
          shouldPauseStreamingOnPrimaryMouseDown({
            button: (e as unknown as { button?: unknown }).button,
            pointerType: (e as unknown as { pointerType?: unknown }).pointerType
          }) &&
          attemptStreamingPause()
        ) {
          return
        }
      } catch {
        // fail-closed to declare-only
      }
      cancelActiveStabilizerForUser()
    },
    [attemptStreamingPause, cancelActiveStabilizerForUser]
  )

  // Clamped-edge browse input (no scroll event can fire because the viewport is
  // parked exactly at the edge): the input adapter reports the direction the
  // input itself expresses and this entry requires the EXACT clamped edge for
  // that direction. Which direction may actually page is never decided here —
  // the shared gate re-proves session, ownership, eligibility and edge geometry
  // identically for both directions. Pointer/touch/focus express no direction
  // and never enter. Native default is preserved: no preventDefault, no custom
  // page-scroll arithmetic — the fetch grows the window and the keeper holds
  // the reading row.

  // Direction-confirmed wheel path: declare first (opens/refreshes the live
  // session the gate requires), then page only for a wheel parked at the exact
  // clamped edge it heads toward. A wheel in open space declares only — its
  // paging is decided against post-scroll geometry in `handleScroll`. Real user
  // wheel cancels the pending navigation target, then re-measures (observe-only;
  // paging behavior unchanged).
  const handleStabilizerWheel = useCallback(
    (e: React.WheelEvent) => {
      cancelReadingAnchorPendingTargetForUser()
      scheduleReadingAnchor()
      cancelActiveStabilizerForUser()
      let deltaY = 0
      try {
        deltaY = typeof e.deltaY === 'number' ? e.deltaY : 0
      } catch {
        return
      }
      const direction = browseDirectionForClampedInput({ kind: 'wheel', deltaY })
      if (!direction) return
      maybePageOnClampedEdge(direction)
    },
    [
      cancelActiveStabilizerForUser,
      cancelReadingAnchorPendingTargetForUser,
      maybePageOnClampedEdge,
      scheduleReadingAnchor
    ]
  )

  // Keyboard scroll pre-cancel: ArrowUp/Down, PageUp/Down, Home/End, Space.
  // Input targets (input/textarea/select/contentEditable) and modified keys
  // never declare intent so editing and shortcuts keep compensation alive.
  // Page keys are an input ADAPTER for the same browse intent, never a second
  // paging path: PageUp/ArrowUp/Home head toward older, PageDown/ArrowDown/End
  // and Space toward newer, Shift+Space toward older. At the matching exact
  // clamped edge the same shared gate decides; elsewhere the native default runs
  // and post-scroll geometry decides. Native key behavior is never intercepted.
  const handleStabilizerKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Layout-resize keys on the trusted handle are layout resizing, never
      // genuine scroll: no session, no clamped-edge paging. All other keys
      // (including Space/Escape on the handle) keep existing semantics.
      try {
        const rawTarget = (e as unknown as { target?: unknown }).target ?? null
        const rawKey = (e as unknown as { key?: unknown }).key
        if (isViewportLayoutResizeKey(rawKey) && isViewportLayoutControlTarget(rawTarget, scrollContainerRef.current)) {
          return
        }
      } catch {
        // fail-closed to existing behavior on helper errors
      }
      let target: { tagName?: string; isContentEditable?: boolean } | null = null
      try {
        target = e.target as unknown as { tagName?: string; isContentEditable?: boolean }
      } catch {
        target = null
      }
      if (
        !shouldCancelStabilizerForKeyDown(
          { key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey },
          target
        )
      ) {
        return
      }
      handleStabilizerUserInput()
      let shiftKey = false
      try {
        shiftKey = e.shiftKey === true
      } catch {
        shiftKey = false
      }
      let key = ''
      try {
        key = typeof e.key === 'string' ? e.key : ''
      } catch {
        return
      }
      if (key.length === 0) return
      const direction = browseDirectionForClampedInput({ kind: 'key', key, shiftKey })
      if (!direction) return
      maybePageOnClampedEdge(direction)
    },
    [handleStabilizerUserInput, maybePageOnClampedEdge]
  )

  // Single atomic user-scroll path (controller-owned `userTakeover` with a
  // live interaction token). Capture (wheel/touch/pointer/key/scrollbar)
  // opens/refreshes the session first; ONLY scrolls inside that live session
  // may measure + `userTakeover()` + persist (multi-scroll gestures update
  // the snapshot on every scroll; `scrollend` closes the session). Scrolls
  // with NO live session are programmatic / window-reconcile layout effects:
  // they never take over, never commit, never change the stable anchor —
  // the persistent keeper compensates the active anchor instead. Only the
  // returned `{taken:true, routeKey, snapshot}` authorizes a
  // `commitSnapshotForRoute(routeKey, snapshot)` user-source write (never the
  // selected `topic-${id}::${activeBranchId}` key: fetch-hold outgoing
  // takeovers write the outgoing route; selected Redux intent is untouched).
  // Pagination detection below only reads scroll geometry (never authorizes
  // a snapshot) and the hook throttled writer is never called here.
  // Reading-anchor report: observe-only scroll trigger (no scroll mutation).
  // Real user input cancels a pending navigation target, then re-measures.
  // The existing takeover scroll body below is unchanged.
  const handleScroll = useCallback(() => {
    // Observe-only re-measure on every scroll (programmatic scrolls included:
    // viewport-top may move under navigation restores). Pending-target clear
    // is genuine-user-only (live interaction session): programmatic scrolls
    // carry no live token and must keep the target until Promise settle.
    scheduleReadingAnchor()
    // App compensation echo: the shared keeper (and an in-flight transition's
    // owned direct delta) records the position its own `scrollTop` write
    // REALIZED together with the user-declaration generation it happened under,
    // so the scroll observation the browser fires for it is app movement —
    // never user navigation. It must not start another page even while a
    // genuine gesture session is live; the session itself is untouched, so
    // continued wheel/key/touch input still pages from its own geometry.
    // One-shot: any other observed position is genuine input (or nothing) and
    // clears the marker, and a fresh input declaration after the write makes
    // even the same numeric position genuine (a gesture coalesced with the
    // compensation is never swallowed).
    let compensationEcho = false
    try {
      const container = scrollContainerRef.current
      compensationEcho = controller.consumeCompensationEcho(container ? container.scrollTop : NaN)
    } catch {
      compensationEcho = false
    }
    // Programmatic echo early return: the controller's own receipt is app
    // movement in the same family as suppressUserWriteRef/programmaticOwned
    // programmatic scrolls — never capture/adopt a takeover and never page
    // from it, even with a live gesture session (the session itself is
    // untouched, so continued genuine input still takes over/pages). Genuine
    // user scrolls (echo false) keep the existing path below unchanged.
    if (shouldSkipScrollForCompensationEcho(compensationEcho)) return
    if (!suppressUserWriteRef.current) {
      const liveToken = controller.activeInteractionToken
      if (liveToken !== null) {
        const container = scrollContainerRef.current
        const measured = captureSnapshot()
        if (container && measured) {
          // Shared single-writer takeover commit (scroll + streaming
          // click-pause share this operation, never divergent semantics).
          // Genuine user scroll landing at the exact physical bottom resumes
          // follow (live anchor null, snapshot truthful); any scroll away
          // keeps the row. Passive growth scrolls carry no live session and
          // never reach here (keeper holds instead — no auto-resume).
          adoptTakeoverSnapshot(
            {
              messageId: measured.messageId ?? null,
              intraRowOffset: measured.intraRowOffset ?? null,
              scrollTop: measured.scrollTop,
              isAtBottom: measured.isAtBottom,
              atPhysicalBottom: measured.atPhysicalBottom
            },
            liveToken,
            // Same single metrics read as the snapshot itself: the exact-bottom
            // follow opt-in can never describe a different instant than the
            // record it adopts.
            { bottomFollow: measured.atPhysicalBottom }
          )
        }
      } else {
        // No live session: never measure for takeover, never commit, never
        // change the anchor — visual compensation only via the same keeper
        // hold (no snapshot write is reopened here).
        try {
          anchorMaintainerRef.current.requestHold('messages-scroll')
        } catch {}
      }
      // No live session otherwise: programmatic scrolls (first position,
      // pagination / divider-align compensation, same-route window refresh
      // layout effects) must never pose as user.
    }
    // Both browse directions, app-owned: a genuine user scroll resting at an
    // edge pages there through the SAME gate (programmatic echoes carry no live
    // session and are gated out inside, so a no-user window-reconcile or
    // compensation scroll never starts an ordinary fetch). Wheel/keys parked
    // clamped at an edge with no scroll movement are covered by the
    // direction-confirmed pre-input path above; pointer, touch and focus carry
    // no direction and never page pre-input by design. The active direction is
    // decided against the single normal-flow geometry primitive (bottom/newest
    // is the container's own scroll travel, visual top/oldest is scrollTop 0).
    // Decided against ACTUAL post-scroll geometry in `maybePageAtEdge`: a live
    // gesture session and the direction's edge. An app compensation echo is
    // excluded here (see `compensationEcho` above) — its own scroll is app
    // movement, so it never pages even from the edge it just parked at.
    if (!compensationEcho) {
      maybePageAtEdge('newer')
      maybePageAtEdge('older')
    }
  }, [
    adoptTakeoverSnapshot,
    cancelReadingAnchorPendingTargetForUser,
    captureSnapshot,
    controller,
    maybePageAtEdge,
    scheduleReadingAnchor,
    scrollContainerRef
  ])

  useShortcut('copy_last_message', () => {
    const lastMessage = last(messages)
    if (lastMessage) {
      void navigator.clipboard.writeText(getMainTextContent(lastMessage))
      window.toast.success(t('message.copy.success'))
    }
  })

  useShortcut('edit_last_user_message', () => {
    const lastUserMessage = messagesRef.current.findLast((m) => m.role === 'user')
    if (lastUserMessage) {
      void EventEmitter.emit(EVENT_NAMES.EDIT_MESSAGE, lastUserMessage.id)
    }
  })

  useEffect(() => {
    requestAnimationFrame(() => {
      onComponentUpdate?.()
    })
  }, [onComponentUpdate])
  // Reading-anchor observe-only triggers: DOM registry/window/route commit or
  // restore changes re-measure on the next frame (no scroll, no persistence).
  // Topic/route mismatch clears the last report (never emits a stale route)
  // and forbids an old pending target.
  useEffect(() => {
    readingAnchorPendingTargetRef.current = null
    readingAnchorLastRef.current = null
    scheduleReadingAnchor()
  }, [topic.id, activeBranchId, scheduleReadingAnchor])
  const readingAnchorDisplayedTopicId = controller.displayedRoute.topicId
  const readingAnchorDisplayedRoute = controller.displayedRoute.route
  // Displayed-route restore (commit or restore landing on the same selected
  // identity): old anchor rows may be unmounted, so drop the last report and
  // re-measure instead of retaining a stale row id.
  useEffect(() => {
    readingAnchorLastRef.current = null
    scheduleReadingAnchor()
  }, [viewportState.window, readingAnchorDisplayedTopicId, readingAnchorDisplayedRoute, scheduleReadingAnchor])
  // Reading-anchor observe-only resize/content trigger (project pattern:
  // ResizeObserver on the container + content wrapper, MutationObserver on
  // the container, both disconnected on cleanup). Never scrolls/persists.
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return
    let resizeObserver: ResizeObserver | null = null
    try {
      resizeObserver = new ResizeObserver(() => scheduleReadingAnchor())
      resizeObserver.observe(container)
      const content = container.firstElementChild
      if (content instanceof HTMLElement) resizeObserver.observe(content)
    } catch {
      resizeObserver = null
    }
    let mutationObserver: MutationObserver | null = null
    try {
      mutationObserver = new MutationObserver(() => scheduleReadingAnchor())
      mutationObserver.observe(container, { childList: true, subtree: true, characterData: true })
    } catch {
      mutationObserver = null
    }
    return () => {
      try {
        resizeObserver?.disconnect()
      } catch {}
      try {
        mutationObserver?.disconnect()
      } catch {}
    }
  }, [scheduleReadingAnchor, scrollContainerRef, viewportState.window])

  // Divider restore search driver (binding invariant, single owner).
  // Exactly one action per invocation, decided purely from the committed
  // window + anchor residency + epoch liveness — never from a scroll event:
  // - resident → async align to the captured offset, quiet, then the ONE
  //   stable commit (the only commit path for divider restores);
  // - absent + older pages remain + loader idle → explicitly start one
  //   restore-owned page carrying the preserved preferred anchor;
  // - absent + loader busy → wait (no-op);
  // - oldest edge / load failure / page cap / supersession → terminal
  //   fail-visible release exactly once with NO stable commit (the
  //   pre-existing target snapshot stands; a false edge commit would poison
  //   future restores).
  // The restore identity + captured offset survive every older-window
  // expansion; expansion compensation uses the preferred anchor while
  // current. Rapid route/topic/deletion supersession bumps the epoch, which
  // invalidates stale steps and stale align completions.
  const searchAligningRef = useRef<number | null>(null)
  // Single route-window entry (provenance-bound atomic commit).
  // Records session epoch + target route + window identity as rendered,
  // dispatches the window, and stores the first-position plan in the SAME
  // sync call. Stale/superseded fetch completions (epoch mismatch, intent
  // mismatch, or phase beyond fetch-hold) refuse with NO dispatch and NEVER
  // tear down the new session — old `finally` blocks can never mark/reveal/
  // commit the new session. Ordinary pagination/reconcile never enters here:
  // same-route window refreshes use `controller.noteSameRouteWindowUpdate`
  // (windowId only, no provenance switch); message navigation / edit mode
  // uses its own transaction tokens, never a route transition.
  const commitRouteWindowAtomic = useCallback(
    (
      fetchEpoch: number,
      topicIdAtStart: string,
      routeAtStart: string | null,
      window: MessageWindow,
      plan: ViewportFirstPositionPlan,
      onPublish?: () => void
    ): number | null => {
      const wid = windowIdentityKey(window) ?? `epoch-${fetchEpoch}`
      // Render-target currency (selected topic/route, mount, session) is the
      // render-layer fact the controller cannot see; it is decided BEFORE the
      // apply so a refusal changes no phase, publishes nothing, arms nothing.
      if (!isRenderTargetCurrent(fetchEpoch, topicIdAtStart, routeAtStart)) {
        return null
      }
      // Session currency, `fetch-hold` phase, matching intent, and a non-empty
      // identity are ONE controller-owned rule
      // (`controller.canAcceptTransitionWindow`, enforced by the apply above).
      // A refused apply mutates nothing and returns before `onPublish`, so this
      // entry does not restate that rule — and never publishes on a session the
      // controller would refuse.
      const ok = controller.applyTransitionWindow(fetchEpoch, { topicId: topicIdAtStart, route: routeAtStart }, wid)
      if (!ok) {
        return null
      }
      // Joint publish stays synchronous inside the commit: after the accepted
      // apply (the provenance the controller just bound), before the dispatch.
      if (onPublish) onPublish()
      viewportDispatch({ type: 'window/apply', window })
      armTransitionPlanDelivery(fetchEpoch, topicIdAtStart, routeAtStart, plan)
      const scrollToken = {}
      viewportDispatch({ type: 'scroll/begin', mode: 'anchoring', token: scrollToken })
      notifyViewport()
      return fetchEpoch
    },
    [armTransitionPlanDelivery, controller, isRenderTargetCurrent, notifyViewport, viewportDispatch]
  )
  // Divider-only visible incremental rebase entry (fast path, never hidden).
  // Synchronously rebases the existing rendered list (shared prefix stays
  // mounted by stable ID), records session epoch + target route + window
  // identity as rendered via `applyVisibleRebaseWindow` (fetch-hold → aligned
  // directly, no positioning/visibility:hidden), and arms the synchronous
  // first compensation + bounded quiet sequence below. Ownership + anchoring
  // token stay held until the quiet sequence commits or deliberately falls
  // back/terminates. Stale epochs refuse with no dispatch and never disturb
  // the new session. Any eligibility/residency doubt must take the hidden
  // searching path instead — never this entry. No stable commit happens here.
  const commitDividerVisibleAtomic = useCallback(
    (
      fetchEpoch: number,
      topicIdAtStart: string,
      routeAtStart: string | null,
      window: MessageWindow,
      visible: {
        dividerKey: string
        anchorMessageId: string
        parentOfDivider: string | null
        sharedMessageId: string | null
        sharedOffset: number | null
        wantOffset: number
      },
      onPublish?: () => void
    ): number | null => {
      // The controller's ONE visible-rebase acceptance rule owns session
      // currency, `fetch-hold`, target match, and the divider/top intent kind
      // (`canAcceptVisibleRebaseWindow`). An accepted apply already advances
      // the session to `aligned`, so any fact that must refuse the session
      // outright is narrowed HERE, before the apply: the divider kind, a
      // non-empty window, and the render-target currency of the selected
      // topic/route (which the controller cannot see).
      const intent = controller.currentIntent
      if (!intent || intent.kind !== 'divider') return null
      if ((window.displayMessages?.length ?? 0) === 0) return null
      if (!isRenderTargetCurrent(fetchEpoch, topicIdAtStart, routeAtStart)) return null
      const wid = windowIdentityKey(window) ?? `epoch-${fetchEpoch}`
      const ok = controller.applyVisibleRebaseWindow(fetchEpoch, { topicId: topicIdAtStart, route: routeAtStart }, wid)
      if (!ok) return null
      // Joint publish stays synchronous inside the commit, after the accepted
      // apply and before the window dispatch.
      if (onPublish) onPublish()
      cancelDividerVisibleQuiet()
      viewportDispatch({ type: 'window/apply', window })
      dividerVisibleRef.current = {
        ownerEpoch: fetchEpoch,
        topicId: topicIdAtStart,
        routeId: routeAtStart,
        dividerKey: visible.dividerKey,
        anchorMessageId: visible.anchorMessageId,
        parentOfDivider: visible.parentOfDivider,
        sharedMessageId: visible.sharedMessageId,
        sharedOffset: visible.sharedOffset,
        wantOffset: visible.wantOffset,
        windowId: wid,
        quietArmed: false
      }
      const scrollToken = {}
      viewportDispatch({ type: 'scroll/begin', mode: 'anchoring', token: scrollToken })
      notifyViewport()
      return fetchEpoch
    },
    [cancelDividerVisibleQuiet, controller, isRenderTargetCurrent, notifyViewport, viewportDispatch]
  )
  // Top-only visible incremental rebase entry (fast path, never hidden).
  // Synchronously rebases the existing rendered list (shared prefix through
  // the saved anchor stays mounted by stable ID), records session epoch +
  // target route + window identity as rendered via `applyVisibleRebaseWindow`
  // (fetch-hold → aligned directly, no positioning/visibility:hidden), and
  // arms the synchronous first compensation + bounded quiet sequence below.
  // The target route's own saved offset is used independently (never the
  // divider click offset). Ownership + anchoring token stay held until the
  // quiet sequence identity-commits or deliberately terminates. Stale epochs
  // refuse with no dispatch and never disturb the new session. Any
  // eligibility/residency doubt must take the existing hidden atomic path
  // instead — never this entry, never divider search. No stable commit here.
  const commitTopVisibleAtomic = useCallback(
    (
      fetchEpoch: number,
      topicIdAtStart: string,
      routeAtStart: string | null,
      window: MessageWindow,
      visible: { anchorMessageId: string; wantOffset: number },
      onPublish?: () => void
    ): number | null => {
      // Same single acceptance rule as the divider entry
      // (`controller.canAcceptVisibleRebaseWindow` owns session currency,
      // `fetch-hold`, target match, and the top/divider kind). The top entry
      // keeps its own domain narrowing before the apply — a non-empty window,
      // a real anchor id, a finite offset, and the render-target currency of
      // the selected topic/route — because an accepted apply advances the
      // session to `aligned` and a later refusal would strand it.
      const intent = controller.currentIntent
      if (!intent || intent.kind !== 'top') return null
      if ((window.displayMessages?.length ?? 0) === 0) return null
      if (typeof visible.anchorMessageId !== 'string' || visible.anchorMessageId.length === 0) return null
      if (typeof visible.wantOffset !== 'number' || !Number.isFinite(visible.wantOffset)) return null
      if (!isRenderTargetCurrent(fetchEpoch, topicIdAtStart, routeAtStart)) return null
      const wid = windowIdentityKey(window) ?? `epoch-${fetchEpoch}`
      const ok = controller.applyVisibleRebaseWindow(fetchEpoch, { topicId: topicIdAtStart, route: routeAtStart }, wid)
      if (!ok) return null
      // Joint publish stays synchronous inside the commit, after the accepted
      // apply and before the window dispatch.
      if (onPublish) onPublish()
      cancelTopVisibleQuiet()
      viewportDispatch({ type: 'window/apply', window })
      topVisibleRef.current = {
        ownerEpoch: fetchEpoch,
        topicId: topicIdAtStart,
        routeId: routeAtStart,
        anchorMessageId: visible.anchorMessageId,
        wantOffset: visible.wantOffset,
        windowId: wid,
        quietArmed: false
      }
      const scrollToken = {}
      viewportDispatch({ type: 'scroll/begin', mode: 'anchoring', token: scrollToken })
      notifyViewport()
      return fetchEpoch
    },
    [cancelTopVisibleQuiet, controller, isRenderTargetCurrent, notifyViewport, viewportDispatch]
  )
  const endDividerSearchTerminal = useCallback(
    (epoch: number, _reason: DividerSearchTerminalReason): void => {
      void _reason
      // Terminal fallback: explicit fail-visible release exactly once, never
      // a divider-position commit. failVisibleTransition is session-gated: it
      // releases only while this epoch still owns the transition (superseded
      // searches are already inert). The pre-existing target route snapshot
      // is preserved — correct because no verified divider position exists to
      // persist, and persisting the edge/intermediate scroll would corrupt the
      // next restore of this route.
      if (dividerProgressRef.current?.ownerEpoch === epoch) dividerProgressRef.current = null
      if (searchAligningRef.current === epoch) searchAligningRef.current = null
      failVisibleTransition(epoch)
    },
    [failVisibleTransition]
  )
  const alignAndCommitDividerSearch = useCallback(
    async (
      epoch: number,
      topicIdAtStart: string,
      routeAtStart: string | null,
      alignKind: 'divider-row' | 'shared-message'
    ): Promise<void> => {
      if (searchAligningRef.current === epoch) {
        return
      }
      searchAligningRef.current = epoch
      try {
        const search = dividerProgressRef.current
        if (!search || search.ownerEpoch !== epoch) {
          return
        }
        const live = scrollContainerRef.current
        if (!live) {
          endDividerSearchTerminal(epoch, 'missing-window')
          return
        }
        const stillTarget = () =>
          isRestoreTargetValid({
            topicMatch: topicIdRef.current === topicIdAtStart,
            routeMatch: routeRef.current === routeAtStart,
            mounted: !unmountedRef.current,
            epochCurrent: controller.isSessionCurrent(epoch)
          })
        if (!stillTarget()) {
          endDividerSearchTerminal(epoch, 'superseded')
          return
        }
        const esc =
          typeof CSS !== 'undefined' &&
          typeof (CSS as unknown as { escape?: (v: string) => string }).escape === 'function'
            ? (CSS as unknown as { escape: (v: string) => string }).escape
            : (v: string) => v
        const getDividerRowEl = (): HTMLElement | null => {
          const row =
            (document.querySelector(`[data-divider-key="${esc(search.dividerKey)}"]`) as HTMLElement | null) ??
            (document.querySelector(
              `[data-testid="${esc(dividerRowTestId(search.anchorMessageId, search.parentOfDivider))}"]`
            ) as HTMLElement | null)
          return row && row.isConnected ? row : null
        }
        const getSharedEl = (): HTMLElement | null => {
          if (!search.sharedMessageId) return null
          return getMessageRowById(search.sharedMessageId)
        }
        const measureEl = (el: HTMLElement | null): number | null => {
          if (!el) return null
          try {
            return el.getBoundingClientRect().top - live.getBoundingClientRect().top
          } catch {
            return null
          }
        }
        const targetEl = alignKind === 'divider-row' ? getDividerRowEl() : getSharedEl()
        const measured = measureEl(targetEl)
        if (targetEl === null || measured === null) {
          // Lost residency between decision and alignment (layout churn):
          // re-step instead of aligning a ghost.
          searchAligningRef.current = null
          return
        }
        const capturedTarget =
          alignKind === 'divider-row'
            ? search.wantOffset !== null && Number.isFinite(search.wantOffset)
              ? search.wantOffset
              : measured
            : search.sharedOffset !== null && Number.isFinite(search.sharedOffset)
              ? search.sharedOffset
              : measured
        if (!stillTarget()) return
        // Compensate to the CAPTURED offset (never the outgoing raw
        // scrollTop, never an arbitrary delay), then settle one frame for
        // post-alignment layout quiet. ≤12px contract preserved (1px
        // epsilon). The persistent keeper holds the offset across late
        // layout; no bounded rAF stabilizer, no second session. The arm's
        // scroll token stays held until the commit below releases it.
        const delta = measured - capturedTarget
        if (Math.abs(delta) > 1) {
          try {
            live.scrollTop += delta
          } catch {
            return
          }
        }
        try {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        } catch {
          // fail-closed: commit gated below still verifies currency
        }
        if (!stillTarget()) return
        // The ONE stable commit for this divider restore: resident +
        // aligned + quiet. Advances displayed provenance, ends
        // ownership/token (release exactly once inside). Stale epochs
        // (superseded, user-cancelled, unmounted) never commit: the
        // cancelling owner already released exactly once.
        if (controller.isSessionCurrent(epoch)) {
          commitDisplayedStable(topicIdAtStart, routeAtStart, epoch)
          if (dividerProgressRef.current?.ownerEpoch === epoch) dividerProgressRef.current = null
        }
      } finally {
        if (searchAligningRef.current === epoch) searchAligningRef.current = null
      }
    },
    [commitDisplayedStable, controller, endDividerSearchTerminal, scrollContainerRef]
  )
  const stepDividerSearch = useCallback(() => {
    const search = dividerProgressRef.current
    if (!search) return
    // Supersession: a newer transition already owns the viewport (arming
    // clears the record, so reaching here with a mismatch is belt-and-braces).
    if (
      search.topicId !== topicIdRef.current ||
      search.routeId !== routeRef.current ||
      search.ownerEpoch !== controller.currentEpoch ||
      unmountedRef.current
    ) {
      if (search.ownerEpoch === controller.currentEpoch && !unmountedRef.current) {
        endDividerSearchTerminal(search.ownerEpoch, 'superseded')
      } else if (dividerProgressRef.current === search) {
        dividerProgressRef.current = null
      }
      return
    }
    if (searchAligningRef.current === search.ownerEpoch) return
    const committed = viewportStateRef.current
    const live = scrollContainerRef.current
    const esc =
      typeof CSS !== 'undefined' && typeof (CSS as unknown as { escape?: (v: string) => string }).escape === 'function'
        ? (CSS as unknown as { escape: (v: string) => string }).escape
        : (v: string) => v
    let dividerResident = false
    let sharedResident = false
    try {
      if (live) {
        const row = document.querySelector(`[data-divider-key="${esc(search.dividerKey)}"]`) as HTMLElement | null
        dividerResident = !!row && row.isConnected
        if (!dividerResident && search.sharedMessageId) {
          sharedResident = getMessageRowById(search.sharedMessageId) !== null
        } else if (dividerResident) {
          sharedResident = false
        }
      }
    } catch {
      dividerResident = false
      sharedResident = false
    }
    const preferred: PreferredRestoreAnchorSnapshot =
      search.wantOffset !== null
        ? { kind: 'divider-row', dividerKey: search.dividerKey, targetOffset: search.wantOffset }
        : search.sharedMessageId !== null && search.sharedOffset !== null
          ? { kind: 'message-row', messageId: search.sharedMessageId, targetOffset: search.sharedOffset }
          : { kind: 'divider-row', dividerKey: search.dividerKey, targetOffset: 0 }
    const decision = decideDividerRestoreSearchStep(
      {
        dividerResident,
        sharedResident,
        hasMoreOlder: committed.window?.hasMoreOlder ?? false,
        loadingOlder: committed.loading.older,
        pagesDriven: search.pagesDriven,
        targetCurrent: true,
        mounted: true,
        hasWindow: (committed.window?.displayMessages.length ?? 0) > 0,
        lastLoadFailed: search.lastLoadFailed
      },
      preferred
    )
    if (decision.action === 'align-and-commit') {
      void alignAndCommitDividerSearch(search.ownerEpoch, search.topicId, search.routeId, decision.alignKind)
      return
    }
    if (decision.action === 'drive-older') {
      // Single-flight: another ordinary page (either direction) currently owns
      // the read lease — do NOT record this window as driven, so the next step
      // (window commit / load settle) drives it for real instead of stalling.
      if (!isPaginationFetchLeaseFree(paginationFetchLeaseRef.current)) return
      // Explicit restore-owned drive (no scroll event required): short
      // windows at edge=0 may never reach the app-owned user trigger, so
      // the search owns pagination directly — the SAME load path with an
      // explicit direction + preferred restore anchor, never a second
      // lifecycle. Dedup on the committed window identity so one window
      // drives exactly one page.
      const key = windowIdentityKey(committed.window)
      if (key !== null && search.drivenWindowKey === key) return
      search.drivenWindowKey = key
      search.pagesDriven += 1
      search.lastLoadFailed = false
      void startWindowPageLoad('older', decision.preferred)
      return
    }
    if (decision.action === 'wait-load') {
      return
    }
    endDividerSearchTerminal(search.ownerEpoch, decision.reason)
  }, [alignAndCommitDividerSearch, endDividerSearchTerminal, scrollContainerRef, startWindowPageLoad])

  // Committed-window watcher: after each restore-owned older page lands (or
  // any window change while searching), re-step the search — continue driving
  // while the anchor is absent, align+commit once resident, terminate at the
  // oldest edge. Explicit, scroll-event-independent. Never drives while the
  // target is still hidden pre-paint, while a page is in flight, or while an
  // alignment is running for this epoch.
  useEffect(() => {
    const search = dividerProgressRef.current
    if (!search) return
    if (viewportPhaseAttr !== 'revealed') return
    if (searchAligningRef.current === search.ownerEpoch) return
    stepDividerSearch()
  }, [viewportState.window, viewportState.loading.older, viewportPhaseAttr, stepDividerSearch])

  // Divider-only visible rebase: synchronous first compensation + bounded
  // quiet sequence (fast path, layout phase, never hidden).
  // The visible commit above rebased the rendered list synchronously with the
  // container still visible (phase `aligned`, never `positioning`). This layout
  // effect applies the FIRST compensation synchronously before paint
  // (divider → wantOffset, explicit shared fallback → sharedOffset), then
  // schedules a bounded quiet sequence (≥1 rAF after the write, at most one
  // residual recheck frame). No stable commit happens in this layout effect:
  // the quiet callback revalidates mounted/topic/route/epoch/current
  // intent/current rendered window identity + resident divider-or-shared
  // fallback, applies a residual correction when needed, and only then runs
  // the ONE existing stable commit. No timer/stabilizer loop, no intermediate
  // snapshot write. Post-apply lost residency fails closed INTO the existing
  // hidden searching path under the SAME epoch/intent/ownership (aligned →
  // searching via `fallbackVisibleToSearch`, then the restore-owned
  // coordinator). A failed final commit while the epoch is still current
  // explicitly fails/terminates the visible transition (never clears the
  // pending driver first); stale callbacks never touch a newer session.
  useLayoutEffect(() => {
    const pending = dividerVisibleRef.current
    if (!pending) return
    // The quiet sequence owns the remainder once armed: a re-run for the same
    // pending must not apply a second first compensation or a second commit.
    if (pending.quietArmed) return
    if (!controller.isSessionCurrent(pending.ownerEpoch)) {
      if (dividerVisibleRef.current === pending) dividerVisibleRef.current = null
      return
    }
    if (controller.currentPhase !== 'aligned') return
    if (topicIdRef.current !== pending.topicId || routeRef.current !== pending.routeId) {
      failVisibleTransition(pending.ownerEpoch)
      return
    }
    const live = scrollContainerRef.current
    if (!live || unmountedRef.current) {
      failVisibleTransition(pending.ownerEpoch)
      return
    }
    const esc =
      typeof CSS !== 'undefined' && typeof (CSS as unknown as { escape?: (v: string) => string }).escape === 'function'
        ? (CSS as unknown as { escape: (v: string) => string }).escape
        : (v: string) => v
    // Post-apply lost-residency fallback into hidden searching (same session).
    // Explicit, stale-safe, no stable write: the search coordinator owns the
    // remainder (restore-owned pagination → resident → aligned → quiet →
    // the ONE stable commit). The anchoring scroll token stays held across
    // the transition; ownership releases only at that commit or a terminal.
    const fallBackToHiddenSearch = (): void => {
      const epoch = pending.ownerEpoch
      if (dividerVisibleRef.current !== pending && dividerProgressRef.current?.ownerEpoch !== epoch) {
        // Not ours anymore: stale work stays inert, never touches the newer
        // session.
        return
      }
      if (!controller.isSessionCurrent(epoch)) {
        if (dividerVisibleRef.current === pending) dividerVisibleRef.current = null
        return
      }
      cancelDividerVisibleQuiet()
      const progress = buildDividerSearchProgressFromVisible({
        ownerEpoch: pending.ownerEpoch,
        topicId: pending.topicId,
        routeId: pending.routeId,
        dividerKey: pending.dividerKey,
        anchorMessageId: pending.anchorMessageId,
        parentOfDivider: pending.parentOfDivider,
        sharedMessageId: pending.sharedMessageId,
        sharedOffset: pending.sharedOffset,
        wantOffset: pending.wantOffset
      })
      if (!progress) {
        failVisibleTransition(epoch)
        return
      }
      if (!controller.fallbackVisibleToSearch(epoch)) {
        failVisibleTransition(epoch)
        return
      }
      dividerProgressRef.current = progress
      if (dividerVisibleRef.current === pending) dividerVisibleRef.current = null
      notifyViewport()
      try {
        stepDividerSearch()
      } catch {
        // fail-closed: the committed-window watcher re-steps on window change
      }
    }
    const resolveTarget = (): { el: HTMLElement; target: number } | null => {
      try {
        const row = document.querySelector(`[data-divider-key="${esc(pending.dividerKey)}"]`) as HTMLElement | null
        if (row && row.isConnected) {
          if (typeof pending.wantOffset !== 'number' || !Number.isFinite(pending.wantOffset)) return null
          return { el: row, target: pending.wantOffset }
        }
        if (pending.sharedMessageId) {
          const el = getMessageRowById(pending.sharedMessageId)
          if (el) {
            if (typeof pending.sharedOffset !== 'number' || !Number.isFinite(pending.sharedOffset)) return null
            return { el, target: pending.sharedOffset }
          }
        }
        return null
      } catch {
        return null
      }
    }
    const measureOffset = (el: HTMLElement): number | null => {
      try {
        return el.getBoundingClientRect().top - live.getBoundingClientRect().top
      } catch {
        return null
      }
    }
    // Explicit terminal for current-session failures: never clears the driver
    // alone (termination owns the clear + exactly-once token release). Stale
    // work drops only its own driver and never touches a newer session.
    const dropOrFailVisible = (): void => {
      if (controller.isSessionCurrent(pending.ownerEpoch)) {
        failVisibleTransition(pending.ownerEpoch)
      } else if (dividerVisibleRef.current === pending) {
        dividerVisibleRef.current = null
      }
    }
    // Quiet-callback currency gate (strict): mounted/topic/route/epoch/phase/
    // intent/rendered window identity + live committed window must all still
    // agree with the pending visible driver. No adoption: a same-current
    // window mismatch is a current-session failure (explicit fail/terminate
    // via dropOrFailVisible, or the hidden fallback when anchor residency is
    // lost). Stale superseded work only clears its own pending ref.
    const quietCurrent = (): { ok: boolean; lostResidency: boolean } => {
      if (unmountedRef.current) return { ok: false, lostResidency: false }
      if (topicIdRef.current !== pending.topicId || routeRef.current !== pending.routeId) {
        return { ok: false, lostResidency: false }
      }
      if (!controller.isSessionCurrent(pending.ownerEpoch)) return { ok: false, lostResidency: false }
      if (controller.currentPhase !== 'aligned') return { ok: false, lostResidency: false }
      const intent = controller.currentIntent
      if (!intent || intent.kind !== 'divider') return { ok: false, lostResidency: false }
      if (intent.topicId !== pending.topicId || intent.targetRoute !== pending.routeId) {
        return { ok: false, lostResidency: false }
      }
      try {
        const liveWindowId = windowIdentityKey(viewportStateRef.current.window)
        if (!liveWindowId || liveWindowId !== pending.windowId) {
          if (!resolveTarget()) return { ok: false, lostResidency: true }
          return { ok: false, lostResidency: false }
        }
      } catch {
        return { ok: false, lostResidency: false }
      }
      const rendered = controller.renderedProvenance
      if (!rendered || rendered.epoch !== pending.ownerEpoch || rendered.windowId !== pending.windowId) {
        if (!resolveTarget()) return { ok: false, lostResidency: true }
        return { ok: false, lostResidency: false }
      }
      if (!resolveTarget()) return { ok: false, lostResidency: true }
      return { ok: true, lostResidency: false }
    }
    const commitQuiet = (): void => {
      const gate = quietCurrent()
      if (!gate.ok) {
        if (gate.lostResidency) {
          fallBackToHiddenSearch()
          return
        }
        // Same-current window mismatch: explicit fail/terminate (releases
        // exactly once, preserves the pre-existing snapshot). Stale work
        // drops only its own driver.
        dropOrFailVisible()
        return
      }
      const ok = commitDisplayedStable(pending.topicId, pending.routeId, pending.ownerEpoch)
      if (ok) {
        if (dividerVisibleRef.current === pending) dividerVisibleRef.current = null
        notifyViewport()
        return
      }
      // Commit refused: while this epoch is still current the visible
      // transition must explicitly fail/terminate (releases exactly once,
      // preserves the pre-existing snapshot). Never clear the pending driver
      // first — termination owns the clear. Stale epochs stay inert.
      if (controller.isSessionCurrent(pending.ownerEpoch)) {
        failVisibleTransition(pending.ownerEpoch)
        return
      }
      if (dividerVisibleRef.current === pending) dividerVisibleRef.current = null
    }
    try {
      const first = resolveTarget()
      if (!first) {
        fallBackToHiddenSearch()
        return
      }
      const have = measureOffset(first.el)
      if (have === null) {
        fallBackToHiddenSearch()
        return
      }
      const delta = have - first.target
      if (Math.abs(delta) > 1) {
        try {
          live.scrollTop += delta
        } catch {
          failVisibleTransition(pending.ownerEpoch)
          return
        }
      }
      // Hold the same session/ownership + anchoring token across the quiet
      // sequence: no commit, no snapshot write, no phase change here.
      pending.quietArmed = true
      cancelDividerVisibleQuiet()
      dividerVisibleRafRef.current = requestAnimationFrame(() => {
        dividerVisibleRafRef.current = null
        // Stale scheduled work must no-op against a newer session.
        if (dividerVisibleRef.current !== pending) return
        const gate = quietCurrent()
        if (!gate.ok) {
          if (gate.lostResidency) {
            fallBackToHiddenSearch()
            return
          }
          // Same-current window mismatch terminates explicitly (releases
          // exactly once); stale work drops only its own driver.
          dropOrFailVisible()
          return
        }
        // Residual re-measure: late layout (fonts/images/divider) may have
        // moved the target after the first write. A second correction waits
        // one more frame and revalidates before the commit.
        const current = resolveTarget()
        if (!current) {
          fallBackToHiddenSearch()
          return
        }
        const reHave = measureOffset(current.el)
        if (reHave === null) {
          fallBackToHiddenSearch()
          return
        }
        const residual = reHave - current.target
        if (Math.abs(residual) > 1) {
          try {
            live.scrollTop += residual
          } catch {
            failVisibleTransition(pending.ownerEpoch)
            return
          }
          dividerVisibleRafRef.current = requestAnimationFrame(() => {
            dividerVisibleRafRef.current = null
            if (dividerVisibleRef.current !== pending) return
            commitQuiet()
          })
          return
        }
        commitQuiet()
      })
    } catch {
      failVisibleTransition(pending.ownerEpoch)
    }
  }, [
    viewportState.window,
    controller,
    cancelDividerVisibleQuiet,
    commitDisplayedStable,
    failVisibleTransition,
    notifyViewport,
    scrollContainerRef,
    stepDividerSearch
  ])

  // Top-only visible rebase: synchronous first compensation + bounded quiet
  // sequence (fast path, layout phase, never hidden).
  // The visible commit above rebased the rendered list synchronously with the
  // container still visible (phase `aligned`, never `positioning`). This layout
  // effect applies the FIRST compensation synchronously before paint (saved
  // anchor → saved offset, via the raw-ID row lookup, never a selector
  // escape), then schedules a bounded quiet sequence (≥1 rAF after the write,
  // at most one residual recheck frame). No stable commit happens in this
  // layout effect: the quiet callback revalidates mounted/topic/route/epoch/
  // current intent/current rendered window identity + resident anchor, applies
  // a residual correction when needed, verifies the requested anchor against
  // the strict subpixel gate (0.05px — a ~0.2px residual already flips strict
  // crossing-first detection to the neighbor row), and only an `aligned`
  // anchor runs the ONE identity-stable snapshot commit
  // (`commitDisplayedStableWithAnchor`). A clamped/unmeasurable window or a
  // residual beyond the bar after the bounded writes retries hidden under
  // the SAME epoch instead of committing a drift. No timer/
  // stabilizer loop, no intermediate snapshot write. Post-apply loss of
  // coverage/residency/alignment fails closed into the EXISTING hidden atomic
  // restore under the SAME epoch (rewind aligned → fetch-hold, commit the
  // stashed authoritative target window + plan, hidden retry, ownership held
  // until it settles) — never divider search semantics, never a second
  // controller truth, never the union identity adopted as hidden proof. Only
  // when that hidden path actually cannot restore (missing payload, rewind or
  // hidden commit refused, retry unresolvable) does the terminal preserve run
  // (fail-visible, prior snapshot kept). Stale callbacks stay inert and never
  // touch a newer session. A failed final commit while the epoch is still
  // current tries the hidden retry first (never clears the pending driver
  // first); stale callbacks never touch a newer session.
  useLayoutEffect(() => {
    const pending = topVisibleRef.current
    if (!pending) return
    if (pending.quietArmed) return
    if (!controller.isSessionCurrent(pending.ownerEpoch)) {
      if (topVisibleRef.current === pending) topVisibleRef.current = null
      if (topHiddenFallbackRef.current?.ownerEpoch === pending.ownerEpoch) topHiddenFallbackRef.current = null
      return
    }
    if (controller.currentPhase !== 'aligned') return
    if (topicIdRef.current !== pending.topicId || routeRef.current !== pending.routeId) {
      failVisibleTransition(pending.ownerEpoch)
      return
    }
    const live = scrollContainerRef.current
    if (!live || unmountedRef.current) {
      failVisibleTransition(pending.ownerEpoch)
      return
    }
    const resolveTarget = (): { el: HTMLElement; target: number } | null => {
      try {
        const el = getMessageRowById(pending.anchorMessageId)
        if (!el) return null
        if (typeof pending.wantOffset !== 'number' || !Number.isFinite(pending.wantOffset)) return null
        return { el, target: pending.wantOffset }
      } catch {
        return null
      }
    }
    const measureOffset = (el: HTMLElement): number | null => {
      try {
        return el.getBoundingClientRect().top - live.getBoundingClientRect().top
      } catch {
        return null
      }
    }
    // Strict single-step offset gate for the requested anchor: one synchronous
    // scroll-metric read paired with the offset measurement, decided by the
    // shared pure `resolveTopVisibleOffsetGate` (0.05px bar). Only `aligned`
    // may precede the one WithAnchor commit; `clamped`/`unmeasurable` fall
    // back to the same-epoch hidden path, never a drifted commit.
    const measureTopVisibleGate = (target: number, have: number | null) => {
      try {
        const metrics = readScrollMetrics(live)
        return resolveTopVisibleOffsetGate({
          haveOffset: have,
          wantOffset: target,
          scrollTop: metrics.scrollTop,
          maxScrollTop: maxScrollTop(metrics)
        })
      } catch {
        return resolveTopVisibleOffsetGate({
          haveOffset: null,
          wantOffset: target,
          scrollTop: Number.NaN,
          maxScrollTop: Number.NaN
        })
      }
    }
    const dropOrFailVisible = (): void => {
      if (controller.isSessionCurrent(pending.ownerEpoch)) {
        failVisibleTransition(pending.ownerEpoch)
      } else {
        if (topVisibleRef.current === pending) topVisibleRef.current = null
        if (topHiddenFallbackRef.current?.ownerEpoch === pending.ownerEpoch) topHiddenFallbackRef.current = null
      }
    }
    // Same-epoch top visible → hidden fallback (bounded, no new lifecycle).
    // Rewinds aligned → fetch-hold and commits the stashed authoritative
    // target window + first-position plan through the EXISTING hidden entry,
    // then runs the hidden retry (fold-reveal, bounded projection wait,
    // direct settle, identity commit gate) under the same epoch with
    // ownership held throughout. No W1→W2 adoption (the union identity is
    // never rebound as hidden proof), no programmatic snapshot pollution (the
    // ONE identity commit is the only writer), no divider semantics. Stale
    // work stays inert; terminal preserve runs only when the hidden path
    // actually cannot restore.
    const runTopHiddenRetry = async (fb: {
      ownerEpoch: number
      topicId: string
      routeId: string | null
      anchorMessageId: string
      wantOffset: number
      isAtBottom: boolean
    }): Promise<void> => {
      const epoch = fb.ownerEpoch
      const stillTarget = (): boolean =>
        isRestoreTargetValid({
          topicMatch: topicIdRef.current === fb.topicId,
          routeMatch: routeRef.current === fb.routeId,
          mounted: !unmountedRef.current,
          epochCurrent: controller.currentEpoch === epoch
        })
      // Placement ack: the hidden fallback's fresh plan places in the
      // pre-paint layout effect of the same-epoch hidden commit — settle
      // work must not run before that attempt is observed.
      const retryPlacementObserved = await awaitPlanPlacement(epoch, stillTarget)
      if (!retryPlacementObserved) {
        failVisibleTransition(epoch)
        return
      }
      try {
        if (checkElement(fb.anchorMessageId) === 'hidden') {
          await selectMessageForFold(fb.anchorMessageId)
        }
      } catch {
        // fail-closed: commit gate below still verifies residency
      }
      if (!stillTarget()) {
        failVisibleTransition(epoch)
        return
      }
      try {
        const projectionReady = await waitForProjectionCommit(fb.anchorMessageId, () => !stillTarget())
        if (!projectionReady) {
          failVisibleTransition(epoch)
          return
        }
      } catch {
        failVisibleTransition(epoch)
        return
      }
      if (!stillTarget()) {
        failVisibleTransition(epoch)
        return
      }
      const retryLive = scrollContainerRef.current
      if (retryLive && typeof fb.wantOffset === 'number' && Number.isFinite(fb.wantOffset)) {
        const settleOnce = (): boolean => {
          try {
            const el = getMessageRowById(fb.anchorMessageId)
            if (!el || !stillTarget()) return false
            const have = el.getBoundingClientRect().top - retryLive.getBoundingClientRect().top
            const delta = have - fb.wantOffset
            if (Math.abs(delta) > 1) retryLive.scrollTop += delta
            return true
          } catch {
            return false
          }
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        if (!stillTarget()) {
          failVisibleTransition(epoch)
          return
        }
        settleOnce()
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        if (!stillTarget()) {
          failVisibleTransition(epoch)
          return
        }
        settleOnce()
      }
      if (!controller.isSessionCurrent(epoch)) return
      // Hidden commit gate under the original policies: the saved anchor must
      // be covered (projection) and resident (DOM) before it may become the
      // route snapshot — an unmet valid anchor fails visible and preserves
      // the prior snapshot, never a fallback commit.
      let projectionContains = false
      try {
        projectionContains = messagesRef.current.some((m) => m.id === fb.anchorMessageId)
      } catch {
        projectionContains = false
      }
      let domConnected = false
      try {
        domConnected = getMessageRowById(fb.anchorMessageId) !== null
      } catch {
        domConnected = false
      }
      if (
        !isTopStableCommittable({
          isAtBottom: fb.isAtBottom,
          snapshotInvalidForRoute: false,
          requestedAnchor: fb.anchorMessageId,
          projectionContains,
          domConnected
        })
      ) {
        failVisibleTransition(epoch)
        return
      }
      const ok = commitDisplayedStableWithAnchor(
        fb.topicId,
        fb.routeId,
        epoch,
        fb.anchorMessageId,
        Number.isFinite(fb.wantOffset) ? fb.wantOffset : null
      )
      if (!ok && controller.isSessionCurrent(epoch)) {
        failVisibleTransition(epoch)
      }
    }
    const fallBackToHiddenTop = (): void => {
      const epoch = pending.ownerEpoch
      // Stale work stays inert: never touch the newer session, only drop the
      // driver's own attempt data.
      if (topVisibleRef.current !== pending) return
      const fb = topHiddenFallbackRef.current
      if (!controller.isSessionCurrent(epoch)) {
        if (topVisibleRef.current === pending) topVisibleRef.current = null
        if (fb?.ownerEpoch === epoch) topHiddenFallbackRef.current = null
        return
      }
      // No materialized hidden plan for this epoch: the hidden path actually
      // cannot restore → terminal preserve (prior snapshot kept).
      if (!fb || fb.ownerEpoch !== epoch || fb.topicId !== pending.topicId || fb.routeId !== pending.routeId) {
        failVisibleTransition(epoch)
        return
      }
      cancelTopVisibleQuiet()
      if (topVisibleRef.current === pending) topVisibleRef.current = null
      if (!controller.fallbackTopVisibleToHidden(epoch)) {
        topHiddenFallbackRef.current = null
        failVisibleTransition(epoch)
        return
      }
      const hiddenEpoch = commitRouteWindowAtomic(epoch, fb.topicId, fb.routeId, fb.targetWindow, fb.firstPlan, () =>
        acceptCommittedStructure(
          fb.topicId,
          fb.routeId,
          fb.chromeStructure,
          fb.chromeReference,
          fb.chromeRouteGeneration
        )
      )
      if (hiddenEpoch === null) {
        topHiddenFallbackRef.current = null
        failVisibleTransition(epoch)
        return
      }
      // Single-use payload consumed: the hidden path owns the remainder
      // (first-position layout + retry below). Ownership + token stay held.
      topHiddenFallbackRef.current = null
      notifyViewport()
      void runTopHiddenRetry(fb)
    }
    const quietCurrent = (): { ok: boolean; lostResidency: boolean } => {
      if (unmountedRef.current) return { ok: false, lostResidency: false }
      if (topicIdRef.current !== pending.topicId || routeRef.current !== pending.routeId) {
        return { ok: false, lostResidency: false }
      }
      if (!controller.isSessionCurrent(pending.ownerEpoch)) return { ok: false, lostResidency: false }
      if (controller.currentPhase !== 'aligned') return { ok: false, lostResidency: false }
      const intent = controller.currentIntent
      if (!intent || intent.kind !== 'top') return { ok: false, lostResidency: false }
      if (intent.topicId !== pending.topicId || intent.targetRoute !== pending.routeId) {
        return { ok: false, lostResidency: false }
      }
      try {
        const liveWindowId = windowIdentityKey(viewportStateRef.current.window)
        if (!liveWindowId || liveWindowId !== pending.windowId) {
          if (!resolveTarget()) return { ok: false, lostResidency: true }
          return { ok: false, lostResidency: false }
        }
      } catch {
        return { ok: false, lostResidency: false }
      }
      const rendered = controller.renderedProvenance
      if (!rendered || rendered.epoch !== pending.ownerEpoch || rendered.windowId !== pending.windowId) {
        if (!resolveTarget()) return { ok: false, lostResidency: true }
        return { ok: false, lostResidency: false }
      }
      if (!resolveTarget()) return { ok: false, lostResidency: true }
      return { ok: true, lostResidency: false }
    }
    const commitQuiet = (): void => {
      const gate = quietCurrent()
      if (!gate.ok) {
        // Coverage/residency/alignment loss retries hidden under the same
        // epoch; any other current-session divergence terminates. Stale work
        // only drops its own driver via dropOrFailVisible.
        if (gate.lostResidency) {
          fallBackToHiddenTop()
          return
        }
        dropOrFailVisible()
        return
      }
      // Strict pre-commit alignment verification: only a freshly measured
      // `aligned` anchor may take the one WithAnchor commit. A residual
      // beyond the bar after the bounded writes above (e.g. a clamped write
      // that never moved) retries hidden under the same epoch — never a
      // drifted commit, never a bottom/vicinity/tail fallback.
      const commitTarget = resolveTarget()
      const commitGate =
        commitTarget === null ? null : measureTopVisibleGate(commitTarget.target, measureOffset(commitTarget.el))
      if (commitGate === null || commitGate.status !== 'aligned') {
        fallBackToHiddenTop()
        return
      }
      const ok = commitDisplayedStableWithAnchor(
        pending.topicId,
        pending.routeId,
        pending.ownerEpoch,
        pending.anchorMessageId,
        pending.wantOffset
      )
      if (ok) {
        if (topVisibleRef.current === pending) topVisibleRef.current = null
        if (topHiddenFallbackRef.current?.ownerEpoch === pending.ownerEpoch) topHiddenFallbackRef.current = null
        notifyViewport()
        return
      }
      // Final visible commit refused while still current: the visible union
      // cannot complete → hidden retry first, terminal only if hidden cannot
      // restore. Stale epochs stay inert.
      if (controller.isSessionCurrent(pending.ownerEpoch)) {
        fallBackToHiddenTop()
        return
      }
      if (topVisibleRef.current === pending) topVisibleRef.current = null
      if (topHiddenFallbackRef.current?.ownerEpoch === pending.ownerEpoch) topHiddenFallbackRef.current = null
    }
    try {
      const first = resolveTarget()
      if (!first) {
        fallBackToHiddenTop()
        return
      }
      const have = measureOffset(first.el)
      const firstGate = measureTopVisibleGate(first.target, have)
      if (firstGate.status !== 'aligned' && firstGate.status !== 'adjustable') {
        // Clamped or unmeasurable in this small window: the saved offset is
        // unreachable here, so retry hidden under the same epoch (larger
        // authoritative scroll range) instead of clamping into a drift.
        fallBackToHiddenTop()
        return
      }
      if (firstGate.status === 'adjustable') {
        try {
          live.scrollTop += firstGate.delta
        } catch {
          failVisibleTransition(pending.ownerEpoch)
          return
        }
      }
      pending.quietArmed = true
      cancelTopVisibleQuiet()
      topVisibleRafRef.current = requestAnimationFrame(() => {
        topVisibleRafRef.current = null
        if (topVisibleRef.current !== pending) return
        const gate = quietCurrent()
        if (!gate.ok) {
          if (gate.lostResidency) {
            fallBackToHiddenTop()
            return
          }
          dropOrFailVisible()
          return
        }
        const current = resolveTarget()
        if (!current) {
          fallBackToHiddenTop()
          return
        }
        const reHave = measureOffset(current.el)
        // Closed loop: re-measure after the first write. A clamped write
        // re-measures unmoved and falls back instead of committing drift.
        const residualGate = measureTopVisibleGate(current.target, reHave)
        if (residualGate.status !== 'aligned' && residualGate.status !== 'adjustable') {
          fallBackToHiddenTop()
          return
        }
        if (residualGate.status === 'adjustable') {
          try {
            live.scrollTop += residualGate.delta
          } catch {
            failVisibleTransition(pending.ownerEpoch)
            return
          }
          topVisibleRafRef.current = requestAnimationFrame(() => {
            topVisibleRafRef.current = null
            if (topVisibleRef.current !== pending) return
            commitQuiet()
          })
          return
        }
        commitQuiet()
      })
    } catch {
      failVisibleTransition(pending.ownerEpoch)
    }
  }, [
    viewportState.window,
    awaitPlanPlacement,
    controller,
    cancelTopVisibleQuiet,
    checkElement,
    commitDisplayedStableWithAnchor,
    commitRouteWindowAtomic,
    failVisibleTransition,
    notifyViewport,
    acceptCommittedStructure,
    scrollContainerRef,
    selectMessageForFold,
    waitForProjectionCommit
  ])

  // Divider route switch: reliable visual invariant is "the clicked fork
  // divider row keeps the same pixel offset inside the container".
  // The clicked divider passes its stable identity (anchor + parent) and its
  // synchronously captured offset; Messages re-captures the same row before
  // the route leaves, loads the target route window around the fork anchor
  // (never the target history snapshot, never bottom), then restores the
  // SAME logical divider row to the SAME offset after commit + rAF, followed
  // by a bounded stabilizer for late Markdown/image/divider layout.
  // Fallback chain (never bottom): same anchor+parent divider row → shared
  // message visual anchor → fork message. The nearest-to-top message is NOT
  // the primary divider anchor. The OLD (displayed) route's stable snapshot
  // is frozen synchronously before the switch (displayed provenance); the
  // target route's snapshot is committed only on stable completion. The
  // loaded projection is rebased atomically (no blank/reset, no mixed route).
  //
  // Anchor namespaces (never cross-write): `dividerVisualAnchor` (this path,
  // pixel offset of the divider row), `routeSavedRowAnchor` (route-local
  // snapshot messageId + intraRowOffset, top-selector path), `contextAnchor`
  // (contextBoundaryMessageId, model-context boundary only).
  const handleSelectRoute = useCallback(
    async (branchId: string | null, anchorMessageId: string, dividerInfo?: DividerSwitchInfo) => {
      const topicId = topic.id
      if (branchId === routeRef.current) return
      const topicIdAtStart = topicId
      const prevRoute = routeRef.current
      // Divider-visual-anchor snapshot, captured synchronously before reload:
      // prefer the passed divider offset, else measure the stable divider row.
      const container = scrollContainerRef.current
      const containerRect = container?.getBoundingClientRect() ?? null
      const parentOfDivider = dividerInfo?.parentBranchId ?? prevRoute
      const dividerKey = dividerInfo?.dividerKey ?? buildDividerKey(anchorMessageId, parentOfDivider)
      // A head fork boundary has no message: its anchor id is relation identity
      // only, never a real message to read around or scroll to.
      const messageAnchorId = dividerInfo?.placement === 'head' ? null : anchorMessageId
      let dividerVisualAnchorOffset: number | null = dividerInfo?.dividerOffset ?? null
      if (dividerVisualAnchorOffset === null && container && containerRect) {
        try {
          const esc =
            typeof CSS !== 'undefined' &&
            typeof (CSS as unknown as { escape?: (v: string) => string }).escape === 'function'
              ? (CSS as unknown as { escape: (v: string) => string }).escape
              : (v: string) => v
          const row =
            (document.querySelector(`[data-divider-key="${esc(dividerKey)}"]`) as HTMLElement | null) ??
            (document.querySelector(
              `[data-testid="${esc(dividerRowTestId(anchorMessageId, parentOfDivider))}"]`
            ) as HTMLElement | null)
          dividerVisualAnchorOffset = captureDividerOffset(row, container)
        } catch {
          dividerVisualAnchorOffset = null
        }
      }
      // Shared-message fallback anchor (stable viewport-top content anchor,
      // crossing-first; NOT a min-abs-distance midpoint). Same cached visible
      // visual rows as every other capture path.
      const fallbackTop = findViewportTopAnchorWithOffset(container, {
        orderedRows: getOrderedAnchorRowsRef.current()
      })
      const sharedVisualMessageId = fallbackTop?.messageId ?? null
      // Outgoing-route freeze: synchronously snapshot the DISPLAYED route
      // BEFORE the selected route changes. Dropped while owned (transient):
      // the existing stable snapshot stands. Then open the divider session
      // (fetch-hold): the outgoing viewport stays visible during the fetch
      // below and no write may land under the incoming route identity. The
      // divider intent keeps ONLY the clicked divider's screen offset — the
      // target route's history is never read.
      saveDisplayedSnapshot()
      const capturedCurrentWindowAtStart = viewportStateRef.current.window
      const fetchEpoch = beginFetchHold(topicIdAtStart, branchId, {
        kind: 'divider',
        dividerKey,
        clickOffset: dividerVisualAnchorOffset
      })
      loadedRouteRef.current = claimLoadedRoute(branchId)
      cancelActiveLoads()
      // Incremental: keep the current viewport visible during the windowed
      // fetch (no topic/reset blank). Only the per-route window cache is
      // dropped so stale windows cannot satisfy the new route.
      windowCacheRef.current.clear()
      dispatch(activeBranchSet({ topicId, branchId }))
      // Deferred receipt: fetch without dispatching blocks/rebase so the
      // Redux projection + viewport window + controller phase commit in ONE
      // React batch (no intermediate paint with new suffix before compensation).
      // The receipt binds the raw response to its dispatch-source provenance
      // (topic/route/requestSeq/generations); the joint commit below rejects
      // expired receipts with zero projection/chrome/window pollution.
      let deferredBlocks: MessageBlock[] = []
      let deferredMessages: Message[] = []
      let deferredMutable: string[] = []
      let deferredReference: HistoryReferenceMeta | null = null
      let deferredReceipt: DeferredRouteWindowReceipt | null = null
      // Chrome co-commit: bundled structure rides the window receipt in the
      // same Main transaction (no second IPC, no store-catalog join). The
      // joint below carries both window and structure; a missing structure
      // fails closed with no publish.
      let deferredStructure: FetchMessagesWindowStructure | null = null
      try {
        const isStillTarget = (): boolean => topicIdRef.current === topicIdAtStart && routeRef.current === branchId
        const loadLatestWindow = async (): Promise<DeferredRouteWindowReceipt> => {
          const latestReceipt = await dispatchDeferredRouteWindowRead(
            dispatch,
            () => store.getState(),
            topicId,
            branchId,
            {
              kind: 'latest'
            }
          )
          if (!latestReceipt) {
            throw new Error('latest route fallback discarded as stale')
          }
          return latestReceipt
        }
        if (messageAnchorId === null) {
          // Head boundary: no message exists at the fork, so the target window
          // is read from the route itself instead of an anchor query.
          deferredReceipt = await loadLatestWindow()
        } else {
          try {
            const aroundReceipt = await dispatchDeferredRouteWindowRead(
              dispatch,
              () => store.getState(),
              topicId,
              branchId,
              {
                kind: 'around',
                anchorMessageId: messageAnchorId,
                before: NAVIGATION_VISUALLY_OLDER_GROUPS,
                after: NAVIGATION_VISUALLY_NEWER_GROUPS
              }
            )
            // Thunk void (superseded/route-moved/deleted/generation mismatch)
            // carries no identity: map to a retryable error so the caller can
            // fall back to latest instead of rendering a half state.
            if (!aroundReceipt) {
              throw new Error('around route read discarded as stale')
            }
            deferredReceipt = aroundReceipt
          } catch (aroundError) {
            if (!isStillTarget()) throw aroundError
            deferredReceipt = await loadLatestWindow()
          }
        }
        // Late receipt gate: a superseding request, route ABA, deletion or
        // generation advance during the fetch must not publish. Reuse the
        // shared pure checker (same rule as the top/deletion pipelines); the
        // controller commit entries layer intent/epoch/phase on top.
        if (!deferredReceipt || !isDeferredRouteWindowReceiptCurrent(() => store.getState(), deferredReceipt)) {
          throw new Error('route read discarded as stale')
        }
        const joint = toDeferredJointPayload(deferredReceipt)
        deferredBlocks = joint.blocks
        deferredMessages = joint.messages
        deferredMutable = joint.mutableMessageIds
        deferredReference = joint.reference
        // Bundled structure from the same receipt (explicit adapter, no silent
        // drop): required for the co-commit; missing fails closed with no
        // publish and no independent backfill.
        deferredStructure = joint.structure
        if (!deferredStructure) {
          throw new Error('route structure missing in bundled window response')
        }
      } catch (error) {
        logger.error(`[handleSelectRoute] Failed to load route for topic ${topicId}:`, error as Error)
        window.toast.error(t('message.true_branch.error'))
        failVisibleTransition(fetchEpoch)
        const dividerRecovery = decideDividerDoubleFailureRecovery({
          prevRoute,
          targetRoute: branchId,
          startTopicId: topicIdAtStart,
          currentTopicId: topicIdRef.current,
          currentRoute: routeRef.current
        })
        if (dividerRecovery.shouldRollback) {
          loadedRouteRef.current = claimLoadedRoute(dividerRecovery.rollbackTo)
          dispatch(activeBranchSet({ topicId, branchId: dividerRecovery.rollbackTo }))
        }
        return
      }
      if (topicIdRef.current !== topicIdAtStart || routeRef.current !== branchId) {
        failVisibleTransition(fetchEpoch)
        return
      }
      // Batched publish helper: blocks + rebase dispatched synchronously with
      // the window commit in the same tick (no intermediate paint).
      let deferredPublished = false
      const publishDeferredProjection = (unionMessages?: readonly Message[]): void => {
        if (deferredPublished) return
        deferredPublished = true
        // The divider-visible union (preserved trunk prefix through the fork
        // anchor plus the target exclusive suffix) is the published resident
        // order: every preserved row is verified continuous against the
        // authoritative target response, so the union is the target effective
        // route's own order — not a target-window-only replacement. The
        // existing rebase reducer upserts these entities and its block
        // cleanup keys on removed ids, so still-displayed rows and their
        // blocks stay alive atomically (no delete-then-restore). The hidden
        // path passes nothing and publishes the target window order as before.
        const residentMessages = unionMessages ?? deferredMessages
        // Read-only deferred route-window hydration: must not invalidate the semantic closure.
        if (deferredBlocks.length > 0) {
          dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(deferredBlocks), topicIdAtStart)))
        }
        dispatch(
          newMessagesActions.rebaseRouteMessages({
            topicId: topicIdAtStart,
            messages: [...residentMessages] as Message[],
            route: branchId,
            mutableMessageIds: [...deferredMutable],
            reference: deferredReference ?? null
          })
        )
        // Same batch as the projection: the read's own boundary record (route +
        // generation + the rows this read declared), so the retained boundary
        // describes the route this commit displayed — never the outgoing route
        // that happened to read last. Same rule as the top/deletion commits.
        publishCommittedRouteWindowBoundary(
          dispatch,
          topicIdAtStart,
          branchId,
          deferredReceipt?.response.window,
          deferredReceipt?.routeGeneration
        )
        // Accept the same receipt's structure AFTER the joint publication is
        // dispatched, so the owner rebaselines catalog/reference from committed
        // store state; still inside onPublish before window/apply.
        acceptCommittedStructure(
          topicIdAtStart,
          branchId,
          deferredStructure,
          deferredReference,
          deferredReceipt?.routeGeneration
        )
      }
      try {
        // Use the authoritative deferred messages directly (store not yet updated
        // due to deferPublish) so target viewport build is deterministic.
        const loaded = deferredMessages
        const routeWindow = deferredReceipt !== null ? deferredReceipt.response : null
        const authoritative = routeWindow ? readWindowAuthority(routeWindow.window) : undefined
        const dividerRestore = applyWindowTransition({
          kind: 'restore',
          loaded,
          anchors: [messageAnchorId, sharedVisualMessageId],
          older: NAVIGATION_VISUALLY_OLDER_GROUPS,
          newer: NAVIGATION_VISUALLY_NEWER_GROUPS,
          ...(authoritative ? { authoritative } : {})
        })
        const targetWindow = dividerRestore.kind === 'restored' ? dividerRestore.window : null
        if (targetWindow) {
          // Divider-only visible incremental rebase (fast path, never hidden):
          // fork-aligned route semantics — the preserved chain is the current
          // resident prefix through the fork (which may begin earlier than the
          // target around-window head), verified continuous against the
          // authoritative target response; only the target window's ordered
          // exclusive suffix is appended and the outgoing foreign suffix is
          // removed. The union window covers the preserved prefix plus the
          // suffix exactly, so shared rows keep their mounted DOM nodes and
          // the clicked divider stays at its offset via the layout
          // compensation below. Any eligibility doubt falls through to the
          // hidden searching path unchanged (missing fork, disjoint/
          // malformed/interleaved/duplicate/unstable IDs, foreign suffix,
          // unmeasurable offset, or empty incoming suffix).
          if (dividerVisualAnchorOffset !== null) {
            try {
              const currentWindow = capturedCurrentWindowAtStart
              const currentIds = currentWindow?.displayMessages?.map((m) => m.id) ?? []
              const targetIds = targetWindow.displayMessages?.map((m) => m.id) ?? []
              const responseIds = (
                ((routeWindow !== null ? routeWindow.messages : []) ?? []) as unknown as Message[]
              ).map((m) => m.id)
              const toOldestFirst = (newestFirst: string[]): string[] => [...newestFirst].reverse()
              const visiblePlan = planDividerVisibleRebase({
                currentIdsOldestFirst: toOldestFirst(currentIds),
                targetResponseIdsOldestFirst: responseIds,
                targetWindowIdsOldestFirst: toOldestFirst(targetIds),
                forkAnchorId: anchorMessageId,
                currentHasMoreBefore: currentWindow?.hasMoreOlder ?? false,
                targetHasMoreAfter: targetWindow.hasMoreNewer
              })
              if (visiblePlan) {
                // Union objects: preserved prefix reuses the exact resident
                // instances (same React keys → mounted rows stay); the suffix
                // comes from the authoritative loaded projection.
                const unionNewestFirst = buildDividerVisibleMessages(
                  currentWindow?.displayMessages ?? [],
                  loaded,
                  visiblePlan
                )
                const unionOldestFirst = [...unionNewestFirst].reverse()
                // Group quotas sized to cover the whole union (every preserved
                // group plus every incoming group), so no shared row is
                // trimmed by quota: the union IS the committed window.
                // Capabilities ride merged (older from the preserved current
                // side, newer from the target side).
                const unionModel = createMessageViewportGroupModel(unionOldestFirst)
                const unionForkGroup = unionModel.messageIdToGroup.get(anchorMessageId)
                const unionForkGroupIndex = unionForkGroup ? unionModel.groups.indexOf(unionForkGroup) : -1
                if (unionForkGroupIndex >= 0) {
                  const unionTransition = applyWindowTransition({
                    kind: 'target',
                    messages: unionOldestFirst,
                    targetId: anchorMessageId,
                    older: unionForkGroupIndex + 1,
                    newer: unionModel.groups.length - unionForkGroupIndex - 1,
                    authoritative: localWindowAuthority({
                      hasMoreBefore: visiblePlan.hasMoreBefore,
                      hasMoreAfter: visiblePlan.hasMoreAfter
                    })
                  })
                  const unionWindow = unionTransition.kind === 'window' ? unionTransition.window : null
                  // Fail-closed union gate: the built visible window must
                  // represent every planned ID exactly (no bounded-viewport
                  // trim, no duplicates/missing IDs, group count/capacity
                  // consistent, hasMore flags truthful). Any mismatch skips
                  // the visible path and runs the existing hidden atomic path
                  // unchanged. Uses the exported cap/observability mechanisms
                  // (never a hardcoded second truth).
                  const unionExact =
                    unionWindow === null
                      ? false
                      : isDividerVisibleUnionExact({
                          plan: visiblePlan,
                          unionOldestFirst,
                          unionNewestFirst,
                          unionWindow,
                          unionModelGroupCount: unionModel.groups.length
                        })
                  if (unionWindow && unionExact && (unionWindow.displayMessages?.length ?? 0) > 0) {
                    const visibleEpoch = commitDividerVisibleAtomic(
                      fetchEpoch,
                      topicIdAtStart,
                      branchId,
                      unionWindow,
                      {
                        dividerKey,
                        anchorMessageId,
                        parentOfDivider,
                        sharedMessageId: sharedVisualMessageId,
                        sharedOffset:
                          fallbackTop && Number.isFinite(fallbackTop.intraRowOffset)
                            ? fallbackTop.intraRowOffset
                            : null,
                        wantOffset: dividerVisualAnchorOffset
                      },
                      // Union publish: the committed union window order becomes the
                      // resident order, so displayed rows and blocks survive.
                      () => publishDeferredProjection(unionOldestFirst)
                    )
                    if (visibleEpoch !== null) {
                      // Visible path armed: the layout effect applies the first
                      // compensation, then the bounded quiet sequence commits.
                      // Skip the hidden search record and the rAF coordinator
                      // below entirely (no positioning, no searching on the
                      // success path).
                      return
                    }
                  }
                }
              }
            } catch {
              // fail-closed: fall through to the hidden path below
            }
          }
          // Atomic route transition: arm hidden-until-positioned together
          // with the target window commit in the same React batch. The old
          // viewport stays visible during the fetch above (incremental);
          // only this commit hides, and the pre-paint layout effect applies
          // the first scroll synchronously before reveal. First placement
          // lives ONLY in that layout effect; the async continuation below
          // runs the bounded stabilizer for post-reveal drift. Route-local
          // fallbacks only: divider row → shared message → oldest edge
          // (a partial window still lands near the pagination edge and
          // auto-pages under the divider anchor during the transition).
          // Never the outgoing route's raw scrollTop.
          const firstPlan: ViewportFirstPositionPlan =
            messageAnchorId !== null && dividerVisualAnchorOffset !== null
              ? {
                  kind: 'divider',
                  dividerKey,
                  anchorMessageId,
                  wantOffset: dividerVisualAnchorOffset,
                  fallbackMessageId: sharedVisualMessageId,
                  fallbackOffset: fallbackTop?.intraRowOffset ?? null,
                  rawScrollTop: null,
                  edgeFallbackOnMissing: true
                }
              : fallbackTop
                ? {
                    kind: 'message',
                    messageId: fallbackTop.messageId,
                    wantOffset: fallbackTop.intraRowOffset,
                    fallbackScrollTop: null,
                    edgeFallbackOnMissing: true
                  }
                : { kind: 'none' }
          // Provenance-bound atomic commit (single entry): stale fetch
          // completions refuse with no dispatch and never disturb the new
          // session (rapid supersede safe). Deferred projection publishes
          // atomically with the window commit in the same synchronous tick
          // only after epoch/phase success — never before check/apply failed.
          const restoreEpoch = commitRouteWindowAtomic(
            fetchEpoch,
            topicIdAtStart,
            branchId,
            targetWindow,
            firstPlan,
            publishDeferredProjection
          )
          if (restoreEpoch === null) {
            failVisibleTransition(fetchEpoch)
            return
          }
          // The controller already holds the divider visual anchor from the
          // fetch-hold request (same divider row at the same targetOffset, or
          // the shared message row when the divider offset is unmeasurable —
          // the request falls back to a message anchor only when no divider
          // key was supplied). Queued intents snapshot only its stable
          // identity + offset. The anchor + captured offset survive EVERY
          // older-window expansion until the search coordinator commits or
          // terminates (never cleared on intermediate pages).
          // Divider restore search record: the coordinator below (and the
          // window-watcher effect) drives restore-owned pagination from
          // window/hasMoreOlder/anchor-residency state — never from a scroll
          // event — until the requested identity is resident/aligned/quiet.
          // Only when a restore identity exists (divider offset or shared
          // fallback); identity-less restores take the deterministic default
          // single-pass path in the coordinator below.
          if (messageAnchorId !== null && (dividerVisualAnchorOffset !== null || fallbackTop !== null)) {
            dividerProgressRef.current = {
              ownerEpoch: restoreEpoch,
              topicId: topicIdAtStart,
              routeId: branchId,
              dividerKey,
              anchorMessageId,
              parentOfDivider,
              sharedMessageId: sharedVisualMessageId,
              sharedOffset:
                fallbackTop && Number.isFinite(fallbackTop.intraRowOffset) ? fallbackTop.intraRowOffset : null,
              wantOffset: dividerVisualAnchorOffset,
              pagesDriven: 0,
              lastLoadFailed: false,
              drivenWindowKey: null
            }
          }
        }
      } catch (error) {
        logger.error(`[handleSelectRoute] Failed to rebuild viewport window:`, error as Error)
        return
      }
      // Divider restore search coordinator (binding invariant): route-stable
      // completion waits for the requested identity (divider row or valid
      // shared fallback) to be resident/aligned/quiet. The pre-paint layout
      // reveal already placed the first position — `placed` for a resident
      // identity, `searching` (safe-edge parking) when it is outside the
      // resident window. This coordinator runs ONE search step explicitly
      // (never via scroll event); the committed-window watcher effect drives
      // subsequent pages as windows land. Intermediate pages never commit,
      // never clear the intent, never release ownership. Never
      // `canHandleUserViewportScroll` — the anchoring token closes that gate
      // by design and would self-cancel.
      try {
        await viewportCommitWaiterRef.current.wait(
          viewportStateRef.current,
          (committedState) => {
            if (committedState.window?.displayMessages?.length) return true
            return null
          },
          VIEWPORT_COMMIT_TIMEOUT_MS
        )
      } catch {
        // fail-closed: continue to rAF search attempt
      }
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (topicIdRef.current !== topicIdAtStart || routeRef.current !== branchId) {
            failVisibleTransition(fetchEpoch)
            return
          }
          const pending = transitionPlanRef.current
          const armedEpoch =
            pending && pending.topicId === topicIdAtStart && pending.routeId === branchId
              ? pending.epoch
              : controller.currentEpoch
          if (controller.currentEpoch !== armedEpoch || unmountedRef.current) {
            failVisibleTransition(armedEpoch)
            return
          }
          const search = dividerProgressRef.current
          if (!search || search.ownerEpoch !== armedEpoch) {
            // Identity-less restore (deterministic default): no search to
            // run. Settle one frame for late layout, then commit the visible
            // default viewport as stable and release. Superseded searches are
            // inert (epoch mismatch → fail visible only).
            void (async () => {
              try {
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
              } catch {
                // fail-closed below still releases
              }
              if (controller.currentEpoch !== armedEpoch || unmountedRef.current) {
                failVisibleTransition(armedEpoch)
                return
              }
              const owner = transitionPlanRef.current
              const owned = owner !== null && owner.topicId === topicIdAtStart && owner.routeId === branchId
              if (owned) {
                // commitDisplayedStable commits, advances displayed, ends the
                // token, clears the plan, and releases exactly once.
                commitDisplayedStable(topicIdAtStart, branchId, armedEpoch)
                notifyViewport()
              } else {
                failVisibleTransition(armedEpoch)
              }
            })()
            return
          }
          // Restore-owned search step: align+commit when resident, explicit
          // page drive when absent, terminal release (no commit) at the
          // oldest edge / failure / cap. Ownership stays held across pages.
          stepDividerSearch()
        })
      })
    },
    [
      beginFetchHold,
      cancelActiveLoads,
      commitDisplayedStable,
      commitDividerVisibleAtomic,
      commitRouteWindowAtomic,
      dispatch,
      failVisibleTransition,
      acceptCommittedStructure,
      saveDisplayedSnapshot,
      scrollContainerRef,
      stepDividerSearch,
      t,
      topic.id
    ]
  )

  // Route deletion fallback (branch subtree removal with active fallback):
  // the ONLY owner that reloads the fallback route. Triggered by the one-shot
  // `deletionFallbackRequested` intent emitted together with the active switch
  // in `deleteBranchSubtree` (both delete entries share that helper). Always
  // an explicit `latest` windowed read — never `chooseRouteWindowRequest` /
  // snapshot `around`. Claims `loadedRouteRef` first so the generic route
  // effect below stays out of this path; the generic effect additionally
  // skips while an intent for the current route is pending, so no concurrent
  // `around` can cover this `latest`. Deleted-route scroll snapshots are
  // dropped again here (covers throttle-flush recreation after the key
  // change); the fallback route's own snapshot is preserved for future normal
  // top-selector restores. Stale-safe: a rapid follow-up switch (topic/route
  // moved on) discards without publishing; `loadRouteMessagesThunk`'s own
  // request-sequence / active-route / generation guards provide the second
  // layer. Success builds a `latest` viewport with the full `displayCount`
  // window (deleting the last branch restores the never-branched full tail)
  // and pins latest/bottom under scroll ownership.
  useEffect(() => {
    const intent = deletionFallbackIntent
    if (!intent) return
    if (topic.id !== topicIdRef.current) return
    // Stale intent (user already switched again): consume without loading so
    // the deleted-route reload can never overwrite the current route.
    if (intent.route !== activeBranchId) {
      dispatch(deletionFallbackConsumed({ topicId: topic.id, intentId: intent.intentId }))
      return
    }
    if (isLoadedRouteCurrent(loadedRouteRef.current, activeBranchId)) {
      dispatch(deletionFallbackConsumed({ topicId: topic.id, intentId: intent.intentId }))
      return
    }
    loadedRouteRef.current = claimLoadedRoute(activeBranchId)
    const topicIdAtEffect = topic.id
    const routeAtEffect = activeBranchId
    const intentIdAtEffect = intent.intentId
    const deletedIdsAtEffect = [...intent.deletedBranchIds]
    cancelActiveLoads()
    // Invalidate any in-flight divider/top restores before the latest load
    // and hold fetch-gap ownership: the outgoing viewport stays visible
    // during the fetch (incremental) and no write may land under the
    // fallback identity. The armed transition below tears this hold down
    // synchronously; stale/failure paths fail visible (release, never hide).
    const deletionFetchEpoch = beginFetchHold(topicIdAtEffect, routeAtEffect)
    notifyViewport()
    // Incremental: keep the current viewport during the windowed fetch (no
    // topic/reset blank). Only the per-route window cache is dropped so stale
    // deleted-route windows cannot satisfy the fallback.
    windowCacheRef.current.clear()
    // Drop deleted-route scroll snapshots again (the helper already dropped
    // them before the key change; this covers the key-change throttle flush
    // recreation). Never touches the fallback route's own snapshot.
    try {
      const keyv =
        typeof window !== 'undefined'
          ? (window as unknown as { keyv?: { remove?: (k: string) => unknown } })?.keyv
          : undefined
      for (const branchId of deletedIdsAtEffect) {
        if (typeof branchId !== 'string' || branchId.length === 0) continue
        const key = `scroll:topic-${topicIdAtEffect}::${branchId}`
        try {
          keyv?.remove?.(key)
        } catch {
          // best-effort
        }
        try {
          handleScrollSnapshotCleared(key)
        } catch {
          // best-effort
        }
      }
    } catch {
      // fail-closed: latest read below still ignores snapshots
    }
    // Chrome co-commit: bundled structure rides the fallback receipt (no
    // second IPC). Missing structure fails closed with no publish.
    void (async () => {
      // Deferred receipt: the fallback read publishes nothing; the joint
      // commit below publishes blocks + rebase + chrome atomically with the
      // window (same single-batch rule as divider/top).
      let deletionReceipt: DeferredRouteWindowReceipt | void
      try {
        deletionReceipt = await dispatchDeferredRouteWindowRead(
          dispatch,
          () => store.getState(),
          topicIdAtEffect,
          routeAtEffect,
          {
            kind: 'latest'
          }
        )
      } catch (error) {
        logger.error('[deletionFallback] Failed to reload fallback route with latest:', error as Error)
        window.toast.error(t('message.true_branch.error'))
        failVisibleTransition(deletionFetchEpoch)
        if (topicIdRef.current !== topicIdAtEffect || routeRef.current !== routeAtEffect) {
          dispatch(deletionFallbackConsumed({ topicId: topicIdAtEffect, intentId: intentIdAtEffect }))
          return
        }
        loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
        dispatch(deletionFallbackConsumed({ topicId: topicIdAtEffect, intentId: intentIdAtEffect }))
        return
      }
      // Stale follow-up switch: never publish, just consume.
      if (topicIdRef.current !== topicIdAtEffect || routeRef.current !== routeAtEffect) {
        failVisibleTransition(deletionFetchEpoch)
        dispatch(deletionFallbackConsumed({ topicId: topicIdAtEffect, intentId: intentIdAtEffect }))
        return
      }
      // A stale (superseded/route-moved/deleted/generation-mismatched) latest
      // read resolves to void and publishes nothing (receipt gate below
      // covers post-fetch ABA): keep the failed marker retryable instead of
      // applying a half viewport.
      if (!deletionReceipt || !isDeferredRouteWindowReceiptCurrent(() => store.getState(), deletionReceipt)) {
        failVisibleTransition(deletionFetchEpoch)
        loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
        dispatch(deletionFallbackConsumed({ topicId: topicIdAtEffect, intentId: intentIdAtEffect }))
        return
      }
      // `deletionEpoch` is assigned exactly when the transition arms; the
      // catch below only fails that same epoch visible (never a newer owner).
      let deletionEpoch: number | null = null
      try {
        // Build the fallback window from the authoritative deferred response
        // (never from the store: the deferred read published nothing, so the
        // store still holds the outgoing route).
        const deletionJoint = toDeferredJointPayload(deletionReceipt)
        if (!deletionJoint.structure) {
          failVisibleTransition(deletionFetchEpoch)
          loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
          dispatch(deletionFallbackConsumed({ topicId: topicIdAtEffect, intentId: intentIdAtEffect }))
          return
        }
        const deletionChromeStructure = deletionJoint.structure
        // Explicit latest viewport over the full displayCount window (never a
        // snapshot anchor, never a vicinity fallback). Empty fallback routes
        // atomically clear via the same constructor.
        const latestTransition = applyWindowTransition({
          kind: 'latest',
          messages: deletionJoint.messages,
          budget: displayCount,
          authoritative: readWindowAuthority(deletionReceipt.response.window)
        })
        if (latestTransition.kind !== 'window') return
        const latestWindow = latestTransition.window
        // Single-use joint publish: blocks + rebase + chrome in the SAME sync
        // batch as the window commit (the commit entry calls this before
        // window/apply). Fresh entities per call; failure publishes nothing.
        let deletionPublished = false
        const publishDeletionJointProjection = (): void => {
          if (deletionPublished) return
          deletionPublished = true
          if (deletionJoint.blocks.length > 0) {
            dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(deletionJoint.blocks), topicIdAtEffect)))
          }
          dispatch(
            newMessagesActions.rebaseRouteMessages({
              topicId: topicIdAtEffect,
              messages: [...deletionJoint.messages] as Message[],
              route: routeAtEffect,
              mutableMessageIds: [...deletionJoint.mutableMessageIds],
              reference: deletionJoint.reference ?? null
            })
          )
          // Same batch as the projection: the read's own boundary record.
          publishCommittedRouteWindowBoundary(
            dispatch,
            topicIdAtEffect,
            routeAtEffect,
            deletionReceipt?.response.window,
            deletionReceipt?.routeGeneration
          )
          acceptCommittedStructure(
            topicIdAtEffect,
            routeAtEffect,
            deletionChromeStructure,
            deletionJoint.reference,
            deletionReceipt?.routeGeneration
          )
        }
        // Atomic deletion fallback (single entry): provenance-bound commit —
        // stale completions refuse with no dispatch, never disturbing a
        // superseding session. No navigation transaction: the window above
        // already is the tail and the plan already pins bottom.
        deletionEpoch = commitRouteWindowAtomic(
          deletionFetchEpoch,
          topicIdAtEffect,
          routeAtEffect,
          latestWindow,
          {
            kind: 'bottom'
          },
          publishDeletionJointProjection
        )
        if (deletionEpoch === null) {
          failVisibleTransition(deletionFetchEpoch)
          return
        }
        // Post-reveal settle only: one frame for late layout, then stable
        // commit (releases ownership exactly once) while still current.
        // Stale paths below fail visible; a superseding transition owns the
        // phase and must not be disturbed.
        try {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          if (topicIdRef.current !== topicIdAtEffect || routeRef.current !== routeAtEffect) {
            failVisibleTransition(deletionEpoch)
            return
          }
        } catch {
          // fail-closed: release in finally
        } finally {
          // Epoch-guarded stable completion: stale `finally` blocks never
          // touch the new session (session currency, not bare epoch equality).
          // Placement ack first: the fallback plan places in the pre-paint
          // layout effect of the same commit — completing before that attempt
          // would refuse while `positioning` and strand the session.
          const doneEpoch = deletionEpoch
          if (doneEpoch !== null && controller.isSessionCurrent(doneEpoch)) {
            await awaitPlanPlacement(doneEpoch, () =>
              isRestoreTargetValid({
                topicMatch: topicIdRef.current === topicIdAtEffect,
                routeMatch: routeRef.current === routeAtEffect,
                mounted: !unmountedRef.current,
                epochCurrent: controller.currentEpoch === doneEpoch
              })
            )
            if (!controller.isSessionCurrent(doneEpoch)) {
              return
            }
            // Stable completion: the fallback bottom viewport is the route's
            // stable snapshot (no user input required). commitDisplayedStable
            // advances displayed provenance, ends the token, clears the plan,
            // and releases ownership exactly once.
            commitDisplayedStable(topicIdAtEffect, routeAtEffect, doneEpoch)
            notifyViewport()
          }
        }
      } catch (error) {
        logger.error('[deletionFallback] Failed to rebuild fallback viewport:', error as Error)
        // Fail the armed epoch visible (no-op when superseded or never armed).
        if (deletionEpoch !== null) failVisibleTransition(deletionEpoch)
      } finally {
        dispatch(deletionFallbackConsumed({ topicId: topicIdAtEffect, intentId: intentIdAtEffect }))
      }
    })()
  }, [
    activeBranchId,
    beginFetchHold,
    cancelActiveLoads,
    commitDisplayedStable,
    commitRouteWindowAtomic,
    deletionFallbackIntent,
    dispatch,
    displayCount,
    awaitPlanPlacement,
    failVisibleTransition,
    acceptCommittedStructure,
    t,
    topic.id
  ])

  // Top-selector route switch + external route invalidation (branch deleted
  // elsewhere, delete-fallback after subtree removal, catalog prune, topic
  // switch restore): the active route changed without a divider switch, so
  // the loaded projection is stale. Outgoing provenance: the OLD (displayed)
  // route was frozen synchronously before the switch by the top selector's
  // displayed-aware saver; this path re-freezes idempotently for external
  // paths that bypass the selector, then holds fetch-gap ownership so the
  // still-visible outgoing viewport can never write under the incoming key.
  // Never overwrite the NEW route's snapshot here. The target window is read
  // per the NEW route's own saved browsing position: a saved bottom intent
  // (`isAtBottom`, the user's explicit bottom intent) outranks any saved row
  // anchor → deterministic route-local default (latest + tail below,
  // resolving to the physical bottom); otherwise a valid canonical anchor
  // (messageId, legacy anchorId fallback) → around it. Never a bottom jump
  // when a non-bottom anchor is saved, never outgoing raw scrollTop,
  // never a topic transition. Divider-initiated switches claim
  // loadedRouteRef first and never enter this path.
  //
  // Double-failure degradation (around + latest both fail): the active route
  // is external truth and cannot roll back, so the viewport is atomically
  // cleared to an empty window and the loaded projection to [] — never "new
  // active route + old route projection", never mixed pagination. The failure
  // marker keeps loadedRouteRef diverged so the route effect (or a subsequent
  // route/topic switch) retries with a fresh load instead of believing the
  // new route is loaded.
  // Validated-continuation pre-paint (same-route return after a task dialog,
  // PRE-PAINT ONLY):
  // when the retained viewport provably shows its legal target — same
  // selected/displayed route, target-owned snapshot, retained + loaded +
  // connected coverage, live measurable geometry at the 1px production
  // epsilon — commit the fresh guarded epoch synchronously in the layout
  // phase so the FIRST paint already shows the correct viewport: no hidden
  // frames, no window redispatch, no placement plan. Exact geometry means
  // ZERO writes; a covered measurable mismatch gets ONE synchronous
  // anchor/bottom correction here (still pre-paint) with an immediate
  // remeasure that must verify within 1px before validate/reveal/commit.
  // A fresh guarded epoch still opens (new transaction identity, resources
  // reconnect) and identity/coverage/epoch/owner guards still apply; the
  // snapshot stays target-owned (never hidden geometry, never outgoing
  // position). Any doubt (unmeasurable, unverified after one correction,
  // empty, route change, deletion, divider, anchorless non-bottom) declines
  // with NO side effects — no epoch opened, no snapshot touched — and the
  // passive TOP pipeline below takes the existing hidden measurable restore.
  // Success consumes `activationRequired` and stabilizes, so the passive
  // pipeline early-returns as nothing-to-do. The passive lane never performs
  // a visible correction.
  useLayoutEffect(() => {
    if (!controller.isActivationRequired) return
    if (controller.currentPhase !== 'idle') return
    if (controller.programmaticOwned) return
    if (unmountedRef.current) return
    const tidForPre = topic.id
    const routeForPre = activeBranchId
    if (topicIdRef.current !== tidForPre || routeRef.current !== routeForPre) return
    const displayedForPre = controller.displayedRoute
    if (displayedForPre.topicId !== tidForPre || displayedForPre.route !== routeForPre) return
    if (deletionFallbackIntent && deletionFallbackIntent.route === routeForPre) return
    if (shouldTopPipelineRefuseDividerIntent(controller, tidForPre, routeForPre)) return
    // Target-owned snapshot read (mirrors the TOP pipeline below: storage by
    // target key, retained live-anchor preference when proven same-route).
    // After a detach the live anchor is cleared, so this is the persisted
    // snapshot — never hidden geometry, never outgoing position.
    let savedForPre: {
      scrollTop: number
      anchorId: string | null
      messageId?: string | null
      intraRowOffset?: number | null
      rawScrollTop?: number
      isAtBottom: boolean
    } | null = null
    try {
      const rawForPre =
        readTargetSnapshot(tidForPre, routeForPre) ?? (routeForPre === null ? getLegacyMainSavedPosition() : null)
      const recForPre = (rawForPre ?? null) as {
        scrollTop: number
        anchorId?: string | null
        messageId?: string | null
        intraRowOffset?: number | null
        rawScrollTop?: number
        isAtBottom: boolean
      } | null
      savedForPre = recForPre
        ? {
            scrollTop: recForPre.scrollTop,
            anchorId: recForPre.messageId ?? recForPre.anchorId ?? null,
            messageId: recForPre.messageId ?? null,
            intraRowOffset: recForPre.intraRowOffset ?? null,
            rawScrollTop: recForPre.rawScrollTop ?? recForPre.scrollTop,
            isAtBottom: recForPre.isAtBottom
          }
        : null
    } catch {
      return
    }
    const retainedLiveForPre = controller.getAnchorFor({ topicId: tidForPre, route: routeForPre })
    // Saved bottom intent refuses the row override (physical bottom, never a
    // row); otherwise same-route provenance only, as the fetch path below.
    const useRetainedForPre = shouldUseRetainedAnchorOverride({
      retainedLive: retainedLiveForPre,
      displayed: controller.displayedRoute,
      targetTopicId: tidForPre,
      targetRoute: routeForPre,
      saved: savedForPre
    })
    if (useRetainedForPre && retainedLiveForPre?.kind === 'message') {
      savedForPre = {
        scrollTop: typeof savedForPre?.scrollTop === 'number' ? savedForPre.scrollTop : 0,
        anchorId: retainedLiveForPre.messageId,
        messageId: retainedLiveForPre.messageId,
        intraRowOffset: retainedLiveForPre.offset,
        rawScrollTop: typeof savedForPre?.rawScrollTop === 'number' ? savedForPre.rawScrollTop : 0,
        isAtBottom: false
      }
    }
    // Saved bottom intent resolves to null (physical bottom) and outranks
    // the saved row anchor: the pre-paint continuation below takes the
    // anchorless bottom lane instead of the row lane (same as in-place).
    const anchorForPre = isSavedBottomIntent(savedForPre) ? null : canonicalSavedAnchorId(savedForPre)
    const wantOffsetForPre =
      typeof savedForPre?.intraRowOffset === 'number' && Number.isFinite(savedForPre.intraRowOffset)
        ? savedForPre.intraRowOffset
        : null
    const retainedWindowForPre = viewportStateRef.current.window
    const retainedIdsForPre = new Set((retainedWindowForPre?.displayMessages ?? []).map((m) => m.id))
    const loadedIdsForPre = new Set(messagesRef.current.map((m) => m.id))
    const admittedForPre = shouldContinueRetainedViewport({
      wasActivation: true,
      selectedTopicId: tidForPre,
      selectedRoute: routeForPre,
      displayedTopicId: displayedForPre.topicId,
      displayedRoute: displayedForPre.route,
      deletionPending: false,
      hasRetainedWindow: (retainedWindowForPre?.displayMessages.length ?? 0) > 0,
      canonicalAnchor: anchorForPre,
      isAtBottom: !!savedForPre?.isAtBottom,
      retainedContainsAnchor: anchorForPre ? retainedIdsForPre.has(anchorForPre) : false,
      loadedContainsAnchor: anchorForPre ? loadedIdsForPre.has(anchorForPre) : false,
      domAnchorResident: anchorForPre ? getMessageRowById(anchorForPre) !== null : true,
      wantOffsetFinite: wantOffsetForPre !== null
    })
    if (!admittedForPre || !retainedWindowForPre || (retainedWindowForPre.displayMessages.length ?? 0) === 0) {
      return
    }
    const liveForPre = scrollContainerRef.current
    const widForPre = windowIdentityKey(retainedWindowForPre)
    if (!liveForPre || !widForPre) return
    // Disconnected/hidden guard (same existing predicate as capture + passive):
    // never consume the activation while the container is detached or under an
    // actual display:none ancestor. visibility:hidden stays measurable (the
    // helper ignores it) so the hidden-but-measurable restore remains allowed.
    // Declines with no side effects — no epoch opened, no snapshot touched.
    try {
      if (isCaptureContainerHidden(liveForPre)) return
    } catch {
      return
    }
    // Single shared pre-paint geometry gate (1px production epsilon): exact
    // means zero writes; covered mismatch gets one synchronous correction +
    // immediate remeasure here, still before paint and still revealed. Any
    // unmeasurable/unverified geometry declines with no side effects (the
    // helper's failed write is the only scroll touch, and it falls through
    // to the hidden restore below — never a fictional aligned commit).
    let alignedForPre = false
    try {
      const rowElForPre = anchorForPre ? getMessageRowById(anchorForPre) : null
      const isRowVisibleForPre = anchorForPre ? checkElement(anchorForPre) === 'visible' : true
      const alignForPre = alignRetainedViewportOnce({
        container: liveForPre,
        rowEl: rowElForPre,
        anchorId: anchorForPre,
        wantOffset: wantOffsetForPre,
        isAtBottom: !!savedForPre?.isAtBottom,
        isRowVisible: isRowVisibleForPre
      })
      alignedForPre = alignForPre.aligned
    } catch {
      alignedForPre = false
    }
    if (!alignedForPre) return
    // Commit synchronously pre-paint: fresh epoch, validate, reveal, stabilize.
    // No window dispatch, no plan, no scroll token, no rAF — the keeper
    // re-resolves via the version notify inside the commit helpers.
    saveDisplayedSnapshot()
    const preEpoch =
      adoptFetchHold(tidForPre, routeForPre) ??
      beginFetchHold(tidForPre, routeForPre, {
        kind: 'top',
        saved: useRetainedForPre
          ? {
              scrollTop: savedForPre?.scrollTop ?? 0,
              messageId: savedForPre?.messageId ?? null,
              intraRowOffset: savedForPre?.intraRowOffset ?? null,
              isAtBottom: false
            }
          : undefined
      })
    if (routeFetchEpochRef.current !== null && controller.isSessionCurrent(routeFetchEpochRef.current)) return
    routeFetchEpochRef.current = preEpoch
    if (!controller.validateRetainedContinuation(preEpoch, { topicId: tidForPre, route: routeForPre }, widForPre)) {
      failVisibleTransition(preEpoch)
      return
    }
    let preRevealed = false
    try {
      preRevealed = controller.revealed(preEpoch)
    } catch {
      preRevealed = false
    }
    if (!preRevealed || !controller.isSessionCurrent(preEpoch)) {
      if (controller.isSessionCurrent(preEpoch)) {
        failVisibleTransition(preEpoch)
      }
      return
    }
    const preCommitted = anchorForPre
      ? commitDisplayedStableWithAnchor(tidForPre, routeForPre, preEpoch, anchorForPre, wantOffsetForPre)
      : commitDisplayedStable(tidForPre, routeForPre, preEpoch)
    if (!preCommitted && controller.isSessionCurrent(preEpoch)) {
      failVisibleTransition(preEpoch)
    }
  }, [
    viewportConnectionGeneration,
    topic.id,
    activeBranchId,
    controller,
    deletionFallbackIntent,
    readTargetSnapshot,
    getLegacyMainSavedPosition,
    saveDisplayedSnapshot,
    adoptFetchHold,
    beginFetchHold,
    failVisibleTransition,
    commitDisplayedStable,
    commitDisplayedStableWithAnchor,
    checkElement
  ])
  useEffect(() => {
    // Disconnected lifetime (lifetime cleanup ran, setup not yet re-run): stay
    // inert without consuming the armed activation. The pre-paint layout effect
    // above owns the single validated continuation before first paint;
    // consuming here while disconnected would force a hidden first paint.
    // Mirrors the pre-paint `unmountedRef` guard.
    if (unmountedRef.current) return
    if (topic.id !== topicIdRef.current) return
    // Deletion-fallback intents own their route: the dedicated latest effect
    // above claims and reloads. Never issue a concurrent snapshot-around here.
    if (deletionFallbackIntent && deletionFallbackIntent.route === activeBranchId) return
    // Single-entry reconnect activation (task-dialog close over the still
    // visible chat base; formerly the hidden Activity roundtrip):
    // the provider `detach()` armed `isActivationRequired` while preserving
    // displayed + cache + persisted snapshots. The strict pre-paint layout
    // effect above may already have consumed the activation (validated exact
    // continuation → stable); when it did, the nothing-to-do guard below
    // returns immediately. Otherwise THIS effect opens the guarded own-target
    // `top` fetch-hold below AND drives fetch → window →
    // measured layout/quiet/alignment → atomic reveal → stable commit — never
    // a separate hook half-start (prior split consumed the flag in another
    // effect at routeViewportActivation.ts:112, then this loader could skip
    // and leave the latest window msg00 instead of the saved anchor msg14).
    // Same-selected-route reconnect is a real activation even though the
    // route key is unchanged: it must enter the guarded own-target
    // restoration below — never trust the loaded claim and never falsely mark
    // provenance stable (`rebaseClean` refuses while armed). Only a clean
    // displayed-stable viewport with NO pending activation truly has nothing
    // to do; every other loaded-current state falls through. An owned fresh
    // reconnect (flag just consumed by THIS effect's own request) still loads
    // — consumed-false is never confused with restored-true. Terminal never
    // auto-retries: a terminal session needs an explicit route/connection
    // trigger, never a progress reentry.
    const wasActivation = controller.isActivationRequired
    if (!wasActivation) {
      // Terminal no-retry (fail-closed): a released terminal viewport stays
      // until the next genuine selected/connection trigger. An externally
      // invalidated loaded route (history-reference invalidation marked it
      // failed) IS such a trigger: the authority changed under the active
      // target, so reload instead of trusting the stale projection.
      if (controller.currentPhase === 'terminal') {
        if (isLoadedRouteCurrent(loadedRouteRef.current, activeBranchId)) return
      } else if (isLoadedRouteCurrent(loadedRouteRef.current, activeBranchId)) {
        // Idle cold-start placed nothing yet, so the fetch pipeline must run.
        if (controller.currentPhase !== 'idle' && controller.isDomProvenanceClean) return
      }
    }
    const topicIdAtEffect = topic.id
    const routeAtEffect = activeBranchId
    // Single-pipeline guard: a transition for this exact target already owns
    // the controller. Adopt a fetch-hold session to drive the pipeline;
    // when the pipeline is already driving (beyond fetch-hold) or already
    // completed (displayed stable on target), never open a duplicate fetch
    // pipeline, which would ping-pong epochs with the running one. A dirty
    // (detached) viewport never counts as completed — it must reconnect.
    const liveIntent = controller.currentIntent
    // Explicit TOP intent isolation (narrow): a divider-owned session for this
    // exact target owns its clicked-offset continuation. The TOP pipeline
    // never consumes that epoch nor overwrites it with a saved-snapshot plan
    // during a divider fetch-hold + route/version rerun. Foreign-target
    // divider sessions proceed normally; top/generic/bootstrap unaffected.
    // Shared `commitRouteWindowAtomic` stays generic (divider hidden fallback
    // uses it).
    if (shouldTopPipelineRefuseDividerIntent(controller, topicIdAtEffect, routeAtEffect)) return
    if (
      liveIntent !== null &&
      liveIntent.topicId === topicIdAtEffect &&
      liveIntent.targetRoute === routeAtEffect &&
      controller.programmaticOwned &&
      controller.currentPhase !== 'fetch-hold'
    ) {
      return
    }
    if (
      !controller.programmaticOwned &&
      controller.displayedRoute.topicId === topicIdAtEffect &&
      controller.displayedRoute.route === routeAtEffect &&
      // Cold-start idle placed nothing: only stable may skip the fetch pipeline.
      controller.currentPhase === 'stable' &&
      controller.isDomProvenanceClean
    ) {
      return
    }
    // NOTE: no outgoing `vicinityIds` fallback — the target window is read
    // from the NEW route's own snapshot (around) or its deterministic
    // route-local default (latest + tail). Outgoing IDs never position the
    // target.
    // Read the NEW route's own route-saved-row-anchor snapshot via the
    // explicit target key (never the hook's current key while old DOM
    // remains; legacy topic-only key as main-route fallback). Never save
    // the target here — the OLD (displayed) route is frozen below and the
    // target snapshot must never be overwritten by this path.
    let saved: {
      scrollTop: number
      anchorId: string | null
      messageId?: string | null
      intraRowOffset?: number | null
      rawScrollTop?: number
      isAtBottom: boolean
    } | null = null
    try {
      const raw =
        readTargetSnapshot(topicIdAtEffect, routeAtEffect) ??
        (routeAtEffect === null ? getLegacyMainSavedPosition() : null)
      // Normalize the controller snapshot shape (no anchorId/rawScrollTop)
      // to the storage snapshot shape consumed below.
      const asRecord = (raw ?? null) as {
        scrollTop: number
        anchorId?: string | null
        messageId?: string | null
        intraRowOffset?: number | null
        rawScrollTop?: number
        isAtBottom: boolean
      } | null
      saved = asRecord
        ? {
            scrollTop: asRecord.scrollTop,
            anchorId: asRecord.messageId ?? asRecord.anchorId ?? null,
            messageId: asRecord.messageId ?? null,
            intraRowOffset: asRecord.intraRowOffset ?? null,
            rawScrollTop: asRecord.rawScrollTop ?? asRecord.scrollTop,
            isAtBottom: asRecord.isAtBottom
          }
        : null
    } catch {
      saved = null
    }
    // Rapid-return retained anchor (A→B→A where the intermediate B never
    // displayed): route-qualified read only — the live anchor is observable
    // here solely when its provenance already equals the incoming target
    // (proven same-route). A foreign live anchor (B provenance while
    // requesting A) returns null and the target's own persisted snapshot
    // wins. Never infer route from displayed alone.
    const retainedLiveAnchor = controller.getAnchorFor({ topicId: topicIdAtEffect, route: routeAtEffect })
    // Saved bottom intent refuses the row override (physical bottom, never a
    // row); otherwise same-route provenance only, as the pre-paint site above.
    const useRetainedAnchor = shouldUseRetainedAnchorOverride({
      retainedLive: retainedLiveAnchor,
      displayed: controller.displayedRoute,
      targetTopicId: topicIdAtEffect,
      targetRoute: routeAtEffect,
      saved
    })
    if (useRetainedAnchor && retainedLiveAnchor?.kind === 'message') {
      saved = {
        scrollTop: typeof saved?.scrollTop === 'number' ? saved.scrollTop : 0,
        anchorId: retainedLiveAnchor.messageId,
        messageId: retainedLiveAnchor.messageId,
        intraRowOffset: retainedLiveAnchor.offset,
        rawScrollTop: typeof saved?.rawScrollTop === 'number' ? saved.rawScrollTop : 0,
        isAtBottom: false
      }
    }
    // Retained-projection-first reactivation (page resume, same route):
    // when the retained window demonstrably covers the requested stable
    // anchor against the current renderer-owned window + loaded projection +
    // connected DOM, restore it in place with a fresh guarded epoch and no
    // windowed fetch — row DOM identities survive, no reload. Every other
    // shape (missing anchor, changed route, deletion, anchorless non-bottom)
    // falls through to the existing full fetch/rebuild below. Divider-owned
    // sessions already refused above and never reach here.
    if (wasActivation) {
      // Validated continuation lives ONLY in the pre-paint layout effect above
      // (single shared 1px geometry helper + immediate remeasure, still
      // revealed, still synchronous). This ordinary passive effect never
      // performs a visible correction: an unguarded passive scroll write could
      // paint a corrected frame after Home is already visible. When pre-paint
      // declines, this lane falls through to the existing hidden measurable
      // restore below (never a wrong visible frame, never a fictional commit).
      // Hidden-lifetime guard: while Home is hidden the container has no
      // measurable layout (display:none rects). Stay inert here without
      // consuming the activation (no epoch, no snapshot, no scroll) so the
      // show's pre-paint layout effect owns the single validated continuation
      // before first paint; consuming now would force a hidden first paint.
      // Uses the existing capture predicate (detached / actual display:none /
      // hidden ancestor) plus the measurable-rect gate; visibility:hidden
      // stays measurable on purpose (hidden-but-measurable restore allowed).
      try {
        const liveForGate = scrollContainerRef.current
        if (!liveForGate) return
        try {
          if (isCaptureContainerHidden(liveForGate)) return
        } catch {
          return
        }
        const gateRect = liveForGate.getBoundingClientRect()
        if (
          !Number.isFinite(gateRect.width) ||
          !Number.isFinite(gateRect.height) ||
          gateRect.width <= 0 ||
          gateRect.height <= 0 ||
          !Number.isFinite(liveForGate.clientHeight) ||
          liveForGate.clientHeight <= 0
        ) {
          return
        }
      } catch {
        return
      }
      try {
        const retainedWindow = viewportStateRef.current.window
        const retainedIds = new Set((retainedWindow?.displayMessages ?? []).map((m) => m.id))
        const loadedList = messagesRef.current
        const loadedIds = new Set(loadedList.map((m) => m.id))
        // Saved bottom intent resolves to null (physical bottom) and outranks
        // the saved row anchor: the in-place path below takes the anchorless
        // bottom lane instead of the row lane.
        const anchorForInPlace = isSavedBottomIntent(saved) ? null : canonicalSavedAnchorId(saved)
        const displayedAtEffect = controller.displayedRoute
        const domResidentForInPlace = anchorForInPlace ? getMessageRowById(anchorForInPlace) !== null : true
        const inPlaceEligible = shouldRestoreRetainedWindowInPlace({
          wasActivation,
          selectedTopicId: topicIdAtEffect,
          selectedRoute: routeAtEffect,
          displayedTopicId: displayedAtEffect.topicId,
          displayedRoute: displayedAtEffect.route,
          deletionPending: !!(deletionFallbackIntent && deletionFallbackIntent.route === routeAtEffect),
          hasRetainedWindow: (retainedWindow?.displayMessages.length ?? 0) > 0,
          canonicalAnchor: anchorForInPlace,
          isAtBottom: !!saved?.isAtBottom,
          retainedContainsAnchor: anchorForInPlace ? retainedIds.has(anchorForInPlace) : false,
          loadedContainsAnchor: anchorForInPlace ? loadedIds.has(anchorForInPlace) : false,
          domAnchorResident: domResidentForInPlace
        })
        if (inPlaceEligible && retainedWindow && (retainedWindow.displayMessages.length ?? 0) > 0) {
          saveDisplayedSnapshot()
          const inPlaceEpoch =
            adoptFetchHold(topicIdAtEffect, routeAtEffect) ??
            beginFetchHold(topicIdAtEffect, routeAtEffect, {
              kind: 'top',
              saved: useRetainedAnchor
                ? {
                    scrollTop: saved?.scrollTop ?? 0,
                    messageId: saved?.messageId ?? null,
                    intraRowOffset: saved?.intraRowOffset ?? null,
                    isAtBottom: false
                  }
                : undefined
            })
          if (routeFetchEpochRef.current !== null && controller.isSessionCurrent(routeFetchEpochRef.current)) {
            return
          }
          routeFetchEpochRef.current = inPlaceEpoch
          // The retained projection is already the loaded route: never reclaim
          // `loadedRouteRef` here (already current) and never drop the
          // per-route window cache for a path that issues no fetch.
          const inPlacePlan = chooseTopFirstPositionPlan({
            saved,
            snapshotInvalidForRoute: false,
            routeSavedRowAnchor: anchorForInPlace
          })
          const inPlaceRestoreEpoch = commitRouteWindowAtomic(
            inPlaceEpoch,
            topicIdAtEffect,
            routeAtEffect,
            retainedWindow,
            inPlacePlan
          )
          if (inPlaceRestoreEpoch === null) {
            failVisibleTransition(inPlaceEpoch)
            return
          }
          // Hidden settle only (never first placement — the layout effect
          // places pre-paint while hidden): fold-reveal when hidden, bounded
          // projection wait, direct compensation to the saved offset/bottom,
          // then the ONE identity-stable commit. Stale paths fail visible and
          // preserve the prior snapshot; no snapshot is invented here.
          void (async () => {
            const stillInPlaceTarget = (): boolean =>
              isRestoreTargetValid({
                topicMatch: topicIdRef.current === topicIdAtEffect,
                routeMatch: routeRef.current === routeAtEffect,
                mounted: !unmountedRef.current,
                epochCurrent: controller.currentEpoch === inPlaceRestoreEpoch
              })
            // Placement ack: the retained plan places pre-paint while hidden
            // (driven by the reactive plan generation even though the window
            // object is unchanged) — the hidden settle below must not run
            // before that attempt is observed.
            const inPlacePlacementObserved = await awaitPlanPlacement(inPlaceRestoreEpoch, stillInPlaceTarget)
            if (!inPlacePlacementObserved) {
              failVisibleTransition(inPlaceRestoreEpoch)
              return
            }
            try {
              if (anchorForInPlace) {
                try {
                  if (checkElement(anchorForInPlace) === 'hidden') {
                    await selectMessageForFold(anchorForInPlace)
                  }
                } catch {
                  // fail-closed: commit gate below still verifies residency
                }
                if (!stillInPlaceTarget()) {
                  failVisibleTransition(inPlaceRestoreEpoch)
                  return
                }
                try {
                  const projectionReady = await waitForProjectionCommit(anchorForInPlace, () => !stillInPlaceTarget())
                  if (!projectionReady) {
                    failVisibleTransition(inPlaceRestoreEpoch)
                    return
                  }
                } catch {
                  failVisibleTransition(inPlaceRestoreEpoch)
                  return
                }
                if (!stillInPlaceTarget()) {
                  failVisibleTransition(inPlaceRestoreEpoch)
                  return
                }
                const wantInPlaceOffset =
                  typeof saved?.intraRowOffset === 'number' && Number.isFinite(saved.intraRowOffset)
                    ? saved.intraRowOffset
                    : null
                const inPlaceLive = scrollContainerRef.current
                if (inPlaceLive && wantInPlaceOffset !== null) {
                  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
                  if (!stillInPlaceTarget()) {
                    failVisibleTransition(inPlaceRestoreEpoch)
                    return
                  }
                  const settleInPlaceOnce = (): boolean => {
                    try {
                      const el = getMessageRowById(anchorForInPlace)
                      if (!el || !stillInPlaceTarget()) return false
                      const have = el.getBoundingClientRect().top - inPlaceLive.getBoundingClientRect().top
                      const delta = have - wantInPlaceOffset
                      if (Math.abs(delta) > 1) inPlaceLive.scrollTop += delta
                      return true
                    } catch {
                      return false
                    }
                  }
                  settleInPlaceOnce()
                  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
                  if (!stillInPlaceTarget()) {
                    failVisibleTransition(inPlaceRestoreEpoch)
                    return
                  }
                  settleInPlaceOnce()
                }
              } else {
                // Anchorless bottom: already at bottom pre-paint; settle one
                // frame so late layout lands before the stable commit.
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
              }
            } catch {
              // fail-closed: commit gate below still verifies currency
            } finally {
              // Deferred activation reveal (F2): the layout effect placed
              // pre-paint while hidden and deliberately skipped `revealed()`.
              // Reveal here only after the hidden settle verified effective
              // alignment + projection coverage + required layout settle
              // (fold-reveal + projection wait + direct compensation above,
              // residency re-proven below). Stale epochs never reveal: the
              // session-current gate plus `revealed()`'s own epoch guard keep
              // old completions inert so they can never reveal/release the new
              // transaction. Terminal fail-visible preserves the prior
              // snapshot (no snapshot invented here).
              if (controller.isSessionCurrent(inPlaceRestoreEpoch)) {
                if (anchorForInPlace) {
                  let projectionContains = false
                  try {
                    projectionContains = messagesRef.current.some((m) => m.id === anchorForInPlace)
                  } catch {
                    projectionContains = false
                  }
                  let domConnected = false
                  try {
                    domConnected = getMessageRowById(anchorForInPlace) !== null
                  } catch {
                    domConnected = false
                  }
                  if (
                    !isTopStableCommittable({
                      isAtBottom: !!saved?.isAtBottom,
                      snapshotInvalidForRoute: false,
                      requestedAnchor: anchorForInPlace,
                      projectionContains,
                      domConnected
                    })
                  ) {
                    failVisibleTransition(inPlaceRestoreEpoch)
                    return
                  }
                  let inPlaceRevealed = false
                  try {
                    inPlaceRevealed = controller.revealed(inPlaceRestoreEpoch)
                  } catch {
                    inPlaceRevealed = false
                  }
                  // Bounded rejection: a CURRENT owner's rejected reveal must
                  // not stay hidden (fail-visible preserving snapshot/release
                  // once); a stale owner's failure is inert and never
                  // terminates the new session.
                  if (!inPlaceRevealed) {
                    if (controller.isSessionCurrent(inPlaceRestoreEpoch)) {
                      failVisibleTransition(inPlaceRestoreEpoch)
                    }
                    return
                  }
                  if (!controller.isSessionCurrent(inPlaceRestoreEpoch)) {
                    return
                  }
                  const identityOffset =
                    typeof saved?.intraRowOffset === 'number' && Number.isFinite(saved.intraRowOffset)
                      ? saved.intraRowOffset
                      : null
                  const inPlaceCommitted = commitDisplayedStableWithAnchor(
                    topicIdAtEffect,
                    routeAtEffect,
                    inPlaceRestoreEpoch,
                    anchorForInPlace,
                    identityOffset
                  )
                  if (!inPlaceCommitted) {
                    if (controller.isSessionCurrent(inPlaceRestoreEpoch)) {
                      failVisibleTransition(inPlaceRestoreEpoch)
                    }
                    return
                  }
                } else {
                  // Anchorless bottom: the deferred reveal lands here too —
                  // pre-paint stayed hidden, one settle frame ran above, and
                  // displayed advances only now, immediately before stable.
                  let inPlaceBottomRevealed = false
                  try {
                    inPlaceBottomRevealed = controller.revealed(inPlaceRestoreEpoch)
                  } catch {
                    inPlaceBottomRevealed = false
                  }
                  if (!inPlaceBottomRevealed) {
                    if (controller.isSessionCurrent(inPlaceRestoreEpoch)) {
                      failVisibleTransition(inPlaceRestoreEpoch)
                    }
                    return
                  }
                  if (!controller.isSessionCurrent(inPlaceRestoreEpoch)) {
                    return
                  }
                  const inPlaceBottomCommitted = commitDisplayedStable(
                    topicIdAtEffect,
                    routeAtEffect,
                    inPlaceRestoreEpoch
                  )
                  if (!inPlaceBottomCommitted) {
                    if (controller.isSessionCurrent(inPlaceRestoreEpoch)) {
                      failVisibleTransition(inPlaceRestoreEpoch)
                    }
                    return
                  }
                }
              }
            }
          })()
          return
        }
      } catch {
        // fail-closed: fall through to the full fetch/rebuild below
      }
    }
    // Outgoing freeze (idempotent when the selector already saved) + fetch
    // hold before any fetch: the outgoing viewport stays visible and no
    // write may land under the incoming identity. Dropped-while-owned saves
    // preserve the existing stable snapshot (transients never captured).
    // Adopt the selector's in-flight top session when present (same epoch,
    // same target) so exactly one session owns the transition; otherwise
    // open a top session reading the target's own snapshot.
    saveDisplayedSnapshot()
    const fetchEpoch =
      adoptFetchHold(topicIdAtEffect, routeAtEffect) ??
      beginFetchHold(topicIdAtEffect, routeAtEffect, {
        kind: 'top',
        saved: useRetainedAnchor
          ? {
              scrollTop: saved?.scrollTop ?? 0,
              messageId: saved?.messageId ?? null,
              intraRowOffset: saved?.intraRowOffset ?? null,
              isAtBottom: false
            }
          : undefined
      })
    // Same-session duplicate run (effect re-invoked while this session's
    // fetch is in flight): the running pipeline owns it — never start a
    // second one on the same epoch. Stale markers are harmless: a new
    // target/epoch fails the currency check and proceeds.
    if (routeFetchEpochRef.current !== null && controller.isSessionCurrent(routeFetchEpochRef.current)) return
    routeFetchEpochRef.current = fetchEpoch
    loadedRouteRef.current = claimLoadedRoute(activeBranchId)
    cancelActiveLoads()
    // Incremental: keep the current viewport during the windowed fetch (no
    // topic/reset blank). Only the per-route window cache is dropped.
    windowCacheRef.current.clear()
    void (async () => {
      // Exclusive-anchor restore contract (route-local stable viewport):
      // - Canonical saved anchor is `messageId` (legacy `anchorId` fallback).
      // - Saved bottom intent (`isAtBottom`: the user's explicit bottom
      //   intent) outranks any saved anchor → latest read resolving to the
      //   physical bottom; otherwise a valid anchor → around it. The
      //   returned window/projection must contain the requested anchor
      //   before any placement/stable commit. A delayed projection/DOM
      //   commit is awaited (bounded); never an immediate vicinity/tail/raw
      //   fallback.
      // - Typed NOT_FOUND/out-of-route/deleted → saved snapshot invalid for
      //   this route: explicit route-local terminal default (latest). Only
      //   after that default is placed/stable may it replace the stale
      //   snapshot.
      // - Transport/load failure or supersession → fail visible, preserve the
      //   prior snapshot; uncertainty never becomes a new stable fallback.
      // The current window API guarantees anchor containment on around
      // success for the addressed effective route (branch: effective
      // findIndex; main: owner-equality check), so no restore-owned expansion
      // search is needed beyond the containment gate below — a missing anchor
      // in a successful around response is malformed and fails visible.
      const isNotFoundError = isTopRestoreNotFoundError
      const canonicalAnchor = canonicalSavedAnchorId(saved)
      let topReceipt: DeferredRouteWindowReceipt | void
      let snapshotInvalidForRoute = false
      // Chrome co-commit: bundled structure rides the top receipt (no second
      // IPC). Missing structure fails closed with no publish.
      try {
        const choice = chooseRouteWindowRequest(saved)
        if (choice.kind === 'latest') {
          topReceipt = await dispatchDeferredRouteWindowRead(
            dispatch,
            () => store.getState(),
            topicIdAtEffect,
            routeAtEffect,
            {
              kind: 'latest'
            }
          )
        } else {
          try {
            topReceipt = await dispatchDeferredRouteWindowRead(
              dispatch,
              () => store.getState(),
              topicIdAtEffect,
              routeAtEffect,
              {
                kind: 'around',
                anchorMessageId: choice.anchorMessageId,
                before: NAVIGATION_VISUALLY_OLDER_GROUPS,
                after: NAVIGATION_VISUALLY_NEWER_GROUPS
              }
            )
          } catch (aroundError) {
            // Superseded before classification: fail visible, keep snapshot.
            if (topicIdRef.current !== topicIdAtEffect || routeRef.current !== routeAtEffect) {
              failVisibleTransition(fetchEpoch)
              return
            }
            if (isNotFoundError(aroundError)) {
              // Saved snapshot invalid for this route (deleted/out-of-route):
              // explicit terminal default. The stale snapshot is replaced
              // only by the stable commit of that default below.
              snapshotInvalidForRoute = true
              topReceipt = await dispatchDeferredRouteWindowRead(
                dispatch,
                () => store.getState(),
                topicIdAtEffect,
                routeAtEffect,
                {
                  kind: 'latest'
                }
              )
            } else {
              // Environmental/transport failure: preserve the prior snapshot.
              throw aroundError
            }
          }
        }
      } catch (error) {
        logger.error('[routeInvalidation] Failed to reload route after external change:', error as Error)
        window.toast.error(t('message.true_branch.error'))
        // External-truth double failure (production decision helper): cannot
        // roll the active route back, so clear both the loaded projection and
        // the viewport atomically. The tagged failed state keeps the real
        // route key with loadFailed=true, so the next route effect (or
        // route/topic switch) reloads instead of trusting a projection that
        // was never loaded. Stale-safe: only clears while still on the
        // failed target.
        const externalRecovery = decideExternalDoubleFailureRecovery({
          targetRoute: routeAtEffect,
          startTopicId: topicIdAtEffect,
          currentTopicId: topicIdRef.current,
          currentRoute: routeRef.current
        })
        if (!externalRecovery.shouldClear) {
          failVisibleTransition(fetchEpoch)
          return
        }
        try {
          dispatch(newMessagesActions.rebaseRouteMessages({ topicId: topicIdAtEffect, messages: [] }))
        } catch {
          // fail-closed: viewport clear below still removes visible residual
        }
        loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
        try {
          const emptyTransition = applyWindowTransition({
            kind: 'latest',
            messages: [],
            budget: 1,
            // Synthetic local clear: there was no read, so this claims no read
            // fact — it only says the (now empty) display has no page either way.
            authoritative: localWindowAuthority({ hasMoreBefore: false, hasMoreAfter: false })
          })
          const emptyWindow = emptyTransition.kind === 'window' ? emptyTransition.window : null
          if (!emptyWindow) throw new Error('empty route window')
          viewportDispatch({ type: 'window/apply', window: emptyWindow })
          // Failure clear: the DOM no longer belongs to any route — mark
          // rendered unknown (dirty) so no freeze/write can proceed until a
          // successful target rebase. Ownership release alone never reopens.
          try {
            controller.markRenderedUnknown()
          } catch {
            // fail-closed
          }
        } catch {
          // fail-closed: loaded projection already cleared above
        }
        failVisibleTransition(fetchEpoch)
        return
      }
      if (topicIdRef.current !== topicIdAtEffect || routeRef.current !== routeAtEffect) {
        failVisibleTransition(fetchEpoch)
        return
      }
      // Final receipt gate before any commit below: a superseding request,
      // route ABA, deletion or generation advance must not publish.
      if (!topReceipt || !isDeferredRouteWindowReceiptCurrent(() => store.getState(), topReceipt)) {
        failVisibleTransition(fetchEpoch)
        loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
        return
      }
      // Single-use joint publish: blocks + rebase + chrome in the SAME sync
      // batch as the window commit (commit entries call this before
      // window/apply). Fresh entities per call; failure publishes nothing.
      // The visible union path passes its union order; the hidden path passes
      // nothing and publishes the authoritative deferred order.
      const topJoint = toDeferredJointPayload(topReceipt)
      if (!topJoint.structure) {
        failVisibleTransition(fetchEpoch)
        loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
        return
      }
      const topChromeStructure = topJoint.structure
      let topJointPublished = false
      const publishTopJointProjection = (unionMessages?: readonly Message[]): void => {
        if (topJointPublished) return
        topJointPublished = true
        if (topJoint.blocks.length > 0) {
          dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(topJoint.blocks), topicIdAtEffect)))
        }
        dispatch(
          newMessagesActions.rebaseRouteMessages({
            topicId: topicIdAtEffect,
            messages: [...(unionMessages ?? topJoint.messages)] as Message[],
            route: routeAtEffect,
            mutableMessageIds: [...topJoint.mutableMessageIds],
            reference: topJoint.reference ?? null
          })
        )
        // The committed read's boundary rides the same sync batch as its
        // projection, so the retained record stays this route's own read fact
        // (route + generation + the rows the read declared).
        publishCommittedRouteWindowBoundary(
          dispatch,
          topicIdAtEffect,
          routeAtEffect,
          topReceipt?.response.window,
          topReceipt?.routeGeneration
        )
        acceptCommittedStructure(
          topicIdAtEffect,
          routeAtEffect,
          topChromeStructure,
          topJoint.reference,
          topReceipt?.routeGeneration
        )
      }
      try {
        // Deferred receipt window: build from the authoritative response
        // (never from the store — the deferred read published nothing, so the
        // store still holds the outgoing route). Superseded/void reads never
        // publish: fail visible, keep snapshot.
        const loaded = topJoint.messages
        const loadedIds = new Set(loaded.map((m) => m.id))
        // Requested-anchor coverage gate: a valid saved anchor must be in
        // both the returned window and the rebased projection. Partial
        // windows are valid only when they cover the anchor; full route
        // materialization is never required. A saved bottom intent skips
        // this gate: the restore resolves to the physical bottom (latest
        // read), never the row, so anchor coverage is not required.
        if (canonicalAnchor && !snapshotInvalidForRoute && !isSavedBottomIntent(saved)) {
          const windowIds = new Set(
            (topReceipt.response.messages ?? []).map((m) => (m as unknown as { id: string }).id)
          )
          if (!windowIds.has(canonicalAnchor) || !loadedIds.has(canonicalAnchor)) {
            logger.error('[routeInvalidation] around window omits the requested anchor', {
              window: topReceipt.response.window
            } as unknown as Error)
            loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
            failVisibleTransition(fetchEpoch)
            return
          }
        }
        // Route-saved-row-anchor (pure decision helper): canonical messageId
        // with legacy anchorId alias; contextAnchor never feeds this. A saved
        // bottom intent resolves to null (physical bottom) and outranks the
        // row anchor; otherwise valid snapshots never fall to vicinity/tail/
        // raw. Empty routes atomically clear (no old-route residual).
        const anchorDecision = decideTopRestoreAnchor({
          canonicalAnchor,
          snapshotInvalidForRoute,
          loadedIds,
          savedIsAtBottom: isSavedBottomIntent(saved)
        })
        if (anchorDecision.mustFailVisible) {
          loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
          failVisibleTransition(fetchEpoch)
          return
        }
        const routeSavedRowAnchor = anchorDecision.routeSavedRowAnchor
        if (canonicalAnchor && !snapshotInvalidForRoute && !routeSavedRowAnchor && !isSavedBottomIntent(saved)) {
          loadedRouteRef.current = markLoadedRouteFailed(routeAtEffect)
          failVisibleTransition(fetchEpoch)
          return
        }
        const anchor = routeSavedRowAnchor ?? null
        const authoritative: WindowTransitionAuthority = readWindowAuthority(topReceipt.response.window)
        const restoreTransition = applyWindowTransition({
          kind: 'restore',
          loaded,
          anchors: [anchor],
          older: NAVIGATION_VISUALLY_OLDER_GROUPS,
          newer: NAVIGATION_VISUALLY_NEWER_GROUPS,
          authoritative
        })
        const targetWindow = restoreTransition.kind === 'restored' ? restoreTransition.window : null
        let armedTopEpoch: number | null = null
        // Hidden first-position plan, computed BEFORE the visible attempt so
        // the same plan object serves as the single-use hidden fallback
        // payload when the visible union arms (no second plan, no second
        // truth). `wantOffset` below is the hidden path's own saved offset.
        const wantOffset =
          typeof saved?.intraRowOffset === 'number' && Number.isFinite(saved.intraRowOffset)
            ? saved.intraRowOffset
            : null
        const firstPlan: ViewportFirstPositionPlan = chooseTopFirstPositionPlan({
          saved,
          snapshotInvalidForRoute,
          routeSavedRowAnchor
        })
        if (targetWindow) {
          // Top-only visible incremental rebase (fast path, never hidden):
          // shared route-overlap materializer — the preserved chain is the
          // current resident prefix through the saved anchor (which may begin
          // earlier than the target around-window head), verified continuous
          // against the authoritative target response; only the target
          // window's ordered exclusive suffix is appended and the outgoing
          // foreign suffix is removed. The union window covers the preserved
          // prefix plus the suffix exactly, so shared rows keep their mounted
          // DOM nodes and the saved anchor stays at its exact saved offset
          // via the layout compensation below. Any eligibility doubt falls
          // through to the hidden atomic path unchanged (nonresident/
          // exclusive anchor, incomplete projection, need-older-pagination,
          // union-trim/uncovered anchors, unmeasurable offset, folded row, or
          // empty incoming suffix). Numeric-leading UUID/special IDs are
          // supported (raw-ID DOM lookup, never a selector escape).
          // Reconnect activation (wasActivation) never takes the visible fast
          // path: retained display:none geometry on the first frame is not
          // valid until explicit stable alignment — hidden atomic restore only.
          if (routeSavedRowAnchor && !snapshotInvalidForRoute && !wasActivation) {
            try {
              const savedOffset =
                typeof saved?.intraRowOffset === 'number' && Number.isFinite(saved.intraRowOffset)
                  ? saved.intraRowOffset
                  : null
              const domRow = getMessageRowById(routeSavedRowAnchor)
              const rowVisible = (() => {
                try {
                  return checkElement(routeSavedRowAnchor) === 'visible'
                } catch {
                  return domRow !== null
                }
              })()
              if (savedOffset !== null && domRow !== null && rowVisible) {
                const currentWindow = viewportStateRef.current.window
                const currentIdsNewestFirst = currentWindow?.displayMessages?.map((m) => m.id) ?? []
                const targetIdsNewestFirst = targetWindow.displayMessages?.map((m) => m.id) ?? []
                const responseIds = ((topReceipt.response.messages ?? []) as unknown as Message[]).map((m) => m.id)
                const toOldestFirst = (newestFirst: string[]): string[] => [...newestFirst].reverse()
                const topPlan = planTopVisibleRebase({
                  currentIdsOldestFirst: toOldestFirst(currentIdsNewestFirst),
                  targetResponseIdsOldestFirst: responseIds,
                  targetWindowIdsOldestFirst: toOldestFirst(targetIdsNewestFirst),
                  anchorId: routeSavedRowAnchor,
                  currentHasMoreBefore: currentWindow?.hasMoreOlder ?? false,
                  targetHasMoreAfter: targetWindow.hasMoreNewer,
                  loadedIds
                })
                if (topPlan) {
                  const unionNewestFirst = buildRouteVisibleMessages(
                    currentWindow?.displayMessages ?? [],
                    loaded,
                    topPlan
                  )
                  const unionOldestFirst = [...unionNewestFirst].reverse()
                  const unionModel = createMessageViewportGroupModel(unionOldestFirst)
                  const unionAnchorGroup = unionModel.messageIdToGroup.get(routeSavedRowAnchor)
                  const unionAnchorGroupIndex = unionAnchorGroup ? unionModel.groups.indexOf(unionAnchorGroup) : -1
                  if (unionAnchorGroupIndex >= 0) {
                    const unionTransition = applyWindowTransition({
                      kind: 'target',
                      messages: unionOldestFirst,
                      targetId: routeSavedRowAnchor,
                      older: unionAnchorGroupIndex + 1,
                      newer: unionModel.groups.length - unionAnchorGroupIndex - 1,
                      authoritative: localWindowAuthority({
                        hasMoreBefore: topPlan.hasMoreBefore,
                        hasMoreAfter: topPlan.hasMoreAfter
                      })
                    })
                    const unionWindow = unionTransition.kind === 'window' ? unionTransition.window : null
                    const unionExact =
                      unionWindow === null
                        ? false
                        : isRouteVisibleUnionExact({
                            plan: topPlan,
                            unionOldestFirst,
                            unionNewestFirst,
                            unionWindow,
                            unionModelGroupCount: unionModel.groups.length
                          })
                    if (unionWindow && unionExact && (unionWindow.displayMessages?.length ?? 0) > 0) {
                      const visibleEpoch = commitTopVisibleAtomic(
                        fetchEpoch,
                        topicIdAtEffect,
                        routeAtEffect,
                        unionWindow,
                        { anchorMessageId: routeSavedRowAnchor, wantOffset: savedOffset },
                        () => publishTopJointProjection(unionOldestFirst)
                      )
                      if (visibleEpoch !== null) {
                        // Visible path armed: stash the already-materialized
                        // authoritative hidden target + plan as the single-use
                        // same-epoch fallback (transient attempt data, not a
                        // second controller truth). Post-apply proof loss
                        // rewinds to fetch-hold and commits THIS window/plan
                        // through the existing hidden entry; ownership stays
                        // held until that hidden path settles. The union
                        // window identity is never adopted as hidden proof.
                        topHiddenFallbackRef.current = {
                          ownerEpoch: visibleEpoch,
                          topicId: topicIdAtEffect,
                          routeId: routeAtEffect,
                          targetWindow,
                          firstPlan,
                          anchorMessageId: routeSavedRowAnchor,
                          wantOffset: savedOffset,
                          isAtBottom: !!saved?.isAtBottom,
                          chromeStructure: topChromeStructure,
                          chromeReference: topJoint.reference,
                          chromeRouteGeneration: topReceipt?.routeGeneration ?? 0
                        }
                        // Visible path armed: the layout effect applies the
                        // first compensation, then the bounded quiet sequence
                        // identity-commits. Skip the hidden stabilizer below
                        // entirely (no positioning, no second commit).
                        return
                      }
                    }
                  }
                }
              }
            } catch {
              // fail-closed: fall through to the hidden path below
            }
          }
          // Atomic route transition: arm hidden-until-positioned together
          // with the target window commit in the same React batch. The old
          // viewport stays visible during the fetch above (incremental);
          // only this commit hides, and the pre-paint layout effect applies
          // the first scroll synchronously before reveal. First placement
          // lives ONLY in that layout effect; the async continuation below
          // runs the bounded stabilizer for post-reveal drift (message
          // restores) or simply releases (bottom/same-route-raw restores).
          // Route-local plans only: saved bottom intent (the user's explicit
          // bottom intent) → bottom, outranking any saved row anchor;
          // otherwise a valid saved message → message + intra-row offset
          // with NO missing-row fallback (a missing row with a valid anchor
          // fails visible and preserves the snapshot — intermediate raw
          // geometry never poses as stable); invalid snapshot →
          // deterministic route-local default (`bottom` on the latest window,
          // placed pre-paint then committable after stable); no usable
          // anchor + isAtBottom → bottom; raw-only legacy snapshot
          // (no anchor) → same-route scrollTop; no snapshot → deterministic
          // route-local default (`bottom`). Never outgoing geometry.
          // Provenance-bound atomic commit (single entry): stale epochs
          // refuse with no dispatch, never tearing down the new session.
          const topRestoreEpoch = commitRouteWindowAtomic(
            fetchEpoch,
            topicIdAtEffect,
            routeAtEffect,
            targetWindow,
            firstPlan,
            () => publishTopJointProjection()
          )
          if (topRestoreEpoch === null) {
            failVisibleTransition(fetchEpoch)
            return
          }
          armedTopEpoch = topRestoreEpoch
          // The controller holds the saved message-row anchor from the
          // fetch-hold request (adopted top session); queued pagination
          // snapshots only its stable identity + offset via
          // snapshotPreferredAnchor. Bottom restores carry no row anchor.
          void wantOffset
        }
        // Route-local restore, post-reveal only (never first placement):
        // message → fold-reveal when hidden + bounded stabilizer for late
        // layout drift (a saved bottom intent never takes this lane: it
        // resolves to the anchorless bottom plan upstream); anchorless
        // isAtBottom → already at bottom pre-paint, nothing more;
        // same-route raw scrollTop → already set; deterministic bottom
        // default (including the invalid-snapshot path) → already at bottom
        // pre-paint.
        // Target validity is the restore epoch (topic/route/mounted/epoch),
        // never `canHandleUserViewportScroll` (the programmatic token below
        // closes that gate by design and would self-cancel).
        const ownerAtStart = transitionPlanRef.current
        const topRestoreEpoch =
          armedTopEpoch !== null
            ? armedTopEpoch
            : ownerAtStart && ownerAtStart.topicId === topicIdAtEffect && ownerAtStart.routeId === routeAtEffect
              ? ownerAtStart.epoch
              : controller.currentEpoch
        const stillTopTarget = () =>
          isRestoreTargetValid({
            topicMatch: topicIdRef.current === topicIdAtEffect,
            routeMatch: routeRef.current === routeAtEffect,
            mounted: !unmountedRef.current,
            epochCurrent: controller.currentEpoch === topRestoreEpoch
          })
        // Stable-commit gate (pure helper): a valid requested anchor must be
        // covered/resident and post-alignment quiet (stabilizer below) before
        // it may become the route snapshot. A saved bottom intent never
        // presents a requested anchor (resolved to null upstream), so the
        // gate's anchor branch only serves non-bottom restores. Terminal
        // defaults (invalid snapshot) and anchorless bottom restores carry no
        // anchor requirement; an unmet valid anchor fails visible and
        // preserves the prior snapshot.
        const isTopAnchorCommittable = (): boolean => {
          let projectionContains = false
          try {
            projectionContains = messagesRef.current.some((m) => m.id === (routeSavedRowAnchor as string))
          } catch {
            projectionContains = false
          }
          let domConnected = false
          try {
            if (routeSavedRowAnchor) {
              domConnected = getMessageRowById(routeSavedRowAnchor) !== null
            }
          } catch {
            domConnected = false
          }
          return isTopStableCommittable({
            isAtBottom: !!saved?.isAtBottom,
            snapshotInvalidForRoute,
            requestedAnchor: routeSavedRowAnchor,
            projectionContains,
            domConnected
          })
        }
        try {
          // Placement ack (bounded root repair): the pre-paint layout effect
          // owns first placement; this async completion must not commit or
          // fail before that attempt is observed — a refused-while-
          // `positioning` stable commit would terminate the live plan before
          // it ever placed (branch→main dirty terminal). Stale targets fail
          // visible below exactly as before.
          const placementObserved = await awaitPlanPlacement(topRestoreEpoch, stillTopTarget)
          if (!placementObserved) {
            failVisibleTransition(topRestoreEpoch)
            return
          }
          if (routeSavedRowAnchor && !snapshotInvalidForRoute) {
            const wantOffset =
              typeof saved?.intraRowOffset === 'number' && Number.isFinite(saved.intraRowOffset)
                ? saved.intraRowOffset
                : null
            if (!stillTopTarget()) {
              failVisibleTransition(topRestoreEpoch)
              return
            }
            // Folded targets stay hidden until revealed; reveal first so the
            // keeper measures the real row (transaction scroll itself is
            // skipped — first placement already happened pre-paint).
            try {
              if (checkElement(routeSavedRowAnchor) === 'hidden') {
                await selectMessageForFold(routeSavedRowAnchor)
              }
            } catch {
              // fail-closed: keep the pre-paint vicinity
            }
            if (!stillTopTarget()) {
              failVisibleTransition(topRestoreEpoch)
              return
            }
            // Delayed projection/DOM commit: wait (bounded) for the rebased
            // projection to observably contain the requested anchor before
            // any placement-dependent work. Never fall back immediately —
            // an immediate vicinity/tail commit here would poison the valid
            // unresolved snapshot.
            try {
              const projectionReady = await waitForProjectionCommit(routeSavedRowAnchor, () => !stillTopTarget())
              if (!projectionReady) {
                failVisibleTransition(topRestoreEpoch)
                return
              }
            } catch {
              failVisibleTransition(topRestoreEpoch)
              return
            }
            if (!stillTopTarget()) {
              failVisibleTransition(topRestoreEpoch)
              return
            }
            const live = scrollContainerRef.current
            if (live && wantOffset !== null) {
              await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
              if (!stillTopTarget()) {
                failVisibleTransition(topRestoreEpoch)
                return
              }
              // Direct compensation to the saved intra-row offset (single
              // synchronous write, no stabilizer session). The persistent
              // keeper holds this offset across late Markdown/image layout
              // afterwards; the arm's scroll token stays held until the
              // commit below releases it.
              try {
                const settleOnce = (): boolean => {
                  try {
                    const el = getMessageRowById(routeSavedRowAnchor)
                    if (!el || !stillTopTarget()) return false
                    const have = el.getBoundingClientRect().top - live.getBoundingClientRect().top
                    const delta = have - wantOffset
                    if (Math.abs(delta) > 1) live.scrollTop += delta
                    return true
                  } catch {
                    return false
                  }
                }
                settleOnce()
                await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
                if (!stillTopTarget()) {
                  failVisibleTransition(topRestoreEpoch)
                  return
                }
                settleOnce()
              } catch {
                // fail-closed: commit gate below still verifies residency
              }
            }
          } else if (saved?.isAtBottom) {
            // Anchorless bottom already applied pre-paint; settle one frame
            // so late layout lands, then release. No navigation transaction
            // here: the window above is already the target vicinity and
            // scrollTop is already 0 — a second transaction would re-scroll
            // post-reveal.
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          } else if (saved && typeof saved.scrollTop === 'number' && !snapshotInvalidForRoute && !canonicalAnchor) {
            // Same-route raw scrollTop already applied pre-paint; settle one frame.
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          } else {
            // Deterministic route-local default (`bottom` plan): the committed
            // latest window is already at bottom pre-paint; settle one frame
            // so late layout lands before the stable commit. Invalid
            // snapshots land here too via the deterministic `bottom` plan —
            // only this stable default may replace the stale snapshot.
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          }
        } catch {
          // fail-closed: keep the vicinity window position
        } finally {
          // Restore-owned token/ownership: release only while still the
          // current epoch so every return/error path releases once. The
          // saved-row anchor lifecycle ends here (queued intents already
          // hold their detached snapshot). Stable completion commits the
          // target route's snapshot (no user input required) and advances
          // displayed provenance — including the deterministic-default path
          // above, so the next no-scroll round-trip restores that default.
          // Valid anchors commit by identity (applied anchor + wantOffset,
          // live scrollTop/bottom; never a crossing-first capture); bottom /
          // raw / invalid-snapshot defaults commit the final visible viewport. A
          // valid unresolved anchor never commits a fallback: the gate below
          // fails visible and preserves the prior snapshot. Stale `finally`
          // blocks never touch the new session (session currency gate).
          //
          // Activation deferred reveal (F2, full fallback): ordinary sessions
          // already revealed pre-paint in the layout effect, so this is a
          // harmless idempotent re-assert. Activation sessions skipped that
          // pre-paint reveal and stayed hidden (`positioning` through
          // aligned/searching); reveal here only after the hidden settle
          // above verified residency/coverage, immediately before stable.
          // Old completions never reveal the new session: both `revealed()`
          // and the stable helpers are epoch-guarded.
          if (controller.isSessionCurrent(topRestoreEpoch)) {
            if (!isTopAnchorCommittable()) {
              failVisibleTransition(topRestoreEpoch)
            } else {
              if (controller.isActivationSession) {
                let topRevealed = false
                try {
                  topRevealed = controller.revealed(topRestoreEpoch)
                } catch {
                  topRevealed = false
                }
                // Bounded rejection: CURRENT owner only; stale stays inert.
                if (!topRevealed) {
                  if (controller.isSessionCurrent(topRestoreEpoch)) {
                    failVisibleTransition(topRestoreEpoch)
                  }
                  return
                }
                if (!controller.isSessionCurrent(topRestoreEpoch)) {
                  return
                }
              }
              let topCommitted = false
              if (routeSavedRowAnchor && !snapshotInvalidForRoute) {
                const identityOffset =
                  typeof saved?.intraRowOffset === 'number' && Number.isFinite(saved.intraRowOffset)
                    ? saved.intraRowOffset
                    : null
                // Identity commit (applied anchor + wantOffset, live
                // scrollTop/bottom). commitDisplayedStableWithAnchor advances
                // displayed, ends the token, clears the plan, and releases
                // exactly once.
                topCommitted = commitDisplayedStableWithAnchor(
                  topicIdAtEffect,
                  routeAtEffect,
                  topRestoreEpoch,
                  routeSavedRowAnchor,
                  identityOffset
                )
              } else {
                topCommitted = commitDisplayedStable(topicIdAtEffect, routeAtEffect, topRestoreEpoch)
              }
              // Bounded rejection: a CURRENT owner's rejected stable commit
              // must not stay hidden (fail-visible preserving snapshot/release
              // once); stale stays inert and never terminates the new session.
              if (!topCommitted) {
                if (controller.isSessionCurrent(topRestoreEpoch)) {
                  failVisibleTransition(topRestoreEpoch)
                }
                return
              }
            }
          }
        }
      } catch (error) {
        logger.error('[routeInvalidation] Failed to rebuild viewport window:', error as Error)
      }
    })()
  }, [
    activeBranchId,
    awaitPlanPlacement,
    beginFetchHold,
    beginScroll,
    cancelActiveLoads,
    checkElement,
    commitDisplayedStable,
    commitDisplayedStableWithAnchor,
    commitRouteWindowAtomic,
    commitTopVisibleAtomic,
    deletionFallbackIntent,
    dispatch,
    failVisibleTransition,
    getLegacyMainSavedPosition,
    acceptCommittedStructure,
    readTargetSnapshot,
    referenceRefreshToken,
    saveDisplayedSnapshot,
    selectMessageForFold,
    t,
    topic.id,
    viewportConnectionGeneration,
    viewportDispatch,
    waitForProjectionCommit
  ])

  return (
    <EditModeProvider
      topicId={topic.id}
      scrollToGroup={scrollToGroup}
      visibleGroupIds={visibleGroupIds}
      requestBoundaryPage={requestSelectionBoundaryPage}
      hydrateSelectionRange={hydrateEditSelectionRange}>
      <AnchorGroupProvider anchorGroupKey={anchorGroupKey}>
        <MessagesContent
          topic={topic}
          scrollContainerRef={scrollContainerRef}
          handleScrollPosition={handleScroll}
          displayMessages={displayMessages}
          displayGroups={displayGroups}
          viewportRouteKey={`${topic.id}::${activeBranchId ?? 'main'}`}
          displayedRouteKey={displayedRouteKeyForChrome}
          displayedBranchId={displayedBranchIdForChrome}
          committedChrome={committedChrome}
          contextBoundaryMessageId={contextBoundaryMessageId}
          contextBoundaryDividerKeyRef={bootstrapContextDividerKeyRef}
          isContextBoundaryPending={acceptedContextVisual.pending}
          isLoadingMore={isLoadingMore}
          isLoadingNewer={isLoadingNewer}
          registerMessageElement={registerMessageElement}
          onSelectRoute={handleSelectRoute}
          onStabilizerUserInput={handleStabilizerUserInput}
          onStabilizerWheel={handleStabilizerWheel}
          onStabilizerKeyDown={handleStabilizerKeyDown}
          viewportPhase={bootstrapDefaultHidden ? 'positioning' : viewportPhaseAttr}
          onScrollToBottom={scrollToBottom}
          hasMoreNewer={hasMoreNewer}
          historyHeadLoaded={historyHeadLoaded}
          expandedFoldSectionIds={expandedFoldSectionIds}
          onToggleExpandFoldSection={handleToggleExpandFoldSection}
        />
        <SelectionBox
          isMultiSelectMode={isMultiSelectMode}
          scrollContainerRef={scrollContainerRef}
          messageElements={messageElements.current}
          handleSelectMessage={handleSelectMessage}
        />
      </AnchorGroupProvider>
    </EditModeProvider>
  )
}

const areMessageArraysIdentical = (left: Message[], right: Message[]): boolean =>
  left.length === right.length && left.every((message, index) => message === right[index])

const LoaderContainer = styled.div`
  display: flex;
  justify-content: center;
  padding: 10px;
  width: 100%;
  background: var(--color-background);
  pointer-events: none;
`

const ContextWindowDivider = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  margin: 4px 0;
`

const ContextWindowDividerLine = styled.div`
  flex: 1;
  height: 1px;
  background: var(--color-border);
  opacity: 0.72;
  -webkit-mask-image: linear-gradient(
    to right,
    transparent 0%,
    rgba(0, 0, 0, 0.85) 35%,
    rgba(0, 0, 0, 0.85) 65%,
    transparent 100%
  );
  mask-image: linear-gradient(
    to right,
    transparent 0%,
    rgba(0, 0, 0, 0.85) 35%,
    rgba(0, 0, 0, 0.85) 65%,
    transparent 100%
  );
`

const ContextWindowDividerText = styled.span`
  font-size: 11px;
  letter-spacing: 0.02em;
  white-space: nowrap;
  ${mutedAuxiliaryTextStyles}
`

export default Messages
