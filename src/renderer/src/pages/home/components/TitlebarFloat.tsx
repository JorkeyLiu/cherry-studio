import { frostedGlassRim, frostedPillSurface } from '@renderer/assets/styles/glassSurface'
import { isLinux, isWin } from '@renderer/config/constant'
import type { ComponentPropsWithoutRef } from 'react'
import styled, { css } from 'styled-components'

import { TITLEBAR_RIGHT_FLOAT_TESTID, TITLEBAR_RIGHT_RESERVE_VAR } from './titlebarFloatLayout'

// Right clearance before the native window controls (mirrors
// NavbarMainContainer: Win 140, Linux 120, otherwise 12).
const rightClearance = isWin ? '140px' : isLinux ? '120px' : '12px'

// Positioning slot shared by both overlay-titlebar floats. It stretches the
// full overlay band (top:0;bottom:0) with content vertically centered — the
// same traffic-light row the sidebar collapse tool centers on — but carries
// NO plate of its own: transparent, borderless. The visible 26px plate
// lives one level inside (TitlebarChipRight, or the branch pill's own plate
// The slot declares neither pointer-events nor app-region: blank pixels
// belong to the titlebar drag root behind it and keep dragging the window.
// Only the hug-content chip/pill/button inside opts out with no-drag. The
// left slot (which fills the band's free area, see TitlebarFloatLeft) also
// goes hit-transparent for the same reason.
//
// Layering inside the overlay stacking context: the fade strip paints at
// z 1 (above the message flow, below the floats); both slots paint at
// z 10 so controls stay legible over the fade tail. Portaled antd layers
// (popover/drawer/modal attach to body) always paint above this context.
const slotBase = css`
  position: absolute;
  top: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  z-index: 10;
  background: transparent;
  border: none;
`

// Hug-content pill for the titlebar control group: 26px tall like the
// branch pill, translucent frosted glass with directional 1px specular rim
// echoing the bottom Input Island, opted out of titlebar drag.
const chipBase = css`
  position: relative;
  overflow: clip;
  display: flex;
  align-items: center;
  height: 26px;
  gap: 2px;
  padding: 0 3px;
  border-radius: 9999px;
  box-shadow: none;
  pointer-events: auto;
  -webkit-app-region: no-drag;
  ${frostedPillSurface}
  ${frostedGlassRim}
`

// Transparent slot: the branch pill carries its own plate (pinned by the
// branch visual-contract tests), so this slot adds no second plate.
//
// Its width is the band's free area, not its content's: the band publishes the
// room the right tool group owns as --chat-titlebar-right-reserve
// (see resolveTitlebarRightReserve), and this slot ends there. A definite box
// is what keeps the crumb's folding decision from shrinking the space it is
// measured in — the folded state used to be self-consistent, so it never came
// back once it latched. `auto` (no allocation measured yet) falls back to the
// content-sized read.
//
// Hit-transparent: the box is far wider than the pill, and blank pixels must
// keep reaching the drag root. The pill and its entry restore their own hits.
export const TitlebarFloatLeft = styled.div`
  ${slotBase}
  left: 12px;
  right: var(${TITLEBAR_RIGHT_RESERVE_VAR}, auto);
  pointer-events: none;
`

// Positioning slot for the search/re-open/edit/settings group: transparent
// with no plate of its own, clear of the native window controls by the shared
// right clearance. The visible plate is TitlebarChipRight below. Its box is
// the input the band's allocation measures, so it carries a test id. The
// attribute is a plain DOM attribute (never a styled prop), and it adds no
// layout of its own.
const rightSlotAttrs = {
  'data-testid': TITLEBAR_RIGHT_FLOAT_TESTID
} as ComponentPropsWithoutRef<'div'>
export const TitlebarFloatRight = styled.div.attrs(rightSlotAttrs)`
  ${slotBase}
  right: ${rightClearance};
`

// The visible right-group plate. The inner tools row ships its own loose
// gap; the chip rhythm wins here (class + attribute beats the row's single
// class, no !important).
export const TitlebarChipRight = styled.div`
  ${chipBase}
  & > [data-testid='navbar-tools-right'] {
    gap: 2px;
  }
  // Local compact variant: the generic NavbarIcon stays 30px for other
  // pages — only tools floating in this pill render at 22px with 16px
  // glyphs and pill hover wash inside the 26px glass capsule.
  & div:not([data-testid='navbar-tools-right']) {
    height: 22px;
    padding: 0 6px;
    border-radius: 9999px;
    box-shadow: none;
    color: var(--color-icon);
    transition:
      background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
      color 0.16s cubic-bezier(0.22, 1, 0.36, 1);
    &:hover {
      background-color: var(--color-list-item);
      color: var(--color-text-1);
    }
  }
  & :where(div:not([data-testid='navbar-tools-right']) .lucide) {
    color: inherit;
    transition: color 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  }
  & svg {
    width: 16px;
    height: 16px;
  }
`
