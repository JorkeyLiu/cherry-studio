/**
 * Per-upload options for the `File_Upload` capability.
 *
 * The upload boundary has one behavior knob today: whether a newly imported
 * static PNG / JPEG / BMP source may be re-encoded to WebP on write (see
 * `src/main/utils/imageOptimization.ts` and `attachmentImageSource.ts`).
 *
 * The option is only ever *narrowing* the default. A caller that passes nothing
 * (every ingress that existed before this option) keeps the historical write
 * behavior; a caller that passes `preserveOriginalBytes` states that the user's
 * original file itself is what must be stored.
 */
export interface FileUploadOptions {
  /**
   * Store the source file's bytes verbatim: never re-encode an optimizable
   * source image to WebP.
   *
   * Used by the composer's send path when attachment preparation is off — the
   * user then gets no compression at all, so the stored file must be the source
   * bytes, not a re-encode of them.
   */
  preserveOriginalBytes?: boolean
}
