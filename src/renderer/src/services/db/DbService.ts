import db from '@renderer/databases'
import type { Usage } from '@renderer/types'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import type {
  BranchOperationDirection,
  BranchOperationSnapshot,
  DeleteClipboardTreeRequest,
  DeleteClipboardTreeResponse,
  DeleteMessagesWithDependentsResponse,
  DeleteSegmentRequest,
  FetchAnswerGroupResponse,
  FetchClipboardGroupsRequest,
  FetchClipboardGroupsResponse,
  FetchClipboardTreeRequest,
  FetchClipboardTreeResponse,
  FetchContextClosureRequest,
  FetchContextClosureResponse,
  FetchMessagesWindowRequest,
  FetchMessagesWindowResponse,
  FetchTopicActivityResponse,
  FetchTopicMessageTimesResponse,
  FetchTopicNamingContextResponse,
  FetchWholeTopicSnapshotRequest,
  FetchWholeTopicSnapshotResponse,
  ImportTopicDataResponse,
  InheritanceBoundarySnapshot,
  InsertMessageGroup,
  MessageBlockEntry,
  MoveContextAnchorInheritanceInput,
  PasteClipboardTreeRequest,
  PasteClipboardTreeResponse,
  RegenerateAssistantMessageRequest,
  ReorderAnswerGroupResponse,
  ReplaceSegmentMembershipRequest,
  ReplayBranchOperationResponse,
  ReplayClipboardTreeRequest,
  ReplayClipboardTreeResponse,
  ResendUserMessagesRequest,
  ResetMessagesForResendResponse,
  ResolveContextClosureRequest,
  ResolveContextClosureResult,
  SelectAnswerMessageResponse,
  SelectUsefulAnswerResponse,
  SemanticResendResponse,
  SetTurnFoldsResponse,
  StreamWriteDiagnostics,
  TopicDataExportPayload,
  UpdateMessageAndBlocksResponse,
  UpdateMessageUsageSource,
  UpdateSegmentMetadataRequest,
  UpsertSegmentRequest
} from '@shared/chatDb'

import { fileLock } from '../FileLock'
import type { SendDiagnosticsContext } from './sendTimingDiagnostics'
import { SqliteMessageDataSource } from './SqliteMessageDataSource'
import type {
  BlockWriteMirrorOptions,
  BlockWriteRouteContext,
  MessageDataSource,
  MessageWriteOptions,
  UpdateAckPersistedHook
} from './types'

interface FileCountSource {
  updateFileCount(fileId: string, delta: number, deleteIfZero?: boolean): Promise<void>
  updateFileCounts(files: Array<{ id: string; delta: number; deleteIfZero?: boolean }>): Promise<void>
}

/**
 * LOCK-001: fileCountSource routes every read-modify-write through fileLock
 * so that concurrent delete/orphan/add operations on the same file ID are
 * serialized. updateFileCounts delegates per-ID safely.
 */
const fileCountSource: FileCountSource = {
  async updateFileCount(fileId, delta, deleteIfZero = false) {
    await fileLock.run(fileId, async () => {
      await db.transaction('rw', db.files, async () => {
        const file = await db.files.get(fileId)
        if (!file) return
        const count = Math.max(0, file.count + delta)
        if (deleteIfZero && count === 0) await db.files.delete(fileId)
        else await db.files.update(fileId, { count })
      })
    })
  },
  async updateFileCounts(files) {
    for (const file of files) await this.updateFileCount(file.id, file.delta, file.deleteIfZero)
  }
}

class DbService implements MessageDataSource {
  private static instance: DbService
  private _ordinarySource: SqliteMessageDataSource | null = null
  private get ordinarySource(): SqliteMessageDataSource {
    if (!this._ordinarySource) this._ordinarySource = new SqliteMessageDataSource()
    return this._ordinarySource
  }

  static getInstance(): DbService {
    if (!DbService.instance) DbService.instance = new DbService()
    return DbService.instance
  }

  fetchMessages(topicId: string, forceReload?: boolean, branchId?: string | null) {
    return this.ordinarySource.fetchMessages(topicId, forceReload, branchId)
  }
  fetchMessagesWindow(request: FetchMessagesWindowRequest): Promise<FetchMessagesWindowResponse> {
    if (!this.ordinarySource.fetchMessagesWindow) throw new Error('fetchMessagesWindow unavailable')
    return this.ordinarySource.fetchMessagesWindow(request)
  }
  fetchAnswerGroup(
    topicId: string,
    anchorMessageId: string,
    branchId?: string | null
  ): Promise<FetchAnswerGroupResponse> {
    if (!this.ordinarySource.fetchAnswerGroup) throw new Error('fetchAnswerGroup unavailable')
    return this.ordinarySource.fetchAnswerGroup(topicId, anchorMessageId, branchId)
  }
  fetchContextClosure(request: FetchContextClosureRequest): Promise<FetchContextClosureResponse> {
    if (!this.ordinarySource.fetchContextClosure) throw new Error('fetchContextClosure unavailable')
    return this.ordinarySource.fetchContextClosure(request)
  }
  resolveContextClosure(request: ResolveContextClosureRequest): Promise<ResolveContextClosureResult> {
    if (!this.ordinarySource.resolveContextClosure) throw new Error('resolveContextClosure unavailable')
    return this.ordinarySource.resolveContextClosure(request)
  }
  /**
   * Explicit short-lived whole-route snapshot. `projection` is a typed
   * pass-through to the same Main read: absent/'full' returns complete rows,
   * 'conversation-navigation' returns the narrowed navigation payload (same
   * whole-topic completeness). Caller-local only; nothing is dispatched.
   */
  fetchWholeTopicSnapshot(
    topicId: string,
    branchId?: string | null,
    projection?: FetchWholeTopicSnapshotRequest['projection']
  ): Promise<{
    messages: Message[]
    blocks: MessageBlock[]
    snapshot: FetchWholeTopicSnapshotResponse['snapshot']
  }> {
    if (!this.ordinarySource.fetchWholeTopicSnapshot) throw new Error('fetchWholeTopicSnapshot unavailable')
    return this.ordinarySource.fetchWholeTopicSnapshot(topicId, branchId, projection)
  }
  fetchClipboardGroups(request: FetchClipboardGroupsRequest): Promise<FetchClipboardGroupsResponse> {
    if (!this.ordinarySource.fetchClipboardGroups) throw new Error('fetchClipboardGroups unavailable')
    return this.ordinarySource.fetchClipboardGroups(request)
  }
  fetchClipboardTree(request: FetchClipboardTreeRequest): Promise<FetchClipboardTreeResponse> {
    if (!this.ordinarySource.fetchClipboardTree) throw new Error('fetchClipboardTree unavailable')
    return this.ordinarySource.fetchClipboardTree(request)
  }
  pasteClipboardTree(request: PasteClipboardTreeRequest): Promise<PasteClipboardTreeResponse> {
    if (!this.ordinarySource.pasteClipboardTree) throw new Error('pasteClipboardTree unavailable')
    return this.ordinarySource.pasteClipboardTree(request)
  }
  replayClipboardTree(request: ReplayClipboardTreeRequest): Promise<ReplayClipboardTreeResponse> {
    if (!this.ordinarySource.replayClipboardTree) throw new Error('replayClipboardTree unavailable')
    return this.ordinarySource.replayClipboardTree(request)
  }
  deleteClipboardTree(request: DeleteClipboardTreeRequest): Promise<DeleteClipboardTreeResponse> {
    if (!this.ordinarySource.deleteClipboardTree) throw new Error('deleteClipboardTree unavailable')
    return this.ordinarySource.deleteClipboardTree(request)
  }
  fetchTopicNamingContext(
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
    if (!this.ordinarySource.fetchTopicNamingContext) throw new Error('fetchTopicNamingContext unavailable')
    return this.ordinarySource.fetchTopicNamingContext(topicId, branchId)
  }
  fetchTopicActivity(topicId: string, branchId?: string | null): Promise<FetchTopicActivityResponse> {
    if (!this.ordinarySource.fetchTopicActivity) throw new Error('fetchTopicActivity unavailable')
    return this.ordinarySource.fetchTopicActivity(topicId, branchId)
  }
  fetchTopicMessageTimes(topicIds: string[]): Promise<FetchTopicMessageTimesResponse> {
    if (!this.ordinarySource.fetchTopicMessageTimes) throw new Error('fetchTopicMessageTimes unavailable')
    return this.ordinarySource.fetchTopicMessageTimes(topicIds)
  }
  exportTopicData(topicId: string): Promise<TopicDataExportPayload> {
    if (!this.ordinarySource.exportTopicData) throw new Error('exportTopicData unavailable')
    return this.ordinarySource.exportTopicData(topicId)
  }
  importTopicData(payload: TopicDataExportPayload, assistantId: string): Promise<ImportTopicDataResponse> {
    if (!this.ordinarySource.importTopicData) throw new Error('importTopicData unavailable')
    return this.ordinarySource.importTopicData(payload, assistantId)
  }
  getRawTopic(topicId: string) {
    return this.ordinarySource.getRawTopic(topicId)
  }
  appendMessage(
    topicId: string,
    message: Message,
    blocks: MessageBlock[],
    insertIndex?: number,
    sendContext?: SendDiagnosticsContext,
    resendAttemptId?: string,
    branchId?: string | null,
    options?: MessageWriteOptions
  ) {
    return this.ordinarySource.appendMessage(
      topicId,
      message,
      blocks,
      insertIndex,
      sendContext,
      resendAttemptId,
      branchId,
      options
    )
  }
  updateMessage(
    topicId: string,
    messageId: string,
    updates: Partial<Message>,
    resendAttemptId?: string,
    branchId?: string | null,
    options?: MessageWriteOptions
  ) {
    return this.ordinarySource.updateMessage(topicId, messageId, updates, resendAttemptId, branchId, options)
  }
  /**
   * Conditional usage-only write (optional prompt-token estimate). Delegates to
   * the ordinary SQLite source; Main decides inside one transaction whether the
   * estimate still describes the prompt and returns the outcome.
   */
  updateMessageUsageIfUnchanged(
    topicId: string,
    messageId: string,
    usage: Usage,
    source: UpdateMessageUsageSource,
    branchId?: string | null
  ) {
    return this.ordinarySource.updateMessageUsageIfUnchanged(topicId, messageId, usage, source, branchId)
  }
  updateMessageAndBlocks(
    topicId: string,
    updates: Partial<Message> & Pick<Message, 'id'>,
    blocks: MessageBlock[],
    blockIdsToDelete: string[] = [],
    resendAttemptId?: string,
    branchId?: string | null,
    onAckPersisted?: UpdateAckPersistedHook,
    options?: MessageWriteOptions
  ): Promise<UpdateMessageAndBlocksResponse> {
    return this.ordinarySource.updateMessageAndBlocks(
      topicId,
      updates,
      blocks,
      blockIdsToDelete,
      resendAttemptId,
      branchId,
      onAckPersisted,
      options
    )
  }
  selectAnswerMessage(
    topicId: string,
    selectedMessageId: string,
    branchId?: string | null
  ): Promise<SelectAnswerMessageResponse> {
    return this.ordinarySource.selectAnswerMessage(topicId, selectedMessageId, branchId)
  }
  selectUsefulAnswer(
    topicId: string,
    messageId: string,
    branchId?: string | null
  ): Promise<SelectUsefulAnswerResponse> {
    return this.ordinarySource.selectUsefulAnswer(topicId, messageId, branchId)
  }
  deleteMessagesWithDependents(
    topicId: string,
    messageIds: string[],
    branchId?: string | null
  ): Promise<DeleteMessagesWithDependentsResponse> {
    if (!this.ordinarySource.deleteMessagesWithDependents) throw new Error('deleteMessagesWithDependents unavailable')
    return this.ordinarySource.deleteMessagesWithDependents(topicId, messageIds, branchId)
  }
  deleteMessage(topicId: string, messageId: string, branchId?: string | null) {
    return this.ordinarySource.deleteMessage(topicId, messageId, branchId)
  }
  deleteMessages(topicId: string, messageIds: string[], branchId?: string | null) {
    return this.ordinarySource.deleteMessages(topicId, messageIds, branchId)
  }
  pasteMessagesToTopic(topicId: string, entries: MessageBlockEntry[], insertIndex?: number, branchId?: string | null) {
    return this.ordinarySource.pasteMessagesToTopic(topicId, entries, insertIndex, branchId)
  }
  topicExists(topicId: string) {
    return this.ordinarySource.topicExists(topicId)
  }
  ensureTopic(topicId: string, assistantId?: string, name?: string | null, isAutoNamingEligible?: boolean) {
    return this.ordinarySource.ensureTopic(topicId, assistantId, name, isAutoNamingEligible)
  }

  updateBlocks(
    blocks: MessageBlock[],
    streamDiag?: StreamWriteDiagnostics,
    resendAttemptId?: string,
    route?: BlockWriteRouteContext,
    mirror?: BlockWriteMirrorOptions
  ): Promise<void> {
    return this.ordinarySource.updateBlocks(blocks, streamDiag, resendAttemptId, route, mirror)
  }

  updateSingleBlock(
    blockId: string,
    updates: Partial<MessageBlock>,
    streamDiag?: StreamWriteDiagnostics,
    resendAttemptId?: string,
    route?: BlockWriteRouteContext,
    mirror?: BlockWriteMirrorOptions
  ) {
    return this.ordinarySource.updateSingleBlock(blockId, updates, streamDiag, resendAttemptId, route, mirror)
  }
  bulkAddBlocks(blocks: MessageBlock[], resendAttemptId?: string, route?: BlockWriteRouteContext) {
    return this.ordinarySource.bulkAddBlocks(blocks, resendAttemptId, route)
  }
  deleteBlocks(blockIds: string[], route?: BlockWriteRouteContext) {
    return this.ordinarySource.deleteBlocks(blockIds, route)
  }
  updateTopicMetadata(
    topicId: string,
    name?: string | null,
    pinned?: boolean | null,
    prompt?: string | null,
    isAutoNamingEligible?: boolean | null,
    expected?: { expectedName?: string | null; expectedIsAutoNamingEligible?: boolean | null }
  ) {
    return this.ordinarySource.updateTopicMetadata(topicId, name, pinned, prompt, isAutoNamingEligible, expected)
  }
  softDeleteTopic(topicId: string, name?: string | null) {
    return this.ordinarySource.softDeleteTopic(topicId, name)
  }
  restoreTopic(topicId: string) {
    return this.ordinarySource.restoreTopic(topicId)
  }
  listTrashTopics(assistantId?: string, limit?: number, cursor?: string) {
    return this.ordinarySource.listTrashTopics(assistantId, limit, cursor)
  }
  hardDeleteTopic(topicId: string) {
    return this.ordinarySource.hardDeleteTopic(topicId)
  }
  transferTopicOwnership(topicId: string, assistantId: string) {
    return this.ordinarySource.transferTopicOwnership(topicId, assistantId)
  }
  resetAssistantTopics(assistantId: string, replacementTopicId: string) {
    return this.ordinarySource.resetAssistantTopics(assistantId, replacementTopicId)
  }
  /**
   * See `SqliteMessageDataSource.listSegments`: omitted `branchId` reads the
   * unqualified topic-wide authority catalog; `null`/branch id reads the same
   * catalog with a Main-computed route-qualification block per group. Route
   * blocks never enter the catalog slice — qualified reads stay caller-local.
   */
  listSegments(topicId: string, branchId?: string | null) {
    return this.ordinarySource.listSegments(topicId, branchId)
  }
  upsertSegment(request: UpsertSegmentRequest) {
    return this.ordinarySource.upsertSegment(request)
  }
  deleteSegment(request: DeleteSegmentRequest) {
    return this.ordinarySource.deleteSegment(request)
  }
  replaceSegmentMembership(request: ReplaceSegmentMembershipRequest) {
    return this.ordinarySource.replaceSegmentMembership(request)
  }
  reorderMessages(topicId: string, messageIds: string[], branchId?: string | null) {
    return this.ordinarySource.reorderMessages(topicId, messageIds, branchId)
  }
  reorderAnswerGroup(
    topicId: string,
    anchorMessageId: string,
    orderedMessageIds: string[],
    branchId?: string | null
  ): Promise<ReorderAnswerGroupResponse> {
    return this.ordinarySource.reorderAnswerGroup(topicId, anchorMessageId, orderedMessageIds, branchId)
  }
  setTurnFolds(
    topicId: string,
    selectedGroupIds: string[],
    folded: boolean,
    branchId?: string | null
  ): Promise<SetTurnFoldsResponse> {
    return this.ordinarySource.setTurnFolds(topicId, selectedGroupIds, folded, branchId)
  }
  listBlocksByFile(fileId: string) {
    return this.ordinarySource.listBlocksByFile(fileId)
  }
  listFileRefsByFile(fileId: string) {
    return this.ordinarySource.listFileRefsByFile(fileId)
  }
  countFileRefsByFile(fileId: string) {
    return this.ordinarySource.countFileRefsByFile(fileId)
  }
  updateSegmentMetadata(request: UpdateSegmentMetadataRequest) {
    return this.ordinarySource.updateSegmentMetadata(request)
  }
  branchMessagesToTopic(
    sourceTopicId: string,
    targetTopicId: string,
    anchorMessageId: string,
    assistantId?: string,
    sourceBranchId?: string | null
  ) {
    if (!this.ordinarySource.branchMessagesToTopic) throw new Error('branchMessagesToTopic unavailable')
    return this.ordinarySource.branchMessagesToTopic(
      sourceTopicId,
      targetTopicId,
      anchorMessageId,
      assistantId,
      sourceBranchId
    )
  }
  createBranch(topicId: string, parentBranchId: string | null | undefined, anchorMessageId: string, name?: string) {
    if (!this.ordinarySource.createBranch) throw new Error('createBranch unavailable')
    return this.ordinarySource.createBranch(topicId, parentBranchId, anchorMessageId, name)
  }
  createReferencedTopic(
    sourceTopicId: string,
    sourceBranchId: string | null | undefined,
    targetTopicId: string,
    anchorMessageId: string,
    assistantId?: string,
    name?: string
  ) {
    if (!this.ordinarySource.createReferencedTopic) throw new Error('createReferencedTopic unavailable')
    return this.ordinarySource.createReferencedTopic(
      sourceTopicId,
      sourceBranchId,
      targetTopicId,
      anchorMessageId,
      assistantId,
      name
    )
  }
  listBranches(topicId: string) {
    if (!this.ordinarySource.listBranches) throw new Error('listBranches unavailable')
    return this.ordinarySource.listBranches(topicId)
  }
  renameBranch(topicId: string, branchId: string, name: string) {
    if (!this.ordinarySource.renameBranch) throw new Error('renameBranch unavailable')
    return this.ordinarySource.renameBranch(topicId, branchId, name)
  }
  deleteBranch(topicId: string, branchId: string) {
    if (!this.ordinarySource.deleteBranch) throw new Error('deleteBranch unavailable')
    return this.ordinarySource.deleteBranch(topicId, branchId)
  }
  moveSelectedTurnsToNewBranch(
    topicId: string,
    sourceBranchId: string | null | undefined,
    selectedGroupIds: string[],
    name?: string,
    expectedSelectedMessageIds?: string[],
    contextAnchorInheritance?: MoveContextAnchorInheritanceInput
  ) {
    if (!this.ordinarySource.moveSelectedTurnsToNewBranch) throw new Error('moveSelectedTurnsToNewBranch unavailable')
    return this.ordinarySource.moveSelectedTurnsToNewBranch(
      topicId,
      sourceBranchId,
      selectedGroupIds,
      name,
      expectedSelectedMessageIds,
      contextAnchorInheritance
    )
  }
  replayBranchOperation(
    topicId: string,
    direction: BranchOperationDirection,
    snapshot: BranchOperationSnapshot
  ): Promise<ReplayBranchOperationResponse> {
    if (!this.ordinarySource.replayBranchOperation) throw new Error('replayBranchOperation unavailable')
    return this.ordinarySource.replayBranchOperation(topicId, direction, snapshot)
  }
  insertMessagesAfterAnchor(
    topicId: string,
    afterMessageId: string,
    entries: MessageBlockEntry[],
    branchId?: string | null
  ) {
    if (!this.ordinarySource.insertMessagesAfterAnchor) throw new Error('insertMessagesAfterAnchor unavailable')
    return this.ordinarySource.insertMessagesAfterAnchor(topicId, afterMessageId, entries, branchId)
  }
  insertMessageGroups(
    topicId: string,
    groups: InsertMessageGroup[],
    branchId?: string | null,
    boundaryRestores?: InheritanceBoundarySnapshot[]
  ) {
    if (!this.ordinarySource.insertMessageGroups) throw new Error('insertMessageGroups unavailable')
    return this.ordinarySource.insertMessageGroups(topicId, groups, branchId, boundaryRestores)
  }

  resetMessagesForResend(
    topicId: string,
    messages: Array<{ message: any; blocks: any[] }>,
    blockIdsToDelete: string[],
    branchId?: string | null
  ): Promise<ResetMessagesForResendResponse> {
    return this.ordinarySource.resetMessagesForResend(topicId, messages, blockIdsToDelete, branchId)
  }
  resendUserMessages(request: ResendUserMessagesRequest): Promise<SemanticResendResponse> {
    if (!this.ordinarySource.resendUserMessages) throw new Error('resendUserMessages unavailable')
    return this.ordinarySource.resendUserMessages(request)
  }
  regenerateAssistantMessage(request: RegenerateAssistantMessageRequest): Promise<SemanticResendResponse> {
    if (!this.ordinarySource.regenerateAssistantMessage) throw new Error('regenerateAssistantMessage unavailable')
    return this.ordinarySource.regenerateAssistantMessage(request)
  }
  deleteMessagesWithSegments(topicId: string, messageIds: string[], branchId?: string | null) {
    return this.ordinarySource.deleteMessagesWithSegments(topicId, messageIds, branchId)
  }
  updateFileCount(fileId: string, delta: number, deleteIfZero = false) {
    return fileCountSource.updateFileCount(fileId, delta, deleteIfZero)
  }
  updateFileCounts(files: Array<{ id: string; delta: number; deleteIfZero?: boolean }>) {
    return fileCountSource.updateFileCounts(files)
  }
}

export const dbService = DbService.getInstance()
export { DbService }
