import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  editMode: {
    isEnabled: false,
    selectedGroupIds: [] as string[],
    selectedGroups: [] as unknown[],
    groups: [] as unknown[],
    hasClipboard: false,
    canUndo: false,
    canRedo: false,
    // BRANCH-12: edit-selection write capability; tests set it per case.
    isSelectionMutable: true,
    toggleEditMode: vi.fn(),
    handleGroupClick: vi.fn(),
    handleCopy: vi.fn(),
    handleCut: vi.fn(),
    handlePaste: vi.fn(),
    handleDelete: vi.fn(),
    handleMoveFocus: vi.fn(),
    handleExtendSelection: vi.fn(),
    handleClearSelection: vi.fn(),
    handleUndo: vi.fn(),
    handleRedo: vi.fn(),
    handleSelectVisibleGroups: vi.fn(),
    clearSelection: vi.fn()
  },
  dropdownProps: {
    current: null as unknown as {
      menu: { items: any[] }
      onOpenChange: (open: boolean) => void
      open: boolean
    }
  },
  getSegmentsForTopic: vi.fn(() => []),
  createSegment: vi.fn(),
  updateSegmentMessageIds: vi.fn(),
  deleteSegment: vi.fn(),
  clearSelectionAction: vi.fn(),
  setSelectedGroupIdsAction: vi.fn()
}))

vi.mock('@renderer/context/EditModeContext', () => ({
  useEditMode: () => mocks.editMode
}))

vi.mock('@renderer/hooks/useTopicSegments', () => ({
  // Menu mutation surface only: no group membership in this suite, so the
  // per-message header eligibility read fails closed without touching the store.
  selectMessageSegmentId: () => null,
  useTopicSegments: () => ({
    createSegment: mocks.createSegment,
    getSegmentsForTopic: mocks.getSegmentsForTopic,
    updateSegmentMessageIds: mocks.updateSegmentMessageIds,
    deleteSegment: mocks.deleteSegment
  })
}))

vi.mock('@renderer/store', () => ({
  useAppDispatch: () => vi.fn(),
  useAppSelector: (selector: (state: unknown) => unknown) => {
    const state = (globalThis as unknown as { __menuTestState?: unknown }).__menuTestState ?? {
      messages: { messageIdsByTopic: {}, mutableMessageIdsByTopic: {}, mutableRouteByTopic: {} },
      topicBranch: { branchesByTopic: {}, activeBranchIdByTopic: {} },
      topicSegments: { segmentsByTopic: {}, segments: { entities: {} } }
    }
    try {
      return selector(state)
    } catch {
      return []
    }
  }
}))

vi.mock('@renderer/store/editMode', () => ({
  clearSelection: mocks.clearSelectionAction,
  setSelectedGroupIds: mocks.setSelectedGroupIdsAction
}))

vi.mock('react-i18next', () => ({
  // The context-menu chain reaches the real i18n bootstrap (through the message
  // write thunk), so the plugin stub must exist as it does in the sibling tests.
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key })
}))

// Capture the Dropdown props so tests can inspect the menu items and drive
// the onOpenChange contract without depending on antd internals.
vi.mock('antd', () => ({
  Dropdown: (props: {
    children: React.ReactNode
    open?: boolean
    menu?: { items?: Array<{ key?: string; type?: string; disabled?: boolean; label?: string; onClick?: () => void }> }
    onOpenChange?: (open: boolean) => void
  }) => {
    mocks.dropdownProps.current = {
      menu: { items: props.menu?.items ?? [] },
      onOpenChange: props.onOpenChange ?? (() => {}),
      open: props.open ?? false
    }
    return <div data-testid="dropdown-host">{props.children}</div>
  }
}))

const { default: MessageContextMenu } = await import('../MessageContextMenu')

const renderHost = (children: React.ReactNode) =>
  render(<MessageContextMenu topicId="t1">{children}</MessageContextMenu>)

const selectTextIn = (target: HTMLElement) => {
  const selection = window.getSelection()!
  selection.removeAllRanges()
  const range = document.createRange()
  range.selectNodeContents(target)
  selection.addRange(range)
}

const clearSelection = () => {
  window.getSelection()?.removeAllRanges()
}

describe('MessageContextMenu (stable host, PERF-100)', () => {
  beforeEach(() => {
    mocks.editMode.isEnabled = false
    mocks.editMode.selectedGroupIds = []
    mocks.editMode.selectedGroups = []
    mocks.editMode.groups = []
    mocks.editMode.hasClipboard = false
    mocks.editMode.canUndo = false
    mocks.editMode.canRedo = false
    mocks.editMode.isSelectionMutable = true
    ;(globalThis as unknown as { __menuTestState?: unknown }).__menuTestState = {
      messages: { messageIdsByTopic: {}, mutableMessageIdsByTopic: {}, mutableRouteByTopic: {} },
      topicBranch: { branchesByTopic: {}, activeBranchIdByTopic: {} },
      topicSegments: { segmentsByTopic: {}, segments: { entities: {} } }
    }
    vi.clearAllMocks()
    clearSelection()
  })

  function setMoveState(opts: {
    loaded: string[]
    mutable: string[]
    catalog?: { anchorMessageId: string }[]
    active?: string | null
  }): void {
    const branches = (opts.catalog ?? []).map((b, i) => ({
      id: `b${i}`,
      topicId: 't1',
      parentBranchId: null,
      anchorMessageId: b.anchorMessageId,
      name: `b${i}`,
      createdAt: null,
      updatedAt: null
    }))
    ;(globalThis as unknown as { __menuTestState?: unknown }).__menuTestState = {
      messages: {
        messageIdsByTopic: { t1: opts.loaded },
        mutableMessageIdsByTopic: { t1: opts.mutable },
        mutableRouteByTopic: { t1: opts.active ?? null }
      },
      topicBranch: {
        branchesByTopic: opts.catalog === undefined ? {} : { t1: branches },
        activeBranchIdByTopic: opts.active ? { t1: opts.active } : {}
      },
      topicSegments: { segmentsByTopic: {}, segments: { entities: {} } }
    }
  }

  describe('normal-mode selection menu behavior', () => {
    it('offers copy/quote when the context menu opens on a text selection', () => {
      renderHost(<p data-testid="target">hello selection</p>)

      selectTextIn(screen.getByTestId('target'))
      act(() => {
        mocks.dropdownProps.current.onOpenChange(true)
      })

      const items = mocks.dropdownProps.current.menu.items
      expect(items.map((item) => item.key)).toEqual(['copy', 'quote'])
      expect(items[0]?.label).toBe('common.copy')
      expect(items[1]?.label).toBe('chat.message.quote')
    })

    it('copies the selected text via the copy action', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      Object.assign(window, { toast: { success: vi.fn(), error: vi.fn() } })

      renderHost(<p data-testid="target">copy me</p>)

      selectTextIn(screen.getByTestId('target'))
      act(() => {
        mocks.dropdownProps.current.onOpenChange(true)
      })

      await act(async () => {
        mocks.dropdownProps.current.menu.items[0].onClick()
      })

      expect(writeText).toHaveBeenCalledWith('copy me')
    })

    it('extracts selection text without code viewer line numbers', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      Object.assign(window, { toast: { success: vi.fn(), error: vi.fn() } })

      renderHost(
        <div data-testid="target">
          <div className="line-number">1</div>
          <pre className="line">code line one</pre>
        </div>
      )

      selectTextIn(screen.getByTestId('target'))
      act(() => {
        mocks.dropdownProps.current.onOpenChange(true)
      })

      await act(async () => {
        mocks.dropdownProps.current.menu.items[0].onClick()
      })

      // Line numbers are stripped while code structure is preserved.
      expect(writeText).toHaveBeenCalledWith('code line one')
    })

    it('shows no items when the context menu opens without a selection', () => {
      renderHost(<p data-testid="target">no selection</p>)

      // No selection is active (rangeCount === 0).
      act(() => {
        mocks.dropdownProps.current.onOpenChange(true)
      })

      expect(mocks.dropdownProps.current.menu.items).toEqual([])
    })
  })

  describe('edit-mode menu behavior', () => {
    it('shows edit-mode operations when edit mode is enabled', () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = ['ask-1']
      mocks.editMode.groups = [{ askId: 'ask-1', messages: [{ id: 'm1' }] }]
      mocks.editMode.selectedGroups = [{ askId: 'ask-1', messages: [{ id: 'm1' }] }]
      mocks.editMode.hasClipboard = true
      mocks.editMode.canUndo = true
      mocks.editMode.canRedo = true
      setMoveState({ loaded: ['m0', 'm1'], mutable: ['m0', 'm1'], catalog: [] })

      renderHost(<p data-testid="target">content</p>)

      const items = mocks.dropdownProps.current.menu.items
      const keys = items.filter((item) => item.type !== 'divider').map((item) => item.key)
      expect(keys).toEqual([
        'copy',
        'cut',
        'paste',
        'delete',
        'toggleFoldSelected',
        'createSegment',
        'moveToNewBranch',
        'selectAll',
        'undo',
        'redo'
      ])

      const byKey = (key: string) => items.find((item) => item.key === key)!
      expect(byKey('paste').disabled).toBe(false)
      expect(byKey('delete').disabled).toBe(false)
      expect(byKey('createSegment').disabled).toBe(false)
      expect(byKey('undo').disabled).toBe(false)
      expect(byKey('redo').disabled).toBe(false)
    })

    it('disables paste/delete/undo/redo based on edit-mode state', () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = []
      mocks.editMode.hasClipboard = false
      mocks.editMode.canUndo = false
      mocks.editMode.canRedo = false

      renderHost(<p data-testid="target">content</p>)

      const items = mocks.dropdownProps.current.menu.items
      const byKey = (key: string) => items.find((item) => item.key === key)!
      expect(byKey('paste').disabled).toBe(true)
      expect(byKey('delete').disabled).toBe(true)
      expect(byKey('undo').disabled).toBe(true)
      expect(byKey('redo').disabled).toBe(true)
    })

    it('selectAll routes through the unified visible-groups intent with no bare setSelectedGroupIds', async () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = []
      mocks.editMode.groups = [
        { askId: 'ask-1', messages: [{ id: 'm1' }] },
        { askId: 'ask-2', messages: [{ id: 'm2' }, { id: 'm3' }] }
      ]
      mocks.editMode.selectedGroups = []
      renderHost(<p data-testid="target">content</p>)
      const items = mocks.dropdownProps.current.menu.items
      const selectAll = items.find((item) => item.key === 'selectAll')!
      await act(async () => {
        await selectAll.onClick()
      })
      expect(mocks.editMode.handleSelectVisibleGroups).toHaveBeenCalledTimes(1)
      expect(mocks.setSelectedGroupIdsAction).not.toHaveBeenCalled()
    })

    it('BRANCH-12: disables cut/delete/segment writes on non-owned selections while copy stays enabled', () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = ['ask-1']
      mocks.editMode.groups = [{ askId: 'ask-1', messages: [{ id: 'm1' }] }]
      mocks.editMode.selectedGroups = [{ askId: 'ask-1', messages: [{ id: 'm1' }] }]
      mocks.editMode.hasClipboard = true
      // Mixed owned+non-owned selection: writes fail closed.
      mocks.editMode.isSelectionMutable = false
      setMoveState({ loaded: ['m0', 'm1'], mutable: ['m0'], catalog: [] })

      renderHost(<p data-testid="target">content</p>)

      const items = mocks.dropdownProps.current.menu.items
      const byKey = (key: string) => items.find((item) => item.key === key)!
      expect(byKey('copy').disabled ?? false).toBe(false)
      expect(byKey('cut').disabled).toBe(true)
      expect(byKey('paste').disabled).toBe(false)
      expect(byKey('delete').disabled).toBe(true)
      expect(byKey('createSegment').disabled).toBe(true)
      expect(byKey('moveToNewBranch').disabled).toBe(true)
    })

    it('moveToNewBranch stays visible but disabled with no preceding anchor', () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = ['uA']
      mocks.editMode.groups = [
        { askId: 'uA', messages: [{ id: 'uA' }, { id: 'aA' }] },
        { askId: 'uB', messages: [{ id: 'uB' }, { id: 'aB' }] }
      ]
      mocks.editMode.selectedGroups = [{ askId: 'uA', messages: [{ id: 'uA' }, { id: 'aA' }] }]
      setMoveState({ loaded: ['uA', 'aA', 'uB', 'aB'], mutable: ['uA', 'aA', 'uB', 'aB'], catalog: [] })

      renderHost(<p data-testid="target">content</p>)

      const items = mocks.dropdownProps.current.menu.items
      const byKey = (key: string) => items.find((item) => item.key === key)!
      expect(byKey('moveToNewBranch')).toBeTruthy()
      expect(byKey('moveToNewBranch').disabled).toBe(true)
    })

    it('moveToNewBranch stays enabled when the selection holds a branch anchor', () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = ['uB']
      mocks.editMode.groups = [
        { askId: 'uA', messages: [{ id: 'uA' }, { id: 'aA' }] },
        { askId: 'uB', messages: [{ id: 'uB' }, { id: 'aB' }] }
      ]
      mocks.editMode.selectedGroups = [{ askId: 'uB', messages: [{ id: 'uB' }, { id: 'aB' }] }]
      setMoveState({
        loaded: ['uA', 'aA', 'uB', 'aB'],
        mutable: ['uA', 'aA', 'uB', 'aB'],
        catalog: [{ anchorMessageId: 'aB' }]
      })

      renderHost(<p data-testid="target">content</p>)

      const items = mocks.dropdownProps.current.menu.items
      const byKey = (key: string) => items.find((item) => item.key === key)!
      expect(byKey('moveToNewBranch')).toBeTruthy()
      expect(byKey('moveToNewBranch').disabled).toBe(false)
    })

    it('moveToNewBranch enables for an owned continuous selection with a preceding anchor', () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = ['uB']
      mocks.editMode.groups = [
        { askId: 'uA', messages: [{ id: 'uA' }, { id: 'aA' }] },
        { askId: 'uB', messages: [{ id: 'uB' }, { id: 'aB' }] }
      ]
      mocks.editMode.selectedGroups = [{ askId: 'uB', messages: [{ id: 'uB' }, { id: 'aB' }] }]
      setMoveState({ loaded: ['uA', 'aA', 'uB', 'aB'], mutable: ['uA', 'aA', 'uB', 'aB'], catalog: [] })

      renderHost(<p data-testid="target">content</p>)

      const items = mocks.dropdownProps.current.menu.items
      const byKey = (key: string) => items.find((item) => item.key === key)!
      expect(byKey('moveToNewBranch').disabled).toBe(false)
    })

    it('invokes edit-mode handlers from menu clicks', () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = ['ask-1']
      mocks.editMode.groups = [{ askId: 'ask-1', messages: [{ id: 'm1' }] }]
      mocks.editMode.selectedGroups = [{ askId: 'ask-1', messages: [{ id: 'm1' }] }]

      renderHost(<p data-testid="target">content</p>)

      act(() => {
        mocks.dropdownProps.current.menu.items.find((item) => item.key === 'copy')!.onClick()
      })
      expect(mocks.editMode.handleCopy).toHaveBeenCalled()
    })

    it('does not capture text selection while edit mode is enabled', () => {
      mocks.editMode.isEnabled = true

      renderHost(<p data-testid="target">content</p>)

      selectTextIn(screen.getByTestId('target'))
      act(() => {
        mocks.dropdownProps.current.onOpenChange(true)
      })

      // Items stay on the edit-mode menu; the selection capture path is skipped.
      const keys = mocks.dropdownProps.current.menu.items
        .filter((item) => item.type !== 'divider')
        .map((item) => item.key)
      expect(keys).not.toEqual(['copy', 'quote'])
      expect(keys).toContain('cut')
    })
  })

  describe('controlled open lifecycle (blank-click dismiss + edit-mode flip)', () => {
    const renderBlankHost = () => {
      const { rerender } = renderHost(
        <div data-testid="host-blank">
          <span data-testid="host-blank-inner">blank</span>
        </div>
      )
      return { rerender }
    }

    const openMenu = () => {
      act(() => {
        mocks.dropdownProps.current.onOpenChange(true)
      })
      expect(mocks.dropdownProps.current.open).toBe(true)
    }

    it('starts closed and opens on right-click in edit mode', () => {
      mocks.editMode.isEnabled = true
      renderBlankHost()

      expect(mocks.dropdownProps.current.open).toBe(false)
      openMenu()
    })

    it('closes on blank left-click inside the host via capture (edit mode)', () => {
      mocks.editMode.isEnabled = true
      renderBlankHost()
      openMenu()

      // Capture runs outer-first on the trigger child, before the inner
      // turn-level click capture that stopPropagation()s for selection.
      fireEvent.click(screen.getByTestId('host-blank-inner'))

      expect(mocks.dropdownProps.current.open).toBe(false)
    })

    it('closes on blank left-click inside the host in normal mode without breaking selection capture', () => {
      mocks.editMode.isEnabled = false
      renderHost(<p data-testid="target">hello selection</p>)

      selectTextIn(screen.getByTestId('target'))
      openMenu()

      // Selection items are still offered on open ...
      expect(mocks.dropdownProps.current.menu.items.map((item) => item.key)).toEqual(['copy', 'quote'])

      fireEvent.click(screen.getByTestId('target'))

      // ... and a blank left-click dismisses.
      expect(mocks.dropdownProps.current.open).toBe(false)
    })

    it('dismisses the residual menu on edit-mode exit (shortcut path) and keeps it closed on re-enter', () => {
      mocks.editMode.isEnabled = true
      // Fresh elements per render: memo(MessageContextMenu) bails out on
      // identical props, while production re-renders via the EditMode
      // context subscription on every isEnabled flip.
      const renderFlipTree = () => (
        <MessageContextMenu topicId="t1">
          <div data-testid="host-blank">
            <span data-testid="host-blank-inner">blank</span>
          </div>
        </MessageContextMenu>
      )
      const { rerender } = render(renderFlipTree())
      openMenu()

      // Shortcut exit dispatches toggleEditMode(false): same isEnabled flip.
      mocks.editMode.isEnabled = false
      rerender(renderFlipTree())
      expect(mocks.dropdownProps.current.open).toBe(false)

      // Re-enter without a fresh right-click: no residual menu.
      mocks.editMode.isEnabled = true
      rerender(renderFlipTree())
      expect(mocks.dropdownProps.current.open).toBe(false)

      // A fresh right-click reopens.
      openMenu()
    })

    it('menu items still execute after reopen', () => {
      mocks.editMode.isEnabled = true
      mocks.editMode.selectedGroupIds = ['ask-1']
      mocks.editMode.groups = [{ askId: 'ask-1', messages: [{ id: 'm1' }] }]
      mocks.editMode.selectedGroups = [{ askId: 'ask-1', messages: [{ id: 'm1' }] }]
      renderBlankHost()
      openMenu()

      act(() => {
        mocks.dropdownProps.current.menu.items.find((item) => item.key === 'copy')!.onClick()
      })
      expect(mocks.editMode.handleCopy).toHaveBeenCalled()
    })
  })

  describe('DOM identity across an edit-mode flip', () => {
    const renderTree = () => (
      <MessageContextMenu topicId="t1">
        <div className="scroll-container" data-testid="scroll-container">
          <div id="message-m1">message content</div>
          <div id="message-m2">message content 2</div>
        </div>
      </MessageContextMenu>
    )

    it('keeps the same message DOM nodes when entering and leaving edit mode', () => {
      const { rerender } = render(renderTree())

      const scrollBefore = screen.getByTestId('scroll-container')
      const m1Before = document.getElementById('message-m1')!
      const m2Before = document.getElementById('message-m2')!

      // Enter edit mode.
      mocks.editMode.isEnabled = true
      rerender(renderTree())

      expect(screen.getByTestId('scroll-container')).toBe(scrollBefore)
      expect(document.getElementById('message-m1')).toBe(m1Before)
      expect(document.getElementById('message-m2')).toBe(m2Before)

      // Leave edit mode.
      mocks.editMode.isEnabled = false
      rerender(renderTree())

      expect(screen.getByTestId('scroll-container')).toBe(scrollBefore)
      expect(document.getElementById('message-m1')).toBe(m1Before)
      expect(document.getElementById('message-m2')).toBe(m2Before)
    })

    it('renders a single stable Dropdown host in both modes', () => {
      const { rerender } = render(renderTree())

      const hostBefore = screen.getByTestId('dropdown-host')

      mocks.editMode.isEnabled = true
      rerender(renderTree())

      expect(screen.getByTestId('dropdown-host')).toBe(hostBefore)
    })
  })
})
