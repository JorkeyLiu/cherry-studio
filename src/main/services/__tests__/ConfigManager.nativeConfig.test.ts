/**
 * Native config boundary (main): ConfigManager is the single validated owner
 * of tray / trayOnClose / launchToTray / disableHardwareAcceleration.
 * Covers full-snapshot defaults, linked tray transitions persisted in one
 * batched store write, untouched unrelated fields, invalid payload refusal,
 * generic-set bypass denial, and persistence-error propagation without
 * tray notification. IPC channel wiring is asserted against source because
 * importing the full ipc.ts graph is disproportionate here.
 */
import type * as NodeFs from 'node:fs'
import type * as NodePath from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ConfigKeys, ConfigManager } from '../ConfigManager'

type StoreShape = {
  get: ReturnType<typeof vi.fn>
  set: ReturnType<typeof vi.fn>
  has: ReturnType<typeof vi.fn>
}

// main.setup.ts stubs node:fs / node:path; use the real modules to read
// the wiring sources from disk.
const realFs = (await vi.importActual('node:fs')) as typeof NodeFs
const realPath = (await vi.importActual('node:path')) as typeof NodePath

function wireStore(manager: ConfigManager, storeMap: Map<string, unknown>): StoreShape {
  const store = (manager as unknown as { store: StoreShape }).store
  store.get = vi.fn((key: string, defaultValue?: unknown) => (storeMap.has(key) ? storeMap.get(key) : defaultValue))
  store.set = vi.fn((keyOrObject: string | Record<string, unknown>, value?: unknown) => {
    if (typeof keyOrObject === 'object') {
      for (const [key, entryValue] of Object.entries(keyOrObject)) {
        storeMap.set(key, entryValue)
      }
    } else {
      storeMap.set(keyOrObject, value)
    }
  })
  store.has = vi.fn((key: string) => storeMap.has(key))
  return store
}

describe('ConfigManager native config boundary', () => {
  let manager: ConfigManager
  let storeMap: Map<string, unknown>
  let store: StoreShape

  beforeEach(() => {
    storeMap = new Map<string, unknown>()
    manager = new ConfigManager()
    store = wireStore(manager, storeMap)
  })

  it('defaults all four keys to false and get never writes', () => {
    expect(manager.getNativeConfig()).toEqual({
      tray: false,
      trayOnClose: false,
      launchToTray: false,
      disableHardwareAcceleration: false
    })
    expect(store.set).not.toHaveBeenCalled()
    expect(storeMap.size).toBe(0)
  })

  it('returns stored combinations exactly as persisted (no normalization on get)', () => {
    storeMap.set('tray', false)
    storeMap.set('trayOnClose', true)
    storeMap.set('launchToTray', true)
    storeMap.set('disableHardwareAcceleration', true)
    expect(manager.getNativeConfig()).toEqual({
      tray: false,
      trayOnClose: true,
      launchToTray: true,
      disableHardwareAcceleration: true
    })
    expect(store.set).not.toHaveBeenCalled()
  })

  it('enabling trayOnClose enables tray in one batched write and notifies tray subscribers', () => {
    const trayUpdates: boolean[] = []
    manager.subscribe<boolean>(ConfigKeys.Tray, (v) => trayUpdates.push(v))
    const result = manager.updateNativeConfig({ key: 'trayOnClose', value: true })
    expect(result).toEqual({ tray: true, trayOnClose: true, launchToTray: false, disableHardwareAcceleration: false })
    expect(store.set).toHaveBeenCalledTimes(1)
    expect(store.set).toHaveBeenCalledWith({ tray: true, trayOnClose: true })
    expect(trayUpdates).toEqual([true])
    expect(manager.getNativeConfig()).toEqual(result)
  })

  it('enabling launchToTray enables tray and leaves other keys untouched', () => {
    storeMap.set('disableHardwareAcceleration', true)
    const result = manager.updateNativeConfig({ key: 'launchToTray', value: true })
    expect(result).toEqual({ tray: true, trayOnClose: false, launchToTray: true, disableHardwareAcceleration: true })
    expect(store.set).toHaveBeenCalledWith({ tray: true, launchToTray: true })
  })

  it('disabling tray clears both children atomically and notifies once', () => {
    storeMap.set('tray', true)
    storeMap.set('trayOnClose', true)
    storeMap.set('launchToTray', true)
    storeMap.set('disableHardwareAcceleration', true)
    const trayUpdates: boolean[] = []
    manager.subscribe<boolean>(ConfigKeys.Tray, (v) => trayUpdates.push(v))
    const result = manager.updateNativeConfig({ key: 'tray', value: false })
    expect(result).toEqual({ tray: false, trayOnClose: false, launchToTray: false, disableHardwareAcceleration: true })
    expect(store.set).toHaveBeenCalledTimes(1)
    expect(store.set).toHaveBeenCalledWith({ tray: false, trayOnClose: false, launchToTray: false })
    expect(trayUpdates).toEqual([false])
  })

  it('child updates preserve unrelated fields and do not notify tray subscribers when tray unchanged', () => {
    storeMap.set('tray', true)
    storeMap.set('launchToTray', true)
    storeMap.set('disableHardwareAcceleration', true)
    const trayUpdates: boolean[] = []
    manager.subscribe<boolean>(ConfigKeys.Tray, (v) => trayUpdates.push(v))
    manager.updateNativeConfig({ key: 'trayOnClose', value: true })
    expect(manager.getNativeConfig()).toEqual({
      tray: true,
      trayOnClose: true,
      launchToTray: true,
      disableHardwareAcceleration: true
    })
    manager.updateNativeConfig({ key: 'trayOnClose', value: false })
    expect(manager.getNativeConfig().tray).toBe(true)
    expect(manager.getNativeConfig().launchToTray).toBe(true)
    expect(trayUpdates).toEqual([])
  })

  it('disableHardwareAcceleration is a standalone persisted-only change', () => {
    const trayUpdates: boolean[] = []
    manager.subscribe<boolean>(ConfigKeys.Tray, (v) => trayUpdates.push(v))
    const result = manager.updateNativeConfig({ key: 'disableHardwareAcceleration', value: true })
    expect(result).toEqual({ tray: false, trayOnClose: false, launchToTray: false, disableHardwareAcceleration: true })
    expect(store.set).toHaveBeenCalledWith({ disableHardwareAcceleration: true })
    expect(trayUpdates).toEqual([])
  })

  it('no-op updates write nothing, notify nobody, and return the persisted snapshot', () => {
    storeMap.set('tray', true)
    const trayUpdates: boolean[] = []
    manager.subscribe<boolean>(ConfigKeys.Tray, (v) => trayUpdates.push(v))
    const result = manager.updateNativeConfig({ key: 'tray', value: true })
    expect(result.tray).toBe(true)
    expect(store.set).not.toHaveBeenCalled()
    expect(trayUpdates).toEqual([])
  })

  it('rejects invalid payloads without touching stored state', () => {
    storeMap.set('tray', true)
    const invalid: unknown[] = [
      null,
      undefined,
      'tray',
      42,
      [],
      {},
      { key: 'tray' },
      { value: true },
      { key: 'unknownKey', value: true },
      { key: 'tray', value: 'true' },
      { key: 'tray', value: 1 },
      { key: 1, value: true },
      { key: 'tray', value: true, extra: 1 },
      { key: 'tray', value: true, trayOnClose: false }
    ]
    for (const payload of invalid) {
      expect(() => manager.updateNativeConfig(payload as never)).toThrow(TypeError)
    }
    expect(store.set).not.toHaveBeenCalled()
    expect(manager.getNativeConfig()).toEqual({
      tray: true,
      trayOnClose: false,
      launchToTray: false,
      disableHardwareAcceleration: false
    })
  })

  it('propagates persistence errors with no tray notification and no state change', () => {
    const trayUpdates: boolean[] = []
    manager.subscribe<boolean>(ConfigKeys.Tray, (v) => trayUpdates.push(v))
    store.set = vi.fn(() => {
      throw new Error('disk full')
    })
    expect(() => manager.updateNativeConfig({ key: 'trayOnClose', value: true })).toThrow('disk full')
    expect(trayUpdates).toEqual([])
    expect(storeMap.size).toBe(0)
    expect(manager.getNativeConfig().tray).toBe(false)
  })

  it('generic set() cannot bypass the native boundary, other keys unaffected', () => {
    for (const key of ['tray', 'trayOnClose', 'launchToTray', 'disableHardwareAcceleration', 'tray.extra']) {
      expect(() => manager.set(key, true)).toThrow(/native config boundary/)
    }
    expect(storeMap.size).toBe(0)
    manager.set('enableDeveloperMode', true)
    expect(storeMap.get('enableDeveloperMode')).toBe(true)
    expect(() => manager.setAndNotify('tray', true)).toThrow(/native config boundary/)
  })

  it('exposes no obsolete per-key setters on the instance surface', () => {
    const proto = ConfigManager.prototype as unknown as Record<string, unknown>
    expect(proto.setTray).toBeUndefined()
    expect(proto.setTrayOnClose).toBeUndefined()
    expect(proto.setLaunchToTray).toBeUndefined()
    expect(proto.setDisableHardwareAcceleration).toBeUndefined()
    expect(typeof manager.getNativeConfig).toBe('function')
    expect(typeof manager.updateNativeConfig).toBe('function')
  })
})

describe('native config IPC/preload wiring (source contract)', () => {
  const root = realPath.resolve(__dirname, '../../../..')
  const read = (rel: string) => realFs.readFileSync(realPath.resolve(root, rel), 'utf8')

  it('registers dedicated get/update handlers returning full snapshots, old handlers gone', () => {
    const ipc = read('src/main/ipc.ts')
    expect(ipc).toContain('ipcMain.handle(IpcChannel.NativeConfig_Get, () => configManager.getNativeConfig())')
    expect(ipc).toContain('ipcMain.handle(IpcChannel.NativeConfig_Update')
    expect(ipc).toContain('configManager.updateNativeConfig(change)')
    expect(ipc).not.toContain('App_SetTray')
    expect(ipc).not.toContain('App_SetLaunchToTray')
    expect(ipc).not.toContain('App_SetDisableHardwareAcceleration')
  })

  it('preload exposes only nativeConfig.get/update for the boundary, old setters gone', () => {
    const preload = read('src/preload/index.ts')
    expect(preload).toContain('nativeConfig: {')
    expect(preload).toContain('get: (): Promise<NativeConfig> => ipcRenderer.invoke(IpcChannel.NativeConfig_Get)')
    expect(preload).toContain('update: (change: NativeConfigUpdate): Promise<NativeConfig>')
    expect(preload).toContain('ipcRenderer.invoke(IpcChannel.NativeConfig_Update, change)')
    expect(preload).not.toContain('setLaunchToTray')
    expect(preload).not.toContain('setTrayOnClose')
    expect(preload).not.toContain('setDisableHardwareAcceleration')
    expect(preload).not.toMatch(/(^|\n)\s*setTray:/)
  })

  it('shared channels carry the dedicated native-config pair and no legacy setters', () => {
    const channels = read('packages/shared/IpcChannel.ts')
    expect(channels).toContain("NativeConfig_Get = 'native-config:get'")
    expect(channels).toContain("NativeConfig_Update = 'native-config:update'")
    expect(channels).not.toContain('App_SetTray')
    expect(channels).not.toContain('App_SetLaunchToTray')
    expect(channels).not.toContain('App_SetDisableHardwareAcceleration')
  })

  it('Config_Get generic read remains available but Config_Set writes route through the same manager guard', () => {
    const ipc = read('src/main/ipc.ts')
    expect(ipc).toContain(
      'ipcMain.handle(IpcChannel.Config_Set, (_, key: string, value: any, isNotify: boolean = false) => {\n    configManager.set(key, value, isNotify)'
    )
  })
})
