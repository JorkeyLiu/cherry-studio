import { combineReducers, configureStore } from '@reduxjs/toolkit'
import { BlockManager } from '@renderer/services/messageStreaming/BlockManager'
import { createCallbacks } from '@renderer/services/messageStreaming/callbacks'
import { AssistantExecutionState } from '@renderer/services/messageStreaming/executionState'
import { createStreamProcessor } from '@renderer/services/StreamProcessingService'
import type { AppDispatch } from '@renderer/store'
import { messageBlocksSlice } from '@renderer/store/messageBlock'
import { messagesSlice } from '@renderer/store/newMessage'
import type { Assistant, ExternalToolResult, MCPTool, Model } from '@renderer/types'
import { WEB_SEARCH_SOURCE } from '@renderer/types'
import type { Chunk } from '@renderer/types/chunk'
import { ChunkType } from '@renderer/types/chunk'
import type { MainTextMessageBlock } from '@renderer/types/newMessage'
import { AssistantMessageStatus, MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import type * as errorUtils from '@renderer/utils/error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RootState } from '../../index'

const { mockSavedFile } = vi.hoisted(() => ({
  mockSavedFile: {
    id: 'mock-image-id',
    name: 'mock-image-id.png',
    origin_name: 'mock-image-id.png',
    path: '/mock/path/mock-image-id.png',
    created_at: new Date().toISOString(),
    size: 100,
    ext: 'png',
    type: 'image',
    count: 1
  }
}))

const createMockCallbacks = (
  mockAssistantMsgId: string,
  mockTopicId: string,
  mockAssistant: Assistant,
  dispatch: AppDispatch,
  getState: () => ReturnType<typeof reducer> & RootState,
  /**
   * Records the final atomic persist (committed roster + delete list) for
   * callers that assert the persisted block set. Defaults to a resolve-only
   * stub so every other test keeps asserting pure Redux end-state without
   * touching the DB.
   */
  saveFinal: (
    messageId: string,
    topicId: string,
    messageUpdates: any,
    blocksToUpdate: any[],
    blockIdsToDelete?: readonly string[]
  ) => Promise<unknown> = vi.fn().mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
) =>
  createCallbacks({
    blockManager: new BlockManager({
      dispatch,
      getState,
      saveUpdatedBlockToDB: vi.fn(),
      saveUpdatesToDB: vi.fn(),
      assistantMsgId: mockAssistantMsgId,
      topicId: mockTopicId,
      executionState: new AssistantExecutionState(
        { id: mockAssistantMsgId, topicId: mockTopicId, role: 'assistant', blocks: [] } as never,
        []
      ),
      throttledBlockUpdate: vi.fn(),
      flushAllThrottledUpdates: vi.fn(),
      cancelThrottledBlockUpdate: vi.fn(),
      drainMirrors: vi.fn()
    }),
    dispatch,
    getState,
    topicId: mockTopicId,
    assistantMsgId: mockAssistantMsgId,
    saveUpdatesToDB: vi.fn(),
    // Fix B single-transaction final checkpoint: resolve without touching the
    // DB so these integration tests keep asserting pure Redux end-state.
    saveFinalUpdatesAtomically: saveFinal,
    assistant: mockAssistant
  })

// Mock external dependencies
vi.mock('@renderer/config/models', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    qwen3Model: {
      id: 'qwen',
      name: 'Qwen',
      provider: 'openai',
      group: 'Qwen'
    },
    SYSTEM_MODELS: {
      defaultModel: [{}, {}, {}],
      silicon: [],
      aihubmix: [],
      ocoolai: [],
      deepseek: [],
      ppio: [],
      alayanew: [],
      qiniu: [],
      dmxapi: [],
      burncloud: [],
      tokenflux: [],
      '302ai': [],
      cephalon: [],
      lanyun: [],
      ph8: [],
      openrouter: [],
      ollama: [],
      'new-api': [],
      lmstudio: [],
      anthropic: [],
      openai: [],
      'azure-openai': [],
      gemini: [],
      vertexai: [],
      github: [],
      copilot: [],
      zhipu: [],
      yi: [],
      moonshot: [],
      baichuan: [],
      dashscope: [],
      stepfun: [],
      doubao: [],
      infini: [],
      minimax: [],
      groq: [],
      together: [],
      fireworks: [],
      nvidia: [],
      grok: [],
      hyperbolic: [],
      mistral: [],
      jina: [],
      perplexity: [],
      modelscope: [],
      xirang: [],
      hunyuan: [],
      'tencent-cloud-ti': [],
      'baidu-cloud': [],
      gpustack: [],
      voyageai: []
    },
    isVisionModel: vi.fn(() => false),
    isFunctionCallingModel: vi.fn(() => false),
    isEmbeddingModel: vi.fn(() => false),
    isReasoningModel: vi.fn(() => false)
  }
})

vi.mock('@renderer/databases', () => ({
  default: {
    message_blocks: {
      bulkPut: vi.fn(),
      update: vi.fn(),
      bulkDelete: vi.fn(),
      put: vi.fn(),
      bulkAdd: vi.fn(),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({
          modify: vi.fn()
        }),
        anyOf: vi.fn().mockReturnValue({
          toArray: vi.fn().mockResolvedValue([])
        })
      })
    },
    topics: {
      get: vi.fn(),
      update: vi.fn(),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({
          modify: vi.fn()
        })
      })
    },
    files: {
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({
          modify: vi.fn()
        })
      })
    },
    transaction: vi.fn((callback) => {
      if (typeof callback === 'function') {
        return callback()
      }
      return Promise.resolve()
    })
  }
}))

vi.mock('@renderer/services/FileManager', () => ({
  default: {
    deleteFile: vi.fn(),
    addFile: vi.fn().mockResolvedValue(mockSavedFile),
    getFileUrl: vi.fn().mockReturnValue('file:///mock/path/mock-image-id.png')
  }
}))

vi.mock('@renderer/services/NotificationService', () => ({
  NotificationService: {
    getInstance: vi.fn(() => ({
      send: vi.fn()
    }))
  }
}))

vi.mock('@renderer/services/EventService', () => ({
  EventEmitter: {
    emit: vi.fn(),
    on: vi.fn()
  },
  EVENT_NAMES: {
    MESSAGE_COMPLETE: 'MESSAGE_COMPLETE',
    SEND_MESSAGE: 'SEND_MESSAGE'
  }
}))

vi.mock('@renderer/utils/window', () => ({
  isOnHomePage: vi.fn(() => true),
  isFocused: vi.fn(() => true)
}))

vi.mock('@renderer/hooks/useTopic', () => ({
  autoRenameTopic: vi.fn()
}))

vi.mock('@renderer/store/assistants', () => {
  const mockAssistantsSlice = {
    name: 'assistants',
    reducer: vi.fn((state = { entities: {}, ids: [] }) => state),
    actions: {
      updateTopicUpdatedAt: vi.fn(() => ({ type: 'UPDATE_TOPIC_UPDATED_AT' }))
    }
  }

  return {
    default: mockAssistantsSlice.reducer,
    updateTopicUpdatedAt: vi.fn(() => ({ type: 'UPDATE_TOPIC_UPDATED_AT' })),
    assistantsSlice: mockAssistantsSlice
  }
})

vi.mock('@renderer/services/TokenService', () => ({
  estimateMessagesUsage: vi.fn(() =>
    Promise.resolve({
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150
    })
  )
}))

vi.mock('@renderer/utils/queue', () => ({
  hasTopicPendingRequests: () => false,
  getTopicQueue: vi.fn(() => ({
    add: vi.fn((task) => task())
  })),
  waitForTopicQueue: vi.fn()
}))

vi.mock('@renderer/utils/messageUtils/find', () => ({
  default: {},
  findMainTextBlocks: vi.fn(() => []),
  getMainTextContent: vi.fn(() => 'Test content'),
  // Terminal ordering fail-closed needs the completion fallback to resolve the
  // last referenced block. Return block refs from message.blocks (id-only is
  // enough for findBlockIdForCompletion); never a hard-coded empty list.
  findAllBlocks: vi.fn((message: any) => (message?.blocks ?? []).map((id: string) => ({ id })))
}))

vi.mock('i18next', () => {
  const mockI18n = {
    use: vi.fn().mockReturnThis(),
    init: vi.fn().mockResolvedValue(undefined),
    t: vi.fn((key) => key),
    changeLanguage: vi.fn().mockResolvedValue(undefined),
    language: 'en',
    languages: ['en', 'zh'],
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
    store: {},
    services: {},
    options: {}
  }

  return {
    default: mockI18n,
    ...mockI18n
  }
})

vi.mock('@renderer/utils/error', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof errorUtils
  return {
    ...actual,
    formatErrorMessage: vi.fn((error) => error.message || 'Unknown error'),
    formatErrorMessageWithPrefix: vi.fn((error, prefix) => `${prefix}: ${error?.message || 'Unknown error'}`),
    isAbortError: vi.fn((error) => error.name === 'AbortError'),
    serializeError: vi.fn((error) => ({
      name: error.name,
      message: error.message,
      stack: error.stack,
      cause: error.cause ? String(error.cause) : undefined
    }))
  }
})

vi.mock('@renderer/utils', () => ({
  default: {},
  uuid: vi.fn(() => 'mock-uuid-' + Math.random().toString(36).slice(2, 11))
}))

interface MockTopicsState {
  entities: Record<string, unknown>
}

const reducer = combineReducers({
  messages: messagesSlice.reducer,
  messageBlocks: messageBlocksSlice.reducer,
  topics: (state: MockTopicsState = { entities: {} }) => state
})

const createMockStore = () => {
  return configureStore({
    reducer: reducer,
    middleware: (getDefaultMiddleware) => getDefaultMiddleware({ serializableCheck: false })
  })
}

// Helper function to simulate processing chunks through the stream processor
const processChunks = async (chunks: Chunk[], callbacks: ReturnType<typeof createCallbacks>) => {
  const streamProcessor = createStreamProcessor(callbacks)

  const stream = new ReadableStream<Chunk>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk)
      }
      controller.close()
    }
  })

  const reader = stream.getReader()

  try {
    while (true) {
      const { done, value: chunk } = await reader.read()
      if (done) {
        break
      }

      if (chunk) {
        streamProcessor(chunk)

        // Add small delay to simulate real streaming
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
  } catch (error) {
    console.error('Error processing chunks:', error)
    throw error
  } finally {
    reader.releaseLock()
  }
}

describe('streamCallback Integration Tests', () => {
  let store: ReturnType<typeof createMockStore>
  let dispatch: AppDispatch
  let getState: () => ReturnType<typeof reducer> & RootState

  const mockTopicId = 'test-topic-id'
  const mockAssistantMsgId = 'test-assistant-msg-id'
  const mockAssistant: Assistant = {
    id: 'test-assistant',
    name: 'Test Assistant',
    model: {
      id: 'test-model',
      name: 'Test Model'
    } as Model,
    prompt: '',
    enableGenerateImage: false,
    knowledge_bases: [],
    topics: [],
    type: 'test'
  }

  beforeEach(() => {
    vi.clearAllMocks()
    store = createMockStore()
    dispatch = store.dispatch
    getState = store.getState as () => ReturnType<typeof reducer> & RootState

    Object.defineProperty(window, 'api', {
      value: {
        file: {
          saveBase64Image: vi.fn().mockResolvedValue(mockSavedFile)
        }
      },
      configurable: true
    })

    // 为测试消息添加初始状态
    store.dispatch(
      messagesSlice.actions.addMessage({
        topicId: mockTopicId,
        message: {
          id: mockAssistantMsgId,
          assistantId: mockAssistant.id,
          role: 'assistant',
          topicId: mockTopicId,
          blocks: [],
          status: AssistantMessageStatus.PENDING,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      })
    )
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('should handle complete text streaming flow', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      { type: ChunkType.TEXT_START },
      { type: ChunkType.TEXT_DELTA, text: 'Hello ' },
      { type: ChunkType.TEXT_DELTA, text: 'Hello world!' },
      { type: ChunkType.TEXT_COMPLETE, text: 'Hello world!' },
      {
        type: ChunkType.LLM_RESPONSE_COMPLETE,
        response: {
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          metrics: { completion_tokens: 50, time_completion_millsec: 1000 }
        }
      },
      {
        type: ChunkType.BLOCK_COMPLETE,
        response: {
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          metrics: { completion_tokens: 50, time_completion_millsec: 1000 }
        }
      }
    ]

    await processChunks(chunks, callbacks)

    // Terminal commit is DB-first after quiesce: the message SUCCESS dispatch
    // lands after the async atomic persist, not synchronously with the
    // BLOCK_COMPLETE chunk. Wait for convergence instead of asserting stale state.
    await vi.waitFor(() => {
      expect(getState().messages.entities[mockAssistantMsgId]?.status).toBe(AssistantMessageStatus.SUCCESS)
    })

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)
    expect(blocks.length).toBeGreaterThan(0)

    const textBlock = blocks.find((block) => block.type === MessageBlockType.MAIN_TEXT)
    expect(textBlock).toBeDefined()
    expect(textBlock?.content).toBe('Hello world!')
    expect(textBlock?.status).toBe(MessageBlockStatus.SUCCESS)

    // 验证消息状态更新
    const message = state.messages.entities[mockAssistantMsgId]
    expect(message?.status).toBe(AssistantMessageStatus.SUCCESS)
    expect(message?.usage?.total_tokens).toBe(150)
  })

  it('should handle thinking flow', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      { type: ChunkType.THINKING_START },
      { type: ChunkType.THINKING_DELTA, text: 'Let me think...', thinking_millsec: 1000 },
      { type: ChunkType.THINKING_DELTA, text: 'I need to consider...', thinking_millsec: 2000 },
      { type: ChunkType.THINKING_DELTA, text: 'Final thoughts', thinking_millsec: 3000 },
      { type: ChunkType.THINKING_COMPLETE, text: 'Final thoughts' },
      { type: ChunkType.BLOCK_COMPLETE }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)

    const thinkingBlock = blocks.find((block) => block.type === MessageBlockType.THINKING)
    expect(thinkingBlock).toBeDefined()
    expect(thinkingBlock?.content).toBe('Final thoughts')
    expect(thinkingBlock?.status).toBe(MessageBlockStatus.SUCCESS)
    // thinking_millsec 现在是本地计算的，只验证它存在且是一个合理的数字
    expect((thinkingBlock as any)?.thinking_millsec).toBeDefined()
    expect(typeof (thinkingBlock as any)?.thinking_millsec).toBe('number')
    expect((thinkingBlock as any)?.thinking_millsec).toBeGreaterThanOrEqual(0)
  })

  it('should handle tool call flow', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const mockTool: MCPTool = {
      id: 'tool-1',
      serverId: 'server-1',
      serverName: 'Test Server',
      name: 'test-tool',
      description: 'Test tool',
      inputSchema: {
        type: 'object',
        title: 'Test Tool Input',
        properties: {}
      },
      type: 'mcp'
    }

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      {
        type: ChunkType.MCP_TOOL_PENDING,
        responses: [
          {
            id: 'tool-call-1',
            tool: mockTool,
            arguments: { testArg: 'value' },
            status: 'pending' as const,
            response: ''
          }
        ]
      },
      // {
      //   type: ChunkType.MCP_TOOL_PENDING,
      //   responses: [
      //     {
      //       id: 'tool-call-1',
      //       tool: mockTool,
      //       arguments: { testArg: 'value' },
      //       status: 'invoking' as const,
      //       response: ''
      //     }
      //   ]
      // },
      {
        type: ChunkType.MCP_TOOL_COMPLETE,
        responses: [
          {
            id: 'tool-call-1',
            tool: mockTool,
            arguments: { testArg: 'value' },
            status: 'done' as const,
            response: 'Tool result'
          }
        ]
      },
      { type: ChunkType.BLOCK_COMPLETE }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)

    const toolBlock = blocks.find((block) => block.type === MessageBlockType.TOOL)
    expect(toolBlock).toBeDefined()
    expect(toolBlock?.content).toBe('Tool result')
    expect(toolBlock?.status).toBe(MessageBlockStatus.SUCCESS)
    expect((toolBlock as any)?.toolName).toBe('test-tool')
  })

  it('should handle image generation flow', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      { type: ChunkType.IMAGE_CREATED },
      {
        type: ChunkType.IMAGE_DELTA,
        image: {
          type: 'base64',
          images: [
            'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADASIAAhEBAxEB/8QAFwAAAwEAAAAAAAAAAAAAAAAAAQMEB//EACMQAAIBAwMEAwAAAAAAAAAAAAECAwAEEQUSIQYxQVExUYH/xAAVAQEBAAAAAAAAAAAAAAAAAAAAAf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AM/8A//Z'
          ]
        }
      },
      {
        type: ChunkType.IMAGE_COMPLETE,
        image: {
          type: 'base64',
          images: [
            'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADASIAAhEBAxEB/8QAFwAAAwEAAAAAAAAAAAAAAAAAAQMEB//EACMQAAIBAwMEAwAAAAAAAAAAAAECAwAEEQUSIQYxQVExUYH/xAAVAQEBAAAAAAAAAAAAAAAAAAAAAf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AM/8A//Z'
          ]
        }
      },
      { type: ChunkType.BLOCK_COMPLETE }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)
    const imageBlock = blocks.find((block) => block.type === MessageBlockType.IMAGE)
    expect(imageBlock).toBeDefined()
    expect(imageBlock?.file).toEqual(mockSavedFile)
    expect(imageBlock?.url).toBe('file:///mock/path/mock-image-id.png')
    expect(imageBlock?.status).toBe(MessageBlockStatus.SUCCESS)
  })

  it('should handle web search flow', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const mockWebSearchResult = {
      source: WEB_SEARCH_SOURCE.WEBSEARCH,
      results: [{ title: 'Test Result', url: 'http://example.com', snippet: 'Test snippet' }]
    }

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      { type: ChunkType.LLM_WEB_SEARCH_IN_PROGRESS },
      { type: ChunkType.LLM_WEB_SEARCH_COMPLETE, llm_web_search: mockWebSearchResult },
      { type: ChunkType.BLOCK_COMPLETE }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)
    const citationBlock = blocks.find((block) => block.type === MessageBlockType.CITATION)
    expect(citationBlock).toBeDefined()
    expect(citationBlock?.response?.source).toEqual(mockWebSearchResult.source)
    expect(citationBlock?.status).toBe(MessageBlockStatus.SUCCESS)
  })

  it('should handle mixed content flow (thinking + tool + text)', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const mockCalculatorTool: MCPTool = {
      id: 'tool-1',
      serverId: 'server-1',
      serverName: 'Test Server',
      name: 'calculator',
      description: 'Calculator tool',
      inputSchema: {
        type: 'object',
        title: 'Calculator Input',
        properties: {}
      },
      type: 'mcp'
    }

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },

      // 思考阶段
      { type: ChunkType.THINKING_START },
      { type: ChunkType.THINKING_DELTA, text: 'Let me calculate this...', thinking_millsec: 1000 },
      {
        type: ChunkType.THINKING_DELTA,
        text: 'Let me calculate this..., I need to use a calculator',
        thinking_millsec: 1000
      },
      {
        type: ChunkType.THINKING_COMPLETE,
        text: 'Let me calculate this..., I need to use a calculator',
        thinking_millsec: 2000
      },

      // 工具调用阶段
      {
        type: ChunkType.MCP_TOOL_PENDING,
        responses: [
          {
            id: 'tool-call-1',
            tool: mockCalculatorTool,
            arguments: { operation: 'add', a: 1, b: 2 },
            status: 'pending' as const,
            response: ''
          }
        ]
      },
      // {
      //   type: ChunkType.MCP_TOOL_PENDING,
      //   responses: [
      //     {
      //       id: 'tool-call-1',
      //       tool: mockCalculatorTool,
      //       arguments: { operation: 'add', a: 1, b: 2 },
      //       status: 'invoking' as const,
      //       response: ''
      //     }
      //   ]
      // },
      {
        type: ChunkType.MCP_TOOL_COMPLETE,
        responses: [
          {
            id: 'tool-call-1',
            tool: mockCalculatorTool,
            arguments: { operation: 'add', a: 1, b: 2 },
            status: 'done' as const,
            response: '42'
          }
        ]
      },

      // 文本响应阶段
      { type: ChunkType.TEXT_START },
      { type: ChunkType.TEXT_DELTA, text: 'The answer is ' },
      { type: ChunkType.TEXT_DELTA, text: '42' },
      { type: ChunkType.TEXT_COMPLETE, text: 'The answer is 42' },

      { type: ChunkType.BLOCK_COMPLETE }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)

    expect(blocks.length).toBeGreaterThan(2) // 至少有思考块、工具块、文本块

    const thinkingBlock = blocks.find((block) => block.type === MessageBlockType.THINKING)
    expect(thinkingBlock?.content).toBe('Let me calculate this..., I need to use a calculator')
    expect(thinkingBlock?.status).toBe(MessageBlockStatus.SUCCESS)

    const toolBlock = blocks.find((block) => block.type === MessageBlockType.TOOL)
    expect(toolBlock?.content).toBe('42')
    expect(toolBlock?.status).toBe(MessageBlockStatus.SUCCESS)

    const textBlock = blocks.find((block) => block.type === MessageBlockType.MAIN_TEXT)
    expect(textBlock?.content).toBe('The answer is 42')
    expect(textBlock?.status).toBe(MessageBlockStatus.SUCCESS)
  })

  it('should handle error flow', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const mockError = new Error('Test error')

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      { type: ChunkType.TEXT_START },
      { type: ChunkType.TEXT_DELTA, text: 'Hello ' },
      { type: ChunkType.ERROR, error: mockError }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)

    expect(blocks.length).toBeGreaterThan(0)

    const errorBlock = blocks.find((block) => block.type === MessageBlockType.ERROR)
    expect(errorBlock).toBeDefined()
    expect(errorBlock?.status).toBe(MessageBlockStatus.SUCCESS)
    expect((errorBlock as any)?.error?.message).toBe('Test error')

    // 验证消息状态更新
    const message = state.messages.entities[mockAssistantMsgId]
    expect(message?.status).toBe(AssistantMessageStatus.ERROR)
  })

  it('should handle external tool flow', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const mockExternalToolResult: ExternalToolResult = {
      knowledge: [
        {
          id: 1,
          content: 'Knowledge content',
          sourceUrl: 'http://external.com',
          type: 'url'
        }
      ]
    }

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      { type: ChunkType.EXTERNEL_TOOL_IN_PROGRESS },
      { type: ChunkType.EXTERNEL_TOOL_COMPLETE, external_tool: mockExternalToolResult },
      { type: ChunkType.BLOCK_COMPLETE }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)

    const citationBlock = blocks.find((block) => block.type === MessageBlockType.CITATION)
    expect(citationBlock).toBeDefined()
    expect((citationBlock as any)?.knowledge).toEqual(mockExternalToolResult.knowledge)
    expect(citationBlock?.status).toBe(MessageBlockStatus.SUCCESS)
  })

  it('should handle abort error correctly', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    // 创建一个模拟的 abort 错误
    const abortError = new Error('Request aborted')
    abortError.name = 'AbortError'

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      { type: ChunkType.TEXT_START },
      { type: ChunkType.TEXT_DELTA, text: 'Partial text...' },
      { type: ChunkType.ERROR, error: abortError }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)

    expect(blocks.length).toBeGreaterThan(0)

    const errorBlock = blocks.find((block) => block.type === MessageBlockType.ERROR)
    expect(errorBlock).toBeDefined()
    expect(errorBlock?.status).toBe(MessageBlockStatus.SUCCESS)

    // 验证消息状态更新为成功（因为是暂停，不是真正的错误）
    const message = state.messages.entities[mockAssistantMsgId]
    expect(message?.status).toBe(AssistantMessageStatus.SUCCESS)
  })

  it('should maintain block reference integrity during streaming', async () => {
    const callbacks = createMockCallbacks(mockAssistantMsgId, mockTopicId, mockAssistant, dispatch, getState)

    const chunks: Chunk[] = [
      { type: ChunkType.LLM_RESPONSE_CREATED },
      { type: ChunkType.TEXT_START },
      { type: ChunkType.TEXT_DELTA, text: 'First chunk' },
      { type: ChunkType.TEXT_DELTA, text: 'Second chunk' },
      { type: ChunkType.TEXT_COMPLETE, text: 'First chunkSecond chunk' },
      { type: ChunkType.BLOCK_COMPLETE }
    ]

    await processChunks(chunks, callbacks)

    // 验证 Redux 状态
    const state = getState()
    const blocks = Object.values(state.messageBlocks.entities)
    const message = state.messages.entities[mockAssistantMsgId]

    // 验证消息的 blocks 数组包含正确的块ID
    expect(message?.blocks).toBeDefined()
    expect(message?.blocks?.length).toBeGreaterThan(0)

    // 验证所有块都存在于 messageBlocks 状态中
    message?.blocks?.forEach((blockId) => {
      const block = state.messageBlocks.entities[blockId]
      expect(block).toBeDefined()
      expect(block?.messageId).toBe(mockAssistantMsgId)
    })

    // 验证blocks包含正确的内容
    expect(blocks.length).toBeGreaterThan(0)
  })

  // A text run boundary is a streaming artifact: the adapter reports
  // TEXT_START/TEXT_COMPLETE per run, so two runs with nothing in between
  // produce two adjacent main-text blocks for one continuous body. Finalize is
  // the single seam that normalizes it.
  describe('adjacent main-text run normalization at finalize', () => {
    const finalPersistCalls = (saveFinal: ReturnType<typeof vi.fn>) =>
      saveFinal.mock.calls as unknown as [
        string,
        string,
        { blocks?: string[] },
        Array<{ id: string; type: string; content: string }>,
        string[]
      ][]

    const streamText = (text: string): Chunk[] => [
      { type: ChunkType.TEXT_START },
      { type: ChunkType.TEXT_DELTA, text },
      { type: ChunkType.TEXT_COMPLETE, text }
    ]

    const completionChunks: Chunk[] = [
      {
        type: ChunkType.LLM_RESPONSE_COMPLETE,
        response: {
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          metrics: { completion_tokens: 50, time_completion_millsec: 1000 }
        }
      },
      {
        type: ChunkType.BLOCK_COMPLETE,
        response: {
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          metrics: { completion_tokens: 50, time_completion_millsec: 1000 }
        }
      }
    ]

    it('persists ONE joined main-text block for two runs with nothing between them', async () => {
      const saveFinal = vi.fn().mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
      const callbacks = createMockCallbacks(
        mockAssistantMsgId,
        mockTopicId,
        mockAssistant,
        dispatch,
        getState,
        saveFinal
      )

      await processChunks(
        [
          { type: ChunkType.LLM_RESPONSE_CREATED },
          ...streamText('First run.'),
          ...streamText('Second run.'),
          ...completionChunks
        ],
        callbacks
      )

      await vi.waitFor(() => {
        expect(getState().messages.entities[mockAssistantMsgId]?.status).toBe(AssistantMessageStatus.SUCCESS)
      })

      expect(saveFinal).toHaveBeenCalledTimes(1)
      const [, persistedTopicId, messageUpdates, blocksToUpdate, blockIdsToDelete] = finalPersistCalls(saveFinal)[0]
      expect(persistedTopicId).toBe(mockTopicId)

      const mainTextBlocks = blocksToUpdate.filter((block) => block.type === MessageBlockType.MAIN_TEXT)
      expect(mainTextBlocks).toHaveLength(1)
      expect(mainTextBlocks[0].content).toBe('First run.\n\nSecond run.')
      // The roster no longer references the absorbed row, and that row is
      // handed to persistence for deletion in the same transaction.
      expect(messageUpdates.blocks).toEqual([mainTextBlocks[0].id])
      expect(blockIdsToDelete).toHaveLength(1)
      expect(messageUpdates.blocks).not.toContain(blockIdsToDelete[0])

      // The projection matches what was persisted: one text block, plain
      // content, and the absorbed entity is gone.
      const state = getState()
      const persistedMessage = state.messages.entities[mockAssistantMsgId]
      expect(persistedMessage?.blocks).toEqual([mainTextBlocks[0].id])
      const remainingMainText = Object.values(state.messageBlocks.entities).filter(
        (block) => block?.type === MessageBlockType.MAIN_TEXT
      )
      expect(remainingMainText).toHaveLength(1)
      expect(remainingMainText[0]?.content).toBe('First run.\n\nSecond run.')
      expect(state.messageBlocks.entities[blockIdsToDelete[0]]).toBeUndefined()
    })

    it('keeps BOTH main-text blocks when reasoning separates the two runs', async () => {
      const saveFinal = vi.fn().mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
      const callbacks = createMockCallbacks(
        mockAssistantMsgId,
        mockTopicId,
        mockAssistant,
        dispatch,
        getState,
        saveFinal
      )

      await processChunks(
        [
          { type: ChunkType.LLM_RESPONSE_CREATED },
          ...streamText('Before reasoning.'),
          { type: ChunkType.THINKING_START },
          { type: ChunkType.THINKING_DELTA, text: 'Let me think...', thinking_millsec: 500 },
          { type: ChunkType.THINKING_COMPLETE, text: 'Let me think...' },
          ...streamText('After reasoning.'),
          ...completionChunks
        ],
        callbacks
      )

      await vi.waitFor(() => {
        expect(getState().messages.entities[mockAssistantMsgId]?.status).toBe(AssistantMessageStatus.SUCCESS)
      })

      expect(saveFinal).toHaveBeenCalledTimes(1)
      const [, , messageUpdates, blocksToUpdate, blockIdsToDelete] = finalPersistCalls(saveFinal)[0]
      const mainTextBlocks = blocksToUpdate.filter((block) => block.type === MessageBlockType.MAIN_TEXT)
      expect(mainTextBlocks).toHaveLength(2)
      expect(mainTextBlocks.map((block) => block.content)).toEqual(['Before reasoning.', 'After reasoning.'])
      expect(messageUpdates.blocks).toHaveLength(3)
      expect(blockIdsToDelete).toEqual([])
      expect(getState().messages.entities[mockAssistantMsgId]?.blocks).toHaveLength(3)
    })

    it('leaves a single-run stream byte-identical to the un-normalized payload', async () => {
      const saveFinal = vi.fn().mockResolvedValue({ affectedFileIds: [], remainingReferenceCounts: {} })
      const callbacks = createMockCallbacks(
        mockAssistantMsgId,
        mockTopicId,
        mockAssistant,
        dispatch,
        getState,
        saveFinal
      )

      await processChunks(
        [{ type: ChunkType.LLM_RESPONSE_CREATED }, ...streamText('Hello world!'), ...completionChunks],
        callbacks
      )

      await vi.waitFor(() => {
        expect(getState().messages.entities[mockAssistantMsgId]?.status).toBe(AssistantMessageStatus.SUCCESS)
      })

      const [, , messageUpdates, blocksToUpdate, blockIdsToDelete] = finalPersistCalls(saveFinal)[0]
      // One run: nothing to fold, so nothing is deleted and the roster is the
      // referenced list itself.
      expect(blockIdsToDelete).toEqual([])
      expect(blocksToUpdate).toHaveLength(1)
      expect(blocksToUpdate[0]).toMatchObject({
        type: MessageBlockType.MAIN_TEXT,
        content: 'Hello world!',
        status: MessageBlockStatus.SUCCESS
      })
      expect(messageUpdates.blocks).toEqual([blocksToUpdate[0].id])
      expect(getState().messageBlocks.entities[blocksToUpdate[0].id] as MainTextMessageBlock | undefined).toMatchObject(
        {
          content: 'Hello world!'
        }
      )
    })
  })
})
