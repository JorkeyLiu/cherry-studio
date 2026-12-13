import 'remark-github-blockquote-alert/alert.css'

import { loggerService } from '@logger'
import type { MainTextMessageBlock, ThinkingMessageBlock, TranslationMessageBlock } from '@renderer/types/newMessage'
import { removeSvgEmptyLines } from '@renderer/utils/formats'
import { normalizeAttachedBlockMathClose, processLatexBrackets } from '@renderer/utils/markdown'
import { isEmpty } from 'lodash'
import { type FC, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import rehypeRaw from 'rehype-raw'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkGfm from 'remark-gfm'
import remarkAlert from 'remark-github-blockquote-alert'
import type { Pluggable } from 'unified'

import { useHeightMotionAvailable, useStreamingHeightFollow } from '../Messages/measuredHeightMotion'
import { useOptionalRouteViewportCommands } from '../Messages/routeViewportContext'
import { containsMath, escapeNonMathDollars } from './containsMath'
import { loadMathRuntime, type MathRuntime } from './mathLoader'
import { createCachedRehypeKatex, createMathRenderCache, type MathRenderCache } from './mathRenderCache'
import { scheduleParsedContentCommit } from './parsedContentSchedule'
import rehypeHeadingIds from './plugins/rehypeHeadingIds'
import rehypeScalableSvg from './plugins/rehypeScalableSvg'
import remarkDisableConstructs from './plugins/remarkDisableConstructs'
import { createRevealComponents } from './revealComponents'
import { RevealRegistry } from './revealRegistry'
import { appendGraphemeIndex, buildGraphemeIndex, type GraphemeIndex } from './revealStream'
import { useStreamingReveal } from './useStreamingReveal'

const ALLOWED_ELEMENTS =
  /<(style|p|div|span|b|i|strong|em|ul|ol|li|table|tr|td|th|thead|tbody|h[1-6]|blockquote|pre|code|br|hr|svg|path|circle|rect|line|polyline|polygon|text|g|defs|title|desc|tspan|sub|sup|details|summary)/i
const DISALLOWED_ELEMENTS = ['iframe', 'script']

/**
 * Maximum cadence window for the expensive full Markdown parse/render while a
 * block is streaming. Kept as a distinct named constant from the per-block
 * Redux/persistence throttle (messageThunk BLOCK_UPDATE_THROTTLE_MS) so each
 * gate can evolve independently. While chunks keep arriving, at most one parse
 * is planned per window and the planned parse always reads the latest raw
 * content; chunk arrival timing and React scheduler timing mean not every
 * window produces a visible commit.
 */
export const MARKDOWN_PARSE_CADENCE_MS = 50
const MATH_LOAD_MAX_ATTEMPTS_PER_BLOCK = 2

interface Props {
  // message: Message & { content: string }
  block: MainTextMessageBlock | TranslationMessageBlock | ThinkingMessageBlock
  // 可选的后处理函数，用于在流式渲染过程中处理文本（如引用标签转换）
  postProcess?: (text: string) => string
  /**
   * False when an ancestor already owns the height of this renderer's frame
   * (the expanded thinking fold). There is never a second height animation
   * inside the same expanding surface.
   */
  heightFollow?: boolean
}

/**
 * Heavy renderer: full-text preprocessing + ReactMarkdown parse/render.
 *
 * This is memoized on the parsed content so it re-renders (and re-parses) only
 * at the bounded cadence while streaming, never on the per-frame lightweight
 * stream-state updates of the outer component.
 */
interface MarkdownBodyProps {
  blockId: string
  isPausedEmpty: boolean
  isStreaming: boolean
  parsedContent: string
  revealEpoch: number
  t: (key: string) => string
  heightFollow: boolean
}

const MarkdownBody: FC<MarkdownBodyProps> = memo(
  ({ blockId, isPausedEmpty, isStreaming, parsedContent, revealEpoch, t, heightFollow }: MarkdownBodyProps) => {
    const processedContent = useMemo(() => {
      if (isPausedEmpty) {
        return t('message.chat.completion.paused')
      }
      return removeSvgEmptyLines(normalizeAttachedBlockMathClose(processLatexBrackets(parsedContent)))
    }, [isPausedEmpty, parsedContent, t])

    // Currency dollars are escaped after every preprocessor and immediately
    // before parsing, so both streamed and completed content take the same path.
    // Code, display math, bracket math and real inline formulas stay untouched.
    const messageContent = useMemo(() => escapeNonMathDollars(processedContent), [processedContent])

    const [mathRuntime, setMathRuntime] = useState<MathRuntime | null>(null)
    const mathFailureCountRef = useRef(0)
    const lastMathBlockIdRef = useRef(blockId)
    const logger = useMemo(() => loggerService.withContext('Markdown'), [])
    // A fresh cache per block id: identical formulas in another block never
    // reuse this block's rendered nodes, and the cache dies with MarkdownBody.
    const mathRenderCacheRef = useRef<{ blockId: string; cache: MathRenderCache } | null>(null)
    if (mathRenderCacheRef.current?.blockId !== blockId) {
      mathRenderCacheRef.current = { blockId, cache: createMathRenderCache() }
    }
    const mathRenderCache = mathRenderCacheRef.current.cache
    const cachedRehypeKatex = useMemo(
      () =>
        mathRuntime ? createCachedRehypeKatex({ cache: mathRenderCache, rehypeKatex: mathRuntime.rehypeKatex }) : null,
      [mathRenderCache, mathRuntime]
    )

    useEffect(() => {
      if (blockId !== lastMathBlockIdRef.current) {
        mathFailureCountRef.current = 0
        lastMathBlockIdRef.current = blockId
      }
      if (!containsMath(processedContent)) {
        if (mathFailureCountRef.current !== 0) {
          mathFailureCountRef.current = 0
        }
        return
      }
      if (mathRuntime) {
        return
      }
      if (mathFailureCountRef.current >= MATH_LOAD_MAX_ATTEMPTS_PER_BLOCK) {
        return
      }
      let cancelled = false
      loadMathRuntime()
        .then((runtime) => {
          if (cancelled) {
            return
          }
          setMathRuntime(runtime)
        })
        .catch((error: unknown) => {
          if (cancelled) {
            return
          }
          if (blockId === lastMathBlockIdRef.current) {
            mathFailureCountRef.current += 1
          }
          const err = error instanceof Error ? error : new Error(String(error))
          logger.error('Failed to load math runtime', err)
        })
      return () => {
        cancelled = true
      }
    })

    // Hoisted/stabilized plugin configuration: module-level plugin references
    // and a fixed plugin list — the array identity does not change between
    // parses, so ReactMarkdown's processor inputs are stable per parsed commit.
    // Math plugins are only included after the atomic runtime load succeeds,
    // preserving ordinary Markdown rendering during pending/failure.
    const remarkPlugins = useMemo(() => {
      const plugins: Pluggable[] = [
        [remarkGfm, { singleTilde: false }] as Pluggable,
        [remarkAlert] as Pluggable,
        remarkCjkFriendly,
        remarkDisableConstructs(['codeIndented'])
      ]
      if (mathRuntime) {
        plugins.push([mathRuntime.remarkMath, { singleDollarTextMath: true }] as Pluggable)
      }
      return plugins
    }, [mathRuntime])

    const rehypePlugins = useMemo(() => {
      const plugins: Pluggable[] = []
      if (ALLOWED_ELEMENTS.test(messageContent)) {
        plugins.push(rehypeRaw, rehypeScalableSvg)
      }
      plugins.push([rehypeHeadingIds, { prefix: `heading-${blockId}` }])
      if (cachedRehypeKatex) {
        // LOCK-106: KaTeX is the fixed math renderer; atomic with remarkMath.
        // The cache wrapper delegates every uncached formula to that plugin.
        plugins.push(cachedRehypeKatex)
      }
      return plugins
    }, [messageContent, blockId, cachedRehypeKatex])

    const hasStyle = /<style\b[^>]*>/i.test(messageContent)
    const revealRegistry = useMemo(() => new RevealRegistry(), [])
    const components = useMemo(
      () => createRevealComponents(revealRegistry, blockId, hasStyle),
      [blockId, hasStyle, revealRegistry]
    )
    // Per-component index cache: identical text reuses the same object, a
    // prefix append only re-segments the tail, and a non-prefix rewrite builds
    // fresh. The ref dies with MarkdownBody, so no index leaks across blocks.
    // The document index is only needed to project a partial reveal: static or
    // completed content is revealed in full, so it is never segmented. The ref
    // survives inactive stretches, so resuming an active reveal catches up from
    // the last built snapshot and segments only the appended tail.
    const graphemeIndexRef = useRef<GraphemeIndex | null>(null)
    const graphemeIndex = useMemo(() => {
      if (!isStreaming) return null
      const previous = graphemeIndexRef.current
      const next = previous ? appendGraphemeIndex(previous, messageContent) : buildGraphemeIndex(messageContent)
      graphemeIndexRef.current = next
      return next
    }, [isStreaming, messageContent])
    useStreamingReveal({
      active: isStreaming,
      index: graphemeIndex,
      registry: revealRegistry,
      resetKey: `${blockId}:${revealEpoch}`
    })

    // One height owner per streamed block: the frame wraps `.markdown`, while
    // the inner node is measured at its natural height. Reveal keeps changing
    // text imperatively; a RO on the inner node drives a brisk, live-retargeted
    // height follow and settles the existing keeper on every write. No text,
    // cadence, scroll writer or React state is touched by the motion.
    const heightFrameRef = useRef<HTMLDivElement | null>(null)
    const markdownContentRef = useRef<HTMLDivElement | null>(null)
    const viewportCommands = useOptionalRouteViewportCommands()
    const heightMotionAvailable = useHeightMotionAvailable()
    useStreamingHeightFollow({
      active: isStreaming,
      resetKey: `${blockId}:${revealEpoch}`,
      frameRef: heightFrameRef,
      contentRef: markdownContentRef,
      onSettledLayout: () => {
        try {
          viewportCommands?.settleLayout?.('markdown-stream')
        } catch {}
      },
      enabled: heightMotionAvailable && heightFollow
    })

    const urlTransform = useCallback((value: string) => {
      if (value.startsWith('data:image/png') || value.startsWith('data:image/jpeg')) return value
      return defaultUrlTransform(value)
    }, [])

    const remarkRehypeOptions = useMemo(
      () => ({
        footnoteLabel: t('common.footnotes'),
        footnoteLabelTagName: 'h4',
        footnoteBackContent: ' '
      }),
      [t]
    )

    return (
      <div ref={heightFrameRef} data-height-motion-frame="stream">
        <div ref={markdownContentRef} className="markdown">
          <ReactMarkdown
            rehypePlugins={rehypePlugins}
            remarkPlugins={remarkPlugins}
            components={components}
            disallowedElements={DISALLOWED_ELEMENTS}
            urlTransform={urlTransform}
            remarkRehypeOptions={remarkRehypeOptions}>
            {messageContent}
          </ReactMarkdown>
        </div>
      </div>
    )
  }
)

const Markdown: FC<Props> = ({ block, postProcess, heightFollow = true }) => {
  const { t } = useTranslation()
  // LOCK-106: Markdown math rendering is fixed to KaTeX with single-dollar
  // syntax enabled. The math engine settings are removed.
  //
  // The initial parsed content is post-processed exactly once (lazily, so it
  // is not re-processed on every render) and is already the authoritative
  // text: streaming mounts never start from a cleared intermediate state.
  const [parsedContent, setParsedContent] = useState(() => (postProcess ? postProcess(block.content) : block.content))
  // Bumped only by exact/terminal transitions so a mid-stream reveal cursor
  // cannot survive a block switch, rewrite, clear or completion.
  const [revealEpoch, setRevealEpoch] = useState(0)
  const hasMountedRef = useRef(false)

  // Raw block content is the single authority for what gets parsed; the
  // processed text derived from it is what the bounded cadence publishes.
  const lastParsedRawRef = useRef(block.content)
  const lastParsedProcessRef = useRef(postProcess)
  const lastParsedTextRef = useRef(parsedContent)
  const lastParseAtRef = useRef(0)
  const latestRawRef = useRef(block.content)
  // Latest post-processing callback, read at plan time. Callers may rebuild
  // this callback on every chunk, so a planned parse must never reuse a stale
  // identity captured when the plan was made.
  const latestProcessRef = useRef(postProcess)
  const prevContentRef = useRef(block.content)
  const prevBlockIdRef = useRef(block.id)
  const prevPostProcessRef = useRef(postProcess)
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Generation token: every exact flush invalidates the generation captured by
  // a pending trailing timer, so a stale timer can never write old text back.
  const generationRef = useRef(0)

  const cancelPendingTimer = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
  }, [])

  // Publish the latest raw content through the bounded cadence as non-urgent
  // React work. Both the raw text and the post-processing callback are read
  // from refs at plan time, and the plan is skipped only when BOTH already
  // match the last parse, so a callback change with unchanged raw text still
  // produces a planned (trailing) update. Post-processing runs once per
  // planned parse.
  const runStreamingParse = useCallback((generation: number) => {
    if (generation !== generationRef.current) return
    const raw = latestRawRef.current
    const processText = latestProcessRef.current
    if (raw === lastParsedRawRef.current && processText === lastParsedProcessRef.current) return
    lastParsedRawRef.current = raw
    lastParsedProcessRef.current = processText
    lastParseAtRef.current = performance.now()
    lastParsedTextRef.current = processText ? processText(raw) : raw
    scheduleParsedContentCommit(setParsedContent, () => lastParsedTextRef.current)
  }, [])

  // At most one pending trailing timer exists at a time: new chunks or a
  // rebuilt post-processing callback do not cancel/restart it, they are simply
  // picked up from the latest refs when the cadence window closes.
  const scheduleStreamingParse = useCallback(() => {
    if (pendingTimerRef.current !== null) return
    const generation = generationRef.current
    const elapsed = performance.now() - lastParseAtRef.current
    if (elapsed >= MARKDOWN_PARSE_CADENCE_MS) {
      runStreamingParse(generation)
      return
    }
    pendingTimerRef.current = setTimeout(() => {
      pendingTimerRef.current = null
      runStreamingParse(generation)
    }, MARKDOWN_PARSE_CADENCE_MS - elapsed)
  }, [runStreamingParse])

  // Exact synchronous flush: block switch, same-id non-prefix rewrite
  // (including a clear), and any non-streaming status commit the authoritative
  // text immediately and invalidate every pending timer/transition generation.
  // A post-processing callback change alone is NOT an exact path: while
  // streaming it only marks pending reprocessing for the bounded cadence.
  // The exact flush still re-processes when the last published text was
  // produced by a different callback identity, so an exact commit (e.g. stream
  // completion) never leaves text from a superseded callback on screen.
  const flushExactContent = useCallback(
    (raw: string, processText: Props['postProcess'], reprocess: boolean) => {
      cancelPendingTimer()
      generationRef.current += 1
      // The first render's exact initialization has no reveal cursor to reset.
      if (hasMountedRef.current) {
        setRevealEpoch((epoch) => epoch + 1)
      }
      if (reprocess || raw !== lastParsedRawRef.current || processText !== lastParsedProcessRef.current) {
        lastParsedRawRef.current = raw
        lastParsedProcessRef.current = processText
        lastParsedTextRef.current = processText ? processText(raw) : raw
      }
      lastParseAtRef.current = performance.now()
      setParsedContent(lastParsedTextRef.current)
    },
    [cancelPendingTimer]
  )

  // The initial content was already parsed by the lazy state initializer, so
  // the cadence baseline starts at mount instead of firing a duplicate parse.
  useEffect(() => {
    lastParseAtRef.current = performance.now()
  }, [])

  useEffect(() => {
    const raw = block.content || ''
    const prevRaw = prevContentRef.current || ''
    const isDifferentBlock = block.id !== prevBlockIdRef.current
    const isNonPrefixRewrite = !raw.startsWith(prevRaw)
    const isStreaming = block.status === 'streaming'
    const postProcessChanged = prevPostProcessRef.current !== postProcess

    prevContentRef.current = raw
    prevBlockIdRef.current = block.id
    prevPostProcessRef.current = postProcess
    latestRawRef.current = raw
    latestProcessRef.current = postProcess

    if (isDifferentBlock || isNonPrefixRewrite || !isStreaming) {
      flushExactContent(raw, postProcess, isDifferentBlock || isNonPrefixRewrite || postProcessChanged)
      return
    }
    if (raw !== lastParsedRawRef.current || postProcessChanged) {
      scheduleStreamingParse()
    }
  }, [block.content, block.id, block.status, postProcess, flushExactContent, scheduleStreamingParse])

  // Set after the first block effect so an exact initialization does not bump
  // the reveal epoch for content that was already complete on mount.
  useEffect(() => {
    hasMountedRef.current = true
  }, [])

  // A pending trailing timer never outlives the component.
  useEffect(() => {
    return () => {
      cancelPendingTimer()
      generationRef.current += 1
    }
  }, [cancelPendingTimer])

  const isPausedEmpty = 'status' in block && block.status === 'paused' && isEmpty(block.content)

  return (
    <MarkdownBody
      blockId={block.id}
      isPausedEmpty={isPausedEmpty}
      isStreaming={block.status === 'streaming'}
      parsedContent={parsedContent}
      revealEpoch={revealEpoch}
      t={t}
      heightFollow={heightFollow}
    />
  )
}

export default memo(Markdown)
