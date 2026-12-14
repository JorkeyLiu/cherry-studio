import { useTheme } from '@renderer/context/ThemeProvider'
import type { FC, ReactElement } from 'react'
import { Route, Routes } from 'react-router-dom'
import styled from 'styled-components'

import { SettingContainer } from '..'
import BasicDataSettings from './BasicDataSettings'
import { DATA_SECTION_LINKS, type DataSectionKey } from './dataSectionLinks'
import ExportOptionsSettings from './ExportOptionsSettings'
import LocalBackupSettings from './LocalBackupSettings'
import S3Settings from './S3Settings'
import WebDavSettings from './WebDavSettings'

/**
 * Data settings content inside the bounded settings dialog.
 *
 * Section navigation lives in the settings rail's expandable data branch
 * (see dataSectionLinks, the single source for keys/segments/titles/icons);
 * this surface only renders the selected section's panel full-width, starting
 * directly at the panel's own page head. Nested routes make the full pathname
 * the section location, so session scroll memory stays per section.
 */
const SECTION_PANELS: Record<DataSectionKey, ReactElement> = {
  data: <BasicDataSettings />,
  local_backup: <LocalBackupSettings />,
  webdav: <WebDavSettings />,
  s3: <S3Settings />,
  export_options: <ExportOptionsSettings />
}

const DATA_SECTIONS = DATA_SECTION_LINKS.map((section) => ({
  ...section,
  panel: SECTION_PANELS[section.key]
}))

const INDEX_SECTION = DATA_SECTIONS[0]

const DataSettings: FC = () => {
  const { theme } = useTheme()

  return (
    <Container data-testid="data-settings">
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
  flex-direction: column;
  flex: 1;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
`

const Pane = styled(SettingContainer)`
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
`

export default DataSettings
