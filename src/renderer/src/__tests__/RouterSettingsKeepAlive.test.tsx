/**
 * Resident settings host: a close/reopen is a global navigate('/') plus a
 * generic entry, not a remount. The page, its last section, connection choice,
 * connection search text and section scroll offset must all survive, while
 * hidden panels' effects stop.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } })
}))

vi.mock('@renderer/databases', () => ({}))
vi.mock('@renderer/handler/NavigationHandler', () => ({ default: () => null }))
vi.mock('@renderer/pages/home/HomePage', () => ({
  default: () => (
    <div data-testid="home-page">
      <textarea data-testid="chat-draft" />
    </div>
  )
}))
vi.mock('@renderer/pages/files/FilesPage', () => ({ default: () => <div data-testid="files-page" /> }))
vi.mock('@renderer/pages/knowledge/KnowledgePage', () => ({ default: () => <div data-testid="knowledge-page" /> }))
vi.mock('@renderer/components/Scrollbar', () => ({
  default: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  )
}))

type Probe = { effects: number; cleanups: number }
const probe = (): Probe =>
  ((globalThis as unknown as { settingsKeepAliveProbe?: Probe }).settingsKeepAliveProbe ??= {
    effects: 0,
    cleanups: 0
  })

function ScrollSurface({ testId }: { testId: string }) {
  return (
    <div
      ref={(node) => {
        if (!node || (node as HTMLDivElement & { __scrollPatched?: boolean }).__scrollPatched) return
        ;(node as HTMLDivElement & { __scrollPatched?: boolean }).__scrollPatched = true
        let offset = 0
        Object.defineProperty(node, 'scrollHeight', { configurable: true, value: 1000 })
        Object.defineProperty(node, 'clientHeight', { configurable: true, value: 300 })
        Object.defineProperty(node, 'scrollTop', {
          configurable: true,
          get: () => offset,
          set: (value: number) => {
            offset = Math.max(0, Math.min(value, 700))
          }
        })
      }}
      data-testid={testId}
      data-setting-container=""
    />
  )
}

vi.mock('../pages/settings/ProviderSettings', () => ({
  ProviderList: () => {
    const [selected, setSelected] = React.useState('conn-1')
    const [term, setTerm] = React.useState('')
    return (
      <div data-testid="provider-stub">
        <button data-testid="select-second" onClick={() => setSelected('conn-2')}>
          second
        </button>
        <span data-testid="selected-connection">{selected}</span>
        <input data-testid="connection-search" value={term} onChange={(event) => setTerm(event.target.value)} />
        <ScrollSurface testId="provider-scroll" />
      </div>
    )
  }
}))

function DefaultSettingsProbe() {
  const location = useLocation()
  React.useEffect(() => {
    probe().effects += 1
    return () => {
      probe().cleanups += 1
    }
  }, [])
  return (
    <div data-testid="data-stub">
      <span data-testid="data-location">{location.pathname}</span>
      <ScrollSurface testId="data-scroll" />
    </div>
  )
}

vi.mock('../pages/settings/DataSettings/DataSettings', () => ({
  default: DefaultSettingsProbe
}))

vi.mock('../pages/settings/AboutSettings', () => ({ default: () => <ScrollSurface testId="about-stub" /> }))
vi.mock('../pages/settings/GeneralSettings', () => ({ default: () => <ScrollSurface testId="general-stub" /> }))
vi.mock('../pages/settings/ModelSettings/ModelSettings', () => ({
  default: () => <ScrollSurface testId="model-stub" />
}))
vi.mock('../pages/settings/ShortcutSettings', () => ({ default: () => <ScrollSurface testId="shortcut-stub" /> }))
vi.mock('../pages/settings/ToolSettings/ApiServerSettings', () => ({
  ApiServerSettings: () => <ScrollSurface testId="api-server-stub" />
}))

import { getLastSettingsCategoryRoute, resetSettingsSessionMemory } from '../pages/settings/settingsSessionMemory'
import { AppRoutes } from '../Router'

let navigateFn: ((to: string) => void) | null = null
const NavProbe = () => {
  navigateFn = useNavigate()
  return null
}

const renderApp = (entry = '/') =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <NavProbe />
      <LocationProbe />
      <Routes>
        <Route path="/settings/*" element={<LocationEcho />} />
      </Routes>
      <AppRoutes />
    </MemoryRouter>
  )

// Tiny probes kept as components so the global path is observable without
// coupling to the settings host's forced internal location.
const LocationProbe = () => <div data-testid="global-location">{useLocationProbe()}</div>
const useLocationProbe = () => useLocation().pathname
const LocationEcho = () => <span data-testid="settings-route-probe">{useLocationProbe()}</span>

const go = (path: string) => act(() => navigateFn?.(path))
const reopenSettings = () => go(getLastSettingsCategoryRoute() ?? '/settings/provider')

beforeEach(() => {
  resetSettingsSessionMemory()
  probe().effects = 0
  probe().cleanups = 0
  document.body.innerHTML = ''
})

afterEach(() => {
  cleanup()
})

describe('Router — resident settings page across close/reopen', () => {
  it('keeps section, connection, search text and scroll, and stops hidden effects', async () => {
    renderApp('/')

    go('/settings/provider')
    expect(await screen.findByTestId('provider-stub')).toBeInTheDocument()
    expect(getLastSettingsCategoryRoute()).toBe('/settings/provider')

    fireEvent.click(screen.getByTestId('select-second'))
    expect(screen.getByTestId('selected-connection')).toHaveTextContent('conn-2')
    fireEvent.change(screen.getByTestId('connection-search'), { target: { value: 'keyword' } })
    expect(screen.getByTestId('connection-search')).toHaveValue('keyword')

    go('/settings/data/webdav')
    await waitFor(() => expect(screen.getByTestId('data-location')).toHaveTextContent('/settings/data/webdav'))
    const dataNode = screen.getByTestId('data-stub')
    const dataScroll = screen.getByTestId('data-scroll')
    dataScroll.scrollTop = 130
    fireEvent.scroll(dataScroll)
    expect(screen.getByTestId('provider-stub')).not.toBeVisible()
    expect(probe().effects).toBe(1)

    // Close: global route returns to chat; the host only hides the settings UI.
    go('/')
    await waitFor(() => expect(screen.getByTestId('settings-page')).not.toBeVisible())
    expect(screen.getByTestId('global-location')).toHaveTextContent('/')
    expect(screen.getByTestId('data-stub')).toBe(dataNode)
    expect(screen.getByTestId('data-location')).toHaveTextContent('/settings/data/webdav')
    expect(dataScroll.scrollTop).toBe(130)
    expect(getLastSettingsCategoryRoute()).toBe('/settings/data/webdav')
    await waitFor(() => expect(probe().cleanups).toBe(1))

    // Generic reopen goes to the remembered full section path, not provider.
    reopenSettings()
    await waitFor(() => expect(screen.getByTestId('settings-page')).toBeVisible())
    expect(screen.getByTestId('data-location')).toHaveTextContent('/settings/data/webdav')
    expect(screen.getByTestId('data-scroll').scrollTop).toBe(130)
    await waitFor(() => expect(probe().effects).toBe(2))

    // Command-style deep link to a provider section is consumed by the live page.
    go('/settings/provider')
    await waitFor(() => expect(screen.getByTestId('provider-stub')).toBeVisible())
    expect(screen.getByTestId('selected-connection')).toHaveTextContent('conn-2')
    expect(screen.getByTestId('connection-search')).toHaveValue('keyword')
  })
})
