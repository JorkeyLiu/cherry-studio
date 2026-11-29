import EditModeToggle from '@renderer/components/EditModeToggle'
import { HStack } from '@renderer/components/Layout'
import type { FC } from 'react'

import SettingsButton from './SettingsButton'

interface ToolsProps {
  activeTopicId?: string
}

// LOCK-002/008: the top-navbar branches (narrow-mode toggle, search, topic
// panel toggle) are removed with the fixed left-nav layout and narrowMode.
// The edit-toggle gate reads the selected topic id passed down from HomePage
// (single owner: useActiveTopic) — no runtime mirror, no second state.
const Tools: FC<ToolsProps> = ({ activeTopicId }) => {
  return (
    <HStack alignItems="center" gap={8} data-testid="navbar-tools-right">
      {activeTopicId && <EditModeToggle />}
      <SettingsButton />
    </HStack>
  )
}

export default Tools
