/**
 * The "automatically compress uploaded images" switch: product defaults and
 * reducer contract (renderer).
 *
 * Off is the product requirement and also the compatibility promise: an
 * existing install whose persisted settings predate the switch must behave
 * exactly like before, so the default value AND the selector's treatment of a
 * missing value are both pinned here.
 */
import { describe, expect, it } from 'vitest'

import settingsReducer, {
  initialState,
  selectAttachmentImagePreparationEnabled,
  setAttachmentImagePreparation
} from '../settings'

describe('attachment image preparation switch — default OFF', () => {
  it('is off in the initial settings state', () => {
    expect(initialState.attachmentImagePreparation).toBe(false)
  })

  it('stays off for a persisted state written before the switch existed', () => {
    // redux-persist merges a persisted slice over the initial state; a state
    // that never carried the key therefore reads as the default.
    expect(selectAttachmentImagePreparationEnabled({ settings: {} as never })).toBe(false)
    expect(
      selectAttachmentImagePreparationEnabled({ settings: { attachmentImagePreparation: undefined } as never })
    ).toBe(false)
  })

  it('enables only on an explicit true', () => {
    expect(selectAttachmentImagePreparationEnabled({ settings: { attachmentImagePreparation: true } as never })).toBe(
      true
    )
  })

  it('toggles through the reducer in both directions', () => {
    const enabled = settingsReducer(initialState, setAttachmentImagePreparation(true))
    expect(enabled.attachmentImagePreparation).toBe(true)
    expect(selectAttachmentImagePreparationEnabled({ settings: enabled })).toBe(true)

    const disabled = settingsReducer(enabled, setAttachmentImagePreparation(false))
    expect(disabled.attachmentImagePreparation).toBe(false)
  })
})
