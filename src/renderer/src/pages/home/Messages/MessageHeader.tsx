import { mutedAuxiliaryTextStyles } from '@renderer/assets/styles/controlLuminance'
import DefaultUserAvatar, { isDefaultUserAvatar } from '@renderer/components/Avatar/DefaultUserAvatar'
import EmojiAvatar from '@renderer/components/Avatar/EmojiAvatar'
import ModelAvatar from '@renderer/components/Avatar/ModelAvatar'
import { HStack } from '@renderer/components/Layout'
import UserPopup from '@renderer/components/Popups/UserPopup'
import { APP_NAME, AppLogo, isLocalAi } from '@renderer/config/env'
import { useTheme } from '@renderer/context/ThemeProvider'
import type { MessageAssistantConfig } from '@renderer/hooks/useAssistant'
import useAvatar from '@renderer/hooks/useAvatar'
import { useChatContext } from '@renderer/hooks/useChatContext'
import { useMessageStyle, useSettings } from '@renderer/hooks/useSettings'
import { getMessageModelId } from '@renderer/services/MessagesService'
import { getModelName } from '@renderer/services/ModelService'
import type { Model, Topic } from '@renderer/types'
import type { Message } from '@renderer/types/newMessage'
import { firstLetter, isEmoji, removeLeadingEmoji } from '@renderer/utils'
import { Avatar, Checkbox, ConfigProvider, Tooltip } from 'antd'
import dayjs from 'dayjs'
import { Sparkle } from 'lucide-react'
import type { FC } from 'react'
import { memo, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

interface Props {
  message: Message
  // Presentation configuration only (no topics subscription); reads just the
  // assistant name for the avatar fallback. Tolerates undefined so a missing
  // assistant degrades to the model/user name instead of throwing.
  assistant: MessageAssistantConfig | undefined
  model?: Model
  topic: Topic
  isGroupContextMessage?: boolean
}

const getAvatarSource = (isLocalAi: boolean, _modelId: string | undefined) => {
  if (isLocalAi) return AppLogo
  // Custom-connection product: no curated model icon catalog in message UI.
  return undefined
}

const MessageHeader: FC<Props> = memo(({ assistant, model, message, topic, isGroupContextMessage }) => {
  const avatar = useAvatar()
  const { theme } = useTheme()
  const { userName } = useSettings()
  const { t } = useTranslation()
  const { isBubbleStyle } = useMessageStyle()

  const { isMultiSelectMode, selectedMessageIds, handleSelectMessage } = useChatContext(topic)

  const isSelected = selectedMessageIds?.includes(message.id)

  const avatarSource = useMemo(() => getAvatarSource(isLocalAi, getMessageModelId(message)), [message])

  const getUserName = useCallback(() => {
    if (isLocalAi && message.role !== 'user') {
      return APP_NAME
    }

    if (message.role === 'assistant') {
      return getModelName(model) || getMessageModelId(message) || ''
    }

    return userName || t('common.you')
  }, [message, model, t, userName])

  const isAssistantMessage = message.role === 'assistant'
  const isUserMessage = message.role === 'user'
  const isUserBubbleMessage = isBubbleStyle && isUserMessage && !isMultiSelectMode

  const username = useMemo(() => removeLeadingEmoji(getUserName()), [getUserName])
  // Missing-assistant fallback reuses the displayed name (model name/message
  // model id/user name) so the avatar initial stays consistent with the header.
  const avatarName = useMemo(() => firstLetter(assistant?.name || username).toUpperCase(), [assistant?.name, username])
  const displayModelName = model?.name?.trim()
  const modelTitle = displayModelName ?? model?.id?.trim() ?? username

  const userNameJustifyContent = useMemo(() => {
    if (!isBubbleStyle) return 'flex-start'
    if (isUserMessage && !isMultiSelectMode) return 'flex-end'
    return 'flex-start'
  }, [isBubbleStyle, isUserMessage, isMultiSelectMode])

  return (
    <Container className={isUserBubbleMessage ? 'message-header user-bubble-header' : 'message-header'}>
      {isAssistantMessage ? (
        isLocalAi ? (
          <Avatar
            src={avatarSource}
            size={35}
            style={{
              borderRadius: '25%',
              border: '1px solid var(--color-border-soft)',
              filter: theme === 'dark' ? 'invert(0.05)' : undefined
            }}>
            {avatarName}
          </Avatar>
        ) : model ? (
          <ModelAvatar model={model} size={35} />
        ) : avatarSource ? (
          <Avatar
            src={avatarSource}
            size={35}
            style={{
              borderRadius: '25%',
              border: 'none',
              filter: theme === 'dark' ? 'invert(0.05)' : undefined
            }}>
            {avatarName}
          </Avatar>
        ) : (
          <Avatar
            size={35}
            style={{
              borderRadius: '10px',
              border: '0.5px solid var(--color-border)',
              background:
                theme === 'dark'
                  ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.1) 0%, rgba(255, 255, 255, 0.04) 100%)'
                  : 'linear-gradient(180deg, rgba(0, 0, 0, 0.06) 0%, rgba(0, 0, 0, 0.03) 100%)',
              color: 'var(--color-text-2)',
              fontSize: '14px',
              fontWeight: 500
            }}>
            {avatarName}
          </Avatar>
        )
      ) : (
        <>
          {isEmoji(avatar) ? (
            <EmojiAvatar onClick={() => UserPopup.show()} size={35} fontSize={20}>
              {avatar}
            </EmojiAvatar>
          ) : isDefaultUserAvatar(avatar) ? (
            <DefaultUserAvatar size={35} onClick={() => UserPopup.show()} testId="message-user-default-avatar" />
          ) : (
            <Avatar
              src={avatar}
              size={35}
              style={{ borderRadius: '25%', cursor: 'pointer' }}
              onClick={() => UserPopup.show()}
            />
          )}
        </>
      )}
      {!isUserBubbleMessage && (
        <UserWrap>
          <HStack alignItems="center" justifyContent={userNameJustifyContent} style={{ minWidth: 0 }}>
            <UserName
              className="message-header-username"
              isBubbleStyle={isBubbleStyle && isUserMessage}
              theme={theme}
              title={isAssistantMessage ? modelTitle : username}>
              {username}
            </UserName>
            {isGroupContextMessage && (
              <Tooltip title={t('chat.message.useful.tip')}>
                <Sparkle fill="var(--color-primary)" strokeWidth={0} size={16} />
              </Tooltip>
            )}
          </HStack>
          {!isAssistantMessage && (
            <InfoWrap className="message-header-info-wrap text-(--color-text-3) text-[11px]">
              <MessageTime>{dayjs(message?.updatedAt ?? message.createdAt).format('MM/DD HH:mm')}</MessageTime>
            </InfoWrap>
          )}
        </UserWrap>
      )}
      {isMultiSelectMode && (
        <ConfigProvider wave={{ disabled: true }}>
          <HeaderSelectCheckbox
            checked={isSelected}
            onChange={(e) => handleSelectMessage(message.id, e.target.checked)}
            style={{ position: 'absolute', right: 0, top: 0 }}
          />
        </ConfigProvider>
      )}
    </Container>
  )
})

MessageHeader.displayName = 'MessageHeader'

const Container = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 10px;
  position: relative;
  margin-bottom: 8px;
  user-select: none;
`

/* Wave is disabled by the local ConfigProvider at the use site; collapse
   antd's check draw to a fast color switch so toggling never sweeps. */
const HeaderSelectCheckbox = styled(Checkbox)`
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

const UserWrap = styled.div`
  display: flex;
  flex-direction: row;
  align-items: baseline;
  gap: 8px;
  flex: 1;
  min-width: 0;
`

const InfoWrap = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
`

const UserName = styled.span<{ isBubbleStyle?: boolean; theme?: string }>`
  font-size: 14px;
  font-weight: 500;
  color: var(--color-text-1);
`

const MessageTime = styled.div`
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  ${mutedAuxiliaryTextStyles}
`

export default MessageHeader
