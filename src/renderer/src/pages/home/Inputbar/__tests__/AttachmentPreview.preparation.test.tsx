/**
 * Composer attachment chips — visible preparation state.
 *
 * The send path no longer uploads inline, so the composer is where the user has
 * to be able to read what is happening to an attachment: still preparing, or
 * failed (it will not be sent, and it stays in the composer). A ready
 * attachment says nothing — preparation is an internal step.
 *
 * The preparation store is mocked: this suite is about what the chips render,
 * not about when preparation runs (that is covered by the service tests).
 */
import type { FileMetadata } from '@renderer/types'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  statuses: new Map<string, 'preparing' | 'ready' | 'failed'>()
}))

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

vi.mock('@renderer/utils', () => ({ formatFileSize: () => '4 KB' }))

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

describe('AttachmentPreview — preparation state', () => {
  it('shows a preparing indicator while the upload boundary is still running', () => {
    mockState.statuses = new Map([['draft-1', 'preparing' as const]])

    render(<AttachmentPreview files={[file()]} setFiles={vi.fn()} />)

    const badge = screen.getByTestId('attachment-preparation-preparing')
    expect(badge).toHaveAttribute('aria-label', 'chat.input.attachment_preparation.preparing')
    expect(screen.queryByTestId('attachment-preparation-failed')).toBeNull()
  })

  it('shows a failed indicator for an attachment that cannot be sent', () => {
    mockState.statuses = new Map([['draft-1', 'failed' as const]])

    render(<AttachmentPreview files={[file()]} setFiles={vi.fn()} />)

    const badge = screen.getByTestId('attachment-preparation-failed')
    expect(badge).toHaveAttribute('aria-label', 'chat.input.attachment_preparation.failed')
    expect(screen.queryByTestId('attachment-preparation-preparing')).toBeNull()
  })

  it('shows no indicator for a ready attachment', () => {
    mockState.statuses = new Map([['draft-1', 'ready' as const]])

    render(<AttachmentPreview files={[file()]} setFiles={vi.fn()} />)

    expect(screen.queryByTestId('attachment-preparation-preparing')).toBeNull()
    expect(screen.queryByTestId('attachment-preparation-failed')).toBeNull()
    // The attachment itself is still rendered.
    expect(screen.getByText('photo.png')).toBeInTheDocument()
  })

  it('shows the state on a media draft row and still removes it', () => {
    mockState.statuses = new Map([['draft-2', 'preparing' as const]])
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
