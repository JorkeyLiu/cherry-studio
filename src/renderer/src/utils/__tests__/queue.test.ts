/**
 * Real-path tests for the per-topic execution request queue (`queue.ts`).
 *
 * Exercises the actual PQueue-backed registry — no queue mock — covering the
 * identity-safe idle reclamation: the same instance is reused while work is
 * in flight, the entry is deleted once the queue goes idle (with the idle
 * notification and trace end still fired for the owning instance), and a
 * stale instance completing later work can neither delete the topic's
 * current queue nor announce a false idle for it.
 */

import { endTrace } from '@renderer/services/SpanManagerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __test_getTopicQueue,
  __test_hasTopicQueue,
  getTopicPendingRequestCount,
  getTopicQueue,
  hasTopicPendingRequests,
  waitForTopicQueue
} from '../queue'
import { registerQueueIdleCallback } from '../queueIdle'

vi.mock('@renderer/services/SpanManagerService', () => ({
  endTrace: vi.fn()
}))

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const gate = (): { promise: Promise<void>; release: () => void } => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

describe('queue — per-topic execution request queue', () => {
  let idleTopics: string[]
  let unsubscribeIdle: () => void

  beforeEach(() => {
    vi.mocked(endTrace).mockClear()
    idleTopics = []
    unsubscribeIdle = registerQueueIdleCallback((topicId) => {
      idleTopics.push(topicId)
    })
  })

  afterEach(() => {
    unsubscribeIdle()
  })

  it('reuses the same queue instance while work is in flight', async () => {
    const topicId = 't-queue-reuse'
    const first = getTopicQueue(topicId)
    const { promise, release } = gate()
    void first.add(() => promise)
    await flush()

    expect(getTopicQueue(topicId)).toBe(first)
    expect(__test_getTopicQueue(topicId)).toBe(first)
    expect(hasTopicPendingRequests(topicId)).toBe(true)
    expect(getTopicPendingRequestCount(topicId)).toBe(1)

    release()
    await first.onIdle()
    await flush()
  })

  it('deletes the queue entry once idle, after firing trace end and idle notification', async () => {
    const topicId = 't-queue-reclaim'
    const queue = getTopicQueue(topicId)
    await queue.add(async () => undefined)
    await queue.onIdle()
    await flush()

    expect(__test_hasTopicQueue(topicId)).toBe(false)
    expect(__test_getTopicQueue(topicId)).toBeUndefined()
    expect(hasTopicPendingRequests(topicId)).toBe(false)
    expect(getTopicPendingRequestCount(topicId)).toBe(0)
    expect(idleTopics).toEqual([topicId])
    expect(endTrace).toHaveBeenCalledTimes(1)
    expect(endTrace).toHaveBeenCalledWith({ topicId })

    // The next fetch creates a fresh instance for the topic.
    const fresh = getTopicQueue(topicId)
    expect(fresh).not.toBe(queue)
    expect(__test_getTopicQueue(topicId)).toBe(fresh)
    await fresh.add(async () => undefined)
    await fresh.onIdle()
    await flush()
    expect(__test_hasTopicQueue(topicId)).toBe(false)
  })

  it('reclaiming one topic leaves other topics untouched', async () => {
    const queueA = getTopicQueue('t-queue-multi-a')
    const queueB = getTopicQueue('t-queue-multi-b')
    const { promise, release } = gate()
    void queueB.add(() => promise)
    await flush()

    await queueA.add(async () => undefined)
    await queueA.onIdle()
    await flush()

    expect(__test_hasTopicQueue('t-queue-multi-a')).toBe(false)
    expect(__test_getTopicQueue('t-queue-multi-b')).toBe(queueB)
    expect(hasTopicPendingRequests('t-queue-multi-b')).toBe(true)

    release()
    await queueB.onIdle()
    await flush()
    expect(__test_hasTopicQueue('t-queue-multi-b')).toBe(false)
  })

  it('a stale instance completing later work does not delete the current queue or announce idle', async () => {
    const topicId = 't-queue-stale'
    const stale = getTopicQueue(topicId)
    await stale.add(async () => undefined)
    await stale.onIdle()
    await flush()
    expect(__test_hasTopicQueue(topicId)).toBe(false)
    expect(idleTopics).toEqual([topicId])

    // A new instance becomes the topic's current queue and carries live work.
    const current = getTopicQueue(topicId)
    expect(current).not.toBe(stale)
    const { promise, release } = gate()
    void current.add(() => promise)
    await flush()

    // The held stale reference runs work to completion; its idle must be
    // invisible to the topic's current queue and idle observers.
    await stale.add(async () => undefined)
    await stale.onIdle()
    await flush()

    expect(__test_getTopicQueue(topicId)).toBe(current)
    expect(hasTopicPendingRequests(topicId)).toBe(true)
    expect(getTopicPendingRequestCount(topicId)).toBe(1)
    expect(idleTopics).toEqual([topicId])
    expect(endTrace).toHaveBeenCalledTimes(1)

    release()
    await current.onIdle()
    await flush()
    expect(__test_hasTopicQueue(topicId)).toBe(false)
    expect(idleTopics).toEqual([topicId, topicId])
  })

  it('waitForTopicQueue resolves immediately when no queue is registered', async () => {
    await expect(waitForTopicQueue('t-queue-absent')).resolves.toBeUndefined()
    // Waiting must not create a queue as a side effect.
    expect(__test_hasTopicQueue('t-queue-absent')).toBe(false)
  })

  it('waitForTopicQueue also waits for work admitted at the idle boundary', async () => {
    const topicId = 't-queue-boundary'
    const queue = getTopicQueue(topicId)
    const second = gate()
    let secondDone = false

    // The first task admits the second from within its own run, so the
    // queue never goes idle between them; the waiter must outlast both.
    void queue.add(async () => {
      void queue.add(async () => {
        await second.promise
        secondDone = true
      })
    })

    let waited = false
    const waiting = waitForTopicQueue(topicId).then(() => {
      waited = true
    })

    await flush()
    await flush()
    expect(waited).toBe(false)
    expect(getTopicPendingRequestCount(topicId)).toBe(1)

    second.release()
    await waiting
    expect(waited).toBe(true)
    expect(secondDone).toBe(true)
    await flush()
    expect(__test_hasTopicQueue(topicId)).toBe(false)
  })
})
