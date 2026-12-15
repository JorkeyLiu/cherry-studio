/**
 * Input island: the collapsed editing surface stays live.
 *
 * Production contract (`InputbarCore` + `useInputbarIsland`):
 * - While collapsed, the REAL textarea is mounted, exposed (never inside an
 *   `inert` / `aria-hidden` ancestor), focusable and editable. It is the same
 *   DOM node in every state; collapse/expand never remounts or replaces it.
 * - The plate expands on real editing intent (compositionstart / beforeinput /
 *   input) by un-hiding only. It never migrates the edit target, never
 *   re-focuses during a composition, and never replays a character.
 * - Collapsed Space / Enter only expand: draft untouched, nothing sent. While
 *   an IME composition owns the key they are not consumed.
 * - Other editors, content search and overlays keep their own keys.
 * - Escape / accepted send / a reading-area click leave the editing surface
 *   ready for the next input.
 *
 * Evidence tier: INTEGRATED via the standard fixture, disposable profile,
 * mock provider and the real Chromium input pipeline. The component tier
 * (`InputbarCore.island.test.tsx`) pins the same contract in jsdom.
 *
 * HONEST LIMIT: a CDP-synthesized composition (`Input.imeSetComposition`) is
 * NOT an OS input-method session. This spec proves the DOM/focus premises an
 * IME depends on (focus and node identity before the first key, stable across
 * composition updates until commit). It cannot prove real macOS pinyin
 * behavior; that needs manual verification.
 */
import { expect, test } from '../../fixtures/electron.fixture'
import { activateTopic, letterMessageId, prepareAssistant, seedSourceTopic } from '../../utils/branch-route-setup'
import { ensureComposerExpanded } from '../../utils/composer'
import { closeElectronWithExactCleanup } from '../../utils/electron-cleanup'
import { findProcessesByUserDataDir, terminateProcessesByUserDataDir } from '../../utils/process-cleanup'
import { relaunchSameProfile } from '../../utils/restart-electron-profile'

// Desktop search-in-chat shortcut (macOS-first platform scope; Ctrl elsewhere).
const SEARCH_IN_CHAT_SHORTCUT = process.platform === 'darwin' ? 'Meta+f' : 'Control+f'

const ISLAND_SELECTOR = '#inputbar'
const TEXTAREA_SELECTOR = '#inputbar textarea'

interface EditorProbe {
  collapsed: boolean
  activeTag: string
  activeIsTextarea: boolean
  editable: boolean
  value: string
  sameNode: boolean
  blurCount: number
}

/** Install a blur counter + node identity probe on the composer textarea. */
async function installEditorProbe(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => {
    const el = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    const probe = { node: el, blurCount: 0 }
    el.addEventListener('blur', () => {
      probe.blurCount += 1
    })
    ;(window as any).__editorProbe = probe
  })
}

async function readEditor(page: import('@playwright/test').Page): Promise<EditorProbe> {
  return page.evaluate(() => {
    const island = document.querySelector('#inputbar') as HTMLElement
    const el = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    const probe = (window as any).__editorProbe as { node: Element; blurCount: number } | undefined
    const active = document.activeElement
    return {
      collapsed: island.classList.contains('is-collapsed'),
      activeTag: active?.tagName ?? 'NONE',
      activeIsTextarea: active === el,
      editable: Boolean(el && el.isConnected && !el.disabled && !el.readOnly),
      value: el?.value ?? '',
      sameNode: probe ? probe.node === el : true,
      blurCount: probe?.blurCount ?? 0
    }
  })
}

async function collapseIsland(page: import('@playwright/test').Page): Promise<void> {
  const island = page.locator(ISLAND_SELECTOR)
  const collapsed = await island.evaluate((el) => el.classList.contains('is-collapsed'))
  if (!collapsed) {
    await page.keyboard.press('Escape')
  }
  await expect(island).toHaveClass(/is-collapsed/)
}

interface SyntheticPasteFile {
  name: string
  type: string
  bytes?: number[]
}

/**
 * Dispatch a paste carrying clipboard files. This is the real renderer
 * ClipboardEvent shape (React's onPaste -> PasteService), but it is NOT a
 * system clipboard round-trip: the OS clipboard is neither read nor written.
 * When `focusInputId` is set, an external input takes focus synchronously
 * after dispatch, before the asynchronous file storage completes.
 */
async function dispatchFilePaste(
  page: import('@playwright/test').Page,
  file: SyntheticPasteFile,
  options: { focusInputId?: string } = {}
): Promise<void> {
  await page.evaluate(
    ({ name, type, bytes, focusInputId }) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array(bytes ?? [1])], name, { type }))
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: data })
      const target = document.querySelector('#inputbar textarea') as HTMLTextAreaElement | null
      target?.dispatchEvent(event)
      if (focusInputId) {
        const input = document.createElement('input')
        input.id = focusInputId
        document.body.appendChild(input)
        input.focus()
      }
    },
    { ...file, ...options }
  )
}

async function topicMessageCount(page: import('@playwright/test').Page): Promise<number> {
  return page.evaluate(() => {
    const s = (window as any).store.getState()
    const topicId = s.messages?.currentTopicId
    return (s.messages?.messageIdsByTopic?.[topicId] ?? []).length as number
  })
}

interface DragLine {
  messageId: string
  startX: number
  endX: number
  y: number
}

/**
 * A single visible line of selectable text strictly inside ONE message body,
 * verified overlay-free at both drag endpoints. Cross-message ranges are
 * clamped by existing selection logic and are out of this scenario's scope.
 */
async function locateDragLine(page: import('@playwright/test').Page, messageId: string): Promise<DragLine> {
  await page.locator(`#messages [data-message-id="${messageId}"]`).first().scrollIntoViewIfNeeded()
  const result = await page.evaluate((id: string) => {
    const diagnostics: string[] = []
    const root = [...document.querySelectorAll('#messages [data-message-id]')].find(
      (el) => el.getAttribute('data-message-id') === id
    )
    if (!root) {
      diagnostics.push('message container not rendered')
      return { line: null, diagnostics }
    }
    const rootRect = root.getBoundingClientRect()
    diagnostics.push(
      `root ${Math.round(rootRect.left)},${Math.round(rootRect.top)} ${Math.round(rootRect.width)}x${Math.round(rootRect.height)}`
    )
    const reject = (reason: string) => {
      if (diagnostics.length < 10) diagnostics.push(reason)
    }
    for (const el of [...root.querySelectorAll('*')]) {
      // Selectable text runs are the elements whose own computed
      // `user-select` is `text`: the global canvas is `none` and message
      // markdown opts back in.
      const userSelect = getComputedStyle(el).userSelect
      if (userSelect !== 'text') {
        if (el.childNodes.length > 0) reject(`<${el.tagName.toLowerCase()}> user-select:${userSelect}`)
        continue
      }
      const textNode = [...el.childNodes].find(
        (node) => node.nodeType === 3 && (node.textContent ?? '').trim().length >= 8
      )
      if (!textNode) continue
      const range = document.createRange()
      range.setStart(textNode, 0)
      range.setEnd(textNode, Math.min((textNode.textContent ?? '').length, 30))
      const rect = range.getBoundingClientRect()
      // One text line, fully visible inside the window. Overlay safety is
      // proven separately by the hit test at both drag endpoints.
      if (rect.width < 60 || rect.height < 8 || rect.height > 40 || rect.top < 8) {
        reject(
          `<${el.tagName.toLowerCase()}> unusable line ${Math.round(rect.width)}x${Math.round(rect.height)}@${Math.round(rect.top)}`
        )
        continue
      }
      if (rect.bottom > window.innerHeight - 8) {
        reject(`<${el.tagName.toLowerCase()}> line below the viewport`)
        continue
      }
      const y = Math.round(rect.top + rect.height / 2)
      const startX = Math.round(rect.left + 3)
      const endX = Math.min(Math.round(rect.right - 4), startX + Math.round(rect.width * 0.6))
      if (endX - startX < 30) {
        reject(`<${el.tagName.toLowerCase()}> line too short`)
        continue
      }
      const owns = (x: number) => {
        const hit = document.elementFromPoint(x, y)
        if (!hit || !(hit === el || el.contains(hit))) return false
        return hit.closest('[data-message-id]') === root
      }
      if (!owns(startX) || !owns(endX)) {
        reject(`<${el.tagName.toLowerCase()}> endpoints covered by an overlay`)
        continue
      }
      return { line: { messageId: id, startX, endX, y }, diagnostics }
    }
    return { line: null, diagnostics }
  }, messageId)
  expect(result.line, `no draggable text line inside ${messageId}: ${result.diagnostics.join(' | ')}`).not.toBeNull()
  return result.line as DragLine
}

interface SelectionProbe {
  length: number
  collapsed: boolean
  activeIsTextarea: boolean
  activeTag: string
}

async function readSelection(page: import('@playwright/test').Page): Promise<SelectionProbe> {
  return page.evaluate(() => {
    const selection = window.getSelection()
    const textarea = document.querySelector('#inputbar textarea')
    const active = document.activeElement
    return {
      length: selection ? selection.toString().length : 0,
      collapsed: selection ? selection.isCollapsed : true,
      activeIsTextarea: active === textarea,
      activeTag: active?.tagName ?? 'NONE'
    }
  })
}

test.describe('Input island collapsed editing surface', () => {
  test('Space/Enter only expand; typing is kept; drafts and other owners survive', async ({ mainWindow }) => {
    const page = mainWindow
    const island = page.locator(ISLAND_SELECTOR)
    const textarea = page.locator(TEXTAREA_SELECTOR).first()

    await ensureComposerExpanded(page)
    await installEditorProbe(page)
    const initialMessageCount = await topicMessageCount(page)

    // ── Space while collapsed: expand only ────────────────────────────────
    await collapseIsland(page)
    // Premise of the whole contract: the real editor already owns focus and is
    // editable while the island reads as a capsule.
    let probe = await readEditor(page)
    expect(probe.activeIsTextarea, 'collapsed textarea must own focus').toBe(true)
    expect(probe.editable).toBe(true)

    await page.keyboard.press(' ')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('')
    await expect(textarea).toBeFocused()

    // ── Enter while collapsed: expand only, no send ───────────────────────
    await collapseIsland(page)
    await page.keyboard.press('Enter')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('')
    expect(await topicMessageCount(page)).toBe(initialMessageCount)

    // ── First printable character: kept, island expands ───────────────────
    await collapseIsland(page)
    await page.keyboard.type('h')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('h')
    await page.keyboard.type('ello')
    await expect(textarea).toHaveValue('hello')

    // ── Escape collapses and keeps the editing surface; typing continues ──
    await page.keyboard.press('Escape')
    await expect(island).toHaveClass(/is-collapsed/)
    probe = await readEditor(page)
    expect(probe.activeIsTextarea, 'Escape must not blur the editing surface').toBe(true)
    expect(probe.sameNode, 'collapse must not replace the textarea node').toBe(true)
    expect(probe.blurCount, 'no blur during the collapse animation').toBe(0)
    await page.keyboard.type('!')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('hello!')

    // ── Content search owns typing while it is open ───────────────────────
    await page.keyboard.press('Escape')
    await expect(island).toHaveClass(/is-collapsed/)
    await page.keyboard.press(SEARCH_IN_CHAT_SHORTCUT)
    const searchInput = page.locator('[data-testid="content-search-host"] input').first()
    await expect(searchInput).toBeVisible()
    await searchInput.click()
    await page.keyboard.type('zz')
    await expect(searchInput).toHaveValue('zz')
    await expect(island).toHaveClass(/is-collapsed/)
    probe = await readEditor(page)
    expect(probe.activeIsTextarea, 'open content search must keep its own focus').toBe(false)
    expect(probe.value).toBe('hello!')
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-testid="content-search-host"]')).toHaveCount(0)

    // ── Non-empty draft: Space/Enter expand only, never send ──────────────
    const draftBefore = 'hello!'
    const countBefore = await topicMessageCount(page)
    await collapseIsland(page)
    await page.keyboard.press(' ')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue(draftBefore)
    expect(await topicMessageCount(page)).toBe(countBefore)

    await collapseIsland(page)
    await page.keyboard.press('Enter')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue(draftBefore)
    expect(await topicMessageCount(page)).toBe(countBefore)

    // ── Accepted send collapses and keeps the surface ready ───────────────
    await page.keyboard.press('Enter')
    await expect(island).toHaveClass(/is-collapsed/, { timeout: 30000 })
    probe = await readEditor(page)
    expect(probe.activeIsTextarea, 'after send the next input must be ready').toBe(true)
    await page.keyboard.type('n')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('n')

    // ── Reading-area click re-prepares the surface ────────────────────────
    await page.keyboard.press('Escape')
    await expect(island).toHaveClass(/is-collapsed/)
    // Clicking the message canvas moves focus off the composer...
    await page.locator('#chat-main').click({ position: { x: 5, y: 5 } })
    // ...and pointer release restores the editing surface when nothing else
    // (another editor, a selection, an overlay) owns focus.
    await expect.poll(async () => (await readEditor(page)).activeIsTextarea, { timeout: 5000 }).toBe(true)
  })

  test('composition stays on one node and one focus owner from start to commit', async ({ mainWindow }) => {
    const page = mainWindow
    const island = page.locator(ISLAND_SELECTOR)
    const textarea = page.locator(TEXTAREA_SELECTOR).first()

    await ensureComposerExpanded(page)
    await collapseIsland(page)
    await installEditorProbe(page)
    const countBefore = await topicMessageCount(page)

    // Premise before the first key: focused, editable, same node.
    const before = await readEditor(page)
    expect(before.activeIsTextarea, 'textarea must already own focus before the first IME key').toBe(true)
    expect(before.editable).toBe(true)
    expect(before.collapsed).toBe(true)

    const client = await page.context().newCDPSession(page)
    try {
      // Composition updates: the island un-hides, but nothing about the edit
      // target changes.
      await client.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
      await expect(textarea).toHaveValue('ni')
      await expect(island).not.toHaveClass(/is-collapsed/)

      await client.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
      await expect(textarea).toHaveValue('nihao')

      let probe = await readEditor(page)
      expect(probe.sameNode, 'composition must not replace the textarea').toBe(true)
      expect(probe.activeIsTextarea, 'composition must not move focus').toBe(true)
      expect(probe.blurCount, 'no blur while the plate animates during composition').toBe(0)

      // IME-owned Enter/Space never send and never collapse.
      for (const key of ['Enter', ' '] as const) {
        await client.send('Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: 'Process',
          code: key === 'Enter' ? 'Enter' : 'Space',
          windowsVirtualKeyCode: 229,
          nativeVirtualKeyCode: 229
        })
        await client.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Process',
          code: key === 'Enter' ? 'Enter' : 'Space',
          windowsVirtualKeyCode: 229,
          nativeVirtualKeyCode: 229
        })
        await expect(island).not.toHaveClass(/is-collapsed/)
      }
      expect(await topicMessageCount(page), 'composing keys must never send').toBe(countBefore)

      // Commit.
      await client.send('Input.insertText', { text: '你好' })
      await expect(textarea).toHaveValue('你好')

      probe = await readEditor(page)
      expect(probe.sameNode, 'commit must stay on the same node').toBe(true)
      expect(probe.activeIsTextarea, 'commit must keep focus').toBe(true)
      expect(probe.blurCount, 'no blur across the whole composition').toBe(0)
      expect(await topicMessageCount(page)).toBe(countBefore)
    } finally {
      await client.detach()
    }
  })

  test('collapse from island chrome hands focus to the editor; Tab stays in the collapsed editor', async ({
    mainWindow
  }) => {
    const page = mainWindow
    const island = page.locator(ISLAND_SELECTOR)
    const textarea = page.locator(TEXTAREA_SELECTOR).first()
    const readActive = () =>
      page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null
        const islandEl = document.querySelector('#inputbar')
        return {
          tag: active?.tagName ?? 'NONE',
          closestTestId: active?.closest('[data-testid]')?.getAttribute('data-testid') ?? null,
          insideIsland: Boolean(active && islandEl?.contains(active)),
          isTextarea: active?.tagName === 'TEXTAREA',
          isBody: active === document.body
        }
      })

    await ensureComposerExpanded(page)
    await textarea.fill('')

    // ── Escape while a real chrome control owns focus ─────────────────────
    // A real button click focuses the model-selector trigger; its popover owns
    // the first Escape, the second one collapses the island while focus sits on
    // the trigger, which the collapse turns inert.
    const modelButton = page.getByTestId('mention-models-button')
    await modelButton.click()
    await expect(page.getByTestId('mention-models-popover')).toBeVisible()
    expect((await readActive()).insideIsland, 'the trigger must own focus').toBe(true)
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('mention-models-popover')).toBeHidden()

    await page.keyboard.press('Escape')
    await expect(island).toHaveClass(/is-collapsed/)
    // The stranded chrome focus must land on the same editing surface, not
    // body: the next typed key is kept.
    await expect(textarea).toBeFocused()
    await page.keyboard.type('a')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('a')

    // ── Send click handover: the same handoff on the direct-state path ────
    await textarea.fill('send me')
    const sendButton = page.getByTestId('send-message-button')
    await expect(sendButton).toBeEnabled()
    await sendButton.click()
    await expect(island).toHaveClass(/is-collapsed/, { timeout: 30000 })
    await expect(textarea).toBeFocused()
    await page.keyboard.type('b')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('b')

    // ── Tab in the collapsed editor is denied and never reclaimed ─────────
    await page.keyboard.press('Escape')
    await expect(island).toHaveClass(/is-collapsed/)
    await expect(textarea).toBeFocused()
    await page.keyboard.press('Tab')
    const afterTab = await readActive()
    expect(afterTab.isTextarea, 'Tab keeps focus in the collapsed editor').toBe(true)
    expect(afterTab.insideIsland, 'Tab never leaves the island').toBe(true)
    // Deterministic no-reclaim check: two frames later the owner is unchanged
    // (a reclaim would run synchronously in the collapse effect, not later).
    const afterFrames = await page.evaluate(
      () =>
        new Promise<string>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.activeElement?.tagName ?? 'NONE')))
        })
    )
    expect(afterFrames).toBe(afterTab.tag)

    // ── Real popover: owns focus while open, hands back when dismissed ────
    await textarea.click()
    await expect(island).not.toHaveClass(/is-collapsed/)
    await textarea.fill('')
    await modelButton.click()
    await expect(page.getByTestId('mention-models-popover')).toBeVisible()
    expect((await readActive()).isTextarea, 'an open popover owns focus, not the editor').toBe(false)
    await page.keyboard.type('q')
    await expect(textarea).toHaveValue('')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('mention-models-popover')).toBeHidden()
    // Dismissal neither collapses nor reopens the island, and the button is not
    // re-triggered: the popover stays hidden.
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(page.getByTestId('mention-models-popover')).toBeHidden()
    // The trigger may legitimately keep focus after AntD restores it on close;
    // the next Escape collapses the island and hands the editor back.
    // Collapsing hands the editing surface back; the next character is kept.
    await page.keyboard.press('Escape')
    await expect(island).toHaveClass(/is-collapsed/)
    await expect(textarea).toBeFocused()
    await page.keyboard.type('q')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('q')

    // ── Ordinary pointer button: action completes, no placeholder, ready ──
    await textarea.fill('')
    await page.evaluate(() => {
      const btn = document.createElement('button')
      btn.id = 'e2e-temp-button'
      btn.type = 'button'
      btn.textContent = 'temp'
      btn.style.cssText = 'position:fixed;top:120px;left:120px;z-index:99999'
      ;(window as any).__tempButtonClicks = 0
      btn.addEventListener('click', () => {
        ;(window as any).__tempButtonClicks += 1
      })
      document.body.appendChild(btn)
    })
    await page.locator('#e2e-temp-button').click()
    expect(await page.evaluate(() => (window as any).__tempButtonClicks), 'the button action must run').toBe(1)
    await expect(island).toHaveClass(/is-collapsed/)
    // No residual keyboard placeholder on the button: the editing surface is
    // ready and the next character is kept.
    await expect.poll(async () => (await readEditor(page)).activeIsTextarea, { timeout: 5000 }).toBe(true)
    expect(await page.evaluate(() => document.activeElement?.id ?? ''), 'button must not keep focus').not.toBe(
      'e2e-temp-button'
    )
    await page.keyboard.type('c')
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toHaveValue('c')
    await page.evaluate(() => document.getElementById('e2e-temp-button')?.remove())
  })
  /**
   * Startup readiness: restoring a NON-empty topic leaves the island collapsed
   * and prepares the real textarea without any pointer or keyboard input.
   * The first native character is kept and expands the plate; collapsed
   * Space/Enter only summon it. The empty-topic startup keeps its existing
   * expanded + focused behavior.
   */
  test('startup on a non-empty topic focuses the collapsed editor without input', async ({
    electronApp,
    mainWindow,
    mockPort,
    userDataDir,
    ownedTmpRoot
  }) => {
    const page = mainWindow
    const island = page.locator(ISLAND_SELECTOR)
    const textarea = page.locator(TEXTAREA_SELECTOR).first()

    // Empty-topic startup (existing behavior): expanded and ready, no input.
    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(textarea).toBeFocused()

    // Make the initial topic non-empty in the disposable profile's SQLite
    // authority, then relaunch the SAME disposable profile.
    const seed = await page.evaluate(() => {
      const state = (window as any).store.getState()
      const assistantId = state.assistants.assistants[0].id
      const topicId = state.messages.currentTopicId ?? state.assistants.assistants[0].topics[0].id
      return { assistantId, topicId }
    })
    expect(seed.topicId).toBeTruthy()
    const seeded = await page.evaluate(async ({ topicId, assistantId }: { topicId: string; assistantId: string }) => {
      const at = '2026-01-01T00:00:00.000Z'
      const entries = [0, 1].map((index) => {
        const messageId = `${topicId}-startup-msg-${index}`
        const blockId = `${topicId}-startup-block-${index}`
        const role = index === 0 ? 'user' : 'assistant'
        return {
          message: {
            id: messageId,
            topicId,
            role,
            assistantId,
            createdAt: at,
            updatedAt: at,
            status: 'success',
            blocks: [blockId],
            sortOrder: index,
            ...(role === 'assistant'
              ? { model: { id: 'mock-model', provider: 'mock-openai', name: 'Mock Model' }, modelId: 'mock-model' }
              : {})
          },
          blocks: [
            {
              id: blockId,
              messageId,
              type: 'main_text',
              content: `startup seed ${index}`,
              status: 'success',
              createdAt: at,
              updatedAt: at
            }
          ]
        }
      })
      try {
        const res = await (window as any).api.chatDb.pasteMessagesToTopic({ topicId, entries })
        return res?.ok === true ? { ok: true } : { ok: false, err: JSON.stringify(res) }
      } catch (error) {
        return { ok: false, err: error instanceof Error ? error.message : String(error) }
      }
    }, seed)
    expect(seeded.ok, `seed failed: ${(seeded as any).err}`).toBe(true)

    let relaunched: Awaited<ReturnType<typeof relaunchSameProfile>> | null = null
    try {
      await closeElectronWithExactCleanup(userDataDir, {
        close: () => electronApp.close(),
        findExactProcesses: findProcessesByUserDataDir,
        terminateExactProcesses: (profileDir) => terminateProcessesByUserDataDir(profileDir, null)
      })
      await new Promise((resolve) => setTimeout(resolve, 2000))

      // prepareComposer: false is the whole point: no click, no key, no
      // expansion helper runs before the startup state is observed.
      relaunched = await relaunchSameProfile({ userDataDir, ownedTmpRoot, mockPort, prepareComposer: false })
      const rpage = relaunched.page
      await rpage.waitForFunction(
        () => {
          const s = (window as any).store.getState()
          const topicId = s.messages?.currentTopicId
          return (s.messages?.messageIdsByTopic?.[topicId] ?? []).length >= 2
        },
        { timeout: 30000 }
      )
      const rIsland = rpage.locator(ISLAND_SELECTOR)
      const rTextarea = rpage.locator(TEXTAREA_SELECTOR).first()

      // Restored non-empty topic settles collapsed, and the real textarea owns
      // focus with no pointer/keyboard interaction at all.
      await expect(rIsland).toHaveClass(/is-collapsed/)
      await expect(rTextarea).toBeFocused()
      await expect(rTextarea).toHaveValue('')

      // First native character: kept, and only then the plate expands.
      await rpage.keyboard.type('h')
      await expect(rIsland).not.toHaveClass(/is-collapsed/)
      await expect(rTextarea).toHaveValue('h')

      // Collapsed Space/Enter only summon the island; the draft survives.
      for (const key of [' ', 'Enter'] as const) {
        await rpage.keyboard.press('Escape')
        await expect(rIsland).toHaveClass(/is-collapsed/)
        await rpage.keyboard.press(key)
        await expect(rIsland).not.toHaveClass(/is-collapsed/)
        await expect(rTextarea).toHaveValue('h')
      }

      // Typing continues after a collapse without any re-focus step.
      await rpage.keyboard.press('Escape')
      await rpage.keyboard.type('i')
      await expect(rTextarea).toHaveValue('hi')
    } finally {
      if (relaunched) {
        await closeElectronWithExactCleanup(userDataDir, {
          close: () => relaunched!.app.close(),
          findExactProcesses: findProcessesByUserDataDir,
          terminateExactProcesses: (profileDir) => terminateProcessesByUserDataDir(profileDir, null)
        })
      }
    }
  })

  /**
   * Text-selection gesture over the reading canvas (normal, non-edit mode).
   *
   * A press that is still down is a selection gesture: while the drag's first
   * frames still have a collapsed range, the native focus release must not be
   * answered by composer preparation, or the caret lands in the textarea and
   * the selection dies before it exists. The press is a lifetime, not a timer,
   * so the same protection covers a slow (paused after mousedown) and a direct
   * drag, on user and assistant message bodies alike. On release the unchanged
   * guards decide: a selection keeps focus, and a plain click on empty canvas
   * still re-prepares the editing surface.
   */
  test('a text drag on a message keeps its selection and never pulls focus into the composer', async ({
    mainWindow
  }) => {
    const page = mainWindow
    const island = page.locator(ISLAND_SELECTOR)

    const assistantId = await prepareAssistant(page, 20)
    const topicId = 'drag-selection-topic-00001'
    const messageIds = await seedSourceTopic(page, {
      assistantId,
      topicId,
      name: 'drag selection',
      total: 2,
      messageIdForIndex: (index) => letterMessageId(topicId, index),
      contentPrefix: 'drag selection ',
      contentForIndex: (index) =>
        `${index === 0 ? 'user' : 'assistant'} message body text, long enough that a single line can be dragged across`
    })
    await activateTopic(page, topicId, 2)

    await ensureComposerExpanded(page)
    await collapseIsland(page)
    await expect.poll(async () => (await readEditor(page)).activeIsTextarea, { timeout: 5000 }).toBe(true)

    /** Press, (optionally pause), drag across one line, release. */
    const dragAcross = async (line: DragLine, mode: 'slow' | 'direct') => {
      await page.mouse.move(line.startX, line.y)
      // The press must land on the message body itself, never on the hover
      // toolbar or any other overlay.
      const hit = await page.evaluate(
        ({ x, y }: { x: number; y: number }) => {
          const el = document.elementFromPoint(x, y)
          return el?.closest('[data-message-id]')?.getAttribute('data-message-id') ?? null
        },
        { x: line.startX, y: line.y }
      )
      expect(hit, 'the drag must start on the message body').toBe(line.messageId)

      await page.mouse.down()
      if (mode === 'slow') {
        // Two animation frames: the native focus release and its rAF have run,
        // while the press is still live and no range exists yet.
        await page.waitForTimeout(40)
        const duringPress = await readSelection(page)
        expect(duringPress.activeIsTextarea, 'a live press must not hand focus to the composer').toBe(false)
      }
      await page.mouse.move(line.endX, line.y, { steps: 6 })
      await page.mouse.up()
    }

    for (const role of ['user', 'assistant'] as const) {
      const messageId = messageIds[role === 'user' ? 0 : 1]
      for (const mode of ['slow', 'direct'] as const) {
        const round = `${role} message, ${mode} drag`

        // Pre-state each round: the collapsed island is ready, exactly like a
        // real conversation before the user drags over message text.
        await expect.poll(async () => (await readEditor(page)).activeIsTextarea, { timeout: 5000 }).toBe(true)

        const line = await locateDragLine(page, messageId)
        await dragAcross(line, mode)

        // The DOM text range survives the release and the composer did not
        // take focus back.
        await expect.poll(async () => (await readSelection(page)).length, { timeout: 3000 }).toBeGreaterThan(0)
        const afterRelease = await readSelection(page)
        expect(afterRelease.collapsed, `${round}: the selection must not be collapsed`).toBe(false)
        expect(afterRelease.activeIsTextarea, `${round}: the composer must not own focus`).toBe(false)
        await expect(island).toHaveClass(/is-collapsed/)

        // The real click-away: a genuine blank point below the last message
        // inside #messages. The browser does not collapse the range for a
        // press on that non-selectable canvas, so the release must dismiss
        // the untouched selection itself and re-prepare the editing surface.
        // No manual range clearing: the tested step is the whole sequence.
        const blankPoint = await page.evaluate(() => {
          const host = document.querySelector('#messages')
          const messagesEl = [...document.querySelectorAll('[data-message-id]')]
          if (!host || messagesEl.length === 0) return null
          const hostRect = host.getBoundingClientRect()
          const lastBottom = Math.max(...messagesEl.map((el) => el.getBoundingClientRect().bottom))
          for (let y = Math.ceil(lastBottom + 8); y < hostRect.bottom - 4; y += 4) {
            for (let x = Math.floor(hostRect.left + 16); x < hostRect.right - 16; x += 16) {
              const hit = document.elementFromPoint(x, y)
              if (
                hit &&
                host.contains(hit) &&
                !hit.closest('[data-message-id]') &&
                !hit.closest('textarea, button, input, select, a[href], [role="button"]')
              ) {
                return { x, y }
              }
            }
          }
          return null
        })
        expect(blankPoint, 'a blank point below the last message must exist').not.toBeNull()
        await page.mouse.click(blankPoint!.x, blankPoint!.y)
        await expect.poll(async () => (await readSelection(page)).length, { timeout: 5000 }).toBe(0)
        await expect.poll(async () => (await readEditor(page)).activeIsTextarea, { timeout: 5000 }).toBe(true)
      }
    }
  })
})

// Pasted attachments are a second editing-intent source: a stored file
// expands the plate (preview visible) and never moves focus. Unsupported
// pastes stay silent. The paste is a synthetic ClipboardEvent, not the OS
// clipboard.
test.describe('Input island pasted attachments', () => {
  test('a pasted attachment expands, shows its preview and keeps typing', async ({ mainWindow }) => {
    const page = mainWindow
    const island = page.locator(ISLAND_SELECTOR)
    const textarea = page.locator(TEXTAREA_SELECTOR).first()

    await ensureComposerExpanded(page)
    await collapseIsland(page)
    await installEditorProbe(page)
    await expect(textarea).toBeFocused()

    await dispatchFilePaste(page, { name: 'pasted-e2e.png', type: 'image/png' })

    await expect(island).not.toHaveClass(/is-collapsed/)
    await expect(page.locator('#inputbar [title*="pasted-e2e.png"]')).toBeVisible()
    const probe = await readEditor(page)
    expect(probe.sameNode, 'paste must not replace the textarea').toBe(true)
    expect(probe.activeIsTextarea, 'paste expansion must not move focus').toBe(true)
    expect(probe.blurCount, 'no blur while the attachment paste expands the plate').toBe(0)

    await page.keyboard.type('after paste')
    await expect(textarea).toHaveValue('after paste')
  })

  test('an unsupported pasted file does not expand the island', async ({ mainWindow }) => {
    const page = mainWindow
    const island = page.locator(ISLAND_SELECTOR)
    const textarea = page.locator(TEXTAREA_SELECTOR).first()

    await ensureComposerExpanded(page)
    await collapseIsland(page)
    await dispatchFilePaste(page, { name: 'pasted-e2e.exe', type: 'application/octet-stream' })

    await expect(island).toHaveClass(/is-collapsed/)
    await expect(page.locator('#inputbar').getByText('pasted-e2e.exe')).toHaveCount(0)
    await expect(textarea).toHaveValue('')
  })

  test('async attachment completion keeps an external focus owner', async ({ mainWindow }) => {
    const page = mainWindow
    const island = page.locator(ISLAND_SELECTOR)

    await ensureComposerExpanded(page)
    await collapseIsland(page)
    // The external input takes focus while the file is still being stored;
    // the completion below may only un-hide the plate.
    await dispatchFilePaste(
      page,
      { name: 'pasted-e2e-focus.png', type: 'image/png' },
      { focusInputId: 'e2e-paste-focus-owner' }
    )

    await expect(island).not.toHaveClass(/is-collapsed/)
    expect(await page.evaluate(() => document.activeElement?.id ?? '')).toBe('e2e-paste-focus-owner')
    await page.evaluate(() => document.getElementById('e2e-paste-focus-owner')?.remove())
  })
})
