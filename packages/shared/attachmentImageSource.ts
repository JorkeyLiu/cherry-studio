/**
 * Provenance contract for stored image attachments whose bytes were re-encoded
 * on write.
 *
 * A newly imported *static, standard-profile* PNG, JPEG or BMP image is
 * persisted as WebP (see `src/main/utils/imageOptimization.ts`) while the
 * user-facing original file name is preserved verbatim in
 * `FileMetadata.origin_name`. That pair is the single source of truth for
 * "this stored file was re-encoded from a PNG/JPEG/BMP source":
 *
 *   - `origin_name` keeps the ORIGINAL extension (`.png` / `.jpg` / `.jpeg` /
 *     `.bmp`) — it is the display name of the file the user actually gave us;
 *   - `ext` / `name` describe the ACTUAL stored bytes (`.webp`).
 *
 * Every other code path keeps `origin_name` and `ext` in agreement: uploads of
 * GIF/APNG/WebP images, sources whose optimization was rejected, native WebP
 * uploads and every row written before the optimization existed. Stored bytes
 * and Dexie rows are copied verbatim by backup/restore, so the invariant
 * survives a restore unchanged.
 *
 * The stored representation is what model requests carry: these attachments
 * reach providers as `image/webp` (every admitted adapter passes the part's
 * media type through), so the invariant only decides the *display* name and
 * rename behavior, never the request bytes.
 */

/** Source formats whose static images are re-encoded to WebP on write. */
export const OPTIMIZABLE_IMAGE_SOURCE_EXTS = ['.png', '.jpg', '.jpeg', '.bmp'] as const

/** Extension the optimized bytes are persisted under. */
export const OPTIMIZED_IMAGE_STORED_EXT = '.webp'

/**
 * Normalizes an extension for provenance comparison: lowercases and ensures a
 * leading dot (`png` → `.png`, `.PNG` → `.png`). Non-strings and empty values
 * normalize to `''`.
 */
export function normalizeAttachmentImageExt(ext: unknown): string {
  if (typeof ext !== 'string') {
    return ''
  }
  const lowered = ext.trim().toLowerCase()
  if (lowered.length === 0) {
    return ''
  }
  return lowered.startsWith('.') ? lowered : `.${lowered}`
}

/**
 * Whether an extension names a source format the write path may re-encode to
 * WebP. Case-insensitive; accepts both `png` and `.png`.
 */
export function isOptimizableImageSourceExt(ext: unknown): boolean {
  const normalized = normalizeAttachmentImageExt(ext)
  return normalized.length > 0 && (OPTIMIZABLE_IMAGE_SOURCE_EXTS as readonly string[]).includes(normalized)
}

function extOfFileName(fileName: unknown): string {
  if (typeof fileName !== 'string') {
    return ''
  }
  const name = fileName.trim()
  if (name.length === 0) {
    return ''
  }
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) {
    return ''
  }
  return normalizeAttachmentImageExt(name.slice(dot))
}

/** The metadata subset the provenance invariant depends on. */
export interface AttachmentImageSourceMetadata {
  /** Original (user-facing) file name; its extension is the source format. */
  origin_name?: string | null
  /** Actual stored extension, with or without a leading dot. */
  ext?: string | null
}

/**
 * Whether a stored attachment's bytes were re-encoded on write and are
 * therefore persisted as WebP while the original name keeps its source
 * extension.
 *
 * True only when the origin name carries an optimizable source extension
 * (`.png`, `.jpg`, `.jpeg`, `.bmp`) AND the stored extension is `.webp`.
 * Anything else (native WebP, ordinary unoptimized sources,
 * historical/pre-optimization rows) is false.
 */
export function isOptimizedImageStoredAsWebp(file: AttachmentImageSourceMetadata | null | undefined): boolean {
  if (!file) {
    return false
  }
  return (
    isOptimizableImageSourceExt(extOfFileName(file.origin_name)) &&
    normalizeAttachmentImageExt(file.ext) === OPTIMIZED_IMAGE_STORED_EXT
  )
}

/**
 * Whether a persisted name/extension value is a single path segment inside the
 * storage directory: non-empty, no separator, no NUL byte, not `.`/`..`.
 *
 * These values come from persisted metadata, so they are validated before they
 * reach a `file:` channel that resolves a name inside the storage directory.
 */
function isStoredNameSegment(value: string): boolean {
  if (value.length === 0 || value === '.' || value === '..') {
    return false
  }
  return !value.includes('/') && !value.includes('\\') && !value.includes('\0')
}

/** Stored extension in its physical (dotted) form, or `''` when unusable. */
function storedExtOf(ext: unknown): string {
  const normalized = normalizeAttachmentImageExt(ext)
  // A bare dot / dots names no extension: `id + '.'` is not a stored file.
  if (/^\.+$/.test(normalized) || !isStoredNameSegment(normalized)) {
    return ''
  }
  return normalized
}

/**
 * On-disk file name of a stored attachment, for the `file:` capability channels
 * that take a name inside the storage directory.
 *
 * Every write path composes the physical name as `<id><ext>` with a *dotted*
 * extension (`path.join(storageDir, uuid + ext)`), but the metadata only
 * sometimes kept the dot: uploads, downloads and re-encoded rows record
 * `'.webp'`, while rows written by the older pasted/base64 save paths record
 * `'png'` (they persisted `ext.slice(1)`) even though the file on disk was
 * `uuid.png`. Concatenating the metadata extension verbatim therefore resolves
 * those legacy rows to `uuidpng` — a name no write path ever produced.
 *
 * The extension is re-normalized to its physical dotted form here, which yields
 * `uuid.webp` / `uuid.png` for both conventions. `name` is used only when the
 * row has no usable `id`/`ext` pair — it is the recorded on-disk name, so the
 * previous `ApiService` `file.name` contract keeps working for rows that lack
 * the pair — and only when it is a bare segment, never an arbitrary path.
 */
export function storedAttachmentFileName(
  file: (AttachmentImageSourceMetadata & { id?: string | null; name?: string | null }) | null | undefined
): string {
  if (!file) {
    return ''
  }
  const id = typeof file.id === 'string' ? file.id.trim() : ''
  const ext = storedExtOf(file.ext)
  if (isStoredNameSegment(id) && ext.length > 0) {
    return `${id}${ext}`
  }
  const name = typeof file.name === 'string' ? file.name.trim() : ''
  return isStoredNameSegment(name) ? name : ''
}

/**
 * Extension that represents the attachment to the user.
 *
 * For an optimized source this is the original source extension the user gave
 * us (`.png`, `.jpg`, `.jpeg`, `.bmp`), not the `.webp` the bytes are stored
 * under; every other row uses its stored extension.
 */
export function displayAttachmentImageExt(file: AttachmentImageSourceMetadata | null | undefined): string {
  if (!file) {
    return ''
  }
  return isOptimizedImageStoredAsWebp(file) ? extOfFileName(file.origin_name) : normalizeAttachmentImageExt(file.ext)
}

/**
 * Resolves the `origin_name` to persist for a user-typed rename.
 *
 * The user types a display name, so the extension that is appended must be the
 * source one: appending the stored `.webp` to an optimized source's
 * `photo.png` would both change the visible name and destroy the provenance
 * pair that `displayAttachmentImageExt` relies on. A name that already ends
 * with the display extension (case-insensitively) is kept verbatim.
 *
 * Deliberate divergence from the previous `origin_name.includes(ext)` check:
 * only a trailing extension counts. `holiday.PNG` is left alone (the old check
 * appended a second `.png`), and an interior match such as `my.png.backup`
 * gains the extension (`.png`) instead of being left untouched.
 */
export function resolveRenamedAttachmentName(
  typedName: string,
  file: AttachmentImageSourceMetadata | null | undefined
): string {
  const name = typeof typedName === 'string' ? typedName.trim() : ''
  if (name.length === 0) {
    return name
  }
  const ext = displayAttachmentImageExt(file)
  if (ext.length === 0) {
    return name
  }
  if (extOfFileName(name) === ext) {
    return name
  }
  return `${name}${ext}`
}
