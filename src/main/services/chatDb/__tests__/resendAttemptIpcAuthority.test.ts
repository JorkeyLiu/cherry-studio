/**
 * Cross-IPC resend-attempt authority regression.
 *
 * Drives the REAL ChatDb IPC handlers (mocked electron ipcMain only): every
 * invocation constructs a NEW ChatDbAggregateService via getAggregate over
 * the shared singleton sqlite connection — exactly the production topology.
 * Proves the TEMP authority is shared across those fresh instances:
 * an attempt minted by one IPC call (append ack / regenerate ack) authorizes
 * a later carrier write on a different IPC call/instance, and a second
 * regenerate over IPC supersedes the first for every later call. Also proves
 * the SUPERSEDED_ERROR failure passes the IPC result validator (a malformed
 * envelope would be replaced by ERR_STORAGE).
 */
import * as realFs from 'node:fs'
import * as realOs from 'node:os'
import * as realPath from 'node:path'

import Database from 'better-sqlite3'
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:os')
vi.unmock('node:path')
vi.unmock('node:crypto')
vi.mock('@main/config', () => ({ DATA_PATH: '/mock/data' }))

const { handlers, mockHandle, mockRemoveHandler } = vi.hoisted(() => {
  const h = new Map<string, (...args: any[]) => any>()
  return {
    handlers: h,
    mockHandle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      h.set(channel, handler)
    }),
    mockRemoveHandler: vi.fn((channel: string) => {
      h.delete(channel)
    })
  }
})

vi.mock('electron', () => ({
  ipcMain: {
    handle: mockHandle,
    removeHandler: mockRemoveHandler
  }
}))

// ChatDbService backed by the test's real drizzle/sqlite (set per-test).
const { holder, mockIsInitialised, mockGetDatabase, mockGetSqlite } = vi.hoisted(() => ({
  holder: { db: null as unknown, sqlite: null as unknown },
  mockIsInitialised: vi.fn(() => true),
  mockGetDatabase: vi.fn(() => holder.db),
  mockGetSqlite: vi.fn(() => holder.sqlite)
}))

vi.mock('../index', () => ({
  chatDbService: {
    isInitialised: mockIsInitialised,
    getDatabase: mockGetDatabase,
    getSqlite: mockGetSqlite
  }
}))

const { mockIpcCleanTopic } = vi.hoisted(() => ({
  mockIpcCleanTopic: vi.fn()
}))
vi.mock('../../SpanCacheService', () => ({
  spanCacheService: { cleanTopic: mockIpcCleanTopic }
}))

const { mockLoggerContext } = vi.hoisted(() => ({
  mockLoggerContext: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => mockLoggerContext
  }
}))

import { IpcChannel } from '@shared/IpcChannel'

import { registerChatDbIpc } from '../ipc'
import { runMigrations } from '../migration'
import * as schema from '../schema'

const MODEL_A = { id: 'model-a', provider: 'p', name: 'A', group: 'g' }
const TOPIC = 't-ipc-attempt'

function userMsg(id: string) {
  return {
    id,
    topicId: TOPIC,
    role: 'user',
    status: 'success',
    createdAt: new Date().toISOString(),
    blocks: []
  }
}
function asstMsg(id: string) {
  return {
    id,
    topicId: TOPIC,
    role: 'assistant',
    assistantId: 'as-1',
    askId: 'u1',
    status: 'success',
    createdAt: new Date().toISOString(),
    model: MODEL_A,
    modelId: 'model-a',
    blocks: []
  }
}
function blk(messageId: string, id: string) {
  return {
    id,
    messageId,
    type: 'main_text',
    content: `c-${id}`,
    status: 'success',
    createdAt: new Date().toISOString()
  }
}

describe('resend attempt authority across IPC instances', () => {
  let tmpDir: string
  let sqlite: Database.Database
  let disposer: (() => void) | undefined

  async function invoke(channel: string, request: unknown): Promise<any> {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`no handler registered for ${channel}`)
    return handler({}, request)
  }

  beforeEach(() => {
    tmpDir = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'chatdb-attempt-ipc-'))
    sqlite = new Database(realPath.join(tmpDir, 't.db'))
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('foreign_keys = ON')
    const db: BetterSQLite3Database<typeof schema> = drizzle(sqlite, { schema })
    runMigrations(db, sqlite)
    holder.db = db
    holder.sqlite = sqlite
    mockIsInitialised.mockReturnValue(true)
    mockIpcCleanTopic.mockReset().mockResolvedValue(undefined)
    handlers.clear()
    disposer = registerChatDbIpc()
  })

  afterEach(() => {
    try {
      disposer?.()
    } catch {}
    try {
      sqlite.close()
    } catch {}
    realFs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('append mint, regenerate issuance, carrier acceptance and supersession all cross fresh IPC instances', async () => {
    expect((await invoke(IpcChannel.ChatDb_EnsureTopic, { topicId: TOPIC, assistantId: 'as-1' })).ok).toBe(true)
    const userAck = await invoke(IpcChannel.ChatDb_AppendMessage, {
      topicId: TOPIC,
      message: userMsg('u1'),
      blocks: [blk('u1', 'bu1')]
    })
    expect(userAck.ok).toBe(true)
    expect('attempt' in userAck.value).toBe(false)

    const asstAck = await invoke(IpcChannel.ChatDb_AppendMessage, {
      topicId: TOPIC,
      message: asstMsg('a1'),
      blocks: [blk('a1', 'ba1')]
    })
    expect(asstAck.ok).toBe(true)
    // Main-minted initial attempt rides the existing ack across IPC.
    const initial = asstAck.value.attempt
    expect(initial.messageId).toBe('a1')
    expect(Number.isSafeInteger(initial.attemptRevision)).toBe(true)
    expect(initial.attemptRevision).toBeGreaterThanOrEqual(1)
    expect(typeof initial.attemptEpoch).toBe('string')
    expect(initial.attemptEpoch.length).toBeGreaterThan(0)

    // The initial attempt authorizes a carrier write on a NEW IPC instance.
    const carried = await invoke(IpcChannel.ChatDb_UpdateMessage, {
      topicId: TOPIC,
      messageId: 'a1',
      updates: { content: 'via-ipc-initial' },
      resendAttemptId: initial.attemptId
    })
    expect(carried.ok).toBe(true)

    // First regenerate over IPC issues the next generation.
    const regen1 = await invoke(IpcChannel.ChatDb_RegenerateAssistantMessage, {
      topicId: TOPIC,
      assistantMessageId: 'a1',
      assistantId: 'as-1',
      currentModel: MODEL_A
    })
    expect(regen1.ok).toBe(true)
    const att1 = regen1.value.attempts[0]
    expect(att1.attemptRevision).toBeGreaterThan(initial.attemptRevision)
    expect(att1.attemptEpoch).toBe(initial.attemptEpoch)

    // Second regenerate supersedes the first, across instances.
    const regen2 = await invoke(IpcChannel.ChatDb_RegenerateAssistantMessage, {
      topicId: TOPIC,
      assistantMessageId: 'a1',
      assistantId: 'as-1',
      currentModel: MODEL_A
    })
    expect(regen2.ok).toBe(true)
    const att2 = regen2.value.attempts[0]
    expect(att2.attemptRevision).toBeGreaterThan(att1.attemptRevision)
    expect(att2.attemptEpoch).toBe(att1.attemptEpoch)

    const staleWrite = await invoke(IpcChannel.ChatDb_UpdateMessage, {
      topicId: TOPIC,
      messageId: 'a1',
      updates: { content: 'stale-ipc' },
      resendAttemptId: att1.attemptId
    })
    expect(staleWrite.ok).toBe(false)
    expect(staleWrite.error.code).toBe('SUPERSEDED_ERROR')
    expect(staleWrite.error.retryable).toBe(false)
    expect(staleWrite.error.details).toEqual({ reason: 'superseded', resendAttemptId: att1.attemptId })

    const freshWrite = await invoke(IpcChannel.ChatDb_UpdateMessage, {
      topicId: TOPIC,
      messageId: 'a1',
      updates: { content: 'fresh-ipc' },
      resendAttemptId: att2.attemptId
    })
    expect(freshWrite.ok).toBe(true)

    // Unknown carrier and ordinary no-carrier writes behave over IPC too.
    const unknownWrite = await invoke(IpcChannel.ChatDb_UpdateMessage, {
      topicId: TOPIC,
      messageId: 'u1',
      updates: { content: 'x' },
      resendAttemptId: 'never-issued-on-ipc'
    })
    expect(unknownWrite.ok).toBe(false)
    expect(unknownWrite.error.code).toBe('SUPERSEDED_ERROR')
    expect(unknownWrite.error.details?.reason).toBe('unknown-attempt')

    const ordinary = await invoke(IpcChannel.ChatDb_UpdateMessage, {
      topicId: TOPIC,
      messageId: 'a1',
      updates: { content: 'ordinary-edit' }
    })
    expect(ordinary.ok).toBe(true)
  })

  it('duplicate reset target IDs fail over IPC with zero DB, authority, or counter changes', async () => {
    expect((await invoke(IpcChannel.ChatDb_EnsureTopic, { topicId: TOPIC, assistantId: 'as-1' })).ok).toBe(true)
    expect(
      (
        await invoke(IpcChannel.ChatDb_AppendMessage, {
          topicId: TOPIC,
          message: userMsg('u1'),
          blocks: [blk('u1', 'bu1')]
        })
      ).ok
    ).toBe(true)
    expect(
      (
        await invoke(IpcChannel.ChatDb_AppendMessage, {
          topicId: TOPIC,
          message: asstMsg('a1'),
          blocks: [blk('a1', 'ba1')]
        })
      ).ok
    ).toBe(true)

    // Establish current authority for a1 over IPC.
    const regen = await invoke(IpcChannel.ChatDb_RegenerateAssistantMessage, {
      topicId: TOPIC,
      assistantMessageId: 'a1',
      assistantId: 'as-1',
      currentModel: MODEL_A
    })
    expect(regen.ok).toBe(true)
    const current = regen.value.attempts[0]
    // Restore the block regenerate removed, with an ordinary write.
    expect(
      (
        await invoke(IpcChannel.ChatDb_UpdateBlocks, {
          blocks: [blk('a1', 'ba1')]
        })
      ).ok
    ).toBe(true)

    const before = await invoke(IpcChannel.ChatDb_FetchMessages, { topicId: TOPIC })
    expect(before.ok).toBe(true)

    // Duplicate target IDs in one reset request: fail closed over real IPC.
    const dup = await invoke(IpcChannel.ChatDb_ResetMessagesForResend, {
      topicId: TOPIC,
      messages: [
        { message: { id: 'a1', status: 'pending', blocks: [] }, blocks: [] },
        { message: { id: 'a1', status: 'pending', blocks: [] }, blocks: [] }
      ],
      blockIdsToDelete: []
    })
    expect(dup.ok).toBe(false)

    // Zero DB change: fetched projection is byte-identical in the facts we read.
    const after = await invoke(IpcChannel.ChatDb_FetchMessages, { topicId: TOPIC })
    expect(after.ok).toBe(true)
    expect(after.value.messages).toEqual(before.value.messages)
    expect(after.value.blocks).toEqual(before.value.blocks)

    // Authority unchanged: the previous carrier still writes.
    const carried = await invoke(IpcChannel.ChatDb_UpdateMessage, {
      topicId: TOPIC,
      messageId: 'a1',
      updates: { content: 'still-current-after-dup' },
      resendAttemptId: current.attemptId
    })
    expect(carried.ok).toBe(true)

    // Counter unchanged: the next issued revision is exactly current+1
    // (a committed-then-rejected duplicate mint would have consumed >=2).
    const next = await invoke(IpcChannel.ChatDb_RegenerateAssistantMessage, {
      topicId: TOPIC,
      assistantMessageId: 'a1',
      assistantId: 'as-1',
      currentModel: MODEL_A
    })
    expect(next.ok).toBe(true)
    expect(next.value.attempts[0].attemptRevision).toBe(current.attemptRevision + 1)
    expect(next.value.attempts[0].attemptEpoch).toBe(current.attemptEpoch)
  })

  it('authority state is TEMP-only: nothing lands in the permanent schema (backup-visible surface)', async () => {
    expect((await invoke(IpcChannel.ChatDb_EnsureTopic, { topicId: TOPIC, assistantId: 'as-1' })).ok).toBe(true)
    expect(
      (
        await invoke(IpcChannel.ChatDb_AppendMessage, {
          topicId: TOPIC,
          message: userMsg('u1'),
          blocks: []
        })
      ).ok
    ).toBe(true)
    expect(
      (
        await invoke(IpcChannel.ChatDb_AppendMessage, {
          topicId: TOPIC,
          message: asstMsg('a1'),
          blocks: [blk('a1', 'ba1')]
        })
      ).ok
    ).toBe(true)
    const regen = await invoke(IpcChannel.ChatDb_RegenerateAssistantMessage, {
      topicId: TOPIC,
      assistantMessageId: 'a1',
      assistantId: 'as-1',
      currentModel: MODEL_A
    })
    expect(regen.ok).toBe(true)

    const mainObjects = sqlite
      .prepare(`SELECT name FROM main.sqlite_master WHERE name LIKE '%resend_attempt%'`)
      .all() as Array<{ name: string }>
    expect(mainObjects).toEqual([])
    const tempObjects = sqlite
      .prepare(
        `SELECT name FROM sqlite_temp_master WHERE type IN ('table', 'trigger') AND name LIKE '%resend_attempt%' ORDER BY name`
      )
      .all() as Array<{ name: string }>
    expect(tempObjects.map((r) => r.name)).toEqual([
      'temp_chat_resend_attempt_authority',
      'temp_chat_resend_attempt_cleanup',
      'temp_chat_resend_attempt_counter'
    ])
  })
})
