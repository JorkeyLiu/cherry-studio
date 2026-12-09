import { IpcChannel } from '@shared/IpcChannel'
import {
  MODEL_METADATA_REFRESH_INTERVAL_MS,
  type ModelMetadataSnapshot,
  resolveDisplayCanonicalModel,
  resolveExplicitServingRecord
} from '@shared/modelMetadata'
import { ipcMain } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  MODEL_METADATA_PROVIDER_NORMALIZATION_REVISION,
  MODEL_METADATA_PROVIDER_RETRY_INTERVAL_MS,
  ModelMetadataService,
  registerModelMetadataFocusRefresh,
  registerModelMetadataIpc
} from '../ModelMetadataService'

const RAW_CANONICAL_FIXTURE = {
  'moonshotai/kimi-k3': {
    id: 'moonshotai/kimi-k3',
    name: 'Kimi K3',
    attachment: true,
    reasoning: true,
    tool_call: true,
    temperature: false,
    modalities: { input: ['text', 'image'], output: ['text'] },
    limit: { context: 1048576, output: 131072 }
  },
  'legacy-unknown': { id: 'legacy-unknown', name: 'Legacy' }
}

const RAW_PROVIDER_SOURCES_FIXTURE = {
  anthropic: { id: 'anthropic', name: 'Anthropic' },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    api: 'https://api.openai.com/v1',
    models: {
      'gpt-test': {
        id: 'gpt-test',
        name: 'GPT Test',
        modalities: { input: ['text'], output: ['text'] }
      }
    }
  }
}

// Raw api.json shape for the reported screenshot id: the serving record
// lives under the openrouter source with an explicit canonical mapping.
const RAW_API_WITH_FREE_ROW = {
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    api: 'https://openrouter.ai/api/v1',
    models: {
      'meta/muse-ember-1.1:free': {
        id: 'meta/muse-ember-1.1:free',
        name: 'Muse Ember 1.1 (free)',
        canonical_model_id: 'meta/muse-ember-1.1',
        modalities: { input: ['text', 'image'], output: ['text'] },
        cost: { input: 0, output: 0 }
      }
    }
  }
}

const SCREENSHOT_ID = 'openrouter/meta/muse-ember-1.1:free'

function mockResponse(overrides: {
  status?: number
  ok?: boolean
  headers?: Record<string, string>
  text?: string | (() => Promise<string>)
}): Response {
  const headers = overrides.headers ?? { 'content-type': 'application/json' }
  return {
    status: overrides.status ?? 200,
    ok: overrides.ok ?? true,
    headers: { get: (key: string) => headers[key.toLowerCase()] ?? null },
    text: async () => (typeof overrides.text === 'function' ? overrides.text() : (overrides.text ?? ''))
  } as unknown as Response
}

function makeService(overrides: ConstructorParameters<typeof ModelMetadataService>[0] = {}) {
  const fetchFn = vi.fn()
  const readCacheFile = vi.fn()
  const writeCacheFileAtomic = vi.fn()
  const service = new ModelMetadataService({
    fetchFn: fetchFn as unknown as typeof fetch,
    readCacheFile,
    writeCacheFileAtomic,
    cacheFilePath: '/cache/model-metadata/models-dev-models.json',
    now: () => 1_000_000,
    ...overrides
  })
  return { service, fetchFn, readCacheFile, writeCacheFileAtomic }
}

function diskEnvelope(snapshot: unknown, etag?: string) {
  return JSON.stringify({
    version: 4,
    fetchedAt: 500_000,
    ...(etag ? { etag } : {}),
    snapshot
  })
}

/** Envelope carrying a current provider-normalization certificate. */
function certifiedDiskEnvelope(snapshot: unknown, fetchedAt: number, providersFetchedAt: number) {
  return JSON.stringify({
    version: 4,
    fetchedAt,
    providersFetchedAt,
    providersNormalizationRevision: MODEL_METADATA_PROVIDER_NORMALIZATION_REVISION,
    snapshot
  })
}

function diskSnapshot() {
  return {
    source: 'models.dev',
    fetchedAt: 500_000,
    etag: '"v1"',
    models: {
      'moonshotai/kimi-k3': {
        id: 'moonshotai/kimi-k3',
        modalities: { input: ['text'], output: ['text'] }
      }
    },
    providers: {
      anthropic: { api: '', name: 'Anthropic' }
    }
  }
}

/** Legacy warm cache: canonical present, providers logo-only (no serving models). */
function incompleteDiskSnapshot(fetchedAt: number) {
  return {
    source: 'models.dev',
    fetchedAt,
    etag: '"v1"',
    models: {
      'meta/muse-ember-1.1': {
        id: 'meta/muse-ember-1.1',
        name: 'Muse Ember 1.1',
        modalities: { input: ['text'], output: ['text'] }
      },
      'moonshotai/kimi-k3': {
        id: 'moonshotai/kimi-k3',
        modalities: { input: ['text'], output: ['text'] }
      }
    },
    providers: {
      openrouter: { api: 'https://openrouter.ai/api/v1', name: 'OpenRouter' }
    }
  }
}

/** Complete warm cache: at least one provider carries serving models. */
function completeDiskSnapshot(fetchedAt: number) {
  return {
    ...incompleteDiskSnapshot(fetchedAt),
    providers: {
      openrouter: {
        api: 'https://openrouter.ai/api/v1',
        name: 'OpenRouter',
        models: {
          'meta/muse-ember-1.1:free': {
            id: 'meta/muse-ember-1.1:free',
            name: 'Muse Ember 1.1 (free)',
            canonicalModelId: 'meta/muse-ember-1.1'
          }
        }
      }
    }
  }
}

/**
 * Pre-change v4 warm cache in real normalized legacy shape: full provider
 * serving data as the old normalizer persisted it (it dropped
 * `canonical_model_id`), full serving record for the screenshot id, but no
 * provider success marker beside the snapshot.
 */
function preChangeV4DiskSnapshot(fetchedAt: number) {
  return {
    ...incompleteDiskSnapshot(fetchedAt),
    models: {
      ...incompleteDiskSnapshot(fetchedAt).models,
      'deepseek/deepseek-v4.1-flash': {
        id: 'deepseek/deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        modalities: { input: ['text'], output: ['text'] }
      }
    },
    providers: {
      openrouter: {
        api: 'https://openrouter.ai/api/v1',
        name: 'OpenRouter',
        models: {
          'meta/muse-ember-1.1:free': {
            id: 'meta/muse-ember-1.1:free',
            name: 'Muse Ember 1.1 (free)',
            modalities: { input: ['text', 'image'], output: ['text'] },
            cost: { input: 0, output: 0 }
          }
        }
      }
    }
  }
}

function expectScreenshotResolves(snapshot: ModelMetadataSnapshot | null) {
  const resolution = resolveDisplayCanonicalModel(SCREENSHOT_ID, snapshot)
  expect(resolution).toMatchObject({
    canonicalId: 'meta/muse-ember-1.1',
    matchKind: 'explicit-canonical-model-id',
    confirmed: true
  })
  const record = resolveExplicitServingRecord(resolution, snapshot)
  expect(record?.servingKey).toBe('meta/muse-ember-1.1:free')
  expect(record?.lab).toBe('openrouter')
}

function mockBothSuccess(fetchFn: ReturnType<typeof vi.fn>, etag?: string) {
  fetchFn.mockImplementation((url: string) =>
    Promise.resolve(
      mockResponse({
        headers: etag ? { 'content-type': 'application/json', etag } : { 'content-type': 'application/json' },
        text:
          String(url).endsWith('/models.json') || String(url).includes('models.json')
            ? JSON.stringify(RAW_CANONICAL_FIXTURE)
            : JSON.stringify(RAW_PROVIDER_SOURCES_FIXTURE)
      })
    )
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('ModelMetadataService refresh', () => {
  it('fetches canonical models.json + provider list and persists the v4 envelope', async () => {
    const { service, fetchFn, writeCacheFileAtomic } = makeService()
    mockBothSuccess(fetchFn)

    const result = await service.refresh({ force: true })

    expect(result).toEqual({ ok: true, fetchedAt: 1_000_000 })
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(String(fetchFn.mock.calls[0][0])).toContain('models.json')
    const snapshot = service.getSnapshot()!
    // Canonical model facts: validated booleans, no proxy-only fields.
    expect(snapshot.models['moonshotai/kimi-k3']).toMatchObject({
      id: 'moonshotai/kimi-k3',
      attachment: true,
      toolCall: true,
      reasoning: true,
      temperature: false,
      modalities: { input: ['text', 'image'], output: ['text'] },
      limits: { context: 1048576, output: 131072 }
    })
    expect('pricing' in snapshot.models['moonshotai/kimi-k3']).toBe(false)
    // absent optional fields stay unknown, not false
    const legacy = snapshot.models['legacy-unknown']
    expect(legacy.attachment).toBeUndefined()
    expect(legacy.toolCall).toBeUndefined()
    expect(legacy.reasoning).toBeUndefined()
    // Provider sources carry api + name plus normalized serving models.
    expect(snapshot.providers).toEqual({
      anthropic: { api: '', name: 'Anthropic' },
      openai: {
        api: 'https://api.openai.com/v1',
        name: 'OpenAI',
        models: {
          'gpt-test': {
            id: 'gpt-test',
            name: 'GPT Test',
            modalities: { input: ['text'], output: ['text'] }
          }
        }
      }
    })

    expect(writeCacheFileAtomic).toHaveBeenCalledTimes(1)
    const [filePath, data] = writeCacheFileAtomic.mock.calls[0]
    expect(filePath).toBe('/cache/model-metadata/models-dev-models.json')
    const envelope = JSON.parse(data)
    expect(envelope.version).toBe(4)
    expect(envelope.snapshot.source).toBe('models.dev')
    expect(envelope.snapshot.models['moonshotai/kimi-k3'].id).toBe('moonshotai/kimi-k3')
  })

  it('retains last-known-good memory/disk snapshot when the canonical fetch fails', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot()))
    await service.ensureLoaded()
    expect(service.getSnapshot()?.models['moonshotai/kimi-k3']).toBeDefined()

    fetchFn.mockRejectedValue(new Error('boom'))
    const result = await service.refresh({ force: true })

    expect(result.ok).toBe(false)
    expect(result.reason).toBe('network-error')
    // prior snapshot retained in memory
    expect(service.getSnapshot()?.models['moonshotai/kimi-k3']).toBeDefined()
  })

  it('keeps the prior provider list when the provider-list fetch fails (models still succeed)', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot()))
    await service.ensureLoaded()

    fetchFn.mockImplementation((url: string) => {
      if (String(url).includes('models.json')) {
        return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_CANONICAL_FIXTURE) }))
      }
      return Promise.reject(new Error('provider list down'))
    })
    const result = await service.refresh({ force: true })

    // Canonical model facts succeed; the prior provider list is retained.
    expect(result).toEqual({ ok: true, fetchedAt: 1_000_000 })
    expect(service.getSnapshot()?.models['moonshotai/kimi-k3']).toBeDefined()
    expect(service.getSnapshot()?.providers).toEqual({ anthropic: { api: '', name: 'Anthropic' } })
  })

  it('rejects oversize responses via content-length and via body size', async () => {
    const { service, fetchFn } = makeService()
    fetchFn.mockResolvedValue(
      mockResponse({ headers: { 'content-type': 'application/json', 'content-length': '999999999' }, text: '{}' })
    )
    expect((await service.refresh({ force: true })).reason).toBe('response-too-large')
    expect(service.getSnapshot()).toBeNull()

    fetchFn.mockResolvedValue(mockResponse({ text: 'x'.repeat(11 * 1024 * 1024) }))
    expect((await service.refresh({ force: true })).reason).toBe('response-too-large')
  })

  it('enforces the body cap in UTF-8 bytes, not JS string length', async () => {
    const { service, fetchFn } = makeService({ maxBytes: 10 })
    // 6 chars but 12 UTF-8 bytes: string length passes, byte length must fail
    fetchFn.mockResolvedValue(mockResponse({ text: 'é'.repeat(6) }))
    expect((await service.refresh({ force: true })).reason).toBe('response-too-large')
    expect(service.getSnapshot()).toBeNull()

    // an ASCII body within the byte cap proceeds to JSON parsing
    fetchFn.mockResolvedValue(mockResponse({ text: '[]' }))
    expect((await service.refresh({ force: true })).reason).toBe('schema-mismatch')
  })

  it('rejects unexpected content-type, http errors, invalid json, and schema mismatch', async () => {
    const { service, fetchFn } = makeService()

    fetchFn.mockResolvedValue(mockResponse({ headers: { 'content-type': 'text/html' }, text: '<html>' }))
    expect((await service.refresh({ force: true })).reason).toBe('unexpected-content-type')

    fetchFn.mockResolvedValue(mockResponse({ status: 500, ok: false, text: 'err' }))
    expect((await service.refresh({ force: true })).reason).toBe('http-error')

    fetchFn.mockResolvedValue(mockResponse({ text: 'not json{' }))
    expect((await service.refresh({ force: true })).reason).toBe('invalid-json')

    // valid JSON but no usable canonical models: retain prior (null) instead of persisting emptiness
    fetchFn.mockResolvedValue(mockResponse({ text: JSON.stringify({}) }))
    expect((await service.refresh({ force: true })).reason).toBe('schema-mismatch')
    expect(service.getSnapshot()).toBeNull()
  })

  it('keeps memory snapshot when the atomic cache write fails', async () => {
    const { service, fetchFn, writeCacheFileAtomic } = makeService()
    mockBothSuccess(fetchFn)
    writeCacheFileAtomic.mockRejectedValue(new Error('disk full'))

    const result = await service.refresh({ force: true })
    expect(result.ok).toBe(true)
    expect(service.getSnapshot()).not.toBeNull()
  })

  it('honors ETag 304 by advancing staleness without replacing the snapshot', async () => {
    const { service, fetchFn, readCacheFile, writeCacheFileAtomic } = makeService()
    readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot(), '"v1"'))
    await service.ensureLoaded()
    const before = service.getSnapshot()!

    fetchFn.mockResolvedValue(mockResponse({ status: 304, ok: false, text: '' }))
    const result = await service.refresh({ force: true })
    expect(result).toEqual({ ok: true, fetchedAt: 1_000_000, notModified: true })
    // revalidation sent the stored ETag on the canonical fetch
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ headers: { 'If-None-Match': '"v1"' } })
    expect(service.getSnapshot()?.models).toEqual(before.models)
    expect(service.getSnapshot()?.fetchedAt).toBe(1_000_000)
    expect(writeCacheFileAtomic).toHaveBeenCalledTimes(1)
  })

  it('skips refresh within 24h unless forced', async () => {
    const { service, fetchFn } = makeService()
    mockBothSuccess(fetchFn)
    await service.refresh({ force: true })
    expect(fetchFn).toHaveBeenCalledTimes(2)

    const fresh = await service.refresh()
    expect(fresh).toEqual({ ok: true, fetchedAt: 1_000_000, reason: 'fresh-cache' })
    expect(fetchFn).toHaveBeenCalledTimes(2)

    await service.refresh({ force: true })
    expect(fetchFn).toHaveBeenCalledTimes(4)
  })

  it('treats snapshots older than 24h as stale', () => {
    const { service } = makeService({ now: () => 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1 })
    expect(service.shouldRefresh()).toBe(true)
  })
})

describe('ModelMetadataService loading semantics', () => {
  it('loads last-known-good from disk once; corrupt cache stays empty without throwing', async () => {
    const { service, readCacheFile } = makeService()
    readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot()))
    await service.ensureLoaded()
    await service.ensureLoaded()
    expect(readCacheFile).toHaveBeenCalledTimes(1)
    expect(service.getSnapshot()?.source).toBe('models.dev')

    const broken = makeService()
    broken.readCacheFile.mockResolvedValue('{{{not json')
    await expect(broken.service.ensureLoaded()).resolves.toBeNull()
    expect(broken.service.getSnapshot()).toBeNull()
  })

  it('rejects cache envelopes with a non-current version (v1/v2/v3 caches)', async () => {
    const { service, readCacheFile } = makeService()
    readCacheFile.mockResolvedValue(JSON.stringify({ version: 1, fetchedAt: 1, snapshot: diskSnapshot() }))
    await expect(service.ensureLoaded()).resolves.toBeNull()
    expect(service.getSnapshot()).toBeNull()
    const { service: service2, readCacheFile: readCacheFile2 } = makeService()
    readCacheFile2.mockResolvedValue(JSON.stringify({ version: 2, fetchedAt: 1, snapshot: diskSnapshot() }))
    await expect(service2.ensureLoaded()).resolves.toBeNull()
    expect(service2.getSnapshot()).toBeNull()
    const { service: service3, readCacheFile: readCacheFile3 } = makeService()
    readCacheFile3.mockResolvedValue(JSON.stringify({ version: 3, fetchedAt: 1, snapshot: diskSnapshot() }))
    await expect(service3.ensureLoaded()).resolves.toBeNull()
    expect(service3.getSnapshot()).toBeNull()
  })

  it('getSnapshotWithStaleRefresh returns memory immediately and refreshes stale data in background', async () => {
    // seeded snapshot is stale (now is past fetchedAt + 24h)
    const stale = makeService({ now: () => 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1 })
    stale.readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot()))
    mockBothSuccess(stale.fetchFn)
    await stale.service.ensureLoaded()

    const immediate = stale.service.getSnapshotWithStaleRefresh()
    expect(immediate?.models['moonshotai/kimi-k3']).toBeDefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stale.fetchFn).toHaveBeenCalled()
  })

  it('getSnapshotAfterStaleRefresh returns a fresh cache without any fetch', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    // Complete-fresh cache: canonical fresh AND provider source certified.
    readCacheFile.mockResolvedValue(certifiedDiskEnvelope(completeDiskSnapshot(1_000_000), 1_000_000, 900_000))
    await service.ensureLoaded()

    await expect(service.getSnapshotAfterStaleRefresh()).resolves.toBe(service.getSnapshot())
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('joins one deduped stale refresh and returns the settled snapshot', async () => {
    let releaseFetch!: () => void
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const stale = makeService({ now: () => 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1 })
    stale.readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot()))
    await stale.service.ensureLoaded()
    stale.fetchFn.mockImplementation((url: string) =>
      fetchGate.then(() =>
        mockResponse({
          text: String(url).includes('models.json')
            ? JSON.stringify({
                ...RAW_CANONICAL_FIXTURE,
                'meta/muse-ember-1.1': {
                  id: 'meta/muse-ember-1.1',
                  name: 'Muse Ember 1.1',
                  modalities: { input: ['text'], output: ['text'] }
                }
              })
            : JSON.stringify({
                ...RAW_PROVIDER_SOURCES_FIXTURE,
                openrouter: { id: 'openrouter', name: 'OpenRouter' }
              })
        })
      )
    )

    const first = stale.service.getSnapshotAfterStaleRefresh()
    const second = stale.service.getSnapshotAfterStaleRefresh()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Both join callers share one in-flight refresh: only the canonical fetch
    // has started while the first response is still deferred.
    expect(stale.fetchFn).toHaveBeenCalledTimes(1)

    releaseFetch()
    const [one, two] = await Promise.all([first, second])
    expect(one?.models['meta/muse-ember-1.1']).toBeDefined()
    expect(one?.providers.openrouter?.name).toBe('OpenRouter')
    expect(two).toBe(one)
    expect(stale.fetchFn).toHaveBeenCalledTimes(2)
  })

  it('keeps the cached snapshot ready when a joined stale refresh fails', async () => {
    const stale = makeService({ now: () => 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1 })
    stale.readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot()))
    await stale.service.ensureLoaded()
    const cached = stale.service.getSnapshot()
    stale.fetchFn.mockRejectedValue(new Error('offline'))

    await expect(stale.service.getSnapshotAfterStaleRefresh()).resolves.toBe(cached)
    expect(stale.service.getSnapshot()).toBe(cached)
    expect(stale.service.getStatus()).toEqual({ kind: 'ready', snapshot: cached })
  })

  it('returns null quickly when nothing is loaded and kicks off load+refresh', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot()))
    mockBothSuccess(fetchFn)

    expect(service.getSnapshotWithStaleRefresh()).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 10))
    // disk loaded in background; snapshot available without blocking the caller
    expect(service.getSnapshot()).not.toBeNull()
  })
})

describe('ModelMetadataService status machine', () => {
  it('is loading before the first load completes', () => {
    const { service } = makeService()
    expect(service.getStatus()).toEqual({ kind: 'loading', snapshot: null })
  })

  it('converges loading -> ready on the first success without a restart', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockRejectedValue(new Error('no cache'))
    await service.ensureLoaded()
    expect(service.getStatus().kind).toBe('loading')

    mockBothSuccess(fetchFn)
    await service.refresh({ force: true })
    const ready = service.getStatus()
    expect(ready.kind).toBe('ready')
    expect(ready.snapshot?.source).toBe('models.dev')
    expect(ready.snapshot?.models['moonshotai/kimi-k3']).toBeDefined()
    expect(ready.reason).toBeUndefined()
  })

  it('converges loading -> unavailable on a completed failure without a snapshot', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockRejectedValue(new Error('no cache'))
    await service.ensureLoaded()
    expect(service.getStatus().kind).toBe('loading')

    fetchFn.mockRejectedValue(new Error('boom'))
    await service.refresh({ force: true })
    expect(service.getStatus()).toEqual({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
  })

  it('is ready after a successful refresh and stays ready across a later failure', async () => {
    const { service, fetchFn } = makeService()
    mockBothSuccess(fetchFn)
    await service.refresh({ force: true })
    const ready = service.getStatus()
    expect(ready.kind).toBe('ready')
    expect(ready.snapshot?.source).toBe('models.dev')
    expect(ready.reason).toBeUndefined()

    fetchFn.mockRejectedValue(new Error('boom'))
    const failed = await service.refresh({ force: true })
    expect(failed.ok).toBe(false)
    // the failed refresh retains last-known-good: still ready, no reason leak
    const stillReady = service.getStatus()
    expect(stillReady.kind).toBe('ready')
    expect(stillReady.snapshot?.source).toBe('models.dev')
    expect(stillReady.reason).toBeUndefined()
  })

  it('is unavailable with a sanitized reason when the round completes without a snapshot', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockRejectedValue(new Error('no cache'))
    await service.ensureLoaded()
    fetchFn.mockRejectedValue(new Error('boom'))
    await service.refresh({ force: true })
    expect(service.getStatus()).toEqual({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
  })

  it('recovers from unavailable to ready on the next success', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockRejectedValue(new Error('no cache'))
    await service.ensureLoaded()
    fetchFn.mockRejectedValue(new Error('boom'))
    await service.refresh({ force: true })
    expect(service.getStatus().kind).toBe('unavailable')

    mockBothSuccess(fetchFn)
    await service.refresh({ force: true })
    const recovered = service.getStatus()
    expect(recovered.kind).toBe('ready')
    expect(recovered.snapshot).not.toBeNull()
    expect(recovered.reason).toBeUndefined()
  })
})

describe('ModelMetadataService per-source freshness', () => {
  it('recovers the exact screenshot id on a canonical 304 for a legacy incomplete cache', async () => {
    const now = 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1
    const { service, fetchFn, readCacheFile, writeCacheFileAtomic } = makeService({ now: () => now })
    readCacheFile.mockResolvedValue(diskEnvelope(incompleteDiskSnapshot(500_000)))
    await service.ensureLoaded()
    expect(resolveDisplayCanonicalModel(SCREENSHOT_ID, service.getSnapshot())).toBeUndefined()

    fetchFn.mockImplementation((url: string) => {
      if (String(url).includes('models.json')) {
        return Promise.resolve(mockResponse({ status: 304, ok: false, text: '' }))
      }
      return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_API_WITH_FREE_ROW) }))
    })

    const snapshot = await service.getSnapshotAfterStaleRefresh()

    // Canonical revalidation first (stored ETag), then the due provider fetch.
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(String(fetchFn.mock.calls[0][0])).toContain('models.json')
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ headers: { 'If-None-Match': '"v1"' } })
    expect(String(fetchFn.mock.calls[1][0])).toContain('api.json')
    expect(snapshot?.fetchedAt).toBe(now)
    expect(snapshot?.providers.openrouter?.models?.['meta/muse-ember-1.1:free']).toMatchObject({
      canonicalModelId: 'meta/muse-ember-1.1'
    })
    expectScreenshotResolves(snapshot)
    // Main-local provider success marker persisted beside the snapshot.
    const envelope = JSON.parse(writeCacheFileAtomic.mock.calls.at(-1)![1])
    expect(envelope.providersFetchedAt).toBe(now)
    expect(envelope.providersNormalizationRevision).toBe(MODEL_METADATA_PROVIDER_NORMALIZATION_REVISION)
    expect(envelope.snapshot.providersFetchedAt).toBeUndefined()
    expect(envelope.snapshot.providersNormalizationRevision).toBeUndefined()
  })

  it('recovers a warm incomplete cache on join even when the canonical timestamp is fresh', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockResolvedValue(diskEnvelope(incompleteDiskSnapshot(1_000_000)))
    await service.ensureLoaded()
    expect(service.shouldRefresh()).toBe(true)

    fetchFn.mockImplementation((url: string) => {
      expect(String(url)).toContain('api.json')
      return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_API_WITH_FREE_ROW) }))
    })

    const snapshot = await service.getSnapshotAfterStaleRefresh()

    // Provider-only recovery: canonical is fresh, so models.json is not queried.
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(snapshot?.fetchedAt).toBe(1_000_000)
    expectScreenshotResolves(snapshot)
    // Now complete-fresh: a further join queries neither source.
    await service.getSnapshotAfterStaleRefresh()
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('keeps canonical success when the provider fetch fails, then retries only the provider source after the bounded interval', async () => {
    let now = 1_000_000
    const { service, fetchFn, readCacheFile } = makeService({ now: () => now })
    readCacheFile.mockResolvedValue(diskEnvelope(incompleteDiskSnapshot(500_000)))
    await service.ensureLoaded()

    fetchFn.mockImplementation((url: string) => {
      if (String(url).includes('models.json')) {
        return Promise.resolve(
          mockResponse({
            headers: { 'content-type': 'application/json', etag: '"v2"' },
            text: JSON.stringify(RAW_CANONICAL_FIXTURE)
          })
        )
      }
      return Promise.reject(new Error('api down'))
    })

    const result = await service.refresh({ force: true })
    expect(result).toEqual({ ok: true, fetchedAt: 1_000_000 })
    // Canonical success kept; prior provider data retained, not marked fresh.
    expect(service.getSnapshot()?.models['moonshotai/kimi-k3']).toBeDefined()
    expect(service.getSnapshot()?.providers.openrouter?.models).toBeUndefined()
    expect(fetchFn).toHaveBeenCalledTimes(2)

    // Immediate re-join: bounded retry gate, no new network round.
    await service.getSnapshotAfterStaleRefresh()
    expect(fetchFn).toHaveBeenCalledTimes(2)

    // After the retry interval the provider source alone is retried and recovers.
    now += MODEL_METADATA_PROVIDER_RETRY_INTERVAL_MS + 1
    fetchFn.mockImplementation((url: string) => {
      if (String(url).includes('models.json')) {
        return Promise.resolve(mockResponse({ status: 304, ok: false, text: '' }))
      }
      return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_API_WITH_FREE_ROW) }))
    })
    const recovered = await service.getSnapshotAfterStaleRefresh()
    // Canonical still fresh (1h < 24h): only the provider source is retried.
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(recovered?.providers.openrouter?.models?.['meta/muse-ember-1.1:free']).toBeDefined()
  })

  it('keeps usable provider recovery when the canonical fetch fails on a warm cache', async () => {
    const now = 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1
    const { service, fetchFn, readCacheFile } = makeService({ now: () => now })
    readCacheFile.mockResolvedValue(diskEnvelope(incompleteDiskSnapshot(500_000)))
    await service.ensureLoaded()

    fetchFn.mockImplementation((url: string) => {
      if (String(url).includes('models.json')) return Promise.reject(new Error('canonical down'))
      return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_API_WITH_FREE_ROW) }))
    })

    const snapshot = await service.getSnapshotAfterStaleRefresh()

    // Canonical last-good retained with its original clock; provider data recovered.
    expect(snapshot?.fetchedAt).toBe(500_000)
    expect(snapshot?.etag).toBe('"v1"')
    expect(snapshot?.models['meta/muse-ember-1.1']).toBeDefined()
    expect(snapshot?.providers.openrouter?.models?.['meta/muse-ember-1.1:free']).toBeDefined()
    expectScreenshotResolves(snapshot)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(service.getStatus().kind).toBe('ready')
  })

  it('skips both sources for a complete-fresh cache and respects the persisted certificate across reload', async () => {
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockResolvedValue(certifiedDiskEnvelope(completeDiskSnapshot(1_000_000), 1_000_000, 900_000))
    await service.ensureLoaded()

    await expect(service.getSnapshotAfterStaleRefresh()).resolves.toBe(service.getSnapshot())
    expect(fetchFn).not.toHaveBeenCalled()
    expect(service.shouldRefresh()).toBe(false)
    expectScreenshotResolves(service.getSnapshot())

    // Persisted certificate: a reloaded service over the recovered envelope
    // also skips both sources while fresh.
    const recovered = makeService()
    recovered.fetchFn.mockImplementation(() => Promise.reject(new Error('should not fetch')))
    recovered.readCacheFile.mockResolvedValue(
      certifiedDiskEnvelope(completeDiskSnapshot(1_000_000), 1_000_000, 900_000)
    )
    await recovered.service.ensureLoaded()
    await recovered.service.getSnapshotAfterStaleRefresh()
    expect(recovered.fetchFn).not.toHaveBeenCalled()

    // A certificate beside an incomplete (logo-only) catalog does not
    // count as fresh: completeness gates the certificate.
    const incomplete = makeService()
    incomplete.readCacheFile.mockResolvedValue(
      certifiedDiskEnvelope(incompleteDiskSnapshot(1_000_000), 1_000_000, 900_000)
    )
    await incomplete.service.ensureLoaded()
    expect(incomplete.service.shouldRefresh()).toBe(true)
  })
  it('does not let a canonical 304 mark a failed provider refresh fresh, then recovers on retry', async () => {
    let now = 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1
    const { service, fetchFn, readCacheFile, writeCacheFileAtomic } = makeService({ now: () => now })
    readCacheFile.mockResolvedValue(diskEnvelope(incompleteDiskSnapshot(500_000)))
    await service.ensureLoaded()

    fetchFn.mockImplementation((url: string) => {
      if (String(url).includes('models.json')) {
        return Promise.resolve(mockResponse({ status: 304, ok: false, text: '' }))
      }
      return Promise.reject(new Error('api down'))
    })

    const snapshot = await service.getSnapshotAfterStaleRefresh()

    // 304 advances only the canonical clock; prior provider data is kept
    // and no fresh provider marker is persisted.
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(snapshot?.fetchedAt).toBe(now)
    expect(snapshot?.etag).toBe('"v1"')
    expect(snapshot?.providers.openrouter?.models).toBeUndefined()
    const envelope = JSON.parse(writeCacheFileAtomic.mock.calls.at(-1)![1])
    expect(envelope.providersFetchedAt).toBeUndefined()
    expect(envelope.providersNormalizationRevision).toBeUndefined()

    // Bounded retry gate: an immediate join does not re-query either source.
    await service.getSnapshotAfterStaleRefresh()
    expect(fetchFn).toHaveBeenCalledTimes(2)

    now += MODEL_METADATA_PROVIDER_RETRY_INTERVAL_MS + 1
    fetchFn.mockImplementation((url: string) => {
      expect(String(url)).toContain('api.json')
      return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_API_WITH_FREE_ROW) }))
    })
    const recovered = await service.getSnapshotAfterStaleRefresh()
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expectScreenshotResolves(recovered)
  })

  it('repairs a fresh-in-clock pre-change v4 cache (full serving data, mapping dropped) on join', async () => {
    const { service, fetchFn, readCacheFile, writeCacheFileAtomic } = makeService({ now: () => 1_000_000 })
    readCacheFile.mockResolvedValue(diskEnvelope(preChangeV4DiskSnapshot(900_000)))
    await service.ensureLoaded()

    // Legacy cache stays readable as fallback, but its provider source is
    // due despite the fresh canonical clock: presence of serving records
    // (and the absence of any mapping) certifies nothing.
    expect(service.getSnapshot()?.providers.openrouter?.models?.['meta/muse-ember-1.1:free']).toMatchObject({
      cost: { input: 0, output: 0 }
    })
    expect(resolveDisplayCanonicalModel(SCREENSHOT_ID, service.getSnapshot())).toBeUndefined()
    expect(service.shouldRefresh()).toBe(true)

    fetchFn.mockImplementation((url: string) => {
      expect(String(url)).toContain('api.json')
      return Promise.resolve(
        mockResponse({
          text: JSON.stringify({
            ...RAW_API_WITH_FREE_ROW,
            meta: {
              id: 'meta',
              name: 'Meta',
              api: 'https://meta.example/v1',
              models: {
                'deepseek-v4.1-flash': {
                  id: 'deepseek-v4.1-flash',
                  name: 'DeepSeek V4.1 Flash',
                  cost: { input: 5, output: 5 }
                }
              }
            }
          })
        })
      )
    })

    const snapshot = await service.getSnapshotAfterStaleRefresh()

    // Provider-only repair: canonical stays fresh and untouched; the exact
    // explicit record (free price) is honored at the display boundary.
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(snapshot?.fetchedAt).toBe(900_000)
    expectScreenshotResolves(snapshot)
    const resolution = resolveDisplayCanonicalModel(SCREENSHOT_ID, snapshot)
    expect(resolveExplicitServingRecord(resolution, snapshot)?.entry.cost).toEqual({ input: 0, output: 0 })
    // The unconfirmed eco suffix candidate is unchanged by the repair.
    expect(resolveDisplayCanonicalModel('deepseek-v4.1-flash-eco', snapshot)).toMatchObject({
      canonicalId: 'deepseek/deepseek-v4.1-flash',
      matchKind: 'candidate-suffix-stripped',
      confirmed: false
    })

    // Successful current normalization persists an explicit certificate
    // beside the snapshot (never inside it).
    const envelope = JSON.parse(writeCacheFileAtomic.mock.calls.at(-1)![1])
    expect(envelope.providersFetchedAt).toBe(1_000_000)
    expect(envelope.providersNormalizationRevision).toBe(1)
    expect(envelope.snapshot.providersFetchedAt).toBeUndefined()

    // Successfully upgraded current cache stays quiet: further joins and a
    // reload over the upgraded envelope refetch neither source.
    await service.getSnapshotAfterStaleRefresh()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const reloaded = makeService({ now: () => 1_000_000 })
    reloaded.readCacheFile.mockResolvedValue(writeCacheFileAtomic.mock.calls.at(-1)![1])
    await reloaded.service.ensureLoaded()
    expect(reloaded.service.shouldRefresh()).toBe(false)
    await reloaded.service.getSnapshotAfterStaleRefresh()
    expect(reloaded.fetchFn).not.toHaveBeenCalled()
  })

  it('joins the startup provider-only repair while its fetch is pending despite the retry gate', async () => {
    const { service, fetchFn, readCacheFile, writeCacheFileAtomic } = makeService({ now: () => 1_000_000 })
    readCacheFile.mockResolvedValue(diskEnvelope(preChangeV4DiskSnapshot(900_000)))

    let releaseProvider!: () => void
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve
    })
    fetchFn.mockImplementation((url: string) => {
      expect(String(url)).toContain('api.json')
      return providerGate.then(() => mockResponse({ text: JSON.stringify(RAW_API_WITH_FREE_ROW) }))
    })

    // Startup starts the provider-only repair in the background. By the
    // time the fetch is pending the attempt timestamp is already recorded:
    // with a fresh canonical clock shouldRefresh() is gated off, yet the
    // round is in flight and a waiting caller must join it, not settle on
    // the legacy snapshot.
    await service.init()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(resolveDisplayCanonicalModel(SCREENSHOT_ID, service.getSnapshot())).toBeUndefined()

    // Warm non-waiting read stays immediate and returns the legacy data.
    const immediate = service.getSnapshotWithStaleRefresh()
    expect(immediate?.fetchedAt).toBe(900_000)
    expect(resolveDisplayCanonicalModel(SCREENSHOT_ID, immediate)).toBeUndefined()

    let settled = false
    const joined = service.getSnapshotAfterStaleRefresh().then((snapshot) => {
      settled = true
      return snapshot
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    releaseProvider()
    const snapshot = await joined

    // The single shared fetch settles both startup and the waiting join:
    // exact mapping + free price, canonical clock untouched, no duplicate.
    expect(snapshot?.fetchedAt).toBe(900_000)
    expectScreenshotResolves(snapshot)
    const resolution = resolveDisplayCanonicalModel(SCREENSHOT_ID, snapshot)
    expect(resolveExplicitServingRecord(resolution, snapshot)?.entry.cost).toEqual({ input: 0, output: 0 })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const envelope = JSON.parse(writeCacheFileAtomic.mock.calls.at(-1)![1])
    expect(envelope.providersFetchedAt).toBe(1_000_000)
    expect(envelope.providersNormalizationRevision).toBe(1)
    await service.getSnapshotAfterStaleRefresh()
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('grants no certificate on canonical-only success or provider failure for legacy serving data', async () => {
    let now = 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1
    const { service, fetchFn, readCacheFile, writeCacheFileAtomic } = makeService({ now: () => now })
    readCacheFile.mockResolvedValue(diskEnvelope(preChangeV4DiskSnapshot(500_000)))
    await service.ensureLoaded()
    expect(service.shouldRefresh()).toBe(true)

    fetchFn.mockImplementation((url: string) => {
      if (String(url).includes('models.json')) {
        return Promise.resolve(mockResponse({ status: 304, ok: false, text: '' }))
      }
      return Promise.reject(new Error('api down'))
    })

    const snapshot = await service.getSnapshotAfterStaleRefresh()

    // The 304 advances only the canonical clock; legacy provider data is
    // retained as fallback and no invalid certificate is persisted, so the
    // provider source remains due (subject to the bounded retry gate).
    expect(snapshot?.fetchedAt).toBe(now)
    expect(snapshot?.providers.openrouter?.models?.['meta/muse-ember-1.1:free']).toMatchObject({
      cost: { input: 0, output: 0 }
    })
    expect(resolveDisplayCanonicalModel(SCREENSHOT_ID, snapshot)).toBeUndefined()
    const envelope = JSON.parse(writeCacheFileAtomic.mock.calls.at(-1)![1])
    expect(envelope.providersFetchedAt).toBeUndefined()
    expect(envelope.providersNormalizationRevision).toBeUndefined()

    // After network recovery and the retry interval, the legacy profile
    // self-repairs on the provider source alone.
    now += MODEL_METADATA_PROVIDER_RETRY_INTERVAL_MS + 1
    fetchFn.mockImplementation((url: string) => {
      expect(String(url)).toContain('api.json')
      return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_API_WITH_FREE_ROW) }))
    })
    const recovered = await service.getSnapshotAfterStaleRefresh()
    expectScreenshotResolves(recovered)
    const repaired = JSON.parse(writeCacheFileAtomic.mock.calls.at(-1)![1])
    expect(repaired.providersFetchedAt).toBe(now)
    expect(repaired.providersNormalizationRevision).toBe(1)
  })

  it('does not trust a persisted timestamp without the current normalization revision (earlier inferred marker)', async () => {
    for (const revisionField of [{}, { providersNormalizationRevision: 999 }]) {
      const { service, readCacheFile } = makeService({ now: () => 1_000_000 })
      readCacheFile.mockResolvedValue(
        JSON.stringify({
          version: 4,
          fetchedAt: 900_000,
          // A timestamp an earlier iteration may have inferred on load and
          // re-persisted after a canonical-only refresh: indistinguishable
          // from genuine success without the revision certificate.
          providersFetchedAt: 900_000,
          ...revisionField,
          snapshot: preChangeV4DiskSnapshot(900_000)
        })
      )
      await service.ensureLoaded()
      expect(service.shouldRefresh()).toBe(true)
    }
  })

  it('certifies a successful provider normalization whose catalog carries no explicit mapping', async () => {
    const { service, fetchFn, readCacheFile, writeCacheFileAtomic } = makeService({ now: () => 1_000_000 })
    readCacheFile.mockResolvedValue(diskEnvelope(incompleteDiskSnapshot(900_000)))
    await service.ensureLoaded()

    fetchFn.mockImplementation((url: string) => {
      expect(String(url)).toContain('api.json')
      // Serving records exist, but no record carries canonical_model_id:
      // certification must not depend on any mapping being present.
      return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_PROVIDER_SOURCES_FIXTURE) }))
    })

    await service.getSnapshotAfterStaleRefresh()
    const envelope = JSON.parse(writeCacheFileAtomic.mock.calls.at(-1)![1])
    expect(envelope.providersFetchedAt).toBe(1_000_000)
    expect(envelope.providersNormalizationRevision).toBe(1)
    await service.getSnapshotAfterStaleRefresh()
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
})

describe('registerModelMetadataIpc', () => {
  it('registers the snapshot, refresh, and status channels in Main house style', () => {
    const { service } = makeService()
    registerModelMetadataIpc(service)
    expect(ipcMain.handle).toHaveBeenCalledWith(IpcChannel.ModelMetadata_GetSnapshot, expect.any(Function))
    expect(ipcMain.handle).toHaveBeenCalledWith(IpcChannel.ModelMetadata_Refresh, expect.any(Function))
    expect(ipcMain.handle).toHaveBeenCalledWith(IpcChannel.ModelMetadata_GetStatus, expect.any(Function))
    expect(IpcChannel.ModelMetadata_GetSnapshot).toBe('model-metadata:get-snapshot')
    expect(IpcChannel.ModelMetadata_Refresh).toBe('model-metadata:refresh')
    expect(IpcChannel.ModelMetadata_GetStatus).toBe('model-metadata:get-status')
  })

  it('routes the wait flag to TTL-aware join and keeps plain reads immediate', async () => {
    const { service } = makeService()
    const cached: ModelMetadataSnapshot = { source: 'models.dev', fetchedAt: 1, models: {}, providers: {} }
    const joined = vi.spyOn(service, 'getSnapshotAfterStaleRefresh').mockResolvedValue(cached)
    const immediate = vi.spyOn(service, 'getSnapshotWithStaleRefresh').mockReturnValue(cached)
    registerModelMetadataIpc(service)

    const registered = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === IpcChannel.ModelMetadata_GetSnapshot)
    const handler = registered?.[1] as ((event: unknown, options?: unknown) => unknown) | undefined
    expect(handler).toBeTypeOf('function')

    await expect(handler?.(null, { waitForStaleRefresh: true })).resolves.toBe(cached)
    expect(joined).toHaveBeenCalledTimes(1)
    expect(immediate).not.toHaveBeenCalled()

    expect(handler?.(null, { waitForStaleRefresh: false })).toBe(cached)
    expect(handler?.(null)).toBe(cached)
    expect(immediate).toHaveBeenCalledTimes(2)
    expect(joined).toHaveBeenCalledTimes(1)
  })
})

describe('ModelMetadataService focus refresh registration', () => {
  function fakeApp() {
    const listeners = new Set<() => void>()
    return {
      listeners,
      on: vi.fn((_event: string, listener: () => void) => {
        listeners.add(listener)
      }),
      removeListener: vi.fn((_event: string, listener: () => void) => {
        listeners.delete(listener)
      }),
      focus: () => listeners.forEach((listener) => listener())
    }
  }

  it('routes window focus to refreshIfStale (never force) and unregisters on unsubscribe', async () => {
    const { service } = makeService()
    const spy = vi.spyOn(service, 'refreshIfStale').mockResolvedValue(undefined)
    const app = fakeApp()
    const unregister = registerModelMetadataFocusRefresh(service, app as never)
    expect(app.on).toHaveBeenCalledWith('browser-window-focus', expect.any(Function))

    app.focus()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith()

    unregister()
    expect(app.removeListener).toHaveBeenCalledWith('browser-window-focus', expect.any(Function))
    app.focus()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('issues no fetch on focus while fresh, and dedupes focus during an in-flight round', async () => {
    const fresh = makeService()
    fresh.readCacheFile.mockResolvedValue(certifiedDiskEnvelope(completeDiskSnapshot(1_000_000), 1_000_000, 900_000))
    await fresh.service.ensureLoaded()
    const freshApp = fakeApp()
    registerModelMetadataFocusRefresh(fresh.service, freshApp as never)
    freshApp.focus()
    freshApp.focus()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fresh.fetchFn).not.toHaveBeenCalled()

    let releaseFetch!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const staleNow = 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1
    const stale = makeService({ now: () => staleNow })
    stale.readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot(), '"v1"'))
    await stale.service.ensureLoaded()
    stale.fetchFn.mockImplementation((url: string) =>
      gate.then(() =>
        mockResponse({
          text: String(url).includes('models.json')
            ? JSON.stringify(RAW_CANONICAL_FIXTURE)
            : JSON.stringify(RAW_PROVIDER_SOURCES_FIXTURE)
        })
      )
    )
    const staleApp = fakeApp()
    registerModelMetadataFocusRefresh(stale.service, staleApp as never)
    staleApp.focus()
    staleApp.focus()
    staleApp.focus()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stale.fetchFn).toHaveBeenCalledTimes(1)
    releaseFetch()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stale.fetchFn).toHaveBeenCalledTimes(2)
    // Settled and fresh now: further focus is a no-op.
    staleApp.focus()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stale.fetchFn).toHaveBeenCalledTimes(2)
  })
})

describe('ModelMetadataService snapshot-changed broadcast', () => {
  it('broadcasts once on a successful publish, never on pure failure', async () => {
    const broadcast = vi.fn()
    const ok = makeService({ broadcastSnapshotChanged: broadcast })
    mockBothSuccess(ok.fetchFn)
    await ok.service.refresh({ force: true })
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(ok.service.getSnapshot()).not.toBeNull()

    const failingBroadcast = vi.fn()
    const failing = makeService({ broadcastSnapshotChanged: failingBroadcast })
    failing.fetchFn.mockRejectedValue(new Error('down'))
    const result = await failing.service.refresh({ force: true })
    expect(result.ok).toBe(false)
    expect(failingBroadcast).not.toHaveBeenCalled()
    expect(failing.service.getSnapshot()).toBeNull()
  })

  it('does not broadcast on a pure canonical 304 revalidation', async () => {
    const broadcast = vi.fn()
    const now = 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1
    const { service, fetchFn, readCacheFile } = makeService({ now: () => now, broadcastSnapshotChanged: broadcast })
    // Canonical stale, provider certificate fresh: only models.json is due.
    readCacheFile.mockResolvedValue(certifiedDiskEnvelope(completeDiskSnapshot(500_000), 500_000, now))
    await service.ensureLoaded()
    fetchFn.mockResolvedValue(mockResponse({ status: 304, ok: false, text: '' }))

    const result = await service.refresh()
    expect(result).toEqual({ ok: true, fetchedAt: now, notModified: true })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('broadcasts on a provider-only recovery even when canonical fetchedAt is unchanged', async () => {
    const broadcast = vi.fn()
    const { service, fetchFn, readCacheFile } = makeService({ broadcastSnapshotChanged: broadcast })
    readCacheFile.mockResolvedValue(diskEnvelope(incompleteDiskSnapshot(1_000_000)))
    await service.ensureLoaded()
    fetchFn.mockImplementation((url: string) => {
      expect(String(url)).toContain('api.json')
      return Promise.resolve(mockResponse({ text: JSON.stringify(RAW_API_WITH_FREE_ROW) }))
    })

    const snapshot = await service.getSnapshotAfterStaleRefresh()
    expect(snapshot?.fetchedAt).toBe(1_000_000)
    expect(broadcast).toHaveBeenCalledTimes(1)
  })
})

describe('ModelMetadataService post-proxy recovery', () => {
  it('recovers a cold pre-proxy failure once per effective config, ignoring backoff but not freshness', async () => {
    let now = 1_000_000
    const { service, fetchFn, readCacheFile } = makeService({ now: () => now })
    readCacheFile.mockRejectedValue(new Error('no cache'))
    await service.ensureLoaded()

    // Cold boot fetch raced before the proxy was effective: fails, and the
    // bounded in-session retry gate suppresses automatic re-attempts.
    fetchFn.mockRejectedValue(new Error('pre-proxy down'))
    await service.refresh()
    expect(service.getStatus().kind).toBe('unavailable')
    await service.refreshIfStale()
    expect(fetchFn).toHaveBeenCalledTimes(2)

    // Successful proxy application earns exactly one recovery round.
    mockBothSuccess(fetchFn)
    await service.recoverAfterProxyApplied('fixed_servers:http://proxy.example:8080:')
    expect(service.getStatus().kind).toBe('ready')
    expect(fetchFn).toHaveBeenCalledTimes(4)

    // Repeating the same effective config earns nothing more, and a changed
    // key still refetches nothing while the catalog is healthy-fresh.
    await service.recoverAfterProxyApplied('fixed_servers:http://proxy.example:8080:')
    await service.recoverAfterProxyApplied('direct::')
    expect(fetchFn).toHaveBeenCalledTimes(4)
    now += 1
  })

  it('permits one recovery for a stale usable snapshot after a failed attempt gated the retry', async () => {
    const now = 500_000 + MODEL_METADATA_REFRESH_INTERVAL_MS + 1
    const { service, fetchFn, readCacheFile } = makeService({ now: () => now })
    readCacheFile.mockResolvedValue(diskEnvelope(diskSnapshot(), '"v1"'))
    await service.ensureLoaded()
    const cached = service.getSnapshot()

    fetchFn.mockRejectedValue(new Error('down'))
    await service.refresh()
    expect(service.getSnapshot()).toBe(cached)
    // Automatic paths are gated by the attempt clock...
    await service.refreshIfStale()
    expect(fetchFn).toHaveBeenCalledTimes(2)

    // ...but one post-proxy recovery bypasses it because the snapshot is stale.
    mockBothSuccess(fetchFn)
    await service.recoverAfterProxyApplied('system:http://proxy.example:3128:<local>')
    expect(service.getSnapshot()?.fetchedAt).toBe(now)
    expect(fetchFn).toHaveBeenCalledTimes(4)
    await service.recoverAfterProxyApplied('system:http://proxy.example:3128:<local>')
    expect(fetchFn).toHaveBeenCalledTimes(4)
  })

  it('defers recovery until a pre-proxy in-flight round settles, then re-evaluates', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const { service, fetchFn, readCacheFile } = makeService()
    readCacheFile.mockRejectedValue(new Error('no cache'))
    await service.ensureLoaded()

    let calls = 0
    fetchFn.mockImplementation((url: string) => {
      calls += 1
      const body = String(url).includes('models.json')
        ? JSON.stringify(RAW_CANONICAL_FIXTURE)
        : JSON.stringify(RAW_PROVIDER_SOURCES_FIXTURE)
      if (calls <= 2) return firstGate.then(() => Promise.reject(new Error('pre-proxy down')))
      return Promise.resolve(mockResponse({ text: body }))
    })

    const boot = service.refresh()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const recovery = service.recoverAfterProxyApplied('direct::')
    releaseFirst()
    await boot
    await recovery
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(service.getStatus().kind).toBe('ready')
    expect(fetchFn).toHaveBeenCalledTimes(4)
  })
})
