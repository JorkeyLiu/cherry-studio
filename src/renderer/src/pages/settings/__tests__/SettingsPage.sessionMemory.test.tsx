/**
 * Settings session memory: closing the dialog unmounts the settings page, so
 * reopening must return to the last visited main category and restore that
 * category's content offset, while an explicit entry keeps its target.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { FC, ReactNode } from 'react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US' }
  })
}))

vi.mock('@renderer/components/Scrollbar', () => ({
  default: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  )
}))

vi.mock('../AboutSettings', () => ({
  default: () => <div data-setting-container="" data-testid="about-settings-stub" />
}))
vi.mock('../DataSettings/DataSettings', () => ({
  default: () => <div data-setting-container="" data-testid="data-settings-stub" />
}))
vi.mock('../GeneralSettings', () => ({
  default: () => <div data-setting-container="" data-testid="general-settings-stub" />
}))
vi.mock('../ModelSettings/ModelSettings', () => ({
  default: () => <div data-setting-container="" data-testid="model-settings-stub" />
}))
vi.mock('../ProviderSettings', () => ({
  ProviderList: () => <div data-setting-container="" data-testid="provider-settings-stub" />
}))
vi.mock('../ShortcutSettings', () => ({
  default: () => <div data-setting-container="" data-testid="shortcut-settings-stub" />
}))
vi.mock('../ToolSettings/ApiServerSettings', () => ({
  ApiServerSettings: () => <div data-setting-container="" data-testid="api-server-settings-stub" />
}))

import SettingsPage from '../SettingsPage'
import {
  getLastSettingsCategoryRoute,
  resetSettingsSessionMemory,
  settingsEntryIntentState
} from '../settingsSessionMemory'

let navigateFn: ((path: string) => void) | null = null

const NavProbe: FC = () => {
  navigateFn = useNavigate()
  return null
}

const LocationProbe: FC = () => {
  const location = useLocation()
  return <div data-testid="location">{location.pathname}</div>
}

type SettingsEntry = string | { pathname: string; state?: unknown }

const renderAt = (entry: SettingsEntry) => {
  navigateFn = null
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <NavProbe />
      <Routes>
        <Route
          path="/settings/*"
          element={
            <>
              <LocationProbe />
              <SettingsPage />
            </>
          }
        />
      </Routes>
    </MemoryRouter>
  )
}

const go = (path: string) => {
  act(() => {
    navigateFn?.(path)
  })
}

beforeEach(() => {
  resetSettingsSessionMemory()
})

afterEach(() => {
  cleanup()
})

describe('SettingsPage session memory', () => {
  it('reopens on the last visited non-default category', async () => {
    const first = renderAt('/settings/data')
    expect(screen.getByTestId('data-settings-stub')).toBeInTheDocument()
    first.unmount()
    expect(getLastSettingsCategoryRoute()).toBe('/settings/data')

    renderAt('/settings/provider')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/settings/data'))
    expect(screen.getByTestId('data-settings-stub')).toBeInTheDocument()
  })

  it('restores each category scroll offset independently after remount', async () => {
    const first = renderAt('/settings/data')
    const dataContainer = screen.getByTestId('data-settings-stub')
    dataContainer.scrollTop = 120
    fireEvent.scroll(dataContainer)
    first.unmount()

    const second = renderAt('/settings/general')
    const generalContainer = screen.getByTestId('general-settings-stub')
    generalContainer.scrollTop = 40
    fireEvent.scroll(generalContainer)
    second.unmount()

    // Reopening restores the last category (general) and its own offset.
    renderAt('/settings/provider')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/settings/general'))
    expect(screen.getByTestId('general-settings-stub').scrollTop).toBe(40)

    // Switching within the dialog restores the other category's offset.
    go('/settings/data')
    await waitFor(() => expect(screen.getByTestId('data-settings-stub')).toBeInTheDocument())
    expect(screen.getByTestId('data-settings-stub').scrollTop).toBe(120)
  })

  it('keeps the default category when there is no history', () => {
    renderAt('/settings/provider')
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/provider')
    expect(screen.getByTestId('provider-settings-stub')).toBeInTheDocument()
  })

  it('keeps an explicit no-query provider intent instead of restoring the last category', async () => {
    const first = renderAt('/settings/data')
    expect(screen.getByTestId('data-settings-stub')).toBeInTheDocument()
    first.unmount()

    renderAt({ pathname: '/settings/provider', state: settingsEntryIntentState('provider') })
    await act(async () => {})
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/provider')
    expect(screen.getByTestId('provider-settings-stub')).toBeInTheDocument()
  })

  it('keeps an explicit category path or one-off query deep link', async () => {
    const first = renderAt('/settings/data')
    first.unmount()

    const explicit = renderAt('/settings/general')
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/general')
    explicit.unmount()

    renderAt('/settings/provider?id=provider-1')
    await waitFor(() => expect(screen.getByTestId('provider-settings-stub')).toBeInTheDocument())
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/provider')
  })
})
