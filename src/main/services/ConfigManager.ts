/**
 * @deprecated Scheduled for removal in v2.0.0
 * --------------------------------------------------------------------------
 * ⚠️ NOTICE: V2 DATA&UI REFACTORING (by 0xfullex)
 * --------------------------------------------------------------------------
 * STOP: Feature PRs affecting this file are currently BLOCKED.
 * Only critical bug fixes are accepted during this migration phase.
 *
 * This file is being refactored to v2 standards.
 * Any non-critical changes will conflict with the ongoing work.
 *
 * 🔗 Context & Status:
 * - Contribution Hold: https://github.com/CherryHQ/cherry-studio/issues/10954
 * - v2 Refactor PR   : https://github.com/CherryHQ/cherry-studio/pull/10162
 * --------------------------------------------------------------------------
 */
import type { UpgradeChannel } from '@shared/config/constant'
import { ZOOM_SHORTCUTS } from '@shared/config/constant'
import { normalizeLanguage } from '@shared/config/languages'
import type { NativeConfig, NativeConfigKey, NativeConfigUpdate } from '@shared/config/nativeConfig'
import { nativeConfigKeys } from '@shared/config/nativeConfig'
import type { LanguageVarious, Shortcut } from '@types'
import { ThemeMode } from '@types'
import { app } from 'electron'
import Store from 'electron-store'
import { v7 as uuid } from 'uuid'

export enum ConfigKeys {
  Language = 'language',
  Theme = 'theme',
  LaunchToTray = 'launchToTray',
  Tray = 'tray',
  TrayOnClose = 'trayOnClose',
  ZoomFactor = 'ZoomFactor',
  Shortcuts = 'shortcuts',
  AutoUpdate = 'autoUpdate',
  TestPlan = 'testPlan',
  TestChannel = 'testChannel',
  EnableDataCollection = 'enableDataCollection',
  DisableHardwareAcceleration = 'disableHardwareAcceleration',
  UseSystemTitleBar = 'useSystemTitleBar',
  Proxy = 'proxy',
  EnableDeveloperMode = 'enableDeveloperMode',
  ClientId = 'clientId',
  GitBashPath = 'gitBashPath',
  GitBashPathSource = 'gitBashPathSource' // 'manual' | 'auto' | null
}

const NATIVE_CONFIG_KEY_SET: ReadonlySet<string> = new Set(nativeConfigKeys)

/**
 * Runtime validation for a native-config update crossing IPC. Rejects
 * non-objects, arrays, missing/extra fields, unknown keys, and non-boolean
 * values before any persisted state is touched.
 */
function parseNativeConfigUpdate(change: unknown): NativeConfigUpdate {
  if (typeof change !== 'object' || change === null || Array.isArray(change)) {
    throw new TypeError('Native config update must be an object with key and value')
  }
  const record = change as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== 2 || !keys.includes('key') || !keys.includes('value')) {
    throw new TypeError('Native config update must contain exactly key and value')
  }
  if (typeof record.key !== 'string' || !NATIVE_CONFIG_KEY_SET.has(record.key)) {
    throw new TypeError(`Unknown native config key: ${String(record.key)}`)
  }
  if (typeof record.value !== 'boolean') {
    throw new TypeError('Native config value must be a boolean')
  }
  return { key: record.key as NativeConfigKey, value: record.value }
}

export class ConfigManager {
  private store: Store
  private subscribers: Map<string, Array<(newValue: any) => void>> = new Map()

  constructor() {
    this.store = new Store()
  }

  getLanguage(): LanguageVarious {
    const stored = this.get(ConfigKeys.Language, app.getLocale())
    return normalizeLanguage(typeof stored === 'string' ? stored : undefined)
  }

  setLanguage(lang: LanguageVarious) {
    this.setAndNotify(ConfigKeys.Language, normalizeLanguage(lang))
  }

  getTheme(): ThemeMode {
    return this.get(ConfigKeys.Theme, ThemeMode.system)
  }

  setTheme(theme: ThemeMode) {
    this.set(ConfigKeys.Theme, theme)
  }

  getLaunchToTray(): boolean {
    return !!this.get(ConfigKeys.LaunchToTray, false)
  }

  getTray(): boolean {
    return !!this.get(ConfigKeys.Tray, false)
  }

  getTrayOnClose(): boolean {
    return !!this.get(ConfigKeys.TrayOnClose, false)
  }

  getZoomFactor(): number {
    return this.get<number>(ConfigKeys.ZoomFactor, 1)
  }

  setZoomFactor(factor: number) {
    this.setAndNotify(ConfigKeys.ZoomFactor, factor)
  }

  subscribe<T>(key: string, callback: (newValue: T) => void) {
    if (!this.subscribers.has(key)) {
      this.subscribers.set(key, [])
    }
    this.subscribers.get(key)!.push(callback)
  }

  unsubscribe<T>(key: string, callback: (newValue: T) => void) {
    const subscribers = this.subscribers.get(key)
    if (subscribers) {
      this.subscribers.set(
        key,
        subscribers.filter((subscriber) => subscriber !== callback)
      )
    }
  }

  private notifySubscribers<T>(key: string, newValue: T) {
    const subscribers = this.subscribers.get(key)
    if (subscribers) {
      subscribers.forEach((subscriber) => subscriber(newValue))
    }
  }

  getShortcuts() {
    return this.get(ConfigKeys.Shortcuts, ZOOM_SHORTCUTS) as Shortcut[] | []
  }

  setShortcuts(shortcuts: Shortcut[]) {
    this.setAndNotify(
      ConfigKeys.Shortcuts,
      shortcuts.filter((shortcut) => shortcut.system)
    )
  }

  getAutoUpdate(): boolean {
    return this.get<boolean>(ConfigKeys.AutoUpdate, true)
  }

  setAutoUpdate(value: boolean) {
    this.set(ConfigKeys.AutoUpdate, value)
  }

  getTestPlan(): boolean {
    return this.get<boolean>(ConfigKeys.TestPlan, false)
  }

  setTestPlan(value: boolean) {
    this.set(ConfigKeys.TestPlan, value)
  }

  getTestChannel(): UpgradeChannel {
    return this.get<UpgradeChannel>(ConfigKeys.TestChannel)
  }

  setTestChannel(value: UpgradeChannel) {
    this.set(ConfigKeys.TestChannel, value)
  }

  getEnableDataCollection(): boolean {
    return this.get<boolean>(ConfigKeys.EnableDataCollection, true)
  }

  setEnableDataCollection(value: boolean) {
    this.set(ConfigKeys.EnableDataCollection, value)
  }

  getDisableHardwareAcceleration(): boolean {
    return this.get<boolean>(ConfigKeys.DisableHardwareAcceleration, false)
  }

  /**
   * Full native-config snapshot from the persisted Main store. Reads never
   * write: absent keys fall back to the existing false defaults and stored
   * combinations are returned exactly as persisted.
   */
  getNativeConfig(): NativeConfig {
    return {
      tray: this.getTray(),
      trayOnClose: this.getTrayOnClose(),
      launchToTray: this.getLaunchToTray(),
      disableHardwareAcceleration: this.getDisableHardwareAcceleration()
    }
  }

  /**
   * Validated single-key native-config update. Linked tray rules: enabling
   * either child (trayOnClose / launchToTray) enables tray; disabling tray
   * clears both children. All changed keys are persisted in one batched
   * store write; the tray subscription fires only after a successful write
   * that actually changed tray. Returns the re-read persisted snapshot.
   * Persistence errors propagate to the caller with no notification.
   */
  updateNativeConfig(change: NativeConfigUpdate): NativeConfig {
    const { key, value } = parseNativeConfigUpdate(change)
    const current = this.getNativeConfig()
    const next: NativeConfig = { ...current, [key]: value }
    if (value && (key === 'trayOnClose' || key === 'launchToTray')) {
      next.tray = true
    }
    if (!value && key === 'tray') {
      next.trayOnClose = false
      next.launchToTray = false
    }
    const partial: Partial<NativeConfig> = {}
    for (const nativeKey of nativeConfigKeys) {
      if (next[nativeKey] !== current[nativeKey]) {
        partial[nativeKey] = next[nativeKey]
      }
    }
    if (Object.keys(partial).length > 0) {
      this.store.set(partial)
    }
    if ('tray' in partial) {
      this.notifySubscribers(ConfigKeys.Tray, next.tray)
    }
    return this.getNativeConfig()
  }

  getUseSystemTitleBar(): boolean {
    return this.get<boolean>(ConfigKeys.UseSystemTitleBar, false)
  }

  setUseSystemTitleBar(value: boolean) {
    this.set(ConfigKeys.UseSystemTitleBar, value)
  }

  setAndNotify(key: string, value: unknown) {
    this.set(key, value, true)
  }

  getEnableDeveloperMode(): boolean {
    return this.get<boolean>(ConfigKeys.EnableDeveloperMode, false)
  }

  setEnableDeveloperMode(value: boolean) {
    this.set(ConfigKeys.EnableDeveloperMode, value)
  }

  getClientId(): string {
    let clientId = this.get<string>(ConfigKeys.ClientId)

    if (!clientId) {
      clientId = uuid()
      this.set(ConfigKeys.ClientId, clientId)
    }

    return clientId
  }

  set(key: string, value: unknown, isNotify: boolean = false) {
    // Native config keys are owned exclusively by the native-config update
    // boundary above; the generic setter must not bypass its linked rules.
    if (NATIVE_CONFIG_KEY_SET.has(key) || nativeConfigKeys.some((nativeKey) => key.startsWith(`${nativeKey}.`))) {
      throw new Error(`Config key "${key}" is managed by the native config boundary`)
    }
    this.store.set(key, value)
    isNotify && this.notifySubscribers(key, value)
  }

  get<T>(key: string, defaultValue?: T) {
    return this.store.get(key, defaultValue) as T
  }

  has(key: string): boolean {
    return this.store.has(key)
  }
}

export const configManager = new ConfigManager()
