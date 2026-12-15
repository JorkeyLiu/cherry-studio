import { RedoOutlined } from '@ant-design/icons'
import { loggerService } from '@logger'
import { HStack } from '@renderer/components/Layout'
import { useKnowledge } from '@renderer/hooks/useKnowledge'
import { getProviderName } from '@renderer/services/ProviderService'
import type { KnowledgeBase } from '@renderer/types'
import { Button, Segmented, Tooltip } from 'antd'
import { Book, Folder, Globe, Link, Notebook, Search, Settings, Video } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import NavbarIcon from '../../components/NavbarIcon'
import EditKnowledgeBasePopup from './components/EditKnowledgeBasePopup'
import KnowledgeSearchPopup from './components/KnowledgeSearchPopup'
import { KnowledgeEmptyView, KnowledgeSourceBody } from './components/KnowledgeSourceLayout'
import KnowledgeDirectories from './items/KnowledgeDirectories'
import KnowledgeFiles from './items/KnowledgeFiles'
import KnowledgeNotes from './items/KnowledgeNotes'
import KnowledgeSitemaps from './items/KnowledgeSitemaps'
import KnowledgeUrls from './items/KnowledgeUrls'
import KnowledgeVideos from './items/KnowledgeVideos'
import { getKnowledgeSource, rememberKnowledgeSource, useKnowledgeSourceScrollMemory } from './knowledgeSessionMemory'

// Re-exported so source-tab items keep their existing import site.
export { KnowledgeEmptyView }

const logger = loggerService.withContext('KnowledgeContent')
interface KnowledgeContentProps {
  selectedBase: KnowledgeBase
}

const KnowledgeContent: FC<KnowledgeContentProps> = ({ selectedBase }) => {
  const { t } = useTranslation()
  const { base, urlItems, fileItems, directoryItems, noteItems, sitemapItems, videoItems } = useKnowledge(
    selectedBase.id || ''
  )
  const [activeKey, setActiveKey] = useState(() => getKnowledgeSource(selectedBase.id) ?? 'files')
  const sourceBodyRef = useRef<HTMLDivElement>(null)
  const [progressMap, setProgressMap] = useState<Map<string, number>>(new Map())

  const providerName = getProviderName(base?.model)

  useEffect(() => {
    const handlers = [
      window.electron.ipcRenderer.on('directory-processing-percent', (_, { itemId, percent }) => {
        logger.debug('[Progress] Directory:', itemId, percent)
        setProgressMap((prev) => new Map(prev).set(itemId, percent))
      })
    ]

    return () => {
      handlers.forEach((cleanup) => cleanup())
    }
  }, [])
  const knowledgeItems = [
    {
      key: 'files',
      title: t('files.title'),
      icon: <Book size={14} />,
      items: fileItems,
      content: <KnowledgeFiles selectedBase={selectedBase} />,
      show: true
    },

    {
      key: 'notes',
      title: t('knowledge.notes'),
      icon: <Notebook size={14} />,
      items: noteItems,
      content: <KnowledgeNotes selectedBase={selectedBase} />,
      show: true
    },
    {
      key: 'directories',
      title: t('knowledge.directories'),
      icon: <Folder size={14} />,
      items: directoryItems,
      content: <KnowledgeDirectories selectedBase={selectedBase} progressMap={progressMap} />,
      show: true
    },
    {
      key: 'urls',
      title: t('knowledge.urls'),
      icon: <Link size={14} />,
      items: urlItems,
      content: <KnowledgeUrls selectedBase={selectedBase} />,
      show: true
    },
    {
      key: 'sitemaps',
      title: t('knowledge.sitemaps'),
      icon: <Globe size={14} />,
      items: sitemapItems,
      content: <KnowledgeSitemaps selectedBase={selectedBase} />,
      show: true
    },
    // 暂时不显示，后续实现
    {
      key: 'videos',
      title: t('knowledge.videos'),
      icon: <Video size={14} />,
      items: videoItems,
      content: <KnowledgeVideos selectedBase={selectedBase} />,
      show: false
    }
  ]

  const visibleItems = knowledgeItems.filter((item) => item.show)
  const activeItem = visibleItems.find((item) => item.key === activeKey) ?? visibleItems[0]

  useKnowledgeSourceScrollMemory({
    containerRef: sourceBodyRef,
    baseId: selectedBase.id,
    sourceKey: activeItem.key,
    itemCount: activeItem.items.length
  })

  useEffect(() => {
    rememberKnowledgeSource(selectedBase.id, activeItem.key)
  }, [selectedBase.id, activeItem.key])

  if (!base) {
    return null
  }

  return (
    <MainContainer data-testid="knowledge-content">
      <HeaderContainer>
        <ModelInfo>
          <Button
            type="text"
            size="small"
            icon={<Settings size={16} color="var(--color-icon)" />}
            aria-label={t('common.settings')}
            onClick={() => EditKnowledgeBasePopup.show({ base })}
          />
          <div className="model-row">
            <div className="label-column">
              <label>{t('models.embedding_model')}</label>
            </div>
            <Tooltip title={providerName} placement="bottom">
              <ModelNamePill>{base.model?.name ?? t('knowledge.not_set')}</ModelNamePill>
            </Tooltip>
            {base.rerankModel && <ModelNamePill>{base.rerankModel.name}</ModelNamePill>}
          </div>
        </ModelInfo>
        <HStack gap={8} alignItems="center">
          {/* 使用selected base导致修改设置后没有响应式更新 */}
          <NavbarIcon onClick={() => base && KnowledgeSearchPopup.show({ base: base })}>
            <Search size={18} />
          </NavbarIcon>
        </HStack>
      </HeaderContainer>
      <SourceBar>
        <SourceSegmented
          data-testid="knowledge-source-switch"
          size="small"
          value={activeItem.key}
          onChange={(value) => setActiveKey(value as string)}
          options={visibleItems.map((item) => ({
            value: item.key,
            label: (
              <SourceLabel>
                {item.icon}
                <span>{item.title}</span>
                <CountPill>{item.items.length}</CountPill>
              </SourceLabel>
            )
          }))}
        />
      </SourceBar>
      <SourceBody ref={sourceBodyRef} key={activeItem.key}>
        {activeItem.content ?? <KnowledgeEmptyView />}
      </SourceBody>
    </MainContainer>
  )
}

export const ItemHeaderLabel = ({ label }: { label: string }) => {
  return (
    <HStack alignItems="center" gap={10}>
      <label style={{ fontWeight: 600 }}>{label}</label>
    </HStack>
  )
}

const MainContainer = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  width: 100%;
  position: relative;
`

const SourceLabel = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
`

const SourceBar = styled.div`
  display: flex;
  align-items: center;
  padding: 8px 16px 4px;
  flex-shrink: 0;
  overflow-x: auto;
`

const SourceSegmented = styled(Segmented)`
  max-width: 100%;
  padding: 3px;
  background: var(--sidebar-background);
  border-radius: var(--surface-radius-sm);

  .ant-segmented-item-selected {
    background: var(--color-list-item);
    color: var(--color-text-1);
    box-shadow: var(--list-item-active-shadow-plain);
  }
`

const CountPill = styled.span`
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 99px;
  background: var(--settings-control-bg-active);
  color: var(--color-text-2);
  font-size: 10px;
  line-height: 16px;
`

const SourceBody = styled(KnowledgeSourceBody)`
  padding: 0;
`

const HeaderContainer = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 16px 0;
`

const ModelNamePill = styled.span`
  display: inline-flex;
  align-items: center;
  max-width: 320px;
  padding: 2px 10px;
  border-radius: 99px;
  background: var(--settings-control-bg);
  color: var(--color-text-1);
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const ModelInfo = styled.div`
  display: flex;
  color: var(--color-text-3);
  flex-direction: row;
  align-items: center;
  gap: 8px;
  height: 45px;

  .model-header {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .model-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }

  .label-column {
    flex-shrink: 0;
  }

  .tag-column {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    align-items: center;
  }

  label {
    color: var(--color-text-2);
  }
`

export const ItemContainer = styled.div`
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: 100%;
  flex: 1;
`

export const ItemHeader = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  position: absolute;
  right: 16px;
  z-index: 1000;
  top: calc(var(--navbar-height) + 12px);
`

export const StatusIconWrapper = styled.div`
  width: 36px;
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
`

export const RefreshIcon = styled(RedoOutlined)`
  /* !important: antd icon font-size is set on a more specific class after this styled component */
  font-size: 15px !important;
  color: var(--color-text-2);
`

export const ClickableSpan = styled.span`
  cursor: pointer;
  flex: 1;
  width: 0;
`

export const FlexAlignCenter = styled.div`
  display: flex;
  align-items: center;
  justify-content: center;
`

export const ResponsiveButton = styled(Button)`
  @media (max-width: 1080px) {
    .ant-btn-icon + span {
      display: none;
    }
  }
`

export default KnowledgeContent
