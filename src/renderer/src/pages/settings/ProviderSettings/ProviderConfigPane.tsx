import { adaptProvider } from '@renderer/aiCore/provider/providerConfig'
import { showErrorDetailPopup } from '@renderer/components/ErrorDetailModal'
import { LoadingIcon } from '@renderer/components/Icons'
import { ApiKeyListPopup } from '@renderer/components/Popups/ApiKeyListPopup'
import Selector from '@renderer/components/Selector'
import { HelpTooltip } from '@renderer/components/TooltipIcons'
import { isRerankModel } from '@renderer/config/models'
import { useProvider } from '@renderer/hooks/useProvider'
import { useTimer } from '@renderer/hooks/useTimer'
import { checkApi } from '@renderer/services/ApiService'
import type { ApiKeyConnectivity } from '@renderer/types/healthCheck'
import { HealthStatus } from '@renderer/types/healthCheck'
import { formatApiHost, formatApiKeys, getFancyProviderName, validateApiHost } from '@renderer/utils'
import { serializeHealthCheckError } from '@renderer/utils/error'
import {
  isAnthropicProvider,
  isGeminiProvider,
  isOpenAICompatibleProvider,
  isOpenAIProvider
} from '@renderer/utils/provider'
import { Button, Input, Space, Tooltip } from 'antd'
import { debounce, isEmpty } from 'lodash'
import { Check, Settings2, TriangleAlert } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { SettingHelpText, SettingHelpTextRow, settingsGroupPanelCss, SettingSubtitle } from '..'
import CustomHeaderPopup from './CustomHeaderPopup'
import SelectProviderModelPopup from './SelectProviderModelPopup'

interface Props {
  providerId: string
}

type HostField = 'apiHost' | 'anthropicApiHost'

/**
 * Connection configuration section of provider settings: API key (autosaved
 * with a short debounce) and request host — the "two rows" of connection
 * configuration. The section owns exactly one set of local edit state; the
 * model list below renders as a sibling in the same continuous pane, so
 * editing here never remounts this section or discards pending edits.
 */
const ProviderConfigPane: FC<Props> = ({ providerId }) => {
  const { provider, models, updateProvider } = useProvider(providerId)
  const [apiHost, setApiHost] = useState(provider.apiHost)
  const [anthropicApiHost, setAnthropicHost] = useState<string | undefined>(provider.anthropicApiHost)
  const [activeHostField, setActiveHostField] = useState<HostField>('apiHost')
  const { t, i18n } = useTranslation()
  const { setTimeoutTimer } = useTimer()

  const fancyProviderName = getFancyProviderName(provider)

  const [localApiKey, setLocalApiKey] = useState(provider.apiKey)
  const [apiKeyConnectivity, setApiKeyConnectivity] = useState<ApiKeyConnectivity>({
    status: HealthStatus.NOT_CHECKED,
    checking: false
  })

  // Store callbacks in ref to avoid recreating debounce function when dependencies change
  const callbacks = { updateProvider }
  const callbacksRef = useRef(callbacks)
  callbacksRef.current = callbacks

  const debouncedUpdateApiKey = useMemo(
    () =>
      debounce((value: string) => {
        const { updateProvider } = callbacksRef.current
        const formattedKey = formatApiKeys(value)
        updateProvider({ apiKey: formattedKey })
      }, 150),
    []
  )

  // Track whether update comes from external source to avoid loops
  const isExternalUpdateRef = useRef(false)

  // Sync provider.apiKey to localApiKey and reset connectivity status
  useEffect(() => {
    // Cancel any pending debounce calls to prevent old values from overwriting new ones
    debouncedUpdateApiKey.cancel()
    isExternalUpdateRef.current = true
    setLocalApiKey(provider.apiKey)
    setApiKeyConnectivity({ status: HealthStatus.NOT_CHECKED })
  }, [provider.apiKey, debouncedUpdateApiKey])

  // Sync localApiKey to provider.apiKey (debounced)
  // Only trigger on user input, not on external updates
  useEffect(() => {
    if (isExternalUpdateRef.current) {
      isExternalUpdateRef.current = false
      return
    }
    if (localApiKey !== provider.apiKey) {
      debouncedUpdateApiKey(localApiKey)
    }
  }, [localApiKey, provider.apiKey, debouncedUpdateApiKey])

  // Flush pending updates on unmount to prevent data loss
  useEffect(() => {
    return () => {
      debouncedUpdateApiKey.flush()
    }
  }, [debouncedUpdateApiKey])

  const isApiKeyConnectable = useMemo(() => {
    return apiKeyConnectivity.status === 'success'
  }, [apiKeyConnectivity])

  const onUpdateApiHost = () => {
    if (!validateApiHost(apiHost)) {
      setApiHost(provider.apiHost)
      window.toast.error(t('settings.provider.api_host_no_valid'))
      return
    }
    if (apiHost.trim()) {
      updateProvider({ apiHost })
    } else {
      setApiHost(provider.apiHost)
    }
  }

  const onUpdateAnthropicHost = () => {
    const trimmedHost = anthropicApiHost?.trim()

    if (trimmedHost) {
      updateProvider({ anthropicApiHost: trimmedHost })
      setAnthropicHost(trimmedHost)
    } else {
      updateProvider({ anthropicApiHost: undefined })
      setAnthropicHost(undefined)
    }
  }

  const openApiKeyList = async () => {
    if (localApiKey !== provider.apiKey) {
      updateProvider({ apiKey: formatApiKeys(localApiKey) })
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    await ApiKeyListPopup.show({
      providerId: provider.id,
      title: `${fancyProviderName} ${t('settings.provider.api.key.list.title')}`
    })
  }

  const onCheckApi = async () => {
    const formattedLocalKey = formatApiKeys(localApiKey)

    // 如果存在多个密钥，直接打开管理窗口
    if (formattedLocalKey.includes(',')) {
      await openApiKeyList()
      return
    }

    const modelsToCheck = models.filter((model) => !isRerankModel(model))

    if (isEmpty(modelsToCheck)) {
      window.toast.error({
        timeout: 5000,
        title: t('settings.provider.no_models_for_check')
      })
      return
    }

    const model = await SelectProviderModelPopup.show({ provider })

    if (!model) {
      window.toast.error(i18n.t('message.error.enter.model'))
      return
    }

    try {
      setApiKeyConnectivity((prev) => ({ ...prev, checking: true, status: HealthStatus.NOT_CHECKED }))
      await checkApi({ ...provider, apiHost, apiKey: formattedLocalKey }, model)

      window.toast.success({
        timeout: 2000,
        title: i18n.t('message.api.connection.success')
      })

      setApiKeyConnectivity((prev) => ({ ...prev, status: HealthStatus.SUCCESS }))

      setTimeoutTimer(
        'onCheckApi',
        () => {
          setApiKeyConnectivity((prev) => ({ ...prev, status: HealthStatus.NOT_CHECKED }))
        },
        3000
      )
    } catch (error: unknown) {
      window.toast.error({
        timeout: 8000,
        title: i18n.t('message.api.connection.failed')
      })

      const serializedError = serializeHealthCheckError(error)

      setApiKeyConnectivity((prev) => ({ ...prev, status: HealthStatus.FAILED, error: serializedError }))
    } finally {
      setApiKeyConnectivity((prev) => ({ ...prev, checking: false }))
    }
  }

  const hostPreview = () => {
    const formattedApiHost = adaptProvider({ provider: { ...provider, apiHost } }).apiHost

    if (isOpenAICompatibleProvider(provider)) {
      return formattedApiHost + '/chat/completions'
    }

    if (isAnthropicProvider(provider)) {
      return formattedApiHost + '/messages'
    }

    if (isGeminiProvider(provider)) {
      return formattedApiHost + '/models'
    }
    if (isOpenAIProvider(provider)) {
      return formattedApiHost + '/responses'
    }
    return formattedApiHost
  }

  // API key 连通性检查状态指示器，目前仅在失败时显示
  const renderStatusIndicator = () => {
    if (apiKeyConnectivity.checking || apiKeyConnectivity.status !== HealthStatus.FAILED) {
      return null
    }

    return (
      <>
        <Tooltip title={apiKeyConnectivity.error?.message || t('settings.models.check.failed')}>
          <TriangleAlert
            size={16}
            color="var(--color-status-warning)"
            style={{ cursor: 'pointer' }}
            onClick={() => showErrorDetailPopup({ error: apiKeyConnectivity.error })}
          />
        </Tooltip>
      </>
    )
  }

  useEffect(() => {
    setApiHost(provider.apiHost)
  }, [provider.apiHost, provider.id])

  useEffect(() => {
    setAnthropicHost(provider.anthropicApiHost)
  }, [provider.anthropicApiHost])

  // Custom-connection product: the Anthropic-compatible host is a
  // per-connection stored option. Any OpenAI-family connection may configure
  // it; no built-in brand id list is consulted.
  const canConfigureAnthropicHost = useMemo(() => {
    return provider.type === 'openai' || provider.type === 'openai-response'
  }, [provider.type])

  const anthropicHostPreview = useMemo(() => {
    const rawHost = anthropicApiHost ?? provider.anthropicApiHost
    // AI SDK uses the baseURL with /v1, then appends /messages
    const normalizedHost = formatApiHost(rawHost)

    return `${normalizedHost}/messages`
  }, [anthropicApiHost, provider.anthropicApiHost])

  const hostSelectorOptions = useMemo(() => {
    const options: { value: HostField; label: string }[] = [
      { value: 'apiHost', label: t('settings.provider.api_host') }
    ]

    if (canConfigureAnthropicHost) {
      options.push({ value: 'anthropicApiHost', label: t('settings.provider.anthropic_api_host') })
    }

    return options
  }, [canConfigureAnthropicHost, t])

  useEffect(() => {
    if (!canConfigureAnthropicHost && activeHostField === 'anthropicApiHost') {
      setActiveHostField('apiHost')
    }
  }, [canConfigureAnthropicHost, activeHostField])

  const hostSelectorTooltip =
    activeHostField === 'anthropicApiHost'
      ? t('settings.provider.anthropic_api_host_tooltip')
      : t('settings.provider.api_host_tooltip')

  return (
    <ConfigBody data-testid="provider-config-body">
      <>
        <SettingSubtitle
          style={{
            marginTop: 5,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between'
          }}>
          <span>{t('settings.provider.api_key.label')}</span>
          <Tooltip title={t('settings.provider.api.key.list.open')} mouseEnterDelay={0.5}>
            <Button
              type="text"
              className="settings-icon-btn"
              onClick={openApiKeyList}
              icon={<Settings2 size={16} />}
              aria-label={t('settings.provider.api.key.list.open')}
            />
          </Tooltip>
        </SettingSubtitle>
        <Space.Compact style={{ width: '100%', marginTop: 5 }}>
          <Input.Password
            value={localApiKey}
            placeholder={t('settings.provider.api_key.label')}
            onChange={(e) => setLocalApiKey(e.target.value)}
            spellCheck={false}
            disabled={provider.apiOptions?.requiresApiKey === false}
            autoFocus={provider.enabled && provider.apiKey === '' && provider.apiOptions?.requiresApiKey !== false}
            suffix={renderStatusIndicator()}
          />
          <Button
            type={isApiKeyConnectable ? 'primary' : 'default'}
            ghost={isApiKeyConnectable}
            onClick={onCheckApi}
            disabled={!apiHost || apiKeyConnectivity.checking}>
            {apiKeyConnectivity.checking ? (
              <LoadingIcon />
            ) : apiKeyConnectivity.status === 'success' ? (
              <Check size={16} className="lucide-custom" />
            ) : (
              t('settings.provider.check')
            )}
          </Button>
        </Space.Compact>
        <SettingHelpTextRow style={{ justifyContent: 'flex-end' }}>
          <SettingHelpText>{t('settings.provider.api_key.tip')}</SettingHelpText>
        </SettingHelpTextRow>
      </>
      <>
        {/* marginTop 1 + preceding help row's 12px bottom padding = 13px gap, same as label→input (8px label margin + 5px input margin) */}
        <SettingSubtitle
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 1 }}>
          <div className="flex items-center gap-1">
            <Tooltip title={hostSelectorTooltip} mouseEnterDelay={0.3}>
              <div>
                <Selector
                  size={14}
                  value={activeHostField}
                  onChange={(value) => setActiveHostField(value)}
                  options={hostSelectorOptions}
                  style={{ paddingLeft: 1, fontWeight: 'bold' }}
                  placement="bottomLeft"
                />
              </div>
            </Tooltip>
            <HelpTooltip title={t('settings.provider.api.url.tip')}></HelpTooltip>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <Button
              type="text"
              className="settings-icon-btn"
              onClick={() => CustomHeaderPopup.show({ provider })}
              icon={<Settings2 size={16} />}
            />
          </div>
        </SettingSubtitle>
        {activeHostField === 'apiHost' && (
          <>
            <Space.Compact style={{ width: '100%', marginTop: 5 }}>
              <Input
                value={apiHost}
                placeholder={t('settings.provider.api_host')}
                onChange={(e) => setApiHost(e.target.value)}
                onBlur={onUpdateApiHost}
              />
            </Space.Compact>
            {/* paddingTop separates the preview line from the host box by the
                pane's 4px vertical rhythm (the anthropic preview row's gap);
                the shared help row otherwise sits flush under the input. */}
            <SettingHelpTextRow style={{ justifyContent: 'space-between', paddingTop: 4 }}>
              <SettingHelpText
                style={{
                  marginLeft: 6,
                  marginRight: '1em',
                  whiteSpace: 'break-spaces',
                  wordBreak: 'break-all'
                }}>
                {t('settings.provider.api_host_preview', { url: hostPreview() })}
              </SettingHelpText>
            </SettingHelpTextRow>
          </>
        )}

        {activeHostField === 'anthropicApiHost' && canConfigureAnthropicHost && (
          <>
            <Space.Compact style={{ width: '100%', marginTop: 5 }}>
              <Input
                value={anthropicApiHost ?? ''}
                placeholder={t('settings.provider.anthropic_api_host')}
                onChange={(e) => setAnthropicHost(e.target.value)}
                onBlur={onUpdateAnthropicHost}
              />
            </Space.Compact>
            <SettingHelpTextRow
              style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '4px', paddingTop: 4 }}>
              <SettingHelpText style={{ marginLeft: 6, whiteSpace: 'break-spaces', wordBreak: 'break-all' }}>
                {t('settings.provider.anthropic_api_host_preview', {
                  url: anthropicHostPreview || '—'
                })}
              </SettingHelpText>
            </SettingHelpTextRow>
          </>
        )}
      </>
    </ConfigBody>
  )
}

const ConfigBody = styled.div`
  display: flex;
  flex-direction: column;
  /* Never shrink below content height: as a flex item of the column pane this
     panel sits above the model list, and flex-shrink with overflow:hidden
     (automatic minimum size 0) let a tall model list crush the panel to its
     2px rims, clipping the key/host controls out of paint entirely. */
  flex: none;
  width: 100%;
  min-width: 0;
  /* Full frame: the pane spacing above (ProviderSetting) keeps the top rim
     reading as this panel's edge, at the same strength as every other group. */
  ${settingsGroupPanelCss}

  & > div {
    padding-left: 16px;
    padding-right: 16px;
  }

  & > div:first-child {
    padding-top: 12px;
  }

  & > div:last-child {
    padding-bottom: 12px;
  }

  /* Compact segments take their tier faces from ant.css (inset inputs) and
     the settings scope (bright buttons, seams, outer corners); only the
     joined container clipping stays local. */
  && .ant-space-compact {
    overflow: hidden;
    border-radius: var(--surface-radius-md);
  }

  /* The host field selector is a section label here (like the API-key label
     above it), not a settings-row control: drop the settings-wide Selector
     box (fill/min size/radius) so it reads as plain bold text with its
     chevron affordance, at the same weight as the API-key label. Scoped to
     this pane only — row selectors elsewhere keep their tonal box. */
  &&& [data-selector-label] {
    min-width: 0;
    min-height: 0;
    padding: 0 2px 0 0;
    border: none;
    border-radius: 0;
    background: transparent;
  }

  &&& [data-selector-label]:hover {
    background: transparent;
  }
`

export default ProviderConfigPane
