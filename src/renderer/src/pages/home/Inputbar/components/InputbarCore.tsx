import { HolderOutlined } from '@ant-design/icons'
import { loggerService } from '@logger'
import { frostedComposerSurface, frostedGlassRim } from '@renderer/assets/styles/glassSurface'
import TranslateButton from '@renderer/components/TranslateButton'
import { useRuntime } from '@renderer/hooks/useRuntime'
import { useSettings } from '@renderer/hooks/useSettings'
import { useTimer } from '@renderer/hooks/useTimer'
import { registerTabFeature } from '@renderer/nativeKeyboardDefaultPolicy'
import PasteService from '@renderer/services/PasteService'
import { useAppDispatch } from '@renderer/store'
import { setSearching } from '@renderer/store/runtime'
import type { FileMetadata } from '@renderer/types'
import { classNames } from '@renderer/utils'
import { formatQuotedText } from '@renderer/utils/formats'
import { isSendMessageKeyPressed } from '@renderer/utils/input'
import { IpcChannel } from '@shared/IpcChannel'
import { Divider } from 'antd'
import TextArea from 'antd/es/input/TextArea'
import type { TextAreaRef } from 'antd/lib/input/TextArea'
import { motion } from 'motion/react'
import type { CSSProperties, FC } from 'react'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { type LayoutPhase, useLayoutEpisode } from '../../layout/LayoutCoordinator'
import { INPUTBAR_OUTER_SIDE_PAD_PX } from '../../Messages/navRailGeometry'
import AttachmentPreview from '../AttachmentPreview'
import {
  useInputbarToolsDispatch,
  useInputbarToolsInternalDispatch,
  useInputbarToolsState
} from '../context/InputbarToolsProvider'
import { useEditModeFocusHandoff } from '../hooks/useEditModeFocusHandoff'
import { useFileDragDrop } from '../hooks/useFileDragDrop'
import { useInputbarIsland } from '../hooks/useInputbarIsland'
import { usePasteHandler } from '../hooks/usePasteHandler'
import { getInputbarConfig } from '../registry'
import SendMessageButton from '../SendMessageButton'
import StopGenerationButton from '../StopGenerationButton'
import type { InputbarScope } from '../types'
import {
  COMPOSER_CAPSULE_HEIGHT_PX,
  COMPOSER_CAPSULE_WIDTH_PX,
  resolveComposerIslandPrediction
} from './composerIslandGeometry'
import InputbarSettings from './InputbarSettings'

const logger = loggerService.withContext('InputbarCore')

export interface InputbarCoreProps {
  scope: InputbarScope
  placeholder?: string

  text: string
  onTextChange: (text: string) => void
  textareaRef: React.RefObject<TextAreaRef | null>
  resizeTextArea: (force?: boolean) => void
  focusTextarea: () => void

  height: number | undefined
  onHeightChange: (height: number) => void

  supportedExts: string[]
  isLoading: boolean

  onPause?: () => void
  handleSendMessage: () => void

  // Toolbar sections
  leftToolbar?: React.ReactNode
  rightToolbar?: React.ReactNode
  // Independent model row rendered first inside the composer (current
  // model selector with model name); the toolbar keeps the 28px tool slots.
  modelRow?: React.ReactNode

  // Preview sections (attachments, mentions, etc.)
  topContent?: React.ReactNode

  // Pinned content that floats above the inputbar (uses absolute positioning)
  pinnedContent?: React.ReactNode

  // Overlay rendered inside InputBarContainer at top-right (absolute positioned)
  topRightOverlay?: React.ReactNode

  // Dual-mode Dynamic Island state (controlled when provided; defaults to expanded)
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  // Session/island readiness: one startup focus preparation may run when true.
  focusPreparationReady?: boolean
}

const CAPSULE_HOVER_WIDTH_PX = 136
// Overdamped zero-bounce spring (zeta ~= 1.11 > 1): snappy takeoff with
// smooth deceleration and mathematically zero overshoot or rebound.
const ISLAND_TRANSITION = { type: 'spring', stiffness: 520, damping: 48, mass: 0.9 } as const

const TextareaStyle: CSSProperties = {
  paddingLeft: 0,
  padding: '6px 15px 0px'
}

export const InputbarCore: FC<InputbarCoreProps> = ({
  scope,
  placeholder,
  text,
  onTextChange,
  textareaRef,
  resizeTextArea,
  focusTextarea,
  height,
  onHeightChange,
  supportedExts,
  isLoading,
  onPause,
  handleSendMessage,
  leftToolbar,
  rightToolbar,
  modelRow,
  topContent,
  pinnedContent,
  topRightOverlay,
  expanded,
  onExpandedChange,
  focusPreparationReady
}) => {
  const config = useMemo(() => getInputbarConfig(scope), [scope])
  const { files } = useInputbarToolsState()
  const { setFiles } = useInputbarToolsDispatch()
  const { setExtensions } = useInputbarToolsInternalDispatch()
  const isEmpty = text.trim().length === 0
  const [, setInputFocus] = useState(false)
  const { sendMessageShortcut, fontSize, pasteLongTextAsFile, pasteLongTextThreshold, enableSpellCheck } = useSettings()

  const { t } = useTranslation()
  const [isTranslating] = useState(false)

  const dispatch = useAppDispatch()
  const { searching } = useRuntime()
  const startDragY = useRef<number>(0)
  const startHeight = useRef<number>(0)
  const { setTimeoutTimer } = useTimer()
  const containerRef = useRef<HTMLDivElement>(null)
  const islandRef = useRef<HTMLDivElement>(null)
  const capsuleRef = useRef<HTMLDivElement>(null)
  const [containerWidthPx, setContainerWidthPx] = useState<number>(0)

  const {
    isExpanded,
    isExpandedRef,
    isComposingRef,
    expandAndFocus,
    handleIslandBlurCapture,
    handleCollapsedKeyDownCapture,
    handleCompositionStart,
    handleCompositionEnd,
    handleEditingIntent,
    cancelPendingEditingPreparation
  } = useInputbarIsland({
    expanded,
    onExpandedChange,
    focusPreparationReady,
    focusTextarea,
    resizeTextArea,
    islandRef,
    capsuleRef
  })

  // Edit-mode focus lifecycle: the mode decides the default region (the
  // message-selection root); leaving hands focus back to the composer only
  // when that region still owns it (expanded → textarea, collapsed → island).
  useEditModeFocusHandoff({
    isExpandedRef,
    focusTextarea,
    islandRef,
    cancelPendingPrepare: cancelPendingEditingPreparation
  })

  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const updateWidth = () => {
      const width = el.clientWidth
      if (Number.isFinite(width) && width > 0) {
        setContainerWidthPx((prev) => (prev === width ? prev : width))
      }
    }
    updateWidth()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(updateWidth)
      observer.observe(el)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', updateWidth)
    return () => window.removeEventListener('resize', updateWidth)
  }, [])

  const expandedWidthPx = useMemo(() => {
    if (containerWidthPx <= 0) return null
    const innerWidth = Math.max(0, containerWidthPx - INPUTBAR_OUTER_SIDE_PAD_PX * 2)
    if (innerWidth <= 0) return null
    // Centered narrowed width (~80% of available width), leaving room at
    // bottom-left for TopicSegmentDrawer even on compact windows.
    return Math.round(Math.max(Math.min(280, innerWidth), Math.min(innerWidth * 0.8, innerWidth - 72)))
  }, [containerWidthPx])

  // Composer island layout episode (generic coordinator protocol): one
  // canonical target plus one live current, sharing Motion's own clock.
  // Expanded idle target is the settled border-box fact (live offsetHeight,
  // exact — the same fact the visual channel converges to at completion);
  // the in-flight prediction derives from the stable content box plus the
  // expanded top inset and the live border residue, converging to the same
  // fact when the episode closes. Collapsed is the capsule box. Expanded
  // width is the centered narrowed width, falling back to the live island
  // clientWidth before the first local width pass; collapsed width is the
  // capsule width (the hover widening is purely visual and never enters
  // layout). Never reads textarea value or user content — only box geometry.
  // The generic visual channel stays available through
  // `useLayoutEpisodeFrame`, but the chat canvas no longer consumes expanded
  // heights: its tail reservation is the fixed collapsed-capsule projection
  // (30 + 32 = 62px), so expanded animation settles nothing and drives no
  // keeper input. The composer episode therefore stays per-frame idle: only
  // the completion handoff converges the visual final and closes the
  // episode. The width ResizeObserver above stays local visual width
  // and never reaches Chat. The Motion size shell (islandRef) is deliberately
  // never observed: it animates every frame during transitions.
  const expandedContentRef = useRef<HTMLDivElement>(null)
  const measureComposerTarget = useCallback(
    (phase: LayoutPhase) => {
      const el = islandRef.current
      if (!el) return null
      if (!isExpandedRef.current) return { width: COMPOSER_CAPSULE_WIDTH_PX, height: COMPOSER_CAPSULE_HEIGHT_PX }
      const width = expandedWidthPx ?? el.clientWidth
      if (phase === 'idle') {
        return { width, height: Math.max(COMPOSER_CAPSULE_HEIGHT_PX, el.offsetHeight || 0) }
      }
      const content = expandedContentRef.current
      const contentH = content?.scrollHeight ?? el.scrollHeight ?? 0
      const borderH = Math.max(0, (el.offsetHeight || 0) - (el.clientHeight || 0))
      return { width, height: resolveComposerIslandPrediction(contentH, borderH) }
    },
    [expandedWidthPx, isExpandedRef]
  )
  const readComposerCurrent = useCallback(() => {
    const el = islandRef.current
    if (!el) return null
    try {
      const rect = el.getBoundingClientRect()
      return { width: rect.width, height: rect.height }
    } catch {
      return null
    }
  }, [])
  const composerEpisode = useLayoutEpisode({
    id: 'composer-island',
    slot: 'composer',
    placement: 'vertical',
    boundaryKey: isExpanded,
    measureTarget: measureComposerTarget,
    readCurrent: readComposerCurrent,
    // Semantic keys only: expand/collapse, centered width, custom height.
    // The key is a flat string so an unchanged triple never re-registers.
    invalidationKey: `${expanded ? 1 : 0}|${expandedWidthPx ?? 'x'}|${height ?? 'x'}`
  })
  // Motion terminal unity: explicit px endpoint from the same animating
  // intent the coordinator gates on (never CSS auto). Pre-fix auto froze
  // expand at 112px then released to 118; collapse showed 24px transients.
  const [composerAnimHeightPx, setComposerAnimHeightPx] = useState<number>(COMPOSER_CAPSULE_HEIGHT_PX)
  const refreshComposerMotionTarget = useCallback(() => {
    let next: { width: number; height: number } | null = null
    try {
      next = measureComposerTarget('animating')
    } catch {
      return
    }
    if (!next || !Number.isFinite(next.height)) return
    const px = Math.max(COMPOSER_CAPSULE_HEIGHT_PX, Math.round(next.height))
    setComposerAnimHeightPx((prev) => (prev === px ? prev : px))
  }, [measureComposerTarget])
  useLayoutEffect(() => {
    refreshComposerMotionTarget()
  }, [refreshComposerMotionTarget, isExpanded, expandedWidthPx, height])
  // Content-box freshness: the inner content box (opacity-only Motion node)
  // resizes only on semantic changes — textarea autoSize, attachments, rows.
  // It refreshes both the coordinator semantic target and the Motion px
  // endpoint so mid-flight growth tracks the latest intent. Shell height
  // never feeds content scrollHeight, so no feedback loop. Unmount disconnects.
  useLayoutEffect(() => {
    const el = expandedContentRef.current
    if (!el || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => {
      composerEpisode.invalidate()
      refreshComposerMotionTarget()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [composerEpisode, refreshComposerMotionTarget])

  const textRef = useRef(text)
  useEffect(() => {
    textRef.current = text
  }, [text])

  const setText = useCallback<React.Dispatch<React.SetStateAction<string>>>(
    (value) => {
      const newText = typeof value === 'function' ? value(textRef.current) : value
      onTextChange(newText)
    },
    [onTextChange]
  )

  const { handlePaste } = usePasteHandler(text, setText, {
    supportedExts,
    setFiles,
    pasteLongTextAsFile,
    pasteLongTextThreshold,
    onResize: resizeTextArea,
    // A stored attachment is real editing intent: un-hide the plate so its
    // preview is visible. Shape only - never move focus or call a focusing
    // expand, so an async paste completion cannot steal the user's focus.
    onAttachmentAdded: handleEditingIntent,
    t
  })

  const { handleDragEnter, handleDragLeave, handleDragOver, handleDrop, isDragging } = useFileDragDrop({
    supportedExts,
    setFiles,
    onTextDropped: (droppedText) => setText((prev) => prev + droppedText),
    enabled: config.enableDragDrop,
    t
  })
  const noContent = isEmpty && files.length === 0
  const isSendDisabled = noContent || isLoading || searching

  useEffect(() => {
    setExtensions(supportedExts)
  }, [setExtensions, supportedExts])

  // Snippet Tab completion is a declared Tab function: it runs only while the
  // plate is open and only through the central policy's feature protocol, so
  // the browser never moves focus and there is no second keydown path.
  const snippetTabHandlerRef = useRef<(event: KeyboardEvent) => void>(() => {})
  snippetTabHandlerRef.current = (event) => {
    if (!isExpandedRef.current) return
    const textArea = textareaRef.current?.resizableTextArea?.textArea
    if (!textArea) return
    event.preventDefault()
    const cursorPosition = textArea.selectionStart
    const selectionLength = textArea.selectionEnd - textArea.selectionStart
    const textValue = textArea.value
    let match = textValue.slice(cursorPosition + selectionLength).match(/\$\{[^}]+\}/)
    let startIndex: number
    if (!match) {
      match = textValue.match(/\$\{[^}]+\}/)
      startIndex = match?.index ?? -1
    } else {
      startIndex = cursorPosition + selectionLength + match.index!
    }
    if (startIndex !== -1) {
      const endIndex = startIndex + match![0].length
      textArea.setSelectionRange(startIndex, endIndex)
    }
  }

  useEffect(() => {
    if (!isExpanded) return
    const textArea = textareaRef.current?.resizableTextArea?.textArea
    if (!textArea) return
    return registerTabFeature(textArea, 'snippet-completion', (event) => snippetTabHandlerRef.current(event))
  }, [isExpanded])

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // A composition-committing Enter (isComposing, the IME process key, or
      // the composition ref before compositionend) confirms the candidate and
      // must never send.
      const isEnterPressed =
        event.key === 'Enter' && !event.nativeEvent.isComposing && !isComposingRef.current && event.keyCode !== 229
      if (isEnterPressed) {
        if (isSendMessageKeyPressed(event, sendMessageShortcut) && !isSendDisabled) {
          handleSendMessage()
          event.preventDefault()
          return
        }
        if (event.shiftKey) return
      }
      if (event.key === 'Backspace' && text.length === 0 && files.length > 0) {
        setFiles((prev) => prev.slice(0, -1))
        event.preventDefault()
      }
    },
    [text.length, files.length, sendMessageShortcut, isSendDisabled, handleSendMessage, setFiles, isComposingRef]
  )

  const handleTextareaChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const newText = e.target.value
      setText(newText)
    },
    [setText]
  )

  // Native editing-intent listeners on the real textarea: compositionstart,
  // beforeinput and input expand the plate visually only. They never move
  // focus, replace the node, or replay the edit, so the browser/IME delivers
  // every stroke to the same element. Native listeners (not React props) keep
  // the contract independent of antd's prop forwarding.
  useEffect(() => {
    const el = textareaRef.current?.resizableTextArea?.textArea
    if (!el) return
    el.addEventListener('compositionstart', handleCompositionStart)
    el.addEventListener('compositionend', handleCompositionEnd)
    el.addEventListener('beforeinput', handleEditingIntent)
    el.addEventListener('input', handleEditingIntent)
    return () => {
      el.removeEventListener('compositionstart', handleCompositionStart)
      el.removeEventListener('compositionend', handleCompositionEnd)
      el.removeEventListener('beforeinput', handleEditingIntent)
      el.removeEventListener('input', handleEditingIntent)
    }
  }, [handleCompositionStart, handleCompositionEnd, handleEditingIntent, textareaRef])

  const onTranslated = useCallback(
    (translatedText: string) => {
      setText(translatedText)
      setTimeoutTimer('onTranslated', () => resizeTextArea(), 0)
    },
    [resizeTextArea, setText, setTimeoutTimer]
  )

  const appendTxtContentToInput = useCallback(
    async (file: FileMetadata, event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.stopPropagation()
      try {
        const targetPath = file.path
        const content = await window.api.file.readExternal(targetPath, true)
        try {
          await navigator.clipboard.writeText(content)
        } catch (clipboardError) {
          logger.warn('Failed to copy txt attachment content to clipboard:', clipboardError as Error)
        }
        setText((prev) => {
          if (!prev) return content
          const needsSeparator = !prev.endsWith('\n')
          return needsSeparator ? `${prev}\n${content}` : prev + content
        })
        setFiles((prev) => prev.filter((currentFile) => currentFile.id !== file.id))
        setTimeoutTimer(
          'appendTxtAttachment',
          () => {
            const textArea = textareaRef.current?.resizableTextArea?.textArea
            if (textArea) {
              const end = textArea.value.length
              focusTextarea()
              textArea.setSelectionRange(end, end)
            }
            resizeTextArea(true)
          },
          0
        )
      } catch (error) {
        logger.warn('Failed to append txt attachment content:', error as Error)
        window.toast.error(t('chat.input.file_error'))
      }
    },
    [focusTextarea, resizeTextArea, setFiles, setText, setTimeoutTimer, t, textareaRef]
  )

  const handleFocus = useCallback(() => {
    setInputFocus(true)
    dispatch(setSearching(false))
    PasteService.setLastFocusedComponent('inputbar')
  }, [dispatch])

  const handleDragStart = useCallback(
    (event: React.MouseEvent) => {
      if (!config.enableDragDrop) return
      startDragY.current = event.clientY
      startHeight.current = textareaRef.current?.resizableTextArea?.textArea?.offsetHeight || 0
      const handleMouseMove = (e: MouseEvent) => {
        const deltaY = startDragY.current - e.clientY
        const newHeight = Math.max(40, Math.min(500, startHeight.current + deltaY))
        onHeightChange(newHeight)
      }
      const handleMouseUp = () => {
        document.removeEventListener('mousemove', handleMouseMove)
        document.removeEventListener('mouseup', handleMouseUp)
      }
      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
    },
    [config.enableDragDrop, onHeightChange, textareaRef]
  )

  const onQuote = useCallback(
    (quoted: string) => {
      const formatted = formatQuotedText(quoted)
      setText((prevText) => {
        if (!prevText) return `${formatted}\n\n`
        // Supplement the existing trailing newline run up to two so the quote
        // starts as its own block; extra blank lines the user typed stay.
        const trailingNewlines = prevText.match(/\n*$/)?.[0].length ?? 0
        const separator = '\n'.repeat(Math.max(0, 2 - trailingNewlines))
        return `${prevText}${separator}${formatted}\n\n`
      })
      expandAndFocus()
      setTimeoutTimer(
        'onQuote',
        () => {
          const textArea = textareaRef.current?.resizableTextArea?.textArea
          if (textArea) {
            const end = textArea.value.length
            focusTextarea()
            textArea.setSelectionRange(end, end)
          }
          resizeTextArea(true)
        },
        0
      )
    },
    [expandAndFocus, focusTextarea, resizeTextArea, setText, setTimeoutTimer, textareaRef]
  )

  useEffect(() => {
    const quoteListener = window.electron?.ipcRenderer.on(IpcChannel.App_QuoteToMain, (_, selectedText: string) =>
      onQuote(selectedText)
    )
    return () => {
      quoteListener?.()
    }
  }, [onQuote])

  useEffect(() => {
    const timerId = requestAnimationFrame(() => resizeTextArea())
    return () => cancelAnimationFrame(timerId)
  }, [resizeTextArea])

  useEffect(() => {
    const onFocus = () => {
      if (!isExpandedRef.current) return
      if (document.activeElement?.closest('.ant-modal')) return
      const lastFocusedComponent = PasteService.getLastFocusedComponent()
      if (!lastFocusedComponent || lastFocusedComponent === 'inputbar') focusTextarea()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [focusTextarea, isExpandedRef])

  useEffect(() => {
    PasteService.init()
    PasteService.registerHandler('inputbar', handlePaste)
    return () => {
      PasteService.unregisterHandler('inputbar')
    }
  }, [handlePaste])

  const rightSectionExtras = useMemo(() => {
    const extras: React.ReactNode[] = []
    extras.push(
      <TranslateButton
        key="translate"
        text={text}
        disabled={isSendDisabled}
        onTranslated={onTranslated}
        isLoading={isTranslating}
      />
    )
    // Mutually exclusive composer action at a single slot: idle renders send,
    // generation renders stop. The two never coexist.
    if (isLoading) {
      extras.push(<StopGenerationButton key="stop-generation" onStop={onPause} />)
    } else {
      extras.push(<SendMessageButton key="send-message" sendMessage={handleSendMessage} disabled={isSendDisabled} />)
    }
    return <>{extras}</>
  }, [text, onTranslated, isTranslating, handleSendMessage, isSendDisabled, isLoading, onPause])

  return (
    <div style={{ width: '100%' }}>
      <Container
        ref={containerRef}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        className={classNames('inputbar')}>
        {pinnedContent}
        <InputBarContainer
          ref={islandRef}
          id="inputbar"
          // Programmatically focusable (never a Tab stop): entering edit mode
          // keeps the collapsed island as the explicit handback target.
          tabIndex={-1}
          $collapsed={!isExpanded}
          onClick={() => {
            if (!isExpanded) expandAndFocus()
          }}
          onKeyDownCapture={handleCollapsedKeyDownCapture}
          onKeyDown={(event) => {
            if (isExpanded) return
            if (event.key !== 'Enter' && event.key !== ' ') return
            if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
            // A composing key belongs to the IME candidate selection.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            event.stopPropagation()
            expandAndFocus()
          }}
          onBlurCapture={handleIslandBlurCapture}
          initial={false}
          animate={{
            width: isExpanded ? (expandedWidthPx ?? '80%') : COMPOSER_CAPSULE_WIDTH_PX,
            height: isExpanded ? composerAnimHeightPx : COMPOSER_CAPSULE_HEIGHT_PX
          }}
          whileHover={!isExpanded ? { width: CAPSULE_HOVER_WIDTH_PX } : undefined}
          whileTap={!isExpanded ? { scale: 0.96 } : undefined}
          transition={ISLAND_TRANSITION}
          // Per-frame idle: no composer visual consumer exists (Chat reserves
          // the fixed 62px tail), so Motion performs no geometry read per
          // frame here. Completion still converges the visual final and
          // settles the episode.
          onAnimationComplete={composerEpisode.complete}
          className={classNames('inputbar-container', isDragging && 'file-dragging', !isExpanded && 'is-collapsed')}>
          <ExpandedContent
            ref={expandedContentRef}
            $collapsed={!isExpanded}
            $widthPx={expandedWidthPx}
            initial={false}
            animate={{
              opacity: isExpanded ? 1 : 0
            }}
            transition={{
              duration: isExpanded ? 0.18 : 0.1,
              delay: isExpanded ? 0.03 : 0,
              ease: [0.22, 1, 0.36, 1]
            }}>
            {/* Collapsed chrome (tools, model row, attachments, toolbar) is
                inert + aria-hidden: invisible and out of the Tab order. The
                editing surface below is deliberately NOT inside that layer,
                so the same textarea can hold focus and receive native input
                while the island reads as a capsule. */}
            <div inert={!isExpanded} aria-hidden={!isExpanded}>
              <DragHandle onMouseDown={handleDragStart}>
                <HolderOutlined style={{ fontSize: 12 }} />
              </DragHandle>
              {topRightOverlay}
              {modelRow && <ModelRow data-testid="inputbar-model-row">{modelRow}</ModelRow>}
              {files.length > 0 && (
                <AttachmentPreview
                  files={files}
                  setFiles={setFiles}
                  onAttachmentContextMenu={appendTxtContentToInput}
                />
              )}
              {topContent}
            </div>

            <Textarea
              ref={textareaRef}
              value={text}
              onChange={handleTextareaChange}
              onKeyDown={handleKeyDown}
              onPaste={(e) => handlePaste(e.nativeEvent)}
              onFocus={handleFocus}
              onBlur={() => setInputFocus(false)}
              placeholder={isTranslating ? t('chat.input.translating') : placeholder}
              variant="borderless"
              spellCheck={enableSpellCheck}
              rows={2}
              autoSize={height ? false : { minRows: 2, maxRows: 20 }}
              styles={{ textarea: TextareaStyle }}
              style={{ fontSize, height, minHeight: '30px' }}
              disabled={isTranslating || searching}
              onClick={() => {
                searching && dispatch(setSearching(false))
              }}
            />

            <BottomBar inert={!isExpanded} aria-hidden={!isExpanded}>
              <LeftSection>
                {leftToolbar}
                <Divider type="vertical" style={{ margin: '0 6px' }} />
                <InputbarSettings />
              </LeftSection>
              <RightSection>
                {rightToolbar}
                {rightSectionExtras}
              </RightSection>
            </BottomBar>
          </ExpandedContent>

          <CapsuleTrigger
            ref={capsuleRef}
            data-testid="inputbar-capsule"
            aria-hidden={true}
            tabIndex={-1}
            initial={false}
            animate={{
              opacity: isExpanded ? 0 : 1
            }}
            transition={{
              duration: isExpanded ? 0.08 : 0.16,
              delay: isExpanded ? 0 : 0.04,
              ease: [0.22, 1, 0.36, 1]
            }}>
            <CapsuleBar />
          </CapsuleTrigger>
        </InputBarContainer>
      </Container>
    </div>
  )
}

// Styled Components
const DragHandle = styled.div`
  position: absolute;
  top: -3px;
  left: 0;
  right: 0;
  height: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: row-resize;
  color: var(--color-icon);
  opacity: 0;
  transition: opacity 0.2s;
  z-index: 1;
  &:hover {
    opacity: 1;
  }
  .anticon {
    transform: rotate(90deg);
    font-size: 14px;
  }
`

const Container = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  position: relative;
  z-index: 2;
  pointer-events: none;
  // Single window-bottom gap: 12px between the composer outer box and the
  // canvas bottom edge (sides keep the nav-rail geometry constant). The
  // plane itself sits at bottom:0, so this padding is the only owner of the
  // gap, and the overlay measurement includes it exactly once. Never folded
  // into the floating-control band: gap is spacing, band is trigger strip.
  padding: 0 ${INPUTBAR_OUTER_SIDE_PAD_PX}px 12px ${INPUTBAR_OUTER_SIDE_PAD_PX}px;
`

const CapsuleBar = styled.span`
  display: block;
  width: 36px;
  height: 3.5px;
  border-radius: 9999px;
  background-color: rgba(255, 255, 255, 0.52);
  transition: width 0.2s ease, background-color 0.2s ease;
  body[theme-mode='light'] & {
    background-color: rgba(0, 0, 0, 0.36);
  }
`

const InputBarContainer = styled(motion.div)<{ $collapsed?: boolean }>`
  // Non-draggable content island: only the top titlebar bands drag; the
  // inputbar (model controls, tools) never does.
  -webkit-app-region: none;
  pointer-events: auto;
  margin: 0 auto;
  // overflow:clip (not hidden): clips to the rounded plate exactly like
  // hidden, but the box is never a scroll container, so no scrollTop state
  // can exist to shift the absolutely-positioned capsule after rapid
  // expand/collapse reversals. Supported by the Electron/Chromium runtime.
  overflow: clip;
  display: flex;
  flex-direction: column;
  align-items: center;
  border: 0.5px solid transparent;
  transition:
    background 0.24s cubic-bezier(0.22, 1, 0.36, 1),
    border-color 0.24s cubic-bezier(0.22, 1, 0.36, 1),
    border-radius 0.24s cubic-bezier(0.22, 1, 0.36, 1),
    padding-top 0.24s cubic-bezier(0.22, 1, 0.36, 1),
    backdrop-filter 0.24s cubic-bezier(0.22, 1, 0.36, 1);
  position: relative;
  // One plate, one radius: same token as the assistant-switcher panel, so
  // all four plate corners share one uniform arc; ModelRow/textarea/
  // BottomBar all live inside this plate, never floating on their own.
  border-radius: var(--list-item-border-radius);
  padding-top: ${(props) => (props.$collapsed ? '0' : '6px')};
  ${(props) => frostedComposerSurface(props.$collapsed)}
  ${(props) => (props.$collapsed ? 'border-radius: 9999px; cursor: pointer;' : '')}
  // Collapsed capsule affordance: hover or keyboard focus inside the island
  // (the collapsed editing surface is the keyboard target) widens the purely
  // visual capsule bar; the bar widening is the focus indicator, so no
  // outline ring.
  &:hover ${CapsuleBar}, &:focus-within ${CapsuleBar} {
    width: 44px;
    background-color: rgba(255, 255, 255, 0.88);
  }
  body[theme-mode='light'] &:hover ${CapsuleBar}, body[theme-mode='light'] &:focus-within ${CapsuleBar} {
    background-color: rgba(0, 0, 0, 0.68);
  }
  &:focus-within {
    outline: none;
  }
  // Unified directional 1px glass rim across both capsule and expanded composer
  // so the two states feel like one continuous piece of glass (no box-shadow).
  ${frostedGlassRim}
  &.file-dragging {
    border: 2px dashed var(--color-text-3);
    &::after {
      display: none;
    }
    &::before {
      content: '';
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background-color: var(--color-list-item-hover);
      border-radius: var(--list-item-border-radius);
      z-index: 5;
      pointer-events: none;
    }
  }
`

const ExpandedContent = styled(motion.div)<{ $collapsed?: boolean; $widthPx: number | null }>`
  width: ${(props) => (props.$widthPx ? `${props.$widthPx}px` : '100%')};
  flex-shrink: 0;
  pointer-events: ${(props) => (props.$collapsed ? 'none' : 'auto')};
  ${(props) =>
    props.$collapsed &&
    `
  // The editing surface stays live while collapsed: pin it to the capsule so
  // the caret (and the IME candidate window) sits inside the visible plate
  // instead of below the clipped content. Every other child is inert. The
  // textarea alone is hit-testable: the plate's overflow clip bounds it to the
  // capsule, so it can never steal clicks from the reading area, and a click
  // on the capsule focuses the real editor natively before expanding.
  textarea {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    pointer-events: auto;
    cursor: pointer;
  }
  `}
`

const CapsuleTrigger = styled(motion.div)`
  // Purely visual overlay: Motion-driven opacity crossfade only, never an
  // interactive target (no role, no focus, no pointer events). The container
  // owns click/keyboard/hover/focus. Absolutely positioned against the
  // non-scrollable container, so no scroll offset can shift it.
  position: absolute;
  inset: 0;
  border-radius: 9999px;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
`

const Textarea = styled(TextArea)`
  // Single paint owner: the plate (InputBarContainer) owns the only solid
  // background. This textarea and its inner .ant-input stay transparent on
  // all states so no square inner layer intrudes on the plate arcs; text,
  // resize and selection behavior untouched.
  background-color: transparent;
  padding: 0;
  border-radius: 0;
  display: flex;
  resize: none !important;
  overflow: auto;
  width: 100%;
  box-sizing: border-box;
  transition: none !important;
  &.ant-input {
    line-height: 1.4;
    background-color: transparent;
  }
  &.ant-input:hover,
  &.ant-input:focus,
  &.ant-input:focus-within,
  textarea.ant-input:hover,
  textarea.ant-input:focus {
    background-color: transparent;
  }
  &::-webkit-scrollbar {
    width: 3px;
  }
`

const BottomBar = styled.div`
  display: flex;
  flex-direction: row;
  justify-content: space-between;
  padding: 3px 8px;
  height: 34px;
  gap: 16px;
  position: relative;
  z-index: 2;
  flex-shrink: 0;
`

// Independent model row: the single-model selector owns this slim row at the
// composer top (icon + current model name + chevron), clear of the crowded
// 28px toolbar slots below the textarea.
const ModelRow = styled.div`
  // Single paint owner: transparent so the plate shows through; the plate
  // keeps the only solid background.
  background-color: transparent;
  display: flex;
  align-items: center;
  min-height: 30px;
  padding: 0 8px;
  flex-shrink: 0;
`

const LeftSection = styled.div`
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
`

const RightSection = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 6px;
`
