/**
 * Model-request payload for image attachments.
 *
 * The stored bytes are the request bytes. An attachment optimized on write is
 * persisted as WebP and reaches providers as `image/webp` — every admitted
 * adapter (Responses, Chat Completions, OpenAI-compatible, Anthropic, Gemini)
 * passes the part's media type through to the provider payload, so no
 * request-time re-encode is needed and the payload a model receives is exactly
 * the payload storage (and backup) holds.
 *
 * `base64DecodedByteLength` exists for the admission check: protocol limits
 * apply to the encoded payload the request actually carries, not to a stale
 * metadata field.
 */

/** Payload shape `file:base64Image` returns and model requests consume. */
export interface ModelImagePayload {
  mime: string
  base64: string
  data: string
}

/**
 * Reads the bytes a model request carries for a stored image attachment.
 *
 * `storedFileName` is the on-disk name each call site resolves through
 * `storedAttachmentFileName`; the stored extension is what determines the
 * returned MIME type.
 */
export async function readModelImagePayload(storedFileName: string): Promise<ModelImagePayload> {
  return window.api.file.base64Image(storedFileName)
}

/**
 * Decoded byte length of a base64 payload without materializing the buffer.
 *
 * Base64 encodes 3 bytes per 4 characters, minus the padding characters. Used
 * to admit or reject an image against a provider's byte limit by the size of
 * the payload actually built for the request.
 */
export function base64DecodedByteLength(base64: string): number {
  if (typeof base64 !== 'string') {
    return 0
  }
  const payload = base64.trim()
  if (payload.length === 0) {
    return 0
  }
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding)
}
