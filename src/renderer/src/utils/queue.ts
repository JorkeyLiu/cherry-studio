import { endTrace } from '@renderer/services/SpanManagerService'
import PQueue from 'p-queue'

import { notifyQueueIdle } from './queueIdle'

// Queue configuration - managed by topic
const requestQueues: { [topicId: string]: PQueue } = {}

/**
 * Lifecycle: per-topic PQueues are reclaimed when idle via an identity-safe
 * check in the queue's own idle listener: only if the registry still holds
 * the same queue object for that topic and it has neither pending nor
 * waiting work is the entry removed (before the idle notification, so
 * observers see the reclaimed state). A stale queue instance — e.g. one a
 * caller still holds after reclamation or after an explicit clear — can
 * neither delete the current queue for its topic nor fire a false idle
 * notification for it. This bounds the registry to topics with in-flight or
 * queued work. Callers must not hold a queue across an await and enqueue
 * later; fetch the queue immediately before adding work.
 */
const reclaimIdleQueue = (topicId: string, queue: PQueue): boolean => {
  if (requestQueues[topicId] !== queue) return false
  if (queue.pending === 0 && queue.size === 0) {
    delete requestQueues[topicId]
  }
  return true
}

/**
 * Get or create a queue for a specific topic
 * @param topicId The ID of the topic
 * @param options
 * @returns A PQueue instance for the topic
 */
export const getTopicQueue = (topicId: string, options = {}): PQueue => {
  if (!requestQueues[topicId]) {
    const queue: PQueue = new PQueue(options).addListener('idle', () => {
      // Identity-safe reclamation first: a stale instance must not delete
      // the topic's current queue or announce an idle that is not its own.
      if (!reclaimIdleQueue(topicId, queue)) return
      endTrace({ topicId })
      notifyQueueIdle(topicId)
    })
    requestQueues[topicId] = queue
  }
  return requestQueues[topicId]
}

/**
 * Clear the queue for a specific topic
 * @param topicId The ID of the topic
 */
export const clearTopicQueue = (topicId: string): void => {
  if (requestQueues[topicId]) {
    requestQueues[topicId].clear()
    delete requestQueues[topicId]
  }
}

/**
 * Clear all topic queues
 */
export const clearAllQueues = (): void => {
  Object.keys(requestQueues).forEach((topicId) => {
    requestQueues[topicId].clear()
    delete requestQueues[topicId]
  })
}

/**
 * Check if a topic has pending requests
 * @param topicId The ID of the topic
 * @returns True if the topic has pending requests
 */
export const hasTopicPendingRequests = (topicId: string): boolean => {
  return requestQueues[topicId]?.size > 0 || requestQueues[topicId]?.pending > 0
}

/**
 * Get the number of pending requests for a topic
 * @param topicId The ID of the topic
 * @returns The number of pending requests
 */
export const getTopicPendingRequestCount = (topicId: string): number => {
  if (!requestQueues[topicId]) {
    return 0
  }
  return requestQueues[topicId].size + requestQueues[topicId].pending
}

/**
 * Wait for all pending requests in a topic queue to complete
 * @param topicId The ID of the topic
 */
export const waitForTopicQueue = async (topicId: string): Promise<void> => {
  // Drain loop: after one queue goes idle it may already have been reclaimed
  // and replaced by a new queue carrying work admitted at the idle boundary.
  // Re-resolve by topic each round and only return once no queue, or an
  // empty queue, is registered — never create a queue just to check it.
  while (true) {
    const queue = requestQueues[topicId]
    if (!queue) return
    await queue.onIdle()
    const current = requestQueues[topicId]
    if (!current || (current.pending === 0 && current.size === 0)) return
  }
}

// Test-only introspection helpers (not a cleanup API).
export const __test_hasTopicQueue = (topicId: string): boolean => requestQueues[topicId] !== undefined
export const __test_getTopicQueue = (topicId: string): PQueue | undefined => requestQueues[topicId]
