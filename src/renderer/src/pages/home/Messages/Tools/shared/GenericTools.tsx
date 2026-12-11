// 通用工具组件 - 减少重复代码

import { LoadingIcon } from '@renderer/components/Icons'
import { SkeletonSpan } from '@renderer/components/Skeleton/InlineSkeleton'
import type { MCPToolResponseStatus } from '@renderer/types'
import { formatFileSize } from '@renderer/utils/file'
import { Check, Ellipsis, TriangleAlert, X } from 'lucide-react'
import { createContext, type ReactNode, use } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

export { SkeletonSpan }

// Streaming context - 用于传递流式状态给子组件
export const StreamingContext = createContext<boolean>(false)
export const useIsStreaming = () => use(StreamingContext)

// ToolStatus extends MCPToolResponseStatus with UI-derived statuses
// 'waiting' is a UI status derived from 'pending' + needs approval
export type ToolStatus = MCPToolResponseStatus | 'waiting'

/**
 * Convert raw data layer status to UI display status
 * @param status - Raw status from MCPToolResponseStatus
 * @param isWaiting - Whether the tool is waiting for user approval
 * @returns The effective UI status
 */
export function getEffectiveStatus(status: MCPToolResponseStatus | undefined, isWaiting: boolean): ToolStatus {
  if (status === 'pending') {
    return isWaiting ? 'waiting' : 'invoking'
  }
  return status ?? 'pending'
}

// 工具状态指示器 - 显示在 Collapse 标题右侧
export function ToolStatusIndicator({ status, hasError = false }: { status: ToolStatus; hasError?: boolean }) {
  const { t } = useTranslation()

  const getStatusInfo = (): { label: string; icon: ReactNode; color: StatusColor } | null => {
    switch (status) {
      case 'streaming':
        return { label: t('message.tools.streaming', 'Streaming'), icon: <LoadingIcon />, color: 'primary' }
      case 'waiting':
        return { label: t('message.tools.pending', 'Awaiting Approval'), icon: <LoadingIcon />, color: 'warning' }
      case 'pending':
      case 'invoking':
        return { label: t('message.tools.invoking'), icon: <LoadingIcon />, color: 'primary' }
      case 'cancelled':
        return {
          label: t('message.tools.cancelled'),
          icon: <X size={13} className="lucide-custom" />,
          color: 'error'
        }
      case 'done':
        return hasError
          ? {
              label: t('message.tools.error'),
              icon: <TriangleAlert size={13} className="lucide-custom" />,
              color: 'warning'
            }
          : {
              label: t('message.tools.completed'),
              icon: <Check size={13} className="lucide-custom" />,
              color: 'success'
            }
      case 'error':
        return {
          label: t('message.tools.error'),
          icon: <TriangleAlert size={13} className="lucide-custom" />,
          color: 'warning'
        }
      default:
        return null
    }
  }

  const info = getStatusInfo()
  if (!info) return null

  return (
    <StatusIndicatorContainer $color={info.color}>
      {info.label}
      {info.icon}
    </StatusIndicatorContainer>
  )
}

export type StatusColor = 'primary' | 'success' | 'warning' | 'error'

function getStatusColor(color: StatusColor): string {
  switch (color) {
    case 'primary':
      return 'var(--color-text-2)'
    case 'success':
      return 'var(--color-text-1)'
    case 'warning':
      return 'var(--color-status-warning, #faad14)'
    case 'error':
      return 'var(--color-status-warning, #faad14)'
    default:
      return 'var(--color-text)'
  }
}

export const StatusIndicatorContainer = styled.span<{ $color: StatusColor }>`
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  opacity: 0.85;
  color: ${(props) => getStatusColor(props.$color)} !important;

  svg {
    color: currentColor !important;
    stroke: currentColor !important;
  }
`

export function TruncatedIndicator({ originalLength }: { originalLength: number }) {
  const { t } = useTranslation()
  const sizeStr = formatFileSize(originalLength)

  return (
    <div className="mt-2 flex items-center gap-1 text-muted-foreground text-xs">
      <Ellipsis size={14} />
      <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
        {t('message.tools.truncated', { defaultValue: sizeStr, size: sizeStr })}
      </span>
    </div>
  )
}
