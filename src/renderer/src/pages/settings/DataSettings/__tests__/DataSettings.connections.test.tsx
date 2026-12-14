/**
 * Data Settings connection/export surface.
 *
 * Guards what the page still offers: the retained built-in sections (their
 * navigation lives in the settings rail's expandable data branch, covered by
 * SettingsPage.sessionMemory), the single export-options section, and the
 * absence of the removed third-party note-connection settings. The content
 * surface itself renders no section menu, tab strip or group captions.
 */

import { cleanup, render, screen } from '@testing-library/react'
import * as fs from 'fs'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@renderer/context/ThemeProvider', () => ({
  useTheme: () => ({ theme: 'dark' })
}))

vi.mock('@renderer/pages/settings', () => ({
  SettingContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingGroup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingTitle: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingDivider: () => <hr />,
  SettingRow: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingRowTitle: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingHelpText: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/store', () => ({
  useAppDispatch: () => vi.fn()
}))

vi.mock('../BasicDataSettings', () => ({ default: () => <div>basic-panel</div> }))
vi.mock('../WebDavSettings', () => ({ default: () => <div>webdav-panel</div> }))
vi.mock('../S3Settings', () => ({ default: () => <div>s3-panel</div> }))
vi.mock('../ExportOptionsSettings', () => ({ default: () => <div>export-options-panel</div> }))
vi.mock('../LocalBackupSettings', () => ({ default: () => <div>local-backup-panel</div> }))

import DataSettings from '../DataSettings'

const LocationProbe = () => {
  const { pathname } = useLocation()
  return <div data-testid="data-location">{pathname}</div>
}

const renderDataSettings = (path = '/settings/data') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/settings/data/*" element={<DataSettings />} />
      </Routes>
    </MemoryRouter>
  )

const REMOVED_CONNECTION_KEYS = ['notion', 'yuque', 'joplin', 'obsidian', 'siyuan']

/** Full path → the panel that must render for that deep link. */
const SECTION_PATHS: Array<[path: string, panelText: string]> = [
  ['/settings/data', 'basic-panel'],
  ['/settings/data/local-backup', 'local-backup-panel'],
  ['/settings/data/webdav', 'webdav-panel'],
  ['/settings/data/s3', 's3-panel'],
  ['/settings/data/export-options', 'export-options-panel']
]

const readLocale = (name: string) => JSON.parse(fs.readFileSync(`src/renderer/src/i18n/locales/${name}.json`, 'utf-8'))

afterEach(() => {
  cleanup()
})

describe('DataSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders only the selected section content, with no menu, tab strip or group captions', () => {
    renderDataSettings()

    expect(screen.getByTestId('data-settings')).toBeInTheDocument()
    expect(screen.getByText('basic-panel')).toBeInTheDocument()
    expect(screen.getByTestId('data-location')).toHaveTextContent('/settings/data')

    // Section navigation moved into the settings rail branch; the content
    // surface carries neither a menu/tab strip nor the divider captions.
    expect(screen.queryByTestId('data-settings-nav')).toBeNull()
    expect(screen.queryByTestId('data-section-data')).toBeNull()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryAllByRole('tab')).toHaveLength(0)
    for (const divider of ['basic', 'cloud_storage', 'export_settings']) {
      expect(screen.queryByText(`settings.data.divider.${divider}`)).toBeNull()
    }
  })

  it('no longer offers the retired data-sync section', () => {
    renderDataSettings()
    expect(screen.queryByTestId('data-menu-sync')).toBeNull()
    expect(screen.queryByTestId('data-section-sync')).toBeNull()
    expect(screen.queryByText('settings.sync.title')).toBeNull()
  })

  it('no longer offers external application import entry points', () => {
    renderDataSettings()
    expect(screen.queryByText('settings.data.import_settings.title')).toBeNull()
    expect(screen.queryByTestId('data-section-import_settings')).toBeNull()
    expect(screen.queryByText('settings.data.divider.import_settings')).toBeNull()
  })

  it('restores each retained section from its full path deep link', () => {
    for (const [path, panelText] of SECTION_PATHS) {
      renderDataSettings(path)
      expect(screen.getByText(panelText)).toBeInTheDocument()
      expect(screen.getByTestId('data-location')).toHaveTextContent(path)
      cleanup()
    }
  })

  it('falls back to the index panel for an unknown segment', () => {
    renderDataSettings('/settings/data/unknown')
    expect(screen.getByText('basic-panel')).toBeInTheDocument()
  })

  it('no longer offers third-party note connections as settings sections', () => {
    renderDataSettings()
    for (const brand of REMOVED_CONNECTION_KEYS) {
      expect(screen.queryByText(`settings.data.${brand}.title`)).toBeNull()
    }
    expect(screen.queryByText('settings.data.divider.third_party')).toBeNull()
    expect(screen.queryByText('settings.data.nutstore.title')).toBeNull()
  })

  it('replaces the two former export pages with one export-options section', () => {
    renderDataSettings('/settings/data/export-options')
    expect(screen.queryByText('settings.data.export_menu.title')).toBeNull()
    expect(screen.queryByText('settings.data.markdown_export.title')).toBeNull()
    // The single export-options entry now lives in the rail branch (covered by
    // SettingsPage.sessionMemory), not in this content surface.
    expect(screen.queryByText('settings.data.export_options.title')).toBeNull()
    expect(screen.getByText('export-options-panel')).toBeInTheDocument()
  })
})

describe('DataSettings locales', () => {
  it('drops the retired data-sync labels from every maintained locale', () => {
    for (const locale of ['zh-cn', 'zh-tw', 'en-us']) {
      expect(readLocale(locale).settings.sync).toBeUndefined()
    }
  })

  it('drops the Nutstore configuration namespace but keeps shared storage keys', () => {
    for (const locale of ['zh-cn', 'zh-tw', 'en-us']) {
      const settings = readLocale(locale).settings
      expect(settings.data.nutstore).toBeUndefined()
      expect(typeof settings.data.webdav.title).toBe('string')
      expect(typeof settings.data.s3.title.label).toBe('string')
      expect(typeof settings.data.local.title).toBe('string')
    }
  })

  it('carries the export-options labels in zh-cn', () => {
    const exportOptions = readLocale('zh-cn').settings.data.export_options
    expect(exportOptions.title).toBe('话题导出选项')
    expect(exportOptions.include_thinking.title).toBe('包含思考内容')
    expect(typeof exportOptions.path_placeholder).toBe('string')
  })
})
