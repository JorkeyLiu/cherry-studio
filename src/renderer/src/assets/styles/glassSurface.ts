import { css } from 'styled-components'

/**
 * Shared translucent frosted-glass surface for floating chat chrome
 * (top titlebar pills, bottom corner controls) anchored to the Input Island's
 * material tokens.
 */
export const frostedPillSurface = css`
  background: var(--glass-bg-pill);
  backdrop-filter: blur(18px) saturate(170%);
  -webkit-backdrop-filter: blur(18px) saturate(170%);

  body[theme-mode='light'] & {
    backdrop-filter: blur(18px) saturate(160%);
    -webkit-backdrop-filter: blur(18px) saturate(160%);
  }
`

/**
 * Hero frosted-glass surface for the bottom Input Island (collapsed capsule
 * and expanded composer), sharing the same neutral tokens and rim language as
 * all floating overlays.
 */
export const frostedComposerSurface = (collapsed = false) => css`
  background: var(${collapsed ? '--glass-bg-composer-collapsed' : '--glass-bg-composer'});
  backdrop-filter: ${collapsed ? 'blur(18px) saturate(180%)' : 'blur(22px) saturate(180%)'};
  -webkit-backdrop-filter: ${collapsed ? 'blur(18px) saturate(180%)' : 'blur(22px) saturate(180%)'};

  body[theme-mode='light'] & {
    backdrop-filter: ${collapsed ? 'blur(16px) saturate(160%)' : 'blur(22px) saturate(160%)'};
    -webkit-backdrop-filter: ${collapsed ? 'blur(16px) saturate(160%)' : 'blur(22px) saturate(160%)'};
  }
`

/**
 * Elevated frosted surface for floating panels (navigation outline, search,
 * edit action bar, popovers). Higher opacity keeps dense text legible over
 * scrolling messages.
 */
export const frostedPopoverSurface = css`
  background: var(--glass-bg-popover);
  backdrop-filter: blur(22px) saturate(175%);
  -webkit-backdrop-filter: blur(22px) saturate(175%);

  body[theme-mode='light'] & {
    backdrop-filter: blur(22px) saturate(165%);
    -webkit-backdrop-filter: blur(22px) saturate(165%);
  }
`

/**
 * Ambient elevation shadow for floating panels and popovers.
 */
export const frostedPopoverShadow = css`
  box-shadow: var(--glass-shadow-popover);
`

/**
 * Directional 1px specular glass rim via mask-composite exclude, matching
 * the Input Island's continuous glass edge without heavy box-shadows.
 * Use on non-scrolling `overflow: clip` containers.
 */
export const frostedGlassRim = css`
  &::after {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: inherit;
    padding: 1px;
    pointer-events: none;
    z-index: 4;
    background: var(--glass-rim-gradient);
    -webkit-mask:
      linear-gradient(#fff 0 0) content-box,
      linear-gradient(#fff 0 0);
    -webkit-mask-composite: xor;
    mask:
      linear-gradient(#fff 0 0) content-box,
      linear-gradient(#fff 0 0);
    mask-composite: exclude;
  }
`

/**
 * Inset-shadow specular rim derived from the same Input Island rim tokens for
 * split segmented pills (left/right cap) where a closed 4-sided mask ring
 * would create a double seam.
 */
export const frostedGlassSplitRim = (edge: 'left' | 'right') => css`
  box-shadow:
    inset 0 1px 0 0 var(--glass-rim-top),
    inset ${edge === 'left' ? '1px' : '-1px'} 0 0 0 var(--glass-rim-side),
    inset 0 -1px 0 0 var(--glass-rim-bottom);
`
