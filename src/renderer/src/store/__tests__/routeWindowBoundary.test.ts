import { applyWindowTransition, type MessageWindow } from '@renderer/pages/home/Messages/messageWindow'
import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus, UserMessageStatus } from '@renderer/types/newMessage'
import type { TopicSegment } from '@renderer/types/topicSegment'
import type { FetchMessagesWindowResponse } from '@shared/chatDb'
import { describe, expect, it } from 'vitest'

import residentRegistryReducer, {
  bumpGeneration,
  publishResidentComplete,
  publishWindowBoundary,
  type ResidentRegistryState,
  RETENTION_EVICT,
  retentionEvict,
  selectRouteWindowBoundary
} from '../residentRegistry'

const message = (id: string, role: Message['role'] = 'user'): Message => ({
  id,
  role,
  assistantId: 'assistant',
  topicId: 't1',
  createdAt: '2026-07-19T00:00:00.000Z',
  status: role === 'user' ? UserMessageStatus.SUCCESS : AssistantMessageStatus.SUCCESS,
  blocks: []
})

const projection = (prefix: string, count: number): Message[] =>
  Array.from({ length: count }, (_, i) => message(`${prefix}${i}`))

const windowResponse = (
  topicId: string,
  messages: Message[],
  flags: { hasMoreBefore: boolean; hasMoreAfter: boolean }
): FetchMessagesWindowResponse =>
  ({
    messages: messages as unknown as FetchMessagesWindowResponse['messages'],
    blocks: [],
    mutableMessageIds: [],
    window: {
      kind: 'latest',
      completeness: 'window',
      topicId,
      anchorMessageId: null,
      requested: { limit: Math.max(1, Math.min(100, messages.length)) },
      firstMessageId: messages[0]?.id ?? null,
      lastMessageId: messages.at(-1)?.id ?? null,
      returnedCount: messages.length,
      hasMoreBefore: flags.hasMoreBefore,
      hasMoreAfter: flags.hasMoreAfter
    }
  }) as unknown as FetchMessagesWindowResponse

describe('retained window boundary: route, generation and endpoint scope', () => {
  const TOPIC = 't1'
  const SOURCE_ROUTE = 'branch-source'
  const TARGET_ROUTE = 'branch-target'
  const SOURCE_ROWS = projection('s', 6)
  const TARGET_ROWS = projection('t', 6)

  const publishSourceRead = (registry: ResidentRegistryState): ResidentRegistryState => {
    let state = residentRegistryReducer(registry, bumpGeneration(TOPIC))
    state = residentRegistryReducer(
      state,
      publishResidentComplete({
        topicId: TOPIC,
        generation: 1,
        windowResponse: windowResponse(TOPIC, SOURCE_ROWS, { hasMoreBefore: false, hasMoreAfter: false }),
        segments: [] as TopicSegment[],
        route: SOURCE_ROUTE,
        routeGeneration: 3
      })
    )
    return state
  }

  it('keeps the route, generation and read-window endpoints on the published record', () => {
    const state = publishSourceRead({ entries: {} })
    const record = state.entries[TOPIC]?.windowCompleteness

    expect(record).toEqual({
      hasMoreBefore: false,
      hasMoreAfter: false,
      route: SOURCE_ROUTE,
      routeGeneration: 3,
      oldestMessageId: 's0',
      newestMessageId: 's5'
    })
  })

  it('returns the record only for the route and route generation it was read for', () => {
    const residentRegistry = publishSourceRead({ entries: {} })

    const sameRoute = selectRouteWindowBoundary(
      { residentRegistry, topicBranch: { routeGenerationByTopic: { t1: 3 } } },
      TOPIC,
      SOURCE_ROUTE,
      3
    )
    expect(sameRoute?.hasMoreBefore).toBe(false)
    expect(sameRoute?.oldestMessageId).toBe('s0')

    // Another route's read is not authority for the displayed route.
    expect(
      selectRouteWindowBoundary(
        { residentRegistry, topicBranch: { routeGenerationByTopic: { t1: 3 } } },
        TOPIC,
        TARGET_ROUTE,
        3
      )
    ).toBeUndefined()
    expect(
      selectRouteWindowBoundary(
        { residentRegistry, topicBranch: { routeGenerationByTopic: { t1: 3 } } },
        TOPIC,
        null,
        3
      )
    ).toBeUndefined()
    // Away-and-back excursion: identical route value, advanced generation.
    expect(
      selectRouteWindowBoundary(
        { residentRegistry, topicBranch: { routeGenerationByTopic: { t1: 5 } } },
        TOPIC,
        SOURCE_ROUTE,
        5
      )
    ).toBeUndefined()
  })

  it('route-gates first-load assembly, and endpoint-gates the flags it applies', () => {
    const residentRegistry = publishSourceRead({ entries: {} })
    const state = { residentRegistry, topicBranch: { routeGenerationByTopic: { t1: 3 } } }

    // Displayed route is the target: the source route's record is not usable, so
    // no paging end is claimed (the projection is assembled without authority).
    expect(selectRouteWindowBoundary(state, TOPIC, TARGET_ROUTE, 3)).toBeUndefined()

    // Re-published for the displayed route with its own read rows: the boundary
    // applies to exactly that projection.
    let next = residentRegistryReducer(
      residentRegistry,
      publishWindowBoundary({
        topicId: TOPIC,
        route: TARGET_ROUTE,
        routeGeneration: 3,
        window: windowResponse(TOPIC, TARGET_ROWS, { hasMoreBefore: false, hasMoreAfter: true }).window
      })
    )
    const record = selectRouteWindowBoundary(
      { residentRegistry: next, topicBranch: { routeGenerationByTopic: { t1: 3 } } },
      TOPIC,
      TARGET_ROUTE,
      3
    )
    expect(record?.oldestMessageId).toBe('t0')
    expect(record?.newestMessageId).toBe('t5')

    const sameProjection: MessageWindow = (() => {
      const outcome = applyWindowTransition({
        kind: 'initial',
        messages: TARGET_ROWS,
        budget: 10,
        authoritative: record
          ? {
              hasMoreBefore: record.hasMoreBefore,
              hasMoreAfter: record.hasMoreAfter,
              oldestMessageId: record.oldestMessageId,
              newestMessageId: record.newestMessageId
            }
          : undefined
      })
      if (outcome.kind !== 'window') throw new Error(`expected window, got ${outcome.kind}`)
      return outcome.window
    })()
    expect(sameProjection.authoritativeHasMoreBefore).toBe(false)
    expect(sameProjection.hasMoreOlder).toBe(false)

    // A projection with different edges cannot borrow the declaration.
    const otherProjection: MessageWindow = (() => {
      const outcome = applyWindowTransition({
        kind: 'initial',
        messages: projection('o', 6),
        budget: 10,
        authoritative: {
          hasMoreBefore: false,
          hasMoreAfter: true,
          oldestMessageId: record?.oldestMessageId,
          newestMessageId: record?.newestMessageId
        }
      })
      if (outcome.kind !== 'window') throw new Error(`expected window, got ${outcome.kind}`)
      return outcome.window
    })()
    expect(otherProjection.authoritativeHasMoreBefore).toBeUndefined()
    expect(otherProjection.hasMoreOlder).toBe(false)

    // Retention eviction still drops the record (one clearing mechanism).
    next = residentRegistryReducer(next, retentionEvict(TOPIC))
    expect(next.entries[TOPIC]?.windowCompleteness).toBeUndefined()
    expect(RETENTION_EVICT).toBe('retention/evictTopic')
  })

  it('a route read without a registered entry publishes nothing (never invents residency)', () => {
    const state = residentRegistryReducer(
      { entries: {} },
      publishWindowBoundary({
        topicId: 'unknown-topic',
        route: SOURCE_ROUTE,
        window: windowResponse('unknown-topic', SOURCE_ROWS, { hasMoreBefore: true, hasMoreAfter: true }).window
      })
    )
    expect(state.entries['unknown-topic']).toBeUndefined()
  })

  it('keeps the existing record identity when the same read is published twice', () => {
    const residentRegistry = publishSourceRead({ entries: {} })
    const before = residentRegistry.entries[TOPIC]?.windowCompleteness
    const next = residentRegistryReducer(
      residentRegistry,
      publishWindowBoundary({
        topicId: TOPIC,
        route: SOURCE_ROUTE,
        routeGeneration: 3,
        window: windowResponse(TOPIC, SOURCE_ROWS, { hasMoreBefore: false, hasMoreAfter: false }).window
      })
    )
    expect(next.entries[TOPIC]?.windowCompleteness).toBe(before)
  })
})
