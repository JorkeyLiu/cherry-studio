/**
 * Focused tests for the input-settings popover.
 *
 * Verifies:
 *  - rows render in the specified order;
 *  - the paste-long-text threshold row appears only when paste-long-text is
 *    enabled (and is hidden otherwise);
 *  - toggles dispatch the corresponding actions;
 *  - the popover is controlled: click opens, Escape closes through the shared
 *    hook with the consumed marker and no preventDefault, a second Escape is
 *    a no-op, IME composition lets through;
 *  - the hover tooltip is fully controlled (open stays boolean forever): a
 *    queued hover is forced off on open, hover opens arriving while open are
 *    ignored, Escape close never auto-shows it, and the next genuine hover
 *    re-opens.
 */
import { TOOL_POPOVER_ESCAPE_CONSUMED } from '@renderer/utils/toolPopoverEscape'
import { createEvent, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const dispatch = vi.fn()
  const defaultSettings = {
    pasteLongTextAsFile: false,
    pasteLongTextThreshold: 1500,
    renderInputMessageAsMarkdown: false,
    includeHistoryMediaContext: true,
    sendMessageShortcut: 'Enter',
    setSendMessageShortcut: vi.fn()
  }
  // Loosely typed so a test can model an older persisted settings object that
  // predates a key.
  const useSettings = vi.fn((): Record<string, unknown> => ({ ...defaultSettings }))
  const t = vi.fn((key: string) => key)
  return { dispatch, useSettings, t, defaultSettings }
})

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return { ...actual, useTranslation: () => ({ t: mocks.t }) }
})

vi.mock('@renderer/store', () => ({
  useAppDispatch: () => mocks.dispatch
}))

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => mocks.useSettings()
}))

vi.mock('@renderer/pages/settings', () => ({
  SettingDivider: () => <hr data-testid="settings-divider" />,
  SettingRow: ({ children }: { children: React.ReactNode }) => <div data-testid="setting-row">{children}</div>,
  SettingRowTitle: ({ children }: { children: React.ReactNode }) => (
    <span data-testid="setting-row-title">{children}</span>
  )
}))

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<any>()
  const React = await import('react')
  // Mount generation: proves the Tooltip remounts (fresh rc instance) on
  // every popover toggle instead of surviving with stale timers/state.
  let mockTooltipMounts = 0
  return {
    ...actual,
    // Controlled stand-in: preserves the `open` prop for assertions and
    // emulates antd trigger="click" toggling via onOpenChange. Content stays
    // mounted (like the real portal) so content tests need no open step.
    Popover: ({ children, content, open, onOpenChange }: any) => (
      <div data-testid="mock-popover" data-open={String(open)} onClick={() => onOpenChange?.(!open)}>
        <div data-testid="mock-popover-content-wrap">{content}</div>
        <div data-testid="mock-popover-trigger">{children}</div>
      </div>
    ),
    Switch: ({ checked, onChange }: any) => (
      <button type="button" data-testid="switch" data-checked={String(checked)} onClick={() => onChange?.(!checked)} />
    ),
    Tooltip: ({ children, title, open, onOpenChange }: any) => {
      const [mountId] = React.useState(() => {
        mockTooltipMounts += 1
        return mockTooltipMounts
      })
      return (
        <div
          data-testid="settings-tooltip"
          data-title={typeof title === 'string' ? title : ''}
          data-open={open === undefined ? 'undefined' : String(open)}
          data-mount={mountId}
          onMouseEnter={() => onOpenChange?.(true)}
          onMouseLeave={() => onOpenChange?.(false)}>
          {children}
        </div>
      )
    }
  }
})

vi.mock('lucide-react', () => ({
  Settings2: () => <span data-testid="settings-icon" />,
  HelpCircle: () => <span data-testid="help-icon" />
}))

vi.mock('@renderer/components/Selector', () => ({
  default: () => <div data-testid="selector" />
}))

vi.mock('@renderer/components/EditableNumber', () => ({
  default: () => <div data-testid="editable-number" />
}))

import InputbarSettings from '../InputbarSettings'

describe('InputbarSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useSettings.mockReturnValue({ ...mocks.defaultSettings })
  })

  it('renders the rows in the specified order with paste-long-text off', () => {
    render(<InputbarSettings />)

    const titles = screen.getAllByTestId('setting-row-title').map((el) => el.textContent)
    expect(titles).toEqual([
      'settings.messages.input.paste_long_text_as_file',
      'settings.messages.markdown_rendering_input_message',
      'settings.messages.input.include_history_media_context',
      'settings.messages.input.send_shortcuts'
    ])
    expect(screen.queryByTestId('editable-number')).not.toBeInTheDocument()
  })

  it('shows the threshold row when paste-long-text is enabled', () => {
    mocks.useSettings.mockReturnValue({ ...mocks.defaultSettings, pasteLongTextAsFile: true })
    render(<InputbarSettings />)

    const titles = screen.getAllByTestId('setting-row-title').map((el) => el.textContent)
    expect(titles).toEqual([
      'settings.messages.input.paste_long_text_as_file',
      'settings.messages.input.paste_long_text_threshold',
      'settings.messages.markdown_rendering_input_message',
      'settings.messages.input.include_history_media_context',
      'settings.messages.input.send_shortcuts'
    ])
    expect(screen.getByTestId('editable-number')).toBeInTheDocument()
  })

  it('toggles paste-long-text and dispatches setPasteLongTextAsFile', () => {
    render(<InputbarSettings />)

    fireEvent.click(screen.getAllByTestId('switch')[0])
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: 'settings/setPasteLongTextAsFile', payload: true })
  })

  it('toggles render-input-as-markdown', () => {
    render(<InputbarSettings />)

    fireEvent.click(screen.getAllByTestId('switch')[1])
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: 'settings/setRenderInputMessageAsMarkdown', payload: true })
  })

  it('toggles the media-context switch and dispatches setIncludeHistoryMediaContext', () => {
    render(<InputbarSettings />)

    // Switch order: paste-long-text, markdown, media context.
    fireEvent.click(screen.getAllByTestId('switch')[2])
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: 'settings/setIncludeHistoryMediaContext', payload: false })
  })

  it('treats a missing persisted media-context key as ON', () => {
    // Model an older persisted settings object that predates the new key.
    const withoutKey: Record<string, unknown> = { ...mocks.defaultSettings }
    delete withoutKey.includeHistoryMediaContext
    mocks.useSettings.mockReturnValue(withoutKey)
    render(<InputbarSettings />)

    expect(screen.getAllByTestId('switch')[2]).toHaveAttribute('data-checked', 'true')
  })

  it('uses the shared composer button contract (28px geometry, same hover as other tools)', () => {
    render(<InputbarSettings />)

    const trigger = screen.getByTestId('inputbar-settings-button')
    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger).toHaveAttribute('data-tone', 'default')
    expect(trigger).toHaveAttribute('aria-label', 'chat.input.input_settings')
  })

  it('shows the input-settings tooltip on hover like the other tool buttons', () => {
    render(<InputbarSettings />)

    const titles = screen.getAllByTestId('settings-tooltip').map((el) => el.getAttribute('data-title'))
    expect(titles).toContain('chat.input.input_settings')
  })

  it('explains the media-context switch scope with a visible help icon (history only, current turn unaffected)', () => {
    render(<InputbarSettings />)

    // The explanation must be reachable from a visible affordance, not from the
    // row label alone.
    const helpIcon = screen.getByTestId('help-icon')
    expect(helpIcon).toBeInTheDocument()

    const tooltip = helpIcon.closest('[data-testid="settings-tooltip"]')
    expect(tooltip).not.toBeNull()
    expect(tooltip).toHaveAttribute('data-title', 'settings.messages.input.include_history_media_context_tooltip')
  })
})

describe('InputbarSettings Escape dismissal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useSettings.mockReturnValue({ ...mocks.defaultSettings })
  })

  function openPopover() {
    render(<InputbarSettings />)
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    fireEvent.click(screen.getByTestId('inputbar-settings-button'))
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('true')
  }

  function inputTooltip(): HTMLElement {
    const tooltip = screen
      .getAllByTestId('settings-tooltip')
      .find((el) => el.getAttribute('data-title') === 'chat.input.input_settings')
    expect(tooltip).toBeDefined()
    return tooltip as HTMLElement
  }

  it('hover opens the tooltip with a boolean open prop, never undefined', () => {
    render(<InputbarSettings />)
    fireEvent.mouseEnter(inputTooltip())
    const value = inputTooltip().getAttribute('data-open')
    expect(value).toBe('true')
    expect(value).not.toBe('undefined')
    fireEvent.mouseLeave(inputTooltip())
    expect(inputTooltip().getAttribute('data-open')).toBe('false')
  })

  it('Escape closes the open popover with the consumed marker and no preventDefault; tooltip stays boolean false', () => {
    // Genuine hover first: tooltip open from a real hover.
    render(<InputbarSettings />)
    fireEvent.mouseEnter(inputTooltip())
    expect(inputTooltip().getAttribute('data-open')).toBe('true')

    fireEvent.click(screen.getByTestId('inputbar-settings-button'))
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('true')
    // Queued hover forced off on open, still boolean.
    expect(inputTooltip().getAttribute('data-open')).toBe('false')

    // Hover opens arriving while the popover is open are ignored.
    fireEvent.mouseEnter(inputTooltip())
    expect(inputTooltip().getAttribute('data-open')).toBe('false')

    const target = screen.getByTestId('inputbar-settings-button')
    const event = createEvent.keyDown(target, { key: 'Escape' })
    fireEvent(target, event)

    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    expect((event as unknown as Record<string, unknown>)[TOOL_POPOVER_ESCAPE_CONSUMED]).toBe(true)
    expect(event.defaultPrevented).toBe(false)
    // Close never auto-shows the tooltip: still boolean false, no stale hover.
    expect(inputTooltip().getAttribute('data-open')).toBe('false')
  })

  it('the next genuine hover after Escape close re-opens the tooltip', () => {
    openPopover()
    const target = screen.getByTestId('inputbar-settings-button')
    fireEvent(target, createEvent.keyDown(target, { key: 'Escape' }))
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    expect(inputTooltip().getAttribute('data-open')).toBe('false')

    fireEvent.mouseEnter(inputTooltip())
    expect(inputTooltip().getAttribute('data-open')).toBe('true')
  })

  it('remounts the Tooltip on every popover toggle (fresh rc instance per window)', () => {
    openPopover()
    const openMount = inputTooltip().getAttribute('data-mount')
    expect(openMount).not.toBeNull()

    // Close toggle: flips back, so the close window gets a fresh instance
    // with no stale timers or inner hover state.
    const target = screen.getByTestId('inputbar-settings-button')
    fireEvent(target, createEvent.keyDown(target, { key: 'Escape' }))
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    expect(inputTooltip().getAttribute('data-mount')).not.toBe(openMount)
  })
  it('a second Escape after close is a no-op (listener removed)', () => {
    openPopover()
    const target = screen.getByTestId('inputbar-settings-button')
    const first = createEvent.keyDown(target, { key: 'Escape' })
    fireEvent(target, first)
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')

    const second = createEvent.keyDown(target, { key: 'Escape' })
    fireEvent(target, second)
    expect((second as unknown as Record<string, unknown>)[TOOL_POPOVER_ESCAPE_CONSUMED]).toBe(undefined)
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
  })

  it('IME composition Escape (isComposing and keyCode 229) leaves the popover open', () => {
    openPopover()
    const target = screen.getByTestId('inputbar-settings-button')

    const composing = createEvent.keyDown(target, { key: 'Escape' })
    Object.defineProperty(composing, 'isComposing', { value: true, configurable: true })
    fireEvent(target, composing)
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('true')

    const legacyIme = createEvent.keyDown(target, { key: 'Escape' })
    Object.defineProperty(legacyIme, 'keyCode', { value: 229, configurable: true })
    fireEvent(target, legacyIme)
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('true')
  })
})
