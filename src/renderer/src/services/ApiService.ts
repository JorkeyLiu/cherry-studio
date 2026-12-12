/**
 * 职责：提供原子化的、无状态的API调用函数
 */
import { loggerService } from '@logger'
import { buildStreamTextParams } from '@renderer/aiCore/prepareParams'
import type { AiSdkMiddlewareConfig } from '@renderer/aiCore/types/middlewareConfig'
import { buildProviderOptions } from '@renderer/aiCore/utils/options'
import { isDedicatedImageGenerationModel, isEmbeddingModel } from '@renderer/config/models'
import { getStoreSetting } from '@renderer/hooks/useSettings'
import i18n from '@renderer/i18n'
import type { Assistant, Model, Provider } from '@renderer/types'
import type { FetchChatCompletionParams } from '@renderer/types'
import type { StreamTextParams } from '@renderer/types/aiCoreTypes'
import { type Chunk, ChunkType } from '@renderer/types/chunk'
import type { Message, ResponseError } from '@renderer/types/newMessage'
import { removeSpecialCharactersForTopicName, uuid } from '@renderer/utils'
import { abortCompletion, readyToAbort } from '@renderer/utils/abortController'
import { trackTokenUsage } from '@renderer/utils/analytics'
import { isPromptToolUse, isSupportedToolUse } from '@renderer/utils/assistant'
import { isBlockAttachmentUnavailable } from '@renderer/utils/attachmentAvailability'
import { getErrorMessage, isAbortError } from '@renderer/utils/error'
import { purifyMarkdownImages } from '@renderer/utils/markdown'
import { findFileBlocks, findImageBlocks, getMainTextContent } from '@renderer/utils/messageUtils/find'
import {
  findFileSnapshotBlocks,
  getMainTextSnapshotContent,
  type SnapshotBlockMap
} from '@renderer/utils/messageUtils/snapshotBlocks'
import { assertProviderMatchesModel, createNoModelError, isNoModelError } from '@renderer/utils/noModelError'
import { containsSupportedVariables, replacePromptVariables } from '@renderer/utils/prompt'
import { storedAttachmentFileName } from '@shared/attachmentImageSource'
import { isEmpty, takeRight } from 'lodash'

import type { AiProviderConfig } from '../aiCore'
import { AiProvider } from '../aiCore'
import {
  // getAssistantProvider,
  // getAssistantSettings,
  createEphemeralAssistant,
  getDefaultModel,
  getProviderByModel,
  getQuickModel
} from './AssistantService'
import { readModelImagePayload } from './attachmentImagePayload'
import { type AuthorityUserSnapshot, ConversationService } from './ConversationService'
import { injectUserMessageWithKnowledgeSearchPrompt } from './KnowledgeService'
import type { BlockManager } from './messageStreaming'
import type { RequestAttachmentFilter } from './requestAttachmentAvailability'
import type { StreamProcessorCallbacks } from './StreamProcessingService'

// FIXME: 这里太多重复逻辑，需要重构

const logger = loggerService.withContext('ApiService')
const SUMMARY_REQUEST_TIMEOUT_MS = 15_000

/**
 * Resolve the effective model + provider for an API invocation, failing
 * explicitly BEFORE any provider/API/network access when the model slot is
 * unconfigured, its provider cannot be found, or the resolved provider does not
 * belong to the requested model (stale assistant model). Never silently falls
 * back to another model or the first provider. Exported only as a test seam.
 */
export function resolveModelAndProvider(model: Model | undefined): { model: Model; provider: Provider } {
  if (!model) {
    throw createNoModelError()
  }
  const provider = getProviderByModel(model)
  assertProviderMatchesModel(model, provider)
  return { model, provider }
}

/**
 * 将用户消息转换为LLM可以理解的格式并发送请求
 * @param request - 包含消息内容和助手信息的请求对象
 * @param onChunkReceived - 接收流式响应数据的回调函数
 */
// 目前先按照函数来写,后续如果有需要到class的地方就改回来
export async function transformMessagesAndFetch(
  request: {
    messages: Message[]
    assistant: Assistant
    blockManager: BlockManager
    assistantMsgId: string
    callbacks: StreamProcessorCallbacks
    topicId?: string // 添加 topicId 用于 trace
    branchId?: string | null
    allowedTools?: string[]
    authorityUser?: AuthorityUserSnapshot
    options: {
      signal?: AbortSignal
      timeout?: number
      headers?: Record<string, string>
    }
  },
  onChunkReceived: (chunk: Chunk) => void
) {
  const { messages, assistant, topicId } = request

  try {
    const { modelMessages, uiMessages, nothingSendable, attachmentFilter } =
      await ConversationService.prepareMessagesForModel(
        messages,
        assistant,
        topicId,
        request.authorityUser,
        request.branchId
      )

    // Nothing sendable for this turn (every attachment it carries is
    // unavailable on this device and no other content is left): the
    // trigger-scoped top notice was already emitted during preparation, and the
    // operation ends here as an explicit no-op. No provider request is issued
    // and NO chunk is emitted — in particular no ERROR chunk — so no
    // assistant/error block is created and the surrounding lifecycle simply
    // finishes. This resets no persisted answer and writes nothing.
    if (nothingSendable) {
      return
    }

    // replace prompt variables
    assistant.prompt = await replacePromptVariables(assistant.prompt, assistant.model?.name)

    // 专用图像生成模型直接走 fetchImageGeneration
    const model = assistant.model || getDefaultModel()
    if (model && isDedicatedImageGenerationModel(model)) {
      await fetchImageGeneration({
        messages: uiMessages,
        assistant,
        onChunkReceived,
        // The dedicated path reads attachment blocks directly from the request
        // view, so it must receive the very same request-local filter the
        // conversion used — otherwise a block excluded from this request (for
        // example historical media the user turned off) would still be read and
        // sent as edit input.
        attachmentFilter
      })
      return
    }

    // inject knowledge search prompt into model messages
    await injectUserMessageWithKnowledgeSearchPrompt({
      modelMessages,
      assistant,
      assistantMsgId: request.assistantMsgId,
      topicId: request.topicId,
      blockManager: request.blockManager,
      setCitationBlockId: request.callbacks.setCitationBlockId!
    })

    await fetchChatCompletion({
      messages: modelMessages,
      assistant: assistant,
      topicId: request.topicId,
      allowedTools: request.allowedTools,
      requestOptions: request.options,
      uiMessages,
      onChunkReceived
    })
  } catch (error: any) {
    onChunkReceived({ type: ChunkType.ERROR, error })
  }
}

/**
 * Note: This path always uses AI SDK streaming under the hood via `streamText`.
 * There is no `generateText` (non-stream) branch inside this function.
 */
export async function fetchChatCompletion({
  messages,
  prompt,
  assistant,
  requestOptions,
  onChunkReceived,
  topicId,
  uiMessages,
  allowedTools
}: FetchChatCompletionParams) {
  logger.info('fetchChatCompletion called with detailed context', {
    messageCount: messages?.length || 0,
    prompt: prompt,
    assistantId: assistant.id,
    topicId,
    hasTopicId: !!topicId,
    modelId: assistant.model?.id,
    modelName: assistant.model?.name
  })

  // Resolve the model and its provider. Throws before any provider/API/network
  // access when the model slot is unconfigured.
  const { model: resolvedModel, provider: resolvedProvider } = resolveModelAndProvider(
    assistant.model || getDefaultModel()
  )

  // Get base provider and apply API key rotation
  // NOTE: Shallow copy is intentional. Provider objects are not mutated by downstream code.
  // Nested properties (if any) are never modified after creation.
  const baseProvider = resolvedProvider
  const providerWithRotatedKey = {
    ...baseProvider,
    apiKey: getRotatedApiKey(baseProvider)
  }

  const AI = new AiProvider(resolvedModel, providerWithRotatedKey)
  const provider = AI.getActualProvider()

  onChunkReceived({ type: ChunkType.LLM_RESPONSE_CREATED })

  if (prompt) {
    messages = [
      {
        role: 'user',
        content: prompt
      }
    ]
  }

  // 使用 transformParameters 模块构建参数
  const {
    params: aiSdkParams,
    modelId,
    capabilities,
    idleTimeout
  } = await buildStreamTextParams(messages, assistant, provider, {
    allowedTools,
    requestOptions
  })

  // Unit B: prompt tool use applies only on explicit user selection. Native
  // `function` mode is never downgraded because of model function-calling
  // metadata; protocol encode failures surface through the existing APICallError chain.
  const usePromptToolUse = isPromptToolUse(assistant)

  const middlewareConfig: AiSdkMiddlewareConfig = {
    streamOutput: assistant.settings?.streamOutput ?? true,
    onChunk: onChunkReceived,
    enableReasoning: capabilities.enableReasoning,
    isPromptToolUse: usePromptToolUse,
    isSupportedToolUse: isSupportedToolUse(assistant),
    enableGenerateImage: capabilities.enableGenerateImage,
    enableUrlContext: capabilities.enableUrlContext,
    uiMessages,
    knowledgeRecognition: assistant.knowledgeRecognition,
    idleTimeout
  }

  // Wrap onChunkReceived to automatically track token usage on completion
  const originalOnChunk = middlewareConfig.onChunk
  middlewareConfig.onChunk = (chunk: Chunk) => {
    if (chunk.type === ChunkType.BLOCK_COMPLETE) {
      trackTokenUsage({ usage: chunk.response?.usage, model: assistant?.model, source: 'chat' })
    }
    originalOnChunk?.(chunk)
  }

  // --- Call AI Completions ---
  await AI.completions(modelId, aiSdkParams, {
    ...middlewareConfig,
    assistant,
    topicId,
    callType: 'chat',
    uiMessages
  })
}

/**
 * 从消息中收集图像（用于图像编辑）
 * 收集用户消息中上传的图像和助手消息中生成的图像
 *
 * `attachmentFilter` 是本次请求的 request-local 附件视图（与请求转换使用的是
 * 同一个对象）：其中的块被排除于本次请求之外（载荷缺失，或历史媒体被用户关闭），
 * 因此在读取任何载荷之前跳过 —— 既不做 IO，也不把被排除的历史图像当作编辑输入。
 * 未提供过滤器时保持既有行为。
 *
 * @internal 导出仅为聚焦测试（image collection 的 LOCK-UI-2 覆盖）；
 *           生产调用方仍只有 fetchImageGeneration。
 */
export async function collectImagesFromMessages(
  userMessage: Message,
  assistantMessage?: Message,
  attachmentFilter?: RequestAttachmentFilter
): Promise<string[]> {
  const images: string[] = []

  // 收集用户消息中的图像
  // NOTE: stored file names are resolved through `storedAttachmentFileName`,
  // which rebuilds the physical dotted name (`<id>.png` / `<id>.webp`) every
  // write path created. Rows written by older save paths recorded `ext` without
  // the dot (`png`) while the file on disk was still `<id>.png`, so a verbatim
  // `id + ext` concatenation would resolve to `<id>png` and fail with ENOENT.
  // Also note: `block.file.type` is a FileType enum (e.g. "image"), NOT a MIME
  // type. `base64Image` derives the real MIME from the stored extension
  // internally (and normalizes jpg → image/jpeg).
  const userImageBlocks = findImageBlocks(userMessage)
  for (const block of userImageBlocks) {
    // LOCK-UI-2: degraded imported image — omit from generation input and
    // NEVER attempt the file:base64Image IPC against a missing payload.
    if (isBlockAttachmentUnavailable(block)) {
      continue
    }
    // Request-local exclusion (same view the request conversion used).
    if (attachmentFilter?.unavailableBlockIds.has(block.id)) {
      continue
    }
    if (block.file) {
      const { data } = await readModelImagePayload(storedAttachmentFileName(block.file))
      images.push(data)
    }
  }

  // 收集助手消息中的图像（用于继续编辑生成的图像）
  if (assistantMessage) {
    const assistantImageBlocks = findImageBlocks(assistantMessage)
    for (const block of assistantImageBlocks) {
      // LOCK-UI-2: degraded imported image — omitted from generation input,
      // no base64Image IPC and no url reuse (the attachment is unavailable).
      if (isBlockAttachmentUnavailable(block)) {
        continue
      }
      // Request-local exclusion: a historical image omitted from this request
      // (media context off) is neither read nor reused as edit input.
      if (attachmentFilter?.unavailableBlockIds.has(block.id)) {
        continue
      }
      if (block.file) {
        try {
          const { data } = await readModelImagePayload(storedAttachmentFileName(block.file))
          images.push(data)
        } catch (error) {
          logger.error('Failed to load assistant image file, image will be excluded:', {
            fileName: block.file.name,
            error: error as Error
          })
        }
      } else if (block.url) {
        images.push(block.url)
      }
    }
  }

  return images
}

/**
 * 独立的图像生成函数
 * 专用于 DALL-E、GPT-Image-1 等专用图像生成模型
 */
export async function fetchImageGeneration({
  messages,
  assistant,
  onChunkReceived,
  attachmentFilter
}: {
  messages: Message[]
  assistant: Assistant
  onChunkReceived: (chunk: Chunk) => void
  /**
   * The request-local attachment view `messages` was prepared with. Blocks it
   * excludes are never read as generation/edit input for this request.
   */
  attachmentFilter?: RequestAttachmentFilter
}) {
  // Resolve the model and its provider. Throws before any provider/API/network
  // access when the model slot is unconfigured.
  const { model: resolvedModel, provider: resolvedProvider } = resolveModelAndProvider(
    assistant.model || getDefaultModel()
  )

  // 创建 AI provider
  const baseProvider = resolvedProvider
  const providerWithRotatedKey = {
    ...baseProvider,
    apiKey: getRotatedApiKey(baseProvider)
  }
  const aiProvider = new AiProvider(resolvedModel, providerWithRotatedKey)

  onChunkReceived({ type: ChunkType.LLM_RESPONSE_CREATED })
  onChunkReceived({ type: ChunkType.IMAGE_CREATED })

  const startTime = Date.now()

  try {
    // 提取 prompt 和图像
    const lastUserMessage = messages.findLast((m) => m.role === 'user')
    const lastAssistantMessage = messages.findLast((m) => m.role === 'assistant')

    if (!lastUserMessage) {
      throw new Error('No user message found for image generation.')
    }

    const prompt = getMainTextContent(lastUserMessage)
    // Same request-local filter the messages were prepared with: excluded
    // blocks (unavailable payload, or historical media omitted by the media
    // context switch) must not become edit input.
    const inputImages = await collectImagesFromMessages(lastUserMessage, lastAssistantMessage, attachmentFilter)

    // 调用 generateImage 或 editImage
    // 使用默认图像生成配置
    const imageSize = '1024x1024'
    const batchSize = 1

    let images: string[]
    if (inputImages.length > 0) {
      images = await aiProvider.editImage({
        model: assistant.model!.id,
        prompt: prompt || '',
        inputImages,
        imageSize
      })
    } else {
      images = await aiProvider.generateImage({
        model: assistant.model!.id,
        prompt: prompt || '',
        imageSize,
        batchSize
      })
    }

    // 发送结果 chunks
    const imageType = images[0]?.startsWith('data:') ? 'base64' : 'url'
    onChunkReceived({
      type: ChunkType.IMAGE_COMPLETE,
      image: { type: imageType, images }
    })

    // Emit BLOCK_COMPLETE so the stream processor's onComplete runs and the
    // assistant message transitions out of "processing". Without this, the
    // trailing PlaceholderBlock in Blocks/index.tsx stays visible next to the
    // finished image because `isMessageProcessing(message)` remains true.
    const imageResponse = {
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      metrics: {
        completion_tokens: 0,
        time_first_token_millsec: 0,
        time_completion_millsec: Date.now() - startTime
      }
    }
    onChunkReceived({ type: ChunkType.BLOCK_COMPLETE, response: imageResponse })
    onChunkReceived({ type: ChunkType.LLM_RESPONSE_COMPLETE, response: imageResponse })
  } catch (error) {
    onChunkReceived({ type: ChunkType.ERROR, error: error as Error })
    throw error
  }
}

export async function fetchMessagesSummary({
  messages,
  blocksById
}: {
  messages: Message[]
  /**
   * Explicit snapshot block source for bounded authority messages.
   * When supplied, main-text/file names resolve from this map via the
   * snapshot helpers instead of the loaded Redux projection. Absent =
   * legacy live-store resolution (preserved for existing Message[] and
   * single-message title call sites).
   */
  blocksById?: SnapshotBlockMap
}): Promise<{ text: string | null; error?: string }> {
  let prompt = getStoreSetting('topicNamingPrompt') || i18n.t('prompts.title')
  const model = getQuickModel()

  if (!model) {
    // Unconfigured model slot: fail explicitly, no provider/API access.
    return { text: null, error: i18n.t('message.error.enter.model') }
  }

  if (prompt && containsSupportedVariables(prompt)) {
    prompt = await replacePromptVariables(prompt, model.name)
  }

  // 总结上下文总是取最后5条消息
  const contextMessages = takeRight(messages, 5)
  // Exact-provider resolution: a stale quickModel (its provider is gone or
  // belongs to another entry) fails explicitly before any provider/API
  // access instead of silently substituting the default provider. Unknown
  // manually added model ids with a valid exact provider still proceed.
  let provider: Provider
  try {
    provider = resolveModelAndProvider(model).provider
  } catch (error) {
    if (isNoModelError(error)) {
      return { text: null, error: i18n.t('message.error.enter.model') }
    }
    throw error
  }

  if (!hasApiKey(provider)) {
    return { text: null, error: i18n.t('error.no_api_key') }
  }

  // Apply API key rotation
  // NOTE: Shallow copy is intentional. Provider objects are not mutated by downstream code.
  // Nested properties (if any) are never modified after creation.
  const providerWithRotatedKey = {
    ...provider,
    apiKey: getRotatedApiKey(provider)
  }

  const AI = new AiProvider(model, providerWithRotatedKey)
  const actualProvider = AI.getActualProvider()

  const topicId = messages?.find((message) => message.topicId)?.topicId || ''

  // LLM对多条消息的总结有问题，用单条结构化的消息表示会话内容会更好
  const structredMessages = contextMessages.map((message) => {
    const mainText = blocksById ? getMainTextSnapshotContent(message, blocksById) : getMainTextContent(message)
    const structredMessage = {
      role: message.role,
      mainText: purifyMarkdownImages(mainText)
    }

    // 让LLM知道消息中包含的文件，但只提供文件名
    // 对助手消息而言，没有提供工具调用结果等更多信息，仅提供文本上下文。
    const fileBlocks = blocksById ? findFileSnapshotBlocks(message, blocksById) : findFileBlocks(message)
    let fileList: Array<string> = []
    if (fileBlocks.length && fileBlocks.length > 0) {
      fileList = fileBlocks.map((fileBlock) => fileBlock.file.origin_name)
    }
    return {
      ...structredMessage,
      files: fileList.length > 0 ? fileList : undefined
    }
  })
  const conversation = JSON.stringify(structredMessages)

  // Non-persisted request-local assistant (no fixed identity, no topics).
  const summaryAssistant = createEphemeralAssistant({
    prompt,
    model,
    settings: {
      reasoning_effort: 'none',
      qwenThinkMode: false
    }
  }) satisfies Assistant

  const { providerOptions, standardParams } = buildProviderOptions(summaryAssistant, model, actualProvider, {
    enableReasoning: false,
    enableGenerateImage: false
  })

  const llmMessages = {
    system: prompt,
    prompt: conversation,
    providerOptions,
    ...standardParams,
    abortSignal: AbortSignal.timeout(SUMMARY_REQUEST_TIMEOUT_MS),
    maxRetries: 0
  }

  const middlewareConfig: AiSdkMiddlewareConfig = {
    streamOutput: false,
    enableReasoning: false,
    isPromptToolUse: false,
    isSupportedToolUse: false,
    enableGenerateImage: false,
    enableUrlContext: false
  }
  try {
    // 从 messages 中找到有 traceId 的助手消息，用于绑定现有 trace
    const messageWithTrace = messages.find((m) => m.role === 'assistant' && m.traceId)

    if (messageWithTrace && messageWithTrace.traceId) {
      // 导入并调用 appendTrace 来绑定现有 trace，传入summary使用的模型名
      const { appendTrace } = await import('@renderer/services/SpanManagerService')
      await appendTrace({ topicId, traceId: messageWithTrace.traceId, model })
    }

    const { getText, usage } = await AI.completions(model.id, llmMessages, {
      ...middlewareConfig,
      assistant: summaryAssistant,
      topicId,
      callType: 'summary'
    })

    trackTokenUsage({ usage, model })

    const text = getText()
    const result = removeSpecialCharactersForTopicName(text)
    return result ? { text: result } : { text: null, error: i18n.t('error.no_response') }
  } catch (error: unknown) {
    return { text: null, error: getErrorMessage(error) }
  }
}

export async function fetchNoteSummary({ content, assistant }: { content: string; assistant?: Assistant }) {
  let prompt = getStoreSetting('topicNamingPrompt') || i18n.t('prompts.title')
  // Non-persisted request-local assistant when the caller passes none
  // (no fixed identity, no topics); a passed assistant is used as-is.
  const resolvedAssistant = assistant || createEphemeralAssistant()
  const model = getQuickModel() || resolvedAssistant.model || getDefaultModel()

  if (!model) {
    // Unconfigured model slot: fail explicitly, no provider/API access.
    return null
  }

  if (prompt && containsSupportedVariables(prompt)) {
    prompt = await replacePromptVariables(prompt, model.name)
  }

  // Exact-provider resolution (see fetchMessagesSummary): stale references
  // fail before any provider/API access; unknown ids with a valid exact
  // provider still proceed.
  let provider: Provider
  try {
    provider = resolveModelAndProvider(model).provider
  } catch (error) {
    if (isNoModelError(error)) {
      return null
    }
    throw error
  }

  if (!hasApiKey(provider)) {
    return null
  }

  // Apply API key rotation
  // NOTE: Shallow copy is intentional. Provider objects are not mutated by downstream code.
  // Nested properties (if any) are never modified after creation.
  const providerWithRotatedKey = {
    ...provider,
    apiKey: getRotatedApiKey(provider)
  }

  const AI = new AiProvider(model, providerWithRotatedKey)

  // only 2000 char and no images
  const truncatedContent = content.substring(0, 2000)
  const purifiedContent = purifyMarkdownImages(truncatedContent)

  const summaryAssistant = {
    ...resolvedAssistant,
    settings: {
      ...resolvedAssistant.settings,
      reasoning_effort: undefined,
      qwenThinkMode: false
    },
    prompt,
    model
  }

  const llmMessages = {
    system: prompt,
    prompt: purifiedContent,
    abortSignal: AbortSignal.timeout(SUMMARY_REQUEST_TIMEOUT_MS),
    maxRetries: 0
  }

  const middlewareConfig: AiSdkMiddlewareConfig = {
    streamOutput: false,
    enableReasoning: false,
    isPromptToolUse: false,
    isSupportedToolUse: false,
    enableGenerateImage: false,
    enableUrlContext: false
  }

  try {
    const { getText, usage } = await AI.completions(model.id, llmMessages, {
      ...middlewareConfig,
      assistant: summaryAssistant,
      callType: 'summary'
    })

    trackTokenUsage({ usage, model })

    const text = getText()
    return removeSpecialCharactersForTopicName(text) || null
  } catch (error: any) {
    return null
  }
}

// export async function fetchSearchSummary({ messages, assistant }: { messages: Message[]; assistant: Assistant }) {
//   const model = getQuickModel() || assistant.model || getDefaultModel()
//   const provider = getProviderByModel(model)

//   if (!hasApiKey(provider)) {
//     return null
//   }

//   const topicId = messages?.find((message) => message.topicId)?.topicId || undefined

//   const AI = new AiProvider(provider)

//   const params: CompletionsParams = {
//     callType: 'search',
//     messages: messages,
//     assistant,
//     streamOutput: false,
//     topicId
//   }

//   return await AI.completionsForTrace(params)
// }

export async function fetchGenerate({
  prompt,
  content,
  model
}: {
  prompt: string
  content: string
  model?: Model
}): Promise<string> {
  if (!model) {
    model = getDefaultModel()
  }
  if (!model) {
    // Unconfigured model slot: fail explicitly, no provider/API access.
    return ''
  }
  // Exact-provider resolution (see fetchMessagesSummary): stale references
  // fail before any provider/API access; unknown ids with a valid exact
  // provider still proceed.
  let provider: Provider
  try {
    provider = resolveModelAndProvider(model).provider
  } catch (error) {
    if (isNoModelError(error)) {
      return ''
    }
    throw error
  }

  if (!hasApiKey(provider)) {
    return ''
  }

  // Apply API key rotation
  // NOTE: Shallow copy is intentional. Provider objects are not mutated by downstream code.
  // Nested properties (if any) are never modified after creation.
  const providerWithRotatedKey = {
    ...provider,
    apiKey: getRotatedApiKey(provider)
  }

  const AI = new AiProvider(model, providerWithRotatedKey)

  const assistant = createEphemeralAssistant({ model, prompt })

  // const params: CompletionsParams = {
  //   callType: 'generate',
  //   messages: content,
  //   assistant,
  //   streamOutput: false
  // }

  const middlewareConfig: AiSdkMiddlewareConfig = {
    streamOutput: assistant.settings?.streamOutput ?? false,
    enableReasoning: false,
    isPromptToolUse: false,
    isSupportedToolUse: false,
    enableGenerateImage: false,
    enableUrlContext: false
  }

  try {
    const result = await AI.completions(
      model.id,
      {
        system: prompt,
        prompt: content
      },
      {
        ...middlewareConfig,
        assistant,
        callType: 'generate'
      }
    )

    trackTokenUsage({ usage: result.usage, model })

    return result.getText() || ''
  } catch (error: any) {
    return ''
  }
}

export function hasApiKey(provider: Provider | undefined) {
  if (!provider) return false
  // Explicit per-connection option, not brand ids/types.
  // Unset requiresApiKey defaults to true.
  if (provider.apiOptions?.requiresApiKey === false) return true
  return !isEmpty(provider.apiKey)
}

/**
 * Get rotated API key for providers that support multiple keys
 * Returns empty string for providers that don't require API keys
 */
export function getRotatedApiKey(provider: Provider): string {
  // Handle providers that don't require API keys
  if (!provider.apiKey || provider.apiKey.trim() === '') {
    return ''
  }

  const keys = provider.apiKey
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean)

  if (keys.length === 0) {
    return ''
  }

  const keyName = `provider:${provider.id}:last_used_key`

  // If only one key, return it directly
  if (keys.length === 1) {
    return keys[0]
  }

  const lastUsedKey = window.keyv.get(keyName)
  if (!lastUsedKey) {
    window.keyv.set(keyName, keys[0])
    return keys[0]
  }

  const currentIndex = keys.indexOf(lastUsedKey)

  // Log when the last used key is no longer in the list
  if (currentIndex === -1) {
    logger.debug('Last used API key no longer found in provider keys, falling back to first key', {
      providerId: provider.id,
      lastUsedKey: lastUsedKey.substring(0, 8) + '...' // Only log first 8 chars for security
    })
  }

  const nextIndex = (currentIndex + 1) % keys.length
  const nextKey = keys[nextIndex]
  window.keyv.set(keyName, nextKey)

  return nextKey
}

export async function fetchModels(provider: Provider): Promise<Model[]> {
  // Apply API key rotation
  // NOTE: Shallow copy is intentional. Provider objects are not mutated by downstream code.
  // Nested properties (if any) are never modified after creation.
  const providerWithRotatedKey = {
    ...provider,
    apiKey: getRotatedApiKey(provider)
  }

  const AI = new AiProvider(providerWithRotatedKey)

  try {
    return await AI.models()
  } catch (error) {
    logger.error('Failed to fetch models from provider', {
      providerId: provider.id,
      providerName: provider.name,
      error: error instanceof Error ? error.message : String(error)
    })
    return []
  }
}

export function checkApiProvider(provider: Provider): void {
  // Explicit per-connection option, not brand ids/types.
  // Unset requiresApiKey defaults to true.
  const needsApiKey = provider.apiOptions?.requiresApiKey !== false

  if (needsApiKey) {
    if (!provider.apiKey) {
      window.toast.error(i18n.t('message.error.enter.api.label'))
      throw new Error(i18n.t('message.error.enter.api.label'))
    }
  }

  if (!provider.apiHost) {
    window.toast.error(i18n.t('message.error.enter.api.host'))
    throw new Error(i18n.t('message.error.enter.api.host'))
  }

  if (isEmpty(provider.models)) {
    window.toast.error(i18n.t('message.error.enter.model'))
    throw createNoModelError()
  }
}

/**
 * Validates that a provider/model pair is working by sending a minimal request.
 * @param provider - The provider configuration to test.
 * @param model - The model to use for the validation request (chat or embeddings).
 * @param timeout - Maximum time (ms) to wait for the request to complete. Defaults to 15000 ms.
 * @throws {Error} If the request fails or times out, indicating the API is not usable.
 */
export async function checkApi(provider: Provider, model: Model, timeout = 15000): Promise<void> {
  checkApiProvider(provider)

  const ai = new AiProvider(model, provider)

  // Non-persisted request-local check assistant (no fixed identity, no topics).
  const assistant = createEphemeralAssistant({ model, prompt: 'test' })

  if (isEmbeddingModel(model)) {
    logger.info('checkApi: embedding model detected, calling getEmbeddingDimensions', { modelId: model.id })
    const timerPromise = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timeout')), timeout))
    await Promise.race([ai.getEmbeddingDimensions(model), timerPromise])
  } else {
    const abortId = uuid()
    const signal = readyToAbort(abortId)
    let streamError: ResponseError | undefined
    // Connection session identity (`x-opencode-session`) is owned exclusively
    // by the AiProvider request boundary: this detection request carries no
    // headers of its own (no topic, no synthetic check id here). On the Go
    // endpoint the boundary mints one request-local opaque identity for this
    // invocation; non-Go hosts send nothing.
    const params: StreamTextParams = {
      system: assistant.prompt,
      prompt: 'hi',
      abortSignal: signal
    }
    const config: AiProviderConfig = {
      streamOutput: true,
      enableReasoning: false,
      isSupportedToolUse: false,
      enableGenerateImage: false,
      isPromptToolUse: false,
      enableUrlContext: false,
      assistant,
      callType: 'check',
      onChunk: (chunk: Chunk) => {
        if (chunk.type === ChunkType.ERROR) {
          streamError = chunk.error
        } else {
          abortCompletion(abortId)
        }
      }
    }

    try {
      await ai.completions(model.id, params, config)
    } catch (e) {
      if (!isAbortError(e) && !isAbortError(streamError)) {
        throw streamError ?? e
      }
    }
  }
}

export async function checkModel(provider: Provider, model: Model, timeout = 15000): Promise<{ latency: number }> {
  const startTime = performance.now()
  await checkApi(provider, model, timeout)
  return { latency: performance.now() - startTime }
}
