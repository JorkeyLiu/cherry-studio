import { ChunkType } from '@renderer/types/chunk'
import { estimateTokenCount } from 'tokenx'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AiSdkToChunkAdapter } from '../AiSdkToChunkAdapter'

interface StreamStep {
  part: any
  advanceMs?: number
}

let now = 0

const timedStream = (steps: StreamStep[]): ReadableStream<any> => {
  let index = 0
  return new ReadableStream({
    pull(controller) {
      if (index >= steps.length) {
        controller.close()
        return
      }
      const step = steps[index++]
      if (step.advanceMs) {
        now += step.advanceMs
      }
      controller.enqueue(step.part)
    }
  })
}

const run = async (steps: StreamStep[], streamOutput = true) => {
  const chunks: any[] = []
  const adapter = new AiSdkToChunkAdapter((c) => chunks.push(c), [], false, false, undefined, undefined, streamOutput)
  await (adapter as any).readFullStream(timedStream(steps))
  const complete = chunks.find((c) => c.type === ChunkType.BLOCK_COMPLETE)
  return { chunks, metrics: complete?.response?.metrics }
}

const text = (value: string, advanceMs?: number) => ({ part: { type: 'text-delta', text: value }, advanceMs })
const reasoning = (value: string, advanceMs?: number) => ({ part: { type: 'reasoning-delta', text: value }, advanceMs })
const finish = (outputTokens?: number, extra: Record<string, unknown> = {}) => ({
  part: {
    type: 'finish',
    totalUsage:
      outputTokens === undefined ? undefined : { inputTokens: 1, outputTokens, totalTokens: outputTokens + 1, ...extra }
  }
})

describe('AiSdkToChunkAdapter client-received stream output rate', () => {
  beforeEach(() => {
    now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('excludes a big first-event prefix from the numerator', async () => {
    const prefix = 'x'.repeat(1000)
    const full = `${prefix} hello world`
    const { metrics } = await run([text(prefix), text(' hello world', 400), finish(100)])

    expect(metrics.stream_output.basis).toBe('client-received-v1')
    expect(metrics.stream_output.duration_millsec).toBe(400)
    expect(metrics.stream_output.estimated_tokens).toBe(estimateTokenCount(full) - estimateTokenCount(prefix))
    expect(metrics.stream_output.estimated_tokens).toBeLessThan(estimateTokenCount(full))
  })

  it('uses a cumulative full-prefix estimate, not a per-delta sum', async () => {
    // tokenx: "hell" → 1, "hello" → 1. The marginal "o" is 0, so a per-delta
    // sum would count 1 while the cumulative estimate difference counts 0.
    const { metrics } = await run([text('hell'), text('o', 100), finish(1)])

    expect(metrics.stream_output.estimated_tokens).toBe(0)
    expect(metrics.stream_output.duration_millsec).toBe(100)
  })

  it('ignores long TTFT and trailing finish wait', async () => {
    const { metrics } = await run([
      text('hello', 10_000),
      text(' world', 500),
      { ...finish(100), advanceMs: 1_000_000 }
    ])

    expect(metrics.stream_output.duration_millsec).toBe(500)
  })

  it('coalesces events sharing the initial timestamp into the baseline', async () => {
    const { metrics } = await run([text('aa'), text('bb'), text('cc', 100), finish(10)])

    expect(metrics.stream_output.duration_millsec).toBe(100)
    expect(metrics.stream_output.estimated_tokens).toBe(estimateTokenCount('aabbcc') - estimateTokenCount('aabb'))
  })

  it('captures whitespace deltas even when the estimate is zero', async () => {
    const { metrics } = await run([text(' '), text(' ', 100), finish(0)])

    expect(metrics.stream_output).toEqual({
      basis: 'client-received-v1',
      estimated_tokens: 0,
      duration_millsec: 100
    })
  })

  it('treats streamed text, reasoning and tool/multi-step uniformly without counting tool tokens', async () => {
    const { metrics } = await run([
      text('one'),
      { part: { type: 'tool-call', toolCallId: 't1', toolName: 'x', input: {} }, advanceMs: 50 },
      { part: { type: 'reasoning-start', id: 'r1' } },
      reasoning('think', 50),
      { part: { type: 'finish-step', finishReason: 'tool-calls', providerMetadata: {} }, advanceMs: 50 },
      text('two', 50),
      finish(100)
    ])

    expect(metrics.stream_output.duration_millsec).toBe(200)
    expect(metrics.stream_output.estimated_tokens).toBe(estimateTokenCount('onethinktwo') - estimateTokenCount('one'))
  })

  it('keeps the measurement when provider usage is absent', async () => {
    const { metrics } = await run([text('a'), text('b', 100), finish()])

    expect(metrics.completion_tokens).toBeUndefined()
    expect(metrics.stream_output).toEqual({
      basis: 'client-received-v1',
      estimated_tokens: estimateTokenCount('ab') - estimateTokenCount('a'),
      duration_millsec: 100
    })
  })

  it('ignores provider reasoning token breakdown differences', async () => {
    const { metrics } = await run([
      text('a'),
      text('b', 100),
      finish(100, { outputTokenDetails: { textTokens: 10, reasoningTokens: 90 } })
    ])

    expect(metrics.stream_output.duration_millsec).toBe(100)
  })

  it('omits the measurement for a single content event', async () => {
    const { metrics } = await run([text('the whole answer', 100), finish(100)])

    expect(metrics.stream_output).toBeUndefined()
  })

  it('omits the measurement when all content shares one timestamp', async () => {
    const { metrics } = await run([text('a'), text('b'), finish(100)])

    expect(metrics.stream_output).toBeUndefined()
  })

  it('disables measurement for unknown/local-simulated provenance by default', async () => {
    const { metrics } = await run([text('a'), text('b', 100), finish(100)], false)

    expect(metrics.stream_output).toBeUndefined()
  })

  it('resets the accumulator between responses on the same adapter', async () => {
    const chunks: any[] = []
    const adapter = new AiSdkToChunkAdapter((c) => chunks.push(c), [], false, false, undefined, undefined, true)

    await (adapter as any).readFullStream(timedStream([text('a'), text('b', 100), finish(100)]))
    expect(
      chunks.find((c) => c.type === ChunkType.BLOCK_COMPLETE).response.metrics.stream_output.duration_millsec
    ).toBe(100)

    chunks.length = 0
    await (adapter as any).readFullStream(timedStream([text('only', 1000), finish(100)]))
    expect(chunks.find((c) => c.type === ChunkType.BLOCK_COMPLETE).response.metrics.stream_output).toBeUndefined()
  })
})
