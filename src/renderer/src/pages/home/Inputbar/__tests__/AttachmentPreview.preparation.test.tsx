/**
 * Composer attachment chips — visible preparation state, spinner-only name,
 * and tooltip size.
 *
 * While preparation is running the chip shows only the spinner in place of the
 * file name; the name returns once the attachment is ready (or failed, so the
 * user can still recognise and remove it). The chip's accessible name is always
 * the full file name, and the tooltip keeps its name + size structure: source
 * size until ready, stored size afterwards.
 *
 * The preparation store is mocked: this suite is about what the chips render,
 * not about when preparation runs (that is covered by the service tests).
 */
import type { FileMetadata } from '@renderer/types'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

type PreparationEntry = { status: 'preparing' | 'ready' | 'failed'; preparedSize?: number }

const mockState = vi.hoisted(() => ({
  statuses: new Map<string, { status: 'preparing' | 'ready' | 'failed'; preparedSize?: number }>()
}))

/** Draft-id keyed preparation snapshot, in the shape the hook hands back. */
function statusMap(entries: Record<string, PreparationEntry>): Map<string, PreparationEntry> {
  return new Map(Object.entries(entries))
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('../hooks/useAttachmentPreparation', () => ({
  useAttachmentPreparationStatuses: () => mockState.statuses
}))

vi.mock('@renderer/hooks/useAttachment', () => ({
  useAttachment: () => ({ preview: vi.fn() })
}))

vi.mock('@renderer/components/ConfirmDialog', () => ({ default: () => null }))

vi.mock('@renderer/components/MediaAttachmentPreview', () => ({
  default: ({ file }: { file: FileMetadata }) => <div data-testid="media-preview">{file.origin_name}</div>
}))

vi.mock('@renderer/services/FileManager', () => ({
  default: {
    formatFileName: (file: FileMetadata) => file.origin_name,
    getSafePath: (file: FileMetadata) => file.path
  }
}))

// Echoes the byte count so the assertions can tell the source size apart from
// the size of the stored (possibly re-encoded) file.
vi.mock('@renderer/utils', () => ({ formatFileSize: (size: number) => `${size} B` }))

vi.mock('@renderer/utils/mediaAttachment', () => ({
  getMediaKind: (file: FileMetadata) => (file.ext === '.mp3' ? 'audio' : file.ext === '.mp4' ? 'video' : null),
  toMediaFileUrl: (path: string) => `app://${path}`
}))

const { default: AttachmentPreview } = await import('../AttachmentPreview')

function file(overrides: Partial<FileMetadata> = {}): FileMetadata {
  return {
    id: 'draft-1',
    name: 'photo.png',
    origin_name: 'photo.png',
    path: '/sources/photo.png',
    size: 4096,
    ext: '.png',
    type: 'image',
    created_at: '2024-05-01T10:00:00.000Z',
    count: 1,
    ...overrides
  }
}

/** Hovers the chip so antd renders the tooltip content into the document. */
function hoverChip(): void {
  fireEvent.mouseEnter(screen.getByLabelText('photo.png'))
}

describe('AttachmentPreview — preparation state', () => {
  it('shows only a spinner while the upload boundary is still running', () => {
    mockState.statuses = statusMap({ 'draft-1': { status: 'preparing' } })

    render(<AttachmentPreview files={[file()]} setFiles={vi.fn()} />)

    expect(screen.queryByText('photo.png')).toBeNull()
    expect(screen.getByLabelText('photo.png')).toHaveAttribute('title', 'photo.png')
    const badge = screen.getByTestId('attachment-preparation-preparing')
    expect(badge).toHaveAttribute('aria-label', 'chat.input.attachment_preparation.preparing')
    expect(badge.querySelector('.anticon-spin')).not.toBeNull()
    expect(document.querySelectorAll('.anticon-spin')).toHaveLength(1)
    expect(screen.queryByTestId('attachment-preparation-failed')).toBeNull()
  })

  it('keeps the chip removable while it is preparing', () => {
    mockState.statuses = statusMap({ 'draft-1': { status: 'preparing' } })
    const setFiles = vi.fn()

    render(<AttachmentPreview files={[file()]} setFiles={setFiles} />)

    fireEvent.click(screen.getByLabelText('close'))
    expect(setFiles).toHaveBeenCalledTimes(1)
    expect(setFiles).toHaveBeenCalledWith([])
  })

  it('shows a failed indicator for an attachment that cannot be sent', () => {
    mockState.statuses = statusMap({ 'draft-1': { status: 'failed' } })

    render(<AttachmentPreview files={[file()]} setFiles={vi.fn()} />)

    const badge = screen.getByTestId('attachment-preparation-failed')
    expect(badge).toHaveAttribute('aria-label', 'chat.input.attachment_preparation.failed')
    expect(screen.queryByTestId('attachment-preparation-preparing')).toBeNull()
    // A failed attachment keeps its name so it can be identified and removed.
    expect(screen.getByText('photo.png')).toBeInTheDocument()
    expect(document.querySelector('.anticon-spin')).toBeNull()
  })

  it('shows the file name without a spinner for a ready attachment', () => {
    mockState.statuses = statusMap({ 'draft-1': { status: 'ready', preparedSize: 512 } })

    render(<AttachmentPreview files={[file()]} setFiles={vi.fn()} />)

    expect(screen.queryByTestId('attachment-preparation-preparing')).toBeNull()
    expect(screen.queryByTestId('attachment-preparation-failed')).toBeNull()
    // The attachment itself is still rendered.
    expect(screen.getByText('photo.png')).toBeInTheDocument()
    expect(document.querySelector('.anticon-spin')).toBeNull()
  })

  it('shows the file name when preparation never ran', () => {
    mockState.statuses = new Map()

    render(<AttachmentPreview files={[file()]} setFiles={vi.fn()} />)

    expect(screen.getByText('photo.png')).toBeInTheDocument()
    expect(document.querySelector('.anticon-spin')).toBeNull()
  })

  it('shows the state on a media draft row and still removes it', () => {
    mockState.statuses = statusMap({ 'draft-2': { status: 'preparing' } })
    const keep = file({ id: 'draft-1', origin_name: 'photo.png' })
    const media = file({ id: 'draft-2', name: 'clip.mp3', origin_name: 'clip.mp3', ext: '.mp3', type: 'audio' })
    const setFiles = vi.fn()

    render(<AttachmentPreview files={[keep, media]} setFiles={setFiles} />)

    expect(screen.getByTestId('draft-media-item')).toBeInTheDocument()
    expect(screen.getByTestId('attachment-preparation-preparing')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'message.attachments.remove_attachment' }))

    expect(setFiles).toHaveBeenCalledTimes(1)
    expect(setFiles.mock.calls[0][0]).toEqual([keep])
  })
})

describe('AttachmentPreview — tooltip size', () => {
  it('shows the stored size once preparation is ready', async () => {
    mockState.statuses = statusMap({ 'draft-1': { status: 'ready', preparedSize: 512 } })

    render(<AttachmentPreview files={[file({ size: 4096 })]} setFiles={vi.fn()} />)
    hoverChip()

    expect(await screen.findByText('512 B')).toBeInTheDocument()
    expect(screen.queryByText('4096 B')).toBeNull()
  })

  it.each(['preparing', 'failed'] as const)('keeps the source size while %s', async (status) => {
    mockState.statuses = statusMap({ 'draft-1': { status } })

    render(<AttachmentPreview files={[file({ size: 4096 })]} setFiles={vi.fn()} />)
    hoverChip()

    expect(await screen.findByText('photo.png')).toBeInTheDocument()
    expect(await screen.findByText('4096 B')).toBeInTheDocument()
    expect(screen.queryByText('512 B')).toBeNull()
  })

  it('keeps the source size when the attachment was never prepared', async () => {
    mockState.statuses = new Map()

    render(<AttachmentPreview files={[file({ size: 4096 })]} setFiles={vi.fn()} />)
    hoverChip()

    expect(await screen.findByText('4096 B')).toBeInTheDocument()
  })

  it('keeps showing the user file name', () => {
    mockState.statuses = statusMap({ 'draft-1': { status: 'ready', preparedSize: 512 } })

    render(<AttachmentPreview files={[file({ origin_name: 'holiday.png' })]} setFiles={vi.fn()} />)

    expect(screen.getByText('holiday.png')).toBeInTheDocument()
  })
})
