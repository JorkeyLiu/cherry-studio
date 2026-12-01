import { lightbulbVariants } from '@renderer/utils/motionVariants'
import { ChevronRight, Lightbulb } from 'lucide-react'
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
    if (!showThinking || messages.length < 1) return expanded ? 34 : 30
    return Math.min(75, Math.max(messages.length + 1, 2) * LINE_HEIGHT + 25)
  }, [showThinking, messages.length, expanded])

  return (
    <ThinkingContainer
      $compact={isCompactIdle}
      style={{ height: containerHeight }}
      className={expanded ? 'expanded' : ''}>
      <LoadingContainer $compact={isCompactIdle}>
        <motion.div variants={lightbulbVariants} animate={isThinking ? 'active' : 'idle'} initial="idle">
          <Lightbulb size={13} style={{ transition: 'width,height, 150ms' }} />
        </motion.div>
      </LoadingContainer>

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
      <ArrowContainer $compact={isCompactIdle} className={expanded ? 'expanded' : ''}>
        <ChevronRight size={isCompactIdle ? 14 : 16} color="var(--color-text-3)" strokeWidth={1.6} />
      </ArrowContainer>
    </ThinkingContainer>
  )
}

const ThinkingContainer = styled.div<{ $compact?: boolean }>`
  width: ${(props) => (props.$compact ? 'fit-content' : '100%')};
  max-width: 100%;
  border-radius: ${(props) => (props.$compact ? '9999px' : '12px')};
  padding: ${(props) => (props.$compact ? '0 10px 0 6px' : '0')};
  background: var(--color-list-item-hover);
  overflow: hidden;
  position: relative;
  display: flex;
  align-items: center;
  border: 0.5px solid var(--color-border-soft);
  transition:
    height 150ms ease,
    border-radius 150ms ease,
    background-color 0.18s cubic-bezier(0.22, 1, 0.36, 1),
    border-color 0.18s cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
  user-select: none;
  &.expanded {
    border-radius: 12px 12px 0 0;
    border-bottom-color: transparent;
  }
`

const Title = styled.div<{ $compact?: boolean }>`
  position: ${(props) => (props.$compact ? 'relative' : 'absolute')};
  inset: ${(props) => (props.$compact ? 'auto' : '0 0 auto 0')};
  display: flex;
  align-items: center;
  font-size: 12.5px;
  line-height: 14px;
  font-weight: 500;
  color: var(--color-text-2);
  padding: ${(props) => (props.$compact ? '0 4px 0 2px' : '8px 0')};
  white-space: nowrap;
  z-index: 99;
  transition: padding-top 150ms;
  &.showThinking {
    padding-top: ${(props) => (props.$compact ? '0' : '8px')};
  }

  .thinking-title-main {
    font-size: 12.5px;
    line-height: 14px;
  }

  .thinking-title-meta {
    font-size: 12px;
    font-weight: 400;
    color: var(--color-text-3);
    line-height: 14px;
  }
`

const LoadingContainer = styled.div<{ $compact?: boolean }>`
  width: ${(props) => (props.$compact ? '22px' : '32px')};
  display: flex;
  justify-content: center;
  align-items: center;
  height: 100%;
  flex-shrink: 0;
  position: relative;
  transition: width 150ms;
  > div {
    display: flex;
    justify-content: center;
    align-items: center;
  }
`

const TextContainer = styled.div<{ $compact?: boolean }>`
  flex: ${(props) => (props.$compact ? '0 1 auto' : '1')};
  min-width: 0;
  height: ${(props) => (props.$compact ? 'auto' : '100%')};
  padding: ${(props) => (props.$compact ? '0' : '5px 0')};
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
  color: var(--color-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const ArrowContainer = styled.div<{ $compact?: boolean }>`
  width: ${(props) => (props.$compact ? '18px' : '36px')};
  display: flex;
  justify-content: center;
  align-items: center;
  height: 100%;
  flex-shrink: 0;
  position: relative;
  color: var(--color-border);
  transition: transform 150ms;
  &.expanded {
    transform: rotate(90deg);
  }
`

export default ThinkingEffect
