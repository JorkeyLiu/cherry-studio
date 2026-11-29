/**
 * Expanded Inputbar Island + edit-mode Escape layering regression.
 *
 * Contract under test (single Escape performs exactly one layer action):
 * - Priority: open ToolPopover > expanded Island > edit-mode Escape.
 * - First Escape with an expanded island collapses the island only: edit
 *   mode stays enabled (no clear-selection, no mode exit).
 * - The next Escape resumes normal edit behavior (nonempty clears, empty
 *   exits), and this holds for BOTH listener mount orders — the island's
 *   capture-phase reservation is visible to the clipboard bubble listener
 *   regardless of registration order, so the test pins the contract instead
 *   of relying on accidentally-correct ordering.
 * - Three layers mounted together drain strictly top-down.
 *
 * Every keydown is dispatched from a focused descendant of the island, never
 * directly on `window`, so window capture provably runs before window bubble.
 */
import { createEvent, fireEvent, render } from '@testing-library/react'
import { useRef, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { spies } = vi.hoisted(() => ({
  spies: {
    handleCopy: vi.fn(),
    handleCut: vi.fn(),
    handlePaste: vi.fn(),
    handleDelete: vi.fn(),
    handleUndo: vi.fn(),
    handleRedo: vi.fn(),
    handleMoveFocus: vi.fn(),
    handleExtendSelection: vi.fn(),
    handleClearSelection: vi.fn(),
    toggleEditMode: vi.fn(),
    isEnabled: { current: true },
    selectedGroupIds: { current: [] as string[] }
  }
}))

vi.mock('@renderer/context/EditModeContext', () => ({
  useEditMode: () => ({
    isEnabled: spies.isEnabled.current,
    selectedGroupIds: spies.selectedGroupIds.current,
    handleCopy: spies.handleCopy,
    handleCut: spies.handleCut,
    handlePaste: spies.handlePaste,
    handleDelete: spies.handleDelete,
    handleUndo: spies.handleUndo,
    handleRedo: spies.handleRedo,
    handleMoveFocus: spies.handleMoveFocus,
    handleExtendSelection: spies.handleExtendSelection,
    handleClearSelection: spies.handleClearSelection,
    toggleEditMode: spies.toggleEditMode
  })
}))

// Same lightweight antd Popover stand-in as ToolPopoverEscapePriority.test.tsx:
// preserves the controlled `open` prop for assertions without portal behavior.
vi.mock('antd', async () => {
  const actual: any = await vi.importActual('antd')
  return {
    ...actual,
    Popover: ({ children, content, open }: any) => (
      <div data-testid="mock-popover" data-open={String(open)}>
        <div data-testid="mock-popover-content-wrap">{content}</div>
        <div data-testid="mock-popover-trigger">{children}</div>
      </div>
    )
  }
})

const { useClipboardKeyboard } = await import('@renderer/hooks/useClipboardKeyboard')
const { useInputbarIsland } = await import('../../hooks/useInputbarIsland')
const { default: ToolPopover } = await import('../ToolPopover')

function EditHarness() {
  useClipboardKeyboard()
  return null
}

function IslandHarness({
  expanded,
  onExpandedChange
}: {
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
}) {
  const islandRef = useRef<HTMLDivElement | null>(null)
  const capsuleRef = useRef<HTMLDivElement | null>(null)
  const { isExpanded } = useInputbarIsland({
    expanded,
    onExpandedChange,
    focusTextarea: () => {},
    resizeTextArea: () => {},
    islandRef,
    capsuleRef
  })
  return (
    <div ref={islandRef} data-testid="island" data-expanded={String(isExpanded)}>
      <textarea data-testid="island-composer" />
    </div>
  )
}

/** Controlled island + edit-mode harness; mount order flips bubble registration order. */
function TwoLayer({
  clipboardFirst,
  onExpandedChange
}: {
  clipboardFirst: boolean
  onExpandedChange: (expanded: boolean) => void
}) {
  const [expanded, setExpanded] = useState(true)
  const island = (
    <IslandHarness
      expanded={expanded}
      onExpandedChange={(value) => {
        onExpandedChange(value)
        setExpanded(value)
      }}
    />
  )
  return clipboardFirst ? (
    <>
      <EditHarness />
      {island}
    </>
  ) : (
    <>
      {island}
      <EditHarness />
    </>
  )
}

function ThreeLayer({
  onPopoverChange,
  onExpandedChange
}: {
  onPopoverChange: (open: boolean) => void
  onExpandedChange: (expanded: boolean) => void
}) {
  const [popoverOpen, setPopoverOpen] = useState(true)
  const [expanded, setExpanded] = useState(true)
  return (
    <>
      <EditHarness />
      <ToolPopover
        open={popoverOpen}
        onOpenChange={(value) => {
          onPopoverChange(value)
          setPopoverOpen(value)
        }}
        content={<div>content</div>}>
        <button type="button">trigger</button>
      </ToolPopover>
      <IslandHarness
        expanded={expanded}
        onExpandedChange={(value) => {
          onExpandedChange(value)
          setExpanded(value)
        }}
      />
    </>
  )
}

/** Dispatch Escape from a focused descendant so window capture runs before window bubble. */
function dispatchEscape(target: Element) {
  const event = createEvent.keyDown(target, { key: 'Escape' })
  fireEvent(target, event)
  return event
}

function blurActiveElement() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
}

describe('Inputbar island Escape priority over edit mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    spies.isEnabled.current = true
    spies.selectedGroupIds.current = []
    blurActiveElement()
  })

  it.each([true, false] as const)(
    'clipboardFirst=%s, nonempty: first Escape collapses island only, second clears selection',
    (clipboardFirst) => {
      spies.selectedGroupIds.current = ['g1']
      const onExpandedChange = vi.fn()
      const { getByTestId } = render(<TwoLayer clipboardFirst={clipboardFirst} onExpandedChange={onExpandedChange} />)
      const composer = getByTestId('island-composer') as HTMLTextAreaElement
      composer.focus()
      expect(document.activeElement).toBe(composer)

      const first = dispatchEscape(composer)

      expect(onExpandedChange).toHaveBeenCalledTimes(1)
      expect(onExpandedChange).toHaveBeenCalledWith(false)
      expect(getByTestId('island').getAttribute('data-expanded')).toBe('false')
      expect(spies.handleClearSelection).not.toHaveBeenCalled()
      expect(spies.toggleEditMode).not.toHaveBeenCalled()
      expect(first.defaultPrevented).toBe(true)

      spies.handleClearSelection.mockClear()
      spies.toggleEditMode.mockClear()

      const second = dispatchEscape(composer)

      expect(onExpandedChange).toHaveBeenCalledTimes(1)
      expect(second.defaultPrevented).toBe(true)
      expect(spies.handleClearSelection).toHaveBeenCalledTimes(1)
      expect(spies.toggleEditMode).not.toHaveBeenCalled()
    }
  )

  it.each([true, false] as const)(
    'clipboardFirst=%s, empty: first Escape collapses island only, second exits edit mode',
    (clipboardFirst) => {
      spies.selectedGroupIds.current = []
      const onExpandedChange = vi.fn()
      const { getByTestId } = render(<TwoLayer clipboardFirst={clipboardFirst} onExpandedChange={onExpandedChange} />)
      const composer = getByTestId('island-composer') as HTMLTextAreaElement
      composer.focus()

      dispatchEscape(composer)

      expect(onExpandedChange).toHaveBeenCalledTimes(1)
      expect(onExpandedChange).toHaveBeenCalledWith(false)
      expect(getByTestId('island').getAttribute('data-expanded')).toBe('false')
      expect(spies.handleClearSelection).not.toHaveBeenCalled()
      expect(spies.toggleEditMode).not.toHaveBeenCalled()

      spies.handleClearSelection.mockClear()
      spies.toggleEditMode.mockClear()

      const second = dispatchEscape(composer)

      expect(onExpandedChange).toHaveBeenCalledTimes(1)
      expect(second.defaultPrevented).toBe(true)
      expect(spies.toggleEditMode).toHaveBeenCalledTimes(1)
      expect(spies.toggleEditMode).toHaveBeenCalledWith(false)
      expect(spies.handleClearSelection).not.toHaveBeenCalled()
    }
  )

  it('three layers drain strictly top-down: popover, then island, then edit-mode clear', () => {
    spies.selectedGroupIds.current = ['g1']
    const onPopoverChange = vi.fn()
    const onExpandedChange = vi.fn()
    const { getByTestId } = render(<ThreeLayer onPopoverChange={onPopoverChange} onExpandedChange={onExpandedChange} />)
    const composer = getByTestId('island-composer') as HTMLTextAreaElement
    composer.focus()

    const first = dispatchEscape(composer)

    expect(onPopoverChange).toHaveBeenCalledTimes(1)
    expect(onPopoverChange).toHaveBeenCalledWith(false)
    expect(getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    expect(onExpandedChange).not.toHaveBeenCalled()
    expect(getByTestId('island').getAttribute('data-expanded')).toBe('true')
    expect(spies.handleClearSelection).not.toHaveBeenCalled()
    expect(spies.toggleEditMode).not.toHaveBeenCalled()
    expect(first.defaultPrevented).toBe(false)

    const second = dispatchEscape(composer)

    expect(onPopoverChange).toHaveBeenCalledTimes(1)
    expect(onExpandedChange).toHaveBeenCalledTimes(1)
    expect(onExpandedChange).toHaveBeenCalledWith(false)
    expect(getByTestId('island').getAttribute('data-expanded')).toBe('false')
    expect(spies.handleClearSelection).not.toHaveBeenCalled()
    expect(spies.toggleEditMode).not.toHaveBeenCalled()
    expect(second.defaultPrevented).toBe(true)

    const third = dispatchEscape(composer)

    expect(third.defaultPrevented).toBe(true)
    expect(spies.handleClearSelection).toHaveBeenCalledTimes(1)
    expect(spies.toggleEditMode).not.toHaveBeenCalled()
  })
})
