/**
 * Cold-start viewport — production regression (cold boot lands at bottom and stays there).
 *
 * Production contract: after a real close + same-profile relaunch, the
 * default topic's cold-boot window must settle at the physical bottom, and
 * late message growth must keep it at the bottom.
 *
 * Scenario:
 *   1. First launch seeds one tall topic (30 long messages) and activates it,
 *      so it is the only restart-default candidate.
 *   2. Real close + relaunchSameProfile against the SAME disposable profile,
 *      with NO clicks anywhere after relaunch.
 *   3. After app ready + redux-persist rehydrated + route window stable,
 *      assert the default topic is selected and the viewport sits at the
 *      physical bottom (distanceFromBottom <= 1).
 *   4. Append one real user message (mock provider); after settle, assert the
 *      content grew and the viewport is still at the bottom.
 */
import * as fs from 'fs'
import { expect, test } from '../../fixtures/electron.fixture'
import { getChatDbPath, getUserDataDir } from '../../fixtures/electron.fixture'
import { closeElectronWithExactCleanup } from '../../utils/electron-cleanup'
import { findProcessesByUserDataDir, terminateProcessesByUserDataDir } from '../../utils/process-cleanup'
import { relaunchSameProfile } from '../../utils/restart-electron-profile'
import { waitForAppReady } from '../../utils/wait-helpers'
import { activateTopic, letterMessageId, prepareAssistant, seedSourceTopic } from '../../utils/branch-route-setup'

const PERSIST_WIRE_KEY = 'persist:cherry-studio'
const TOTAL = 30
// Genuine cold-boot window: production default displayCount (10) latest rows.
const COLD_WINDOW = 10

interface ViewportSample {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  maxScrollTop: number
  distanceFromBottom: number
  rowCount: number
}

async function sampleViewport(page: import('@playwright/test').Page): Promise<ViewportSample> {
  return page.evaluate(() => {
    const el = document.getElementById('messages')
    const scrollTop = el ? el.scrollTop : NaN
    const scrollHeight = el ? el.scrollHeight : NaN
    const clientHeight = el ? el.clientHeight : NaN
    const maxScrollTop = scrollHeight - clientHeight
    return {
      scrollTop,
      scrollHeight,
      clientHeight,
      maxScrollTop,
      distanceFromBottom: maxScrollTop - scrollTop,
      rowCount: document.querySelectorAll('#messages [data-message-id]').length
    }
  })
}

async function waitPersistRehydrated(page: import('@playwright/test').Page): Promise<void> {
  await page.waitForFunction(
    (key: string) => {
      try {
        const wire = localStorage.getItem(key)
        if (!wire) return false
        const outer = JSON.parse(wire)
        const meta = typeof outer._persist === 'string' ? JSON.parse(outer._persist) : null
        return !!meta && meta.rehydrated === true
      } catch {
        return false
      }
    },
    PERSIST_WIRE_KEY,
    { timeout: 60000 }
  )
}

async function waitRouteWindowStable(
  page: import('@playwright/test').Page,
  topicId: string,
  atLeast: number
): Promise<void> {
  await page.waitForFunction(
    ({ tid, n }: { tid: string; n: number }) => {
      const s = (window as any).store.getState()
      const ids = s.messages?.messageIdsByTopic?.[tid]
      return (
        Array.isArray(ids) &&
        ids.length >= n &&
        s.messages?.loadingByTopic?.[tid] !== true &&
        ((s.messages?.pendingWindowReadsByTopic || {})[tid] ?? []).length === 0
      )
    },
    { tid: topicId, n: atLeast },
    { timeout: 60000 }
  )
  await page.waitForFunction(
    (n: number) => document.querySelectorAll('#messages [data-message-id]').length >= n,
    atLeast,
    {
      timeout: 60000
    }
  )
}

async function uiSendOneMessage(page: import('@playwright/test').Page, text: string): Promise<void> {
  const textarea = page.locator('.inputbar textarea, textarea[placeholder]').first()
  await textarea.waitFor({ state: 'visible', timeout: 15000 })
  await textarea.click()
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
    { selector: '.inputbar textarea, textarea[placeholder]', value: text }
  )
  await expect(textarea).toHaveValue(text, { timeout: 5000 })
  await textarea.press('Enter')
  await expect(textarea).toHaveValue('', { timeout: 10000 })
}

async function waitAssistantSettled(
  page: import('@playwright/test').Page,
  topicId: string,
  previousAssistantCount: number,
  timeout = 60000
): Promise<void> {
  await page.waitForFunction(
    ({ tid, prev }: { tid: string; prev: number }) => {
      const s = (window as any).store?.getState()
      if (!s) return false
      let count = 0
      for (const id of s.messages?.messageIdsByTopic?.[tid] || []) {
        if (s.messages.entities?.[id]?.role === 'assistant') count++
      }
      return count > prev
    },
    { tid: topicId, prev: previousAssistantCount },
    { timeout }
  )
  await page.waitForFunction(
    ({ tid }: { tid: string }) => {
      const s = (window as any).store?.getState()
      if (!s) return false
      if (s.messages?.loadingByTopic?.[tid]) return false
      const ids: string[] = s.messages?.messageIdsByTopic?.[tid] || []
      let latest: string | null = null
      for (let i = ids.length - 1; i >= 0; i--) {
        if (s.messages.entities?.[ids[i]]?.role === 'assistant') {
          latest = ids[i]
          break
        }
      }
      if (!latest) return false
      const msg = s.messages.entities[latest]
      if (msg.status !== 'success' && msg.status !== 'error') return false
      const blocks: string[] = msg.blocks || []
      if (blocks.length === 0) return false
      return blocks.every((bid: string) => {
        const b = s.messageBlocks?.entities?.[bid]
        return b && (b.status === 'success' || b.status === 'error')
      })
    },
    { tid: topicId },
    { timeout }
  )
}

async function waitScrollHeightSettled(page: import('@playwright/test').Page, timeout = 20000): Promise<void> {
  const deadline = Date.now() + timeout
  let last = -1
  let stableRuns = 0
  while (Date.now() < deadline) {
    const h: number = await page.evaluate(() => document.getElementById('messages')?.scrollHeight ?? -1)
    if (h === last) {
      stableRuns++
      if (stableRuns >= 3) return
    } else {
      stableRuns = 0
      last = h
    }
    await page.waitForTimeout(500)
  }
  throw new Error(`scrollHeight never settled (last=${last})`)
}

test.describe('cold-start default topic viewport', () => {
  test.skip(process.platform !== 'darwin', 'requires macOS disposable-profile Electron lane')
  test('cold boot lands at bottom and late growth stays at bottom', async ({
    mainWindow,
    electronApp,
    mockPort,
    ownedTmpRoot
  }) => {
    test.setTimeout(240000)
    const userDataDir = getUserDataDir()
    await waitForAppReady(mainWindow)
    const page = mainWindow

    const assistantId = await prepareAssistant(page, TOTAL)
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const topicId = `coldstart-${stamp}`
    await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: `Coldstart ${stamp}`,
      total: TOTAL,
      messageIdForIndex: (i: number) => letterMessageId(topicId, i),
      contentPrefix: 'coldstart-seed-',
      contentForIndex: (i: number) =>
        `coldstart seed ${String(i).padStart(5, '0')} ${'deterministic scrollable content '.repeat(60)}`
    })
    await activateTopic(page, topicId, TOTAL)

    const preCloseCurrent = await page.evaluate(() => (window as any).store.getState().messages?.currentTopicId ?? null)
    expect(preCloseCurrent, 'seeded topic must be active at close').toBe(topicId)

    const chatDbPath = getChatDbPath()
    expect(chatDbPath).not.toBeNull()
    await electronApp.close()
    // Real close + same-profile relaunch (restart helper, never hand-rolled).
    const relaunched = await relaunchSameProfile({ userDataDir, ownedTmpRoot, mockPort })
    try {
      const page2 = relaunched.page
      await waitForAppReady(page2)
      await waitPersistRehydrated(page2)
      // Rehydrated selection must already carry our topic before any click.
      const restoredCurrent = await page2.evaluate(
        () => (window as any).store.getState().messages?.currentTopicId ?? null
      )
      expect(restoredCurrent, 'restart must restore the seeded topic as default').toBe(topicId)

      // Pure cold-start: NO clicks anywhere after relaunch.
      await waitRouteWindowStable(page2, topicId, COLD_WINDOW)

      // Two samples ~1s apart prove settle.
      await page2.waitForTimeout(1500)
      const stable1 = await sampleViewport(page2)
      await page2.waitForTimeout(1000)
      const stable2 = await sampleViewport(page2)

      // Overflow precondition: the seeded tall topic must actually scroll.
      expect(stable2.maxScrollTop, 'cold-boot window must have scrollable overflow').toBeGreaterThan(200)
      // Cold boot must land at the physical bottom.
      expect(stable2.distanceFromBottom, 'cold-start stable viewport must sit at bottom').toBeLessThanOrEqual(1)
      expect(stable1.distanceFromBottom, 'cold-start viewport must be settled at bottom').toBeLessThanOrEqual(1)

      // Late growth: one genuine user send through the mock provider.
      const prevAssistant = await page2.evaluate((tid: string) => {
        const s = (window as any).store.getState()
        let n = 0
        for (const id of s.messages?.messageIdsByTopic?.[tid] || []) {
          if (s.messages.entities?.[id]?.role === 'assistant') n++
        }
        return n
      }, topicId)
      await uiSendOneMessage(page2, 'coldstart late growth probe message')
      await waitAssistantSettled(page2, topicId, prevAssistant)
      await waitRouteWindowStable(page2, topicId, COLD_WINDOW + 2)
      await waitScrollHeightSettled(page2)
      await page2.waitForTimeout(1000)
      const grown = await sampleViewport(page2)

      expect(grown.maxScrollTop, 'late growth must extend scrollable content').toBeGreaterThan(stable2.maxScrollTop)
      expect(grown.distanceFromBottom, 'viewport must stay at bottom after late growth').toBeLessThanOrEqual(1)
    } finally {
      await closeElectronWithExactCleanup(userDataDir, {
        close: () => relaunched.app.close(),
        findExactProcesses: findProcessesByUserDataDir,
        terminateExactProcesses: (profileDir) => terminateProcessesByUserDataDir(profileDir, null)
      })
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }

    expect(chatDbPath).not.toBeNull()
    expect(fs.existsSync(chatDbPath!)).toBe(true)
  })
})
