/**
 * Image → WebP write-boundary optimization: encoder contract.
 *
 * A newly imported static PNG / JPEG / BMP is re-encoded once, on write, so the
 * stored bytes are WebP while the attachment keeps behaving like the file the
 * user gave us. This suite pins the parts of that contract storage and the
 * request path depend on:
 *
 * - one uniform encode profile (quality 88, balanced effort) for every ordinary
 *   8-bit sRGB source — photographs, screenshots, line art — with no content
 *   classifier deciding the branch;
 * - the encoded dimensions are the display dimensions: never a resize, and for
 *   an axis-swapping EXIF orientation the source's width/height exchanged,
 *   because the transform is baked into the pixels;
 * - visible transparency survives bit-exactly;
 * - an embedded ICC profile is carried over, not used as a reason to skip the
 *   conversion;
 * - the lossless branch is a fallback for representability only (depth / colour
 *   space an 8-bit lossy encode cannot hold), never a general default; it avoids
 *   *adding* DCT error to the unavoidable 8-bit RGBA reduction instead of
 *   preserving the source's depth or colour space;
 * - a candidate is adopted only when it is strictly smaller than its source, so
 *   a source the WebP encoder cannot shrink keeps its original bytes;
 * - animated / multi-image containers keep their bytes, while an EXIF-oriented
 *   source is normalized (rotation applied to the pixels) instead of skipped;
 * - encoding is deterministic, because the stored-file dedupe hashes the
 *   encoded bytes.
 *
 * Fixtures are generated in-process (no image files are read from disk), so the
 * thresholds below are pinned to byte-exact reproducible inputs.
 */
import { deflateSync } from 'node:zlib'

import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { isAdoptedSize, optimizeImageToWebp, WEBP_LOSSY_OPTIONS } from '../imageOptimization'

/** Small deterministic PRNG so fixtures are byte-identical on every run. */
function makePrng(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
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

/** Antialiased UI capture: gradient panel and blur-softened glyph blocks. */
async function antialiasedScreenshotPng(width = 800, height = 600): Promise<Buffer> {
  const svg: string[] = [
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">`,
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0" stop-color="#f7f9fc"/><stop offset="1" stop-color="#dde5ef"/></linearGradient>',
    '<filter id="blur"><feGaussianBlur stdDeviation="0.7"/></filter></defs>',
    `<rect width="${width}" height="${height}" fill="url(#g)"/>`,
    '<g filter="url(#blur)" fill="#202020">'
  ]
  for (let line = 0; line < 40; line += 1) {
    let x = 24
    const y = 24 + line * 14
    while (x < width - 60) {
      const wordWidth = 18 + ((line * 31 + x) % 90)
      svg.push(`<rect x="${x}" y="${y}" width="${wordWidth}" height="7" rx="1.5"/>`)
      x += wordWidth + 10
    }
  }
  svg.push('</g>')
  for (let i = 0; i < 40; i += 1) {
    svg.push(
      `<rect x="${30 + i * 17}" y="${520 + (i % 5) * 12}" width="46" height="8" rx="4" fill="#3a6ea5" opacity="0.8" filter="url(#blur)"/>`
    )
  }
  svg.push('</svg>')
  return sharp(Buffer.from(svg.join('')))
    .png({ compressionLevel: 6 })
    .toBuffer()
}

/**
 * Sparse 1px line art: dense thin geometry that PNG's filters already store very
 * cheaply, so a lossy re-encode is larger than the source. This is the savings
 * gate's reference source, not a claim about a content class.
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

/** Source with a genuine alpha ramp, so partial transparency is exercised. */
async function alphaArtPng(width = 200, height = 200): Promise<Buffer> {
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
 * own encoder in this version, and the depth is exactly the representability
 * limit that selects the lossless branch, so the file is assembled directly.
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

/**
 * Quadrant colours of the orientation fixture, in *stored* (unrotated) order:
 * the four corners are strongly distinguishable so a wrong rotation cannot pass
 * by accident.
 */
const ORIENTATION_CORNERS = {
  TL: [230, 40, 40],
  TR: [40, 190, 60],
  BL: [40, 60, 220],
  BR: [235, 235, 235]
} as const

/** Corner names of a decoded image, in display (top-left origin) order. */
type ImageCorner = 'TL' | 'TR' | 'BL' | 'BR'

/**
 * JPEG whose pixels are the four {@link ORIENTATION_CORNERS} quadrants plus
 * per-pixel noise, tagged with an EXIF orientation.
 *
 * A real camera writes the sensor pixels as stored and records the display
 * transform in EXIF, so the fixture keeps the pixel grid fixed (96×64) and only
 * varies the tag. The noise keeps the JPEG large enough that a quality-88 WebP
 * is strictly smaller than the source, so the adoption gate is exercised too.
 */
async function orientedCornerJpeg(orientation: number, width = 96, height = 64): Promise<Buffer> {
  const random = makePrng(777)
  const raw = Buffer.allocUnsafe(width * height * 3)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const quadrant =
        y < height / 2
          ? x < width / 2
            ? ORIENTATION_CORNERS.TL
            : ORIENTATION_CORNERS.TR
          : x < width / 2
            ? ORIENTATION_CORNERS.BL
            : ORIENTATION_CORNERS.BR
      const offset = (y * width + x) * 3
      for (let channel = 0; channel < 3; channel += 1) {
        const noise = (random() - 0.5) * 24
        raw[offset + channel] = Math.max(0, Math.min(255, Math.round(quadrant[channel] + noise)))
      }
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 95 })
    .withMetadata({ orientation })
    .toBuffer()
}

/**
 * Mean colour of a small patch at each corner of the decoded image.
 *
 * Decoding never auto-orients, so this reads the pixels exactly as stored —
 * which is what "the stored pixels must already be rotated" is judged against.
 */
async function cornerMeans(source: Buffer, patch = 8): Promise<Record<ImageCorner, number[]>> {
  const { data, info } = await sharp(source).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const { width, height } = info
  const patchMean = (startX: number, startY: number): number[] => {
    const sums = [0, 0, 0]
    let count = 0
    for (let y = startY; y < Math.min(startY + patch, height); y += 1) {
      for (let x = startX; x < Math.min(startX + patch, width); x += 1) {
        const offset = (y * width + x) * 4
        sums[0] += data[offset]
        sums[1] += data[offset + 1]
        sums[2] += data[offset + 2]
        count += 1
      }
    }
    return sums.map((sum) => Math.round(sum / count))
  }
  return {
    TL: patchMean(0, 0),
    TR: patchMean(width - patch, 0),
    BL: patchMean(0, height - patch),
    BR: patchMean(width - patch, height - patch)
  }
}

/** Per-channel distance between two sampled colours (noise-tolerant comparison). */
function colourDistance(actual: number[], expected: readonly number[]): number {
  return Math.max(...expected.map((value, index) => Math.abs(actual[index] - value)))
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

/**
 * Minimal big-endian TIFF block holding one Orientation entry: the payload of
 * a PNG `eXIf` chunk. No writer here can tag a PNG with an orientation through
 * `sharp`, so the block is assembled by hand to build an oriented *and*
 * colour-tagged source.
 */
function exifOrientationTiff(orientation: number): Buffer {
  const tiff = Buffer.alloc(26)
  tiff.write('MM', 0, 'ascii')
  tiff.writeUInt16BE(42, 2)
  tiff.writeUInt32BE(8, 4) // IFD0 offset
  tiff.writeUInt16BE(1, 8) // one entry
  tiff.writeUInt16BE(0x0112, 10) // Orientation tag
  tiff.writeUInt16BE(3, 12) // SHORT
  tiff.writeUInt32BE(1, 14) // count
  tiff.writeUInt16BE(orientation, 18)
  tiff.writeUInt32BE(0, 22) // no next IFD
  return tiff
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
 * 8-bit RGB PNG carrying an embedded ICC profile (`iCCP` chunk) over
 * photographic pixels.
 *
 * A tagged Display P3 source reports `space: 'srgb'` here, so the profile tag —
 * not the colour space — is the only signal that these pixels are defined
 * relative to a profile, which is why it must travel with the WebP instead of
 * being dropped or used as a reason to skip the conversion. The content is
 * photographic so the WebP is much smaller than the PNG and reaches the size
 * gate rather than being rejected on bytes.
 */
function iccTaggedPng(width = 128, height = 128): Buffer {
  const random = makePrng(2024)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // colour type: truecolour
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
    pngChunk('IHDR', header),
    pngChunk(
      'iCCP',
      Buffer.concat([Buffer.from('ICC\0', 'ascii'), Buffer.from([0]), deflateSync(minimalIccProfile())])
    ),
    pngChunk('IDAT', deflateSync(raw)),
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

/** 1×1 transparent GIF — the animated format that must never be re-encoded. */
const ONE_PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

/** Inserts chunks immediately after `IHDR`, the position ancillary chunks use. */
function withChunksAfterIhdr(png: Buffer, extras: Buffer[]): Buffer {
  const ihdrEnd = 8 + 12 + png.readUInt32BE(8)
  return Buffer.concat([png.subarray(0, ihdrEnd), ...extras, png.subarray(ihdrEnd)])
}

/** `gAMA` payload: PNG stores the transfer gamma as gamma × 100000. */
function gammaChunk(gamma: number): Buffer {
  const payload = Buffer.alloc(4)
  payload.writeUInt32BE(gamma)
  return pngChunk('gAMA', payload)
}

/** sRGB's own primaries and white point, as a standard `cHRM` chunk states them. */
const SRGB_CHRM = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000] as const

/** Display P3-style primaries: deliberately *not* sRGB's. */
const NON_SRGB_CHRM = [31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000] as const

/**
 * `cHRM` payload: eight 4-byte values (white point x/y, red x/y, green x/y,
 * blue x/y) scaled by 100000.
 */
function chrmChunk(values: readonly number[]): Buffer {
  const payload = Buffer.alloc(values.length * 4)
  values.forEach((value, index) => payload.writeUInt32BE(value, index * 4))
  return pngChunk('cHRM', payload)
}

/** `sRGB` payload: one byte of rendering intent (0 = perceptual). */
function srgbTagChunk(): Buffer {
  return pngChunk('sRGB', Buffer.from([0]))
}

/** Peak signal-to-noise ratio between two same-sized RGBA rasters. */
function psnr(a: Buffer, b: Buffer): number {
  let sum = 0
  for (let index = 0; index < a.length; index += 1) {
    const delta = a[index] - b[index]
    sum += delta * delta
  }
  const mse = sum / a.length
  return mse === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / mse)
}

describe('optimizeImageToWebp — uniform lossy adoption at the source dimensions', () => {
  it('re-encodes a photographic PNG lossily, keeping dimensions and saving most of the bytes', async () => {
    const source = await photoLikePng()

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.format).toBe('png')
    expect(result?.mode).toBe('lossy')
    expect(result?.width).toBe(256)
    expect(result?.height).toBe(256)
    expect(result?.bytes).toBe(result?.buffer.length as number)
    expect(result?.buffer.length).toBeLessThan(source.length)

    const encoded = await sharp(result?.buffer as Buffer).metadata()
    expect(encoded.format).toBe('webp')
    expect(encoded.width).toBe(256)
    expect(encoded.height).toBe(256)

    // Quality statement: q88 on this photographic source stays well above
    // "visually natural" territory (~41 dB measured).
    const quality = psnr(await rgba(source), await rgba(result?.buffer as Buffer))
    expect(quality).toBeGreaterThanOrEqual(35)
  })

  it('never resizes: odd source dimensions come back unchanged', async () => {
    const source = await photoLikePng(333, 217)

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.width).toBe(333)
    expect(result?.height).toBe(217)
    const encoded = await sharp(result?.buffer as Buffer).metadata()
    expect(encoded.width).toBe(333)
    expect(encoded.height).toBe(217)
  })

  it('re-encodes a JPEG lossily and keeps its dimensions', async () => {
    const source = await sharp(await photoLikePng(320, 320))
      .jpeg({ quality: 95 })
      .toBuffer()

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.format).toBe('jpeg')
    expect(result?.mode).toBe('lossy')
    expect(result?.width).toBe(320)
    expect(result?.height).toBe(320)
    expect(result?.buffer.length).toBeLessThan(source.length)
    const encoded = await sharp(result?.buffer as Buffer).metadata()
    expect(encoded.format).toBe('webp')
    expect(encoded.width).toBe(320)
    expect(encoded.height).toBe(320)
  })

  it('re-encodes an antialiased UI screenshot lossily instead of keeping it', async () => {
    const source = await antialiasedScreenshotPng()

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossy')
    expect(result?.width).toBe(800)
    expect(result?.height).toBe(600)
    expect(result?.buffer.length).toBeLessThan(source.length)
    const quality = psnr(await rgba(source), await rgba(result?.buffer as Buffer))
    expect(quality).toBeGreaterThanOrEqual(40)
  })

  it('still optimizes a static PNG whose ancillary chunks precede the image data', async () => {
    const physical = Buffer.alloc(9)
    physical.writeUInt32BE(2835, 0)
    physical.writeUInt32BE(2835, 4)
    physical[8] = 1 // unit: metre
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [
      pngChunk('pHYs', physical),
      pngChunk('tEXt', Buffer.from('Comment\0generated fixture', 'latin1'))
    ])

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.width).toBe(320)
    expect(result?.height).toBe(240)
    expect(result?.buffer.length).toBeLessThan(source.length)
  })
})

/**
 * Appends zero bytes after the PNG's own `IEND` chunk so the source is exactly
 * `totalBytes` long.
 *
 * The padding sits outside the chunk list the optimizer inspects (that walk
 * stops at the image data) and every decoder stops at `IEND`, so the decoded
 * pixels — and therefore the encoded candidate — are unchanged. That is what
 * makes the adoption boundary reachable at an exact byte count instead of
 * relying on a fixture that happens to land near it.
 */
function padPngTo(source: Buffer, totalBytes: number): Buffer {
  return Buffer.concat([source, Buffer.alloc(totalBytes - source.length)])
}

describe('optimizeImageToWebp — adoption boundary: strictly smaller or keep the source', () => {
  it('keeps the source bytes when the re-encode is larger than the source', async () => {
    const source = await sparseLineArtPng()

    // The gate exists because of exactly this shape: sparse thin line art that
    // PNG stores better than a lossy WebP.
    const direct = await sharp(source).webp(WEBP_LOSSY_OPTIONS).toBuffer()
    expect(direct.length).toBeGreaterThan(source.length)
    expect(isAdoptedSize(source.length, direct.length)).toBe(false)

    expect(await optimizeImageToWebp(source)).toBeNull()
  })

  it('keeps the source bytes when the re-encode is exactly the source size', async () => {
    const source = await sparseLineArtPng()
    const direct = await sharp(source).webp(WEBP_LOSSY_OPTIONS).toBuffer()
    const equalSized = padPngTo(source, direct.length)
    expect(equalSized.length).toBe(direct.length)

    // Same pixels in, same candidate out: the size comparison is exactly equal.
    const candidate = await sharp(equalSized).webp(WEBP_LOSSY_OPTIONS).toBuffer()
    expect(Buffer.compare(candidate, direct)).toBe(0)
    expect(isAdoptedSize(equalSized.length, candidate.length)).toBe(false)

    expect(await optimizeImageToWebp(equalSized)).toBeNull()
  })

  it('adopts the re-encode as soon as it is one byte smaller than the source', async () => {
    const source = await sparseLineArtPng()
    const direct = await sharp(source).webp(WEBP_LOSSY_OPTIONS).toBuffer()
    const sourceOneByteLarger = padPngTo(source, direct.length + 1)
    expect(sourceOneByteLarger.length).toBe(direct.length + 1)
    expect(isAdoptedSize(sourceOneByteLarger.length, direct.length)).toBe(true)

    const result = await optimizeImageToWebp(sourceOneByteLarger)

    expect(result).not.toBeNull()
    expect(result?.format).toBe('png')
    expect(result?.mode).toBe('lossy')
    expect(result?.bytes).toBe(direct.length)
    expect(result?.buffer.length).toBeLessThan(sourceOneByteLarger.length)
    expect([result?.width, result?.height]).toEqual([640, 480])
  })
})

describe('optimizeImageToWebp — transparency', () => {
  it('keeps visible transparency bit-exact on the lossy branch', async () => {
    const source = await alphaArtPng()

    const result = await optimizeImageToWebp(source)
    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossy')
    expect((await sharp(result?.buffer as Buffer).metadata()).hasAlpha).toBe(true)

    const original = await rgba(source)
    const encoded = await rgba(result?.buffer as Buffer)
    expect(encoded.length).toBe(original.length)
    for (let index = 3; index < original.length; index += 4) {
      expect(encoded[index]).toBe(original[index])
    }
  })

  it('accepts a source whose alpha channel is fully opaque', async () => {
    // Screenshots and SVG renders routinely carry an RGBA container that is
    // fully opaque. The encoder drops the redundant channel; that is not a
    // visible change, so the conversion must still be adopted.
    const source = await antialiasedScreenshotPng(320, 240)
    const metadata = await sharp(source).metadata()
    expect(metadata.hasAlpha).toBe(true)
    const alphaRange = (await sharp(source).stats()).channels[3]
    expect(alphaRange.min).toBe(255)

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.width).toBe(320)
    expect(result?.height).toBe(240)
  })
})

describe('optimizeImageToWebp — colour profile', () => {
  it('carries the source ICC profile into the WebP instead of skipping the conversion', async () => {
    const source = iccTaggedPng()
    const sourceMetadata = await sharp(source).metadata()
    expect(sourceMetadata.space).toBe('srgb')
    expect(sourceMetadata.icc?.length).toBe(132)

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossy')
    const encoded = await sharp(result?.buffer as Buffer).metadata()
    expect(encoded.format).toBe('webp')
    expect(encoded.icc?.length).toBe(132)
    expect(Buffer.compare(encoded.icc as Buffer, sourceMetadata.icc as Buffer)).toBe(0)
  })
})

describe('optimizeImageToWebp — EXIF orientation', () => {
  it('bakes orientation 6 (rotate 90° clockwise) into the pixels at the displayed dimensions', async () => {
    const source = await orientedCornerJpeg(6)
    const sourceMeta = await sharp(source).metadata()
    expect(sourceMeta.orientation).toBe(6)
    expect([sourceMeta.width, sourceMeta.height]).toEqual([96, 64])

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.format).toBe('jpeg')
    expect(result?.mode).toBe('lossy')
    // Displayed dimensions are the stored axes exchanged — the orientation is
    // applied, never a resize.
    expect([result?.width, result?.height]).toEqual([64, 96])
    const encoded = await sharp(result?.buffer as Buffer).metadata()
    expect(encoded.format).toBe('webp')
    expect([encoded.width, encoded.height]).toEqual([64, 96])
    // The transform lives in the pixels: no orientation tag has to travel.
    expect(encoded.orientation).toBeUndefined()

    const stored = await cornerMeans(source)
    const displayed = await cornerMeans(result?.buffer as Buffer)
    // 90° clockwise: the stored bottom-left lands top-left.
    expect(colourDistance(displayed.TL, stored.BL)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.TR, stored.TL)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.BR, stored.TR)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.BL, stored.BR)).toBeLessThanOrEqual(16)
    // Guard against a pipeline that forgot to rotate: the stored placement
    // would then still be in the top-left corner.
    expect(colourDistance(displayed.TL, stored.TL)).toBeGreaterThan(100)

    expect(result?.buffer.length).toBeLessThan(source.length)
  })

  it('bakes orientation 8 (rotate 90° counter-clockwise) into the pixels at the displayed dimensions', async () => {
    const source = await orientedCornerJpeg(8)
    expect((await sharp(source).metadata()).orientation).toBe(8)

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect([result?.width, result?.height]).toEqual([64, 96])
    const encoded = await sharp(result?.buffer as Buffer).metadata()
    expect([encoded.width, encoded.height]).toEqual([64, 96])
    expect(encoded.orientation).toBeUndefined()

    const stored = await cornerMeans(source)
    const displayed = await cornerMeans(result?.buffer as Buffer)
    // 90° counter-clockwise: the stored top-right lands top-left.
    expect(colourDistance(displayed.TL, stored.TR)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.TR, stored.BR)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.BR, stored.BL)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.BL, stored.TL)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.TL, stored.TL)).toBeGreaterThan(100)
  })

  it('bakes orientation 3 (rotate 180°) without changing the dimensions', async () => {
    const source = await orientedCornerJpeg(3)
    expect((await sharp(source).metadata()).orientation).toBe(3)

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    // 180° rotation keeps the axis order: the size is unchanged.
    expect([result?.width, result?.height]).toEqual([96, 64])
    const encoded = await sharp(result?.buffer as Buffer).metadata()
    expect([encoded.width, encoded.height]).toEqual([96, 64])
    expect(encoded.orientation).toBeUndefined()

    const stored = await cornerMeans(source)
    const displayed = await cornerMeans(result?.buffer as Buffer)
    expect(colourDistance(displayed.TL, stored.BR)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.TR, stored.BL)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.BR, stored.TL)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.BL, stored.TR)).toBeLessThanOrEqual(16)
  })

  it('applies the orientation while carrying the ICC profile over unchanged', async () => {
    // Oriented *and* colour-tagged: the two stages must not trade off.
    const source = withChunksAfterIhdr(iccTaggedPng(128, 96), [pngChunk('eXIf', exifOrientationTiff(6))])
    const sourceMeta = await sharp(source).metadata()
    expect(sourceMeta.orientation).toBe(6)
    expect(sourceMeta.icc?.length).toBe(132)

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossy')
    expect([result?.width, result?.height]).toEqual([96, 128])
    const encoded = await sharp(result?.buffer as Buffer).metadata()
    expect([encoded.width, encoded.height]).toEqual([96, 128])
    expect(encoded.orientation).toBeUndefined()
    expect(encoded.icc?.length).toBe(132)
    expect(Buffer.compare(encoded.icc as Buffer, sourceMeta.icc as Buffer)).toBe(0)
  })

  it('leaves an unoriented source untouched by the orientation step', async () => {
    const source = await orientedCornerJpeg(1)
    expect((await sharp(source).metadata()).orientation ?? 1).toBe(1)

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect([result?.width, result?.height]).toEqual([96, 64])
    const stored = await cornerMeans(source)
    const displayed = await cornerMeans(result?.buffer as Buffer)
    expect(colourDistance(displayed.TL, stored.TL)).toBeLessThanOrEqual(16)
    expect(colourDistance(displayed.BR, stored.BR)).toBeLessThanOrEqual(16)
  })
})

describe('optimizeImageToWebp — lossless fallback for representability only', () => {
  it('uses the lossless branch for a 16-bit source, at the source dimensions', async () => {
    const source = sixteenBitPng()
    expect((await sharp(source).metadata()).depth).toBe('ushort')

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect(result?.mode).toBe('lossless')
    expect(result?.width).toBe(32)
    expect(result?.height).toBe(32)
    expect(result?.buffer.length).toBeLessThan(source.length)
  })
})

describe('optimizeImageToWebp — sources that keep their original bytes', () => {
  it('returns null for bytes that are not an optimizable image', async () => {
    expect(await optimizeImageToWebp(Buffer.alloc(0))).toBeNull()
    expect(await optimizeImageToWebp(Buffer.from('definitely not an image'))).toBeNull()
    const webp = await sharp(await photoLikePng(64, 64))
      .webp()
      .toBuffer()
    expect(await optimizeImageToWebp(webp)).toBeNull()
  })

  it('returns null for a truncated PNG instead of throwing', async () => {
    const source = await photoLikePng(160, 120)
    const truncated = source.subarray(0, Math.floor(source.length / 2))

    expect(await optimizeImageToWebp(truncated)).toBeNull()
  })

  it('rejects a PNG whose chunk list declares an impossible payload length', async () => {
    const bogus = Buffer.concat([
      PNG_SIGNATURE,
      Buffer.from([0xff, 0xff, 0xff, 0xff]), // length far beyond the buffer
      Buffer.from('IDAT', 'ascii'),
      Buffer.alloc(8)
    ])

    expect(await optimizeImageToWebp(bogus)).toBeNull()
  })

  it('rejects a PNG whose chunk type is not four ASCII letters', async () => {
    const bogus = Buffer.concat([
      PNG_SIGNATURE,
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0x01, 0x02, 0x03, 0x04]),
      Buffer.alloc(4)
    ])

    expect(await optimizeImageToWebp(bogus)).toBeNull()
  })

  it('returns null for a valid two-frame APNG even though the decoder reports a single page', async () => {
    const source = animatedPng()

    const metadata = await sharp(source).metadata()
    // The decoder decodes this APNG happily and reports no animation metadata,
    // which is exactly why the container has to be inspected instead.
    expect(metadata.format).toBe('png')
    expect(metadata.pages).toBeUndefined()
    expect(metadata.pageHeight).toBeUndefined()
    expect(metadata.loop).toBeUndefined()

    expect(await optimizeImageToWebp(source)).toBeNull()
  })

  it('returns null for a GIF', async () => {
    expect(ONE_PIXEL_GIF.subarray(0, 4).toString('ascii')).toBe('GIF8')
    expect(await optimizeImageToWebp(ONE_PIXEL_GIF)).toBeNull()
  })

  it('returns null for a multi-picture (MPO / MPF) JPEG', async () => {
    const base = await sharp(await photoLikePng(64, 64))
      .jpeg({ quality: 95 })
      .toBuffer()
    // APP2 segment carrying the Multi-Picture Format identifier, inserted right
    // after SOI — where a real MPO file puts it.
    const payload = Buffer.concat([Buffer.from('MPF\0', 'ascii'), Buffer.alloc(4)])
    const segment = Buffer.concat([
      Buffer.from([0xff, 0xe2, ((payload.length + 2) >> 8) & 0xff, (payload.length + 2) & 0xff]),
      payload
    ])
    const mpo = Buffer.concat([base.subarray(0, 2), segment, base.subarray(2)])

    expect(await optimizeImageToWebp(mpo)).toBeNull()
  })

  it('returns null for a BMP this sharp build cannot decode', async () => {
    // BMP input is a delegate capability: it only exists when the prebuilt
    // library links ImageMagick. Both outcomes are correct behaviour, and the
    // contract is the same either way — undecodable bytes keep their original
    // representation instead of failing the write.
    const bmpInput = (sharp.format as unknown as { magick?: { input?: { buffer?: boolean } } }).magick?.input?.buffer
    const squarish = Buffer.concat([Buffer.from('BM', 'ascii'), Buffer.alloc(64)])
    squarish.writeUInt32LE(24, 10)

    expect(await optimizeImageToWebp(squarish)).toBeNull()
    expect(typeof bmpInput).toBe('boolean')
  })
})

describe('optimizeImageToWebp — declared colour a WebP cannot carry', () => {
  it('keeps the source bytes when the PNG declares a non-sRGB gAMA curve', async () => {
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [gammaChunk(100000)])

    expect(await optimizeImageToWebp(source)).toBeNull()
  })

  it('keeps the source bytes when a gAMA payload is not a readable gamma value', async () => {
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [pngChunk('gAMA', Buffer.alloc(2))])

    expect(await optimizeImageToWebp(source)).toBeNull()
  })

  it('still optimizes the same source when its gAMA is the sRGB transfer function', async () => {
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [gammaChunk(45455)])

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect([result?.width, result?.height]).toEqual([320, 240])
  })

  it('keeps the source bytes when cHRM primaries have no ICC profile to carry them', async () => {
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [chrmChunk(NON_SRGB_CHRM)])

    expect(await optimizeImageToWebp(source)).toBeNull()
  })

  it('optimizes a cHRM source whose colour does travel in an ICC profile', async () => {
    // The profile is what the WebP carries, so the declared primaries are not lost.
    const source = withChunksAfterIhdr(iccTaggedPng(128, 128), [chrmChunk(NON_SRGB_CHRM)])
    expect((await sharp(source).metadata()).icc?.length).toBe(132)

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect((await sharp(result?.buffer as Buffer).metadata()).icc?.length).toBe(132)
  })

  it("still optimizes a cHRM-only PNG that declares sRGB's own primaries (no gAMA chunk)", async () => {
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [chrmChunk(SRGB_CHRM)])

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect([result?.width, result?.height]).toEqual([320, 240])
  })

  it('still optimizes standard sRGB cHRM when a standard gAMA chunk accompanies it', async () => {
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [chrmChunk(SRGB_CHRM), gammaChunk(45455)])

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect([result?.width, result?.height]).toEqual([320, 240])
  })

  it('still optimizes when an sRGB chunk names the space outright', async () => {
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [srgbTagChunk(), chrmChunk(NON_SRGB_CHRM)])

    const result = await optimizeImageToWebp(source)

    expect(result).not.toBeNull()
    expect([result?.width, result?.height]).toEqual([320, 240])
  })

  it('keeps the source bytes when cHRM is one value away from sRGB and no profile carries it', async () => {
    const nearMiss = [31270, 32900, 64000, 33000, 30000, 60000, 16000, 6000]
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [chrmChunk(nearMiss)])

    expect(await optimizeImageToWebp(source)).toBeNull()
  })

  it('keeps the source bytes when a cHRM payload is not a readable primaries set', async () => {
    const source = withChunksAfterIhdr(await photoLikePng(320, 240), [pngChunk('cHRM', Buffer.alloc(28))])

    expect(await optimizeImageToWebp(source)).toBeNull()
  })
})

describe('optimizeImageToWebp — determinism', () => {
  it('produces identical bytes for identical input (the stored-file dedupe hashes them)', async () => {
    const source = await photoLikePng()

    const first = await optimizeImageToWebp(source)
    const second = await optimizeImageToWebp(source)

    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(Buffer.compare(first?.buffer as Buffer, second?.buffer as Buffer)).toBe(0)
    expect(first?.mode).toBe(second?.mode)
    expect(first?.bytes).toBe(second?.bytes)
  })
})
