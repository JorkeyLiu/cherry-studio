/**
 * SqliteMessageDataSource — SQLite-backed implementation of MessageDataSource.
 *
 * Routes all operations through the preload `window.api.chatDb` bridge
 * to Main-side ChatDbAggregateService via named IPC methods.
 *
 * Design:
 * - Constructor injection of a narrow typed ChatDbApi; the bridge is resolved
 *   lazily at method-call time (injected ?? window.api?.chatDb), never in the
 *   constructor, so isolated renderer contexts without window.api stay safe.
 * - Each method calls exactly one named bridge method and unwraps ChatDbResult.
 * - Structured failure throws ChatDbResultError; transport rejection propagates unchanged.
 * - No retry, no fallback, no second method calls.
 * - updateFileCount(s) are intentionally omitted (stays Dexie/FileManager).
 * - updateTopicUpdatedAt dispatch parity after successful message/topic mutations.
 * - Renderer→wire JSON boundary: cloneForWire recursively clones, strips undefined,
 *   validates JSON safety, rejects unsupported types.
 */
import { invalidateTopicsDeletion } from '@renderer/services/topicDeletionInvalidation'
import { noteTopicMessageWrite, prepareTopicMessageWrite } from '@renderer/services/topicMessageTimes'
import store from '@renderer/store'
import { updateTopicUpdatedAt } from '@renderer/store/topicActivity'
import type { Usage } from '@renderer/types'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import { cloneForWire } from '@renderer/utils/jsonWire'
import type {
  AppendMessageRequest,
  AppendMessageResponse,
  BranchMessagesToTopicRequest,
  BranchMessagesToTopicResponse,
  BranchOperationDirection,
  BranchOperationSnapshot,
  BulkAddBlocksRequest,
  ChatDbError,
  ChatDbResult,
  CloneMessagesToTopicRequest,
  CloneMessagesToTopicResponse,
  CountFileRefsByFileRequest,
  CountFileRefsByFileResponse,
  CreateBranchRequest,
  CreateBranchResponse,
  CreateReferencedTopicRequest,
  CreateReferencedTopicResponse,
  DeleteBlocksRequest,
  DeleteBlocksResponse,
  DeleteBranchRequest,
  DeleteBranchResponse,
  DeleteClipboardTreeRequest,
  DeleteClipboardTreeResponse,
  DeleteMessageRequest,
  DeleteMessagesRequest,
  DeleteMessagesWithDependentsRequest,
  DeleteMessagesWithDependentsResponse,
  DeleteMessagesWithSegmentsRequest,
  DeleteMessagesWithSegmentsResponse,
  DeleteSegmentRequest,
  EmptyTrashTopicsRequest,
  EmptyTrashTopicsResponse,
  EnsureTopicRequest,
  ExportTopicDataRequest,
  ExportTopicDataResponse,
  FetchAnswerGroupRequest,
  FetchAnswerGroupResponse,
  FetchClipboardGroupsRequest,
  FetchClipboardGroupsResponse,
  FetchClipboardTreeRequest,
  FetchClipboardTreeResponse,
  FetchContextClosureRequest,
  FetchContextClosureResponse,
  FetchMessagesRequest,
  FetchMessagesResponse,
  FetchMessagesWindowRequest,
  FetchMessagesWindowResponse,
  FetchTopicActivityRequest,
  FetchTopicActivityResponse,
  FetchTopicMessageTimesRequest,
  FetchTopicMessageTimesResponse,
  FetchTopicNamingContextRequest,
  FetchTopicNamingContextResponse,
  FetchWholeTopicSnapshotRequest,
  FetchWholeTopicSnapshotResponse,
  FileCleanupResult,
  GetRawTopicRequest,
  GetRawTopicResponse,
  HardDeleteTopicRequest,
  HardDeleteTopicResponse,
  HistoryReferenceMeta,
  ImportTopicDataRequest,
  ImportTopicDataResponse,
  InheritanceBoundarySnapshot,
  InsertMessageGroup,
  InsertMessageGroupsRequest,
  InsertMessageGroupsResponse,
  InsertMessagesAfterAnchorRequest,
  InsertMessagesAfterAnchorResponse,
  JsonObject,
  ListBlocksByFileRequest,
  ListBlocksByFileResponse,
  ListBranchesRequest,
  ListBranchesResponse,
  ListFileRefsByFileRequest,
  ListFileRefsByFileResponse,
  ListSegmentsRequest,
  ListSegmentsResponse,
  ListTrashTopicsRequest,
  ListTrashTopicsResponse,
  MessageBlockEntry,
  MoveContextAnchorInheritanceInput,
  MoveSelectedTurnsToNewBranchRequest,
  MoveSelectedTurnsToNewBranchResponse,
  PasteClipboardTreeRequest,
  PasteClipboardTreeResponse,
  PasteMessagesToTopicRequest,
  PasteMessagesToTopicResponse,
  PurgeExpiredTopicsRequest,
  PurgeExpiredTopicsResponse,
  RegenerateAssistantMessageRequest,
  RenameBranchRequest,
  RenameBranchResponse,
  ReorderAnswerGroupRequest,
  ReorderAnswerGroupResponse,
  ReorderMessagesRequest,
  ReplaceSegmentMembershipRequest,
  ReplaceSegmentMembershipResponse,
  ReplayBranchOperationRequest,
  ReplayBranchOperationResponse,
  ReplayClipboardTreeRequest,
  ReplayClipboardTreeResponse,
  ResendUserMessagesRequest,
  ResetAssistantTopicsResponse,
  ResetMessagesForResendRequest,
  ResetMessagesForResendResponse,
  ResolveContextClosureAnchorResponse,
  ResolveContextClosureRequest,
  ResolveContextClosureResponse,
  ResolveContextClosureResult,
  RestoreTopicRequest,
  RestoreTopicResponse,
  SearchMessagesRequest,
  SearchMessagesResponse,
  SelectAnswerMessageRequest,
  SelectAnswerMessageResponse,
  SelectUsefulAnswerRequest,
  SelectUsefulAnswerResponse,
  SemanticResendResponse,
  SetTurnFoldsRequest,
  SetTurnFoldsResponse,
  SoftDeleteTopicRequest,
  StreamWriteDiagnostics,
  TopicBranchWire,
  TopicDataExportPayload,
  TopicExistsRequest,
  TopicReferenceWire,
  TopicWire,
  UpdateBlocksRequest,
  UpdateMessageAndBlocksRequest,
  UpdateMessageAndBlocksResponse,
  UpdateMessageRequest,
  UpdateMessageResult,
  UpdateMessageUsageResult,
  UpdateMessageUsageSource,
  UpdateSegmentMetadataRequest,
  UpdateSegmentMetadataResponse,
  UpdateSingleBlockRequest,
  UpdateTopicMetadataRequest,
  UpdateTopicMetadataResponse,
  UpsertSegmentRequest,
  UpsertSegmentResponse
} from '@shared/chatDb'
import { elapsedMs } from '@shared/diagnostics/sendTiming'

import { consumeMutationEffects } from './authorityInvalidation'
import { consumeNextAppendDiagnostics, logAppendDiagnostic, type SendDiagnosticsContext } from './sendTimingDiagnostics'
import type {
  BlockWriteMirrorOptions,
  BlockWriteRouteContext,
  MessageDataSource,
  MessageWriteOptions,
  UpdateAckPersistedHook
} from './types'

// ---------------------------------------------------------------------------
// ChatDbApi — narrow typed interface for the preload bridge
//
// Matches window.api.chatDb shape. Used for constructor injection
// to avoid importing preload implementation (layering).
// ---------------------------------------------------------------------------

export interface ChatDbApi {
  fetchMessages(request: FetchMessagesRequest): Promise<ChatDbResult<FetchMessagesResponse>>
  fetchMessagesWindow?(request: FetchMessagesWindowRequest): Promise<ChatDbResult<FetchMessagesWindowResponse>>
  fetchAnswerGroup?(request: FetchAnswerGroupRequest): Promise<ChatDbResult<FetchAnswerGroupResponse>>
  fetchContextClosure?(request: FetchContextClosureRequest): Promise<ChatDbResult<FetchContextClosureResponse>>
  resolveContextClosure?(request: ResolveContextClosureRequest): Promise<ChatDbResult<ResolveContextClosureResult>>
  fetchWholeTopicSnapshot?(
    request: FetchWholeTopicSnapshotRequest
  ): Promise<ChatDbResult<FetchWholeTopicSnapshotResponse>>
  fetchClipboardGroups?(request: FetchClipboardGroupsRequest): Promise<ChatDbResult<FetchClipboardGroupsResponse>>
  fetchClipboardTree?(request: FetchClipboardTreeRequest): Promise<ChatDbResult<FetchClipboardTreeResponse>>
  pasteClipboardTree?(request: PasteClipboardTreeRequest): Promise<ChatDbResult<PasteClipboardTreeResponse>>
  replayClipboardTree?(request: ReplayClipboardTreeRequest): Promise<ChatDbResult<ReplayClipboardTreeResponse>>
  deleteClipboardTree?(request: DeleteClipboardTreeRequest): Promise<ChatDbResult<DeleteClipboardTreeResponse>>
  fetchTopicNamingContext?(
    request: FetchTopicNamingContextRequest
  ): Promise<ChatDbResult<FetchTopicNamingContextResponse>>
  fetchTopicActivity?(request: FetchTopicActivityRequest): Promise<ChatDbResult<FetchTopicActivityResponse>>
  fetchTopicMessageTimes?(request: FetchTopicMessageTimesRequest): Promise<ChatDbResult<FetchTopicMessageTimesResponse>>
  exportTopicData?(request: ExportTopicDataRequest): Promise<ChatDbResult<ExportTopicDataResponse>>
  importTopicData?(request: ImportTopicDataRequest): Promise<ChatDbResult<ImportTopicDataResponse>>
  branchMessagesToTopic?(request: BranchMessagesToTopicRequest): Promise<ChatDbResult<BranchMessagesToTopicResponse>>
  createBranch?(request: CreateBranchRequest): Promise<ChatDbResult<CreateBranchResponse>>
  createReferencedTopic?(request: CreateReferencedTopicRequest): Promise<ChatDbResult<CreateReferencedTopicResponse>>
  listBranches?(request: ListBranchesRequest): Promise<ChatDbResult<ListBranchesResponse>>
  renameBranch?(request: RenameBranchRequest): Promise<ChatDbResult<RenameBranchResponse>>
  deleteBranch?(request: DeleteBranchRequest): Promise<ChatDbResult<DeleteBranchResponse>>
  moveSelectedTurnsToNewBranch?(
    request: MoveSelectedTurnsToNewBranchRequest
  ): Promise<ChatDbResult<MoveSelectedTurnsToNewBranchResponse>>
  replayBranchOperation?(request: ReplayBranchOperationRequest): Promise<ChatDbResult<ReplayBranchOperationResponse>>
  insertMessagesAfterAnchor?(
    request: InsertMessagesAfterAnchorRequest
  ): Promise<ChatDbResult<InsertMessagesAfterAnchorResponse>>
  insertMessageGroups?(request: InsertMessageGroupsRequest): Promise<ChatDbResult<InsertMessageGroupsResponse>>
  getRawTopic(request: GetRawTopicRequest): Promise<ChatDbResult<GetRawTopicResponse>>
  topicExists(request: TopicExistsRequest): Promise<ChatDbResult<boolean>>
  ensureTopic(request: EnsureTopicRequest): Promise<ChatDbResult<null>>
  appendMessage(request: AppendMessageRequest): Promise<ChatDbResult<AppendMessageResponse>>
  updateMessage(request: UpdateMessageRequest): Promise<ChatDbResult<UpdateMessageResult>>
  updateMessageAndBlocks(request: UpdateMessageAndBlocksRequest): Promise<ChatDbResult<UpdateMessageAndBlocksResponse>>
  // Cross-process authority answer selection (Main-resolved full group)
  selectAnswerMessage(request: SelectAnswerMessageRequest): Promise<ChatDbResult<SelectAnswerMessageResponse>>
  // BRANCH-12: group-level atomic useful selection (Main-resolved full group)
  selectUsefulAnswer(request: SelectUsefulAnswerRequest): Promise<ChatDbResult<SelectUsefulAnswerResponse>>
  deleteMessagesWithDependents(
    request: DeleteMessagesWithDependentsRequest
  ): Promise<ChatDbResult<DeleteMessagesWithDependentsResponse>>
  deleteMessage(request: DeleteMessageRequest): Promise<ChatDbResult<null>>
  deleteMessages(request: DeleteMessagesRequest): Promise<ChatDbResult<null>>
  updateBlocks(request: UpdateBlocksRequest): Promise<ChatDbResult<null>>
  updateSingleBlock(request: UpdateSingleBlockRequest): Promise<ChatDbResult<null>>
  bulkAddBlocks(request: BulkAddBlocksRequest): Promise<ChatDbResult<null>>
  deleteBlocks(request: DeleteBlocksRequest): Promise<ChatDbResult<DeleteBlocksResponse>>
  // Phase 5.1A: segment commands
  listSegments(request: ListSegmentsRequest): Promise<ChatDbResult<ListSegmentsResponse>>
  upsertSegment(request: UpsertSegmentRequest): Promise<ChatDbResult<UpsertSegmentResponse>>
  updateSegmentMetadata(request: UpdateSegmentMetadataRequest): Promise<ChatDbResult<UpdateSegmentMetadataResponse>>
  deleteSegment(request: DeleteSegmentRequest): Promise<ChatDbResult<null>>
  replaceSegmentMembership(
    request: ReplaceSegmentMembershipRequest
  ): Promise<ChatDbResult<ReplaceSegmentMembershipResponse>>
  // Phase 5.1A: message reorder
  reorderMessages(request: ReorderMessagesRequest): Promise<ChatDbResult<null>>
  // Answer-group authority reorder (additive semantic command)
  reorderAnswerGroup(request: ReorderAnswerGroupRequest): Promise<ChatDbResult<ReorderAnswerGroupResponse>>
  // Turn-level atomic fold/unfold (Main-resolved complete turn membership)
  setTurnFolds?(request: SetTurnFoldsRequest): Promise<ChatDbResult<SetTurnFoldsResponse>>
  // Phase 5.1A: file reference queries (read-only)
  listFileRefsByFile(request: ListFileRefsByFileRequest): Promise<ChatDbResult<ListFileRefsByFileResponse>>
  countFileRefsByFile(request: CountFileRefsByFileRequest): Promise<ChatDbResult<CountFileRefsByFileResponse>>
  listBlocksByFile(request: ListBlocksByFileRequest): Promise<ChatDbResult<ListBlocksByFileResponse>>
  // Phase 5.1B: topic lifecycle
  updateTopicMetadata(request: UpdateTopicMetadataRequest): Promise<ChatDbResult<UpdateTopicMetadataResponse>>
  softDeleteTopic(request: SoftDeleteTopicRequest): Promise<ChatDbResult<null>>
  restoreTopic(request: RestoreTopicRequest): Promise<ChatDbResult<RestoreTopicResponse>>
  listTrashTopics(request: ListTrashTopicsRequest): Promise<ChatDbResult<ListTrashTopicsResponse>>
  hardDeleteTopic(request: HardDeleteTopicRequest): Promise<ChatDbResult<HardDeleteTopicResponse>>
  purgeExpiredTopics(request: PurgeExpiredTopicsRequest): Promise<ChatDbResult<PurgeExpiredTopicsResponse>>
  // Phase 5.2B: atomic assistant empty-trash (LOCK-531)
  emptyTrashTopics(request: EmptyTrashTopicsRequest): Promise<ChatDbResult<EmptyTrashTopicsResponse>>
  transferTopicOwnership?(request: { topicId: string; assistantId: string }): Promise<ChatDbResult<null>>
  resetAssistantTopics?(request: {
    assistantId: string
    replacementTopicId: string
  }): Promise<ChatDbResult<ResetAssistantTopicsResponse>>
  // Phase 5.1B: compound mutations
  cloneMessagesToTopic(request: CloneMessagesToTopicRequest): Promise<ChatDbResult<CloneMessagesToTopicResponse>>
  resetMessagesForResend(request: ResetMessagesForResendRequest): Promise<ChatDbResult<ResetMessagesForResendResponse>>
  resendUserMessages?(request: ResendUserMessagesRequest): Promise<ChatDbResult<SemanticResendResponse>>
  regenerateAssistantMessage?(request: RegenerateAssistantMessageRequest): Promise<ChatDbResult<SemanticResendResponse>>
  deleteMessagesWithSegments(
    request: DeleteMessagesWithSegmentsRequest
  ): Promise<ChatDbResult<DeleteMessagesWithSegmentsResponse>>
  pasteMessagesToTopic(request: PasteMessagesToTopicRequest): Promise<ChatDbResult<PasteMessagesToTopicResponse>>
  // Phase 5.2A: search (read-only)
  searchMessages(request: SearchMessagesRequest): Promise<ChatDbResult<SearchMessagesResponse>>
}

// ---------------------------------------------------------------------------
// ChatDbResultError — structured failure from ChatDb IPC
// ---------------------------------------------------------------------------

/**
 * Thrown when a ChatDb IPC call returns a structured failure result.
 * Carries the error code, message, retryable flag, and optional details
 * from the Main-side error envelope.
 *
 * Transport rejections (e.g. network/Electron IPC errors) propagate
 * unchanged and are NOT wrapped in this class.
 */
export class ChatDbResultError extends Error {
  /** Machine-readable error code (e.g. 'VALIDATION_ERROR', 'NOT_FOUND'). */
  readonly code: string
  /** If true, the operation may succeed if retried. */
  readonly retryable: boolean
  /** Optional structured details from the Main-side error. */
  readonly details: JsonObject | undefined

  constructor(error: ChatDbError) {
    super(error.message)
    this.name = 'ChatDbResultError'
    this.code = error.code
    this.retryable = error.retryable
    this.details = error.details
  }
}

// ---------------------------------------------------------------------------
// insertIndex sentinel handling
//
// The Renderer uses -1 as a sentinel for "no insert index".
// The wire contract expects: absent field = append at end.
// ---------------------------------------------------------------------------

const INSERT_INDEX_SENTINEL = -1

function sanitizeInsertIndex(index: number | undefined): number | undefined {
  if (index === undefined || index === INSERT_INDEX_SENTINEL) {
    return undefined // omit from request
  }
  if (typeof index === 'number' && Number.isFinite(index) && Number.isInteger(index) && index >= 0) {
    return index
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Topic write seam
//
// Preserve the existing Redux timestamp behavior after successful
// message/topic mutations only, and report the write to the runtime topic
// ordering: while the assistant orders by real latest message time, that
// module performs one bounded authoritative re-read for this topic.
// `touchActivity:false` suppresses only the activity-clock dispatch; the
// ordering note is unconditional so send-path stub/intermediate/final writes
// still refresh topic ordering.
// ---------------------------------------------------------------------------

function recordTopicMessageWrite(topicId: string, options?: MessageWriteOptions): void {
  if (options?.touchActivity !== false) {
    store.dispatch(updateTopicUpdatedAt({ topicId }))
  }
  noteTopicMessageWrite(topicId)
}

function dispatchTopicUpdatedAt(topicId: string): void {
  recordTopicMessageWrite(topicId)
}

/**
 * Pre-write ordering baseline for the topic this mutation is about to change.
 *
 * Awaited BEFORE the Main mutation is sent: the post-write comparison must
 * happen against a key that existed before the write, so a session whose boot
 * baseline has not settled yet cannot swallow the new maximum as a "first
 * observation". The ordering service resolves immediately unless its assistant
 * persists "by update time" and the topic key is still unknown, and it never
 * blocks or fails the write.
 */
async function prepareOrderingBaseline(topicId: string): Promise<void> {
  await prepareTopicMessageWrite(topicId)
}

// ---------------------------------------------------------------------------
// unwrap — check result and throw ChatDbResultError on failure
// ---------------------------------------------------------------------------

function unwrap<T>(result: ChatDbResult<T>): T {
  if (result.ok === true) {
    return result.value
  }
  throw new ChatDbResultError(result.error)
}

// ---------------------------------------------------------------------------
// SqliteMessageDataSource
// ---------------------------------------------------------------------------

/**
 * SQLite-backed MessageDataSource using the ChatDb preload bridge.
 *
 * The ChatDb bridge API is resolved lazily at method-call time: a
 * constructor-injected API is preferred, otherwise `window.api?.chatDb` is
 * read on each call. Construction never touches `window.api`, so renderer
 * contexts without the ordinary preload bridge can evaluate this module
 * safely. An actual SQLite method call without any available bridge throws a
 * clear, deterministic error.
 */
export class SqliteMessageDataSource implements MessageDataSource {
  /** Optional injected bridge (tests / non-preload contexts). */
  private readonly injectedApi?: ChatDbApi

  constructor(api?: ChatDbApi) {
    this.injectedApi = api
  }

  /**
   * Resolve the ChatDb bridge API at method-call time.
   *
   * Prefers the constructor-injected API; otherwise falls back to
   * `window.api?.chatDb`. Throws a clear, deterministic error when neither is
   * available — a missing API must fail loudly, never silently no-op.
   */
  private get api(): ChatDbApi {
    const resolved = this.injectedApi ?? (typeof window !== 'undefined' ? (window as any)?.api?.chatDb : undefined)
    if (!resolved) {
      throw new Error('ChatDb API unavailable: window.api.chatDb is not exposed in this window')
    }
    return resolved
  }

  // ============ Read Operations ============

  async fetchMessages(
    topicId: string,
    forceReload?: boolean,
    branchId?: string | null
  ): Promise<{ messages: Message[]; blocks: MessageBlock[] }> {
    // forceReload is accepted per the MessageDataSource interface but never
    // sent over the wire — SQLite reads are always fresh (no renderer cache).
    void forceReload
    const request: FetchMessagesRequest = cloneForWire({ topicId, branchId: branchId ?? null })
    const result = unwrap(await this.api.fetchMessages(request))
    return {
      messages: result.messages as unknown as Message[],
      blocks: result.blocks as unknown as MessageBlock[]
    }
  }

  async getRawTopic(topicId: string): Promise<{ id: string; messages: Message[] } | undefined> {
    const request: GetRawTopicRequest = cloneForWire({ topicId })
    const result = unwrap(await this.api.getRawTopic(request))
    // Map wire null to renderer undefined
    if (result === null) return undefined
    return {
      id: result.id,
      messages: result.messages as unknown as Message[]
    }
  }

  // ============ Write Operations ============

  async appendMessage(
    topicId: string,
    message: Message,
    blocks: MessageBlock[],
    insertIndex?: number,
    sendContext?: SendDiagnosticsContext,
    resendAttemptId?: string,
    branchId?: string | null,
    options?: MessageWriteOptions
  ): Promise<AppendMessageResponse> {
    // LOCK-004: when this append belongs to the ordinary send path, consume
    // the ordinal from the CALLER'S OWN send context so renderer + main logs
    // share the correct correlation id even when sends overlap or append
    // callers interleave. Callers without a context (uninstrumented append
    // paths) attach no diagnostics and emit no timing logs.
    const sendDiagnostics = consumeNextAppendDiagnostics(sendContext)
    const correlationId = sendDiagnostics?.correlationId
    const ordinal = sendDiagnostics?.ordinal
    const isDiagnosedAppend = correlationId !== undefined

    const t0 = performance.now()
    const sanitizedIndex = sanitizeInsertIndex(insertIndex)
    const request: AppendMessageRequest = {
      topicId,
      branchId: branchId ?? null,
      message: cloneForWire(message as unknown as JsonObject),
      blocks: cloneForWire(blocks as unknown as JsonObject[]),
      ...(sanitizedIndex !== undefined && { insertIndex: sanitizedIndex }),
      ...(isDiagnosedAppend && { diagnostics: sendDiagnostics }),
      ...(resendAttemptId !== undefined && { resendAttemptId })
    }
    const serializeDurationMs = elapsedMs(t0)
    if (isDiagnosedAppend) {
      logAppendDiagnostic('renderer.append.serialize', serializeDurationMs, {
        correlationId,
        ordinal,
        ok: true,
        messageIdPresent: typeof message?.id === 'string' && message.id.length > 0,
        blockCount: blocks.length
      })
    }

    await prepareOrderingBaseline(topicId)
    const tIpc = performance.now()
    let result: ChatDbResult<AppendMessageResponse>
    try {
      result = await this.api.appendMessage(request)
    } catch (error) {
      // Transport rejection propagates unchanged; timing still recorded.
      if (isDiagnosedAppend) {
        logAppendDiagnostic('renderer.append.ipc', elapsedMs(tIpc), {
          correlationId,
          ordinal,
          ok: false
        })
      }
      throw error
    }
    if (isDiagnosedAppend) {
      logAppendDiagnostic('renderer.append.ipc', elapsedMs(tIpc), {
        correlationId,
        ordinal,
        ok: result.ok === true
      })
    }

    const ack = unwrap(result)
    // Authority-success consumption (exactly once for this ack): the shared
    // validator enforces the channel's required effect sets (a Main failure
    // throws in unwrap above and never invalidates). Consumed BEFORE any local
    // route-currency / loaded / projection guard (those live in the thunk
    // publication path).
    consumeMutationEffects(result, 'chatdb:append-message')
    if (isDiagnosedAppend) {
      logAppendDiagnostic('renderer.append.total', elapsedMs(t0), {
        correlationId,
        ordinal,
        ok: true
      })
    }
    recordTopicMessageWrite(topicId, options)
    return ack
  }

  async updateMessage(
    topicId: string,
    messageId: string,
    updates: Partial<Message>,
    resendAttemptId?: string,
    branchId?: string | null,
    options?: MessageWriteOptions
  ): Promise<void> {
    const request: UpdateMessageRequest = {
      topicId,
      branchId: branchId ?? null,
      messageId,
      updates: cloneForWire(updates as unknown as JsonObject),
      ...(resendAttemptId !== undefined && { resendAttemptId })
    }
    await prepareOrderingBaseline(topicId)
    const result = await this.api.updateMessage(request)
    unwrap(result)
    // Optional-sets channel: the ordinary patch stamps closure+navigation;
    // the usage-condition exempt path carries no effects (legal no-op).
    consumeMutationEffects(result, 'chatdb:update-message')
    recordTopicMessageWrite(topicId, options)
  }
  /**
   * Conditional usage-only write for the OPTIONAL user-prompt token estimate.
   *
   * A narrow wrapper over the same `chatdb:update-message` command: it adds the
   * `usageCondition` source snapshot so Main can decide inside one transaction
   * whether the estimate still describes the prompt. It returns Main's outcome
   * (`applied` / rejection) instead of void so the caller projects only a write
   * that actually landed; a rejected condition is a normal, non-throwing no-op.
   *
   * `dispatchTopicUpdatedAt` is deliberately NOT dispatched: this is background
   * display metadata, not user activity, and it must never reorder topic lists.
   */
  async updateMessageUsageIfUnchanged(
    topicId: string,
    messageId: string,
    usage: Usage,
    source: UpdateMessageUsageSource,
    branchId?: string | null
  ): Promise<UpdateMessageUsageResult | null> {
    const request: UpdateMessageRequest = {
      topicId,
      branchId: branchId ?? null,
      messageId,
      updates: { usage: cloneForWire(usage as unknown as JsonObject) },
      usageCondition: {
        textContents: [...source.textContents],
        fileIds: [...source.fileIds]
      }
    }
    const result = await this.api.updateMessage(request)
    const value = unwrap(result)
    // Same optional-sets channel as the ordinary patch: a rejected condition
    // carries no effects (legal no-op); an applied conditional write consumes
    // whatever Main stamps. Never dispatches activity (background metadata).
    consumeMutationEffects(result, 'chatdb:update-message')
    return value
  }

  async updateMessageAndBlocks(
    topicId: string,
    messageUpdates: Partial<Message> & Pick<Message, 'id'>,
    blocksToUpdate: MessageBlock[],
    blockIdsToDelete: string[] = [],
    resendAttemptId?: string,
    branchId?: string | null,
    onAckPersisted?: UpdateAckPersistedHook,
    options?: MessageWriteOptions
  ): Promise<UpdateMessageAndBlocksResponse> {
    // Clone and strip redundant identity/order fields for Dexie-compatible semantics
    const clonedUpdates = cloneForWire(messageUpdates as unknown as JsonObject) as Record<string, unknown>
    delete clonedUpdates.topicId
    delete clonedUpdates.branchId
    delete clonedUpdates.sortOrder

    const request: UpdateMessageAndBlocksRequest = {
      topicId,
      branchId: branchId ?? null,
      messageUpdates: clonedUpdates as JsonObject,
      blocksToUpdate: cloneForWire(blocksToUpdate as unknown as JsonObject[]),
      blockIdsToDelete: cloneForWire(blockIdsToDelete),
      ...(resendAttemptId !== undefined && { resendAttemptId })
    }
    await prepareOrderingBaseline(topicId)
    // ONE renderer-side ack owner. `unwrap` throws on any Main failure (structured
    // rejection or transport error), so a failed write never invalidates. On
    // success the envelope effects are consumed exactly once here, so ordinary
    // callers never restate the rule; `onAckPersisted` is a synchronous
    // post-persist/pre-invalidation hook (never part of the IPC request) where
    // the ordinary terminal execution records its terminal token.
    const result = await this.api.updateMessageAndBlocks(request)
    const ack = unwrap(result)
    recordTopicMessageWrite(topicId, options)
    try {
      onAckPersisted?.(ack)
    } finally {
      // A hook throw still consumes the ack's effects (a successful
      // persistence is never silently treated as a failure or ignored) and then propagates.
      consumeMutationEffects(result, 'chatdb:update-message-and-blocks')
    }
    return ack
  }

  /**
   * Cross-process authority answer selection.
   *
   * ONE named bridge call to the Main `selectAnswerMessage` command (ONE
   * root SQLite transaction resolving the full answer group from the
   * selected ID and persisting exactly one foldSelected=true). Returns the
   * authoritative group. Unwraps ChatDbResult, throws ChatDbResultError on
   * structured failure, propagates transport rejection unchanged. No retry,
   * no fallback. Dispatches `updateTopicUpdatedAt` exactly once after
   * success — the calling thunk must NOT dispatch it again.
   */
  async selectAnswerMessage(
    topicId: string,
    selectedMessageId: string,
    branchId?: string | null
  ): Promise<SelectAnswerMessageResponse> {
    const request: SelectAnswerMessageRequest = cloneForWire({ topicId, branchId: branchId ?? null, selectedMessageId })
    await prepareOrderingBaseline(topicId)
    const result = await this.api.selectAnswerMessage(request)
    const response = unwrap(result)
    consumeMutationEffects(result, 'chatdb:select-answer-message')
    dispatchTopicUpdatedAt(topicId)
    return response
  }

  /**
   * BRANCH-12: group-level atomic `useful` selection.
   *
   * ONE named bridge call to the Main `selectUsefulAnswer` command (ONE
   * root SQLite transaction resolving the full answer group from the
   * toggled ID and persisting exactly one useful=true, or a full clear).
   * Returns the authoritative group. Dispatches `updateTopicUpdatedAt`
   * exactly once after success — the calling thunk must NOT dispatch it.
   */
  async selectUsefulAnswer(
    topicId: string,
    messageId: string,
    branchId?: string | null
  ): Promise<SelectUsefulAnswerResponse> {
    const request: SelectUsefulAnswerRequest = cloneForWire({ topicId, branchId: branchId ?? null, messageId })
    await prepareOrderingBaseline(topicId)
    const result = await this.api.selectUsefulAnswer(request)
    const response = unwrap(result)
    consumeMutationEffects(result, 'chatdb:select-useful-answer')
    dispatchTopicUpdatedAt(topicId)
    return response
  }

  async deleteMessage(topicId: string, messageId: string, branchId?: string | null): Promise<void> {
    const request: DeleteMessageRequest = cloneForWire({ topicId, branchId: branchId ?? null, messageId })
    await prepareOrderingBaseline(topicId)
    const deleteMessageResult = await this.api.deleteMessage(request)
    unwrap(deleteMessageResult)
    consumeMutationEffects(deleteMessageResult, 'chatdb:delete-message')
    dispatchTopicUpdatedAt(topicId)
  }

  async deleteMessages(topicId: string, messageIds: string[], branchId?: string | null): Promise<void> {
    const request: DeleteMessagesRequest = cloneForWire({ topicId, branchId: branchId ?? null, messageIds })
    await prepareOrderingBaseline(topicId)
    const deleteMessagesResult = await this.api.deleteMessages(request)
    unwrap(deleteMessagesResult)
    consumeMutationEffects(deleteMessagesResult, 'chatdb:delete-messages')
    dispatchTopicUpdatedAt(topicId)
  }
  // ============ Block Operations ============

  async updateBlocks(
    blocks: MessageBlock[],
    streamDiag?: StreamWriteDiagnostics,
    resendAttemptId?: string,
    route?: BlockWriteRouteContext,
    mirror?: BlockWriteMirrorOptions
  ): Promise<void> {
    void streamDiag
    const request: UpdateBlocksRequest = {
      blocks: cloneForWire(blocks as unknown as JsonObject[]),
      ...(resendAttemptId !== undefined && { resendAttemptId }),
      ...(route?.topicId !== undefined && { topicId: route.topicId, branchId: route.branchId ?? null }),
      ...(mirror?.contentMirror === true && { contentMirror: true })
    }
    const result = await this.api.updateBlocks(request)
    unwrap(result)
    // Optional-sets channel: ordinary writes stamp closure (+navigation when
    // attachments move); the trusted content-mirror path carries no effects.
    consumeMutationEffects(result, 'chatdb:update-blocks')
    // No topicUpdatedAt dispatch — block-only operation
  }

  async updateSingleBlock(
    blockId: string,
    updates: Partial<MessageBlock>,
    streamDiag?: StreamWriteDiagnostics,
    resendAttemptId?: string,
    route?: BlockWriteRouteContext,
    mirror?: BlockWriteMirrorOptions
  ): Promise<void> {
    void streamDiag
    const request: UpdateSingleBlockRequest = {
      blockId,
      updates: cloneForWire(updates as unknown as JsonObject),
      ...(resendAttemptId !== undefined && { resendAttemptId }),
      ...(route?.topicId !== undefined && { topicId: route.topicId, branchId: route.branchId ?? null }),
      ...(mirror?.contentMirror === true && { contentMirror: true })
    }
    const result = await this.api.updateSingleBlock(request)
    unwrap(result)
    // Optional-sets channel: ordinary writes stamp closure (+navigation when
    // attachments move); the trusted content-mirror path carries no effects.
    consumeMutationEffects(result, 'chatdb:update-single-block')
    // No topicUpdatedAt dispatch — block-only operation
  }

  async bulkAddBlocks(blocks: MessageBlock[], resendAttemptId?: string, route?: BlockWriteRouteContext): Promise<void> {
    const request: BulkAddBlocksRequest = {
      blocks: cloneForWire(blocks as unknown as JsonObject[]),
      ...(resendAttemptId !== undefined && { resendAttemptId }),
      ...(route?.topicId !== undefined && { topicId: route.topicId, branchId: route.branchId ?? null })
    }
    const bulkAddResult = await this.api.bulkAddBlocks(request)
    unwrap(bulkAddResult)
    consumeMutationEffects(bulkAddResult, 'chatdb:bulk-add-blocks')
    // No topicUpdatedAt dispatch — block-only operation
  }

  async deleteBlocks(blockIds: string[], route?: BlockWriteRouteContext): Promise<FileCleanupResult> {
    const request: DeleteBlocksRequest = cloneForWire({
      blockIds,
      ...(route?.topicId !== undefined && { topicId: route.topicId, branchId: route.branchId ?? null })
    })
    const deleteBlocksResult = await this.api.deleteBlocks(request)
    const deleteBlocksValue = unwrap(deleteBlocksResult)
    consumeMutationEffects(deleteBlocksResult, 'chatdb:delete-blocks')
    return deleteBlocksValue
    // No topicUpdatedAt dispatch — block-only operation
  }

  // ============ Batch Operations ============

  async topicExists(topicId: string): Promise<boolean> {
    const request: TopicExistsRequest = cloneForWire({ topicId })
    return unwrap(await this.api.topicExists(request))
  }

  async ensureTopic(
    topicId: string,
    assistantId?: string,
    name?: string | null,
    isAutoNamingEligible?: boolean
  ): Promise<void> {
    // LOCK-533: creation paths pass assistantId so ordinary topics exist in
    // SQLite with their assistant ownership before Redux exposure. ensure is
    // create-only on Main: an existing topic's binding is never overwritten.
    const request: EnsureTopicRequest = cloneForWire({ topicId, assistantId, name, isAutoNamingEligible })
    unwrap(await this.api.ensureTopic(request))
    // No topicUpdatedAt dispatch — create-only, doesn't update existing
  }

  // ============ Segment Operations (Phase 5.1A) ============

  /**
   * Topic segment catalog read with an optional route qualification.
   *
   * `branchId` omitted/`undefined` = the unqualified topic-wide catalog (full
   * authoritative membership, cached as authority). `null` qualifies the main
   * route, a string qualifies that branch: Main then attaches a `route` block
   * (headerInRoute/headerOwnedByRoute/routeMemberMessageIds) per group without
   * touching the catalog membership. A route-scoped caller must ask for this
   * instead of inferring route membership from its own loaded projection.
   */
  async listSegments(topicId: string, branchId?: string | null): Promise<ListSegmentsResponse> {
    // cloneForWire strips `undefined` (unqualified catalog) and preserves an
    // explicit `null` (main-route qualification): the distinction is the contract.
    const request: ListSegmentsRequest = cloneForWire({ topicId, branchId })
    return unwrap(await this.api.listSegments(request))
  }

  // Segment group mutations take their request object as-is: the route is a
  // required part of the contract (`branchId: null` addresses the main route).
  // cloneForWire preserves an explicit `null` and strips `undefined`, so an
  // omitted route reaches Main as an absent key and is rejected there instead
  // of being silently defaulted to the main route.
  async upsertSegment(request: UpsertSegmentRequest): Promise<UpsertSegmentResponse> {
    const rawResult = await this.api.upsertSegment(cloneForWire(request))
    const value = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:upsert-segment')
    return value
  }

  async updateSegmentMetadata(request: UpdateSegmentMetadataRequest): Promise<UpdateSegmentMetadataResponse> {
    const rawResult = await this.api.updateSegmentMetadata(cloneForWire(request))
    const value = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:update-segment-metadata')
    return value
  }

  async deleteSegment(request: DeleteSegmentRequest): Promise<void> {
    const rawResult = await this.api.deleteSegment(cloneForWire(request))
    unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:delete-segment')
  }

  async replaceSegmentMembership(request: ReplaceSegmentMembershipRequest): Promise<ReplaceSegmentMembershipResponse> {
    const rawResult = await this.api.replaceSegmentMembership(cloneForWire(request))
    const value = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:replace-segment-membership')
    return value
  }

  // ============ Message Reorder (Phase 5.1A) ============

  async reorderMessages(topicId: string, messageIds: string[], branchId?: string | null): Promise<void> {
    const request: ReorderMessagesRequest = cloneForWire({ topicId, branchId: branchId ?? null, messageIds })
    const reorderResult = await this.api.reorderMessages(request)
    unwrap(reorderResult)
    consumeMutationEffects(reorderResult, 'chatdb:reorder-messages')
  }

  /**
   * Answer-group authority reorder (additive semantic command).
   *
   * ONE named bridge call carrying ONLY the stable anchor + desired group
   * order (Main resolves the full group and persists the slots permutation
   * atomically). Returns the authoritative group order. Dispatches
   * `updateTopicUpdatedAt` exactly once after success — the calling thunk
   * must NOT dispatch it again.
   */
  async reorderAnswerGroup(
    topicId: string,
    anchorMessageId: string,
    orderedMessageIds: string[],
    branchId?: string | null
  ): Promise<ReorderAnswerGroupResponse> {
    const request: ReorderAnswerGroupRequest = cloneForWire({
      topicId,
      branchId: branchId ?? null,
      anchorMessageId,
      orderedMessageIds
    })
    await prepareOrderingBaseline(topicId)
    const reorderRawResult = await this.api.reorderAnswerGroup(request)
    const response = unwrap(reorderRawResult)
    consumeMutationEffects(reorderRawResult, 'chatdb:reorder-answer-group')
    dispatchTopicUpdatedAt(topicId)
    return response
  }

  /**
   * Turn-level atomic fold/unfold.
   *
   * ONE named bridge call carrying only stable turn (group) ids — the renderer
   * never enumerates rows to build the target set, so turns whose members lie
   * outside the loaded window are addressed with the same authority as loaded
   * ones. Main resolves every turn's complete membership and persists the fold
   * flags atomically. Dispatches `updateTopicUpdatedAt` exactly once after
   * success (the calling thunk must NOT dispatch it again).
   */
  async setTurnFolds(
    topicId: string,
    selectedGroupIds: string[],
    folded: boolean,
    branchId?: string | null
  ): Promise<SetTurnFoldsResponse> {
    if (!this.api.setTurnFolds) {
      throw new Error('setTurnFolds is not available on this bridge')
    }
    const request: SetTurnFoldsRequest = cloneForWire({
      topicId,
      branchId: branchId ?? null,
      selectedGroupIds,
      folded
    })
    const foldsRawResult = await this.api.setTurnFolds(request)
    const response = unwrap(foldsRawResult)
    consumeMutationEffects(foldsRawResult, 'chatdb:set-turn-folds')
    dispatchTopicUpdatedAt(topicId)
    return response
  }

  // ============ File Reference Queries (Phase 5.1A, read-only) ============

  async listFileRefsByFile(fileId: string): Promise<ListFileRefsByFileResponse> {
    const request: ListFileRefsByFileRequest = cloneForWire({ fileId })
    return unwrap(await this.api.listFileRefsByFile(request))
  }

  async countFileRefsByFile(fileId: string): Promise<number> {
    const request: CountFileRefsByFileRequest = cloneForWire({ fileId })
    return unwrap(await this.api.countFileRefsByFile(request))
  }

  async listBlocksByFile(fileId: string): Promise<ListBlocksByFileResponse> {
    const request: ListBlocksByFileRequest = cloneForWire({ fileId })
    return unwrap(await this.api.listBlocksByFile(request))
  }

  // ============ Topic Lifecycle (Phase 5.1B) ============

  async updateTopicMetadata(
    topicId: string,
    name?: string | null,
    pinned?: boolean | null,
    prompt?: string | null,
    isAutoNamingEligible?: boolean | null,
    expected?: { expectedName?: string | null; expectedIsAutoNamingEligible?: boolean | null }
  ): Promise<TopicWire> {
    const request: UpdateTopicMetadataRequest = cloneForWire({
      topicId,
      name,
      pinned,
      prompt,
      isAutoNamingEligible,
      ...(expected?.expectedName !== undefined ? { expectedName: expected.expectedName } : {}),
      ...(expected?.expectedIsAutoNamingEligible !== undefined
        ? { expectedIsAutoNamingEligible: expected.expectedIsAutoNamingEligible }
        : {})
    })
    const metadataResult = await this.api.updateTopicMetadata(request)
    const metadataValue = unwrap(metadataResult)
    // No matrix entry (pure metadata): absent effects are a legal no-op;
    // present effects are still validated and consumed.
    consumeMutationEffects(metadataResult, 'chatdb:update-topic-metadata')
    return metadataValue
  }

  async softDeleteTopic(topicId: string, name?: string | null): Promise<void> {
    const request: SoftDeleteTopicRequest = cloneForWire({ topicId, name })
    await prepareOrderingBaseline(topicId)
    const softDeleteResult = await this.api.softDeleteTopic(request)
    unwrap(softDeleteResult)
    consumeMutationEffects(softDeleteResult, 'chatdb:soft-delete-topic')
    dispatchTopicUpdatedAt(topicId)
  }

  async restoreTopic(topicId: string): Promise<RestoreTopicResponse> {
    // LOCK-532: one Main command that atomically restores and returns the
    // restored TopicWire, or null when no soft-deleted row was restored.
    const request: RestoreTopicRequest = cloneForWire({ topicId })
    await prepareOrderingBaseline(topicId)
    const restoreRawResult = await this.api.restoreTopic(request)
    const restored = unwrap(restoreRawResult)
    consumeMutationEffects(restoreRawResult, 'chatdb:restore-topic')
    if (restored !== null) {
      dispatchTopicUpdatedAt(topicId)
    }
    return restored
  }

  async listTrashTopics(assistantId?: string, limit?: number, cursor?: string): Promise<ListTrashTopicsResponse> {
    const request: ListTrashTopicsRequest = cloneForWire({ assistantId, limit, cursor })
    return unwrap(await this.api.listTrashTopics(request))
  }

  async hardDeleteTopic(topicId: string): Promise<HardDeleteTopicResponse> {
    const request: HardDeleteTopicRequest = cloneForWire({ topicId })
    await prepareOrderingBaseline(topicId)
    const result = unwrap(await this.api.hardDeleteTopic(request))
    // Invalidate only after successful authoritative deletion, using exact IDs
    if (result.deletedTopicIds.length > 0) {
      invalidateTopicsDeletion(result.deletedTopicIds)
    }
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  async purgeExpiredTopics(cutoffTimestamp: string): Promise<PurgeExpiredTopicsResponse> {
    const request: PurgeExpiredTopicsRequest = cloneForWire({ cutoffTimestamp })
    const result = unwrap(await this.api.purgeExpiredTopics(request))
    if (result.deletedTopicIds.length > 0) {
      invalidateTopicsDeletion(result.deletedTopicIds)
    }
    return result
  }

  /**
   * Empty an assistant's trash in ONE atomic Main transaction (LOCK-531).
   * Returns the single aggregate FileCleanupResult of the transaction.
   */
  async emptyTrashTopics(assistantId: string): Promise<EmptyTrashTopicsResponse> {
    const request: EmptyTrashTopicsRequest = cloneForWire({ assistantId })
    const result = unwrap(await this.api.emptyTrashTopics(request))
    if (result.deletedTopicIds.length > 0) {
      invalidateTopicsDeletion(result.deletedTopicIds)
    }
    return result
  }

  async transferTopicOwnership(topicId: string, assistantId: string): Promise<void> {
    if (!this.api.transferTopicOwnership) throw new Error('transferTopicOwnership is unavailable')
    unwrap(await this.api.transferTopicOwnership(cloneForWire({ topicId, assistantId })))
  }

  async resetAssistantTopics(assistantId: string, replacementTopicId: string): Promise<ResetAssistantTopicsResponse> {
    if (!this.api.resetAssistantTopics) throw new Error('resetAssistantTopics is unavailable')
    const result = unwrap(await this.api.resetAssistantTopics(cloneForWire({ assistantId, replacementTopicId })))
    if (result.deletedTopicIds.length > 0) {
      invalidateTopicsDeletion(result.deletedTopicIds)
    }
    return result
  }

  // ============ S6.2c-1: Branch by stable anchor (additive) ============

  async branchMessagesToTopic(
    sourceTopicId: string,
    targetTopicId: string,
    anchorMessageId: string,
    assistantId?: string,
    sourceBranchId?: string | null
  ): Promise<{
    messages: Message[]
    blocks: MessageBlock[]
  }> {
    if (!this.api.branchMessagesToTopic) {
      throw new Error('ChatDb API unavailable: branchMessagesToTopic not exposed')
    }
    const request: BranchMessagesToTopicRequest = cloneForWire({
      sourceTopicId,
      branchId: sourceBranchId ?? null,
      targetTopicId,
      anchorMessageId,
      assistantId
    })
    await prepareOrderingBaseline(targetTopicId)
    const rawResult = await this.api.branchMessagesToTopic(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:branch-messages-to-topic')
    dispatchTopicUpdatedAt(targetTopicId)
    return {
      messages: result.messages as unknown as Message[],
      blocks: result.blocks as unknown as MessageBlock[]
    }
  }

  // ============ Topic-internal branches (local-only, no prefix cloning) ============

  async createBranch(
    topicId: string,
    parentBranchId: string | null | undefined,
    anchorMessageId: string,
    name?: string
  ): Promise<{
    branch: TopicBranchWire
    messages: Message[]
    blocks: MessageBlock[]
    branches: TopicBranchWire[]
  }> {
    if (!this.api.createBranch) {
      throw new Error('ChatDb API unavailable: createBranch not exposed')
    }
    const request: CreateBranchRequest = cloneForWire({
      topicId,
      parentBranchId: parentBranchId ?? null,
      anchorMessageId,
      name
    })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.createBranch(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:create-branch')
    dispatchTopicUpdatedAt(topicId)
    return {
      branch: result.branch,
      messages: result.messages as unknown as Message[],
      blocks: result.blocks as unknown as MessageBlock[],
      branches: result.branches
    }
  }

  // ============ Cross-topic history references (local-only live prefix) ============

  /**
   * Create a new target topic that references a source route through a precise
   * anchor (Reference/Copy = Reference). Atomic in Main (topic + relation);
   * returns the live foreign prefix for projection. The target topic is
   * local-only (its foreign prefix is not representable in sync).
   */
  async createReferencedTopic(
    sourceTopicId: string,
    sourceBranchId: string | null | undefined,
    targetTopicId: string,
    anchorMessageId: string,
    assistantId?: string,
    name?: string
  ): Promise<{
    topicId: string
    reference: TopicReferenceWire
    messages: Message[]
    blocks: MessageBlock[]
  }> {
    if (!this.api.createReferencedTopic) {
      throw new Error('ChatDb API unavailable: createReferencedTopic not exposed')
    }
    const request: CreateReferencedTopicRequest = cloneForWire({
      sourceTopicId,
      branchId: sourceBranchId ?? null,
      targetTopicId,
      anchorMessageId,
      assistantId,
      name
    })
    await prepareOrderingBaseline(targetTopicId)
    const rawResult = await this.api.createReferencedTopic(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:create-referenced-topic')
    dispatchTopicUpdatedAt(targetTopicId)
    return {
      topicId: result.topicId,
      reference: result.reference,
      messages: result.messages as unknown as Message[],
      blocks: result.blocks as unknown as MessageBlock[]
    }
  }

  async listBranches(topicId: string): Promise<ListBranchesResponse> {
    if (!this.api.listBranches) {
      throw new Error('ChatDb API unavailable: listBranches not exposed')
    }
    const request: ListBranchesRequest = cloneForWire({ topicId })
    return unwrap(await this.api.listBranches(request))
  }

  async renameBranch(topicId: string, branchId: string, name: string): Promise<RenameBranchResponse> {
    if (!this.api.renameBranch) {
      throw new Error('ChatDb API unavailable: renameBranch not exposed')
    }
    const request: RenameBranchRequest = cloneForWire({ topicId, branchId, name })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.renameBranch(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:rename-branch')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  async deleteBranch(topicId: string, branchId: string): Promise<DeleteBranchResponse> {
    if (!this.api.deleteBranch) {
      throw new Error('ChatDb API unavailable: deleteBranch not exposed')
    }
    const request: DeleteBranchRequest = cloneForWire({ topicId, branchId })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.deleteBranch(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:delete-branch')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  async moveSelectedTurnsToNewBranch(
    topicId: string,
    sourceBranchId: string | null | undefined,
    selectedGroupIds: string[],
    name?: string,
    expectedSelectedMessageIds?: string[],
    contextAnchorInheritance?: MoveContextAnchorInheritanceInput
  ): Promise<MoveSelectedTurnsToNewBranchResponse> {
    if (!this.api.moveSelectedTurnsToNewBranch) {
      throw new Error('ChatDb API unavailable: moveSelectedTurnsToNewBranch not exposed')
    }
    const request: MoveSelectedTurnsToNewBranchRequest = cloneForWire({
      topicId,
      sourceBranchId: sourceBranchId ?? null,
      selectedGroupIds: [...selectedGroupIds],
      expectedSelectedMessageIds: [...(expectedSelectedMessageIds ?? [])],
      name,
      ...(contextAnchorInheritance
        ? {
            contextAnchorInheritance: {
              sourceAnchorGroupKey: contextAnchorInheritance.sourceAnchorGroupKey ?? null,
              contextCount: contextAnchorInheritance.contextCount ?? null
            }
          }
        : {})
    })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.moveSelectedTurnsToNewBranch(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:move-selected-turns-to-new-branch')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  /**
   * Replay one recorded branch operation in the requested direction.
   *
   * One Main-authoritative transaction; the renderer sends the exact snapshot
   * the original mutation returned and never writes chat data itself.
   */
  async replayBranchOperation(
    topicId: string,
    direction: BranchOperationDirection,
    snapshot: BranchOperationSnapshot
  ): Promise<ReplayBranchOperationResponse> {
    if (!this.api.replayBranchOperation) {
      throw new Error('ChatDb API unavailable: replayBranchOperation not exposed')
    }
    const request: ReplayBranchOperationRequest = cloneForWire({ topicId, direction, snapshot })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.replayBranchOperation(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:replay-branch-operation')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  // ============ S6.2c-2: Insert after stable anchor (additive, Main-authoritative) ============

  /**
   * Insert entries after a stable anchor in ONE Main transaction.
   *
   * Owned anchor: group-tail aware. Inherited branch anchor: durable insert
   * at the START of the owned suffix. Returns the authoritative insert
   * response (canonical wire + stable neighbors + mutability delta).
   * No numeric insertIndex in request; failures are closed with no partial writes.
   * Dispatches updateTopicUpdatedAt exactly once after success.
   */
  async insertMessagesAfterAnchor(
    topicId: string,
    afterMessageId: string,
    entries: MessageBlockEntry[],
    branchId?: string | null
  ): Promise<InsertMessagesAfterAnchorResponse> {
    if (!this.api.insertMessagesAfterAnchor) {
      throw new Error('ChatDb API unavailable: insertMessagesAfterAnchor not exposed')
    }
    const request: InsertMessagesAfterAnchorRequest = cloneForWire({
      topicId,
      branchId: branchId ?? null,
      afterMessageId,
      entries
    })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.insertMessagesAfterAnchor(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:insert-messages-after-anchor')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  // ============ Compound Mutations (Phase 5.1B) ============

  async resetMessagesForResend(
    topicId: string,
    messages: MessageBlockEntry[],
    blockIdsToDelete: string[],
    branchId?: string | null
  ): Promise<ResetMessagesForResendResponse> {
    const request: ResetMessagesForResendRequest = cloneForWire({
      topicId,
      branchId: branchId ?? null,
      messages,
      blockIdsToDelete
    })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.resetMessagesForResend(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:reset-messages-for-resend')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  async resendUserMessages(request: ResendUserMessagesRequest): Promise<SemanticResendResponse> {
    if (!this.api.resendUserMessages) {
      throw new Error('ChatDb API unavailable: resendUserMessages not exposed')
    }
    const wireRequest: ResendUserMessagesRequest = cloneForWire(
      request as unknown as JsonObject
    ) as unknown as ResendUserMessagesRequest
    await prepareOrderingBaseline(wireRequest.topicId)
    const rawResult = await this.api.resendUserMessages(wireRequest)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:resend-user-messages')
    dispatchTopicUpdatedAt(wireRequest.topicId)
    return result
  }

  async regenerateAssistantMessage(request: RegenerateAssistantMessageRequest): Promise<SemanticResendResponse> {
    if (!this.api.regenerateAssistantMessage) {
      throw new Error('ChatDb API unavailable: regenerateAssistantMessage not exposed')
    }
    const wireRequest: RegenerateAssistantMessageRequest = cloneForWire(
      request as unknown as JsonObject
    ) as unknown as RegenerateAssistantMessageRequest
    await prepareOrderingBaseline(wireRequest.topicId)
    const rawResult = await this.api.regenerateAssistantMessage(wireRequest)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:regenerate-assistant-message')
    dispatchTopicUpdatedAt(wireRequest.topicId)
    return result
  }

  async deleteMessagesWithSegments(
    topicId: string,
    messageIds: string[],
    branchId?: string | null
  ): Promise<FileCleanupResult> {
    const request: DeleteMessagesWithSegmentsRequest = cloneForWire({
      topicId,
      branchId: branchId ?? null,
      messageIds
    })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.deleteMessagesWithSegments(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:delete-messages-with-segments')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  async deleteMessagesWithDependents(
    topicId: string,
    messageIds: string[],
    branchId?: string | null
  ): Promise<DeleteMessagesWithDependentsResponse> {
    if (!this.api.deleteMessagesWithDependents) {
      throw new Error('ChatDb API unavailable: semantic delete not exposed')
    }
    const request: DeleteMessagesWithDependentsRequest = cloneForWire({
      topicId,
      branchId: branchId ?? null,
      messageIds
    })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.deleteMessagesWithDependents(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:delete-messages-with-dependents')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  async pasteMessagesToTopic(
    topicId: string,
    entries: MessageBlockEntry[],
    insertIndex?: number,
    branchId?: string | null
  ): Promise<FileCleanupResult> {
    const request: PasteMessagesToTopicRequest = cloneForWire({
      topicId,
      branchId: branchId ?? null,
      entries,
      insertIndex
    })
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.pasteMessagesToTopic(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:paste-messages-to-topic')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  async insertMessageGroups(
    topicId: string,
    groups: InsertMessageGroup[],
    branchId?: string | null,
    boundaryRestores?: InheritanceBoundarySnapshot[]
  ): Promise<InsertMessageGroupsResponse> {
    if (!this.api.insertMessageGroups) {
      throw new Error('ChatDb API unavailable: insertMessageGroups not exposed')
    }
    // Boundary restores travel with the insertion so Main applies messages and
    // the inherited-boundary revert in ONE transaction. Absent/empty keeps the
    // ordinary insertion wire byte-identical.
    const request: InsertMessageGroupsRequest = cloneForWire(
      boundaryRestores && boundaryRestores.length > 0
        ? { topicId, branchId: branchId ?? null, groups, boundaryRestores }
        : { topicId, branchId: branchId ?? null, groups }
    )
    await prepareOrderingBaseline(topicId)
    const rawResult = await this.api.insertMessageGroups(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:insert-message-groups')
    dispatchTopicUpdatedAt(topicId)
    return result
  }

  // ============ Windowed reads (S6.1 R-02/R-03) ============

  async fetchMessagesWindow(request: FetchMessagesWindowRequest): Promise<FetchMessagesWindowResponse> {
    if (!this.api.fetchMessagesWindow) {
      throw new Error('ChatDb API unavailable: window read not exposed')
    }
    const wireRequest = cloneForWire(request as unknown as JsonObject) as unknown as FetchMessagesWindowRequest
    const result = unwrap(await this.api.fetchMessagesWindow(wireRequest))
    const withStructure = result as unknown as Record<string, unknown>
    return {
      messages: result.messages as unknown as Message[],
      blocks: result.blocks as unknown as MessageBlock[],
      window: result.window,
      mutableMessageIds: Array.isArray((result as { mutableMessageIds?: unknown }).mutableMessageIds)
        ? ((result as { mutableMessageIds: string[] }).mutableMessageIds ?? [])
        : [],
      reference: (result as { reference?: HistoryReferenceMeta | null }).reference ?? null,
      ...('structure' in withStructure ? { structure: withStructure['structure'] as never } : {})
    } as unknown as FetchMessagesWindowResponse
  }

  // ============ Answer-group READ (S6.2b R-05, read-only) ============

  /**
   * Fetch the authoritative answer-group for an anchor assistant message.
   *
   * One Main SQLite transaction validates topic/anchor membership and anchor
   * role/askId, then resolves the complete group (sort_order ASC, id ASC).
   * No mutation, no timestamp dispatch, no fallback. Structured failure
   * throws ChatDbResultError; transport rejection propagates unchanged.
   */
  async fetchAnswerGroup(
    topicId: string,
    anchorMessageId: string,
    branchId?: string | null
  ): Promise<FetchAnswerGroupResponse> {
    if (!this.api.fetchAnswerGroup) {
      throw new Error('ChatDb API unavailable: answer-group read not exposed')
    }
    const request: FetchAnswerGroupRequest = cloneForWire({ topicId, branchId: branchId ?? null, anchorMessageId })
    return unwrap(await this.api.fetchAnswerGroup(request))
  }

  // ============ Context closure READ (S6.3 R-06, read-only) ============

  /**
   * Fetch the authoritative context closure for a renderer-owned anchorGroupKey.
   *
   * One Main SQLite transaction validates topic/anchor membership and resolves
   * the anchor turn, then returns the slice from the first message of that
   * turn through newest with complete blocks. Completeness is always
   * 'context-closure'. No mutation, no timestamp dispatch, no fallback.
   * Structured failure throws ChatDbResultError; transport rejection propagates unchanged.
   */
  async fetchContextClosure(request: FetchContextClosureRequest): Promise<FetchContextClosureResponse> {
    if (!this.api.fetchContextClosure) {
      throw new Error('ChatDb API unavailable: context-closure read not exposed')
    }
    const wireRequest = cloneForWire(request as unknown as JsonObject) as unknown as FetchContextClosureRequest
    return unwrap(await this.api.fetchContextClosure(wireRequest))
  }

  // ============ Authority context-closure resolver (establish/reanchor/move/inherit) ============

  /**
   * Resolve the authoritative context anchor in one Main transaction and return
   * the same-snapshot closure. Caller-local only: converts wires minimally and
   * dispatches nothing — the caller persists only `resolvedAnchorGroupKey`
   * with stale guards (removing the key on null). Missing topic/target throws
   * ChatDbResultError (NOT_FOUND); transport rejection propagates unchanged.
   * With `detail: 'anchor'` (every intent) Main returns the metadata-only
   * anchor response with no messages/blocks/closure hydration.
   */
  async resolveContextClosure(request: ResolveContextClosureRequest): Promise<ResolveContextClosureResult> {
    if (!this.api.resolveContextClosure) {
      throw new Error('ChatDb API unavailable: resolve-context-closure not exposed')
    }
    const wireRequest = cloneForWire(request as unknown as JsonObject) as unknown as ResolveContextClosureRequest
    const result = unwrap(await this.api.resolveContextClosure(wireRequest))
    if (request.detail === 'anchor') {
      const anchor = result as unknown as ResolveContextClosureAnchorResponse
      return { resolvedAnchorGroupKey: anchor.resolvedAnchorGroupKey, changed: anchor.changed }
    }
    const closure = result as unknown as ResolveContextClosureResponse
    return {
      messages: closure.messages as unknown as ResolveContextClosureResponse['messages'],
      blocks: closure.blocks as unknown as ResolveContextClosureResponse['blocks'],
      closure: closure.closure,
      resolvedAnchorGroupKey: closure.resolvedAnchorGroupKey,
      changed: closure.changed
    } as unknown as ResolveContextClosureResponse
  }

  // ============ Whole-topic snapshot READ (one-shot exports/knowledge, read-only) ============
  /**
   * Fetch an explicit short-lived whole-topic snapshot for one-shot
   * topic exports / knowledge jobs.
   *
   * One Main SQLite transaction returns the full ordered topic
   * (sort_order ASC, id ASC) with reconstructed block relations and strict
   * whole-topic metadata. Converts wires to domain Message[]/MessageBlock[]
   * and dispatches nothing — the result is caller-local only, never
   * published to Redux. Missing topic throws ChatDbResultError (NOT_FOUND);
   * transport rejection propagates unchanged.
   */
  async fetchWholeTopicSnapshot(
    topicId: string,
    branchId?: string | null,
    projection?: FetchWholeTopicSnapshotRequest['projection']
  ): Promise<{
    messages: Message[]
    blocks: MessageBlock[]
    snapshot: FetchWholeTopicSnapshotResponse['snapshot']
  }> {
    if (!this.api.fetchWholeTopicSnapshot) {
      throw new Error('ChatDb API unavailable: whole-topic snapshot read not exposed')
    }
    const request: FetchWholeTopicSnapshotRequest = cloneForWire(
      projection === undefined
        ? { topicId, branchId: branchId ?? null }
        : { topicId, branchId: branchId ?? null, projection }
    )
    const result = unwrap(await this.api.fetchWholeTopicSnapshot(request))
    return {
      messages: result.messages as unknown as Message[],
      blocks: result.blocks as unknown as MessageBlock[],
      snapshot: result.snapshot
    }
  }

  // ============ Clipboard-groups READ (group-scoped copy/cut, read-only) ============
  /**
   * Fetch the group-scoped clipboard payload for stable group keys.
   *
   * One Main SQLite transaction resolves every requested clipboard group key
   * (same values as UI `selectedGroupIds`) with bounded topicId + id/askId
   * reads in authority order — never a whole-topic snapshot. Returns only
   * the selected groups' complete messages/blocks plus per-group authority
   * positions. Missing topic throws ChatDbResultError (NOT_FOUND); zero
   * resolved groups succeeds with empty arrays (caller publishes nothing).
   * No mutation, no timestamp dispatch, no fallback. Structured failure
   * throws ChatDbResultError; transport rejection propagates unchanged.
   */
  async fetchClipboardGroups(request: FetchClipboardGroupsRequest): Promise<FetchClipboardGroupsResponse> {
    if (!this.api.fetchClipboardGroups) {
      throw new Error('ChatDb API unavailable: clipboard-groups read not exposed')
    }
    const wireRequest = cloneForWire(request as unknown as JsonObject) as unknown as FetchClipboardGroupsRequest
    const result = unwrap(await this.api.fetchClipboardGroups(wireRequest))
    return {
      messages: result.messages as unknown as FetchClipboardGroupsResponse['messages'],
      blocks: result.blocks as unknown as FetchClipboardGroupsResponse['blocks'],
      groups: result.groups,
      clipboard: result.clipboard
    } as unknown as FetchClipboardGroupsResponse
  }

  // ============ Tree-preserving clipboard (opt-in include child branches) ============
  /**
   * Fetch one clipboard closure: the selected root groups of the source
   * active route plus every included child branch subtree's owned rows.
   *
   * One Main SQLite transaction reads complete authority rows (never a
   * loaded window). An unresolvable group key fails closed (a tree payload
   * never silently loses a selected branch). Read-only: no mutation, no
   * timestamp dispatch. Structured failure throws ChatDbResultError.
   */
  async fetchClipboardTree(request: FetchClipboardTreeRequest): Promise<FetchClipboardTreeResponse> {
    if (!this.api.fetchClipboardTree) {
      throw new Error('ChatDb API unavailable: clipboard-tree read not exposed')
    }
    const wireRequest = cloneForWire(request as unknown as JsonObject) as unknown as FetchClipboardTreeRequest
    const result = unwrap(await this.api.fetchClipboardTree(wireRequest))
    return {
      tree: {
        source: result.tree.source,
        roots: result.tree.roots,
        messages: result.tree.messages as unknown as FetchClipboardTreeResponse['tree']['messages'],
        blocks: result.tree.blocks as unknown as FetchClipboardTreeResponse['tree']['blocks'],
        branches: result.tree.branches,
        segments: result.tree.segments
      },
      clipboard: result.clipboard
    } as unknown as FetchClipboardTreeResponse
  }

  /**
   * Paste one clipboard closure into an explicit target route.
   *
   * ONE Main transaction: target insert with independently generated
   * message/block/branch/segment IDs (plus source removal for `cut`). Returns
   * the inserted IDs, file-cleanup facts, and the Main-produced replay
   * snapshot the caller carries for undo/redo.
   */
  async pasteClipboardTree(request: PasteClipboardTreeRequest): Promise<PasteClipboardTreeResponse> {
    if (!this.api.pasteClipboardTree) {
      throw new Error('ChatDb API unavailable: clipboard-tree paste not exposed')
    }
    const wireRequest = cloneForWire(request as unknown as JsonObject) as unknown as PasteClipboardTreeRequest
    const wireCall = await this.api.pasteClipboardTree(wireRequest)
    const treeValue = unwrap(wireCall) as unknown as PasteClipboardTreeResponse
    consumeMutationEffects(wireCall, 'chatdb:paste-clipboard-tree')
    return treeValue
  }

  /**
   * Undo/redo one tree copy/cut from its Main-produced snapshot.
   *
   * One Main transaction covering the target rows and (for cut) the source
   * removal together; a conflicting current state fails closed with zero
   * writes.
   */
  async replayClipboardTree(request: ReplayClipboardTreeRequest): Promise<ReplayClipboardTreeResponse> {
    if (!this.api.replayClipboardTree) {
      throw new Error('ChatDb API unavailable: clipboard-tree replay not exposed')
    }
    const wireRequest = cloneForWire(request as unknown as JsonObject) as unknown as ReplayClipboardTreeRequest
    const wireCall = await this.api.replayClipboardTree(wireRequest)
    const treeValue = unwrap(wireCall) as unknown as ReplayClipboardTreeResponse
    consumeMutationEffects(wireCall, 'chatdb:replay-clipboard-tree')
    return treeValue
  }

  /**
   * Delete the selected owned messages of one route with their child-branch
   * subtrees (same source scope as a tree cut, no insert/clipboard/paste).
   *
   * One Main transaction; a conflicting current state fails closed with zero
   * writes. Convergence (projections, undo entry) is the caller's job —
   * same as the cut path.
   */
  async deleteClipboardTree(request: DeleteClipboardTreeRequest): Promise<DeleteClipboardTreeResponse> {
    if (!this.api.deleteClipboardTree) {
      throw new Error('ChatDb API unavailable: clipboard-tree delete not exposed')
    }
    const wireRequest = cloneForWire(request as unknown as JsonObject) as unknown as DeleteClipboardTreeRequest
    const wireCall = await this.api.deleteClipboardTree(wireRequest)
    const treeValue = unwrap(wireCall) as unknown as DeleteClipboardTreeResponse
    consumeMutationEffects(wireCall, 'chatdb:delete-clipboard-tree')
    return treeValue
  }

  // ============ Standalone topic JSON data exchange (whole-topic export/import) ============
  /**
   * Snapshot ONE ENTIRE logical topic for standalone JSON export.
   *
   * One Main SQLite transaction returns the versioned topic-data payload
   * covering the main route plus ALL branches (never one effective route,
   * never the loaded projection). Caller-local only, dispatches nothing.
   * Missing topic throws ChatDbResultError (NOT_FOUND); transport rejection
   * propagates unchanged.
   */
  async exportTopicData(topicId: string): Promise<TopicDataExportPayload> {
    if (!this.api.exportTopicData) {
      throw new Error('ChatDb API unavailable: topic-data export not exposed')
    }
    const request: ExportTopicDataRequest = cloneForWire({ topicId })
    const result = unwrap(await this.api.exportTopicData(request))
    return result.payload as unknown as TopicDataExportPayload
  }

  /**
   * Create a new topic from a standalone JSON payload under the target
   * assistant. Main allocates fresh IDs (no dedup/merge/overwrite) in one
   * atomic transaction. Dispatches `updateTopicUpdatedAt` exactly once for
   * the new topic after success. Structured failure throws
   * ChatDbResultError; transport rejection propagates unchanged.
   */
  async importTopicData(payload: TopicDataExportPayload, assistantId: string): Promise<ImportTopicDataResponse> {
    if (!this.api.importTopicData) {
      throw new Error('ChatDb API unavailable: topic-data import not exposed')
    }
    const request: ImportTopicDataRequest = cloneForWire({
      payload,
      assistantId
    })
    const rawResult = await this.api.importTopicData(request)
    const result = unwrap(rawResult)
    consumeMutationEffects(rawResult, 'chatdb:import-topic-data')
    dispatchTopicUpdatedAt(result.topic.id)
    return result
  }

  // ============ Bounded naming/activity reads (naming + rate-limit, read-only) ============

  /**
   * Fetch the bounded naming context for a topic.
   *
   * One Main SQLite transaction returns authority naming metadata, the exact
   * message count, the first message (or null), the latest at most 5 messages
   * in authority ASC order, and blocks for those returned messages only.
   * Converts wires to domain Message[]/MessageBlock[] and dispatches nothing.
   * Missing topic throws ChatDbResultError (NOT_FOUND); transport rejection
   * propagates unchanged.
   */
  async fetchTopicNamingContext(
    topicId: string,
    branchId?: string | null
  ): Promise<{
    topic: FetchTopicNamingContextResponse['topic']
    messageCount: number
    firstMessage: Message | null
    latestMessages: Message[]
    blocks: MessageBlock[]
    naming: FetchTopicNamingContextResponse['naming']
  }> {
    if (!this.api.fetchTopicNamingContext) {
      throw new Error('ChatDb API unavailable: naming-context read not exposed')
    }
    const request: FetchTopicNamingContextRequest = cloneForWire({ topicId, branchId: branchId ?? null })
    const result = unwrap(await this.api.fetchTopicNamingContext(request))
    return {
      topic: result.topic,
      messageCount: result.messageCount,
      firstMessage: (result.firstMessage as unknown as Message | null) ?? null,
      latestMessages: result.latestMessages as unknown as Message[],
      blocks: result.blocks as unknown as MessageBlock[],
      naming: result.naming
    }
  }

  /**
   * Fetch the bounded topic activity for rate-limit checks.
   *
   * One Main SQLite transaction returns the exact message count plus the
   * latest message id/timestamp. No messages or blocks cross the wire.
   * Dispatches nothing. Missing topic throws ChatDbResultError (NOT_FOUND);
   * transport rejection propagates unchanged.
   */
  async fetchTopicActivity(topicId: string, branchId?: string | null): Promise<FetchTopicActivityResponse> {
    if (!this.api.fetchTopicActivity) {
      throw new Error('ChatDb API unavailable: topic-activity read not exposed')
    }
    const request: FetchTopicActivityRequest = cloneForWire({ topicId, branchId: branchId ?? null })
    return unwrap(await this.api.fetchTopicActivity(request))
  }

  /**
   * Batched per-topic latest message instant for the topic list ordering.
   *
   * One Main SQLite transaction computes the maximum REAL INSTANT of message
   * `createdAt` across every route of each requested topic (including a
   * reference target's live foreign prefix). No messages or blocks cross the
   * wire, nothing is dispatched, and no persisted timestamp is written.
   * Missing topics are omitted from the response; a transport rejection
   * propagates unchanged so callers keep their current order.
   */
  async fetchTopicMessageTimes(topicIds: string[]): Promise<FetchTopicMessageTimesResponse> {
    if (!this.api.fetchTopicMessageTimes) {
      throw new Error('ChatDb API unavailable: topic message-time read not exposed')
    }
    return unwrap(await this.api.fetchTopicMessageTimes(cloneForWire({ topicIds })))
  }

  // ============ Search (Phase 5.2A, read-only) ============

  /**
   * Search message blocks via the Main-side SQLite search surface.
   *
   * Follows the standard pattern: one named bridge call, ChatDbResult
   * unwrapping, structured failure throws ChatDbResultError, transport
   * rejection propagates unchanged. No retry, no fallback.
   */
  async searchMessages(request: SearchMessagesRequest): Promise<SearchMessagesResponse> {
    const wireRequest: SearchMessagesRequest = cloneForWire(request)
    return unwrap(await this.api.searchMessages(wireRequest))
  }

  // ============ File Operations ============
  // updateFileCount and updateFileCounts are intentionally omitted.
  // They stay in Dexie/FileManager (not routed through ChatDb IPC).

  // ============ Static accessors for testing ============

  /**
   * Expose cloneForWire for testing purposes.
   * Re-exported from the shared utility (LOCK-N5).
   * Not part of the public API.
   */
  static _cloneForWire = cloneForWire
}
