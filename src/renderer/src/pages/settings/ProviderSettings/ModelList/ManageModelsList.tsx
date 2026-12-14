import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import ExpandableText from '@renderer/components/ExpandableText'
import ModelIdWithTags from '@renderer/components/ModelIdWithTags'
import CustomTag from '@renderer/components/Tags/CustomTag'
import { DynamicVirtualList } from '@renderer/components/VirtualList'
import FileItem from '@renderer/pages/files/FileItem'
import type { Model, Provider } from '@renderer/types'
import { Button, Flex, Tooltip } from 'antd'
import { ChevronRight, Minus, Plus } from 'lucide-react'
import React, { memo, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { isModelInProvider } from './utils'

// 列表项类型定义
interface GroupRowData {
  type: 'group'
  groupName: string
  models: Model[]
}

interface ModelRowData {
  type: 'model'
  model: Model
  last?: boolean
}

type RowData = GroupRowData | ModelRowData

interface ManageModelsListProps {
  modelGroups: Record<string, Model[]>
  duplicateModelNames: Set<string>
  provider: Provider
  onAddModel: (model: Model) => void
  onRemoveModel: (model: Model) => void
}

const ManageModelsList: React.FC<ManageModelsListProps> = ({
  modelGroups,
  duplicateModelNames,
  provider,
  onAddModel,
  onRemoveModel
}) => {
  void duplicateModelNames
  const { t } = useTranslation()
  const [collapsedGroups, setCollapsedGroups] = useState(new Set<string>())

  const handleGroupToggle = useCallback((groupName: string) => {
    setCollapsedGroups((prev) => {
      const newSet = new Set(prev)
      if (newSet.has(groupName)) {
        newSet.delete(groupName) // 如果已折叠，则展开
      } else {
        newSet.add(groupName) // 如果已展开，则折叠
      }
      return newSet
    })
  }, [])

  // 将分组数据扁平化为单一列表，过滤掉空组
  const flatRows = useMemo(() => {
    const rows: RowData[] = []

    Object.entries(modelGroups).forEach(([groupName, models]) => {
      if (models.length > 0) {
        // 只添加非空组
        rows.push({ type: 'group', groupName, models })
        if (!collapsedGroups.has(groupName)) {
          rows.push(
            ...models.map(
              (model, index) =>
                ({
                  type: 'model',
                  model,
                  last: index === models.length - 1 ? true : undefined
                }) as const
            )
          )
        }
      }
    })

    return rows
  }, [modelGroups, collapsedGroups])

  const renderGroupTools = useCallback(
    (models: Model[]) => {
      const isAllInProvider = models.every((model) => isModelInProvider(provider, model.id))

      const handleGroupAction = () => {
        if (isAllInProvider) {
          // 移除整组
          models.filter((model) => isModelInProvider(provider, model.id)).forEach(onRemoveModel)
        } else {
          // 添加整组：通用流程，适用于所有已批准协议
          models.filter((model) => !isModelInProvider(provider, model.id)).forEach(onAddModel)
        }
      }

      return (
        <Tooltip
          destroyOnHidden
          title={
            isAllInProvider
              ? t('settings.models.manage.remove_whole_group')
              : t('settings.models.manage.add_whole_group')
          }
          mouseLeaveDelay={0}
          placement="top">
          <Button
            type="text"
            icon={isAllInProvider ? <Minus size={16} /> : <Plus size={16} />}
            onClick={(e) => {
              e.stopPropagation()
              handleGroupAction()
            }}
          />
        </Tooltip>
      )
    },
    [provider, onRemoveModel, onAddModel, t]
  )

  return (
    <DynamicVirtualList
      list={flatRows}
      estimateSize={useCallback(() => 60, [])}
      isSticky={useCallback((index: number) => flatRows[index].type === 'group', [flatRows])}
      overscan={5}
      scrollerStyle={{
        paddingRight: '10px',
        borderRadius: '8px'
      }}>
      {(row) => {
        if (row.type === 'group') {
          const isCollapsed = collapsedGroups.has(row.groupName)
          return (
            <GroupHeaderContainer isCollapsed={isCollapsed}>
              <GroupHeader isCollapsed={isCollapsed} onClick={() => handleGroupToggle(row.groupName)}>
                <Flex align="center" gap={10} style={{ flex: 1 }}>
                  <ChevronRight
                    size={16}
                    color="var(--color-text-3)"
                    strokeWidth={1.5}
                    style={{ transform: isCollapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}
                  />
                  <span style={{ fontWeight: 'bold', fontSize: '14px' }}>{row.groupName}</span>
                  <CustomTag color="#02B96B" size={10}>
                    {row.models.length}
                  </CustomTag>
                </Flex>
                {renderGroupTools(row.models)}
              </GroupHeader>
            </GroupHeaderContainer>
          )
        }

        return (
          <ModelListItem
            last={row.last}
            model={row.model}
            showIdentifier={true}
            provider={provider}
            onAddModel={onAddModel}
            onRemoveModel={onRemoveModel}
          />
        )
      }}
    </DynamicVirtualList>
  )
}

// 模型列表项组件
interface ModelListItemProps {
  model: Model
  showIdentifier: boolean
  provider: Provider
  onAddModel: (model: Model) => void
  onRemoveModel: (model: Model) => void
  last?: boolean
}

const ModelListItem: React.FC<ModelListItemProps> = memo(
  ({ model, showIdentifier, provider, onAddModel, onRemoveModel, last }) => {
    const isAdded = useMemo(() => isModelInProvider(provider, model.id), [provider, model.id])
    return (
      <ModelListItemContainer last={last}>
        <FileItem
          style={{
            backgroundColor: isAdded ? 'rgba(0, 126, 0, 0.06)' : '',
            border: 'none',
            boxShadow: 'none'
          }}
          fileInfo={{
            // Model avatar: owning provider's exact models.dev logo, else the
            // model initial. No curated model icon catalog.
            icon: <ModelAvatar model={model} provider={provider} size={32} />,
            name: <ModelIdWithTags model={model} provider={provider} showIdentifier={showIdentifier} />,
            extra: model.description && <ExpandableText text={model.description} />,
            ext: '.model',
            actions: isAdded ? (
              <Button type="text" onClick={() => onRemoveModel(model)} icon={<Minus size={16} />} />
            ) : (
              <Button type="text" onClick={() => onAddModel(model)} icon={<Plus size={16} />} />
            )
          }}
        />
      </ModelListItemContainer>
    )
  }
)

const GroupHeader = styled.div<{ isCollapsed: boolean }>`
  display: flex;
  background: ${(props) => (props.isCollapsed ? 'var(--settings-control-bg)' : 'transparent')};
  border-radius: var(--surface-radius-md);
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  min-height: 38px;
  color: var(--color-text-1);
  cursor: pointer;

  &:hover {
    background: var(--color-list-item-hover);
  }
`

const GroupHeaderContainer = styled.div<{ isCollapsed: boolean }>`
  padding-bottom: ${(props) => (props.isCollapsed ? '8px' : '0')};
`

const ModelListItemContainer = styled.div<{ last?: boolean }>`
  padding: 4px;
  border: none;
  border-radius: var(--surface-radius-md);
  margin-bottom: ${(props) => (props.last ? '8px' : '4px')};
  transition: background 0.16s ease;

  &:hover {
    background: var(--color-list-item-hover);
  }
`

export default memo(ManageModelsList)
