/**
 * NativeKeyboardDefaultPolicy: central finalizer + pointer-focus release.
 *
 * Proves, within a single dispatch:
 * - app target/document/window handlers run first and untouched;
 * - an event the app consumed (preventDefault) is preserved as-is;
 * - an unconsumed default key (Space/Enter/arrows/…) is suppressed;
 * - Tab / IME / editable / modifier targets are preserved;
 * - a stopPropagation-without-consume app handler fails open (the native
 *   default proceeds; the finalizer never runs for that dispatch);
 * - only mouse/pointer-landed non-editable focus is released, after app
 *   click handling settles; keyboard/editable/overlay/programmatic focus
 *   is kept and the click itself is never cancelled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __resetNativeKeyboardDefaultPolicyForTests,
  installNativeKeyboardDefaultPolicy,
  isEditableTarget,
  isEligibleTabNavigationTarget,
  isPlainTab,
  nextTabNavigationTarget,
  registerTabFeature,
  resolveTabFeatureHandler,
  resolveTabOwner,
  shouldReleasePointerFocus,
  shouldSuppressKeyboardDefault
} from '../nativeKeyboardDefaultPolicy'

function keydown(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  return new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
}

function withComposing(event: KeyboardEvent): KeyboardEvent {
  Object.defineProperty(event, 'isComposing', { value: true })
  return event
}

beforeEach(() => {
  document.body.innerHTML = ''
  vi.useFakeTimers()
})

afterEach(() => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  __resetNativeKeyboardDefaultPolicyForTests()
  document.body.innerHTML = ''
})

describe('shouldSuppressKeyboardDefault (pure predicate)', () => {
  it('suppresses unconsumed Space/Enter/arrows on non-editable targets', () => {
    document.body.innerHTML = '<button id="b">x</button>'
    const target = document.getElementById('b')!
    for (const key of [' ', 'Enter', 'ArrowDown', 'ArrowUp', 'PageDown', 'Home', 'End']) {
      const event = keydown({ key })
      Object.defineProperty(event, 'target', { value: target })
      expect(shouldSuppressKeyboardDefault(event)).toBe(true)
    }
  })

  it('preserves events the app consumed via preventDefault', () => {
    const event = keydown({ key: ' ' })
    event.preventDefault()
    expect(shouldSuppressKeyboardDefault(event)).toBe(false)
  })

  it('preserves Tab, Escape, IME composition, and modifier combinations', () => {
    expect(shouldSuppressKeyboardDefault(keydown({ key: 'Tab' }))).toBe(false)
    expect(shouldSuppressKeyboardDefault(keydown({ key: 'Tab', shiftKey: true }))).toBe(false)
    expect(shouldSuppressKeyboardDefault(keydown({ key: 'Escape' }))).toBe(false)
    expect(shouldSuppressKeyboardDefault(withComposing(keydown({ key: ' ' })))).toBe(false)
    const legacyIme = keydown({ key: 'a' })
    Object.defineProperty(legacyIme, 'keyCode', { value: 229 })
    expect(shouldSuppressKeyboardDefault(legacyIme)).toBe(false)
    for (const mod of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      expect(shouldSuppressKeyboardDefault(keydown({ key: 's', ...mod }))).toBe(false)
      expect(shouldSuppressKeyboardDefault(keydown({ key: 'Enter', ...mod }))).toBe(false)
    }
  })

  it('preserves plain character keys and editing targets', () => {
    expect(shouldSuppressKeyboardDefault(keydown({ key: 'a' }))).toBe(false)
    document.body.innerHTML = '<input id="i" /><div id="e" contenteditable="true"></div>'
    for (const id of ['i', 'e']) {
      const el = document.getElementById(id)!
      const event = keydown({ key: ' ' })
      Object.defineProperty(event, 'target', { value: el })
      expect(shouldSuppressKeyboardDefault(event)).toBe(false)
    }
  })
})

describe('same-dispatch finalizer ordering (installed policy)', () => {
  it('app handlers run first; the finalizer suppresses only afterwards', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">x</button>'
    const btn = document.getElementById('b')!
    const order: string[] = []

    const targetHandler = (): void => {
      order.push('target')
    }
    const documentHandler = (): void => {
      order.push('document')
    }
    btn.addEventListener('keydown', targetHandler)
    document.addEventListener('keydown', documentHandler)
    // Registered after install: still runs before the same-dispatch finalizer.
    const windowHandler = (event: Event): void => {
      order.push('window-app')
      expect((event as KeyboardEvent).defaultPrevented).toBe(false)
    }
    window.addEventListener('keydown', windowHandler)
    try {
      const event = keydown({ key: ' ' })
      btn.dispatchEvent(event)

      expect(order).toEqual(['target', 'document', 'window-app'])
      // The one-shot bubble finalizer ran after every app handler.
      expect(event.defaultPrevented).toBe(true)
    } finally {
      btn.removeEventListener('keydown', targetHandler)
      document.removeEventListener('keydown', documentHandler)
      window.removeEventListener('keydown', windowHandler)
    }
  })

  it('an app-consumed event is preserved untouched', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">x</button>'
    const btn = document.getElementById('b')!
    const order: string[] = []

    const windowHandler = (event: Event): void => {
      order.push('window-app')
      ;(event as KeyboardEvent).preventDefault()
    }
    window.addEventListener('keydown', windowHandler)
    try {
      const event = keydown({ key: 'Escape' })
      btn.dispatchEvent(event)

      expect(order).toEqual(['window-app'])
      expect(event.defaultPrevented).toBe(true)
    } finally {
      window.removeEventListener('keydown', windowHandler)
    }
  })

  it('plain Tab on a focused button is denied in capture, before target handlers', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<button id="b">x</button>'
    const btn = document.getElementById('b')!
    btn.focus()
    const seen: boolean[] = []
    btn.addEventListener('keydown', (event) => seen.push(event.defaultPrevented))

    const event = keydown({ key: 'Tab' })
    btn.dispatchEvent(event)
    expect(seen, 'the target handler observes the already-denied default').toEqual([true])
    expect(event.defaultPrevented).toBe(true)
  })

  it('keyup Space default is suppressed for the same dispatch', () => {
    installNativeKeyboardDefaultPolicy()
    const event = new KeyboardEvent('keyup', { key: ' ', bubbles: true, cancelable: true })
    document.body.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })

  it('stopPropagation without consume fails open: the native default proceeds', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<div id="d">x</div>'
    const div = document.getElementById('d')!
    div.addEventListener('keydown', (event) => {
      event.stopPropagation()
    })

    const event = keydown({ key: ' ' })
    div.dispatchEvent(event)
    // The finalizer never ran for this dispatch — nothing crashed, and the
    // unconsumed native default is left alone (documented residual).
    expect(event.defaultPrevented).toBe(false)
  })
})

describe('Tab default deny and declarative navigation', () => {
  function dispatchTab(target: EventTarget, init: KeyboardEventInit = {}): KeyboardEvent {
    const event = keydown({ key: 'Tab', ...init })
    target.dispatchEvent(event)
    return event
  }

  function renderBars() {
    document.body.innerHTML = `
      <div id="barA" data-tab-nav-group="find">
        <input id="a1" data-tab-nav-member />
        <button id="arrow">arrow</button>
        <input id="a2" data-tab-nav-member />
      </div>
      <div id="barB" data-tab-nav-group="find">
        <input id="b1" data-tab-nav-member />
        <input id="b2" data-tab-nav-member />
      </div>`
    return {
      a1: document.getElementById('a1') as HTMLInputElement,
      a2: document.getElementById('a2') as HTMLInputElement,
      b1: document.getElementById('b1') as HTMLInputElement,
      b2: document.getElementById('b2') as HTMLInputElement
    }
  }

  it('classifies only unmodified, non-IME Tab as plain Tab', () => {
    expect(isPlainTab(keydown({ key: 'Tab' }))).toBe(true)
    expect(isPlainTab(keydown({ key: 'Tab', shiftKey: true }))).toBe(true)
    for (const mod of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(isPlainTab(keydown({ key: 'Tab', ...mod }))).toBe(false)
    }
    expect(isPlainTab(withComposing(keydown({ key: 'Tab' })))).toBe(false)
  })

  it('denies Tab even when the target stops propagation afterwards', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<button id="b">x</button>'
    const btn = document.getElementById('b')!
    btn.addEventListener('keydown', (event) => event.stopPropagation())
    expect(dispatchTab(btn).defaultPrevented).toBe(true)
  })

  it('never takes a modifier Tab or an IME-owned Tab', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<button id="b">x</button>'
    const btn = document.getElementById('b')!
    for (const mod of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(dispatchTab(btn, mod).defaultPrevented).toBe(false)
    }
    const composing = withComposing(keydown({ key: 'Tab' }))
    btn.dispatchEvent(composing)
    expect(composing.defaultPrevented).toBe(false)
  })

  it('runs the registered feature handler exactly once and still denies the browser default', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<input id="f" />'
    const input = document.getElementById('f') as HTMLInputElement
    let runs = 0
    registerTabFeature(input, 'shortcut-recording', () => runs++)
    const event = dispatchTab(input)
    expect(runs, 'the registered feature handler runs once').toBe(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it('denies a declared but unregistered feature without falling through to a parent owner', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<div id="p"><input id="f" data-tab-feature="recording" /></div>'
    const parent = document.getElementById('p') as HTMLDivElement
    const input = document.getElementById('f') as HTMLInputElement
    let parentRuns = 0
    registerTabFeature(parent, 'recording', () => parentRuns++)

    expect(resolveTabFeatureHandler(input)).toBeNull()
    const event = dispatchTab(input)
    expect(parentRuns, 'the nearest owner is unregistered: nothing runs').toBe(0)
    expect(event.defaultPrevented).toBe(true)
  })

  it('runs nothing once the feature declaration is cleaned up', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<input id="f" />'
    const input = document.getElementById('f') as HTMLInputElement
    let runs = 0
    const cleanup = registerTabFeature(input, 'recording', () => runs++)
    cleanup()

    expect(input.hasAttribute('data-tab-feature')).toBe(false)
    const event = dispatchTab(input)
    expect(runs).toBe(0)
    expect(event.defaultPrevented).toBe(true)
  })

  it('keeps the browser default denied even when the feature handler stops propagation', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<input id="f" />'
    const input = document.getElementById('f') as HTMLInputElement
    registerTabFeature(input, 'recording', (event) => event.stopPropagation())
    expect(dispatchTab(input).defaultPrevented).toBe(true)
  })

  it('keeps the browser default denied when the feature handler throws', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<input id="f" />'
    const input = document.getElementById('f') as HTMLInputElement
    registerTabFeature(input, 'recording', () => {
      throw new Error('boom')
    })
    // A listener exception is reported by the DOM as a cancelable window error
    // event; cancel it so the deliberate throw does not surface as an
    // unhandled error while the denial guarantee is still observed.
    const swallow = (event: ErrorEvent) => event.preventDefault()
    window.addEventListener('error', swallow)
    let event: KeyboardEvent | undefined
    try {
      expect(() => {
        event = dispatchTab(input)
      }).not.toThrow()
    } finally {
      window.removeEventListener('error', swallow)
    }
    expect(event?.defaultPrevented).toBe(true)
  })
  it('cycles a navigation scope forward and backward in DOM order, skipping non-members', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    const { a1, a2 } = renderBars()

    a1.focus()
    expect(dispatchTab(a1).defaultPrevented).toBe(true)
    expect(a2).toHaveFocus()
    dispatchTab(a2)
    expect(a1).toHaveFocus()
    dispatchTab(a1, { shiftKey: true })
    expect(a2).toHaveFocus()
  })

  it('never crosses into another copy of the same group name', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    const { a2, b1, b2 } = renderBars()

    b1.focus()
    dispatchTab(b1)
    expect(b2).toHaveFocus()
    expect(a2).not.toHaveFocus()
  })

  it('never crosses into a nested group from its parent scope', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = `
      <div id="outer" data-tab-nav-group="outer">
        <input id="o1" data-tab-nav-member />
        <div id="inner" data-tab-nav-group="inner">
          <input id="i1" data-tab-nav-member />
          <input id="i2" data-tab-nav-member />
        </div>
        <input id="o2" data-tab-nav-member />
      </div>`
    const o1 = document.getElementById('o1') as HTMLInputElement
    const o2 = document.getElementById('o2') as HTMLInputElement
    const i1 = document.getElementById('i1') as HTMLInputElement
    const i2 = document.getElementById('i2') as HTMLInputElement

    o1.focus()
    dispatchTab(o1)
    expect(o2).toHaveFocus()
    i1.focus()
    dispatchTab(i1)
    expect(i2).toHaveFocus()
  })

  it('never targets a dynamically hidden, disabled, styled-away or unmounted member', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    const { a1, a2 } = renderBars()

    for (const hide of [
      () => {
        a2.hidden = true
      },
      () => {
        a2.hidden = false
        a2.disabled = true
      },
      () => {
        a2.disabled = false
        a2.style.display = 'none'
      },
      () => {
        a2.style.display = ''
        a2.remove()
      }
    ]) {
      hide()
      a1.focus()
      const event = dispatchTab(a1)
      expect(event.defaultPrevented, 'the press is still denied').toBe(true)
      expect(document.activeElement, 'no destination means no jump').toBe(a1)
    }
  })

  it('resolves declarations through composedPath across a shadow boundary', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML =
      '<div data-tab-nav-group="s"><input id="s1" data-tab-nav-member /><input id="s2" data-tab-nav-member /></div>'
    const s1 = shadow.getElementById('s1') as HTMLInputElement
    const s2 = shadow.getElementById('s2') as HTMLInputElement

    s1.focus()
    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, composed: true, cancelable: true })
    s1.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(shadow.activeElement).toBe(s2)
  })

  it('filters ineligible members and resolves the nearest owner', () => {
    document.body.innerHTML = `
      <div id="g" data-tab-nav-group="g">
        <input id="m1" data-tab-nav-member />
        <input id="m2" data-tab-nav-member hidden />
        <input id="m3" data-tab-nav-member />
        <input id="f" data-tab-feature="recording" />
      </div>`
    const m1 = document.getElementById('m1') as HTMLInputElement
    const m2 = document.getElementById('m2') as HTMLInputElement
    const m3 = document.getElementById('m3') as HTMLInputElement
    const f = document.getElementById('f') as HTMLInputElement
    const group = document.getElementById('g') as HTMLElement

    expect(isEligibleTabNavigationTarget(m1)).toBe(true)
    expect(isEligibleTabNavigationTarget(m2)).toBe(false)
    const detached = document.createElement('input')
    detached.setAttribute('data-tab-nav-member', '')
    expect(isEligibleTabNavigationTarget(detached)).toBe(false)

    expect(nextTabNavigationTarget(m1, group, false)).toBe(m3)
    expect(nextTabNavigationTarget(m1, group, true)).toBe(m3)
    expect(resolveTabOwner([m1, group, document.body])).toEqual({
      kind: 'navigation',
      member: m1,
      group
    })
    expect(resolveTabOwner([f, group, document.body])).toEqual({ kind: 'feature', element: f })
  })
})

describe('pointer-focus release', () => {
  // jsdom has no PointerEvent: the policy only listens for the
  // `pointerdown` type, so a plain bubbling Event is faithful here.
  function pointerDownOn(target: Element): void {
    target.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
  }
  function focusInOn(target: Element): void {
    ;(target as HTMLElement).focus()
    target.dispatchEvent(new FocusEvent('focusin', { bubbles: true, cancelable: false }))
  }

  it('installs only the keyboard half when pointer-focus release is opted out', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    document.body.innerHTML = '<button id="b">trigger</button>'
    const btn = document.getElementById('b') as HTMLElement

    pointerDownOn(btn)
    focusInOn(btn)
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(btn)
  })

  it('releases pointer-landed focus on an ordinary button after settle', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">trigger</button>'
    const btn = document.getElementById('b') as HTMLElement

    pointerDownOn(btn)
    focusInOn(btn)
    expect(document.activeElement).toBe(btn)

    vi.runOnlyPendingTimers()
    expect(document.activeElement).not.toBe(btn)
  })

  it('keeps keyboard (Tab) focus, editable focus, and island-root focus, but releases island tool buttons', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML =
      '<button id="b">x</button><input id="i" /><div id="inputbar" tabindex="-1"><button id="tool">t</button></div>'
    const btn = document.getElementById('b') as HTMLElement
    const input = document.getElementById('i') as HTMLElement
    const island = document.getElementById('inputbar') as HTMLElement
    const tool = document.getElementById('tool') as HTMLElement

    // No pointerdown: Tab-landed focus is keyboard modality.
    focusInOn(btn)
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(btn)

    // Pointer tap into an editor is preserved.
    pointerDownOn(input)
    focusInOn(input)
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(input)

    // Pointer tap on the island root itself (collapsed keyboard-operable
    // container) is preserved.
    pointerDownOn(island)
    focusInOn(island)
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(island)

    // Pointer tap on an ordinary tool button inside the island releases.
    pointerDownOn(tool)
    focusInOn(tool)
    vi.runOnlyPendingTimers()
    expect(document.activeElement).not.toBe(tool)
  })

  it('keeps a non-Tab message-selection root focused after a pointer selection while preserving editor focus', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML =
      '<textarea id="composer">draft</textarea><div id="messages" tabindex="-1" data-message-selection-root="true"><div id="message">m</div><textarea id="inline-editor">edit</textarea></div>'
    const composer = document.getElementById('composer') as HTMLTextAreaElement
    const messages = document.getElementById('messages') as HTMLElement
    const message = document.getElementById('message') as HTMLElement
    const inlineEditor = document.getElementById('inline-editor') as HTMLTextAreaElement

    // The composer had focus after sending; a user message gesture hands focus
    // to the functional root, whose pointer landing must survive settle.
    composer.focus()
    expect(document.activeElement).toBe(composer)
    pointerDownOn(message)
    focusInOn(messages)
    expect(document.activeElement).toBe(messages)
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(messages)
    expect(messages.tabIndex).toBe(-1)

    // A real editor inside the root keeps its native focus and text selection.
    pointerDownOn(inlineEditor)
    focusInOn(inlineEditor)
    inlineEditor.setSelectionRange(1, 3)
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(inlineEditor)
    expect(inlineEditor.selectionStart).toBe(1)
    expect(inlineEditor.selectionEnd).toBe(3)
  })

  it('Escape preserves pointer modality: an overlay closed by Escape still releases the trigger', async () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">trigger</button><div class="ant-popover">menu</div>'
    const btn = document.getElementById('b') as HTMLElement

    pointerDownOn(btn)
    focusInOn(btn)
    // Overlay still open at settle: kept.
    vi.advanceTimersByTime(0)
    expect(document.activeElement).toBe(btn)
    // Escape dismissal (the popover hook closes on this): pointer ownership
    // is preserved, unlike ordinary keys.
    document.body.dispatchEvent(keydown({ key: 'Escape' }))
    // The overlay closes after Escape: the observer releases the trigger.
    document.querySelector('.ant-popover')!.remove()
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(document.activeElement).not.toBe(btn)
  })

  it.each([['Tab'], ['a'], ['ArrowDown']])(
    'ordinary key %s switches to keyboard modality and preserves focus',
    (key) => {
      installNativeKeyboardDefaultPolicy()
      document.body.innerHTML = '<button id="b">trigger</button>'
      const btn = document.getElementById('b') as HTMLElement

      pointerDownOn(btn)
      focusInOn(btn)
      document.body.dispatchEvent(keydown({ key }))
      vi.runOnlyPendingTimers()
      expect(document.activeElement).toBe(btn)
    }
  )

  it('skips release while an overlay is open and while focus moved programmatically', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">x</button><div class="ant-popover">menu</div>'
    const btn = document.getElementById('b') as HTMLElement

    pointerDownOn(btn)
    focusInOn(btn)
    // Overlay still open at settle: keep focus.
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(btn)

    // Programmatic move to an editor before settle: the production case
    // (expandAndFocus -> focusTextarea) is preserved via the editable guard.
    document.querySelector('.ant-popover')!.remove()
    const editor = document.createElement('input')
    editor.id = 'editor'
    document.body.appendChild(editor)
    pointerDownOn(btn)
    focusInOn(btn)
    editor.focus()
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(editor)
  })

  it('releases via the overlay-close observer when the overlay host is removed', async () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">trigger</button><div class="ant-popover">menu</div>'
    const btn = document.getElementById('b') as HTMLElement

    pointerDownOn(btn)
    focusInOn(btn)
    // First settle check runs while the overlay is still open: kept.
    vi.advanceTimersByTime(0)
    expect(document.activeElement).toBe(btn)
    // The overlay host is removed after settle already ran: no polling, the
    // observer releases exactly once on the removal mutation.
    document.querySelector('.ant-popover')!.remove()
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(document.activeElement).not.toBe(btn)
  })

  it('releases via the overlay-close observer when the overlay is hidden by class', async () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">trigger</button><div class="ant-popover">menu</div>'
    const btn = document.getElementById('b') as HTMLElement

    pointerDownOn(btn)
    focusInOn(btn)
    vi.advanceTimersByTime(0)
    expect(document.activeElement).toBe(btn)
    // AntD hide-by-class path: the host stays in the DOM but is no longer an
    // open overlay; the attribute mutation triggers the same release.
    document.querySelector('.ant-popover')!.classList.add('ant-popover-hidden')
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(document.activeElement).not.toBe(btn)
  })

  it('keeps focus while an overlay stays open, without touching focus', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">trigger</button><div class="ant-popover">menu</div>'
    const btn = document.getElementById('b') as HTMLElement

    pointerDownOn(btn)
    focusInOn(btn)
    vi.runOnlyPendingTimers()
    expect(document.activeElement).toBe(btn)
  })

  it('click-settle releases stale trigger focus after a popover closes, without cancelling the click', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="trigger">assistant</button>'
    const trigger = document.getElementById('trigger') as HTMLElement
    const clicks: string[] = []

    trigger.addEventListener('click', () => {
      clicks.push('app-click')
    })
    // The trigger kept focus after option-select closed the popover; no new
    // focusin fires for this stale focus.
    trigger.focus()
    pointerDownOn(trigger)
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))

    expect(clicks).toEqual(['app-click'])
    vi.runOnlyPendingTimers()
    expect(document.activeElement).not.toBe(trigger)
  })
})

describe('release predicates', () => {
  it('classifies editable, island-root, island tool, and ordinary targets', () => {
    document.body.innerHTML =
      '<input id="i" /><div id="e" contenteditable="true"></div><div id="inputbar"><button id="t">x</button></div><div id="messages" tabindex="-1" data-message-selection-root="true"><div id="message">m</div></div><button id="b">y</button>'
    expect(isEditableTarget(document.getElementById('i'))).toBe(true)
    expect(isEditableTarget(document.getElementById('e'))).toBe(true)
    expect(isEditableTarget(document.getElementById('b'))).toBe(false)
    expect(shouldReleasePointerFocus(document.getElementById('i'))).toBe(false)
    // The island root itself keeps focus; ordinary tool buttons inside the
    // island release like any other pointer-landed button.
    expect(shouldReleasePointerFocus(document.getElementById('inputbar'))).toBe(false)
    expect(shouldReleasePointerFocus(document.getElementById('messages'))).toBe(false)
    // Individual messages are neither Tab stops nor extra focus landings.
    expect(shouldReleasePointerFocus(document.getElementById('message'))).toBe(true)
    expect(shouldReleasePointerFocus(document.getElementById('t'))).toBe(true)
    expect(shouldReleasePointerFocus(document.getElementById('b'))).toBe(true)
    expect(shouldReleasePointerFocus(null)).toBe(false)
  })
})
