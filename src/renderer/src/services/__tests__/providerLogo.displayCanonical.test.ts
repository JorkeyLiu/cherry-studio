import type { Model } from '@renderer/types'
import type { ModelMetadataSnapshot } from '@shared/modelMetadata'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }
}))

import { resolveCanonicalModelLogo } from '../providerLogo'

const SNAPSHOT: ModelMetadataSnapshot = {
  source: 'models.dev',
  fetchedAt: 1,
  models: {
    'moonshotai/kimi-k3': { id: 'moonshotai/kimi-k3' },
    'meta/muse-spark-1.3': { id: 'meta/muse-spark-1.3' },
    'deepseek/deepseek-v4.1-flash': { id: 'deepseek/deepseek-v4.1-flash' }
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

const makeModel = (id: string, provider = 'proxy-1'): Model => ({ id, name: id, provider, group: provider }) as Model

describe('resolveCanonicalModelLogo follows the display projection', () => {
  it('keeps the direct canonical lab', () => {
    expect(resolveCanonicalModelLogo(makeModel('kimi-k3'), SNAPSHOT)).toBe('moonshotai')
  })

  it('uses the canonical lab of an explicit serving alias', () => {
    expect(
      resolveCanonicalModelLogo(makeModel('opencode-go/muse-spark-1.3-contributor', 'opencode-go'), SNAPSHOT)
    ).toBe('meta')
  })

  it('uses the canonical lab of a single-step suffix candidate', () => {
    expect(resolveCanonicalModelLogo(makeModel('opendesign/deepseek-v4.1-flash-eco', 'opendesign'), SNAPSHOT)).toBe(
      'deepseek'
    )
  })

  it('stays null for unknown rows and absent snapshots (never the connection logo)', () => {
    expect(resolveCanonicalModelLogo(makeModel('custom-unknown-1'), SNAPSHOT)).toBeNull()
    expect(resolveCanonicalModelLogo(makeModel('kimi-k3'), null)).toBeNull()
    expect(resolveCanonicalModelLogo(undefined, SNAPSHOT)).toBeNull()
  })
})
