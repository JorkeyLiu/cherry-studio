/**
 * The composer's automatic image preparation is a user-visible opt-in.
 *
 * The switch must render the persisted value (default off) and dispatch the
 * setting both ways, because the composer's behavior — nothing on attach vs.
 * prepare on attach — is read from that same setting.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const { dispatchSpy, setAttachmentImagePreparationSpy, settingsState } = vi.hoisted(() => ({
  dispatchSpy: vi.fn(),
  setAttachmentImagePreparationSpy: vi.fn((value: boolean) => ({
    type: 'settings/setAttachmentImagePreparation',
    payload: value
  })),
  settingsState: {
    language: 'en-US',
    proxyUrl: undefined as string | undefined,
    proxyBypassRules: undefined as string | undefined,
    setLaunch: vi.fn(),
    setTray: vi.fn(),
    launchOnBoot: false,
    launchToTray: false,
    trayOnClose: false,
    tray: true,
    proxyMode: 'system',
    enableDataCollection: false,
    enableSpellCheck: true,
    attachmentImagePreparation: false,
    disableHardwareAcceleration: false,
    setDisableHardwareAcceleration: vi.fn(),
    notificationSettings: { assistant: false, backup: false, knowledge: false }
  }
}))

vi.mock('..', () => ({
  SettingContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingDivider: () => <hr />,
  SettingGroup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingRow: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingRowTitle: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingTitle: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('../DisplaySettingsGroup', () => ({ default: () => null }))
vi.mock('@renderer/components/Layout', () => ({
  HStack: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}))
vi.mock('@renderer/components/Selector', () => ({ default: () => null }))
vi.mock('@renderer/components/TooltipIcons', () => ({ InfoTooltip: () => null }))
vi.mock('@renderer/config/constant', () => ({ isMac: false }))
vi.mock('@renderer/context/ThemeProvider', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => settingsState,
  useEnableDeveloperMode: () => ({ enableDeveloperMode: false, setEnableDeveloperMode: vi.fn() })
}))
vi.mock('@renderer/hooks/useTimer', () => ({ useTimer: () => ({ setTimeoutTimer: vi.fn() }) }))
vi.mock('@renderer/i18n', () => ({ default: { language: 'en-US', changeLanguage: vi.fn() } }))
vi.mock('@renderer/store', () => ({ useAppDispatch: () => dispatchSpy }))
vi.mock('@renderer/store/settings', () => ({
  setAttachmentImagePreparation: setAttachmentImagePreparationSpy,
  setEnableDataCollection: vi.fn(),
  setEnableSpellCheck: vi.fn(),
  setLanguage: vi.fn(),
  setNotificationSettings: vi.fn(),
  setProxyBypassRules: vi.fn(),
  setProxyMode: vi.fn(),
  setProxyUrl: vi.fn(),
  setSpellCheckLanguages: vi.fn()
}))
vi.mock('@renderer/utils', () => ({ isValidProxyUrl: () => true }))
vi.mock('@renderer/utils/error', () => ({ formatErrorMessage: (error: unknown) => String(error) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('react-redux', () => ({
  useSelector: (selector: (state: unknown) => unknown) =>
    selector({
      settings: {
        spellCheckLanguages: [],
        notification: { assistant: false, backup: false, knowledge: false }
      }
    })
}))

import GeneralSettings from '../GeneralSettings'

describe('GeneralSettings — automatic image preparation switch', () => {
  beforeEach(() => {
    dispatchSpy.mockClear()
    setAttachmentImagePreparationSpy.mockClear()
    settingsState.attachmentImagePreparation = false
  })

  afterEach(() => {
    cleanup()
  })

  it('renders off when the persisted setting is off', () => {
    render(<GeneralSettings />)

    expect(screen.getByTestId('attachment-image-preparation-switch')).toHaveAttribute('aria-checked', 'false')
  })

  it('renders on when the persisted setting is on', () => {
    settingsState.attachmentImagePreparation = true

    render(<GeneralSettings />)

    expect(screen.getByTestId('attachment-image-preparation-switch')).toHaveAttribute('aria-checked', 'true')
  })

  it('dispatches the setting on when the user turns it on', () => {
    render(<GeneralSettings />)

    fireEvent.click(screen.getByTestId('attachment-image-preparation-switch'))

    expect(setAttachmentImagePreparationSpy).toHaveBeenCalledWith(true)
    expect(dispatchSpy).toHaveBeenCalledWith({ type: 'settings/setAttachmentImagePreparation', payload: true })
  })

  it('dispatches the setting off when the user turns it off again', () => {
    settingsState.attachmentImagePreparation = true

    render(<GeneralSettings />)

    fireEvent.click(screen.getByTestId('attachment-image-preparation-switch'))

    expect(setAttachmentImagePreparationSpy).toHaveBeenCalledWith(false)
    expect(dispatchSpy).toHaveBeenCalledWith({ type: 'settings/setAttachmentImagePreparation', payload: false })
  })
})
