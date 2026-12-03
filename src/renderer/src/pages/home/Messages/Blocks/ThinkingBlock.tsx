import { CheckOutlined } from '@ant-design/icons'
import { loggerService } from '@logger'
import ThinkingEffect from '@renderer/components/ThinkingEffect'
import { useSettings } from '@renderer/hooks/useSettings'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { MessageBlockStatus, type ThinkingMessageBlock } from '@renderer/types/newMessage'
import { Tooltip } from 'antd'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import Markdown from '../../Markdown/Markdown'
import { useMeasuredExpansion } from '../measuredHeightMotion'
import { useOptionalRouteViewportCommands } from '../routeViewportContext'
import { useExportThinkingExpansion } from './exportThinkingExpansion'

const logger = loggerService.withContext('ThinkingBlock')
interface Props {
  block: ThinkingMessageBlock
}

type FoldContentKind = 'preview' | 'body' | null

const ThinkingBlock: React.FC<Props> = ({ block }) => {
  const [copied, setCopied] = useTemporaryValue(false, 2000)
  const { t } = useTranslation()
  // LOCK-104: messages use the system font (fontSize remains user-configurable).
  const { fontSize, thoughtAutoCollapse } = useSettings()
  // An image export freezes its own expansion option (`true` = expanded,
  // `false` = collapsed). It wins over both the live automatic-collapse setting
  // and the streaming state, so the exported image never depends on the
  // current chat toggle. Outside an export tree the override is `null` and the
  // live behavior below is exactly the previous one.
  const exportThinkingExpansion = useExportThinkingExpansion()
  const autoCollapse = exportThinkingExpansion === null ? thoughtAutoCollapse : !exportThinkingExpansion
  const [activeKey, setActiveKey] = useState<'thought' | ''>(autoCollapse ? '' : 'thought')

  const isThinking = useMemo(() => block.status === MessageBlockStatus.STREAMING, [block.status])
  const hasVisibleReasoning = useMemo(() => /\S/.test(block.content || ''), [block.content])
  const expanded = activeKey === 'thought'

  useEffect(() => {
    setActiveKey(autoCollapse ? '' : 'thought')
  }, [isThinking, autoCollapse])

  const copyThought = useCallback(() => {
    if (block.content) {
      navigator.clipboard
        .writeText(block.content)
        .then(() => {
          window.toast.success({ title: t('message.copied'), key: 'copy-message' })
          setCopied(true)
        })
        .catch((error) => {
          logger.error('Failed to copy text:', error)
          window.toast.error({ title: t('message.copy.failed'), key: 'copy-message-error' })
        })
    }
  }, [block.content, setCopied, t])

  // One owned body surface: the collapsed live preview and the expanded
  // Markdown are mutually exclusive. Collapsing a STREAMING block mounts the
  // preview in the same render, so the height owner retargets the one open
  // frame from its live body height to the preview endpoint instead of closing
  // to zero and growing the preview back as a second episode. Only a close to
  // no content (terminal reasoning) keeps the outgoing body mounted for the
  // whole close episode; its removal is driven by the height driver's own
  // completion promise, never by a second timer or presence clock.
  const desiredContent: FoldContentKind = expanded ? 'body' : isThinking && hasVisibleReasoning ? 'preview' : null
  const [foldContent, setFoldContent] = useState<FoldContentKind>(desiredContent)
  const desiredRef = useRef(desiredContent)
  desiredRef.current = desiredContent
  // The body must be in the DOM in the SAME render that opens the frame;
  // otherwise the height owner measures an empty node and skips the motion.
  const contentKind: FoldContentKind = expanded ? 'body' : desiredContent === 'preview' ? 'preview' : foldContent
  const frameOpen = expanded || contentKind === 'preview'

  useLayoutEffect(() => {
    if (expanded) {
      if (foldContent !== 'body') setFoldContent('body')
      return
    }
    if (foldContent !== 'body' && foldContent !== desiredContent) setFoldContent(desiredContent)
  }, [expanded, desiredContent, foldContent])

  // One height owner for the whole folded surface: the fixed header stays
  // chrome and every changing surface below it is measured and driven by the
  // shared retraceable fold clock. While reasoning streams into the expanded
  // body, the SAME frame retargets from its live height; Markdown's inner
  // height follow is explicitly disabled below.
  const frameRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const viewportCommands = useOptionalRouteViewportCommands()
  useMeasuredExpansion({
    expanded: frameOpen,
    contentKey: contentKind,
    frameRef,
    contentRef,
    onSettledLayout: () => {
      try {
        viewportCommands?.settleLayout?.('thinking-expand')
      } catch {}
    },
    onFoldSettled: (landedOpen) => {
      if (!landedOpen) setFoldContent(desiredRef.current)
    },
    observeContentGrowth: expanded && isThinking
  })

  // Empty or whitespace-only reasoning never renders a shell: without visible
  // text there is no thinking to show and no timer to run. Visible thinking
  // renders in both STREAMING and terminal states.
  if (!hasVisibleReasoning) {
    return null
  }

  return (
    <CollapseContainer
      data-testid="collapse-container"
      className="message-thought-container"
      data-active-key={activeKey}
      data-size="small"
      $thinking={isThinking}>
      <div data-testid="collapse-item-thought">
        <FoldHeader
          type="button"
          className="thinking-fold-header"
          data-testid="collapse-header-thought"
          aria-expanded={expanded}
          aria-controls={`thinking-fold-${block.id}`}
          onClick={() => setActiveKey((key) => (key ? '' : 'thought'))}>
          <ThinkingEffect
            expanded={expanded}
            isThinking={isThinking}
            thinkingTimeText={
              <ThinkingTimeSeconds blockThinkingTime={block.thinking_millsec} isThinking={isThinking} />
            }
            content={block.content}
          />
          <HeaderChevron $expanded={expanded} aria-hidden="true" />
        </FoldHeader>
        <FoldFrame
          ref={frameRef}
          id={`thinking-fold-${block.id}`}
          data-thought-fold-frame="true"
          aria-hidden={frameOpen ? undefined : true}
          inert={frameOpen ? undefined : true}>
          <FoldContent ref={contentRef} data-thought-fold-content="true" data-expanded={frameOpen ? 'true' : 'false'}>
            {contentKind === 'preview' && (
              <ThinkingEffect
                variant="preview"
                isThinking={isThinking}
                thinkingTimeText={null}
                content={block.content}
              />
            )}
            {contentKind === 'body' && (
              <div data-testid="collapse-content-thought">
                <ThinkingContent
                  style={{
                    fontSize
                  }}>
                  {!isThinking && (
                    <Tooltip title={t('common.copy')} mouseEnterDelay={0.8}>
                      <ActionButton
                        className="message-action-button"
                        onClick={(e) => {
                          e.stopPropagation()
                          copyThought()
                        }}
                        aria-label={t('common.copy')}>
                        {!copied && <i className="iconfont icon-copy"></i>}
                        {copied && <CheckOutlined style={{ color: 'var(--color-primary)' }} />}
                      </ActionButton>
                    </Tooltip>
                  )}
                  <Markdown block={block} heightFollow={false} />
                </ThinkingContent>
              </div>
            )}
          </FoldContent>
        </FoldFrame>
      </div>
    </CollapseContainer>
  )
}

const normalizeThinkingTime = (value?: number) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

const splitThinkingLabel = (label: string) => {
  const match = label.match(/^(.*?)(\s*[\uFF08(].*[\uFF09)])$/)
  return match ? { title: match[1], meta: match[2] } : { title: label, meta: '' }
}

const ThinkingTimeSeconds = memo(
  ({ blockThinkingTime, isThinking }: { blockThinkingTime: number; isThinking: boolean }) => {
    const { t } = useTranslation()
    const anchorRef = useRef<number | null>(null)
    const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
    const [tick, setTick] = useState(0)

    // Capture natural wall-clock anchor once per STREAMING session; rapid prop updates must not reset
    useEffect(() => {
      if (isThinking) {
        if (anchorRef.current === null) {
          anchorRef.current = performance.now() - normalizeThinkingTime(blockThinkingTime)
        }
        if (intervalRef.current === null) {
          intervalRef.current = setInterval(() => setTick((v) => v + 1), 100)
        }
      } else {
        if (intervalRef.current) {
          clearInterval(intervalRef.current)
          intervalRef.current = null
        }
        anchorRef.current = null
      }
      return () => {
        if (intervalRef.current) {
          clearInterval(intervalRef.current)
          intervalRef.current = null
        }
      }
    }, [isThinking, blockThinkingTime])

    // Synchronously ensure anchor exists on first STREAMING render before effect runs (for fake timers)
    if (isThinking && anchorRef.current === null) {
      anchorRef.current = performance.now() - normalizeThinkingTime(blockThinkingTime)
    }
    if (!isThinking && anchorRef.current !== null) {
      anchorRef.current = null
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
    }

    const displayMs = useMemo(() => {
      const authoritative = normalizeThinkingTime(blockThinkingTime)
      if (!isThinking) {
        return authoritative
      }
      // trigger recompute on tick
      void tick
      const elapsed = anchorRef.current !== null ? performance.now() - anchorRef.current : 0
      // authoritative baseline is live max between wall-clock and chunk-provided value
      return Math.max(authoritative, elapsed)
    }, [isThinking, blockThinkingTime, tick])

    const thinkingTimeSeconds = useMemo(() => {
      const safeTime = normalizeThinkingTime(displayMs)
      return (safeTime / 1000).toFixed(1)
    }, [displayMs])

    const label = isThinking
      ? t('chat.thinking', {
          seconds: thinkingTimeSeconds
        })
      : t('chat.deeply_thought', {
          seconds: thinkingTimeSeconds
        })
    const { title, meta } = splitThinkingLabel(label)

    if (!meta) {
      return label
    }

    return (
      <>
        <span className="thinking-title-main">{title}</span>
        {meta && <span className="thinking-title-meta">{meta}</span>}
      </>
    )
  }
)

/** One surface: the rail belongs to the whole fold, not to the header alone. */
const CollapseContainer = styled.div<{ $thinking: boolean }>`
  position: relative;
  width: 100%;
  box-sizing: border-box;
  margin-bottom: 10px;
  padding-left: 10px;

  &::before {
    content: '';
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 1.5px;
    border-radius: 1px;
    background: ${(props) =>
      props.$thinking ? 'var(--color-primary)' : 'color-mix(in srgb, var(--color-text-3) 38%, transparent)'};
    transition: background-color 0.16s ease;
  }
`

/** Fixed chrome row: identical box in both states, never depends on the owned height. */
const FoldHeader = styled.button`
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 24px;
  padding: 0;
  margin: 0;
  border: none;
  background: none;
  color: inherit;
  cursor: pointer;
  text-align: left;
  user-select: none;

  .thinking-title-main {
    color: var(--color-text-2);
    transition: color 0.2s;
  }

  &:hover,
  &:focus-visible {
    .thinking-title-main {
      color: var(--color-text-1);
    }
    svg {
      opacity: 1;
    }
  }

  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
`

const HeaderChevron = styled.span<{ $expanded: boolean }>`
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
  color: var(--color-text-2);
  opacity: 0.6;
  transform: rotate(${(props) => (props.$expanded ? 90 : 0)}deg);
  transition: transform 0.2s cubic-bezier(0.65, 0, 0.35, 1), opacity 0.2s;

  svg {
    width: 12px;
    height: 12px;
  }
`

/** The single height-owned frame: clipped only while its inline height is set. */
const FoldFrame = styled.div`
  position: relative;
  display: block;
  width: 100%;
  box-sizing: border-box;
  min-width: 0;
  padding: 0;
  margin: 0;
  overflow: hidden;
`

/** Measured inner node: always at natural height, never the clipped frame. */
const FoldContent = styled.div`
  position: relative;
  display: block;
  width: 100%;
  box-sizing: border-box;
  min-width: 0;
  padding: 0;
  margin: 0;
  opacity: 0;
  transition: opacity 0.2s cubic-bezier(0.65, 0, 0.35, 1);

  &[data-thought-fold-content='true'][data-expanded='true'] {
    opacity: 1;
  }

  @media (prefers-reduced-motion: reduce) {
    transition: none;
  }
`

const ThinkingContent = styled.div`
  position: relative;
  padding: 6px 0 4px;
  background: transparent;
  border: none;
  color: var(--color-text-2);
`

const ActionButton = styled.button`
  background: none;
  border: none;
  color: var(--color-text-2);
  cursor: pointer;
  padding: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-left: auto;
  opacity: 0.6;
  transition: all 0.3s;
  position: absolute;
  right: 0;
  top: 0;

  &:hover {
    opacity: 1;
    color: var(--color-text);
  }

  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }

  .iconfont {
    font-size: 14px;
  }
`

export default memo(ThinkingBlock)
