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

  it('Tab on a focused button is never suppressed', () => {
    installNativeKeyboardDefaultPolicy()
    document.body.innerHTML = '<button id="b">x</button>'
    const btn = document.getElementById('b')!
    btn.focus()

    const event = keydown({ key: 'Tab' })
    btn.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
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
      '<input id="i" /><div id="e" contenteditable="true"></div><div id="inputbar"><button id="t">x</button></div><button id="b">y</button>'
    expect(isEditableTarget(document.getElementById('i'))).toBe(true)
    expect(isEditableTarget(document.getElementById('e'))).toBe(true)
    expect(isEditableTarget(document.getElementById('b'))).toBe(false)
    expect(shouldReleasePointerFocus(document.getElementById('i'))).toBe(false)
    // The island root itself keeps focus; ordinary tool buttons inside the
    // island release like any other pointer-landed button.
    expect(shouldReleasePointerFocus(document.getElementById('inputbar'))).toBe(false)
    expect(shouldReleasePointerFocus(document.getElementById('t'))).toBe(true)
    expect(shouldReleasePointerFocus(document.getElementById('b'))).toBe(true)
    expect(shouldReleasePointerFocus(null)).toBe(false)
  })
})
