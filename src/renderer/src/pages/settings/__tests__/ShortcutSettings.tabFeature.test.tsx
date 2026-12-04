/**
 * Shortcut recording is a declared Tab function.
 *
 * The central Tab policy owns a plain Tab press and dispatches exactly one
 * registered handler; the React onKeyDown must not answer the same press a
 * second time. Tab is only recordable with a modifier (Shift+Tab), because a
 * bare Tab is not a valid shortcut.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __resetNativeKeyboardDefaultPolicyForTests,
  installNativeKeyboardDefaultPolicy,
  TAB_FEATURE_ATTRIBUTE
} from '../../../nativeKeyboardDefaultPolicy'

const { dispatchSpy, updateShortcutSpy } = vi.hoisted(() => ({
  dispatchSpy: vi.fn(),
  updateShortcutSpy: vi.fn((payload: unknown) => ({ type: 'shortcuts/updateShortcut', payload }))
}))

vi.mock('..', () => ({
  SettingContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingDivider: () => <hr />,
  SettingGroup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingTitle: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/components/Layout', () => ({
  HStack: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/context/ThemeProvider', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/hooks/useShortcuts', () => ({
  useShortcuts: () => ({
    shortcuts: [{ key: 'test.shortcut', shortcut: [], editable: true, enabled: true }]
  })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({
    setTimeoutTimer: (_key: string, callback: () => void) => {
      setTimeout(callback, 0)
    }
  })
}))

vi.mock('@renderer/i18n/label', () => ({
  getShortcutLabel: (key: string) => key
}))

vi.mock('@renderer/store', () => ({
  useAppDispatch: () => dispatchSpy
}))

vi.mock('@renderer/store/shortcuts', () => ({
  initialState: { shortcuts: [] },
  isRetiredShortcutKey: () => false,
  resetShortcuts: () => ({ type: 'shortcuts/reset' }),
  toggleShortcut: (key: string) => ({ type: 'shortcuts/toggle', payload: key }),
  updateShortcut: updateShortcutSpy
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  })
}

async function renderRecordingInput() {
  const { default: ShortcutSettings } = await import('../ShortcutSettings')
  render(<ShortcutSettings />)

  fireEvent.click(screen.getByText('settings.shortcuts.press_shortcut'))
  const input = await screen.findByRole('textbox')
  await waitFor(() => expect(input).toHaveAttribute(TAB_FEATURE_ATTRIBUTE, 'shortcut-recording'))
  input.focus()
  return input as HTMLInputElement
}

describe('ShortcutSettings Tab recording', () => {
  beforeEach(() => {
    dispatchSpy.mockClear()
    updateShortcutSpy.mockClear()
    __resetNativeKeyboardDefaultPolicyForTests()
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
  })

  afterEach(() => {
    cleanup()
    __resetNativeKeyboardDefaultPolicyForTests()
    document.body.innerHTML = ''
  })

  it('records Shift+Tab once through the declared feature, not through the React handler', async () => {
    const input = await renderRecordingInput()

    fireEvent.keyDown(input, { key: 'Tab', code: 'Tab', shiftKey: true })

    expect(updateShortcutSpy).toHaveBeenCalledTimes(1)
    expect(updateShortcutSpy).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'test.shortcut', shortcut: ['Shift', 'Tab'] })
    )
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
  })

  it('denies a bare Tab without recording it and without moving focus', async () => {
    const input = await renderRecordingInput()

    const notCanceled = fireEvent.keyDown(input, { key: 'Tab', code: 'Tab' })

    expect(notCanceled, 'the browser Tab default is denied').toBe(false)
    expect(updateShortcutSpy).not.toHaveBeenCalled()
    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(input).toHaveFocus()
  })
})
