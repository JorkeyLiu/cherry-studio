import type { LanguageVarious } from '@renderer/types'
import { normalizeLanguage } from '@shared/config/languages'

export const dayjsLocaleMap: Record<LanguageVarious, string> = {
  'en-US': 'en',
  'zh-CN': 'zh-cn',
  'zh-TW': 'zh-tw'
}

export const dayjsLocaleLoaders: Record<LanguageVarious, () => Promise<unknown>> = {
  'en-US': () => Promise.resolve(),
  'zh-CN': () => import('dayjs/locale/zh-cn'),
  'zh-TW': () => import('dayjs/locale/zh-tw')
}

export const SUPPORTED_DAYJS_LANGUAGES = Object.keys(dayjsLocaleLoaders) as LanguageVarious[]

export const dayjsLocaleCache = new Set<LanguageVarious>()

export function normalizeDayjsLanguage(language: string): LanguageVarious {
  return normalizeLanguage(language)
}

export function getDayjsLocaleLoader(language: string): () => Promise<unknown> {
  const normalized = normalizeDayjsLanguage(language)
  return dayjsLocaleLoaders[normalized]
}

export function getDayjsLocaleCode(language: string): string {
  const normalized = normalizeDayjsLanguage(language)
  return dayjsLocaleMap[normalized] || 'en'
}

export async function loadDayjsLocale(language: string): Promise<string> {
  const normalized = normalizeDayjsLanguage(language)
  if (dayjsLocaleCache.has(normalized)) {
    return dayjsLocaleMap[normalized]
  }
  const loader = dayjsLocaleLoaders[normalized]
  await loader()
  dayjsLocaleCache.add(normalized)
  return dayjsLocaleMap[normalized]
}

export function clearDayjsLocaleCache(): void {
  dayjsLocaleCache.clear()
}
