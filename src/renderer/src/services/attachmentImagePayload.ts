import type { FileMetadata } from '@renderer/types'
import { isPngSourceStoredAsWebp } from '@shared/attachmentImageSource'

/** Payload shape `file:base64Image` returns and model requests consume. */
export interface ModelImagePayload {
  mime: string
  base64: string
  data: string
}

/**
 * Reads the bytes a model request carries for an image attachment.
 *
 * This is the single place that encodes the endpoint-compatibility contract for
 * optimized attachments: a stored file whose provenance says "imported as PNG"
 * (see `isPngSourceStoredAsWebp`) is requested as `image/png`, exactly as it was
 * before the import optimization existed. Every other attachment — native WebP,
 * historical rows, JPEG, … — keeps the extension-derived MIME and bytes
 * unchanged.
 *
 * `storedFileName` is the on-disk name (`id + ext`) each call site already
 * resolves; it is not derived here so existing name handling is untouched.
 */
export async function readModelImagePayload(
  file: Pick<FileMetadata, 'origin_name' | 'ext'>,
  storedFileName: string
): Promise<ModelImagePayload> {
  if (isPngSourceStoredAsWebp(file)) {
    return window.api.file.base64Image(storedFileName, { sourceFormat: 'png' })
  }
  return window.api.file.base64Image(storedFileName)
}
