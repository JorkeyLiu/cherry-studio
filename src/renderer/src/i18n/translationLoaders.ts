import type { LanguageVarious } from '@renderer/types'
import { normalizeLanguage } from '@shared/config/languages'

export const translationLoaders: Record<LanguageVarious, () => Promise<{ default: Record<string, unknown> }>> = {
  'en-US': () => import('./locales/en-us.json'),
  'zh-CN': () => import('./locales/zh-cn.json'),
  'zh-TW': () => import('./locales/zh-tw.json')
}

export const SUPPORTED_TRANSLATION_LANGUAGES = Object.keys(translationLoaders) as LanguageVarious[]

export const translationCache = new Map<LanguageVarious, Record<string, unknown>>()

export function normalizeTranslationLanguage(language: string): LanguageVarious {
  return normalizeLanguage(language)
}

export function getTranslationLoader(language: string): () => Promise<{ default: Record<string, unknown> }> {
  const normalized = normalizeTranslationLanguage(language)
  return translationLoaders[normalized]
}

export async function loadTranslation(language: string): Promise<Record<string, unknown>> {
  const normalized = normalizeTranslationLanguage(language)
  const cached = translationCache.get(normalized)
  if (cached) return cached
  const loader = translationLoaders[normalized]
  const mod = await loader()
  const data = (mod as { default: Record<string, unknown> }).default ?? (mod as unknown as Record<string, unknown>)
  translationCache.set(normalized, data)
  return data
}

export function clearTranslationCache(): void {
  translationCache.clear()
}
