import { act, render, screen, waitFor } from '@testing-library/react'
import dayjs from 'dayjs'
import { useTranslation } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearDayjsLocaleCache, dayjsLocaleCache, dayjsLocaleLoaders } from '../dayjsLocaleLoaders'
import i18n from '../index'
import { clearTranslationCache, translationCache, translationLoaders } from '../translationLoaders'

// Hoisted mocks for logger and deferred
const { mockLoggerError } = vi.hoisted(() => {
  return { mockLoggerError: vi.fn() }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: mockLoggerError,
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn(),
      silly: vi.fn()
    })
  }
}))

const mockTranslationData: Record<string, Record<string, unknown>> = {
  'en-US': { testKey: 'en-Value', 'chat.default.name': 'Default Assistant' },
  'zh-CN': { testKey: 'zh-Value', 'chat.default.name': '默认助手' },
  'zh-TW': { testKey: 'zhTW-Value' }
}

type Deferred = { promise: Promise<any>; resolve: (v: any) => void; reject: (e: any) => void }
const translationDeferredMap = new Map<string, Deferred>()
const dayjsDeferredMap = new Map<string, Deferred>()

// Store original loaders
const originalTranslationLoaders: Record<string, () => Promise<any>> = { ...translationLoaders }
const originalDayjsLoaders: Record<string, () => Promise<any>> = { ...dayjsLocaleLoaders }

function createTranslationDeferred(lang: string) {
  let resolve!: (v: any) => void
  let reject!: (e: any) => void
  const promise = new Promise<any>((res, rej) => {
    resolve = (val) => res({ default: val })
    reject = rej
  })
  return { promise, resolve: (data?: any) => resolve(data ?? mockTranslationData[lang] ?? { testKey: lang }), reject }
}

function createDayjsDeferred() {
  let resolve!: (v: any) => void
  let reject!: (e: any) => void
  const promise = new Promise<any>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve: () => resolve({}), reject }
}

function I18nConsumer({ testKey = 'testKey' }: { testKey?: string }) {
  const { t } = useTranslation()
  return <div data-testid="t-output">{t(testKey)}</div>
}

describe('i18n - S7.4 on-demand translation and Day.js locale', () => {
  beforeEach(async () => {
    mockLoggerError.mockClear()
    clearTranslationCache()
    clearDayjsLocaleCache()
    translationDeferredMap.clear()
    dayjsDeferredMap.clear()
    dayjs.locale('en')
    // restore loaders to deferred-aware wrappers
    for (const lang of Object.keys(originalTranslationLoaders)) {
      // @ts-ignore
      translationLoaders[lang as any] = () => {
        const d = translationDeferredMap.get(lang)
        if (d) return d.promise
        // return mock data immediately if not deferred, via resolved promise
        return Promise.resolve({ default: mockTranslationData[lang] ?? { testKey: lang } })
      }
    }
    for (const lang of Object.keys(originalDayjsLoaders)) {
      // @ts-ignore
      dayjsLocaleLoaders[lang as any] = () => {
        const d = dayjsDeferredMap.get(lang)
        if (d) return d.promise.then(() => originalDayjsLoaders[lang]())
        return originalDayjsLoaders[lang]()
      }
    }
    // reset i18n state: remove bundles, set language to en-US with mock data
    // ensure en-US bundle exists so initial state deterministic
    for (const lng of Object.keys(mockTranslationData)) {
      if (i18n.hasResourceBundle(lng, 'translation')) {
        i18n.removeResourceBundle(lng, 'translation')
      }
    }
    translationCache.set('en-US' as any, mockTranslationData['en-US'])
    i18n.addResourceBundle('en-US', 'translation', mockTranslationData['en-US'], true, true)
    await i18n.changeLanguage('en-US')
    dayjs.locale('en')
    // clear again to test loading via deferred
    i18n.removeResourceBundle('en-US', 'translation')
    translationCache.delete('en-US' as any)
    dayjsLocaleCache.delete('en-US' as any)
    // Re-add en-US for baseline but via cache so next change can be deferred
    // Actually we want baseline en-US loaded synchronously for tests that need previous
    translationCache.set('en-US' as any, mockTranslationData['en-US'])
    i18n.addResourceBundle('en-US', 'translation', mockTranslationData['en-US'], true, true)
    await i18n.changeLanguage('en-US')
  })

  afterEach(() => {
    // restore original loaders
    for (const lang of Object.keys(originalTranslationLoaders)) {
      // @ts-ignore
      translationLoaders[lang as any] = originalTranslationLoaders[lang]
    }
    for (const lang of Object.keys(originalDayjsLoaders)) {
      // @ts-ignore
      dayjsLocaleLoaders[lang as any] = originalDayjsLoaders[lang]
    }
    clearTranslationCache()
    clearDayjsLocaleCache()
    translationDeferredMap.clear()
    dayjsDeferredMap.clear()
  })

  it('renders children immediately while translation loading (no blank)', async () => {
    const d = createTranslationDeferred('en-US')
    translationDeferredMap.set('en-US', d)
    // remove cache so load will pending
    translationCache.delete('en-US' as any)
    i18n.removeResourceBundle('en-US', 'translation')
    // start change but not yet resolved
    const promise = i18n.changeLanguage('en-US')
    render(<I18nConsumer />)
    expect(screen.getByTestId('t-output')).toBeInTheDocument()
    // while pending, t should fallback to key or previous (en-US not yet loaded, so key)
    // but UI not blank - element exists
    await act(async () => {
      d.resolve(mockTranslationData['en-US'])
      await d.promise
      await promise
    })
    await waitFor(() => expect(i18n.language).toBe('en-US'))
    expect(screen.getByTestId('t-output')).toBeInTheDocument()
  })

  it('runtime switch retains prior locale until new resolves (no flicker)', async () => {
    // baseline en-US already loaded
    expect(i18n.language).toBe('en-US')
    expect(i18n.t('testKey')).toBe('en-Value')
    const dDe = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', dDe)
    const dDayjsDe = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', dDayjsDe)
    const promise = i18n.changeLanguage('zh-TW')
    // while pending, language should still be en-US and translation still en
    expect(i18n.language).toBe('en-US')
    expect(i18n.t('testKey')).toBe('en-Value')
    expect(dayjs.locale()).toBe('en')
    await act(async () => {
      dDe.resolve(mockTranslationData['zh-TW'])
      await dDe.promise
      dDayjsDe.resolve()
      await dDayjsDe.promise
      await promise
    })
    await waitFor(() => expect(i18n.language).toBe('zh-TW'))
    expect(i18n.t('testKey')).toBe('zhTW-Value')
    expect(dayjs.locale()).toBe('zh-tw')
  })

  it('stale prior request must not overwrite newer language (race safety)', async () => {
    const dSlow = createTranslationDeferred('zh-CN')
    translationDeferredMap.set('zh-CN', dSlow)
    const dSlowDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-CN', dSlowDayjs)
    const dFast = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', dFast)
    const dFastDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', dFastDayjs)

    const pSlow = i18n.changeLanguage('zh-CN')
    const pFast = i18n.changeLanguage('zh-TW')

    await act(async () => {
      dFast.resolve(mockTranslationData['zh-TW'])
      await dFast.promise
      dFastDayjs.resolve()
      await dFastDayjs.promise
      await pFast
    })
    await waitFor(() => expect(i18n.language).toBe('zh-TW'))
    expect(i18n.t('testKey')).toBe('zhTW-Value')
    expect(dayjs.locale()).toBe('zh-tw')

    await act(async () => {
      dSlow.resolve(mockTranslationData['zh-CN'])
      await dSlow.promise
      dSlowDayjs.resolve()
      await dSlowDayjs.promise
      try {
        await pSlow
      } catch {}
      await new Promise((r) => setTimeout(r, 10))
    })
    // stale slow should not overwrite fast
    expect(i18n.language).toBe('zh-TW')
    expect(i18n.t('testKey')).toBe('zhTW-Value')
    expect(dayjs.locale()).toBe('zh-tw')
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('on load failure keeps prior locale, logs via loggerService, remains usable', async () => {
    expect(i18n.language).toBe('en-US')
    const dFail = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', dFail)
    const failDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', failDayjs)

    const promise = i18n.changeLanguage('zh-TW')
    // still en before failure
    expect(i18n.language).toBe('en-US')
    await act(async () => {
      dFail.reject(new Error('network chunk failed'))
      try {
        await dFail.promise
      } catch {}
      failDayjs.resolve()
      await failDayjs.promise
      await promise
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(i18n.language).toBe('en-US')
    expect(i18n.t('testKey')).toBe('en-Value')
    expect(dayjs.locale()).toBe('en')
    expect(mockLoggerError).toHaveBeenCalledTimes(1)
    expect(mockLoggerError.mock.calls[0][0]).toMatch(/Failed to load i18n translation/)
    expect(translationCache.has('zh-TW' as any)).toBe(false)
    render(<I18nConsumer />)
    expect(screen.getByTestId('t-output')).toBeInTheDocument()
  })

  it('stale rejection after newer success is suppressed (no log)', async () => {
    const dSlow = createTranslationDeferred('zh-CN')
    translationDeferredMap.set('zh-CN', dSlow)
    const dSlowDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-CN', dSlowDayjs)
    const dFast = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', dFast)
    const dFastDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', dFastDayjs)

    const pSlow = i18n.changeLanguage('zh-CN')
    const pFast = i18n.changeLanguage('zh-TW')

    await act(async () => {
      dFast.resolve(mockTranslationData['zh-TW'])
      await dFast.promise
      dFastDayjs.resolve()
      await dFastDayjs.promise
      await pFast
    })
    await waitFor(() => expect(i18n.language).toBe('zh-TW'))
    mockLoggerError.mockClear()
    await act(async () => {
      dSlow.reject(new Error('slow fail after fast success'))
      try {
        await dSlow.promise
      } catch {}
      dSlowDayjs.resolve()
      await dSlowDayjs.promise
      try {
        await pSlow
      } catch {}
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(i18n.language).toBe('zh-TW')
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('fallback for unknown language maps to en-US', async () => {
    const d = createTranslationDeferred('en-US')
    translationDeferredMap.set('en-US', d)
    // remove en-US cache to force load
    translationCache.delete('en-US' as any)
    i18n.removeResourceBundle('en-US', 'translation')
    const promise = i18n.changeLanguage('unknown-lang' as any)
    await act(async () => {
      d.resolve(mockTranslationData['en-US'])
      await d.promise
      await promise
    })
    await waitFor(() => expect(i18n.language).toBe('en-US'))
    expect(i18n.t('testKey')).toBe('en-Value')
    expect(translationCache.has('en-US' as any)).toBe(true)
    expect(translationCache.has('unknown-lang' as any)).toBe(false)
  })

  it('uses cache synchronously to avoid flash when already cached', async () => {
    // pre-cache zh-TW
    translationCache.set('zh-TW' as any, mockTranslationData['zh-TW'])
    i18n.addResourceBundle('zh-TW', 'translation', mockTranslationData['zh-TW'], true, true)
    dayjsLocaleCache.add('zh-TW' as any)
    await i18n.changeLanguage('zh-TW')
    expect(i18n.language).toBe('zh-TW')
    // now switch to cached language - should be synchronous (no pending)
    const before = i18n.language
    await i18n.changeLanguage('zh-TW')
    expect(i18n.language).toBe(before)
  })

  it('does not call console.error on failure (uses loggerService)', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dFail = createTranslationDeferred('zh-CN')
    translationDeferredMap.set('zh-CN', dFail)
    const p = i18n.changeLanguage('zh-CN')
    await act(async () => {
      dFail.reject(new Error('chunk 404'))
      try {
        await dFail.promise
      } catch {}
      await p
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(mockLoggerError).toHaveBeenCalled()
    expect(consoleSpy).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })

  it('dayjs locale preserves previous until new resolves (no blank)', async () => {
    expect(dayjs.locale()).toBe('en')
    const dDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', dDayjs)
    const dTrans = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', dTrans)
    const p = i18n.changeLanguage('zh-TW')
    expect(dayjs.locale()).toBe('en')
    await act(async () => {
      dTrans.resolve(mockTranslationData['zh-TW'])
      await dTrans.promise
      // dayjs still en until its deferred resolves
      expect(dayjs.locale()).toBe('en')
      dDayjs.resolve()
      await dDayjs.promise
      await p
    })
    await waitFor(() => expect(dayjs.locale()).toBe('zh-tw'))
  })

  it('unmount invalidates pending translation resolve (no state update, no log)', async () => {
    const d = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', d)
    const dDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', dDayjs)
    // simulate component mount that triggers language change then unmount before resolve
    // we use bump to invalidate
    const p = i18n.changeLanguage('zh-TW')
    // bump requestId to simulate unmount / newer request that invalidates
    const { __i18nTestUtils } = await import('../index')
    __i18nTestUtils.bumpTranslationRequestId()
    await act(async () => {
      d.resolve(mockTranslationData['zh-TW'])
      await d.promise
      dDayjs.resolve()
      await dDayjs.promise
      try {
        await p
      } catch {}
      await new Promise((r) => setTimeout(r, 10))
    })
    // should remain en-US, not zh-TW, and no error log
    expect(i18n.language).toBe('en-US')
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('unmount invalidates pending dayjs rejection (no log)', async () => {
    const { setDayjsLocale, __i18nTestUtils } = await import('../index')
    const d = createDayjsDeferred()
    dayjsDeferredMap.set('zh-CN', d)
    // trigger setDayjsLocale which uses dayjsRequestId
    setDayjsLocale('zh-CN')
    __i18nTestUtils.bumpDayjsRequestId()
    await act(async () => {
      d.reject(new Error('fail after unmount'))
      try {
        await d.promise
      } catch {}
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(dayjs.locale()).toBe('en')
    expect(mockLoggerError).not.toHaveBeenCalled()
    expect(dayjsLocaleCache.has('zh-CN' as any)).toBe(false)
  })

  it('translation success + Day.js failure leaves both at previous successful locale and logs Day.js failure (atomic)', async () => {
    expect(i18n.language).toBe('en-US')
    expect(dayjs.locale()).toBe('en')
    const { __i18nTestUtils } = await import('../index')
    expect(__i18nTestUtils.lastSuccessfulTranslationLanguage).toBe('en-US')
    // set lastSuccessfulDayjs to en-US via baseline change
    // zh-TW translation will succeed, Day.js loader will reject
    const dTrans = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', dTrans)
    const dDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', dDayjs)

    const promise = i18n.changeLanguage('zh-TW')
    // while pending, both remain at previous
    expect(i18n.language).toBe('en-US')
    expect(dayjs.locale()).toBe('en')

    await act(async () => {
      dTrans.resolve(mockTranslationData['zh-TW'])
      await dTrans.promise
      dDayjs.reject(new Error('dayjs chunk failed'))
      try {
        await dDayjs.promise
      } catch {}
      await promise
      await new Promise((r) => setTimeout(r, 10))
    })

    // Atomic: translation must not advance, Day.js must not advance
    expect(i18n.language).toBe('en-US')
    expect(i18n.t('testKey')).toBe('en-Value')
    expect(dayjs.locale()).toBe('en')
    expect(mockLoggerError).toHaveBeenCalledTimes(1)
    expect(mockLoggerError.mock.calls[0][0]).toMatch(/Failed to load Day\.js locale/)
    expect(mockLoggerError.mock.calls[0][1]).toBeInstanceOf(Error)
    // translation bundle must not be activated even though loadTranslation cached data
    expect(i18n.hasResourceBundle('zh-TW', 'translation')).toBe(false)
    expect(__i18nTestUtils.lastSuccessfulTranslationLanguage).toBe('en-US')
    expect(__i18nTestUtils.lastSuccessfulDayjsLanguage).toBe('en-US')
    expect(dayjsLocaleCache.has('zh-TW' as any)).toBe(false)

    // Recovery: subsequent successful switch must still work
    mockLoggerError.mockClear()
    const dTrans2 = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', dTrans2)
    const dDayjs2 = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', dDayjs2)
    const p2 = i18n.changeLanguage('zh-TW')
    await act(async () => {
      dTrans2.resolve(mockTranslationData['zh-TW'])
      await dTrans2.promise
      dDayjs2.resolve()
      await dDayjs2.promise
      await p2
    })
    await waitFor(() => expect(i18n.language).toBe('zh-TW'))
    expect(i18n.t('testKey')).toBe('zhTW-Value')
    expect(dayjs.locale()).toBe('zh-tw')
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('Day.js loader failure for cached translation still preserves previous Day.js locale', async () => {
    // Pre-cache translation for zh-TW but not Day.js
    translationCache.set('zh-TW' as any, mockTranslationData['zh-TW'])
    i18n.addResourceBundle('zh-TW', 'translation', mockTranslationData['zh-TW'], true, true)
    // Ensure zh-TW Day.js not cached
    dayjsLocaleCache.delete('zh-TW' as any)
    // But we remove bundle to force load path through cache? Actually loadTranslation will return cached immediately
    // To force Day.js failure path, we need to delete cache and use deferred
    translationCache.delete('zh-TW' as any)
    i18n.removeResourceBundle('zh-TW', 'translation')
    const dTrans = createTranslationDeferred('zh-TW')
    translationDeferredMap.set('zh-TW', dTrans)
    const dDayjs = createDayjsDeferred()
    dayjsDeferredMap.set('zh-TW', dDayjs)
    const p = i18n.changeLanguage('zh-TW')
    await act(async () => {
      dTrans.resolve(mockTranslationData['zh-TW'])
      await dTrans.promise
      dDayjs.reject(new Error('dayjs fr failed'))
      try {
        await dDayjs.promise
      } catch {}
      await p
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(i18n.language).toBe('en-US')
    expect(dayjs.locale()).toBe('en')
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.stringMatching(/Failed to load Day\.js locale/),
      expect.any(Error),
      expect.objectContaining({ language: 'zh-TW' })
    )
  })
})
