import type { StreamOutputMeasurement } from '@renderer/types'
import { estimateTokenCount } from 'tokenx'

/**
 * Basis tag for a client-received stream measurement. It is persisted with the
 * measurement so an older/different speed semantics can never be mistaken for
 * this one.
 */
export const CLIENT_RECEIVED_STREAM_BASIS = 'client-received-v1' as const

type ContentSample = {
  /** Monotonic `performance.now()` timestamp of the receive event. */
  timestampMs: number
  /** Raw nonempty content delta (text or reasoning), before visibility filters. */
  text: string
}

/**
 * Per-response accumulator for the client-received stream rate.
 *
 * It measures how fast content actually arrived at this client, not how fast a
 * model or server generated it: the denominator is the receive interval between
 * the first and the last actual content event, and the numerator is the locally
 * estimated content tokens received after the baseline.
 *
 * - The first content event only establishes the baseline; its text is not
 *   counted. Events sharing that initial timestamp are coalesced into the same
 *   baseline so an impossible 0 ms burst cannot inflate the numerator.
 * - Text and reasoning are treated uniformly; tool events are never recorded,
 *   and provider usage/reasoning breakdown is irrelevant here.
 * - Token estimation is local and happens once at finish over the joined
 *   content and its baseline prefix, never per delta.
 * - A single content event, no positive receive interval, or a non-finite
 *   estimate yields no measurement.
 */
export class ClientReceivedStreamAccumulator {
  private samples: ContentSample[] = []

  record(timestampMs: number, text: string | null | undefined): void {
    if (typeof text !== 'string' || text.length === 0) {
      return
    }
    this.samples.push({ timestampMs, text })
  }

  finish(): StreamOutputMeasurement | undefined {
    const first = this.samples[0]
    const last = this.samples[this.samples.length - 1]
    if (!first || !last) {
      return undefined
    }

    // Baseline: every leading event at the first timestamp. The whole group is
    // excluded from the numerator.
    let baselineEnd = 0
    while (baselineEnd < this.samples.length && this.samples[baselineEnd].timestampMs === first.timestampMs) {
      baselineEnd += 1
    }
    if (baselineEnd >= this.samples.length) {
      return undefined
    }

    const durationMs = last.timestampMs - first.timestampMs
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      return undefined
    }

    const content = this.samples.map((sample) => sample.text).join('')
    const baselineContent = this.samples
      .slice(0, baselineEnd)
      .map((sample) => sample.text)
      .join('')
    const estimatedTokens = estimateTokenCount(content) - estimateTokenCount(baselineContent)
    if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) {
      return undefined
    }

    return {
      basis: CLIENT_RECEIVED_STREAM_BASIS,
      estimated_tokens: estimatedTokens,
      duration_millsec: durationMs
    }
  }
}
