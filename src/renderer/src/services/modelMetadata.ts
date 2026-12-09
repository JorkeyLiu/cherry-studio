import { loggerService } from '@logger'
import type { Model, Provider } from '@renderer/types'
import {
  asSafeMetadataFailureReason,
  type ModelMetadataRefreshReason,
  type ModelMetadataSnapshot,
  type ModelMetadataStatus,
  type NormalizedModelMetadata,
  type NormalizedProviderServingModel,
  parseModelMetadataSnapshot,
  parseModelMetadataStatus,
  resolveCanonicalModel,
  resolveDisplayCanonicalModel,
  resolveProviderServingModel,
  resolveReferenceServingModel
} from '@shared/modelMetadata'

import { resolveExactProvider, setExactProviderResolver } from './exactProviderResolver'

const logger = loggerService.withContext('ModelMetadata')

/** Official OpenAI API base: the only OpenAI-compatible host that maps to `openai`. */
export const OPENAI_OFFICIAL_API_URL = 'https://api.openai.com/v1'

let snapshot: ModelMetadataSnapshot | null = null
let initPromise: Promise<ModelMetadataSnapshot | null> | null = null

/**
 * Snapshot-invalidation ordering: one monotonic generation, bumped by
 * every Main payloadless invalidation. An async read captures the
 * generation when it starts and may adopt its result only if the
 * generation is unchanged when it settles — so an older read can never
 * overwrite newer data, and an event during an outstanding read makes
 * that read's steward re-read once more (bursts coalesce into the single
 * in-flight re-read loop). Applying a read never bumps the generation,
 * so there is no feedback loop; failed/null re-reads keep the current
 * snapshot and never demote it.
 */
let invalidationGeneration = 0
let snapshotChangedSurface: unknown = null
let snapshotChangedUnsubscribe: (() => void) | null = null
let invalidationReadInFlight = false

function ensureSnapshotChangedSubscription(): void {
  const surface: unknown = window.api?.modelMetadata
  if (!surface || typeof surface !== 'object') return
  const subscribable = surface as { onSnapshotChanged?: unknown }
  if (typeof subscribable.onSnapshotChanged !== 'function') return
  if (snapshotChangedSurface === surface && snapshotChangedUnsubscribe) return
  try {
    snapshotChangedUnsubscribe?.()
  } catch {
    // Replacing a stale subscription must never break bootstrap.
  }
  snapshotChangedUnsubscribe = null
  snapshotChangedSurface = null
  try {
    const unsubscribe = (subscribable.onSnapshotChanged as (cb: () => void) => unknown)(handleSnapshotChanged)
    snapshotChangedSurface = surface
    snapshotChangedUnsubscribe = typeof unsubscribe === 'function' ? (unsubscribe as () => void) : null
  } catch (error) {
    logger.warn('model metadata snapshot-changed subscription failed; registry keeps boot reads', error as Error)
  }
}

function handleSnapshotChanged(): void {
  invalidationGeneration += 1
  void refreshSnapshotAfterInvalidation()
}

async function refreshSnapshotAfterInvalidation(): Promise<void> {
  if (invalidationReadInFlight) return
  invalidationReadInFlight = true
  try {
    for (;;) {
      const generationAtStart = invalidationGeneration
      const surface = window.api?.modelMetadata
      if (!surface || typeof surface.getSnapshot !== 'function') return
      let parsed: ModelMetadataSnapshot | null = null
      try {
        parsed = parseModelMetadataSnapshot(await surface.getSnapshot())
      } catch (error) {
        logger.warn('model metadata re-read after invalidation failed; keeping current snapshot', error as Error)
        if (invalidationGeneration !== generationAtStart) continue
        return
      }
      if (invalidationGeneration !== generationAtStart) continue
      if (parsed) setStatusFromSnapshot(parsed)
      return
    }
  } finally {
    invalidationReadInFlight = false
  }
}

/**
 * Reactive registry status for `useSyncExternalStore` subscribers (e.g. an
 * open Edit Model popup re-rendering when the async init completes).
 *
 * The status reference is stable: `getModelMetadataStatusSnapshot` returns
 * the same object until the next transition, so subscribers never spin.
 * Every init/refresh terminal path replaces the reference and notifies.
 */
let statusRef: ModelMetadataStatus = { kind: 'loading', snapshot: null }
const statusListeners = new Set<() => void>()

function setStatus(next: ModelMetadataStatus): void {
  statusRef = next
  for (const listener of [...statusListeners]) {
    try {
      listener()
    } catch {
      // A throwing subscriber must never break the remaining notifications.
    }
  }
}

function setStatusFromSnapshot(next: ModelMetadataSnapshot | null, failureReason?: ModelMetadataRefreshReason): void {
  if (next) {
    snapshot = next
    setStatus({ kind: 'ready', snapshot: next })
    return
  }
  const reason = asSafeMetadataFailureReason(failureReason)
  if (reason) {
    setStatus({ kind: 'unavailable', snapshot: null, reason })
  } else {
    setStatus({ kind: 'loading', snapshot: null })
  }
}

/** Subscribe to registry status transitions. Returns an unsubscribe fn. */
export function subscribeModelMetadataStatus(listener: () => void): () => void {
  statusListeners.add(listener)
  return () => {
    statusListeners.delete(listener)
  }
}

/** Stable status reference for `useSyncExternalStore`. Never a fresh object. */
export function getModelMetadataStatusSnapshot(): ModelMetadataStatus {
  return statusRef
}

/** Current registry status (same stable reference as the subscriber read). */
export function getModelMetadataStatus(): ModelMetadataStatus {
  return statusRef
}

/**
 * Runtime provider resolver for request-lane attribution (dependency-injected).
 *
 * `config/models` capability modules must stay pure and lightweight: they
 * never import AssistantService or the store/data-source chain (that edge
 * created a deterministic collection-time TDZ through
 * store/assistants → SqliteMessageDataSource). The exact store lookup is
 * registered once from the renderer boot seam (init.ts); tests register
 * fakes.
 *
 * Attribution still requires an exact `model.provider` id match: the result
 * is verified at this boundary, so even a sloppy resolver cannot cause
 * cross-provider attribution, and there is never a silent default-provider
 * fallback. Backed by the shared exact-provider registry so vision/websearch
 * predicates and request-lane resolution share one contract.
 *
 * Model capability facts themselves never use this resolver: they resolve by
 * canonical model id only (see `resolveCanonicalModelEntry`).
 */
export type MetadataProviderResolver = (model: Model | undefined | null) => Provider | null | undefined

export function setMetadataProviderResolver(resolver: MetadataProviderResolver | null): void {
  if (!resolver) {
    setExactProviderResolver(null)
    return
  }
  setExactProviderResolver((model) => {
    try {
      return resolver(model) ?? null
    } catch {
      return null
    }
  })
}

/**
 * Exact owning-provider lookup without any store import. An explicit
 * provider (including explicit null = known absent) wins; otherwise the
 * registered resolver is consulted and its result is accepted only when its
 * id equals the model's own provider id. Never throws.
 */
export function resolveProviderForMetadata(
  model: Model | undefined | null,
  explicit?: Provider | null
): Provider | null {
  if (explicit !== undefined) return explicit
  return resolveExactProvider(model)
}

/**
 * Normalize an API base URL for exact comparison: trim, lowercase
 * scheme+host, strip trailing slashes. URLs carrying username, password,
 * query, or hash refuse to match (return ''): dropping those parts would
 * conflate distinct endpoints (e.g. a `?api_key=` variant with the plain
 * base). Unparseable values with query/hash markers are refused the same
 * way. Never throws.
 */
export function normalizeApiUrl(url: string | undefined | null): string {
  const trimmed = (url ?? '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return ''
    const path = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}`
  } catch {
    if (trimmed.includes('?') || trimmed.includes('#')) return ''
    return trimmed.replace(/\/+$/, '').toLowerCase()
  }
}

/**
 * The official OpenAI base normalized once: it is a pure function of a module
 * constant, so it never needs re-parsing per connection.
 */
const OPENAI_OFFICIAL_NORMALIZED_API_URL = normalizeApiUrl(OPENAI_OFFICIAL_API_URL)

/**
 * Per-connection memo for the normalized API host.
 *
 * Keyed by the connection object itself, so an entry lives exactly as long as
 * the connection it describes (WeakMap: no manual invalidation, no TTL, no
 * clock) and is revalidated against the current `apiHost` value on every read,
 * so an in-place edit can never serve a stale key.
 */
interface NormalizedProviderApiHost {
  raw: string | undefined
  normalized: string
}

const providerApiHostCache = new WeakMap<object, NormalizedProviderApiHost>()

function normalizeProviderApiHost(provider: unknown): string {
  // Only a connection object can carry an `apiHost`; anything else reads as
  // the empty target the direct property read would have produced.
  if (!provider || typeof provider !== 'object') return ''
  const raw = (provider as Provider).apiHost
  const cached = providerApiHostCache.get(provider)
  if (cached && cached.raw === raw) return cached.normalized
  const normalized = normalizeApiUrl(raw)
  providerApiHostCache.set(provider, { raw, normalized })
  return normalized
}

/**
 * Reverse index for connection attribution: normalized provider `api` ->
 * the source ids declaring exactly that base URL.
 *
 * Built once per snapshot object (WeakMap-keyed, so each snapshot owns its
 * own index: a replaced snapshot rebuilds naturally and nothing outlives the
 * snapshot it describes). The existing ambiguity rule is preserved verbatim:
 * more than one source declaring the same normalized URL stays unknown.
 */
interface ProviderApiIndex {
  byNormalizedApi: Map<string, string[]>
}

function buildProviderApiIndex(providers: Record<string, unknown>): ProviderApiIndex {
  const byNormalizedApi = new Map<string, string[]>()
  for (const [sourceId, entry] of Object.entries(providers)) {
    if (!entry || typeof entry !== 'object') continue
    const api = (entry as { api?: string }).api
    if (!api || api.trim().length === 0) continue
    const normalized = normalizeApiUrl(api)
    // An empty normalization can never equal a non-empty query target.
    if (!normalized) continue
    const bucket = byNormalizedApi.get(normalized)
    if (bucket) bucket.push(sourceId)
    else byNormalizedApi.set(normalized, [sourceId])
  }
  return { byNormalizedApi }
}

const providerApiIndexCache = new WeakMap<object, ProviderApiIndex>()

function getProviderApiIndex(snapshot: ModelMetadataSnapshot | null): ProviderApiIndex | null {
  if (!snapshot || typeof snapshot !== 'object') return null
  const providers = (snapshot as { providers?: unknown }).providers
  if (!providers || typeof providers !== 'object') return null
  const cached = providerApiIndexCache.get(snapshot)
  if (cached) return cached
  const built = buildProviderApiIndex(providers as Record<string, unknown>)
  providerApiIndexCache.set(snapshot, built)
  return built
}

/**
 * Map a configured connection to its models.dev provider-source id for
 * CONNECTION logos only.
 *
 * - `anthropic` protocol -> `anthropic` source.
 * - `gemini` protocol -> `google` source (never `google-vertex`).
 * - OpenAI official host -> `openai` source.
 * - Any other connection -> exact normalized API URL match against the
 *   snapshot provider-source list's `api`; only when exactly one source
 *   matches. Zero or multiple matches -> unknown (null). A miss never falls
 *   back to another source.
 * - Provider sources are indexed once per snapshot object, so the exact URL
 *   comparison is never re-normalized per render pass or per avatar.
 *
 * Model capability facts and model logos never use this function.
 */
export function resolveMetadataSource(
  provider: Provider | undefined | null,
  current: ModelMetadataSnapshot | null = snapshot
): string | null {
  if (!provider || !current) return null
  if (provider.type === 'anthropic') return 'anthropic'
  if (provider.type === 'gemini') return 'google'
  // One normalization per connection (memoized on the connection object), not
  // one per render pass.
  const target = normalizeProviderApiHost(provider)
  if (provider.type === 'openai' || provider.type === 'openai-response') {
    if (target === OPENAI_OFFICIAL_NORMALIZED_API_URL) return 'openai'
  }
  if (!target) return null
  // One normalization per snapshot provider source (indexed once per snapshot
  // object), not one per mounted avatar.
  const index = getProviderApiIndex(current)
  if (!index) return null
  const matches = index.byNormalizedApi.get(target)
  return matches && matches.length === 1 ? matches[0] : null
}

/**
 * Canonical model entry for a user/proxy model id, independent of the
 * serving connection. Resolution follows the shared canonical matching
 * contract (exact id -> unique basename -> unique case-fold, fail closed);
 * identity never uses the API URL, `group`, editable `name`, provider brand
 * id, or `owned_by`. Returns undefined when unknown or ambiguous. Never
 * throws.
 */
export function resolveCanonicalModelEntry(
  modelId: string | undefined | null,
  current: ModelMetadataSnapshot | null = snapshot
): NormalizedModelMetadata | undefined {
  return resolveCanonicalModel(modelId, current)?.entry
}

/**
 * Strict canonical-lab reference serving record for a confirmed display
 * canonical. Display only and canonical-lab only: unlike the full display
 * projection (`getModelMetadataForDisplay`), it never selects an exact
 * foreign-source record. Candidates (unconfirmed) yield undefined.
 * Never reads the user's provider/API host, editable name/group, and never
 * affects requests. Never throws.
 */
export function resolveReferenceServingForModel(
  model: Model | undefined | null,
  current: ModelMetadataSnapshot | null = snapshot
): NormalizedProviderServingModel | undefined {
  try {
    if (!model || typeof model.id !== 'string') return undefined
    const snapshotToUse = current ?? snapshot
    if (!snapshotToUse) return undefined
    const resolved = resolveDisplayCanonicalModel(model.id, snapshotToUse)
    if (!resolved || !resolved.confirmed) return undefined
    return resolveReferenceServingModel(
      resolved.canonicalId,
      snapshotToUse,
      resolved.entry.name,
      resolved.matchKind === 'explicit-canonical-model-id' ? (resolved.servingKey ?? model.id) : undefined
    )
  } catch {
    return undefined
  }
}

/**
 * Provider-specific serving metadata record for a model, resolved through
 * the exact owning provider -> source-id mapping. Exact trimmed model-id
 * match only (case-sensitive, no basename/case-fold). Request-lane helper
 * for serving suggestions (e.g. reasoning effort menus); Edit Model display
 * uses `resolveReferenceServingForModel` instead. Returns undefined when
 * unknown or when the connection is explicitly absent. Never throws.
 */
export function resolveServingModelForModel(
  model: Model | undefined | null,
  explicitProvider?: Provider | null,
  current: ModelMetadataSnapshot | null = snapshot
): NormalizedProviderServingModel | undefined {
  try {
    if (!model || typeof model.id !== 'string') return undefined
    const snapshotToUse = current ?? snapshot
    const provider = explicitProvider !== undefined ? explicitProvider : resolveProviderForMetadata(model)
    if (!provider) return undefined
    const sourceId = resolveMetadataSource(provider, snapshotToUse)
    if (!sourceId) return undefined
    return resolveProviderServingModel(sourceId, model.id, snapshotToUse)
  } catch {
    return undefined
  }
}

/**
 * Provider-specific serving effort values for a model, resolved through the
 * exact owning provider -> source-id mapping. Exact trimmed model-id match
 * only, no basename/case-fold. Provider-specific records never merge into
 * canonical capabilities. Returns undefined when unknown or when the
 * connection is explicitly absent. Never throws.
 */
export function resolveServingEffortForModel(
  model: Model | undefined | null,
  explicitProvider?: Provider | null,
  current: ModelMetadataSnapshot | null = snapshot
): string[] | undefined {
  return resolveServingModelForModel(model, explicitProvider, current)?.effort
}

/**
 * Initialize the in-memory registry during normal store boot. Never throws
 * and never blocks readiness: failures (missing preload surface, IPC errors,
 * malformed snapshots) leave the registry empty, which every consumer treats
 * as unknown. The snapshot is stored in memory only — never in Redux.
 *
 * Status transitions (all notified to `useSyncExternalStore` subscribers, so
 * an open Edit Model popup re-renders when the async round completes):
 * - Main-reported `ready` with a cached snapshot: adopt it immediately for
 *   warm rendering, then make one `getSnapshot({ waitForStaleRefresh: true })`
 *   call that joins Main's TTL-owned, deduped refresh and returns the settled
 * - Main-reported `ready` with a cached snapshot: adopt it immediately for
 *   warm rendering, then make one `getSnapshot({ waitForStaleRefresh: true })`
 *   call that joins Main's TTL-owned, deduped refresh and returns the settled
 *   snapshot. No renderer clock, polling, or forced refresh.
 * - Main-reported `loading` with an empty snapshot read means this one-shot
 *   read caught Main still loading: converge with one bounded, awaited
 *   refresh + re-read round (existing `refresh` path, no polling) to
 *   `ready` or `unavailable`. A failed convergence keeps last-known-good
 *   when present, else `unavailable`.
 *   null read with no snapshot is a completed empty round (unavailable).
 * - IPC throws with no snapshot are completed failures (unavailable).
 * - An existing snapshot is never demoted: refresh failures stay ready.
 */
export function initModelMetadataRegistry(): Promise<ModelMetadataSnapshot | null> {
  if (initPromise) return initPromise
  if (!snapshot) {
    setStatus({ kind: 'loading', snapshot: null })
  }
  initPromise = (async () => {
    try {
      // Subscribe before any bootstrap read so a Main publish racing boot
      // is never missed; the generation guard below decides adoption.
      ensureSnapshotChangedSubscription()
      const surface = window.api?.modelMetadata
      if (!surface || typeof surface.getSnapshot !== 'function') {
        if (!snapshot) setStatus({ kind: 'loading', snapshot: null })
        return snapshot
      }
      // Prefer the reactive Main status when the surface exposes it; the
      // shared parser keeps the IPC boundary defensive.
      let mainInFlight = false
      let warmCache = false
      if (typeof surface.getStatus === 'function') {
        try {
          const statusGeneration = invalidationGeneration
          const reported: unknown = await surface.getStatus()
          const parsedStatus = parseModelMetadataStatus(reported)
          if (parsedStatus) {
            // A cached snapshot may be stale: Main refreshes it in the
            // background after this read. Adopt it now, then converge once.
            if (parsedStatus.snapshot) {
              if (invalidationGeneration === statusGeneration) {
                setStatusFromSnapshot(parsedStatus.snapshot)
                warmCache = true
              }
            } else if (parsedStatus.kind === 'unavailable' && !snapshot) {
              // Stale-generation guard: an invalidation during this status
              // read owns the latest adoption; this older unavailable must
              // not demote it. Fall through to the snapshot read below.
              if (invalidationGeneration === statusGeneration) {
                setStatus(parsedStatus)
                return null
              }
            } else {
              mainInFlight = parsedStatus.kind === 'loading'
            }
          }
        } catch {
          // Fall through to the compatible snapshot read below.
        }
      }
      if (warmCache) {
        // The cached snapshot is already rendered. One join on the existing
        // getSnapshot surface lets Main decide TTL/dedupe and return the
        // settled snapshot; never force a refresh or run a renderer clock.
        try {
          const joinGeneration = invalidationGeneration
          const joined = parseModelMetadataSnapshot(await surface.getSnapshot({ waitForStaleRefresh: true }))
          if (joined && invalidationGeneration === joinGeneration) setStatusFromSnapshot(joined)
        } catch (error) {
          logger.warn('model metadata stale-refresh join failed; keeping cached snapshot', error as Error)
        }
        return snapshot
      }
      const readGeneration = invalidationGeneration
      const received: unknown = await surface.getSnapshot()
      // The snapshot crosses IPC: validate with the shared schema. Malformed
      // data becomes null/unknown and can never throw in capability
      // predicates. Stored in memory only — never in Redux.
      const parsed = parseModelMetadataSnapshot(received)
      if (parsed) {
        // An invalidation during this read owns the latest adoption; this
        // older response must not overwrite the newer re-read.
        if (invalidationGeneration === readGeneration) setStatusFromSnapshot(parsed)
        return snapshot
      }
      if (snapshot) return snapshot
      if (received !== null && received !== undefined) {
        if (invalidationGeneration === readGeneration) {
          setStatus({ kind: 'unavailable', snapshot: null, reason: 'schema-mismatch' })
        }
        return null
      }
      if (mainInFlight) {
        // This one-shot read caught Main still loading with no snapshot:
        // converge with a single bounded, awaited refresh + re-read round.
        // No polling, no push subsystem; still never throws and never gates
        // app readiness (callers treat the registry as enhancement-only).
        return await convergeAfterMainLoading(surface)
      }
      if (invalidationGeneration === readGeneration) {
        setStatus({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
      }
      return null
    } catch (error) {
      logger.warn('model metadata init failed; registry stays unknown', error as Error)
      if (!snapshot) setStatus({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
      return snapshot
    }
  })()
  return initPromise
}

/**
 * Bounded convergence after catching Main still loading: one awaited
 * `refresh` (existing path) plus one re-read of status/snapshot, then a
 * terminal `ready` or `unavailable`. Never throws; never demotes an existing
 * snapshot.
 */
async function convergeAfterMainLoading(surface: {
  refresh?: unknown
  getStatus?: unknown
  getSnapshot: unknown
}): Promise<ModelMetadataSnapshot | null> {
  try {
    if (typeof surface.refresh === 'function') {
      try {
        await (surface.refresh as () => Promise<unknown>)()
      } catch (error) {
        logger.warn('model metadata convergence refresh failed; re-reading once', error as Error)
      }
    }
    if (typeof surface.getStatus === 'function') {
      try {
        const statusGeneration = invalidationGeneration
        const reread: unknown = await (surface.getStatus as () => Promise<unknown>)()
        const parsedStatus = parseModelMetadataStatus(reread)
        if (parsedStatus?.snapshot) {
          if (invalidationGeneration === statusGeneration) setStatusFromSnapshot(parsedStatus.snapshot)
          return snapshot
        }
        if (parsedStatus?.kind === 'unavailable' && !snapshot) {
          // Stale-generation guard (same contract as bootstrap): an
          // invalidation during this re-read owns the latest adoption.
          if (invalidationGeneration === statusGeneration) {
            setStatus(parsedStatus)
            return null
          }
        }
      } catch {
        // Fall through to the single snapshot re-read below.
      }
    }
    try {
      const readGeneration = invalidationGeneration
      const reread: unknown = await (surface.getSnapshot as () => Promise<unknown>)()
      const parsed = parseModelMetadataSnapshot(reread)
      if (parsed) {
        if (invalidationGeneration === readGeneration) setStatusFromSnapshot(parsed)
        return snapshot
      }
      if (reread !== null && reread !== undefined) {
        if (!snapshot && invalidationGeneration === readGeneration)
          setStatus({ kind: 'unavailable', snapshot: null, reason: 'schema-mismatch' })
        return snapshot
      }
    } catch (error) {
      logger.warn('model metadata convergence re-read failed', error as Error)
    }
  } catch (error) {
    logger.warn('model metadata convergence failed; registry stays unknown', error as Error)
  }
  // Converged: still empty after the bounded round — unavailable, never
  // permanently loading. An existing snapshot is never demoted.
  if (!snapshot) setStatus({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
  return snapshot
}

/** Synchronous in-memory read after init. Null until/unless loaded. */
export function getModelMetadataSnapshot(): ModelMetadataSnapshot | null {
  return snapshot
}

export function isModelMetadataReady(): boolean {
  return snapshot !== null
}

/** Manually refresh the in-memory snapshot (best-effort, never throws). */
export async function refreshModelMetadataRegistry(): Promise<ModelMetadataSnapshot | null> {
  try {
    ensureSnapshotChangedSubscription()
    const surface = window.api?.modelMetadata
    if (!surface || typeof surface.refresh !== 'function') return snapshot
    await surface.refresh()
    initPromise = null
    return await initModelMetadataRegistry()
  } catch (error) {
    logger.warn('model metadata refresh failed; keeping current snapshot', error as Error)
    // A failed refresh never demotes an existing snapshot: ready persists.
    // Without any snapshot the completed failure is unavailable.
    if (!snapshot) setStatus({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
    return snapshot
  }
}

/** Test-only seam: install a snapshot without IPC. */
export function setModelMetadataSnapshotForTests(next: ModelMetadataSnapshot | null): void {
  invalidationGeneration += 1
  snapshot = next
  initPromise = null
  setStatusFromSnapshot(next)
}

/** Test-only seam: install an explicit status without IPC. */
export function setModelMetadataStatusForTests(next: ModelMetadataStatus): void {
  invalidationGeneration += 1
  snapshot = next.snapshot
  initPromise = null
  setStatus(next.kind === 'ready' && !next.snapshot ? { kind: 'loading', snapshot: null } : next)
}
