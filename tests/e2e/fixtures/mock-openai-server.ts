/**
 * In-process mock OpenAI-compatible endpoint for E2E testing.
 *
 * LOCK-003: Returns deterministic completions without any paid API dependency.
 * Conforms to the OpenAI chat completions streaming format consumed by
 * the repository's AI SDK provider path (@ai-sdk/openai-compatible).
 *
 * Request validation: logs method, URL, parsed body shape, and asserts
 * the body contains the expected `model` and `messages` array.
 *
 * Slow-stream mode (LOCK-004 streaming-responsiveness spec): when the last
 * user message content contains `__E2E_SLOW_STREAM__`, the chat completion is
 * streamed word-by-word with an inter-chunk delay so the spec has a real
 * interaction window while the response is still streaming. This is opt-in and
 * deterministic; no existing spec uses the marker.
 *
 * Diagnostic synthetic-stream seam: a scenario in the same process may opt a
 * marker into an exact answer / fixed chunks / fixed delay on THIS server
 * instance only. The default echo routes are untouched, and the config is
 * cleared on explicit release, server close, and `stopMockServer()`.
 */
import type { Server } from 'http'
import * as http from 'http'

import { createMonotonicRequestLog } from '../../../src/main/test-utils/monotonicRequestLog'

export const SYNTHETIC_STREAM_LIMITS = {
  maxMarkerLength: 128,
  maxAnswerLength: 32000,
  maxChunkSize: 256,
  maxChunkDelayMs: 1000
} as const

/**
 * Bounded opt-in synthetic streaming spec. Detection is exact to this marker;
 * every other request keeps the long-standing deterministic echo routes.
 */
export interface SyntheticStreamConfig {
  marker: string
  answer: string
  chunkSize: number
  chunkDelayMs: number
}

/**
 * One scripted streaming response, consumed in request-arrival order by the
 * first streaming chat-completions request whose last user content includes
 * `marker`. Same bounds as the synthetic seam. Requests that do not match
 * the head marker (or non-streaming requests) fall through to the default
 * echo routes and do not consume the queue.
 */
export interface ScriptedStreamResponse {
  marker: string
  answer: string
  chunkSize: number
  chunkDelayMs: number
}

export function normalizeScriptedStreamResponses(responses: ScriptedStreamResponse[]): ScriptedStreamResponse[] {
  if (!Array.isArray(responses)) throw new Error('scripted stream responses must be an array')
  return responses.map((config) => normalizeSyntheticStreamConfig(config))
}

/** Typed seam for the in-process owner of one mock server instance. */
export interface MockServerHandle extends MockServerPort {
  setSyntheticStream(config: SyntheticStreamConfig): void
  clearSyntheticStream(): void
}

/**
 * Narrow extension carrying the scripted-stream queue capability. Kept
 * separate from `MockServerHandle` so existing literal constructions of
 * the base handle (other harnesses/tests) stay compatible; only the real
 * server created here (and consumers that opt in) see the extra methods.
 */
export interface ScriptedMockServerHandle extends MockServerHandle {
  queueScriptedStreams(responses: ScriptedStreamResponse[]): void
  clearScriptedStreams(): void
}

export function normalizeSyntheticStreamConfig(config: SyntheticStreamConfig): SyntheticStreamConfig {
  if (!config || typeof config !== 'object') throw new Error('synthetic stream config must be an object')
  const { marker, answer, chunkSize, chunkDelayMs } = config
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(marker)) {
    throw new Error('synthetic stream marker must be 4-128 [A-Za-z0-9_-] characters')
  }
  if (typeof answer !== 'string' || answer.length === 0 || answer.length > SYNTHETIC_STREAM_LIMITS.maxAnswerLength) {
    throw new Error(`synthetic stream answer must be 1-${SYNTHETIC_STREAM_LIMITS.maxAnswerLength} characters`)
  }
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > SYNTHETIC_STREAM_LIMITS.maxChunkSize) {
    throw new Error(`synthetic stream chunkSize must be an integer in 1-${SYNTHETIC_STREAM_LIMITS.maxChunkSize}`)
  }
  if (
    !Number.isSafeInteger(chunkDelayMs) ||
    chunkDelayMs < 0 ||
    chunkDelayMs > SYNTHETIC_STREAM_LIMITS.maxChunkDelayMs
  ) {
    throw new Error(`synthetic stream chunkDelayMs must be an integer in 0-${SYNTHETIC_STREAM_LIMITS.maxChunkDelayMs}`)
  }
  return { marker, answer, chunkSize, chunkDelayMs }
}

interface ActiveSyntheticStream {
  config: SyntheticStreamConfig
  chunks: Array<Record<string, unknown>>
}

function buildSyntheticChunks(config: SyntheticStreamConfig): ActiveSyntheticStream {
  const id = `chatcmpl-synthetic-${Date.now()}`
  const created = Math.floor(Date.now() / 1000)
  const chunks: Array<Record<string, unknown>> = []
  for (let offset = 0, i = 0; offset < config.answer.length; offset += config.chunkSize, i += 1) {
    const content = config.answer.slice(offset, offset + config.chunkSize)
    chunks.push({
      id,
      object: 'chat.completion.chunk',
      created,
      model: 'mock-model',
      choices: [
        {
          index: 0,
          delta: i === 0 ? { role: 'assistant', content } : { content },
          finish_reason: null
        }
      ]
    })
  }
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model: 'mock-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
  })
  return { config, chunks }
}

/** One active config per live server; never a module-level default. */
const handleByServer = new WeakMap<Server, MockServerHandle>()
export interface MockServerPort {
  port: number
}

export interface MockRequestEntry {
  method: string
  url: string
  body: string
  parsed: Record<string, unknown> | null
  timestamp: number
  /** Monotonically increasing sequence number for operation-specific matching. */
  sequence: number
}

/** Opt-in marker for the slow/long streaming mode used by the streaming-responsiveness spec. */
export const SLOW_STREAM_MARKER = '__E2E_SLOW_STREAM__'

/**
 * Opt-in marker for the EXTENDED slow-stream budget (streaming-click-pause
 * wheel/zoom legs only). Same 60ms realistic pacing, ~2x content so a >=3.5s
 * every-frame pause observation + a genuine wheel return while active + a
 * >=500-char resumed-growth hold all fit inside one streaming turn and still
 * complete within the spec timeout.
 *
 * Budget arithmetic (model=mock-model):
 * - default: 150 paragraphs / 152 SSE chunks * 60ms ~= 9120ms, ~4145 chars.
 * - extended: 300 paragraphs / 302 SSE chunks * 60ms ~= 18120ms, ~8200 chars.
 * The default reply is byte-identical for every other spec; only this marker
 * selects the extended budget. Detection checks this marker BEFORE the
 * default marker so a future substring collision can never misroute.
 */
export const EXTENDED_SLOW_STREAM_MARKER = '__E2E_SLOW_STREAM_XL__'

/** Opt-in marker for reasoning leak simulation: reasoning-start/delta without reasoning-end */
export const REASONING_LEAK_MARKER = '__E2E_REASONING_LEAK__'

/** Opt-in marker for combined thinking E2E: interval reasoning + bare text deltas */
export const THINKING_COMBINED_MARKER = '__E2E_THINKING_COMBINED__'

/**
 * Opt-in marker for empty-Responses-reasoning E2E: a reasoning item with no
 * summary text (reasoning start/end only), followed by the answer.
 *
 * Transport: this marker is served on the real Responses wire
 * (`POST /v1/responses` SSE, `provider.type=openai-response` → the pinned
 * `@ai-sdk/openai` 3.0.53 Responses language model). The SSE emits
 * `response.output_item.added[type=reasoning]` → reasoning-start, zero
 * `response.reasoning_summary_text.delta`, `output_item.done[type=reasoning]`
 * → reasoning-end, then the message item + `response.output_text.delta`
 * answer and `response.completed`. See the spec header.
 */
export const RESPONSES_EMPTY_REASONING_MARKER = '__E2E_RESPONSES_EMPTY_REASONING__'

/** Inter-chunk delay for thinking combined streaming mode. */
const THINKING_COMBINED_CHUNK_DELAY_MS = 80

/** Inter-chunk delay for the slow streaming mode. */
const SLOW_STREAM_CHUNK_DELAY_MS = 60

/** Number of paragraphs in the slow streaming reply (must overflow the chat viewport). */
const SLOW_STREAM_PARAGRAPHS = 150

/** Number of paragraphs in the extended slow-stream reply (~2x default, same pacing). */
const EXTENDED_SLOW_STREAM_PARAGRAPHS = 300

/**
 * Deterministic long reply for the slow streaming mode. The tail marker lets
 * the spec assert that the very end of the response was rendered (no
 * truncation) after completion.
 */
export function getSlowStreamReply(model: string): string {
  const paragraphs = Array.from({ length: SLOW_STREAM_PARAGRAPHS }, (_, i) => `paragraph-${i} filler words`)
  return `[Mock ${model}] Slow stream started.\n\n${paragraphs.join('\n\n')}\n\ntail-marker-END`
}

/**
 * Deterministic extended long reply for the wheel/zoom legs only. Same shape
 * and tail marker as the default reply, only more paragraphs at the same
 * 60ms chunk pacing. The default reply above is unchanged.
 */
export function getExtendedSlowStreamReply(model: string): string {
  const paragraphs = Array.from({ length: EXTENDED_SLOW_STREAM_PARAGRAPHS }, (_, i) => `paragraph-${i} filler words`)
  return `[Mock ${model}] Slow stream started.\n\n${paragraphs.join('\n\n')}\n\ntail-marker-END`
}

const requestLog = createMonotonicRequestLog<Omit<MockRequestEntry, 'sequence'>>()

export function getRequestLog(): MockRequestEntry[] {
  return requestLog.getEntries()
}

export function clearRequestLog(): void {
  requestLog.clear()
  // LOCK-003: Do NOT reset requestSequence — sequences remain monotonic
  // across clears so findProductRequestAfter(capturedSeq) always works.
}

/**
 * Returns the first product-originated chat completion request (POST /v1/chat/completions
 * or POST /chat/completions) or null if none was received.
 */
export function findProductRequest(): MockRequestEntry | null {
  return (
    requestLog
      .getEntries()
      .find(
        (entry) =>
          entry.method === 'POST' && (entry.url === '/v1/chat/completions' || entry.url === '/chat/completions')
      ) ?? null
  )
}

/**
 * Returns the first product-originated chat completion request with sequence >= afterSequence.
 * The caller captures the current counter before an operation, and the first new request
 * receives that exact counter value because request entries use post-increment semantics.
 */
export function findProductRequestAfter(afterSequence: number): MockRequestEntry | null {
  return (
    requestLog
      .getEntries()
      .find(
        (entry) =>
          entry.method === 'POST' &&
          (entry.url === '/v1/chat/completions' || entry.url === '/chat/completions') &&
          entry.sequence >= afterSequence
      ) ?? null
  )
}

/**
 * Returns the current request sequence counter (for capturing before an operation).
 */
export function getRequestSequence(): number {
  return requestLog.getSequence()
}

/**
 * Returns the first product-originated Responses request
 * (POST /v1/responses or POST /responses) with sequence >= afterSequence.
 */
export function findResponsesRequestAfter(afterSequence: number): MockRequestEntry | null {
  return (
    requestLog
      .getEntries()
      .find(
        (entry) =>
          entry.method === 'POST' &&
          (entry.url === '/v1/responses' || entry.url === '/responses') &&
          entry.sequence >= afterSequence
      ) ?? null
  )
}

/**
 * Returns chat-completion requests (POST /v1/chat/completions or
 * POST /chat/completions) with sequence >= afterSequence. Used to prove a
 * Responses-lane spec sent no chat/completions request for its marker turn.
 */
export function findChatRequestsAfter(afterSequence: number): MockRequestEntry[] {
  return requestLog
    .getEntries()
    .filter(
      (entry) =>
        entry.method === 'POST' &&
        (entry.url === '/v1/chat/completions' || entry.url === '/chat/completions') &&
        entry.sequence >= afterSequence
    )
}

/**
 * Returns the first product-originated Anthropic Messages request
 * (POST /v1/messages or POST /messages) with sequence >= afterSequence.
 * Used by the Anthropic thinking wire spec (provider.type=anthropic).
 */
export function findAnthropicRequestAfter(afterSequence: number): MockRequestEntry | null {
  return (
    requestLog
      .getEntries()
      .find(
        (entry) =>
          entry.method === 'POST' &&
          (entry.url === '/v1/messages' || entry.url === '/messages') &&
          entry.sequence >= afterSequence
      ) ?? null
  )
}

/**
 * Returns Anthropic Messages requests (POST /v1/messages or POST /messages)
 * with sequence >= afterSequence. Used to prove an Anthropic-lane turn sent
 * no OpenAI chat/completions request (and vice versa).
 */
export function findAnthropicRequestsAfter(afterSequence: number): MockRequestEntry[] {
  return requestLog
    .getEntries()
    .filter(
      (entry) =>
        entry.method === 'POST' &&
        (entry.url === '/v1/messages' || entry.url === '/messages') &&
        entry.sequence >= afterSequence
    )
}

/**
 * Limited explicit multimodal acceptance for the chat-completions mock.
 *
 * The mock is NOT unconditionally permissive: array `content` is accepted
 * only when every part matches one of the legal wire shapes the repository's
 * pinned adapters actually emit (text / image_url / input_audio / file(pdf) /
 * video_url). `input_audio` is allowlisted per-part format
 * (`wav`/`mp3`/`ogg`/`flac`/`aac` — the patched compatible audio formats);
 * unknown formats keep the deterministic 400 below. This lets the audio/video
 * E2E prove real product requests without weakening the mock into an echo-all.
 */
const LEGAL_INPUT_AUDIO_FORMATS = new Set(['wav', 'mp3', 'ogg', 'flac', 'aac'])

function isLegalMultimodalPart(part: unknown): boolean {
  if (typeof part !== 'object' || part === null) return false
  const p = part as Record<string, unknown>
  switch (p.type) {
    case 'text':
      return typeof p.text === 'string'
    case 'image_url':
      return typeof (p.image_url as Record<string, unknown> | undefined)?.url === 'string'
    case 'input_audio': {
      const audio = p.input_audio as Record<string, unknown> | undefined
      return (
        typeof audio?.data === 'string' &&
        typeof audio?.format === 'string' &&
        LEGAL_INPUT_AUDIO_FORMATS.has(audio.format as string)
      )
    }
    case 'file': {
      const file = p.file as Record<string, unknown> | undefined
      return typeof file?.file_data === 'string'
    }
    case 'video_url':
      return typeof (p.video_url as Record<string, unknown> | undefined)?.url === 'string'
    default:
      return false
  }
}

function isLegalUserContent(content: unknown): boolean {
  if (typeof content === 'string') return true
  return Array.isArray(content) && content.length > 0 && content.every(isLegalMultimodalPart)
}

/** Echoable text of a user content value (string or legal multimodal array). */
function extractUserText(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const texts = (content as Array<Record<string, unknown>>)
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
  return texts.length > 0 ? texts.join('\n') : null
}

function buildChatCompletion(body: Record<string, unknown>) {
  const messages = body.messages as Array<{ role: string; content: unknown }> | undefined
  // Use the LAST user message (the current turn), not the first (historical context).
  // Text is extracted from string content or from the text parts of a legal
  // multimodal array (video_url parts carry no echoable text).
  const userMsg = messages?.filter((m) => m.role === 'user').pop()
  const content = extractUserText(userMsg?.content) || 'hello'
  const model = (body.model as string) || 'mock-model'

  const reply = `[Mock ${model}] You said: "${String(content).slice(0, 100)}"`

  return {
    id: `chatcmpl-mock-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: reply
        },
        finish_reason: 'stop'
      }
    ],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 20,
      total_tokens: 30
    }
  }
}

function buildChatCompletionChunks(body: Record<string, unknown>) {
  const messages = body.messages as Array<{ role: string; content: unknown }> | undefined
  // Use the LAST user message (the current turn), not the first (historical context)
  const userMsg = messages?.filter((m) => m.role === 'user').pop()
  const content = extractUserText(userMsg?.content) || 'hello'
  const model = (body.model as string) || 'mock-model'
  const reply = `[Mock ${model}] You said: "${String(content).slice(0, 100)}"`
  const id = `chatcmpl-mock-${Date.now()}`
  const created = Math.floor(Date.now() / 1000)

  const chunks: Array<Record<string, unknown>> = []
  const words = reply.split(' ')

  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    const isLast = i === words.length - 1
    const token = isLast ? word : word + ' '

    chunks.push({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: i === 0 ? { role: 'assistant', content: token } : { content: token },
          finish_reason: null
        }
      ]
    })
  }

  // Final chunk with stop reason (no content delta)
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: 'stop'
      }
    ]
  })

  return { id, chunks }
}

/**
 * Long, slow streaming response (LOCK-004). One SSE chunk per paragraph with a
 * fixed delay, so the app receives content over several seconds — the spec can
 * interact with the UI while the response is still streaming.
 */
function buildSlowChatCompletionChunks(model: string) {
  const reply = getSlowStreamReply(model)
  const id = `chatcmpl-mock-${Date.now()}`
  const created = Math.floor(Date.now() / 1000)

  const chunks: Array<Record<string, unknown>> = []
  // Paragraph-granularity chunks that concatenate back to the exact reply.
  const paragraphs = reply.split('\n\n')

  for (let i = 0; i < paragraphs.length; i++) {
    chunks.push({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: i === 0 ? { role: 'assistant', content: paragraphs[i] } : { content: `\n\n${paragraphs[i]}` },
          finish_reason: null
        }
      ]
    })
  }

  // Final chunk with stop reason (no content delta)
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: 'stop'
      }
    ]
  })

  return { id, chunks }
}

/**
 * Extended slow-stream chunks: same paragraph-granularity + 60ms pacing as
 * the default slow path, only sourced from getExtendedSlowStreamReply.
 */
function buildExtendedSlowChatCompletionChunks(model: string) {
  const reply = getExtendedSlowStreamReply(model)
  const id = `chatcmpl-mock-${Date.now()}`
  const created = Math.floor(Date.now() / 1000)

  const chunks: Array<Record<string, unknown>> = []
  const paragraphs = reply.split('\n\n')

  for (let i = 0; i < paragraphs.length; i++) {
    chunks.push({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: i === 0 ? { role: 'assistant', content: paragraphs[i] } : { content: `\n\n${paragraphs[i]}` },
          finish_reason: null
        }
      ]
    })
  }

  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: 'stop'
      }
    ]
  })

  return { id, chunks }
}

function buildReasoningLeakChunks(model: string) {
  const id = `chatcmpl-mock-${Date.now()}`
  const created = Math.floor(Date.now() / 1000)
  const chunks: Array<Record<string, unknown>> = []
  // Two reasoning_content deltas WITHOUT a following reasoning-end, then direct text and finish
  // This mimics a provider that sends reasoning-start/delta but misses reasoning-end.
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { reasoning_content: 'leak reasoning step 1: analyze ' },
        finish_reason: null
      }
    ]
  })
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { reasoning_content: 'leak reasoning step 2: conclude ' },
        finish_reason: null
      }
    ]
  })
  // Direct text without explicit reasoning-end
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { role: 'assistant', content: `[Mock ${model}] You said: leaked reasoning finished` },
        finish_reason: null
      }
    ]
  })
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: 'stop'
      }
    ]
  })
  return { id, chunks }
}

function buildThinkingCombinedChunks(model: string) {
  const id = `chatcmpl-mock-${Date.now()}`
  const created = Math.floor(Date.now() / 1000)
  const chunks: Array<Record<string, unknown>> = []
  // Interval reasoning deltas — each will become THINKING_DELTA via reasoning plugin
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { reasoning_content: 'Combined thinking line 1\n' },
        finish_reason: null
      }
    ]
  })
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { reasoning_content: 'Combined thinking line 2\n' },
        finish_reason: null
      }
    ]
  })
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { reasoning_content: 'Combined thinking line 3\n' },
        finish_reason: null
      }
    ]
  })
  // Bare text deltas without explicit text-start — adapter must close reasoning and emit TEXT_START once
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { content: 'Answer start: combined verified\n' },
        finish_reason: null
      }
    ]
  })
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: { content: 'continued answer tail-END' },
        finish_reason: null
      }
    ]
  })
  chunks.push({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: 'stop'
      }
    ]
  })
  return { id, chunks }
}

/**
 * Summary-less reasoning item + answer (RESPONSES_EMPTY_REASONING_MARKER).
 *
 * Real Responses wire for the pinned `@ai-sdk/openai` 3.0.53 streaming
 * parser (`openai-responses-language-model.ts` + `openai-responses-api.ts`
 * chunk schema): `response.output_item.added[type=reasoning]` emits
 * `reasoning-start`, zero `response.reasoning_summary_text.delta` (no
 * summary text), `response.output_item.done[type=reasoning]` emits
 * `reasoning-end`, then the message item + `response.output_text.delta`
 * answer and `response.completed`. The adapter must silently drop the
 * pending reasoning (no THINKING_START/DELTA/COMPLETE) so no thinking block,
 * no empty shell, and no running timer ever appear — only the answer.
 *
 * Minimal required fields per the pinned zod schema: added/done items carry
 * `output_index` + `item.{type,id}`; text deltas carry `item_id` + `delta`;
 * `response.completed` carries `response.usage{input_tokens,output_tokens}`.
 * `response.created` is included for response-metadata realism.
 */
export const RESPONSES_EMPTY_REASONING_ANSWER = 'Empty-reasoning answer verified-END'

/** Inter-event delay for the Responses empty-reasoning SSE (mid-stream assertion window). */
const RESPONSES_EMPTY_REASONING_EVENT_DELAY_MS = 120

function buildResponsesEvents(model: string): Array<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000)
  const responseId = `resp-mock-${Date.now()}`
  const reasoningId = `rs-mock-empty-${Date.now()}`
  const messageId = `msg-mock-${Date.now()}`
  return [
    {
      type: 'response.created',
      response: { id: responseId, created_at: now, model }
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'reasoning', id: reasoningId }
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'reasoning', id: reasoningId }
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'message', id: messageId }
    },
    {
      type: 'response.output_text.delta',
      item_id: messageId,
      delta: 'Empty-reasoning answer '
    },
    {
      type: 'response.output_text.delta',
      item_id: messageId,
      delta: 'verified-END'
    },
    {
      type: 'response.output_item.done',
      output_index: 1,
      item: { type: 'message', id: messageId }
    },
    {
      type: 'response.completed',
      response: {
        usage: { input_tokens: 10, output_tokens: 20 }
      }
    }
  ]
}

function buildResponsesNonStreamingBody(model: string): Record<string, unknown> {
  const messageId = `msg-mock-${Date.now()}`
  return {
    id: `resp-mock-${Date.now()}`,
    created_at: Math.floor(Date.now() / 1000),
    model,
    output: [
      {
        type: 'message',
        role: 'assistant',
        id: messageId,
        content: [{ type: 'output_text', text: RESPONSES_EMPTY_REASONING_ANSWER, annotations: [] }]
      }
    ],
    usage: { input_tokens: 10, output_tokens: 20 }
  }
}

/**
 * Anthropic Messages mock (provider.type=anthropic E2E).
 *
 * Deterministic, OpenAI behavior untouched: only handles POST /v1/messages
 * (or POST /messages). Request validation mirrors the chat-completions lane
 * (model string + messages array with at least one user turn); the reply
 * echoes the last user text as `[Mock <model>] You said: "<text>"`.
 * Both streaming (Anthropic SSE events) and non-streaming JSON are served
 * so the pinned @ai-sdk/anthropic parser completes without live APIs.
 */

function extractAnthropicUserText(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null
  const users = (messages as Array<Record<string, unknown>>).filter((m) => m?.role === 'user')
  const last = users.at(-1)
  if (!last) return null
  const content = last.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const texts = (content as Array<Record<string, unknown>>)
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text as string)
    return texts.length > 0 ? texts.join('\n') : null
  }
  return null
}

/**
 * Deterministic opt-in Anthropic thinking-format acceptance for the generic
 * learning E2E (no production-like model-name heuristics).
 *
 * Test-owned controls only: the spec explicitly configures the exact raw
 * model string under test to `adaptive-only` (reject `thinking.type`
 * `enabled` with the contract 400) or `enabled-only` (reject `adaptive`),
 * or leaves it unset (`both` = existing permissive behavior, byte-identical
 * for all other paths). OpenAI chat-completions behavior is untouched.
 */
export type MockAnthropicThinkingMode = 'adaptive-only' | 'enabled-only' | 'both'

/** Contract rejection when `enabled` is sent to an adaptive-only model. */
export const ANTHROPIC_ENABLED_NOT_SUPPORTED_MESSAGE =
  '"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.'

/** Bare standard rejection when `adaptive` is sent to an enabled-only model. */
export const ANTHROPIC_ADAPTIVE_NOT_SUPPORTED_MESSAGE = 'adaptive thinking is not supported on this model'

const anthropicThinkingBehaviors = new Map<string, MockAnthropicThinkingMode>()

export function setMockAnthropicThinkingBehavior(modelId: string, mode: MockAnthropicThinkingMode): void {
  anthropicThinkingBehaviors.set(modelId, mode)
}

export function clearMockAnthropicThinkingBehaviors(): void {
  anthropicThinkingBehaviors.clear()
}

export function getMockAnthropicThinkingBehavior(modelId: string): MockAnthropicThinkingMode {
  return anthropicThinkingBehaviors.get(modelId) ?? 'both'
}

function hasAnthropicUserMessage(messages: unknown): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false
  return (messages as Array<Record<string, unknown>>).some((m) => {
    if (m?.role !== 'user') return false
    if (typeof m.content === 'string') return true
    if (Array.isArray(m.content)) {
      return (m.content as Array<Record<string, unknown>>).some((p) => p?.type === 'text' && typeof p.text === 'string')
    }
    return false
  })
}

function buildAnthropicNonStreamingBody(model: string, reply: string): Record<string, unknown> {
  return {
    id: `msg-mock-${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: reply }],
    model,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 20 }
  }
}

function writeAnthropicStream(res: import('http').ServerResponse, model: string, reply: string): void {
  const messageId = `msg-mock-${Date.now()}`
  const send = (event: string, data: Record<string, unknown>): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  send('message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 }
    }
  })
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  // Word-granularity text deltas concatenate back to the exact reply.
  const words = reply.split(' ')
  for (let i = 0; i < words.length; i++) {
    const token = i === words.length - 1 ? words[i] : `${words[i]} `
    send('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: token }
    })
  }
  send('content_block_stop', { type: 'content_block_stop', index: 0 })
  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 20 }
  })
  send('message_stop', { type: 'message_stop' })
}

function createMockServer(): Promise<MockServerHandle> {
  // Per-test isolation: each new server starts with permissive (`both`)
  // behavior so no thinking-format config leaks across specs.
  anthropicThinkingBehaviors.clear()
  let activeSyntheticStream: ActiveSyntheticStream | null = null
  let scriptedStreams: ActiveSyntheticStream[] = []
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk.toString()
      })
      req.on('end', () => {
        const url = req.url || ''
        const method = req.method || 'GET'

        let parsed: Record<string, unknown> | null = null
        try {
          parsed = JSON.parse(body) as Record<string, unknown>
        } catch {
          // Not JSON or empty body
        }

        requestLog.append({ method, url, body, parsed, timestamp: Date.now() })

        // Health check / model listing
        if (url === '/v1/models' || url === '/models' || url === '/health' || url === '/') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              data: [{ id: 'mock-model', object: 'model', owned_by: 'mock' }]
            })
          )
          return
        }

        // Chat completions — both streaming and non-streaming
        if (url === '/v1/chat/completions' || url === '/chat/completions') {
          if (!parsed) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }))
            return
          }

          // Validate request shape
          const messages = parsed.messages
          if (!Array.isArray(messages) || messages.length === 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: { message: 'messages array is required', type: 'invalid_request_error' }
              })
            )
            return
          }

          const hasUserMessage = messages.some(
            (m: Record<string, unknown>) => m.role === 'user' && isLegalUserContent(m.content)
          )
          if (!hasUserMessage) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: {
                  message: 'At least one user message with string or legal multimodal content is required',
                  type: 'invalid_request_error'
                }
              })
            )
            return
          }

          if (parsed.stream) {
            // LOCK-004: opt-in slow/long streaming mode for the
            // streaming-responsiveness spec (interaction window mid-stream).
            const lastUserContent = extractUserText(
              messages
                .filter((m: Record<string, unknown>) => m.role === 'user')
                .map((m: Record<string, unknown>) => m.content)
                .at(-1)
            )
            // Extended budget checked BEFORE the default marker so a future
            // substring collision can never misroute the XL turn.
            const extendedSlow =
              typeof lastUserContent === 'string' && lastUserContent.includes(EXTENDED_SLOW_STREAM_MARKER)
            const slowStream = typeof lastUserContent === 'string' && lastUserContent.includes(SLOW_STREAM_MARKER)
            const model = (parsed.model as string) || 'mock-model'

            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive'
            })

            // Scripted queue route: head-of-line only. A matching streaming
            // request consumes the head response in arrival order; anything
            // else falls through untouched (queue preserved for its request).
            const scriptedHead = scriptedStreams[0]
            if (
              scriptedHead &&
              typeof lastUserContent === 'string' &&
              lastUserContent.includes(scriptedHead.config.marker)
            ) {
              scriptedStreams.shift()
              let i = 0
              const timer = setInterval(() => {
                if (res.writableEnded || res.destroyed) {
                  clearInterval(timer)
                  return
                }
                res.write(`data: ${JSON.stringify(scriptedHead.chunks[i])}\n\n`)
                i += 1
                if (i >= scriptedHead.chunks.length) {
                  clearInterval(timer)
                  res.write('data: [DONE]\n\n')
                  res.end()
                }
              }, scriptedHead.config.chunkDelayMs)
              res.on('close', () => clearInterval(timer))
              res.on('error', () => clearInterval(timer))
              return
            }

            // Synthetic diagnostic route: exact opt-in per live server only;
            // no marker hit keeps every pre-existing route byte-identical.
            const synthetic = activeSyntheticStream
            if (synthetic && typeof lastUserContent === 'string' && lastUserContent.includes(synthetic.config.marker)) {
              let i = 0
              const timer = setInterval(() => {
                if (res.writableEnded || res.destroyed) {
                  clearInterval(timer)
                  return
                }
                res.write(`data: ${JSON.stringify(synthetic.chunks[i])}\n\n`)
                i += 1
                if (i >= synthetic.chunks.length) {
                  clearInterval(timer)
                  res.write('data: [DONE]\n\n')
                  res.end()
                }
              }, synthetic.config.chunkDelayMs)
              res.on('close', () => clearInterval(timer))
              res.on('error', () => clearInterval(timer))
              return
            }

            const reasoningLeak = typeof lastUserContent === 'string' && lastUserContent.includes(REASONING_LEAK_MARKER)

            if (extendedSlow) {
              const { chunks } = buildExtendedSlowChatCompletionChunks(model)
              let i = 0
              const timer = setInterval(() => {
                res.write(`data: ${JSON.stringify(chunks[i])}\n\n`)
                i += 1
                if (i >= chunks.length) {
                  clearInterval(timer)
                  res.write('data: [DONE]\n\n')
                  res.end()
                }
              }, SLOW_STREAM_CHUNK_DELAY_MS)
              res.on('close', () => clearInterval(timer))
              res.on('error', () => clearInterval(timer))
              return
            }

            if (slowStream) {
              const { chunks } = buildSlowChatCompletionChunks(model)
              let i = 0
              const timer = setInterval(() => {
                res.write(`data: ${JSON.stringify(chunks[i])}\n\n`)
                i += 1
                if (i >= chunks.length) {
                  clearInterval(timer)
                  res.write('data: [DONE]\n\n')
                  res.end()
                }
              }, SLOW_STREAM_CHUNK_DELAY_MS)
              // Client disconnect / response error mid-stream: stop the timer,
              // never write to a closed socket (avoids unhandled 'error'/'close'
              // events).
              res.on('close', () => clearInterval(timer))
              res.on('error', () => clearInterval(timer))
              return
            }

            if (reasoningLeak) {
              const { chunks: leakChunks } = buildReasoningLeakChunks(model)
              for (const chunk of leakChunks) {
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              }
              res.write('data: [DONE]\n\n')
              res.end()
              return
            }

            const thinkingCombined =
              typeof lastUserContent === 'string' && lastUserContent.includes(THINKING_COMBINED_MARKER)
            if (thinkingCombined) {
              const { chunks: combinedChunks } = buildThinkingCombinedChunks(model)
              let i = 0
              const timer = setInterval(() => {
                res.write(`data: ${JSON.stringify(combinedChunks[i])}\n\n`)
                i += 1
                if (i >= combinedChunks.length) {
                  clearInterval(timer)
                  res.write('data: [DONE]\n\n')
                  res.end()
                }
              }, THINKING_COMBINED_CHUNK_DELAY_MS)
              res.on('close', () => clearInterval(timer))
              res.on('error', () => clearInterval(timer))
              return
            }

            const { chunks: fastChunks } = buildChatCompletionChunks(parsed)
            for (const chunk of fastChunks) {
              res.write(`data: ${JSON.stringify(chunk)}\n\n`)
            }
            res.write('data: [DONE]\n\n')
            res.end()
          } else {
            // Non-streaming JSON response
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(buildChatCompletion(parsed)))
          }
          return
        }

        // Anthropic Messages API — real wire for provider.type=anthropic
        // (pinned @ai-sdk/anthropic language model, POST {baseURL}/messages).
        if (url === '/v1/messages' || url === '/messages') {
          if (!parsed) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }))
            return
          }
          const anthropicModel = parsed.model
          const anthropicMessages = parsed.messages
          if (typeof anthropicModel !== 'string' || anthropicModel.length === 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: { message: 'model string is required', type: 'invalid_request_error' }
              })
            )
            return
          }
          if (!Array.isArray(anthropicMessages) || !hasAnthropicUserMessage(anthropicMessages)) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: {
                  message: 'messages array with at least one user text turn is required',
                  type: 'invalid_request_error'
                }
              })
            )
            return
          }
          const thinkingMode = anthropicThinkingBehaviors.get(anthropicModel) ?? 'both'
          const thinkingType = (parsed as Record<string, unknown>)?.thinking as { type?: unknown } | undefined
          if (thinkingMode === 'adaptive-only' && thinkingType?.type === 'enabled') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                type: 'error',
                error: { type: 'invalid_request_error', message: ANTHROPIC_ENABLED_NOT_SUPPORTED_MESSAGE }
              })
            )
            return
          }
          if (thinkingMode === 'enabled-only' && thinkingType?.type === 'adaptive') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                type: 'error',
                error: { type: 'invalid_request_error', message: ANTHROPIC_ADAPTIVE_NOT_SUPPORTED_MESSAGE }
              })
            )
            return
          }
          const userText = extractAnthropicUserText(anthropicMessages) || 'hello'
          const reply = `[Mock ${anthropicModel}] You said: "${String(userText).slice(0, 100)}"`
          if (parsed.stream) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive'
            })
            writeAnthropicStream(res, anthropicModel, reply)
            res.end()
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(buildAnthropicNonStreamingBody(anthropicModel, reply)))
          }
          return
        }

        // Responses API — real wire for provider.type=openai-response
        // (pinned @ai-sdk/openai Responses language model, POST {baseURL}/responses).
        if (url === '/v1/responses' || url === '/responses') {
          if (!parsed) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }))
            return
          }
          const model = (parsed.model as string) || 'mock-model'
          // The Responses `input` carries the user turn as input_text items;
          // match the marker against the raw body so no input-shape assumption
          // can silently miss it.
          const markerHit = body.includes(RESPONSES_EMPTY_REASONING_MARKER)
          if (!markerHit) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: {
                  message: 'Responses mock serves the empty-reasoning marker only',
                  type: 'invalid_request_error'
                }
              })
            )
            return
          }

          if (parsed.stream) {
            const events = buildResponsesEvents(model)
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive'
            })
            let i = 0
            const timer = setInterval(() => {
              res.write(`data: ${JSON.stringify(events[i])}\n\n`)
              i += 1
              if (i >= events.length) {
                clearInterval(timer)
                res.write('data: [DONE]\n\n')
                res.end()
              }
            }, RESPONSES_EMPTY_REASONING_EVENT_DELAY_MS)
            res.on('close', () => clearInterval(timer))
            res.on('error', () => clearInterval(timer))
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(buildResponsesNonStreamingBody(model)))
          }
          return
        }

        // Default 404
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Not found', type: 'invalid_request_error' } }))
      })
    })

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (typeof addr === 'object' && addr !== null) {
        const handle: ScriptedMockServerHandle = {
          port: addr.port,
          setSyntheticStream(config) {
            activeSyntheticStream = buildSyntheticChunks(normalizeSyntheticStreamConfig(config))
          },
          clearSyntheticStream() {
            activeSyntheticStream = null
          },
          queueScriptedStreams(responses) {
            scriptedStreams = normalizeScriptedStreamResponses(responses).map((config) => buildSyntheticChunks(config))
          },
          clearScriptedStreams() {
            scriptedStreams = []
          }
        }
        handleByServer.set(server, handle)
        server.once('close', () => {
          activeSyntheticStream = null
          scriptedStreams = []
          handleByServer.delete(server)
        })
        resolve(handle)
      } else {
        reject(new Error('Failed to get server address'))
      }
    })

    // Keep reference for cleanup
    ;(globalThis as any).__mockOpenAIServer = server
  })
}

export function stopMockServer(): void {
  const server = (globalThis as any).__mockOpenAIServer as Server | null
  if (server) {
    // Owned config is released before/with the owned server, never globally.
    handleByServer.get(server)?.clearSyntheticStream()
    ;(handleByServer.get(server) as ScriptedMockServerHandle | undefined)?.clearScriptedStreams()
    server.close()
    ;(globalThis as any).__mockOpenAIServer = null
  }
}

export { createMockServer }
