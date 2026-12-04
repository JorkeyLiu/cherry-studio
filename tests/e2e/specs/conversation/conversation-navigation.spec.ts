/**
 * Conversation navigation redesign — INTEGRATED E2E (real UI, real IPC, real SQLite).
 *
 * Approved behavior (shared fixture, disposable profile, mock provider,
 * deterministic assertions):
 * - T1 whole-route user list: 50/20 seed, enable the single
 *   `messageNavigation` toggle, assert the LEFT chat-viewport navigation list
 *   holds ALL 25 user messages of the effective route (incl. window-outside
 *   head) in chronological order against the fetchWholeTopicSnapshot oracle,
 *   with loaded Redux/DOM still bounded; clicking the head item navigates by
 *   stable ID (around-target positioning proves the head message renders).
 * - T2 previews + branch switch: quote/long-text/link user messages render
 *   body-only previews (no quoted content, no raw HTML, bounded length, links
 *   replaced in place by the localized label) with localized fallbacks for
 *   quote-only items; one authority-seeded attachment+body user row keeps a
 *   navigable stable-ID row with its attachment prefix plus body, and
 *   stable-ID click positions it; the list is internally
 *   scrollable with bounded height; forking L1 through the real toolbar
 *   button switches the list to the new effective route (route isolation).
 * - T3 independent back-to-bottom button: hidden (stable-mounted, its own
 *   disabled/aria-hidden/tabIndex/visibility gate — never DOM absence) at the
 *   genuine physical bottom with the navigation toggle OFF (always available,
 *   no settings gate); a real wheel away during an active slow stream reveals
 *   it; a real click returns to the bottom and resumes follow.
 *
 * Seams (existing only): #messages, [data-testid="topic-item"],
 * [data-testid="conversation-navigation"],
 * [data-testid^="conversation-nav-item-"],
 * [data-testid="conversation-back-to-bottom"],
 * [data-testid="send-message-button"], window.store (introspection),
 * window.api.chatDb.ensureTopic/pasteMessagesToTopic (seed), window.keyv
 * (supporting only). Sends go through the real textarea/Enter; all pointer
 * input goes through the real mouse. Never dispatches scrollToBottom or
 * SEND_MESSAGE to fake a gesture.
 *
 * Geometry: #messages renders a normal DOM flow (flex-direction: column,
 * oldest-first), so bottom/newest is scrollTop ~= max(0, sh-ch) and reading
 * positions are scrollTop between 0 and that bottom extreme.
 */
import type { Page } from '@playwright/test'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  clearRequestLog,
  expect,
  findProductRequestAfter,
  getRequestSequence,
  test
} from '../../fixtures/electron.fixture'
import { EXTENDED_SLOW_STREAM_MARKER, getExtendedSlowStreamReply } from '../../fixtures/mock-openai-server'
import { activateTopic, clickToolbarBranch, letterMessageId, seedSourceTopic } from '../../utils/branch-route-setup'
import { ensureComposerExpanded } from '../../utils/composer'

// Runner-cwd anchored repo root (same CJS-safe pattern as
// startup/native-runtime.spec.ts): the Playwright runner executes at the repo
// root, and this spec stays on the CJS loader (no import.meta).
function runnerRepoRoot(): string {
  const candidate = process.cwd()
  const pkg = path.join(candidate, 'package.json')
  if (fs.existsSync(pkg)) return fs.realpathSync(candidate)
  throw new Error('conversation-navigation: cannot resolve repository root from runner cwd')
}

// File-anchored repo root: derived from this spec file location
// (tests/e2e/specs/conversation/ -> repo root is 4 levels up), independent of
// the launch cwd so a wrong-worktree app cannot false-pass.
function fileRepoRoot(specFile: string): string {
  const root = path.resolve(path.dirname(specFile), '../../../..')
  if (!fs.existsSync(path.join(root, 'package.json'))) {
    throw new Error(`conversation-navigation: file-anchored root missing package.json: ${root}`)
  }
  return fs.realpathSync(root)
}

const DISPLAY_LIMIT = 20
const SYNTHETIC_TOTAL = 50
/**
 * T1b seed: large enough that the newest-20 resident window (130..149) and
 * Main's around window (10 older / 19 newer groups) around a mid-history target
 * share no row at all — a far, disjoint stable-ID jump is what the newer-paging
 * bug needs; a small seed leaves the windows overlapping and hides it.
 */
const MID_HISTORY_TOTAL = 150
const MID_HISTORY_TARGET_INDEX = 74
/** The disjoint around window Main returns for that target: 64..93 (30 rows). */
const MID_HISTORY_AROUND_FIRST = MID_HISTORY_TARGET_INDEX - 10
const MID_HISTORY_AROUND_LAST = MID_HISTORY_TARGET_INDEX + 19
const MID_HISTORY_AROUND_GROUPS = MID_HISTORY_AROUND_LAST - MID_HISTORY_AROUND_FIRST + 1
/**
 * T1c seed: short history (30 user/assistant groups) so the newest bounded
 * window covers only its tail and older rows provably remain in Main.
 */
const REFRESH_TOTAL = 60
const BOTTOM_TOL = 100
const PRODUCT_BOTTOM_TOL = 1
// Delayed composer clear of a real send: `sendMessage` clears the composer
// immediately and schedules ONE more clear 500 ms later in the SAME
// synchronous block (src/renderer/src/pages/home/Inputbar/Inputbar.tsx:278-281
// — `setText('')` + `setTimeoutTimer('sendMessage_1', () => setText(''), 500)`).
// Text typed inside that window is wiped by the delayed clear, so a send is
// only complete for the next fill after the window elapses; it is measured
// from the OBSERVED clear (async rate-limit/upload steps precede it), never
// from the key press. The guard covers timer/observation granularity only.
const COMPOSER_CLEAR_DELAY_MS = 500
const COMPOSER_CLEAR_GUARD_MS = 50

function pad(n: number, w: number): string {
  return String(n).padStart(w, '0')
}

async function prepareDisplayCountAndAssistant(page: any): Promise<string> {
  await page.evaluate((limit: number) => {
    const store = (window as any).store
    store.dispatch({ type: 'newMessages/setDisplayCount', payload: limit })
  }, DISPLAY_LIMIT)

  const displayOk = await page.evaluate(
    (limit: number) => (window as any).store.getState().messages.displayCount,
    DISPLAY_LIMIT
  )
  expect(displayOk).toBe(DISPLAY_LIMIT)

  const liveAssistantId = await page.evaluate(
    () => (window as any).store.getState().assistants?.assistants?.[0]?.id ?? null
  )
  expect(liveAssistantId, 'live assistant id must exist for addTopic').toBeTruthy()
  return liveAssistantId as string
}

async function seedNavTopic(
  page: any,
  liveAssistantId: string,
  topicId: string,
  total: number,
  contentForIndex: (i: number) => string
): Promise<void> {
  const name = `Nav Test ${topicId}`
  const addOk = await page.evaluate(
    ({ topicId, assistantId, name }: { topicId: string; assistantId: string; name: string }) => {
      try {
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
              updatedAt: '2026-01-01T00:00:00.000Z'
            }
          }
        })
        return { ok: true }
      } catch (e) {
        return { ok: false, err: e instanceof Error ? e.message : String(e) }
      }
    },
    { topicId, assistantId: liveAssistantId, name }
  )
  expect(addOk.ok, `addTopic failed: ${(addOk as any).err}`).toBe(true)

  const entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = []
  for (let i = 0; i < total; i++) {
    const msgId = `${topicId}-msg-${pad(i, 5)}`
    const blockId = `${topicId}-block-${pad(i, 5)}`
    entries.push({
      message: {
        id: msgId,
        topicId,
        role: i % 2 === 0 ? 'user' : 'assistant',
        assistantId: liveAssistantId,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        status: 'success',
        blocks: [blockId],
        sortOrder: i
      },
      blocks: [
        {
          id: blockId,
          messageId: msgId,
          type: 'main_text',
          content: contentForIndex(i),
          status: 'success',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    })
  }

  const persist = await page.evaluate(
    async ({
      topicId,
      assistantId,
      name,
      entries
    }: {
      topicId: string
      assistantId: string
      name: string
      entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }>
    }) => {
      try {
        const api = (window as any).api as any
        const chatDb = api?.chatDb
        if (!chatDb || typeof chatDb.ensureTopic !== 'function' || typeof chatDb.pasteMessagesToTopic !== 'function') {
          return { ok: false, err: 'chatDb missing' }
        }
        const ensured = await chatDb.ensureTopic({ topicId, assistantId, name })
        if (!ensured || ensured.ok !== true) return { ok: false, err: `ensureTopic failed ${JSON.stringify(ensured)}` }
        const pasted = await chatDb.pasteMessagesToTopic({ topicId, entries })
        if (!pasted || pasted.ok !== true) return { ok: false, err: `paste failed ${JSON.stringify(pasted)}` }
        return { ok: true }
      } catch (e) {
        return { ok: false, err: e instanceof Error ? e.message : String(e) }
      }
    },
    { topicId, assistantId: liveAssistantId, name, entries }
  )
  expect(persist.ok, `persist failed: ${(persist as any).err}`).toBe(true)
}

async function activateTopicAndWaitForBootstrap(page: any, topicId: string, expected = DISPLAY_LIMIT): Promise<void> {
  const topicItem = page.locator(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
  await topicItem.waitFor({ state: 'attached', timeout: 15000 })
  await topicItem.scrollIntoViewIfNeeded()
  await topicItem.waitFor({ state: 'visible', timeout: 15000 })
  await topicItem.click()

  await page.waitForFunction(
    ({ topicId, expected }: { topicId: string; expected: number }) => {
      const s = (window as any).store.getState()
      const ids = s.messages?.messageIdsByTopic?.[topicId]
      const loading = s.messages?.loadingByTopic?.[topicId]
      return Array.isArray(ids) && ids.length === expected && loading !== true
    },
    { topicId, expected },
    { timeout: 30000 }
  )
  await page.waitForFunction(
    (expected: number) => document.querySelectorAll('#messages [data-message-id]').length === expected,
    expected,
    { timeout: 30000 }
  )
}

async function enableConversationNavigation(page: any): Promise<void> {
  await page.evaluate(() => {
    ;(window as any).store.dispatch({ type: 'settings/setMessageNavigation', payload: true })
  })
  const navEnabled = await page.evaluate(() => (window as any).store.getState().settings?.messageNavigation)
  expect(navEnabled).toBe(true)
}

/** Real UI send: input-island composer first, then the scoped composer textarea. */
async function uiSendMessage(page: Page, text: string): Promise<void> {
  // Non-empty topics start collapsed (textarea hidden behind inert): expand
  // through the production trigger exactly as a user would, then use the
  // composer-scoped textarea (never the bare placeholder fallback, which can
  // resolve while still inert).
  await ensureComposerExpanded(page)
  const textarea = page.locator('#inputbar textarea').first()
  await page.evaluate(
    ({ selector, value }: { selector: string; value: string }) => {
      const el = document.querySelector(selector) as HTMLTextAreaElement
      if (!el) throw new Error('Textarea not found')
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
      if (!nativeSetter) throw new Error('No native textarea setter')
      nativeSetter.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    },
    { selector: '#inputbar textarea', value: text }
  )
  await expect(textarea).toHaveValue(text, { timeout: 5000 })
  // Send readiness (source: InputbarCore handleKeyDown gates Enter on
  // isSendDisabled = noContent||isLoading||searching; SendMessageButton hands
  // that same flag to the native `disabled` prop of its ComposerIconButton,
  // `data-testid="send-message-button"`). After fill noContent is false, so an
  // enabled native button proves the loading/searching flags are idle. Enter
  // while disabled is swallowed — waiting here is a helper precondition, not a
  // prod change.
  const sendBtn = page.getByTestId('send-message-button')
  await expect(sendBtn).toBeEnabled({ timeout: 30000 })
  await textarea.press('Enter')
  // Send completion for the NEXT fill: observe the immediate clear (async
  // rate-limit/upload work precedes it, so it is not the key-press tick), then
  // deterministically wait out the remainder of the known delayed-clear window
  // measured from that observation. No arbitrary sleep: total bounded at
  // COMPOSER_CLEAR_DELAY_MS + COMPOSER_CLEAR_GUARD_MS and the timer is
  // scheduled in the same tick the clear becomes observable.
  const clearedAt = Number(
    await page.waitForFunction(
      () => {
        const el = document.querySelector('#inputbar textarea') as HTMLTextAreaElement | null
        return el !== null && el.value === '' ? Date.now() : false
      },
      undefined,
      { timeout: 15000 }
    )
  )
  const clearWindowRemaining = COMPOSER_CLEAR_DELAY_MS + COMPOSER_CLEAR_GUARD_MS - (Date.now() - clearedAt)
  if (clearWindowRemaining > 0) {
    await page.waitForTimeout(clearWindowRemaining)
  }
  await expect(textarea, 'the delayed composer clear must not be able to wipe the next fill').toHaveValue('')
}

async function navItemIds(page: any): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid^="conversation-nav-item-"]')).map(
      (el) => (el as HTMLElement).getAttribute('data-testid') || ''
    )
  )
}

/**
 * The topic's authority timestamp exactly as the ordering/outline surfaces
 * read it: the `topicActivity.updatedAtByTopic` clock (sole `updatedAt`
 * authority). `null` means the clock carries no entry for the topic yet
 * (pure-IPC seeds never dispatch, so T5 initializes it once as test setup).
 */
async function readTopicUpdatedAt(page: any, topicId: string): Promise<string | null> {
  return page.evaluate((tid: string) => {
    const clock = (window as any).store.getState().topicActivity?.updatedAtByTopic?.[tid]
    return typeof clock === 'string' ? clock : null
  }, topicId)
}
/**
 * Rendered outline order: stable-ID rows and their fork marker rows in DOM
 * order (`row:<id>` / `fork`). A divider's position relative to a row is then a
 * layout fact, not an assumption about which row it belongs under.
 */
async function navOutlineOrder(page: any): Promise<string[]> {
  return page.evaluate(() => {
    const content = document.querySelector('[data-testid="conversation-nav-panel"]')?.firstElementChild
    if (!content) return [] as string[]
    return Array.from(content.children)
      .map((el) => {
        const messageId = el.getAttribute('data-message-id')
        if (messageId) return `row:${messageId}`
        return el.getAttribute('data-testid') === 'conversation-nav-fork' ? 'fork' : ''
      })
      .filter((entry) => entry.length > 0)
  })
}

/**
 * Hidden state of the back-to-bottom button exactly as the component expresses
 * it (`Messages/BackToBottomButton.tsx`): the node is ALWAYS mounted (the
 * stable-mount contract — inserting a new sibling of `#messages` mid-gesture
 * aborts native smooth paging), so "hidden" is that component's own gate —
 * native `disabled`, `aria-hidden="true"`, `tabIndex={-1}` and the styled
 * `visibility: hidden` — never DOM absence. `toBeHidden` covers the visual gate
 * for an attached element; the remaining assertions prove it is also inert and
 * not assistively exposed, so a merely unmounted button cannot pass this check.
 */
async function expectBackToBottomHidden(page: any, timeout = 10000): Promise<void> {
  const button = page.getByTestId('conversation-back-to-bottom')
  await expect(button, 'the back-to-bottom button stays mounted (stable-mount contract)').toBeAttached({ timeout })
  await expect(button, 'hidden back-to-bottom button is inert').toBeDisabled({ timeout })
  await expect(button, 'hidden back-to-bottom button is not assistively exposed').toBeHidden({ timeout })
  await expect(button).toHaveAttribute('aria-hidden', 'true', { timeout })
  await expect(button).toHaveAttribute('tabindex', '-1', { timeout })
}

interface Anchor {
  id: string
  offset: number
}

/** Physical container-relative geometry of a message row inside #messages. */
interface TargetGeometry {
  cTop: number
  cBottom: number
  rTop: number
  rBottom: number
  scrollTop: number
}

async function targetGeometry(page: any, messageId: string): Promise<TargetGeometry | null> {
  return page.evaluate((id: string) => {
    const container = document.getElementById('messages')
    const target = document.getElementById(`message-${id}`)
    if (!container || !target) return null
    const c = container.getBoundingClientRect()
    const r = target.getBoundingClientRect()
    return { cTop: c.top, cBottom: c.bottom, rTop: r.top, rBottom: r.bottom, scrollTop: container.scrollTop }
  }, messageId)
}

function isOutsideViewport(g: TargetGeometry): boolean {
  return g.rBottom <= g.cTop || g.rTop >= g.cBottom
}

function intersectsViewport(g: TargetGeometry): boolean {
  return g.rBottom > g.cTop && g.rTop < g.cBottom
}

/** Settle helper: target top-edge aligned near the container top (start alignment). */
async function waitForTopAlignment(page: any, messageId: string, tol = 32): Promise<TargetGeometry> {
  await page.waitForFunction(
    ({ id, tol }: { id: string; tol: number }) => {
      const container = document.getElementById('messages')
      const target = document.getElementById(`message-${id}`)
      if (!container || !target) return false
      const c = container.getBoundingClientRect()
      const r = target.getBoundingClientRect()
      return r.bottom > c.top && r.top < c.bottom && Math.abs(r.top - c.top) <= tol
    },
    { id: messageId, tol },
    { timeout: 30000 }
  )
  const geo = await targetGeometry(page, messageId)
  expect(geo).not.toBeNull()
  return geo!
}
async function readScrollTop(page: any): Promise<number> {
  return page.locator('#messages').evaluate((el: HTMLElement) => el.scrollTop)
}

interface FlowGeometry {
  st: number
  sh: number
  ch: number
}

async function readFlowGeometry(page: any): Promise<FlowGeometry> {
  return page.locator('#messages').evaluate((el: HTMLElement) => ({
    st: el.scrollTop,
    sh: el.scrollHeight,
    ch: el.clientHeight
  }))
}

/** Distance from the newest/bottom edge in normal flow: max(0, sh-ch) - st. */
function distBottom(g: FlowGeometry): number {
  return g.sh - g.ch - g.st
}

/**
 * Clamped-geometry wait for near-bottom targets (e.g. T2 attachment+body row
 * near the newest edge): top-alignment is geometrically impossible without
 * positive overscroll (finite clamped scroll delta only), so the contract is
 * genuine viewport intersection + stability, never a mandatory top offset 0.
 */
async function waitForViewportIntersection(page: any, messageId: string): Promise<TargetGeometry> {
  await page.waitForFunction(
    (id: string) => {
      const container = document.getElementById('messages')
      const target = document.getElementById(`message-${id}`)
      if (!container || !target) return false
      const c = container.getBoundingClientRect()
      const r = target.getBoundingClientRect()
      return r.bottom > c.top && r.top < c.bottom
    },
    messageId,
    { timeout: 30000 }
  )
  const geo = await targetGeometry(page, messageId)
  expect(geo).not.toBeNull()
  return geo!
}

/** Restored original MessageOutline body (collapsed narrow strip, hover expands). */
function outlineBodySelector(): string {
  return '[data-testid="conversation-navigation"] > div > div'
}

/**
 * Hover the collapsed outline's own hover surface.
 *
 * The surface is the ring around the compact body, not a row: rows stay
 * transparent to the pointer until the expand switch has settled, so the ring is
 * what a pointer can enter while the outline is compact (it is the body's own box
 * plus a 10px margin on every side). The point offset stays inside the ring's
 * left band, which the rail never covers, so the move lands on the ring itself
 * instead of on the body beside it.
 */
async function hoverOriginalOutline(page: any): Promise<void> {
  const halo = page.locator('[data-testid="conversation-nav-hitzone"]').first()
  await halo.hover({ position: { x: 4, y: 24 }, timeout: 10000 })
  // The rows take the pointer only once the switch has settled: wait for the
  // gate the way the next real hover would experience it.
  await page.waitForFunction(
    () => {
      const panel = document.querySelector('[data-testid="conversation-nav-panel"]')
      return panel?.getAttribute('data-outline-interactive') === 'ready'
    },
    undefined,
    { timeout: 10000 }
  )
  // Hover reveals the single-line text (original CSS: display block + opacity 1 on body:hover).
  await page.waitForFunction(
    () => {
      const landmark = document.querySelector('[data-testid="conversation-navigation"]')
      const body = landmark?.querySelector('[data-testid="conversation-nav-panel"]')
        ?.parentElement as HTMLElement | null
      if (!landmark || !body) return false
      const text = body.querySelector('[data-testid^="conversation-nav-item-"] > div:last-child') as HTMLElement | null
      if (!text) return false
      const style = getComputedStyle(text)
      return style.display !== 'none' && Number.parseFloat(style.opacity) > 0.5
    },
    undefined,
    { timeout: 10000 }
  )
}

/** Production-cap geometry of the hover-expanded outline body (real rects only). */
interface OutlineMetrics {
  overflowY: string
  landmarkPosition: string
  fontSize: string | null
  width: number
  height: number
  left: number
  right: number
  landmarkWidth: number
  landmarkLeft: number
  landmarkRight: number
  parentWidth: number | null
  parentHeight: number | null
  parentLeft: number | null
  parentRight: number | null
  scrollHeight: number
  clientHeight: number
  viewportWidth: number
  viewportHeight: number
}

async function readOutlineMetrics(page: any): Promise<OutlineMetrics | null> {
  return page.evaluate(() => {
    const landmark = document.querySelector('[data-testid="conversation-navigation"]')
    const list = landmark?.querySelector('[data-testid="conversation-nav-panel"]')?.parentElement as HTMLElement | null
    if (!list || !landmark) return null
    const parent = landmark.parentElement as HTMLElement | null
    const text = list.querySelector('[data-testid^="conversation-nav-item-"] > div:last-child') as HTMLElement | null
    const style = getComputedStyle(list as HTMLElement)
    const landmarkStyle = getComputedStyle(landmark as HTMLElement)
    const rect = (list as HTMLElement).getBoundingClientRect()
    const landmarkRect = (landmark as HTMLElement).getBoundingClientRect()
    const parentRect = parent ? parent.getBoundingClientRect() : null
    return {
      overflowY: style.overflowY,
      landmarkPosition: landmarkStyle.position,
      fontSize: text ? getComputedStyle(text).fontSize : null,
      width: rect.width,
      height: rect.height,
      left: rect.left,
      right: rect.right,
      landmarkWidth: landmarkRect.width,
      landmarkLeft: landmarkRect.left,
      landmarkRight: landmarkRect.right,
      parentWidth: parentRect ? parentRect.width : null,
      parentHeight: parentRect ? parentRect.height : null,
      parentLeft: parentRect ? parentRect.left : null,
      parentRight: parentRect ? parentRect.right : null,
      scrollHeight: (list as HTMLElement).scrollHeight,
      clientHeight: (list as HTMLElement).clientHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    }
  })
}

/** Vertical-centering geometry: outline body center vs reading-area centers (real rects only). */
interface OutlineCentering {
  bodyCenterY: number
  parentCenterY: number
  messagesCenterY: number
  bodyHeight: number
  parentHeight: number
}

async function readOutlineCentering(page: any): Promise<OutlineCentering | null> {
  return page.evaluate(() => {
    const landmark = document.querySelector('[data-testid="conversation-navigation"]')
    const body = landmark?.querySelector('[data-testid="conversation-nav-panel"]')?.parentElement as HTMLElement | null
    const parent = landmark?.parentElement as HTMLElement | null
    const messages = document.getElementById('messages')
    if (!body || !landmark || !parent || !messages) return null
    const b = body.getBoundingClientRect()
    const p = parent.getBoundingClientRect()
    const m = messages.getBoundingClientRect()
    return {
      bodyCenterY: b.top + b.height / 2,
      parentCenterY: p.top + p.height / 2,
      messagesCenterY: m.top + m.height / 2,
      bodyHeight: b.height,
      parentHeight: p.height
    }
  })
}

/**
 * Strict centering contract (pure-CSS flex): the body center matches the
 * reading-area (positioned parent) center within 3px in both collapsed and
 * expanded states, for short and max-height-clamped long lists. The
 * #messages box fills the same positioned parent, so its center agrees
 * within a small box-offset tolerance (8px) rather than the exact 3px.
 */
function expectOutlineCentered(c: OutlineCentering, label: string): void {
  expect(Math.abs(c.bodyCenterY - c.parentCenterY), `${label} body centered in reading area`).toBeLessThanOrEqual(3)
  expect(Math.abs(c.bodyCenterY - c.messagesCenterY), `${label} body centered vs #messages`).toBeLessThanOrEqual(8)
}

/** Stable viewport: scrollTop unchanged across samples (no drift, no keeper pull-back). */
async function expectStableScrollTop(page: any, samples = 3, gapMs = 250, tol = 2): Promise<number> {
  const tops: number[] = []
  for (let i = 0; i < samples; i++) {
    tops.push(await readScrollTop(page))
    await page.waitForTimeout(gapMs)
  }
  for (const t of tops) {
    expect(Math.abs(t - tops[0])).toBeLessThanOrEqual(tol)
  }
  return tops[0]
}

/** Focused T3 hold thresholds (same numerics as streaming-click-pause.spec.ts). */
const ANCHOR_TOL = 12
const HOLD_GROWTH = 500
const PAUSED_MIN = 200

/** Extended slow-stream budget from the real fixture (same 60ms pacing, ~18120ms, ~8200 chars). */
function extendedSlowStreamTotalLength(): number {
  return getExtendedSlowStreamReply('mock-model').length
}

/** Length/status of one streaming main-text block (spec-local, same pattern as pause legs). */
async function streamBlockState(page: any, blockId: string): Promise<{ status: string; length: number } | null> {
  return page.evaluate((id: string) => {
    const s = (window as any).store?.getState()
    const block = s?.messageBlocks?.entities?.[id]
    if (!block || block.type !== 'main_text') return null
    return { status: block.status as string, length: (block.content as string)?.length ?? 0 }
  }, blockId)
}

/** Id of the longest streaming main-text block (the active slow stream). */
async function findStreamingBlockId(page: any): Promise<string | null> {
  return page.evaluate(() => {
    const s = (window as any).store?.getState()
    if (!s?.messageBlocks?.entities) return null
    let best: string | null = null
    let bestLen = -1
    for (const block of Object.values(s.messageBlocks.entities) as any[]) {
      if (block?.type === 'main_text' && block?.status === 'streaming' && typeof block?.content === 'string') {
        if (block.content.length > bestLen) {
          bestLen = block.content.length
          best = block.id
        }
      }
    }
    return best
  })
}

async function waitForBlockGrowth(page: any, blockId: string, minLength: number): Promise<void> {
  await page.waitForFunction(
    ({ id, min }: { id: string; min: number }) => {
      const s = (window as any).store?.getState()
      const block = s?.messageBlocks?.entities?.[id]
      return !!block && typeof block.content === 'string' && block.content.length >= min
    },
    { id: blockId, min: minLength },
    { timeout: 30000 }
  )
}

/** Crossing-first visible anchor + container-relative offset (repo convention, same as pause legs). */
async function readAnchor(page: any): Promise<Anchor | null> {
  return page.evaluate(() => {
    const container = document.querySelector('#messages') as HTMLElement | null
    if (!container) return null
    const c = container.getBoundingClientRect()
    const rows = Array.from(
      document.querySelectorAll('#messages [data-message-id]:not([data-testid="answer-group-selector"])')
    ) as HTMLElement[]
    const byId = new Map<string, HTMLElement[]>()
    for (const row of rows) {
      if (row.getAttribute('data-testid') === 'answer-group-selector') continue
      const id = row.getAttribute('data-message-id')
      if (!id) continue
      const list = byId.get(id)
      if (list) list.push(row)
      else byId.set(id, [row])
    }
    const cands: { id: string; top: number; bottom: number }[] = []
    for (const [id, els] of byId) {
      const box = els.find((el) => el.id === `message-${id}`) ?? els[0]
      const r = box.getBoundingClientRect()
      cands.push({ id, top: r.top, bottom: r.bottom })
    }
    if (cands.length === 0) return null
    const crossing = cands.find((x) => x.top <= c.top && x.bottom > c.top) ?? null
    const picked = crossing ?? cands.filter((x) => x.top >= c.top).sort((a, b) => a.top - b.top)[0] ?? cands[0]
    return { id: picked.id, offset: picked.top - c.top }
  })
}

/**
 * T3 hold-entry settle (diagnostic-probe anchored: 2026-10-13 ui:observe
 * t3-quiet-vs-drift-probe reproduced the reported hold flip on current
 * bundles — immediate baseline 162ms post-wheel at len 1162 / offset +6.4
 * shifted 40px within 40ms with scrollTop fixed at -1568 (reverse-flow frame),
 * rows through +594 chars with scrollTop never moving). The 8x150ms
 * real-wheel burst outpaces settled render, so a baseline taken immediately
 * measures input settling, not the keeper. The baseline therefore waits for
 * genuine user-input completion: real-wheel quiet (no new wheel for at
 * least T3_WHEEL_QUIET_MS, derived from the 150ms input cadence) plus a
 * stable visible anchor (same row, offsets within T3_SETTLE_TOL across
 * three consecutive 150ms frames — anchor-offset stability, never raw
 * scrollTop, which streaming compensation legitimately moves) plus
 * required row overlap (visible height >= T3_MIN_OVERLAP_PX so an
 * edge-touching row cannot be picked). Finite deadline: expiry throws with
 * the last samples attached (drift evidence preserved, never skipped).
 * Hold numerics below (500 / same-ID / 12px / 200px / click-return + 500)
 * are unchanged.
 */
const T3_WHEEL_QUIET_MS = 500
const T3_SETTLE_TOL = 8
const T3_MIN_OVERLAP_PX = 60
const T3_SETTLE_DEADLINE_MS = 8000

interface QuietAnchor extends Anchor {
  visibleHeight: number
  quietMs: number
}

async function anchorVisibleHeight(page: any, id: string): Promise<number> {
  return page.evaluate((messageId: string) => {
    const container = document.getElementById('messages')
    const target = document.getElementById(`message-${messageId}`)
    if (!container || !target) return 0
    const c = container.getBoundingClientRect()
    const r = target.getBoundingClientRect()
    return Math.max(0, Math.min(r.bottom, c.bottom) - Math.max(r.top, c.top))
  }, id)
}

async function waitForQuietReadingAnchor(page: any, lastWheelTime: number): Promise<QuietAnchor> {
  const deadline = Date.now() + T3_SETTLE_DEADLINE_MS
  const samples: Anchor[] = []
  for (;;) {
    const current = await readAnchor(page)
    if (current) {
      samples.push(current)
      if (samples.length > 3) samples.shift()
    }
    const quietMs = Date.now() - lastWheelTime
    if (current && samples.length === 3 && quietMs >= T3_WHEEL_QUIET_MS) {
      const sameRow = samples.every((s) => s.id === current.id)
      const spread = Math.max(...samples.map((s) => s.offset)) - Math.min(...samples.map((s) => s.offset))
      if (sameRow && spread <= T3_SETTLE_TOL) {
        const visibleHeight = await anchorVisibleHeight(page, current.id)
        if (visibleHeight >= T3_MIN_OVERLAP_PX) {
          return { id: current.id, offset: current.offset, visibleHeight, quietMs }
        }
      }
    }
    if (Date.now() >= deadline) {
      const tail = samples.map((s) => `${s.id.slice(0, 8)}@${s.offset.toFixed(1)}`).join(',')
      throw new Error(
        `T3 hold entry never settled within ${T3_SETTLE_DEADLINE_MS}ms ` +
          `(wheel-quiet ${T3_WHEEL_QUIET_MS}ms + same-row 3-frame spread<=${T3_SETTLE_TOL}px + overlap>=${T3_MIN_OVERLAP_PX}px; last=[${tail}])`
      )
    }
    await page.waitForTimeout(150)
  }
}

/**
 * Spec-local authority seed for one mixed attachment + body user message plus
 * its assistant reply (real IPC/SQLite, no live files: only block metadata is
 * persisted and read back through the snapshot — never file I/O).
 *
 * The user message carries one MAIN_TEXT block (`Test`) plus four attachment
 * blocks in order — IMAGE, FILE audio, IMAGE, FILE document (the last one
 * keeps a real stored filename to prove names never surface) — so the
 * navigation row must read the attachment prefix joined directly with the
 * body (`[Image][Audio][Image][Document]Test`) with no counts, merging,
 * spaces, or filenames.
 */
async function seedMixedAttachmentSequence(
  page: any,
  liveAssistantId: string,
  topicId: string,
  name: string,
  startIndex: number,
  fileName: string
): Promise<string> {
  const userIdx = startIndex
  const asstIdx = startIndex + 1
  const userId = `${topicId}-msg-${pad(userIdx, 5)}`
  const asstId = `${topicId}-msg-${pad(asstIdx, 5)}`
  const imageBlockA = `${topicId}-block-${pad(userIdx, 5)}-img-a`
  const audioBlockB = `${topicId}-block-${pad(userIdx, 5)}-aud-b`
  const imageBlockC = `${topicId}-block-${pad(userIdx, 5)}-img-c`
  const docBlockD = `${topicId}-block-${pad(userIdx, 5)}-doc-d`
  const textBlockT = `${topicId}-block-${pad(userIdx, 5)}-txt-t`
  const asstBlockId = `${topicId}-block-${pad(asstIdx, 5)}`
  const stamp = '2026-01-01T00:00:00.000Z'
  const entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = [
    {
      message: {
        id: userId,
        topicId,
        role: 'user',
        assistantId: liveAssistantId,
        createdAt: stamp,
        updatedAt: stamp,
        status: 'success',
        blocks: [textBlockT, imageBlockA, audioBlockB, imageBlockC, docBlockD],
        sortOrder: userIdx
      },
      blocks: [
        {
          id: textBlockT,
          messageId: userId,
          type: 'main_text',
          content: 'Test',
          status: 'success',
          createdAt: stamp,
          updatedAt: stamp
        },
        {
          id: imageBlockA,
          messageId: userId,
          type: 'image',
          status: 'success',
          createdAt: stamp,
          updatedAt: stamp
        },
        {
          id: audioBlockB,
          messageId: userId,
          type: 'file',
          file: {
            id: `${topicId}-file-mixed-audio`,
            name: '',
            origin_name: '',
            path: '/tmp/seed-song.mp3',
            size: 512,
            ext: '.mp3',
            type: 'audio'
          },
          status: 'success',
          createdAt: stamp,
          updatedAt: stamp
        },
        {
          id: imageBlockC,
          messageId: userId,
          type: 'image',
          status: 'success',
          createdAt: stamp,
          updatedAt: stamp
        },
        {
          id: docBlockD,
          messageId: userId,
          type: 'file',
          file: {
            id: `${topicId}-file-attach`,
            name: fileName,
            origin_name: fileName,
            path: `/tmp/${fileName}`,
            size: 1024,
            ext: '.pdf',
            type: 'document'
          },
          status: 'success',
          createdAt: stamp,
          updatedAt: stamp
        }
      ]
    },
    {
      message: {
        id: asstId,
        topicId,
        role: 'assistant',
        assistantId: liveAssistantId,
        createdAt: stamp,
        updatedAt: stamp,
        status: 'success',
        blocks: [asstBlockId],
        sortOrder: asstIdx
      },
      blocks: [
        {
          id: asstBlockId,
          messageId: asstId,
          type: 'main_text',
          content: 'assistant reply after attachment',
          status: 'success',
          createdAt: stamp,
          updatedAt: stamp
        }
      ]
    }
  ]
  const persist = await page.evaluate(
    async ({
      topicId,
      assistantId,
      name,
      entries
    }: {
      topicId: string
      assistantId: string
      name: string
      entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }>
    }) => {
      try {
        const api = (window as any).api as any
        const chatDb = api?.chatDb
        if (!chatDb || typeof chatDb.ensureTopic !== 'function' || typeof chatDb.pasteMessagesToTopic !== 'function') {
          return { ok: false, err: 'chatDb missing' }
        }
        const ensured = await chatDb.ensureTopic({ topicId, assistantId, name })
        if (!ensured || ensured.ok !== true) return { ok: false, err: `ensureTopic failed ${JSON.stringify(ensured)}` }
        const pasted = await chatDb.pasteMessagesToTopic({ topicId, entries })
        if (!pasted || pasted.ok !== true) return { ok: false, err: `paste failed ${JSON.stringify(pasted)}` }
        return { ok: true }
      } catch (e) {
        return { ok: false, err: e instanceof Error ? e.message : String(e) }
      }
    },
    { topicId, assistantId: liveAssistantId, name, entries }
  )
  expect(persist.ok, `attachment persist failed: ${(persist as any).err}`).toBe(true)
  return userId
}

test.describe('conversation navigation redesign', () => {
  test.setTimeout(180000)

  test('T1 whole-route user list + stable-ID around navigation', async ({ mainWindow, electronApp }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'T1 INTEGRATED UI: settings/setMessageNavigation enable → cold activate 50-msg topic (20 loaded) → LEFT conversation list holds all 25 effective-route user messages incl. window-outside head in chronological order against fetchWholeTopicSnapshot oracle with loaded Redux/DOM bounded → click head item navigates by stable ID (around-target head renders). Deterministic mocked provider.'
    })
    const page = mainWindow
    const liveAssistantId = await prepareDisplayCountAndAssistant(page)
    const topicId = `convnav-t1-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const seedContent = `convnav-content-${'x'.repeat(20)}`
    await seedNavTopic(page, liveAssistantId, topicId, SYNTHETIC_TOTAL, (i) => `${seedContent}-${pad(i, 5)}`)
    await activateTopicAndWaitForBootstrap(page, topicId)
    await enableConversationNavigation(page)

    const headId = `${topicId}-msg-${pad(0, 5)}`
    const headContent = `${seedContent}-${pad(0, 5)}`

    // Loaded projection stays bounded before navigation.
    const pre = await page.evaluate((topicId: string) => {
      const s = (window as any).store.getState()
      return { ids: [...(s.messages?.messageIdsByTopic?.[topicId] ?? [])] }
    }, topicId)
    expect(pre.ids.length).toBe(DISPLAY_LIMIT)
    expect(pre.ids).not.toContain(headId)

    // Whole-topic oracle: user IDs in effective-route order.
    const snap: any = await page.evaluate(
      async (topicId: string) => await (window as any).api.chatDb.fetchWholeTopicSnapshot({ topicId }),
      topicId
    )
    expect(snap.ok).toBe(true)
    const expectedUserIds = (snap.value.messages as any[]).filter((m) => m.role === 'user').map((m) => m.id)
    expect(expectedUserIds.length).toBe(SYNTHETIC_TOTAL / 2)

    // The LEFT list holds every user message incl. the window-outside head.
    const nav = page.getByTestId('conversation-navigation')
    await expect(nav).toBeVisible({ timeout: 20000 })
    await expect.poll(async () => (await navItemIds(page)).length, { timeout: 20000 }).toBe(expectedUserIds.length)
    expect(await navItemIds(page)).toEqual(expectedUserIds.map((id) => `conversation-nav-item-${id}`))
    await expect(nav).toContainText(headContent, { timeout: 10000 })

    // No assistant message is listed.
    const assistantListed = await page.evaluate(
      () => document.querySelectorAll('[data-testid^="conversation-nav-item-"]').length
    )
    expect(assistantListed).toBe(expectedUserIds.length)

    // Restored original outline: hovering the collapsed strip expands the
    // body (narrow indicators -> text). The 25-row body is bounded
    // (max-height min(100%, 45vh, 420px), max-width min(320px, 100% - 24px))
    // and internally scrollable on hover —
    // never grows with content, never shifts the chat layout.
    await hoverOriginalOutline(page)
    const listMetrics = await readOutlineMetrics(page)
    expect(listMetrics).not.toBeNull()
    expect(['auto', 'scroll']).toContain(listMetrics!.overflowY)
    expect(listMetrics!.landmarkPosition).toBe('absolute')
    expect(listMetrics!.fontSize).toBe('13px')
    expect(listMetrics!.scrollHeight).toBeGreaterThan(listMetrics!.clientHeight)
    // Production caps via real geometry (never CSS string matching).
    expect(listMetrics!.height).toBeLessThanOrEqual(420 + 1)
    expect(listMetrics!.height).toBeLessThanOrEqual(listMetrics!.viewportHeight * 0.45 + 1)
    expect(listMetrics!.parentHeight).not.toBeNull()
    expect(listMetrics!.height).toBeLessThanOrEqual(listMetrics!.parentHeight! + 1)
    expect(listMetrics!.width).toBeLessThanOrEqual(320 + 1)
    expect(listMetrics!.landmarkWidth).toBeGreaterThan(0)
    expect(listMetrics!.width).toBeLessThanOrEqual(listMetrics!.landmarkWidth - 24 + 2)
    expect(listMetrics!.parentWidth).not.toBeNull()
    expect(listMetrics!.width).toBeLessThanOrEqual(listMetrics!.parentWidth! - 24 + 1)
    // No horizontal overflow outside the positioning parent.
    expect(listMetrics!.left).toBeGreaterThanOrEqual(listMetrics!.parentLeft! - 1)
    expect(listMetrics!.right).toBeLessThanOrEqual(listMetrics!.parentRight! + 1)
    // Long clamped list stays vertically centered while hover-expanded
    // (max-height clamp does not pull the body toward the top).
    const longCentered = await readOutlineCentering(page)
    expect(longCentered).not.toBeNull()
    expectOutlineCentered(longCentered!, 'T1 long expanded')

    // Wide-window proof on the same long list (default window is narrow
    // ~960px): briefly widen the owned window via the existing BrowserWindow
    // handle (same profile/app, no new fixture), re-hover (resize drops
    // hover), re-assert the identical caps, then restore the owned size.
    const initialSize = await electronApp.evaluate(({ BrowserWindow }) => {
      const win = (BrowserWindow as any).getAllWindows()[0]
      return win.getSize() as [number, number]
    })
    const initialInnerWidth = await page.evaluate(() => window.innerWidth)
    await electronApp.evaluate(({ BrowserWindow }) => {
      const win = (BrowserWindow as any).getAllWindows()[0]
      win.setSize(1280, 800)
    })
    try {
      await page.waitForFunction((prev: number) => window.innerWidth !== prev, initialInnerWidth, {
        timeout: 10000
      })
      await hoverOriginalOutline(page)
      const wideMetrics = await readOutlineMetrics(page)
      expect(wideMetrics).not.toBeNull()
      expect(['auto', 'scroll']).toContain(wideMetrics!.overflowY)
      expect(wideMetrics!.fontSize).toBe('13px')
      expect(wideMetrics!.scrollHeight).toBeGreaterThan(wideMetrics!.clientHeight)
      expect(wideMetrics!.height).toBeLessThanOrEqual(420 + 1)
      expect(wideMetrics!.height).toBeLessThanOrEqual(wideMetrics!.viewportHeight * 0.45 + 1)
      expect(wideMetrics!.parentHeight).not.toBeNull()
      expect(wideMetrics!.height).toBeLessThanOrEqual(wideMetrics!.parentHeight! + 1)
      expect(wideMetrics!.width).toBeLessThanOrEqual(320 + 1)
      expect(wideMetrics!.width).toBeLessThanOrEqual(wideMetrics!.landmarkWidth - 24 + 2)
      expect(wideMetrics!.parentWidth).not.toBeNull()
      expect(wideMetrics!.width).toBeLessThanOrEqual(wideMetrics!.parentWidth! - 24 + 1)
      expect(wideMetrics!.left).toBeGreaterThanOrEqual(wideMetrics!.parentLeft! - 1)
      expect(wideMetrics!.right).toBeLessThanOrEqual(wideMetrics!.parentRight! + 1)
      console.log(
        `[E2E] T1 outline caps narrow=${Math.round(listMetrics!.width)}x${Math.round(listMetrics!.height)} wide=${Math.round(wideMetrics!.width)}x${Math.round(wideMetrics!.height)}`
      )
    } finally {
      await electronApp.evaluate(({ BrowserWindow }, size: [number, number]) => {
        const win = (BrowserWindow as any).getAllWindows()[0]
        try {
          win.setSize(size[0], size[1])
        } catch {}
      }, initialSize)
      try {
        await page.waitForFunction((prev: number) => Math.abs(window.innerWidth - prev) <= 2, initialInnerWidth, {
          timeout: 10000
        })
      } catch {}
    }
    // Re-establish hover after the restore for the stable-ID click below.

    // Click the window-outside head item: stable-ID navigation positions it.
    // Real mouse click on the original item (role=button div with dot+text),
    // never forced/JS. Geometry (not CSS display) is the jump oracle.
    await hoverOriginalOutline(page)
    await page.getByTestId(`conversation-nav-item-${headId}`).click({ timeout: 10000 })
    // Physical proof: the head row genuinely intersects the #messages
    // viewport, top-edge aligned (historical target, geometrically possible),
    // after a real viewport move — then holds stable through observers.
    const headGeo = await waitForTopAlignment(page, headId)
    expect(intersectsViewport(headGeo)).toBe(true)
    await expectStableScrollTop(page)

    // Historical-window newer target: after around-navigation the projection
    // is historical (newer messages beyond), so the independent back-to-bottom
    // button must be visible through the existing window flow — asserted via
    // the button oracle, never via direct scroll geometry alone.
    const historicalBackButton = page.getByTestId('conversation-back-to-bottom')
    await expect(historicalBackButton).toBeVisible({ timeout: 10000 })
    // Canonical return: real click reaches the genuine newest bottom.
    await historicalBackButton.click({ timeout: 10000 })
    await page.waitForFunction(
      (tol: number) => {
        const el = document.getElementById('messages') as HTMLElement | null
        return !!el && el.scrollHeight - el.clientHeight - el.scrollTop <= tol
      },
      PRODUCT_BOTTOM_TOL,
      { timeout: 15000 }
    )
    console.log(`[E2E] T1 list=${expectedUserIds.length} head positioned via stable ID`)
  })

  test('T2 quote/long previews, bounded internal scroll, branch-switch isolation', async ({ mainWindow }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'T2 INTEGRATED UI: seed markdown/HTML-quote + long + quote-only + link+body + attachment+body user messages → list shows body-only previews (quoted content absent, no raw HTML, bounded length) with localized fallback for the quote-only item, the in-place localized link label for the link+body row, and the attachment prefix plus body for the mixed attachment+body row (stable-ID click positions it); list is internally scrollable with bounded height → real toolbar fork switches the list to the L1 effective route. Deterministic mocked provider.'
    })
    const page = mainWindow
    const liveAssistantId = await prepareDisplayCountAndAssistant(page)
    const topicId = `convnav-t2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const longBody = `long body segment ${'y'.repeat(600)}`
    const contents = [
      'How do I configure retries for the client?',
      // Blank line before the trailing body: without it CommonMark parses the
      // last line as a lazy continuation of the blockquote, so the seed keeps
      // the paragraph boundary the preview needs.
      `My question about timeouts.\n> quoted reply from the docs that must not preview\n\nMore of my own words.`,
      `Please explain this snippet:\n<blockquote><p>quoted html that must not preview</p></blockquote>\nKeep this explanation request.`,
      longBody,
      `> only a quote, nothing else`,
      `https://example.com\nTest`
    ]
    await seedNavTopic(page, liveAssistantId, topicId, contents.length * 2, (i) =>
      i % 2 === 0 ? contents[i / 2] : `assistant reply ${i}`
    )
    const attachFileName = 'nav-attachment-report.pdf'
    const attachUserId = await seedMixedAttachmentSequence(
      page,
      liveAssistantId,
      topicId,
      `Nav Test ${topicId}`,
      contents.length * 2,
      attachFileName
    )
    // Unnamed first-attachment rows through the real IPC/SQLite pipeline
    // (no live files: block metadata only): image without a file object,
    // video by private filePath, a code block, and FILE audio/text/document
    // rows with typed metadata but no readable name — covering the
    // many-unnamed screenshot case with first-kind labels.
    const extraBase = contents.length * 2 + 2
    const extraEntries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = []
    const extraDefs: Array<{
      kind: 'image' | 'video' | 'code' | 'file-audio' | 'file-text' | 'file-document'
      userIdx: number
    }> = [
      { kind: 'image', userIdx: extraBase },
      { kind: 'video', userIdx: extraBase + 2 },
      { kind: 'code', userIdx: extraBase + 4 },
      { kind: 'file-audio', userIdx: extraBase + 6 },
      { kind: 'file-text', userIdx: extraBase + 8 },
      { kind: 'file-document', userIdx: extraBase + 10 }
    ]
    const fileMetaFor = (kind: 'file-audio' | 'file-text' | 'file-document'): Record<string, unknown> => {
      if (kind === 'file-audio')
        return {
          id: `${topicId}-file-audio`,
          name: '',
          origin_name: '',
          path: '/tmp/seed-sound.mp3',
          size: 128,
          ext: '.mp3',
          type: 'audio'
        }
      if (kind === 'file-text')
        return {
          id: `${topicId}-file-text`,
          name: '',
          origin_name: '',
          path: '/tmp/seed-note.md',
          size: 128,
          ext: '.md',
          type: 'text'
        }
      return {
        id: `${topicId}-file-doc`,
        name: '',
        origin_name: '',
        path: '/tmp/seed-doc.pdf',
        size: 128,
        ext: '.pdf',
        type: 'document'
      }
    }
    for (const def of extraDefs) {
      const userId = `${topicId}-msg-${pad(def.userIdx, 5)}`
      const asstId = `${topicId}-msg-${pad(def.userIdx + 1, 5)}`
      const userBlockId = `${topicId}-block-${pad(def.userIdx, 5)}`
      const asstBlockId = `${topicId}-block-${pad(def.userIdx + 1, 5)}`
      const stamp = '2026-01-01T00:00:00.000Z'
      // Long-sequence regression within the existing single-FILE document-only
      // pair shape (no new message count): the file-document row carries 40
      // document blocks in order so the nav row must read the exact 40-repeat
      // sequential kind labels with single-line ellipsis overflow. Other pairs
      // keep their single-block shape (mixed pair already proves typed docs).
      const isLongDocSequence = def.kind === 'file-document'
      const LONG_DOC_BLOCKS = 40
      const userBlockIds: string[] =
        isLongDocSequence === true
          ? Array.from({ length: LONG_DOC_BLOCKS }, (_, k) => `${userBlockId}-long-${pad(k, 2)}`)
          : [userBlockId]
      const userBlocks: Array<Record<string, unknown>> =
        isLongDocSequence === true
          ? userBlockIds.map((bid, k) => ({
              id: bid,
              messageId: userId,
              type: 'file',
              file: {
                id: `${topicId}-file-doc-long-${pad(k, 2)}`,
                name: '',
                origin_name: '',
                path: '/tmp/seed-doc-long.pdf',
                size: 128,
                ext: '.pdf',
                type: 'document'
              },
              status: 'success',
              createdAt: stamp,
              updatedAt: stamp
            }))
          : [
              def.kind === 'image'
                ? {
                    id: userBlockId,
                    messageId: userId,
                    type: 'image',
                    status: 'success',
                    createdAt: stamp,
                    updatedAt: stamp
                  }
                : def.kind === 'video'
                  ? {
                      id: userBlockId,
                      messageId: userId,
                      type: 'video',
                      filePath: '/tmp/seed-clip.mp4',
                      status: 'success',
                      createdAt: stamp,
                      updatedAt: stamp
                    }
                  : def.kind === 'code'
                    ? {
                        id: userBlockId,
                        messageId: userId,
                        type: 'code',
                        content: 'print("hello")',
                        language: 'python',
                        status: 'success',
                        createdAt: stamp,
                        updatedAt: stamp
                      }
                    : {
                        id: userBlockId,
                        messageId: userId,
                        type: 'file',
                        file: fileMetaFor(def.kind),
                        status: 'success',
                        createdAt: stamp,
                        updatedAt: stamp
                      }
            ]
      extraEntries.push(
        {
          message: {
            id: userId,
            topicId,
            role: 'user',
            assistantId: liveAssistantId,
            createdAt: stamp,
            updatedAt: stamp,
            status: 'success',
            blocks: userBlockIds,
            sortOrder: def.userIdx
          },
          blocks: userBlocks
        },
        {
          message: {
            id: asstId,
            topicId,
            role: 'assistant',
            assistantId: liveAssistantId,
            createdAt: stamp,
            updatedAt: stamp,
            status: 'success',
            blocks: [asstBlockId],
            sortOrder: def.userIdx + 1
          },
          blocks: [
            {
              id: asstBlockId,
              messageId: asstId,
              type: 'main_text',
              content: 'assistant reply after unnamed attachment',
              status: 'success',
              createdAt: stamp,
              updatedAt: stamp
            }
          ]
        }
      )
    }
    const extraPersist = await page.evaluate(
      async ({
        topicId,
        assistantId,
        name,
        entries
      }: {
        topicId: string
        assistantId: string
        name: string
        entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }>
      }) => {
        try {
          const api = (window as any).api as any
          const pasted = await api.chatDb.pasteMessagesToTopic({ topicId, entries })
          if (!pasted || pasted.ok !== true) return { ok: false, err: `paste failed ${JSON.stringify(pasted)}` }
          return { ok: true }
        } catch (e) {
          return { ok: false, err: e instanceof Error ? e.message : String(e) }
        }
      },
      { topicId, assistantId: liveAssistantId, name: `Nav Test ${topicId}`, entries: extraEntries }
    )
    expect(extraPersist.ok, `unnamed attachment persist failed: ${(extraPersist as any).err}`).toBe(true)
    const unnamedImageId = `${topicId}-msg-${pad(extraBase, 5)}`
    const unnamedVideoId = `${topicId}-msg-${pad(extraBase + 2, 5)}`
    const codeAttachId = `${topicId}-msg-${pad(extraBase + 4, 5)}`
    const fileAudioId = `${topicId}-msg-${pad(extraBase + 6, 5)}`
    const fileTextId = `${topicId}-msg-${pad(extraBase + 8, 5)}`
    const fileDocId = `${topicId}-msg-${pad(extraBase + 10, 5)}`
    // Bootstrap stays bounded by DISPLAY_LIMIT (20): T2 now seeds 26 total
    // (12 contents + 2 attachment pair + 12 unnamed/code/FILE rows), so the
    // loaded window holds the newest 20, not the whole topic. The nav list
    // below asserts the whole-route oracle separately.
    await activateTopicAndWaitForBootstrap(page, topicId)
    await enableConversationNavigation(page)

    const nav = page.getByTestId('conversation-navigation')
    await expect(nav).toBeVisible({ timeout: 20000 })
    await expect.poll(async () => (await navItemIds(page)).length, { timeout: 20000 }).toBe(contents.length + 7)

    // Body-only previews: quoted content absent, body present, no raw HTML.
    await expect(nav).toContainText('How do I configure retries', { timeout: 10000 })
    await expect(nav).toContainText('My question about timeouts.', { timeout: 10000 })
    await expect(nav).toContainText('More of my own words.', { timeout: 10000 })
    await expect(nav).not.toContainText('quoted reply from the docs')
    await expect(nav).toContainText('Keep this explanation request.', { timeout: 10000 })
    await expect(nav).not.toContainText('quoted html that must not preview')
    const longItemText = await page.getByTestId(`conversation-nav-item-${topicId}-msg-${pad(6, 5)}`).textContent()
    expect(longItemText ?? '').toContain('long body segment')
    expect((longItemText ?? '').length).toBeLessThanOrEqual(280)
    // Link+body row reuses the last contents entry: the bare URL is replaced
    // in place by the localized link label at its original position (all
    // locales), with the boundary newline joined (no added space), and no
    // leaked URL.
    const linkBodyItem = page.getByTestId(`conversation-nav-item-${topicId}-msg-${pad(10, 5)}`)
    await expect(linkBodyItem).toHaveText(/\[(Link|链接|連結)\]Test/)
    expect((await linkBodyItem.textContent()) ?? '').not.toContain('example.com')
    // Quote-only item stays navigable with a localized fallback.
    const quoteOnlyItem = page.getByTestId(`conversation-nav-item-${topicId}-msg-${pad(8, 5)}`)
    await expect(quoteOnlyItem).toContainText(/Quoted message|引用消息|引用訊息/)
    // Mixed attachment+body item stays navigable with the attachment prefix
    // joined directly with the body in block order (IMAGE, FILE audio,
    // IMAGE, FILE document, then `Test`): no counts/merging/spaces, and the
    // stored filename never surfaces
    // (metadata only — no path, query, filename, or internal ID leaks).
    const attachItem = page.getByTestId(`conversation-nav-item-${attachUserId}`)
    await expect(attachItem).toHaveText(
      /^\[(Image|图片|圖片)\]\[(Audio|音频|音訊)\]\[(Image|图片|圖片)\]\[(Document|文档|文件)\]Test$/
    )
    const attachText = (await attachItem.textContent()) ?? ''
    expect(attachText).not.toContain(attachFileName)
    expect(attachText).not.toContain('nav-attachment')
    expect(attachText).not.toContain('seed-song')
    expect(attachText).not.toContain('/tmp/')
    // Unnamed first attachments show their exact bracketed localized kind
    // (never a bare total/count, never a private path): image / video /
    // code / FILE audio / FILE text / FILE document via the real pipeline.
    const unnamedImageItem = page.getByTestId(`conversation-nav-item-${unnamedImageId}`)
    await expect(unnamedImageItem).toHaveText(/\[(Image|图片|圖片)\]/)
    expect(((await unnamedImageItem.textContent()) ?? '').toLowerCase()).not.toContain('tmp')
    const unnamedVideoItem = page.getByTestId(`conversation-nav-item-${unnamedVideoId}`)
    await expect(unnamedVideoItem).toHaveText(/\[(Video|视频|影片)\]/)
    const unnamedVideoText = (await unnamedVideoItem.textContent()) ?? ''
    expect(unnamedVideoText).not.toContain('/tmp/')
    expect(unnamedVideoText).not.toContain('seed-clip')
    expect(unnamedVideoText).not.toMatch(/(^|\s)1 video/i)
    const codeAttachItem = page.getByTestId(`conversation-nav-item-${codeAttachId}`)
    await expect(codeAttachItem).toHaveText(/\[(Code|代码|程式碼)\]/)
    const fileAudioItem = page.getByTestId(`conversation-nav-item-${fileAudioId}`)
    await expect(fileAudioItem).toHaveText(/\[(Audio|音频|音訊)\]/)
    expect(((await fileAudioItem.textContent()) ?? '').toLowerCase()).not.toContain('tmp')
    const fileTextItem = page.getByTestId(`conversation-nav-item-${fileTextId}`)
    await expect(fileTextItem).toHaveText(/\[(Text|文本|文字)\]/)
    const fileDocItem = page.getByTestId(`conversation-nav-item-${fileDocId}`)
    const fileDocText = (await fileDocItem.textContent()) ?? ''
    // Long-sequence regression within the same single-FILE document-only pair:
    // 40 document blocks in order read as the exact 40-repeat sequential kind
    // labels (same locale case repeated, no counts/merging/spaces/dots) with
    // no filenames/paths; the native title carries the full sequence while
    // single-line ellipsis overflows (scrollWidth > clientWidth).
    expect(['[Document]'.repeat(40), '[文档]'.repeat(40), '[文件]'.repeat(40)]).toContain(fileDocText)
    expect(fileDocText).not.toContain('/tmp/')
    expect(fileDocText).not.toContain('seed-doc')
    // Collapsed strip keeps text display:none (0 widths): expand via the
    // existing outline hover, then confirm this row's text is displayed.
    await hoverOriginalOutline(page)
    await expect(fileDocItem.locator('div:last-child')).toBeVisible({ timeout: 10000 })
    await page.waitForFunction(
      (id: string) => {
        const text = document.querySelector(
          `[data-testid="conversation-nav-item-${id}"] > div:last-child`
        ) as HTMLElement | null
        if (!text) return false
        const style = getComputedStyle(text)
        return style.display !== 'none' && Number.parseFloat(style.opacity) > 0.5
      },
      fileDocId,
      { timeout: 10000 }
    )
    const fileDocBox = await fileDocItem.evaluate((el) => {
      const text = el.querySelector('div:last-child') as HTMLElement | null
      if (!text) return null
      const style = getComputedStyle(text)
      return {
        title: (el as HTMLElement).getAttribute('title') ?? null,
        whiteSpace: style.whiteSpace,
        textOverflow: style.textOverflow,
        scrollWidth: (text as HTMLElement).scrollWidth,
        clientWidth: (text as HTMLElement).clientWidth
      }
    })
    expect(fileDocBox).not.toBeNull()
    expect(fileDocBox!.title).toBe(fileDocText)
    expect(fileDocBox!.whiteSpace).toBe('nowrap')
    expect(fileDocBox!.textOverflow).toBe('ellipsis')
    expect(fileDocBox!.scrollWidth).toBeGreaterThan(fileDocBox!.clientWidth)
    // Stable-ID click positions the attachment+body message in the viewport.
    // Restored original gesture: hover the collapsed strip (narrow dot rail)
    // to expand the body, then a real mouse click on the original item
    // (role=button div with dot+text, title=full text), never forced/JS.
    const attachBefore = await targetGeometry(page, attachUserId)
    expect(attachBefore, 'target resolves before click').not.toBeNull()
    await hoverOriginalOutline(page)
    await attachItem.click({ timeout: 10000 })
    // Physical proof: the attachment row top-aligns at the viewport start
    // after the real click (default start alignment; clamp only out of
    // range), then holds. The 26-row seed keeps 13 newer rows below the
    // attachment target inside the newest 20-row window, so top alignment
    // is geometrically possible — intersection alone understates the
    // contract. No blank filler is added.
    const attachGeo = await waitForTopAlignment(page, attachUserId)
    expect(intersectsViewport(attachGeo)).toBe(true)
    await expectStableScrollTop(page)
    // Restored original CSS identity (verbatim, no styling alterations):
    // single-line ellipsis rows (white-space nowrap + ellipsis, 24px row),
    // native title tooltip carries the full text — never a two-line clamp.
    const originalStyle = await quoteOnlyItem.evaluate((el) => {
      const text = el.querySelector('div:last-child') as HTMLElement | null
      const rowStyle = getComputedStyle(el as HTMLElement)
      const textStyle = text ? getComputedStyle(text) : null
      return {
        rowHeight: rowStyle.height,
        whiteSpace: textStyle?.whiteSpace ?? null,
        textOverflow: textStyle?.textOverflow ?? null,
        fontSize: textStyle?.fontSize ?? null,
        title: (el as HTMLElement).getAttribute('title') ?? null,
        role: (el as HTMLElement).getAttribute('role') ?? null
      }
    })
    expect(originalStyle.role).toBe('button')
    expect(originalStyle.rowHeight).toBe('24px')
    expect(originalStyle.whiteSpace).toBe('nowrap')
    expect(originalStyle.textOverflow).toBe('ellipsis')
    expect(originalStyle.fontSize).toBe('13px')
    expect(typeof originalStyle.title === 'string' && originalStyle.title.length > 0).toBe(true)

    // Internally scrollable with bounded height (never grows with content).
    // Original body: hover reveals overflow-y auto within max-height
    // min(100%, 45vh, 420px) and max-width min(320px, 100% - 24px).
    await hoverOriginalOutline(page)
    const listMetrics = await readOutlineMetrics(page)
    expect(listMetrics).not.toBeNull()
    expect(['auto', 'scroll']).toContain(listMetrics!.overflowY)
    expect(listMetrics!.fontSize).toBe('13px')
    expect(listMetrics!.height).toBeLessThanOrEqual(420 + 1)
    expect(listMetrics!.height).toBeLessThanOrEqual(listMetrics!.viewportHeight * 0.45 + 1)
    expect(listMetrics!.parentHeight).not.toBeNull()
    expect(listMetrics!.height).toBeLessThanOrEqual(listMetrics!.parentHeight! + 1)
    // The 600-char long row wants full width: the cap (not the content)
    // decides, so the wide-window bound is exercised here.
    expect(listMetrics!.width).toBeLessThanOrEqual(320 + 1)
    expect(listMetrics!.width).toBeLessThanOrEqual(listMetrics!.landmarkWidth - 24 + 2)
    expect(listMetrics!.parentWidth).not.toBeNull()
    expect(listMetrics!.width).toBeLessThanOrEqual(listMetrics!.parentWidth! - 24 + 1)
    expect(listMetrics!.left).toBeGreaterThanOrEqual(listMetrics!.parentLeft! - 1)
    expect(listMetrics!.right).toBeLessThanOrEqual(listMetrics!.parentRight! + 1)

    // Branch switch: fork L1 at a mid anchor through the real toolbar button;
    // the list follows the new effective route (route isolation).
    // Loaded projection after the 26-row bootstrap holds the newest 20
    // (idx6..25), so the idx5 assistant anchor is outside. Navigate first via
    // the existing outline stable-ID to its preceding user idx4 (real UI
    // click; around-read makes idx5 resident/visible), then fork.
    const anchorAssistantId = `${topicId}-msg-${pad(5, 5)}`
    const anchorUserId = `${topicId}-msg-${pad(4, 5)}`
    await hoverOriginalOutline(page)
    await page.getByTestId(`conversation-nav-item-${anchorUserId}`).click({ timeout: 10000 })
    await waitForTopAlignment(page, anchorUserId)
    await expectStableScrollTop(page)
    await clickToolbarBranch(page, anchorAssistantId)
    // Fork activation commits asynchronously (toolbar click dispatches an
    // async IPC round-trip); poll the Redux activation instead of racing a
    // single synchronous read. Same assertion, robust timing.
    let activeRoute: string | null = null
    await expect
      .poll(
        async () => {
          activeRoute = await page.evaluate(
            (topicId: string) => (window as any).store.getState().topicBranch?.activeBranchIdByTopic?.[topicId] ?? null,
            topicId
          )
          return activeRoute
        },
        { timeout: 20000 }
      )
      .not.toBeNull()
    expect(activeRoute, 'toolbar fork must activate the L1 route').not.toBeNull()
    const branchId = activeRoute as unknown as string
    const branchSnap: any = await page.evaluate(
      async ({ topicId, branchId }: { topicId: string; branchId: string }) =>
        await (window as any).api.chatDb.fetchWholeTopicSnapshot({ topicId, branchId }),
      { topicId, branchId }
    )
    expect(branchSnap.ok).toBe(true)
    const branchUserIds = (branchSnap.value.messages as any[]).filter((m) => m.role === 'user').map((m) => m.id)
    await expect
      .poll(async () => await navItemIds(page), { timeout: 20000 })
      .toEqual(branchUserIds.map((id) => `conversation-nav-item-${id}`))
    console.log(`[E2E] T2 previews ok, branch route users=${branchUserIds.length}`)
  })

  test('T3 independent back-to-bottom button during streaming', async ({ mainWindow }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'T3 INTEGRATED UI: navigation toggle OFF → button absent at genuine bottom → real slow-stream send + real wheel away reveals the always-available button → away hold proves streaming MAIN_TEXT grows by a reachable amount while the first visible reading anchor holds (row-stable per viewport ADR) → real click returns to bottom and stays pinned through further growth → hidden after completion. Deterministic mocked provider, single-route only.'
    })
    const page = mainWindow as Page
    clearRequestLog()

    // Independence: the toggle stays OFF for this whole test.
    const navToggle = await page.evaluate(() => (window as any).store.getState().settings?.messageNavigation)
    expect(navToggle).toBe(false)

    // Hidden at the genuine physical newest bottom: the button is always
    // mounted, so its hidden gate (disabled / aria-hidden / tabIndex -1 /
    // visibility) is what is asserted here, not DOM absence.
    await expectBackToBottomHidden(page)

    const needle = `convnav button stream ${EXTENDED_SLOW_STREAM_MARKER}`
    const seq = getRequestSequence()
    await uiSendMessage(page, needle)
    // Bounded T3 synchronization: the mock request arrives asynchronously
    // after the renderer IPC round-trip, so an immediate
    // findProductRequestAfter raced the arrival. Wait for early streaming
    // content first (proves the send dispatched, same order as the passing
    // streaming-click-pause legs), then poll the sequence-scoped log.
    await page.waitForFunction(
      () => {
        const s = (window as any).store?.getState()
        if (!s?.messageBlocks?.entities) return false
        for (const block of Object.values(s.messageBlocks.entities) as any[]) {
          if (block?.type === 'main_text' && typeof block?.content === 'string' && block.content.length > 200) {
            return true
          }
        }
        return false
      },
      undefined,
      { timeout: 30000 }
    )
    await expect.poll(async () => findProductRequestAfter(seq), { timeout: 15000 }).not.toBeNull()
    const streamReq = findProductRequestAfter(seq)
    expect(streamReq, 'mock must receive the streaming request').not.toBeNull()
    expect(streamReq!.method).toBe('POST')
    expect(streamReq!.url).toBe('/v1/chat/completions')
    expect((streamReq!.parsed as any)?.model).toBe('mock-model')
    expect((streamReq!.parsed as any)?.stream).toBe(true)
    const sentMessages = (streamReq!.parsed as any)?.messages as Array<{ role: string; content: string }>
    expect(Array.isArray(sentMessages)).toBe(true)
    expect(
      sentMessages.some((m) => m?.role === 'user' && typeof m?.content === 'string' && m.content.includes(needle))
    ).toBe(true)

    // Wait for stream growth, then wheel genuinely away from the bottom.
    await page.waitForFunction(
      () => {
        const s = (window as any).store?.getState()
        const ids = Object.keys(s?.messageBlocks?.entities ?? {})
        return ids.some((id) => {
          const b = s.messageBlocks.entities[id]
          return b && typeof b.content === 'string' && b.content.length > 500
        })
      },
      undefined,
      { timeout: 60000 }
    )
    const box = await page.locator('#messages').boundingBox()
    expect(box, '#messages must have a box for the real wheel').not.toBeNull()
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    for (let i = 0; i < 8; i++) {
      await page.mouse.wheel(0, -240)
      await page.waitForTimeout(150)
    }
    const lastWheelTime = Date.now()
    const awayGeo = await readFlowGeometry(page)
    expect(distBottom(awayGeo), 'real wheel must leave the genuine bottom').toBeGreaterThan(50)

    // Hold-entry settle BEFORE the baseline (see waitForQuietReadingAnchor):
    // genuine wheel-quiet + stable visible anchor + required row overlap, so
    // the baseline is the user's settled reading row, not mid-settling input.
    const quiet = await waitForQuietReadingAnchor(page, lastWheelTime)
    console.log(
      `[E2E] T3 hold entry settled: anchor=${quiet.id} offset=${quiet.offset.toFixed(1)} visibleH=${Math.round(quiet.visibleHeight)} quietMs=${Math.round(quiet.quietMs)}`
    )

    // ── Focused hold contract (single-route, extended slow marker with plenty remaining). ──
    // The extended budget (≈8200 chars at the same 60ms pacing, ~18120ms total)
    // keeps the stream live through wheel-quiet (500ms) + 8x150ms input +
    // 8000ms settle + hold growth, so lenAtPause + HOLD_GROWTH stays
    // arithmetically reachable. While the user reads away, streaming MAIN_TEXT
    // must grow by that reachable amount and the first visible reading anchor
    // (row-stable per viewport ADR, not raw scrollTop under normal-flow
    // growth) must not drift; generation continues after the hold.
    const holdBlockId = await findStreamingBlockId(page)
    expect(holdBlockId, 'active streaming block must exist while reading away').not.toBeNull()
    const holdPre = await streamBlockState(page, holdBlockId!)
    expect(holdPre?.status, 'stream still active at hold entry (remaining budget for proof)').toBe('streaming')
    const lenAtPause = holdPre?.length ?? -1
    const extendedTotal = extendedSlowStreamTotalLength()
    expect(
      lenAtPause + HOLD_GROWTH <= extendedTotal,
      `hold growth must fit the extended budget (lenAtPause=${lenAtPause} + ${HOLD_GROWTH} <= total=${extendedTotal})`
    ).toBe(true)
    const preAnchor = await readAnchor(page)
    expect(preAnchor, 'anchor must resolve while reading away').not.toBeNull()
    console.log(
      `[E2E] T3 hold entry: lenAtPause=${lenAtPause} total=${extendedTotal} remaining=${extendedTotal - lenAtPause} anchor=${preAnchor!.id} status=${holdPre?.status}`
    )
    await waitForBlockGrowth(page, holdBlockId!, lenAtPause + HOLD_GROWTH)
    const pausedGeo = await readFlowGeometry(page)
    expect(distBottom(pausedGeo), 'continued growth while away never pulls to bottom').toBeGreaterThan(PAUSED_MIN)
    const pausedAnchor = await readAnchor(page)
    expect(pausedAnchor, 'anchor must still resolve through hold growth').not.toBeNull()
    expect(pausedAnchor!.id, 'hold keeps the reading row').toBe(preAnchor!.id)
    expect(Math.abs(pausedAnchor!.offset - preAnchor!.offset), 'held reading row stays put').toBeLessThanOrEqual(
      ANCHOR_TOL
    )
    const pausedState = await streamBlockState(page, holdBlockId!)
    expect(pausedState?.status, 'generation continues while reading away').toBe('streaming')
    console.log(
      `[E2E] T3 hold done: grew to ${pausedState?.length} anchor=${pausedAnchor!.id} ` +
        `dOffset=${Math.abs(pausedAnchor!.offset - preAnchor!.offset).toFixed(1)} distBottom=${Math.round(distBottom(pausedGeo))}`
    )

    // The always-available button reveals with no settings gate and no hover.
    const backButton = page.getByTestId('conversation-back-to-bottom')
    await expect(backButton).toBeVisible({ timeout: 10000 })

    // Real click returns to the genuine bottom and resumes follow.
    await backButton.click({ timeout: 10000 })
    await page.waitForFunction(
      (tol: number) => {
        const el = document.getElementById('messages') as HTMLElement | null
        return !!el && el.scrollHeight - el.clientHeight - el.scrollTop <= tol
      },
      PRODUCT_BOTTOM_TOL,
      { timeout: 15000 }
    )
    const settledGeo = await readFlowGeometry(page)
    expect(distBottom(settledGeo), 'explicit bottom navigation must reach the genuine bottom').toBeLessThanOrEqual(
      BOTTOM_TOL
    )

    // Follow resumes continuously, not one-shot: further stream growth while
    // resumed stays pinned to the bottom (single-route hold budget still has
    // thousands of chars remaining, so +HOLD_GROWTH stays reachable).
    const resumePre = await streamBlockState(page, holdBlockId!)
    if (resumePre?.status === 'streaming') {
      const resumeLen = resumePre.length
      await waitForBlockGrowth(page, holdBlockId!, resumeLen + HOLD_GROWTH)
      expect(
        distBottom(await readFlowGeometry(page)),
        'resumed follow stays pinned through growth'
      ).toBeLessThanOrEqual(BOTTOM_TOL)
      console.log(`[E2E] T3 resume pinned through +${HOLD_GROWTH} from ${resumeLen}`)
    }

    // Stable hidden after completion at the newest bottom.
    await page.waitForFunction(
      (id: string) => {
        const s = (window as any).store?.getState()
        const block = s?.messageBlocks?.entities?.[id]
        return !!block && block.status === 'success'
      },
      holdBlockId!,
      { timeout: 60000 }
    )
    await expectBackToBottomHidden(page)
    console.log(
      `[E2E] T3 button revealed awayDist=${Math.round(distBottom(awayGeo))} settledDist=${Math.round(distBottom(settledGeo))} holdDone complete hidden`
    )
  })

  test('T4 ordinary resident navigation: compact centered outline + real clicks jump', async ({
    electronApp,
    mainWindow
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'T4 INTEGRATED UI: three normal real Enter sends with mocked replies (6 all-resident messages, no paging) → compact outline is content-fitting and vertically centered in the chat viewport → real mouse clicks on first/middle/last user items each prove before-outside/after-top-aligned with a genuine viewport move and post-settle stability; same-item re-click holds; keyboard focus reaches rows. Deterministic mocked provider.'
    })
    const page = mainWindow as Page
    // Production runtime provenance: the actual Electron app build root must
    // resolve to the same repo root as this spec file and the runner cwd —
    // file-anchored (independent) vs cwd-anchored so a wrong-worktree launch
    // cannot false-pass via duplicated paths. Disposable profile ownership
    // stays fixture-owned and unchanged.
    const runnerRoot = runnerRepoRoot()
    const specRoot = fileRepoRoot(test.info().file)
    expect(specRoot).toBe(runnerRoot)
    const actualAppPath = await electronApp.evaluate(({ app }: any) => app.getAppPath())
    expect(typeof actualAppPath).toBe('string')
    const realAppPath = fs.realpathSync(actualAppPath as string)
    expect(realAppPath).toBe(runnerRoot)
    expect(fs.existsSync(path.join(realAppPath, 'package.json'))).toBe(true)
    expect(
      fs.existsSync(path.join(realAppPath, 'src/renderer/src/pages/home/Messages/ConversationNavigation.tsx'))
    ).toBe(true)
    expect(fs.existsSync(path.join(realAppPath, 'src/renderer/src/pages/home/Messages/MessageOutline.tsx'))).toBe(true)
    expect(fs.existsSync(path.join(realAppPath, 'out', 'main'))).toBe(true)
    console.log(`[E2E] T4 provenance actualElectronAppPath=${realAppPath} repoRoot=${runnerRoot}`)
    const liveAssistantId = await prepareDisplayCountAndAssistant(page)
    const topicId = `convnav-t4-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

    // Empty ordinary topic (real IPC/SQLite ownership, no seeded windows).
    const created = await page.evaluate(
      ({ topicId, assistantId, name }: { topicId: string; assistantId: string; name: string }) => {
        try {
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
                updatedAt: '2026-01-01T00:00:00.000Z'
              }
            }
          })
          return (window as any).api.chatDb.ensureTopic({ topicId, assistantId, name })
        } catch (e) {
          return { ok: false, err: e instanceof Error ? e.message : String(e) }
        }
      },
      { topicId, assistantId: liveAssistantId, name: `Nav Test ${topicId}` }
    )
    expect(created?.ok).toBe(true)
    const topicItem = page.locator(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
    await topicItem.waitFor({ state: 'attached', timeout: 15000 })
    await topicItem.scrollIntoViewIfNeeded()
    await topicItem.click()
    await page.waitForFunction(
      (id: string) => (window as any).store.getState().messages?.loadingByTopic?.[id] !== true,
      topicId,
      { timeout: 30000 }
    )
    await page.locator('#messages').waitFor({ state: 'attached', timeout: 15000 })
    await enableConversationNavigation(page)

    // Three normal real sends; long user bodies guarantee a scrollable
    // viewport so every navigation is a genuine move (no paging: 6 « 20).
    // Request-sequence capture (same T3 pattern): clear once, then per-send
    // seq for arrival diagnostics. No prompt/content logging — counts only.
    clearRequestLog()
    const sentUserIds: string[] = []
    for (let i = 0; i < 3; i++) {
      const expected = (i + 1) * 2
      const seq = getRequestSequence()
      await uiSendMessage(page, `T4 resident journey ${i} ${'x'.repeat(1500)}`)
      // Per-send completion needs TWO independent proofs before the next fill:
      // (1) the send actually reached the mock provider (a local user echo is
      // not a send), and (2) the new assistant reply is TERMINAL — its message
      // status and every block are success/error, the canonical reply gate
      // (topic-ordering.spec.ts waitForReply). Count + "no streaming block"
      // alone passed while the assistant message shell existed with no blocks
      // yet (reqArrived=false), so the next fill raced the reply and, for a
      // fast reply, the composer's delayed clear.
      try {
        await expect.poll(async () => findProductRequestAfter(seq), { timeout: 30000 }).not.toBeNull()
        await page.waitForFunction(
          ({ id, expected }: { id: string; expected: number }) => {
            const s = (window as any).store?.getState()
            if (s?.messages?.loadingByTopic?.[id]) return false
            const ids = s?.messages?.messageIdsByTopic?.[id] ?? []
            if (!Array.isArray(ids) || ids.length !== expected) return false
            let latestAssistantId: string | null = null
            for (const messageId of ids) {
              if (s?.messages?.entities?.[messageId]?.role === 'assistant') latestAssistantId = messageId
            }
            if (!latestAssistantId) return false
            const latest = s.messages.entities[latestAssistantId]
            if (!latest) return false
            if (!['success', 'error'].includes(latest.status)) return false
            for (const blockId of (latest.blocks ?? []) as string[]) {
              const block = s?.messageBlocks?.entities?.[blockId]
              if (!block || !['success', 'error'].includes(block.status)) return false
            }
            return true
          },
          { id: topicId, expected },
          { timeout: 90000 }
        )
      } catch (waitErr) {
        const diag = await page.evaluate((id: string) => {
          const s = (window as any).store?.getState()
          const ids = (s?.messages?.messageIdsByTopic?.[id] ?? []) as string[]
          const entities = s?.messages?.entities ?? {}
          const blocks = (s?.messageBlocks?.entities ?? {}) as Record<string, any>
          const msgStatus: Record<string, number> = {}
          for (const mid of ids) {
            const st = ((entities as any)[mid]?.status as string) ?? 'missing'
            msgStatus[st] = (msgStatus[st] ?? 0) + 1
          }
          const blockStatus: Record<string, number> = {}
          for (const b of Object.values(blocks) as any[]) {
            if (b && ids.includes(b.messageId)) {
              const st = (b.status as string) ?? 'missing'
              blockStatus[st] = (blockStatus[st] ?? 0) + 1
            }
          }
          return {
            count: ids.length,
            loading: s?.messages?.loadingByTopic?.[id] ?? null,
            activeMatch: (s?.messages?.currentTopicId ?? null) === id,
            msgStatus,
            blockStatus
          }
        }, topicId)
        const req = findProductRequestAfter(seq)
        const curSeq = getRequestSequence()
        const textareaPresent = ((await page.locator('.inputbar textarea').count()) ?? 0) > 0
        const sendButton = page.getByTestId('send-message-button')
        const sendButtonState =
          (await sendButton.count()) === 0 ? 'missing' : (await sendButton.isEnabled()) ? 'enabled' : 'disabled'
        console.log(
          `[E2E] T4 send ${i} wait failed: expected=${expected} current=${diag.count} activeMatch=${diag.activeMatch} loading=${diag.loading} msgStatus=${JSON.stringify(diag.msgStatus)} blockStatus=${JSON.stringify(diag.blockStatus)} reqArrived=${req !== null} seq=${seq} curSeq=${curSeq} textareaPresent=${textareaPresent} sendButton=${sendButtonState}`
        )
        throw waitErr
      }
      const reqAfter = findProductRequestAfter(seq)
      console.log(`[E2E] T4 send ${i} settled: expected=${expected} reqArrived=${reqAfter !== null} seq=${seq}`)
      const userId = await page.evaluate((id: string) => {
        const s = (window as any).store?.getState()
        const ids = (s?.messages?.messageIdsByTopic?.[id] ?? []) as string[]
        const entities = s?.messages?.entities ?? {}
        for (let k = ids.length - 1; k >= 0; k--) {
          if (entities[ids[k]]?.role === 'user') return ids[k] as string
        }
        return null
      }, topicId)
      expect(userId).toBeTruthy()
      sentUserIds.push(userId as string)
    }

    // All six messages resident in projection and DOM; current latest bottom.
    const resident = await page.evaluate((id: string) => {
      const s = (window as any).store?.getState()
      return {
        ids: [...((s?.messages?.messageIdsByTopic?.[id] ?? []) as string[])],
        dom: document.querySelectorAll('#messages [data-message-id]').length
      }
    }, topicId)
    expect(resident.ids.length).toBe(6)
    expect(resident.dom).toBe(6)
    expect(distBottom(await readFlowGeometry(page)), 'current latest bottom in normal flow').toBeLessThanOrEqual(1)

    // Outline holds exactly the three user rows in chronological order.
    const nav = page.getByTestId('conversation-navigation')
    await expect(nav).toBeVisible({ timeout: 20000 })
    await expect.poll(async () => (await navItemIds(page)).length, { timeout: 20000 }).toBe(3)
    expect(await navItemIds(page)).toEqual(sentUserIds.map((id) => `conversation-nav-item-${id}`))

    // Compact geometry with no hover: three collapsed rows at the compact
    // 6px height (`MessageOutlineItem` base; the panel only sets 24px under
    // `[data-expanded='true']`), with the compact 2px gap (3*6 + gaps +
    // padding, no blank filler, no large lower void), so the strip stays a
    // narrow tick rail. Centering comes from the container's pure-CSS flex
    // layout, not a per-count top offset.
    // (The hover leg below asserts the wider text body, not row heights.)
    const collapsed = await page.evaluate(() => {
      const landmark = document.querySelector('[data-testid="conversation-navigation"]')
      const list = landmark?.querySelector('[data-testid="conversation-nav-panel"]')
        ?.parentElement as HTMLElement | null
      const container = document.getElementById('messages')
      if (!list || !landmark || !container) return null
      const r = (list as HTMLElement).getBoundingClientRect()
      const c = container.getBoundingClientRect()
      const rows = Array.from(list.querySelectorAll('[data-testid^="conversation-nav-item-"]')) as HTMLElement[]
      return {
        w: r.width,
        h: r.height,
        rowCount: rows.length,
        rowHeights: rows.map((el) => getComputedStyle(el).height),
        railCenterY: r.top + r.height / 2,
        msgCenterY: c.top + c.height / 2,
        viewportHeight: window.innerHeight
      }
    })
    expect(collapsed).not.toBeNull()
    expect(collapsed!.rowCount).toBe(3)
    expect(collapsed!.rowHeights.every((h) => h === '6px')).toBe(true)
    expect(collapsed!.w, 'collapsed original strip stays discreet').toBeLessThan(80)
    expect(collapsed!.h, 'three short original rows fit with no large void').toBeLessThan(200)
    expect(collapsed!.h).toBeLessThanOrEqual(collapsed!.viewportHeight * 0.6 + 1)
    // Strict vertical centering: collapsed dot rail matches the reading
    // area center (pure-CSS flex, no count-estimated top).
    const shortCollapsed = await readOutlineCentering(page)
    expect(shortCollapsed).not.toBeNull()
    expectOutlineCentered(shortCollapsed!, 'T4 short collapsed')

    // Original hover: the collapsed strip intrinsically expands to the text
    // (text display block + opacity 1, width grows vs collapsed, never a fixed
    // panel width). Keyboard focus reaches the original rows (role=button,
    // tabIndex 0) with no CSS focus alteration.
    const collapsedW = collapsed!.w
    await hoverOriginalOutline(page)
    const expandedW = await page.evaluate(() => {
      const landmark = document.querySelector('[data-testid="conversation-navigation"]')
      const body = landmark?.querySelector('[data-testid="conversation-nav-panel"]')
        ?.parentElement as HTMLElement | null
      return body ? body.getBoundingClientRect().width : null
    })
    expect(expandedW).not.toBeNull()
    expect(expandedW!, 'original hover intrinsically expands past the collapsed strip').toBeGreaterThan(collapsedW)
    // Expanded body (same intrinsic height, wider) stays centered too.
    const shortExpanded = await readOutlineCentering(page)
    expect(shortExpanded).not.toBeNull()
    expectOutlineCentered(shortExpanded!, 'T4 short expanded')
    const firstItem = page.getByTestId(`conversation-nav-item-${sentUserIds[0]}`)
    await firstItem.focus()
    await expect
      .poll(async () => page.evaluate(() => document.activeElement?.getAttribute?.('data-testid')), {
        timeout: 10000
      })
      .toBe(`conversation-nav-item-${sentUserIds[0]}`)

    // Explicit graph absence after hover + normal 3-user chat: the deleted
    // graph feature stays absent (ReactFlow canvas/controls/minimap/node
    // counts zero, old history button gone, no graph namespace), scoped to the
    // removed feature's own selectors — never a global antd-drawer sweep.
    // The visible 3-row list retains its physical rect before/after.
    const listRectBefore = await page.evaluate(() => {
      const landmark = document.querySelector('[data-testid="conversation-navigation"]')
      const body = landmark?.querySelector('[data-testid="conversation-nav-panel"]')
        ?.parentElement as HTMLElement | null
      if (!body) return null
      const r = body.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })
    expect(listRectBefore).not.toBeNull()
    await hoverOriginalOutline(page)
    const graphAbsence = await page.evaluate(() => {
      const q = (sel: string) => document.querySelectorAll(sel).length
      return {
        reactFlow: q('.react-flow'),
        reactFlowCanvas: q('.react-flow__canvas, canvas.react-flow__canvas'),
        reactFlowControls: q('.react-flow__controls'),
        reactFlowMinimap: q('.react-flow__minimap'),
        reactFlowNodes: q('.react-flow__node'),
        reactFlowContainer: q('.react-flow-container'),
        xyflow: q('.xyflow, [class*="xyflow"]'),
        historyButton: q('[aria-label="Chat History"]'),
        reactFlowNamespace: typeof (window as any).ReactFlow === 'undefined' ? 0 : 1,
        listRows: q('[data-testid^="conversation-nav-item-"]')
      }
    })
    expect(graphAbsence.reactFlow).toBe(0)
    expect(graphAbsence.reactFlowCanvas).toBe(0)
    expect(graphAbsence.reactFlowControls).toBe(0)
    expect(graphAbsence.reactFlowMinimap).toBe(0)
    expect(graphAbsence.reactFlowNodes).toBe(0)
    expect(graphAbsence.reactFlowContainer).toBe(0)
    expect(graphAbsence.xyflow).toBe(0)
    expect(graphAbsence.historyButton).toBe(0)
    expect(graphAbsence.reactFlowNamespace).toBe(0)
    expect(graphAbsence.listRows).toBe(3)
    const listRectAfter = await page.evaluate(() => {
      const landmark = document.querySelector('[data-testid="conversation-navigation"]')
      const body = landmark?.querySelector('[data-testid="conversation-nav-panel"]')
        ?.parentElement as HTMLElement | null
      if (!body) return null
      const r = body.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })
    expect(listRectAfter).not.toBeNull()
    expect(Math.abs(listRectAfter!.width - listRectBefore!.width)).toBeLessThanOrEqual(120)
    expect(Math.abs(listRectAfter!.height - listRectBefore!.height)).toBeLessThanOrEqual(8)
    console.log(
      `[E2E] T4 graph absence zero (flow/controls/minimap/nodes/container/xyflow/historyBtn/ns) listRows=${graphAbsence.listRows}`
    )

    // Real mouse clicks: first -> last -> middle. Each starts from a proven
    // viewport position and ends intersecting #messages with a genuine move
    // (scroll delta > 100 where geometrically possible) then holds stable
    // across observer triggers (2s/5s samples via expectStableScrollTop).
    // Historical/mid targets top-align when geometrically possible; the
    // near-bottom last target uses finite clamped geometry (intersection +
    // stable, no mandatory top 0, no blank filler). Geometry — never
    // toBeVisible — is the jump oracle.
    const clickOrder = [sentUserIds[0], sentUserIds[2], sentUserIds[1]]
    for (const targetId of clickOrder) {
      const before = await targetGeometry(page, targetId)
      expect(before, 'target resolves before click').not.toBeNull()
      const topBefore = before!.scrollTop
      const wasOutside = isOutsideViewport(before!)
      await hoverOriginalOutline(page)
      await page.getByTestId(`conversation-nav-item-${targetId}`).click({ timeout: 10000 })
      const isLast = targetId === sentUserIds[2]
      const after = isLast
        ? await waitForViewportIntersection(page, targetId)
        : await waitForTopAlignment(page, targetId)
      expect(intersectsViewport(after), `target ${targetId} ends inside the viewport`).toBe(true)
      if (wasOutside) {
        expect(
          Math.abs(after.scrollTop - topBefore),
          `clicking ${targetId} genuinely moves the viewport`
        ).toBeGreaterThan(100)
      }
      await expectStableScrollTop(page)
    }

    // Same-item re-click holds the viewport (no drift, no pull-back).
    const reTop = await readScrollTop(page)
    await hoverOriginalOutline(page)
    await page.getByTestId(`conversation-nav-item-${sentUserIds[1]}`).click({ timeout: 10000 })
    const reGeo = await waitForViewportIntersection(page, sentUserIds[1])
    expect(intersectsViewport(reGeo)).toBe(true)
    expect(Math.abs(reGeo.scrollTop - reTop)).toBeLessThanOrEqual(2)
    await expectStableScrollTop(page)
    console.log(`[E2E] T4 resident 3-turn nav clicks jumped first/last/middle + stable re-click`)
  })

  test('T5 branch-tail semantic delete refreshes the authoritative outline', async ({ mainWindow }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'T5 INTEGRATED UI: seeded topic (main route A + fork anchor, plus a branch-owned tail turn B whose answer shares B askId) → a real divider peer click switches the route main → branch with the topic authority timestamp UNCHANGED → outline renders A - divider - B → the real menubar delete of B (semantic: Main expands to its answer) is the FIRST authority mutation after the switch → on that timestamp change the outline refetches its whole-route snapshot to the authoritative [A] (B gone, divider still after A), the loaded projection drops B and its answer, the branch stays in the rendered catalog, and a real click on the surviving A row navigates without the missing-message toast. Shared fixture, disposable profile, no provider call.'
    })
    const page = mainWindow as Page
    const liveAssistantId = await prepareDisplayCountAndAssistant(page)
    const topicId = `convnav-t5-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const stamp = '2026-01-01T00:00:00.000Z'
    // Main route: A (user), its answer (the fork anchor), one further turn pair.
    const sourceIds = await seedSourceTopic(page, {
      assistantId: liveAssistantId,
      topicId,
      name: `Nav Test ${topicId}`,
      total: 4,
      messageIdForIndex: (i) => letterMessageId(topicId, i),
      contentPrefix: 'nav branch route turn '
    })
    const [userA, anchorAssistantId] = sourceIds
    // Branch-owned tail turn B: the user root the delete targets and the answer
    // Main will expand to (same askId), so B is the last user row of the route.
    const tailUserId = `${topicId}-msg-b-tail`
    const tailAssistantId = `${topicId}-msg-b-answer`
    const tailBlockId = `${topicId}-block-b-tail`
    const tailAnswerBlockId = `${topicId}-block-b-answer`

    // Branch + branch-owned suffix seeded at the authority (same shape the real
    // toolbar fork writes). Seeding is pure IPC: no renderer dispatch happens,
    // so the topic's authority timestamp is not touched by it.
    const seededBranch: any = await page.evaluate(
      async ({
        tid,
        anchor,
        asstId,
        tailId,
        tailAnswerId,
        tailBlock,
        tailAnswerBlock,
        createdAt
      }: Record<string, string>) => {
        try {
          const api = (window as any).api.chatDb
          const created: any = await api.createBranch({
            topicId: tid,
            parentBranchId: null,
            anchorMessageId: anchor,
            name: 'Tail branch'
          })
          if (!created || created.ok !== true) return { ok: false, err: `createBranch ${JSON.stringify(created)}` }
          const branchId = created.value.branch.id as string
          const inserted: any = await api.insertMessagesAfterAnchor({
            topicId: tid,
            branchId,
            afterMessageId: anchor,
            entries: [
              {
                message: {
                  id: tailId,
                  topicId: tid,
                  role: 'user',
                  assistantId: asstId,
                  status: 'success',
                  createdAt,
                  updatedAt: createdAt,
                  blocks: [tailBlock]
                },
                blocks: [
                  {
                    id: tailBlock,
                    messageId: tailId,
                    type: 'main_text',
                    content: 'Nav T5 branch tail question',
                    status: 'success',
                    createdAt,
                    updatedAt: createdAt
                  }
                ]
              },
              {
                message: {
                  id: tailAnswerId,
                  topicId: tid,
                  role: 'assistant',
                  assistantId: asstId,
                  askId: tailId,
                  status: 'success',
                  createdAt,
                  updatedAt: createdAt,
                  blocks: [tailAnswerBlock],
                  model: { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model' },
                  modelId: 'mock-model'
                },
                blocks: [
                  {
                    id: tailAnswerBlock,
                    messageId: tailAnswerId,
                    type: 'main_text',
                    content: 'Nav T5 branch tail answer',
                    status: 'success',
                    createdAt,
                    updatedAt: createdAt
                  }
                ]
              }
            ]
          })
          if (!inserted || inserted.ok !== true) return { ok: false, err: `insert ${JSON.stringify(inserted)}` }
          return {
            ok: true,
            branchId,
            insertedIds: inserted.value.insertedMessageIds,
            beforeId: inserted.value.beforeMessageId,
            nextId: inserted.value.nextMessageId
          }
        } catch (e) {
          return { ok: false, err: e instanceof Error ? e.message : String(e) }
        }
      },
      {
        tid: topicId,
        anchor: anchorAssistantId,
        asstId: liveAssistantId,
        tailId: tailUserId,
        tailAnswerId: tailAssistantId,
        tailBlock: tailBlockId,
        tailAnswerBlock: tailAnswerBlockId,
        createdAt: stamp
      }
    )
    expect(seededBranch.ok, `branch tail seed failed: ${seededBranch.err}`).toBe(true)
    expect(seededBranch.insertedIds).toEqual([tailUserId, tailAssistantId])
    expect(seededBranch.nextId).toBeNull()
    const branchId = seededBranch.branchId as string

    await activateTopic(page, topicId, 4)
    await enableConversationNavigation(page)
    // The renderer's branch catalog projection for the seeded branch (the same
    // refresh the app performs after its own branch writes): the message flow's
    // divider and the outline's fork marker both read it.
    await page.evaluate(async (tid: string) => {
      const res: any = await (window as any).api.chatDb.listBranches({ topicId: tid })
      if (!res || res.ok !== true) throw new Error('catalog refresh failed')
      ;(window as any).store.dispatch({
        type: 'topicBranch/branchesReceived',
        payload: { topicId: tid, branches: res.value.branches }
      })
    }, topicId)

    // Main-route outline: its two user turns; the divider belongs after A
    // because the fork anchor is the assistant answer to A.
    await expect.poll(async () => (await navItemIds(page)).length, { timeout: 20000 }).toBe(2)
    await hoverOriginalOutline(page)
    await page.getByTestId(`conversation-nav-item-${userA}`).click({ timeout: 10000 })
    await waitForViewportIntersection(page, userA)

    // Authority-clock seeding (test setup only, same full-payload shape the
    // app's own dispatch carries): the T5 seed path is pure IPC, which never
    // dispatches, so the new clock has no entry yet — initialize it once so
    // the switch/delete comparisons below measure the authority clock's own
    // mutations. A pre-existing entry is left untouched.
    if ((await readTopicUpdatedAt(page, topicId)) === null) {
      await page.evaluate((tid: string) => {
        ;(window as any).store.dispatch({
          type: 'topicActivity/updateTopicUpdatedAt',
          payload: { topicId: tid, updatedAt: new Date().toISOString() }
        })
      }, topicId)
    }

    // The switch itself is NOT a mutation: capture the authority timestamp the
    // outline currently treats as its baseline.
    const updatedAtBeforeSwitch = await readTopicUpdatedAt(page, topicId)
    expect(updatedAtBeforeSwitch, 'the seeded topic must carry an authority timestamp').toBeTruthy()

    // REAL route switch main → branch through the divider's scoped shared-tree list.
    const dividerToggle = page.locator(`[data-testid="branch-fork-toggle-${anchorAssistantId}"]`).first()
    await expect(dividerToggle, 'the main route must render the fork divider at the anchor').toBeVisible({
      timeout: 30000
    })
    await dividerToggle.click()
    const peerList = page.locator(`[data-testid="branch-fork-list-${anchorAssistantId}"]`).first()
    await expect(peerList, 'the divider peer list must open').toBeVisible({ timeout: 15000 })
    await peerList.locator(`[data-testid="branch-cascader-item-${branchId}"]`).first().click()
    await page.waitForFunction(
      ({ tid, bid }: { tid: string; bid: string }) => {
        const s = (window as any).store.getState()
        return (
          (s.topicBranch?.activeBranchIdByTopic?.[tid] ?? null) === bid && s.messages?.loadingByTopic?.[tid] !== true
        )
      },
      { tid: topicId, bid: branchId },
      { timeout: 30000 }
    )
    // The branch route is resident up to its own tail turn.
    await page.waitForFunction(
      ({ tid, need }: { tid: string; need: string[] }) => {
        const s = (window as any).store.getState()
        const ids = s.messages?.messageIdsByTopic?.[tid]
        return Array.isArray(ids) && need.every((id) => ids.includes(id)) && s.messages?.loadingByTopic?.[tid] !== true
      },
      { tid: topicId, need: [userA, anchorAssistantId, tailUserId, tailAssistantId] },
      { timeout: 30000 }
    )

    // The route switch did not move the authority timestamp — that is the
    // precondition the regression needs.
    expect(await readTopicUpdatedAt(page, topicId)).toBe(updatedAtBeforeSwitch)

    // Whole-route oracle for the branch route: A (inherited) then B at the tail.
    const branchSnap: any = await page.evaluate(
      async ({ tid, bid }: { tid: string; bid: string }) =>
        await (window as any).api.chatDb.fetchWholeTopicSnapshot({ topicId: tid, branchId: bid }),
      { tid: topicId, bid: branchId }
    )
    expect(branchSnap.ok).toBe(true)
    const userIdsOf = (snap: any): string[] =>
      (snap.value.messages as any[]).filter((m) => m.role === 'user').map((m) => m.id)
    const preDeleteUserIds = userIdsOf(branchSnap)
    expect(preDeleteUserIds).toEqual([userA, tailUserId])
    await expect
      .poll(async () => await navItemIds(page), { timeout: 20000 })
      .toEqual(preDeleteUserIds.map((id) => `conversation-nav-item-${id}`))
    // Pre-delete outline: A, the divider, then B at the tail.
    expect(await navOutlineOrder(page)).toEqual([`row:${userA}`, 'fork', `row:${tailUserId}`])

    // The delete must be the FIRST authority mutation after the switch.
    expect(await readTopicUpdatedAt(page, topicId)).toBe(updatedAtBeforeSwitch)
    // Test setup only: no confirmation dialog in the way of the real click.
    await page.evaluate(() => {
      ;(window as any).store.dispatch({ type: 'settings/setConfirmDeleteMessage', payload: false })
    })
    // Position B through the outline's own stable-ID navigation (real UI), then
    // delete it with the real menubar button.
    await hoverOriginalOutline(page)
    await page.getByTestId(`conversation-nav-item-${tailUserId}`).click({ timeout: 10000 })
    await waitForViewportIntersection(page, tailUserId)
    const tailContainer = page.locator(`[id="message-${tailUserId}"][data-message-id="${tailUserId}"]`).first()
    await expect(tailContainer, 'the branch tail turn must be in the message flow').toBeVisible({ timeout: 15000 })
    try {
      await tailContainer.hover({ timeout: 8000 })
    } catch {
      // Menubar buttons are reachable without a settled hover in this layout.
    }
    const deleteButton = tailContainer.locator('[data-testid="message-delete-button"]')
    await expect(deleteButton, 'locale-independent delete button must be attached').toBeAttached({ timeout: 10000 })
    await deleteButton.click({ timeout: 10000 })

    // The semantic delete published an authority timestamp change (polled: the
    // dispatch happens after the Main round-trip the click started)...
    await expect
      .poll(async () => await readTopicUpdatedAt(page, topicId), { timeout: 30000 })
      .not.toBe(updatedAtBeforeSwitch)
    const updatedAtAfterDelete = await readTopicUpdatedAt(page, topicId)
    expect(updatedAtAfterDelete, 'the semantic delete must publish an authority timestamp').toBeTruthy()

    // ...and the outline must have refreshed its whole-route snapshot from it:
    // the authoritative route no longer has B, so no row for B survives.
    const branchSnapAfter: any = await page.evaluate(
      async ({ tid, bid }: { tid: string; bid: string }) =>
        await (window as any).api.chatDb.fetchWholeTopicSnapshot({ topicId: tid, branchId: bid }),
      { tid: topicId, bid: branchId }
    )
    expect(branchSnapAfter.ok).toBe(true)
    const postDeleteUserIds = userIdsOf(branchSnapAfter)
    expect(postDeleteUserIds).toEqual([userA])
    await expect
      .poll(async () => await navItemIds(page), { timeout: 20000 })
      .toEqual(postDeleteUserIds.map((id) => `conversation-nav-item-${id}`))
    // The divider still sits after the surviving row: the branch (and its
    // anchor) survived the delete.
    expect(await navOutlineOrder(page)).toEqual([`row:${userA}`, 'fork'])
    const branchCatalogIds = await page.evaluate(
      (tid: string) =>
        ((window as any).store.getState().topicBranch?.branchesByTopic?.[tid] ?? []).map((b: any) => b.id as string),
      topicId
    )
    expect(branchCatalogIds).toContain(branchId)
    // B and its answer are physically gone from the loaded projection and the
    // flow (Main expanded the delete to the whole answer group).
    const residue = await page.evaluate(
      ({ tid, gone }: { tid: string; gone: string[] }) => {
        const s = (window as any).store.getState()
        const ids: string[] = s.messages?.messageIdsByTopic?.[tid] ?? []
        const dom = Array.from(document.querySelectorAll('#messages [data-message-id]')).map((el) =>
          el.getAttribute('data-message-id')
        )
        return { inProjection: gone.filter((id) => ids.includes(id)), inDom: gone.filter((id) => dom.includes(id)) }
      },
      { tid: topicId, gone: [tailUserId, tailAssistantId] }
    )
    expect(residue.inProjection).toEqual([])
    expect(residue.inDom).toEqual([])

    // The surviving row still navigates by stable ID, without the
    // missing-message toast the stale B row used to produce.
    await hoverOriginalOutline(page)
    await page.getByTestId(`conversation-nav-item-${userA}`).click({ timeout: 10000 })
    const survivingGeo = await waitForViewportIntersection(page, userA)
    expect(intersectsViewport(survivingGeo), 'the surviving row click lands inside the viewport').toBe(true)
    await expectStableScrollTop(page)
    const notFoundShown = await page.evaluate(() =>
      ['Message not found', '消息不存在'].some((text) => document.body.innerText.includes(text))
    )
    expect(notFoundShown, 'no missing-message toast after navigating to the surviving row').toBe(false)
    console.log(
      `[E2E] T5 branch tail delete: outline pre=${preDeleteUserIds.length} post=${postDeleteUserIds.length} dividerRemained=true`
    )
  })

  test('T1b disjoint mid-history jump keeps the newer direction pageable to the real newest', async ({
    mainWindow
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'T1b INTEGRATED UI: 150-msg seed (20 loaded) → stable-ID jump to a mid-history user row whose around window is DISJOINT from the resident newest-20 → real wheel input DOWN pages successive newer windows and reaches the genuine newest row at the physical bottom, with no row outside the seeded topic. Regression for the reported "scroll down never fetches newer messages" bug.'
    })
    const page = mainWindow
    const liveAssistantId = await prepareDisplayCountAndAssistant(page)
    const topicId = `convnav-t1b-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const seedContent = `convnav-mid-${'y'.repeat(20)}`
    await seedNavTopic(page, liveAssistantId, topicId, MID_HISTORY_TOTAL, (i) => `${seedContent}-${pad(i, 5)}`)
    await activateTopicAndWaitForBootstrap(page, topicId)
    await enableConversationNavigation(page)

    const idFor = (index: number): string => `${topicId}-msg-${pad(index, 5)}`
    const targetId = idFor(MID_HISTORY_TARGET_INDEX)
    const newestId = idFor(MID_HISTORY_TOTAL - 1)

    const readProjection = (): Promise<string[]> =>
      page.evaluate(
        (tid: string) => [...((window as any).store.getState().messages?.messageIdsByTopic?.[tid] ?? [])],
        topicId
      )
    /** Highest seeded row index currently loaded in the projection (-1 when none). */
    const newestLoadedIndex = async (): Promise<number> => {
      const ids = await readProjection()
      return ids.reduce((max, id) => {
        const suffix = Number(id.split('-msg-').at(-1))
        return Number.isInteger(suffix) ? Math.max(max, suffix) : max
      }, -1)
    }

    // Bootstrap stays bounded: the resident window is the newest DISPLAY_LIMIT
    // rows and the mid-history target sits outside it.
    const pre = await readProjection()
    expect(pre.length).toBe(DISPLAY_LIMIT)
    expect(pre.at(-1)).toBe(newestId)
    expect(pre).not.toContain(targetId)

    // Stable-ID jump through the real list item (real mouse click, never forced).
    await hoverOriginalOutline(page)
    await page.getByTestId(`conversation-nav-item-${targetId}`).click({ timeout: 10000 })
    const targetGeo = await waitForTopAlignment(page, targetId)
    expect(intersectsViewport(targetGeo)).toBe(true)

    // The far jump took the DISJOINT rebase: the projection is Main's around
    // window (nominally 64..93), so it neither holds the resident newest rows nor
    // ends at the route's real newest row. Exact edges are tolerated here; the
    // property this repair depends on is that the windows share no row at all.
    const afterJump = await readProjection()
    expect(afterJump).toContain(targetId)
    expect(afterJump).not.toContain(newestId)
    expect(await newestLoadedIndex()).toBeLessThan(MID_HISTORY_TOTAL - DISPLAY_LIMIT)
    expect(afterJump.length).toBeGreaterThanOrEqual(DISPLAY_LIMIT)
    expect(afterJump.length).toBeLessThanOrEqual(MID_HISTORY_AROUND_GROUPS + DISPLAY_LIMIT)

    // Historical-window indicator (existing oracle): newer rows exist beyond the
    // loaded window, so the independent back-to-bottom button is available.
    await expect(page.getByTestId('conversation-back-to-bottom')).toBeVisible({ timeout: 10000 })

    const box = await page.locator('#messages').first().boundingBox()
    if (box) await page.mouse.move(box.x + Math.min(80, box.width / 4), box.y + box.height / 2)
    await expect(page.locator('[data-testid="conversation-navigation"]')).toHaveAttribute('data-expanded', 'false', {
      timeout: 5000
    })

    let pagedNewer = false
    for (let attempt = 0; attempt < 20 && !pagedNewer; attempt++) {
      pagedNewer = (await newestLoadedIndex()) > MID_HISTORY_AROUND_LAST
      if (pagedNewer) break
      await page.mouse.wheel(0, 700)
      await page.waitForTimeout(200)
    }
    expect(
      pagedNewer,
      `scrolling down from a disjoint mid-history window must load a NEWER window (highest loaded row index ${await newestLoadedIndex()}, around-window last ${MID_HISTORY_AROUND_LAST})`
    ).toBe(true)

    // Successive newer windows until the GENUINE newest row is rendered inside
    // the list viewport.
    let reachedNewest = false
    let observed = { newestRendered: false, newestInsideViewport: false }
    for (let attempt = 0; attempt < 80 && !reachedNewest; attempt++) {
      observed = await page.evaluate(
        ({ id }: { id: string }) => {
          const container = document.querySelector('#messages') as HTMLElement | null
          const newest = document.getElementById(`message-${id}`) as HTMLElement | null
          const containerRect = container?.getBoundingClientRect() ?? null
          const newestRect = newest?.getBoundingClientRect() ?? null
          return {
            newestRendered: newest !== null,
            newestInsideViewport: Boolean(
              containerRect &&
                newestRect &&
                newestRect.bottom <= containerRect.bottom + 6 &&
                newestRect.top >= containerRect.top - 6
            )
          }
        },
        { id: newestId }
      )
      if (observed.newestRendered && observed.newestInsideViewport) {
        reachedNewest = true
        break
      }
      await page.mouse.wheel(0, 700)
      await page.waitForTimeout(200)
    }
    expect(
      reachedNewest,
      `real wheel paging must reach the genuine newest row ${newestId} (observed ${JSON.stringify(observed)})`
    ).toBe(true)

    // Physical bottom of the genuine newest row.
    for (let attempt = 0; attempt < 6; attempt++) {
      if (distBottom(await readFlowGeometry(page)) <= PRODUCT_BOTTOM_TOL) break
      await page.mouse.wheel(0, 400)
      await page.waitForTimeout(200)
    }
    expect(distBottom(await readFlowGeometry(page))).toBeLessThanOrEqual(PRODUCT_BOTTOM_TOL + 8)

    // No fabricated page: every loaded row is a seeded row of THIS topic, appears
    // once, and never passes the real tail.
    const integrity = await page.evaluate(
      ({ tid, total }: { tid: string; total: number }) => {
        const ids: string[] = [...((window as any).store.getState().messages?.messageIdsByTopic?.[tid] ?? [])]
        const prefix = `${tid}-msg-`
        const indexes = ids.map((id) => Number(id.slice(prefix.length)))
        return {
          unique: new Set(ids).size === ids.length,
          inRange: indexes.every((index) => Number.isInteger(index) && index >= 0 && index < total),
          count: ids.length,
          includesNewest: ids.includes(`${tid}-msg-${String(total - 1).padStart(5, '0')}`)
        }
      },
      { tid: topicId, total: MID_HISTORY_TOTAL }
    )
    expect(integrity.unique).toBe(true)
    expect(integrity.inRange).toBe(true)
    expect(integrity.count).toBeLessThanOrEqual(MID_HISTORY_TOTAL)
    expect(integrity.includesNewest).toBe(true)
    console.log(
      `[E2E] T1b jump=${targetId} around=${MID_HISTORY_AROUND_FIRST}..${MID_HISTORY_AROUND_LAST} reachedNewest=${reachedNewest} loaded=${integrity.count}`
    )
  })

  test('T1c refresh keeps the older direction pageable on the same topic', async ({ mainWindow }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'T1c INTEGRATED UI: 60-msg seed (20 loaded, older rows only in Main) → reopen the SAME topic by reloading the renderer (no topic switch) → real wheel input UP pages successive older windows back to the genuine oldest row. Regression for the reported "after a refresh the topic can no longer load older messages, while switching topics restores it" bug.'
    })
    const page = mainWindow
    const liveAssistantId = await prepareDisplayCountAndAssistant(page)
    const topicId = `convnav-t1c-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const seedContent = `convnav-refresh-${'z'.repeat(20)}`
    await seedNavTopic(page, liveAssistantId, topicId, REFRESH_TOTAL, (i) => `${seedContent}-${pad(i, 5)}`)
    await activateTopicAndWaitForBootstrap(page, topicId)

    const idFor = (index: number): string => `${topicId}-msg-${pad(index, 5)}`
    const readIds = (): Promise<string[]> =>
      page.evaluate(
        (tid: string) => [...((window as any).store.getState().messages?.messageIdsByTopic?.[tid] ?? [])],
        topicId
      )
    const indexOf = (id: string): number => Number(id.split('-msg-').at(-1))
    const lowestLoadedIndex = async (): Promise<number> =>
      (await readIds()).reduce((min, id) => Math.min(min, indexOf(id)), Number.POSITIVE_INFINITY)

    // Pre-refresh: the bounded newest window sits at the route tail and older
    // rows remain unloaded in Main.
    const pre = await readIds()
    expect(pre.length).toBe(DISPLAY_LIMIT)
    expect(pre.at(-1)).toBe(idFor(REFRESH_TOTAL - 1))
    expect(await lowestLoadedIndex()).toBe(REFRESH_TOTAL - DISPLAY_LIMIT)

    // Same topic, same route: reload the renderer exactly as a user refresh.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean((window as any).store?.getState()?.messages), { timeout: 60000 })
    let restoredOnReload = true
    try {
      await page.waitForFunction(
        (tid: string) => {
          const s = (window as any).store.getState()
          const ids = s.messages?.messageIdsByTopic?.[tid]
          return Array.isArray(ids) && ids.length > 0 && s.messages?.loadingByTopic?.[tid] !== true
        },
        topicId,
        { timeout: 30000 }
      )
    } catch {
      restoredOnReload = false
      const topicItem = page.locator(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
      await topicItem.waitFor({ state: 'visible', timeout: 15000 })
      await topicItem.click()
      await page.waitForFunction(
        (tid: string) => {
          const ids = (window as any).store.getState().messages?.messageIdsByTopic?.[tid]
          return Array.isArray(ids) && ids.length > 0
        },
        topicId,
        { timeout: 30000 }
      )
    }
    // Post-refresh bounded bootstrap (displayCount is not persisted, so the
    // reloaded renderer commits its own newest window). The reported state is
    // that this window claims no older rows even though Main holds them.
    const post = await readIds()
    expect(post.length).toBeGreaterThan(0)
    expect(post.at(-1)).toBe(idFor(REFRESH_TOTAL - 1))
    const postLowest = await lowestLoadedIndex()
    expect(postLowest).toBeGreaterThan(0)
    await page.waitForFunction(
      (count: number) => document.querySelectorAll('#messages [data-message-id]').length === count,
      post.length,
      { timeout: 30000 }
    )

    const box = await page.locator('#messages').first().boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

    // Real wheel input UP: successive older windows until the genuine oldest
    // row is loaded and rendered. A window that lost the older direction stops
    // at its own oldest row and never grows.
    let pagedOlder = false
    let reachedOldest = false
    for (let attempt = 0; attempt < 120 && !reachedOldest; attempt++) {
      if ((await readIds()).length > post.length) pagedOlder = true
      const oldest = await page.evaluate(
        ({ id }: { id: string }) => {
          const container = document.querySelector('#messages') as HTMLElement | null
          const row = document.getElementById(`message-${id}`) as HTMLElement | null
          const c = container?.getBoundingClientRect() ?? null
          const r = row?.getBoundingClientRect() ?? null
          return {
            rendered: row !== null,
            insideViewport: Boolean(c && r && r.bottom <= c.bottom + 6 && r.top >= c.top - 6)
          }
        },
        { id: idFor(0) }
      )
      if (oldest.rendered && oldest.insideViewport) {
        reachedOldest = true
        break
      }
      await page.mouse.wheel(0, -700)
      await page.waitForTimeout(200)
    }
    expect(
      pagedOlder,
      `wheel-up after a same-topic refresh must load an OLDER window (loaded ${(await readIds()).length}, bootstrap ${post.length}, lowest ${await lowestLoadedIndex()})`
    ).toBe(true)
    expect(reachedOldest, `real wheel paging after refresh must reach the genuine oldest row ${idFor(0)}`).toBe(true)

    // No fabricated page: every loaded row is a seeded row of THIS topic, once,
    // never past the real tail.
    const integrity = await page.evaluate(
      ({ tid, total, oldestId }: { tid: string; total: number; oldestId: string }) => {
        const ids: string[] = [...((window as any).store.getState().messages?.messageIdsByTopic?.[tid] ?? [])]
        const prefix = `${tid}-msg-`
        const indexes = ids.map((id) => Number(id.slice(prefix.length)))
        return {
          unique: new Set(ids).size === ids.length,
          inRange: indexes.every((index) => Number.isInteger(index) && index >= 0 && index < total),
          count: ids.length,
          includesOldest: ids.includes(oldestId)
        }
      },
      { tid: topicId, total: REFRESH_TOTAL, oldestId: idFor(0) }
    )
    expect(integrity.unique).toBe(true)
    expect(integrity.inRange).toBe(true)
    expect(integrity.count).toBeLessThanOrEqual(REFRESH_TOTAL)
    expect(integrity.includesOldest).toBe(true)
    console.log(
      `[E2E] T1c restoredOnReload=${restoredOnReload} bootstrap=${post.length} lowest=${postLowest} pagedOlder=${pagedOlder} reachedOldest=${reachedOldest} loaded=${integrity.count}`
    )
  })
})
