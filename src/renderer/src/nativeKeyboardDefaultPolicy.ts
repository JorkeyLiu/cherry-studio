/**
 * NativeKeyboardDefaultPolicy — the single central keyboard/focus policy.
 *
 * The application owns every keyboard interaction through its own existing
 * target/document/window handlers. This module observes each key event from a
 * window capture listener (which runs before any app handler) and arms a
 * one-shot window bubble finalizer for the same dispatch. The finalizer is
 * appended last, so it runs after all pre-existing window bubble handlers, and
 * checks `defaultPrevented`: an event the application consumed (via
 * `preventDefault`, e.g. Escape/⌘S/⌘E/clipboard/editor shortcuts) is left
 * untouched; an event nobody consumed gets `preventDefault()` to suppress the
 * Electron/Chromium native default (button Enter/Space activation,
 * dropdown-library key nav, page scroll, …).
 *
 * Tab/Shift+Tab is the one key this policy denies by default: the application's
 * own renderer never lets the browser move focus on a plain Tab unless the
 * target declares an explicit Tab navigation scope or Tab feature (see the
 * declarative attributes below). IME composition (isComposing/keyCode 229) and
 * every modifier combination (meta/ctrl/alt) are preserved, and nothing is
 * stopped from propagating — app handlers always run.
 *
 * The same module owns the single pointer-focus release: a mouse/pointer tap
 * that leaves focus on a non-editable control (button, trigger, …) releases
 * it after click handling settles, so a stale trigger cannot swallow the next
 * Space/Enter. Keyboard (Tab) focus, editable/editor focus, programmatic
 * focus moves, focus on the input-island root itself, and focus inside an open
 * overlay are never touched, and the click itself is never cancelled.
 */

import { MESSAGE_SELECTION_ROOT_ATTRIBUTE } from '@renderer/utils/messageSelectionFocus'

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"], .cm-editor, .ProseMirror'

const OVERLAY_HOST_SELECTOR =
  '.ant-popover, .ant-dropdown, .ant-select-dropdown, .ant-picker-dropdown, .ant-modal-root, .ant-drawer-open, .topview-fullscreen-container'

const INPUTBAR_ROOT_SELECTOR = '#inputbar'

/**
 * Declarative Tab contract.
 *
 * - `data-tab-nav-group` marks a navigation scope container.
 * - `data-tab-nav-member` marks one explicit member of the nearest group;
 *   members cycle in DOM order (Tab forward, Shift+Tab backward).
 * - `data-tab-feature` marks an element whose Tab function is preserved: the
 *   owner's registered handler (see registerTabFeature) runs once, and the
 *   browser default is still denied afterwards.
 *
 * A path node that declares both attributes is a navigation owner (navigation
 * takes precedence on the same element); across the path the nearest declaring
 * node always wins, so a copy never falls through to another copy or a parent
 * scope.
 *
 * There is no component-category allowlist and no per-control tabIndex edit:
 * only these explicit declarations can own a Tab.
 */
export const TAB_NAV_GROUP_ATTRIBUTE = 'data-tab-nav-group'
export const TAB_NAV_MEMBER_ATTRIBUTE = 'data-tab-nav-member'
export const TAB_FEATURE_ATTRIBUTE = 'data-tab-feature'

export type TabOwner =
  | { kind: 'navigation'; member: HTMLElement; group: HTMLElement | null }
  | { kind: 'feature'; element: HTMLElement }

/** Synchronous Tab behavior of one declared feature element. */
export type TabFeatureHandler = (event: KeyboardEvent) => void

const tabFeatureHandlers = new WeakMap<HTMLElement, TabFeatureHandler>()
/** Plain Tab only: no window/browser modifier and no IME composition. */
export function isPlainTab(event: KeyboardEvent): boolean {
  return (
    event.key === 'Tab' &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.isComposing &&
    event.keyCode !== 229
  )
}

/**
 * Pure predicate: can this declared member be a navigation destination?
 * Dynamically hidden, disabled, inert or unmounted members are never targets.
 * Computed style is read so a CSS-hidden member is skipped in the real app;
 * jsdom cases model the same state through `hidden`/inline style/disabled.
 */
export function isEligibleTabNavigationTarget(element: HTMLElement): boolean {
  if (!element.isConnected) return false
  if (element.matches(':disabled, [aria-disabled="true"]')) return false
  if (element.matches('[hidden], [inert]') || element.closest('[hidden], [inert]')) return false
  const style = window.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

function nearestTabGroup(path: readonly EventTarget[], from: Element): HTMLElement | null {
  let inside = false
  for (const node of path) {
    if (node === from) inside = true
    if (!inside) continue
    if (node instanceof HTMLElement && node.hasAttribute(TAB_NAV_GROUP_ATTRIBUTE)) return node
  }
  return null
}

/**
 * Pure path resolver. The composed path (not the retargeted `event.target`)
 * decides the owner, so a shadow boundary cannot hide a declaration. The
 * nearest declaring node wins: one event has exactly one owner and never falls
 * through to another copy or a parent scope. Navigation wins over feature on
 * the same element.
 */
export function resolveTabOwner(path: readonly EventTarget[]): TabOwner | null {
  for (const node of path) {
    if (!(node instanceof HTMLElement)) continue
    if (node.hasAttribute(TAB_NAV_MEMBER_ATTRIBUTE)) {
      return { kind: 'navigation', member: node, group: nearestTabGroup(path, node) }
    }
    if (node.hasAttribute(TAB_FEATURE_ATTRIBUTE)) {
      return { kind: 'feature', element: node }
    }
  }
  return null
}

/**
 * Declare one feature element and register its Tab behavior. The handler runs
 * at most once per press, only when this element is the nearest owner on the
 * composed path. A declared element with no registered handler is denied and
 * runs nothing. Returns the cleanup that undeclares and unregisters it.
 */
export function registerTabFeature(element: HTMLElement, feature: string, handler: TabFeatureHandler): () => void {
  element.setAttribute(TAB_FEATURE_ATTRIBUTE, feature)
  tabFeatureHandlers.set(element, handler)
  return () => {
    if (tabFeatureHandlers.get(element) !== handler) return
    tabFeatureHandlers.delete(element)
    element.removeAttribute(TAB_FEATURE_ATTRIBUTE)
  }
}

/** The registered Tab behavior of one feature element, if any. */
export function resolveTabFeatureHandler(element: HTMLElement): TabFeatureHandler | null {
  return tabFeatureHandlers.get(element) ?? null
}

/**
 * Next eligible member in the same group, DOM order, wrapping. Members of a
 * nested group are excluded (they belong to their own nearest scope), and a
 * single eligible member yields no destination: the press is still denied but
 * focus never escapes the scope.
 */
export function nextTabNavigationTarget(
  member: HTMLElement,
  group: HTMLElement | null,
  backward: boolean
): HTMLElement | null {
  const root = group ?? member.parentElement
  if (!root) return null
  const members = Array.from(root.querySelectorAll<HTMLElement>(`[${TAB_NAV_MEMBER_ATTRIBUTE}]`)).filter(
    (candidate) => candidate.closest(`[${TAB_NAV_GROUP_ATTRIBUTE}]`) === root
  )
  const index = members.indexOf(member)
  if (index === -1) return null
  const step = backward ? -1 : 1
  for (let offset = 1; offset <= members.length; offset++) {
    const candidate = members[(((index + step * offset) % members.length) + members.length) % members.length]
    if (candidate === member) continue
    if (isEligibleTabNavigationTarget(candidate)) return candidate
  }
  return null
}

/**
 * Consume one plain Tab. The browser focus move is denied in every path by the
 * `finally` - including a feature handler that throws or calls
 * `stopPropagation`, so a handler can never reopen the default. The nearest
 * owner is resolved from the composed path: a navigation member moves focus
 * inside its own group; a feature runs its registered handler exactly once;
 * no owner (or an unregistered feature) runs nothing. `defaultPrevented` is
 * never read as proof that a feature consumed the key.
 */
function consumePlainTab(event: KeyboardEvent): void {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : event.target ? [event.target] : []
  const owner = resolveTabOwner(path)
  try {
    if (owner?.kind === 'navigation') {
      nextTabNavigationTarget(owner.member, owner.group, event.shiftKey)?.focus()
      return
    }
    if (owner?.kind === 'feature') {
      resolveTabFeatureHandler(owner.element)?.(event)
    }
  } finally {
    event.preventDefault()
  }
}

/** Keys whose unconsumed native default this policy suppresses. */
const SUPPRESSED_KEYS: ReadonlySet<string> = new Set([
  'Enter',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End'
])

function isSpaceKey(event: KeyboardEvent): boolean {
  return event.key === ' ' || event.key === 'Spacebar' || event.code === 'Space'
}

/** True when the event target (or the focused element) is a live text editor. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target instanceof HTMLElement && target.isContentEditable) return true
  return Boolean(target.closest(EDITABLE_SELECTOR))
}

function isEditableActive(): boolean {
  return isEditableTarget(document.activeElement)
}

/**
 * Pure predicate: should the central finalizer suppress this event's native
 * default? Returns false for everything the application consumed
 * (defaultPrevented) and for everything unconditionally preserved
 * (Tab/Escape/IME/modifiers/editable targets).
 */
export function shouldSuppressKeyboardDefault(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return false
  if (event.isComposing || event.keyCode === 229) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  if (event.key === 'Tab' || event.key === 'Escape' || event.key === 'Esc') return false
  if (!isSpaceKey(event) && !SUPPRESSED_KEYS.has(event.key)) return false
  const target = event.target instanceof Element ? event.target : null
  if (isEditableTarget(target) || isEditableActive()) return false
  return true
}

function hasOpenOverlay(): boolean {
  const nodes = document.querySelectorAll(OVERLAY_HOST_SELECTOR)
  for (const node of nodes) {
    if (
      node.classList.contains('ant-popover-hidden') ||
      node.classList.contains('ant-dropdown-hidden') ||
      node.classList.contains('ant-select-dropdown-hidden')
    ) {
      continue
    }
    if (node instanceof HTMLElement && window.getComputedStyle(node).display === 'none') {
      continue
    }
    return true
  }
  return false
}

/** Pure predicate: is this focusin target a releasable pointer-focus landing? */
export function shouldReleasePointerFocus(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (isEditableTarget(target)) return false
  // The collapsed island root itself is a keyboard-operable container
  // (tabIndex/role=button): keep its focus. Ordinary controls inside the
  // island (tool buttons, ...) release like any other pointer-landed button.
  if (target.matches(INPUTBAR_ROOT_SELECTOR)) return false
  // In edit mode the message list is the functional focus owner for message
  // gestures (tabIndex=-1, not a Tab stop): pointing a message hands focus here
  // so edit-mode clipboard keys belong to the selection instead of a previously
  // focused composer editor. The generic pointer-focus release must not blur
  // that deliberate landing.
  if (target.hasAttribute(MESSAGE_SELECTION_ROOT_ATTRIBUTE)) return false
  return true
}

type Uninstall = () => void
let installedCleanup: Uninstall | null = null

export interface NativeKeyboardDefaultPolicyOptions {
  /**
   * Install the pointer-focus release half of the policy (default true). A
   * renderer root with no input-island interaction model can opt out; the
   * keyboard half is always installed. The first install wins.
   */
  pointerFocusRelease?: boolean
}

/**
 * Install the central policy once for the renderer root. Idempotent: later
 * calls return the same cleanup. The returned cleanup removes every listener
 * (used by tests; the production root never uninstalls).
 */
export function installNativeKeyboardDefaultPolicy(options: NativeKeyboardDefaultPolicyOptions = {}): Uninstall {
  if (installedCleanup) return installedCleanup
  const { pointerFocusRelease = true } = options

  // Event types with an armed one-shot bubble finalizer. At most one pending
  // listener per type exists at any time: if a previous event never reached
  // the window bubble phase (an app handler called stopPropagation without
  // consuming it), its stale finalizer simply evaluates the next event of the
  // same type — the evaluation is stateless per event — then unregisters.
  const pendingBubble = new Set<string>()

  const onBubbleFinalize = (event: Event): void => {
    const keyEvent = event as KeyboardEvent
    window.removeEventListener(keyEvent.type, onBubbleFinalize, false)
    pendingBubble.delete(keyEvent.type)
    if (shouldSuppressKeyboardDefault(keyEvent)) {
      keyEvent.preventDefault()
    }
  }

  // Window capture runs before every app handler in the same dispatch, so the
  // finalizer appended here always lands behind the app's pre-existing window
  // bubble listeners and observes the post-handler `defaultPrevented` state.
  // For the ordinary keys below, stopPropagation() by an app handler skips the
  // finalizer (fail-open: the native default proceeds, nothing breaks). Plain
  // Tab is not part of that fail-open path: it is denied right here in capture.
  const onCaptureObserve = (event: Event): void => {
    const keyEvent = event as KeyboardEvent
    // Ordinary keys (Tab, characters, navigation, ...) switch to keyboard
    // modality: pointer focus may no longer be released on their behalf.
    // Escape is a dismissal (it closes a pointer-opened popover/overlay),
    // not keyboard input: it must not clear pointer ownership, so the
    // overlay-close observer can still release the trigger afterwards.
    if (keyEvent.key !== 'Escape' && keyEvent.key !== 'Esc') {
      pointerModality = false
    }
    if (keyEvent.type === 'keydown' && isPlainTab(keyEvent)) {
      // Deny before any target handler can run: stopPropagation later in the
      // dispatch cannot reopen the browser focus move. The same call moves
      // focus only for an explicit navigation declaration.
      consumePlainTab(keyEvent)
      return
    }
    if (keyEvent.defaultPrevented) return
    if (pendingBubble.has(keyEvent.type)) return
    pendingBubble.add(keyEvent.type)
    window.addEventListener(keyEvent.type, onBubbleFinalize, false)
  }

  // Pointer modality: only a mouse/pointer interaction may release focus.
  // Set on pointerdown; cleared by ordinary key events, never by Escape (see onCaptureObserve).
  let pointerModality = false
  const onPointerDown = (): void => {
    pointerModality = true
  }

  // Single-shot settle for the focus release plus one overlay-close observer.
  // No polling: the first check often runs while an AntD popover or menu is
  // still closing (React state and close animation have not committed yet).
  // While an overlay is genuinely open the release is skipped; the
  // MutationObserver below then releases exactly once when the overlay host
  // is removed or hidden. Any key press aborts via pointerModality.
  function tryRelease(el: HTMLElement | null): void {
    if (!pointerModality) return
    if (!el) return
    if (!el.isConnected) return
    if (document.activeElement !== el) return
    if (!shouldReleasePointerFocus(el)) return
    if (hasOpenOverlay()) return
    el.blur()
  }

  // Release pointer-landed non-editable focus after the pointer interaction
  // settles. Identity-pinned: if the application moved focus elsewhere in the
  // meantime (programmatic focus), the release is skipped.
  const onFocusIn = (event: Event): void => {
    if (!pointerModality) return
    const target = event.target
    if (!shouldReleasePointerFocus(target)) return
    const seen = target as HTMLElement
    window.setTimeout(() => tryRelease(seen), 0)
  }

  // Covers the close-after-click case: after a popover or menu closes, focus is
  // back on its (non-editable) trigger while no focusin fires. Runs after app
  // click handlers (window bubble). Never cancels the click itself. If an
  // overlay is still open at settle, the observer below handles the close.
  const onClickSettle = (): void => {
    if (!pointerModality) return
    window.setTimeout(() => {
      const active = document.activeElement
      if (!(active instanceof HTMLElement)) return
      if (active === document.body) return
      tryRelease(active)
    }, 0)
  }

  // Overlay-close observer: AntD removes (or hides) the overlay host after
  // close animations / React commits, potentially after the settle timeout
  // above already ran. This fires exactly once per close with no polling.
  // Handler is O(1): it bails on modality first, then only reacts to overlay
  // host removals or overlay host class/style changes.
  function isOverlayCloseMutation(mutation: MutationRecord): boolean {
    if (mutation.type === 'childList') {
      for (const node of mutation.removedNodes) {
        if (node instanceof HTMLElement) {
          if (node.matches(OVERLAY_HOST_SELECTOR)) return true
          if (node.querySelector(OVERLAY_HOST_SELECTOR)) return true
        }
      }
      return false
    }
    if (mutation.type === 'attributes') {
      const target = mutation.target
      if (target instanceof HTMLElement && target.matches(OVERLAY_HOST_SELECTOR)) return true
    }
    return false
  }

  const onOverlayMutations = (mutations: MutationRecord[]): void => {
    if (!pointerModality) return
    let closed = false
    for (const mutation of mutations) {
      if (isOverlayCloseMutation(mutation)) {
        closed = true
        break
      }
    }
    if (!closed) return
    if (hasOpenOverlay()) return
    const active = document.activeElement
    if (!(active instanceof HTMLElement)) return
    if (active === document.body) return
    tryRelease(active)
  }

  const overlayObserver = new MutationObserver(onOverlayMutations)

  window.addEventListener('keydown', onCaptureObserve, true)
  window.addEventListener('keypress', onCaptureObserve, true)
  window.addEventListener('keyup', onCaptureObserve, true)
  if (pointerFocusRelease) {
    window.addEventListener('pointerdown', onPointerDown, false)
    window.addEventListener('focusin', onFocusIn, false)
    window.addEventListener('click', onClickSettle, false)
    overlayObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style']
    })
  }

  installedCleanup = () => {
    window.removeEventListener('keydown', onCaptureObserve, true)
    window.removeEventListener('keypress', onCaptureObserve, true)
    window.removeEventListener('keyup', onCaptureObserve, true)
    window.removeEventListener('keydown', onBubbleFinalize, false)
    window.removeEventListener('keypress', onBubbleFinalize, false)
    window.removeEventListener('keyup', onBubbleFinalize, false)
    if (pointerFocusRelease) {
      window.removeEventListener('pointerdown', onPointerDown, false)
      window.removeEventListener('focusin', onFocusIn, false)
      window.removeEventListener('click', onClickSettle, false)
      overlayObserver.disconnect()
    }
    pendingBubble.clear()
    installedCleanup = null
  }
  return installedCleanup
}

/** Test-only reset for the module singleton between isolated cases. */
export function __resetNativeKeyboardDefaultPolicyForTests(): void {
  if (installedCleanup) installedCleanup()
}
