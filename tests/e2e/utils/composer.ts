/**
 * Input-island composer readiness (test-side only, no production change).
 *
 * The production composer (`src/renderer/src/pages/home/Inputbar/`) is a
 * dual-mode island (`useInputbarIsland` + `InputbarCore`):
 * - collapsed: `#inputbar` carries class `is-collapsed`; the chrome (tools,
 *   model row, toolbar) is `inert` + `aria-hidden` behind `opacity:0` with a
 *   ~0.1s collapse transition, while the real textarea stays mounted, exposed
 *   and editable (it is the keyboard target). A bare Playwright visibility
 *   check can therefore still pass during the collapse transition while the
 *   island is semantically collapsed.
 * - expanded: `is-collapsed` is gone, every `inert` layer is released, and the
 *   textarea is visible and editable.
 * The production-supported ways to expand are a real click on the `#inputbar`
 * container (the capsule overlay is purely visual with `pointer-events:none`),
 * real keyboard Space/Enter with no editable/overlay focus, or typing in the
 * already-focused editing surface (see `useInputbarIsland`).
 *
 * `ensureComposerExpanded` reproduces exactly that user path:
 * - readiness is ONE atomic DOM read (`isComposerExpandedReady`): container
 *   semantically expanded (no `is-collapsed`) AND textarea visible, enabled,
 *   editable, with no `inert` ancestor. A bare
 *   `isVisible()` early-return is deliberately NOT enough (collapse-transition
 *   false positive: proven by stream-continuity keystrokes landing on body).
 * - when not ready, expand through the real container click (or the real
 *   keyboard Enter fallback when the container is not hit-testable), then
 *   wait for atomic readiness.
 * - finally focus the real textarea with a real click (inside the island, so
 *   it never collapses — this is the necessary focus step) and re-confirm
 *   atomic readiness.
 *
 * It never touches styles/DOM directly, never fills while hidden, never uses
 * the store, and never sleeps: every wait is a bounded Playwright
 * actionability/waitForFunction gate. Call it immediately before any direct
 * textarea operation (click/fill/clear/pressSequentially/press).
 */
export const COMPOSER_TEXTAREA_SELECTOR = '.inputbar textarea, textarea[placeholder]'
export const COMPOSER_CONTAINER_SELECTOR = '#inputbar'

export interface ComposerSelectors {
  textareaSelector: string
  containerSelector: string
}

/**
 * Atomic composer readiness read, evaluated as ONE DOM snapshot.
 *
 * Pure DOM (only `document` + the passed selectors): it is serialized into
 * the page by Playwright, so it must not close over module state. Pass
 * selectors explicitly at every call site.
 */
export function isComposerExpandedReady(selectors: ComposerSelectors): boolean {
  const container = document.querySelector(selectors.containerSelector)
  if (!container) return false
  // InputbarCore adds .is-collapsed only while collapsed (the container no
  // longer carries role/aria-expanded: the real textarea is the keyboard
  // target). The aria-expanded read stays as a conservative guard in case a
  // collapsed affordance ever re-adds it.
  if (container.getAttribute('aria-expanded') === 'false') return false
  if (container.classList.contains('is-collapsed')) return false
  const el = document.querySelector(selectors.textareaSelector) as HTMLTextAreaElement | null
  if (!el || el.disabled || el.readOnly) return false
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  // Any inert ancestor would make focus() a no-op, so keystrokes would land on
  // body even when the textarea still has a rect.
  if (el.closest('[inert]')) return false
  return true
}

export async function ensureComposerExpanded(page: any, timeout = 15000): Promise<void> {
  const selectors: ComposerSelectors = {
    textareaSelector: COMPOSER_TEXTAREA_SELECTOR,
    containerSelector: COMPOSER_CONTAINER_SELECTOR
  }
  // Atomic semantic readiness — never a bare visibility early-return.
  const ready = await page.evaluate(isComposerExpandedReady, selectors)
  if (!ready) {
    // Collapsed island: expand through the production trigger, exactly as a
    // user would. Prefer the real container click; fall back to a real keyboard
    // Enter (the production collapsed-island shortcut) when the container is
    // not hit-testable (e.g. mid-transition).
    const container = page.locator(COMPOSER_CONTAINER_SELECTOR).first()
    if (await container.isVisible()) {
      await container.click()
    } else {
      await page.keyboard.press('Enter')
    }
    await page.waitForFunction(isComposerExpandedReady, selectors, { timeout })
  }
  // Focus the real textarea with a real click (inside the island, so it never
  // collapses), then re-confirm atomic readiness before the caller types.
  const textarea = page.locator(`${COMPOSER_CONTAINER_SELECTOR} textarea`).first()
  await textarea.click()
  await page.waitForFunction(isComposerExpandedReady, selectors, { timeout })
}
