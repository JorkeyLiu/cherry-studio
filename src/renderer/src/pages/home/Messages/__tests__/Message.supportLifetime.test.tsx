/**
 * Per-row support lifetime (MessageItem level):
 * - The interaction toolbar is not mounted until intent, but the footer shell
 *   that owns the row geometry is always rendered.
 * - Once mounted, the toolbar latches: pointer leave never unmounts it, so an
 *   open menu / focused action is never destroyed by hover loss.
 * - Unsolicited LOCATE_MESSAGE / EDIT_MESSAGE subscriptions are never gated by
 *   hover intent: sidebar locate, shortcuts and programmatic edit keep working
 *   while the toolbar is still a shell.
 * - Keyboard Tab mounts every row's toolbar so the DOM tab order stays equal to
 *   the eager layout (tested last: the modality signal is a session latch).
 */
import type { Topic } from '@renderer/types'
import type { Message } from '@renderer/types/newMessage'
import { fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  scrollIntoView: vi.fn(),
  startEditing: vi.fn(),
  action: vi.fn(),
  handlers: new Map<string, (payload: any) => void>()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() })
  }
}))

vi.mock('@renderer/components/HorizontalScrollContainer', () => ({
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/components/Scrollbar', () => ({
  default: ({ children, ...props }: any) => <div {...props}>{children}</div>
}))

vi.mock('@renderer/context/MessageEditingContext', () => ({
  MessageEditingProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useMessageEditing: () => ({
    editingMessageId: null,
    startEditing: mocks.startEditing,
    stopEditing: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({ assistant: null, setModel: vi.fn() }),
  useMessageAssistant: () => ({ assistant: null, model: null, setModel: vi.fn(), updateAssistantSettings: vi.fn() }),
  useAssistantSettingsUpdater: () => vi.fn()
}))

vi.mock('@renderer/hooks/useChatContext', () => ({
  useChatContext: () => ({ isMultiSelectMode: false })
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

vi.mock('@renderer/hooks/useModel', () => ({ useModel: () => null }))
vi.mock('@renderer/hooks/useSettings', () => ({ useSettings: () => ({ fontSize: 14 }) }))
vi.mock('@renderer/hooks/useTimer', () => ({ useTimer: () => ({ setTimeoutTimer: vi.fn() }) }))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: { LOCATE_MESSAGE: 'locate-message', EDIT_MESSAGE: 'edit-message' },
  EventEmitter: {
    on: vi.fn((event: string, handler: (payload: any) => void) => {
      mocks.handlers.set(event, handler)
      return vi.fn()
    }),
    off: vi.fn(),
    emit: vi.fn()
  }
}))

vi.mock('@renderer/services/MessagesService', () => ({ getMessageModelId: () => 'model-id' }))
vi.mock('@renderer/services/ModelService', () => ({ getModelUniqId: () => 'model-uniq-id' }))
vi.mock('@renderer/services/TokenService', () => ({ estimateMessageUsage: vi.fn().mockResolvedValue(0) }))
vi.mock('@renderer/services/db/DbService', () => ({
  DbService: { getInstance: () => ({ getDatabase: vi.fn(), execute: vi.fn() }) }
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
vi.mock('@renderer/utils/dom', () => ({ scrollIntoView: mocks.scrollIntoView }))
vi.mock('@renderer/utils/messageUtils/is', () => ({ isMessageProcessing: () => false }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() }
}))

vi.mock('../MessageContent', () => ({ default: () => <div>content</div> }))
vi.mock('../MessageEditor', () => ({ default: () => <div>editor</div> }))
vi.mock('../MessageErrorBoundary', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('../MessageHeader', () => ({ default: () => <div>header</div> }))
vi.mock('../MessageMenubar', () => ({
  default: () => (
    <div data-testid="menubar">
      <button data-testid="menubar-action" onClick={() => mocks.action()}>
        action
      </button>
    </div>
  ),
  MessageMenubarShell: () => <div data-testid="menubar-shell" />
}))

const { default: MessageItem } = await import('../Message')

const makeMessage = (overrides?: Partial<Message>): Message =>
  ({
    id: 'msg-1',
    topicId: 'topic-1',
    role: 'assistant',
    assistantId: 'asst-1',
    askId: 'ask-1',
    blocks: [],
    model: { provider: 'openai', id: 'gpt-4' },
    status: 'success',
    type: 'message',
    ...overrides
  }) as unknown as Message

const topic = { id: 'topic-1' } as Topic

const renderMessage = () => render(<MessageItem message={makeMessage()} topic={topic} />)

describe('MessageItem support lifetime', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    mocks.scrollIntoView.mockClear()
    mocks.startEditing.mockClear()
    mocks.action.mockClear()
  })

  it('renders the geometry shell, not the toolbar, before any intent', () => {
    const { getByTestId, queryByTestId, container } = renderMessage()
    expect(getByTestId('menubar-shell')).toBeTruthy()
    expect(queryByTestId('menubar')).toBeNull()
    // The footer that owns row geometry is always present.
    expect(container.querySelector('.MessageFooter')).toBeTruthy()
  })

  it('mounts the toolbar on pointer intent and keeps it after pointer leave', () => {
    const { getByTestId, queryByTestId, container } = renderMessage()
    const row = container.querySelector('.message') as HTMLElement
    fireEvent.pointerEnter(row)
    expect(getByTestId('menubar')).toBeTruthy()
    fireEvent.pointerLeave(row)
    expect(getByTestId('menubar')).toBeTruthy()
    expect(queryByTestId('menubar-shell')).toBeNull()
  })

  it('mounts on pointer down so the first pointerup/click reaches the real action', () => {
    const { getByTestId, queryByTestId, container } = renderMessage()
    const row = container.querySelector('.message') as HTMLElement
    // Nothing interactive exists before the intent.
    expect(queryByTestId('menubar-action')).toBeNull()
    fireEvent.pointerDown(row)
    const action = getByTestId('menubar-action')
    fireEvent.pointerUp(action)
    fireEvent.click(action)
    expect(mocks.action).toHaveBeenCalledTimes(1)
  })

  it('mounts the toolbar when focus enters the row', () => {
    const { getByTestId, container } = renderMessage()
    fireEvent.focusIn(container.querySelector('.message') as HTMLElement)
    expect(getByTestId('menubar')).toBeTruthy()
  })

  it('keeps unsolicited locate/edit subscriptions while only the shell is mounted', () => {
    const { queryByTestId } = renderMessage()
    expect(queryByTestId('menubar')).toBeNull()

    const locate = mocks.handlers.get('locate-message:msg-1')
    expect(locate).toBeTruthy()
    locate?.(true)
    expect(mocks.scrollIntoView).toHaveBeenCalledTimes(1)

    const edit = mocks.handlers.get('edit-message')
    expect(edit).toBeTruthy()
    edit?.('msg-1')
    expect(mocks.startEditing).toHaveBeenCalledWith('msg-1')
  })

  // Last: the keyboard-modality signal is a session latch.
  it('mounts every row on keyboard Tab so the tab order is unchanged', () => {
    const { getByTestId } = renderMessage()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(getByTestId('menubar')).toBeTruthy()
  })
})
