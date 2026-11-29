/**
 * `useControlledTooltip` pins the root-cause invariant for popover-trigger
 * tooltips: `open` stays boolean forever, so no stale hover survives the
 * popover window to flash on close.
 *
 * - `tooltipOpen` starts false and becomes true only via
 *   `handleTooltipOpenChange(true)` while the popover is closed;
 * - opening the popover forces a queued hover back to false, and opens
 *   arriving while open are ignored;
 * - closing never auto-opens; the next genuine open flows normally;
 * - closes always apply, so the keyboard focus path is never blocked.
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { useControlledTooltip } from '../useControlledTooltip'

describe('useControlledTooltip', () => {
  it('starts closed and opens via onOpenChange(true) while the popover is closed', () => {
    const { result } = renderHook(() => useControlledTooltip(false))
    expect(result.current.tooltipOpen).toBe(false)

    act(() => result.current.handleTooltipOpenChange(true))
    expect(result.current.tooltipOpen).toBe(true)

    act(() => result.current.handleTooltipOpenChange(false))
    expect(result.current.tooltipOpen).toBe(false)
  })

  it('forces a queued hover off when the popover opens', () => {
    const { result, rerender } = renderHook(({ open }) => useControlledTooltip(open), {
      initialProps: { open: false }
    })
    act(() => result.current.handleTooltipOpenChange(true))
    expect(result.current.tooltipOpen).toBe(true)

    rerender({ open: true })
    expect(result.current.tooltipOpen).toBe(false)
  })

  it('ignores opens arriving while the popover is open', () => {
    const { result } = renderHook(() => useControlledTooltip(true))
    expect(result.current.tooltipOpen).toBe(false)

    act(() => result.current.handleTooltipOpenChange(true))
    expect(result.current.tooltipOpen).toBe(false)
  })

  it('closing the popover never auto-opens; the next genuine open flows normally', () => {
    const { result, rerender } = renderHook(({ open }) => useControlledTooltip(open), {
      initialProps: { open: false }
    })
    act(() => result.current.handleTooltipOpenChange(true))
    rerender({ open: true })
    expect(result.current.tooltipOpen).toBe(false)

    // A hover open arriving mid-popover is dropped.
    act(() => result.current.handleTooltipOpenChange(true))
    expect(result.current.tooltipOpen).toBe(false)

    // Close: still closed, no auto-open.
    rerender({ open: false })
    expect(result.current.tooltipOpen).toBe(false)

    // Next genuine hover re-opens.
    act(() => result.current.handleTooltipOpenChange(true))
    expect(result.current.tooltipOpen).toBe(true)
  })

  it('closes always apply, including while the popover is open', () => {
    const { result } = renderHook(() => useControlledTooltip(false))
    act(() => result.current.handleTooltipOpenChange(true))
    expect(result.current.tooltipOpen).toBe(true)

    // Blur/mouse-leave close is never blocked (keyboard focus path included).
    act(() => result.current.handleTooltipOpenChange(false))
    expect(result.current.tooltipOpen).toBe(false)
  })

  it('flips tooltipKey on every popover toggle for the remount discipline', () => {
    const { result, rerender } = renderHook(({ open }) => useControlledTooltip(open), {
      initialProps: { open: false }
    })
    const closedKey = result.current.tooltipKey
    expect(typeof closedKey).toBe('string')

    // Open toggle: a new key, so the Tooltip remounts and any pending
    // hover-delay timer from the opening click dies with the old instance.
    rerender({ open: true })
    expect(result.current.tooltipKey).not.toBe(closedKey)

    // Close toggle: flips back, so the close window gets a fresh instance
    // with no stale timers or inner hover state.
    const openKey = result.current.tooltipKey
    rerender({ open: false })
    expect(result.current.tooltipKey).not.toBe(openKey)
    expect(result.current.tooltipKey).toBe(closedKey)
  })
})
