import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useCodeHighlight } from '../useCodeHighlight'

const style = vi.hoisted(() => ({
  activeShikiTheme: 'dark',
  highlightStreamingCode: vi.fn(),
  cleanupTokenizers: vi.fn()
}))

vi.mock('@renderer/context/CodeStyleProvider', () => ({
  useCodeStyle: () => ({
    activeShikiTheme: style.activeShikiTheme,
    highlightStreamingCode: style.highlightStreamingCode,
    cleanupTokenizers: style.cleanupTokenizers
  })
}))

describe('useCodeHighlight streaming lifecycle', () => {
  beforeEach(() => {
    style.highlightStreamingCode.mockReset()
    style.cleanupTokenizers.mockReset()
    style.highlightStreamingCode.mockImplementation(async () => ({ lines: [], recall: 0 }))
  })

  it('keeps the callback stable but always highlights the latest streamed lines', async () => {
    const { result, rerender } = renderHook(
      ({ rawLines }) => useCodeHighlight({ rawLines, language: 'ts', callerId: 'caller-1' }),
      { initialProps: { rawLines: ['alpha'] } }
    )
    const originalHighlight = result.current.highlightLines

    rerender({ rawLines: ['alpha', 'beta'] })
    expect(result.current.highlightLines).toBe(originalHighlight)

    await act(async () => {
      await originalHighlight(2)
    })
    expect(style.highlightStreamingCode).toHaveBeenCalledWith('alpha\nbeta', 'ts', 'caller-1')
  })

  it('processes a newer request after an in-flight incremental highlight settles', async () => {
    let releaseFirst: (() => void) | undefined
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    style.highlightStreamingCode
      .mockImplementationOnce(() => first.then(() => ({ lines: [], recall: 0 })))
      .mockImplementationOnce(async () => ({ lines: [], recall: 0 }))

    const { result, rerender } = renderHook(
      ({ rawLines }) => useCodeHighlight({ rawLines, language: 'ts', callerId: 'caller-2' }),
      { initialProps: { rawLines: ['one'] } }
    )
    const highlight = result.current.highlightLines
    const pendingFirst = highlight(1)
    await waitFor(() => expect(style.highlightStreamingCode).toHaveBeenCalledTimes(1))

    rerender({ rawLines: ['one', 'two'] })
    await act(async () => {
      await highlight(2)
      releaseFirst?.()
      await pendingFirst
    })

    expect(style.highlightStreamingCode).toHaveBeenNthCalledWith(1, 'one', 'ts', 'caller-2')
    expect(style.highlightStreamingCode).toHaveBeenNthCalledWith(2, 'one\ntwo', 'ts', 'caller-2')
  })

  it('keeps the newest recall result after an older in-flight chunk settles', async () => {
    let releaseFirst: (() => void) | undefined
    const first = new Promise<{ lines: any[]; recall: number }>((resolve) => {
      releaseFirst = () => resolve({ lines: [[{ content: 'old' }]], recall: -1 })
    })
    style.highlightStreamingCode
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(async () => ({ lines: [[{ content: 'new' }]], recall: -1 }))

    const { result, rerender } = renderHook(
      ({ rawLines }) => useCodeHighlight({ rawLines, language: 'ts', callerId: 'caller-recall' }),
      { initialProps: { rawLines: ['old'] } }
    )
    const highlight = result.current.highlightLines
    const pendingFirst = highlight(1)
    await waitFor(() => expect(style.highlightStreamingCode).toHaveBeenCalledTimes(1))

    rerender({ rawLines: ['new'] })
    await act(async () => {
      await highlight(1)
      releaseFirst?.()
      await pendingFirst
    })

    expect(style.highlightStreamingCode).toHaveBeenNthCalledWith(2, 'new', 'ts', 'caller-recall')
    expect(result.current.tokenLines).toEqual([[{ content: 'new' }]])
  })

  it('tokenizes a post-switch request with the new language and discards the old result', async () => {
    let releaseOld: ((result: { lines: any[]; recall: number }) => void) | undefined
    let releaseNew: ((result: { lines: any[]; recall: number }) => void) | undefined
    const oldHighlight = new Promise<{ lines: any[]; recall: number }>((resolve) => {
      releaseOld = resolve
    })
    const newHighlight = new Promise<{ lines: any[]; recall: number }>((resolve) => {
      releaseNew = resolve
    })
    style.highlightStreamingCode.mockImplementationOnce(() => oldHighlight).mockImplementationOnce(() => newHighlight)

    const { result, rerender } = renderHook(
      ({ rawLines, language }) => useCodeHighlight({ rawLines, language, callerId: 'caller-language' }),
      { initialProps: { rawLines: ['old'], language: 'ts' } }
    )

    const pendingOldCall = result.current.highlightLines(1)
    await waitFor(() => expect(style.highlightStreamingCode).toHaveBeenCalledTimes(1))
    expect(style.highlightStreamingCode).toHaveBeenNthCalledWith(1, 'old', 'ts', 'caller-language')

    rerender({ rawLines: ['new'], language: 'python' })
    await act(async () => {
      await result.current.highlightLines(1)
    })

    await act(async () => {
      releaseOld?.({ lines: [[{ content: 'old-ts-token' }]], recall: -1 })
      await Promise.resolve()
    })
    await waitFor(() => expect(style.highlightStreamingCode).toHaveBeenCalledTimes(2))
    expect(style.highlightStreamingCode).toHaveBeenNthCalledWith(2, 'new', 'python', 'caller-language')
    // The superseded ts result must never be submitted to token state.
    expect(result.current.tokenLines).toEqual([])

    await act(async () => {
      releaseNew?.({ lines: [[{ content: 'python-token' }]], recall: -1 })
      await pendingOldCall
    })
    expect(result.current.tokenLines).toEqual([[{ content: 'python-token' }]])
    expect(JSON.stringify(result.current.tokenLines)).not.toContain('old-ts-token')
  })

  it('releases tokenizer state on unmount', () => {
    const { unmount } = renderHook(() => useCodeHighlight({ rawLines: ['x'], language: 'ts', callerId: 'caller-3' }))
    unmount()
    expect(style.cleanupTokenizers).toHaveBeenCalledWith('caller-3')
  })
})
