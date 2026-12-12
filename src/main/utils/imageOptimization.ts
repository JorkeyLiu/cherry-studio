import { loggerService } from '@logger'
import type sharpFactory from 'sharp'

const logger = loggerService.withContext('ImageOptimization')

/**
 * WebP encode profiles for newly written *static* PNG / JPEG / BMP attachments.
 *
 * The product intent is storage reduction, not perceptual research: every
 * eligible source is re-encoded at a single fixed quality point, with the
 * alpha channel kept lossless and the source's ICC profile carried over so the
 * colour appearance stays the one the file was authored with.
 *
 * - `LOSSY` is the default and applies to every ordinary 8-bit sRGB source —
 *   photographs, screenshots, UI captures, line art. `quality: 88` is the
 *   point where textured photographs still average well above ~35 dB PSNR
 *   against the source while shrinking by roughly an order of magnitude;
 *   `smartSubsample` keeps local chroma on coloured text/edges; `effort: 4` is
 *   the balanced encoder setting (interactive write latency stays small).
 * - `LOSSLESS` is a *fallback for sources the lossy path cannot represent
 *   faithfully*, never a general default: non-8-bit depth and a non-sRGB
 *   colour space (CMYK sources, multi-band data). WebP stores 8-bit RGBA only,
 *   so the reduction itself is unavoidable in both branches — a 16-bit source
 *   loses depth (16 → 8 bits per channel) and a CMYK / multi-band source loses
 *   its colour space (reduced to an 8-bit sRGB-shaped RGBA raster). What the
 *   lossless branch avoids is *adding* DCT quantization on top of that
 *   reduction: the reduced samples themselves are stored exactly.
 */
export const WEBP_LOSSY_OPTIONS = {
  quality: 88,
  effort: 4,
  smartSubsample: true,
  alphaQuality: 100,
  lossless: false
} as const

export const WEBP_LOSSLESS_OPTIONS = {
  lossless: true,
  effort: 4,
  alphaQuality: 100
} as const

/**
 * Adoption rule for a candidate: the encoded WebP replaces the source bytes
 * only when it is *strictly smaller* than the source it was made from.
 *
 * The gate is the direction of the size change, not a fixed ratio: any saving
 * is a saving, so a source that shrinks by a fraction of a percent is still
 * adopted. A candidate that is equal in size or larger is discarded — it wins
 * nothing, would churn the stored representation, and would replace bytes the
 * user actually handed us with no storage benefit.
 */
export function isAdoptedSize(sourceBytes: number, encodedBytes: number): boolean {
  return encodedBytes < sourceBytes
}

/**
 * EXIF orientation values whose display transform swaps the pixel axes
 * (transpose and the two 90° rotations). The other non-trivial values (2, 3, 4)
 * mirror or rotate 180° and keep the stored axis order.
 */
const AXIS_SWAPPING_ORIENTATIONS = new Set([5, 6, 7, 8])

/**
 * Decode bound for the optimizer. Larger sources keep their original bytes so a
 * single write cannot reserve unbounded raw image memory.
 */
export const MAX_OPTIMIZABLE_SOURCE_PIXELS = 20_000_000

/**
 * Source-byte bound for the optimizer. A larger source keeps its original
 * bytes: reading it whole would defeat the bounded-memory intent of the write
 * path.
 */
export const MAX_OPTIMIZABLE_SOURCE_BYTES = 64 * 1024 * 1024

/** Bounded parallelism for decode+encode work started by writes. */
const MAX_CONCURRENT_OPTIMIZATIONS = 2

/** Container formats this optimizer accepts, in canonical extension terms. */
export type OptimizableImageFormat = 'png' | 'jpeg' | 'bmp'

/** Encode branch that produced the adopted bytes. */
export type WebpEncodingMode = 'lossy' | 'lossless'

/** Result of a successful image → WebP conversion. */
export interface OptimizedImage {
  /** Encoded WebP bytes. */
  buffer: Buffer
  /** Container detected in the source bytes. */
  format: OptimizableImageFormat
  /** Which encode branch produced {@link buffer}. */
  mode: WebpEncodingMode
  /**
   * Pixel width of the encoded image: the source's own width, or its height
   * when an EXIF orientation was baked into the pixels (see
   * {@link optimizeImageToWebp}).
   */
  width: number
  /** Pixel height of the encoded image (the mirrored case of {@link width}). */
  height: number
  /** Size in bytes of {@link buffer}. */
  bytes: number
}

type SharpModule = typeof sharpFactory

async function loadSharp(): Promise<SharpModule> {
  // Lazy so the optimizer stays off the app startup path. `sharp` is a CommonJS
  // package, so the dynamic import resolves to a namespace whose callable lives
  // on `default` (the same unwrapping FileStorage's existing image code uses).
  const loaded = (await import('sharp')) as unknown as SharpModule & { default?: SharpModule }
  return loaded.default ?? loaded
}

/**
 * Minimal counting semaphore: keeps concurrent decode+encode work bounded
 * without introducing a queue type or dependency.
 */
let activeOptimizations = 0
const optimizationWaiters: Array<() => void> = []

async function acquireOptimizationSlot(): Promise<void> {
  if (activeOptimizations < MAX_CONCURRENT_OPTIMIZATIONS) {
    activeOptimizations += 1
    return
  }
  await new Promise<void>((resolve) => optimizationWaiters.push(resolve))
  activeOptimizations += 1
}

function releaseOptimizationSlot(): void {
  activeOptimizations -= 1
  const next = optimizationWaiters.shift()
  if (next) {
    next()
  }
}

async function withOptimizationSlot<T>(task: () => Promise<T>): Promise<T> {
  await acquireOptimizationSlot()
  try {
    return await task()
  } finally {
    releaseOptimizationSlot()
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** SOI marker: the two bytes a JPEG stream starts with. */
const JPEG_SOI_MARKER = Buffer.from([0xff, 0xd8])
/** JPEG signature used to recognize the container (SOI + first marker prefix). */
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff])
const GIF_SIGNATURE = Buffer.from('GIF8', 'ascii')
const RIFF_SIGNATURE = Buffer.from('RIFF', 'ascii')

/** PNG chunk type field length in bytes. */
const PNG_CHUNK_TYPE_LENGTH = 4

/** Length + type + CRC fields of a PNG chunk. */
const PNG_CHUNK_OVERHEAD = 12

/** Structural reading of a PNG byte stream, before any pixel decode. */
type PngStructure = 'static' | 'non-static' | 'non-srgb-colour' | 'malformed'

/** `gAMA` value PNG uses for the sRGB transfer function (gamma 1/2.2 × 100000). */
const SRGB_GAMMA_CHUNK_VALUE = 45455

/**
 * sRGB's own primaries and white point, as a PNG `cHRM` chunk states them
 * (white point x/y, red x/y, green x/y, blue x/y, each × 100000).
 *
 * A `cHRM` carrying exactly these values declares the colour space every WebP
 * decoder already assumes, so dropping the chunk loses nothing.
 */
const SRGB_CHROMATICITIES = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000] as const

/** What a PNG's `cHRM` chunk declares, if it has one. */
type PngChromaticities = 'absent' | 'srgb' | 'custom'

/** Colour declarations met while walking a PNG chunk list before the image data. */
interface PngColourDeclaration {
  /** An `iCCP` chunk: the profile itself travels into the WebP. */
  hasIccProfile: boolean
  /** An `sRGB` chunk: the source declares the standard sRGB space outright. */
  hasSrgbChunk: boolean
  /** A `gAMA` chunk value (gamma × 100000), or `undefined` when absent. */
  gamma: number | undefined
  /** Primaries declared by a `cHRM` chunk. */
  chromaticities: PngChromaticities
}

/**
 * What a `cHRM` payload declares: `'srgb'` only for exactly sRGB's own primaries
 * and white point, `'custom'` for anything else — including a payload of the
 * wrong size, which declares nothing that matches sRGB.
 */
function readChromaticities(source: Buffer, dataStart: number, dataLength: number): PngChromaticities {
  if (dataLength !== SRGB_CHROMATICITIES.length * 4) {
    return 'custom'
  }
  const isSrgb = SRGB_CHROMATICITIES.every((value, index) => source.readUInt32BE(dataStart + index * 4) === value)
  return isSrgb ? 'srgb' : 'custom'
}

/**
 * Whether the source's colour is declared in chunks the re-encode cannot carry.
 *
 * `keepIccProfile()` transfers an embedded ICC profile into the WebP, so an
 * `iCCP` source keeps its colour definition. A PNG that instead states a
 * transfer function other than sRGB's through `gAMA`, or primaries other than
 * sRGB's through `cHRM`, defines the same samples differently and neither
 * declaration exists in WebP: the decoder would then read the samples as plain
 * sRGB. Such a source keeps its original bytes instead of being reinterpreted.
 *
 * A declaration that already matches what every WebP decoder assumes — sRGB's
 * own gamma, sRGB's own primaries, or an `sRGB` chunk naming the space outright
 * — loses nothing when it is dropped, so those sources stay optimizable.
 */
function declaresUncarriedColour(declared: PngColourDeclaration): boolean {
  if (declared.gamma !== undefined && declared.gamma !== SRGB_GAMMA_CHUNK_VALUE) {
    return true
  }
  if (declared.chromaticities === 'srgb' || declared.hasSrgbChunk || declared.hasIccProfile) {
    return false
  }
  return declared.chromaticities === 'custom'
}

/**
 * Walk the PNG chunk list up to the first image-data chunk.
 *
 * `sharp`'s metadata is not sufficient here: in this version a valid two-frame
 * PNG reports no `pages` / `pageHeight` / `loop`, so animation has to be read
 * from the container itself. An `acTL` chunk before `IDAT` declares an animated
 * PNG, and encoding it to a single WebP frame would silently drop frames.
 *
 * Colour declarations (`iCCP`, `sRGB`, `gAMA`, `cHRM`) are collected in the same
 * pass, because PNG states its colour in chunks that precede the image data and
 * only an ICC profile survives the re-encode; see
 * {@link declaresUncarriedColour}.
 *
 * Chunk bounds are validated in the same pass, so a truncated or structurally
 * invalid container is reported instead of being handed to the decoder. The
 * caller keeps the original bytes for every non-`static` result.
 */
function inspectPngStructure(source: Buffer): PngStructure {
  const declared: PngColourDeclaration = {
    hasIccProfile: false,
    hasSrgbChunk: false,
    gamma: undefined,
    chromaticities: 'absent'
  }
  let offset = PNG_SIGNATURE.length
  while (offset + PNG_CHUNK_OVERHEAD <= source.length) {
    const dataLength = source.readUInt32BE(offset)
    // PNG caps a chunk payload at 2^31 - 1 bytes; anything larger is invalid.
    if (dataLength > 0x7fffffff) {
      return 'malformed'
    }
    const typeStart = offset + 4
    const dataStart = typeStart + PNG_CHUNK_TYPE_LENGTH
    const nextOffset = dataStart + dataLength + 4
    if (nextOffset > source.length) {
      return 'malformed'
    }
    const type = source.toString('latin1', typeStart, dataStart)
    if (!/^[A-Za-z]{4}$/.test(type)) {
      return 'malformed'
    }
    // Animation is declared before the first frame's image data.
    if (type === 'acTL') {
      return 'non-static'
    }
    if (type === 'iCCP') {
      declared.hasIccProfile = true
    } else if (type === 'sRGB') {
      declared.hasSrgbChunk = true
    } else if (type === 'cHRM') {
      declared.chromaticities = readChromaticities(source, dataStart, dataLength)
    } else if (type === 'gAMA') {
      // The payload is one 4-byte value. A wrong-sized payload declares nothing
      // this code can read — and is certainly not the sRGB curve — so it is
      // recorded as unreadable rather than being ignored.
      declared.gamma = dataLength === 4 ? source.readUInt32BE(dataStart) : Number.NaN
    }
    // Reaching the image data (or the end of the stream) means no animation
    // declaration preceded it; later chunks cannot make the default frame one.
    if (type === 'IDAT' || type === 'IEND') {
      return declaresUncarriedColour(declared) ? 'non-srgb-colour' : 'static'
    }
    offset = nextOffset
  }
  return 'malformed'
}

/**
 * Whether a JPEG stream is a Multi-Picture (MPO / MPF) file, i.e. several
 * images in one container. Such a stream describes more than one picture, so
 * collapsing it to a single WebP frame would drop content.
 *
 * Reads only the marker segments, never the entropy-coded data.
 */
function isMultiPictureJpeg(source: Buffer): boolean {
  let offset = JPEG_SOI_MARKER.length
  while (offset + 4 <= source.length) {
    if (source[offset] !== 0xff) {
      return false
    }
    const marker = source[offset + 1]
    // Start of scan / end of image: no MPF segment can follow the metadata.
    if (marker === 0xda || marker === 0xd9) {
      return false
    }
    // Standalone markers carry no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const segmentLength = source.readUInt16BE(offset + 2)
    if (segmentLength < 2) {
      return false
    }
    const segmentStart = offset + 4
    const segmentEnd = offset + 2 + segmentLength
    if (segmentEnd > source.length) {
      return false
    }
    // Multi-Picture Format identifiers live in APP2 segments.
    if (marker === 0xe2 && segmentEnd - segmentStart >= 4) {
      const identifier = source.toString('latin1', segmentStart, segmentStart + 4)
      if (identifier === 'MPF\u0000') {
        return true
      }
    }
    offset = segmentEnd
  }
  return false
}

/**
 * Detects the source container from its signature bytes.
 *
 * Only static single-image PNG / JPEG / BMP reach the encoder. Animated and
 * multi-image containers (GIF, APNG, MPO, animated WebP) and every other format
 * return `null` and keep their original bytes untouched.
 */
function detectOptimizableFormat(source: Buffer): OptimizableImageFormat | null {
  if (source.length < 16) {
    return null
  }
  if (source.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return inspectPngStructure(source) === 'static' ? 'png' : null
  }
  if (source.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) {
    return isMultiPictureJpeg(source) ? null : 'jpeg'
  }
  // GIF must be excluded explicitly: it is the animated format users actually
  // paste, and it must never be re-encoded as a single WebP frame.
  if (source.subarray(0, GIF_SIGNATURE.length).equals(GIF_SIGNATURE)) {
    return null
  }
  // WebP sources keep their native bytes (an optimized image is already WebP).
  if (
    source.subarray(0, RIFF_SIGNATURE.length).equals(RIFF_SIGNATURE) &&
    source.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return null
  }
  if (source[0] === 0x42 && source[1] === 0x4d) {
    // BMP: the DIB header size must be present.
    return source.length >= 26 ? 'bmp' : null
  }
  return null
}

/** `sharp.format` surface this module needs: BMP input is a delegate capability. */
type SharpFormatTable = { magick?: { input?: { buffer?: boolean } } }

/**
 * Whether the loaded `sharp` build can decode BMP at all.
 *
 * BMP input is not a first-class `sharp` format: it only works when the
 * prebuilt library is linked against ImageMagick. "BMP if naturally supported"
 * therefore means exactly this capability probe — with a build that cannot
 * decode BMP the source keeps its original bytes instead of the decode failing
 * on every `.bmp` write.
 */
function canDecodeBmp(sharp: SharpModule): boolean {
  const format = (sharp as unknown as { format?: SharpFormatTable }).format
  return format?.magick?.input?.buffer === true
}

interface ImageSourceMetadata {
  format?: string
  width?: number
  height?: number
  channels?: number
  depth?: string
  space?: string
  icc?: Buffer
  hasAlpha?: boolean
  pages?: number
  pageHeight?: number
  loop?: unknown
  orientation?: number
}

/** Colour spaces where 8-bit lossy WebP reproduces the decoded samples. */
const LOSSY_SAFE_COLOUR_SPACES = new Set(['srgb', 'b-w'])

/** Bit depths where 8-bit lossy WebP reproduces the decoded samples. */
const LOSSY_SAFE_BIT_DEPTHS = new Set(['uchar'])

/**
 * Whether the lossy branch would have to throw away pixel information the
 * source actually carries, in which case the lossless branch is used instead.
 *
 * This is a representability question, not a content classifier: ordinary
 * 8-bit sRGB/greyscale sources are always lossy, and only sources whose depth
 * or colour space exceeds what an 8-bit lossy encode can hold fall back.
 *
 * The fallback does not restore what WebP cannot store — every WebP is 8-bit
 * RGBA, so a non-8-bit depth and a non-sRGB colour space are reduced in this
 * branch too. It only avoids *adding* DCT quantization error to that reduction.
 */
function requiresLosslessEncode(metadata: ImageSourceMetadata): boolean {
  if (metadata.depth !== undefined && !LOSSY_SAFE_BIT_DEPTHS.has(metadata.depth)) {
    return true
  }
  return metadata.space !== undefined && !LOSSY_SAFE_COLOUR_SPACES.has(metadata.space)
}

/**
 * Converts a static PNG / JPEG / BMP buffer to WebP at the dimensions the image
 * is meant to be *displayed* at.
 *
 * An EXIF orientation is baked into the pixels (`rotate()` auto-orient) instead
 * of being carried as a tag: the stored WebP then decodes in exactly the
 * orientation the original displays in, without inheriting the rest of the EXIF
 * block (including location) into storage or model requests. For the
 * axis-swapping orientations (5-8) the encoded dimensions are therefore the
 * source's own width/height exchanged — the same pixels a correct viewer shows,
 * never a resize.
 *
 * Returns `null` — meaning "keep the source bytes exactly as they are" — for
 * every source this pipeline must not touch, and for every candidate that is
 * not strictly smaller or cannot keep its appearance:
 *
 * - an animated or multi-image container (GIF, APNG via `acTL`, MPO/MPF JPEG,
 *   multi-page/animated anything reported by the decoder): a single WebP frame
 *   would drop content;
 * - an unknown or unsupported container / a truncated PNG chunk list;
 * - a PNG whose colour is declared only through a non-sRGB `gAMA` curve or
 *   non-sRGB `cHRM` primaries;
 * - a BMP that this `sharp` build cannot decode (BMP input is only available
 *   when the prebuilt library links ImageMagick);
 * - an EXIF orientation value outside 1-8, which no decoder can apply and which
 *   would otherwise silently change how the image displays;
 * - more pixels than {@link MAX_OPTIMIZABLE_SOURCE_PIXELS} or more bytes than
 *   {@link MAX_OPTIMIZABLE_SOURCE_BYTES};
 * - any encoder/decoder failure;
 * - a WebP that is not strictly smaller than the source (see
 *   {@link isAdoptedSize}),
 *   whose dimensions differ from the expected display dimensions, or that lost
 *   the source's visible transparency.
 * conversion; orientation handling and colour handling are independent. Colour
 * that is *not* carried by a profile and does not match sRGB — a non-sRGB
 * `gAMA` transfer curve, or non-sRGB `cHRM` primaries with no `iCCP` and no
 * `sRGB` chunk beside them — has no WebP representation at all, so those
 * sources keep their original bytes (see {@link declaresUncarriedColour})
 * instead of being reinterpreted as sRGB.
 */
export async function optimizeImageToWebp(source: Buffer): Promise<OptimizedImage | null> {
  if (!Buffer.isBuffer(source) || source.length === 0) {
    return null
  }
  if (source.length > MAX_OPTIMIZABLE_SOURCE_BYTES) {
    logger.debug('Discarding image optimization: source exceeds the byte bound', { bytes: source.length })
    return null
  }
  const format = detectOptimizableFormat(source)
  if (!format) {
    return null
  }

  try {
    return await withOptimizationSlot(async () => {
      const sharp = await loadSharp()
      // BMP is only decodable when this build links ImageMagick; without it the
      // source keeps its original bytes instead of failing the decode.
      if (format === 'bmp' && !canDecodeBmp(sharp)) {
        logger.debug('Discarding image optimization: this build cannot decode BMP')
        return null
      }
      const input = { limitInputPixels: MAX_OPTIMIZABLE_SOURCE_PIXELS, failOn: 'error' as const }
      const metadata = await sharp(source, input).metadata()

      if (metadata.format !== format) {
        logger.debug('Discarding image optimization: declared container and decoder disagree', {
          declared: format,
          decoded: metadata.format
        })
        return null
      }
      if (!metadata.width || !metadata.height) {
        return null
      }
      if (metadata.width * metadata.height > MAX_OPTIMIZABLE_SOURCE_PIXELS) {
        return null
      }
      // Animated / multi-image sources cannot be represented by one WebP frame.
      if (
        (metadata.pages !== undefined && metadata.pages > 1) ||
        metadata.pageHeight !== undefined ||
        metadata.loop !== undefined
      ) {
        logger.debug('Discarding image optimization: not a static single-image source')
        return null
      }
      // EXIF orientation: an oriented source is *normalized*, never dropped.
      // Auto-orient bakes the display transform into the pixels, so the stored
      // WebP decodes the way the original displays without carrying EXIF (and
      // the rest of the metadata block) into storage. A value no decoder can
      // apply is the one case that keeps the original bytes: the transform
      // would otherwise be lost and the image would display differently.
      const orientation = metadata.orientation
      if (orientation !== undefined && (orientation < 1 || orientation > 8)) {
        logger.warn('Discarding image optimization: unreadable EXIF orientation', { orientation })
        return null
      }
      // The transform to apply, or `undefined` when the source displays as-is.
      const appliedOrientation = orientation !== undefined && orientation !== 1 ? orientation : undefined
      // Orientations 5-8 transpose the pixel axes, so the displayed (and
      // therefore stored) width/height are the source's exchanged. This is the
      // expected-dimension pair the encode is validated against; no scaling is
      // ever applied.
      const swapsAxes = appliedOrientation !== undefined && AXIS_SWAPPING_ORIENTATIONS.has(appliedOrientation)
      const expectedWidth = swapsAxes ? metadata.height : metadata.width
      const expectedHeight = swapsAxes ? metadata.width : metadata.height

      const mode: WebpEncodingMode = requiresLosslessEncode(metadata) ? 'lossless' : 'lossy'
      const keepIcc = metadata.icc !== undefined && metadata.icc.length > 0

      let pipeline = sharp(source, input)
      if (appliedOrientation !== undefined) {
        // No angle: auto-orient from the source's own EXIF orientation tag.
        pipeline = pipeline.rotate()
      }
      // Preserve colour appearance: the profile travels with the WebP instead
      // of being dropped (no other metadata is carried over).
      if (keepIcc) {
        pipeline = pipeline.keepIccProfile()
      }

      const { data, info } = await pipeline
        .webp(mode === 'lossless' ? WEBP_LOSSLESS_OPTIONS : WEBP_LOSSY_OPTIONS)
        .toBuffer({ resolveWithObject: true })

      if (info.format !== 'webp' || info.width !== expectedWidth || info.height !== expectedHeight) {
        logger.warn('Discarding image optimization: encoded dimensions/format do not match the display dimensions', {
          source: { format: metadata.format, width: metadata.width, height: metadata.height },
          orientation: orientation ?? 1,
          expected: { width: expectedWidth, height: expectedHeight },
          encoded: { format: info.format, width: info.width, height: info.height }
        })
        return null
      }

      // Visible transparency must survive the re-encode. An alpha channel that
      // is fully opaque is not visible transparency — the encoder would drop the
      // redundant channel, and many real PNG screenshots carry one — so the
      // decision reads the source's actual alpha values, not channel presence.
      if (metadata.hasAlpha === true) {
        const sourceAlpha = (await sharp(source, input).stats()).channels[3]
        if (sourceAlpha !== undefined && sourceAlpha.min < 255) {
          const encodedMetadata = await sharp(data, input).metadata()
          if (encodedMetadata.hasAlpha !== true) {
            logger.warn('Discarding image optimization: visible transparency was not preserved')
            return null
          }
        }
      }

      if (!isAdoptedSize(source.length, data.length)) {
        logger.debug('Discarding image optimization: re-encode is not smaller', {
          mode,
          sourceBytes: source.length,
          encodedBytes: data.length
        })
        return null
      }

      // Width/height describe the encoded bytes, which are the display
      // dimensions (exchanged axes for a swapped orientation).
      return { buffer: data, format, mode, width: expectedWidth, height: expectedHeight, bytes: data.length }
    })
  } catch (error) {
    logger.warn('Image optimization failed; keeping the original bytes', error as Error)
    return null
  }
}
