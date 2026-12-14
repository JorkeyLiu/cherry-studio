import { useTheme } from '@renderer/context/ThemeProvider'
import { ModelList } from '@renderer/pages/settings/ProviderSettings/ModelList'
import type { FC } from 'react'
import styled from 'styled-components'

import { SettingContainer } from '..'
import ProviderConfigPane from './ProviderConfigPane'

interface Props {
  providerId: string
}

/**
 * Provider settings content area for the resolved connection: one continuous
 * pane, configuration sections (API key, request host) above the model list.
 *
 * The pane itself is the flow owner — `SettingContainer` is a full-width
 * vertical stack — so the existing model list toolbar and its group stack are
 * stacked blocks that span the content width, and there is no separate
 * configuration navigation or tab shell.
 */
const ProviderSetting: FC<Props> = ({ providerId }) => {
  const { theme } = useTheme()

  return (
    <ProviderPane theme={theme} data-testid="provider-content">
      <ProviderConfigPane providerId={providerId} />
      <ModelList providerId={providerId} />
    </ProviderPane>
  )
}

/* The switcher header already owns the top inset of this page; the shared
   container's 28px page-top padding would strand the config panel a blank
   band below it, so the pane starts 8px under the header (cf. DataSettings Pane). */
const ProviderPane = styled(SettingContainer)`
  padding-top: 8px;
`

export default ProviderSetting
