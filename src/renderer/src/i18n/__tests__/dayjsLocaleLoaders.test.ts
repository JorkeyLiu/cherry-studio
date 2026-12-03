import dayjs from 'dayjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearDayjsLocaleCache,
  dayjsLocaleCache,
  dayjsLocaleLoaders,
  getDayjsLocaleCode,
  getDayjsLocaleLoader,
  loadDayjsLocale,
  normalizeDayjsLanguage,
  SUPPORTED_DAYJS_LANGUAGES
} from '../dayjsLocaleLoaders'

describe('dayjsLocaleLoaders - UI language mapping and fallback', () => {
  beforeEach(() => {
    clearDayjsLocaleCache()
    vi.clearAllMocks()
    dayjs.locale('en')
  })

  it('exposes exactly 3 supported LanguageVarious keys', () => {
    expect(SUPPORTED_DAYJS_LANGUAGES).toHaveLength(3)
    const expected = ['zh-CN', 'zh-TW', 'en-US'].sort()
    expect([...SUPPORTED_DAYJS_LANGUAGES].sort()).toEqual(expected)
  })

  it('has a statically analyzable loader per language with exact literal import path', () => {
    const expectedLiteralMap: Record<string, string | null> = {
      'en-US': null,
      'zh-CN': 'dayjs/locale/zh-cn',
      'zh-TW': 'dayjs/locale/zh-tw'
    }
    for (const lang of SUPPORTED_DAYJS_LANGUAGES) {
      const loader = dayjsLocaleLoaders[lang]
      expect(loader).toBeDefined()
      expect(typeof loader).toBe('function')
      const source = loader.toString()
      const expected = expectedLiteralMap[lang]
      if (expected === null) {
        // en-US must be a synchronous Promise.resolve with no dynamic import
        expect(source).toContain('Promise')
        expect(source).not.toContain('dayjs/locale')
      } else {
        // Vite transforms import() to __vite_ssr_dynamic_import__ but literal path must survive
        expect(source).toMatch(/import|__vite_ssr_dynamic_import__/)
        expect(source).toContain(expected)
        // guard against generic/template or variable import: literal must appear quoted
        expect(source).toMatch(new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        for (const other of SUPPORTED_DAYJS_LANGUAGES) {
          const otherPath = expectedLiteralMap[other]
          if (!otherPath || other === lang) continue
          expect(source).not.toContain(otherPath)
        }
      }
    }
  })

  it('every supported language loader is distinct and English fallback uses en-US resolver', async () => {
    const enLoader = dayjsLocaleLoaders['en-US']
    const sources = new Set<string>()
    for (const lang of SUPPORTED_DAYJS_LANGUAGES) {
      const src = dayjsLocaleLoaders[lang].toString()
      expect(sources.has(src)).toBe(false)
      sources.add(src)
    }
    expect(sources.size).toBe(3)
    // fallback for unknown must be en-US loader (no new path introduced)
    expect(getDayjsLocaleLoader('xx-YY' as any).toString()).toBe(enLoader.toString())
    expect(getDayjsLocaleLoader('__proto__' as any).toString()).toBe(enLoader.toString())
  })

  it('normalize maps known languages identity and unknown to en-US fallback', () => {
    for (const lang of SUPPORTED_DAYJS_LANGUAGES) {
      expect(normalizeDayjsLanguage(lang)).toBe(lang)
    }
    expect(normalizeDayjsLanguage('xx-YY' as any)).toBe('en-US')
    expect(normalizeDayjsLanguage('' as any)).toBe('en-US')
    expect(normalizeDayjsLanguage('en-GB' as any)).toBe('en-US')
    expect(normalizeDayjsLanguage('en' as any)).toBe('en-US')
  })

  it('normalize falls back to en-US for retired UI languages', () => {
    for (const retired of ['de-DE', 'el-GR', 'es-ES', 'fr-FR', 'ja-JP', 'pt-PT', 'ro-RO', 'ru-RU', 'vi-VN']) {
      expect(normalizeDayjsLanguage(retired)).toBe('en-US')
    }
  })

  it('normalize falls back for inherited prototype-chain names (own-key safe)', () => {
    const inheritedNames = ['toString', 'hasOwnProperty', 'valueOf', '__proto__', 'constructor', 'toLocaleString']
    for (const name of inheritedNames) {
      expect(normalizeDayjsLanguage(name as any)).toBe('en-US')
    }
    expect(normalizeDayjsLanguage('__proto__' as any)).toBe('en-US')
    expect(normalizeDayjsLanguage('constructor' as any)).toBe('en-US')
  })

  it('getDayjsLocaleLoader returns en-US loader for unknown and inherited language', () => {
    const enLoader = dayjsLocaleLoaders['en-US']
    expect(getDayjsLocaleLoader('unknown' as any)).toBe(enLoader)
    expect(getDayjsLocaleLoader('de-DE' as any)).toBe(enLoader)
    expect(getDayjsLocaleLoader('zh-CN')).toBe(dayjsLocaleLoaders['zh-CN'])
    expect(getDayjsLocaleLoader('en-US')).toBe(enLoader)
    expect(getDayjsLocaleLoader('toString' as any)).toBe(enLoader)
    expect(getDayjsLocaleLoader('__proto__' as any)).toBe(enLoader)
  })

  it('getDayjsLocaleCode maps correctly and fallback to en', () => {
    expect(getDayjsLocaleCode('en-US')).toBe('en')
    expect(getDayjsLocaleCode('zh-CN')).toBe('zh-cn')
    expect(getDayjsLocaleCode('zh-TW')).toBe('zh-tw')
    expect(getDayjsLocaleCode('ja-JP' as any)).toBe('en')
    expect(getDayjsLocaleCode('unknown' as any)).toBe('en')
    expect(getDayjsLocaleCode('toString' as any)).toBe('en')
  })

  it.each(SUPPORTED_DAYJS_LANGUAGES)('loader for %s resolves and can be applied to dayjs', async (lang) => {
    await dayjsLocaleLoaders[lang]()
    const code = getDayjsLocaleCode(lang)
    dayjs.locale(code)
    expect(dayjs.locale()).toBe(code)
  })

  it('loadDayjsLocale caches and returns locale code', async () => {
    const code1 = await loadDayjsLocale('zh-CN')
    expect(code1).toBe('zh-cn')
    expect(dayjsLocaleCache.has('zh-CN' as any)).toBe(true)
    const code2 = await loadDayjsLocale('zh-CN')
    expect(code2).toBe('zh-cn')
  })

  it('loadDayjsLocale fallback uses en-US for unknown and caches en-US', async () => {
    const result = await loadDayjsLocale('xx-YY' as any)
    expect(result).toBe('en')
    expect(dayjsLocaleCache.has('en-US' as any)).toBe(true)
  })

  it('loadDayjsLocale fallback for retired language uses en-US and does not pollute cache', async () => {
    const result = await loadDayjsLocale('fr-FR' as any)
    expect(result).toBe('en')
    expect(dayjsLocaleCache.has('fr-FR' as any)).toBe(false)
    expect(dayjsLocaleCache.has('en-US' as any)).toBe(true)
  })

  it('loadDayjsLocale fallback for inherited names uses en-US and does not pollute cache', async () => {
    const result = await loadDayjsLocale('toString' as any)
    expect(result).toBe('en')
    expect(dayjsLocaleCache.has('en-US' as any)).toBe(true)
    expect(dayjsLocaleCache.has('toString' as any)).toBe(false)
    expect(dayjsLocaleCache.has('__proto__' as any)).toBe(false)
    const result2 = await loadDayjsLocale('__proto__' as any)
    expect(result2).toBe('en')
  })

  it('clearDayjsLocaleCache empties cache', async () => {
    await loadDayjsLocale('zh-TW')
    expect(dayjsLocaleCache.size).toBeGreaterThan(0)
    clearDayjsLocaleCache()
    expect(dayjsLocaleCache.size).toBe(0)
  })

  it('representative Day.js locale behavior: zh-CN formats month in Chinese', async () => {
    await loadDayjsLocale('zh-CN')
    dayjs.locale('zh-cn')
    const formatted = dayjs('2024-01-15').format('MMMM')
    expect(formatted).toContain('一月')
    dayjs.locale('en')
    const enFormatted = dayjs('2024-01-15').format('MMMM')
    expect(enFormatted).toBe('January')
  })

  it('representative Day.js locale behavior: zh-TW loads and sets zh-tw', async () => {
    await loadDayjsLocale('zh-TW')
    dayjs.locale('zh-tw')
    expect(dayjs.locale()).toBe('zh-tw')
    dayjs.locale('en')
  })
})
