import WindowControls from '@renderer/components/WindowControls'
import type { Assistant, Topic } from '@renderer/types'
import type { FC } from 'react'
import { useLayoutEffect, useRef } from 'react'
import styled from 'styled-components'

import ChatBranchFloat from '../ChatBranchFloat'
import ChatFloatingTools from '../ChatFloatingTools'
import {
  resolveTitlebarRightReserve,
  TITLEBAR_RIGHT_FLOAT_TESTID,
  TITLEBAR_RIGHT_RESERVE_VAR
} from '../titlebarFloatLayout'

interface Props {
  activeAssistant: Assistant
  activeTopic: Topic
  setActiveTopic: (topic: Topic) => void
}

/**
 * Single explicit overlay titlebar: the ONLY chat-side drag surface. A
 * transparent native band (absolute, full width, exactly --chat-band tall)
 * that owns its own blank-pixel hits (pointer-events auto + drag) and sits
 * as the last sibling above the chat canvas. No nested shared Navbar, no
 * second drag band. Window controls render directly (null on macOS, where
 * the native traffic lights own that corner). The branch pill (left) and
 * the search/re-open/edit/settings group (right) float inside the band on
 * the traffic-light row, each opting its own hug-content hole out of the
 * drag. The fade below is paint only.
 *
 * Layering: root sorts at z 6 — above the ChatCanvas content plane (z 0).
 * Inside the root the fade paints at z 1 and the two control floats at
 * z 10; the native window controls keep their own order.
 *
 * The row is one band of definite width, so the root also owns its horizontal
 * budget: the room the right tool group really occupies is measured from that
 * group's own box and published as --chat-titlebar-right-reserve for the left
 * float to end at. That measurement never reads the crumb's rendered content,
 * which is what keeps a folded path from shrinking the space it folds in.
 */
const HeaderNavbar: FC<Props> = ({ activeAssistant, activeTopic, setActiveTopic }) => {
  const rootRef = useRef<HTMLDivElement>(null)

  /**
   * Publish the right group's reserved width before paint, and keep it current.
   * The only inputs are the band's own box and the right float's box: the right
   * group runs to the band's right edge through its native-control clearance,
   * so its left edge alone says how much of the row it owns. Deliberately
   * independent of anything the left float renders — the left float consumes
   * this number, so it may never contribute to it.
   */
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const rightFloat = root.querySelector<HTMLElement>(`[data-testid="${TITLEBAR_RIGHT_FLOAT_TESTID}"]`)
    const allocate = (): void => {
      const band = root.getBoundingClientRect()
      const right = rightFloat?.getBoundingClientRect() ?? null
      const reserve = resolveTitlebarRightReserve({
        bandWidth: band.width,
        rightFloatLeft: right ? right.left - band.left : null
      })
      if (reserve === null) {
        root.style.removeProperty(TITLEBAR_RIGHT_RESERVE_VAR)
        return
      }
      root.style.setProperty(TITLEBAR_RIGHT_RESERVE_VAR, `${reserve}px`)
    }
    allocate()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', allocate)
      return () => window.removeEventListener('resize', allocate)
    }
    // A tool appearing in the right group, a sidebar resize or a window resize
    // all land on one of these two boxes; nothing else may re-plan the row.
    const observer = new ResizeObserver(() => allocate())
    observer.observe(root)
    if (rightFloat) observer.observe(rightFloat)
    return () => observer.disconnect()
  }, [])

  return (
    <TitlebarRoot ref={rootRef} data-testid="chat-titlebar">
      <Fade aria-hidden="true" />
      <ChatBranchFloat assistant={activeAssistant} activeTopic={activeTopic} setActiveTopic={setActiveTopic} />
      <ChatFloatingTools activeTopicId={activeTopic.id} />
      <WindowControls />
    </TitlebarRoot>
  )
}

/**
 * The single chat titlebar drag root: transparent, full-width, exactly one
 * band tall (--chat-band, set on #chat-main with a reliable minimum so a
 * missing or zero macOS titlebar-area never collapses it). Blank pixels
 * hit this root and drag the window; only real interactive children opt
 * out with no-drag. Wraps no message or composer content.
 */
const TitlebarRoot = styled.div`
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: var(--chat-band, var(--navbar-height));
  display: flex;
  align-items: stretch;
  justify-content: flex-end;
  background: transparent;
  pointer-events: auto;
  -webkit-app-region: drag;
  z-index: 6;
`

/**
 * Top fade: translucent from the first pixel — roughly 80% app background
 * at the titlebar top easing to transparent over a 16px tail past the
 * band, so scrolled messages fade instead of hard-clipping and the
 * traffic-light row stays legible without an opaque mask. The tail holds a
 * denser mid stop so top text never shears off abruptly; length is unchanged
 * so the message top safe area (band + tail + breathing room, same var)
 * still clears it. Height derives from --chat-band (set on #chat-main: mac
 * traffic-light strip vs navbar-height, fullscreen-aware).
 * Paint only: never receives events, never declares a drag face — blank
 * pixels fall through to the titlebar root behind it and drag.
 */
const Fade = styled.div`
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: var(--chat-band, var(--navbar-height));
  background: linear-gradient(
    to bottom,
    color-mix(in srgb, var(--color-background) 80%, transparent) 0,
    transparent var(--chat-band, var(--navbar-height))
  );
  z-index: 1;
  pointer-events: none;
`

export default HeaderNavbar
