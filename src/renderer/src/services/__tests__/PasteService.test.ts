/**
 * PasteService attachment success signal.
 *
 * The input island expands only when an attachment was actually stored. This
 * suite pins the producer side of that event: exactly one report per stored
 * file, and silence for unsupported, failed, or unavailable pastes. The
 * consumer side (shape-only expansion, focus preserved) lives in
 * `InputbarCore.island.test.tsx`.
 */
import type { FileMetadata } from '@renderer/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getPathForFile: vi.fn(),
  createTempFile: vi.fn(),
  write: vi.fn(),
  get: vi.fn(),
  isTextFile: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn()
    })
  }
}))

import { handlePaste } from '../PasteService'

type ClipboardFile = { name: string; type: string; arrayBuffer?: () => Promise<ArrayBuffer> }

const metadata = (overrides: Partial<FileMetadata> = {}): FileMetadata => ({
  id: 'file-1',
  name: 'pasted.png',
  origin_name: 'pasted.png',
  path: '/tmp/pasted.png',
  size: 3,
  ext: '.png',
  type: 'image',
  created_at: null,
  count: 1,
  ...overrides
})

const pasteEvent = ({ text = '', files = [] }: { text?: string; files?: ClipboardFile[] } = {}) => {
  const preventDefault = vi.fn()
  const event = {
    clipboardData: {
      getData: (type: string) => (type === 'text' ? text : ''),
      files
    },
    preventDefault
  } as unknown as ClipboardEvent
  return { event, preventDefault }
}

const makeSetFiles = () => {
  let files: FileMetadata[] = []
  const setFiles = vi.fn((updater: (prev: FileMetadata[]) => FileMetadata[]) => {
    files = updater(files)
  })
  return { setFiles, getFiles: () => files }
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(window as any).api = {
    file: {
      getPathForFile: mocks.getPathForFile,
      createTempFile: mocks.createTempFile,
      write: mocks.write,
      get: mocks.get,
      isTextFile: mocks.isTextFile
    }
  }
  ;(window as any).toast = { info: mocks.toastInfo, error: mocks.toastError }
  mocks.isTextFile.mockResolvedValue(false)
})

describe('PasteService attachment success signal', () => {
  it('reports a path-backed file once after it is stored', async () => {
    const stored = metadata({ id: 'txt-1', name: 'note.txt', origin_name: 'note.txt', ext: '.txt' })
    mocks.getPathForFile.mockReturnValue('/tmp/note.txt')
    mocks.get.mockResolvedValue(stored)
    const { setFiles, getFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event, preventDefault } = pasteEvent({ files: [{ name: 'note.txt', type: 'text/plain' }] })

    await handlePaste(
      event,
      ['.txt'],
      setFiles,
      undefined,
      false,
      100,
      undefined,
      undefined,
      undefined,
      onAttachmentAdded
    )

    expect(preventDefault).toHaveBeenCalled()
    expect(onAttachmentAdded).toHaveBeenCalledTimes(1)
    expect(getFiles()).toEqual([stored])
  })

  it('stays silent for an unsupported path-backed file', async () => {
    mocks.getPathForFile.mockReturnValue('/tmp/malware.exe')
    const { setFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event } = pasteEvent({ files: [{ name: 'malware.exe', type: 'application/octet-stream' }] })

    await handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      false,
      100,
      undefined,
      undefined,
      (key: string) => key,
      onAttachmentAdded
    )

    expect(onAttachmentAdded).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
    expect(mocks.toastInfo).toHaveBeenCalled()
  })

  it('stays silent when the supported file metadata is unavailable', async () => {
    mocks.getPathForFile.mockReturnValue('/tmp/empty.txt')
    mocks.get.mockResolvedValue(null)
    const { setFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event } = pasteEvent({ files: [{ name: 'empty.txt', type: 'text/plain' }] })

    await handlePaste(
      event,
      ['.txt'],
      setFiles,
      undefined,
      false,
      100,
      undefined,
      undefined,
      undefined,
      onAttachmentAdded
    )

    expect(onAttachmentAdded).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('reports a clipboard image only after it is stored', async () => {
    const stored = metadata()
    mocks.getPathForFile.mockReturnValue('')
    mocks.createTempFile.mockResolvedValue('/tmp/pasted.png')
    mocks.write.mockResolvedValue(undefined)
    mocks.get.mockResolvedValue(stored)
    const { setFiles, getFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event } = pasteEvent({
      files: [{ name: 'pasted.png', type: 'image/png', arrayBuffer: async () => new ArrayBuffer(3) }]
    })

    await handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      false,
      100,
      undefined,
      undefined,
      undefined,
      onAttachmentAdded
    )

    expect(onAttachmentAdded).toHaveBeenCalledTimes(1)
    expect(getFiles()).toEqual([stored])
  })

  it('stays silent for a clipboard image with an unsupported extension', async () => {
    mocks.getPathForFile.mockReturnValue('')
    const { setFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event } = pasteEvent({
      files: [{ name: 'pasted.bin', type: 'image/png', arrayBuffer: async () => new ArrayBuffer(3) }]
    })

    await handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      false,
      100,
      undefined,
      undefined,
      undefined,
      onAttachmentAdded
    )

    expect(onAttachmentAdded).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('stays silent when a clipboard image cannot be stored', async () => {
    mocks.getPathForFile.mockReturnValue('')
    mocks.createTempFile.mockResolvedValue('/tmp/pasted.png')
    mocks.write.mockResolvedValue(undefined)
    mocks.get.mockResolvedValue(null)
    const { setFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event } = pasteEvent({
      files: [{ name: 'pasted.png', type: 'image/png', arrayBuffer: async () => new ArrayBuffer(3) }]
    })

    await handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      false,
      100,
      undefined,
      undefined,
      undefined,
      onAttachmentAdded
    )

    expect(onAttachmentAdded).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('reports long text converted to an attachment', async () => {
    const stored = metadata({ id: 'long-1', name: 'pasted_text.txt', origin_name: 'pasted_text.txt', ext: '.txt' })
    mocks.createTempFile.mockResolvedValue('/tmp/pasted_text.txt')
    mocks.write.mockResolvedValue(undefined)
    mocks.get.mockResolvedValue(stored)
    const { setFiles, getFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const setText = vi.fn()
    const { event, preventDefault } = pasteEvent({ text: 'x'.repeat(50) })

    await handlePaste(event, [], setFiles, setText, true, 10, '', vi.fn(), undefined, onAttachmentAdded)

    expect(preventDefault).toHaveBeenCalled()
    expect(onAttachmentAdded).toHaveBeenCalledTimes(1)
    expect(getFiles()).toEqual([stored])
  })

  it('stays silent when converted long text cannot be read back', async () => {
    mocks.createTempFile.mockResolvedValue('/tmp/pasted_text.txt')
    mocks.write.mockResolvedValue(undefined)
    mocks.get.mockResolvedValue(null)
    const { setFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event } = pasteEvent({ text: 'x'.repeat(50) })

    await handlePaste(event, [], setFiles, vi.fn(), true, 10, '', vi.fn(), undefined, onAttachmentAdded)

    expect(onAttachmentAdded).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('keeps ordinary short text on the native paste path', async () => {
    const { setFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event, preventDefault } = pasteEvent({ text: 'hello' })

    const handled = await handlePaste(
      event,
      ['.png'],
      setFiles,
      vi.fn(),
      true,
      100,
      '',
      vi.fn(),
      undefined,
      onAttachmentAdded
    )

    expect(handled).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(onAttachmentAdded).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
  })

  it('stays silent when a clipboard attachment cannot be stored', async () => {
    mocks.getPathForFile.mockReturnValue('')
    mocks.createTempFile.mockResolvedValue('/tmp/pasted.png')
    mocks.write.mockResolvedValue(undefined)
    mocks.get.mockResolvedValue(metadata())
    const { setFiles } = makeSetFiles()
    const onAttachmentAdded = vi.fn()
    const { event } = pasteEvent({
      files: [
        {
          name: 'pasted.png',
          type: 'image/png',
          arrayBuffer: () => Promise.reject(new Error('read failed'))
        }
      ]
    })

    const handled = await handlePaste(
      event,
      ['.png'],
      setFiles,
      undefined,
      false,
      100,
      undefined,
      undefined,
      (key: string) => key,
      onAttachmentAdded
    )

    expect(handled).toBe(true)
    expect(onAttachmentAdded).not.toHaveBeenCalled()
    expect(setFiles).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalled()
  })

  it('leaves callers without the callback on their existing behavior', async () => {
    const stored = metadata({ id: 'txt-2', name: 'note.txt', origin_name: 'note.txt', ext: '.txt' })
    mocks.getPathForFile.mockReturnValue('/tmp/note.txt')
    mocks.get.mockResolvedValue(stored)
    const { setFiles, getFiles } = makeSetFiles()
    const { event } = pasteEvent({ files: [{ name: 'note.txt', type: 'text/plain' }] })

    const handled = await handlePaste(event, ['.txt'], setFiles)

    expect(handled).toBe(true)
    expect(getFiles()).toEqual([stored])
  })
})
