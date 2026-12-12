/**
 * Model-request payload for image attachments.
 *
 * The request path is the single place the endpoint-compatibility contract
 * lives: an attachment whose bytes were optimized from a PNG on import must
 * still reach providers as `image/png`, while every other attachment keeps the
 * native stored representation. The helper decides that from the provenance
 * pair alone (never from a channel or model list), so these cases pin the two
 * arguments it hands to `file:base64Image`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readModelImagePayload } from '../attachmentImagePayload'

const base64Image = vi.fn()

beforeEach(() => {
  base64Image.mockReset()
  base64Image.mockResolvedValue({ mime: 'image/png', base64: 'QUJD', data: 'data:image/png;base64,QUJD' })
  vi.stubGlobal('api', { file: { base64Image } })
})

describe('readModelImagePayload', () => {
  it('asks Main for PNG bytes when the stored WebP came from a PNG', async () => {
    const payload = await readModelImagePayload({ origin_name: 'screenshot.png', ext: '.webp' }, 'uuid.webp')

    expect(base64Image).toHaveBeenCalledTimes(1)
    expect(base64Image).toHaveBeenCalledWith('uuid.webp', { sourceFormat: 'png' })
    expect(payload).toEqual({ mime: 'image/png', base64: 'QUJD', data: 'data:image/png;base64,QUJD' })
  })

  it('asks for the native stored bytes for a natively uploaded WebP', async () => {
    await readModelImagePayload({ origin_name: 'picture.webp', ext: '.webp' }, 'uuid.webp')

    expect(base64Image).toHaveBeenCalledTimes(1)
    expect(base64Image.mock.calls[0]).toEqual(['uuid.webp'])
  })

  it('asks for the native stored bytes for an ordinary (unoptimized) PNG', async () => {
    await readModelImagePayload({ origin_name: 'picture.png', ext: '.png' }, 'uuid.png')

    expect(base64Image).toHaveBeenCalledTimes(1)
    expect(base64Image.mock.calls[0]).toEqual(['uuid.png'])
  })

  it('passes the caller-resolved stored file name through unchanged', async () => {
    await readModelImagePayload({ origin_name: 'a.jpeg', ext: '.jpg' }, 'stored-jpeg-name')

    expect(base64Image.mock.calls[0]).toEqual(['stored-jpeg-name'])
  })
})
