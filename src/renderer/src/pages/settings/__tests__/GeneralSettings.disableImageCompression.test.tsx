/**
 * The image-compression opt-out is user-visible: OFF (default) keeps automatic
 * compression; ON preserves the original bytes at send time.
 *
 * The switch must render the persisted value and dispatch the setting both
 * ways, because the composer reads that same setting to decide whether an
 * attached file is prepared early or uploaded unchanged at send time. The
 * label must come from i18n with the inverted opt-out wording in every locale.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import enUs from '../../../i18n/locales/en-us.json'
import zhCn from '../../../i18n/locales/zh-cn.json'
import zhTw from '../../../i18n/locales/zh-tw.json'

const { dispatchSpy, setDisableImageCompressionSpy, settingsState } = vi.hoisted(() => ({
  dispatchSpy: vi.fn(),
  setDisableImageCompressionSpy: vi.fn((value: boolean) => ({
    type: 'settings/setDisableImageCompression',
    payload: value
  })),
  settingsState: {
    language: 'en-US',
    proxyUrl: undefined as string | undefined,
    proxyBypassRules: undefined as string | undefined,
    setLaunch: vi.fn(),
    launchOnBoot: false,
    proxyMode: 'system',
    enableDataCollection: false,
    enableSpellCheck: true,
    disableImageCompression: false,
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
vi.mock('../useNativeConfig', () => ({
  useNativeConfig: () => ({
    config: { tray: false, trayOnClose: false, launchToTray: false, disableHardwareAcceleration: false },
    status: 'ready',
    isPending: false,
    retry: vi.fn(),
    update: vi.fn().mockResolvedValue(null)
  })
}))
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
  setDisableImageCompression: setDisableImageCompressionSpy,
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

describe('GeneralSettings — disable image compression switch', () => {
  beforeEach(() => {
    dispatchSpy.mockClear()
    setDisableImageCompressionSpy.mockClear()
    settingsState.disableImageCompression = false
  })

  afterEach(() => {
    cleanup()
  })

  it('renders unchecked when compression is enabled (the default)', () => {
    render(<GeneralSettings />)

    expect(screen.getByTestId('disable-image-compression-switch')).toHaveAttribute('aria-checked', 'false')
  })

  it('renders checked when compression is disabled', () => {
    settingsState.disableImageCompression = true

    render(<GeneralSettings />)

    expect(screen.getByTestId('disable-image-compression-switch')).toHaveAttribute('aria-checked', 'true')
  })

  it('binds the switch label to the i18n opt-out key', () => {
    render(<GeneralSettings />)

    expect(screen.getByText('settings.general.disable_image_compression.label')).toBeInTheDocument()
  })

  it('uses the opt-out wording in every locale', () => {
    const locales = [enUs, zhCn, zhTw].map((locale) => locale.settings.general.disable_image_compression.label)
    expect(locales).toEqual(['Disable Image Compression', '禁用图片压缩', '禁用圖片壓縮'])
  })

  it('dispatches the opt-out on when the user turns the switch on', () => {
    render(<GeneralSettings />)

    fireEvent.click(screen.getByTestId('disable-image-compression-switch'))

    expect(setDisableImageCompressionSpy).toHaveBeenCalledWith(true)
    expect(dispatchSpy).toHaveBeenCalledWith({ type: 'settings/setDisableImageCompression', payload: true })
  })

  it('dispatches the opt-out off when the user turns the switch off again', () => {
    settingsState.disableImageCompression = true

    render(<GeneralSettings />)

    fireEvent.click(screen.getByTestId('disable-image-compression-switch'))

    expect(setDisableImageCompressionSpy).toHaveBeenCalledWith(false)
    expect(dispatchSpy).toHaveBeenCalledWith({ type: 'settings/setDisableImageCompression', payload: false })
  })
})
