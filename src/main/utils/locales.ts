import { configManager } from '@main/services/ConfigManager'
import { normalizeLanguage } from '@shared/config/languages'

import EnUs from '../../renderer/src/i18n/locales/en-us.json'
import ZhCn from '../../renderer/src/i18n/locales/zh-cn.json'
import ZhTw from '../../renderer/src/i18n/locales/zh-tw.json'

const locales = Object.fromEntries(
  [
    ['en-US', EnUs],
    ['zh-CN', ZhCn],
    ['zh-TW', ZhTw]
  ].map(([locale, translation]) => [locale, { translation }])
)

/**
 * Get translation by key path (e.g., 'dialog.save_file')
 * This is a simplified version for main process, similar to i18next's t() function
 */
const t = (key: string): string => {
  const language = normalizeLanguage(configManager.getLanguage())
  const locale = locales[language]
  const keys = key.split('.')
  let result: any = locale.translation
  for (const k of keys) {
    result = result?.[k]
    if (result === undefined) {
      return key
    }
  }
  return typeof result === 'string' ? result : key
}

export { locales, t }
