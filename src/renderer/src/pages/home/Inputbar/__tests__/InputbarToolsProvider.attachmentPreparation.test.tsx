/**
 * Composer attachment gating: the draft only drives preparation while the
 * "automatically compress uploaded images" switch is on.
 *
 * This suite is about the composer's decision, not about preparation itself
 * (covered by the AttachmentPreparation service tests):
 *
 * - switch off (the default): attaching a file starts nothing — no upload, no
 *   compression, no preparation state — so the send path stays the original one;
 * - switch on: an attached file is prepared immediately, and removing it
 *   releases what was prepared;
 * - switching on with a draft already full prepares it (the call is idempotent),
 *   and switching off releases the prepared copies instead of leaving them.
 *
 * The preparation store and the redux store are the mocked seams; the real
 * provider logic and the real file-draft state are under test.
 */
import type { FileMetadata } from '@renderer/types'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  prepare: vi.fn(),
  release: vi.fn(async (_ids: string | string[]) => {}),
  releaseAll: vi.fn(async () => {}),
  enabled: false
}))

vi.mock('@renderer/services/AttachmentPreparation', () => ({
  default: {
    prepare: (files: FileMetadata[]) => mockState.prepare(files),
    release: (ids: string | string[]) => mockState.release(ids),
    releaseAll: () => mockState.releaseAll()
  }
}))

// The provider reads one settings selector; the real slice module is heavy and
// its contract is covered by the settings store test.
vi.mock('@renderer/store/settings', () => ({
  selectAttachmentImagePreparationEnabled: (state: { settings: { attachmentImagePreparation?: boolean } }) =>
    state.settings.attachmentImagePreparation === true
}))

vi.mock('@renderer/store', () => ({
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({ settings: { attachmentImagePreparation: mockState.enabled } })
}))

const { InputbarToolsProvider, useInputbarTools } = await import('../context/InputbarToolsProvider')

function file(id: string): FileMetadata {
  return {
    id,
    name: `${id}.png`,
    origin_name: `${id}.png`,
    path: `/sources/${id}.png`,
    size: 4096,
    ext: '.png',
    type: 'image',
    created_at: '2024-05-01T10:00:00.000Z',
    count: 1
  }
}

/** Minimal draft surface: add/remove one attachment through the real dispatch. */
const Probe = () => {
  const { files, setFiles } = useInputbarTools()
  return (
    <>
      <button data-testid="add-a" onClick={() => setFiles((prev) => [...prev, file('a')])}>
        add-a
      </button>
      <button data-testid="remove-a" onClick={() => setFiles((prev) => prev.filter((entry) => entry.id !== 'a'))}>
        remove-a
      </button>
      <span data-testid="draft-count">{files.length}</span>
    </>
  )
}

function renderProvider() {
  return render(
    <InputbarToolsProvider actions={{ resizeTextArea: vi.fn(), addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
      <Probe />
    </InputbarToolsProvider>
  )
}

beforeEach(() => {
  mockState.prepare.mockClear()
  mockState.release.mockClear()
  mockState.releaseAll.mockClear()
  mockState.enabled = false
})

describe('composer attachment gating — switch off (default)', () => {
  it('starts nothing when a file is attached', () => {
    renderProvider()

    fireEvent.click(screen.getByTestId('add-a'))

    expect(screen.getByTestId('draft-count')).toHaveTextContent('1')
    // No early upload and no compression: the send path owns the file.
    expect(mockState.prepare).not.toHaveBeenCalled()
    // Nothing had been prepared, so turning things off has nothing to release.
    expect(mockState.release).not.toHaveBeenCalled()
  })

  it('does not prepare a draft that already holds files', () => {
    mockState.enabled = false
    render(
      <InputbarToolsProvider
        initialState={{ files: [file('a')] }}
        actions={{ resizeTextArea: vi.fn(), addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <Probe />
      </InputbarToolsProvider>
    )

    expect(mockState.prepare).not.toHaveBeenCalled()
  })
})

describe('composer attachment gating — switch on', () => {
  beforeEach(() => {
    mockState.enabled = true
  })

  it('prepares an attached file immediately', () => {
    renderProvider()

    fireEvent.click(screen.getByTestId('add-a'))

    expect(mockState.prepare).toHaveBeenCalledTimes(1)
    expect(mockState.prepare.mock.calls[0][0].map((entry: FileMetadata) => entry.id)).toEqual(['a'])
  })

  it('releases what was prepared when the attachment is removed', () => {
    renderProvider()

    fireEvent.click(screen.getByTestId('add-a'))
    fireEvent.click(screen.getByTestId('remove-a'))

    expect(mockState.release).toHaveBeenCalledTimes(1)
    expect(mockState.release.mock.calls[0][0]).toEqual(['a'])
    // Removal is not the toggle: the composer keeps preparing future files.
    expect(mockState.releaseAll).not.toHaveBeenCalled()
  })

  it('prepares a draft that was attached before the switch was turned on', () => {
    mockState.enabled = false
    const view = renderProvider()
    fireEvent.click(screen.getByTestId('add-a'))
    expect(mockState.prepare).not.toHaveBeenCalled()

    // The setting is turned on with the draft unchanged.
    mockState.enabled = true
    view.rerender(
      <InputbarToolsProvider actions={{ resizeTextArea: vi.fn(), addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <Probe />
      </InputbarToolsProvider>
    )

    expect(mockState.prepare).toHaveBeenCalledTimes(1)
    expect(mockState.prepare.mock.calls[0][0].map((entry: FileMetadata) => entry.id)).toEqual(['a'])
  })
})

describe('composer attachment gating — switching the setting off', () => {
  it('releases everything prepared for the draft', () => {
    mockState.enabled = true
    const view = renderProvider()
    fireEvent.click(screen.getByTestId('add-a'))
    expect(mockState.prepare).toHaveBeenCalledTimes(1)
    mockState.releaseAll.mockClear()

    mockState.enabled = false
    view.rerender(
      <InputbarToolsProvider actions={{ resizeTextArea: vi.fn(), addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <Probe />
      </InputbarToolsProvider>
    )

    // The draft keeps its attachment; only the prepared copies are dropped.
    expect(screen.getByTestId('draft-count')).toHaveTextContent('1')
    expect(mockState.releaseAll).toHaveBeenCalledTimes(1)
    // Nothing new is prepared while the switch is off.
    expect(mockState.prepare).toHaveBeenCalledTimes(1)
  })
})
