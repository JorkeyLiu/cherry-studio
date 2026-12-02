/**
 * BRANCH-12 MessageGroupMenuBar permission gating (real component).
 *
 * - `disabled` (non-owned/incomplete): marks the bar `aria-disabled="true"` and
 *   forwards `disabled` to `MessageGroupModelList`.
 * - Enabled: marks the bar `aria-disabled="false"` and forwards `disabled=false`.
 * - Retry-all button is removed and never rendered.
 */
import type { Message } from '@renderer/types/newMessage'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { modelListSpy } = vi.hoisted(() => ({
  modelListSpy: vi.fn()
}))

vi.mock('../MessageGroupModelList', () => ({
  default: (props: { disabled?: boolean }) => {
    modelListSpy(props)
    return <div data-testid="model-list-stub" data-disabled={String(Boolean(props.disabled))} />
  }
}))

const { default: MessageGroupMenuBar } = await import('../MessageGroupMenuBar')

const failedAssistant = (id: string): Message =>
  ({
    id,
    topicId: 'topic-1',
    role: 'assistant',
    assistantId: 'asst-1',
    askId: 'u1',
    blocks: [],
    status: 'error'
  }) as unknown as Message

function renderBar(messages: Message[], disabled?: boolean) {
  return render(
    <MessageGroupMenuBar
      messages={messages}
      selectMessageId="a1"
      setSelectedMessage={vi.fn()}
      onReorderMessages={vi.fn()}
      disabled={disabled}
    />
  )
}

describe('MessageGroupMenuBar permission gating', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('forwards disabled=true and aria-disabled="true" for non-owned/incomplete groups', () => {
    const messages = [failedAssistant('a1'), failedAssistant('a2')]
    const { container, unmount } = renderBar(messages, true)
    expect(container.querySelector('.group-menu-bar')?.getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByTestId('model-list-stub').getAttribute('data-disabled')).toBe('true')
    expect(modelListSpy).toHaveBeenCalledWith(expect.objectContaining({ disabled: true }))
    expect(screen.queryByTestId('group-retry-all-btn')).toBeNull()
    unmount()
  })

  it('forwards disabled=false for owned groups and never renders retry-all', () => {
    const messages = [failedAssistant('a1'), failedAssistant('a2')]
    const { container, unmount } = renderBar(messages, false)
    expect(container.querySelector('.group-menu-bar')?.getAttribute('aria-disabled')).toBe('false')
    expect(screen.getByTestId('model-list-stub').getAttribute('data-disabled')).toBe('false')
    expect(modelListSpy).toHaveBeenCalledWith(expect.objectContaining({ disabled: false }))
    expect(screen.queryByTestId('group-retry-all-btn')).toBeNull()
    unmount()
  })
})
