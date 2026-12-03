/**
 * Authoritative topic deletion invalidation — bounded integrated E2E evidence.
 *
 * This spec covers the single-window hard-delete and empty-trash projection
 * invalidation paths, plus the UI soft-delete active-topic selection rule:
 * after the active ordinary topic is deleted, the first remaining ordinary
 * topic (never a pinned one) becomes active and its content is displayed, and
 * deleting a non-active topic keeps the current selection.
 *
 * It intentionally does not cover window or context-closure eviction
 * granularity, stale in-flight timing races, or multi-window behavior.
 */

import type { Page } from '@playwright/test'

import { expect, getChatDbPath, queryChatDbViaElectron, test } from '../../fixtures/electron.fixture'

const MESSAGE_COUNT = 2

type SeededTopic = {
  topicId: string
  messageIds: string[]
  blockIds: string[]
}

type MessageBlockEntry = {
  message: Record<string, unknown>
  blocks: Array<Record<string, unknown>>
}

function queryRows(dbPath: string, sql: string): any[] {
  const result = queryChatDbViaElectron(dbPath, sql)
  if (result.ok === false) throw new Error(`SQLite query failed: ${result.code}`)
  return result.rows as any[]
}

function escapeSql(value: string): string {
  return value.replace(/'/g, "''")
}

async function prepareAssistant(page: Page): Promise<string> {
  await page.evaluate(() => {
    ;(window as any).store.dispatch({ type: 'newMessages/setDisplayCount', payload: 20 })
  })

  const assistantId = await page.evaluate(
    () => (window as any).store.getState().assistants?.assistants?.[0]?.id ?? null
  )
  expect(assistantId, 'live assistant id must exist').toBeTruthy()
  return assistantId as string
}

async function seedTopic(
  page: Page,
  assistantId: string,
  topicId: string,
  options: { pinned?: boolean } = {}
): Promise<SeededTopic> {
  const name = `Deletion E2E ${topicId}`
  const messageIds = Array.from({ length: MESSAGE_COUNT }, (_, index) => `${topicId}-message-${index}`)
  const blockIds = messageIds.map((messageId) => `${messageId}-block`)
  const entries: MessageBlockEntry[] = messageIds.map((messageId, index) => {
    const blockId = blockIds[index]
    const role = index === 0 ? 'user' : 'assistant'
    const message: Record<string, unknown> = {
      id: messageId,
      topicId,
      role,
      assistantId,
      createdAt: `2026-01-01T00:00:0${index}.000Z`,
      updatedAt: `2026-01-01T00:00:0${index}.000Z`,
      status: 'success',
      blocks: [blockId],
      sortOrder: index
    }
    if (role === 'assistant') {
      message.model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model' }
      message.modelId = 'mock-model'
      message.askId = `${topicId}-ask`
    }

    return {
      message,
      blocks: [
        {
          id: blockId,
          messageId,
          type: 'main_text',
          content: `deletion-content-${index}`,
          status: 'success',
          createdAt: `2026-01-01T00:00:0${index}.000Z`,
          updatedAt: `2026-01-01T00:00:0${index}.000Z`
        }
      ]
    }
  })

  const added = await page.evaluate(
    ({ assistantId, topicId, name, pinned }) => {
      try {
        ;(window as any).store.dispatch({
          type: 'assistants/addTopic',
          payload: {
            assistantId,
            topic: {
              id: topicId,
              assistantId,
              name,
              ...(pinned ? { pinned: true } : {}),
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z'
            }
          }
        })
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
    { assistantId, topicId, name, pinned: options.pinned === true }
  )
  expect(added.ok, `addTopic failed: ${(added as any).error}`).toBe(true)

  const persisted = await page.evaluate(
    async ({ assistantId, topicId, name, entries }) => {
      try {
        const chatDb = (window as any).api?.chatDb
        if (!chatDb) return { ok: false, error: 'chatDb unavailable' }
        const ensured = await chatDb.ensureTopic({ topicId, assistantId, name })
        if (!ensured?.ok) return { ok: false, error: `ensureTopic failed: ${JSON.stringify(ensured)}` }
        const pasted = await chatDb.pasteMessagesToTopic({ topicId, entries })
        if (!pasted?.ok) return { ok: false, error: `pasteMessagesToTopic failed: ${JSON.stringify(pasted)}` }
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
    { assistantId, topicId, name, entries }
  )
  expect(persisted.ok, `topic persistence failed: ${(persisted as any).error}`).toBe(true)

  return { topicId, messageIds, blockIds }
}

async function activateTopic(page: Page, topicId: string): Promise<void> {
  const topicItem = page.locator(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
  await topicItem.waitFor({ state: 'attached', timeout: 15000 })
  await topicItem.scrollIntoViewIfNeeded()
  await topicItem.waitFor({ state: 'visible', timeout: 15000 })
  await topicItem.click()

  await page.waitForFunction(
    ({ topicId, expected }) => {
      const state = (window as any).store.getState()
      const ids = state.messages?.messageIdsByTopic?.[topicId]
      return Array.isArray(ids) && ids.length === expected && state.messages?.loadingByTopic?.[topicId] !== true
    },
    { topicId, expected: MESSAGE_COUNT },
    { timeout: 30000 }
  )
  await page.waitForFunction(
    (expected) => document.querySelectorAll('#messages .message[data-message-id]').length === expected,
    MESSAGE_COUNT,
    { timeout: 30000 }
  )
}

async function readProjection(page: Page, topic: SeededTopic) {
  return page.evaluate((topicId) => {
    const state = (window as any).store.getState()
    const messageIds: string[] = state.messages?.messageIdsByTopic?.[topicId] ?? []
    const messageEntities = messageIds.map((id) => state.messages?.entities?.[id] ?? null)
    const blockIds = messageEntities.flatMap((message: any) => message?.blocks ?? [])
    const domMessageIds = Array.from(document.querySelectorAll('#messages .message[data-message-id]')).map(
      (element) => (element as HTMLElement).dataset.messageId ?? ''
    )
    return {
      messageIds,
      messageEntities,
      blockIds,
      blockEntities: blockIds.map((id) => state.messageBlocks?.entities?.[id] ?? null),
      domMessageIds
    }
  }, topic.topicId)
}

async function assertProjectionPresent(page: Page, topic: SeededTopic): Promise<void> {
  const projection = await readProjection(page, topic)
  expect(projection.messageIds).toEqual(topic.messageIds)
  expect(projection.messageEntities.every(Boolean)).toBe(true)
  expect(projection.blockIds).toEqual(topic.blockIds)
  expect(projection.blockEntities.every(Boolean)).toBe(true)
  // Normal document flow (`flex-direction: column`): the flow builder reverses
  // once, so DOM order is oldest-first, identical to the projection order.
  expect(projection.domMessageIds).toEqual(topic.messageIds)
}

async function assertProjectionInvalidated(page: Page, topic: SeededTopic): Promise<void> {
  await page.waitForFunction(
    ({ topicId, messageIds, blockIds }) => {
      const state = (window as any).store.getState()
      const projectedIds: string[] = state.messages?.messageIdsByTopic?.[topicId] ?? []
      const messageEntities = state.messages?.entities ?? {}
      const blockEntities = state.messageBlocks?.entities ?? {}
      return (
        projectedIds.length === 0 &&
        messageIds.every((id) => !messageEntities[id]) &&
        blockIds.every((id) => !blockEntities[id])
      )
    },
    { topicId: topic.topicId, messageIds: topic.messageIds, blockIds: topic.blockIds },
    { timeout: 15000 }
  )

  const projection = await readProjection(page, topic)
  expect(projection.messageIds).toEqual([])
  expect(projection.messageEntities).toEqual([])
  expect(projection.blockIds).toEqual([])
  expect(projection.blockEntities).toEqual([])
  expect(projection.domMessageIds).not.toEqual(expect.arrayContaining(topic.messageIds))
}

async function assertSqliteCascadeAbsent(topic: SeededTopic): Promise<void> {
  const chatDbPath = getChatDbPath()
  expect(chatDbPath).not.toBeNull()
  const topicId = escapeSql(topic.topicId)
  const messageIds = topic.messageIds.map((id) => `'${escapeSql(id)}'`).join(',')
  const blockIds = topic.blockIds.map((id) => `'${escapeSql(id)}'`).join(',')

  expect(queryRows(chatDbPath!, `SELECT id FROM topics WHERE id = '${topicId}'`)).toEqual([])
  expect(queryRows(chatDbPath!, `SELECT id FROM messages WHERE id IN (${messageIds})`)).toEqual([])
  expect(queryRows(chatDbPath!, `SELECT id FROM message_blocks WHERE id IN (${blockIds})`)).toEqual([])
}

async function assertTopicMissing(page: Page, topicId: string): Promise<void> {
  const result = await page.evaluate(async (id) => {
    const chatDb = (window as any).api.chatDb
    const exists = await chatDb.topicExists({ topicId: id })
    const windowResult = await chatDb.fetchMessagesWindow({ kind: 'latest', topicId: id, limit: 20 })
    return { exists, windowResult }
  }, topicId)

  expect(result.exists).toMatchObject({ ok: true, value: false })
  expect(result.windowResult).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
}

test.describe('authoritative topic deletion invalidation — bounded single-window evidence', () => {
  test.setTimeout(180000)

  test('hard-deletes the active topic and invalidates its authoritative projection', async ({ mainWindow }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'INTEGRATED E2E: standard fixture, Redux topic seed, typed Main ChatDb persistence/deletion, real topic activation, authoritative deletedTopicIds, renderer projection/DOM invalidation, missing-topic reads, and live SQLite cascade absence.'
    })

    const page = mainWindow
    const assistantId = await prepareAssistant(page)
    const survivor = await seedTopic(page, assistantId, `deletion-survivor-${Date.now()}`)
    const target = await seedTopic(page, assistantId, `deletion-hard-${Date.now()}`)

    await activateTopic(page, target.topicId)
    await assertProjectionPresent(page, target)

    const deletion = await page.evaluate(async (topicId) => {
      return await (window as any).api.chatDb.hardDeleteTopic({ topicId })
    }, target.topicId)
    expect(deletion).toMatchObject({ ok: true, value: { deletedTopicIds: [target.topicId] } })

    await assertProjectionInvalidated(page, target)
    await expect(page.locator('#messages .message[data-message-id]')).toHaveCount(0)
    await assertTopicMissing(page, target.topicId)
    await assertSqliteCascadeAbsent(target)

    await activateTopic(page, survivor.topicId)
    await assertProjectionPresent(page, survivor)
  })

  test('preserves soft-deleted projections until empty-trash returns authoritative IDs', async ({ mainWindow }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'INTEGRATED E2E: typed soft-delete preserves resident renderer projections, then typed atomic empty-trash returns exact deletedTopicIds and invalidates both topic projections/DOM through the Main-to-renderer deletion event.'
    })

    const page = mainWindow
    const assistantId = await prepareAssistant(page)
    const survivor = await seedTopic(page, assistantId, `deletion-bulk-survivor-${Date.now()}`)
    const firstTarget = await seedTopic(page, assistantId, `deletion-bulk-first-${Date.now()}`)
    const secondTarget = await seedTopic(page, assistantId, `deletion-bulk-second-${Date.now()}`)

    await activateTopic(page, firstTarget.topicId)
    await assertProjectionPresent(page, firstTarget)
    await activateTopic(page, secondTarget.topicId)
    await assertProjectionPresent(page, secondTarget)

    const softDeletes = await page.evaluate(
      async ({ firstTopicId, secondTopicId }) => {
        const chatDb = (window as any).api.chatDb
        const first = await chatDb.softDeleteTopic({ topicId: firstTopicId, name: firstTopicId })
        const second = await chatDb.softDeleteTopic({ topicId: secondTopicId, name: secondTopicId })
        return { first, second }
      },
      { firstTopicId: firstTarget.topicId, secondTopicId: secondTarget.topicId }
    )
    expect(softDeletes.first).toMatchObject({ ok: true, value: null })
    expect(softDeletes.second).toMatchObject({ ok: true, value: null })

    // Soft-delete is preservation control evidence: it does not broadcast or
    // bump deletion invalidation, so resident projections remain available.
    await assertProjectionPresent(page, secondTarget)
    const firstProjection = await readProjection(page, firstTarget)
    expect(firstProjection.messageIds).toEqual(firstTarget.messageIds)

    const emptyTrash = await page.evaluate(async (assistantId) => {
      return await (window as any).api.chatDb.emptyTrashTopics({ assistantId })
    }, assistantId)
    expect(emptyTrash.ok).toBe(true)
    const deletedTopicIds = emptyTrash.value.deletedTopicIds as string[]
    expect(deletedTopicIds).toHaveLength(2)
    expect(new Set(deletedTopicIds)).toEqual(new Set([firstTarget.topicId, secondTarget.topicId]))

    await assertProjectionInvalidated(page, firstTarget)
    await assertProjectionInvalidated(page, secondTarget)
    await expect(page.locator('#messages .message[data-message-id]')).toHaveCount(0)
    await assertSqliteCascadeAbsent(firstTarget)
    await assertSqliteCascadeAbsent(secondTarget)

    await activateTopic(page, survivor.topicId)
    await assertProjectionPresent(page, survivor)
  })
})

/**
 * Deterministic Redux/sidebar topic order: the given ids first (pinned topic
 * included, exactly as the product sorts pinned topics to the top), then every
 * other topic. The applied order is asserted, so later selection assertions
 * never depend on `addTopic` prepending.
 */
async function orderTopics(page: Page, assistantId: string, leadingTopicIds: string[]): Promise<void> {
  const applied = await page.evaluate(
    ({ assistantId, leadingTopicIds }) => {
      const state = (window as any).store.getState()
      const assistant = state.assistants.assistants.find((item: any) => item.id === assistantId)
      const byId = new Map<string, any>(assistant.topics.map((topic: any) => [topic.id, topic]))
      const leading = leadingTopicIds.map((id) => byId.get(id)).filter(Boolean)
      const rest = assistant.topics.filter((topic: any) => !leadingTopicIds.includes(topic.id))
      ;(window as any).store.dispatch({
        type: 'assistants/updateTopics',
        payload: { assistantId, topics: [...leading, ...rest] }
      })
      return (window as any).store
        .getState()
        .assistants.assistants.find((item: any) => item.id === assistantId)
        .topics.slice(0, leadingTopicIds.length)
        .map((topic: any) => topic.id) as string[]
    },
    { assistantId, leadingTopicIds }
  )
  expect(applied).toEqual(leadingTopicIds)
}

/** Soft-delete a topic through the real two-click delete gesture. */
async function deleteTopicViaUi(page: Page, topicId: string): Promise<void> {
  const topicItem = page.locator(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
  await topicItem.waitFor({ state: 'attached', timeout: 15000 })
  await topicItem.scrollIntoViewIfNeeded()
  await topicItem.hover()

  const deleteBtn = topicItem.locator('[data-testid="topic-delete-btn"]')
  await deleteBtn.waitFor({ state: 'visible', timeout: 5000 })
  // First click arms the delete, the second one confirms it.
  await deleteBtn.click({ force: true })
  await page.waitForTimeout(200)
  await deleteBtn.click({ force: true })

  await page.waitForFunction(
    ({ topicId }) => {
      return !document.querySelector(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
    },
    { topicId },
    { timeout: 15000 }
  )
}

/**
 * The single active topic row AND the displayed chat content must both be the
 * expected topic: the sidebar marks exactly one row active, and `#messages`
 * shows that topic's projected messages.
 */
async function assertDisplayedTopic(page: Page, topic: SeededTopic): Promise<void> {
  await page.waitForFunction(
    ({ topicId, messageIds }) => {
      const rows = Array.from(document.querySelectorAll('[data-testid="topic-item"]')) as HTMLElement[]
      const activeRows = rows.filter((row) => row.className.split(/\s+/).includes('active'))
      if (activeRows.length !== 1 || activeRows[0].dataset.topicId !== topicId) return false

      const state = (window as any).store.getState()
      const projected: string[] = state.messages?.messageIdsByTopic?.[topicId] ?? []
      if (projected.length !== messageIds.length) return false

      const domMessageIds = Array.from(document.querySelectorAll('#messages .message[data-message-id]')).map(
        (element) => (element as HTMLElement).dataset.messageId ?? ''
      )
      return domMessageIds.length === messageIds.length && messageIds.every((id) => domMessageIds.includes(id))
    },
    { topicId: topic.topicId, messageIds: topic.messageIds },
    { timeout: 30000 }
  )
}

test.describe('UI topic deletion active-topic selection — bounded single-window evidence', () => {
  test.setTimeout(180000)

  test('deleting the active ordinary topic activates the first remaining ordinary topic, never the pinned one', async ({
    mainWindow
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'INTEGRATED E2E: standard fixture, pinned-first topic order, real two-click UI soft delete, shared post-removal selection rule, sidebar active row and displayed chat content as independent oracles.'
    })

    const page = mainWindow
    const assistantId = await prepareAssistant(page)
    const stamp = Date.now()
    const pinned = await seedTopic(page, assistantId, `selection-pinned-${stamp}`, { pinned: true })
    const firstOrdinary = await seedTopic(page, assistantId, `selection-first-${stamp}`)
    const nextOrdinary = await seedTopic(page, assistantId, `selection-next-${stamp}`)
    const lastOrdinary = await seedTopic(page, assistantId, `selection-last-${stamp}`)
    const untouchedOrdinary = await seedTopic(page, assistantId, `selection-nonactive-${stamp}`)

    await orderTopics(page, assistantId, [
      pinned.topicId,
      firstOrdinary.topicId,
      nextOrdinary.topicId,
      lastOrdinary.topicId,
      untouchedOrdinary.topicId
    ])

    // 1. The reported scenario: the pinned topic sits first and the active topic
    // is the first ordinary one.
    await activateTopic(page, firstOrdinary.topicId)
    await assertDisplayedTopic(page, firstOrdinary)
    await deleteTopicViaUi(page, firstOrdinary.topicId)
    // The selection converges on the first remaining ORDINARY topic (never the
    // leading pinned one), and the chat surface displays that topic's content.
    await assertDisplayedTopic(page, nextOrdinary)

    // 2. Deleting an active MIDDLE ordinary topic must also converge on the
    // first remaining ordinary topic instead of jumping to a positional
    // neighbour — the pre-convergence rule selected the adjacent topic here.
    await activateTopic(page, lastOrdinary.topicId)
    await assertDisplayedTopic(page, lastOrdinary)
    await deleteTopicViaUi(page, lastOrdinary.topicId)
    await assertDisplayedTopic(page, nextOrdinary)

    // 3. Deleting a non-active topic keeps both the selection and its content.
    await deleteTopicViaUi(page, untouchedOrdinary.topicId)
    await assertDisplayedTopic(page, nextOrdinary)

    // 4. The pinned topic is still a row of the list, it just was never activated.
    await expect(page.locator(`[data-testid="topic-item"][data-topic-id="${pinned.topicId}"]`)).toBeVisible()
  })
})
