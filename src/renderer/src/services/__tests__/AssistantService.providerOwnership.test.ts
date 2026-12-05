/**
 * Focused ownership regression for store-based renderer resolution:
 *
 * - a selected model always resolves its EXACT owning provider entry, including
 *   a disabled entry;
 * - a model whose owning entry was deleted/never configured resolves to nothing
 *   even when the store has a valid default model with a valid provider entry
 *   (no borrowing of the default entry);
 * - choosing the default model stays an explicit caller action: when no model
 *   is selected the existing default path still resolves the default owner.
 */
import type { Assistant, Model, Provider } from '@renderer/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { storeState } = vi.hoisted(() => {
  const state = {
    llm: {
      providers: [] as Provider[],
      defaultModel: undefined as Model | undefined,
      quickModel: undefined as Model | undefined,
      translateModel: undefined as Model | undefined
    },
    assistants: { assistantDefaults: { settings: {} }, assistants: [] as Assistant[] },
    settings: { translateModelPrompt: '' }
  }
  return { storeState: state }
})

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))

vi.mock('@renderer/i18n', () => ({ default: { t: (key: string) => key } }))

vi.mock('@renderer/config/models', () => ({
  getModelSupportedReasoningEffortOptions: vi.fn()
}))

vi.mock('@renderer/config/models/qwen', () => ({ isQwenMTModel: vi.fn(() => false) }))

vi.mock('@renderer/config/translate', () => ({ UNKNOWN: { langCode: 'unknown', value: 'unknown' } }))

vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  ensureOrdinaryTopicOwnership: vi.fn()
}))

vi.mock('@renderer/store/assistants', () => ({ addAssistant: vi.fn() }))

vi.mock('@renderer/store', () => ({
  __esModule: true,
  default: { getState: () => storeState, dispatch: vi.fn() },
  useAppDispatch: vi.fn(),
  useAppSelector: vi.fn()
}))

vi.mock('@renderer/hooks/useStore', () => ({
  getStoreProviders: () => storeState.llm.providers
}))

import { getAssistantProvider, getDefaultModel, getDefaultProvider, getProviderByModel } from '../AssistantService'

const makeProvider = (id: string, overrides: Partial<Provider> = {}): Provider =>
  ({ id, type: 'openai', name: id, apiKey: '', apiHost: '', models: [], ...overrides }) as Provider

const makeModel = (id: string, provider: string): Model => ({ id, name: id, provider, group: provider }) as Model

const defaultProvider = makeProvider('p-default')
const disabledProvider = makeProvider('p-disabled', { enabled: false })
const defaultModel = makeModel('default-model', 'p-default')

beforeEach(() => {
  storeState.llm.providers = [defaultProvider, disabledProvider]
  storeState.llm.defaultModel = defaultModel
})

describe('getProviderByModel — exact ownership for a selected model', () => {
  it('resolves the exact owning entry, including a disabled entry', () => {
    expect(getProviderByModel(makeModel('m', 'p-disabled'))).toBe(disabledProvider)
    expect(getProviderByModel(defaultModel)).toBe(defaultProvider)
  })

  it('never borrows the default entry when the selected model owner is deleted (valid default exists)', () => {
    // Precondition: a valid default model with a valid owning entry exists.
    expect(getDefaultProvider()).toBe(defaultProvider)
    expect(getProviderByModel(getDefaultModel())).toBe(defaultProvider)

    expect(getProviderByModel(makeModel('stale-model', 'deleted-provider'))).toBeUndefined()
  })

  it('keeps manually configured model ids requestable through their owning entry (no catalog gate)', () => {
    const customProvider = makeProvider('my-openai')
    storeState.llm.providers = [defaultProvider, customProvider]

    const manualModel = makeModel('my-renamed-unknown-1', 'my-openai')
    expect(getProviderByModel(manualModel)).toBe(customProvider)
  })
})

describe('getAssistantProvider — selected model exact, explicit default only when unselected', () => {
  it('returns undefined for a stale selected model instead of the default provider', () => {
    const assistant = { id: 'a1', model: makeModel('stale-model', 'deleted-provider') } as Assistant
    expect(getAssistantProvider(assistant)).toBeUndefined()
  })

  it('returns the exact owner of the selected model', () => {
    const assistant = { id: 'a1', model: makeModel('m', 'p-disabled') } as Assistant
    expect(getAssistantProvider(assistant)).toBe(disabledProvider)
  })

  it('keeps the explicit default when the assistant carries no selected model', () => {
    const assistant = { id: 'a1' } as Assistant
    expect(getAssistantProvider(assistant)).toBe(defaultProvider)
  })
})

describe('explicit default path', () => {
  it('resolves the configured default model owner and degrades to nothing when it is gone', () => {
    expect(getDefaultProvider()).toBe(defaultProvider)

    storeState.llm.defaultModel = makeModel('default-model', 'deleted-provider')
    expect(getDefaultProvider()).toBeUndefined()
  })
})
