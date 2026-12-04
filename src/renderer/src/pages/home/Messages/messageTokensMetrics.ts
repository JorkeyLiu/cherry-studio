import type { StreamOutputMeasurement } from '@renderer/types'

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/**
 * Output tokens for one response: the count rendered next to the down arrow,
 * preferring the provider usage count and falling back to the same value
 * recorded in the response metrics. Counts are display-only; the speed never
 * reads them.
 */
export const resolveOutputTokens = (
  usageCompletionTokens?: number | null,
  metricsCompletionTokens?: number | null
): number | undefined => {
  if (isFiniteNonNegative(usageCompletionTokens)) {
    return usageCompletionTokens
  }
  return isFiniteNonNegative(metricsCompletionTokens) ? metricsCompletionTokens : undefined
}

/**
 * Tokens per second from the persisted client-received measurement only.
 *
 * The record is self-contained (independent numerator/denominator), so editing
 * message usage can never change the displayed speed. A record with another
 * basis, a non-finite/negative estimate, or a non-positive duration is
 * ignored. A zero estimate with a valid window is a legitimate zero rate.
 */
export const computeResponseTokenSpeed = (measurement?: StreamOutputMeasurement | null): number | undefined => {
  if (!measurement || measurement.basis !== 'client-received-v1') {
    return undefined
  }
  const { estimated_tokens: estimatedTokens, duration_millsec: durationMs } = measurement
  if (!isFiniteNonNegative(estimatedTokens) || !isFiniteNonNegative(durationMs) || durationMs <= 0) {
    return undefined
  }
  const rate = estimatedTokens / (durationMs / 1000)
  return Number.isFinite(rate) && rate >= 0 ? rate : undefined
}

export const formatTokenSpeed = (rate: number): string => `${rate.toFixed(1)} tok/s`
