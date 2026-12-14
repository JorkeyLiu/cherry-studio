import { CheckOutlined } from '@ant-design/icons'
import { loggerService } from '@logger'
import { EdgeFade } from '@renderer/components/EdgeFade'
import Scrollbar from '@renderer/components/Scrollbar'
import ThinkingEffect from '@renderer/components/ThinkingEffect'
import { useSettings } from '@renderer/hooks/useSettings'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { MessageBlockStatus, type ThinkingMessageBlock } from '@renderer/types/newMessage'
import { Tooltip } from 'antd'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import Markdown from '../../Markdown/Markdown'
import {
  DEFAULT_HEIGHT_MOTION_MS,
  HEIGHT_SPACE_BALANCED_TIMING_FUNCTION,
  heightSpaceBalancedEasing
} from '../heightMotionDriver'
import { detectHeightMotionAvailable, useMeasuredExpansion } from '../measuredHeightMotion'
import { useOptionalRouteViewportCommands } from '../routeViewportContext'
import { useExportThinkingExpansion } from './exportThinkingExpansion'
import { firstChunkSegmentCount, splitThinkingSegments } from './thinkingSegments'

const logger = loggerService.withContext('ThinkingBlock')
interface Props {
  block: ThinkingMessageBlock
}

type FoldContentKind = 'preview' | 'body' | null

/** A capped body scrolls internally; follow resumes when the user returns to its bottom. */
const THINKING_BODY_MAX_HEIGHT_PX = 420
const THINKING_FOLLOW_THRESHOLD_PX = 24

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

  // Chunked (segmented) mount for COMPLETED blocks: on expand the body
  // mounts in the SAME click render with only the first slice of segments
  // rendered (formatted Markdown, bounds at the body's own width), then one
  // more segment is appended per animation frame so no single long parse
  // can freeze the height animation. Streaming expands keep the live full
  // mount (content is still arriving). Reduced motion mounts every segment
  // immediately. The expand rising edge is captured during render so the
  // first chunk is present in the first committed paint, never a frame late.
  const segments = useMemo(() => splitThinkingSegments(block.content || ''), [block.content])
  const motionAvailable = detectHeightMotionAvailable()
  const initialChunked = expanded && !isThinking
  const [chunkState, setChunkState] = useState(() => ({
    chunked: initialChunked,
    count: initialChunked ? (motionAvailable ? firstChunkSegmentCount(segments) : segments.length) : segments.length
  }))
  const [prevExpandedForChunk, setPrevExpandedForChunk] = useState(expanded)
  if (prevExpandedForChunk !== expanded) {
    setPrevExpandedForChunk(expanded)
    if (expanded) {
      const chunked = !isThinking
      setChunkState({
        chunked,
        count: chunked ? (motionAvailable ? firstChunkSegmentCount(segments) : segments.length) : segments.length
      })
    }
  }
  const mountedSegmentCount = chunkState.chunked ? Math.min(chunkState.count, segments.length) : segments.length
  const chunkingInProgress = expanded && chunkState.chunked && mountedSegmentCount < segments.length
  useEffect(() => {
    if (!chunkingInProgress || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      return
    }
    let cancelled = false
    const raf = window.requestAnimationFrame(() => {
      if (cancelled) return
      setChunkState((prev) => (prev.chunked ? { ...prev, count: Math.min(prev.count + 1, segments.length) } : prev))
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(raf)
    }
  }, [chunkingInProgress, mountedSegmentCount, segments.length])
  // Stable synthetic blocks per segment (memoized on the source block +
  // segments) so appending later segments never re-parses earlier ones:
  // Markdown is memoized on block identity, and each segment gets its own.
  const segmentBlocks = useMemo(
    () => segments.map((segment, i) => ({ ...block, id: `${block.id}-seg-${i}`, content: segment })),
    [block, segments]
  )

  // Fixed expand target for the chunked completed path: an invisible plain-text
  // measuring node (same typography as the body) is laid out at body width in
  // the click render and measured in a layout effect BEFORE the height hook's
  // layout effect runs, so the hook's expand edge can start its single tween
  // to min(measured, cap) in that same commit. The node exists only while
  // chunking is incomplete; reduced motion / no-rAF never mounts it (all
  // segments mount at once as before). The ref mirrors the measured value for
  // the same-commit edge; the state form keeps it observable to callers/tests.
  const showMeasuringNode = expanded && !isThinking && motionAvailable && chunkingInProgress
  const measureNodeRef = useRef<HTMLDivElement | null>(null)
  const [fixedTargetPx, setFixedTargetPx] = useState<number | null>(null)
  const fixedTargetRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (!showMeasuringNode) {
      fixedTargetRef.current = null
      if (fixedTargetPx !== null) setFixedTargetPx(null)
      return
    }
    const el = measureNodeRef.current
    if (!el) return
    const measured = el.getBoundingClientRect().height
    if (!Number.isFinite(measured) || measured <= 0) return
    const target = Math.min(measured, THINKING_BODY_MAX_HEIGHT_PX)
    fixedTargetRef.current = target
    setFixedTargetPx((prev) => (prev === target ? prev : target))
  }, [showMeasuringNode, fixedTargetPx, block.content, fontSize])

  useEffect(() => {
    setActiveKey(autoCollapse ? '' : 'thought')
  }, [isThinking, autoCollapse])

  // The capped body owns its own scroll. Follow the newest streamed text only
  // while the reader is already at (or near) the bottom; a deliberate scroll up
  // suspends following until they return.
  const thinkingBodyRef = useRef<HTMLDivElement | null>(null)
  const followBottomRef = useRef(true)
  const followSessionRef = useRef('')
  const [scrollEdges, setScrollEdges] = useState({ atTop: true, atBottom: true })

  // Edge state changes only when a scroll crosses a boundary, so streaming
  // scroll ticks do not re-render the fold on every pixel.
  const updateScrollEdges = useCallback((el: HTMLDivElement) => {
    const atTop = el.scrollTop <= 2
    const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 2
    setScrollEdges((prev) => (prev.atTop === atTop && prev.atBottom === atBottom ? prev : { atTop, atBottom }))
  }, [])

  useEffect(() => {
    const el = thinkingBodyRef.current
    if (!el) return
    const onScroll = (event: Event) => {
      // Edge state follows every scroll, including the programmatic one below.
      updateScrollEdges(el)
      // Only a real user gesture suspends following. The programmatic scroll
      // below emits an untrusted event after the inner height has changed.
      if (!event.isTrusted) return
      const distance = el.scrollHeight - el.clientHeight - el.scrollTop
      followBottomRef.current = distance <= THINKING_FOLLOW_THRESHOLD_PX
    }
    el.addEventListener('scroll', onScroll)
    return () => el.removeEventListener('scroll', onScroll)
  }, [expanded, updateScrollEdges])

  useLayoutEffect(() => {
    const session = `${expanded}:${isThinking}`
    if (session !== followSessionRef.current) {
      followSessionRef.current = session
      followBottomRef.current = true
    }
    const el = thinkingBodyRef.current
    if (!el) return
    const follow = () => {
      if (expanded && isThinking && followBottomRef.current) {
        el.scrollTop = el.scrollHeight
      }
      updateScrollEdges(el)
    }
    follow()
    // Markdown can commit its taller DOM after this layout effect. Observing
    // the inner surface keeps newly streamed text in view without overriding
    // a reader who deliberately scrolled up inside the capped body.
    const inner = el.firstElementChild
    if (!inner || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(follow)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [block.content, expanded, isThinking, updateScrollEdges])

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

  // One owned surface at a time: collapsed live preview or the expanded
  // Markdown body (chunked for completed blocks, full for streaming).
  // Collapsing a STREAMING block mounts the preview in the same render, so
  // the height owner retargets the one open frame from its live height to
  // the preview endpoint instead of closing to zero and growing the preview
  // back as a second episode. Only a close to no content (terminal
  // reasoning) keeps the outgoing body mounted for the whole close episode;
  // its removal is driven by the height driver's own completion promise,
  // never by a second timer or presence clock. Chunk progress stays as-is
  // on that outgoing surface; the next expand resets it (render-phase edge
  // capture above), and the scheduler stops because it requires `expanded`.
  const desiredContent: FoldContentKind = expanded ? 'body' : isThinking && hasVisibleReasoning ? 'preview' : null
  const [foldContent, setFoldContent] = useState<FoldContentKind>(desiredContent)
  const desiredRef = useRef(desiredContent)
  desiredRef.current = desiredContent
  // While expanded the body surface is in the DOM in the SAME render that
  // opens the frame (first chunk for completed blocks), so the height owner
  // always measures a real formatted node at the body's own width.
  const contentKind: FoldContentKind = expanded
    ? desiredContent
    : desiredContent === 'preview'
      ? 'preview'
      : foldContent
  const frameOpen = expanded || contentKind === 'preview'

  useLayoutEffect(() => {
    if (expanded) {
      if (foldContent !== desiredContent) setFoldContent(desiredContent)
      return
    }
    if (foldContent !== 'body' && foldContent !== desiredContent) {
      setFoldContent(desiredContent)
    }
  }, [expanded, desiredContent, foldContent])

  // One height owner for the whole folded surface: the fixed header stays
  // chrome and every changing surface below it is measured and driven by the
  // shared retraceable fold clock. While reasoning streams into the expanded
  // body, OR into the collapsed three-row preview, the SAME frame retargets from
  // its live height (1->2 rows grows instead of jumping); the preview owns only
  // its own scrollTop follow, a separate property on a separate element, so
  // there is no second height controller. Markdown's inner follow stays off.
  const frameRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const viewportCommands = useOptionalRouteViewportCommands()
  useMeasuredExpansion({
    expanded: frameOpen,
    contentKey: contentKind,
    frameRef,
    contentRef,
    // Deliberate fold: 200ms default window (no durationMs override) on the
    // balanced curve — immediate first-frame movement with the stretch
    // preserved. Streaming Markdown answers keep their own
    // heightSpaceEasing follow untouched.
    easing: heightSpaceBalancedEasing,
    onSettledLayout: () => {
      try {
        viewportCommands?.settleLayout?.('thinking-expand')
      } catch {}
    },
    onFoldSettled: (landedOpen) => {
      if (!landedOpen) setFoldContent(desiredRef.current)
    },
    // Growth is observed for streaming surfaces (expanded Markdown body or
    // collapsed preview) AND while a completed block is still chunk-mounting.
    // On the fixed-target path the observer is armed but suppressed while
    // chunking (the hook ignores its retargets): the expand edge tweens the
    // frame to the measured fixed target over the single fold window, chunk
    // appends fill in underneath, and completion corrects any estimator
    // error. `contentKey` stays `'body'` throughout chunking, so no surface
    // swap fires. Streaming keeps the live retarget behaviour unchanged.
    observeContentGrowth: frameOpen && (isThinking || chunkingInProgress),
    fixedTargetPx: showMeasuringNode ? fixedTargetPx : null,
    fixedTargetRef,
    chunkingInProgress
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
        <HeaderRow>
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
                {copied && <CheckOutlined style={{ color: 'var(--color-text-1)' }} />}
              </ActionButton>
            </Tooltip>
          )}
        </HeaderRow>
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
              <ThinkingScrollArea data-testid="collapse-content-thought">
                {showMeasuringNode && (
                  <ThinkingMeasureNode
                    ref={measureNodeRef}
                    data-testid="thinking-measuring-node"
                    aria-hidden="true"
                    style={{ fontSize }}>
                    {block.content}
                  </ThinkingMeasureNode>
                )}
                <ThinkingContent
                  ref={thinkingBodyRef}
                  style={{
                    fontSize
                  }}>
                  {chunkState.chunked ? (
                    segmentBlocks.slice(0, mountedSegmentCount).map((segmentBlock) => (
                      <div key={segmentBlock.id} data-testid="thinking-segment">
                        <Markdown block={segmentBlock} heightFollow={false} />
                      </div>
                    ))
                  ) : (
                    <Markdown block={block} heightFollow={false} />
                  )}
                </ThinkingContent>
                <EdgeFade $side="top" $visible={!scrollEdges.atTop} data-testid="thinking-edge-fade-top" />
                <EdgeFade $side="bottom" $visible={!scrollEdges.atBottom} data-testid="thinking-edge-fade-bottom" />
              </ThinkingScrollArea>
            )}
          </FoldContent>
        </FoldFrame>
      </div>
    </CollapseContainer>
  )
}

const normalizeThinkingTime = (value?: number) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

const splitThinkingLabel = (label: string) => {
  const match = label.match(/^(.*?)(\s*)([\uFF08(].*[\uFF09)])$/)
  if (!match) return { title: label, separator: '', meta: '' }
  // Whitespace before the localized parenthesis is part of the source string:
  // keep a gap only when the template had one (English), never for fullwidth
  // Chinese brackets.
  return { title: match[1], separator: match[2] ? ' ' : '', meta: match[3] }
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
    const { title, separator, meta } = splitThinkingLabel(label)

    if (!meta) {
      return label
    }

    return (
      <>
        <span className="thinking-title-main">{title}</span>
        <span className="thinking-title-meta">{`${separator}${meta}`}</span>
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
  /* No horizontal padding: the reasoning body starts at the same text edge
     as the answer body, which already gets its inset from the message container. */
  padding-left: 0;

  &::before {
    content: '';
    position: absolute;
    left: -10px;
    top: 0;
    bottom: 0;
    width: 1.5px;
    border-radius: 1px;
    background: ${(props) =>
      props.$thinking ? 'var(--color-text-2)' : 'color-mix(in srgb, var(--color-text-3) 38%, transparent)'};
    transition: background-color 0.16s ease;
  }
`

/** Chrome row: the header and its copy button share one fixed-height line. */
const HeaderRow = styled.div`
  display: flex;
  align-items: center;
  width: 100%;
  height: 24px;
`

/** Fixed chrome row: identical box in both states, never depends on the owned height. */
const FoldHeader = styled.button`
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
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
  transition: transform ${DEFAULT_HEIGHT_MOTION_MS}ms ${HEIGHT_SPACE_BALANCED_TIMING_FUNCTION},
    opacity ${DEFAULT_HEIGHT_MOTION_MS}ms;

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
  transition: opacity ${DEFAULT_HEIGHT_MOTION_MS}ms ${HEIGHT_SPACE_BALANCED_TIMING_FUNCTION};

  &[data-thought-fold-content='true'][data-expanded='true'] {
    opacity: 1;
  }

  @media (prefers-reduced-motion: reduce) {
    transition: none;
  }
`

/** Capped scroll viewport: overlays pin to its visible edges, never to scrolled content. */
const ThinkingScrollArea = styled.div`
  position: relative;
  width: 100%;
  box-sizing: border-box;
  padding: 0;
  margin: 0;
`

/**
 * Invisible plain-text estimator for the fixed expand target: laid out at
 * body width (absolute, zero visual impact) with the body's paddings and a
 * slightly taller line-height (1.65 vs the Markdown 1.6) so the estimate
 * errs a touch high rather than low. Only mounted while chunking.
 */
const ThinkingMeasureNode = styled.div`
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  visibility: hidden;
  pointer-events: none;
  box-sizing: border-box;
  padding: 6px 0 4px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
`

/** The capped body owns its scroll; the measured frame settles at this cap. */
const ThinkingContent = styled(Scrollbar)`
  position: relative;
  box-sizing: border-box;
  padding: 6px 0 4px;
  background: transparent;
  border: none;
  color: var(--color-text-2);
  max-height: ${THINKING_BODY_MAX_HEIGHT_PX}px;
  overflow-y: auto;

  /* Shared Markdown styling sets text-1 on .markdown and its headings; scope
     every override under this body so the answer keeps its stronger text-1. */
  & .markdown {
    color: var(--color-text-2);
    line-height: 1.6;
  }

  & .markdown h1,
  & .markdown h2,
  & .markdown h3,
  & .markdown h4,
  & .markdown h5,
  & .markdown h6,
  & .markdown strong,
  & .markdown b,
  & .markdown blockquote {
    color: var(--color-text-2);
  }

  & .markdown a,
  & .markdown .link {
    color: color-mix(in srgb, var(--color-link) 62%, var(--color-text-2));
  }

  & .markdown :not(pre):not(.code-block) > code {
    color: var(--color-text-2);
  }

  & .markdown th,
  & .markdown td {
    border-bottom-color: color-mix(in srgb, var(--color-text-3) 40%, transparent);
  }

  & .markdown p {
    margin: 0.6em 0;
    line-height: 1.6;
  }

  & .markdown ul,
  & .markdown ol {
    margin: 0.52em 0;
  }

  & .markdown li {
    margin-bottom: 0.25em;
  }

  & .markdown li > p {
    margin: 0.28em 0;
  }
`

const ActionButton = styled.button`
  background: none;
  border: none;
  color: var(--color-text-2);
  cursor: pointer;
  height: 24px;
  padding: 0;
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  margin-left: 6px;
  opacity: 0.6;
  transition: all 0.3s;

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
