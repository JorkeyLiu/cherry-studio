/**
 * Provenance contract for stored image attachments whose bytes were re-encoded
 * on import.
 *
 * A newly imported *static standard PNG* is persisted as WebP (see
 * `src/main/utils/imageOptimization.ts`) while the user-facing original file
 * name is preserved verbatim in `FileMetadata.origin_name`. That pair is the
 * single source of truth for "this stored file was a PNG":
 *
 *   - `origin_name` keeps the ORIGINAL extension (`.png`) — it is the display
 *     name of the file the user actually gave us;
 *   - `ext` / `name` describe the ACTUAL stored bytes (`.webp`).
 *
 * Every other code path keeps `origin_name` and `ext` in agreement: uploads of
 * non-PNG images, pasted non-PNG images, `saveBase64Image`, downloads, native
 * WebP uploads and every row written before the optimization existed. Stored
 * bytes and Dexie rows are copied verbatim by backup/restore, so the invariant
 * survives a restore unchanged. A row that satisfies it therefore needs the
 * PNG-shaped request payload, and any other row must keep its native behavior.
 */

/** Extension of the source format the provenance invariant is about. */
export const PNG_SOURCE_EXT = '.png'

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
 * Whether a stored attachment's bytes were optimized from a PNG source and are
 * therefore persisted as WebP while the original name stays PNG.
 *
 * True only when the origin name carries a `.png` extension AND the stored
 * extension is `.webp`. Anything else (native WebP, ordinary PNG, JPEG, and
 * historical/pre-optimization rows) is false and keeps existing behavior.
 */
export function isPngSourceStoredAsWebp(file: AttachmentImageSourceMetadata | null | undefined): boolean {
  if (!file) {
    return false
  }
  return (
    extOfFileName(file.origin_name) === PNG_SOURCE_EXT &&
    normalizeAttachmentImageExt(file.ext) === OPTIMIZED_IMAGE_STORED_EXT
  )
}

/**
 * Request shape for `file:base64Image` when the caller knows the stored bytes
 * are an optimized PNG source.
 *
 * `sourceFormat: 'png'` asks Main for the PNG-shaped payload the endpoint has
 * always received for that attachment; Main re-encodes the stored WebP on
 * demand and falls back to the stored bytes if it cannot. Callers derive it
 * from {@link isPngSourceStoredAsWebp}, never from a channel/model list.
 */
export interface StoredImageReadOptions {
  sourceFormat?: 'png'
}

/**
 * Extension that represents the attachment to the user.
 *
 * For an optimized PNG source this is `.png` (the file the user gave us), not
 * the `.webp` the bytes are stored under; every other row uses its stored
 * extension.
 */
export function displayAttachmentImageExt(file: AttachmentImageSourceMetadata | null | undefined): string {
  if (!file) {
    return ''
  }
  return isPngSourceStoredAsWebp(file) ? PNG_SOURCE_EXT : normalizeAttachmentImageExt(file.ext)
}

/**
 * Resolves the `origin_name` to persist for a user-typed rename.
 *
 * The user types a display name, so the extension that is appended must be the
 * source one: appending the stored `.webp` to an optimized PNG source's
 * `photo.png` would both change the visible name and destroy the provenance
 * pair that the request path relies on. A name that already ends with the
 * display extension (case-insensitively) is kept verbatim.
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
