// import { InfoCircleOutlined } from '@ant-design/icons'
import { loggerService } from '@logger'
import { mutedAuxiliaryTextStyles, mutedIconForegroundStyles } from '@renderer/assets/styles/controlLuminance'
import ConfirmPopover from '@renderer/components/ConfirmPopover'
import { CopyIcon, DeleteIcon, EditIcon, RefreshIcon } from '@renderer/components/Icons'
import InspectMessagePopup from '@renderer/components/Popups/InspectMessagePopup'
import SaveToKnowledgePopup from '@renderer/components/Popups/SaveToKnowledgePopup'
import { SelectChatModelPopup } from '@renderer/components/Popups/SelectModelPopup'
import { isEmbeddingModel, isRerankModel } from '@renderer/config/models'
import type { MessageMenubarButtonId, MessageMenubarScope } from '@renderer/config/registry/messageMenubar'
import { DEFAULT_MESSAGE_MENUBAR_SCOPE, getMessageMenubarConfig } from '@renderer/config/registry/messageMenubar'
import { useMessageEditing } from '@renderer/context/MessageEditingContext'
import { type MessageAssistantConfig, useAssistantSettingsUpdater, withEmptyTopics } from '@renderer/hooks/useAssistant'
import { useMessageActionController } from '@renderer/hooks/useMessageActionController'
import { useMessageOperations } from '@renderer/hooks/useMessageOperations'
import { useEnableDeveloperMode, useMessageStyle, useSettings } from '@renderer/hooks/useSettings'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import useTranslate from '@renderer/hooks/useTranslate'
import { useAnchorGroupKey } from '@renderer/pages/home/Messages/anchorGroupContext'
import { getAssistantSettings } from '@renderer/services/AssistantService'
import { isMessageInContextTurn } from '@renderer/services/contextTurnService'
import { dbService } from '@renderer/services/db/DbService'
import { ChatDbResultError } from '@renderer/services/db/SqliteMessageDataSource'
import { getMessageTitle } from '@renderer/services/MessagesService'
import { translateText } from '@renderer/services/TranslateService'
import type { RootState } from '@renderer/store'
import store, { useAppDispatch } from '@renderer/store'
import { type messageBlocksSelectors, selectMessageBlocksByIds } from '@renderer/store/messageBlock'
import { selectIsMessageMutable } from '@renderer/store/newMessage'
import { isLoadedAnswerGroupMutable, resolveLoadedAnswerGroup } from '@renderer/store/routeAnswerGroup'
import { insertMessagesThunk, removeBlocksThunk } from '@renderer/store/thunk/messageThunk'
import { selectActiveBranchId, selectBranchNode } from '@renderer/store/topicBranch'
import { TraceIcon } from '@renderer/trace/pages/Component'
import type { Model, Topic, TranslateLanguage } from '@renderer/types'
import { type Message, type MessageBlock, MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { classNames } from '@renderer/utils'
import { abortCompletion } from '@renderer/utils/abortController'
import { isAbortError } from '@renderer/utils/error'
import { exportMessageAsMarkdown } from '@renderer/utils/export'
import { saveExportImage } from '@renderer/utils/exportFile'
import { removeTrailingDoubleSpaces } from '@renderer/utils/markdown'
import {
  findMainTextBlocks,
  findTranslationBlocks,
  findTranslationBlocksById,
  getMainTextContent,
  isAssistantInterruptedThinkingOnlyMessage
} from '@renderer/utils/messageUtils/find'
import { isNoModelError } from '@renderer/utils/noModelError'
import { ERR_NOT_FOUND } from '@shared/chatDb'
import type { MenuProps } from 'antd'
import { Dropdown, Tooltip } from 'antd'
import dayjs from 'dayjs'
import type { TFunction } from 'i18next'
import {
  Anchor,
  AtSign,
  Bug,
  Check,
  CirclePause,
  CopyPlus,
  Languages,
  Menu,
  MessageSquarePlus,
  Save,
  Split,
  ThumbsUp,
  Upload
} from 'lucide-react'
import type { Dispatch, FC, ReactNode, SetStateAction } from 'react'
import { Fragment, memo, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { shallowEqual, useSelector } from 'react-redux'
import styled from 'styled-components'

import { emitNewBranch, emitReferenceTopic, emitTrueBranch } from './messageBranch'
import MessageTokens from './MessageTokens'
import {
  captureDeletionSurvivorIntent,
  INTERACTION_REGION_CONTROLS,
  markInteractionLayoutDeferred,
  type RouteViewportCommands,
  settleInteractionLayoutDeferred,
  useOptionalRouteViewportCommands
} from './routeViewportContext'

const createTranslationAbortKey = (messageId: string) => `translation-abort-key:${messageId}`

const abortTranslation = (messageId: string) => {
  abortCompletion(createTranslationAbortKey(messageId))
}

interface Props {
  message: Message
  // Presentation configuration only (no topics subscription). Missing
  // degrades to no toolbar via the guard below (fail-closed, never throws).
  assistant: MessageAssistantConfig | undefined
  topic: Topic
  model?: Model
  isGrouped?: boolean
  isLastMessage: boolean
  isAssistantMessage: boolean
  messageContainerRef: React.RefObject<HTMLDivElement>
  setModel: (model: Model) => void
  onUpdateUseful?: (msgId: string) => void
  /**
   * Processing-only rendering: expose solely the assistant-regenerate action
   * (same selected response, continuous retry) while every other mutation
   * affordance stays hidden. The regenerate renderer keeps its own gates
   * (assistant-only, inherited rows hidden, confirm popover).
   */
  onlyAssistantRegenerate?: boolean
}

const logger = loggerService.withContext('MessageMenubar')

// ChatDb NOT_FOUND family for user-resend classification. ERR_NOT_FOUND is
// the project constant (value 'NOT_FOUND'); both spellings are accepted so a
// literal 'ERR_NOT_FOUND' code never falls through to the generic bucket.
const RESEND_NOT_FOUND_CODES = new Set([ERR_NOT_FOUND, 'NOT_FOUND', 'ERR_NOT_FOUND'])

function isMissingModelResendError(error: unknown): boolean {
  if (isNoModelError(error)) return true
  // Legacy production throw text from resendMessageThunk
  // ('Assistant model is not configured for resend'). Kept as a narrow
  // fallback so already-thrown errors still classify without fragile
  // locale-text matching.
  return error instanceof Error && error.message.includes('not configured for resend')
}

function isMissingUserResendError(error: unknown): boolean {
  return error instanceof ChatDbResultError && RESEND_NOT_FOUND_CODES.has(error.code)
}

function resolveResendErrorToastKey(error: unknown): string {
  if (isMissingModelResendError(error)) return 'message.error.enter.model'
  if (isMissingUserResendError(error)) return 'error.missing_user_message'
  return 'common.error'
}

type MessageOperationsHandlers = ReturnType<typeof useMessageOperations>

type MessageMenubarButtonContext = {
  assistant: MessageAssistantConfig
  blockEntities: ReturnType<typeof messageBlocksSelectors.selectEntities>
  confirmDeleteMessage: boolean
  confirmRegenerateMessage: boolean
  copied: boolean
  deleteMessageWithUndo: MessageOperationsHandlers['deleteMessageWithUndo']
  dropdownItems: MenuProps['items']
  enableDeveloperMode: boolean
  handleResendUserMessage: () => Promise<void>
  handleSetContextAnchor: () => void
  handleTraceUserMessage: () => void | Promise<void>
  handleTranslate: (language: TranslateLanguage) => Promise<void>
  hasTranslationBlocks: boolean
  isAssistantMessage: boolean
  isBubbleStyle: boolean
  isContextAnchor: boolean
  isGrouped?: boolean
  isEditable: boolean
  isLastMessage: boolean
  isTranslating: boolean
  isUserMessage: boolean
  // True when this message is inherited from another route of the same
  // logical topic (stable shared prefix). Inherited rows are immutable
  // locally: edit/delete/regenerate/translate renderers return null; Main
  // rejects.
  isInherited: boolean
  // True only when this message ID exactly equals the active branch's
  // fork-boundary anchorMessageId. The sole inherited-insert
  // exception (BRANCH-3): insert stays available at the fork anchor.
  isForkAnchor: boolean
  // True when a non-main active route has no matching branch node in the
  // catalog (unknown/stale/missing metadata). All branch-gated creation
  // actions hide fail-closed while set; Main stays final authority.
  isBranchMetadataMissing: boolean
  // BRANCH-12: group-level mutability for the loaded answer group this
  // message belongs to (every loaded assistant member owned through the
  // active route; reading the loaded user root never blocks). False
  // hides/disables group mutations
  // (mention-model append, useful toggle); Main stays final for
  // window-outside members. True for non-grouped messages.
  isGroupMutable: boolean
  message: Message
  onCopy: (e: React.MouseEvent) => void
  onEdit: () => void | Promise<void>
  onInsertMessages: () => void | Promise<void>
  onMentionModel: (e: React.MouseEvent) => void | Promise<void>
  onRegenerate: (e?: React.MouseEvent) => void | Promise<void>
  onTrueBranch: () => void | Promise<void>
  onUseful: (e: React.MouseEvent) => void
  removeMessageBlock: MessageOperationsHandlers['removeMessageBlock']
  setShowDeleteTooltip: Dispatch<SetStateAction<boolean>>
  showDeleteTooltip: boolean
  softHoverBg: boolean
  t: TFunction
  translateLanguages: TranslateLanguage[]
  // Shared route viewport owner (absent outside the provider). The delete action
  // uses it to capture the role-aware surviving-row hold before the rows are
  // removed; it never scrolls on its own.
  viewportCommands: RouteViewportCommands | null
}

type MessageMenubarButtonRenderer = (ctx: MessageMenubarButtonContext) => ReactNode | null

const MessageMenubarInner: FC<Omit<Props, 'assistant'> & { assistant: MessageAssistantConfig }> = (props) => {
  const {
    message,
    isGrouped,
    isLastMessage,
    isAssistantMessage,
    assistant,
    topic,
    model,
    messageContainerRef,
    onUpdateUseful,
    onlyAssistantRegenerate
  } = props
  const { t } = useTranslation()
  const [copied, setCopied] = useTemporaryValue(false, 2000)
  const translationAbortKey = createTranslationAbortKey(message.id)
  // remove confirm for regenerate; tooltip stays simple
  const [showDeleteTooltip, setShowDeleteTooltip] = useState(false)
  const { translateLanguages } = useTranslate()
  // const assistantModel = assistant?.model
  const { deleteMessageWithUndo, getTranslationUpdater, appendAssistantResponse, removeMessageBlock } =
    useMessageOperations(topic)
  const { resendUser, regenerateAssistant } = useMessageActionController()

  const { isBubbleStyle } = useMessageStyle()
  const { enableDeveloperMode } = useEnableDeveloperMode()
  const { confirmDeleteMessage, confirmRegenerateMessage } = useSettings()
  // Dispatcher-only updater: the configuration arrives as a prop, so this
  // consumer needs no entity subscription of its own (previously a second
  // whole-assistant subscription per message).
  const updateAssistantSettings = useAssistantSettingsUpdater(assistant.id)

  // Context-window anchor control for the single stable anchor-to-end model
  // (docs/adr/context-window.md §8). Clicking a message anchor is an explicit
  // move resolved by metadata-only `chatdb:resolve-context-closure`
  // (`detail: 'anchor'`) point/bounded reads in Main — no full-topic closure
  // materialization, no `selectLoadedMessagesForTopic` / `buildContextTurns`
  // authority decisions and no loaded-turn inference. The first `move`
  // (`messageId`) response is the authority determination: a different key
  // persists directly, while an echo of the still-current persisted key means
  // the currently anchored turn was clicked and re-anchors to the authority
  // default via a second `reanchor-default` call. Main never persists
  // settings; only a non-stale returned anchor is persisted (key removed on
  // empty). Transport failures preserve current settings. Metadata-only
  // anchor responses carry no messages/blocks and never enter normal Redux.
  // Settings derive purely from configuration (settings/defaultModel), so
  // they memoize on the stable config reference and survive topic-only
  // store changes without recompute. withEmptyTopics only satisfies the
  // Assistant-typed reader; topics are never consumed here.
  const assistantSettings = useMemo(() => getAssistantSettings(withEmptyTopics(assistant)), [assistant])
  const handleSetContextAnchor = useCallback(async () => {
    const assistantId = assistant.id
    const topicId = topic.id
    const clickedMessageId = message.id
    // Route-scoped anchor key: branch routes anchor under their own route
    // key (plain topicId for the main route). Reads resolve against the
    // active route and persist under the same key.
    let route: string | null = null
    try {
      route = selectActiveBranchId(store.getState(), topicId)
    } catch {
      route = null
    }
    const anchorKey = typeof route === 'string' && route.length > 0 ? `${topicId}:${route}` : topicId
    const preAnchor = assistantSettings.contextWindowAnchor?.[anchorKey]
    const preKey = preAnchor?.kind === 'active' ? preAnchor.groupKey : null
    const readFresh = () => {
      try {
        const assistants = store.getState().assistants.assistants
        const found = assistants.find((a) => a.id === assistantId) ?? withEmptyTopics(assistant)
        const settings = getAssistantSettings(found)
        const anchor = settings.contextWindowAnchor?.[anchorKey]
        const key = anchor?.kind === 'active' ? anchor.groupKey : null
        return { settings, key }
      } catch {
        return { settings: assistantSettings, key: preKey }
      }
    }
    const persistResolved = (
      fresh: { settings: typeof assistantSettings; key: string | null },
      resolved: string | null | undefined
    ) => {
      if (resolved === fresh.key) {
        return
      }
      if (resolved === null || resolved === undefined) {
        if (fresh.key === null) return
        const updated = { ...fresh.settings.contextWindowAnchor }
        delete updated[anchorKey]
        updateAssistantSettings({ contextWindowAnchor: updated })
        return
      }
      updateAssistantSettings({
        contextWindowAnchor: {
          ...fresh.settings.contextWindowAnchor,
          [anchorKey]: { kind: 'active', groupKey: resolved }
        }
      })
    }
    let moveResolved: string | null | undefined
    try {
      const response = await dbService.resolveContextClosure({
        topicId,
        branchId: route,
        intent: 'move',
        messageId: clickedMessageId,
        currentAnchorGroupKey: preKey,
        detail: 'anchor'
      })
      moveResolved = response.resolvedAnchorGroupKey
    } catch {
      return
    }
    const freshAfterMove = readFresh()
    if (freshAfterMove.key !== preKey) {
      return
    }
    if (moveResolved !== freshAfterMove.key) {
      persistResolved(freshAfterMove, moveResolved)
      return
    }
    const currentContextCount = freshAfterMove.settings.contextCount ?? null
    const baseline = freshAfterMove.key
    let defaultResolved: string | null | undefined
    try {
      const response = await dbService.resolveContextClosure({
        topicId,
        branchId: route,
        intent: 'reanchor-default',
        contextCount: currentContextCount,
        currentAnchorGroupKey: baseline,
        detail: 'anchor'
      })
      defaultResolved = response.resolvedAnchorGroupKey
    } catch {
      return
    }
    const freshAfterDefault = readFresh()
    if (freshAfterDefault.key !== preKey) {
      return
    }
    if (freshAfterDefault.key !== baseline) {
      return
    }
    if ((freshAfterDefault.settings.contextCount ?? null) !== currentContextCount) {
      return
    }
    persistResolved(freshAfterDefault, defaultResolved)
  }, [assistantSettings, topic.id, message.id, assistant, updateAssistantSettings])

  // Anchor-icon highlight: the button is active iff this message's
  // turn is the single resolved anchor of the context window. The resolved
  // anchor comes from the Messages-scoped projection of `computeContextInfo`
  // (`anchorGroupKey`) — NOT from persisted override/source state. The semantic
  // resolved anchor is universal; the exactly-one *visible* highlighted button
  // is a user-led UI invariant because this anchor button renders only on user
  // messages. The visual position may remain unchanged while origin (default vs
  // override) changes.
  const anchorGroupKey = useAnchorGroupKey()
  const isContextAnchor = useMemo(() => isMessageInContextTurn(message, anchorGroupKey), [message, anchorGroupKey])

  // const loading = useTopicLoading(topic)

  const isUserMessage = message.role === 'user'

  const dispatch = useAppDispatch()
  // Stable shared viewport command surface (never the versioned value): the
  // insert gesture's deferred-layout declaration/settlement goes to the SAME
  // in-place keeper that already arbitrates this row's region, so the row
  // never subscribes to viewport notifications.
  const viewportCommands = useOptionalRouteViewportCommands()
  // const processedMessage = useMemo(() => {
  //   if (message.role === 'assistant' && message.model && isReasoningModel(message.model)) {
  //     return withMessageThought(message)
  //   }
  //   return message
  // }, [message])

  const mainTextContent = useMemo(() => {
    // 只处理助手消息和来自推理模型的消息
    // if (message.role === 'assistant' && message.model && isReasoningModel(message.model)) {
    // return getMainTextContent(withMessageThought(message))
    // }
    return getMainTextContent(message)
  }, [message])

  const onCopy = useCallback(
    () => {
      const currentMessageId = message.id // from props
      const latestMessageEntity = store.getState().messages.entities[currentMessageId]

      let contentToCopy = ''
      if (latestMessageEntity) {
        contentToCopy = getMainTextContent(latestMessageEntity)
      } else {
        contentToCopy = getMainTextContent(message)
      }

      void navigator.clipboard.writeText(removeTrailingDoubleSpaces(contentToCopy.trimStart()))

      window.toast.success(t('message.copied'))
      setCopied(true)
    },
    [message, setCopied, t] // message is needed for message.id and as a fallback. t is for translation.
  )

  const onNewBranch = useCallback(async () => {
    // NEW_BRANCH contract is ID-based; the listener reports success/failure toasts
    // only after the async branch operation completes. Legacy Clone Topic
    // (clone-prefix) semantics are unchanged.
    await emitNewBranch(message.id)
  }, [message.id])

  const onReferenceTopic = useCallback(async () => {
    // NEW_REFERENCE_TOPIC contract is ID-based: the captured source endpoint.
    // This is a READ-ONLY source action (never writes the source, never grants
    // mutation); it does not share the true-branch/insert owned-only gate.
    await emitReferenceTopic(message.id)
  }, [message.id])

  // Bounded true-branch gating (BRANCH-3/7) is computed below from the
  // Main-authoritative capability + branch catalog; these refs let the
  // callbacks fail closed with zero calls when the button would hide.
  const trueBranchGateRef = useRef(false)
  const insertGateRef = useRef(false)

  const onTrueBranch = useCallback(async () => {
    // NEW_TRUE_BRANCH contract is ID-based (fork/anchor message ID); the
    // listener reports success/failure toasts only after completion. This
    // toolbar button is the ONLY true-branch creation method. Defense in
    // depth: inherited messages never emit (the button hides; Main rejects).
    if (!trueBranchGateRef.current) return
    await emitTrueBranch(message.id)
  }, [message.id])

  const onInsertMessages = useCallback(async () => {
    // Defense in depth: inherited non-fork-anchor messages never dispatch
    // (the button hides; the thunk precheck + Main guard reject).
    if (!insertGateRef.current) return
    // The durable rows land only after the authority round-trip below, so the
    // gesture's layout effect is DECLARED deferred on the shared viewport
    // owner: the same in-place keeper that holds this row's region then keeps
    // arbitration through the gap (an unchanged DOM is not a no-effect click)
    // and holds the clicked region when the pair arrives. No per-button
    // scrolling: the declaration only identifies the already-armed gesture.
    const deferred = markInteractionLayoutDeferred(
      viewportCommands?.controller,
      { kind: 'message', id: message.id },
      INTERACTION_REGION_CONTROLS
    )
    let applied = false
    try {
      await dispatch(insertMessagesThunk(topic.id, message.id, assistant.id))
      applied = true
      window.toast.success(t('chat.message.insert.success'))
    } finally {
      // `failed` drops the gesture fail-closed (no adopt, no snapshot); a
      // stale token never touches a newer gesture.
      settleInteractionLayoutDeferred(viewportCommands?.controller, deferred, applied ? 'applied' : 'failed')
    }
  }, [dispatch, topic.id, message.id, assistant.id, t, viewportCommands])

  const handleResendUserMessage = useCallback(async () => {
    // Event-time resend failures must never escape as unhandled rejections
    // from either the direct click or the Popconfirm confirm branch.
    // Privacy-safe: only stable IDs plus error name/code are logged, never
    // message content. Single toast per failure, classified by error kind:
    // missing model -> `message.error.enter.model` (ApiService parity),
    // ChatDb NOT_FOUND -> `error.missing_user_message`, all other
    // ChatDb/transport/local errors -> `common.error`.
    try {
      await resendUser({ topicId: topic.id, messageId: message.id })
    } catch (error) {
      const toastKey = resolveResendErrorToastKey(error)
      logger.error(
        `[handleResendUserMessage] Failed to resend ${topic.id}/${message.id} [${toastKey}]:`,
        error as Error
      )
      window.toast.error(t(toastKey))
    }
  }, [message.id, resendUser, t, topic.id])

  const { startEditing } = useMessageEditing()

  const onEdit = useCallback(async () => {
    startEditing(message.id)
  }, [message.id, startEditing])

  // LOCK-MENUBAR-002: Subscribe only to this message's blocks instead of the
  // whole entity map. `shallowEqual` prevents re-renders when an unrelated
  // streaming block commits to the store.
  const ownBlocks = useSelector((state: RootState) => selectMessageBlocksByIds(state, message.blocks), shallowEqual)

  // Derive a stable block-ID→entity map for consumers that still index by ID
  // (translate copy/close handlers, inspect-data handler).
  const blockEntities = useMemo(() => {
    const map: Record<string, MessageBlock> = {}
    for (const block of ownBlocks) {
      map[block.id] = block
    }
    return map
  }, [ownBlocks])

  const isTranslating = useMemo(() => {
    const translationBlock = ownBlocks.find((block) => block.type === MessageBlockType.TRANSLATION)
    return (
      translationBlock?.status === MessageBlockStatus.STREAMING ||
      translationBlock?.status === MessageBlockStatus.PROCESSING
    )
  }, [ownBlocks])

  const handleTranslate = useCallback(
    async (language: TranslateLanguage) => {
      if (isTranslating) return

      const messageId = message.id
      const translationUpdater = await getTranslationUpdater(messageId, language.langCode)
      if (!translationUpdater) return

      try {
        await translateText(mainTextContent, language, translationUpdater, translationAbortKey)
      } catch (error) {
        if (!isAbortError(error)) {
          window.toast.error(t('translate.error.failed'))
        }
        const translationBlocks = findTranslationBlocksById(message.id)
        logger.silly(`there are ${translationBlocks.length} translation blocks`)
        if (translationBlocks.length > 0) {
          const block = translationBlocks[0]
          logger.silly(`block`, block)
          if (!block.content) {
            void dispatch(removeBlocksThunk(message.topicId, message.id, [block.id]))
          }
        }
      }
    },
    [
      isTranslating,
      message.topicId,
      message.id,
      getTranslationUpdater,
      mainTextContent,
      translationAbortKey,
      t,
      dispatch
    ]
  )

  const handleTraceUserMessage = useCallback(async () => {
    if (message.traceId) {
      void window.api.trace.openWindow(
        message.topicId,
        message.traceId,
        true,
        message.role === 'user' ? undefined : message.model?.name
      )
    }
  }, [message])

  const menubarScope: MessageMenubarScope = topic?.type ?? DEFAULT_MESSAGE_MENUBAR_SCOPE
  const { buttonIds: configuredButtonIds, dropdownRootAllowKeys } = getMessageMenubarConfig(menubarScope)
  const buttonIds = onlyAssistantRegenerate
    ? configuredButtonIds.filter((buttonId) => buttonId === 'assistant-regenerate')
    : configuredButtonIds

  const isEditable = useMemo(() => {
    return findMainTextBlocks(message).length > 0 || isAssistantInterruptedThinkingOnlyMessage(message) // 使用 MCP Server 后会有大于一段 MatinTextBlock
  }, [message])

  // BRANCH-12 group capability for assistant answer members: every loaded
  // assistant member must be owned, otherwise group-mutating actions
  // (mention-model append, useful toggle) hide fail-closed. Reading the
  // loaded user root never blocks. Non-assistant messages and assistants
  // without a group key are unaffected. Computed before the More menu so the
  // overflow `useful` entry reuses the exact toolbar display conditions.
  const isGroupMutableForMenu = useSelector((state: RootState) => {
    try {
      if (message.role !== 'assistant' || typeof message.askId !== 'string' || message.askId.length === 0) return true
      const group = resolveLoadedAnswerGroup(state, topic.id, message.id)
      if (!group) return false
      return isLoadedAnswerGroupMutable(state, topic.id, group)
    } catch {
      return false
    }
  })

  const onUseful = useCallback(() => {
    // BRANCH-12: non-owned group useful toggles are inert (the menu entry
    // hides; this is defense-in-depth for keyboard/programmatic callers).
    if (!isGroupMutableForMenu) return
    onUpdateUseful?.(message.id)
  }, [isGroupMutableForMenu, message.id, onUpdateUseful])

  const dropdownItems = useMemo(() => {
    // More menu (overflow): Clone Topic stays; Translate moved here from
    // visible buttons; Edit/Insert moved OUT to visible
    // toolbar renderers (`assistant-edit`/`assistant-insert`). The grouped
    // assistant `useful` toggle also lives here (directly after Clone Topic),
    // never as a visible toolbar button.
    const showUsefulMenuItem = isAssistantMessage && (isGrouped ?? false) && isGroupMutableForMenu
    const items: MenuProps['items'] = [
      {
        label: <span data-testid="message-copy-topic-btn">{t('chat.message.copy_topic.label')}</span>,
        key: 'copy-topic',
        icon: <CopyPlus size={15} />,
        children: [
          {
            label: <span data-testid="message-copy-topic-copy-btn">{t('chat.message.copy_topic.copy.label')}</span>,
            key: 'copy-topic-copy',
            onClick: onNewBranch
          },
          {
            label: (
              <span data-testid="message-copy-topic-reference-btn">{t('chat.message.copy_topic.reference.label')}</span>
            ),
            key: 'copy-topic-reference',
            onClick: onReferenceTopic
          }
        ]
      },
      ...(showUsefulMenuItem
        ? [
            {
              label: (
                <span data-testid="msg-useful-menu-btn" data-selected={message.useful ? 'true' : 'false'}>
                  {t('chat.message.useful.label')}
                </span>
              ),
              key: 'useful',
              icon: message.useful ? (
                <ThumbsUp size={15} fill="var(--color-text-1)" strokeWidth={0} />
              ) : (
                <ThumbsUp size={15} />
              ),
              onClick: onUseful
            }
          ]
        : []),
      // Overflow stop: translate lives in the More menu, so while a
      // translation is streaming the entry itself becomes the stop action —
      // the only in-menu way to abort. Idle state keeps the language submenu.
      isTranslating
        ? {
            label: <span data-testid="message-translate-stop-menu-btn">{t('translate.stop')}</span>,
            key: 'translate',
            icon: <CirclePause size={15} />,
            onClick: () => abortTranslation(message.id)
          }
        : {
            label: <span data-testid="message-translate-menu-btn">{t('chat.translate')}</span>,
            key: 'translate',
            icon: <Languages size={15} />,
            children: [
              ...translateLanguages.map((item) => ({
                label: item.emoji + ' ' + item.label(),
                key: item.langCode,
                onClick: () => handleTranslate(item)
              }))
            ]
          },
      {
        label: t('chat.save.label'),
        key: 'save',
        icon: <Save size={15} />,
        children: [
          {
            label: t('chat.save.file.title'),
            key: 'file',
            onClick: () => {
              const fileName = dayjs(message.createdAt).format('YYYYMMDDHHmm') + '.md'
              void window.api.file.save(fileName, mainTextContent)
            }
          },
          {
            label: t('chat.save.knowledge.title'),
            key: 'knowledge',
            onClick: () => {
              void SaveToKnowledgePopup.showForMessage(message)
            }
          }
        ]
      },
      {
        label: t('chat.topics.export.title'),
        key: 'export',
        icon: <Upload size={15} />,
        children: [
          {
            label: t('chat.topics.copy.image'),
            key: 'img',
            onClick: async () => {
              // Shared snapshot sampling with the image file export: the
              // clipboard path only differs in how it consumes the capture.
              const { captureMessageExportImage } = await import('./topicExportImage')
              const result = await captureMessageExportImage({ message })
              if (result.status !== 'captured') return
              const blob = await (await fetch(result.dataUrl)).blob()
              await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
            }
          },
          {
            label: t('chat.topics.export.image'),
            key: 'image',
            onClick: async () => {
              const { captureMessageExportImage } = await import('./topicExportImage')
              const result = await captureMessageExportImage({ message })
              if (result.status !== 'captured') return
              const title = await getMessageTitle(message)
              const saved = await saveExportImage(title, result.dataUrl)
              if (saved) window.toast.success(t('chat.topics.export.image_saved'))
            }
          },
          {
            label: t('chat.topics.export.md.label'),
            key: 'markdown',
            onClick: () => exportMessageAsMarkdown(message)
          }
        ].filter(Boolean)
      }
    ].filter(Boolean)

    if (!dropdownRootAllowKeys || dropdownRootAllowKeys.length === 0) {
      return items
    }

    const allowSet = new Set(dropdownRootAllowKeys)
    return items.filter((item) => {
      if (!item || typeof item !== 'object') {
        return false
      }
      if ('type' in item && item.type === 'divider') {
        return false
      }
      if ('key' in item && item.key) {
        return allowSet.has(String(item.key))
      }
      return false
    })
  }, [
    dropdownRootAllowKeys,
    handleTranslate,
    isAssistantMessage,
    isGrouped,
    isGroupMutableForMenu,
    isTranslating,
    mainTextContent,
    message,
    messageContainerRef,
    onNewBranch,
    onReferenceTopic,
    onUseful,
    t,
    topic.name,
    translateLanguages
  ])

  const onRegenerate = useCallback(async () => {
    void regenerateAssistant({ topicId: topic.id, messageId: message.id })
  }, [regenerateAssistant, topic.id, message.id])

  // Unit B: mention-model filtering is never gated by vision metadata.
  // Ordinary chat is user-intent driven; endpoint/adapter encodability is
  // decided at send time. All non-embedding/rerank models stay mentionable.
  const mentionModelFilter = useMemo(() => {
    return (model: Model) => !isEmbeddingModel(model) && !isRerankModel(model)
  }, [])

  const onMentionModel = useCallback(async () => {
    const selectedModel = await SelectChatModelPopup.show({ model, filter: mentionModelFilter })
    if (!selectedModel) return
    void appendAssistantResponse(message, selectedModel, withEmptyTopics({ ...assistant, model: selectedModel }))
  }, [appendAssistantResponse, assistant, mentionModelFilter, message, model])

  const hasTranslationBlocks = useMemo(() => {
    const translationBlocks = findTranslationBlocks(message)
    return translationBlocks.length > 0
  }, [message])

  const softHoverBg = isBubbleStyle && isUserMessage
  const isUserBubbleStyleMessage = isBubbleStyle && isUserMessage
  const showMessageTokens = !isBubbleStyle || isAssistantMessage || isUserBubbleStyleMessage
  // Mutation capability is Main-authoritative per window (mutableMessageIds):
  // the renderer never guesses from branchId alone. Unknown/stale capability
  // is fail-closed (hidden), matching the Main guard. The `isInherited` prop
  // name is retained to reuse the existing hide/disable pattern with no new copy.
  const activeBranchIdForMenu = useSelector((state: RootState) => selectActiveBranchId(state, topic.id))
  const isMutableForMenu = useSelector((state: RootState) =>
    selectIsMessageMutable(state, topic.id, message.id, activeBranchIdForMenu)
  )
  const isInherited = !isMutableForMenu
  // Bounded fork-boundary metadata (BRANCH-3/7): the active branch node
  // carries the fork-boundary anchorMessageId. Unknown/stale/missing catalog
  // for a non-main route fails closed (both creation actions hide).
  const activeBranchNodeForMenu = useSelector((state: RootState) =>
    selectBranchNode(state, topic.id, activeBranchIdForMenu)
  )
  const isBranchMetadataMissing =
    activeBranchIdForMenu !== null && (activeBranchNodeForMenu == null || activeBranchNodeForMenu.topicId !== topic.id)
  const isForkAnchor =
    !isBranchMetadataMissing &&
    activeBranchIdForMenu !== null &&
    activeBranchNodeForMenu != null &&
    activeBranchNodeForMenu.anchorMessageId === message.id
  // True-branch is owner-only (BRANCH-7): unavailable on any inherited
  // message, including the fork anchor itself. Insert is owner-only except
  // the exact fork anchor among inherited refs (BRANCH-3 exception).
  const canTrueBranch = isAssistantMessage && isMutableForMenu && !isBranchMetadataMissing
  const canInsert = isAssistantMessage && !isBranchMetadataMissing && (isMutableForMenu || isForkAnchor)
  trueBranchGateRef.current = canTrueBranch
  insertGateRef.current = canInsert
  const buttonContext: MessageMenubarButtonContext = {
    assistant,
    blockEntities,
    confirmDeleteMessage,
    confirmRegenerateMessage,
    copied,
    deleteMessageWithUndo,
    dropdownItems,
    enableDeveloperMode,
    handleResendUserMessage,
    handleSetContextAnchor,
    handleTraceUserMessage,
    handleTranslate,
    hasTranslationBlocks,
    isAssistantMessage,
    isBubbleStyle,
    isContextAnchor,
    isEditable,
    isGrouped,
    isInherited,
    isForkAnchor,
    isBranchMetadataMissing,
    isGroupMutable: isGroupMutableForMenu,
    isLastMessage,
    isTranslating,
    isUserMessage,
    message,
    onCopy,
    onEdit,
    onInsertMessages,
    onMentionModel,
    onRegenerate,
    onTrueBranch,
    onUseful,
    removeMessageBlock,
    setShowDeleteTooltip,
    showDeleteTooltip,
    softHoverBg,
    t,
    translateLanguages,
    viewportCommands
  }

  return (
    <>
      {showMessageTokens && (
        <FooterMetadata className="message-footer-metadata">
          {(isUserBubbleStyleMessage || isAssistantMessage) && (
            <MessageTime>{dayjs(message?.updatedAt ?? message.createdAt).format('MM/DD HH:mm')}</MessageTime>
          )}
          {(isAssistantMessage || isUserBubbleStyleMessage) && message.usage && (
            <MetadataDot aria-hidden="true">·</MetadataDot>
          )}
          <MessageTokens message={message} />
        </FooterMetadata>
      )}
      <MenusBar className={classNames({ menubar: true, 'user-bubble-style': isUserBubbleStyleMessage })}>
        {buttonIds.map((buttonId) => {
          const renderFn = buttonRenderers[buttonId]
          if (!renderFn) {
            logger.warn(`No renderer registered for MessageMenubar button id: ${buttonId}`)
            return null
          }
          const element = renderFn(buttonContext)
          if (!element) {
            return null
          }
          return <Fragment key={buttonId}>{element}</Fragment>
        })}
      </MenusBar>
    </>
  )
}

const FooterMetadata = styled.div`
  display: flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  line-height: 26px;
  min-width: 0;

  .message-tokens {
    display: flex;
    align-items: center;
    height: 26px;
    line-height: 26px;
    ${mutedAuxiliaryTextStyles}
  }
`

const MessageTime = styled.div`
  flex-shrink: 0;
  font-size: 10px;
  height: 26px;
  line-height: 26px;
  ${mutedAuxiliaryTextStyles}
`

const MetadataDot = styled.span`
  flex-shrink: 0;
  font-size: 10px;
  height: 26px;
  line-height: 26px;
  ${mutedAuxiliaryTextStyles}
  user-select: none;
`

const MenusBar = styled.div`
  display: flex;
  flex-direction: row;
  justify-content: flex-end;
  align-items: center;
  gap: 3px;
  user-select: none;

  &.user-bubble-style {
    margin-top: 4px;
  }
`

const ActionButton = styled.div<{ $softHoverBg?: boolean }>`
  cursor: pointer;
  border-radius: 7px;
  display: flex;
  flex-direction: row;
  justify-content: center;
  align-items: center;
  width: 24px;
  height: 24px;
  ${mutedIconForegroundStyles}
  transition:
    background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
    color 0.16s cubic-bezier(0.22, 1, 0.36, 1),
    opacity 0.16s ease;
  &:hover {
    background-color: ${(props) => (props.$softHoverBg ? 'var(--color-list-item-hover)' : 'var(--color-list-item)')};
  }
  .anticon,
  .iconfont {
    cursor: pointer;
    font-size: 13px;
  }
  .lucide {
    width: 14px;
    height: 14px;
  }
  .icon-at {
    font-size: 14px;
  }
`

const buttonRenderers: Record<MessageMenubarButtonId, MessageMenubarButtonRenderer> = {
  'user-regenerate': ({
    message,
    confirmRegenerateMessage,
    handleResendUserMessage,
    setShowDeleteTooltip,
    t,
    isBubbleStyle
  }) => {
    if (message.role !== 'user') {
      return null
    }

    if (confirmRegenerateMessage) {
      return (
        <ConfirmPopover
          title={t('message.regenerate.confirm')}
          okButtonProps={{ danger: true }}
          onConfirm={() => handleResendUserMessage()}
          onOpenChange={(open) => open && setShowDeleteTooltip(false)}>
          <Tooltip title={t('common.regenerate')} mouseEnterDelay={0.8}>
            <ActionButton
              className="message-action-button"
              data-testid="msg-regenerate-btn"
              $softHoverBg={isBubbleStyle}>
              <RefreshIcon size={15} />
            </ActionButton>
          </Tooltip>
        </ConfirmPopover>
      )
    }

    return (
      <Tooltip title={t('common.regenerate')} mouseEnterDelay={0.8}>
        <ActionButton
          className="message-action-button"
          data-testid="msg-regenerate-btn"
          onClick={() => handleResendUserMessage()}
          $softHoverBg={isBubbleStyle}>
          <RefreshIcon size={15} />
        </ActionButton>
      </Tooltip>
    )
  },
  'user-edit': ({ message, onEdit, softHoverBg, t, isInherited }) => {
    if (message.role !== 'user') {
      return null
    }
    // Inherited shared rows are immutable locally (Main rejects).
    if (isInherited) {
      return null
    }

    return (
      <Tooltip title={t('common.edit')} mouseEnterDelay={0.8}>
        <ActionButton
          className="message-action-button"
          data-testid="msg-edit-btn"
          onClick={onEdit}
          $softHoverBg={softHoverBg}>
          <EditIcon size={15} />
        </ActionButton>
      </Tooltip>
    )
  },
  copy: ({ onCopy, softHoverBg, copied, t }) => (
    <Tooltip title={t('common.copy')} mouseEnterDelay={0.8}>
      <ActionButton
        className="message-action-button"
        data-testid="msg-copy-btn"
        onClick={onCopy}
        $softHoverBg={softHoverBg}>
        {!copied && <CopyIcon size={15} />}
        {copied && <Check size={15} color="var(--color-text-1)" />}
      </ActionButton>
    </Tooltip>
  ),
  'assistant-regenerate': ({
    isAssistantMessage,
    isInherited,
    confirmRegenerateMessage,
    onRegenerate,
    setShowDeleteTooltip,
    softHoverBg,
    t
  }) => {
    if (!isAssistantMessage) {
      return null
    }
    // Inherited shared rows are immutable locally (Main rejects).
    if (isInherited) {
      return null
    }

    if (confirmRegenerateMessage) {
      return (
        <ConfirmPopover
          title={t('message.regenerate.confirm')}
          okButtonProps={{ danger: true }}
          onConfirm={() => onRegenerate()}
          onOpenChange={(open) => open && setShowDeleteTooltip(false)}>
          <Tooltip title={t('common.regenerate')} mouseEnterDelay={0.8}>
            <ActionButton className="message-action-button" data-testid="msg-regenerate-btn" $softHoverBg={softHoverBg}>
              <RefreshIcon size={15} />
            </ActionButton>
          </Tooltip>
        </ConfirmPopover>
      )
    }

    return (
      <Tooltip title={t('common.regenerate')} mouseEnterDelay={0.8}>
        <ActionButton
          className="message-action-button"
          data-testid="msg-regenerate-btn"
          onClick={onRegenerate}
          $softHoverBg={softHoverBg}>
          <RefreshIcon size={15} />
        </ActionButton>
      </Tooltip>
    )
  },
  'assistant-mention-model': ({ isAssistantMessage, isGroupMutable, onMentionModel, softHoverBg, t }) => {
    if (!isAssistantMessage) {
      return null
    }
    // BRANCH-12: appending a multi-model answer creates an owned suffix row —
    // hide when any loaded assistant member is non-owned through the active
    // route. Reading the user root never blocks. Main stays final for
    // window-outside members.
    if (!isGroupMutable) {
      return null
    }

    return (
      <Tooltip title={t('message.mention.title')} mouseEnterDelay={0.8}>
        <ActionButton
          className="message-action-button"
          data-testid="assistant-mention-model"
          onClick={onMentionModel}
          $softHoverBg={softHoverBg}>
          <AtSign size={15} />
        </ActionButton>
      </Tooltip>
    )
  },
  translate: ({
    isUserMessage,
    isInherited,
    isTranslating,
    translateLanguages,
    handleTranslate,
    hasTranslationBlocks,
    message,
    blockEntities,
    removeMessageBlock,
    softHoverBg,
    t
  }) => {
    if (isUserMessage) {
      return null
    }

    // Inherited shared rows are immutable locally (Main rejects).
    if (isInherited) {
      return null
    }

    if (isTranslating) {
      return (
        <Tooltip title={t('translate.stop')} mouseEnterDelay={0.8}>
          <ActionButton
            className="message-action-button"
            onClick={() => {
              abortTranslation(message.id)
            }}
            $softHoverBg={softHoverBg}>
            <CirclePause size={15} />
          </ActionButton>
        </Tooltip>
      )
    }

    const items: MenuProps['items'] = [
      ...translateLanguages.map((item) => ({
        label: item.emoji + ' ' + item.label(),
        key: item.langCode,
        onClick: () => handleTranslate(item)
      })),
      ...(hasTranslationBlocks
        ? [
            { type: 'divider' as const },
            {
              label: '📋 ' + t('common.copy'),
              key: 'translate-copy',
              onClick: () => {
                const translationBlocks = message.blocks
                  .map((blockId) => blockEntities[blockId])
                  .filter((block) => block?.type === 'translation')

                if (translationBlocks.length > 0) {
                  const translationContent = translationBlocks
                    .map((block) => block?.content || '')
                    .join('\n\n')
                    .trim()

                  if (translationContent) {
                    void navigator.clipboard.writeText(translationContent)
                    window.toast.success(t('translate.copied'))
                  } else {
                    window.toast.warning(t('translate.empty'))
                  }
                }
              }
            },
            {
              label: '✖ ' + t('translate.close'),
              key: 'translate-close',
              onClick: () => {
                const translationBlocks = message.blocks
                  .map((blockId) => blockEntities[blockId])
                  .filter((block) => block?.type === 'translation')
                  .map((block) => block?.id)

                if (translationBlocks.length > 0) {
                  translationBlocks.forEach((blockId) => {
                    if (blockId) {
                      void removeMessageBlock(message.id, blockId)
                    }
                  })
                  window.toast.success(t('translate.closed'))
                }
              }
            }
          ]
        : [])
    ]

    return (
      <Dropdown
        menu={{
          style: {
            maxHeight: 250,
            overflowY: 'auto',
            backgroundClip: 'border-box'
          },
          items
        }}
        trigger={['click']}
        placement="top"
        arrow>
        <Tooltip title={t('chat.translate')} mouseEnterDelay={1.2}>
          <ActionButton className="message-action-button" $softHoverBg={softHoverBg}>
            <Languages size={15} />
          </ActionButton>
        </Tooltip>
      </Dropdown>
    )
  },
  useful: () => {
    // The grouped-assistant `useful` toggle lives in the More menu
    // (dropdownItems `useful` entry, directly after Clone Topic). The visible
    // toolbar never renders it. This stub stays so the stable button id keeps
    // a registered renderer; the registry no longer lists it as visible.
    return null
  },
  'true-branch': ({ isAssistantMessage, isInherited, isBranchMetadataMissing, onTrueBranch, softHoverBg, t }) => {
    // Visible assistant-message toolbar button, immediately left of Delete
    // (registry order). The ONLY true-branch creation method: forks a
    // local-only lineage branch at this owned (anchor) message. BRANCH-7
    // owner-only anchors: hidden on any inherited message (including the
    // fork anchor itself) and on unknown/stale/missing branch metadata;
    // Main rejects inherited anchors fail-closed. No edit-and-branch.
    if (!isAssistantMessage) {
      return null
    }
    if (isInherited || isBranchMetadataMissing) {
      return null
    }

    return (
      <Tooltip title={t('chat.message.true_branch.label')} mouseEnterDelay={0.8}>
        <ActionButton
          className="message-action-button"
          data-testid="msg-true-branch-btn"
          onClick={onTrueBranch}
          $softHoverBg={softHoverBg}>
          <Split size={15} />
        </ActionButton>
      </Tooltip>
    )
  },
  'assistant-insert': ({
    isAssistantMessage,
    isInherited,
    isForkAnchor,
    isBranchMetadataMissing,
    onInsertMessages,
    softHoverBg,
    t
  }) => {
    // Visible assistant-message toolbar button between Branch and Delete
    // (registry order). BRANCH-3 bounded insertion: hidden on inherited
    // messages except the exact active-branch fork anchor (the sole
    // fork-boundary insertion exception); hidden on unknown/stale/missing
    // branch metadata. Main guard stays final authority.
    if (!isAssistantMessage) {
      return null
    }
    if (isBranchMetadataMissing) {
      return null
    }
    if (isInherited && !isForkAnchor) {
      return null
    }
    return (
      <Tooltip title={t('chat.message.insert.label')} mouseEnterDelay={0.8}>
        <ActionButton
          className="message-action-button"
          data-testid="msg-insert-btn"
          onClick={onInsertMessages}
          $softHoverBg={softHoverBg}>
          <MessageSquarePlus size={15} />
        </ActionButton>
      </Tooltip>
    )
  },
  'assistant-edit': ({ isAssistantMessage, isEditable, isInherited, onEdit, softHoverBg, t }) => {
    // Visible assistant-message toolbar button between Insert and Delete
    // (registry order). Respects inherited-message immutability like the
    // other mutating actions: hidden where existing guards require.
    if (!isAssistantMessage) {
      return null
    }
    if (isInherited) {
      return null
    }
    if (!isEditable) {
      return null
    }
    return (
      <Tooltip title={t('common.edit')} mouseEnterDelay={0.8}>
        <ActionButton
          className="message-action-button"
          data-testid="msg-assistant-edit-btn"
          onClick={onEdit}
          $softHoverBg={softHoverBg}>
          <EditIcon size={15} />
        </ActionButton>
      </Tooltip>
    )
  },
  delete: ({
    confirmDeleteMessage,
    deleteMessageWithUndo,
    isInherited,
    message,
    setShowDeleteTooltip,
    showDeleteTooltip,
    softHoverBg,
    t,
    viewportCommands
  }) => {
    // Inherited shared rows are immutable locally (Main rejects).
    if (isInherited) {
      return null
    }
    const deleteTooltip = (
      <Tooltip
        title={t('common.delete')}
        mouseEnterDelay={1}
        open={showDeleteTooltip}
        onOpenChange={setShowDeleteTooltip}>
        <DeleteIcon size={15} />
      </Tooltip>
    )

    const handleDeleteMessage = async () => {
      abortTranslation(message.id)
      // Same-route delete geometry: capture the role-aware adjacent survivor
      // BEFORE the rows are removed (the clicked footer disappears with its own
      // row, so it can never be the handoff baseline). A user message is deleted
      // together with its replies, so the surviving message ABOVE keeps its
      // visual position and the content below moves up; an assistant message is
      // deleted alone, so the surviving message BELOW keeps its visual position.
      // Both go through the shared viewport keeper — no per-button scrolling.
      captureDeletionSurvivorIntent(viewportCommands?.controller, message)
      // The rows land only after the authority round-trip, so the gesture's
      // layout effect is declared deferred on the same shared owner (an
      // unchanged DOM mid-flight is not a no-effect click).
      const deferred = markInteractionLayoutDeferred(
        viewportCommands?.controller,
        { kind: 'message', id: message.id },
        INTERACTION_REGION_CONTROLS
      )
      let applied = false
      try {
        await deleteMessageWithUndo(message)
        applied = true
      } finally {
        // `failed` drops the gesture fail-closed (no adopt, no snapshot); a
        // stale token never touches a newer gesture.
        settleInteractionLayoutDeferred(viewportCommands?.controller, deferred, applied ? 'applied' : 'failed')
      }
    }

    if (confirmDeleteMessage) {
      return (
        <ConfirmPopover
          title={t('message.message.delete.content')}
          okButtonProps={{ danger: true }}
          onConfirm={async () => await handleDeleteMessage()}
          onOpenChange={(open) => open && setShowDeleteTooltip(false)}>
          <ActionButton
            className="message-action-button"
            data-testid="message-delete-button"
            $softHoverBg={softHoverBg}>
            {deleteTooltip}
          </ActionButton>
        </ConfirmPopover>
      )
    }

    return (
      <ActionButton
        className="message-action-button"
        data-testid="message-delete-button"
        onClick={async () => await handleDeleteMessage()}
        $softHoverBg={softHoverBg}>
        {deleteTooltip}
      </ActionButton>
    )
  },
  trace: ({ enableDeveloperMode, message, handleTraceUserMessage, t }) => {
    if (!enableDeveloperMode || !message.traceId) {
      return null
    }

    return (
      <Tooltip title={t('trace.label')} mouseEnterDelay={0.8}>
        <ActionButton className="message-action-button" onClick={() => handleTraceUserMessage()}>
          <TraceIcon size={16} className={'lucide lucide-trash'} />
        </ActionButton>
      </Tooltip>
    )
  },
  'inspect-data': ({ message, blockEntities, enableDeveloperMode }) => {
    if (!enableDeveloperMode) {
      return null
    }

    const handleInspect = () => {
      const blocks = message.blocks.map((blockId) => blockEntities[blockId]).filter(Boolean)
      void InspectMessagePopup.show({
        title: `Message: ${message.id}`,
        message,
        blocks
      })
    }

    return (
      <Tooltip title="Inspect Data (Dev)" mouseEnterDelay={0.8}>
        <ActionButton className="message-action-button" onClick={handleInspect}>
          <Bug size={15} />
        </ActionButton>
      </Tooltip>
    )
  },
  'context-anchor': ({ isContextAnchor, isUserMessage, handleSetContextAnchor, softHoverBg, t }) => {
    if (!isUserMessage) {
      return null
    }

    return (
      <Tooltip title={t('chat.message.set_context_anchor')} mouseEnterDelay={0.8}>
        <ActionButton
          className="message-action-button"
          data-testid="context-anchor-btn"
          data-context-anchor-active={isContextAnchor ? 'true' : 'false'}
          onClick={handleSetContextAnchor}
          $softHoverBg={softHoverBg}>
          <Anchor size={15} style={isContextAnchor ? { color: 'var(--color-text-1)' } : undefined} />
        </ActionButton>
      </Tooltip>
    )
  },
  'more-menu': ({ isUserMessage, dropdownItems, softHoverBg }) => {
    if (isUserMessage) {
      return null
    }

    return (
      <Dropdown menu={{ items: dropdownItems }} trigger={['click']} placement="topRight">
        <ActionButton className="message-action-button" data-testid="message-more-menu-btn" $softHoverBg={softHoverBg}>
          <Menu size={19} />
        </ActionButton>
      </Dropdown>
    )
  }
}

/**
 * Shared fail-closed precondition: a message row whose assistant is not in the
 * current assistant projection (transiently during assistant deletion before
 * the async topic/message cleanup, cross-window sync, or inconsistent local
 * data) renders no toolbar instead of throwing on `.id`. The lazy shell must
 * use the same precondition, otherwise it would invent footer geometry where
 * the real menubar renders nothing.
 */
const hasResolvedAssistant = (assistant: Props['assistant']): assistant is MessageAssistantConfig => Boolean(assistant)

const MessageMenubar: FC<Props> = (props) => {
  const assistant = props.assistant
  if (!hasResolvedAssistant(assistant)) return null
  return <MessageMenubarInner {...props} assistant={assistant} />
}

/**
 * Geometry-identical, interaction-free stand-in for the menubar before the
 * row's support layer is mounted. It reuses the real layout primitives
 * (FooterMetadata / MenusBar / ActionButton) so the footer footprint is
 * derived from the same CSS as the real toolbar instead of a hard-coded
 * height: the metadata row keeps its fixed 26px, the menus bar keeps one
 * 24px action-slot, and the bubble-style margin stays conditional exactly
 * as in MessageMenubarInner.
 */
export const MessageMenubarShell: FC<{
  message: Message
  isAssistantMessage: boolean
  assistant: Props['assistant']
}> = memo(({ message, isAssistantMessage, assistant }) => {
  const { isBubbleStyle } = useMessageStyle()
  if (!hasResolvedAssistant(assistant)) return null
  // Mirror the real menubar exactly: role is derived from the message, not
  // from !isAssistantMessage (a system row is neither user nor assistant).
  const isUserMessage = message.role === 'user'
  const isUserBubbleStyleMessage = isBubbleStyle && isUserMessage
  const showMessageTokens = !isBubbleStyle || isAssistantMessage || isUserBubbleStyleMessage
  return (
    <>
      {showMessageTokens && <FooterMetadata className="message-footer-metadata" aria-hidden="true" />}
      <MenusBar
        className={classNames({ menubar: true, 'user-bubble-style': isUserBubbleStyleMessage })}
        aria-hidden="true">
        <ActionButton aria-hidden="true" />
      </MenusBar>
    </>
  )
})

export default memo(MessageMenubar)
