/**
 * The "disable image compression" opt-out switch: product defaults and reducer
 * contract (renderer).
 *
 * OFF (the default) means compression stays enabled. That is also the
 * compatibility promise: an existing install whose persisted settings predate
 * the inverted switch must keep compression enabled, so both the default value
 * and the selector's treatment of a missing value are pinned here.
 */
import { describe, expect, it } from 'vitest'

import settingsReducer, { initialState, selectDisableImageCompression, setDisableImageCompression } from '../settings'

describe('disable image compression switch — default OFF (compression enabled)', () => {
  it('is off in the initial settings state', () => {
    expect(initialState.disableImageCompression).toBe(false)
  })

  it('stays off for a persisted state written before the switch existed', () => {
    // redux-persist rehydrates the persisted settings slice as a whole; a state
    // that never carried this key therefore reads as the default.
    expect(selectDisableImageCompression({ settings: {} as never })).toBe(false)
    expect(selectDisableImageCompression({ settings: { disableImageCompression: undefined } as never })).toBe(false)
    // Any older unrelated flag in the persisted object cannot opt out of
    // compression: the selector reads only the new field.
    expect(selectDisableImageCompression({ settings: { legacyOptIn: true } as never })).toBe(false)
  })

  it('disables compression only on an explicit true', () => {
    expect(selectDisableImageCompression({ settings: { disableImageCompression: true } as never })).toBe(true)
  })

  it('toggles through the reducer in both directions', () => {
    const disabled = settingsReducer(initialState, setDisableImageCompression(true))
    expect(disabled.disableImageCompression).toBe(true)
    expect(selectDisableImageCompression({ settings: disabled })).toBe(true)

    const enabled = settingsReducer(disabled, setDisableImageCompression(false))
    expect(enabled.disableImageCompression).toBe(false)
    expect(selectDisableImageCompression({ settings: enabled })).toBe(false)
  })
})
