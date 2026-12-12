/**
 * Model-request payload for image attachments.
 *
 * Stored bytes are request bytes: an attachment optimized on write is persisted
 * as WebP, so the request carries exactly that file with `image/webp` — no
 * request-time PNG/JPEG re-encode. These cases pin the stored name passthrough
 * and the admission byte accounting that protocol limits are checked against.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { base64DecodedByteLength, readModelImagePayload } from '../attachmentImagePayload'

const base64Image = vi.fn()

beforeEach(() => {
  base64Image.mockReset()
  base64Image.mockResolvedValue({ mime: 'image/webp', base64: 'QUJD', data: 'data:image/webp;base64,QUJD' })
  vi.stubGlobal('api', { file: { base64Image } })
})

describe('readModelImagePayload', () => {
  it('reads the stored WebP file and returns its own MIME type', async () => {
    const payload = await readModelImagePayload('uuid.webp')

    expect(base64Image).toHaveBeenCalledTimes(1)
    expect(base64Image).toHaveBeenCalledWith('uuid.webp')
    expect(payload).toEqual({ mime: 'image/webp', base64: 'QUJD', data: 'data:image/webp;base64,QUJD' })
    expect(payload.mime).toBe('image/webp')
  })

  it('passes the caller-resolved stored name through unchanged', async () => {
    await readModelImagePayload('stored-jpeg-name.jpg')

    expect(base64Image.mock.calls[0]).toEqual(['stored-jpeg-name.jpg'])
  })

  it('passes through a legacy PNG extension without rewriting the request', async () => {
    base64Image.mockResolvedValue({ mime: 'image/png', base64: 'QUJD', data: 'data:image/png;base64,QUJD' })

    const payload = await readModelImagePayload('uuid.png')

    expect(base64Image.mock.calls[0]).toEqual(['uuid.png'])
    expect(payload.mime).toBe('image/png')
  })

  it('takes no extra options — Main returns the stored bytes as-is', async () => {
    await readModelImagePayload('uuid.webp')

    expect(base64Image).toHaveBeenCalledTimes(1)
    expect(base64Image.mock.calls[0]).toHaveLength(1)
  })
})

describe('base64DecodedByteLength', () => {
  it('counts decoded bytes for unpadded base64', () => {
    expect(base64DecodedByteLength('QUJD')).toBe(3)
  })

  it('counts decoded bytes for single-padded base64', () => {
    expect(base64DecodedByteLength('QUJDRA==')).toBe(4)
    expect(base64DecodedByteLength('QUJDRA')).toBe(4)
  })

  it('counts decoded bytes with two padding characters', () => {
    expect(base64DecodedByteLength('QQ==')).toBe(1)
  })

  it('returns 0 for an empty payload', () => {
    expect(base64DecodedByteLength('')).toBe(0)
    expect(base64DecodedByteLength('   ')).toBe(0)
  })

  it('ignores surrounding whitespace', () => {
    expect(base64DecodedByteLength('  QUJDRA==\n')).toBe(4)
  })

  it('returns 0 for a non-string payload', () => {
    expect(base64DecodedByteLength(undefined as unknown as string)).toBe(0)
    expect(base64DecodedByteLength(null as unknown as string)).toBe(0)
  })
})
