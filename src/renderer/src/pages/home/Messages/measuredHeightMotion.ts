/**
 * Reusable DOM-measured height control.
 *
 * One controller owns the inline height of ONE frame element. It measures a
 * separate inner content element (never the clipped frame itself, so there is
 * no measurement feedback loop) and drives the frame through the single
 * generic `heightMotionDriver`. All consumers — deliberate fold-style
 * expansion and passive streaming growth — share that one frame clock; no
 * second scheduler, no per-frame React state, no perpetual RAF.
 *
 * Every height write is settled synchronously through the caller's
 * `onSettledLayout` (the message list's existing keeper hold). Cancellation,
 * reduced motion, hidden pages, pauses and unmount all converge on `settle()`:
 * cancel the pending frame, return the frame to natural `height: auto`, and
 * settle once so no clipped intermediate geometry survives.
 */
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import {
  DEFAULT_HEIGHT_MOTION_MS,
  type HeightMotionHandle,
  type HeightMotionOptions,
  type HeightMotionScheduler,
  heightSpaceEasing,
  runHeightMotion
} from './heightMotionDriver'

/** Brisk live-retargetable growth window (deliberate fold gestures keep 200ms). */
export const BRISK_HEIGHT_MOTION_MS = 140
/** Ignore sub-pixel layout noise so a rewrap does not start a motion. */
export const HEIGHT_MOTION_EPSILON_PX = 0.5
/**
 * Fixed-target completion tolerance: when the true settled height lands
 * within this of the fixed expand target, the episode settles with no
 * correction motion.
 */
export const FIXED_TARGET_SETTLE_EPSILON_PX = 8
/**
 * Outside the settle epsilon, a delta below this snaps straight to the true
 * height instead of animating; larger deltas get one correction tween.
 */
export const FIXED_TARGET_CORRECTION_SNAP_PX = 16
/** Correction window as a fraction of the fold window (120ms of the 200ms default). */
export const FIXED_TARGET_CORRECTION_DURATION_RATIO = 0.6

export interface MeasuredHeightResizeObserver {
  observe: (target: Element) => void
  disconnect: () => void
}

export type ResizeObserverFactory = (callback: () => void) => MeasuredHeightResizeObserver | null

const resolveResizeObserverFactory = (override?: ResizeObserverFactory): ResizeObserverFactory | null => {
  if (override) return override
  try {
    if (typeof ResizeObserver === 'function') {
      return (callback) => {
        const observer = new ResizeObserver(() => callback())
        return { observe: (target) => observer.observe(target), disconnect: () => observer.disconnect() }
      }
    }
  } catch {}
  return null
}

const readHeight = (element: HTMLElement | null): number => {
  if (!element) return 0
  try {
    const rect = element.getBoundingClientRect()
    return Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 0
  } catch {
    return 0
  }
}

const readWidth = (element: HTMLElement | null): number => {
  if (!element) return 0
  try {
    const rect = element.getBoundingClientRect()
    return Number.isFinite(rect.width) ? rect.width : -1
  } catch {
    return -1
  }
}

/** What to do with the owned inline height once the endpoint landed. */
export type HeightMotionFinishMode = 'auto' | 'keep'

export interface MeasuredHeightMotionOptions {
  /** The single element whose inline height this controller owns. */
  frame: HTMLElement | null
  /** The measured inner node; always laid out at its natural height. */
  content: HTMLElement | null
  /** Settles the existing keeper synchronously after every height write. */
  onSettledLayout?: () => void
  /** Defaults to the deliberate 200ms fold window. */
  durationMs?: number
  easing?: (progress: number) => number
  scheduler?: HeightMotionScheduler
  /** Injectable for deterministic RO-cleanup tests. */
  resizeObserverFactory?: ResizeObserverFactory
}

export interface MeasuredHeightMotionController {
  /** Natural inner content height, or 0 when unmeasurable. */
  measure: () => number
  /** Interrupt the current motion and animate to a freshly measured target. */
  animateMeasured: (fromPx: number, finishMode?: HeightMotionFinishMode) => Promise<void>
  /** Interrupt the current motion and animate to an explicit endpoint. */
  animateTo: (targetPx: number, fromPx?: number, finishMode?: HeightMotionFinishMode) => Promise<void>
  /**
   * Fixed-target expand: animate from `fromPx` to a caller-fixed endpoint
   * over the full fold window (`finishMode` applies at the endpoint), then,
   * once the caller signals chunk completion via {@link FixedTargetCorrection},
   * correct any estimator error in one short motion. The returned promise
   * resolves only after the correction has landed (or when the caller never
   * completes it, after the initial tween lands) so collapse can cancel both.
   */
  animateToFixedTarget: (
    fixedTargetPx: number,
    fromPx: number | undefined,
    finishMode?: HeightMotionFinishMode
  ) => Promise<void>
  /** True while the fixed-target episode owns the frame (initial or correction). */
  isFixedTargetEpisodeActive: () => boolean
  /**
   * Signal that chunked mounting finished: once the initial tween has also
   * landed, correct the estimator error (settle / snap / short tween).
   */
  completeFixedTarget: () => void
  /** Apply an endpoint in the SAME pass (no frame clock): reduced-motion and
   * baseline/snap paths. `keep` writes an explicit height, `auto` clears it. */
  applyImmediate: (targetPx: number, finishMode?: HeightMotionFinishMode) => void
  /** Cancel + clear inline height + settle once. Safe on every state change. */
  settle: () => void
  /** Observe only the content node; never the clipped frame. */
  startObserving: (onResize: (height: number, width: number) => void) => void
  stopObserving: () => void
  dispose: () => void
}

export function createMeasuredHeightMotion(options: MeasuredHeightMotionOptions): MeasuredHeightMotionController {
  const { frame, content, onSettledLayout } = options
  const durationMs = options.durationMs ?? DEFAULT_HEIGHT_MOTION_MS
  const easing = options.easing ?? heightSpaceEasing
  const observerFactory = resolveResizeObserverFactory(options.resizeObserverFactory)
  let handle: HeightMotionHandle | null = null
  let observer: MeasuredHeightResizeObserver | null = null

  const settleKeeper = (): void => {
    try {
      onSettledLayout?.()
    } catch {}
  }
  const clearHeight = (): void => {
    if (frame && frame.style.height !== '') {
      frame.style.height = ''
      settleKeeper()
    }
  }
  /** Own the height at an explicit value or release it to natural `auto`. */
  const ownHeight = (px: number, finishMode: HeightMotionFinishMode): void => {
    if (finishMode === 'auto') {
      clearHeight()
      return
    }
    if (frame) {
      const value = `${Math.max(0, px)}px`
      if (frame.style.height !== value) {
        frame.style.height = value
        settleKeeper()
      }
    }
  }
  const cancelHandle = (): void => {
    if (handle) {
      handle.cancel()
      handle = null
    }
  }
  // A pending fixed-target episode: superseding/cancelling drops it without
  // resolving (same never-resolves-after-cancel contract as the driver).
  let fixedEpisode: {
    targetPx: number
    finishMode: HeightMotionFinishMode
    initialLanded: boolean
    completed: boolean
    resolve: () => void
    promise: Promise<void>
  } | null = null
  const cancelFixedEpisode = (): void => {
    fixedEpisode = null
  }
  const cancel = (): void => {
    cancelFixedEpisode()
    cancelHandle()
  }
  const measure = (): number => readHeight(content)

  const runTween = (
    from: number,
    targetPx: number,
    tweenDurationMs: number,
    finishMode: HeightMotionFinishMode
  ): Promise<void> => {
    cancelHandle()
    if (from === targetPx) {
      ownHeight(targetPx, finishMode)
      return Promise.resolve()
    }
    const driverOptions: HeightMotionOptions = {
      durationMs: tweenDurationMs,
      easing,
      scheduler: options.scheduler,
      onSettledLayout: settleKeeper
    }
    const running = runHeightMotion(frame, from, targetPx, driverOptions)
    handle = running
    // A cancelled (superseded) motion never resolves, so this only runs for
    // the one that actually landed its exact endpoint. Callers that own a
    // presence lifecycle await this promise; no timer or second clock exists.
    return running.finished.then(() => {
      if (handle !== running) return
      handle = null
      ownHeight(targetPx, finishMode)
    })
  }

  const animateTo = (targetPx: number, fromPx?: number, finishMode: HeightMotionFinishMode = 'auto'): Promise<void> => {
    cancelFixedEpisode()
    cancelHandle()
    if (!frame || !Number.isFinite(targetPx) || targetPx < 0 || !Number.isFinite(fromPx ?? 0)) {
      settleKeeper()
      return Promise.resolve()
    }
    const from = fromPx ?? readHeight(frame)
    if (!Number.isFinite(from) || from < 0) {
      settleKeeper()
      return Promise.resolve()
    }
    return runTween(from, targetPx, durationMs, finishMode)
  }

  const finishFixedEpisode = (episode: NonNullable<typeof fixedEpisode>, land: () => void): void => {
    if (fixedEpisode === episode) fixedEpisode = null
    land()
    episode.resolve()
  }

  const maybeCorrectFixedEpisode = (episode: NonNullable<typeof fixedEpisode>): void => {
    if (fixedEpisode !== episode || !episode.initialLanded || !episode.completed) return
    const trueHeight = measure()
    if (!Number.isFinite(trueHeight) || trueHeight < 0) {
      finishFixedEpisode(episode, () => ownHeight(episode.targetPx, episode.finishMode))
      return
    }
    const delta = trueHeight - episode.targetPx
    if (Math.abs(delta) <= FIXED_TARGET_SETTLE_EPSILON_PX) {
      finishFixedEpisode(episode, () => ownHeight(episode.targetPx, episode.finishMode))
      return
    }
    if (Math.abs(delta) < FIXED_TARGET_CORRECTION_SNAP_PX) {
      finishFixedEpisode(episode, () => ownHeight(trueHeight, episode.finishMode))
      return
    }
    const from = readHeight(frame)
    const correctionDurationMs = durationMs * FIXED_TARGET_CORRECTION_DURATION_RATIO
    void runTween(from, trueHeight, correctionDurationMs, episode.finishMode).then(() => {
      if (fixedEpisode !== episode) return
      finishFixedEpisode(episode, () => undefined)
    })
  }

  const animateToFixedTarget = (
    fixedTargetPx: number,
    fromPx: number | undefined,
    finishMode: HeightMotionFinishMode = 'auto'
  ): Promise<void> => {
    cancelFixedEpisode()
    cancelHandle()
    if (!frame || !Number.isFinite(fixedTargetPx) || fixedTargetPx < 0 || !Number.isFinite(fromPx ?? 0)) {
      settleKeeper()
      return Promise.resolve()
    }
    const from = fromPx ?? readHeight(frame)
    if (!Number.isFinite(from) || from < 0) {
      settleKeeper()
      return Promise.resolve()
    }
    let resolveEpisode: () => void = () => undefined
    const promise = new Promise<void>((resolve) => {
      resolveEpisode = resolve
    })
    const episode = {
      targetPx: fixedTargetPx,
      finishMode,
      initialLanded: false,
      completed: false,
      resolve: resolveEpisode,
      promise
    }
    fixedEpisode = episode
    // 'keep' for the initial tween: the frame must hold the fixed endpoint
    // even while chunked content is still short of it (finishMode lands only
    // after the completion correction settles).
    void runTween(from, fixedTargetPx, durationMs, 'keep').then(() => {
      if (fixedEpisode !== episode) return
      episode.initialLanded = true
      if (episode.completed) {
        maybeCorrectFixedEpisode(episode)
      }
    })
    return promise
  }

  return {
    measure,
    animateMeasured: (fromPx, finishMode = 'auto') => animateTo(measure(), fromPx, finishMode),
    animateTo,
    animateToFixedTarget,
    isFixedTargetEpisodeActive: () => fixedEpisode !== null,
    completeFixedTarget: () => {
      if (!fixedEpisode) return
      fixedEpisode.completed = true
      maybeCorrectFixedEpisode(fixedEpisode)
    },
    applyImmediate: (targetPx, finishMode = 'auto') => {
      cancel()
      if (!Number.isFinite(targetPx) || targetPx < 0) {
        settleKeeper()
        return
      }
      ownHeight(targetPx, finishMode)
    },
    settle: () => {
      cancel()
      clearHeight()
    },
    startObserving: (onResize) => {
      observer?.disconnect()
      observer = null
      if (!observerFactory || !content) return
      const created = observerFactory(() => {
        if (!content || !content.isConnected) return
        onResize(readHeight(content), readWidth(content))
      })
      if (!created) return
      observer = created
      try {
        created.observe(content)
      } catch {
        observer?.disconnect()
        observer = null
      }
    },
    stopObserving: () => {
      observer?.disconnect()
      observer = null
    },
    dispose: () => {
      cancel()
      observer?.disconnect()
      observer = null
      clearHeight()
    }
  }
}

/**
 * Frame-clock availability, including the reduced-motion contract. A missing
 * matchMedia means "no recorded preference" (real Electron always has one);
 * no rAF (jsdom) settles in the same pre-paint pass instead of animating.
 */
export function detectHeightMotionAvailable(): boolean {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false
    if (typeof window.requestAnimationFrame !== 'function') return false
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return false
    }
    return true
  } catch {
    return false
  }
}

export function useHeightMotionAvailable(): boolean {
  const [available, setAvailable] = useState(detectHeightMotionAvailable)
  useEffect(() => {
    const sync = (): void => setAvailable(detectHeightMotionAvailable())
    sync()
    let media: MediaQueryList | null = null
    try {
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        media = window.matchMedia('(prefers-reduced-motion: reduce)')
        if (typeof media.addEventListener === 'function') media.addEventListener('change', sync)
        else media.addListener(sync)
      }
    } catch {}
    return () => {
      try {
        if (media) {
          if (typeof media.removeEventListener === 'function') media.removeEventListener('change', sync)
          else media.removeListener(sync)
        }
      } catch {}
    }
  }, [])
  return available
}

export interface UseMeasuredExpansionOptions {
  expanded: boolean
  frameRef: RefObject<HTMLElement | null>
  contentRef: RefObject<HTMLElement | null>
  /**
   * Identity of the mounted content surface inside the one open frame. A change
   * while the frame stays open (e.g. streaming body -> collapsed preview) is a
   * single height episode from the frame's LIVE height to the newly measured
   * endpoint, never a close to zero followed by a second grow-in.
   */
  contentKey?: string | null
  onSettledLayout?: () => void
  durationMs?: number
  easing?: (progress: number) => number
  scheduler?: HeightMotionScheduler
  /** Called once when a deliberate fold motion actually lands; cancellations never call it. */
  onFoldSettled?: (expanded: boolean) => void
  /** Let natural content growth retarget the SAME owned frame (no inner height owner). */
  observeContentGrowth?: boolean
  /**
   * Fixed expand endpoint (completed chunked mount): on the expand edge the
   * frame tweens over the fold window to this exact height and ignores
   * content-growth retargets while `chunkingInProgress`. When chunking
   * completes, the true settled height is re-measured and any estimator
   * error beyond the settle epsilon is corrected in one short motion.
   */
  fixedTargetPx?: number | null
  /**
   * Live mirror of {@link fixedTargetPx} written by the caller's measuring
   * layout effect in the same commit as the expand edge (a render prop
   * cannot see a layout-measured value until the next commit). The expand
   * edge prefers this ref over the prop when present.
   */
  fixedTargetRef?: RefObject<number | null>
  /** True while chunked segments are still appending under a fixed target. */
  chunkingInProgress?: boolean
  /** Injectable for deterministic growth-observer tests. */
  resizeObserverFactory?: ResizeObserverFactory
}

/**
 * Deliberate fold-style expansion for a mounted surface. The frame's inline
 * height has exactly one owner: this controller. Initial mount applies the
 * settled state with no animation; rapid reversals continue from the live
 * mid-motion height; reduced motion applies the endpoint in the same pass.
 * `onFoldSettled` is driven by the driver's own completion promise, so a
 * consumer may keep outgoing content mounted for the whole close episode
 * without a second timer or clock.
 */
export function useMeasuredExpansion({
  expanded,
  frameRef,
  contentRef,
  contentKey = null,
  onSettledLayout,
  durationMs,
  easing,
  scheduler,
  onFoldSettled,
  observeContentGrowth = false,
  fixedTargetPx = null,
  fixedTargetRef,
  chunkingInProgress = false,
  resizeObserverFactory
}: UseMeasuredExpansionOptions): void {
  const controllerRef = useRef<MeasuredHeightMotionController | null>(null)
  const prevExpandedRef = useRef<boolean | null>(null)
  const prevContentKeyRef = useRef<string | null | undefined>(undefined)
  // Consumers may keep body children mounted through a close; a settled frame
  // reading `auto` still needs the last real height to continue from when the
  // children are gone. An explicit inline height mid-motion is authoritative.
  const lastExpandedHeightRef = useRef<number | null>(null)
  const settleRef = useRef(onSettledLayout)
  settleRef.current = onSettledLayout
  const foldSettledRef = useRef(onFoldSettled)
  foldSettledRef.current = onFoldSettled
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const observeGrowthRef = useRef(observeContentGrowth)
  observeGrowthRef.current = observeContentGrowth
  const fixedTargetPropRef = useRef(fixedTargetPx)
  fixedTargetPropRef.current = fixedTargetPx
  const chunkingRef = useRef(chunkingInProgress)
  chunkingRef.current = chunkingInProgress
  const observerRef = useRef<MeasuredHeightResizeObserver | null>(null)
  const growthBaselineRef = useRef<{ height: number; width: number } | null>(null)
  const prevChunkingRef = useRef(false)

  const stopGrowthObservation = useCallback((): void => {
    observerRef.current?.disconnect()
    observerRef.current = null
    growthBaselineRef.current = null
  }, [])

  const startGrowthObservation = useCallback(
    (controller: MeasuredHeightMotionController): void => {
      stopGrowthObservation()
      const content = contentRef.current
      if (!expandedRef.current || !observeGrowthRef.current || !content) return
      const factory = resolveResizeObserverFactory(resizeObserverFactory)
      if (!factory) return
      growthBaselineRef.current = { height: controller.measure(), width: readWidth(content) }
      const observer = factory(() => {
        if (!content.isConnected || !expandedRef.current || !observeGrowthRef.current) return
        // Fixed-target episode: appended segments must never retarget the
        // frame. Update the baseline silently so the correction measures
        // from the true settled height afterwards.
        if ((fixedTargetRef?.current ?? fixedTargetPropRef.current) !== null && chunkingRef.current) {
          growthBaselineRef.current = { height: readHeight(content), width: readWidth(content) }
          return
        }
        const height = readHeight(content)
        const width = readWidth(content)
        const baseline = growthBaselineRef.current
        if (!baseline) {
          growthBaselineRef.current = { height, width }
          return
        }
        if (width !== baseline.width) {
          // Route/editor width change: re-baseline without animating.
          growthBaselineRef.current = { height, width }
          controller.applyImmediate(height, 'keep')
          return
        }
        if (!(height > 0)) return
        const delta = height - baseline.height
        growthBaselineRef.current = { height, width }
        if (Math.abs(delta) < HEIGHT_MOTION_EPSILON_PX) return
        if (delta < 0) {
          controller.applyImmediate(height, 'keep')
          return
        }
        // Retarget from the frame's LIVE height; the same driver and the same
        // frame own this growth. No content text, parse cadence or React state.
        void controller.animateTo(height, undefined, 'keep')
      })
      if (!observer) return
      observerRef.current = observer
      try {
        observer.observe(content)
      } catch {
        observer.disconnect()
        observerRef.current = null
      }
    },
    [contentRef, resizeObserverFactory, stopGrowthObservation]
  )

  useLayoutEffect(() => {
    const frame = frameRef.current
    const content = contentRef.current
    if (!frame || !content) return
    if (!controllerRef.current) {
      controllerRef.current = createMeasuredHeightMotion({
        frame,
        content,
        durationMs,
        easing,
        scheduler,
        onSettledLayout: () => settleRef.current?.()
      })
    }
    const controller = controllerRef.current
    const available = detectHeightMotionAvailable()
    const finishMode: HeightMotionFinishMode = observeContentGrowth ? 'keep' : 'auto'
    // Chunking completion edge (fixed-target episodes only): signal the
    // controller so it corrects once the initial tween has landed.
    const chunkingCompletedNow = prevChunkingRef.current && !chunkingInProgress
    prevChunkingRef.current = chunkingInProgress
    if (expanded && chunkingCompletedNow && controller.isFixedTargetEpisodeActive()) {
      controller.completeFixedTarget()
    }
    if (expanded) {
      const natural = controller.measure()
      if (Number.isFinite(natural) && natural > 0) lastExpandedHeightRef.current = natural
    }

    if (prevExpandedRef.current === null) {
      prevExpandedRef.current = expanded
      prevContentKeyRef.current = contentKey
      // Settled first frame: no motion, no clipped flash. A streaming expanded
      // body keeps an explicit height so growth has a live endpoint to retarget.
      if (expanded && observeContentGrowth) {
        controller.applyImmediate(controller.measure(), 'keep')
        startGrowthObservation(controller)
      } else {
        frame.style.height = expanded ? '' : '0px'
      }
      return
    }
    if (prevExpandedRef.current === expanded) {
      if (prevContentKeyRef.current !== contentKey) {
        prevContentKeyRef.current = contentKey
        if (!expanded) {
          // The frame is already closed; the key only describes an unmounted
          // surface and has no height to drive.
          return
        }
        // Content-surface swap inside the one still-open frame (streaming body
        // -> collapsed preview, and back). This is a single episode from the
        // frame's live height to the newly measured endpoint: never a close to
        // zero followed by a second grow-in, and never an instant text jump.
        stopGrowthObservation()
        const from = readHeight(frame)
        const target = controller.measure()
        if (!available || !Number.isFinite(target) || target <= 0) {
          controller.applyImmediate(target, finishMode)
          return
        }
        void controller.animateMeasured(from, finishMode)
        if (observeContentGrowth) startGrowthObservation(controller)
        return
      }
      if (expanded && controller.isFixedTargetEpisodeActive()) {
        // Chunk appends re-render with the same expanded state: the fixed
        // tween (or a pending correction) owns the frame. Never settle it
        // away and never re-arm growth retargets while chunking.
        if (observeContentGrowth && !chunkingInProgress) startGrowthObservation(controller)
        return
      }
      if (expanded && observeContentGrowth) {
        startGrowthObservation(controller)
      } else if (expanded) {
        stopGrowthObservation()
        controller.settle()
      }
      return
    }
    prevExpandedRef.current = expanded
    prevContentKeyRef.current = contentKey
    stopGrowthObservation()
    if (!available) {
      controller.applyImmediate(expanded ? controller.measure() : 0, expanded ? 'auto' : 'keep')
      foldSettledRef.current?.(expanded)
      return
    }
    const from = readHeight(frame)
    let landed: Promise<void> | null = null
    if (expanded) {
      const fixedTarget = fixedTargetRef?.current ?? fixedTargetPx
      if (fixedTarget !== null && Number.isFinite(fixedTarget) && fixedTarget > 0) {
        // Single fixed tween: growth observation stays armed-but-suppressed
        // while chunking (see observer guard) so no appended segment can
        // retarget the frame; without it there is nothing to observe.
        // While chunking, growth observation is only armed for suppression;
        // the completed surface settles to natural `auto` after correction.
        landed = controller.animateToFixedTarget(fixedTarget, from, chunkingInProgress ? 'auto' : finishMode)
        if (observeContentGrowth) startGrowthObservation(controller)
      } else {
        landed = controller.animateMeasured(from, finishMode)
        if (observeContentGrowth) startGrowthObservation(controller)
      }
    } else {
      const settledAuto = frame.style.height === ''
      const collapseFrom = settledAuto ? (lastExpandedHeightRef.current ?? from) : from
      landed = controller.animateTo(0, collapseFrom, 'keep')
    }
    if (landed) void landed.then(() => foldSettledRef.current?.(expanded))
  }, [
    expanded,
    frameRef,
    contentRef,
    durationMs,
    easing,
    scheduler,
    observeContentGrowth,
    fixedTargetPx,
    fixedTargetRef,
    chunkingInProgress,
    contentKey,
    resizeObserverFactory,
    startGrowthObservation,
    stopGrowthObservation
  ])

  useEffect(() => {
    return () => {
      stopGrowthObservation()
      controllerRef.current?.dispose()
      controllerRef.current = null
      prevExpandedRef.current = null
      lastExpandedHeightRef.current = null
      prevContentKeyRef.current = undefined
      prevChunkingRef.current = false
    }
  }, [stopGrowthObservation])
}

export interface UseStreamingHeightFollowOptions {
  active: boolean
  /** Changes only on exact/terminal reveal resets; re-baselines without animating. */
  resetKey: string
  frameRef: RefObject<HTMLElement | null>
  contentRef: RefObject<HTMLElement | null>
  onSettledLayout?: () => void
  enabled: boolean
  resizeObserverFactory?: ResizeObserverFactory
  scheduler?: HeightMotionScheduler
}

/**
 * Passive follow for streamed Markdown. Reveal changes text imperatively; the
 * ResizeObserver observes only the natural inner content, so line-wrap growth
 * is retargeted from the frame's LIVE height without touching text, parse
 * cadence, scroll ownership or React state. The frame stays constrained to the
 * last settled content height for the whole session (never `auto`), so a fresh
 * growth always animates from a concrete height instead of reflowing instantly.
 * The first observation is a baseline (historic content never animates); width
 * changes re-baseline (no width/route-restore animation); hidden/pause/reset/
 * unmount release the constraint and settle.
 */
export function useStreamingHeightFollow({
  active,
  resetKey,
  frameRef,
  contentRef,
  onSettledLayout,
  enabled,
  resizeObserverFactory,
  scheduler
}: UseStreamingHeightFollowOptions): void {
  const controllerRef = useRef<MeasuredHeightMotionController | null>(null)
  const settleRef = useRef(onSettledLayout)
  settleRef.current = onSettledLayout

  const arm = useCallback((): void => {
    const frame = frameRef.current
    const content = contentRef.current
    if (!frame || !content) return
    if (!controllerRef.current) {
      controllerRef.current = createMeasuredHeightMotion({
        frame,
        content,
        durationMs: BRISK_HEIGHT_MOTION_MS,
        easing: heightSpaceEasing,
        scheduler,
        resizeObserverFactory,
        onSettledLayout: () => settleRef.current?.()
      })
    }
    const controller = controllerRef.current
    let baselineHeight = controller.measure()
    let baselineWidth = readWidth(content)
    // Constrain from the first pass: the frame always owns an explicit height
    // while streaming, so the next growth retargets from a real height instead
    // of an auto-reflow that would land on the endpoint before a frame runs.
    frame.style.overflow = 'hidden'
    controller.applyImmediate(baselineHeight, 'keep')
    controller.startObserving((height, width) => {
      if (width !== baselineWidth) {
        // Layout width/route restore: re-baseline, never animate.
        baselineWidth = width
        baselineHeight = height
        controller.applyImmediate(height, 'keep')
        return
      }
      if (!Number.isFinite(height) || height <= 0) return
      const delta = height - baselineHeight
      baselineHeight = height
      if (Math.abs(delta) < HEIGHT_MOTION_EPSILON_PX) return
      if (delta < 0) {
        // Shrinks are exact/historic transitions, never passive growth.
        controller.applyImmediate(height, 'keep')
        return
      }
      // Retarget from the frame's live (possibly mid-motion) height; keep the
      // inline height at the endpoint so the following growth can retarget too.
      void controller.animateTo(height, undefined, 'keep')
    })
  }, [frameRef, contentRef, resizeObserverFactory, scheduler])

  const disarm = useCallback((): void => {
    if (frameRef.current) frameRef.current.style.overflow = ''
    controllerRef.current?.stopObserving()
    controllerRef.current?.settle()
  }, [frameRef])

  useLayoutEffect(() => {
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
    if (!active || !enabled || hidden) {
      disarm()
      return
    }
    arm()
    return disarm
  }, [active, enabled, resetKey, arm, disarm])

  useEffect(() => {
    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') disarm()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [disarm])

  useEffect(() => {
    return () => {
      if (frameRef.current) frameRef.current.style.overflow = ''
      controllerRef.current?.dispose()
      controllerRef.current = null
    }
  }, [frameRef])
}
