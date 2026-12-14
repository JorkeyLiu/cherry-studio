import styled from 'styled-components'

/**
 * Thin, non-interactive edge fades shared by the expanded thinking body and
 * the collapsed preview: only the partially clipped edge line fades. The
 * collapsed preview uses a shorter (one-row) top strip; the expanded body
 * keeps its default 20px strips. Defined once here so both surfaces share the
 * same background-token gradient with no second copy of the values.
 */
export const EdgeFade = styled.div<{ $side: 'top' | 'bottom'; $visible: boolean; $heightPx?: number }>`
  position: absolute;
  left: 0;
  right: 0;
  ${(props) => (props.$side === 'top' ? 'top: 0;' : 'bottom: 0;')}
  height: ${(props) => props.$heightPx ?? 20}px;
  z-index: 1;
  pointer-events: none;
  opacity: ${(props) => (props.$visible ? 1 : 0)};
  transition: opacity 0.16s ease;
  background: ${(props) =>
    props.$side === 'top'
      ? 'linear-gradient(to bottom, color-mix(in srgb, var(--color-background) 88%, transparent), transparent)'
      : 'linear-gradient(to top, color-mix(in srgb, var(--color-background) 88%, transparent), transparent)'};

  @media (prefers-reduced-motion: reduce) {
    transition: none;
  }
`
