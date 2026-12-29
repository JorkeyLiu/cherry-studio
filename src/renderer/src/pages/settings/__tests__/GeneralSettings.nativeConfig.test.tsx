/**
 * GeneralSettings native-config rows: tray / launch-to-tray /
 * trayOnClose / disable-hardware-acceleration render only Main-confirmed
 * truth (loading/error presentation carries no fabricated unchecked state),
 * writes return Main's snapshot before any relaunch, a rejected hardware
 * write never restarts, and cancel never writes.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  dispatchSpy,
  settingsState,
  timerCalls,
  confirmCalls,
  relaunchMock,
  toastErrorMock,
  getMock,
  updateMock,
  platformState
} = vi.hoisted(() => ({
  dispatchSpy: vi.fn(),
  timerCalls: [] as Array<{ key: string; callback: () => void; delay?: number }>,
  confirmCalls: [] as Array<any>,
  relaunchMock: vi.fn(),
  toastErrorMock: vi.fn(),
  getMock: vi.fn(),
  updateMock: vi.fn(),
  platformState: { isMac: false },
  settingsState: {
    language: 'en-US',
    proxyUrl: undefined as string | undefined,
    proxyBypassRules: undefined as string | undefined,
    setLaunch: vi.fn(),
    launchOnBoot: false,
    proxyMode: 'system',
    enableDataCollection: false,
    enableSpellCheck: true,
    disableImageCompression: false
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
vi.mock('@renderer/config/constant', () => ({
  get isMac() {
    return platformState.isMac
  }
}))
vi.mock('@renderer/context/ThemeProvider', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => settingsState,
  useEnableDeveloperMode: () => ({ enableDeveloperMode: false, setEnableDeveloperMode: vi.fn() })
}))
vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({
    setTimeoutTimer: (key: string, callback: () => void, delay?: number) => {
      timerCalls.push({ key, callback, delay })
    }
  })
}))
vi.mock('@renderer/i18n', () => ({ default: { language: 'en-US', changeLanguage: vi.fn() } }))
vi.mock('@renderer/store', () => ({ useAppDispatch: () => dispatchSpy }))
vi.mock('@renderer/store/settings', () => ({
  setDisableImageCompression: vi.fn(),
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
vi.mock('@renderer/utils/error', () => ({
  formatErrorMessage: (error: unknown) => String((error as Error)?.message ?? error)
}))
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

const CONFIRMED = { tray: true, trayOnClose: false, launchToTray: true, disableHardwareAcceleration: false }

function rowSwitch(labelKey: string): HTMLButtonElement {
  const label = screen.getByText(labelKey)
  const row = label.parentElement
  const el = row?.querySelector('[role="switch"]')
  if (!el) throw new Error(`no switch in row for ${labelKey}`)
  return el as HTMLButtonElement
}

beforeEach(() => {
  dispatchSpy.mockClear()
  timerCalls.length = 0
  confirmCalls.length = 0
  relaunchMock.mockClear()
  toastErrorMock.mockClear()
  getMock.mockReset().mockResolvedValue(CONFIRMED)
  updateMock.mockReset()
  platformState.isMac = false
  ;(window as any).api = {
    nativeConfig: { get: getMock, update: updateMock },
    relaunchApp: relaunchMock,
    setLaunchOnBoot: vi.fn(),
    setEnableSpellCheck: vi.fn()
  }
  ;(window as any).modal = {
    confirm: (opts: any) => {
      confirmCalls.push(opts)
    }
  }
  ;(window as any).toast = { error: toastErrorMock }
})

afterEach(() => {
  cleanup()
})

describe('GeneralSettings — Main-owned native config', () => {
  it('renders the confirmed snapshot once get succeeds', async () => {
    render(<GeneralSettings />)

    await waitFor(() => expect(rowSwitch('settings.tray.show')).toHaveAttribute('aria-checked', 'true'))
    expect(rowSwitch('settings.launch.totray')).toHaveAttribute('aria-checked', 'true')
    expect(rowSwitch('settings.tray.onclose')).toHaveAttribute('aria-checked', 'false')
    expect(rowSwitch('settings.hardware_acceleration.title')).toHaveAttribute('aria-checked', 'false')
    expect(getMock).toHaveBeenCalledTimes(1)
    // Legacy renderer values are never sent back to Main.
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('shows no fabricated checked state and disables controls while the read is pending', async () => {
    let resolveGet!: (v: typeof CONFIRMED) => void
    getMock.mockReturnValue(
      new Promise((res) => {
        resolveGet = res
      })
    )

    render(<GeneralSettings />)

    const traySwitch = rowSwitch('settings.tray.show')
    expect(traySwitch).toBeDisabled()
    expect(rowSwitch('settings.hardware_acceleration.title')).toBeDisabled()

    resolveGet(CONFIRMED)
    await waitFor(() => expect(rowSwitch('settings.tray.show')).toHaveAttribute('aria-checked', 'true'))
    await waitFor(() => expect(rowSwitch('settings.tray.show')).not.toBeDisabled())
    expect(traySwitch).toHaveAttribute('aria-checked', 'true')
  })

  it('read rejection offers retry and recovers to the confirmed snapshot', async () => {
    getMock.mockReset().mockRejectedValueOnce(new Error('ipc down')).mockResolvedValueOnce(CONFIRMED)

    render(<GeneralSettings />)

    const retry = (await screen.findAllByText('common.retry'))[0]
    expect(rowSwitch('settings.tray.show')).toBeDisabled()

    fireEvent.click(retry)

    await waitFor(() => expect(rowSwitch('settings.launch.totray')).toHaveAttribute('aria-checked', 'true'))
    expect(getMock).toHaveBeenCalledTimes(2)
  })

  it('child enable linkage comes from the returned snapshot (tray turns on)', async () => {
    updateMock.mockResolvedValue({ ...CONFIRMED, tray: true, trayOnClose: true })

    render(<GeneralSettings />)
    await waitFor(() => expect(rowSwitch('settings.tray.onclose')).toHaveAttribute('aria-checked', 'false'))

    fireEvent.click(rowSwitch('settings.tray.onclose'))

    await waitFor(() => expect(rowSwitch('settings.tray.onclose')).toHaveAttribute('aria-checked', 'true'))
    expect(updateMock).toHaveBeenCalledWith({ key: 'trayOnClose', value: true })
    expect(rowSwitch('settings.tray.show')).toHaveAttribute('aria-checked', 'true')
  })

  it('disabling tray reflects Main clearing both children in the returned snapshot', async () => {
    updateMock.mockResolvedValue({
      tray: false,
      trayOnClose: false,
      launchToTray: false,
      disableHardwareAcceleration: false
    })

    render(<GeneralSettings />)
    await waitFor(() => expect(rowSwitch('settings.tray.show')).toHaveAttribute('aria-checked', 'true'))

    fireEvent.click(rowSwitch('settings.tray.show'))

    await waitFor(() => expect(rowSwitch('settings.tray.show')).toHaveAttribute('aria-checked', 'false'))
    expect(updateMock).toHaveBeenCalledWith({ key: 'tray', value: false })
    expect(rowSwitch('settings.tray.onclose')).toHaveAttribute('aria-checked', 'false')
    expect(rowSwitch('settings.launch.totray')).toHaveAttribute('aria-checked', 'false')
  })

  it('write rejection leaves the confirmed state and surfaces an error toast', async () => {
    updateMock.mockRejectedValue(new Error('write refused'))

    render(<GeneralSettings />)
    await waitFor(() => expect(rowSwitch('settings.tray.show')).toHaveAttribute('aria-checked', 'true'))

    fireEvent.click(rowSwitch('settings.tray.show'))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('write refused'))
    expect(rowSwitch('settings.tray.show')).toHaveAttribute('aria-checked', 'true')
  })

  it('hardware acceleration: confirm awaits the write, then schedules the 500ms relaunch', async () => {
    updateMock.mockResolvedValue({ ...CONFIRMED, disableHardwareAcceleration: true })

    render(<GeneralSettings />)
    await waitFor(() =>
      expect(rowSwitch('settings.hardware_acceleration.title')).toHaveAttribute('aria-checked', 'false')
    )

    fireEvent.click(rowSwitch('settings.hardware_acceleration.title'))
    expect(confirmCalls).toHaveLength(1)
    expect(updateMock).not.toHaveBeenCalled()

    await act(async () => {
      await confirmCalls[0].onOk()
    })

    expect(updateMock).toHaveBeenCalledWith({ key: 'disableHardwareAcceleration', value: true })
    expect(timerCalls).toHaveLength(1)
    expect(timerCalls[0].delay).toBe(500)
    expect(relaunchMock).not.toHaveBeenCalled()

    timerCalls[0].callback()
    expect(relaunchMock).toHaveBeenCalledTimes(1)
    expect(rowSwitch('settings.hardware_acceleration.title')).toHaveAttribute('aria-checked', 'true')
  })

  it('hardware acceleration: cancel writes nothing and never relaunches', async () => {
    render(<GeneralSettings />)
    await waitFor(() => expect(rowSwitch('settings.hardware_acceleration.title')).toBeEnabled())

    fireEvent.click(rowSwitch('settings.hardware_acceleration.title'))
    expect(confirmCalls).toHaveLength(1)
    // Cancel path: onOk is never invoked.
    expect(updateMock).not.toHaveBeenCalled()
    expect(timerCalls).toHaveLength(0)
    expect(relaunchMock).not.toHaveBeenCalled()
  })

  it('hardware acceleration: rejected write never restarts and keeps confirmed state', async () => {
    updateMock.mockRejectedValue(new Error('write refused'))

    render(<GeneralSettings />)
    await waitFor(() => expect(rowSwitch('settings.hardware_acceleration.title')).toBeEnabled())

    fireEvent.click(rowSwitch('settings.hardware_acceleration.title'))
    await act(async () => {
      await confirmCalls[0].onOk()
    })

    expect(toastErrorMock).toHaveBeenCalledWith('write refused')
    expect(timerCalls).toHaveLength(0)
    expect(relaunchMock).not.toHaveBeenCalled()
    expect(rowSwitch('settings.hardware_acceleration.title')).toHaveAttribute('aria-checked', 'false')
  })

  it('platform visibility is unchanged: native rows render on macOS too', async () => {
    platformState.isMac = true

    render(<GeneralSettings />)

    await waitFor(() => expect(rowSwitch('settings.tray.show')).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByText('settings.hardware_acceleration.title')).toBeInTheDocument()
    expect(screen.getByText('settings.launch.totray')).toBeInTheDocument()
  })

  it('launch-on-boot still uses the narrowed OS-only setLaunch', async () => {
    render(<GeneralSettings />)
    await waitFor(() => expect(rowSwitch('settings.launch.onboot')).toBeEnabled())

    fireEvent.click(rowSwitch('settings.launch.onboot'))

    expect(settingsState.setLaunch).toHaveBeenCalledWith(true)
  })
})
