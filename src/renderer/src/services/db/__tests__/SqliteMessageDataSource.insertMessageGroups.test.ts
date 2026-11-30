import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), silly: vi.fn() }) }
}))

const { mocks } = vi.hoisted(() => ({
  mocks: {
    insertMessageGroups: vi.fn(),
    updateTopicUpdatedAt: vi.fn((p: unknown) => ({ type: 'topicActivity/updateTopicUpdatedAt', payload: p }))
  }
}))

vi.mock('@renderer/store', () => ({
  default: { dispatch: vi.fn(), getState: vi.fn() }
}))

vi.mock('@renderer/store/topicActivity', () => ({
  updateTopicUpdatedAt: mocks.updateTopicUpdatedAt
}))

function effectsResult<T>(value: T) {
  return {
    ok: true as const,
    value,
    effects: {
      closure: { scope: 'topics' as const, topicIds: ['t-1'] },
      navigation: { scope: 'topics' as const, topicIds: ['t-1'] },
      structure: { scope: 'topics' as const, topicIds: ['t-1'] }
    }
  }
}

describe('SqliteMessageDataSource.insertMessageGroups', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('maps to the named bridge with exact stable request and dispatches topic-updated once', async () => {
    const ack = {
      affectedFileIds: [],
      remainingReferenceCounts: {},
      topicId: 't-1',
      branchId: null,
      insertedMessages: [{ id: 'm-1' }],
      insertedBlocks: [],
      insertedMessageIds: ['m-1'],
      mutableMessageIds: ['m-1'],
      groups: [{ insertedMessageIds: ['m-1'], beforeMessageId: null, nextMessageId: 'a-1' }]
    }
    mocks.insertMessageGroups.mockResolvedValue(effectsResult(ack))
    const { SqliteMessageDataSource } = await import('../SqliteMessageDataSource')
    const store = (await import('@renderer/store')).default as unknown as { dispatch: ReturnType<typeof vi.fn> }
    const ds = new SqliteMessageDataSource({ insertMessageGroups: mocks.insertMessageGroups } as any)
    const groups = [
      {
        entries: [{ message: { id: 'm-1' }, blocks: [] }],
        intent: { kind: 'before-message', messageId: 'a-1' }
      }
    ] as any
    const result = await ds.insertMessageGroups('t-1', groups)
    expect(mocks.insertMessageGroups).toHaveBeenCalledTimes(1)
    expect(mocks.insertMessageGroups).toHaveBeenCalledWith({ topicId: 't-1', branchId: null, groups })
    expect(result).toEqual(ack)
    expect(store.dispatch).toHaveBeenCalledTimes(1)
    expect(mocks.updateTopicUpdatedAt).toHaveBeenCalledExactlyOnceWith({ topicId: 't-1' })
  })

  it('throws when bridge is missing', async () => {
    const { SqliteMessageDataSource } = await import('../SqliteMessageDataSource')
    const ds = new SqliteMessageDataSource({} as any)
    await expect(ds.insertMessageGroups('t-1', [] as any)).rejects.toThrow('insertMessageGroups not exposed')
  })
})
