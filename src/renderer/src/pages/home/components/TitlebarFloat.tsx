import { frostedGlassRim, frostedPillSurface } from '@renderer/assets/styles/glassSurface'
import { isLinux, isWin } from '@renderer/config/constant'
import styled, { css } from 'styled-components'

// Right clearance before the native window controls (mirrors
// NavbarMainContainer: Win 140, Linux 120, otherwise 12).
const rightClearance = isWin ? '140px' : isLinux ? '120px' : '12px'

// Positioning slot shared by both overlay-titlebar floats. It stretches the
// full overlay band (top:0;bottom:0) with content vertically centered — the
// same traffic-light row the sidebar collapse tool centers on — but carries
// NO plate of its own: transparent, borderless. The visible 26px plate
// lives one level inside (TitlebarChipRight, or the branch pill's own plate
// on the left). The slot declares neither pointer-events nor app-region:
// blank pixels belong to the titlebar drag root behind it and keep dragging
// the window. Only the hug-content chip/pill/button inside opts out with
// no-drag.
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
export const TitlebarFloatLeft = styled.div`
  ${slotBase}
  left: 12px;
`

// Positioning slot for the search/re-open/edit/settings group: transparent
// with no plate of its own, clear of the native window controls by the shared
// right clearance. The visible plate is TitlebarChipRight below.
export const TitlebarFloatRight = styled.div`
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
    color: var(--color-text-3);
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
