import type { Model, Provider } from '@renderer/types'
import { describe, expect, it } from 'vitest'

import { findOwningProvider, resolveExactProvider, setExactProviderResolver } from '../exactProviderResolver'

const makeProvider = (id: string, overrides: Partial<Provider> = {}): Provider =>
  ({ id, type: 'openai', name: id, apiKey: '', apiHost: '', models: [], ...overrides }) as Provider

const makeModel = (id: string, provider: string): Model => ({ id, name: id, provider, group: provider }) as Model

describe('findOwningProvider — canonical exact ownership primitive', () => {
  const defaultProvider = makeProvider('p-default')
  const disabledProvider = makeProvider('p-disabled', { enabled: false })

  it('resolves the exact owning entry, including a disabled entry', () => {
    const configured = [defaultProvider, disabledProvider]
    expect(findOwningProvider(makeModel('m', 'p-default'), configured)).toBe(defaultProvider)
    // A disabled entry still owns its models; enablement is an admission
    // decision owned elsewhere, never part of ownership identity.
    expect(findOwningProvider(makeModel('m', 'p-disabled'), configured)).toBe(disabledProvider)
  })

  it('never borrows another (e.g. the default) entry when the model owner is gone', () => {
    // A valid default entry exists in the configured list; the stale model
    // must still resolve to nothing instead of the default entry.
    expect(findOwningProvider(makeModel('stale-model', 'deleted-provider'), [defaultProvider])).toBeNull()
  })

  it('decides ownership by provider id only, never by model id or provider name', () => {
    const entryListingTheModel = makeProvider('p-default', { models: [makeModel('m', 'p-default')] })
    const otherEntryNamedLikeTheOwner = makeProvider('p-other', { name: 'p-default' })

    expect(findOwningProvider(makeModel('m', 'p-default'), [otherEntryNamedLikeTheOwner])).toBeNull()
    expect(findOwningProvider(makeModel('m', 'p-other'), [entryListingTheModel])).toBeNull()
  })

  it('returns null for a missing model, an empty provider id, or a missing list', () => {
    expect(findOwningProvider(undefined, [defaultProvider])).toBeNull()
    expect(findOwningProvider(null, [defaultProvider])).toBeNull()
    expect(findOwningProvider(makeModel('m', ''), [defaultProvider])).toBeNull()
    expect(findOwningProvider(makeModel('m', 'p-default'), [])).toBeNull()
    expect(findOwningProvider(makeModel('m', 'p-default'), undefined)).toBeNull()
    expect(findOwningProvider(makeModel('m', 'p-default'), null)).toBeNull()
  })
})

describe('exactProviderResolver — cycle-free synchronous exact match', () => {
  it('returns null without a registered resolver (never a silent fallback)', () => {
    setExactProviderResolver(null)
    expect(resolveExactProvider(makeModel('m', 'a'))).toBeNull()
    expect(resolveExactProvider(undefined)).toBeNull()
    expect(resolveExactProvider(null)).toBeNull()
    expect(resolveExactProvider(makeModel('m', ''))).toBeNull()
  })

  it('accepts only resolver results whose id equals the model provider', () => {
    const provider = makeProvider('a', { type: 'anthropic' })
    setExactProviderResolver((model) => (model?.provider === 'a' ? provider : undefined))
    try {
      expect(resolveExactProvider(makeModel('m', 'a'))).toBe(provider)
      expect(resolveExactProvider(makeModel('m', 'deleted'))).toBeNull()
    } finally {
      setExactProviderResolver(null)
    }
  })

  it('rejects mismatched ids and throwing resolvers as null without throwing', () => {
    const provider = makeProvider('a', { type: 'anthropic' })
    setExactProviderResolver(() => ({ ...provider, id: 'default-other' }) as Provider)
    try {
      expect(resolveExactProvider(makeModel('m', 'a'))).toBeNull()
    } finally {
      setExactProviderResolver(null)
    }

    setExactProviderResolver(() => {
      throw new Error('store down')
    })
    try {
      expect(resolveExactProvider(makeModel('m', 'a'))).toBeNull()
    } finally {
      setExactProviderResolver(null)
    }
  })
})
