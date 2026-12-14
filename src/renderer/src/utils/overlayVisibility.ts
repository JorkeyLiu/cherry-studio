/**
 * Shared "is an overlay actually open" visibility contract.
 *
 * The input island and the central keyboard policy previously each carried an
 * identical copy of this predicate. Both only asked whether the overlay host
 * node itself had `display: none`, so a keepAlive settings dialog that stays
 * mounted after close — hidden only by an ancestor such as
 * `[data-settings-activity] { display: none !important }` — was read as an
 * open overlay and vetoed every collapse path.
 *
 * Visibility is therefore decided by the whole connected ancestor chain:
 * computed `display: none` anywhere from the host up to `<html>` makes the
 * host invisible. `getClientRects()` is deliberately not used: jsdom reports
 * zero rects for every element, which would make the contract untestable.
 * The legacy AntD hidden classes are still skipped explicitly (they are not
 * guaranteed to carry a stylesheet in test environments).
 *
 * Scope note: this selector list describes *overlay hosts* for visibility and
 * close-observer matching. It is deliberately distinct from the island's
 * `INTERACTIVE_OVERLAY_SELECTOR`, a broader `closest()` hit-test list that
 * also names wrappers/tooltips and the generic drawer. Unifying the hit-test
 * list would change outside-click/blur ownership and is a separate decision.
 */
export const OVERLAY_HOST_SELECTOR =
  '.ant-popover, .ant-dropdown, .ant-select-dropdown, .ant-picker-dropdown, .ant-modal-root, .ant-drawer-open, .topview-fullscreen-container'

const HIDDEN_OVERLAY_CLASS_SELECTOR = '.ant-popover-hidden, .ant-dropdown-hidden, .ant-select-dropdown-hidden'

function isEffectivelyVisible(element: HTMLElement): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (window.getComputedStyle(node).display === 'none') return false
  }
  return true
}

/** True only when a mounted overlay host is visibly rendered in the document. */
export function hasVisibleOverlay(): boolean {
  for (const node of document.querySelectorAll(OVERLAY_HOST_SELECTOR)) {
    if (!(node instanceof HTMLElement)) continue
    if (node.matches(HIDDEN_OVERLAY_CLASS_SELECTOR)) continue
    if (!isEffectivelyVisible(node)) continue
    return true
  }
  return false
}
