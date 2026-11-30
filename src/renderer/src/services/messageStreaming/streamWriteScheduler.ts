import { loggerService } from '@logger'

import type { WriteBarrier } from './writeBarrier'

const logger = loggerService.withContext('StreamWriteScheduler')

/**
 * Resolved write target passed to the injected persistence callback.
 *
 * `contentMirror` is the trusted election for THIS write: `true` only when the
 * producing call site classified the delta as an exempt content-only
 * non-terminal patch (see `isTrustedContentMirrorPatch`). It is never inferred
 * here — the scheduler forwards what the caller elected, and `false` means the
 * ordinary persisting path that publishes its Main effects.
 */
export interface ResolvedWriteTarget {
  resendAttemptId?: string
  topicId?: string
  branchId?: string | null
  contentMirror: boolean
}

export interface StreamWriteSchedulerOptions {
  /** Maximum cadence/throttle window in ms (50ms, matching ordinary chat). */
  throttleMs: number
  /** Immutable execution attempt bound to every write of this execution. */
  resendAttemptId?: string
  /** Execution barrier; every produced DB-write promise is tracked here. */
  barrier?: WriteBarrier
  /** Trustworthy topic ownership bound to every write of this execution. */
  topicId?: string
  /** Captured execution route bound to every write (never re-resolved). */
  branchId?: string | null
  /** Live-loaded gate for the Redux mirror. */
  isLoaded?: () => boolean
  /** Execution persistence: the block-only DB write channel. */
  performWrite: (id: string, update: any, target: ResolvedWriteTarget) => Promise<unknown> | unknown
  /** Redux mirror dispatch for one block update. */
  mirrorToRedux: (id: string, update: any, topicId?: string) => void
}

/**
 * Per-execution owner of streaming writes.
 *
 * Every generation (SSE response or channel stream) creates exactly one
 * instance bound to its immutable route/attempt and live loaded-gate. All
 * per-block pending state lives in a single execution-scoped `pending` map —
 * one record per block holding the latest update, its dirty flag, the last
 * write timestamp, and the withheld RAF mirror — plus at most one shared
 * timer armed for the earliest dirty expiry. Two executions streaming the
 * same block id can never share pending state or overwrite each other's
 * trailing update, and cancelling/flushing one execution cannot touch
 * another's pending writes.
 *
 * Cadence is leading-edge immediate with latest-wins trailing: the first
 * `schedule` for a block writes right away; further updates inside the
 * throttle window only replace the latest update and mark the block dirty;
 * the shared timer fires the earliest-due dirty block(s) once the window
 * elapses. `flush`/`flushAll` write the latest state immediately (never
 * drop); `cancel` drops the withheld trailing write and its RAF mirror.
 *
 * Lifecycle: the owning execution flushes (never drops) via its BlockManager
 * `quiesceWrites` before the success-final persist, then `dispose()`s the
 * scheduler when the execution settles (normal, error, or abort). Dispose
 * cancels the shared timer and every withheld RAF, unregisters from the live
 * registry, and drops any later `schedule` call — in-flight barrier-tracked
 * DB promises still settle, but no new write is produced afterwards.
 *
 * Cross-execution cancellation (block deletion) is the only sanctioned global
 * operation: `cancelBlockEverywhere` fans a bare block id out to every live
 * scheduler. There is no shared throttler, no shared trailing context, no
 * persistent cache, and no TTL resurrection.
 */
interface PendingWrite {
  /** Latest update seen for this block (leading already written or trailing withheld). */
  latestUpdate: any
  /** Trusted content-mirror election recorded with `latestUpdate` (never inferred). */
  mirrorEligible: boolean
  /** True while a trailing update is withheld inside the throttle window. */
  dirty: boolean
  /** Timestamp of the last performed DB write (leading or trailing). */
  lastWriteAt: number
  /** Withheld Redux-mirror frame for the last performed write, if any. */
  rafId?: number
  /** Mirror callback paired with `rafId`; runs inline on drain. */
  mirror?: () => void
}

export class StreamWriteScheduler {
  private readonly throttleMs: number
  private readonly resendAttemptId?: string
  private readonly barrier?: WriteBarrier
  private readonly topicId?: string
  private readonly branchId?: string | null
  private readonly isLoaded?: () => boolean
  private readonly performWrite: StreamWriteSchedulerOptions['performWrite']
  private readonly mirrorToRedux: StreamWriteSchedulerOptions['mirrorToRedux']
  /**
   * Single execution-scoped pending record per block. Replaces the former
   * per-block throttler map plus pending-frame map: one record keeps the
   * latest update, its dirty flag, the last write timestamp, and the
   * withheld RAF mirror in step — set together, replaced together, dropped
   * together.
   */
  private readonly pending = new Map<string, PendingWrite>()
  /** At most one shared timer, always armed for the earliest dirty expiry. */
  private timerId: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: StreamWriteSchedulerOptions) {
    this.throttleMs = options.throttleMs
    this.resendAttemptId = options.resendAttemptId
    this.barrier = options.barrier
    this.topicId = options.topicId
    this.branchId = options.branchId
    this.isLoaded = options.isLoaded
    this.performWrite = options.performWrite
    this.mirrorToRedux = options.mirrorToRedux
    liveSchedulers.add(this)
  }

  /** Whether `dispose()` has run; later `schedule` calls are dropped. */
  get isDisposed(): boolean {
    return this.disposed
  }

  /** Number of blocks with pending state on this instance (diagnostic). */
  get pendingBlockCount(): number {
    return this.pending.size
  }

  /**
   * Schedule one block write. The first call for a block writes immediately
   * (leading); calls inside the throttle window only replace the latest
   * update and mark the block dirty — the shared timer fires the trailing
   * write with the latest state once the window elapses. Every write carries
   * this execution's bound attempt/barrier/route/mirror-gate — there is no
   * per-call override of those.
   *
   * `mirrorEligible` is the caller's trusted content-mirror election for the
   * exact update being scheduled (latest-wins: it is stored together with
   * `latestUpdate`). It is never derived here; omitted means ordinary write.
   */
  schedule = (id: string, blockUpdate: any, mirrorEligible: boolean = false): void => {
    if (this.disposed) {
      return
    }
    const now = Date.now()
    const existing = this.pending.get(id)
    if (!existing) {
      this.pending.set(id, { latestUpdate: blockUpdate, mirrorEligible, dirty: false, lastWriteAt: now })
      this.writeNow(id, blockUpdate)
      return
    }
    existing.latestUpdate = blockUpdate
    existing.mirrorEligible = mirrorEligible
    if (now - existing.lastWriteAt >= this.throttleMs) {
      existing.dirty = false
      existing.lastWriteAt = now
      this.writeNow(id, blockUpdate)
      return
    }
    if (!existing.dirty) {
      existing.dirty = true
      this.armTimerLocked()
    }
  }

  /**
   * Flush (never drop) one block's pending trailing write, preserving the
   * last state. No-op when nothing is pending.
   */
  flush = (id: string): void => {
    if (this.disposed) {
      return
    }
    const entry = this.pending.get(id)
    if (!entry || !entry.dirty) {
      return
    }
    entry.dirty = false
    entry.lastWriteAt = Date.now()
    this.writeNow(id, entry.latestUpdate)
    this.rescheduleTimer()
  }

  /**
   * Flush (never drop) every pending trailing write on this execution, in
   * first-scheduled order, preserving each block's last state. Quiescence
   * iterates no caller-owned set — the scheduler owns the pending scope.
   */
  flushAll = (): void => {
    if (this.disposed) {
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if (entry.dirty) {
        entry.dirty = false
        entry.lastWriteAt = now
        this.writeNow(id, entry.latestUpdate)
      }
    }
    this.rescheduleTimer()
  }

  /** Cancel one block's pending trailing write + RAF without running it. */
  cancel = (id: string): void => {
    const entry = this.pending.get(id)
    if (entry === undefined) {
      return
    }
    if (entry.rafId !== undefined) {
      cancelAnimationFrame(entry.rafId)
    }
    this.pending.delete(id)
    this.rescheduleTimer()
  }

  /**
   * Run every withheld Redux-mirror callback inline, in first-scheduled
   * order. DB writes are untouched and the barrier is never awaited here (a
   * withheld frame still mirrors synchronously; the live-loaded gate is
   * evaluated at drain time, same as at frame time). Terminal paths call
   * this after quiescence so the final projection publishes complete text
   * before the owner disposes (which cancels RAF).
   */
  drainMirrors = (): void => {
    if (this.disposed) {
      return
    }
    const frames: Array<{ id: string; mirror: () => void }> = []
    for (const [id, entry] of this.pending) {
      if (entry.rafId !== undefined && entry.mirror !== undefined) {
        cancelAnimationFrame(entry.rafId)
        entry.rafId = undefined
        const mirror = entry.mirror
        entry.mirror = undefined
        frames.push({ id, mirror })
      }
    }
    for (const { id, mirror } of frames) {
      try {
        mirror()
      } catch (error) {
        logger.warn(`[drainMirrors] Mirror callback failed for block ${id}:`, error as Error)
      }
    }
  }

  /**
   * Release everything this execution owns: cancel the shared timer and all
   * withheld RAF handles, unregister from the live registry, and refuse
   * later `schedule` calls. Must run only after the execution's quiescence
   * (flush) so no tail DB write or RAF mirror is lost on the normal path;
   * on abort/error teardown it additionally guarantees no stale trailing
   * write can land afterwards.
   */
  dispose = (): void => {
    if (this.disposed) {
      return
    }
    this.disposed = true
    if (this.timerId !== null) {
      clearTimeout(this.timerId)
      this.timerId = null
    }
    for (const [, entry] of this.pending) {
      if (entry.rafId !== undefined) {
        cancelAnimationFrame(entry.rafId)
      }
    }
    this.pending.clear()
    liveSchedulers.delete(this)
  }

  /**
   * Perform one DB write now with the latest update: cancel the block's old
   * RAF, withhold at most one new RAF mirror for this update, then invoke
   * the write immediately and track it on the barrier. The RAF mirror never
   * enters the barrier; the live-loaded gate is evaluated when the mirror
   * runs (frame or drain time), never here.
   */
  private writeNow = (id: string, blockUpdate: any): void => {
    if (this.disposed) {
      return
    }
    const entry = this.pending.get(id)
    if (!entry) {
      return
    }
    const resendAttemptId = this.resendAttemptId
    const barrier = this.barrier
    const shouldMirrorGate = this.isLoaded
    const topicId = this.topicId
    const branchId = this.branchId
    // Trusted election of this exact pending update; never inferred from the
    // payload shape here.
    const contentMirror = entry.mirrorEligible === true

    if (entry.rafId !== undefined) {
      cancelAnimationFrame(entry.rafId)
      entry.rafId = undefined
      entry.mirror = undefined
    }
    const mirror = (): void => {
      const current = this.pending.get(id)
      if (current && current.rafId === rafId) {
        current.rafId = undefined
        current.mirror = undefined
      }
      if (this.disposed) {
        return
      }
      let shouldMirror = true
      if (shouldMirrorGate) {
        try {
          shouldMirror = shouldMirrorGate()
        } catch {
          shouldMirror = false
        }
      }
      if (shouldMirror) {
        this.mirrorToRedux(id, blockUpdate, topicId)
      }
    }
    const rafId = requestAnimationFrame(mirror)
    entry.rafId = rafId
    entry.mirror = mirror

    let write: Promise<unknown> | unknown
    try {
      write = this.performWrite(id, blockUpdate, { resendAttemptId, topicId, branchId, contentMirror })
    } catch (error) {
      // A synchronously throwing persistence callback becomes a rejected
      // write: same path as an async rejection below — tracked on the
      // barrier (quiesce still gates it, never rejects) and observed so it
      // never surfaces as an unhandled rejection. Nothing throws out of
      // `writeNow`, so `onTimer` always reaches its reschedule below.
      write = Promise.reject(error)
    }
    if (barrier && isThenable(write)) {
      barrier.track(write)
    }
    if (isThenable(write)) {
      // Observe settlement so a rejected write never surfaces as an
      // unhandled rejection; the barrier still gates quiescence and never
      // rejects.
      write.then(
        () => {},
        () => {}
      )
    }
  }

  /** Arm the shared timer when none is active (earliest dirty expiry). */
  private armTimerLocked = (): void => {
    if (this.disposed || this.timerId !== null) {
      return
    }
    let earliest = Number.POSITIVE_INFINITY
    for (const entry of this.pending.values()) {
      if (entry.dirty) {
        earliest = Math.min(earliest, entry.lastWriteAt + this.throttleMs)
      }
    }
    if (earliest === Number.POSITIVE_INFINITY) {
      return
    }
    const delay = Math.max(0, earliest - Date.now())
    this.timerId = setTimeout(() => {
      this.onTimer()
    }, delay)
  }

  /** Recompute the shared timer from the current dirty set. */
  private rescheduleTimer = (): void => {
    if (this.timerId !== null) {
      clearTimeout(this.timerId)
      this.timerId = null
    }
    this.armTimerLocked()
  }

  /** Fire every dirty block whose window has elapsed, then re-arm. */
  private onTimer = (): void => {
    this.timerId = null
    if (this.disposed) {
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if (entry.dirty && now - entry.lastWriteAt >= this.throttleMs) {
        entry.dirty = false
        entry.lastWriteAt = now
        this.writeNow(id, entry.latestUpdate)
      }
    }
    this.rescheduleTimer()
  }
}

function isThenable(value: unknown): value is Promise<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

/**
 * Live registry: every not-yet-disposed scheduler. Scoped to live instances
 * only — disposal unregisters, so nothing here can outlive its execution and
 * there is no persistent cache or TTL resurrection.
 */
const liveSchedulers = new Set<StreamWriteScheduler>()

/**
 * Cross-execution cancellation for block deletion: cancel one block's pending
 * write + RAF on every live scheduler. Used by the authoritative delete
 * paths only; streaming flush/cancel stay execution-scoped.
 */
export function cancelBlockEverywhere(id: string): void {
  for (const scheduler of [...liveSchedulers]) {
    try {
      scheduler.cancel(id)
    } catch (error) {
      logger.warn(`[cancelBlockEverywhere] Failed to cancel block ${id}:`, error as Error)
    }
  }
}

/** Test/diagnostic hook: how many schedulers are currently live. */
export function liveSchedulerCount(): number {
  return liveSchedulers.size
}
