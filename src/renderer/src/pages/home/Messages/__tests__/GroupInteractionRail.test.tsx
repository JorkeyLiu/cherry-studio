import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import {
  INTERACTION_RAIL_COLLAPSED_HEIGHT_PX,
  INTERACTION_RAIL_HIT_WIDTH_PX,
  INTERACTION_RAIL_LINE_WIDTH_PX,
  InteractionRailHitTarget,
  InteractionRailLine
} from '../GroupInteractionRail'

/**
 * Direct contract of the shared interaction rail: the single stroke / hit /
 * hover / focus styling the fold and the message-group edge both use. Pixel
 * defaults stay 1px line, 8px hit, 20px collapsed short line; idle lines stay
 * neutral and restore caller semantic color when active.
 */
describe('GroupInteractionRail', () => {
  it('keeps the group rail pixel defaults (1px line, 8px hit, 20px collapsed)', () => {
    expect(INTERACTION_RAIL_LINE_WIDTH_PX).toBe(1)
    expect(INTERACTION_RAIL_HIT_WIDTH_PX).toBe(8)
    expect(INTERACTION_RAIL_COLLAPSED_HEIGHT_PX).toBe(20)
  })

  it('renders a neutral idle line and restores caller color when active', () => {
    const { rerender } = render(<InteractionRailLine $color="var(--color-border)" $active={false} />)
    const line = document.querySelector('div')
    expect(line).not.toBeNull()
    // No tooltip or business semantics on the shared primitive.
    expect(line?.getAttribute('title')).toBeNull()

    rerender(<InteractionRailLine $color="var(--color-border)" $active={true} />)
    expect(document.querySelector('div')).not.toBeNull()
  })

  it('paints the optional caller active color when active on the 1px stroke', () => {
    render(<InteractionRailLine $color="var(--color-border)" $active $activeColor="var(--color-primary)" />)
    const css = Array.from(document.querySelectorAll('style'))
      .map((element) => (element.textContent ?? '').replace(/\s+/g, ''))
      .join('')
    // The fold branch: a clearly visible color, 1px stroke, no width change.
    expect(css).toContain('background-color:var(--color-primary)')
    expect(css).toContain('width:1px')
    // The line is an explicit block box, never inline-sized.
    expect(css).toContain('display:block')
    expect(css).toContain('box-sizing:border-box')
  })

  it('restores the group $color when active and stays neutral at rest', () => {
    const { rerender } = render(<InteractionRailLine $color="rgb(100, 120, 200)" $active={false} />)
    let css = Array.from(document.querySelectorAll('style'))
      .map((element) => (element.textContent ?? '').replace(/\s+/g, ''))
      .join('')
    expect(css).toContain('color-mix(in srgb,var(--color-text-3) 38%,transparent)'.replace(/\s+/g, ''))

    rerender(<InteractionRailLine $color="rgb(100, 120, 200)" $active />)
    css = Array.from(document.querySelectorAll('style'))
      .map((element) => (element.textContent ?? '').replace(/\s+/g, ''))
      .join('')
    expect(css).toContain('background-color:rgb(100,120,200)')
  })

  it('renders a transparent hit target that stays a focusable button with no title', () => {
    render(<InteractionRailHitTarget type="button" data-testid="shared-rail-hit" aria-label="rail" />)
    const hit = screen.getByTestId('shared-rail-hit')
    expect(hit.tagName).toBe('BUTTON')
    expect(hit).not.toHaveAttribute('title')
  })
})
