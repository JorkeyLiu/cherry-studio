import type {
  FetchMessagesWindowRequest,
  FetchMessagesWindowResponse,
  FetchWholeTopicSnapshotResponse
} from '@shared/chatDb'

import type { Message, MessageBlock } from './newMessage'

/**
 * Pure types for edit-selection preparation.
 *
 * This module is the types-layer home of the prepared-selection contract so
 * `types/editMode.ts` (which the node typecheck project includes) can refer
 * to it without importing the runtime preparation implementation or any
 * renderer alias. It must stay free of imports beyond `@shared/*` and the
 * sibling `newMessage` types: no store, hook, or service modules.
 *
 * The runtime (capture/validate/prepare) lives in
 * `utils/editSelectionPreparation`, which re-exports these types so existing
 * `@renderer/utils/editSelectionPreparation` type imports keep working.
 */

/**
 * Structural twin of the hook layer's `MessageGroup` (`hooks/useMessageGroup`):
 * same askId/messages/startIndex shape, declared here so the types layer
 * never imports a hook module. Values produced by `getMessageGroups` are
 * assignable to this shape unchanged.
 */
export interface PreparedMessageGroup {
  askId: string
  messages: Message[]
  startIndex: number
}

/**
 * Structural twin of the whole-topic snapshot carried into preparation
 * (`utils/topicSnapshot`'s `WholeTopicSnapshot`, whose `blocksById` is a
 * `Map<string, MessageBlock>`). Declared here so the deps contract does not
 * import the snapshot loader module; the loader's return value is assignable
 * to this shape unchanged.
 */
export interface PreparedWholeTopicSnapshot {
  messages: Message[]
  blocks: MessageBlock[]
  blocksById: ReadonlyMap<string, MessageBlock>
  snapshot: FetchWholeTopicSnapshotResponse['snapshot']
}

export type PreparedEditSelectionStatus = 'pending' | 'unavailable' | 'read-only' | 'ready'

export type PreparedEditSelectionUnavailableReason =
  | 'empty-selection'
  | 'duplicate-selection'
  | 'unresolved-group'
  | 'route-mismatch'
  | 'stale'
  | 'invalid-response'
  | 'disjoint'
  | 'no-progress'
  | 'read-failed'

export type PreparedEditSelectionStaleReason =
  | 'topic-mismatch'
  | 'route-mismatch'
  | 'route-generation'
  | 'selection-mismatch'
  | 'resident-source-changed'

export interface PreparedEditSelectionFreshness {
  routeGeneration: number
  /** Exact `messageIdsByTopic[topicId]` array reference at capture (null when absent). */
  residentLoadedIds: readonly string[] | null
  /**
   * Entity object reference for every loaded id at capture. Ids whose entity
   * was missing at capture are recorded with an explicit `undefined` entry,
   * so the entity appearing later (same loaded-array reference) invalidates.
   */
  residentEntityRefs: Readonly<Record<string, Message | undefined>>
  /**
   * Block object references at capture for the blocks listed by messages of
   * this topic (`Message.blocks` ids resolved in the block entities), keyed
   * by block id. The prepared `blocks` content for resident rows is only as
   * fresh as these references (key set + refs).
   */
  residentBlockRefs: Readonly<Record<string, MessageBlock>>
  /** Exact `mutableMessageIdsByTopic[topicId]` array reference at capture (null when absent). */
  residentMutableIds: readonly string[] | null
  residentMutableRoute: string | null
  residentMutableRouteKnown: boolean
}

export type PreparedEditSelectionProvenance =
  | { kind: 'resident'; mutableRoute: string | null }
  | { kind: 'main-window'; anchorMessageIds: readonly string[] }
  | { kind: 'whole-topic-order+main-window'; anchorMessageIds: readonly string[] }

export type PreparedNeighborBoundary = 'known' | 'route-start' | 'route-end' | 'unknown'

export interface PreparedEditSelectionBase {
  topicId: string
  branchId: string | null
  /** Frozen copy of the requested selection, exact identity/order. */
  selectedGroupIds: readonly string[]
  freshness: PreparedEditSelectionFreshness
  provenance: PreparedEditSelectionProvenance | null
}

export interface ResolvedPreparedEditSelection extends PreparedEditSelectionBase {
  status: 'read-only' | 'ready'
  /** Selected groups in route order. */
  groups: PreparedMessageGroup[]
  /** Selected messages in route order. */
  messages: Message[]
  /** Selected message ids in route order. */
  selectedMessageIds: string[]
  /**
   * Indexes of the selected groups in the sequence that proved them:
   * authority route indexes for resident/snapshot paths; window-local
   * for a single-anchor main-window read (absolute route position is not
   * claimed from a bounded window).
   */
  selectedGroupIndexes: readonly number[]
  /** True when the selected groups form one consecutive run in the route. */
  isContiguous: boolean
  /** Caller-local blocks for selected + retained neighbor messages. Never published to Redux. */
  blocks: MessageBlock[]
  predecessorGroup: PreparedMessageGroup | null
  predecessorMessageId: string | null
  predecessorMutable: boolean
  predecessorBoundary: PreparedNeighborBoundary
  followingGroup: PreparedMessageGroup | null
  followingMessageId: string | null
  followingMutable: boolean
  followingBoundary: PreparedNeighborBoundary
  /** Main-published mutable ids ∩ (selected ∪ retained neighbors), route order. */
  mutableMessageIds: readonly string[]
}

export type PreparedEditSelection =
  | (PreparedEditSelectionBase & { status: 'pending' })
  | (PreparedEditSelectionBase & {
      status: 'unavailable'
      reason: PreparedEditSelectionUnavailableReason
    })
  | ResolvedPreparedEditSelection

export type PreparedEditSelectionValidation =
  | { status: 'ready'; prepared: ResolvedPreparedEditSelection }
  | { status: 'read-only'; reason: string; prepared: ResolvedPreparedEditSelection }
  | { status: 'pending'; reason: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'stale'; reason: PreparedEditSelectionStaleReason }

export interface PrepareEditSelectionDeps {
  /**
   * Returns the current renderer state. Typed as `unknown` so this types-only
   * contract stays out of the store graph; preparation treats the value
   * tolerantly as a RootState-shaped partial state (missing slices fail
   * closed) and never assumes more than the accessors check.
   */
  getState: () => unknown
  /**
   * Executes one bounded around-window read (production: FIFO `runTopicWindowRead` + `dbService.fetchMessagesWindow`).
   * Optional only for test compatibility: when supplied it is authoritative
   * and resident adjacency/capability are not used for continuity/permission;
   * when absent, preparation falls back to the resident path or fails closed.
   */
  readAroundWindow?: (request: FetchMessagesWindowRequest) => Promise<FetchMessagesWindowResponse>
  /** Caller-local whole-route snapshot (order/membership only; never a capability source). */
  loadWholeTopicSnapshot: (topicId: string, branchId: string | null) => Promise<PreparedWholeTopicSnapshot>
}

export interface PrepareEditSelectionInput {
  topicId: string
  branchId: string | null
  selectedGroupIds: readonly string[]
  /** Ensure the predecessor group (move-to-branch anchor) is Main-proven. Default true. */
  includePredecessor?: boolean
  /** Ensure the following group is Main-proven (segment rules). Default true. */
  includeFollowing?: boolean
}
