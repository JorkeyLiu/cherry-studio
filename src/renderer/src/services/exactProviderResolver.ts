import type { Model, Provider } from '@renderer/types'

/**
 * Canonical pure ownership primitive: the single exact
 * `model.provider` → configured provider-entry relationship for renderer
 * consumers.
 *
 * A provider entry owns a model only when its `id` equals the model's
 * `provider` id exactly. Choosing a default model is a separate, intentional
 * caller action (`getDefaultModel()` / `getDefaultProvider()`), never a
 * property of this lookup: a model whose owning entry is gone (deleted or
 * never configured) resolves to nothing instead of borrowing another — for
 * example the default model's — provider entry. Entry enablement is not
 * consulted: a disabled entry still owns its models, and admission decisions
 * stay with their existing owners.
 *
 * Pure and cycle-free by design (types only, no store/service/data-source
 * import), so `config/models` capability modules and store-based service
 * resolution share one primitive without an import cycle.
 */
export function findOwningProvider(
  model: Model | undefined | null,
  providers: readonly Provider[] | undefined | null
): Provider | null {
  if (!model || typeof model.provider !== 'string' || model.provider.length === 0) return null
  if (!providers) return null
  return providers.find((provider) => provider.id === model.provider) ?? null
}

/**
 * Cycle-free exact owning-provider resolver.
 *
 * `config/models` capability modules must stay pure: they never import
 * AssistantService or the store/data-source chain (that edge created a
 * deterministic collection-time TDZ through store/assistants ->
 * SqliteMessageDataSource). This registry holds a synchronously-injected
 * lookup instead; the lookup is the store-backed application of
 * `findOwningProvider`.
 *
 * Contract:
 * - exact `model.provider` id match only, never a default fallback;
 * - unregistered / throwing / mismatched resolvers degrade to null;
 * - synchronous because capability predicates are synchronous;
 * - registered once from a safe boot seam after store construction
 *   (renderer init), never from AssistantService (no back-edge).
 */
export type ExactProviderResolver = (model: Model | undefined | null) => Provider | null | undefined

let resolver: ExactProviderResolver | null = null

export function setExactProviderResolver(next: ExactProviderResolver | null): void {
  resolver = next
}

export function resolveExactProvider(model: Model | undefined | null): Provider | null {
  if (!model || typeof model.provider !== 'string' || model.provider.length === 0) return null
  try {
    const provider = resolver?.(model)
    // Ownership is decided only by the shared primitive, so a foreign,
    // ambiguous, or malformed injected result never becomes an ownership
    // verdict.
    return findOwningProvider(model, provider ? [provider] : [])
  } catch {
    return null
  }
}
