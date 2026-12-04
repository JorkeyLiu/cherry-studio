import { act, renderHook, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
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
    style.activeShikiTheme = 'dark'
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
  it('restores a dropped target from the caller effect that follows a theme boundary', async () => {
    style.highlightStreamingCode.mockImplementation(async (content: string) => ({
      lines: content.split('\n').map((text) => [{ content: text }]),
      recall: -1
    }))

    // The real caller (CodeViewer) requests the visible target from an effect
    // registered after this hook's own effects, i.e. inside the same commit.
    const useHarness = ({ rawLines, visibleTarget }: { rawLines: string[]; visibleTarget?: number }) => {
      const api = useCodeHighlight({ rawLines, language: 'ts', callerId: 'caller-theme' })
      const highlightLines = api.highlightLines
      useEffect(() => {
        if (visibleTarget !== undefined) void highlightLines(visibleTarget)
      }, [highlightLines, visibleTarget])
      return api
    }

    type HarnessProps = { rawLines: string[]; visibleTarget?: number }
    const { result, rerender } = renderHook<ReturnType<typeof useHarness>, HarnessProps>(
      (props: HarnessProps) => useHarness(props),
      { initialProps: { rawLines: ['a', 'b', 'c'] } }
    )

    await act(async () => {
      await result.current.highlightLines(3)
    })
    expect(result.current.tokenLines).toHaveLength(3)
    expect(style.highlightStreamingCode).toHaveBeenCalledTimes(1)

    style.activeShikiTheme = 'material-theme-darker'
    await act(async () => {
      // Smaller visible target than the pre-boundary tokens: the dropped token
      // state must not swallow the restore request.
      rerender({ rawLines: ['a', 'b', 'c'], visibleTarget: 2 })
    })

    expect(style.cleanupTokenizers).toHaveBeenCalledWith('caller-theme')
    expect(style.highlightStreamingCode).toHaveBeenCalledTimes(2)
    expect(style.highlightStreamingCode).toHaveBeenNthCalledWith(2, 'a\nb', 'ts', 'caller-theme')
    expect(result.current.tokenLines).toEqual([[{ content: 'a' }], [{ content: 'b' }]])
  })

  it('does not re-tokenize an already committed target inside one generation', async () => {
    style.highlightStreamingCode.mockImplementation(async () => ({ lines: [[{ content: 'token' }]], recall: -1 }))
    const { result, rerender } = renderHook(
      ({ rawLines }) => useCodeHighlight({ rawLines, language: 'ts', callerId: 'caller-dedupe' }),
      { initialProps: { rawLines: ['alpha'] } }
    )

    await act(async () => {
      await result.current.highlightLines(1)
    })
    expect(style.highlightStreamingCode).toHaveBeenCalledTimes(1)

    // The stream deadline and the scroll window may both ask for a target that
    // was already committed in this generation.
    await act(async () => {
      await result.current.highlightLines(1)
    })
    expect(style.highlightStreamingCode).toHaveBeenCalledTimes(1)

    rerender({ rawLines: ['alpha', 'beta'] })
    await act(async () => {
      await result.current.highlightLines(1)
      await result.current.highlightLines(2)
    })
    expect(style.highlightStreamingCode).toHaveBeenCalledTimes(2)
    expect(style.highlightStreamingCode).toHaveBeenNthCalledWith(2, 'alpha\nbeta', 'ts', 'caller-dedupe')
  })
  it('re-tokenizes A -> B -> A when the stale A request settles last', async () => {
    // Controllable async stand-in for the real streaming service: it keeps a
    // per-caller cache keyed by content, writes it when a request settles, and
    // answers a cached content with no tokens at all.
    let codeCache: string | null = null
    const pending: Array<(tokens: string[]) => void> = []
    style.highlightStreamingCode.mockImplementation((content: string) => {
      if (codeCache === content) return Promise.resolve({ lines: [], recall: 0 })
      return new Promise((resolve) => {
        pending.push((tokens) => {
          codeCache = content
          resolve({ lines: tokens.map((token) => [{ content: token }]), recall: -1 })
        })
      })
    })
    style.cleanupTokenizers.mockImplementation(() => {
      codeCache = null
    })

    const { result, rerender } = renderHook(
      ({ rawLines }) => useCodeHighlight({ rawLines, language: 'ts', callerId: 'caller-aba' }),
      { initialProps: { rawLines: ['alpha'] } }
    )

    const pendingA = result.current.highlightLines(1)
    await waitFor(() => expect(style.highlightStreamingCode).toHaveBeenCalledTimes(1))

    style.activeShikiTheme = 'material-theme-darker'
    act(() => {
      rerender({ rawLines: ['alpha'] })
    })
    style.activeShikiTheme = 'dark'
    act(() => {
      rerender({ rawLines: ['alpha'] })
    })

    // Back on A with the same code and the same target.
    const pendingA2 = result.current.highlightLines(1)

    await act(async () => {
      pending[0](['stale-a'])
      // The first call settles only after the drained request settles too.
      await Promise.resolve()
    })

    // The stale A side effect must be gone before the newest A request runs: the
    // service has to start a real request instead of answering from the cache.
    await waitFor(() => expect(style.highlightStreamingCode).toHaveBeenCalledTimes(2))
    expect(style.highlightStreamingCode).toHaveBeenNthCalledWith(2, 'alpha', 'ts', 'caller-aba')
    expect(pending).toHaveLength(2)

    await act(async () => {
      pending[1](['fresh-a'])
      await Promise.all([pendingA, pendingA2])
    })
    expect(result.current.tokenLines).toEqual([[{ content: 'fresh-a' }]])
    expect(JSON.stringify(result.current.tokenLines)).not.toContain('stale-a')
  })
})
