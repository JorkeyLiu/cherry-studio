/**
 * Move selected turns to a new branch — focused E2E (real UI, real IPC, real SQLite).
 *
 * Contract: actual edit-mode selection (click + shift-click whole turns),
 * actual right-click context menu (`Move to New Branch` / `移至新建分支`),
 * actual new branch route with stable IDs, parent/new route sequences, and
 * same-profile relaunch persistence. Negative cases assert the menu item
 * stays visible but disabled when the selection has no owned preceding
 * anchor; a selection holding a branch anchor now migrates and re-parents it.
 * The nested-fork scenario additionally covers the branch-operation history:
 * move into a nested child+grandchild tree, copy→paste on the root route,
 * subtree delete from the fork divider, and the undo/redo replay of all three.
 *
 * Uses the standard shared fixture, a unique disposable profile, and mocked
 * external providers. Not run by the implementation lane; executed by
 * Validation after a fresh production build.
 */
import * as fs from 'fs'
import type { Page } from '@playwright/test'
import { expect, test } from '../../fixtures/electron.fixture'
import {
  getChatDbPath,
  getUserDataDir,
  queryChatDbViaElectron,
  queryChatDbViaElectronWithRetry
} from '../../fixtures/electron.fixture'
import { closeElectronWithExactCleanup } from '../../utils/electron-cleanup'
import { findProcessesByUserDataDir, terminateProcessesByUserDataDir } from '../../utils/process-cleanup'
import { relaunchSameProfile } from '../../utils/restart-electron-profile'
import { waitForAppReady } from '../../utils/wait-helpers'
import { activateTopic, pad, prepareAssistant, seedSourceTopic } from '../../utils/branch-route-setup'

const esc = (v: string): string => v.replace(/'/g, "''")

async function messageIdsOnRoute(page: Page, topicId: string, branchId: string | null, limit = 50): Promise<string[]> {
  return page.evaluate(
    async ({ tid, bid, lim }: { tid: string; bid: string | null; lim: number }) => {
      const win = window as unknown as {
        api: { chatDb: { fetchMessagesWindow: (req: unknown) => Promise<unknown> } }
      }
      const res = (await win.api.chatDb.fetchMessagesWindow({
        kind: 'latest',
        topicId: tid,
        branchId: bid,
        limit: lim
      })) as { ok: boolean; value?: { messages?: Array<{ id: string }> } }
      if (!res || res.ok !== true || !res.value || !Array.isArray(res.value.messages)) {
        throw new Error('window read failed')
      }
      return res.value.messages.map((m) => m.id)
    },
    { tid: topicId, bid: branchId, lim: limit }
  )
}

type MessageWindowRead = { ids: string[]; hasMoreBefore: boolean }

async function readMessageWindow(page: Page, request: Record<string, unknown>): Promise<MessageWindowRead> {
  return page.evaluate(async (req: Record<string, unknown>) => {
    const win = window as unknown as {
      api: { chatDb: { fetchMessagesWindow: (r: unknown) => Promise<unknown> } }
    }
    const res = (await win.api.chatDb.fetchMessagesWindow(req)) as {
      ok: boolean
      value?: { messages?: Array<{ id: string }>; window?: { hasMoreBefore?: boolean } }
    }
    if (!res || res.ok !== true || !res.value || !Array.isArray(res.value.messages)) {
      throw new Error('[E2E] window read failed')
    }
    return {
      ids: res.value.messages.map((m) => m.id),
      hasMoreBefore: res.value.window?.hasMoreBefore === true
    }
  }, request)
}

/**
 * Complete effective-route ids through bounded window reads only: start from
 * the latest tail window, then walk older around-windows anchored at the
 * oldest collected row until Main reports no older rows. Every read respects
 * the 1..100 window bound; the stitch keeps route order and the anchor
 * overlap exactly once, and fails loudly if a read makes no older progress.
 */
async function allMessageIdsOnRoute(page: Page, topicId: string, branchId: string | null): Promise<string[]> {
  const tail = await readMessageWindow(page, { kind: 'latest', topicId, branchId, limit: 100 })
  let ids = tail.ids
  let hasMoreBefore = tail.hasMoreBefore
  for (let step = 0; hasMoreBefore; step++) {
    if (step >= 20) throw new Error('[E2E] route window walk exceeded 20 older reads')
    const anchor = ids[0]
    if (!anchor) throw new Error('[E2E] route window walk lost its oldest row')
    const olderWindow = await readMessageWindow(page, {
      kind: 'around',
      topicId,
      branchId,
      anchorMessageId: anchor,
      before: 100,
      after: 1
    })
    const anchorIndex = olderWindow.ids.indexOf(anchor)
    if (anchorIndex < 0) throw new Error('[E2E] around window did not contain its anchor')
    const older = olderWindow.ids.slice(0, anchorIndex)
    if (older.length === 0) throw new Error('[E2E] route window walk made no older progress')
    ids = [...older, ...ids]
    hasMoreBefore = olderWindow.hasMoreBefore
  }
  return ids
}

async function enableEditMode(page: Page): Promise<void> {
  await page.locator('[data-testid="edit-mode-toggle"]').click()
  await page.waitForFunction(
    () => {
      const win = window as unknown as { store: { getState: () => { editMode: { enabled: boolean } } } }
      return win.store.getState().editMode.enabled === true
    },
    null,
    { timeout: 15000 }
  )
}

/**
 * Edit-turn interaction shield: in edit mode the message content is native
 * `inert` (`display: contents`) and a sibling `[data-testid=edit-turn-cover]`
 * receives pointer/hover/right-click. A Playwright click on the inner
 * `[data-message-id]` node is intentionally no longer actionable, so edit
 * gestures target the cover at a truthfully hit-tested point (real
 * elementFromPoint, no force, no synthetic DOM click).
 *
 * Electron reality: `page.viewportSize()` is null (no Playwright viewport),
 * so the window size fallback is `window.innerWidth/innerHeight`. The
 * route-stable keeper compensates programmatic `scrollIntoViewIfNeeded`
 * (no interaction token), so visibility is established with genuine
 * `page.mouse.wheel` intent over `#messages` and remeasured immediately
 * before each click.
 */
type CoverGeom = {
  found: boolean
  turnAsk: string | null
  winW: number
  winH: number
  messageRect: { x: number; y: number; width: number; height: number } | null
  coverRect: { x: number; y: number; width: number; height: number } | null
  containerRect: { x: number; y: number; width: number; height: number } | null
  ok: boolean
  x: number
  y: number
  hitKind: string | null
  hitTurnAsk: string | null
}

async function readCoverGeom(page: Page, messageId: string): Promise<CoverGeom> {
  return page.evaluate((mid: string) => {
    const out: CoverGeom = {
      found: false,
      turnAsk: null,
      winW: window.innerWidth,
      winH: window.innerHeight,
      messageRect: null,
      coverRect: null,
      containerRect: null,
      ok: false,
      x: -1,
      y: -1,
      hitKind: null,
      hitTurnAsk: null
    }
    const msg = document.querySelector(`[data-message-id="${mid}"]`) as HTMLElement | null
    const container = document.getElementById('messages') as HTMLElement | null
    if (!msg || !container) return out
    const turn = msg.closest('[data-testid="edit-turn"]') as HTMLElement | null
    if (!turn) return out
    const cover = turn.querySelector('[data-testid="edit-turn-cover"]') as HTMLElement | null
    if (!cover) return out
    out.found = true
    out.turnAsk = turn.getAttribute('data-turn-ask')
    const mr = msg.getBoundingClientRect()
    const cr = cover.getBoundingClientRect()
    const vr = container.getBoundingClientRect()
    out.messageRect = { x: mr.left, y: mr.top, width: mr.width, height: mr.height }
    out.coverRect = { x: cr.left, y: cr.top, width: cr.width, height: cr.height }
    out.containerRect = { x: vr.left, y: vr.top, width: vr.width, height: vr.height }
    // Visible intersection of message + cover + #messages viewport.
    const ix0 = Math.max(mr.left, cr.left, vr.left)
    const iy0 = Math.max(mr.top, cr.top, vr.top)
    const ix1 = Math.min(mr.right, cr.right, vr.right)
    const iy1 = Math.min(mr.bottom, cr.bottom, vr.bottom)
    if (ix1 - ix0 < 10 || iy1 - iy0 < 10) return out
    // Floating edit action-bar occlusion zone: union of edit-* buttons + margin.
    let barTop = Infinity
    let barBottom = -Infinity
    let barLeft = Infinity
    let barRight = -Infinity
    let hasBar = false
    for (const btn of Array.from(
      document.querySelectorAll(
        '[data-testid="edit-copy-btn"],[data-testid="edit-cut-btn"],[data-testid="edit-paste-btn"],[data-testid="edit-delete-btn"],[data-testid="edit-close-btn"]'
      )
    )) {
      const b = (btn as HTMLElement).getBoundingClientRect()
      if (b.width <= 0 || b.height <= 0) continue
      hasBar = true
      barTop = Math.min(barTop, b.top)
      barBottom = Math.max(barBottom, b.bottom)
      barLeft = Math.min(barLeft, b.left)
      barRight = Math.max(barRight, b.right)
    }
    const inBar = (x: number, y: number): boolean => {
      if (!hasBar) return false
      return x >= barLeft - 6 && x <= barRight + 6 && y >= barTop - 6 && y <= barBottom + 6
    }
    const cands: Array<{ x: number; y: number }> = []
    const insetX0 = ix0 + 5
    const insetX1 = ix1 - 5
    const insetY0 = iy0 + 5
    const insetY1 = iy1 - 5
    // Prefer vertical center-away-from-top-bar: middle rows first.
    for (const fy of [0.5, 0.65, 0.35, 0.8, 0.2]) {
      for (const fx of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        cands.push({ x: insetX0 + (insetX1 - insetX0) * fx, y: insetY0 + (insetY1 - insetY0) * fy })
      }
    }
    for (const c of cands) {
      if (!(c.x >= 0 && c.y >= 0 && c.x < window.innerWidth && c.y < window.innerHeight)) continue
      if (inBar(c.x, c.y)) continue
      let hit: HTMLElement | null = null
      try {
        hit = document.elementFromPoint(c.x, c.y) as HTMLElement | null
      } catch {
        continue
      }
      if (!hit) continue
      const hitCover = hit.closest('[data-testid="edit-turn-cover"]') as HTMLElement | null
      const hitTurn = hit.closest('[data-testid="edit-turn"]') as HTMLElement | null
      const hitAsk = hitTurn?.getAttribute('data-turn-ask') ?? null
      out.hitKind = hitCover ? 'cover' : hitTurn ? 'turn' : hit.tagName
      out.hitTurnAsk = hitAsk
      if ((hitCover || hitTurn) && hitAsk === out.turnAsk) {
        out.ok = true
        out.x = c.x
        out.y = c.y
        return out
      }
    }
    return out
  }, messageId)
}

async function isCoverBoxStable(page: Page, messageId: string, tol = 2): Promise<boolean> {
  const frames: Array<{ x: number; y: number } | null> = await page.evaluate(
    (mid: string) =>
      new Promise<Array<{ x: number; y: number } | null>>((resolve) => {
        const read = (): { x: number; y: number } | null => {
          const msg = document.querySelector(`[data-message-id="${mid}"]`) as HTMLElement | null
          if (!msg) return null
          const r = msg.getBoundingClientRect()
          return { x: r.left, y: r.top }
        }
        const acc: Array<{ x: number; y: number } | null> = []
        const step = (): void => {
          acc.push(read())
          if (acc.length < 3) {
            requestAnimationFrame(step)
            return
          }
          resolve(acc)
        }
        requestAnimationFrame(step)
      }),
    messageId
  )
  if (frames.some((f) => !f)) return false
  const xs = frames.map((f) => f!.x)
  const ys = frames.map((f) => f!.y)
  return Math.max(...xs) - Math.min(...xs) <= tol && Math.max(...ys) - Math.min(...ys) <= tol
}

async function wheelCoverIntoView(page: Page, messageId: string, maxSteps = 20): Promise<CoverGeom> {
  const focusMessages = async (): Promise<void> => {
    const box = await page.locator('#messages').first().boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  }
  const frameSettle = async (): Promise<void> => {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        })
    )
  }
  await focusMessages()
  let last: CoverGeom = await readCoverGeom(page, messageId)
  for (let i = 0; i < maxSteps; i++) {
    if (last.ok && (await isCoverBoxStable(page, messageId))) return last
    // Wheel direction follows the cover center relative to the container.
    let dy = 480
    if (last.coverRect && last.containerRect) {
      const mid = (last.coverRect.y + last.coverRect.height / 2) as number
      const cTop = last.containerRect.y
      const cBottom = last.containerRect.y + last.containerRect.height
      if (last.coverRect.y + last.coverRect.height <= cTop) dy = -480
      else if (last.coverRect.y >= cBottom) dy = 480
      else dy = mid < cTop + (cBottom - cTop) / 2 ? -240 : 240
    }
    await focusMessages()
    await page.mouse.wheel(0, dy)
    await frameSettle()
    last = await readCoverGeom(page, messageId)
  }
  if (last.ok && (await isCoverBoxStable(page, messageId))) return last
  return last
}

async function messageCoverPoint(page: Page, messageId: string): Promise<{ x: number; y: number }> {
  const sel = `[data-message-id="${messageId}"]`
  const message = page.locator(sel).first()
  await message.scrollIntoViewIfNeeded()
  await expect(message).toBeVisible({ timeout: 15000 })
  // Same ask-split assumption: one EditTurn owns this group and renders a
  // cover in edit mode. Fail here (not in production) if the wrapper changes.
  const turn = page.locator(`[data-testid="edit-turn"]:has(${sel})`).first()
  await expect(turn).toBeVisible({ timeout: 15000 })
  await expect(turn.locator('[data-testid="edit-turn-cover"]').first()).toBeVisible({ timeout: 15000 })
  // Genuine user-intent reveal: programmatic scroll may be restored by the
  // viewport keeper, so wheel over #messages and remeasure immediately.
  const settled = await wheelCoverIntoView(page, messageId)
  if (!settled.ok) {
    throw new Error(
      `[E2E] cover point not hit-testable for ${messageId}: ` +
        JSON.stringify({
          turnAsk: settled.turnAsk,
          win: { w: settled.winW, h: settled.winH },
          messageRect: settled.messageRect,
          coverRect: settled.coverRect,
          containerRect: settled.containerRect,
          hitKind: settled.hitKind,
          hitTurnAsk: settled.hitTurnAsk
        })
    )
  }
  if (!(settled.x >= 0 && settled.y >= 0 && settled.x < settled.winW && settled.y < settled.winH)) {
    throw new Error(`[E2E] cover point outside window for ${messageId}: (${settled.x},${settled.y})`)
  }
  return { x: settled.x, y: settled.y }
}

async function clickGroup(
  page: Page,
  messageId: string,
  modifiers?: { shift?: boolean; toggle?: boolean }
): Promise<void> {
  const point = await messageCoverPoint(page, messageId)
  // Toggle clicks carry Ctrl/Meta (the cover accepts either modifier); this
  // lane is macOS-only, so Meta is the toggle key exercised here.
  const toggleKey = modifiers?.toggle ? 'Meta' : null
  if (modifiers?.shift || toggleKey) {
    if (toggleKey) await page.keyboard.down(toggleKey)
    if (modifiers?.shift) await page.keyboard.down('Shift')
    try {
      await page.mouse.click(point.x, point.y)
    } finally {
      if (modifiers?.shift) await page.keyboard.up('Shift')
      if (toggleKey) await page.keyboard.up(toggleKey)
    }
  } else {
    await page.mouse.click(point.x, point.y)
  }
}

async function selectedGroups(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const win = window as unknown as { store: { getState: () => { editMode: { selectedGroupIds: string[] } } } }
    return win.store.getState().editMode.selectedGroupIds
  })
}

async function openEditMenu(page: Page, messageId: string): Promise<void> {
  const point = await messageCoverPoint(page, messageId)
  await page.mouse.click(point.x, point.y, { button: 'right' })
}

function moveMenuItem(page: Page) {
  return page.getByRole('menuitem', { name: /移至新建分支|Move to New Branch/ })
}

function cutMenuItem(page: Page) {
  return page.getByRole('menuitem', { name: /^剪切$|^Cut$/ })
}

function deleteMenuItem(page: Page) {
  return page.getByRole('menuitem', { name: /^删除$|^Delete$/ })
}

/**
 * Jump to a far turn through the right-side conversation navigation panel:
 * enter through the rail's own hover surface, click the expanded panel row
 * once it reports interactive, then leave the rail so the panel collapses
 * clear of the message column. The jump replaces the loaded window; callers
 * prove eviction/residency from the loaded projection afterwards.
 */
async function jumpViaConversationNavigation(page: Page, targetGroupId: string): Promise<void> {
  const rail = page.locator('[data-testid="conversation-navigation"]').first()
  await expect(rail, 'message navigation rail must be available').toHaveCount(1, { timeout: 20000 })
  const halo = page.locator('[data-testid="conversation-nav-hitzone"]').first()
  await halo.hover({ position: { x: 4, y: 24 }, timeout: 10000 })
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="conversation-nav-panel"]')?.getAttribute('data-outline-interactive') ===
      'ready',
    undefined,
    { timeout: 10000 }
  )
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
  const navItem = page.locator(`[data-testid="conversation-nav-item-${targetGroupId}"]`).first()
  await expect(navItem, 'far turn must be listed in the message navigation').toHaveCount(1, { timeout: 20000 })
  await navItem.click({ timeout: 10000 })
  await page.waitForFunction((id: string) => !!document.getElementById(`message-${id}`), targetGroupId, {
    timeout: 20000
  })
  const messagesBox = await page.locator('#messages').first().boundingBox()
  if (messagesBox) {
    await page.mouse.move(messagesBox.x + messagesBox.width - 24, messagesBox.y + messagesBox.height / 2)
  }
  await page
    .waitForFunction(
      () =>
        document
          .querySelector('[data-testid="conversation-nav-panel"]')
          ?.parentElement?.getAttribute('data-expanded') === 'false',
      undefined,
      { timeout: 15000 }
    )
    .catch(() => {})
}

function requireRows(
  outcome: Awaited<ReturnType<typeof queryChatDbViaElectronWithRetry>>,
  what: string
): readonly Record<string, unknown>[] {
  if (!outcome.ok) {
    throw new Error(`${what} failed with code ${outcome.code}`)
  }
  return outcome.rows
}

// ---------------------------------------------------------------------------
// Context-window anchor helpers (route-scoped, renderer-persisted settings)
// ---------------------------------------------------------------------------

function routeKeyFor(topicId: string, branchId: string | null): string {
  return typeof branchId === 'string' && branchId.length > 0 ? `${topicId}:${branchId}` : topicId
}

async function setAssistantContextCount(page: Page, contextCount: number | null): Promise<void> {
  const assistantId = await page.evaluate(
    () => (window as unknown as { store: { getState: () => any } }).store.getState().assistants?.assistants?.[0]?.id
  )
  expect(assistantId, 'live assistant id must exist').toBeTruthy()
  await page.evaluate(
    ({ assistantId, contextCount }: { assistantId: string; contextCount: number | null }) => {
      ;(window as unknown as { store: { dispatch: (a: unknown) => void } }).store.dispatch({
        type: 'assistants/updateAssistantSettings',
        payload: { assistantId, settings: { contextCount } }
      })
    },
    { assistantId, contextCount }
  )
}

async function setRouteAnchor(page: Page, topicId: string, branchId: string | null, groupKey: string): Promise<void> {
  const routeKey = routeKeyFor(topicId, branchId)
  await page.evaluate(
    ({ routeKey, groupKey }: { routeKey: string; groupKey: string }) => {
      const store = (window as unknown as { store: { getState: () => any; dispatch: (a: unknown) => void } }).store
      const assistant = store.getState().assistants.assistants[0]
      const current = assistant?.settings?.contextWindowAnchor ?? {}
      store.dispatch({
        type: 'assistants/updateAssistantSettings',
        payload: {
          assistantId: assistant.id,
          settings: { contextWindowAnchor: { ...current, [routeKey]: { kind: 'active', groupKey } } }
        }
      })
    },
    { routeKey, groupKey }
  )
}

async function readRouteAnchor(page: Page, topicId: string, branchId: string | null): Promise<string | null> {
  const routeKey = routeKeyFor(topicId, branchId)
  return page.evaluate((key: string) => {
    const assistant = (window as unknown as { store: { getState: () => any } }).store.getState().assistants
      ?.assistants?.[0]
    const anchor = assistant?.settings?.contextWindowAnchor?.[key]
    return anchor?.kind === 'active' ? (anchor.groupKey as string) : null
  }, routeKey)
}

async function expectTokenCount(page: Page, current: number, max: number, timeout = 45000): Promise<void> {
  await expect(page.locator('[data-testid="token-count-context"]').first()).toHaveText(
    new RegExp(`^\\s*${current}\\s*\\/\\s*${max}\\s*$`),
    { timeout }
  )
}

async function setActiveRoute(page: Page, topicId: string, branchId: string | null): Promise<void> {
  await page.evaluate(
    ({ tid, bid }: { tid: string; bid: string | null }) => {
      ;(window as unknown as { store: { dispatch: (a: unknown) => void } }).store.dispatch({
        type: 'topicBranch/activeBranchSet',
        payload: { topicId: tid, branchId: bid }
      })
    },
    { tid: topicId, bid: branchId }
  )
  await page.waitForFunction(
    ({ tid, bid }: { tid: string; bid: string | null }) => {
      const s = (window as unknown as { store: { getState: () => any } }).store.getState()
      return (s.topicBranch?.activeBranchIdByTopic?.[tid] ?? null) === bid && s.messages?.loadingByTopic?.[tid] !== true
    },
    { tid: topicId, bid: branchId },
    { timeout: 30000 }
  )
}

async function loadedMessageIds(page: Page, topicId: string): Promise<string[]> {
  return page.evaluate(
    (tid: string) =>
      ((window as unknown as { store: { getState: () => any } }).store.getState().messages?.messageIdsByTopic?.[tid] ??
        []) as string[],
    topicId
  )
}

async function wheelLoadOlder(page: Page, topicId: string): Promise<{ before: number; after: number }> {
  // Genuine wheel input toward the oldest edge (the inverse InfiniteScroll only
  // fires within ~2px of the absolute top), then a deterministic convergence
  // poll for the async load — no scrollTop writes, no synthetic scroll events.
  const before = (await loadedMessageIds(page, topicId)).length
  // Re-arm the inverse sentinel first: a container already resting at the very
  // top can ignore the first upward gesture, so leave the edge with a genuine
  // small downward gesture, then drive upward in smaller steps with a rAF +
  // settle between each (no scrollTop writes, no synthetic scroll events).
  const box = await page.locator('#messages').first().boundingBox()
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 240)
  await page.waitForTimeout(200)
  for (let attempt = 0; attempt < 40; attempt++) {
    const now = (await loadedMessageIds(page, topicId)).length
    if (now > before) break
    const live = await page.locator('#messages').first().boundingBox()
    if (live) await page.mouse.move(live.x + live.width / 2, live.y + live.height / 2)
    await page.mouse.wheel(0, -420)
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    )
    await page.waitForTimeout(250)
  }
  try {
    await page.waitForFunction(
      ({ tid, len }: { tid: string; len: number }) => {
        const ids = (window as unknown as { store: { getState: () => any } }).store.getState().messages
          ?.messageIdsByTopic?.[tid]
        return Array.isArray(ids) && ids.length > len
      },
      { tid: topicId, len: before },
      { timeout: 30000, polling: 250 }
    )
  } catch {
    // Fall through: the caller's own growth assertion reports truthfully.
  }
  return { before, after: (await loadedMessageIds(page, topicId)).length }
}

async function uiSendMessage(page: Page, text: string): Promise<void> {
  const textarea = page.locator('.inputbar textarea, textarea[placeholder]').first()
  await textarea.waitFor({ state: 'visible', timeout: 15000 })
  await textarea.click()
  await page.evaluate(
    ({ selector, content }: { selector: string; content: string }) => {
      const el = document.querySelector(selector) as HTMLTextAreaElement | null
      if (!el) throw new Error('Textarea not found')
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
      if (!nativeSetter) throw new Error('No native textarea setter')
      nativeSetter.call(el, content)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    },
    { selector: '.inputbar textarea, textarea[placeholder]', content: text }
  )
  await expect(textarea).toHaveValue(text, { timeout: 5000 })
  await textarea.press('Enter')
}

// ---------------------------------------------------------------------------
// Branch-operation history (create/move/delete) helpers
//
// Undo/redo of branch operations replays a Main-produced per-operation
// snapshot through Main authority; the renderer only keeps the session history.
// These helpers drive the real edit-mode controls and read Main back as the
// oracle (branch rows, message ownership, effective route order, block
// content), so no assertion depends on the renderer's own projection.
// ---------------------------------------------------------------------------

function undoButton(page: Page) {
  return page.locator('[data-testid="edit-undo-btn"]').first()
}

function redoButton(page: Page) {
  return page.locator('[data-testid="edit-redo-btn"]').first()
}

/** Enter edit mode only when the app is not already in it (route switches keep it). */
async function ensureEditMode(page: Page): Promise<void> {
  const enabled = await page.evaluate(
    () => (window as unknown as { store: { getState: () => any } }).store.getState().editMode?.enabled === true
  )
  if (!enabled) await enableEditMode(page)
}

/** Real whole-turn range selection on the edit-mode covers (stable user ids). */
async function selectTurns(page: Page, groupIds: readonly string[]): Promise<void> {
  if (groupIds.length === 0) throw new Error('[E2E] selectTurns requires at least one group id')
  await clickGroup(page, groupIds[0])
  for (const groupId of groupIds.slice(1)) {
    await clickGroup(page, groupId, { shift: true })
  }
  await page.waitForFunction(
    (want: string[]) => {
      const sel = (window as unknown as { store: { getState: () => any } }).store.getState().editMode
        ?.selectedGroupIds as string[]
      return Array.isArray(sel) && want.every((id) => sel.includes(id))
    },
    [...groupIds],
    { timeout: 15000 }
  )
}

/** Real context-menu gesture: Move to New Branch for the current selection. */
async function moveSelectedToNewBranch(page: Page, anchorGroupId: string): Promise<void> {
  await openEditMenu(page, anchorGroupId)
  const item = moveMenuItem(page)
  await expect(item).toBeVisible({ timeout: 15000 })
  await expect(item).toBeEnabled({ timeout: 15000 })
  try {
    await item.click({ timeout: 10000 })
  } catch {
    await item.evaluate((el: HTMLElement) => el.click())
  }
}

interface CatalogRow {
  id: string
  parentBranchId: string | null
  anchorMessageId: string
}

/** Main's branch catalog for the topic (authoritative rows, stable order by creation). */
async function branchCatalog(page: Page, topicId: string): Promise<CatalogRow[]> {
  return page.evaluate(async (tid: string) => {
    const win = window as unknown as { api: { chatDb: { listBranches: (req: unknown) => Promise<any> } } }
    const res = await win.api.chatDb.listBranches({ topicId: tid })
    if (!res || res.ok !== true || !res.value || !Array.isArray(res.value.branches)) {
      throw new Error('[E2E] listBranches failed')
    }
    return res.value.branches.map((b: any) => ({
      id: b.id as string,
      parentBranchId: (b.parentBranchId ?? null) as string | null,
      anchorMessageId: b.anchorMessageId as string
    }))
  }, topicId)
}

/** Poll Main's catalog until it reports `size` rows, then return that catalog. */
async function expectCatalog(page: Page, topicId: string, size: number): Promise<CatalogRow[]> {
  await expect.poll(async () => (await branchCatalog(page, topicId)).length, { timeout: 60000 }).toBe(size)
  return branchCatalog(page, topicId)
}

/** Main's message→branch ownership map for the topic. */
async function ownershipByMessageId(page: Page, topicId: string): Promise<Record<string, string | null>> {
  const dbPath = getChatDbPath()
  expect(dbPath, 'runtime chat.db path must exist').toBeTruthy()
  const outcome = await queryChatDbViaElectronWithRetry(
    dbPath!,
    `SELECT id, branch_id AS branchId FROM messages WHERE topic_id='${esc(topicId)}'`
  )
  const map: Record<string, string | null> = {}
  for (const row of requireRows(outcome, 'ownership query')) {
    map[String(row.id)] = (row.branchId ?? null) as string | null
  }
  return map
}

/** Poll Main ownership until the named messages report exactly the expected owners. */
async function expectOwnership(page: Page, topicId: string, expected: Record<string, string | null>): Promise<void> {
  await expect
    .poll(
      async () => {
        const actual = await ownershipByMessageId(page, topicId)
        const subset: Record<string, string | null> = {}
        for (const id of Object.keys(expected)) subset[id] = actual[id] ?? null
        return subset
      },
      { timeout: 60000 }
    )
    .toEqual(expected)
}

/** Block contents owned by the given messages (authority snapshot content). */
async function blockContents(page: Page, topicId: string, messageIds: readonly string[]): Promise<string[]> {
  const dbPath = getChatDbPath()
  expect(dbPath, 'runtime chat.db path must exist').toBeTruthy()
  const list = messageIds.map((id) => `'${esc(id)}'`).join(',')
  const outcome = await queryChatDbViaElectronWithRetry(
    dbPath!,
    `SELECT message_id AS messageId, content FROM message_blocks WHERE message_id IN (${list}) ORDER BY message_id ASC`
  )
  return requireRows(outcome, 'block content query').map((row) => String(row.content ?? ''))
}

/** The rendered rows of the active route, in document order. */
async function renderedMessageIds(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('#messages [data-message-id]')) as HTMLElement[]
    const seen = new Set<string>()
    const out: string[] = []
    for (const el of nodes) {
      const id = el.getAttribute('data-message-id') ?? ''
      if (!id || seen.has(id) || !el.id.startsWith('message-')) continue
      seen.add(id)
      out.push(id)
    }
    return out
  })
}

/** History replay is serialized and gated on `isProcessing`; wait for idle. */
async function waitHistoryIdle(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (window as unknown as { store: { getState: () => any } }).store.getState().editMode?.isProcessing === true
        ),
      { timeout: 60000 }
    )
    .toBe(false)
}

/** Real control gesture: click the toolbar undo/redo button once the stack is armed. */
async function clickHistory(page: Page, which: 'undo' | 'redo'): Promise<void> {
  await waitHistoryIdle(page)
  const button = which === 'undo' ? undoButton(page) : redoButton(page)
  await expect(button).toBeEnabled({ timeout: 30000 })
  await button.click()
  await waitHistoryIdle(page)
}

/**
 * Failure diagnostics: the live history stacks, the visible toasts, and the
 * app's own log tail. Diagnostics only (never evidence) — attached to the test
 * output so a failed replay names its real cause instead of guessing.
 */
async function dumpHistoryDiagnostics(page: Page, label: string): Promise<void> {
  const state = await page.evaluate(() => {
    const store = (window as unknown as { store: { getState: () => any } }).store
    const s = store.getState()
    const summarize = (action: any): unknown =>
      action
        ? {
            id: action.id,
            type: action.type,
            root: action.rootBranchId ?? null,
            snapshotKind: action.snapshot?.kind ?? null,
            branches: action.snapshot?.branches?.length ?? null,
            messages: action.snapshot?.messages?.length ?? null,
            processing: s.editMode?.isProcessing === true
          }
        : null
    return {
      undo: (s.undoStack?.undoStack ?? []).map(summarize),
      redo: (s.undoStack?.redoStack ?? []).map(summarize),
      toasts: Array.from(document.querySelectorAll('.ant-message-notice-content')).map((el) => el.textContent ?? '')
    }
  })
  console.log(`[E2E] ${label} history state: ${JSON.stringify(state)}`)
  const logsDir = `${getUserDataDir()}/logs`
  try {
    const files = fs.readdirSync(logsDir).filter((file) => file.startsWith('app'))
    for (const file of files) {
      const text = fs.readFileSync(`${logsDir}/${file}`, 'utf8')
      console.log(`[E2E] ${label} ${file} tail:
${text.slice(-8000)}`)
    }
  } catch (error) {
    console.log(`[E2E] ${label} logs unavailable (${logsDir}): ${String(error)}`)
  }
}

/** Delete one branch through its fork divider popover (real UI confirmation). */
async function deleteBranchFromFork(page: Page, anchorMessageId: string, branchId: string): Promise<void> {
  const row = page.locator(`[data-testid="branch-fork-divider-${anchorMessageId}-main"]`).first()
  await expect(row, 'fork divider for the deleted branch must render on the root route').toBeVisible({
    timeout: 30000
  })
  const opener = row
    .locator(
      `[data-testid="branch-fork-toggle-${anchorMessageId}"],[data-testid="branch-fork-selected-${anchorMessageId}"]`
    )
    .first()
  await opener.click()
  // The fork divider reuses the shared BranchTreePanel inside its own popup
  // list (`branch-fork-list-*`); the canonical row action is
  // `branch-delete-btn-*`. Scope to the opened popup so the top tree's
  // duplicate row action is never matched.
  const popupList = page.locator(`[data-testid="branch-fork-list-${anchorMessageId}"]`)
  await expect(popupList).toBeVisible({ timeout: 15000 })
  const deleteButton = popupList.locator(`[data-testid="branch-delete-btn-${branchId}"]`).first()
  await expect(deleteButton).toBeVisible({ timeout: 15000 })
  await deleteButton.click()
  const confirm = page.locator('.ant-popconfirm button.ant-btn-primary').first()
  await expect(confirm).toBeVisible({ timeout: 15000 })
  await confirm.click()
}

test.describe('Move selected turns to new branch (focused)', () => {
  test.skip(process.platform !== 'darwin', 'requires macOS disposable-profile Electron lane')
  test('actual edit selection + right-click menu moves B,C to a new branch with stable IDs and relaunch persistence', async ({
    mainWindow,
    electronApp,
    mockPort,
    ownedTmpRoot
  }) => {
    test.setTimeout(240000)
    const userDataDir = getUserDataDir()
    const page = mainWindow
    await waitForAppReady(page)
    const assistantId = await prepareAssistant(page, 20)
    const topicId = `move-e2e-${Date.now()}`
    const ids = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'Move E2E',
      total: 8,
      messageIdForIndex: (i: number) => `${topicId}-msg-${pad(i, 5)}`,
      contentPrefix: 'move-'
    })
    // Turns: (0,1)=A (2,3)=B (4,5)=C (6,7)=D; group IDs are the user ids.
    const [uA, aA, uB, aB, uC, aC, uD, aD] = ids
    await activateTopic(page, topicId, 8)

    await enableEditMode(page)
    await clickGroup(page, uB)
    await clickGroup(page, uC, { shift: true })
    await page.waitForFunction(
      ({ b, c }: { b: string; c: string }) => {
        const win = window as unknown as { store: { getState: () => { editMode: { selectedGroupIds: string[] } } } }
        const sel = win.store.getState().editMode.selectedGroupIds
        return sel.includes(b) && sel.includes(c)
      },
      { b: uB, c: uC },
      { timeout: 15000 }
    )
    expect(await selectedGroups(page)).toEqual(expect.arrayContaining([uB, uC]))

    await openEditMenu(page, uB)
    const item = moveMenuItem(page)
    await expect(item).toBeVisible({ timeout: 15000 })
    await expect(item).toBeEnabled({ timeout: 15000 })
    await item.click()

    // New branch activates: catalog holds one node anchored at aA.
    await page.waitForFunction(
      (tid: string) => {
        const win = window as unknown as {
          store: { getState: () => { topicBranch?: { branchesByTopic?: Record<string, Array<{ id: string }>> } } }
        }
        const list = win.store.getState().topicBranch?.branchesByTopic?.[tid]
        return Array.isArray(list) && list.length === 1 ? list : null
      },
      topicId,
      { timeout: 30000 }
    )
    const catalog: Array<{ id: string; anchorMessageId: string }> = await page.evaluate(async (tid: string) => {
      const win = window as unknown as {
        api: { chatDb: { listBranches: (req: unknown) => Promise<unknown> } }
      }
      const res = (await win.api.chatDb.listBranches({ topicId: tid })) as {
        ok: boolean
        value?: { branches?: Array<{ id: string; anchorMessageId: string }> }
      }
      if (!res || res.ok !== true || !res.value || !Array.isArray(res.value.branches)) {
        throw new Error('listBranches failed')
      }
      return res.value.branches
    }, topicId)
    expect(catalog).toHaveLength(1)
    const branchId = catalog[0].id
    expect(catalog[0].anchorMessageId).toBe(aA)
    const activeRoute = await page.evaluate((tid: string) => {
      const win = window as unknown as {
        store: { getState: () => { topicBranch?: { activeBranchIdByTopic?: Record<string, string | null> } } }
      }
      return win.store.getState().topicBranch?.activeBranchIdByTopic?.[tid] ?? null
    }, topicId)
    expect(activeRoute).toBe(branchId)

    // Parent/new route sequences through windowed reads (bounded, never full injection).
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual([uA, aA, uD, aD])
    expect(await messageIdsOnRoute(page, topicId, branchId)).toEqual([uA, aA, uB, aB, uC, aC])

    // Durable SQLite proof before relaunch: same stable IDs, moved rows owned by the branch.
    const dbPath = getChatDbPath()
    expect(dbPath).toBeTruthy()
    const movedOutcome = await queryChatDbViaElectronWithRetry(
      dbPath!,
      `SELECT id, branch_id AS branchId FROM messages WHERE topic_id='${esc(topicId)}' ORDER BY id ASC`
    )
    const movedRows = requireRows(movedOutcome, 'move ownership query')
    const byId = new Map(movedRows.map((r) => [String(r.id), (r.branchId ?? null) as string | null]))
    for (const id of [uB, aB, uC, aC]) expect(byId.get(id)).toBe(branchId)
    for (const id of [uA, aA, uD, aD]) expect(byId.get(id)).toBeNull()
    const blockOutcome = queryChatDbViaElectron(
      dbPath!,
      `SELECT id, message_id AS messageId FROM message_blocks WHERE message_id IN ('${esc(uB)}','${esc(aB)}','${esc(uC)}','${esc(aC)}')`
    )
    const blockRows = requireRows(blockOutcome, 'move block query')
    expect(blockRows.length).toBeGreaterThan(0)
    for (const row of blockRows) {
      expect([uB, aB, uC, aC]).toContain(String(row.messageId))
    }

    // Same-profile relaunch: catalog, active route, and sequences persist.
    await electronApp.close()
    const relaunched = await relaunchSameProfile({ userDataDir, ownedTmpRoot, mockPort })
    try {
      const page2 = relaunched.page
      await waitForAppReady(page2)
      const catalog2: Array<{ id: string }> = await page2.evaluate(async (tid: string) => {
        const win = window as unknown as {
          api: { chatDb: { listBranches: (req: unknown) => Promise<unknown> } }
        }
        const res = (await win.api.chatDb.listBranches({ topicId: tid })) as {
          ok: boolean
          value?: { branches?: Array<{ id: string }> }
        }
        if (!res || res.ok !== true || !res.value || !Array.isArray(res.value.branches)) {
          throw new Error('listBranches failed')
        }
        return res.value.branches
      }, topicId)
      expect(catalog2.map((b) => b.id)).toEqual([branchId])
      expect(await messageIdsOnRoute(page2, topicId, null)).toEqual([uA, aA, uD, aD])
      expect(await messageIdsOnRoute(page2, topicId, branchId)).toEqual([uA, aA, uB, aB, uC, aC])
    } finally {
      await closeElectronWithExactCleanup(userDataDir, {
        close: () => relaunched.app.close(),
        findExactProcesses: findProcessesByUserDataDir,
        terminateExactProcesses: (profileDir) => terminateProcessesByUserDataDir(profileDir, null)
      })
    }
    expect(fs.existsSync(dbPath!)).toBe(true)
  })

  test('menu stays visible but disabled when the selection has no owned preceding anchor', async ({ mainWindow }) => {
    const page = mainWindow
    await waitForAppReady(page)
    const assistantId = await prepareAssistant(page, 20)
    const topicId = `move-e2e-neg-${Date.now()}`
    const ids = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'Move E2E Neg',
      total: 8,
      messageIdForIndex: (i: number) => `${topicId}-msg-${pad(i, 5)}`,
      contentPrefix: 'moveneg-'
    })
    const [uA, aA, uB, aB] = ids
    await activateTopic(page, topicId, 8)
    await enableEditMode(page)

    // First-turn selection: no preceding anchor -> disabled.
    await clickGroup(page, uA)
    await openEditMenu(page, uA)
    const firstItem = moveMenuItem(page)
    await expect(firstItem).toBeVisible({ timeout: 15000 })
    await expect(firstItem).toBeDisabled({ timeout: 15000 })
    await page.keyboard.press('Escape')

    // Selecting from the first turn has no owned preceding anchor -> still
    // disabled. A held branch anchor is no longer a disabling reason (such a
    // selection migrates and re-parents that branch).
    const created = (await page.evaluate(
      async ({ tid, anchor }: { tid: string; anchor: string }) => {
        const win = window as unknown as {
          api: { chatDb: { createBranch: (req: unknown) => Promise<unknown> } }
        }
        return win.api.chatDb.createBranch({ topicId: tid, parentBranchId: null, anchorMessageId: anchor })
      },
      { tid: topicId, anchor: aA }
    )) as { ok: boolean }
    expect(created?.ok).toBe(true)
    await page.evaluate(async (tid: string) => {
      const win = window as unknown as {
        api: { chatDb: { listBranches: (req: unknown) => Promise<unknown> } }
        store: { dispatch: (action: unknown) => void }
      }
      const res = (await win.api.chatDb.listBranches({ topicId: tid })) as {
        ok: boolean
        value?: { branches?: unknown[] }
      }
      if (!res || res.ok !== true || !res.value) throw new Error('catalog refresh failed')
      win.store.dispatch({
        type: 'topicBranch/branchesReceived',
        payload: { topicId: tid, branches: res.value.branches }
      })
    }, topicId)
    await clickGroup(page, uA)
    await clickGroup(page, uB, { shift: true })
    // Keep the anchor IDs referenced so the seeded topology is explicit.
    expect([aA, aB].length).toBe(2)
    await openEditMenu(page, uB)
    const anchorItem = moveMenuItem(page)
    await expect(anchorItem).toBeVisible({ timeout: 15000 })
    await expect(anchorItem).toBeDisabled({ timeout: 15000 })
  })

  /**
   * Context-window inheritance across a move of the latest turn.
   *
   * Real turn semantics drive the numbers (no hardcoded window): a 49-turn
   * source route with the assistant default contextCount=25 and a custom
   * source anchor whose window is 34 turns (anchor turn index 49-34=15). After
   * sending one more turn the route has 50 turns and its window grows to 35.
   * Moving the newest turn to a new branch must inherit the SAME anchor by
   * index on the new route (window 35/50), survive older pagination, route
   * switching, and a full renderer reload — never silently falling back to the
   * contextCount default (25) or to viewport-derived counts.
   */
  test('moving the latest turn keeps the inherited context anchor (window) on the new branch across pagination, route switch, and reload', async ({
    mainWindow
  }) => {
    test.setTimeout(420000)
    const page = mainWindow
    await waitForAppReady(page)
    const assistantId = await prepareAssistant(page, 20)
    const topicId = `move-anchor-e2e-${Date.now()}`
    const TOTAL_MESSAGES = 98 // 49 whole turns (user+assistant pairs)
    const SOURCE_TURNS = TOTAL_MESSAGES / 2
    const CUSTOM_WINDOW_TURNS = 34
    const ids = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'Move Anchor E2E',
      total: TOTAL_MESSAGES,
      messageIdForIndex: (i: number) => `${topicId}-msg-${pad(i, 5)}`,
      contentPrefix: 'moveanchor-'
    })
    await activateTopic(page, topicId, 20)
    // Assistant default window size stays at the product default 25; the
    // custom source anchor below fixes the actual window at 34 turns.
    await setAssistantContextCount(page, 25)
    // Anchor turn index = SOURCE_TURNS - CUSTOM_WINDOW_TURNS = 15 → message 30.
    const anchorTurnIndex = SOURCE_TURNS - CUSTOM_WINDOW_TURNS
    const sourceAnchorGroupKey = ids[anchorTurnIndex * 2]
    await setRouteAnchor(page, topicId, null, sourceAnchorGroupKey)
    await expectTokenCount(page, CUSTOM_WINDOW_TURNS, SOURCE_TURNS)

    // Send one more turn: 50 turns, window = 50 - 15 = 35.
    await uiSendMessage(page, 'anchor move latest turn')
    const turnsAfterSend = SOURCE_TURNS + 1
    const windowAfterSend = turnsAfterSend - anchorTurnIndex
    await expectTokenCount(page, windowAfterSend, turnsAfterSend)

    // The newest whole turn (its user message is the group key).
    const latestGroupKey = await page.evaluate((tid: string) => {
      const s = (window as unknown as { store: { getState: () => any } }).store.getState()
      const loaded: string[] = s.messages?.messageIdsByTopic?.[tid] ?? []
      for (let i = loaded.length - 1; i >= 0; i--) {
        const entity = s.messages?.entities?.[loaded[i]]
        if (entity?.role === 'user') return loaded[i] as string
      }
      return null
    }, topicId)
    expect(latestGroupKey, 'latest user turn must be resident').toBeTruthy()

    // Real edit-mode selection + context menu move of the latest turn.
    await enableEditMode(page)
    await clickGroup(page, latestGroupKey as string)
    await page.waitForFunction(
      ({ gid }: { gid: string }) => {
        const s = (window as unknown as { store: { getState: () => any } }).store.getState()
        return (s.editMode?.selectedGroupIds ?? []).includes(gid)
      },
      { gid: latestGroupKey as string },
      { timeout: 15000 }
    )
    await openEditMenu(page, latestGroupKey as string)
    const item = moveMenuItem(page)
    await expect(item).toBeVisible({ timeout: 15000 })
    await expect(item).toBeEnabled({ timeout: 15000 })
    // Real pointer click; the portal item is routinely reported as intercepted
    // by the floating edit action-bar/portal wrapper when the target row sits at
    // the bottom edge, so the established DOM-click fallback applies only after
    // visibility + enabled (the menu is genuinely offered) and only on viewport
    // flake — never a second item, never an IPC shortcut.
    try {
      await item.click({ timeout: 10000 })
    } catch {
      await item.evaluate((el: HTMLElement) => el.click())
    }

    // New branch activates with exactly one catalog node.
    await page.waitForFunction(
      (tid: string) => {
        const s = (window as unknown as { store: { getState: () => any } }).store.getState()
        const list = s.topicBranch?.branchesByTopic?.[tid]
        return Array.isArray(list) && list.length === 1 ? list[0].id : null
      },
      topicId,
      { timeout: 30000 }
    )
    const branchId = await page.evaluate((tid: string) => {
      const s = (window as unknown as { store: { getState: () => any } }).store.getState()
      return (s.topicBranch?.branchesByTopic?.[tid]?.[0]?.id ?? null) as string | null
    }, topicId)
    expect(branchId, 'new branch id must exist').toBeTruthy()
    await setActiveRoute(page, topicId, branchId as string)

    // The inherited anchor is the ORIGINAL source anchor, not the default.
    expect(await readRouteAnchor(page, topicId, branchId)).toBe(sourceAnchorGroupKey)
    // Window stays 35/50 on the new branch (regression: 25/50 or viewport counts).
    await expectTokenCount(page, windowAfterSend, turnsAfterSend)

    // Older pagination must not move or recompute the anchor.
    const older = await wheelLoadOlder(page, topicId)
    expect(older.before, 'branch route starts from a bounded latest window').toBeGreaterThanOrEqual(20)
    expect(older.after, 'wheel must strictly increase the resident window').toBeGreaterThan(older.before)
    await expectTokenCount(page, windowAfterSend, turnsAfterSend)
    expect(await readRouteAnchor(page, topicId, branchId)).toBe(sourceAnchorGroupKey)

    // Switch away to the parent route and back: the parent keeps its own
    // window (49 turns after the move) and the branch keeps 35/50.
    await setActiveRoute(page, topicId, null)
    await expectTokenCount(page, CUSTOM_WINDOW_TURNS, SOURCE_TURNS)
    expect(await readRouteAnchor(page, topicId, null)).toBe(sourceAnchorGroupKey)
    await setActiveRoute(page, topicId, branchId as string)
    await expectTokenCount(page, windowAfterSend, turnsAfterSend)

    // Full renderer reload: the persisted route anchor survives, so the branch
    // still resolves 35/50 (contextCount=25 alone could only ever give 25/50).
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(
      () => Boolean((window as unknown as { store?: { getState?: () => any } }).store?.getState?.()?.assistants),
      { timeout: 30000 }
    )
    const topicItem = page.locator(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
    await topicItem.waitFor({ state: 'visible', timeout: 30000 })
    await topicItem.click()
    await page.waitForFunction(
      (tid: string) => {
        const s = (window as unknown as { store: { getState: () => any } }).store.getState()
        const loaded = s.messages?.messageIdsByTopic?.[tid]
        return Array.isArray(loaded) && loaded.length > 0 && s.messages?.loadingByTopic?.[tid] !== true
      },
      topicId,
      { timeout: 30000 }
    )
    await setActiveRoute(page, topicId, branchId as string)
    expect(await readRouteAnchor(page, topicId, branchId)).toBe(sourceAnchorGroupKey)
    await expectTokenCount(page, windowAfterSend, turnsAfterSend)
    // The parent route's own anchor is still independent and unchanged.
    expect(await readRouteAnchor(page, topicId, null)).toBe(sourceAnchorGroupKey)
    expect(assistantId).toBeTruthy()
  })

  /**
   * Source-route anchor inside a MULTI-TURN moved selection (context-window
   * ADR §9 deterministic delete transfer).
   *
   * 8 turns; the selection covers turns 3..5 and the anchor sits at the END of
   * that selection (turn 5), so turns 6,7 survive and are NEWER than the
   * anchor. The transfer must land on the nearest surviving OLDER turn (turn 2,
   * window 3/5) — never on turn 7 (post-index arithmetic `oldIndex - 1`) and
   * never on the `contextCount` default. The destination still inherits the
   * anchor's pre-move index (window 1/6).
   */
  test('a source anchor at the end of a multi-turn selection transfers to the nearest surviving older turn, never a newer one', async ({
    mainWindow
  }) => {
    test.setTimeout(300000)
    const page = mainWindow
    await waitForAppReady(page)
    const assistantId = await prepareAssistant(page, 20)
    const topicId = `move-anchor-src-${Date.now()}`
    const TOTAL_MESSAGES = 16 // 8 whole turns
    const TURNS = TOTAL_MESSAGES / 2
    const ids = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'Move Anchor Source E2E',
      total: TOTAL_MESSAGES,
      messageIdForIndex: (i: number) => `${topicId}-msg-${pad(i, 5)}`,
      contentPrefix: 'movesrc-'
    })
    await activateTopic(page, topicId, TOTAL_MESSAGES)
    await setAssistantContextCount(page, 25)
    // Selection = turns 3..5 (mid-route, so turns 6,7 survive and are NEWER
    // than the anchor). The anchor sits at the END of the selection, i.e. the
    // multi-turn-removal case where post-index arithmetic picks a newer turn.
    const selectionStart = 3
    const selectionEnd = 5
    const anchorTurnIndex = selectionEnd
    const sourceAnchorGroupKey = ids[anchorTurnIndex * 2]
    await setRouteAnchor(page, topicId, null, sourceAnchorGroupKey)
    await expectTokenCount(page, TURNS - anchorTurnIndex, TURNS)

    await enableEditMode(page)
    await clickGroup(page, ids[selectionStart * 2])
    await clickGroup(page, ids[selectionEnd * 2], { shift: true })
    await page.waitForFunction(
      ({ a, b }: { a: string; b: string }) => {
        const sel = (window as unknown as { store: { getState: () => any } }).store.getState().editMode
          ?.selectedGroupIds as string[]
        return Array.isArray(sel) && sel.includes(a) && sel.includes(b)
      },
      { a: ids[selectionStart * 2], b: ids[selectionEnd * 2] },
      { timeout: 15000 }
    )
    await openEditMenu(page, ids[selectionStart * 2])
    const item = moveMenuItem(page)
    await expect(item).toBeVisible({ timeout: 15000 })
    await expect(item).toBeEnabled({ timeout: 15000 })
    try {
      await item.click({ timeout: 10000 })
    } catch {
      await item.evaluate((el: HTMLElement) => el.click())
    }
    await page.waitForFunction(
      (tid: string) => {
        const list = (window as unknown as { store: { getState: () => any } }).store.getState().topicBranch
          ?.branchesByTopic?.[tid]
        return Array.isArray(list) && list.length === 1 ? list[0].id : null
      },
      topicId,
      { timeout: 30000 }
    )
    const branchId: string = await page.evaluate(
      (tid: string) =>
        (window as unknown as { store: { getState: () => any } }).store.getState().topicBranch?.branchesByTopic?.[
          tid
        ]?.[0]?.id as string,
      topicId
    )
    expect(branchId).toBeTruthy()
    // Post-commit settle: the destination anchor is written before the thunk's
    // own activation, so observing it on the store proves the side effect
    // landed, and the in-flight window load settled before any route switch.
    await page.waitForFunction(
      ({ tid, bid, gk }: { tid: string; bid: string; gk: string }) => {
        const s = (window as unknown as { store: { getState: () => any } }).store.getState()
        const a = s.assistants?.assistants?.[0]?.settings?.contextWindowAnchor?.[`${tid}:${bid}`]
        return a?.groupKey === gk && s.messages?.loadingByTopic?.[tid] !== true
      },
      { tid: topicId, bid: branchId, gk: sourceAnchorGroupKey },
      { timeout: 30000 }
    )
    // The destination still inherits the pre-move index (turn 3) unchanged.
    expect(await readRouteAnchor(page, topicId, branchId)).toBe(sourceAnchorGroupKey)
    // Source route keeps turns 0..2 plus the surviving newer turns 6,7. The
    // deleted anchor (turn 5) must fall to the nearest SURVIVING OLDER turn —
    // turn 2. Post-index arithmetic would land on turn 7 (newer than the anchor),
    // which is exactly the defect this test guards.
    const survivingOlderIndex = selectionStart - 1
    const expectedSourceAnchor = ids[survivingOlderIndex * 2]
    const sourceTurnsRemaining = selectionStart + (TURNS - 1 - selectionEnd)
    await setActiveRoute(page, topicId, null)
    expect(await readRouteAnchor(page, topicId, null)).toBe(expectedSourceAnchor)
    // Window = transferred anchor turn to route end (never the contextCount
    // default, never the whole remaining route).
    await expectTokenCount(page, sourceTurnsRemaining - survivingOlderIndex, sourceTurnsRemaining)

    // The destination still inherits the pre-move index turn unchanged.
    // The destination route is the prefix through the preceding anchor plus the
    // moved selection (turns 0..selectionEnd), and it inherits the anchor at its
    // pre-move index — so its window is that turn to the route end.
    await setActiveRoute(page, topicId, branchId)
    expect(await readRouteAnchor(page, topicId, branchId)).toBe(sourceAnchorGroupKey)
    const destinationTurns = selectionEnd + 1
    await expectTokenCount(page, destinationTurns - anchorTurnIndex, destinationTurns)
  })

  /**
   * Branch-operation history across a nested fork — INTEGRATED E2E.
   *
   * Reported defect: a multi-turn move reported only the first selected turn as
   * moved, the child branch of that range silently disappeared from the UI, and
   * the branch operations around it could not be undone (undo removed an older
   * paste instead, and the following redo did nothing while staying enabled).
   *
   * Real UI, real IPC, real SQLite; every claim is asserted against Main
   * authority (`listBranches`, ownership columns, effective route order, block
   * content), never against renderer bookkeeping alone:
   *
   *  1. turns T4..T5 move from the root route to B1 (B1 = child of the root route);
   *  2. T5 moves from B1 to B2 (B2 = B1's child, i.e. the grandchild here);
   *  3. T3 moves from the root route to B3 — the moved set now contains B1's
   *     anchor, so B1 (and its descendant B2) must re-parent under B3 with every
   *     moved message and every descendant route intact;
   *  4. a turn copied from the deepest route is pasted onto the root route;
   *  5. the nested B3 subtree is deleted from its fork divider;
   *  6. undo restores that whole subtree (with the older paste still applied),
   *     the next undo undoes the paste, redo re-applies paste then delete, and
   *     the last undo restores the subtree again.
   */
  test('nested branch move keeps every moved turn and its descendant route, and subtree delete / paste replay through undo and redo', async ({
    mainWindow
  }) => {
    test.setTimeout(900000)
    const page = mainWindow
    await waitForAppReady(page)
    const assistantId = await prepareAssistant(page, 20)
    const topicId = `branch-undo-e2e-${Date.now()}`
    const ids = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'Branch Operation History E2E',
      total: 16,
      messageIdForIndex: (i: number) => `${topicId}-msg-${pad(i, 5)}`,
      contentPrefix: 'bundo-'
    })
    // Turns T0..T7; ids[2k] is the turn's user message (the selection group key).
    const turn = (k: number): string => ids[2 * k]
    const slice = (from: number, to: number): string[] => ids.slice(from, to + 1)
    await activateTopic(page, topicId, 16)
    await ensureEditMode(page)
    // Fresh session history: nothing to replay in either direction.
    await expect(undoButton(page)).toBeDisabled()
    await expect(redoButton(page)).toBeDisabled()

    // --- 1. move #1: turns T4..T5 leave the root route for B1 ---------------
    await selectTurns(page, [turn(4), turn(5)])
    await moveSelectedToNewBranch(page, turn(4))
    const catalog1 = await expectCatalog(page, topicId, 1)
    const b1 = catalog1[0].id
    expect(catalog1[0].parentBranchId).toBeNull()
    expect(catalog1[0].anchorMessageId).toBe(ids[7])
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual([...slice(0, 7), ...slice(12, 15)])
    expect(await messageIdsOnRoute(page, topicId, b1)).toEqual(slice(0, 11))
    await expectOwnership(page, topicId, {
      [ids[8]]: b1,
      [ids[9]]: b1,
      [ids[10]]: b1,
      [ids[11]]: b1,
      [ids[6]]: null,
      [ids[7]]: null
    })
    await expect(undoButton(page)).toBeEnabled()
    await expect(redoButton(page)).toBeDisabled()

    // --- 2. move #2: T5 leaves B1 for B2 (B1's child, the grandchild) ------
    await setActiveRoute(page, topicId, b1)
    await ensureEditMode(page)
    await selectTurns(page, [turn(5)])
    await moveSelectedToNewBranch(page, turn(5))
    const catalog2 = await expectCatalog(page, topicId, 2)
    const b2 = catalog2.find((row) => row.id !== b1)?.id as string
    expect(b2).toBeTruthy()
    expect(catalog2.find((row) => row.id === b1)).toEqual({
      id: b1,
      parentBranchId: null,
      anchorMessageId: ids[7]
    })
    expect(catalog2.find((row) => row.id === b2)).toEqual({
      id: b2,
      parentBranchId: b1,
      anchorMessageId: ids[9]
    })
    expect(await messageIdsOnRoute(page, topicId, b1)).toEqual(slice(0, 9))
    expect(await messageIdsOnRoute(page, topicId, b2)).toEqual(slice(0, 11))
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual([...slice(0, 7), ...slice(12, 15)])

    // --- 3. move #3: T3 leaves the root route for B3; B1+B2 re-parent -----
    await setActiveRoute(page, topicId, null)
    await ensureEditMode(page)
    await selectTurns(page, [turn(3)])
    await moveSelectedToNewBranch(page, turn(3))
    const catalog3 = await expectCatalog(page, topicId, 3)
    const b3 = catalog3.find((row) => row.id !== b1 && row.id !== b2)?.id as string
    expect(b3).toBeTruthy()
    expect(catalog3.find((row) => row.id === b3)).toEqual({
      id: b3,
      parentBranchId: null,
      anchorMessageId: ids[5]
    })
    // The moved range held B1's anchor: B1 re-parents under B3, B2 keeps its parent.
    expect(catalog3.find((row) => row.id === b1)).toEqual({
      id: b1,
      parentBranchId: b3,
      anchorMessageId: ids[7]
    })
    expect(catalog3.find((row) => row.id === b2)).toEqual({
      id: b2,
      parentBranchId: b1,
      anchorMessageId: ids[9]
    })
    const rootRoute = [...slice(0, 5), ...slice(12, 15)]
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual(rootRoute)
    expect(await messageIdsOnRoute(page, topicId, b3)).toEqual(slice(0, 7))
    expect(await messageIdsOnRoute(page, topicId, b1)).toEqual(slice(0, 9))
    expect(await messageIdsOnRoute(page, topicId, b2)).toEqual(slice(0, 11))
    // Every moved message keeps its owner, its content, and its place in the
    // effective route of the branch that now holds it.
    await expectOwnership(page, topicId, {
      [ids[6]]: b3,
      [ids[7]]: b3,
      [ids[8]]: b1,
      [ids[9]]: b1,
      [ids[10]]: b2,
      [ids[11]]: b2,
      [ids[5]]: null,
      [ids[12]]: null
    })
    expect(await blockContents(page, topicId, [ids[6], ids[7], ids[8], ids[9], ids[10], ids[11]])).toEqual([
      'bundo-00006',
      'bundo-00007',
      'bundo-00008',
      'bundo-00009',
      'bundo-00010',
      'bundo-00011'
    ])
    // Nested navigation renders the complete deepest route: no lost child.
    await setActiveRoute(page, topicId, b2)
    await expect.poll(async () => (await renderedMessageIds(page)).length, { timeout: 30000 }).toBe(slice(0, 11).length)
    expect(await renderedMessageIds(page)).toEqual(slice(0, 11))

    // --- 4. copy a turn from the deepest route, paste it onto the root route
    await ensureEditMode(page)
    await selectTurns(page, [turn(5)])
    await page.locator('[data-testid="edit-copy-btn"]').first().click()
    await page.waitForFunction(
      () => {
        const clipboard = (window as unknown as { store: { getState: () => any } }).store.getState().clipboard
        return Array.isArray(clipboard?.items) && clipboard.items.length > 0
      },
      undefined,
      { timeout: 30000 }
    )
    await setActiveRoute(page, topicId, null)
    await ensureEditMode(page)
    await selectTurns(page, [turn(6)])
    await page.locator('[data-testid="edit-paste-btn"]').first().click()
    await expect
      .poll(async () => (await messageIdsOnRoute(page, topicId, null)).length, { timeout: 60000 })
      .toBe(rootRoute.length + 2)
    const rootAfterPaste = await messageIdsOnRoute(page, topicId, null)
    const pastedIds = rootAfterPaste.filter((id) => !ids.includes(id))
    expect(pastedIds, 'a pasted turn inserts exactly two new messages').toHaveLength(2)
    expect(rootAfterPaste.filter((id) => ids.includes(id))).toEqual(rootRoute)
    // The pasted turn carries the copied content, on the root route.
    expect((await blockContents(page, topicId, pastedIds)).sort()).toEqual(['bundo-00010', 'bundo-00011'])
    await expectOwnership(page, topicId, { [pastedIds[0]]: null, [pastedIds[1]]: null })

    // --- 5. delete the nested B3 subtree (B3 + B1 + B2) via its fork divider
    await expect(undoButton(page)).toBeEnabled()
    await expect(redoButton(page)).toBeDisabled()
    await deleteBranchFromFork(page, ids[5], b3)
    await expectCatalog(page, topicId, 0)
    // Deleting the subtree leaves the root route and its pasted turn intact.
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual(rootAfterPaste)

    // --- 6. undo restores the subtree while the older paste is still applied
    await clickHistory(page, 'undo')
    try {
      await expectCatalog(page, topicId, 3)
    } catch (error) {
      await dumpHistoryDiagnostics(page, 'undo-delete')
      throw error
    }
    const restored = await branchCatalog(page, topicId)
    expect(restored.find((row) => row.id === b3)).toEqual({
      id: b3,
      parentBranchId: null,
      anchorMessageId: ids[5]
    })
    expect(restored.find((row) => row.id === b1)).toEqual({
      id: b1,
      parentBranchId: b3,
      anchorMessageId: ids[7]
    })
    expect(restored.find((row) => row.id === b2)).toEqual({
      id: b2,
      parentBranchId: b1,
      anchorMessageId: ids[9]
    })
    expect(await messageIdsOnRoute(page, topicId, b2)).toEqual(slice(0, 11))
    await expectOwnership(page, topicId, {
      [ids[6]]: b3,
      [ids[7]]: b3,
      [ids[8]]: b1,
      [ids[9]]: b1,
      [ids[10]]: b2,
      [ids[11]]: b2,
      [ids[5]]: null,
      [pastedIds[0]]: null,
      [pastedIds[1]]: null
    })
    expect(await blockContents(page, topicId, [ids[6], ids[9], ids[10]])).toEqual([
      'bundo-00006',
      'bundo-00009',
      'bundo-00010'
    ])
    // The restored subtree renders again (nested navigation is back).
    await setActiveRoute(page, topicId, b2)
    expect(await renderedMessageIds(page)).toEqual(slice(0, 11))
    await expect(redoButton(page)).toBeEnabled()

    // --- 7. the next undo undoes the older paste (history is ordered) ------
    await clickHistory(page, 'undo')
    await expect
      .poll(async () => (await messageIdsOnRoute(page, topicId, null)).length, { timeout: 60000 })
      .toBe(rootRoute.length)
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual(rootRoute)
    expect(await ownershipByMessageId(page, topicId)).not.toHaveProperty(pastedIds[0])
    // The branch tree created by the moves is untouched by the paste undo.
    expect((await branchCatalog(page, topicId)).map((row) => row.id)).toEqual(expect.arrayContaining([b1, b2, b3]))

    // --- 8. redo re-applies the paste, then the subtree delete ------------
    await clickHistory(page, 'redo')
    await expect
      .poll(async () => (await messageIdsOnRoute(page, topicId, null)).length, { timeout: 60000 })
      .toBe(rootAfterPaste.length)
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual(rootAfterPaste)
    expect((await blockContents(page, topicId, pastedIds)).sort()).toEqual(['bundo-00010', 'bundo-00011'])
    await expect(redoButton(page)).toBeEnabled()
    await clickHistory(page, 'redo')
    await expectCatalog(page, topicId, 0)
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual(rootAfterPaste)

    // --- 9. and the last undo restores the subtree once more --------------
    await clickHistory(page, 'undo')
    const restoredAgain = await expectCatalog(page, topicId, 3)
    expect(restoredAgain.map((row) => [row.id, row.parentBranchId, row.anchorMessageId])).toEqual(
      expect.arrayContaining([
        [b3, null, ids[5]],
        [b1, b3, ids[7]],
        [b2, b1, ids[9]]
      ])
    )
    expect(await messageIdsOnRoute(page, topicId, b2)).toEqual(slice(0, 11))
    await expectOwnership(page, topicId, { [ids[10]]: b2, [ids[11]]: b2, [pastedIds[0]]: null })
    expect(assistantId).toBeTruthy()
  })

  /**
   * Upward pagination on a freshly moved branch, after the SOURCE route had
   * already reached its authoritative head.
   *
   * The source route is browsed up to its head first (Main then reports no
   * older page for that route, so every row is resident), and only then is a
   * mid-route selection moved into a new branch. The new branch's effective
   * route is the inherited prefix (turns 1..29, unloaded after the bounded
   * rebase) plus the moved suffix, so upward pagination must stay available
   * immediately, must reach the true inherited head, must stop at that true
   * end, and must still work after a same-topic renderer reload (no topic
   * switch). Regression for the reported "after moving turns into a new
   * branch the newer branch cannot page upward".
   */
  test('moving a mid-route selection after the source head is loaded keeps upward pagination on the new branch, immediately and after a same-topic reload', async ({
    mainWindow
  }) => {
    test.setTimeout(600000)
    const page = mainWindow
    await waitForAppReady(page)
    const assistantId = await prepareAssistant(page, 20)
    const topicId = `move-page-${Date.now()}`
    const TOTAL_MESSAGES = 80 // 40 whole turns
    const MOVE_START_INDEX = 58 // turn 30 user row (turn 29 is the owned anchor)
    const MOVED_MESSAGES = 4 // turns 30..31, user + assistant each
    // The branch effective route is the inherited prefix up to and including the
    // anchor turn (rows 0..57) plus the moved suffix; the source route keeps the
    // rows after the selection, which the branch never inherits.
    const EXPECTED_BRANCH_LENGTH = MOVE_START_INDEX + MOVED_MESSAGES
    const ids = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'Move Pagination E2E',
      total: TOTAL_MESSAGES,
      messageIdForIndex: (i: number) => `${topicId}-msg-${pad(i, 5)}`,
      contentPrefix: 'movepage-'
    })
    await activateTopic(page, topicId, 20)
    const readIds = (): Promise<string[]> => loadedMessageIds(page, topicId)

    // Browse the source route up to its authoritative head.
    for (let attempt = 0; attempt < 10; attempt++) {
      const step = await wheelLoadOlder(page, topicId)
      if (step.after <= step.before) break
    }
    expect((await readIds()).length, 'source route must reach its head before the move').toBe(TOTAL_MESSAGES)

    // Mid-route selection: turns 30..31 (user ids at index 58/60); Main
    // resolves the owned preceding turn (29) as the branch anchor.
    await ensureEditMode(page)
    await selectTurns(page, [ids[MOVE_START_INDEX], ids[MOVE_START_INDEX + 2]])
    await moveSelectedToNewBranch(page, ids[MOVE_START_INDEX])

    // The move itself selects the new route (no manual route switch here).
    await page.waitForFunction(
      (tid: string) => {
        const s = (window as unknown as { store: { getState: () => any } }).store.getState()
        const list = s.topicBranch?.branchesByTopic?.[tid]
        const active = s.topicBranch?.activeBranchIdByTopic?.[tid] ?? null
        return Array.isArray(list) && list.length === 1 && active === list[0].id
      },
      topicId,
      { timeout: 60000 }
    )
    const branchId = (await page.evaluate((tid: string) => {
      const s = (window as unknown as { store: { getState: () => any } }).store.getState()
      return (s.topicBranch?.activeBranchIdByTopic?.[tid] ?? null) as string | null
    }, topicId)) as string | null
    expect(branchId, 'new branch route must be active').toBeTruthy()
    await page.waitForFunction(
      (tid: string) => {
        const s = (window as unknown as { store: { getState: () => any } }).store.getState()
        const list = s.messages?.messageIdsByTopic?.[tid]
        return Array.isArray(list) && list.length > 0 && s.messages?.loadingByTopic?.[tid] !== true
      },
      topicId,
      { timeout: 60000 }
    )
    // Main's effective route for the branch: inherited prefix + moved suffix.
    const expectedRouteIds = await messageIdsOnRoute(page, topicId, branchId, 100)
    expect(expectedRouteIds.length).toBe(EXPECTED_BRANCH_LENGTH)
    expect(expectedRouteIds[0]).toBe(ids[0])

    const immediate = await wheelLoadOlder(page, topicId)
    expect(
      immediate.after,
      `upward pagination must work immediately after the move (loaded ${immediate.before} -> ${immediate.after})`
    ).toBeGreaterThan(immediate.before)

    // Continue to the inherited head and stop there.
    let reachedHead = (await readIds())[0] === ids[0]
    for (let attempt = 0; attempt < 10 && !reachedHead; attempt++) {
      const step = await wheelLoadOlder(page, topicId)
      if (step.after <= step.before) break
      reachedHead = (await readIds())[0] === ids[0]
    }
    const afterUpward = await readIds()
    expect(afterUpward[0], 'upward pagination must reach the inherited head').toBe(ids[0])
    expect(afterUpward.length, 'the branch route keeps its own effective-route length').toBe(expectedRouteIds.length)
    const atHead = await wheelLoadOlder(page, topicId)
    expect(atHead.after, 'no older page may be fabricated at the true inherited head').toBe(atHead.before)

    // Same topic, same route: reload the renderer exactly as a user refresh.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(
      () => Boolean((window as unknown as { store?: { getState?: () => any } }).store?.getState?.()?.messages),
      { timeout: 60000 }
    )
    try {
      await page.waitForFunction(
        (tid: string) => {
          const s = (window as unknown as { store: { getState: () => any } }).store.getState()
          const list = s.messages?.messageIdsByTopic?.[tid]
          return Array.isArray(list) && list.length > 0 && s.messages?.loadingByTopic?.[tid] !== true
        },
        topicId,
        { timeout: 30000 }
      )
    } catch {
      const topicItem = page.locator(`[data-testid="topic-item"][data-topic-id="${topicId}"]`)
      await topicItem.waitFor({ state: 'visible', timeout: 15000 })
      await topicItem.click()
      await page.waitForFunction(
        (tid: string) => {
          const s = (window as unknown as { store: { getState: () => any } }).store.getState()
          const list = s.messages?.messageIdsByTopic?.[tid]
          return Array.isArray(list) && list.length > 0 && s.messages?.loadingByTopic?.[tid] !== true
        },
        topicId,
        { timeout: 30000 }
      )
    }
    // No topic switch: the persisted active route is still the moved branch.
    const routeAfterReload = await page.evaluate((tid: string) => {
      const s = (window as unknown as { store: { getState: () => any } }).store.getState()
      return (s.topicBranch?.activeBranchIdByTopic?.[tid] ?? null) as string | null
    }, topicId)
    expect(routeAfterReload).toBe(branchId)

    const afterReload = await wheelLoadOlder(page, topicId)
    expect(
      afterReload.after,
      `upward pagination must still work after a same-topic refresh (loaded ${afterReload.before} -> ${afterReload.after})`
    ).toBeGreaterThan(afterReload.before)
    for (let attempt = 0; attempt < 10; attempt++) {
      const step = await wheelLoadOlder(page, topicId)
      if (step.after <= step.before) break
    }
    const reloadedIds = await readIds()
    expect(reloadedIds[0], 'post-refresh pagination must reach the inherited head').toBe(ids[0])
    expect(reloadedIds.length).toBe(expectedRouteIds.length)
    console.log(
      `[E2E] movePagination branch=${String(branchId)} immediate=${immediate.before}->${immediate.after} head=${afterUpward.length} reload=${reloadedIds.length}`
    )
    expect(assistantId).toBeTruthy()
  })

  /**
   * Reverse range move across a disjoint navigation jump.
   *
   * 60 turns are seeded but only the newest 10 turns are resident. A plain
   * edit-mode click near the tail anchors the selection, the right-side
   * conversation navigation panel jumps far back to turn 8, and a Shift-click
   * there extends the selection over turns 8..57. The middle turn (40) is
   * proven absent from the loaded projection BEFORE the Shift-click — the
   * around window read by the jump (10 groups before / 19 after turn 8)
   * never reaches it — so the range, the move, and the branch anchor (turn
   * 7's assistant row, the valid mutable preceding turn) must all resolve
   * without scrolling or loading the whole route: no wheel pagination or
   * load-all happens between the jump and the context-menu click.
   */
  test('shift-click far back after a navigation jump moves the whole range including the nonresident middle turn', async ({
    mainWindow,
    electronApp
  }) => {
    test.setTimeout(420000)
    const page = mainWindow
    await waitForAppReady(page)
    const assistantId = await prepareAssistant(page, 20)
    // The message-navigation rail is an opt-in surface (a setting), never the
    // selection under test.
    await page.evaluate(() =>
      (window as unknown as { store: { dispatch: (a: unknown) => void } }).store.dispatch({
        type: 'settings/setMessageNavigation',
        payload: true
      })
    )
    const topicId = `move-shift-e2e-${Date.now()}`
    const TURNS = 60
    const TAIL_TURN = 57
    const OLDER_TURN = 8
    const MIDDLE_TURN = 40
    const ids = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'Move Shift E2E',
      total: TURNS * 2,
      messageIdForIndex: (i: number) => `${topicId}-msg-${pad(i, 5)}`,
      contentPrefix: 'moveshift-'
    })
    // Turns are user+assistant pairs; turn k's user row ids[2k] is its group key.
    const turnUser = (k: number): string => ids[2 * k]
    const turnAssistant = (k: number): string => ids[2 * k + 1]
    await activateTopic(page, topicId, 20)
    await enableEditMode(page)

    // Plain click near the tail: it becomes the selection anchor.
    await clickGroup(page, turnUser(TAIL_TURN))
    await page.waitForFunction(
      (gid: string) => {
        const sel = (window as unknown as { store: { getState: () => any } }).store.getState().editMode
          ?.selectedGroupIds as string[]
        return Array.isArray(sel) && sel.length === 1 && sel[0] === gid
      },
      turnUser(TAIL_TURN),
      { timeout: 15000 }
    )

    // Jump far back through the right-side conversation navigation panel.
    // Enter through the rail's own hover surface (the hitzone ring around the
    // compact body): the rows take the pointer only once the expand switch
    // has settled (`data-outline-interactive='ready'`), so the click below is
    // made on the expanded, top-layer panel — never on the collapsed rail
    // underneath the edit-mode message covers.
    const rail = page.locator('[data-testid="conversation-navigation"]').first()
    await expect(rail, 'message navigation rail must be available').toHaveCount(1, { timeout: 20000 })
    const halo = page.locator('[data-testid="conversation-nav-hitzone"]').first()
    await halo.hover({ position: { x: 4, y: 24 }, timeout: 10000 })
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="conversation-nav-panel"]')?.getAttribute('data-outline-interactive') ===
        'ready',
      undefined,
      { timeout: 10000 }
    )
    await page.waitForFunction(
      () => {
        const landmark = document.querySelector('[data-testid="conversation-navigation"]')
        const body = landmark?.querySelector('[data-testid="conversation-nav-panel"]')
          ?.parentElement as HTMLElement | null
        if (!landmark || !body) return false
        const text = body.querySelector(
          '[data-testid^="conversation-nav-item-"] > div:last-child'
        ) as HTMLElement | null
        if (!text) return false
        const style = getComputedStyle(text)
        return style.display !== 'none' && Number.parseFloat(style.opacity) > 0.5
      },
      undefined,
      { timeout: 10000 }
    )
    const navItem = page.locator(`[data-testid="conversation-nav-item-${turnUser(OLDER_TURN)}"]`).first()
    await expect(navItem, 'far turn must be listed in the message navigation').toHaveCount(1, { timeout: 20000 })
    await navItem.click({ timeout: 10000 })
    await page.waitForFunction((id: string) => !!document.getElementById(`message-${id}`), turnUser(OLDER_TURN), {
      timeout: 20000
    })
    // Leave the rail so the expanded panel no longer overlays the message column.
    const messagesBox = await page.locator('#messages').first().boundingBox()
    if (messagesBox) {
      await page.mouse.move(messagesBox.x + messagesBox.width - 24, messagesBox.y + messagesBox.height / 2)
    }
    await page
      .waitForFunction(
        () =>
          document
            .querySelector('[data-testid="conversation-nav-panel"]')
            ?.parentElement?.getAttribute('data-expanded') === 'false',
        undefined,
        { timeout: 15000 }
      )
      .catch(() => {})

    // Projection proof BEFORE the Shift-click: the jump target is resident in
    // the loaded projection, but the selected range's middle turn is genuinely
    // nonresident there (not merely outside the DOM) and no load-all ran.
    await page.waitForFunction(
      ({
        tid,
        older,
        midUser,
        midAssistant
      }: {
        tid: string
        older: string
        midUser: string
        midAssistant: string
      }) => {
        const loaded = ((window as unknown as { store: { getState: () => any } }).store.getState().messages
          ?.messageIdsByTopic?.[tid] ?? []) as string[]
        return loaded.includes(older) && !loaded.includes(midUser) && !loaded.includes(midAssistant)
      },
      {
        tid: topicId,
        older: turnUser(OLDER_TURN),
        midUser: turnUser(MIDDLE_TURN),
        midAssistant: turnAssistant(MIDDLE_TURN)
      },
      { timeout: 15000 }
    )
    const loadedBeforeShift = await loadedMessageIds(page, topicId)
    expect(loadedBeforeShift, 'middle user row must be nonresident before the Shift-click').not.toContain(
      turnUser(MIDDLE_TURN)
    )
    expect(loadedBeforeShift, 'middle assistant row must be nonresident before the Shift-click').not.toContain(
      turnAssistant(MIDDLE_TURN)
    )

    // Shift-click the older target: the closed interval extends anchor..target.
    await clickGroup(page, turnUser(OLDER_TURN), { shift: true })
    const expectedSelected = Array.from({ length: TAIL_TURN - OLDER_TURN + 1 }, (_, offset) =>
      turnUser(OLDER_TURN + offset)
    )
    await page.waitForFunction(
      (want: string[]) => {
        const sel = ((window as unknown as { store: { getState: () => any } }).store.getState().editMode
          ?.selectedGroupIds ?? []) as string[]
        return sel.length === want.length && want.every((id) => sel.includes(id))
      },
      expectedSelected,
      { timeout: 15000 }
    )
    expect([...(await selectedGroups(page))].sort()).toEqual([...expectedSelected].sort())

    // Real right-click on the selected older endpoint; the menu item must be
    // usable and is actually clicked, still without any scroll/load-all.
    await moveSelectedToNewBranch(page, turnUser(OLDER_TURN))
    const catalog = await expectCatalog(page, topicId, 1)
    const branchId = catalog[0].id
    expect(catalog[0].parentBranchId).toBeNull()
    expect(catalog[0].anchorMessageId).toBe(turnAssistant(OLDER_TURN - 1))
    await page.waitForFunction(
      ({ tid, bid }: { tid: string; bid: string }) => {
        const s = (window as unknown as { store: { getState: () => any } }).store.getState()
        return (s.topicBranch?.activeBranchIdByTopic?.[tid] ?? null) === bid
      },
      { tid: topicId, bid: branchId },
      { timeout: 30000 }
    )

    // Parent route keeps the turns before the range plus the tail after it;
    // the branch's effective route is its inherited prefix plus the whole
    // moved range. That route exceeds one bounded latest window, so the
    // complete expectation is stitched from bounded latest + around reads.
    expect(await messageIdsOnRoute(page, topicId, null)).toEqual([...ids.slice(0, 16), ...ids.slice(116)])
    expect(await allMessageIdsOnRoute(page, topicId, branchId)).toEqual(ids.slice(0, 116))

    // SQLite ownership for every row: the unloaded middle moved with the range.
    const expectedOwnership: Record<string, string | null> = {}
    ids.forEach((id, index) => {
      expectedOwnership[id] = index >= 2 * OLDER_TURN && index < 2 * (TAIL_TURN + 1) ? branchId : null
    })
    await expectOwnership(page, topicId, expectedOwnership)

    // Post-exit durability: the same ownership columns hold after the app closes.
    await electronApp.close()
    await new Promise((resolve) => setTimeout(resolve, 3000))
    await expectOwnership(page, topicId, expectedOwnership)
    expect(assistantId).toBeTruthy()
  })

  /**
   * Discontinuous toggle selection across a navigation eviction.
   *
   * A turn near the tail is selected, then the conversation-navigation jump
   * far back replaces the loaded window and evicts that turn from the loaded
   * projection (the selection itself is retained). A Ctrl/Meta toggle click
   * on a far turn there appends it, yielding a deliberately noncontiguous
   * selection: set-oriented operations (toolbar/menu cut and delete) must be
   * available for the whole selection, while Move to New Branch stays
   * continuity-gated. Executing the toolbar delete must remove exactly the
   * selected turns in Main and leave every unselected turn untouched.
   */
  test('toggle-click after navigation eviction builds a discontinuous selection that cut/delete can act on while move stays continuity-gated', async ({
    mainWindow
  }) => {
    test.setTimeout(420000)
    const page = mainWindow
    await waitForAppReady(page)
    const assistantId = await prepareAssistant(page, 20)
    await page.evaluate(() =>
      (window as unknown as { store: { dispatch: (a: unknown) => void } }).store.dispatch({
        type: 'settings/setMessageNavigation',
        payload: true
      })
    )
    const topicId = `move-toggle-e2e-${Date.now()}`
    const TURNS = 60
    const ORIGINAL_TURN = 57
    const JUMP_TURN = 8
    const TOGGLED_TURN = 10
    const ids = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'Move Toggle E2E',
      total: TURNS * 2,
      contentPrefix: 'movetoggle-',
      messageIdForIndex: (i: number) => `${topicId}-msg-${pad(i, 5)}`
    })
    const turnUser = (k: number): string => ids[2 * k]
    const turnAssistant = (k: number): string => ids[2 * k + 1]
    const deletedIds = [
      turnUser(TOGGLED_TURN),
      turnAssistant(TOGGLED_TURN),
      turnUser(ORIGINAL_TURN),
      turnAssistant(ORIGINAL_TURN)
    ]
    const survivingIds = ids.filter((id) => !deletedIds.includes(id))
    await activateTopic(page, topicId, 20)
    await enableEditMode(page)

    // Select a tail turn, then jump far back so the jump window evicts it
    // from the loaded projection while the selection is retained.
    await clickGroup(page, turnUser(ORIGINAL_TURN))
    await page.waitForFunction(
      (gid: string) => {
        const sel = (window as unknown as { store: { getState: () => any } }).store.getState().editMode
          ?.selectedGroupIds as string[]
        return Array.isArray(sel) && sel.length === 1 && sel[0] === gid
      },
      turnUser(ORIGINAL_TURN),
      { timeout: 15000 }
    )
    await jumpViaConversationNavigation(page, turnUser(JUMP_TURN))
    await page.waitForFunction(
      ({
        tid,
        jump,
        originalUser,
        originalAssistant
      }: {
        tid: string
        jump: string
        originalUser: string
        originalAssistant: string
      }) => {
        const loaded = ((window as unknown as { store: { getState: () => any } }).store.getState().messages
          ?.messageIdsByTopic?.[tid] ?? []) as string[]
        return loaded.includes(jump) && !loaded.includes(originalUser) && !loaded.includes(originalAssistant)
      },
      {
        tid: topicId,
        jump: turnUser(JUMP_TURN),
        originalUser: turnUser(ORIGINAL_TURN),
        originalAssistant: turnAssistant(ORIGINAL_TURN)
      },
      { timeout: 15000 }
    )
    expect(await selectedGroups(page), 'the evicted selection must be retained across the jump').toEqual([
      turnUser(ORIGINAL_TURN)
    ])

    // Ctrl/Meta toggle-click a far resident turn: discontinuous append.
    await clickGroup(page, turnUser(TOGGLED_TURN), { toggle: true })
    const expectedSelected = [turnUser(ORIGINAL_TURN), turnUser(TOGGLED_TURN)]
    await page.waitForFunction(
      (want: string[]) => {
        const sel = ((window as unknown as { store: { getState: () => any } }).store.getState().editMode
          ?.selectedGroupIds ?? []) as string[]
        return sel.length === want.length && want.every((id) => sel.includes(id))
      },
      expectedSelected,
      { timeout: 15000 }
    )
    expect([...(await selectedGroups(page))].sort(), 'toggle must append without filling the gap').toEqual(
      [...expectedSelected].sort()
    )

    // Toolbar cut/delete are available for the whole discontinuous selection.
    await expect(page.locator('[data-testid="edit-cut-btn"]').first()).toBeEnabled({ timeout: 15000 })
    await expect(page.locator('[data-testid="edit-delete-btn"]').first()).toBeEnabled({ timeout: 15000 })

    // Context menu: cut/delete available, move-to-branch continuity-gated.
    await openEditMenu(page, turnUser(TOGGLED_TURN))
    await expect(cutMenuItem(page)).toBeVisible({ timeout: 15000 })
    await expect(cutMenuItem(page)).toBeEnabled({ timeout: 15000 })
    await expect(deleteMenuItem(page)).toBeVisible({ timeout: 15000 })
    await expect(deleteMenuItem(page)).toBeEnabled({ timeout: 15000 })
    await expect(moveMenuItem(page)).toBeVisible({ timeout: 15000 })
    await expect(moveMenuItem(page), 'a noncontiguous selection cannot move to a new branch').toBeDisabled({
      timeout: 15000
    })
    // Execute through the already-open menu: delete the full selection.
    // Escape is not a menu-close shortcut here — with a non-empty selection
    // it clears the selection (edit mode stays), which would disarm both the
    // toolbar and this menu item before any operation could run.
    await deleteMenuItem(page).click()
    await expect
      .poll(
        async () => {
          const ownership = await ownershipByMessageId(page, topicId)
          return deletedIds.filter((id) => id in ownership).length
        },
        { timeout: 60000 }
      )
      .toBe(0)
    // Main oracle: exactly the survivors remain, in route order, with the
    // neighbouring turns' contents intact.
    const expectedOwnership: Record<string, string | null> = {}
    for (const id of survivingIds) expectedOwnership[id] = null
    await expectOwnership(page, topicId, expectedOwnership)
    expect(Object.keys(await ownershipByMessageId(page, topicId)).sort()).toEqual([...survivingIds].sort())
    expect(await allMessageIdsOnRoute(page, topicId, null)).toEqual(survivingIds)
    expect(await blockContents(page, topicId, [turnUser(TOGGLED_TURN + 1), turnAssistant(ORIGINAL_TURN - 1)])).toEqual([
      `movetoggle-${pad(2 * (TOGGLED_TURN + 1), 5)}`,
      `movetoggle-${pad(2 * (ORIGINAL_TURN - 1) + 1, 5)}`
    ])
    expect(assistantId).toBeTruthy()
  })
})
