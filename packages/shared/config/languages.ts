/**
 * Shared authority for the UI languages shipped by the application.
 * Renderer loaders and main-process locales must stay in sync with this list.
 */
export const SUPPORTED_LANGUAGES = ['en-US', 'zh-CN', 'zh-TW'] as const

export type LanguageVarious = (typeof SUPPORTED_LANGUAGES)[number]

export const DEFAULT_LANGUAGE: LanguageVarious = 'en-US'

export const languageEnglishNameMap: Record<LanguageVarious, string> = {
  'en-US': 'English',
  'zh-CN': 'Chinese (Simplified)',
  'zh-TW': 'Chinese (Traditional)'
}

/**
 * Resolve any persisted or system-provided locale to a shipped UI language.
 * Retired and unknown values fall back to the default (en-US). Comparison is
 * case-insensitive so system locales such as EN-US still resolve correctly.
 */
export function normalizeLanguage(language: string | null | undefined): LanguageVarious {
  if (!language) return DEFAULT_LANGUAGE
  const lowercased = language.toLowerCase()
  return SUPPORTED_LANGUAGES.find((code) => code.toLowerCase() === lowercased) ?? DEFAULT_LANGUAGE
}
