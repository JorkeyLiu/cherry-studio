/**
 * FileManager.updateFile — rename keeps the *source* extension.
 *
 * A rename only edits the display name. For an attachment whose bytes were
 * optimized on import the stored extension (`.webp`) is not the name's
 * extension (`.png`), and the `origin_name` + stored-extension pair is exactly
 * what tells the request path to keep sending PNG bytes. Appending the stored
 * extension there would both rename the file to `photo.png.webp` and destroy
 * that provenance, so these cases pin the appending rule itself.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// --- Mocks ----------------------------------------------------------------

const { mocks } = vi.hoisted(() => {
  const fileStore = new Map<string, any>()

  return {
    mocks: {
      fileStore,
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn()
      },
      storeGetState: vi.fn().mockReturnValue({ runtime: { filesPath: '/mock/files' } }),
      update: vi.fn()
    }
  }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => mocks.logger
  }
}))

vi.mock('@renderer/store', () => ({
  default: {
    getState: mocks.storeGetState
  }
}))

// Narrow mocks for FileManager's heavyweight imports (LOCK-STAB pattern, as in
// FileManager.deleteFile.test.ts): updateFile reaches neither of them.
vi.mock('@renderer/i18n', () => ({
  default: { t: (key: string) => key }
}))

vi.mock('@renderer/utils', () => ({
  getFileDirectory: (filePath: string) => filePath
}))

vi.mock('@renderer/databases', () => {
  const db = {
    files: {
      get: vi.fn(async (id: string) => mocks.fileStore.get(id) ?? undefined),
      update: vi.fn(async (id: string, changes: any) => {
        mocks.update(id, changes)
        const existing = mocks.fileStore.get(id)
        if (existing) {
          mocks.fileStore.set(id, { ...existing, ...changes })
        }
      })
    }
  }
  return { default: db, db }
})

vi.stubGlobal('window', { api: { file: {} } })

// --- Helpers --------------------------------------------------------------

/** An optimized PNG source row: `.png` display name over stored `.webp` bytes. */
function optimizedRow(overrides: Partial<any> = {}) {
  return {
    id: 'file-optimized',
    origin_name: 'photo.png',
    name: 'file-optimized.webp',
    path: '/mock/files/file-optimized.webp',
    size: 1024,
    ext: '.webp',
    type: 'image',
    created_at: '2025-01-01T00:00:00Z',
    count: 1,
    ...overrides
  }
}

/**
 * Renames `stored` the way the UI does: the row already exists in the database
 * and the typed text replaces `origin_name` before the update.
 */
async function renameStoredRow(stored: any, typedName: string) {
  mocks.fileStore.set(stored.id, { ...stored })
  const { default: FileManager } = await import('../FileManager')
  await FileManager.updateFile({ ...stored, origin_name: typedName })
  return mocks.fileStore.get(stored.id)
}

// --- Tests ----------------------------------------------------------------

describe('FileManager.updateFile — display extension for renames', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.fileStore.clear()
  })

  it('keeps the .png display name of an optimized source instead of appending the stored .webp', async () => {
    const stored = optimizedRow()

    const persisted = await renameStoredRow(stored, 'photo.png')

    expect(persisted.origin_name).toBe('photo.png')
    expect(persisted.origin_name).not.toBe('photo.png.webp')
    expect(persisted.ext).toBe('.webp')
    expect(mocks.update).toHaveBeenCalledWith(
      stored.id,
      expect.objectContaining({ origin_name: 'photo.png', ext: '.webp' })
    )
  })

  it('gives a typed name without an extension the source .png, not the stored .webp', async () => {
    const stored = optimizedRow()

    const persisted = await renameStoredRow(stored, 'holiday')

    expect(persisted.origin_name).toBe('holiday.png')
    expect(persisted.ext).toBe('.webp')
  })

  it('does not double the extension when the typed name already carries it', async () => {
    const persisted = await renameStoredRow(optimizedRow(), 'holiday.PNG')

    expect(persisted.origin_name).toBe('holiday.PNG')
    expect(persisted.ext).toBe('.webp')
  })

  it('leaves an ordinary PNG row alone and appends a missing extension', async () => {
    const plain = optimizedRow({ id: 'file-plain', origin_name: 'photo.png', name: 'file-plain.png', ext: '.png' })

    expect((await renameStoredRow(plain, 'photo.png')).origin_name).toBe('photo.png')
    expect((await renameStoredRow(plain, 'holiday')).origin_name).toBe('holiday.png')
  })

  it('keeps a native WebP upload name unchanged and appends a missing extension', async () => {
    const native = optimizedRow({ id: 'file-native', origin_name: 'picture.webp', ext: '.webp' })

    expect((await renameStoredRow(native, 'picture.webp')).origin_name).toBe('picture.webp')
    expect((await renameStoredRow(native, 'holiday')).origin_name).toBe('holiday.webp')
  })

  it('falls back to the given metadata when the row is not in the store yet', async () => {
    const { default: FileManager } = await import('../FileManager')
    const unsaved = optimizedRow({
      id: 'file-unsaved',
      origin_name: 'photo.png',
      ext: '.png',
      name: 'file-unsaved.png'
    })

    await FileManager.updateFile({ ...unsaved, origin_name: 'holiday' })

    expect(mocks.fileStore.get(unsaved.id)).toBeUndefined()
    expect(mocks.update).toHaveBeenCalledWith(unsaved.id, expect.objectContaining({ origin_name: 'holiday.png' }))
  })
})
