import type { ButtonProps } from 'antd'
import { Button } from 'antd'
import { PlusIcon } from 'lucide-react'
import type { FC } from 'react'
import styled from 'styled-components'

const StyledButton = styled(Button)`
  height: 34px;
  min-height: 34px;
  width: calc(var(--tabs-width, var(--assistants-width, 275px)) - 20px);
  justify-content: flex-start;
  border-radius: var(--list-item-border-radius);
  padding: 0 11px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-text-2);
  transition:
    background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
    color 0.16s cubic-bezier(0.22, 1, 0.36, 1);

  &:hover {
    background-color: var(--color-list-item-hover);
    color: var(--color-text-1);
  }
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
