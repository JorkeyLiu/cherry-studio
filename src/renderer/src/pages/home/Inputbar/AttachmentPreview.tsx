import {
  CloseOutlined,
  FileExcelFilled,
  FileImageFilled,
  FileMarkdownFilled,
  FilePdfFilled,
  FilePptFilled,
  FileTextFilled,
  FileUnknownFilled,
  FileWordFilled,
  FileZipFilled,
  FolderOpenFilled,
  GlobalOutlined,
  LinkOutlined,
  LoadingOutlined,
  WarningFilled
} from '@ant-design/icons'
import ConfirmDialog from '@renderer/components/ConfirmDialog'
import MediaAttachmentPreview from '@renderer/components/MediaAttachmentPreview'
import CustomTag from '@renderer/components/Tags/CustomTag'
import { useAttachment } from '@renderer/hooks/useAttachment'
import type { AttachmentPreparationStatus } from '@renderer/services/AttachmentPreparation'
import FileManager from '@renderer/services/FileManager'
import type { FileMetadata } from '@renderer/types'
import { formatFileSize } from '@renderer/utils'
import { getMediaKind, toMediaFileUrl } from '@renderer/utils/mediaAttachment'
import { Button, Flex, Image, Tooltip } from 'antd'
import { isEmpty } from 'lodash'
import type { FC, MouseEvent } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { useAttachmentPreparationStatuses } from './hooks/useAttachmentPreparation'

interface Props {
  files: FileMetadata[]
  setFiles: (files: FileMetadata[]) => void
  onAttachmentContextMenu?: (file: FileMetadata, event: MouseEvent<HTMLDivElement>) => void
}

const MAX_FILENAME_DISPLAY_LENGTH = 20
function truncateFileName(name: string, maxLength: number = MAX_FILENAME_DISPLAY_LENGTH) {
  if (name.length <= maxLength) return name
  return name.slice(0, maxLength - 3) + '...'
}

export const getFileIcon = (type?: string) => {
  if (!type) return <FileUnknownFilled />

  const ext = type.toLowerCase()

  if (['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'].includes(ext)) {
    return <FileImageFilled />
  }

  if (['.doc', '.docx'].includes(ext)) {
    return <FileWordFilled />
  }
  if (['.xls', '.xlsx'].includes(ext)) {
    return <FileExcelFilled />
  }
  if (['.ppt', '.pptx'].includes(ext)) {
    return <FilePptFilled />
  }
  if (ext === '.pdf') {
    return <FilePdfFilled />
  }
  if (['.md', '.markdown'].includes(ext)) {
    return <FileMarkdownFilled />
  }

  if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(ext)) {
    return <FileZipFilled />
  }

  if (['.txt', '.json', '.log', '.yml', '.yaml', '.xml', '.csv', '.tscn', '.gd'].includes(ext)) {
    return <FileTextFilled />
  }

  if (['.url'].includes(ext)) {
    return <LinkOutlined />
  }

  if (['.sitemap'].includes(ext)) {
    return <GlobalOutlined />
  }

  if (['.folder'].includes(ext)) {
    return <FolderOpenFilled />
  }

  return <FileUnknownFilled />
}

/**
 * Draft chip name plus tooltip. The tooltip's size line describes the bytes a
 * send will actually carry: while preparation is ready that is the stored
 * (possibly re-encoded) size, and the source size otherwise. The file name and
 * the preview path stay the draft's own.
 *
 * While preparation is running the visible name is replaced by the spinner —
 * the name only returns once the attachment is ready (or failed, so the user
 * can still recognise and remove it). The accessible name stays the full file
 * name in every state.
 */
export const FileNameRender: FC<{
  file: FileMetadata
  preparedSize?: number
  status?: AttachmentPreparationStatus
}> = ({ file, preparedSize, status }) => {
  const { preview } = useAttachment()
  const [visible, setVisible] = useState<boolean>(false)
  const isImage = (ext: string) => {
    return ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp'].includes(ext.toLocaleLowerCase())
  }

  const fullName = FileManager.formatFileName(file)
  const displayName = truncateFileName(fullName)

  return (
    <Tooltip
      styles={{
        body: {
          padding: 5
        }
      }}
      fresh
      title={
        <Flex vertical gap={2} align="center">
          {isImage(file.ext) && (
            <Image
              style={{ width: 80, maxHeight: 200 }}
              src={'file://' + FileManager.getSafePath(file)}
              preview={{
                visible: visible,
                src: 'file://' + FileManager.getSafePath(file),
                onVisibleChange: setVisible
              }}
            />
          )}
          <span style={{ wordBreak: 'break-all' }}>{fullName}</span>
          {formatFileSize(preparedSize ?? file.size)}
        </Flex>
      }>
      <FileName
        aria-label={fullName}
        onClick={() => {
          if (isImage(file.ext)) {
            setVisible(true)
            return
          }
          const path = FileManager.getSafePath(file)
          const name = FileManager.formatFileName(file)
          void preview(path, name, file.type, file.ext)
        }}
        title={fullName}>
        {status === 'preparing' ? <PreparationStatus status={status} /> : displayName}
      </FileName>
    </Tooltip>
  )
}

/**
 * Preparation state of one draft attachment. `preparing` is the upload
 * boundary (storage copy, WebP re-encode) still running; `failed` means it
 * never finished, so the attachment cannot be part of a send. A ready
 * attachment shows nothing: preparation is an internal step, not a state the
 * user has to read.
 */
const PreparationStatus: FC<{ status?: AttachmentPreparationStatus }> = ({ status }) => {
  const { t } = useTranslation()
  if (status !== 'preparing' && status !== 'failed') {
    return null
  }
  const label =
    status === 'preparing'
      ? t('chat.input.attachment_preparation.preparing')
      : t('chat.input.attachment_preparation.failed')
  return (
    <PreparationStatusIcon
      role="img"
      aria-label={label}
      title={label}
      data-testid={`attachment-preparation-${status}`}
      $failed={status === 'failed'}>
      {status === 'preparing' ? <LoadingOutlined spin /> : <WarningFilled />}
    </PreparationStatusIcon>
  )
}

/**
 * Pre-send audio/video draft row. The preview is the in-app HTML5 player
 * inside `MediaAttachmentPreview`. There is no system-default-app action;
 * the whole card never jumps out, and a missing source never builds a
 * `file://` URL or reaches IPC.
 */
const MediaDraftItem: FC<{ file: FileMetadata; status?: AttachmentPreparationStatus; onRemove: () => void }> = ({
  file,
  status,
  onRemove
}) => {
  const { t } = useTranslation()
  const src = toMediaFileUrl(FileManager.getSafePath(file))
  const removeLabel = t('message.attachments.remove_attachment')

  return (
    <MediaDraftContainer data-testid="draft-media-item">
      <MediaAttachmentPreview file={file} src={src} icon={getFileIcon(file.ext)} />
      <MediaPreparationSlot>
        <PreparationStatus status={status} />
      </MediaPreparationSlot>
      <MediaRemoveButton type="text" size="small" onClick={onRemove} title={removeLabel} aria-label={removeLabel}>
        <CloseOutlined />
      </MediaRemoveButton>
    </MediaDraftContainer>
  )
}

const AttachmentPreview: FC<Props> = ({ files, setFiles, onAttachmentContextMenu }) => {
  const { t } = useTranslation()
  const [contextMenu, setContextMenu] = useState<{
    file: FileMetadata
    x: number
    y: number
  } | null>(null)

  const handleContextMenu = async (file: FileMetadata, event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()

    // 获取被点击元素的位置
    const target = event.currentTarget as HTMLElement
    const rect = target.getBoundingClientRect()

    // 计算对话框位置：附件标签的中心位置
    const x = rect.left + rect.width / 2
    const y = rect.top

    try {
      const isText = await window.api.file.isTextFile(file.path)
      if (!isText) {
        setContextMenu(null)
        return
      }

      setContextMenu({
        file,
        x,
        y
      })
    } catch (error) {
      setContextMenu(null)
    }
  }

  const handleConfirm = () => {
    if (contextMenu && onAttachmentContextMenu) {
      // Create a synthetic mouse event for the callback
      const syntheticEvent = {
        preventDefault: () => {},
        stopPropagation: () => {}
      } as MouseEvent<HTMLDivElement>
      onAttachmentContextMenu(contextMenu.file, syntheticEvent)
    }
    setContextMenu(null)
  }

  const handleCancel = () => {
    setContextMenu(null)
  }

  const preparationStatuses = useAttachmentPreparationStatuses()

  if (isEmpty(files)) {
    return null
  }

  return (
    <>
      <ContentContainer>
        {files.map((file) => {
          const kind = getMediaKind(file)
          const preparationStatus = preparationStatuses.get(file.id)
          if (kind === 'audio' || kind === 'video') {
            return (
              <MediaDraftItem
                key={file.id}
                file={file}
                status={preparationStatus?.status}
                onRemove={() => setFiles(files.filter((f) => f.id !== file.id))}
              />
            )
          }
          return (
            <CustomTag
              key={file.id}
              icon={getFileIcon(file.ext)}
              color="#37a5aa"
              closable
              onClose={() => setFiles(files.filter((f) => f.id !== file.id))}
              onContextMenu={(event) => {
                void handleContextMenu(file, event)
              }}>
              <FileNameRender
                file={file}
                preparedSize={preparationStatus?.status === 'ready' ? preparationStatus.preparedSize : undefined}
                status={preparationStatus?.status}
              />
              {/* While preparing, the spinner is the chip's main content (inside FileNameRender). */}
              <PreparationStatus
                status={preparationStatus?.status === 'preparing' ? undefined : preparationStatus?.status}
              />
            </CustomTag>
          )
        })}
      </ContentContainer>

      {contextMenu && (
        <ConfirmDialog
          x={contextMenu.x}
          y={contextMenu.y}
          message={t('chat.input.paste_text_file_confirm')}
          onConfirm={handleConfirm}
          onCancel={handleCancel}
        />
      )}
    </>
  )
}

const ContentContainer = styled.div`
  width: 100%;
  padding: 5px 15px 5px 15px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 4px;
`

const MediaDraftContainer = styled.div`
  position: relative;
  display: flex;
  padding-right: 28px;
`

/** Stacking slot for the media row's preparation state. */
const MediaPreparationSlot = styled.span`
  position: absolute;
  left: 6px;
  bottom: 6px;
  display: flex;
  pointer-events: none;
`

const PreparationStatusIcon = styled.span<{ $failed: boolean }>`
  display: inline-flex;
  align-items: center;
  font-size: 11px;
  color: ${({ $failed }) => ($failed ? 'var(--color-error)' : 'var(--color-text-3)')};
`

const MediaRemoveButton = styled(Button)`
  position: absolute;
  top: 4px;
  right: 2px;
`

const FileName = styled.span`
  cursor: pointer;
  &:hover {
    text-decoration: underline;
  }
`

export default AttachmentPreview
