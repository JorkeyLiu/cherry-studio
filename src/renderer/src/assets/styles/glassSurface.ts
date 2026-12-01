import { css } from 'styled-components'

/**
 * Shared translucent frosted-glass surface for floating chat chrome
 * (top titlebar pills, bottom corner controls) matching the Input Island's
 * material language without competing with its larger hero presence.
 */
export const frostedPillSurface = css`
  background: linear-gradient(180deg, rgba(36, 36, 39, 0.62) 0%, rgba(24, 24, 27, 0.56) 100%);
  backdrop-filter: blur(18px) saturate(170%);
  -webkit-backdrop-filter: blur(18px) saturate(170%);

  body[theme-mode='light'] & {
    background: linear-gradient(180deg, rgba(252, 252, 254, 0.8) 0%, rgba(240, 240, 244, 0.72) 100%);
    backdrop-filter: blur(18px) saturate(160%);
    -webkit-backdrop-filter: blur(18px) saturate(160%);
  }
`

/**
 * Elevated frosted surface for floating panels (navigation outline, popovers).
 * Slightly higher opacity keeps dense text legible over scrolling messages.
 */
export const frostedPopoverSurface = css`
  background: linear-gradient(180deg, rgba(30, 30, 33, 0.84) 0%, rgba(22, 22, 25, 0.82) 100%);
  backdrop-filter: blur(22px) saturate(175%);
  -webkit-backdrop-filter: blur(22px) saturate(175%);

  body[theme-mode='light'] & {
    background: linear-gradient(180deg, rgba(252, 252, 254, 0.9) 0%, rgba(245, 245, 248, 0.86) 100%);
    backdrop-filter: blur(22px) saturate(165%);
    -webkit-backdrop-filter: blur(22px) saturate(165%);
  }
`

/**
 * Directional 1px specular glass rim via mask-composite exclude, matching
 * InputbarCore's continuous glass edge without heavy box-shadows.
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
    background: linear-gradient(
      180deg,
      rgba(255, 255, 255, 0.14) 0%,
      rgba(255, 255, 255, 0.045) 50%,
      rgba(255, 255, 255, 0.015) 100%
    );
    -webkit-mask:
      linear-gradient(#fff 0 0) content-box,
      linear-gradient(#fff 0 0);
    -webkit-mask-composite: xor;
    mask:
      linear-gradient(#fff 0 0) content-box,
      linear-gradient(#fff 0 0);
    mask-composite: exclude;
  }

  body[theme-mode='light'] &::after {
    background: linear-gradient(
      180deg,
      rgba(255, 255, 255, 0.92) 0%,
      rgba(0, 0, 0, 0.05) 55%,
      rgba(0, 0, 0, 0.09) 100%
    );
  }
`
