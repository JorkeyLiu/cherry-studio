import type { Assistant } from '@renderer/types'

import type { BlockManager } from '../BlockManager'
import { createBaseCallbacks } from './baseCallbacks'
import { createCitationCallbacks } from './citationCallbacks'
import { createImageCallbacks } from './imageCallbacks'
import { createTextCallbacks } from './textCallbacks'
import { createThinkingCallbacks } from './thinkingCallbacks'
import { createToolCallbacks } from './toolCallbacks'
import { createVideoCallbacks } from './videoCallbacks'

interface CallbacksDependencies {
  blockManager: BlockManager
  dispatch: any
  getState: any
  topicId: string
  assistantMsgId: string
  /**
   * Captured request route pinned by the initiating operation (send/resend/
   * regenerate/append). Threaded into base callbacks for naming + context so
   * completion never re-derives the route from latest active.
   */
  requestRoute?: string | null
  saveUpdatesToDB: any
  /**
   * Single-transaction final checkpoint for onComplete (Fix B): persists the
   * message final patch together with all final blocks via
   * `updateMessageAndBlocks`. Fail-loud (rejects on DB failure). Bound to the
   * execution's resend attempt by the caller; ordinary executions omit the
   * carrier inside the closure.
   */
  saveFinalUpdatesAtomically: (
    messageId: string,
    topicId: string,
    messageUpdates: any,
    blocksToUpdate: any[],
    blockIdsToDelete?: readonly string[]
  ) => Promise<unknown>
  assistant: Assistant
  /**
   * Optional execution-authority hook: consulted after every awaited
   * terminal boundary (quiesce, usage estimate, final persist). When it
   * reports the execution superseded, terminal/error continuations exit
   * silently — no Redux, rename, notification, or emit. Ordinary callers
   * omit it (default: always current).
   */
  isExecutionCurrent?: () => boolean
}

export const createCallbacks = (deps: CallbacksDependencies) => {
  const {
    blockManager,
    dispatch,
    getState,
    topicId,
    assistantMsgId,
    saveUpdatesToDB,
    saveFinalUpdatesAtomically,
    assistant,
    requestRoute,
    isExecutionCurrent
  } = deps
  // Single execution-state source: the BlockManager's own runtime instance.
  const executionState = blockManager.executionState
  // 首先创建 thinkingCallbacks ，以便传递 getCurrentThinkingInfo 给 baseCallbacks
  const thinkingCallbacks = createThinkingCallbacks({
    blockManager,
    assistantMsgId
  })

  // 创建基础回调
  const baseCallbacks = createBaseCallbacks({
    blockManager,
    dispatch,
    getState,
    topicId,
    assistantMsgId,
    requestRoute,
    saveUpdatesToDB,
    saveFinalUpdatesAtomically,
    assistant,
    isExecutionCurrent,
    getCurrentThinkingInfo: thinkingCallbacks.getCurrentThinkingInfo
  })

  const toolCallbacks = createToolCallbacks({
    blockManager,
    assistantMsgId,
    dispatch,
    getState,
    executionState
  })

  const imageCallbacks = createImageCallbacks({
    blockManager,
    assistantMsgId
  })

  const citationCallbacks = createCitationCallbacks({
    blockManager,
    assistantMsgId,
    getState,
    executionState
  })

  const videoCallbacks = createVideoCallbacks({ blockManager, assistantMsgId })

  // 创建textCallbacks时传入citationCallbacks的getCitationBlockId方法
  const textCallbacks = createTextCallbacks({
    blockManager,
    getState,
    assistantMsgId,
    executionState,
    getCitationBlockId: citationCallbacks.getCitationBlockId,
    getCitationBlockIdFromTool: toolCallbacks.getCitationBlockId
  })

  // 组合所有回调
  const combined = {
    ...baseCallbacks,
    ...textCallbacks,
    ...thinkingCallbacks,
    ...toolCallbacks,
    ...imageCallbacks,
    ...citationCallbacks,
    ...videoCallbacks,
    // 清理资源的方法
    cleanup: () => {
      // 清理由 messageThunk 中的节流函数管理，这里不需要特别处理
      // 如果需要，可以调用 blockManager 的相关清理方法
    }
  }
  // Terminal join: register the claimed terminal promise synchronously in
  // the dispatch tick so owners can await it before disposing scheduler
  // ownership. First registration wins inside the BlockManager; duplicate
  // or no-op terminals resolve to nothing and never re-publish.
  return {
    ...combined,
    onError: (error: Parameters<typeof baseCallbacks.onError>[0]) => {
      const result = baseCallbacks.onError(error)
      blockManager.trackTerminal(result)
      return result
    },
    onComplete: (
      status: Parameters<typeof baseCallbacks.onComplete>[0],
      response?: Parameters<typeof baseCallbacks.onComplete>[1]
    ) => {
      const result = baseCallbacks.onComplete(status, response)
      blockManager.trackTerminal(result)
      return result
    }
  }
}
