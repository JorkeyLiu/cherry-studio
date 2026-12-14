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
/**
 * Data panel probe: the real DataSettings derives its active section and
 * inner Routes from useLocation() beneath SettingsPage's per-panel Routes,
 * so the location this probe observes is exactly what selects the panel.
 */
function DataSettingsProbe() {
  const { pathname } = useLocation()
  return (
    <>
      <SettingsScrollSurface testId="data-settings-stub" />
      <div data-testid="data-panel-location">{pathname}</div>
    </>
  )
}

vi.mock('../DataSettings/DataSettings', () => ({
  default: DataSettingsProbe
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
  it('switches the resident data panel on a single in-page navigation', () => {
    renderAt('/settings/data')
    expect(screen.getByTestId('data-settings-stub')).toBeInTheDocument()
    expect(screen.getByTestId('data-panel-location')).toHaveTextContent('/settings/data')

    // Exactly one navigation, as one click on a data-section tab: the global
    // location and the panel's own location must agree on the same commit,
    // with no waitFor and no second click to force a catch-up render.
    go('/settings/data/webdav')
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/data/webdav')
    expect(screen.getByTestId('data-panel-location')).toHaveTextContent('/settings/data/webdav')

    go('/settings/data/s3')
    expect(screen.getByTestId('data-panel-location')).toHaveTextContent('/settings/data/s3')
  })
  // Rail data branch: section links moved out of the data content surface into
  // the settings rail. testid -> rail title key -> full path they must reach.
  const DATA_SECTION_CASES: Array<[testId: string, titleKey: string, path: string]> = [
    ['data-section-data', 'settings.data.data.title', '/settings/data'],
    ['data-section-local_backup', 'settings.data.local.title', '/settings/data/local-backup'],
    ['data-section-webdav', 'settings.data.webdav.title', '/settings/data/webdav'],
    ['data-section-s3', 'settings.data.s3.title.label', '/settings/data/s3'],
    ['data-section-export_options', 'settings.data.export_options.title', '/settings/data/export-options']
  ]

  it('expands the data branch in the rail with every retained section and marks the deep-linked one active', () => {
    renderAt('/settings/data/webdav')

    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'settings.data.title' })).toBeInTheDocument()
    for (const [testId, titleKey] of DATA_SECTION_CASES) {
      expect(screen.getByTestId(testId)).toBeInTheDocument()
      expect(screen.getByText(titleKey)).toBeInTheDocument()
    }
    // The divider captions are gone from the rail branch too.
    for (const divider of ['basic', 'cloud_storage', 'export_settings']) {
      expect(screen.queryByText(`settings.data.divider.${divider}`)).toBeNull()
    }

    expect(screen.getByTestId('data-section-webdav').className).toContain('active')
    for (const [testId] of DATA_SECTION_CASES) {
      if (testId !== 'data-section-webdav') {
        expect(screen.getByTestId(testId).className).not.toContain('active')
      }
    }
    expect(screen.getByTestId('data-panel-location')).toHaveTextContent('/settings/data/webdav')
  })

  it('switches the data section on a single click of a rail sub-item', () => {
    renderAt('/settings/data')
    expect(screen.getByTestId('data-panel-location')).toHaveTextContent('/settings/data')

    for (const [testId, , path] of DATA_SECTION_CASES) {
      fireEvent.click(screen.getByTestId(testId))

      // One click, same commit: global location, panel location and the
      // active marker all agree with no waitFor and no second click.
      expect(screen.getByTestId('location')).toHaveTextContent(path)
      expect(screen.getByTestId('data-panel-location')).toHaveTextContent(path)
      expect(screen.getByTestId(testId).className).toContain('active')
      for (const [otherTestId] of DATA_SECTION_CASES) {
        if (otherTestId !== testId) {
          expect(screen.getByTestId(otherTestId).className).not.toContain('active')
        }
      }
    }
  })

  it('opens both rail branches by default on a non-branch page', () => {
    renderAt('/settings/general')
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('data-section-webdav')).toBeInTheDocument()
    expect(screen.getByTestId('model-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('model-section-provider')).toBeInTheDocument()
    expect(screen.getByTestId('data-settings-toggle')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('model-settings-toggle')).toHaveAttribute('aria-expanded', 'true')
  })

  it('collapses a default-open branch manually from another page without navigating', () => {
    renderAt('/settings/general')
    fireEvent.click(screen.getByTestId('data-settings-toggle'))
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/general')
    expect(screen.queryByTestId('data-settings-nav')).toBeNull()
    expect(screen.getByTestId('data-settings-toggle')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('model-settings-nav')).toBeInTheDocument()
    // Re-opening is independent and also does not navigate.
    fireEvent.click(screen.getByTestId('data-settings-toggle'))
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/general')
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('data-section-webdav')).toBeInTheDocument()
  })

  it('toggles both default-open rail branches independently', () => {
    renderAt('/settings/general')
    expect(screen.getByTestId('model-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/general')

    fireEvent.click(screen.getByTestId('model-settings-toggle'))
    expect(screen.queryByTestId('model-settings-nav')).toBeNull()
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/general')

    fireEvent.click(screen.getByTestId('model-settings-toggle'))
    expect(screen.getByTestId('model-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
  })

  it('keeps a manual collapse across same-group switches and re-expands on re-entry', () => {
    renderAt('/settings/data/webdav')
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('data-settings-toggle'))
    expect(screen.queryByTestId('data-settings-nav')).toBeNull()
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/data/webdav')

    go('/settings/data/s3')
    expect(screen.queryByTestId('data-settings-nav')).toBeNull()

    go('/settings/general')
    go('/settings/data/webdav')
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
  })

  it('never marks a branch parent active; only the actual sub-item is active', () => {
    renderAt('/settings/data/webdav')
    expect(screen.getByTestId('data-settings-toggle').className).not.toContain('active')
    expect(screen.getByTestId('data-section-webdav').className).toContain('active')

    go('/settings/provider')
    expect(screen.getByTestId('model-settings-toggle').className).not.toContain('active')
    expect(screen.getByTestId('model-section-provider').className).toContain('active')
  })

  it('renders branch parents as toggle buttons, never links', () => {
    renderAt('/settings/general')
    for (const testId of ['model-settings-toggle', 'data-settings-toggle']) {
      const header = screen.getByTestId(testId)
      expect(header.tagName).toBe('BUTTON')
      expect(header.getAttribute('href')).toBeNull()
      expect(header.getAttribute('aria-expanded')).toBe('true')
      expect(header.querySelector('a')).toBeNull()
    }
    expect(screen.getByTestId('data-section-data').closest('a')).toHaveAttribute('href', '/settings/data')
    fireEvent.click(screen.getByTestId('data-settings-toggle'))
    expect(screen.queryByTestId('data-settings-nav')).toBeNull()
  })

  it('toggles expansion from icon, label and chevron clicks without navigating', () => {
    renderAt('/settings/general')
    const header = screen.getByTestId('data-settings-toggle')
    const svgs = header.querySelectorAll('svg')
    expect(svgs.length).toBeGreaterThanOrEqual(2)

    // Both branches start expanded; each whole-row surface toggles independently.
    fireEvent.click(svgs[0])
    expect(screen.queryByTestId('data-settings-nav')).toBeNull()
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/general')

    fireEvent.click(screen.getByText('settings.data.title'))
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/general')

    fireEvent.click(svgs[1])
    expect(screen.queryByTestId('data-settings-nav')).toBeNull()
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/general')
  })

  it('keeps the active marker on a childless top-level item', () => {
    renderAt('/settings/general')
    expect(screen.getByText('settings.general.label').closest('li')?.className).toContain('active')
  })

  it('expands the model branch in the rail and marks only the active sub-item', () => {
    renderAt('/settings/provider')
    expect(screen.getByTestId('model-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('model-section-provider').className).toContain('active')
    expect(screen.getByTestId('model-section-model').className).not.toContain('active')
    expect(screen.getByText('settings.provider.title')).toBeInTheDocument()
    expect(screen.getByText('settings.model')).toBeInTheDocument()
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()

    go('/settings/model')
    expect(screen.getByTestId('model-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('model-section-model').className).toContain('active')
    expect(screen.getByTestId('model-section-provider').className).not.toContain('active')
    expect(screen.getByTestId('model-settings-stub')).toBeInTheDocument()
  })

  it('switches to the provider sub-item on a single click', () => {
    renderAt('/settings/model')
    expect(screen.getByTestId('model-section-model').className).toContain('active')

    fireEvent.click(screen.getByTestId('model-section-provider'))
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/provider')
    expect(screen.getByTestId('provider-settings-stub')).toBeInTheDocument()
    expect(screen.getByTestId('model-section-provider').className).toContain('active')
    expect(screen.getByTestId('model-section-model').className).not.toContain('active')
  })

  it('keeps exactly one active rail item when both branch groups are expanded', () => {
    renderAt('/settings/data')
    expect(screen.getByTestId('data-section-data').className).toContain('active')

    // Both groups start expanded, so no toggle click is needed here.
    expect(screen.getByTestId('model-settings-nav')).toBeInTheDocument()
    expect(screen.getByTestId('data-settings-nav')).toBeInTheDocument()
    expect(document.querySelectorAll('.active')).toHaveLength(1)

    fireEvent.click(screen.getByTestId('model-section-provider'))
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/provider')
    const actives = Array.from(document.querySelectorAll('.active'))
    expect(actives).toHaveLength(1)
    expect(actives[0]).toBe(screen.getByTestId('model-section-provider'))
    expect(screen.getByTestId('data-section-data').className).not.toContain('active')

    fireEvent.click(screen.getByTestId('data-section-data'))
    expect(screen.getByTestId('location')).toHaveTextContent('/settings/data')
    const activesAfterReturn = Array.from(document.querySelectorAll('.active'))
    expect(activesAfterReturn).toHaveLength(1)
    expect(activesAfterReturn[0]).toBe(screen.getByTestId('data-section-data'))
    expect(screen.getByTestId('model-section-provider').className).not.toContain('active')
  })
})
