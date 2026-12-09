import { setModelMetadataSnapshotForTests } from '@renderer/services/modelMetadata'
import type { Model, Provider } from '@renderer/types'
import type { ModelMetadataSnapshot } from '@shared/modelMetadata'
import { beforeEach, describe, expect, it } from 'vitest'

import { getModelPresentation } from '../modelPresentation'

const provider = (id: string, name: string): Provider =>
  ({ id, name, type: 'openai', apiKey: '', apiHost: 'https://proxy.example/v1', models: [] }) as unknown as Provider

const opencodeGo = provider('opencode-go', 'OpenCode Go')
const opendesign = provider('opendesign', 'OpenDesign')

/**
 * Installed rows from the reported screenshot: a namespaced serving id whose
 * catalog record is reached through the explicit `canonical_model_id` alias,
 * and a variant reached through the single-step suffix candidate.
 */
const SNAPSHOT: ModelMetadataSnapshot = {
  source: 'models.dev',
  fetchedAt: 1,
  models: {
    'meta/muse-spark-1.3': {
      id: 'meta/muse-spark-1.3',
      name: 'Muse Spark 1.3',
      modalities: { input: ['text', 'image'], output: ['text'] },
      toolCall: true
    },
    'deepseek/deepseek-v4.1-flash': {
      id: 'deepseek/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      modalities: { input: ['text', 'image'], output: ['text'] },
      toolCall: true,
      reasoning: true
    }
  } as never,
  providers: {
    'opencode-go': {
      api: '',
      name: 'OpenCode Go',
      models: {
        'muse-spark-1.3-contributor': {
          id: 'muse-spark-1.3-contributor',
          canonicalModelId: 'meta/muse-spark-1.3'
        }
      }
    }
  } as never
}

const makeModel = (id: string, providerId: string, name = id): Model =>
  ({ id, name, provider: providerId, group: providerId }) as unknown as Model

describe('getModelPresentation for installed model rows', () => {
  beforeEach(() => setModelMetadataSnapshotForTests(SNAPSHOT))

  it('projects the explicit-alias row to the default-like catalog name but keeps the original id', () => {
    const model = makeModel('opencode-go/muse-spark-1.3-contributor', 'opencode-go')
    const p = getModelPresentation(model, opencodeGo)
    expect(p.displayName).toBe('Muse Spark 1.3')
    expect(p.effective?.name).toBe('Muse Spark 1.3')
    expect(p.effective?.modalities?.input).toContain('image')
    expect(p.source).not.toBe('none')
    expect(p.model.id).toBe('opencode-go/muse-spark-1.3-contributor')
    expect(p.model.name).toBe('opencode-go/muse-spark-1.3-contributor')
  })

  it('projects the suffix-candidate row into the same display name and capabilities', () => {
    const model = makeModel('opendesign/deepseek-v4.1-flash-eco', 'opendesign')
    const p = getModelPresentation(model, opendesign)
    expect(p.displayName).toBe('DeepSeek V4.1 Flash')
    expect(p.effective?.modalities?.input).toEqual(['text', 'image'])
    expect(p.effective?.toolCall).toBe(true)
    expect(p.effective?.reasoning).toBe(true)
    expect(p.model.id).toBe('opendesign/deepseek-v4.1-flash-eco')
  })

  it('preserves a custom user name while still exposing effective capabilities', () => {
    const model = makeModel('opencode-go/muse-spark-1.3-contributor', 'opencode-go', 'My Spark')
    const p = getModelPresentation(model, opencodeGo)
    expect(p.displayName).toBe('My Spark')
    expect(p.effective?.modalities?.input).toContain('image')
  })

  it('fails open to the raw name/id when metadata is unavailable', () => {
    setModelMetadataSnapshotForTests(null)
    const model = makeModel('opencode-go/muse-spark-1.3-contributor', 'opencode-go')
    const p = getModelPresentation(model, opencodeGo)
    expect(p.displayName).toBe('opencode-go/muse-spark-1.3-contributor')
    expect(p.effective).toBeUndefined()
    expect(p.source).toBe('none')
  })
})
