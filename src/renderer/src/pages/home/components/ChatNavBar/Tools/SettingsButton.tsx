import { useControlledTooltip } from '@renderer/hooks/useControlledTooltip'
import { usePopoverEscape } from '@renderer/hooks/usePopoverEscape'
import { Popover, Tooltip } from 'antd'
import { t } from 'i18next'
import { Settings2 } from 'lucide-react'
import type { FC } from 'react'
import { useState } from 'react'

import NavbarIcon from '../../../../../components/NavbarIcon'
import MessageSettings from './MessageSettings'

/**
 * LOCK-101: the independent quick-settings Drawer / AssistantSettingsTab
 * surface is removed. The navbar Settings2 button now opens a compact
 * arrowless message-settings Popover (~272px wide) near the message area.
 */
const SettingsButton: FC = () => {
  const [settingsOpen, setSettingsOpen] = useState(false)

  // Fully-controlled hover tooltip: `open` stays boolean forever, so no
  // stale hover survives the popover window to flash on close.
  const { tooltipOpen, handleTooltipOpenChange, tooltipKey } = useControlledTooltip(settingsOpen)

  // Shared single-Escape ownership with the Inputbar tool popovers: window
  // capture, IME lets through, one Escape closes one popover.
  usePopoverEscape(settingsOpen, setSettingsOpen)

  return (
    <Popover
      placement="bottom"
      trigger="click"
      arrow={false}
      open={settingsOpen}
      onOpenChange={setSettingsOpen}
      content={<MessageSettings />}
      styles={{
        root: { width: 272 }
      }}>
      <Tooltip
        key={tooltipKey}
        title={t('chat.navigation.settings')}
        mouseEnterDelay={0.8}
        open={settingsOpen ? false : tooltipOpen}
        onOpenChange={handleTooltipOpenChange}>
        <NavbarIcon onClick={() => setSettingsOpen(true)} data-testid="navbar-settings-button">
          <Settings2 size={18} />
        </NavbarIcon>
      </Tooltip>
    </Popover>
  )
}

export default SettingsButton
