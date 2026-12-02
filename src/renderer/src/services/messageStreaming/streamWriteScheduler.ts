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
 * one record per block holding the latest update, its dirty flags, the last
 * published timestamp, the withheld RAF mirror, and the current write slot —
 * plus at most one shared timer armed for the earliest dirty expiry. Two
 * executions streaming the same block id can never share pending state or
 * overwrite each other's trailing update, and cancelling/flushing one
 * execution cannot touch another's pending writes.
 *
 * Cadence is leading-edge immediate with latest-wins trailing, unchanged for
 * normal stores: the first `schedule` for a block writes right away; further
 * updates inside the throttle window replace the latest update and arm the
 * shared timer; the timer publishes the trailing mirror and DB write once the
 * window elapses. A slow store is the only difference: while one DB write for
 * a block is in flight, no second write for that same block is produced. The
 * trailing snapshot still mirrors on the original 50ms/RAF cadence and is
 * persisted as soon as the in-flight write settles, using the latest state
 * seen by then. Different blocks keep independent write slots.
 *
 * The barrier tracks a chain per write, not just the currently produced
 * promise. The chain resolves only after the write and every follow-on tail
 * it releases have settled, so a `flush`/`flushAll` during a busy slot still
 * holds quiescence open for the not-yet-produced tail. Terminal paths can
 * therefore never run the atomic final write before a late old snapshot.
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
/**
 * One persisted DB snapshot. Trusted content-only snapshots from the same
 * stream window are replaceable and coalesce; ordinary structural patches are
 * queued in order and never overwritten by a later content delta. Immediate
 * authoritative saves carry their own callback and ride the same per-block
 * write chain, so no cross-channel IPC ordering assumption is needed.
 */
interface DbSnapshot {
  update?: any
  mirrorEligible: boolean
  immediateWrite?: () => Promise<unknown> | unknown
  /** Released by the throttle window, an explicit flush, or an immediate save. */
  due: boolean
  completion?: DeferredCompletion
}

interface DeferredCompletion {
  promise: Promise<void>
  resolve: () => void
}

interface WriteSlot {
  /** Resolve the barrier-tracked chain once this slot and its tails settle. */
  resolveChain: () => void
  /** Snapshot this slot is writing; its caller completion resolves on settle. */
  snapshot: DbSnapshot
}

interface PendingWrite {
  /** Latest update seen for this block (mirror target, not the DB queue). */
  latestUpdate: any
  /** Election recorded with `latestUpdate`; never inferred here. */
  mirrorEligible: boolean
  /** Ordered DB snapshots: coalescable content tails plus ordinary patches. */
  dbQueue: DbSnapshot[]
  /** Queued snapshots are inside their throttle window (timer armed). */
  dbDirty: boolean
  /** A newer mirror frame is withheld behind the throttle window. */
  mirrorDirty: boolean
  /** Timestamp of the last mirror publication / immediate DB-write decision. */
  lastWriteAt: number
  /** Withheld Redux-mirror frame, if any. */
  rafId?: number
  /** Mirror callback paired with `rafId`; drained calls run with the flag set. */
  mirror?: (drained?: boolean) => void
  /** The single in-flight DB write for this block, when busy. */
  activeWrite?: WriteSlot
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
   * Single execution-scoped pending record per block. The DB flags, mirror
   * flag, timestamp and RAF handle are set together, replaced together and
   * dropped together; the write slot serializes persistence per block.
   */
  private readonly pending = new Map<string, PendingWrite>()
  /** At most one shared timer, always armed for the earliest dirty expiry. */
  private timerId: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  /** Block ids removed by the authoritative delete path; never recreated here. */
  private readonly deletedBlocks = new Set<string>()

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
   * (leading); later updates append one DB snapshot. Only consecutive trusted
   * content-only snapshots coalesce (latest-wins); ordinary structural patches
   * keep their order and are never overwritten by a following content delta.
   * The mirror always publishes the latest snapshot on its own 50ms/RAF
   * cadence, independent of DB latency.
   *
   * `mirrorEligible` is the caller's trusted content-mirror election for the
   * exact update being scheduled. It is never derived here; omitted means an
   * ordinary write that must persist and publish its Main effects.
   */
  schedule = (id: string, blockUpdate: any, mirrorEligible: boolean = false): void => {
    if (this.disposed || this.deletedBlocks.has(id)) {
      return
    }
    const now = Date.now()
    const existing = this.pending.get(id)
    if (!existing) {
      const entry: PendingWrite = {
        latestUpdate: blockUpdate,
        mirrorEligible,
        dbQueue: [{ update: blockUpdate, mirrorEligible, due: true }],
        dbDirty: false,
        mirrorDirty: false,
        lastWriteAt: now
      }
      this.pending.set(id, entry)
      this.publishMirror(id, blockUpdate)
      this.releaseDbSnapshot(id, entry)
      return
    }

    existing.latestUpdate = blockUpdate
    existing.mirrorEligible = mirrorEligible
    this.appendSnapshot(existing, blockUpdate, mirrorEligible)
    if (now - existing.lastWriteAt >= this.throttleMs) {
      existing.lastWriteAt = now
      existing.dbDirty = false
      existing.mirrorDirty = false
      this.publishMirror(id, blockUpdate)
      this.releaseDbSnapshot(id, existing)
      return
    }
    if (existing.dbQueue.length > 0) {
      existing.dbDirty = true
    }
    existing.mirrorDirty = true
    this.armTimerLocked()
  }

  /**
   * Flush (never drop) one block's pending trailing write, preserving the
   * last state. No-op when nothing is pending. A busy block keeps the snapshot
   * for its in-flight slot to release; the mirror still publishes now.
   */
  flush = (id: string): void => {
    if (this.disposed) {
      return
    }
    const entry = this.pending.get(id)
    if (!entry) {
      return
    }
    this.flushEntry(id, entry, Date.now())
    this.rescheduleTimer()
  }

  /**
   * Flush (never drop) every pending trailing write on this execution, in
   * first-scheduled order, preserving each block's last state. Quiescence
   * iterates no caller-owned set — the scheduler owns the pending scope.
   * Busy blocks release their latest snapshot through their write chain.
   */
  flushAll = (): void => {
    if (this.disposed) {
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      this.flushEntry(id, entry, now)
    }
    this.rescheduleTimer()
  }

  /** Cancel one block's queued DB snapshots + RAF without running them. */
  cancel = (id: string): void => {
    const entry = this.pending.get(id)
    if (entry === undefined) {
      return
    }
    this.settleQueuedSnapshots(entry)
    if (entry.rafId !== undefined) {
      cancelAnimationFrame(entry.rafId)
    }
    this.pending.delete(id)
    this.rescheduleTimer()
  }

  /**
   * Queue an authoritative direct save on the same per-block write chain.
   * Older queued streaming snapshots are dropped; an already in-flight write
   * is allowed to settle first, then this callback runs, and any later
   * `schedule` call queues behind it. The returned promise resolves when this
   * snapshot settles (or when it is dropped), so the caller can track it on
   * the execution barrier without assuming IPC channel ordering.
   */
  enqueueImmediateWrite = (id: string, write: () => Promise<unknown> | unknown): Promise<void> => {
    const completion = createCompletion()
    if (this.deletedBlocks.has(id)) {
      completion.resolve()
      return completion.promise
    }
    // Dispose only refuses queued streaming tails. An explicit authoritative
    // save is still executed synchronously when invoked, and is barrier-tracked
    // if it returns an in-flight promise; there is no queue left to reorder.
    const entry = this.disposed ? undefined : this.pending.get(id)
    if (!entry) {
      return this.runDirectWrite(write, completion)
    }

    // The immediate patch is authoritative: supersede queued tails and the
    // withheld mirror for this block, but keep the in-flight slot's chain.
    this.settleQueuedSnapshots(entry)
    entry.dbQueue.length = 0
    entry.dbDirty = false
    entry.mirrorDirty = false
    if (entry.rafId !== undefined) {
      cancelAnimationFrame(entry.rafId)
      entry.rafId = undefined
      entry.mirror = undefined
    }
    entry.dbQueue.push({ mirrorEligible: false, immediateWrite: write, completion, due: true })
    this.rescheduleTimer()
    this.releaseDbSnapshot(id, entry)
    return completion.promise
  }

  /** Authoritative deletion: drop pending state and refuse later rescheduling. */
  cancelForDeletion = (id: string): void => {
    this.deletedBlocks.add(id)
    this.cancel(id)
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
    const frames: Array<{ id: string; mirror: (drained?: boolean) => void }> = []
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
        mirror(true)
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
      this.settleQueuedSnapshots(entry)
      if (entry.rafId !== undefined) {
        cancelAnimationFrame(entry.rafId)
      }
    }
    this.pending.clear()
    liveSchedulers.delete(this)
  }

  /** Publish the latest snapshot through RAF, independent of DB latency. */
  private publishMirror = (id: string, blockUpdate: any): void => {
    const entry = this.pending.get(id)
    if (!entry || this.disposed) {
      return
    }
    if (entry.rafId !== undefined) {
      cancelAnimationFrame(entry.rafId)
      entry.rafId = undefined
      entry.mirror = undefined
    }
    const mirror = (drained: boolean = false): void => {
      const current = this.pending.get(id)
      if (!current || (!drained && current.rafId !== rafId) || this.disposed) {
        return
      }
      if (!drained) {
        current.rafId = undefined
        current.mirror = undefined
      }
      let shouldMirror = true
      if (this.isLoaded) {
        try {
          shouldMirror = this.isLoaded()
        } catch {
          shouldMirror = false
        }
      }
      if (shouldMirror) {
        this.mirrorToRedux(id, blockUpdate, this.topicId)
      }
    }
    const rafId = requestAnimationFrame(() => mirror())
    entry.rafId = rafId
    entry.mirror = mirror
  }

  /** Run an authoritative write with no older queued work to wait for. */
  private runDirectWrite = (write: () => Promise<unknown> | unknown, completion: DeferredCompletion): Promise<void> => {
    let direct: Promise<unknown> | unknown
    try {
      direct = write()
    } catch (error) {
      direct = Promise.reject(error)
    }
    if (isThenable(direct)) {
      this.barrier?.track(direct)
      void direct.then(completion.resolve, completion.resolve)
    } else {
      completion.resolve()
    }
    return completion.promise
  }

  /** Only consecutive trusted content snapshots are replaceable; patches stay ordered. */
  private appendSnapshot = (entry: PendingWrite, blockUpdate: any, mirrorEligible: boolean): void => {
    const lastIndex = entry.dbQueue.length - 1
    const last = entry.dbQueue[lastIndex]
    if (last && last.immediateWrite === undefined && last.mirrorEligible && mirrorEligible) {
      // A flushed snapshot stays due even when a newer delta replaces it.
      entry.dbQueue[lastIndex] = { update: blockUpdate, mirrorEligible, due: last.due }
      return
    }
    entry.dbQueue.push({ update: blockUpdate, mirrorEligible, due: false })
  }

  /** Resolve callers waiting on queued snapshots that are about to be dropped. */
  private settleQueuedSnapshots = (entry: PendingWrite): void => {
    for (const snapshot of entry.dbQueue) {
      snapshot.completion?.resolve()
    }
    entry.dbQueue.length = 0
  }

  /**
   * Persist the next queued snapshot. At most one write per block is active;
   * the queue keeps ordinary patch order and only coalesces replaceable
   * content snapshots.
   */
  private startNextSnapshot = (id: string): Promise<void> => {
    const entry = this.pending.get(id)
    if (!entry || this.disposed) {
      return Promise.resolve()
    }
    const snapshot = entry.dbQueue[0]
    if (!snapshot?.due) {
      return Promise.resolve()
    }
    entry.dbQueue.shift()
    return this.startWrite(id, snapshot)
  }

  /**
   * Mark queued snapshots due. A free block writes the next one now; a busy
   * block leaves the whole queue for its in-flight chain to release. The
   * mirror has already been published by the caller at this point.
   */
  private releaseDbSnapshot = (id: string, entry: PendingWrite): void => {
    for (const snapshot of entry.dbQueue) {
      snapshot.due = true
    }
    entry.dbDirty = false
    if (entry.activeWrite) {
      return
    }
    void this.startNextSnapshot(id)
  }

  /** Shared implementation for `flush` and `flushAll`. */
  private flushEntry = (id: string, entry: PendingWrite, now: number): void => {
    if (entry.dbQueue.length === 0 && !entry.mirrorDirty) {
      return
    }
    if (entry.mirrorDirty || entry.rafId !== undefined) {
      entry.mirrorDirty = false
      entry.lastWriteAt = now
      this.publishMirror(id, entry.latestUpdate)
    }
    entry.dbDirty = false
    this.releaseDbSnapshot(id, entry)
  }

  /**
   * Start at most one DB write per block. The barrier-tracked chain stays
   * open across every follow-on snapshot released by this write's settlement,
   * so quiescence covers the whole per-block chain — including an immediate
   * authoritative save queued during a slow in-flight write.
   */
  private startWrite = (id: string, snapshot: DbSnapshot): Promise<void> => {
    const entry = this.pending.get(id)
    if (!entry || this.disposed) {
      snapshot.completion?.resolve()
      return Promise.resolve()
    }
    let resolveChain!: () => void
    const chain = new Promise<void>((resolve) => {
      resolveChain = resolve
    })
    this.barrier?.track(chain)

    const slot: WriteSlot = { resolveChain, snapshot }
    entry.activeWrite = slot
    const target: ResolvedWriteTarget = {
      resendAttemptId: this.resendAttemptId,
      topicId: this.topicId,
      branchId: this.branchId,
      contentMirror: snapshot.immediateWrite === undefined && snapshot.mirrorEligible === true
    }

    let write: Promise<unknown> | unknown
    try {
      write = snapshot.immediateWrite ? snapshot.immediateWrite() : this.performWrite(id, snapshot.update, target)
    } catch (error) {
      // A synchronous throw takes the same observed path as an async
      // rejection: the chain settles, quiescence never rejects, and nothing
      // escapes into the streaming callback chain.
      write = Promise.reject(error)
    }
    const settle = (): void => this.onWriteSettled(id, slot)
    if (isThenable(write)) {
      write.then(settle, settle)
    } else {
      settle()
    }
    return chain
  }

  /** Advance one block's chain: release its next queued snapshot, or close it. */
  private onWriteSettled = (id: string, slot: WriteSlot): void => {
    slot.snapshot.completion?.resolve()
    const entry = this.pending.get(id)
    if (!entry || entry.activeWrite !== slot || this.disposed) {
      // Cancelled, deleted, disposed, or superseded by a fresh execution:
      // the in-flight write settles naturally but produces no new write.
      slot.resolveChain()
      return
    }
    entry.activeWrite = undefined
    const chain = this.startNextSnapshot(id)
    void chain.then(slot.resolveChain, slot.resolveChain)
    return
    slot.resolveChain()
  }

  /** Arm the shared timer when none is active (earliest dirty expiry). */
  private armTimerLocked = (): void => {
    if (this.disposed || this.timerId !== null) {
      return
    }
    let earliest = Number.POSITIVE_INFINITY
    for (const entry of this.pending.values()) {
      if (entry.mirrorDirty || entry.dbDirty) {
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

  /** Fire every due mirror/snapshot, then re-arm. */
  private onTimer = (): void => {
    this.timerId = null
    if (this.disposed) {
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if ((entry.mirrorDirty || entry.dbDirty) && now - entry.lastWriteAt >= this.throttleMs) {
        entry.lastWriteAt = now
        entry.mirrorDirty = false
        this.publishMirror(id, entry.latestUpdate)
        this.releaseDbSnapshot(id, entry)
      }
    }
    this.rescheduleTimer()
  }
}

function createCompletion(): DeferredCompletion {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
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
 * write + RAF on every live scheduler and tombstone the id there so a late
 * schedule cannot resurrect the deleted block. Used by the authoritative
 * delete paths only; streaming flush/cancel stay execution-scoped.
 */
export function cancelBlockEverywhere(id: string): void {
  for (const scheduler of [...liveSchedulers]) {
    try {
      scheduler.cancelForDeletion(id)
    } catch (error) {
      logger.warn(`[cancelBlockEverywhere] Failed to cancel block ${id}:`, error as Error)
    }
  }
}

/** Test/diagnostic hook: how many schedulers are currently live. */
export function liveSchedulerCount(): number {
  return liveSchedulers.size
}
