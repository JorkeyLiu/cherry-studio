/**
 * Input-island composer readiness (test-side only, no production change).
 *
 * The production composer (`src/renderer/src/pages/home/Inputbar/`) is a
 * dual-mode island (`useInputbarIsland` + `InputbarCore`):
 * - collapsed: `#inputbar` carries `role="button"`, `aria-expanded="false"`,
 *   class `is-collapsed`; the expanded content (including the textarea) hides
 *   behind `aria-hidden` + `inert` + `opacity:0` with a ~0.1s collapse
 *   transition. A bare Playwright visibility check can therefore still pass
 *   during the collapse transition (the textarea keeps its rect while the
 *   island is already semantically collapsed) — typing at that moment lands
 *   on `body` instead of the draft.
 * - expanded: `role`/`aria-expanded` are removed, `is-collapsed` is gone,
 *   `inert` is removed, and the textarea is visible and editable.
 * The only production-supported ways to expand are a real click on the
 * `#inputbar` container (the single role=button target; the capsule overlay
 * is purely visual with `pointer-events:none`) or a real keyboard
 * Space/Enter with no editable/overlay focus (see `useInputbarIsland`).
 *
 * `ensureComposerExpanded` reproduces exactly that user path:
 * - readiness is ONE atomic DOM read (`isComposerExpandedReady`): container
 *   semantically expanded (no `aria-expanded="false"`, no `is-collapsed`)
 *   AND textarea visible, enabled, editable, with no `inert` ancestor. A bare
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
  // InputbarCore renders role="button" + aria-expanded="false" + .is-collapsed
  // only while collapsed; all three are removed once expanded.
  if (container.getAttribute('aria-expanded') === 'false') return false
  if (container.classList.contains('is-collapsed')) return false
  const el = document.querySelector(selectors.textareaSelector) as HTMLTextAreaElement | null
  if (!el || el.disabled || el.readOnly) return false
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  // Collapsed content carries `inert`: focus() is a no-op inside it, so
  // keystrokes land on body even when the textarea still has a rect.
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
