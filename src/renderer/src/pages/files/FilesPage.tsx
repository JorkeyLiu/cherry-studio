import { ExclamationCircleOutlined } from '@ant-design/icons'
import { DeleteIcon } from '@renderer/components/Icons'
import db from '@renderer/databases'
import type { SortField, SortOrder } from '@renderer/services/FileAction'
import { handleDelete as deleteFile, handleRename as renameFile } from '@renderer/services/FileAction'
import { sortFiles, tempFilesSort } from '@renderer/services/FileAction'
import FileManager from '@renderer/services/FileManager'
import type { FileMetadata } from '@renderer/types'
import { FILE_TYPE } from '@renderer/types'
import { Button, ConfigProvider, Empty, Flex, Input, Popconfirm, Spin } from 'antd'
import { useLiveQuery } from 'dexie-react-hooks'
import { File as FileIcon, FileImage, FileText, FileType as FileTypeIcon, LayoutGrid, List, Search } from 'lucide-react'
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

  /* Wave is disabled at this page root (not only inside FileList): the toolbar
     antd Buttons (category/view/batch-delete/sort) sit outside FileList's local
     ConfigProvider and kept rippling on click; a page-root provider covers both. */
  return (
    <ConfigProvider wave={{ disabled: true }}>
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
                icon={<ExclamationCircleOutlined style={{ color: 'var(--color-error)' }} />}>
                <BatchDeleteButton
                  size="small"
                  data-testid="files-batch-delete"
                  icon={<DeleteIcon size={14} className="lucide-custom" />}>
                  {`${t('files.batch_delete')} (${selectedCount})`}
                </BatchDeleteButton>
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
              sortField={sortField}
              sortOrder={sortOrder}
              onSortChange={(field) => {
                if (sortField === field) {
                  setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc')
                } else {
                  setSortField(field)
                  setSortOrder('desc')
                }
              }}
              ready={filesReady}
            />
          )}
        </ListArea>
      </Container>
    </ConfigProvider>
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
  padding: 12px 16px 8px;
  flex-shrink: 0;
`

const CategoryGroup = styled.div`
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--sidebar-background);
  border-radius: var(--surface-radius-md);

  /* Page-scoped font convergence: antd small buttons default to 14px, one
     step above row text (13px). Keep this toolbar on the row-text tier. */
  .ant-btn {
    font-size: 13px;
    font-weight: 500;
  }
`

const ViewGroup = styled.div`
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--sidebar-background);
  border-radius: var(--surface-radius-md);

  .ant-btn {
    font-size: 13px;
  }
`

const CategoryButton = styled(Button)<{ active?: boolean }>`
  display: flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  font-size: 13px;
  font-weight: 500;
  padding: 0 8px;
  border-radius: var(--surface-radius-sm);
  border: none;
  box-shadow: none;
  background-color: ${(props) => (props.active ? 'var(--color-list-item)' : 'transparent')};
  box-shadow: ${(props) => (props.active ? 'var(--list-item-active-shadow-plain)' : 'none')};
  color: ${(props) => (props.active ? 'var(--color-text-1)' : 'var(--color-text-2)')};

  &&.ant-btn:hover {
    background-color: ${(props) => (props.active ? 'var(--color-list-item)' : 'var(--color-list-item-hover)')};
    color: var(--color-text-1);
  }
`

const ViewButton = styled(Button)<{ active?: boolean }>`
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  min-width: 32px;
  height: 30px;
  font-size: 13px;
  padding: 0;
  border-radius: var(--surface-radius-sm);
  border: none;
  box-shadow: none;
  background-color: ${(props) => (props.active ? 'var(--color-list-item)' : 'transparent')};
  box-shadow: ${(props) => (props.active ? 'var(--list-item-active-shadow-plain)' : 'none')};
  color: ${(props) => (props.active ? 'var(--color-text-1)' : 'var(--color-text-2)')};

  &&.ant-btn:hover {
    background-color: ${(props) => (props.active ? 'var(--color-list-item)' : 'var(--color-list-item-hover)')};
    color: var(--color-text-1);
  }

  /* antd small icon-only buttons lock width to controlHeightSM (24px at the
     app's 30px controlHeight) via a two-class selector; a same-specificity
     width here loses. Restate width/min-width under the icon-only class so
     the toggle renders at the intended 32px (same 30px height tier). */
  &.ant-btn-icon-only {
    width: 32px;
    min-width: 32px;
  }
`

const SearchInput = styled(Input)`
  width: 190px;
  max-width: 100%;
  border-radius: var(--surface-radius-sm);

  /* Toolbar tier is 13px; the input element itself stays at the modal
     rule's 13.5px (ant.css scope), this only aligns the affix/placeholder. */
  font-size: 13px;
`

const BatchDeleteButton = styled(Button)`
  display: flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  padding: 0 12px;
  border: none;
  box-shadow: none;
  border-radius: var(--surface-radius-md);
  font-size: 13px;
  font-weight: 500;
  background: color-mix(in srgb, var(--color-error) 12%, transparent);
  color: var(--color-error);

  &:hover {
    background: color-mix(in srgb, var(--color-error) 18%, transparent);
    color: var(--color-error);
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

  .ant-empty-description {
    color: var(--color-text-2);
  }
`

export default FilesPage
