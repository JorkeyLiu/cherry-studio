import type { LanguageVarious } from '@renderer/types'
import { normalizeLanguage } from '@shared/config/languages'
import type { Locale } from 'antd/es/locale'

export type AntdLocale = Locale

export const antdLocaleLoaders: Record<LanguageVarious, () => Promise<{ default: AntdLocale }>> = {
  'en-US': () => import('antd/locale/en_US'),
  'zh-CN': () => import('antd/locale/zh_CN'),
  'zh-TW': () => import('antd/locale/zh_TW')
}

export const SUPPORTED_LANGUAGES = Object.keys(antdLocaleLoaders) as LanguageVarious[]

export const antdLocaleCache = new Map<LanguageVarious, AntdLocale>()

export function normalizeAntdLanguage(language: string): LanguageVarious {
  return normalizeLanguage(language)
}

export function getAntdLocaleLoader(language: string): () => Promise<{ default: AntdLocale }> {
  const normalized = normalizeAntdLanguage(language)
  return antdLocaleLoaders[normalized]
}

export async function loadAntdLocale(language: string): Promise<AntdLocale> {
  const normalized = normalizeAntdLanguage(language)
  const cached = antdLocaleCache.get(normalized)
  if (cached) return cached
  const loader = antdLocaleLoaders[normalized]
  const mod = await loader()
  const locale = (mod as { default: AntdLocale }).default ?? (mod as unknown as AntdLocale)
  antdLocaleCache.set(normalized, locale)
  return locale
}

export function clearAntdLocaleCache(): void {
  antdLocaleCache.clear()
}
