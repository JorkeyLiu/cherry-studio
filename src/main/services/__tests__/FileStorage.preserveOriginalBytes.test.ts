/**
 * FileStorage — `preserveOriginalBytes` upload option.
 *
 * The composer's send path runs with attachment preparation off, and the
 * product promise for that state is "no compression": the stored file must be
 * the user's own bytes, not a WebP re-encode. This suite pins that the option
 * is the whole difference — same source, same ingress, only the option changes
 * what lands in storage — and that a caller passing nothing keeps the existing
 * optimize-on-write behavior.
 */
import { createHash } from 'node:crypto'
import type * as NodeFs from 'node:fs'
import type * as NodePath from 'node:path'

import { isOptimizedImageStoredAsWebp } from '@shared/attachmentImageSource'
import type { FileMetadata } from '@types'
import sharp from 'sharp'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const realFs = (await vi.importActual('node:fs')) as typeof NodeFs
const realPath = (await vi.importActual('node:path')) as typeof NodePath

const tempDir: string = realFs.mkdtempSync(realPath.join(realFs.realpathSync('/tmp'), 'upload-options-'))

afterAll(() => {
  try {
    realFs.rmSync(tempDir, { recursive: true, force: true })
  } catch {}
})

// main.setup.ts stubs node:fs / node:path; restore the real implementations so
// the storage contract is exercised against a real temp directory.
vi.mock('node:fs', async () => await vi.importActual('node:fs'))
vi.mock('node:path', async () => await vi.importActual('node:path'))
vi.mock('@main/utils/locales', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@main/utils/locales')
  return { ...actual, t: (key: string) => key }
})

const electron = await import('electron')
electron.app.getPath = vi.fn((key: string) =>
  realPath.join(tempDir, `app-${key}`)
) as unknown as typeof electron.app.getPath
const netFetch = vi.fn()
;(electron as unknown as { net: { fetch: typeof netFetch } }).net = { fetch: netFetch }

const { fileStorage } = await import('@main/services/FileStorage')

const event = {} as Electron.IpcMainInvokeEvent
const storageDir = realPath.join(tempDir, 'app-userData', 'Data', 'Files')
const incomingDir = realPath.join(tempDir, 'incoming')
realFs.mkdirSync(incomingDir, { recursive: true })

/** Deterministic photographic-looking PNG: smooth gradients plus dense noise. */
async function photoLikePng(width = 256, height = 256): Promise<Buffer> {
  let state = 4242
  const random = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
  const raw = Buffer.allocUnsafe(width * height * 3)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3
      const base = 128 + 100 * Math.sin((x / width) * 3.1) * Math.cos((y / height) * 2.7)
      const noise = (random() - 0.5) * 40
      raw[offset] = Math.max(0, Math.min(255, base + noise))
      raw[offset + 1] = Math.max(0, Math.min(255, base * 0.8 + noise))
      raw[offset + 2] = Math.max(0, Math.min(255, base * 0.6 + noise))
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toBuffer()
}

const photoBytes = await photoLikePng()
const photoPath = realPath.join(incomingDir, 'photo.png')
realFs.writeFileSync(photoPath, photoBytes)

const md5 = (bytes: Buffer): string => createHash('md5').update(bytes).digest('hex')

beforeEach(async () => {
  vi.clearAllMocks()
  netFetch.mockReset()
  await fileStorage.clear()
})

describe('FileStorage.uploadFile — preserveOriginalBytes', () => {
  it('stores the source bytes verbatim and produces no WebP provenance', async () => {
    const metadata = await fileStorage.uploadFile(event, { path: photoPath } as FileMetadata, {
      preserveOriginalBytes: true
    })

    // Same name/extension contract as the unoptimized path: a `.png` source is
    // stored under its own extension.
    expect(metadata.origin_name).toBe('photo.png')
    expect(metadata.ext).toBe('.png')
    expect(metadata.name).toBe(`${metadata.id}.png`)
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.png`))

    const stored = realFs.readFileSync(metadata.path)
    // Byte-identical: no re-encode happened at all.
    expect(md5(stored)).toBe(md5(photoBytes))
    expect(stored.length).toBe(photoBytes.length)
    expect(stored.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    // And therefore no "re-encoded source" provenance pair.
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(false)
    // No stored WebP sibling either: the optimization never ran.
    const storedFiles = realFs.readdirSync(storageDir)
    expect(storedFiles.filter((name) => name.endsWith('.webp'))).toEqual([])
  })

  it('keeps the existing optimize-on-write behavior for a caller that passes no options', async () => {
    const metadata = await fileStorage.uploadFile(event, { path: photoPath } as FileMetadata)

    expect(metadata.origin_name).toBe('photo.png')
    expect(metadata.ext).toBe('.webp')
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(true)
    const stored = realFs.readFileSync(metadata.path)
    expect(stored.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(stored.subarray(8, 12).toString('ascii')).toBe('WEBP')
    // The bytes differ from the source: the option is what separates the two.
    expect(md5(stored)).not.toBe(md5(photoBytes))
  })
})
