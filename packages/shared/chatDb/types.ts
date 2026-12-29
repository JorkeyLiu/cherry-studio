/**
 * Wire DTO / request / value types for the ChatDB IPC layer.
 *
 * Design rules:
 * - All types are JSON-only. No Electron, Node, Drizzle, SQLite, or
 *   Renderer imports. Dependency-free at runtime.
 * - JsonObject carries entity data over the wire. Interpretation
 *   (column vs overflow mapping) is the Main aggregate's responsibility.
 * - Patch semantics: absent key = no update, null = clear field.
 *   undefined is rejected by the validator.
 * - Extension metadata fields (overflow/extra) must be explicit JsonObject,
 *   never a bare primitive or array at the top level.
 * - Result<T> is the unified envelope for all ChatDb IPC responses.
 */

// ---------------------------------------------------------------------------
// JSON wire primitives
// ---------------------------------------------------------------------------

/**
 * A finite number. Rejects NaN, ±Infinity.
 * Enforced by the validator; this type documents the contract.
 */
export type JsonPrimitive = null | boolean | string | number

/**
 * Recursive JSON value. No undefined, bigint, symbol, function, Date,
 * Map, Set, Buffer, TypedArray, class instances, or sparse arrays.
 * Enforced by the validator with bounded nesting depth.
 */
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject

/**
 * A plain JSON object. All keys are strings, all values are JsonValue.
 */
export type JsonObject = { [key: string]: JsonValue }

// ---------------------------------------------------------------------------
// Result envelope
// ---------------------------------------------------------------------------

/**
 * One consumer's conservative affected-topic set.
 *
 * Reuses the established topic-effect shape (same closed set as
 * `ContextInvalidationEffect`): topic-scoped, non-empty, unique, always
 * including the mutated source topic plus its transitive outgoing reference
 * targets where applicable. It is a conservative notification superset, not
 * a revision and never a proof of a true content change: a no-op success may
 * still notify, and rollback/conflict/failure never carry it.
 */
export interface TopicAffectedSet {
  /** Topic-scoped invalidation. No global scope is defined on this contract. */
  scope: 'topics'
  /** Non-empty, unique topic IDs; always includes the mutated source topic. */
  topicIds: string[]
}

/**
 * Typed mutation effects carried as success-envelope metadata.
 *
 * One optional entry per projection consumer. Absence of a key means that
 * consumer is not invalidated by this mutation (not "unknown"). All present
 * sets are conservative supersets resolved by Main (never inferred by the
 * renderer): Main identifies the mutated source topic(s) and unions the
 * transitive outgoing reference targets (before+after for deletions and
 * reference-relation changes). Failure/rollback/transport carries no effects.
 *
 * - `closure`: content/cache participation (context closure per-route cache).
 * - `navigation`: outline navigation (user rows, folds, preview attachments,
 *   ordering) — `ConversationNavigation`.
 * - `structure`: route structure (route/segment membership, segment catalog,
 *   branch fields) — `useRouteScopedSegments`.
 */
export interface ChatDbMutationEffects {
  closure?: TopicAffectedSet
  navigation?: TopicAffectedSet
  structure?: TopicAffectedSet
}

/**
 * Successful result. `value` is the command return value.
 * For void commands (no return data), value is `null`.
 *
 * `effects` is optional success-envelope metadata. Reads and unrelated
 * writes omit it. Covered mutation channels are REQUIRED by the channel
 * validator to carry the specified consumer sets; the renderer consumes
 * them after `unwrap` and publishes nothing on failure/rollback/transport.
 */
export interface ChatDbSuccess<T> {
  ok: true
  value: T
  effects?: ChatDbMutationEffects
}

/**
 * Failed result. `error` carries structured failure info.
 */
export interface ChatDbFailure {
  ok: false
  error: ChatDbError
}

/**
 * Unified result envelope for all ChatDb IPC responses.
 */
export type ChatDbResult<T> = ChatDbSuccess<T> | ChatDbFailure

/**
 * Structured error in a ChatDb failure result.
 */
export interface ChatDbError {
  /** Machine-readable error code (e.g. 'VALIDATION_ERROR', 'TOPIC_NOT_FOUND'). */
  code: string
  /** Human-readable error message. */
  message: string
  /** If true, the operation may succeed if retried. */
  retryable: boolean
  /** Optional structured details. */
  details?: JsonObject
}

// ---------------------------------------------------------------------------
// Command request DTOs
//
// Each corresponds to one IpcChannel entry. Field names use camelCase.
// Entity data (message, blocks) is carried as JsonObject — the Main
// aggregate maps these to MessageData/MessageBlockData.
// ---------------------------------------------------------------------------

/**
 * Route context for branch-aware authority.
 *
 * Every branch-aware authoritative read and write addresses one logical
 * topic plus one route: `branchId` absent/null is the main route, non-null
 * is that branch's effective route (ancestors through each anchor plus owned
 * suffix, stable IDs). Main resolves the route; the renderer never splices
 * authority.
 */
export type BranchRouteId = string | null | undefined

/**
 * Route context of an authoritative group mutation.
 *
 * Unlike reads, a group mutation must state the route it addresses: `null` is
 * the topic main route, a non-empty string is that branch's effective route.
 * Omission is never a route — it is a compile error for TypeScript callers and
 * is rejected at the IPC contract boundary, so a writer can never silently
 * fall back to the main route.
 */
export type RequiredBranchRouteId = string | null

/** @see IpcChannel.ChatDb_FetchMessages */
export interface FetchMessagesRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
}

/** @see IpcChannel.ChatDb_GetRawTopic */
export interface GetRawTopicRequest {
  topicId: string
}

/** @see IpcChannel.ChatDb_TopicExists */
export interface TopicExistsRequest {
  topicId: string
}

/** @see IpcChannel.ChatDb_EnsureTopic */
export interface EnsureTopicRequest {
  topicId: string
  assistantId?: string
  /** Initial topic name, persisted only when the topic is created. */
  name?: string | null
  /**
   * Initial auto-naming eligibility, persisted only when the topic is created.
   * true = eligible for automatic naming; false = protected. Absent reads as
   * disabled for stored rows.
   */
  isAutoNamingEligible?: boolean
}

/**
 * Optional diagnostic-only correlation metadata for one append (LOCK-004).
 *
 * Carried on AppendMessageRequest ONLY to correlate renderer and main timing
 * logs for a single append/send. Never contains message content, prompts,
 * keys, or any user data — only an opaque id and a 1-based ordinal.
 */
export interface AppendDiagnostics {
  /** Opaque per-send correlation id shared by renderer and main log entries. */
  correlationId?: string
  /** 1-based append ordinal within the send (1 = user message, 2 = assistant message). */
  ordinal?: number
}

/**
 * Optional Main-internal resend attempt carrier (SYNC-DATA-055 issuer slice).
 *
 * Carries the Main-authoritative per-message attempt id minted by
 * `resetMessagesForResend` for exactly one resend/regenerate execution.
 * Ordinary paths omit it. Never reuses askId, Message.extra/overflow, or
 * diagnostics correlationId. Unknown keys elsewhere still fail closed.
 */
export type ResendAttemptIdCarrier = {
  /** Main-authoritative attempt id for the covered message (absent = legacy/ordinary). */
  resendAttemptId?: string
}

/** Strictly-closed per-message attempt mapping entry (messageId + attemptId + attemptRevision + attemptEpoch). */
export interface ResendAttemptMapping {
  messageId: string
  attemptId: string
  /**
   * Main issuance order for this attempt: a per-connection monotonic safe
   * integer allocated inside the accepting reset transaction (starts at 1,
   * strictly increases per issued mapping on that connection). Consumers
   * compare this Main order — never IPC arrival order — to decide which
   * generation is latest for a message. Allocated from a dedicated
   * per-connection counter (never a per-message max), so deleting and
   * recreating a message can never rewind the order.
   */
  attemptRevision: number
  /**
   * Per-connection source epoch: a random id generated when this
   * connection's attempt authority is first created. Revisions restart on
   * a new connection/DB, so consumers must only compare revisions within
   * the same epoch; a different epoch (or attemptId) is a different
   * authority lineage. Compare the (attemptEpoch, attemptRevision) pair.
   */
  attemptEpoch: string
}

/** @see IpcChannel.ChatDb_AppendMessage */
export interface AppendMessageRequest extends ResendAttemptIdCarrier {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Full message entity as JSON. Must contain at least `id`. */
  message: JsonObject
  /** Full block entities as JSON. Each must contain at least `id` and `messageId`. */
  blocks: JsonObject[]
  /** Optional insertion index (zero-based). Absent = append at end. */
  insertIndex?: number
  /** Optional diagnostic-only correlation metadata. Ignored for persistence. */
  diagnostics?: AppendDiagnostics
}

/**
 * Authority mutation acknowledgment effect for context-closure freshness.
 *
 * A successful append/update invalidates the source topic plus its transitive
 * outgoing reference targets. The set is a safe superset of affected routes:
 * every branch of each named topic may compose the changed history. It never
 * deletes data and is not a proof of a true content change: a no-op success may
 * still notify. No timestamps, revisions, or commit ids; no versions, event
 * bus, or sync protocol.
 */
export interface ContextInvalidationEffect {
  /** Topic-scoped invalidation. No global scope is defined on this contract. */
  scope: 'topics'
  /** Non-empty, unique topic IDs; always includes the mutated source topic. */
  topicIds: string[]
}

/**
 * @see IpcChannel.ChatDb_AppendMessage
 *
 * Main-issued typed creation acknowledgment for one append. The Main stamp
 * stays authoritative: `branchId` is the normalized addressed route
 * (null = main route), `messageId` is the authoritative row identity, and
 * the id deltas are limited to actual new owned row(s) created in the same
 * root transaction. `createdMessageIds` is `[messageId]` when the call
 * genuinely inserted a new owned row and `[]` when it patched a pre-existing
 * same-route row; `mutableMessageIds` is the authoritative capability delta
 * (always a subset of `createdMessageIds`). A failure publishes nothing.
 *
 * Projection invalidation rides the success envelope `effects`
 * (closure/navigation/structure per the channel matrix), never this value:
 * it is stamped on every success (including the patch-existing no-op), a
 * topic-scoped notification rather than an exactly-once proof of a true
 * change. Rollback/conflict/failure never carry it.
 */
export interface AppendMessageResponse {
  /** Echo of the request topic. */
  topicId: string
  /** Normalized addressed route (null = main route). */
  branchId: string | null
  /** Authoritative row identity (echo of the created/patched message id). */
  messageId: string
  /** Actual new owned row(s): `[messageId]` when genuinely inserted, else `[]`. */
  createdMessageIds: string[]
  /**
   * Main-authoritative mutability delta for this command: the created owned
   * IDs mutable through the addressed route (always a subset of
   * `createdMessageIds`). Renderer unions same-route only;
   * never infers from branchId.
   */
  mutableMessageIds: string[]
  /**
   * Main-minted initial-generation attempt for a genuinely created
   * ASSISTANT row (absent for user rows, patches of existing rows, and
   * connections without attempt authority). The renderer carries this
   * attemptId immutably on that execution's later carrier writes; a later
   * accepted reset for the same message supersedes it.
   */
  attempt?: ResendAttemptMapping
}

/**
 * Renderer-captured estimate source for the conditional usage write.
 *
 * The user-prompt token estimate is optional display metadata that is computed
 * AFTER the user message has been persisted, so by the time the result comes back
 * the prompt may have been edited, re-estimated by an edit/resend path, or
 * deleted. Main therefore compares this snapshot — exactly the inputs the
 * estimate consumed — against the authority blocks inside the same write
 * transaction, and applies the usage only when the prompt still has the same text
 * content and the same attachments.
 *
 * Comparison is order-insensitive (multiset): only the SET of estimated inputs
 * affects the token total, block ordering is a rendering detail. Empty text
 * contents are omitted on both sides (they contribute no tokens).
 */
export interface UpdateMessageUsageSource {
  /** MAIN_TEXT block contents the estimate consumed. */
  textContents: string[]
  /** FILE/IMAGE attachment IDs the estimate consumed. */
  fileIds: string[]
}

/**
 * Why a conditional usage write was rejected. A rejection is a successful
 * no-op: nothing is written, nothing is emitted, the row is left exactly as it
 * was (deleted target, a non-user row, an already-owned usage, or a prompt whose
 * estimated inputs changed since the estimate started).
 */
export type UpdateMessageUsageRejection = 'target-missing' | 'not-user-message' | 'usage-present' | 'source-changed'

/** Outcome of a conditional usage write. */
export interface UpdateMessageUsageResult {
  /** True only when Main applied the usage patch in the same transaction. */
  applied: boolean
  /** Present exactly when `applied === false`. */
  rejection?: UpdateMessageUsageRejection
}

/**
 * Result of `chatdb:update-message`: `null` for an ordinary unconditional patch
 * (unchanged behavior), or the conditional usage outcome when the request
 * carried `usageCondition`.
 */
export type UpdateMessageResult = UpdateMessageUsageResult | null

/** @see IpcChannel.ChatDb_UpdateMessage */
export interface UpdateMessageRequest extends ResendAttemptIdCarrier {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  messageId: string
  /**
   * Partial message patch. Absent keys are unchanged.
   * null clears the field. undefined is rejected.
   * Must NOT change id or topicId.
   */
  updates: JsonObject
  /**
   * Optional conditional metadata mode. When present, `updates` must contain
   * exactly one key — `usage` — and Main applies it only if, inside the same
   * transaction: the target still exists in this topic/route, it is a user
   * message, it has no usage yet, and its MAIN_TEXT/FILE/IMAGE blocks still
   * match {@link UpdateMessageUsageSource}. Ordinary requests omit it and keep
   * the unconditional behavior.
   */
  usageCondition?: UpdateMessageUsageSource
}

/** @see IpcChannel.ChatDb_UpdateMessageAndBlocks */
export interface UpdateMessageAndBlocksRequest extends ResendAttemptIdCarrier {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /**
   * Partial message patch with required `id` field.
   * Must NOT change id or topicId.
   */
  messageUpdates: JsonObject
  /** Block entities to upsert. Each must contain `id` and `messageId`. */
  blocksToUpdate: JsonObject[]
  blockIdsToDelete?: string[]
}

/**
 * @see IpcChannel.ChatDb_UpdateMessageAndBlocks
 *
 * Success envelope for the single atomic message+blocks finalization shape:
 * exactly the shared file-cleanup payload; the topic-scoped notification
 * moved to envelope `effects` (closure + navigation, required by the channel
 * matrix). Rollback/conflict/failure never carry success metadata; the
 * missing-target no-op still succeeds with the source and its reference
 * targets notified via `effects` (a notification, never an exactly-once
 * proof of a true change).
 */
export interface UpdateMessageAndBlocksResponse extends FileCleanupResult {}

/**
 * @see IpcChannel.ChatDb_SelectAnswerMessage
 *
 * Cross-process authority: the renderer supplies ONLY the selected message
 * ID. Main resolves the complete answer group in the same SQLite
 * transaction (topic exists; selected belongs to topic, role assistant,
 * non-empty askId; full group = same-topic assistant messages with equal
 * askId in sort_order ASC, id ASC) and persists `foldSelected` for the full
 * group atomically: `true` for the selected, `false` for every other member.
 * No partial write; missing/invalid/cross-topic fails closed.
 *
 * `foldSelected` stays local-only: no sync frame/outbox change.
 */
export interface SelectAnswerMessageRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** The message to select (`foldSelected=true`). Main resolves its group. */
  selectedMessageId: string
}

/**
 * @see IpcChannel.ChatDb_SelectAnswerMessage
 *
 * Main-authoritative answer-group selection result. `messageIds` is the
 * complete answer group resolved by Main (sort_order ASC, id ASC).
 */
export interface SelectAnswerMessageResponse {
  topicId: string
  askId: string
  selectedMessageId: string
  /** Complete ordered answer-group message IDs (sort_order ASC, id ASC). */
  messageIds: string[]
}

/**
 * @see IpcChannel.ChatDb_SelectUsefulAnswer
 *
 * Atomic group-level `useful` selection. The renderer supplies ONLY the
 * toggled message ID; Main resolves the complete answer group in the same
 * SQLite transaction and persists exactly one `useful=true` atomically:
 * when the target is already useful it is cleared (all false), otherwise
 * the target becomes the single useful member and every other member is
 * cleared. Window-outside members included; no partial write.
 *
 * `useful` stays local-only: no sync frame/outbox change.
 */
export interface SelectUsefulAnswerRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** The message whose `useful` flag is toggled. Main resolves its group. */
  messageId: string
}

/**
 * @see IpcChannel.ChatDb_SelectUsefulAnswer
 *
 * Main-authoritative answer-group useful result. `messageIds` is the
 * complete answer group resolved by Main (sort_order ASC, id ASC);
 * `usefulMessageId` is the single useful member, or null when cleared.
 */
export interface SelectUsefulAnswerResponse {
  topicId: string
  askId: string
  usefulMessageId: string | null
  /** Complete ordered answer-group message IDs (sort_order ASC, id ASC). */
  messageIds: string[]
}

/**
 * @see IpcChannel.ChatDb_SetTurnFolds
 *
 * Atomic turn-level fold/unfold. The renderer supplies only STABLE group ids
 * (a turn's user message id) and the target state; Main resolves every
 * selected turn to its COMPLETE membership on the addressed effective route
 * inside the same SQLite transaction — messages outside the loaded window
 * included, so the resolved result never depends on what the renderer has on
 * screen.
 *
 * The selection must be a set of whole turns on one route: an empty list, an
 * unknown group id, a duplicate group id, or a range that crosses the route's
 * fork boundary fails closed with zero writes. The write is all-or-nothing:
 * `folded: true` persists `folded: true` on every member of every selected
 * turn, `folded: false` removes the marker from every member (an absent key
 * is the unfolded state; a `false` value is never persisted).
 *
 * Fold never changes membership, order, anchors or boundaries; it stays
 * local-only (no sync frame/outbox change).
 */
export interface SetTurnFoldsRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Stable turn (group) ids: each is the turn's user message id. */
  selectedGroupIds: string[]
  /** Target fold state for every selected turn. */
  folded: boolean
}

/** One resolved turn of a `SetTurnFolds` result, in route order. */
export interface SetTurnFoldsTurn {
  /** Stable group id (the turn's user message id, or its orphan `askId`). */
  groupId: string
  /** Complete turn membership Main resolved (route order). */
  messageIds: string[]
  /** Resulting fold state of this turn. */
  folded: boolean
}

/** @see IpcChannel.ChatDb_SetTurnFolds */
export interface SetTurnFoldsResponse {
  topicId: string
  /** The target state every selected turn now carries. */
  folded: boolean
  /** Resolved turns, in effective-route order. */
  turns: SetTurnFoldsTurn[]
  /** Union of every written message id, in effective-route order. */
  affectedMessageIds: string[]
}

/** @see IpcChannel.ChatDb_DeleteMessage */
export interface DeleteMessageRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  messageId: string
}

/** @see IpcChannel.ChatDb_DeleteMessages */
export interface DeleteMessagesRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  messageIds: string[]
}

/**
 * Optional measurement-only correlation metadata for streaming persistence
 * writes (update-single-block / update-blocks; PERF-STREAM-ATTR-001,
 * LOCK-STREAM-ATTR-001).
 *
 * Carried on UpdateSingleBlockRequest / UpdateBlocksRequest ONLY to pair
 * renderer-side timing records with the Main-side handler/transaction timing
 * of the SAME call. Never affects persistence semantics. Never contains
 * message content, prompts, keys, or any user data — only an opaque id and a
 * 1-based ordinal. Absent (the default) = no measurement correlation for that
 * call.
 */
export interface StreamWriteDiagnostics {
  /** Opaque per-call correlation id shared by renderer and main records. */
  correlationId?: string
  /** 1-based ordinal within the measured streaming write session. */
  ordinal?: number
}

/** @see IpcChannel.ChatDb_UpdateBlocks */
export interface UpdateBlocksRequest extends ResendAttemptIdCarrier {
  /** Block entities to upsert. Each must contain `id` and `messageId`. */
  blocks: JsonObject[]
  /**
   * Optional measurement-only correlation metadata. Ignored for persistence;
   * carries only an opaque id + ordinal (LOCK-STREAM-ATTR-001).
   */
  diagnostics?: StreamWriteDiagnostics
  /**
   * Explicit trusted streaming content-mirror marker.
   *
   * ONLY the renderer's per-execution `StreamWriteScheduler` trusted mirror
   * path sets `contentMirror: true` (throttled intermediate content mirrors).
   * It never means read-only: persistence applies normally, but the mutation
   * publishes no projection effects (the mirror path converges through the
   * terminal acknowledgment instead). Only `true` exempts; absent/false is
   * the ordinary persistent write. Mirror writes are constrained to
   * content-only, non-terminal fields (Main enforces in-transaction and the
   * request validator enforces the patch key set): the marker itself can
   * never authorize terminal status or membership/attachment structure
   * changes — those fail closed as ordinary writes or rejections.
   */
  contentMirror?: boolean
  /**
   * Optional addressed route context. When present, Main enforces each block's
   * parent ownership against this route: a cross-topic foreign-prefix row
   * written through a reference target fails closed. Absent = the route is
   * resolved from the committed parent row (canonical source stream).
   */
  topicId?: string
  /** Route owner for `topicId`: absent/null = main route, else that branch. */
  branchId?: BranchRouteId
}

/** @see IpcChannel.ChatDb_UpdateSingleBlock */
export interface UpdateSingleBlockRequest extends ResendAttemptIdCarrier {
  blockId: string
  /**
   * Partial block patch. Absent keys are unchanged.
   * Must NOT change id or messageId.
   */
  updates: JsonObject
  /**
   * Optional measurement-only correlation metadata. Ignored for persistence;
   * carries only an opaque id + ordinal (LOCK-STREAM-ATTR-001).
   */
  diagnostics?: StreamWriteDiagnostics
  /**
   * Explicit trusted streaming content-mirror marker (see
   * UpdateBlocksRequest.contentMirror). Only `true` exempts the write from
   * projection effects; the patch itself is constrained to content-only,
   * non-terminal fields.
   */
  contentMirror?: boolean
  /** Optional addressed route context (see UpdateBlocksRequest). */
  topicId?: string
  /** Route owner for `topicId`: absent/null = main route, else that branch. */
  branchId?: BranchRouteId
}

/** @see IpcChannel.ChatDb_BulkAddBlocks */
export interface BulkAddBlocksRequest extends ResendAttemptIdCarrier {
  /** Full block entities to insert. Each must contain `id` and `messageId`. */
  blocks: JsonObject[]
  /** Optional addressed route context (see UpdateBlocksRequest). */
  topicId?: string
  /** Route owner for `topicId`: absent/null = main route, else that branch. */
  branchId?: BranchRouteId
}

/** @see IpcChannel.ChatDb_DeleteBlocks */
export interface DeleteBlocksRequest {
  blockIds: string[]
  /** Optional addressed route context (see UpdateBlocksRequest). */
  topicId?: string
  /** Route owner for `topicId`: absent/null = main route, else that branch. */
  branchId?: BranchRouteId
}
export type DeleteBlocksResponse = FileCleanupResult

// ---------------------------------------------------------------------------
// Windowed read DTOs (S6.1 R-02/R-03 — S6.2a bounded group correction)
// ---------------------------------------------------------------------------

/**
 * Latest window — tail N complete viewport groups (R-02).
 * Count is complete groups, not raw messages: consecutive assistant messages
 * sharing a non-empty askId are one group; all other messages are singleton
 * groups (canonical viewport group per getMessageGroupSemanticKey).
 * `returnedCount` remains message-row count; `limit` bounded 1..100.
 */
export interface FetchMessagesLatestWindowRequest {
  kind: 'latest'
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Number of latest viewport groups to return. Caller-provided, bounded 1..100. */
  limit: number
  /**
   * Optional bundled structure flag: when true Main attaches the full neutral
   * segment catalog plus the route qualification for the addressed route in
   * the same transaction snapshot. Strict boolean; absent/false = lightweight
   * window only (five keys, no catalog).
   */
  includeStructure?: boolean
}

/**
 * Around window — neighborhood of a stable anchor (R-03).
 * `before`/`after` count complete viewport groups adjacent to the anchor's
 * entire group (never splits a consecutive same-askId assistant run).
 * `returnedCount` remains message-row count; `before`/`after` bounded 1..100.
 */
export interface FetchMessagesAroundWindowRequest {
  kind: 'around'
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Stable anchor message ID. */
  anchorMessageId: string
  /** Viewport groups before the anchor's group. Caller-provided, bounded 1..100. */
  before: number
  /** Viewport groups after the anchor's group. Caller-provided, bounded 1..100. */
  after: number
  /**
   * Optional bundled structure flag: when true Main attaches the full neutral
   * segment catalog plus the route qualification for the addressed route in
   * the same transaction snapshot. Strict boolean; absent/false = lightweight
   * window only.
   */
  includeStructure?: boolean
}

/** Discriminated window request for typed window reads. */
export type FetchMessagesWindowRequest = FetchMessagesLatestWindowRequest | FetchMessagesAroundWindowRequest

/** Typed window metadata — distinct from whole-topic completeness. */
export interface FetchMessagesWindowMeta {
  /** Which window intent was served. */
  kind: 'latest' | 'around'
  /** Completeness is always 'window' — never masquerades as 'whole-topic'. */
  completeness: 'window'
  /** Topic that was read. */
  topicId: string
  /** Anchor for around windows, null/absent for latest. */
  anchorMessageId?: string | null
  /** Echo of the caller's bounded counts. */
  requested: {
    limit?: number
    before?: number
    after?: number
  }
  /** First returned message ID, or null when no messages. */
  firstMessageId: string | null
  /** Last returned message ID, or null when no messages. */
  lastMessageId: string | null
  /** Number of messages returned (message-row count; group count intent is in requested). */
  returnedCount: number
  /** True when messages exist before the returned window in deterministic order. */
  hasMoreBefore: boolean
  /** True when messages exist after the returned window in deterministic order. */
  hasMoreAfter: boolean
}

/** One lightweight route qualification for a catalog group (no catalog duplication). */
export interface FetchMessagesWindowStructureQualification {
  /** Catalog group id (must occur in the bundled catalog). */
  segmentId: string
  /** Group head resolves inside the addressed route's effective sequence. */
  headerInRoute: boolean
  /** Group head owned by the addressed route (owner equality). */
  headerOwnedByRoute: boolean
  /**
   * Members of this group on the addressed route's effective sequence, in
   * route-effective order (never catalog order). Subset of the catalog
   * messageIds; may be empty when the group has no reachable member.
   */
  routeMemberMessageIds: string[]
  /**
   * Conversation turn count over the route-reachable members, computed in the
   * same Main transaction from the qualified member rows only (never a
   * whole-route read): user + same askId answers count as one turn, a system
   * message is one turn, a dangling askId group is one turn, assistant
   * messages without askId are unmapped and excluded. Optional and additive:
   * absent means unknown (renderer hides, never falls back to a member
   * count); all-unmapped members also yield absent, never zero.
   */
  turnCount?: number
}

/** Addressed-route qualification block for the bundled structure. */
export interface FetchMessagesWindowStructureRoute {
  /** Echo of the addressed topic (equals window.topicId). */
  topicId: string
  /** Addressed route: null = main route, else that branch. */
  branchId: string | null
  /** One entry per catalog group that has route state (catalog order). */
  qualifications: FetchMessagesWindowStructureQualification[]
}

/**
 * Bundled window structure: full neutral catalog plus the addressed-route
 * qualification, resolved in the same Main transaction snapshot as the
 * window. The catalog is the complete topic authority (neutral SegmentWire
 * entries without `route`); the route block is the projection. Empty catalog
 * is valid and means known-empty. Never a whole-topic message capability.
 */
export interface FetchMessagesWindowStructure {
  catalog: SegmentWire[]
  route: FetchMessagesWindowStructureRoute
}

/** @see IpcChannel.ChatDb_FetchMessagesWindow */
export interface FetchMessagesWindowResponse {
  messages: JsonObject[]
  blocks: JsonObject[]
  window: FetchMessagesWindowMeta
  /**
   * Bundled structure, present ONLY when the request carried
   * `includeStructure: true`. Absent otherwise. Renderer required callers
   * must fail closed when it is missing (never backfill via listSegments).
   */
  structure?: FetchMessagesWindowStructure | null
  /**
   * Main-authoritative per-window mutation capability: stable IDs from THIS
   * response's `messages` that are mutable through the requested route
   * (owner equals the requested branchId AND not covered by any live
   * descendant effective-prefix through its anchor, inclusive). Read-only
   * metadata — never persisted to SQLite. Renderer must treat a missing or
   * stale list as fail-closed (no mutation).
   */
  mutableMessageIds: string[]
  /**
   * History-reference metadata when this topic is a reference target (its
   * effective route starts with a live foreign prefix). Absent/null for
   * ordinary topics. Read-only metadata; the foreign prefix itself is returned
   * inside `messages` under its canonical source IDs/topicId.
   */
  reference?: HistoryReferenceMeta | null
}

// ---------------------------------------------------------------------------
// Answer-group READ DTOs (S6.2b R-05)
// ---------------------------------------------------------------------------

/** @see IpcChannel.ChatDb_FetchAnswerGroup — additive READ for authoritative answer-group. */
export interface FetchAnswerGroupRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  anchorMessageId: string
}

/** @see IpcChannel.ChatDb_FetchAnswerGroup */
export interface FetchAnswerGroupResponse {
  /** Completeness is always 'answer-group' — never masquerades as 'window' or 'whole-topic'. */
  completeness: 'answer-group'
  /** Echo of the request topicId. */
  topicId: string
  /** Echo of the request anchorMessageId. */
  anchorMessageId: string
  /** askId of the anchor assistant message. */
  askId: string
  /** Complete ordered answer-group message IDs (sort_order ASC, id ASC). */
  messageIds: string[]
}

// ---------------------------------------------------------------------------
// Context closure DTOs (S6.3 R-06 — additive typed read from renderer-owned anchor)
// ---------------------------------------------------------------------------

/** @see IpcChannel.ChatDb_FetchContextClosure — additive READ for authoritative context closure. */
export interface FetchContextClosureRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Renderer-owned persisted ContextWindowAnchor groupKey. */
  anchorGroupKey: string
}

/** Typed closure metadata — distinct from window/answer-group/whole-topic completeness. */
export interface FetchContextClosureMeta {
  /** Completeness is always 'context-closure' — never masquerades as window/answer-group/whole-topic. */
  completeness: 'context-closure'
  /** Topic that was read. */
  topicId: string
  /** Echo of the request anchorGroupKey. */
  anchorGroupKey: string
  /** First returned message ID, or null when no messages. */
  firstMessageId: string | null
  /** Last returned message ID, or null when no messages. */
  lastMessageId: string | null
  /** Number of messages returned. */
  returnedCount: number
  /** Total turn count in the topic (authority-ordered context turns). */
  totalTurnCount: number
  /** Selected turn count from anchor through newest. */
  selectedTurnCount: number
  /**
   * Boundary divider message id: null iff selected===total (no divider), else
   * the first PARTICIPATING message of the returned window. A folded (hidden)
   * row is never named as the divider.
   */
  boundaryMessageId: string | null
  /**
   * Authority folded member message IDs of the read topic, expanded to whole
   * turns: a turn with any folded row contributes every one of its rows, so a
   * partially marked turn is never reported as a row-by-row split (the retired
   * group-level collapse marker is not consulted at all). Ordering is not
   * significant — callers treat the list as an exclusion set.
   * Request builders MUST use this list — never a renderer projection — to
   * exclude folded messages from the outgoing context. The list describes the
   * topic, not the returned window, so a folded member outside the window is
   * still excluded.
   */
  foldedMessageIds: string[]
}

/** @see IpcChannel.ChatDb_FetchContextClosure */
export interface FetchContextClosureResponse {
  messages: JsonObject[]
  blocks: JsonObject[]
  closure: FetchContextClosureMeta
}

// ---------------------------------------------------------------------------
// Authority context-closure resolver DTOs (additive; Main never persists settings)
// ---------------------------------------------------------------------------

/** Authority resolver intent for `chatdb:resolve-context-closure`. */
export type ResolveContextClosureIntent = 'establish' | 'reanchor-default' | 'move' | 'inherit'

/**
 * @see IpcChannel.ChatDb_ResolveContextClosure — additive authority resolver.
 *
 * One Main SQLite transaction builds full ordered context turns, resolves
 * `intent`, and returns the same-snapshot closure. Main never persists
 * renderer settings; the caller persists `resolvedAnchorGroupKey` with
 * stale guards (remove key when null for an existing empty target).
 *
 * - establish: `contextCount` + optional `currentAnchorGroupKey`. Preserves a
 *   valid current anchor, repairs a ghost to the default position.
 * - reanchor-default: `contextCount` + optional `currentAnchorGroupKey` (for
 *   `changed`). Always resolves to the default position.
 * - move: exactly one of `messageId` / `groupKey` + optional
 *   `currentAnchorGroupKey` (for `changed`). Resolves the message to its
 *   user / assistant askId-or-own / system turn; ignored roles reject.
 * - inherit: `sourceTopicId` + optional `sourceAnchorGroupKey` + `contextCount`
 *   (fallback when the source anchor is invalid) + optional
 *   `currentAnchorGroupKey` (target, for `changed`). Valid source index maps
 *   to the target by index with clamp to the last target turn.
 *
 * Existing empty target succeeds with null anchor; missing topic/target is NOT_FOUND.
 * Default index: null => 0; otherwise max(0, total - max(1, floor(N))).
 *
 * `detail` selects the response shape (backward-compatible, default
 * `'closure'`): `'closure'` returns the full same-snapshot closure;
 * `'anchor'` (allowed for every intent) returns a
 * metadata-only anchor response with no messages/blocks/closure materialization.
 */
export type ResolveContextClosureDetail = 'closure' | 'anchor'

export interface ResolveContextClosureRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  intent: ResolveContextClosureIntent
  contextCount?: number | null
  currentAnchorGroupKey?: string | null
  messageId?: string
  groupKey?: string
  sourceTopicId?: string
  /** Route owner of the inherit source topic (absent/null = main route). */
  sourceBranchId?: BranchRouteId
  sourceAnchorGroupKey?: string | null
  detail?: ResolveContextClosureDetail
}

/** Typed resolver closure metadata — same completeness as fetch-context-closure. */
export interface ResolveContextClosureMeta {
  /** Completeness is always 'context-closure'. */
  completeness: 'context-closure'
  /** Target topic that was read. */
  topicId: string
  /** Resolved anchor group key, or null when the target is empty. */
  anchorGroupKey: string | null
  /** First returned message ID, or null when no messages. */
  firstMessageId: string | null
  /** Last returned message ID, or null when no messages. */
  lastMessageId: string | null
  /** Number of messages returned. */
  returnedCount: number
  /** Total turn count in the target topic (authority-ordered context turns). */
  totalTurnCount: number
  /** Selected turn count from resolved anchor through newest (0 when empty). */
  selectedTurnCount: number
  /**
   * Boundary divider message id: null iff selected===total (or empty), else the
   * first PARTICIPATING message of the resolved window (never a folded row).
   */
  boundaryMessageId: string | null
  /**
   * Authority folded member message IDs of the observed topic (same semantics
   * as `FetchContextClosureMeta.foldedMessageIds`): the resolver's own snapshot
   * exclusion set, never a renderer projection.
   */
  foldedMessageIds: string[]
}

/** @see IpcChannel.ChatDb_ResolveContextClosure */
export interface ResolveContextClosureResponse {
  messages: JsonObject[]
  blocks: JsonObject[]
  closure: ResolveContextClosureMeta
  /** Resolved anchor group key (mirrors closure.anchorGroupKey). Null when empty. */
  resolvedAnchorGroupKey: string | null
  /** True when resolved anchor differs from (currentAnchorGroupKey ?? null). */
  changed: boolean
}

/**
 * Metadata-only anchor response for `detail: 'anchor'` reads.
 * Contains only the resolved anchor + changed flag; no messages, blocks,
 * or closure metadata are materialized, hydrated, or serialized.
 */
export interface ResolveContextClosureAnchorResponse {
  /** Resolved anchor group key. Null when the target has no context turns. */
  resolvedAnchorGroupKey: string | null
  /** True when resolved anchor differs from (currentAnchorGroupKey ?? null). */
  changed: boolean
}

/** Discriminated result for `chatdb:resolve-context-closure` (closure default, anchor metadata-only). */
export type ResolveContextClosureResult = ResolveContextClosureResponse | ResolveContextClosureAnchorResponse

// ---------------------------------------------------------------------------
// Clipboard-groups DTOs (group-scoped authority read for copy/cut)
// ---------------------------------------------------------------------------

/**
 * @see IpcChannel.ChatDb_FetchClipboardGroups — additive group-scoped READ for copy/cut.
 *
 * `groupIds` are stable clipboard group keys in the canonical
 * `getMessageGroups` sense (the same values the edit-mode UI passes as
 * `selectedGroupIds`): a user message id keys its user + same-askId
 * assistant group, a non-empty askId keys its assistant group (orphan
 * when no user carries that id), a system message id keys its singleton
 * group. Any other role (tool/generic/assistant-without-askId message id,
 * unknown id, or an id from another topic) forms no selectable clipboard
 * group and is filtered (skipped) — never guessed by the renderer.
 *
 * One Main SQLite transaction resolves every requested key with bounded
 * topicId + id/askId reads in authority order (sort_order ASC, id ASC),
 * returns only the selected groups' complete messages/blocks, and orders
 * groups by their first message's authority position. Missing topic fails
 * closed (NOT_FOUND); zero resolved groups succeeds with empty arrays so
 * the caller publishes nothing (no partial clipboard).
 */
export interface FetchClipboardGroupsRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Stable clipboard group keys (same values as UI `selectedGroupIds`). */
  groupIds: string[]
}

/** One resolved clipboard group in authority order. */
export interface FetchClipboardGroupsGroup {
  /** Echo of the requested stable group key. */
  groupId: string
  /** Complete ordered member message IDs (sort_order ASC, id ASC). */
  messageIds: string[]
  /** Authority position of the group's first message (its `sort_order`). */
  positionIndex: number
}

/** Typed clipboard-groups metadata — distinct from every other completeness. */
export interface FetchClipboardGroupsMeta {
  /** Completeness is always 'clipboard-groups'. */
  completeness: 'clipboard-groups'
  /** Topic that was read. */
  topicId: string
  /** Deduped non-empty requested group count. */
  requestedCount: number
  /** Number of resolved groups (groups length). */
  returnedCount: number
  /** Number of returned messages (messages length). */
  returnedMessageCount: number
  /** First returned message ID, or null when no groups resolved. */
  firstMessageId: string | null
  /** Last returned message ID, or null when no groups resolved. */
  lastMessageId: string | null
}

/** @see IpcChannel.ChatDb_FetchClipboardGroups */
export interface FetchClipboardGroupsResponse {
  messages: JsonObject[]
  blocks: JsonObject[]
  groups: FetchClipboardGroupsGroup[]
  clipboard: FetchClipboardGroupsMeta
}

// ---------------------------------------------------------------------------
// Tree-preserving clipboard DTOs (opt-in "include child branches")
// ---------------------------------------------------------------------------
//
// The ordinary copy/cut path (`fetch-clipboard-groups` + paste) is unchanged.
// The tree path is a separate, opt-in operation with three capabilities:
//
//   fetchClipboardTree   — bounded Main authority READ of one closure
//   pasteClipboardTree   — ONE Main transaction: target insert (+ source delete
//                          for `cut`), producing the replay snapshot
//   replayClipboardTree  — ONE Main transaction undo/redo of that snapshot
//
// A closure is: the selected complete message groups of the source active
// route (the roots) PLUS, for every direct child branch of that route whose
// `anchorMessageId` is one of the selected root message IDs, that branch's
// complete subtree and ONLY the rows those branches own. Shared prefixes and
// sibling/ancestor branches never leak into the payload: a descendant branch
// contributes its own rows, never a re-materialized ancestor prefix.

/** One selected root turn/group of the source active route. */
export interface ClipboardTreeRootGroup {
  /** Stable group key (same values as UI `selectedGroupIds`). */
  groupId: string
  /** Complete ordered member message IDs of this group, in authority order. */
  messageIds: string[]
  /** Authority position of the group's first message (its `sort_order`). */
  positionIndex: number
}

/**
 * One included child branch (topology only — never a message owner rewrite).
 *
 * `parentSourceBranchId` is the source route for a direct child (null = main
 * route) or another included branch for a deeper node; `depth` is 1 for a
 * direct child of the source route.
 */
export interface ClipboardTreeBranchRow {
  sourceBranchId: string
  parentSourceBranchId: string | null
  /** Branch anchor: a message of the captured closure (a selected root message). */
  anchorMessageId: string
  name: string | null
  depth: number
  overflow: JsonObject
}

/** One fully-contained topic segment captured with the closure. */
export interface ClipboardTreeSegmentRow {
  sourceSegmentId: string
  name: string | null
  sortOrder: number
  headerMessageId: string | null
  /** Complete membership; every member is part of the captured closure. */
  memberIds: string[]
  overflow: JsonObject
}

/**
 * Immutable Main-produced authority snapshot of one clipboard closure.
 *
 * `messages` are canonical wires (each carrying its `blocks` id array) and
 * `blocks` the canonical block wires — complete rows from SQLite, never a
 * window-derived projection. `branches`/`segments` carry topology and segment
 * membership only; no renderer-owned settings (context anchor etc.) are part
 * of a payload.
 */
export interface ClipboardTreePayload {
  source: {
    topicId: string
    /** Source route: null = main route. */
    branchId: string | null
  }
  roots: ClipboardTreeRootGroup[]
  messages: JsonObject[]
  blocks: JsonObject[]
  branches: ClipboardTreeBranchRow[]
  segments: ClipboardTreeSegmentRow[]
}

/** Typed clipboard-tree metadata — distinct from every other completeness. */
export interface FetchClipboardTreeMeta {
  completeness: 'clipboard-tree'
  topicId: string
  branchId: string | null
  requestedCount: number
  returnedCount: number
  returnedMessageCount: number
  returnedBranchCount: number
  returnedSegmentCount: number
  /**
   * Captured root message IDs owned by the source route (deletable on cut).
   * Inherited prefix roots are copy-only: `cut` fails closed for them.
   */
  ownedRootMessageIds: string[]
  /** Captured root message IDs inherited through the source route (copy-only). */
  inheritedRootMessageIds: string[]
  firstMessageId: string | null
  lastMessageId: string | null
}

/**
 * Ordinary tree capture: stable clipboard group keys on one addressed route.
 *
 * @see IpcChannel.ChatDb_FetchClipboardTree
 *
 * `groupIds` are the same stable clipboard group keys as
 * `FetchClipboardGroupsRequest`. Unlike the legacy group read, an
 * unresolvable key fails closed (NOT_FOUND/validation error): a tree payload
 * must never silently lose a selected branch or its content.
 */
export interface FetchClipboardTreeGroupsRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  groupIds: string[]
}

/**
 * Branch-owned tree capture: ONE branch's own rows as the root trunk plus every
 * descendant branch's own rows.
 *
 * There is no inherited parent prefix and no group selection: `branchId` is the
 * explicit branch whose own rows are copied (it may be inactive), and its own
 * branch node is never re-created on paste — only the descendant branch nodes
 * are, with their names, parents and anchors preserved. `capture` is the
 * discriminant, mutually exclusive with `groupIds`, so a request can never mix
 * the two capture shapes.
 *
 * @see IpcChannel.ChatDb_FetchClipboardTree
 */
export interface FetchClipboardTreeBranchOwnedRequest {
  topicId: string
  /** Required explicit route: the branch whose OWN rows become the root trunk. */
  branchId: string
  capture: 'branch-owned'
}

/**
 * Discriminated tree-clipboard request: `groupIds` (selection capture) or
 * `capture: 'branch-owned'` (own-trunk capture), never both.
 *
 * @see IpcChannel.ChatDb_FetchClipboardTree
 */
export type FetchClipboardTreeRequest = FetchClipboardTreeGroupsRequest | FetchClipboardTreeBranchOwnedRequest

/** @see IpcChannel.ChatDb_FetchClipboardTree */
export interface FetchClipboardTreeResponse {
  tree: ClipboardTreePayload
  clipboard: FetchClipboardTreeMeta
}

/** Copy (independent fresh rows) or cut (paste plus source removal). */
export type ClipboardTreeMode = 'copy' | 'cut'

/** Explicit paste destination: topic + route (`null` = main route) + intent. */
export interface ClipboardTreeTarget {
  topicId: string
  /** Required explicit route: null = main route, non-empty string = that branch. */
  branchId: string | null
  /** Stable insertion intent of the root run (same shapes as insert-message-groups). */
  intent: InsertMessageGroupIntent
}

/** One captured source ID and the fresh ID generated for it. */
export interface ClipboardTreeIdMapRow {
  kind: 'message' | 'block' | 'branch' | 'segment'
  sourceId: string
  targetId: string
}

/** One generated target branch row (topology already remapped). */
export type ClipboardTreeInsertedBranchRow = BranchHistoryRow

/** One generated target segment row (membership/header already remapped). */
export type ClipboardTreeInsertedSegmentRow = BranchHistorySegmentRow

/**
 * Exact rows this command inserted into the target topic, in insert order.
 *
 * `messages`/`blocks` are canonical wires with the generated IDs, so a redo
 * re-inserts byte-identical rows (stable IDs) and an undo verifies exactly
 * what it removes.
 */
export interface ClipboardTreeInsertedRows {
  messages: JsonObject[]
  blocks: JsonObject[]
  branches: ClipboardTreeInsertedBranchRow[]
  segments: ClipboardTreeInsertedSegmentRow[]
}

/**
 * Exact source rows a `cut` removed from the source topic, in restore order.
 *
 * Reuses the branch-delete row shapes: `branches` are forest-root-first (a
 * parent always precedes its children), `segments` carry their pre-delete
 * membership/head, `segmentsAfter` the post-delete state the cut left behind
 * (the undo guard), and `boundaries` the inheritance boundaries it advanced.
 */
export interface ClipboardTreeSourceRemoval {
  topicId: string
  /** Source route the removed roots were owned by (null = main route). */
  branchId: string | null
  branches: BranchHistoryRow[]
  messages: BranchHistoryMessageRow[]
  blocks: BranchHistoryBlockRow[]
  fileReferences: BranchHistoryFileReferenceRow[]
  segments: BranchHistorySegmentRow[]
  segmentsAfter: BranchHistorySegmentStateRow[]
  segmentOrder: string[]
  /**
   * Complete PRE-cut row order (ids only) of every affected owner: the source
   * route plus each removed branch. A restore re-inserts the recorded rows at
   * their former positions and re-checks that the surviving rows still hold
   * that order, instead of appending restored rows at the tail.
   */
  ownerOrders: Array<{ branchId: string | null; orderedIds: string[] }>
  boundaries: InheritanceBoundarySnapshot[]
}

/**
 * Stable placement facts of the inserted root run.
 *
 * `ownerIndex` is the resolved index in the target route's OWN row order and
 * `prevOwnerMessageId`/`nextOwnerMessageId` the neighbours the insert landed
 * between (null = owner head/tail). A replay re-inserts only while those
 * neighbours still hold, so a later unrelated edit is never overwritten.
 */
export interface ClipboardTreePlacement {
  topicId: string
  branchId: string | null
  intent: InsertMessageGroupIntent
  ownerIndex: number
  prevOwnerMessageId: string | null
  nextOwnerMessageId: string | null
}

/**
 * Mode of one recorded tree operation: a copy, a cut, or a delete.
 *
 * `delete` is a tree delete with no insert: it replays through the same cut
 * machinery with an empty insert (undo restores the removed source rows, redo
 * re-applies the removal). It never appears as a clipboard publication or a
 * paste request — copy/cut stay the only clipboard modes.
 */
export type ClipboardTreeSnapshotMode = ClipboardTreeMode | 'delete'

/**
 * Main-produced replay snapshot of one tree copy/cut/delete.
 *
 * Bounded by construction: only the rows this operation inserted, the exact
 * source rows a cut/delete removed, and the affected route placement facts —
 * never a whole-topic image and never N independent branch operations.
 */
export interface ClipboardTreeSnapshot {
  kind: 'clipboard-tree'
  mode: ClipboardTreeSnapshotMode
  idMap: ClipboardTreeIdMapRow[]
  placement: ClipboardTreePlacement
  inserted: ClipboardTreeInsertedRows
  sourceRemoved: ClipboardTreeSourceRemoval | null
}
/**
 * One contiguous run of rows this command placed into ONE route's own row
 * order, with the stable neighbours it landed between (`null` = that owner's
 * head/tail).
 *
 * A row is always placed relative to stable IDs, never to a numeric index, so a
 * consumer holding a WINDOW of that route can place the run exactly when a
 * neighbour is inside its window and place nothing (never guess) when it is not.
 */
export interface ClipboardTreeProjectionRun {
  messageIds: string[]
  beforeMessageId: string | null
  nextMessageId: string | null
}

/**
 * One route's share of ONE committed tree clipboard command, produced by Main
 * from the same transaction that committed the rows.
 *
 * It is the projection delta of that route only — never a whole-route image:
 * the exact rows the command removed from that route's own order, the exact
 * runs it placed there (in route order), the rows that are mutable THROUGH that
 * route (owned by it, never inherited), and the canonical wires of the rows the
 * runs install. A consumer merges it into whatever window of that route it
 * already holds: removed rows leave, runs are spliced at their stable
 * neighbours, untouched rows stay, and no authority read is needed to keep the
 * remaining (possibly older) pages valid.
 *
 * Rows of another owner are never part of a route's delta even when they are
 * visible through an inheritance chain — a consumer that displays a descendant
 * route intersects `removedMessageIds` (those rows really are gone) and places
 * runs whose owner is on its own inheritance path, while mutability stays bound
 * to the owning route (`mutableMessageIds` is only meaningful for a consumer
 * whose displayed route IS `branchId`).
 */
export interface ClipboardTreeRouteProjection {
  topicId: string
  /** Owner route of this delta: null = main route, otherwise that branch. */
  branchId: string | null
  /** Rows of this route's own order that the command removed. */
  removedMessageIds: string[]
  /** Runs the command placed into this route's own order, in route order. */
  insertedRuns: ClipboardTreeProjectionRun[]
  /** Rows mutable through this route (owned by it) among the installed runs. */
  mutableMessageIds: string[]
  /** Canonical wires (with their `blocks` id arrays) of every installed run row. */
  messages: JsonObject[]
  /** Canonical block wires of every installed run row. */
  blocks: JsonObject[]
}

/**
 * @see IpcChannel.ChatDb_PasteClipboardTree
 *
 * `target.branchId` is explicitly required (null = main route) — a tree paste
 * never guesses its destination route. `mode: 'cut'` deletes the captured
 * source roots plus the included branch subtrees in the SAME Main transaction,
 * so a failed target insert leaves the source untouched.
 */
export interface PasteClipboardTreeRequest {
  mode: ClipboardTreeMode
  payload: ClipboardTreePayload
  target: ClipboardTreeTarget
}

/** @see IpcChannel.ChatDb_PasteClipboardTree */
export interface PasteClipboardTreeResponse extends FileCleanupResult {
  mode: ClipboardTreeMode
  targetTopicId: string
  targetBranchId: string | null
  sourceTopicId: string | null
  sourceBranchId: string | null
  insertedMessageIds: string[]
  insertedRootMessageIds: string[]
  insertedBranchIds: string[]
  insertedSegmentIds: string[]
  beforeMessageId: string | null
  nextMessageId: string | null
  deletedSourceMessageIds: string[]
  deletedSourceBranchIds: string[]
  idMap: ClipboardTreeIdMapRow[]
  /**
   * Route-scoped projection deltas of the SAME transaction: the target route's
   * placed runs (and, for a cut, every route that lost rows). A consumer merges
   * them into the windows it already holds instead of re-reading the route.
   */
  projections: ClipboardTreeRouteProjection[]
  snapshot: ClipboardTreeSnapshot
}

/**
 * @see IpcChannel.ChatDb_ReplayClipboardTree
 *
 * One tree copy/cut/delete is ONE undo entry covering both the target insert
 * (empty for delete) and (for cut/delete) the source removal. `undo` removes
 * the inserted rows and restores the source rows; `redo` re-inserts the same
 * generated IDs and removes the source rows again. Both directions compare the
 * current affected state with the snapshot first and fail closed with zero
 * writes on any conflict.
 */
export interface ReplayClipboardTreeRequest {
  direction: 'undo' | 'redo'
  snapshot: ClipboardTreeSnapshot
}

/** @see IpcChannel.ChatDb_ReplayClipboardTree */
export interface ReplayClipboardTreeResponse extends FileCleanupResult {
  direction: 'undo' | 'redo'
  mode: ClipboardTreeSnapshotMode
  targetTopicId: string
  sourceTopicId: string | null
  removedMessageIds: string[]
  removedBranchIds: string[]
  restoredMessageIds: string[]
  restoredBranchIds: string[]
  /** Route-scoped projection deltas of the SAME transaction (see the paste response). */
  projections: ClipboardTreeRouteProjection[]
}

/**
 * @see IpcChannel.ChatDb_DeleteClipboardTree
 *
 * Delete the selected owned messages of ONE explicit route together with the
 * branch subtrees anchored on them — the same source scope a tree cut would
 * remove, but without any target insert, clipboard write, or paste. `branchId`
 * is explicitly required (null = main route) so Main never guesses the route.
 * `groupIds` are the selected message IDs of that route.
 */
export interface DeleteClipboardTreeRequest {
  topicId: string
  branchId: string | null
  groupIds: string[]
}

/** @see IpcChannel.ChatDb_DeleteClipboardTree */
export interface DeleteClipboardTreeResponse extends FileCleanupResult {
  topicId: string
  branchId: string | null
  deletedMessageIds: string[]
  deletedBranchIds: string[]
  /**
   * Replay snapshot of the delete (`mode: 'delete'`, empty insert): undo
   * restores the removed rows, redo removes them again through the same
   * cut machinery.
   */
  snapshot: ClipboardTreeSnapshot
  /** Route-scoped projection deltas of the SAME transaction (see the paste response). */
  projections: ClipboardTreeRouteProjection[]
}

// ---------------------------------------------------------------------------
// Whole-topic snapshot DTOs (one-shot topic exports / knowledge)
// ---------------------------------------------------------------------------

/**
 * Payload projection of one whole-topic snapshot READ.
 *
 * Both values carry the SAME whole-route completeness (`'whole-topic'`); they
 * differ only in how much of each row is serialized:
 * - `'full'` (default when absent): complete message rows + all blocks.
 * - `'conversation-navigation'`: every effective-route message as an
 *   `{ id, role }` skeleton, user rows additionally carry their folded flag
 *   and ordered block ids, and blocks are narrowed to the navigation-consumed
 *   fields. Never a loaded projection, window, or context capability.
 */
export type FetchWholeTopicSnapshotProjection = 'full' | 'conversation-navigation'

/** @see IpcChannel.ChatDb_FetchWholeTopicSnapshot — additive READ for explicit whole-topic snapshot. */
export interface FetchWholeTopicSnapshotRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Payload projection; absent means `'full'` (complete rows). */
  projection?: FetchWholeTopicSnapshotProjection
}

/** Typed whole-topic snapshot metadata — distinct from window/answer-group/context-closure completeness. */
export interface FetchWholeTopicSnapshotMeta {
  /** Completeness is always 'whole-topic' — never masquerades as window/answer-group/context-closure. */
  completeness: 'whole-topic'
  /** Topic that was read. */
  topicId: string
  /** First returned message ID, or null when the topic has no messages. */
  firstMessageId: string | null
  /** Last returned message ID, or null when the topic has no messages. */
  lastMessageId: string | null
  /** Number of messages returned. */
  returnedCount: number
  /**
   * Authority folded member message IDs of the read topic (same semantics as
   * `FetchContextClosureMeta.foldedMessageIds`). Pre-anchor request paths use
   * this authoritative exclusion set instead of the renderer segment catalog.
   */
  foldedMessageIds: string[]
  /**
   * Payload projection this response was serialized as. Absent means `'full'`
   * (complete message/block rows); present means the narrowed
   * conversation-navigation payload over the same whole-route completeness.
   * Declared so the response contract can strictly validate the projection's
   * own key sets instead of accepting either shape silently.
   */
  projection?: 'conversation-navigation'
}

/** @see IpcChannel.ChatDb_FetchWholeTopicSnapshot */
export interface FetchWholeTopicSnapshotResponse {
  messages: JsonObject[]
  blocks: JsonObject[]
  snapshot: FetchWholeTopicSnapshotMeta
}

/**
 * One effective-route message row of the `'conversation-navigation'`
 * projection: a skeleton for every role (nearest-preceding-user / fork /
 * context-row resolution need all roles in route order), with user rows
 * carrying their ordered block ids and — only when folded — `folded: true`
 * (the persisted unfolded state is an absent key, never `false`).
 */
export type ConversationNavigationSnapshotMessage =
  | { id: string; role: 'user'; blocks: string[]; folded?: true }
  | { id: string; role: 'assistant' | 'system' }

/**
 * One block row of the `'conversation-navigation'` projection. Only the facts
 * the outline consumes are carried: type, main-text content, and — for FILE
 * rows — the attachment classification metadata (`file.type` / `file.ext`).
 * Filenames, paths, ids, urls and other overflow are never serialized.
 */
export interface ConversationNavigationSnapshotBlock {
  id: string
  messageId: string
  type: string | null
  content: string | null
  file?: { type?: string | null; ext?: string | null }
}

// ---------------------------------------------------------------------------
// Bounded naming/activity DTOs (automatic/manual naming + rate-limit authority)
// ---------------------------------------------------------------------------

/** @see IpcChannel.ChatDb_FetchTopicNamingContext — additive bounded READ for topic naming. */
export interface FetchTopicNamingContextRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
}

/** Authority topic naming metadata carried by the naming-context read. */
export interface FetchTopicNamingContextTopic {
  id: string
  name: string | null
  /** true = eligible for automatic naming; false/null = protected (absent reads disabled). */
  isAutoNamingEligible: boolean | null
}

/** Typed naming-context metadata — distinct from window/answer-group/context-closure/whole-topic completeness. */
export interface FetchTopicNamingContextMeta {
  /** Completeness is always 'naming-context' — never masquerades as 'whole-topic'. */
  completeness: 'naming-context'
  /** Topic that was read. */
  topicId: string
  /** Authority first message ID, or null when the topic has no messages. */
  firstMessageId: string | null
  /** Authority last message ID, or null when the topic has no messages. */
  lastMessageId: string | null
  /** Number of latest messages returned (latestMessages length, at most 5). */
  returnedLatestCount: number
}

/** @see IpcChannel.ChatDb_FetchTopicNamingContext */
export interface FetchTopicNamingContextResponse {
  topic: FetchTopicNamingContextTopic
  /** Exact authority message count (independent of windowing). */
  messageCount: number
  /** Authority first message wire, or null when the topic has no messages. */
  firstMessage: JsonObject | null
  /** Authority latest at most 5 messages in ASC order. */
  latestMessages: JsonObject[]
  /** Blocks owned by the returned messages (first + latest, deduplicated). */
  blocks: JsonObject[]
  naming: FetchTopicNamingContextMeta
}

/** @see IpcChannel.ChatDb_FetchTopicActivity — additive bounded READ for rate-limit checks. */
export interface FetchTopicActivityRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
}

/** Typed activity metadata — distinct from every message-carrying completeness. */
export interface FetchTopicActivityMeta {
  /** Completeness is always 'topic-activity'. */
  completeness: 'topic-activity'
  /** Topic that was read. */
  topicId: string
}

/** @see IpcChannel.ChatDb_FetchTopicActivity */
export interface FetchTopicActivityResponse {
  /** Exact authority message count (independent of windowing). */
  messageCount: number
  /** Authority latest message ID, or null when the topic has no messages. */
  latestMessageId: string | null
  /** Authority latest message createdAt, or null when empty/unset. */
  latestMessageCreatedAt: string | null
  activity: FetchTopicActivityMeta
}

/**
 * @see IpcChannel.ChatDb_FetchTopicMessageTimes — additive bounded READ:
 * per-topic latest message instant for topic-list ordering.
 */
export interface FetchTopicMessageTimesRequest {
  /** Explicit topics to summarize (deduplicated by Main; bounded). */
  topicIds: string[]
}

/**
 * One topic's authoritative latest message instant.
 *
 * `latestMessageAt` is the maximum REAL INSTANT of the `createdAt` of every
 * message visible in any route of this topic (main route + every branch
 * route, including a reference target's live foreign prefix). It is never
 * the authority sort tail, never `message.updatedAt`, and never a topic
 * `updatedAt`/`createdAt` value, and it is normalized to UTC ISO-8601 so
 * callers can order it directly. `null` means "no usable message time
 * exists" — the caller applies its own conservative fallback; Main never
 * fabricates a timestamp.
 */
export interface FetchTopicMessageTimesEntry {
  topicId: string
  latestMessageAt: string | null
}

/** Typed activity-family metadata for the batched message-time read. */
export interface FetchTopicMessageTimesMeta {
  /** Completeness is always 'topic-activity' (no messages/blocks cross the wire). */
  completeness: 'topic-activity'
  /** Exact number of distinct requested topic IDs. */
  requestedTopicCount: number
  /** Exact number of returned entries (requested topics that still exist). */
  returnedTopicCount: number
}

/** @see IpcChannel.ChatDb_FetchTopicMessageTimes */
export interface FetchTopicMessageTimesResponse {
  /**
   * One entry per requested topic that still exists; topics deleted between
   * the request and the read are omitted (never guessed, never fabricated).
   */
  topics: FetchTopicMessageTimesEntry[]
  messageTimes: FetchTopicMessageTimesMeta
}

// ---------------------------------------------------------------------------
// Standalone topic JSON data exchange (whole-logical-topic export/import)
// ---------------------------------------------------------------------------

/**
 * Standalone topic JSON export payload — ONE ENTIRE logical topic including
 * the main route plus ALL nested/sibling branches, messages/blocks,
 * segments/memberships, and file-reference index data.
 *
 * Deliberately excluded: attachment payloads (file bytes stay in the local
 * file catalog and are never copied), Dexie file-catalog rows, and
 * assistant/settings/provider credentials (topic/message assistant bindings
 * are stripped; the importer rebinds them to the target assistant).
 *
 * IDs below are source-stable references used only to preserve relationships
 * inside this payload (askId, anchorMessageId, branch parents, segment
 * membership, block parents). The importer allocates fresh IDs for the new
 * topic/messages/blocks/branches/segments/file references and remaps every
 * internal reference, so repeated imports stay fully disjoint.
 *
 * A referenced-history prefix is MATERIALIZED: the foreign effective prefix a
 * topic references (through its anchor) is embedded as target-MAIN-owned
 * snapshot rows, ahead of the topic's own main rows, exactly once — never a
 * live external reference. The snapshot is therefore standalone and portable;
 * import always produces an independent, target-owned, fully writable topic
 * with no live relationship and no foreign read-only permission.
 *
 * Entities carry their known fields plus opaque overflow keys (spread from
 * the stored `extra` JSON), preserved verbatim through the exchange.
 *
 * Not `extends JsonObject`: the additive optional `historySnapshot` makes the
 * payload's property set non-uniform (an optional key is not representable
 * under the strict `JsonObject` index signature), while the payload is still a
 * fully JSON-safe value validated at the IPC boundary.
 */
export interface TopicDataExportPayload {
  /** Format marker — always 'cherry-chat-topic-data'. Never renamed. */
  format: 'cherry-chat-topic-data'
  /** Schema version — currently 1. Unsupported versions fail before writes. */
  version: 1
  /** Export timestamp (ISO 8601). Informational only. */
  exportedAt: string
  /** Source topic metadata (identity/scope stripped; rebound on import). */
  topic: TopicDataExportTopic
  /** ALL owned messages across main + every branch (authority order). */
  messages: TopicDataExportMessage[]
  /** Blocks owned by the exported messages (authority order). */
  blocks: TopicDataExportBlock[]
  /** ALL branch nodes of the logical topic. */
  branches: TopicDataExportBranch[]
  /** Segments with ordered membership. */
  segments: TopicDataExportSegment[]
  /** File-reference index rows (identities/metadata only, no payloads). */
  fileReferences: TopicDataExportFileReference[]
  /**
   * Optional provenance of the referenced-history prefix embedded above.
   * Present only when the source topic is itself a reference target (an
   * ordinary topic and every pre-existing export omit it — backward
   * compatible). It records ONLY the snapshot posture, never a source id, a
   * live source name, or a source path:
   * - `materialized` — the foreign effective prefix was embedded as
   *   target-MAIN-owned snapshot rows (the export is standalone).
   * - `missing` — the referenced history's source was unavailable at export
   *   time, so only the surviving rows are embedded; the omission is recorded
   *   explicitly and never presented as complete.
   */
  historySnapshot?: TopicDataExportHistorySnapshot
}

/** Source topic metadata in a topic-data payload (no identity, no scope). */
export interface TopicDataExportTopic extends JsonObject {
  name: string | null
  createdAt: string | null
  updatedAt: string | null
}

/**
 * Source message in a topic-data payload.
 * `id`/`branchId`/`askId` are source-stable references for remapping.
 */
export interface TopicDataExportMessage extends JsonObject {
  id: string
  /** Owner route: null = main route, otherwise the source branch id. */
  branchId: string | null
  role: string | null
  content: string | null
  status: string | null
  /** Source-stable reference to a message id (remapped) or an opaque key (kept). */
  askId: string | null
  /** Scalar model name or a structured model object (overflow round-trip). */
  model: JsonValue
  modelId: string | null
  createdAt: string | null
  updatedAt: string | null
  sortOrder: number
}

/** Source block in a topic-data payload (`messageId` is remapped on import). */
export interface TopicDataExportBlock extends JsonObject {
  id: string
  messageId: string
  type: string | null
  /** Scalar content, or structured content (e.g. tool results) as an object. */
  content: JsonValue
  status: string | null
  createdAt: string | null
  updatedAt: string | null
  sortOrder: number
}

/** Source branch node in a topic-data payload (ids remapped on import). */
export interface TopicDataExportBranch extends JsonObject {
  id: string
  /** Null = forked from the main route, otherwise the source parent id. */
  parentBranchId: string | null
  /** Source-stable anchor reference; a dangling anchor preserves missing-anchor state. */
  anchorMessageId: string
  name: string | null
  createdAt: string | null
  updatedAt: string | null
}

/** Source segment in a topic-data payload (`messageIds` remapped on import). */
export interface TopicDataExportSegment extends JsonObject {
  id: string
  name: string | null
  messageIds: string[]
  createdAt: string | null
  updatedAt: string | null
  sortOrder: number
}

/**
 * Source file reference in a topic-data payload.
 * `blockId` is remapped on import; `fileId` is preserved verbatim as the
 * attachment identity (the file catalog itself is never copied).
 */
export interface TopicDataExportFileReference extends JsonObject {
  id: string
  blockId: string
  fileId: string
  fileName: string | null
  filePath: string | null
  fileType: string | null
  count: number | null
}

/**
 * Provenance of the referenced-history prefix embedded in a topic-data
 * payload.
 *
 * Deliberately minimal: it encodes the snapshot posture of the referenced
 * history and nothing else. No source topic/branch/anchor id, no live source
 * name, and no source path is recorded — the snapshot carries no live
 * dependency, so it stays portable and free of foreign identity.
 */
export interface TopicDataExportHistorySnapshot extends JsonObject {
  /** `materialized` = prefix embedded as own rows; `missing` = source unavailable. */
  status: 'materialized' | 'missing'
}

/** @see IpcChannel.ChatDb_ExportTopicData — snapshot ONE ENTIRE topic for standalone JSON export. */
export interface ExportTopicDataRequest {
  topicId: string
}

/** @see IpcChannel.ChatDb_ExportTopicData */
export interface ExportTopicDataResponse {
  payload: TopicDataExportPayload
}

/**
 * @see IpcChannel.ChatDb_ImportTopicData — create a new topic from a
 * standalone JSON payload under the target assistant. Always allocates fresh
 * IDs (no dedup/merge/overwrite); repeated imports intentionally duplicate.
 */
export interface ImportTopicDataRequest {
  /** Untrusted standalone payload (deep-validated in Main before any write). */
  payload: TopicDataExportPayload
  /** Target assistant that will own the new topic (rebinds topic/messages). */
  assistantId: string
}

/** @see IpcChannel.ChatDb_ImportTopicData */
export interface ImportTopicDataResponse {
  /** The newly created topic wire for the renderer projection. */
  topic: TopicWire
  messageCount: number
  blockCount: number
  branchCount: number
  segmentCount: number
  fileReferenceCount: number
}

// ---------------------------------------------------------------------------
// Command response DTOs
// ---------------------------------------------------------------------------

/** @see IpcChannel.ChatDb_FetchMessages */
export interface FetchMessagesResponse {
  messages: JsonObject[]
  blocks: JsonObject[]
}

/** @see IpcChannel.ChatDb_GetRawTopic */
export type GetRawTopicResponse = { id: string; messages: JsonObject[] } | null

// ---------------------------------------------------------------------------
// Segment command DTOs (Phase 5.1A)
// ---------------------------------------------------------------------------

/** @see IpcChannel.ChatDb_ListSegments */
export interface ListSegmentsRequest {
  topicId: string
  /**
   * Optional route qualification. Absent/null = the unqualified topic-level
   * catalog (every group of the topic, with full authoritative membership).
   * Present = additionally qualify each group against that effective route
   * (`route` on the wire), which is what a route-scoped caller — a branch
   * drawer, a route-bound surface — must use instead of inferring route
   * membership from its own loaded projection.
   */
  branchId?: BranchRouteId
}

/**
 * Route-qualified metadata of one group against the route a
 * {@link ListSegmentsRequest} addressed.
 *
 * The group's own `messageIds` stay the unqualified authoritative catalog
 * (cache authority for the whole topic); this block is the route-qualified
 * view and never rewrites the catalog.
 */
export interface SegmentRouteQualification {
  topicId: string
  /** Addressed route of the qualification: null = that topic's main route. */
  branchId: string | null
  /**
   * The group head (`headerMessageId`) resolves inside the addressed route's
   * effective sequence — the group is present, and therefore navigable, on
   * this route.
   */
  headerInRoute: boolean
  /**
   * The group head is owned by the addressed route (owner equality compares
   * topic id AND branch id). Only an owning route may change the group's
   * metadata or membership; a non-owner route may still read and navigate.
   */
  headerOwnedByRoute: boolean
  /**
   * Members of this group that also occur on the addressed route's effective
   * sequence, in ADDRESSED-ROUTE effective order (not catalog order). The
   * group's own `messageIds` remain the full catalog, so a route projection
   * can never masquerade as the cached authority.
   */
  routeMemberMessageIds: string[]
}

/** Wire shape for a segment with ordered messageIds. */
export interface SegmentWire {
  id: string
  topicId: string
  name: string | null
  messageIds: string[]
  /**
   * Stable identity of the group head: the member that was first when the
   * group was created. Persisted (`topic_segments.header_message_id`) and
   * never re-derived from a renderer window; membership changes never move
   * it, and only the head row leaving the group repairs it to the first
   * surviving member.
   *
   * `null` only for the authority wire of a group that does not exist (never
   * created with membership, or deleted because its membership became empty),
   * mirroring `firstMessageId`/`lastMessageId`.
   */
  headerMessageId: string | null
  /**
   * Owner of the group head, resolved by Main from the head row: the logical
   * topic the head message belongs to. Owner equality for group metadata and
   * membership mutations is computed against this value, never against the
   * caller's active route.
   */
  ownerTopicId: string
  /** Owner route of the group head; null = that topic's main route. */
  ownerBranchId: string | null
  /** Route-qualified view; present only when the list request addressed a route. */
  route?: SegmentRouteQualification
  /** Optional color bridged through SQLite extra overflow. */
  color?: string | null
  /**
   * RETIRED group-level collapse state. Message-group collapse no longer
   * affects context, so Main never emits this field and never persists it;
   * the declaration is kept only for wire-contract compatibility. Fold
   * participation is turn-level and comes from the context closure's
   * `foldedMessageIds`, never from a segment.
   */
  folded?: boolean
  createdAt: string | null
  updatedAt: string | null
  /** Authority catalog order from Main SQLite `topic_segments.sort_order` (dense 0..n-1). */
  sortOrder: number
  /** First message in authoritative ordered membership, null when empty. */
  firstMessageId: string | null
  /** Last message in authoritative ordered membership, null when empty. */
  lastMessageId: string | null
  /** Authoritative membership size; always equals messageIds.length. */
  messageCount: number
}

/** @see IpcChannel.ChatDb_ListSegments */
export type ListSegmentsResponse = SegmentWire[]

/** @see IpcChannel.ChatDb_UpsertSegment */
export interface UpsertSegmentRequest {
  segmentId: string
  topicId: string
  /** Addressed route: required, null = main route, non-empty branch id otherwise. */
  branchId: RequiredBranchRouteId
  name?: string | null
  /** Ordered message IDs for this segment. */
  messageIds: string[]
  /** Optional color stored in extra overflow. */
  color?: string | null
  /**
   * Folded presentation state (extra overflow); absent = unchanged, null clears
   * it, true folds. Restoring a snapshot must pass the snapshot's value so a
   * restore never silently re-enables folded context.
   */
  folded?: boolean | null
}

/** @see IpcChannel.ChatDb_UpsertSegment */
export type UpsertSegmentResponse = SegmentWire

/** @see IpcChannel.ChatDb_UpdateSegmentMetadata */
export interface UpdateSegmentMetadataRequest {
  segmentId: string
  /**
   * Addressed route of the mutation: required, null = main route. Main verifies
   * the group head's owner equals this route inside the same transaction; the
   * route is never inferred from the head's owner.
   */
  branchId: RequiredBranchRouteId
  /** Partial metadata patch. Absent keys unchanged, null clears field. */
  name?: string | null
  color?: string | null
  /** Folded presentation state (extra overflow); absent = unchanged, null clears it. */
  folded?: boolean | null
}

/** @see IpcChannel.ChatDb_UpdateSegmentMetadata */
export type UpdateSegmentMetadataResponse = SegmentWire

/** @see IpcChannel.ChatDb_DeleteSegment */
export interface DeleteSegmentRequest {
  segmentId: string
  /**
   * Addressed route: required, null = main route. Main verifies it equals the
   * group head's owner: a non-owner route may read and navigate the group but
   * never delete it.
   */
  branchId: RequiredBranchRouteId
}

/** @see IpcChannel.ChatDb_ReplaceSegmentMembership */
export interface ReplaceSegmentMembershipRequest {
  /** Addressed route: required, null = main route, non-empty branch id otherwise. */
  branchId: RequiredBranchRouteId
  segmentId: string
  /** Complete ordered message ID list. Empty deletes the segment per repo semantics. */
  messageIds: string[]
}

/** @see IpcChannel.ChatDb_ReplaceSegmentMembership */
export type ReplaceSegmentMembershipResponse = SegmentWire | null

// ---------------------------------------------------------------------------
// Message reorder command DTOs (Phase 5.1A)
// ---------------------------------------------------------------------------

/** @see IpcChannel.ChatDb_ReorderMessages */
export interface ReorderMessagesRequest {
  topicId: string
  /** Route owner: absent/null = main route reorder; non-null = that branch's owned-suffix reorder. */
  branchId?: BranchRouteId
  /** Complete ordered message ID list for the addressed route owner. */
  messageIds: string[]
}

/**
 * @see IpcChannel.ChatDb_ReorderAnswerGroup
 *
 * Additive semantic reorder: the renderer supplies ONLY the desired answer-group
 * order plus a stable anchor from that group. Main resolves the complete answer
 * group in the same SQLite transaction (topic exists; anchor belongs to topic,
 * role assistant, non-empty askId; full group = same-topic assistant messages
 * with equal askId in sort_order ASC, id ASC) and persists the group-slots
 * permutation atomically. No content/blocks cross the wire.
 */
export interface ReorderAnswerGroupRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Stable anchor belonging to the answer group (must be in orderedMessageIds). */
  anchorMessageId: string
  /** Desired complete ordered answer-group message IDs. */
  orderedMessageIds: string[]
}

/**
 * @see IpcChannel.ChatDb_ReorderAnswerGroup
 *
 * Main-authoritative answer-group reorder result. `orderedMessageIds` is the
 * Main final complete answer-group order (no content/blocks).
 */
export interface ReorderAnswerGroupResponse {
  topicId: string
  askId: string
  anchorMessageId: string
  /** Complete ordered answer-group message IDs in final authority order. */
  orderedMessageIds: string[]
}

// ---------------------------------------------------------------------------
// File reference query DTOs (Phase 5.1A, read-only)
// ---------------------------------------------------------------------------

/** Wire shape for a file reference entry. */
export interface FileReferenceWire {
  id: string
  blockId: string
  fileId: string
  fileName: string | null
  filePath: string | null
  fileType: string | null
  count: number | null
}

/** @see IpcChannel.ChatDb_ListFileRefsByFile */
export interface ListFileRefsByFileRequest {
  fileId: string
}

/** @see IpcChannel.ChatDb_ListFileRefsByFile */
export type ListFileRefsByFileResponse = FileReferenceWire[]

/** @see IpcChannel.ChatDb_CountFileRefsByFile */
export interface CountFileRefsByFileRequest {
  fileId: string
}

/** @see IpcChannel.ChatDb_CountFileRefsByFile */
export type CountFileRefsByFileResponse = number

/** @see IpcChannel.ChatDb_ListBlocksByFile */
export interface ListBlocksByFileRequest {
  fileId: string
}

/** @see IpcChannel.ChatDb_ListBlocksByFile */
export type ListBlocksByFileResponse = JsonObject[]

// ---------------------------------------------------------------------------
// Topic lifecycle DTOs (Phase 5.1B)
// ---------------------------------------------------------------------------

/** Wire shape for a topic entity. */
export interface TopicWire {
  id: string
  assistantId?: string | null
  name?: string | null
  /** Round-trips through topic extra overflow. */
  pinned?: boolean | null
  /** Round-trips through topic extra overflow. */
  prompt?: string | null
  /** Auto-naming eligibility (overflow): true = eligible, absent/false = protected. */
  isAutoNamingEligible?: boolean | null
  createdAt?: string | null
  updatedAt?: string | null
  deletedAt?: string | null
}

/** Structured result for operations that cascade file_references. */
export interface FileCleanupResult {
  /** Unique file IDs whose file_references were deleted by this operation. */
  affectedFileIds: string[]
  /**
   * Remaining reference count for each affected file after the mutation.
   * Callers use this to determine which files are safe to physically delete.
   */
  remainingReferenceCounts: Record<string, number>
}

/** @see IpcChannel.ChatDb_UpdateTopicMetadata */
export interface UpdateTopicMetadataRequest {
  topicId: string
  /** New name. null clears, absent = no change. */
  name?: string | null
  /** Pinned state (overflow). null clears, absent = no change. */
  pinned?: boolean | null
  /** Prompt (overflow). null clears, absent = no change. */
  prompt?: string | null
  /** Auto-naming eligibility (overflow). null clears, absent = no change. */
  isAutoNamingEligible?: boolean | null
  /**
   * Optional atomic preimage guard for automatic naming writes only.
   * Absent = no guard (manual paths). When present, Main compares the current
   * authority value inside the same transaction and returns the current wire
   * unchanged (graceful no-op, no sync intent, no updatedAt bump) on mismatch.
   * Null matches a null/absent authority value; it never creates metadata.
   */
  expectedName?: string | null
  /** Optional atomic preimage guard for auto-naming eligibility (same no-op semantics). */
  expectedIsAutoNamingEligible?: boolean | null
}

/** @see IpcChannel.ChatDb_UpdateTopicMetadata */
export type UpdateTopicMetadataResponse = TopicWire

/** @see IpcChannel.ChatDb_SoftDeleteTopic */
export interface SoftDeleteTopicRequest {
  topicId: string
  /** Current renderer topic name, persisted atomically with deletedAt. */
  name?: string | null
}

/** @see IpcChannel.ChatDb_RestoreTopic */
export interface RestoreTopicRequest {
  topicId: string
}

/**
 * @see IpcChannel.ChatDb_RestoreTopic
 *
 * The atomically restored topic, or null when no soft-deleted row existed
 * for the ID at command time (missing topic or not in trash). Callers must
 * dispatch only a returned row — never a separately listed one (LOCK-532).
 */
export type RestoreTopicResponse = TopicWire | null

/** @see IpcChannel.ChatDb_ListTrashTopics */
export interface ListTrashTopicsRequest {
  assistantId?: string
  limit?: number
  cursor?: string
}

/** @see IpcChannel.ChatDb_ListTrashTopics */
export interface ListTrashTopicsResponse {
  items: TopicWire[]
  nextCursor?: string
  hasMore: boolean
}

/** @see IpcChannel.ChatDb_HardDeleteTopic */
export interface HardDeleteTopicRequest {
  topicId: string
}

/** @see IpcChannel.ChatDb_HardDeleteTopic */
export interface HardDeleteTopicResponse extends FileCleanupResult {
  /** Exact topic IDs hard-deleted inside the authoritative transaction. Empty when none deleted. */
  deletedTopicIds: string[]
}

/** @see IpcChannel.ChatDb_PurgeExpiredTopics */
export interface PurgeExpiredTopicsRequest {
  /**
   * ISO 8601 timestamp. Topics with deletedAt < cutoffTimestamp are purged.
   * Generated by caller per LOCK-5113.
   */
  cutoffTimestamp: string
}

/** @see IpcChannel.ChatDb_PurgeExpiredTopics */
export interface PurgeExpiredTopicsResponse extends FileCleanupResult {
  /** Exact topic IDs purged inside the authoritative transaction. Empty when none purged. */
  deletedTopicIds: string[]
}

/**
 * @see IpcChannel.ChatDb_EmptyTrashTopics
 *
 * Empty an assistant's trash in ONE Main SQLite transaction over the topics
 * that are still soft-deleted at transaction time (LOCK-531). Never a
 * renderer-side list+loop of hard deletes.
 */
export interface EmptyTrashTopicsRequest {
  assistantId: string
}

/** @see IpcChannel.ChatDb_EmptyTrashTopics */
export interface EmptyTrashTopicsResponse extends FileCleanupResult {
  /** Exact topic IDs emptied inside the authoritative transaction. Empty when none deleted. */
  deletedTopicIds: string[]
}

export interface TransferTopicOwnershipRequest {
  topicId: string
  assistantId: string
}

export type TransferTopicOwnershipResponse = null

export interface ResetAssistantTopicsRequest {
  assistantId: string
  replacementTopicId: string
}

export interface ResetAssistantTopicsResponse {
  cleanup: FileCleanupResult
  replacementTopic: TopicWire
  /** Exact topic IDs hard-deleted inside the authoritative transaction (replacement excluded). Empty when none deleted. */
  deletedTopicIds: string[]
}

// ---------------------------------------------------------------------------
// Branch by stable anchor DTOs (S6.2c-1)
// ---------------------------------------------------------------------------

/** @see IpcChannel.ChatDb_BranchMessagesToTopic — Main-authoritative branch by stable anchor */
export interface BranchMessagesToTopicRequest {
  sourceTopicId: string
  /** Source route: absent/null = main route (sidebar Copy Topic); non-null = explicitly used in-chat branch route. */
  branchId?: BranchRouteId
  targetTopicId: string
  anchorMessageId: string
  assistantId?: string
}

/** @see IpcChannel.ChatDb_BranchMessagesToTopic */
export interface BranchMessagesToTopicResponse {
  messages: JsonObject[]
  blocks: JsonObject[]
}

// ---------------------------------------------------------------------------
// Topic-internal branches (local-only, no prefix cloning)
// ---------------------------------------------------------------------------
//
// `topics` contains only logical sidebar topics. `topic_branches` contains
// internal branch nodes inside one logical topic; `messages` stays owned by
// the logical topic_id with nullable branch_id (null = main route). A
// root/main route is addressed by `branchId = null` — no fake root row.
// Branch names live on the branch row; Topic.name stays the logical name.
// This creation path is the ONLY true-branch creation method; the legacy
// clone-prefix `branchMessagesToTopic` (Copy Topic) is unchanged.

/**
 * Read-only Main-derived inheritance boundary of one branch route: the fact
 * that decides where the fork boundary actually sits, expressed exactly as
 * route composition applies it.
 *
 * - `kind: 'message'` — the parent route composes `messageId` as the last
 *   inherited message (the original fork anchor while it still composes the
 *   parent route, otherwise the nearest surviving message before it).
 * - `kind: 'head'` — the branch inherits nothing, so its fork boundary is the
 *   history head of the parent route. `messageId` is null; no message id is
 *   ever invented for that position.
 *
 * The relation identity stays `TopicBranchWire.anchorMessageId`; this fact is
 * placement-only and is never a navigation or scroll message target.
 */
export interface BranchInheritedBoundary {
  kind: 'message' | 'head'
  messageId: string | null
}

/** Wire shape of one topic-internal branch node. */
export interface TopicBranchWire {
  id: string
  topicId: string
  /** Null for level-1 branches (parent route = main route). */
  parentBranchId: string | null
  anchorMessageId: string
  /**
   * Placement fact for the fork divider. Absent means unknown (e.g. a wire
   * captured before this fact existed): renderers then place a divider only
   * at a resident anchor message and never at the route head.
   */
  inheritedBoundary?: BranchInheritedBoundary
  name: string | null
  createdAt: string | null
  updatedAt: string | null
}

/**
 * @see IpcChannel.ChatDb_CreateBranch — create one internal branch node.
 *
 * The anchor must belong to the parent route's current effective route AND
 * be owned by the parent route (owner-only child-branch anchors; inherited
 * references — including the parent's own inherited fork anchor — reject).
 * Main parent accepts main-owned messages. Multi-level branches supported.
 * Returns the created node plus the effective wire of the new (empty-suffix)
 * route for projection.
 */
export interface CreateBranchRequest {
  topicId: string
  /** Parent route: absent/null = main route, non-null = that branch's route. */
  parentBranchId?: BranchRouteId
  anchorMessageId: string
  name?: string
}

/** @see IpcChannel.ChatDb_CreateBranch */
export interface CreateBranchResponse {
  branch: TopicBranchWire
  /** Effective wire messages of the new route (shared prefix + empty suffix). */
  messages: JsonObject[]
  blocks: JsonObject[]
  /**
   * Complete branch catalog from the same Main transaction (post-commit,
   * with the new branch's inherited boundary). The renderer publishes it
   * directly instead of re-reading `listBranches`.
   */
  branches: TopicBranchWire[]
}

/** @see IpcChannel.ChatDb_ListBranches */
export interface ListBranchesRequest {
  topicId: string
}

/** @see IpcChannel.ChatDb_ListBranches */
export interface ListBranchesResponse {
  topicId: string
  /** All branch nodes of the topic in (createdAt, id) order. Empty when never branched. */
  branches: TopicBranchWire[]
}

/** @see IpcChannel.ChatDb_RenameBranch */
export interface RenameBranchRequest {
  topicId: string
  branchId: string
  name: string
}

/** @see IpcChannel.ChatDb_RenameBranch */
export interface RenameBranchResponse {
  branch: TopicBranchWire
}

/**
 * @see IpcChannel.ChatDb_DeleteBranch — delete one branch subtree.
 *
 * Deletes the selected branch, all descendant branches, and only the
 * messages/blocks/file references owned by those branch IDs. Shared prefixes
 * and sibling branches survive. After deleting the last branch the topic is
 * indistinguishable from a never-branched topic.
 */
export interface DeleteBranchRequest {
  topicId: string
  branchId: string
}

/** @see IpcChannel.ChatDb_DeleteBranch */
export interface DeleteBranchResponse extends FileCleanupResult {
  /** Echo of the addressed logical topic (fail-closed publish guard). */
  topicId: string
  /**
   * Complete branch catalog from the same Main transaction (post-delete,
   * with advanced inherited boundaries). The renderer publishes it directly
   * instead of re-reading `listBranches`.
   */
  branches: TopicBranchWire[]
  /** Deleted branch IDs, subtree-root first. */
  deletedBranchIds: string[]
  /** Deleted owned message IDs. */
  deletedMessageIds: string[]
  /** Deleted owned block IDs. */
  deletedBlockIds: string[]
  /**
   * Operation-scoped history snapshot: every row this delete removed plus the
   * inheritance boundaries it advanced. Replay it back to Main (undo) to
   * restore the whole subtree atomically.
   */
  historySnapshot: BranchDeleteSnapshot
}

/**
 * Move selected whole turns to a newly created child branch.
 *
 * Purpose-specific ownership move: the selected continuous whole turns
 * (addressed by stable group IDs, expanded authoritatively by Main) change
 * owner from the source route to the newly created child branch. Stable IDs,
 * topic, blocks, file references, askId relations and contents are preserved.
 * The new branch anchors at the immutable preceding message. Ordinary
 * identity patch remains forbidden; no general reparent API.
 */
export interface MoveSelectedTurnsToNewBranchRequest {
  topicId: string
  /** Source route: absent/null = main route, non-null = that branch's route. */
  sourceBranchId?: BranchRouteId
  /** Selected whole-turn group IDs (askIds) in any order; Main expands authoritatively. */
  selectedGroupIds: string[]
  /**
   * Renderer-resolved stable message IDs for the selection in display order.
   * Mandatory exact-match guard: Main expands the groups over the complete
   * source route and requires this list to equal the expanded IDs in exact
   * order before any write. Cropped/orphan/incomplete turns or changed group
   * contents fail closed with zero writes (never silently move unseen rows).
   */
  expectedSelectedMessageIds: string[]
  name?: string
  /**
   * Optional renderer-owned context-window inheritance input.
   *
   * When present, Main resolves the DESTINATION route's context anchor inside
   * the same root transaction, against the PRE-MOVE source route (the
   * destination's inherited prefix plus the selection in its original
   * positions), and returns it as a fact in
   * {@link MoveSelectedTurnsToNewBranchResponse.resolvedContextAnchorGroupKey}.
   * A post-commit resolution would read the already-mutated source route and
   * silently fall back to the default window position.
   *
   * Main owns no assistant configuration: it only maps the renderer-supplied
   * index into the destination and reports the result; the renderer persists it.
   */
  contextAnchorInheritance?: MoveContextAnchorInheritanceInput
}

/**
 * Renderer-supplied context-window inheritance facts for a move.
 *
 * Both fields are renderer-owned persisted configuration, never chat
 * authority: `sourceAnchorGroupKey` is the source route's persisted anchor
 * (canonical turn group key) and `contextCount` is the assistant window size
 * at commit time (turns; null = unlimited).
 */
export interface MoveContextAnchorInheritanceInput {
  /** Source route anchor group key; null/absent = the source route has no anchor. */
  sourceAnchorGroupKey?: string | null
  /** Assistant default/initial window size in turns; null/absent = unlimited. */
  contextCount?: number | null
}

/**
 * @see IpcChannel.ChatDb_MoveSelectedTurnsToNewBranch
 */
export interface MoveSelectedTurnsToNewBranchResponse {
  branch: TopicBranchWire
  /** Stable IDs of the moved messages in display order. */
  movedMessageIds: string[]
  /** Preceding anchor message ID (the new branch anchor). */
  anchorMessageId: string
  /** Effective wire messages of the parent route after the move. */
  parentMessages: JsonObject[]
  parentBlocks: JsonObject[]
  /** Effective wire messages of the new branch route. */
  messages: JsonObject[]
  blocks: JsonObject[]
  /**
   * Complete branch catalog from the same Main transaction (post-move, with
   * the new branch's inherited boundary). The renderer publishes it directly
   * instead of re-reading `listBranches`.
   */
  branches: TopicBranchWire[]
  /**
   * Destination route context-window anchor resolved by Main inside the same
   * atomic move transaction (pre-move inheritance source).
   *
   * - non-empty string: the destination's inherited anchor group key;
   * - `null`: the destination route is empty, so it has no anchor (I-1);
   * - absent: Main was not asked to resolve it (no
   *   {@link MoveSelectedTurnsToNewBranchRequest.contextAnchorInheritance})
   *   or did not produce a fact — the caller must not invent one.
   *
   * Main never persists this value; it is a fact the renderer writes into its
   * own per-route anchor map.
   */
  resolvedContextAnchorGroupKey?: string | null
  /**
   * Source route context-window anchor repair resolved by Main inside the same
   * atomic move transaction.
   *
   * Present ONLY when the request supplied an active source anchor
   * ({@link MoveContextAnchorInheritanceInput.sourceAnchorGroupKey}) whose turn
   * was part of the moved selection, so the source route no longer holds it.
   * Main then applies the deterministic delete-transfer rule of the
   * context-window governance ADR §9 against the PRE-move and POST-move source
   * routes: the previous surviving older turn, the new first turn when the
   * deleted turn was the first one, or `null` when the source route became
   * empty (an empty route has no anchor).
   *
   * Absent means nothing moved: the request carried no active source anchor,
   * the key names no source turn, or the anchor still exists in the source
   * route. Callers must NOT rebuild or rewrite the source anchor in that case.
   */
  sourceContextAnchorTransfer?: MoveSourceContextAnchorTransfer
  /**
   * Operation-scoped history snapshot of this move (created branch row, moved
   * message IDs, the complete pre-move source owner order, and the
   * anchor-following ancestry change). Replay it back to Main to undo/redo the
   * move with the same identities.
   */
  historySnapshot: BranchMoveSnapshot
}

/** Deterministic source-route anchor transfer produced by a move. */
export interface MoveSourceContextAnchorTransfer {
  /** Source anchor group key as supplied with the request (pre-move truth). */
  fromGroupKey: string
  /**
   * Replacement source anchor group key, or `null` when the source route is
   * empty after the move (no anchor).
   */
  toGroupKey: string | null
}
/**
 * Operation-scoped branch history snapshot.
 *
 * A branch mutation returns the exact rows it changed; the same payload is
 * replayed back to Main in the opposite direction (undo → restore the before
 * state, redo → re-apply the after state). Rows are the persisted authority
 * shape (camelCase columns + decoded `overflow`), so a restore is verbatim and
 * needs no schema migration, no persisted journal, and no generic recovery
 * subsystem: history lives in the renderer's in-memory session stack.
 *
 * Every replay is guarded inside one Main transaction: the current state must
 * still match the side the direction starts from, otherwise the command fails
 * closed with zero writes (concurrent, unrelated edits are never overwritten).
 */
export interface BranchHistoryRow {
  id: string
  parentBranchId: string | null
  anchorMessageId: string
  name: string | null
  createdAt: string | null
  updatedAt: string | null
  /** Overflow columns decoded from `extra` (round-tripped verbatim). */
  overflow: JsonObject
}

/** One persisted message row captured for a branch history replay. */
export interface BranchHistoryMessageRow {
  id: string
  topicId: string
  branchId: string | null
  role: string | null
  content: string | null
  status: string | null
  askId: string | null
  model: string | null
  modelId: string | null
  assistantId: string | null
  createdAt: string | null
  updatedAt: string | null
  sortOrder: number
  overflow: JsonObject
}

/** One persisted message-block row captured for a branch history replay. */
export interface BranchHistoryBlockRow {
  id: string
  messageId: string
  type: string | null
  content: string | null
  status: string | null
  createdAt: string | null
  updatedAt: string | null
  sortOrder: number
  overflow: JsonObject
}

/** One persisted file-reference row captured for a branch history replay. */
export interface BranchHistoryFileReferenceRow {
  id: string
  blockId: string
  fileId: string
  fileName: string | null
  filePath: string | null
  fileType: string | null
  count: number | null
  overflow: JsonObject
}

/**
 * One persisted segment row plus its ordered membership, captured only when a
 * branch delete actually touched the segment (membership is topic-scoped, so a
 * deleted branch message can shrink or empty a surviving segment).
 */
export interface BranchHistorySegmentRow {
  id: string
  name: string | null
  createdAt: string | null
  updatedAt: string | null
  sortOrder: number
  headerMessageId: string | null
  overflow: JsonObject
  memberIds: string[]
}

/**
 * Post-delete state of one touched segment, captured by Main inside the delete
 * transaction.
 *
 * Undo restores the recorded pre-delete membership only while the live segment
 * still looks exactly like the delete left it: a segment the user has since
 * re-membered, re-headed, renamed, reordered, or deleted is newer state, so the
 * replay fails closed with zero writes instead of overwriting it. `exists:
 * false` records the segments the delete emptied (and therefore removed).
 */
export interface BranchHistorySegmentStateRow {
  id: string
  exists: boolean
  name: string | null
  sortOrder: number | null
  headerMessageId: string | null
  memberIds: string[]
}

export type BranchOperationKind = 'create' | 'rename' | 'move' | 'delete'

/** Direction of a replay: `undo` restores the before state, `redo` the after state. */
export type BranchOperationDirection = 'undo' | 'redo'

/** Create one branch row: undo removes it, redo re-inserts it verbatim. */
export interface BranchCreateSnapshot {
  kind: 'create'
  branch: BranchHistoryRow
}

/** Rename one branch row: undo/redo swap the recorded names. */
export interface BranchRenameSnapshot {
  kind: 'rename'
  branchId: string
  beforeName: string | null
  afterName: string | null
}

/**
 * Move whole turns into a newly created child branch.
 *
 * `sourceOrderBefore` is the complete source-route owner order before the move
 * (moved rows included), which is exactly what undo restores and redo re-splits
 * deterministically. `reparented` carries the anchor-following ancestry change
 * of every branch whose anchor message took part in the move.
 */
export interface BranchMoveSnapshot {
  kind: 'move'
  branch: BranchHistoryRow
  sourceBranchId: string | null
  movedMessageIds: string[]
  sourceOrderBefore: string[]
  reparented: Array<{ branchId: string; parentBefore: string | null; parentAfter: string }>
}

/**
 * Delete one branch subtree.
 *
 * Carries every row the delete removed (branch rows root-first, owned
 * messages/blocks/file references, touched segments plus the topic segment
 * order), the post-delete state of each touched segment, and the inheritance
 * boundaries the delete advanced. Undo restores all of it in one transaction,
 * but only while the touched segments still hold the state the delete left;
 * redo re-runs the deterministic subtree delete.
 */
export interface BranchDeleteSnapshot {
  kind: 'delete'
  rootBranchId: string
  branches: BranchHistoryRow[]
  messages: BranchHistoryMessageRow[]
  blocks: BranchHistoryBlockRow[]
  fileReferences: BranchHistoryFileReferenceRow[]
  segments: BranchHistorySegmentRow[]
  /**
   * Main-captured post-delete state of every segment in `segments`, in the same
   * order: the undo guard that keeps a newer membership/head/name/order edit (or
   * a later segment delete) from being overwritten.
   */
  segmentsAfter: BranchHistorySegmentStateRow[]
  segmentOrder: string[]
  boundaries: InheritanceBoundarySnapshot[]
}

export type BranchOperationSnapshot =
  | BranchCreateSnapshot
  | BranchRenameSnapshot
  | BranchMoveSnapshot
  | BranchDeleteSnapshot

/**
 * @see IpcChannel.ChatDb_ReplayBranchOperation
 *
 * Replay one recorded branch operation in the requested direction. The
 * `topicId` is the logical topic the snapshot belongs to; the snapshot is the
 * exact Main-produced payload from the original mutation.
 */
export interface ReplayBranchOperationRequest {
  topicId: string
  direction: BranchOperationDirection
  snapshot: BranchOperationSnapshot
}

/** @see IpcChannel.ChatDb_ReplayBranchOperation */
export interface ReplayBranchOperationResponse {
  topicId: string
  kind: BranchOperationKind
  direction: BranchOperationDirection
  /** Branch rows removed by this replay (empty when none). */
  branchIds: string[]
  /** Message rows removed by this replay (empty when none). */
  messageIds: string[]
}

// ---------------------------------------------------------------------------
// Cross-topic history references (local-only, live shared prefix)
// ---------------------------------------------------------------------------
//
// A history reference is a topic-level relation: the target topic's effective
// route begins with a LIVE stable-ID prefix of a source topic's effective
// route (through a precise anchor message). The foreign prefix is read-only
// and never copied (canonical source IDs/topicId are preserved); the target
// owns its own writable suffix. The relation is local-only (like true
// branches) and never rides the sync channel. A missing/removed source
// (soft/hard delete, branch removal, missing endpoint) yields status 'missing'
// with the prefix omitted; the target topic and its suffix survive.

/** Wire shape of one history-reference relation (topic-level). */
export interface TopicReferenceWire {
  targetTopicId: string
  sourceTopicId: string
  /** Source route: null = source main route. */
  sourceBranchId: string | null
  /** Precise endpoint stable ID in the source route. */
  anchorMessageId: string
  /** Live authoritative source topic name (never copied). Null when source is gone. */
  sourceName: string | null
  createdAt: string | null
  updatedAt: string | null
}

/**
 * @see IpcChannel.ChatDb_CreateReferencedTopic
 *
 * Atomically create a new target topic plus its history-reference relation to
 * a source route through a precise anchor (Reference/Copy: the Reference
 * variant). The source effective route and anchor are validated in the same
 * transaction; a failure leaves no orphan topic. The target topic is
 * local-only (its foreign prefix is not representable in sync).
 */
export interface CreateReferencedTopicRequest {
  sourceTopicId: string
  /** Source route: absent/null = source main route. */
  branchId?: BranchRouteId
  targetTopicId: string
  anchorMessageId: string
  assistantId?: string
  /** Target topic display name; never copied from the source. */
  name?: string
}

/** @see IpcChannel.ChatDb_CreateReferencedTopic */
export interface CreateReferencedTopicResponse {
  topicId: string
  reference: TopicReferenceWire
  /** Effective wire of the new route (foreign prefix + empty owned suffix). */
  messages: JsonObject[]
  blocks: JsonObject[]
}

/**
 * History-reference metadata exposed on windowed reads for a target topic.
 *
 * A reference target's history is a live, read-only prefix: the captured
 * source route through its endpoint, itself possibly carrying its own
 * referenced history. `layers` reports every materialized reference layer of
 * that chain so each boundary can be shown as its own divider; the fields
 * above describe the topic's own (nearest) relation and are mirrored as
 * `layers[0]`.
 *
 * `status` is 'missing' when the source topic/branch/anchor is gone (soft or
 * hard delete, branch removal, missing endpoint): the prefix is omitted while
 * the target topic and its own suffix survive. `boundaryMessageId` is the last
 * materialized message of this relation's history (the divider boundary), or
 * null when missing.
 */
export interface HistoryReferenceMeta {
  sourceTopicId: string
  sourceBranchId: string | null
  anchorMessageId: string
  /** Live authoritative source topic name; null when source is gone. */
  sourceName: string | null
  status: 'available' | 'missing'
  /** Stable ID of the last foreign-prefix message (divider boundary); null when missing. */
  boundaryMessageId: string | null
  /**
   * Materialized reference layers of this topic's history, nearest first
   * (`layers[0]` is this topic's own relation and mirrors the fields above).
   * A deeper layer is present only while its own boundary message is
   * materialized in the addressed route, so an upstream boundary beyond a
   * captured endpoint is never invented. Absent for ordinary topics and for
   * single-level history whose boundary is not materialized (the fields above
   * remain the authority in that case).
   */
  layers?: HistoryReferenceChainLayer[]
}

/**
 * One layer of a reference target's materialized history chain.
 *
 * The layer's `targetTopicId` is the topic that owns the relation (one relation
 * per target topic), so it is the stable, unique layer identity. Read-only
 * derived metadata: the persisted relation wire (`TopicReferenceWire`) remains
 * the single durable relation row, never a chain.
 */
export interface HistoryReferenceChainLayer extends HistoryReferenceMeta {
  targetTopicId: string
}

// ---------------------------------------------------------------------------
// S6.2c-2: insert after stable anchor (additive, Main-authoritative)
// ---------------------------------------------------------------------------

/**
 * @see IpcChannel.ChatDb_InsertMessagesAfterAnchor — Main-authoritative insert after stable anchor
 *
 * One atomic Main transaction:
 * - Validates topic exists, anchor belongs to the addressed effective route.
 * - Owned anchor: group-tail index inside the route owner rows (established behavior).
 * - Inherited (ancestor-reference) anchor on a branch route: allowed ONLY when
 *   the anchor ID exactly equals the addressed branch's immutable
 *   anchorMessageId (fork-boundary exception); durable insert at the START of
 *   the branch owned suffix (index 0), so the effective order is ancestor
 *   prefix through branch anchor, then new rows, then the previous suffix.
 *   Older ancestor references reject fail-closed with zero writes.
 *   Main-route inherited anchors cannot occur (main has no ancestors);
 *   main inserts keep owned group-tail behavior.
 * - Resolves ordered authority messages sort_order ASC, id ASC.
 * - Advances past contiguous assistant messages with same non-empty ask_id as anchor
 *   (group-tail insertion) when anchor is an owned assistant with askId.
 * - Inserts supplied entries atomically with existing dense-order logic.
 * No numeric insertIndex in request.
 */
export interface InsertMessagesAfterAnchorRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  afterMessageId: string
  /** Ordered entries to insert. Inserted after anchor/group tail in array order. */
  entries: MessageBlockEntry[]
}

/** @see IpcChannel.ChatDb_InsertMessagesAfterAnchor */
export interface InsertMessagesAfterAnchorResponse extends FileCleanupResult {
  /** Echo of the request topic. */
  topicId: string
  /** Normalized addressed route (null = main route). */
  branchId: string | null
  /** Echo of the request anchor. */
  afterMessageId: string
  /** Canonical post-write wire for truly inserted messages (request order). Empty when pure patch. */
  insertedMessages: JsonObject[]
  /** Canonical post-write wire for blocks under truly inserted messages (authority block order). */
  insertedBlocks: JsonObject[]
  /** Stable IDs of truly inserted messages (request order; matches insertedMessages ids). */
  insertedMessageIds: string[]
  /** Stable IDs of pre-existing rows patched in this command (no reorder). Disjoint from inserted. */
  patchedMessageIds: string[]
  /**
   * Post-insert effective-route predecessor of the inserted run (stable ID),
   * or null when the run starts the effective route.
   */
  beforeMessageId: string | null
  /**
   * Post-insert effective-route successor of the inserted run (stable ID),
   * or null when the run ends the effective route or when nothing was inserted.
   */
  nextMessageId: string | null
  /**
   * Main-authoritative mutability delta for this command: the inserted owned
   * IDs mutable through the addressed route. Renderer unions same-route only;
   * never infers from branchId.
   */
  mutableMessageIds: string[]
  /**
   * Main-minted initial-generation attempts for genuinely inserted
   * ASSISTANT rows, in insertion order (absent when no assistant row was
   * genuinely inserted). Patched pre-existing rows never appear here.
   */
  attempts?: ResendAttemptMapping[]
}

// ---------------------------------------------------------------------------
// Compound mutation DTOs (Phase 5.1B)
// ---------------------------------------------------------------------------

/** An ordered message+blocks entry for compound batch operations. */
export interface MessageBlockEntry {
  /** Full message entity as JSON. Must contain at least `id`. */
  message: JsonObject
  /** Full block entities as JSON. Each must contain `id` and `messageId`. */
  blocks: JsonObject[]
}

/** @see IpcChannel.ChatDb_CloneMessagesToTopic */
export interface CloneMessagesToTopicRequest {
  targetTopicId: string
  /** Route owner inside the target topic: absent/null = main route. */
  branchId?: BranchRouteId
  assistantId?: string
  /** Ordered entries to insert. Messages are appended in array order. */
  entries: MessageBlockEntry[]
}

/** @see IpcChannel.ChatDb_CloneMessagesToTopic */
export type CloneMessagesToTopicResponse = null

/** @see IpcChannel.ChatDb_ResetMessagesForResend */
export interface ResetMessagesForResendRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Complete message payloads to reset or insert. */
  messages: MessageBlockEntry[]
  /** Block IDs to delete as part of the reset. */
  blockIdsToDelete: string[]
}

/**
 * Strict model snapshot for semantic resend/regenerate commands.
 *
 * Carries the renderer `Model` wire shape as JSON-only data without importing
 * renderer types (shared stays dependency-free). All four fields are required
 * and non-empty on the wire: `id` is persisted as `modelId`, the full object
 * is round-tripped through the message `model` overflow slot. Extra JSON keys
 * (capabilities, pricing, etc.) are allowed and preserved verbatim.
 * No `undefined` own properties on the wire.
 */
export interface SemanticModelSnapshot extends JsonObject {
  /** Stable model id (also persisted as `modelId`). */
  id: string
  /** Provider id (renderer `Model.provider`). */
  provider: string
  /** Model display name (renderer `Model.name`). */
  name: string
  /** Model group (renderer `Model.group`). */
  group: string
}

/**
 * @see IpcChannel.ChatDb_ResendUserMessages
 *
 * Semantic resend: renderer supplies only stable IDs + assistant/model
 * snapshots. Main resolves the full assistant answer group (`askId==userId`)
 * in the same SQLite transaction from authority `listByTopic` order.
 */
export interface ResendUserMessagesRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Stable user message being resent. */
  userMessageId: string
  /** Owning assistant for newly created group members. */
  assistantId: string
  /** Current assistant model snapshot (used for create + single-no-mention reset). */
  currentModel: SemanticModelSnapshot
}

/**
 * @see IpcChannel.ChatDb_RegenerateAssistantMessage
 *
 * Semantic regenerate: renderer supplies only the selected assistant stable
 * ID. Main validates selected/askId/authority user and resets only selected.
 * `currentModel` is optional: absent is legal and Main ignores it when the
 * selected message carries a truthy `modelId` (self-model path). Main
 * requires/uses it only when selected lacks `modelId`; that missing-model
 * case without `currentModel` fails closed (typed conflict).
 */
export interface RegenerateAssistantMessageRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Stable assistant message to regenerate. */
  assistantMessageId: string
  /** Owning assistant (used only when selected has no truthy `modelId`). */
  assistantId: string
  /** Current assistant model snapshot (fallback when selected lacks `modelId`). Absent = self-model path. */
  currentModel?: SemanticModelSnapshot
}

/**
 * @see IpcChannel.ChatDb_ResendUserMessages
 * @see IpcChannel.ChatDb_RegenerateAssistantMessage
 *
 * Shared semantic resend/regenerate response. `executionMessages` is the
 * post-write wire (`MessageBlockEntry[]` in authority execution order, each
 * entry `blocks` normally `[]`); `attempts` maps exactly one entry per
 * execution message. `createdMessageIds` marks Main-created members so the
 * renderer can conditionally inject only when the authority user is currently
 * loaded. All wire values are JSON-safe with no `undefined` own properties.
 */
export interface SemanticResendResponse extends FileCleanupResult {
  /** Echo of the request topic. */
  topicId: string
  /** Normalized addressed route (null = main route). */
  branchId: string | null
  /** Authority user id (`askId` shared by all execution messages). */
  askId: string
  /** Authority user message wire (pre-reset, with `blocks` id array). */
  userMessage: JsonObject
  /** Authority user blocks wire (pre-reset, full block entities). */
  userBlocks: JsonObject[]
  /** Post-write execution entries in authority execution order. */
  executionMessages: MessageBlockEntry[]
  /** All removed original block IDs from reset existing messages. */
  removedBlockIds: string[]
  /** Subset of execution message IDs created by Main in this transaction. */
  createdMessageIds: string[]
  /**
   * Main-authoritative mutability delta for this command: the created owned
   * IDs mutable through the addressed route (always a subset of
   * `createdMessageIds`). Renderer unions same-route only; never infers
   * from branchId.
   */
  mutableMessageIds: string[]
  /** Per-message attempt mapping, exactly one entry per execution message. */
  attempts: ResendAttemptMapping[]
}

/**
 * @see IpcChannel.ChatDb_ResetMessagesForResend
 *
 * Existing file-cleanup facts plus the Main-authoritative per-message attempt
 * mapping. Each mapping entry is strictly closed
 * (only messageId + attemptId + attemptRevision + attemptEpoch). IpcChannel string unchanged.
 */
export interface ResetMessagesForResendResponse extends FileCleanupResult {
  /** Per-message attempt mapping, one entry per reset message (strictly closed entries). */
  attempts: ResendAttemptMapping[]
}

/** @see IpcChannel.ChatDb_DeleteMessagesWithSegments */
export interface DeleteMessagesWithSegmentsRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  messageIds: string[]
}

/** @see IpcChannel.ChatDb_DeleteMessagesWithSegments */
export type DeleteMessagesWithSegmentsResponse = FileCleanupResult

/** @see IpcChannel.ChatDb_DeleteMessagesWithDependents */
export interface DeleteMessagesWithDependentsRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Stable root message IDs; non-empty, unique. Main expands user dependents. */
  messageIds: string[]
}

/**
 * One authority-generated restore entry: full message + owned blocks as JSON.
 */
export interface DeleteMessagesWithDependentsRestoreEntry {
  /** Full message entity as JSON. */
  message: JsonObject
  /** Full block entities owned by the message as JSON. */
  blocks: JsonObject[]
}

/**
 * One authority-generated ordered contiguous restore group.
 *
 * Groups partition the expanded deletion set into maximal contiguous runs in
 * pre-delete authority order (`sort_order ASC, id ASC`), so multiple
 * non-contiguous selections restore without reordering. `positionIndex` is
 * the pre-delete authority index of the group's first entry (fallback when
 * the anchor is gone); `anchorMessageId` is the first surviving message
 * after the run (null when the run reaches the topic tail).
 */
export interface DeleteMessagesWithDependentsRestoreGroup {
  entries: DeleteMessagesWithDependentsRestoreEntry[]
  positionIndex: number
  anchorMessageId: string | null
}
/**
 * Authority relation that owns one inheritance boundary.
 *
 * - `branch`: a topic-internal branch node; `id` is the branch ID and its
 *   boundary is `anchorMessageId` on the parent route.
 * - `reference`: a cross-topic history reference; `id` is the target topic ID
 *   and its boundary is `anchorMessageId` on the captured source route.
 */
export type InheritanceBoundaryKind = 'branch' | 'reference'

/**
 * One inheritance boundary that a delete actually moved.
 *
 * Main captures these inside the same delete transaction, so the pair is the
 * pre-delete boundary (`anchorMessageId`, the undo restore target) and the
 * post-delete boundary the delete moved it to (`expectedAnchorMessageId`, the
 * compare-and-set expectation). A boundary the delete left untouched (no
 * surviving predecessor) produces no entry — nothing to restore.
 */
export interface InheritanceBoundarySnapshot {
  kind: InheritanceBoundaryKind
  /** Branch ID (`branch`) or reference target topic ID (`reference`). */
  id: string
  /** Boundary anchor before the delete (restore target for undo). */
  anchorMessageId: string
  /** Boundary anchor after the delete (undo applies only while it still holds). */
  expectedAnchorMessageId: string
}

/**
 * Outcome of one requested boundary restore, reported by Main.
 *
 * `restored: false` is never an error and never a silent success: the relation
 * row is gone (`missing`) or its anchor no longer equals the recorded
 * post-delete value (`changed`), so the newer state wins and nothing is
 * recreated or overwritten.
 */
export interface InheritanceBoundaryRestoreResult {
  kind: InheritanceBoundaryKind
  id: string
  anchorMessageId: string
  restored: boolean
  skipReason?: 'missing' | 'changed'
}
/**
 * @see IpcChannel.ChatDb_DeleteMessagesWithDependents
 *
 * Semantic plural deletion resolved by Main authority. Extends the
 * file-cleanup facts with the exact expanded deletion set plus the pre/post
 * user group keys, the post-delete segment catalog, authority-generated
 * restore groups, and pre-delete affected segment snapshots, so the renderer
 * can converge loaded projection, anchor, segments, and undo without reading
 * a window-derived cascade.
 */
export interface DeleteMessagesWithDependentsResponse extends FileCleanupResult {
  /** Echo of the request topic. */
  topicId: string
  /** Normalized addressed route (null = main route). */
  branchId: string | null
  /** Complete topic branch catalog after deletion (same transaction; empty when never branched). */
  branches: TopicBranchWire[]
  /** Actual expanded message IDs deleted (authority order: sort_order ASC, id ASC). */
  deletedMessageIds: string[]
  /** Block IDs owned by the deleted messages (ordered by message then block order). */
  deletedBlockIds: string[]
  /** Stable user message IDs before deletion (authority order). */
  previousUserMessageIds: string[]
  /** Stable user message IDs after deletion (authority order). */
  remainingUserMessageIds: string[]
  /** Complete topic segment catalog after deletion. */
  segments: SegmentWire[]
  /** Authority-generated ordered contiguous restore groups for undo. */
  restoreGroups: DeleteMessagesWithDependentsRestoreGroup[]
  /** Pre-delete full snapshots of segments intersecting the deleted set. */
  segmentSnapshots: SegmentWire[]
  /**
   * Inheritance boundaries this delete actually moved (branch anchors and
   * cross-topic reference endpoints), captured pre/post inside the same
   * transaction. Empty when no boundary was affected.
   */
  boundarySnapshots: InheritanceBoundarySnapshot[]
}

/** @see IpcChannel.ChatDb_PasteMessagesToTopic */
export interface PasteMessagesToTopicRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Ordered entries to insert. Inserted at insertIndex in array order. */
  entries: MessageBlockEntry[]
  /** Position to insert at (zero-based). Absent = append at end. */
  insertIndex?: number
}

/** @see IpcChannel.ChatDb_PasteMessagesToTopic */
export type PasteMessagesToTopicResponse = FileCleanupResult

// ---------------------------------------------------------------------------
// Insert message groups DTOs (stable insertion intents, Main-authoritative)
// ---------------------------------------------------------------------------

/**
 * Stable insertion intent for one message group.
 *
 * - `after-group-tail`: insert after the complete logical group containing
 *   `messageId` (user anchor advances through all assistants whose askId
 *   equals the user ID; assistant anchor advances through all assistants
 *   with its askId, including non-contiguous members).
 * - `before-message`: insert immediately before the surviving `messageId`.
 * - `topic-tail`: append at the topic tail.
 */
export type InsertMessageGroupIntent =
  | { kind: 'after-group-tail'; messageId: string }
  | { kind: 'before-message'; messageId: string }
  | { kind: 'topic-tail' }

/**
 * One ordered group for `insert-message-groups`: entries plus exactly one
 * stable insertion intent.
 */
export interface InsertMessageGroup {
  /** Ordered entries to insert. Inserted at the resolved intent in array order. */
  entries: MessageBlockEntry[]
  /** Exactly one stable insertion intent (discriminated union). */
  intent: InsertMessageGroupIntent
}

/** @see IpcChannel.ChatDb_InsertMessageGroups */
export interface InsertMessageGroupsRequest {
  topicId: string
  /** Route owner: absent/null = main route, non-null = that branch's effective route. */
  branchId?: BranchRouteId
  /** Ordered groups to insert atomically in array order. */
  groups: InsertMessageGroup[]
  /**
   * Inheritance boundaries to restore inside the SAME insertion transaction
   * (undo of a delete that moved them). Newest authority state wins: an item
   * applies only while its relation still exists, its current anchor equals
   * `expectedAnchorMessageId`, and `anchorMessageId` is one of the messages
   * this command actually inserts. Anything else is skipped — a boundary is
   * never recreated and never overwritten.
   *
   * Absent/empty = ordinary insertion with no boundary effect.
   */
  boundaryRestores?: InheritanceBoundarySnapshot[]
}

/**
 * One committed insertion run for `insert-message-groups`.
 *
 * Each entry corresponds to one request group in request order. Placement
 * follows the existing `InsertMessagesAfterAnchor` convention: stable
 * neighbors in post-insert effective order, never numeric indexes.
 */
export interface InsertMessageGroupsGroupResult {
  /** Stable IDs of truly inserted messages for this group (request order). */
  insertedMessageIds: string[]
  /**
   * Post-insert effective-route predecessor of this group's run (stable ID),
   * or null when the run starts the effective route.
   */
  beforeMessageId: string | null
  /**
   * Post-insert effective-route successor of this group's run (stable ID),
   * or null when the run ends the effective route.
   */
  nextMessageId: string | null
}

/**
 * @see IpcChannel.ChatDb_InsertMessageGroups
 *
 * Main-issued typed batch insertion acknowledgment. Main stamps every
 * inserted row with the normalized addressed route and publishes the exact
 * final committed canonical wires plus capability; no empty guessed
 * acknowledgments. `insertedMessageIds` matches `insertedMessages` ids in
 * flat request-group concatenated order; `groups` carries per-group stable
 * placement in request order so multi-group restores preserve their
 * pre-delete relation. `mutableMessageIds` is the authoritative capability
 * delta (always a subset of `insertedMessageIds`; all fresh own rows today).
 * A failure publishes nothing.
 */
export interface InsertMessageGroupsResponse extends FileCleanupResult {
  /** Echo of the request topic. */
  topicId: string
  /** Normalized addressed route (null = main route). */
  branchId: string | null
  /** Complete topic branch catalog after insertion (same transaction; empty when never branched). */
  branches: TopicBranchWire[]
  /** Canonical post-write wire for truly inserted messages (flat request-group order). */
  insertedMessages: JsonObject[]
  /** Canonical post-write wire for blocks under truly inserted messages (authority block order). */
  insertedBlocks: JsonObject[]
  /** Stable IDs of truly inserted messages (flat request-group order; matches insertedMessages ids). */
  insertedMessageIds: string[]
  /**
   * Main-authoritative mutability delta for this command: the inserted owned
   * IDs mutable through the addressed route. Renderer unions same-route only;
   * never infers from branchId.
   */
  mutableMessageIds: string[]
  /** Per-group committed runs in request order with stable placement. */
  groups: InsertMessageGroupsGroupResult[]
  /**
   * One outcome per requested boundary restore, in request order (empty when
   * the request carried none). Restores are applied inside the same insertion
   * transaction; a skipped item reports why and changed nothing.
   */
  boundaryRestores: InheritanceBoundaryRestoreResult[]
}

// ---------------------------------------------------------------------------
// Search command DTOs (Phase 5.1B-2)
// ---------------------------------------------------------------------------

/** @see IpcChannel.ChatDb_SearchMessages */
export interface SearchMessagesRequest {
  /** Search keywords/terms. Quoted phrases and whitespace-separated. */
  keywords: string
  /** Match mode: 'whole-word' uses Unicode word boundaries, 'substring' uses plain matching. */
  matchMode: 'whole-word' | 'substring'
  /** Sort order: 'newest' (desc) or 'oldest' (asc) by message createdAt. */
  sortOrder: 'newest' | 'oldest'
  /** Page size. Clamped to [1, 100]. Default: 20. */
  pageSize?: number
  /** Opaque cursor for pagination. Absent = first page. */
  cursor?: string
}

/** Wire shape for a search result entry. */
export interface SearchResultItem {
  /** Block ID matching the search. */
  blockId: string
  /** Parent message ID. */
  messageId: string
  /** Parent topic ID. */
  topicId: string
  /** Topic name (nullable). */
  topicName: string | null
  /** Raw block content (un-normalized, for snippet generation). */
  rawContent: string
  /** Message creation timestamp (ISO 8601). */
  messageCreatedAt: string | null
}

/** @see IpcChannel.ChatDb_SearchMessages */
export interface SearchMessagesResponse {
  /** Matching results. */
  items: SearchResultItem[]
  /** Opaque cursor for next page. Absent when no more results. */
  nextCursor?: string
  /** Whether more results may exist beyond this page. */
  hasMore: boolean
  /** Total matching count (best-effort, may be 0 if not computed). */
  totalCount: number
}

// ---------------------------------------------------------------------------
// Command-to-request/response mapping
//
// Enforces compile-time linkage between IPC channel, request type,
// and response type. Used by contracts.ts for validation dispatch.
// ---------------------------------------------------------------------------

/** Command map: channel string → request type. */
export interface ChatDbCommandMap {
  [key: string]: { request: unknown; response: unknown }
}

/**
 * Typed command map linking each ChatDb channel to its request and
 * response types. Prevents silent drift between channel definitions
 * and their wire contracts.
 */
export interface ChatDbCommands extends ChatDbCommandMap {
  // Original 14 commands
  'chatdb:fetch-messages': { request: FetchMessagesRequest; response: FetchMessagesResponse }
  'chatdb:fetch-messages-window': { request: FetchMessagesWindowRequest; response: FetchMessagesWindowResponse }
  'chatdb:get-raw-topic': { request: GetRawTopicRequest; response: GetRawTopicResponse }
  'chatdb:topic-exists': { request: TopicExistsRequest; response: boolean }
  'chatdb:ensure-topic': { request: EnsureTopicRequest; response: null }
  'chatdb:append-message': { request: AppendMessageRequest; response: AppendMessageResponse }
  'chatdb:update-message': { request: UpdateMessageRequest; response: UpdateMessageResult }
  'chatdb:update-message-and-blocks': {
    request: UpdateMessageAndBlocksRequest
    response: UpdateMessageAndBlocksResponse
  }
  // Cross-process authority answer selection (Main-resolved full group)
  'chatdb:select-answer-message': { request: SelectAnswerMessageRequest; response: SelectAnswerMessageResponse }
  // Atomic group-level useful selection (Main-resolved full group)
  'chatdb:select-useful-answer': { request: SelectUsefulAnswerRequest; response: SelectUsefulAnswerResponse }
  // Turn-level fold: one atomic multi-turn fold/unfold (group-level range command)
  'chatdb:set-turn-folds': { request: SetTurnFoldsRequest; response: SetTurnFoldsResponse }
  'chatdb:delete-message': { request: DeleteMessageRequest; response: null }
  'chatdb:delete-messages': { request: DeleteMessagesRequest; response: null }
  'chatdb:update-blocks': { request: UpdateBlocksRequest; response: null }
  'chatdb:update-single-block': { request: UpdateSingleBlockRequest; response: null }
  'chatdb:bulk-add-blocks': { request: BulkAddBlocksRequest; response: null }
  'chatdb:delete-blocks': { request: DeleteBlocksRequest; response: null }
  // Phase 5.1A: segment commands
  'chatdb:list-segments': { request: ListSegmentsRequest; response: ListSegmentsResponse }
  'chatdb:upsert-segment': { request: UpsertSegmentRequest; response: UpsertSegmentResponse }
  'chatdb:update-segment-metadata': { request: UpdateSegmentMetadataRequest; response: UpdateSegmentMetadataResponse }
  'chatdb:delete-segment': { request: DeleteSegmentRequest; response: null }
  'chatdb:replace-segment-membership': {
    request: ReplaceSegmentMembershipRequest
    response: ReplaceSegmentMembershipResponse
  }
  // Phase 5.1A: message reorder
  'chatdb:reorder-messages': { request: ReorderMessagesRequest; response: null }
  // Answer-group authority reorder (additive semantic command)
  'chatdb:reorder-answer-group': { request: ReorderAnswerGroupRequest; response: ReorderAnswerGroupResponse }
  // Phase 5.1A: file reference queries (read-only)
  'chatdb:list-file-refs-by-file': { request: ListFileRefsByFileRequest; response: ListFileRefsByFileResponse }
  'chatdb:count-file-refs-by-file': { request: CountFileRefsByFileRequest; response: CountFileRefsByFileResponse }
  'chatdb:list-blocks-by-file': { request: ListBlocksByFileRequest; response: ListBlocksByFileResponse }
  // Phase 5.1B: topic lifecycle
  'chatdb:update-topic-metadata': { request: UpdateTopicMetadataRequest; response: UpdateTopicMetadataResponse }
  'chatdb:soft-delete-topic': { request: SoftDeleteTopicRequest; response: null }
  'chatdb:restore-topic': { request: RestoreTopicRequest; response: RestoreTopicResponse }
  'chatdb:list-trash-topics': { request: ListTrashTopicsRequest; response: ListTrashTopicsResponse }
  'chatdb:hard-delete-topic': { request: HardDeleteTopicRequest; response: HardDeleteTopicResponse }
  'chatdb:purge-expired-topics': { request: PurgeExpiredTopicsRequest; response: PurgeExpiredTopicsResponse }
  'chatdb:empty-trash-topics': { request: EmptyTrashTopicsRequest; response: EmptyTrashTopicsResponse }
  'chatdb:transfer-topic-ownership': {
    request: TransferTopicOwnershipRequest
    response: TransferTopicOwnershipResponse
  }
  'chatdb:reset-assistant-topics': { request: ResetAssistantTopicsRequest; response: ResetAssistantTopicsResponse }
  // S6.2c-1: Main-authoritative branch by stable anchor
  'chatdb:branch-messages-to-topic': {
    request: BranchMessagesToTopicRequest
    response: BranchMessagesToTopicResponse
  }
  // Topic-internal branches (local-only, no prefix cloning)
  'chatdb:create-branch': {
    request: CreateBranchRequest
    response: CreateBranchResponse
  }
  'chatdb:list-branches': {
    request: ListBranchesRequest
    response: ListBranchesResponse
  }
  'chatdb:rename-branch': {
    request: RenameBranchRequest
    response: RenameBranchResponse
  }
  'chatdb:delete-branch': {
    request: DeleteBranchRequest
    response: DeleteBranchResponse
  }
  'chatdb:move-selected-turns-to-new-branch': {
    request: MoveSelectedTurnsToNewBranchRequest
    response: MoveSelectedTurnsToNewBranchResponse
  }
  'chatdb:replay-branch-operation': {
    request: ReplayBranchOperationRequest
    response: ReplayBranchOperationResponse
  }
  // S6.2c-2: Main-authoritative insert after stable anchor
  'chatdb:insert-messages-after-anchor': {
    request: InsertMessagesAfterAnchorRequest
    response: InsertMessagesAfterAnchorResponse
  }
  // Phase 5.1B: compound mutations
  'chatdb:clone-messages-to-topic': {
    request: CloneMessagesToTopicRequest
    response: CloneMessagesToTopicResponse
  }
  'chatdb:reset-messages-for-resend': {
    request: ResetMessagesForResendRequest
    response: ResetMessagesForResendResponse
  }
  'chatdb:resend-user-messages': {
    request: ResendUserMessagesRequest
    response: SemanticResendResponse
  }
  'chatdb:regenerate-assistant-message': {
    request: RegenerateAssistantMessageRequest
    response: SemanticResendResponse
  }
  'chatdb:delete-messages-with-segments': {
    request: DeleteMessagesWithSegmentsRequest
    response: DeleteMessagesWithSegmentsResponse
  }
  'chatdb:delete-messages-with-dependents': {
    request: DeleteMessagesWithDependentsRequest
    response: DeleteMessagesWithDependentsResponse
  }
  'chatdb:paste-messages-to-topic': {
    request: PasteMessagesToTopicRequest
    response: PasteMessagesToTopicResponse
  }
  'chatdb:insert-message-groups': {
    request: InsertMessageGroupsRequest
    response: InsertMessageGroupsResponse
  }
  // Phase 5.1B-2: search
  'chatdb:search-messages': {
    request: SearchMessagesRequest
    response: SearchMessagesResponse
  }
  // S6.2b R-05: authoritative answer-group READ
  'chatdb:fetch-answer-group': { request: FetchAnswerGroupRequest; response: FetchAnswerGroupResponse }
  // S6.3 R-06: authoritative context closure READ (anchor through newest)
  'chatdb:fetch-context-closure': { request: FetchContextClosureRequest; response: FetchContextClosureResponse }
  // Authority context-closure resolver (additive; Main never persists settings)
  'chatdb:resolve-context-closure': {
    request: ResolveContextClosureRequest
    response: ResolveContextClosureResult
  }
  // One-shot whole-topic snapshot READ (topic exports / knowledge; short-lived, no Redux residency)
  'chatdb:fetch-whole-topic-snapshot': {
    request: FetchWholeTopicSnapshotRequest
    response: FetchWholeTopicSnapshotResponse
  }
  // Group-scoped clipboard READ (copy/cut; selected groups only, never whole-topic)
  'chatdb:fetch-clipboard-groups': {
    request: FetchClipboardGroupsRequest
    response: FetchClipboardGroupsResponse
  }
  // Tree-preserving clipboard (opt-in include child branches): one Main
  // authority read, one atomic paste (copy|cut), one snapshotted replay.
  'chatdb:fetch-clipboard-tree': {
    request: FetchClipboardTreeRequest
    response: FetchClipboardTreeResponse
  }
  'chatdb:paste-clipboard-tree': {
    request: PasteClipboardTreeRequest
    response: PasteClipboardTreeResponse
  }
  'chatdb:replay-clipboard-tree': {
    request: ReplayClipboardTreeRequest
    response: ReplayClipboardTreeResponse
  }
  // Tree delete (same source scope as a tree cut, no insert/clipboard/paste).
  'chatdb:delete-clipboard-tree': {
    request: DeleteClipboardTreeRequest
    response: DeleteClipboardTreeResponse
  }
  // Bounded naming/activity authority reads (naming + rate-limit; never whole-topic)
  'chatdb:fetch-topic-naming-context': {
    request: FetchTopicNamingContextRequest
    response: FetchTopicNamingContextResponse
  }
  'chatdb:fetch-topic-activity': { request: FetchTopicActivityRequest; response: FetchTopicActivityResponse }
  // Batched per-topic latest message instant (topic-list ordering; no messages cross the wire)
  'chatdb:fetch-topic-message-times': {
    request: FetchTopicMessageTimesRequest
    response: FetchTopicMessageTimesResponse
  }
  // Standalone topic JSON data exchange (whole-logical-topic export/import)
  'chatdb:export-topic-data': { request: ExportTopicDataRequest; response: ExportTopicDataResponse }
  'chatdb:import-topic-data': { request: ImportTopicDataRequest; response: ImportTopicDataResponse }
  // Cross-topic history references (local-only; Reference/Copy = Reference)
  'chatdb:create-referenced-topic': {
    request: CreateReferencedTopicRequest
    response: CreateReferencedTopicResponse
  }
}

// ---------------------------------------------------------------------------
// Topic deletion event — Main → all renderers (Phase 5 authoritative)
// ---------------------------------------------------------------------------

/**
 * Authoritative Main → renderer push event for permanent deletions.
 * Carries the exact topic IDs that were hard-deleted in the committed
 * Main transaction. Never guessed, never partial. Empty array is not
 * broadcast (no-op).
 */
export interface TopicDeletionEvent {
  /** Exact topic IDs hard-deleted inside the authoritative transaction. */
  deletedTopicIds: string[]
}

/**
 * Authoritative Main → renderer push event: a SOURCE topic that one or more
 * target topics reference changed (rename/mutation/delete/restore). Renderers
 * re-read the named target topics' windows so their live foreign prefix
 * projection converges. Never guessed; non-empty targets only.
 */
export interface HistoryReferenceInvalidationEvent {
  /** The source topic that changed. */
  sourceTopicId: string
  /** Exact reference target topic IDs to refresh. */
  targetTopicIds: string[]
}

/** All valid ChatDb command channel strings. */
export type ChatDbChannel = keyof ChatDbCommands

/** Extract request type for a given channel. */
export type ChatDbRequest<C extends ChatDbChannel> = ChatDbCommands[C]['request']

/** Extract response type for a given channel. */
export type ChatDbResponse<C extends ChatDbChannel> = ChatDbCommands[C]['response']
