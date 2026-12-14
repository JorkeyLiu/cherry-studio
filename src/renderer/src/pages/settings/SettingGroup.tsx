import { settingsGroupPanelCss } from '@renderer/pages/settings'
import type { ThemeMode } from '@renderer/types'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useState } from 'react'
import styled from 'styled-components'

/** Collapsible groups use the same single tonal panel as ordinary groups. */
export const CollapsibleSettingGroup = styled(({ title, children, defaultExpanded = true, extra, ...rest }) => {
  const [isExpanded, setIsExpanded] = useState(defaultExpanded)

  return (
    <SettingGroup {...rest}>
      <GroupHeader>
        <div
          onClick={() => setIsExpanded(!isExpanded)}
          style={{ display: 'flex', alignItems: 'center', flex: 1, cursor: 'pointer' }}>
          {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <GroupTitle>{title}</GroupTitle>
        </div>
        {extra && <div>{extra}</div>}
      </GroupHeader>
      <AnimatePresence initial={false}>
        {isExpanded && (
          <ContentContainer
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}>
            <div>{children}</div>
          </ContentContainer>
        )}
      </AnimatePresence>
    </SettingGroup>
  )
})`
  margin-bottom: 4px;
`

const SettingGroup = styled.div<{ theme?: ThemeMode }>`
  width: 100%;
  margin-top: 0;
  ${settingsGroupPanelCss}
`

const GroupHeader = styled.div`
  display: flex;
  align-items: center;
  cursor: pointer;
  padding: 11px 16px;
  user-select: none;
  color: var(--color-text-2);
  svg {
    width: 16px;
    height: 16px;
    flex: 0 0 auto;
  }
  &:hover {
    color: var(--color-text-1);
  }
`

const GroupTitle = styled.div`
  font-size: 13.5px;
  font-weight: 600;
  margin-left: 8px;
  line-height: 20px;
  color: var(--color-text-1);
`

const ContentContainer = styled(motion.div)`
  overflow: hidden;
`
