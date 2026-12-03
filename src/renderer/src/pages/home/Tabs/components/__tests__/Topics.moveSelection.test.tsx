/**
 * Single topic move active-selection rule (component level, real Topics
 * component with heavy IO children mocked).
 *
 * Moving a topic out of the assistant changes the active selection only when
 * the moved topic IS the active one; the survivors then resolve through the
 * shared post-removal rule (first remaining ordinary topic, never a pinned one
 * while an ordinary one remains).
 */
import { fireEvent, render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const testBed = vi.hoisted(() => ({
  topics: [] as any[],
  assistant: null as any,
  assistants: [] as any[],
  menuItems: [] as any[],
  setActiveTopic: null as any,
  moveTopic: null as any
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('react-redux', () => {
  const fakeState = {
    runtime: { chat: { renamingTopics: [], newlyRenamedTopics: [] } },
    messages: { loadingByTopic: {}, fulfilledByTopic: {} },
    settings: { exportMenuOptions: {} },
    assistants: { assistants: [] }
  }
  return {
    useSelector: (selector: (state: typeof fakeState) => unknown) => selector(fakeState),
    useDispatch: () => vi.fn()
  }
})

vi.mock('antd', async (importOriginal) => {
  const React = await import('react')
  const actual: any = await importOriginal()
  return {
    ...actual,
    Dropdown: (props: any) => {
      testBed.menuItems = props.menu?.items ?? []
      return React.createElement(React.Fragment, null, props.children)
    },
    Tooltip: ({ children }: any) => children
  }
})

vi.mock('@renderer/components/AddButton', async () => {
  const React = await import('react')
  return {
    default: ({ children, onClick }: any) =>
      React.createElement('button', { 'data-testid': 'mock-add-btn', onClick }, children)
  }
})

vi.mock('@renderer/components/Avatar/AssistantAvatar', async () => {
  const React = await import('react')
  return { default: ({ assistant }: any) => React.createElement('span', null, assistant?.name ?? '') }
})

vi.mock('@renderer/components/DraggableList', async () => {
  const React = await import('react')
  return {
    DraggableVirtualList: (props: any) =>
      React.createElement(
        'div',
        { 'data-testid': 'mock-topics-list' },
        ...(props.list ?? []).map((item: any, index: number) =>
          React.createElement('div', { key: item.id, 'data-testid': 'mock-topic-row' }, props.children(item, index))
        )
      )
  }
})

vi.mock('../TopicManageMode', async (importOriginal) => {
  const actual: any = await importOriginal()
  return { ...actual, TopicManagePanel: () => null }
})
vi.mock('../TopicTrashPanel', () => ({ TopicTrashPanel: () => null }))
vi.mock('../topicDeletionFlow', () => ({ deleteTopicFlow: vi.fn() }))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({
    assistant: testBed.assistant,
    addTopic: vi.fn(),
    removeTopic: vi.fn(),
    moveTopic: testBed.moveTopic,
    updateTopic: vi.fn(),
    updateTopics: vi.fn(),
    updateAssistant: vi.fn()
  }),
  useAssistants: () => ({ assistants: testBed.assistants })
}))

vi.mock('@renderer/hooks/useInPlaceEdit', () => ({
  useInPlaceEdit: () => ({ startEdit: vi.fn(), isEditing: false, inputProps: {} })
}))
vi.mock('@renderer/hooks/useRuntime', () => ({ modelGenerating: vi.fn(async () => {}) }))
vi.mock('@renderer/hooks/useTopic', () => ({ finishTopicRenaming: vi.fn(), startTopicRenaming: vi.fn() }))
vi.mock('@renderer/services/ApiService', () => ({ fetchMessagesSummary: vi.fn() }))
vi.mock('@renderer/services/AssistantService', () => ({
  getDefaultTopic: (assistantId: string) => ({ id: 'new-topic', assistantId, name: 'New Topic' })
}))
vi.mock('@renderer/services/db', () => ({
  dbService: { fetchTopicNamingContext: vi.fn(), updateTopicMetadata: vi.fn() }
}))
vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  emptyOrdinaryTrash: vi.fn(),
  ensureOrdinaryTopicOwnership: vi.fn(),
  hardDeleteOrdinaryTopic: vi.fn(),
  purgeExpiredOrdinaryTopics: vi.fn(async () => {}),
  restoreOrdinaryTopic: vi.fn()
}))
vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: { ADD_NEW_TOPIC: 'ADD_NEW_TOPIC', EXPORT_TOPIC_IMAGE: 'EXPORT_TOPIC_IMAGE' },
  EventEmitter: { emit: vi.fn() }
}))
vi.mock('@renderer/services/topicDataJson', () => ({
  exportTopicDataToFile: vi.fn(),
  importTopicDataFromFile: vi.fn()
}))
vi.mock('@renderer/services/topicMessageTimes', () => ({
  enableUpdateTimeOrder: vi.fn(async () => true),
  resetTopicMessageTimes: vi.fn()
}))
vi.mock('@renderer/store', () => ({
  default: { getState: () => ({ assistants: { assistants: [] } }), dispatch: vi.fn(), subscribe: vi.fn() }
}))
vi.mock('@renderer/store/assistants', () => ({
  updateTopic: (payload: unknown) => ({ type: 'assistants/updateTopic', payload })
}))
vi.mock('@renderer/store/newMessage', () => ({
  newMessagesActions: { setTopicFulfilled: (payload: unknown) => ({ type: 'messages/setTopicFulfilled', payload }) }
}))
vi.mock('@renderer/utils', () => ({
  classNames: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
  removeSpecialCharactersForFileName: (name: string) => name
}))
vi.mock('@renderer/utils/export', () => ({
  exportTopicAsMarkdown: vi.fn(),
  topicToMarkdown: vi.fn()
}))
vi.mock('@renderer/utils/messageUtils/snapshotBlocks', () => ({ createSnapshotBlockMap: vi.fn(() => new Map()) }))
vi.mock('@renderer/components/Popups/PromptPopup', () => ({ default: { show: vi.fn() } }))
vi.mock('@renderer/components/Popups/SaveToKnowledgePopup', () => ({ default: { showForTopic: vi.fn() } }))

import { Topics } from '../Topics'

function makeTopic(id: string, pinned = false) {
  return {
    id,
    assistantId: 'a1',
    name: `Topic ${id}`,
    prompt: '',
    pinned,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: []
  }
}

const TARGET = { id: 'a2', name: 'Assistant Two', topics: [] }

/** Pinned topic first, then two ordinary topics; `active` selects the current row. */
function renderTopics(activeTopicId: string) {
  testBed.topics = [makeTopic('t-pin', true), makeTopic('t-alpha'), makeTopic('t-beta')]
  testBed.assistant = { id: 'a1', name: 'Assistant One', topics: testBed.topics }
  testBed.assistants = [testBed.assistant, TARGET]
  testBed.menuItems = []
  testBed.setActiveTopic = vi.fn()
  testBed.moveTopic = vi.fn(async () => {})
  const activeTopic = testBed.topics.find((topic: any) => topic.id === activeTopicId)
  render(<Topics assistant={testBed.assistant} activeTopic={activeTopic} setActiveTopic={testBed.setActiveTopic} />)
}

/** The topic context menu is built for the right-clicked topic only. */
function openTopicMenu(topicId: string) {
  const row = document.querySelector(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
  if (!row) throw new Error(`topic row ${topicId} not rendered`)
  fireEvent.contextMenu(row)
}

function moveTargetItem() {
  const parent = testBed.menuItems.find((entry) => entry?.key === 'move')
  if (!parent) throw new Error('move submenu not rendered')
  const item = parent.children?.[0]
  if (!item?.onClick) throw new Error('move target item not rendered')
  return item
}

describe('single topic move active selection', () => {
  it('moving the active last ordinary selects the first remaining ordinary, not the leading pinned topic', async () => {
    renderTopics('t-beta')
    openTopicMenu('t-beta')

    await waitFor(() => expect(moveTargetItem()).toBeTruthy())
    moveTargetItem().onClick()

    await waitFor(() => expect(testBed.moveTopic).toHaveBeenCalledTimes(1))
    expect(testBed.moveTopic.mock.calls[0][0].id).toBe('t-beta')
    expect(testBed.moveTopic.mock.calls[0][1]).toBe(TARGET)
    expect(testBed.setActiveTopic).toHaveBeenCalledTimes(1)
    expect(testBed.setActiveTopic.mock.calls[0][0].id).toBe('t-alpha')
    expect(testBed.setActiveTopic).not.toHaveBeenCalledWith(testBed.topics[0])
  })

  it('moving a non-active topic keeps the current selection', async () => {
    renderTopics('t-beta')
    openTopicMenu('t-alpha')

    await waitFor(() => expect(moveTargetItem()).toBeTruthy())
    moveTargetItem().onClick()

    await waitFor(() => expect(testBed.moveTopic).toHaveBeenCalledTimes(1))
    expect(testBed.moveTopic.mock.calls[0][0].id).toBe('t-alpha')
    expect(testBed.setActiveTopic).not.toHaveBeenCalled()
  })
})
