/**
 * @deprecated Scheduled for removal in v2.0.0
 * --------------------------------------------------------------------------
 * ⚠️ NOTICE: V2 DATA&UI REFACTORING (by 0xfullex)
 * --------------------------------------------------------------------------
 * STOP: Feature PRs affecting this file are currently BLOCKED.
 * Only critical bug fixes are accepted during this migration phase.
 *
 * This file is being refactored to v2 standards.
 * Any non-critical changes will conflict with the ongoing work.
 *
 * 🔗 Context & Status:
 * - Contribution Hold: https://github.com/CherryHQ/cherry-studio/issues/10954
 * - v2 Refactor PR   : https://github.com/CherryHQ/cherry-studio/pull/10162
 * --------------------------------------------------------------------------
 */
import { loggerService } from '@logger'
import { AiSdkToChunkAdapter } from '@renderer/aiCore/chunk/AiSdkToChunkAdapter'
import { INITIAL_MESSAGES_COUNT } from '@renderer/config/constant'
import { getModel } from '@renderer/hooks/useModel'
import {
  anchorKeyForRoute,
  ensureTopicAnchorEstablished,
  transferAnchorsWithAuthorityGroupKeys
} from '@renderer/services/anchorService'
import { transformMessagesAndFetch } from '@renderer/services/ApiService'
import {
  type AssistantExecutionIdentity,
  attachAssistantExecutionAbort,
  claimAssistantExecutionForStart,
  clearAssistantExecutionIfLatest,
  createAssistantExecutionIdentity,
  getLatestAssistantExecution,
  installAcceptedAssistantExecution,
  installInitialAssistantExecution
} from '@renderer/services/assistantExecutionMirror'
import { getAssistantSettings } from '@renderer/services/AssistantService'
import { pushBranchCreateAction, pushBranchMoveAction } from '@renderer/services/branchOperationHistory'
import type { AuthorityUserSnapshot } from '@renderer/services/ConversationService'
import { dbService } from '@renderer/services/db'
import { createSendDiagnosticsContext, type SendDiagnosticsContext } from '@renderer/services/db/sendTimingDiagnostics'
import { ChatDbResultError } from '@renderer/services/db/SqliteMessageDataSource'
import { consumeFileCleanupResult } from '@renderer/services/db/topicTrashLifecycle'
import type {
  BlockWriteMirrorOptions,
  BlockWriteRouteContext,
  MessageWriteOptions,
  UpdateAckPersistedHook
} from '@renderer/services/db/types'
import { registerExecutionOverlay } from '@renderer/services/executionOverlayRegistry'
import { BlockManager } from '@renderer/services/messageStreaming/BlockManager'
import { createCallbacks } from '@renderer/services/messageStreaming/callbacks'
import { createAssistantExecutionState } from '@renderer/services/messageStreaming/executionState'
import {
  cancelBlockEverywhere,
  type ResolvedWriteTarget,
  StreamWriteScheduler
} from '@renderer/services/messageStreaming/streamWriteScheduler'
import { WriteBarrier } from '@renderer/services/messageStreaming/writeBarrier'
import {
  notifyUnavailableAttachmentsSkipped,
  resolveTriggerAttachmentAvailability
} from '@renderer/services/requestAttachmentAvailability'
import { buildBlockOverlay } from '@renderer/services/requestBlockOverlay'
import {
  recordResidentReadDiscard,
  recordResidentReadHit,
  recordResidentReadMiss,
  recordStagedLatency
} from '@renderer/services/residentReadDiagnostics'
import { endSpan } from '@renderer/services/SpanManagerService'
import { createStreamProcessor, type StreamProcessorCallbacks } from '@renderer/services/StreamProcessingService'
import { estimateUserPromptUsage } from '@renderer/services/TokenService'
import {
  captureDeletionGeneration,
  getDeletionGeneration,
  isDeletionStale
} from '@renderer/services/topicDeletionInvalidation'
import { isValidWindowResponse } from '@renderer/services/windowCoverage'
import store from '@renderer/store'
import { updateAssistantSettings } from '@renderer/store/assistants'
import { updateTopicUpdatedAt } from '@renderer/store/topicActivity'
import { type Assistant, type ContextWindowAnchor, type FileMetadata, type Model, type Topic } from '@renderer/types'
import { ChunkType } from '@renderer/types/chunk'
import type { GroupAnchor, StagedCutSourceProjection } from '@renderer/types/editMode'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import {
  AssistantMessageStatus,
  MessageBlockStatus,
  MessageBlockType,
  UserMessageStatus
} from '@renderer/types/newMessage'
import type { TopicSegment } from '@renderer/types/topicSegment'
import { uuid } from '@renderer/utils'
import { addAbortController, removeAbortController } from '@renderer/utils/abortController'
import type { PreparedEditSelection } from '@renderer/utils/editSelectionPreparation'
import { createAssistantMessage, createTranslationBlock } from '@renderer/utils/messageUtils/create'
import { NO_MODEL_ERROR_NAME } from '@renderer/utils/noModelError'
import { getTopicQueue, hasTopicPendingRequests, waitForTopicQueue } from '@renderer/utils/queue'
import { convergeTopicSegmentCatalog } from '@renderer/utils/topicSegmentCatalog'
import { runTopicWindowRead } from '@renderer/utils/windowReadQueue'
import type {
  AppendMessageResponse,
  DeleteMessagesWithDependentsResponse,
  FetchMessagesWindowMeta,
  FetchMessagesWindowRequest,
  FetchMessagesWindowResponse,
  FetchMessagesWindowStructure,
  FileCleanupResult,
  InheritanceBoundarySnapshot,
  JsonObject,
  MoveContextAnchorInheritanceInput,
  SemanticModelSnapshot,
  SemanticResendResponse,
  StreamWriteDiagnostics,
  UpdateMessageAndBlocksResponse,
  UpdateMessageUsageSource
} from '@shared/chatDb'
import type { HistoryReferenceMeta } from '@shared/chatDb'
import { type ChatDbResult, ERR_SUPERSEDED, isSupersededFailure } from '@shared/chatDb'
import { defaultAppHeaders } from '@shared/utils'
import type { TextStreamPart } from 'ai'
import { t } from 'i18next'

import {
  markClosureContentMirror,
  markClosureReadOnly,
  withAuthorityHandled,
  withClosureTopics
} from '../closureOwnership'
import type { AppDispatch, RootState } from '../index'
import { removeManyBlocks, updateOneBlock, upsertManyBlocks, upsertOneBlock } from '../messageBlock'
import { newMessagesActions, selectLoadedMessagesForTopic } from '../newMessage'
import {
  bumpGeneration,
  publishResidentComplete,
  publishWindowBoundary,
  selectGeneration,
  selectResidentEntry
} from '../residentRegistry'
import {
  isMutableForActiveRoute,
  requireAnswerGroupForMember,
  requireLoadedAnswerMembersMutable
} from '../routeAnswerGroup'
import {
  branchesReceived,
  catalogFetchStarted,
  selectActiveBranchId,
  selectBranchNode,
  selectCatalogFetchSeq,
  selectCatalogRevision,
  selectRouteGeneration
} from '../topicBranch'
import { replaceSegmentsForTopic } from '../topicSegment'
// import {
//   bulkAddBlocksV2,
//   deleteMessageFromDBV2,
//   deleteMessagesFromDBV2,
//   loadTopicMessagesThunkV2,
//   saveMessageAndBlocksToDBV2,
//   updateBlocksV2,
//   updateFileCountV2,
//   updateMessageV2,
//   updateSingleBlockV2
// } from './messageThunk.v2'

const logger = loggerService.withContext('MessageThunk')

/**
 * Active route + Main-authoritative window capability prechecks (BRANCH-9/12).
 * Canonical definitions live in `../routeAnswerGroup` (group-level answer
 * capability shares the same single-message base); re-exported here so
 * existing thunk/UI import paths keep working. The Main guard remains the
 * final authority in every path.
 */
export { activeRouteOf, isMutableForActiveRoute, requireMutableForActiveRoute } from '../routeAnswerGroup'
import { activeRouteOf, requireMutableForActiveRoute } from '../routeAnswerGroup'

/**
 * Maximum cadence/throttle window for per-block Redux/persistence updates
 * (LOCK-STREAM-CADENCE-001). Kept as a distinct named constant from the
 * Markdown parse cadence (MARKDOWN_PARSE_CADENCE_MS) so each gate can evolve
 * independently. Actual update cadence depends on chunk arrival timing,
 * throttle implementation, and commit scheduling — not all updates within
 * this window will produce a visible state change.
 */
const BLOCK_UPDATE_THROTTLE_MS = 50

const finishTopicLoading = async (topicId: string) => {
  // Queue-idle owner: wait for the topic queue to drain, then re-check
  // busy-ness with the non-creating `hasTopicPendingRequests` in the same
  // synchronous segment as the release below — a task admitted at the idle
  // boundary (possibly from a microtask queued after the wait resumed, on a
  // freshly reclaimed replacement queue) is waited on too and cannot lose
  // its loading state to this finish. When no task was ever queued
  // (nothing-sendable), the first check already passes and the release below
  // is unchanged. Checking via `getTopicQueue` here would recreate a
  // just-reclaimed empty queue, so this path must not fetch one.
  while (true) {
    await waitForTopicQueue(topicId)
    if (!hasTopicPendingRequests(topicId)) break
  }
  store.dispatch(newMessagesActions.setTopicLoading({ topicId, loading: false }))
  store.dispatch(newMessagesActions.setTopicFulfilled({ topicId, fulfilled: true }))
}

/**
 * Resend execution attempt threading (SYNC-DATA-055 issuer slice, F1).
 *
 * The Main-authoritative attempt id returned by `resetMessagesForResend` is
 * captured into the resend/regenerate execution closure
 * (`fetchAndProcessAssistantResponseImpl`) as an immutable value and threaded
 * explicitly through BlockManager/callbacks/save helpers: every DB write the
 * execution produces carries exactly that id. No messageId-keyed lookup is
 * used as a write-path source, so a superseded execution's residual writes
 * keep carrying their own (now stale) id and fail closed in Main instead of
 * adopting the superseding execution's id. Ordinary executions pass
 * `undefined` (carrier omitted).
 */

/**
 * Attempt facts carried on Main acknowledgment mappings
 * (`ResendAttemptMapping`): `attemptId`, the per-connection monotonic
 * `attemptRevision` (positive safe integer), and that connection's
 * `attemptEpoch` UUID. Reset responses carry them in `attempts[]`; the
 * append ack carries a single optional `attempt` (genuinely inserted
 * assistant only) and the insert-after-anchor ack an optional `attempts[]`
 * (genuinely inserted assistants only). Mappings without a positive safe
 * revision or a non-empty epoch are unusable and never bootstrapped.
 */
type ParsedAttemptMapping = { attemptId: string; attemptRevision: number; attemptEpoch: string }

/**
 * A mapping is usable only with ALL Main fields present and valid (mirroring
 * the shared contract): non-empty `attemptId`, positive safe-integer
 * `attemptRevision`, and a non-empty `attemptEpoch` (≤256 chars, no `:` , no
 * lone surrogates). Anything else — including legacy attemptId-only mocks —
 * is unusable: callers fail closed, never fall back to arrival order.
 */
const parseAttemptMappingEntry = (entry: unknown): ParsedAttemptMapping | undefined => {
  if (!entry || typeof entry !== 'object') return undefined
  const rec = entry as Record<string, unknown>
  const attemptId = typeof rec.attemptId === 'string' && rec.attemptId.length > 0 ? rec.attemptId : undefined
  if (!attemptId) return undefined
  const attemptRevision = rec.attemptRevision
  if (typeof attemptRevision !== 'number' || !Number.isSafeInteger(attemptRevision) || attemptRevision < 1) {
    return undefined
  }
  const attemptEpoch = rec.attemptEpoch
  if (
    typeof attemptEpoch !== 'string' ||
    attemptEpoch.length < 1 ||
    attemptEpoch.length > 256 ||
    attemptEpoch.includes(':') ||
    /[\uD800-\uDFFF]/.test(attemptEpoch)
  ) {
    return undefined
  }
  return { attemptId, attemptRevision, attemptEpoch }
}

const parseAttemptMappings = (attempts: unknown): Map<string, ParsedAttemptMapping> => {
  const byMessage = new Map<string, ParsedAttemptMapping>()
  if (!Array.isArray(attempts)) return byMessage
  for (const entry of attempts) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const parsed = parseAttemptMappingEntry(rec)
    if (typeof rec.messageId !== 'string' || rec.messageId.length === 0 || !parsed) continue
    byMessage.set(rec.messageId, parsed)
  }
  return byMessage
}

/**
 * Consume the Main-minted initial attempt from an append/insert ack for one
 * message: the append ack's singular `attempt` mapping (bound to this
 * message) or the insert ack's `attempts[]` mapping. Returns undefined when
 * the ack carries no usable mapping for this message.
 */
const initialAttemptFromAck = (ack: unknown, messageId: string): ParsedAttemptMapping | undefined => {
  if (!ack || typeof ack !== 'object') return undefined
  const rec = ack as Record<string, unknown>
  const mapped = parseAttemptMappings(rec.attempts).get(messageId)
  if (mapped) return mapped
  if (rec.attempt && typeof rec.attempt === 'object') {
    const nestedRec = rec.attempt as Record<string, unknown>
    // A singular attempt bound to another message never binds this one.
    if (nestedRec.messageId !== undefined && nestedRec.messageId !== messageId) return undefined
    return parseAttemptMappingEntry(rec.attempt)
  }
  return undefined
}

const identityFromAttemptMapping = (
  topicId: string,
  messageId: string,
  mapping: ParsedAttemptMapping
): AssistantExecutionIdentity =>
  createAssistantExecutionIdentity(topicId, messageId, mapping.attemptId, mapping.attemptRevision, mapping.attemptEpoch)

/**
 * Superseded-failure check for Main TEMP-authority rejections
 * (`SUPERSEDED_ERROR`, reasons `superseded` | `unknown-attempt` |
 * `attempt-message-mismatch`): the shared `isSupersededFailure` guard for
 * result-shaped failures, plus the thrown-error spelling (`code`/`details`)
 * the data source surfaces. Either way a stale execution exits normally
 * (no error/toast/loading release).
 */
const isSupersededError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false
  if (isSupersededFailure(error as ChatDbResult<unknown>)) return true
  const rec = error as Record<string, unknown>
  if (rec.code === ERR_SUPERSEDED || rec.name === ERR_SUPERSEDED) return true
  const details = rec.details as Record<string, unknown> | undefined
  return details?.code === ERR_SUPERSEDED
}

/**
 * Supersession signal thrown by a stale execution's final-save door instead
 * of a dummy success: the continuation must never interpret an unpublished
 * terminal as committed. The fetch outer catch recognizes it (stale or
 * `isSupersededError`) and exits normally — no toast, no loading release.
 */
const supersededExecutionError = (): Error => {
  const error = new Error('Assistant execution superseded before final persist') as Error & { code?: string }
  error.name = ERR_SUPERSEDED
  error.code = ERR_SUPERSEDED
  return error
}

/**
 * A usable Main-minted execution identity: bound attempt id plus the
 * per-connection revision/epoch facts, addressed to this exact message.
 * Anything less (missing attempt, legacy id-only mapping, cross-message
 * identity) is not executable — no real generation may run under a
 * renderer-local/no-id fallback that a later reset cannot supersede.
 */
const hasUsableMintedIdentity = (
  identity: AssistantExecutionIdentity | undefined,
  topicId: string,
  messageId: string
): identity is AssistantExecutionIdentity =>
  !!identity &&
  identity.topicId === topicId &&
  identity.messageId === messageId &&
  typeof identity.attemptId === 'string' &&
  identity.attemptId.length > 0 &&
  typeof identity.attemptRevision === 'number' &&
  Number.isSafeInteger(identity.attemptRevision) &&
  identity.attemptRevision >= 1 &&
  typeof identity.attemptEpoch === 'string' &&
  identity.attemptEpoch.length >= 1 &&
  identity.attemptEpoch.length <= 256 &&
  !identity.attemptEpoch.includes(':') &&
  !/[\uD800-\uDFFF]/u.test(identity.attemptEpoch)

// TODO: 后续可以将db操作移到Listener Middleware中
// export const saveMessageAndBlocksToDB = async (message: Message, blocks: MessageBlock[], messageIndex: number = -1) => {
//   return saveMessageAndBlocksToDBV2(message.topicId, message, blocks, messageIndex)
// }

const updateExistingMessageAndBlocksInDB = async (
  updatedMessage: Partial<Message> & Pick<Message, 'id' | 'topicId'>,
  updatedBlocks: MessageBlock[],
  resendAttemptId?: string,
  branchId?: string | null
) => {
  try {
    // An explicitly pinned null addresses the main route and is never
    // re-resolved; only an absent route falls back to the active route.
    const route = branchId === undefined ? activeRouteOf(store.getState, updatedMessage.topicId) : branchId
    // Always update blocks if provided
    if (updatedBlocks.length > 0) {
      // The block-only channel is addressed by the same route as the message
      // patch: an explicitly pinned stream route (source background execution)
      // is preserved instead of re-resolving the active route at write time,
      // so Main can verify each block's parent against the addressed tuple.
      await updateBlocks(updatedBlocks, undefined, resendAttemptId, {
        topicId: updatedMessage.topicId,
        branchId: route
      })
    }

    // Check if there are message properties to update beyond id and topicId
    const messageKeysToUpdate = Object.keys(updatedMessage).filter((key) => key !== 'id' && key !== 'topicId')

    if (messageKeysToUpdate.length > 0) {
      const messageUpdatesPayload = messageKeysToUpdate.reduce<Partial<Message>>((acc, key) => {
        acc[key] = updatedMessage[key]
        return acc
      }, {})

      await updateMessage(updatedMessage.topicId, updatedMessage.id, messageUpdatesPayload, resendAttemptId, route, {
        touchActivity: false
      })
    }
  } catch (error) {
    logger.error(`[updateExistingMsg] Failed to update message ${updatedMessage.id}:`, error as Error)
  }
}

// 新增: 通用的、非节流的函数，用于保存消息和块的更新到数据库
// resendAttemptId 来自调用执行的闭包（F1 显式线程化）；缺省 = 普通路径。
export const saveUpdatesToDB = async (
  messageId: string,
  topicId: string,
  messageUpdates: Partial<Message>, // 需要更新的消息字段
  blocksToUpdate: MessageBlock[], // 需要更新/创建的块
  resendAttemptId?: string,
  branchId?: string | null
) => {
  try {
    const messageDataToSave: Partial<Message> & Pick<Message, 'id' | 'topicId'> = {
      id: messageId,
      topicId,
      ...messageUpdates
    }
    await updateExistingMessageAndBlocksInDB(messageDataToSave, blocksToUpdate, resendAttemptId, branchId)
  } catch (error) {
    logger.error(`[DB Save Updates] Failed for message ${messageId}:`, error as Error)
  }
}

// 新增: 辅助函数，用于获取并保存单个更新后的 Block 到数据库
// Local-first: the caller passes the explicit execution block; DB writes
// never read Redux. A missing execution block fails closed (skip, never
// fall back to the Redux mirror).
export const saveUpdatedBlockToDB = async (
  blockId: string | null,
  messageId: string,
  topicId: string,
  localBlock: MessageBlock,
  resendAttemptId?: string,
  branchId?: string | null
) => {
  if (!blockId) {
    logger.warn('[DB Save Single Block] Received null/undefined blockId. Skipping save.')
    return
  }
  if (!localBlock) {
    logger.warn(`[DB Save Single Block] Block ${blockId} has no execution block. Skipping save.`)
    return
  }
  await saveUpdatesToDB(messageId, topicId, {}, [localBlock], resendAttemptId, branchId)
}

/**
 * Final atomic persist for streaming onComplete (Fix B).
 *
 * Commits the assistant message final patch (status/metrics/usage/blocks)
 * together with ALL of its final blocks in ONE `updateMessageAndBlocks`
 * SQLite aggregate transaction, so Main verifies closure and mints
 * promotion membership atomically: no cross-transaction window where block
 * success is committed while a transient parent closure rolls back.
 * Unsupported tool/file blocks ride along as ordinary chat data in the same
 * tx; Main sync filtering semantics are unchanged.
 *
 * Explicitly fail-loud (never swallows like the intermediate
 * fire-and-forget helpers): the FileCleanupResult is consumed post-commit
 * per the existing paradigm, and any persistence failure is logged and
 * rethrown so onComplete never dispatches success Redux forked from DB.
 *
 * The ack's context-invalidation effect is consumed by the data source, so
 * this wrapper never restates that rule. `onAckPersisted` is forwarded
 * unchanged for the one caller that must record a token BEFORE invalidation.
 */
export const saveFinalMessageAndBlocksAtomically = async (
  topicId: string,
  messageId: string,
  messageUpdates: Partial<Message>,
  blocksToUpdate: MessageBlock[],
  resendAttemptId?: string,
  branchId?: string | null,
  /**
   * Rows the caller has already removed from `messageUpdates.blocks` (the
   * finalize fold of adjacent main-text runs). Deleted inside the same
   * transaction as the roster rewrite, so no absorbed row is orphaned.
   */
  blockIdsToDelete: readonly string[] = [],
  /**
   * Optional synchronous post-persist / pre-invalidation hook, forwarded to
   * the data source (see `UpdateAckPersistedHook`). Never serialized into IPC.
   */
  onAckPersisted?: UpdateAckPersistedHook,
  options?: MessageWriteOptions
): Promise<UpdateMessageAndBlocksResponse> => {
  try {
    // An explicitly pinned null addresses the main route and is never
    // re-resolved; only an absent route falls back to the active route.
    const route = branchId === undefined ? activeRouteOf(store.getState, topicId) : branchId
    const response = await dbService.updateMessageAndBlocks(
      topicId,
      { id: messageId, ...messageUpdates } as Partial<Message> & Pick<Message, 'id'>,
      blocksToUpdate,
      [...blockIdsToDelete],
      resendAttemptId,
      route,
      onAckPersisted,
      options
    )
    await consumeFileCleanupResult(response)
    return response
  } catch (error) {
    logger.error(`[DB Save Final] Failed atomic final persist for message ${messageId}:`, error as Error)
    throw error
  }
}

// Removed persistAgentExchange and createPersistedMessagePayload functions
// These are no longer needed since messages are saved immediately via appendMessage
// and updated during streaming via updateMessageAndBlocks

/**
 * Echo fields the publication guards read. A full AppendMessageResponse is
 * always assignable; a locally-built synthetic echo (resend path, never a
 * consumed Main ack) carries exactly these fields and nothing more.
 */
type AppendEchoFields = Pick<
  AppendMessageResponse,
  'topicId' | 'branchId' | 'messageId' | 'createdMessageIds' | 'mutableMessageIds'
>

/**
 * Per-ack Main echo validation shared by the singular and plural publish
 * paths (identical guards, no dispatch). Validates the ack identity echo
 * (topic/message/branch) and trims the capability delta to created ∩
 * mutable. Route currency (generation + active route) is checked separately
 * at publish time so a mid-flight route switch filters the whole batch.
 * Returns the validated entry or null when the ack must not publish (other
 * entries are unaffected).
 */
const toValidAppendEntry = (
  topicId: string,
  message: Message,
  ack: AppendEchoFields | null | undefined,
  capturedRoute: string | null
): { message: Message; createdMessageIds: string[]; mutableMessageIds: string[] } | null => {
  try {
    if (!ack || typeof ack !== 'object') return null
    if (ack.topicId !== topicId) return null
    if (ack.messageId !== message.id) return null
    if ((ack.branchId ?? null) !== capturedRoute) return null
    const created = Array.isArray(ack.createdMessageIds) ? ack.createdMessageIds : []
    const mutable = Array.isArray(ack.mutableMessageIds) ? ack.mutableMessageIds : []
    const createdSet = new Set(created.filter((id) => typeof id === 'string' && id.length > 0))
    const delta = [...new Set(mutable.filter((id) => typeof id === 'string' && id.length > 0))].filter((id) =>
      createdSet.has(id)
    )
    return { message, createdMessageIds: [...createdSet], mutableMessageIds: delta }
  } catch {
    return null
  }
}

/**
 * Route-currency gate shared by singular and plural publication: the
 * captured operation route must still be current (generation + active route).
 * Late publication after a route switch — including away-and-back — never
 * injects rows or capability into the unrelated currently displayed route.
 */
const isAppendRouteCurrencyValid = (
  getState: () => RootState,
  topicId: string,
  capturedRoute: string | null,
  capturedGeneration: number
): boolean => {
  try {
    let generationNow = 0
    try {
      generationNow = selectRouteGeneration(getState(), topicId)
    } catch {
      generationNow = 0
    }
    if (generationNow !== capturedGeneration) return false
    if (activeRouteOf(getState, topicId) !== capturedRoute) return false
    return true
  } catch {
    return false
  }
}

/**
 * Publish one Main-issued append creation acknowledgment as an atomic
 * loaded-projection + capability commit.
 *
 * Fail-closed (returns false, dispatches nothing) when the ack is missing or
 * mismatched (topic/identity/route echo), when the capability delta is not
 * limited to actual created IDs, or when the captured operation route no
 * longer matches the active route or its generation (late publication after
 * a route switch — including away-and-back — never injects rows or
 * capability into the unrelated currently displayed route). Owned DB
 * execution already committed; only the projection publication is gated.
 *
 * `ackEffectConsumed` must be true ONLY when this exact ack already passed
 * through the data-source consume helper (ordinary sends, stubs, channel
 * appends — all flow through the single typed-adapter consume point BEFORE
 * publication). Synthetic locally-built acks (e.g. the resend per-message
 * publication) must leave it false: this same-ack projection commit is then
 * NOT exempt from closure invalidation inference.
 *
 * `blocks` rides the same commit (ordinary user sends and channel user
 * appends only): `rootReducer` installs row + blocks atomically in ONE
 * dispatch, so no separate `upsertManyBlocks` follow-up is dispatched on
 * these paths. Assistant stubs, resends, and plural batches pass none.
 */
const publishAppendAck = (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  message: Message,
  ack: AppendEchoFields | null | undefined,
  capturedRoute: string | null,
  capturedGeneration: number,
  ackEffectConsumed?: boolean,
  blocks: MessageBlock[] = []
): boolean => {
  try {
    const entry = toValidAppendEntry(topicId, message, ack, capturedRoute)
    if (!entry) return false
    if (!isAppendRouteCurrencyValid(getState, topicId, capturedRoute, capturedGeneration)) return false
    const commitAction = newMessagesActions.applyAppendAcknowledgment({
      topicId,
      route: capturedRoute,
      message: entry.message,
      createdMessageIds: entry.createdMessageIds,
      mutableMessageIds: entry.mutableMessageIds,
      ...(blocks.length > 0 ? { blocks } : {})
    })
    dispatch(ackEffectConsumed === true ? withAuthorityHandled(commitAction) : commitAction)
    return true
  } catch {
    return false
  }
}

/**
 * Publish several already-validated append entries as ONE atomic
 * row + capability commit (multi-model stub batch). Route currency is
 * checked once for the whole batch: a mid-flight route switch (including
 * away-and-back) fails the whole batch closed. Empty batches dispatch
 * nothing. Per-entry echo validity was established at collection time; an
 * entry that failed its echo guard was never collected, so valid siblings
 * are unaffected by invalid ones.
 */
const publishConfirmedAppendAcks = (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  confirmed: Array<{ message: Message; createdMessageIds: string[]; mutableMessageIds: string[] }>,
  capturedRoute: string | null,
  capturedGeneration: number
): boolean => {
  try {
    if (!Array.isArray(confirmed) || confirmed.length === 0) return false
    if (!isAppendRouteCurrencyValid(getState, topicId, capturedRoute, capturedGeneration)) return false
    // Every collected entry passed per-ack echo validation on a real Main ack
    // that the data source already consumed at authority-success time, so
    // this same-ack batch commit carries the handled marker.
    dispatch(
      withAuthorityHandled(
        newMessagesActions.applyAppendAcknowledgments({
          topicId,
          route: capturedRoute,
          entries: confirmed
        })
      )
    )
    return true
  } catch {
    return false
  }
}

// --- Helper Function for Multi-Model Dispatch ---
// 多模型创建和发送请求的逻辑，用于用户消息多模型发送和重发
const dispatchMultiModelResponses = async (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  triggeringMessage: Message, // userMessage or messageToResend
  assistant: Assistant,
  mentionedModels: Model[],
  sendContext?: SendDiagnosticsContext, // LOCK-004: per-send correlation context
  sendRoute?: string | null,
  sendGeneration?: number
) => {
  const assistantMessageStubs: Message[] = []
  const tasksToQueue: { assistantConfig: Assistant; messageStub: Message }[] = []

  for (const mentionedModel of mentionedModels) {
    const assistantForThisMention = { ...assistant, model: mentionedModel }
    const assistantMessage = createAssistantMessage(assistant.id, topicId, {
      askId: triggeringMessage.id,
      model: mentionedModel,
      modelId: mentionedModel.id,
      traceId: triggeringMessage.traceId
    })
    assistantMessageStubs.push(assistantMessage)
    tasksToQueue.push({
      assistantConfig: assistantForThisMention,
      messageStub: assistantMessage
    })
  }

  // LOCK-005: Persist all stubs via appendMessage BEFORE Redux publication
  // and queueing. Main writes stay strictly serial in stub order — every stub
  // is really persisted (ack) before anything publishes; Promise.all is never
  // used so write/route resolution order and pinned ownership never change
  // and no optimistic renderer authority is claimed. All confirmed
  // acknowledgments then publish in ONE atomic plural projection commit
  // (single store notification instead of one per stub); per-ack echo guards
  // still filter individually so one invalid ack never discards valid
  // siblings. A mid-flight route switch filters the whole batch (fail-closed)
  // while owned writes keep the pinned route. The queue never re-resolves
  // the route. On a mid-loop save throw, the already-confirmed successes
  // publish once (currency-filtered), the failure propagates on the original
  // send failure path, the failed/unwritten stubs publish nothing, and no
  // fetch is queued (same as the previous per-stub loop, except for the
  // publish timing).
  const stubRoute = sendRoute === undefined ? activeRouteOf(getState, topicId) : sendRoute
  const stubGeneration =
    sendGeneration === undefined
      ? (() => {
          try {
            return selectRouteGeneration(getState(), topicId)
          } catch {
            return 0
          }
        })()
      : sendGeneration
  const confirmed: Array<{
    message: Message
    createdMessageIds: string[]
    mutableMessageIds: string[]
    initialAttempt?: ParsedAttemptMapping
  }> = []
  try {
    for (const stub of assistantMessageStubs) {
      const stubAck = await saveMessageAndBlocksToDB(topicId, stub, [], -1, sendContext, stubRoute, {
        touchActivity: false
      })
      const entry = toValidAppendEntry(topicId, stub, stubAck, stubRoute)
      if (entry) {
        // Bind the Main-minted initial attempt (append ack `.attempt`) before
        // any queueing; a genuinely inserted stub without one fails closed
        // below and is never executed with an unknown carrier.
        confirmed.push({ ...entry, initialAttempt: initialAttemptFromAck(stubAck, stub.id) })
      }
    }
  } catch (error) {
    publishConfirmedAppendAcks(dispatch, getState, topicId, confirmed, stubRoute, stubGeneration)
    throw error
  }
  publishConfirmedAppendAcks(dispatch, getState, topicId, confirmed, stubRoute, stubGeneration)

  // The queue is fetched lazily on the first acknowledged stub below:
  // fetching up front would register a queue that never receives work (and
  // therefore never goes idle or is reclaimed) when no stub was acknowledged.
  let queue: ReturnType<typeof getTopicQueue> | undefined
  // Provider gating follows the ACKNOWLEDGMENT of each stub (the authority row
  // fact), never the projection currency: a stub Main never confirmed has no row
  // to fill, so its request is skipped, while confirmed siblings are unaffected
  // and a currency-only publication rejection still executes (the owned row
  // exists on the pinned route; only the late projection publication is
  // filtered).
  const acknowledgedById = new Map(confirmed.map((entry) => [entry.message.id, entry]))
  for (const task of tasksToQueue) {
    const ackEntry = acknowledgedById.get(task.messageStub.id)
    if (!ackEntry) {
      logger.warn('Multi-model response stub was not acknowledged; provider request skipped', {
        topicId,
        messageId: task.messageStub.id
      })
      continue
    }
    const initialIdentity = ackEntry.initialAttempt
      ? identityFromAttemptMapping(topicId, task.messageStub.id, ackEntry.initialAttempt)
      : undefined
    if (!initialIdentity) {
      // Every acknowledged stub needs its Main-minted attempt identity —
      // genuinely inserted or patched — or no generation may start under a
      // local fallback. The ack projection above already published.
      logger.error(
        'Multi-model response stub lacks a Main-minted attempt mapping; failing closed, provider request skipped',
        { topicId, messageId: task.messageStub.id }
      )
      continue
    }
    installInitialAssistantExecution(initialIdentity)
    queue ??= getTopicQueue(topicId)
    void queue.add(async () => {
      await fetchAndProcessAssistantResponseImpl(
        dispatch,
        getState,
        topicId,
        task.assistantConfig,
        task.messageStub,
        initialIdentity?.attemptId,
        undefined,
        stubRoute,
        initialIdentity
      )
    })
  }
}

// --- End Helper Function ---

/**
 * Build the writable request snapshot from the caller-provided assistant and
 * the fresh Redux assistant.
 *
 * `origAssistant` is the snapshot captured by the caller (`sendMessage`,
 * multi-model mention, append-model, grouped resend/regenerate). It may carry
 * caller-specific request configuration — above all a per-request `model`
 * override — that must survive into the actual request. `freshAssistant` is
 * the assistant re-read from the store, carrying the just-persisted settings
 * surface (`contextWindowAnchor`, `contextCount`) that the first request must
 * resolve (docs/adr/context-window.md CW-6).
 *
 * The merge retains every caller request field and replaces ONLY the
 * Redux-owned settings surface with the fresh values, so the first request
 * observes the same anchor as TokenCount/divider while caller model overrides
 * are preserved. The returned object is an independent top-level snapshot —
 * never the frozen Redux object — because request preparation
 * (ApiService.transformMessagesAndFetch) writes `assistant.prompt`.
 */
export const mergeRequestAssistantSnapshot = (
  origAssistant: Assistant,
  freshAssistant: Assistant,
  topicId: string
): Assistant => {
  const topic = freshAssistant.topics.find((t) => t.id === topicId)
  const {
    enableWebSearch: _droppedWebSearch,
    webSearchProviderId: _droppedProviderId,
    mcpMode: _droppedMcpMode,
    mcpServers: _droppedMcpServers,
    enableMemory: _droppedMemory,
    ...origRest
  } = origAssistant as Record<string, unknown> as Assistant & {
    enableWebSearch?: unknown
    webSearchProviderId?: unknown
    mcpMode?: unknown
    mcpServers?: unknown
    enableMemory?: unknown
  }
  void _droppedWebSearch
  void _droppedProviderId
  void _droppedMcpMode
  void _droppedMcpServers
  void _droppedMemory
  return {
    ...origRest,
    settings: freshAssistant.settings,
    prompt: topic?.prompt ? `${freshAssistant.prompt}\n${topic.prompt}` : freshAssistant.prompt
  } as Assistant
}

/**
 * Strict renderer-side `SemanticModelSnapshot` construction. The `Model`
 * type declares the four fields, but runtime (unconfigured/legacy) models
 * may miss them — an id-only object must never be forged into a snapshot.
 * Returns a full copy (extra JSON keys preserved) or null when the model
 * lacks any required non-empty field. Single seam for resend/regenerate.
 */
export function toSemanticModelSnapshot(model: unknown): SemanticModelSnapshot | null {
  if (model === null || typeof model !== 'object' || Array.isArray(model)) return null
  const rec = model as Record<string, unknown>
  if (
    typeof rec.id !== 'string' ||
    rec.id.length === 0 ||
    typeof rec.provider !== 'string' ||
    rec.provider.length === 0 ||
    typeof rec.name !== 'string' ||
    rec.name.length === 0 ||
    typeof rec.group !== 'string' ||
    rec.group.length === 0
  ) {
    return null
  }
  return { ...rec } as unknown as SemanticModelSnapshot
}

// 发送和处理助手响应的实现函数，话题提示词在此拼接
const fetchAndProcessAssistantResponseImpl = async (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  origAssistant: Assistant,
  assistantMessage: Message, // Pass the prepared assistant message (new or reset)
  /**
   * Immutable execution attempt for resend/regenerate (F1): captured from the
   * reset response into this execution closure. Every DB write below carries
   * exactly this id; ordinary executions pass undefined (carrier omitted).
   */
  resendAttemptId?: string,
  /**
   * Authority user snapshot for semantic resend/regenerate. When the loaded
   * projection contains the user, the original slice is preserved; otherwise
   * the authority user message acts as the last user with a request-local
   * block overlay (never injected into Redux). Ordinary send/append paths
   * pass undefined with unchanged behavior.
   */
  authorityUser?: { message: Message; blocks: MessageBlock[] },
  /**
   * Operation-scoped addressed route pinned by the initiating operation
   * (send/resend/regenerate/append). Every persistence write and the request
   * context selection below land in this route even if the user switches
   * branches mid-stream. An explicitly pinned null addresses the main route;
   * undefined (legacy callers) falls back to the active route at execution
   * start. Queue-time re-resolution is never used when pinned.
   */
  pinnedRoute?: string | null,
  /**
   * Mirror identity minted at the Main-accepted issuance seam (append /
   * insert / reset ack) and installed before this execution was queued.
   * REQUIRED for every production caller: an execution without a usable
   * Main-minted identity fails closed here before any overlay, loading, or
   * provider request — a real generation must never run under a
   * renderer-local/no-id fallback that a later accepted reset cannot
   * supersede. A superseded queued execution likewise fails its claim.
   */
  executionIdentity?: AssistantExecutionIdentity
) => {
  if (!hasUsableMintedIdentity(executionIdentity, topicId, assistantMessage.id)) {
    logger.error(
      '[fetchAndProcessAssistantResponseImpl] Missing usable Main-minted execution identity; failing closed, provider request skipped',
      { topicId, messageId: assistantMessage.id }
    )
    return
  }
  const identity = executionIdentity
  if (!claimAssistantExecutionForStart(identity)) {
    return
  }
  // Stale means superseded by a different installed identity. A finished
  // execution whose slot was cleared is not "superseded" (its own late
  // terminal join still settles through the guards below harmlessly).
  const isStaleExecution = () => {
    const latest = getLatestAssistantExecution(topicId, assistantMsgId)
    return latest !== undefined && latest !== identity
  }
  // Identity-scoped dispatch door shared by BlockManager and the stream
  // callbacks: a stale execution drops every Redux action (progress mirrors,
  // terminal commits, error commits) instead of projecting over the winner.
  const guardedDispatch = ((action: unknown) => {
    if (isStaleExecution()) return action
    return dispatch(action as never)
  }) as typeof dispatch
  // Re-read the assistant from the store: the caller may have captured a
  // snapshot that predates the first-establishment anchor dispatch in
  // `sendMessage`. Using the fresh settings guarantees the first request,
  // TokenCount, and divider all resolve the same just-persisted anchor
  // (docs/adr/context-window.md CW-6). Falls back to the captured assistant when
  // the id is not in the store (default-assistant edge cases).
  const freshAssistant = getState().assistants.assistants.find((asst) => asst.id === origAssistant.id) ?? origAssistant
  // The request snapshot is a narrow merge: every caller request field
  // (multi-model mention, append-model, grouped resend/regenerate model
  // overrides) is retained from `origAssistant`, while only the Redux-owned
  // settings surface is refreshed with the fresh store values (the
  // just-persisted anchor, docs/adr/context-window.md CW-6). The result is an
  // independently writable top-level object — never the frozen Redux one.
  const assistant = mergeRequestAssistantSnapshot(origAssistant, freshAssistant, topicId)
  // Pin the execution route for this operation: every persistence write below
  // lands in this route even if the user switches branches mid-stream. The
  // initiating operation captures the route once; queue-time re-resolution
  // only applies to legacy callers that pass no pin.
  const execRoute = pinnedRoute === undefined ? activeRouteOf(getState, topicId) : pinnedRoute
  const assistantMsgId = assistantMessage.id
  let callbacks: StreamProcessorCallbacks = {}
  // Request-local execution state: the execution fact for this generation.
  // `assistantMessage` is the authority snapshot (semantic reset) or the
  // ordinary stub; initial blocks resolve from matching Redux entities when
  // present (detached semantic resets are usually empty, never injected).
  const executionState = createAssistantExecutionState(assistantMessage, getState)
  // Execution-owned UI overlay (route B): registered by the execution
  // lifecycle, never by a mounted page. Pinned to this execution's fixed
  // route + assistant message + resend attempt with a unique local execution
  // id and a per-execution monotonic sequence. Subscribers read immutable
  // blocks captured from `executionState` on the existing streaming
  // cadence (see `notifyExecutionDelta` wiring below); there is no new
  // timer/RAF here and no read of the whole Redux table. The overlay
  // consumes only blocks, so supply the ordered frozen blocks directly:
  // a full `snapshot()` would also deep-copy the message/roster on every
  // capture for no reader, while its blocks are these same frozen refs.
  const execOverlay = registerExecutionOverlay({
    topicId,
    route: execRoute,
    messageId: assistantMsgId,
    resendAttemptId,
    snapshot: () => ({ blocks: executionState.getOrderedBlocks() })
  })
  // F2: one write barrier per execution; all persistence this execution
  // produces is tracked here for finalization quiescence.
  const writeBarrier = new WriteBarrier()
  // F1: execution-scoped save wrappers binding the immutable closure attempt
  // and the pinned execution route.
  const saveUpdatesToDBForExec = (
    messageId: string,
    execTopicId: string,
    messageUpdates: Partial<Message>,
    blocksToUpdate: MessageBlock[]
  ): Promise<void> => {
    if (isStaleExecution()) return Promise.resolve()
    return saveUpdatesToDB(messageId, execTopicId, messageUpdates, blocksToUpdate, resendAttemptId, execRoute)
  }
  const saveUpdatedBlockToDBForExec = (
    blockId: string | null,
    messageId: string,
    execTopicId: string,
    localBlock: MessageBlock
  ): Promise<void> => {
    if (isStaleExecution()) return Promise.resolve()
    return saveUpdatedBlockToDB(
      blockId,
      messageId,
      execTopicId,
      localBlock,
      resendAttemptId,
      // Pin the source execution route: a background stream never re-resolves
      // the active route at write time, so a branch switch cannot redirect it.
      execRoute
    )
  }
  // F1/Fix B: execution-scoped final atomic persist binding the immutable
  // closure attempt. onComplete's success-final checkpoint carries exactly
  // this id; ordinary executions pass undefined (carrier omitted).
  const saveFinalUpdatesAtomicallyForExec = async (
    messageId: string,
    execTopicId: string,
    messageUpdates: Partial<Message>,
    blocksToUpdate: MessageBlock[],
    blockIdsToDelete?: readonly string[]
  ): Promise<UpdateMessageAndBlocksResponse> => {
    if (isStaleExecution()) {
      throw supersededExecutionError()
    }
    const terminalStatus = messageUpdates.status
    return saveFinalMessageAndBlocksAtomically(
      execTopicId,
      messageId,
      messageUpdates,
      blocksToUpdate,
      resendAttemptId,
      execRoute,
      blockIdsToDelete,
      // Terminal handoff checkpoint (success and landed error/cancel terminals
      // alike): the Main transaction committed, so a later accepted closure read
      // may retire the retained overlay. A persist failure never reaches this
      // hook, so the overlay is never withdrawn for an unpublished terminal, and
      // the data-source invalidation right after it is always post-token and
      // pre-projection dispatch (baseCallbacks dispatches below).
      () => {
        if (typeof terminalStatus === 'string' && !isStaleExecution()) {
          execOverlay.recordTerminalPersisted(terminalStatus)
        }
      },
      { touchActivity: false }
    )
  }
  // 创建 BlockManager 实例 (request-local execution state; Redux only a mirror)
  const isExecLoaded = () => {
    try {
      return !!getState().messages.entities[assistantMsgId]
    } catch {
      return false
    }
  }
  // Per-execution owner of streaming throttle + RAF tasks, bound to this
  // execution's immutable route/attempt and live loaded-gate. Two
  // executions streaming the same block id can never share a throttler or
  // overwrite each other's trailing context. Constructed before the try so the
  // finally below always sees it; construction has no fallible side effect
  // beyond live-registry registration.
  const writeScheduler = new StreamWriteScheduler({
    throttleMs: BLOCK_UPDATE_THROTTLE_MS,
    resendAttemptId,
    barrier: writeBarrier,
    topicId,
    // Source execution: address the captured execution route explicitly
    // (never the active route re-resolved at write time).
    branchId: execRoute,
    isLoaded: isExecLoaded,
    // Trusted streaming block-write seam: the scheduler forwards the
    // BlockManager-elected `contentMirror` flag of each delta, so only a
    // provable content-only non-terminal patch of a mirror-eligible block
    // rides Main's effect-free path. Every other delta (tool arguments,
    // citations, attachments, terminal/structured patches) persists
    // ordinarily and publishes its Main effects.
    performWrite: (
      id: string,
      blockUpdate: Partial<MessageBlock>,
      target: Parameters<typeof writeStreamBlockWrite>[2]
    ) => {
      if (isStaleExecution()) return Promise.resolve()
      return writeStreamBlockWrite(id, blockUpdate, target)
    },
    mirrorToRedux: (id, blockUpdate, mirrorTopicId) => {
      if (isStaleExecution()) return
      const mirrorAction = markClosureContentMirror(updateOneBlock({ id, changes: blockUpdate }))
      // Scoped ownership + trusted content-mirror marker: the centralized
      // middleware predicate exempts only provably content-only non-terminal
      // patches; unmarked/unknown still fail closed to structural invalidation.
      store.dispatch(mirrorTopicId ? withClosureTopics(mirrorAction, mirrorTopicId) : mirrorAction)
      // Same cadence, execution-owned overlay: the subscriber recomposes only
      // accepted members from the immutable execution snapshot.
      execOverlay.notifyDelta()
    }
  })
  // Terminal join owner: the execution BlockManager, visible to the finally
  // below so disposal waits for the triggered terminal to settle first.
  let execBlockManager: BlockManager | null = null
  // Named per-execution abort registration, visible to the finally below so
  // this execution's own callback is unregistered after its terminal settles.
  let abortRegistration: { userMessageId: string; abortFn: () => void } | null = null
  try {
    dispatch(newMessagesActions.setTopicLoading({ topicId, loading: true }))

    const blockManager = new BlockManager({
      // Identity-scoped dispatch door: a stale execution drops every Redux
      // action (block transitions, mirrors, terminals) instead of projecting.
      dispatch: guardedDispatch,
      getState,
      saveUpdatedBlockToDB: saveUpdatedBlockToDBForExec,
      saveUpdatesToDB: saveUpdatesToDBForExec,
      assistantMsgId,
      topicId,
      barrier: writeBarrier,
      executionState,
      throttledBlockUpdate: (id: string, blockUpdate: any, mirrorEligible?: boolean) =>
        writeScheduler.schedule(id, blockUpdate, mirrorEligible === true),
      flushAllThrottledUpdates: () => writeScheduler.flushAll(),
      cancelThrottledBlockUpdate: (id: string) => writeScheduler.cancel(id),
      enqueueImmediateBlockWrite: (id: string, write: () => Promise<unknown> | unknown) =>
        writeScheduler.enqueueImmediateWrite(id, write),
      drainMirrors: () => writeScheduler.drainMirrors(),
      notifyExecutionDelta: () => {
        if (!isStaleExecution()) execOverlay.notifyDelta()
      }
    })
    execBlockManager = blockManager

    // Explicit provisional loaded candidate for the request only; context
    // closure authority stays with the persisted anchor + Main.
    const provisionalLoadedMessagesForRequest = (selectLoadedMessagesForTopic(getState(), topicId) ?? []) as Message[]
    const allMessagesForTopic = provisionalLoadedMessagesForRequest

    let messagesForContext: Message[] = []
    const userMessageId = assistantMessage.askId
    const userMessageIndex = allMessagesForTopic.findIndex((m) => m?.id === userMessageId)

    if (userMessageIndex === -1) {
      logger.error(
        `[fetchAndProcessAssistantResponseImpl] Triggering user message ${userMessageId} (askId of ${assistantMsgId}) not found. Falling back.`
      )
      const assistantMessageIndexFallback = allMessagesForTopic.findIndex((m) => m?.id === assistantMsgId)
      messagesForContext = (
        assistantMessageIndexFallback !== -1
          ? allMessagesForTopic.slice(0, assistantMessageIndexFallback)
          : allMessagesForTopic
      ).filter((m) => m && !m.status?.includes('ing'))
    } else {
      const contextSlice = allMessagesForTopic.slice(0, userMessageIndex + 1)
      messagesForContext = contextSlice.filter((m) => m && !m.status?.includes('ing'))
    }

    // Ensure at least the triggering user message is present to avoid empty payloads
    if ((!messagesForContext || messagesForContext.length === 0) && userMessageId) {
      const stateAfter = getState()
      const maybeUserMessage = stateAfter.messages.entities[userMessageId]
      if (maybeUserMessage) {
        messagesForContext = [maybeUserMessage]
      }
    }

    // Semantic authority user: preserve the loaded slice when the user is
    // present; otherwise append the authority user as the last user. Blocks
    // resolve via a request-local overlay — never injected into Redux.
    let authoritySnapshot: AuthorityUserSnapshot | undefined
    if (authorityUser) {
      const overlay = buildBlockOverlay(authorityUser.blocks)
      authoritySnapshot = { message: authorityUser.message, blocks: overlay }
      const hasAuthorityUser = messagesForContext.some((m) => m?.id === authorityUser.message.id)
      if (!hasAuthorityUser) {
        messagesForContext = [...messagesForContext, authorityUser.message]
      }
    }

    const rawCallbacks = createCallbacks({
      blockManager,
      dispatch: guardedDispatch,
      getState,
      isExecutionCurrent: () => !isStaleExecution(),
      topicId,
      assistantMsgId,
      requestRoute: execRoute,
      saveUpdatesToDB: saveUpdatesToDBForExec,
      saveFinalUpdatesAtomically: saveFinalUpdatesAtomicallyForExec,
      assistant
    })
    // Identity-scoped callback door: once superseded, every stream/terminal/
    // error callback of this execution is a silent no-op (no toast, no
    // notification, no terminal persist). getCitationBlockId stays callable
    // synchronously so stream processing never stalls on a stale read.
    const guardedCallbacks: StreamProcessorCallbacks = {}
    for (const [key, value] of Object.entries(rawCallbacks)) {
      if (typeof value !== 'function') continue
      const member = value as (...args: never[]) => unknown
      ;(guardedCallbacks as Record<string, unknown>)[key] =
        key === 'getCitationBlockId'
          ? member
          : (...args: unknown[]) => {
              if (isStaleExecution()) return undefined
              return member(...(args as never[]))
            }
    }
    callbacks = guardedCallbacks
    const streamProcessorCallbacks = createStreamProcessor(callbacks)

    const abortController = new AbortController()
    const abortExecution = () => abortController.abort()
    logger.silly('Add Abort Controller', { id: userMessageId })
    addAbortController(userMessageId!, abortExecution)
    // Identity-scoped cancellation door (supersession cancels only this
    // execution); the askId registration above remains the user-stop path.
    attachAssistantExecutionAbort(identity, abortExecution)
    abortRegistration = { userMessageId: userMessageId!, abortFn: abortExecution }

    await transformMessagesAndFetch(
      {
        messages: messagesForContext,
        assistant,
        topicId,
        branchId: execRoute,
        blockManager,
        assistantMsgId,
        callbacks,
        authorityUser: authoritySnapshot,
        options: {
          signal: abortController.signal,
          headers: defaultAppHeaders()
        }
      },
      streamProcessorCallbacks
    )
  } catch (error: any) {
    if (isStaleExecution() || isSupersededError(error)) {
      // Superseded execution exits normally: no error surfacing, no toast.
      return
    }
    logger.error('Error in fetchAndProcessAssistantResponseImpl:', error)
    endSpan({
      topicId,
      error: error,
      modelName: assistant.model?.name
    })
    // Unified error handling: close out the execution through onError only.
    // Topic loading is NOT released here — the queue-idle finish owner
    // (finishTopicLoading) releases it once this queue task settles.
    try {
      callbacks.onError?.(error)
    } catch (callbackError) {
      logger.error('Error in onError callback:', callbackError as Error)
    }
  } finally {
    // Terminal join: wait for the triggered terminal (success/error) to
    // settle before releasing throttle + RAF ownership. A never-fired
    // terminal (nothing-sendable no-op) resolves immediately. The join
    // never rejects, so the original throw (if any) is preserved.
    if (execBlockManager) {
      try {
        await execBlockManager.awaitTerminal()
      } catch (joinError) {
        logger.error('Error joining terminal before dispose:', joinError as Error)
      }
    }
    // Unregister this execution's abort callback (same askId key it was
    // registered under) now that its terminal has settled. Removal is
    // idempotent and identity-scoped: a callback already consumed by
    // abortCompletion is a no-op, and a second registration under the same
    // askId survives untouched.
    if (abortRegistration) {
      removeAbortController(abortRegistration.userMessageId, abortRegistration.abortFn)
    }
    // Release this execution's throttle + RAF ownership. The normal path has
    // already flushed (BlockManager quiescence) and persisted the success
    // final before settling, so nothing pending is lost; on abort/error
    // teardown this additionally guarantees no stale trailing write can land
    // afterwards. In-flight barrier-tracked DB promises still settle.
    writeScheduler.dispose()
    // End the execution-owned UI overlay: snapshots stop, retained terminal
    // bodies are dropped when no consumer holds the route. Disposal never
    // terminates the execution itself (it already settled above).
    execOverlay.dispose()
    clearAssistantExecutionIfLatest(identity)
  }
  // No execution-attempt cleanup needed: the attempt lives only in this
  // execution closure (F1) — later ordinary edits never see it, and a
  // post-issuance stale duplicate fails closed in Main.
}

/**
 * Inputs the OPTIONAL user-prompt estimate consumes, plus the exact source
 * snapshot Main re-checks before accepting the result: the MAIN_TEXT contents and
 * the FILE/IMAGE attachment IDs.
 *
 * Files are uploaded before the user message is built, so the estimate always
 * sees stored file metadata. Both snapshot arrays are canonicalized the same way
 * Main canonicalizes the authority rows (empty text dropped, sorted) so the two
 * sides compare as multisets — block order is a rendering detail and never changes
 * the token total.
 */
const collectUsageEstimateInputs = (
  blocks: MessageBlock[]
): { content: string; files: FileMetadata[]; source: UpdateMessageUsageSource } => {
  let content = ''
  const files: FileMetadata[] = []
  const textContents: string[] = []
  const fileIds: string[] = []
  for (const block of blocks) {
    if (block.type === MessageBlockType.MAIN_TEXT) {
      const blockContent = block.content ?? ''
      content += blockContent
      if (blockContent.length > 0) textContents.push(blockContent)
      continue
    }
    if ((block.type === MessageBlockType.FILE || block.type === MessageBlockType.IMAGE) && block.file) {
      files.push(block.file)
      if (block.file.id) fileIds.push(block.file.id)
    }
  }
  return { content, files, source: { textContents: textContents.sort(), fileIds: fileIds.sort() } }
}

/**
 * Deliberate TASK boundary (macrotask), not a microtask: the continuation runs
 * after the current task's microtask queue drained, so the estimator's own
 * synchronous tokenization can never execute inside the send/echo task. This is a
 * scheduling boundary only — it makes no guarantee about a paint having happened.
 * The repository's established pattern for "let the current work finish first"
 * (`NotesService` batching) is the same zero-delay timeout.
 */
const yieldToNextTask = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0))

/**
 * Best-effort persistence of the OPTIONAL user-prompt token estimate.
 *
 * The estimate is display metadata only: request token math derives from message
 * content, nothing reads `message.usage` to build a request, and no part of the
 * send waits for it. It is scheduled on a later task (see the caller), and the
 * result goes through the conditional usage mode of `updateMessage`: Main applies
 * it only inside one transaction when the row still exists on the pinned route, is
 * a user message, has no usage yet, and its blocks still match this estimate's
 * source — so an estimate that lost the race to an edit, resend, or delete can
 * never overwrite newer metadata.
 *
 * Fire-and-forget by contract: failures are logged and dropped (a message without
 * usage is a valid state). The projection is enriched only for an `applied`
 * outcome, and only when the message is still loaded — an unloaded (windowed-out)
 * message keeps its authority value and is never resurrected into the projection.
 */
const runDeferredUsageEstimate = async (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  userMessage: Message,
  userMessageBlocks: MessageBlock[],
  sendRoute: string | null
): Promise<void> => {
  try {
    await yieldToNextTask()
    const { content, files, source } = collectUsageEstimateInputs(userMessageBlocks)
    const usage = await estimateUserPromptUsage({ content, files })
    const outcome = await dbService.updateMessageUsageIfUnchanged(topicId, userMessage.id, usage, source, sendRoute)
    if (!outcome?.applied) return
    if (!getState().messages.entities[userMessage.id]) return
    dispatch(newMessagesActions.updateMessage({ topicId, messageId: userMessage.id, updates: { usage } }))
  } catch (error) {
    logger.warn('Deferred user prompt usage estimate skipped (best effort):', error as Error)
  }
}

/**
 * Schedule the deferred estimate without letting scheduling itself affect the
 * send: a throwing scheduler (or a missing timer implementation) is swallowed.
 */
const scheduleDeferredUsageEstimate = (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  userMessage: Message,
  userMessageBlocks: MessageBlock[],
  sendRoute: string | null
): void => {
  try {
    void runDeferredUsageEstimate(dispatch, getState, topicId, userMessage, userMessageBlocks, sendRoute)
  } catch (error) {
    logger.warn('Failed to schedule user prompt usage estimate (best effort):', error as Error)
  }
}

/**
 * Does this route already own an ESTABLISHED context-window anchor?
 *
 * Ordinary-send callsite read only — `ensureTopicAnchorEstablished` keeps its
 * original behavior everywhere else (topic activation and every explicit repair
 * flow still resolve even an existing key, so an unresolvable anchor is still
 * repaired there, docs/adr/context-window.md §10). Establishment is a one-time
 * command (§6): an ordinary send only has to establish a route that has no
 * anchor yet, so it does not pay an authority round trip per send.
 *
 * Reads the LATEST store assistant — the captured send snapshot may predate an
 * establishment earlier in this session — and builds the route key with the
 * shared `anchorKeyForRoute`. Unreadable state answers `false`, i.e. the ordinary
 * establishment call runs (fail-open to the unchanged behavior).
 */
const hasEstablishedRouteAnchor = (
  getState: () => RootState,
  assistantId: string,
  topicId: string,
  route: string | null
): boolean => {
  try {
    const freshAssistant = getState().assistants.assistants.find((asst) => asst.id === assistantId)
    if (!freshAssistant) return false
    const anchor = getAssistantSettings(freshAssistant).contextWindowAnchor?.[anchorKeyForRoute(topicId, route)]
    return anchor?.kind === 'active' && typeof anchor.groupKey === 'string' && anchor.groupKey.length > 0
  } catch {
    return false
  }
}

/**
 * Attachment-only end of one operation, decided before any assistant row,
 * Main reset, or provider request exists.
 *
 * Returns true when the triggering user message provably has nothing to send:
 * every attachment it carries is unavailable on this device (imported without
 * payload bytes, file removed outside the app) and it holds no other content.
 * The existing top notice explains the skipped attachments once, and the caller
 * finishes the operation as a clean no-op — the same shape as the existing
 * empty-send guard in `sendMessage` — instead of issuing a request that could
 * only fail into an inline assistant/error block.
 *
 * Never a general "drop hard messages" gate: attachments that merely fail to
 * read, encode, or extract are not classified here and keep the existing
 * atomic attachment-error behavior. Messages whose blocks are not resolvable
 * (window-outside projection) stay unclassifiable and proceed unchanged.
 */
const endsWithoutSendableAttachments = async (
  trigger: Message | undefined,
  blocks: MessageBlock[] | undefined
): Promise<boolean> => {
  if (!trigger || !Array.isArray(blocks)) return false
  const availability = await resolveTriggerAttachmentAvailability(trigger, blocks)
  if (availability.unavailableAttachmentCount === 0 || availability.hasSendableContent) return false
  notifyUnavailableAttachmentsSkipped(availability.unavailableAttachmentCount)
  return true
}

/**
 * Loaded blocks of a message, for the attachment gate above. Window-outside
 * references stay unresolved (no request-local overlay is invented here), which
 * keeps the gate inert rather than letting it decide on partial knowledge.
 */
const loadedBlocksOf = (state: RootState, message: Message | undefined): MessageBlock[] | undefined => {
  if (!message || !Array.isArray(message.blocks)) return undefined
  const entities = state.messageBlocks?.entities ?? {}
  return message.blocks.map((blockId) => entities[blockId]).filter((block): block is MessageBlock => Boolean(block))
}

/**
 * 发送消息并处理助手回复
 * @param userMessage 已创建的用户消息
 * @param userMessageBlocks 用户消息关联的消息块
 * @param assistant 助手对象
 * @param topicId 主题ID
 */
// SendRoutePin: explicit operation route pin for one send (null = main route).
// Absent pin (undefined, legacy 4-arg callers) resolves at thunk entry.
// An explicit pin is never re-resolved inside the send.
export interface SendRoutePin {
  route: string | null
  generation: number
}
// SendMessageResult: handover result. accepted reflects only the valid Main
// ack of the USER append, independent of projection currency. It never
// represents projection/stream success and never waits for queue/stream.
export interface SendMessageResult {
  accepted: boolean
}
/**
 * Operation-scoped UI milestone for ONE ordinary send. `onUserRowAccepted`
 * fires exactly once, synchronously, immediately after the user append's
 * Main acknowledgment has been validated and its publication ATTEMPT has
 * run (a stale route may filter the publication itself; the owned row is
 * still acknowledged). It precedes the anchor establishment, the assistant
 * stub append, and queue admission, so a caller may consume its sent draft
 * at the earliest authoritative point without waiting for admission.
 *
 * The callback is a UI notification only: the thunk contains any throw it
 * raises (logged, then swallowed) so it can never interrupt anchor, stub,
 * queue, or the returned handover result. It carries no message, route, or
 * registry state — the caller closes over its own send snapshot guards.
 */
export interface SendHandoverHooks {
  onUserRowAccepted?: () => void
}
export const sendMessage =
  (
    userMessage: Message,
    userMessageBlocks: MessageBlock[],
    assistant: Assistant,
    topicId: Topic['id'],
    routePin?: SendRoutePin,
    handoverHooks?: SendHandoverHooks
  ) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<SendMessageResult> => {
    // LOCK-004: one correlation context per send, threaded explicitly through
    // this send's user and assistant append calls. Ordinals are 1 for the user
    // append and 2+ for assistant stubs/multi-model appends of THIS send only;
    // overlapping sends never share or clobber each other's context.
    const sendContext = createSendDiagnosticsContext()
    // Operation-scoped route: an explicit pin is used verbatim (null = main).
    // Only legacy callers without a pin resolve at thunk entry. Every append,
    // anchor/config route, multi-model queue task, persistence callback, and
    // request context selection of THIS send addresses this route. Switches
    // stay enabled; late publication into another route fails closed below.
    const sendRoute = routePin !== undefined ? routePin.route : activeRouteOf(getState, topicId)
    let sendGeneration = routePin !== undefined ? routePin.generation : 0
    if (routePin === undefined) {
      try {
        sendGeneration = selectRouteGeneration(getState(), topicId)
      } catch {
        sendGeneration = 0
      }
    }
    // Set once the user echo was published; the OPTIONAL usage estimate is
    // scheduled from finally only then (nothing authoritative to enrich otherwise).
    let usageEstimateEligible = false
    // Authoritative receipt of the user row (Main ack echo). Set once the user
    // append validates below; every early-return and catch path reports it.
    let userAccepted = false
    try {
      if (userMessage.blocks.length === 0) {
        logger.warn('sendMessage: No blocks in the provided message.')
        return { accepted: false }
      }

      const userAck = await saveMessageAndBlocksToDB(
        topicId,
        userMessage,
        userMessageBlocks,
        -1,
        sendContext,
        sendRoute,
        { touchActivity: false }
      )
      const userEntryValid = toValidAppendEntry(topicId, userMessage, userAck, sendRoute) !== null
      userAccepted = userEntryValid
      const userPublished = publishAppendAck(
        dispatch,
        getState,
        topicId,
        userMessage,
        userAck,
        sendRoute,
        sendGeneration,
        true,
        userMessageBlocks
      )
      // Invalid user ack fails closed before any generation: no anchor step,
      // no assistant stub, no provider queue. Nothing authoritatively received.
      if (!userEntryValid) {
        return { accepted: false }
      }
      // User-row milestone: exactly once, at the earliest authoritative
      // point of this send — the Main ack validated and its publication
      // attempted above (a stale route may have filtered the publication;
      // the owned row is still acknowledged). Fires before the
      // attachment-only end, anchor establishment, assistant stub, and
      // queue admission, so the caller can consume its sent draft without
      // waiting for admission. UI notification only: a throw is contained
      // (logged) and never interrupts the business pipeline or the
      // returned handover result below.
      try {
        handoverHooks?.onUserRowAccepted?.()
      } catch (hookError) {
        logger.warn('sendMessage: user-row milestone callback failed (contained):', hookError as Error)
      }
      // Associated blocks ride the same atomic row/capability commit above
      // (rootReducer): no separate block dispatch follows.
      dispatch(updateTopicUpdatedAt({ topicId }))
      // OPTIONAL estimate stays display-only and publication-gated (unchanged).
      usageEstimateEligible = userPublished
      // Attachment-only end of send: the user row above is already persisted
      // and published, so the handover counts as accepted even though no
      // assistant stub or provider request follows.
      if (await endsWithoutSendableAttachments(userMessage, userMessageBlocks)) {
        return { accepted: true }
      }

      // First establishment: after the user message is persisted and added to
      // Redux, persist the topic anchor when this route has none
      // (docs/adr/context-window.md §6). Only a route WITHOUT an established
      // anchor reaches the authority command here — an ordinary send never
      // re-resolves an existing anchor. Establishment (and, on the topic
      // activation / explicit repair paths, unresolvable-anchor repair, §10) is
      // untouched: this is a send-callsite guard, not a service change. It runs
      // AFTER the user echo and BEFORE the assistant append + queue so the first
      // request resolves the same persisted anchor even though its captured
      // assistant snapshot predates this dispatch. Route-scoped: branch routes
      // anchor under their own route key.
      if (!hasEstablishedRouteAnchor(getState, assistant.id, topicId, sendRoute)) {
        await ensureTopicAnchorEstablished(dispatch, getState, assistant.id, topicId, sendRoute)
      }

      const mentionedModels = userMessage.mentions

      if (mentionedModels && mentionedModels.length > 0) {
        await dispatchMultiModelResponses(
          dispatch,
          getState,
          topicId,
          userMessage,
          assistant,
          mentionedModels,
          sendContext,
          sendRoute,
          sendGeneration
        )
      } else {
        const assistantMessage = createAssistantMessage(assistant.id, topicId, {
          askId: userMessage.id,
          model: assistant.model,
          traceId: userMessage.traceId
        })
        const assistantAck = await saveMessageAndBlocksToDB(topicId, assistantMessage, [], -1, sendContext, sendRoute, {
          touchActivity: false
        })
        // `publishAppendAck` reports PROJECTION publication (route/generation
        // currency). The provider gate is the acknowledgment itself: an
        // unacknowledged stub has no authority row, so a request against it
        // could only write into a phantom message. A currency-only rejection
        // still executes: the owned row exists on the pinned route, the
        // projection filters the late publication, and the pinned request fills
        // the row (reload-recoverable) exactly as before.
        const assistantEntry = toValidAppendEntry(topicId, assistantMessage, assistantAck, sendRoute)
        const assistantAcknowledged = assistantEntry !== null
        // Bind the Main-minted initial attempt from the append ack (`.attempt`)
        // BEFORE projection/queueing. A genuinely inserted assistant message
        // without a usable mapping fails closed: never executed, never
        // bootstrapped with a client-invented carrier.
        const assistantGenuinelyInserted = assistantEntry?.createdMessageIds.includes(assistantMessage.id) ?? false
        const assistantInitialAttempt = initialAttemptFromAck(assistantAck, assistantMessage.id)
        const assistantInitialIdentity = assistantInitialAttempt
          ? identityFromAttemptMapping(topicId, assistantMessage.id, assistantInitialAttempt)
          : undefined
        if (assistantInitialIdentity) installInitialAssistantExecution(assistantInitialIdentity)
        publishAppendAck(dispatch, getState, topicId, assistantMessage, assistantAck, sendRoute, sendGeneration, true)
        if (assistantGenuinelyInserted && !assistantInitialAttempt) {
          logger.error(
            'sendMessage: genuinely inserted assistant stub lacks a Main-minted attempt mapping; failing closed, provider request skipped',
            { topicId, messageId: assistantMessage.id }
          )
          return { accepted: true }
        }
        if (!assistantAcknowledged) {
          logger.warn('sendMessage: assistant response stub was not acknowledged; provider request skipped', {
            topicId,
            messageId: assistantMessage.id
          })
          // User row already accepted above; a phantom stub never revokes it.
          return { accepted: true }
        }
        if (!assistantInitialIdentity) {
          // Acknowledged (genuinely inserted or patched) without a usable
          // Main-minted attempt: publish above stands, but no generation may
          // start under a renderer-local identity a reset cannot supersede.
          logger.error(
            'sendMessage: acknowledged assistant stub lacks a Main-minted attempt mapping; failing closed, provider request skipped',
            { topicId, messageId: assistantMessage.id }
          )
          return { accepted: true }
        }

        // Fetch the queue immediately before enqueueing: holding it across
        // the awaits above could leave this task on a queue instance that
        // has since gone idle and been reclaimed, invisible to the topic's
        // current queue and its idle waiters.
        const queue = getTopicQueue(topicId)
        void queue.add(async () => {
          await fetchAndProcessAssistantResponseImpl(
            dispatch,
            getState,
            topicId,
            assistant,
            assistantMessage,
            assistantInitialIdentity?.attemptId,
            undefined,
            sendRoute,
            assistantInitialIdentity
          )
        })
      }
      // Handover completes at admission (queue.add above, never queue idle or
      // stream). userAccepted is true on every path that reaches here.
      return { accepted: userAccepted }
    } catch (error) {
      logger.error('Error in sendMessage thunk:', error as Error)
      return { accepted: userAccepted }
    } finally {
      // The OPTIONAL estimate is scheduled LAST, on its own task: the user echo is
      // published, the anchor step ran, and the assistant stub + provider queue were
      // dispatched above. A scheduler failure is contained (best effort).
      if (usageEstimateEligible) {
        scheduleDeferredUsageEstimate(dispatch, getState, topicId, userMessage, userMessageBlocks, sendRoute)
      }
      void finishTopicLoading(topicId)
    }
  }

/**
 * Loads messages and their blocks for a specific topic from the database
 * and updates the Redux store.
 */
// export const loadTopicMessagesThunk =
//   (topicId: string, forceReload: boolean = false) =>
//   async (dispatch: AppDispatch, getState: () => RootState) => {
//     return loadTopicMessagesThunkV2(topicId, forceReload)(dispatch, getState)
//   }

/**
 * Reusable semantic delete execution (single + multi-select unified).
 *
 * Cross-process authority: the renderer supplies ONLY stable root IDs.
 * Main expands user dependents, deletes in ONE transaction, and returns the
 * exact expanded deletion set plus block IDs, pre/post user group keys, the
 * post-delete segment catalog, and the full authority undo snapshot
 * (restore groups + affected segment snapshots).
 *
 * DB-first (LOCK-001): Redux/anchor changes happen ONLY after DB success; DB
 * failure leaves Redux and anchors untouched (the error propagates, no undo
 * parts are produced). One consume-cleanup, one loaded-intersection removal
 * (reducers never inject window-outside entities), one full segment replace
 * from the authority catalog (no loaded segment read), and one anchor
 * transfer from the authoritative group keys (no loaded entity lookup).
 *
 * Returns the authority response plus normalized undo parts adapted to the
 * existing `DeleteUndoAction` shapes (`GroupAnchor[]`, `TopicSegment[]`,
 * file deltas derived from the authority block wires), so callers can push
 * undo without reading loaded projection.
 */
export interface DeleteDependentsUndoParts {
  groupAnchors: GroupAnchor[]
  segmentSnapshots: TopicSegment[]
  fileReferenceDeltas: Array<{ fileId: string; delta: number }>
  /**
   * Inheritance boundaries the delete moved (branch anchors + cross-topic
   * reference endpoints), exactly as Main captured them inside the delete
   * transaction. Undo passes these back with the restore so Main reverts
   * messages and boundaries together.
   */
  boundarySnapshots: InheritanceBoundarySnapshot[]
}

export function buildDeleteDependentsUndoParts(
  response: DeleteMessagesWithDependentsResponse,
  preDeleteLoadedMessageIds?: Iterable<string>
): DeleteDependentsUndoParts {
  // Fail-closed: a missing pre-delete set yields an empty intersection, so
  // Redux injects nothing. Full messages/blocks are always kept for Main.
  const loadedSet = new Set(preDeleteLoadedMessageIds ?? [])
  const groupAnchors: GroupAnchor[] = response.restoreGroups.map((group) => {
    const messages = group.entries.map((entry) => entry.message as unknown as Message)
    const blocks = group.entries.flatMap((entry) => entry.blocks as unknown as MessageBlock[])
    const loadedMessageIds = messages.map((m) => m.id).filter((id) => loadedSet.has(id))
    return {
      messages,
      blocks,
      positionIndex: group.positionIndex,
      anchorMessageId: group.anchorMessageId,
      loadedMessageIds
    }
  })
  const now = new Date().toISOString()
  const segmentSnapshots: TopicSegment[] = response.segmentSnapshots.map((wire) => {
    const seg: TopicSegment = {
      id: wire.id,
      topicId: wire.topicId,
      name: wire.name ?? '',
      messageIds: [...wire.messageIds],
      createdAt: wire.createdAt ?? now,
      updatedAt: wire.updatedAt ?? now,
      sortOrder: wire.sortOrder,
      firstMessageId: wire.firstMessageId,
      lastMessageId: wire.lastMessageId,
      messageCount: wire.messageCount
    }
    if (typeof wire.color === 'string') {
      seg.color = wire.color
    }
    return seg
  })
  const fileReferenceDeltas: Array<{ fileId: string; delta: number }> = []
  for (const anchor of groupAnchors) {
    for (const block of anchor.blocks) {
      if (block.type === MessageBlockType.FILE || block.type === MessageBlockType.IMAGE) {
        const file = block.file
        if (file) {
          fileReferenceDeltas.push({ fileId: file.id, delta: -1 })
        }
      }
    }
  }
  // Boundary facts pass through unchanged: Main already decided which
  // relations this delete moved and what value undo must compare against.
  // A response without the field (older Main) yields no boundary restores.
  const boundarySnapshots: InheritanceBoundarySnapshot[] = Array.isArray(response.boundarySnapshots)
    ? response.boundarySnapshots
    : []
  return { groupAnchors, segmentSnapshots, fileReferenceDeltas, boundarySnapshots }
}

/**
 * Typed post-commit convergence failure for the shared semantic delete core.
 *
 * Main `deleteMessagesWithDependents` COMMITTED (source rows removed) but a
 * renderer-side post-commit step (projection dispatch / anchor transfer /
 * awaited cleanup) threw. Carries the authoritative response plus the
 * pre-delete-loaded undo parts so callers retain usable undo metadata without
 * re-deriving it from projection. `committed === true` distinguishes this
 * from a pre-commit rejection (Main never committed, safe to roll back fresh
 * copies). No recovery ownership: callers decide, never this error.
 */
export class DeletePostCommitConvergenceError extends Error {
  readonly committed = true as const
  readonly response: DeleteMessagesWithDependentsResponse
  readonly undoParts: DeleteDependentsUndoParts

  constructor(
    message: string,
    response: DeleteMessagesWithDependentsResponse,
    undoParts: DeleteDependentsUndoParts,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'DeletePostCommitConvergenceError'
    this.response = response
    this.undoParts = undoParts
  }
}

/** Narrow guard for the committed marker (works across mocked module boundaries). */
export function isDeletePostCommitConvergenceError(error: unknown): error is DeletePostCommitConvergenceError {
  if (error instanceof DeletePostCommitConvergenceError) return true
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { committed?: unknown; response?: unknown; undoParts?: unknown }
  return (
    candidate.committed === true && typeof candidate.response === 'object' && typeof candidate.undoParts === 'object'
  )
}

/**
 * Publish a same-transaction branch catalog acknowledgment directly.
 *
 * Branch mutations (`createBranch`, `moveSelectedTurnsToNewBranch`,
 * `deleteBranch`) return the complete Main catalog from the same
 * transaction, so the renderer publishes it without a follow-up
 * `listBranches` read. Fail-closed: a missing/non-array catalog, a topic
 * echo mismatch, a malformed entry, a foreign entry, or a duplicate id
 * keeps the projected catalog — and never fails the committed mutation
 * (the gap converges on the next window read). Every accepted publish
 * bumps the catalog revision through `branchesReceived`, so an older
 * in-flight guarded read can never overwrite the newer authority catalog.
 *
 * Returns true when published, false when the projection was kept.
 */
export function publishBranchCatalogAck(
  dispatch: AppDispatch,
  topicId: string,
  ack: { topicId?: unknown; branches?: unknown }
): boolean {
  if (typeof ack.topicId !== 'undefined' && ack.topicId !== topicId) {
    logger.error('[publishBranchCatalogAck] Stale topic echo; keeping the projected branch catalog.')
    return false
  }
  const catalog = ack.branches
  if (!Array.isArray(catalog)) {
    logger.error('[publishBranchCatalogAck] Ack carries no branch catalog; keeping the projected catalog.')
    return false
  }
  const seen = new Set<string>()
  for (const entry of catalog) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      logger.error('[publishBranchCatalogAck] Ack catalog entry malformed; keeping the projected catalog.')
      return false
    }
    const rec = entry as Record<string, unknown>
    if (rec.topicId !== topicId) {
      logger.error('[publishBranchCatalogAck] Ack catalog entry topic mismatch; keeping the projected catalog.')
      return false
    }
    if (
      typeof rec.id !== 'string' ||
      rec.id.length === 0 ||
      (rec.parentBranchId !== null && typeof rec.parentBranchId !== 'string') ||
      typeof rec.anchorMessageId !== 'string' ||
      rec.anchorMessageId.length === 0
    ) {
      logger.error('[publishBranchCatalogAck] Ack catalog entry malformed; keeping the projected catalog.')
      return false
    }
    if (seen.has(rec.id)) {
      logger.error('[publishBranchCatalogAck] Ack catalog entry duplicated; keeping the projected catalog.')
      return false
    }
    seen.add(rec.id)
  }
  dispatch(branchesReceived({ topicId, branches: catalog as never }))
  return true
}

/**
 * ONE shared authoritative delete acknowledgment: message/block removal plus
 * the complete Main segment catalog from an already-returned
 * `deleteMessagesWithDependents` response. No extra list (the message,
 * segment, and branch catalogs all rode the same transaction); the paired
 * `isDeletePairedFollowUp` flag keeps the local catalog install preserving
 * the valid loaded projection (raw standalone invalidation unchanged).
 */
export function publishDeleteAuthorityCatalog(
  dispatch: AppDispatch,
  topicId: string,
  response: DeleteMessagesWithDependentsResponse,
  expectedRoute?: string | null
): void {
  // Same-ack convergence of a committed semantic delete: the data source
  // already consumed this ack's envelope effects (closure/navigation/structure
  // for the source and reference targets), so the projection row + block
  // removals carry the handled marker and never infer a second invalidation.
  // A failed/pre-commit delete throws before this point (zero publication).
  dispatch(withAuthorityHandled(newMessagesActions.removeMessages({ topicId, messageIds: response.deletedMessageIds })))
  if (response.deletedBlockIds.length > 0) {
    dispatch(withAuthorityHandled(withClosureTopics(removeManyBlocks(response.deletedBlockIds), topicId)))
  }
  dispatch({
    ...replaceSegmentsForTopic({
      topicId,
      segments: response.segments as unknown as Parameters<typeof replaceSegmentsForTopic>[0]['segments']
    }),
    meta: { isDeletePairedFollowUp: true }
  } as any)
  // The branch catalog rode the same transaction: publish it as part of this
  // one acknowledgment instead of re-reading. A missing/non-array catalog or
  // a stale/foreign echo never clears the projection and never fails the
  // committed delete — the gap converges on the next window read.
  const echo = response as unknown as {
    topicId?: unknown
    branchId?: unknown
    branches?: unknown
  }
  const echoRoute = (echo.branchId ?? null) as string | null
  const wantRoute = typeof expectedRoute === 'undefined' ? echoRoute : expectedRoute
  if (echo.topicId !== topicId || echoRoute !== wantRoute) {
    logger.error('[publishDeleteAuthorityCatalog] Stale route echo; keeping the projected branch catalog.')
    return
  }
  publishBranchCatalogAck(dispatch, topicId, { branches: echo.branches })
}

async function executeDeleteCore(
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  rootIds: string[],
  addressedRoute: string | null,
  eligibleLoadedIds?: Iterable<string>
): Promise<{
  response: DeleteMessagesWithDependentsResponse
  undoParts: DeleteDependentsUndoParts
  /**
   * The route this delete actually addressed (`null` = main route). It travels
   * with the undo snapshot so undo restores the rows onto their original
   * route/owner instead of whatever route the UI happens to show later.
   */
  addressedRoute: string | null
}> {
  // Ordinary deletes capture the pre-delete loaded projection BEFORE any
  // persistence. Staged-cut callers pass the cut-time source eligibility
  // explicitly and must never read the (possibly retargeted) live projection
  // here. The intersection below bounds the Redux undo projection only; Main
  // always keeps the full authority restore groups.
  const preDeleteLoadedIds =
    typeof eligibleLoadedIds !== 'undefined'
      ? new Set<string>(eligibleLoadedIds)
      : new Set<string>(getState().messages.messageIdsByTopic?.[topicId] ?? [])
  // DB commit first (LOCK-001): Main resolves the full expansion + undo snapshot.
  // A throw here is a PRE-COMMIT failure: Main never committed, no typed marker.
  const response = await dbService.deleteMessagesWithDependents(topicId, rootIds, addressedRoute)

  // Undo parts are derived from the authoritative response plus the pre-delete
  // loaded IDs BEFORE any convergence step, so a later convergence throw never
  // loses the payload.
  const undoParts = buildDeleteDependentsUndoParts(response, preDeleteLoadedIds)

  // Post-commit convergence: every throw below means Main COMMITTED. Wrap into
  // the typed marker carrying response + undoParts; callers must NOT treat it
  // as a pre-commit failure (no fresh-copy rollback).
  try {
    // Cancel throttled block updates for the authoritative deleted blocks.
    // Cross-execution fan-out: every live scheduler drops this block id.
    response.deletedBlockIds.forEach((id) => cancelBlockEverywhere(id))

    // Consume file cleanup exactly once after commit.
    await consumeFileCleanupResult(response)

    // Redux mutations AFTER successful SQLite commit — reducers naturally
    // affect only the loaded intersection, never injecting window-outside entities.
    // ONE shared delete acknowledgment (no duplicate flags, no extra list):
    // the branch catalog rode the same transaction, so no follow-up read.
    publishDeleteAuthorityCatalog(dispatch, topicId, response, addressedRoute)

    // Renderer-owned anchor transfer from authoritative group keys (route-scoped).
    transferAnchorsWithAuthorityGroupKeys(
      dispatch,
      getState,
      topicId,
      response.previousUserMessageIds,
      response.remainingUserMessageIds,
      addressedRoute
    )
    // A deleted message may be a branch/reference inheritance boundary: Main
    // moved that boundary to the nearest surviving predecessor inside the same
    // delete transaction, and the resulting catalog published above with the
    // acknowledgment — no follow-up read (the ack is the complete catalog).
  } catch (convergenceError) {
    throw new DeletePostCommitConvergenceError(
      '[executeDeleteCore] Renderer convergence failed after Main commit; source deletion committed',
      response,
      undoParts,
      { cause: convergenceError }
    )
  }

  return { response, undoParts, addressedRoute }
}

export const executeDeleteMessagesWithDependents = async (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  rootIds: string[],
  preparedSelection?: PreparedEditSelection | null
): Promise<{
  response: DeleteMessagesWithDependentsResponse
  undoParts: DeleteDependentsUndoParts
  addressedRoute: string | null
}> => {
  // Renderer precheck against Main-authoritative capability; Main guard stays
  // final. Fail-closed before any Main call so shared/inherited targets never
  // issue a mutation (existing toast path on throw).
  if (typeof preparedSelection !== 'undefined') {
    // Prepared path: a supplied proof (including `null`) is validated by the
    // core gate against fresh state, the exact topic and the full exact root
    // group ids — with NO per-root resident fallback. The dynamic import is
    // an await boundary, so the gate reads `getState()` after it resolves.
    if (preparedSelection === null || preparedSelection.topicId !== topicId) {
      throw new Error(`Prepared edit selection does not bind topic ${topicId}`)
    }
    const editSel = await import('../editSelection')
    if (typeof editSel.requirePreparedEditSelectionMutable !== 'function') {
      throw new Error(`Prepared edit selection gate is unavailable for topic ${topicId}`)
    }
    editSel.requirePreparedEditSelectionMutable(getState(), preparedSelection, rootIds)
  } else {
    const preState = getState()
    for (const rootId of rootIds) requireMutableForActiveRoute(preState, topicId, rootId)
  }
  return executeDeleteCore(dispatch, getState, topicId, rootIds, activeRouteOf(getState, topicId))
}

/**
 * Staged-cut authority execution for cut-paste source deletion only.
 *
 * A cut stages its authority at cut time (after the edit-selection precheck):
 * the addressed source route plus the complete authority member IDs, plus the
 * cut-time SOURCE projection eligibility (which source rows were loaded and
 * therefore eligible for immediate Redux visibility on undo). Paste/redo
 * reuse that staged authority without rerequiring projection capability,
 * because a straddling source may include complete outside-loaded members,
 * and without rerequiring the current UI route, because a same-topic branch
 * switch (staged source branch != live route) must still complete. The
 * eligibility intersection uses the cut-time snapshot ONLY — never the live
 * (possibly retargeted) projection — so a paste after switching to another
 * window/branch cannot poison `loadedMessageIds` with the target's IDs. Main
 * remains the final owner guard (every root owner == addressed route, user
 * dependents all-owned, atomic) and the source of full restore payloads.
 *
 * Fail-closed before any Main call when the staged route is missing (legacy
 * provenance), invalid, or when the source projection provenance is missing,
 * mismatched (topic/route), or malformed. Ordinary delete paths stay
 * per-root guarded with a live pre-delete snapshot; this helper is
 * cut-specific and takes no generic skip flag.
 */
export interface StagedCutAuthority {
  sourceTopicId: string
  sourceBranchId: string | null
  rootIds: string[]
  /**
   * Cut-time source projection eligibility. Required (undefined/null fail
   * closed); `sourceTopicId`/`sourceBranchId` must exactly match the staged
   * authority above (null = main, undefined never equals null).
   */
  sourceProjection?: StagedCutSourceProjection | null
}

function requireStagedCutSourceEligibility(authority: StagedCutAuthority): ReadonlyArray<string> {
  const { sourceTopicId, sourceBranchId, sourceProjection } = authority
  if (typeof sourceProjection === 'undefined' || sourceProjection === null) {
    throw new Error(`[stagedCutDelete] Missing staged source projection for topic ${sourceTopicId}`)
  }
  if (typeof sourceProjection !== 'object') {
    throw new Error(`[stagedCutDelete] Invalid staged source projection for topic ${sourceTopicId}`)
  }
  if (sourceProjection.sourceTopicId !== sourceTopicId) {
    throw new Error(`[stagedCutDelete] Staged source projection topic mismatch for topic ${sourceTopicId}`)
  }
  // Strict route identity: null (main) vs string vs undefined stay distinct.
  if (
    typeof (sourceProjection as { sourceBranchId?: unknown }).sourceBranchId === 'undefined' ||
    sourceProjection.sourceBranchId !== sourceBranchId
  ) {
    throw new Error(`[stagedCutDelete] Staged source projection route mismatch for topic ${sourceTopicId}`)
  }
  if (!Array.isArray(sourceProjection.loadedMessageIds)) {
    throw new Error(`[stagedCutDelete] Invalid staged source projection ids for topic ${sourceTopicId}`)
  }
  const eligible: string[] = []
  const seen = new Set<string>()
  for (const id of sourceProjection.loadedMessageIds) {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
    seen.add(id)
    eligible.push(id)
  }
  return eligible
}

export const executeStagedCutSourceDelete = async (
  dispatch: AppDispatch,
  getState: () => RootState,
  authority: StagedCutAuthority
): Promise<{
  response: DeleteMessagesWithDependentsResponse
  undoParts: DeleteDependentsUndoParts
  addressedRoute: string | null
}> => {
  const { sourceTopicId, sourceBranchId, rootIds } = authority
  if (typeof sourceBranchId === 'undefined') {
    throw new Error(`[stagedCutDelete] Missing staged source route for topic ${sourceTopicId}`)
  }
  if (sourceBranchId !== null && !(typeof sourceBranchId === 'string' && sourceBranchId.length > 0)) {
    throw new Error(`[stagedCutDelete] Invalid staged source route for topic ${sourceTopicId}`)
  }
  if (!Array.isArray(rootIds) || rootIds.length === 0) {
    throw new Error(`[stagedCutDelete] Missing staged source roots for topic ${sourceTopicId}`)
  }
  // Cut-time eligibility (validated above) drives the undo intersection.
  // The live projection is intentionally never read here.
  const eligibleLoadedIds = requireStagedCutSourceEligibility(authority)
  // Staged-addressed: the explicitly staged source route drives the Main
  // delete independent of the current UI route. No live-route equality check:
  // a same-topic branch switch must not refuse, and Main validates every root
  // owner == staged addressed route with all-owned atomicity.
  return executeDeleteCore(dispatch, getState, sourceTopicId, rootIds, sourceBranchId, eligibleLoadedIds)
}

export const deleteMessagesWithDependentsThunk =
  (topicId: string, rootIds: string[]) => async (dispatch: AppDispatch, getState: () => RootState) => {
    return executeDeleteMessagesWithDependents(dispatch, getState, topicId, rootIds)
  }

/**
 * Thin single-message wrapper over the unified plural helper.
 *
 * Keeps the existing non-undo API (plain delete path + trace cleanup in the
 * hook). The existence guard is a single-entity check only — no loaded
 * cascade derivation; Main owns the expansion.
 */
export const deleteSingleMessageThunk =
  (topicId: string, messageId: string) => async (dispatch: AppDispatch, getState: () => RootState) => {
    const currentState = getState()
    const messageToDelete = currentState.messages.entities[messageId]
    if (!messageToDelete || messageToDelete.topicId !== topicId) {
      logger.error(`[deleteSingleMessage] Message ${messageId} not found in topic ${topicId}.`)
      return
    }

    try {
      await executeDeleteMessagesWithDependents(dispatch, getState, topicId, [messageId])
    } catch (error) {
      // Main validation/not-found failures are never silent: unified toast.
      logger.error(`[deleteSingleMessage] Failed to delete message ${messageId}:`, error as Error)
      window.toast.error(t('common.delete_failed'))
    }
  }

/**
 * Thunk to resend a user message by regenerating its associated assistant responses.
 * Semantic Main-authoritative path: supplies only stable IDs + assistant/model
 * snapshots; Main resolves the full answer group in one transaction.
 */
export const resendMessageThunk =
  (topicId: Topic['id'], userMessageToResend: Message, assistant: Assistant) =>
  async (dispatch: AppDispatch, getState: () => RootState) => {
    // Operation-scoped route capture: the resend request, anchor/config
    // route, Main-created publication, queued executions, persistence
    // callbacks, and request context selection all address this route.
    const resendRoute = activeRouteOf(getState, topicId)
    let resendGeneration = 0
    try {
      resendGeneration = selectRouteGeneration(getState(), topicId)
    } catch {
      resendGeneration = 0
    }
    try {
      const state = getState()
      const localUser = state.messages.entities[userMessageToResend.id]
      if (!localUser || localUser.topicId !== topicId) {
        logger.error(`[resendMessageThunk] Local user message ${userMessageToResend.id} not found in topic ${topicId}.`)
        throw new Error(`Local user message ${userMessageToResend.id} not found`)
      }
      // BRANCH-12 actual-write-target precheck: reading the user root never
      // requires mutability (ancestor reference). Only loaded assistant
      // members (actually reset) gate the UI. Known-immutable
      // loaded members throw fail-closed with zero IPC calls; window-outside
      // members are decided by the Main guard.
      requireLoadedAnswerMembersMutable(state, topicId, userMessageToResend.id)

      // Attachment-only end of resend: nothing of this user turn can be sent,
      // so the existing answers are left exactly as they are and the top notice
      // is the whole result — no Main reset, no empty assistant row, no
      // failed/inline answer.
      if (await endsWithoutSendableAttachments(localUser, loadedBlocksOf(state, localUser))) {
        return
      }

      // Clear cached search results for the user message being resent
      // This ensures that the regenerated responses will not use stale search results
      try {
        window.keyv.remove(`web-search-${userMessageToResend.id}`)
        window.keyv.remove(`knowledge-search-${userMessageToResend.id}`)
      } catch (error) {
        logger.warn(`Failed to clear keyv cache for message ${userMessageToResend.id}:`, error as Error)
      }

      if (!assistant.model || typeof assistant.model.id !== 'string') {
        logger.error(`[resendMessageThunk] Assistant ${assistant.id} has no usable model for resend.`)
        const noModelError = new Error('Assistant model is not configured for resend')
        noModelError.name = NO_MODEL_ERROR_NAME
        throw noModelError
      }
      const currentModel = toSemanticModelSnapshot(assistant.model)
      if (!currentModel) {
        logger.error(
          `[resendMessageThunk] Assistant ${assistant.id} model lacks full snapshot (id/provider/name/group).`
        )
        const noModelError = new Error('Assistant model is not configured for resend')
        noModelError.name = NO_MODEL_ERROR_NAME
        throw noModelError
      }

      let response: SemanticResendResponse
      try {
        response = await dbService.resendUserMessages({
          topicId,
          branchId: resendRoute,
          userMessageId: userMessageToResend.id,
          assistantId: assistant.id,
          currentModel
        })
      } catch (dbError) {
        logger.error('[resendMessageThunk] Error updating database:', dbError as Error)
        // LOCK-005: Rethrow DB persistence failure so callers (MessageEditor)
        // can keep the editor open for retry. Redux is never mutated on this path.
        throw dbError
      }

      const attemptByMessage = parseAttemptMappings(response.attempts)
      // Fail closed on any missing mapping BEFORE projection/DB/overlay
      // mutation or cancellation: a reset execution never runs with an
      // unknown (undefined) carrier, and a failed/absent reset mapping
      // preserves the previously accepted execution untouched.
      const allExecutionMessages = response.executionMessages ?? []
      const missingMapping = allExecutionMessages.find(
        (e) => !attemptByMessage.has((e.message as unknown as { id: string }).id)
      )
      if (missingMapping) {
        const missingId = (missingMapping.message as unknown as { id: string }).id
        logger.error(
          `[resendMessageThunk] Main reset acknowledgment lacks an attempt mapping for ${missingId}; failing closed without projection or queueing.`
        )
        throw new Error(`Missing attempt mapping for ${missingId}`)
      }
      // Main-authoritative resend delta: the normalized route echo and the
      // created/capability delta arrive from Main in the same transaction.
      // Identity mapping per createdIds is renderer-local; the route echo is
      // validated and no capability is ever inferred from branchId.
      const ackBranchId = response.branchId ?? null
      const ackCreatedIds = new Set(
        (response.createdMessageIds ?? []).filter((id) => typeof id === 'string' && id.length > 0)
      )
      const ackMutableIds = new Set(
        (response.mutableMessageIds ?? []).filter((id) => typeof id === 'string' && id.length > 0)
      )
      const loadedIds = new Set(getState().messages.messageIdsByTopic[topicId] ?? [])
      const userLoaded = loadedIds.has(response.askId)
      const executionEntries = allExecutionMessages.map((e) => {
        const message = e.message as unknown as Message
        const mapping = attemptByMessage.get(message.id) as ParsedAttemptMapping
        return {
          message,
          attemptId: mapping.attemptId,
          identity: identityFromAttemptMapping(topicId, message.id, mapping)
        }
      })
      // Install the Main-accepted mirror BEFORE any projection (below),
      // block cancellation, file cleanup, or queueing derived from this
      // ack. A reverse-revision ack (same epoch, not newer) installs
      // nothing, cancels nothing, projects nothing, and queues nothing.
      const acceptedEntries = executionEntries.filter((entry) => installAcceptedAssistantExecution(entry.identity))
      for (const { message } of acceptedEntries) {
        if (loadedIds.has(message.id)) {
          // Same-ack projection: the resend ack's envelope effects were already
          // consumed, so the loaded row commit never infers another invalidation.
          dispatch(
            withAuthorityHandled(newMessagesActions.updateMessage({ topicId, messageId: message.id, updates: message }))
          )
        } else if (ackCreatedIds.has(message.id) && userLoaded) {
          // Main-created member in this resend: publish row + capability
          // atomically under the captured resend route. The per-message ack
          // reuses Main's created/capability delta with the route echo
          // validated; a mismatched echo publishes nothing (fail-closed).
          // Existing IDs keep the update path above and retain capability.
          publishAppendAck(
            dispatch,
            getState,
            topicId,
            message,
            {
              topicId,
              branchId: ackBranchId,
              messageId: message.id,
              createdMessageIds: [message.id],
              mutableMessageIds: ackMutableIds.has(message.id) ? [message.id] : []
            },
            resendRoute,
            resendGeneration
          )
        }
      }
      const loadedBlockIds = new Set(Object.keys(getState().messageBlocks.entities ?? {}))
      const blocksToRemove =
        acceptedEntries.length > 0 ? (response.removedBlockIds ?? []).filter((id) => loadedBlockIds.has(id)) : []
      blocksToRemove.forEach((id) => cancelBlockEverywhere(id))
      if (blocksToRemove.length > 0) {
        // Same-ack projection of the resend ack (envelope effects already
        // consumed): remove the projection rows without a second closure bump.
        dispatch(withAuthorityHandled(withClosureTopics(removeManyBlocks(blocksToRemove), topicId)))
      }
      if (acceptedEntries.length > 0) {
        await consumeFileCleanupResult(response)
      }

      const authorityUser = {
        message: response.userMessage as unknown as Message,
        blocks: (response.userBlocks ?? []) as unknown as MessageBlock[]
      }
      // Fetched lazily on the first entry below: with no entries there is
      // no work to queue, and an eagerly created queue would never go idle.
      let queue: ReturnType<typeof getTopicQueue> | undefined
      for (const { message, attemptId, identity } of acceptedEntries) {
        const assistantConfigForThisRegen = {
          ...assistant,
          ...(message.model ? { model: message.model } : {})
        }
        queue ??= getTopicQueue(topicId)
        void queue.add(async () => {
          await fetchAndProcessAssistantResponseImpl(
            dispatch,
            getState,
            topicId,
            assistantConfigForThisRegen,
            message,
            attemptId,
            authorityUser,
            resendRoute,
            identity
          )
        })
      }
    } catch (error) {
      logger.error(`[resendMessageThunk] Error resending user message ${userMessageToResend.id}:`, error as Error)
      // LOCK-005: Rethrow so callers (MessageEditor) can keep the editor open for retry.
      throw error
    } finally {
      void finishTopicLoading(topicId)
    }
  }

/**
 * Thunk to resend a user message after its content has been edited.
 * Updates the user message's text block and then triggers the regeneration
 * of its associated assistant responses using resendMessageThunk.
 *
 * LOCK-005: Awaits resendMessageThunk and rethrows failures so callers
 * (MessageEditor) can keep the editor open for retry.
 */
export const resendUserMessageWithEditThunk =
  (topicId: Topic['id'], originalMessage: Message, assistant: Assistant) => async (dispatch: AppDispatch) => {
    // Trigger the regeneration logic for associated assistant messages
    // LOCK-005: Await and rethrow — no fire-and-forget.
    await dispatch(resendMessageThunk(topicId, originalMessage, assistant))
  }

/**
 * Thunk to regenerate a specific assistant response via the semantic command.
 * Supplies only the stable assistant ID; Main validates selected/askId/user
 * and resets only the selected message in one transaction.
 */
export const regenerateAssistantResponseThunk =
  (topicId: Topic['id'], assistantMessageToRegenerate: Message, assistant: Assistant) =>
  async (dispatch: AppDispatch, getState: () => RootState) => {
    // Operation-scoped route capture: the regenerate request, queued
    // execution, persistence callbacks, and request context selection all
    // address this route. Existing IDs retain existing capability (no new
    // rows are created on this path).
    const regenRoute = activeRouteOf(getState, topicId)
    try {
      const state = getState()
      const localSelected = state.messages.entities[assistantMessageToRegenerate.id]
      if (!localSelected || localSelected.topicId !== topicId) {
        logger.error(
          `[regenerateAssistantResponseThunk] Assistant message ${assistantMessageToRegenerate.id} not found in topic ${topicId}.`
        )
        return
      }
      try {
        requireMutableForActiveRoute(state, topicId, assistantMessageToRegenerate.id)
      } catch (precheck) {
        logger.error(
          `[regenerateAssistantResponseThunk] Message ${assistantMessageToRegenerate.id} is immutable through this route:`,
          precheck as Error
        )
        window.toast.error(t('message.error.unknown'))
        return
      }
      if (!assistantMessageToRegenerate.askId && !localSelected.askId) {
        logger.error(
          `[appendAssistantResponseThunk] Existing assistant message ${assistantMessageToRegenerate.id} does not have an askId.`
        )
        return
      }
      // Attachment-only end of regenerate: the addressed answer's user turn has
      // nothing sendable, so the existing answer is preserved untouched and the
      // top notice is the whole result — no reset, no empty row, no inline
      // failed answer. An unloaded user turn stays undecidable here and is
      // decided by the request boundary instead.
      const regeneratedUserAskId = localSelected.askId ?? assistantMessageToRegenerate.askId
      if (regeneratedUserAskId) {
        const regeneratedUser = state.messages.entities[regeneratedUserAskId]
        if (await endsWithoutSendableAttachments(regeneratedUser, loadedBlocksOf(state, regeneratedUser))) {
          return
        }
      }
      // Self-model compat: a truthy selected `modelId` preserves the old
      // retain-model path without requiring a configured assistant model.
      // Never forge a model id — omit `currentModel` when the assistant
      // model lacks the full id/provider/name/group snapshot.
      const hasSelfModelId =
        (typeof localSelected.modelId === 'string' && localSelected.modelId.length > 0) ||
        (typeof assistantMessageToRegenerate.modelId === 'string' && assistantMessageToRegenerate.modelId.length > 0)
      const snapshot = toSemanticModelSnapshot(assistant.model)
      const hasUsableAssistantModel = snapshot !== null
      if (!hasSelfModelId && !hasUsableAssistantModel) {
        logger.error(`[regenerateAssistantResponseThunk] Assistant ${assistant.id} has no usable model.`)
        return
      }
      const currentModel = snapshot ?? undefined

      let response: SemanticResendResponse
      try {
        response = await dbService.regenerateAssistantMessage({
          topicId,
          branchId: regenRoute,
          assistantMessageId: assistantMessageToRegenerate.id,
          assistantId: assistant.id,
          ...(currentModel !== undefined && { currentModel })
        })
      } catch (dbError) {
        if (dbError instanceof ChatDbResultError && dbError.code === 'NOT_FOUND') {
          logger.error(
            `[regenerateAssistantResponseThunk] Authority user query not found for assistant message ${assistantMessageToRegenerate.id}.`,
            dbError
          )
          window.toast.error(t('error.missing_user_message'))
          return
        }
        logger.error(
          `[regenerateAssistantResponseThunk] Error regenerating response for assistant message ${assistantMessageToRegenerate.id}:`,
          dbError as Error
        )
        window.toast.error(t('message.error.unknown'))
        return
      }
      const matchedAttempt = parseAttemptMappings(response.attempts).get(assistantMessageToRegenerate.id)
      const execEntry = (response.executionMessages ?? [])[0]
      if (!execEntry) {
        logger.error(
          `[regenerateAssistantResponseThunk] Empty execution messages for ${assistantMessageToRegenerate.id}.`
        )
        return
      }
      const resetAssistantMsg = execEntry.message as unknown as Message
      // Fail closed on a missing mapping BEFORE any projection/DB/overlay
      // mutation: never execute with an unknown (undefined) carrier, and
      // the previously accepted execution is preserved untouched.
      if (!matchedAttempt) {
        logger.error(
          `[regenerateAssistantResponseThunk] Main reset acknowledgment lacks an attempt mapping for ${assistantMessageToRegenerate.id}; failing closed without projection or queueing.`
        )
        window.toast.error(t('message.error.unknown'))
        return
      }
      const regenIdentity = identityFromAttemptMapping(topicId, resetAssistantMsg.id, matchedAttempt)
      // Install the Main-accepted mirror BEFORE cleanup/projection/queueing.
      // A reverse-revision ack (same epoch, not newer) is rejected silently:
      // no install, no cancel, no projection, no queue.
      if (!installAcceptedAssistantExecution(regenIdentity)) {
        return
      }
      await consumeFileCleanupResult(response)
      const loadedBlockIds = new Set(Object.keys(getState().messageBlocks.entities ?? {}))
      const blocksToRemove = (response.removedBlockIds ?? []).filter((id) => loadedBlockIds.has(id))
      blocksToRemove.forEach((id) => cancelBlockEverywhere(id))
      dispatch(
        withAuthorityHandled(
          newMessagesActions.updateMessage({ topicId, messageId: resetAssistantMsg.id, updates: resetAssistantMsg })
        )
      )
      if (blocksToRemove.length > 0) {
        // Same-ack projection of the regenerate ack (envelope effects already
        // consumed): remove the projection rows without a second closure bump.
        dispatch(withAuthorityHandled(withClosureTopics(removeManyBlocks(blocksToRemove), topicId)))
      }

      // 8. Add fetch/process call to the queue
      const queue = getTopicQueue(topicId)
      const assistantConfigForRegen = {
        ...assistant,
        ...(resetAssistantMsg.model ? { model: resetAssistantMsg.model } : {})
      }
      const authorityUser = {
        message: response.userMessage as unknown as Message,
        blocks: (response.userBlocks ?? []) as unknown as MessageBlock[]
      }
      void queue.add(async () => {
        await fetchAndProcessAssistantResponseImpl(
          dispatch,
          getState,
          topicId,
          assistantConfigForRegen,
          resetAssistantMsg,
          matchedAttempt.attemptId,
          authorityUser,
          regenRoute,
          regenIdentity
        )
      })
    } catch (error) {
      logger.error(
        `[regenerateAssistantResponseThunk] Error regenerating response for assistant message ${assistantMessageToRegenerate.id}:`,
        error as Error
      )
      // dispatch(newMessagesActions.setTopicLoading({ topicId, loading: false }))
    } finally {
      void finishTopicLoading(topicId)
    }
  }

// --- Thunk to initiate translation and create the initial block ---
export const initiateTranslationThunk =
  (
    messageId: string,
    topicId: string,
    targetLanguage: string,
    sourceBlockId?: string, // Optional: If known
    sourceLanguage?: string // Optional: If known
  ) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<string | undefined> => {
    // Return the new block ID
    try {
      const state = getState()
      const originalMessage = state.messages.entities[messageId]

      if (!originalMessage) {
        logger.error(`[initiateTranslationThunk] Original message ${messageId} not found.`)
        return undefined
      }
      try {
        requireMutableForActiveRoute(state, topicId, messageId)
      } catch (precheck) {
        logger.error(
          `[initiateTranslationThunk] Message ${messageId} is immutable through this route:`,
          precheck as Error
        )
        window.toast.error(t('translate.error'))
        return undefined
      }

      // 1. Create the initial translation block (streaming state)
      const newBlock = createTranslationBlock(
        messageId,
        '', // Start with empty content
        targetLanguage,
        {
          status: MessageBlockStatus.STREAMING, // Set to STREAMING
          sourceBlockId,
          sourceLanguage
        }
      )

      // 2. Update Redux State
      const updatedBlockIds = [...(originalMessage.blocks || []), newBlock.id]
      dispatch(withClosureTopics(upsertOneBlock(newBlock), topicId)) // Add the new block
      dispatch(
        newMessagesActions.updateMessage({
          topicId,
          messageId,
          updates: { blocks: updatedBlockIds } // Update message's block list
        })
      )

      // 3. Update Database
      // Get the final message list from Redux state *after* updates.
      // The Redux dispatches above are optimistic (pre-ack) and stay
      // unmarked: the data source consumes the ack's conservative invalidation
      // effect exactly once on success — never a handled exemption for a
      // projection that preceded authority.
      await dbService.updateMessageAndBlocks(
        topicId,
        { id: messageId, blocks: updatedBlockIds },
        [newBlock],
        [],
        undefined,
        activeRouteOf(getState, topicId)
      )
      return newBlock.id // Return the ID
    } catch (error) {
      logger.error(`[initiateTranslationThunk] Failed for message ${messageId}:`, error as Error)
      return undefined
      // Optional: Dispatch an error action or show notification
    }
  }

// --- Thunk to update the translation block with new content ---
export const updateTranslationBlockThunk =
  (blockId: string, accumulatedText: string, isComplete: boolean = false, route?: BlockWriteRouteContext) =>
  async (dispatch: AppDispatch) => {
    // Logger.log(`[updateTranslationBlockThunk] 更新翻译块 ${blockId}, isComplete: ${isComplete}`)
    try {
      const status = isComplete ? MessageBlockStatus.SUCCESS : MessageBlockStatus.STREAMING
      const changes: Partial<MessageBlock> = {
        content: accumulatedText,
        status: status
      }

      // 更新Redux状态
      // Intentional global fallback (Task A): this thunk carries only blockId,
      // so trustworthy topic ownership cannot be guaranteed here. The
      // middleware invalidates globally rather than inferring from projection.
      dispatch(updateOneBlock({ id: blockId, changes }))

      // The translation block belongs to the active topic/route the UI initiated
      // from (mutability prechecked at initiation); that addressed route rides
      // with the write when the caller supplies it. Absent = canonical parent
      // resolution.
      await updateSingleBlock(blockId, changes, undefined, undefined, route)
      // Logger.log(`[updateTranslationBlockThunk] Successfully updated translation block ${blockId}.`)
    } catch (error) {
      logger.error(`[updateTranslationBlockThunk] Failed to update translation block ${blockId}:`, error as Error)
      window.toast.error(t('translate.error'))
    }
  }

/**
 * Thunk to append a new assistant response (using a potentially different model)
 * in reply to the same user query as an existing assistant message.
 */
export const appendAssistantResponseThunk =
  (
    topicId: Topic['id'],
    existingAssistantMessageId: string, // ID of the assistant message the user interacted with
    newModel: Model, // The new model selected by the user
    assistant: Assistant, // Base assistant configuration
    traceId?: string
  ) =>
  async (dispatch: AppDispatch, getState: () => RootState) => {
    try {
      const state = getState()

      // 1. Find the existing assistant message to get the original askId
      const existingAssistantMsg = state.messages.entities[existingAssistantMessageId]
      if (!existingAssistantMsg) {
        logger.error(
          `[appendAssistantResponseThunk] Existing assistant message ${existingAssistantMessageId} not found.`
        )
        return // Stop if the reference message doesn't exist
      }
      if (existingAssistantMsg.role !== 'assistant') {
        logger.error(
          `[appendAssistantResponseThunk] Message ${existingAssistantMessageId} is not an assistant message.`
        )
        return // Ensure it's an assistant message
      }
      const askId = existingAssistantMsg.askId
      if (!askId) {
        logger.error(
          `[appendAssistantResponseThunk] Existing assistant message ${existingAssistantMessageId} does not have an askId.`
        )
        return // Stop if askId is missing
      }

      // (Optional but recommended) Verify the original user query exists
      if (!state.messages.entities[askId]) {
        logger.error(
          `[appendAssistantResponseThunk] Original user query (askId: ${askId}) not found in entities. Cannot create assistant response without corresponding user message.`
        )

        // Show error popup instead of creating error message block
        window.toast.error(t('error.missing_user_message'))

        return
      }

      // BRANCH-12 group precheck: appending creates an owned suffix row.
      // Only loaded assistant members gate the UI; reading the loaded user
      // root never blocks (ancestor reference). Any
      // loaded immutable member fails closed with zero IPC calls; the Main
      // guard stays final for window-outside members.
      try {
        requireAnswerGroupForMember(getState(), topicId, existingAssistantMessageId)
      } catch (precheck) {
        logger.error(
          `[appendAssistantResponseThunk] Answer group for ${existingAssistantMessageId} is immutable through this route:`,
          precheck as Error
        )
        return
      }

      // Attachment-only end of append: the addressed user turn has nothing
      // sendable, so no new answer row is created and no request is issued — the
      // existing answers stand and the top notice is the whole result.
      {
        const appendedUser = state.messages.entities[askId]
        if (await endsWithoutSendableAttachments(appendedUser, loadedBlocksOf(state, appendedUser))) {
          return
        }
      }

      // 2. Create the new assistant message stub
      const newAssistantMessageStub = createAssistantMessage(assistant.id, topicId, {
        askId: askId, // Crucial: Use the original askId
        model: newModel,
        modelId: newModel.id,
        traceId: traceId
      })

      // 3. Persist the stub via the stable-ID authority capability. Main
      // resolves authoritative placement in one transaction (owned anchor:
      // group tail; inherited branch anchor: suffix start — cold-window
      // safe: no loaded-relative DB index). The authoritative response
      // carries canonical wire + stable neighbors + mutability delta.
      const appendRoute = activeRouteOf(getState, topicId)
      let appendGeneration = 0
      try {
        appendGeneration = selectRouteGeneration(getState(), topicId)
      } catch {
        appendGeneration = 0
      }
      const appendResult = await dbService.insertMessagesAfterAnchor(
        topicId,
        existingAssistantMessageId,
        [{ message: newAssistantMessageStub as unknown as JsonObject, blocks: [] }],
        appendRoute
      )
      if ((appendResult.branchId ?? null) !== appendRoute) {
        logger.error(`[appendAssistantResponseThunk] Stale route response; failing closed without publication.`)
        return
      }
      // Late publication after a route switch — including away-and-back
      // (route matches again but the generation advanced) — never injects
      // rows or capability into the unrelated currently displayed route.
      let appendGenerationNow = 0
      try {
        appendGenerationNow = selectRouteGeneration(getState(), topicId)
      } catch {
        appendGenerationNow = 0
      }
      if (appendGenerationNow !== appendGeneration) {
        logger.error(`[appendAssistantResponseThunk] Stale route generation; failing closed without publication.`)
        return
      }
      if (activeRouteOf(getState, topicId) !== appendRoute) {
        logger.error(`[appendAssistantResponseThunk] Route switched mid-append; failing closed without publication.`)
        return
      }

      // Bind the Main-minted initial attempt (insert ack `.attempts[]`) for a
      // genuinely inserted assistant BEFORE projection/queueing. Missing
      // mapping fails closed: no publication, no queue, no bootstrapped carrier.
      const appendGenuinelyInserted = (appendResult.insertedMessageIds ?? []).includes(newAssistantMessageStub.id)
      const appendInitialAttempt = initialAttemptFromAck(appendResult, newAssistantMessageStub.id)
      if (appendGenuinelyInserted && !appendInitialAttempt) {
        logger.error(
          '[appendAssistantResponseThunk] Genuinely inserted assistant lacks a Main-minted attempt mapping; failing closed without publication or queueing.'
        )
        return
      }
      const appendInitialIdentity = appendInitialAttempt
        ? identityFromAttemptMapping(topicId, newAssistantMessageStub.id, appendInitialAttempt)
        : undefined
      if (!appendInitialIdentity) {
        logger.error(
          '[appendAssistantResponseThunk] Acknowledged assistant lacks a Main-minted attempt mapping; publication stands, provider request skipped.'
        )
      }
      if (appendInitialIdentity) installInitialAssistantExecution(appendInitialIdentity)

      if (appendResult.insertedBlocks.length > 0) {
        dispatch(withClosureTopics(upsertManyBlocks(appendResult.insertedBlocks as unknown as MessageBlock[]), topicId))
      }
      dispatch(
        newMessagesActions.applyInsertedMessagesAfterAnchor({
          topicId,
          route: appendRoute,
          messages: appendResult.insertedMessages as unknown as Message[],
          beforeMessageId: appendResult.beforeMessageId,
          nextMessageId: appendResult.nextMessageId,
          insertedMessageIds: appendResult.insertedMessageIds,
          mutableMessageIds: appendResult.mutableMessageIds
        })
      )

      // 4b. The newly appended response becomes the group's single selection.
      // Cross-process authority: the second transaction carries ONLY the new
      // selected ID; Main resolves the complete group (including
      // window-outside members) and persists the single selection atomically.
      // Ordering: the generation queue starts unconditionally right after the
      // stub commit above, so a second-transaction failure can never block the
      // AI streaming pipeline. Selection is then awaited in its own try/catch
      // (never fire-and-forget without catch): failure is logged privacy-safe
      // and the already-committed stub stands as DB truth — the append is NOT
      // rolled back and no success of the selection is claimed.
      // 5. Prepare and queue the processing task (unconditional after stub commit)
      const assistantConfigForThisCall = {
        ...assistant,
        model: newModel
      }
      if (appendInitialIdentity) {
        const queue = getTopicQueue(topicId)
        const requestTask = queue.add(async () => {
          await fetchAndProcessAssistantResponseImpl(
            dispatch,
            getState,
            topicId,
            assistantConfigForThisCall,
            newAssistantMessageStub, // Pass the newly created stub
            appendInitialIdentity.attemptId,
            undefined,
            appendRoute,
            appendInitialIdentity
          )
        })
        void requestTask
      }

      try {
        await dispatch(
          selectAnswerMessageThunk(topicId, newAssistantMessageStub.id, {
            joinGroupMemberId: existingAssistantMessageId
          })
        )
      } catch (error) {
        logger.error(
          `[appendAssistantResponseThunk] Failed to select appended answer; continuing with queued generation:`,
          error as Error
        )
      }
    } catch (error) {
      logger.error(`[appendAssistantResponseThunk] Error appending assistant response:`, error as Error)
      // Optionally dispatch an error action or notification
      // Resetting loading state should be handled by the underlying fetchAndProcessAssistantResponseImpl
    } finally {
      void finishTopicLoading(topicId)
    }
  }

/**
 * S6.2c-2: Main-authoritative insert after stable anchor.
 *
 * Eliminates renderer-window-relative insertIndex calculation for the primary
 * message insertion path. Main resolves the stable afterMessageId anchor and
 * assistant answer-group tail atomically before inserting (no numeric insertIndex
 * in request). Preserve two-message user+assistant behavior and askId semantics.
 * Fail closed: no Redux publication if Main fails.
 *
 * Compatibility: the positional appendMessage path remains unchanged for
 * compatibility; this thunk is the primary migrated path.
 */
export const insertMessagesThunk =
  (topicId: string, afterMessageId: string, assistantId: string) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    // BRANCH-3 bounded insertion precheck (renderer fail-closed, zero IPC on
    // proven rejection): unknown/stale/missing branch metadata rejects;
    // a loaded-but-immutable anchor rejects unless it is exactly the
    // active-branch fork anchor. Unloaded anchors stay Main-decided (no
    // local projection gating). Main stays final authority.
    {
      const state = getState()
      const active = selectActiveBranchId(state, topicId)
      if (active !== null) {
        const node = selectBranchNode(state, topicId, active)
        if (node == null || node.topicId !== topicId) {
          logger.error(`[insertMessagesThunk] Unknown branch metadata; failing closed without IPC.`)
          throw new Error(`Branch metadata for topic ${topicId} is unknown through this route`)
        }
      }
      const loaded = (state as unknown as { messages?: { messageIdsByTopic?: Record<string, string[]> } }).messages
        ?.messageIdsByTopic?.[topicId]
      const isLoaded = Array.isArray(loaded) && loaded.includes(afterMessageId)
      if (isLoaded && !isMutableForActiveRoute(state, topicId, afterMessageId)) {
        const node = active !== null ? selectBranchNode(state, topicId, active) : undefined
        const isForkAnchor =
          active !== null && node != null && node.topicId === topicId && node.anchorMessageId === afterMessageId
        if (!isForkAnchor) {
          logger.error(`[insertMessagesThunk] Anchor ${afterMessageId} is immutable through this route.`)
          throw new Error(`Anchor ${afterMessageId} is immutable through this route`)
        }
      }
    }
    const now = new Date().toISOString()

    // Create user message with block
    const userMessageId = uuid()
    const userBlockId = uuid()
    const userBlock: MessageBlock = {
      id: userBlockId,
      messageId: userMessageId,
      type: MessageBlockType.MAIN_TEXT,
      content: t('chat.message.insert.newUserMessage'),
      status: MessageBlockStatus.SUCCESS,
      createdAt: now
    }
    const userMessage: Message = {
      id: userMessageId,
      role: 'user',
      assistantId,
      topicId,
      createdAt: now,
      status: UserMessageStatus.SUCCESS,
      blocks: [userBlockId]
    }

    // Create assistant message with block
    const assistantMessageId = uuid()
    const assistantBlockId = uuid()
    const assistantBlock: MessageBlock = {
      id: assistantBlockId,
      messageId: assistantMessageId,
      type: MessageBlockType.MAIN_TEXT,
      content: t('chat.message.insert.newAssistantMessage'),
      status: MessageBlockStatus.SUCCESS,
      createdAt: now
    }
    const assistantMessage: Message = {
      id: assistantMessageId,
      role: 'assistant',
      assistantId,
      topicId,
      createdAt: now,
      status: AssistantMessageStatus.SUCCESS,
      blocks: [assistantBlockId],
      askId: userMessageId
    }

    try {
      // Primary path: Main-authoritative batch insert after stable anchor (no renderer index).
      // Main resolves durable placement (owned anchor: group tail; exact
      // fork-anchor inherited exception: suffix start) and returns canonical wire + stable
      // neighbors + mutability delta. The renderer applies that authority
      // verbatim — never local splices, never branchId-guessed capability.
      const insertRoute = activeRouteOf(getState, topicId)
      const insertResult = await dbService.insertMessagesAfterAnchor(
        topicId,
        afterMessageId,
        [
          {
            message: userMessage as unknown as JsonObject,
            blocks: [userBlock as unknown as JsonObject]
          },
          {
            message: assistantMessage as unknown as JsonObject,
            blocks: [assistantBlock as unknown as JsonObject]
          }
        ],
        insertRoute
      )
      if ((insertResult.branchId ?? null) !== insertRoute) {
        logger.error(`[insertMessagesThunk] Stale route response; failing closed without publication.`)
        throw new Error('Stale route response for insertMessagesAfterAnchor')
      }

      // Publish blocks first so message entities never reference missing blocks.
      if (insertResult.insertedBlocks.length > 0) {
        dispatch(withClosureTopics(upsertManyBlocks(insertResult.insertedBlocks as unknown as MessageBlock[]), topicId))
      } else {
        dispatch(withClosureTopics(upsertOneBlock(userBlock), topicId))
        dispatch(withClosureTopics(upsertOneBlock(assistantBlock), topicId))
      }

      // Single-commit authoritative order + capability (no intermediate
      // capability-less frame). Patched pre-existing rows are not reordered.
      dispatch(
        newMessagesActions.applyInsertedMessagesAfterAnchor({
          topicId,
          route: insertRoute,
          messages: insertResult.insertedMessages as unknown as Message[],
          beforeMessageId: insertResult.beforeMessageId,
          nextMessageId: insertResult.nextMessageId,
          insertedMessageIds: insertResult.insertedMessageIds,
          mutableMessageIds: insertResult.mutableMessageIds
        })
      )
      // Fresh complete segment catalog after the committed insert: Main may
      // have auto-joined the new pair to the anchor group in the same
      // transaction, so converge through the preserving publication (the
      // message window committed above stays intact; stale reads discard
      // silently, genuine list failure throws typed).
      await convergeTopicSegmentCatalog(dispatch, topicId, getState)

      logger.info(`[insertMessagesThunk] Inserted messages after ${afterMessageId} via Main-authoritative anchor`)
    } catch (error) {
      logger.error(`[insertMessagesThunk] Error inserting messages:`, error as Error)
      throw error
    }
  }

/**
 * S6.2c-1: Main-authoritative branch by stable anchor.
 *
 * Resolves the source prefix through a stable anchor in Main SQLite and clones it
 * atomically into the target topic. No renderer slice/index, no window-relative
 * computation. Returns the actual cloned wire for projection.
 */
export const branchMessagesToTopicThunk =
  (sourceTopicId: string, anchorMessageId: string, newTopic: Topic, sourceBranchId?: string | null) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<boolean> => {
    if (!newTopic || !newTopic.id) {
      logger.error(`[branchMessagesToTopicThunk] Invalid newTopic provided.`)
      return false
    }
    try {
      // Legacy Copy Topic (clone-prefix to a new logical topic). Sidebar
      // invocation stays main-route; an explicitly used in-chat branch route
      // clones its effective prefix instead.
      const route = sourceBranchId ?? activeRouteOf(getState, sourceTopicId)
      const { messages: clonedMessages, blocks: clonedBlocks } = await dbService.branchMessagesToTopic(
        sourceTopicId,
        newTopic.id,
        anchorMessageId,
        newTopic.assistantId,
        route
      )

      // File count parity (same as old path): bump Dexie file counts for file/image blocks
      const filesToUpdateCount: FileMetadata[] = []
      for (const block of clonedBlocks) {
        if (block.type === MessageBlockType.FILE || block.type === MessageBlockType.IMAGE) {
          const fileInfo = block.file
          if (fileInfo) filesToUpdateCount.push(fileInfo)
        }
      }
      if (filesToUpdateCount.length > 0) {
        const uniqueFiles = [...new Map(filesToUpdateCount.map((f) => [f.id, f])).values()]
        for (const file of uniqueFiles) {
          await updateFileCount(file.id, 1, false)
        }
      }

      if (clonedMessages.length > 0) {
        dispatch(
          newMessagesActions.messagesReceived({
            topicId: newTopic.id,
            messages: clonedMessages
          })
        )
      } else {
        // Anchor inclusive guarantees at least one message; empty is a no-op success without dispatch
        dispatch(
          newMessagesActions.messagesReceived({
            topicId: newTopic.id,
            messages: []
          })
        )
      }
      if (clonedBlocks.length > 0) {
        // Branch clones into the new topic only; the source topic is untouched.
        dispatch(withClosureTopics(upsertManyBlocks(clonedBlocks), newTopic.id))
      }
      return true
    } catch (error) {
      logger.error(`[branchMessagesToTopicThunk] Failed to branch messages:`, error as Error)
      return false
    }
  }

/**
 * Cross-topic history reference creation (Reference / Copy = Reference).
 *
 * READ-ONLY SOURCE operation: Main atomically creates the target topic and its
 * reference relation to the source route endpoint, returning the live foreign
 * prefix wire for projection. Never writes the source, never copies
 * messages/blocks/files, and grants no mutation. The returned prefix messages
 * keep their canonical SOURCE topicId (never restamped) so `messageIdsByTopic`
 * shares stable IDs with the source and Main excludes them from the target
 * route's `mutableMessageIds` (readonly enforced by capability, fail-closed).
 * Local-only: no sync intent.
 *
 * The target topic row is created by Main inside the same transaction — the
 * caller must NOT pre-create it (no orphan topic on failure).
 */
export const createReferencedTopicThunk =
  (
    sourceTopicId: string,
    sourceBranchId: string | null,
    anchorMessageId: string,
    newTopic: Topic,
    assistantId?: string
  ) =>
  async (dispatch: AppDispatch, _getState: () => RootState): Promise<{ topicId: string } | null> => {
    if (!newTopic || !newTopic.id || !sourceTopicId || !anchorMessageId) {
      logger.error(`[createReferencedTopicThunk] Invalid arguments.`)
      return null
    }
    try {
      const result = await dbService.createReferencedTopic(
        sourceTopicId,
        sourceBranchId,
        newTopic.id,
        anchorMessageId,
        assistantId ?? newTopic.assistantId,
        newTopic.name
      )
      const messages = result.messages as unknown as Message[]
      const blocks = result.blocks as unknown as MessageBlock[]
      if (blocks.length > 0) {
        // Read-only foreign-prefix projection: must not invalidate the closure.
        dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(blocks), newTopic.id)))
      }
      dispatch(newMessagesActions.messagesReceived({ topicId: newTopic.id, messages }))
      // The target starts with an empty owned suffix, so the last foreign-prefix
      // message is the divider boundary.
      const boundaryMessageId = messages.length > 0 ? messages[messages.length - 1].id : null
      dispatch(
        newMessagesActions.historyReferenceSet({
          topicId: newTopic.id,
          reference: {
            sourceTopicId: result.reference.sourceTopicId,
            sourceBranchId: result.reference.sourceBranchId,
            anchorMessageId: result.reference.anchorMessageId,
            sourceName: result.reference.sourceName,
            status: 'available',
            boundaryMessageId
          }
        })
      )
      return { topicId: result.topicId }
    } catch (error) {
      logger.error(`[createReferencedTopicThunk] Failed to create referenced topic:`, error as Error)
      return null
    }
  }

/**
 * Create one topic-internal branch node (the ONLY true-branch creation
 * method).
 *
 * No prefix cloning: Main inserts one branch row (topic + parent route +
 * anchor + name) and returns the effective wire (shared prefix + empty
 * suffix) for the renderer projection. BRANCH-7 owner-only anchors: the
 * anchor must be owned by the parent route (inherited references reject).
 * Local-only: no sync intent is minted. No topics are created: the caller
 * selects the new route via activeBranchSet on the SAME logical topic
 * (never addTopic/setActiveTopic).
 */
export const createBranchThunk =
  (topicId: string, parentBranchId: string | null, anchorMessageId: string, name: string) =>
  async (
    dispatch: AppDispatch,
    getState: () => RootState
  ): Promise<{ branchId: string; anchorMessageId: string } | null> => {
    if (!topicId || !anchorMessageId) {
      logger.error(`[createBranchThunk] Invalid topicId/anchorMessageId provided.`)
      return null
    }
    // BRANCH-7 owner-only precheck (renderer fail-closed, zero IPC on proven
    // reject): parent/active mismatch or unknown parent metadata rejects; a
    // loaded-but-immutable anchor rejects (inherited, including the fork
    // anchor itself). Unloaded anchors stay Main-decided (no local
    // projection gating). Main stays final authority.
    {
      const state = getState()
      const normalizedParent = typeof parentBranchId === 'string' && parentBranchId.length > 0 ? parentBranchId : null
      const active = selectActiveBranchId(state, topicId)
      if ((active ?? null) !== normalizedParent) {
        logger.error(`[createBranchThunk] Parent route mismatch; failing closed without IPC.`)
        return null
      }
      if (normalizedParent !== null) {
        const node = selectBranchNode(state, topicId, normalizedParent)
        if (node == null || node.topicId !== topicId) {
          logger.error(`[createBranchThunk] Unknown parent branch metadata; failing closed without IPC.`)
          return null
        }
      }
      const loaded = (state as unknown as { messages?: { messageIdsByTopic?: Record<string, string[]> } }).messages
        ?.messageIdsByTopic?.[topicId]
      const isLoaded = Array.isArray(loaded) && loaded.includes(anchorMessageId)
      if (isLoaded && !isMutableForActiveRoute(state, topicId, anchorMessageId)) {
        logger.error(`[createBranchThunk] Anchor ${anchorMessageId} is immutable through the parent route.`)
        return null
      }
    }
    try {
      const result = await dbService.createBranch(topicId, parentBranchId, anchorMessageId, name)

      // Project the effective route (shared prefix + empty suffix) under
      // the SAME logical topic: stable IDs are shared across routes by
      // design (Redux entities are ID-keyed; messageIdsByTopic[topicId]
      // holds the active route order after the caller switches routes).
      const effectiveMessages = result.messages as unknown as Message[]
      const effectiveBlocks = result.blocks as unknown as MessageBlock[]
      dispatch(
        newMessagesActions.messagesReceived({
          topicId,
          messages: effectiveMessages
        })
      )
      if (effectiveBlocks.length > 0) {
        // Read-only effective-route projection (branch creation wire): must not
        // invalidate the semantic closure.
        dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(effectiveBlocks), topicId)))
      }
      // The complete branch catalog rode the same Main transaction: publish
      // it directly instead of re-reading `listBranches`. Fail-closed (a
      // malformed ack keeps the projection) and never fails the committed
      // creation — every accepted publish bumps the catalog revision so an
      // older in-flight read can never overwrite it.
      publishBranchCatalogAck(dispatch, topicId, result)
      // Branch catalog change invalidates the current route window/capability:
      // the new route needs its own window. Clear stale
      // capability immediately (fail-closed); the new-route switch reloads the
      // target window, and a later parent revisit refetches fresh capability.
      // Never long-stale. Creating a branch never shrinks owner capability
      // (BRANCH-4); invalidation here is only a window-generation guard.
      try {
        dispatch(newMessagesActions.invalidateRouteMutability({ topicId }))
      } catch {
        // best-effort invalidation; never break branch creation
      }
      const newBranchId = result.branch.id
      // Deterministic per-route context-anchor inheritance (ADR §9, CW-4):
      // valid source turn index in destination maps (clone IDs remapped);
      // excluded/missing anchor on a non-empty branch establishes the CURRENT
      // `contextCount` default position; empty branches stay anchorless.
      // Anchors are route-isolated (main `topicId`, branch `topicId:branchId`).
      // Main `inherit` resolver owns the index mapping; this thunk only
      // persists the non-stale result.
      try {
        const state = getState()
        const owner = state.assistants.assistants.find((a) => a.topics.some((t) => t.id === topicId))
        if (owner) {
          const { getAssistantSettings } = await import('@renderer/services/AssistantService')
          const { anchorKeyForRoute } = await import('@renderer/services/anchorService')
          const parentRoute = typeof parentBranchId === 'string' && parentBranchId.length > 0 ? parentBranchId : null
          const parentKey = anchorKeyForRoute(topicId, parentRoute)
          const targetKey = anchorKeyForRoute(topicId, newBranchId)
          const parentAnchor =
            (getAssistantSettings(owner).contextWindowAnchor?.[parentKey] as
              | { kind: string; groupKey: string }
              | undefined) ?? null
          const sourceKey =
            parentAnchor && (parentAnchor as { kind: string }).kind === 'active'
              ? (parentAnchor as { groupKey: string }).groupKey
              : null
          const contextCount = getAssistantSettings(owner).contextCount ?? null
          try {
            const inheritRes = await dbService.resolveContextClosure({
              topicId,
              branchId: newBranchId,
              intent: 'inherit',
              sourceTopicId: topicId,
              sourceBranchId: parentRoute,
              sourceAnchorGroupKey: sourceKey,
              contextCount,
              currentAnchorGroupKey: null,
              detail: 'anchor'
            })
            const resolved = (inheritRes as { resolvedAnchorGroupKey: string | null }).resolvedAnchorGroupKey
            const fresh = getState()
            const freshOwner = fresh.assistants.assistants.find((a) => a.id === owner.id)
            const freshSettings = freshOwner ? getAssistantSettings(freshOwner) : getAssistantSettings(owner)
            const existing =
              (freshSettings.contextWindowAnchor?.[targetKey] as { kind: string; groupKey: string } | undefined) ?? null
            if (resolved !== null && resolved !== undefined) {
              if (!existing || (existing as { kind: string }).kind !== 'active') {
                const { updateAssistantSettings } = await import('../assistants')
                dispatch(
                  updateAssistantSettings({
                    assistantId: owner.id,
                    settings: {
                      contextWindowAnchor: {
                        ...freshSettings.contextWindowAnchor,
                        [targetKey]: { kind: 'active', groupKey: resolved }
                      }
                    }
                  }) as any
                )
              }
            } else {
              // Empty branch stays anchorless (I-1); ensure no stale key.
              if (existing) {
                const { updateAssistantSettings } = await import('../assistants')
                const next = { ...freshSettings.contextWindowAnchor }
                delete next[targetKey]
                dispatch(
                  updateAssistantSettings({
                    assistantId: owner.id,
                    settings: { contextWindowAnchor: next }
                  }) as any
                )
              }
            }
          } catch {
            // Inherit failure (NOT_FOUND/transport): non-empty branches still
            // need an anchor via establishment; empty branches stay anchorless.
            // Establishment is route-scoped and never recomputes valid anchors.
            if (effectiveMessages.length > 0) {
              try {
                await ensureTopicAnchorEstablished(dispatch, getState, owner.id, topicId, newBranchId)
              } catch {}
            }
          }
        }
      } catch {
        // Best-effort inheritance; never break branch creation.
      }
      // The created node is Main's own committed result: record the branch row
      // so a later undo can remove exactly this empty leaf and redo restore it.
      pushBranchCreateAction(dispatch, topicId, result.branch)
      return { branchId: newBranchId, anchorMessageId: result.branch.anchorMessageId }
    } catch (error) {
      logger.error(`[createBranchThunk] Failed to create branch:`, error as Error)
      return null
    }
  }

/**
 * Load the Main-authoritative branch catalog for the unified top selector
 * and fork dividers. Pure read; stores the projection in the topicBranch
 * slice. Missing topics resolve to null (caller keeps previous projection).
 */
/**
 * Guarded catalog read+publish shared by every post-write catalog refresh
 * that is NOT itself a same-transaction authority ack (explicit fetch and
 * any other non-ack post-write path; branch creation, move to a new branch,
 * and branch-subtree delete publish their ack catalogs directly). Reads are
 * projection-only: the fetch registers an id and captures the catalog
 * revision, then publishes only while it is still the latest request for the
 * topic and no newer authority catalog landed during the await. Older
 * in-flight reads discard silently and never overwrite a newer catalog.
 * Resolves true when published, false when discarded as stale; read failures
 * throw for the caller to handle (a refresh must never fail the write).
 */
export async function refreshBranchCatalogGuarded(
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string
): Promise<boolean> {
  // Currency guard (catalog-only, never routeGeneration): an authority ack
  // that publishes a newer catalog during this await — or a newer fetch for
  // the same topic — makes this response stale, so it must not overwrite the
  // newer projection. Late losers discard silently (projection-only read).
  const capturedRevision = selectCatalogRevision(getState(), topicId)
  const fetchId = selectCatalogFetchSeq(getState(), topicId) + 1
  dispatch(catalogFetchStarted({ topicId, fetchId }))
  const catalog = await dbService.listBranches(topicId)
  const current = getState()
  if (selectCatalogFetchSeq(current, topicId) !== fetchId) {
    logger.warn(`[refreshBranchCatalogGuarded] Superseded fetch for ${topicId}; keeping the newer catalog.`)
    return false
  }
  if (selectCatalogRevision(current, topicId) !== capturedRevision) {
    logger.warn(`[refreshBranchCatalogGuarded] Stale fetch after an authority publish for ${topicId}; discarding.`)
    return false
  }
  dispatch(branchesReceived({ topicId, branches: catalog.branches }))
  return true
}
export const fetchTopicBranchesThunk =
  (topicId: string) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    try {
      await refreshBranchCatalogGuarded(dispatch, getState, topicId)
    } catch (error) {
      logger.error(`[fetchTopicBranchesThunk] Failed to load branches for ${topicId}:`, error as Error)
    }
  }

/**
 * Persist Main-resolved context-window anchor facts into the assistant's
 * per-route anchor map, atomically in ONE settings update.
 *
 * Each entry is a Main-resolved fact: a non-empty `groupKey` writes that
 * route's anchor, `null` removes it (empty route, no anchor), and `undefined`
 * means no fact was produced — nothing is written and no anchor is invented
 * locally.
 *
 * `onlyIfCurrentGroupKey` makes the write conditional: it applies only while
 * that route's persisted anchor still equals the pre-commit value the request
 * carried. A concurrent explicit change during the IPC await therefore wins and
 * is never overwritten by a stale fact.
 *
 * The owner's anchor map is re-read from the LATEST store state at dispatch
 * time, so a write that follows an await gap can never re-publish a stale map
 * and clobber another route's anchor. Only the addressed route keys are
 * touched; the active route is never changed here.
 */
type RouteAnchorWrite = {
  routeKey: string
  groupKey: string | null | undefined
  /** Apply only while the route's current anchor equals this value. */
  onlyIfCurrentGroupKey?: string
}

function persistRouteContextAnchors(
  dispatch: AppDispatch,
  getState: () => RootState,
  assistantId: string,
  writes: RouteAnchorWrite[]
): void {
  const owner = getState().assistants.assistants.find((a) => a.id === assistantId)
  if (!owner) return
  const settings = getAssistantSettings(owner)
  let next: Record<string, ContextWindowAnchor | undefined> | null = null
  const mutable = (): Record<string, ContextWindowAnchor | undefined> => {
    if (!next) next = { ...settings.contextWindowAnchor }
    return next
  }
  for (const write of writes) {
    if (write.groupKey === undefined) continue
    const current = (next ?? settings.contextWindowAnchor)?.[write.routeKey]
    if (write.onlyIfCurrentGroupKey !== undefined) {
      const currentKey = current?.kind === 'active' ? current.groupKey : null
      if (currentKey !== write.onlyIfCurrentGroupKey) continue
    }
    if (write.groupKey === null) {
      if (!current) continue
      delete mutable()[write.routeKey]
      continue
    }
    if (current?.kind === 'active' && current.groupKey === write.groupKey) continue
    mutable()[write.routeKey] = { kind: 'active', groupKey: write.groupKey }
  }
  if (!next) return
  dispatch(updateAssistantSettings({ assistantId, settings: { contextWindowAnchor: next } }))
}

/**
 * Move selected whole turns to a newly created child branch.
 *
 * Purpose-specific ownership move: the edit-mode whole-turn selection
 * (stable group IDs addressing the source route) moves atomically to a new
 * child branch with stable IDs. Renderer prechecks fail closed with zero IPC
 * on parent/active mismatch, unknown parent metadata, unresolved selection,
 * non-owned members, orphan/incomplete groups, noncontiguous loaded groups,
 * and a missing/non-owned preceding anchor. The renderer-resolved display-order
 * message IDs ride as the mandatory `expectedSelectedMessageIds` exact-match
 * guard; Main expands the groups over the COMPLETE source route and requires
 * exact ID/order equality inside the same synchronous root transaction
 * (cropped/orphan/incomplete or changed contents fail closed with zero writes,
 * never silently moving unseen rows). Main revalidates atomically (contiguity,
 * ownership, preceding anchor, segments) in the same root transaction and
 * re-parents any existing branch whose anchor falls inside the moved range onto
 * the new branch, leaving that branch's effective route verbatim.
 *
 * Route currency: prechecks run on fresh state immediately before IPC and the
 * route/generation is rechecked before IPC (zero IPC on change) and before
 * any post-commit navigation (no forced navigation when the user moved
 * elsewhere; the source stale window is invalidated only when it is still the
 * resident, never clobbering the newly active route).
 *
 * Post-commit: the committed DB result is tracked; a failed new-route load
 * never leaves the new-active route with the stale source window and never
 * returns null (which would wrongly imply the DB did not move). Load throw
 * clears to an explicit empty fail-closed window on the new route; load
 * supersession (void) preserves the user's current route with no forced
 * navigation. Committed success is returned even when navigation failed.
 *
 * On success: clears the edit selection, publishes the same-transaction ack
 * catalog (no follow-up list), activates the new branch, and loads its
 * bounded route window with
 * mutability through the existing atomic route navigation lifecycle (never a
 * full effective array injection). Context anchor inheritance follows the
 * governed create/route rule.
 */
export const moveSelectedTurnsToNewBranchThunk =
  (
    topicId: string,
    sourceBranchId: string | null,
    selectedGroupIds: string[],
    name: string,
    preparedSelection?: PreparedEditSelection | null
  ) =>
  async (
    dispatch: AppDispatch,
    getState: () => RootState
  ): Promise<{ branchId: string; anchorMessageId: string; movedMessageIds: string[] } | null> => {
    if (!topicId || !Array.isArray(selectedGroupIds) || selectedGroupIds.length === 0 || !name) {
      logger.error(`[moveSelectedTurnsToNewBranchThunk] Invalid topicId/selection/name provided.`)
      return null
    }
    const normalizedSource = typeof sourceBranchId === 'string' && sourceBranchId.length > 0 ? sourceBranchId : null
    // Route generation at entry (before any await): the dynamic imports below
    // are await boundaries where the route may change. Prechecks must use
    // fresh state immediately before IPC and the generation must still match
    // entry (zero IPC when the user moved away and back).
    let entryGeneration = 0
    try {
      entryGeneration = selectRouteGeneration(getState(), topicId)
    } catch {
      entryGeneration = 0
    }
    const editSel = await import('../editSelection')
    // Hoisted before IPC (same execution-time dynamic modules, no new static
    // cycle): the post-commit path below must run synchronously from the
    // committed result through `activeBranchSet`, so a catalog observer can
    // never see the ack-published catalog without the activation that
    // belongs to the same commit. Pre-IPC gating above already covers these
    // await boundaries (fresh state + generation recheck before IPC).
    const [{ activeBranchSet }, { clearSelection }] = await Promise.all([
      import('../topicBranch'),
      import('../editMode')
    ])
    const runMovePrechecks = (
      state: RootState
    ): {
      expectedDisplayOrdered: string[]
      precedingId: string
      ownerAssistantId?: string
      contextAnchorInheritance?: MoveContextAnchorInheritanceInput
    } | null => {
      const active = selectActiveBranchId(state, topicId)
      if ((active ?? null) !== normalizedSource) {
        logger.error(`[moveSelectedTurnsToNewBranchThunk] Source route mismatch; failing closed without IPC.`)
        return null
      }
      if (normalizedSource !== null) {
        const node = selectBranchNode(state, topicId, normalizedSource)
        if (node == null || node.topicId !== topicId) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Unknown source branch metadata; failing closed.`)
          return null
        }
      }
      let expectedDisplayOrdered: string[]
      let precedingId: string
      if (typeof preparedSelection !== 'undefined') {
        // Prepared path: a supplied proof (including `null`) is validated by
        // the core gate against this fresh state and the exact requested
        // group ids — no resident fallback. Contiguity and the mutable
        // predecessor ride the proof facts; Main's exact expected-match
        // remains the final authority below/inside the transaction.
        if (
          preparedSelection === null ||
          preparedSelection.status !== 'ready' ||
          preparedSelection.topicId !== topicId
        ) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Prepared selection not ready; failing closed without IPC.`)
          return null
        }
        let resolvedPrepared: string[]
        try {
          if (typeof editSel.requirePreparedEditSelectionMutable !== 'function') {
            throw new Error('Prepared edit selection gate is unavailable')
          }
          // Core gate signature: (state, prepared, selectedGroupIds?).
          resolvedPrepared = editSel.requirePreparedEditSelectionMutable(state, preparedSelection, selectedGroupIds)
        } catch {
          logger.error(
            `[moveSelectedTurnsToNewBranchThunk] Prepared selection invalid or stale; failing closed without IPC.`
          )
          return null
        }
        if (!Array.isArray(resolvedPrepared) || resolvedPrepared.length === 0) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Prepared selection unresolved; failing closed without IPC.`)
          return null
        }
        if (preparedSelection.isContiguous !== true) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Noncontiguous selection; failing closed.`)
          return null
        }
        if (!preparedSelection.predecessorMessageId || preparedSelection.predecessorMutable !== true) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] No mutable preceding anchor; failing closed.`)
          return null
        }
        expectedDisplayOrdered = [...resolvedPrepared]
        precedingId = preparedSelection.predecessorMessageId
      } else {
        const resolved = editSel.resolveEditSelectionMessageIds(state, topicId, selectedGroupIds)
        if (!resolved || resolved.length === 0) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Unresolved selection; failing closed without IPC.`)
          return null
        }
        if (!editSel.selectIsEditSelectionMutable(state, topicId, selectedGroupIds)) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Selection not owned; failing closed without IPC.`)
          return null
        }
        const loaded = (state as unknown as { messages?: { messageIdsByTopic?: Record<string, string[]> } }).messages
          ?.messageIdsByTopic?.[topicId]
        if (!Array.isArray(loaded) || loaded.length === 0) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Unknown loaded projection; failing closed.`)
          return null
        }
        // Known-incomplete/orphan guard (renderer-visible part): every selected
        // group root must itself be loaded. An assistant-only orphan group (user
        // root outside the loaded window) disables here; Main's exact expected
        // match remains the final authority for window-outside members the
        // renderer cannot see. No new projection completeness subsystem.
        try {
          const entities = (
            state as unknown as { messages?: { entities?: Record<string, { id: string; role: string } | undefined> } }
          ).messages?.entities
          const loadedSet = new Set(loaded)
          for (const gid of selectedGroupIds) {
            if (!loadedSet.has(gid)) {
              logger.error(`[moveSelectedTurnsToNewBranchThunk] Selection group root not resident; failing closed.`)
              return null
            }
            const root = entities?.[gid]
            if (!root) {
              logger.error(`[moveSelectedTurnsToNewBranchThunk] Selection group root unknown; failing closed.`)
              return null
            }
          }
        } catch {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Orphan check failed; failing closed.`)
          return null
        }
        const loadedSet = new Set(loaded)
        for (const id of resolved) {
          if (!loadedSet.has(id)) {
            logger.error(`[moveSelectedTurnsToNewBranchThunk] Selection not resident; failing closed.`)
            return null
          }
        }
        // Display-order normalization: Main compares exact display order, so the
        // renderer request carries the loaded-order sort (any input order ok).
        expectedDisplayOrdered = [...resolved].sort((a, b) => loaded.indexOf(a) - loaded.indexOf(b))
        const firstIdx = loaded.indexOf(expectedDisplayOrdered[0])
        if (firstIdx === -1) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Selection unknown; failing closed.`)
          return null
        }
        for (let i = 1; i < expectedDisplayOrdered.length; i++) {
          if (loaded.indexOf(expectedDisplayOrdered[i]) - loaded.indexOf(expectedDisplayOrdered[i - 1]) !== 1) {
            logger.error(`[moveSelectedTurnsToNewBranchThunk] Noncontiguous selection; failing closed.`)
            return null
          }
        }
        if (firstIdx === 0) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] No preceding anchor; failing closed.`)
          return null
        }
        precedingId = loaded[firstIdx - 1]
        if (!isMutableForActiveRoute(state, topicId, precedingId)) {
          logger.error(`[moveSelectedTurnsToNewBranchThunk] Preceding anchor not owned; failing closed.`)
          return null
        }
      }
      try {
        const segState = (
          state as unknown as {
            topicSegments?: {
              segmentsByTopic?: Record<string, string[]>
              segments?: { entities?: Record<string, { messageIds?: string[] }> }
            }
          }
        ).topicSegments
        const segIds = segState?.segmentsByTopic?.[topicId]
        if (Array.isArray(segIds) && segIds.length > 0) {
          const entities = segState?.segments?.entities ?? {}
          const movedSet = new Set(expectedDisplayOrdered)
          for (const segId of segIds) {
            const memberIds = entities[segId]?.messageIds
            if (!Array.isArray(memberIds) || memberIds.length === 0) continue
            let inside = 0
            for (const mid of memberIds) {
              if (movedSet.has(mid)) inside++
            }
            if (inside > 0 && inside < memberIds.length) {
              logger.error(`[moveSelectedTurnsToNewBranchThunk] Segment cuts selection; failing closed.`)
              return null
            }
          }
        }
      } catch {
        logger.error(`[moveSelectedTurnsToNewBranchThunk] Segment check failed; failing closed.`)
        return null
      }
      // Pre-commit capture of the renderer-owned context-window facts: the
      // source route anchor and the assistant window size at commit time ride
      // WITH the move request, so Main resolves the destination anchor inside
      // the same transaction against the PRE-MOVE source route. Reading them
      // after the commit would resolve against the already-mutated source and
      // silently land on the default window position.
      const owner = state.assistants.assistants.find((a) => a.topics.some((t) => t.id === topicId))
      if (!owner) {
        // No owner assistant → nothing could persist a destination anchor;
        // request no fact and never invent one.
        return { expectedDisplayOrdered, precedingId }
      }
      const preCommitSettings = getAssistantSettings(owner)
      const parentRouteKey = anchorKeyForRoute(topicId, normalizedSource)
      const parentAnchor = preCommitSettings.contextWindowAnchor?.[parentRouteKey]
      return {
        expectedDisplayOrdered,
        precedingId,
        ownerAssistantId: owner.id,
        contextAnchorInheritance: {
          sourceAnchorGroupKey: parentAnchor?.kind === 'active' ? parentAnchor.groupKey : null,
          contextCount: preCommitSettings.contextCount ?? null
        }
      }
    }
    // Fresh pre-IPC gate: current route/generation must still match the
    // caller's addressed source; zero IPC on any change before the call
    // (including away-and-back, detected via generation).
    const freshBeforeIpc = getState()
    let generationBeforeIpc = 0
    try {
      generationBeforeIpc = selectRouteGeneration(freshBeforeIpc, topicId)
    } catch {
      generationBeforeIpc = 0
    }
    if (generationBeforeIpc !== entryGeneration) {
      logger.error(`[moveSelectedTurnsToNewBranchThunk] Route generation changed before IPC; failing closed.`)
      return null
    }
    const precheck = runMovePrechecks(freshBeforeIpc)
    if (!precheck) {
      return null
    }
    let result: Awaited<ReturnType<typeof dbService.moveSelectedTurnsToNewBranch>>
    try {
      result = await dbService.moveSelectedTurnsToNewBranch(
        topicId,
        sourceBranchId,
        selectedGroupIds,
        name,
        precheck.expectedDisplayOrdered,
        precheck.contextAnchorInheritance
      )
    } catch (error) {
      logger.error(`[moveSelectedTurnsToNewBranchThunk] Failed to move turns:`, error as Error)
      return null
    }
    // Commit tracked: the DB move succeeded. Everything below must return the
    // committed success (never null) so callers never toast a wrong
    // "move failed" after the commit.
    const committed = {
      branchId: result.branch.id,
      anchorMessageId: result.anchorMessageId,
      movedMessageIds: result.movedMessageIds
    }
    // The move is Main's committed authority result: record its own snapshot so
    // undo restores the source ownership/order and redo re-splits it, with the
    // same branch and message identities.
    pushBranchMoveAction(dispatch, topicId, result.historySnapshot)
    // Write the committed destination anchor (and the deterministic source
    // transfer, when Main reported one) BEFORE this thunk's own
    // activeBranchSet and before any await gap: the commit is durable, so the
    // routes must carry their Main-resolved anchors whether or not the viewport
    // load below publishes, is superseded, or the user switches away. Both keys
    // ride ONE settings update built from the latest owner map, so an
    // unrelated route key is never clobbered.
    if (precheck.ownerAssistantId) {
      const writes: RouteAnchorWrite[] = [
        { routeKey: anchorKeyForRoute(topicId, result.branch.id), groupKey: result.resolvedContextAnchorGroupKey }
      ]
      const transfer = result.sourceContextAnchorTransfer
      if (transfer) {
        // Conditional: only while the source route still carries the anchor the
        // request was built from. An explicit user re-anchor during the commit
        // await wins; the destination write still happens.
        writes.push({
          routeKey: anchorKeyForRoute(topicId, normalizedSource),
          groupKey: transfer.toGroupKey,
          onlyIfCurrentGroupKey: transfer.fromGroupKey
        })
      }
      persistRouteContextAnchors(dispatch, getState, precheck.ownerAssistantId, writes)
    }
    const effectiveBlocks = result.blocks as unknown as MessageBlock[]
    if (effectiveBlocks.length > 0) {
      try {
        dispatch(withClosureTopics(upsertManyBlocks(effectiveBlocks), topicId))
      } catch {
        // best-effort block publish; the route load below republishes
      }
    }
    // The complete branch catalog rode the same Main transaction: publish
    // it directly instead of re-reading `listBranches` (fail-closed; never
    // fails the committed move). Every accepted publish bumps the catalog
    // revision so an older in-flight read can never overwrite it.
    publishBranchCatalogAck(dispatch, topicId, result)
    // `activeBranchSet`/`clearSelection` are hoisted above the IPC: no await
    // may sit between the ack publish and the activation below.
    // Post-commit route guard: the user may have moved elsewhere during the
    // commit await. Preserve their route: no forced navigation, and
    // invalidate the stale source window only when it is still the resident
    // (never clobber the newly active route's capability).
    {
      const afterCommit = getState()
      const activeAfterCommit = selectActiveBranchId(afterCommit, topicId)
      let generationAfterCommit = 0
      try {
        generationAfterCommit = selectRouteGeneration(afterCommit, topicId)
      } catch {
        generationAfterCommit = 0
      }
      if ((activeAfterCommit ?? null) !== normalizedSource || generationAfterCommit !== generationBeforeIpc) {
        try {
          const storedRoute = (
            afterCommit as unknown as { messages?: { mutableRouteByTopic?: Record<string, string | null> } }
          ).messages?.mutableRouteByTopic?.[topicId]
          if ((storedRoute ?? null) === normalizedSource) {
            dispatch(newMessagesActions.invalidateRouteMutability({ topicId }))
          }
        } catch {
          // best-effort invalidation; never break the committed move
        }
        try {
          dispatch(clearSelection())
        } catch {
          // best-effort selection clear; never break the committed move
        }
        logger.warn(
          `[moveSelectedTurnsToNewBranchThunk] Route changed during commit; preserving current route without forced navigation.`
        )
        return committed
      }
      try {
        const storedRoute = (
          afterCommit as unknown as { messages?: { mutableRouteByTopic?: Record<string, string | null> } }
        ).messages?.mutableRouteByTopic?.[topicId]
        if ((storedRoute ?? null) === normalizedSource) {
          dispatch(newMessagesActions.invalidateRouteMutability({ topicId }))
        } else if (storedRoute === undefined) {
          try {
            dispatch(newMessagesActions.invalidateRouteMutability({ topicId }))
          } catch {}
        }
      } catch {
        // best-effort invalidation; never break the move
      }
    }
    const newBranchId = result.branch.id
    try {
      dispatch(clearSelection())
    } catch {
      // best-effort selection clear; never break the move
    }
    dispatch(activeBranchSet({ topicId, branchId: newBranchId }))
    // Bounded new-route load: throw and supersession (void) both preserve the
    // committed success. Throw with the new route still active clears the
    // stale source window to an explicit empty fail-closed frame (never stale
    // source messages under the new-active route). Supersession preserves the
    // user's newer route with no forced navigation.
    let loadOutcome: unknown
    let loadThrew = false
    try {
      loadOutcome = await dispatch(loadRouteMessagesThunk(topicId, newBranchId, { kind: 'latest' }))
    } catch (loadError) {
      loadThrew = true
      logger.error(`[moveSelectedTurnsToNewBranchThunk] New-route load failed after commit:`, loadError as Error)
      loadOutcome = undefined
    }
    {
      const afterLoad = getState()
      const activeAfterLoad = selectActiveBranchId(afterLoad, topicId)
      if ((activeAfterLoad ?? null) !== newBranchId) {
        // Superseded (or user moved during load): a newer route owns the
        // projection now. No forced navigation back; committed success stands.
        logger.warn(
          `[moveSelectedTurnsToNewBranchThunk] Route superseded during new-route load; preserving current route.`
        )
        return committed
      }
      if (loadThrew || loadOutcome === undefined) {
        if (loadThrew) {
          // Explicit fail-closed: the new-active route must not keep the stale
          // source message window. Publish an empty window + empty capability
          // for the new route (atomic clear, retryable via route effects).
          try {
            dispatch(
              newMessagesActions.rebaseRouteMessages({
                topicId,
                messages: [],
                route: newBranchId,
                mutableMessageIds: []
              })
            )
          } catch {
            // best-effort clear; committed success still stands
          }
        }
        // Void without throw while still on the new route: a superseded read
        // discarded itself but no newer navigation claimed the route. The
        // committed success stands; the route effect reloads on demand.
        return committed
      }
    }
    return committed
  }

/**
 * Thunk to edit properties of a message and/or its associated blocks.
 * Persists ALL changes in a SINGLE atomic SQLite transaction FIRST,
 * then commits Redux state on success.
 *
 * LOCK-001: SQLite-authoritative ordering — one atomic persistence
 * precedes committed Redux edit state; failure propagates so callers
 * (editor) can keep the editing surface open and avoid divergent state.
 *
 * Accepts optional blockIdsToDelete for blocks that should be removed
 * atomically in the same transaction as message patch and block upserts.
 */
export const updateMessageAndBlocksThunk =
  (
    topicId: string,
    // Allow messageUpdates to be optional or just contain the ID if only blocks are updated
    messageUpdates: (Partial<Message> & Pick<Message, 'id'>) | null, // ID is always required for context
    blockUpdatesList: MessageBlock[], // Block updates to upsert
    blockIdsToDelete: string[] = [] // Block IDs to delete atomically in the same transaction
  ) =>
  async (dispatch: AppDispatch, getState?: () => RootState): Promise<FileCleanupResult> => {
    const messageId = messageUpdates?.id

    if (messageUpdates && !messageId) {
      logger.error('[updateMessageAndBlocksThunk] Message ID is required.')
      return { affectedFileIds: [], remainingReferenceCounts: {} }
    }
    if (messageId && getState) {
      try {
        requireMutableForActiveRoute(getState(), topicId, messageId)
      } catch (precheck) {
        logger.error(
          `[updateMessageAndBlocksThunk] Message ${messageId} is immutable through this route:`,
          precheck as Error
        )
        throw precheck
      }
    }

    // 1. Atomic SQLite persistence (LOCK-001)
    // One IPC command: message patch + block upserts + block deletions in a single transaction.
    // If this fails, the error propagates and Redux is never touched. The data
    // source consumes the ack's conservative invalidation effect exactly once
    // on success, so this thunk never restates that rule.
    const response = await dbService.updateMessageAndBlocks(
      topicId,
      messageUpdates ?? { id: messageId! },
      blockUpdatesList,
      blockIdsToDelete,
      undefined,
      activeRouteOf(getState, topicId)
    )

    // 2. Commit to Redux AFTER successful SQLite persistence (the invalidation
    // is already consumed by the data source, so these same-ack commits carry
    // the handled marker).
    if (messageUpdates && messageId) {
      // Strip identity fields for Redux patch (LOCK-002: id, topicId, sortOrder must not be in changes)
      // oxlint-disable-next-line @typescript-eslint/no-unused-vars
      const {
        id: _id,
        topicId: _tid,
        sortOrder: _so,
        ...actualMessageChanges
      } = messageUpdates as Record<string, unknown>

      // Only dispatch message update if there are actual changes beyond identity fields
      if (Object.keys(actualMessageChanges).length > 0) {
        dispatch(
          withAuthorityHandled(
            newMessagesActions.updateMessage({
              topicId,
              messageId,
              updates: actualMessageChanges
            })
          )
        )
      }
    }

    if (blockUpdatesList.length > 0) {
      dispatch(withAuthorityHandled(withClosureTopics(upsertManyBlocks(blockUpdatesList), topicId)))
    }

    if (blockIdsToDelete.length > 0) {
      dispatch(withAuthorityHandled(withClosureTopics(removeManyBlocks(blockIdsToDelete), topicId)))
    }

    return response
  }

/**
 * Cross-process authority answer selection.
 *
 * DB-first, single-commit:
 * 1. ONE `selectAnswerMessage` ChatDb command with the selected ID only →
 *    ONE Main root SQLite transaction resolves the complete answer group
 *    (topic/role/askId validated, cross-topic fail-closed) and persists
 *    exactly one foldSelected=true atomically. The data source dispatches
 *    `updateTopicUpdatedAt` exactly once on success — this thunk must NOT
 *    dispatch it again.
 * 2. On success, ONE plural `updateManyMessages` Redux dispatch commits the
 *    authoritative group, intersected with the currently loaded projection
 *    (never injects window-outside entities).
 * 3. On DB failure the error propagates and NO Redux commit happens.
 */
export const selectAnswerMessageThunk =
  (topicId: string, selectedMessageId: string, opts?: { joinGroupMemberId?: string }) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    // BRANCH-12 actual-write-target precheck: the selection flips every
    // actually-written assistant member atomically, so the loaded assistant
    // members must all be owned. Reading the loaded user root never blocks.
    // Unknown group or any loaded non-owned member throws fail-closed before
    // any IPC call; Main resolves window-outside members.
    //
    // `joinGroupMemberId` (append path only): the selected ID is a just-
    // inserted stub that is not yet in the loaded projection — precheck the
    // joined anchor's group instead. The anchor group was verified before
    // the insert and Main re-resolves the full group authoritatively.
    const precheckId =
      typeof opts?.joinGroupMemberId === 'string' && opts.joinGroupMemberId.length > 0
        ? opts.joinGroupMemberId
        : selectedMessageId
    try {
      requireAnswerGroupForMember(getState(), topicId, precheckId)
    } catch (precheck) {
      logger.error(
        `[selectAnswerMessageThunk] Message ${selectedMessageId} is immutable through this route:`,
        precheck as Error
      )
      throw precheck
    }
    // 1. Atomic Main-authoritative persistence (DB-first, LOCK-001).
    const response = await dbService.selectAnswerMessage(topicId, selectedMessageId, activeRouteOf(getState, topicId))

    // 2. ONE plural Redux commit intersected with the loaded projection.
    const state = getState()
    const loadedIds = state.messages.messageIdsByTopic[topicId] || []
    const loadedSet = new Set(loadedIds)
    const visibleUpdates = response.messageIds
      .filter((id) => loadedSet.has(id))
      .map((messageId) => ({
        messageId,
        updates: { foldSelected: messageId === response.selectedMessageId }
      }))
    if (visibleUpdates.length > 0) {
      // Same-ack projection of the Main-authoritative answer group: the ack's
      // envelope effects were already consumed, so this commit never infers a
      // second closure invalidation.
      dispatch(withAuthorityHandled(newMessagesActions.updateManyMessages({ topicId, updates: visibleUpdates })))
    }
    // updateTopicUpdatedAt is dispatched exactly once by the data source.
  }

/**
 * BRANCH-12: group-level atomic `useful` toggle.
 *
 * DB-first, single-commit:
 * 1. ONE `selectUsefulAnswer` ChatDb command with the toggled ID only →
 *    ONE Main root SQLite transaction resolves the complete answer group
 *    (including window-outside members, topic/role/askId validated,
 *    cross-topic fail-closed), requires every actually-written member owned, and persists
 *    exactly one useful=true atomically (or a full clear when the target
 *    is already the useful member). The data source dispatches
 *    `updateTopicUpdatedAt` exactly once on success — this thunk must NOT
 *    dispatch it again.
 * 2. On success, ONE plural `updateManyMessages` Redux dispatch commits the
 *    authoritative group, intersected with the currently loaded projection
 *    (never injects window-outside entities).
 * 3. On DB failure the error propagates and NO Redux commit happens.
 */
export const selectUsefulAnswerThunk =
  (topicId: string, messageId: string) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    // Group precheck mirrors selectAnswer: the toggle clears/sets every
    // group member atomically. Unknown group or any loaded immutable member
    // throws fail-closed before any IPC call.
    try {
      requireAnswerGroupForMember(getState(), topicId, messageId)
    } catch (precheck) {
      logger.error(`[selectUsefulAnswerThunk] Message ${messageId} is immutable through this route:`, precheck as Error)
      throw precheck
    }
    // 1. Atomic Main-authoritative persistence (DB-first, LOCK-001).
    const response = await dbService.selectUsefulAnswer(topicId, messageId, activeRouteOf(getState, topicId))

    // 2. ONE plural Redux commit intersected with the loaded projection.
    const state = getState()
    const loadedIds = state.messages.messageIdsByTopic[topicId] || []
    const loadedSet = new Set(loadedIds)
    const visibleUpdates = response.messageIds
      .filter((id) => loadedSet.has(id))
      .map((id) => ({
        messageId: id,
        updates: { useful: id === response.usefulMessageId ? true : undefined }
      }))
    if (visibleUpdates.length > 0) {
      // Same-ack projection of the Main-authoritative useful group: the ack's
      // envelope effects were already consumed, so this commit never infers a
      // second closure invalidation.
      dispatch(withAuthorityHandled(newMessagesActions.updateManyMessages({ topicId, updates: visibleUpdates })))
    }
    // updateTopicUpdatedAt is dispatched exactly once by the data source.
  }

export const removeBlocksThunk =
  (topicId: string, messageId: string, blockIdsToRemove: string[]) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    if (!blockIdsToRemove.length) {
      logger.warn('[removeBlocksThunk] No block IDs provided to remove.')
      return
    }

    try {
      const state = getState()
      const message = state.messages.entities[messageId]

      if (!message) {
        logger.error(`[removeBlocksThunk] Message ${messageId} not found in state.`)
        return
      }
      try {
        requireMutableForActiveRoute(state, topicId, messageId)
      } catch (precheck) {
        logger.error(`[removeBlocksThunk] Message ${messageId} is immutable through this route:`, precheck as Error)
        throw precheck
      }
      const blockIdsToRemoveSet = new Set(blockIdsToRemove)

      const updatedBlockIds = (message.blocks || []).filter((id) => !blockIdsToRemoveSet.has(id))

      // LOCK-002: Only send minimal identity + changed field to SQLite.
      // Strip all contract-forbidden identity/order fields (id, topicId, sortOrder).
      const messagePatch = { id: messageId, blocks: updatedBlockIds }

      const removeResponse = await dbService.updateMessageAndBlocks(
        topicId,
        messagePatch,
        [],
        blockIdsToRemove,
        undefined,
        activeRouteOf(getState, topicId)
      )
      await consumeFileCleanupResult(removeResponse)
      // The data source already consumed the same-ack conservative invalidation
      // (a Main failure throws above and never invalidates), so the DB-first
      // Redux commits below carry the handled marker without a second signal.
      // Cancel throttled block updates (file cleanup handled by consumeFileCleanupResult)
      blockIdsToRemove.forEach((id) => cancelBlockEverywhere(id))

      dispatch(
        withAuthorityHandled(
          newMessagesActions.updateMessage({ topicId, messageId, updates: { blocks: updatedBlockIds } })
        )
      )

      // File cleanup already consumed; Redux-only block removal
      if (blockIdsToRemove.length > 0) {
        dispatch(withAuthorityHandled(withClosureTopics(removeManyBlocks(blockIdsToRemove), topicId)))
      }
    } catch (error) {
      logger.error(`[removeBlocksThunk] Failed to remove blocks from message ${messageId}:`, error as Error)
      throw error
    }
  }

//以下内容从原 messageThunk.v2.ts 迁移过来，原文件已经删除
//原因：v2.ts并不是v2数据重构的一部分，而相关命名对v2重构造成重大误解，故两文件合并，以消除误解

// S6.1 helpers — R-02/R-03 sizing and validation (shared)

function clampWindowLimit(raw: unknown): number {
  const n = typeof raw === 'number' ? Math.floor(raw) : INITIAL_MESSAGES_COUNT
  if (!Number.isFinite(n)) return INITIAL_MESSAGES_COUNT
  return Math.min(100, Math.max(1, n))
}

// Re-export shared validator for tests and consumers; local alias preserves prior import path.
export const validateWindowResponse = isValidWindowResponse

// S6.1 same-topic stale-bootstrap guard — module-private monotonic sequence plus per-topic latest token.
// Prevents overlapping loadTopicMessagesThunk(topicId) latest responses from publishing out of order.
// Viewport generation cannot be reused because bootstrap runs outside Messages.
let loadTopicMessagesRequestSeq = 0
const latestLoadTopicMessagesRequestByTopic = new Map<string, number>()
/**
 * Pending route-window restore (single-flight topic-return A→B→A).
 *
 * A `loadRouteMessagesThunk` window read registers its in-flight execution
 * here (sync prefix, per topic) so a bootstrap that dispatches later in the
 * same switch (child TOP effect before parent bootstrap) can adopt the same
 * ongoing read instead of fetching a competing latest. Adoption reuses the
 * restore's request token (no bump): the newest same-topic dispatch still
 * supersedes via the shared map, preserving rapid ABA protection. Entries
 * are removed on settle with an identity check, so newer restores are never
 * reclaimed and nothing leaks.
 */
interface PendingRouteRestore {
  route: string | null
  requestSeq: number
  kind: 'latest' | 'around'
  request: FetchMessagesWindowRequest
  promise: Promise<FetchMessagesWindowResponse | void>
  /** Resident applicability generation read at route-dispatch registration. */
  publicationGeneration: number
}
const pendingRouteRestoreByTopic = new Map<string, PendingRouteRestore>()
/**
 * Proven dispatch-source registration of a deferred route-window read.
 *
 * Renderer-local identity (never a shared DTO, never persisted): the per-topic
 * single-flight entry a `loadRouteMessagesThunk` read registered in its sync
 * prefix, plus the resident applicability generation captured at that same
 * registration. The only producer is `dispatchDeferredRouteWindowRead`, which
 * proves — in the same tick as the dispatch — that the observed entry is THIS
 * execution, so a caller can adopt that registration without re-reading the
 * pending map and without repeating the identity proof.
 */
export interface DeferredRouteWindowRegistration {
  topicId: string
  route: string | null
  requestSeq: number
  publicationGeneration: number
}

/**
 * Same-tick registration proof.
 *
 * The thunk writes its pending entry before its first await, so an entry read
 * in the same tick as the dispatch carries this exact execution only when route
 * and promise identity both match. Anything else is a fail-closed miss: a newer
 * same-topic registration is never claimed by this read.
 */
function proveDeferredRouteWindowRegistration(
  topicId: string,
  route: string | null,
  dispatchedPromise: Promise<FetchMessagesWindowResponse | void>
): DeferredRouteWindowRegistration | null {
  const entry = pendingRouteRestoreByTopic.get(topicId)
  if (!entry) return null
  if (entry.route !== route) return null
  if ((entry.promise as unknown) !== (dispatchedPromise as unknown)) return null
  return {
    topicId,
    route,
    requestSeq: entry.requestSeq,
    publicationGeneration: entry.publicationGeneration
  }
}

/**
 * Single boundary predicate for a deferred read result: production responses
 * always carry the Main window, and a stale discard resolves to `void`. Only a
 * window-bearing response may become a receipt.
 */
function isDeferredRouteWindowResponse(
  response: FetchMessagesWindowResponse | void
): response is FetchMessagesWindowResponse {
  return !!response && !!response.window
}

/** Captures of one window read used by the shared dequeue-time staleness check. */
interface WindowReadDequeueIdentity {
  requestSeq: number
  deletionGeneration: number
  routeGeneration: number
  /** Resident applicability generation; only the topic bootstrap captures one. */
  generation?: number
}

/**
 * Dequeue-time staleness predicate shared by the topic bootstrap and the
 * route-window loader. Evaluated at the moment a queued read leaves the
 * per-topic FIFO serializer, inside the read closure that is about to start
 * `fetchMessagesWindow` — never before enqueue (the read may still become
 * current) and never as a substitute for the post-response guards, which
 * stay in force for reads already in flight.
 *
 * Only irreversible signals may skip a queued read: the shared per-topic
 * request sequence, the deletion generation, the route generation (which
 * every route switch advances, including a same-route A→B→A excursion), and
 * — for the topic bootstrap only — the resident applicability generation it
 * captured. Reversible state never skips here: `currentTopicId` and the
 * active-route string can both return to their captured values on a revisit
 * with no newer read, so ending a visit alone does not prove a queued read
 * dead.
 */
function isWindowReadStaleAtDequeue(
  getState: () => RootState,
  topicId: string,
  identity: WindowReadDequeueIdentity
): boolean {
  if (latestLoadTopicMessagesRequestByTopic.get(topicId) !== identity.requestSeq) {
    return true
  }
  if (isDeletionStale(topicId, identity.deletionGeneration)) {
    return true
  }
  let routeGenNow = 0
  try {
    routeGenNow = selectRouteGeneration(getState(), topicId)
  } catch {
    return false
  }
  if (routeGenNow !== identity.routeGeneration) {
    return true
  }
  if (identity.generation !== undefined) {
    let generationNow = 0
    try {
      generationNow = selectGeneration(getState(), topicId)
    } catch {
      return false
    }
    if (generationNow !== identity.generation) {
      return true
    }
  }
  return false
}

/**
 * Outcome of one queued window read at dequeue time. A skipped read never
 * calls `fetchMessagesWindow`, so it is distinguishable from every fetched
 * response without sentinel casts.
 */
type WindowReadFetchOutcome = { status: 'skipped' } | { status: 'fetched'; response: FetchMessagesWindowResponse }

/**
 * The single fetch entry used by both window loaders. The read runs under
 * the per-topic FIFO serializer (`runTopicWindowRead`, generic over the
 * outcome above); the dequeue check runs inside the queued closure, at the
 * moment the fetch would start. A skipped read records no resident-read
 * diagnostics: the discard/latency counters only count attempts that were
 * actually sent and reached staged/publication validation, and no new
 * counter is introduced for skips. Reads that do fetch keep every existing
 * post-response guard and diagnostic exactly as before.
 */
function fetchWindowResponseAtDequeue(
  getState: () => RootState,
  identity: WindowReadDequeueIdentity,
  request: FetchMessagesWindowRequest
): Promise<WindowReadFetchOutcome> {
  return runTopicWindowRead(request.topicId, request.kind, async () => {
    if (isWindowReadStaleAtDequeue(getState, request.topicId, identity)) {
      return { status: 'skipped' }
    }
    return { status: 'fetched', response: await dbService.fetchMessagesWindow(request) }
  })
}

/**
 * Non-blocking anchor scheduling for topic activation.
 *
 * Topic activation is interactively complete once the bounded latest window +
 * segment catalog are atomically published. Anchor establishment is a context
 * concern (persisted settings + Main closure resolver) and must never block
 * topic loading: it is scheduled fire-and-forget after publication. The
 * authority resolver keeps its own in-flight dedup and post-await stale guard,
 * so scheduling preserves repair semantics while loading settles immediately.
 */
function scheduleTopicAnchorEstablishment(
  dispatch: AppDispatch,
  getState: () => RootState,
  assistantId: string,
  topicId: string
): void {
  try {
    void ensureTopicAnchorEstablished(dispatch, getState, assistantId, topicId, activeRouteOf(getState, topicId)).catch(
      () => {
        // best-effort; anchor repair never breaks topic activation
      }
    )
  } catch {
    // best-effort; anchor repair never breaks topic activation
  }
}

/**
 * Topic-activation structure handoff (renderer-local, never a shared DTO).
 *
 * A topic activation reads a real bounded window with `includeStructure: true`
 * (cold latest, or an adopted in-flight around restore). The same Main
 * transaction already carries the neutral segment catalog plus the addressed
 * route qualification, so after the joint window/structure publication
 * succeeds the chat-surface caller may consume that structure in place instead
 * of issuing a second structural probe. Delivered ONLY after the joint publish
 * and the same currency guards that gate it: a resident hit, a stale discard,
 * or a failed read delivers nothing (the caller keeps its own probe), and no
 * read-start promise is ever made.
 *
 * Identity is the caller-local contract: `route`/`routeGeneration` bind the
 * addressed route (branch switch or A→B→A excursion is rejected), and
 * `reference` is the relation that publication installed
 * (the baseline the surface hook rebaselines from). No global cache, no Redux
 * structure field, no persistence.
 */
export interface TopicBootstrapStructureHandoff {
  topicId: string
  route: string | null
  routeGeneration: number
  structure: FetchMessagesWindowStructure
  reference: HistoryReferenceMeta | null
}

export interface LoadTopicMessagesOpts {
  /**
   * Called synchronously after this activation's joint window/structure
   * publication succeeds and is currency-confirmed. Not called for a resident
   * hit, a stale discard, or a failed read.
   */
  onPublishedStructure?: (handoff: TopicBootstrapStructureHandoff) => void
}

/**
 * Load messages for a topic using windowed reads (S6.1 R-02 latest).
 *
 * Cold bootstrap uses the existing renderer sizing (displayCount / INITIAL_MESSAGES_COUNT,
 * clamped to the 1..100 validation bounds) for the latest window limit. Only a
 * validated complete window response is staged: blocks then messages are published
 * atomically after stale-topic check. Malformed/mismatched or stale responses
 * fail closed via the existing error path — never masquerading as whole-topic
 * data and never falling back to whole-topic fetch.
 */
export const loadTopicMessagesThunk =
  (topicId: string, forceReload: boolean = false, opts?: LoadTopicMessagesOpts) =>
  async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    const state = getState()

    dispatch(newMessagesActions.setCurrentTopicId(topicId))

    // Cache-hit requires resident completeness for same generation including empty markers.
    // Any component absence or generation mismatch is a miss. Registry presence/residency,
    // not messageIds.length, decides eligibility — empty complete topics are valid hits.
    // Distinction between absent index (miss) and present empty array (hit if resident) is preserved.
    // Diagnostics: bounded scalar hit/miss reason counters, no IDs/content retained.
    const cachedIds = state.messages.messageIdsByTopic[topicId]
    const hasCachedIndex = cachedIds !== undefined
    if (!forceReload && hasCachedIndex) {
      const deletionGen = getDeletionGeneration(topicId)
      if (deletionGen !== 0) {
        // fall through to fetch — do not early return on potentially stale cache
      } else {
        const residentEntry = selectResidentEntry(getState(), topicId)
        const isResidentHit =
          !!residentEntry && residentEntry.residentTopic && residentEntry.chatData && residentEntry.segments
        if (isResidentHit) {
          recordResidentReadHit()
          // A fetchless hit must not supersede an in-flight same-target
          // restore: the restore owns the window, the hit publishes
          // nothing. Bump only when no same-route restore is in flight.
          const pendingRestore = pendingRouteRestoreByTopic.get(topicId)
          if (!pendingRestore || pendingRestore.route !== activeRouteOf(getState, topicId)) {
            // Supersede any older in-flight same-topic staged load before completing cache-hit activation
            const requestSeq = ++loadTopicMessagesRequestSeq
            latestLoadTopicMessagesRequestByTopic.set(topicId, requestSeq)
          }
          const cachedState = getState()
          const cachedTopicOwner = cachedState.assistants.assistants.find((asst) =>
            asst.topics.some((t) => t.id === topicId)
          )
          if (cachedTopicOwner) {
            scheduleTopicAnchorEstablishment(dispatch, getState, cachedTopicOwner.id, topicId)
          }
          return
        }
        // miss -> fall through to staged fetch (absent vs empty index distinction preserved)
      }
    }

    // Record bounded miss reason for the actual staged-fetch decision (no IDs retained)
    // Forced takes precedence, then missing index, deletion pending, then completeness checks.
    {
      if (forceReload) {
        recordResidentReadMiss('forced')
      } else if (!hasCachedIndex) {
        recordResidentReadMiss('noIndex')
      } else {
        const deletionGenForMiss = getDeletionGeneration(topicId)
        if (deletionGenForMiss !== 0) {
          recordResidentReadMiss('deletion')
        } else {
          const entryForMiss = selectResidentEntry(getState(), topicId)
          if (!entryForMiss) {
            recordResidentReadMiss('noEntry')
          } else {
            // Present-but-incomplete is the only reachable case here: a resident
            // entry would have returned as a cache hit above.
            recordResidentReadMiss('incomplete')
          }
        }
      }
    }

    let windowReadSeq: number | null = null
    try {
      // Generation ownership with single-flight restore adoption: resolve the
      // same-topic same-route pending restore BEFORE touching the resident
      // applicability generation. An adopted deferred around publishes its
      // joint window under the dispatch-source token
      // (`publicationGeneration`, no bump), so the dispatching prepare's
      // baseline stays applicable; any later external generation advance
      // still invalidates via mismatch. Latest-first (no pending) keeps the
      // historic bump+latest path.
      const adoptionRoute = activeRouteOf(getState, topicId)
      // Minimal bootstrap route capture: this activation read addresses the
      // active route at launch; the publication below refuses a window that
      // belongs to a route the topic has already left (branch switch / ABA).
      let bootstrapRouteGenerationAtStart = 0
      try {
        bootstrapRouteGenerationAtStart = selectRouteGeneration(getState(), topicId)
      } catch {
        bootstrapRouteGenerationAtStart = 0
      }
      const pendingRestorePre = pendingRouteRestoreByTopic.get(topicId)
      const adoptRestorePre =
        pendingRestorePre !== undefined && pendingRestorePre.route === adoptionRoute ? pendingRestorePre : null
      let generation: number
      if (adoptRestorePre) {
        generation = adoptRestorePre.publicationGeneration
      } else {
        dispatch(bumpGeneration(topicId))
        generation = selectGeneration(getState(), topicId)
      }
      const limitRaw = getState().messages.displayCount ?? INITIAL_MESSAGES_COUNT
      const limit = clampWindowLimit(limitRaw)
      // Topic loads respect the stored route (main after a real topic
      // switch, since the switch resets the active branch to null).
      const request: FetchMessagesWindowRequest = {
        kind: 'latest',
        topicId,
        branchId: adoptionRoute,
        limit,
        includeStructure: true
      }
      // Adopt the pre-resolved same-route restore (no second map read: no
      // await has run since the pre-lookup, so the entry is unchanged).
      const adoptRestore = adoptRestorePre

      let requestSeq: number
      if (adoptRestore) {
        requestSeq = adoptRestore.requestSeq
      } else {
        requestSeq = ++loadTopicMessagesRequestSeq
        latestLoadTopicMessagesRequestByTopic.set(topicId, requestSeq)
      }
      windowReadSeq = requestSeq
      dispatch(newMessagesActions.registerWindowRead({ topicId, requestSeq }))
      const deletionGenAtStart = captureDeletionGeneration(topicId)

      // Bundled structure only: no independent listSegments read. The segment
      // catalog rides the window response in the same Main transaction.

      let response: FetchMessagesWindowResponse
      let segmentsRaw: any[]
      // The request that actually produced `response`: the adopted restore's
      // own request when its structured window is adopted, otherwise this
      // bootstrap's latest request (including the fallback refetch after a
      // failed/unstructured restore). Post-response validation below is
      // kind-strict, so it must run against the producing request.
      let effectiveRequest: FetchMessagesWindowRequest = request
      const stagedStartMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
      let stagedSuccess = false
      try {
        if (adoptRestore) {
          let adopted: FetchMessagesWindowResponse | void
          try {
            adopted = await adoptRestore.promise
          } catch {
            adopted = undefined
          }
          // Adoption policy (fail-closed, no catalog backfill): only adopt a
          // restore whose request carried includeStructure AND whose response
          // carries the bundled structure. Otherwise the bootstrap refetches
          // with its own structured request (never a second listSegments).
          const adoptedStructured =
            adopted &&
            adopted.window &&
            (adoptRestore.request as { includeStructure?: unknown }).includeStructure === true &&
            (adopted as unknown as { structure?: unknown }).structure !== undefined &&
            (adopted as unknown as { structure?: unknown }).structure !== null
              ? adopted
              : undefined
          if (!adoptedStructured) {
            // Underlying restore superseded, failed, or unstructured: only
            // refetch when no newer same-topic request owns the target now
            // (otherwise this bootstrap is itself stale and the guards below
            // discard it).
            if (latestLoadTopicMessagesRequestByTopic.get(topicId) !== adoptRestore.requestSeq) {
              recordResidentReadDiscard('superseded')
              return
            }
            const fallbackOutcome = await fetchWindowResponseAtDequeue(
              getState,
              {
                requestSeq,
                deletionGeneration: deletionGenAtStart,
                routeGeneration: bootstrapRouteGenerationAtStart,
                generation
              },
              request
            )
            if (fallbackOutcome.status === 'skipped') {
              return
            }
            adopted = fallbackOutcome.response
          } else {
            adopted = adoptedStructured
            effectiveRequest = adoptRestore.request
          }
          response = adopted
          const bundled = (response as unknown as { structure?: { catalog?: unknown } }).structure
          if (!bundled || !Array.isArray((bundled as { catalog?: unknown }).catalog)) {
            recordResidentReadDiscard('malformed')
            logger.error(`[loadTopicMessagesThunk] missing bundled structure for ${topicId}`, {
              window: (response as unknown as { window?: unknown }).window
            } as unknown as Error)
            throw new Error('missing bundled structure')
          }
          segmentsRaw = (bundled as { catalog: unknown[] }).catalog as unknown as any[]
        } else {
          // Single window+structure IPC (same Main transaction snapshot).
          const ownOutcome = await fetchWindowResponseAtDequeue(
            getState,
            {
              requestSeq,
              deletionGeneration: deletionGenAtStart,
              routeGeneration: bootstrapRouteGenerationAtStart,
              generation
            },
            request
          )
          if (ownOutcome.status === 'skipped') {
            return
          }
          response = ownOutcome.response
          const bundled = (response as unknown as { structure?: { catalog?: unknown } }).structure
          if (!bundled || !Array.isArray((bundled as { catalog?: unknown }).catalog)) {
            recordResidentReadDiscard('malformed')
            logger.error(`[loadTopicMessagesThunk] missing bundled structure for ${topicId}`, {
              window: (response as unknown as { window?: unknown }).window
            } as unknown as Error)
            throw new Error('missing bundled structure')
          }
          segmentsRaw = (bundled as { catalog: unknown[] }).catalog as unknown as any[]
        }
        stagedSuccess = true
      } catch (e) {
        const stagedEndFail = typeof performance !== 'undefined' ? performance.now() : Date.now()
        recordStagedLatency(Math.max(0, stagedEndFail - stagedStartMs), false)
        logger.error(`[loadTopicMessagesThunk] staged fetch failed for ${topicId}:`, e as Error)
        throw e
      }
      {
        const stagedEndMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
        recordStagedLatency(Math.max(0, stagedEndMs - stagedStartMs), stagedSuccess)
      }

      // Validate stale/deletion/current-topic/request-sequence and generation still current
      if (latestLoadTopicMessagesRequestByTopic.get(topicId) !== requestSeq) {
        recordResidentReadDiscard('superseded')
        logger.warn(`[loadTopicMessagesThunk] stale window discard for ${topicId} (superseded same-topic request)`)
        return
      }

      const currentId = getState().messages.currentTopicId
      if (currentId !== null && currentId !== undefined && currentId !== topicId) {
        recordResidentReadDiscard('currentMoved')
        logger.warn(`[loadTopicMessagesThunk] stale window discard for ${topicId} (current moved)`)
        return
      }

      if (isDeletionStale(topicId, deletionGenAtStart)) {
        recordResidentReadDiscard('deletedDuringFetch')
        logger.warn(`[loadTopicMessagesThunk] stale window discard for ${topicId} (deleted during fetch)`)
        return
      }

      const currentGeneration = selectGeneration(getState(), topicId)
      if (currentGeneration !== generation) {
        recordResidentReadDiscard('generationMismatch')
        logger.warn(`[loadTopicMessagesThunk] stale generation discard for ${topicId} (generation mismatch)`)
        return
      }
      // Route currency: the read addressed `adoptionRoute` at launch. A branch
      // switch or A→B→A excursion during the read must never publish an
      // old-route window nor hand its structure to the surface consumer.
      if (activeRouteOf(getState, topicId) !== adoptionRoute) {
        recordResidentReadDiscard('superseded')
        logger.warn(`[loadTopicMessagesThunk] stale window discard for ${topicId} (route moved)`)
        return
      }
      let routeGenNow = 0
      try {
        routeGenNow = selectRouteGeneration(getState(), topicId)
      } catch {
        routeGenNow = 0
      }
      if (routeGenNow !== bootstrapRouteGenerationAtStart) {
        recordResidentReadDiscard('generationMismatch')
        logger.warn(`[loadTopicMessagesThunk] stale window discard for ${topicId} (route generation mismatch)`)
        return
      }

      // Validate against the request that produced the response (the
      // validator is kind-strict: an around window never satisfies a latest
      // request shape, nor the reverse). An adopted restore therefore
      // validates against its own issuing request, while a bootstrap that
      // refetched with its own latest request after a failed/unstructured
      // restore validates against that latest request. The joint publication
      // below carries the same window with its own Main-declared boundaries —
      // never relabeled.
      if (!validateWindowResponse(effectiveRequest, response!)) {
        recordResidentReadDiscard('malformed')
        logger.error(`[loadTopicMessagesThunk] malformed window response for ${topicId}`, {
          window: (response as any)?.window
        } as unknown as Error)
        throw new Error('malformed window response')
      }

      logger.silly('Loaded window via DbService', {
        topicId,
        kind: response!.window.kind,
        returnedCount: response!.window.returnedCount,
        hasMoreBefore: response!.window.hasMoreBefore,
        hasMoreAfter: response!.window.hasMoreAfter
      })

      const segments = segmentsRaw.map((segment: any) => {
        // Omit the optional `color` own property unless the wire carries a
        // legal string (never `color: undefined`); authority fields ride along via spread.
        const { color: _omitColor, ...rest } = segment
        const mapped: any = {
          ...rest,
          name: segment.name ?? '',
          createdAt: segment.createdAt ?? new Date().toISOString(),
          updatedAt: segment.updatedAt ?? new Date().toISOString()
        }
        if (typeof segment.color === 'string') {
          mapped.color = segment.color
        }
        return mapped
      })

      // Authoritative window completeness is committed exactly once, atomically
      // inside the joint publication (the resident-registry slice reducer writes
      // it after the same generation guard). No separate write exists here.
      // Single controlled Redux publication consumed by relevant projection slices and registry.
      // Topic activation is interactively complete at this point: bounded latest
      // window + segment catalog are atomically published. Route capability
      // rides atomically via the joint payload (fail-closed when absent).
      dispatch(
        publishResidentComplete({
          topicId,
          generation,
          windowResponse: response!,
          segments,
          route: activeRouteOf(getState, topicId),
          routeGeneration: bootstrapRouteGenerationAtStart
        })
      )
      // The joint publication atomically installs the message window, blocks,
      // segment catalog, route capability, and resident registry in this one
      // dispatch; no second segment dispatch follows.

      // Topic-activation structure handoff (caller-local only): the same Main
      // transaction that produced the published window also returned the
      // neutral catalog and this route's qualification. Deliver it
      // synchronously before yielding so a structure-provider caller can
      // accept it in this commit — after the catalog arrives the surface
      // effect sees an already-accepted route and issues no second probe.
      // Resident hits, stale discards, and failed reads never reach here, so
      // those keep the caller's own structural probe.
      if (opts?.onPublishedStructure) {
        try {
          opts.onPublishedStructure({
            topicId,
            route: adoptionRoute,
            routeGeneration: bootstrapRouteGenerationAtStart,
            structure: (response as unknown as { structure: FetchMessagesWindowStructure }).structure,
            reference: (response as unknown as { reference?: HistoryReferenceMeta | null }).reference ?? null
          })
        } catch {
          // Fail-closed: the joint publication already landed; a handoff
          // consumer error never breaks the activation path.
        }
      }

      // Anchor/context work is scheduled after interactive completion and never blocks
      // topic loading. Retention enforcement is likewise background best-effort.
      try {
        const topicOwner = getState().assistants.assistants.find((asst) => asst.topics.some((t) => t.id === topicId))
        if (topicOwner) {
          scheduleTopicAnchorEstablishment(dispatch, getState, topicOwner.id, topicId)
        }
      } catch {
        // best-effort anchor scheduling; never break load
      }
      // Renderer-local retention enforcement after joint publication (admission while pinned).
      // Does not retain content; pinned topics are excluded via policy.
      try {
        void import('@renderer/services/residentRetention')
          .then(({ enforceRetention }) => {
            try {
              enforceRetention(Date.now(), store as any)
            } catch {
              // best-effort retention enforcement; never break load
            }
          })
          .catch(() => {
            // best-effort retention enforcement; never break load
          })
      } catch {
        // best-effort retention enforcement; never break load
      }
    } catch (error) {
      logger.error(`Failed to load messages for topic ${topicId}:`, error as Error)
    } finally {
      if (windowReadSeq !== null) {
        dispatch(newMessagesActions.completeWindowRead({ topicId, requestSeq: windowReadSeq }))
      }
    }
  }

/**
 * Load one route (topic + branch) for branch switching — windowed incremental.
 *
 * Branch switches never run topic-transition semantics: no setCurrentTopicId
 * (the topic stays fixed), no sidebar/ordering/trash effects. The target
 * route is read ONLY via branch-aware `fetchMessagesWindow` (latest/around,
 * never full `fetchMessages`) and published atomically under the SAME
 * topicId via `rebaseRouteMessages`: common stable-ID entities are retained
 * by ID-keyed upsert, the old route's invalid suffix leaves the ordered
 * projection in the same commit, and no blank/mixed-route frame is published.
 * Authoritative `hasMoreBefore/After` rides with the returned window response
 * for the caller's viewport apply; further pagination continues existing
 * around reads. Stale guards: same-topic request sequence (shared with topic
 * loads — a branch load supersedes in-flight topic loads and vice versa),
 * the active route still matching, the current topic unchanged, deletion
 * generation, and the route generation. Rapid consecutive switches never let
 * an older response overwrite the newer route.
 */
export type LoadRouteWindowOpts =
  | { kind?: 'latest'; limit?: number; deferPublish?: boolean }
  | { kind: 'around'; anchorMessageId: string; before?: number; after?: number; deferPublish?: boolean }

export const loadRouteMessagesThunk =
  (topicId: string, branchId: string | null, opts?: LoadRouteWindowOpts) =>
  (dispatch: AppDispatch, getState: () => RootState): Promise<FetchMessagesWindowResponse | void> => {
    const route = typeof branchId === 'string' && branchId.length > 0 ? branchId : null
    const requestSeq = ++loadTopicMessagesRequestSeq
    latestLoadTopicMessagesRequestByTopic.set(topicId, requestSeq)
    dispatch(newMessagesActions.registerWindowRead({ topicId, requestSeq }))
    const deletionGenAtStart = captureDeletionGeneration(topicId)
    let routeGenAtStart = 0
    try {
      routeGenAtStart = selectRouteGeneration(getState(), topicId)
    } catch {
      routeGenAtStart = 0
    }
    // Dispatch-source publication token: resident applicability generation at
    // registration (read-only, never a bump). A later same-route bootstrap
    // latest adopts this token for its joint publication.
    let publicationGeneration = 0
    try {
      publicationGeneration = selectGeneration(getState(), topicId)
    } catch {
      publicationGeneration = 0
    }
    // Window intent: divider passes around/fork-anchor; top-selector passes
    // latest (isAtBottom) or around (saved anchorId); default is latest.
    // Deferred route-window reads (the three route pipelines) bundle the
    // structure in the same Main transaction; direct (non-deferred) route
    // reads stay lightweight.
    const deferPublishEarly = !!(opts && (opts as { deferPublish?: boolean }).deferPublish)
    let request: FetchMessagesWindowRequest
    if (opts && opts.kind === 'around') {
      const beforeRaw = typeof opts.before === 'number' ? Math.floor(opts.before) : 10
      const afterRaw = typeof opts.after === 'number' ? Math.floor(opts.after) : 19
      request = {
        kind: 'around',
        topicId,
        branchId: route,
        anchorMessageId: opts.anchorMessageId,
        before: Math.min(100, Math.max(1, beforeRaw || 10)),
        after: Math.min(100, Math.max(1, afterRaw || 19)),
        ...(deferPublishEarly ? { includeStructure: true as const } : {})
      }
    } else {
      const limitRaw =
        opts && 'limit' in opts && typeof opts.limit === 'number'
          ? opts.limit
          : (getState().messages.displayCount ?? INITIAL_MESSAGES_COUNT)
      request = {
        kind: 'latest',
        topicId,
        branchId: route,
        limit: clampWindowLimit(limitRaw),
        ...(deferPublishEarly ? { includeStructure: true as const } : {})
      }
    }
    // Cleanup identity rides on the per-call request token, not the entry
    // reference: `requestSeq` is globally unique per call (single increment
    // at registration, never reset) and this map has a single writer, so the
    // current entry carries this seq only while this registration is still
    // current. A settled older request therefore never deletes a newer
    // request's entry. `route` narrows the guard to the exact registration.
    const execution = (async (): Promise<FetchMessagesWindowResponse | void> => {
      try {
        const fetchOutcome = await fetchWindowResponseAtDequeue(
          getState,
          {
            requestSeq,
            deletionGeneration: deletionGenAtStart,
            routeGeneration: routeGenAtStart
          },
          request
        )
        if (fetchOutcome.status === 'skipped') {
          return
        }
        const response = fetchOutcome.response
        if (latestLoadTopicMessagesRequestByTopic.get(topicId) !== requestSeq) {
          recordResidentReadDiscard('superseded')
          return
        }
        if (activeRouteOf(getState, topicId) !== route) {
          recordResidentReadDiscard('superseded')
          return
        }
        const currentId = getState().messages.currentTopicId
        if (currentId !== null && currentId !== undefined && currentId !== topicId) {
          recordResidentReadDiscard('currentMoved')
          return
        }
        if (isDeletionStale(topicId, deletionGenAtStart)) {
          recordResidentReadDiscard('deletedDuringFetch')
          return
        }
        let routeGenNow = 0
        try {
          routeGenNow = selectRouteGeneration(getState(), topicId)
        } catch {
          routeGenNow = 0
        }
        if (routeGenNow !== routeGenAtStart) {
          recordResidentReadDiscard('generationMismatch')
          return
        }
        if (!validateWindowResponse(request, response)) {
          recordResidentReadDiscard('malformed')
          logger.error(`[loadRouteMessagesThunk] malformed window response for ${topicId}`, {
            window: (response as any)?.window
          } as unknown as Error)
          throw new Error('malformed window response')
        }
        const typedMessages = response.messages as unknown as Message[]
        const typedBlocks = response.blocks as unknown as MessageBlock[]
        const mutableMessageIds = Array.isArray((response as { mutableMessageIds?: unknown }).mutableMessageIds)
          ? ((response as unknown as { mutableMessageIds: string[] }).mutableMessageIds ?? [])
          : []
        const deferPublish = !!(opts && (opts as { deferPublish?: boolean }).deferPublish)
        if (deferPublish) {
          // Deferred: caller will publish blocks + rebase atomically with the
          // window commit in the same React batch (visible path must not paint
          // new suffix before compensation). No dispatch here — just return.
          return response
        }
        if (typedBlocks.length > 0) {
          // Read-only route-window hydration: must not invalidate the semantic closure.
          dispatch(markClosureReadOnly(withClosureTopics(upsertManyBlocks(typedBlocks), topicId)))
        }
        // Atomic conservative rebase with Main-authoritative capability:
        // single commit, no blank, no mixed route. Empty windows publish []
        // (clear). Capability rides atomically; absent clears fail-closed.
        dispatch(
          newMessagesActions.rebaseRouteMessages({
            topicId,
            messages: typedMessages,
            route,
            mutableMessageIds,
            reference: (response as { reference?: HistoryReferenceMeta | null }).reference ?? null
          })
        )
        // The committed read's own boundary, published in the same tick as the
        // projection it describes: route + route generation + the read's
        // first/last row. Route loads keep the retained boundary current
        // without a separate repair pass, so an empty-viewport assembly can
        // never inherit another route's paging end.
        dispatch(
          publishWindowBoundary({
            topicId,
            route,
            routeGeneration: routeGenAtStart,
            window: (response as unknown as { window: FetchMessagesWindowMeta }).window
          })
        )
        return response
      } finally {
        dispatch(newMessagesActions.completeWindowRead({ topicId, requestSeq }))
        const currentRestore = pendingRouteRestoreByTopic.get(topicId)
        if (
          currentRestore !== undefined &&
          currentRestore.requestSeq === requestSeq &&
          currentRestore.route === route
        ) {
          pendingRouteRestoreByTopic.delete(topicId)
        }
      }
    })()
    const pendingRestoreEntry: PendingRouteRestore = {
      route,
      requestSeq,
      kind: request.kind,
      request,
      promise: execution,
      publicationGeneration
    }
    pendingRouteRestoreByTopic.set(topicId, pendingRestoreEntry)
    return execution
  }
/**
 * Deferred route-window receipt (renderer-local provenance, never a shared DTO).
 *
 * A deferred `loadRouteMessagesThunk` read publishes nothing; the response
 * alone carries no identity. The receipt binds that response to the exact
 * registration it came from: topic + route + request sequence + deletion /
 * route / resident-applicability generations captured synchronously at
 * dispatch. Consumers must validate the receipt with
 * `isDeferredRouteWindowReceiptCurrent` immediately before the joint
 * commit and publish through `toDeferredJointPayload` (fresh entities,
 * reference cleared to null). Never read the pending map after the await to
 * re-identify an old response: the receipt is the only identity.
 */
export interface DeferredRouteWindowReceipt {
  /**
   * Main window response for this registration. `window` is guaranteed present
   * at runtime (the wrapper is the only producer and rejects a windowless/void
   * read before building a receipt), so consumers never re-check it.
   */
  response: FetchMessagesWindowResponse
  topicId: string
  route: string | null
  requestSeq: number
  deletionGeneration: number
  routeGeneration: number
  publicationGeneration: number
}

export type DeferredRouteWindowReadOpts =
  | { kind?: 'latest'; limit?: number }
  | { kind: 'around'; anchorMessageId: string; before?: number; after?: number }

export interface DeferredRouteWindowReadHooks {
  /**
   * Sync-prefix registration handoff (renderer-local adoption only).
   *
   * Invoked synchronously after the underlying deferred dispatch, before its
   * first await settles, with the registration this wrapper itself proved for
   * THIS dispatch (same-tick route + promise identity). Lets a caller adopt the
   * dispatch-source applicability generation without reading the pending map
   * and without repeating the proof. Never invoked on a proof miss (the caller
   * keeps its pre-dispatch baseline), never writes the resident registry.
   */
  onRegistrationProven?: (registration: DeferredRouteWindowRegistration) => void
}

/**
 * Deferred-only entry: dispatches `loadRouteMessagesThunk` with
 * `deferPublish` and returns the response bound to its dispatch-source
 * provenance. The default `loadRouteMessagesThunk` return shape
 * (`FetchMessagesWindowResponse | void`) is unchanged; this wrapper is the
 * only deferred caller identity. Rejections propagate (anchorNotFound /
 * transport); stale discards resolve to `void` exactly like the thunk.
 */
export const dispatchDeferredRouteWindowRead = async (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  branchId: string | null,
  opts?: DeferredRouteWindowReadOpts,
  hooks?: DeferredRouteWindowReadHooks
): Promise<DeferredRouteWindowReceipt | void> => {
  const route = typeof branchId === 'string' && branchId.length > 0 ? branchId : null
  const deletionGeneration = captureDeletionGeneration(topicId)
  let routeGeneration = 0
  try {
    routeGeneration = selectRouteGeneration(getState(), topicId)
  } catch {
    routeGeneration = 0
  }
  // Fresh-topic deferred read: establish exactly one canonical resident
  // applicability entry BEFORE the thunk captures its dispatch-source
  // publication generation, so the receipt, the adopting bootstrap baseline
  // and the joint publication all share one generation >= 1. A topic that
  // already has an entry is never advanced here (no residency loss, no
  // double generation advance).
  try {
    const registry = (getState() as any).residentRegistry
    if (registry && registry.entries?.[topicId] === undefined) {
      dispatch(bumpGeneration(topicId))
    }
  } catch {
    // fail-closed: registration keeps its historic capture
  }
  const thunkOpts = (
    opts && opts.kind === 'around'
      ? {
          kind: 'around' as const,
          anchorMessageId: opts.anchorMessageId,
          before: opts.before,
          after: opts.after,
          deferPublish: true
        }
      : {
          kind: 'latest' as const,
          ...(opts && 'limit' in opts && typeof opts.limit === 'number' ? { limit: opts.limit } : {}),
          deferPublish: true
        }
  ) as Parameters<typeof loadRouteMessagesThunk>[2]
  const dispatched = dispatch(
    loadRouteMessagesThunk(topicId, branchId, thunkOpts)
  ) as unknown as Promise<FetchMessagesWindowResponse | void>
  // Sync-prefix proof (same tick as the thunk's own registration): the entry
  // observed here is THIS execution only when route and promise identity match.
  // Proven once, then handed to the caller; a miss stays fail-closed (no hook,
  // no receipt) and never claims a newer registration's identity.
  const registration = proveDeferredRouteWindowRegistration(topicId, route, dispatched)
  // Ownership handoff: the caller receives exactly the registration proven
  // above, in the same tick, before any await. Best-effort only; hook failure
  // never breaks the receipt path.
  try {
    if (registration) hooks?.onRegistrationProven?.(registration)
  } catch {
    // fail-closed: caller baseline adoption stays on its pre-dispatch capture
  }
  const response = await dispatched
  if (!isDeferredRouteWindowResponse(response)) {
    return undefined
  }
  if (!registration) {
    return undefined
  }
  return {
    response,
    topicId,
    route,
    requestSeq: registration.requestSeq,
    deletionGeneration,
    routeGeneration,
    publicationGeneration: registration.publicationGeneration
  }
}

/**
 * Pure late validator for a deferred receipt against live store currency.
 *
 * Covers: newer same-topic request supersession, route ABA (active route no
 * longer the receipt route), topic switch, deletion during fetch, route
 * generation advance, resident applicability advance. No store write, no
 * dispatch, no pending-map read for re-identification (the receipt already
 * carries its identity; the map is only read for the latest-seq fact).
 * Controller intent/epoch/phase stays owned by the viewport commit entries;
 * this checker and those entries are layered, not substitutes.
 */
export function isDeferredRouteWindowReceiptCurrent(
  getState: () => RootState,
  receipt: DeferredRouteWindowReceipt | null | undefined
): boolean {
  try {
    // The wrapper is the only receipt producer and already rejected a
    // windowless/void read, so no window re-check is needed here.
    if (!receipt) {
      return false
    }
    if (latestLoadTopicMessagesRequestByTopic.get(receipt.topicId) !== receipt.requestSeq) {
      return false
    }
    if (activeRouteOf(getState, receipt.topicId) !== receipt.route) {
      return false
    }
    const currentId = getState().messages.currentTopicId
    if (currentId !== null && currentId !== undefined && currentId !== receipt.topicId) {
      return false
    }
    if (isDeletionStale(receipt.topicId, receipt.deletionGeneration)) {
      return false
    }
    let routeGenNow = 0
    try {
      routeGenNow = selectRouteGeneration(getState(), receipt.topicId)
    } catch {
      return false
    }
    if (routeGenNow !== receipt.routeGeneration) {
      return false
    }
    let publicationGenNow = 0
    try {
      publicationGenNow = selectGeneration(getState(), receipt.topicId)
    } catch {
      return false
    }
    if (publicationGenNow !== receipt.publicationGeneration) {
      return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Joint-publish payload from a validated receipt. Every call builds fresh
 * entities (`messages` / `mutableMessageIds` copies); `reference` clears to
 * `null` when absent (never `undefined`), matching the historic prod shape
 * where absence and `undefined` both mean "no reference".
 */
export function toDeferredJointPayload(receipt: DeferredRouteWindowReceipt): {
  messages: Message[]
  blocks: MessageBlock[]
  mutableMessageIds: string[]
  reference: HistoryReferenceMeta | null
  structure: FetchMessagesWindowStructure | null
} {
  const raw = receipt.response as unknown as {
    messages?: unknown
    blocks?: unknown
    mutableMessageIds?: unknown
    reference?: unknown
    structure?: unknown
  }
  const messages = Array.isArray(raw.messages) ? [...(raw.messages as Message[])] : []
  const blocks = Array.isArray(raw.blocks) ? [...(raw.blocks as MessageBlock[])] : []
  const mutableMessageIds = Array.isArray(raw.mutableMessageIds)
    ? ([...(raw.mutableMessageIds as unknown[] as string[])] as string[])
    : []
  const structure = ((): FetchMessagesWindowStructure | null => {
    const s = raw.structure as FetchMessagesWindowStructure | null | undefined
    if (!s || typeof s !== 'object' || !Array.isArray((s as { catalog?: unknown }).catalog)) return null
    return s
  })()
  const reference = (raw.reference ?? null) as HistoryReferenceMeta | null
  return { messages, blocks, mutableMessageIds, reference, structure }
}

/**
 * Explicit structure adapter for a validated deferred receipt (fail-closed).
 *
 * Returns the bundled structure when the receipt carries it, else null.
 * Deferred route pipelines must fail closed on null (never backfill via an
 * independent listSegments read).
 */
export function toDeferredChromeStructure(receipt: DeferredRouteWindowReceipt): FetchMessagesWindowStructure | null {
  const s = (receipt.response as unknown as { structure?: unknown }).structure as
    | FetchMessagesWindowStructure
    | null
    | undefined
  if (!s || typeof s !== 'object' || !Array.isArray((s as { catalog?: unknown }).catalog)) return null
  return s
}

/**
 * Get raw topic data using unified DbService
 * Returns topic with messages array
 */
export const getRawTopic = async (topicId: string): Promise<{ id: string; messages: Message[] } | undefined> => {
  try {
    const rawTopic = await dbService.getRawTopic(topicId)
    logger.silly('Retrieved raw topic via DbService', {
      topicId,
      found: !!rawTopic
    })
    return rawTopic
  } catch (error) {
    logger.error('Failed to get raw topic:', { topicId, error })
    return undefined
  }
}

/**
 * Update file reference count
 */
export const updateFileCount = async (fileId: string, delta: number, deleteIfZero: boolean = false): Promise<void> => {
  try {
    // Pass all parameters to dbService, including deleteIfZero
    await dbService.updateFileCount(fileId, delta, deleteIfZero)
    logger.silly('Updated file count', { fileId, delta, deleteIfZero })
  } catch (error) {
    logger.error('Failed to update file count:', { fileId, delta, error })
    throw error
  }
}

/**
 * Delete multiple messages from database.
 * Uses atomic deleteMessagesWithSegments returning FileCleanupResult.
 * LOCK-001: caller must consume FileCleanupResult exactly once post-commit before Redux changes.
 * Branch-aware: callers pass the active route of the topic (null = main
 * route); omitted for legacy callers (main route).
 */
export const deleteMessagesFromDB = async (
  topicId: string,
  messageIds: string[],
  branchId?: string | null
): Promise<FileCleanupResult> => {
  try {
    // Atomic compound deletion returns FileCleanupResult.
    const cleanup = await dbService.deleteMessagesWithSegments(topicId, messageIds, branchId ?? null)
    logger.silly('Deleted messages via deleteMessagesWithSegments', {
      topicId,
      count: messageIds.length,
      affectedFileCount: cleanup.affectedFileIds.length
    })
    return cleanup
  } catch (error) {
    logger.error('Failed to delete messages:', { topicId, messageIds, error })
    throw error
  }
}

/**
 * Save a message and its blocks to database
 *
 * Returns the Main-issued typed creation acknowledgment (normalized
 * addressed route, authoritative row identity, created/capability delta);
 * structured failure throws and publishes nothing.
 *
 * `sendContext` is optional diagnostic-only correlation metadata (LOCK-004):
 * the ordinary send path threads its own per-send context through so each
 * append carries the correct correlation id/ordinal. Callers that omit it
 * (resend, regenerate, insert, channel) stay uninstrumented.
 *
 * `branchId` selects the addressed route explicitly: undefined resolves the
 * topic's active route at call time, while an explicitly pinned null
 * addresses the main route and is never re-resolved.
 */
export const saveMessageAndBlocksToDB = async (
  topicId: string,
  message: Message,
  blocks: MessageBlock[],
  messageIndex: number = -1,
  sendContext?: SendDiagnosticsContext,
  branchId?: string | null,
  options?: MessageWriteOptions
): Promise<AppendMessageResponse> => {
  try {
    const blockIds = blocks.map((block) => block.id)
    const shouldSyncBlocks =
      blockIds.length > 0 && (!message.blocks || blockIds.some((id, index) => message.blocks?.[index] !== id))

    const messageWithBlocks = shouldSyncBlocks ? { ...message, blocks: blockIds } : message
    // Direct call without conditional logic, now with messageIndex.
    // Route defaults to the topic's active route (send/branch-aware) unless
    // the caller pinned one (including an explicit null for main).
    const route = branchId === undefined ? activeRouteOf(store.getState, topicId) : branchId
    const ack = await dbService.appendMessage(
      topicId,
      messageWithBlocks,
      blocks,
      messageIndex,
      sendContext,
      undefined,
      route,
      options
    )
    logger.silly('Saved message and blocks via DbService', {
      topicId,
      messageId: message.id,
      blockCount: blocks.length,
      messageIndex
    })
    return ack
  } catch (error) {
    logger.error('Failed to save message and blocks:', {
      topicId,
      messageId: message.id,
      error
    })
    throw error
  }
}

/**
 * Update a message in the database
 */
export const updateMessage = async (
  topicId: string,
  messageId: string,
  updates: Partial<Message>,
  resendAttemptId?: string,
  branchId?: string | null,
  options?: MessageWriteOptions
): Promise<void> => {
  try {
    // An explicitly pinned null addresses the main route and is never
    // re-resolved; only an absent route falls back to the active route.
    const route = branchId === undefined ? activeRouteOf(store.getState, topicId) : branchId
    await dbService.updateMessage(topicId, messageId, updates, resendAttemptId, route, options)
    // Same-ack projection: the data source already consumed this write's Main
    // effects, so the row publication must not bump closure again.
    store.dispatch(withAuthorityHandled(newMessagesActions.updateMessage({ topicId, messageId, updates })))
    logger.silly('Updated message via DbService', { topicId, messageId })
  } catch (error) {
    logger.error('Failed to update message:', { topicId, messageId, error })
    throw error
  }
}

/**
 * Update a single message block
 *
 * `route` is the optional addressed route tuple (`{ topicId, branchId }`); when
 * supplied, Main verifies the block's parent against it (rejecting a foreign
 * cross-topic prefix write) instead of inferring the route from the parent.
 */
export const updateSingleBlock = async (
  blockId: string,
  updates: Partial<MessageBlock>,
  streamDiag?: StreamWriteDiagnostics,
  resendAttemptId?: string,
  route?: BlockWriteRouteContext,
  mirror?: BlockWriteMirrorOptions
): Promise<void> => {
  try {
    await dbService.updateSingleBlock(blockId, updates, streamDiag, resendAttemptId, route, mirror)
    logger.silly('Updated single block via DbService', { blockId })
  } catch (error) {
    logger.error('Failed to update single block:', { blockId, error })
    throw error
  }
}

/**
 * Single owner of the streaming block-write seam used by both schedulers.
 *
 * The scheduler forwards the trusted content-mirror election of the exact
 * pending delta (`target.contentMirror`), and only `BlockManager` computes
 * that — from the block type it owns and the patch keys it received. Eligible
 * deltas (a mirror-eligible content block type, content-only non-terminal
 * patch) ride Main's exempt path and publish no mutation effects. Everything
 * else — tool argument streaming, citation metadata, image/file attachment
 * state, terminal statuses, type/structural patches, unknown block types — is
 * an ordinary `updateSingleBlock` (no marker), so Main persists it and stamps
 * and returns its effects. Nothing infers eligibility here, and never from
 * stream diagnostics.
 */
export const writeStreamBlockWrite = (
  id: string,
  blockUpdate: Partial<MessageBlock>,
  target: ResolvedWriteTarget
): Promise<void> =>
  updateSingleBlock(
    id,
    blockUpdate,
    undefined,
    target.resendAttemptId,
    target.topicId ? { topicId: target.topicId, branchId: target.branchId } : undefined,
    target.contentMirror === true ? { contentMirror: true } : undefined
  )

/**
 * Bulk add message blocks (for new blocks)
 *
 * `route` addresses the write like `updateSingleBlock`; absent = canonical
 * parent resolution.
 */
export const bulkAddBlocks = async (
  blocks: MessageBlock[],
  resendAttemptId?: string,
  route?: BlockWriteRouteContext
): Promise<void> => {
  try {
    await dbService.bulkAddBlocks(blocks, resendAttemptId, route)
    logger.silly('Bulk added blocks via DbService', { count: blocks.length })
  } catch (error) {
    logger.error('Failed to bulk add blocks:', { count: blocks.length, error })
    throw error
  }
}

/**
 * Update multiple message blocks (upsert operation)
 *
 * `route` addresses the write like `updateSingleBlock`; absent = canonical
 * parent resolution.
 */
export const updateBlocks = async (
  blocks: MessageBlock[],
  streamDiag?: StreamWriteDiagnostics,
  resendAttemptId?: string,
  route?: BlockWriteRouteContext,
  mirror?: BlockWriteMirrorOptions
): Promise<void> => {
  try {
    await dbService.updateBlocks(blocks, streamDiag, resendAttemptId, route, mirror)
    logger.silly('Updated blocks via DbService', { count: blocks.length })
  } catch (error) {
    logger.error('Failed to update blocks:', { count: blocks.length, error })
    throw error
  }
}

// ---------------------------------------------------------------------------
// IM Channel stream rendering
// ---------------------------------------------------------------------------
// Reuses the same BlockManager + AiSdkToChunkAdapter pipeline used for SSE
// streaming. IPC chunks are wrapped into a ReadableStream and fed into the
// existing stream processing infrastructure.
//
// Persistence is handled by the same saveUpdatesToDB / saveUpdatedBlockToDB
// functions used for ordinary chat messages (writes to SQLite). When the
// renderer is watching, the backend skips its own persistHeadlessExchange to
// avoid duplicate writes.
// ---------------------------------------------------------------------------

export type ChannelStreamController = {
  pushChunk: (chunk: TextStreamPart<Record<string, any>>) => void
  complete: () => void
  error: (err: Error) => void
  assistantMessageId: string
}

/**
 * Dispatches an IM channel user message to Redux and persists to DB.
 * Call this BEFORE setupChannelStream so the user message appears first.
 */
export const addChannelUserMessage = (
  dispatch: AppDispatch,
  topicId: string,
  agentId: string,
  text: string,
  images?: Array<{ data: string; media_type: string }>
) => {
  const now = new Date().toISOString()
  const userMsgId = uuid()
  const blockId = uuid()

  const allBlocks: MessageBlock[] = [
    {
      id: blockId,
      messageId: userMsgId,
      type: MessageBlockType.MAIN_TEXT,
      content: text,
      status: MessageBlockStatus.SUCCESS,
      createdAt: now
    }
  ]

  if (images && images.length > 0) {
    for (const img of images) {
      allBlocks.push({
        id: uuid(),
        messageId: userMsgId,
        type: MessageBlockType.IMAGE,
        url: `data:${img.media_type};base64,${img.data}`,
        status: MessageBlockStatus.SUCCESS,
        createdAt: now
      } as MessageBlock)
    }
  }

  const userMessage: Message = {
    id: userMsgId,
    role: 'user',
    assistantId: agentId,
    topicId,
    createdAt: now,
    status: UserMessageStatus.SUCCESS,
    blocks: allBlocks.map((b) => b.id)
  }

  // Channel creation is main-route only: pin null explicitly (never the
  // active branch) and consume the acknowledged delta only after persistence.
  let channelGeneration = 0
  try {
    channelGeneration = selectRouteGeneration(store.getState(), topicId)
  } catch {
    channelGeneration = 0
  }
  const capturedChannelGeneration = channelGeneration
  dbService
    .appendMessage(topicId, userMessage, allBlocks, undefined, undefined, undefined, null)
    .then((ack) => {
      // Associated blocks ride the same atomic row/capability commit
      // (rootReducer): a rejected/stale ack still emits no orphan blocks,
      // and no separate block dispatch follows.
      publishAppendAck(
        dispatch,
        store.getState,
        topicId,
        userMessage,
        ack,
        null,
        capturedChannelGeneration,
        true,
        allBlocks
      )
    })
    .catch((err) => {
      logger.error('Failed to persist channel user message', err as Error)
    })
}

/**
 * Sets up the streaming pipeline for rendering IM channel responses in real-time.
 * Creates the assistant message immediately — call addChannelUserMessage first
 * to ensure correct message ordering.
 *
 * Non-UI-overlay path: this channel has no production callers and is not
 * connected to the context overlay (`executionOverlayRegistry`) — a future UI
 * wiring must register through the same execution-owned overlay path rather
 * than growing a parallel mechanism. No channel functionality changes here.
 */
export const setupChannelStream = (
  dispatch: AppDispatch,
  getState: () => RootState,
  topicId: string,
  agentId: string,
  modelId?: string
): ChannelStreamController => {
  const model: Model | undefined =
    (modelId ? getModel(modelId) : undefined) ??
    (modelId ? { id: modelId, provider: '', name: '', group: '' } : undefined)
  const assistantMessage = createAssistantMessage(agentId, topicId, {
    ...(model ? { modelId: model.id, model } : {})
  })
  dispatch(newMessagesActions.setTopicLoading({ topicId, loading: true }))
  // Channel creation is main-route only: pin null explicitly (never the
  // active branch) and consume the acknowledged delta only after persistence.
  let channelStreamGeneration = 0
  try {
    channelStreamGeneration = selectRouteGeneration(store.getState(), topicId)
  } catch {
    channelStreamGeneration = 0
  }
  const capturedStreamGeneration = channelStreamGeneration
  dbService
    .appendMessage(topicId, assistantMessage, [], undefined, undefined, undefined, null, { touchActivity: false })
    .then((ack) => {
      publishAppendAck(dispatch, store.getState, topicId, assistantMessage, ack, null, capturedStreamGeneration, true)
    })
    .catch((err) => {
      logger.error('Failed to persist initial channel assistant message', err as Error)
    })

  let streamController: ReadableStreamDefaultController<TextStreamPart<Record<string, any>>> | null = null
  const stream = new ReadableStream<TextStreamPart<Record<string, any>>>({
    start(controller) {
      streamController = controller
    }
  })

  const assistant: Assistant = { id: agentId, name: '', prompt: '', topics: [], type: 'claude-code', model }

  // Ordinary IM channel execution: no resend attempt, but still wired with a
  // barrier + flush so completion paths share the same quiescence semantics.
  // Request-local execution state, same as ordinary chat (Redux only a mirror).
  const channelBarrier = new WriteBarrier()
  const channelExecutionState = createAssistantExecutionState(assistantMessage, getState)
  const channelIsLoaded = () => {
    try {
      return !!getState().messages.entities[assistantMessage.id]
    } catch {
      return false
    }
  }
  // IM channel execution is main-route only (the append above pinned null):
  // bind the main route explicitly on every write so channel persistence never
  // falls back to the topic's active branch, and the block-only channel is
  // addressed with the same tuple Main verifies against each block's parent.
  const saveUpdatedBlockToDBForChannel = (
    blockId: string | null,
    messageId: string,
    channelTopicId: string,
    localBlock: MessageBlock
  ): Promise<void> => saveUpdatedBlockToDB(blockId, messageId, channelTopicId, localBlock, undefined, null)
  const saveUpdatesToDBForChannel = (
    messageId: string,
    channelTopicId: string,
    messageUpdates: Partial<Message>,
    blocksToUpdate: MessageBlock[]
  ): Promise<void> => saveUpdatesToDB(messageId, channelTopicId, messageUpdates, blocksToUpdate, undefined, null)
  // Per-execution owner of streaming throttle + RAF tasks for this channel
  // stream: ordinary IM channel execution carries no resend attempt (carrier
  // omitted) and is main-route only (the append above pinned null), but shares
  // the same quiescence semantics as ordinary chat.
  const channelScheduler = new StreamWriteScheduler({
    throttleMs: BLOCK_UPDATE_THROTTLE_MS,
    barrier: channelBarrier,
    topicId,
    branchId: null,
    isLoaded: channelIsLoaded,
    // Same trusted streaming block-write seam as the ordinary execution
    // scheduler: only the BlockManager-elected content-only delta publishes no
    // mutation effects; everything else persists and stamps ordinarily.
    performWrite: writeStreamBlockWrite,
    mirrorToRedux: (id, blockUpdate, mirrorTopicId) => {
      const mirrorAction = markClosureContentMirror(updateOneBlock({ id, changes: blockUpdate }))
      store.dispatch(mirrorTopicId ? withClosureTopics(mirrorAction, mirrorTopicId) : mirrorAction)
    }
  })
  const blockManager = new BlockManager({
    dispatch,
    getState,
    saveUpdatedBlockToDB: saveUpdatedBlockToDBForChannel,
    saveUpdatesToDB: saveUpdatesToDBForChannel,
    assistantMsgId: assistantMessage.id,
    topicId,
    barrier: channelBarrier,
    executionState: channelExecutionState,
    throttledBlockUpdate: (id: string, blockUpdate: any, mirrorEligible?: boolean) =>
      channelScheduler.schedule(id, blockUpdate, mirrorEligible === true),
    flushAllThrottledUpdates: () => channelScheduler.flushAll(),
    cancelThrottledBlockUpdate: (id: string) => channelScheduler.cancel(id),
    enqueueImmediateBlockWrite: (id: string, write: () => Promise<unknown> | unknown) =>
      channelScheduler.enqueueImmediateWrite(id, write),
    drainMirrors: () => channelScheduler.drainMirrors()
  })

  const callbacks = createCallbacks({
    blockManager,
    dispatch,
    getState,
    topicId,
    assistantMsgId: assistantMessage.id,
    saveUpdatesToDB: saveUpdatesToDBForChannel,
    // Ordinary IM channel execution: no resend attempt (carrier omitted), but
    // the same single-transaction final checkpoint as ordinary chat, pinned to
    // the main route.
    saveFinalUpdatesAtomically: async (
      messageId: string,
      channelTopicId: string,
      messageUpdates: Partial<Message>,
      blocksToUpdate: MessageBlock[],
      blockIdsToDelete?: readonly string[]
    ): Promise<UpdateMessageAndBlocksResponse> => {
      // IM channel terminal: no execution-overlay record on this path, but the
      // same single consumption point — the data source consumes the effect
      // once on success, before createCallbacks dispatches its terminal
      // projection commits (which carry the handled marker). A Main failure
      // throws and never invalidates.
      return saveFinalMessageAndBlocksAtomically(
        channelTopicId,
        messageId,
        messageUpdates,
        blocksToUpdate,
        undefined,
        null,
        blockIdsToDelete,
        undefined,
        { touchActivity: false }
      )
    },
    assistant
  })
  const streamProcessorCallbacks = createStreamProcessor(callbacks)
  // Synchronous assembly after scheduler construction must not leak
  // scheduler ownership or leave loading set: dispose + reset and rethrow
  // the original error.
  try {
    streamProcessorCallbacks({ type: ChunkType.LLM_RESPONSE_CREATED })

    const adapter = new AiSdkToChunkAdapter(streamProcessorCallbacks, [], false, false)
    adapter
      .processStream({
        fullStream: stream,
        text: Promise.resolve('')
      })
      .catch((err) => {
        // Existing log contract is kept; the rejection additionally enters
        // the ordinary error terminal (first-wins: a no-op when the adapter
        // already emitted its own terminal chunk).
        logger.error('Channel stream processing failed', err as Error)
        try {
          // Observed by BlockManager.trackTerminal (no unhandled rejection).
          void callbacks.onError?.(err)
        } catch (callbackError) {
          logger.error('Error in channel onError callback:', callbackError as Error)
        }
      })
      .finally(async () => {
        // Terminal join: a triggered terminal (success/error) settles before
        // the scheduler is disposed. Never rejects, so settle errors never
        // mask the stream outcome.
        try {
          await blockManager.awaitTerminal()
        } catch (joinError) {
          logger.error('Error joining channel terminal before dispose:', joinError as Error)
        }
        // Release this channel execution's throttle + RAF ownership. Completion
        // paths share the ordinary quiescence semantics (flush before the final
        // checkpoint), so nothing pending is lost on settle.
        channelScheduler.dispose()
        dispatch(newMessagesActions.setTopicLoading({ topicId, loading: false }))
      })
  } catch (assemblyError) {
    channelScheduler.dispose()
    dispatch(newMessagesActions.setTopicLoading({ topicId, loading: false }))
    throw assemblyError
  }

  return {
    assistantMessageId: assistantMessage.id,
    pushChunk(chunk: TextStreamPart<Record<string, any>>) {
      streamController?.enqueue(chunk)
    },
    complete() {
      streamController?.close()
    },
    error(err: Error) {
      streamController?.error(err)
    }
  }
}
