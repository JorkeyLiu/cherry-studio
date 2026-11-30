/**
 * Trusted streaming content-mirror boundary — single rule source.
 *
 * A streaming execution may persist an intermediate block patch WITHOUT
 * projection effects only when it is provably a content-only, non-terminal
 * delta of a content-bearing block the Main mirror gate accepts. Everything
 * else (tool argument streaming, citation metadata, image/file/video
 * attachment state, type transitions, terminal statuses, unknown block types)
 * is an ordinary write: it must persist normally and publish its effects.
 *
 * The renderer elects a patch with `isTrustedContentMirrorPatch` (it knows the
 * block type at the streaming call site); Main re-verifies the same boundary
 * in-transaction against the persisted pre-state. Both sides share the key and
 * status sets below, so the renderer can never send a patch that Main's
 * request gate rejects for a structural reason.
 */

/**
 * Wire keys a trusted streaming content-mirror patch may carry: text content
 * plus the display-metadata keys a streaming mirror updates.
 */
export const CONTENT_MIRROR_PATCH_KEYS: ReadonlySet<string> = new Set([
  'content',
  'status',
  'thinking_millsec',
  'citationReferences'
])

/** Terminal block statuses a mirror patch can never carry. */
export const CONTENT_MIRROR_TERMINAL_STATUSES: ReadonlySet<string> = new Set(['success', 'error'])

/**
 * Block types whose intermediate streaming deltas are content-only by
 * construction: the live text block and the live thinking block. Every other
 * type (tool, citation, image, file, video, code, translation, unknown) keeps
 * the ordinary write path — this is a positive allowlist, never an inference
 * from type absence.
 */
export const CONTENT_MIRROR_ELIGIBLE_BLOCK_TYPES: ReadonlySet<string> = new Set(['main_text', 'thinking'])

/**
 * Whether this (blockType, patch) pair is a trusted content-mirror delta.
 *
 * All three must hold, otherwise the caller must use the ordinary write path:
 * - the block type is explicitly mirror-eligible,
 * - every patch key is in the closed content-mirror key set (non-empty patch),
 * - `status`, when present, is non-terminal.
 *
 * Never guesses: an unknown/absent block type, an empty patch, or any
 * structural key (type/id/messageId/metadata/attachments/sortOrder) returns
 * `false`.
 */
export function isTrustedContentMirrorPatch(blockType: unknown, updates: unknown): boolean {
  if (typeof blockType !== 'string' || !CONTENT_MIRROR_ELIGIBLE_BLOCK_TYPES.has(blockType)) return false
  if (updates === null || typeof updates !== 'object') return false
  const keys = Object.keys(updates as Record<string, unknown>)
  if (keys.length === 0) return false
  for (const key of keys) {
    if (!CONTENT_MIRROR_PATCH_KEYS.has(key)) return false
  }
  const status = (updates as Record<string, unknown>).status
  if (status === undefined) return true
  if (typeof status !== 'string') return false
  return !CONTENT_MIRROR_TERMINAL_STATUSES.has(status)
}
