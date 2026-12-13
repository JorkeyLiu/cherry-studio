/**
 * In-memory settings location owner for the current renderer session: the last
 * visited settings category route and the content scroll offset of each
 * category. Deliberately never persisted — no storage, database or URL query
 * takes part, so a fresh app session starts with no memory.
 */
export type SettingsCategoryRoute = `/settings/${string}`

const scrollTopByRoute = new Map<SettingsCategoryRoute, number>()
let lastCategoryRoute: SettingsCategoryRoute | null = null

/**
 * Canonical renderer-session location: the full settings pathname (query and
 * router state excluded), with trailing slashes normalized. Sections such as
 * `/settings/data/webdav` are distinct locations from their category root,
 * so both the last route and each scroll offset are remembered per section.
 */
export const toSettingsCategoryRoute = (pathname: string): SettingsCategoryRoute | null => {
  const parts = pathname.split('/').filter(Boolean)
  if (parts[0] !== 'settings' || !parts[1]) return null
  return `/settings/${parts.slice(1).join('/')}`
}

export const rememberSettingsCategoryRoute = (route: SettingsCategoryRoute): void => {
  lastCategoryRoute = route
}

export const getLastSettingsCategoryRoute = (): SettingsCategoryRoute | null => lastCategoryRoute

export const rememberSettingsCategoryScroll = (route: SettingsCategoryRoute, scrollTop: number): void => {
  scrollTopByRoute.set(route, scrollTop)
}

export const getSettingsCategoryScroll = (route: SettingsCategoryRoute): number => scrollTopByRoute.get(route) ?? 0

/** Test isolation hook: clears the single owner's in-memory state. */
export const resetSettingsSessionMemory = (): void => {
  lastCategoryRoute = null
  scrollTopByRoute.clear()
}

/**
 * Router-state marker for an intentional settings entry. The settings page
 * only restores the last visited category for the generic entry (sidebar,
 * Cmd+,); a caller that deliberately asks for a category, such as "Add model"
 * or a provider repair link, carries this marker so its target is kept.
 */
export const SETTINGS_ENTRY_INTENT_KEY = 'settingsEntryIntent'

export type SettingsEntryIntent = 'provider'

export const settingsEntryIntentState = (intent: SettingsEntryIntent): Record<string, SettingsEntryIntent> => ({
  [SETTINGS_ENTRY_INTENT_KEY]: intent
})

export const getSettingsEntryIntent = (state: unknown): SettingsEntryIntent | null => {
  if (!state || typeof state !== 'object') return null
  const value = (state as Record<string, unknown>)[SETTINGS_ENTRY_INTENT_KEY]
  return value === 'provider' ? value : null
}
