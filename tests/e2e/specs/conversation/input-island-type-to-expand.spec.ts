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
import { ensureComposerExpanded } from '../../utils/composer'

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

async function topicMessageCount(page: import('@playwright/test').Page): Promise<number> {
  return page.evaluate(() => {
    const s = (window as any).store.getState()
    const topicId = s.messages?.currentTopicId
    return (s.messages?.messageIdsByTopic?.[topicId] ?? []).length as number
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

  test('collapse from island chrome hands focus to the editor; Tab can leave it', async ({ mainWindow }) => {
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

    // ── Tab leaves the collapsed editor and is never reclaimed ────────────
    await page.keyboard.press('Escape')
    await expect(island).toHaveClass(/is-collapsed/)
    await expect(textarea).toBeFocused()
    await page.keyboard.press('Tab')
    const afterTab = await readActive()
    expect(afterTab.isTextarea, 'Tab must leave the collapsed editor').toBe(false)
    expect(afterTab.insideIsland, 'Tab must leave the island').toBe(false)
    // Deterministic no-reclaim check: two frames later the owner is unchanged
    // (a reclaim would run synchronously in the collapse effect, not later).
    const afterFrames = await page.evaluate(
      () =>
        new Promise<string>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.activeElement?.tagName ?? 'NONE')))
        })
    )
    expect(afterTab.isBody, 'Tab must land on a real control').toBe(false)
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
})
