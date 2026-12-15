import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { showErrorDetailPopup } from '@renderer/components/ErrorDetailModal'
import { type HealthResult, HealthStatusIndicator } from '@renderer/components/HealthStatusIndicator'
import { HStack } from '@renderer/components/Layout'
import ModelIdWithTags from '@renderer/components/ModelIdWithTags'
import { useModelMetadataStatus } from '@renderer/hooks/useModelMetadataStatus'
import type { Model, Provider } from '@renderer/types'
import type { ModelWithStatus } from '@renderer/types/healthCheck'
import { HealthStatus } from '@renderer/types/healthCheck'
import { maskApiKey } from '@renderer/utils/api'
import { resolveSupportedInputModalities } from '@renderer/utils/inputModalities'
import { getModelPresentation } from '@renderer/utils/modelPresentation'
import { Button, Tooltip } from 'antd'
import { Bolt, Minus } from 'lucide-react'
import React, { memo, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

interface ModelListItemProps {
  ref?: React.RefObject<HTMLDivElement>
  model: Model
  /** Owning provider: avatar shows its exact models.dev logo, else the model initial. */
  provider?: Provider | null
  modelStatus: ModelWithStatus | undefined
  showIdentifier?: boolean
  disabled?: boolean
  onEdit: (model: Model) => void
  onRemove: (model: Model) => void
}

const ModelListItem: React.FC<ModelListItemProps> = ({
  ref,
  model,
  provider,
  modelStatus,
  showIdentifier = false,
  disabled,
  onEdit,
  onRemove
}) => {
  // Name+ID visibility is decided by the shared row presentation
  // (`ModelIdWithTags`) from the resolved display name; this caller only
  // forwards its own duplicate-name intent.
  const effectiveShowIdentifier = showIdentifier
  const { t } = useTranslation()
  const isChecking = modelStatus?.checking === true

  // One reactive display projection for this row. Name, tags, and logo all
  // read from this result; children never re-run the display match.
  const metadataStatus = useModelMetadataStatus()
  const presentation = useMemo(
    () => getModelPresentation(model, provider),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- metadataStatus re-reads the module snapshot after a cached transition
    [model, provider, metadataStatus]
  )
  const modalities = useMemo(() => resolveSupportedInputModalities(presentation.effective), [presentation.effective])

  const healthResults = useMemo(
    () =>
      modelStatus?.keyResults?.map((kr) => ({
        status: kr.status,
        latency: kr.latency,
        error: kr.error,
        label: maskApiKey(kr.key)
      })) || [],
    [modelStatus?.keyResults]
  )

  const hasFailedResult = useMemo(() => healthResults.some((r) => r.status === HealthStatus.FAILED), [healthResults])

  const handleErrorClick = useMemo(() => {
    if (!hasFailedResult) return undefined
    return (result: HealthResult) => {
      if (result.error) {
        showErrorDetailPopup({ error: result.error })
      }
    }
  }, [hasFailedResult])

  const handleEdit = useCallback(() => {
    onEdit(model)
  }, [model, onEdit])

  const handleRemove = useCallback(() => {
    onRemove(model)
  }, [model, onRemove])

  return (
    <>
      {/* Serving ids are long: keep the row text selectable so the full id can be copied by selection, with no copy button. */}
      <ListItem ref={ref} className="selectable">
        <HStack alignItems="center" gap={10} style={{ flex: 1 }}>
          <ModelAvatar model={model} provider={provider} canonicalLab={presentation.lab ?? null} size={24} />
          <ModelIdWithTags
            model={model}
            provider={provider}
            presentation={presentation}
            modalities={modalities}
            showIdentifier={effectiveShowIdentifier}
            style={{
              flex: 1,
              width: 0,
              overflow: 'hidden'
            }}
          />
        </HStack>
        <HStack alignItems="center" gap={6}>
          <HealthStatusIndicator
            results={healthResults}
            loading={isChecking}
            showLatency
            onErrorClick={handleErrorClick}
          />
          <HStack alignItems="center" gap={0}>
            <Tooltip title={t('models.edit')} mouseLeaveDelay={0}>
              <Button
                type="text"
                className="settings-icon-btn"
                onClick={handleEdit}
                disabled={disabled}
                icon={<Bolt size={14} />}
              />
            </Tooltip>
            <Tooltip title={t('settings.models.manage.remove_model')} mouseLeaveDelay={0}>
              <Button
                type="text"
                className="settings-icon-btn"
                onClick={handleRemove}
                disabled={disabled}
                icon={<Minus size={14} />}
              />
            </Tooltip>
          </HStack>
        </HStack>
      </ListItem>
    </>
  )
}

const ListItem = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 10px;
  box-sizing: border-box;
  padding: 4px 8px;
  border-radius: var(--surface-radius-sm);
  background: transparent;
  color: var(--color-text);
  font-size: 14px;
  line-height: 1;
  transition: background 0.16s ease;

  &:hover {
    background: var(--color-list-item-hover);
  }
`

export default memo(ModelListItem)
