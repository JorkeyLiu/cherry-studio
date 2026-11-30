/**
 * Per-header headed-first eligibility — real assembly render counts.
 *
 * Mounts the REAL store, the REAL `SegmentGroupPresentationProvider` (its
 * single layout manager) and the REAL `MessageHeader` for six messages, and
 * counts each header's actual renders through the mocked `ModelAvatar` (one
 * per assistant header render). The header memo stays real, so a parent
 * re-render with identical props bails out and only eligibility-driven renders
 * are counted.
 *
 * The claim under test: one eligibility boolean per message is published from
 * the two sources it joins (segment membership in the store + the manager's
 * slot-first mapping), so
 * - an ordinary tail append (which rewrites `messages.messageIdsByTopic`, the
 *   exact update that used to re-render every header) re-renders NO header,
 * - a membership/head/route change re-renders EXACTLY the headers whose answer
 *   flips (not every member of the group, and not every header of the topic),
 *   and a change that leaves the answer identical (display-field churn, a
 *   value-identical catalog republication) re-renders none.
 */
import { configureStore } from '@reduxjs/toolkit'
import { act, render } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { useLayoutEffect, useRef } from 'react'
import { Provider } from 'react-redux'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  avatar: 'https://avatar.example/1.png',
  /** ModelAvatar call count per model id (= per message id): header renders. */
  avatarRenders: {} as Record<string, number>
}))

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ model }: { model?: { id?: string; name?: string } }) => {
    const id = model?.id ?? ''
    mocks.avatarRenders[id] = (mocks.avatarRenders[id] ?? 0) + 1
    return <div data-testid="model-avatar" data-model-id={id} />
  }
}))

vi.mock('@renderer/components/Avatar/EmojiAvatar', () => ({
  default: ({ children }: { children: ReactNode }) => <div data-testid="emoji-avatar">{children}</div>
}))

vi.mock('@renderer/components/Layout', () => ({
  HStack: ({ children }: { children: ReactNode }) => <div>{children}</div>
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

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({ userName: 'TestUser' }),
  useMessageStyle: () => ({ isBubbleStyle: false })
}))

vi.mock('@renderer/services/MessagesService', () => ({
  getMessageModelId: (m: { id?: string; model?: { id?: string }; modelId?: string }) => m?.model?.id ?? m?.modelId ?? ''
}))

vi.mock('@renderer/services/ModelService', () => ({
  getModelName: (model?: { name?: string; id?: string }) => model?.name ?? model?.id ?? ''
}))

vi.mock('@renderer/utils', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    firstLetter: (s: string) => s?.charAt(0) ?? '',
    isEmoji: () => false,
    removeLeadingEmoji: (s: string) => s
  }
})

vi.mock('react-i18next', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k })
  }
})

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), silly: vi.fn() }) }
}))

vi.mock('@renderer/services/db', () => ({
  dbService: {
    upsertSegment: vi.fn(),
    updateSegmentMetadata: vi.fn(),
    replaceSegmentMembership: vi.fn(),
    deleteSegment: vi.fn(),
    listSegments: vi.fn()
  }
}))

vi.mock('@renderer/utils/topicSegmentColor', () => ({
  getSegmentColor: (id: string) => `color-${id}`
}))

import { rootReducer } from '@renderer/store'
import { newMessagesActions } from '@renderer/store/newMessage'
import { removeSegment, replaceSegmentsForTopic, updateSegment } from '@renderer/store/topicSegment'
import type { Assistant, Model, Topic } from '@renderer/types'
import type { Message } from '@renderer/types/newMessage'
import type { TopicSegment } from '@renderer/types/topicSegment'

import MessageHeader from '../MessageHeader'
import { SegmentGroupPresentationProvider, useSegmentGroupLayoutManager } from '../SegmentGroupPresentation'

const TOPIC_ID = 't1'
const GROUP_ID = 'seg-h'
const IDS = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'] as const

const topic = { id: TOPIC_ID } as Topic
const assistant = { id: 'a1', name: 'Jarvis' } as Assistant

const modelOf = (id: string): Model => ({ id, name: id, provider: 'openai' }) as Model

/** Stable per-id props: a Harness re-render must never re-render a header by itself. */
const MESSAGES: Record<string, Message> = Object.fromEntries(
  IDS.map((id) => [
    id,
    {
      id,
      role: 'assistant',
      topicId: TOPIC_ID,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      blocks: [],
      status: 'success',
      model: modelOf(id),
      modelId: id
    } as unknown as Message
  ])
)
const MODELS: Record<string, Model> = Object.fromEntries(IDS.map((id) => [id, modelOf(id)]))
const TAIL_MESSAGE = {
  id: 'm7',
  role: 'assistant',
  topicId: TOPIC_ID,
  createdAt: '2026-01-02T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  blocks: [],
  status: 'success',
  model: modelOf('m7'),
  modelId: 'm7'
} as unknown as Message

function segmentOf(messageIds: string[]): TopicSegment {
  return {
    id: GROUP_ID,
    topicId: TOPIC_ID,
    name: GROUP_ID,
    messageIds: [...messageIds],
    color: `color-${GROUP_ID}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sortOrder: 0,
    firstMessageId: messageIds[0] ?? null,
    lastMessageId: messageIds[messageIds.length - 1] ?? null,
    messageCount: messageIds.length
  }
}

function makeStore() {
  return configureStore({ reducer: rootReducer })
}

/** Seed the loaded window with the six mounted rows, in load order. */
function seedLoadedWindow(store: ReturnType<typeof makeStore>) {
  store.dispatch(
    newMessagesActions.applyAppendAcknowledgments({
      topicId: TOPIC_ID,
      route: null,
      entries: IDS.map((id) => ({
        message: MESSAGES[id],
        createdMessageIds: [id],
        mutableMessageIds: [id]
      }))
    })
  )
}

/**
 * The group's header-registered slot run, mounted as a child layout effect so
 * the provider's own commit-time pass measures it before paint — the same
 * ordering as production. `messageId: null` is a collapsed browse block (the
 * run is registered but renders no message row).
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

/**
 * `slotFirst` is the run's DOM-first rendered message: `undefined` = no
 * header-registered run mounted at all, `null` = collapsed (no rendered
 * message), a id = that message heads the group.
 */
function Harness({ slotFirst }: { slotFirst: string | null | undefined }) {
  return (
    <SegmentGroupPresentationProvider>
      {slotFirst !== undefined ? <SlotRegistrar groupId={GROUP_ID} messageId={slotFirst} /> : null}
      {IDS.map((id) => (
        <div key={id} data-msg={id}>
          <MessageHeader assistant={assistant} model={MODELS[id]} message={MESSAGES[id]} topic={topic} />
        </div>
      ))}
    </SegmentGroupPresentationProvider>
  )
}

function renderStack(store: ReturnType<typeof makeStore>, slotFirst: string | null | undefined) {
  return render(
    <Provider store={store}>
      <Harness slotFirst={slotFirst} />
    </Provider>
  )
}

function stackElement(store: ReturnType<typeof makeStore>, slotFirst: string | null | undefined): ReactElement {
  return (
    <Provider store={store}>
      <Harness slotFirst={slotFirst} />
    </Provider>
  )
}

function rendersOf(id: string): number {
  return mocks.avatarRenders[id] ?? 0
}

function renderCounts(): Record<string, number> {
  return IDS.reduce<Record<string, number>>((counts, id) => {
    counts[id] = rendersOf(id)
    return counts
  }, {})
}

/** Zero the running counts so a test measures propagation after a settled mount. */
function resetRenders() {
  for (const id of Object.keys(mocks.avatarRenders)) mocks.avatarRenders[id] = 0
}

/** Rules the component CSS declares for the header's own generated classes. */
function ownRules(element: HTMLElement): string[] {
  const css = Array.from(document.querySelectorAll('style'))
    .map((node) => node.textContent ?? '')
    .join('\n')
    .replace(/\s+/g, '')
  return (css.match(/[^{}]+\{[^}]*\}/g) ?? []).filter((rule) =>
    Array.from(element.classList).some((name) => rule.includes(`.${name}`))
  )
}

function headedHeaderIds(): string[] {
  return IDS.filter((id) => {
    const header = document.querySelector(`[data-msg="${id}"] .message-header`) as HTMLElement | null
    return !!header && ownRules(header).some((rule) => rule.includes('var(--seg-head-pill-w'))
  })
}

describe('MessageHeader headed-first eligibility fanout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    for (const id of Object.keys(mocks.avatarRenders)) delete mocks.avatarRenders[id]
  })

  it('ordinary tail append re-renders no mounted header and keeps the heading', () => {
    const store = makeStore()
    seedLoadedWindow(store)
    store.dispatch(replaceSegmentsForTopic({ topicId: TOPIC_ID, segments: [segmentOf(['m1', 'm2'])] }))
    renderStack(store, 'm1')

    // Mount settles with one catch-up commit for the head only: the run registers
    // in a parent layout effect, after the header's first commit. Everything else
    // commits once, and a later parent re-render must not touch them.
    expect(renderCounts()).toEqual({ m1: 2, m2: 1, m3: 1, m4: 1, m5: 1, m6: 1 })
    expect(headedHeaderIds()).toEqual(['m1'])
    resetRenders()

    const idsBeforeAppend = store.getState().messages.messageIdsByTopic[TOPIC_ID]
    expect(idsBeforeAppend).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])

    act(() => {
      store.dispatch(
        newMessagesActions.applyAppendAcknowledgment({
          topicId: TOPIC_ID,
          route: null,
          message: TAIL_MESSAGE,
          createdMessageIds: ['m7'],
          mutableMessageIds: ['m7']
        })
      )
    })

    // The append really happened, with the new-array identity that used to fan out.
    expect(store.getState().messages.messageIdsByTopic[TOPIC_ID]).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'])
    expect(store.getState().messages.messageIdsByTopic[TOPIC_ID]).not.toBe(idsBeforeAppend)

    expect(renderCounts()).toEqual({ m1: 0, m2: 0, m3: 0, m4: 0, m5: 0, m6: 0 })
    expect(headedHeaderIds()).toEqual(['m1'])
  })

  it('a group created while its slot run is unmounted re-renders nobody; mounting the head re-renders exactly it', () => {
    const store = makeStore()
    seedLoadedWindow(store)
    const { rerender } = renderStack(store, undefined)

    expect(renderCounts()).toEqual({ m1: 1, m2: 1, m3: 1, m4: 1, m5: 1, m6: 1 })
    expect(headedHeaderIds()).toEqual([])
    resetRenders()

    act(() => {
      store.dispatch(replaceSegmentsForTopic({ topicId: TOPIC_ID, segments: [segmentOf(['m3', 'm4'])] }))
    })
    // Membership became true for m3/m4, but neither is the slot run's first
    // rendered message yet: the answer did not flip, so nothing re-renders.
    expect(renderCounts()).toEqual({ m1: 0, m2: 0, m3: 0, m4: 0, m5: 0, m6: 0 })
    expect(headedHeaderIds()).toEqual([])

    rerender(stackElement(store, 'm3'))
    expect(renderCounts()).toEqual({ m1: 0, m2: 0, m3: 1, m4: 0, m5: 0, m6: 0 })
    expect(headedHeaderIds()).toEqual(['m3'])
  })

  it('a head identity change flips exactly the two headers involved', () => {
    const store = makeStore()
    seedLoadedWindow(store)
    store.dispatch(replaceSegmentsForTopic({ topicId: TOPIC_ID, segments: [segmentOf(['m1', 'm3'])] }))
    const { rerender } = renderStack(store, 'm1')

    expect(headedHeaderIds()).toEqual(['m1'])
    resetRenders()

    rerender(stackElement(store, 'm3'))

    expect(headedHeaderIds()).toEqual(['m3'])
    expect(renderCounts()).toEqual({ m1: 1, m2: 0, m3: 1, m4: 0, m5: 0, m6: 0 })
  })

  it('display-field churn and a value-identical catalog republication propagate to nobody', () => {
    const store = makeStore()
    seedLoadedWindow(store)
    store.dispatch(replaceSegmentsForTopic({ topicId: TOPIC_ID, segments: [segmentOf(['m1', 'm2'])] }))
    renderStack(store, 'm1')
    expect(headedHeaderIds()).toEqual(['m1'])
    resetRenders()

    act(() => {
      store.dispatch(updateSegment({ id: GROUP_ID, changes: { name: 'renamed', color: 'other' } }))
    })
    expect(renderCounts()).toEqual({ m1: 0, m2: 0, m3: 0, m4: 0, m5: 0, m6: 0 })
    expect(headedHeaderIds()).toEqual(['m1'])

    act(() => {
      store.dispatch(
        replaceSegmentsForTopic({
          topicId: TOPIC_ID,
          segments: [{ ...segmentOf(['m1', 'm2']), name: 'renamed', color: 'other' }]
        })
      )
    })
    expect(renderCounts()).toEqual({ m1: 0, m2: 0, m3: 0, m4: 0, m5: 0, m6: 0 })
    expect(headedHeaderIds()).toEqual(['m1'])
  })

  it('membership replacement and removal update only the header whose answer changed', () => {
    const store = makeStore()
    seedLoadedWindow(store)
    store.dispatch(replaceSegmentsForTopic({ topicId: TOPIC_ID, segments: [segmentOf(['m1', 'm2'])] }))
    const { rerender } = renderStack(store, 'm1')
    expect(headedHeaderIds()).toEqual(['m1'])
    resetRenders()

    // m1 leaves the group while the slot run still starts at m1: its membership
    // fails closed, so the heading moves away — and only m1 re-renders.
    act(() => {
      store.dispatch(replaceSegmentsForTopic({ topicId: TOPIC_ID, segments: [segmentOf(['m2', 'm4'])] }))
    })
    expect(headedHeaderIds()).toEqual([])
    expect(renderCounts()).toEqual({ m1: 1, m2: 0, m3: 0, m4: 0, m5: 0, m6: 0 })

    // The head resolves on m2 next (route rebase / head first-member change).
    rerender(stackElement(store, 'm2'))
    expect(headedHeaderIds()).toEqual(['m2'])
    expect(renderCounts()).toEqual({ m1: 1, m2: 1, m3: 0, m4: 0, m5: 0, m6: 0 })

    // Dissolving the group fails closed again for exactly the headed message.
    act(() => {
      store.dispatch(removeSegment(GROUP_ID))
    })
    expect(headedHeaderIds()).toEqual([])
    expect(renderCounts()).toEqual({ m1: 1, m2: 2, m3: 0, m4: 0, m5: 0, m6: 0 })
  })

  it('a collapsed browse block heads nobody; expanding heads exactly the first rendered message', () => {
    const store = makeStore()
    seedLoadedWindow(store)
    store.dispatch(replaceSegmentsForTopic({ topicId: TOPIC_ID, segments: [segmentOf(['m1', 'm2'])] }))
    const { rerender } = renderStack(store, null)

    expect(renderCounts()).toEqual({ m1: 1, m2: 1, m3: 1, m4: 1, m5: 1, m6: 1 })
    expect(headedHeaderIds()).toEqual([])
    resetRenders()

    rerender(stackElement(store, 'm2'))
    expect(headedHeaderIds()).toEqual(['m2'])
    expect(renderCounts()).toEqual({ m1: 0, m2: 1, m3: 0, m4: 0, m5: 0, m6: 0 })
  })
})
