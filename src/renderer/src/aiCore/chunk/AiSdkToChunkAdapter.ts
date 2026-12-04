/**
 * AI SDK 到 Cherry Studio Chunk 适配器
 * 用于将 AI SDK 的 fullStream 转换为 Cherry Studio 的 chunk 格式
 */

import { loggerService } from '@logger'
import type { AISDKWebSearchResult, WebSearchResults, WebSearchSource } from '@renderer/types'
import { WEB_SEARCH_SOURCE } from '@renderer/types'
import type { Chunk, ProviderMetadata } from '@renderer/types/chunk'
import { ChunkType } from '@renderer/types/chunk'
import { ProviderSpecificError } from '@renderer/types/provider-specific-error'
import { formatErrorMessage, isAbortError } from '@renderer/utils/error'
import type { IdleTimeoutHandle } from '@renderer/utils/IdleTimeoutController'
import { flushLinkConverterBuffer } from '@renderer/utils/linkConverter'
import { AISDKError, type TextStreamPart, type ToolSet } from 'ai'

import { ToolCallChunkHandler } from './handleToolCallChunk'
import { ClientReceivedStreamAccumulator } from './streamOutputRate'

const logger = loggerService.withContext('AiSdkToChunkAdapter')

/**
 * AI SDK 到 Cherry Studio Chunk 适配器类
 * 处理 fullStream 到 Cherry Studio chunk 的转换
 */
export class AiSdkToChunkAdapter {
  toolCallHandler: ToolCallChunkHandler
  private accumulate: boolean | undefined
  private responseStartTimestamp: number | null = null
  private firstTokenTimestamp: number | null = null
  private providerId?: string
  private idleTimeout?: IdleTimeoutHandle
  private hasActiveReasoning = false
  private hasActiveText = false
  private thinkingStarted = false
  private hasTerminalChunk = false
  private measureStreamOutput: boolean
  private streamOutputAccumulator: ClientReceivedStreamAccumulator | null = null

  constructor(
    private onChunk: (chunk: Chunk) => void,
    _mcpTools: unknown[] = [],
    accumulate?: boolean,
    _enableWebSearch?: boolean,
    providerId?: string,
    idleTimeout?: IdleTimeoutHandle,
    streamOutput = false
  ) {
    this.toolCallHandler = new ToolCallChunkHandler(onChunk, [])
    this.accumulate = accumulate
    this.providerId = providerId
    this.idleTimeout = idleTimeout
    this.measureStreamOutput = streamOutput
  }

  private markFirstTokenIfNeeded() {
    if (this.firstTokenTimestamp === null && this.responseStartTimestamp !== null) {
      this.firstTokenTimestamp = Date.now()
    }
  }

  private resetTimingState() {
    this.responseStartTimestamp = null
    this.firstTokenTimestamp = null
    this.streamOutputAccumulator = this.measureStreamOutput ? new ClientReceivedStreamAccumulator() : null
    this.hasActiveReasoning = false
    this.hasActiveText = false
    this.thinkingStarted = false
  }

  private static hasVisibleText(value: string | undefined | null): boolean {
    return typeof value === 'string' && /\S/.test(value)
  }

  /**
   * 处理 AI SDK 流结果
   * @param aiSdkResult AI SDK 的流结果对象
   * @returns 最终的文本内容
   */
  async processStream(aiSdkResult: any): Promise<string> {
    // The stream is the single source of truth for abort handling.
    // The AI SDK (resilient stream) guarantees: abort → enqueue { type: 'abort' }
    // → close gracefully. convertAndEmitChunk processes the abort part and
    // emits ChunkType.ERROR → onError.
    if (aiSdkResult.fullStream) {
      await this.readFullStream(aiSdkResult.fullStream)
    }

    try {
      return await aiSdkResult.text
    } catch (error: any) {
      // The text promise rejects when no steps completed (e.g. abort during thinking).
      // The abort was already handled via the 'abort' stream part above.
      if (isAbortError(error)) {
        return ''
      }
      throw error
    }
  }

  /**
   * 读取 fullStream 并转换为 Cherry Studio chunks
   * @param fullStream AI SDK 的 fullStream (ReadableStream)
   */
  private async readFullStream(fullStream: ReadableStream<TextStreamPart<ToolSet>>) {
    const reader = fullStream.getReader()
    const final = {
      text: '',
      reasoningContent: '',
      webSearchResults: [],
      reasoningId: '',
      providerMetadata: undefined as ProviderMetadata | undefined
    }
    this.resetTimingState()
    this.hasTerminalChunk = false
    this.responseStartTimestamp = Date.now()

    try {
      while (true) {
        const { done, value } = await reader.read()

        // Reset idle timeout on every chunk received from the stream
        this.idleTimeout?.reset()

        if (done) {
          // Link conversion (external websearch) removed — flush any residual buffer best-effort without gating.
          try {
            const remainingText = flushLinkConverterBuffer()
            if (remainingText) {
              this.markFirstTokenIfNeeded()
              this.onChunk({
                type: ChunkType.TEXT_DELTA,
                text: remainingText
              })
            }
          } catch {}
          // Normal EOF without an explicit finish: converge exactly once.
          // Error/abort chunks already marked a terminal and must never be
          // overwritten with SUCCESS; thrown read errors skip this path.
          if (!this.hasTerminalChunk) {
            this.hasTerminalChunk = true
            this.emitThinkingCompleteIfNeeded(final)
            this.emitBlockCompletion(final, undefined)
          }
          break
        }

        // 转换并发送 chunk
        this.convertAndEmitChunk(value, final)
      }
    } finally {
      reader.releaseLock()
      this.resetTimingState()
      // Clean up the idle timeout timer when the stream ends
      this.idleTimeout?.cleanup()
    }
  }

  /**
   * 如果已发出可见 thinking（THINKING_START），发送 THINKING_COMPLETE chunk 并清空。
   * 仅 start/空白 delta 的挂起 reasoning 在此静默丢弃，不创建空 thinking block。
   * @param final 包含 reasoningContent 的状态对象
   */
  private emitThinkingCompleteIfNeeded(final: { reasoningContent: string; [key: string]: any }) {
    if (this.thinkingStarted) {
      this.onChunk({
        type: ChunkType.THINKING_COMPLETE,
        text: final.reasoningContent || ''
      })
      final.reasoningContent = ''
      this.hasActiveReasoning = false
      this.thinkingStarted = false
      final.reasoningId = ''
    } else if (this.hasActiveReasoning || final.reasoningContent) {
      // No visible thinking was ever emitted: drop pending id/content silently.
      final.reasoningContent = ''
      this.hasActiveReasoning = false
      this.thinkingStarted = false
      final.reasoningId = ''
    }
  }

  private emitBlockCompletion(
    final: { text: string; reasoningContent: string },
    totalUsage?: { inputTokens?: number | null; outputTokens?: number | null; totalTokens?: number | null }
  ) {
    const usage = {
      completion_tokens: totalUsage?.outputTokens || 0,
      prompt_tokens: totalUsage?.inputTokens || 0,
      total_tokens: totalUsage?.totalTokens || 0
    }
    const metrics = this.buildMetrics(totalUsage)
    const baseResponse = {
      text: final.text || '',
      reasoning_content: final.reasoningContent || ''
    }

    this.onChunk({
      type: ChunkType.BLOCK_COMPLETE,
      response: {
        ...baseResponse,
        usage: { ...usage },
        metrics: metrics ? { ...metrics } : undefined
      }
    })
    this.onChunk({
      type: ChunkType.LLM_RESPONSE_COMPLETE,
      response: {
        ...baseResponse,
        usage: { ...usage },
        metrics: metrics ? { ...metrics } : undefined
      }
    })
    this.resetTimingState()
  }

  /**
   * 转换 AI SDK chunk 为 Cherry Studio chunk 并调用回调
   * @param chunk AI SDK 的 chunk 数据
   */
  private convertAndEmitChunk(
    chunk: TextStreamPart<any>,
    final: {
      text: string
      reasoningContent: string
      webSearchResults: AISDKWebSearchResult[]
      reasoningId: string
      providerMetadata: ProviderMetadata | undefined
    }
  ) {
    logger.silly(`AI SDK chunk type: ${chunk.type}`, chunk)
    switch (chunk.type) {
      // === 文本相关事件 ===
      case 'text-start':
        // 如果有未完成的思考内容，先生成 THINKING_COMPLETE
        // 这处理了某些提供商不发送 reasoning-end 事件的情况
        this.emitThinkingCompleteIfNeeded(final)
        if (!this.hasActiveText) {
          this.onChunk({
            type: ChunkType.TEXT_START
          })
          this.hasActiveText = true
        }
        break
      case 'text-delta': {
        // Capture the raw SDK content delta at adapter ingress, before any
        // visibility filter, link conversion or fallback emission.
        this.streamOutputAccumulator?.record(performance.now(), chunk.text)
        // Bare text-delta without TEXT_START must close active reasoning and emit canonical TEXT_START once
        if (this.hasActiveReasoning || final.reasoningContent) {
          this.emitThinkingCompleteIfNeeded(final)
        }
        if (!this.hasActiveText) {
          this.onChunk({
            type: ChunkType.TEXT_START
          })
          this.hasActiveText = true
        }
        const processedText = chunk.text || ''
        const finalText: string = processedText

        if (this.accumulate) {
          final.text += finalText
        } else {
          final.text = finalText
        }

        // Extract thoughtSignature from providerMetadata.google and preserve it
        const newSignature = chunk.providerMetadata?.google?.thoughtSignature as string | undefined
        if (newSignature) {
          final.providerMetadata = {
            ...final.providerMetadata,
            google: {
              ...final.providerMetadata?.google,
              thoughtSignature: newSignature
            }
          }
        }

        // Only emit chunk if there's text to send
        if (finalText) {
          this.markFirstTokenIfNeeded()
          this.onChunk({
            type: ChunkType.TEXT_DELTA,
            text: this.accumulate ? final.text : finalText,
            providerMetadata: final.providerMetadata
          })
        }
        break
      }
      case 'text-end':
        this.onChunk({
          type: ChunkType.TEXT_COMPLETE,
          text: (chunk.providerMetadata?.text?.value as string) ?? final.text ?? '',
          providerMetadata: final.providerMetadata
        })
        final.text = ''
        // Clear providerMetadata for next text block
        final.providerMetadata = undefined
        this.hasActiveText = false
        break
      case 'reasoning-start':
        final.reasoningId = chunk.id
        // Delay THINKING_START until the first visible delta so empty
        // Responses reasoning items never create an empty thinking block.
        this.hasActiveReasoning = true
        break
      case 'reasoning-delta': {
        this.streamOutputAccumulator?.record(performance.now(), chunk.text)
        // Preserve raw text (including leading whitespace) but only start
        // the visible thinking lifecycle once non-whitespace appears.
        final.reasoningContent += chunk.text || ''
        this.hasActiveReasoning = true
        if (!AiSdkToChunkAdapter.hasVisibleText(final.reasoningContent)) {
          break
        }
        if (!this.thinkingStarted) {
          this.thinkingStarted = true
          this.onChunk({
            type: ChunkType.THINKING_START
          })
        }
        if (AiSdkToChunkAdapter.hasVisibleText(chunk.text)) {
          this.markFirstTokenIfNeeded()
        }
        this.onChunk({
          type: ChunkType.THINKING_DELTA,
          text: final.reasoningContent || ''
        })
        break
      }
      case 'reasoning-end':
        this.emitThinkingCompleteIfNeeded(final)
        break

      // === 工具调用相关事件（原始 AI SDK 事件，如果没有被中间件处理） ===

      case 'tool-input-start':
        this.toolCallHandler.handleToolInputStart(chunk)
        break
      case 'tool-input-delta':
        this.toolCallHandler.handleToolInputDelta(chunk)
        break
      case 'tool-input-end':
        this.toolCallHandler.handleToolInputEnd(chunk)
        break

      case 'tool-call':
        this.toolCallHandler.handleToolCall(chunk)
        break

      case 'tool-error':
        this.toolCallHandler.handleToolError(chunk)
        break

      case 'tool-result':
        this.toolCallHandler.handleToolResult(chunk)
        break

      case 'finish-step': {
        // 兜底：provider 未发 reasoning-end 且未触发 text-start 时，在 step 结束前完成 thinking
        if (this.hasActiveReasoning || final.reasoningContent) {
          this.emitThinkingCompleteIfNeeded(final)
        }
        this.hasActiveText = false
        const { providerMetadata, finishReason } = chunk
        // googel web search
        if (providerMetadata?.google?.groundingMetadata) {
          this.onChunk({
            type: ChunkType.LLM_WEB_SEARCH_COMPLETE,
            llm_web_search: {
              results: providerMetadata.google?.groundingMetadata as WebSearchResults,
              source: WEB_SEARCH_SOURCE.GEMINI
            }
          })
        } else if (final.webSearchResults.length) {
          const providerName: string | undefined = Object.keys(providerMetadata || {})[0] || this.providerId
          const sourceMap: Record<string, WebSearchSource> = {
            [WEB_SEARCH_SOURCE.OPENAI]: WEB_SEARCH_SOURCE.OPENAI_RESPONSE,
            [WEB_SEARCH_SOURCE.ANTHROPIC]: WEB_SEARCH_SOURCE.ANTHROPIC,
            [WEB_SEARCH_SOURCE.OPENROUTER]: WEB_SEARCH_SOURCE.OPENROUTER,
            [WEB_SEARCH_SOURCE.GEMINI]: WEB_SEARCH_SOURCE.GEMINI,
            // [WebSearchSource.PERPLEXITY]: WebSearchSource.PERPLEXITY,
            [WEB_SEARCH_SOURCE.QWEN]: WEB_SEARCH_SOURCE.QWEN,
            [WEB_SEARCH_SOURCE.HUNYUAN]: WEB_SEARCH_SOURCE.HUNYUAN,
            [WEB_SEARCH_SOURCE.ZHIPU]: WEB_SEARCH_SOURCE.ZHIPU,
            [WEB_SEARCH_SOURCE.GROK]: WEB_SEARCH_SOURCE.GROK,
            xai: WEB_SEARCH_SOURCE.GROK,
            [WEB_SEARCH_SOURCE.WEBSEARCH]: WEB_SEARCH_SOURCE.WEBSEARCH
          }
          const source = (providerName && sourceMap[providerName]) || WEB_SEARCH_SOURCE.AISDK

          this.onChunk({
            type: ChunkType.LLM_WEB_SEARCH_COMPLETE,
            llm_web_search: {
              results: final.webSearchResults,
              source
            }
          })
        }
        if (finishReason === 'tool-calls') {
          this.onChunk({ type: ChunkType.LLM_RESPONSE_CREATED })
        }

        final.webSearchResults = []
        // final.reasoningId = ''
        break
      }

      case 'finish': {
        // 最终兜底：正常完成前必须闭合已开始的可见 thinking；
        // 仅 start/空白的挂起 reasoning 在此静默丢弃。
        this.emitThinkingCompleteIfNeeded(final)
        this.hasTerminalChunk = true
        this.emitBlockCompletion(final, chunk.totalUsage)
        break
      }

      // === 源和文件相关事件 ===
      case 'source':
        if (chunk.sourceType === 'url') {
          // oxlint-disable-next-line @typescript-eslint/no-unused-vars
          const { sourceType: _, ...rest } = chunk
          final.webSearchResults.push(rest)
        }
        break
      case 'file':
        // 文件相关事件，可能是图片生成
        this.onChunk({
          type: ChunkType.IMAGE_COMPLETE,
          image: {
            type: 'base64',
            images: [`data:${chunk.file.mediaType};base64,${chunk.file.base64}`]
          }
        })
        break
      case 'abort':
        this.hasTerminalChunk = true
        this.onChunk({
          type: ChunkType.ERROR,
          error: new DOMException('Request was aborted', 'AbortError')
        })
        break
      case 'error':
        this.hasTerminalChunk = true
        this.onChunk({
          type: ChunkType.ERROR,
          error: AISDKError.isInstance(chunk.error)
            ? chunk.error
            : new ProviderSpecificError({
                message: formatErrorMessage(chunk.error),
                provider: 'unknown',
                cause: chunk.error
              })
        })
        break

      default:
    }
  }

  private buildMetrics(totalUsage?: {
    inputTokens?: number | null
    outputTokens?: number | null
    totalTokens?: number | null
  }) {
    const streamOutput = this.streamOutputAccumulator?.finish()

    if (!totalUsage) {
      // The client-received measurement is independent of provider usage: it
      // is still emitted when the stream carries no usage block.
      return streamOutput ? { stream_output: streamOutput } : undefined
    }

    const completionTokens = totalUsage.outputTokens ?? 0
    const now = Date.now()
    const start = this.responseStartTimestamp ?? now
    const firstToken = this.firstTokenTimestamp
    const timeFirstToken = Math.max(firstToken != null ? firstToken - start : 0, 0)
    const baseForCompletion = firstToken ?? start
    // Historical semantics: post-first-token span (or full span when no first
    // token was ever observed). No artificial minimum-duration clamp.
    const timeCompletion = Math.max(now - baseForCompletion, 0)

    return {
      completion_tokens: completionTokens,
      time_first_token_millsec: timeFirstToken,
      time_completion_millsec: timeCompletion,
      ...(streamOutput ? { stream_output: streamOutput } : {})
    }
  }
}

export default AiSdkToChunkAdapter
