/**
 * FileStorage — newly imported static PNG attachments are stored as WebP.
 *
 * The import path is the only place the stored representation changes: a static
 * standard PNG is re-encoded to WebP (`<uuid>.webp`) while `origin_name` keeps
 * the user's original `.png` name. That provenance pair is what keeps the
 * request path sending PNG bytes, so these cases pin:
 *
 * - stored extension/name/path/size describe the ACTUAL WebP bytes;
 * - `origin_name` keeps the source name, so the provenance predicate holds;
 * - a repeated identical import still collapses onto one stored file;
 * - a source that cannot be optimized is stored verbatim as before;
 * - the pasted-image path produces the same WebP + `.png` origin pair, and the
 *   stored bytes can be read back as either WebP (native) or PNG (endpoint
 *   compatibility);
 * - a natively uploaded `.webp` is untouched.
 */
import type * as NodeFs from 'node:fs'
import type * as NodePath from 'node:path'
import { deflateSync } from 'node:zlib'

import { isPngSourceStoredAsWebp } from '@shared/attachmentImageSource'
import type { FileMetadata } from '@types'
import sharp from 'sharp'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// --- Real modules for temp directory management ---------------------------
const realFs = (await vi.importActual('node:fs')) as typeof NodeFs
const realPath = (await vi.importActual('node:path')) as typeof NodePath

const tempDir: string = realFs.mkdtempSync(realPath.join(realFs.realpathSync('/tmp'), 'png-webp-storage-'))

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

// The electron stub from main.setup.ts must resolve to real temp directories
// before the FileStorage singleton is constructed.
const electron = await import('electron')
electron.app.getPath = vi.fn((key: string) =>
  realPath.join(tempDir, `app-${key}`)
) as unknown as typeof electron.app.getPath

const { fileStorage } = await import('@main/services/FileStorage')

const event = {} as Electron.IpcMainInvokeEvent
const storageDir = realPath.join(tempDir, 'app-userData', 'Data', 'Files')
const incomingDir = realPath.join(tempDir, 'incoming')
realFs.mkdirSync(incomingDir, { recursive: true })

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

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

// Source files outside the storage directory, as the upload IPC receives them.
const photoPath = realPath.join(incomingDir, 'photo.png')
const photoBytes = await photoLikePng()
realFs.writeFileSync(photoPath, photoBytes)

// A `.png` whose bytes are not a valid PNG: the optimizer must refuse it and the
// legacy verbatim copy must run.
const invalidPngPath = realPath.join(incomingDir, 'not-a-png.png')
const invalidPngBytes = Buffer.from('this file is named .png but is not one')
realFs.writeFileSync(invalidPngPath, invalidPngBytes)

// A natively uploaded WebP: no provenance, so it must keep its behavior.
const nativeWebpPath = realPath.join(incomingDir, 'native.webp')
realFs.writeFileSync(
  nativeWebpPath,
  await sharp(await photoLikePng(64, 64))
    .webp({ quality: 90 })
    .toBuffer()
)

beforeEach(async () => {
  vi.clearAllMocks()
  await fileStorage.clear()
})

const uploadSource = (sourcePath: string): Promise<FileMetadata> =>
  fileStorage.uploadFile(event, { path: sourcePath } as FileMetadata)

describe('FileStorage.uploadFile — static PNG import', () => {
  it('stores the optimized bytes as WebP and keeps the original name as provenance', async () => {
    const metadata = await uploadSource(photoPath)

    expect(metadata.origin_name).toBe('photo.png')
    expect(metadata.ext).toBe('.webp')
    expect(metadata.name).toBe(`${metadata.id}.webp`)
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.webp`))
    expect(metadata.count).toBe(1)
    expect(isPngSourceStoredAsWebp(metadata)).toBe(true)

    const stored = realFs.readFileSync(metadata.path)
    expect(stored.length).toBe(metadata.size)
    expect(stored.length).toBeLessThan(photoBytes.length)
    expect(stored.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(stored.subarray(8, 12).toString('ascii')).toBe('WEBP')

    // Exactly one stored file, and it is the WebP — no leftover PNG copy.
    expect(realFs.readdirSync(storageDir)).toEqual([`${metadata.id}.webp`])
  })

  it('collapses a repeated identical import onto the one stored copy', async () => {
    const first = await uploadSource(photoPath)
    const second = await uploadSource(photoPath)

    expect(second.id).toBe(first.id)
    expect(second.path).toBe(first.path)
    expect(second.ext).toBe('.webp')
    expect(second.origin_name).toBe('photo.png')
    expect(second.count).toBe(2)
    expect(realFs.readdirSync(storageDir)).toEqual([`${first.id}.webp`])
  })

  it('keeps a PNG it will not optimize as a verbatim copy', async () => {
    const metadata = await uploadSource(invalidPngPath)

    expect(metadata.origin_name).toBe('not-a-png.png')
    expect(metadata.ext).toBe('.png')
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.png`))
    expect(realFs.readFileSync(metadata.path).equals(invalidPngBytes)).toBe(true)
    expect(isPngSourceStoredAsWebp(metadata)).toBe(false)
  })

  it('leaves a natively uploaded WebP alone', async () => {
    const metadata = await uploadSource(nativeWebpPath)

    expect(metadata.origin_name).toBe('native.webp')
    expect(metadata.ext).toBe('.webp')
    expect(isPngSourceStoredAsWebp(metadata)).toBe(false)

    const payload = await fileStorage.base64Image(event, metadata.name)
    expect(payload.mime).toBe('image/webp')
  })
})

describe('FileStorage.savePastedImage — pasted static PNG', () => {
  it('stores WebP bytes under an id while the origin name keeps .png', async () => {
    const metadata = await fileStorage.savePastedImage(event, photoBytes, '.png')

    expect(metadata.ext).toBe('webp')
    expect(metadata.name).toBe(`${metadata.id}.webp`)
    expect(metadata.origin_name).toBe(`pasted_image_${metadata.id}.png`)
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.webp`))
    expect(isPngSourceStoredAsWebp(metadata)).toBe(true)

    const stored = realFs.readFileSync(metadata.path)
    expect(stored.length).toBe(metadata.size)
    expect(stored.length).toBeLessThan(photoBytes.length)
  })

  it('serves native WebP by default and PNG on the compatibility branch', async () => {
    const metadata = await fileStorage.savePastedImage(event, photoBytes, '.png')

    const native = await fileStorage.base64Image(event, metadata.name)
    expect(native.mime).toBe('image/webp')
    expect(Buffer.from(native.base64, 'base64').subarray(8, 12).toString('ascii')).toBe('WEBP')

    const compatible = await fileStorage.base64Image(event, metadata.name, { sourceFormat: 'png' })
    expect(compatible.mime).toBe('image/png')
    expect(compatible.data.startsWith('data:image/png;base64,')).toBe(true)

    const decoded = Buffer.from(compatible.base64, 'base64')
    expect(decoded.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)).toBe(true)
    const metadataOfPng = await sharp(decoded).metadata()
    expect(metadataOfPng.format).toBe('png')
    expect(metadataOfPng.width).toBe(256)
    expect(metadataOfPng.height).toBe(256)
  })

  it('keeps a pasted PNG it will not optimize as before', async () => {
    const metadata = await fileStorage.savePastedImage(event, invalidPngBytes, '.png')

    expect(metadata.ext).toBe('png')
    expect(metadata.name).toBe(`${metadata.id}.png`)
    expect(metadata.origin_name).toBe(`pasted_image_${metadata.id}.png`)
    expect(isPngSourceStoredAsWebp(metadata)).toBe(false)
    expect(realFs.readFileSync(metadata.path).equals(invalidPngBytes)).toBe(true)
  })
})

// --- Sources whose pixel/colour semantics the optimizer must not change ------
// Built here as well (the optimizer's fixtures are not exported): an APNG whose
// animation the decoder does not report, and a PNG tagged with an ICC profile.
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeBytes = Buffer.from(type, 'ascii')
  let crc = -1
  for (const byte of Buffer.concat([typeBytes, data])) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  const crcBytes = Buffer.alloc(4)
  crcBytes.writeUInt32BE((crc ^ -1) >>> 0)
  return Buffer.concat([length, typeBytes, data, crcBytes])
}

function rgbHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // colour type: truecolour
  return header
}

function rgbRows(width: number, height: number, rgb: [number, number, number]): Buffer {
  const rowLength = 1 + width * 3
  const raw = Buffer.allocUnsafe(rowLength * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLength
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 3
      raw[offset] = rgb[0]
      raw[offset + 1] = rgb[1]
      raw[offset + 2] = rgb[2]
    }
  }
  return raw
}

/** 8-bit RGB PNG tagged with a (minimal) ICC profile. */
function iccTaggedPng(width = 64, height = 64): Buffer {
  const profile = Buffer.alloc(132)
  profile.writeUInt32BE(132, 0)
  profile.write('RGB ', 16, 'ascii')
  profile.write('acsp', 36, 'ascii')
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', rgbHeader(width, height)),
    pngChunk('iCCP', Buffer.concat([Buffer.from('ICC\0', 'ascii'), Buffer.from([0]), deflateSync(profile)])),
    pngChunk('IDAT', deflateSync(rgbRows(width, height, [200, 30, 40]))),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/** Valid two-frame APNG: `acTL` before the first `IDAT`, second frame in `fdAT`. */
function animatedPng(width = 32, height = 32): Buffer {
  const animationControl = Buffer.alloc(8)
  animationControl.writeUInt32BE(2, 0) // num_frames
  animationControl.writeUInt32BE(0, 4) // num_plays: infinite
  const frameControl = (sequence: number): Buffer => {
    const chunk = Buffer.alloc(26)
    chunk.writeUInt32BE(sequence, 0)
    chunk.writeUInt32BE(width, 4)
    chunk.writeUInt32BE(height, 8)
    chunk.writeUInt16BE(1, 20)
    chunk.writeUInt16BE(10, 22)
    return chunk
  }
  const secondFrameSequence = Buffer.alloc(4)
  secondFrameSequence.writeUInt32BE(2, 0)
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', rgbHeader(width, height)),
    pngChunk('acTL', animationControl),
    pngChunk('fcTL', frameControl(0)),
    pngChunk('IDAT', deflateSync(rgbRows(width, height, [255, 0, 0]))),
    pngChunk('fcTL', frameControl(1)),
    pngChunk('fdAT', Buffer.concat([secondFrameSequence, deflateSync(rgbRows(width, height, [0, 0, 255]))])),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

const iccPngPath = realPath.join(incomingDir, 'display-p3.png')
const iccPngBytes = iccTaggedPng()
realFs.writeFileSync(iccPngPath, iccPngBytes)

const apngPath = realPath.join(incomingDir, 'animated.png')
const apngBytes = animatedPng()
realFs.writeFileSync(apngPath, apngBytes)

describe('FileStorage — sources kept verbatim because pixels or colour would change', () => {
  it('keeps an ICC-profiled PNG as a verbatim .png and serves it as image/png', async () => {
    const metadata = await uploadSource(iccPngPath)

    expect(metadata.origin_name).toBe('display-p3.png')
    expect(metadata.ext).toBe('.png')
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.png`))
    expect(isPngSourceStoredAsWebp(metadata)).toBe(false)
    expect(realFs.readFileSync(metadata.path).equals(iccPngBytes)).toBe(true)

    const payload = await fileStorage.base64Image(event, metadata.name)
    expect(payload.mime).toBe('image/png')
    expect(Buffer.from(payload.base64, 'base64').equals(iccPngBytes)).toBe(true)
  })

  it('keeps an animated PNG as a verbatim .png and serves it as image/png', async () => {
    const metadata = await uploadSource(apngPath)

    expect(metadata.origin_name).toBe('animated.png')
    expect(metadata.ext).toBe('.png')
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.png`))
    expect(isPngSourceStoredAsWebp(metadata)).toBe(false)
    expect(realFs.readFileSync(metadata.path).equals(apngBytes)).toBe(true)

    const payload = await fileStorage.base64Image(event, metadata.name)
    expect(payload.mime).toBe('image/png')
    expect(Buffer.from(payload.base64, 'base64').equals(apngBytes)).toBe(true)
  })
})
