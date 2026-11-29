import { createSlice, type PayloadAction } from '@reduxjs/toolkit'

export interface TopicActivityState {
  updatedAtByTopic: Record<string, string>
}

const initialState: TopicActivityState = {
  updatedAtByTopic: {}
}

const nowISO = (): string => new Date().toISOString()

/**
 * Per-topic activity clock — the sole `updatedAt` authority.
 *
 * The timestamp is generated once in `prepare`, so the broadcast StoreSync
 * action carries the same value to every window (no per-window clock skew).
 * Callers keep the `{ topicId }` call shape; `updatedAt` is filled here.
 */
const topicActivitySlice = createSlice({
  name: 'topicActivity',
  initialState,
  reducers: {
    updateTopicUpdatedAt: {
      reducer: (state, action: PayloadAction<{ topicId: string; updatedAt: string }>) => {
        state.updatedAtByTopic[action.payload.topicId] = action.payload.updatedAt
      },
      prepare: (payload: { topicId: string }) => ({
        payload: { topicId: payload.topicId, updatedAt: nowISO() }
      })
    },
    removeTopicActivity: (state, action: PayloadAction<{ topicId: string }>) => {
      delete state.updatedAtByTopic[action.payload.topicId]
    },
    clearTopicActivity: (state) => {
      state.updatedAtByTopic = {}
    }
  }
})

export const { clearTopicActivity, removeTopicActivity, updateTopicUpdatedAt } = topicActivitySlice.actions

export default topicActivitySlice.reducer
