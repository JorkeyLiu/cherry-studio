import { useContextClosure } from '@renderer/hooks/useContextClosure'
import { useLoadedTopicMessages } from '@renderer/hooks/useMessageOperations'
import { isAcceptedClosureForRoute } from '@renderer/services/contextClosure'
import { type ContextInfo, resolveSharedContextInfo } from '@renderer/services/contextInfoService'
import { getClosureReadReceipt } from '@renderer/services/executionOverlayReadReceipt'
import {
  getComposedOverlayBlocks,
  getExecutionOverlayVersion,
  routeKeyForExecutionOverlay,
  subscribeExecutionOverlay,
  tryHandoffAfterClosure
} from '@renderer/services/executionOverlayRegistry'
import type { Assistant } from '@renderer/types'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import { createSnapshotBlockMap } from '@renderer/utils/messageUtils/snapshotBlocks'
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'

/**
 * Route-keyed subscribe slot for `useSyncExternalStore`.
 */
type OverlaySubscriptionRef = {
  current: { routeKey: string; subscribe: (listener: () => void) => () => void } | null
}

/**
 * One subscribe closure per route, kept outside React's memo cache.
 *
 * `useSyncExternalStore` tears the subscription down and re-adds it whenever
 * the subscribe function identity changes, and the subscription's unsubscribe
 * path drops this route's composed cache and retained terminal bodies. An
 * identity React may discard (a memo entry) therefore cannot be the source of
 * truth. The ref is: the same route reuses the same closure across renders, a
 * route change creates a new one, and the previous route's cleanup closure
 * unsubscribes exactly the old route.
 */
function routeScopedOverlaySubscribe(
  ref: OverlaySubscriptionRef,
  routeKey: string
): (listener: () => void) => () => void {
  const cached = ref.current
  if (cached && cached.routeKey === routeKey) return cached.subscribe
  const subscribe = (listener: () => void) => subscribeExecutionOverlay(routeKey, listener)
  ref.current = { routeKey, subscribe }
  return subscribe
}

/**
 * Chat-scoped context presentation (route B).
 *
 * Single accepted model for one route: identity (topic/route/anchor) plus the
 * accepted full closure snapshot plus the execution-owned overlay. It drives
 * the same accepted result for counts/highlight/divider/token estimate:
 * - accepted closure: bodies come from the closure's own block snapshot
 *   (never from the ordinary `messageBlocks` hydration — that write path is
 *   exited), overlaid with execution bodies for accepted members only;
 * - cold/pending route: authority-pending with no viewport-count authority;
 *   pending carries no block snapshot (the derivation default empty Map);
 * - empty/anchorless route: the legitimate bounded fallback.
 *
 * Identity fail-closed: a retained projection for another topic/route/anchor
 * never displays. Route leave releases the UI-held snapshot (unsubscribe)
 * without terminating the execution. New accepted closures attempt the
 * terminal handoff; failed revalidations retain the accepted projection.
 */
export function useContextPresentation(options: {
  topicId: string
  anchorGroupKey: string | null
  branchId?: string | null
  topicMessages: Message[]
  assistant: Assistant | undefined
}): {
  sharedContextInfo: ContextInfo
} {
  const { topicId, anchorGroupKey, branchId, topicMessages, assistant } = options
  const route = typeof branchId === 'string' && branchId.length > 0 ? branchId : null
  const routeKey = routeKeyForExecutionOverlay(topicId, route)

  const { closure: acceptedClosure, determined: closureDetermined } = useContextClosure(topicId, anchorGroupKey, route)

  const freshClosure = useMemo(() => {
    if (!acceptedClosure) return null
    if (!isAcceptedClosureForRoute(acceptedClosure, topicId, anchorGroupKey)) {
      return null
    }
    return acceptedClosure
  }, [acceptedClosure, topicId, anchorGroupKey])

  // Execution overlay subscription: route-scoped, version-bumped only by
  // executions on this route (throttle/RAF piggyback, no new timer).
  // The version is a real memo input below: an execution delta must re-ask the
  // registry (same cadence as the streaming mirror, no new timer). While the
  // accepted member bodies are unchanged the registry answers with the
  // previous map reference, so consumers never re-derive spuriously.
  // The subscribe function is keyed by route in a ref, never by a memo entry:
  // React tears down and re-adds the subscription whenever the identity changes,
  // and React is free to discard a memo cache, while the registry's unsubscribe
  // path drops this route's composed cache and retained terminal bodies — which
  // would defeat the stable-reference answer below. Same route reuses one
  // identity across every render; a route change creates a new one, and the
  // previous route's cleanup unsubscribes exactly that old route.
  const overlaySubscriptionRef = useRef<OverlaySubscriptionRef['current']>(null)
  const overlaySubscribe = routeScopedOverlaySubscribe(overlaySubscriptionRef, routeKey)
  const overlayVersion = useSyncExternalStore(overlaySubscribe, () => getExecutionOverlayVersion(routeKey))

  // Accepted member block ids (roster only — membership never comes from the overlay).
  const acceptedMemberBlockIds = useMemo(
    () => (freshClosure ? freshClosure.messages.flatMap((m: { blocks?: readonly string[] }) => m.blocks ?? []) : []),
    [freshClosure]
  )

  // Accepted base hydration (level 1): snapshot bodies from the closure's own
  // blocks only. Depends on the stable blocks input alone, so execution
  // overlay version bumps never re-hydrate it.
  const acceptedBase = useMemo(
    () => (freshClosure ? createSnapshotBlockMap((freshClosure.blocks ?? []) as unknown as never[]) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [freshClosure?.blocks]
  )

  // Level 2: accepted member bodies overlaid onto the accepted base.
  // The registry answers with a stable map while the accepted member bodies
  // are unchanged, so this level runs only when a member body (or the roster)
  // can actually change the snapshot: a content-only delta that stays outside
  // the accepted roster never produces a new snapshot reference.
  const memberOverlay = useMemo(
    () => getComposedOverlayBlocks(routeKey, acceptedMemberBlockIds),
    // overlayVersion is a real input: it decides when the registry is re-asked
    // (same cadence as the streaming mirror, no new timer). The registry itself
    // keeps the previous map when the accepted member bodies did not change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [routeKey, acceptedMemberBlockIds, overlayVersion]
  )

  const blockSnapshot = useMemo(() => {
    if (!acceptedBase) {
      // Pending: no snapshot from the ordinary store. The shared derivation
      // defaults a missing snapshot to an empty Map; pending lists are empty
      // so no consumer reads through it.
      return undefined
    }
    if (memberOverlay.size === 0) return acceptedBase
    // Overlay values are frozen execution-internal refs: the composed map
    // holds them read-only and never writes them back anywhere. A member the
    // accepted base does not carry contributes nothing, so an equal copy is
    // never built (the accepted base identity is kept instead).
    let composed: Map<string, Readonly<MessageBlock>> | null = null
    for (const [blockId, block] of memberOverlay) {
      if (acceptedBase.has(blockId)) {
        composed ??= new Map(acceptedBase)
        composed.set(blockId, block)
      }
    }
    return composed ?? acceptedBase
  }, [acceptedBase, memberOverlay])

  const sharedContextInfo = useMemo(
    () => ({
      ...resolveSharedContextInfo(topicMessages, assistant, topicId, freshClosure as never, branchId, blockSnapshot),
      // Additive presentation signal only: existing count/divider/anchor
      // fields and their consumers stay exactly as they were.
      closureDetermined
    }),
    [topicMessages, assistant, topicId, freshClosure, branchId, blockSnapshot, closureDetermined]
  )

  // Terminal handoff: a newly accepted closure retires retained execution
  // overlays only via its own read receipt (exact response object → witness
  // captured when that read was issued). Witness-less, stale, failed, or
  // other-route reads retain. Still an effect — never during render.
  useEffect(() => {
    if (freshClosure) {
      tryHandoffAfterClosure(topicId, route, freshClosure as never, getClosureReadReceipt(freshClosure) ?? null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [freshClosure])

  return { sharedContextInfo }
}

/** Loaded topic messages for the presentation input (stable empty identity while non-resident). */
export function usePresentationTopicMessages(topicId: string): Message[] {
  const loaded = useLoadedTopicMessages(topicId)
  return useMemo(() => (loaded ?? []) as Message[], [loaded])
}
