import { HStack } from '@renderer/components/Layout'
import type { Message } from '@renderer/types/newMessage'
import type { FC } from 'react'
import { memo } from 'react'
import styled from 'styled-components'

import MessageGroupModelList from './MessageGroupModelList'

interface Props {
  messages: Message[]
  selectMessageId: string
  setSelectedMessage: (message: Message) => void
  onReorderMessages: (messages: Message[]) => void
  /** BRANCH-12: non-owned/incomplete groups disable selector/reorder. */
  disabled?: boolean
}

// LOCK-105: the multi-model group menu bar always renders in fold/tag mode;
// the horizontal/vertical/grid layout selector and the grid settings popover
// are removed.
const MessageGroupMenuBar: FC<Props> = ({
  messages,
  selectMessageId,
  setSelectedMessage,
  onReorderMessages,
  disabled = false
}) => {
  // BRANCH-12: the whole bar is inert for non-owned/incomplete groups.
  const barDisabled = disabled

  // Edit-mode interaction blocking and message-toolbar hiding are owned
  // one layer up by the turn container (EditTurn): this bar renders
  // identically in all modes behind the outer shield, so ordinary
  // Sortable/selection behavior is preserved with no edit branches here.
  return (
    <GroupMenuBar className="group-menu-bar" aria-disabled={barDisabled}>
      <HStack style={{ alignItems: 'center', flex: 1, overflow: 'hidden' }}>
        <MessageGroupModelList
          messages={messages}
          selectMessageId={selectMessageId}
          setSelectedMessage={setSelectedMessage}
          onReorderMessages={onReorderMessages}
          disabled={barDisabled}
        />
      </HStack>
    </GroupMenuBar>
  )
}

const GroupMenuBar = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  margin: 6px 10px 12px 56px;
  justify-content: space-between;
  overflow: hidden;
  min-height: 30px;
  user-select: none;
`

export default memo(MessageGroupMenuBar)
