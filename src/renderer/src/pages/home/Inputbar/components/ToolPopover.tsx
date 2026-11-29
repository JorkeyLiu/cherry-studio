import { usePopoverEscape } from '@renderer/hooks/usePopoverEscape'
import { Popover } from 'antd'
import { type FC, type ReactNode } from 'react'
import styled from 'styled-components'

interface ToolPopoverProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  content: ReactNode
  children: ReactNode
  width?: number
  /** Popover side. Toolbar triggers sit at the composer bottom (top); the
   * independent model row sits at the composer top (bottom). */
  placement?: 'top' | 'bottom'
}

/**
 * Lightweight unified Inputbar tool Popover shell.
 * Visual/position reuses InputbarSettings antd Popover: top placement, no arrow.
 * Not a generic menu framework - each tool renders its own content.
 */
const ToolPopover: FC<ToolPopoverProps> = ({
  open,
  onOpenChange,
  content,
  children,
  width = 297,
  placement = 'top'
}) => {
  // Shared single-Escape ownership: window capture, IME lets through, one
  // Escape closes one popover, marker set without preventDefault.
  usePopoverEscape(open, onOpenChange)

  const stopPropagation = (e: React.SyntheticEvent) => {
    e.stopPropagation()
  }

  return (
    <Popover
      placement={placement}
      trigger="click"
      arrow={false}
      open={open}
      onOpenChange={onOpenChange}
      content={
        <PopoverContent
          onClick={stopPropagation}
          onMouseDown={stopPropagation}
          onMouseUp={stopPropagation}
          data-testid="tool-popover-content">
          {content}
        </PopoverContent>
      }
      styles={{ root: { width } }}>
      <Trigger>{children}</Trigger>
    </Popover>
  )
}

// Wide-trigger safe: square icon tools keep their 28px floor via min sizes
// while wider triggers (the compact model button) size to content.
const Trigger = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  min-height: 28px;
  width: auto;
  height: auto;
  vertical-align: middle;
  line-height: 0;
  flex-shrink: 0;
`

const PopoverContent = styled.div`
  width: 100%;
  box-sizing: border-box;
  padding: 4px 12px 12px;
  user-select: none;

  .ant-divider {
    margin: 8px 0;
  }
`

export default ToolPopover
