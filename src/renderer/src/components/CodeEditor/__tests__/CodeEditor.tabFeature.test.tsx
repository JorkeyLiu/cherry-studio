import { cleanup, render, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __resetNativeKeyboardDefaultPolicyForTests,
  installNativeKeyboardDefaultPolicy,
  resolveTabFeatureHandler
} from '../../../nativeKeyboardDefaultPolicy'

// The Tab feature must call CodeMirror's real indent commands explicitly: the
// app-wide Tab policy denies the browser default in capture, so the wrapper's
// implicit indentWithTab keymap never gets a turn.
const indent = vi.hoisted(() => ({ more: vi.fn(), less: vi.fn() }))

vi.mock('@codemirror/commands', () => ({
  indentMore: indent.more,
  indentLess: indent.less,
  redoDepth: () => 0,
  undoDepth: () => 0
}))

vi.mock('@renderer/context/CodeStyleProvider', () => ({
  useCodeStyle: () => ({ activeCmTheme: 'materialLight-mock' })
}))

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => ({ fontSize: 14 })
}))

vi.mock('fast-diff', () => ({ default: () => [] }))

vi.mock('../hooks', () => ({
  useLanguageExtensions: () => [],
  useSaveKeymap: () => [],
  useBlurHandler: () => [],
  useHeightListener: () => [],
  useScrollToLine: () => vi.fn()
}))

const created = vi.hoisted(() => ({ contentDOM: null as HTMLElement | null }))

vi.mock('@uiw/react-codemirror', () => {
  const MockCodeMirror = (props: { value?: string; onCreateEditor?: (view: unknown) => void }) => {
    const { value, onCreateEditor } = props
    React.useEffect(() => {
      const contentDOM = document.createElement('div')
      contentDOM.setAttribute('data-testid', 'cm-content')
      document.body.appendChild(contentDOM)
      created.contentDOM = contentDOM
      onCreateEditor?.({
        contentDOM,
        contentHeight: 0,
        dispatch: vi.fn(),
        state: { doc: { toString: () => value ?? '' } }
      })
      return () => {
        contentDOM.remove()
        created.contentDOM = null
      }
    }, [value, onCreateEditor])
    return <div data-testid="codemirror-mock" />
  }
  return {
    default: MockCodeMirror,
    Annotation: { define: () => ({ of: () => {} }) },
    EditorView: { lineWrapping: {} }
  }
})

async function renderEditor() {
  const { default: CodeEditorImpl } = await import('../CodeEditorImpl')
  const rendered = render(<CodeEditorImpl value="a" language="text" />)
  await waitFor(() => expect(created.contentDOM).not.toBeNull())
  return { contentDOM: created.contentDOM as HTMLElement, unmount: rendered.unmount }
}

describe('CodeEditorImpl Tab feature', () => {
  beforeEach(() => {
    indent.more.mockClear()
    indent.less.mockClear()
    created.contentDOM = null
    __resetNativeKeyboardDefaultPolicyForTests()
  })

  afterEach(() => {
    cleanup()
    __resetNativeKeyboardDefaultPolicyForTests()
    document.body.innerHTML = ''
  })

  it('declares code-indent on the editor content and runs indentMore / indentLess', async () => {
    const { contentDOM } = await renderEditor()

    expect(contentDOM.getAttribute('data-tab-feature')).toBe('code-indent')
    const handler = resolveTabFeatureHandler(contentDOM)
    expect(handler).toBeTypeOf('function')

    handler?.(new KeyboardEvent('keydown', { key: 'Tab' }))
    expect(indent.more).toHaveBeenCalledTimes(1)
    expect(indent.less).not.toHaveBeenCalled()

    handler?.(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true }))
    expect(indent.less).toHaveBeenCalledTimes(1)
  })

  it('runs the indent through the installed policy and still denies the browser default', async () => {
    installNativeKeyboardDefaultPolicy({ pointerFocusRelease: false })
    const { contentDOM } = await renderEditor()

    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    contentDOM.dispatchEvent(event)

    expect(indent.more).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it('unregisters the feature when the editor unmounts', async () => {
    const { contentDOM, unmount } = await renderEditor()
    expect(resolveTabFeatureHandler(contentDOM)).toBeTypeOf('function')

    unmount()

    expect(contentDOM.hasAttribute('data-tab-feature')).toBe(false)
    expect(resolveTabFeatureHandler(contentDOM)).toBeNull()
  })
})
