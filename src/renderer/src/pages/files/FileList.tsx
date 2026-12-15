import { ExclamationCircleOutlined } from '@ant-design/icons'
import { DeleteIcon, EditIcon } from '@renderer/components/Icons'
import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'
import type { SortField, SortOrder } from '@renderer/services/FileAction'
import FileManager from '@renderer/services/FileManager'
import type { FileMetadata } from '@renderer/types'
import { FILE_TYPE } from '@renderer/types'
import { formatFileSize } from '@renderer/utils'
import { Button, Checkbox, ConfigProvider, Image, Popconfirm } from 'antd'
import dayjs from 'dayjs'
import { ArrowDown, ArrowUp } from 'lucide-react'
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { getFileIcon } from './fileIcon'
import { type FilesTabKey, type FilesViewMode, getFilesTabScroll, rememberFilesTabScroll } from './filesSessionMemory'

interface FileListProps {
  id: FilesTabKey
  viewMode: FilesViewMode
  files: FileMetadata[]
  selectedIds: ReadonlySet<string>
  onToggleSelect: (file: FileMetadata) => void
  onSelectAll: (checked: boolean) => void
  onOpen: (file: FileMetadata) => void
  onRename: (file: FileMetadata) => void
  onDelete: (file: FileMetadata) => void
  /** Active sort, owned by FilesPage; header/grid controls only request a change. */
  sortField?: SortField
  sortOrder?: SortOrder
  onSortChange?: (field: SortField) => void
  /** The files belong to `id`; a stale list from the previous tab must not restore into it. */
  ready?: boolean
}

/** One virtual row is one file (list) or one row of tiles (grid). */
type VirtualRow = FileMetadata | FileMetadata[]

const RESTORE_MAX_FRAMES = 60
const LIST_ROW_HEIGHT = 44
const MIN_TILE_WIDTH = 120
const GRID_GAP = 12
const TILE_MEDIA_HEIGHT = 112
const TILE_LABEL_HEIGHT = 40
const GRID_ROW_HEIGHT = TILE_MEDIA_HEIGHT + TILE_LABEL_HEIGHT + GRID_GAP
const DEFAULT_GRID_COLUMNS = 4
const SCROLLER_HORIZONTAL_PADDING = 32

/**
 * Restores and captures one tab/view's scroll offset.
 *
 * Restore applies once per ready target tab and view and never depends on the
 * list contents, so a search/sort/row change cannot force the viewport back.
 * Capture is continuous through scroll events and commits the last observed
 * offset on unmount, so an emptied result can never zero the remembered offset.
 * Detached nodes (isConnected === false) report scrollTop 0 in Chromium; those
 * events are ignored instead of overwriting the captured value.
 */
const useFilesScrollMemory = (
  id: FilesTabKey,
  viewMode: FilesViewMode,
  ready: boolean,
  getScrollElement: () => HTMLDivElement | null
): void => {
  const lastScrollTopRef = useRef(0)

  useEffect(() => {
    if (!ready) return
    const element = getScrollElement()
    if (!element) return
    lastScrollTopRef.current = element.scrollTop
    const handleScroll = (event: Event) => {
      if (!(event.currentTarget as HTMLElement | null)?.isConnected) return
      const scrollTop = element.scrollTop
      lastScrollTopRef.current = scrollTop
      // A collapsed (empty) list clamps to 0; keep the previous offset then.
      if (element.scrollHeight > element.clientHeight || scrollTop > 0) {
        rememberFilesTabScroll(id, viewMode, scrollTop)
      }
    }
    element.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      element.removeEventListener('scroll', handleScroll)
      rememberFilesTabScroll(id, viewMode, lastScrollTopRef.current)
    }
  }, [id, viewMode, ready, getScrollElement])

  useEffect(() => {
    if (!ready) return
    const element = getScrollElement()
    if (!element) return
    const saved = getFilesTabScroll(id, viewMode)
    let frame = 0
    let raf = 0
    const apply = () => {
      const max = Math.max(0, element.scrollHeight - element.clientHeight)
      // Async content (e.g. images) may not be laid out yet: retry briefly, then clamp.
      if (max <= 0 && saved > 0 && frame < RESTORE_MAX_FRAMES) {
        frame += 1
        raf = requestAnimationFrame(apply)
        return
      }
      const target = Math.min(saved, max)
      element.scrollTop = target
      lastScrollTopRef.current = target
    }
    apply()
    return () => {
      if (raf) cancelAnimationFrame(raf)
    }
  }, [id, viewMode, ready, getScrollElement])
}

const FileList: React.FC<FileListProps> = ({
  id,
  viewMode,
  files,
  selectedIds,
  onToggleSelect,
  onSelectAll,
  onOpen,
  onRename,
  onDelete,
  sortField,
  sortOrder,
  onSortChange,
  ready = true
}) => {
  const { t } = useTranslation()
  const isGrid = viewMode === 'grid'
  const virtualListRef = useRef<DynamicVirtualListRef | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [columns, setColumns] = useState(DEFAULT_GRID_COLUMNS)

  const getScrollElement = useCallback((): HTMLDivElement | null => virtualListRef.current?.scrollElement() ?? null, [])
  useFilesScrollMemory(id, viewMode, ready, getScrollElement)

  // The scroller is shared by both views; only its row payload changes. Width
  // measurement drives the number of tiles per virtual row in grid mode.
  useEffect(() => {
    if (!isGrid) return
    const node = containerRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const applyWidth = (width: number) => {
      if (!width) return
      const usable = Math.max(0, width - SCROLLER_HORIZONTAL_PADDING)
      setColumns(Math.max(1, Math.floor((usable + GRID_GAP) / (MIN_TILE_WIDTH + GRID_GAP))))
    }
    applyWidth(node.clientWidth)
    const observer = new ResizeObserver((entries) => applyWidth(entries[0]?.contentRect.width ?? 0))
    observer.observe(node)
    return () => observer.disconnect()
  }, [isGrid])

  const virtualRows = useMemo<VirtualRow[]>(() => {
    if (!isGrid) return files
    const rows: FileMetadata[][] = []
    for (let index = 0; index < files.length; index += columns) {
      rows.push(files.slice(index, index + columns))
    }
    return rows
  }, [files, isGrid, columns])

  const estimateSize = useCallback(() => (isGrid ? GRID_ROW_HEIGHT : LIST_ROW_HEIGHT), [isGrid])

  const renderRow = (row: VirtualRow, index: number): React.ReactNode => {
    if (isGrid) {
      return (
        <GridRow $columns={columns} data-testid="file-grid-row">
          {(row as FileMetadata[]).map((file) => {
            const selected = selectedIds.has(file.id)
            const isImage = file.type === FILE_TYPE.IMAGE
            return (
              <TileWrapper key={file.id} data-testid="file-tile" data-file-id={file.id} $selected={selected}>
                <TileSelect
                  checked={selected}
                  aria-label={t('common.select')}
                  data-testid="file-row-select"
                  onChange={() => onToggleSelect(file)}
                />
                <TileMedia>
                  {isImage ? (
                    <TileImage
                      src={FileManager.getFileUrl(file)}
                      preview={{ mask: false }}
                      onLoad={(event) => {
                        const image = event.target as HTMLImageElement
                        image.parentElement?.classList.add('loaded')
                      }}
                    />
                  ) : (
                    <TileIcon>{getFileIcon(file.ext)}</TileIcon>
                  )}
                  <TileHoverInfo>{formatFileSize(file.size)}</TileHoverInfo>
                  <TileDelete
                    className="file-tile-delete"
                    title={t('files.delete.title')}
                    onClick={(event) => {
                      event.stopPropagation()
                      onDelete(file)
                    }}>
                    <DeleteIcon size={14} className="lucide-custom" />
                  </TileDelete>
                </TileMedia>
                <TileLabel onClick={() => onOpen(file)}>{FileManager.formatFileName(file)}</TileLabel>
              </TileWrapper>
            )
          })}
        </GridRow>
      )
    }

    const file = row as FileMetadata
    const selected = selectedIds.has(file.id)
    return (
      <Row
        data-testid="file-row"
        data-row-key={file.id}
        $selected={selected}
        $showDivider={index < files.length - 1}
        onClick={() => onToggleSelect(file)}>
        <CheckboxCell>
          <Checkbox
            checked={selected}
            aria-label={t('common.select')}
            data-testid="file-row-select"
            onChange={() => onToggleSelect(file)}
            onClick={(event) => event.stopPropagation()}
          />
        </CheckboxCell>
        <NameCell>
          <FileNameLink
            onClick={(event) => {
              event.stopPropagation()
              onOpen(file)
            }}>
            {FileManager.formatFileName(file)}
          </FileNameLink>
        </NameCell>
        <MetaCell>{formatFileSize(file.size)}</MetaCell>
        <MetaCell>{file.count}</MetaCell>
        <MetaCell>{file.created_at ? dayjs(file.created_at).format('MM-DD HH:mm') : '—'}</MetaCell>
        <ActionsCell onClick={(event) => event.stopPropagation()}>
          <RowActions>
            <Button
              type="text"
              size="small"
              data-testid="file-action-rename"
              icon={<EditIcon size={14} />}
              onClick={() => onRename(file)}
            />
            <Popconfirm
              title={t('files.delete.title')}
              description={t('files.delete.content')}
              okText={t('common.confirm')}
              cancelText={t('common.cancel')}
              onConfirm={() => onDelete(file)}
              placement="left"
              icon={<ExclamationCircleOutlined style={{ color: 'var(--color-error)' }} />}>
              <Button
                type="text"
                size="small"
                danger
                data-testid="file-action-delete"
                icon={<DeleteIcon size={14} className="lucide-custom" />}
              />
            </Popconfirm>
          </RowActions>
        </ActionsCell>
      </Row>
    )
  }

  const allVisibleSelected = files.length > 0 && selectedIds.size === files.length
  const someSelected = selectedIds.size > 0 && selectedIds.size < files.length

  return (
    <ConfigProvider wave={{ disabled: true }}>
      <ListColumn ref={containerRef}>
        <ListPanel>
          {!isGrid ? (
            <HeaderRow data-testid="files-header-row">
              <CheckboxCell>
                <Checkbox
                  checked={allVisibleSelected}
                  indeterminate={someSelected}
                  disabled={files.length === 0}
                  aria-label={t('files.batch_operation')}
                  data-testid="files-select-all"
                  onChange={(event) => onSelectAll(event.target.checked)}
                />
              </CheckboxCell>
              <SortableHeaderCell
                role="columnheader"
                aria-sort={sortField === 'name' ? (sortOrder === 'desc' ? 'descending' : 'ascending') : undefined}>
                <SortButtonControl
                  $active={sortField === 'name'}
                  data-testid="files-sort-name"
                  onClick={() => onSortChange?.('name')}>
                  {t('files.name')}
                  {sortField === 'name' && <SortArrow $direction={sortOrder ?? 'desc'} />}
                </SortButtonControl>
              </SortableHeaderCell>
              <SortableHeaderCell
                role="columnheader"
                aria-sort={sortField === 'size' ? (sortOrder === 'desc' ? 'descending' : 'ascending') : undefined}>
                <SortButtonControl
                  $active={sortField === 'size'}
                  data-testid="files-sort-size"
                  onClick={() => onSortChange?.('size')}>
                  {t('files.size')}
                  {sortField === 'size' && <SortArrow $direction={sortOrder ?? 'desc'} />}
                </SortButtonControl>
              </SortableHeaderCell>
              <HeaderCell>{t('files.file_count')}</HeaderCell>
              <SortableHeaderCell
                role="columnheader"
                aria-sort={
                  sortField === 'created_at' ? (sortOrder === 'desc' ? 'descending' : 'ascending') : undefined
                }>
                <SortButtonControl
                  $active={sortField === 'created_at'}
                  data-testid="files-sort-created"
                  onClick={() => onSortChange?.('created_at')}>
                  {t('files.created_at')}
                  {sortField === 'created_at' && <SortArrow $direction={sortOrder ?? 'desc'} />}
                </SortButtonControl>
              </SortableHeaderCell>
              <HeaderCell>{t('files.actions')}</HeaderCell>
            </HeaderRow>
          ) : (
            <GridSortRow data-testid="files-grid-sort-row">
              {(
                [
                  ['name', t('files.name'), 'files-sort-name'],
                  ['size', t('files.size'), 'files-sort-size'],
                  ['created_at', t('files.created_at'), 'files-sort-created']
                ] as const
              ).map(([field, label, testId]) => (
                <SortButtonControl
                  key={field}
                  $active={sortField === field}
                  $compact
                  data-testid={testId}
                  aria-pressed={sortField === field}
                  onClick={() => onSortChange?.(field)}>
                  {label}
                  {sortField === field && <SortArrow $direction={sortOrder ?? 'desc'} />}
                </SortButtonControl>
              ))}
            </GridSortRow>
          )}
          <Image.PreviewGroup>
            <DynamicVirtualList
              ref={virtualListRef}
              list={virtualRows}
              estimateSize={estimateSize}
              overscan={4}
              autoHideScrollbar
              data-testid="files-virtual-list"
              scrollerStyle={{
                flex: 1,
                minHeight: 0,
                height: 'auto',
                padding: '0 8px 8px 8px'
              }}>
              {renderRow}
            </DynamicVirtualList>
          </Image.PreviewGroup>
        </ListPanel>
      </ListColumn>
    </ConfigProvider>
  )
}

const columnTemplate = '32px minmax(0, 1fr) 90px 70px 110px 88px'

const ListColumn = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  padding: 0 16px 16px;
  box-sizing: border-box;
`

const ListPanel = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--surface-group-bg);
  border: 1px solid var(--surface-rim);
  border-radius: var(--surface-radius-lg);
`

const HeaderRow = styled.div`
  position: relative;
  display: grid;
  grid-template-columns: ${columnTemplate};
  align-items: center;
  gap: 8px;
  padding: 6px 24px;
  flex-shrink: 0;

  &::after {
    content: '';
    position: absolute;
    left: 24px;
    right: 24px;
    bottom: 0;
    height: 1px;
    background: var(--surface-divider);
  }
`

const Row = styled.div<{ $selected: boolean; $showDivider: boolean }>`
  position: relative;
  display: grid;
  grid-template-columns: ${columnTemplate};
  align-items: center;
  gap: 8px;
  height: 44px;
  margin: 0 8px;
  padding: 0 16px;
  border-radius: var(--list-item-border-radius);
  background-color: ${(props) => (props.$selected ? 'var(--color-list-item)' : 'transparent')};
  box-shadow: ${(props) => (props.$selected ? 'var(--list-item-active-shadow-plain)' : 'none')};
  /* Short settle only: instant state flip read as a flash; keep sweep <=150ms. */
  transition: background-color 0.15s ease;

  &:hover {
    background-color: ${(props) => (props.$selected ? 'var(--color-list-item)' : 'var(--color-list-item-hover)')};
  }

  &::after {
    content: '';
    position: absolute;
    left: 16px;
    right: 16px;
    bottom: 0;
    height: 1px;
    background: ${(props) => (props.$showDivider ? 'var(--surface-divider)' : 'transparent')};
  }
`

const HeaderCell = styled.div`
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const SortableHeaderCell = styled.div`
  min-width: 0;
`

/** Full-cell sort trigger: the whole column cell is the click target (native
 *  button, so Enter/Space work); hover only lifts the label to text-1. */
const SortButtonControl = styled.button<{ $active: boolean; $compact?: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: ${(props) => (props.$compact ? 'auto' : '100%')};
  height: 100%;
  min-height: ${(props) => (props.$compact ? '24px' : 'auto')};
  padding: 0;
  border: none;
  background: transparent;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  color: ${(props) => (props.$active ? 'var(--color-text-1)' : 'var(--color-text-2)')};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;

  &:hover {
    color: var(--color-text-1);
  }

  &:focus-visible {
    outline: 2px solid var(--surface-focus-ring);
    outline-offset: 2px;
    border-radius: var(--surface-radius-sm);
  }
`

const SortArrow = ({ $direction }: { $direction: SortOrder }) => (
  <span
    data-sort-arrow={$direction}
    aria-hidden="true"
    style={{ display: 'inline-flex', color: 'var(--color-text-3)' }}>
    {$direction === 'desc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
  </span>
)

const GridSortRow = styled.div`
  display: flex;
  align-items: center;
  gap: 20px;
  padding: 12px 24px 10px;
  flex-shrink: 0;
`

const CheckboxCell = styled.div`
  display: flex;
  align-items: center;
  justify-content: center;

  /* Files-page scope only (Row/HeaderRow render inside it): antd's default
     checkbox check draws as scale/opacity motion (~0.2-0.3s) plus a wave
     (wave itself is disabled by the local ConfigProvider in FileList).
     Collapse the settle to a fast color switch; size/state semantics stay. */
  .ant-checkbox-inner {
    transition:
      background-color 0.1s ease,
      border-color 0.1s ease;

    &::after {
      transition:
        background-color 0.1s ease,
        border-color 0.1s ease,
        opacity 0.1s ease;
    }
  }
`

const NameCell = styled.div`
  min-width: 0;
  overflow: hidden;
`

const MetaCell = styled.div`
  font-size: 12px;
  color: var(--color-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const RowActions = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0;
  opacity: 0.7;
`

const ActionsCell = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
`

const FileNameLink = styled.span`
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  &:hover {
    color: var(--color-primary);
  }
`

const GridRow = styled.div<{ $columns: number }>`
  display: grid;
  grid-template-columns: repeat(${(props) => props.$columns}, minmax(0, 1fr));
  gap: ${GRID_GAP}px;
  height: ${GRID_ROW_HEIGHT}px;
`

const TileWrapper = styled.div<{ $selected: boolean }>`
  position: relative;
  min-width: 0;
  border-radius: var(--surface-radius-lg);
  overflow: hidden;
  border: 1px solid var(--surface-rim);
  background-color: ${(props) => (props.$selected ? 'var(--color-list-item)' : 'var(--surface-group-bg)')};
  box-shadow: ${(props) => (props.$selected ? 'var(--list-item-active-shadow-plain)' : 'none')};
  /* Same short settle as list rows so select/deselect never sweeps. */
  transition: background-color 0.15s ease;
  height: ${GRID_ROW_HEIGHT}px;
`

const TileSelect = styled(Checkbox)`
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 2;
  margin: 0;

  /* Same files-page checkbox settle as CheckboxCell (the transform/opacity
     check draw is replaced by a fast color switch; wave is already off via
     the local ConfigProvider). */
  .ant-checkbox-inner {
    transition:
      background-color 0.1s ease,
      border-color 0.1s ease;

    &::after {
      transition:
        background-color 0.1s ease,
        border-color 0.1s ease,
        opacity 0.1s ease;
    }
  }
`

const TileMedia = styled.div`
  position: relative;
  height: ${TILE_MEDIA_HEIGHT}px;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;

  .ant-image {
    height: 100%;
    width: 100%;
    opacity: 0;
    transition:
      opacity 0.3s ease,
      transform 0.3s ease;

    &.loaded {
      opacity: 1;
    }
  }

  &:hover .ant-image.loaded {
    transform: scale(1.05);
  }

  &:hover .ant-image-info,
  &:hover .file-tile-delete {
    opacity: 1;
  }
`

const TileImage = styled(Image)`
  height: 100%;
  width: 100%;
  object-fit: cover;
  cursor: pointer;
`

const TileIcon = styled.div`
  font-size: 36px;
  color: var(--color-text-3);
  cursor: pointer;
`

const TileHoverInfo = styled.div`
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  background: color-mix(in srgb, var(--color-black) 62%, transparent);
  color: var(--color-white);
  padding: 4px 6px;
  font-size: 12px;
  opacity: 0;
  transition: opacity 0.3s ease;
  pointer-events: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const TileDelete = styled.div`
  position: absolute;
  top: 6px;
  right: 6px;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background-color: color-mix(in srgb, var(--color-black) 62%, transparent);
  color: var(--color-white);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.3s ease;
  z-index: 1;

  &:hover {
    background-color: color-mix(in srgb, var(--color-error) 85%, transparent);
  }
`

const TileLabel = styled.div`
  height: ${TILE_LABEL_HEIGHT}px;
  padding: 4px 8px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  &:hover {
    color: var(--color-primary);
  }
`

export default memo(FileList)
