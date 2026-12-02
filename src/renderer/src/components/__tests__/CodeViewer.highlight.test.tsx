import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import CodeViewer from '../CodeViewer'

const env = vi.hoisted(() => ({
  highlight: vi.fn(),
  virtualItems: [{ index: 0, key: 0, start: 0, size: 20 }] as any[]
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))
vi.mock('@renderer/context/CodeStyleProvider', () => ({
  useCodeStyle: () => ({
    getShikiPreProperties: async () => ({}),
    isShikiThemeDark: true
  })
}))
vi.mock('@renderer/hooks/useCodeHighlight', () => ({
  // New identity per render: the debounced wrapper must call the latest one.
  useCodeHighlight: () => ({
    tokenLines: [],
    highlightLines: (...args: any[]) => env.highlight(...args),
    resetHighlight: vi.fn()
  })
}))
vi.mock('@renderer/hooks/useSettings', () => ({ useSettings: () => ({ fontSize: 12 }) }))
vi.mock('@renderer/utils', () => ({ uuid: () => 'viewer-id' }))
vi.mock('@renderer/utils/shiki', () => ({ getReactStyleFromToken: () => ({}) }))
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => env.virtualItems.slice(0, count),
    getTotalSize: () => Math.min(count, env.virtualItems.length) * 20,
    measureElement: vi.fn()
  })
}))

describe('CodeViewer highlight debounce lifecycle', () => {
  beforeEach(() => {
    cleanup()
    env.highlight.mockReset()
    env.virtualItems = [
      { index: 0, key: 0, start: 0, size: 20 },
      { index: 1, key: 1, start: 20, size: 20 }
    ]
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('uses one pending timer and highlights the latest streamed input', () => {
    const { rerender } = render(<CodeViewer value="alpha" language="ts" />)
    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="ts" />)
    })
    expect(document.querySelectorAll('[data-index]')).toHaveLength(2)
    expect(env.highlight).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(2)
  })

  it('cancels a stale timer on language change and reschedules once', () => {
    const { rerender } = render(<CodeViewer value="alpha" language="ts" />)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    act(() => {
      rerender(<CodeViewer value={'alpha\nbeta'} language="python" />)
    })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(env.highlight).toHaveBeenCalledTimes(1)
    expect(env.highlight).toHaveBeenCalledWith(2)
  })

  it('cancels the pending highlight timer on unmount', () => {
    const { unmount } = render(<CodeViewer value="alpha" language="ts" />)
    unmount()
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(env.highlight).not.toHaveBeenCalled()
  })
})
