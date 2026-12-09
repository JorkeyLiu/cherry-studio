import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { IpcChannel } from '@shared/IpcChannel'
import {
  MODEL_METADATA_CACHE_REL_PATH,
  MODEL_METADATA_CACHE_VERSION,
  MODEL_METADATA_ENDPOINT,
  MODEL_METADATA_FETCH_TIMEOUT_MS,
  MODEL_METADATA_MAX_BYTES,
  MODEL_METADATA_PROVIDER_SOURCES_ENDPOINT,
  MODEL_METADATA_REFRESH_INTERVAL_MS,
  type ModelMetadataRefreshReason,
  type ModelMetadataRefreshResult,
  type ModelMetadataSnapshot,
  type ModelMetadataStatus,
  normalizeCanonicalModelsPayload,
  type NormalizedProviderSource,
  normalizeProviderSourcesPayload,
  parseModelMetadataCache,
  toModelMetadataStatus
} from '@shared/modelMetadata'
import { BrowserWindow, ipcMain } from 'electron'

import { getCacheDir, writeWithLock } from '../utils/file'

const logger = loggerService.withContext('ModelMetadataService')
/**
 * Main-local bounded retry for the provider-serving source after a failed
 * attempt in this session. A failed attempt never advances the provider
 * success marker, and complete-fresh sources are never re-queried; across
 * restarts an incomplete provider source is simply due again on load.
 */
export const MODEL_METADATA_PROVIDER_RETRY_INTERVAL_MS = 60 * 60 * 1000

/**
 * Canonical failures reuse the same bounded in-session retry policy as
 * provider failures. The canonical attempt clock is memory-only: a failed
 * attempt never advances `snapshot.fetchedAt` and is never persisted, so a
 * restart simply retries a still-stale canonical source on load/focus.
 */
export const MODEL_METADATA_CANONICAL_RETRY_INTERVAL_MS = MODEL_METADATA_PROVIDER_RETRY_INTERVAL_MS

/**
 * Current provider-normalization semantics revision (Main-local, persisted
 * beside the snapshot in the cache envelope only — never part of the IPC
 * snapshot). Revision 1 is the semantics that preserves an upstream
 * `canonical_model_id` as `canonicalModelId`; bump this whenever
 * `normalizeProviderSourcesPayload` changes such that serving records
 * persisted under the old semantics could silently lose display fields.
 * Provider freshness is certified only when a persisted success timestamp
 * carries this revision: presence of serving records (or of any mapping)
 * in a legacy cache proves nothing about the semantics that produced it.
 */
export const MODEL_METADATA_PROVIDER_NORMALIZATION_REVISION = 1

function providersHaveServingModels(providers: Record<string, NormalizedProviderSource>): boolean {
  return Object.values(providers).some((source) => !!source.models && Object.keys(source.models).length > 0)
}

export interface ModelMetadataServiceDeps {
  fetchFn?: typeof fetch
  readCacheFile?: (filePath: string) => Promise<string>
  writeCacheFileAtomic?: (filePath: string, data: string) => Promise<void>
  cacheFilePath?: string
  now?: () => number
  /** UTF-8 byte cap per fetched body (default MODEL_METADATA_MAX_BYTES). */
  maxBytes?: number
  /**
   * Payloadless invalidation broadcast to live renderer windows, invoked
   * only when a newer usable catalog replaces the published snapshot.
   * Defaults to `broadcastModelMetadataSnapshotChanged`.
   */
  broadcastSnapshotChanged?: () => void
}

/**
 * Best-effort payloadless invalidation to every live window. Destroyed
 * windows/webContents are skipped and one failing window never prevents
 * the others; renderers re-read the authoritative snapshot cache-only.
 */
export function broadcastModelMetadataSnapshotChanged(): void {
  let windows: BrowserWindow[]
  try {
    windows = BrowserWindow.getAllWindows()
  } catch {
    return
  }
  for (const win of windows) {
    try {
      if (win.isDestroyed()) continue
      const webContents = win.webContents
      if (!webContents || webContents.isDestroyed()) continue
      webContents.send(IpcChannel.ModelMetadata_SnapshotChanged)
    } catch {
      // Best-effort per window: never throw into the refresh path.
    }
  }
}

async function defaultReadCacheFile(filePath: string): Promise<string> {
  return readFile(filePath, 'utf-8')
}

async function defaultWriteCacheFileAtomic(filePath: string, data: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeWithLock(filePath, data, { atomic: true })
}

type FetchJsonOutcome =
  | { status: 'ok'; body: unknown; etag?: string }
  | { status: 'not-modified' }
  | { status: 'failure'; reason: ModelMetadataRefreshReason; detail?: string }

/**
 * Main-owned models.dev metadata service (enrichment only).
 *
 * - Canonical model facts come from `models.json` (flat canonical id ->
 *   model map); the snapshot carries them in `snapshot.models`.
 * - `snapshot.providers` carries the provider-serving facts from `api.json`
 *   (per-source `api`/`name` plus serving models) for connection-logo
 *   attribution and model-centric reference display; it is never merged
 *   into canonical `snapshot.models`.
 * - The two sources refresh on independent clocks owned here in Main:
 *   `snapshot.fetchedAt` (+ `etag`) is the canonical clock, while the
 *   provider-serving success time is a Main-local certificate (timestamp +
 *   provider-normalization revision) persisted beside the snapshot in the
 *   cache envelope and never exposed to the renderer. Only that persisted
 *   certificate proves provider freshness; legacy caches without it stay
 *   readable as fallback while the provider source remains due.
 *   A canonical revalidation therefore cannot mark an incomplete provider
 *   source fresh, and a provider failure cannot discard a canonical
 *   success (nor a canonical failure a usable provider source) — each
 *   source keeps its last-good data and retries on its own bounded
 *   schedule through the one shared refresh scheduler / in-flight dedupe.
 * - Cache lives under the existing userData Cache convention and holds the
 *   last-known-good normalized snapshot; it never touches the `llm` store.
 * - Startup and request paths never fail because of this service: refresh
 *   failures retain the prior memory/disk snapshot and are logged with a
 *   sanitized reason (status/reason only — never bodies or file paths).
 * - No recurring timer: staleness is evaluated on access (`refreshIfStale`,
 *   including ordinary window-focus triggers wired by the app lifecycle)
 *   and refreshes run in the background, at most once per 24h per source.
 * - When a refresh publishes a newer usable catalog, live renderers get a
 *   payloadless invalidation and re-read the authoritative snapshot; a
 *   304-only clock advance or a failed attempt publishes nothing.
 */
export class ModelMetadataService {
  private snapshot: ModelMetadataSnapshot | null = null
  private diskLoaded = false
  private inFlight: Promise<ModelMetadataRefreshResult> | null = null
  private lastFailureReason: ModelMetadataRefreshReason | undefined = undefined
  private readonly deps: Required<Omit<ModelMetadataServiceDeps, 'cacheFilePath'>> & { cacheFilePath?: string }
  // Main-local provider-source clocks. `providersFetchedAt` is the last
  // provider fetch certified under the current normalization semantics
  // (null = never certified / incomplete). It is set only from a persisted
  // timestamp carrying the current normalization revision, or by a
  // successful provider normalization in this session — so a non-null
  // value always truthfully pairs with the current revision on persist.
  // `providersLastAttemptAt` gates in-session retries after a failure.
  // Neither is part of the renderer-facing snapshot.
  private providersFetchedAt: number | null = null
  private providersLastAttemptAt: number | null = null
  // Main-local canonical failure clock (memory-only, never persisted):
  // gates automatic canonical retries after a failed attempt exactly like
  // the provider attempt clock, so focus/access cannot spin the network.
  private canonicalLastAttemptAt: number | null = null
  // Provider data fetched successfully while no canonical snapshot exists
  // yet (cold canonical failure); reused instead of refetching if fresh.
  private pendingProviders: Record<string, NormalizedProviderSource> | null = null
  // Effective-proxy recovery bookkeeping (Main-local): the proxy key whose
  // one post-proxy recovery chance has been consumed, plus a recovery
  // deferred until the pre-proxy in-flight round settles.
  private proxyRecoveryAppliedKey: string | null = null
  private pendingProxyRecoveryKey: string | null = null

  constructor(deps: ModelMetadataServiceDeps = {}) {
    this.deps = {
      fetchFn: deps.fetchFn ?? fetch,
      readCacheFile: deps.readCacheFile ?? defaultReadCacheFile,
      writeCacheFileAtomic: deps.writeCacheFileAtomic ?? defaultWriteCacheFileAtomic,
      now: deps.now ?? Date.now,
      maxBytes: deps.maxBytes ?? MODEL_METADATA_MAX_BYTES,
      broadcastSnapshotChanged: deps.broadcastSnapshotChanged ?? broadcastModelMetadataSnapshotChanged,
      ...(deps.cacheFilePath ? { cacheFilePath: deps.cacheFilePath } : {})
    }
  }

  private cacheFilePath(): string {
    return this.deps.cacheFilePath ?? path.join(getCacheDir(), MODEL_METADATA_CACHE_REL_PATH)
  }

  /** Synchronous in-memory read. Null when no last-known-good is loaded yet. */
  getSnapshot(): ModelMetadataSnapshot | null {
    return this.snapshot
  }

  /**
   * Reactive registry status for the models.dev enrichment surface.
   *
   * - `loading`: no snapshot yet and a disk read/fetch is still in progress
   *   (including before the first load completes).
   * - `ready`: a snapshot is available; a failed refresh stays ready.
   * - `unavailable`: no snapshot and the last read/fetch round completed
   *   with a sanitized failure reason. Never exposes raw responses or paths.
   */
  getStatus(): ModelMetadataStatus {
    return toModelMetadataStatus({
      snapshot: this.snapshot,
      inFlight: this.inFlight !== null || !this.diskLoaded,
      failureReason: this.lastFailureReason
    })
  }

  /**
   * Best-effort one-time disk load of the last-known-good envelope. Never
   * throws; a missing/corrupt cache simply leaves the memory snapshot empty.
   * v1 (api.json-shaped) caches are rejected by the v2 envelope literal.
   */
  async ensureLoaded(): Promise<ModelMetadataSnapshot | null> {
    if (this.snapshot || this.diskLoaded) return this.snapshot
    this.diskLoaded = true
    try {
      const raw = await this.deps.readCacheFile(this.cacheFilePath())
      let parsed: unknown = null
      try {
        parsed = JSON.parse(raw)
      } catch {
        logger.warn('model metadata cache is not valid JSON; ignoring')
        return null
      }
      const cached = parseModelMetadataCache(parsed)
      if (!cached) {
        logger.warn('model metadata cache failed validation; ignoring')
        return null
      }
      this.snapshot = cached.snapshot
      // Main-local provider success marker lives beside the snapshot in
      // the envelope (loose schema key; never part of the IPC snapshot).
      // Freshness is certified only by persisted evidence of a successful
      // provider normalization under the current semantics: the timestamp
      // must carry the current normalization revision. A bare timestamp
      // (including one an earlier iteration inferred from content and
      // re-persisted after a canonical-only refresh) certifies nothing, and
      // neither does the presence of serving records or mappings — records
      // normalized before `canonical_model_id` was preserved stay readable
      // as fallback/offline data while the provider source remains due, so
      // the next successful provider fetch self-repairs the cache.
      const envelopeRecord =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
      const marker = envelopeRecord?.['providersFetchedAt']
      const certified =
        typeof marker === 'number' &&
        Number.isFinite(marker) &&
        envelopeRecord?.['providersNormalizationRevision'] === MODEL_METADATA_PROVIDER_NORMALIZATION_REVISION
      // Completeness gates freshness: the certificate only counts when the
      // persisted provider data actually carries serving models, so an
      // incomplete (logo-only) catalog stays due even beside a stale
      // marker or a fresh canonical timestamp.
      this.providersFetchedAt = certified && providersHaveServingModels(cached.snapshot.providers) ? marker : null
      return this.snapshot
    } catch (error) {
      logger.debug('model metadata cache unavailable', error as Error)
      return null
    }
  }

  /**
   * Canonical source due check at `now`: due when there is no snapshot or
   * its last success is at least 24h old, unless a failed attempt in this
   * session is still inside the bounded retry window. `bypassRetryBackoff`
   * (post-proxy recovery only) skips the attempt gate but never freshness.
   */
  private canonicalDueAt(now: number, bypassRetryBackoff = false): boolean {
    if (this.snapshot && now - this.snapshot.fetchedAt < MODEL_METADATA_REFRESH_INTERVAL_MS) {
      return false
    }
    if (
      !bypassRetryBackoff &&
      this.canonicalLastAttemptAt !== null &&
      now - this.canonicalLastAttemptAt < MODEL_METADATA_CANONICAL_RETRY_INTERVAL_MS
    ) {
      return false
    }
    return true
  }

  /**
   * Provider-serving source due check at `now`: due when it never succeeded
   * (incomplete) or its last success is at least 24h old, unless a failed
   * attempt in this session is still inside the bounded retry window.
   * A complete-fresh provider source is never due.
   */
  private providersDueAt(now: number, bypassRetryBackoff = false): boolean {
    if (this.providersFetchedAt !== null && now - this.providersFetchedAt < MODEL_METADATA_REFRESH_INTERVAL_MS) {
      return false
    }
    if (
      !bypassRetryBackoff &&
      this.providersLastAttemptAt !== null &&
      now - this.providersLastAttemptAt < MODEL_METADATA_PROVIDER_RETRY_INTERVAL_MS
    ) {
      return false
    }
    return true
  }

  /**
   * True when either source is due for an automatic round: no snapshot (or
   * a stale canonical clock) with the canonical retry gate open, or the
   * provider-serving source incomplete/stale with its gate open (even when
   * the canonical timestamp is still fresh).
   */
  shouldRefresh(now: number = this.deps.now()): boolean {
    return this.canonicalDueAt(now) || this.providersDueAt(now)
  }

  /**
   * Startup hook: load last-known-good, then refresh in the background when
   * stale. Never throws and never blocks startup.
   */
  async init(): Promise<void> {
    try {
      await this.ensureLoaded()
    } catch {
      // ensureLoaded never throws; defensive only.
    }
    void this.refreshIfStale()
  }

  /**
   * Background-safe stale refresh: dedupes concurrent callers, swallows all
   * failures (logged, sanitized), and never rejects.
   */
  async refreshIfStale(): Promise<void> {
    // An active round is joinable even when shouldRefresh() is already
    // gated off (the provider attempt timestamp is recorded before its
    // fetch settles): refresh() checks inFlight before shouldRefresh(), so
    // waiting callers share that single round instead of settling early.
    if (!this.inFlight && !this.shouldRefresh()) return
    try {
      await this.refresh()
    } catch (error) {
      logger.warn('model metadata background refresh failed', error as Error)
    }
  }

  /**
   * Synchronous IPC-facing read: returns the loaded last-known-good
   * immediately and triggers a stale refresh in the background; when nothing
   * is loaded yet it returns null quickly while kicking off the load+refresh.
   * Never exposes raw responses or filesystem paths.
   */
  getSnapshotWithStaleRefresh(): ModelMetadataSnapshot | null {
    const snapshot = this.snapshot
    if (!snapshot && !this.diskLoaded) {
      void this.ensureLoaded().then(() => this.refreshIfStale())
      return null
    }
    void this.refreshIfStale()
    return snapshot
  }

  /**
   * Join the deduped stale refresh (if any) and return the resulting
   * last-known-good. Main owns the TTL and in-flight dedupe: a fresh cache
   * returns with zero fetches, an active round is always joined (even when
   * the provider retry gate already suppresses a new attempt), a stale
   * cache joins the single shared refresh, and a failure keeps the prior
   * snapshot. Never forces a network round.
   */
  async getSnapshotAfterStaleRefresh(): Promise<ModelMetadataSnapshot | null> {
    if (!this.snapshot && !this.diskLoaded) {
      await this.ensureLoaded()
    }
    await this.refreshIfStale()
    return this.snapshot
  }

  /**
   * Fetch, validate, normalize, and persist. Concurrent callers share one
   * in-flight refresh. Failure retains the prior memory/disk snapshot and
   * returns/logs a sanitized reason. `bypassRetryBackoff` is for the
   * one-time post-proxy recovery only: it skips the in-session attempt
   * gates while per-source freshness still decides what is fetched.
   */
  async refresh(options: { force?: boolean; bypassRetryBackoff?: boolean } = {}): Promise<ModelMetadataRefreshResult> {
    if (this.inFlight) return this.inFlight
    if (!options.force && !options.bypassRetryBackoff && !this.shouldRefresh()) {
      return { ok: true, fetchedAt: this.snapshot?.fetchedAt, reason: 'fresh-cache' }
    }
    this.inFlight = this.doRefresh(options.force === true, options.bypassRetryBackoff === true)
    try {
      return await this.inFlight
    } finally {
      this.inFlight = null
    }
  }

  /**
   * Post-proxy recovery, driven from Main after a successful proxy
   * configuration (`App_Proxy`); never throws. The boot fetch can begin
   * before the configured proxy is effective, so a legitimate
   * initial/effective proxy change earns exactly one recovery round for
   * sources that are due ignoring the retry backoff — including a stale
   * last-good catalog — while a healthy catalog refetches nothing and
   * repeating the same effective config cannot bypass the bounded retry.
   * If a pre-proxy round is still in flight, recovery is deferred until
   * it settles and then re-evaluated against the settled clocks.
   */
  async recoverAfterProxyApplied(proxyKey: string): Promise<void> {
    try {
      if (this.proxyRecoveryAppliedKey === proxyKey) return
      if (this.inFlight) {
        if (this.pendingProxyRecoveryKey !== proxyKey) {
          this.pendingProxyRecoveryKey = proxyKey
          const flight = this.inFlight
          const reopen = () => {
            if (this.pendingProxyRecoveryKey !== proxyKey) return
            this.pendingProxyRecoveryKey = null
            void this.recoverAfterProxyApplied(proxyKey)
          }
          void flight.then(reopen, reopen)
        }
        return
      }
      // Consume this effective config before any await so concurrent or
      // repeated notifications for the same key cannot earn another round.
      this.proxyRecoveryAppliedKey = proxyKey
      if (!this.diskLoaded) {
        await this.ensureLoaded()
      }
      if (this.inFlight) {
        // A round started after the proxy took effect (e.g. kicked off by
        // the load above) is already a post-proxy round: join, don't add.
        try {
          await this.inFlight
        } catch {
          // Settled failure is retained as last-good by the round itself.
        }
        return
      }
      const now = this.deps.now()
      if (!this.canonicalDueAt(now, true) && !this.providersDueAt(now, true)) return
      await this.refresh({ bypassRetryBackoff: true })
    } catch (error) {
      logger.warn('model metadata post-proxy recovery failed; keeping last-good snapshot', error as Error)
    }
  }

  private fail(reason: ModelMetadataRefreshResult['reason'], detail?: string): ModelMetadataRefreshResult {
    if (detail) {
      logger.warn(`model metadata refresh failed: ${reason}`, { reason, detail })
    } else {
      logger.warn(`model metadata refresh failed: ${reason}`)
    }
    if (reason && reason !== 'fresh-cache' && reason !== 'not-modified') {
      this.lastFailureReason = reason
    }
    return { ok: false, reason }
  }

  /**
   * Single bounded JSON fetch with sanitized failure reasons. Never throws;
   * the body is parsed but not normalized — callers validate the shape.
   */
  private async fetchJson(url: string, etag?: string): Promise<FetchJsonOutcome> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), MODEL_METADATA_FETCH_TIMEOUT_MS)
    let response: Response
    try {
      response = await this.deps.fetchFn(
        url,
        etag
          ? { headers: { Accept: 'application/json', 'If-None-Match': etag }, signal: controller.signal }
          : { headers: { Accept: 'application/json' }, signal: controller.signal }
      )
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      const reason = name === 'AbortError' ? 'timeout' : 'network-error'
      return { status: 'failure', reason }
    } finally {
      clearTimeout(timeout)
    }

    if (response.status === 304) {
      return { status: 'not-modified' }
    }

    if (!response.ok) {
      return { status: 'failure', reason: 'http-error', detail: `status ${response.status}` }
    }

    const contentType = response.headers?.get?.('content-type') ?? ''
    if (!contentType.toLowerCase().includes('json')) {
      return { status: 'failure', reason: 'unexpected-content-type' }
    }

    const contentLength = Number(response.headers?.get?.('content-length') ?? NaN)
    if (Number.isFinite(contentLength) && contentLength > this.deps.maxBytes) {
      return { status: 'failure', reason: 'response-too-large' }
    }

    let text: string
    try {
      text = await response.text()
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      return { status: 'failure', reason: name === 'AbortError' ? 'timeout' : 'network-error' }
    }
    // Enforced in UTF-8 bytes: multi-byte bodies can otherwise exceed the cap
    // while staying under it in JS string (UTF-16 unit) length.
    if (Buffer.byteLength(text, 'utf8') > this.deps.maxBytes) {
      return { status: 'failure', reason: 'response-too-large' }
    }

    try {
      const body: unknown = JSON.parse(text)
      const responseEtag = response.headers?.get?.('etag') ?? undefined
      return responseEtag !== undefined ? { status: 'ok', body, etag: responseEtag } : { status: 'ok', body }
    } catch {
      return { status: 'failure', reason: 'invalid-json' }
    }
  }

  private async doRefresh(force = false, bypassRetryBackoff = false): Promise<ModelMetadataRefreshResult> {
    const now = this.deps.now()
    const prior = this.snapshot
    // Per-source due decisions through the one shared scheduler: a fresh
    // source is not re-queried, an incomplete/stale source is due on its
    // own clock. `force` makes both due (manual refresh); the post-proxy
    // bypass only opens the attempt gates, never freshness.
    const canonicalDue = force || this.canonicalDueAt(now, bypassRetryBackoff)
    const providersDue = force || this.providersDueAt(now, bypassRetryBackoff)

    // --- Canonical source (models.json, ETag-revalidated as before) ---
    let canonicalModels = prior?.models
    let etag = prior?.etag
    let canonicalOk = !canonicalDue
    let notModified = false
    let canonicalFailure: { reason: ModelMetadataRefreshReason; detail?: string } | undefined
    if (canonicalDue) {
      this.canonicalLastAttemptAt = now
      const modelsOutcome = await this.fetchJson(MODEL_METADATA_ENDPOINT, etag)
      if (modelsOutcome.status === 'not-modified') {
        if (prior) {
          // ETag revalidated only the canonical clock (advanced below);
          // it says nothing about the provider source.
          canonicalOk = true
          notModified = true
        } else {
          canonicalFailure = { reason: 'http-error', detail: 'unexpected 304 without snapshot' }
        }
      } else if (modelsOutcome.status === 'failure') {
        canonicalFailure = { reason: modelsOutcome.reason, detail: modelsOutcome.detail }
      } else {
        const canonical = normalizeCanonicalModelsPayload(modelsOutcome.body)
        if (!canonical || Object.keys(canonical).length === 0) {
          // An empty canonical map carries no enrichment value; retaining
          // the prior last-known-good is safer than persisting emptiness.
          canonicalFailure = { reason: 'schema-mismatch' }
        } else {
          canonicalModels = canonical
          etag = modelsOutcome.etag
          canonicalOk = true
        }
      }
    }

    // --- Provider-serving source (api.json, unconditioned as before) ---
    // Attempted whenever due, independently of the canonical outcome, so a
    // canonical 304/failure cannot skip needed provider recovery and a
    // provider failure cannot discard a canonical success.
    let providers: Record<string, NormalizedProviderSource> = prior?.providers ?? this.pendingProviders ?? {}
    let providersOk = !providersDue
    if (providersDue) {
      this.providersLastAttemptAt = now
      const providersOutcome = await this.fetchJson(MODEL_METADATA_PROVIDER_SOURCES_ENDPOINT)
      if (providersOutcome.status === 'ok') {
        const normalized = normalizeProviderSourcesPayload(providersOutcome.body)
        if (normalized && providersHaveServingModels(normalized)) {
          providers = normalized
          providersOk = true
          this.providersFetchedAt = now
        } else if (normalized && !providersHaveServingModels(providers)) {
          // Logo-only progress (no prior serving data to lose): adopt it
          // as display data but never mark the catalog fresh.
          providers = normalized
          logger.warn('model metadata provider list has no serving models; retaining due state')
        } else {
          // Validation failed, or an incomplete payload would displace
          // complete last-good serving data: retain prior, marker untouched.
          logger.warn('model metadata provider list incomplete; retaining prior list')
        }
      } else if (providersOutcome.status === 'failure') {
        logger.warn(`model metadata provider list refresh failed: ${providersOutcome.reason}; retaining prior list`)
      }
      // 'not-modified' cannot occur for the unconditioned provider fetch;
      // treated as failure (retain prior, success marker untouched).
    }

    if (!canonicalOk) {
      const failure = canonicalFailure ?? { reason: 'schema-mismatch' as ModelMetadataRefreshReason }
      if (prior) {
        // Keep usable provider recovery even when canonical failed; the
        // canonical models/etag/fetchedAt stay exactly as they were.
        if (providersDue && providersOk) {
          this.snapshot = { ...prior, providers }
          this.pendingProviders = null
          await this.persistBestEffort()
          this.publishSnapshotChanged(prior, this.snapshot)
        }
        return this.fail(failure.reason, failure.detail)
      }
      // Cold: stash a successful provider fetch so the next round reuses
      // it while fresh instead of refetching it.
      if (providersDue && providersOk) this.pendingProviders = providers
      return this.fail(failure.reason, failure.detail)
    }

    // Canonical is fresh, revalidated (304), or newly fetched. Only a
    // canonical fetch/revalidation advances the canonical clock; a
    // provider-only recovery leaves `fetchedAt` untouched.
    const fetchedAt = canonicalDue || !prior ? now : prior.fetchedAt
    this.snapshot = {
      source: 'models.dev',
      fetchedAt,
      ...(etag !== undefined ? { etag } : {}),
      models: canonicalModels ?? {},
      providers
    }
    this.pendingProviders = null
    this.lastFailureReason = undefined
    await this.persistBestEffort()
    this.publishSnapshotChanged(prior, this.snapshot)
    logger.info('model metadata refreshed', { models: Object.keys(canonicalModels ?? {}).length })
    return notModified ? { ok: true, fetchedAt, notModified: true } : { ok: true, fetchedAt }
  }

  /**
   * Publish invalidation only when the usable catalog content replaced:
   * a newly fetched canonical map or provider-serving map (fresh object
   * identity from normalization) notifies even when the canonical
   * `fetchedAt` is unchanged (provider-only refresh); a 304-only revalidation
   * reuses both prior maps and publishes nothing, as does any failed round
   * (which never reaches here with replaced content).
   */
  private publishSnapshotChanged(prior: ModelMetadataSnapshot | null, next: ModelMetadataSnapshot | null): void {
    if (!next) return
    if (prior && prior.models === next.models && prior.providers === next.providers) return
    try {
      this.deps.broadcastSnapshotChanged()
    } catch (error) {
      logger.warn('model metadata snapshot-changed broadcast failed; renderers keep prior projection', error as Error)
    }
  }

  private async persistBestEffort(): Promise<void> {
    if (!this.snapshot) return
    try {
      const envelope = JSON.stringify({
        version: MODEL_METADATA_CACHE_VERSION,
        fetchedAt: this.snapshot.fetchedAt,
        ...(this.snapshot.etag ? { etag: this.snapshot.etag } : {}),
        // Main-local provider certificate (loose envelope keys, not part
        // of the snapshot/IPC contract): timestamp + normalization revision
        // are persisted together, and only together. While uncertified
        // (legacy data, provider failure, canonical-only refresh) both are
        // omitted, so no refresh path can mint a certificate it did not earn.
        ...(this.providersFetchedAt !== null
          ? {
              providersFetchedAt: this.providersFetchedAt,
              providersNormalizationRevision: MODEL_METADATA_PROVIDER_NORMALIZATION_REVISION
            }
          : {}),
        snapshot: this.snapshot
      })
      await this.deps.writeCacheFileAtomic(this.cacheFilePath(), envelope)
    } catch (error) {
      // Disk persistence is best-effort: memory stays authoritative for this
      // session and the next startup simply refetches.
      logger.warn('model metadata cache write failed; memory snapshot retained', error as Error)
    }
  }
}

export const modelMetadataService = new ModelMetadataService()

/**
 * Main house-style IPC registration (called from central src/main/ipc.ts).
 * `getSnapshot` returns last-known-good immediately and refreshes stale data
 * in the background; it can also join that deduped refresh when the caller
 * asks for the settled result. `refresh` forces a manual refresh; `getStatus`
 * returns the reactive loading/ready/unavailable status. All resolve sanitized
 * payloads only — never raw responses or filesystem paths.
 */
export function registerModelMetadataIpc(service: ModelMetadataService = modelMetadataService): void {
  ipcMain.handle(IpcChannel.ModelMetadata_GetSnapshot, (_, options?: unknown) => {
    const waitForStaleRefresh =
      typeof options === 'object' &&
      options !== null &&
      (options as { waitForStaleRefresh?: unknown }).waitForStaleRefresh === true
    return waitForStaleRefresh ? service.getSnapshotAfterStaleRefresh() : service.getSnapshotWithStaleRefresh()
  })
  ipcMain.handle(IpcChannel.ModelMetadata_Refresh, () => service.refresh({ force: true }))
  ipcMain.handle(IpcChannel.ModelMetadata_GetStatus, () => service.getStatus())
}

/**
 * Minimal app surface needed for focus wiring (the real Electron `app`
 * satisfies it structurally in src/main/index.ts).
 */
export interface ModelMetadataFocusAppLike {
  on(event: 'browser-window-focus', listener: () => void): unknown
  removeListener(event: 'browser-window-focus', listener: () => void): unknown
}

/**
 * Ordinary window focus is the only automatic re-check trigger besides
 * access/startup: every focus runs the single owner's `refreshIfStale`,
 * which dedupes in-flight rounds and respects freshness plus the bounded
 * per-source retry gates — healthy, in-flight, and backoff states issue
 * no duplicate network requests. Returns an unsubscribe for quit cleanup.
 */
export function registerModelMetadataFocusRefresh(
  service: ModelMetadataService,
  appLike: ModelMetadataFocusAppLike
): () => void {
  const listener = () => {
    void service.refreshIfStale()
  }
  appLike.on('browser-window-focus', listener)
  return () => {
    appLike.removeListener('browser-window-focus', listener)
  }
}
