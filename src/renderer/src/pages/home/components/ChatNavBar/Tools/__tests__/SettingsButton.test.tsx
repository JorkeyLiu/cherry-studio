/**
 * SettingsButton (navbar) Escape dismissal + tooltip gating.
 *
 * Verifies (without asserting any settings content or Tooltip title text):
 *  - the controlled Popover keeps its bottom placement and 272 width;
 *  - hover opens the tooltip with a boolean open prop (never undefined) while
 *    mouseEnterDelay stays 0.8;
 *  - click opens the popover and forces the tooltip off; hover opens arriving
 *    while open are ignored;
 *  - Escape closes through the shared hook with the consumed marker and no
 *    preventDefault, a second Escape is a no-op, IME composition lets
 *    through, close never auto-shows the tooltip, and the next genuine hover
 *    re-opens it.
 */
import { TOOL_POPOVER_ESCAPE_CONSUMED } from '@renderer/utils/toolPopoverEscape'
import { createEvent, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('i18next', () => ({
  t: (key: string) => key
}))

vi.mock('lucide-react', () => ({
  Settings2: () => <span data-testid="settings-icon" />
}))

vi.mock('../MessageSettings', () => ({
  default: () => <div data-testid="message-settings-stub" />
}))

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<any>()
  const React = await import('react')
  // Mount generation: proves the Tooltip remounts (fresh rc instance) on
  // every popover toggle instead of surviving with stale timers/state.
  let mockTooltipMounts = 0
  return {
    ...actual,
    // Controlled stand-in: preserves `open`/placement/styles for assertions
    // and emulates antd trigger="click" toggling via onOpenChange.
    Popover: ({ children, content, open, onOpenChange, placement, styles }: any) => (
      <div
        data-testid="mock-popover"
        data-open={String(open)}
        data-placement={placement}
        data-width={styles?.root?.width}
        onClick={() => onOpenChange?.(!open)}>
        <div data-testid="mock-popover-content-wrap">{content}</div>
        <div data-testid="mock-popover-trigger">{children}</div>
      </div>
    ),
    // Hover/focus stand-in: routes mouse enter/leave through the Tooltip
    // `onOpenChange` exactly like the real antd trigger does.
    Tooltip: ({ children, title, mouseEnterDelay, open, onOpenChange }: any) => {
      const [mountId] = React.useState(() => {
        mockTooltipMounts += 1
        return mockTooltipMounts
      })
      return (
        <div
          data-testid="navbar-settings-tooltip"
          data-title={typeof title === 'string' ? title : ''}
          data-mouse-enter-delay={String(mouseEnterDelay)}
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

import SettingsButton from '../SettingsButton'

describe('SettingsButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function openPopover() {
    render(<SettingsButton />)
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    fireEvent.click(screen.getByTestId('navbar-settings-button'))
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('true')
  }

  it('keeps the bottom placement and 272 width', () => {
    render(<SettingsButton />)

    expect(screen.getByTestId('mock-popover').getAttribute('data-placement')).toBe('bottom')
    expect(screen.getByTestId('mock-popover').getAttribute('data-width')).toBe('272')
  })

  it('hover opens the tooltip with a boolean open prop, keeping mouseEnterDelay 0.8', () => {
    render(<SettingsButton />)

    fireEvent.mouseEnter(screen.getByTestId('navbar-settings-tooltip'))
    const tooltip = screen.getByTestId('navbar-settings-tooltip')
    expect(tooltip.getAttribute('data-open')).toBe('true')
    expect(tooltip.getAttribute('data-open')).not.toBe('undefined')
    expect(tooltip.getAttribute('data-mouse-enter-delay')).toBe('0.8')

    fireEvent.mouseLeave(screen.getByTestId('navbar-settings-tooltip'))
    expect(screen.getByTestId('navbar-settings-tooltip').getAttribute('data-open')).toBe('false')
  })

  it('click opens the popover and forces the tooltip off; hover opens while open are ignored', () => {
    render(<SettingsButton />)
    fireEvent.mouseEnter(screen.getByTestId('navbar-settings-tooltip'))
    expect(screen.getByTestId('navbar-settings-tooltip').getAttribute('data-open')).toBe('true')

    fireEvent.click(screen.getByTestId('navbar-settings-button'))
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('true')
    expect(screen.getByTestId('navbar-settings-tooltip').getAttribute('data-open')).toBe('false')

    fireEvent.mouseEnter(screen.getByTestId('navbar-settings-tooltip'))
    expect(screen.getByTestId('navbar-settings-tooltip').getAttribute('data-open')).toBe('false')
    expect(screen.getByTestId('message-settings-stub')).toBeInTheDocument()
  })

  it('Escape closes with the consumed marker and no preventDefault, never auto-showing the tooltip', () => {
    openPopover()

    const target = screen.getByTestId('navbar-settings-button')
    const event = createEvent.keyDown(target, { key: 'Escape' })
    fireEvent(target, event)

    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    expect((event as unknown as Record<string, unknown>)[TOOL_POPOVER_ESCAPE_CONSUMED]).toBe(true)
    expect(event.defaultPrevented).toBe(false)
    expect(screen.getByTestId('navbar-settings-tooltip').getAttribute('data-open')).toBe('false')
  })

  it('the next genuine hover after Escape close re-opens the tooltip', () => {
    openPopover()
    const target = screen.getByTestId('navbar-settings-button')
    fireEvent(target, createEvent.keyDown(target, { key: 'Escape' }))
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    expect(screen.getByTestId('navbar-settings-tooltip').getAttribute('data-open')).toBe('false')

    fireEvent.mouseEnter(screen.getByTestId('navbar-settings-tooltip'))
    expect(screen.getByTestId('navbar-settings-tooltip').getAttribute('data-open')).toBe('true')
  })

  it('remounts the Tooltip on every popover toggle (fresh rc instance per window)', () => {
    openPopover()
    const openMount = screen.getByTestId('navbar-settings-tooltip').getAttribute('data-mount')
    expect(openMount).not.toBeNull()

    // Close toggle: flips back, so the close window gets a fresh instance
    // with no stale timers or inner hover state.
    const target = screen.getByTestId('navbar-settings-button')
    fireEvent(target, createEvent.keyDown(target, { key: 'Escape' }))
    expect(screen.getByTestId('mock-popover').getAttribute('data-open')).toBe('false')
    expect(screen.getByTestId('navbar-settings-tooltip').getAttribute('data-mount')).not.toBe(openMount)
  })

  it('a second Escape after close is a no-op', () => {
    openPopover()
    const target = screen.getByTestId('navbar-settings-button')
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
    const target = screen.getByTestId('navbar-settings-button')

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
