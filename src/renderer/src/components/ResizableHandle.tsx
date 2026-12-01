import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from '@renderer/store/settings'
import { useCallback, useEffect, useRef, useState } from 'react'
import { styled } from 'styled-components'

interface ResizableHandleProps {
  /** The CSS variable name to update during resize, e.g. '--assistants-width' */
  cssVar: string
  /** Called with the final width when drag ends (for persistence) */
  onResizeEnd: (width: number) => void
  /** Optional: called continuously during drag with current width */
  onResizing?: (width: number) => void
  /** Minimum width in px (default: canonical SIDEBAR_MIN_WIDTH) */
  minWidth?: number
  /** Maximum width in px (default: canonical SIDEBAR_MAX_WIDTH) */
  maxWidth?: number
  /** Side of the panel: 'left' means handle is on the right edge of a left panel; 'right' means handle is on the left edge of a right panel */
  side: 'left' | 'right'
  /** Optional stable selector for tests and observation (rendered as data-testid). */
  testId?: string
  /** Hide the idle 1px separator line so panels separate purely by background tone until hovered/dragged. */
  hideIdleBorder?: boolean
}

const HANDLE_WIDTH = 6

const ResizableHandle = ({
  cssVar,
  onResizeEnd,
  onResizing,
  minWidth = SIDEBAR_MIN_WIDTH,
  maxWidth = SIDEBAR_MAX_WIDTH,
  side,
  testId,
  hideIdleBorder = false
}: ResizableHandleProps) => {
  const isDragging = useRef(false)
  const startX = useRef(0)
  const startWidth = useRef(0)
  const [isActive, setIsActive] = useState(false)

  const getCurrentWidth = useCallback(() => {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(cssVar).trim()
    return parseInt(raw) || 275
  }, [cssVar])

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      isDragging.current = true
      startX.current = e.clientX
      startWidth.current = getCurrentWidth()
      setIsActive(true)

      document.documentElement.setAttribute('data-resizing', 'true')
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

      const handleMouseMove = (ev: MouseEvent) => {
        if (!isDragging.current) return
        const delta = ev.clientX - startX.current
        // For 'left' side handle: panel is to the left, so drag right = +delta
        // For 'right' side handle: panel is to the right, so drag left = +delta
        const newWidth = side === 'left' ? startWidth.current + delta : startWidth.current - delta
        const clamped = Math.max(minWidth, Math.min(maxWidth, newWidth))
        document.documentElement.style.setProperty(cssVar, `${clamped}px`)
        onResizing?.(clamped)
      }

      const handleMouseUp = () => {
        isDragging.current = false
        setIsActive(false)
        document.documentElement.removeAttribute('data-resizing')
        document.body.style.cursor = ''
        document.body.style.userSelect = ''

        const finalWidth = getCurrentWidth()
        onResizeEnd(finalWidth)

        document.removeEventListener('mousemove', handleMouseMove)
        document.removeEventListener('mouseup', handleMouseUp)
      }

      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
    },
    [cssVar, getCurrentWidth, minWidth, maxWidth, side, onResizeEnd, onResizing]
  )

  useEffect(() => {
    return () => {
      document.documentElement.removeAttribute('data-resizing')
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      setIsActive(false)
    }
  }, [])

  return (
    <Handle
      $isActive={isActive}
      $side={side}
      $hideIdleBorder={hideIdleBorder}
      onMouseDown={handleMouseDown}
      data-testid={testId}
    />
  )
}

const Handle = styled.div<{ $isActive: boolean; $side: 'left' | 'right'; $hideIdleBorder: boolean }>`
  width: ${HANDLE_WIDTH}px;
  min-width: ${HANDLE_WIDTH}px;
  height: 100%;
  cursor: col-resize;
  position: relative;
  z-index: 10;
  flex-shrink: 0;
  align-self: stretch;
  background: transparent;
  transition: background-color 0.15s ease;
  /* Bounded hit region: pointer events are restricted to this handle's own
     allocated 6px box. No expanded/overflowing pseudo-element may extend
     hit-testing over the neighboring chat scrollbar (width 6, z-index 1). */

  &::after {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    ${({ $hideIdleBorder, $side }) =>
      $hideIdleBorder
        ? $side === 'left'
          ? 'left: 0; transform: none;'
          : 'right: 0; transform: none;'
        : 'left: 50%; transform: translateX(-50%);'}
    width: 1px;
    background: ${({ $hideIdleBorder }) =>
      $hideIdleBorder ? 'transparent' : 'var(--color-border-soft, rgba(0, 0, 0, 0.05))'};
    transition: background-color 0.18s ease;
  }

  &:hover::after {
    background: var(--color-border, #e0e0e0);
  }

  ${({ $isActive }) =>
    $isActive &&
    `
    &::after {
      background: var(--color-primary, #00b96b);
    }
  `}
`

export default ResizableHandle
