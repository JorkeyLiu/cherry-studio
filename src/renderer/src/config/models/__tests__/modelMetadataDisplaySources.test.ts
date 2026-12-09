import {
  resolveReferenceServingForModel,
  setMetadataProviderResolver,
  setModelMetadataSnapshotForTests
} from '@renderer/services/modelMetadata'
import type { Model, Provider } from '@renderer/types'
import type { ModelMetadataSnapshot } from '@shared/modelMetadata'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getModelMetadataForDisplay,
  resolveExternalReasoningSupport,
  resolveExternalToolCallSupport,
  resolveExternalVisionSupport
} from '../modelMetadata'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }
}))

const providerOpenAI: Provider = {
  id: 'openai',
  type: 'openai',
  name: 'OpenAI',
  apiKey: '',
  apiHost: 'https://api.openai.com/v1',
  models: []
} as unknown as Provider

const customProvider: Provider = {
  id: 'custom',
  type: 'openai',
  name: 'Custom',
  apiKey: '',
  apiHost: 'https://custom.example/v1',
  models: []
} as unknown as Provider

const makeModel = (id: string, name = id, provider = 'openai'): Model =>
  ({ id, name, provider, group: provider }) as Model

const baseSnapshot: ModelMetadataSnapshot = {
  source: 'models.dev',
  fetchedAt: 1,
  models: {
    'openai/gpt-4': {
      id: 'openai/gpt-4',
      modalities: { input: ['text'], output: ['text'] },
      family: 'gpt',
      limits: { context: 128000 }
    },
    'openai/gpt-4o': {
      id: 'openai/gpt-4o',
      modalities: { input: ['text'], output: ['text'] },
      family: 'gpt',
      toolCall: true
    }
  },
  providers: {
    openai: {
      api: 'https://api.openai.com/v1',
      name: 'OpenAI',
      models: {
        'gpt-4': {
          id: 'gpt-4',
          name: 'GPT-4',
          description: 'serving desc',
          cost: { input: 1, output: 2 },
          effort: ['low']
        },
        'gpt-4o': {
          id: 'gpt-4o',
          name: 'GPT-4o',
          modalities: { input: ['text'], output: ['text'] }
        }
      }
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  setMetadataProviderResolver((m) => (m?.provider === 'openai' ? providerOpenAI : null))
  setModelMetadataSnapshotForTests(baseSnapshot)
})

describe('getModelMetadataForDisplay source honest mixed rule (model-centric)', () => {
  it('returns none when canonical is absent, even if a serving record exists elsewhere', () => {
    setModelMetadataSnapshotForTests({ source: 'models.dev', fetchedAt: 1, models: {}, providers: {} })
    const res = getModelMetadataForDisplay(makeModel('unknown-id'))
    expect(res.source).toBe('none')
    expect(res.canonical).toBeUndefined()
    expect(res.serving).toBeUndefined()
    expect(res.effective).toBeUndefined()
  })

  it('returns none when only a non-lab serving record exists without canonical', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {},
      providers: {
        openai: {
          api: 'https://api.openai.com/v1',
          name: 'OpenAI',
          models: {
            'only-serving': { id: 'only-serving', name: 'Only Serving', description: 'x' }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    // Model-centric reference requires canonical first: no canonical, no display.
    const res = getModelMetadataForDisplay(makeModel('only-serving'))
    expect(res.source).toBe('none')
    expect(res.effective).toBeUndefined()
  })

  it('returns canonical when canonical exists and reference serving does not', () => {
    // Unknown provider connection never controls the display result.
    setMetadataProviderResolver(() => null)
    const res2 = getModelMetadataForDisplay(makeModel('gpt-4', 'gpt-4', 'unknown-provider'))
    expect(res2.source).toBe('mixed')
    expect(res2.canonical).toBeDefined()
    expect(res2.serving).toBeDefined()
    // restore resolver for other tests
    setMetadataProviderResolver((m) => (m?.provider === 'openai' ? providerOpenAI : null))
    // Canonical without any reference serving entry stays canonical.
    const snapNoServing: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'openai/only-canonical': { id: 'openai/only-canonical', modalities: { input: ['text'], output: ['text'] } }
      },
      providers: { openai: { api: 'https://api.openai.com/v1', name: 'OpenAI', models: {} } }
    }
    setModelMetadataSnapshotForTests(snapNoServing)
    const res3 = getModelMetadataForDisplay(makeModel('only-canonical'))
    expect(res3.source).toBe('canonical')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('is independent of the user provider connection and API host', () => {
    const viaOfficial = getModelMetadataForDisplay(makeModel('gpt-4'), providerOpenAI)
    const viaCustom = getModelMetadataForDisplay(makeModel('gpt-4'), customProvider)
    const viaNull = getModelMetadataForDisplay(makeModel('gpt-4'), null)
    expect(viaOfficial.source).toBe('mixed')
    expect(viaCustom).toEqual(viaOfficial)
    expect(viaNull).toEqual(viaOfficial)
  })

  it('returns none when the canonical lab has no provider entry', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'nolab/model-z': { id: 'nolab/model-z', modalities: { input: ['text'], output: ['text'] } }
      },
      providers: {}
    }
    setModelMetadataSnapshotForTests(snap)
    const res = getModelMetadataForDisplay(makeModel('model-z'))
    expect(res.source).toBe('canonical')
    expect(res.serving).toBeUndefined()
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('returns mixed when both exist and reference serving has any field (including description/cost/effort)', () => {
    // baseSnapshot: openai/gpt-4 canonical + reference basename serving with description/cost/effort.
    const res = getModelMetadataForDisplay(makeModel('gpt-4'))
    expect(res.source).toBe('mixed')
    expect(res.canonical).toBeDefined()
    expect(res.serving).toBeDefined()
    expect(res.effective?.description).toBe('serving desc')
    expect(res.effective?.cost).toEqual({ input: 1, output: 2 })
    expect(res.effective?.effort).toEqual(['low'])

    // also when reference contributes only modalities
    const res2 = getModelMetadataForDisplay(makeModel('gpt-4o'))
    expect(res2.source).toBe('mixed')

    // reference with only description (simulate minimal reference)
    const snapDescOnly: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'openai/desc-only': { id: 'openai/desc-only', modalities: { input: ['text'], output: ['text'] } }
      },
      providers: {
        openai: {
          api: 'https://api.openai.com/v1',
          name: 'OpenAI',
          models: {
            'desc-only': { id: 'desc-only', description: 'only desc' }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snapDescOnly)
    const res3 = getModelMetadataForDisplay(makeModel('desc-only'))
    expect(res3.source).toBe('mixed')
    expect(res3.effective?.description).toBe('only desc')

    // reference with only cost
    const snapCostOnly: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'openai/cost-only': { id: 'openai/cost-only', modalities: { input: ['text'], output: ['text'] } }
      },
      providers: {
        openai: {
          api: 'https://api.openai.com/v1',
          name: 'OpenAI',
          models: {
            'cost-only': { id: 'cost-only', cost: { input: 5 } }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snapCostOnly)
    const res4 = getModelMetadataForDisplay(makeModel('cost-only'))
    expect(res4.source).toBe('mixed')

    // reference with only effort
    const snapEffortOnly: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'openai/effort-only': { id: 'openai/effort-only', modalities: { input: ['text'], output: ['text'] } }
      },
      providers: {
        openai: {
          api: 'https://api.openai.com/v1',
          name: 'OpenAI',
          models: {
            'effort-only': { id: 'effort-only', effort: ['medium'] }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snapEffortOnly)
    const res5 = getModelMetadataForDisplay(makeModel('effort-only'))
    expect(res5.source).toBe('mixed')

    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('resolves a unique exact display name for a differing official serving entry inside the canonical lab', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'deepseek/deepseek-v4.1-flash': {
          id: 'deepseek/deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          modalities: { input: ['text'], output: ['text'] }
        }
      },
      providers: {
        deepseek: {
          api: 'https://api.deepseek.example/v1',
          name: 'DeepSeek',
          models: {
            'deepseek-flash': { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', cost: { input: 3 } }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    const res = getModelMetadataForDisplay(makeModel('deepseek/deepseek-v4.1-flash'))
    expect(res.source).toBe('mixed')
    expect(res.serving?.id).toBe('deepseek-flash')
    expect(res.effective?.cost).toEqual({ input: 3 })
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('effective merges: reference serving wins, canonical fills missing', () => {
    const res = getModelMetadataForDisplay(makeModel('gpt-4'))
    // reference has name/description/cost/effort, canonical has family/limits
    expect(res.effective?.name).toBe('GPT-4')
    expect(res.effective?.family).toBe('gpt')
    expect(res.effective?.limits?.context).toBe(128000)
  })

  it('resolves the exact official serving ID to the same unified reference metadata as canonical (deepseek-flash)', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'deepseek/deepseek-v4.1-flash': {
          id: 'deepseek/deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          modalities: { input: ['text'], output: ['text'] },
          limits: { context: 128000, output: 32000 }
        }
      },
      providers: {
        deepseek: {
          api: 'https://api.deepseek.com/v1',
          name: 'DeepSeek',
          models: {
            'deepseek-flash': {
              id: 'deepseek-flash',
              name: 'DeepSeek V4.1 Flash',
              cost: { input: 0.15, output: 1.2 },
              limits: { context: 128000 },
              effort: ['low', 'medium']
            }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    const viaServing = getModelMetadataForDisplay(makeModel('deepseek-flash'))
    const viaCanonical = getModelMetadataForDisplay(makeModel('deepseek/deepseek-v4.1-flash'))
    // Same unified reference metadata: mixed source with official reference
    // cost/limits/effort, proving the Edit Model UI no longer shows no-data.
    expect(viaServing.source).toBe('mixed')
    expect(viaCanonical.source).toBe('mixed')
    expect(viaServing.canonical?.id).toBe('deepseek/deepseek-v4.1-flash')
    expect(viaServing.effective?.cost).toEqual({ input: 0.15, output: 1.2 })
    expect(viaServing.effective?.effort).toEqual(['low', 'medium'])
    expect(viaServing.effective).toEqual(viaCanonical.effective)
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('never rewrites the request Model.id and never uses editable name/group/apiHost', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'deepseek/deepseek-v4.1-flash': {
          id: 'deepseek/deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          modalities: { input: ['text'], output: ['text'] }
        }
      },
      providers: {
        deepseek: {
          api: 'https://api.deepseek.com/v1',
          name: 'DeepSeek',
          models: {
            'deepseek-flash': { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', cost: { input: 3 } }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    const model = { id: 'deepseek-flash', name: 'My Custom Name', provider: 'custom', group: 'custom-group' } as Model
    const customConn = {
      id: 'custom',
      type: 'openai',
      name: 'Custom',
      apiKey: '',
      apiHost: 'https://custom.example/v1',
      models: []
    } as unknown as Provider
    const res = getModelMetadataForDisplay(model, customConn)
    expect(res.source).toBe('mixed')
    expect(res.canonical?.id).toBe('deepseek/deepseek-v4.1-flash')
    // The caller's Model is untouched: request identity stays `deepseek-flash`.
    expect(model.id).toBe('deepseek-flash')
    expect(model.name).toBe('My Custom Name')
    // A misleading editable name/group/connection never changes the result.
    const misleading = {
      id: 'deepseek-flash',
      name: 'Something Else Entirely',
      provider: 'custom',
      group: 'other-group'
    } as Model
    expect(getModelMetadataForDisplay(misleading, customConn)).toEqual(res)
    expect(getModelMetadataForDisplay(misleading, null)).toEqual(res)
    expect(getModelMetadataForDisplay(misleading, providerOpenAI)).toEqual(res)
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('resolves a mirrored serving key when only one source yields a same-lab canonical candidate', () => {
    // Live models.dev reality: `deepseek-flash` exists under both `deepseek`
    // and the `302ai` mirror. Only `deepseek` yields a same-lab canonical
    // candidate (`deepseek/deepseek-v4.1-flash`); `302ai` has no `302ai/*`
    // canonical model, so the mirrored key still resolves to DeepSeek.
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'deepseek/deepseek-v4.1-flash': {
          id: 'deepseek/deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          modalities: { input: ['text'], output: ['text'] }
        }
      },
      providers: {
        deepseek: {
          api: 'https://api.deepseek.com/v1',
          name: 'DeepSeek',
          models: {
            'deepseek-flash': { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', cost: { input: 1 } }
          }
        },
        '302ai': {
          api: 'https://api.302.ai/v1',
          name: '302.AI',
          models: {
            'deepseek-flash': { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', cost: { input: 9 } }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    const res = getModelMetadataForDisplay(makeModel('deepseek-flash'))
    expect(res.source).toBe('mixed')
    expect(res.canonical?.id).toBe('deepseek/deepseek-v4.1-flash')
    expect(res.effective?.cost).toEqual({ input: 1 })
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('fails closed when two sources each yield distinct same-lab canonical candidates', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'lab-a/model-a': {
          id: 'lab-a/model-a',
          name: 'Name A',
          modalities: { input: ['text'], output: ['text'] }
        },
        'lab-b/model-b': {
          id: 'lab-b/model-b',
          name: 'Name B',
          modalities: { input: ['text'], output: ['text'] }
        }
      },
      providers: {
        'lab-a': {
          api: 'https://api.a.example/v1',
          name: 'Lab A',
          models: {
            'shared-serving': { id: 'shared-serving', name: 'Name A', cost: { input: 1 } }
          }
        },
        'lab-b': {
          api: 'https://api.b.example/v1',
          name: 'Lab B',
          models: {
            'shared-serving': { id: 'shared-serving', name: 'Name B', cost: { input: 2 } }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    const res = getModelMetadataForDisplay(makeModel('shared-serving'))
    expect(res.source).toBe('none')
    expect(res.effective).toBeUndefined()
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('fails closed on duplicate exact canonical names in the lab without folded fallback', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'lab-a/one': {
          id: 'lab-a/one',
          name: 'Case Model',
          modalities: { input: ['text'], output: ['text'] }
        },
        'lab-a/two': {
          id: 'lab-a/two',
          name: 'Case Model',
          modalities: { input: ['text'], output: ['text'] }
        }
      },
      providers: {
        'lab-a': {
          api: 'https://api.a.example/v1',
          name: 'Lab A',
          models: {
            'serving-x': { id: 'serving-x', name: 'Case Model', cost: { input: 1 } },
            'folded-only': { id: 'folded-only', name: 'case model', cost: { input: 2 } }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    // Exact-name ambiguity fails immediately and never falls through to the
    // folded-only candidate.
    const res = getModelMetadataForDisplay(makeModel('serving-x'))
    expect(res.source).toBe('none')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('recovers a folded-only unique official serving ID and rejects unsafe/empty inputs', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'lab-a/case-model': {
          id: 'lab-a/case-model',
          name: 'Case Model',
          modalities: { input: ['text'], output: ['text'] }
        }
      },
      providers: {
        'lab-a': {
          api: 'https://api.a.example/v1',
          name: 'Lab A',
          models: {
            'folded-serving': { id: 'folded-serving', name: 'case model', cost: { input: 4 } }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    const res = getModelMetadataForDisplay(makeModel('folded-serving'))
    expect(res.source).toBe('mixed')
    expect(res.canonical?.id).toBe('lab-a/case-model')
    expect(getModelMetadataForDisplay(makeModel('__proto__')).source).toBe('none')
    expect(getModelMetadataForDisplay(makeModel('')).source).toBe('none')
    expect(getModelMetadataForDisplay(makeModel('   ')).source).toBe('none')
    expect(getModelMetadataForDisplay(undefined).source).toBe('none')
    expect(getModelMetadataForDisplay(null).source).toBe('none')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('keeps direct canonical precedence and full-id/basename behavior', () => {
    const snap: ModelMetadataSnapshot = {
      source: 'models.dev',
      fetchedAt: 1,
      models: {
        'deepseek/deepseek-v4.1-flash': {
          id: 'deepseek/deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          modalities: { input: ['text'], output: ['text'] }
        },
        'deepseek/other-model': {
          id: 'deepseek/other-model',
          name: 'Other',
          modalities: { input: ['text'], output: ['text'] }
        }
      },
      providers: {
        deepseek: {
          api: 'https://api.deepseek.com/v1',
          name: 'DeepSeek',
          models: {
            'deepseek-flash': { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', cost: { input: 3 } }
          }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    // Direct full-id and basename inputs resolve without the reverse path.
    expect(getModelMetadataForDisplay(makeModel('deepseek/deepseek-v4.1-flash')).source).toBe('mixed')
    expect(getModelMetadataForDisplay(makeModel('deepseek-v4.1-flash')).source).toBe('mixed')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })
})

describe('explicit serving alias + candidate display assembly', () => {
  const museSnap: ModelMetadataSnapshot = {
    source: 'models.dev',
    fetchedAt: 1,
    models: {
      'meta/muse-ember-1.1': {
        id: 'meta/muse-ember-1.1',
        name: 'Muse Ember 1.1',
        modalities: { input: ['text', 'image'], output: ['text'] },
        toolCall: true,
        reasoning: true,
        limits: { context: 100000 }
      },
      'meta/muse-spark-1.3': {
        id: 'meta/muse-spark-1.3',
        name: 'Muse Spark 1.3',
        modalities: { input: ['text'], output: ['text'] },
        limits: { context: 200000 }
      },
      'deepseek/deepseek-v4.1-flash': {
        id: 'deepseek/deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        modalities: { input: ['text', 'image'], output: ['text'] },
        toolCall: true,
        reasoning: true,
        limits: { context: 128000 }
      }
    },
    providers: {
      kilo: {
        api: 'https://kilo.example/v1',
        name: 'Kilo',
        models: {
          'meta/muse-ember-1.1:free': {
            id: 'meta/muse-ember-1.1:free',
            name: 'Meta: Muse Ember 1.1 (free)',
            canonicalModelId: 'meta/muse-ember-1.1',
            cost: { input: 0, output: 0 }
          }
        }
      },
      'opencode-go': {
        api: 'https://opencode-go.example/v1',
        name: 'OpenCode Go',
        models: {
          'muse-spark-1.3-contributor': {
            id: 'muse-spark-1.3-contributor',
            name: 'OpenCode Go Muse Spark',
            canonicalModelId: 'meta/muse-spark-1.3',
            cost: { input: 111, output: 111 },
            limits: { context: 300000, output: 50000 }
          }
        }
      },
      meta: {
        api: 'https://api.meta.example/v1',
        name: 'Meta',
        models: {
          'muse-ember-1.1': { id: 'muse-ember-1.1', name: 'Muse Ember 1.1', cost: { input: 9, output: 9 } },
          'muse-spark-1.3-contributor': {
            id: 'muse-spark-1.3-contributor',
            name: 'Muse Spark 1.3 Contributor',
            canonicalModelId: 'meta/muse-spark-1.3',
            cost: { input: 0, output: 0 }
          },
          'muse-spark-1.3': { id: 'muse-spark-1.3', name: 'Muse Spark 1.3', cost: { input: 5, output: 5 } }
        }
      }
    }
  }

  it('confirms muse-ember-1.1:free explicitly and selects that exact provider record', () => {
    setModelMetadataSnapshotForTests(museSnap)
    const res = getModelMetadataForDisplay(makeModel('muse-ember-1.1:free'))
    expect(res.matchedCanonicalId).toBe('meta/muse-ember-1.1')
    expect(res.candidateCanonicalId).toBeUndefined()
    expect(res.canonical?.id).toBe('meta/muse-ember-1.1')
    // Exact (kilo, meta/muse-ember-1.1:free) pair: that record's own price (0),
    // never the canonical-lab base price (9).
    expect(res.serving?.cost).toEqual({ input: 0, output: 0 })
    expect(res.effective?.cost).toEqual({ input: 0, output: 0 })
    expect(res.referenceModelId).toBe('meta/muse-ember-1.1:free')
    expect(res.source).toBe('mixed')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('uses the contributor variant own canonical-lab record, not the base price', () => {
    setModelMetadataSnapshotForTests(museSnap)
    const res = getModelMetadataForDisplay(makeModel('muse-spark-1.3-contributor'))
    expect(res.matchedCanonicalId).toBe('meta/muse-spark-1.3')
    expect(res.serving?.cost).toEqual({ input: 0, output: 0 })
    expect(res.effective?.cost).toEqual({ input: 0, output: 0 })
    expect(res.source).toBe('mixed')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('recovers opencode-go/muse-spark-1.3-contributor via known-source join and shows the exact selected record', () => {
    setModelMetadataSnapshotForTests(museSnap)
    const res = getModelMetadataForDisplay(makeModel('opencode-go/muse-spark-1.3-contributor'))
    expect(res.matchedCanonicalId).toBe('meta/muse-spark-1.3')
    expect(res.candidateCanonicalId).toBeUndefined()
    // Exact (opencode-go, serving key) pair: that record's own name, price,
    // and limits, never the meta-lab variant (0) or the base record (5).
    expect(res.serving?.cost).toEqual({ input: 111, output: 111 })
    expect(res.effective?.cost).toEqual({ input: 111, output: 111 })
    expect(res.effective?.name).toBe('OpenCode Go Muse Spark')
    expect(res.effective?.limits).toEqual({ context: 300000, output: 50000 })
    expect(res.referenceModelId).toBe('opencode-go/muse-spark-1.3-contributor')
    expect(res.source).toBe('mixed')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('projects deepseek-v4.1-flash-eco candidate facts with the selected record price and untouched strict capabilities', () => {
    const snap = structuredClone(museSnap)
    const canonical = snap.models['deepseek/deepseek-v4.1-flash']
    delete canonical.limits
    canonical.knowledgeCutoff = '2025-01'
    canonical.releaseDate = '2025-06-01'
    snap.providers.deepseek = {
      api: 'https://api.deepseek.example/v1',
      name: 'DeepSeek',
      models: {
        'deepseek-v4.1-flash': {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          cost: { input: 7, output: 7 },
          limits: { context: 999000, output: 64000 }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    // Namespaced -eco form (the screenshot shape) resolves the same candidate.
    const res = getModelMetadataForDisplay(makeModel('opendesign/deepseek-v4.1-flash-eco'))
    expect(res.candidateCanonicalId).toBe('deepseek/deepseek-v4.1-flash')
    expect(res.matchedCanonicalId).toBeUndefined()
    expect(res.canonical?.id).toBe('deepseek/deepseek-v4.1-flash')
    // Capabilities/modalities from canonical; context/output limits from the
    // canonical-lab reference (canonical provides none); dates from canonical.
    expect(res.effective?.modalities?.input).toEqual(['text', 'image'])
    expect(res.effective?.toolCall).toBe(true)
    expect(res.effective?.reasoning).toBe(true)
    expect(res.effective?.limits).toEqual({ context: 999000, output: 64000 })
    expect(res.effective?.knowledgeCutoff).toBe('2025-01')
    expect(res.effective?.releaseDate).toBe('2025-06-01')
    // The chosen canonical-lab reference record supplies its own price (7);
    // no other record's price is borrowed.
    expect(res.serving?.cost).toEqual({ input: 7, output: 7 })
    expect(res.effective?.cost).toEqual({ input: 7, output: 7 })
    expect(res.referenceModelId).toBe('deepseek/deepseek-v4.1-flash')
    expect(res.source).toBe('mixed')
    // Same-record only: with no cost on that record, the candidate shows no
    // price at all (canonical supplies no cost by design).
    const unpriced = structuredClone(snap)
    delete unpriced.providers.deepseek.models!['deepseek-v4.1-flash'].cost
    setModelMetadataSnapshotForTests(unpriced)
    const noPrice = getModelMetadataForDisplay(makeModel('opendesign/deepseek-v4.1-flash-eco'))
    expect(noPrice.candidateCanonicalId).toBe('deepseek/deepseek-v4.1-flash')
    expect(noPrice.serving).toBeDefined()
    expect(noPrice.serving?.cost).toBeUndefined()
    expect(noPrice.effective?.cost).toBeUndefined()
    setModelMetadataSnapshotForTests(snap)
    // Candidate reference is not authoritative serving and strict capability
    // resolution (direct canonical only) stays unknown.
    expect(resolveReferenceServingForModel(makeModel('opendesign/deepseek-v4.1-flash-eco'))).toBeUndefined()
    expect(resolveExternalVisionSupport(makeModel('opendesign/deepseek-v4.1-flash-eco'))).toBeUndefined()
    expect(resolveExternalToolCallSupport(makeModel('opendesign/deepseek-v4.1-flash-eco'))).toBeUndefined()
    expect(resolveExternalReasoningSupport(makeModel('opendesign/deepseek-v4.1-flash-eco'))).toBeUndefined()
    expect(resolveExternalVisionSupport(makeModel('deepseek/deepseek-v4.1-flash'))).toBe(true)
    setModelMetadataSnapshotForTests(museSnap)
    const direct = getModelMetadataForDisplay(makeModel('deepseek/deepseek-v4.1-flash'))
    expect(direct.matchedCanonicalId).toBe('deepseek/deepseek-v4.1-flash')
    expect(direct.effective?.limits?.context).toBe(128000)
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('returns no identifier at all when explicit mappings conflict', () => {
    const conflict = structuredClone(museSnap)
    conflict.providers.meta.models!['muse-spark-1.3-contributor'].canonicalModelId = 'meta/muse-ember-1.1'
    conflict.providers.kilo.models!['muse-spark-1.3-contributor'] = {
      id: 'muse-spark-1.3-contributor',
      canonicalModelId: 'meta/muse-spark-1.3'
    }
    setModelMetadataSnapshotForTests(conflict)
    const res = getModelMetadataForDisplay(makeModel('muse-spark-1.3-contributor'))
    expect(res.source).toBe('none')
    expect(res.matchedCanonicalId).toBeUndefined()
    expect(res.candidateCanonicalId).toBeUndefined()
    expect(res.effective).toBeUndefined()
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('resolves the exact raw namespaced key via its sole precise record', () => {
    setModelMetadataSnapshotForTests(museSnap)
    const res = getModelMetadataForDisplay(makeModel('meta/muse-ember-1.1:free'))
    expect(res.matchedCanonicalId).toBe('meta/muse-ember-1.1')
    expect(res.serving?.cost).toEqual({ input: 0, output: 0 })
    expect(res.referenceModelId).toBe('meta/muse-ember-1.1:free')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('confirms canonical identity from a foreign-source exact tail without selecting its record', () => {
    setModelMetadataSnapshotForTests(museSnap)
    for (const id of ['openrouter/meta/muse-ember-1.1:free', 'some-wrapper/meta/muse-ember-1.1:free']) {
      const res = getModelMetadataForDisplay(makeModel(id))
      expect(res.matchedCanonicalId).toBe('meta/muse-ember-1.1')
      expect(res.candidateCanonicalId).toBeUndefined()
      expect(res.canonical?.id).toBe('meta/muse-ember-1.1')
      // Tail evidence is not source qualification: canonical fallback, no foreign price.
      expect(res.serving).toBeUndefined()
      expect(res.effective?.cost).toBeUndefined()
      expect(res.referenceModelId).toBe('meta/muse-ember-1.1')
      expect(resolveExternalVisionSupport(makeModel(id))).toBeUndefined()
      expect(resolveReferenceServingForModel(makeModel(id))).toBeUndefined()
    }
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('prefers the source-qualified record and falls back canonically when unqualified sources multiply', () => {
    const snap = structuredClone(museSnap)
    snap.providers.openrouter = {
      api: 'https://openrouter.example/v1',
      name: 'OpenRouter',
      models: {
        'meta/muse-ember-1.1:free': {
          id: 'meta/muse-ember-1.1:free',
          name: 'OpenRouter Muse Ember Free',
          canonicalModelId: 'meta/muse-ember-1.1',
          cost: { input: 42, output: 42 }
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    const qualified = getModelMetadataForDisplay(makeModel('openrouter/meta/muse-ember-1.1:free'))
    expect(qualified.matchedCanonicalId).toBe('meta/muse-ember-1.1')
    expect(qualified.effective?.cost).toEqual({ input: 42, output: 42 })
    expect(qualified.effective?.name).toBe('OpenRouter Muse Ember Free')
    expect(qualified.referenceModelId).toBe('meta/muse-ember-1.1:free')
    const unqualified = getModelMetadataForDisplay(makeModel('unknown-wrapper/meta/muse-ember-1.1:free'))
    expect(unqualified.matchedCanonicalId).toBe('meta/muse-ember-1.1')
    expect(unqualified.serving).toBeUndefined()
    expect(unqualified.effective?.cost).toBeUndefined()
    expect(unqualified.referenceModelId).toBe('meta/muse-ember-1.1')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })

  it('blocks on conflicting exact-tail canonical claims and rejects wrong-namespace adoption', () => {
    const snap = structuredClone(museSnap)
    snap.providers.openrouter = {
      api: 'https://openrouter.example/v1',
      name: 'OpenRouter',
      models: {
        'meta/muse-ember-1.1:free': {
          id: 'meta/muse-ember-1.1:free',
          canonicalModelId: 'meta/muse-spark-1.3'
        }
      }
    }
    setModelMetadataSnapshotForTests(snap)
    expect(getModelMetadataForDisplay(makeModel('openrouter/meta/muse-ember-1.1:free')).source).toBe('none')
    expect(getModelMetadataForDisplay(makeModel('wronglab/muse-ember-1.1:free')).source).toBe('none')
    setModelMetadataSnapshotForTests(baseSnapshot)
  })
})
