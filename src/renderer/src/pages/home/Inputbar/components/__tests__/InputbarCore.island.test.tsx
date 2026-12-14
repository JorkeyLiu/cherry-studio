/**
 * Dynamic Island dual-mode behavior for InputbarCore:
 * - Expanded -> collapsed capsule on outside click / blur / Escape (respecting
 *   internal controls, open overlays, IME composition, and ContentSearch).
 * - Collapsed capsule -> expanded composer on Space / Enter / capsule click
 *   without hijacking other inputs or editable elements. Ordinary
 *   non-editable button focus never blocks expansion.
 * - Draft text survives collapse/expand, and window focus never steals focus
 *   while collapsed.
 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  setExtensions: vi.fn(),
  setFiles: vi.fn(),
  handlePaste: vi.fn(),
  pasteOptions: {} as { onAttachmentAdded?: () => void },
  // Delayed composer work is queued rather than dropped: a test flushes it
  // after the render that carries the new text, like the real timer does.
  composerTimers: new Map<string, Array<() => void>>(),
  setTimeoutTimer: vi.fn((key: string, callback: () => void) => {
    const queue = mocks.composerTimers.get(key) ?? []
    queue.push(callback)
    mocks.composerTimers.set(key, queue)
    return () => {}
  }),
  // The main-process quote push reaches the composer only through the real
  // registered callback, so tests resolve the listener by channel.
  ipcListeners: new Map<string, (event: unknown, ...args: unknown[]) => void>()
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key })
  }
})

vi.mock('@renderer/store', () => ({
  useAppDispatch: () => mocks.dispatch,
  useAppSelector: (selector: (state: { editMode: { enabled: boolean } }) => unknown) =>
    selector({ editMode: { enabled: false } })
}))

vi.mock('@renderer/store/runtime', () => ({
  setSearching: vi.fn()
}))

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({
    sendMessageShortcut: 'Enter',
    fontSize: 14,
    pasteLongTextAsFile: false,
    pasteLongTextThreshold: 1500,
    enableSpellCheck: false
  })
}))

vi.mock('@renderer/hooks/useRuntime', () => ({
  useRuntime: () => ({ searching: false })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: mocks.setTimeoutTimer })
}))

vi.mock('@renderer/pages/home/Inputbar/context/InputbarToolsProvider', () => ({
  useInputbarToolsState: () => ({ files: [] }),
  useInputbarToolsDispatch: () => ({ setFiles: mocks.setFiles }),
  useInputbarToolsInternalDispatch: () => ({ setExtensions: mocks.setExtensions })
}))

vi.mock('@renderer/pages/home/Inputbar/hooks/usePasteHandler', () => ({
  usePasteHandler: (_text: string, _setText: unknown, options: { onAttachmentAdded?: () => void }) => {
    mocks.pasteOptions = options
    return { handlePaste: mocks.handlePaste }
  }
}))

vi.mock('@renderer/pages/home/Inputbar/hooks/useFileDragDrop', () => ({
  useFileDragDrop: () => ({
    handleDragEnter: vi.fn(),
    handleDragLeave: vi.fn(),
    handleDragOver: vi.fn(),
    handleDrop: vi.fn(),
    isDragging: false
  })
}))

vi.mock('@renderer/pages/home/Inputbar/registry', () => ({
  getInputbarConfig: () => ({ enableDragDrop: false })
}))

vi.mock('@renderer/components/TranslateButton', () => ({
  default: () => <div data-testid="translate-mock" />
}))

vi.mock('@renderer/pages/home/Inputbar/AttachmentPreview', () => ({
  default: () => null
}))

vi.mock('@renderer/pages/home/Inputbar/components/InputbarSettings', () => ({
  default: () => null
}))

vi.mock('@renderer/services/PasteService', () => ({
  default: {
    init: vi.fn(),
    registerHandler: vi.fn(),
    unregisterHandler: vi.fn(),
    setLastFocusedComponent: vi.fn(),
    getLastFocusedComponent: () => 'inputbar'
  }
}))

vi.mock('antd', async (importOriginal) => {
  const actual: any = await importOriginal<any>()
  return {
    ...actual,
    Tooltip: ({ children }: any) => <>{children}</>
  }
})

vi.mock('@ant-design/icons', () => ({
  HolderOutlined: () => <span data-testid="drag-handle-icon" />
}))

import {
  __resetNativeKeyboardDefaultPolicyForTests,
  installNativeKeyboardDefaultPolicy
} from '@renderer/nativeKeyboardDefaultPolicy'
import { LayoutCoordinatorProvider } from '@renderer/pages/home/layout/LayoutCoordinator'
import { TopicType } from '@renderer/types'
import { IpcChannel } from '@shared/IpcChannel'
import React, { useState } from 'react'

import { InputbarCore } from '../InputbarCore'

function StatefulIslandHarness({
  initialExpanded = true,
  initialText = 'draft text',
  focusSpy = vi.fn(),
  sendSpy = vi.fn()
}: {
  initialExpanded?: boolean
  initialText?: string
  focusSpy?: ReturnType<typeof vi.fn>
  sendSpy?: ReturnType<typeof vi.fn>
}) {
  const [expanded, setExpanded] = useState(initialExpanded)
  const [text, setText] = useState(initialText)
  const textareaRef = React.useRef<any>(null)
  // Production focusTextarea focuses the real editor; the spy counts calls and
  // the DOM focus keeps focus assertions faithful in jsdom.
  const focusTextarea = React.useCallback(() => {
    focusSpy()
    document.querySelector<HTMLTextAreaElement>('#inputbar textarea')?.focus()
  }, [focusSpy])
  return (
    <LayoutCoordinatorProvider>
      <div>
        <div data-testid="outside-canvas">messages area</div>
        <button type="button" data-testid="external-button">
          External Button
        </button>
        <input data-testid="external-input" defaultValue="" />
        {/* The portaled edit-mode action bar: its X exits the mode. */}
        <div data-testid="edit-mode-action-bar">
          <button type="button" data-testid="edit-close-btn">
            Close
          </button>
        </div>
        {/* Models Inputbar's accepted-send handover: the owner of the expanded
            state collapses the island directly, without the hook's collapse(). */}
        <button type="button" data-testid="handover-collapse" onClick={() => setExpanded(false)}>
          Handover
        </button>
        <InputbarCore
          scope={TopicType.Chat}
          text={text}
          onTextChange={setText}
          textareaRef={textareaRef}
          resizeTextArea={vi.fn()}
          focusTextarea={focusTextarea}
          height={undefined}
          onHeightChange={vi.fn()}
          supportedExts={[]}
          isLoading={false}
          onPause={vi.fn()}
          handleSendMessage={sendSpy}
          leftToolbar={
            <button type="button" data-testid="internal-tool-btn">
              Tool
            </button>
          }
          expanded={expanded}
          onExpandedChange={setExpanded}
        />
      </div>
    </LayoutCoordinatorProvider>
  )
}

beforeEach(() => {
  mocks.composerTimers.clear()
  mocks.ipcListeners.clear()
  mocks.handlePaste.mockReset()
  mocks.pasteOptions = {}
  ;(window as any).electron = {
    ipcRenderer: {
      on: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
        mocks.ipcListeners.set(channel, listener)
        return () => mocks.ipcListeners.delete(channel)
      })
    }
  }
  // jsdom lacks PointerEvent; motion's keyboard-press synthesis (whileTap +
  // focus) constructs one on Enter keydown. Shim it so focused-container
  // keyboard tests exercise the production path instead of throwing.
  if (typeof (window as any).PointerEvent === 'undefined') {
    ;(window as any).PointerEvent = class extends MouseEvent {
      constructor(type: string, params?: MouseEventInit) {
        super(type, params)
      }
    }
  }
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    cb(0)
    return 1
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
})

afterEach(() => {
  __resetNativeKeyboardDefaultPolicyForTests()
  vi.restoreAllMocks()
})

describe('InputbarCore Dynamic Island dual-mode behavior', () => {
  it('collapses when clicking outside the island and keeps draft text on re-expand', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={true} initialText="keep my draft" focusSpy={focusSpy} />)

    const island = document.getElementById('inputbar')!
    expect(island.classList.contains('is-collapsed')).toBe(false)

    // Clicking an internal toolbar button keeps the composer expanded.
    fireEvent.pointerDown(screen.getByTestId('internal-tool-btn'))
    fireEvent.pointerUp(screen.getByTestId('internal-tool-btn'))
    expect(island.classList.contains('is-collapsed')).toBe(false)

    // Clicking outside onto the message canvas collapses to capsule.
    fireEvent.pointerDown(screen.getByTestId('outside-canvas'))
    expect(island.classList.contains('is-collapsed')).toBe(true)

    // Clicking the container edge expands again and preserves draft text.
    fireEvent.click(island)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect((document.querySelector('#inputbar textarea') as HTMLTextAreaElement).value).toBe('keep my draft')
  })
  it('keeps the composer expanded when interacting with the edit-mode action bar', () => {
    render(<StatefulIslandHarness initialExpanded={true} />)
    const island = document.getElementById('inputbar')!
    expect(island.classList.contains('is-collapsed')).toBe(false)
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    act(() => textarea.focus())

    // The action bar's X exits the mode and hands focus back deliberately: its
    // pointerdown and its focus move are not an outside intent.
    const close = screen.getByTestId('edit-close-btn')
    fireEvent.pointerDown(close)
    act(() => close.focus())

    expect(island.classList.contains('is-collapsed')).toBe(false)
  })
  it('does not collapse on dismissal-driven blur to nowhere, but still collapses on focus moving outside', () => {
    render(<StatefulIslandHarness initialExpanded={true} />)
    const island = document.getElementById('inputbar')!
    expect(island.classList.contains('is-collapsed')).toBe(false)
    // Dismissal-driven trigger blur lands on body (focus released to
    // nowhere): not an intent to leave the composer, island stays expanded.
    const internal = screen.getByTestId('internal-tool-btn')
    internal.focus()
    internal.blur()
    expect(document.activeElement === document.body).toBe(true)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    // A real focus move to an outside element (e.g. Tab away) still collapses.
    internal.focus()
    const external = screen.getByTestId('external-button')
    external.focus()
    fireEvent.blur(internal)
    expect(island.classList.contains('is-collapsed')).toBe(true)
  })

  it('collapses on Escape when clear, but respects IME composition and open overlays', () => {
    render(<StatefulIslandHarness initialExpanded={true} />)
    const island = document.getElementById('inputbar')!

    // IME composing Escape does not collapse.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })
      )
    })
    expect(island.classList.contains('is-collapsed')).toBe(false)

    // Active ContentSearch blocks Escape collapse.
    const searchHost = document.createElement('div')
    searchHost.setAttribute('data-testid', 'content-search-host')
    document.body.appendChild(searchHost)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(island.classList.contains('is-collapsed')).toBe(false)
    searchHost.remove()

    // Plain Escape collapses.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
  })
  it('collapses on outside click and Escape with a mounted-but-hidden keepAlive modal', () => {
    render(<StatefulIslandHarness initialExpanded={true} />)
    const island = document.getElementById('inputbar')!

    const settingsActivity = document.createElement('div')
    settingsActivity.setAttribute('data-settings-activity', '')
    settingsActivity.style.display = 'none'
    const hiddenModal = document.createElement('div')
    hiddenModal.className = 'ant-modal-root'
    hiddenModal.style.display = 'block'
    settingsActivity.appendChild(hiddenModal)
    document.body.appendChild(settingsActivity)

    try {
      expect(hiddenModal.isConnected).toBe(true)
      expect(island.classList.contains('is-collapsed')).toBe(false)

      // The hidden modal must not veto the outside-click collapse.
      fireEvent.pointerDown(screen.getByTestId('outside-canvas'))
      expect(island.classList.contains('is-collapsed')).toBe(true)

      // Nor the Escape collapse after re-expanding.
      fireEvent.click(island)
      expect(island.classList.contains('is-collapsed')).toBe(false)
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(island.classList.contains('is-collapsed')).toBe(true)
    } finally {
      settingsActivity.remove()
    }
  })

  it('expands on Space or Enter when collapsed, without hijacking external inputs or overlays', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} focusSpy={focusSpy} />)
    const island = document.getElementById('inputbar')!
    expect(island.classList.contains('is-collapsed')).toBe(true)

    // External input holds focus -> Space does NOT expand.
    const extInput = screen.getByTestId('external-input')
    extInput.focus()
    act(() => {
      extInput.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)

    // Ordinary non-editable button focus never blocks the island: Space
    // expands even while the button holds focus (the pointer-focus release
    // normally clears such focus first; the island must not depend on that).
    const extBtn = screen.getByTestId('external-button')
    extBtn.focus()
    const buttonSpaceEvent = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true })
    act(() => {
      extBtn.dispatchEvent(buttonSpaceEvent)
    })
    expect(buttonSpaceEvent.defaultPrevented).toBe(true)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    // Collapse again; Enter on the same focused button also expands.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)

    extBtn.focus()
    const buttonEnterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    act(() => {
      extBtn.dispatchEvent(buttonEnterEvent)
    })
    expect(buttonEnterEvent.defaultPrevented).toBe(true)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(2)

    // Collapse again; an open overlay blocks expansion.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)

    const overlayHost = document.createElement('div')
    overlayHost.className = 'ant-popover'
    document.body.appendChild(overlayHost)
    const overlaySpaceEvent = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true })
    act(() => {
      window.dispatchEvent(overlaySpaceEvent)
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    overlayHost.remove()

    // Focus returns to body -> Space expands and prevents default scroll.
    ;(document.activeElement as HTMLElement | null)?.blur()
    const spaceEvent = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true })
    act(() => {
      window.dispatchEvent(spaceEvent)
    })
    expect(spaceEvent.defaultPrevented).toBe(true)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(3)

    // Collapse again, then Enter expands.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    // Focus returns to nowhere -> Enter expands.
    ;(document.activeElement as HTMLElement | null)?.blur()

    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    act(() => {
      window.dispatchEvent(enterEvent)
    })
    expect(enterEvent.defaultPrevented).toBe(true)
    expect(island.classList.contains('is-collapsed')).toBe(false)
  })

  it('prepares the editing surface on window focus while collapsed, but never steals owned focus', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} focusSpy={focusSpy} />)
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)

    // Unowned focus (body): the collapsed editing surface is prepared so the
    // first key, including the first IME key, lands natively in the textarea.
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(focusSpy).toHaveBeenCalledTimes(1)

    // An external editor owns focus: never stolen.
    screen.getByTestId('external-input').focus()
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(focusSpy).toHaveBeenCalledTimes(1)
    hasFocus.mockRestore()
  })

  it('collapsed island: container is the click target, the real textarea is the keyboard target', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} focusSpy={focusSpy} />)
    const island = document.getElementById('inputbar')!
    // No button role on an ancestor of a focusable textbox: the collapsed
    // island is not an ARIA button wrapping an editor.
    expect(island.hasAttribute('role')).toBe(false)
    expect(island.hasAttribute('aria-expanded')).toBe(false)
    // Root-cause guard: the container clips without becoming a scroll
    // container, so no scrollTop state can shift the absolute capsule.
    expect(getComputedStyle(island).overflow).toBe('clip')

    const capsule = screen.getByTestId('inputbar-capsule')
    expect(capsule.hasAttribute('role')).toBe(false)
    // -1 keeps the purely visual overlay out of the Tab order.
    expect(capsule.getAttribute('tabindex')).toBe('-1')
    expect(capsule.getAttribute('aria-hidden')).toBe('true')

    // The real textarea is the keyboard entry point: focusable, Tab-navigable,
    // and never inside an inert/aria-hidden ancestor while it can hold focus.
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    expect(textarea.closest('[inert]')).toBeNull()
    expect(textarea.closest('[aria-hidden="true"]')).toBeNull()
    expect(textarea.tabIndex).toBe(0)
    textarea.focus()
    expect(document.activeElement).toBe(textarea)

    fireEvent.click(island)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    // Already focused: expansion never re-focuses (a redundant focus can reset
    // an IME).
    expect(focusSpy).not.toHaveBeenCalled()
  })

  it('expands via the editing surface Space/Enter, consumed before send/newline', () => {
    const focusSpy = vi.fn()
    const sendSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} initialText="draft" focusSpy={focusSpy} sendSpy={sendSpy} />)
    const island = document.getElementById('inputbar')!
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    textarea.focus()

    // Capture-phase guard preventDefaults before the textarea's send handler.
    expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(false)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(sendSpy).not.toHaveBeenCalled()
    expect(textarea.value).toBe('draft')
    expect(focusSpy).not.toHaveBeenCalled()

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    // Focus survives the collapse: the editing surface stays the owner.
    expect(document.activeElement).toBe(textarea)

    expect(fireEvent.keyDown(textarea, { key: ' ' })).toBe(false)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(textarea.value).toBe('draft')
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('expanded container drops its button semantics and textarea clicks do not re-expand', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={true} focusSpy={focusSpy} />)
    const island = document.getElementById('inputbar')!
    expect(island.hasAttribute('role')).toBe(false)
    expect(island.tabIndex).toBe(-1)
    expect(island.hasAttribute('aria-expanded')).toBe(false)

    fireEvent.click(document.querySelector('#inputbar textarea') as HTMLTextAreaElement)
    expect(focusSpy).not.toHaveBeenCalled()
    expect(island.classList.contains('is-collapsed')).toBe(false)
  })

  it('collapsed chrome is inert/aria-hidden while the editing surface stays exposed', () => {
    render(<StatefulIslandHarness initialExpanded={false} />)
    const island = document.getElementById('inputbar')!
    const content = island.firstElementChild as HTMLElement
    // The top chrome wrapper is the first child of the expanded content.
    const chrome = content.firstElementChild as HTMLElement
    expect(chrome.hasAttribute('inert')).toBe(true)
    expect(chrome.getAttribute('aria-hidden')).toBe('true')
    expect(screen.getByTestId('internal-tool-btn').closest('[inert]')).not.toBeNull()

    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    // The editing surface is the one live child: it must never sit inside an
    // inert or aria-hidden ancestor while it can hold focus.
    expect(textarea.closest('[inert]')).toBeNull()
    expect(textarea.closest('[aria-hidden="true"]')).toBeNull()

    // Re-expanded: every inert/aria-hidden layer is released.
    fireEvent.click(island)
    expect(chrome.hasAttribute('inert')).toBe(false)
    expect(chrome.getAttribute('aria-hidden')).not.toBe('true')
  })

  it('re-expands from the container across rapid expand/collapse reversals', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} initialText="rapid draft" focusSpy={focusSpy} />)
    const island = document.getElementById('inputbar')!
    const capsule = screen.getByTestId('inputbar-capsule')
    const outside = screen.getByTestId('outside-canvas')
    expect(island.classList.contains('is-collapsed')).toBe(true)

    // jsdom runs no layout frames, so motion animations never visibly settle
    // here: back-to-back expand/collapse is the faithful model of interrupting
    // the expand animation with an outside pointerdown. This covers rapid
    // state reversal, not animation timing.
    for (let round = 1; round <= 3; round++) {
      if (round > 1) {
        // The previous round ended expanded; collapse to restore this
        // round's collapsed start (a user dismissing the composer again).
        fireEvent.pointerDown(outside)
        expect(island.classList.contains('is-collapsed')).toBe(true)
      }

      // Expand through the container itself (the single interactive target).
      fireEvent.click(island)
      expect(island.classList.contains('is-collapsed')).toBe(false)

      // Immediately collapse via outside pointerdown, without waiting.
      fireEvent.pointerDown(outside)
      expect(island.classList.contains('is-collapsed')).toBe(true)
      // (No opacity assertion here: with the Motion crossfade restored,
      // animated opacity needs real frames to settle, which jsdom never
      // runs. The crossfade mechanism is guarded by the transition config,
      // not by a mid-animation computed value.)

      // Re-expand through the container again: every round must recover and
      // focus. (Targeting the container element is the jsdom-faithful
      // equivalent of clicking a container region: there is no
      // layout/hit-testing here. A click dispatched on the capsule overlay
      // would bubble to the container handler, which models the production
      // pointer-events:none pass-through.)
      fireEvent.click(island)
      expect(island.classList.contains('is-collapsed')).toBe(false)
      // After the reversal the editing surface still owns focus, and no
      // redundant focus call happened: a second focus during a reversal could
      // reset an IME. Exactly one focus call exists for the whole loop.
      expect(document.activeElement).toBe(document.querySelector('#inputbar textarea'))

      // The capsule is never the interactive entry, in any round.
      expect(capsule.hasAttribute('role')).toBe(false)
      expect(capsule.getAttribute('tabindex')).toBe('-1')
      expect(capsule.getAttribute('aria-hidden')).toBe('true')
    }

    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect((document.querySelector('#inputbar textarea') as HTMLTextAreaElement).value).toBe('rapid draft')
  })

  it('hands focus back to the editing surface when collapse strands island chrome focus', () => {
    render(<StatefulIslandHarness initialExpanded={true} />)
    const island = document.getElementById('inputbar')!
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    const tool = screen.getByTestId('internal-tool-btn')
    tool.focus()
    expect(document.activeElement).toBe(tool)

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    // The chrome just became inert: focus must land on the same editing
    // surface, not body, so the next typed key is not lost.
    expect(document.activeElement).toBe(textarea)
  })

  it('hands focus back after a direct handover collapse (the send path)', () => {
    render(<StatefulIslandHarness initialExpanded={true} />)
    const island = document.getElementById('inputbar')!
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    screen.getByTestId('internal-tool-btn').focus()

    // Inputbar's accepted-send handover sets the expanded state directly and
    // never calls the hook's collapse(): the shared mechanism must cover it.
    act(() => {
      fireEvent.click(screen.getByTestId('handover-collapse'))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    expect(document.activeElement).toBe(textarea)
  })

  it('never reclaims focus from an external owner on collapse', () => {
    render(<StatefulIslandHarness initialExpanded={true} />)
    const island = document.getElementById('inputbar')!
    const external = screen.getByTestId('external-input')
    external.focus()

    act(() => {
      fireEvent.click(screen.getByTestId('handover-collapse'))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    expect(document.activeElement).toBe(external)
  })
})

// Collapsed editing surface: the real textarea stays mounted, focusable and
// editable while the island reads as a capsule. Expansion is driven by real
// editing intent (compositionstart / beforeinput / input) and never migrates
// the edit target, replaces the DOM node, or replays a character. Space/Enter
// are consumed in capture phase before the textarea's own send/newline
// handler, except while an IME composition owns them.
describe('InputbarCore collapsed editing surface', () => {
  const keydown = (key: string, init: KeyboardEventInit = {}) =>
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })

  const focusTextarea = () => {
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    act(() => {
      textarea.focus()
    })
    return textarea
  }

  it('composition expands the plate without replacing the textarea or moving focus', () => {
    render(<StatefulIslandHarness initialExpanded={false} initialText="" />)
    const island = document.getElementById('inputbar')!
    const textarea = focusTextarea()

    fireEvent.compositionStart(textarea)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    // Same node, same focus owner: no edit-target migration, no DOM swap.
    expect(document.querySelector('#inputbar textarea')).toBe(textarea)
    expect(document.activeElement).toBe(textarea)

    // Repeated updates and the commit keep the same node and the same focus.
    fireEvent.compositionUpdate(textarea, { data: 'ni' })
    expect(document.activeElement).toBe(textarea)
    fireEvent.compositionUpdate(textarea, { data: 'nihao' })
    expect(document.activeElement).toBe(textarea)
    fireEvent.compositionEnd(textarea, { data: '你好' })
    expect(document.activeElement).toBe(textarea)
    expect(document.querySelector('#inputbar textarea')).toBe(textarea)
  })

  it('beforeinput/input expand without consuming the edit', () => {
    render(<StatefulIslandHarness initialExpanded={false} initialText="" />)
    const island = document.getElementById('inputbar')!
    const textarea = focusTextarea()

    const beforeInput = new Event('beforeinput', { bubbles: true, cancelable: true })
    fireEvent(textarea, beforeInput)
    expect(beforeInput.defaultPrevented).toBe(false)
    expect(island.classList.contains('is-collapsed')).toBe(false)

    act(() => {
      window.dispatchEvent(keydown('Escape'))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    fireEvent(textarea, new Event('input', { bubbles: true }))
    expect(island.classList.contains('is-collapsed')).toBe(false)
  })

  it('Space/Enter while collapsed only expand: draft untouched, nothing sent, no re-focus', () => {
    const focusSpy = vi.fn()
    const sendSpy = vi.fn()
    render(
      <StatefulIslandHarness
        initialExpanded={false}
        initialText="existing draft"
        focusSpy={focusSpy}
        sendSpy={sendSpy}
      />
    )
    const island = document.getElementById('inputbar')!
    const textarea = focusTextarea()

    const space = keydown(' ', { code: 'Space' })
    act(() => {
      textarea.dispatchEvent(space)
    })
    expect(space.defaultPrevented).toBe(true)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(textarea.value).toBe('existing draft')
    expect(sendSpy).not.toHaveBeenCalled()
    expect(focusSpy).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(textarea)

    act(() => {
      window.dispatchEvent(keydown('Escape'))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    expect(document.activeElement).toBe(textarea)

    const enter = keydown('Enter')
    act(() => {
      textarea.dispatchEvent(enter)
    })
    expect(enter.defaultPrevented).toBe(true)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(textarea.value).toBe('existing draft')
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('IME process keys and composition-owned Space/Enter are never consumed', () => {
    render(<StatefulIslandHarness initialExpanded={false} />)
    const island = document.getElementById('inputbar')!
    const textarea = focusTextarea()

    const imeEnter = keydown('Enter')
    Object.defineProperty(imeEnter, 'isComposing', { value: true })
    act(() => {
      textarea.dispatchEvent(imeEnter)
    })
    expect(imeEnter.defaultPrevented).toBe(false)
    expect(island.classList.contains('is-collapsed')).toBe(true)

    const process = keydown('Process')
    Object.defineProperty(process, 'keyCode', { value: 229 })
    act(() => {
      textarea.dispatchEvent(process)
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
  })

  it('composition ref protects candidate Enter/Space when native isComposing is false', () => {
    const sendSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} initialText="draft" sendSpy={sendSpy} />)
    const textarea = focusTextarea()

    // compositionstart sets the ref; the browser may still report the next
    // candidate key as a plain key (isComposing false, keyCode not 229).
    fireEvent.compositionStart(textarea)

    const candidateEnter = keydown('Enter')
    expect(candidateEnter.isComposing).toBe(false)
    expect(candidateEnter.keyCode).not.toBe(229)
    act(() => {
      textarea.dispatchEvent(candidateEnter)
    })
    expect(candidateEnter.defaultPrevented).toBe(false)
    expect(sendSpy).not.toHaveBeenCalled()

    const candidateSpace = keydown(' ', { code: 'Space' })
    act(() => {
      textarea.dispatchEvent(candidateSpace)
    })
    expect(candidateSpace.defaultPrevented).toBe(false)
    expect(sendSpy).not.toHaveBeenCalled()
    expect(textarea.value).toBe('draft')

    // Positive control: once the composition ends the same Enter sends, so the
    // ref (not another guard) was the protection above.
    fireEvent.compositionEnd(textarea)
    act(() => {
      textarea.dispatchEvent(keydown('Enter'))
    })
    expect(sendSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps the draft and re-expands on the next composition after Escape', () => {
    render(<StatefulIslandHarness initialExpanded={false} initialText="kept draft" />)
    const island = document.getElementById('inputbar')!
    const textarea = focusTextarea()

    fireEvent.compositionStart(textarea)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    fireEvent.compositionEnd(textarea)

    act(() => {
      window.dispatchEvent(keydown('Escape'))
    })
    expect(island.classList.contains('is-collapsed')).toBe(true)
    expect(document.activeElement).toBe(textarea)

    fireEvent.compositionStart(textarea)
    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(textarea.value).toBe('kept draft')
  })

  it('ignores modifiers, repeats and non-Space/Enter keys while collapsed', () => {
    render(<StatefulIslandHarness initialExpanded={false} />)
    const island = document.getElementById('inputbar')!
    const textarea = focusTextarea()
    const ignored = [
      keydown(' ', { code: 'Space', metaKey: true }),
      keydown('Enter', { ctrlKey: true }),
      keydown('Enter', { repeat: true }),
      keydown('Tab'),
      keydown('ArrowLeft')
    ]
    for (const event of ignored) {
      act(() => {
        textarea.dispatchEvent(event)
      })
      expect(island.classList.contains('is-collapsed')).toBe(true)
    }
  })

  it('expanded: the declared snippet Tab still selects the snippet under the central policy', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    render(<StatefulIslandHarness initialExpanded={true} initialText="hello ${name}" />)
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    act(() => textarea.focus())
    textarea.setSelectionRange(6, 6)

    expect(textarea).toHaveAttribute('data-tab-feature', 'snippet-completion')
    fireEvent.keyDown(textarea, { key: 'Tab' })
    expect(textarea.selectionStart).toBe(6)
    expect(textarea.selectionEnd).toBe(13)
  })

  it('collapsed: no Tab feature is declared, so the default-deny press keeps focus', () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    render(<StatefulIslandHarness initialExpanded={false} />)
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    act(() => textarea.focus())
    expect(textarea).not.toHaveAttribute('data-tab-feature')

    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    textarea.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(textarea).toHaveFocus()
  })

  it('pointer release prepares the editing surface unless a selection or another owner exists', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} focusSpy={focusSpy} />)
    const outside = screen.getByTestId('outside-canvas')
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)

    // Reading-canvas click with unowned focus: the composer is made ready.
    fireEvent.pointerUp(outside)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    // A real text selection keeps its ownership.
    const paragraph = document.createElement('p')
    paragraph.textContent = 'selectable message text'
    document.body.appendChild(paragraph)
    const range = document.createRange()
    range.selectNodeContents(paragraph)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent.pointerUp(outside)
    expect(focusSpy).toHaveBeenCalledTimes(1)
    selection.removeAllRanges()
    paragraph.remove()

    // Another editor keeps its ownership.
    screen.getByTestId('external-input').focus()
    fireEvent.pointerUp(outside)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    hasFocus.mockRestore()
  })

  it('idle-ready: a pointer-released control hands focus to the editor, Tab keeps its own target', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} focusSpy={focusSpy} />)
    const island = document.getElementById('inputbar')!
    const textarea = document.querySelector('#inputbar textarea') as HTMLTextAreaElement
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const first = document.createElement('button')
    const second = document.createElement('button')
    first.type = 'button'
    second.type = 'button'
    document.body.append(first, second)

    // Pointer-landed focus on an ordinary control keeps its ownership: the
    // editor is never stolen while the control is still active.
    fireEvent.pointerDown(first)
    act(() => first.focus())
    expect(document.activeElement).toBe(first)
    expect(focusSpy).not.toHaveBeenCalled()

    // After the pointer-released control lets go, idle-ready makes the real
    // editing surface ready without expanding the island.
    act(() => first.blur())
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(textarea)
    expect(island.classList.contains('is-collapsed')).toBe(true)

    // Keyboard navigation keeps its own target: Tab then focus elsewhere is
    // never reclaimed.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    act(() => second.focus())
    act(() => second.blur())
    expect(focusSpy).toHaveBeenCalledTimes(1)

    hasFocus.mockRestore()
    first.remove()
    second.remove()
  })
})

describe('InputbarCore quoted selection insertion', () => {
  const composerTextarea = () => document.querySelector('#inputbar textarea') as HTMLTextAreaElement

  // Quoting arrives only as the real main-process push: resolve the callback
  // the component actually registered and emit through it.
  const emitQuote = (selectedText: string) => {
    const listener = mocks.ipcListeners.get(IpcChannel.App_QuoteToMain)
    if (!listener) throw new Error(`no listener registered for ${IpcChannel.App_QuoteToMain}`)
    act(() => {
      listener({}, selectedText)
    })
  }

  // The composer's delayed work runs after React commits the new text, exactly
  // like the real timer, so the caret lands on the updated value.
  const flushComposerTimers = (key: string) => {
    act(() => {
      for (const callback of mocks.composerTimers.get(key) ?? []) callback()
      mocks.composerTimers.delete(key)
    })
  }

  it.each([
    ['an empty composer', '', '> 引用内容\n\n'],
    ['text without a trailing newline', '正文', '正文\n\n> 引用内容\n\n'],
    ['one trailing newline', '正文\n', '正文\n\n> 引用内容\n\n'],
    ['two trailing newlines', '正文\n\n', '正文\n\n> 引用内容\n\n'],
    ['extra trailing blank lines', '正文\n\n\n', '正文\n\n\n> 引用内容\n\n']
  ])('supplements the spacing before the markdown quote for %s', (_, initialText, expected) => {
    render(<StatefulIslandHarness initialText={initialText} />)
    emitQuote('引用内容')
    expect(composerTextarea().value).toBe(expected)
  })
  it.each([
    ['an empty composer', '', '引用内容\n', '> 引用内容\n\n'],
    ['an existing draft', '正文', '引用内容\n', '正文\n\n> 引用内容\n\n'],
    ['multiple trailing newlines in the payload', '', '引用内容\n\n\n', '> 引用内容\n\n'],
    ['an internal blank line in the payload', '', '第一行\n\n第二行\n', '> 第一行\n> \n> 第二行\n\n']
  ])('does not turn trailing payload newlines into empty quote lines (%s)', (_, initialText, payload, expected) => {
    render(<StatefulIslandHarness initialText={initialText} />)
    emitQuote(payload)
    expect(composerTextarea().value).toBe(expected)
  })

  it('prefixes every selected line and keeps consecutive quotes as separate blocks', () => {
    render(<StatefulIslandHarness initialText="" />)
    emitQuote('第一行\n第二行')
    expect(composerTextarea().value).toBe('> 第一行\n> 第二行\n\n')

    emitQuote('第二段引用')
    expect(composerTextarea().value).toBe('> 第一行\n> 第二行\n\n> 第二段引用\n\n')
  })

  it('focuses the textarea and leaves the caret at the end so typing stays outside the quote', () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialText="正文" focusSpy={focusSpy} />)
    emitQuote('引用内容')
    flushComposerTimers('onQuote')

    const textarea = composerTextarea()
    expect(focusSpy).toHaveBeenCalled()
    expect(textarea).toHaveFocus()
    expect(textarea.selectionStart).toBe(textarea.value.length)
    expect(textarea.selectionEnd).toBe(textarea.value.length)

    // Typing at the caret continues on the plain line after the quote's blank
    // line instead of continuing the blockquote.
    fireEvent.change(textarea, { target: { value: `${textarea.value}后续正文` } })
    expect(textarea.value).toBe('正文\n\n> 引用内容\n\n后续正文')
  })
})

// Pasted attachments: only a real stored attachment is an editing intent. The
// success event expands the plate's shape; it never focuses, and a paste that
// stored nothing (unsupported / failed / unavailable) leaves the capsule alone.
describe('InputbarCore pasted attachments', () => {
  const islandTextarea = () => document.querySelector('#inputbar textarea') as HTMLTextAreaElement

  it('expands the island on a stored attachment without moving focus', async () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} initialText="" focusSpy={focusSpy} />)
    const island = document.getElementById('inputbar')!
    const textarea = islandTextarea()
    act(() => textarea.focus())
    mocks.handlePaste.mockImplementation(async () => {
      mocks.pasteOptions.onAttachmentAdded?.()
      return true
    })

    await act(async () => {
      fireEvent.paste(textarea)
    })

    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(focusSpy).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(textarea)
  })

  it('keeps the island collapsed when the paste stored no attachment', async () => {
    render(<StatefulIslandHarness initialExpanded={false} initialText="" />)
    const island = document.getElementById('inputbar')!
    mocks.handlePaste.mockResolvedValue(false)

    await act(async () => {
      fireEvent.paste(islandTextarea())
    })

    expect(island.classList.contains('is-collapsed')).toBe(true)
  })

  it('keeps an external focus owner when the attachment completes asynchronously', async () => {
    const focusSpy = vi.fn()
    render(<StatefulIslandHarness initialExpanded={false} initialText="" focusSpy={focusSpy} />)
    const island = document.getElementById('inputbar')!
    const external = screen.getByTestId('external-input')
    mocks.handlePaste.mockImplementation(async () => {
      // The user moved on while the file was being stored: completion must
      // un-hide the plate without reclaiming focus.
      external.focus()
      mocks.pasteOptions.onAttachmentAdded?.()
      return true
    })

    await act(async () => {
      fireEvent.paste(islandTextarea())
    })

    expect(island.classList.contains('is-collapsed')).toBe(false)
    expect(document.activeElement).toBe(external)
    expect(focusSpy).not.toHaveBeenCalled()
  })
})
