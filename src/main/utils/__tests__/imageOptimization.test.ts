/**
 * PNG → WebP import optimization: encoding contract.
 *
 * A newly imported static standard PNG is re-encoded once, at import, so the
 * stored bytes are WebP while the attachment keeps behaving like the PNG the
 * user gave us. This suite pins the parts of that contract the import path and
 * the request path depend on:
 *
 * - which encode branch a source lands on (lossless for UI/screenshot-like and
 *   every uncertain source, high-quality lossy only for clearly photographic
 *   content);
 * - that the encoded dimensions never change;
 * - that the lossless branch really is lossless for the alpha channel and for
 *   every visible pixel (the quality findings showed lossy chroma bleed on thin
 *   coloured UI lines, which is why uncertain sources must stay lossless);
 * - that encoding is deterministic, because the stored-file dedupe matches on a
 *   hash of the encoded bytes;
 * - that sources whose semantics cannot be preserved keep their original bytes;
 * - that the request-side re-encode back to PNG produces a real PNG.
 *
 * Fixtures are generated in-process (no image files are read from disk). The
 * classifier is evidence-driven rather than authoritative, so the tests assert
 * the *observed* branch for clearly-typed sources only — never a general claim
 * that a source class is always recognized.
 */
import { deflateSync } from 'node:zlib'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { MIN_ADOPTED_SAVING_RATIO, optimizeStaticPngToWebp, transcodeStoredWebpToPng } from '../imageOptimization'

/** Small deterministic PRNG so fixtures are byte-identical on every run. */
function makePrng(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
}

/** UI/screenshot-like source: broad flat areas, thin dark text runs, coloured hairlines. */
async function uiScreenshotPng(width = 640, height = 480): Promise<Buffer> {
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

/** Photographic source: smooth gradients plus dense per-pixel noise. */
async function photoLikePng(width = 256, height = 256, amplitude = 40): Promise<Buffer> {
  const random = makePrng(4242)
  const raw = Buffer.allocUnsafe(width * height * 3)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3
      const base = 128 + 100 * Math.sin((x / width) * 3.1) * Math.cos((y / height) * 2.7)
      const noise = (random() - 0.5) * amplitude
      raw[offset] = Math.max(0, Math.min(255, base + noise))
      raw[offset + 1] = Math.max(0, Math.min(255, base * 0.8 + noise))
      raw[offset + 2] = Math.max(0, Math.min(255, base * 0.6 + noise))
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toBuffer()
}

/** Source with a genuine alpha ramp, so partial transparency is exercised. */
async function alphaArtPng(width = 128, height = 128): Promise<Buffer> {
  const raw = Buffer.allocUnsafe(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      raw[offset] = Math.round((x * 255) / width)
      raw[offset + 1] = Math.round((y * 255) / height)
      raw[offset + 2] = 200
      raw[offset + 3] = Math.round((255 * (x + y)) / (width + height))
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 6 })
    .toBuffer()
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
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

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * Hand-built 16-bit RGB PNG. sharp cannot round-trip a 16-bit PNG through its
 * own encoder in this version, and the depth is exactly the unsupported
 * semantic the optimizer must refuse, so the file is assembled directly.
 */
function sixteenBitPng(width = 32, height = 32): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 16 // bit depth
  header[9] = 2 // colour type: truecolour
  const rowLength = 1 + width * 3 * 2
  const raw = Buffer.allocUnsafe(rowLength * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLength
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 6
      raw.writeUInt16BE((x * 257) % 65536, offset)
      raw.writeUInt16BE((y * 257) % 65536, offset + 2)
      raw.writeUInt16BE(((x + y) * 129) % 65536, offset + 4)
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/** A PNG carrying a non-trivial EXIF orientation (libwebp conversion would need a rotation). */
async function orientedPng(orientation = 6): Promise<Buffer> {
  const base = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 200, b: 30 } } })
    .png()
    .toBuffer()
  return sharp(base).withMetadata({ orientation }).png().toBuffer()
}

/** Fully decoded RGBA bytes, so channel comparisons are on actual pixels. */
async function rgba(source: Buffer): Promise<Buffer> {
  return sharp(source).ensureAlpha().raw().toBuffer()
}
/** Filter byte 0 + RGB triples, the raw form a PNG decoder expects. */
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

/** Minimal 132-byte RGB profile header: enough for a decoder to report a tag. */
function minimalIccProfile(): Buffer {
  const profile = Buffer.alloc(132)
  profile.writeUInt32BE(132, 0)
  profile.write('RGB ', 16, 'ascii')
  profile.write('acsp', 36, 'ascii')
  return profile
}

/**
 * 8-bit RGB PNG carrying an embedded ICC profile (`iCCP` chunk).
 *
 * A tagged Display P3 source reports `space: 'srgb'` here, so the profile tag —
 * not the colour space — is the only signal that these pixels are defined
 * relative to a profile the WebP/PNG re-encode would drop.
 */
function iccTaggedPng(width = 64, height = 64): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // colour type: truecolour
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk(
      'iCCP',
      Buffer.concat([Buffer.from('ICC\0', 'ascii'), Buffer.from([0]), deflateSync(minimalIccProfile())])
    ),
    pngChunk('IDAT', deflateSync(rgbRows(width, height, [200, 30, 40]))),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function frameControl(sequence: number, width: number, height: number): Buffer {
  const chunk = Buffer.alloc(26)
  chunk.writeUInt32BE(sequence, 0)
  chunk.writeUInt32BE(width, 4)
  chunk.writeUInt32BE(height, 8)
  chunk.writeUInt16BE(1, 20) // delay numerator
  chunk.writeUInt16BE(10, 22) // delay denominator
  return chunk
}

/**
 * Valid two-frame APNG: `acTL` declares the animation before the first `IDAT`,
 * the second frame rides in `fdAT`. This is the smallest container the optimizer
 * must recognise as animated, because the decoder reports no animation
 * metadata for it.
 */
function animatedPng(width = 32, height = 32): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2

  const animationControl = Buffer.alloc(8)
  animationControl.writeUInt32BE(2, 0) // num_frames
  animationControl.writeUInt32BE(0, 4) // num_plays: infinite

  const secondFrameSequence = Buffer.alloc(4)
  secondFrameSequence.writeUInt32BE(2, 0)

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('acTL', animationControl),
    pngChunk('fcTL', frameControl(0, width, height)),
    pngChunk('IDAT', deflateSync(rgbRows(width, height, [255, 0, 0]))),
    pngChunk('fcTL', frameControl(1, width, height)),
    pngChunk('fdAT', Buffer.concat([secondFrameSequence, deflateSync(rgbRows(width, height, [0, 0, 255]))])),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/** Inserts chunks immediately after `IHDR`, the position ancillary chunks use. */
function withChunksAfterIhdr(png: Buffer, extras: Buffer[]): Buffer {
  const ihdrEnd = 8 + 12 + png.readUInt32BE(8)
  return Buffer.concat([png.subarray(0, ihdrEnd), ...extras, png.subarray(ihdrEnd)])
}

describe('optimizeStaticPngToWebp — encode branch selection', () => {
  it('keeps a UI screenshot on the lossless branch, preserves dimensions and saves space', async () => {
    const source = await uiScreenshotPng()

    const result = await optimizeStaticPngToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossless')
    expect(result?.width).toBe(640)
    expect(result?.height).toBe(480)
    expect(result?.bytes).toBe(result?.buffer.length as number)
    expect(result?.buffer.length).toBeLessThanOrEqual(source.length * MIN_ADOPTED_SAVING_RATIO)

    const encoded = await sharp(result?.buffer).metadata()
    expect(encoded.format).toBe('webp')
    expect(encoded.width).toBe(640)
    expect(encoded.height).toBe(480)
  })

  it('uses the high-quality lossy branch for clearly photographic content', async () => {
    const source = await photoLikePng()

    const result = await optimizeStaticPngToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossy')
    expect(result?.width).toBe(256)
    expect(result?.height).toBe(256)
    expect(result?.buffer.length).toBeLessThanOrEqual(source.length * MIN_ADOPTED_SAVING_RATIO)
  })

  it('produces identical bytes for identical input (the stored-file dedupe hashes them)', async () => {
    const source = await uiScreenshotPng()

    const first = await optimizeStaticPngToWebp(source)
    const second = await optimizeStaticPngToWebp(source)

    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(Buffer.compare(first?.buffer as Buffer, second?.buffer as Buffer)).toBe(0)
    expect(first?.mode).toBe(second?.mode)
    expect(first?.bytes).toBe(second?.bytes)
  })
})

describe('optimizeStaticPngToWebp — alpha and edge semantics', () => {
  it('keeps the alpha channel bit-exact and every visible pixel unchanged on the lossless branch', async () => {
    const source = await alphaArtPng()

    const result = await optimizeStaticPngToWebp(source)
    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossless')

    const original = await rgba(source)
    const encoded = await rgba(result?.buffer as Buffer)
    expect(encoded.length).toBe(original.length)

    for (let index = 0; index < original.length; index += 4) {
      // Alpha is the displayed transparency, so it must match exactly.
      expect(encoded[index + 3]).toBe(original[index + 3])
      // Colour under a fully transparent pixel is not displayed; WebP may
      // normalise it. Every visible pixel must match exactly.
      if (original[index + 3] > 0) {
        expect(encoded[index]).toBe(original[index])
        expect(encoded[index + 1]).toBe(original[index + 1])
        expect(encoded[index + 2]).toBe(original[index + 2])
      }
    }
  })
})

describe('optimizeStaticPngToWebp — sources whose semantics it will not change', () => {
  it('returns null for bytes that are not a PNG at all', async () => {
    expect(await optimizeStaticPngToWebp(Buffer.from('definitely not an image'))).toBeNull()
    expect(await optimizeStaticPngToWebp(Buffer.alloc(0))).toBeNull()
  })

  it('returns null for a truncated PNG instead of throwing', async () => {
    const source = await uiScreenshotPng(160, 120)
    const truncated = source.subarray(0, Math.floor(source.length / 2))

    expect(await optimizeStaticPngToWebp(truncated)).toBeNull()
  })

  it('returns null for a 16-bit PNG (depth is a colour decision this pipeline does not make)', async () => {
    const source = sixteenBitPng()
    expect((await sharp(source).metadata()).depth).toBe('ushort')

    expect(await optimizeStaticPngToWebp(source)).toBeNull()
  })

  it('returns null for a source carrying a non-trivial EXIF orientation (never rotates pixels)', async () => {
    const source = await orientedPng(6)
    expect((await sharp(source).metadata()).orientation).toBe(6)

    expect(await optimizeStaticPngToWebp(source)).toBeNull()
  })
})

describe('optimizeStaticPngToWebp — container checks metadata cannot supply', () => {
  it('returns null for a valid two-frame APNG even though the decoder reports a single page', async () => {
    const source = animatedPng()

    const metadata = await sharp(source).metadata()
    // The decoder decodes this APNG happily and reports no animation metadata,
    // which is exactly why the container has to be inspected instead.
    expect(metadata.format).toBe('png')
    expect(metadata.pages).toBeUndefined()
    expect(metadata.pageHeight).toBeUndefined()
    expect(metadata.loop).toBeUndefined()

    expect(await optimizeStaticPngToWebp(source)).toBeNull()
  })

  it('returns null for a PNG carrying an ICC profile, which still reports space srgb', async () => {
    const source = iccTaggedPng()

    const metadata = await sharp(source).metadata()
    expect(metadata.space).toBe('srgb')
    expect(metadata.icc?.length).toBe(132)

    expect(await optimizeStaticPngToWebp(source)).toBeNull()
  })

  it('still optimizes a static PNG whose ancillary chunks precede the image data', async () => {
    const physical = Buffer.alloc(9)
    physical.writeUInt32BE(2835, 0)
    physical.writeUInt32BE(2835, 4)
    physical[8] = 1 // unit: metre
    const source = withChunksAfterIhdr(await uiScreenshotPng(320, 240), [
      pngChunk('pHYs', physical),
      pngChunk('tEXt', Buffer.from('Comment\0generated fixture', 'latin1'))
    ])

    const result = await optimizeStaticPngToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossless')
    expect(result?.buffer.length).toBeLessThanOrEqual(source.length * MIN_ADOPTED_SAVING_RATIO)
  })

  it('rejects a PNG whose chunk list declares an impossible payload length', async () => {
    const bogus = Buffer.concat([
      PNG_SIGNATURE,
      Buffer.from([0xff, 0xff, 0xff, 0xff]), // length far beyond the buffer
      Buffer.from('IDAT', 'ascii'),
      Buffer.alloc(8)
    ])

    expect(await optimizeStaticPngToWebp(bogus)).toBeNull()
  })

  it('rejects a PNG whose chunk type is not four ASCII letters', async () => {
    const bogus = Buffer.concat([
      PNG_SIGNATURE,
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0x01, 0x02, 0x03, 0x04]),
      Buffer.alloc(4)
    ])

    expect(await optimizeStaticPngToWebp(bogus)).toBeNull()
  })
})

describe('transcodeStoredWebpToPng', () => {
  it('re-encodes a stored WebP into a real PNG of the same size', async () => {
    const optimized = await optimizeStaticPngToWebp(await alphaArtPng())
    expect(optimized).not.toBeNull()

    const png = await transcodeStoredWebpToPng(optimized?.buffer as Buffer)

    expect(png).not.toBeNull()
    expect((png as Buffer).subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)).toBe(true)
    const metadata = await sharp(png as Buffer).metadata()
    expect(metadata.format).toBe('png')
    expect(metadata.width).toBe(128)
    expect(metadata.height).toBe(128)
  })

  it('preserves visible pixels and the alpha channel across the round trip', async () => {
    const source = await alphaArtPng()
    const optimized = await optimizeStaticPngToWebp(source)
    const png = await transcodeStoredWebpToPng(optimized?.buffer as Buffer)

    const original = await rgba(source)
    const roundTripped = await rgba(png as Buffer)
    expect(roundTripped.length).toBe(original.length)

    for (let index = 0; index < original.length; index += 4) {
      expect(roundTripped[index + 3]).toBe(original[index + 3])
      if (original[index + 3] > 0) {
        expect(roundTripped[index]).toBe(original[index])
        expect(roundTripped[index + 1]).toBe(original[index + 1])
        expect(roundTripped[index + 2]).toBe(original[index + 2])
      }
    }
  })

  it('returns null for bytes that are not WebP, so callers keep the stored representation', async () => {
    expect(await transcodeStoredWebpToPng(await uiScreenshotPng(96, 96))).toBeNull()
    expect(await transcodeStoredWebpToPng(Buffer.alloc(0))).toBeNull()
  })
})
