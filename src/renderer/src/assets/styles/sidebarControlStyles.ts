import { css } from 'styled-components'

export { mutedIconActiveStyles as sidebarIconActiveStyles } from './controlLuminance'

/** Sidebar icon control with standard luminance (`--color-icon`) and hover wash. */
export const sidebarIconControlStyles = css`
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

/** Labeled sidebar row triggers (e.g. AddButton). */
export const sidebarRowControlStyles = css`
  color: var(--color-text-1);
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
