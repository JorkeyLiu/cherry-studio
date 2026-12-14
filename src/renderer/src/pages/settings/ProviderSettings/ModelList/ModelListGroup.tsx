import CustomCollapse from '@renderer/components/CustomCollapse'
import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'
import { settingsGroupPanelCss } from '@renderer/pages/settings'
import type { Model, Provider } from '@renderer/types'
import type { ModelWithStatus } from '@renderer/types/healthCheck'
import { Button, Flex, Tooltip } from 'antd'
import { Minus } from 'lucide-react'
import React, { memo, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import ModelListItem from './ModelListItem'

const MAX_SCROLLER_HEIGHT = 390

interface ModelListGroupProps {
  groupName: string
  models: Model[]
  provider: Provider
  duplicateModelNames: Set<string>
  /** 使用 Map 实现 O(1) 查找，替代原来的数组线性搜索 */
  modelStatusMap: Map<string, ModelWithStatus>
  defaultOpen: boolean
  disabled?: boolean
  onEditModel: (model: Model) => void
  onRemoveModel: (model: Model) => void
  onRemoveGroup: () => void
}

const ModelListGroup: React.FC<ModelListGroupProps> = ({
  groupName,
  models,
  provider,
  duplicateModelNames,
  modelStatusMap,
  defaultOpen,
  disabled,
  onEditModel,
  onRemoveModel,
  onRemoveGroup
}) => {
  const { t } = useTranslation()
  const listRef = useRef<DynamicVirtualListRef>(null)

  const handleCollapseChange = useCallback((activeKeys: string[] | string) => {
    const isNowExpanded = Array.isArray(activeKeys) ? activeKeys.length > 0 : !!activeKeys
    if (isNowExpanded) {
      // 延迟到 DOM 可见后测量
      requestAnimationFrame(() => listRef.current?.measure())
    }
  }, [])

  return (
    <CustomCollapseWrapper>
      <CustomCollapse
        defaultActiveKey={defaultOpen ? ['1'] : []}
        onChange={handleCollapseChange}
        label={
          <Flex align="center" gap={10}>
            <span style={{ fontWeight: 'bold' }}>{groupName}</span>
          </Flex>
        }
        extra={
          <Tooltip title={t('settings.models.manage.remove_whole_group')} mouseLeaveDelay={0}>
            <Button
              type="text"
              className="toolbar-item"
              icon={<Minus size={14} />}
              onClick={(e) => {
                e.stopPropagation()
                onRemoveGroup()
              }}
              disabled={disabled}
            />
          </Tooltip>
        }
        style={{ border: 'none', background: 'transparent' }}
        styles={{
          header: {
            padding: '10px 16px 4px',
            background: 'transparent',
            borderTopLeftRadius: 'var(--surface-radius-lg)',
            borderTopRightRadius: 'var(--surface-radius-lg)',
            borderBottomLeftRadius: '0px',
            borderBottomRightRadius: '0px'
          },
          body: { borderTop: 'none' }
        }}>
        <DynamicVirtualList
          ref={listRef}
          list={models}
          estimateSize={useCallback(() => 48, [])} // 40px item + 8px padding
          overscan={5}
          scrollerStyle={{
            maxHeight: `${MAX_SCROLLER_HEIGHT}px`,
            padding: '0px 6px 2px 12px',
            scrollbarGutter: 'stable'
          }}
          itemContainerStyle={{
            padding: '4px 0'
          }}>
          {(model) => (
            <ModelListItem
              model={model}
              provider={provider}
              modelStatus={modelStatusMap.get(model.id)}
              showIdentifier={duplicateModelNames.has(model.name)}
              onEdit={onEditModel}
              onRemove={onRemoveModel}
              disabled={disabled}
            />
          )}
        </DynamicVirtualList>
      </CustomCollapse>
    </CustomCollapseWrapper>
  )
}

const CustomCollapseWrapper = styled.div`
  .toolbar-item {
    transform: translateZ(0);
    will-change: opacity;
    opacity: 0;
    transition: opacity 0.2s;
  }
  &:hover .toolbar-item {
    opacity: 1;
  }

  /* One group = one tonal panel containing header and model rows; no border
     between the header and the first row, and the panel height hugs its
     content (virtual-list scroller spacing lives inside the panel). */
  && .ant-collapse,
  && .ant-collapse-content,
  && .ant-collapse-header {
    border: none;
    background: transparent;
    border-radius: var(--surface-radius-lg);
  }

  && .ant-collapse-item {
    ${settingsGroupPanelCss}
  }

  &&& .ant-collapse-content {
    /* antd's borderBase on content survives both its borderless rule and the
       styles.body borderTop (which lands on content-box); this one property
       needs priority so the header does not read as a separate box. */
    border-top: none !important;
    border-radius: 0;
  }

  && .ant-collapse-header {
    color: var(--color-text-1);
    font-size: 15px;
    font-weight: 600;
    padding: 10px 16px 4px;
  }

  && .selectable {
    border-radius: var(--surface-radius-sm);
    padding: 8px 12px;
    transition: background 0.16s ease;
  }

  && .selectable:hover {
    background: var(--color-list-item-hover);
  }

  /* Remove collapse padding; spacing lives in the virtual-list scroller. */
  .ant-collapse-content-box {
    padding: 0 !important;
  }
`

export default memo(ModelListGroup)
