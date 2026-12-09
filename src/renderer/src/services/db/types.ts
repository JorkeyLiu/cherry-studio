import type { Message, MessageBlock } from '@renderer/types/newMessage'
import type {
  AppendMessageResponse,
  BranchOperationDirection,
  BranchOperationSnapshot,
  DeleteBranchResponse,
  DeleteMessagesWithDependentsResponse,
  FetchAnswerGroupResponse,
  FetchClipboardGroupsRequest,
  FetchClipboardGroupsResponse,
  FetchContextClosureRequest,
  FetchContextClosureResponse,
  FetchMessagesWindowRequest,
  FetchMessagesWindowResponse,
  FetchTopicActivityResponse,
  FetchTopicMessageTimesResponse,
  FetchTopicNamingContextResponse,
  FetchWholeTopicSnapshotRequest,
  FetchWholeTopicSnapshotResponse,
  FileCleanupResult,
  ImportTopicDataResponse,
  InheritanceBoundarySnapshot,
  InsertMessageGroup,
  InsertMessageGroupsResponse,
  InsertMessagesAfterAnchorResponse,
  ListBranchesResponse,
  MessageBlockEntry,
  MoveContextAnchorInheritanceInput,
  MoveSelectedTurnsToNewBranchResponse,
  RegenerateAssistantMessageRequest,
  RenameBranchResponse,
  ReorderAnswerGroupResponse,
  ReplayBranchOperationResponse,
  ResendUserMessagesRequest,
  ResolveContextClosureRequest,
  ResolveContextClosureResult,
  SelectAnswerMessageResponse,
  SelectUsefulAnswerResponse,
  SemanticResendResponse,
  SetTurnFoldsResponse,
  StreamWriteDiagnostics,
  TopicBranchWire,
  TopicDataExportPayload,
  TopicReferenceWire,
  UpdateMessageAndBlocksResponse
} from '@shared/chatDb'

import type { SendDiagnosticsContext } from './sendTimingDiagnostics'

export type { TopicBranchWire, TopicReferenceWire }

/**
 * Route owner for branch-aware reads/writes: null/undefined = main route,
 * non-null = that branch's effective route within the same logical topic.
 * Switching branches never changes the active topic.
 */
export type BranchRoute = string | null | undefined

/**
 * Renderer-local trusted content-mirror marker for intermediate streaming writes.
 *
 * Only the trusted `StreamWriteScheduler` intermediate (non-terminal) path may
 * set `contentMirror: true`; the data source forwards it on the wire, where Main
 * persists normally but publishes no effects. Ordinary writes, stream wrappers,
 * and terminal checkpoints never set it. Trailing optional parameter, so all
 * existing positional call sites stay source-compatible.
 */
export interface BlockWriteMirrorOptions {
  contentMirror?: true
}

/**
 * Optional addressed route context for block-only writes. When supplied, Main
 * enforces each block's parent ownership against this route so a cross-topic
 * foreign-prefix row (a history-reference prefix) cannot be written through a
 * target topic. Absent = the route is resolved from the block's committed
 * parent row (canonical source stream).
 */
export interface BlockWriteRouteContext {
  topicId: string
  /** Route owner: null/undefined = main route, else that branch. */
  branchId?: BranchRoute
}

/**
 * Synchronous post-persist / pre-invalidation hook for
 * `updateMessageAndBlocks`.
 *
 * Invoked exactly once, only after Main acknowledged the transaction (the ack
 * already unwrapped to success) and immediately BEFORE the data source
 * consumes the ack's authority context-invalidation effect. The ordinary
 * terminal execution uses it to record its terminal-persisted token, so every
 * accepted closure read witness is initiated after that token.
 *
 * It runs synchronously on the calling renderer thread and is never serialized
 * into the IPC request. A throw still leaves the ack consumed conservatively
 * (a successful persistence is neither reported as a failure nor silently
 * ignored) and then propagates to the caller.
 */
export type UpdateAckPersistedHook = (ack: UpdateMessageAndBlocksResponse) => void

/**
 * Message exchange data structure for persisting user-assistant conversations
 */
export interface MessageExchange {
  user?: {
    message: Message
    blocks: MessageBlock[]
  }
  assistant?: {
    message: Message
    blocks: MessageBlock[]
  }
}

/**
 * Per-write activity-clock control for message write operations.
 *
 * `touchActivity` gates ONLY the `updateTopicUpdatedAt` dispatch that marks
 * the topic as user-active. It defaults to true: ordinary user-visible changes
 * (send handover writes, edits, deletions, selections) always bump the
 * clock. Execution-internal writes (send-path stub appends covered by the
 * handover touch, streaming intermediate/final writes) pass false so one
 * user intent produces exactly one clock value. It never suppresses the
 * runtime topic-ordering note: successful append/updateMessage/
 * updateMessageAndBlocks always report the write via `noteTopicMessageWrite`.
 */
export interface MessageWriteOptions {
  touchActivity?: boolean
}

/**
 * Unified interface for message data operations
 * Implementations can be backed by Dexie, IPC, or other storage mechanisms
 */
export interface MessageDataSource {
  // ============ Read Operations ============
  /**
   * Fetch all messages and blocks for one route (topic + branch).
   * `branchId` null/undefined = main route.
   */
  fetchMessages(
    topicId: string,
    forceReload?: boolean,
    branchId?: BranchRoute
  ): Promise<{
    messages: Message[]
    blocks: MessageBlock[]
  }>

  /**
   * Get raw topic data (just id and messages)
   */
  getRawTopic(topicId: string): Promise<{ id: string; messages: Message[] } | undefined>

  // ============ Write Operations ============
  /**
   * Append a single message with its blocks to one route.
   *
   * Returns the Main-issued typed creation acknowledgment (normalized
   * addressed route, authoritative row identity, created/capability delta).
   * Structured failure throws ChatDbResultError; transport rejection
   * propagates unchanged.
   *
   * `sendContext` is optional diagnostic-only correlation metadata (LOCK-004):
   * when supplied by the ordinary send path, the append consumes the next
   * ordinal from that send's own context. It never affects persistence.
   */
  appendMessage(
    topicId: string,
    message: Message,
    blocks: MessageBlock[],
    insertIndex?: number,
    sendContext?: SendDiagnosticsContext,
    resendAttemptId?: string,
    branchId?: BranchRoute,
    options?: MessageWriteOptions
  ): Promise<AppendMessageResponse>

  /**
   * Update an existing message in one route
  updateMessage(
    topicId: string,
    messageId: string,
    updates: Partial<Message>,
    resendAttemptId?: string,
    branchId?: BranchRoute,
    options?: MessageWriteOptions
  ): Promise<void>

  /**
   * Update existing message and its blocks in one route.
   * Returns the UpdateMessageAndBlocksResponse: the aggregate
   * FileCleanupResult for post-commit consumption by the caller plus the
   * required authority context-invalidation effect.
   *
   * Ack ownership: the data source consumes the context-invalidation effect
   * exactly once on success and invalidates nothing on failure, so an ordinary
   * caller never restates the rule. `onAckPersisted` is the only seam for a
   * caller that must react to the committed write BEFORE the effect is
   * consumed (the ordinary terminal execution records its terminal-persisted
   * token there).
   */
  updateMessageAndBlocks(
    topicId: string,
    messageUpdates: Partial<Message> & Pick<Message, 'id'>,
    blocksToUpdate: MessageBlock[],
    blockIdsToDelete?: string[],
    resendAttemptId?: string,
    branchId?: BranchRoute,
    onAckPersisted?: UpdateAckPersistedHook,
    options?: MessageWriteOptions
  ): Promise<UpdateMessageAndBlocksResponse>

  /**
   * Cross-process authority answer selection in one route.
   *
   * The renderer supplies ONLY the selected message ID; Main resolves the
   * complete answer group in the same SQLite transaction and persists
   * `foldSelected` atomically. Returns the authoritative group for a
   * loaded-projection intersection commit. Dispatches `updateTopicUpdatedAt`
   * exactly once after success (the thunk must NOT dispatch it again).
   */
  selectAnswerMessage(
    topicId: string,
    selectedMessageId: string,
    branchId?: BranchRoute
  ): Promise<SelectAnswerMessageResponse>

  /**
   * BRANCH-12: group-level atomic `useful` selection in one route.
   *
   * The renderer supplies ONLY the toggled message ID; Main resolves the
   * complete answer group (including window-outside members) in the same
   * SQLite transaction and persists exactly one `useful=true` (or a full
   * clear when the target is already useful) atomically. Returns the
   * authoritative group for a loaded-projection intersection commit.
   * Dispatches `updateTopicUpdatedAt` exactly once after success (the thunk
   * must NOT dispatch it again).
   */
  selectUsefulAnswer(topicId: string, messageId: string, branchId?: BranchRoute): Promise<SelectUsefulAnswerResponse>

  /**
   * Answer-group authority reorder in one route (additive semantic command).
   *
   * The renderer supplies ONLY the stable anchor + desired group order; Main
   * resolves the full group and persists the authority slots permutation
   * atomically. Returns the authoritative group order for a
   * loaded-projection intersection commit. Dispatches `updateTopicUpdatedAt`
   * exactly once after success (the thunk must NOT dispatch it again).
   */
  reorderAnswerGroup(
    topicId: string,
    anchorMessageId: string,
    orderedMessageIds: string[],
    branchId?: BranchRoute
  ): Promise<ReorderAnswerGroupResponse>

  /**
   * Turn-level atomic fold/unfold in one route.
   *
   * The renderer supplies ONLY stable turn (group) ids — never an enumeration
   * of the rows it happens to have loaded. Main resolves each selected turn's
   * complete membership (window-outside members included), verifies the whole
   * selection against the route and its fork boundary, and persists the fold
   * flags atomically. Returns the resolved turns (with their full membership)
   * for a loaded-projection intersection commit, so the renderer never has to
   * reconstruct a turn. Dispatches `updateTopicUpdatedAt` exactly once after
   * success.
   */
  setTurnFolds(
    topicId: string,
    selectedGroupIds: string[],
    folded: boolean,
    branchId?: BranchRoute
  ): Promise<SetTurnFoldsResponse>

  /**
   * Semantic plural deletion with Main-resolved dependents in one route.
   *
   * The renderer supplies ONLY stable root IDs; Main expands user dependents
   * (user + same-askId assistants, or single non-user), deletes in one
   * transaction, and returns the exact expanded deletion set plus block IDs,
   * pre/post user group keys, the post-delete segment catalog, and the full
   * authority undo snapshot (restore groups + affected segment snapshots).
   * Dispatches `updateTopicUpdatedAt` exactly once after success.
   */
  deleteMessagesWithDependents(
    topicId: string,
    messageIds: string[],
    branchId?: BranchRoute
  ): Promise<DeleteMessagesWithDependentsResponse>

  /**
   * Semantic resend by stable user ID (Main-resolved full group).
   *
   * Renderer supplies only stable IDs + assistant/model snapshots; Main
   * resolves the full answer group in one transaction and returns the
   * authority user snapshot, post-write execution entries, removed block IDs,
   * created IDs, cleanup facts, and 1:1 attempt mapping. Dispatches
   * `updateTopicUpdatedAt` exactly once after success.
   */
  resendUserMessages?(request: ResendUserMessagesRequest): Promise<SemanticResendResponse>

  /**
   * Semantic regenerate by stable assistant ID (Main-resolved single reset).
   * Same response shape as resend; exactly one execution entry.
   */
  regenerateAssistantMessage?(request: RegenerateAssistantMessageRequest): Promise<SemanticResendResponse>

  /**
   * Delete a single message and its blocks in one route
   */
  deleteMessage(topicId: string, messageId: string, branchId?: BranchRoute): Promise<void>

  /**
   * Delete multiple messages and their blocks in one route
   */
  deleteMessages(topicId: string, messageIds: string[], branchId?: BranchRoute): Promise<void>

  /**
   * Atomically insert an ordered batch of message+block entries at a
   * position in one Main SQLite transaction (PERF-100 batch paste).
   *
   * Entries are inserted at `insertIndex` (zero-based; absent = append at
   * end) in array order within the addressed route owner's rows. Existing
   * messages keep their position and only receive a metadata patch. Returns
   * the aggregate FileCleanupResult.
   */
  pasteMessagesToTopic(
    topicId: string,
    entries: MessageBlockEntry[],
    insertIndex?: number,
    branchId?: BranchRoute
  ): Promise<FileCleanupResult>

  // ============ Block Operations ============
  /**
   * Update multiple blocks
   *
   * `streamDiag` is optional measurement-only correlation metadata
   * (PERF-STREAM-ATTR-001); never affects persistence.
   */
  updateBlocks(
    blocks: MessageBlock[],
    streamDiag?: StreamWriteDiagnostics,
    resendAttemptId?: string,
    route?: BlockWriteRouteContext,
    mirror?: BlockWriteMirrorOptions
  ): Promise<void>

  /**
   * Update single block
   *
   * `streamDiag` is optional measurement-only correlation metadata
   * (PERF-STREAM-ATTR-001); never affects persistence.
   */
  updateSingleBlock?(
    blockId: string,
    updates: Partial<MessageBlock>,
    streamDiag?: StreamWriteDiagnostics,
    resendAttemptId?: string,
    route?: BlockWriteRouteContext,
    mirror?: BlockWriteMirrorOptions
  ): Promise<void>

  /**
   * Bulk add blocks (for cloning operations)
   */
  bulkAddBlocks?(blocks: MessageBlock[], resendAttemptId?: string, route?: BlockWriteRouteContext): Promise<void>

  /**
   * Delete multiple blocks
   */
  deleteBlocks(blockIds: string[], route?: BlockWriteRouteContext): Promise<FileCleanupResult>

  // ============ Branch by stable anchor (S6.2c-1) ============
  /**
   * Branch messages up to an anchor (inclusive) from source to target atomically in Main.
   * Validates source exists and anchor belongs to source; ensures target; clones prefix with fresh IDs,
   * remapping askId exactly as renderer branch behavior. Returns actual cloned wire for projection.
   * Missing/cross-topic anchor fails with no partial target writes.
   */
  branchMessagesToTopic?(
    sourceTopicId: string,
    targetTopicId: string,
    anchorMessageId: string,
    assistantId?: string
  ): Promise<{ messages: Message[]; blocks: MessageBlock[] }>

  // ============ Topic-internal branches (local-only, no prefix cloning) ============
  /**
   * Create one internal branch node inside a logical topic from a parent
   * route anchor. The anchor may itself be inherited
   * (branch-from-inherited). No prefix cloning, no sync intent. Returns the
   * created node plus the effective wire (shared prefix + empty suffix).
   * This is the ONLY true-branch creation method.
   */
  createBranch?(
    topicId: string,
    parentBranchId: BranchRoute,
    anchorMessageId: string,
    name?: string
  ): Promise<{
    branch: TopicBranchWire
    messages: Message[]
    blocks: MessageBlock[]
    branches: TopicBranchWire[]
  }>

  /**
   * List all branch nodes of one logical topic in (createdAt, id) order.
   * Empty when never branched. Pure read.
   */
  listBranches?(topicId: string): Promise<ListBranchesResponse>

  /**
   * Rename a branch node (name-only). Topic rename stays logical.
   */
  renameBranch?(topicId: string, branchId: string, name: string): Promise<RenameBranchResponse>

  /**
   * Delete one branch subtree (selected branch + descendants + only their
   * owned messages/blocks/file references). Shared prefixes and siblings
   * survive.
   */
  deleteBranch?(topicId: string, branchId: string): Promise<DeleteBranchResponse>

  // ============ Cross-topic history references (local-only live prefix) ============
  /**
   * Create a new target topic that references a source route through a precise
   * anchor (Reference/Copy = Reference). Atomic in Main (topic + relation, no
   * orphan on failure); returns the live foreign prefix for projection. The
   * foreign prefix is read-only; the target owns its own writable suffix. The
   * target topic is local-only (its foreign prefix is not representable in sync).
   */
  createReferencedTopic?(
    sourceTopicId: string,
    sourceBranchId: BranchRoute,
    targetTopicId: string,
    anchorMessageId: string,
    assistantId?: string,
    name?: string
  ): Promise<{
    topicId: string
    reference: TopicReferenceWire
    messages: Message[]
    blocks: MessageBlock[]
  }>

  /**
   * Move selected whole turns to a newly created child branch (purpose-specific
   * ownership move). The selection is addressed by stable group IDs and the
   * source route; Main expands authoritatively and validates contiguity,
   * ownership, preceding anchor, segments, and the mandatory exact
   * expected-message-ID/order match (no unseen rows). Existing branch anchors
   * inside the moved range are re-parented onto the new branch (their anchor and
   * effective route unchanged), never rejected.
   */
  moveSelectedTurnsToNewBranch?(
    topicId: string,
    sourceBranchId: BranchRoute,
    selectedGroupIds: string[],
    name?: string,
    expectedSelectedMessageIds?: string[],
    contextAnchorInheritance?: MoveContextAnchorInheritanceInput
  ): Promise<MoveSelectedTurnsToNewBranchResponse>

  /**
   * Replay one recorded branch operation (create/rename/move/delete) in the
   * requested direction. Main owns the write, guards it against current
   * authority state inside one transaction and fails closed with zero writes,
   * so an operation-scoped undo/redo never overwrites unrelated edits.
   */
  replayBranchOperation?(
    topicId: string,
    direction: BranchOperationDirection,
    snapshot: BranchOperationSnapshot
  ): Promise<ReplayBranchOperationResponse>

  // ============ Insert after stable anchor (S6.2c-2) ============
  /**
   * Insert entries after a stable anchor (group-tail aware for owned anchors;
   * suffix-start for inherited branch anchors) atomically in Main.
   * Returns the authoritative insert response: cleanup fields plus canonical
   * inserted wire, stable neighbor placement, and mutability delta. Patched
   * pre-existing rows keep their durable positions and are reported
   * separately (never reordered as inserts).
   */
  insertMessagesAfterAnchor?(
    topicId: string,
    afterMessageId: string,
    entries: MessageBlockEntry[],
    branchId?: BranchRoute
  ): Promise<InsertMessagesAfterAnchorResponse>

  /**
   * Insert message groups with stable intents atomically in Main.
   * The renderer supplies only stable intents (after-group-tail /
   * before-message / topic-tail); Main validates anchors against the
   * addressed route order and inserts all groups atomically. Dispatches
   * updateTopicUpdatedAt exactly once after success.
   */
  insertMessageGroups?(
    topicId: string,
    groups: InsertMessageGroup[],
    branchId?: BranchRoute,
    /**
     * Inheritance boundaries to revert inside the same Main insertion
     * transaction (undo of a delete that moved them). Compare-and-set in Main;
     * empty/absent keeps an ordinary insertion.
     */
    boundaryRestores?: InheritanceBoundarySnapshot[]
  ): Promise<InsertMessageGroupsResponse>

  // ============ Batch Operations ============
  /**
   * Check if topic exists
   */
  topicExists(topicId: string): Promise<boolean>

  /**
   * Create or ensure topic exists
   */
  ensureTopic(
    topicId: string,
    assistantId?: string,
    name?: string | null,
    isAutoNamingEligible?: boolean
  ): Promise<void>

  /**
   * Typed windowed read — R-02 latest / R-03 around (S6.1).
   * Returns authoritative window with complete message+block groups and typed metadata.
   * Missing topic / missing anchor → throws ChatDbResultError (ERR_NOT_FOUND).
   */
  fetchMessagesWindow?(request: FetchMessagesWindowRequest): Promise<FetchMessagesWindowResponse>

  /**
   * Authoritative answer-group READ — S6.2b R-05, route-scoped.
   * Returns complete ordered answer-group for an anchor assistant message
   * inside the addressed route. Missing topic/anchor/cross-topic/anchor
   * without usable askId → throws ChatDbResultError (NOT_FOUND).
   * No mutation, no timestamp dispatch.
   */
  fetchAnswerGroup?(topicId: string, anchorMessageId: string, branchId?: BranchRoute): Promise<FetchAnswerGroupResponse>

  /**
   * Authoritative context closure READ — S6.3 R-06.
   * Returns anchor-through-newest slice for a renderer-owned anchorGroupKey.
   * Missing topic/unresolvable anchor → throws ChatDbResultError (NOT_FOUND).
   * Distinct completeness 'context-closure', no cap, no hasMore.
   */
  fetchContextClosure?(request: FetchContextClosureRequest): Promise<FetchContextClosureResponse>

  /**
   * Authority context-closure resolver — establish / reanchor-default / move / inherit.
   * One Main transaction resolves intent against full ordered turns and returns
   * the same-snapshot closure. Caller-local only (never normal Redux); the
   * caller persists resolvedAnchorGroupKey with stale guards (remove on null).
   * Missing topic/target → ChatDbResultError (NOT_FOUND); ignored move roles → validation.
   * `detail: 'anchor'` (every intent) returns the metadata-only anchor response.
   */
  resolveContextClosure?(request: ResolveContextClosureRequest): Promise<ResolveContextClosureResult>

  /**
   * Explicit short-lived route snapshot for one-shot topic exports /
   * knowledge jobs. Returns the full ordered route with reconstructed block
   * relations and strict whole-topic metadata. Converts wires to domain
   * Message[]/MessageBlock[] and dispatches nothing (caller-local only).
   * Sidebar export/copy stays main-route unless the current active branch
   * is explicitly used from in-chat actions. Missing topic → throws
   * ChatDbResultError (NOT_FOUND).
   */
  fetchWholeTopicSnapshot?(
    topicId: string,
    branchId?: BranchRoute,
    projection?: FetchWholeTopicSnapshotRequest['projection']
  ): Promise<{
    messages: Message[]
    blocks: MessageBlock[]
    snapshot: FetchWholeTopicSnapshotResponse['snapshot']
  }>

  /**
   * Group-scoped clipboard READ for copy/cut.
   * Resolves stable clipboard group keys (same values as UI `selectedGroupIds`)
   * to complete messages/blocks plus per-group authority positions in one Main
   * transaction — never a whole-topic snapshot. Missing topic throws
   * ChatDbResultError (NOT_FOUND); zero resolved groups succeeds empty.
   */
  fetchClipboardGroups?(request: FetchClipboardGroupsRequest): Promise<FetchClipboardGroupsResponse>

  /**
   * Bounded naming-context READ for automatic/manual naming, route-scoped.
   * Returns authority naming metadata, exact count, first message (or null),
   * latest at most 5 messages in authority ASC order, and blocks for those
   * returned messages only. Missing topic → throws ChatDbResultError (NOT_FOUND).
   */
  fetchTopicNamingContext?(
    topicId: string,
    branchId?: BranchRoute
  ): Promise<{
    topic: FetchTopicNamingContextResponse['topic']
    messageCount: number
    firstMessage: Message | null
    latestMessages: Message[]
    blocks: MessageBlock[]
    naming: FetchTopicNamingContextResponse['naming']
  }>

  /**
   * Bounded topic activity READ for rate-limit checks, route-scoped.
   * Returns exact count plus latest message id/timestamp; no messages/blocks.
   * Missing topic → throws ChatDbResultError (NOT_FOUND).
   */
  fetchTopicActivity?(topicId: string, branchId?: BranchRoute): Promise<FetchTopicActivityResponse>

  /**
   * Batched bounded topic message-time READ for the topic list ordering.
   * Returns the authoritative latest message instant per existing topic
   * (maximum real `createdAt` instant across every route of that topic,
   * reference prefix included); no messages/blocks are returned and no
   * persisted timestamp is written. Missing topics are omitted.
   */
  fetchTopicMessageTimes?(topicIds: string[]): Promise<FetchTopicMessageTimesResponse>

  /**
   * Standalone JSON export READ — ONE ENTIRE logical topic.
   * Returns the versioned topic-data payload covering the main route plus
   * ALL branches (never one effective route, never the loaded projection).
   * Missing topic → throws ChatDbResultError (NOT_FOUND).
   */
  exportTopicData?(topicId: string): Promise<TopicDataExportPayload>

  /**
   * Standalone JSON import WRITE — creates a new topic from an untrusted
   * payload under the target assistant. Always allocates fresh IDs
   * (no dedup/merge/overwrite). Dispatches `updateTopicUpdatedAt` exactly
   * once after success for the new topic.
   */
  importTopicData?(payload: TopicDataExportPayload, assistantId: string): Promise<ImportTopicDataResponse>

  // ============ File Operations (Optional) ============

  /**
   * Update file reference count
   * @param fileId - The file ID to update
   * @param delta - The change in reference count (positive or negative)
   * @param deleteIfZero - Whether to delete the file when count reaches 0
   */
  updateFileCount?(fileId: string, delta: number, deleteIfZero?: boolean): Promise<void>

  /**
   * Update multiple file reference counts
   */
  updateFileCounts?(files: Array<{ id: string; delta: number; deleteIfZero?: boolean }>): Promise<void>
}
