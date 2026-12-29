import type { Topic } from '@renderer/types'
import { AssistantMessageStatus, type Message } from '@renderer/types/newMessage'
import { fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

/**
 * Regression: MessageItem must render without EditModeProvider in the tree.
 *
 * MessageItem uses useOptionalEditMode() (not the strict useEditMode) so it
 * gracefully handles the absence of EditModeContext. This test uses the REAL
 * EditModeContext module — no mock — to catch regressions where someone
 * switches back to the strict hook or where the optional hook misbehaves.
 *
 * Heavy child components and hooks are mocked to keep the test focused.
 * EditModeContext is intentionally NOT mocked.
 */

const processingState = vi.hoisted(() => ({ value: false }))
const menubarPropsState = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))

// ── Mocks (hoisted) ────────────────────────────────────────────────────────

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn()
    })
  }
}))

vi.mock('@renderer/components/HorizontalScrollContainer', () => ({
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/components/Scrollbar', () => ({
  default: ({ children, ...props }: any) => <div {...props}>{children}</div>
}))

// NOTE: EditModeContext is NOT mocked — real useOptionalEditMode runs here.

vi.mock('@renderer/context/MessageEditingContext', () => ({
  MessageEditingProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useMessageEditing: () => ({
    editingMessageId: null,
    startEditing: vi.fn(),
    stopEditing: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({
    assistant: null,
    setModel: vi.fn()
  }),
  useMessageAssistant: () => ({
    assistant: null,
    model: null,
    setModel: vi.fn(),
    updateAssistantSettings: vi.fn()
  }),
  useAssistantSettingsUpdater: () => vi.fn()
}))

vi.mock('@renderer/hooks/useChatContext', () => ({
  useChatContext: () => ({ isMultiSelectMode: false })
}))

vi.mock('@renderer/hooks/useMessageOperations', () => ({
  useMessageOperations: () => ({
    editMessage: vi.fn(),
    editMessageBlocks: vi.fn(),
    resendUserMessageWithEdit: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useMessageActionController', () => ({
  useMessageActionController: () => ({
    editSave: vi.fn().mockResolvedValue(true),
    resendWithEdit: vi.fn().mockResolvedValue(true),
    regenerateAssistant: vi.fn(),
    resendUser: vi.fn(),
    selectAnswer: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModel: () => null
}))

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({
    fontSize: 14,
    showMessageOutline: false
  })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: vi.fn() })
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: {
    LOCATE_MESSAGE: 'locate-message',
    EDIT_MESSAGE: 'edit-message'
  },
  EventEmitter: {
    on: vi.fn(() => vi.fn()),
    off: vi.fn(),
    emit: vi.fn()
  }
}))

vi.mock('@renderer/services/MessagesService', () => ({
  getMessageModelId: () => 'model-id'
}))

vi.mock('@renderer/services/ModelService', () => ({
  getModelUniqId: () => 'model-uniq-id'
}))

vi.mock('@renderer/services/TokenService', () => ({
  estimateMessageUsage: vi.fn().mockResolvedValue(0)
}))

vi.mock('@renderer/services/db/DbService', () => ({
  DbService: {
    getInstance: () => ({
      getDatabase: vi.fn(),
      execute: vi.fn()
    })
  }
}))

vi.mock('@renderer/utils', () => ({
  classNames: (...args: any[]) =>
    args
      .flat()
      .filter((v) => typeof v === 'string' || (typeof v === 'object' && v))
      .map((v) =>
        typeof v === 'string'
          ? v
          : Object.keys(v)
              .filter((k) => v[k])
              .join(' ')
      )
      .join(' '),
  cn: (...args: any[]) =>
    args
      .flat()
      .filter((v) => typeof v === 'string' || (typeof v === 'object' && v))
      .map((v) =>
        typeof v === 'string'
          ? v
          : Object.keys(v)
              .filter((k) => v[k])
              .join(' ')
      )
      .join(' ')
}))

vi.mock('@renderer/utils/dom', () => ({
  scrollIntoView: vi.fn()
}))

vi.mock('@renderer/utils/messageUtils/is', () => ({
  isMessageProcessing: () => processingState.value
}))

vi.mock('antd', () => ({
  Divider: () => <hr />
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() }
}))

vi.mock('../MessageContent', () => ({ default: () => <div>content</div> }))
vi.mock('../MessageEditor', () => ({ default: () => <div>editor</div> }))
vi.mock('../MessageErrorBoundary', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>
}))
vi.mock('../MessageHeader', () => ({ default: () => <div>header</div> }))
vi.mock('../MessageMenubar', () => ({
  default: (props: Record<string, unknown>) => {
    menubarPropsState.current = props
    return <div>menubar</div>
  },
  MessageMenubarShell: () => <div>menubar-shell</div>
}))

// Grouping never changes user-bubble body width: the message container
// carries NO headed-first mark — the group label clamps to the free gap
// instead of shrinking the bubble (see `TopicSegmentLine`), so grouped and
// ungrouped bubbles share the identical generic width rule.

// ── Import real MessageItem (after mocks) ──────────────────────────────────

const { default: MessageItem } = await import('../Message')

// ── Helpers ────────────────────────────────────────────────────────────────

const makeMessage = (overrides?: Partial<Message>): Message =>
  ({
    id: 'msg-1',
    topicId: 'topic-1',
    role: 'assistant',
    assistantId: 'asst-1',
    askId: 'ask-1',
    blocks: [],
    model: { provider: 'openai', id: 'gpt-4' },
    status: AssistantMessageStatus.SUCCESS,
    type: 'message',
    ...overrides
  }) as unknown as Message

const topic = { id: 'topic-1' } as Topic

// ── Tests ──────────────────────────────────────────────────────────────────

describe('MessageItem processing footer (same-response retry entry)', () => {
  it('processing assistant renders the footer restricted to assistant-regenerate', () => {
    processingState.value = true
    menubarPropsState.current = null
    const message = makeMessage({ status: AssistantMessageStatus.PROCESSING })
    const { container } = render(<MessageItem message={message} topic={topic} />)
    // Footer occupies its real geometry during processing (shell pre-mount).
    expect(container.textContent).toContain('menubar-shell')
    // Interacting mounts the real menubar in restricted mode.
    const surface = container.querySelector('[data-message-id="msg-1"]') as HTMLElement
    fireEvent.pointerEnter(surface)
    expect(container.textContent).toContain('menubar')
    expect((menubarPropsState.current as { onlyAssistantRegenerate?: boolean } | null)?.onlyAssistantRegenerate).toBe(
      true
    )
  })

  it('settled assistant renders the unrestricted menubar', () => {
    processingState.value = false
    menubarPropsState.current = null
    const message = makeMessage({ status: AssistantMessageStatus.SUCCESS })
    const { container } = render(<MessageItem message={message} topic={topic} />)
    const surface = container.querySelector('[data-message-id="msg-1"]') as HTMLElement
    fireEvent.pointerEnter(surface)
    expect(container.textContent).toContain('menubar')
    expect((menubarPropsState.current as { onlyAssistantRegenerate?: boolean } | null)?.onlyAssistantRegenerate).toBe(
      false
    )
  })

  it('processing non-assistant message keeps the footer hidden', () => {
    processingState.value = true
    const message = makeMessage({ role: 'user', askId: undefined, status: AssistantMessageStatus.PROCESSING })
    const { container } = render(<MessageItem message={message} topic={topic} />)
    expect(container.textContent).not.toContain('menubar-shell')
    expect(container.querySelector('.MessageFooter')).toBeNull()
  })
})
