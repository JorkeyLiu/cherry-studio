import { setModelMetadataSnapshotForTests } from '@renderer/services/modelMetadata'
import type { ModelMetadataSnapshot } from '@shared/modelMetadata'
import { act, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ model, provider, size }: any) => (
    <div
      data-testid="model-avatar-stub"
      data-model-id={model?.id}
      data-provider-id={provider?.id ?? ''}
      data-size={size}
    />
  )
}))
vi.mock('@renderer/components/ErrorDetailModal', () => ({ showErrorDetailPopup: vi.fn() }))
vi.mock('@renderer/components/HealthStatusIndicator', () => ({
  HealthStatusIndicator: () => <div data-testid="health-stub" />
}))
vi.mock('@renderer/components/Layout', () => ({
  HStack: ({ children }: any) => <div>{children}</div>
}))
vi.mock('@renderer/utils/modelPresentation', async (importOriginal) => {
  const actual = (await importOriginal()) as { getModelPresentation: (model: any, provider: any) => any }
  return {
    ...actual,
    getModelPresentation: (...args: Parameters<typeof actual.getModelPresentation>) => {
      presentationSpy(...args)
      return actual.getModelPresentation(...args)
    }
  }
})
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return { ...actual, useTranslation: () => ({ t: (k: string) => k }) }
})

import ModelListItem from '../ModelListItem'

const presentationSpy = vi.hoisted(() => vi.fn())

const SNAPSHOT: ModelMetadataSnapshot = {
  source: 'models.dev',
  fetchedAt: 1,
  models: {
    'meta/muse-spark-1.3': {
      id: 'meta/muse-spark-1.3',
      name: 'Muse Spark 1.3',
      modalities: { input: ['text', 'image'], output: ['text'] }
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

const SERVING_ID = 'opencode-go/muse-spark-1.3-contributor'
const provider = { id: 'opencode-go', name: 'OpenCode Go' } as any
const makeModel = (name = SERVING_ID) => ({ id: SERVING_ID, name, provider: 'opencode-go', group: 'chat' }) as any

describe('ModelListItem presentation', () => {
  beforeEach(() => {
    setModelMetadataSnapshotForTests(null)
    presentationSpy.mockClear()
  })

  it('renders the projected name, original serving id, and capability icons together', () => {
    setModelMetadataSnapshotForTests(SNAPSHOT)
    render(
      <ModelListItem
        model={makeModel()}
        provider={provider}
        modelStatus={undefined}
        onEdit={() => {}}
        onRemove={() => {}}
      />
    )
    expect(screen.getByText('Muse Spark 1.3')).toBeInTheDocument()
    expect(screen.getByText(SERVING_ID)).toBeInTheDocument()
    expect(screen.getByTestId('modality-tag-image')).toBeInTheDocument()
    // The row owns exactly one display projection; name/tags/logo children
    // receive explicit values instead of resolving again.
    expect(presentationSpy).toHaveBeenCalledTimes(1)
  })

  it('preserves a custom name as primary and the original id as secondary', () => {
    setModelMetadataSnapshotForTests(SNAPSHOT)
    render(
      <ModelListItem
        model={makeModel('My Spark')}
        provider={provider}
        modelStatus={undefined}
        onEdit={() => {}}
        onRemove={() => {}}
      />
    )
    expect(screen.getByText('My Spark')).toBeInTheDocument()
    expect(screen.getByText(SERVING_ID)).toBeInTheDocument()
    expect(screen.queryByText('Muse Spark 1.3')).toBeNull()
  })

  it('updates an already-rendered row when the cached metadata status changes', () => {
    render(
      <ModelListItem
        model={makeModel()}
        provider={provider}
        modelStatus={undefined}
        onEdit={() => {}}
        onRemove={() => {}}
      />
    )
    // Before the cache arrives: raw row, no capability icons.
    expect(screen.getByText(SERVING_ID)).toBeInTheDocument()
    expect(screen.queryByText('Muse Spark 1.3')).toBeNull()
    expect(screen.queryByTestId('modality-tag-image')).toBeNull()

    act(() => {
      setModelMetadataSnapshotForTests(SNAPSHOT)
    })

    expect(screen.getByText('Muse Spark 1.3')).toBeInTheDocument()
    expect(screen.getByText(SERVING_ID)).toBeInTheDocument()
    expect(screen.getByTestId('modality-tag-image')).toBeInTheDocument()
  })
})
