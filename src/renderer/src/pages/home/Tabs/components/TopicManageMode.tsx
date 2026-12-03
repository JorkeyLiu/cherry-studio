import { loggerService } from '@logger'
import AssistantAvatar from '@renderer/components/Avatar/AssistantAvatar'
import { modelGenerating } from '@renderer/hooks/useRuntime'
import { softDeleteOrdinaryTopic } from '@renderer/services/db/topicTrashLifecycle'
import type { Assistant, Topic } from '@renderer/types'
import { cn } from '@renderer/utils'
import { selectTopicAfterRemoval } from '@renderer/utils/sort'
import { Dropdown, Tooltip } from 'antd'
import { CheckSquare, FolderOutput, Square, Trash2, XIcon } from 'lucide-react'
import type { FC, PropsWithChildren } from 'react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

export interface TopicManageModeState {
  isManageMode: boolean
  selectedIds: Set<string>
  searchText: string
  enterManageMode: () => void
  exitManageMode: () => void
  toggleSelectTopic: (topicId: string) => void
  setSelectedIds: React.Dispatch<React.SetStateAction<Set<string>>>
  setSearchText: React.Dispatch<React.SetStateAction<string>>
}

/**
 * Hook for managing topic selection state
 */
export function useTopicManageMode(): TopicManageModeState {
  const [isManageMode, setIsManageMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [searchText, setSearchText] = useState('')

  const enterManageMode = useCallback(() => {
    setIsManageMode(true)
    setSelectedIds(new Set())
    setSearchText('')
  }, [])

  const exitManageMode = useCallback(() => {
    setIsManageMode(false)
    setSelectedIds(new Set())
    setSearchText('')
  }, [])

  const toggleSelectTopic = useCallback((topicId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(topicId)) {
        next.delete(topicId)
      } else {
        next.add(topicId)
      }
      return next
    })
  }, [])

  return {
    isManageMode,
    selectedIds,
    searchText,
    enterManageMode,
    exitManageMode,
    toggleSelectTopic,
    setSelectedIds,
    setSearchText
  }
}

interface TopicManagePanelProps {
  assistant: Assistant
  assistants: Assistant[]
  activeTopic: Topic
  setActiveTopic: (topic: Topic) => void
  updateTopics: (topics: Topic[]) => void
  moveTopic: (topic: Topic, toAssistant: Assistant) => Promise<void>
  manageState: TopicManageModeState
  filteredTopics: Topic[]
  onTrashChanged?: () => void
}

/**
 * Bottom panel component for topic management mode
 */
export const TopicManagePanel: React.FC<TopicManagePanelProps> = ({
  assistant,
  assistants,
  activeTopic,
  setActiveTopic,
  updateTopics,
  moveTopic,
  manageState,
  filteredTopics,
  onTrashChanged
}) => {
  const { t } = useTranslation()
  const logger = useMemo(() => loggerService.withContext('TopicManageMode'), [])
  const { isManageMode, selectedIds, searchText, exitManageMode, setSelectedIds } = manageState

  // Topics that can be selected: non-pinned topics, narrowed to the header
  // search filter whenever a filter is active (single search UI lives in the
  // Topics header; there is no bottom search control/state).
  const selectableTopics = useMemo(() => {
    const baseTopics = searchText.trim() ? filteredTopics : assistant.topics
    return (baseTopics ?? []).filter((topic) => !topic.pinned)
  }, [assistant.topics, filteredTopics, searchText])

  // Check if all selectable topics are selected
  const isAllSelected = useMemo(() => {
    return selectableTopics.length > 0 && selectableTopics.every((topic) => selectedIds.has(topic.id))
  }, [selectableTopics, selectedIds])

  // Other assistants for move operation
  const otherAssistants = useMemo(() => assistants.filter((a) => a.id !== assistant.id), [assistants, assistant.id])

  // Handle select all / deselect all
  const handleSelectAll = useCallback(() => {
    if (isAllSelected) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(selectableTopics.map((topic) => topic.id)))
    }
  }, [isAllSelected, selectableTopics, setSelectedIds])

  // Handle clear selection
  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set())
  }, [setSelectedIds])

  // Handle delete selected topics
  const handleDeleteSelected = useCallback(async () => {
    if (selectedIds.size === 0) return

    const remainingTopics = assistant.topics.filter((topic) => !selectedIds.has(topic.id))
    if (remainingTopics.length === 0) {
      window.toast.error(t('chat.topics.manage.error.at_least_one'))
      return
    }

    const confirmed = await window.modal.confirm({
      title: t('chat.topics.manage.delete.confirm.title'),
      content: t('chat.topics.manage.delete.confirm.content', { count: selectedIds.size }),
      centered: true,
      okButtonProps: { danger: true }
    })

    if (!confirmed) return

    await modelGenerating()

    const topicsToDelete = assistant.topics.filter((topic) => selectedIds.has(topic.id))

    // Soft-delete topics (move to trash). Phase 5.2B: all topics go through
    // SQLite (LOCK-521/524). Redux below only removes topics whose mutation
    // succeeded (LOCK-528).
    const results = await Promise.allSettled(
      topicsToDelete.map((topic) => softDeleteOrdinaryTopic(topic.id, topic.name).then(() => topic.id))
    )

    // Filter successful ids
    const successfulIds = new Set(
      results.filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled').map((r) => r.value)
    )

    const actualRemainingTopics = assistant.topics.filter((topic) => !successfulIds.has(topic.id))
    updateTopics(actualRemainingTopics)

    // The selection follows the shared post-removal rule against the topics
    // that ACTUALLY remain (partial failures stay in the list): it only moves
    // when the active topic itself was removed, and then to the first remaining
    // ordinary topic instead of the literal first row (which may be pinned).
    const fallback = selectTopicAfterRemoval(actualRemainingTopics, successfulIds, activeTopic.id)
    if (fallback) {
      setActiveTopic(fallback)
    }

    if (successfulIds.size === topicsToDelete.length) {
      window.toast.success(t('chat.topics.manage.delete.success', { count: successfulIds.size }))
    } else if (successfulIds.size > 0) {
      window.toast.warning(
        t('chat.topics.manage.delete.partial_success', {
          successCount: successfulIds.size,
          failedCount: topicsToDelete.length - successfulIds.size
        })
      )
    } else {
      window.toast.error(t('chat.topics.manage.delete.error'))
    }
    if (successfulIds.size > 0) {
      onTrashChanged?.()
    }
    exitManageMode()
  }, [selectedIds, assistant.topics, activeTopic.id, setActiveTopic, t, exitManageMode, updateTopics, onTrashChanged])

  // Handle move selected topics to another assistant
  const handleMoveSelected = useCallback(
    async (targetAssistantId: string) => {
      if (selectedIds.size === 0) return

      const targetAssistant = assistants.find((a) => a.id === targetAssistantId)
      if (!targetAssistant) return

      const remainingTopics = assistant.topics.filter((topic) => !selectedIds.has(topic.id))
      if (remainingTopics.length === 0) {
        window.toast.error(t('chat.topics.manage.error.at_least_one'))
        return
      }

      await modelGenerating()

      const movedTopics = [...selectedIds]
        .map((id) => assistant.topics.find((topic) => topic.id === id))
        .filter((topic): topic is Topic => topic !== undefined)
      const results = await Promise.allSettled(movedTopics.map((topic) => moveTopic(topic, targetAssistant)))
      const movedCount = results.filter((result) => result.status === 'fulfilled').length
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') {
          logger.error(`Failed to move topic ${movedTopics[index].id}`, result.reason as Error)
        }
      }

      const movedIds = new Set(
        results.flatMap((result, index) => (result.status === 'fulfilled' ? [movedTopics[index].id] : []))
      )
      // Candidates come from the moves that actually succeeded; the selection
      // only moves when the active topic itself left the list.
      const actualRemainingTopics = assistant.topics.filter((topic) => !movedIds.has(topic.id))
      const fallback = selectTopicAfterRemoval(actualRemainingTopics, movedIds, activeTopic.id)
      if (fallback) {
        setActiveTopic(fallback)
      }

      if (movedCount === movedTopics.length) {
        window.toast.success(t('chat.topics.manage.move.success', { count: movedCount }))
      } else if (movedCount > 0) {
        window.toast.warning(t('chat.topics.manage.move.partial_success', { count: movedCount }))
      } else {
        window.toast.error(t('chat.topics.manage.move.error'))
      }
      if (movedCount === 0) return
      exitManageMode()
    },
    [selectedIds, assistant.topics, assistants, moveTopic, activeTopic.id, setActiveTopic, t, exitManageMode]
  )

  if (!isManageMode) return null

  // Manage mode toolbar (single search UI lives in the Topics header).
  return (
    <ManagePanel>
      <ManagePanelContent>
        <LeftGroup>
          <Tooltip title={isAllSelected ? t('chat.topics.manage.deselect_all') : t('common.select_all')}>
            <ManageIconButton onClick={handleSelectAll}>
              {isAllSelected ? <CheckSquare size={16} /> : <Square size={16} />}
            </ManageIconButton>
          </Tooltip>
          {selectedIds.size > 0 && (
            <Tooltip title={t('chat.topics.manage.clear_selection')}>
              <SelectedBadge onClick={handleClearSelection}>{selectedIds.size}</SelectedBadge>
            </Tooltip>
          )}
        </LeftGroup>
        <RightGroup>
          <Dropdown
            menu={{
              items: otherAssistants.map((a) => ({
                key: a.id,
                label: a.name,
                icon: <AssistantAvatar assistant={a} size={18} />,
                onClick: () => handleMoveSelected(a.id),
                disabled: selectedIds.size === 0
              }))
            }}
            trigger={['click']}
            disabled={selectedIds.size === 0 || otherAssistants.length === 0}>
            <Tooltip title={t('chat.topics.move_to')}>
              <ManageIconButton
                data-testid="topic-batch-move-btn"
                aria-label={t('chat.topics.move_to')}
                disabled={selectedIds.size === 0 || otherAssistants.length === 0}>
                <FolderOutput size={16} />
              </ManageIconButton>
            </Tooltip>
          </Dropdown>
          <Tooltip title={t('common.delete')}>
            <ManageIconButton danger onClick={handleDeleteSelected} disabled={selectedIds.size === 0}>
              <Trash2 size={16} />
            </ManageIconButton>
          </Tooltip>
          <ManageDivider />
          <Tooltip title={t('common.cancel')}>
            <ManageIconButton onClick={exitManageMode}>
              <XIcon size={16} />
            </ManageIconButton>
          </Tooltip>
        </RightGroup>
      </ManagePanelContent>
    </ManagePanel>
  )
}

// Normal-flow footer: occupies flex layout space below the list (no overlay,
// no magic clearance). The Topics list keeps flex-1/min-h-0 so the last row
// stays reachable at small heights.
const ManagePanel: FC<PropsWithChildren> = ({ children }) => (
  <div data-testid="topic-manage-toolbar" className="w-full shrink-0 px-3 pb-3">
    <div className="flex w-full flex-row items-center rounded-xl bg-[var(--color-background)] px-3 py-2 shadow-[0_4px_12px_rgba(0,0,0,0.15),0_0_0_1px_var(--color-border)]">
      {children}
    </div>
  </div>
)

const ManagePanelContent: FC<PropsWithChildren> = ({ children }) => (
  <div className="flex w-full min-w-0 flex-row items-center gap-1 overflow-hidden">{children}</div>
)

interface ManageIconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  danger?: boolean
}

const ManageIconButton: FC<PropsWithChildren<ManageIconButtonProps>> = ({
  children,
  className,
  danger,
  disabled,
  ...props
}) => (
  <button
    {...props}
    type="button"
    disabled={disabled}
    className={cn(
      'flex h-7 w-7 shrink-0 items-center justify-center rounded-full border-none bg-transparent text-[var(--color-text-2)] transition-all duration-200',
      disabled ? 'cursor-not-allowed opacity-40' : 'cursor-pointer',
      !disabled && !danger && 'hover:bg-[var(--color-background-mute)] hover:text-[var(--color-text-1)]',
      danger && 'text-[var(--color-error)]',
      danger && !disabled && 'hover:bg-[var(--color-error)] hover:text-white [&:hover>svg]:text-white',
      className
    )}>
    {children}
  </button>
)

const ManageDivider: FC = () => <div className="mx-1 h-5 w-px bg-[var(--color-border)]" />

const LeftGroup: FC<PropsWithChildren> = ({ children }) => <div className="flex items-center gap-1">{children}</div>

const RightGroup: FC<PropsWithChildren> = ({ children }) => (
  <div className="ml-auto flex items-center gap-1">{children}</div>
)

const SelectedBadge: FC<PropsWithChildren<React.HTMLAttributes<HTMLSpanElement>>> = ({
  children,
  className,
  ...props
}) => (
  <span
    {...props}
    className={cn(
      'inline-flex h-[18px] min-w-[18px] cursor-pointer items-center justify-center rounded-[9px] bg-[var(--color-primary)] px-[5px] font-medium text-[11px] text-[var(--color-primary-foreground)] transition-opacity duration-200 hover:opacity-[0.85]',
      className
    )}>
    {children}
  </span>
)

export default TopicManagePanel
