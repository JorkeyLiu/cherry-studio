/**
 * Settings session memory: closing the dialog unmounts the settings page, so
 * reopening must return to the last visited main category and restore that
 * category's content offset, while an explicit entry keeps its target.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { FC, ReactNode } from 'react'
import { useLayoutEffect, useRef } from 'react'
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

/**
 * Settings content stub with a real scroll range while attached and a
 * Chromium-like detached scroller (always reports scrollTop 0) afterwards.
 */
function SettingsScrollSurface({ testId }: { testId: string }) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    let offset = 0
    Object.defineProperty(node, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(node, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(node, 'scrollTop', {
      configurable: true,
      get: () => (node.isConnected ? offset : 0),
      set: (value: number) => {
        offset = Math.max(0, Math.min(value, 700))
      }
    })
  }, [])

  return <div ref={ref} data-testid={testId} data-setting-container="" />
}

vi.mock('../AboutSettings', () => ({
  default: () => <SettingsScrollSurface testId="about-settings-stub" />
}))
vi.mock('../DataSettings/DataSettings', () => ({
  default: () => <SettingsScrollSurface testId="data-settings-stub" />
}))
vi.mock('../GeneralSettings', () => ({
  default: () => <SettingsScrollSurface testId="general-settings-stub" />
}))
vi.mock('../ModelSettings/ModelSettings', () => ({
  default: () => <SettingsScrollSurface testId="model-settings-stub" />
}))
vi.mock('../ProviderSettings', () => ({
  ProviderList: () => <SettingsScrollSurface testId="provider-settings-stub" />
}))
vi.mock('../ShortcutSettings', () => ({
  default: () => <SettingsScrollSurface testId="shortcut-settings-stub" />
}))
vi.mock('../ToolSettings/ApiServerSettings', () => ({
  ApiServerSettings: () => <SettingsScrollSurface testId="api-server-settings-stub" />
}))

import SettingsPage from '../SettingsPage'
import {
  getLastSettingsCategoryRoute,
  getSettingsCategoryScroll,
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

  it('ignores a detached scroller reset and keeps the remembered offset', () => {
    const first = renderAt('/settings/data')
    const container = screen.getByTestId('data-settings-stub')
    container.scrollTop = 160
    fireEvent.scroll(container)
    expect(getSettingsCategoryScroll('/settings/data')).toBe(160)

    // Chromium reports scrollTop 0 on a detached node; that event must not
    // overwrite the last offset observed while the node was attached.
    Object.defineProperty(container, 'isConnected', { configurable: true, value: false })
    container.scrollTop = 0
    fireEvent.scroll(container)
    expect(getSettingsCategoryScroll('/settings/data')).toBe(160)

    first.unmount()
    expect(getSettingsCategoryScroll('/settings/data')).toBe(160)
  })

  it('does not let an explicit entry overwrite the last category', async () => {
    const first = renderAt('/settings/general')
    first.unmount()
    expect(getLastSettingsCategoryRoute()).toBe('/settings/general')

    const explicit = renderAt({ pathname: '/settings/provider', state: settingsEntryIntentState('provider') })
    await act(async () => {})
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/provider')
    expect(getLastSettingsCategoryRoute()).toBe('/settings/general')

    // Switching categories inside the dialog still updates the memory.
    go('/settings/model')
    await waitFor(() => expect(screen.getByTestId('model-settings-stub')).toBeInTheDocument())
    expect(getLastSettingsCategoryRoute()).toBe('/settings/model')
    go('/settings/general')
    await waitFor(() => expect(screen.getByTestId('general-settings-stub')).toBeInTheDocument())
    expect(getLastSettingsCategoryRoute()).toBe('/settings/general')
    explicit.unmount()

    renderAt('/settings/provider')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/settings/general'))
  })

  it('reopens the full data section path recorded from an explicit entry', async () => {
    const first = renderAt('/settings/data/local-backup')
    expect(screen.getByTestId('data-settings-stub')).toBeInTheDocument()
    first.unmount()
    expect(getLastSettingsCategoryRoute()).toBe('/settings/data/local-backup')

    renderAt('/settings/provider')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/settings/data/local-backup'))
    expect(screen.getByTestId('data-settings-stub')).toBeInTheDocument()
  })

  it('keeps a scroll offset per full data section path across switches', async () => {
    renderAt('/settings/data/local-backup')
    const container = screen.getByTestId('data-settings-stub')
    container.scrollTop = 130
    fireEvent.scroll(container)
    expect(getSettingsCategoryScroll('/settings/data/local-backup')).toBe(130)

    go('/settings/data/webdav')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/settings/data/webdav'))
    expect(getSettingsCategoryScroll('/settings/data/local-backup')).toBe(130)
    container.scrollTop = 60
    fireEvent.scroll(container)
    expect(getSettingsCategoryScroll('/settings/data/webdav')).toBe(60)
    expect(getSettingsCategoryScroll('/settings/data/local-backup')).toBe(130)

    go('/settings/data/local-backup')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/settings/data/local-backup'))
    expect(container.scrollTop).toBe(130)
  })
})
