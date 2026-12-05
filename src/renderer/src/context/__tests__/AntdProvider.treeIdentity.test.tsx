import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Real-structure regression: the antd ConfigProvider is NOT mocked here, so
 * these tests observe the actual wrapper tree antd builds. They assert that an
 * asynchronously loaded locale is a VALUE update only: the child instance keeps
 * its identity and its internal state (no unmount/remount of the app below).
 */
const { mockLanguageState, deferredMap, localeMocks, probeState } = vi.hoisted(() => {
  const mockLanguageState = { language: 'en-US' as string }
  const localeMocks: Record<string, any> = {
    'zh-CN': { locale: 'zh-cn', mock: 'zhCN' },
    'zh-TW': { locale: 'zh-tw', mock: 'zhTW' },
    'en-US': { locale: 'en', mock: 'enUS' }
  }
  type Deferred = { promise: Promise<any>; resolve: (v: any) => void; reject: (e: any) => void }
  const deferredMap = new Map<string, Deferred>()
  const probeState = { nextInstance: 0, mounts: 0, cleanups: 0 }
  return { mockLanguageState, deferredMap, localeMocks, probeState }
})

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({
    language: mockLanguageState.language
  })
}))

vi.mock('../ThemeProvider', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn(),
      silly: vi.fn()
    })
  }
}))

vi.mock('../antdLocaleLoaders', async () => {
  const actual: any = await vi.importActual('../antdLocaleLoaders')
  const loaders: Record<string, () => Promise<any>> = {}
  for (const lang of Object.keys(localeMocks)) {
    loaders[lang] = () => {
      const deferred = deferredMap.get(lang)
      if (deferred) return deferred.promise
      return actual.antdLocaleLoaders[lang]()
    }
  }
  return {
    ...actual,
    antdLocaleLoaders: loaders,
    antdLocaleCache: actual.antdLocaleCache,
    normalizeAntdLanguage: actual.normalizeAntdLanguage,
    clearAntdLocaleCache: actual.clearAntdLocaleCache
  }
})

function createDeferred(localeKey: string) {
  let resolve!: (v: any) => void
  let reject!: (e: any) => void
  const promise = new Promise<any>((res, rej) => {
    resolve = () => res({ default: localeMocks[localeKey] })
    reject = rej
  })
  return { promise, resolve, reject }
}

import { antdLocaleCache, clearAntdLocaleCache, normalizeAntdLanguage } from '../antdLocaleLoaders'
import AntdProvider from '../AntdProvider'

/**
 * Child instance probe: a fresh mount allocates a new instance id and resets
 * `draft`; a preserved instance keeps both. The mount/cleanup effect counts the
 * real lifecycle, never a mirrored implementation of the provider.
 */
function Probe({ testId }: { testId: string }) {
  const [instanceId] = useState(() => ++probeState.nextInstance)
  const [draft, setDraft] = useState('initial')
  useEffect(() => {
    probeState.mounts += 1
    return () => {
      probeState.cleanups += 1
    }
  }, [])
  return (
    <div data-testid={testId} data-instance={instanceId}>
      <span data-testid={`${testId}-state`}>{draft}</span>
      <button type="button" onClick={() => setDraft('edited')}>
        edit
      </button>
    </div>
  )
}

const expectSingleInstance = (testId: string, before: string | null) => {
  expect(screen.getByTestId(testId)).toHaveAttribute('data-instance', before)
  expect(screen.getByTestId(`${testId}-state`)).toHaveTextContent('edited')
  expect(probeState.mounts).toBe(1)
  expect(probeState.cleanups).toBe(0)
}

describe('AntdProvider - real ConfigProvider tree identity', () => {
  beforeEach(() => {
    clearAntdLocaleCache()
    deferredMap.clear()
    probeState.nextInstance = 0
    probeState.mounts = 0
    probeState.cleanups = 0
    mockLanguageState.language = 'en-US'
    document.body.innerHTML = ''
  })

  it('async locale resolution updates the existing conversation in place (no remount, state kept)', async () => {
    const d = createDeferred('en-US')
    deferredMap.set('en-US', d)
    render(
      <AntdProvider>
        <Probe testId="existing" />
      </AntdProvider>
    )
    fireEvent.click(screen.getByText('edit'))
    expect(screen.getByTestId('existing-state')).toHaveTextContent('edited')
    const before = screen.getByTestId('existing').getAttribute('data-instance')

    await act(async () => {
      d.resolve(localeMocks['en-US'])
      await d.promise
    })

    await waitFor(() => expect(screen.getByTestId('existing-state')).toHaveTextContent('edited'))
    expectSingleInstance('existing', before)
  })

  it('empty conversation stays usable across the async locale resolution', async () => {
    const d = createDeferred('en-US')
    deferredMap.set('en-US', d)
    render(
      <AntdProvider>
        <div data-testid="empty-conversation">
          <Probe testId="empty-probe" />
          <span data-testid="empty-placeholder">no messages</span>
        </div>
      </AntdProvider>
    )
    fireEvent.click(screen.getByText('edit'))
    const before = screen.getByTestId('empty-probe').getAttribute('data-instance')

    await act(async () => {
      d.resolve(localeMocks['en-US'])
      await d.promise
    })

    await waitFor(() => expect(screen.getByTestId('empty-placeholder')).toBeInTheDocument())
    expectSingleInstance('empty-probe', before)
  })

  it('language switch loads the new locale as a value update (no remount, state kept)', async () => {
    antdLocaleCache.set(normalizeAntdLanguage('en-US'), localeMocks['en-US'])
    const { rerender } = render(
      <AntdProvider>
        <Probe testId="switch" />
      </AntdProvider>
    )
    fireEvent.click(screen.getByText('edit'))
    const before = screen.getByTestId('switch').getAttribute('data-instance')

    const d = createDeferred('zh-CN')
    deferredMap.set('zh-CN', d)
    mockLanguageState.language = 'zh-CN'
    rerender(
      <AntdProvider>
        <Probe testId="switch" />
      </AntdProvider>
    )
    await act(async () => {
      d.resolve(localeMocks['zh-CN'])
      await d.promise
    })

    await waitFor(() => expect(screen.getByTestId('switch-state')).toHaveTextContent('edited'))
    expectSingleInstance('switch', before)
  })
})
