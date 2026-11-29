import { rootReducer } from '@renderer/store'
import topicActivityReducer, {
  clearTopicActivity,
  removeTopicActivity,
  updateTopicUpdatedAt
} from '@renderer/store/topicActivity'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const FIXED_NOW = '2026-02-01T00:00:00.000Z'

function bootState(): any {
  return rootReducer(undefined, { type: '@@INIT' }) as any
}

function assistantIdOf(state: any): string {
  return state.assistants.assistants[0].id
}

function topicsOf(state: any): any[] {
  const assistant = state.assistants.assistants.find((a: any) => a.id === assistantIdOf(state))
  return assistant.topics
}

describe('topicActivity slice', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(FIXED_NOW))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps the { topicId } call shape and stamps a single ISO timestamp in prepare', () => {
    const action = updateTopicUpdatedAt({ topicId: 't1' })
    expect(action.type).toBe('topicActivity/updateTopicUpdatedAt')
    expect(action.payload).toEqual({ topicId: 't1', updatedAt: FIXED_NOW })
  })

  it('replays one action value identically in two reducers (cross-window same value)', () => {
    const action = updateTopicUpdatedAt({ topicId: 't1' })
    const first = topicActivityReducer(undefined, action)
    const second = topicActivityReducer(undefined, action)
    expect(first.updatedAtByTopic.t1).toBe(FIXED_NOW)
    expect(second.updatedAtByTopic.t1).toBe(first.updatedAtByTopic.t1)
  })

  it('removeTopicActivity deletes only the target key', () => {
    const seeded = topicActivityReducer(undefined, updateTopicUpdatedAt({ topicId: 't1' }))
    const seeded2 = topicActivityReducer(seeded, updateTopicUpdatedAt({ topicId: 't2' }))
    const next = topicActivityReducer(seeded2, removeTopicActivity({ topicId: 't1' }))
    expect(next.updatedAtByTopic).toEqual({ t2: FIXED_NOW })
  })

  it('clearTopicActivity resets the map', () => {
    const seeded = topicActivityReducer(undefined, updateTopicUpdatedAt({ topicId: 't1' }))
    expect(topicActivityReducer(seeded, clearTopicActivity()).updatedAtByTopic).toEqual({})
  })
})

describe('rootReducer topic-activity maintenance', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(FIXED_NOW))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('assistants/addTopic seeds activity from a legacy payload updatedAt', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const next = rootReducer(state, {
      type: 'assistants/addTopic',
      payload: { assistantId, topic: { id: 'new', updatedAt: '2025-05-05T00:00:00.000Z' } }
    }) as any
    expect(next.topicActivity.updatedAtByTopic.new).toBe('2025-05-05T00:00:00.000Z')
  })

  it('assistants/addTopic seeds now when the payload carries no updatedAt', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const next = rootReducer(state, {
      type: 'assistants/addTopic',
      payload: { assistantId, topic: { id: 'fresh', createdAt: FIXED_NOW } }
    }) as any
    expect(next.topicActivity.updatedAtByTopic.fresh).toBe(FIXED_NOW)
  })

  it('assistants/updateTopic bumps activity without writing topic.updatedAt', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const seeded = rootReducer(state, {
      type: 'assistants/addTopic',
      payload: { assistantId, topic: { id: 't1', updatedAt: '2025-01-01T00:00:00.000Z' } }
    }) as any
    const renamed = { ...topicsOf(seeded).find((t: any) => t.id === 't1'), name: 'renamed' }
    delete renamed.updatedAt
    const next = rootReducer(seeded, {
      type: 'assistants/updateTopic',
      payload: { assistantId, topic: renamed }
    }) as any
    expect(next.topicActivity.updatedAtByTopic.t1).toBe(FIXED_NOW)
    expect(topicsOf(next).find((t: any) => t.id === 't1').updatedAt).toBeUndefined()
  })

  it('assistants/removeTopic drops only the removed topic key and keeps topic semantics', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const withBoth = [
      {
        type: 'assistants/addTopic',
        payload: { assistantId, topic: { id: 'keep', updatedAt: '2025-01-01T00:00:00.000Z' } }
      },
      {
        type: 'assistants/addTopic',
        payload: { assistantId, topic: { id: 'drop', updatedAt: '2025-02-01T00:00:00.000Z' } }
      }
    ].reduce((acc: any, action) => rootReducer(acc, action), state)
    const next = rootReducer(withBoth, {
      type: 'assistants/removeTopic',
      payload: { assistantId, topic: { id: 'drop' } }
    }) as any
    expect(next.topicActivity.updatedAtByTopic).toEqual({ keep: '2025-01-01T00:00:00.000Z' })
    expect(topicsOf(next).some((t: any) => t.id === 'drop')).toBe(false)
    expect(topicsOf(next).some((t: any) => t.id === 'keep')).toBe(true)
  })

  it('assistants/removeAllTopics drops every key of the assistant', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const seeded = rootReducer(state, {
      type: 'assistants/addTopic',
      payload: { assistantId, topic: { id: 't1', updatedAt: '2025-01-01T00:00:00.000Z' } }
    }) as any
    expect(seeded.topicActivity.updatedAtByTopic.t1).toBe('2025-01-01T00:00:00.000Z')
    const next = rootReducer(seeded, { type: 'assistants/removeAllTopics', payload: { assistantId } }) as any
    expect(next.topicActivity.updatedAtByTopic.t1).toBeUndefined()
  })
  it('assistants/addTopicFromTrash seeds activity like addTopic (trash restore re-keys)', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    // Restore with a legacy payload updatedAt: seeded verbatim, same as addTopic.
    const restored = rootReducer(state, {
      type: 'assistants/addTopicFromTrash',
      payload: { assistantId, topic: { id: 'revived', updatedAt: '2025-06-06T00:00:00.000Z' } }
    }) as any
    expect(restored.topicActivity.updatedAtByTopic.revived).toBe('2025-06-06T00:00:00.000Z')
    expect(topicsOf(restored).some((t: any) => t.id === 'revived')).toBe(true)
    // Restore without a legacy updatedAt falls back to now, same as addTopic.
    const fresh = rootReducer(state, {
      type: 'assistants/addTopicFromTrash',
      payload: { assistantId, topic: { id: 'fresh-trash', createdAt: FIXED_NOW } }
    }) as any
    expect(fresh.topicActivity.updatedAtByTopic['fresh-trash']).toBe(FIXED_NOW)
  })

  it('trash remove drops the key and restore re-seeds it', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const restored = rootReducer(state, {
      type: 'assistants/addTopicFromTrash',
      payload: { assistantId, topic: { id: 'revived', updatedAt: '2025-06-06T00:00:00.000Z' } }
    }) as any
    expect(restored.topicActivity.updatedAtByTopic.revived).toBe('2025-06-06T00:00:00.000Z')
    // Trash removal funnels through removeTopic: the activity key is dropped.
    const trashed = rootReducer(restored, {
      type: 'assistants/removeTopic',
      payload: { assistantId, topic: { id: 'revived' } }
    }) as any
    expect(trashed.topicActivity.updatedAtByTopic.revived).toBeUndefined()
    expect(topicsOf(trashed).some((t: any) => t.id === 'revived')).toBe(false)
    // Restoring the same topic re-seeds its clock.
    const reRestored = rootReducer(trashed, {
      type: 'assistants/addTopicFromTrash',
      payload: { assistantId, topic: { id: 'revived', updatedAt: '2025-06-06T00:00:00.000Z' } }
    }) as any
    expect(reRestored.topicActivity.updatedAtByTopic.revived).toBe('2025-06-06T00:00:00.000Z')
    expect(topicsOf(reRestored).some((t: any) => t.id === 'revived')).toBe(true)
  })

  it('assistants/updateTopics drops keys whose topics are gone and keeps retained ones', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const seeded = [
      {
        type: 'assistants/addTopic',
        payload: { assistantId, topic: { id: 'keep', updatedAt: '2025-01-01T00:00:00.000Z' } }
      },
      {
        type: 'assistants/addTopic',
        payload: { assistantId, topic: { id: 'gone', updatedAt: '2025-02-01T00:00:00.000Z' } }
      }
    ].reduce((acc: any, action) => rootReducer(acc, action), state)
    const retained = topicsOf(seeded).filter((t: any) => t.id === 'keep')
    const next = rootReducer(seeded, {
      type: 'assistants/updateTopics',
      payload: { assistantId, topics: retained }
    }) as any
    expect(next.topicActivity.updatedAtByTopic).toEqual({ keep: '2025-01-01T00:00:00.000Z' })
  })

  it('an activity update never changes assistants or topic references', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const seeded = rootReducer(state, {
      type: 'assistants/addTopic',
      payload: { assistantId, topic: { id: 't1', updatedAt: '2025-01-01T00:00:00.000Z' } }
    }) as any
    const prevTopics = topicsOf(seeded)
    const next = rootReducer(seeded, updateTopicUpdatedAt({ topicId: 't1' })) as any
    expect(next.topicActivity.updatedAtByTopic.t1).toBe(FIXED_NOW)
    expect(next.assistants).toBe(seeded.assistants)
    expect(topicsOf(next)).toBe(prevTopics)
  })
  it('assistants/updateAssistants reconciles bulk topicId add/remove and keeps retained clocks', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const seeded = rootReducer(state, {
      type: 'assistants/addTopic',
      payload: { assistantId, topic: { id: 'keep', updatedAt: '2025-01-01T00:00:00.000Z' } }
    }) as any
    const assistant = seeded.assistants.assistants.find((a: any) => a.id === assistantId)
    const droppedId = assistant.topics.find((t: any) => t.id !== 'keep').id
    const rewritten = {
      ...assistant,
      topics: [
        { id: 'keep', assistantId, name: 'renamed-in-place' },
        { id: 'bulk-new', assistantId, name: 'bulk', updatedAt: '2025-07-07T00:00:00.000Z' }
      ]
    }
    const next = rootReducer(seeded, {
      type: 'assistants/updateAssistants',
      payload: seeded.assistants.assistants.map((a: any) => (a.id === assistantId ? rewritten : a))
    }) as any
    // Same id rewritten without a legacy updatedAt keeps its clock.
    expect(next.topicActivity.updatedAtByTopic.keep).toBe('2025-01-01T00:00:00.000Z')
    // Added id seeds verbatim; removed id is cleaned.
    expect(next.topicActivity.updatedAtByTopic['bulk-new']).toBe('2025-07-07T00:00:00.000Z')
    expect(next.topicActivity.updatedAtByTopic[droppedId]).toBeUndefined()
    expect(
      topicsOf(next)
        .map((t: any) => t.id)
        .sort()
    ).toEqual(['bulk-new', 'keep'])
  })

  it('assistants/updateAssistant drops removed topicIds, seeds added ones and keeps retained clocks', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const seeded = [
      {
        type: 'assistants/addTopic',
        payload: { assistantId, topic: { id: 'keep', updatedAt: '2025-01-01T00:00:00.000Z' } }
      },
      {
        type: 'assistants/addTopic',
        payload: { assistantId, topic: { id: 'gone', updatedAt: '2025-02-01T00:00:00.000Z' } }
      }
    ].reduce((acc: any, action) => rootReducer(acc, action), state)
    const next = rootReducer(seeded, {
      type: 'assistants/updateAssistant',
      payload: {
        id: assistantId,
        topics: [
          { id: 'keep', assistantId, name: 'renamed' },
          { id: 'added', assistantId, name: 'added' }
        ]
      }
    }) as any
    expect(next.topicActivity.updatedAtByTopic.keep).toBe('2025-01-01T00:00:00.000Z')
    expect(next.topicActivity.updatedAtByTopic.added).toBe(FIXED_NOW)
    expect(next.topicActivity.updatedAtByTopic.gone).toBeUndefined()
  })
  it('assistants-untouched dispatches skip both topic scans and leave activity alone', () => {
    const state = bootState()
    const assistantId = assistantIdOf(state)
    const seeded = [
      {
        type: 'assistants/addTopic',
        payload: { assistantId, topic: { id: 'keep', updatedAt: '2025-01-01T00:00:00.000Z' } }
      },
      {
        type: 'assistants/addTopic',
        payload: { assistantId, topic: { id: 'keep2', updatedAt: '2025-02-01T00:00:00.000Z' } }
      }
    ].reduce((acc: any, action) => rootReducer(acc, action), state)
    // Iteration-counting proxy: any full topic scan must iterate the assistants
    // list, while the reference-equality fast path never touches it.
    let iterations = 0
    const counting = new Proxy(seeded.assistants.assistants, {
      get(t, p, r) {
        if (p === Symbol.iterator) {
          return (...args: any[]) => {
            iterations += 1
            return t[Symbol.iterator](...args)
          }
        }
        return Reflect.get(t, p, r)
      }
    })
    const probed = { ...seeded, assistants: { ...seeded.assistants, assistants: counting } }
    // Unknown action: no slice changes, so the whole root (including the
    // assistants slice reference) is preserved through appReducer.
    const next = rootReducer(probed, { type: '@@noop/unrelated-probe' }) as any
    expect(next).toBe(probed)
    expect(next.topicActivity).toBe(probed.topicActivity)
    expect(next.topicActivity.updatedAtByTopic).toEqual({
      keep: '2025-01-01T00:00:00.000Z',
      keep2: '2025-02-01T00:00:00.000Z'
    })
    expect(iterations).toBe(0)
    // The activity slice's own write also keeps the assistants reference, so
    // maintenance must pass it through without scanning either.
    const stamped = rootReducer(probed, updateTopicUpdatedAt({ topicId: 'keep' })) as any
    expect(stamped.assistants).toBe(probed.assistants)
    expect(stamped.topicActivity.updatedAtByTopic.keep).toBe(FIXED_NOW)
    expect(stamped.topicActivity.updatedAtByTopic.keep2).toBe('2025-02-01T00:00:00.000Z')
    expect(iterations).toBe(0)
  })
})
