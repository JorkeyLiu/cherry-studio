/**
 * FileStorage — the image write boundary stores static PNG / JPEG / BMP as WebP.
 *
 * Every image ingress (`uploadFile`, `savePastedImage`, `saveBase64Image`,
 * `downloadFile`) runs the same optimization. This suite pins what storage and
 * the request path depend on:
 *
 * - the stored extension / name / path / size describe the ACTUAL WebP bytes;
 * - `origin_name` keeps the source name, so the provenance pair and the display
 *   extension survive (`.png` / `.jpg` / `.jpeg` / `.bmp` stay what the user
 *   gave us, `.webp` is what is stored);
 * - a repeated identical write still collapses onto one stored file;
 * - animated / multi-image / oriented / no-real-saving sources are stored
 *   verbatim, exactly as before;
 * - the model request payload is the stored WebP itself (`image/webp`, byte
 *   identical to the file on disk) — no request-time re-encode.
 */
import type * as NodeFs from 'node:fs'
import type * as NodePath from 'node:path'
import { deflateSync } from 'node:zlib'

import { displayAttachmentImageExt, isOptimizedImageStoredAsWebp } from '@shared/attachmentImageSource'
import type { FileMetadata } from '@types'
import sharp from 'sharp'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// --- Real modules for temp directory management ---------------------------
const realFs = (await vi.importActual('node:fs')) as typeof NodeFs
const realPath = (await vi.importActual('node:path')) as typeof NodePath

const tempDir: string = realFs.mkdtempSync(realPath.join(realFs.realpathSync('/tmp'), 'image-webp-storage-'))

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
// before the FileStorage singleton is constructed, and the download ingress
// reaches the network through `net.fetch`.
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

/**
 * Sparse 1px line art: PNG stores it better than a lossy WebP, so the savings
 * gate keeps the original bytes.
 */
async function sparseLineArtPng(width = 640, height = 480): Promise<Buffer> {
  const svg: string[] = [
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`
  ]
  for (let i = 0; i < 120; i += 1) {
    svg.push(
      `<rect x="${16 + (i % 8) * 76}" y="${20 + Math.floor(i / 8) * 28}" width="${30 + ((i * 37) % 60)}" height="5" fill="#1a1a1a"/>`
    )
  }
  for (let i = 0; i < 60; i += 1) {
    svg.push(
      `<line x1="0" y1="${(i * 13) % height}" x2="${width}" y2="${(i * 29) % height}" stroke="#3a6ea5" stroke-width="1"/>`
    )
  }
  svg.push('</svg>')
  return sharp(Buffer.from(svg.join('')))
    .png({ compressionLevel: 6 })
    .toBuffer()
}

// Source files outside the storage directory, as the upload IPC receives them.
const photoPath = realPath.join(incomingDir, 'photo.png')
const photoBytes = await photoLikePng()
realFs.writeFileSync(photoPath, photoBytes)

const jpegPath = realPath.join(incomingDir, 'vacation.jpeg')
const jpegBytes = await sharp(photoBytes).jpeg({ quality: 95 }).toBuffer()
realFs.writeFileSync(jpegPath, jpegBytes)

// A camera-style upload: sensor pixels stored as-is (wide 96×64) with the
// display transform in EXIF, so the stored rotation can be observed.
const orientedJpegPath = realPath.join(incomingDir, 'portrait.jpeg')
const orientedJpegBytes = await sharp(await photoLikePng(96, 64))
  .jpeg({ quality: 95 })
  .withMetadata({ orientation: 6 })
  .toBuffer()
realFs.writeFileSync(orientedJpegPath, orientedJpegBytes)

// A `.png` whose bytes are not a valid PNG: the optimizer must refuse it and the
// legacy verbatim copy must run.
const invalidPngPath = realPath.join(incomingDir, 'not-a-png.png')
const invalidPngBytes = Buffer.from('this file is named .png but is not one')
realFs.writeFileSync(invalidPngPath, invalidPngBytes)

// A natively uploaded WebP: no provenance, so it must keep its behavior.
const nativeWebpPath = realPath.join(incomingDir, 'native.webp')
const nativeWebpBytes = await sharp(await photoLikePng(64, 64))
  .webp({ quality: 90 })
  .toBuffer()
realFs.writeFileSync(nativeWebpPath, nativeWebpBytes)

// Sparse line art: the savings gate keeps the PNG bytes.
const lineArtPath = realPath.join(incomingDir, 'line-art.png')
const lineArtBytes = await sparseLineArtPng()
realFs.writeFileSync(lineArtPath, lineArtBytes)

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

/** 8-bit RGB PNG tagged with a (minimal) ICC profile over photographic pixels. */
function iccTaggedPng(width = 128, height = 128): Buffer {
  const profile = Buffer.alloc(132)
  profile.writeUInt32BE(132, 0)
  profile.write('RGB ', 16, 'ascii')
  profile.write('acsp', 36, 'ascii')
  let state = 2024
  const random = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
  const rowLength = 1 + width * 3
  const raw = Buffer.allocUnsafe(rowLength * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLength
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 3
      const base = 128 + 90 * Math.sin((x / width) * 3.4) * Math.cos((y / height) * 2.2)
      const noise = (random() - 0.5) * 46
      raw[offset] = Math.max(0, Math.min(255, Math.round(base + noise)))
      raw[offset + 1] = Math.max(0, Math.min(255, Math.round(base * 0.75 + noise)))
      raw[offset + 2] = Math.max(0, Math.min(255, Math.round(base * 0.55 + noise)))
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', rgbHeader(width, height)),
    pngChunk('iCCP', Buffer.concat([Buffer.from('ICC\0', 'ascii'), Buffer.from([0]), deflateSync(profile)])),
    pngChunk('IDAT', deflateSync(raw)),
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

const gifPath = realPath.join(incomingDir, 'sticker.gif')
const gifBytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
realFs.writeFileSync(gifPath, gifBytes)

beforeEach(async () => {
  vi.clearAllMocks()
  netFetch.mockReset()
  await fileStorage.clear()
})

const uploadSource = (sourcePath: string): Promise<FileMetadata> =>
  fileStorage.uploadFile(event, { path: sourcePath } as FileMetadata)

const expectWebpStored = (stored: Buffer): void => {
  expect(stored.subarray(0, 4).toString('ascii')).toBe('RIFF')
  expect(stored.subarray(8, 12).toString('ascii')).toBe('WEBP')
}

describe('FileStorage.uploadFile — the write boundary optimizes the image', () => {
  it('stores the optimized bytes as WebP and keeps the original name as provenance', async () => {
    const metadata = await uploadSource(photoPath)

    expect(metadata.origin_name).toBe('photo.png')
    expect(metadata.ext).toBe('.webp')
    expect(metadata.name).toBe(`${metadata.id}.webp`)
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.webp`))
    expect(metadata.count).toBe(1)
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(true)
    expect(displayAttachmentImageExt(metadata)).toBe('.png')

    const stored = realFs.readFileSync(metadata.path)
    expect(stored.length).toBe(metadata.size)
    expect(stored.length).toBeLessThan(photoBytes.length)
    expectWebpStored(stored)

    // Exactly one stored file, and it is the WebP — no leftover PNG copy.
    expect(realFs.readdirSync(storageDir)).toEqual([`${metadata.id}.webp`])
  })

  it('optimizes a JPEG and keeps its .jpeg origin, dimensions and display extension', async () => {
    const metadata = await uploadSource(jpegPath)

    expect(metadata.origin_name).toBe('vacation.jpeg')
    expect(metadata.ext).toBe('.webp')
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(true)
    expect(displayAttachmentImageExt(metadata)).toBe('.jpeg')

    const stored = realFs.readFileSync(metadata.path)
    expect(stored.length).toBeLessThan(jpegBytes.length)
    expectWebpStored(stored)

    const encoded = await sharp(stored).metadata()
    expect(encoded.format).toBe('webp')
    expect(encoded.width).toBe(256)
    expect(encoded.height).toBe(256)
  })

  it('applies the EXIF orientation to the stored pixels instead of dropping the rotation', async () => {
    expect((await sharp(orientedJpegBytes).metadata()).orientation).toBe(6)
    const metadata = await uploadSource(orientedJpegPath)

    // Provenance is unchanged: the user's own name and extension.
    expect(metadata.origin_name).toBe('portrait.jpeg')
    expect(metadata.ext).toBe('.webp')
    expect(displayAttachmentImageExt(metadata)).toBe('.jpeg')

    const stored = realFs.readFileSync(metadata.path)
    expect(stored.length).toBeLessThan(orientedJpegBytes.length)
    expectWebpStored(stored)

    const encoded = await sharp(stored).metadata()
    // The 96×64 sensor grid is stored rotated, so the stored image is 64×96 —
    // the dimensions a correct viewer displays, not a resize.
    expect([encoded.width, encoded.height]).toEqual([64, 96])
    // The rotation lives in the pixels; no EXIF tag has to survive.
    expect(encoded.orientation).toBeUndefined()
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

  it('keeps a source it will not optimize as a verbatim copy', async () => {
    const metadata = await uploadSource(invalidPngPath)

    expect(metadata.origin_name).toBe('not-a-png.png')
    expect(metadata.ext).toBe('.png')
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.png`))
    expect(realFs.readFileSync(metadata.path).equals(invalidPngBytes)).toBe(true)
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(false)
  })

  it('reuses the stored bytes of a repeated verbatim import under the uploader’s own name', async () => {
    const first = await uploadSource(invalidPngPath)
    const second = await uploadSource(invalidPngPath)

    expect(second.id).toBe(first.id)
    expect(second.count).toBe(2)
    // The stored name is the on-disk name, not `name + ext`.
    expect(second.name).toBe(`${first.id}.png`)
    expect(second.origin_name).toBe('not-a-png.png')
  })

  it('leaves a natively uploaded WebP alone', async () => {
    const metadata = await uploadSource(nativeWebpPath)

    expect(metadata.origin_name).toBe('native.webp')
    expect(metadata.ext).toBe('.webp')
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(false)
    expect(realFs.readFileSync(metadata.path).equals(nativeWebpBytes)).toBe(true)

    const payload = await fileStorage.base64Image(event, metadata.name)
    expect(payload.mime).toBe('image/webp')
  })
})

describe('FileStorage — sources whose pixels, frames or savings keep them verbatim', () => {
  it('keeps an animated PNG as a verbatim .png and serves it as image/png', async () => {
    const metadata = await uploadSource(apngPath)

    expect(metadata.origin_name).toBe('animated.png')
    expect(metadata.ext).toBe('.png')
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(false)
    expect(realFs.readFileSync(metadata.path).equals(apngBytes)).toBe(true)

    const payload = await fileStorage.base64Image(event, metadata.name)
    expect(payload.mime).toBe('image/png')
    expect(Buffer.from(payload.base64, 'base64').equals(apngBytes)).toBe(true)
  })

  it('keeps a GIF untouched', async () => {
    const metadata = await uploadSource(gifPath)

    expect(metadata.origin_name).toBe('sticker.gif')
    expect(metadata.ext).toBe('.gif')
    expect(realFs.readFileSync(metadata.path).equals(gifBytes)).toBe(true)

    const payload = await fileStorage.base64Image(event, metadata.name)
    expect(payload.mime).toBe('image/gif')
    expect(Buffer.from(payload.base64, 'base64').equals(gifBytes)).toBe(true)
  })

  it('keeps sparse line art verbatim through the savings gate', async () => {
    const metadata = await uploadSource(lineArtPath)

    expect(metadata.ext).toBe('.png')
    expect(realFs.readFileSync(metadata.path).equals(lineArtBytes)).toBe(true)
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(false)
  })

  it('optimizes an ICC-profiled PNG and keeps the profile in the stored bytes', async () => {
    const metadata = await uploadSource(iccPngPath)

    expect(metadata.ext).toBe('.webp')
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(true)

    const stored = realFs.readFileSync(metadata.path)
    expectWebpStored(stored)
    const encoded = await sharp(stored).metadata()
    expect(encoded.format).toBe('webp')
    expect(encoded.icc?.length).toBe(132)
    expect(Buffer.compare(encoded.icc as Buffer, (await sharp(iccPngBytes).metadata()).icc as Buffer)).toBe(0)
  })
})

describe('FileStorage.savePastedImage — pasted images take the same boundary', () => {
  it('stores WebP bytes under an id while the origin name keeps .png', async () => {
    const metadata = await fileStorage.savePastedImage(event, photoBytes, '.png')

    expect(metadata.ext).toBe('.webp')
    expect(metadata.name).toBe(`${metadata.id}.webp`)
    expect(metadata.origin_name).toBe(`pasted_image_${metadata.id}.png`)
    expect(metadata.path).toBe(realPath.join(storageDir, `${metadata.id}.webp`))
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(true)

    const stored = realFs.readFileSync(metadata.path)
    expect(stored.length).toBe(metadata.size)
    expect(stored.length).toBeLessThan(photoBytes.length)
    expectWebpStored(stored)
  })

  it('normalizes an extensionless-dot caller extension and still stores WebP', async () => {
    const metadata = await fileStorage.savePastedImage(event, photoBytes, 'png')

    expect(metadata.ext).toBe('.webp')
    expect(metadata.name).toBe(`${metadata.id}.webp`)
    expect(metadata.origin_name).toBe(`pasted_image_${metadata.id}.png`)
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(true)
  })

  it('keeps a non-optimizable pasted source verbatim under a dotted extension', async () => {
    const metadata = await fileStorage.savePastedImage(event, gifBytes, 'gif')

    expect(metadata.ext).toBe('.gif')
    expect(metadata.name).toBe(`${metadata.id}.gif`)
    expect(metadata.origin_name).toBe(`pasted_image_${metadata.id}.gif`)
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(false)
    expect(realFs.readFileSync(metadata.path).equals(gifBytes)).toBe(true)
  })
})

describe('FileStorage.saveBase64Image — model-generated images take the same boundary', () => {
  it('stores a PNG data URL as WebP with a dotted stored extension', async () => {
    const metadata = await fileStorage.saveBase64Image(event, `data:image/png;base64,${photoBytes.toString('base64')}`)

    expect(metadata.ext).toBe('.webp')
    expect(metadata.name).toBe(`${metadata.id}.webp`)
    expect(metadata.origin_name).toBe(`${metadata.id}.png`)
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(true)
    expect(realFs.readFileSync(metadata.path).length).toBeLessThan(photoBytes.length)
  })

  it('stores a JPEG data URL as WebP keeping the .jpg origin', async () => {
    const metadata = await fileStorage.saveBase64Image(event, `data:image/jpeg;base64,${jpegBytes.toString('base64')}`)

    expect(metadata.ext).toBe('.webp')
    expect(metadata.origin_name).toBe(`${metadata.id}.jpg`)
    expect(displayAttachmentImageExt(metadata)).toBe('.jpg')
    expectWebpStored(realFs.readFileSync(metadata.path))
  })

  it('keeps a non-image base64 payload verbatim', async () => {
    const metadata = await fileStorage.saveBase64Image(
      event,
      `data:application/pdf;base64,${Buffer.from('%PDF-1.4').toString('base64')}`
    )

    expect(metadata.ext).toBe('.pdf')
    expect(metadata.name).toBe(`${metadata.id}.pdf`)
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(false)
  })
})

describe('FileStorage.downloadFile — downloaded images take the same boundary', () => {
  const responseFor = (body: Buffer, headers: Record<string, string>) => ({
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
  })

  it('stores a downloaded PNG as WebP and keeps the URL file name as provenance', async () => {
    netFetch.mockResolvedValue(responseFor(photoBytes, { 'content-type': 'image/png' }))

    const metadata = await fileStorage.downloadFile(event, 'https://example.com/assets/photo.png')

    expect(metadata.origin_name).toBe('photo.png')
    expect(metadata.ext).toBe('.webp')
    expect(metadata.name).toBe(`${metadata.id}.webp`)
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(true)
    expect(realFs.readFileSync(metadata.path).length).toBeLessThan(photoBytes.length)
  })

  it('leaves a downloaded GIF untouched', async () => {
    netFetch.mockResolvedValue(responseFor(gifBytes, { 'content-type': 'image/gif' }))

    const metadata = await fileStorage.downloadFile(event, 'https://example.com/sticker.gif')

    expect(metadata.ext).toBe('.gif')
    expect(isOptimizedImageStoredAsWebp(metadata)).toBe(false)
    expect(realFs.readFileSync(metadata.path).equals(gifBytes)).toBe(true)
  })
})

describe('FileStorage.base64Image — the request payload is the stored representation', () => {
  it('serves an optimized attachment as image/webp with the stored bytes verbatim', async () => {
    const metadata = await uploadSource(photoPath)
    const stored = realFs.readFileSync(metadata.path)

    const payload = await fileStorage.base64Image(event, metadata.name)

    expect(payload.mime).toBe('image/webp')
    expect(payload.data.startsWith('data:image/webp;base64,')).toBe(true)
    const decoded = Buffer.from(payload.base64, 'base64')
    expect(decoded.equals(stored)).toBe(true)
    expect(decoded.length).toBe(metadata.size)
    expectWebpStored(decoded)
  })
})

describe('FileStorage — stored-file dedupe is scoped to the chat-upload ingress', () => {
  const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

  const stubbedResponse = (body: Buffer, headers: Record<string, string>) => ({
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
  })

  /** The stored name still resolves from the row alone, with a uuid-shaped id. */
  const expectStoredNameMatchesId = (metadata: FileMetadata): void => {
    expect(metadata.id).toMatch(UUID_SHAPED)
    expect(metadata.name).toBe(`${metadata.id}${metadata.ext}`)
    expect(metadata.path).toBe(realPath.join(storageDir, metadata.name))
  }

  const storedNames = (): string[] => realFs.readdirSync(storageDir).sort()

  it('keeps every pasted image in a file of its own', async () => {
    const first = await fileStorage.savePastedImage(event, photoBytes, '.png')
    const second = await fileStorage.savePastedImage(event, photoBytes, '.png')

    expectStoredNameMatchesId(first)
    expectStoredNameMatchesId(second)
    expect(first.ext).toBe('.webp')
    expect(second.ext).toBe('.webp')
    expect(second.id).not.toBe(first.id)
    expect(second.origin_name).toBe(`pasted_image_${second.id}.png`)
    expect(first.origin_name).toBe(`pasted_image_${first.id}.png`)

    // Identical source bytes, two independently owned files.
    expect(storedNames()).toEqual([first.name, second.name].sort())
    expect(realFs.readFileSync(second.path).equals(realFs.readFileSync(first.path))).toBe(true)
  })

  it('keeps every generated image and every download in a file of its own', async () => {
    const dataUrl = `data:image/png;base64,${photoBytes.toString('base64')}`
    const generated = await fileStorage.saveBase64Image(event, dataUrl)
    const generatedAgain = await fileStorage.saveBase64Image(event, dataUrl)

    netFetch.mockResolvedValue(stubbedResponse(photoBytes, { 'content-type': 'image/png' }))
    const downloaded = await fileStorage.downloadFile(event, 'https://example.com/assets/photo.png')
    const downloadedAgain = await fileStorage.downloadFile(event, 'https://example.com/assets/photo.png')

    for (const metadata of [generated, generatedAgain, downloaded, downloadedAgain]) {
      expectStoredNameMatchesId(metadata)
    }
    expect(generatedAgain.id).not.toBe(generated.id)
    expect(downloadedAgain.id).not.toBe(downloaded.id)
    expect(storedNames()).toEqual([generated.name, generatedAgain.name, downloaded.name, downloadedAgain.name].sort())
  })

  it('does not adopt a note image as a chat attachment, and deleting it leaves the attachment intact', async () => {
    const pasted = await fileStorage.savePastedImage(event, photoBytes, '.png')
    const pastedBytes = realFs.readFileSync(pasted.path)

    const uploaded = await uploadSource(photoPath)

    // The optimized bytes are already on disk under the note's file, yet the
    // upload owns its own copy: the scope lives in the naming uuid's version
    // digit (v8 for a single owner, v4 for the shared/dedupe scope).
    expect(uploaded.path).not.toBe(pasted.path)
    expect(uploaded.id).not.toBe(pasted.id)
    expectStoredNameMatchesId(uploaded)
    expect(pasted.id.charAt(14)).toBe('8')
    expect(uploaded.id.charAt(14)).toBe('4')
    expect(realFs.readFileSync(uploaded.path).equals(pastedBytes)).toBe(true)

    // Chat-upload dedupe itself is unchanged, even with an identical note-owned
    // file present.
    const reuploaded = await uploadSource(photoPath)
    expect(reuploaded.id).toBe(uploaded.id)
    expect(reuploaded.count).toBe(2)

    // Deleting the note image must not take the attachment's bytes with it.
    await fileStorage.deleteFile(event, pasted.name)
    expect(await fileStorage.fileExists(event, pasted.name)).toBe(false)
    expect(await fileStorage.fileExists(event, uploaded.name)).toBe(true)
    expect(realFs.readFileSync(uploaded.path).equals(pastedBytes)).toBe(true)
  })

  it('does not adopt a chat attachment as a download, and deleting the download leaves the attachment intact', async () => {
    const uploaded = await uploadSource(photoPath)
    const uploadedBytes = realFs.readFileSync(uploaded.path)

    netFetch.mockResolvedValue(stubbedResponse(photoBytes, { 'content-type': 'image/png' }))
    const downloaded = await fileStorage.downloadFile(event, 'https://example.com/assets/photo.png')

    expect(downloaded.path).not.toBe(uploaded.path)
    expect(downloaded.id).not.toBe(uploaded.id)
    expectStoredNameMatchesId(downloaded)
    expect(realFs.readFileSync(downloaded.path).equals(uploadedBytes)).toBe(true)

    await fileStorage.deleteFile(event, downloaded.name)
    expect(await fileStorage.fileExists(event, downloaded.name)).toBe(false)
    expect(await fileStorage.fileExists(event, uploaded.name)).toBe(true)

    // The attachment still resolves onto its own file afterwards.
    const reuploaded = await uploadSource(photoPath)
    expect(reuploaded.id).toBe(uploaded.id)
    expect(realFs.readFileSync(uploaded.path).equals(uploadedBytes)).toBe(true)
  })

  it('keeps the verbatim fallback of the owning ingresses out of chat-upload adoption', async () => {
    const pasted = await fileStorage.savePastedImage(event, gifBytes, 'gif')
    expect(pasted.ext).toBe('.gif')

    // Byte comparison alone would adopt the note file here, because it holds
    // exactly these bytes.
    const uploaded = await uploadSource(gifPath)
    expect(uploaded.path).not.toBe(pasted.path)
    expect(uploaded.ext).toBe('.gif')
    expectStoredNameMatchesId(uploaded)
    expect(realFs.readFileSync(uploaded.path).equals(gifBytes)).toBe(true)

    netFetch.mockResolvedValue(stubbedResponse(gifBytes, { 'content-type': 'image/gif' }))
    const downloaded = await fileStorage.downloadFile(event, 'https://example.com/sticker.gif')
    expect(downloaded.path).not.toBe(pasted.path)
    expect(downloaded.path).not.toBe(uploaded.path)

    await fileStorage.deleteFile(event, pasted.name)
    expect(await fileStorage.fileExists(event, pasted.name)).toBe(false)
    expect(await fileStorage.fileExists(event, uploaded.name)).toBe(true)
    expect(realFs.readFileSync(uploaded.path).equals(gifBytes)).toBe(true)

    // A repeated chat upload still reuses the upload's own stored copy.
    const reuploaded = await uploadSource(gifPath)
    expect(reuploaded.id).toBe(uploaded.id)
  })
})
