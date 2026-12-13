import { ExclamationCircleOutlined } from '@ant-design/icons'
import { DeleteIcon } from '@renderer/components/Icons'
import db from '@renderer/databases'
import { getFileFieldLabel } from '@renderer/i18n/label'
import type { SortField, SortOrder } from '@renderer/services/FileAction'
import { handleDelete as deleteFile, handleRename as renameFile } from '@renderer/services/FileAction'
import { sortFiles, tempFilesSort } from '@renderer/services/FileAction'
import FileManager from '@renderer/services/FileManager'
import type { FileMetadata } from '@renderer/types'
import { FILE_TYPE } from '@renderer/types'
import { Button, Empty, Flex, Input, Popconfirm, Spin } from 'antd'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  ArrowDownNarrowWide,
  ArrowUpWideNarrow,
  File as FileIcon,
  FileImage,
  FileText,
  FileType as FileTypeIcon,
  LayoutGrid,
  List,
  Search
} from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import FileList from './FileList'
import {
  type FilesTabKey,
  type FilesViewMode,
  getFilesSessionSnapshot,
  rememberFilesSession
} from './filesSessionMemory'

const FilesPage: FC = () => {
  const { t } = useTranslation()
  const [fileType, setFileType] = useState<FilesTabKey>(() => getFilesSessionSnapshot()?.fileType ?? 'document')
  const [viewMode, setViewMode] = useState<FilesViewMode>(
    () =>
      getFilesSessionSnapshot()?.viewMode ?? (getFilesSessionSnapshot()?.fileType === FILE_TYPE.IMAGE ? 'grid' : 'list')
  )
  const [sortField, setSortField] = useState<SortField>(() => getFilesSessionSnapshot()?.sortField ?? 'created_at')
  const [sortOrder, setSortOrder] = useState<SortOrder>(() => getFilesSessionSnapshot()?.sortOrder ?? 'desc')
  const [search, setSearch] = useState(() => getFilesSessionSnapshot()?.search ?? '')
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(() => new Set())

  // Selection never outlives the rows it was made on: switching the category
  // filter or narrowing the search clears it instead of keeping invisible ids.
  useEffect(() => {
    setSelectedFileIds(new Set())
  }, [fileType, search])

  // The files page is a dialog that unmounts on close: remember the browsing
  // context so a reopen in this app session resumes where the user left off.
  useEffect(() => {
    rememberFilesSession({ fileType, viewMode, search, sortField, sortOrder })
  }, [fileType, viewMode, search, sortField, sortOrder])

  // Tag the query result with the tab it belongs to: on a tab switch Dexie may
  // keep the previous result until the new query resolves, and a stale list
  // must never receive the target tab's restored scroll offset.
  const filesResult = useLiveQuery<{ tab: FilesTabKey; rows: FileMetadata[] }>(async () => {
    if (fileType === 'all') {
      const rows = await db.files.orderBy('count').toArray().then(tempFilesSort)
      return { tab: 'all' as const, rows }
    }
    const rows = await db.files.where('type').equals(fileType).sortBy('count').then(tempFilesSort)
    return { tab: fileType, rows }
  }, [fileType])
  const files = filesResult?.rows
  const filesReady = filesResult?.tab === fileType

  // One data derivation: narrow the results first, then sort what remains.
  // All JSX construction belongs to FileList; this layer only owns data.
  const visibleFiles = useMemo(() => {
    const query = search.trim().toLowerCase()
    const filtered = query
      ? (files ?? []).filter((file) => {
          const displayName = FileManager.formatFileName(file)
          return displayName.toLowerCase().includes(query) || file.origin_name?.toLowerCase().includes(query)
        })
      : (files ?? [])
    return sortFiles(filtered, sortField, sortOrder)
  }, [files, search, sortField, sortOrder])

  const handleBatchDelete = useCallback(async () => {
    const ids = [...selectedFileIds]
    await Promise.all(ids.map((id) => deleteFile(id, t)))
    setSelectedFileIds(new Set())
  }, [selectedFileIds, t])

  const handleToggleSelect = useCallback((file: FileMetadata) => {
    setSelectedFileIds((prev) => {
      const next = new Set(prev)
      if (next.has(file.id)) next.delete(file.id)
      else next.add(file.id)
      return next
    })
  }, [])

  const handleSelectAll = useCallback(
    (checked: boolean) =>
      setSelectedFileIds(checked ? new Set(visibleFiles.map((file) => file.id)) : new Set<string>()),
    [visibleFiles]
  )

  const handleOpen = useCallback((file: FileMetadata) => window.api.file.openPath(FileManager.getFilePath(file)), [])
  const handleRename = useCallback((file: FileMetadata) => {
    void renameFile(file.id)
  }, [])
  const handleDelete = useCallback(
    (file: FileMetadata) => {
      void deleteFile(file.id, t)
    },
    [t]
  )

  const categories = [
    { key: FILE_TYPE.DOCUMENT, label: t('files.document'), icon: <FileIcon size={14} /> },
    { key: FILE_TYPE.IMAGE, label: t('files.image'), icon: <FileImage size={14} /> },
    { key: FILE_TYPE.TEXT, label: t('files.text'), icon: <FileTypeIcon size={14} /> },
    { key: 'all', label: t('files.all'), icon: <FileText size={14} /> }
  ] as const

  const selectedCount = selectedFileIds.size

  return (
    <Container data-testid="files-page">
      <Toolbar>
        <Flex align="center" gap={8} wrap="wrap" style={{ minWidth: 0 }}>
          <CategoryGroup role="group">
            {categories.map((item) => (
              <CategoryButton
                key={item.key}
                size="small"
                active={fileType === item.key}
                aria-pressed={fileType === item.key}
                icon={item.icon}
                onClick={() => setFileType(item.key)}>
                {item.label}
              </CategoryButton>
            ))}
          </CategoryGroup>
          <SearchInput
            allowClear
            size="small"
            value={search}
            placeholder={t('common.search')}
            prefix={<Search size={14} />}
            aria-label={t('common.search')}
            onChange={(e) => setSearch(e.target.value)}
          />
        </Flex>
        <Flex align="center" gap={8} wrap="wrap">
          <Flex align="center" gap={4}>
            {(['created_at', 'size', 'name'] as const).map((field) => (
              <SortButton
                key={field}
                size="small"
                active={sortField === field}
                aria-pressed={sortField === field}
                onClick={() => {
                  if (sortField === field) {
                    setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc')
                  } else {
                    setSortField(field)
                    setSortOrder('desc')
                  }
                }}>
                {getFileFieldLabel(field)}
                {sortField === field &&
                  (sortOrder === 'desc' ? <ArrowUpWideNarrow size={12} /> : <ArrowDownNarrowWide size={12} />)}
              </SortButton>
            ))}
          </Flex>
          <ViewGroup role="group">
            <ViewButton
              size="small"
              active={viewMode === 'list'}
              aria-label={t('files.view_list')}
              aria-pressed={viewMode === 'list'}
              data-testid="files-view-list"
              icon={<List size={14} />}
              onClick={() => setViewMode('list')}
            />
            <ViewButton
              size="small"
              active={viewMode === 'grid'}
              aria-label={t('files.view_grid')}
              aria-pressed={viewMode === 'grid'}
              data-testid="files-view-grid"
              icon={<LayoutGrid size={14} />}
              onClick={() => setViewMode('grid')}
            />
          </ViewGroup>
          {selectedCount > 0 && (
            <Popconfirm
              title={t('files.delete.title')}
              description={t('files.delete.content')}
              okText={t('common.confirm')}
              cancelText={t('common.cancel')}
              onConfirm={handleBatchDelete}
              placement="bottom"
              icon={<ExclamationCircleOutlined style={{ color: 'red' }} />}>
              <Button
                size="small"
                danger
                data-testid="files-batch-delete"
                icon={<DeleteIcon size={14} className="lucide-custom" />}>
                {`${t('files.batch_delete')} (${selectedCount})`}
              </Button>
            </Popconfirm>
          )}
        </Flex>
      </Toolbar>
      <ListArea>
        {filesResult === undefined ? (
          <StateWrapper data-testid="files-loading">
            <Spin />
          </StateWrapper>
        ) : visibleFiles.length === 0 ? (
          <StateWrapper data-testid="files-empty">
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('common.no_results')} />
          </StateWrapper>
        ) : (
          <FileList
            id={fileType}
            viewMode={viewMode}
            files={visibleFiles}
            selectedIds={selectedFileIds}
            onToggleSelect={handleToggleSelect}
            onSelectAll={handleSelectAll}
            onOpen={handleOpen}
            onRename={handleRename}
            onDelete={handleDelete}
            ready={filesReady}
          />
        )}
      </ListArea>
    </Container>
  )
}

const Container = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background-color: var(--color-background);
`

const Toolbar = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 16px;
  border-bottom: 0.5px solid var(--color-border);
  flex-shrink: 0;
`

const CategoryGroup = styled.div`
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 0.5px solid var(--color-border);
  border-radius: var(--list-item-border-radius);
`

const ViewGroup = styled.div`
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 0.5px solid var(--color-border);
  border-radius: var(--list-item-border-radius);
`

const CategoryButton = styled(Button)<{ active?: boolean }>`
  display: flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--list-item-border-radius);
  border: 0.5px solid ${(props) => (props.active ? 'var(--color-border)' : 'transparent')};
  background-color: ${(props) => (props.active ? 'var(--color-list-item)' : 'transparent')};
  color: ${(props) => (props.active ? 'var(--color-text)' : 'var(--color-text-secondary)')};

  &:hover {
    background-color: var(--color-list-item-hover) !important;
    color: var(--color-text) !important;
  }
`

const ViewButton = styled(Button)<{ active?: boolean }>`
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 26px;
  padding: 0;
  border-radius: var(--list-item-border-radius);
  border: 0.5px solid ${(props) => (props.active ? 'var(--color-border)' : 'transparent')};
  background-color: ${(props) => (props.active ? 'var(--color-list-item)' : 'transparent')};
  color: ${(props) => (props.active ? 'var(--color-text)' : 'var(--color-text-secondary)')};
`

const SearchInput = styled(Input)`
  width: 190px;
  max-width: 100%;
  border-radius: var(--list-item-border-radius);
`

const SortButton = styled(Button)<{ active?: boolean }>`
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 8px;
  height: 26px;
  border-radius: var(--list-item-border-radius);
  border: 0.5px solid ${(props) => (props.active ? 'var(--color-border)' : 'transparent')};
  background-color: ${(props) => (props.active ? 'var(--color-background-soft)' : 'transparent')};
  color: ${(props) => (props.active ? 'var(--color-text)' : 'var(--color-text-secondary)')};

  &:hover {
    background-color: var(--color-background-soft);
    color: var(--color-text);
  }

  .anticon {
    font-size: 12px;
  }
`

const ListArea = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
`

const StateWrapper = styled.div`
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  min-height: 0;
  padding: 24px;
`

export default FilesPage
