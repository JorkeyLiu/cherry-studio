import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { Sortable } from '@renderer/components/dnd'
import { HStack } from '@renderer/components/Layout'
import Scrollbar from '@renderer/components/Scrollbar'
import type { Model } from '@renderer/types'
import { AssistantMessageStatus, type Message } from '@renderer/types/newMessage'
import type { CSSProperties, FC } from 'react'
import { Fragment, memo, useCallback } from 'react'
import styled from 'styled-components'

import { captureAnswerTabSwitchIntent, useOptionalRouteViewportCommands } from './routeViewportContext'

/**
 * Shared horizontal answer-strip layout primitive.
 *
 * The enabled branch renders through `Sortable` (a horizontal flex list, which
 * the read-only branch cannot use because it must stay inert — no dnd context,
 * no drag reorder). Applied to BOTH branch containers so a non-owned group
 * (cross-topic reference prefix, inherited branch/fold group) keeps the exact
 * same presentation as an owned group: model tabs side by side in a single row
 * instead of stacked full-width rows. Layout only — inert interaction gating
 * is governed separately.
 */
export const answerGroupStripLayout: CSSProperties = {
  display: 'flex',
  flexDirection: 'row',
  alignItems: 'center',
  flexWrap: 'nowrap',
  gap: 6
}

interface MessageGroupModelListProps {
  messages: Message[]
  selectMessageId: string
  setSelectedMessage: (message: Message) => void
  onReorderMessages?: (messages: Message[]) => void
  /** BRANCH-12: non-owned groups render an inert list (no select, no drag). */
  disabled?: boolean
}

const MessageGroupModelList: FC<MessageGroupModelListProps> = ({
  messages,
  selectMessageId,
  setSelectedMessage,
  onReorderMessages,
  disabled = false
}) => {
  // Stable commands only (tab-switch intent capture needs the controller).
  const viewport = useOptionalRouteViewportCommands()

  const isMessageProcessing = useCallback((message: Message) => {
    return [
      AssistantMessageStatus.PENDING,
      AssistantMessageStatus.PROCESSING,
      AssistantMessageStatus.SEARCHING
    ].includes(message.status as AssistantMessageStatus)
  }, [])

  const handleSortEnd = useCallback(
    ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
      const reorderedMessages = [...messages]
      const [movedMessage] = reorderedMessages.splice(oldIndex, 1)
      reorderedMessages.splice(newIndex, 0, movedMessage)
      onReorderMessages?.(reorderedMessages)
    },
    [messages, onReorderMessages]
  )

  const renderLabel = useCallback(
    (message: Message) => {
      const isProcessing = isMessageProcessing(message)
      // BRANCH-12: the whole selector is inert when the group is
      // non-owned/incomplete — clicks never reach selection.
      // SWITCHING contract: capture the clicked tab's viewport offset
      // synchronously BEFORE selection/layout change so the keeper holds
      // the tab stationary (pointer stays over the tab). Fail-closed when
      // the owner refuses; selection still flows.
      const handleSelect = disabled
        ? undefined
        : () => {
            try {
              const controller = viewport?.controller
              if (controller) captureAnswerTabSwitchIntent(controller, message.id)
            } catch {}
            setSelectedMessage(message)
          }

      return (
        <SegmentedItem
          $isSelected={message.id === selectMessageId}
          data-testid="answer-group-selector"
          data-message-id={message.id}
          data-interaction-region="answer-tab"
          aria-disabled={disabled}
          onClick={handleSelect}>
          <SegmentedLabel $isSelected={message.id === selectMessageId}>
            <ModelAvatar className={isProcessing ? 'animation-pulse' : ''} model={message.model as Model} size={18} />
            <ModelName>{message.model?.name}</ModelName>
          </SegmentedLabel>
        </SegmentedItem>
      )
    },
    [disabled, isMessageProcessing, selectMessageId, setSelectedMessage, viewport]
  )

  return (
    <Container>
      <ModelsContainer>
        {disabled ? (
          // BRANCH-12: non-owned/incomplete groups render an inert list —
          // Sortable stays disabled (no drag reorder through read-only ancestor references).
          // Fragment keeps each selector a direct child of the layout
          // container, matching the enabled Sortable structure (no extra
          // span wrapper that would break the segmented-list direct-child
          // selectors). `answerGroupStripLayout` gives the plain div the same
          // horizontal strip layout Sortable provides for the enabled branch.
          <div className="segmented-list" style={answerGroupStripLayout} aria-disabled="true">
            {messages.map((message) => (
              <Fragment key={message.id}>{renderLabel(message)}</Fragment>
            ))}
          </div>
        ) : (
          <Sortable
            items={messages}
            itemKey="id"
            onSortEnd={handleSortEnd}
            renderItem={(message) => renderLabel(message)}
            horizontal
            useDragOverlay
            className="segmented-list"
            listStyle={answerGroupStripLayout}
          />
        )}
      </ModelsContainer>
    </Container>
  )
}

const Container = styled(HStack)`
  flex: 1;
  overflow: hidden;
  align-items: center;
`

const ModelsContainer = styled(Scrollbar)`
  display: flex;
  flex-direction: row;
  align-items: center;
  overflow-x: auto;
  flex: 1;
  padding: 0;

  &::-webkit-scrollbar {
    display: none;
  }

  .segmented-list {
    width: 100%;
    background-color: transparent;
  }
`

const SegmentedLabel = styled.div<{ $isSelected: boolean }>`
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 0;

  > *:first-child {
    opacity: ${({ $isSelected }) => ($isSelected ? 1 : 0.72)};
    transition: opacity 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  }
`

const ModelName = styled.span`
  font-weight: 500;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
`

const SegmentedItem = styled.div<{ $isSelected: boolean }>`
  cursor: pointer;
  flex-shrink: 0;
  padding: 0 10px;
  border-radius: 999px;
  border: 0.5px solid ${({ $isSelected }) => ($isSelected ? 'var(--color-border-soft)' : 'transparent')};
  background: ${({ $isSelected }) => ($isSelected ? 'var(--color-list-item)' : 'transparent')};
  box-shadow: ${({ $isSelected }) => ($isSelected ? 'var(--list-item-active-shadow-plain)' : 'none')};
  color: ${({ $isSelected }) => ($isSelected ? 'var(--color-text-1)' : 'var(--color-text-3)')};
  transition:
    background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
    border-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
    color 0.16s cubic-bezier(0.22, 1, 0.36, 1);

  &:hover {
    background: ${({ $isSelected }) => ($isSelected ? 'var(--color-list-item)' : 'var(--color-list-item-hover)')};
    color: ${({ $isSelected }) => ($isSelected ? 'var(--color-text-1)' : 'var(--color-text-2)')};

    ${SegmentedLabel} > *:first-child {
      opacity: 1;
    }
  }
`

export default memo(MessageGroupModelList)
