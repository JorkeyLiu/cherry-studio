import { useTheme } from '@renderer/context/ThemeProvider'
import { ModelList } from '@renderer/pages/settings/ProviderSettings/ModelList'
import { type FC, Fragment, useEffect, useRef } from 'react'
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
 *
 * The scroll container (ProviderPane) is persistent across connections: only
 * the keyed fragment below remounts when the connection changes. That keeps
 * one scroller node for the settings page's per-route scroll memory (its
 * listener never goes stale), and a connection switch explicitly returns the
 * content to the top so the configuration sections are in view instead of
 * stranding the user mid-model-list. Route-level memory is untouched: the
 * reset scrolls the live container, whose scroll events the settings page
 * records as the route's current position, and on first entry the parent
 * restore runs after this mount effect and still applies the remembered
 * offset for the route.
 */
const ProviderSetting: FC<Props> = ({ providerId }) => {
  const { theme } = useTheme()
  const paneRef = useRef<HTMLDivElement>(null)
  const mountedForRef = useRef(providerId)

  useEffect(() => {
    if (mountedForRef.current === providerId) return
    mountedForRef.current = providerId
    if (paneRef.current) paneRef.current.scrollTop = 0
  }, [providerId])

  return (
    <ProviderPane ref={paneRef} theme={theme} data-testid="provider-content">
      <Fragment key={providerId}>
        <ProviderConfigPane providerId={providerId} />
        <ModelList providerId={providerId} />
      </Fragment>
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
