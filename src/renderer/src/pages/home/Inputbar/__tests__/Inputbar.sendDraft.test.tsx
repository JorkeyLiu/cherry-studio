/**
 * Send-draft lifecycle regression for the Inputbar send path.
 *
 * A sent draft must be consumed exactly once, synchronously: the input is
 * cleared with the dispatch, and afterwards the input belongs entirely to
 * the next composition. A stale delayed clear (the removed 500ms
 * `setText('')` timer) wiped text typed after sending — both fast typing on
 * the same topic and a draft started after a topic-route switch (Chat
 * renders one Inputbar instance without a topic key, so the switch is a
 * prop change on the same instance).
 *
 * The real Inputbar component renders here with real draft state
 * (useInputText + CacheService), the real in-flight guard, the real timer
 * hook under fake timers, and the real InputbarCore textarea. Only the
 * network/dispatch boundary is mocked (rate limit, attachment handover,
 * thunk), plus heavy service/config seams no renderer test loads for real
 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const stableModel = { id: 'mock-model', name: 'mock-model' }
  const stableKnowledgeBases: unknown[] = []
  const stableAssistant = { id: 'assistant-1', model: stableModel, knowledge_bases: stableKnowledgeBases }
  return {
    dispatch: vi.fn(),
    checkRateLimit: vi.fn(async (..._args: any[]) => false),
    takePreparedForSend: vi.fn(
      async (files: any[]): Promise<PreparedAttachments> => ({ ready: files ?? [], failed: [] })
    ),
    uploadFiles: vi.fn(async (files: any[], _options?: any) => files ?? []),
    thunkSendMessage: vi.fn((...args: any[]) => ({ type: 'mock/sendMessage', message: args[0], hooks: args[5] })),
    selectActiveBranchId: vi.fn((): string | null => null),
    selectRouteGeneration: vi.fn((): number => 0),
    storeGetState: vi.fn(() => ({}) as any),
    getUserMessage: vi.fn((base: Record<string, unknown>) => ({
      message: { ...base, id: 'mock-message-id' },
      blocks: []
    })),
    startTrace: vi.fn((..._args: any[]) => undefined),
    emit: vi.fn(),
    onReanchor: vi.fn(),
    // Stable across renders: the real Inputbar syncs
    // `assistant.knowledge_bases` into provider state in an effect, so a
    // fresh array per render would loop forever.
    stableAssistant,
    // Mutable so one test can flip the attachment setting; the suite runs with
    // compression enabled (the default, handover path) unless a test says
    // otherwise.
    settings: {
      sendMessageShortcut: 'Enter',
      includeHistoryMediaContext: true,
      disableImageCompression: false,
      fontSize: 14,
      pasteLongTextAsFile: false,
      pasteLongTextThreshold: 1500,
      enableSpellCheck: false
    },
    stableModel
  }
})

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })
  }
}))

vi.mock('antd', async (importOriginal) => {
  const actual: any = await importOriginal<any>()
  return {
    ...actual,
    Tooltip: ({ children }: any) => <>{children}</>
  }
})
vi.mock('@renderer/store', () => ({
  default: { getState: (...args: any[]) => (mocks.storeGetState as any)(...args), dispatch: mocks.dispatch },
  useAppDispatch: () => mocks.dispatch,
  useAppSelector: () => undefined
}))
vi.mock('@renderer/store/topicBranch', () => ({
  selectActiveBranchId: (...args: any[]) => (mocks.selectActiveBranchId as any)(...args),
  selectRouteGeneration: (...args: any[]) => (mocks.selectRouteGeneration as any)(...args)
}))
vi.mock('@renderer/store/thunk/messageThunk', () => ({
  sendMessage: (...args: any[]) => mocks.thunkSendMessage(...args)
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({
    assistant: mocks.stableAssistant,
    addTopic: vi.fn(),
    model: mocks.stableModel,
    setModel: vi.fn(),
    updateAssistant: vi.fn(),
    updateAssistantSettings: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => mocks.settings
}))

vi.mock('@renderer/hooks/useShortcuts', () => ({
  useShortcut: () => {}
}))

vi.mock('@renderer/hooks/useMessageOperations', () => ({
  useMessageOperations: () => ({ pauseMessages: vi.fn() }),
  useLoadedTopicMessages: () => [],
  useTopicLoading: () => false,
  useTopicGenerating: () => false,
  useTopicWindowReadBusy: () => false
}))

vi.mock('@renderer/hooks/useRuntime', () => ({
  useRuntime: () => ({ searching: false })
}))

vi.mock('@renderer/pages/home/Inputbar/hooks/usePromptTokenEstimate', () => ({
  usePromptTokenEstimate: () => undefined
}))

// Heavy service/config seams orthogonal to the draft-lifecycle claim. No
// existing renderer test loads the real AssistantService graph (real store,
// i18n, model registry) under jsdom; the send path under test never calls
// these — attachment handover/dispatch are mocked at the boundary instead.
vi.mock('@renderer/config/models', () => ({
  isAutoEnableImageGenerationModel: () => false,
  isGenerateImageModel: () => false
}))

vi.mock('@renderer/services/AssistantService', () => ({
  getDefaultTopic: (assistantId: string) => ({ id: `topic-new-${assistantId}`, name: 'new topic' })
}))

vi.mock('@renderer/services/db/topicTrashLifecycle', () => ({
  ensureOrdinaryTopicOwnership: vi.fn(async () => {})
}))

vi.mock('@renderer/services/TokenService', () => ({
  estimateHistoryTokens: vi.fn(() => ({}))
}))

vi.mock('@renderer/pages/home/Inputbar/hooks/useContextWindowAnchor', () => ({
  useContextWindowAnchor: () => ({ onReanchor: mocks.onReanchor })
}))

vi.mock('@renderer/pages/home/Inputbar/hooks/usePasteHandler', () => ({
  usePasteHandler: () => ({ handlePaste: vi.fn() })
}))

vi.mock('@renderer/pages/home/Inputbar/hooks/useFileDragDrop', () => ({
  useFileDragDrop: () => ({
    handleDragEnter: vi.fn(),
    handleDragLeave: vi.fn(),
    handleDragOver: vi.fn(),
    handleDrop: vi.fn(),
    isDragging: false
  })
}))

vi.mock('@renderer/services/PasteService', () => ({
  default: {
    init: vi.fn(),
    registerHandler: vi.fn(),
    unregisterHandler: vi.fn(),
    setLastFocusedComponent: vi.fn(),
    getLastFocusedComponent: () => 'inputbar'
  }
}))

vi.mock('@renderer/services/MessagesService', () => ({
  checkRateLimit: (...args: any[]) => mocks.checkRateLimit(...args),
  getUserMessage: (base: unknown) => mocks.getUserMessage(base as Record<string, unknown>)
}))

// Attachments are prepared as soon as they enter the draft; the send only
// collects the handover, so that handover is the send-time seam under test.
vi.mock('@renderer/services/AttachmentPreparation', () => ({
  default: {
    takePreparedForSend: (files: any[]) => mocks.takePreparedForSend(files),
    prepare: vi.fn(),
    getStatus: () => undefined,
    getStatuses: () => new Map(),
    getVersion: () => 0,
    subscribe: () => () => {},
    release: vi.fn(async () => {}),
    releaseAll: vi.fn(async () => {}),
    isEnabled: () => mocks.settings.disableImageCompression !== true
  }
}))

// The send path's other attachment handover: with preparation off the send
// uploads the draft itself, so that boundary is the seam under test.
vi.mock('@renderer/services/FileManager', () => ({
  default: {
    uploadFiles: (...args: any[]) => (mocks.uploadFiles as any)(...args)
  }
}))
vi.mock('@renderer/services/SpanManagerService', () => ({
  spanManagerService: { startTrace: (...args: any[]) => mocks.startTrace(...args) }
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: {
    SEND_MESSAGE: 'SEND_MESSAGE',
    ADD_NEW_TOPIC: 'ADD_NEW_TOPIC',
    SHOW_TOPIC_SIDEBAR: 'SHOW_TOPIC_SIDEBAR'
  },
  EventEmitter: { on: vi.fn(() => vi.fn()), emit: (...args: unknown[]) => mocks.emit(...args) }
}))

vi.mock('@renderer/components/TranslateButton', () => ({
  default: () => null
}))

vi.mock('../components/InputbarSettings', () => ({
  default: () => null
}))

vi.mock('../InputbarTools', async () => {
  const provider = await import('../context/InputbarToolsProvider')
  const React = await import('react')
  const probeFile = {
    id: 'probe-file-1',
    name: 'probe.txt',
    origin_name: 'probe.txt',
    size: 10,
    ext: '.txt',
    type: 'document'
  }
  return {
    default: () => {
      const { setFiles, getFilesRevision } = provider.useInputbarToolsDispatch()
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'button',
          { 'data-testid': 'probe-add-file', onClick: () => setFiles((prev: any[]) => [...prev, probeFile]) },
          'add-file'
        ),
        React.createElement('span', { 'data-testid': 'probe-files-revision' }, String(getFilesRevision()))
      )
    }
  }
})
// AttachmentPreview renders file names through FileManager formatting, a
// heavy seam orthogonal to the draft claim: render names plainly instead.
vi.mock('../AttachmentPreview', () => ({
  default: ({ files }: any) => (
    <>
      {(files ?? []).map((file: any) => (
        <span key={file.id}>{file.name}</span>
      ))}
    </>
  )
}))

vi.mock('../../Messages/TopicSegmentDrawer', () => ({
  default: () => null
}))
vi.mock('../tools/components/MentionModelsButton', () => ({
  default: () => null
}))

import type { PreparedAttachments } from '@renderer/services/AttachmentPreparation'
import { CacheService } from '@renderer/services/CacheService'
import { type FileMetadata, TopicType } from '@renderer/types'

import Inputbar from '../Inputbar'

const assistantFixture = {
  id: 'assistant-1',
  name: 'assistant-1',
  model: { id: 'mock-model', name: 'mock-model' },
  topics: [],
  knowledge_bases: []
} as any

const topicFixture = (id: string) => ({ id, name: id, type: TopicType.Chat }) as any

const sharedContextInfoFixture = {
  tokenEstimationMessages: [],
  contextCount: 3,
  isAuthoritativePending: false,
  blockSnapshot: new Map()
} as any

function renderInputbar(topicId: string) {
  return render(
    <Inputbar
      assistant={assistantFixture}
      setActiveTopic={vi.fn()}
      topic={topicFixture(topicId)}
      sharedContextInfo={sharedContextInfoFixture}
    />
  )
}

function getTextarea(container: HTMLElement): HTMLTextAreaElement {
  const textarea = container.querySelector('.inputbar textarea')
  expect(textarea).not.toBeNull()
  return textarea as HTMLTextAreaElement
}
async function clickSend() {
  fireEvent.click(screen.getByTestId('send-message-button'))
  await act(async () => {})
}
beforeEach(() => {
  vi.useFakeTimers()
  CacheService.clear()
  mocks.dispatch.mockClear()
  mocks.checkRateLimit.mockClear()
  mocks.takePreparedForSend.mockClear()
  mocks.thunkSendMessage.mockClear()
  mocks.uploadFiles.mockClear()
  mocks.settings.disableImageCompression = false
  mocks.getUserMessage.mockClear()
  mocks.emit.mockClear()
  mocks.selectActiveBranchId.mockClear()
  mocks.selectRouteGeneration.mockClear()
  mocks.storeGetState.mockClear()
  // Default dispatch mock: like the real thunk, fire the user-row milestone
  // for accepted handovers. Tests that need the milestone timing under
  // their own control install their own mockImplementationOnce below and
  // invoke action.hooks.onUserRowAccepted() themselves.
  mocks.dispatch.mockImplementation(async (action: any) => {
    action?.hooks?.onUserRowAccepted?.()
    return { accepted: true }
  })
  mocks.checkRateLimit.mockResolvedValue(false as any)
  mocks.takePreparedForSend.mockImplementation(async (files: any[]) => ({ ready: files ?? [], failed: [] }))
  mocks.selectActiveBranchId.mockReturnValue(null)
  mocks.selectRouteGeneration.mockReturnValue(0)
  ;(window as any).electron = { ipcRenderer: { on: vi.fn(() => vi.fn()) } }
  mocks.uploadFiles.mockImplementation(async (files: any[]) => files ?? [])
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  delete (window as any).electron
})

describe('Inputbar send-draft lifecycle', () => {
  it('sends the typed draft and keeps text typed afterwards (no delayed clear)', async () => {
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)

    fireEvent.change(textarea, { target: { value: 'first message' } })
    expect(textarea).toHaveValue('first message')

    await clickSend()

    // The consumed draft is cleared synchronously with the dispatch …
    expect(mocks.getUserMessage).toHaveBeenCalledTimes(1)
    expect(mocks.getUserMessage.mock.calls[0][0]).toMatchObject({ content: 'first message' })
    expect(textarea).toHaveValue('')

    // … and text typed inside the old 500ms window belongs to the next
    // composition: advancing past the window must not wipe it.
    fireEvent.change(textarea, { target: { value: 'follow-up' } })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(textarea).toHaveValue('follow-up')
  })

  it('does not clear a new-route draft with a stale send timer after a topic switch', async () => {
    const { container, rerender } = renderInputbar('topic-1')
    const textarea = getTextarea(container)

    fireEvent.change(textarea, { target: { value: 'topic-1 message' } })
    await clickSend()
    expect(textarea).toHaveValue('')

    // Same instance, new route (Chat renders Inputbar without a topic key).
    rerender(
      <Inputbar
        assistant={assistantFixture}
        setActiveTopic={vi.fn()}
        topic={topicFixture('topic-2')}
        sharedContextInfo={sharedContextInfoFixture}
      />
    )

    fireEvent.change(getTextarea(container), { target: { value: 'topic-2 draft' } })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(getTextarea(container)).toHaveValue('topic-2 draft')
  })

  it('consumes consecutive sends in order without the guard or timers losing text', async () => {
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)

    fireEvent.change(textarea, { target: { value: 'message A' } })
    await clickSend()
    expect(textarea).toHaveValue('')

    fireEvent.change(textarea, { target: { value: 'message B' } })
    await clickSend()

    expect(mocks.getUserMessage).toHaveBeenCalledTimes(2)
    expect(mocks.getUserMessage.mock.calls[0][0]).toMatchObject({ content: 'message A' })
    expect(mocks.getUserMessage.mock.calls[1][0]).toMatchObject({ content: 'message B' })
    expect(textarea).toHaveValue('')
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(textarea).toHaveValue('')
  })

  it('retains the draft when the send fails (existing failure policy)', async () => {
    mocks.takePreparedForSend.mockRejectedValueOnce(new Error('handover boom'))
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)

    fireEvent.change(textarea, { target: { value: 'unsent draft' } })
    await clickSend()

    expect(mocks.getUserMessage).not.toHaveBeenCalled()
    expect(textarea).toHaveValue('unsent draft')
  })
  describe('Inputbar send handover (route pin plus conditional consume)', () => {
    it('(a) pins the route before any await: a mid-preparation switch cannot move the write address', async () => {
      let resolveCheck: ((blocked: boolean) => void) | undefined
      mocks.checkRateLimit.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveCheck = resolve
          })
      )
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'pinned message' } })
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      // Branch switch lands while the rate-limit read is still in flight.
      mocks.selectActiveBranchId.mockReturnValue('b1')
      mocks.selectRouteGeneration.mockReturnValue(1)
      resolveCheck!(false)
      await act(async () => {})
      await act(async () => {})
      // Rate-limit and thunk share the pre-await pin (main route, generation 0).
      expect(mocks.checkRateLimit.mock.calls[0][2]).toBeNull()
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(1)
      expect(mocks.thunkSendMessage.mock.calls[0][4]).toEqual({ route: null, generation: 0 })
      expect(mocks.getUserMessage.mock.calls[0][0]).toMatchObject({ content: 'pinned message' })
      expect(textarea).toHaveValue('')
    })
    it('(b) ABA edit during preparation is retained while the original snapshot is sent', async () => {
      let resolveHandover: ((prepared: { ready: any[]; failed: any[] }) => void) | undefined
      mocks.takePreparedForSend.mockImplementationOnce(
        () =>
          new Promise<any>((resolve) => {
            resolveHandover = resolve
          })
      )
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'hello' } })
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      // New composition during preparation, ending on text equal to the snapshot.
      fireEvent.change(textarea, { target: { value: 'hello world' } })
      fireEvent.change(textarea, { target: { value: 'hello' } })
      resolveHandover!({ ready: [], failed: [] })
      await act(async () => {})
      await act(async () => {})
      expect(mocks.getUserMessage.mock.calls[0][0]).toMatchObject({ content: 'hello' })
      expect(textarea).toHaveValue('hello')
    })
    it('(c) attachment added during preparation is retained while the original snapshot is sent', async () => {
      let resolveHandover: ((prepared: { ready: any[]; failed: any[] }) => void) | undefined
      mocks.takePreparedForSend.mockImplementationOnce(
        () =>
          new Promise<any>((resolve) => {
            resolveHandover = resolve
          })
      )
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'with later attachment' } })
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      fireEvent.click(screen.getByTestId('probe-add-file'))
      resolveHandover!({ ready: [], failed: [] })
      await act(async () => {})
      await act(async () => {})
      expect(mocks.getUserMessage.mock.calls[0][0]).not.toHaveProperty('files')
      expect(screen.getByText('probe.txt')).not.toBeNull()
      expect(textarea).toHaveValue('')
    })
    it('(d) unreceived handover retains the draft, accepted handover consumes it', async () => {
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'kept draft' } })
      // Focusing the textarea dispatches runtime/setSearching, so queue the
      // handover result only after that focus dispatch has already run.
      mocks.dispatch.mockClear()
      mocks.dispatch.mockResolvedValueOnce({ accepted: false } as any)
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      await act(async () => {})
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(1)
      expect(textarea).toHaveValue('kept draft')
      mocks.dispatch.mockImplementationOnce(async (action: any) => {
        action?.hooks?.onUserRowAccepted?.()
        return { accepted: true }
      })
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      await act(async () => {})
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(2)
      expect(textarea).toHaveValue('')
    })
    it('(e) handover waits for admission not stream: no clear before the milestone, guard serializes rapid sends', async () => {
      let resolveDispatch: ((result: unknown) => void) | undefined
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'first' } })
      // Same focus-dispatch ordering as (d): queue the pending handover after it.
      mocks.dispatch.mockClear()
      mocks.dispatch.mockImplementationOnce(
        () =>
          new Promise<any>((resolve) => {
            resolveDispatch = resolve
          })
      )
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      // Admission (and the user-row milestone) still pending: nothing cleared
      // yet, and the second activation is refused by the in-flight guard.
      expect(textarea).toHaveValue('first')
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(1)
      // The real thunk fires the milestone before admission settles.
      const pendingAction = mocks.dispatch.mock.calls.find((call: any[]) => call[0]?.type === 'mock/sendMessage')?.[0]
      act(() => {
        pendingAction.hooks.onUserRowAccepted()
      })
      expect(textarea).toHaveValue('')
      await act(async () => {})
      await act(async () => {})
      resolveDispatch!({ accepted: true })
      await act(async () => {})
      await act(async () => {})
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(1)
      expect(textarea).toHaveValue('')
      fireEvent.change(textarea, { target: { value: 'second' } })
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      await act(async () => {})
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(2)
      expect(textarea).toHaveValue('')
    })

    it('(f) milestone consumes the unchanged draft while admission is still pending; post-ack edits and reentry stay guarded', async () => {
      let resolveDispatch: ((result: unknown) => void) | undefined
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'consume at ack' } })
      mocks.dispatch.mockClear()
      mocks.dispatch.mockImplementationOnce(
        () =>
          new Promise<any>((resolve) => {
            resolveDispatch = resolve
          })
      )
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      const action = mocks.dispatch.mock.calls.find((call: any[]) => call[0]?.type === 'mock/sendMessage')?.[0]
      expect(action).toBeDefined()
      const hooks = action.hooks
      expect(hooks).toBeDefined()
      // Before the milestone: admission pending, draft untouched, reentry refused.
      expect(textarea).toHaveValue('consume at ack')
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(1)
      // User-row acknowledgement: synchronous immediate consumption.
      act(() => {
        hooks.onUserRowAccepted()
      })
      expect(textarea).toHaveValue('')
      // A composition started after the ack belongs to the next message: the
      // late admission settlement must not clear it or reentry must stay refused.
      fireEvent.change(textarea, { target: { value: 'next composition' } })
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(1)
      resolveDispatch!({ accepted: true })
      await act(async () => {})
      await act(async () => {})
      expect(textarea).toHaveValue('next composition')
      // Once the first send fully settles, the next composition can send.
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      await act(async () => {})
      expect(mocks.thunkSendMessage).toHaveBeenCalledTimes(2)
      expect(mocks.getUserMessage.mock.calls[1][0]).toMatchObject({ content: 'next composition' })
      expect(textarea).toHaveValue('')
    })

    it('(g) a throwing milestone callback still collapses and clears; business pipeline continues', async () => {
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'boom at ack' } })
      mocks.dispatch.mockClear()
      const setSpy = vi.spyOn(CacheService, 'set').mockImplementationOnce(() => {
        throw new Error('post-accept boom')
      })
      // Fire the milestone like the real thunk (which contains UI throws);
      // the callback's own draft-store containment is exercised here, and
      // the thunk-side containment is pinned in messageThunk.sendHandover.
      mocks.dispatch.mockImplementationOnce((action: any) => {
        action.hooks.onUserRowAccepted()
        return Promise.resolve({ accepted: true })
      })
      try {
        await clickSend()
      } finally {
        setSpy.mockRestore()
      }
      expect(textarea).toHaveValue('')
      expect(container.querySelector('#inputbar')?.classList.contains('is-collapsed')).toBe(true)
    })

    it('(h) post-ack edit before admission settles is retained (no second clear)', async () => {
      let resolveDispatch: ((result: unknown) => void) | undefined
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'first' } })
      mocks.dispatch.mockClear()
      mocks.dispatch.mockImplementationOnce(
        () =>
          new Promise<any>((resolve) => {
            resolveDispatch = resolve
          })
      )
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      const action = mocks.dispatch.mock.calls.find((call: any[]) => call[0]?.type === 'mock/sendMessage')?.[0]
      act(() => {
        action.hooks.onUserRowAccepted()
      })
      expect(textarea).toHaveValue('')
      fireEvent.change(textarea, { target: { value: 'typed after ack' } })
      resolveDispatch!({ accepted: true })
      await act(async () => {})
      await act(async () => {})
      expect(textarea).toHaveValue('typed after ack')
    })

    it('(i) late failure after milestone: draft already consumed, no fragile re-clear, island stays expanded', async () => {
      let rejectDispatch: ((error: unknown) => void) | undefined
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'consumed then fails' } })
      mocks.dispatch.mockClear()
      mocks.dispatch.mockImplementationOnce(
        () =>
          new Promise<any>((_resolve, reject) => {
            rejectDispatch = reject
          })
      )
      fireEvent.click(screen.getByTestId('send-message-button'))
      await act(async () => {})
      const action = mocks.dispatch.mock.calls.find((call: any[]) => call[0]?.type === 'mock/sendMessage')?.[0]
      act(() => {
        action.hooks.onUserRowAccepted()
      })
      expect(textarea).toHaveValue('')
      fireEvent.change(textarea, { target: { value: 'keep me' } })
      rejectDispatch!(new Error('late boom'))
      await act(async () => {})
      await act(async () => {})
      expect(textarea).toHaveValue('keep me')
      expect(container.querySelector('#inputbar')?.classList.contains('is-collapsed')).toBe(false)
    })
  })
})

describe('Inputbar send collapse (accepted handover only)', () => {
  const islandCollapsed = (container: HTMLElement): boolean =>
    container.querySelector('#inputbar')?.classList.contains('is-collapsed') ?? false

  it('collapses on accepted handover, clears the draft, and keeps the editing surface ready', async () => {
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'collapse me' } })
    textarea.focus()
    expect(document.activeElement).toBe(textarea)
    expect(islandCollapsed(container)).toBe(false)

    mocks.dispatch.mockClear()
    mocks.dispatch.mockImplementationOnce(async (action: any) => {
      action?.hooks?.onUserRowAccepted?.()
      return { accepted: true }
    })
    await clickSend()
    await act(async () => {})
    expect(textarea).toHaveValue('')
    expect(islandCollapsed(container)).toBe(true)
    // The retained editing surface keeps focus: the collapsed island is not a
    // hidden layer, so the next message (or the first IME key) can start
    // immediately without a re-focus.
    expect(document.activeElement).toBe(textarea)
    expect(textarea.closest('[inert]')).toBeNull()
    expect(textarea.closest('[aria-hidden="true"]')).toBeNull()
  })

  it('keeps the island expanded on an unaccepted handover and retains the draft', async () => {
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'kept draft' } })
    textarea.focus()
    expect(islandCollapsed(container)).toBe(false)

    mocks.dispatch.mockClear()
    mocks.dispatch.mockResolvedValueOnce({ accepted: false } as any)
    await clickSend()
    await act(async () => {})

    expect(textarea).toHaveValue('kept draft')
    expect(islandCollapsed(container)).toBe(false)
  })
  it('does not collapse or blur the new topic when an in-flight send accepts after a topic switch', async () => {
    let resolveDispatch: ((result: unknown) => void) | undefined
    const { container, rerender } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'topic-1 message' } })
    textarea.focus()
    expect(islandCollapsed(container)).toBe(false)
    // Same focus-dispatch ordering as the handover tests: queue the pending
    // handover only after that focus dispatch has already run.
    mocks.dispatch.mockClear()
    mocks.dispatch.mockImplementationOnce(
      () =>
        new Promise<any>((resolve) => {
          resolveDispatch = resolve
        })
    )
    fireEvent.click(screen.getByTestId('send-message-button'))
    await act(async () => {})
    // Same instance, new route (Chat renders Inputbar without a topic key)
    // while admission is still pending.
    rerender(
      <Inputbar
        assistant={assistantFixture}
        setActiveTopic={vi.fn()}
        topic={topicFixture('topic-2')}
        sharedContextInfo={sharedContextInfoFixture}
      />
    )
    // New composition on the new topic: revision-guarded, so the stale
    // accepted handover must retain it.
    fireEvent.change(getTextarea(container), { target: { value: 'topic-2 draft' } })
    const newTextarea = getTextarea(container)
    newTextarea.focus()
    expect(document.activeElement).toBe(newTextarea)
    resolveDispatch!({ accepted: true })
    await act(async () => {})
    await act(async () => {})
    // Stale accepted handover collapses nothing: the new topic stays
    // expanded, focus is untouched, and the new draft is retained.
    expect(islandCollapsed(container)).toBe(false)
    expect(document.activeElement).toBe(newTextarea)
    expect(newTextarea).toHaveValue('topic-2 draft')
  })

  it('does not collapse when the next composition starts before the ack (pre-ack edit)', async () => {
    let resolveDispatch: ((result: unknown) => void) | undefined
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'sent text' } })
    textarea.focus()
    expect(islandCollapsed(container)).toBe(false)
    mocks.dispatch.mockClear()
    mocks.dispatch.mockImplementationOnce(
      () =>
        new Promise<any>((resolve) => {
          resolveDispatch = resolve
        })
    )
    fireEvent.click(screen.getByTestId('send-message-button'))
    await act(async () => {})
    // Edit during the pending handover, before the user-row milestone.
    fireEvent.change(textarea, { target: { value: 'editing already' } })
    const action = mocks.dispatch.mock.calls.find((call: any[]) => call[0]?.type === 'mock/sendMessage')?.[0]
    act(() => {
      action.hooks.onUserRowAccepted()
    })
    // Independent revision guard: the pre-ack edit is retained, not cleared.
    expect(textarea).toHaveValue('editing already')
    resolveDispatch!({ accepted: true })
    await act(async () => {})
    await act(async () => {})
    // Admission must not collapse the actively edited composer.
    expect(islandCollapsed(container)).toBe(false)
    expect(document.activeElement).toBe(textarea)
    expect(textarea).toHaveValue('editing already')
  })

  it('does not collapse when the next composition starts after the ack (post-ack edit)', async () => {
    let resolveDispatch: ((result: unknown) => void) | undefined
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'sent text' } })
    textarea.focus()
    expect(islandCollapsed(container)).toBe(false)
    mocks.dispatch.mockClear()
    mocks.dispatch.mockImplementationOnce(
      () =>
        new Promise<any>((resolve) => {
          resolveDispatch = resolve
        })
    )
    fireEvent.click(screen.getByTestId('send-message-button'))
    await act(async () => {})
    const action = mocks.dispatch.mock.calls.find((call: any[]) => call[0]?.type === 'mock/sendMessage')?.[0]
    act(() => {
      action.hooks.onUserRowAccepted()
    })
    expect(textarea).toHaveValue('')
    // Next composition begins while admission is still pending.
    fireEvent.change(textarea, { target: { value: 'next draft' } })
    resolveDispatch!({ accepted: true })
    await act(async () => {})
    await act(async () => {})
    expect(islandCollapsed(container)).toBe(false)
    expect(document.activeElement).toBe(textarea)
    expect(textarea).toHaveValue('next draft')
  })

  it('does not collapse after an ABA edit before the ack (revision, not content)', async () => {
    let resolveDispatch: ((result: unknown) => void) | undefined
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'hello' } })
    textarea.focus()
    expect(islandCollapsed(container)).toBe(false)
    mocks.dispatch.mockClear()
    mocks.dispatch.mockImplementationOnce(
      () =>
        new Promise<any>((resolve) => {
          resolveDispatch = resolve
        })
    )
    fireEvent.click(screen.getByTestId('send-message-button'))
    await act(async () => {})
    // Away and back to the exact sent text: content equal, revision advanced.
    fireEvent.change(textarea, { target: { value: 'hello world' } })
    fireEvent.change(textarea, { target: { value: 'hello' } })
    const action = mocks.dispatch.mock.calls.find((call: any[]) => call[0]?.type === 'mock/sendMessage')?.[0]
    act(() => {
      action.hooks.onUserRowAccepted()
    })
    expect(textarea).toHaveValue('hello')
    resolveDispatch!({ accepted: true })
    await act(async () => {})
    await act(async () => {})
    expect(islandCollapsed(container)).toBe(false)
    expect(document.activeElement).toBe(textarea)
    expect(textarea).toHaveValue('hello')
  })

  it('does not collapse when an attachment is added after the ack', async () => {
    let resolveDispatch: ((result: unknown) => void) | undefined
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'sent text' } })
    textarea.focus()
    expect(islandCollapsed(container)).toBe(false)
    mocks.dispatch.mockClear()
    mocks.dispatch.mockImplementationOnce(
      () =>
        new Promise<any>((resolve) => {
          resolveDispatch = resolve
        })
    )
    fireEvent.click(screen.getByTestId('send-message-button'))
    await act(async () => {})
    const action = mocks.dispatch.mock.calls.find((call: any[]) => call[0]?.type === 'mock/sendMessage')?.[0]
    act(() => {
      action.hooks.onUserRowAccepted()
    })
    expect(textarea).toHaveValue('')
    fireEvent.click(screen.getByTestId('probe-add-file'))
    await act(async () => {})
    expect(screen.getByText('probe.txt')).not.toBeNull()
    resolveDispatch!({ accepted: true })
    await act(async () => {})
    await act(async () => {})
    expect(islandCollapsed(container)).toBe(false)
    expect(document.activeElement).toBe(textarea)
    expect(screen.getByText('probe.txt')).not.toBeNull()
  })

  it.each([false, true])(
    'pure-text send (compression disabled=%s) leaves the empty attachment draft untouched',
    async (disabled) => {
      mocks.settings.disableImageCompression = disabled
      const { container } = renderInputbar('topic-1')
      const textarea = getTextarea(container)
      fireEvent.change(textarea, { target: { value: 'text only' } })
      textarea.focus()
      const revisionBefore = Number(screen.getByTestId('probe-files-revision').textContent)
      expect(revisionBefore).toBe(0)

      await clickSend()
      await act(async () => {})

      // Sent text is consumed and the island collapses as before...
      expect(textarea).toHaveValue('')
      expect(islandCollapsed(container)).toBe(true)
      expect(mocks.uploadFiles).not.toHaveBeenCalled()
      // ...but nothing is written to the already-empty attachment draft: its
      // ownership revision is unchanged, so subscribers see no spurious edit.
      expect(Number(screen.getByTestId('probe-files-revision').textContent)).toBe(revisionBefore)

      // Ownership still works afterwards: adding a file is the first edit.
      fireEvent.click(screen.getByTestId('probe-add-file'))
      await act(async () => {})
      expect(screen.getByText('probe.txt')).not.toBeNull()
      expect(Number(screen.getByTestId('probe-files-revision').textContent)).toBe(revisionBefore + 1)
    }
  )

  it('retains failed attachments in the draft (and bumps its revision) on a send', async () => {
    const failedFile: FileMetadata = {
      id: 'probe-file-1',
      name: 'probe.txt',
      origin_name: 'probe.txt',
      path: 'probe.txt',
      size: 10,
      ext: '.txt',
      type: 'document',
      created_at: null,
      count: 1
    }
    const stored: FileMetadata = {
      id: 'prepared-probe',
      name: 'probe.webp',
      origin_name: 'probe.png',
      path: 'probe.webp',
      size: 10,
      ext: '.webp',
      type: 'image',
      created_at: null,
      count: 1
    }
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'send with attachment' } })
    fireEvent.click(screen.getByTestId('probe-add-file'))
    await act(async () => {})
    mocks.takePreparedForSend.mockImplementationOnce(
      async (): Promise<PreparedAttachments> => ({ ready: [stored], failed: [failedFile] })
    )
    const revisionBefore = Number(screen.getByTestId('probe-files-revision').textContent)
    expect(revisionBefore).toBe(1)

    // The failed-count warning is the send path's toast seam.
    ;(window as any).toast = { warning: vi.fn() }
    await clickSend()
    await act(async () => {})
    delete (window as any).toast

    expect(mocks.getUserMessage.mock.calls[0][0]).toMatchObject({ files: [stored] })
    expect(textarea).toHaveValue('')
    // Failed attachments stay for the next send: real cleanup, revision moves.
    expect(screen.getByText('probe.txt')).not.toBeNull()
    expect(Number(screen.getByTestId('probe-files-revision').textContent)).toBe(revisionBefore + 1)
  })

  it('keeps the island expanded when the send fails', async () => {
    mocks.takePreparedForSend.mockRejectedValueOnce(new Error('handover boom'))
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'unsent draft' } })
    expect(islandCollapsed(container)).toBe(false)

    await clickSend()

    expect(mocks.getUserMessage).not.toHaveBeenCalled()
    expect(textarea).toHaveValue('unsent draft')
    expect(islandCollapsed(container)).toBe(false)
  })

  it('still collapses when post-accept draft work throws', async () => {
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'accept then boom' } })
    textarea.focus()
    expect(islandCollapsed(container)).toBe(false)

    mocks.dispatch.mockClear()
    mocks.dispatch.mockImplementationOnce(async (action: any) => {
      action?.hooks?.onUserRowAccepted?.()
      return { accepted: true }
    })
    const setSpy = vi.spyOn(CacheService, 'set').mockImplementationOnce(() => {
      throw new Error('post-accept boom')
    })
    try {
      await clickSend()
      await act(async () => {})
    } finally {
      setSpy.mockRestore()
    }

    expect(islandCollapsed(container)).toBe(true)
    // The collapse is unconditional, but the editing surface stays focused
    // and exposed: a post-accept failure does not cost the user their target.
    expect(document.activeElement).toBe(textarea)
    expect(textarea.closest('[inert]')).toBeNull()
  })
})

/**
 * The attachment setting selects between the two handovers. Opting out is the
 * original behavior and must stay byte-for-byte observable as such: nothing
 * happens while the file is only attached, and the send uploads it once,
 * unchanged. The default (compression enabled) runs the draft-time
 * preparation instead, so the send must not upload again.
 */
describe('Inputbar attachment handover — decided by the compression setting', () => {
  it('does nothing until the send, then uploads the original bytes once (compression disabled)', async () => {
    mocks.settings.disableImageCompression = true
    const stored = { id: 'stored-probe', name: 'probe.txt', origin_name: 'probe.txt', ext: '.txt', type: 'document' }
    mocks.uploadFiles.mockImplementationOnce(async () => [stored])

    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'send with attachment' } })

    fireEvent.click(screen.getByTestId('probe-add-file'))
    await act(async () => {})
    // Attaching is not an upload event: no early upload, no compression, no
    // preparation started.
    expect(mocks.uploadFiles).not.toHaveBeenCalled()
    expect(mocks.takePreparedForSend).not.toHaveBeenCalled()

    await clickSend()
    await act(async () => {})

    expect(mocks.takePreparedForSend).not.toHaveBeenCalled()
    expect(mocks.uploadFiles).toHaveBeenCalledTimes(1)
    const [uploadedDrafts, uploadOptions] = mocks.uploadFiles.mock.calls[0]
    expect(uploadedDrafts).toHaveLength(1)
    expect(uploadedDrafts[0].id).toBe('probe-file-1')
    // Compression is disabled with the opt-out on, so the source bytes are stored as-is.
    expect(uploadOptions).toEqual({ preserveOriginalBytes: true })
    // The message carries what the send-time upload returned.
    expect(mocks.getUserMessage.mock.calls[0][0]).toMatchObject({ files: [stored] })
  })

  it('hands over the already-prepared attachments without uploading again (compression enabled)', async () => {
    const { container } = renderInputbar('topic-1')
    const textarea = getTextarea(container)
    fireEvent.change(textarea, { target: { value: 'send with attachment' } })

    fireEvent.click(screen.getByTestId('probe-add-file'))
    await act(async () => {})

    const stored: FileMetadata = {
      id: 'prepared-probe',
      name: 'probe.webp',
      origin_name: 'probe.png',
      path: 'probe.webp',
      size: 10,
      ext: '.webp',
      type: 'image',
      created_at: null,
      count: 1
    }
    mocks.takePreparedForSend.mockImplementationOnce(
      async (): Promise<PreparedAttachments> => ({ ready: [stored], failed: [] })
    )

    await clickSend()
    await act(async () => {})

    expect(mocks.takePreparedForSend).toHaveBeenCalledTimes(1)
    expect(mocks.takePreparedForSend.mock.calls[0][0]).toHaveLength(1)
    // No duplicate work at send time.
    expect(mocks.uploadFiles).not.toHaveBeenCalled()
    expect(mocks.getUserMessage.mock.calls[0][0]).toMatchObject({ files: [stored] })
  })
})
