import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

// ---------------------------------------------------------------------------
// migration_state — tracks which migrations have been applied
// ---------------------------------------------------------------------------
export const migrationState = sqliteTable('migration_state', {
  key: text('key').primaryKey(),
  value: text('value'),
  updatedAt: text('updated_at')
})

// ---------------------------------------------------------------------------
// topics
// ---------------------------------------------------------------------------
export const topics = sqliteTable(
  'topics',
  {
    id: text('id').primaryKey(),
    assistantId: text('assistant_id'),
    name: text('name'),
    createdAt: text('created_at'),
    updatedAt: text('updated_at'),
    deletedAt: text('deleted_at'),
    extra: text('extra')
  },
  (table) => [index('topics_deleted_at_idx').on(table.deletedAt)]
)

// ---------------------------------------------------------------------------
// messages
// ---------------------------------------------------------------------------
export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    topicId: text('topic_id')
      .notNull()
      .references(() => topics.id, { onDelete: 'cascade' }),
    // Nullable owner branch: NULL = main route, non-NULL = created by that
    // branch (topic-internal node). CASCADE so branch subtree deletes remove
    // only owned suffix rows; shared prefixes survive. See migration 016.
    branchId: text('branch_id').references(() => topicBranches.id, { onDelete: 'cascade' }),
    role: text('role'),
    content: text('content'),
    status: text('status'),
    askId: text('ask_id'),
    model: text('model'),
    modelId: text('model_id'),
    assistantId: text('assistant_id'),
    createdAt: text('created_at'),
    updatedAt: text('updated_at'),
    sortOrder: integer('sort_order').notNull().default(0),
    extra: text('extra')
  },
  (table) => [
    index('messages_topic_id_sort_order_idx').on(table.topicId, table.sortOrder),
    index('messages_assistant_id_idx').on(table.assistantId),
    index('messages_branch_id_idx').on(table.branchId),
    index('messages_topic_id_branch_id_sort_order_idx').on(table.topicId, table.branchId, table.sortOrder)
  ]
)

// ---------------------------------------------------------------------------
// message_blocks
// ---------------------------------------------------------------------------
export const messageBlocks = sqliteTable(
  'message_blocks',
  {
    id: text('id').primaryKey(),
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    type: text('type'),
    content: text('content'),
    status: text('status'),
    createdAt: text('created_at'),
    updatedAt: text('updated_at'),
    sortOrder: integer('sort_order').notNull().default(0),
    extra: text('extra')
  },
  (table) => [index('message_blocks_message_id_sort_order_idx').on(table.messageId, table.sortOrder)]
)

// ---------------------------------------------------------------------------
// topic_segments
// ---------------------------------------------------------------------------
export const topicSegments = sqliteTable(
  'topic_segments',
  {
    id: text('id').primaryKey(),
    topicId: text('topic_id')
      .notNull()
      .references(() => topics.id, { onDelete: 'cascade' }),
    name: text('name'),
    createdAt: text('created_at'),
    updatedAt: text('updated_at'),
    sortOrder: integer('sort_order').notNull().default(0),
    /**
     * Stable group head identity (migration 020). Nullable so an upgraded
     * database never needs a table rebuild: a null head is repaired
     * deterministically to the group's first member on read/write.
     */
    headerMessageId: text('header_message_id'),
    extra: text('extra')
  },
  (table) => [index('topic_segments_topic_id_sort_order_idx').on(table.topicId, table.sortOrder)]
)

// ---------------------------------------------------------------------------
// topic_segment_messages  (composite PK)
// ---------------------------------------------------------------------------
export const topicSegmentMessages = sqliteTable(
  'topic_segment_messages',
  {
    segmentId: text('segment_id')
      .notNull()
      .references(() => topicSegments.id, { onDelete: 'cascade' }),
    messageId: text('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').notNull().default(0)
  },
  (table) => [
    primaryKey({ columns: [table.segmentId, table.messageId] }),
    index('topic_segment_messages_segment_id_sort_order_idx').on(table.segmentId, table.sortOrder),
    index('topic_segment_messages_message_id_idx').on(table.messageId),
    // Migration 021 single-membership invariant: a message belongs to at most
    // one group. The legacy lookup index above is kept; this unique index
    // enforces the constraint.
    uniqueIndex('topic_segment_messages_message_id_uniq').on(table.messageId)
  ]
)

// ---------------------------------------------------------------------------
// file_references
// ---------------------------------------------------------------------------
export const fileReferences = sqliteTable(
  'file_references',
  {
    id: text('id').primaryKey(),
    blockId: text('block_id')
      .notNull()
      .references(() => messageBlocks.id, { onDelete: 'cascade' }),
    fileId: text('file_id').notNull(),
    fileName: text('file_name'),
    filePath: text('file_path'),
    fileType: text('file_type'),
    count: integer('count'),
    extra: text('extra')
  },
  (table) => [
    index('file_references_block_id_idx').on(table.blockId),
    index('file_references_file_id_idx').on(table.fileId),
    uniqueIndex('file_references_block_id_file_id_uniq').on(table.blockId, table.fileId)
  ]
)

// ---------------------------------------------------------------------------
// topic-internal branch nodes — additive, isolated (016)
//
// One row per internal branch node inside a single logical topic:
// - `id` is the stable branch identity (`branchId = null` = main route; no
//   fake root row is ever created).
// - `topicId` is the owning logical topic (CASCADE: topic delete covers all
//   branches/messages by topic).
// - `parentBranchId` is NULL for level-1 branches (parent route = main
//   route), otherwise the parent branch node (self-CASCADE: deleting a
//   branch deletes its descendant subtree rows; owned messages follow via
//   messages.branch_id CASCADE).
// - `anchorMessageId` is the fork point inside the parent effective route
//   (branch-from-inherited allowed), so no FK to messages — validated in
//   code against the effective route.
// - `name` is the branch display name (Topic.name stays the logical name).
//
// Branches never appear in sidebar/trash/pin/move/search/restore: those
// operate on topics only. Branch rows are local-only to that topic.
// See migration 016.
// ---------------------------------------------------------------------------
export const topicBranches = sqliteTable(
  'topic_branches',
  {
    id: text('id').primaryKey(),
    topicId: text('topic_id')
      .notNull()
      .references(() => topics.id, { onDelete: 'cascade' }),
    parentBranchId: text('parent_branch_id').references(() => topicBranches.id, { onDelete: 'cascade' }),
    anchorMessageId: text('anchor_message_id').notNull(),
    name: text('name'),
    createdAt: text('created_at'),
    updatedAt: text('updated_at'),
    extra: text('extra')
  },
  (table) => [
    index('topic_branches_topic_id_idx').on(table.topicId),
    index('topic_branches_parent_branch_id_idx').on(table.parentBranchId),
    index('topic_branches_anchor_message_id_idx').on(table.anchorMessageId)
  ]
)

// ---------------------------------------------------------------------------
// topic_references — cross-topic history reference (migration 018)
//
// One row per reference target topic. The target topic's effective route
// begins with a LIVE stable-ID prefix of the source topic's effective route
// through `anchor_message_id`. The prefix is read-only and never copied
// (canonical source IDs/topicId preserved); the target owns its own suffix.
// - `target_topic_id` is the target and the PK: one relation per target.
//   CASCADE on target delete (target-owned cleanup is allowed).
// - `source_topic_id` is a plain TEXT column — deliberately NOT a foreign
//   key and NOT CASCADE: deleting the source must never delete the target or
//   its relation (the relation degrades to status 'missing').
// - `source_branch_id` is null for the source main route, otherwise the
//   source topic's branch route.
// - `anchor_message_id` is the precise endpoint stable ID in the source route.
// Local-only: never an outbox/frame source; never on the wire.
// ---------------------------------------------------------------------------
export const topicReferences = sqliteTable(
  'topic_references',
  {
    targetTopicId: text('target_topic_id')
      .primaryKey()
      .references(() => topics.id, { onDelete: 'cascade' }),
    sourceTopicId: text('source_topic_id').notNull(),
    sourceBranchId: text('source_branch_id'),
    anchorMessageId: text('anchor_message_id').notNull(),
    createdAt: text('created_at'),
    updatedAt: text('updated_at'),
    extra: text('extra')
  },
  (table) => [index('topic_references_source_topic_id_idx').on(table.sourceTopicId)]
)
