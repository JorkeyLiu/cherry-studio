/**
 * Command contract definitions for ChatDb IPC.
 *
 * Maps each IPC channel to:
 * - Allowed request keys (rejects unknown properties).
 * - Runtime validation function for the request payload.
 * - Runtime validation function for the result envelope (ok/fail, command-specific value shape).
 *
 * Design:
 * - Each contract entry is a frozen object with `allowedKeys`, `validate`, and `validateResult`.
 * - Validators call the shared validation functions, enforcing JSON safety,
 *   required fields, type constraints, and result envelope structure.
 * - No Electron, Node, Drizzle, or SQLite imports.
 */

import { CONTENT_MIRROR_PATCH_KEYS, CONTENT_MIRROR_TERMINAL_STATUSES } from './contentMirror'
import type {
  AppendMessageRequest,
  BranchMessagesToTopicRequest,
  BulkAddBlocksRequest,
  ChatDbChannel,
  CloneMessagesToTopicRequest,
  CountFileRefsByFileRequest,
  CreateBranchRequest,
  CreateReferencedTopicRequest,
  DeleteBlocksRequest,
  DeleteBranchRequest,
  DeleteClipboardTreeRequest,
  DeleteMessageRequest,
  DeleteMessagesRequest,
  DeleteMessagesWithDependentsRequest,
  DeleteMessagesWithSegmentsRequest,
  DeleteSegmentRequest,
  EmptyTrashTopicsRequest,
  EnsureTopicRequest,
  ExportTopicDataRequest,
  FetchAnswerGroupRequest,
  FetchClipboardGroupsRequest,
  FetchClipboardTreeRequest,
  FetchContextClosureRequest,
  FetchMessagesRequest,
  FetchMessagesWindowRequest,
  FetchTopicActivityRequest,
  FetchTopicMessageTimesRequest,
  FetchTopicNamingContextRequest,
  FetchWholeTopicSnapshotProjection,
  FetchWholeTopicSnapshotRequest,
  GetRawTopicRequest,
  HardDeleteTopicRequest,
  ImportTopicDataRequest,
  InsertMessageGroupIntent,
  InsertMessageGroupsRequest,
  InsertMessagesAfterAnchorRequest,
  JsonObject,
  ListBlocksByFileRequest,
  ListBranchesRequest,
  ListFileRefsByFileRequest,
  ListSegmentsRequest,
  ListTrashTopicsRequest,
  MoveSelectedTurnsToNewBranchRequest,
  PasteClipboardTreeRequest,
  PasteMessagesToTopicRequest,
  PurgeExpiredTopicsRequest,
  RegenerateAssistantMessageRequest,
  RenameBranchRequest,
  ReorderAnswerGroupRequest,
  ReorderMessagesRequest,
  ReplaceSegmentMembershipRequest,
  ReplayBranchOperationRequest,
  ReplayClipboardTreeRequest,
  ResendUserMessagesRequest,
  ResetAssistantTopicsRequest,
  ResetMessagesForResendRequest,
  ResolveContextClosureRequest,
  RestoreTopicRequest,
  SearchMessagesRequest,
  SelectAnswerMessageRequest,
  SelectUsefulAnswerRequest,
  SetTurnFoldsRequest,
  SoftDeleteTopicRequest,
  TopicExistsRequest,
  TransferTopicOwnershipRequest,
  UpdateBlocksRequest,
  UpdateMessageAndBlocksRequest,
  UpdateMessageRequest,
  UpdateSegmentMetadataRequest,
  UpdateSingleBlockRequest,
  UpdateTopicMetadataRequest,
  UpsertSegmentRequest
} from './types'
import {
  BLOCK_JSON_PROFILE,
  MAX_ARRAY_LENGTH,
  validateIdField,
  validateIndex,
  validateIso8601Timestamp,
  validateJsonObject,
  validateJsonObjectArray,
  validateJsonObjectArrayBlock,
  validateMessageIdField,
  validateMutationEffectsShape,
  validateNoIdentityFields,
  validateNonEmptyString,
  validateNonNegativeInteger,
  validateOptionalBranchId,
  validateRequest,
  validateRequiredBranchId,
  validateResultEnvelope,
  validateStringArray,
  ValidationError
} from './validation'

// ---------------------------------------------------------------------------
// Contract type
// ---------------------------------------------------------------------------

export interface ChatDbContract {
  /** Allowed top-level request keys. Rejects unknown properties. */
  readonly allowedKeys: ReadonlySet<string>
  /** Runtime validation function for request payloads. Throws ValidationError on failure. */
  readonly validate: (value: unknown) => void
  /** Runtime validation function for result envelopes. Throws ValidationError on failure. */
  readonly validateResult: (value: unknown) => void
}

// ---------------------------------------------------------------------------
// Helper: create a ReadonlySet cheaply
// ---------------------------------------------------------------------------

function keySet(...keys: string[]): ReadonlySet<string> {
  return new Set(keys)
}

// ---------------------------------------------------------------------------
// Result validation helpers
// ---------------------------------------------------------------------------

/**
 * Create a result validator that enforces a null success value (void commands).
 */
function voidResult(channel: string): (result: unknown) => void {
  return (result: unknown): void => {
    validateResultEnvelope(result, channel)
    const obj = result as Record<string, unknown>
    if (obj.ok === true && obj.value !== null) {
      throw new ValidationError('result.value', `[${channel}] Void command result value must be null`)
    }
  }
}

/**
 * Create a result validator that enforces a boolean success value.
 */
function booleanResult(channel: string): (result: unknown) => void {
  return (result: unknown): void => {
    validateResultEnvelope(result, channel)
    const obj = result as Record<string, unknown>
    if (obj.ok === true && typeof obj.value !== 'boolean') {
      throw new ValidationError('result.value', `[${channel}] Expected boolean value, got ${typeof obj.value}`)
    }
  }
}

/**
 * Allowed keys for FetchMessagesResponse success value.
 */
const FETCH_MESSAGES_VALUE_KEYS = new Set(['messages', 'blocks'])

/**
 * Allowed keys for GetRawTopicResponse success value (non-null case).
 */
const GET_RAW_TOPIC_VALUE_KEYS = new Set(['id', 'messages'])

// ---------------------------------------------------------------------------
// Contract definitions — one per ChatDb channel
// ---------------------------------------------------------------------------

const fetchMessagesContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, fetchMessagesContract.allowedKeys)
    const req = value as FetchMessagesRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
  },
  validateResult(result: unknown): void {
    // LOCK-LB-5: the success value is validated per-array below — message
    // objects retain the generic caps, while the `blocks` array is validated
    // with the named block-specific profile (per-string 8 MiB, per-row
    // 16 MiB, 64 MiB per result). The envelope-level generic walk is skipped
    // so its 1 MiB string cap cannot reject legitimate large blocks.
    validateResultEnvelope(result, 'chatdb:fetch-messages', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-messages] Expected object with "messages" and "blocks"'
        )
      }
      // LOCK-LB-8: the success value must be a PLAIN object — Object.prototype
      // or null prototype — never a class instance.
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:fetch-messages] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_MESSAGES_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:fetch-messages] Unknown key in success value: "${key}"`
          )
        }
      }
      // Message objects stay on the generic 1 MiB caps (LOCK-LB-5).
      validateJsonObjectArray(v.messages, 'result.value.messages')
      // Blocks use the block-specific profile with a shared 64 MiB result
      // aggregate budget (LOCK-LB-1/4/5).
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
    }
  }
}

const getRawTopicContract: ChatDbContract = {
  allowedKeys: keySet('topicId'),
  validate(value: unknown): void {
    validateRequest(value, getRawTopicContract.allowedKeys)
    const req = value as GetRawTopicRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:get-raw-topic')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value !== null) {
        if (typeof value !== 'object' || Array.isArray(value)) {
          throw new ValidationError(
            'result.value',
            '[chatdb:get-raw-topic] Expected null or object with "id" and "messages"'
          )
        }
        const v = value as Record<string, unknown>
        for (const key of Object.keys(v)) {
          if (!GET_RAW_TOPIC_VALUE_KEYS.has(key)) {
            throw new ValidationError(
              `result.value.${key}`,
              `[chatdb:get-raw-topic] Unknown key in success value: "${key}"`
            )
          }
        }
        validateNonEmptyString(v.id, 'result.value.id')
        validateJsonObjectArray(v.messages, 'result.value.messages')
      }
    }
  }
}

const topicExistsContract: ChatDbContract = {
  allowedKeys: keySet('topicId'),
  validate(value: unknown): void {
    validateRequest(value, topicExistsContract.allowedKeys)
    const req = value as TopicExistsRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
  },
  validateResult: booleanResult('chatdb:topic-exists')
}

const ensureTopicContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'assistantId', 'name', 'isAutoNamingEligible'),
  validate(value: unknown): void {
    validateRequest(value, ensureTopicContract.allowedKeys)
    const req = value as EnsureTopicRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    if (req.assistantId !== undefined) {
      validateNonEmptyString(req.assistantId, 'request.assistantId')
    }
    if (req.name !== undefined && req.name !== null && typeof req.name !== 'string') {
      throw new ValidationError('request.name', `Expected string|null, got ${typeof req.name}`)
    }
    if (req.isAutoNamingEligible !== undefined && typeof req.isAutoNamingEligible !== 'boolean') {
      throw new ValidationError(
        'request.isAutoNamingEligible',
        `Expected boolean, got ${typeof req.isAutoNamingEligible}`
      )
    }
  },
  validateResult: voidResult('chatdb:ensure-topic')
}

const appendMessageContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'message', 'blocks', 'insertIndex', 'diagnostics', 'resendAttemptId'),
  validate(value: unknown): void {
    validateRequest(value, appendMessageContract.allowedKeys)
    const req = value as AppendMessageRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateJsonObject(req.message, 'request.message')
    validateIdField(req.message, 'request.message')
    // Validate blocks is a proper array before iteration (prevents TypeError on malformed payloads)
    const blocks = validateJsonObjectArray(req.blocks, 'request.blocks')
    // Validate each block: require id + messageId, check ownership consistency
    for (let i = 0; i < blocks.length; i++) {
      validateIdField(blocks[i], `request.blocks[${i}]`)
      validateMessageIdField(blocks[i], `request.blocks[${i}]`)
      // Ownership consistency: block.messageId must match message.id
      if (req.message.id !== undefined && blocks[i].messageId !== req.message.id) {
        throw new ValidationError(
          `request.blocks[${i}].messageId`,
          `Block messageId "${blocks[i].messageId}" does not match message id "${req.message.id}"`
        )
      }
    }
    if (req.insertIndex !== undefined) {
      validateIndex(req.insertIndex, 'request.insertIndex')
    }
    validateResendAttemptId(req.resendAttemptId)
    // LOCK-004: optional diagnostic-only correlation metadata. JSON-safety is
    // already enforced by validateRequest; only shape/type bounds are needed
    // here. Never validated against message content.
    if (req.diagnostics !== undefined) {
      const diag = req.diagnostics
      if (diag === null || typeof diag !== 'object' || Array.isArray(diag)) {
        throw new ValidationError('request.diagnostics', 'Expected an object')
      }
      for (const key of Object.keys(diag)) {
        if (key !== 'correlationId' && key !== 'ordinal') {
          throw new ValidationError(`request.diagnostics.${key}`, `Unknown property '${key}'`)
        }
      }
      if (diag.correlationId !== undefined) {
        if (
          typeof diag.correlationId !== 'string' ||
          diag.correlationId.length === 0 ||
          diag.correlationId.length > 64
        ) {
          throw new ValidationError(
            'request.diagnostics.correlationId',
            'Expected a non-empty string up to 64 characters'
          )
        }
      }
      if (diag.ordinal !== undefined) {
        if (
          typeof diag.ordinal !== 'number' ||
          !Number.isInteger(diag.ordinal) ||
          diag.ordinal < 1 ||
          diag.ordinal > 100
        ) {
          throw new ValidationError('request.diagnostics.ordinal', 'Expected a positive integer up to 100')
        }
      }
    }
  },
  validateResult: validateAppendMessageResult
}

const APPEND_MESSAGE_VALUE_KEYS = new Set([
  'topicId',
  'branchId',
  'messageId',
  'createdMessageIds',
  'attempt',
  'mutableMessageIds'
])

/**
 * Main-issued creation acknowledgment result validation
 * (`chatdb:append-message`).
 *
 * The addressed route echoes normalized (null = main route); the delta is
 * limited to actual new owned row(s): at most one created id, equal to
 * `messageId` when present, with the capability delta a subset of created.
 * The topic-scoped notification moved to envelope `effects` (closure /
 * navigation / structure, required by the channel matrix): the success value
 * carries no invalidation payload, only the creation acknowledgment.
 */
function validateAppendMessageResult(result: unknown): void {
  const channel = 'chatdb:append-message'
  validateResultEnvelope(result, channel)
  const obj = result as Record<string, unknown>
  if (obj.ok === true) {
    const value = obj.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError('result.value', `[${channel}] Expected AppendMessageResponse object`)
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError('result.value', `[${channel}] Success value must be a plain object`)
    }
    const v = value as Record<string, unknown>
    for (const key of Object.keys(v)) {
      if (!APPEND_MESSAGE_VALUE_KEYS.has(key)) {
        throw new ValidationError(`result.value.${key}`, `[${channel}] Unknown key in success value: "${key}"`)
      }
    }
    validateNonEmptyString(v.topicId, 'result.value.topicId')
    if (v.branchId !== null) {
      validateNonEmptyString(v.branchId, 'result.value.branchId')
    }
    validateNonEmptyString(v.messageId, 'result.value.messageId')
    validateStringArray(v.createdMessageIds, 'result.value.createdMessageIds')
    validateStringArray(v.mutableMessageIds, 'result.value.mutableMessageIds')
    const created = v.createdMessageIds as string[]
    if (created.length > 1) {
      throw new ValidationError('result.value.createdMessageIds', `[${channel}] append creates at most one owned row`)
    }
    if (new Set(created).size !== created.length) {
      throw new ValidationError('result.value.createdMessageIds', `[${channel}] Duplicate createdMessageId`)
    }
    if (created.length === 1 && created[0] !== v.messageId) {
      throw new ValidationError('result.value.createdMessageIds', `[${channel}] createdMessageId must equal messageId`)
    }
    const mutable = v.mutableMessageIds as string[]
    for (const id of mutable) {
      if (!created.includes(id)) {
        throw new ValidationError('result.value.mutableMessageIds', `[${channel}] mutable id must be a created id`)
      }
    }
    if (v.attempt !== undefined) {
      const attempt = validateResendAttemptMappingEntry(v.attempt, 'result.value.attempt')
      if (attempt.messageId !== v.messageId) {
        throw new ValidationError(
          'result.value.attempt.messageId',
          `[${channel}] attempt must map the appended message`
        )
      }
      if (created.length !== 1) {
        throw new ValidationError('result.value.attempt', `[${channel}] attempt requires a genuinely created message`)
      }
    }
  }
}

/**
 * Keys allowed on the conditional usage source.
 */
const UPDATE_MESSAGE_USAGE_SOURCE_KEYS = new Set(['textContents', 'fileIds'])

/**
 * Rejection codes a conditional usage write may report.
 */
const UPDATE_MESSAGE_USAGE_REJECTIONS = new Set([
  'target-missing',
  'not-user-message',
  'usage-present',
  'source-changed'
])

/**
 * Validate the optional conditional usage mode of `chatdb:update-message`.
 *
 * Absent → nothing to check (ordinary unconditional patch, unchanged). Present →
 * the condition must be exactly `{textContents, fileIds}` string arrays AND the
 * patch must contain exactly one key, `usage`: the conditional mode exists only
 * to land the optional prompt-token estimate, so any other patch shape is
 * rejected rather than silently extended into a general CAS protocol.
 */
function validateUpdateMessageUsageCondition(req: UpdateMessageRequest): void {
  const condition = req.usageCondition
  if (condition === undefined) return
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) {
    throw new ValidationError('request.usageCondition', '[chatdb:update-message] Expected an object')
  }
  const source = condition as unknown as Record<string, unknown>
  for (const key of Object.keys(source)) {
    if (!UPDATE_MESSAGE_USAGE_SOURCE_KEYS.has(key)) {
      throw new ValidationError(
        `request.usageCondition.${key}`,
        `[chatdb:update-message] Unknown condition key: "${key}"`
      )
    }
  }
  // Non-empty strings only: both sides omit empty text blocks (they estimate to
  // zero tokens), so an empty entry can never carry a meaningful difference.
  validateStringArray(source.textContents, 'request.usageCondition.textContents')
  validateStringArray(source.fileIds, 'request.usageCondition.fileIds')
  const patchKeys = Object.keys(req.updates)
  if (patchKeys.length !== 1 || patchKeys[0] !== 'usage') {
    throw new ValidationError(
      'request.updates',
      '[chatdb:update-message] Conditional usage mode accepts exactly one "usage" update'
    )
  }
  validateJsonObject(req.updates.usage, 'request.updates.usage')
}

/**
 * Result validator for `chatdb:update-message`.
 *
 * `null` is the ordinary unconditional patch result (unchanged). A conditional
 * usage write returns exactly one `{applied, rejection?}` outcome: applied →
 * boolean true with no rejection; rejected → boolean false plus a known rejection
 * code.
 */
function updateMessageResult(channel: string): (result: unknown) => void {
  return (result: unknown): void => {
    validateResultEnvelope(result, channel)
    const obj = result as Record<string, unknown>
    if (obj.ok !== true || obj.value === null) return
    const value = obj.value
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError(`result.value`, `[${channel}] Expected null or a usage outcome object`)
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError('result.value', `[${channel}] Usage outcome must be a plain object`)
    }
    const v = value as Record<string, unknown>
    for (const key of Object.keys(v)) {
      if (key !== 'applied' && key !== 'rejection') {
        throw new ValidationError(`result.value.${key}`, `[${channel}] Unknown key in usage outcome: "${key}"`)
      }
    }
    if (typeof v.applied !== 'boolean') {
      throw new ValidationError('result.value.applied', `[${channel}] Expected a boolean "applied"`)
    }
    if (v.applied === true) {
      if (v.rejection !== undefined) {
        throw new ValidationError('result.value.rejection', `[${channel}] Rejection must be absent when applied`)
      }
      return
    }
    if (typeof v.rejection !== 'string' || !UPDATE_MESSAGE_USAGE_REJECTIONS.has(v.rejection)) {
      throw new ValidationError('result.value.rejection', `[${channel}] Expected a known rejection code`)
    }
  }
}

const updateMessageContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messageId', 'updates', 'resendAttemptId', 'usageCondition'),
  validate(value: unknown): void {
    validateRequest(value, updateMessageContract.allowedKeys)
    const req = value as UpdateMessageRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.messageId, 'request.messageId')
    validateResendAttemptId(req.resendAttemptId)
    validateJsonObject(req.updates, 'request.updates')
    // Reject identity/reparenting fields at the shared request boundary
    validateNoIdentityFields(req.updates, new Set(['id', 'topicId', 'branchId', 'sortOrder']), 'request.updates')
    validateUpdateMessageUsageCondition(req)
  },
  validateResult: updateMessageResult('chatdb:update-message')
}

/**
 * Cross-process authority answer selection.
 *
 * Request is selected-ID only (Main resolves the full group):
 * - `topicId` and `selectedMessageId` are non-empty strings.
 * - No extra fields (unknown keys fail closed).
 *
 * Result is the Main-resolved full group:
 * `{topicId, askId, selectedMessageId, messageIds}` with messageIds
 * non-empty, unique, containing selected exactly once.
 */
const SELECT_ANSWER_VALUE_KEYS = new Set(['topicId', 'askId', 'selectedMessageId', 'messageIds'])

const selectAnswerMessageContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'selectedMessageId'),
  validate(value: unknown): void {
    validateRequest(value, selectAnswerMessageContract.allowedKeys)
    const req = value as SelectAnswerMessageRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.selectedMessageId, 'request.selectedMessageId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:select-answer-message')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:select-answer-message] Expected SelectAnswerMessageResponse object'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:select-answer-message] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!SELECT_ANSWER_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:select-answer-message] Unknown key in success value: "${key}"`
          )
        }
      }
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      validateNonEmptyString(v.askId, 'result.value.askId')
      validateNonEmptyString(v.selectedMessageId, 'result.value.selectedMessageId')
      if (!Array.isArray(v.messageIds)) {
        throw new ValidationError(
          'result.value.messageIds',
          '[chatdb:select-answer-message] Expected array of messageIds'
        )
      }
      if ((v.messageIds as unknown[]).length === 0) {
        throw new ValidationError(
          'result.value.messageIds',
          '[chatdb:select-answer-message] messageIds must not be empty'
        )
      }
      const seen = new Set<string>()
      let selectedCount = 0
      for (let i = 0; i < (v.messageIds as unknown[]).length; i++) {
        const id = (v.messageIds as unknown[])[i]
        if (typeof id !== 'string' || id.length === 0) {
          throw new ValidationError(`result.value.messageIds[${i}]`, 'Expected a non-empty string')
        }
        if (seen.has(id)) {
          throw new ValidationError(
            `result.value.messageIds[${i}]`,
            '[chatdb:select-answer-message] Duplicate messageId'
          )
        }
        seen.add(id)
        if (id === v.selectedMessageId) selectedCount += 1
      }
      if (selectedCount !== 1) {
        throw new ValidationError(
          'result.value.selectedMessageId',
          '[chatdb:select-answer-message] selectedMessageId must appear in messageIds exactly once'
        )
      }
    }
  }
}

/**
 * Group-level atomic `useful` selection (BRANCH-12).
 *
 * Request is toggled-ID only (Main resolves the full group):
 * - `topicId` and `messageId` are non-empty strings.
 * - No extra fields (unknown keys fail closed).
 *
 * Result is the Main-resolved full group:
 * `{topicId, askId, usefulMessageId, messageIds}` with messageIds
 * non-empty, unique; usefulMessageId is null (cleared) or appears in
 * messageIds exactly once.
 */
const SELECT_USEFUL_VALUE_KEYS = new Set(['topicId', 'askId', 'usefulMessageId', 'messageIds'])

const SET_TURN_FOLDS_VALUE_KEYS = new Set(['topicId', 'folded', 'turns', 'affectedMessageIds'])

const SET_TURN_FOLDS_TURN_KEYS = new Set(['groupId', 'messageIds', 'folded'])

const selectUsefulAnswerContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messageId'),
  validate(value: unknown): void {
    validateRequest(value, selectUsefulAnswerContract.allowedKeys)
    const req = value as SelectUsefulAnswerRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.messageId, 'request.messageId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:select-useful-answer')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:select-useful-answer] Expected SelectUsefulAnswerResponse object'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:select-useful-answer] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!SELECT_USEFUL_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:select-useful-answer] Unknown key in success value: "${key}"`
          )
        }
      }
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      validateNonEmptyString(v.askId, 'result.value.askId')
      if (v.usefulMessageId !== null) {
        validateNonEmptyString(v.usefulMessageId, 'result.value.usefulMessageId')
      }
      if (!Array.isArray(v.messageIds)) {
        throw new ValidationError(
          'result.value.messageIds',
          '[chatdb:select-useful-answer] Expected array of messageIds'
        )
      }
      if ((v.messageIds as unknown[]).length === 0) {
        throw new ValidationError(
          'result.value.messageIds',
          '[chatdb:select-useful-answer] messageIds must not be empty'
        )
      }
      const seen = new Set<string>()
      let usefulCount = 0
      for (let i = 0; i < (v.messageIds as unknown[]).length; i++) {
        const id = (v.messageIds as unknown[])[i]
        if (typeof id !== 'string' || id.length === 0) {
          throw new ValidationError(`result.value.messageIds[${i}]`, 'Expected a non-empty string')
        }
        if (seen.has(id)) {
          throw new ValidationError(
            `result.value.messageIds[${i}]`,
            '[chatdb:select-useful-answer] Duplicate messageId'
          )
        }
        seen.add(id)
        if (id === v.usefulMessageId) usefulCount += 1
      }
      if (v.usefulMessageId === null) {
        if (usefulCount !== 0) {
          throw new ValidationError(
            'result.value.usefulMessageId',
            '[chatdb:select-useful-answer] null usefulMessageId must not appear in messageIds'
          )
        }
      } else if (usefulCount !== 1) {
        throw new ValidationError(
          'result.value.usefulMessageId',
          '[chatdb:select-useful-answer] usefulMessageId must appear in messageIds exactly once'
        )
      }
    }
  }
}

/**
 * Turn-level fold contract: stable group ids + one target boolean.
 *
 * The request can express only WHICH turns and WHAT state — never a partial
 * turn and never an ordering/membership intent, so no shape here can bypass
 * the Main-side whole-turn resolution and range guards.
 */
const setTurnFoldsContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'selectedGroupIds', 'folded'),
  validate(value: unknown): void {
    validateRequest(value, setTurnFoldsContract.allowedKeys)
    const req = value as SetTurnFoldsRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateStringArray(req.selectedGroupIds, 'request.selectedGroupIds')
    if (req.selectedGroupIds.length === 0) {
      throw new ValidationError('request.selectedGroupIds', '[chatdb:set-turn-folds] Expected non-empty group IDs')
    }
    for (let i = 0; i < req.selectedGroupIds.length; i++) {
      validateNonEmptyString(req.selectedGroupIds[i], `request.selectedGroupIds[${i}]`)
    }
    if (typeof req.folded !== 'boolean') {
      throw new ValidationError('request.folded', '[chatdb:set-turn-folds] Expected boolean folded')
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:set-turn-folds')
    const obj = result as Record<string, unknown>
    if (obj.ok !== true) return
    const value = obj.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError('result.value', '[chatdb:set-turn-folds] Expected SetTurnFoldsResponse object')
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError('result.value', '[chatdb:set-turn-folds] Success value must be a plain object')
    }
    const v = value as Record<string, unknown>
    for (const key of Object.keys(v)) {
      if (!SET_TURN_FOLDS_VALUE_KEYS.has(key)) {
        throw new ValidationError(
          `result.value.${key}`,
          `[chatdb:set-turn-folds] Unknown key in success value: "${key}"`
        )
      }
    }
    validateNonEmptyString(v.topicId, 'result.value.topicId')
    if (typeof v.folded !== 'boolean') {
      throw new ValidationError('result.value.folded', '[chatdb:set-turn-folds] Expected boolean folded')
    }
    const turns = v.turns
    if (!Array.isArray(turns) || turns.length === 0) {
      throw new ValidationError('result.value.turns', '[chatdb:set-turn-folds] Expected non-empty turns array')
    }
    const groupIds = new Set<string>()
    const writtenIds = new Set<string>()
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i]
      if (turn === null || typeof turn !== 'object' || Array.isArray(turn)) {
        throw new ValidationError(`result.value.turns[${i}]`, '[chatdb:set-turn-folds] Expected turn object')
      }
      const t = turn as Record<string, unknown>
      for (const key of Object.keys(t)) {
        if (!SET_TURN_FOLDS_TURN_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.turns[${i}].${key}`,
            `[chatdb:set-turn-folds] Unknown key in turn: "${key}"`
          )
        }
      }
      validateNonEmptyString(t.groupId, `result.value.turns[${i}].groupId`)
      if (groupIds.has(t.groupId as string)) {
        throw new ValidationError(`result.value.turns[${i}].groupId`, '[chatdb:set-turn-folds] Duplicate turn groupId')
      }
      groupIds.add(t.groupId as string)
      if (typeof t.folded !== 'boolean' || t.folded !== v.folded) {
        throw new ValidationError(
          `result.value.turns[${i}].folded`,
          '[chatdb:set-turn-folds] Turn folded must equal the requested state'
        )
      }
      const messageIds = t.messageIds
      if (!Array.isArray(messageIds) || messageIds.length === 0) {
        throw new ValidationError(`result.value.turns[${i}].messageIds`, 'Expected non-empty messageIds array')
      }
      for (let j = 0; j < messageIds.length; j++) {
        const id = messageIds[j]
        if (typeof id !== 'string' || id.length === 0) {
          throw new ValidationError(`result.value.turns[${i}].messageIds[${j}]`, 'Expected a non-empty string')
        }
        if (writtenIds.has(id)) {
          throw new ValidationError(
            `result.value.turns[${i}].messageIds[${j}]`,
            '[chatdb:set-turn-folds] A message may belong to only one resolved turn'
          )
        }
        writtenIds.add(id)
      }
    }
    const affected = v.affectedMessageIds
    if (!Array.isArray(affected) || affected.length === 0) {
      throw new ValidationError('result.value.affectedMessageIds', 'Expected non-empty affectedMessageIds array')
    }
    if (affected.length !== writtenIds.size) {
      throw new ValidationError(
        'result.value.affectedMessageIds',
        '[chatdb:set-turn-folds] affectedMessageIds must equal the written turn membership'
      )
    }
    const seenAffected = new Set<string>()
    for (let i = 0; i < affected.length; i++) {
      const id = affected[i]
      if (typeof id !== 'string' || id.length === 0) {
        throw new ValidationError(`result.value.affectedMessageIds[${i}]`, 'Expected a non-empty string')
      }
      if (seenAffected.has(id)) {
        throw new ValidationError(`result.value.affectedMessageIds[${i}]`, 'Duplicate affected messageId')
      }
      seenAffected.add(id)
      if (!writtenIds.has(id)) {
        throw new ValidationError(
          `result.value.affectedMessageIds[${i}]`,
          '[chatdb:set-turn-folds] affectedMessageIds must be resolved turn members'
        )
      }
    }
  }
}

const updateMessageAndBlocksContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messageUpdates', 'blocksToUpdate', 'blockIdsToDelete', 'resendAttemptId'),
  validate(value: unknown): void {
    validateRequest(value, updateMessageAndBlocksContract.allowedKeys)
    const req = value as UpdateMessageAndBlocksRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateResendAttemptId(req.resendAttemptId)
    if (req.blockIdsToDelete !== undefined) validateStringArray(req.blockIdsToDelete, 'request.blockIdsToDelete')
    validateJsonObject(req.messageUpdates, 'request.messageUpdates')
    validateIdField(req.messageUpdates, 'request.messageUpdates')
    // Reject identity/reparenting fields at the shared request boundary
    validateNoIdentityFields(req.messageUpdates, new Set(['topicId', 'branchId']), 'request.messageUpdates')
    // Validate blocksToUpdate is a proper array before iteration
    const blocks = validateJsonObjectArray(req.blocksToUpdate, 'request.blocksToUpdate')
    for (let i = 0; i < blocks.length; i++) {
      validateIdField(blocks[i], `request.blocksToUpdate[${i}]`)
      validateMessageIdField(blocks[i], `request.blocksToUpdate[${i}]`)
      // Ownership consistency: block.messageId must match messageUpdates.id
      if (blocks[i].messageId !== req.messageUpdates.id) {
        throw new ValidationError(
          `request.blocksToUpdate[${i}].messageId`,
          `Block messageId "${blocks[i].messageId}" does not match message id "${req.messageUpdates.id}"`
        )
      }
    }
  },
  validateResult: validateUpdateMessageAndBlocksResult
}

const deleteMessageContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messageId'),
  validate(value: unknown): void {
    validateRequest(value, deleteMessageContract.allowedKeys)
    const req = value as DeleteMessageRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.messageId, 'request.messageId')
  },
  validateResult: voidResult('chatdb:delete-message')
}

const deleteMessagesContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messageIds'),
  validate(value: unknown): void {
    validateRequest(value, deleteMessagesContract.allowedKeys)
    const req = value as DeleteMessagesRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateStringArray(req.messageIds, 'request.messageIds')
  },
  validateResult: voidResult('chatdb:delete-messages')
}

/**
 * Optional Main-internal resend attempt carrier (SYNC-DATA-055 issuer slice).
 *
 * Absent = legacy/ordinary path (unchanged). When present it must be the
 * Main-authoritative colon-free attempt id (1..256 chars, no ':', no lone
 * surrogates) — never askId, Message.extra/overflow, or diagnostics
 * correlationId. Unknown request keys still fail closed via validateRequest.
 */
function validateResendAttemptId(value: unknown, at = 'request.resendAttemptId'): void {
  if (value === undefined) return
  if (typeof value !== 'string' || value.length < 1 || value.length > 256) {
    throw new ValidationError(at, 'Expected a non-empty string up to 256 characters')
  }
  if (value.includes(':')) {
    throw new ValidationError(at, 'Attempt id must not contain ":"')
  }
  if (/[\uD800-\uDFFF]/.test(value)) {
    throw new ValidationError(at, 'Attempt id must not contain lone surrogates')
  }
}

/**
 * Validate one strictly-closed attempt mapping entry
 * `{ messageId, attemptId, attemptRevision, attemptEpoch }` and return its
 * normalized fields. `attemptRevision` is the Main per-connection monotonic
 * issuance order (positive safe integer); `attemptEpoch` scopes revision
 * comparability to one connection/DB session.
 */
function validateResendAttemptMappingEntry(
  value: unknown,
  at: string
): { messageId: string; attemptId: string; attemptRevision: number; attemptEpoch: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(at, 'Expected attempt mapping object')
  }
  const rec = value as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!RESET_RESEND_ATTEMPT_KEYS.has(key)) {
      throw new ValidationError(`${at}.${key}`, `Unknown key in attempt mapping: "${key}"`)
    }
  }
  validateNonEmptyString(rec.messageId, `${at}.messageId`)
  const attemptId = rec.attemptId
  if (typeof attemptId !== 'string' || attemptId.length < 1 || attemptId.length > 256) {
    throw new ValidationError(`${at}.attemptId`, 'Expected a non-empty string up to 256 characters')
  }
  if (attemptId.includes(':')) {
    throw new ValidationError(`${at}.attemptId`, 'Attempt id must not contain ":"')
  }
  if (/[\uD800-\uDFFF]/.test(attemptId)) {
    throw new ValidationError(`${at}.attemptId`, 'Attempt id must not contain lone surrogates')
  }
  const attemptRevision = rec.attemptRevision
  if (typeof attemptRevision !== 'number' || !Number.isSafeInteger(attemptRevision) || attemptRevision < 1) {
    throw new ValidationError(`${at}.attemptRevision`, 'Expected a positive safe-integer attempt revision')
  }
  const attemptEpoch = rec.attemptEpoch
  if (typeof attemptEpoch !== 'string' || attemptEpoch.length < 1 || attemptEpoch.length > 256) {
    throw new ValidationError(`${at}.attemptEpoch`, 'Expected a non-empty string up to 256 characters')
  }
  if (attemptEpoch.includes(':')) {
    throw new ValidationError(`${at}.attemptEpoch`, 'Attempt epoch must not contain ":"')
  }
  if (/[\uD800-\uDFFF]/.test(attemptEpoch)) {
    throw new ValidationError(`${at}.attemptEpoch`, 'Attempt epoch must not contain lone surrogates')
  }
  return {
    messageId: rec.messageId as string,
    attemptId,
    attemptRevision,
    attemptEpoch
  }
}

/**
 * Shared validation for optional measurement-only correlation metadata
 * (PERF-STREAM-ATTR-001, LOCK-STREAM-ATTR-001). Mirrors the append-message
 * `diagnostics` validation (LOCK-004): JSON-safety is already enforced by
 * `validateRequest`; only shape/type bounds are checked here. Never validated
 * against message content. Rejects unknown properties, so a future field
 * never silently passes an old validator.
 */
function validateStreamWriteDiagnostics(diagnostics: unknown, at = 'request.diagnostics'): void {
  if (diagnostics === undefined) return
  if (diagnostics === null || typeof diagnostics !== 'object' || Array.isArray(diagnostics)) {
    throw new ValidationError(at, 'Expected an object')
  }
  const diag = diagnostics as Record<string, unknown>
  for (const key of Object.keys(diag)) {
    if (key !== 'correlationId' && key !== 'ordinal') {
      throw new ValidationError(`${at}.${key}`, `Unknown property '${key}'`)
    }
  }
  if (diag.correlationId !== undefined) {
    if (typeof diag.correlationId !== 'string' || diag.correlationId.length === 0 || diag.correlationId.length > 64) {
      throw new ValidationError(`${at}.correlationId`, 'Expected a non-empty string up to 64 characters')
    }
  }
  if (diag.ordinal !== undefined) {
    if (typeof diag.ordinal !== 'number' || !Number.isInteger(diag.ordinal) || diag.ordinal < 1 || diag.ordinal > 100) {
      throw new ValidationError(`${at}.ordinal`, 'Expected a positive integer up to 100')
    }
  }
}

/**
 * Validate a trusted content-mirror block patch (request boundary).
 *
 * Closed key set + non-terminal status + no `type` transition, using the
 * single rule source in `./contentMirror`. Attachment or membership structure
 * can never ride the exempt path: `type` is rejected here, and Main
 * additionally verifies the resolved row is a mirror-eligible content block
 * (shared allowlist) and that its type is unchanged in-transaction.
 * Ordinary (non-mirror) patches skip this gate entirely.
 */
export function validateContentMirrorPatch(updates: JsonObject, at = 'request.updates'): void {
  for (const key of Object.keys(updates)) {
    if (!CONTENT_MIRROR_PATCH_KEYS.has(key)) {
      throw new ValidationError(`${at}.${key}`, `Content-mirror patch must not carry "${key}"`)
    }
  }
  if ('type' in updates) {
    throw new ValidationError(`${at}.type`, 'Content-mirror patch must not change block type')
  }
  const status = (updates as Record<string, unknown>).status
  if (status !== undefined && status !== null) {
    if (typeof status !== 'string' || CONTENT_MIRROR_TERMINAL_STATUSES.has(status)) {
      throw new ValidationError(`${at}.status`, 'Content-mirror patch must not carry terminal status')
    }
  }
}

const updateBlocksContract: ChatDbContract = {
  allowedKeys: keySet('blocks', 'contentMirror', 'diagnostics', 'resendAttemptId', 'topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, updateBlocksContract.allowedKeys)
    const req = value as UpdateBlocksRequest
    validateResendAttemptId(req.resendAttemptId)
    validateStreamWriteDiagnostics(req.diagnostics)
    if (req.contentMirror !== undefined && typeof req.contentMirror !== 'boolean') {
      throw new ValidationError('request.contentMirror', '[chatdb:update-blocks] Expected a boolean')
    }
    if (req.topicId !== undefined) validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    // Validate blocks is a proper array before iteration
    const blocks = validateJsonObjectArray(req.blocks, 'request.blocks')
    // Blocks are full entities: require both id and messageId, reject reparenting
    for (let i = 0; i < blocks.length; i++) {
      validateIdField(blocks[i], `request.blocks[${i}]`)
      validateMessageIdField(blocks[i], `request.blocks[${i}]`)
    }
  },
  validateResult: voidResult('chatdb:update-blocks')
}

const updateSingleBlockContract: ChatDbContract = {
  allowedKeys: keySet('blockId', 'contentMirror', 'updates', 'diagnostics', 'resendAttemptId', 'topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, updateSingleBlockContract.allowedKeys)
    const req = value as UpdateSingleBlockRequest
    validateNonEmptyString(req.blockId, 'request.blockId')
    validateResendAttemptId(req.resendAttemptId)
    validateStreamWriteDiagnostics(req.diagnostics)
    if (req.contentMirror !== undefined && typeof req.contentMirror !== 'boolean') {
      throw new ValidationError('request.contentMirror', '[chatdb:update-single-block] Expected a boolean')
    }
    if (req.topicId !== undefined) validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    // updates is a partial patch, not a full block — no messageId required
    validateJsonObject(req.updates, 'request.updates')
    // Reject identity/reparenting fields at the shared request boundary
    validateNoIdentityFields(req.updates, new Set(['id', 'messageId', 'sortOrder']), 'request.updates')
    // Trusted content-mirror patch gate: only content-only, non-terminal
    // fields may ride the exempt path; anything else fails closed here so a
    // mirror marker can never authorize terminal status or structure.
    if (req.contentMirror === true) {
      validateContentMirrorPatch(req.updates)
    }
  },
  validateResult: voidResult('chatdb:update-single-block')
}

const bulkAddBlocksContract: ChatDbContract = {
  allowedKeys: keySet('blocks', 'resendAttemptId', 'topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, bulkAddBlocksContract.allowedKeys)
    const req = value as BulkAddBlocksRequest
    validateResendAttemptId(req.resendAttemptId)
    if (req.topicId !== undefined) validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    // Validate blocks is a proper array before iteration
    const blocks = validateJsonObjectArray(req.blocks, 'request.blocks')
    // Blocks are full entities: require both id and messageId
    for (let i = 0; i < blocks.length; i++) {
      validateIdField(blocks[i], `request.blocks[${i}]`)
      validateMessageIdField(blocks[i], `request.blocks[${i}]`)
    }
  },
  validateResult: voidResult('chatdb:bulk-add-blocks')
}

const deleteBlocksContract: ChatDbContract = {
  allowedKeys: keySet('blockIds', 'topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, deleteBlocksContract.allowedKeys)
    const req = value as DeleteBlocksRequest
    validateStringArray(req.blockIds, 'request.blockIds')
    if (req.topicId !== undefined) validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
  },
  validateResult: fileCleanupResultValidator('chatdb:delete-blocks')
}

// ---------------------------------------------------------------------------
// Phase 5.1A: Segment contracts
// ---------------------------------------------------------------------------

const listSegmentsContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, listSegmentsContract.allowedKeys)
    const req = value as ListSegmentsRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:list-segments')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      if (!Array.isArray(obj.value)) {
        throw new ValidationError('result.value', '[chatdb:list-segments] Expected array of segments')
      }
      const arr = obj.value as unknown[]
      const seen = new Set<string>()
      for (let i = 0; i < arr.length; i++) {
        const sid = validateSegmentWireBody(arr[i], `result.value[${i}]`, 'chatdb:list-segments', SEGMENT_VALUE_KEYS)
        if (seen.has(sid)) {
          throw new ValidationError(`result.value[${i}].id`, '[chatdb:list-segments] Duplicate segment id')
        }
        seen.add(sid)
      }
    }
  }
}
const SEGMENT_VALUE_KEYS = new Set([
  'id',
  'topicId',
  'name',
  'messageIds',
  'headerMessageId',
  'ownerTopicId',
  'ownerBranchId',
  'route',
  'folded',
  'color',
  'createdAt',
  'updatedAt',
  'sortOrder',
  'firstMessageId',
  'lastMessageId',
  'messageCount'
])

/**
 * Strict SegmentRouteQualification validator (route-qualified view).
 *
 * Exact keys, boolean presence flags, and routeMemberMessageIds as a
 * duplicate-free subset of the group's authoritative messageIds — the
 * qualification is a projection and can never invent members.
 */
function validateSegmentRouteQualification(route: unknown, path: string, channel: string, mids: string[]): void {
  if (route === null || typeof route !== 'object' || Array.isArray(route)) {
    throw new ValidationError(path, `[${channel}] Expected route qualification object`)
  }
  const rec = route as Record<string, unknown>
  const ROUTE_KEYS = new Set(['topicId', 'branchId', 'headerInRoute', 'headerOwnedByRoute', 'routeMemberMessageIds'])
  for (const key of Object.keys(rec)) {
    if (!ROUTE_KEYS.has(key)) {
      throw new ValidationError(`${path}.${key}`, `[${channel}] Unknown key in route qualification: "${key}"`)
    }
  }
  validateNonEmptyString(rec.topicId, `${path}.topicId`)
  if (rec.branchId !== null && (typeof rec.branchId !== 'string' || rec.branchId.length === 0)) {
    throw new ValidationError(`${path}.branchId`, `[${channel}] Expected string|null for branchId`)
  }
  if (typeof rec.headerInRoute !== 'boolean') {
    throw new ValidationError(`${path}.headerInRoute`, `[${channel}] Expected boolean for headerInRoute`)
  }
  if (typeof rec.headerOwnedByRoute !== 'boolean') {
    throw new ValidationError(`${path}.headerOwnedByRoute`, `[${channel}] Expected boolean for headerOwnedByRoute`)
  }
  if (!Array.isArray(rec.routeMemberMessageIds)) {
    throw new ValidationError(`${path}.routeMemberMessageIds`, `[${channel}] Expected routeMemberMessageIds array`)
  }
  const members = new Set(mids)
  const seen = new Set<string>()
  const ids = rec.routeMemberMessageIds as unknown[]
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]
    if (typeof id !== 'string' || id.length === 0) {
      throw new ValidationError(`${path}.routeMemberMessageIds[${i}]`, 'Expected a non-empty string')
    }
    if (seen.has(id)) {
      throw new ValidationError(`${path}.routeMemberMessageIds[${i}]`, `[${channel}] Duplicate route member`)
    }
    seen.add(id)
    if (!members.has(id)) {
      throw new ValidationError(
        `${path}.routeMemberMessageIds[${i}]`,
        `[${channel}] Route member must occur in the group messageIds catalog`
      )
    }
  }
}

/**
 * Strict SegmentWire body validator (authority catalog).
 *
 * Exact keys (color optional omission preserved), nonnegative sortOrder/
 * messageCount, null/bounds consistency for empty vs non-empty membership,
 * and first/last membership with count === messageIds.length.
 * Empty membership (deleted-before-cleanup readback) is consistently
 * null/null/0; it should not normally survive repository empty-delete.
 */
function validateSegmentWireBody(
  seg: unknown,
  path: string,
  channel: string,
  allowedKeys: ReadonlySet<string>
): string {
  if (seg === null || typeof seg !== 'object' || Array.isArray(seg)) {
    throw new ValidationError(path, `[${channel}] Expected segment object`)
  }
  const rec = seg as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!allowedKeys.has(key)) {
      throw new ValidationError(`${path}.${key}`, `[${channel}] Unknown key in segment: "${key}"`)
    }
  }
  validateNonEmptyString(rec.id, `${path}.id`)
  validateNonEmptyString(rec.topicId, `${path}.topicId`)
  if (rec.name !== null && typeof rec.name !== 'string') {
    throw new ValidationError(`${path}.name`, `[${channel}] Expected string|null for name`)
  }
  if (typeof rec.name === 'string' && rec.name.length === 0) {
    // Renderer maps null->'' for display; wire allows empty string but Main
    // always emits string|null. Accept empty to avoid rejecting legacy display mapping.
  }
  if (!Array.isArray(rec.messageIds)) {
    throw new ValidationError(`${path}.messageIds`, `[${channel}] Expected messageIds array`)
  }
  {
    const seenMsg = new Set<string>()
    const mids = rec.messageIds as unknown[]
    for (let j = 0; j < mids.length; j++) {
      const mid = mids[j]
      if (typeof mid !== 'string' || mid.length === 0) {
        throw new ValidationError(`${path}.messageIds[${j}]`, 'Expected a non-empty string')
      }
      if (seenMsg.has(mid)) {
        throw new ValidationError(`${path}.messageIds[${j}]`, `[${channel}] Duplicate segment messageId`)
      }
      seenMsg.add(mid)
    }
  }
  if (rec.folded !== undefined && typeof rec.folded !== 'boolean') {
    throw new ValidationError(`${path}.folded`, `[${channel}] Expected boolean for folded`)
  }
  if (rec.color !== undefined && rec.color !== null && typeof rec.color !== 'string') {
    throw new ValidationError(`${path}.color`, `[${channel}] Expected string|null for color`)
  }
  if (rec.createdAt !== null && rec.createdAt !== undefined && typeof rec.createdAt !== 'string') {
    throw new ValidationError(`${path}.createdAt`, `[${channel}] Expected string|null for createdAt`)
  }
  if (rec.updatedAt !== null && rec.updatedAt !== undefined && typeof rec.updatedAt !== 'string') {
    throw new ValidationError(`${path}.updatedAt`, `[${channel}] Expected string|null for updatedAt`)
  }
  validateNonNegativeInteger(rec.sortOrder, `${path}.sortOrder`)
  validateNonNegativeInteger(rec.messageCount, `${path}.messageCount`)
  validateNonEmptyString(rec.ownerTopicId, `${path}.ownerTopicId`)
  if (rec.ownerBranchId !== null && (typeof rec.ownerBranchId !== 'string' || rec.ownerBranchId.length === 0)) {
    throw new ValidationError(`${path}.ownerBranchId`, `[${channel}] Expected string|null for ownerBranchId`)
  }
  const mids = rec.messageIds as string[]
  const header = rec.headerMessageId
  if (mids.length === 0) {
    if (header !== null) {
      throw new ValidationError(`${path}.headerMessageId`, `[${channel}] Expected null header for empty membership`)
    }
  } else {
    if (typeof header !== 'string' || header.length === 0) {
      throw new ValidationError(
        `${path}.headerMessageId`,
        `[${channel}] Expected non-empty headerMessageId for non-empty membership`
      )
    }
    if (!mids.includes(header)) {
      throw new ValidationError(
        `${path}.headerMessageId`,
        `[${channel}] headerMessageId must be a member of messageIds`
      )
    }
  }
  if (rec.route !== undefined) {
    validateSegmentRouteQualification(rec.route, `${path}.route`, channel, mids)
  }
  const count = rec.messageCount as number
  if (count !== mids.length) {
    throw new ValidationError(
      `${path}.messageCount`,
      `[${channel}] messageCount (${String(count)}) must equal messageIds.length (${String(mids.length)})`
    )
  }
  const first = rec.firstMessageId
  const last = rec.lastMessageId
  if (mids.length === 0) {
    if (first !== null) {
      throw new ValidationError(`${path}.firstMessageId`, `[${channel}] Expected null for empty membership`)
    }
    if (last !== null) {
      throw new ValidationError(`${path}.lastMessageId`, `[${channel}] Expected null for empty membership`)
    }
  } else {
    if (typeof first !== 'string' || first.length === 0) {
      throw new ValidationError(
        `${path}.firstMessageId`,
        `[${channel}] Expected non-empty string for non-empty membership`
      )
    }
    if (typeof last !== 'string' || last.length === 0) {
      throw new ValidationError(
        `${path}.lastMessageId`,
        `[${channel}] Expected non-empty string for non-empty membership`
      )
    }
    if (first !== mids[0]) {
      throw new ValidationError(`${path}.firstMessageId`, `[${channel}] firstMessageId must equal messageIds[0]`)
    }
    if (last !== mids[mids.length - 1]) {
      throw new ValidationError(
        `${path}.lastMessageId`,
        `[${channel}] lastMessageId must equal messageIds[messageIds.length - 1]`
      )
    }
    const set = new Set(mids)
    if (!set.has(first)) {
      throw new ValidationError(`${path}.firstMessageId`, `[${channel}] firstMessageId not in messageIds`)
    }
    if (!set.has(last)) {
      throw new ValidationError(`${path}.lastMessageId`, `[${channel}] lastMessageId not in messageIds`)
    }
  }
  return rec.id as string
}

function validateSegmentResult(channel: string): (result: unknown) => void {
  return (result: unknown): void => {
    validateResultEnvelope(result, channel)
    const obj = result as Record<string, unknown>
    if (obj.ok === true && obj.value !== null && typeof obj.value === 'object' && !Array.isArray(obj.value)) {
      validateSegmentWireBody(obj.value, 'result.value', channel, SEGMENT_VALUE_KEYS)
    }
  }
}

const upsertSegmentContract: ChatDbContract = {
  allowedKeys: keySet('segmentId', 'topicId', 'branchId', 'name', 'messageIds', 'color', 'folded'),
  validate(value: unknown): void {
    validateRequest(value, upsertSegmentContract.allowedKeys)
    const req = value as UpsertSegmentRequest
    validateNonEmptyString(req.segmentId, 'request.segmentId')
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateRequiredBranchId(req.branchId, 'request.branchId')
    if (req.name !== undefined && req.name !== null) {
      validateNonEmptyString(req.name, 'request.name')
    }
    if (req.folded !== undefined && req.folded !== null && typeof req.folded !== 'boolean') {
      throw new ValidationError('request.folded', 'Expected boolean|null for folded')
    }
    if (!Array.isArray(req.messageIds)) {
      throw new ValidationError('request.messageIds', 'Expected an array of message IDs')
    }
    for (let i = 0; i < req.messageIds.length; i++) {
      if (typeof req.messageIds[i] !== 'string' || req.messageIds[i].length === 0) {
        throw new ValidationError(`request.messageIds[${i}]`, 'Expected a non-empty string')
      }
    }
  },
  validateResult: validateSegmentResult('chatdb:upsert-segment')
}

const updateSegmentMetadataContract: ChatDbContract = {
  allowedKeys: keySet('segmentId', 'branchId', 'name', 'color', 'folded'),
  validate(value: unknown): void {
    validateRequest(value, updateSegmentMetadataContract.allowedKeys)
    const req = value as UpdateSegmentMetadataRequest
    validateNonEmptyString(req.segmentId, 'request.segmentId')
    validateRequiredBranchId(req.branchId, 'request.branchId')
    if (req.folded !== undefined && req.folded !== null && typeof req.folded !== 'boolean') {
      throw new ValidationError('request.folded', 'Expected boolean|null for folded')
    }
  },
  validateResult: validateSegmentResult('chatdb:update-segment-metadata')
}

const deleteSegmentContract: ChatDbContract = {
  allowedKeys: keySet('segmentId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, deleteSegmentContract.allowedKeys)
    const req = value as DeleteSegmentRequest
    validateNonEmptyString(req.segmentId, 'request.segmentId')
    validateRequiredBranchId(req.branchId, 'request.branchId')
  },
  validateResult: voidResult('chatdb:delete-segment')
}

const replaceSegmentMembershipContract: ChatDbContract = {
  allowedKeys: keySet('segmentId', 'branchId', 'messageIds'),
  validate(value: unknown): void {
    validateRequest(value, replaceSegmentMembershipContract.allowedKeys)
    const req = value as ReplaceSegmentMembershipRequest
    validateNonEmptyString(req.segmentId, 'request.segmentId')
    validateRequiredBranchId(req.branchId, 'request.branchId')
    if (!Array.isArray(req.messageIds)) {
      throw new ValidationError('request.messageIds', 'Expected an array of message IDs')
    }
    for (let i = 0; i < req.messageIds.length; i++) {
      if (typeof req.messageIds[i] !== 'string' || req.messageIds[i].length === 0) {
        throw new ValidationError(`request.messageIds[${i}]`, 'Expected a non-empty string')
      }
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:replace-segment-membership')
    const obj = result as Record<string, unknown>
    if (obj.ok === true && obj.value !== null) {
      validateSegmentResult('chatdb:replace-segment-membership')(result)
    }
  }
}

// ---------------------------------------------------------------------------
// Phase 5.1A: Message reorder contract
// ---------------------------------------------------------------------------

const reorderMessagesContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messageIds'),
  validate(value: unknown): void {
    validateRequest(value, reorderMessagesContract.allowedKeys)
    const req = value as ReorderMessagesRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    if (!Array.isArray(req.messageIds)) {
      throw new ValidationError('request.messageIds', 'Expected an array of message IDs')
    }
    for (let i = 0; i < req.messageIds.length; i++) {
      if (typeof req.messageIds[i] !== 'string' || req.messageIds[i].length === 0) {
        throw new ValidationError(`request.messageIds[${i}]`, 'Expected a non-empty string')
      }
    }
  },
  validateResult: voidResult('chatdb:reorder-messages')
}

// ---------------------------------------------------------------------------
// Answer-group authority reorder contract (additive semantic command)
// ---------------------------------------------------------------------------

const REORDER_ANSWER_GROUP_VALUE_KEYS = new Set(['topicId', 'askId', 'anchorMessageId', 'orderedMessageIds'])

const reorderAnswerGroupContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'anchorMessageId', 'orderedMessageIds'),
  validate(value: unknown): void {
    validateRequest(value, reorderAnswerGroupContract.allowedKeys)
    const req = value as ReorderAnswerGroupRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.anchorMessageId, 'request.anchorMessageId')
    if (!Array.isArray(req.orderedMessageIds)) {
      throw new ValidationError('request.orderedMessageIds', 'Expected an array of message IDs')
    }
    if (req.orderedMessageIds.length === 0) {
      throw new ValidationError('request.orderedMessageIds', 'orderedMessageIds must not be empty')
    }
    const seen = new Set<string>()
    for (let i = 0; i < req.orderedMessageIds.length; i++) {
      const id = req.orderedMessageIds[i]
      if (typeof id !== 'string' || id.length === 0) {
        throw new ValidationError(`request.orderedMessageIds[${i}]`, 'Expected a non-empty string')
      }
      if (seen.has(id)) {
        throw new ValidationError(
          `request.orderedMessageIds[${i}]`,
          '[chatdb:reorder-answer-group] Duplicate messageId'
        )
      }
      seen.add(id)
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:reorder-answer-group')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:reorder-answer-group] Expected ReorderAnswerGroupResponse object'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:reorder-answer-group] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!REORDER_ANSWER_GROUP_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:reorder-answer-group] Unknown key in success value: "${key}"`
          )
        }
      }
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      validateNonEmptyString(v.askId, 'result.value.askId')
      validateNonEmptyString(v.anchorMessageId, 'result.value.anchorMessageId')
      if (!Array.isArray(v.orderedMessageIds)) {
        throw new ValidationError(
          'result.value.orderedMessageIds',
          '[chatdb:reorder-answer-group] Expected array of orderedMessageIds'
        )
      }
      if ((v.orderedMessageIds as unknown[]).length === 0) {
        throw new ValidationError(
          'result.value.orderedMessageIds',
          '[chatdb:reorder-answer-group] orderedMessageIds must not be empty'
        )
      }
      const seen = new Set<string>()
      let anchorCount = 0
      for (let i = 0; i < (v.orderedMessageIds as unknown[]).length; i++) {
        const id = (v.orderedMessageIds as unknown[])[i]
        if (typeof id !== 'string' || id.length === 0) {
          throw new ValidationError(`result.value.orderedMessageIds[${i}]`, 'Expected a non-empty string')
        }
        if (seen.has(id)) {
          throw new ValidationError(
            `result.value.orderedMessageIds[${i}]`,
            '[chatdb:reorder-answer-group] Duplicate messageId'
          )
        }
        seen.add(id)
        if (id === v.anchorMessageId) anchorCount += 1
      }
      if (anchorCount !== 1) {
        throw new ValidationError(
          'result.value.anchorMessageId',
          '[chatdb:reorder-answer-group] anchorMessageId must appear in orderedMessageIds exactly once'
        )
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Phase 5.1A: File reference query contracts (read-only)
// ---------------------------------------------------------------------------

const listFileRefsByFileContract: ChatDbContract = {
  allowedKeys: keySet('fileId'),
  validate(value: unknown): void {
    validateRequest(value, listFileRefsByFileContract.allowedKeys)
    const req = value as ListFileRefsByFileRequest
    validateNonEmptyString(req.fileId, 'request.fileId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:list-file-refs-by-file')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      if (!Array.isArray(obj.value)) {
        throw new ValidationError('result.value', '[chatdb:list-file-refs-by-file] Expected array of file references')
      }
    }
  }
}

const countFileRefsByFileContract: ChatDbContract = {
  allowedKeys: keySet('fileId'),
  validate(value: unknown): void {
    validateRequest(value, countFileRefsByFileContract.allowedKeys)
    const req = value as CountFileRefsByFileRequest
    validateNonEmptyString(req.fileId, 'request.fileId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:count-file-refs-by-file')
    const obj = result as Record<string, unknown>
    if (obj.ok === true && typeof obj.value !== 'number') {
      throw new ValidationError('result.value', '[chatdb:count-file-refs-by-file] Expected number value')
    }
  }
}

const listBlocksByFileContract: ChatDbContract = {
  allowedKeys: keySet('fileId'),
  validate(value: unknown): void {
    validateRequest(value, listBlocksByFileContract.allowedKeys)
    const req = value as ListBlocksByFileRequest
    validateNonEmptyString(req.fileId, 'request.fileId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:list-blocks-by-file')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      if (!Array.isArray(obj.value)) {
        throw new ValidationError('result.value', '[chatdb:list-blocks-by-file] Expected array of blocks')
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Phase 5.1B: Topic lifecycle contracts
// ---------------------------------------------------------------------------

const updateTopicMetadataContract: ChatDbContract = {
  allowedKeys: keySet(
    'topicId',
    'name',
    'pinned',
    'prompt',
    'isAutoNamingEligible',
    'expectedName',
    'expectedIsAutoNamingEligible'
  ),
  validate(value: unknown): void {
    validateRequest(value, updateTopicMetadataContract.allowedKeys)
    const req = value as UpdateTopicMetadataRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    // Reject identity fields in the patch
    if ('id' in req || 'assistantId' in req || 'createdAt' in req || 'deletedAt' in req) {
      throw new ValidationError(
        'request',
        'Identity fields (id, assistantId, createdAt, deletedAt) must not be present'
      )
    }
    // Validate field types: name must be string|null, prompt must be string|null
    if (req.name !== undefined && req.name !== null && typeof req.name !== 'string') {
      throw new ValidationError('request.name', `Expected string|null, got ${typeof req.name}`)
    }
    if (req.prompt !== undefined && req.prompt !== null && typeof req.prompt !== 'string') {
      throw new ValidationError('request.prompt', `Expected string|null, got ${typeof req.prompt}`)
    }
    // Validate field types: pinned must be boolean|null, isAutoNamingEligible must be boolean|null
    if (req.pinned !== undefined && req.pinned !== null && typeof req.pinned !== 'boolean') {
      throw new ValidationError('request.pinned', `Expected boolean|null, got ${typeof req.pinned}`)
    }
    if (
      req.isAutoNamingEligible !== undefined &&
      req.isAutoNamingEligible !== null &&
      typeof req.isAutoNamingEligible !== 'boolean'
    ) {
      throw new ValidationError(
        'request.isAutoNamingEligible',
        `Expected boolean|null, got ${typeof req.isAutoNamingEligible}`
      )
    }
    // Optional atomic preimage guards for automatic naming (absent = no guard).
    if (req.expectedName !== undefined && req.expectedName !== null && typeof req.expectedName !== 'string') {
      throw new ValidationError('request.expectedName', `Expected string|null, got ${typeof req.expectedName}`)
    }
    if (
      req.expectedIsAutoNamingEligible !== undefined &&
      req.expectedIsAutoNamingEligible !== null &&
      typeof req.expectedIsAutoNamingEligible !== 'boolean'
    ) {
      throw new ValidationError(
        'request.expectedIsAutoNamingEligible',
        `Expected boolean|null, got ${typeof req.expectedIsAutoNamingEligible}`
      )
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:update-topic-metadata')
    const obj = result as Record<string, unknown>
    if (obj.ok === true && obj.value !== null && typeof obj.value === 'object' && !Array.isArray(obj.value)) {
      const v = obj.value as Record<string, unknown>
      if (typeof v.id !== 'string' || v.id.length === 0) {
        throw new ValidationError('result.value.id', '[chatdb:update-topic-metadata] Expected non-empty string id')
      }
      // Validate TopicWire result field types
      if (v.name !== undefined && v.name !== null && typeof v.name !== 'string') {
        throw new ValidationError('result.value.name', '[chatdb:update-topic-metadata] Expected string|null for name')
      }
      if (v.pinned !== undefined && v.pinned !== null && typeof v.pinned !== 'boolean') {
        throw new ValidationError(
          'result.value.pinned',
          '[chatdb:update-topic-metadata] Expected boolean|null for pinned'
        )
      }
      if (v.prompt !== undefined && v.prompt !== null && typeof v.prompt !== 'string') {
        throw new ValidationError(
          'result.value.prompt',
          '[chatdb:update-topic-metadata] Expected string|null for prompt'
        )
      }
      if (
        v.isAutoNamingEligible !== undefined &&
        v.isAutoNamingEligible !== null &&
        typeof v.isAutoNamingEligible !== 'boolean'
      ) {
        throw new ValidationError(
          'result.value.isAutoNamingEligible',
          '[chatdb:update-topic-metadata] Expected boolean|null for isAutoNamingEligible'
        )
      }
    }
  }
}

const softDeleteTopicContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'name'),
  validate(value: unknown): void {
    validateRequest(value, softDeleteTopicContract.allowedKeys)
    const req = value as SoftDeleteTopicRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    if (req.name !== undefined && req.name !== null && typeof req.name !== 'string') {
      throw new ValidationError('request.name', `Expected string|null, got ${typeof req.name}`)
    }
  },
  validateResult: voidResult('chatdb:soft-delete-topic')
}

/**
 * Validate the four mutable TopicWire metadata field types plus id on a
 * result value object. Shared by TopicWire-shaped result validators.
 */
function validateTopicWireValueFields(v: Record<string, unknown>, channel: string): void {
  if (typeof v.id !== 'string' || v.id.length === 0) {
    throw new ValidationError('result.value.id', `[${channel}] Expected non-empty string id`)
  }
  if (v.name !== undefined && v.name !== null && typeof v.name !== 'string') {
    throw new ValidationError('result.value.name', `[${channel}] Expected string|null for name`)
  }
  if (v.pinned !== undefined && v.pinned !== null && typeof v.pinned !== 'boolean') {
    throw new ValidationError('result.value.pinned', `[${channel}] Expected boolean|null for pinned`)
  }
  if (v.prompt !== undefined && v.prompt !== null && typeof v.prompt !== 'string') {
    throw new ValidationError('result.value.prompt', `[${channel}] Expected string|null for prompt`)
  }
  if (
    v.isAutoNamingEligible !== undefined &&
    v.isAutoNamingEligible !== null &&
    typeof v.isAutoNamingEligible !== 'boolean'
  ) {
    throw new ValidationError(
      'result.value.isAutoNamingEligible',
      `[${channel}] Expected boolean|null for isAutoNamingEligible`
    )
  }
}

const restoreTopicContract: ChatDbContract = {
  allowedKeys: keySet('topicId'),
  validate(value: unknown): void {
    validateRequest(value, restoreTopicContract.allowedKeys)
    const req = value as RestoreTopicRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
  },
  // LOCK-532: restore returns the atomically restored TopicWire, or null
  // when no soft-deleted row was restored.
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:restore-topic')
    const obj = result as Record<string, unknown>
    if (obj.ok === true && obj.value !== null) {
      if (typeof obj.value !== 'object' || Array.isArray(obj.value)) {
        throw new ValidationError('result.value', '[chatdb:restore-topic] Expected TopicWire object or null')
      }
      validateTopicWireValueFields(obj.value as Record<string, unknown>, 'chatdb:restore-topic')
    }
  }
}

const listTrashTopicsContract: ChatDbContract = {
  allowedKeys: keySet('assistantId', 'limit', 'cursor'),
  validate(value: unknown): void {
    validateRequest(value, listTrashTopicsContract.allowedKeys)
    const req = value as ListTrashTopicsRequest
    if (req.assistantId !== undefined && req.assistantId !== null) {
      validateNonEmptyString(req.assistantId, 'request.assistantId')
    }
    if (req.limit !== undefined && req.limit !== null) {
      if (
        typeof req.limit !== 'number' ||
        !Number.isFinite(req.limit) ||
        !Number.isInteger(req.limit) ||
        req.limit < 1
      ) {
        throw new ValidationError('request.limit', 'Expected a positive integer')
      }
    }
    if (req.cursor !== undefined && req.cursor !== null) {
      validateNonEmptyString(req.cursor, 'request.cursor')
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:list-trash-topics')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const v = obj.value as Record<string, unknown>
      if (!Array.isArray(v.items)) {
        throw new ValidationError('result.value.items', '[chatdb:list-trash-topics] Expected items array')
      }
      if (typeof v.hasMore !== 'boolean') {
        throw new ValidationError('result.value.hasMore', '[chatdb:list-trash-topics] Expected boolean hasMore')
      }
      // Validate TopicWire fields in each item
      for (let i = 0; i < v.items.length; i++) {
        const item = v.items[i] as Record<string, unknown>
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          throw new ValidationError(`result.value.items[${i}]`, '[chatdb:list-trash-topics] Expected TopicWire object')
        }
        if (typeof item.id !== 'string' || item.id.length === 0) {
          throw new ValidationError(
            `result.value.items[${i}].id`,
            '[chatdb:list-trash-topics] Expected non-empty string id'
          )
        }
        if (item.name !== undefined && item.name !== null && typeof item.name !== 'string') {
          throw new ValidationError(
            `result.value.items[${i}].name`,
            '[chatdb:list-trash-topics] Expected string|null for name'
          )
        }
        if (item.pinned !== undefined && item.pinned !== null && typeof item.pinned !== 'boolean') {
          throw new ValidationError(
            `result.value.items[${i}].pinned`,
            '[chatdb:list-trash-topics] Expected boolean|null for pinned'
          )
        }
        if (item.prompt !== undefined && item.prompt !== null && typeof item.prompt !== 'string') {
          throw new ValidationError(
            `result.value.items[${i}].prompt`,
            '[chatdb:list-trash-topics] Expected string|null for prompt'
          )
        }
        if (
          item.isAutoNamingEligible !== undefined &&
          item.isAutoNamingEligible !== null &&
          typeof item.isAutoNamingEligible !== 'boolean'
        ) {
          throw new ValidationError(
            `result.value.items[${i}].isAutoNamingEligible`,
            '[chatdb:list-trash-topics] Expected boolean|null for isAutoNamingEligible'
          )
        }
      }
    }
  }
}

/**
 * Result validator for FileCleanupResult-shaped responses.
 *
 * Each channel keeps its original shape acceptance (wider payloads such as
 * `deletedTopicIds` still pass); the ONLY new rejection is the authority
 * context-invalidation effect, which belongs exclusively to the two migrated
 * ack channels below. This keeps the shared family unwidened with zero
 * behavior drift for unmigrated paths.
 */
function fileCleanupResultValidator(channel: string): (result: unknown) => void {
  return (result: unknown): void => {
    validateResultEnvelope(result, channel)
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      if (obj.value === null || typeof obj.value !== 'object' || Array.isArray(obj.value)) {
        throw new ValidationError(
          'result.value',
          `[${channel}] Expected FileCleanupResult object, got ${obj.value === null ? 'null' : typeof obj.value}`
        )
      }
      const v = obj.value as Record<string, unknown>
      if ('contextInvalidation' in v) {
        throw new ValidationError(
          'result.value.contextInvalidation',
          `[${channel}] Unknown key in success value: "contextInvalidation"`
        )
      }
      validateStringArray(v.affectedFileIds, `result.value.affectedFileIds`)
      validateJsonObject(v.remainingReferenceCounts, `result.value.remainingReferenceCounts`)
      const counts = v.remainingReferenceCounts as Record<string, unknown>
      for (const key of Object.keys(counts)) {
        if (key.length === 0) {
          throw new ValidationError(
            `result.value.remainingReferenceCounts`,
            `[${channel}] remainingReferenceCounts key must be a non-empty string`
          )
        }
        validateNonNegativeInteger(counts[key], `result.value.remainingReferenceCounts.${key}`)
      }
    }
  }
}

/** Closed-set keys for the update-message-and-blocks ack (cleanup only; notification is envelope `effects`). */
const UPDATE_MESSAGE_AND_BLOCKS_VALUE_KEYS = new Set(['affectedFileIds', 'remainingReferenceCounts'])

/**
 * Result validator for `chatdb:update-message-and-blocks` ONLY.
 *
 * Same file-cleanup payload as the shared family. The topic-scoped
 * notification moved to envelope `effects` (closure + navigation, required
 * by the channel matrix): `contextInvalidation` in the success value is
 * rejected, like every other FileCleanup channel.
 */
function validateUpdateMessageAndBlocksResult(result: unknown): void {
  const channel = 'chatdb:update-message-and-blocks'
  validateResultEnvelope(result, channel)
  const obj = result as Record<string, unknown>
  if (obj.ok === true) {
    const value = obj.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError('result.value', `[${channel}] Expected UpdateMessageAndBlocksResponse object`)
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError('result.value', `[${channel}] Success value must be a plain object`)
    }
    const v = value as Record<string, unknown>
    for (const key of Object.keys(v)) {
      if (!UPDATE_MESSAGE_AND_BLOCKS_VALUE_KEYS.has(key)) {
        throw new ValidationError(`result.value.${key}`, `[${channel}] Unknown key in success value: "${key}"`)
      }
    }
    validateStringArray(v.affectedFileIds, 'result.value.affectedFileIds')
    validateJsonObject(v.remainingReferenceCounts, 'result.value.remainingReferenceCounts')
    const counts = v.remainingReferenceCounts as Record<string, unknown>
    for (const key of Object.keys(counts)) {
      if (key.length === 0) {
        throw new ValidationError(
          'result.value.remainingReferenceCounts',
          `[${channel}] remainingReferenceCounts key must be a non-empty string`
        )
      }
      validateNonNegativeInteger(counts[key], `result.value.remainingReferenceCounts.${key}`)
    }
  }
}

/** Result validator for deletion responses that include exact deletedTopicIds. */
function deletionCleanupResultValidator(channel: string): (result: unknown) => void {
  return (result: unknown): void => {
    validateResultEnvelope(result, channel)
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      if (obj.value === null || typeof obj.value !== 'object' || Array.isArray(obj.value)) {
        throw new ValidationError(
          'result.value',
          `[${channel}] Expected FileCleanupResult with deletedTopicIds, got ${obj.value === null ? 'null' : typeof obj.value}`
        )
      }
      const v = obj.value as Record<string, unknown>
      if ('contextInvalidation' in v) {
        throw new ValidationError(
          'result.value.contextInvalidation',
          `[${channel}] Unknown key in success value: "contextInvalidation"`
        )
      }
      validateStringArray(v.affectedFileIds, `result.value.affectedFileIds`)
      validateJsonObject(v.remainingReferenceCounts, `result.value.remainingReferenceCounts`)
      const counts = v.remainingReferenceCounts as Record<string, unknown>
      for (const key of Object.keys(counts)) {
        if (key.length === 0) {
          throw new ValidationError(
            `result.value.remainingReferenceCounts`,
            `[${channel}] remainingReferenceCounts key must be a non-empty string`
          )
        }
        validateNonNegativeInteger(counts[key], `result.value.remainingReferenceCounts.${key}`)
      }
      // Exact authoritative deleted IDs — string array, may be empty, never null/undefined, unknown keys rejected at envelope level already
      validateStringArray(v.deletedTopicIds, `result.value.deletedTopicIds`)
    }
  }
}

const hardDeleteTopicContract: ChatDbContract = {
  allowedKeys: keySet('topicId'),
  validate(value: unknown): void {
    validateRequest(value, hardDeleteTopicContract.allowedKeys)
    const req = value as HardDeleteTopicRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
  },
  validateResult: deletionCleanupResultValidator('chatdb:hard-delete-topic')
}

const purgeExpiredTopicsContract: ChatDbContract = {
  allowedKeys: keySet('cutoffTimestamp'),
  validate(value: unknown): void {
    validateRequest(value, purgeExpiredTopicsContract.allowedKeys)
    const req = value as PurgeExpiredTopicsRequest
    validateIso8601Timestamp(req.cutoffTimestamp, 'request.cutoffTimestamp')
  },
  validateResult: deletionCleanupResultValidator('chatdb:purge-expired-topics')
}

const emptyTrashTopicsContract: ChatDbContract = {
  allowedKeys: keySet('assistantId'),
  validate(value: unknown): void {
    validateRequest(value, emptyTrashTopicsContract.allowedKeys)
    const req = value as EmptyTrashTopicsRequest
    validateNonEmptyString(req.assistantId, 'request.assistantId')
  },
  // LOCK-531: one aggregate FileCleanupResult for the whole transaction.
  validateResult: deletionCleanupResultValidator('chatdb:empty-trash-topics')
}

const transferTopicOwnershipContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'assistantId'),
  validate(value: unknown): void {
    validateRequest(value, transferTopicOwnershipContract.allowedKeys)
    const req = value as TransferTopicOwnershipRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateNonEmptyString(req.assistantId, 'request.assistantId')
  },
  validateResult: voidResult('chatdb:transfer-topic-ownership')
}

const resetAssistantTopicsContract: ChatDbContract = {
  allowedKeys: keySet('assistantId', 'replacementTopicId'),
  validate(value: unknown): void {
    validateRequest(value, resetAssistantTopicsContract.allowedKeys)
    const req = value as ResetAssistantTopicsRequest
    validateNonEmptyString(req.assistantId, 'request.assistantId')
    validateNonEmptyString(req.replacementTopicId, 'request.replacementTopicId')
  },
  validateResult(value: unknown): void {
    validateResultEnvelope(value, 'chatdb:reset-assistant-topics')
    const envelope = value as Record<string, unknown>
    if (
      envelope.ok !== true ||
      envelope.value === null ||
      typeof envelope.value !== 'object' ||
      Array.isArray(envelope.value)
    ) {
      return
    }
    const result = envelope.value as Record<string, unknown>
    const cleanup = result.cleanup
    if (cleanup === null || typeof cleanup !== 'object' || Array.isArray(cleanup)) {
      throw new ValidationError('result.value.cleanup', '[chatdb:reset-assistant-topics] Expected cleanup object')
    }
    fileCleanupResultValidator('chatdb:reset-assistant-topics')({ ok: true, value: cleanup })
    const replacement = result.replacementTopic
    if (replacement === null || typeof replacement !== 'object' || Array.isArray(replacement)) {
      throw new ValidationError('result.replacementTopic', '[chatdb:reset-assistant-topics] Expected TopicWire object')
    }
    validateTopicWireValueFields(replacement as Record<string, unknown>, 'chatdb:reset-assistant-topics')
    // Exact authoritative deleted IDs — empty allowed, never undefined
    validateStringArray(result.deletedTopicIds, 'result.value.deletedTopicIds')
    // replacement topic must never be invalidated — enforce at the shared
    // contract boundary so a malformed envelope is fail-closed
    const replacementId = (replacement as Record<string, unknown>).id as string
    if ((result.deletedTopicIds as string[]).includes(replacementId)) {
      throw new ValidationError(
        'result.value.deletedTopicIds',
        '[chatdb:reset-assistant-topics] deletedTopicIds must not contain replacementTopic.id'
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Phase 5.1B: Compound mutation contracts
// ---------------------------------------------------------------------------

/** Validate a MessageBlockEntry array in a compound request. */
function validateEntries(entries: unknown, path: string): void {
  if (!Array.isArray(entries)) {
    throw new ValidationError(path, 'Expected an array')
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as Record<string, unknown>
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ValidationError(`${path}[${i}]`, 'Expected an object with message and blocks')
    }
    validateJsonObject(entry.message, `${path}[${i}].message`)
    validateIdField(entry.message as any, `${path}[${i}].message`)
    const blocks = validateJsonObjectArray(entry.blocks, `${path}[${i}].blocks`)
    for (let j = 0; j < blocks.length; j++) {
      validateIdField(blocks[j], `${path}[${i}].blocks[${j}]`)
      validateMessageIdField(blocks[j], `${path}[${i}].blocks[${j}]`)
    }
  }
}

const cloneMessagesToTopicContract: ChatDbContract = {
  allowedKeys: keySet('targetTopicId', 'branchId', 'assistantId', 'entries'),
  validate(value: unknown): void {
    validateRequest(value, cloneMessagesToTopicContract.allowedKeys)
    const req = value as CloneMessagesToTopicRequest
    validateNonEmptyString(req.targetTopicId, 'request.targetTopicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    if (req.assistantId !== undefined) {
      validateNonEmptyString(req.assistantId, 'request.assistantId')
    }
    validateEntries(req.entries, 'request.entries')
  },
  validateResult: voidResult('chatdb:clone-messages-to-topic')
}

const branchMessagesToTopicContract: ChatDbContract = {
  allowedKeys: keySet('sourceTopicId', 'branchId', 'targetTopicId', 'anchorMessageId', 'assistantId'),
  validate(value: unknown): void {
    validateRequest(value, branchMessagesToTopicContract.allowedKeys)
    const req = value as BranchMessagesToTopicRequest
    validateNonEmptyString(req.sourceTopicId, 'request.sourceTopicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.targetTopicId, 'request.targetTopicId')
    validateNonEmptyString(req.anchorMessageId, 'request.anchorMessageId')
    if (req.assistantId !== undefined) {
      validateNonEmptyString(req.assistantId, 'request.assistantId')
    }
  },
  validateResult(result: unknown): void {
    // Mirrors fetch-messages success shape: { messages: JsonObject[], blocks: JsonObject[] }
    validateResultEnvelope(result, 'chatdb:branch-messages-to-topic', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:branch-messages-to-topic] Expected object with "messages" and "blocks"'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError(
          'result.value',
          '[chatdb:branch-messages-to-topic] Success value must be a plain object'
        )
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_MESSAGES_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:branch-messages-to-topic] Unknown key in success value: "${key}"`
          )
        }
      }
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
    }
  }
}

/**
 * Cross-topic history reference (Reference/Copy = Reference). Wires:
 * { targetTopicId, sourceTopicId, sourceBranchId(null ok), anchorMessageId,
 *   sourceName(null ok), createdAt(null ok), updatedAt(null ok) }.
 */
const TOPIC_REFERENCE_WIRE_KEYS = new Set([
  'targetTopicId',
  'sourceTopicId',
  'sourceBranchId',
  'anchorMessageId',
  'sourceName',
  'createdAt',
  'updatedAt'
])

function validateTopicReferenceWire(value: unknown, path: string, channel: string): void {
  validateJsonObject(value, path)
  const v = value as Record<string, unknown>
  for (const key of Object.keys(v)) {
    if (!TOPIC_REFERENCE_WIRE_KEYS.has(key)) {
      throw new ValidationError(`${path}.${key}`, `[${channel}] Unknown key in reference wire: "${key}"`)
    }
  }
  validateNonEmptyString(v.targetTopicId, `${path}.targetTopicId`)
  validateNonEmptyString(v.sourceTopicId, `${path}.sourceTopicId`)
  if (v.sourceBranchId !== null) {
    validateNonEmptyString(v.sourceBranchId, `${path}.sourceBranchId`)
  }
  validateNonEmptyString(v.anchorMessageId, `${path}.anchorMessageId`)
  if (v.sourceName !== null) {
    validateNonEmptyString(v.sourceName, `${path}.sourceName`)
  }
  if (v.createdAt !== null && v.createdAt !== undefined) {
    validateNonEmptyString(v.createdAt, `${path}.createdAt`)
  }
  if (v.updatedAt !== null && v.updatedAt !== undefined) {
    validateNonEmptyString(v.updatedAt, `${path}.updatedAt`)
  }
}

const CREATE_REFERENCED_TOPIC_VALUE_KEYS = new Set(['topicId', 'reference', 'messages', 'blocks'])

const createReferencedTopicContract: ChatDbContract = {
  allowedKeys: keySet('sourceTopicId', 'branchId', 'targetTopicId', 'anchorMessageId', 'assistantId', 'name'),
  validate(value: unknown): void {
    validateRequest(value, createReferencedTopicContract.allowedKeys)
    const req = value as CreateReferencedTopicRequest
    validateNonEmptyString(req.sourceTopicId, 'request.sourceTopicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.targetTopicId, 'request.targetTopicId')
    validateNonEmptyString(req.anchorMessageId, 'request.anchorMessageId')
    if (req.assistantId !== undefined) {
      validateNonEmptyString(req.assistantId, 'request.assistantId')
    }
    if (req.name !== undefined) {
      validateNonEmptyString(req.name, 'request.name')
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:create-referenced-topic', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:create-referenced-topic] Expected object with topicId, reference, messages, blocks'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError(
          'result.value',
          '[chatdb:create-referenced-topic] Success value must be a plain object'
        )
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!CREATE_REFERENCED_TOPIC_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:create-referenced-topic] Unknown key in success value: "${key}"`
          )
        }
      }
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      validateTopicReferenceWire(v.reference, 'result.value.reference', 'chatdb:create-referenced-topic')
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
    }
  }
}

/**
 * Topic-internal branch wire validators (migration 016 model).
 *
 * A branch wire is a plain object with exactly the TopicBranchWire keys:
 * id/topicId/parentBranchId(null allowed)/anchorMessageId/name(null
 * allowed)/createdAt(null allowed)/updatedAt(null allowed), plus the optional
 * Main-derived `inheritedBoundary` placement fact ({kind, messageId}, where
 * `head` carries a null messageId).
 */
const TOPIC_BRANCH_WIRE_KEYS = new Set([
  'id',
  'topicId',
  'parentBranchId',
  'anchorMessageId',
  'inheritedBoundary',
  'name',
  'createdAt',
  'updatedAt'
])

function validateTopicBranchWire(value: unknown, path: string, channel: string): void {
  validateJsonObject(value, path)
  const v = value as Record<string, unknown>
  for (const key of Object.keys(v)) {
    if (!TOPIC_BRANCH_WIRE_KEYS.has(key)) {
      throw new ValidationError(`${path}.${key}`, `[${channel}] Unknown key in branch wire: "${key}"`)
    }
  }
  validateNonEmptyString(v.id, `${path}.id`)
  validateNonEmptyString(v.topicId, `${path}.topicId`)
  if (v.parentBranchId !== null) {
    validateNonEmptyString(v.parentBranchId, `${path}.parentBranchId`)
  }
  validateNonEmptyString(v.anchorMessageId, `${path}.anchorMessageId`)
  if (v.inheritedBoundary !== undefined) {
    const boundary = v.inheritedBoundary
    validateJsonObject(boundary, `${path}.inheritedBoundary`)
    const b = boundary as Record<string, unknown>
    for (const key of Object.keys(b)) {
      if (key !== 'kind' && key !== 'messageId') {
        throw new ValidationError(
          `${path}.inheritedBoundary.${key}`,
          `[${channel}] Unknown key in inherited boundary: "${key}"`
        )
      }
    }
    if (b.kind === 'head') {
      if (b.messageId !== null) {
        throw new ValidationError(
          `${path}.inheritedBoundary.messageId`,
          `[${channel}] Head inheritance boundary must carry a null messageId`
        )
      }
    } else if (b.kind === 'message') {
      validateNonEmptyString(b.messageId, `${path}.inheritedBoundary.messageId`)
    } else {
      throw new ValidationError(
        `${path}.inheritedBoundary.kind`,
        `[${channel}] Inheritance boundary kind must be "message" or "head"`
      )
    }
  }
  if (v.name !== null) {
    validateNonEmptyString(v.name, `${path}.name`)
  }
  if (v.createdAt !== null && v.createdAt !== undefined) {
    validateNonEmptyString(v.createdAt, `${path}.createdAt`)
  }
  if (v.updatedAt !== null && v.updatedAt !== undefined) {
    validateNonEmptyString(v.updatedAt, `${path}.updatedAt`)
  }
}

/**
 * Complete branch catalog validation for semantic acknowledgments.
 *
 * The catalog is always present (empty array when never branched). Unknown or
 * missing catalogs must never silently clear the renderer projection, so the
 * shape is strict: every entry a valid branch wire of THIS topic, no duplicate
 * IDs. Completeness beyond shape (all rows present) is a Main transaction
 * property, asserted by Main tests against the same-transaction read.
 */
function validateBranchCatalog(value: unknown, path: string, channel: string, topicId: string): void {
  if (!Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected branches array`)
  }
  const seen = new Set<string>()
  const arr = value as unknown[]
  for (let i = 0; i < arr.length; i++) {
    validateTopicBranchWire(arr[i], `${path}[${i}]`, channel)
    const rec = arr[i] as Record<string, unknown>
    if (rec.topicId !== topicId) {
      throw new ValidationError(`${path}[${i}].topicId`, `[${channel}] Branch catalog entry topic mismatch`)
    }
    const id = rec.id as string
    if (seen.has(id)) {
      throw new ValidationError(`${path}[${i}].id`, `[${channel}] Duplicate branch id in catalog`)
    }
    seen.add(id)
  }
}

const CREATE_BRANCH_VALUE_KEYS = new Set(['branch', 'messages', 'blocks', 'branches'])

const createBranchContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'parentBranchId', 'anchorMessageId', 'name'),
  validate(value: unknown): void {
    validateRequest(value, createBranchContract.allowedKeys)
    const req = value as CreateBranchRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.parentBranchId, 'request.parentBranchId')
    validateNonEmptyString(req.anchorMessageId, 'request.anchorMessageId')
    if (req.name !== undefined) {
      validateNonEmptyString(req.name, 'request.name')
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:create-branch', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:create-branch] Expected object with branch and effective messages/blocks'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:create-branch] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!CREATE_BRANCH_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:create-branch] Unknown key in success value: "${key}"`
          )
        }
      }
      validateTopicBranchWire(v.branch, 'result.value.branch', 'chatdb:create-branch')
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
      validateBranchCatalog(
        v.branches,
        'result.value.branches',
        'chatdb:create-branch',
        (v.branch as { topicId: string }).topicId
      )
    }
  }
}

const LIST_BRANCHES_VALUE_KEYS = new Set(['topicId', 'branches'])

const listBranchesContract: ChatDbContract = {
  allowedKeys: keySet('topicId'),
  validate(value: unknown): void {
    validateRequest(value, listBranchesContract.allowedKeys)
    const req = value as ListBranchesRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:list-branches', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError('result.value', '[chatdb:list-branches] Expected branches object')
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:list-branches] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!LIST_BRANCHES_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:list-branches] Unknown key in success value: "${key}"`
          )
        }
      }
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      if (!Array.isArray(v.branches)) {
        throw new ValidationError('result.value.branches', '[chatdb:list-branches] Expected branches array')
      }
      for (let i = 0; i < (v.branches as unknown[]).length; i++) {
        validateTopicBranchWire((v.branches as unknown[])[i], `result.value.branches[${i}]`, 'chatdb:list-branches')
      }
    }
  }
}

const RENAME_BRANCH_VALUE_KEYS = new Set(['branch'])

const renameBranchContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'name'),
  validate(value: unknown): void {
    validateRequest(value, renameBranchContract.allowedKeys)
    const req = value as RenameBranchRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateNonEmptyString(req.branchId, 'request.branchId')
    validateNonEmptyString(req.name, 'request.name')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:rename-branch', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError('result.value', '[chatdb:rename-branch] Expected object with branch')
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:rename-branch] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!RENAME_BRANCH_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:rename-branch] Unknown key in success value: "${key}"`
          )
        }
      }
      validateTopicBranchWire(v.branch, 'result.value.branch', 'chatdb:rename-branch')
    }
  }
}

const DELETE_BRANCH_VALUE_KEYS = new Set([
  'topicId',
  'branches',
  'affectedFileIds',
  'remainingReferenceCounts',
  'deletedBranchIds',
  'deletedMessageIds',
  'deletedBlockIds',
  'historySnapshot'
])

const deleteBranchContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, deleteBranchContract.allowedKeys)
    const req = value as DeleteBranchRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateNonEmptyString(req.branchId, 'request.branchId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:delete-branch', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError('result.value', '[chatdb:delete-branch] Expected delete-branch result object')
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:delete-branch] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!DELETE_BRANCH_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:delete-branch] Unknown key in success value: "${key}"`
          )
        }
      }
      validateStringArray(v.deletedBranchIds, 'result.value.deletedBranchIds')
      validateStringArray(v.deletedMessageIds, 'result.value.deletedMessageIds')
      validateStringArray(v.deletedBlockIds, 'result.value.deletedBlockIds')
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      validateBranchCatalog(v.branches, 'result.value.branches', 'chatdb:delete-branch', v.topicId as string)
      validateBranchDeleteHistorySnapshot(v.historySnapshot, 'result.value.historySnapshot')
    }
  }
}

const MOVE_SELECTED_TURNS_VALUE_KEYS = new Set([
  'branch',
  'movedMessageIds',
  'anchorMessageId',
  'parentMessages',
  'parentBlocks',
  'messages',
  'blocks',
  'branches',
  'resolvedContextAnchorGroupKey',
  'sourceContextAnchorTransfer',
  'historySnapshot'
])
const MOVE_CONTEXT_ANCHOR_INHERITANCE_KEYS = new Set(['sourceAnchorGroupKey', 'contextCount'])
const MOVE_SOURCE_ANCHOR_TRANSFER_KEYS = new Set(['fromGroupKey', 'toGroupKey'])

/**
 * Optional renderer-owned context-window inheritance input for a move.
 *
 * Strict shape: a plain object with only the two known keys; the anchor key is
 * `null`/absent or a non-empty string, the window size is `null`/absent or a
 * finite number. Values are facts from the renderer's own assistant settings —
 * Main reads no assistant configuration.
 */
function validateMoveContextAnchorInheritance(value: unknown): void {
  if (value === undefined) return
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(
      'request.contextAnchorInheritance',
      '[chatdb:move-selected-turns] contextAnchorInheritance must be a plain object'
    )
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new ValidationError(
      'request.contextAnchorInheritance',
      '[chatdb:move-selected-turns] contextAnchorInheritance must be a plain object'
    )
  }
  const rec = value as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!MOVE_CONTEXT_ANCHOR_INHERITANCE_KEYS.has(key)) {
      throw new ValidationError(
        `request.contextAnchorInheritance.${key}`,
        `[chatdb:move-selected-turns] Unknown key in contextAnchorInheritance: "${key}"`
      )
    }
  }
  const anchorKey = rec.sourceAnchorGroupKey
  if (anchorKey !== undefined && anchorKey !== null && typeof anchorKey !== 'string') {
    throw new ValidationError(
      'request.contextAnchorInheritance.sourceAnchorGroupKey',
      '[chatdb:move-selected-turns] Expected string sourceAnchorGroupKey or null'
    )
  }
  if (typeof anchorKey === 'string' && anchorKey.length === 0) {
    throw new ValidationError(
      'request.contextAnchorInheritance.sourceAnchorGroupKey',
      '[chatdb:move-selected-turns] sourceAnchorGroupKey must be non-empty or null'
    )
  }
  const contextCount = rec.contextCount
  if (
    contextCount !== undefined &&
    contextCount !== null &&
    (typeof contextCount !== 'number' || !Number.isFinite(contextCount))
  ) {
    throw new ValidationError(
      'request.contextAnchorInheritance.contextCount',
      '[chatdb:move-selected-turns] Expected finite number contextCount or null'
    )
  }
}

const moveSelectedTurnsToNewBranchContract: ChatDbContract = {
  allowedKeys: keySet(
    'topicId',
    'sourceBranchId',
    'selectedGroupIds',
    'expectedSelectedMessageIds',
    'name',
    'contextAnchorInheritance'
  ),
  validate(value: unknown): void {
    validateRequest(value, moveSelectedTurnsToNewBranchContract.allowedKeys)
    const req = value as MoveSelectedTurnsToNewBranchRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.sourceBranchId, 'request.sourceBranchId')
    validateStringArray(req.selectedGroupIds, 'request.selectedGroupIds')
    if (req.selectedGroupIds.length === 0) {
      throw new ValidationError('request.selectedGroupIds', '[chatdb:move-selected-turns] Expected non-empty group IDs')
    }
    for (let i = 0; i < req.selectedGroupIds.length; i++) {
      validateNonEmptyString(req.selectedGroupIds[i], `request.selectedGroupIds[${i}]`)
    }
    validateStringArray(req.expectedSelectedMessageIds, 'request.expectedSelectedMessageIds')
    if (req.expectedSelectedMessageIds.length === 0) {
      throw new ValidationError(
        'request.expectedSelectedMessageIds',
        '[chatdb:move-selected-turns] Expected non-empty expected message IDs'
      )
    }
    for (let i = 0; i < req.expectedSelectedMessageIds.length; i++) {
      validateNonEmptyString(req.expectedSelectedMessageIds[i], `request.expectedSelectedMessageIds[${i}]`)
    }
    if (req.name !== undefined) {
      validateNonEmptyString(req.name, 'request.name')
    }
    validateMoveContextAnchorInheritance(req.contextAnchorInheritance)
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:move-selected-turns-to-new-branch', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:move-selected-turns-to-new-branch] Expected object with branch and moved messages'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError(
          'result.value',
          '[chatdb:move-selected-turns-to-new-branch] Success value must be a plain object'
        )
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!MOVE_SELECTED_TURNS_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:move-selected-turns-to-new-branch] Unknown key in success value: "${key}"`
          )
        }
      }
      validateTopicBranchWire(v.branch, 'result.value.branch', 'chatdb:move-selected-turns-to-new-branch')
      validateStringArray(v.movedMessageIds, 'result.value.movedMessageIds')
      validateNonEmptyString(v.anchorMessageId, 'result.value.anchorMessageId')
      validateJsonObjectArray(v.parentMessages, 'result.value.parentMessages')
      validateJsonObjectArrayBlock(v.parentBlocks, 'result.value.parentBlocks', BLOCK_JSON_PROFILE)
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
      validateBranchCatalog(
        v.branches,
        'result.value.branches',
        'chatdb:move-selected-turns-to-new-branch',
        (v.branch as { topicId: string }).topicId
      )
      validateBranchMoveHistorySnapshot(v.historySnapshot, 'result.value.historySnapshot')
      // Optional, explicitly nullable: absent means Main produced no fact.
      const anchor = v.resolvedContextAnchorGroupKey
      if (anchor !== undefined) {
        if (anchor !== null && typeof anchor !== 'string') {
          throw new ValidationError(
            'result.value.resolvedContextAnchorGroupKey',
            '[chatdb:move-selected-turns-to-new-branch] Expected string resolvedContextAnchorGroupKey or null'
          )
        }
        if (typeof anchor === 'string' && anchor.length === 0) {
          throw new ValidationError(
            'result.value.resolvedContextAnchorGroupKey',
            '[chatdb:move-selected-turns-to-new-branch] resolvedContextAnchorGroupKey must be non-empty or null'
          )
        }
      }
      // Optional source-anchor transfer fact (absent = nothing moved).
      const transfer = v.sourceContextAnchorTransfer
      if (transfer !== undefined) {
        if (transfer === null || typeof transfer !== 'object' || Array.isArray(transfer)) {
          throw new ValidationError(
            'result.value.sourceContextAnchorTransfer',
            '[chatdb:move-selected-turns-to-new-branch] sourceContextAnchorTransfer must be a plain object'
          )
        }
        const transferProto = Object.getPrototypeOf(transfer)
        if (transferProto !== Object.prototype && transferProto !== null) {
          throw new ValidationError(
            'result.value.sourceContextAnchorTransfer',
            '[chatdb:move-selected-turns-to-new-branch] sourceContextAnchorTransfer must be a plain object'
          )
        }
        const rec = transfer as Record<string, unknown>
        for (const key of Object.keys(rec)) {
          if (!MOVE_SOURCE_ANCHOR_TRANSFER_KEYS.has(key)) {
            throw new ValidationError(
              `result.value.sourceContextAnchorTransfer.${key}`,
              `[chatdb:move-selected-turns-to-new-branch] Unknown key in sourceContextAnchorTransfer: "${key}"`
            )
          }
        }
        validateNonEmptyString(rec.fromGroupKey, 'result.value.sourceContextAnchorTransfer.fromGroupKey')
        const to = rec.toGroupKey
        if (to !== null && typeof to !== 'string') {
          throw new ValidationError(
            'result.value.sourceContextAnchorTransfer.toGroupKey',
            '[chatdb:move-selected-turns-to-new-branch] Expected string toGroupKey or null'
          )
        }
        if (typeof to === 'string' && to.length === 0) {
          throw new ValidationError(
            'result.value.sourceContextAnchorTransfer.toGroupKey',
            '[chatdb:move-selected-turns-to-new-branch] toGroupKey must be non-empty or null'
          )
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Operation-scoped branch history replay
//
// The row shapes below are the persisted authority rows a branch mutation
// returns and accepts back for undo/redo. Validation is explicit per field so
// the replay command can never be used as a generic write capability.
// ---------------------------------------------------------------------------

type SnapshotFieldKind =
  | 'string'
  | 'nullable-string'
  | 'integer'
  | 'nullable-integer'
  | 'boolean'
  | 'json'
  | 'string-array'

function validateSnapshotField(value: unknown, path: string, kind: SnapshotFieldKind, channel: string): void {
  switch (kind) {
    case 'string':
      validateNonEmptyString(value, path)
      return
    case 'nullable-string':
      if (value === null) return
      if (typeof value !== 'string') {
        throw new ValidationError(path, `[${channel}] Expected string or null`)
      }
      return
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new ValidationError(path, `[${channel}] Expected a non-negative integer`)
      }
      return
    case 'nullable-integer':
      if (value === null) return
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new ValidationError(path, `[${channel}] Expected an integer or null`)
      }
      return
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw new ValidationError(path, `[${channel}] Expected boolean`)
      }
      return
    case 'json':
      validateJsonObject(value, path)
      return
    case 'string-array':
      validateStringArray(value, path)
      return
  }
}

function validateSnapshotRows(
  value: unknown,
  path: string,
  channel: string,
  fields: Record<string, SnapshotFieldKind>
): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected an array of snapshot rows`)
  }
  if (value.length > MAX_ARRAY_LENGTH) {
    throw new ValidationError(path, `[${channel}] Array length ${value.length} exceeds maximum (${MAX_ARRAY_LENGTH})`)
  }
  const allowed = new Set(Object.keys(fields))
  const out: Record<string, unknown>[] = []
  for (let i = 0; i < value.length; i++) {
    const rowPath = `${path}[${i}]`
    const row = value[i]
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new ValidationError(rowPath, `[${channel}] Expected a plain snapshot row object`)
    }
    const proto = Object.getPrototypeOf(row)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError(rowPath, `[${channel}] Snapshot row must be a plain object`)
    }
    const rec = row as Record<string, unknown>
    for (const key of Object.keys(rec)) {
      if (!allowed.has(key)) {
        throw new ValidationError(`${rowPath}.${key}`, `[${channel}] Unknown key in snapshot row: "${key}"`)
      }
    }
    for (const [key, kind] of Object.entries(fields)) {
      if (!(key in rec)) {
        throw new ValidationError(`${rowPath}.${key}`, `[${channel}] Missing key in snapshot row: "${key}"`)
      }
      validateSnapshotField(rec[key], `${rowPath}.${key}`, kind, channel)
    }
    out.push(rec)
  }
  return out
}

const BRANCH_HISTORY_ROW_FIELDS: Record<string, SnapshotFieldKind> = {
  id: 'string',
  parentBranchId: 'nullable-string',
  anchorMessageId: 'string',
  name: 'nullable-string',
  createdAt: 'nullable-string',
  updatedAt: 'nullable-string',
  overflow: 'json'
}

const BRANCH_HISTORY_MESSAGE_ROW_FIELDS: Record<string, SnapshotFieldKind> = {
  id: 'string',
  topicId: 'string',
  branchId: 'nullable-string',
  role: 'nullable-string',
  content: 'nullable-string',
  status: 'nullable-string',
  askId: 'nullable-string',
  model: 'nullable-string',
  modelId: 'nullable-string',
  assistantId: 'nullable-string',
  createdAt: 'nullable-string',
  updatedAt: 'nullable-string',
  sortOrder: 'integer',
  overflow: 'json'
}

const BRANCH_HISTORY_BLOCK_ROW_FIELDS: Record<string, SnapshotFieldKind> = {
  id: 'string',
  messageId: 'string',
  type: 'nullable-string',
  content: 'nullable-string',
  status: 'nullable-string',
  createdAt: 'nullable-string',
  updatedAt: 'nullable-string',
  sortOrder: 'integer',
  overflow: 'json'
}

const BRANCH_HISTORY_FILE_REFERENCE_ROW_FIELDS: Record<string, SnapshotFieldKind> = {
  id: 'string',
  blockId: 'string',
  fileId: 'string',
  fileName: 'nullable-string',
  filePath: 'nullable-string',
  fileType: 'nullable-string',
  count: 'nullable-integer',
  overflow: 'json'
}

const BRANCH_HISTORY_SEGMENT_ROW_FIELDS: Record<string, SnapshotFieldKind> = {
  id: 'string',
  name: 'nullable-string',
  createdAt: 'nullable-string',
  updatedAt: 'nullable-string',
  sortOrder: 'integer',
  headerMessageId: 'nullable-string',
  overflow: 'json',
  memberIds: 'string-array'
}

const BRANCH_HISTORY_SEGMENT_STATE_ROW_FIELDS: Record<string, SnapshotFieldKind> = {
  id: 'string',
  exists: 'boolean',
  name: 'nullable-string',
  sortOrder: 'nullable-integer',
  headerMessageId: 'nullable-string',
  memberIds: 'string-array'
}

const BRANCH_MOVE_REPARENT_FIELDS: Record<string, SnapshotFieldKind> = {
  branchId: 'string',
  parentBefore: 'nullable-string',
  parentAfter: 'string'
}

function validateSnapshotRow(
  value: unknown,
  path: string,
  channel: string,
  fields: Record<string, SnapshotFieldKind>
): Record<string, unknown> {
  const rows = validateSnapshotRows([value], path, channel, fields)
  return rows[0]
}

/** Validate the branch-row payload of a create snapshot. */
function validateBranchHistoryRow(value: unknown, path: string, channel: string): void {
  validateSnapshotRow(value, path, channel, BRANCH_HISTORY_ROW_FIELDS)
}

/** Validate the move history snapshot returned by / replayed into Main. */
/** Validate a plain snapshot object and reject unknown keys. */
function validateSnapshotObject(
  value: unknown,
  path: string,
  channel: string,
  allowed: readonly string[]
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected a snapshot object`)
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new ValidationError(path, `[${channel}] Snapshot must be a plain object`)
  }
  const rec = value as Record<string, unknown>
  const allowedKeys = new Set(allowed)
  for (const key of Object.keys(rec)) {
    if (!allowedKeys.has(key)) {
      throw new ValidationError(`${path}.${key}`, `[${channel}] Unknown key in snapshot: "${key}"`)
    }
  }
  return rec
}

/** Validate the move history snapshot returned by / replayed into Main. */
export function validateBranchMoveHistorySnapshot(value: unknown, path: string): void {
  const channel = 'chatdb:move-selected-turns-to-new-branch'
  const rec = validateSnapshotObject(value, path, channel, [
    'kind',
    'branch',
    'sourceBranchId',
    'movedMessageIds',
    'sourceOrderBefore',
    'reparented'
  ])
  if (rec.kind !== 'move') {
    throw new ValidationError(`${path}.kind`, `[${channel}] Expected snapshot kind "move"`)
  }
  validateBranchHistoryRow(rec.branch, `${path}.branch`, channel)
  validateOptionalBranchId(rec.sourceBranchId, `${path}.sourceBranchId`)
  validateStringArray(rec.movedMessageIds, `${path}.movedMessageIds`)
  if ((rec.movedMessageIds as string[]).length === 0) {
    throw new ValidationError(`${path}.movedMessageIds`, `[${channel}] Expected at least one moved message`)
  }
  validateStringArray(rec.sourceOrderBefore, `${path}.sourceOrderBefore`)
  if ((rec.sourceOrderBefore as string[]).length === 0) {
    throw new ValidationError(`${path}.sourceOrderBefore`, `[${channel}] Expected a non-empty source order`)
  }
  validateSnapshotRows(rec.reparented, `${path}.reparented`, channel, BRANCH_MOVE_REPARENT_FIELDS)
}

/** Validate the delete history snapshot returned by / replayed into Main. */
export function validateBranchDeleteHistorySnapshot(value: unknown, path: string): void {
  const channel = 'chatdb:delete-branch'
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected a delete history snapshot object`)
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new ValidationError(path, `[${channel}] Delete history snapshot must be a plain object`)
  }
  const rec = value as Record<string, unknown>
  const allowed = new Set([
    'kind',
    'rootBranchId',
    'branches',
    'messages',
    'blocks',
    'fileReferences',
    'segments',
    'segmentsAfter',
    'segmentOrder',
    'boundaries'
  ])
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) {
      throw new ValidationError(`${path}.${key}`, `[${channel}] Unknown key in delete history snapshot: "${key}"`)
    }
  }
  if (rec.kind !== 'delete') {
    throw new ValidationError(`${path}.kind`, `[${channel}] Expected snapshot kind "delete"`)
  }
  validateNonEmptyString(rec.rootBranchId, `${path}.rootBranchId`)
  const branches = validateSnapshotRows(rec.branches, `${path}.branches`, channel, BRANCH_HISTORY_ROW_FIELDS)
  if (branches.length === 0) {
    throw new ValidationError(`${path}.branches`, `[${channel}] Expected at least the deleted root branch row`)
  }
  if (branches[0].id !== rec.rootBranchId) {
    throw new ValidationError(`${path}.branches[0].id`, `[${channel}] Branch rows must be subtree-root first`)
  }
  validateSnapshotRows(rec.messages, `${path}.messages`, channel, BRANCH_HISTORY_MESSAGE_ROW_FIELDS)
  validateSnapshotRows(rec.blocks, `${path}.blocks`, channel, BRANCH_HISTORY_BLOCK_ROW_FIELDS)
  validateSnapshotRows(rec.fileReferences, `${path}.fileReferences`, channel, BRANCH_HISTORY_FILE_REFERENCE_ROW_FIELDS)
  validateSnapshotRows(rec.segments, `${path}.segments`, channel, BRANCH_HISTORY_SEGMENT_ROW_FIELDS)
  const segmentsAfter = validateSnapshotRows(
    rec.segmentsAfter,
    `${path}.segmentsAfter`,
    channel,
    BRANCH_HISTORY_SEGMENT_STATE_ROW_FIELDS
  )
  if (segmentsAfter.length !== (rec.segments as unknown[]).length) {
    throw new ValidationError(
      `${path}.segmentsAfter`,
      `[${channel}] Post-delete segment state must cover every touched segment`
    )
  }
  validateStringArray(rec.segmentOrder, `${path}.segmentOrder`)
  validateInheritanceBoundarySnapshots(rec.boundaries, `${path}.boundaries`, channel)
}

/** Validate any branch operation snapshot carried by a replay request. */
export function validateBranchOperationSnapshot(value: unknown, path: string): void {
  const channel = 'chatdb:replay-branch-operation'
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected a branch operation snapshot object`)
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new ValidationError(path, `[${channel}] Snapshot must be a plain object`)
  }
  const kind = (value as Record<string, unknown>).kind
  switch (kind) {
    case 'create': {
      const row = validateSnapshotRow(value, path, channel, { kind: 'string', branch: 'json' } as unknown as Record<
        string,
        SnapshotFieldKind
      >)
      validateBranchHistoryRow(row.branch, `${path}.branch`, channel)
      return
    }
    case 'rename': {
      const row = validateSnapshotRow(value, path, channel, {
        kind: 'string',
        branchId: 'string',
        beforeName: 'nullable-string',
        afterName: 'nullable-string'
      } as unknown as Record<string, SnapshotFieldKind>)
      if (row.beforeName === row.afterName) {
        throw new ValidationError(`${path}.afterName`, `[${channel}] Rename snapshot must change the name`)
      }
      return
    }
    case 'move':
      validateBranchMoveHistorySnapshot(value, path)
      return
    case 'delete':
      validateBranchDeleteHistorySnapshot(value, path)
      return
    default:
      throw new ValidationError(`${path}.kind`, `[${channel}] Unknown branch operation kind: ${String(kind)}`)
  }
}

const REPLAY_BRANCH_OPERATION_VALUE_KEYS = new Set(['topicId', 'kind', 'direction', 'branchIds', 'messageIds'])

const replayBranchOperationContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'direction', 'snapshot'),
  validate(value: unknown): void {
    validateRequest(value, replayBranchOperationContract.allowedKeys)
    const req = value as ReplayBranchOperationRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    if (req.direction !== 'undo' && req.direction !== 'redo') {
      throw new ValidationError('request.direction', '[chatdb:replay-branch-operation] Expected "undo" or "redo"')
    }
    validateBranchOperationSnapshot(req.snapshot, 'request.snapshot')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:replay-branch-operation', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok !== true) return
    const value = obj.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError('result.value', '[chatdb:replay-branch-operation] Expected an object result')
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError('result.value', '[chatdb:replay-branch-operation] Success value must be a plain object')
    }
    const v = value as Record<string, unknown>
    for (const key of Object.keys(v)) {
      if (!REPLAY_BRANCH_OPERATION_VALUE_KEYS.has(key)) {
        throw new ValidationError(
          `result.value.${key}`,
          `[chatdb:replay-branch-operation] Unknown key in success value: "${key}"`
        )
      }
    }
    validateNonEmptyString(v.topicId, 'result.value.topicId')
    if (v.kind !== 'create' && v.kind !== 'rename' && v.kind !== 'move' && v.kind !== 'delete') {
      throw new ValidationError('result.value.kind', '[chatdb:replay-branch-operation] Unknown operation kind')
    }
    if (v.direction !== 'undo' && v.direction !== 'redo') {
      throw new ValidationError('result.value.direction', '[chatdb:replay-branch-operation] Unknown direction')
    }
    validateStringArray(v.branchIds, 'result.value.branchIds')
    validateStringArray(v.messageIds, 'result.value.messageIds')
  }
}

const RESET_RESEND_VALUE_KEYS = new Set(['affectedFileIds', 'remainingReferenceCounts', 'attempts'])
const RESET_RESEND_ATTEMPT_KEYS = new Set(['messageId', 'attemptId', 'attemptRevision', 'attemptEpoch'])

const SEMANTIC_RESEND_VALUE_KEYS = new Set([
  'affectedFileIds',
  'remainingReferenceCounts',
  'topicId',
  'branchId',
  'askId',
  'userMessage',
  'userBlocks',
  'executionMessages',
  'removedBlockIds',
  'createdMessageIds',
  'mutableMessageIds',
  'attempts'
])

function validateSemanticModelSnapshot(value: unknown, path: string): void {
  validateJsonObject(value, path)
  const rec = value as Record<string, unknown>
  validateNonEmptyString(rec.id, `${path}.id`)
  validateNonEmptyString(rec.provider, `${path}.provider`)
  validateNonEmptyString(rec.name, `${path}.name`)
  validateNonEmptyString(rec.group, `${path}.group`)
}

function validateSemanticResendResult(channel: string): (result: unknown) => void {
  return (result: unknown): void => {
    validateResultEnvelope(result, channel)
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError('result.value', `[${channel}] Expected SemanticResendResponse object`)
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', `[${channel}] Success value must be a plain object`)
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!SEMANTIC_RESEND_VALUE_KEYS.has(key)) {
          throw new ValidationError(`result.value.${key}`, `[${channel}] Unknown key in success value: "${key}"`)
        }
      }
      validateStringArray(v.affectedFileIds, 'result.value.affectedFileIds')
      validateJsonObject(v.remainingReferenceCounts, 'result.value.remainingReferenceCounts')
      const counts = v.remainingReferenceCounts as Record<string, unknown>
      for (const key of Object.keys(counts)) {
        if (key.length === 0) {
          throw new ValidationError(
            'result.value.remainingReferenceCounts',
            `[${channel}] remainingReferenceCounts key must be a non-empty string`
          )
        }
        validateNonNegativeInteger(counts[key], `result.value.remainingReferenceCounts.${key}`)
      }
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      if (v.branchId !== null) {
        validateNonEmptyString(v.branchId, 'result.value.branchId')
      }
      validateNonEmptyString(v.askId, 'result.value.askId')
      validateJsonObject(v.userMessage, 'result.value.userMessage')
      validateIdField(v.userMessage as any, 'result.value.userMessage')
      validateJsonObjectArray(v.userBlocks, 'result.value.userBlocks')
      for (let i = 0; i < (v.userBlocks as unknown[]).length; i++) {
        const b = (v.userBlocks as Record<string, unknown>[])[i]
        validateIdField(b as any, `result.value.userBlocks[${i}]`)
        validateMessageIdField(b as any, `result.value.userBlocks[${i}]`)
      }
      if (!Array.isArray(v.executionMessages) || (v.executionMessages as unknown[]).length === 0) {
        throw new ValidationError('result.value.executionMessages', `[${channel}] Expected non-empty executionMessages`)
      }
      validateEntries(v.executionMessages, 'result.value.executionMessages')
      validateStringArray(v.removedBlockIds, 'result.value.removedBlockIds')
      validateStringArray(v.createdMessageIds, 'result.value.createdMessageIds')
      const created = new Set(v.createdMessageIds as string[])
      if (created.size !== (v.createdMessageIds as string[]).length) {
        throw new ValidationError('result.value.createdMessageIds', `[${channel}] Duplicate createdMessageId`)
      }
      const execIds = (v.executionMessages as Array<{ message: Record<string, unknown> }>).map(
        (e) => e.message?.id as string
      )
      for (const cid of created) {
        if (!execIds.includes(cid)) {
          throw new ValidationError('result.value.createdMessageIds', `[${channel}] createdMessageId not in execution`)
        }
      }
      validateStringArray(v.mutableMessageIds, 'result.value.mutableMessageIds')
      const mutable = v.mutableMessageIds as string[]
      for (const id of mutable) {
        if (!created.has(id)) {
          throw new ValidationError('result.value.mutableMessageIds', `[${channel}] mutable id must be a created id`)
        }
      }
      if (!Array.isArray(v.attempts)) {
        throw new ValidationError('result.value.attempts', `[${channel}] Expected attempts array`)
      }
      const seen = new Set<string>()
      const seenOrders = new Set<string>()
      for (let i = 0; i < (v.attempts as unknown[]).length; i++) {
        const mapped = validateResendAttemptMappingEntry((v.attempts as unknown[])[i], `result.value.attempts[${i}]`)
        if (seen.has(mapped.messageId)) {
          throw new ValidationError(`result.value.attempts[${i}].messageId`, `[${channel}] Duplicate attempt messageId`)
        }
        seen.add(mapped.messageId)
        const orderKey = `${mapped.attemptEpoch}:${mapped.attemptRevision}`
        if (seenOrders.has(orderKey)) {
          throw new ValidationError(
            `result.value.attempts[${i}].attemptRevision`,
            `[${channel}] Duplicate attempt revision in epoch`
          )
        }
        seenOrders.add(orderKey)
      }
      if (seen.size !== execIds.length || !execIds.every((id) => seen.has(id))) {
        throw new ValidationError('result.value.attempts', `[${channel}] attempts must map executionMessages 1:1`)
      }
    }
  }
}

const resendUserMessagesContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'userMessageId', 'assistantId', 'currentModel'),
  validate(value: unknown): void {
    validateRequest(value, resendUserMessagesContract.allowedKeys)
    const req = value as ResendUserMessagesRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.userMessageId, 'request.userMessageId')
    validateNonEmptyString(req.assistantId, 'request.assistantId')
    validateSemanticModelSnapshot(req.currentModel, 'request.currentModel')
  },
  validateResult: validateSemanticResendResult('chatdb:resend-user-messages')
}

const regenerateAssistantMessageContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'assistantMessageId', 'assistantId', 'currentModel'),
  validate(value: unknown): void {
    validateRequest(value, regenerateAssistantMessageContract.allowedKeys)
    const req = value as RegenerateAssistantMessageRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.assistantMessageId, 'request.assistantMessageId')
    validateNonEmptyString(req.assistantId, 'request.assistantId')
    // Optional absence is legal (self-modelId path); when present it must be
    // a strict snapshot. Resend keeps currentModel required.
    if (req.currentModel !== undefined) {
      validateSemanticModelSnapshot(req.currentModel, 'request.currentModel')
    }
  },
  validateResult: validateSemanticResendResult('chatdb:regenerate-assistant-message')
}

const resetMessagesForResendContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messages', 'blockIdsToDelete'),
  validate(value: unknown): void {
    validateRequest(value, resetMessagesForResendContract.allowedKeys)
    const req = value as ResetMessagesForResendRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateEntries(req.messages, 'request.messages')
    validateStringArray(req.blockIdsToDelete, 'request.blockIdsToDelete')
  },
  validateResult(result: unknown): void {
    // File-cleanup facts plus the strictly-closed per-message attempt mapping
    // (SYNC-DATA-055 issuer slice). Unknown value keys fail closed; each
    // mapping entry carries only messageId + attemptId + attemptRevision + attemptEpoch.
    validateResultEnvelope(result, 'chatdb:reset-messages-for-resend')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:reset-messages-for-resend] Expected ResetMessagesForResendResponse object'
        )
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!RESET_RESEND_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:reset-messages-for-resend] Unknown key in success value: "${key}"`
          )
        }
      }
      validateStringArray(v.affectedFileIds, 'result.value.affectedFileIds')
      validateJsonObject(v.remainingReferenceCounts, 'result.value.remainingReferenceCounts')
      const counts = v.remainingReferenceCounts as Record<string, unknown>
      for (const key of Object.keys(counts)) {
        if (key.length === 0) {
          throw new ValidationError(
            'result.value.remainingReferenceCounts',
            '[chatdb:reset-messages-for-resend] remainingReferenceCounts key must be a non-empty string'
          )
        }
        validateNonNegativeInteger(counts[key], `result.value.remainingReferenceCounts.${key}`)
      }
      if (!Array.isArray(v.attempts)) {
        throw new ValidationError('result.value.attempts', '[chatdb:reset-messages-for-resend] Expected attempts array')
      }
      const seen = new Set<string>()
      const seenOrders = new Set<string>()
      for (let i = 0; i < (v.attempts as unknown[]).length; i++) {
        const mapped = validateResendAttemptMappingEntry((v.attempts as unknown[])[i], `result.value.attempts[${i}]`)
        if (seen.has(mapped.messageId)) {
          throw new ValidationError(
            `result.value.attempts[${i}].messageId`,
            '[chatdb:reset-messages-for-resend] Duplicate attempt messageId'
          )
        }
        seen.add(mapped.messageId)
        const orderKey = `${mapped.attemptEpoch}:${mapped.attemptRevision}`
        if (seenOrders.has(orderKey)) {
          throw new ValidationError(
            `result.value.attempts[${i}].attemptRevision`,
            '[chatdb:reset-messages-for-resend] Duplicate attempt revision in epoch'
          )
        }
        seenOrders.add(orderKey)
      }
    }
  }
}

const deleteMessagesWithSegmentsContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messageIds'),
  validate(value: unknown): void {
    validateRequest(value, deleteMessagesWithSegmentsContract.allowedKeys)
    const req = value as DeleteMessagesWithSegmentsRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateStringArray(req.messageIds, 'request.messageIds')
  },
  validateResult: fileCleanupResultValidator('chatdb:delete-messages-with-segments')
}

const DELETE_WITH_DEPENDENTS_VALUE_KEYS = new Set([
  'affectedFileIds',
  'remainingReferenceCounts',
  'topicId',
  'branchId',
  'branches',
  'deletedMessageIds',
  'deletedBlockIds',
  'previousUserMessageIds',
  'remainingUserMessageIds',
  'segments',
  'restoreGroups',
  'segmentSnapshots',
  'boundarySnapshots'
])
const DELETE_WITH_DEPENDENTS_SEGMENT_KEYS = new Set([
  'id',
  'topicId',
  'name',
  'messageIds',
  'headerMessageId',
  'ownerTopicId',
  'ownerBranchId',
  'route',
  'folded',
  'color',
  'createdAt',
  'updatedAt',
  'sortOrder',
  'firstMessageId',
  'lastMessageId',
  'messageCount'
])
const DELETE_WITH_DEPENDENTS_RESTORE_GROUP_KEYS = new Set(['entries', 'positionIndex', 'anchorMessageId'])
const DELETE_WITH_DEPENDENTS_RESTORE_ENTRY_KEYS = new Set(['message', 'blocks'])

const DELETE_WITH_DEPENDENTS_CHANNEL = 'chatdb:delete-messages-with-dependents'

/**
 * Strict SegmentWire validator shared by the post-delete catalog and the
 * pre-delete affected snapshots (same shape, same unknown-key fail-closed).
 * Delegates to the authority catalog body validator so dependents stay in
 * lockstep with list/upsert/update/replace contracts.
 */
function validateDependentsSegmentWire(seg: unknown, path: string): string {
  return validateSegmentWireBody(seg, path, DELETE_WITH_DEPENDENTS_CHANNEL, DELETE_WITH_DEPENDENTS_SEGMENT_KEYS)
}

/** Strict keys of one inheritance-boundary snapshot (delete response + undo request). */
const INHERITANCE_BOUNDARY_SNAPSHOT_KEYS = new Set(['kind', 'id', 'anchorMessageId', 'expectedAnchorMessageId'])

/**
 * Validate one ordered inheritance-boundary snapshot array shared by the
 * delete response and the undo restore request: same shape on both sides, same
 * unknown-key fail-closed, no duplicate (kind, id) pair.
 */
function validateInheritanceBoundarySnapshots(value: unknown, path: string, channel: string): void {
  if (!Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected boundary snapshots array`)
  }
  const seen = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const itemPath = `${path}[${i}]`
    const item = value[i]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new ValidationError(itemPath, `[${channel}] Expected boundary snapshot object`)
    }
    const rec = item as Record<string, unknown>
    for (const key of Object.keys(rec)) {
      if (!INHERITANCE_BOUNDARY_SNAPSHOT_KEYS.has(key)) {
        throw new ValidationError(`${itemPath}.${key}`, `[${channel}] Unknown key in boundary snapshot: "${key}"`)
      }
    }
    const kind = rec.kind
    if (kind !== 'branch' && kind !== 'reference') {
      throw new ValidationError(`${itemPath}.kind`, `[${channel}] Expected kind "branch" or "reference"`)
    }
    if (typeof rec.id !== 'string' || rec.id.length === 0) {
      throw new ValidationError(`${itemPath}.id`, `[${channel}] Expected a non-empty boundary relation id`)
    }
    if (typeof rec.anchorMessageId !== 'string' || rec.anchorMessageId.length === 0) {
      throw new ValidationError(`${itemPath}.anchorMessageId`, `[${channel}] Expected a non-empty anchor message id`)
    }
    if (typeof rec.expectedAnchorMessageId !== 'string' || rec.expectedAnchorMessageId.length === 0) {
      throw new ValidationError(
        `${itemPath}.expectedAnchorMessageId`,
        `[${channel}] Expected a non-empty expected anchor message id`
      )
    }
    const key = `${kind}:${rec.id}`
    if (seen.has(key)) {
      throw new ValidationError(`${itemPath}.id`, `[${channel}] Duplicate boundary snapshot for "${key}"`)
    }
    seen.add(key)
  }
}

const deleteMessagesWithDependentsContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'messageIds'),
  validate(value: unknown): void {
    validateRequest(value, deleteMessagesWithDependentsContract.allowedKeys)
    const req = value as DeleteMessagesWithDependentsRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    if (!Array.isArray(req.messageIds) || req.messageIds.length === 0) {
      throw new ValidationError('request.messageIds', 'Expected a non-empty array of stable root message IDs')
    }
    const seen = new Set<string>()
    for (let i = 0; i < req.messageIds.length; i++) {
      const id = req.messageIds[i]
      if (typeof id !== 'string' || id.length === 0) {
        throw new ValidationError(`request.messageIds[${i}]`, 'Expected a non-empty string')
      }
      if (seen.has(id)) {
        throw new ValidationError(
          `request.messageIds[${i}]`,
          `[${DELETE_WITH_DEPENDENTS_CHANNEL}] Duplicate root message ID at index ${i}`
        )
      }
      seen.add(id)
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, DELETE_WITH_DEPENDENTS_CHANNEL)
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:delete-messages-with-dependents] Expected DeleteMessagesWithDependentsResponse object'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError(
          'result.value',
          '[chatdb:delete-messages-with-dependents] Success value must be a plain object'
        )
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!DELETE_WITH_DEPENDENTS_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:delete-messages-with-dependents] Unknown key in success value: "${key}"`
          )
        }
      }
      validateStringArray(v.affectedFileIds, 'result.value.affectedFileIds')
      validateJsonObject(v.remainingReferenceCounts, 'result.value.remainingReferenceCounts')
      const counts = v.remainingReferenceCounts as Record<string, unknown>
      for (const key of Object.keys(counts)) {
        if (key.length === 0) {
          throw new ValidationError(
            'result.value.remainingReferenceCounts',
            '[chatdb:delete-messages-with-dependents] remainingReferenceCounts key must be a non-empty string'
          )
        }
        validateNonNegativeInteger(counts[key], `result.value.remainingReferenceCounts.${key}`)
      }
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      if (v.branchId !== null) {
        validateNonEmptyString(v.branchId, 'result.value.branchId')
      }
      validateBranchCatalog(
        v.branches,
        'result.value.branches',
        'chatdb:delete-messages-with-dependents',
        v.topicId as string
      )
      // deletedMessageIds: non-empty unique IDs (semantic delete always deletes at least one root).
      if (!Array.isArray(v.deletedMessageIds) || (v.deletedMessageIds as unknown[]).length === 0) {
        throw new ValidationError(
          'result.value.deletedMessageIds',
          '[chatdb:delete-messages-with-dependents] deletedMessageIds must be a non-empty array'
        )
      }
      const deletedSet = new Set<string>()
      {
        const arr = v.deletedMessageIds as unknown[]
        for (let i = 0; i < arr.length; i++) {
          const id = arr[i]
          if (typeof id !== 'string' || id.length === 0) {
            throw new ValidationError(`result.value.deletedMessageIds[${i}]`, 'Expected a non-empty string')
          }
          if (deletedSet.has(id)) {
            throw new ValidationError(
              `result.value.deletedMessageIds[${i}]`,
              '[chatdb:delete-messages-with-dependents] Duplicate deletedMessageId'
            )
          }
          deletedSet.add(id)
        }
      }
      // deletedBlockIds: array (may be empty), unique non-empty strings.
      if (!Array.isArray(v.deletedBlockIds)) {
        throw new ValidationError(
          'result.value.deletedBlockIds',
          '[chatdb:delete-messages-with-dependents] Expected deletedBlockIds array'
        )
      }
      {
        const seen = new Set<string>()
        const arr = v.deletedBlockIds as unknown[]
        for (let i = 0; i < arr.length; i++) {
          const id = arr[i]
          if (typeof id !== 'string' || id.length === 0) {
            throw new ValidationError(`result.value.deletedBlockIds[${i}]`, 'Expected a non-empty string')
          }
          if (seen.has(id)) {
            throw new ValidationError(
              `result.value.deletedBlockIds[${i}]`,
              '[chatdb:delete-messages-with-dependents] Duplicate deletedBlockId'
            )
          }
          seen.add(id)
        }
      }
      // previous/remaining user IDs: arrays (remaining may be empty), unique shape only.
      for (const key of ['previousUserMessageIds', 'remainingUserMessageIds'] as const) {
        if (!Array.isArray(v[key])) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:delete-messages-with-dependents] Expected ${key} array`
          )
        }
        const seen = new Set<string>()
        const arr = v[key] as unknown[]
        for (let i = 0; i < arr.length; i++) {
          const id = arr[i]
          if (typeof id !== 'string' || id.length === 0) {
            throw new ValidationError(`result.value.${key}[${i}]`, 'Expected a non-empty string')
          }
          if (seen.has(id)) {
            throw new ValidationError(
              `result.value.${key}[${i}]`,
              `[chatdb:delete-messages-with-dependents] Duplicate ${key} entry`
            )
          }
          seen.add(id)
        }
      }
      // segments: complete post-delete catalog array (may be empty), strict SegmentWire shapes.
      if (!Array.isArray(v.segments)) {
        throw new ValidationError(
          'result.value.segments',
          '[chatdb:delete-messages-with-dependents] Expected segments array'
        )
      }
      {
        const seenSeg = new Set<string>()
        const segs = v.segments as unknown[]
        for (let i = 0; i < segs.length; i++) {
          const sid = validateDependentsSegmentWire(segs[i], `result.value.segments[${i}]`)
          if (seenSeg.has(sid)) {
            throw new ValidationError(
              `result.value.segments[${i}].id`,
              '[chatdb:delete-messages-with-dependents] Duplicate segment id'
            )
          }
          seenSeg.add(sid)
        }
      }
      // segmentSnapshots: pre-delete full snapshots of affected segments (may be empty).
      if (!Array.isArray(v.segmentSnapshots)) {
        throw new ValidationError(
          'result.value.segmentSnapshots',
          '[chatdb:delete-messages-with-dependents] Expected segmentSnapshots array'
        )
      }
      {
        const seenSnap = new Set<string>()
        const snaps = v.segmentSnapshots as unknown[]
        for (let i = 0; i < snaps.length; i++) {
          const sid = validateDependentsSegmentWire(snaps[i], `result.value.segmentSnapshots[${i}]`)
          if (seenSnap.has(sid)) {
            throw new ValidationError(
              `result.value.segmentSnapshots[${i}].id`,
              '[chatdb:delete-messages-with-dependents] Duplicate segment snapshot id'
            )
          }
          seenSnap.add(sid)
        }
      }
      // restoreGroups: non-empty ordered contiguous restore groups covering exactly the deleted set.
      if (!Array.isArray(v.restoreGroups) || (v.restoreGroups as unknown[]).length === 0) {
        throw new ValidationError(
          'result.value.restoreGroups',
          '[chatdb:delete-messages-with-dependents] restoreGroups must be a non-empty array'
        )
      }
      {
        const covered = new Set<string>()
        const groups = v.restoreGroups as unknown[]
        for (let i = 0; i < groups.length; i++) {
          const gpath = `result.value.restoreGroups[${i}]`
          const group = groups[i] as Record<string, unknown>
          if (group === null || typeof group !== 'object' || Array.isArray(group)) {
            throw new ValidationError(gpath, '[chatdb:delete-messages-with-dependents] Expected restore group object')
          }
          for (const key of Object.keys(group)) {
            if (!DELETE_WITH_DEPENDENTS_RESTORE_GROUP_KEYS.has(key)) {
              throw new ValidationError(
                `${gpath}.${key}`,
                `[chatdb:delete-messages-with-dependents] Unknown key in restore group: "${key}"`
              )
            }
          }
          if (!Array.isArray(group.entries) || (group.entries as unknown[]).length === 0) {
            throw new ValidationError(
              `${gpath}.entries`,
              '[chatdb:delete-messages-with-dependents] Restore group entries must be a non-empty array'
            )
          }
          validateNonNegativeInteger(group.positionIndex, `${gpath}.positionIndex`)
          if (group.anchorMessageId !== null) {
            if (typeof group.anchorMessageId !== 'string' || group.anchorMessageId.length === 0) {
              throw new ValidationError(
                `${gpath}.anchorMessageId`,
                '[chatdb:delete-messages-with-dependents] Expected a non-empty string or null for anchorMessageId'
              )
            }
            if (deletedSet.has(group.anchorMessageId)) {
              throw new ValidationError(
                `${gpath}.anchorMessageId`,
                '[chatdb:delete-messages-with-dependents] Anchor must be a surviving message'
              )
            }
          }
          const entries = group.entries as unknown[]
          for (let j = 0; j < entries.length; j++) {
            const epath = `${gpath}.entries[${j}]`
            const entry = entries[j] as Record<string, unknown>
            if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
              throw new ValidationError(epath, '[chatdb:delete-messages-with-dependents] Expected restore entry object')
            }
            for (const key of Object.keys(entry)) {
              if (!DELETE_WITH_DEPENDENTS_RESTORE_ENTRY_KEYS.has(key)) {
                throw new ValidationError(
                  `${epath}.${key}`,
                  `[chatdb:delete-messages-with-dependents] Unknown key in restore entry: "${key}"`
                )
              }
            }
            validateJsonObject(entry.message, `${epath}.message`)
            if (!Array.isArray(entry.blocks)) {
              throw new ValidationError(
                `${epath}.blocks`,
                '[chatdb:delete-messages-with-dependents] Expected blocks array in restore entry'
              )
            }
            validateJsonObjectArray(entry.blocks, `${epath}.blocks`)
            const mid = (entry.message as Record<string, unknown>).id
            if (typeof mid !== 'string' || mid.length === 0) {
              throw new ValidationError(
                `${epath}.message.id`,
                '[chatdb:delete-messages-with-dependents] Restore entry message must carry a non-empty id'
              )
            }
            if (!deletedSet.has(mid)) {
              throw new ValidationError(
                `${epath}.message.id`,
                '[chatdb:delete-messages-with-dependents] Restore entry message is not in deletedMessageIds'
              )
            }
            if (covered.has(mid)) {
              throw new ValidationError(
                `${epath}.message.id`,
                '[chatdb:delete-messages-with-dependents] Duplicate restore entry message id'
              )
            }
            covered.add(mid)
          }
        }
        if (covered.size !== deletedSet.size) {
          throw new ValidationError(
            'result.value.restoreGroups',
            '[chatdb:delete-messages-with-dependents] Restore groups must cover exactly the deletedMessageIds set'
          )
        }
        validateInheritanceBoundarySnapshots(
          v.boundarySnapshots,
          'result.value.boundarySnapshots',
          'chatdb:delete-messages-with-dependents'
        )
      }
    }
  }
}

const pasteMessagesToTopicContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'entries', 'insertIndex'),
  validate(value: unknown): void {
    validateRequest(value, pasteMessagesToTopicContract.allowedKeys)
    const req = value as PasteMessagesToTopicRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateEntries(req.entries, 'request.entries')
    if (req.insertIndex !== undefined) {
      validateIndex(req.insertIndex, 'request.insertIndex')
    }
  },
  validateResult: fileCleanupResultValidator('chatdb:paste-messages-to-topic')
}

// ---------------------------------------------------------------------------
// Phase 5.1B-2: Search contract
// ---------------------------------------------------------------------------

/** Allowed keys for SearchMessagesResponse success value. */
const SEARCH_RESPONSE_VALUE_KEYS = new Set(['items', 'nextCursor', 'hasMore', 'totalCount'])

/** Allowed keys for each SearchResultItem. */
const SEARCH_RESULT_ITEM_KEYS = new Set([
  'blockId',
  'messageId',
  'topicId',
  'topicName',
  'rawContent',
  'messageCreatedAt'
])

const searchMessagesContract: ChatDbContract = {
  allowedKeys: keySet('keywords', 'matchMode', 'sortOrder', 'pageSize', 'cursor'),
  validate(value: unknown): void {
    validateRequest(value, searchMessagesContract.allowedKeys)
    const req = value as SearchMessagesRequest
    // keywords: must be a string (can be empty for no-op, but must be string)
    if (typeof req.keywords !== 'string') {
      throw new ValidationError('request.keywords', 'Expected string')
    }
    if (req.keywords.length > 1000) {
      throw new ValidationError('request.keywords', 'Keywords too long (max 1000 chars)')
    }
    // matchMode: must be one of the allowed values
    if (req.matchMode !== 'whole-word' && req.matchMode !== 'substring') {
      throw new ValidationError('request.matchMode', 'Expected "whole-word" or "substring"')
    }
    // sortOrder: must be one of the allowed values
    if (req.sortOrder !== 'newest' && req.sortOrder !== 'oldest') {
      throw new ValidationError('request.sortOrder', 'Expected "newest" or "oldest"')
    }
    // pageSize: optional, must be positive integer if provided
    if (req.pageSize !== undefined && req.pageSize !== null) {
      if (
        typeof req.pageSize !== 'number' ||
        !Number.isFinite(req.pageSize) ||
        !Number.isInteger(req.pageSize) ||
        req.pageSize < 1
      ) {
        throw new ValidationError('request.pageSize', 'Expected a positive integer')
      }
      if (req.pageSize > 100) {
        throw new ValidationError('request.pageSize', 'Page size must be at most 100')
      }
    }
    // cursor: optional non-empty base64url string (canonical opaque format).
    // Malformed cursors are rejected here; deeper decode validation happens
    // in the repository and also fails with a validation error (never resets).
    if (req.cursor !== undefined && req.cursor !== null) {
      if (typeof req.cursor !== 'string' || req.cursor.length === 0) {
        throw new ValidationError('request.cursor', 'Expected non-empty string cursor')
      }
      if (!/^[A-Za-z0-9_-]+$/.test(req.cursor)) {
        throw new ValidationError('request.cursor', 'Cursor must be canonical base64url format')
      }
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:search-messages')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError('result.value', '[chatdb:search-messages] Expected response object')
      }
      const v = value as Record<string, unknown>
      // Reject unknown keys in the response value
      for (const key of Object.keys(v)) {
        if (!SEARCH_RESPONSE_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:search-messages] Unknown key in response value: "${key}"`
          )
        }
      }
      if (!Array.isArray(v.items)) {
        throw new ValidationError('result.value.items', '[chatdb:search-messages] Expected items array')
      }
      if (typeof v.hasMore !== 'boolean') {
        throw new ValidationError('result.value.hasMore', '[chatdb:search-messages] Expected boolean hasMore')
      }
      // totalCount: finite non-negative integer
      if (
        typeof v.totalCount !== 'number' ||
        !Number.isFinite(v.totalCount) ||
        !Number.isInteger(v.totalCount) ||
        v.totalCount < 0
      ) {
        throw new ValidationError(
          'result.value.totalCount',
          '[chatdb:search-messages] Expected finite non-negative integer totalCount'
        )
      }
      // nextCursor: optional canonical opaque cursor (non-empty base64url string)
      if (v.nextCursor !== undefined) {
        if (typeof v.nextCursor !== 'string' || v.nextCursor.length === 0 || !/^[A-Za-z0-9_-]+$/.test(v.nextCursor)) {
          throw new ValidationError(
            'result.value.nextCursor',
            '[chatdb:search-messages] Expected canonical non-empty base64url nextCursor'
          )
        }
      }
      // Validate each SearchResultItem (full shape, unknown keys rejected)
      for (let i = 0; i < v.items.length; i++) {
        const item = v.items[i] as Record<string, unknown>
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          throw new ValidationError(
            `result.value.items[${i}]`,
            '[chatdb:search-messages] Expected SearchResultItem object'
          )
        }
        for (const key of Object.keys(item)) {
          if (!SEARCH_RESULT_ITEM_KEYS.has(key)) {
            throw new ValidationError(
              `result.value.items[${i}].${key}`,
              `[chatdb:search-messages] Unknown key in SearchResultItem: "${key}"`
            )
          }
        }
        if (typeof item.blockId !== 'string' || item.blockId.length === 0) {
          throw new ValidationError(
            `result.value.items[${i}].blockId`,
            '[chatdb:search-messages] Expected non-empty string blockId'
          )
        }
        if (typeof item.messageId !== 'string' || item.messageId.length === 0) {
          throw new ValidationError(
            `result.value.items[${i}].messageId`,
            '[chatdb:search-messages] Expected non-empty string messageId'
          )
        }
        if (typeof item.topicId !== 'string' || item.topicId.length === 0) {
          throw new ValidationError(
            `result.value.items[${i}].topicId`,
            '[chatdb:search-messages] Expected non-empty string topicId'
          )
        }
        // topicName: string | null
        if (item.topicName !== null && typeof item.topicName !== 'string') {
          throw new ValidationError(
            `result.value.items[${i}].topicName`,
            '[chatdb:search-messages] Expected string|null topicName'
          )
        }
        // rawContent: string
        if (typeof item.rawContent !== 'string') {
          throw new ValidationError(
            `result.value.items[${i}].rawContent`,
            '[chatdb:search-messages] Expected string rawContent'
          )
        }
        // messageCreatedAt: string | null
        if (item.messageCreatedAt !== null && typeof item.messageCreatedAt !== 'string') {
          throw new ValidationError(
            `result.value.items[${i}].messageCreatedAt`,
            '[chatdb:search-messages] Expected string|null messageCreatedAt'
          )
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// S6.1: Windowed read contract — R-02 latest / R-03 around (typed window)
// ---------------------------------------------------------------------------

function validateBoundedCount(value: unknown, path: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > 100) {
    throw new ValidationError(path, 'Expected an integer between 1 and 100')
  }
}

const FETCH_MESSAGES_WINDOW_VALUE_KEYS = new Set([
  'messages',
  'blocks',
  'window',
  'mutableMessageIds',
  'reference',
  'structure'
])
const FETCH_MESSAGES_WINDOW_META_KEYS = new Set([
  'kind',
  'completeness',
  'topicId',
  'anchorMessageId',
  'requested',
  'firstMessageId',
  'lastMessageId',
  'returnedCount',
  'hasMoreBefore',
  'hasMoreAfter'
])
const FETCH_MESSAGES_WINDOW_REQUESTED_KEYS = new Set(['limit', 'before', 'after'])

const fetchMessagesWindowContract: ChatDbContract = {
  allowedKeys: keySet('kind', 'topicId', 'branchId', 'limit', 'anchorMessageId', 'before', 'after', 'includeStructure'),
  validate(value: unknown): void {
    validateRequest(value, fetchMessagesWindowContract.allowedKeys)
    const req = value as FetchMessagesWindowRequest & Record<string, unknown>
    if (req.kind !== 'latest' && req.kind !== 'around') {
      throw new ValidationError('request.kind', 'Expected "latest" or "around"')
    }
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    if ('includeStructure' in req && req.includeStructure !== undefined) {
      if (typeof req.includeStructure !== 'boolean') {
        throw new ValidationError('request.includeStructure', 'Expected boolean for includeStructure')
      }
    }
    if (req.kind === 'latest') {
      if ('anchorMessageId' in req || 'before' in req || 'after' in req) {
        throw new ValidationError('request', 'Latest window must not contain anchorMessageId, before, or after')
      }
      if (req.limit === undefined) {
        throw new ValidationError('request.limit', 'Expected an integer between 1 and 100')
      }
      validateBoundedCount(req.limit, 'request.limit')
    } else {
      // around
      if ('limit' in req) {
        throw new ValidationError('request', 'Around window must not contain limit')
      }
      validateNonEmptyString(req.anchorMessageId as unknown as string, 'request.anchorMessageId')
      if (req.before === undefined) {
        throw new ValidationError('request.before', 'Expected an integer between 1 and 100')
      }
      if (req.after === undefined) {
        throw new ValidationError('request.after', 'Expected an integer between 1 and 100')
      }
      validateBoundedCount(req.before, 'request.before')
      validateBoundedCount(req.after, 'request.after')
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:fetch-messages-window', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-messages-window] Expected object with messages, blocks, window'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:fetch-messages-window] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_MESSAGES_WINDOW_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:fetch-messages-window] Unknown key in success value: "${key}"`
          )
        }
      }
      // messages / blocks
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
      // window meta
      if (v.window === null || typeof v.window !== 'object' || Array.isArray(v.window)) {
        throw new ValidationError('result.value.window', '[chatdb:fetch-messages-window] Expected window object')
      }
      const w = v.window as Record<string, unknown>
      for (const key of Object.keys(w)) {
        if (!FETCH_MESSAGES_WINDOW_META_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.window.${key}`,
            `[chatdb:fetch-messages-window] Unknown key in window: "${key}"`
          )
        }
      }
      if (w.kind !== 'latest' && w.kind !== 'around') {
        throw new ValidationError(
          'result.value.window.kind',
          '[chatdb:fetch-messages-window] Expected "latest" or "around"'
        )
      }
      if (w.completeness !== 'window') {
        throw new ValidationError(
          'result.value.window.completeness',
          '[chatdb:fetch-messages-window] Expected completeness "window"'
        )
      }
      validateNonEmptyString(w.topicId, 'result.value.window.topicId')
      if (w.anchorMessageId !== undefined && w.anchorMessageId !== null) {
        validateNonEmptyString(w.anchorMessageId, 'result.value.window.anchorMessageId')
      }
      if (w.requested === null || typeof w.requested !== 'object' || Array.isArray(w.requested)) {
        throw new ValidationError(
          'result.value.window.requested',
          '[chatdb:fetch-messages-window] Expected requested object'
        )
      }
      const rq = w.requested as Record<string, unknown>
      for (const key of Object.keys(rq)) {
        if (!FETCH_MESSAGES_WINDOW_REQUESTED_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.window.requested.${key}`,
            `[chatdb:fetch-messages-window] Unknown key in requested: "${key}"`
          )
        }
      }
      // LOCK-S6.1-003/004: strict per-kind requested validation — reject
      // kind/requested mismatch, empty requested, or missing required bounds.
      if (w.kind === 'latest') {
        if (!('limit' in rq)) {
          throw new ValidationError(
            'result.value.window.requested.limit',
            '[chatdb:fetch-messages-window] Latest window must have requested.limit'
          )
        }
        if ('before' in rq || 'after' in rq) {
          throw new ValidationError(
            'result.value.window.requested',
            '[chatdb:fetch-messages-window] Latest window must not have before/after'
          )
        }
        validateBoundedCount(rq.limit, 'result.value.window.requested.limit')
        if (Object.keys(rq).length !== 1) {
          throw new ValidationError(
            'result.value.window.requested',
            '[chatdb:fetch-messages-window] Latest window requested must have exactly limit'
          )
        }
      } else {
        // around
        if (!('before' in rq) || !('after' in rq)) {
          throw new ValidationError(
            'result.value.window.requested',
            '[chatdb:fetch-messages-window] Around window must have requested.before and requested.after'
          )
        }
        if ('limit' in rq) {
          throw new ValidationError(
            'result.value.window.requested',
            '[chatdb:fetch-messages-window] Around window must not have limit'
          )
        }
        validateBoundedCount(rq.before, 'result.value.window.requested.before')
        validateBoundedCount(rq.after, 'result.value.window.requested.after')
        if (Object.keys(rq).length !== 2) {
          throw new ValidationError(
            'result.value.window.requested',
            '[chatdb:fetch-messages-window] Around window requested must have exactly before and after'
          )
        }
      }
      if (w.firstMessageId !== null) {
        validateNonEmptyString(w.firstMessageId, 'result.value.window.firstMessageId')
      }
      if (w.lastMessageId !== null) {
        validateNonEmptyString(w.lastMessageId, 'result.value.window.lastMessageId')
      }
      if (
        typeof w.returnedCount !== 'number' ||
        !Number.isFinite(w.returnedCount) ||
        !Number.isInteger(w.returnedCount) ||
        w.returnedCount < 0
      ) {
        throw new ValidationError(
          'result.value.window.returnedCount',
          '[chatdb:fetch-messages-window] Expected non-negative integer returnedCount'
        )
      }
      if (typeof w.hasMoreBefore !== 'boolean') {
        throw new ValidationError(
          'result.value.window.hasMoreBefore',
          '[chatdb:fetch-messages-window] Expected boolean hasMoreBefore'
        )
      }
      if (typeof w.hasMoreAfter !== 'boolean') {
        throw new ValidationError(
          'result.value.window.hasMoreAfter',
          '[chatdb:fetch-messages-window] Expected boolean hasMoreAfter'
        )
      }
      // Consistency: empty implies null bounds
      if (w.returnedCount === 0) {
        if (w.firstMessageId !== null || w.lastMessageId !== null) {
          throw new ValidationError(
            'result.value.window',
            '[chatdb:fetch-messages-window] Empty window must have null first/lastMessageId'
          )
        }
      } else {
        if (w.firstMessageId === null || w.lastMessageId === null) {
          throw new ValidationError(
            'result.value.window',
            '[chatdb:fetch-messages-window] Non-empty window must have first/lastMessageId'
          )
        }
      }
      if (!Array.isArray(v.mutableMessageIds)) {
        throw new ValidationError(
          'result.value.mutableMessageIds',
          '[chatdb:fetch-messages-window] Expected mutableMessageIds string array'
        )
      }
      const returnedIds = new Set<string>()
      if (Array.isArray(v.messages)) {
        for (const m of v.messages as Array<Record<string, unknown>>) {
          if (m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string') {
            returnedIds.add((m as { id: string }).id)
          }
        }
      }
      for (let i = 0; i < (v.mutableMessageIds as unknown[]).length; i++) {
        const id = (v.mutableMessageIds as unknown[])[i]
        if (typeof id !== 'string' || id.length === 0) {
          throw new ValidationError(
            `result.value.mutableMessageIds[${i}]`,
            '[chatdb:fetch-messages-window] Expected non-empty string message ID'
          )
        }
        if (!returnedIds.has(id)) {
          throw new ValidationError(
            `result.value.mutableMessageIds[${i}]`,
            '[chatdb:fetch-messages-window] mutableMessageIds must be subset of returned messages'
          )
        }
      }
      // Optional history-reference metadata (absent/null for ordinary topics).
      if (v.reference !== undefined && v.reference !== null) {
        const ref = v.reference
        if (typeof ref !== 'object' || Array.isArray(ref)) {
          throw new ValidationError(
            'result.value.reference',
            '[chatdb:fetch-messages-window] Expected reference object or null'
          )
        }
        const r = ref as Record<string, unknown>
        const REF_VALUE_KEYS = [
          'sourceTopicId',
          'sourceBranchId',
          'anchorMessageId',
          'sourceName',
          'status',
          'boundaryMessageId'
        ] as const
        const REF_KEYS = new Set<string>([...REF_VALUE_KEYS, 'layers'])
        /** Validate one relation's own fields (shared by the meta and each layer). */
        const validateRefFields = (entry: Record<string, unknown>, at: string): void => {
          validateNonEmptyString(entry.sourceTopicId, `${at}.sourceTopicId`)
          if (entry.sourceBranchId !== null) {
            validateNonEmptyString(entry.sourceBranchId, `${at}.sourceBranchId`)
          }
          validateNonEmptyString(entry.anchorMessageId, `${at}.anchorMessageId`)
          if (entry.sourceName !== null) {
            validateNonEmptyString(entry.sourceName, `${at}.sourceName`)
          }
          if (entry.status !== 'available' && entry.status !== 'missing') {
            throw new ValidationError(
              `${at}.status`,
              '[chatdb:fetch-messages-window] Expected reference status "available" or "missing"'
            )
          }
          if (entry.boundaryMessageId !== null) {
            validateNonEmptyString(entry.boundaryMessageId, `${at}.boundaryMessageId`)
          }
          // A missing relation has no materialized boundary; an available one
          // always reports the message its divider is placed after.
          if (entry.status === 'missing' && entry.boundaryMessageId !== null) {
            throw new ValidationError(
              `${at}.boundaryMessageId`,
              '[chatdb:fetch-messages-window] Missing reference must have a null boundaryMessageId'
            )
          }
          if (entry.status === 'available' && entry.boundaryMessageId === null) {
            throw new ValidationError(
              `${at}.boundaryMessageId`,
              '[chatdb:fetch-messages-window] Available reference must have a boundaryMessageId'
            )
          }
        }
        for (const key of Object.keys(r)) {
          if (!REF_KEYS.has(key)) {
            throw new ValidationError(
              `result.value.reference.${key}`,
              `[chatdb:fetch-messages-window] Unknown key in reference: "${key}"`
            )
          }
        }
        validateRefFields(r, 'result.value.reference')
        // Materialized reference layers (nearest first). Each layer is this
        // same strict shape plus the relation target ("which relation this
        // layer is"). The chain is gap-free and duplicate-free so every
        // divider has a stable unique identity, and the nearest layer mirrors
        // the relation metadata above so the chain cannot contradict it.
        if (r.layers !== undefined) {
          if (!Array.isArray(r.layers) || r.layers.length === 0) {
            throw new ValidationError(
              'result.value.reference.layers',
              '[chatdb:fetch-messages-window] Expected a non-empty reference layer array'
            )
          }
          const layerTargets = new Set<string>()
          const LAYER_KEYS = new Set<string>([...REF_VALUE_KEYS, 'targetTopicId'])
          for (let i = 0; i < r.layers.length; i++) {
            const at = `result.value.reference.layers[${i}]`
            const layer = r.layers[i]
            if (typeof layer !== 'object' || layer === null || Array.isArray(layer)) {
              throw new ValidationError(at, '[chatdb:fetch-messages-window] Expected a reference layer object')
            }
            const l = layer as Record<string, unknown>
            for (const key of Object.keys(l)) {
              if (!LAYER_KEYS.has(key)) {
                throw new ValidationError(
                  `${at}.${key}`,
                  `[chatdb:fetch-messages-window] Unknown key in reference layer: "${key}"`
                )
              }
            }
            validateNonEmptyString(l.targetTopicId, `${at}.targetTopicId`)
            const targetTopicId = l.targetTopicId as string
            if (layerTargets.has(targetTopicId)) {
              throw new ValidationError(
                `${at}.targetTopicId`,
                '[chatdb:fetch-messages-window] Reference layer target topics must be unique'
              )
            }
            layerTargets.add(targetTopicId)
            if (i === 0) {
              if (targetTopicId !== (w.topicId as string)) {
                throw new ValidationError(
                  `${at}.targetTopicId`,
                  '[chatdb:fetch-messages-window] First reference layer must target the read topic'
                )
              }
              for (const key of REF_VALUE_KEYS) {
                if (l[key] !== r[key]) {
                  throw new ValidationError(
                    `${at}.${key}`,
                    '[chatdb:fetch-messages-window] First reference layer must mirror reference metadata'
                  )
                }
              }
            } else if (l.status !== 'available' || l.boundaryMessageId === null) {
              // Ancestor layers are emitted only while materialized; an
              // unmaterialized upstream boundary must never be reported.
              throw new ValidationError(
                `${at}.status`,
                '[chatdb:fetch-messages-window] Ancestor reference layers must be available with a boundary'
              )
            }
            validateRefFields(l, at)
          }
        }
      }
      // Optional bundled structure (present ONLY when includeStructure:true).
      // Absent/null = lightweight window. Empty catalog is valid (known-empty).
      if (v.structure !== undefined && v.structure !== null) {
        validateWindowStructure(v.structure, v.window)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Window bundled structure validator (neutral catalog + route qualification)
// ---------------------------------------------------------------------------

const WINDOW_STRUCTURE_KEYS = new Set(['catalog', 'route'])
const WINDOW_STRUCTURE_ROUTE_KEYS = new Set(['topicId', 'branchId', 'qualifications'])
const WINDOW_STRUCTURE_QUAL_KEYS = new Set([
  'segmentId',
  'headerInRoute',
  'headerOwnedByRoute',
  'routeMemberMessageIds',
  'turnCount'
])
const WINDOW_STRUCTURE_CATALOG_KEYS = new Set([
  'id',
  'topicId',
  'name',
  'messageIds',
  'headerMessageId',
  'ownerTopicId',
  'ownerBranchId',
  'color',
  'createdAt',
  'updatedAt',
  'sortOrder',
  'firstMessageId',
  'lastMessageId',
  'messageCount'
])

function validateWindowStructure(structure: unknown, windowMeta: unknown): void {
  const channel = 'chatdb:fetch-messages-window'
  if (structure === null || typeof structure !== 'object' || Array.isArray(structure)) {
    throw new ValidationError('result.value.structure', `[${channel}] Expected structure object`)
  }
  const s = structure as Record<string, unknown>
  for (const key of Object.keys(s)) {
    if (!WINDOW_STRUCTURE_KEYS.has(key)) {
      throw new ValidationError(`result.value.structure.${key}`, `[${channel}] Unknown key in structure: "${key}"`)
    }
  }
  if (!Array.isArray(s.catalog)) {
    throw new ValidationError('result.value.structure.catalog', `[${channel}] Expected catalog array`)
  }
  const w = windowMeta as Record<string, unknown>
  const windowTopicId = w.topicId as string
  const catalog = s.catalog as unknown[]
  const seenCatalog = new Set<string>()
  const catalogById = new Map<string, string[]>()
  for (let i = 0; i < catalog.length; i++) {
    const at = `result.value.structure.catalog[${i}]`
    // Neutral catalog: full SegmentWire body but MUST NOT carry a route block.
    const sid = validateSegmentWireBody(catalog[i], at, channel, WINDOW_STRUCTURE_CATALOG_KEYS)
    const rec = catalog[i] as Record<string, unknown>
    if ('route' in rec) {
      throw new ValidationError(`${at}.route`, `[${channel}] Catalog entries must be neutral (no route)`)
    }
    if (seenCatalog.has(sid)) {
      throw new ValidationError(`${at}.id`, `[${channel}] Duplicate catalog segment id`)
    }
    seenCatalog.add(sid)
    catalogById.set(sid, (rec.messageIds as string[]).slice())
  }
  if (s.route === null || typeof s.route !== 'object' || Array.isArray(s.route)) {
    throw new ValidationError('result.value.structure.route', `[${channel}] Expected route object`)
  }
  const r = s.route as Record<string, unknown>
  for (const key of Object.keys(r)) {
    if (!WINDOW_STRUCTURE_ROUTE_KEYS.has(key)) {
      throw new ValidationError(
        `result.value.structure.route.${key}`,
        `[${channel}] Unknown key in structure route: "${key}"`
      )
    }
  }
  validateNonEmptyString(r.topicId, 'result.value.structure.route.topicId')
  if (r.topicId !== windowTopicId) {
    throw new ValidationError(
      'result.value.structure.route.topicId',
      `[${channel}] Structure route topicId must echo the window topicId`
    )
  }
  if (r.branchId !== null && (typeof r.branchId !== 'string' || r.branchId.length === 0)) {
    throw new ValidationError(
      'result.value.structure.route.branchId',
      `[${channel}] Expected string|null for structure route branchId`
    )
  }
  if (!Array.isArray(r.qualifications)) {
    throw new ValidationError(
      'result.value.structure.route.qualifications',
      `[${channel}] Expected qualifications array`
    )
  }
  const quals = r.qualifications as unknown[]
  const seenQual = new Set<string>()
  for (let i = 0; i < quals.length; i++) {
    const at = `result.value.structure.route.qualifications[${i}]`
    const q = quals[i]
    if (q === null || typeof q !== 'object' || Array.isArray(q)) {
      throw new ValidationError(at, `[${channel}] Expected qualification object`)
    }
    const rec = q as Record<string, unknown>
    for (const key of Object.keys(rec)) {
      if (!WINDOW_STRUCTURE_QUAL_KEYS.has(key)) {
        throw new ValidationError(`${at}.${key}`, `[${channel}] Unknown key in qualification: "${key}"`)
      }
    }
    validateNonEmptyString(rec.segmentId, `${at}.segmentId`)
    const sid = rec.segmentId as string
    if (seenQual.has(sid)) {
      throw new ValidationError(`${at}.segmentId`, `[${channel}] Duplicate qualification segmentId`)
    }
    seenQual.add(sid)
    if (!catalogById.has(sid)) {
      throw new ValidationError(`${at}.segmentId`, `[${channel}] Qualification must reference the bundled catalog`)
    }
    if (typeof rec.headerInRoute !== 'boolean') {
      throw new ValidationError(`${at}.headerInRoute`, `[${channel}] Expected boolean for headerInRoute`)
    }
    if (typeof rec.headerOwnedByRoute !== 'boolean') {
      throw new ValidationError(`${at}.headerOwnedByRoute`, `[${channel}] Expected boolean for headerOwnedByRoute`)
    }
    if (!Array.isArray(rec.routeMemberMessageIds)) {
      throw new ValidationError(`${at}.routeMemberMessageIds`, `[${channel}] Expected routeMemberMessageIds array`)
    }
    const mids = catalogById.get(sid) ?? []
    const memberSet = new Set(mids)
    const seen = new Set<string>()
    const ids = rec.routeMemberMessageIds as unknown[]
    for (let j = 0; j < ids.length; j++) {
      const id = ids[j]
      if (typeof id !== 'string' || id.length === 0) {
        throw new ValidationError(`${at}.routeMemberMessageIds[${j}]`, 'Expected a non-empty string')
      }
      if (seen.has(id)) {
        throw new ValidationError(`${at}.routeMemberMessageIds[${j}]`, `[${channel}] Duplicate route member`)
      }
      seen.add(id)
      if (!memberSet.has(id)) {
        throw new ValidationError(
          `${at}.routeMemberMessageIds[${j}]`,
          `[${channel}] Route member must occur in the catalog messageIds`
        )
      }
    }
    // Additive optional turn count: absent means unknown (old producers,
    // all-unmapped members). When present it must be a non-negative
    // integer turn total — never a fallback to a member count.
    if (rec.turnCount !== undefined) {
      if (typeof rec.turnCount !== 'number' || !Number.isInteger(rec.turnCount) || rec.turnCount < 0) {
        throw new ValidationError(`${at}.turnCount`, `[${channel}] Expected non-negative integer for turnCount`)
      }
    }
  }
  // Foreign check: every catalog group must have exactly one qualification
  // (no missing, no extra). Empty catalog => zero qualifications.
  if (seenQual.size !== seenCatalog.size) {
    throw new ValidationError(
      'result.value.structure.route.qualifications',
      `[${channel}] Qualifications must cover every catalog segment exactly once`
    )
  }
}

// ---------------------------------------------------------------------------
// S6.2b R-05: Answer-group READ contract — authoritative fetch-answer-group
// ---------------------------------------------------------------------------

const FETCH_ANSWER_GROUP_VALUE_KEYS = new Set(['completeness', 'topicId', 'anchorMessageId', 'askId', 'messageIds'])

const fetchAnswerGroupContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'anchorMessageId'),
  validate(value: unknown): void {
    validateRequest(value, fetchAnswerGroupContract.allowedKeys)
    const req = value as FetchAnswerGroupRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.anchorMessageId, 'request.anchorMessageId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:fetch-answer-group')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-answer-group] Expected object with completeness, topicId, anchorMessageId, askId, messageIds'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:fetch-answer-group] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_ANSWER_GROUP_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:fetch-answer-group] Unknown key in success value: "${key}"`
          )
        }
      }
      if (v.completeness !== 'answer-group') {
        throw new ValidationError(
          'result.value.completeness',
          '[chatdb:fetch-answer-group] Expected completeness "answer-group"'
        )
      }
      validateNonEmptyString(v.topicId, 'result.value.topicId')
      validateNonEmptyString(v.anchorMessageId, 'result.value.anchorMessageId')
      validateNonEmptyString(v.askId, 'result.value.askId')
      if (!Array.isArray(v.messageIds)) {
        throw new ValidationError('result.value.messageIds', '[chatdb:fetch-answer-group] Expected array of messageIds')
      }
      if (v.messageIds.length === 0) {
        throw new ValidationError('result.value.messageIds', '[chatdb:fetch-answer-group] messageIds must not be empty')
      }
      const seen = new Set<string>()
      let anchorFound = false
      for (let i = 0; i < (v.messageIds as unknown[]).length; i++) {
        const id = (v.messageIds as unknown[])[i]
        if (typeof id !== 'string' || id.length === 0) {
          throw new ValidationError(`result.value.messageIds[${i}]`, 'Expected a non-empty string')
        }
        if (seen.has(id)) {
          throw new ValidationError(
            `result.value.messageIds[${i}]`,
            `[chatdb:fetch-answer-group] Duplicate messageId at index ${i}`
          )
        }
        seen.add(id)
        if (id === v.anchorMessageId) anchorFound = true
      }
      if (!anchorFound) {
        throw new ValidationError(
          'result.value.messageIds',
          '[chatdb:fetch-answer-group] messageIds must include anchorMessageId'
        )
      }
    }
  }
}

// ---------------------------------------------------------------------------
// S6.3 R-06: Context closure READ — anchor through newest (distinct completeness)
// ---------------------------------------------------------------------------

const FETCH_CONTEXT_CLOSURE_VALUE_KEYS = new Set(['messages', 'blocks', 'closure'])
/**
 * Authority folded-member exclusion list carried by every closure producer.
 * Structural validation only: unique non-empty message IDs. Folded members may
 * legitimately sit outside the returned window (the list is topic-scoped), so
 * membership against `messages` is not required here.
 */
function validateFoldedMessageIds(value: unknown, path: string, channel: string): ReadonlySet<string> {
  if (!Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected array of folded member message IDs`)
  }
  const seen = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const id = value[i]
    if (typeof id !== 'string' || id.length === 0) {
      throw new ValidationError(`${path}[${i}]`, `[${channel}] Expected a non-empty message ID`)
    }
    if (seen.has(id)) {
      throw new ValidationError(`${path}[${i}]`, `[${channel}] Duplicate folded member message ID`)
    }
    seen.add(id)
  }
  return seen
}

/**
 * Partial-window divider invariant: the divider must name a returned message
 * that is not folded. A folded row is hidden from the UI and excluded from the
 * request, so it can never anchor the visible context window.
 */
function validatePartialBoundary(
  boundary: unknown,
  messages: unknown[],
  foldedIds: ReadonlySet<string>,
  path: string,
  channel: string
): void {
  if (typeof boundary !== 'string' || boundary.length === 0) {
    throw new ValidationError(path, `[${channel}] boundaryMessageId must be non-empty string when partial`)
  }
  if (foldedIds.has(boundary)) {
    throw new ValidationError(path, `[${channel}] boundaryMessageId must not be a folded (hidden) message`)
  }
  const returnedIds = new Set<string>()
  for (const message of messages as Array<Record<string, unknown>>) {
    returnedIds.add(message.id as string)
  }
  if (!returnedIds.has(boundary)) {
    throw new ValidationError(path, `[${channel}] boundaryMessageId must be a returned message id when partial`)
  }
}

const FETCH_CONTEXT_CLOSURE_CLOSURE_KEYS = new Set([
  'completeness',
  'topicId',
  'anchorGroupKey',
  'firstMessageId',
  'lastMessageId',
  'returnedCount',
  'totalTurnCount',
  'selectedTurnCount',
  'boundaryMessageId',
  'foldedMessageIds'
])

const fetchContextClosureContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'anchorGroupKey'),
  validate(value: unknown): void {
    validateRequest(value, fetchContextClosureContract.allowedKeys)
    const req = value as FetchContextClosureRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.anchorGroupKey, 'request.anchorGroupKey')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:fetch-context-closure', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-context-closure] Expected object with messages, blocks, closure'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:fetch-context-closure] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_CONTEXT_CLOSURE_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:fetch-context-closure] Unknown key in success value: "${key}"`
          )
        }
      }
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
      if (v.closure === null || typeof v.closure !== 'object' || Array.isArray(v.closure)) {
        throw new ValidationError('result.value.closure', '[chatdb:fetch-context-closure] Expected closure object')
      }
      const cProto = Object.getPrototypeOf(v.closure)
      if (cProto !== Object.prototype && cProto !== null) {
        throw new ValidationError(
          'result.value.closure',
          '[chatdb:fetch-context-closure] Success closure must be a plain object'
        )
      }
      const c = v.closure as Record<string, unknown>
      for (const key of Object.keys(c)) {
        if (!FETCH_CONTEXT_CLOSURE_CLOSURE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.closure.${key}`,
            `[chatdb:fetch-context-closure] Unknown key in closure: "${key}"`
          )
        }
      }
      if (c.completeness !== 'context-closure') {
        throw new ValidationError(
          'result.value.closure.completeness',
          '[chatdb:fetch-context-closure] Expected completeness "context-closure"'
        )
      }
      validateNonEmptyString(c.topicId, 'result.value.closure.topicId')
      validateNonEmptyString(c.anchorGroupKey, 'result.value.closure.anchorGroupKey')
      if (c.firstMessageId !== null) {
        validateNonEmptyString(c.firstMessageId, 'result.value.closure.firstMessageId')
      }
      if (c.lastMessageId !== null) {
        validateNonEmptyString(c.lastMessageId, 'result.value.closure.lastMessageId')
      }
      const foldedIds = validateFoldedMessageIds(
        c.foldedMessageIds,
        'result.value.closure.foldedMessageIds',
        'chatdb:fetch-context-closure'
      )
      if (
        typeof c.returnedCount !== 'number' ||
        !Number.isFinite(c.returnedCount) ||
        !Number.isInteger(c.returnedCount) ||
        c.returnedCount < 0
      ) {
        throw new ValidationError(
          'result.value.closure.returnedCount',
          '[chatdb:fetch-context-closure] Expected non-negative integer returnedCount'
        )
      }
      const msgs = v.messages as unknown[]
      if (c.returnedCount !== msgs.length) {
        throw new ValidationError(
          'result.value.closure.returnedCount',
          '[chatdb:fetch-context-closure] returnedCount must equal messages length'
        )
      }
      // S6.3 audit: a valid anchor-based closure must never be an empty success.
      // Missing topic or unresolved anchor is typed NOT_FOUND; an empty success
      // with supplied anchorGroupKey / null bounds is always a contract violation.
      if (c.returnedCount === 0) {
        throw new ValidationError(
          'result.value.closure.returnedCount',
          '[chatdb:fetch-context-closure] Empty closure with supplied anchorGroupKey is not a valid success; use NOT_FOUND'
        )
      }
      if (c.firstMessageId === null || c.lastMessageId === null) {
        throw new ValidationError(
          'result.value.closure',
          '[chatdb:fetch-context-closure] Non-empty closure must have first/lastMessageId'
        )
      }
      {
        const firstId = (msgs[0] as Record<string, unknown>).id
        const lastId = (msgs[msgs.length - 1] as Record<string, unknown>).id
        if (c.firstMessageId !== firstId) {
          throw new ValidationError(
            'result.value.closure.firstMessageId',
            '[chatdb:fetch-context-closure] firstMessageId must match first message id'
          )
        }
        if (c.lastMessageId !== lastId) {
          throw new ValidationError(
            'result.value.closure.lastMessageId',
            '[chatdb:fetch-context-closure] lastMessageId must match last message id'
          )
        }
      }
      // LOCK-001: authoritative counts and boundary — integer >=1, selected<=total, boundary null iff selected===total else non-empty and exactly firstMessageId
      if (
        typeof c.totalTurnCount !== 'number' ||
        !Number.isFinite(c.totalTurnCount) ||
        !Number.isInteger(c.totalTurnCount) ||
        c.totalTurnCount < 1
      ) {
        throw new ValidationError(
          'result.value.closure.totalTurnCount',
          '[chatdb:fetch-context-closure] Expected integer totalTurnCount >=1'
        )
      }
      if (
        typeof c.selectedTurnCount !== 'number' ||
        !Number.isFinite(c.selectedTurnCount) ||
        !Number.isInteger(c.selectedTurnCount) ||
        c.selectedTurnCount < 1
      ) {
        throw new ValidationError(
          'result.value.closure.selectedTurnCount',
          '[chatdb:fetch-context-closure] Expected integer selectedTurnCount >=1'
        )
      }
      if (c.selectedTurnCount > c.totalTurnCount) {
        throw new ValidationError(
          'result.value.closure.selectedTurnCount',
          '[chatdb:fetch-context-closure] selectedTurnCount must be <= totalTurnCount'
        )
      }
      if (c.selectedTurnCount === c.totalTurnCount) {
        if (c.boundaryMessageId !== null) {
          throw new ValidationError(
            'result.value.closure.boundaryMessageId',
            '[chatdb:fetch-context-closure] boundaryMessageId must be null when selected===total (whole-topic)'
          )
        }
      } else {
        validatePartialBoundary(
          c.boundaryMessageId,
          msgs,
          foldedIds,
          'result.value.closure.boundaryMessageId',
          'chatdb:fetch-context-closure'
        )
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Authority context-closure resolver — one transaction resolve + same-snapshot closure
// ---------------------------------------------------------------------------

const RESOLVE_CONTEXT_CLOSURE_VALUE_KEYS = new Set([
  'messages',
  'blocks',
  'closure',
  'resolvedAnchorGroupKey',
  'changed'
])
const RESOLVE_CONTEXT_CLOSURE_ANCHOR_VALUE_KEYS = new Set(['resolvedAnchorGroupKey', 'changed'])
const RESOLVE_CONTEXT_CLOSURE_CLOSURE_KEYS = new Set([
  'completeness',
  'topicId',
  'anchorGroupKey',
  'firstMessageId',
  'lastMessageId',
  'returnedCount',
  'totalTurnCount',
  'selectedTurnCount',
  'boundaryMessageId',
  'foldedMessageIds'
])
const RESOLVE_CONTEXT_CLOSURE_INTENTS = new Set(['establish', 'reanchor-default', 'move', 'inherit'])

function validateOptionalAnchorKey(value: unknown, path: string): void {
  if (value === undefined) return
  if (value === null) return
  validateNonEmptyString(value, path)
}

function validateOptionalContextCount(value: unknown, path: string): void {
  if (value === undefined) return
  if (value === null) return
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(path, '[chatdb:resolve-context-closure] Expected finite number contextCount or null')
  }
}

const resolveContextClosureContract: ChatDbContract = {
  allowedKeys: keySet(
    'topicId',
    'branchId',
    'intent',
    'contextCount',
    'currentAnchorGroupKey',
    'messageId',
    'groupKey',
    'sourceTopicId',
    'sourceBranchId',
    'sourceAnchorGroupKey',
    'detail'
  ),
  validate(value: unknown): void {
    validateRequest(value, resolveContextClosureContract.allowedKeys)
    const req = value as ResolveContextClosureRequest & Record<string, unknown>
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    if (typeof req.intent !== 'string' || !RESOLVE_CONTEXT_CLOSURE_INTENTS.has(req.intent)) {
      throw new ValidationError(
        'request.intent',
        '[chatdb:resolve-context-closure] Expected intent one of establish|reanchor-default|move|inherit'
      )
    }
    if (req.detail !== undefined && req.detail !== 'closure' && req.detail !== 'anchor') {
      throw new ValidationError(
        'request.detail',
        "[chatdb:resolve-context-closure] Expected detail one of 'closure'|'anchor'"
      )
    }
    validateOptionalAnchorKey(req.currentAnchorGroupKey, 'request.currentAnchorGroupKey')
    validateOptionalContextCount(req.contextCount, 'request.contextCount')
    const hasMessageId = req.messageId !== undefined
    const hasGroupKey = req.groupKey !== undefined
    const hasContextCount = (req as Record<string, unknown>).contextCount !== undefined
    const hasSourceTopicId = req.sourceTopicId !== undefined
    const hasSourceBranch = (req as Record<string, unknown>).sourceBranchId !== undefined
    const hasSourceAnchor = (req as Record<string, unknown>).sourceAnchorGroupKey !== undefined
    if (req.intent === 'establish' || req.intent === 'reanchor-default') {
      if (!hasContextCount) {
        throw new ValidationError(
          'request.contextCount',
          '[chatdb:resolve-context-closure] contextCount is required for establish/reanchor-default'
        )
      }
      if (hasMessageId || hasGroupKey || hasSourceTopicId || hasSourceBranch || hasSourceAnchor) {
        throw new ValidationError(
          'request',
          '[chatdb:resolve-context-closure] establish/reanchor-default forbids messageId/groupKey/sourceTopicId/sourceBranchId/sourceAnchorGroupKey'
        )
      }
    } else if (req.intent === 'move') {
      if (hasContextCount || hasSourceTopicId || hasSourceBranch || hasSourceAnchor) {
        throw new ValidationError(
          'request',
          '[chatdb:resolve-context-closure] move forbids contextCount/sourceTopicId/sourceBranchId/sourceAnchorGroupKey'
        )
      }
      if ((hasMessageId ? 1 : 0) + (hasGroupKey ? 1 : 0) !== 1) {
        throw new ValidationError(
          'request',
          '[chatdb:resolve-context-closure] move requires exactly one of messageId/groupKey'
        )
      }
      if (hasMessageId) validateNonEmptyString(req.messageId, 'request.messageId')
      if (hasGroupKey) validateNonEmptyString(req.groupKey, 'request.groupKey')
    } else {
      // inherit
      if (hasMessageId || hasGroupKey) {
        throw new ValidationError('request', '[chatdb:resolve-context-closure] inherit forbids messageId/groupKey')
      }
      if (!hasSourceTopicId) {
        throw new ValidationError(
          'request.sourceTopicId',
          '[chatdb:resolve-context-closure] sourceTopicId is required for inherit'
        )
      }
      validateNonEmptyString(req.sourceTopicId, 'request.sourceTopicId')
      validateOptionalBranchId(req.sourceBranchId, 'request.sourceBranchId')
      validateOptionalAnchorKey(req.sourceAnchorGroupKey, 'request.sourceAnchorGroupKey')
      if (!hasContextCount) {
        throw new ValidationError(
          'request.contextCount',
          '[chatdb:resolve-context-closure] contextCount is required for inherit fallback'
        )
      }
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:resolve-context-closure', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:resolve-context-closure] Expected object with messages, blocks, closure, resolvedAnchorGroupKey, changed'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError(
          'result.value',
          '[chatdb:resolve-context-closure] Success value must be a plain object'
        )
      }
      const v = value as Record<string, unknown>
      const isAnchorShape =
        !('messages' in v) && !('blocks' in v) && !('closure' in v) && 'resolvedAnchorGroupKey' in v && 'changed' in v
      if (isAnchorShape) {
        for (const key of Object.keys(v)) {
          if (!RESOLVE_CONTEXT_CLOSURE_ANCHOR_VALUE_KEYS.has(key)) {
            throw new ValidationError(
              `result.value.${key}`,
              `[chatdb:resolve-context-closure] Unknown key in anchor success value: "${key}"`
            )
          }
        }
        if (v.resolvedAnchorGroupKey !== null && typeof v.resolvedAnchorGroupKey !== 'string') {
          throw new ValidationError(
            'result.value.resolvedAnchorGroupKey',
            '[chatdb:resolve-context-closure] Expected string resolvedAnchorGroupKey or null'
          )
        }
        if (typeof v.resolvedAnchorGroupKey === 'string' && v.resolvedAnchorGroupKey.length === 0) {
          throw new ValidationError(
            'result.value.resolvedAnchorGroupKey',
            '[chatdb:resolve-context-closure] resolvedAnchorGroupKey must be non-empty or null'
          )
        }
        if (typeof v.changed !== 'boolean') {
          throw new ValidationError('result.value.changed', '[chatdb:resolve-context-closure] Expected boolean changed')
        }
        return
      }
      for (const key of Object.keys(v)) {
        if (!RESOLVE_CONTEXT_CLOSURE_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:resolve-context-closure] Unknown key in success value: "${key}"`
          )
        }
      }
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
      if (v.closure === null || typeof v.closure !== 'object' || Array.isArray(v.closure)) {
        throw new ValidationError('result.value.closure', '[chatdb:resolve-context-closure] Expected closure object')
      }
      const cProto = Object.getPrototypeOf(v.closure)
      if (cProto !== Object.prototype && cProto !== null) {
        throw new ValidationError(
          'result.value.closure',
          '[chatdb:resolve-context-closure] Success closure must be a plain object'
        )
      }
      const c = v.closure as Record<string, unknown>
      for (const key of Object.keys(c)) {
        if (!RESOLVE_CONTEXT_CLOSURE_CLOSURE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.closure.${key}`,
            `[chatdb:resolve-context-closure] Unknown key in closure: "${key}"`
          )
        }
      }
      if (c.completeness !== 'context-closure') {
        throw new ValidationError(
          'result.value.closure.completeness',
          '[chatdb:resolve-context-closure] Expected completeness "context-closure"'
        )
      }
      validateNonEmptyString(c.topicId, 'result.value.closure.topicId')
      if (v.resolvedAnchorGroupKey !== null && typeof v.resolvedAnchorGroupKey !== 'string') {
        throw new ValidationError(
          'result.value.resolvedAnchorGroupKey',
          '[chatdb:resolve-context-closure] Expected string resolvedAnchorGroupKey or null'
        )
      }
      if (typeof v.resolvedAnchorGroupKey === 'string' && v.resolvedAnchorGroupKey.length === 0) {
        throw new ValidationError(
          'result.value.resolvedAnchorGroupKey',
          '[chatdb:resolve-context-closure] resolvedAnchorGroupKey must be non-empty or null'
        )
      }
      if (typeof v.changed !== 'boolean') {
        throw new ValidationError('result.value.changed', '[chatdb:resolve-context-closure] Expected boolean changed')
      }
      // closure.anchorGroupKey must mirror resolvedAnchorGroupKey
      if (c.anchorGroupKey !== v.resolvedAnchorGroupKey) {
        throw new ValidationError(
          'result.value.closure.anchorGroupKey',
          '[chatdb:resolve-context-closure] closure.anchorGroupKey must equal resolvedAnchorGroupKey'
        )
      }
      if (c.anchorGroupKey !== null) {
        validateNonEmptyString(c.anchorGroupKey, 'result.value.closure.anchorGroupKey')
      }
      if (c.firstMessageId !== null) {
        validateNonEmptyString(c.firstMessageId, 'result.value.closure.firstMessageId')
      }
      if (c.lastMessageId !== null) {
        validateNonEmptyString(c.lastMessageId, 'result.value.closure.lastMessageId')
      }
      const foldedIds = validateFoldedMessageIds(
        c.foldedMessageIds,
        'result.value.closure.foldedMessageIds',
        'chatdb:resolve-context-closure'
      )
      if (
        typeof c.returnedCount !== 'number' ||
        !Number.isFinite(c.returnedCount) ||
        !Number.isInteger(c.returnedCount) ||
        c.returnedCount < 0
      ) {
        throw new ValidationError(
          'result.value.closure.returnedCount',
          '[chatdb:resolve-context-closure] Expected non-negative integer returnedCount'
        )
      }
      const msgs = v.messages as unknown[]
      if (c.returnedCount !== msgs.length) {
        throw new ValidationError(
          'result.value.closure.returnedCount',
          '[chatdb:resolve-context-closure] returnedCount must equal messages length'
        )
      }
      if (
        typeof c.totalTurnCount !== 'number' ||
        !Number.isFinite(c.totalTurnCount) ||
        !Number.isInteger(c.totalTurnCount) ||
        c.totalTurnCount < 0
      ) {
        throw new ValidationError(
          'result.value.closure.totalTurnCount',
          '[chatdb:resolve-context-closure] Expected integer totalTurnCount >=0'
        )
      }
      if (
        typeof c.selectedTurnCount !== 'number' ||
        !Number.isFinite(c.selectedTurnCount) ||
        !Number.isInteger(c.selectedTurnCount) ||
        c.selectedTurnCount < 0
      ) {
        throw new ValidationError(
          'result.value.closure.selectedTurnCount',
          '[chatdb:resolve-context-closure] Expected integer selectedTurnCount >=0'
        )
      }
      if (c.selectedTurnCount > c.totalTurnCount) {
        throw new ValidationError(
          'result.value.closure.selectedTurnCount',
          '[chatdb:resolve-context-closure] selectedTurnCount must be <= totalTurnCount'
        )
      }
      if (v.resolvedAnchorGroupKey === null) {
        // Empty target success: no turns, no selection, null bounds.
        if (
          c.totalTurnCount !== 0 ||
          c.selectedTurnCount !== 0 ||
          c.returnedCount !== 0 ||
          c.firstMessageId !== null ||
          c.lastMessageId !== null ||
          c.boundaryMessageId !== null
        ) {
          throw new ValidationError(
            'result.value.closure',
            '[chatdb:resolve-context-closure] Empty (null anchor) closure must have zero counts and null bounds'
          )
        }
      } else {
        if (c.returnedCount === 0) {
          throw new ValidationError(
            'result.value.closure.returnedCount',
            '[chatdb:resolve-context-closure] Non-null anchor must have non-empty closure'
          )
        }
        if (c.firstMessageId === null || c.lastMessageId === null) {
          throw new ValidationError(
            'result.value.closure',
            '[chatdb:resolve-context-closure] Non-empty closure must have first/lastMessageId'
          )
        }
        {
          const firstId = (msgs[0] as Record<string, unknown>).id
          const lastId = (msgs[msgs.length - 1] as Record<string, unknown>).id
          if (c.firstMessageId !== firstId) {
            throw new ValidationError(
              'result.value.closure.firstMessageId',
              '[chatdb:resolve-context-closure] firstMessageId must match first message id'
            )
          }
          if (c.lastMessageId !== lastId) {
            throw new ValidationError(
              'result.value.closure.lastMessageId',
              '[chatdb:resolve-context-closure] lastMessageId must match last message id'
            )
          }
        }
        if (c.totalTurnCount < 1 || c.selectedTurnCount < 1) {
          throw new ValidationError(
            'result.value.closure',
            '[chatdb:resolve-context-closure] Non-empty closure must have total/selected >=1'
          )
        }
        if (c.selectedTurnCount === c.totalTurnCount) {
          if (c.boundaryMessageId !== null) {
            throw new ValidationError(
              'result.value.closure.boundaryMessageId',
              '[chatdb:resolve-context-closure] boundaryMessageId must be null when selected===total (whole-topic)'
            )
          }
        } else {
          validatePartialBoundary(
            c.boundaryMessageId,
            msgs,
            foldedIds,
            'result.value.closure.boundaryMessageId',
            'chatdb:resolve-context-closure'
          )
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Whole-topic snapshot READ — one-shot export/knowledge snapshot (distinct completeness)
// ---------------------------------------------------------------------------

const FETCH_WHOLE_TOPIC_SNAPSHOT_VALUE_KEYS = new Set(['messages', 'blocks', 'snapshot'])
const FETCH_WHOLE_TOPIC_SNAPSHOT_META_KEYS = new Set([
  'completeness',
  'topicId',
  'firstMessageId',
  'lastMessageId',
  'returnedCount',
  'foldedMessageIds',
  'projection'
])
const FETCH_WHOLE_TOPIC_SNAPSHOT_PROJECTIONS = new Set<FetchWholeTopicSnapshotProjection>([
  'full',
  'conversation-navigation'
])

// Narrow conversation-navigation payload (same whole-route completeness, only
// the consumed fields serialized). Validated as a closed set: every row key and
// every cross-reference must match exactly, so a malformed narrowed payload is
// rejected rather than silently accepted as a generic object array.
const CONVERSATION_NAV_ROLES = new Set(['user', 'assistant', 'system'])
const CONVERSATION_NAV_USER_MESSAGE_KEYS = new Set(['id', 'role', 'blocks', 'folded'])
const CONVERSATION_NAV_SKELETON_MESSAGE_KEYS = new Set(['id', 'role'])
const CONVERSATION_NAV_BLOCK_KEYS = new Set(['id', 'messageId', 'type', 'content'])
const CONVERSATION_NAV_FILE_BLOCK_KEYS = new Set(['id', 'messageId', 'type', 'content', 'file'])
const CONVERSATION_NAV_FILE_META_KEYS = new Set(['type', 'ext'])

const FETCH_WHOLE_TOPIC_SNAPSHOT_CHANNEL = 'chatdb:fetch-whole-topic-snapshot'

function assertClosedKeySet(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  description: string
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ValidationError(
        `${path}.${key}`,
        `[${FETCH_WHOLE_TOPIC_SNAPSHOT_CHANNEL}] Unknown key in ${description}: "${key}"`
      )
    }
  }
}

function validateNullableString(value: unknown, path: string): void {
  if (value !== null && typeof value !== 'string') {
    throw new ValidationError(path, 'Expected a string or null')
  }
}

/**
 * Strictly validate the narrowed conversation-navigation payload: skeleton
 * rows for every role, user rows with ordered block ids plus an optional
 * `folded: true`, blocks limited to the navigation-consumed fields and
 * cross-checked against their owning user message.
 */
function validateConversationNavigationPayload(messages: JsonObject[], blocks: JsonObject[]): void {
  const userBlockIds = new Map<string, string[]>()
  for (let i = 0; i < messages.length; i++) {
    const path = `result.value.messages[${i}]`
    const row = messages[i] as Record<string, unknown>
    validateNonEmptyString(row.id, `${path}.id`)
    if (typeof row.role !== 'string' || !CONVERSATION_NAV_ROLES.has(row.role)) {
      throw new ValidationError(`${path}.role`, 'Expected role one of user|assistant|system')
    }
    if (row.role === 'user') {
      assertClosedKeySet(row, CONVERSATION_NAV_USER_MESSAGE_KEYS, path, 'conversation-navigation user message')
      if (userBlockIds.has(row.id as string)) {
        throw new ValidationError(`${path}.id`, 'Duplicate conversation-navigation message id')
      }
      const ids = row.blocks
      if (!Array.isArray(ids)) {
        throw new ValidationError(`${path}.blocks`, 'Expected an ordered block id array')
      }
      const seen = new Set<string>()
      for (let j = 0; j < ids.length; j++) {
        validateNonEmptyString(ids[j], `${path}.blocks[${j}]`)
        if (seen.has(ids[j] as string)) {
          throw new ValidationError(`${path}.blocks[${j}]`, 'Duplicate block id')
        }
        seen.add(ids[j] as string)
      }
      if ('folded' in row && row.folded !== true) {
        throw new ValidationError(`${path}.folded`, 'Expected true when present (absent is the unfolded state)')
      }
      userBlockIds.set(row.id as string, ids as string[])
    } else {
      assertClosedKeySet(row, CONVERSATION_NAV_SKELETON_MESSAGE_KEYS, path, 'conversation-navigation skeleton message')
    }
  }

  const blocksByMessage = new Map<string, string[]>()
  for (let i = 0; i < blocks.length; i++) {
    const path = `result.value.blocks[${i}]`
    const row = blocks[i] as Record<string, unknown>
    const isFile = row.type === 'file'
    assertClosedKeySet(
      row,
      isFile ? CONVERSATION_NAV_FILE_BLOCK_KEYS : CONVERSATION_NAV_BLOCK_KEYS,
      path,
      'conversation-navigation block'
    )
    validateNonEmptyString(row.id, `${path}.id`)
    validateNonEmptyString(row.messageId, `${path}.messageId`)
    validateNullableString(row.type, `${path}.type`)
    validateNullableString(row.content, `${path}.content`)
    if (!userBlockIds.has(row.messageId as string)) {
      throw new ValidationError(
        `${path}.messageId`,
        '[chatdb:fetch-whole-topic-snapshot] Navigation blocks may only belong to returned user messages'
      )
    }
    if ('file' in row) {
      if (!isFile) {
        throw new ValidationError(`${path}.file`, 'Only FILE blocks may carry narrowed file metadata')
      }
      const file = row.file
      if (file === null || typeof file !== 'object' || Array.isArray(file)) {
        throw new ValidationError(`${path}.file`, 'Expected a plain object')
      }
      const fileObj = file as Record<string, unknown>
      assertClosedKeySet(fileObj, CONVERSATION_NAV_FILE_META_KEYS, `${path}.file`, 'narrowed file metadata')
      for (const key of Object.keys(fileObj)) {
        validateNullableString(fileObj[key], `${path}.file.${key}`)
      }
    }
    const list = blocksByMessage.get(row.messageId as string)
    if (list) list.push(row.id as string)
    else blocksByMessage.set(row.messageId as string, [row.id as string])
  }

  for (const [messageId, ids] of userBlockIds) {
    const actual = blocksByMessage.get(messageId) ?? []
    if (actual.length !== ids.length) {
      throw new ValidationError(
        'result.value.blocks',
        `[${FETCH_WHOLE_TOPIC_SNAPSHOT_CHANNEL}] User message ${messageId} must reference exactly its returned blocks`
      )
    }
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] !== actual[i]) {
        throw new ValidationError(
          'result.value.blocks',
          `[${FETCH_WHOLE_TOPIC_SNAPSHOT_CHANNEL}] User message ${messageId} block order must match returned blocks`
        )
      }
    }
  }
}

const fetchWholeTopicSnapshotContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'projection'),
  validate(value: unknown): void {
    validateRequest(value, fetchWholeTopicSnapshotContract.allowedKeys)
    const req = value as FetchWholeTopicSnapshotRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    if (req.projection !== undefined && !FETCH_WHOLE_TOPIC_SNAPSHOT_PROJECTIONS.has(req.projection)) {
      throw new ValidationError(
        'request.projection',
        '[chatdb:fetch-whole-topic-snapshot] Expected projection one of full|conversation-navigation'
      )
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:fetch-whole-topic-snapshot', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-whole-topic-snapshot] Expected object with messages, blocks, snapshot'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-whole-topic-snapshot] Success value must be a plain object'
        )
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_WHOLE_TOPIC_SNAPSHOT_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:fetch-whole-topic-snapshot] Unknown key in success value: "${key}"`
          )
        }
      }
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
      if (v.snapshot === null || typeof v.snapshot !== 'object' || Array.isArray(v.snapshot)) {
        throw new ValidationError(
          'result.value.snapshot',
          '[chatdb:fetch-whole-topic-snapshot] Expected snapshot object'
        )
      }
      const sProto = Object.getPrototypeOf(v.snapshot)
      if (sProto !== Object.prototype && sProto !== null) {
        throw new ValidationError(
          'result.value.snapshot',
          '[chatdb:fetch-whole-topic-snapshot] Success snapshot must be a plain object'
        )
      }
      const s = v.snapshot as Record<string, unknown>
      for (const key of Object.keys(s)) {
        if (!FETCH_WHOLE_TOPIC_SNAPSHOT_META_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.snapshot.${key}`,
            `[chatdb:fetch-whole-topic-snapshot] Unknown key in snapshot: "${key}"`
          )
        }
      }
      if (s.projection !== undefined && s.projection !== 'conversation-navigation') {
        throw new ValidationError(
          'result.value.snapshot.projection',
          '[chatdb:fetch-whole-topic-snapshot] Expected projection "conversation-navigation" when declared'
        )
      }
      if (s.completeness !== 'whole-topic') {
        throw new ValidationError(
          'result.value.snapshot.completeness',
          '[chatdb:fetch-whole-topic-snapshot] Expected completeness "whole-topic"'
        )
      }
      validateNonEmptyString(s.topicId, 'result.value.snapshot.topicId')
      if (s.firstMessageId !== null) {
        validateNonEmptyString(s.firstMessageId, 'result.value.snapshot.firstMessageId')
      }
      if (s.lastMessageId !== null) {
        validateNonEmptyString(s.lastMessageId, 'result.value.snapshot.lastMessageId')
      }
      validateFoldedMessageIds(
        s.foldedMessageIds,
        'result.value.snapshot.foldedMessageIds',
        'chatdb:fetch-whole-topic-snapshot'
      )
      if (
        typeof s.returnedCount !== 'number' ||
        !Number.isFinite(s.returnedCount) ||
        !Number.isInteger(s.returnedCount) ||
        s.returnedCount < 0
      ) {
        throw new ValidationError(
          'result.value.snapshot.returnedCount',
          '[chatdb:fetch-whole-topic-snapshot] Expected non-negative integer returnedCount'
        )
      }
      const msgs = v.messages as unknown[]
      if (s.returnedCount !== msgs.length) {
        throw new ValidationError(
          'result.value.snapshot.returnedCount',
          '[chatdb:fetch-whole-topic-snapshot] returnedCount must equal messages length'
        )
      }
      if (s.returnedCount === 0) {
        if (s.firstMessageId !== null || s.lastMessageId !== null) {
          throw new ValidationError(
            'result.value.snapshot',
            '[chatdb:fetch-whole-topic-snapshot] Empty snapshot must have null first/lastMessageId'
          )
        }
      } else {
        if (s.firstMessageId === null || s.lastMessageId === null) {
          throw new ValidationError(
            'result.value.snapshot',
            '[chatdb:fetch-whole-topic-snapshot] Non-empty snapshot must have first/lastMessageId'
          )
        }
        const firstId = (msgs[0] as Record<string, unknown>).id
        const lastId = (msgs[msgs.length - 1] as Record<string, unknown>).id
        if (s.firstMessageId !== firstId) {
          throw new ValidationError(
            'result.value.snapshot.firstMessageId',
            '[chatdb:fetch-whole-topic-snapshot] firstMessageId must match first message id'
          )
        }
        if (s.lastMessageId !== lastId) {
          throw new ValidationError(
            'result.value.snapshot.lastMessageId',
            '[chatdb:fetch-whole-topic-snapshot] lastMessageId must match last message id'
          )
        }
      }
      // Projection-specific strictness: a declared conversation-navigation
      // payload must match its closed row key sets and cross-references. A full
      // payload (projection absent) keeps the generic JSON-safety validation it
      // always had, so export/knowledge snapshots are unchanged.
      if (s.projection === 'conversation-navigation') {
        validateConversationNavigationPayload(v.messages as JsonObject[], v.blocks as JsonObject[])
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Clipboard-groups READ — group-scoped copy/cut (selected groups only)
// ---------------------------------------------------------------------------

const FETCH_CLIPBOARD_GROUPS_VALUE_KEYS = new Set(['messages', 'blocks', 'groups', 'clipboard'])
const FETCH_CLIPBOARD_GROUPS_GROUP_KEYS = new Set(['groupId', 'messageIds', 'positionIndex'])
const FETCH_CLIPBOARD_GROUPS_META_KEYS = new Set([
  'completeness',
  'topicId',
  'requestedCount',
  'returnedCount',
  'returnedMessageCount',
  'firstMessageId',
  'lastMessageId'
])
const FETCH_CLIPBOARD_GROUPS_CHANNEL = 'chatdb:fetch-clipboard-groups'

const fetchClipboardGroupsContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'groupIds'),
  validate(value: unknown): void {
    validateRequest(value, fetchClipboardGroupsContract.allowedKeys)
    const req = value as FetchClipboardGroupsRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    if (!Array.isArray(req.groupIds) || req.groupIds.length === 0) {
      throw new ValidationError(
        'request.groupIds',
        `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] groupIds must be a non-empty array of stable group keys`
      )
    }
    const seen = new Set<string>()
    for (let i = 0; i < req.groupIds.length; i++) {
      const id = req.groupIds[i]
      if (typeof id !== 'string' || id.length === 0) {
        throw new ValidationError(`request.groupIds[${i}]`, 'Expected a non-empty string')
      }
      if (seen.has(id)) {
        throw new ValidationError(
          `request.groupIds[${i}]`,
          `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Duplicate groupId at index ${i}`
        )
      }
      seen.add(id)
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, FETCH_CLIPBOARD_GROUPS_CHANNEL, { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Expected object with messages, blocks, groups, clipboard`
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError(
          'result.value',
          `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Success value must be a plain object`
        )
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_CLIPBOARD_GROUPS_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Unknown key in success value: "${key}"`
          )
        }
      }
      validateJsonObjectArray(v.messages, 'result.value.messages')
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
      if (!Array.isArray(v.groups)) {
        throw new ValidationError('result.value.groups', `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Expected array of groups`)
      }
      const groups = v.groups as unknown[]
      const seenGroupIds = new Set<string>()
      const seenMessageIds = new Set<string>()
      for (let gi = 0; gi < groups.length; gi++) {
        const gpath = `result.value.groups[${gi}]`
        const group = groups[gi] as Record<string, unknown>
        if (group === null || typeof group !== 'object' || Array.isArray(group)) {
          throw new ValidationError(gpath, `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Expected group object`)
        }
        for (const key of Object.keys(group)) {
          if (!FETCH_CLIPBOARD_GROUPS_GROUP_KEYS.has(key)) {
            throw new ValidationError(
              `${gpath}.${key}`,
              `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Unknown key in group: "${key}"`
            )
          }
        }
        validateNonEmptyString(group.groupId, `${gpath}.groupId`)
        if (!Array.isArray(group.messageIds) || (group.messageIds as unknown[]).length === 0) {
          throw new ValidationError(
            `${gpath}.messageIds`,
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] messageIds must not be empty`
          )
        }
        const mids = group.messageIds as unknown[]
        for (let mi = 0; mi < mids.length; mi++) {
          const mid = mids[mi]
          if (typeof mid !== 'string' || mid.length === 0) {
            throw new ValidationError(`${gpath}.messageIds[${mi}]`, 'Expected a non-empty string')
          }
          if (seenMessageIds.has(mid)) {
            throw new ValidationError(
              `${gpath}.messageIds[${mi}]`,
              `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Duplicate messageId across groups`
            )
          }
          seenMessageIds.add(mid)
        }
        if (
          typeof group.positionIndex !== 'number' ||
          !Number.isFinite(group.positionIndex) ||
          !Number.isInteger(group.positionIndex) ||
          group.positionIndex < 0
        ) {
          throw new ValidationError(
            `${gpath}.positionIndex`,
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Expected non-negative integer positionIndex`
          )
        }
        const gid = group.groupId as string
        if (seenGroupIds.has(gid)) {
          throw new ValidationError(
            `${gpath}.groupId`,
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Duplicate groupId at index ${gi}`
          )
        }
        seenGroupIds.add(gid)
      }
      if (v.clipboard === null || typeof v.clipboard !== 'object' || Array.isArray(v.clipboard)) {
        throw new ValidationError(
          'result.value.clipboard',
          `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Expected clipboard object`
        )
      }
      const cProto = Object.getPrototypeOf(v.clipboard)
      if (cProto !== Object.prototype && cProto !== null) {
        throw new ValidationError(
          'result.value.clipboard',
          `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Success clipboard must be a plain object`
        )
      }
      const c = v.clipboard as Record<string, unknown>
      for (const key of Object.keys(c)) {
        if (!FETCH_CLIPBOARD_GROUPS_META_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.clipboard.${key}`,
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Unknown key in clipboard: "${key}"`
          )
        }
      }
      if (c.completeness !== 'clipboard-groups') {
        throw new ValidationError(
          'result.value.clipboard.completeness',
          `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Expected completeness "clipboard-groups"`
        )
      }
      validateNonEmptyString(c.topicId, 'result.value.clipboard.topicId')
      for (const k of ['requestedCount', 'returnedCount', 'returnedMessageCount'] as const) {
        if (typeof c[k] !== 'number' || !Number.isFinite(c[k]) || !Number.isInteger(c[k]) || c[k] < 0) {
          throw new ValidationError(
            `result.value.clipboard.${k}`,
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Expected non-negative integer ${k}`
          )
        }
      }
      if (c.firstMessageId !== null) {
        validateNonEmptyString(c.firstMessageId, 'result.value.clipboard.firstMessageId')
      }
      if (c.lastMessageId !== null) {
        validateNonEmptyString(c.lastMessageId, 'result.value.clipboard.lastMessageId')
      }
      const msgs = v.messages as unknown[]
      if ((c.returnedMessageCount as number) !== msgs.length) {
        throw new ValidationError(
          'result.value.clipboard.returnedMessageCount',
          `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] returnedMessageCount must equal messages length`
        )
      }
      if ((c.returnedCount as number) !== groups.length) {
        throw new ValidationError(
          'result.value.clipboard.returnedCount',
          `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] returnedCount must equal groups length`
        )
      }
      if (groups.length === 0) {
        if (msgs.length !== 0 || c.firstMessageId !== null || c.lastMessageId !== null) {
          throw new ValidationError(
            'result.value.clipboard',
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Empty groups must have no messages and null bounds`
          )
        }
      } else {
        if (msgs.length === 0 || c.firstMessageId === null || c.lastMessageId === null) {
          throw new ValidationError(
            'result.value.clipboard',
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Non-empty groups must have messages and first/lastMessageId`
          )
        }
        const firstId = (msgs[0] as Record<string, unknown>).id
        const lastId = (msgs[msgs.length - 1] as Record<string, unknown>).id
        if (c.firstMessageId !== firstId) {
          throw new ValidationError(
            'result.value.clipboard.firstMessageId',
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] firstMessageId must match first message id`
          )
        }
        if (c.lastMessageId !== lastId) {
          throw new ValidationError(
            'result.value.clipboard.lastMessageId',
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] lastMessageId must match last message id`
          )
        }
        // Every grouped message ID must be present exactly once in messages.
        const wireIds = new Set((msgs as Array<Record<string, unknown>>).map((m) => m.id as string))
        for (const mid of seenMessageIds) {
          if (!wireIds.has(mid)) {
            throw new ValidationError(
              'result.value.messages',
              `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] Group message ${mid} missing from messages`
            )
          }
        }
        if (wireIds.size !== seenMessageIds.size) {
          throw new ValidationError(
            'result.value.messages',
            `[${FETCH_CLIPBOARD_GROUPS_CHANNEL}] messages must contain exactly the grouped message IDs`
          )
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tree-preserving clipboard — bounded READ, atomic paste, snapshotted replay
// ---------------------------------------------------------------------------
//
// The ordinary copy/cut read+paste channels above are unchanged. These three
// channels carry ONE closure operation: a Main-produced authority payload, one
// atomic copy/cut paste, and one snapshot-driven undo/redo. Payload and
// snapshot shapes are closed (unknown keys rejected) because Main treats every
// carried ID as authority for what it writes and deletes.

const FETCH_CLIPBOARD_TREE_CHANNEL = 'chatdb:fetch-clipboard-tree'
const PASTE_CLIPBOARD_TREE_CHANNEL = 'chatdb:paste-clipboard-tree'
const REPLAY_CLIPBOARD_TREE_CHANNEL = 'chatdb:replay-clipboard-tree'
const DELETE_CLIPBOARD_TREE_CHANNEL = 'chatdb:delete-clipboard-tree'

const CLIPBOARD_TREE_META_KEYS = new Set([
  'completeness',
  'topicId',
  'branchId',
  'requestedCount',
  'returnedCount',
  'returnedMessageCount',
  'returnedBranchCount',
  'returnedSegmentCount',
  'ownedRootMessageIds',
  'inheritedRootMessageIds',
  'firstMessageId',
  'lastMessageId'
])

const CLIPBOARD_TREE_ROOT_FIELDS: Record<string, SnapshotFieldKind> = {
  groupId: 'string',
  messageIds: 'string-array',
  positionIndex: 'integer'
}

const CLIPBOARD_TREE_BRANCH_FIELDS: Record<string, SnapshotFieldKind> = {
  sourceBranchId: 'string',
  parentSourceBranchId: 'nullable-string',
  anchorMessageId: 'string',
  name: 'nullable-string',
  depth: 'integer',
  overflow: 'json'
}

const CLIPBOARD_TREE_SEGMENT_FIELDS: Record<string, SnapshotFieldKind> = {
  sourceSegmentId: 'string',
  name: 'nullable-string',
  sortOrder: 'integer',
  headerMessageId: 'nullable-string',
  memberIds: 'string-array',
  overflow: 'json'
}

// Inserted target branch/segment rows are recorded in the same shapes as the
// branch-history rows (stable IDs, timestamps and overflow included) so a redo
// re-inserts byte-identical rows.

const CLIPBOARD_TREE_ID_MAP_FIELDS: Record<string, SnapshotFieldKind> = {
  kind: 'string',
  sourceId: 'string',
  targetId: 'string'
}

const CLIPBOARD_TREE_OWNER_ORDER_FIELDS: Record<string, SnapshotFieldKind> = {
  branchId: 'nullable-string',
  orderedIds: 'string-array'
}

/** Required explicit route: present, null (main) or a non-empty branch id. */
function validateExplicitBranchRoute(value: unknown, path: string, channel: string): void {
  if (value === null) return
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError(path, `[${channel}] Expected an explicit route: null (main) or a non-empty branch id`)
  }
}

function validateClipboardTreePayload(value: unknown, path: string, channel: string): void {
  const rec = validateSnapshotObject(value, path, channel, [
    'source',
    'roots',
    'messages',
    'blocks',
    'branches',
    'segments'
  ])
  const source = validateSnapshotObject(rec.source, `${path}.source`, channel, ['topicId', 'branchId'])
  validateNonEmptyString(source.topicId, `${path}.source.topicId`)
  validateExplicitBranchRoute(source.branchId, `${path}.source.branchId`, channel)
  const roots = validateSnapshotRows(rec.roots, `${path}.roots`, channel, CLIPBOARD_TREE_ROOT_FIELDS)
  if (roots.length === 0) {
    throw new ValidationError(`${path}.roots`, `[${channel}] Expected at least one selected root group`)
  }
  validateJsonObjectArray(rec.messages, `${path}.messages`)
  validateJsonObjectArrayBlock(rec.blocks, `${path}.blocks`, BLOCK_JSON_PROFILE)
  const branches = validateSnapshotRows(rec.branches, `${path}.branches`, channel, CLIPBOARD_TREE_BRANCH_FIELDS)
  const segments = validateSnapshotRows(rec.segments, `${path}.segments`, channel, CLIPBOARD_TREE_SEGMENT_FIELDS)
  const messageIds = new Set<string>()
  for (let i = 0; i < (rec.messages as unknown[]).length; i++) {
    const mid = ((rec.messages as Array<Record<string, unknown>>)[i] ?? {}).id
    validateNonEmptyString(mid, `${path}.messages[${i}].id`)
    if (messageIds.has(mid as string)) {
      throw new ValidationError(`${path}.messages[${i}].id`, `[${channel}] Duplicate message id in payload`)
    }
    messageIds.add(mid as string)
  }
  const blockIds = new Set<string>()
  for (let i = 0; i < (rec.blocks as unknown[]).length; i++) {
    const bid = ((rec.blocks as Array<Record<string, unknown>>)[i] ?? {}).id
    validateNonEmptyString(bid, `${path}.blocks[${i}].id`)
    if (blockIds.has(bid as string)) {
      throw new ValidationError(`${path}.blocks[${i}].id`, `[${channel}] Duplicate block id in payload`)
    }
    blockIds.add(bid as string)
  }
  const rootMessageIds = new Set<string>()
  const groupIds = new Set<string>()
  for (let i = 0; i < roots.length; i++) {
    const groupId = roots[i].groupId as string
    if (groupIds.has(groupId)) {
      throw new ValidationError(`${path}.roots[${i}].groupId`, `[${channel}] Duplicate root group id`)
    }
    groupIds.add(groupId)
    const members = roots[i].messageIds as string[]
    if (members.length === 0) {
      throw new ValidationError(`${path}.roots[${i}].messageIds`, `[${channel}] Root group must not be empty`)
    }
    for (const mid of members) {
      if (rootMessageIds.has(mid)) {
        throw new ValidationError(`${path}.roots[${i}].messageIds`, `[${channel}] Root groups must be disjoint`)
      }
      rootMessageIds.add(mid)
      if (!messageIds.has(mid)) {
        throw new ValidationError(
          `${path}.roots[${i}].messageIds`,
          `[${channel}] Root message ${mid} is missing from the payload messages`
        )
      }
    }
  }
  for (let i = 0; i < branches.length; i++) {
    const anchor = branches[i].anchorMessageId as string
    if (!messageIds.has(anchor)) {
      throw new ValidationError(
        `${path}.branches[${i}].anchorMessageId`,
        `[${channel}] Branch anchor ${anchor} is missing from the payload messages`
      )
    }
    const depth = branches[i].depth as number
    if (depth < 1) {
      throw new ValidationError(`${path}.branches[${i}].depth`, `[${channel}] Branch depth must be at least 1`)
    }
  }
  for (let i = 0; i < segments.length; i++) {
    const members = segments[i].memberIds as string[]
    if (members.length === 0) {
      throw new ValidationError(`${path}.segments[${i}].memberIds`, `[${channel}] Segment membership must not be empty`)
    }
    for (const mid of members) {
      if (!messageIds.has(mid)) {
        throw new ValidationError(
          `${path}.segments[${i}].memberIds`,
          `[${channel}] Segment member ${mid} is missing from the payload messages (segment must be fully contained)`
        )
      }
    }
    const header = segments[i].headerMessageId
    if (header !== null && !members.includes(header as string)) {
      throw new ValidationError(
        `${path}.segments[${i}].headerMessageId`,
        `[${channel}] Segment header must be one of its captured members`
      )
    }
  }
}

/** Validate the Main-produced replay snapshot replayed back into Main. */
function validateClipboardTreeSnapshot(value: unknown, path: string): void {
  const channel = REPLAY_CLIPBOARD_TREE_CHANNEL
  const rec = validateSnapshotObject(value, path, channel, [
    'kind',
    'mode',
    'idMap',
    'placement',
    'inserted',
    'sourceRemoved'
  ])
  if (rec.kind !== 'clipboard-tree') {
    throw new ValidationError(`${path}.kind`, `[${channel}] Expected snapshot kind "clipboard-tree"`)
  }
  if (rec.mode !== 'copy' && rec.mode !== 'cut' && rec.mode !== 'delete') {
    throw new ValidationError(`${path}.mode`, `[${channel}] Expected mode "copy", "cut" or "delete"`)
  }
  if (rec.idMap !== undefined) {
    validateSnapshotRows(rec.idMap, `${path}.idMap`, channel, CLIPBOARD_TREE_ID_MAP_FIELDS)
  }
  const placement = validateSnapshotObject(rec.placement, `${path}.placement`, channel, [
    'topicId',
    'branchId',
    'intent',
    'ownerIndex',
    'prevOwnerMessageId',
    'nextOwnerMessageId'
  ])
  validateNonEmptyString(placement.topicId, `${path}.placement.topicId`)
  validateExplicitBranchRoute(placement.branchId, `${path}.placement.branchId`, channel)
  validateInsertMessageGroupIntent(placement.intent, `${path}.placement.intent`)
  if (typeof placement.ownerIndex !== 'number' || !Number.isInteger(placement.ownerIndex) || placement.ownerIndex < 0) {
    throw new ValidationError(`${path}.placement.ownerIndex`, `[${channel}] Expected a non-negative integer index`)
  }
  for (const key of ['prevOwnerMessageId', 'nextOwnerMessageId'] as const) {
    const v = placement[key]
    if (v !== null && (typeof v !== 'string' || v.length === 0)) {
      throw new ValidationError(`${path}.placement.${key}`, `[${channel}] Expected null or a non-empty message id`)
    }
  }
  const inserted = validateSnapshotObject(rec.inserted, `${path}.inserted`, channel, [
    'messages',
    'blocks',
    'branches',
    'segments'
  ])
  validateJsonObjectArray(inserted.messages, `${path}.inserted.messages`)
  validateJsonObjectArrayBlock(inserted.blocks, `${path}.inserted.blocks`, BLOCK_JSON_PROFILE)
  validateSnapshotRows(inserted.branches, `${path}.inserted.branches`, channel, BRANCH_HISTORY_ROW_FIELDS)
  validateSnapshotRows(inserted.segments, `${path}.inserted.segments`, channel, BRANCH_HISTORY_SEGMENT_ROW_FIELDS)
  if (rec.mode === 'delete') {
    if ((inserted.messages as unknown[]).length !== 0) {
      throw new ValidationError(`${path}.inserted.messages`, `[${channel}] A tree delete never inserts messages`)
    }
  } else if ((inserted.messages as unknown[]).length === 0) {
    throw new ValidationError(`${path}.inserted.messages`, `[${channel}] A tree paste always inserts messages`)
  }
  if (rec.sourceRemoved !== null) {
    const removed = validateSnapshotObject(rec.sourceRemoved, `${path}.sourceRemoved`, channel, [
      'topicId',
      'branchId',
      'branches',
      'messages',
      'blocks',
      'fileReferences',
      'segments',
      'segmentsAfter',
      'segmentOrder',
      'ownerOrders',
      'boundaries'
    ])
    validateNonEmptyString(removed.topicId, `${path}.sourceRemoved.topicId`)
    validateExplicitBranchRoute(removed.branchId, `${path}.sourceRemoved.branchId`, channel)
    const removedBranches = validateSnapshotRows(
      removed.branches,
      `${path}.sourceRemoved.branches`,
      channel,
      BRANCH_HISTORY_ROW_FIELDS
    )
    validateSnapshotRows(removed.messages, `${path}.sourceRemoved.messages`, channel, BRANCH_HISTORY_MESSAGE_ROW_FIELDS)
    validateSnapshotRows(removed.blocks, `${path}.sourceRemoved.blocks`, channel, BRANCH_HISTORY_BLOCK_ROW_FIELDS)
    validateSnapshotRows(
      removed.fileReferences,
      `${path}.sourceRemoved.fileReferences`,
      channel,
      BRANCH_HISTORY_FILE_REFERENCE_ROW_FIELDS
    )
    validateSnapshotRows(removed.segments, `${path}.sourceRemoved.segments`, channel, BRANCH_HISTORY_SEGMENT_ROW_FIELDS)
    const segmentsAfter = validateSnapshotRows(
      removed.segmentsAfter,
      `${path}.sourceRemoved.segmentsAfter`,
      channel,
      BRANCH_HISTORY_SEGMENT_STATE_ROW_FIELDS
    )
    if (segmentsAfter.length !== (removed.segments as unknown[]).length) {
      throw new ValidationError(
        `${path}.sourceRemoved.segmentsAfter`,
        `[${channel}] Post-cut segment state must cover every touched segment`
      )
    }
    validateStringArray(removed.segmentOrder, `${path}.sourceRemoved.segmentOrder`)
    validateSnapshotRows(
      removed.ownerOrders,
      `${path}.sourceRemoved.ownerOrders`,
      channel,
      CLIPBOARD_TREE_OWNER_ORDER_FIELDS
    )
    validateInheritanceBoundarySnapshots(removed.boundaries, `${path}.sourceRemoved.boundaries`, channel)
    // A cut/delete removes at least one row set: branches and/or root messages.
    if (removedBranches.length === 0 && (removed.messages as unknown[]).length === 0) {
      throw new ValidationError(
        `${path}.sourceRemoved`,
        `[${channel}] A cut/delete snapshot must remove at least one message or branch row`
      )
    }
  } else if (rec.mode === 'cut' || rec.mode === 'delete') {
    throw new ValidationError(
      `${path}.sourceRemoved`,
      `[${channel}] A cut/delete snapshot must carry its source removal rows`
    )
  }
}

const fetchClipboardTreeContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'groupIds', 'capture'),
  validate(value: unknown): void {
    validateRequest(value, fetchClipboardTreeContract.allowedKeys)
    const req = value as FetchClipboardTreeRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    // Two capture shapes, mutually exclusive: the selection shape (stable group
    // keys) and the branch-owned shape (`capture: 'branch-owned'`). The
    // discriminant is exact and its own shape is required — a mix of both is
    // rejected instead of validated permissively.
    const capture = (req as { capture?: unknown }).capture
    if (typeof capture !== 'undefined') {
      if (capture !== 'branch-owned') {
        throw new ValidationError(
          'request.capture',
          `[${FETCH_CLIPBOARD_TREE_CHANNEL}] Expected capture "branch-owned"`
        )
      }
      if (typeof req.branchId !== 'string' || req.branchId.length === 0) {
        throw new ValidationError(
          'request.branchId',
          `[${FETCH_CLIPBOARD_TREE_CHANNEL}] A branch-owned capture requires an explicit non-empty branchId`
        )
      }
      if ((req as { groupIds?: unknown }).groupIds !== undefined) {
        throw new ValidationError(
          'request.groupIds',
          `[${FETCH_CLIPBOARD_TREE_CHANNEL}] A branch-owned capture carries no groupIds`
        )
      }
      return
    }
    validateOptionalBranchId(req.branchId, 'request.branchId')
    const groupIds = (req as { groupIds?: unknown }).groupIds
    if (!Array.isArray(groupIds) || groupIds.length === 0) {
      throw new ValidationError(
        'request.groupIds',
        `[${FETCH_CLIPBOARD_TREE_CHANNEL}] groupIds must be a non-empty array of stable group keys`
      )
    }
    const seen = new Set<string>()
    for (let i = 0; i < groupIds.length; i++) {
      const id = groupIds[i]
      if (typeof id !== 'string' || id.length === 0) {
        throw new ValidationError(`request.groupIds[${i}]`, 'Expected a non-empty string')
      }
      if (seen.has(id)) {
        throw new ValidationError(
          `request.groupIds[${i}]`,
          `[${FETCH_CLIPBOARD_TREE_CHANNEL}] Duplicate groupId at index ${i}`
        )
      }
      seen.add(id)
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, FETCH_CLIPBOARD_TREE_CHANNEL)
    const obj = result as Record<string, unknown>
    if (obj.ok !== true) return
    const rec = validateSnapshotObject(obj.value, 'result.value', FETCH_CLIPBOARD_TREE_CHANNEL, ['tree', 'clipboard'])
    validateClipboardTreePayload(rec.tree, 'result.value.tree', FETCH_CLIPBOARD_TREE_CHANNEL)
    const meta = validateSnapshotObject(rec.clipboard, 'result.value.clipboard', FETCH_CLIPBOARD_TREE_CHANNEL, [
      ...CLIPBOARD_TREE_META_KEYS
    ])
    if (meta.completeness !== 'clipboard-tree') {
      throw new ValidationError(
        'result.value.clipboard.completeness',
        `[${FETCH_CLIPBOARD_TREE_CHANNEL}] Expected completeness "clipboard-tree"`
      )
    }
    validateNonEmptyString(meta.topicId, 'result.value.clipboard.topicId')
    validateExplicitBranchRoute(meta.branchId, 'result.value.clipboard.branchId', FETCH_CLIPBOARD_TREE_CHANNEL)
    for (const key of [
      'requestedCount',
      'returnedCount',
      'returnedMessageCount',
      'returnedBranchCount',
      'returnedSegmentCount'
    ] as const) {
      if (typeof meta[key] !== 'number' || !Number.isInteger(meta[key]) || meta[key] < 0) {
        throw new ValidationError(
          `result.value.clipboard.${key}`,
          `[${FETCH_CLIPBOARD_TREE_CHANNEL}] Expected a non-negative integer ${key}`
        )
      }
    }
    validateStringArray(meta.ownedRootMessageIds, 'result.value.clipboard.ownedRootMessageIds')
    validateStringArray(meta.inheritedRootMessageIds, 'result.value.clipboard.inheritedRootMessageIds')
    for (const key of ['firstMessageId', 'lastMessageId'] as const) {
      if (meta[key] !== null) validateNonEmptyString(meta[key], `result.value.clipboard.${key}`)
    }
  }
}

const pasteClipboardTreeContract: ChatDbContract = {
  allowedKeys: keySet('mode', 'payload', 'target'),
  validate(value: unknown): void {
    validateRequest(value, pasteClipboardTreeContract.allowedKeys)
    const req = value as PasteClipboardTreeRequest
    if (req.mode !== 'copy' && req.mode !== 'cut') {
      throw new ValidationError('request.mode', `[${PASTE_CLIPBOARD_TREE_CHANNEL}] Expected "copy" or "cut"`)
    }
    validateClipboardTreePayload(req.payload, 'request.payload', PASTE_CLIPBOARD_TREE_CHANNEL)
    const target = validateSnapshotObject(req.target, 'request.target', PASTE_CLIPBOARD_TREE_CHANNEL, [
      'topicId',
      'branchId',
      'intent'
    ])
    validateNonEmptyString(target.topicId, 'request.target.topicId')
    validateExplicitBranchRoute(target.branchId, 'request.target.branchId', PASTE_CLIPBOARD_TREE_CHANNEL)
    validateInsertMessageGroupIntent(target.intent, 'request.target.intent')
  },
  validateResult: fileCleanupResultValidator(PASTE_CLIPBOARD_TREE_CHANNEL)
}

const replayClipboardTreeContract: ChatDbContract = {
  allowedKeys: keySet('direction', 'snapshot'),
  validate(value: unknown): void {
    validateRequest(value, replayClipboardTreeContract.allowedKeys)
    const req = value as ReplayClipboardTreeRequest
    if (req.direction !== 'undo' && req.direction !== 'redo') {
      throw new ValidationError('request.direction', `[${REPLAY_CLIPBOARD_TREE_CHANNEL}] Expected "undo" or "redo"`)
    }
    validateClipboardTreeSnapshot(req.snapshot, 'request.snapshot')
  },
  validateResult: fileCleanupResultValidator(REPLAY_CLIPBOARD_TREE_CHANNEL)
}

const deleteClipboardTreeContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'groupIds'),
  validate(value: unknown): void {
    validateRequest(value, deleteClipboardTreeContract.allowedKeys)
    const req = value as DeleteClipboardTreeRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateExplicitBranchRoute(req.branchId, 'request.branchId', DELETE_CLIPBOARD_TREE_CHANNEL)
    const groupIds = (req as { groupIds?: unknown }).groupIds
    if (!Array.isArray(groupIds) || groupIds.length === 0) {
      throw new ValidationError(
        'request.groupIds',
        `[${DELETE_CLIPBOARD_TREE_CHANNEL}] groupIds must be a non-empty array of stable group keys`
      )
    }
    const seen = new Set<string>()
    for (let i = 0; i < groupIds.length; i++) {
      const id = groupIds[i]
      if (typeof id !== 'string' || id.length === 0) {
        throw new ValidationError(`request.groupIds[${i}]`, 'Expected a non-empty string')
      }
      if (seen.has(id)) {
        throw new ValidationError(
          `request.groupIds[${i}]`,
          `[${DELETE_CLIPBOARD_TREE_CHANNEL}] Duplicate groupId at index ${i}`
        )
      }
      seen.add(id)
    }
  },
  validateResult(result: unknown): void {
    fileCleanupResultValidator(DELETE_CLIPBOARD_TREE_CHANNEL)(result)
    const obj = result as Record<string, unknown>
    if (obj.ok !== true) return
    const rec = validateSnapshotObject(obj.value, 'result.value', DELETE_CLIPBOARD_TREE_CHANNEL, [
      'affectedFileIds',
      'remainingReferenceCounts',
      'topicId',
      'branchId',
      'deletedMessageIds',
      'deletedBranchIds',
      'snapshot',
      'projections'
    ])
    validateNonEmptyString(rec.topicId, 'result.value.topicId')
    validateExplicitBranchRoute(rec.branchId, 'result.value.branchId', DELETE_CLIPBOARD_TREE_CHANNEL)
    validateStringArray(rec.deletedMessageIds, 'result.value.deletedMessageIds')
    validateStringArray(rec.deletedBranchIds, 'result.value.deletedBranchIds')
    validateClipboardTreeSnapshot(rec.snapshot, 'result.value.snapshot')
    if (!Array.isArray(rec.projections)) {
      throw new ValidationError(
        'result.value.projections',
        `[${DELETE_CLIPBOARD_TREE_CHANNEL}] Expected an array of route projections`
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Bounded naming/activity authority reads — never whole-topic
// ---------------------------------------------------------------------------

const FETCH_TOPIC_NAMING_CONTEXT_VALUE_KEYS = new Set([
  'topic',
  'messageCount',
  'firstMessage',
  'latestMessages',
  'blocks',
  'naming'
])
const FETCH_TOPIC_NAMING_CONTEXT_TOPIC_KEYS = new Set(['id', 'name', 'isAutoNamingEligible'])
const FETCH_TOPIC_NAMING_CONTEXT_META_KEYS = new Set([
  'completeness',
  'topicId',
  'firstMessageId',
  'lastMessageId',
  'returnedLatestCount'
])

const fetchTopicNamingContextContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, fetchTopicNamingContextContract.allowedKeys)
    const req = value as FetchTopicNamingContextRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:fetch-topic-naming-context', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-topic-naming-context] Expected object with topic, messageCount, firstMessage, latestMessages, blocks, naming'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-topic-naming-context] Success value must be a plain object'
        )
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_TOPIC_NAMING_CONTEXT_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:fetch-topic-naming-context] Unknown key in success value: "${key}"`
          )
        }
      }
      // Authority topic naming metadata (id + name + manual-edit flag only).
      if (v.topic === null || typeof v.topic !== 'object' || Array.isArray(v.topic)) {
        throw new ValidationError('result.value.topic', '[chatdb:fetch-topic-naming-context] Expected topic object')
      }
      const tProto = Object.getPrototypeOf(v.topic)
      if (tProto !== Object.prototype && tProto !== null) {
        throw new ValidationError(
          'result.value.topic',
          '[chatdb:fetch-topic-naming-context] Success topic must be a plain object'
        )
      }
      const t = v.topic as Record<string, unknown>
      for (const key of Object.keys(t)) {
        if (!FETCH_TOPIC_NAMING_CONTEXT_TOPIC_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.topic.${key}`,
            `[chatdb:fetch-topic-naming-context] Unknown key in topic: "${key}"`
          )
        }
      }
      validateNonEmptyString(t.id, 'result.value.topic.id')
      if (t.name !== null && typeof t.name !== 'string') {
        throw new ValidationError(
          'result.value.topic.name',
          '[chatdb:fetch-topic-naming-context] Expected string|null for name'
        )
      }
      if (t.isAutoNamingEligible !== null && typeof t.isAutoNamingEligible !== 'boolean') {
        throw new ValidationError(
          'result.value.topic.isAutoNamingEligible',
          '[chatdb:fetch-topic-naming-context] Expected boolean|null for isAutoNamingEligible'
        )
      }
      if (
        typeof v.messageCount !== 'number' ||
        !Number.isFinite(v.messageCount) ||
        !Number.isInteger(v.messageCount) ||
        v.messageCount < 0
      ) {
        throw new ValidationError(
          'result.value.messageCount',
          '[chatdb:fetch-topic-naming-context] Expected non-negative integer messageCount'
        )
      }
      if (v.firstMessage !== null) {
        validateJsonObject(v.firstMessage, 'result.value.firstMessage')
      }
      const latest = validateJsonObjectArray(v.latestMessages, 'result.value.latestMessages')
      if (latest.length > 5) {
        throw new ValidationError(
          'result.value.latestMessages',
          '[chatdb:fetch-topic-naming-context] latestMessages must contain at most 5 messages'
        )
      }
      validateJsonObjectArrayBlock(v.blocks, 'result.value.blocks', BLOCK_JSON_PROFILE)
      if (v.naming === null || typeof v.naming !== 'object' || Array.isArray(v.naming)) {
        throw new ValidationError('result.value.naming', '[chatdb:fetch-topic-naming-context] Expected naming object')
      }
      const nProto = Object.getPrototypeOf(v.naming)
      if (nProto !== Object.prototype && nProto !== null) {
        throw new ValidationError(
          'result.value.naming',
          '[chatdb:fetch-topic-naming-context] Success naming must be a plain object'
        )
      }
      const n = v.naming as Record<string, unknown>
      for (const key of Object.keys(n)) {
        if (!FETCH_TOPIC_NAMING_CONTEXT_META_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.naming.${key}`,
            `[chatdb:fetch-topic-naming-context] Unknown key in naming: "${key}"`
          )
        }
      }
      if (n.completeness !== 'naming-context') {
        throw new ValidationError(
          'result.value.naming.completeness',
          '[chatdb:fetch-topic-naming-context] Expected completeness "naming-context"'
        )
      }
      validateNonEmptyString(n.topicId, 'result.value.naming.topicId')
      if (n.firstMessageId !== null) {
        validateNonEmptyString(n.firstMessageId, 'result.value.naming.firstMessageId')
      }
      if (n.lastMessageId !== null) {
        validateNonEmptyString(n.lastMessageId, 'result.value.naming.lastMessageId')
      }
      if (
        typeof n.returnedLatestCount !== 'number' ||
        !Number.isFinite(n.returnedLatestCount) ||
        !Number.isInteger(n.returnedLatestCount) ||
        n.returnedLatestCount < 0 ||
        n.returnedLatestCount > 5
      ) {
        throw new ValidationError(
          'result.value.naming.returnedLatestCount',
          '[chatdb:fetch-topic-naming-context] Expected integer returnedLatestCount in [0, 5]'
        )
      }
      const msgs = v.latestMessages as unknown[]
      if (n.returnedLatestCount !== msgs.length) {
        throw new ValidationError(
          'result.value.naming.returnedLatestCount',
          '[chatdb:fetch-topic-naming-context] returnedLatestCount must equal latestMessages length'
        )
      }
      const messageCount = v.messageCount
      if (n.returnedLatestCount > messageCount) {
        throw new ValidationError(
          'result.value.naming.returnedLatestCount',
          '[chatdb:fetch-topic-naming-context] returnedLatestCount must not exceed messageCount'
        )
      }
      if (messageCount === 0) {
        if (v.firstMessage !== null || msgs.length !== 0) {
          throw new ValidationError(
            'result.value',
            '[chatdb:fetch-topic-naming-context] Empty topic must have null firstMessage and empty latestMessages'
          )
        }
        if (n.firstMessageId !== null || n.lastMessageId !== null) {
          throw new ValidationError(
            'result.value.naming',
            '[chatdb:fetch-topic-naming-context] Empty topic must have null first/lastMessageId'
          )
        }
      } else {
        if (v.firstMessage === null || msgs.length === 0) {
          throw new ValidationError(
            'result.value',
            '[chatdb:fetch-topic-naming-context] Non-empty topic must have firstMessage and latestMessages'
          )
        }
        if (n.firstMessageId === null || n.lastMessageId === null) {
          throw new ValidationError(
            'result.value.naming',
            '[chatdb:fetch-topic-naming-context] Non-empty naming must have first/lastMessageId'
          )
        }
        const firstId = (v.firstMessage as Record<string, unknown>).id
        const lastId = (msgs[msgs.length - 1] as Record<string, unknown>).id
        if (n.firstMessageId !== firstId) {
          throw new ValidationError(
            'result.value.naming.firstMessageId',
            '[chatdb:fetch-topic-naming-context] firstMessageId must match firstMessage id'
          )
        }
        if (n.lastMessageId !== lastId) {
          throw new ValidationError(
            'result.value.naming.lastMessageId',
            '[chatdb:fetch-topic-naming-context] lastMessageId must match last latest message id'
          )
        }
      }
    }
  }
}

const FETCH_TOPIC_ACTIVITY_VALUE_KEYS = new Set([
  'messageCount',
  'latestMessageId',
  'latestMessageCreatedAt',
  'activity'
])
const FETCH_TOPIC_ACTIVITY_META_KEYS = new Set(['completeness', 'topicId'])

const fetchTopicActivityContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId'),
  validate(value: unknown): void {
    validateRequest(value, fetchTopicActivityContract.allowedKeys)
    const req = value as FetchTopicActivityRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:fetch-topic-activity')
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError(
          'result.value',
          '[chatdb:fetch-topic-activity] Expected object with messageCount, latestMessageId, latestMessageCreatedAt, activity'
        )
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:fetch-topic-activity] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!FETCH_TOPIC_ACTIVITY_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:fetch-topic-activity] Unknown key in success value: "${key}"`
          )
        }
      }
      if (
        typeof v.messageCount !== 'number' ||
        !Number.isFinite(v.messageCount) ||
        !Number.isInteger(v.messageCount) ||
        v.messageCount < 0
      ) {
        throw new ValidationError(
          'result.value.messageCount',
          '[chatdb:fetch-topic-activity] Expected non-negative integer messageCount'
        )
      }
      if (v.latestMessageId !== null) {
        validateNonEmptyString(v.latestMessageId, 'result.value.latestMessageId')
      }
      if (v.latestMessageCreatedAt !== null) {
        validateNonEmptyString(v.latestMessageCreatedAt, 'result.value.latestMessageCreatedAt')
      }
      if (v.activity === null || typeof v.activity !== 'object' || Array.isArray(v.activity)) {
        throw new ValidationError('result.value.activity', '[chatdb:fetch-topic-activity] Expected activity object')
      }
      const aProto = Object.getPrototypeOf(v.activity)
      if (aProto !== Object.prototype && aProto !== null) {
        throw new ValidationError(
          'result.value.activity',
          '[chatdb:fetch-topic-activity] Success activity must be a plain object'
        )
      }
      const a = v.activity as Record<string, unknown>
      for (const key of Object.keys(a)) {
        if (!FETCH_TOPIC_ACTIVITY_META_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.activity.${key}`,
            `[chatdb:fetch-topic-activity] Unknown key in activity: "${key}"`
          )
        }
      }
      if (a.completeness !== 'topic-activity') {
        throw new ValidationError(
          'result.value.activity.completeness',
          '[chatdb:fetch-topic-activity] Expected completeness "topic-activity"'
        )
      }
      validateNonEmptyString(a.topicId, 'result.value.activity.topicId')
      const messageCount = v.messageCount
      if (messageCount === 0) {
        if (v.latestMessageId !== null || v.latestMessageCreatedAt !== null) {
          throw new ValidationError(
            'result.value',
            '[chatdb:fetch-topic-activity] Empty topic must have null latestMessageId/createdAt'
          )
        }
      } else if (v.latestMessageId === null) {
        throw new ValidationError(
          'result.value.latestMessageId',
          '[chatdb:fetch-topic-activity] Non-empty topic must have latestMessageId'
        )
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Topic message times contract — batched, activity-family bounded READ
// ---------------------------------------------------------------------------

const FETCH_TOPIC_MESSAGE_TIMES_CHANNEL = 'chatdb:fetch-topic-message-times'
const FETCH_TOPIC_MESSAGE_TIMES_VALUE_KEYS = new Set(['topics', 'messageTimes'])
const FETCH_TOPIC_MESSAGE_TIMES_ENTRY_KEYS = new Set(['topicId', 'latestMessageAt'])
const FETCH_TOPIC_MESSAGE_TIMES_META_KEYS = new Set(['completeness', 'requestedTopicCount', 'returnedTopicCount'])
/** Request bound: the batched read stays bounded no matter how the caller chunks. */
const MAX_TOPIC_MESSAGE_TIMES_REQUEST = 1000

const fetchTopicMessageTimesContract: ChatDbContract = {
  allowedKeys: keySet('topicIds'),
  validate(value: unknown): void {
    validateRequest(value, fetchTopicMessageTimesContract.allowedKeys)
    const req = value as FetchTopicMessageTimesRequest
    validateStringArray(req.topicIds, 'request.topicIds')
    if (req.topicIds.length > MAX_TOPIC_MESSAGE_TIMES_REQUEST) {
      throw new ValidationError(
        'request.topicIds',
        `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] topicIds length ${req.topicIds.length} exceeds maximum (${MAX_TOPIC_MESSAGE_TIMES_REQUEST})`
      )
    }
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, FETCH_TOPIC_MESSAGE_TIMES_CHANNEL)
    const obj = result as Record<string, unknown>
    if (obj.ok !== true) return
    const value = obj.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError(
        'result.value',
        `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Expected object with topics, messageTimes`
      )
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError(
        'result.value',
        `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Success value must be a plain object`
      )
    }
    const v = value as Record<string, unknown>
    for (const key of Object.keys(v)) {
      if (!FETCH_TOPIC_MESSAGE_TIMES_VALUE_KEYS.has(key)) {
        throw new ValidationError(
          `result.value.${key}`,
          `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Unknown key in success value: "${key}"`
        )
      }
    }
    const entries = v.topics
    if (!Array.isArray(entries)) {
      throw new ValidationError('result.value.topics', `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Expected topics array`)
    }
    const seenTopicIds = new Set<string>()
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ValidationError(
          `result.value.topics[${i}]`,
          `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Expected entry object`
        )
      }
      const entryProto = Object.getPrototypeOf(entry)
      if (entryProto !== Object.prototype && entryProto !== null) {
        throw new ValidationError(
          `result.value.topics[${i}]`,
          `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Entry must be a plain object`
        )
      }
      const e = entry as Record<string, unknown>
      for (const key of Object.keys(e)) {
        if (!FETCH_TOPIC_MESSAGE_TIMES_ENTRY_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.topics[${i}].${key}`,
            `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Unknown key in entry: "${key}"`
          )
        }
      }
      validateNonEmptyString(e.topicId, `result.value.topics[${i}].topicId`)
      const topicId = e.topicId as string
      if (seenTopicIds.has(topicId)) {
        throw new ValidationError(
          `result.value.topics[${i}].topicId`,
          `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Duplicate topicId "${topicId}"`
        )
      }
      seenTopicIds.add(topicId)
      if (e.latestMessageAt !== null) {
        validateNonEmptyString(e.latestMessageAt, `result.value.topics[${i}].latestMessageAt`)
      }
    }
    const meta = v.messageTimes
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
      throw new ValidationError(
        'result.value.messageTimes',
        `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Expected messageTimes object`
      )
    }
    const metaProto = Object.getPrototypeOf(meta)
    if (metaProto !== Object.prototype && metaProto !== null) {
      throw new ValidationError(
        'result.value.messageTimes',
        `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] messageTimes must be a plain object`
      )
    }
    const m = meta as Record<string, unknown>
    for (const key of Object.keys(m)) {
      if (!FETCH_TOPIC_MESSAGE_TIMES_META_KEYS.has(key)) {
        throw new ValidationError(
          `result.value.messageTimes.${key}`,
          `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Unknown key in messageTimes: "${key}"`
        )
      }
    }
    if (m.completeness !== 'topic-activity') {
      throw new ValidationError(
        'result.value.messageTimes.completeness',
        `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Expected completeness "topic-activity"`
      )
    }
    const requested = m.requestedTopicCount
    const returned = m.returnedTopicCount
    for (const [label, count] of [
      ['requestedTopicCount', requested],
      ['returnedTopicCount', returned]
    ] as const) {
      if (typeof count !== 'number' || !Number.isFinite(count) || !Number.isInteger(count) || count < 0) {
        throw new ValidationError(
          `result.value.messageTimes.${label}`,
          `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] Expected non-negative integer ${label}`
        )
      }
    }
    if ((returned as number) > (requested as number)) {
      throw new ValidationError(
        'result.value.messageTimes.returnedTopicCount',
        `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] returnedTopicCount must not exceed requestedTopicCount`
      )
    }
    if ((returned as number) !== entries.length) {
      throw new ValidationError(
        'result.value.messageTimes.returnedTopicCount',
        `[${FETCH_TOPIC_MESSAGE_TIMES_CHANNEL}] returnedTopicCount must equal topics length`
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Insert message groups contract — stable intents, Main-authoritative
// ---------------------------------------------------------------------------

const INSERT_MESSAGE_GROUPS_CHANNEL = 'chatdb:insert-message-groups'
const INSERT_MESSAGE_GROUP_KEYS = new Set(['entries', 'intent'])
const INSERT_MESSAGE_GROUP_INTENT_KEYS = new Set(['kind', 'messageId'])

function validateInsertMessageGroupIntent(value: unknown, path: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(path, `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Expected intent object`)
  }
  const rec = value as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!INSERT_MESSAGE_GROUP_INTENT_KEYS.has(key)) {
      throw new ValidationError(`${path}.${key}`, `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Unknown key in intent: "${key}"`)
    }
  }
  const kind = rec.kind
  if (kind !== 'after-group-tail' && kind !== 'before-message' && kind !== 'topic-tail') {
    throw new ValidationError(
      `${path}.kind`,
      `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Expected kind "after-group-tail", "before-message" or "topic-tail"`
    )
  }
  if (kind === 'topic-tail') {
    if ('messageId' in rec) {
      throw new ValidationError(
        `${path}.messageId`,
        `[${INSERT_MESSAGE_GROUPS_CHANNEL}] topic-tail must not carry messageId`
      )
    }
    return
  }
  if (!('messageId' in rec)) {
    throw new ValidationError(
      `${path}.messageId`,
      `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Missing required field "messageId"`
    )
  }
  validateNonEmptyString(rec.messageId, `${path}.messageId`)
}

const insertMessageGroupsContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'groups', 'boundaryRestores'),
  validate(value: unknown): void {
    validateRequest(value, insertMessageGroupsContract.allowedKeys)
    const req = value as InsertMessageGroupsRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    if (!Array.isArray(req.groups) || req.groups.length === 0) {
      throw new ValidationError('request.groups', `[${INSERT_MESSAGE_GROUPS_CHANNEL}] groups must be a non-empty array`)
    }
    const seenMessageIds = new Set<string>()
    for (let gi = 0; gi < req.groups.length; gi++) {
      const gpath = `request.groups[${gi}]`
      const group = (req.groups as unknown[])[gi] as Record<string, unknown>
      if (group === null || typeof group !== 'object' || Array.isArray(group)) {
        throw new ValidationError(gpath, `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Expected group object`)
      }
      for (const key of Object.keys(group)) {
        if (!INSERT_MESSAGE_GROUP_KEYS.has(key)) {
          throw new ValidationError(
            `${gpath}.${key}`,
            `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Unknown key in group: "${key}"`
          )
        }
      }
      if (!('entries' in group) || !('intent' in group)) {
        throw new ValidationError(
          gpath,
          `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Group must carry entries and exactly one intent`
        )
      }
      validateEntries(group.entries, `${gpath}.entries`)
      if (!Array.isArray(group.entries) || (group.entries as unknown[]).length === 0) {
        throw new ValidationError(`${gpath}.entries`, `[${INSERT_MESSAGE_GROUPS_CHANNEL}] entries must not be empty`)
      }
      validateInsertMessageGroupIntent(group.intent as InsertMessageGroupIntent, `${gpath}.intent`)
      const entries = group.entries as Array<{ message: Record<string, unknown> }>
      for (let ei = 0; ei < entries.length; ei++) {
        const mid = entries[ei]?.message?.id
        if (typeof mid !== 'string' || mid.length === 0) {
          throw new ValidationError(
            `${gpath}.entries[${ei}].message.id`,
            `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Entry message must carry a non-empty id`
          )
        }
        if (seenMessageIds.has(mid)) {
          throw new ValidationError(
            `${gpath}.entries[${ei}].message.id`,
            `[${INSERT_MESSAGE_GROUPS_CHANNEL}] Duplicate new message ID "${mid}" across groups`
          )
        }
        seenMessageIds.add(mid)
      }
    }
    if (req.boundaryRestores !== undefined) {
      validateInheritanceBoundarySnapshots(
        req.boundaryRestores,
        'request.boundaryRestores',
        INSERT_MESSAGE_GROUPS_CHANNEL
      )
    }
  },
  validateResult: validateInsertMessageGroupsResult
}

const INSERT_MESSAGE_GROUPS_VALUE_KEYS = new Set([
  'affectedFileIds',
  'remainingReferenceCounts',
  'topicId',
  'branchId',
  'branches',
  'insertedMessages',
  'insertedBlocks',
  'insertedMessageIds',
  'mutableMessageIds',
  'groups',
  'boundaryRestores'
])

/** Closed keys of one boundary-restore outcome. */
const INSERT_MESSAGE_GROUPS_BOUNDARY_RESULT_KEYS = new Set(['kind', 'id', 'anchorMessageId', 'restored', 'skipReason'])

const INSERT_MESSAGE_GROUPS_GROUP_KEYS = new Set(['insertedMessageIds', 'beforeMessageId', 'nextMessageId'])

/**
 * Main-issued batch insertion acknowledgment result validation
 * (`chatdb:insert-message-groups`).
 *
 * The addressed route echoes normalized (null = main route); the flat delta
 * is limited to actual new owned rows in flat request-group order with the
 * capability delta a subset of inserted; per-group runs preserve transaction
 * ordering with stable neighbors (InsertAfter convention, never numeric
 * order). Fail-closed on inconsistent IDs/rows/routes/mutable extras.
 */
function validateInsertMessageGroupsResult(result: unknown): void {
  const channel = 'chatdb:insert-message-groups'
  validateResultEnvelope(result, channel)
  const obj = result as Record<string, unknown>
  if (obj.ok === true) {
    const value = obj.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError('result.value', `[${channel}] Expected InsertMessageGroupsResponse object`)
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError('result.value', `[${channel}] Success value must be a plain object`)
    }
    const v = value as Record<string, unknown>
    for (const key of Object.keys(v)) {
      if (!INSERT_MESSAGE_GROUPS_VALUE_KEYS.has(key)) {
        throw new ValidationError(`result.value.${key}`, `[${channel}] Unknown key in success value: "${key}"`)
      }
    }
    validateStringArray(v.affectedFileIds, 'result.value.affectedFileIds')
    validateJsonObject(v.remainingReferenceCounts, 'result.value.remainingReferenceCounts')
    const counts = v.remainingReferenceCounts as Record<string, unknown>
    for (const key of Object.keys(counts)) {
      if (key.length === 0) {
        throw new ValidationError(
          'result.value.remainingReferenceCounts',
          `[${channel}] remainingReferenceCounts key must be a non-empty string`
        )
      }
      validateNonNegativeInteger(counts[key], `result.value.remainingReferenceCounts.${key}`)
    }
    validateNonEmptyString(v.topicId, 'result.value.topicId')
    if (v.branchId !== null) {
      validateNonEmptyString(v.branchId, 'result.value.branchId')
    }
    validateBranchCatalog(v.branches, 'result.value.branches', 'chatdb:insert-message-groups', v.topicId as string)
    validateJsonObjectArray(v.insertedMessages, 'result.value.insertedMessages')
    validateJsonObjectArrayBlock(v.insertedBlocks, 'result.value.insertedBlocks', BLOCK_JSON_PROFILE)
    validateStringArray(v.insertedMessageIds, 'result.value.insertedMessageIds')
    validateStringArray(v.mutableMessageIds, 'result.value.mutableMessageIds')
    const inserted = v.insertedMessageIds as string[]
    const wireIds = (v.insertedMessages as Array<Record<string, unknown>>).map((m) => m.id as string)
    if (inserted.length !== wireIds.length || !inserted.every((id, i) => id === wireIds[i])) {
      throw new ValidationError(
        'result.value.insertedMessageIds',
        `[${channel}] insertedMessageIds must match insertedMessages ids in order`
      )
    }
    if (new Set(inserted).size !== inserted.length) {
      throw new ValidationError('result.value.insertedMessageIds', `[${channel}] Duplicate insertedMessageId`)
    }
    if (inserted.length === 0) {
      throw new ValidationError('result.value.insertedMessageIds', `[${channel}] insert must carry inserted rows`)
    }
    const mutable = v.mutableMessageIds as string[]
    for (const id of mutable) {
      if (!inserted.includes(id)) {
        throw new ValidationError('result.value.mutableMessageIds', `[${channel}] mutable id must be an inserted id`)
      }
    }
    if (!Array.isArray(v.groups) || (v.groups as unknown[]).length === 0) {
      throw new ValidationError('result.value.groups', `[${channel}] groups must be a non-empty array`)
    }
    const groups = v.groups as Array<Record<string, unknown>>
    const groupedIds: string[] = []
    for (let gi = 0; gi < groups.length; gi++) {
      const gpath = `result.value.groups[${gi}]`
      const group = groups[gi]
      if (group === null || typeof group !== 'object' || Array.isArray(group)) {
        throw new ValidationError(gpath, `[${channel}] Expected group result object`)
      }
      for (const key of Object.keys(group)) {
        if (!INSERT_MESSAGE_GROUPS_GROUP_KEYS.has(key)) {
          throw new ValidationError(`${gpath}.${key}`, `[${channel}] Unknown key in group result: "${key}"`)
        }
      }
      validateStringArray(group.insertedMessageIds, `${gpath}.insertedMessageIds`)
      const gids = group.insertedMessageIds as string[]
      if (gids.length === 0) {
        throw new ValidationError(`${gpath}.insertedMessageIds`, `[${channel}] group run must not be empty`)
      }
      if (new Set(gids).size !== gids.length) {
        throw new ValidationError(`${gpath}.insertedMessageIds`, `[${channel}] Duplicate insertedMessageId in group`)
      }
      if (group.beforeMessageId !== null) {
        validateNonEmptyString(group.beforeMessageId, `${gpath}.beforeMessageId`)
      }
      if (group.nextMessageId !== null) {
        validateNonEmptyString(group.nextMessageId, `${gpath}.nextMessageId`)
      }
      for (const id of gids) {
        if (groupedIds.includes(id)) {
          throw new ValidationError(
            `${gpath}.insertedMessageIds`,
            `[${channel}] Duplicate insertedMessageId across groups`
          )
        }
        groupedIds.push(id)
      }
    }
    if (groupedIds.length !== inserted.length || !groupedIds.every((id, i) => id === inserted[i])) {
      throw new ValidationError(
        'result.value.groups',
        `[${channel}] groups insertedMessageIds concatenated must equal flat insertedMessageIds in order`
      )
    }
    // Boundary restores: one closed outcome per requested item, never an
    // invented success. A non-restored entry must say why it was skipped.
    if (!Array.isArray(v.boundaryRestores)) {
      throw new ValidationError('result.value.boundaryRestores', `[${channel}] Expected boundaryRestores array`)
    }
    const boundaryResults = v.boundaryRestores as unknown[]
    const seenBoundaries = new Set<string>()
    for (let bi = 0; bi < boundaryResults.length; bi++) {
      const bpath = `result.value.boundaryRestores[${bi}]`
      const item = boundaryResults[bi]
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new ValidationError(bpath, `[${channel}] Expected boundary restore result object`)
      }
      const rec = item as Record<string, unknown>
      for (const key of Object.keys(rec)) {
        if (!INSERT_MESSAGE_GROUPS_BOUNDARY_RESULT_KEYS.has(key)) {
          throw new ValidationError(`${bpath}.${key}`, `[${channel}] Unknown key in boundary restore result: "${key}"`)
        }
      }
      if (rec.kind !== 'branch' && rec.kind !== 'reference') {
        throw new ValidationError(`${bpath}.kind`, `[${channel}] Expected kind "branch" or "reference"`)
      }
      validateNonEmptyString(rec.id, `${bpath}.id`)
      validateNonEmptyString(rec.anchorMessageId, `${bpath}.anchorMessageId`)
      if (typeof rec.restored !== 'boolean') {
        throw new ValidationError(`${bpath}.restored`, `[${channel}] restored must be a boolean`)
      }
      if (rec.restored === true) {
        if ('skipReason' in rec) {
          throw new ValidationError(`${bpath}.skipReason`, `[${channel}] restored entry must not carry skipReason`)
        }
        if (!inserted.includes(rec.anchorMessageId as string)) {
          throw new ValidationError(
            `${bpath}.anchorMessageId`,
            `[${channel}] restored boundary anchor must be an inserted message id`
          )
        }
      } else if (rec.skipReason !== 'missing' && rec.skipReason !== 'changed') {
        throw new ValidationError(
          `${bpath}.skipReason`,
          `[${channel}] skipped boundary must report "missing" or "changed"`
        )
      }
      const key = `${rec.kind}:${rec.id}`
      if (seenBoundaries.has(key)) {
        throw new ValidationError(`${bpath}.id`, `[${channel}] Duplicate boundary restore result for "${key}"`)
      }
      seenBoundaries.add(key)
    }
  }
}

// ---------------------------------------------------------------------------
// S6.2c-2: Insert after stable anchor contract — Main-authoritative
// ---------------------------------------------------------------------------

const INSERT_AFTER_ANCHOR_VALUE_KEYS = new Set([
  'affectedFileIds',
  'remainingReferenceCounts',
  'topicId',
  'branchId',
  'afterMessageId',
  'insertedMessages',
  'insertedBlocks',
  'insertedMessageIds',
  'patchedMessageIds',
  'beforeMessageId',
  'nextMessageId',
  'attempts',
  'mutableMessageIds'
])

function validateInsertMessagesAfterAnchorResult(result: unknown): void {
  const channel = 'chatdb:insert-messages-after-anchor'
  validateResultEnvelope(result, channel)
  const obj = result as Record<string, unknown>
  if (obj.ok === true) {
    const value = obj.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError('result.value', `[${channel}] Expected InsertMessagesAfterAnchorResponse object`)
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError('result.value', `[${channel}] Success value must be a plain object`)
    }
    const v = value as Record<string, unknown>
    for (const key of Object.keys(v)) {
      if (!INSERT_AFTER_ANCHOR_VALUE_KEYS.has(key)) {
        throw new ValidationError(`result.value.${key}`, `[${channel}] Unknown key in success value: "${key}"`)
      }
    }
    validateStringArray(v.affectedFileIds, 'result.value.affectedFileIds')
    validateJsonObject(v.remainingReferenceCounts, 'result.value.remainingReferenceCounts')
    const counts = v.remainingReferenceCounts as Record<string, unknown>
    for (const key of Object.keys(counts)) {
      if (key.length === 0) {
        throw new ValidationError(
          'result.value.remainingReferenceCounts',
          `[${channel}] remainingReferenceCounts key must be a non-empty string`
        )
      }
      validateNonNegativeInteger(counts[key], `result.value.remainingReferenceCounts.${key}`)
    }
    validateNonEmptyString(v.topicId, 'result.value.topicId')
    if (v.branchId !== null) {
      validateNonEmptyString(v.branchId, 'result.value.branchId')
    }
    validateNonEmptyString(v.afterMessageId, 'result.value.afterMessageId')
    validateJsonObjectArray(v.insertedMessages, 'result.value.insertedMessages')
    validateJsonObjectArrayBlock(v.insertedBlocks, 'result.value.insertedBlocks', BLOCK_JSON_PROFILE)
    validateStringArray(v.insertedMessageIds, 'result.value.insertedMessageIds')
    validateStringArray(v.patchedMessageIds, 'result.value.patchedMessageIds')
    if (v.beforeMessageId !== null) {
      validateNonEmptyString(v.beforeMessageId, 'result.value.beforeMessageId')
    }
    if (v.nextMessageId !== null) {
      validateNonEmptyString(v.nextMessageId, 'result.value.nextMessageId')
    }
    validateStringArray(v.mutableMessageIds, 'result.value.mutableMessageIds')
    const inserted = v.insertedMessageIds as string[]
    const wireIds = (v.insertedMessages as Array<Record<string, unknown>>).map((m) => m.id as string)
    if (inserted.length !== wireIds.length || !inserted.every((id, i) => id === wireIds[i])) {
      throw new ValidationError(
        'result.value.insertedMessageIds',
        `[${channel}] insertedMessageIds must match insertedMessages ids in order`
      )
    }
    if (new Set(inserted).size !== inserted.length) {
      throw new ValidationError('result.value.insertedMessageIds', `[${channel}] Duplicate insertedMessageId`)
    }
    const patched = v.patchedMessageIds as string[]
    if (new Set(patched).size !== patched.length) {
      throw new ValidationError('result.value.patchedMessageIds', `[${channel}] Duplicate patchedMessageId`)
    }
    for (const id of patched) {
      if (inserted.includes(id)) {
        throw new ValidationError('result.value.patchedMessageIds', `[${channel}] patched id overlaps inserted id`)
      }
    }
    const mutable = v.mutableMessageIds as string[]
    for (const id of mutable) {
      if (!inserted.includes(id)) {
        throw new ValidationError('result.value.mutableMessageIds', `[${channel}] mutable id must be an inserted id`)
      }
    }
    if (inserted.length === 0) {
      if (v.beforeMessageId !== null || v.nextMessageId !== null) {
        throw new ValidationError(
          'result.value.beforeMessageId',
          `[${channel}] empty insert must carry null placement neighbors`
        )
      }
      if (mutable.length !== 0) {
        throw new ValidationError(
          'result.value.mutableMessageIds',
          `[${channel}] empty insert must carry empty mutability delta`
        )
      }
    }
    if (v.attempts !== undefined) {
      if (!Array.isArray(v.attempts)) {
        throw new ValidationError('result.value.attempts', `[${channel}] Expected attempts array`)
      }
      const seenAttemptMessages = new Set<string>()
      const seenAttemptOrders = new Set<string>()
      for (let i = 0; i < (v.attempts as unknown[]).length; i++) {
        const entry = validateResendAttemptMappingEntry((v.attempts as unknown[])[i], `result.value.attempts[${i}]`)
        if (!inserted.includes(entry.messageId)) {
          throw new ValidationError(
            `result.value.attempts[${i}].messageId`,
            `[${channel}] attempt must map a genuinely inserted id`
          )
        }
        if (seenAttemptMessages.has(entry.messageId)) {
          throw new ValidationError(`result.value.attempts[${i}].messageId`, `[${channel}] Duplicate attempt messageId`)
        }
        seenAttemptMessages.add(entry.messageId)
        const orderKey = `${entry.attemptEpoch}:${entry.attemptRevision}`
        if (seenAttemptOrders.has(orderKey)) {
          throw new ValidationError(
            `result.value.attempts[${i}].attemptRevision`,
            `[${channel}] Duplicate attempt revision in epoch`
          )
        }
        seenAttemptOrders.add(orderKey)
      }
    }
  }
}

const insertMessagesAfterAnchorContract: ChatDbContract = {
  allowedKeys: keySet('topicId', 'branchId', 'afterMessageId', 'entries'),
  validate(value: unknown): void {
    validateRequest(value, insertMessagesAfterAnchorContract.allowedKeys)
    const req = value as InsertMessagesAfterAnchorRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
    validateOptionalBranchId(req.branchId, 'request.branchId')
    validateNonEmptyString(req.afterMessageId, 'request.afterMessageId')
    validateEntries(req.entries, 'request.entries')
    if (req.entries.length === 0) {
      throw new ValidationError('request.entries', 'entries must not be empty')
    }
  },
  validateResult: validateInsertMessagesAfterAnchorResult
}

// ---------------------------------------------------------------------------
// Standalone topic JSON data exchange (whole-logical-topic export/import)
// ---------------------------------------------------------------------------

const TOPIC_DATA_FORMAT_MARKER = 'cherry-chat-topic-data'
const TOPIC_DATA_VERSION = 1
const TOPIC_DATA_PAYLOAD_KEYS = new Set([
  'format',
  'version',
  'exportedAt',
  'topic',
  'messages',
  'blocks',
  'branches',
  'segments',
  'fileReferences',
  'historySnapshot'
])

/**
 * Structural check of a topic-data payload at the IPC contract boundary.
 * Deep semantic validation (unique IDs, referential links, parent cycles,
 * owner relationships) runs in Main before any write; this only proves the
 * envelope carries the versioned format with array/object slots.
 */
function validateTopicDataPayloadShape(value: unknown, path: string, channel: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected topic-data payload object`)
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new ValidationError(path, `[${channel}] Topic-data payload must be a plain object`)
  }
  const payload = value as Record<string, unknown>
  for (const key of Object.keys(payload)) {
    if (!TOPIC_DATA_PAYLOAD_KEYS.has(key)) {
      throw new ValidationError(`${path}.${key}`, `[${channel}] Unknown key in topic-data payload: "${key}"`)
    }
  }
  if (payload.format !== TOPIC_DATA_FORMAT_MARKER) {
    throw new ValidationError(`${path}.format`, `[${channel}] Expected format "${TOPIC_DATA_FORMAT_MARKER}"`)
  }
  if (payload.version !== TOPIC_DATA_VERSION) {
    throw new ValidationError(
      `${path}.version`,
      `[${channel}] Unsupported topic-data version (expected ${TOPIC_DATA_VERSION})`
    )
  }
  validateJsonObject(payload.topic, `${path}.topic`)
  validateJsonObjectArray(payload.messages, `${path}.messages`)
  // Blocks carry the same large-content budgets as every other block wire
  // (LOCK-LB-1/4/5): a persisted block above the generic 1 MiB string cap is
  // valid storage and must export/import, so the block profile applies here.
  // Messages stay on the generic caps, matching fetch-messages (LOCK-LB-5).
  validateJsonObjectArrayBlock(payload.blocks, `${path}.blocks`, BLOCK_JSON_PROFILE)
  validateJsonObjectArray(payload.branches, `${path}.branches`)
  validateJsonObjectArray(payload.segments, `${path}.segments`)
  validateJsonObjectArray(payload.fileReferences, `${path}.fileReferences`)
  // Optional provenance of the embedded referenced-history prefix (present
  // only for a reference target). Absent = ordinary topic / legacy export.
  // Records only the snapshot posture — never source ids/names/paths.
  if (payload.historySnapshot !== undefined) {
    validateTopicDataHistorySnapshotShape(payload.historySnapshot, `${path}.historySnapshot`, channel)
  }
}

/**
 * Strict shape check of the optional topic-data history-snapshot provenance.
 * Exactly one key (`status`), one of the two defined postures; no source
 * identity of any kind is representable.
 */
function validateTopicDataHistorySnapshotShape(value: unknown, path: string, channel: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(path, `[${channel}] Expected historySnapshot object`)
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    throw new ValidationError(path, `[${channel}] historySnapshot must be a plain object`)
  }
  const snapshot = value as Record<string, unknown>
  for (const key of Object.keys(snapshot)) {
    if (key !== 'status') {
      throw new ValidationError(`${path}.${key}`, `[${channel}] Unknown key in historySnapshot: "${key}"`)
    }
  }
  if (snapshot.status !== 'materialized' && snapshot.status !== 'missing') {
    throw new ValidationError(
      `${path}.status`,
      `[${channel}] historySnapshot.status must be "materialized" or "missing"`
    )
  }
}

const exportTopicDataContract: ChatDbContract = {
  allowedKeys: keySet('topicId'),
  validate(value: unknown): void {
    validateRequest(value, exportTopicDataContract.allowedKeys)
    const req = value as ExportTopicDataRequest
    validateNonEmptyString(req.topicId, 'request.topicId')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:export-topic-data', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError('result.value', '[chatdb:export-topic-data] Expected object with payload')
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:export-topic-data] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (key !== 'payload') {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:export-topic-data] Unknown key in success value: "${key}"`
          )
        }
      }
      validateTopicDataPayloadShape(v.payload, 'result.value.payload', 'chatdb:export-topic-data')
    }
  }
}

const IMPORT_TOPIC_DATA_VALUE_KEYS = new Set([
  'topic',
  'messageCount',
  'blockCount',
  'branchCount',
  'segmentCount',
  'fileReferenceCount'
])

function validateImportCount(value: unknown, path: string, channel: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new ValidationError(path, `[${channel}] Expected non-negative integer count`)
  }
}

const importTopicDataContract: ChatDbContract = {
  allowedKeys: keySet('payload', 'assistantId'),
  validate(value: unknown): void {
    // Narrow request envelope check (no generic full-walk): blocks carry the
    // block-profile budgets, so a generic `validateRequest` walk would reject
    // a valid >1 MiB block before the shape check below. The shape validator
    // enforces JSON safety per slot (generic for topic/messages/branches/
    // segments/fileRefs, block profile for blocks), so no non-JSON value
    // escapes validation.
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError('request', 'Request must be a plain object')
    }
    const requestProto = Object.getPrototypeOf(value)
    if (requestProto !== Object.prototype && requestProto !== null) {
      throw new ValidationError('request', 'Request must be a plain object')
    }
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (!importTopicDataContract.allowedKeys.has(key)) {
        throw new ValidationError(`request.${key}`, `Unknown property '${key}'`)
      }
    }
    const req = value as ImportTopicDataRequest
    validateNonEmptyString(req.assistantId, 'request.assistantId')
    validateTopicDataPayloadShape(req.payload, 'request.payload', 'chatdb:import-topic-data')
  },
  validateResult(result: unknown): void {
    validateResultEnvelope(result, 'chatdb:import-topic-data', { skipValueValidation: true })
    const obj = result as Record<string, unknown>
    if (obj.ok === true) {
      const value = obj.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ValidationError('result.value', '[chatdb:import-topic-data] Expected object with topic and counts')
      }
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) {
        throw new ValidationError('result.value', '[chatdb:import-topic-data] Success value must be a plain object')
      }
      const v = value as Record<string, unknown>
      for (const key of Object.keys(v)) {
        if (!IMPORT_TOPIC_DATA_VALUE_KEYS.has(key)) {
          throw new ValidationError(
            `result.value.${key}`,
            `[chatdb:import-topic-data] Unknown key in success value: "${key}"`
          )
        }
      }
      validateJsonObject(v.topic, 'result.value.topic')
      validateImportCount(v.messageCount, 'result.value.messageCount', 'chatdb:import-topic-data')
      validateImportCount(v.blockCount, 'result.value.blockCount', 'chatdb:import-topic-data')
      validateImportCount(v.branchCount, 'result.value.branchCount', 'chatdb:import-topic-data')
      validateImportCount(v.segmentCount, 'result.value.segmentCount', 'chatdb:import-topic-data')
      validateImportCount(v.fileReferenceCount, 'result.value.fileReferenceCount', 'chatdb:import-topic-data')
    }
  }
}

// ---------------------------------------------------------------------------
// Contract registry — exact channel → contract mapping
// ---------------------------------------------------------------------------

/**
 * Immutable registry of all ChatDb command contracts.
 * Keys match ChatDbChannel / IpcChannel enum values exactly.
 */
export const chatDbContracts: Readonly<Record<ChatDbChannel, ChatDbContract>> = Object.freeze({
  // Original 14 commands
  'chatdb:fetch-messages': fetchMessagesContract,
  'chatdb:get-raw-topic': getRawTopicContract,
  'chatdb:topic-exists': topicExistsContract,
  'chatdb:ensure-topic': ensureTopicContract,
  'chatdb:append-message': appendMessageContract,
  'chatdb:update-message': updateMessageContract,
  'chatdb:update-message-and-blocks': updateMessageAndBlocksContract,
  // PERF-100: one atomic multi-model answer selection (foldSelected group switch)
  'chatdb:select-answer-message': selectAnswerMessageContract,
  // BRANCH-12: one atomic multi-model useful selection (group-level useful switch)
  'chatdb:select-useful-answer': selectUsefulAnswerContract,
  // Turn-level fold: one atomic multi-turn fold/unfold (group-level range command)
  'chatdb:set-turn-folds': setTurnFoldsContract,
  'chatdb:delete-message': deleteMessageContract,
  'chatdb:delete-messages': deleteMessagesContract,
  'chatdb:update-blocks': updateBlocksContract,
  'chatdb:update-single-block': updateSingleBlockContract,
  'chatdb:bulk-add-blocks': bulkAddBlocksContract,
  'chatdb:delete-blocks': deleteBlocksContract,
  // Phase 5.1A: segment commands
  'chatdb:list-segments': listSegmentsContract,
  'chatdb:upsert-segment': upsertSegmentContract,
  'chatdb:update-segment-metadata': updateSegmentMetadataContract,
  'chatdb:delete-segment': deleteSegmentContract,
  'chatdb:replace-segment-membership': replaceSegmentMembershipContract,
  // Phase 5.1A: message reorder
  'chatdb:reorder-messages': reorderMessagesContract,
  // Answer-group authority reorder (additive semantic command)
  'chatdb:reorder-answer-group': reorderAnswerGroupContract,
  // Phase 5.1A: file reference queries (read-only)
  'chatdb:list-file-refs-by-file': listFileRefsByFileContract,
  'chatdb:count-file-refs-by-file': countFileRefsByFileContract,
  'chatdb:list-blocks-by-file': listBlocksByFileContract,
  // Phase 5.1B: topic lifecycle
  'chatdb:update-topic-metadata': updateTopicMetadataContract,
  'chatdb:soft-delete-topic': softDeleteTopicContract,
  'chatdb:restore-topic': restoreTopicContract,
  'chatdb:list-trash-topics': listTrashTopicsContract,
  'chatdb:hard-delete-topic': hardDeleteTopicContract,
  'chatdb:purge-expired-topics': purgeExpiredTopicsContract,
  // Phase 5.2B: atomic assistant empty-trash
  'chatdb:empty-trash-topics': emptyTrashTopicsContract,
  'chatdb:transfer-topic-ownership': transferTopicOwnershipContract,
  'chatdb:reset-assistant-topics': resetAssistantTopicsContract,
  // S6.2c-1: branch by stable anchor (additive, keeps old clone path intact)
  'chatdb:branch-messages-to-topic': branchMessagesToTopicContract,
  // Topic-internal branches (local-only, no prefix cloning)
  'chatdb:create-branch': createBranchContract,
  'chatdb:list-branches': listBranchesContract,
  'chatdb:rename-branch': renameBranchContract,
  'chatdb:delete-branch': deleteBranchContract,
  'chatdb:move-selected-turns-to-new-branch': moveSelectedTurnsToNewBranchContract,
  'chatdb:replay-branch-operation': replayBranchOperationContract,
  // Cross-topic history references (local-only; Reference/Copy = Reference)
  'chatdb:create-referenced-topic': createReferencedTopicContract,
  // Phase 5.1B: compound mutations
  'chatdb:clone-messages-to-topic': cloneMessagesToTopicContract,
  'chatdb:reset-messages-for-resend': resetMessagesForResendContract,
  'chatdb:resend-user-messages': resendUserMessagesContract,
  'chatdb:regenerate-assistant-message': regenerateAssistantMessageContract,
  'chatdb:delete-messages-with-segments': deleteMessagesWithSegmentsContract,
  'chatdb:delete-messages-with-dependents': deleteMessagesWithDependentsContract,
  'chatdb:paste-messages-to-topic': pasteMessagesToTopicContract,
  // Phase 5.1B-2: search
  'chatdb:search-messages': searchMessagesContract,
  // S6.1: windowed reads
  'chatdb:fetch-messages-window': fetchMessagesWindowContract,
  // S6.2b R-05: authoritative answer-group READ
  'chatdb:fetch-answer-group': fetchAnswerGroupContract,
  // S6.3 R-06: authoritative context closure READ (anchor through newest)
  'chatdb:fetch-context-closure': fetchContextClosureContract,
  // Authority context-closure resolver (additive; preserves fetch-context-closure)
  'chatdb:resolve-context-closure': resolveContextClosureContract,
  // One-shot whole-topic snapshot READ (topic exports / knowledge)
  'chatdb:fetch-whole-topic-snapshot': fetchWholeTopicSnapshotContract,
  // Group-scoped clipboard READ (copy/cut; selected groups only)
  'chatdb:fetch-clipboard-groups': fetchClipboardGroupsContract,
  // Tree-preserving clipboard (opt-in include child branches)
  'chatdb:fetch-clipboard-tree': fetchClipboardTreeContract,
  'chatdb:paste-clipboard-tree': pasteClipboardTreeContract,
  'chatdb:replay-clipboard-tree': replayClipboardTreeContract,
  'chatdb:delete-clipboard-tree': deleteClipboardTreeContract,
  // Bounded naming/activity authority reads (naming + rate-limit; never whole-topic)
  'chatdb:fetch-topic-naming-context': fetchTopicNamingContextContract,
  'chatdb:fetch-topic-activity': fetchTopicActivityContract,
  'chatdb:fetch-topic-message-times': fetchTopicMessageTimesContract,
  // S6.2c-2: Main-authoritative insert after stable anchor
  'chatdb:insert-messages-after-anchor': insertMessagesAfterAnchorContract,
  'chatdb:insert-message-groups': insertMessageGroupsContract,
  // Standalone topic JSON data exchange (whole-logical-topic export/import)
  'chatdb:export-topic-data': exportTopicDataContract,
  'chatdb:import-topic-data': importTopicDataContract
})

/**
 * Get the contract for a given ChatDb channel.
 * Throws if the channel is not a valid ChatDb command.
 */
export function getContract(channel: ChatDbChannel): ChatDbContract {
  const contract = chatDbContracts[channel]
  if (!contract) {
    throw new Error(`No contract registered for ChatDb channel: ${channel}`)
  }
  return contract
}

/**
 * Projection-consumer keys for envelope mutation effects.
 */
export type MutationEffectConsumer = 'closure' | 'navigation' | 'structure'

/**
 * Per-channel envelope-effects requirement.
 *
 * - `required`: consumer sets that MUST be present on every success.
 * - `allowed`: consumer sets that MAY be present (defaults to `required`).
 * - `mode: 'required'`: success without `effects` rejects.
 * - `mode: 'optional-sets'`: success without `effects` is legal (exempt
 *   sub-modes: usage-conditional writes, empty-patch no-ops, trusted
 *   streaming content-mirror writes, read-only hydration); when `effects`
 *   ARE present they must carry at least the `required` sets within `allowed`.
 *
 * Request-dependent exemptions cannot be seen by a result-only validator, so
 * `optional-sets` channels rely on Main unit tests to prove the ordinary
 * (non-exempt) path stamps effects. Reads and unrelated writes use no entry:
 * `effects` must simply be absent-or-valid (enforced by the envelope shape).
 */
export interface MutationEffectsRequirement {
  readonly mode: 'required' | 'optional-sets'
  readonly required: readonly MutationEffectConsumer[]
  readonly allowed?: readonly MutationEffectConsumer[]
}

/**
 * Mutation×consumer coverage matrix (authoritative contract).
 *
 * Row = channel, columns = closure / navigation / structure consumers.
 * Semantics per consumer (see `ChatDbMutationEffects`):
 * - closure: content/cache participation (context closure per-route cache).
 * - navigation: user rows, folds, preview attachments, ordering.
 * - structure: route/segment membership, segment catalog, branch fields.
 * Plain block content deltas never imply structure; usage-only background
 * writes and pure topic metadata never imply content (closure).
 *
 * Deletion/reference-relation channels union before+after reference targets;
 * hard-deletion channels rely on the retained topic-deletion broadcast and
 * carry no envelope effects. Sidebar ordering policy is unchanged.
 */
export const MUTATION_EFFECT_REQUIREMENTS: Readonly<Record<string, MutationEffectsRequirement>> = Object.freeze({
  'chatdb:append-message': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:update-message-and-blocks': { mode: 'required', required: ['closure', 'navigation'] },
  // Unconditional patch: closure+navigation. usageCondition / empty-patch
  // no-op sub-modes are exempt (no content invalidation); enforced by Main
  // unit tests, so the channel stays optional-sets.
  'chatdb:update-message': {
    mode: 'optional-sets',
    required: ['closure', 'navigation'],
    allowed: ['closure', 'navigation']
  },
  // Ordinary block writes: closure always; navigation only when file/image
  // attachment state moves (preview). Trusted content-mirror sub-mode is
  // exempt; enforced by Main unit tests.
  'chatdb:update-blocks': {
    mode: 'optional-sets',
    required: ['closure'],
    allowed: ['closure', 'navigation']
  },
  'chatdb:update-single-block': {
    mode: 'optional-sets',
    required: ['closure'],
    allowed: ['closure', 'navigation']
  },
  'chatdb:bulk-add-blocks': {
    mode: 'optional-sets',
    required: ['closure'],
    allowed: ['closure', 'navigation']
  },
  'chatdb:delete-blocks': {
    mode: 'optional-sets',
    required: ['closure'],
    allowed: ['closure', 'navigation']
  },
  'chatdb:select-answer-message': { mode: 'required', required: ['closure', 'navigation'] },
  'chatdb:select-useful-answer': { mode: 'required', required: ['closure', 'navigation'] },
  'chatdb:set-turn-folds': { mode: 'required', required: ['closure', 'navigation'] },
  'chatdb:delete-message': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:delete-messages': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:delete-messages-with-segments': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:delete-messages-with-dependents': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:reorder-messages': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:reorder-answer-group': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:upsert-segment': { mode: 'required', required: ['structure'] },
  'chatdb:update-segment-metadata': { mode: 'required', required: ['structure'] },
  // Row-addressed deletes: a real delete always stamps structure, but the
  // missing-row no-op cannot resolve a topic (the request carries only the
  // segment id + route), so absent effects are permitted exactly there.
  // Main unit tests pin both sub-modes.
  'chatdb:delete-segment': { mode: 'optional-sets', required: ['structure'], allowed: ['structure'] },
  'chatdb:replace-segment-membership': {
    mode: 'optional-sets',
    required: ['structure'],
    allowed: ['structure']
  },
  'chatdb:branch-messages-to-topic': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:create-branch': { mode: 'required', required: ['structure'] },
  'chatdb:rename-branch': { mode: 'required', required: ['structure'] },
  'chatdb:delete-branch': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:move-selected-turns-to-new-branch': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:replay-branch-operation': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:create-referenced-topic': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  // Soft-delete marks trash state (deletedAt; rows intact) AND flips
  // reference-target reads (trashed source resolves to 'missing', so live
  // targets lose their foreign prefix). Affected = source + transitive
  // targets. The source entry is a conservative superset (its own route is
  // untouched); sidebar listing policy is unchanged.
  'chatdb:soft-delete-topic': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:restore-topic': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:insert-messages-after-anchor': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:insert-message-groups': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:clone-messages-to-topic': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:paste-messages-to-topic': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:reset-messages-for-resend': { mode: 'required', required: ['closure', 'navigation'] },
  'chatdb:resend-user-messages': { mode: 'required', required: ['closure', 'navigation'] },
  'chatdb:regenerate-assistant-message': { mode: 'required', required: ['closure', 'navigation'] },
  'chatdb:paste-clipboard-tree': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:replay-clipboard-tree': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:delete-clipboard-tree': { mode: 'required', required: ['closure', 'navigation', 'structure'] },
  'chatdb:import-topic-data': { mode: 'required', required: ['closure', 'navigation', 'structure'] }
})

/**
 * Validate envelope `effects` against the channel's requirement entry.
 *
 * Runs after the command-specific value validation: the value shape is
 * already known good. Channels without an entry accept absent-or-valid
 * effects (reads/unrelated writes omit them; Main never sends them there).
 * For covered channels the source topic (when the value echoes `topicId`)
 * must be included in every present set. Throws ValidationError on any
 * violation, so a malformed effect can never cross IPC as success.
 */
export function validateMutationEffectsForChannel(channel: ChatDbChannel, result: unknown): void {
  const obj = result as Record<string, unknown>
  if (obj.ok !== true) return
  const requirement = MUTATION_EFFECT_REQUIREMENTS[channel as string]
  const effects = (obj as { effects?: unknown }).effects
  if (!requirement) {
    // Reads / unrelated writes: absent-or-valid (shape already enforced by
    // the envelope validator when present).
    return
  }
  if (effects === undefined) {
    if (requirement.mode === 'required') {
      throw new ValidationError('result.effects', `[${channel}] Missing required mutation effects`)
    }
    return
  }
  // Shape is already enforced by the envelope validator; re-check closed
  // shape here so this function stays total when called standalone.
  validateMutationEffectsShape(effects, 'result.effects', channel as string)
  const present = effects as Record<string, unknown>
  const allowed = new Set<string>(requirement.allowed ?? requirement.required)
  for (const key of Object.keys(present)) {
    if (!allowed.has(key)) {
      throw new ValidationError(`result.effects.${key}`, `[${channel}] Effect "${key}" is not allowed for this channel`)
    }
  }
  for (const key of requirement.required) {
    if (!(key in present)) {
      throw new ValidationError(`result.effects.${key}`, `[${channel}] Missing required "${key}" mutation effect`)
    }
  }
  // Source-topic inclusion: when the success value echoes its source topic,
  // every present set must include it (reference targets are a superset).
  const value = obj.value
  let sourceTopicId: string | undefined
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const maybeTopicId = (value as Record<string, unknown>).topicId
    if (typeof maybeTopicId === 'string' && maybeTopicId.length > 0) sourceTopicId = maybeTopicId
  }
  if (sourceTopicId !== undefined) {
    for (const key of Object.keys(present)) {
      const set = present[key] as { topicIds?: unknown }
      const ids = Array.isArray(set?.topicIds) ? (set.topicIds as unknown[]) : []
      if (!ids.includes(sourceTopicId)) {
        throw new ValidationError(
          `result.effects.${key}.topicIds`,
          `[${channel}] Effect "${key}" must include the source topic`
        )
      }
    }
  }
}

/**
 * Validate a request payload for a given ChatDb channel.
 * Convenience wrapper around getContract(channel).validate(request).
 *
 * @param channel  The ChatDb channel string.
 * @param request  The request payload to validate.
 * @throws {ValidationError} If validation fails.
 */
export function validateChatDbRequest(channel: ChatDbChannel, request: unknown): void {
  getContract(channel).validate(request)
}

/**
 * Validate a result envelope for a given ChatDb channel.
 * Convenience wrapper around getContract(channel).validateResult(result).
 *
 * Enforces envelope structure (ok/fail discrimination, error fields,
 * unknown-key rejection) plus command-specific success value shape.
 *
 * @param channel  The ChatDb channel string.
 * @param result   The result payload to validate.
 * @throws {ValidationError} If validation fails.
 */
export function validateChatDbResult(channel: ChatDbChannel, result: unknown): void {
  getContract(channel).validateResult(result)
  validateMutationEffectsForChannel(channel, result)
}
