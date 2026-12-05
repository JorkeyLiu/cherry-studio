/**
 * Edit-mode scroll host — global edit mode viewport anchoring (INTEGRATED E2E, real UI).
 *
 * Single deterministic scenario (B from former S65 combined):
 * Global edit mode toggle: overflow topic scrolled to non-bottom; click real data-testid edit-mode-toggle
 * to enter edit mode; assert first visible / scrollTop preserved within tolerance, no bottom jump;
 * toggle out and assert preserved again. Edit-mode host stability is via stable outer EditModeProvider
 * with internal bridge and removal of MessagesContainer key — this E2E proves the user-visible contract.
 *
 * Selectors are locale-independent (data-testid). No thinking mock/spec touched.
 */
import { expect, test } from '../../fixtures/electron.fixture'

function pad(n: number, w: number): string {
  return String(n).padStart(w, '0')
}

// -----------------------------------------------------------------------------
// Shared helpers (only those required by B)
// -----------------------------------------------------------------------------
async function prepareDisplayCountAndAssistant(page: any, limit: number): Promise<string> {
  await page.evaluate((lim: number) => {
    const store = (window as any).store
    store.dispatch({ type: 'newMessages/setDisplayCount', payload: lim })
  }, limit)
  const ok = await page.evaluate((lim: number) => (window as any).store.getState().messages.displayCount, limit)
  expect(ok).toBe(limit)
  const liveAssistantId = await page.evaluate(
    () => (window as any).store.getState().assistants?.assistants?.[0]?.id ?? null
  )
  expect(liveAssistantId, 'live assistant id must exist').toBeTruthy()
  return liveAssistantId as string
}

async function activateTopicAndWaitForBootstrap(page: any, topicId: string, atLeast: number): Promise<void> {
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
  await page.waitForFunction(
    (atLeast: number) => document.querySelectorAll('#messages [data-message-id]').length >= atLeast,
    atLeast,
    { timeout: 30000 }
  )
}

async function getContainerScrollTop(page: any): Promise<number> {
  return page.evaluate(() => {
    const el = document.getElementById('messages')
    return el ? el.scrollTop : 0
  })
}

async function getDistBottom(page: any): Promise<number> {
  return page.evaluate(() => {
    const el = document.getElementById('messages')
    return el ? el.scrollHeight - el.clientHeight - el.scrollTop : 0
  })
}

async function getFirstVisibleMessageId(page: any): Promise<string | null> {
  return page.evaluate(() => {
    const container = document.getElementById('messages')
    if (!container) return null
    const cRect = container.getBoundingClientRect()
    const els = Array.from(container.querySelectorAll('[id^="message-"]:not([id^="message-group-"])')) as HTMLElement[]
    const isVisible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el)
      if (style.display === 'none') return false
      const rect = el.getBoundingClientRect()
      if (rect.height === 0) return false
      const visibleHeight = Math.min(rect.bottom, cRect.bottom) - Math.max(rect.top, cRect.top)
      return visibleHeight > 0
    }
    let closest: string | null = null
    let minDist = Infinity
    for (const el of els) {
      if (!isVisible(el)) continue
      const rect = el.getBoundingClientRect()
      const dist = Math.abs(rect.top - cRect.top)
      if (dist < minDist) {
        minDist = dist
        closest = el.id.replace('message-', '')
      }
    }
    return closest
  })
}

function scrollableFiller(label: string): string {
  return `${label} ${'deterministic scrollable content '.repeat(80)}`
}

async function ensureOverflow(page: any, topicId: string): Promise<void> {
  await page.waitForFunction(
    ({ topicId }: { topicId: string }) => {
      const s = (window as any).store?.getState()
      return s?.messages?.currentTopicId === topicId
    },
    { topicId },
    { timeout: 10000 }
  )
  await page.evaluate((activeTopicId: string) => {
    const el = document.getElementById('messages')
    if (!el) throw new Error('#messages not found')
    const s = (window as any).store?.getState()
    if (s?.messages?.currentTopicId !== activeTopicId) throw new Error('not active topic')
    if (el.scrollHeight > el.clientHeight) return
    const existing = el.querySelector<HTMLElement>('[data-scroll-test-spacer]')
    if (existing?.dataset.scrollTestTopic === activeTopicId) return
    existing?.remove()
    const ids: string[] = s?.messages?.messageIdsByTopic?.[activeTopicId] ?? []
    const anchor = ids.map((id) => document.getElementById(`message-${id}`)).find((e) => e instanceof HTMLElement) as
      | HTMLElement
      | undefined
    if (!anchor) throw new Error('no message DOM for spacer')
    const spacer = document.createElement('div')
    spacer.style.height = '5000px'
    spacer.style.pointerEvents = 'none'
    spacer.dataset.scrollTestSpacer = 'true'
    spacer.dataset.scrollTestTopic = activeTopicId
    anchor.appendChild(spacer)
  }, topicId)
  const overflow = await page.evaluate(() => {
    const el = document.getElementById('messages')
    return el ? { sh: el.scrollHeight, ch: el.clientHeight } : null
  })
  if (!overflow || overflow.sh <= overflow.ch) {
    await page.evaluate((activeTopicId: string) => {
      const el = document.getElementById('messages')!
      const s = (window as any).store?.getState()
      const ids: string[] = s?.messages?.messageIdsByTopic?.[activeTopicId] ?? []
      const anchor = ids.map((id) => document.getElementById(`message-${id}`)).find((e) => e instanceof HTMLElement) as
        | HTMLElement
        | undefined
      if (!anchor) return
      let spacer = el.querySelector<HTMLElement>('[data-scroll-test-spacer]')
      if (!spacer) {
        spacer = document.createElement('div')
        spacer.dataset.scrollTestSpacer = 'true'
        spacer.dataset.scrollTestTopic = activeTopicId
        spacer.style.height = '5000px'
        spacer.style.pointerEvents = 'none'
        anchor.appendChild(spacer)
      }
    }, topicId)
  }
}

async function collectScrollDiag(page: any, topicId: string, messageId: string | null): Promise<Record<string, any>> {
  return page.evaluate(
    ({ tid, mid }: { tid: string; mid: string | null }) => {
      const container = document.getElementById('messages') as HTMLElement | null
      if (!container) return { noContainer: true }
      const cRect = container.getBoundingClientRect()
      const target = mid ? (document.getElementById(`message-${mid}`) as HTMLElement | null) : null
      const tRect = target ? target.getBoundingClientRect() : null
      // Nearest scroll host chain (first 6 scrollable ancestors).
      const chain: Array<Record<string, any>> = []
      let el: HTMLElement | null = target ?? container
      let depth = 0
      while (el && depth < 12 && chain.length < 6) {
        const cs = window.getComputedStyle(el)
        const oy = cs.overflowY
        const scrollable =
          el.scrollHeight > el.clientHeight + 1 && (oy === 'auto' || oy === 'scroll' || el.id === 'messages')
        if (scrollable) {
          const r = el.getBoundingClientRect()
          chain.push({
            tag: el.tagName,
            id: el.id || null,
            cls: (el.className && String(el.className).slice(0, 80)) || null,
            sh: el.scrollHeight,
            ch: el.clientHeight,
            st: el.scrollTop,
            top: Math.round(r.top),
            bottom: Math.round(r.bottom)
          })
        }
        el = el.parentElement
        depth++
      }
      return {
        messages: { sh: container.scrollHeight, ch: container.clientHeight, st: container.scrollTop },
        containerRect: {
          top: Math.round(cRect.top),
          bottom: Math.round(cRect.bottom),
          height: Math.round(cRect.height)
        },
        oldestRect: tRect
          ? { top: Math.round(tRect.top), bottom: Math.round(tRect.bottom), height: Math.round(tRect.height) }
          : null,
        chain,
        currentTopic: (window as any).store?.getState()?.messages?.currentTopicId ?? null,
        expectTopic: tid
      }
    },
    { tid: topicId, mid: messageId }
  )
}

async function scrollFirstMessageIntoViewAndPersist(page: any, topicId: string, messageId: string): Promise<number> {
  await ensureOverflow(page, topicId)
  return page.evaluate(
    ({ mid }: { mid: string }) => {
      const container = document.getElementById('messages')!
      const target = document.getElementById(`message-${mid}`) as HTMLElement | null
      if (!container) throw new Error('#messages not found')
      if (!target) throw new Error(`message-${mid} not found`)
      target.scrollIntoView({ block: 'start', behavior: 'auto' })
      container.dispatchEvent(new Event('scroll', { bubbles: true }))
      return container.scrollTop
    },
    { mid: messageId }
  )
}

async function waitForNonBottom(page: any, timeout = 5000): Promise<void> {
  await page.waitForFunction(
    () => {
      const el = document.getElementById('messages')
      if (!el) return false
      return el.scrollHeight - el.clientHeight - el.scrollTop > 80
    },
    undefined,
    { timeout }
  )
}

// Real user-scroll precondition: keeper only honors genuine intent
// (capture-phase wheel/pointer/key listeners). Programmatic
// scrollIntoView + synthetic scroll event carries no live user session,
// so the no-intent keeper hold restores the viewport and scrollTop never
// stays non-bottom. Mouse is positioned inside #messages and real wheel
// input establishes the non-bottom anchor.
async function wheelToNonBottom(page: any, topicId: string, messageId: string | null): Promise<void> {
  const box = await page.locator('#messages').first().boundingBox()
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.waitForTimeout(150)
  }
  // Try programmatic first for diagnostics, then real wheel to establish intent.
  if (messageId) {
    const prog = await page.evaluate(
      ({ mid }: { mid: string }) => {
        const container = document.getElementById('messages') as HTMLElement | null
        const target = document.getElementById(`message-${mid}`) as HTMLElement | null
        if (!container || !target) return { ok: false, st: null }
        target.scrollIntoView({ block: 'start', behavior: 'auto' })
        container.dispatchEvent(new Event('scroll', { bubbles: true }))
        return { ok: true, st: container.scrollTop, sh: container.scrollHeight, ch: container.clientHeight }
      },
      { mid: messageId }
    )
    const diagProg = await collectScrollDiag(page, topicId, messageId)
    console.log('[edit-host] programmatic-scroll diag', JSON.stringify({ prog, diagProg }))
  }
  const deadline = Date.now() + 15000
  let lastSt = 0
  while (Date.now() < deadline) {
    const st = await getContainerScrollTop(page)
    lastSt = st
    if ((await getDistBottom(page)) > 80) return
    // Wheel up (negative deltaY) moves toward older content in normal flow
    // (away from the bottom edge). Alternate with a larger step if stuck.
    await page.mouse.wheel(0, -600)
    await page.waitForTimeout(250)
    const st2 = await getContainerScrollTop(page)
    if ((await getDistBottom(page)) > 80) return
    if (Math.abs(st2 - st) < 1) {
      await page.mouse.wheel(0, -1200)
      await page.waitForTimeout(250)
    }
  }
  const diagFail = await collectScrollDiag(page, topicId, messageId)
  console.log('[edit-host] wheel precondition failed', JSON.stringify({ lastSt, diagFail }))
  throw new Error(`wheel precondition failed to reach non-bottom, lastSt=${lastSt}`)
}

// -----------------------------------------------------------------------------
// Spec
// -----------------------------------------------------------------------------
test.describe('edit-mode scroll host — integrated UI', () => {
  test.setTimeout(180000)

  test('global edit mode toggle preserves first visible / scroll anchoring with overflow and non-bottom viewport', async ({
    mainWindow
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'EDIT-MODE HOST INTEGRATED UI: seed topic with filler + spacer overflow, scroll to non-bottom real scrollIntoView+scroll event, click real data-testid=edit-mode-toggle to enter edit mode, assert firstVisible/scrollTop within tolerance and no bottom jump (Math.abs scrollTop >60), toggle out and assert preserved again. No i18n strings, uses shared fixture. Strict: overflow; non-bottom; exact/limited raw offset on enter+exit; firstVisible unchanged; no manual scroll restore/bottom fallback.'
    })
    const page = mainWindow
    const DISPLAY_LIMIT = 20
    const liveAssistantId = await prepareDisplayCountAndAssistant(page, DISPLAY_LIMIT)

    const topicId = `edit-host-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const name = `edit-host ${topicId}`
    const TOTAL = 32
    const entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = []
    for (let i = 0; i < TOTAL; i++) {
      const msgId = `${topicId}-msg-${pad(i, 5)}`
      const blockId = `${topicId}-block-${pad(i, 5)}`
      const role = i % 2 === 0 ? 'user' : 'assistant'
      const msg: Record<string, unknown> = {
        id: msgId,
        topicId,
        role,
        assistantId: liveAssistantId,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        status: 'success',
        blocks: [blockId],
        sortOrder: i
      }
      if (role === 'assistant') {
        ;(msg as any).model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model' }
        ;(msg as any).modelId = 'mock-model'
        ;(msg as any).askId = `${topicId}-msg-${pad(i - 1, 5)}`
      }
      entries.push({
        message: msg,
        blocks: [
          {
            id: blockId,
            messageId: msgId,
            type: 'main_text',
            content: scrollableFiller(`b-filler-${pad(i, 5)}`),
            status: 'success',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            sortOrder: 0
          }
        ]
      })
    }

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
      { topicId, assistantId: liveAssistantId, name }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        const api = (window as any).api.chatDb as any
        const ensured = await api.ensureTopic({ topicId, assistantId, name })
        if (!ensured?.ok) return { ok: false, err: JSON.stringify(ensured) }
        const pasted = await api.pasteMessagesToTopic({ topicId, entries })
        if (!pasted?.ok) return { ok: false, err: JSON.stringify(pasted) }
        return { ok: true }
      },
      { topicId, assistantId: liveAssistantId, name, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopicAndWaitForBootstrap(page, topicId, DISPLAY_LIMIT)

    await ensureOverflow(page, topicId)
    // Scroll to non-bottom via real user input (wheel inside #messages).
    const oldestId: string | null = await page.evaluate((tid: string) => {
      const s = (window as any).store.getState()
      const ids: string[] = s.messages?.messageIdsByTopic?.[tid] ?? []
      return ids.length > 0 ? ids[0] : null
    }, topicId)
    expect(oldestId).toBeTruthy()
    const diagSetup = await collectScrollDiag(page, topicId, oldestId)
    console.log('[edit-host] setup diag', JSON.stringify(diagSetup))
    await wheelToNonBottom(page, topicId, oldestId)
    await waitForNonBottom(page)
    const diagNonBottom = await collectScrollDiag(page, topicId, oldestId)
    console.log('[edit-host] nonbottom diag', JSON.stringify(diagNonBottom))
    const firstVisibleBefore = await getFirstVisibleMessageId(page)
    const scrollTopBefore = await getContainerScrollTop(page)
    const distBottomBefore = await getDistBottom(page)
    expect(firstVisibleBefore).toBeTruthy()
    expect(distBottomBefore).toBeGreaterThan(80)

    // Ensure edit mode initially off
    const initiallyEnabled = await page.evaluate(() => (window as any).store.getState().editMode?.enabled === true)
    if (initiallyEnabled) {
      await page.locator('[data-testid="edit-mode-toggle"]').click()
      await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === false, undefined, {
        timeout: 15000
      })
    }

    const toggle = page.locator('[data-testid="edit-mode-toggle"]').first()
    await expect(toggle, 'edit-mode toggle must be visible').toBeVisible({ timeout: 15000 })
    await page.waitForTimeout(200)

    // Enter edit mode
    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === true, undefined, {
      timeout: 15000
    })
    await page.waitForTimeout(600)
    await page
      .waitForFunction(() => !!document.querySelector('.edit-mode-message'), undefined, { timeout: 15000 })
      .catch(() => {})

    const scrollTopEntered = await getContainerScrollTop(page)
    const distBottomEntered = await getDistBottom(page)
    const firstVisibleEntered = await getFirstVisibleMessageId(page)
    const diagEntered = await page.evaluate(() => {
      const el = document.getElementById('messages')
      const s = (window as any).store.getState()
      const c = el ? { sh: el.scrollHeight, ch: el.clientHeight, st: el.scrollTop } : null
      const editEnabled = s.editMode?.enabled
      const nav = document.querySelectorAll('[id^="message-"]').length
      const dbg = (window as any).__anchorDebug || []
      return { c, editEnabled, nav, dbg }
    })
    console.log(
      '[edit-host] entered',
      JSON.stringify({ scrollTopBefore, scrollTopEntered, firstVisibleBefore, firstVisibleEntered, diagEntered })
    )
    // Strict assertions: overflow, non-bottom, limited raw offset, firstVisible unchanged, no manual scroll restore
    const overflowEntered = await page.evaluate(() => {
      const el = document.getElementById('messages')
      return el ? { sh: el.scrollHeight, ch: el.clientHeight } : null
    })
    expect(overflowEntered, 'overflow must persist on enter').not.toBeNull()
    expect(overflowEntered!.sh).toBeGreaterThan(overflowEntered!.ch)
    expect(distBottomEntered).toBeGreaterThan(40)
    expect(Math.abs(scrollTopEntered - scrollTopBefore)).toBeLessThan(180)
    if (firstVisibleBefore && firstVisibleEntered) {
      expect(firstVisibleEntered).toBe(firstVisibleBefore)
    }

    // Toggle out
    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === false, undefined, {
      timeout: 15000
    })
    await page.waitForTimeout(800)
    const scrollTopExited = await getContainerScrollTop(page)
    const distBottomExited = await getDistBottom(page)
    const firstVisibleExited = await getFirstVisibleMessageId(page)
    const diagExited = await page.evaluate(() => {
      const el = document.getElementById('messages')
      const s = (window as any).store.getState()
      return el
        ? { sh: el.scrollHeight, ch: el.clientHeight, st: el.scrollTop, editEnabled: s.editMode?.enabled }
        : null
    })
    console.log('[edit-host] exited', JSON.stringify({ scrollTopExited, firstVisibleExited, diagExited }))
    const overflowExited = await page.evaluate(() => {
      const el = document.getElementById('messages')
      return el ? { sh: el.scrollHeight, ch: el.clientHeight } : null
    })
    expect(overflowExited, 'overflow must persist on exit').not.toBeNull()
    expect(overflowExited!.sh).toBeGreaterThan(overflowExited!.ch)
    expect(distBottomExited).toBeGreaterThan(40)
    expect(Math.abs(scrollTopExited - scrollTopEntered)).toBeLessThan(180)
    expect(Math.abs(scrollTopExited - scrollTopBefore)).toBeLessThan(220)
    if (firstVisibleBefore && firstVisibleExited) {
      expect(firstVisibleExited).toBe(firstVisibleBefore)
    }

    const countAfter = await page.evaluate((tid: string) => {
      const s = (window as any).store.getState()
      const ids: string[] = s.messages?.messageIdsByTopic?.[tid] ?? []
      return ids.length
    }, topicId)
    expect(countAfter).toBeGreaterThan(0)
  })

  test('multi-answer turn shields controls behind an outer cover with immediate footer hide', async ({
    mainWindow
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'EDIT-MODE SHIELD INTEGRATED UI: seed one user ask + two assistant answers sharing the ask (expanded segmented labels, first fold-selected); assert real tab boxes share Y/same row with increasing x and 40px bar geometry; assert footer starts visible with unchanged size; install rAF sampler BEFORE the edit toggle and assert the FIRST edit-turn frame already hides the footer (visibility hidden, opacity 0, no transition) with height reserved; assert bar/tabs geometry unchanged, hit testing lands on the cover, pointer drag/hover cannot reorder/switch/toggle/retry, real-coordinate click on the visible inactive tab selects the whole turn without selectAnswer, right-click auto-selects with the batch menu preserved, and exit restores tab stability. No i18n strings, uses shared fixture.'
    })
    const page = mainWindow
    const DISPLAY_LIMIT = 20
    const liveAssistantId = await prepareDisplayCountAndAssistant(page, DISPLAY_LIMIT)

    const topicId = `edit-shield-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const name = `edit-shield ${topicId}`
    const askId = `${topicId}-user-00000`
    const firstId = `${topicId}-assistant-a1`
    const secondId = `${topicId}-assistant-a2`
    const stamp = '2026-01-01T00:00:00.000Z'
    const blockFor = (msgId: string, content: string) => ({
      id: `${msgId}-block`,
      messageId: msgId,
      type: 'main_text',
      content,
      status: 'success',
      createdAt: stamp,
      updatedAt: stamp,
      sortOrder: 0
    })
    const entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = [
      {
        message: {
          id: askId,
          topicId,
          role: 'user',
          assistantId: liveAssistantId,
          createdAt: stamp,
          updatedAt: stamp,
          status: 'success',
          blocks: [`${askId}-block`],
          sortOrder: 0
        },
        blocks: [blockFor(askId, 'edit shield seed question')]
      },
      {
        message: {
          id: firstId,
          topicId,
          role: 'assistant',
          assistantId: liveAssistantId,
          askId,
          foldSelected: true,
          model: { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model A' },
          modelId: 'mock-model',
          createdAt: stamp,
          updatedAt: stamp,
          status: 'success',
          blocks: [`${firstId}-block`],
          sortOrder: 1
        },
        blocks: [blockFor(firstId, 'edit shield first answer')]
      },
      {
        message: {
          id: secondId,
          topicId,
          role: 'assistant',
          assistantId: liveAssistantId,
          askId,
          model: { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model B' },
          modelId: 'mock-model',
          createdAt: stamp,
          updatedAt: stamp,
          status: 'success',
          blocks: [`${secondId}-block`],
          sortOrder: 2
        },
        blocks: [blockFor(secondId, 'edit shield second answer')]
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
      { topicId, assistantId: liveAssistantId, name }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        const api = (window as any).api.chatDb as any
        const ensured = await api.ensureTopic({ topicId, assistantId, name })
        if (!ensured?.ok) return { ok: false, err: JSON.stringify(ensured) }
        const pasted = await api.pasteMessagesToTopic({ topicId, entries })
        if (!pasted?.ok) return { ok: false, err: JSON.stringify(pasted) }
        return { ok: true }
      },
      { topicId, assistantId: liveAssistantId, name, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopicAndWaitForBootstrap(page, topicId, 3)

    const bar = page.locator('#messages .group-menu-bar').first()
    await expect(bar, 'group menu bar must be visible').toBeVisible({ timeout: 15000 })
    const tabs = page.locator('#messages [data-testid="answer-group-selector"]')
    await expect(tabs, 'two answer tabs before edit mode').toHaveCount(2, { timeout: 15000 })
    await expect(tabs.nth(0), 'first tab visible').toBeVisible()
    await expect(tabs.nth(1), 'second tab visible').toBeVisible()

    // Real geometry: segmented labels share one row (same Y) with
    // increasing x and a non-zero single-row height.
    const tabBox0Before = await tabs.nth(0).boundingBox()
    const tabBox1Before = await tabs.nth(1).boundingBox()
    const barBoxBefore = await bar.boundingBox()
    expect(tabBox0Before, 'first tab geometry must be measurable').not.toBeNull()
    expect(tabBox1Before, 'second tab geometry must be measurable').not.toBeNull()
    expect(barBoxBefore, 'bar geometry must be measurable').not.toBeNull()
    expect(barBoxBefore?.height ?? 0).toBeGreaterThanOrEqual(20)
    expect(barBoxBefore?.height ?? 0).toBeLessThanOrEqual(48)
    expect(Math.abs((tabBox0Before?.y ?? 0) - (tabBox1Before?.y ?? 0))).toBeLessThan(6)
    expect(tabBox1Before?.x ?? 0).toBeGreaterThan(tabBox0Before?.x ?? 0)

    // Footer reserves its occupied size even while the menubar stays hover-only
    // (opacity 0 before hover).
    const footer = page.locator('#messages .MessageFooter').first()
    await expect(footer, 'message footer must be visible before edit mode').toBeVisible({ timeout: 15000 })
    const footerBoxBefore = await footer.boundingBox()
    expect(footerBoxBefore, 'footer geometry must be measurable').not.toBeNull()
    const footerStyleBefore = await footer.evaluate((el) => {
      const cs = window.getComputedStyle(el)
      return { visibility: cs.visibility, opacity: cs.opacity, display: cs.display }
    })
    expect(footerStyleBefore.visibility).not.toBe('hidden')
    expect(footerStyleBefore.display).not.toBe('none')
    const menubarOpacityBefore = await page.evaluate(() => {
      const el = document.querySelector('#messages .MessageFooter .menubar') as HTMLElement | null
      return el ? window.getComputedStyle(el).opacity : null
    })
    expect(menubarOpacityBefore).toBe('0')

    const readActive = () =>
      page.evaluate(
        ({ firstId, secondId }: { firstId: string; secondId: string }) => {
          const entities = (window as any).store.getState().messages?.entities ?? {}
          return {
            first: entities[firstId]?.foldSelected === true,
            second: entities[secondId]?.foldSelected === true
          }
        },
        { firstId, secondId }
      )
    const activeBefore = await readActive()
    expect(activeBefore.first).toBe(true)
    expect(activeBefore.second).toBe(false)
    const orderBefore = await page.evaluate((tid: string) => {
      const s = (window as any).store.getState()
      return [...(s.messages?.messageIdsByTopic?.[tid] ?? [])]
    }, topicId)
    const requestSeqBefore = await page.evaluate(() => {
      const w = window as any
      return typeof w.__mockRequestSequence === 'number' ? w.__mockRequestSequence : -1
    })

    const initiallyEnabled = await page.evaluate(() => (window as any).store.getState().editMode?.enabled === true)
    if (initiallyEnabled) {
      await page.locator('[data-testid="edit-mode-toggle"]').click()
      await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === false, undefined, {
        timeout: 15000
      })
    }

    // rAF sampling begins BEFORE the toggle so the first edit frame is
    // observed (a polling wait would miss the first-frame bug).
    await page.evaluate(() => {
      const w = window as any
      w.__editFooterSamples = []
      w.__stopEditSampling = false
      const loop = () => {
        if (w.__stopEditSampling) return
        const footerEl = document.querySelector('#messages .MessageFooter') as HTMLElement | null
        const cs = footerEl ? window.getComputedStyle(footerEl) : null
        w.__editFooterSamples.push({
          t: performance.now(),
          hasEditClass: !!document.querySelector('#messages .edit-turn-interactive, #messages .edit-turn-selected'),
          hasCover: !!document.querySelector('#messages [data-testid="edit-turn-cover"]'),
          footerVisibility: cs?.visibility ?? null,
          footerOpacity: cs?.opacity ?? null,
          footerTransitionProperty: (cs as any)?.transitionProperty ?? null,
          footerTransitionDuration: (cs as any)?.transitionDuration ?? null,
          footerDisplay: cs?.display ?? null,
          footerHeight: footerEl?.getBoundingClientRect().height ?? null
        })
        requestAnimationFrame(loop)
      }
      requestAnimationFrame(loop)
    })

    const toggle = page.locator('[data-testid="edit-mode-toggle"]').first()
    await expect(toggle, 'edit-mode toggle must be visible').toBeVisible({ timeout: 15000 })
    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === true, undefined, {
      timeout: 15000
    })
    await page.waitForFunction(
      () => !!document.querySelector('#messages .edit-turn-interactive, #messages .edit-turn-selected'),
      undefined,
      { timeout: 15000 }
    )
    await page.waitForTimeout(400)
    await page.evaluate(() => {
      ;(window as any).__stopEditSampling = true
    })
    const samples = await page.evaluate(() => (window as any).__editFooterSamples as Array<Record<string, any>>)
    expect(samples.length).toBeGreaterThan(0)
    const firstEditIdx = samples.findIndex((s) => s.hasEditClass === true)
    expect(firstEditIdx).toBeGreaterThanOrEqual(0)
    const firstEdit = samples[firstEditIdx]
    expect(firstEdit.hasCover).toBe(true)
    // Immediate hide on the FIRST edit frame: no fade/transition delay,
    // occupied height reserved (visibility, not display:none).
    expect(firstEdit.footerVisibility).toBe('hidden')
    expect(firstEdit.footerOpacity).toBe('0')
    expect(firstEdit.footerTransitionProperty).toBe('none')
    expect(firstEdit.footerDisplay).not.toBe('none')
    expect(Math.abs((firstEdit.footerHeight ?? 0) - (footerBoxBefore?.height ?? 0))).toBeLessThan(3)
    for (const s of samples.slice(firstEditIdx)) {
      expect(s.footerVisibility).toBe('hidden')
      expect(s.footerOpacity).toBe('0')
    }

    // Bar and labels stay visible with unchanged geometry in edit mode.
    await expect(bar, 'group menu bar stays visible in edit mode').toBeVisible({ timeout: 15000 })
    await expect(tabs, 'two answer tabs stay mounted in edit mode').toHaveCount(2, { timeout: 15000 })
    await expect(tabs.nth(0), 'first tab stays visible in edit mode').toBeVisible()
    await expect(tabs.nth(1), 'second tab stays visible in edit mode').toBeVisible()
    const barBoxEntered = await bar.boundingBox()
    const tabBox0Entered = await tabs.nth(0).boundingBox()
    const tabBox1Entered = await tabs.nth(1).boundingBox()
    expect(Math.abs((barBoxEntered?.height ?? 0) - (barBoxBefore?.height ?? 0))).toBeLessThan(3)
    expect(Math.abs((tabBox0Entered?.y ?? 0) - (tabBox1Entered?.y ?? 0))).toBeLessThan(6)
    expect(tabBox1Entered?.x ?? 0).toBeGreaterThan(tabBox0Entered?.x ?? 0)
    for (const [before, entered] of [
      [tabBox0Before, tabBox0Entered],
      [tabBox1Before, tabBox1Entered]
    ] as const) {
      expect(Math.abs((entered?.x ?? 0) - (before?.x ?? 0))).toBeLessThan(3)
      expect(Math.abs((entered?.y ?? 0) - (before?.y ?? 0))).toBeLessThan(3)
    }
    // Hit testing at the visible inactive tab lands on the cover, not the tab.
    const inactiveBox = await tabs.nth(1).boundingBox()
    expect(inactiveBox).not.toBeNull()
    const clickX = (inactiveBox?.x ?? 0) + (inactiveBox?.width ?? 0) / 2
    const clickY = (inactiveBox?.y ?? 0) + (inactiveBox?.height ?? 0) / 2
    const hit = await page.evaluate(
      ({ x, y }: { x: number; y: number }) => {
        const el = document.elementFromPoint(x, y) as HTMLElement | null
        return {
          onCover: !!el?.closest('[data-testid="edit-turn-cover"]'),
          onTurn: !!el?.closest('[data-testid="edit-turn"]'),
          tag: el?.tagName ?? null
        }
      },
      { x: clickX, y: clickY }
    )
    expect(hit.onCover).toBe(true)
    expect(hit.onTurn).toBe(true)

    // Pointer drag/hover from the tab cannot reorder, switch answers, or
    // flip the display mode (hover lands on the cover; drag never reaches
    // the Sortable). NOTE: a 40px mousedown/mouseup on the ordinary cover
    // element generates a CLICK that the turn capture delivers once to
    // handleGroupClick (plain-click toggle semantics in useEditMode.ts),
    // so the drag itself may select the turn. Selection is diagnosed, not
    // reset via Redux: if the drag selected, the known behavior is asserted
    // and deselected via a real cover gesture before testing select.
    const selBeforeDrag = await page.evaluate(() => [
      ...((window as any).store.getState().editMode?.selectedGroupIds ?? [])
    ])
    const stBeforeDrag = await getContainerScrollTop(page)
    await page.mouse.move(clickX, clickY)
    await page.mouse.down()
    await page.mouse.move(clickX + 40, clickY, { steps: 5 })
    await page.mouse.up()
    await page.waitForTimeout(300)
    const selAfterDrag = await page.evaluate(() => [
      ...((window as any).store.getState().editMode?.selectedGroupIds ?? [])
    ])
    const orderAfterDrag = await page.evaluate((tid: string) => {
      const s = (window as any).store.getState()
      return [...(s.messages?.messageIdsByTopic?.[tid] ?? [])]
    }, topicId)
    expect(orderAfterDrag).toEqual(orderBefore)
    const activeAfterDrag = await readActive()
    expect(activeAfterDrag).toEqual(activeBefore)
    // Post-drag CURRENT geometry/state (stale clickX/clickY no longer trusted).
    const diagAfterDrag = await page.evaluate(
      ({ x, y }: { x: number; y: number }) => {
        const el = document.elementFromPoint(x, y) as HTMLElement | null
        const cover = el?.closest('[data-testid="edit-turn-cover"]') as HTMLElement | null
        const turn = el?.closest('[data-testid="edit-turn"]') as HTMLElement | null
        const inactive = document.querySelectorAll(
          '#messages [data-testid="answer-group-selector"]'
        )[1] as HTMLElement | null
        const r = inactive?.getBoundingClientRect() ?? null
        const c = document.getElementById('messages')
        return {
          staleHit: {
            onCover: !!el?.closest('[data-testid="edit-turn-cover"]'),
            onTurn: !!el?.closest('[data-testid="edit-turn"]'),
            tag: el?.tagName ?? null
          },
          freshInactiveBox: r
            ? { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }
            : null,
          st: c ? c.scrollTop : null,
          coverAsk: cover?.parentElement?.getAttribute('data-turn-ask') ?? turn?.getAttribute('data-turn-ask') ?? null
        }
      },
      { x: clickX, y: clickY }
    )
    console.log(
      '[edit-shield] drag diag',
      JSON.stringify({ selBeforeDrag, selAfterDrag, stBeforeDrag, diagAfterDrag, askId })
    )
    // Drag must not switch/toggle the model bar or reorder: active/display/order
    // already asserted above. Selection toggle via the drag CLICK is known
    // plain-click behavior — handle by observing, not by suppressing.
    if ((selAfterDrag as string[]).includes(askId)) {
      console.log('[edit-shield] drag selected turn (known click-toggle); deselecting via real cover gesture')
    }
    // If the drag selected, deselect via a real cover click so the select
    // test starts from a known empty state (no Redux reset, no force/DOM click).
    if ((selAfterDrag as string[]).includes(askId)) {
      const dBox = diagAfterDrag.freshInactiveBox as { cx: number; cy: number } | null
      expect(dBox, 'fresh inactive box must be measurable after drag').not.toBeNull()
      const dX = (dBox as { cx: number; cy: number }).cx
      const dY = (dBox as { cx: number; cy: number }).cy
      const dHit = await page.evaluate(
        ({ x, y }: { x: number; y: number }) => {
          const el = document.elementFromPoint(x, y) as HTMLElement | null
          return {
            onCover: !!el?.closest('[data-testid="edit-turn-cover"]'),
            onTurn: !!el?.closest('[data-testid="edit-turn"]')
          }
        },
        { x: dX, y: dY }
      )
      expect(dHit.onCover).toBe(true)
      expect(dHit.onTurn).toBe(true)
      await page.mouse.click(dX, dY)
      await page.waitForFunction(
        () => ((window as any).store.getState().editMode?.selectedGroupIds ?? []).length === 0,
        undefined,
        {
          timeout: 15000
        }
      )
      console.log(
        '[edit-shield] deselected after drag-select',
        JSON.stringify(await page.evaluate(() => (window as any).store.getState().editMode?.selectedGroupIds))
      )
    }

    // Real-coordinate click on the CURRENT visible inactive tab selects the
    // whole turn without switching the active answer (no locator.click on
    // inert descendants, no forced bypass). Coordinates are remeasured after
    // the drag/scroll and hit ownership is verified at the actual coords.
    const freshBox = await tabs.nth(1).boundingBox()
    expect(freshBox, 'fresh inactive tab geometry must be measurable').not.toBeNull()
    const clickX2 = (freshBox?.x ?? 0) + (freshBox?.width ?? 0) / 2
    const clickY2 = (freshBox?.y ?? 0) + (freshBox?.height ?? 0) / 2
    const selBeforeClick = await page.evaluate(() => [
      ...((window as any).store.getState().editMode?.selectedGroupIds ?? [])
    ])
    const hit2 = await page.evaluate(
      ({ x, y }: { x: number; y: number }) => {
        const el = document.elementFromPoint(x, y) as HTMLElement | null
        const cover = el?.closest('[data-testid="edit-turn-cover"]') as HTMLElement | null
        const turn = el?.closest('[data-testid="edit-turn"]') as HTMLElement | null
        return {
          onCover: !!cover,
          onTurn: !!turn,
          tag: el?.tagName ?? null,
          coverAsk: turn?.getAttribute('data-turn-ask') ?? null
        }
      },
      { x: clickX2, y: clickY2 }
    )
    console.log('[edit-shield] select-click diag', JSON.stringify({ selBeforeClick, hit2, askId, clickX2, clickY2 }))
    expect(hit2.onCover).toBe(true)
    expect(hit2.onTurn).toBe(true)
    expect(hit2.coverAsk).toBe(askId)
    await page.mouse.click(clickX2, clickY2)
    const selAfterClick = await page
      .evaluate(() => [...((window as any).store.getState().editMode?.selectedGroupIds ?? [])])
      .catch(() => null)
    console.log('[edit-shield] after select click', JSON.stringify({ selAfterClick }))
    await page.waitForFunction(
      ({ askId }: { askId: string }) =>
        ((window as any).store.getState().editMode?.selectedGroupIds ?? []).includes(askId),
      { askId },
      { timeout: 15000 }
    )
    const activeAfterSelect = await readActive()
    expect(activeAfterSelect.first, 'active answer must not switch on edit-mode label click').toBe(true)
    expect(activeAfterSelect.second, 'inactive answer must stay inactive on edit-mode label click').toBe(false)
    const requestSeqAfterSelect = await page.evaluate(() => {
      const w = window as any
      return typeof w.__mockRequestSequence === 'number' ? w.__mockRequestSequence : -1
    })
    if (requestSeqBefore !== -1) {
      expect(requestSeqAfterSelect).toBe(requestSeqBefore)
    }

    // Right-click the selected turn: selection preserved and the batch
    // context menu still opens (no blanket suppression). Coordinates are
    // remeasured at each gesture (never reused across scroll/selection).
    const measureTurnPoint = async (): Promise<{ x: number; y: number }> => {
      const b = await page.locator('#messages [data-testid="edit-turn"]').first().boundingBox()
      expect(b, 'turn geometry must be measurable').not.toBeNull()
      const x = (b?.x ?? 0) + (b?.width ?? 0) / 2
      const y = (b?.y ?? 0) + (b?.height ?? 0) / 2
      const h = await page.evaluate(
        ({ x, y }: { x: number; y: number }) => {
          const el = document.elementFromPoint(x, y) as HTMLElement | null
          return {
            onCover: !!el?.closest('[data-testid="edit-turn-cover"]'),
            onTurn: !!el?.closest('[data-testid="edit-turn"]')
          }
        },
        { x, y }
      )
      expect(h.onCover).toBe(true)
      expect(h.onTurn).toBe(true)
      return { x, y }
    }
    const rp1 = await measureTurnPoint()
    await page.mouse.click(rp1.x, rp1.y, { button: 'right' })
    await page.waitForTimeout(500)
    const selectedAfterRight = await page.evaluate(() => [
      ...((window as any).store.getState().editMode?.selectedGroupIds ?? [])
    ])
    expect(selectedAfterRight).toContain(askId)
    await expect(page.locator('.ant-dropdown-menu').first(), 'batch context menu must open').toBeVisible({
      timeout: 10000
    })
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)

    // Observed runtime: Escape after the batch menu clears the selection
    // (selBeforeClear [] with menuOpen true in diagnosis), so the clear
    // step's selected precondition no longer holds. Re-establish selected
    // via a REAL cover click at fresh tab coords (no Redux reset) so the
    // toggle state under test is deliberate and correct.
    const selAfterEscape1 = await page.evaluate(() => [
      ...((window as any).store.getState().editMode?.selectedGroupIds ?? [])
    ])
    console.log('[edit-shield] after escape1', JSON.stringify({ selAfterEscape1 }))
    if (!(selAfterEscape1 as string[]).includes(askId)) {
      const rsBox = await tabs.nth(1).boundingBox()
      expect(rsBox, 'reselect tab geometry must be measurable').not.toBeNull()
      const rsX = (rsBox?.x ?? 0) + (rsBox?.width ?? 0) / 2
      const rsY = (rsBox?.y ?? 0) + (rsBox?.height ?? 0) / 2
      const rsHit = await page.evaluate(
        ({ x, y }: { x: number; y: number }) => {
          const el = document.elementFromPoint(x, y) as HTMLElement | null
          return {
            onCover: !!el?.closest('[data-testid="edit-turn-cover"]'),
            onTurn: !!el?.closest('[data-testid="edit-turn"]')
          }
        },
        { x: rsX, y: rsY }
      )
      expect(rsHit.onCover).toBe(true)
      expect(rsHit.onTurn).toBe(true)
      await page.mouse.click(rsX, rsY)
      await page.waitForFunction(
        ({ askId }: { askId: string }) =>
          ((window as any).store.getState().editMode?.selectedGroupIds ?? []).includes(askId),
        { askId },
        { timeout: 15000 }
      )
      console.log('[edit-shield] reselected after escape1')
    }

    // Clear via a plain left click on the selected turn, then right-click
    // the unselected turn: replace-selection auto-selects the whole turn.
    const cp = await measureTurnPoint()
    const selBeforeClear = await page.evaluate(() => [
      ...((window as any).store.getState().editMode?.selectedGroupIds ?? [])
    ])
    const clearDiag = await page.evaluate(
      ({ x, y }: { x: number; y: number }) => {
        const el = document.elementFromPoint(x, y) as HTMLElement | null
        const turn = el?.closest('[data-testid="edit-turn"]') as HTMLElement | null
        const r = turn?.getBoundingClientRect() ?? null
        const c = document.getElementById('messages')
        return {
          hit: { onCover: !!el?.closest('[data-testid="edit-turn-cover"]'), onTurn: !!turn, tag: el?.tagName ?? null },
          coverAsk: turn?.getAttribute('data-turn-ask') ?? null,
          turnRect: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null,
          st: c ? c.scrollTop : null,
          menuOpen: !!document.querySelector('.ant-dropdown-menu')
        }
      },
      { x: cp.x, y: cp.y }
    )
    console.log('[edit-shield] clear-click diag', JSON.stringify({ cp, selBeforeClear, clearDiag, askId }))
    await page.mouse.click(cp.x, cp.y)
    await page.waitForTimeout(500)
    const selAfterClearClick = await page.evaluate(() => [
      ...((window as any).store.getState().editMode?.selectedGroupIds ?? [])
    ])
    console.log('[edit-shield] after clear click', JSON.stringify({ selAfterClearClick }))
    await page.waitForFunction(
      () => ((window as any).store.getState().editMode?.selectedGroupIds ?? []).length === 0,
      undefined,
      { timeout: 15000 }
    )
    const rp2 = await measureTurnPoint()
    await page.mouse.click(rp2.x, rp2.y, { button: 'right' })
    await page.waitForFunction(
      ({ askId }: { askId: string }) =>
        ((window as any).store.getState().editMode?.selectedGroupIds ?? []).includes(askId),
      { askId },
      { timeout: 15000 }
    )
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)

    // Exiting edit mode keeps the tabs horizontally stable and retains the
    // active answer; the footer becomes visible again.
    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === false, undefined, {
      timeout: 15000
    })
    await page.waitForTimeout(400)
    await expect(tabs, 'two answer tabs after exiting edit mode').toHaveCount(2, { timeout: 15000 })
    const tabBox0After = await tabs.nth(0).boundingBox()
    const tabBox1After = await tabs.nth(1).boundingBox()
    expect(Math.abs((tabBox0After?.y ?? 0) - (tabBox1After?.y ?? 0))).toBeLessThan(6)
    expect(tabBox1After?.x ?? 0).toBeGreaterThan(tabBox0After?.x ?? 0)
    expect(Math.abs((tabBox0After?.x ?? 0) - (tabBox0Before?.x ?? 0))).toBeLessThan(3)
    const activeAfterExit = await readActive()
    expect(activeAfterExit.first).toBe(true)
    expect(activeAfterExit.second).toBe(false)
    await expect(footer, 'footer visible again after exit').toBeVisible({ timeout: 15000 })
  })

  test('message navigation, single selection, back to bottom, then Shift-click selects the whole range', async ({
    mainWindow
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'EDIT-MODE RANGE INTEGRATED UI: seed 20 user+answer turns rendered through a bounded window, enter real edit mode, locate a far turn through the real message-navigation rail and single-select it with a click (anchor), return to the newest turns through the real back-to-bottom control so the anchor turn is no longer rendered, then Shift-click the newest turn. Asserts the closed interval anchor..newest is selected in authority order (including turns that are not rendered), the toolbar count covers the whole range, and the anchor/endpoint ids are preserved. Real clicks/navigation only — no selection is ever dispatched directly.'
    })
    const page = mainWindow
    // 20 user+answer turns; the rendered window shows the newest 10 turns only,
    // so a far anchor can only be reached through message navigation.
    const GROUPS = 20
    const GROUP_MESSAGES = 2
    const TOTAL = GROUPS * GROUP_MESSAGES
    const WINDOW_DISPLAY = 20
    const ANCHOR_GROUP_INDEX = 2
    const EXPECTED_GROUPS = GROUPS - ANCHOR_GROUP_INDEX
    const EXPECTED_MESSAGES = EXPECTED_GROUPS * GROUP_MESSAGES
    const liveAssistantId = await prepareDisplayCountAndAssistant(page, WINDOW_DISPLAY)
    // The message-navigation rail is an opt-in surface; enable the surface (a
    // setting), never the selection under test.
    await page.evaluate(() => (window as any).store.dispatch({ type: 'settings/setMessageNavigation', payload: true }))

    const topicId = `edit-range-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const name = `edit-range ${topicId}`
    const messageIds: string[] = []
    const entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = []
    const stamp = '2026-01-01T00:00:00.000Z'
    for (let i = 0; i < TOTAL; i++) {
      const msgId = `${topicId}-msg-${pad(i, 5)}`
      const blockId = `${topicId}-block-${pad(i, 5)}`
      messageIds.push(msgId)
      const role = i % 2 === 0 ? 'user' : 'assistant'
      const msg: Record<string, unknown> = {
        id: msgId,
        topicId,
        role,
        assistantId: liveAssistantId,
        createdAt: stamp,
        updatedAt: stamp,
        status: 'success',
        blocks: [blockId],
        sortOrder: i
      }
      if (role === 'assistant') {
        ;(msg as any).model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model' }
        ;(msg as any).modelId = 'mock-model'
        ;(msg as any).askId = messageIds[i - 1]
      }
      entries.push({
        message: msg,
        blocks: [
          {
            id: blockId,
            messageId: msgId,
            type: 'main_text',
            content: `range seed ${pad(i, 5)}`,
            status: 'success',
            createdAt: stamp,
            updatedAt: stamp,
            sortOrder: 0
          }
        ]
      })
    }
    const askIdOfGroup = (groupIndex: number) => messageIds[groupIndex * GROUP_MESSAGES]
    const anchorAskId = askIdOfGroup(ANCHOR_GROUP_INDEX)
    // A turn strictly between the far anchor and the rendered bottom window: it
    // belongs to the selected range but is never rendered during the scenario.
    const FIRST_RENDERED_GROUP = GROUPS - WINDOW_DISPLAY / GROUP_MESSAGES
    const middleAskId = askIdOfGroup(Math.floor((ANCHOR_GROUP_INDEX + FIRST_RENDERED_GROUP) / 2))
    const newestAskId = askIdOfGroup(GROUPS - 1)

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
      { topicId, assistantId: liveAssistantId, name }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        const api = (window as any).api.chatDb as any
        const ensured = await api.ensureTopic({ topicId, assistantId, name })
        if (!ensured?.ok) return { ok: false, err: JSON.stringify(ensured) }
        const pasted = await api.pasteMessagesToTopic({ topicId, entries })
        if (!pasted?.ok) return { ok: false, err: JSON.stringify(pasted) }
        return { ok: true }
      },
      { topicId, assistantId: liveAssistantId, name, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopicAndWaitForBootstrap(page, topicId, WINDOW_DISPLAY)

    // Precondition: the far anchor turn is NOT in the rendered window.
    await page.waitForFunction((id: string) => !document.getElementById(`message-${id}`), anchorAskId, {
      timeout: 15000
    })

    const toggle = page.locator('[data-testid="edit-mode-toggle"]').first()
    await expect(toggle, 'edit-mode toggle must be visible').toBeVisible({ timeout: 15000 })
    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === true, undefined, {
      timeout: 15000
    })
    await page.waitForTimeout(400)

    // 1) Locate the far turn through the real message-navigation rail.
    const rail = page.locator('[data-testid="conversation-navigation"]').first()
    await expect(rail, 'message navigation rail must be available').toHaveCount(1, { timeout: 20000 })
    // The rail container is a pointer-events:none layer; the pointer must enter
    // the panel body (pointer-events:auto) for the rail to expand its rows.
    const navPanel = page.locator('[data-testid="conversation-nav-panel"]').first()
    const panelBox = await navPanel.boundingBox()
    expect(panelBox, 'message navigation panel must have a box').not.toBeNull()
    await page.mouse.move(panelBox!.x + Math.min(10, panelBox!.width / 2), panelBox!.y + 10)
    await page
      .waitForFunction(
        () =>
          document
            .querySelector('[data-testid="conversation-nav-panel"]')
            ?.parentElement?.getAttribute('data-expanded') === 'true',
        undefined,
        { timeout: 15000 }
      )
      .catch(() => {})
    const navItem = page.locator(`[data-testid="conversation-nav-item-${anchorAskId}"]`).first()
    await expect(navItem, 'far turn must be listed in the message navigation').toHaveCount(1, { timeout: 20000 })
    await navItem.click()
    await page.waitForFunction((id: string) => !!document.getElementById(`message-${id}`), anchorAskId, {
      timeout: 20000
    })
    // Leave the rail: the expanded panel overlays the message column, so the
    // pointer must move back to the content and the rail must collapse before
    // the turn can be clicked.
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

    // 2) Single-select that far turn with a real click: it becomes the anchor.
    const anchorTurn = page.locator(`[data-testid="edit-turn"][data-turn-ask="${anchorAskId}"]`).first()
    await expect(anchorTurn, 'far turn must be rendered after navigating to it').toHaveCount(1, { timeout: 20000 })
    await anchorTurn.click()
    await page.waitForFunction(
      (askId: string) => {
        const s = (window as any).store.getState().editMode
        return s?.anchorGroupId === askId && s?.selectedGroupIds?.length === 1 && s.selectedGroupIds[0] === askId
      },
      anchorAskId,
      { timeout: 15000 }
    )

    // 3) Return to the newest turns through the real back-to-bottom control: the
    //    anchor turn leaves the rendered window while the selection stays.
    const bottom = page.locator('[data-testid="conversation-back-to-bottom"]').first()
    await expect(bottom, 'back-to-bottom control must be available').toBeVisible({ timeout: 20000 })
    await bottom.click()
    await page.waitForFunction((id: string) => !document.getElementById(`message-${id}`), anchorAskId, {
      timeout: 20000
    })
    await page.waitForTimeout(300)
    const selectionBeforeShift = await page.evaluate(() => [
      ...(window as any).store.getState().editMode.selectedGroupIds
    ])
    expect(selectionBeforeShift).toEqual([anchorAskId])
    const middleRendered = await page.evaluate((id: string) => !!document.getElementById(`message-${id}`), middleAskId)
    expect(middleRendered, 'middle turn of the range must not be rendered').toBe(false)

    // 4) Shift-click the newest turn: the whole closed interval becomes selected.
    const newestTurn = page.locator(`[data-testid="edit-turn"][data-turn-ask="${newestAskId}"]`).first()
    await expect(newestTurn, 'newest turn must be rendered at the bottom').toHaveCount(1, { timeout: 20000 })
    await newestTurn.click({ modifiers: ['Shift'] })

    const expectedRange = Array.from({ length: EXPECTED_GROUPS }, (_, offset) =>
      askIdOfGroup(ANCHOR_GROUP_INDEX + offset)
    )
    await page.waitForFunction(
      (expected: string[]) => {
        const selected = (window as any).store.getState().editMode?.selectedGroupIds ?? []
        return selected.length === expected.length && expected.every((id, index) => selected[index] === id)
      },
      expectedRange,
      { timeout: 20000 }
    )

    const rangeState = await page.evaluate(() => {
      const s = (window as any).store.getState().editMode
      return { selected: [...s.selectedGroupIds], anchor: s.anchorGroupId }
    })
    // Closed interval in authority order, both endpoints included, no gap.
    expect(rangeState.selected[0]).toBe(anchorAskId)
    expect(rangeState.selected[rangeState.selected.length - 1]).toBe(newestAskId)
    expect(rangeState.selected).toContain(middleAskId)
    expect(rangeState.anchor).toBe(anchorAskId)

    // The toolbar count covers the whole range, not only the rendered window.
    const toolbarCount = await page.evaluate(() => {
      const button = document.querySelector('[data-testid="edit-copy-btn"]')
      const bar = button?.parentElement?.parentElement
      const match = (bar?.textContent ?? '').match(/\d+/)
      return match ? Number(match[0]) : null
    })
    expect(toolbarCount, 'edit toolbar must report the whole range message count').toBe(EXPECTED_MESSAGES)

    // The rendered turns of the range are visibly outlined.
    const selectedTurnCount = await page.evaluate(() => document.querySelectorAll('.edit-turn-selected').length)
    expect(selectedTurnCount).toBeGreaterThan(0)

    // Ordinary click still replaces the whole range (plain selection unaffected).
    await newestTurn.click()
    const afterPlainClick = await page.evaluate(() => [...(window as any).store.getState().editMode.selectedGroupIds])
    expect(afterPlainClick).toEqual([newestAskId])

    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === false, undefined, {
      timeout: 15000
    })
  })

  test('an older page load keeps the edit selection, its anchor and the toolbar count', async ({ mainWindow }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'EDIT-MODE PAGING INTEGRATED UI: seed 30 user+answer turns but render/load only the newest 10 turns, enter real edit mode, click one rendered turn to select it, then page the real history toward older content with genuine wheel input until the production window read merges an older page (asserted by the loaded ID list growing — not by scroll position alone). Asserts the selection ids, the anchor id and the toolbar message count are unchanged by the merge, the selected turn is still rendered with its selected outline, and a following Shift-click on a newly loaded older turn still extends from the original anchor. No selection or window state is injected; only real clicks/scrolling are used.'
    })
    const page = mainWindow
    const GROUPS = 30
    const GROUP_MESSAGES = 2
    const TOTAL = GROUPS * GROUP_MESSAGES
    // Rendered/loaded window: the newest 10 turns only, so older history must be
    // paged in through the real append target.
    const INITIAL_DISPLAY = 20
    const INITIAL_GROUPS = INITIAL_DISPLAY / GROUP_MESSAGES
    const FIRST_INITIAL_GROUP = GROUPS - INITIAL_GROUPS
    const liveAssistantId = await prepareDisplayCountAndAssistant(page, INITIAL_DISPLAY)

    const topicId = `edit-paging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const name = `edit-paging ${topicId}`
    const blank = 'success'
    const messageIds: string[] = []
    const entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = []
    const stamp = '2026-01-01T00:00:00.000Z'
    for (let i = 0; i < TOTAL; i++) {
      const msgId = `${topicId}-msg-${pad(i, 5)}`
      const blockId = `${topicId}-block-${pad(i, 5)}`
      messageIds.push(msgId)
      const role = i % 2 === 0 ? 'user' : 'assistant'
      const msg: Record<string, unknown> = {
        id: msgId,
        topicId,
        role,
        assistantId: liveAssistantId,
        createdAt: stamp,
        updatedAt: stamp,
        status: blank,
        blocks: [blockId],
        sortOrder: i
      }
      if (role === 'assistant') {
        ;(msg as any).model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model' }
        ;(msg as any).modelId = 'mock-model'
        ;(msg as any).askId = messageIds[i - 1]
      }
      entries.push({
        message: msg,
        blocks: [
          {
            id: blockId,
            messageId: msgId,
            type: 'main_text',
            content: `paging filler ${pad(i, 5)} ${'scrollable older history row '.repeat(20)}`,
            status: blank,
            createdAt: stamp,
            updatedAt: stamp,
            sortOrder: 0
          }
        ]
      })
    }
    const askIdOfGroup = (groupIndex: number) => messageIds[groupIndex * GROUP_MESSAGES]
    const anchorGroupIndex = FIRST_INITIAL_GROUP + 6
    const anchorAskId = askIdOfGroup(anchorGroupIndex)
    const olderTargetIndex = 4
    const olderTargetAskId = askIdOfGroup(olderTargetIndex)
    const EXPECTED_GROUPS = anchorGroupIndex - olderTargetIndex + 1
    const EXPECTED_MESSAGES = EXPECTED_GROUPS * GROUP_MESSAGES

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
      { topicId, assistantId: liveAssistantId, name }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        const api = (window as any).api.chatDb as any
        const ensured = await api.ensureTopic({ topicId, assistantId, name })
        if (!ensured?.ok) return { ok: false, err: JSON.stringify(ensured) }
        const pasted = await api.pasteMessagesToTopic({ topicId, entries })
        if (!pasted?.ok) return { ok: false, err: JSON.stringify(pasted) }
        return { ok: true }
      },
      { topicId, assistantId: liveAssistantId, name, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopicAndWaitForBootstrap(page, topicId, INITIAL_DISPLAY)
    await ensureOverflow(page, topicId)

    const readLoadedIds = () =>
      page.evaluate(
        (tid: string) => [...((window as any).store.getState().messages?.messageIdsByTopic?.[tid] ?? [])],
        topicId
      ) as Promise<string[]>
    const readEditSelection = () =>
      page.evaluate(() => {
        const s = (window as any).store.getState().editMode
        const button = document.querySelector('[data-testid="edit-copy-btn"]')
        const bar = button?.parentElement?.parentElement
        const match = (bar?.textContent ?? '').match(/\d+/)
        return {
          selected: [...(s?.selectedGroupIds ?? [])],
          anchor: s?.anchorGroupId ?? null,
          toolbarCount: match ? Number(match[0]) : null
        }
      })

    const toggle = page.locator('[data-testid="edit-mode-toggle"]').first()
    await expect(toggle, 'edit-mode toggle must be visible').toBeVisible({ timeout: 15000 })
    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === true, undefined, {
      timeout: 15000
    })
    await page.waitForTimeout(400)

    // 1) Single-select a rendered turn with a real click.
    const anchorTurn = page.locator(`[data-testid="edit-turn"][data-turn-ask="${anchorAskId}"]`).first()
    await expect(anchorTurn, 'anchor turn must be rendered in the newest window').toHaveCount(1, { timeout: 20000 })
    await anchorTurn.click()
    await page.waitForFunction(
      (askId: string) => {
        const s = (window as any).store.getState().editMode
        return s?.anchorGroupId === askId && s?.selectedGroupIds?.length === 1 && s.selectedGroupIds[0] === askId
      },
      anchorAskId,
      { timeout: 15000 }
    )
    const beforePaging = await readEditSelection()
    expect(beforePaging).toEqual({ selected: [anchorAskId], anchor: anchorAskId, toolbarCount: GROUP_MESSAGES })
    const loadedBefore = await readLoadedIds()
    expect(loadedBefore.length).toBe(INITIAL_DISPLAY)
    expect(loadedBefore).not.toContain(olderTargetAskId)

    // 2) Page the real history toward older content with genuine wheel input
    //    until the production window read merges an older page.
    const box = await page.locator('#messages').first().boundingBox()
    if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    let loadedAfter: string[] = loadedBefore
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      await page.mouse.wheel(0, -900)
      await page.waitForTimeout(450)
      loadedAfter = await readLoadedIds()
      if (loadedAfter.length > loadedBefore.length) break
    }
    // Proof the older page really loaded through the window read — not scroll alone.
    expect(loadedAfter.length, 'an older page must be merged into the loaded projection').toBeGreaterThan(
      loadedBefore.length
    )
    // The selected turn must already be unaffected by the first merged page;
    // keep paging until the older target turn itself is loaded.
    const afterFirstPage = await readEditSelection()
    expect(afterFirstPage).toEqual(beforePaging)
    const targetDeadline = Date.now() + 30000
    while (!loadedAfter.includes(olderTargetAskId) && Date.now() < targetDeadline) {
      await page.mouse.wheel(0, -900)
      await page.waitForTimeout(450)
      loadedAfter = await readLoadedIds()
    }
    expect(loadedAfter, 'the older target turn must be loaded through paging').toContain(olderTargetAskId)
    console.log(
      '[E2E] edit-paging window growth',
      JSON.stringify({ loadedBefore: loadedBefore.length, loadedAfter: loadedAfter.length })
    )

    // 3) The merge is selection-neutral.
    const afterPaging = await readEditSelection()
    expect(afterPaging).toEqual(beforePaging)

    // 4) The selected turn is still rendered with its selected outline.
    await expect(anchorTurn, 'selected turn must stay rendered after the page merge').toHaveCount(1, {
      timeout: 20000
    })
    const anchorSelected = await page.evaluate((ask: string) => {
      const turn = document.querySelector(`[data-testid="edit-turn"][data-turn-ask="${ask}"]`)
      return !!turn && turn.classList.contains('edit-turn-selected')
    }, anchorAskId)
    expect(anchorSelected, 'selected turn must keep its selected outline').toBe(true)
    expect(await page.evaluate(() => document.querySelectorAll('.edit-turn-selected').length)).toBeGreaterThan(0)

    // 5) A Shift-click on a newly loaded older turn still extends from the
    //    original anchor.
    const olderTarget = page.locator(`[data-testid="edit-turn"][data-turn-ask="${olderTargetAskId}"]`).first()
    await expect(olderTarget, 'older turn must be rendered after the page merge').toHaveCount(1, { timeout: 20000 })
    await olderTarget.click({ modifiers: ['Shift'] })
    const expectedRange = Array.from({ length: EXPECTED_GROUPS }, (_, offset) =>
      askIdOfGroup(olderTargetIndex + offset)
    )
    await page.waitForFunction(
      (expected: string[]) => {
        const selected = (window as any).store.getState().editMode?.selectedGroupIds ?? []
        return selected.length === expected.length && expected.every((id, index) => selected[index] === id)
      },
      expectedRange,
      { timeout: 20000 }
    )
    const afterShift = await readEditSelection()
    expect(afterShift.anchor).toBe(anchorAskId)
    expect(afterShift.toolbarCount).toBe(EXPECTED_MESSAGES)

    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === false, undefined, {
      timeout: 15000
    })
  })
  test('message selection owns Mod+C/X/V/Z after composer focus, and clicking back preserves native text copy/paste', async ({
    mainWindow
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'EDIT-MODE SELECTION FOCUS INTEGRATED UI: seed two user+answer turns, enter real edit mode, focus the composer, select a turn with a real click, assert focus lands on the single non-Tab #messages selection root without scrolling, and press real Mod+C/X/V/Z to observe message-action toasts (Copied/Cut/Pasted/Undone). Then click back into the composer and prove real text copy/paste still works with no message toast. No dispatched actions or mocked handlers.'
    })
    const page = mainWindow
    const GROUPS = 2
    const GROUP_MESSAGES = 2
    const TOTAL = GROUPS * GROUP_MESSAGES
    const liveAssistantId = await prepareDisplayCountAndAssistant(page, 20)
    const topicId = `edit-focus-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const name = `edit-focus ${topicId}`
    const messageIds: string[] = []
    const entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = []
    const stamp = '2026-01-01T00:00:00.000Z'
    for (let i = 0; i < TOTAL; i++) {
      const msgId = `${topicId}-msg-${pad(i, 5)}`
      const blockId = `${topicId}-block-${pad(i, 5)}`
      messageIds.push(msgId)
      const role = i % 2 === 0 ? 'user' : 'assistant'
      const msg: Record<string, unknown> = {
        id: msgId,
        topicId,
        role,
        assistantId: liveAssistantId,
        createdAt: stamp,
        updatedAt: stamp,
        status: 'success',
        blocks: [blockId],
        sortOrder: i
      }
      if (role === 'assistant') {
        ;(msg as any).model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model' }
        ;(msg as any).modelId = 'mock-model'
        ;(msg as any).askId = messageIds[i - 1]
      }
      entries.push({
        message: msg,
        blocks: [
          {
            id: blockId,
            messageId: msgId,
            type: 'main_text',
            content: `focus seed ${pad(i, 5)}`,
            status: 'success',
            createdAt: stamp,
            updatedAt: stamp,
            sortOrder: 0
          }
        ]
      })
    }
    const askId = messageIds[0]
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
      { topicId, assistantId: liveAssistantId, name }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        const api = (window as any).api.chatDb as any
        const ensured = await api.ensureTopic({ topicId, assistantId, name })
        if (!ensured?.ok) return { ok: false, err: JSON.stringify(ensured) }
        const pasted = await api.pasteMessagesToTopic({ topicId, entries })
        if (!pasted?.ok) return { ok: false, err: JSON.stringify(pasted) }
        return { ok: true }
      },
      { topicId, assistantId: liveAssistantId, name, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopicAndWaitForBootstrap(page, topicId, TOTAL)

    const toggle = page.locator('[data-testid="edit-mode-toggle"]').first()
    await expect(toggle).toBeVisible({ timeout: 15000 })
    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === true, undefined, {
      timeout: 15000
    })
    await page.waitForFunction(
      () => document.getElementById('messages')?.getAttribute('data-message-selection-root') === 'true',
      undefined,
      { timeout: 15000 }
    )

    // The composer must genuinely own focus before the message gesture.
    const composer = page.locator('.inputbar textarea').first()
    await expect(composer).toBeVisible({ timeout: 15000 })
    await composer.click()
    await expect(composer, 'composer must start focused').toBeFocused()
    const scrollBefore = await getContainerScrollTop(page)

    const turn = page.locator(`[data-testid="edit-turn"][data-turn-ask="${askId}"]`).first()
    await expect(turn).toHaveCount(1, { timeout: 15000 })
    await turn.click()
    await page.waitForFunction(
      (id: string) => {
        const selected = (window as any).store.getState().editMode?.selectedGroupIds ?? []
        return selected.length === 1 && selected[0] === id
      },
      askId,
      { timeout: 15000 }
    )
    // Wait for the click-handoff settle: the root must not be released back
    // to the composer by the generic pointer-focus policy.
    await page.waitForFunction(() => document.activeElement?.id === 'messages', undefined, { timeout: 15000 })
    const focusState = await page.evaluate(() => {
      const root = document.getElementById('messages')
      return {
        activeId: document.activeElement?.id ?? null,
        rootAttr: root?.getAttribute('data-message-selection-root') ?? null,
        tabIndex: root?.tabIndex ?? null,
        scrollTop: root?.scrollTop ?? -1,
        descendantMarkers: document.querySelectorAll('#messages [data-message-selection-root]').length
      }
    })
    expect(focusState).toEqual({
      activeId: 'messages',
      rootAttr: 'true',
      tabIndex: -1,
      scrollTop: scrollBefore,
      descendantMarkers: 0
    })

    // Real keyboard input reaches the message-selection commands, not the
    // text-edit guard; user-visible toasts prove real actions ran.
    await page.keyboard.press('Meta+c')
    await expect(page.locator('.ant-message-notice').last()).toHaveText(/(Copied 2 message\(s\)|已复制 2)/, {
      timeout: 15000
    })
    await page.keyboard.press('Meta+x')
    await expect(page.locator('.ant-message-notice').last()).toHaveText(/(Cut 2 message\(s\)|已剪切 2)/, {
      timeout: 15000
    })
    await page.keyboard.press('Meta+v')
    await expect(page.locator('.ant-message-notice').last()).toHaveText(/(Pasted 2 message\(s\)|已粘贴 2)/, {
      timeout: 15000
    })
    await page.waitForFunction(
      () => ((window as any).store.getState().editMode?.selectedGroupIds ?? []).length === 0,
      undefined,
      { timeout: 15000 }
    )
    await page.keyboard.press('Meta+z')
    await expect(page.locator('.ant-message-notice').last()).toHaveText(/(Undone|已撤销)/, { timeout: 15000 })
    expect(await page.evaluate(() => document.activeElement?.id ?? null)).toBe('messages')
    expect(await getContainerScrollTop(page)).toBe(scrollBefore)

    // Clicking back into the real editor restores native text operations.
    await page.waitForFunction(() => document.querySelectorAll('.ant-message-notice').length === 0, undefined, {
      timeout: 20000
    })
    await composer.click()
    await expect(composer).toBeFocused()
    await composer.fill('')
    await page.keyboard.type('native text')
    await expect(composer).toHaveValue('native text')
    await page.keyboard.press('Meta+a')
    await page.keyboard.press('Meta+c')
    await page.keyboard.type('target: ')
    await page.keyboard.press('Meta+v')
    await expect(composer).toHaveValue('target: native text')
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => document.querySelectorAll('.ant-message-notice').length)).toBe(0)

    await toggle.click()
    await page.waitForFunction(() => (window as any).store.getState().editMode?.enabled === false, undefined, {
      timeout: 15000
    })
  })
  test('focus lifecycle: the mode owns the default region, explicit focus is never reclaimed', async ({
    mainWindow
  }) => {
    test.info().annotations.push({
      type: 'evidence-tier',
      description:
        'EDIT-MODE FOCUS LIFECYCLE INTEGRATED UI: real composer focus + Cmd+E enters edit mode and hands focus to #messages with zero selection (ArrowDown navigates; the handoff does not collapse the expanded island); the first Escape belongs to the expanded island (mode and selection stay, focus stays on the region), the next Escape clears the selection (mode stays), the last exits and returns focus to the collapsed island; a real toolbar click enters the same way and a keyboard exit returns to the island; exiting from an expanded island through Cmd+E returns focus to the textarea; real action-bar X exits: a collapsed island keeps its container, an expanded island stays expanded and keeps its textarea; an explicitly focused composer is never reclaimed on exit. No dispatched actions, no synthetic focus.'
    })
    const page = mainWindow
    const liveAssistantId = await prepareDisplayCountAndAssistant(page, 20)
    const topicId = `edit-focus-lifecycle-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const name = `edit-focus-lifecycle ${topicId}`
    const TOTAL = 6
    const stamp = '2026-01-01T00:00:00.000Z'
    const entries: Array<{ message: Record<string, unknown>; blocks: Array<Record<string, unknown>> }> = []
    for (let i = 0; i < TOTAL; i++) {
      const msgId = `${topicId}-msg-${pad(i, 5)}`
      const blockId = `${topicId}-block-${pad(i, 5)}`
      const role = i % 2 === 0 ? 'user' : 'assistant'
      const msg: Record<string, unknown> = {
        id: msgId,
        topicId,
        role,
        assistantId: liveAssistantId,
        createdAt: stamp,
        updatedAt: stamp,
        status: 'success',
        blocks: [blockId],
        sortOrder: i
      }
      if (role === 'assistant') {
        ;(msg as any).model = { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model' }
        ;(msg as any).modelId = 'mock-model'
        ;(msg as any).askId = `${topicId}-msg-${pad(i - 1, 5)}`
      }
      entries.push({
        message: msg,
        blocks: [
          {
            id: blockId,
            messageId: msgId,
            type: 'main_text',
            content: `focus lifecycle ${pad(i, 5)}`,
            status: 'success',
            createdAt: stamp,
            updatedAt: stamp,
            sortOrder: 0
          }
        ]
      })
    }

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
      { topicId, assistantId: liveAssistantId, name }
    )
    const persist = await page.evaluate(
      async ({ topicId, assistantId, name, entries }: any) => {
        const api = (window as any).api.chatDb as any
        const ensured = await api.ensureTopic({ topicId, assistantId, name })
        if (!ensured?.ok) return { ok: false, err: JSON.stringify(ensured) }
        const pasted = await api.pasteMessagesToTopic({ topicId, entries })
        if (!pasted?.ok) return { ok: false, err: JSON.stringify(pasted) }
        return { ok: true }
      },
      { topicId, assistantId: liveAssistantId, name, entries }
    )
    expect(persist.ok).toBe(true)
    await activateTopicAndWaitForBootstrap(page, topicId, TOTAL)

    const readFocusState = () =>
      page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null
        const island = document.getElementById('inputbar')
        const state = (window as any).store.getState()
        return {
          activeId: active?.id ?? null,
          activeTag: active?.tagName ?? null,
          inIsland: !!island && !!active && island.contains(active),
          islandCollapsed: island?.classList.contains('is-collapsed') ?? null,
          editEnabled: state.editMode?.enabled === true,
          selected: [...(state.editMode?.selectedGroupIds ?? [])]
        }
      })
    const waitMode = (enabled: boolean) =>
      page.waitForFunction((value: boolean) => (window as any).store.getState().editMode?.enabled === value, enabled, {
        timeout: 15000
      })
    const waitActiveId = (id: string) =>
      page.waitForFunction((value: string) => document.activeElement?.id === value, id, { timeout: 15000 })
    const waitSelectionCount = (count: number) =>
      page.waitForFunction(
        (value: number) => ((window as any).store.getState().editMode?.selectedGroupIds ?? []).length === value,
        count,
        { timeout: 15000 }
      )

    const toggle = page.locator('[data-testid="edit-mode-toggle"]').first()
    await expect(toggle, 'edit-mode toggle must be visible').toBeVisible({ timeout: 15000 })
    if ((await readFocusState()).editEnabled) {
      await toggle.click()
      await waitMode(false)
    }
    const waitIslandCollapsed = (collapsed: boolean) =>
      page.waitForFunction(
        (value: boolean) => document.getElementById('inputbar')?.classList.contains('is-collapsed') === value,
        collapsed,
        { timeout: 15000 }
      )
    const waitTextareaFocused = () =>
      page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA', undefined, { timeout: 15000 })

    // A. Composer focus (which expands the island) → Cmd+E: the mode's default
    // region takes focus with zero selection, so message navigation works
    // immediately, and the handoff does not collapse the expanded island.
    const composer = page.locator('.inputbar textarea').first()
    await expect(composer, 'composer must be visible').toBeVisible({ timeout: 15000 })
    await composer.click()
    await expect(composer, 'composer must start focused').toBeFocused()
    await page.keyboard.press('Meta+e')
    await waitMode(true)
    await waitActiveId('messages')
    expect((await readFocusState()).selected).toEqual([])
    expect((await readFocusState()).islandCollapsed, 'focus handoff must not collapse the expanded island').toBe(false)
    // Zero-selection arrow navigation selects the first group.
    await page.keyboard.press('ArrowDown')
    await waitSelectionCount(1)
    // Escape #1 belongs to the expanded island: it collapses, the mode and the
    // selection stay, and focus stays on the message region.
    await page.keyboard.press('Escape')
    await waitIslandCollapsed(true)
    let state = await readFocusState()
    expect(state.editEnabled, 'the first Escape collapses the island only').toBe(true)
    expect(state.activeId).toBe('messages')
    expect(state.selected).toHaveLength(1)
    // Escape #2 clears the selection, stays in the mode and keeps the region.
    await page.keyboard.press('Escape')
    await waitSelectionCount(0)
    state = await readFocusState()
    expect(state.editEnabled, 'a non-empty selection is cleared without leaving the mode').toBe(true)
    expect(state.activeId).toBe('messages')
    // Escape #3 leaves the mode and hands focus to the collapsed island.
    await page.keyboard.press('Escape')
    await waitMode(false)
    await waitActiveId('inputbar')
    expect((await readFocusState()).islandCollapsed).toBe(true)

    // B. A real toolbar click enters through the same default region; a
    // keyboard exit hands focus back to the collapsed island.
    await toggle.click()
    await waitMode(true)
    await waitActiveId('messages')
    await page.keyboard.press('Meta+e')
    await waitMode(false)
    await waitActiveId('inputbar')

    // C. Expanded island + message focus: leaving the mode hands focus back to
    // the textarea, which is the expanded island's own owner.
    await page.locator('#inputbar').click()
    await waitTextareaFocused()
    await page.keyboard.press('Meta+e')
    await waitMode(true)
    await waitActiveId('messages')
    expect((await readFocusState()).islandCollapsed).toBe(false)
    await page.keyboard.press('Meta+e')
    await waitMode(false)
    await waitTextareaFocused()

    // D. An explicitly focused composer is never reclaimed by the mode exit.
    await composer.click()
    await expect(composer).toBeFocused()
    await page.keyboard.press('Meta+e')
    await waitMode(true)
    await waitActiveId('messages')
    await composer.click()
    await expect(composer, 'an explicit composer click takes focus back while the mode is on').toBeFocused()
    await page.keyboard.press('Meta+e')
    await waitMode(false)
    await expect(composer, 'explicit composer focus survives the mode exit').toBeFocused()

    // E. Real action-bar X exits. The X unmounts with the mode, so the focused
    // node is removed and focus falls to body before the handoff runs. The
    // handoff owns the next focus move: a collapsed island keeps its container,
    // an expanded island stays expanded and keeps its textarea. A preparation
    // queued by the X pointer must not steal that handoff.
    const closeButton = page.locator('[data-testid="edit-close-btn"]').first()
    // Collapsed exit: the island is collapsed before entering the mode.
    await page.keyboard.press('Escape')
    await waitIslandCollapsed(true)
    await toggle.click()
    await waitMode(true)
    await waitActiveId('messages')
    await closeButton.click()
    await waitMode(false)
    await waitActiveId('inputbar')
    expect((await readFocusState()).islandCollapsed, 'a collapsed island stays collapsed').toBe(true)

    await page.locator('#inputbar').click()
    await waitTextareaFocused()
    await page.keyboard.press('Meta+e')
    await waitMode(true)
    await waitActiveId('messages')
    expect((await readFocusState()).islandCollapsed, 'the island must be expanded before the X click').toBe(false)
    await closeButton.click()
    await waitMode(false)
    await waitTextareaFocused()
    expect((await readFocusState()).islandCollapsed, 'an expanded island stays expanded').toBe(false)
  })
})
