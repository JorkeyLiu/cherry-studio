import { frostedGlassRim, frostedPopoverShadow, frostedPopoverSurface } from '@renderer/assets/styles/glassSurface'
import { useEditMode } from '@renderer/context/EditModeContext'
import type { PreparedEditSelection, ResolvedPreparedEditSelection } from '@renderer/utils/editSelectionPreparation'
import { Button, Tooltip } from 'antd'
import { Clipboard, Copy, Redo2, Scissors, Trash2, Undo2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { styled } from 'styled-components'
const EditModeActionBar = () => {
  const { t } = useTranslation()
  const editMode = useEditMode()
  const {
    selectedGroupIds,
    selectedGroups,
    hasClipboard,
    canUndo,
    canRedo,
    isProcessing,
    isSelectionMutable,
    handleCopy,
    handleCut,
    handlePaste,
    handleDelete,
    handleUndo,
    handleRedo,
    handleClearSelection,
    toggleEditMode
  } = editMode
  // Shared prepared result when the hook supplies it. The hook return type
  // is extended by its owner in a sibling change; reading the optional
  // field here keeps legacy callers/tests (field omitted) on the resident
  // count below without inventing a second selection source.
  const preparedSelection = (editMode as { preparedSelection?: PreparedEditSelection }).preparedSelection
  // Toolbar stays visible at zero selection while edit mode is enabled
  // (mode state is the single source of truth; the parent mounts this bar
  // only when enabled). Closing exits edit mode, which clears the selection
  // through the existing mode-exit semantics (toggleEditMode(false)).
  const handleClose = () => {
    if (typeof toggleEditMode === 'function') {
      toggleEditMode(false)
    } else {
      handleClearSelection()
    }
  }

  // Shared prepared result is the count source when the hook supplies it:
  // a resolved (ready/read-only) selection counts its complete Main-derived
  // members regardless of what is resident; a supplied-but-unresolved proof
  // counts zero (fail closed, never a partial resident count). Legacy
  // callers that omit the field keep the resident-groups count.
  const preparedCandidate: ResolvedPreparedEditSelection | null =
    preparedSelection?.status === 'ready' || preparedSelection?.status === 'read-only' ? preparedSelection : null
  const preparedResolved: ResolvedPreparedEditSelection | null =
    preparedCandidate !== null &&
    preparedCandidate.selectedGroupIds.length === selectedGroupIds.length &&
    preparedCandidate.selectedGroupIds.every((id, index) => id === selectedGroupIds[index])
      ? preparedCandidate
      : null
  const totalSelectedMessages =
    typeof preparedSelection !== 'undefined'
      ? (preparedResolved?.selectedMessageIds?.length ?? 0)
      : selectedGroups.reduce((sum, g) => sum + g.messages.length, 0)

  return (
    <Container data-testid="edit-mode-action-bar">
      <ActionBar>
        <SelectionCount>{t('chat.edit.selected', { count: totalSelectedMessages })}</SelectionCount>
        <Separator aria-hidden="true" />
        <ActionButtons>
          {/* Copy/cut keep the plain toolbar behavior (one click, one action,
              unchanged testids and keyboard shortcuts). Tree capture is offered
              by the message context menu's copy/cut submenus instead. */}
          <Tooltip title={t('common.copy')}>
            <ActionButton
              shape="circle"
              color="default"
              variant="text"
              icon={<Copy size={15} />}
              data-testid="edit-copy-btn"
              disabled={totalSelectedMessages === 0}
              onClick={handleCopy}
            />
          </Tooltip>
          <Tooltip title={t('chat.edit.cutAction')}>
            <ActionButton
              shape="circle"
              color="default"
              variant="text"
              icon={<Scissors size={15} />}
              data-testid="edit-cut-btn"
              // BRANCH-12: 选集不可变时剪切禁用；Copy 保持允许。
              disabled={!isSelectionMutable}
              onClick={handleCut}
            />
          </Tooltip>
          <Tooltip title={t('chat.edit.pasteAction')}>
            <ActionButton
              shape="circle"
              color="default"
              variant="text"
              icon={<Clipboard size={15} />}
              data-testid="edit-paste-btn"
              disabled={!hasClipboard}
              onClick={() => void handlePaste()}
            />
          </Tooltip>
          <Tooltip title={t('chat.edit.deleteAction')}>
            <ActionButton
              shape="circle"
              color="danger"
              variant="text"
              danger
              icon={<Trash2 size={15} />}
              data-testid="edit-delete-btn"
              // BRANCH-12: 选集不可变时删除禁用（含一个 non-owned 即整体）。
              disabled={!isSelectionMutable}
              onClick={() => void handleDelete()}
            />
          </Tooltip>
          <Tooltip title={t('chat.edit.undoAction')}>
            <ActionButton
              shape="circle"
              color="default"
              variant="text"
              icon={<Undo2 size={15} />}
              data-testid="edit-undo-btn"
              disabled={!canUndo || isProcessing}
              onClick={() => void handleUndo()}
            />
          </Tooltip>
          <Tooltip title={t('chat.edit.redoAction')}>
            <ActionButton
              shape="circle"
              color="default"
              variant="text"
              icon={<Redo2 size={15} />}
              data-testid="edit-redo-btn"
              disabled={!canRedo || isProcessing}
              onClick={() => void handleRedo()}
            />
          </Tooltip>
          <Tooltip title={t('chat.edit.deselect')}>
            <ActionButton
              shape="circle"
              color="default"
              variant="text"
              icon={<X size={14} />}
              data-testid="edit-close-btn"
              onClick={handleClose}
            />
          </Tooltip>
        </ActionButtons>
      </ActionBar>
    </Container>
  )
}

const Container = styled.div`
  position: absolute;
  top: calc(var(--chat-band, var(--navbar-height, 44px)) + 8px);
  left: 0;
  right: 0;
  z-index: 10;
  display: flex;
  justify-content: center;
  align-items: center;
  padding: 0 16px;
  pointer-events: none;
`

const ActionBar = styled.div`
  position: relative;
  display: flex;
  align-items: center;
  height: 34px;
  max-width: 100%;
  padding: 0 6px 0 12px;
  border: none;
  border-radius: 9999px;
  overflow: clip;
  gap: 8px;
  pointer-events: auto;
  // The bar now lives in the overlay titlebar drag root (see
  // EditModeActionBarHost): the interactive pill must opt out of window drag
  // so its buttons receive clicks. No-op anywhere outside a drag root.
  -webkit-app-region: no-drag;
  ${frostedPopoverSurface}
  ${frostedGlassRim}
  ${frostedPopoverShadow}
`

const Separator = styled.div`
  width: 1px;
  height: 14px;
  background-color: var(--color-border);
  flex: 0 0 auto;
`

const ActionButtons = styled.div`
  display: flex;
  align-items: center;
  gap: 2px;
`

const ActionButton = styled(Button)`
  && {
    width: 24px;
    height: 24px;
    min-width: 24px;
    padding: 0;
    border-radius: 9999px;
    flex-shrink: 0;
    color: var(--color-text-1);
    opacity: 0.86;
    transition:
      background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
      color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
      opacity 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  }

  && .lucide {
    color: inherit;
    transition: color 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  }

  &&:not(:disabled):not(.ant-btn-disabled):not(.ant-btn-dangerous):hover {
    background-color: var(--color-list-item);
    color: var(--color-text-1);
    opacity: 1;
  }

  &&.ant-btn-dangerous:not(:disabled):not(.ant-btn-disabled):hover {
    background-color: color-mix(in srgb, var(--color-error) 14%, transparent);
    color: var(--color-error);
    opacity: 1;
  }

  &&:disabled,
  &&.ant-btn-disabled {
    background-color: transparent;
    color: var(--color-text-3);
    opacity: 0.45;
    cursor: not-allowed;
  }

  &&:disabled:hover,
  &&.ant-btn-disabled:hover {
    background-color: transparent;
  }
`

const SelectionCount = styled.div`
  color: var(--color-text-2);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  user-select: none;
  flex-shrink: 0;
`

export default EditModeActionBar
