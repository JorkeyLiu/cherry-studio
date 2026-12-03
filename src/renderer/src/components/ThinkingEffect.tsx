import React, { useMemo } from 'react'
import styled from 'styled-components'

interface Props {
  /** Header chrome is always stable; the preview is a separate body surface. */
  variant?: 'header' | 'preview'
  isThinking: boolean
  thinkingTimeText: React.ReactNode
  content: string
  /** Reflected for diagnostics only; never changes header geometry. */
  expanded?: boolean
}

const ThinkingEffect: React.FC<Props> = ({
  variant = 'header',
  isThinking,
  thinkingTimeText,
  content,
  expanded = false
}) => {
  const messages = useMemo(() => {
    const allLines = (content || '').split('\n')
    return allLines.filter((line) => line.trim() !== '')
  }, [content])

  if (variant === 'preview') {
    return (
      <Preview data-thinking-effect="preview" data-streaming={isThinking ? 'true' : 'false'}>
        {messages.map((message, index) => {
          if (index < messages.length - 5) return null
          return <PreviewLine key={index}>{message}</PreviewLine>
        })}
      </Preview>
    )
  }

  return (
    <HeaderTitle
      data-testid="thinking-header-title"
      data-thinking-effect="header"
      data-expanded={expanded ? 'true' : 'false'}>
      {thinkingTimeText}
    </HeaderTitle>
  )
}

/**
 * A fixed 24px chrome row. The title baseline must not depend on the fold
 * state or on whether reasoning is still streaming — the body owns every
 * changing surface below this row.
 */
const HeaderTitle = styled.div`
  display: flex;
  align-items: center;
  height: 24px;
  min-height: 24px;
  padding: 0;
  margin: 0;
  font-size: 12px;
  line-height: 14px;
  font-weight: 400;
  color: var(--color-text-2);
  white-space: nowrap;

  .thinking-title-main,
  .thinking-title-meta {
    font-size: 12px;
    line-height: 14px;
  }

  .thinking-title-meta {
    font-weight: 400;
    color: var(--color-text-3);
  }
`

/** Collapsed live preview: body content, never header geometry. */
const Preview = styled.div`
  width: 100%;
  padding: 6px 0 4px;
  overflow: hidden;
  mask: linear-gradient(
    to bottom,
    rgb(0 0 0 / 0%) 0%,
    rgb(0 0 0 / 0%) 35%,
    rgb(0 0 0 / 25%) 40%,
    rgb(0 0 0 / 100%) 90%,
    rgb(0 0 0 / 100%) 100%
  );
`

const PreviewLine = styled.div`
  width: 100%;
  line-height: 14px;
  font-size: 11px;
  color: var(--color-text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

export default ThinkingEffect
