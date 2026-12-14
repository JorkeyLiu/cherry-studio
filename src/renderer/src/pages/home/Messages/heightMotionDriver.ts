/**
 * Generic interruptible inline-height motion driver.
 *
 * This is the single frame clock for renderer height gestures: fold browse,
 * measured expansion and streamed-content growth all drive their own box
 * through this one protocol instead of starting a second scheduler.
 *
 * Contract (inherited unchanged from the fold gesture):
 * - The driver owns ONLY `target.style.height` for the lifetime of one motion.
 *   React never writes that property, so the two never fight over it.
 * - Every height write is followed SYNCHRONOUSLY, inside the same frame
 *   callback, by `onSettledLayout`. The caller wires that to the existing
 *   route viewport keeper hold, so no painted frame exposes an unabsorbed
 *   intermediate layout to native hit-testing.
 * - Completion comes from the driver's own promise (the final frame wrote the
 *   exact endpoint) — never `getAnimations().finished`, never a timer.
 * - `cancel()` drops the pending frame and leaves `finished` permanently
 *   pending, so a superseded motion (inverse flip, retarget, unmount) can
 *   never write stale state or resolve a stale completion.
 * - The driver is DOM-narrow: it does not measure, does not touch React state
 *   and owns no polling loop. Endpoints are supplied by the caller, who
 *   measures live geometry; the frame clock is injectable for deterministic
 *   tests.
 */

/** Deliberate fold gesture window; brisk growth callers pass a shorter one. */
export const DEFAULT_HEIGHT_MOTION_MS = 200

/**
 * CSS `cubic-bezier(0.65, 0, 0.35, 1)` as a JS easing function — the curve the
 * fold space animation has always used. Kept as the driver default so every
 * compatibility consumer keeps its historical feel.
 */
export function createCubicBezierEasing(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  // CSS cubic-bezier semantics: x(s) is monotonic for x1/x2 in [0, 1], so
  // invert x(s) = t with Newton-Raphson plus a bisection fallback, then
  // evaluate y(s). Constants follow the WebKit/CSS reference solver.
  const cx = 3 * x1
  const bx = 3 * (x2 - x1) - cx
  const ax = 1 - cx - bx
  const cy = 3 * y1
  const by = 3 * (y2 - y1) - cy
  const ay = 1 - cy - by
  const sampleX = (s: number): number => ((ax * s + bx) * s + cx) * s
  const sampleY = (s: number): number => ((ay * s + by) * s + cy) * s
  const sampleDerivativeX = (s: number): number => (3 * ax * s + 2 * bx) * s + cx
  const solveX = (t: number): number => {
    let s = t
    for (let i = 0; i < 8; i++) {
      const error = sampleX(s) - t
      if (Math.abs(error) < 1e-6) return s
      const slope = sampleDerivativeX(s)
      if (Math.abs(slope) < 1e-6) break
      s -= error / slope
    }
    let lo = 0
    let hi = 1
    s = t
    while (lo < hi) {
      const value = sampleX(s)
      if (Math.abs(value - t) < 1e-6) return s
      if (value < t) lo = s
      else hi = s
      s = (lo + hi) / 2
      if (hi - lo < 1e-7) break
    }
    return s
  }
  return (t: number): number => {
    if (t <= 0) return 0
    if (t >= 1) return 1
    return sampleY(solveX(t))
  }
}

/** The default space curve shared by every height gesture. */
export const heightSpaceEasing: (t: number) => number = createCubicBezierEasing(0.65, 0, 0.35, 1)

/**
 * Balanced deliberate-fold twin of {@link heightSpaceEasing}. The symmetric
 * default spends its opening frames near zero progress (a dead zone right
 * after the click) while a pure ease-out lands almost everything up front
 * and loses the stretch. These points front-load just enough — roughly 14%
 * of progress by 16ms and 73% by the 100ms midpoint of the 200ms window,
 * settling at 200ms — so the first frame already moves yet the remainder
 * still visibly stretches. One control-point tuple feeds both the JS easing
 * the driver evaluates and the CSS timing function styled transitions
 * interpolate, so height, opacity and rotation can never drift onto
 * different curves. Streaming growth keeps the symmetric default.
 */
const HEIGHT_SPACE_BALANCED_POINTS = [0.3, 0.5, 0.4, 0.8] as const
/** CSS `cubic-bezier(...)` spelling of {@link heightSpaceBalancedEasing}. */
export const HEIGHT_SPACE_BALANCED_TIMING_FUNCTION = `cubic-bezier(${HEIGHT_SPACE_BALANCED_POINTS.join(', ')})`
/** Balanced fold curve: immediate first-frame movement, preserved stretch. */
export const heightSpaceBalancedEasing: (t: number) => number = createCubicBezierEasing(...HEIGHT_SPACE_BALANCED_POINTS)

/** Frame clock. Defaults resolve lazily to the globals so tests can stub them. */
export interface HeightMotionScheduler {
  requestFrame: (callback: (now: number) => void) => number
  cancelFrame: (handle: number) => void
  now: () => number
}

export interface HeightMotionOptions {
  /** Motion window; defaults to {@link DEFAULT_HEIGHT_MOTION_MS}. */
  durationMs?: number
  /** Progress curve; defaults to {@link heightSpaceEasing}. */
  easing?: (progress: number) => number
  /** Frame clock; defaults to the global rAF pair. */
  scheduler?: HeightMotionScheduler
  /**
   * Called synchronously after EVERY height write (first write included),
   * before the frame callback returns. The caller settles the existing
   * keeper here; the driver itself never touches keeper/controller state.
   */
  onSettledLayout?: () => void
}

export interface HeightMotionHandle {
  /**
   * Resolves once, right after the exact endpoint was written and settled.
   * Never resolves after `cancel()` — a superseded motion leaves no
   * completion behind, so no stale state can be written from it.
   */
  readonly finished: Promise<void>
  cancel: () => void
}

const resolveScheduler = (override?: HeightMotionScheduler): HeightMotionScheduler | null => {
  if (override) return override
  try {
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const raf = window.requestAnimationFrame.bind(window)
      const cancel =
        typeof window.cancelAnimationFrame === 'function'
          ? window.cancelAnimationFrame.bind(window)
          : (_handle: number): void => undefined
      const now = (): number => {
        try {
          if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
        } catch {}
        return Date.now()
      }
      return { requestFrame: raf, cancelFrame: cancel, now }
    }
  } catch {}
  return null
}

/**
 * Interruptible numeric tween over the single shared frame clock. `apply`
 * receives every written value; the first write is synchronous, in the
 * caller's pre-paint pass. Retarget by cancelling the returned handle and
 * starting a new motion from the live value — this is the one controller both
 * owned frame heights (`runHeightMotion`) and the collapsed thinking preview's
 * scrollTop bottom-follow use, so neither layer re-implements the easing,
 * duration or frame loop.
 */
export interface NumericMotionOptions {
  /** Motion window; defaults to {@link DEFAULT_HEIGHT_MOTION_MS}. */
  durationMs?: number
  /** Progress curve; defaults to {@link heightSpaceEasing}. */
  easing?: (progress: number) => number
  /** Frame clock; defaults to the global rAF pair. */
  scheduler?: HeightMotionScheduler
}

export function runNumericMotion(
  from: number,
  to: number,
  apply: (value: number) => void,
  options: NumericMotionOptions = {}
): HeightMotionHandle {
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    return { finished: Promise.resolve(), cancel: () => undefined }
  }
  if (from === to) {
    apply(to)
    return { finished: Promise.resolve(), cancel: () => undefined }
  }
  const scheduler = resolveScheduler(options.scheduler)
  const durationMs = options.durationMs ?? DEFAULT_HEIGHT_MOTION_MS
  const easing = options.easing ?? heightSpaceEasing
  if (!scheduler || !Number.isFinite(durationMs) || durationMs <= 0) {
    apply(to)
    return { finished: Promise.resolve(), cancel: () => undefined }
  }
  let frame: number | null = null
  let finishedResolve: (() => void) | null = null
  const finished = new Promise<void>((resolve) => {
    finishedResolve = resolve
  })
  const finish = (): void => {
    const resolve = finishedResolve
    finishedResolve = null
    frame = null
    if (resolve) resolve()
  }
  const handle: HeightMotionHandle = {
    finished,
    cancel: () => {
      finishedResolve = null
      if (frame !== null) {
        const pending = frame
        frame = null
        try {
          scheduler.cancelFrame(pending)
        } catch {}
      }
    }
  }
  const start = scheduler.now()
  const step = (now: number): void => {
    frame = null
    if (finishedResolve === null) return
    const elapsed = now - start
    const progress = elapsed >= durationMs ? 1 : elapsed <= 0 ? 0 : elapsed / durationMs
    if (progress >= 1) {
      apply(to)
      finish()
      return
    }
    let eased = progress
    try {
      eased = easing(progress)
    } catch {}
    if (!Number.isFinite(eased)) eased = progress
    apply(from + (to - from) * eased)
    try {
      frame = scheduler.requestFrame(step)
    } catch {
      frame = null
      if (finishedResolve !== null) {
        apply(to)
        finish()
      }
    }
  }
  // First write commits synchronously in the caller's pre-paint pass: the
  // value leaves from exactly the observed live value, never from an endpoint.
  apply(from)
  try {
    frame = scheduler.requestFrame(step)
  } catch {
    frame = null
    apply(to)
    finish()
  }
  return handle
}

/**
 * Drive `target`'s inline height from `fromPx` to `toPx`, settling the
 * existing layout keeper synchronously after every write.
 *
 * Degenerate inputs settle immediately with no frames: a null target, a
 * non-finite endpoint, or `fromPx === toPx` resolves `finished` right away
 * (writing the endpoint + one settlement when there is a target to settle).
 */
export function runHeightMotion(
  target: HTMLElement | null,
  fromPx: number,
  toPx: number,
  options: HeightMotionOptions = {}
): HeightMotionHandle {
  if (!target || !Number.isFinite(fromPx) || !Number.isFinite(toPx)) {
    return { finished: Promise.resolve(), cancel: () => undefined }
  }
  const element = target
  const settle = (): void => {
    try {
      options.onSettledLayout?.()
    } catch {}
  }
  const apply = (heightPx: number): void => {
    element.style.height = `${heightPx}px`
    settle()
  }
  return runNumericMotion(fromPx, toPx, apply, {
    durationMs: options.durationMs,
    easing: options.easing,
    scheduler: options.scheduler
  })
}
