/**
 * Focused unit regression for the diagnostic synthetic-stream mock seam.
 *
 * Real HTTP against the in-process mock server, no Electron launch. Proves the
 * opt-in marker serves the exact configured answer as bounded SSE chunks, all
 * other routes remain the deterministic echo, and the config dies with its
 * owning server (explicit clear / stop / replacement instance).
 */
import { afterEach, describe, expect, it } from 'vitest'

import {
  createMockServer,
  normalizeSyntheticStreamConfig,
  stopMockServer,
  type MockServerHandle,
  type SyntheticStreamConfig
} from '../fixtures/mock-openai-server'

const MARKER = '__E2E_DIAG_UNIT__'
const ANSWER =
  '# Diagnostic answer\n\nProse with **bold**, `code`, and a [ref][id].\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n$$x^2$$\n\n🙂 tail-marker-UNIT_END\n\n[id]: https://example.invalid/ref'
const CHUNK_SIZE = 31

function streamDeltas(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6))
    .filter((payload) => payload !== '[DONE]')
    .map((payload) => JSON.parse(payload))
    .map((chunk) => chunk?.choices?.[0]?.delta?.content ?? '')
    .filter((content) => content.length > 0)
}

async function postChat(baseUrl: string, content: string, stream: boolean) {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'mock-model',
      stream,
      messages: [{ role: 'user', content }]
    })
  })
  return { status: res.status, text: await res.text() }
}

async function withServer<T>(run: (server: MockServerHandle, baseUrl: string) => Promise<T>): Promise<T> {
  const server = await createMockServer()
  try {
    return await run(server, `http://127.0.0.1:${server.port}`)
  } finally {
    stopMockServer()
  }
}

afterEach(() => {
  stopMockServer()
})

describe('synthetic streaming mock seam', () => {
  it('serves the exact opt-in answer in bounded chunks, leaves defaults intact, and clears with the owner', async () => {
    await withServer(async (server, baseUrl) => {
      const before = await postChat(baseUrl, `probe ${MARKER}`, true)
      expect(before.status).toBe(200)
      expect(streamDeltas(before.text).join('')).toContain('You said:')
      expect(streamDeltas(before.text).join('')).not.toContain('tail-marker-UNIT_END')

      const config: SyntheticStreamConfig = { marker: MARKER, answer: ANSWER, chunkSize: CHUNK_SIZE, chunkDelayMs: 2 }
      server.setSyntheticStream(config)

      const marked = await postChat(baseUrl, `probe ${MARKER} suffix`, true)
      expect(marked.status).toBe(200)
      expect(marked.text).toContain('data: [DONE]')
      const deltas = streamDeltas(marked.text)
      expect(deltas.length).toBe(Math.ceil(ANSWER.length / CHUNK_SIZE))
      expect(deltas.every((delta) => delta.length <= CHUNK_SIZE)).toBe(true)
      expect(deltas.join('')).toBe(ANSWER)

      const unmarked = await postChat(baseUrl, 'plain default probe', true)
      expect(streamDeltas(unmarked.text).join('')).toContain('You said:')
      expect(streamDeltas(unmarked.text).join('')).not.toContain('tail-marker-UNIT_END')

      const nonStream = await postChat(baseUrl, `probe ${MARKER}`, false)
      expect(nonStream.status).toBe(200)
      expect(JSON.parse(nonStream.text).choices[0].message.content).toContain('You said:')

      server.clearSyntheticStream()
      const afterClear = await postChat(baseUrl, `probe ${MARKER}`, true)
      expect(streamDeltas(afterClear.text).join('')).toContain('You said:')
      expect(streamDeltas(afterClear.text).join('')).not.toContain('tail-marker-UNIT_END')
    })

    // A replacement instance must never inherit the previous config.
    await withServer(async (_server, baseUrl) => {
      const replacement = await postChat(baseUrl, `probe ${MARKER}`, true)
      expect(streamDeltas(replacement.text).join('')).toContain('You said:')
      expect(streamDeltas(replacement.text).join('')).not.toContain('tail-marker-UNIT_END')
    })
  }, 20000)

  it('rejects unbounded or non-finite synthetic configuration', () => {
    const valid: SyntheticStreamConfig = { marker: MARKER, answer: ANSWER, chunkSize: 80, chunkDelayMs: 30 }
    expect(normalizeSyntheticStreamConfig(valid)).toEqual(valid)
    expect(() => normalizeSyntheticStreamConfig({ ...valid, marker: 'x!' })).toThrow(/marker/)
    expect(() => normalizeSyntheticStreamConfig({ ...valid, answer: 'a'.repeat(32001) })).toThrow(/answer/)
    expect(() => normalizeSyntheticStreamConfig({ ...valid, chunkSize: 257 })).toThrow(/chunkSize/)
    expect(() => normalizeSyntheticStreamConfig({ ...valid, chunkDelayMs: 1001 })).toThrow(/chunkDelayMs/)
    expect(() =>
      normalizeSyntheticStreamConfig({ ...valid, chunkDelayMs: Number.POSITIVE_INFINITY } as SyntheticStreamConfig)
    ).toThrow(/chunkDelayMs/)
    expect(() => normalizeSyntheticStreamConfig(null as unknown as SyntheticStreamConfig)).toThrow(/object/)
  })
})
