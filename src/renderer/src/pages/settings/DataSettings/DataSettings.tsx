import { CloudServerOutlined, CloudSyncOutlined } from '@ant-design/icons'
import DividerWithText from '@renderer/components/DividerWithText'
import ListItem from '@renderer/components/ListItem'
import Scrollbar from '@renderer/components/Scrollbar'
import { useTheme } from '@renderer/context/ThemeProvider'
import { FileText, FolderCog } from 'lucide-react'
import type { FC } from 'react'
import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import styled from 'styled-components'

import { SettingContainer } from '..'
import BasicDataSettings from './BasicDataSettings'
import ExportOptionsSettings from './ExportOptionsSettings'
import LocalBackupSettings from './LocalBackupSettings'
import S3Settings from './S3Settings'
import WebDavSettings from './WebDavSettings'

/**
 * Data settings inside the bounded settings dialog: a compact section rail
 * (data/local backup/webdav/s3/export) plus the selected section's content
 * next to it. The rail and the content are visible at once; the rail never
 * becomes a full-width page and no scroll region is sized by the viewport.
 *
 * One descriptor array owns section keys, group dividers, menu labels and
 * content panels. Nested routes make the full pathname the section location,
 * so the session scroll memory can be kept per section.
 */
const SECTION_GROUPS = [
  { key: 'basic', titleKey: 'settings.data.divider.basic' },
  { key: 'cloud_storage', titleKey: 'settings.data.divider.cloud_storage' },
  { key: 'export_settings', titleKey: 'settings.data.divider.export_settings' }
] as const

const DATA_SECTIONS = [
  {
    key: 'data',
    group: 'basic',
    segment: '',
    titleKey: 'settings.data.data.title',
    icon: <FolderCog size={16} />,
    panel: <BasicDataSettings />
  },
  {
    key: 'local_backup',
    group: 'cloud_storage',
    segment: 'local-backup',
    titleKey: 'settings.data.local.title',
    icon: <FolderCog size={16} />,
    panel: <LocalBackupSettings />
  },
  {
    key: 'webdav',
    group: 'cloud_storage',
    segment: 'webdav',
    titleKey: 'settings.data.webdav.title',
    icon: <CloudSyncOutlined style={{ fontSize: 16 }} />,
    panel: <WebDavSettings />
  },
  {
    key: 's3',
    group: 'cloud_storage',
    segment: 's3',
    titleKey: 'settings.data.s3.title.label',
    icon: <CloudServerOutlined style={{ fontSize: 16 }} />,
    panel: <S3Settings />
  },
  {
    key: 'export_options',
    group: 'export_settings',
    segment: 'export-options',
    titleKey: 'settings.data.export_options.title',
    icon: <FileText size={16} />,
    panel: <ExportOptionsSettings />
  }
] as const

type DataSectionKey = (typeof DATA_SECTIONS)[number]['key']

const INDEX_SECTION = DATA_SECTIONS[0]

const activeSectionKeyFor = (pathname: string): DataSectionKey => {
  const segment =
    pathname
      .replace(/^\/settings\/data\/?/, '')
      .split('/')
      .filter(Boolean)[0] ?? ''
  return DATA_SECTIONS.find((section) => section.segment === segment)?.key ?? INDEX_SECTION.key
}

const DataSettings: FC = () => {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const activeKey = activeSectionKeyFor(pathname)

  return (
    <Container data-testid="data-settings">
      <DataMenu role="navigation" aria-label={t('settings.data.title')} data-testid="data-settings-nav">
        {SECTION_GROUPS.map((group) => (
          <Fragment key={group.key}>
            <NavDivider>
              <DividerWithText text={t(group.titleKey)} style={{ margin: '8px 0' }} />
            </NavDivider>
            {DATA_SECTIONS.filter((section) => section.group === group.key).map((section) => (
              <ListItem
                key={section.key}
                title={t(section.titleKey)}
                icon={section.icon}
                titleStyle={{ fontWeight: 500 }}
                active={activeKey === section.key}
                onClick={() =>
                  navigate(section.segment ? `/settings/data/${section.segment}` : '/settings/data', {
                    replace: true
                  })
                }
                testId={`data-section-${section.key}`}
              />
            ))}
          </Fragment>
        ))}
      </DataMenu>
      <Pane theme={theme}>
        <Routes>
          {DATA_SECTIONS.map((section) =>
            section.segment ? (
              <Route key={section.key} path={section.segment} element={section.panel} />
            ) : (
              <Route key={section.key} index element={section.panel} />
            )
          )}
          <Route path="*" element={INDEX_SECTION.panel} />
        </Routes>
      </Pane>
    </Container>
  )
}

const Container = styled.div`
  display: flex;
  flex-direction: row;
  flex: 1;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
`

const DataMenu = styled(Scrollbar)`
  display: flex;
  flex-direction: column;
  flex: 0 0 160px;
  gap: 2px;
  width: 160px;
  max-width: 160px;
  min-width: 0;
  min-height: 0;
  padding: 10px 8px 16px;
  box-sizing: border-box;
  overflow-x: hidden;
  user-select: none;
  border-right: 0.5px solid var(--color-border);
`

const NavDivider = styled.div`
  flex: 0 0 auto;
  padding: 0 4px;
  overflow: hidden;
  font-size: 12px;
  white-space: nowrap;

  & > div > span {
    overflow: hidden;
    text-overflow: ellipsis;
  }
`

const Pane = styled(SettingContainer)`
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
`

export default DataSettings
