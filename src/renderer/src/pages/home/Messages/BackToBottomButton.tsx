import { frostedGlassRim, frostedPillSurface } from '@renderer/assets/styles/glassSurface'
import { distanceFromBottom, type FlowScrollMetrics } from '@renderer/pages/home/Messages/flowScrollGeometry'
import { ChevronDown } from 'lucide-react'
import type { FC, RefObject } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { COMPOSER_OVERLAY_BOTTOM_GAP_PX } from './composerOverlayGeometry'

/**
 * Genuine physical bottom gate (renderer-local geometry only): the container's
 * own scroll travel reached within 1px, i.e. `distanceFromBottom(metrics) <= 1`.
 * Mirrors the canonical `isGenuinePhysicalBottom` in Messages.tsx (kept there by
 * the streaming-follow visual contract); both read the same shared flow
 * primitive, so the two can never drift into parallel formulas. 1px is subpixel
 * rounding tolerance — never the 50px snapshot vicinity.
 */
const isAtGenuineBottom = (metrics: FlowScrollMetrics): boolean =>
  Number.isFinite(metrics.scrollTop) && distanceFromBottom(metrics) <= 1

interface BackToBottomButtonProps {
  /** Canonical explicit bottom navigation (Messages scrollToBottom). */
  onScrollToBottom: () => void
  /** Live scroll container; falls back to `#messages` when absent. */
  containerRef?: RefObject<HTMLElement | null>
  /**
   * Newer completeness from the authoritative Messages window flow
   * (`viewportState.window.hasMoreNewer`, which already merges the validated
   * Main `hasMoreAfter` with bounded-trim derivation). `true` means newer
   * messages exist beyond the current projection, so the button stays visible
   * even at the physical bottom. `false`/absent means the projection is
   * complete through newest (empty projections report `false` via the
   * existing `?? false` at the call site — vacuous completeness, never a
   * fabricated incomplete). Loading-newer retains the window's `true`, so no
   * separate loading prop is needed.
   */
  hasMoreNewer?: boolean
}

const readContainerMetrics = (container: HTMLElement | null): FlowScrollMetrics | null => {
  if (!container) return null
  const value = container.scrollTop
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return { scrollTop: value, scrollHeight: container.scrollHeight, clientHeight: container.clientHeight }
}

/**
 * Independent compact back-to-bottom button for the chat viewport.
 *
 * - Always available, independent of the conversation-navigation setting.
 * - Visibility derives from the genuine physical bottom
 *   (`distanceFromBottom <= 1px`; the 50px snapshot vicinity never counts) AND
 *   the authoritative newer completeness: hidden only when physically at the
 *   bottom with no newer messages beyond the current projection
 *   (`hasMoreNewer === false`). A historical window parked at its own lower
 *   edge with `hasMoreNewer === true` stays visible — physical bottom is the
 *   window's lower edge, not the newest bottom.
 * - Re-evaluated on scroll, resize, and content growth (streaming/geometry
 *   changes), so it appears whenever the viewport is away from the bottom.
 * - Click calls the canonical explicit bottom navigation (follow intent);
 *   no new scrolling ownership, controller, or persisted state.
 */
const BackToBottomButton: FC<BackToBottomButtonProps> = ({ onScrollToBottom, containerRef, hasMoreNewer }) => {
  const { t } = useTranslation()
  const [isAtBottom, setIsAtBottom] = useState(true)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const frameRef = useRef<number | null>(null)

  const resolveContainer = useCallback((): HTMLElement | null => {
    const fromRef = containerRef?.current ?? null
    if (fromRef && fromRef.isConnected) return fromRef
    return document.getElementById('messages')
  }, [containerRef])

  /**
   * Synchronous geometry read. Only the mount path calls this directly, so the
   * first committed render is already correct; every later trigger goes
   * through the queued frame below.
   */
  const readNow = useCallback(() => {
    const metrics = readContainerMetrics(resolveContainer())
    if (metrics === null) return
    setIsAtBottom((prev) => {
      const next = isAtGenuineBottom(metrics)
      return prev === next ? prev : next
    })
  }, [resolveContainer])

  /**
   * Coalesce scroll / resize / mutation into at most one pending frame. The
   * frame callback re-reads the container, so a burst in one frame costs ONE
   * read of the settled geometry (latest scrollTop / scrollHeight /
   * clientHeight) instead of one read per event. A frame is armed only by a
   * real trigger and disarmed after it runs or on cleanup — never polled.
   */
  const scheduleRefresh = useCallback(() => {
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      readNow()
    })
  }, [readNow])

  useEffect(() => {
    // Mount read stays synchronous: the initial bottom state must not be
    // wrong while the first queued frame waits to be served.
    readNow()
    const container = resolveContainer()
    if (!container) return
    const onScroll = (): void => scheduleRefresh()
    container.addEventListener('scroll', onScroll, { passive: true })
    let resizeObserver: ResizeObserver | null = null
    try {
      resizeObserver = new ResizeObserver(() => scheduleRefresh())
      resizeObserver.observe(container)
    } catch {
      resizeObserver = null
    }
    let mutationObserver: MutationObserver | null = null
    try {
      mutationObserver = new MutationObserver(() => scheduleRefresh())
      mutationObserver.observe(container, { childList: true, subtree: true, characterData: true })
    } catch {
      mutationObserver = null
    }
    return () => {
      container.removeEventListener('scroll', onScroll)
      // Cancel the pending frame before it can write state: unmount must
      // neither setState nor leave a queued callback behind.
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
      try {
        resizeObserver?.disconnect()
      } catch {}
      try {
        mutationObserver?.disconnect()
      } catch {}
    }
  }, [readNow, resolveContainer, scheduleRefresh])

  // Newest-bottom semantics: the physical gate alone cannot decide. A
  // historical window whose lower edge sits at scrollTop 0 still has newer
  // messages beyond the projection (`hasMoreNewer === true`), so the button
  // stays visible there. Hidden only when physically at the bottom AND the
  // current projection is complete through newest.
  //
  // Stable-mount contract (keyboard-paging root fix): the button node is
  // ALWAYS mounted. First scroll away from the bottom previously inserted
  // this sibling of `#messages`, rebuilding the layout tree mid-gesture and
  // aborting the in-flight native smooth paging (~79px truncation instead of
  // the full ~729px page on 1706x967 / ch769 / sh5360). Visibility, hit-test,
  // and assistive exposure are gated here; no DOM insert/remove ever occurs.
  const hasNewerBeyondProjection = hasMoreNewer === true
  const hidden = isAtBottom && !hasNewerBeyondProjection

  return (
    <BottomButton
      ref={buttonRef}
      type="button"
      data-testid="conversation-back-to-bottom"
      aria-label={t('chat.navigation.bottom')}
      title={t('chat.navigation.bottom')}
      onClick={(e) => {
        if (hidden) {
          e.preventDefault()
          return
        }
        onScrollToBottom()
      }}
      disabled={hidden}
      tabIndex={hidden ? -1 : 0}
      aria-hidden={hidden}
      $hidden={hidden}>
      <ChevronDown size={16} />
    </BottomButton>
  )
}

const BottomButton = styled.button<{ $hidden?: boolean }>`
  position: absolute;
  right: 16px;
  // Centered vertically with the bottom capsule and bottom-left drawer (27px
  // centerline), tucked in the right side clearance outside the narrowed composer.
  bottom: ${COMPOSER_OVERLAY_BOTTOM_GAP_PX}px;
  z-index: 6;
  width: 30px;
  height: 30px;
  display: flex;
  align-items: center;
  justify-content: center;
  visibility: ${(props) => (props.$hidden ? 'hidden' : 'visible')};
  opacity: ${(props) => (props.$hidden ? 0 : 1)};
  pointer-events: ${(props) => (props.$hidden ? 'none' : 'auto')};
  border-radius: 9999px;
  overflow: clip;
  border: none;
  box-shadow: none;
  color: var(--color-icon);
  ${frostedPillSurface}
  ${frostedGlassRim}
  cursor: pointer;
  transition:
    color 0.2s cubic-bezier(0.22, 1, 0.36, 1),
    opacity 0.2s cubic-bezier(0.22, 1, 0.36, 1),
    transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);

  &:hover {
    color: var(--color-text-1);
    transform: scale(1.04);
  }

  &:active {
    transform: scale(0.96);
  }

  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }

  .anticon {
    font-size: 16px;
  }
`

export default BackToBottomButton
