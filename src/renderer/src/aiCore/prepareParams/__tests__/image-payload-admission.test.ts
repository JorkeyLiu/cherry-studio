/**
 * The request payload an image attachment produces.
 *
 * Stored bytes are request bytes: an optimized attachment is persisted as WebP,
 * so every admitted adapter must carry `image/webp` (no request-time PNG/JPEG
 * re-encode), and the admission byte limit must be judged on the payload the
 * request actually carries rather than on stale metadata. These cases pin both,
 * across the FilePart path (`convertFileBlockToFilePart`) and the image-block
 * path (`convertMessageToSdkParam`).
 */
import type { Model, Provider } from '@renderer/types'
import { FILE_TYPE } from '@renderer/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ModelCapabilities from '../modelCapabilities'

vi.mock('@renderer/services/AssistantService', () => ({
  getProviderByModel: vi.fn(),
  getDefaultAssistant: vi.fn(() => ({
    id: 'default',
    name: 'Default Assistant',
    prompt: '',
    topics: [],
    type: 'assistant'
  })),
  getDefaultTopic: vi.fn(() => ({ id: 'default-topic', assistantId: 'default', name: 'Default Topic', messages: [] }))
}))

vi.mock('@renderer/store', () => ({
  default: { getState: () => ({ settings: {} }), dispatch: () => {} }
}))

vi.mock('@renderer/utils/messageUtils/find', () => ({
  getMainTextContent: () => '',
  findFileBlocks: () => [],
  findImageBlocks: (message: { __imageBlocks?: unknown[] }) => message.__imageBlocks ?? [],
  findThinkingBlocks: () => [],
  findMainTextBlocks: () => []
}))

// The admission limit is endpoint-derived; this suite pins the accounting, so
// the resolver is wrapped (not replaced) and overridden per case.
vi.mock('../modelCapabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof ModelCapabilities>()
  return { ...actual, getFileSizeLimit: vi.fn(actual.getFileSizeLimit) }
})

import { getProviderByModel } from '@renderer/services/AssistantService'

import { convertFileBlockToFilePart } from '../fileProcessor'
import { convertMessageToSdkParam } from '../messageConverter'
import { getFileSizeLimit } from '../modelCapabilities'

const makeModel = (overrides: Partial<Model> = {}): Model =>
  ({
    id: 'plain-chat-model',
    name: 'Plain Chat',
    provider: 'p1',
    group: 'g',
    ...overrides
  }) as Model

const makeProvider = (type: Provider['type'], host = 'https://example.com'): Provider =>
  ({ id: 'p1', name: 'p1', type, apiKey: 'k', apiHost: host }) as unknown as Provider

const makeFileBlock = (file: Record<string, unknown>) =>
  ({
    id: 'block-1',
    messageId: 'm-1',
    type: 'file',
    file: {
      id: 'f-1',
      name: 'a.bin',
      origin_name: 'a.bin',
      path: '/tmp/a.bin',
      size: 1024,
      ext: '.bin',
      type: FILE_TYPE.OTHER,
      created_at: new Date().toISOString(),
      count: 1,
      ...file
    }
  }) as any

/** A stored image attachment: original name kept, bytes persisted as WebP. */
const storedWebpImage = (overrides: Record<string, unknown> = {}) =>
  makeFileBlock({
    id: 'f-1',
    name: 'f-1.webp',
    origin_name: 'photo.png',
    path: '/tmp/f-1.webp',
    size: 23904,
    ext: '.webp',
    type: FILE_TYPE.IMAGE,
    ...overrides
  })

function mockBase64Image(payload: { mime: string; base64: string }) {
  const fn = vi.fn(async () => ({ ...payload, data: payload.base64 }) as any)
  ;(window as any).api = (window as any).api || {}
  ;(window as any).api.file = (window as any).api.file || {}
  ;(window as any).api.file.base64Image = fn
  return fn
}

describe('image request payload', () => {
  beforeEach(() => {
    vi.mocked(getProviderByModel).mockReset()
    vi.mocked(getFileSizeLimit).mockReturnValue(Infinity)
    mockBase64Image({ mime: 'image/webp', base64: 'QUJDRA==' })
  })

  it('sends the stored WebP bytes as image/webp, keeping the origin file name', async () => {
    vi.mocked(getProviderByModel).mockReturnValue(makeProvider('openai', 'https://proxy.example.com/v1'))
    const base64Image = (window as any).api.file.base64Image

    const part = await convertFileBlockToFilePart(storedWebpImage(), makeModel())

    expect(base64Image.mock.calls[0]).toEqual(['f-1.webp'])
    expect(part).toMatchObject({
      type: 'file',
      mediaType: 'image/webp',
      filename: 'photo.png',
      data: 'QUJDRA=='
    })
  })

  it('keeps image/webp on both OpenAI-compatible and Anthropic adapters', async () => {
    for (const provider of [
      makeProvider('openai', 'https://proxy.example.com/v1'),
      makeProvider('anthropic'),
      makeProvider('openai-response'),
      makeProvider('gemini')
    ]) {
      vi.mocked(getProviderByModel).mockReturnValue(provider)
      const part = await convertFileBlockToFilePart(storedWebpImage(), makeModel())
      expect(part).toMatchObject({ type: 'file', mediaType: 'image/webp' })
    }
  })

  it('still maps image/jpg to image/jpeg on Anthropic without touching image/webp', async () => {
    vi.mocked(getProviderByModel).mockReturnValue(makeProvider('anthropic'))

    mockBase64Image({ mime: 'image/jpg', base64: 'QUJD' })
    const jpg = makeFileBlock({
      id: 'f-2',
      name: 'f-2.jpg',
      origin_name: 'photo.jpg',
      ext: '.jpg',
      type: FILE_TYPE.IMAGE
    })
    expect(await convertFileBlockToFilePart(jpg, makeModel())).toMatchObject({ mediaType: 'image/jpeg' })

    vi.mocked(getProviderByModel).mockReturnValue(makeProvider('openai', 'https://proxy.example.com/v1'))
    expect(await convertFileBlockToFilePart(jpg, makeModel())).toMatchObject({ mediaType: 'image/jpg' })

    mockBase64Image({ mime: 'image/webp', base64: 'QUJD' })
    vi.mocked(getProviderByModel).mockReturnValue(makeProvider('anthropic'))
    expect(await convertFileBlockToFilePart(storedWebpImage(), makeModel())).toMatchObject({
      mediaType: 'image/webp'
    })
  })

  it('admits or rejects by the encoded payload bytes, not the stored metadata size', async () => {
    vi.mocked(getProviderByModel).mockReturnValue(makeProvider('openai', 'https://proxy.example.com/v1'))
    // metadata claims a tiny file; the actual payload is 4 decoded bytes.
    vi.mocked(getFileSizeLimit).mockReturnValue(3)

    await expect(convertFileBlockToFilePart(storedWebpImage({ size: 1 }), makeModel())).rejects.toThrow(
      /image payload 4 bytes exceeds protocol limit 3/
    )

    // the same payload is admitted when the limit covers the encoded bytes.
    vi.mocked(getFileSizeLimit).mockReturnValue(4)
    expect(await convertFileBlockToFilePart(storedWebpImage({ size: 1 }), makeModel())).toMatchObject({
      mediaType: 'image/webp'
    })
  })

  it('encodes an image block from its stored WebP bytes as an image/webp ImagePart', async () => {
    const message = {
      id: 'm-1',
      role: 'user',
      assistantId: 'a-1',
      topicId: 't-1',
      blocks: [],
      createdAt: new Date().toISOString(),
      __imageBlocks: [
        {
          id: 'ib-1',
          messageId: 'm-1',
          type: 'image',
          file: {
            id: 'f-1',
            name: 'f-1.webp',
            origin_name: 'photo.png',
            ext: '.webp',
            type: FILE_TYPE.IMAGE,
            size: 23904
          }
        }
      ]
    } as any

    const sdkMessage = (await convertMessageToSdkParam(message, true, makeModel())) as any

    expect(sdkMessage.role).toBe('user')
    expect(sdkMessage.content).toEqual([{ type: 'image', image: 'QUJDRA==', mediaType: 'image/webp' }])
  })
})
