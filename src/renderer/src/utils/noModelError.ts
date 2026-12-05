import i18n from '@renderer/i18n'
import type { Model, Provider } from '@renderer/types'

/**
 * Stable, non-localized marker for the no-model error category. Both the
 * factory below and errorClassifier match on this name so classification stays
 * locale-independent instead of comparing the translated message.
 */
export const NO_MODEL_ERROR_NAME = 'NoModelError'

/**
 * Local no-model error thrown before any provider/API/network access when the
 * model slot is unconfigured or its provider cannot be resolved (including the
 * stale-provider case where the resolved provider does not belong to the
 * requested model). The message keeps the existing localized
 * `message.error.enter.model` text; the `name` marker drives classification.
 */
export function createNoModelError(): Error {
  const error = new Error(i18n.t('message.error.enter.model'))
  error.name = NO_MODEL_ERROR_NAME
  return error
}

export function isNoModelError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: unknown }).name === NO_MODEL_ERROR_NAME
}

/**
 * Semantic ownership boundary: verifies that a resolved provider actually
 * belongs to the requested model.
 *
 * Provider lookup itself is exact (`findOwningProvider`): a stale model whose
 * owning provider entry was deleted resolves to nothing and never borrows the
 * default provider entry. This assertion keeps that verdict authoritative for
 * every caller-supplied or injected resolution path — a provider whose id
 * does not belong to the requested model is rejected, and the stale/unconfigured
 * slot emits the same NoModelError recovery path. Only a provider whose id
 * matches the model's own provider id is accepted; no substitution happens here.
 */
export function assertProviderMatchesModel(model: Model, provider: Provider | undefined): asserts provider is Provider {
  if (!provider || provider.id !== model.provider) {
    throw createNoModelError()
  }
}
