/**
 * Composer attachment preparation.
 *
 * The composer used to run the upload boundary inline at send time, so a static
 * image's WebP re-encode only started when the user pressed send. Preparation
 * starts that same work when the attachment enters the draft. This suite pins
 * the contract the composer depends on:
 *
 * - exactly one upload per draft attachment, however often the draft re-renders
 *   or resolves;
 * - a send never receives an attachment whose preparation has not finished
 *   (in-flight work is awaited, not skipped);
 * - an attachment whose preparation failed is never sent, and is not silently
 *   dropped from the draft;
 * - a sent attachment's stored bytes belong to the message, while an attachment
 *   removed before sending releases what was prepared for it — including the
 *   near-miss where the removal lands while the upload is still running.
 *
 * The upload boundary itself (storage copy + image optimization) is injected, so
 * these are statements about preparation, not about `FileStorage`.
 */
import type { FileMetadata } from '@renderer/types'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/services/FileManager', () => ({
  default: {
    uploadFile: vi.fn(),
    deleteFile: vi.fn()
  }
}))

const { AttachmentPreparation } = await import('../AttachmentPreparation')

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Lets every already-scheduled microtask run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve()
  }
}

function draftFile(overrides: Partial<FileMetadata> = {}): FileMetadata {
  return {
    id: 'draft-photo',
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

function storedFile(draft: FileMetadata, overrides: Partial<FileMetadata> = {}): FileMetadata {
  return {
    id: `${draft.id}-stored`,
    name: `${draft.id}-stored.webp`,
    // The upload boundary keeps the source name for display and stores WebP.
    origin_name: draft.origin_name,
    path: `/storage/${draft.id}-stored.webp`,
    size: 1024,
    ext: '.webp',
    type: 'image',
    created_at: '2024-05-01T10:00:01.000Z',
    count: 1,
    ...overrides
  }
}

function createPreparation() {
  const upload = vi.fn<(file: FileMetadata) => Promise<FileMetadata>>()
  const releaseStoredFile = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined)
  const preparation = new AttachmentPreparation({ upload, releaseStoredFile })
  return { preparation, upload, releaseStoredFile }
}

describe('AttachmentPreparation — one attempt per draft attachment', () => {
  it('starts the upload as soon as the attachment enters the draft', async () => {
    const { preparation, upload } = createPreparation()
    const draft = draftFile()
    const stored = storedFile(draft)
    upload.mockResolvedValue(stored)

    preparation.prepare([draft])
    expect(preparation.getStatus(draft.id)).toBe('preparing')
    expect(upload).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledWith(draft)

    await flush()

    expect(preparation.getStatus(draft.id)).toBe('ready')
  })

  it('never uploads the same draft attachment twice', async () => {
    const { preparation, upload } = createPreparation()
    const draft = draftFile()
    upload.mockResolvedValue(storedFile(draft))

    // A re-render, a re-order and a repeated draft change all call prepare
    // again; none of them may redo the upload or the re-encode.
    preparation.prepare([draft])
    preparation.prepare([draft])
    await flush()
    preparation.prepare([draft])
    preparation.prepare([draft, draft])
    await flush()

    expect(upload).toHaveBeenCalledTimes(1)
    expect(preparation.getStatus(draft.id)).toBe('ready')
  })

  it('prepares every attachment of a multi-file draft independently', async () => {
    const { preparation, upload } = createPreparation()
    const photo = draftFile({ id: 'draft-photo', origin_name: 'photo.png' })
    const document = draftFile({
      id: 'draft-doc',
      name: 'notes.pdf',
      origin_name: 'notes.pdf',
      ext: '.pdf',
      type: 'document'
    })
    upload.mockImplementation(async (file) => storedFile(file))

    preparation.prepare([photo, document])
    await flush()

    // Non-image attachments go through the same boundary: preparation has one
    // path, and the boundary decides what (if anything) is re-encoded.
    expect(upload).toHaveBeenCalledTimes(2)
    expect(upload.mock.calls.map(([file]) => file.id)).toEqual(['draft-photo', 'draft-doc'])
    expect(preparation.getStatus(photo.id)).toBe('ready')
    expect(preparation.getStatus(document.id)).toBe('ready')
  })

  it('notifies subscribers on every state change', async () => {
    const { preparation, upload } = createPreparation()
    const draft = draftFile()
    upload.mockResolvedValue(storedFile(draft))
    const listener = vi.fn()
    const unsubscribe = preparation.subscribe(listener)
    const before = preparation.getVersion()

    preparation.prepare([draft])
    await flush()

    expect(listener).toHaveBeenCalledTimes(2)
    expect(preparation.getVersion()).toBe(before + 2)

    unsubscribe()
    void preparation.release([draft.id])
    await flush()
    expect(listener).toHaveBeenCalledTimes(2)
  })
})

describe('AttachmentPreparation — status snapshot', () => {
  it('exposes the stored size only once an attachment is ready', async () => {
    const { preparation, upload } = createPreparation()
    const draft = draftFile()
    const stored = storedFile(draft, { size: 512 })
    const pending = defer<FileMetadata>()
    upload.mockReturnValue(pending.promise)

    preparation.prepare([draft])

    // Still uploading: the composer keeps showing the source size.
    expect(preparation.getStatuses().get(draft.id)).toEqual({ status: 'preparing' })

    pending.resolve(stored)
    await flush()

    // Ready: the snapshot carries the bytes a send will actually carry.
    expect(preparation.getStatuses().get(draft.id)).toEqual({ status: 'ready', preparedSize: 512 })
  })

  it('exposes no stored size for a failed attachment', async () => {
    const { preparation, upload } = createPreparation()
    const draft = draftFile()
    upload.mockRejectedValue(new Error('source disappeared'))

    preparation.prepare([draft])
    await flush()

    const state = preparation.getStatuses().get(draft.id)
    expect(state).toEqual({ status: 'failed' })
    expect(state).not.toHaveProperty('preparedSize')
  })
})

describe('AttachmentPreparation — a send never receives an unprepared attachment', () => {
  it('awaits an in-flight preparation instead of skipping it', async () => {
    const { preparation, upload } = createPreparation()
    const draft = draftFile()
    const stored = storedFile(draft)
    const pending = defer<FileMetadata>()
    upload.mockReturnValue(pending.promise)

    preparation.prepare([draft])
    const send = preparation.takePreparedForSend([draft])

    let settled = false
    void send.then(() => {
      settled = true
    })
    await flush()
    // Still re-encoding: the send must not have resolved with the source path.
    expect(settled).toBe(false)

    pending.resolve(stored)
    await expect(send).resolves.toEqual({ ready: [stored], failed: [] })
  })

  it('hands back the stored metadata the upload boundary returned, unchanged', async () => {
    const { preparation, upload } = createPreparation()
    const draft = draftFile()
    const stored = storedFile(draft, { size: 512 })
    upload.mockResolvedValue(stored)

    preparation.prepare([draft])
    const prepared = await preparation.takePreparedForSend([draft])

    // Same object: no re-derivation, no second upload, no rewriting of the
    // display name or stored extension.
    expect(prepared.ready).toEqual([stored])
    expect(prepared.ready[0]).toBe(stored)
    expect(prepared.failed).toEqual([])
  })

  it('keeps the draft order of the attachments it hands over', async () => {
    const { preparation, upload } = createPreparation()
    const first = draftFile({ id: 'draft-first' })
    const second = draftFile({ id: 'draft-second' })
    const third = draftFile({ id: 'draft-third' })
    // The boundary settles out of order, which must not reorder the message.
    upload.mockImplementation(async (file) => {
      await flush()
      return storedFile(file)
    })

    preparation.prepare([first, second, third])
    const prepared = await preparation.takePreparedForSend([second, third, first])

    expect(prepared.ready.map((file) => file.id)).toEqual([
      storedFile(second).id,
      storedFile(third).id,
      storedFile(first).id
    ])
  })

  it('reports a failed attachment and keeps it out of the message', async () => {
    const { preparation, upload } = createPreparation()
    const ok = draftFile({ id: 'draft-ok' })
    const broken = draftFile({ id: 'draft-broken' })
    upload.mockImplementation(async (file) => {
      if (file.id === 'draft-broken') {
        throw new Error('source disappeared')
      }
      return storedFile(file)
    })

    preparation.prepare([ok, broken])
    await flush()
    expect(preparation.getStatus(broken.id)).toBe('failed')

    const prepared = await preparation.takePreparedForSend([ok, broken])

    expect(prepared.ready).toEqual([storedFile(ok)])
    // The failed attachment is handed back as a draft file so the caller can
    // leave it in the composer instead of losing it with the sent draft.
    expect(prepared.failed).toEqual([broken])
    expect(preparation.getStatus(broken.id)).toBe('failed')
  })

  it('retries a failed attachment on the next send', async () => {
    const { preparation, upload } = createPreparation()
    const draft = draftFile()
    upload.mockRejectedValueOnce(new Error('transient IPC failure'))

    preparation.prepare([draft])
    await flush()
    expect(preparation.getStatus(draft.id)).toBe('failed')

    upload.mockResolvedValue(storedFile(draft))
    const prepared = await preparation.takePreparedForSend([draft])

    expect(upload).toHaveBeenCalledTimes(2)
    expect(prepared.ready).toEqual([storedFile(draft)])
    expect(prepared.failed).toEqual([])
  })
})

describe('AttachmentPreparation — ownership of prepared bytes', () => {
  it("keeps a sent attachment's stored file when the draft is cleared afterwards", async () => {
    const { preparation, upload, releaseStoredFile } = createPreparation()
    const draft = draftFile()
    upload.mockResolvedValue(storedFile(draft))

    preparation.prepare([draft])
    const prepared = await preparation.takePreparedForSend([draft])
    expect(prepared.ready).toHaveLength(1)

    // The accepted send clears the draft; clearing must not delete the bytes the
    // message now references.
    await preparation.release([draft.id])
    await preparation.releaseAll()

    expect(releaseStoredFile).not.toHaveBeenCalled()
    expect(preparation.getStatus(draft.id)).toBeUndefined()
  })

  it('releases the stored file of an attachment removed before sending', async () => {
    const { preparation, upload, releaseStoredFile } = createPreparation()
    const draft = draftFile()
    const stored = storedFile(draft)
    upload.mockResolvedValue(stored)

    preparation.prepare([draft])
    await flush()
    expect(preparation.getStatus(draft.id)).toBe('ready')

    await preparation.release([draft.id])

    expect(releaseStoredFile).toHaveBeenCalledTimes(1)
    expect(releaseStoredFile).toHaveBeenCalledWith(stored.id)
    expect(preparation.getStatus(draft.id)).toBeUndefined()
  })

  it('releases a preparation that finishes after the attachment was removed', async () => {
    const { preparation, upload, releaseStoredFile } = createPreparation()
    const draft = draftFile()
    const stored = storedFile(draft)
    const pending = defer<FileMetadata>()
    upload.mockReturnValue(pending.promise)

    preparation.prepare([draft])
    await preparation.release([draft.id])
    expect(preparation.getStatus(draft.id)).toBeUndefined()
    expect(releaseStoredFile).not.toHaveBeenCalled()

    // The upload completes for an attachment that is no longer in the draft:
    // its stored file is dropped instead of being leaked.
    pending.resolve(stored)
    await flush()

    expect(releaseStoredFile).toHaveBeenCalledTimes(1)
    expect(releaseStoredFile).toHaveBeenCalledWith(stored.id)
    expect(preparation.getStatus(draft.id)).toBeUndefined()
  })

  it('prepares a re-added attachment again instead of reusing the released one', async () => {
    const { preparation, upload, releaseStoredFile } = createPreparation()
    const draft = draftFile()
    upload.mockResolvedValue(storedFile(draft))

    preparation.prepare([draft])
    await flush()
    await preparation.release([draft.id])

    preparation.prepare([draft])
    await flush()

    expect(upload).toHaveBeenCalledTimes(2)
    expect(releaseStoredFile).toHaveBeenCalledTimes(1)
    expect(preparation.getStatus(draft.id)).toBe('ready')
  })

  it('releases the whole draft when the composer goes away', async () => {
    const { preparation, upload, releaseStoredFile } = createPreparation()
    const photo = draftFile({ id: 'draft-photo' })
    const document = draftFile({ id: 'draft-doc', ext: '.pdf', type: 'document' })
    upload.mockImplementation(async (file) => storedFile(file))

    preparation.prepare([photo, document])
    await flush()
    expect(preparation.getStatuses().size).toBe(2)

    await preparation.releaseAll()

    expect(releaseStoredFile.mock.calls.map(([id]) => id).sort()).toEqual(
      [storedFile(photo).id, storedFile(document).id].sort()
    )
    expect(preparation.getStatuses().size).toBe(0)
  })

  it('survives a storage cleanup failure without breaking the draft', async () => {
    const { preparation, upload, releaseStoredFile } = createPreparation()
    const draft = draftFile()
    upload.mockResolvedValue(storedFile(draft))
    releaseStoredFile.mockRejectedValue(new Error('storage unavailable'))

    preparation.prepare([draft])
    await flush()

    await expect(preparation.release([draft.id])).resolves.toBeUndefined()
    expect(preparation.getStatus(draft.id)).toBeUndefined()
  })
})

describe('AttachmentPreparation — empty drafts', () => {
  it('resolves an empty send set without touching the upload boundary', async () => {
    const { preparation, upload } = createPreparation()

    await expect(preparation.takePreparedForSend([])).resolves.toEqual({ ready: [], failed: [] })
    await expect(preparation.release([])).resolves.toBeUndefined()
    await expect(preparation.releaseAll()).resolves.toBeUndefined()

    expect(upload).not.toHaveBeenCalled()
    expect(preparation.getStatuses().size).toBe(0)
  })
})
