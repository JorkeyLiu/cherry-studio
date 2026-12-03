/**
 * Batch topic delete/move active-selection rule (component level, real panel).
 *
 * Batch operations remove a SET of topics whose members may change while they
 * run (a partially failed batch keeps some of them). The active selection
 * therefore follows the shared post-removal rule over the topics that
 * actually left the list:
 *  - it only moves when the active topic itself was removed;
 *  - it resolves to the first remaining ordinary topic, never to a pinned one
 *    while an ordinary one remains.
 */
import { fireEvent, render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const testBed = vi.hoisted(() => ({
  softDelete: null as any,
  moveTopic: null as any,
  moveMenuItems: [] as Array<{ onClick?: () => void }>
}))
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => (options?.count === undefined ? key : `${key}:${options.count}`)
  })
}))

vi.mock('antd', async (importOriginal) => {
  const React = await import('react')
  const actual: any = await importOriginal()
  return {
    ...actual,
    Dropdown: (props: any) => {
      testBed.moveMenuItems = props.menu?.items ?? []
      return React.createElement(React.Fragment, null, props.children)
    },
    Tooltip: ({ children }: any) => children
  }
})

vi.mock('@renderer/components/Avatar/AssistantAvatar', () => ({
  default: ({ assistant }: { assistant: { name: string } }) => <span>{assistant.name}</span>
}))

vi.mock('@renderer/hooks/useRuntime', () => ({ modelGenerating: vi.fn(async () => {}) }))

vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  softDeleteOrdinaryTopic: (id: string) => testBed.softDelete(id)
}))

vi.mock('@renderer/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' ')
}))

import type { Assistant, Topic } from '@renderer/types'

import type { TopicManageModeState } from '../TopicManageMode'
import { TopicManagePanel } from '../TopicManageMode'

const topic = (id: string, pinned = false): Topic =>
  ({
    id,
    assistantId: 'assistant-1',
    name: `Topic ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [],
    pinned
  }) as Topic

const targetAssistant = { id: 'assistant-2', name: 'Assistant Two', topics: [] } as unknown as Assistant

const assistantWith = (topics: Topic[]): Assistant =>
  ({ id: 'assistant-1', name: 'Assistant One', topics }) as Assistant

function renderPanel(options: { assistant: Assistant; activeTopic: Topic; selectedIds: string[] }) {
  const manageState: TopicManageModeState = {
    isManageMode: true,
    selectedIds: new Set(options.selectedIds),
    searchText: '',
    enterManageMode: vi.fn(),
    exitManageMode: vi.fn(),
    toggleSelectTopic: vi.fn(),
    setSelectedIds: vi.fn(),
    setSearchText: vi.fn()
  }
  const setActiveTopic = vi.fn()
  const updateTopics = vi.fn()
  render(
    <TopicManagePanel
      assistant={options.assistant}
      assistants={[options.assistant, targetAssistant]}
      activeTopic={options.activeTopic}
      setActiveTopic={setActiveTopic}
      updateTopics={updateTopics}
      moveTopic={(t: Topic, a: Assistant) => testBed.moveTopic(t, a)}
      manageState={manageState}
      filteredTopics={options.assistant.topics}
    />
  )
  return { setActiveTopic, updateTopics }
}

/** The toolbar's destructive (danger) button owns the trash icon. */
function clickBatchDelete() {
  const toolbar = document.querySelector('[data-testid="topic-manage-toolbar"]')
  if (!toolbar) throw new Error('manage toolbar not rendered')
  const icon = toolbar.querySelector('svg.lucide-trash-2')
  const button = icon?.closest('button')
  if (!button) throw new Error('batch delete button not found')
  fireEvent.click(button)
}

async function chooseBatchMoveTarget(): Promise<void> {
  const item = testBed.moveMenuItems[0]
  if (!item?.onClick) throw new Error('batch move menu item not rendered')
  item.onClick()
}

beforeEach(() => {
  vi.clearAllMocks()
  testBed.moveMenuItems = []
  testBed.softDelete = vi.fn(async () => {})
  testBed.moveTopic = vi.fn(async () => {})
  ;(window as any).modal = { confirm: vi.fn(async () => true) }
  ;(window as any).toast = { success: vi.fn(), warning: vi.fn(), error: vi.fn() }
})

describe('batch delete active selection', () => {
  it('removing the active ordinary selects the first remaining ordinary, not the leading pinned topic', async () => {
    const pinned = topic('t-pin', true)
    const assistant = assistantWith([pinned, topic('t-o1'), topic('t-o2')])
    const { setActiveTopic } = renderPanel({ assistant, activeTopic: assistant.topics[1], selectedIds: ['t-o1'] })

    clickBatchDelete()

    await vi.waitFor(() => expect(setActiveTopic).toHaveBeenCalledTimes(1))
    expect(setActiveTopic).toHaveBeenCalledWith(assistant.topics[2])
    expect(setActiveTopic).not.toHaveBeenCalledWith(pinned)
  })

  it('partial failure keeps the failed topic as a candidate for the new selection', async () => {
    const pinned = topic('t-pin', true)
    const assistant = assistantWith([pinned, topic('t-o1'), topic('t-o2'), topic('t-o3')])
    testBed.softDelete = vi.fn(async (id: string) => {
      if (id === 't-o3') throw new Error('SQLITE_FAILURE')
    })
    // o1 (active) is deleted, o3 fails and stays in the list.
    const { setActiveTopic } = renderPanel({
      assistant,
      activeTopic: assistant.topics[1],
      selectedIds: ['t-o1', 't-o3']
    })

    clickBatchDelete()

    await vi.waitFor(() => expect(setActiveTopic).toHaveBeenCalledTimes(1))
    expect(setActiveTopic).toHaveBeenCalledWith(assistant.topics[2])
    expect(setActiveTopic).not.toHaveBeenCalledWith(pinned)
  })

  it('deleting non-active topics keeps the selection', async () => {
    const pinned = topic('t-pin', true)
    const assistant = assistantWith([pinned, topic('t-o1'), topic('t-o2')])
    const { setActiveTopic } = renderPanel({ assistant, activeTopic: pinned, selectedIds: ['t-o1', 't-o2'] })

    clickBatchDelete()

    await vi.waitFor(() => expect(testBed.softDelete).toHaveBeenCalledTimes(2))
    expect(setActiveTopic).not.toHaveBeenCalled()
  })
})

describe('batch move active selection', () => {
  it('moving the active ordinary selects the first remaining ordinary, not the leading pinned topic', async () => {
    const pinned = topic('t-pin', true)
    const assistant = assistantWith([pinned, topic('t-o1'), topic('t-o2')])
    const { setActiveTopic } = renderPanel({ assistant, activeTopic: assistant.topics[1], selectedIds: ['t-o1'] })

    await chooseBatchMoveTarget()

    await vi.waitFor(() => expect(setActiveTopic).toHaveBeenCalledTimes(1))
    expect(setActiveTopic).toHaveBeenCalledWith(assistant.topics[2])
    expect(setActiveTopic).not.toHaveBeenCalledWith(pinned)
  })

  it('partial move failure keeps the unmoved topic as a candidate', async () => {
    const pinned = topic('t-pin', true)
    const assistant = assistantWith([pinned, topic('t-o1'), topic('t-o2'), topic('t-o3')])
    testBed.moveTopic = vi.fn(async (moved: Topic) => {
      if (moved.id === 't-o3') throw new Error('MOVE_FAILED')
    })
    const { setActiveTopic } = renderPanel({
      assistant,
      activeTopic: assistant.topics[1],
      selectedIds: ['t-o1', 't-o3']
    })

    await chooseBatchMoveTarget()

    await vi.waitFor(() => expect(setActiveTopic).toHaveBeenCalledTimes(1))
    expect(setActiveTopic).toHaveBeenCalledWith(assistant.topics[2])
    expect(setActiveTopic).not.toHaveBeenCalledWith(pinned)
  })

  it('moving non-active topics keeps the selection', async () => {
    const pinned = topic('t-pin', true)
    const assistant = assistantWith([pinned, topic('t-o1'), topic('t-o2')])
    const { setActiveTopic } = renderPanel({ assistant, activeTopic: pinned, selectedIds: ['t-o2'] })

    await chooseBatchMoveTarget()

    await vi.waitFor(() => expect(testBed.moveTopic).toHaveBeenCalledTimes(1))
    expect(setActiveTopic).not.toHaveBeenCalled()
  })
})
