import { EdgeFade } from '@renderer/components/EdgeFade'
import {
  type HeightMotionHandle,
  heightSpaceEasing,
  runNumericMotion
} from '@renderer/pages/home/Messages/heightMotionDriver'
import {
  BRISK_HEIGHT_MOTION_MS,
  detectHeightMotionAvailable,
  HEIGHT_MOTION_EPSILON_PX
} from '@renderer/pages/home/Messages/measuredHeightMotion'
import React, { useLayoutEffect, useRef, useState } from 'react'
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

const PREVIEW_LINE_HEIGHT_PX = 16
const PREVIEW_VISIBLE_ROWS = 3
const PREVIEW_MAX_HEIGHT_PX = PREVIEW_LINE_HEIGHT_PX * PREVIEW_VISIBLE_ROWS
// One preview row: tall enough to soften the cut line at the top edge (like the
// message-area top chrome) without dimming most of the top visible row, which
// stays readable because the gradient is fully transparent at the strip bottom.
const PREVIEW_TOP_FADE_HEIGHT_PX = PREVIEW_LINE_HEIGHT_PX

/**
 * Preview-only normalization: blank-line runs and trailing whitespace would
 * consume the three-row window when a stream pauses at a paragraph boundary.
 * The full text is rendered from its beginning — never head-sliced — so
 * appends cannot move the wrap boundaries of already-rendered text: only the
 * live last row grows and whole rows leave at the top. The expanded Markdown
 * body stays untouched.
 */
const toPreviewTail = (reasoning: string) => reasoning.replace(/\n(?:[ \t]*\n)+/g, '\n').replace(/[ \t\n]+$/g, '')

/**
 * Collapsed preview scroll follow. The viewport is a passive scroll container
 * (overflow hidden, no scrollbar/gesture); only its `scrollTop` is written,
 * directly and never through per-frame React state. Growth retargets the same
 * shared numeric tween from the LIVE scrollTop, so chunks arriving faster than
 * the shared brisk window never jump back to the top or cross earlier rows. First
 * mount, shrinks, width rewraps and reduced motion pin in the same pass — the
 * same immediate-baseline rules the height driver uses.
 */
const usePreviewScrollFollow = (
  variant: 'header' | 'preview',
  previewText: string | null
): { viewportRef: React.RefObject<HTMLDivElement | null>; hasContentAbove: boolean } => {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const motionRef = useRef<HeightMotionHandle | null>(null)
  const pinnedRef = useRef(false)
  // Top-fade visibility: content exists above the viewport only while scrolled
  // past the top. The setter is change-only, so per-frame tween ticks that do
  // not cross the threshold never re-render.
  const [hasContentAbove, setHasContentAbove] = useState(false)

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (variant !== 'preview' || previewText === null || !viewport) {
      motionRef.current?.cancel()
      motionRef.current = null
      pinnedRef.current = false
      setHasContentAbove((prev) => (prev ? false : prev))
      return
    }

    const bottom = (): number => Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    const syncTopFade = () => {
      const above = viewport.scrollTop > HEIGHT_MOTION_EPSILON_PX
      setHasContentAbove((prev) => (prev === above ? prev : above))
    }

    if (!pinnedRef.current) {
      // First mount (or re-entry): land on the newest tail with no glide.
      pinnedRef.current = true
      viewport.scrollTop = bottom()
      syncTopFade()
    } else {
      const target = bottom()
      const current = viewport.scrollTop
      // Shrinks, sub-pixel noise and reduced/no-rAF pin in this same pass;
      // only strict growth gets the shared brisk tween from the live value.
      if (target <= current + HEIGHT_MOTION_EPSILON_PX || !detectHeightMotionAvailable()) {
        viewport.scrollTop = target
        syncTopFade()
      } else {
        motionRef.current = runNumericMotion(
          current,
          target,
          (value) => {
            viewport.scrollTop = value
            syncTopFade()
          },
          { durationMs: BRISK_HEIGHT_MOTION_MS, easing: heightSpaceEasing }
        )
        syncTopFade()
      }
    }

    // A width change rewraps the same text (sidebar/restore) without a prop
    // change: re-baseline instantly, never animate a layout nobody requested.
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      let lastWidth = viewport.clientWidth
      observer = new ResizeObserver(() => {
        const width = viewport.clientWidth
        if (width === lastWidth) return
        lastWidth = width
        motionRef.current?.cancel()
        motionRef.current = null
        viewport.scrollTop = bottom()
        syncTopFade()
      })
      observer.observe(viewport)
    }

    // Supersede the in-flight follow on every text/variant episode and on
    // unmount: a cancelled handle never writes a stale frame again, and the
    // replacement retarget starts from the live scrollTop it leaves behind.
    return () => {
      observer?.disconnect()
      motionRef.current?.cancel()
      motionRef.current = null
    }
  }, [variant, previewText])

  return { viewportRef, hasContentAbove }
}

const ThinkingEffect: React.FC<Props> = ({
  variant = 'header',
  isThinking,
  thinkingTimeText,
  content,
  expanded = false
}) => {
  const reasoning = content || ''
  const previewText = variant === 'preview' && reasoning.trim() !== '' ? toPreviewTail(reasoning) : null
  const { viewportRef, hasContentAbove } = usePreviewScrollFollow(variant, previewText)

  if (variant === 'preview') {
    if (previewText === null) return null
    return (
      <PreviewShell>
        <Preview ref={viewportRef} data-thinking-effect="preview" data-streaming={isThinking ? 'true' : 'false'}>
          {/* One growing text node: wrapping plus the tweened scrollTop keep the newest rows in view. */}
          <PreviewText>{previewText}</PreviewText>
        </Preview>
        <EdgeFade
          $side="top"
          $visible={hasContentAbove}
          $heightPx={PREVIEW_TOP_FADE_HEIGHT_PX}
          data-testid="thinking-preview-top-fade"
        />
      </PreviewShell>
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
    /* The locale template's separator space starts this flex item; without
       preserved whitespace the flex formatting context collapses it. */
    white-space: pre;
  }
`

/** Positioning context for the preview top fade; the viewport itself scrolls. */
const PreviewShell = styled.div`
  position: relative;
  display: block;
  width: 100%;
  box-sizing: border-box;
`

/**
 * Collapsed live preview: a bottom-pinned viewport capped at three visual
 * rows with no bottom padding, so at bottom rest exactly three full rows are
 * visible and there is no trailing blank space inside the viewport. The full
 * text is one node whose earlier wrap breaks stay fixed under append;
 * `overflow: hidden` hides the scrollbar and wheel gesture but still lets the
 * scrollTop follow tween reach the tail. Short content shrink-wraps instead
 * of reserving empty rows.
 */
const Preview = styled.div`
  position: relative;
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: 0;
  padding-bottom: 0px;
  max-height: ${PREVIEW_MAX_HEIGHT_PX}px;
  overflow: hidden;
`

const PreviewText = styled.div`
  flex: 0 0 auto;
  line-height: ${PREVIEW_LINE_HEIGHT_PX}px;
  font-size: 11px;
  color: var(--color-text-3);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
`

export default ThinkingEffect
