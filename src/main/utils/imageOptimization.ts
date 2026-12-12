import { loggerService } from '@logger'
import type sharpFactory from 'sharp'

const logger = loggerService.withContext('ImageOptimization')

/**
 * WebP encode profiles for newly imported *static standard PNG* attachments.
 *
 * Two branches, chosen by a deliberately conservative classifier:
 *
 * - `LOSSLESS`: the default for anything the classifier cannot positively
 *   identify as photographic — screenshots, UI captures, line art, and every
 *   uncertain case. Lossless WebP is mathematically lossless, so alpha, thin
 *   coloured lines and local edges are preserved exactly; measured on
 *   screenshot-like references it still saved 26–73 % against RGBA/8-bit PNG.
 * - `LOSSY_HIGH_QUALITY`: only for sources that clearly look photographic.
 *   `quality: 95` with `smartSubsample` keeps chroma local; `effort: 4` bounds
 *   interactive cost. This is not a perceptual-equivalence promise — it is the
 *   conservative point where a photographic source still saves materially.
 */
export const PNG_TO_WEBP_LOSSLESS_OPTIONS = {
  lossless: true,
  effort: 4,
  alphaQuality: 100
} as const

export const PNG_TO_WEBP_LOSSY_OPTIONS = {
  quality: 95,
  effort: 4,
  smartSubsample: true,
  alphaQuality: 100,
  lossless: false
} as const

/**
 * A candidate is adopted only when it is at least this much smaller than the
 * source PNG. Content with no real win keeps its original PNG bytes untouched
 * — no storage win, no re-encode churn.
 */
export const MIN_ADOPTED_SAVING_RATIO = 0.85

/**
 * Decode bound for the optimizer. Larger PNGs keep their original bytes so a
 * single import cannot reserve unbounded raw image memory.
 */
export const MAX_OPTIMIZABLE_SOURCE_PIXELS = 20_000_000

/**
 * Source-byte bound for the optimizer. A larger source keeps its original
 * bytes: reading it whole would defeat the bounded-memory intent of the
 * import path.
 */
export const MAX_OPTIMIZABLE_SOURCE_BYTES = 64 * 1024 * 1024

/** Bounded parallelism for decode+encode work started by imports. */
const MAX_CONCURRENT_OPTIMIZATIONS = 2

/** Edge of the reduced sample used for the flatness probe. */
const CLASSIFIER_SAMPLE_SIZE = 256

/**
 * Classifier thresholds (evidence, not classification authority).
 *
 * `flatNeighbourRatio` is the fraction of adjacent sample pairs that are
 * exactly equal after a box reduction; broad flat UI regions push it high.
 * `byteDensity` is PNG bytes per pixel, which is high for photographic noise
 * and low for flat graphics. The lossy branch requires BOTH clearly
 * photographic signals, so every ambiguous source stays on the lossless path.
 */
const PHOTO_MIN_BYTE_DENSITY = 1.8
const PHOTO_MAX_FLAT_NEIGHBOUR_RATIO = 0.15

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Encode branch that produced the adopted bytes. */
export type PngWebpEncodingMode = 'lossless' | 'lossy'

/** Result of a successful PNG → WebP conversion. */
export interface OptimizedPngImage {
  /** Encoded WebP bytes. */
  buffer: Buffer
  /** Which encode branch produced {@link buffer}. */
  mode: PngWebpEncodingMode
  /** Pixel width of the encoded image (identical to the source). */
  width: number
  /** Pixel height of the encoded image (identical to the source). */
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

function hasPngSignature(buffer: Buffer): boolean {
  return buffer.length > PNG_SIGNATURE.length && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

/** PNG chunk type field length in bytes. */
const PNG_CHUNK_TYPE_LENGTH = 4

/** Length + type + CRC fields of a PNG chunk. */
const PNG_CHUNK_OVERHEAD = 12

/** Structural reading of a PNG byte stream, before any pixel decode. */
type PngStructure = 'static' | 'animated' | 'malformed'

/**
 * Walk the PNG chunk list up to the first image-data chunk.
 *
 * `sharp`'s metadata is not sufficient here: in this version a valid two-frame
 * PNG reports no `pages` / `pageHeight` / `loop`, so animation has to be read
 * from the container itself. An `acTL` chunk before `IDAT` declares an animated
 * PNG, and encoding it to a single WebP frame would silently drop frames.
 *
 * Chunk bounds are validated in the same pass, so a truncated or structurally
 * invalid container is reported instead of being handed to the decoder. The
 * caller keeps the original bytes for every non-`static` result.
 */
function inspectPngStructure(source: Buffer): PngStructure {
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
      return 'animated'
    }
    // Reaching the image data (or the end of the stream) means no animation
    // declaration preceded it; later chunks cannot make the default frame one.
    if (type === 'IDAT' || type === 'IEND') {
      return 'static'
    }
    offset = nextOffset
  }
  return 'malformed'
}

interface PngSourceMetadata {
  format?: string
  width?: number
  height?: number
  channels?: number
  depth?: string
  space?: string
  icc?: Buffer
  pages?: number
  pageHeight?: number
  loop?: unknown
  orientation?: number
}

/**
 * Preconditions for touching a PNG at all. Anything that would change pixel or
 * colour semantics is rejected here and keeps its original bytes.
 */
function isOptimizableStaticPngMetadata(metadata: PngSourceMetadata): boolean {
  if (metadata.format !== 'png') {
    return false
  }
  if (!metadata.width || !metadata.height) {
    return false
  }
  if (metadata.width * metadata.height > MAX_OPTIMIZABLE_SOURCE_PIXELS) {
    return false
  }
  // Animated / multi-page sources cannot be represented by a single WebP frame.
  if (metadata.pages !== undefined || metadata.pageHeight !== undefined || metadata.loop !== undefined) {
    return false
  }
  // 16-bit and exotic colour spaces would silently change pixel semantics.
  if (metadata.depth !== undefined && metadata.depth !== 'uchar') {
    return false
  }
  if (metadata.space !== undefined && metadata.space !== 'srgb') {
    return false
  }
  // A tagged colour profile means these pixels are only correct together with
  // their profile: WebP conversion and the on-demand PNG re-encode both drop
  // it, so a profiled source (e.g. Display P3, which still reports
  // `space: 'srgb'`) keeps its original bytes.
  if (metadata.icc !== undefined && metadata.icc.length > 0) {
    return false
  }
  if (metadata.channels !== undefined && metadata.channels !== 3 && metadata.channels !== 4) {
    return false
  }
  // Never rotate: an oriented source keeps its original bytes.
  if (metadata.orientation !== undefined && metadata.orientation !== 1) {
    return false
  }
  return true
}

/**
 * Cheap, bounded evidence about how photographic the source looks.
 *
 * Returns `true` only when the source is clearly photographic, i.e. when BOTH
 * signals agree: dense PNG bytes per pixel AND almost no exactly-equal
 * neighbouring pixels in a small reduced sample. Everything else — including
 * every ambiguous measurement — returns `false` and keeps the lossless branch.
 *
 * This is a conservative guard, not a content classifier claim: a misread
 * source simply stays lossless.
 */
async function looksPhotographic(sharp: SharpModule, source: Buffer, byteDensity: number): Promise<boolean> {
  if (byteDensity < PHOTO_MIN_BYTE_DENSITY) {
    return false
  }

  const sample = await sharp(source, { failOn: 'error' })
    .resize(CLASSIFIER_SAMPLE_SIZE, CLASSIFIER_SAMPLE_SIZE, { fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const { data, info } = sample
  const width = info.width
  const height = info.height
  if (width < 8 || height < 8) {
    return false
  }

  let pairs = 0
  let equalPairs = 0
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      if (x + 1 < width) {
        pairs += 1
        if (data[index] === data[index + 1]) equalPairs += 1
      }
      if (y + 1 < height) {
        pairs += 1
        if (data[index] === data[index + width]) equalPairs += 1
      }
    }
  }

  if (pairs === 0) {
    return false
  }
  return equalPairs / pairs < PHOTO_MAX_FLAT_NEIGHBOUR_RATIO
}

/**
 * Converts a *static, standard-profile, 8-bit* PNG buffer to WebP.
 *
 * Returns `null` — meaning "keep the source bytes exactly as they are" — for
 * every source whose semantics this pipeline cannot preserve, and for every
 * candidate that is not materially smaller:
 *
 * - not PNG by signature or by chunk structure (see {@link inspectPngStructure}):
 *   a container declaring animation with an `acTL` chunk before `IDAT` is an
 *   APNG and would lose every frame but the first, and a truncated/invalid
 *   chunk list is never touched;
 * - a multi-page PNG reported as `pages` / `pageHeight` / `loop` by the decoder;
 * - high bit depth or non-`srgb` colour space (16-bit, grayscale-with-profile,
 *   CMYK-ish sources): those need colour-profile decisions this pipeline does
 *   not make;
 * - any embedded ICC profile: a profiled source (Display P3 still reports
 *   `space: 'srgb'`) is only correct together with its profile, and both the
 *   WebP conversion and the on-demand PNG re-encode drop it;
 * - a non-trivial EXIF orientation (the optimizer never rotates pixels);
 * - more pixels than {@link MAX_OPTIMIZABLE_SOURCE_PIXELS};
 * - any encoder/decoder failure;
 * - a WebP that is not at least `1 - MIN_ADOPTED_SAVING_RATIO` smaller, or
 *   whose dimensions differ from the source.
 *
 * The encode branch comes from {@link looksPhotographic}: photographic sources
 * use the high-quality lossy profile, everything else — including uncertain
 * evidence — uses lossless WebP so alpha and local edges are preserved exactly.
 */
export async function optimizeStaticPngToWebp(source: Buffer): Promise<OptimizedPngImage | null> {
  if (!Buffer.isBuffer(source) || !hasPngSignature(source)) {
    return null
  }

  // Animation must be read from the container: this decoder reports no
  // `pages` / `pageHeight` / `loop` for a small valid APNG.
  const structure = inspectPngStructure(source)
  if (structure !== 'static') {
    logger.debug('Discarding PNG optimization: not a static PNG container', { structure })
    return null
  }
  try {
    return await withOptimizationSlot(async () => {
      const sharp = await loadSharp()
      const input = { limitInputPixels: MAX_OPTIMIZABLE_SOURCE_PIXELS, failOn: 'error' as const }
      const metadata = await sharp(source, input).metadata()

      if (!isOptimizableStaticPngMetadata(metadata)) {
        return null
      }

      const width = metadata.width
      const height = metadata.height
      const byteDensity = source.length / (width * height)
      const isPhotographic = await looksPhotographic(sharp, source, byteDensity)
      const mode: PngWebpEncodingMode = isPhotographic ? 'lossy' : 'lossless'

      const { data, info } = await sharp(source, input)
        .webp(isPhotographic ? PNG_TO_WEBP_LOSSY_OPTIONS : PNG_TO_WEBP_LOSSLESS_OPTIONS)
        .toBuffer({ resolveWithObject: true })

      if (info.format !== 'webp' || info.width !== width || info.height !== height) {
        logger.warn('Discarding PNG optimization: encoded dimensions/format do not match the source', {
          source: { format: metadata.format, width, height },
          encoded: { format: info.format, width: info.width, height: info.height }
        })
        return null
      }

      if (data.length > source.length * MIN_ADOPTED_SAVING_RATIO) {
        logger.debug('Discarding PNG optimization: not materially smaller', {
          mode,
          sourceBytes: source.length,
          encodedBytes: data.length
        })
        return null
      }

      return { buffer: data, mode, width, height, bytes: data.length }
    })
  } catch (error) {
    logger.warn('PNG optimization failed; keeping the original bytes', error as Error)
    return null
  }
}

/**
 * Re-encodes stored WebP bytes back to PNG for model-request payloads whose
 * attachment originated as a PNG (endpoint compatibility: those attachments
 * have always been sent as `image/png`).
 *
 * Returns `null` when re-encoding is impossible or exceeds the same bounded
 * decode limit; callers then keep the native stored representation.
 */
export async function transcodeStoredWebpToPng(source: Buffer): Promise<Buffer | null> {
  if (!Buffer.isBuffer(source) || source.length === 0) {
    return null
  }

  try {
    return await withOptimizationSlot(async () => {
      const sharp = await loadSharp()
      const input = { limitInputPixels: MAX_OPTIMIZABLE_SOURCE_PIXELS, failOn: 'error' as const }
      const metadata = await sharp(source, input).metadata()
      if (metadata.format !== 'webp' || !metadata.width || !metadata.height) {
        return null
      }
      if (metadata.width * metadata.height > MAX_OPTIMIZABLE_SOURCE_PIXELS) {
        return null
      }
      return await sharp(source, input).png({ compressionLevel: 6 }).toBuffer()
    })
  } catch (error) {
    logger.warn('Failed to re-encode stored WebP as PNG; sending the stored bytes instead', error as Error)
    return null
  }
}
