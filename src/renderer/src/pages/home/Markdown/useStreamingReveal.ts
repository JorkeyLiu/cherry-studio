import { useCallback, useLayoutEffect, useRef } from 'react'

import type { RevealRegistry } from './revealRegistry'
import {
  advanceRevealCursor,
  createRevealCursorState,
  DEFAULT_REVEAL_TIMING,
  type GraphemeIndex,
  graphemeOffset,
  noteRevealTarget,
  type RevealCursorState
} from './revealStream'

interface UseStreamingRevealOptions {
  /**
   * Latest fully parsed document snapshot, or `null` while no partial reveal is
   * active. A null index is never materialized: static/completed content is
   * revealed in full without grapheme segmentation.
   */
  index: GraphemeIndex | null
  /** Mutated (not re-rendered) by every animation frame. */
  registry: RevealRegistry
  /** Streaming status from the message block. */
  active: boolean
  /** Changes only on exact/terminal transitions that must reveal everything. */
  resetKey: string
}

interface PendingFrame {
  id: number | ReturnType<typeof setTimeout>
  raf: boolean
}

const FALLBACK_FRAME_MS = 16

/**
 * Drives visible progress with one frame loop. No React state is updated here:
 * each frame only projects the latest grapheme boundary onto text nodes that
 * were already rendered by the bounded full-document parse.
 */
export function useStreamingReveal({ active, index, registry, resetKey }: UseStreamingRevealOptions): void {
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

  // `useRef` has no lazy initializer: keep null until the first render and
  // create the cursor state exactly once, before any effect can read it.
  const stateRef = useRef<RevealCursorState | null>(null)
  if (stateRef.current === null) stateRef.current = createRevealCursorState(index?.length ?? 0, now())
  const activeRef = useRef(active)
  const wasActiveRef = useRef(active)
  const indexRef = useRef<GraphemeIndex | null>(index)
  const registryRef = useRef(registry)
  const reducedMotionRef = useRef(false)
  const mediaRef = useRef<MediaQueryList | null>(null)
  const frameRef = useRef<PendingFrame | null>(null)
  const scheduleRef = useRef<() => void>(() => {})
  const resetKeyRef = useRef(resetKey)

  activeRef.current = active
  if (index) indexRef.current = index
  registryRef.current = registry

  const cancelFrame = useCallback(() => {
    const pending = frameRef.current
    if (!pending) return
    frameRef.current = null
    if (pending.raf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pending.id as number)
    } else if (!pending.raf) {
      clearTimeout(pending.id as ReturnType<typeof setTimeout>)
    }
  }, [])

  const revealAllNow = useCallback(() => {
    cancelFrame()
    const state = stateRef.current
    if (!state) return
    stateRef.current = { ...state, cursor: state.target, lastFrameAt: now() }
    registryRef.current.revealAll()
  }, [cancelFrame])

  const runFrame = useCallback(() => {
    frameRef.current = null
    const state = stateRef.current
    if (!state) return
    const frameNow = now()
    const immediate = !activeRef.current || isHidden() || reducedMotionRef.current
    if (immediate) {
      // Revealing everything needs no index, and a stale frame must never
      // project an old snapshot over the terminal/hidden state.
      stateRef.current = { ...state, cursor: state.target, lastFrameAt: frameNow }
      registryRef.current.revealAll()
      return
    }
    const index = indexRef.current
    if (!index) return
    const advanced = advanceRevealCursor(state, frameNow, DEFAULT_REVEAL_TIMING)
    stateRef.current = advanced.state
    registryRef.current.project(graphemeOffset(index, advanced.state.cursor))
    if (advanced.state.cursor < advanced.state.target) {
      scheduleRef.current()
    }
  }, [])

  const scheduleFrame = useCallback(() => {
    if (frameRef.current || !activeRef.current) return
    const state = stateRef.current
    if (!state || state.cursor >= state.target) return
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(() => runFrame())
      frameRef.current = { id, raf: true }
      return
    }
    const id = setTimeout(() => runFrame(), FALLBACK_FRAME_MS)
    frameRef.current = { id, raf: false }
  }, [runFrame])
  scheduleRef.current = scheduleFrame

  const syncVisibility = useCallback(() => {
    if (isHidden()) {
      revealAllNow()
      return
    }
    // A returning page never resumes from an old cursor: the latest visible
    // snapshot is fully revealed and any new target starts from that boundary.
    stateRef.current = createRevealCursorState(indexRef.current?.length ?? 0, now())
    cancelFrame()
    registryRef.current.revealAll()
  }, [cancelFrame, revealAllNow])

  const syncReducedMotion = useCallback(() => {
    reducedMotionRef.current = !!mediaRef.current?.matches
    if (reducedMotionRef.current) {
      revealAllNow()
      return
    }
    if (activeRef.current && stateRef.current && stateRef.current.cursor < stateRef.current.target) {
      scheduleRef.current()
    }
  }, [revealAllNow])

  useLayoutEffect(() => {
    const media =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    mediaRef.current = media
    reducedMotionRef.current = !!media?.matches
    if (media) {
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', syncReducedMotion)
      } else {
        media.addListener(syncReducedMotion)
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', syncVisibility)
    }
    if (reducedMotionRef.current || isHidden()) revealAllNow()

    return () => {
      if (media) {
        if (typeof media.removeEventListener === 'function') {
          media.removeEventListener('change', syncReducedMotion)
        } else {
          media.removeListener(syncReducedMotion)
        }
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', syncVisibility)
      }
      cancelFrame()
      registryRef.current.clear()
    }
  }, [cancelFrame, revealAllNow, syncReducedMotion, syncVisibility])

  useLayoutEffect(() => {
    const state = stateRef.current
    if (!state) return
    const wasActive = wasActiveRef.current
    wasActiveRef.current = active
    if (resetKeyRef.current !== resetKey) {
      resetKeyRef.current = resetKey
      stateRef.current = createRevealCursorState(index?.length ?? 0, now())
      revealAllNow()
      return
    }
    if (!index) {
      // Static/completed content: reveal in full and never build an index.
      if (!active || isHidden() || reducedMotionRef.current) revealAllNow()
      return
    }
    const latest = index.length
    if (active && !wasActive) {
      // Resume: content already on screen stays visible; only the tail growing
      // after this point animates.
      stateRef.current = createRevealCursorState(latest, now())
      registry.project(graphemeOffset(index, latest))
      return
    }

    stateRef.current = noteRevealTarget(state, latest, now())
    if (!active || isHidden() || reducedMotionRef.current) {
      revealAllNow()
      return
    }
    registry.project(graphemeOffset(index, stateRef.current.cursor))
    scheduleFrame()
  }, [active, index, registry, resetKey, revealAllNow, scheduleFrame])
}
