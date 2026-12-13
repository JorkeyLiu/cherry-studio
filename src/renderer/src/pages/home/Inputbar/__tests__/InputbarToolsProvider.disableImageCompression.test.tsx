/**
 * Composer attachment gating: the draft drives preparation while automatic
 * image compression is enabled (the default), and stops as soon as the
 * disable-image-compression opt-out is on.
 *
 * This suite is about the composer's decision, not about preparation itself
 * (covered by the AttachmentPreparation service tests):
 *
 * - default: an attached file is prepared immediately, and removing it
 *   releases what was prepared; a draft already holding files is prepared too;
 * - opt-out on: attaching a file starts nothing — no upload, no compression,
 *   no preparation state — so the send path stays the original one; turning
 *   the opt-out on with an existing prepared draft releases those copies;
 * - turning the opt-out back off prepares a draft that was attached while
 *   compression was disabled (the call is idempotent).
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
  disabled: false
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
  selectDisableImageCompression: (state: { settings: { disableImageCompression?: boolean } }) =>
    state.settings.disableImageCompression === true
}))

vi.mock('@renderer/store', () => ({
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({ settings: { disableImageCompression: mockState.disabled } })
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
  mockState.disabled = false
})

describe('composer attachment gating — compression enabled (default)', () => {
  it('prepares an attached file immediately', () => {
    renderProvider()

    fireEvent.click(screen.getByTestId('add-a'))

    expect(screen.getByTestId('draft-count')).toHaveTextContent('1')
    expect(mockState.prepare).toHaveBeenCalledTimes(1)
    expect(mockState.prepare.mock.calls[0][0].map((entry: FileMetadata) => entry.id)).toEqual(['a'])
  })

  it('prepares a draft that already holds files', () => {
    render(
      <InputbarToolsProvider
        initialState={{ files: [file('a')] }}
        actions={{ resizeTextArea: vi.fn(), addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <Probe />
      </InputbarToolsProvider>
    )

    expect(mockState.prepare).toHaveBeenCalledTimes(1)
  })

  it('releases what was prepared when the attachment is removed', () => {
    renderProvider()

    fireEvent.click(screen.getByTestId('add-a'))
    fireEvent.click(screen.getByTestId('remove-a'))

    expect(mockState.release).toHaveBeenCalledTimes(1)
    expect(mockState.release.mock.calls[0][0]).toEqual(['a'])
    // Removal is not the opt-out: the composer keeps preparing future files.
    expect(mockState.releaseAll).not.toHaveBeenCalled()
  })
})

describe('composer attachment gating — compression disabled (opt-out on)', () => {
  beforeEach(() => {
    mockState.disabled = true
  })

  it('starts nothing when a file is attached', () => {
    renderProvider()

    fireEvent.click(screen.getByTestId('add-a'))

    expect(screen.getByTestId('draft-count')).toHaveTextContent('1')
    // No early upload and no compression: the send path owns the file.
    expect(mockState.prepare).not.toHaveBeenCalled()
    expect(mockState.release).not.toHaveBeenCalled()
  })

  it('does not prepare a draft that already holds files', () => {
    render(
      <InputbarToolsProvider
        initialState={{ files: [file('a')] }}
        actions={{ resizeTextArea: vi.fn(), addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <Probe />
      </InputbarToolsProvider>
    )

    expect(mockState.prepare).not.toHaveBeenCalled()
  })

  it('releases everything prepared when the opt-out is turned on', () => {
    mockState.disabled = false
    const view = renderProvider()
    fireEvent.click(screen.getByTestId('add-a'))
    expect(mockState.prepare).toHaveBeenCalledTimes(1)
    mockState.releaseAll.mockClear()

    mockState.disabled = true
    view.rerender(
      <InputbarToolsProvider actions={{ resizeTextArea: vi.fn(), addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <Probe />
      </InputbarToolsProvider>
    )

    // The draft keeps its attachment; only the prepared copies are dropped.
    expect(screen.getByTestId('draft-count')).toHaveTextContent('1')
    expect(mockState.releaseAll).toHaveBeenCalledTimes(1)
    // Nothing new is prepared while compression is disabled.
    expect(mockState.prepare).toHaveBeenCalledTimes(1)
  })
})

describe('composer attachment gating — turning compression back on', () => {
  it('prepares a draft that was attached while compression was disabled', () => {
    mockState.disabled = true
    const view = renderProvider()
    fireEvent.click(screen.getByTestId('add-a'))
    expect(mockState.prepare).not.toHaveBeenCalled()

    // The opt-out is turned off with the draft unchanged.
    mockState.disabled = false
    view.rerender(
      <InputbarToolsProvider actions={{ resizeTextArea: vi.fn(), addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <Probe />
      </InputbarToolsProvider>
    )

    expect(mockState.prepare).toHaveBeenCalledTimes(1)
    expect(mockState.prepare.mock.calls[0][0].map((entry: FileMetadata) => entry.id)).toEqual(['a'])
  })
})
