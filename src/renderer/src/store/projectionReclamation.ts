/**
 * projectionReclamation — renderer-local, store-free reclamation rule.
 *
 * One rule, one implementation, shared by every renderer entry point that
 * reclaims message entities and message blocks after a projection commit
 * (retention eviction — single or batched —, route rebase, window merge, tree
 * clipboard projection, and hard-deletion purge).
 *
 * The rule (nothing else decides what may be reclaimed):
 *
 *   A message entity may leave the projection only when no topic of the
 *   committed (`next`) projection still lists its ID.
 *
 *   A block may leave the block cache only when it belongs to a reclaimed
 *   message — `block ∈ message.blocks` or `block.messageId ∈ reclaimed message
 *   IDs` — and no surviving message references it the same two ways.
 *
 * Two facts the rule is built on, both real in this projection:
 *
 * - `block.messageId` is the COMPLETE reverse ownership fact; `message.blocks`
 *   may be partial (a projection can hold a message row without the full block
 *   list), so ownership must be resolved in both directions.
 * - Block cache is wider than the message projection: a block's presence never
 *   proves its message is complete, and stable message IDs are legitimately
 *   listed by several loaded topics (a reference target reuses the source
 *   topic's stable IDs). Any reference from a surviving loaded topic — forward
 *   or reverse — protects the block.
 *
 * Cost model (kept deliberate and measurable, never promised as wall-clock):
 * - surviving loaded message IDs: one pass over the committed ID table, once
 *   per operation;
 * - candidate IDs: only the removed topics / removed IDs, never the whole table;
 * - block cache: at most one pass over the pre-commit table and one pass over
 *   the post-commit table, regardless of how many topics are reclaimed;
 * - all membership tests use Sets; no `ids × removed` array scans.
 *
 * Everything here is pure: no store access, no dispatch, no Redux types.
 */

/** Message side of a projection snapshot (id table + entities with `blocks`). */
export interface MessageProjectionSnapshot {
  messageIdsByTopic: Record<string, readonly string[] | undefined> | undefined
  messageEntities: Record<string, { blocks?: readonly string[] | null } | undefined> | undefined
}

/** Block side of a projection snapshot (entity adapter table keyed by block ID). */
export interface BlockProjectionSnapshot {
  blockEntities: Record<string, { messageId?: string } | undefined> | undefined
}

export interface BlockProjection {
  entities: Record<string, unknown>
  ids: readonly string[]
}

export interface ReclamationScanStats {
  /** Message-ID entries visited while collecting surviving IDs. */
  idEntriesScanned: number
  /** Surviving loaded message IDs derived for this operation. */
  survivingMessageIds: number
  /** Entries visited in the pre-commit block table (candidate side). */
  prevBlockEntitiesScanned: number
  /** Entries visited in the post-commit block table (surviving side). */
  nextBlockEntitiesScanned: number
}

export interface ReclamationInput {
  /** Pre-commit snapshot: the candidate side (everything this commit releases). */
  prev: MessageProjectionSnapshot & BlockProjectionSnapshot
  /** Post-commit snapshot: the surviving side. */
  next: MessageProjectionSnapshot & BlockProjectionSnapshot
  /** Topics whose whole listing leaves the projection (retention / hard deletion). */
  removedTopicIds?: readonly string[]
  /** Per-topic message IDs that leave the projection while the topic stays loaded (rebase / window merges / clipboard). */
  removedMessageIdsByTopic?: Record<string, readonly string[] | undefined>
}

export interface ReclamationPlan {
  /** Message IDs no topic lists any more (informational for root; slices remove their own rows). */
  exclusiveMessageIds: string[]
  /** Block IDs safe to drop from the block cache. */
  exclusiveBlockIds: string[]
  /** The same block IDs attributed to the reclaimed topic that owns them (one owner per block). */
  exclusiveBlockIdsByTopic: Record<string, string[]>
  stats: ReclamationScanStats
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Surviving loaded message IDs: every topic of the given ID table except the
 * excluded ones. Exactly one pass over the table.
 */
export function collectSurvivingLoadedMessageIds(
  messageIdsByTopic: Record<string, readonly string[] | undefined> | undefined,
  excludedTopicIds?: readonly string[] | null,
  stats?: ReclamationScanStats
): Set<string> {
  const excluded = excludedTopicIds && excludedTopicIds.length > 0 ? new Set(excludedTopicIds) : null
  const surviving = new Set<string>()
  if (!messageIdsByTopic) return surviving
  for (const topicId of Object.keys(messageIdsByTopic)) {
    if (excluded?.has(topicId)) continue
    const ids = messageIdsByTopic[topicId]
    if (!Array.isArray(ids)) continue
    for (const id of ids) {
      if (!isNonEmptyString(id)) continue
      surviving.add(id)
      if (stats) stats.idEntriesScanned += 1
    }
  }
  return surviving
}

/** IDs of `messageIds` that no surviving topic lists — the only reclaimable message rows. */
export function selectExclusiveMessageIds(
  messageIds: readonly string[] | undefined,
  survivingMessageIds: ReadonlySet<string>
): string[] {
  if (!Array.isArray(messageIds) || messageIds.length === 0) return []
  const exclusive: string[] = []
  for (const id of messageIds) {
    if (isNonEmptyString(id) && !survivingMessageIds.has(id)) exclusive.push(id)
  }
  return exclusive
}

/**
 * Derive the whole reclamation plan for one commit: exclusive message IDs,
 * exclusive block IDs (attributed per reclaimed topic), and the scan counts
 * that make the cost model checkable.
 */
export function deriveReclamationPlan(input: ReclamationInput): ReclamationPlan {
  const stats: ReclamationScanStats = {
    idEntriesScanned: 0,
    survivingMessageIds: 0,
    prevBlockEntitiesScanned: 0,
    nextBlockEntitiesScanned: 0
  }

  const removedTopicIds = [...new Set((input.removedTopicIds ?? []).filter(isNonEmptyString))]

  // 1) Surviving loaded message IDs — one pass over the committed ID table.
  const survivingMessageIds = collectSurvivingLoadedMessageIds(input.next.messageIdsByTopic, removedTopicIds, stats)
  stats.survivingMessageIds = survivingMessageIds.size

  // 2) Candidate messages — only the removed portion, never the whole table.
  const candidateByTopic = new Map<string, Set<string>>()
  const addCandidate = (topicId: string, id: string): void => {
    if (!isNonEmptyString(id)) return
    let ids = candidateByTopic.get(topicId)
    if (!ids) {
      ids = new Set()
      candidateByTopic.set(topicId, ids)
    }
    ids.add(id)
  }
  for (const topicId of removedTopicIds) {
    const ids = input.prev.messageIdsByTopic?.[topicId]
    if (!Array.isArray(ids)) continue
    for (const id of ids) addCandidate(topicId, id)
  }
  for (const [topicId, ids] of Object.entries(input.removedMessageIdsByTopic ?? {})) {
    if (!Array.isArray(ids)) continue
    for (const id of ids) addCandidate(topicId, id)
  }

  const candidateMessageIds = new Set<string>()
  const ownerByMessageId = new Map<string, string>()
  for (const [topicId, ids] of candidateByTopic) {
    for (const id of ids) {
      candidateMessageIds.add(id)
      if (!ownerByMessageId.has(id)) ownerByMessageId.set(id, topicId)
    }
  }

  const exclusiveMessageIds = selectExclusiveMessageIds([...candidateMessageIds], survivingMessageIds)
  const exclusiveMessageIdSet = new Set(exclusiveMessageIds)

  // 3) Candidate blocks — ownership closed in both directions, IDs only.
  const candidateBlockIds = new Set<string>()
  const ownerByBlockId = new Map<string, string>()
  const claimCandidateBlock = (blockId: unknown, ownerTopicId: string | undefined): void => {
    if (!isNonEmptyString(blockId)) return
    candidateBlockIds.add(blockId)
    if (ownerTopicId && !ownerByBlockId.has(blockId)) ownerByBlockId.set(blockId, ownerTopicId)
  }

  // 3a) Candidate-owned blocks: a reclaimed message's own block list (may be partial).
  for (const messageId of exclusiveMessageIds) {
    const blocks = input.prev.messageEntities?.[messageId]?.blocks
    if (!Array.isArray(blocks)) continue
    const owner = ownerByMessageId.get(messageId)
    for (const blockId of blocks) claimCandidateBlock(blockId, owner)
  }

  // Reverse ownership: one pass over the pre-commit block table.
  const prevBlockEntities = input.prev.blockEntities ?? {}
  for (const blockId of Object.keys(prevBlockEntities)) {
    stats.prevBlockEntitiesScanned += 1
    const messageId = prevBlockEntities[blockId]?.messageId
    if (!isNonEmptyString(messageId) || !exclusiveMessageIdSet.has(messageId)) continue
    claimCandidateBlock(blockId, ownerByMessageId.get(messageId))
  }

  // 4) Surviving references — both directions, from the committed snapshot.
  const protectedBlockIds = new Set<string>()
  for (const messageId of survivingMessageIds) {
    const blocks = input.next.messageEntities?.[messageId]?.blocks ?? input.prev.messageEntities?.[messageId]?.blocks
    if (!Array.isArray(blocks)) continue
    for (const blockId of blocks) {
      if (isNonEmptyString(blockId)) protectedBlockIds.add(blockId)
    }
  }

  // Reverse ownership: one pass over the post-commit block table.
  const nextBlockEntities = input.next.blockEntities ?? {}
  for (const blockId of Object.keys(nextBlockEntities)) {
    stats.nextBlockEntitiesScanned += 1
    const messageId = nextBlockEntities[blockId]?.messageId
    if (!isNonEmptyString(messageId) || !survivingMessageIds.has(messageId)) continue
    protectedBlockIds.add(blockId)
  }

  // 5) Exclusive blocks — attributed to the reclaimed topic that owns them.
  const exclusiveBlockIds: string[] = []
  const exclusiveBlockIdsByTopic: Record<string, string[]> = {}
  for (const blockId of candidateBlockIds) {
    if (protectedBlockIds.has(blockId)) continue
    exclusiveBlockIds.push(blockId)
    const owner = ownerByBlockId.get(blockId)
    if (owner) {
      const list = exclusiveBlockIdsByTopic[owner] ?? (exclusiveBlockIdsByTopic[owner] = [])
      list.push(blockId)
    }
  }

  return { exclusiveMessageIds, exclusiveBlockIds, exclusiveBlockIdsByTopic, stats }
}

/**
 * Apply an exclusive-block plan to a block projection. Returns `null` when
 * nothing changes (identity preserved for unchanged projections).
 */
export function pruneBlockProjection(
  blockProjection: BlockProjection | undefined,
  exclusiveBlockIds: readonly string[]
): BlockProjection | null {
  if (!blockProjection || exclusiveBlockIds.length === 0) return null
  const drop = new Set(exclusiveBlockIds)
  let removed = 0
  const entities: Record<string, unknown> = { ...blockProjection.entities }
  for (const blockId of drop) {
    if (Object.prototype.hasOwnProperty.call(entities, blockId)) {
      delete entities[blockId]
      removed += 1
    }
  }
  if (removed === 0) return null
  const ids = (blockProjection.ids ?? []).filter((blockId) => !drop.has(blockId))
  return { entities, ids }
}
