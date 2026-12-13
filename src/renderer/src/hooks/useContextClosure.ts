import {
  bumpAndInvalidate,
  closureKeyForRoute,
  computeClosureFingerprint,
  enforceContextClosureRetention,
  ensureClosureGeneration,
  getClosureLoadGeneration,
  getClosureSemanticToken,
  getFreshValidatedClosure,
  getGlobalBlockGeneration,
  isValidContextClosureResponse,
  setCachedContextClosureWithFingerprint,
  subscribeClosureInvalidations
} from '@renderer/services/contextClosure'
import { dbService } from '@renderer/services/db'
import { bindClosureReadReceipt, captureClosureReadReceipt } from '@renderer/services/executionOverlayReadReceipt'
import { captureDeletionGeneration, isDeletionStale } from '@renderer/services/topicDeletionInvalidation'
import store from '@renderer/store'
import type { FetchContextClosureRequest, FetchContextClosureResponse } from '@shared/chatDb'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'

/**
 * Bound reactive semantic signal for a route (viewport-independent).
 *
 * Subscribes to the ephemeral closure-invalidation emitter; snapshot is the
 * per-route `routeGen:globalGen` token so unrelated topics/routes bail out
 * without re-render (no cross-route leak). Read-only hydrations never bump,
 * so they never notify (no hydration loop). Single subscription per hook
 * instance, cleaned by `useSyncExternalStore` on unmount/route change (no
 * leaking listeners). Safe to call before any mutation: pre-mount bumps are
 * already reflected in generation maps, so the first snapshot observes them.
 */
export function useClosureSemanticSignal(topicId: string, branchId?: string | null): string {
  const route = typeof branchId === 'string' && branchId.length > 0 ? branchId : null
  return useSyncExternalStore(subscribeClosureInvalidations, () => getClosureSemanticToken(topicId, route))
}

/**
 * Per-topic context closure cache hook (R-06).
 *
 * UI acceptance distinction (root regression correction):
 * - The hook holds the atomically ACCEPTED complete-route projection.
 *   For the SAME topic/route/anchor, ordinary streamed text/status updates
 *   and ongoing refresh NEVER clear the last accepted counts/boundary —
 *   the accepted projection is retained while a background revalidation
 *   runs, and the full authoritative result replaces it in one coherent
 *   commit when it arrives.
 * - The full request-cache freshness (per-route generation + global epoch +
 *   deletion generation, via `getFreshValidatedClosure`) stays STRICT and
 *   unchanged: every genuine mutation still invalidates the cache and every
 *   in-flight publication is still guarded. UI retention and cache freshness
 *   are deliberately NOT one boolean.
 * - Identity fail-closed: topic/route/anchor change clears the accepted
 *   projection immediately (no previous-route counts/divider). An invalid
 *   authoritative response for the current identity also clears (fail-closed);
 *   a transient read error retains (will retry on the next signal).
 * - Cold/new route with no accepted projection uses the existing pending
 *   path (null closure → authority-pending in the shared projection); no new
 *   visible placeholder state is introduced.
 *
 * Content-advance acceptance (cold-race fix): a same-block streaming content
 * mirror advances ONLY the content revision. Structural guards (generation /
 * global / deletion / identity / anchor) decide acceptance; the authoritative
 * structure is still accepted and cached (so a cold route never stays
 * authority-pending). Response block bodies are never written into the
 * ordinary `messageBlocks` store — UI bodies come from the closure snapshot
 * composed with the execution-owned overlay, so a stale response body can
 * never overwrite a newer live delta. No extra fetch, no retry loop: the
 * content revision is not an invalidation signal.
 *
 * Viewport-independent: full-route authoritative counts/anchor/boundary are
 * independent of the currently loaded viewport. Pure latest/around/load-more
 * reads never invalidate semantic context and never reject a valid closure
 * because viewport membership changes.
 *
 * - Dedicated per-route closure cache, separate from viewport MessageWindow.
 * - Async load on route activation after anchor establishment (anchorGroupKey required).
 * - Same-route + same-anchor + same-generation validated at ACCEPT time;
 *   stale/in-flight discarded via the existing async guards.
 * - Semantic freshness via per-route generation (bumped ONLY by genuine
 *   message/block mutations; read-only window/closure hydrations are exempt
 *   via `meta.closureReadOnly`) plus global block epoch for uncached
 *   in-flight races and deletion generation for hard deletion. No viewport
 *   fingerprint gate, no viewport-newest gate.
 * - Staged publication re-reads generation/global/deletion immediately before
 *   the cache publication; discards on mismatch so stale responses cannot
 *   overwrite newer structural state. No ordinary-block writes at any stage.
 * - No separate persistence, no viewport expansion, no contextCount bound.
 */
export function useContextClosure(topicId: string, anchorGroupKey: string | null, branchId?: string | null) {
  const route = typeof branchId === 'string' && branchId.length > 0 ? branchId : null
  // Lifecycle trigger (viewport-independent): identity (topic/route/anchor)
  // plus the reactive semantic token below. Loaded-viewport membership is
  // NOT subscribed and never re-triggers this effect: pure page growth hits
  // the fresh-cache path (zero IPC already) and genuine mutations always bump
  // the semantic token, so no viewport re-check is needed for correctness.
  const semanticSignal = useClosureSemanticSignal(topicId, route)
  const [closure, setClosure] = useState<FetchContextClosureResponse | null>(null)
  const [loading, setLoading] = useState(false)
  // Explicit authority-determined state. `loading === false` alone cannot
  // distinguish "not started yet" from "authority answered no divider"; this
  // flag is the single signal consumers may use to treat the boundary as final.
  // It stays true for a retained accepted projection while a same-identity
  // background revalidation runs (the answer is already known), and only a
  // cold miss / identity change with no accepted answer leaves it false.
  const [determined, setDetermined] = useState(false)
  const seqRef = useRef(0)
  const topicRef = useRef(topicId)
  const anchorRef = useRef(anchorGroupKey)
  const routeRef = useRef<string | null>(route)
  // Accepted identity: the exact route key + anchor the current `closure`
  // was accepted for. Retained projection is valid ONLY for this identity;
  // any prop identity change fail-closes (no cross-route leak).
  const acceptedKeyRef = useRef<string | null>(null)
  const acceptedAnchorRef = useRef<string | null>(null)
  // Mirror of `closure` for identity checks inside the fetch effect without
  // adding `closure` as a dep (avoids accept-loop refetch).
  const closureRef = useRef<FetchContextClosureResponse | null>(null)

  const acceptClosure = (next: FetchContextClosureResponse | null, key: string, anchor: string | null) => {
    closureRef.current = next
    acceptedKeyRef.current = next ? key : null
    acceptedAnchorRef.current = next ? anchor : null
    // Preserve reference stability: same cache object → no state churn, so
    // downstream token-estimate debounce does not restart spuriously.
    setClosure((prev) => (prev === next ? prev : next))
  }

  // Keep refs updated for stale checks inside async
  useEffect(() => {
    topicRef.current = topicId
    anchorRef.current = anchorGroupKey
    routeRef.current = route
  }, [topicId, anchorGroupKey, route])

  // B-09: active-route-only retention — on activation, atomically prune inactive closures/fingerprints/generations
  useEffect(() => {
    if (!topicId) return
    enforceContextClosureRetention(topicId, route)
  }, [topicId, route])

  // Load or reuse closure: accept fresh cache immediately; otherwise retain
  // the accepted projection while a background fetch revalidates.
  useEffect(() => {
    if (topicId) {
      enforceContextClosureRetention(topicId, route)
    }
    if (!topicId || !anchorGroupKey) {
      // Legal accept-null (no topic, or anchorless route): authority has
      // answered "no divider" by definition, not failed to start.
      acceptClosure(null, closureKeyForRoute(topicId, route), anchorGroupKey)
      setLoading(false)
      setDetermined(true)
      return
    }
    const currentKey = closureKeyForRoute(topicId, route)
    // Identity fail-closed: a retained projection for a different route key
    // or anchor must never display (no previous-route counts/divider).
    const retained = closureRef.current
    if (
      retained !== null &&
      (retained.closure.topicId !== topicId ||
        retained.closure.anchorGroupKey !== anchorGroupKey ||
        acceptedKeyRef.current !== currentKey)
    ) {
      // Identity fail-closed: no authoritative answer exists for this new
      // identity until the fetch below commits (or answers null).
      acceptClosure(null, currentKey, anchorGroupKey)
      setDetermined(false)
    }
    // Register route generation at read/fetch start so a bare-topic
    // mutation during an uncached branch fetch still bumps this route
    // (init-only, never invalidates). getFreshValidatedClosure also ensures.
    ensureClosureGeneration(topicId, route)
    // Centralized freshness-gated cache read (STRICT, unchanged): structural +
    // route/anchor + generation. Used ONLY to decide accept-vs-background-
    // fetch here — never to clear the accepted UI projection.
    const fresh = getFreshValidatedClosure(topicId, anchorGroupKey, undefined, route)
    if (fresh) {
      // Atomic commit of the latest authoritative result. Same reference →
      // no churn (see acceptClosure). Structurally new results replace the
      // retained projection in one coherent commit when they arrive.
      acceptClosure(fresh, currentKey, anchorGroupKey)
      setLoading(false)
      setDetermined(true)
      return
    }
    // No fresh cache (cold miss or strict-generation invalidation by a
    // genuine mutation): RETAIN the accepted projection while revalidating
    // in the background. Ordinary streamed text/status updates therefore
    // never blank counts/boundary/divider. Cold routes (no accepted) stay
    // null → the shared projection renders the minimal initial pending
    // guard (no placeholder, no recurring visible state).
    // Need to fetch
    const seq = ++seqRef.current
    const request: FetchContextClosureRequest = { topicId, branchId: route, anchorGroupKey }
    // Capture semantic freshness signals at fetch start for the in-flight
    // publication guard (covers uncached topics with active fetches and hard-deletion).
    const generationAtFetch = getClosureLoadGeneration(topicId, route)
    const globalAtFetch = getGlobalBlockGeneration()
    const deletionGenAtFetch = captureDeletionGeneration(topicId)
    // Read receipt: capture synchronously before the read dispatch (no await
    // between) so terminals acked while this read is in flight stay excluded.
    const readReceipt = captureClosureReadReceipt(topicId, route)
    setLoading(true)
    if (closureRef.current === null) setDetermined(false)
    void (async () => {
      try {
        const response = await dbService.fetchContextClosure(request)
        // Deletion generation stale discard before validation — hard deletion invalidates before publication
        if (isDeletionStale(topicId, deletionGenAtFetch)) return
        // Fail-closed validation together with block/message refs. An invalid
        // authoritative response for the CURRENT identity clears the retained
        // projection (invalid/deleted anchor must not display previous counts).
        if (!isValidContextClosureResponse(request, response)) {
          if (
            seq === seqRef.current &&
            topicRef.current === topicId &&
            anchorRef.current === anchorGroupKey &&
            routeRef.current === route
          ) {
            acceptClosure(null, currentKey, anchorGroupKey)
            // An authoritative invalid response is a determined null answer,
            // not an unanswered fetch.
            setDetermined(true)
          }
          return
        }
        // Stale/in-flight discard: topic/route or anchor moved, or seq superseded
        if (seq !== seqRef.current) return
        if (topicRef.current !== topicId || anchorRef.current !== anchorGroupKey || routeRef.current !== route) return
        // Same-generation check via current store anchor (still same) — route-keyed.
        const state = store.getState()
        const asst = state.assistants.assistants.find((a) => a.topics.some((t) => t.id === topicId))
        const routeKey = typeof route === 'string' && route.length > 0 ? `${topicId}:${route}` : topicId
        const currentAnchor = asst?.settings?.contextWindowAnchor?.[routeKey]?.groupKey ?? null
        if (currentAnchor !== anchorGroupKey) return

        // Structural freshness immediately before staged publication (covers
        // mutations during fetch). Same-block streaming content deltas are NOT
        // structural: they advance only the content revision (consumed by the
        // execution overlay), so the authoritative structure stays valid and
        // is accepted — a stale response body is never written into the
        // ordinary store. Re-read once more immediately before the cache
        // publication to guard against races.
        const curGenNow2 = getClosureLoadGeneration(topicId, route)
        if (curGenNow2 !== generationAtFetch) return
        if (getGlobalBlockGeneration() !== globalAtFetch) return
        if (isDeletionStale(topicId, deletionGenAtFetch)) return
        // Cache publication stores snapshot of generation at fetch start (which equals current).
        // Stored fingerprint is closure-derived (authority), never viewport-derived.
        const closureFp = computeClosureFingerprint(response.messages as any)
        // Pair this exact response with its read witness before publication:
        // cache + accept carry the same object, so a later cache hit keeps
        // its original read's receipt. Failed/invalid reads return above and
        // are never bound, so they can never retire an overlay.
        bindClosureReadReceipt(response, readReceipt)
        setCachedContextClosureWithFingerprint(topicId, response, closureFp, route)
        if (
          seq === seqRef.current &&
          topicRef.current === topicId &&
          anchorRef.current === anchorGroupKey &&
          routeRef.current === route
        ) {
          acceptClosure(response, currentKey, anchorGroupKey)
          setDetermined(true)
        }
      } catch {
        // Transient read failure: RETAIN the accepted projection (no blank
        // interim). The next semantic signal retries (page growth alone does
        // not: the fresh-cache path already covers it with zero IPC). Only an
        // authoritative invalid response (above) fail-closes to null.
      } finally {
        if (seq === seqRef.current) setLoading(false)
      }
    })()
    // Effect deps are identity (topic/route/anchor) plus the reactive
    // semantic token only. Fingerprint/newest intentionally play no role in
    // freshness, and loaded-viewport membership is not subscribed at all:
    // semanticSignal is the background-refresh trigger for genuine mutations
    // (length-preserving or not) — it never clears the accepted projection.
  }, [topicId, anchorGroupKey, route, semanticSignal])

  // Identity-transition render guard: between a topic/route/anchor prop change
  // and the effect above clearing state, fail closed for that single render
  // so the previous route's counts/divider never leak one frame.
  const identityChanging =
    topicRef.current !== topicId || anchorRef.current !== anchorGroupKey || routeRef.current !== route
  const safeClosure = identityChanging ? null : closure

  return { closure: safeClosure, loading, determined: identityChanging ? false : determined }
}

/**
 * Invalidate closure cache for a topic (call after authoritative publication).
 * Bumps generation so in-flight publishes are discarded and future reads refetch.
 */
export function invalidateContextClosure(topicId: string, branchId?: string | null) {
  bumpAndInvalidate(topicId, branchId)
}
