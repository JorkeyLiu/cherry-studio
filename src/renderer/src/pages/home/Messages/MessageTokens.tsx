// import { useRuntime } from '@renderer/hooks/useRuntime'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus } from '@renderer/types/newMessage'
import { Popover } from 'antd'
import { t } from 'i18next'
import styled from 'styled-components'

import { computeResponseTokenSpeed, formatTokenSpeed, resolveOutputTokens } from './messageTokensMetrics'

interface MessageTokensProps {
  message: Message
  isLastMessage?: boolean
}

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const MessageTokens: React.FC<MessageTokensProps> = ({ message }) => {
  // const { generating } = useRuntime()
  const locateMessage = () => {
    void EventEmitter.emit(EVENT_NAMES.NAVIGATE_TO_MESSAGE, message.id)
  }

  const getPrice = () => {
    const inputTokens = message?.usage?.prompt_tokens ?? 0
    const outputTokens = message?.usage?.completion_tokens ?? 0
    const model = message.model

    // For OpenRouter, use the cost directly from usage if available
    if (model?.provider === 'openrouter' && message?.usage?.cost !== undefined) {
      return message.usage.cost
    }

    if (!model || model.pricing?.input_per_million_tokens === 0 || model.pricing?.output_per_million_tokens === 0) {
      return 0
    }
    return (
      (inputTokens * (model.pricing?.input_per_million_tokens ?? 0) +
        outputTokens * (model.pricing?.output_per_million_tokens ?? 0)) /
      1000000
    )
  }

  const getPriceString = () => {
    const price = getPrice()
    if (price === 0) {
      return ''
    }
    // For OpenRouter, always show cost even without pricing config
    const shouldShowCost = message.model?.provider === 'openrouter' || price > 0
    if (!shouldShowCost) {
      return ''
    }
    const currencySymbol = message.model?.pricing?.currencySymbol || '$'
    return `| ${t('models.price.cost')}: ${currencySymbol}${price.toFixed(6)}`
  }

  if (message.role === 'user') {
    // User turns carry only input tokens: prefer the prompt count, fall back to
    // the recorded total. No output count and no speed are invented.
    const inputTokens = isFiniteNonNegative(message.usage?.prompt_tokens)
      ? message.usage.prompt_tokens
      : isFiniteNonNegative(message.usage?.total_tokens)
        ? message.usage.total_tokens
        : undefined

    if (inputTokens === undefined) {
      return null
    }

    return (
      <MessageMetadata className="message-tokens" onClick={locateMessage}>
        <span className="tokens">
          <span>↑{inputTokens}</span>
        </span>
      </MessageMetadata>
    )
  }

  if (message.role === 'assistant') {
    const promptTokens = isFiniteNonNegative(message.usage?.prompt_tokens) ? message.usage.prompt_tokens : undefined
    const outputTokens = resolveOutputTokens(message.usage?.completion_tokens, message.metrics?.completion_tokens)
    // Speed describes one final, successful response and comes ONLY from the
    // persisted client-received measurement. Counts are never a fallback, and
    // no TTFT is required.
    const tokenSpeed =
      message.status === AssistantMessageStatus.SUCCESS
        ? computeResponseTokenSpeed(message.metrics?.stream_output)
        : undefined
    const metricsText = tokenSpeed !== undefined ? t('settings.messages.metrics') : ''
    const priceText = getPriceString()
    const hasContent =
      promptTokens !== undefined || outputTokens !== undefined || tokenSpeed !== undefined || priceText.length > 0

    if (!hasContent) {
      return null
    }

    const tokensInfo = (
      <span className="tokens">
        {promptTokens !== undefined && <span>↑{promptTokens}</span>}
        {outputTokens !== undefined && <span>↓{outputTokens}</span>}
        {tokenSpeed !== undefined && <span>{formatTokenSpeed(tokenSpeed)}</span>}
        {priceText && <span>{priceText}</span>}
      </span>
    )

    return (
      <MessageMetadata className="message-tokens" onClick={locateMessage}>
        {metricsText ? (
          <Popover content={metricsText} placement="top" trigger="hover" styles={{ root: { fontSize: 11 } }}>
            {tokensInfo}
          </Popover>
        ) : (
          tokensInfo
        )}
      </MessageMetadata>
    )
  }

  return null
}

const MessageMetadata = styled.div`
  font-size: 10px;
  color: var(--color-text-3);
  user-select: none;
  cursor: pointer;
  text-align: right;

  .tokens span {
    padding: 0 2px;
  }
`

export default MessageTokens
