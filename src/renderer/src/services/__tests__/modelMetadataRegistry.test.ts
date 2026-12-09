import type { Model, Provider } from '@renderer/types'
import { act, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }
}))

import type { ModelMetadataSnapshot } from '@shared/modelMetadata'

import {
  getModelMetadataStatus,
  getModelMetadataStatusSnapshot,
  initModelMetadataRegistry,
  normalizeApiUrl,
  refreshModelMetadataRegistry,
  resolveCanonicalModelEntry,
  resolveMetadataSource,
  resolveProviderForMetadata,
  setMetadataProviderResolver,
  setModelMetadataSnapshotForTests,
  setModelMetadataStatusForTests,
  subscribeModelMetadataStatus
} from '../modelMetadata'

const SNAPSHOT: ModelMetadataSnapshot = {
  source: 'models.dev',
  fetchedAt: 1_000_000,
  models: {
    'moonshotai/kimi-k3': {
      id: 'moonshotai/kimi-k3',
      modalities: { input: ['text', 'image'], output: ['text'] },
      toolCall: true,
      reasoning: true
    },
    'openai/gpt-5-mini': {
      id: 'openai/gpt-5-mini',
      modalities: { input: ['text'], output: ['text'] },
      toolCall: true,
      reasoning: false
    },
    'google/gemini-3-flash': {
      id: 'google/gemini-3-flash',
      modalities: { input: ['text', 'image'], output: ['text'] },
      reasoning: true
    }
  },
  providers: {
    anthropic: { api: '', name: 'Anthropic' },
    openai: { api: '', name: 'OpenAI' },
    google: { api: '', name: 'Google' },
    'party-a': { api: 'https://api.party-a.example/v1', name: 'Party A' },
    'party-b': { api: 'https://api.party-b.example/v1/', name: 'Party B' },
    'party-dup': { api: 'https://api.party-a.example/v1/', name: 'Party Dup' }
  }
}

const makeProvider = (overrides: Partial<Provider> & { id: string; type: Provider['type'] }): Provider =>
  ({ name: overrides.id, apiKey: '', apiHost: '', models: [], ...overrides }) as Provider

const makeModel = (id: string, provider: string): Model => ({ id, name: id, provider, group: provider }) as Model

describe('normalizeApiUrl', () => {
  it('normalizes trailing slashes and host case for exact comparison', () => {
    expect(normalizeApiUrl('https://api.party-b.example/v1/')).toBe('https://api.party-b.example/v1')
    expect(normalizeApiUrl('HTTPS://API.PARTY-B.EXAMPLE/v1')).toBe('https://api.party-b.example/v1')
    expect(normalizeApiUrl('  https://api.party-b.example/v1  ')).toBe('https://api.party-b.example/v1')
    expect(normalizeApiUrl('')).toBe('')
    expect(normalizeApiUrl(undefined)).toBe('')
  })

  it('refuses to match URLs carrying userinfo/query/hash', () => {
    expect(normalizeApiUrl('https://api.party-b.example/v1?key=secret')).toBe('')
    expect(normalizeApiUrl('https://user:pass@api.party-b.example/v1')).toBe('')
    expect(normalizeApiUrl('https://user@api.party-b.example/v1')).toBe('')
    expect(normalizeApiUrl('https://api.party-b.example/v1#fragment')).toBe('')
    expect(normalizeApiUrl('not a url?x=1')).toBe('')
    expect(normalizeApiUrl('not a url#x')).toBe('')
  })
})

describe('resolveMetadataSource — connection logos only', () => {
  it('maps anthropic protocol to anthropic and gemini to google (never google-vertex)', () => {
    expect(resolveMetadataSource(makeProvider({ id: 'a', type: 'anthropic' }), SNAPSHOT)).toBe('anthropic')
    expect(resolveMetadataSource(makeProvider({ id: 'g', type: 'gemini' }), SNAPSHOT)).toBe('google')
  })

  it('maps the official OpenAI host to openai', () => {
    expect(
      resolveMetadataSource(makeProvider({ id: 'o', type: 'openai', apiHost: 'https://api.openai.com/v1' }), SNAPSHOT)
    ).toBe('openai')
    expect(
      resolveMetadataSource(makeProvider({ id: 'o', type: 'openai', apiHost: 'https://api.openai.com/v1/' }), SNAPSHOT)
    ).toBe('openai')
  })

  it('matches other OpenAI-compatible hosts only on exactly one normalized api URL', () => {
    // party-b has a unique api URL (trailing-slash-insensitive)
    expect(
      resolveMetadataSource(
        makeProvider({ id: 'c', type: 'openai', apiHost: 'https://api.party-b.example/v1' }),
        SNAPSHOT
      )
    ).toBe('party-b')
    // party-a's URL is shared by two sources -> ambiguous -> unknown
    expect(
      resolveMetadataSource(
        makeProvider({ id: 'c', type: 'openai', apiHost: 'https://api.party-a.example/v1/' }),
        SNAPSHOT
      )
    ).toBeNull()
    // unmapped host -> unknown, never another source
    expect(
      resolveMetadataSource(makeProvider({ id: 'c', type: 'openai', apiHost: 'https://unknown.example/v9' }), SNAPSHOT)
    ).toBeNull()
  })

  it('never conflates endpoints by dropping query/userinfo/hash', () => {
    // each variant would normalize to party-b's plain URL if query/userinfo/
    // hash were dropped — all must refuse instead
    for (const apiHost of [
      'https://api.party-b.example/v1?key=secret',
      'https://api.party-b.example/v1?key=secret&other=1',
      'https://user:pass@api.party-b.example/v1',
      'https://user@api.party-b.example/v1',
      'https://api.party-b.example/v1#fragment'
    ]) {
      expect(resolveMetadataSource(makeProvider({ id: 'c', type: 'openai', apiHost }), SNAPSHOT)).toBeNull()
    }
    // a snapshot-side api carrying a query is excluded from matching even
    // against its own plain-URL form
    const withQuerySource: ModelMetadataSnapshot = {
      ...SNAPSHOT,
      providers: {
        ...SNAPSHOT.providers,
        'party-q': { api: 'https://api.unique-q.example/v1?key=1', name: 'Party Q' }
      }
    }
    expect(
      resolveMetadataSource(
        makeProvider({ id: 'c', type: 'openai', apiHost: 'https://api.unique-q.example/v1' }),
        withQuerySource
      )
    ).toBeNull()
  })

  it('returns null without provider or snapshot', () => {
    expect(resolveMetadataSource(null, SNAPSHOT)).toBeNull()
    expect(resolveMetadataSource(makeProvider({ id: 'a', type: 'anthropic' }), null)).toBeNull()
  })
})

/**
 * Observable proxy for "the snapshot's provider sources are normalized once":
 * `normalizeApiUrl` parses through the URL constructor, so counting successful
 * constructions during the call window measures per-render re-normalization
 * work without reaching into private helpers.
 */
function countUrlParses<T>(run: () => T): { result: T; parses: number } {
  const RealURL = globalThis.URL
  let parses = 0
  class CountingURL extends RealURL {
    constructor(url: string | URL, base?: string | URL) {
      super(url, base)
      parses += 1
    }
  }
  vi.stubGlobal('URL', CountingURL)
  try {
    return { result: run(), parses }
  } finally {
    vi.stubGlobal('URL', RealURL)
  }
}

describe('resolveMetadataSource — snapshot-scoped source index, same semantics', () => {
  const snapshotWithUniqueUrls = (): ModelMetadataSnapshot => ({
    ...SNAPSHOT,
    providers: { ...SNAPSHOT.providers, 'party-c': { api: 'https://api.party-c.example/v1/', name: 'Party C' } }
  })

  it('normalizes each provider source once per snapshot and reuses it across queries', () => {
    const snapshot = snapshotWithUniqueUrls()
    const sourceCount = Object.keys(snapshot.providers).length
    const partyB = makeProvider({ id: 'conn-b', type: 'openai', apiHost: 'https://api.party-b.example/v1' })

    // The first query pays exactly one pass over the source list plus its own host.
    const first = countUrlParses(() => resolveMetadataSource(partyB, snapshot))
    expect(first.result).toBe('party-b')
    expect(first.parses).toBeLessThanOrEqual(sourceCount + 1)

    // A different target on the same snapshot: only that host is normalized —
    // the source list is reused, never re-scanned.
    const partyC = makeProvider({ id: 'conn-c', type: 'openai', apiHost: 'https://api.party-c.example/v1' })
    const second = countUrlParses(() => resolveMetadataSource(partyC, snapshot))
    expect(second.result).toBe('party-c')
    expect(second.parses).toBe(1)

    // The same connection re-queried (every mounted avatar) never re-normalizes
    // the snapshot's sources.
    const third = countUrlParses(() => resolveMetadataSource(partyB, snapshot))
    expect(third.result).toBe('party-b')
    expect(third.parses).toBeLessThanOrEqual(1)

    // Unknown hosts stay unknown at the same cost (no negative rescan).
    const unknown = makeProvider({ id: 'conn-u', type: 'openai', apiHost: 'https://unknown.example/v9' })
    const fourth = countUrlParses(() => resolveMetadataSource(unknown, snapshot))
    expect(fourth.result).toBeNull()
    expect(fourth.parses).toBe(1)
  })

  it('rebuilds attribution per snapshot object: unknown, unique, ambiguous never leak', () => {
    const url = 'https://api.rotating.example/v1'
    const query = makeProvider({ id: 'conn-r', type: 'openai', apiHost: url })
    expect(resolveMetadataSource(query, SNAPSHOT)).toBeNull()

    const single: ModelMetadataSnapshot = {
      ...SNAPSHOT,
      providers: { ...SNAPSHOT.providers, 'rot-a': { api: url, name: 'Rotating A' } }
    }
    expect(resolveMetadataSource(query, single)).toBe('rot-a')

    // A replaced snapshot declaring the same normalized URL twice is ambiguous.
    const duplicated: ModelMetadataSnapshot = {
      ...SNAPSHOT,
      providers: { ...single.providers, 'rot-b': { api: `${url}/`, name: 'Rotating B' } }
    }
    expect(resolveMetadataSource(query, duplicated)).toBeNull()

    // Earlier snapshots keep their own verdict: no cross-snapshot staleness in
    // either direction.
    expect(resolveMetadataSource(query, single)).toBe('rot-a')
    expect(resolveMetadataSource(query, SNAPSHOT)).toBeNull()
  })

  it('keeps protocol mapping and the empty-host guard free of source scanning', () => {
    const snapshot = snapshotWithUniqueUrls()
    const anthropic = makeProvider({ id: 'a', type: 'anthropic', apiHost: 'https://proxy.example/v1' })
    const gemini = makeProvider({ id: 'g', type: 'gemini' })
    expect(resolveMetadataSource(anthropic, snapshot)).toBe('anthropic')
    expect(resolveMetadataSource(gemini, snapshot)).toBe('google')
    expect(countUrlParses(() => resolveMetadataSource(anthropic, snapshot)).parses).toBe(0)
    expect(countUrlParses(() => resolveMetadataSource(gemini, snapshot)).parses).toBe(0)
    expect(resolveMetadataSource(makeProvider({ id: 'no-host', type: 'openai', apiHost: '' }), snapshot)).toBeNull()
  })
})

describe('resolveCanonicalModelEntry — canonical identity, no provider attribution', () => {
  it('resolves exact ids, bare basenames, and proxy-qualified aliases to the canonical entry', () => {
    expect(resolveCanonicalModelEntry('moonshotai/kimi-k3', SNAPSHOT)?.id).toBe('moonshotai/kimi-k3')
    expect(resolveCanonicalModelEntry('  kimi-k3  ', SNAPSHOT)?.id).toBe('moonshotai/kimi-k3')
    expect(resolveCanonicalModelEntry('alibaba/kimi-k3', SNAPSHOT)?.id).toBe('moonshotai/kimi-k3')
    expect(resolveCanonicalModelEntry('gpt-5-mini', SNAPSHOT)?.id).toBe('openai/gpt-5-mini')
  })

  it('is independent of the serving connection (no API URL / brand / group / name)', () => {
    // The entry resolves identically no matter which proxy connection serves
    // the id: the provider argument does not exist on this path.
    expect(resolveCanonicalModelEntry('kimi-k3', SNAPSHOT)?.toolCall).toBe(true)
    expect(resolveCanonicalModelEntry('custom-unknown-1', SNAPSHOT)).toBeUndefined()
    expect(resolveCanonicalModelEntry('', SNAPSHOT)).toBeUndefined()
    expect(resolveCanonicalModelEntry(undefined, SNAPSHOT)).toBeUndefined()
    expect(resolveCanonicalModelEntry('kimi-k3', null)).toBeUndefined()
  })

  it('rejects unsafe queries and malformed shapes without throwing', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(resolveCanonicalModelEntry(key, SNAPSHOT)).toBeUndefined()
    }
    const malformed = [{ models: null, providers: {} }, { models: 'nope', providers: {} }, { providers: {} }, null]
    for (const shape of malformed) {
      expect(resolveCanonicalModelEntry('kimi-k3', shape as never)).toBeUndefined()
    }
  })
})

describe('resolveProviderForMetadata — injected accessor, exact match only', () => {
  const provider = makeProvider({ id: 'a', type: 'anthropic' })

  it('returns null without a registered resolver (never a silent fallback)', () => {
    setMetadataProviderResolver(null)
    expect(resolveProviderForMetadata(makeModel('m', 'a'))).toBeNull()
    expect(resolveProviderForMetadata(undefined)).toBeNull()
    expect(resolveProviderForMetadata(makeModel('m', ''))).toBeNull()
  })

  it('accepts only resolver results whose id equals the model provider', () => {
    setMetadataProviderResolver((model) => (model?.provider === 'a' ? provider : undefined))
    try {
      expect(resolveProviderForMetadata(makeModel('m', 'a'))).toBe(provider)
      expect(resolveProviderForMetadata(makeModel('m', 'deleted'))).toBeNull()
      // explicit provider wins, including explicit null = known absent
      const other = makeProvider({ id: 'other', type: 'openai' })
      expect(resolveProviderForMetadata(makeModel('m', 'a'), other)).toBe(other)
      expect(resolveProviderForMetadata(makeModel('m', 'a'), null)).toBeNull()
      // a throwing resolver degrades to unknown, never throws
      setMetadataProviderResolver(() => {
        throw new Error('store down')
      })
      expect(resolveProviderForMetadata(makeModel('m', 'a'))).toBeNull()
    } finally {
      setMetadataProviderResolver(null)
    }
  })
})

describe('modelMetadata status subscription — stable useSyncExternalStore source', () => {
  it('starts loading with a stable reference and notifies on transitions', () => {
    setModelMetadataSnapshotForTests(null)
    const first = getModelMetadataStatusSnapshot()
    expect(first).toEqual({ kind: 'loading', snapshot: null })

    const seen: string[] = []
    const unsubscribe = subscribeModelMetadataStatus(() => {
      seen.push(getModelMetadataStatusSnapshot().kind)
    })
    try {
      // installing a snapshot transitions to ready with one notification
      setModelMetadataSnapshotForTests(SNAPSHOT)
      expect(seen).toEqual(['ready'])
      // the reference is stable until the next transition (no fresh objects)
      expect(getModelMetadataStatusSnapshot()).toBe(getModelMetadataStatus())
      const readyRef = getModelMetadataStatusSnapshot()
      expect(getModelMetadataStatusSnapshot()).toBe(readyRef)
      // clearing back transitions to loading with one notification
      setModelMetadataSnapshotForTests(null)
      expect(seen).toEqual(['ready', 'loading'])
    } finally {
      unsubscribe()
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('stops notifying after unsubscribe', () => {
    setModelMetadataSnapshotForTests(null)
    const listener = vi.fn()
    const unsubscribe = subscribeModelMetadataStatus(listener)
    unsubscribe()
    setModelMetadataSnapshotForTests(SNAPSHOT)
    expect(listener).not.toHaveBeenCalled()
    setModelMetadataSnapshotForTests(null)
  })

  it('adopts a Main-reported unavailable status with its sanitized reason', async () => {
    const getSnapshot = vi.fn().mockResolvedValue(null)
    const getStatus = vi.fn().mockResolvedValue({ kind: 'unavailable', snapshot: null, reason: 'timeout' })
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot, getStatus } }
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toBeNull()
      expect(getModelMetadataStatus()).toEqual({ kind: 'unavailable', snapshot: null, reason: 'timeout' })
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('converges loading -> ready when the first read catches Main still loading', async () => {
    // Main reports a round in flight; the one-shot snapshot read is empty.
    const getStatus = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'loading', snapshot: null })
      .mockResolvedValue({ kind: 'ready', snapshot: SNAPSHOT })
    const getSnapshot = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(SNAPSHOT)
    const refresh = vi.fn().mockResolvedValue({ ok: true, fetchedAt: 1_000_000 })
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot, getStatus, refresh } }
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toEqual(SNAPSHOT)
      // Bounded convergence: exactly one refresh and one re-read round.
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(getModelMetadataStatus().kind).toBe('ready')
      expect(getModelMetadataStatus().snapshot).toEqual(SNAPSHOT)
      expect(resolveCanonicalModelEntry('kimi-k3')?.id).toBe('moonshotai/kimi-k3')
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('converges loading -> unavailable when the bounded refresh round still finds nothing', async () => {
    const getStatus = vi.fn().mockResolvedValue({ kind: 'loading', snapshot: null })
    const getSnapshot = vi.fn().mockResolvedValue(null)
    const refresh = vi.fn().mockRejectedValue(new Error('ipc down'))
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot, getStatus, refresh } }
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toBeNull()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(getModelMetadataStatus()).toEqual({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('keeps last-known-good ready when a manual refresh fails', async () => {
    const refresh = vi.fn().mockRejectedValue(new Error('ipc down'))
    ;(window as any).api = { ...(window as any).api, modelMetadata: { refresh } }
    try {
      setModelMetadataSnapshotForTests(SNAPSHOT)
      // An installed snapshot short-circuits init: refresh failures stay ready.
      await expect(refreshModelMetadataRegistry()).resolves.toEqual(SNAPSHOT)
      expect(getModelMetadataStatus().kind).toBe('ready')
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('marks completed IPC failures unavailable with a sanitized reason', async () => {
    // compat surface (no getStatus): a throwing read is a completed failure
    const failing = vi.fn().mockRejectedValue(new Error('ipc down'))
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot: failing } }
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toBeNull()
      expect(getModelMetadataStatus()).toEqual({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('keeps an existing snapshot ready across a failed refresh', async () => {
    const refresh = vi.fn().mockRejectedValue(new Error('ipc down'))
    ;(window as any).api = { ...(window as any).api, modelMetadata: { refresh } }
    try {
      setModelMetadataSnapshotForTests(SNAPSHOT)
      await expect(refreshModelMetadataRegistry()).resolves.toEqual(SNAPSHOT)
      expect(getModelMetadataStatus().kind).toBe('ready')
      expect(getModelMetadataStatus().snapshot).toEqual(SNAPSHOT)
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('notifies subscribers when the async init round completes', async () => {
    const getSnapshot = vi.fn().mockResolvedValue(SNAPSHOT)
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot } }
    try {
      setModelMetadataSnapshotForTests(null)
      const kinds: string[] = []
      const unsubscribe = subscribeModelMetadataStatus(() => {
        kinds.push(getModelMetadataStatusSnapshot().kind)
      })
      try {
        expect(getModelMetadataStatus().kind).toBe('loading')
        await expect(initModelMetadataRegistry()).resolves.toEqual(SNAPSHOT)
        expect(kinds[kinds.length - 1]).toBe('ready')
      } finally {
        unsubscribe()
      }
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('exposes an explicit test-only status seam', () => {
    setModelMetadataStatusForTests({ kind: 'unavailable', snapshot: null, reason: 'http-error' })
    try {
      expect(getModelMetadataStatus()).toEqual({ kind: 'unavailable', snapshot: null, reason: 'http-error' })
    } finally {
      setModelMetadataSnapshotForTests(null)
    }
  })
})

describe('initModelMetadataRegistry — boot never blocks', () => {
  it('resolves null when the preload surface is absent and never throws', async () => {
    setModelMetadataSnapshotForTests(null)
    // jsdom test env has no window.api.modelMetadata surface
    expect((window as any).api?.modelMetadata).toBeUndefined()
    await expect(initModelMetadataRegistry()).resolves.toBeNull()
  })

  it('stores a well-shaped snapshot in memory only', async () => {
    const getSnapshot = vi.fn().mockResolvedValue(SNAPSHOT)
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot } }
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toEqual(SNAPSHOT)
      expect(resolveCanonicalModelEntry('kimi-k3')?.id).toBe('moonshotai/kimi-k3')
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('treats IPC failures and malformed payloads as unknown without throwing', async () => {
    const getSnapshot = vi.fn().mockRejectedValue(new Error('ipc down'))
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot } }
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toBeNull()
      expect(resolveCanonicalModelEntry('kimi-k3')).toBeUndefined()
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it.each([
    ['missing models', { source: 'models.dev', fetchedAt: 1, providers: {} }],
    ['wrong source', { source: 'evil', fetchedAt: 1, models: {}, providers: {} }],
    ['array', []],
    ['string', 'nope'],
    ['null', null],
    ['number', 42]
  ])('validates IPC data with the shared schema (malformed %s -> null)', async (_label, payload) => {
    const getSnapshot = vi.fn().mockResolvedValue(payload)
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot } }
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toBeNull()
      expect(resolveCanonicalModelEntry('kimi-k3')).toBeUndefined()
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })
})

describe('initModelMetadataRegistry — warm cache joins Main-owned stale refresh', () => {
  const STALE_SNAPSHOT: ModelMetadataSnapshot = {
    ...SNAPSHOT,
    fetchedAt: 1_000_000
  }
  const FRESH_SNAPSHOT: ModelMetadataSnapshot = {
    ...SNAPSHOT,
    fetchedAt: 1_000_001,
    models: {
      ...SNAPSHOT.models,
      'meta/muse-ember-1.1': {
        id: 'meta/muse-ember-1.1',
        name: 'Muse Ember 1.1',
        modalities: { input: ['text'], output: ['text'] }
      }
    },
    providers: {
      ...SNAPSHOT.providers,
      openrouter: { api: '', name: 'OpenRouter' }
    }
  }

  it('renders a warm cache without calling forced refresh', async () => {
    const getSnapshot = vi.fn(async () => STALE_SNAPSHOT)
    const getStatus = vi.fn(async () => ({ kind: 'ready' as const, snapshot: STALE_SNAPSHOT }))
    const refresh = vi.fn()
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot, getStatus, refresh } }

    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toEqual(STALE_SNAPSHOT)
      expect(getModelMetadataStatus().snapshot).toEqual(STALE_SNAPSHOT)
      expect(getStatus).toHaveBeenCalledTimes(1)
      expect(getSnapshot).toHaveBeenCalledTimes(1)
      expect(getSnapshot).toHaveBeenCalledWith({ waitForStaleRefresh: true })
      expect(refresh).not.toHaveBeenCalled()
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('adopts the joined stale-refresh result and notifies an open subscriber', async () => {
    let settleJoin!: (snapshot: ModelMetadataSnapshot | null) => void
    const joinGate = new Promise<ModelMetadataSnapshot | null>((resolve) => {
      settleJoin = resolve
    })
    const getSnapshot = vi.fn((options?: unknown) => {
      expect(options).toEqual({ waitForStaleRefresh: true })
      return joinGate
    })
    const getStatus = vi.fn(async () => ({ kind: 'ready' as const, snapshot: STALE_SNAPSHOT }))
    const refresh = vi.fn()
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot, getStatus, refresh } }

    try {
      setModelMetadataSnapshotForTests(null)
      const seen: Array<{ kind: string; hasVariant: boolean }> = []
      const unsubscribe = subscribeModelMetadataStatus(() => {
        const current = getModelMetadataStatusSnapshot()
        seen.push({
          kind: current.kind,
          hasVariant: Boolean(current.snapshot?.models['meta/muse-ember-1.1'])
        })
      })
      try {
        const initStarted = initModelMetadataRegistry()
        await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(1))
        // Cached snapshot is rendered while Main's TTL-owned refresh is pending.
        expect(getModelMetadataStatus().snapshot).toEqual(STALE_SNAPSHOT)
        expect(resolveCanonicalModelEntry('meta/muse-ember-1.1')).toBeUndefined()
        expect(refresh).not.toHaveBeenCalled()

        await act(async () => {
          settleJoin(FRESH_SNAPSHOT)
          await initStarted
        })
        await expect(initStarted).resolves.toEqual(FRESH_SNAPSHOT)
        expect(getModelMetadataStatus().snapshot).toEqual(FRESH_SNAPSHOT)
        expect(getModelMetadataStatus().kind).toBe('ready')
        expect(resolveCanonicalModelEntry('meta/muse-ember-1.1')?.id).toBe('meta/muse-ember-1.1')
        expect(seen).toEqual([
          { kind: 'loading', hasVariant: false },
          { kind: 'ready', hasVariant: false },
          { kind: 'ready', hasVariant: true }
        ])
        expect(getStatus).toHaveBeenCalledTimes(1)
        expect(getSnapshot).toHaveBeenCalledTimes(1)
        expect(refresh).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })

  it('keeps the cached snapshot ready when the join fails', async () => {
    let rejectJoin!: (error: Error) => void
    const joinGate = new Promise<ModelMetadataSnapshot | null>((_, reject) => {
      rejectJoin = reject
    })
    const getSnapshot = vi.fn(() => joinGate)
    const getStatus = vi.fn(async () => ({ kind: 'ready' as const, snapshot: STALE_SNAPSHOT }))
    const refresh = vi.fn()
    ;(window as any).api = { ...(window as any).api, modelMetadata: { getSnapshot, getStatus, refresh } }

    try {
      setModelMetadataSnapshotForTests(null)
      const listener = vi.fn()
      const unsubscribe = subscribeModelMetadataStatus(listener)
      try {
        const initStarted = initModelMetadataRegistry()
        await waitFor(() => expect(getSnapshot).toHaveBeenCalledWith({ waitForStaleRefresh: true }))
        await act(async () => {
          rejectJoin(new Error('offline'))
          await initStarted
        })
        await expect(initStarted).resolves.toEqual(STALE_SNAPSHOT)
        expect(getModelMetadataStatus().kind).toBe('ready')
        expect(getModelMetadataStatus().snapshot).toEqual(STALE_SNAPSHOT)
        // loading -> warm ready; the failed join must not emit another transition.
        expect(listener).toHaveBeenCalledTimes(2)
        expect(refresh).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    } finally {
      delete (window as any).api.modelMetadata
      setModelMetadataSnapshotForTests(null)
    }
  })
})

describe('modelMetadata snapshot invalidation — generation-guarded adoption', () => {
  const NEW_SNAPSHOT: ModelMetadataSnapshot = {
    ...SNAPSHOT,
    fetchedAt: 2_000_000,
    models: {
      ...SNAPSHOT.models,
      'meta/muse-ember-1.1': {
        id: 'meta/muse-ember-1.1',
        name: 'Muse Ember 1.1',
        modalities: { input: ['text'], output: ['text'] }
      }
    }
  }
  const OLDER_SNAPSHOT: ModelMetadataSnapshot = { ...SNAPSHOT, fetchedAt: 500_000 }

  function subscribable() {
    let callback: (() => void) | null = null
    const onSnapshotChanged = vi.fn((cb: () => void) => {
      callback = cb
      return () => {
        callback = null
      }
    })
    return {
      onSnapshotChanged,
      fire: () => callback?.(),
      hasCallback: () => callback !== null
    }
  }

  function setSurface(surface: Record<string, unknown>): void {
    ;(window as any).api = { ...(window as any).api, modelMetadata: surface }
  }

  function clearSurface(): void {
    delete (window as any).api.modelMetadata
    setModelMetadataSnapshotForTests(null)
  }

  it('subscribes before bootstrap reads and a stale unavailable status cannot demote the invalidated snapshot', async () => {
    const sub = subscribable()
    let resolveStatus!: (value: unknown) => void
    const statusGate = new Promise<unknown>((resolve) => {
      resolveStatus = resolve
    })
    const getStatus = vi.fn(() => statusGate)
    const getSnapshot = vi.fn().mockResolvedValue(NEW_SNAPSHOT)
    setSurface({ getSnapshot, getStatus, onSnapshotChanged: sub.onSnapshotChanged })
    try {
      setModelMetadataSnapshotForTests(null)
      const initStarted = initModelMetadataRegistry()
      await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(1))
      // Subscription happened before the bootstrap read settles.
      expect(sub.onSnapshotChanged).toHaveBeenCalledTimes(1)
      expect(sub.hasCallback()).toBe(true)

      // Main publishes a newer catalog while getStatus is still in flight.
      await act(async () => {
        sub.fire()
      })
      await waitFor(() => expect(getModelMetadataStatus().snapshot).toEqual(NEW_SNAPSHOT))

      // The older bootstrap status resolves late as unavailable: guarded.
      await act(async () => {
        resolveStatus({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
        await initStarted
      })
      expect(getModelMetadataStatus().kind).toBe('ready')
      expect(getModelMetadataStatus().snapshot).toEqual(NEW_SNAPSHOT)
    } finally {
      clearSurface()
    }
  })

  it('an older plain read finishing after an invalidation cannot overwrite the newer re-read', async () => {
    const sub = subscribable()
    let resolveFirstRead!: (value: ModelMetadataSnapshot) => void
    const firstRead = new Promise<ModelMetadataSnapshot>((resolve) => {
      resolveFirstRead = resolve
    })
    const getSnapshot = vi
      .fn()
      .mockImplementationOnce(() => firstRead)
      .mockResolvedValue(NEW_SNAPSHOT)
    setSurface({ getSnapshot, onSnapshotChanged: sub.onSnapshotChanged })
    try {
      setModelMetadataSnapshotForTests(null)
      const initStarted = initModelMetadataRegistry()
      await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(1))

      await act(async () => {
        sub.fire()
      })
      await waitFor(() => expect(getModelMetadataStatus().snapshot).toEqual(NEW_SNAPSHOT))

      await act(async () => {
        resolveFirstRead(OLDER_SNAPSHOT)
        await initStarted
      })
      expect(getModelMetadataStatus().kind).toBe('ready')
      expect(getModelMetadataStatus().snapshot).toEqual(NEW_SNAPSHOT)
    } finally {
      clearSurface()
    }
  })

  it('a stale unavailable re-read during convergence cannot demote the invalidated snapshot', async () => {
    const sub = subscribable()
    let resolveReread!: (value: unknown) => void
    const rereadGate = new Promise<unknown>((resolve) => {
      resolveReread = resolve
    })
    const getStatus = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'loading', snapshot: null })
      .mockImplementationOnce(() => rereadGate)
    const getSnapshot = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(NEW_SNAPSHOT)
    const refresh = vi.fn().mockResolvedValue({ ok: true, fetchedAt: NEW_SNAPSHOT.fetchedAt })
    setSurface({ getSnapshot, getStatus, refresh, onSnapshotChanged: sub.onSnapshotChanged })
    try {
      setModelMetadataSnapshotForTests(null)
      const initStarted = initModelMetadataRegistry()
      await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2))

      await act(async () => {
        sub.fire()
      })
      await waitFor(() => expect(getModelMetadataStatus().snapshot).toEqual(NEW_SNAPSHOT))

      await act(async () => {
        resolveReread({ kind: 'unavailable', snapshot: null, reason: 'network-error' })
        await initStarted
      })
      expect(getModelMetadataStatus().kind).toBe('ready')
      expect(getModelMetadataStatus().snapshot).toEqual(NEW_SNAPSHOT)
      expect(refresh).toHaveBeenCalledTimes(1)
    } finally {
      clearSurface()
    }
  })

  it('coalesces a burst of invalidations during a re-read into one follow-up latest read', async () => {
    const sub = subscribable()
    const third: ModelMetadataSnapshot = { ...NEW_SNAPSHOT, fetchedAt: 3_000_000 }
    let resolveInvalidation!: (value: ModelMetadataSnapshot) => void
    const invalidationGate = new Promise<ModelMetadataSnapshot>((resolve) => {
      resolveInvalidation = resolve
    })
    const getSnapshot = vi
      .fn()
      .mockResolvedValueOnce(SNAPSHOT)
      .mockImplementationOnce(() => invalidationGate)
      .mockResolvedValue(third)
    setSurface({ getSnapshot, onSnapshotChanged: sub.onSnapshotChanged })
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toEqual(SNAPSHOT)
      expect(sub.hasCallback()).toBe(true)
      getSnapshot.mockClear()

      sub.fire()
      sub.fire()
      sub.fire()
      await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(1))
      // Cache-only latest read: no wait flag, no forced refresh surface.
      expect(getSnapshot).toHaveBeenCalledWith()

      await act(async () => {
        resolveInvalidation(NEW_SNAPSHOT)
      })
      await waitFor(() => expect(getModelMetadataStatus().snapshot).toEqual(third))
      expect(getSnapshot).toHaveBeenCalledTimes(2)
    } finally {
      clearSurface()
    }
  })

  it('keeps the current usable snapshot when an invalidation re-read fails', async () => {
    const sub = subscribable()
    const getSnapshot = vi.fn().mockResolvedValueOnce(SNAPSHOT).mockRejectedValue(new Error('ipc down'))
    setSurface({ getSnapshot, onSnapshotChanged: sub.onSnapshotChanged })
    try {
      setModelMetadataSnapshotForTests(null)
      await expect(initModelMetadataRegistry()).resolves.toEqual(SNAPSHOT)
      sub.fire()
      await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(2))
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(getModelMetadataStatus().kind).toBe('ready')
      expect(getModelMetadataStatus().snapshot).toEqual(SNAPSHOT)
    } finally {
      clearSurface()
    }
  })
})
