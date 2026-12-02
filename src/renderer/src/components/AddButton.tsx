import { sidebarRowControlStyles } from '@renderer/assets/styles/sidebarControlStyles'
import type { ButtonProps } from 'antd'
import { Button } from 'antd'
import { PlusIcon } from 'lucide-react'
import type { FC } from 'react'
import styled from 'styled-components'

const StyledButton = styled(Button)`
  height: 32px;
  min-height: 32px;
  width: calc(var(--tabs-width, var(--assistants-width, 275px)) - 20px);
  justify-content: flex-start;
  border-radius: var(--list-item-border-radius);
  padding: 0 10px;
  font-size: 13px;
  font-weight: 500;
  ${sidebarRowControlStyles}
`

const AddButton: FC<ButtonProps> = ({ ...props }) => {
  return (
    <StyledButton
      {...props}
      type="text"
      onClick={props.onClick}
      icon={<PlusIcon size={16} style={{ flexShrink: 0 }} />}>
      {props.children}
    </StyledButton>
  )
}

export default AddButton
