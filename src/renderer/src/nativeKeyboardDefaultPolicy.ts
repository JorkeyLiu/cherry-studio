/**
 * NativeKeyboardDefaultPolicy — the single central keyboard/focus policy.
 *
 * The application owns every keyboard interaction through its own existing
 * target/document/window handlers. This module adds no per-component wiring,
 * no registry, and no markers. It only observes each key event from a window
 * capture listener (which runs before any app handler) and arms a one-shot
 * window bubble finalizer for the same dispatch. The finalizer is appended
 * last, so it runs after all pre-existing window bubble handlers, and checks
 * `defaultPrevented`: an event the application consumed (via `preventDefault`,
 * e.g. Escape/⌘S/⌘E/clipboard/editor shortcuts) is left untouched; an event
 * nobody consumed gets `preventDefault()` to suppress the Electron/Chromium
 * native default (button Enter/Space activation, dropdown-library key nav,
 * page scroll, …).
 *
 * Preserved unconditionally: Tab/Shift+Tab focus navigation, IME composition
 * (isComposing/keyCode 229), every modifier combination (meta/ctrl/alt), and
 * all editing targets (input/textarea/select/contenteditable/CodeMirror/
 * ProseMirror). Nothing is stopped from propagating — app handlers always run.
 *
 * The same module owns the single pointer-focus release: a mouse/pointer tap
 * that leaves focus on a non-editable control (button, trigger, …) releases
 * it after click handling settles, so a stale trigger cannot swallow the next
 * Space/Enter. Keyboard (Tab) focus, editable/editor focus, programmatic
 * focus moves, focus on the input-island root itself, and focus inside an open
 * overlay are never touched, and the click itself is never cancelled.
 */

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"], .cm-editor, .ProseMirror'

const OVERLAY_HOST_SELECTOR =
  '.ant-popover, .ant-dropdown, .ant-select-dropdown, .ant-picker-dropdown, .ant-modal-root, .ant-drawer-open, .topview-fullscreen-container'

const INPUTBAR_ROOT_SELECTOR = '#inputbar'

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
  return true
}

type Uninstall = () => void
let installedCleanup: Uninstall | null = null

/**
 * Install the central policy once for the renderer root. Idempotent: later
 * calls return the same cleanup. The returned cleanup removes every listener
 * (used by tests; the production root never uninstalls).
 */
export function installNativeKeyboardDefaultPolicy(): Uninstall {
  if (installedCleanup) return installedCleanup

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
  // stopPropagation() by an app handler skips the finalizer (fail-open: the
  // native default proceeds, nothing breaks).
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
  window.addEventListener('pointerdown', onPointerDown, false)
  window.addEventListener('focusin', onFocusIn, false)
  window.addEventListener('click', onClickSettle, false)
  overlayObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style']
  })

  installedCleanup = () => {
    window.removeEventListener('keydown', onCaptureObserve, true)
    window.removeEventListener('keypress', onCaptureObserve, true)
    window.removeEventListener('keyup', onCaptureObserve, true)
    window.removeEventListener('pointerdown', onPointerDown, false)
    window.removeEventListener('focusin', onFocusIn, false)
    window.removeEventListener('click', onClickSettle, false)
    window.removeEventListener('keydown', onBubbleFinalize, false)
    window.removeEventListener('keypress', onBubbleFinalize, false)
    window.removeEventListener('keyup', onBubbleFinalize, false)
    overlayObserver.disconnect()
    pendingBubble.clear()
    installedCleanup = null
  }
  return installedCleanup
}

/** Test-only reset for the module singleton between isolated cases. */
export function __resetNativeKeyboardDefaultPolicyForTests(): void {
  if (installedCleanup) installedCleanup()
}
