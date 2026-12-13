/**
 * Media admission tests: the application layer only guarantees a reliable MIME
 * and emits a FilePart. Dialect encodability is decided by the AI SDK converter
 * (which surfaces its own error unchanged when unsupported), and encoded
 * content support is adjudicated upstream. No adapter/model-id matrix here.
 */
import type { Model, Provider } from '@renderer/types'
import { FILE_TYPE } from '@renderer/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { convertFileBlockToFilePart } from '../fileProcessor'
import { AUDIO_MIME_BY_EXT, resolveVideoMime } from '../modelCapabilities'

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
  default: { getState: () => ({}), dispatch: () => {} }
}))

import { getProviderByModel } from '@renderer/services/AssistantService'

const makeModel = (overrides: Partial<Model> = {}): Model =>
  ({
    id: 'plain-chat-model',
    name: 'Plain Chat',
    provider: 'p1',
    group: 'g',
    ...overrides
  }) as Model

const makeProvider = (type: Provider['type'], id = 'p1'): Provider =>
  ({ id, name: id, type, apiKey: 'k', apiHost: 'https://example.com' }) as unknown as Provider

const ADAPTERS = [
  { label: 'official OpenAI Chat', type: 'openai', host: 'https://api.openai.com/v1' },
  { label: 'generic OpenAI-compatible', type: 'openai', host: 'https://proxy.example.com/v1' },
  { label: 'OpenAI Responses', type: 'openai-response', host: 'https://example.com' },
  { label: 'Anthropic', type: 'anthropic', host: 'https://example.com' },
  { label: 'Gemini', type: 'gemini', host: 'https://example.com' }
] as const

function adapterFor(adapter: (typeof ADAPTERS)[number]) {
  const provider = makeProvider(adapter.type)
  provider.apiHost = adapter.host
  vi.mocked(getProviderByModel).mockReturnValue(provider)
}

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

function mockWindowFile() {
  const g = window as any
  g.api = g.api || {}
  g.api.file = g.api.file || {}
  g.api.file.base64File = vi.fn(async () => ({ data: 'AAA', mime: 'application/octet-stream' }))
  g.api.file.base64Image = vi.fn(async () => ({ base64: 'BBB', mime: 'image/png', data: 'BBB' }))
}

describe('media FilePart admission (adapter-agnostic)', () => {
  beforeEach(() => {
    vi.mocked(getProviderByModel).mockReset()
    mockWindowFile()
  })

  it('keeps a single reliable audio MIME mapping across the whole app', () => {
    expect(AUDIO_MIME_BY_EXT).toEqual({
      '.wav': 'audio/wav',
      '.mp3': 'audio/mpeg',
      '.ogg': 'audio/ogg',
      '.flac': 'audio/flac',
      '.aac': 'audio/aac'
    })
    expect(AUDIO_MIME_BY_EXT['.mpeg']).toBeUndefined()
    expect(AUDIO_MIME_BY_EXT['.m4a']).toBeUndefined()
  })

  it('emits an audio FilePart with reliable MIME on every adapter, regardless of model id', async () => {
    for (const adapter of ADAPTERS) {
      adapterFor(adapter)
      for (const [fileName, ext, mime] of [
        ['note.wav', '.wav', 'audio/wav'],
        ['note.mp3', '.mp3', 'audio/mpeg'],
        ['note.ogg', '.ogg', 'audio/ogg'],
        ['note.flac', '.flac', 'audio/flac'],
        ['note.aac', '.aac', 'audio/aac']
      ] as const) {
        for (const modelId of ['plain-chat-model', 'my-renamed-unknown-1']) {
          const block = makeFileBlock({ origin_name: fileName, ext, type: FILE_TYPE.AUDIO })
          const part = await convertFileBlockToFilePart(block, makeModel({ id: modelId, name: modelId }))
          expect(part).toMatchObject({ type: 'file', mediaType: mime, filename: fileName })
        }
      }
    }
  })

  it('emits a video FilePart with reliable MIME on every adapter, regardless of model id', async () => {
    for (const adapter of ADAPTERS) {
      adapterFor(adapter)
      for (const [fileName, ext, mime] of [
        ['clip.mp4', '.mp4', 'video/mp4'],
        ['clip.MP4', '.MP4', 'video/mp4'],
        ['clip.mov', '.mov', 'video/quicktime'],
        ['clip.webm', '.webm', 'video/webm']
      ] as const) {
        for (const modelId of ['plain-chat-model', 'my-renamed-unknown-1']) {
          const block = makeFileBlock({ origin_name: fileName, ext, type: FILE_TYPE.VIDEO })
          const part = await convertFileBlockToFilePart(block, makeModel({ id: modelId, name: modelId }))
          expect(part).toMatchObject({ type: 'file', mediaType: mime, filename: fileName })
        }
      }
    }
  })

  it('emits an image FilePart on every adapter', async () => {
    for (const adapter of ADAPTERS) {
      adapterFor(adapter)
      const block = makeFileBlock({ origin_name: 'pic.png', ext: '.png', type: FILE_TYPE.IMAGE })
      const part = await convertFileBlockToFilePart(block, makeModel())
      expect(part).toMatchObject({ type: 'file', mediaType: 'image/png', filename: 'pic.png' })
    }
  })

  it('rejects audio without a reliable MIME on every adapter, without endpoint wording', async () => {
    for (const adapter of ADAPTERS) {
      adapterFor(adapter)
      for (const [fileName, ext] of [
        ['note.m4a', '.m4a'],
        ['note.opus', '.opus'],
        ['note.mpeg', '.mpeg'],
        ['note.mpga', '.mpga'],
        ['note.bin', '.bin']
      ] as const) {
        const block = makeFileBlock({ origin_name: fileName, ext, type: FILE_TYPE.AUDIO })
        await expect(convertFileBlockToFilePart(block, makeModel())).rejects.toThrow(
          new RegExp(`${fileName.replace('.', '\\.')}.*cannot be reliably encoded$`)
        )
      }
    }
  })

  it('rejects video without a reliable MIME on every adapter', async () => {
    for (const adapter of ADAPTERS) {
      adapterFor(adapter)
      for (const [fileName, ext] of [
        ['clip.avi', '.avi'],
        ['clip.mkv', '.mkv']
      ] as const) {
        const block = makeFileBlock({ origin_name: fileName, ext, type: FILE_TYPE.VIDEO })
        await expect(convertFileBlockToFilePart(block, makeModel())).rejects.toThrow(
          new RegExp(`${fileName.replace('.', '\\.')}.*cannot be reliably encoded$`)
        )
      }
    }
    expect(resolveVideoMime('.avi')).toBeUndefined()
    expect(resolveVideoMime('.mkv')).toBeUndefined()
  })

  it('image read failure aborts with filename/type/reason (never silent null)', async () => {
    adapterFor(ADAPTERS[1])
    ;(window as any).api.file.base64Image = vi.fn(async () => {
      throw new Error('ENOENT')
    })
    const block = makeFileBlock({ origin_name: 'pic.png', ext: '.png', type: FILE_TYPE.IMAGE })

    await expect(convertFileBlockToFilePart(block, makeModel())).rejects.toThrow(/pic\.png.*image.*ENOENT/)
  })
})
