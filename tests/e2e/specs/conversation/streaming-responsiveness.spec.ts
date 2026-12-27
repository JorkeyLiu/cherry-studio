/**
 * LOCK-004 Streaming Responsiveness — E2E
 *
 * A seeded long, slow streaming response must keep user scroll/input
 * responsive BEFORE completion, and the final rendered Markdown must contain
 * the exact complete content (tail included, no truncation).
 *
 * Evidence classes (per tests/e2e/README.md §7):
 *   - Real UI gestures: message send via real textarea, mouse wheel scroll,
 *     textarea typing during streaming
 *   - Mock request log: product request reached the mock with stream: true
 *   - Redux state snapshots: block status transitions + exact final content
 *   - Rendered UI: .markdown contains the tail marker after completion
 *   - Post-exit SQLite: authoritative message/block rows for a streamed pair
 *     match the exact IDs, contents, and terminal statuses proven in UI/store
 *
 * The mock server streams one paragraph every 60ms for ~9s (opt-in via the
 * `__E2E_SLOW_STREAM__` marker), giving a deterministic mid-stream interaction
 * window (roughly doubled vs the prior 40ms/~6s cadence) without any live API.
 */
import * as fs from 'fs'
import { expect, test } from '../../fixtures/electron.fixture'
import {
  clearRequestLog,
  findProductRequest,
  findProductRequestAfter,
  getChatDbPath,
  getRequestSequence,
  queryChatDbViaElectron
} from '../../fixtures/electron.fixture'
import {
  EXTENDED_SLOW_STREAM_MARKER,
  getExtendedSlowStreamReply,
  getSlowStreamReply,
  SLOW_STREAM_MARKER,
  type MockRequestEntry
} from '../../fixtures/mock-openai-server'
import { COMPOSER_CONTAINER_SELECTOR, ensureComposerExpanded } from '../../utils/composer'
import {
  parseComposerTailInsetPx,
  resolveUnobscuredBottom,
  TAIL_GAP_TOLERANCE_PX,
  tailGapToUnobscuredBand
} from '../../utils/unobscuredTailGap'
import {
  activateTopic,
  letterMessageId,
  pad,
  prepareAssistant,
  seedSmallTopic,
  seedSourceTopic
} from '../../utils/branch-route-setup'

const MODEL = 'mock-model'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Type text into the real textarea and submit via Enter (production send path). */
async function uiSendMessage(page: import('@playwright/test').Page, text: string): Promise<void> {
  // Input-island composer: non-empty topics start collapsed (textarea hidden).
  await ensureComposerExpanded(page)
  const textarea = page.locator('.inputbar textarea, textarea[placeholder]').first()
  await textarea.click()

  await page.evaluate(
    ({ selector, value }) => {
      const el = document.querySelector(selector) as HTMLTextAreaElement
      if (!el) throw new Error('Textarea not found')
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
      if (!nativeSetter) throw new Error('No native textarea setter')
      nativeSetter.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    },
    { selector: '.inputbar textarea, textarea[placeholder]', value: text }
  )
  await expect(textarea).toHaveValue(text, { timeout: 5000 })
  await textarea.press('Enter')
}

/**
 * Assistant-scoped rendered Markdown. User messages also render a `.markdown`
 * element (`<p className="markdown">`), so a bare `.markdown.first()` targets
 * the USER message. Scoping to the assistant message container is the only way
 * the streaming reply assertions are trustworthy.
 */
function assistantMarkdown(
  page: import('@playwright/test').Page
): ReturnType<import('@playwright/test').Page['locator']> {
  return page.locator('#messages .message-assistant .markdown').first()
}

/** Set the textarea value through the same native setter used by production input. */
async function setTextareaValue(page: import('@playwright/test').Page, value: string): Promise<void> {
  await page.evaluate(
    ({ selector, text }) => {
      const el = document.querySelector(selector) as HTMLTextAreaElement
      if (!el) throw new Error('Textarea not found')
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
      if (!nativeSetter) throw new Error('No native textarea setter')
      nativeSetter.call(el, text)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    },
    { selector: '.inputbar textarea, textarea[placeholder]', text: value }
  )
}

interface StreamingBlockInfo {
  id: string
  content: string
  status: string
}

/** Find the currently streaming assistant main-text block with growing content. */
async function findStreamingBlock(page: import('@playwright/test').Page): Promise<StreamingBlockInfo | null> {
  return page.evaluate(() => {
    const s = (window as any).store?.getState()
    if (!s?.messageBlocks?.entities) return null
    for (const block of Object.values(s.messageBlocks.entities) as any[]) {
      if (block?.type === 'main_text' && block?.status === 'streaming' && typeof block?.content === 'string') {
        return { id: block.id, content: block.content, status: block.status }
      }
    }
    return null
  })
}

// ---------------------------------------------------------------------------
// Cross-topic continuity helpers (this behavior only — no shared-harness change)
// ---------------------------------------------------------------------------

const CONTINUITY_DRAFT = 'DRAFT-A-keep-12345'
const CONTINUITY_ANCHOR_TOL = 12 // topic-scroll-save-restore OFFSET_TOL geometry

interface ContinuitySnapshot {
  scrollTop: number | null
  messageId: string | null
  intraRowOffset: number | null
  isAtBottom: boolean
}

interface ContinuitySample {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  distBottom: number
  /** Center-viewport anchor: the message under the viewport middle plus its intra-row offset. */
  centerAnchor: { id: string; offset: number } | null
  anchor: { found: boolean; height: number; offset: number | null; visibleHeight: number }
  snapshot: ContinuitySnapshot | null
}

/**
 * One atomic aggregate sample: live scroll geometry, the center-viewport
 * anchor, the requested row's geometry, and the committed route snapshot
 * (canonical `scroll:topic-<id>::main` key first, legacy topic key as the
 * schema-compat fallback — the same read topic-scroll-save-restore uses).
 * A single evaluate keeps every field on one geometry instant, so a failure
 * diag can distinguish a stale/bottom snapshot from live-geometry drift.
 */
async function readContinuitySample(
  page: import('@playwright/test').Page,
  topicId: string,
  anchorId: string | null
): Promise<ContinuitySample | null> {
  return page.evaluate(
    ({ topicId, anchorId }: { topicId: string; anchorId: string | null }) => {
      const cont = document.querySelector('#messages') as HTMLElement | null
      if (!cont) return null
      const cr = cont.getBoundingClientRect()
      const cy = cr.top + cr.height / 2
      let centerAnchor: { id: string; offset: number } | null = null
      for (const node of Array.from(document.querySelectorAll('[data-message-id]'))) {
        const r = (node as HTMLElement).getBoundingClientRect()
        if (r.top <= cy && r.bottom >= cy) {
          centerAnchor = {
            id: (node as HTMLElement).getAttribute('data-message-id')!,
            offset: Math.round(r.top - cr.top)
          }
          break
        }
      }
      let anchor = { found: false, height: 0, offset: null as number | null, visibleHeight: 0 }
      if (anchorId) {
        const el = document.querySelector(`#messages [data-message-id="${anchorId}"]`) as HTMLElement | null
        if (el && el.isConnected && window.getComputedStyle(el).display !== 'none') {
          const r = el.getBoundingClientRect()
          anchor = {
            found: true,
            height: r.height,
            offset: Math.round(r.top - cr.top),
            visibleHeight: Math.min(r.bottom, cr.bottom) - Math.max(r.top, cr.top)
          }
        }
      }
      let snapshot: ContinuitySnapshot | null = null
      for (const key of [`scroll:topic-${topicId}::main`, `scroll:topic-${topicId}`]) {
        const val = (window as any).keyv?.get(key)
        if (val && typeof val === 'object' && 'scrollTop' in val) {
          const rec = val as Record<string, unknown>
          snapshot = {
            scrollTop: typeof rec.scrollTop === 'number' && Number.isFinite(rec.scrollTop) ? rec.scrollTop : null,
            messageId:
              typeof rec.messageId === 'string' && rec.messageId.length > 0
                ? rec.messageId
                : typeof rec.anchorId === 'string'
                  ? rec.anchorId
                  : null,
            intraRowOffset:
              typeof rec.intraRowOffset === 'number' && Number.isFinite(rec.intraRowOffset) ? rec.intraRowOffset : null,
            isAtBottom: !!(rec.isAtBottom as boolean)
          }
          break
        }
      }
      return {
        scrollTop: cont.scrollTop,
        scrollHeight: cont.scrollHeight,
        clientHeight: cont.clientHeight,
        distBottom: cont.scrollHeight - cont.clientHeight - cont.scrollTop,
        centerAnchor,
        anchor,
        snapshot
      }
    },
    { topicId, anchorId }
  )
}

/**
 * Leave gate: after real wheel reading intent, wait until production has
 * COMMITTED a non-bottom route snapshot for the live viewport — the
 * topic-scroll-save-restore `waitForNonBottomSnapshot` contract, tightened
 * to this position: snapshot `isAtBottom === false` with a finite anchor
 * offset, live distance-from-bottom > 300px (that helper's non-bottom
 * bound), and the committed `scrollTop` matching the live `scrollTop`
 * within the same 12px geometry tolerance, so a stale bottom/default
 * snapshot can never satisfy it. The center anchor must additionally hold
 * the identical id+offset over 3 consecutive samples. Bounded poll; on
 * timeout the last aggregate sample is thrown as failure evidence.
 */
async function waitForCommittedReadingAnchor(
  page: import('@playwright/test').Page,
  topicId: string,
  timeoutMs = 15000
): Promise<{ anchor: { id: string; offset: number }; sample: ContinuitySample }> {
  const deadline = Date.now() + timeoutMs
  let stableCount = 0
  let stableKey = ''
  let last: ContinuitySample | null = null
  while (Date.now() < deadline) {
    last = await readContinuitySample(page, topicId, null)
    const snap = last?.snapshot
    const center = last?.centerAnchor
    const committed =
      !!last &&
      !!snap &&
      !snap.isAtBottom &&
      !!snap.messageId &&
      snap.intraRowOffset !== null &&
      snap.scrollTop !== null &&
      Math.abs(snap.scrollTop - last.scrollTop) <= CONTINUITY_ANCHOR_TOL &&
      last.distBottom > 300 &&
      !!center
    const key = center ? `${center.id}@${center.offset}` : ''
    if (committed && center) {
      if (key === stableKey) {
        stableCount++
      } else {
        stableKey = key
        stableCount = 1
      }
      if (stableCount >= 3) return { anchor: center, sample: last! }
    } else {
      stableKey = key
      stableCount = 0
    }
    await page.waitForTimeout(250)
  }
  const diag = JSON.stringify({ topicId, timeoutMs, last })
  console.log(`[E2E] Committed reading-anchor wait timed out: ${diag}`)
  throw new Error(`no committed non-bottom route snapshot matching live reading position: ${diag}`)
}

/**
 * Return gate: poll until the pre-leave center anchor is attached with
 * visible height > 0 AND its offset has converged to within the unchanged
 * 12px tolerance of the leave offset, holding the identical rounded offset
 * over 3 consecutive samples. A restore still in flight (placed/searching
 * intermediate geometry) therefore never satisfies the gate by timing luck,
 * while a stable-but-wrong position fails after the bounded poll with the
 * last aggregate geometry+snapshot sample as evidence — real drift and
 * probe timing stay distinguishable.
 */
async function waitForRestoredCenterAnchor(
  page: import('@playwright/test').Page,
  topicId: string,
  target: { id: string; offset: number },
  timeoutMs = 30000
): Promise<{ sample: ContinuitySample; polls: number }> {
  const deadline = Date.now() + timeoutMs
  let stableCount = 0
  let stableOffset: number | null = null
  let last: ContinuitySample | null = null
  let polls = 0
  while (Date.now() < deadline) {
    polls++
    last = await readContinuitySample(page, topicId, target.id)
    const offset = last?.anchor.offset
    const converged =
      !!last &&
      last.anchor.found &&
      last.anchor.visibleHeight > 0 &&
      offset !== null &&
      offset !== undefined &&
      Math.abs(offset - target.offset) <= CONTINUITY_ANCHOR_TOL
    if (converged && offset !== null) {
      if (offset === stableOffset) {
        stableCount++
      } else {
        stableOffset = offset
        stableCount = 1
      }
      if (stableCount >= 3) return { sample: last!, polls }
    } else {
      stableOffset = null
      stableCount = 0
    }
    await page.waitForTimeout(250)
  }
  const diag = JSON.stringify({ topicId, target, timeoutMs, polls, last })
  console.log(`[E2E] Restored-anchor convergence wait timed out: ${diag}`)
  throw new Error(`center anchor did not converge within ${CONTINUITY_ANCHOR_TOL}px over consecutive samples: ${diag}`)
}

/** Wait until a topic's newest assistant message and all its blocks reach terminal status. */
async function waitForAssistantTerminal(
  page: import('@playwright/test').Page,
  topicId: string,
  previousAssistantCount: number,
  timeout = 90000
): Promise<void> {
  await page.waitForFunction(
    ({ tid, prev }: { tid: string; prev: number }) => {
      const s = (window as any).store?.getState()
      if (!s) return false
      const ids = (s.messages.messageIdsByTopic || {})[tid] || []
      const ents = s.messages.entities || {}
      let count = 0
      for (const id of ids) {
        if (ents[id]?.role === 'assistant') count++
      }
      if (count <= prev) return false
      // Generation-terminal gate: loadingByTopic is generation-only since the
      // read/generation split; window-read settle is asserted explicitly below.
      if ((s.messages.loadingByTopic || {})[tid] === true) return false
      if (((s.messages.pendingWindowReadsByTopic || {})[tid] ?? []).length !== 0) return false
      let latest: any = null
      for (let i = ids.length - 1; i >= 0; i--) {
        if (ents[ids[i]]?.role === 'assistant') {
          latest = ents[ids[i]]
          break
        }
      }
      if (!latest || (latest.status !== 'success' && latest.status !== 'error')) return false
      const blocks = latest.blocks || []
      if (blocks.length === 0) return false
      const bents = (s.messageBlocks?.entities || {}) as Record<string, any>
      for (const b of blocks) {
        if (!bents[b] || (bents[b].status !== 'success' && bents[b].status !== 'error')) return false
      }
      return true
    },
    { tid: topicId, prev: previousAssistantCount },
    { timeout }
  )
}

// ---------------------------------------------------------------------------
// Background-completion helpers (resident-hit / evicted-miss return paths)
// ---------------------------------------------------------------------------

/** Type a draft with real keystrokes (composer edit) and submit via Enter. */
async function uiTypeAndSend(page: import('@playwright/test').Page, text: string): Promise<void> {
  await ensureComposerExpanded(page)
  const textarea = page.locator(`${COMPOSER_CONTAINER_SELECTOR} textarea`).first()
  await expect(textarea).toBeVisible({ timeout: 15000 })
  await expect(textarea).toBeEnabled({ timeout: 15000 })
  await textarea.click()
  await textarea.pressSequentially(text, { delay: 15 })
  await expect(textarea).toHaveValue(text, { timeout: 5000 })
  await textarea.press('Enter')
  await expect(textarea).toHaveValue('', { timeout: 10000 })
}

/** Wait until a topic owns more assistant messages than its seeded count (send started generation). */
async function waitForAssistantStarted(
  page: import('@playwright/test').Page,
  topicId: string,
  previousAssistantCount: number,
  timeout = 60000
): Promise<void> {
  await page.waitForFunction(
    ({ tid, prev }: { tid: string; prev: number }) => {
      const s = (window as any).store?.getState()
      if (!s) return false
      const ids = (s.messages.messageIdsByTopic || {})[tid] || []
      const ents = s.messages.entities || {}
      let count = 0
      for (const id of ids) {
        if (ents[id]?.role === 'assistant') count++
      }
      return count > prev
    },
    { tid: topicId, prev: previousAssistantCount },
    { timeout }
  )
}

/** Newest assistant main-text block of a topic: terminal/streaming status plus content length. */
async function readTopicStreamingBlock(
  page: import('@playwright/test').Page,
  topicId: string
): Promise<{ status: string; length: number } | null> {
  return page.evaluate((tid: string) => {
    const s = (window as any).store?.getState()
    if (!s) return null
    const ids: string[] = s.messages?.messageIdsByTopic?.[tid] ?? []
    const ents = s.messages?.entities ?? {}
    const blocks = s.messageBlocks?.entities ?? {}
    for (let i = ids.length - 1; i >= 0; i--) {
      const message = ents[ids[i]]
      if (message?.role !== 'assistant') continue
      const block = ((message.blocks as string[]) ?? [])
        .map((bid: string) => blocks[bid])
        .find((b: any) => b?.type === 'main_text')
      if (!block) return null
      return { status: block.status as string, length: typeof block.content === 'string' ? block.content.length : 0 }
    }
    return null
  }, topicId)
}

/** Poll until the topic's newest assistant block is actively streaming with substantial content. */
async function expectTopicStreamingWithContent(
  page: import('@playwright/test').Page,
  topicId: string,
  minLength = 200,
  timeout = 30000
): Promise<void> {
  await expect
    .poll(
      async () => {
        const block = await readTopicStreamingBlock(page, topicId)
        return block?.status === 'streaming' && block.length > minLength
      },
      { timeout }
    )
    .toBe(true)
}

/**
 * Shared background-completion preamble: send the XL slow stream on A, prove
 * A's newest block is streaming with content, leave to B, prove A is STILL
 * streaming with content now that B is active, then edit + send on B and
 * prove both product requests reached the mock.
 */
async function sendSlowStreamOnAAndSendOnB(
  page: import('@playwright/test').Page,
  args: { topicA: string; topicB: string; seededAssistantsA: number; aUserText: string; bText: string }
): Promise<void> {
  const seqBeforeA = getRequestSequence()
  await uiSendMessage(page, args.aUserText)
  await waitForAssistantStarted(page, args.topicA, args.seededAssistantsA)
  await expectTopicStreamingWithContent(page, args.topicA)
  await expect.poll(() => findProductRequestAfter(seqBeforeA), { timeout: 15000 }).not.toBeNull()
  const reqA = findProductRequestAfter(seqBeforeA)
  expect(reqA!.parsed).toEqual(expect.objectContaining({ model: MODEL, stream: true }))

  await activateTopic(page, args.topicB, 4)
  // Premise: with B active, A must still be streaming with content already
  // accumulated — the background-completion claim starts from here.
  await expectTopicStreamingWithContent(page, args.topicA)

  const seqBeforeB = getRequestSequence()
  await uiTypeAndSend(page, args.bText)
  await waitForAssistantStarted(page, args.topicB, 2)
  await expect.poll(() => findProductRequestAfter(seqBeforeB), { timeout: 15000 }).not.toBeNull()
  const reqB = findProductRequestAfter(seqBeforeB)
  expect(reqB!.parsed).toEqual(expect.objectContaining({ model: MODEL, stream: true }))
}

/**
 * Wait for A to complete with the route still on B (never switched back),
 * then for B to complete; returns the pre-return resident snapshot of A.
 */
async function waitForBackgroundCompletion(
  page: import('@playwright/test').Page,
  args: { topicA: string; topicB: string; seededAssistantsA: number }
): Promise<ResidentSnapshot> {
  await waitForAssistantTerminal(page, args.topicA, args.seededAssistantsA, 120000)
  const whileAway = await readResidentSnapshot(page, args.topicA)
  expect(whileAway).not.toBeNull()
  expect(whileAway!.currentTopicId).toBe(args.topicB)
  await waitForAssistantTerminal(page, args.topicB, 2)
  return whileAway!
}

interface ResidentSnapshot {
  residentTopic: boolean
  chatData: boolean
  segments: boolean
  applicabilityGeneration: number
  windowCompleteness: {
    hasMoreBefore: boolean
    hasMoreAfter: boolean
    route: string | null
    routeGeneration?: number
    oldestMessageId?: string
    newestMessageId?: string
  } | null
  hasIndex: boolean
  loadedCount: number
  firstLoadedId: string | null
  lastLoadedId: string | null
  loading: boolean
  pendingWindowReads: number
  currentTopicId: string | null
}

/** One store read of the resident-registry entry, loaded index, and retained window boundary. */
async function readResidentSnapshot(
  page: import('@playwright/test').Page,
  topicId: string
): Promise<ResidentSnapshot | null> {
  return page.evaluate((tid: string) => {
    const s = (window as any).store?.getState()
    if (!s) return null
    const entry = s.residentRegistry?.entries?.[tid]
    const ids = s.messages?.messageIdsByTopic?.[tid]
    const loadedIds: string[] = Array.isArray(ids) ? ids : []
    return {
      residentTopic: !!entry?.residentTopic,
      chatData: !!entry?.chatData,
      segments: !!entry?.segments,
      applicabilityGeneration: entry?.applicabilityGeneration ?? 0,
      windowCompleteness: entry?.windowCompleteness ?? null,
      hasIndex: Array.isArray(ids),
      loadedCount: loadedIds.length,
      firstLoadedId: loadedIds[0] ?? null,
      lastLoadedId: loadedIds[loadedIds.length - 1] ?? null,
      loading: s.messages?.loadingByTopic?.[tid] === true,
      pendingWindowReads: ((s.messages?.pendingWindowReadsByTopic || {})[tid] ?? []).length,
      currentTopicId: s.messages?.currentTopicId ?? null
    }
  }, topicId)
}

/**
 * Poll until the topic is jointly resident with its retained window boundary
 * published (the activation-settle fact), and return that snapshot. On
 * timeout the last observed snapshot is thrown as failure evidence.
 */
async function waitForResidentSnapshot(
  page: import('@playwright/test').Page,
  topicId: string,
  timeoutMs = 30000
): Promise<ResidentSnapshot> {
  const deadline = Date.now() + timeoutMs
  let last: ResidentSnapshot | null = null
  while (Date.now() < deadline) {
    last = await readResidentSnapshot(page, topicId)
    if (last?.residentTopic && last.chatData && last.segments && last.windowCompleteness) return last
    await page.waitForTimeout(250)
  }
  throw new Error(`resident snapshot never published for ${topicId}: ${JSON.stringify(last)}`)
}

interface TerminalPair {
  userMessageId: string
  assistantMessageId: string
  assistantBlockId: string
  userContent: string | null
  assistantContent: string | null
  assistantMessageStatus: string | null
  assistantBlockStatus: string | null
}

/** The newest user→assistant pair in a topic projection with exact contents and terminal statuses. */
async function readTerminalPair(page: import('@playwright/test').Page, topicId: string): Promise<TerminalPair | null> {
  return page.evaluate((tid: string) => {
    const s = (window as any).store?.getState()
    if (!s) return null
    const ids: string[] = s.messages?.messageIdsByTopic?.[tid] ?? []
    const ents = s.messages?.entities ?? {}
    const blocks = s.messageBlocks?.entities ?? {}
    let assistantIdx = -1
    for (let i = ids.length - 1; i >= 0; i--) {
      if (ents[ids[i]]?.role === 'assistant') {
        assistantIdx = i
        break
      }
    }
    if (assistantIdx < 0) return null
    const assistant = ents[ids[assistantIdx]]
    let user: any = null
    for (let i = assistantIdx - 1; i >= 0; i--) {
      if (ents[ids[i]]?.role === 'user') {
        user = ents[ids[i]]
        break
      }
    }
    if (!user) return null
    const mainTextBlock = (ownerBlocks: unknown) =>
      ((ownerBlocks as string[]) ?? []).map((bid: string) => blocks[bid]).find((b: any) => b?.type === 'main_text')
    const assistantBlock = mainTextBlock(assistant.blocks)
    const userBlock = mainTextBlock(user.blocks)
    if (!assistantBlock) return null
    return {
      userMessageId: user.id,
      assistantMessageId: assistant.id,
      assistantBlockId: assistantBlock.id,
      userContent: userBlock?.content ?? null,
      assistantContent: assistantBlock.content ?? null,
      assistantMessageStatus: assistant.status ?? null,
      assistantBlockStatus: assistantBlock.status ?? null
    }
  }, topicId)
}

function escSql(value: string): string {
  return value.replace(/'/g, "''")
}

/**
 * Post-exit SQLite agreement: close the app, let the WAL flush (canonical
 * settle), then prove the authoritative rows for the exact pair captured
 * from the UI/store — ids, contents, terminal statuses, and the topic's
 * total message count. Only fixed labels/counts are logged, never content.
 */
async function verifyTopicPairInSqliteAfterClose(args: {
  electronApp: { close: () => Promise<void> }
  topicId: string
  pair: TerminalPair
  expectedUserContent: string
  expectedAssistantContent: string
  expectedMessageCount: number
}): Promise<void> {
  const chatDbPath = getChatDbPath()
  expect(chatDbPath).not.toBeNull()
  await args.electronApp.close()
  await new Promise((resolve) => setTimeout(resolve, 3000))
  expect(fs.existsSync(chatDbPath!)).toBe(true)
  const pairIds = `'${escSql(args.pair.userMessageId)}','${escSql(args.pair.assistantMessageId)}'`
  const joinSql =
    `SELECT m.id AS message_id, m.topic_id AS topic_id, m.role AS role, ` +
    `m.status AS message_status, b.id AS block_id, b.type AS block_type, ` +
    `b.content AS content, b.status AS block_status ` +
    `FROM messages m JOIN message_blocks b ON b.message_id = m.id ` +
    `WHERE m.topic_id = '${escSql(args.topicId)}' AND m.id IN (${pairIds}) ` +
    `ORDER BY m.sort_order, b.sort_order`
  const joined = queryChatDbViaElectron(chatDbPath!, joinSql)
  if (!joined.ok) throw new Error(`SQLite pair query failed: ${joined.code}`)
  const rows = joined.rows as any[]
  expect(rows.length).toBe(2)
  const userRow = rows.find((r) => r.message_id === args.pair.userMessageId)
  const assistantRow = rows.find((r) => r.message_id === args.pair.assistantMessageId)
  expect(userRow).toBeDefined()
  expect(userRow.topic_id).toBe(args.topicId)
  expect(userRow.role).toBe('user')
  expect(userRow.block_type).toBe('main_text')
  expect(userRow.content).toBe(args.expectedUserContent)
  expect(assistantRow).toBeDefined()
  expect(assistantRow.topic_id).toBe(args.topicId)
  expect(assistantRow.role).toBe('assistant')
  expect(assistantRow.block_id).toBe(args.pair.assistantBlockId)
  expect(assistantRow.block_type).toBe('main_text')
  expect(assistantRow.content).toBe(args.expectedAssistantContent)
  expect(assistantRow.message_status).toBe('success')
  expect(assistantRow.block_status).toBe('success')
  const countResult = queryChatDbViaElectron(
    chatDbPath!,
    `SELECT COUNT(*) AS n FROM messages WHERE topic_id = '${escSql(args.topicId)}'`
  )
  if (!countResult.ok) throw new Error(`SQLite count query failed: ${countResult.code}`)
  expect((countResult.rows as any[])[0].n).toBe(args.expectedMessageCount)
  console.log(
    `[E2E] SQLite pair verified: topic=${args.topicId} messages=${args.expectedMessageCount} ` +
      `user=${args.pair.userMessageId} assistant=${args.pair.assistantMessageId}`
  )
}
// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

test.describe('Streaming responsiveness (LOCK-004)', () => {
  test('long slow stream keeps scroll/input responsive and completes with exact content', async ({ mainWindow }) => {
    test.setTimeout(180000)
    const page = mainWindow
    clearRequestLog()

    // ═══════════════════════════════════════════════════════════════════
    // 1. SEND — real UI → production pipeline → slow mock stream
    // ═══════════════════════════════════════════════════════════════════
    await uiSendMessage(page, `seeded slow stream ${SLOW_STREAM_MARKER}`)

    // The slow stream must be actively streaming with substantial content —
    // enough that the rendered message overflows the chat viewport so the
    // scroll interaction is measurable mid-stream. The threshold is kept low
    // (interaction starts early) so the mid-stream interaction window has a
    // comfortable margin before the stream completes.
    await page.waitForFunction(
      () => {
        const s = (window as any).store?.getState()
        if (!s?.messageBlocks?.entities) return false
        for (const block of Object.values(s.messageBlocks.entities) as any[]) {
          if (block?.type === 'main_text' && block?.status === 'streaming' && block?.content?.length > 2000) {
            return true
          }
        }
        return false
      },
      undefined,
      { timeout: 30000 }
    )

    // Mock request evidence: product-originated streaming request.
    const productReq: MockRequestEntry | null = findProductRequest()
    expect(productReq).not.toBeNull()
    expect(productReq!.parsed).toEqual(expect.objectContaining({ model: MODEL, stream: true }))

    // Rendered Markdown is progressing while streaming (bounded cadence keeps
    // the parsed content advancing, not frozen until completion). Scoped to the
    // assistant message: `.markdown.first()` would target the user message.
    await expect(assistantMarkdown(page)).toContainText('Slow stream started', { timeout: 15000 })

    // ═══════════════════════════════════════════════════════════════════
    // 2. SCROLL INTERACTION DURING STREAMING
    // ═══════════════════════════════════════════════════════════════════
    const messagesBox = await page.locator('#messages').boundingBox()
    expect(messagesBox).not.toBeNull()
    await page.mouse.move(messagesBox!.x + messagesBox!.width / 2, messagesBox!.y + messagesBox!.height / 2)

    const scrollBefore = await page.locator('#messages').evaluate((el) => el.scrollTop)
    // The chat viewport is a normal-flow container: scrollTop sh - ch is the
    // bottom (newest content). Scrolling UP (negative deltaY) moves through
    // the message history while the response is still streaming — the natural
    // gesture for reviewing earlier content mid-stream. A positive delta would
    // scroll toward the already-reached bottom and produce no movement.
    // The assertion is a magnitude change.
    await page.mouse.wheel(0, -1500)
    await page.waitForTimeout(200)
    const scrollAfter = await page.locator('#messages').evaluate((el) => el.scrollTop)
    expect(Math.abs(scrollAfter - scrollBefore)).toBeGreaterThan(0)
    console.log(`[E2E] Scroll during streaming: scrollTop ${scrollBefore} -> ${scrollAfter}`)

    // ═══════════════════════════════════════════════════════════════════
    // 3. INPUT INTERACTION DURING STREAMING
    // ═══════════════════════════════════════════════════════════════════
    // Composer may have collapsed (outside-canvas pointer collapses the island).
    await ensureComposerExpanded(page)
    const textarea = page.locator('.inputbar textarea, textarea[placeholder]').first()
    await textarea.click()
    await setTextareaValue(page, 'interaction-during-stream')
    await expect(textarea).toHaveValue('interaction-during-stream', { timeout: 5000 })
    // Clear it back so no stray draft is left.
    await setTextareaValue(page, '')
    await expect(textarea).toHaveValue('', { timeout: 5000 })

    // ═══════════════════════════════════════════════════════════════════
    // 4. PROVE INTERACTIONS HAPPENED BEFORE COMPLETION
    // ═══════════════════════════════════════════════════════════════════
    const midStream = await findStreamingBlock(page)
    expect(midStream).not.toBeNull()
    expect(midStream!.status).toBe('streaming')
    expect(midStream!.content).not.toContain('tail-marker-END')
    console.log(`[E2E] Interactions completed while still streaming: ${midStream!.content.length} chars in`)

    // ═══════════════════════════════════════════════════════════════════
    // 4b. S3.3 LAYER CONTRACT — simultaneous history/live, single host, no duplicate/missing (mid-stream)
    // ═══════════════════════════════════════════════════════════════════
    await expect(page.locator('#messages')).toHaveCount(1)
    const midLayerKinds = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-layer-kind]')).map((el) =>
        el.getAttribute('data-layer-kind')
      )
    )
    expect(midLayerKinds).toContain('history')
    expect(midLayerKinds).toContain('live')
    console.log(`[E2E] Mid-stream layer kinds: ${midLayerKinds.join(',')}`)

    const midStableGroups = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-stable-group-id]')).map((el) =>
        el.getAttribute('data-stable-group-id')
      )
    )
    expect(midStableGroups.length).toBeGreaterThan(1)
    expect(new Set(midStableGroups).size).toBe(midStableGroups.length)
    const midMessageIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-message-id]')).map(
        (el) => el.getAttribute('data-message-id')!
      )
    )
    expect(new Set(midMessageIds).size).toBe(midMessageIds.length)
    // No duplicate/missing: groups and messages counts align with rendered uniqueness
    console.log(`[E2E] Mid-stream groups=${midStableGroups.length} messages=${midMessageIds.length}`)

    // Capture mid-stream history stable id for final transition check
    const midHistoryStableIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-layer-kind="history"][data-stable-group-id]')).map(
        (el) => el.getAttribute('data-stable-group-id')!
      )
    )
    expect(midHistoryStableIds.length).toBeGreaterThan(0)

    // ═══════════════════════════════════════════════════════════════════
    // 5. COMPLETION — exact final content, no truncation
    // ═══════════════════════════════════════════════════════════════════
    const expectedReply = getSlowStreamReply(MODEL)

    // Redux: the block content must equal the exact full deterministic reply.
    await page.waitForFunction(
      (expected) => {
        const s = (window as any).store?.getState()
        if (!s?.messageBlocks?.entities) return false
        for (const block of Object.values(s.messageBlocks.entities) as any[]) {
          if (block?.type === 'main_text' && block?.content === expected && block?.status === 'success') {
            return true
          }
        }
        return false
      },
      expectedReply,
      { timeout: 30000 }
    )

    const finalBlock = await page.evaluate((expected) => {
      const s = (window as any).store.getState()
      for (const block of Object.values(s.messageBlocks.entities) as any[]) {
        if (block?.type === 'main_text' && block?.content === expected) {
          return { content: block.content, status: block.status, length: block.content.length }
        }
      }
      return null
    }, expectedReply)
    expect(finalBlock).not.toBeNull()
    expect(finalBlock!.status).toBe('success')
    expect(finalBlock!.content).toBe(expectedReply)

    // Rendered UI: the exact tail of the stream is present in the final
    // rendered Markdown (LOCK-001 — final content complete, no truncation).
    // Assistant-scoped: the user message's own `.markdown` element must not be
    // mistaken for the streaming reply.
    const markdown = assistantMarkdown(page)
    await expect(markdown).toContainText('tail-marker-END', { timeout: 10000 })
    await expect(markdown).toContainText(`paragraph-${149}`, { timeout: 10000 })

    // ═══════════════════════════════════════════════════════════════════
    // 6. S3.3 FINAL LIVE→HISTORY TRANSITION — single stable host, all history, history DOM preserved
    // ═══════════════════════════════════════════════════════════════════
    await expect(page.locator('#messages')).toHaveCount(1)
    const finalLayerKinds = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-layer-kind]')).map((el) =>
        el.getAttribute('data-layer-kind')
      )
    )
    // After completion the streaming tail must have transitioned to history; no live markers remain
    expect(finalLayerKinds.length).toBeGreaterThan(0)
    expect(finalLayerKinds.every((k) => k === 'history')).toBe(true)
    console.log(`[E2E] Final layer kinds: ${finalLayerKinds.join(',')}`)

    const finalStableGroups = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-stable-group-id]')).map((el) =>
        el.getAttribute('data-stable-group-id')
      )
    )
    expect(new Set(finalStableGroups).size).toBe(finalStableGroups.length)
    // Mid-stream history groups must still be present with same stable ids (no remount-loss)
    for (const hid of midHistoryStableIds) {
      expect(finalStableGroups).toContain(hid)
    }
    const finalMessageIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-message-id]')).map(
        (el) => el.getAttribute('data-message-id')!
      )
    )
    expect(new Set(finalMessageIds).size).toBe(finalMessageIds.length)
    console.log(`[E2E] Final groups=${finalStableGroups.length} messages=${finalMessageIds.length}`)
  })

  /**
   * Streaming cross-topic continuity — the generation belongs to the dialogue.
   *
   * A seeded scrollable topic streams an XL reply (~18s deterministic window);
   * leaving mid-stream for another topic keeps A alive (no cancel/error) while
   * B stays fully usable, and returning to A restores position + full content.
   * The shared single-instance Inputbar keeps the A draft across the switch
   * itself; B's own send consumes the box, so the return shows the post-B-send
   * state with no B-text leak — per-topic draft restore is NOT claimed.
   *
   * Evidence classes: real UI gestures (sidebar clicks, Enter send,
   * pressSequentially draft, wheel scroll), mock request log (one streaming
   * product request per send), Redux terminal/block facts, rendered Markdown
   * tail. Seams only: existing selectors, store introspection, established
   * seed helpers. No profile/metadata/performance counters.
   */
  test('streaming continues across topic leave and return with position and content intact', async ({ mainWindow }) => {
    test.setTimeout(300000)
    const page = mainWindow
    clearRequestLog()

    // ═══════════════════════════════════════════════════════════════════
    // 1. SEED — A scrollable (40) + B small (4) via Main authority, real open
    // ═══════════════════════════════════════════════════════════════════
    const assistantId = await prepareAssistant(page, 200)
    const topicA = 'stream-leave-A'
    const topicB = 'stream-leave-B'
    const seedA = await seedSourceTopic(page, {
      assistantId,
      topicId: topicA,
      name: 'stream-leave-A',
      total: 40,
      messageIdForIndex: (i: number) => letterMessageId(topicA, i),
      contentPrefix: 'leave-a-body-',
      contentForIndex: (i: number) => `leave-a-body-${pad(i, 5)} ${'deterministic scrollable filler words '.repeat(40)}`
    })
    const seedB = await seedSmallTopic(page, assistantId, topicB, 'stream-leave-B')
    expect(seedA.length).toBe(40)
    expect(seedB.length).toBe(4)
    await activateTopic(page, topicA, 40)

    // ═══════════════════════════════════════════════════════════════════
    // 2. XL SEND on A — real UI; Enter consumes; keyboard draft right after
    // ═══════════════════════════════════════════════════════════════════
    const seqBeforeA = getRequestSequence()
    await uiSendMessage(page, `xl continuity probe ${EXTENDED_SLOW_STREAM_MARKER}`)
    await ensureComposerExpanded(page)
    const textarea = page.locator(`${COMPOSER_CONTAINER_SELECTOR} textarea`).first()
    await expect(textarea).toBeVisible({ timeout: 15000 })
    await expect(textarea).toBeEnabled({ timeout: 15000 })
    await expect(textarea).toHaveValue('', { timeout: 10000 })
    await textarea.pressSequentially(CONTINUITY_DRAFT, { delay: 15 })
    await expect(textarea).toHaveValue(CONTINUITY_DRAFT, { timeout: 5000 })

    // ═══════════════════════════════════════════════════════════════════
    // 3. STREAM START + product request evidence
    // ═══════════════════════════════════════════════════════════════════
    await page.waitForFunction(
      ({ tid, prev }: { tid: string; prev: number }) => {
        const s = (window as any).store?.getState()
        if (!s) return false
        const ids = (s.messages.messageIdsByTopic || {})[tid] || []
        let count = 0
        for (const id of ids) {
          if (s.messages.entities[id]?.role === 'assistant') count++
        }
        if (count > prev) return true
        for (const b of Object.values(s.messageBlocks.entities) as any[]) {
          if (b?.type === 'main_text' && b?.status === 'streaming') return true
        }
        return false
      },
      { tid: topicA, prev: 20 },
      { timeout: 60000 }
    )
    const reqA = findProductRequestAfter(seqBeforeA)
    expect(reqA).not.toBeNull()
    expect(reqA!.parsed).toEqual(expect.objectContaining({ model: MODEL, stream: true }))

    // ═══════════════════════════════════════════════════════════════════
    // 4. READ UPWARD — real wheel, center-viewport stable anchor
    // ═══════════════════════════════════════════════════════════════════
    const messagesBox = await page.locator('#messages').boundingBox()
    expect(messagesBox).not.toBeNull()
    await page.mouse.move(messagesBox!.x + messagesBox!.width / 2, messagesBox!.y + messagesBox!.height / 2)
    for (let i = 0; i < 3; i++) {
      await page.mouse.wheel(0, -900)
      await page.waitForTimeout(300)
    }
    // Leave gate: the live center read alone is not a restore target — wait
    // until the real wheel intent has committed a non-bottom route snapshot
    // for this exact live position (topic-scroll-save-restore pattern), then
    // take the anchor from that converged sample.
    const committed = await waitForCommittedReadingAnchor(page, topicA)
    const anchor = committed.anchor
    console.log(
      `[E2E] Leave anchor: ${anchor!.id} offset=${anchor!.offset} committedSnapshot=${JSON.stringify(committed.sample.snapshot)} liveScrollTop=${Math.round(committed.sample.scrollTop)} distBottom=${Math.round(committed.sample.distBottom)}`
    )

    // ═══════════════════════════════════════════════════════════════════
    // 5. LEAVE to B — real sidebar; route + DOM + draft preserved by switch
    // ═══════════════════════════════════════════════════════════════════
    await activateTopic(page, topicB, 4)
    await expect(page.locator(`#messages [data-message-id="${seedB[seedB.length - 1]}"]`)).toBeAttached({
      timeout: 10000
    })
    // Single shared Inputbar (no topic key): the A draft survives the switch itself.
    await expect(textarea).toHaveValue(CONTINUITY_DRAFT, { timeout: 5000 })

    // ═══════════════════════════════════════════════════════════════════
    // 6. B SEND — real send; wait only for B streaming START (not terminal):
    // the overlap claim below needs the early return while A still streams.
    // ═══════════════════════════════════════════════════════════════════
    const seqBeforeB = getRequestSequence()
    await uiSendMessage(page, 'b-quick-hello')
    await expect(textarea).toHaveValue('', { timeout: 10000 })
    await page.waitForFunction(
      ({ tid, prev }: { tid: string; prev: number }) => {
        const s = (window as any).store?.getState()
        if (!s) return false
        const ids = (s.messages.messageIdsByTopic || {})[tid] || []
        let count = 0
        for (const id of ids) {
          if (s.messages.entities[id]?.role === 'assistant') count++
        }
        return count > prev
      },
      { tid: topicB, prev: 2 },
      { timeout: 60000 }
    )
    const reqB = findProductRequestAfter(seqBeforeB)
    expect(reqB).not.toBeNull()
    expect(reqB!.parsed).toEqual(expect.objectContaining({ model: MODEL, stream: true }))

    // ═══════════════════════════════════════════════════════════════════
    // 6b. EARLY RETURN to A while A still streams — read/generation overlap.
    // Read-settled gate only (never generation): the shared activateTopic
    // helper waits for generation end, so the route click + explicit gates
    // are inline here. No fixed sleep: store/DOM predicates only.
    // ═══════════════════════════════════════════════════════════════════
    const backToA = page.locator(`[data-testid="topic-item"][data-topic-id="${topicA}"]`).first()
    await backToA.waitFor({ state: 'visible', timeout: 15000 })
    await backToA.click()
    await page.waitForFunction(
      ({ tid, min }: { tid: string; min: number }) => {
        const s = (window as any).store?.getState()
        if (!s) return false
        const ids = (s.messages.messageIdsByTopic || {})[tid] || []
        if (!Array.isArray(ids) || ids.length < min) return false
        // Read settled (pending window-read identities drained) while
        // generation may still run — the split in one predicate pair.
        return ((s.messages.pendingWindowReadsByTopic || {})[tid] ?? []).length === 0
      },
      { tid: topicA, min: 42 },
      { timeout: 30000 }
    )
    await expect(page.locator(`#messages [data-message-id="${anchor!.id}"]`)).toBeAttached({ timeout: 10000 })
    // Split assertion on the live store: generation ongoing AND read settled.
    const overlap = await page.evaluate((tid: string) => {
      const s = (window as any).store.getState()
      return {
        generating: s.messages.loadingByTopic?.[tid] === true,
        readSettled: ((s.messages.pendingWindowReadsByTopic || {})[tid] ?? []).length === 0
      }
    }, topicA)
    expect(overlap.generating).toBe(true)
    expect(overlap.readSettled).toBe(true)
    console.log(`[E2E] Early-return overlap: A generating with read settled`)
    // DOM readable while generating: seed content present and Stop offered.
    await expect(page.locator('#messages .message-assistant .markdown').first()).toContainText('leave-a-body-', {
      timeout: 10000
    })
    // Composer may collapse on route return; expand via production gesture before Stop gate.
    await ensureComposerExpanded(page)
    await expect(page.getByTestId('stop-generation-button')).toBeVisible({ timeout: 15000 })

    // ═══════════════════════════════════════════════════════════════════
    // 7. RETURN SETTLES — anchor drift in tolerance; B terminal from any route
    // ═══════════════════════════════════════════════════════════════════
    // Return gate: poll until the anchor is attached with visible height
    // > 0 and its center offset has converged within the unchanged 12px
    // tolerance, stable over consecutive samples — never a single probe of
    // possibly in-flight restore geometry.
    const restored = await waitForRestoredCenterAnchor(page, topicA, anchor!)
    const anchorOffsetAfter = restored.sample.anchor.offset
    expect(restored.sample.anchor.found).toBe(true)
    expect(restored.sample.anchor.visibleHeight).toBeGreaterThan(0)
    expect(anchorOffsetAfter).not.toBeNull()
    expect(Math.abs(anchorOffsetAfter! - anchor!.offset)).toBeLessThanOrEqual(CONTINUITY_ANCHOR_TOL)
    console.log(
      `[E2E] Restored anchor converged: id=${anchor!.id} leaveOffset=${anchor!.offset} returnOffset=${anchorOffsetAfter} polls=${restored.polls} snapshot=${JSON.stringify(restored.sample.snapshot)} liveScrollTop=${Math.round(restored.sample.scrollTop)} distBottom=${Math.round(restored.sample.distBottom)}`
    )
    // Shared-input semantics: B's own send consumed the box; no B text leaks into A.
    await expect(textarea).toHaveValue('', { timeout: 5000 })
    // B completes in the background (store predicate, route-independent).
    await waitForAssistantTerminal(page, topicB, 2)

    // ═══════════════════════════════════════════════════════════════════
    // 8. A COMPLETES — exact full XL reply in store blocks + rendered tail
    // ═══════════════════════════════════════════════════════════════════
    const expectedXL = getExtendedSlowStreamReply(MODEL)
    await page.waitForFunction(
      (expected) => {
        const s = (window as any).store?.getState()
        if (!s?.messageBlocks?.entities) return false
        for (const block of Object.values(s.messageBlocks.entities) as any[]) {
          if (block?.type === 'main_text' && block?.content === expected && block?.status === 'success') {
            return true
          }
        }
        return false
      },
      expectedXL,
      { timeout: 120000 }
    )
    const lastAssistantMarkdown = page.locator('#messages .message-assistant .markdown').last()
    await expect(lastAssistantMarkdown).toContainText('tail-marker-END', { timeout: 15000 })

    // ═══════════════════════════════════════════════════════════════════
    // 9. SCROLL TO BOTTOM — final message renders the tail at the bottom
    // ═══════════════════════════════════════════════════════════════════
    const bottomBox = await page.locator('#messages').boundingBox()
    expect(bottomBox).not.toBeNull()
    await page.mouse.move(bottomBox!.x + bottomBox!.width / 2, bottomBox!.y + bottomBox!.height / 2)
    let bottomState: {
      atBottom: boolean
      hasTail: boolean
      bottomEdge: number
      unobscuredBottom: number
      visibleTailGap: number
    } | null = null
    // Convergent wheel-down: a fixed 12-iteration budget proved flaky (the
    // leave/return restore lands the anchor at run-varying offsets, so the
    // distance to the bottom varies). Keep wheeling while the viewport moves
    // and stop as soon as the real bottom predicate holds. Two consecutive
    // identical scrollTop reads mean the container is clamped at a physical
    // edge — at the true bottom atBottom is definitionally true, so stopping
    // elsewhere fails honestly instead of burning the remaining budget.
    let lastScrollTop = -1
    let settledReads = 0
    for (let i = 0; i < 40; i++) {
      await page.mouse.wheel(0, 1200)
      await page.waitForTimeout(300)
      const read = await page.evaluate(() => {
        const cont = document.querySelector('#messages')
        if (!cont) return null
        const max = cont.scrollHeight - cont.clientHeight
        const nodes = Array.from(document.querySelectorAll('#messages .message-assistant .markdown'))
        if (nodes.length === 0) return null
        const last = nodes[nodes.length - 1] as HTMLElement
        const r = last.getBoundingClientRect()
        const vr = cont.getBoundingClientRect()
        return {
          atBottom: cont.scrollTop >= max - 100,
          hasTail: (last.textContent || '').includes('tail-marker-END'),
          bottomEdge: Math.round(r.bottom - vr.bottom),
          tailBottom: r.bottom,
          containerBottom: vr.bottom,
          rawInset: window.getComputedStyle(cont).getPropertyValue('--composer-tail-inset'),
          scrollTop: cont.scrollTop
        }
      })
      if (!read) continue
      // The floating composer overlay covers the container's bottom strip, so
      // the tail gap is measured against the unobscured band edge (the same
      // --composer-tail-inset source production reads off #messages), never
      // the raw container rect bottom. Fail-closed inset 0 === legacy metric.
      const unobscuredBottom = resolveUnobscuredBottom(read.containerBottom, parseComposerTailInsetPx(read.rawInset))
      const visibleTailGap = tailGapToUnobscuredBand(read.tailBottom, unobscuredBottom)
      bottomState = {
        atBottom: read.atBottom,
        hasTail: read.hasTail,
        bottomEdge: read.bottomEdge,
        unobscuredBottom,
        visibleTailGap
      }
      if (bottomState.atBottom && bottomState.hasTail && Math.abs(bottomState.visibleTailGap) <= TAIL_GAP_TOLERANCE_PX)
        break
      if (read.scrollTop === lastScrollTop) {
        settledReads += 1
        if (settledReads >= 2) break
      } else {
        settledReads = 0
      }
      lastScrollTop = read.scrollTop
    }
    expect(bottomState?.atBottom).toBe(true)
    expect(bottomState?.hasTail).toBe(true)
    expect(Math.abs(bottomState!.visibleTailGap)).toBeLessThanOrEqual(TAIL_GAP_TOLERANCE_PX)
    console.log(
      `[E2E] Leave-return continuity: anchor=${anchor!.id} drift<=${CONTINUITY_ANCHOR_TOL}px tail bottom edge=${bottomState!.bottomEdge}px unobscured bottom=${Math.round(bottomState!.unobscuredBottom)}px visible tail gap=${Math.round(bottomState!.visibleTailGap)}px`
    )
  })

  /**
   * Stop a slow stream, then immediately send again on the same topic.
   *
   * The real stop-generation button aborts the XL slow stream mid-flight:
   * the partial assistant block must land in `paused` with its content
   * frozen over a bounded interval, and a new ordinary message sent right
   * after must still succeed exactly (user row + exact mock reply) on the
   * same topic while the stopped block stays bit-for-bit unchanged.
   *
   * Evidence classes: real UI gestures (Enter send, real stop-button click),
   * mock request log for the second turn, Redux block/message facts for both
   * turns, rendered Markdown for both assistant rows.
   */
  test('stopping a slow stream pauses it and the next ordinary send succeeds on the same topic', async ({
    mainWindow
  }) => {
    test.setTimeout(120000)
    const page = mainWindow
    clearRequestLog()
    const SECOND_TEXT = 'after-stop ordinary reply check'
    const EXPECTED_SECOND_REPLY = `[Mock ${MODEL}] You said: "${SECOND_TEXT}"`

    // 1. SEND the XL slow stream and wait for a real partial block.
    await uiSendMessage(page, `stop probe ${EXTENDED_SLOW_STREAM_MARKER}`)
    await expect(page.getByTestId('stop-generation-button')).toBeVisible({ timeout: 15000 })
    await page.waitForFunction(
      () => {
        const s = (window as any).store?.getState()
        if (!s?.messageBlocks?.entities) return false
        for (const block of Object.values(s.messageBlocks.entities) as any[]) {
          if (
            block?.type === 'main_text' &&
            block?.status === 'streaming' &&
            typeof block?.content === 'string' &&
            block.content.length > 200
          ) {
            return true
          }
        }
        return false
      },
      undefined,
      { timeout: 30000 }
    )
    const streaming = await findStreamingBlock(page)
    expect(streaming).not.toBeNull()
    const stoppedBlockId = streaming!.id
    const readStoppedBlock = () =>
      page.evaluate((blockId: string) => {
        const s = (window as any).store?.getState()
        const block = s?.messageBlocks?.entities?.[blockId]
        if (!block) return null
        const message = s?.messages?.entities?.[block.messageId]
        return {
          content: block.content as string,
          blockStatus: block.status as string,
          messageStatus: message?.status as string | undefined,
          topicId: message?.topicId as string
        }
      }, stoppedBlockId)

    // 2. STOP via the real button; the partial block must land paused.
    await ensureComposerExpanded(page)
    await page.getByTestId('stop-generation-button').click()
    await page.waitForFunction(
      (blockId: string) => {
        const s = (window as any).store?.getState()
        return s?.messageBlocks?.entities?.[blockId]?.status === 'paused'
      },
      stoppedBlockId,
      { timeout: 30000 }
    )
    const paused = await readStoppedBlock()
    expect(paused).not.toBeNull()
    // The abort terminal pauses the BLOCK; the assistant MESSAGE maps to
    // success on abort (see baseCallbacks onError abort mapping).
    expect(paused!.blockStatus).toBe('paused')
    expect(paused!.content.length).toBeGreaterThan(200)
    expect(paused!.content).not.toContain('tail-marker-END')
    const pausedContent = paused!.content
    const topicId = paused!.topicId
    expect(topicId).toBeTruthy()

    // 3. BOUNDED INTERVAL — the paused content must not move.
    await page.waitForTimeout(1500)
    const pausedAfterInterval = await readStoppedBlock()
    expect(pausedAfterInterval?.blockStatus).toBe('paused')
    expect(pausedAfterInterval?.content).toBe(pausedContent)

    // 4. IMMEDIATELY SEND again on the same topic. Generation loading is
    // released by the queue-idle finish owner once the aborted execution
    // settles; wait only for that release fact, then send at once.
    await page.waitForFunction(
      (tid: string) => {
        const s = (window as any).store?.getState()
        return s?.messages?.loadingByTopic?.[tid] !== true
      },
      topicId,
      { timeout: 30000 }
    )
    const requestSeqBeforeSecond = getRequestSequence()
    await uiSendMessage(page, SECOND_TEXT)
    await expect.poll(() => findProductRequestAfter(requestSeqBeforeSecond), { timeout: 15000 }).not.toBeNull()
    const secondRequest = findProductRequestAfter(requestSeqBeforeSecond)
    expect(secondRequest!.parsed).toEqual(expect.objectContaining({ model: MODEL, stream: true }))

    // 5. SECOND TURN SUCCEEDS EXACTLY; the stopped turn is unchanged.
    await waitForAssistantTerminal(page, topicId, 1, 60000)
    const turnShape = await page.evaluate((tid: string) => {
      const s = (window as any).store?.getState()
      const ids: string[] = s?.messages?.messageIdsByTopic?.[tid] ?? []
      const bents = s?.messageBlocks?.entities ?? {}
      return ids.map((id: string) => {
        const m = s.messages.entities[id]
        return {
          role: m?.role,
          status: m?.status,
          blocks: (m?.blocks ?? [])
            .map((bid: string) => ({
              content: bents[bid]?.content,
              status: bents[bid]?.status,
              type: bents[bid]?.type
            }))
            .filter((b: any) => b.type === 'main_text')
        }
      })
    }, topicId)
    expect(turnShape).toHaveLength(4)
    expect(turnShape[0].role).toBe('user')
    expect(turnShape[1].role).toBe('assistant')
    expect(turnShape[1].status).toBe('success')
    expect(turnShape[1].blocks[0].status).toBe('paused')
    expect(turnShape[1].blocks[0].content).toBe(pausedContent)
    expect(turnShape[2].role).toBe('user')
    expect(turnShape[2].blocks[0].content).toBe(SECOND_TEXT)
    expect(turnShape[3].role).toBe('assistant')
    expect(turnShape[3].status).toBe('success')
    expect(turnShape[3].blocks[0].status).toBe('success')
    expect(turnShape[3].blocks[0].content).toBe(EXPECTED_SECOND_REPLY)

    const assistantMarkdowns = page.locator('#messages .message-assistant .markdown')
    await expect(assistantMarkdowns.first()).toContainText('Slow stream started', { timeout: 15000 })
    await expect(assistantMarkdowns.first()).not.toContainText('tail-marker-END')
    await expect(assistantMarkdowns.last()).toContainText(EXPECTED_SECOND_REPLY, { timeout: 15000 })
    console.log(
      `[E2E] Stop-and-resend: paused block ${stoppedBlockId} unchanged (${pausedContent.length} chars); second reply exact`
    )
  })
  /**
   * Background completion, resident-hit return — the generation belongs to
   * the dialogue, not the route.
   *
   * Topic A (120 seeded rows, so the latest-100 window is a true window with
   * `hasMoreBefore === true`) starts a slow XL stream; the user leaves for B,
   * edits the composer draft by real keystrokes, and sends. A is then proven
   * terminal in the store while the route is still B (no switch back), B is
   * proven terminal, and only then does the user return to A. The return
   * must return as a resident hit: same applicability generation, same
   * retained window boundary (no false upgrade from window to whole-topic),
   * exact XL content in store and rendered Markdown, and post-exit SQLite
   * rows identical to the captured UI pair.
   *
   * Evidence classes: real UI gestures (sidebar clicks, keystroke draft,
   * Enter), mock request log for both sends, Redux resident/terminal facts,
   * rendered Markdown tail, post-exit SQLite via the Electron query helper.
   * Eviction is forced by the supported LRU path in the sibling test below;
   * this test never fabricates registry state.
   */
  test('background completion returns via resident hit with unchanged window boundary and SQLite agreement', async ({
    mainWindow,
    electronApp
  }) => {
    test.setTimeout(300000)
    const page = mainWindow
    clearRequestLog()
    const topicA = 'stream-bg-resident-A'
    const topicB = 'stream-bg-resident-B'
    const SEEDED = 120
    // Latest-window clamp is 100 (displayCount 200 clamps down), so a 120-row
    // topic loads as a true window: rows 20..119 with older rows remaining.
    const WINDOW_LIMIT = 100
    const LOADED_ASSISTANTS = WINDOW_LIMIT / 2
    const A_USER_TEXT = `bg resident probe ${EXTENDED_SLOW_STREAM_MARKER}`
    const B_TEXT = 'b resident-hit edit then send'
    const expectedXL = getExtendedSlowStreamReply(MODEL)

    // 1. SEED + ACTIVATE A; capture the retained window boundary at leave time.
    const assistantId = await prepareAssistant(page, 200)
    const seedA = await seedSourceTopic(page, {
      assistantId,
      topicId: topicA,
      name: 'stream-bg-resident-A',
      total: SEEDED,
      messageIdForIndex: (i: number) => letterMessageId(topicA, i),
      contentPrefix: 'bg-resident-a-body-',
      contentForIndex: (i: number) => `bg-resident-a-body-${pad(i, 5)} ${'deterministic filler words '.repeat(20)}`
    })
    const seedB = await seedSmallTopic(page, assistantId, topicB, 'stream-bg-resident-B')
    expect(seedA.length).toBe(SEEDED)
    expect(seedB.length).toBe(4)
    await activateTopic(page, topicA, 40)
    const atLeave = await waitForResidentSnapshot(page, topicA)
    expect(atLeave.hasIndex).toBe(true)
    expect(atLeave.loadedCount).toBe(WINDOW_LIMIT)
    expect(atLeave.windowCompleteness!.hasMoreBefore).toBe(true)
    expect(atLeave.windowCompleteness!.hasMoreAfter).toBe(false)
    expect(atLeave.windowCompleteness!.oldestMessageId).toBe(seedA[SEEDED - WINDOW_LIMIT])
    expect(atLeave.windowCompleteness!.newestMessageId).toBe(seedA[SEEDED - 1])
    const generationAtLeave = atLeave.applicabilityGeneration
    console.log(
      `[E2E] Resident-hit premise: loaded=${atLeave.loadedCount} boundary=${JSON.stringify(atLeave.windowCompleteness)} generation=${generationAtLeave}`
    )

    // 2. SEND the XL slow stream on A; 3. LEAVE to B (A proven still streaming
    //    with content there), edit the draft by real keystrokes, and send on B.
    await sendSlowStreamOnAAndSendOnB(page, {
      topicA,
      topicB,
      seededAssistantsA: LOADED_ASSISTANTS,
      aUserText: A_USER_TEXT,
      bText: B_TEXT
    })

    // 4. A COMPLETES IN THE BACKGROUND — route stays on B the whole time;
    //    whileAway is the pre-return baseline for the return comparison.
    const whileAway = await waitForBackgroundCompletion(page, {
      topicA,
      topicB,
      seededAssistantsA: LOADED_ASSISTANTS
    })
    expect(whileAway.residentTopic).toBe(true)
    expect(whileAway.loadedCount).toBeGreaterThanOrEqual(WINDOW_LIMIT)
    expect(whileAway.applicabilityGeneration).toBe(generationAtLeave)
    expect(whileAway.windowCompleteness).toEqual(atLeave.windowCompleteness)

    // 5. RETURN to A — resident hit; generation and boundary intact vs pre-return.
    const itemA = page.locator(`[data-testid="topic-item"][data-topic-id="${topicA}"]`).first()
    await itemA.waitFor({ state: 'visible', timeout: 15000 })
    await itemA.click()
    // Settle gate tied to the click: navigation must actually land on A, its
    // Markdown must render visible with the tail, and the read side must be
    // stable — only then compare against the pre-return facts from step 4.
    await page.waitForFunction(
      (tid: string) => (window as any).store?.getState()?.messages?.currentTopicId === tid,
      topicA,
      { timeout: 30000 }
    )
    const lastMarkdown = page.locator('#messages .message-assistant .markdown').last()
    await expect(lastMarkdown).toBeVisible({ timeout: 15000 })
    await expect(lastMarkdown).toContainText('tail-marker-END', { timeout: 15000 })
    let afterReturn: ResidentSnapshot | null = null
    const settleDeadline = Date.now() + 60000
    while (Date.now() < settleDeadline) {
      afterReturn = await readResidentSnapshot(page, topicA)
      if (afterReturn?.currentTopicId === topicA && !afterReturn.loading && afterReturn.pendingWindowReads === 0) {
        break
      }
      await page.waitForTimeout(250)
    }
    expect(afterReturn).not.toBeNull()
    expect(afterReturn!.residentTopic).toBe(true)
    expect(afterReturn!.chatData).toBe(true)
    expect(afterReturn!.segments).toBe(true)
    // No false upgrade relative to the pre-return snapshot: the boundary
    // still declares the older rows this window never read.
    expect(afterReturn!.applicabilityGeneration).toBe(whileAway.applicabilityGeneration)
    expect(afterReturn!.windowCompleteness).toEqual(whileAway.windowCompleteness)
    expect(afterReturn!.windowCompleteness!.hasMoreBefore).toBe(true)

    // 6. EXACT terminal content in store + rendered Markdown.
    const pair = await readTerminalPair(page, topicA)
    expect(pair).not.toBeNull()
    expect(pair!.userContent).toBe(A_USER_TEXT)
    expect(pair!.assistantContent).toBe(expectedXL)
    expect(pair!.assistantMessageStatus).toBe('success')
    expect(pair!.assistantBlockStatus).toBe('success')
    await expect(page.locator('#messages .message-assistant .markdown').last()).toContainText('tail-marker-END', {
      timeout: 15000
    })

    // 7. POST-EXIT SQLite agreement for the exact captured pair.
    await verifyTopicPairInSqliteAfterClose({
      electronApp,
      topicId: topicA,
      pair: pair!,
      expectedUserContent: A_USER_TEXT,
      expectedAssistantContent: expectedXL,
      expectedMessageCount: SEEDED + 2
    })
    console.log(`[E2E] Resident-hit background completion verified: generation=${generationAtLeave} boundary unchanged`)
  })

  /**
   * Background completion, evicted-miss return — the same dialogue survives
   * losing its renderer projection entirely.
   *
   * Topic A (40 seeded rows) starts a slow XL stream; the user leaves for B,
   * edits and sends there, and A completes in the background while the route
   * stays on B. Real sidebar activations of eight further small topics then
   * exceed the renderer's inactive-resident bound (8), so the supported LRU
   * retention path evicts A — proven in the store (no index, no retained
   * boundary, generation advanced) without any fabricated dispatch. The
   * return to A is therefore a miss: the return read republishes residency
   * and a boundary that truthfully describes its window against Main's
   * 42 rows, with exact content in store/UI and identical post-exit SQLite
   * rows. The return may adopt a same-generation in-flight restore or take
   * a new-generation latest read (see step 4) — either way it republishes.
   *
   * Evidence classes: as the resident-hit sibling, plus store-proven
   * eviction facts from real topic activations only.
   */
  test('background completion returns via evicted miss/fetch with exact content and SQLite agreement', async ({
    mainWindow,
    electronApp
  }) => {
    test.setTimeout(300000)
    const page = mainWindow
    clearRequestLog()
    const topicA = 'stream-bg-miss-A'
    const topicB = 'stream-bg-miss-B'
    const SEEDED = 40
    const FILLER_COUNT = 8
    const A_USER_TEXT = `bg miss probe ${EXTENDED_SLOW_STREAM_MARKER}`
    const B_TEXT = 'b miss edit then send'
    const expectedXL = getExtendedSlowStreamReply(MODEL)

    // 1. SEED A (40) + B (4) + eight pressure fillers (4 each) via Main authority.
    const assistantId = await prepareAssistant(page, 200)
    const seedA = await seedSourceTopic(page, {
      assistantId,
      topicId: topicA,
      name: 'stream-bg-miss-A',
      total: SEEDED,
      messageIdForIndex: (i: number) => letterMessageId(topicA, i),
      contentPrefix: 'bg-miss-a-body-',
      contentForIndex: (i: number) => `bg-miss-a-body-${pad(i, 5)} ${'deterministic filler words '.repeat(20)}`
    })
    const seedB = await seedSmallTopic(page, assistantId, topicB, 'stream-bg-miss-B')
    const fillerIds: string[] = []
    for (let i = 1; i <= FILLER_COUNT; i++) {
      const fillerId = `stream-bg-miss-F${i}`
      const seeded = await seedSmallTopic(page, assistantId, fillerId, fillerId)
      expect(seeded.length).toBe(4)
      fillerIds.push(fillerId)
    }
    expect(seedA.length).toBe(SEEDED)
    expect(seedB.length).toBe(4)
    await activateTopic(page, topicA, SEEDED)
    const atLeave = await waitForResidentSnapshot(page, topicA)
    expect(atLeave.loadedCount).toBe(SEEDED)
    expect(atLeave.windowCompleteness!.oldestMessageId).toBe(seedA[0])
    expect(atLeave.windowCompleteness!.newestMessageId).toBe(seedA[SEEDED - 1])

    // 2. SEND the XL slow stream on A; LEAVE to B (A proven still streaming
    //    with content there), edit + send on B; 3. A COMPLETES IN THE
    //    BACKGROUND while the route stays on B.
    await sendSlowStreamOnAAndSendOnB(page, {
      topicA,
      topicB,
      seededAssistantsA: SEEDED / 2,
      aUserText: A_USER_TEXT,
      bText: B_TEXT
    })
    const whileAway = await waitForBackgroundCompletion(page, {
      topicA,
      topicB,
      seededAssistantsA: SEEDED / 2
    })
    expect(whileAway.residentTopic).toBe(true)

    // 3. PRESSURE — real activations of eight fillers; the supported LRU
    //    retention path must evict A (oldest inactive resident) on its own.
    for (const fillerId of fillerIds) {
      await activateTopic(page, fillerId, 4)
    }
    await page.waitForFunction(
      (tid: string) => {
        const s = (window as any).store?.getState()
        if (!s) return false
        const entry = s.residentRegistry?.entries?.[tid]
        return !!entry && entry.residentTopic === false && s.messages?.messageIdsByTopic?.[tid] === undefined
      },
      topicA,
      { timeout: 60000 }
    )
    const evicted = await readResidentSnapshot(page, topicA)
    expect(evicted).not.toBeNull()
    expect(evicted!.residentTopic).toBe(false)
    expect(evicted!.hasIndex).toBe(false)
    expect(evicted!.windowCompleteness).toBeNull()
    expect(evicted!.applicabilityGeneration).toBeGreaterThan(atLeave.applicabilityGeneration)
    const evictedGeneration = evicted!.applicabilityGeneration
    console.log(
      `[E2E] Evicted-miss premise: A evicted by LRU pressure (generation ${atLeave.applicabilityGeneration} -> ${evictedGeneration}, boundary dropped)`
    )

    // 4. RETURN to A — the return read republishes residency + a truthful
    //    boundary. Applicability generation is a fence, not a publish
    //    counter: eviction advanced it (step 3) so any pre-eviction
    //    publication must discard, but the return itself has two lawful
    //    forms. It may adopt a same-topic same-route in-flight restore
    //    whose publication token was captured at registration, publishing
    //    jointly under that same generation with no bump; or, with no
    //    pending restore, it bumps the generation and reads latest under
    //    the new one. Both satisfy `generation >= evictedGeneration` and
    //    neither may fall below the eviction fence — requiring strictly
    //    greater would wrongly reject the same-generation adoption.
    //    The shared activateTopic helper's whole-topic count assumption does
    //    not hold for a miss return (the returned window may be a bounded
    //    slice), so settle is polled on the full stable predicate below:
    //    current topic, joint residency (chatData + segments), a published
    //    window boundary, this topic not loading, no pending window read,
    //    generation at or above the eviction fence, and the exact terminal
    //    pair. The UI tail is then awaited and the snapshot re-read: only
    //    the post-UI re-read grounds the boundary, content, and SQLite
    //    assertions below.
    const itemA = page.locator(`[data-testid="topic-item"][data-topic-id="${topicA}"]`).first()
    await itemA.waitFor({ state: 'visible', timeout: 15000 })
    await itemA.click()
    const isStableReturn = (snapshot: ResidentSnapshot | null, candidate: TerminalPair | null): boolean =>
      snapshot?.currentTopicId === topicA &&
      snapshot.residentTopic &&
      snapshot.chatData &&
      snapshot.segments &&
      snapshot.windowCompleteness !== null &&
      !snapshot.loading &&
      snapshot.pendingWindowReads === 0 &&
      snapshot.applicabilityGeneration >= evictedGeneration &&
      candidate?.userContent === A_USER_TEXT &&
      candidate.assistantContent === expectedXL &&
      candidate.assistantMessageStatus === 'success' &&
      candidate.assistantBlockStatus === 'success'
    let pair: TerminalPair | null = null
    let afterFetch: ResidentSnapshot | null = null
    const returnDeadline = Date.now() + 60000
    while (Date.now() < returnDeadline) {
      afterFetch = await readResidentSnapshot(page, topicA)
      pair = await readTerminalPair(page, topicA)
      if (isStableReturn(afterFetch, pair)) {
        break
      }
      await page.waitForTimeout(250)
    }
    if (!isStableReturn(afterFetch, pair)) {
      throw new Error(
        `evicted return never republished stable residency/boundary/terminal pair: ${JSON.stringify({ afterFetch, pair: pair?.assistantMessageId ?? null })}`
      )
    }
    expect(pair!.userContent).toBe(A_USER_TEXT)
    expect(pair!.assistantContent).toBe(expectedXL)
    expect(pair!.assistantMessageStatus).toBe('success')
    expect(pair!.assistantBlockStatus).toBe('success')
    await expect(page.locator('#messages .message-assistant .markdown').last()).toContainText('tail-marker-END', {
      timeout: 15000
    })

    // Re-read AFTER the UI tail is visible: the assertions below (and the
    // post-exit SQLite pair) bind to this final stable snapshot, not to
    // the pre-UI one above.
    let finalPair: TerminalPair | null = null
    let finalAfterFetch: ResidentSnapshot | null = null
    const finalDeadline = Date.now() + 60000
    while (Date.now() < finalDeadline) {
      finalAfterFetch = await readResidentSnapshot(page, topicA)
      finalPair = await readTerminalPair(page, topicA)
      if (isStableReturn(finalAfterFetch, finalPair)) {
        break
      }
      await page.waitForTimeout(250)
    }
    if (!isStableReturn(finalAfterFetch, finalPair)) {
      throw new Error(
        `post-UI re-read never restabilized residency/boundary/terminal pair: ${JSON.stringify({ afterFetch: finalAfterFetch, pair: finalPair?.assistantMessageId ?? null })}`
      )
    }
    pair = finalPair
    afterFetch = finalAfterFetch
    // Fence, not publish count: same-generation adoption leaves the
    // generation exactly at evictedGeneration; a latest read advances it.
    // Regression below the eviction fence is the only failure asserted here.
    expect(afterFetch!.applicabilityGeneration).toBeGreaterThanOrEqual(evictedGeneration)
    expect(afterFetch!.loadedCount).toBeGreaterThan(0)
    expect(afterFetch!.lastLoadedId).toBe(pair!.assistantMessageId)
    console.log(
      `[E2E] Evicted return settled: loaded=${afterFetch!.loadedCount}/${SEEDED + 2} boundary=${JSON.stringify(afterFetch!.windowCompleteness)} generation=${afterFetch!.applicabilityGeneration}`
    )
    // The republished boundary describes the return read's window, not a
    // resident carry-over (eviction dropped the old boundary in step 3):
    // its endpoints are the loaded projection's endpoints, and
    // hasMoreBefore stays true exactly while the returned window omits older
    // rows of the 42-row topic (SQL-verified below) — a partial window can
    // never masquerade as whole-topic completeness.
    expect(afterFetch!.windowCompleteness).not.toBeNull()
    expect(afterFetch!.windowCompleteness!.route).toBeNull()
    expect(afterFetch!.windowCompleteness!.oldestMessageId).toBe(afterFetch!.firstLoadedId)
    expect(afterFetch!.windowCompleteness!.newestMessageId).toBe(afterFetch!.lastLoadedId)
    expect(afterFetch!.windowCompleteness!.hasMoreAfter).toBe(false)
    expect(afterFetch!.windowCompleteness!.hasMoreBefore).toBe(afterFetch!.loadedCount < SEEDED + 2)

    // 5. POST-EXIT SQLite agreement for the exact captured pair.
    await verifyTopicPairInSqliteAfterClose({
      electronApp,
      topicId: topicA,
      pair: pair!,
      expectedUserContent: A_USER_TEXT,
      expectedAssistantContent: expectedXL,
      expectedMessageCount: SEEDED + 2
    })
    console.log(
      `[E2E] Evicted-miss background completion verified: republished generation=${afterFetch!.applicabilityGeneration}`
    )
  })
})
