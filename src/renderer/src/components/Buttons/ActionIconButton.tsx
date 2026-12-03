import { cn } from '@renderer/utils'
import type { ButtonProps } from 'antd'
import { Button } from 'antd'
import React, { memo } from 'react'

interface ActionIconButtonProps extends ButtonProps {
  children: React.ReactNode
  active?: boolean
}

/**
 * A simple action button rendered as an icon
 */
const ActionIconButton: React.FC<ActionIconButtonProps> = ({ children, active, className, ...props }) => {
  return (
    <Button
      type="text"
      shape="circle"
      className={cn(
        '[&_.icon-a-addchat]:-mb-0.5 flex h-7.5 w-7.5 cursor-pointer flex-row items-center justify-center border-none p-0 text-base transition-all duration-300 ease-in-out [&_.anticon]:[color:var(--color-icon)] [&_.icon-a-addchat]:text-lg [&_.icon]:[color:var(--color-icon)] [&_.iconfont]:[color:var(--color-icon)] [&_.lucide]:[color:var(--color-icon)]',
        // Active is a foreground-state override of the shared icon token:
        // every glyph reads `--color-icon`, including the layered `.lucide`
        // pin, so no competing important color flag is needed.
        active && 'text-[var(--color-text-1)] [--color-icon:var(--color-text-1)]',
        className
      )}
      {...props}>
      {children}
    </Button>
  )
}

export default memo(ActionIconButton)
