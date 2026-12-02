/**
 * Per-execution stream write ownership (single pending map + single timer).
 *
 * Locks the structural guarantees of the converged StreamWriteScheduler —
 * one execution-scoped pending record per block plus at most one shared
 * timer — without any performance claim:
 *
 * - Leading is immediate; updates inside the throttle window only replace
 *   the latest update (latest-wins) and the trailing write fires once the
 *   window elapses with the last state.
 * - Multiple dirty blocks share a single timer armed for the earliest dirty
 *   expiry; the timer fires only due blocks and re-arms for the rest.
 * - `flush`/`flushAll` write the latest state (never drop); a busy block defers
 *   its trailing DB write to its in-flight slot while the mirror still runs on
 *   the original 50ms/RAF cadence; `cancel` drops the deferred write + RAF.
 * - Two executions streaming the SAME block id never share pending state or
 *   overwrite each other's trailing update; each owns its own timer.
 * - Block deletion (`cancelBlockEverywhere`) fans out across every live
 *   scheduler — the only sanctioned cross-execution operation.
 * - `dispose()` cancels the shared timer + RAF handles, unregisters from
 *   the live registry, and drops later `schedule` calls; in-flight
 *   barrier-tracked DB promises still settle.
 * - `flush()` + barrier preserves final-write ordering (trailing write is
 *   tracked, `quiesce()` resolves only after it lands), and a withheld RAF
 *   never blocks quiescence (RAF only mirrors to Redux, never SQLite).
 * - `drainMirrors()` runs withheld mirrors inline without another DB write
 *   (terminal projection completeness before dispose cancels RAF); cancel
 *   and dispose drop pending mirrors.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedWriteTarget } from '../streamWriteScheduler'
import { cancelBlockEverywhere, liveSchedulerCount, StreamWriteScheduler } from '../streamWriteScheduler'
import { WriteBarrier } from '../writeBarrier'

const THROTTLE_MS = 50

interface RecordedWrite {
  id: string
  update: any
  target: ResolvedWriteTarget
}

interface RecordedMirror {
  id: string
  update: any
  topicId?: string
}

interface Harness {
  scheduler: StreamWriteScheduler
  writes: RecordedWrite[]
  mirrors: RecordedMirror[]
  barrier: WriteBarrier
}

// One controllable RAF queue per test file: every scheduler created while the
// stubs are installed records here. Firing is explicit, so "withheld RAF"
// and "gate evaluated at frame time" are deterministic.
const pendingRafs = new Map<number, FrameRequestCallback>()
let rafSeq = 0

function fireRafs(): void {
  const pending = [...pendingRafs.entries()]
  pendingRafs.clear()
  for (const [, cb] of pending) {
    cb(0)
  }
}

function createScheduler(
  opts: {
    resendAttemptId?: string
    topicId?: string
    branchId?: string | null
    isLoaded?: () => boolean
    writeImpl?: (id: string, update: any, target: ResolvedWriteTarget) => Promise<unknown> | unknown
  } = {}
): Harness {
  const writes: RecordedWrite[] = []
  const mirrors: RecordedMirror[] = []
  const barrier = new WriteBarrier()
  const scheduler = new StreamWriteScheduler({
    throttleMs: THROTTLE_MS,
    resendAttemptId: opts.resendAttemptId,
    barrier,
    topicId: opts.topicId,
    branchId: opts.branchId,
    isLoaded: opts.isLoaded,
    performWrite: (id, update, target) => {
      writes.push({ id, update, target })
      return opts.writeImpl ? opts.writeImpl(id, update, target) : Promise.resolve()
    },
    mirrorToRedux: (id, update, topicId) => {
      mirrors.push({ id, update, topicId })
    }
  })
  return { scheduler, writes, mirrors, barrier }
}

describe('StreamWriteScheduler per-execution ownership', () => {
  const owned: StreamWriteScheduler[] = []

  beforeEach(() => {
    owned.length = 0
    pendingRafs.clear()
    rafSeq = 0
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafSeq += 1
      pendingRafs.set(rafSeq, cb)
      return rafSeq
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      pendingRafs.delete(id)
    })
  })

  afterEach(() => {
    for (const scheduler of owned) {
      scheduler.dispose()
    }
    owned.length = 0
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  function own(h: Harness): Harness {
    owned.push(h.scheduler)
    return h
  }

  it('leading write fires immediately with the execution bindings', () => {
    const h = own(createScheduler({ resendAttemptId: 'attempt-a', topicId: 't', branchId: 'br-a' }))
    h.scheduler.schedule('b-1', { content: 'first' })
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0]).toMatchObject({
      id: 'b-1',
      update: { content: 'first' },
      target: { resendAttemptId: 'attempt-a', topicId: 't', branchId: 'br-a' }
    })
    // A lone leading write leaves no timer behind.
    expect(vi.getTimerCount()).toBe(0)
  })

  it('forwards the caller-elected content-mirror flag and never infers it', () => {
    const h = own(createScheduler({}))
    // Ordinary write: the election is absent, so the target must say `false`
    // (persist and publish effects) even though the patch looks content-only.
    h.scheduler.schedule('b-text', { content: 'delta' })
    expect(h.writes[0]?.target.contentMirror).toBe(false)

    // Explicit election from the block-type-aware caller (BlockManager).
    h.scheduler.schedule('b-thinking', { content: 'delta', status: 'streaming' }, true)
    expect(h.writes[1]?.target.contentMirror).toBe(true)
  })

  it('trailing write carries the eligibility of the latest update (latest-wins)', async () => {
    const h = own(createScheduler({}))
    // Eligible leading content delta, then a non-eligible (tool-like) update
    // inside the window: the trailing write must fall back to the ordinary
    // persisting path, never keep the earlier exemption.
    h.scheduler.schedule('b-1', { content: 'content-delta' }, true)
    h.scheduler.schedule('b-1', { status: 'pending', metadata: { rawMcpToolResponse: {} } }, false)
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes).toHaveLength(2)
    expect(h.writes[0]?.target.contentMirror).toBe(true)
    expect(h.writes[1]?.target.contentMirror).toBe(false)
  })

  it('window updates are latest-wins: single trailing write with the last state', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'first' }, true)
    h.scheduler.schedule('b-1', { content: 'second' }, true)
    h.scheduler.schedule('b-1', { content: 'third' }, true)
    // Leading fired synchronously; intermediates collapsed into one pending.
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }])
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }, { content: 'third' }])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('multiple dirty blocks share a single timer armed for the earliest expiry', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'b1-first' }, true)
    h.scheduler.schedule('b-1', { content: 'b1-second' }, true)
    h.scheduler.schedule('b-2', { content: 'b2-first' }, true)
    h.scheduler.schedule('b-2', { content: 'b2-second' }, true)
    // Two dirty blocks, one shared timer.
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes).toEqual([
      expect.objectContaining({ id: 'b-1', update: { content: 'b1-first' } }),
      expect.objectContaining({ id: 'b-2', update: { content: 'b2-first' } }),
      expect.objectContaining({ id: 'b-1', update: { content: 'b1-second' } }),
      expect.objectContaining({ id: 'b-2', update: { content: 'b2-second' } })
    ])
  })

  it('the timer fires only due blocks and re-arms for the rest', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'b1-first' }, true)
    h.scheduler.schedule('b-1', { content: 'b1-second' }, true)
    await vi.advanceTimersByTimeAsync(30)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'b1-first' }])
    // b-2 starts a fresh window while b-1 is still dirty.
    h.scheduler.schedule('b-2', { content: 'b2-first' }, true)
    h.scheduler.schedule('b-2', { content: 'b2-second' }, true)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'b1-first' }, { content: 'b2-first' }])
    await vi.advanceTimersByTimeAsync(20)
    // b-1's window elapsed; b-2 still has 30ms left.
    expect(h.writes.map((w) => w.update)).toEqual([
      { content: 'b1-first' },
      { content: 'b2-first' },
      { content: 'b1-second' }
    ])
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(30)
    expect(h.writes.map((w) => w.update).at(-1)).toEqual({ content: 'b2-second' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a new window after expiry leads immediately again', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'first' })
    await vi.advanceTimersByTimeAsync(THROTTLE_MS + 10)
    h.scheduler.schedule('b-1', { content: 'second-window' })
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }, { content: 'second-window' }])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('flush releases the latest trailing write through the busy slot and clears the timer', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'first' }, true)
    h.scheduler.schedule('b-1', { content: 'second' }, true)
    h.scheduler.schedule('b-1', { content: 'third' }, true)
    expect(vi.getTimerCount()).toBe(1)
    h.scheduler.flush('b-1')
    // Only the leading write is produced while its slot is busy; the flushed
    // snapshot is released by that slot's settlement, never dropped.
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }])
    expect(vi.getTimerCount()).toBe(0)
    await h.barrier.quiesce()
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }, { content: 'third' }])
    // The flushed trailing never fires twice when the window elapses.
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes).toHaveLength(2)
  })

  it('flush on a clean block is a no-op', () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'only' })
    h.scheduler.flush('b-1')
    h.scheduler.flush('missing')
    expect(h.writes).toHaveLength(1)
  })

  it('flushAll writes every dirty block immediately in first-scheduled order', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'b1-first' }, true)
    h.scheduler.schedule('b-2', { content: 'b2-first' }, true)
    h.scheduler.schedule('b-1', { content: 'b1-second' }, true)
    h.scheduler.schedule('b-2', { content: 'b2-second' }, true)
    h.scheduler.flushAll()
    // Each block's leading write is already in flight; their tails are
    // released through independent slots and preserve first-scheduled order.
    expect(h.writes.map((w) => [w.id, w.update])).toEqual([
      ['b-1', { content: 'b1-first' }],
      ['b-2', { content: 'b2-first' }]
    ])
    expect(vi.getTimerCount()).toBe(0)
    await h.barrier.quiesce()
    expect(h.writes.map((w) => [w.id, w.update])).toEqual([
      ['b-1', { content: 'b1-first' }],
      ['b-2', { content: 'b2-first' }],
      ['b-1', { content: 'b1-second' }],
      ['b-2', { content: 'b2-second' }]
    ])
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes).toHaveLength(4)
  })

  it('cancel drops the trailing write and its RAF; the next schedule leads again', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'first' })
    h.scheduler.schedule('b-1', { content: 'second' })
    expect(pendingRafs.size).toBe(1)
    h.scheduler.cancel('b-1')
    expect(pendingRafs.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }])
    fireRafs()
    expect(h.mirrors).toHaveLength(0)
    // Fresh window: the next schedule leads immediately.
    h.scheduler.schedule('b-1', { content: 'after-cancel' })
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }, { content: 'after-cancel' }])
  })

  it('two executions on the same block keep independent trailing context and timers', async () => {
    const a = own(createScheduler({ resendAttemptId: 'attempt-a', topicId: 't', branchId: 'br-a' }))
    const b = own(createScheduler({ resendAttemptId: 'attempt-b', topicId: 't', branchId: 'br-b' }))

    a.scheduler.schedule('b-1', { content: 'a-first' })
    b.scheduler.schedule('b-1', { content: 'b-first' })

    // Leading edge fires synchronously per scheduler: each execution's own
    // attempt/route travels with its own write — never a shared trailing mix.
    expect(a.writes).toHaveLength(1)
    expect(a.writes[0]).toMatchObject({
      id: 'b-1',
      update: { content: 'a-first' },
      target: { resendAttemptId: 'attempt-a', topicId: 't', branchId: 'br-a' }
    })
    expect(b.writes).toHaveLength(1)
    expect(b.writes[0]).toMatchObject({
      id: 'b-1',
      update: { content: 'b-first' },
      target: { resendAttemptId: 'attempt-b', topicId: 't', branchId: 'br-b' }
    })
  })

  it('cancelling one execution leaves the other execution pending write intact', async () => {
    const a = own(createScheduler({ resendAttemptId: 'attempt-a' }))
    const b = own(createScheduler({ resendAttemptId: 'attempt-b' }))
    // Two rapid updates per execution: leading fires, trailing stays pending.
    a.scheduler.schedule('b-1', { content: 'a-1' })
    a.scheduler.schedule('b-1', { content: 'a-2' })
    b.scheduler.schedule('b-1', { content: 'b-1' })
    b.scheduler.schedule('b-1', { content: 'b-2' })
    a.scheduler.cancel('b-1')
    a.scheduler.flush('b-1')
    b.scheduler.flush('b-1')
    await b.barrier.quiesce()
    // A keeps only its leading write; B keeps leading + released trailing.
    expect(a.writes.map((w) => w.update)).toEqual([{ content: 'a-1' }])
    expect(b.writes.map((w) => w.update)).toEqual([{ content: 'b-1' }, { content: 'b-2' }])
    expect(b.writes[1].target.resendAttemptId).toBe('attempt-b')
  })

  it('each execution owns its own timer', () => {
    const a = own(createScheduler({ resendAttemptId: 'attempt-a' }))
    const b = own(createScheduler({ resendAttemptId: 'attempt-b' }))
    a.scheduler.schedule('b-1', { content: 'a-1' })
    a.scheduler.schedule('b-1', { content: 'a-2' })
    b.scheduler.schedule('b-1', { content: 'b-1' })
    b.scheduler.schedule('b-1', { content: 'b-2' })
    expect(vi.getTimerCount()).toBe(2)
  })

  it('deletion cancel fans out to every live scheduler but a later execution still works', async () => {
    const a = own(createScheduler({ resendAttemptId: 'attempt-a' }))
    const b = own(createScheduler({ resendAttemptId: 'attempt-b' }))
    a.scheduler.schedule('b-del', { content: 'a-1' })
    a.scheduler.schedule('b-del', { content: 'a-2' })
    b.scheduler.schedule('b-del', { content: 'b-1' })
    b.scheduler.schedule('b-del', { content: 'b-2' })
    cancelBlockEverywhere('b-del')
    a.scheduler.flush('b-del')
    b.scheduler.flush('b-del')
    // Only the already-fired leading writes remain; both pending trailing
    // writes were dropped by the deletion cancel.
    expect(a.writes.map((w) => w.update)).toEqual([{ content: 'a-1' }])
    expect(b.writes.map((w) => w.update)).toEqual([{ content: 'b-1' }])
    // A later execution reusing the block id is unaffected.
    const c = own(createScheduler({ resendAttemptId: 'attempt-c' }))
    c.scheduler.schedule('b-del', { content: 'c-1' })
    c.scheduler.schedule('b-del', { content: 'c-2' })
    c.scheduler.flush('b-del')
    await c.barrier.quiesce()
    expect(c.writes.map((w) => w.update)).toEqual([{ content: 'c-1' }, { content: 'c-2' }])
    expect(c.writes[0].target.resendAttemptId).toBe('attempt-c')
  })

  it('flushAll after a deletion cancel writes nothing', () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'first' })
    h.scheduler.schedule('b-1', { content: 'second' })
    cancelBlockEverywhere('b-1')
    h.scheduler.flushAll()
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }])
  })

  it('dispose cancels the pending timer + RAF, unregisters, and drops later writes', async () => {
    const liveBefore = liveSchedulerCount()
    const h = own(createScheduler({}))
    expect(liveSchedulerCount()).toBe(liveBefore + 1)

    h.scheduler.schedule('b-1', { content: 'first' })
    h.scheduler.schedule('b-1', { content: 'second' })
    // Leading fired; trailing + RAF mirror still pending.
    expect(h.writes).toHaveLength(1)
    expect(pendingRafs.size).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    // afterEach also disposes; disposing twice is a no-op by contract.
    h.scheduler.dispose()
    expect(h.scheduler.isDisposed).toBe(true)
    expect(liveSchedulerCount()).toBe(liveBefore)
    expect(pendingRafs.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    // Flushing or scheduling after dispose produces nothing, and firing the
    // (cancelled) RAF queue mirrors nothing.
    h.scheduler.flush('b-1')
    h.scheduler.flushAll()
    h.scheduler.schedule('b-1', { content: 'after-dispose' })
    fireRafs()
    await Promise.resolve()

    expect(h.writes).toHaveLength(1)
    expect(h.mirrors).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(THROTTLE_MS * 2)
    expect(h.writes).toHaveLength(1)
  })

  it('flushAll barrier covers the busy slot and the tail it has not produced yet', async () => {
    const releases: Array<() => void> = []
    const h = own(
      createScheduler({
        writeImpl: () =>
          new Promise<void>((resolve) => {
            releases.push(resolve)
          })
      })
    )
    h.scheduler.schedule('b-1', { content: 'leading' }, true)
    h.scheduler.schedule('b-1', { content: 'trailing' }, true)
    h.scheduler.flushAll()
    // The trailing snapshot is due but no second write is produced while the
    // leading slot is busy. One barrier chain covers both the in-flight write
    // and the not-yet-produced tail.
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'leading' }])
    expect(h.barrier.pendingCount).toBe(1)
    let quiesced = false
    const quiesce = h.barrier.quiesce().then(() => {
      quiesced = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(quiesced).toBe(false)

    // Releasing the leading write produces the latest tail; quiescence still
    // holds until that new promise settles.
    releases[0]()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'leading' }, { content: 'trailing' }])
    expect(quiesced).toBe(false)

    releases[1]()
    await quiesce
    expect(quiesced).toBe(true)
    expect(h.barrier.pendingCount).toBe(0)
  })

  it('rejected writes settle quiescence without an unhandled rejection', async () => {
    let calls = 0
    const h = own(
      createScheduler({
        writeImpl: () => {
          calls += 1
          if (calls === 1) {
            return Promise.reject(new Error('db async boom'))
          }
          throw new Error('db sync boom')
        }
      })
    )
    // Leading rejects async; the trailing timer write throws synchronously
    // out of the persistence callback — both must take the same rejected
    // path: tracked on the barrier, observed, never escaping the caller.
    h.scheduler.schedule('b-1', { content: 'first' }, true)
    h.scheduler.schedule('b-1', { content: 'second' }, true)
    expect(h.writes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }, { content: 'second' }])
    // Quiescence resolves after both rejections settle — never rejects, and
    // neither rejection surfaces as unhandled (vitest fails the run on
    // those). The throwing write never breaks the timer loop, so the
    // scheduler stays live for the next window.
    await h.barrier.quiesce()
    expect(h.barrier.pendingCount).toBe(0)
    // A new window after the rejections: the next schedule leads again.
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    h.scheduler.schedule('b-1', { content: 'aftermath' })
    expect(h.writes).toHaveLength(3)
    await h.barrier.quiesce()
  })

  it('a withheld RAF never blocks barrier quiescence', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'chunk' })
    expect(pendingRafs.size).toBe(1)

    // Never fire the RAF queue: the DB write is tracked, the mirror is not.
    await h.barrier.quiesce()
    expect(h.writes).toHaveLength(1)
    expect(h.mirrors).toHaveLength(0)

    // Firing later still mirrors without producing another DB write.
    fireRafs()
    expect(h.mirrors).toHaveLength(1)
    expect(h.writes).toHaveLength(1)
  })

  it('drainMirrors runs withheld mirrors inline without another DB write', () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'chunk' })
    expect(pendingRafs.size).toBe(1)
    expect(h.writes).toHaveLength(1)

    // No frame fired: drain publishes the mirror inline, DB untouched.
    h.scheduler.drainMirrors()
    expect(h.mirrors).toHaveLength(1)
    expect(h.mirrors[0]).toMatchObject({ id: 'b-1', update: { content: 'chunk' } })
    expect(h.writes).toHaveLength(1)
    expect(pendingRafs.size).toBe(0)

    // The drained RAF never fires twice.
    fireRafs()
    expect(h.mirrors).toHaveLength(1)
    expect(h.writes).toHaveLength(1)
  })

  it('drainMirrors after cancel or dispose mirrors nothing', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'cancelled' })
    h.scheduler.cancel('b-1')
    h.scheduler.drainMirrors()
    expect(h.mirrors).toHaveLength(0)

    h.scheduler.schedule('b-2', { content: 'disposed' })
    h.scheduler.dispose()
    h.scheduler.drainMirrors()
    fireRafs()
    await Promise.resolve()
    expect(h.mirrors).toHaveLength(0)
  })

  it('drainMirrors keeps the pending trailing write (DB still fires on time)', async () => {
    const h = own(createScheduler({}))
    h.scheduler.schedule('b-1', { content: 'first' }, true)
    h.scheduler.schedule('b-1', { content: 'second' }, true)
    h.scheduler.drainMirrors()
    expect(h.mirrors.map((m) => m.update)).toEqual([{ content: 'first' }])
    // The trailing DB write is untouched by the drain and still fires.
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'first' }, { content: 'second' }])
    fireRafs()
    expect(h.mirrors.map((m) => m.update)).toEqual([{ content: 'first' }, { content: 'second' }])
  })

  it('the mirror gate is evaluated when the RAF runs, not at call time', () => {
    let loaded = true
    const h = own(createScheduler({ isLoaded: () => loaded }))
    h.scheduler.schedule('b-1', { content: 'chunk' })

    // Topic evicted between the call and the frame: mirror stops, DB stands.
    loaded = false
    fireRafs()

    expect(h.writes).toHaveLength(1)
    expect(h.mirrors).toHaveLength(0)
  })

  it('execution-bound values flow straight through with no per-call override', async () => {
    const mirrorGate = vi.fn(() => true)
    const h = own(
      createScheduler({
        resendAttemptId: 'attempt-exec',
        topicId: 't-exec',
        branchId: 'br-exec',
        isLoaded: mirrorGate
      })
    )
    h.scheduler.schedule('b-1', { content: 'leading' })
    h.scheduler.schedule('b-1', { content: 'trailing' })
    h.scheduler.flush('b-1')
    fireRafs()
    await h.barrier.quiesce()

    // Leading and trailing writes both carry the execution bindings; only the
    // latest (trailing) mirror survives, since a newer write cancels the
    // withheld RAF before scheduling its own.
    expect(h.writes).toHaveLength(2)
    for (const write of h.writes) {
      expect(write.target).toEqual({
        resendAttemptId: 'attempt-exec',
        topicId: 't-exec',
        branchId: 'br-exec',
        contentMirror: false
      })
    }
    expect(mirrorGate).toHaveBeenCalled()
    expect(h.mirrors).toHaveLength(1)
    expect(h.mirrors[0]).toMatchObject({ id: 'b-1', update: { content: 'trailing' } })
  })
  it('slow storage keeps one DB write per block while the mirror advances on cadence', async () => {
    const releases: Array<() => void> = []
    const h = own(
      createScheduler({
        writeImpl: () =>
          new Promise<void>((resolve) => {
            releases.push(resolve)
          })
      })
    )
    h.scheduler.schedule('b-a', { content: 'a1' }, true)
    h.scheduler.schedule('b-a', { content: 'a2' }, true)
    h.scheduler.schedule('b-b', { content: 'b1' }, true)
    h.scheduler.schedule('b-b', { content: 'b2' }, true)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'a1' }, { content: 'b1' }])

    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    fireRafs()
    expect(h.mirrors.map((m) => m.update)).toEqual([{ content: 'a2' }, { content: 'b2' }])
    // DB is still blocked, but the next display window is not.
    h.scheduler.schedule('b-a', { content: 'a3' }, true)
    h.scheduler.schedule('b-b', { content: 'b3' }, true)
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    fireRafs()
    expect(h.writes).toHaveLength(2)
    expect(h.mirrors.map((m) => m.update)).toEqual([
      { content: 'a2' },
      { content: 'b2' },
      { content: 'a3' },
      { content: 'b3' }
    ])

    releases[0]()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.writes[2]).toMatchObject({ id: 'b-a', update: { content: 'a3' } })
    releases[1]()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.writes[3]).toMatchObject({ id: 'b-b', update: { content: 'b3' } })
    releases[2]()
    releases[3]()
    await h.barrier.quiesce()
    expect(h.writes.map((w) => [w.id, w.update])).toEqual([
      ['b-a', { content: 'a1' }],
      ['b-b', { content: 'b1' }],
      ['b-a', { content: 'a3' }],
      ['b-b', { content: 'b3' }]
    ])
  })

  it('a rejected busy slot still releases its latest tail without deadlock', async () => {
    let calls = 0
    const h = own(
      createScheduler({
        writeImpl: () => {
          calls += 1
          if (calls === 1) {
            return Promise.reject(new Error('async bus rejection'))
          }
          throw new Error('sync tail rejection')
        }
      })
    )
    h.scheduler.schedule('b-1', { content: 'leading' }, true)
    h.scheduler.schedule('b-1', { content: 'latest' }, true)
    h.scheduler.flushAll()
    expect(h.writes).toHaveLength(1)
    // The rejection unlocks the chain; the sync throw from the tail is
    // observed the same way. Neither escapes, and quiescence still resolves.
    await h.barrier.quiesce()
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'leading' }, { content: 'latest' }])
    expect(h.barrier.pendingCount).toBe(0)
  })

  it('cancel, cross-execution delete and dispose drop slow tails; in-flight writes settle only', async () => {
    const gate = () => {
      const releases: Array<() => void> = []
      return {
        releases,
        write: () =>
          new Promise<void>((resolve) => {
            releases.push(resolve)
          })
      }
    }
    const aGate = gate()
    const bGate = gate()
    const cGate = gate()
    const a = own(createScheduler({ writeImpl: aGate.write }))
    const b = own(createScheduler({ writeImpl: bGate.write }))
    const c = own(createScheduler({ writeImpl: cGate.write }))
    for (const h of [a, b, c]) {
      h.scheduler.schedule('b-del', { content: 'leading' })
      h.scheduler.schedule('b-del', { content: 'tail' })
    }

    a.scheduler.cancel('b-del')
    cancelBlockEverywhere('b-del') // b's pending state is dropped too
    c.scheduler.dispose()
    // A late schedule on a deleted id cannot recreate the block on the same
    // execution; a different execution owns a fresh scheduler instead.
    a.scheduler.schedule('b-del', { content: 'resurrect' })
    b.scheduler.schedule('b-del', { content: 'resurrect' })
    for (const h of [a, b, c]) {
      h.scheduler.flushAll()
    }
    await vi.advanceTimersByTimeAsync(THROTTLE_MS * 2)
    fireRafs()
    for (const gate of [aGate, bGate, cGate]) {
      gate.releases[0]()
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(a.writes.map((w) => w.update)).toEqual([{ content: 'leading' }])
    expect(b.writes.map((w) => w.update)).toEqual([{ content: 'leading' }])
    expect(c.writes.map((w) => w.update)).toEqual([{ content: 'leading' }])
    expect([...a.mirrors, ...b.mirrors, ...c.mirrors]).toHaveLength(0)
    await Promise.all([a.barrier.quiesce(), b.barrier.quiesce(), c.barrier.quiesce()])
  })

  it('non-mirror structural patches stay ordered and are never overwritten by content deltas', async () => {
    const releases: Array<() => void> = []
    const h = own(
      createScheduler({
        writeImpl: () =>
          new Promise<void>((resolve) => {
            releases.push(resolve)
          })
      })
    )
    h.scheduler.schedule('b-1', { content: 'content-1' }, true)
    h.scheduler.schedule('b-1', { status: 'pending', metadata: { rawMcpToolResponse: {} } }, false)
    h.scheduler.schedule('b-1', { content: 'content-2' }, true)
    h.scheduler.flushAll()
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'content-1' }])

    releases[0]()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.writes[1]?.update).toEqual({ status: 'pending', metadata: { rawMcpToolResponse: {} } })
    expect(h.writes[1]?.target.contentMirror).toBe(false)

    releases[1]()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.writes[2]?.update).toEqual({ content: 'content-2' })
    expect(h.writes[2]?.target.contentMirror).toBe(true)

    releases[2]()
    await h.barrier.quiesce()
    expect(h.writes).toHaveLength(3)
  })

  it('immediate authoritative save waits for the busy slot, drops older tails, and orders later deltas', async () => {
    const releases: Array<() => void> = []
    const immediateReleases: Array<() => void> = []
    const immediateEvents: string[] = []
    const h = own(
      createScheduler({
        writeImpl: () =>
          new Promise<void>((resolve) => {
            releases.push(resolve)
          })
      })
    )
    h.scheduler.schedule('b-1', { content: 'stale' }, true)
    h.scheduler.schedule('b-1', { content: 'newer-but-superseded' }, true)
    const done = h.scheduler.enqueueImmediateWrite('b-1', () => {
      immediateEvents.push('immediate-start')
      return new Promise<void>((resolve) => {
        immediateReleases.push(resolve)
      })
    })
    let quiesced = false
    const quiesce = h.barrier.quiesce().then(() => {
      quiesced = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'stale' }])
    expect(immediateEvents).toEqual([])

    releases[0]()
    await vi.advanceTimersByTimeAsync(0)
    expect(immediateEvents).toEqual(['immediate-start'])
    // The queued streaming tail was superseded; it never reaches DB.
    expect(h.writes).toHaveLength(1)
    expect(quiesced).toBe(false)

    h.scheduler.schedule('b-1', { content: 'after-immediate' }, true)
    // A fresh streaming delta keeps the normal 50ms cadence even while the
    // immediate save owns the write slot.
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes).toHaveLength(1)

    immediateReleases[0]()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.writes[1]?.update).toEqual({ content: 'after-immediate' })
    expect(quiesced).toBe(false)

    releases[1]()
    await quiesce
    await done
    expect(quiesced).toBe(true)
    expect(h.barrier.pendingCount).toBe(0)
  })

  it('immediate write throws are observed without unlocking quiescence early', async () => {
    const releases: Array<() => void> = []
    const h = own(
      createScheduler({
        writeImpl: () =>
          new Promise<void>((resolve) => {
            releases.push(resolve)
          })
      })
    )
    h.scheduler.schedule('b-1', { content: 'leading' }, true)
    const syncDone = h.scheduler.enqueueImmediateWrite('b-1', () => {
      throw new Error('sync immediate boom')
    })
    h.scheduler.schedule('b-1', { content: 'tail' }, true)
    releases[0]()
    // The sync throw settles the immediate chain; the next ordinary delta
    // still waits for its throttle window before taking the free slot.
    await vi.advanceTimersByTimeAsync(THROTTLE_MS)
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'leading' }, { content: 'tail' }])
    releases[1]()
    await Promise.all([syncDone, h.barrier.quiesce()])

    const asyncDone = h.scheduler.enqueueImmediateWrite('b-1', () => Promise.reject(new Error('async immediate boom')))
    await Promise.all([asyncDone, h.barrier.quiesce()])
    expect(h.barrier.pendingCount).toBe(0)
  })

  it('cancel and dispose drop queued immediate writes; a post-dispose direct save still runs', async () => {
    const releases: Array<() => void> = []
    const h = own(
      createScheduler({
        writeImpl: () =>
          new Promise<void>((resolve) => {
            releases.push(resolve)
          })
      })
    )
    const immediate = vi.fn()
    h.scheduler.schedule('b-del', { content: 'leading' }, true)
    h.scheduler.schedule('b-del', { content: 'tail' }, true)
    const dropped = h.scheduler.enqueueImmediateWrite('b-del', immediate)
    h.scheduler.cancel('b-del')
    releases[0]()
    await h.barrier.quiesce()
    await dropped
    expect(immediate).not.toHaveBeenCalled()
    expect(h.writes.map((w) => w.update)).toEqual([{ content: 'leading' }])

    h.scheduler.schedule('b-dispose', { content: 'leading' }, true)
    h.scheduler.schedule('b-dispose', { content: 'tail' }, true)
    const disposedDrop = h.scheduler.enqueueImmediateWrite('b-dispose', immediate)
    h.scheduler.dispose()
    releases[1]()
    await disposedDrop
    expect(immediate).not.toHaveBeenCalled()

    const direct = vi.fn()
    await h.scheduler.enqueueImmediateWrite('b-after-dispose', direct)
    expect(direct).toHaveBeenCalledTimes(1)
  })
})
