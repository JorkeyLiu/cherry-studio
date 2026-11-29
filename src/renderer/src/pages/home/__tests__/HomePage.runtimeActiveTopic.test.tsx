/**
 * HomePage owns selection with no runtime `activeTopic` mirror.
 *
 * The selected topic is owned here (`useActiveTopic` + local `setActiveTopic`)
 * and handed to Chat/Tools as plain props: no `runtime/setActiveTopic` action
 * exists, and `state.runtime.chat` carries no `activeTopic` field at all.
 * - initial mount selects the default topic with zero selection-sync actions;
 * - a topic switch hands the new topic to Chat exactly once;
 * - a lagging consumer holding a stale topic object cannot change the
 *   selection (consumers never publish selection);
 * - a same-id metadata update flows the latest object while the id stays;
 * - the navbar `Tools` id gate reads the passed topic id, not a mirror.
 *
 * Heavy HomePage children (Chat/Navbar/Tabs/viewport providers) are stubbed
 * like the existing Chat suites; the owner state, its transition callbacks,
 * the real `useActiveTopic`, the real `useChatContext` probes and the real
 * `Tools` gate all run for real against a real store.
 */
import { act, render, screen } from '@testing-library/react'
import type * as ReactModule from 'react'
import { Provider } from 'react-redux'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  assistant: {
    id: 'assistant-1',
    name: 'Assistant',
    topics: [
      { id: 'topic-A', name: 'Topic A' },
      { id: 'topic-B', name: 'Topic B' }
    ]
  } as any,
  chatProps: null as any,
  freezeDisplayed: vi.fn()
}))

vi.mock('motion/react', () => {
  const MotionDiv = ({ children, ...rest }: { children?: ReactModule.ReactNode }) => <div {...rest}>{children}</div>
  return {
    // `motion.create` (used by Spinner) is an identity wrapper here: the
    // suite never asserts spinner animation, only that mounting works.
    motion: { div: MotionDiv, create: (component: unknown) => component },
    AnimatePresence: ({ children }: { children?: ReactModule.ReactNode }) => <>{children}</>
  }
})

vi.mock('@renderer/i18n', () => ({
  default: { t: (key: string) => key }
}))

vi.mock('@renderer/services/db', () => ({ dbService: { fetchTopicNamingContext: vi.fn() } }))
vi.mock('@renderer/services/db/topicMetadataPersist', () => ({ persistAutomaticTopicName: vi.fn() }))
vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  consumeFileCleanupResult: vi.fn(),
  ensureOrdinaryTopicOwnership: vi.fn(async () => {})
}))
vi.mock('@renderer/services/ApiService', () => ({
  fetchMessagesSummary: vi.fn()
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistants: () => ({ assistants: [hoisted.assistant] }),
  useAssistant: () => ({ assistant: hoisted.assistant })
}))

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({ showAssistants: false, showTopics: false, messageNavigation: false }),
  getStoreSetting: () => false
}))

vi.mock('@renderer/hooks/useStore', () => ({
  useShowAssistants: () => ({ showAssistants: false, setShowAssistants: vi.fn() }),
  useShowTopics: () => ({ showTopics: false, toggleShowTopics: vi.fn() }),
  // Merged HomePage reads the workspace sidebar slot; the collapsed sidebar
  // is irrelevant to the selection-ownership claim, so it stays hidden.
  useWorkspaceSidebar: () => ({ visible: false, width: 0, toggleVisible: vi.fn() })
}))

// Merged HomePage calls useFullscreen; the window state is irrelevant to the
// selection-ownership claim, so it stays non-fullscreen (house pattern from
// the Chat suites).
vi.mock('@renderer/hooks/useFullscreen', () => ({
  useFullscreen: () => false
}))

vi.mock('@renderer/hooks/useShortcuts', () => ({
  useShortcut: vi.fn()
}))

vi.mock('../Messages/routeViewportContext', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    RouteViewportProvider: ({ children }: { children: ReactModule.ReactNode }) => <>{children}</>,
    useRouteViewportCommands: () => ({ freezeDisplayed: hoisted.freezeDisplayed })
  }
})

vi.mock('../Messages/pairedReadingMinContext', () => ({
  PairedReadingMinProvider: ({ children }: { children: ReactModule.ReactNode }) => <>{children}</>,
  usePairedReadingMin: () => ({ pairedMinPair: 0, windowWidth: 1024 })
}))

vi.mock('../Chat', () => ({
  default: (props: any) => {
    hoisted.chatProps = props
    return <div data-testid="chat-stub" />
  }
}))

vi.mock('../Navbar', () => ({
  default: () => null
}))

vi.mock('../Tabs', () => ({
  default: () => null
}))

vi.mock('@renderer/components/EditModeToggle', () => ({
  default: () => <div data-testid="edit-mode-toggle" />
}))

vi.mock('@renderer/pages/home/components/ChatNavBar/Tools/SettingsButton', () => ({
  default: () => <div data-testid="settings-button" />
}))

vi.mock('@renderer/components/Layout', () => ({
  HStack: ({ children }: { children?: ReactModule.ReactNode }) => <div>{children}</div>
}))

import { configureStore } from '@reduxjs/toolkit'
import { useChatContext } from '@renderer/hooks/useChatContext'
import { rootReducer } from '@renderer/store'
import { MemoryRouter } from 'react-router-dom'

import Tools from '../components/ChatNavBar/Tools'
import HomePage from '../HomePage'

type Any = any

// The removed mirror's action type: no dispatch of it may ever be observed.
const RUNTIME_SYNC_TYPE = 'runtime/setActiveTopic'

const makeStore = () =>
  configureStore({
    reducer: rootReducer,
    middleware: (getDefaultMiddleware) => getDefaultMiddleware({ serializableCheck: false })
  })

function mountOwner(store: Any) {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Provider store={store}>
        <HomePage />
      </Provider>
    </MemoryRouter>
  )
}

function syncCalls(dispatchSpy: Any) {
  return dispatchSpy.mock.calls.filter((call: Any[]) => call[0]?.type === RUNTIME_SYNC_TYPE)
}

function hasRuntimeMirror(store: Any) {
  return 'activeTopic' in store.getState().runtime.chat
}

function StaleProbe({ topic }: { topic: Any }) {
  // Real consumer hook holding a stale (lagging) topic reference.
  useChatContext(topic)
  return null
}

beforeEach(() => {
  hoisted.chatProps = null
  hoisted.freezeDisplayed.mockClear()
  hoisted.assistant = {
    id: 'assistant-1',
    name: 'Assistant',
    topics: [
      { id: 'topic-A', name: 'Topic A' },
      { id: 'topic-B', name: 'Topic B' }
    ]
  } as any
  ;(window as Any).api = {
    window: { setMinimumSize: vi.fn(), resetMinimumSize: vi.fn() }
  }
})

describe('HomePage selection single owner (no runtime mirror)', () => {
  it('initial mount selects the default topic with zero selection-sync actions and no mirror field', () => {
    const store = makeStore()
    const dispatchSpy = vi.spyOn(store, 'dispatch')

    mountOwner(store)

    expect(syncCalls(dispatchSpy)).toHaveLength(0)
    expect(hasRuntimeMirror(store)).toBe(false)
    expect(hoisted.chatProps.activeTopic?.id).toBe('topic-A')
  })

  it('a topic switch hands the new topic to Chat and lagging consumers cannot change it', () => {
    const store = makeStore()
    const dispatchSpy = vi.spyOn(store, 'dispatch')
    const { rerender } = mountOwner(store)

    // Drive through the real owner transition (no-op when already there).
    if (hoisted.chatProps.activeTopic?.id !== 'topic-A') {
      act(() => {
        hoisted.chatProps.setActiveTopic(hoisted.assistant.topics[0])
      })
    }
    expect(hoisted.chatProps.activeTopic?.id).toBe('topic-A')
    dispatchSpy.mockClear()

    act(() => {
      hoisted.chatProps.setActiveTopic(hoisted.assistant.topics[1])
    })

    expect(hoisted.chatProps.activeTopic?.id).toBe('topic-B')
    expect(syncCalls(dispatchSpy)).toHaveLength(0)
    expect(hasRuntimeMirror(store)).toBe(false)

    // An unrelated rerender of the owner without a selection change hands
    // nothing new down.
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <Provider store={store}>
          <HomePage />
        </Provider>
      </MemoryRouter>
    )
    expect(hoisted.chatProps.activeTopic?.id).toBe('topic-B')
    expect(syncCalls(dispatchSpy)).toHaveLength(0)

    // Lagging consumers still holding the old topic: previously each one
    // dispatched a runtime sync here; now nothing may be written and the
    // selection stays on the new topic.
    const { rerender: rerenderStale } = render(
      <Provider store={store}>
        <StaleProbe topic={{ ...hoisted.assistant.topics[0] }} />
        <StaleProbe topic={{ ...hoisted.assistant.topics[0] }} />
      </Provider>
    )
    rerenderStale(
      <Provider store={store}>
        <StaleProbe topic={{ ...hoisted.assistant.topics[0] }} />
        <StaleProbe topic={{ ...hoisted.assistant.topics[0] }} />
      </Provider>
    )

    expect(syncCalls(dispatchSpy)).toHaveLength(0)
    expect(hasRuntimeMirror(store)).toBe(false)
    expect(hoisted.chatProps.activeTopic?.id).toBe('topic-B')
  })

  it('a same-id metadata update flows the latest object while the id stays', () => {
    const store = makeStore()
    const dispatchSpy = vi.spyOn(store, 'dispatch')
    const { rerender } = mountOwner(store)

    act(() => {
      hoisted.chatProps.setActiveTopic(hoisted.assistant.topics[1])
    })
    expect(hoisted.chatProps.activeTopic?.id).toBe('topic-B')
    dispatchSpy.mockClear()

    // Assistant-side metadata sync arrives as new objects with the same ids.
    hoisted.assistant = {
      ...hoisted.assistant,
      topics: [{ ...hoisted.assistant.topics[0] }, { ...hoisted.assistant.topics[1], name: 'Topic B (renamed)' }]
    }
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <Provider store={store}>
          <HomePage />
        </Provider>
      </MemoryRouter>
    )

    expect(hoisted.chatProps.activeTopic?.id).toBe('topic-B')
    expect(hoisted.chatProps.activeTopic?.name).toBe('Topic B (renamed)')
    expect(syncCalls(dispatchSpy)).toHaveLength(0)
    expect(hasRuntimeMirror(store)).toBe(false)
  })

  it('the Tools id gate works off the passed topic id, not a mirror', () => {
    const store = makeStore()

    const { unmount: unmountGateless } = render(
      <Provider store={store}>
        <Tools />
      </Provider>
    )
    // No topic id passed: the edit toggle stays hidden, settings stay.
    expect(hasRuntimeMirror(store)).toBe(false)
    expect(screen.queryByTestId('edit-mode-toggle')).toBeNull()
    expect(screen.getByTestId('settings-button')).toBeInTheDocument()
    unmountGateless()

    mountOwner(store)
    act(() => {
      if (hoisted.chatProps.activeTopic?.id !== 'topic-B') {
        hoisted.chatProps.setActiveTopic(hoisted.assistant.topics[1])
      }
    })

    render(
      <Provider store={store}>
        <Tools activeTopicId={hoisted.chatProps.activeTopic?.id} />
      </Provider>
    )
    expect(hasRuntimeMirror(store)).toBe(false)
    expect(screen.getByTestId('edit-mode-toggle')).toBeInTheDocument()
    expect(screen.getByTestId('settings-button')).toBeInTheDocument()
  })
})
