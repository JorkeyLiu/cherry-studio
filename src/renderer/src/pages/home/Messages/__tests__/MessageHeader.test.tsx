import { render as renderWithoutApp, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  })
}

const mocks = vi.hoisted(() => ({
  avatar: 'https://avatar.example/1.png'
}))

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ model }: { model?: { id?: string; name?: string } }) => (
    <div data-testid="model-avatar" data-model-id={model?.id ?? ''} data-model-name={model?.name ?? ''} />
  )
}))

vi.mock('@renderer/components/Avatar/EmojiAvatar', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div data-testid="emoji-avatar">{children}</div>
}))

vi.mock('@renderer/components/Layout', () => ({
  HStack: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@renderer/components/Popups/UserPopup', () => ({
  default: { show: vi.fn() }
}))

vi.mock('@renderer/hooks/useAvatar', () => ({
  default: () => mocks.avatar
}))

vi.mock('@renderer/context/ThemeProvider', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/hooks/useChatContext', () => ({
  useChatContext: () => ({ isMultiSelectMode: false, selectedMessageIds: [], handleSelectMessage: vi.fn() })
}))

const bubbleStyleState = vi.hoisted(() => ({ isBubbleStyle: false }))
vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({ userName: 'TestUser' }),
  useMessageStyle: () => ({ isBubbleStyle: bubbleStyleState.isBubbleStyle })
}))

vi.mock('@renderer/services/MessagesService', () => ({
  getMessageModelId: (m: { model?: { id?: string }; modelId?: string }) => m?.model?.id ?? m?.modelId ?? ''
}))

vi.mock('@renderer/services/ModelService', () => ({
  getModelName: (model?: { name?: string; id?: string }) => model?.name ?? model?.id ?? ''
}))

vi.mock('@renderer/utils', () => ({
  firstLetter: (s: string) => s?.charAt(0) ?? '',
  isEmoji: () => false,
  removeLeadingEmoji: (s: string) => s
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k })
  }
})

import { configureStore } from '@reduxjs/toolkit'
import { UserAvatar } from '@renderer/config/env'
import { rootReducer } from '@renderer/store'
import { replaceSegmentsForTopic } from '@renderer/store/topicSegment'
import type { Assistant, Topic } from '@renderer/types'
import type { Message } from '@renderer/types/newMessage'
import type { TopicSegment } from '@renderer/types/topicSegment'
import { type ReactElement, useLayoutEffect, useRef } from 'react'
import { Provider } from 'react-redux'

import MessageHeader from '../MessageHeader'
import { SegmentGroupPresentationProvider, useSegmentGroupLayoutManager } from '../SegmentGroupPresentation'

const assistant = { id: 'a1', name: 'Jarvis' } as Assistant
const topic = { id: 't1' } as Topic

function makeMessage(role: Message['role'], overrides?: Partial<Message>): Message {
  return {
    id: 'm1',
    role,
    topicId: 't1',
    createdAt: new Date('2026-01-01').toISOString(),
    updatedAt: new Date('2026-01-01').toISOString(),
    blocks: [],
    status: 'success',
    ...overrides
  } as unknown as Message
}

let store: ReturnType<typeof configureStore>

/**
 * Real store + real group presentation provider: eligibility now joins the
 * segment catalog (store) with the mounted flow's slot-first mapping (manager),
 * so membership is dispatched as real authority rows instead of a mocked
 * lookup — the same composition the header uses in production.
 */
function render(ui: ReactElement) {
  return renderWithoutApp(
    <Provider store={store}>
      <SegmentGroupPresentationProvider>{ui}</SegmentGroupPresentationProvider>
    </Provider>
  )
}

function segmentOf(messageIds: string[]): TopicSegment {
  return {
    id: 'seg-1',
    topicId: 't1',
    name: 'seg-1',
    messageIds: [...messageIds],
    color: 'color-seg-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sortOrder: 0,
    firstMessageId: messageIds[0] ?? null,
    lastMessageId: messageIds[messageIds.length - 1] ?? null,
    messageCount: messageIds.length
  }
}

function mountGroup(messageIds: string[]) {
  store.dispatch(replaceSegmentsForTopic({ topicId: 't1', segments: [segmentOf(messageIds)] }))
}

describe('MessageHeader', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    store = configureStore({ reducer: rootReducer })
    bubbleStyleState.isBubbleStyle = false
  })

  /**
   * Rules the component CSS declares for a given element's own classes: the
   * indent is a generated-class rule (a CSS-variable margin), so the assertion
   * reads the stylesheet exactly like the group-boundary tests do.
   */
  function ownRules(element: HTMLElement): string[] {
    const css = Array.from(document.querySelectorAll('style'))
      .map((node) => node.textContent ?? '')
      .join('\n')
      .replace(/\s+/g, '')
    return (css.match(/[^{}]+\{[^}]*\}/g) ?? []).filter((rule) =>
      Array.from(element.classList).some((name) => rule.includes(`.${name}`))
    )
  }

  /**
   * A mounted slot run for the group: the header-registered host whose first
   * rendered message the pill shares its band with. Registration happens in a
   * child layout effect, so the provider's own commit-time pass measures it
   * before paint — the same ordering as production.
   */
  function SlotRegistrar({ groupId, messageId }: { groupId: string; messageId: string | null }) {
    const manager = useSegmentGroupLayoutManager()
    const ref = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
      if (!manager || !ref.current) return
      return manager.registerRun(groupId, ref.current, { runId: 'run-header', isHeader: true, endsGroup: true })
    }, [manager, groupId])
    return <div ref={ref}>{messageId ? <div data-message-id={messageId} /> : null}</div>
  }

  it('renders ModelAvatar with model/provider when model present (assistant message)', () => {
    const model = { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' } as any
    const message = makeMessage('assistant', { model, modelId: 'gpt-4o' } as any)
    render(<MessageHeader assistant={assistant} model={model} message={message} topic={topic} />)
    const avatar = screen.getByTestId('model-avatar')
    expect(avatar).toBeInTheDocument()
    expect(avatar.getAttribute('data-model-id')).toBe('gpt-4o')
  })

  it('title is name-only when trimmed id != trimmed name (no ID in tooltip)', () => {
    const model = { id: 'gpt-4o-2024-08-06', name: 'GPT-4o', provider: 'openai' } as any
    const message = makeMessage('assistant', { model } as any)
    render(<MessageHeader assistant={assistant} model={model} message={message} topic={topic} />)
    const titleEl = Array.from(document.querySelectorAll('[title]')).find(
      (el) => (el as HTMLElement).getAttribute('title') === 'GPT-4o'
    ) as HTMLElement | null
    expect(titleEl).not.toBeNull()
    expect(titleEl?.getAttribute('title')).toBe('GPT-4o')
    expect(titleEl?.getAttribute('title')).not.toContain('gpt-4o-2024-08-06')
  })

  it('does not duplicate id when trimmed id == trimmed name (name-only)', () => {
    const model = { id: 'gpt-4o', name: 'gpt-4o', provider: 'openai' } as any
    const message = makeMessage('assistant', { model } as any)
    render(<MessageHeader assistant={assistant} model={model} message={message} topic={topic} />)
    const titleEl = Array.from(document.querySelectorAll('[title]')).find((el) =>
      (el as HTMLElement).getAttribute('title')?.includes('gpt-4o')
    ) as HTMLElement | null
    expect(titleEl).not.toBeNull()
    expect(titleEl?.getAttribute('title')).toBe('gpt-4o')
    expect(titleEl?.getAttribute('title')).not.toContain('(')
  })

  it('trims whitespace for comparison: name-only still trims', () => {
    const model = { id: '  gpt-4o  ', name: 'gpt-4o', provider: 'openai' } as any
    const message = makeMessage('assistant', { model } as any)
    render(<MessageHeader assistant={assistant} model={model} message={message} topic={topic} />)
    const titleEl = Array.from(document.querySelectorAll('[title]')).find(
      (el) => (el as HTMLElement).getAttribute('title') === 'gpt-4o'
    )
    expect(titleEl).not.toBeNull()
  })

  it('different after trim still name-only (no ID)', () => {
    const model = { id: ' gpt-4o-1 ', name: ' GPT-4o ', provider: 'openai' } as any
    const message = makeMessage('assistant', { model } as any)
    render(<MessageHeader assistant={assistant} model={model} message={message} topic={topic} />)
    const titleEl = Array.from(document.querySelectorAll('[title]')).find(
      (el) => (el as HTMLElement).getAttribute('title') === 'GPT-4o'
    ) as HTMLElement | null
    expect(titleEl).not.toBeNull()
    expect(titleEl?.getAttribute('title')).not.toContain('gpt-4o-1')
  })

  it('falls back to assistant Avatar when no model (assistant message, non-local)', () => {
    const message = makeMessage('assistant')
    render(<MessageHeader assistant={assistant} message={message} topic={topic} />)
    expect(screen.queryByTestId('model-avatar')).toBeNull()
    expect(document.body.textContent).toContain('J')
  })

  it('missing assistant falls back to message model id initial instead of throwing', () => {
    const message = makeMessage('assistant', { modelId: 'gpt-4o' } as any)
    render(<MessageHeader assistant={undefined} message={message} topic={topic} />)
    expect(screen.queryByTestId('model-avatar')).toBeNull()
    expect(document.body.textContent).toContain('g')
  })

  it('keeps headed-first assistant header unindented (group name lives vertically in the rail margin)', () => {
    mountGroup(['m1'])
    const model = { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' } as any
    const message = makeMessage('assistant', { model } as any)
    const { container } = render(
      <>
        <SlotRegistrar groupId="seg-1" messageId="m1" />
        <MessageHeader assistant={assistant} model={model} message={message} topic={topic} />
      </>
    )
    const header = container.querySelector('.message-header') as HTMLElement
    expect(header).not.toBeNull()
    expect(ownRules(header).some((rule) => rule.includes('var(--seg-head-pill-w'))).toBe(false)
  })
  it('leaves a headed-first USER bubble header untouched (absolute avatar reserves nothing)', () => {
    bubbleStyleState.isBubbleStyle = true
    mountGroup(['m1'])
    const message = makeMessage('user', { id: 'm1' } as any)
    const { container } = render(
      <>
        <SlotRegistrar groupId="seg-1" messageId="m1" />
        <MessageHeader assistant={assistant} message={message} topic={topic} />
      </>
    )
    const header = container.querySelector('.message-header') as HTMLElement
    expect(header.classList.contains('user-bubble-header')).toBe(true)
    expect(ownRules(header).some((rule) => rule.includes('var(--seg-head-pill-w'))).toBe(false)
  })

  it('leaves a non-headed message untouched (no indent, no ellipsis rules)', () => {
    mountGroup(['m1', 'm2'])
    const message = makeMessage('user', { id: 'm2' } as any)
    const { container } = render(
      <>
        <SlotRegistrar groupId="seg-1" messageId="m1" />
        <MessageHeader assistant={assistant} message={message} topic={topic} />
      </>
    )
    const header = container.querySelector('.message-header') as HTMLElement
    expect(ownRules(header).some((rule) => rule.includes('var(--seg-head-pill-w'))).toBe(false)
  })
  it('case-sensitive: "GPT-4o" vs "gpt-4o" still name-only', () => {
    const model = { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' } as any
    const message = makeMessage('assistant', { model } as any)
    render(<MessageHeader assistant={assistant} model={model} message={message} topic={topic} />)
    const titleEl = Array.from(document.querySelectorAll('[title]')).find(
      (el) => (el as HTMLElement).getAttribute('title') === 'GPT-4o'
    )
    expect(titleEl).not.toBeNull()
    expect(titleEl?.getAttribute('title')).not.toContain('gpt-4o')
  })

  it('renders the neutral default avatar for a user message without a custom avatar', () => {
    const previous = mocks.avatar
    mocks.avatar = ''
    try {
      const message = makeMessage('user')
      const { container } = render(<MessageHeader assistant={assistant} message={message} topic={topic} />)
      expect(screen.getByTestId('message-user-default-avatar')).toBeInTheDocument()
      expect(container.querySelector('img')).toBeNull()
    } finally {
      mocks.avatar = previous
    }
  })

  it('renders the neutral default avatar for the bundled default asset (user message)', () => {
    const previous = mocks.avatar
    mocks.avatar = UserAvatar as unknown as string
    try {
      const message = makeMessage('user')
      const { container } = render(<MessageHeader assistant={assistant} message={message} topic={topic} />)
      expect(screen.getByTestId('message-user-default-avatar')).toBeInTheDocument()
      expect(container.querySelector(`img[src="${UserAvatar}"]`)).toBeNull()
    } finally {
      mocks.avatar = previous
    }
  })

  it('keeps a custom user avatar image on the image path', () => {
    const message = makeMessage('user')
    const { container } = render(<MessageHeader assistant={assistant} message={message} topic={topic} />)
    expect(screen.queryByTestId('message-user-default-avatar')).toBeNull()
    expect(container.querySelector('img[src="https://avatar.example/1.png"]')).not.toBeNull()
  })

  it('leaves assistant avatars untouched when the user avatar is the default', () => {
    const previous = mocks.avatar
    mocks.avatar = ''
    try {
      const model = { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' } as any
      const message = makeMessage('assistant', { model } as any)
      render(<MessageHeader assistant={assistant} model={model} message={message} topic={topic} />)
      expect(screen.getByTestId('model-avatar')).toBeInTheDocument()
      expect(screen.queryByTestId('message-user-default-avatar')).toBeNull()
    } finally {
      mocks.avatar = previous
    }
  })

  it('keeps assistant header free of time and tokens (moved to message bottom-right footer)', () => {
    const model = { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' } as any
    const message = makeMessage('assistant', {
      model,
      usage: { total_tokens: 71, prompt_tokens: 31, completion_tokens: 40 }
    } as any)
    const { container } = render(<MessageHeader assistant={assistant} model={model} message={message} topic={topic} />)
    expect(container.querySelector('.message-header-info-wrap')).toBeNull()
    expect(container.querySelector('.message-tokens')).toBeNull()
  })
})
