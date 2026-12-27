import { loggerService } from '@logger'
import { isAutoEnableImageGenerationModel, isGenerateImageModel } from '@renderer/config/models'
import { useAssistant } from '@renderer/hooks/useAssistant'
import { useInputText } from '@renderer/hooks/useInputText'
import { useLoadedTopicMessages, useMessageOperations, useTopicGenerating } from '@renderer/hooks/useMessageOperations'
import { useSettings } from '@renderer/hooks/useSettings'
import { useShortcut } from '@renderer/hooks/useShortcuts'
import { useTextareaResize } from '@renderer/hooks/useTextareaResize'
import { useTimer } from '@renderer/hooks/useTimer'
import {
  InputbarToolsProvider,
  useInputbarToolsDispatch,
  useInputbarToolsInternalDispatch,
  useInputbarToolsState
} from '@renderer/pages/home/Inputbar/context/InputbarToolsProvider'
import { getDefaultTopic } from '@renderer/services/AssistantService'
import attachmentPreparation, { type PreparedAttachments } from '@renderer/services/AttachmentPreparation'
import { CacheService } from '@renderer/services/CacheService'
import type { computeContextInfo } from '@renderer/services/contextInfoService'
import { ensureOrdinaryTopicOwnership } from '@renderer/services/db/topicTrashLifecycle'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import FileManager from '@renderer/services/FileManager'
import { checkRateLimit, getUserMessage } from '@renderer/services/MessagesService'
import { spanManagerService } from '@renderer/services/SpanManagerService'
import { estimateHistoryTokens } from '@renderer/services/TokenService'
import store, { useAppDispatch, useAppSelector } from '@renderer/store'
import type { SendRoutePin } from '@renderer/store/thunk/messageThunk'
import { sendMessage as _sendMessage } from '@renderer/store/thunk/messageThunk'
import { selectActiveBranchId, selectRouteGeneration } from '@renderer/store/topicBranch'
import { type Assistant, type FileMetadata, type KnowledgeBase, type Topic, TopicType } from '@renderer/types'
import type { Message, MessageInputBaseParams } from '@renderer/types/newMessage'
import { getSendMessageShortcutLabel } from '@renderer/utils/input'
import type { SnapshotBlockMap } from '@renderer/utils/messageUtils/snapshotBlocks'
import { audioExts, documentExts, imageExts, textExts, videoExts } from '@shared/config/constant'
import type { FileUploadOptions } from '@shared/fileUpload'
import type { FC } from 'react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { InputbarCore } from './components/InputbarCore'
import { useContextWindowAnchor } from './hooks/useContextWindowAnchor'
import { usePromptTokenEstimate } from './hooks/usePromptTokenEstimate'
import { useSendInFlightGuard } from './hooks/useSendInFlightGuard'
import InputbarTools from './InputbarTools'
import KnowledgeBaseInput from './KnowledgeBaseInput'
import { getInputbarConfig } from './registry'
import TokenCount from './TokenCount'
import MentionModelsButton from './tools/components/MentionModelsButton'

const logger = loggerService.withContext('Inputbar')

const INPUTBAR_DRAFT_CACHE_KEY = 'inputbar-draft'
const DRAFT_CACHE_TTL = 24 * 60 * 60 * 1000 // 24 hours

interface Props {
  assistant: Assistant
  setActiveTopic: (topic: Topic) => void
  topic: Topic
  /** Shared context projection computed once at Chat level (Phase 2B).
   *  Inputbar consumes tokenEstimationMessages and contextCount from this result. */
  sharedContextInfo: ReturnType<typeof computeContextInfo>
}

/**
 * Upload options for the send path taken when compression is disabled:
 * the source bytes are stored verbatim, so disabling compression really means
 * no compression.
 */
const PRESERVE_ORIGINAL_BYTES: FileUploadOptions = { preserveOriginalBytes: true }

type ProviderActionHandlers = {
  resizeTextArea: () => void
  addNewTopic: () => void
  onTextChange: (updater: string | ((prev: string) => string)) => void
}

interface InputbarInnerProps extends Props {
  actionsRef: React.RefObject<ProviderActionHandlers>
}

const Inputbar: FC<Props> = ({ assistant: initialAssistant, setActiveTopic, topic, sharedContextInfo }) => {
  const actionsRef = useRef<ProviderActionHandlers>({
    resizeTextArea: () => {},
    addNewTopic: () => {},
    onTextChange: () => {}
  })

  const initialState = useMemo(
    () => ({
      files: [] as FileMetadata[],
      selectedKnowledgeBases: initialAssistant.knowledge_bases ?? [],
      couldAddImageFile: false,
      extensions: [] as string[]
    }),
    [initialAssistant.knowledge_bases]
  )

  return (
    <InputbarToolsProvider
      initialState={initialState}
      actions={{
        resizeTextArea: () => actionsRef.current.resizeTextArea(),
        addNewTopic: () => actionsRef.current.addNewTopic(),
        onTextChange: (updater) => actionsRef.current.onTextChange(updater)
      }}>
      <InputbarInner
        assistant={initialAssistant}
        setActiveTopic={setActiveTopic}
        topic={topic}
        sharedContextInfo={sharedContextInfo}
        actionsRef={actionsRef}
      />
    </InputbarToolsProvider>
  )
}

const InputbarInner: FC<InputbarInnerProps> = ({
  assistant: initialAssistant,
  setActiveTopic,
  topic,
  sharedContextInfo,
  actionsRef
}) => {
  const scope = topic.type ?? TopicType.Chat
  const config = getInputbarConfig(scope)

  const { files, selectedKnowledgeBases } = useInputbarToolsState()
  const { setFiles, setSelectedKnowledgeBases, getFilesRevision } = useInputbarToolsDispatch()
  const { setCouldAddImageFile } = useInputbarToolsInternalDispatch()

  const {
    text,
    setText,
    getRevision: getTextRevision
  } = useInputText({
    initialValue: CacheService.get<string>(INPUTBAR_DRAFT_CACHE_KEY) ?? '',
    onChange: (value) => CacheService.set(INPUTBAR_DRAFT_CACHE_KEY, value, DRAFT_CACHE_TTL)
  })
  const {
    textareaRef,
    resize: resizeTextArea,
    focus: focusTextarea,
    customHeight,
    setCustomHeight
  } = useTextareaResize({
    maxHeight: 500,
    minHeight: 30
  })

  const { assistant, addTopic, model, setModel, updateAssistant, updateAssistantSettings } = useAssistant(
    initialAssistant.id
  )
  const { sendMessageShortcut, includeHistoryMediaContext, disableImageCompression } = useSettings()
  const preparationEnabled = !disableImageCompression
  // Send route is captured synchronously inside sendMessage via the store
  // (never a render-time selector value), so rate-limit and thunk share one pin.

  const { t } = useTranslation()
  const { pauseMessages } = useMessageOperations(topic)
  const generating = useTopicGenerating(topic)
  const loadedTopicMessages = useLoadedTopicMessages(topic.id)
  const [isExpanded, setIsExpanded] = useState(false)
  const [settledTopicId, setSettledTopicId] = useState<string | null>(null)
  // Latest topic id for the stale-send collapse guard: render-time sync
  // (same pattern as useInputbarIsland isExpandedRef), so the accepted
  // branch below reads the topic current at settle time, not send time.
  const latestTopicIdRef = useRef(topic.id)
  latestTopicIdRef.current = topic.id

  // --- Token estimation (Inputbar-owned) ---

  // The selected context window is computed by the unified pipeline (single
  // anchor-to-end mode). A pending draft is NOT part of the turn list, so it is
  // excluded from the context counts; draft tokens are estimated
  // separately on top of tokenEstimationMessages.
  // Phase 2B: This is now the shared projection computed once at Chat level.
  const previewContextInfo = sharedContextInfo

  // Media-context switch: when OFF the request omits historical image/audio/
  // video payloads, so the token preview must not count them either. The
  // estimator identity is stable per switch state, so toggling the switch
  // re-estimates immediately.
  const includeHistoryMedia = includeHistoryMediaContext !== false
  const estimateHistory = useCallback(
    (targetAssistant: Assistant, historyMessages: Message[], snapshotBlocks?: SnapshotBlockMap) =>
      estimateHistoryTokens(targetAssistant, historyMessages, { includeMedia: includeHistoryMedia, snapshotBlocks }),
    [includeHistoryMedia]
  )

  // Session identity branch: same route the send path pins synchronously.
  const sessionBranchId = useAppSelector((state) => selectActiveBranchId(state, topic.id))

  // Async, debounced, race-safe estimate: selected history + current draft
  // (text + attachments) combined into one scalar.
  const estimateTokenCount = usePromptTokenEstimate({
    assistant,
    tokenEstimationMessages: previewContextInfo.tokenEstimationMessages,
    blockSnapshot: previewContextInfo.blockSnapshot,
    text,
    files,
    estimateHistory,
    // Session identity: same topic/route/anchor as the shared projection.
    // The session never derives authority from this — it only bounds and
    // resets cached per-message estimates (no cross-route reuse).
    routeIdentity: {
      topicId: topic.id,
      branchId: sessionBranchId,
      anchorGroupKey: previewContextInfo.anchorGroupKey
    },
    includeMedia: includeHistoryMedia
  })

  // contextCount from computeContextInfo: selected context turns / total turns
  // in the post-clear segment. A pending draft is excluded from both.
  const contextCount = previewContextInfo.contextCount

  const dispatch = useAppDispatch()
  const { runSend } = useSendInFlightGuard()
  const { setTimeoutTimer } = useTimer()
  // isEditMode removed: inputbar should remain visible in edit mode

  // Unit B: ordinary chat is user-intent driven. Attachment selection (images,
  // audio, video, documents, text) is never gated by vision metadata; the
  // endpoint/adapter matrix decides encodability at send time with explicit
  // failures.

  const canAddImageFile = useMemo(() => true, [])

  const supportedExts = useMemo(() => {
    return [...imageExts, ...audioExts, ...videoExts, ...documentExts, ...textExts]
  }, [])

  useEffect(() => {
    setCouldAddImageFile(canAddImageFile)
  }, [canAddImageFile, setCouldAddImageFile])

  const placeholderText = t('chat.input.placeholder_without_triggers', {
    key: getSendMessageShortcutLabel(sendMessageShortcut),
    defaultValue: t('chat.input.placeholder', {
      key: getSendMessageShortcutLabel(sendMessageShortcut)
    })
  })

  const sendMessage = useCallback(() => {
    // In-flight guard covers preparation AND handover: acquired before the
    // rate-limit await, released in a finally once the thunk reports admission.
    // The guard never spans streaming: the thunk returns after queue admission
    // (never queue idle or stream), so back-to-back sends stay serialized.
    return runSend(async () => {
      // Synchronous snapshot before any await: this send's topic/route,
      // assistant, content, and draft revisions. Route switches and edits
      // during the awaits below cannot move this send's write address or
      // consume the next composition.
      const sendTopic = topic
      const sendTopicId = topic.id
      const sendRoute = selectActiveBranchId(store.getState(), sendTopicId)
      let sendGeneration = 0
      try {
        sendGeneration = selectRouteGeneration(store.getState(), sendTopicId)
      } catch {
        sendGeneration = 0
      }
      const sendRoutePin: SendRoutePin = { route: sendRoute, generation: sendGeneration }
      const sendAssistant = assistant
      const sendText = text
      const sendFilesSnapshot = files
      const expectedTextRevision = getTextRevision()
      const expectedFilesRevision = getFilesRevision()
      const parent = spanManagerService.startTrace(
        { topicId: sendTopicId, name: 'sendMessage', inputs: sendText },
        sendAssistant.model ? [sendAssistant.model] : []
      )
      void EventEmitter.emit(EVENT_NAMES.SEND_MESSAGE, { topicId: sendTopicId, traceId: parent?.spanContext().traceId })
      try {
        // Rate-limit reads the pinned route, the same address the thunk writes.
        if (await checkRateLimit(sendAssistant, sendTopicId, sendRoute)) {
          return
        }
        logger.info('Starting to send message')
        // Attachments have two handovers, decided by the setting:
        // - default (compression enabled): they were prepared as soon as they
        //   entered the draft, so the send only collects the result — no upload,
        //   no re-encode, no duplicate work. In-flight work is awaited, and an
        //   attachment whose preparation failed is never part of the outgoing
        //   message;
        // - compression disabled: nothing happened before this point, exactly
        //   like the original behavior. The upload runs here, once, and stores
        //   the source bytes verbatim (no compression).
        const prepared: PreparedAttachments = preparationEnabled
          ? await attachmentPreparation.takePreparedForSend(sendFilesSnapshot)
          : {
              ready:
                sendFilesSnapshot.length > 0
                  ? await FileManager.uploadFiles(sendFilesSnapshot, PRESERVE_ORIGINAL_BYTES)
                  : [],
              failed: []
            }
        if (prepared.failed.length > 0) {
          window.toast.warning(t('chat.input.attachment_preparation.failed_count', { count: prepared.failed.length }))
        }
        // A draft that was only the failed attachments has nothing left to send.
        if (prepared.ready.length === 0 && sendText.trim().length === 0 && prepared.failed.length > 0) {
          return
        }
        const baseUserMessage: MessageInputBaseParams = {
          assistant: sendAssistant,
          topic: sendTopic,
          content: sendText
        }
        // The disabled path keeps the original send's shape: the upload result
        // is attached as-is, an empty list included. The prepared path attaches
        // only the attachments that actually became ready.
        if (!preparationEnabled || prepared.ready.length > 0) {
          baseUserMessage.files = prepared.ready
        }
        // The optional prompt-token estimate is NOT computed here: it must never
        // delay the authoritative user echo. The send thunk persists and
        // publishes the user message first, then fills usage as best-effort
        // display metadata on the pinned route. Files were prepared above.
        const { message, blocks } = getUserMessage(baseUserMessage)
        message.traceId = parent?.spanContext().traceId
        // Sent-draft consumption at the user-row milestone: the thunk fires
        // this synchronously once Main has acknowledged the user row (after
        // its publication attempt, even when a stale route filtered the
        // publication) — before anchor, assistant stub, and queue admission.
        // The existing revision guards are preserved verbatim: only an
        // unchanged text/files draft is consumed, anything typed or attached
        // meanwhile (including ABA edits and post-ack compositions) is the
        // next composition and stays untouched. This is the ONLY clear for
        // this send; the handover result below never clears again. The
        // in-flight guard is held by runSend through admission regardless,
        // so consumption cannot open a concurrent-send window. A throw from
        // the draft stores is contained by the thunk and logged here, never
        // interrupting anchor/stub/queue business.
        // Collapse eligibility for this send, by draft revision only (never
        // content). `draftUneditedAtAck` is judged when the milestone runs:
        // both revisions still equal the send-time captures. The post-ack
        // revisions are captured in the milestone's finally — the
        // synchronous revision counters advance even when a draft store
        // throws mid-cleanup, so the capture is valid on the throw path —
        // and admission may collapse only if both revisions are still
        // exactly those values. Any edit before the ack or after the ack
        // cleanup therefore keeps the island expanded for the next
        // composition, while an untouched send collapses exactly as before.
        let draftUneditedAtAck = false
        let postAckTextRevision: number | undefined
        let postAckFilesRevision: number | undefined
        const consumeSentDraft = () => {
          // Judge collapse eligibility against the send-time captures before
          // cleanup mutates the revisions.
          draftUneditedAtAck =
            getTextRevision() === expectedTextRevision && getFilesRevision() === expectedFilesRevision
          try {
            let clearedAny = false
            if (getTextRevision() === expectedTextRevision) {
              setText('')
              clearedAny = true
            }
            if (getFilesRevision() === expectedFilesRevision) {
              // Attachments that failed preparation were never sent: they stay
              // in the composer so the next send retries them, and nothing is
              // lost by the accepted handover.
              // Pure-text send: the snapshot and the retained failures are both
              // empty, and the unchanged revision proves the current draft is
              // that same empty list — writing a fresh [] would only bump the
              // attachment revision and notify subscribers of a non-edit.
              if (sendFilesSnapshot.length > 0 || prepared.failed.length > 0) {
                setFiles(prepared.failed)
              }
              clearedAny = true
            }
            // Layout-only resize runs only when this send actually cleared.
            if (clearedAny) {
              setTimeoutTimer('sendMessage_2', () => resizeTextArea(), 0)
            }
          } catch (error) {
            logger.warn('Failed to consume sent draft at user-row milestone:', error as Error)
          } finally {
            // Capture the post-cleanup revisions unconditionally: the
            // synchronous counters have already advanced for any setText/
            // setFiles call the cleanup made, including one that threw.
            postAckTextRevision = getTextRevision()
            postAckFilesRevision = getFilesRevision()
          }
        }
        // Await the handover (admission, never stream): the result still
        // reports only the authoritative user-row receipt for callers, and
        // the island collapse below remains scoped to it. Draft consumption
        // already happened at the milestone above; nothing is cleared here.
        const handover = await dispatch(
          _sendMessage(message, blocks, sendAssistant, sendTopicId, sendRoutePin, {
            onUserRowAccepted: consumeSentDraft
          })
        )
        if (handover?.accepted) {
          // Stale-send guards: a topic switch during the awaits above must
          // not collapse the new topic's composer, and neither must an edit
          // to the draft (see below). Draft cleanup at the milestone is
          // revision-guarded and stays unconditional; only the island
          // collapse is send-topic scoped.
          // The collapse is also revision-scoped: an edit before the ack OR
          // after the ack cleanup means the composer now holds the next
          // composition, which an old admission must never collapse out from
          // under the user (its focus/next keystroke behavior belongs to
          // that composition). An untouched draft collapses exactly as
          // before — including the contained-throw path, whose revisions
          // were captured in the milestone finally.
          const draftUneditedThroughAdmission =
            draftUneditedAtAck &&
            postAckTextRevision !== undefined &&
            postAckFilesRevision !== undefined &&
            getTextRevision() === postAckTextRevision &&
            getFilesRevision() === postAckFilesRevision
          if (latestTopicIdRef.current === sendTopicId && draftUneditedThroughAdmission) {
            // Accepted handover collapses the island: the sent draft is done
            // and the composer returns to its capsule. Focus stays on the
            // retained editing surface, so the next message (or the first IME
            // key) can start immediately. Never listen to SEND_MESSAGE or
            // generating/loading state for this.
            setIsExpanded(false)
          }
        }
      } catch (error) {
        logger.warn('Failed to send message:', error as Error)
        parent?.recordException(error as Error)
      }
    })
  }, [
    runSend,
    assistant,
    topic,
    text,
    files,
    dispatch,
    setText,
    getTextRevision,
    setFiles,
    getFilesRevision,
    t,
    preparationEnabled,
    setTimeoutTimer,
    resizeTextArea
  ])

  const tokenCountProps = useMemo(() => {
    // The estimated input token display has no user setting and is
    // always enabled under the existing program gates (scope supports a token
    // count and an estimate exists).
    if (!config.showTokenCount || estimateTokenCount === undefined) {
      return undefined
    }
    // Authority-pending: a persisted anchor exists but no fresh authoritative
    // closure is available yet (initial fetch / pending branch switch). Never
    // display viewport-derived partial counts — hide until the authoritative
    // result arrives. Empty/no-anchor routes are not pending and render normally.
    if (previewContextInfo.isAuthoritativePending) {
      return undefined
    }

    return {
      estimateTokenCount,
      contextCount
    }
  }, [config.showTokenCount, contextCount, estimateTokenCount, previewContextInfo.isAuthoritativePending])

  // Context-window anchor control (stable anchor semantics): the persisted
  // `contextWindowAnchor[topicId]` is the stable topic context start. The
  // Inputbar never derives or persists a window position except through the
  // explicit TokenCount re-anchor interaction, and never synchronizes anchors
  // to message loading or message-list changes — a transient empty topic on
  // startup cannot mutate a persisted anchor. The only Inputbar mutation is
  // re-anchor (TokenCount click): move the anchor to the CURRENT default
  // window position (current topic turns + current `contextCount`).
  const { onReanchor } = useContextWindowAnchor(assistant, topic.id, updateAssistantSettings)

  const onPause = useCallback(async () => {
    await pauseMessages()
  }, [pauseMessages])

  const addNewTopic = useCallback(async () => {
    const newTopic = getDefaultTopic(assistant.id)

    try {
      // The ordinary topic must exist in SQLite with its
      // assistantId before any Redux exposure (persistence first).
      await ensureOrdinaryTopicOwnership(newTopic.id, assistant.id, newTopic.name, true)
    } catch (error) {
      logger.error('Failed to establish SQLite ownership for new topic', error as Error)
      return
    }

    if (assistant.defaultModel) {
      setModel(assistant.defaultModel)
    }

    addTopic(newTopic)
    setActiveTopic(newTopic)

    // A new topic starts empty and anchorless (empty topics have no anchor,
    // docs/adr/context-window.md I-1). The persisted anchor is established exactly
    // once when the first user message makes the topic non-empty, at the
    // default window position — it is never derived dynamically per render.

    setTimeoutTimer('addNewTopic', () => EventEmitter.emit(EVENT_NAMES.SHOW_TOPIC_SIDEBAR), 0)
  }, [addTopic, assistant, setActiveTopic, setModel, setTimeoutTimer])

  const handleRemoveKnowledgeBase = useCallback(
    (knowledgeBase: KnowledgeBase) => {
      const nextKnowledgeBases = assistant.knowledge_bases?.filter((kb) => kb.id !== knowledgeBase.id)
      updateAssistant({ ...assistant, knowledge_bases: nextKnowledgeBases })
      setSelectedKnowledgeBases(nextKnowledgeBases ?? [])
    },
    [assistant, setSelectedKnowledgeBases, updateAssistant]
  )

  useEffect(() => {
    actionsRef.current = {
      resizeTextArea,
      addNewTopic,
      onTextChange: setText
    }
  }, [resizeTextArea, addNewTopic, setText, actionsRef])

  useShortcut(
    'new_topic',
    () => {
      void addNewTopic()
      void EventEmitter.emit(EVENT_NAMES.SHOW_TOPIC_SIDEBAR)
      focusTextarea()
    },
    { preventDefault: true, enableOnFormTags: true }
  )

  useEffect(() => {
    const unsubscribes = [EventEmitter.on(EVENT_NAMES.ADD_NEW_TOPIC, addNewTopic)]

    return () => {
      unsubscribes.forEach((unsubscribe) => unsubscribe())
    }
  }, [addNewTopic])

  useEffect(() => {
    if (settledTopicId === topic.id) return
    if (loadedTopicMessages === undefined) {
      // Wait for SQLite load before settling expanded state so non-empty
      // topics do not flash expanded on switch.
      setIsExpanded(false)
      return
    }
    setSettledTopicId(topic.id)
    const isEmptyTopic = loadedTopicMessages.length === 0
    setIsExpanded(isEmptyTopic)
    if (isEmptyTopic && !document.querySelector('.topview-fullscreen-container')) {
      requestAnimationFrame(() => focusTextarea())
    }
  }, [topic.id, loadedTopicMessages, focusTextarea, settledTopicId])

  // TODO: Just use assistant.knowledge_bases as selectedKnowledgeBases. context state is overdesigned.
  useEffect(() => {
    setSelectedKnowledgeBases(assistant.knowledge_bases ?? [])
  }, [assistant.knowledge_bases, setSelectedKnowledgeBases])

  useEffect(() => {
    // Unit B: no model-name web-search auto-close. Built-in search availability
    // follows the current provider's explicit search adapter at request time
    // (missing adapter fails explicitly there); the user's toggle is preserved.
    // Clear web search provider if disabled
    // Removed targets (external websearch/MCP/memory) never re-enter the assistant here.

    // Auto-enable/disable image generation based on model capabilities
    if (isGenerateImageModel(model)) {
      if (isAutoEnableImageGenerationModel(model) && !assistant.enableGenerateImage) {
        updateAssistant({ ...assistant, enableGenerateImage: true })
      }
    } else if (assistant.enableGenerateImage) {
      updateAssistant({ ...assistant, enableGenerateImage: false })
    }
  }, [assistant, model, updateAssistant])

  // topContent: 所有顶部预览内容
  const topContent = (
    <>
      {selectedKnowledgeBases.length > 0 && (
        <KnowledgeBaseInput
          selectedKnowledgeBases={selectedKnowledgeBases}
          onRemoveKnowledgeBase={handleRemoveKnowledgeBase}
        />
      )}
    </>
  )

  // modelRow: 独立模型行 — 单模型选择器独占输入框顶部一行（图标 +
  // 当前模型名 + 下拉），不再挤占 28px 工具槽；对应 key 在工具栏中排除。
  const modelRow = config.showTools ? <MentionModelsButton assistant={assistant} /> : null

  // leftToolbar: 左侧工具栏 — 其余工具（模型选择器已独立成行，此处排除
  // mention_models，避免重复渲染）。分支选择已移到标题栏左上悬浮控件。
  const leftToolbar = config.showTools ? (
    <InputbarTools scope={scope} assistant={assistant} model={model} excludeKeys={['mention_models']} />
  ) : null

  // rightToolbar: 右侧工具栏
  const rightToolbar = (
    <>
      {tokenCountProps && (
        <TokenCount
          estimateTokenCount={tokenCountProps.estimateTokenCount}
          contextCount={tokenCountProps.contextCount}
          onReanchor={onReanchor}
        />
      )}
    </>
  )

  return (
    <InputbarCore
      scope={scope}
      placeholder={placeholderText}
      text={text}
      onTextChange={setText}
      textareaRef={textareaRef}
      height={customHeight}
      onHeightChange={setCustomHeight}
      resizeTextArea={resizeTextArea}
      focusTextarea={focusTextarea}
      isLoading={generating}
      supportedExts={supportedExts}
      onPause={onPause}
      handleSendMessage={sendMessage}
      leftToolbar={leftToolbar}
      rightToolbar={rightToolbar}
      modelRow={modelRow}
      topContent={topContent}
      expanded={isExpanded}
      onExpandedChange={setIsExpanded}
      focusPreparationReady={settledTopicId === topic.id}
    />
  )
}

export default Inputbar
