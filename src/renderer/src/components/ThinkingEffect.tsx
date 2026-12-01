import { motion } from 'motion/react'
import React, { useMemo } from 'react'
import styled from 'styled-components'

interface Props {
  isThinking: boolean
  thinkingTimeText: React.ReactNode
  content: string
  expanded: boolean
}

const ThinkingEffect: React.FC<Props> = ({ isThinking, thinkingTimeText, content, expanded }) => {
  const messages = useMemo(() => {
    const allLines = (content || '').split('\n')
    return allLines.filter((line) => line.trim() !== '')
  }, [content])

  const showThinking = useMemo(() => {
    return isThinking && !expanded
  }, [expanded, isThinking])

  const isCompactIdle = !showThinking && !expanded

  const LINE_HEIGHT = 14

  const containerHeight = useMemo(() => {
    if (!showThinking || messages.length < 1) return expanded ? 26 : 24
    return Math.min(72, Math.max(messages.length + 1, 2) * LINE_HEIGHT + 22)
  }, [showThinking, messages.length, expanded])

  return (
    <ThinkingContainer
      $compact={isCompactIdle}
      $thinking={isThinking}
      style={{ height: containerHeight }}
      className={expanded ? 'expanded' : ''}>
      <RailBar $compact={isCompactIdle} $thinking={isThinking} />

      <TextContainer $compact={isCompactIdle}>
        <Title $compact={isCompactIdle} className={!showThinking || !messages.length ? 'showThinking' : ''}>
          {thinkingTimeText}
        </Title>

        {showThinking && (
          <Content>
            <Messages
              style={{
                height: messages.length * LINE_HEIGHT
              }}
              initial={{
                y: -2
              }}
              animate={{
                y: -messages.length * LINE_HEIGHT - 2
              }}
              transition={{
                duration: 0.15,
                ease: 'linear'
              }}>
              {messages.map((message, index) => {
                if (index < messages.length - 5) return null

                return <Message key={index}>{message}</Message>
              })}
            </Messages>
          </Content>
        )}
      </TextContainer>
    </ThinkingContainer>
  )
}

const ThinkingContainer = styled.div<{ $compact?: boolean; $thinking?: boolean }>`
  width: ${(props) => (props.$compact ? 'fit-content' : '100%')};
  max-width: 100%;
  padding: 0;
  background: transparent;
  overflow: hidden;
  position: relative;
  display: flex;
  align-items: ${(props) => (props.$compact || !props.$thinking ? 'center' : 'flex-start')};
  gap: 8px;
  border: none;
  transition: height 150ms ease;
  pointer-events: none;
  user-select: none;
`

const RailBar = styled.span<{ $compact?: boolean; $thinking?: boolean }>`
  width: 1.5px;
  height: ${(props) => (props.$compact ? '12px' : '100%')};
  border-radius: 1px;
  flex-shrink: 0;
  background: ${(props) =>
    props.$thinking ? 'var(--color-primary)' : 'color-mix(in srgb, var(--color-text-3) 38%, transparent)'};
  transition:
    background-color 0.16s ease,
    height 150ms ease;
`

const Title = styled.div<{ $compact?: boolean }>`
  position: ${(props) => (props.$compact ? 'relative' : 'absolute')};
  inset: ${(props) => (props.$compact ? 'auto' : '0 0 auto 0')};
  display: flex;
  align-items: center;
  font-size: 12px;
  line-height: 14px;
  font-weight: 400;
  color: var(--color-text-2);
  padding: ${(props) => (props.$compact ? '0' : '5px 0')};
  white-space: nowrap;
  z-index: 99;
  transition:
    color 0.15s ease,
    padding-top 150ms;
  &.showThinking {
    padding-top: ${(props) => (props.$compact ? '0' : '5px')};
  }

  .thinking-title-main {
    font-size: 12px;
    line-height: 14px;
  }

  .thinking-title-meta {
    font-size: 12px;
    font-weight: 400;
    color: var(--color-text-3);
    line-height: 14px;
  }
`

const TextContainer = styled.div<{ $compact?: boolean }>`
  flex: ${(props) => (props.$compact ? '0 1 auto' : '1')};
  min-width: 0;
  height: ${(props) => (props.$compact ? 'auto' : '100%')};
  padding: ${(props) => (props.$compact ? '0' : '3px 0')};
  overflow: hidden;
  position: relative;
`

const Content = styled.div`
  width: 100%;
  height: 100%;
  mask: linear-gradient(
    to bottom,
    rgb(0 0 0 / 0%) 0%,
    rgb(0 0 0 / 0%) 35%,
    rgb(0 0 0 / 25%) 40%,
    rgb(0 0 0 / 100%) 90%,
    rgb(0 0 0 / 100%) 100%
  );
  position: relative;
`

const Messages = styled(motion.div)`
  width: 100%;
  position: absolute;
  top: 100%;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
`

const Message = styled.div`
  width: 100%;
  line-height: 14px;
  font-size: 11px;
  color: var(--color-text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

export default ThinkingEffect
