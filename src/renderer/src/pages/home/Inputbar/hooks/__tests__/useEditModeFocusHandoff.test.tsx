/**
 * Edit-mode focus lifecycle (single feature-level handoff).
 *
 * Contract:
 * - The mode decides the DEFAULT region: entering hands focus to the
 *   message-selection root, which also releases the composer.
 * - An explicit user action decides the CURRENT focus: leaving hands focus
 *   back to the composer only when the selection region still owns it
 *   (expanded → textarea, collapsed → island container); a real editor or
 *   overlay keeps what the user gave it.
 * - Selection changes never move focus, and mounting with the mode already on
 *   (route change / remount) never steals it.
 */
import { configureStore } from '@reduxjs/toolkit'
import editModeReducer, { clearSelection, setSelectedGroupIds, toggleEditMode } from '@renderer/store/editMode'
import { act, render } from '@testing-library/react'
import { useCallback, useRef } from 'react'
import { Provider } from 'react-redux'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useEditModeFocusHandoff } from '../useEditModeFocusHandoff'

function createStore() {
  return configureStore({ reducer: { editMode: editModeReducer } })
}

type TestStore = ReturnType<typeof createStore>

function Harness({
  expanded,
  showToolbar = true,
  cancelPendingPrepare
}: {
  expanded: boolean
  showToolbar?: boolean
  cancelPendingPrepare?: () => void
}) {
  const islandRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const isExpandedRef = useRef(expanded)
  isExpandedRef.current = expanded
  const focusTextarea = useCallback((options?: { preventScroll?: boolean }) => {
    textareaRef.current?.focus(options)
  }, [])
  useEditModeFocusHandoff({ isExpandedRef, focusTextarea, islandRef, cancelPendingPrepare })
  return (
    <>
      <div id="messages" data-testid="messages" tabIndex={-1}>
        <textarea data-testid="message-editor" />
      </div>
      <div id="inputbar" data-testid="island" ref={islandRef} tabIndex={-1}>
        <textarea data-testid="composer" ref={textareaRef} />
      </div>
      <input data-testid="overlay-field" />
      {showToolbar ? (
        <button data-testid="toolbar-toggle" type="button">
          toggle
        </button>
      ) : null}
    </>
  )
}

function renderHarness(store: TestStore, expanded: boolean, showToolbar = true, cancelPendingPrepare?: () => void) {
  return render(
    <Provider store={store}>
      <Harness expanded={expanded} showToolbar={showToolbar} cancelPendingPrepare={cancelPendingPrepare} />
    </Provider>
  )
}

function setMode(store: TestStore, enabled: boolean) {
  act(() => {
    store.dispatch(toggleEditMode(enabled))
  })
}

describe('useEditModeFocusHandoff', () => {
  beforeEach(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })

  it('entering the mode hands focus to the message-selection root without scrolling', () => {
    const store = createStore()
    const { getByTestId } = renderHarness(store, false)
    const messages = getByTestId('messages')
    const composer = getByTestId('composer') as HTMLTextAreaElement
    composer.focus()
    expect(document.activeElement).toBe(composer)
    const focusSpy = vi.spyOn(messages, 'focus')

    setMode(store, true)

    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(document.activeElement).toBe(messages)
  })

  it('never steals focus when mounted with the mode already enabled', () => {
    const store = createStore()
    act(() => {
      store.dispatch(toggleEditMode(true))
    })
    const { getByTestId, unmount } = renderHarness(store, false)
    const composer = getByTestId('composer') as HTMLTextAreaElement
    composer.focus()

    // Route-change style remount: same enabled store, fresh component.
    unmount()
    renderHarness(store, false)
    expect(document.activeElement).not.toBe(document.getElementById('messages'))
  })

  it('leaving with an expanded island returns focus to the textarea', () => {
    const store = createStore()
    const { getByTestId } = renderHarness(store, true)
    setMode(store, true)
    const messages = getByTestId('messages')
    expect(document.activeElement).toBe(messages)

    setMode(store, false)

    expect(document.activeElement).toBe(getByTestId('composer'))
  })

  it('leaving with a collapsed island returns focus to the island container', () => {
    const store = createStore()
    const { getByTestId } = renderHarness(store, false)
    setMode(store, true)
    expect(document.activeElement).toBe(getByTestId('messages'))

    setMode(store, false)

    expect(document.activeElement).toBe(getByTestId('island'))
    expect(getByTestId('island').tabIndex).toBe(-1)
  })

  it('cancels a pending preparation on exit, never on enter', () => {
    const store = createStore()
    const cancelPendingPrepare = vi.fn()
    renderHarness(store, false, true, cancelPendingPrepare)

    setMode(store, true)
    expect(cancelPendingPrepare).not.toHaveBeenCalled()

    setMode(store, false)
    expect(cancelPendingPrepare).toHaveBeenCalledTimes(1)
  })

  it('leaving keeps a real editor inside the message region focused', () => {
    const store = createStore()
    const { getByTestId } = renderHarness(store, true)
    setMode(store, true)
    const editor = getByTestId('message-editor') as HTMLTextAreaElement
    editor.focus()

    setMode(store, false)

    expect(document.activeElement).toBe(editor)
  })

  it('leaving keeps an overlay field focused', () => {
    const store = createStore()
    const { getByTestId } = renderHarness(store, true)
    setMode(store, true)
    const overlayField = getByTestId('overlay-field') as HTMLInputElement
    overlayField.focus()

    setMode(store, false)

    expect(document.activeElement).toBe(overlayField)
  })

  it('leaving keeps a persistent external control focused', () => {
    // A control that survives the mode change keeps its focus. The real
    // edit-mode action bar X does NOT survive (it unmounts with the mode), so
    // its body-fallback handoff is covered by the Electron lifecycle test and
    // by the detached-owner case below.
    const store = createStore()
    const { getByTestId } = renderHarness(store, true)
    setMode(store, true)
    const toolbar = getByTestId('toolbar-toggle') as HTMLButtonElement
    toolbar.focus()

    setMode(store, false)

    expect(document.activeElement).toBe(toolbar)
  })

  it('leaving hands back when the focused control was removed (no owner)', () => {
    const store = createStore()
    const { getByTestId, rerender } = renderHarness(store, false)
    setMode(store, true)
    const toolbar = getByTestId('toolbar-toggle') as HTMLButtonElement
    toolbar.focus()
    // The real action bar X unmounts with the mode: React removes the focused
    // node and focus falls back to body before the handoff runs.
    rerender(
      <Provider store={store}>
        <Harness expanded={false} showToolbar={false} />
      </Provider>
    )
    expect(document.activeElement).toBe(document.body)

    setMode(store, false)

    expect(document.activeElement).toBe(getByTestId('island'))
  })

  it('selection changes never move focus', () => {
    const store = createStore()
    const { getByTestId } = renderHarness(store, true)
    setMode(store, true)
    const messages = getByTestId('messages')
    expect(document.activeElement).toBe(messages)

    act(() => {
      store.dispatch(setSelectedGroupIds(['g1']))
    })
    expect(document.activeElement).toBe(messages)
    act(() => {
      store.dispatch(setSelectedGroupIds([]))
    })
    expect(document.activeElement).toBe(messages)
    act(() => {
      store.dispatch(clearSelection())
    })
    expect(document.activeElement).toBe(messages)
  })
})
