import type { Topic } from '@renderer/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// --- Mocks ---------------------------------------------------------------

const { mockUpdateTopicMetadata } = vi.hoisted(() => ({ mockUpdateTopicMetadata: vi.fn() }))

vi.mock('@renderer/store', () => ({
  default: {
    getState: vi.fn()
  }
}))

vi.mock('../SqliteMessageDataSource', () => ({
  SqliteMessageDataSource: class {
    updateTopicMetadata = mockUpdateTopicMetadata
  }
}))

// A minimal structured-failure shape mirroring ChatDbResultError.
class MockChatDbResultError extends Error {
  code: string
  retryable: boolean
  constructor(code: string, message: string, retryable = false) {
    super(message)
    this.name = 'ChatDbResultError'
    this.code = code
    this.retryable = retryable
  }
}

import store from '@renderer/store'

import { persistAutomaticTopicName, persistTopicMetadata } from '../topicMetadataPersist'

// --- Fixtures -------------------------------------------------------------

function makeTopic(overrides: Partial<Topic> = {}): Topic {
  return {
    id: 't-1',
    assistantId: 'a-1',
    name: 'Old Name',
    pinned: false,
    prompt: '',
    isAutoNamingEligible: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [],
    ...overrides
  } as Topic
}

function setPrevTopic(topic: Topic | undefined) {
  ;(store.getState as ReturnType<typeof vi.fn>).mockReturnValue({
    assistants: {
      assistants: topic ? [{ id: topic.assistantId, topics: [topic] }] : [{ id: 'a-1', topics: [] }]
    }
  })
}

// --- Tests ----------------------------------------------------------------

describe('persistTopicMetadata (Phase 5.2B)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('maps only changed metadata fields and calls SQLite before resolving', async () => {
    const prev = makeTopic()
    const next = makeTopic({ name: 'New Name', pinned: true })
    setPrevTopic(prev)
    mockUpdateTopicMetadata.mockResolvedValue(undefined)

    await persistTopicMetadata(next)

    expect(mockUpdateTopicMetadata).toHaveBeenCalledTimes(1)
    // LOCK-522: only name + pinned changed; prompt and isAutoNamingEligible omitted (undefined).
    expect(mockUpdateTopicMetadata).toHaveBeenCalledWith('t-1', 'New Name', true, undefined, undefined)
  })

  it('persists a changed prompt field (LOCK-522 four-field coverage)', async () => {
    const prev = makeTopic()
    const next = makeTopic({ prompt: 'You are a helpful assistant' })
    setPrevTopic(prev)
    mockUpdateTopicMetadata.mockResolvedValue(undefined)

    await persistTopicMetadata(next)

    expect(mockUpdateTopicMetadata).toHaveBeenCalledExactlyOnceWith(
      't-1',
      undefined,
      undefined,
      'You are a helpful assistant',
      undefined
    )
  })

  it('persists a changed isAutoNamingEligible field (manual rename marker)', async () => {
    const prev = makeTopic({ isAutoNamingEligible: true })
    const next = makeTopic({ name: 'Manual Name', isAutoNamingEligible: false })
    setPrevTopic(prev)
    mockUpdateTopicMetadata.mockResolvedValue(undefined)

    await persistTopicMetadata(next)

    expect(mockUpdateTopicMetadata).toHaveBeenCalledExactlyOnceWith('t-1', 'Manual Name', undefined, undefined, false)
  })

  it('persists all four allowed fields when all change together', async () => {
    const prev = makeTopic()
    const next = makeTopic({ name: 'N', pinned: true, prompt: 'P', isAutoNamingEligible: true })
    setPrevTopic(prev)
    mockUpdateTopicMetadata.mockResolvedValue(undefined)

    await persistTopicMetadata(next)

    expect(mockUpdateTopicMetadata).toHaveBeenCalledExactlyOnceWith('t-1', 'N', true, 'P', true)
  })

  it('is a no-op (no SQLite call) when no allowed metadata field changed', async () => {
    const prev = makeTopic()
    const next = makeTopic() // identical
    setPrevTopic(prev)

    await persistTopicMetadata(next)

    expect(mockUpdateTopicMetadata).not.toHaveBeenCalled()
  })

  it('propagates structured NOT_FOUND failure (ChatDbResultError)', async () => {
    const prev = makeTopic()
    const next = makeTopic({ name: 'New Name' })
    setPrevTopic(prev)
    mockUpdateTopicMetadata.mockRejectedValue(new MockChatDbResultError('NOT_FOUND', 'topic missing'))

    await expect(persistTopicMetadata(next)).rejects.toMatchObject({ code: 'NOT_FOUND', name: 'ChatDbResultError' })
    expect(mockUpdateTopicMetadata).toHaveBeenCalledTimes(1)
  })

  it('propagates transport failure unchanged', async () => {
    const prev = makeTopic()
    const next = makeTopic({ pinned: true })
    setPrevTopic(prev)
    const transportError = new Error('IPC channel closed')
    mockUpdateTopicMetadata.mockRejectedValue(transportError)

    await expect(persistTopicMetadata(next)).rejects.toBe(transportError)
  })
})

describe('persistAutomaticTopicName (automatic naming consumption)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('writes name and consumes eligibility in the same conditional write', async () => {
    mockUpdateTopicMetadata.mockResolvedValue({ name: 'Summarized Name', isAutoNamingEligible: false })
    const expected = { expectedName: 'New Topic', expectedIsAutoNamingEligible: true }

    const wire = await persistAutomaticTopicName('t-1', 'Summarized Name', expected)

    expect(mockUpdateTopicMetadata).toHaveBeenCalledExactlyOnceWith(
      't-1',
      'Summarized Name',
      undefined,
      undefined,
      false,
      expected
    )
    expect(wire).toEqual({ name: 'Summarized Name', isAutoNamingEligible: false })
  })

  it('propagates conditional-write rejection without consuming eligibility', async () => {
    const transportError = new Error('IPC channel closed')
    mockUpdateTopicMetadata.mockRejectedValue(transportError)

    await expect(
      persistAutomaticTopicName('t-1', 'Summarized Name', {
        expectedName: 'New Topic',
        expectedIsAutoNamingEligible: true
      })
    ).rejects.toBe(transportError)
    // The single attempted write carried the preimage; no separate
    // consumption write follows a rejection.
    expect(mockUpdateTopicMetadata).toHaveBeenCalledTimes(1)
  })
})
