/**
 * S64 — Semantic resend/regenerate (AUTHORED, NOT RUN).
 *
 * Three real-UI scenarios over Main authority (no contextBridge counting):
 * 1) Resend full group: authority user u1 + assistants a1/a2 (same askId);
 *    disposable Redux removal makes a2 window-outside; real click on the user
 *    container `msg-regenerate-btn` (confirm false). Both executions are
 *    proven by waiting for exactly 2 new mock product requests after the
 *    captured sequence (queue is serial, 90s timeout), each request's
 *    `messages` structurally containing a `{role:'user'}` entry whose content
 *    includes the authority user raw text. a1 completion is awaited in Redux;
 *    a2 completion is awaited via the read-only `fetchMessages` authority
 *    probe (a2 is never in Redux). Redux asserts a2 stays absent from ids and
 *    entities while a1 is visible success. Post-exit SQLite proves a1/a2
 *    final success, seeded old assistant blocks deleted, and each member's
 *    new authoritative output blocks carrying the mock echo of the authority
 *    user content (never the seeded old text).
 * 2) Regenerate with missing user projection: selected assistant carries a
 *    truthy modelId; disposable Redux removal of u1 + its block; real click
 *    on the assistant container `msg-regenerate-btn`. One new product request
 *    is awaited and structurally asserted to carry the authority user raw
 *    content as a `{role:'user'}` message (not a JSON-stringify rough match).
 *    No missing-user failure is proven by request-occurred + assistant
 *    completed-success (no i18n-key text assertion). Redux asserts u1 is
 *    never injected. Post-exit SQLite proves a1 final success with new
 *    output blocks carrying the authority echo (not the seeded old text),
 *    and the authority user + old user block still exist (projection-only
 *    removal deletes nothing).
 * 3) True same-assistant consecutive retries: seed u1 + a1 (status success).
 *    The mock scripted queue serves a slow stale-A stream first, then a
 *    fresh-B stream, keyed by the prompt marker and consumed in arrival
 *    order. First real click: assistant-container `msg-regenerate-btn`
 *    (a1's menubar is rendered while a1 is settled). The stream leg is
 *    proven by a1's Redux block content containing the stale-A token while
 *    a1 is not yet success. While A is still streaming, the SECOND real
 *    click uses the same selected assistant-response entry: a1-container
 *    `msg-regenerate-btn` again (the renderer exposes the assistant
 *    regenerate action during processing as the explicit continuous-retry
 *    choice; this spec depends on that exposure and asserts the button is
 *    present mid-stream — no user-group workaround, no injected call).
 *    Latest-accepted
 *    semantics must exclude A's output: Redux AND the actual rendered a1
 *    container DOM must reach B content without A/seeded content, a1 must
 *    finish success with B only in both, a bounded post-success watch
 *    sampling Redux and DOM (until A's scripted stream would have ended +
 *    margin) must never observe stale A returning — this bounds an overlay
 *    stale-reflow that renders old output after a clean state commit — and
 *    post-exit SQLite must show a1 (same message id, ask_id=u1) success
 *    whose blocks contain B and neither A nor the seeded old text. This
 *    scenario asserts outcomes only; it does not assume whether B aborts A
 *    mid-stream or queues behind it.
 *
 * The regenerate self-modelId omit path (no configured assistant model) is
 * covered by shared/Main/renderer unit tests; this spec keeps the live
 * assistant model intact.
 *
 * Evidence boundary: NEVER counts IPC calls (contextBridge immutable).
 * Seed/read-only probes only: ensureTopic/pasteMessagesToTopic,
 * getRawTopic/fetchMessages. No second mutation after the click (scenario
 * 3's second click IS the behavior under test, not a probe). Each test
 * closes the app explicitly (S62/S63 pattern) before post-exit SQLite.
 * Run status: authored against the current UI/thunk/SQLite interfaces;
 * not executed in this change (fresh build + E2E run reserved by the user).
 */
import * as fs from 'fs'
import {
  expect,
  findProductRequestAfter,
  getRequestLog,
  getRequestSequence,
  test
} from '../../fixtures/electron.fixture'
import { getChatDbPath, getMockServerHandle, queryChatDbViaElectron } from '../../fixtures/electron.fixture'

async function prepareWindow(page: any): Promise<string> {
  await page.evaluate((limit: number) => {
    const store = (window as any).store
    store.dispatch({ type: 'newMessages/setDisplayCount', payload: limit })
  }, 50)
  const liveAssistantId = await page.evaluate(
    () => (window as any).store.getState().assistants?.assistants?.[0]?.id ?? null
  )
  expect(liveAssistantId, 'live assistant id must exist').toBeTruthy()
  return liveAssistantId as string
}

async function activateTopic(page: any, topicId: string, atLeast: number): Promise<void> {
  const topicItem = page.locator(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
  await topicItem.waitFor({ state: 'attached', timeout: 15000 })
  await topicItem.scrollIntoViewIfNeeded()
  await topicItem.waitFor({ state: 'visible', timeout: 15000 })
  await topicItem.click()
  await page.waitForFunction(
    ({ topicId, atLeast }: { topicId: string; atLeast: number }) => {
      const s = (window as any).store.getState()
      const ids = s.messages?.messageIdsByTopic?.[topicId]
      const loading = s.messages?.loadingByTopic?.[topicId]
      return Array.isArray(ids) && ids.length >= atLeast && loading !== true
    },
    { topicId, atLeast },
    { timeout: 30000 }
  )
}

function isProductRequest(entry: any): boolean {
  return entry?.method === 'POST' && (entry?.url === '/v1/chat/completions' || entry?.url === '/chat/completions')
}

function productRequestsAfter(seqBefore: number): any[] {
  return getRequestLog().filter((e: any) => isProductRequest(e) && e.sequence >= seqBefore)
}

/** Structured user-content check: a {role:'user'} message containing the raw text. */
function requestCarriesAuthorityUser(entry: any, raw: string): boolean {
  const messages = (entry?.parsed as any)?.messages
  if (!Array.isArray(messages)) return false
  return messages.some((m: any) => {
    if (!m || m.role !== 'user') return false
    const c = m.content
    if (typeof c === 'string') return c.includes(raw)
    if (Array.isArray(c)) {
      return c.some((p: any) => typeof p?.text === 'string' && p.text.includes(raw))
    }
    return false
  })
}

async function pollDbUntil(
  dbPath: string,
  sql: string,
  validate: (rows: any[]) => boolean,
  timeoutMs = 30000
): Promise<any[]> {
  let captured: any[] | null = null
  await expect
    .poll(
      () => {
        const res = queryChatDbViaElectron(dbPath, sql)
        if (!res.ok) return null
        const rows = (res as any).rows as any[]
        if (!Array.isArray(rows)) return null
        if (!validate(rows)) return null
        captured = rows
        return rows
      },
      { timeout: timeoutMs, intervals: [250, 500, 1000] }
    )
    .not.toBeNull()
  return captured!
}

/** Real Playwright click on a message container's rendered regenerate button. */
async function clickRegenerateButton(page: any, messageId: string): Promise<void> {
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const container = page.locator(`[id="message-${esc(messageId)}"][data-message-id="${esc(messageId)}"]`).first()
  await expect(container).toBeVisible({ timeout: 15000 })
  try {
    await container.hover({ timeout: 8000 })
  } catch {}
  await container.locator('[data-testid="msg-regenerate-btn"]').click({ timeout: 10000 })
}

/** Joined loaded block content + status for one message in the Redux projection. */
async function reduxMessageText(page: any, messageId: string): Promise<{ text: string; status: string | null }> {
  return page.evaluate(
    ({ messageId }: { messageId: string }) => {
      const s = (window as any).store.getState()
      const m = s.messages?.entities?.[messageId] as any
      const text = ((m?.blocks ?? []) as string[])
        .map((blockId) => String(s.messageBlocks?.entities?.[blockId]?.content ?? ''))
        .join('')
      return { text, status: (m?.status as string | undefined) ?? null }
    },
    { messageId }
  )
}

/** Actual rendered textContent of one message container (DOM, not Redux). */
async function renderedMessageText(page: any, messageId: string): Promise<string> {
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const container = page.locator(`[id="message-${esc(messageId)}"][data-message-id="${esc(messageId)}"]`).first()
  return (await container.textContent({ timeout: 10000 })) ?? ''
}

test.describe('S64 semantic resend/regenerate — authored not run', () => {
  test.setTimeout(180000)

  test('resend expands a window-outside group member via authority without injection', async ({
    mainWindow,
    electronApp
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'S64 AUTHORED NOT RUN: seed u1+a1/a2 (askId u1); disposable Redux removal of a2; real user-container msg-regenerate-btn click (confirmRegenerateMessage=false); exactly 2 new mock product requests each structurally carrying the authority user content; a1 Redux success + a2 authority success via read-only fetchMessages; a2 never in Redux ids/entities; post-exit SQLite a1/a2 success, seeded old blocks gone, new blocks carry the authority echo and never the seeded text.'
    })
    const page = mainWindow
    const liveAssistantId = await prepareWindow(page)
    const topicId = `s64-resend-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const u1 = `${topicId}-u1`
    const a1 = `${topicId}-a1`
    const a2 = `${topicId}-a2`
    const authorityContent = 's64-authority-user-raw-content'
    const userBlockId = `${topicId}-block-u1`
    const oldA1BlockId = `${topicId}-block-a1`
    const oldA2BlockId = `${topicId}-block-a2`
    const mkMsg = (id: string, role: string, blockId: string, extra: Record<string, unknown> = {}) => ({
      id,
      topicId,
      role,
      assistantId: liveAssistantId,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      blocks: [blockId],
      ...extra
    })
    const mkBlock = (id: string, ownerId: string, content: string) => ({
      id,
      messageId: ownerId,
      type: 'main_text',
      content,
      status: 'success',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    const model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model', group: 'mock' }
    const entries = [
      { message: mkMsg(u1, 'user', userBlockId), blocks: [mkBlock(userBlockId, u1, authorityContent)] },
      {
        message: mkMsg(a1, 'assistant', oldA1BlockId, { askId: u1, model, modelId: 'mock-model' }),
        blocks: [mkBlock(oldA1BlockId, a1, 'old-a1')]
      },
      {
        message: mkMsg(a2, 'assistant', oldA2BlockId, { askId: u1, model, modelId: 'mock-model' }),
        blocks: [mkBlock(oldA2BlockId, a2, 'old-a2')]
      }
    ]
    await page.evaluate(
      ({ topicId, assistantId, name }: { topicId: string; assistantId: string; name: string }) => {
        const store = (window as any).store
        store.dispatch({
          type: 'assistants/addTopic',
          payload: {
            assistantId,
            topic: {
              id: topicId,
              assistantId,
              name,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: new Date().toISOString()
            }
          }
        })
      },
      { topicId, assistantId: liveAssistantId, name: `S64 Resend ${topicId}` }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        try {
          const api = (window as any).api.chatDb as any
          // Seed-only: pre-named historical topic, not awaiting auto-naming;
          // ineligibility keeps the exact product-request counts unfiltered.
          const e = await api.ensureTopic({ topicId, assistantId, name, isAutoNamingEligible: false })
          if (!e?.ok) return { ok: false, err: `ensure ${JSON.stringify(e)}` }
          const p = await api.pasteMessagesToTopic({ topicId, entries })
          if (!p?.ok) return { ok: false, err: `paste ${JSON.stringify(p)}` }
          return { ok: true }
        } catch (err) {
          return { ok: false, err: err instanceof Error ? err.message : String(err) }
        }
      },
      { topicId, assistantId: liveAssistantId, name: `S64 Resend ${topicId}`, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopic(page, topicId, 3)
    await page.evaluate(() => {
      const store = (window as any).store
      store.dispatch({ type: 'settings/setConfirmRegenerateMessage', payload: false })
    })
    // Fallback-path precondition (shape-only, no content): the live assistant
    // carries no own model, so the user-resend effective model below must
    // resolve via the seeded global llm.defaultModel. The seed itself is
    // untouched — this only proves which fallback slot the click exercises.
    const fallbackPre = await page.evaluate(() => {
      const s = (window as any).store.getState()
      const live = s.assistants?.assistants?.[0]
      const global = s.llm?.defaultModel
      const complete = (m: any) =>
        !!m &&
        typeof m.id === 'string' &&
        m.id.length > 0 &&
        typeof m.provider === 'string' &&
        m.provider.length > 0 &&
        typeof m.name === 'string' &&
        m.name.length > 0 &&
        typeof m.group === 'string' &&
        m.group.length > 0
      return { ownAbsent: live?.model == null, globalComplete: complete(global) }
    })
    expect(fallbackPre.ownAbsent).toBe(true)
    expect(fallbackPre.globalComplete).toBe(true)
    // DELIBERATE TEST-ONLY DISPOSABLE PROJECTION: remove a2 + block from
    // Redux only; Main/SQLite stay complete.
    await page.evaluate(
      ({ topicId, missingId, missingBlockId }: { topicId: string; missingId: string; missingBlockId: string }) => {
        const store = (window as any).store
        store.dispatch({ type: 'newMessages/removeMessages', payload: { topicId, messageIds: [missingId] } })
        store.dispatch({ type: 'messageBlocks/removeManyBlocks', payload: [missingBlockId] })
      },
      { topicId, missingId: a2, missingBlockId: oldA2BlockId }
    )
    const seqBefore = getRequestSequence()
    // Pre-click baseline: prove reset→final actually happened after the
    // click (seed status is already `success`, so a bare success wait is
    // vacuous). The first non-vacuous signal is new product requests;
    // updatedAt/blocks change is asserted after completion.
    const a1Before = await page.evaluate(
      ({ a1 }: { a1: string }) => {
        const m = (window as any).store.getState().messages?.entities?.[a1] as any
        return { updatedAt: m?.updatedAt as string | undefined, blocks: [...(m?.blocks ?? [])] as string[] }
      },
      { a1 }
    )
    const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const container = page.locator(`[id="message-${esc(u1)}"][data-message-id="${esc(u1)}"]`).first()
    await expect(container).toBeVisible({ timeout: 15000 })
    try {
      await container.hover({ timeout: 8000 })
    } catch {}
    await container.locator('[data-testid="msg-regenerate-btn"]').click({ timeout: 10000 })
    // Both executions happened: exactly 2 new product requests (queue serial).
    // This poll runs FIRST so the later success wait proves the reset→final
    // transition rather than the seeded `success` value.
    await expect
      .poll(() => productRequestsAfter(seqBefore).length, { timeout: 90000, intervals: [500, 1000, 2000] })
      .toBe(2)
    // Loaded visible execution completes via the mock provider.
    await page.waitForFunction(
      ({ a1 }: { a1: string }) => {
        const m = (window as any).store.getState().messages?.entities?.[a1] as any
        return m?.status === 'success' || m?.status === 'error'
      },
      { a1 },
      { timeout: 90000 }
    )
    // Reset→final proof: the execution rewrote a1 (updatedAt advanced and
    // the stale seed block is gone from the loaded projection).
    const a1After = await page.evaluate(
      ({ a1, oldBlockId }: { a1: string; oldBlockId: string }) => {
        const s = (window as any).store.getState()
        const m = s.messages?.entities?.[a1] as any
        return {
          updatedAt: m?.updatedAt as string | undefined,
          blocks: [...(m?.blocks ?? [])] as string[],
          oldBlockLoaded: !!s.messageBlocks?.entities?.[oldBlockId]
        }
      },
      { a1, oldBlockId: oldA1BlockId }
    )
    expect(a1After.oldBlockLoaded).toBe(false)
    expect(a1After.blocks).not.toContain(oldA1BlockId)
    if (a1Before.updatedAt && a1After.updatedAt) {
      expect(a1After.updatedAt >= a1Before.updatedAt).toBe(true)
    }
    const reqs = productRequestsAfter(seqBefore)
    expect(reqs).toHaveLength(2)
    for (const req of reqs) {
      expect(requestCarriesAuthorityUser(req, authorityContent)).toBe(true)
    }
    // First-request cross-check via the sequence API.
    expect(findProductRequestAfter(seqBefore)).not.toBeNull()
    // a1 visible success in Redux.
    const a1State = await page.evaluate(
      ({ a1 }: { a1: string }) => {
        return (window as any).store.getState().messages?.entities?.[a1] as any
      },
      { a1 }
    )
    expect(a1State?.status).toBe('success')
    // Window-outside member completes in Main authority (read-only probe).
    await expect
      .poll(
        async () => {
          const r: any = await page.evaluate(
            async ({ topicId }: { topicId: string }) => {
              const api: any = (window as any).api.chatDb
              return await api.fetchMessages({ topicId })
            },
            { topicId }
          )
          if (!r?.ok) return null
          const m = ((r.value?.messages ?? []) as any[]).find((x: any) => x.id === a2)
          return m?.status ?? null
        },
        { timeout: 60000, intervals: [500, 1000] }
      )
      .toBe('success')
    // a2 never injected into the loaded projection.
    const loadedAfter = await page.evaluate(
      ({ topicId, a1, a2 }: { topicId: string; a1: string; a2: string }) => {
        const s = (window as any).store.getState()
        const ids: string[] = s.messages?.messageIdsByTopic?.[topicId] ?? []
        const entities: Record<string, any> = s.messages?.entities ?? {}
        return { ids: [...ids], hasA1: ids.includes(a1), hasA2: ids.includes(a2), entityA2: !!entities[a2] }
      },
      { topicId, a1, a2 }
    )
    expect(loadedAfter.hasA1).toBe(true)
    expect(loadedAfter.hasA2).toBe(false)
    expect(loadedAfter.entityA2).toBe(false)
    // Post-exit SQLite authority probe.
    await electronApp.close()
    const dbPath = getChatDbPath()
    expect(dbPath).not.toBeNull()
    await expect.poll(() => fs.existsSync(dbPath!), { timeout: 30000, intervals: [250, 500] }).toBe(true)
    const q = (v: string) => v.replace(/'/g, "''")
    const msgRows = await pollDbUntil(
      dbPath!,
      `SELECT id, status FROM messages WHERE topic_id = '${q(topicId)}' AND id IN ('${q(a1)}','${q(a2)}')`,
      (rows) => rows.length === 2
    )
    for (const row of msgRows) {
      expect((row as any).status).toBe('success')
    }
    expect(msgRows.map((r: any) => r.id).sort()).toEqual([a1, a2].sort())
    // Old seed blocks replaced by new final blocks.
    const goneBlocks = await pollDbUntil(
      dbPath!,
      `SELECT id FROM message_blocks WHERE id IN ('${q(oldA1BlockId)}','${q(oldA2BlockId)}')`,
      (rows) => rows.length === 0
    )
    expect(goneBlocks).toEqual([])
    // Authoritative output per member: new blocks carry the mock echo of
    // the authority user content and never the seeded old text (the seeded
    // block ids themselves are already asserted gone above).
    for (const [member, oldText] of [
      [a1, 'old-a1'],
      [a2, 'old-a2']
    ] as const) {
      const outRows = await pollDbUntil(
        dbPath!,
        `SELECT content FROM message_blocks WHERE message_id = '${q(member)}'`,
        (rows) =>
          rows.length >= 1 &&
          rows.some((r: any) => typeof r.content === 'string' && r.content.includes(authorityContent))
      )
      const joined = outRows.map((r: any) => String(r.content ?? '')).join('\n')
      expect(joined, `${member} new output must not retain seeded text`).not.toContain(oldText)
    }
  })

  test('regenerate with window-outside user uses authority snapshot without injection', async ({
    mainWindow,
    electronApp
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'S64 AUTHORED NOT RUN: seed u1+a1 (assistant carries truthy modelId); disposable Redux removal of u1+user block; real assistant-container msg-regenerate-btn click; exactly 1 new product request structurally carrying the authority user raw content as {role:user}; a1 completes success; u1 never injected; post-exit SQLite a1 success with new blocks carrying the authority echo (not seeded text) and authority user + old user block still present.'
    })
    const page = mainWindow
    const liveAssistantId = await prepareWindow(page)
    const topicId = `s64-regen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const u1 = `${topicId}-u1`
    const a1 = `${topicId}-a1`
    const authorityContent = 's64-authority-user-raw-content'
    const userBlockId = `${topicId}-block-u1`
    const oldA1BlockId = `${topicId}-block-a1`
    const mkMsg = (id: string, role: string, blockId: string, extra: Record<string, unknown> = {}) => ({
      id,
      topicId,
      role,
      assistantId: liveAssistantId,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      blocks: [blockId],
      ...extra
    })
    const mkBlock = (id: string, ownerId: string, content: string) => ({
      id,
      messageId: ownerId,
      type: 'main_text',
      content,
      status: 'success',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    const model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model', group: 'mock' }
    const entries = [
      { message: mkMsg(u1, 'user', userBlockId), blocks: [mkBlock(userBlockId, u1, authorityContent)] },
      {
        message: mkMsg(a1, 'assistant', oldA1BlockId, { askId: u1, model, modelId: 'mock-model' }),
        blocks: [mkBlock(oldA1BlockId, a1, 'old-a1')]
      }
    ]
    await page.evaluate(
      ({ topicId, assistantId, name }: { topicId: string; assistantId: string; name: string }) => {
        const store = (window as any).store
        store.dispatch({
          type: 'assistants/addTopic',
          payload: {
            assistantId,
            topic: {
              id: topicId,
              assistantId,
              name,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: new Date().toISOString()
            }
          }
        })
      },
      { topicId, assistantId: liveAssistantId, name: `S64 Regen ${topicId}` }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        const api = (window as any).api.chatDb as any
        // Seed-only: pre-named historical topic, not awaiting auto-naming;
        // ineligibility keeps the exact product-request count unfiltered.
        const e = await api.ensureTopic({ topicId, assistantId, name, isAutoNamingEligible: false })
        if (!e?.ok) return { ok: false }
        const p = await api.pasteMessagesToTopic({ topicId, entries })
        if (!p?.ok) return { ok: false }
        return { ok: true }
      },
      { topicId, assistantId: liveAssistantId, name: `S64 Regen ${topicId}`, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopic(page, topicId, 2)
    await page.evaluate(() => {
      const store = (window as any).store
      store.dispatch({ type: 'settings/setConfirmRegenerateMessage', payload: false })
    })
    // DELIBERATE TEST-ONLY DISPOSABLE PROJECTION: remove u1 + block from
    // Redux only; Main/SQLite stay complete (no deletion).
    await page.evaluate(
      ({ topicId, uid, blockId }: { topicId: string; uid: string; blockId: string }) => {
        const store = (window as any).store
        store.dispatch({ type: 'newMessages/removeMessages', payload: { topicId, messageIds: [uid] } })
        store.dispatch({ type: 'messageBlocks/removeManyBlocks', payload: [blockId] })
      },
      { topicId, uid: u1, blockId: userBlockId }
    )
    const seqBefore = getRequestSequence()
    const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const container = page.locator(`[id="message-${esc(a1)}"][data-message-id="${esc(a1)}"]`).first()
    await expect(container).toBeVisible({ timeout: 15000 })
    try {
      await container.hover({ timeout: 8000 })
    } catch {}
    await container.locator('[data-testid="msg-regenerate-btn"]').click({ timeout: 10000 })
    // Exactly one new product request carrying the authority user content
    // as a structured {role:'user'} message (missing-user path sends none).
    await expect
      .poll(() => productRequestsAfter(seqBefore).length, { timeout: 90000, intervals: [500, 1000, 2000] })
      .toBe(1)
    const reqs = productRequestsAfter(seqBefore)
    expect(reqs).toHaveLength(1)
    expect(requestCarriesAuthorityUser(reqs[0], authorityContent)).toBe(true)
    expect(findProductRequestAfter(seqBefore)).not.toBeNull()
    // Assistant completes success (no missing-user failure).
    await page.waitForFunction(
      ({ a1 }: { a1: string }) => {
        const m = (window as any).store.getState().messages?.entities?.[a1] as any
        return m?.status === 'success'
      },
      { a1 },
      { timeout: 90000 }
    )
    // Authority user never injected into Redux.
    const userInjected = await page.evaluate(
      ({ topicId, uid }: { topicId: string; uid: string }) => {
        const s = (window as any).store.getState()
        const ids: string[] = s.messages?.messageIdsByTopic?.[topicId] ?? []
        return ids.includes(uid) || !!s.messages?.entities?.[uid]
      },
      { topicId, uid: u1 }
    )
    expect(userInjected, 'authority user must not be injected into Redux').toBe(false)
    // Post-exit SQLite authority probe.
    await electronApp.close()
    const dbPath = getChatDbPath()
    expect(dbPath).not.toBeNull()
    await expect.poll(() => fs.existsSync(dbPath!), { timeout: 30000, intervals: [250, 500] }).toBe(true)
    const q = (v: string) => v.replace(/'/g, "''")
    const a1Rows = await pollDbUntil(
      dbPath!,
      `SELECT id, status FROM messages WHERE topic_id = '${q(topicId)}' AND id = '${q(a1)}'`,
      (rows) => rows.length === 1
    )
    expect((a1Rows[0] as any).status).toBe('success')
    // Authoritative output: a1's new blocks carry the mock echo of the
    // authority user content and never the seeded old text (the seeded
    // block id itself is asserted gone below).
    const outRows = await pollDbUntil(
      dbPath!,
      `SELECT content FROM message_blocks WHERE message_id = '${q(a1)}'`,
      (rows) =>
        rows.length >= 1 && rows.some((r: any) => typeof r.content === 'string' && r.content.includes(authorityContent))
    )
    const joinedOut = outRows.map((r: any) => String(r.content ?? '')).join('\n')
    expect(joinedOut, 'a1 new output must not retain seeded text').not.toContain('old-a1')
    // Authority user and its old block survive (projection-only removal).
    const userRows = await pollDbUntil(
      dbPath!,
      `SELECT id, status FROM messages WHERE topic_id = '${q(topicId)}' AND id = '${q(u1)}'`,
      (rows) => rows.length === 1
    )
    expect((userRows[0] as any).status).toBe('success')
    const userBlockRows = await pollDbUntil(
      dbPath!,
      `SELECT id FROM message_blocks WHERE id = '${q(userBlockId)}'`,
      (rows) => rows.length === 1
    )
    expect((userBlockRows[0] as any).id).toBe(userBlockId)
    const oldABlockGone = await pollDbUntil(
      dbPath!,
      `SELECT id FROM message_blocks WHERE id = '${q(oldA1BlockId)}'`,
      (rows) => rows.length === 0
    )
    expect(oldABlockGone).toEqual([])
  })

  test('consecutive retries of the same assistant message: latest accepted, stale output never returns', async ({
    mainWindow,
    electronApp,
    mockPort
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'S64 AUTHORED NOT RUN (stream leg, real clicks only — no thunk/IPC injection): seed u1+a1 success; mock scripted queue [slow stale-A, fresh-B] keyed by prompt marker, consumed in arrival order; REAL click #1 on assistant-container msg-regenerate-btn; A-stream proven in Redux AND in the rendered a1 container DOM (stale-A token present, seeded text absent) while a1 is not success; assistant regenerate entry asserted present mid-stream (renderer continuous-retry exposure), REAL click #2 on the same a1-container msg-regenerate-btn while A still runs; >=2 product requests; Redux and rendered DOM reach B without A/seeded; a1 finishes success B-only in both; bounded post-success watch (Redux + DOM sampled) until A would have ended never observes stale A returning (overlay stale-reflow bound); post-exit SQLite same a1 id (ask_id=u1) success, blocks contain B and neither A nor seeded text.'
    })
    const page = mainWindow
    const mock = getMockServerHandle()
    expect(mock, 'mock server handle must be live (mockPort fixture requested)').not.toBeNull()
    const liveAssistantId = await prepareWindow(page)
    const topicId = `s64-consecutive-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const u1 = `${topicId}-u1`
    const a1 = `${topicId}-a1`
    const promptMarker = 's64-consecutive-prompt'
    const promptContent = `${promptMarker}-raw`
    const STALE_A = 's64-stale-a-output'
    const FRESH_B = 's64-fresh-b-output'
    const SEEDED_OLD = 'old-seeded-answer'
    const A_ANSWER = `${STALE_A} ` + 'a-filler '.repeat(30)
    const A_CHUNK_SIZE = 4
    const A_CHUNK_DELAY_MS = 180
    const A_STREAM_MS = (Math.ceil(A_ANSWER.length / A_CHUNK_SIZE) + 1) * A_CHUNK_DELAY_MS
    const B_ANSWER = `${FRESH_B} ` + 'b-filler '.repeat(10)
    const userBlockId = `${topicId}-block-u1`
    const oldA1BlockId = `${topicId}-block-a1`
    const mkMsg = (id: string, role: string, blockId: string, extra: Record<string, unknown> = {}) => ({
      id,
      topicId,
      role,
      assistantId: liveAssistantId,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      blocks: [blockId],
      ...extra
    })
    const mkBlock = (id: string, ownerId: string, content: string) => ({
      id,
      messageId: ownerId,
      type: 'main_text',
      content,
      status: 'success',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    const model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model', group: 'mock' }
    const entries = [
      { message: mkMsg(u1, 'user', userBlockId), blocks: [mkBlock(userBlockId, u1, promptContent)] },
      {
        message: mkMsg(a1, 'assistant', oldA1BlockId, { askId: u1, model, modelId: 'mock-model' }),
        blocks: [mkBlock(oldA1BlockId, a1, SEEDED_OLD)]
      }
    ]
    await page.evaluate(
      ({ topicId, assistantId, name }: { topicId: string; assistantId: string; name: string }) => {
        const store = (window as any).store
        store.dispatch({
          type: 'assistants/addTopic',
          payload: {
            assistantId,
            topic: {
              id: topicId,
              assistantId,
              name,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: new Date().toISOString()
            }
          }
        })
      },
      { topicId, assistantId: liveAssistantId, name: `S64 Consecutive ${topicId}` }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        const api = (window as any).api.chatDb as any
        // Seed-only: pre-named historical topic, not awaiting auto-naming;
        // ineligibility keeps the scripted request sequence unfiltered.
        const e = await api.ensureTopic({ topicId, assistantId, name, isAutoNamingEligible: false })
        if (!e?.ok) return { ok: false }
        const p = await api.pasteMessagesToTopic({ topicId, entries })
        if (!p?.ok) return { ok: false }
        return { ok: true }
      },
      { topicId, assistantId: liveAssistantId, name: `S64 Consecutive ${topicId}`, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopic(page, topicId, 2)
    await page.evaluate(() => {
      const store = (window as any).store
      store.dispatch({ type: 'settings/setConfirmRegenerateMessage', payload: false })
    })
    try {
      // Scripted generations for THIS prompt, in arrival order: slow stale
      // A first, then fresh B. Non-matching requests (e.g. topic naming)
      // fall through to the default echo and do not consume the queue.
      mock!.queueScriptedStreams([
        { marker: promptMarker, answer: A_ANSWER, chunkSize: A_CHUNK_SIZE, chunkDelayMs: A_CHUNK_DELAY_MS },
        { marker: promptMarker, answer: B_ANSWER, chunkSize: 4, chunkDelayMs: 120 }
      ])
      const seqBefore = getRequestSequence()
      // REAL CLICK #1 — assistant-side same-response retry entry (a1 settled,
      // so its menubar is rendered). Starts generation A.
      const aClickedAt = Date.now()
      await clickRegenerateButton(page, a1)
      await expect
        .poll(() => productRequestsAfter(seqBefore).length, { timeout: 30000, intervals: [250, 500] })
        .toBeGreaterThanOrEqual(1)
      // Stream leg proven in state: A's token reaches a1's loaded blocks
      // while a1 is still not success (A is a long scripted stream, ~12s).
      await expect
        .poll(
          async () => {
            const { text, status } = await reduxMessageText(page, a1)
            return text.includes(STALE_A) && status !== 'success'
          },
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true)
      // Stream leg proven in the ACTUAL RENDER: the same a1 container's DOM
      // text shows generation A (and no longer the seeded text). State-only
      // evidence would miss an overlay/stale-reflow that renders old output
      // without (or after) a Redux commit.
      await expect
        .poll(async () => (await renderedMessageText(page, a1)).includes(STALE_A), {
          timeout: 15000,
          intervals: [250, 500]
        })
        .toBe(true)
      const aRendered = await renderedMessageText(page, a1)
      expect(aRendered, 'rendered a1 container must show streaming generation A').toContain(STALE_A)
      expect(aRendered).not.toContain(SEEDED_OLD)
      // While A streams, the selected assistant-response retry entry must be
      // usable: the renderer exposes the assistant regenerate action during
      // processing (continuous-retry choice). Assert the a1-container button
      // is present mid-stream BEFORE clicking — this is the dependency this
      // scenario pins; if the exposure is absent the specimen fails here
      // rather than silently falling back to another entry. Selector: the
      // existing `msg-regenerate-btn` testid scoped to a1's container.
      const aContainerNow = page.locator(`[id="message-${a1}"][data-message-id="${a1}"]`).first()
      try {
        await aContainerNow.hover({ timeout: 8000 })
      } catch {}
      await expect
        .poll(async () => aContainerNow.locator('[data-testid="msg-regenerate-btn"]').count(), {
          timeout: 10000,
          intervals: [250, 500]
        })
        .toBeGreaterThanOrEqual(1)
      // REAL CLICK #2 — same selected assistant-response entry on a1, while
      // generation A is still running. Both clicks in this scenario are real
      // Playwright clicks on rendered buttons; the concurrency is produced
      // by product UI state, never by dispatching thunks or IPC from the
      // test, and no other message's entry is substituted.
      await clickRegenerateButton(page, a1)
      // Latest accepted: B's execution request fires (whether it aborts A
      // mid-stream or queues behind A is an implementation choice this
      // scenario deliberately does not assume).
      await expect
        .poll(() => productRequestsAfter(seqBefore).length, { timeout: 90000, intervals: [500, 1000] })
        .toBeGreaterThanOrEqual(2)
      const reqsAfter = productRequestsAfter(seqBefore)
      expect(requestCarriesAuthorityUser(reqsAfter[0], promptContent)).toBe(true)
      expect(requestCarriesAuthorityUser(reqsAfter[1], promptContent)).toBe(true)
      // Old-output exclusion in the projection: B content present, A absent.
      await expect
        .poll(
          async () => {
            const { text } = await reduxMessageText(page, a1)
            return text.includes(FRESH_B) && !text.includes(STALE_A)
          },
          { timeout: 90000, intervals: [500, 1000] }
        )
        .toBe(true)
      // Same exclusion in the ACTUAL RENDER of the same a1 container: DOM
      // shows B and neither A nor the seeded text (overlay stale-reflow
      // would surface here even with a clean Redux projection).
      await expect
        .poll(
          async () => {
            const dom = await renderedMessageText(page, a1)
            return dom.includes(FRESH_B) && !dom.includes(STALE_A) && !dom.includes(SEEDED_OLD)
          },
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true)
      // Latest result succeeds on the same assistant message.
      await page.waitForFunction(
        ({ a1 }: { a1: string }) => {
          const m = (window as any).store.getState().messages?.entities?.[a1] as any
          return m?.status === 'success'
        },
        { a1 },
        { timeout: 60000 }
      )
      // Bounded stale-return watch: sample BOTH Redux and the actual DOM
      // until A's scripted stream would have ended (+ margin). Bounds the
      // abort-and-discard topology where late A writes (or an overlay
      // stale-reflow rendering them) could land after B success; in a
      // serial-queue topology the deadline is already past and the
      // stream-leg/final/SQLite asserts carry the claim. Every sample after
      // B success must stay A-free in state AND in the rendered container.
      const watchDeadline = aClickedAt + A_STREAM_MS + 3000
      let sawStaleAfterSuccess = false
      while (Date.now() < watchDeadline) {
        const { text } = await reduxMessageText(page, a1)
        const dom = await renderedMessageText(page, a1)
        if (text.includes(STALE_A) || dom.includes(STALE_A)) {
          sawStaleAfterSuccess = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
      expect(sawStaleAfterSuccess, 'stale A output must never return after B success (Redux or DOM)').toBe(false)
      const finalRedux = await reduxMessageText(page, a1)
      expect(finalRedux.status).toBe('success')
      expect(finalRedux.text).toContain(FRESH_B)
      expect(finalRedux.text).not.toContain(STALE_A)
      expect(finalRedux.text).not.toContain(SEEDED_OLD)
      const finalDom = await renderedMessageText(page, a1)
      expect(finalDom, 'rendered a1 container must end B-only').toContain(FRESH_B)
      expect(finalDom).not.toContain(STALE_A)
      expect(finalDom).not.toContain(SEEDED_OLD)
    } finally {
      mock!.clearScriptedStreams()
    }
    // Post-exit SQLite coherence: same a1 id, same ask, B-only output.
    await electronApp.close()
    const dbPath = getChatDbPath()
    expect(dbPath).not.toBeNull()
    await expect.poll(() => fs.existsSync(dbPath!), { timeout: 30000, intervals: [250, 500] }).toBe(true)
    const q = (v: string) => v.replace(/'/g, "''")
    const a1Rows = await pollDbUntil(
      dbPath!,
      `SELECT id, status, ask_id FROM messages WHERE id = '${q(a1)}'`,
      (rows) => rows.length === 1
    )
    expect((a1Rows[0] as any).status).toBe('success')
    expect((a1Rows[0] as any).ask_id).toBe(u1)
    const outRows = await pollDbUntil(
      dbPath!,
      `SELECT content FROM message_blocks WHERE message_id = '${q(a1)}'`,
      (rows) => rows.length >= 1 && rows.some((r: any) => typeof r.content === 'string' && r.content.includes(FRESH_B))
    )
    const joinedOut = outRows.map((r: any) => String(r.content ?? '')).join('\n')
    expect(joinedOut, 'SQLite a1 output must be generation B only').toContain(FRESH_B)
    expect(joinedOut).not.toContain(STALE_A)
    expect(joinedOut).not.toContain(SEEDED_OLD)
    const seededGone = await pollDbUntil(
      dbPath!,
      `SELECT id FROM message_blocks WHERE id = '${q(oldA1BlockId)}'`,
      (rows) => rows.length === 0
    )
    expect(seededGone).toEqual([])
    const userRows = await pollDbUntil(
      dbPath!,
      `SELECT id, status FROM messages WHERE topic_id = '${q(topicId)}' AND id = '${q(u1)}'`,
      (rows) => rows.length === 1
    )
    expect((userRows[0] as any).status).toBe('success')
  })
})
