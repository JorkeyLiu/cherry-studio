import { css } from 'styled-components'

/**
 * Single source of truth for UI chrome and auxiliary-text luminance across
 * both the workspace sidebar and the main chat stage.
 *
 * Explicitly binds icon classes (`.lucide`, `.icon`, `.anticon`, `.iconfont`)
 * to `inherit` so the global `@layer base .lucide:not(.lucide-custom)` rule in
 * `index.css` cannot override component-level muted idle colors.
 */

/** Foreground-only muted icon control (for controls that own their own surface, e.g. frosted pills). */
export const mutedIconForegroundStyles = css`
  color: var(--color-icon);
  transition: color 0.16s cubic-bezier(0.22, 1, 0.36, 1);

  .anticon,
  .iconfont,
  .lucide,
  .icon {
    color: inherit;
    transition: color 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  }

  &:hover {
    color: var(--color-text-1);
  }
`

/** Muted icon control with standard hover wash (`--color-list-item-hover`). */
export const mutedIconControlStyles = css`
  color: var(--color-icon);
  transition:
    background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
    border-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
    color 0.16s cubic-bezier(0.22, 1, 0.36, 1);

  .anticon,
  .iconfont,
  .lucide,
  .icon {
    color: inherit;
    transition: color 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  }

  &:hover {
    background-color: var(--color-list-item-hover);
    color: var(--color-text-1);
  }
`

/** Active state for muted icon controls (selected route / manage mode). */
export const mutedIconActiveStyles = css`
  background-color: var(--color-list-item);
  color: var(--color-text-1);

  &:hover {
    background-color: var(--color-list-item);
    color: var(--color-text-1);
  }
`

/** Labeled row triggers (assistant switcher, add-topic / add-assistant). */
export const mutedRowControlStyles = css`
  color: var(--color-text-2);
  transition:
    background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
    color 0.16s cubic-bezier(0.22, 1, 0.36, 1);

  .lucide,
  .icon {
    color: inherit;
    transition: color 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  }

  &:hover {
    background-color: var(--color-list-item-hover);
    color: var(--color-text-1);
  }
`

/** Passive stage metadata (timestamps, token counts, context divider label). */
export const mutedAuxiliaryTextStyles = css`
  color: var(--color-text-3);
  opacity: 0.72;
`

/** Interactive stage labels that brighten on hover/focus (fold summary, group tab). */
export const interactiveMutedTextStyles = (active?: boolean) => css`
  color: ${active ? 'var(--color-text-1)' : 'var(--color-text-3)'};
  opacity: ${active ? 1 : 0.72};
  transition:
    color 0.16s ease,
    opacity 0.16s ease;
`
