/**
 * The four Main-owned native-config preferences (`tray`, `trayOnClose`,
 * `launchToTray`, `disableHardwareAcceleration`) no longer have renderer
 * persisted copies: they are absent from the settings initial state, and
 * `launchOnBoot` (OS login item only) keeps its existing default.
 */
import { describe, expect, it } from 'vitest'

import { initialState } from '../settings'

const LEGACY_NATIVE_CONFIG_KEYS = ['tray', 'trayOnClose', 'launchToTray', 'disableHardwareAcceleration'] as const

describe('settings native-config ownership', () => {
  it('has no renderer persisted copy of the four Main-owned keys', () => {
    for (const key of LEGACY_NATIVE_CONFIG_KEYS) {
      expect(key in initialState).toBe(false)
    }
  })

  it('keeps the launchOnBoot product default', () => {
    expect(initialState.launchOnBoot).toBe(false)
  })
})
