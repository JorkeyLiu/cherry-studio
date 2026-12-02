/**
 * DOM projection registry for streaming Markdown reveal.
 *
 * A unit is one text node produced by the already-parsed full document. Frames
 * only flip `display` / truncate a text node at a grapheme boundary; they never
 * re-render React, reparse Markdown, or rerun post-processing.
 *
 * IMPORTANT: `start`/`end` are hast SOURCE offsets while `text` is the RENDERED
 * text node. Markdown entities (`&amp;` -> `&`) and escapes (`\*` -> `*`) make
 * those lengths differ, so a raw `boundary - start` slice can cut a surrogate
 * pair or expose text ahead of the source cursor. Each unit caches its rendered
 * grapheme boundaries; projection floor-snaps onto them and reveals a length-
 * mismatched unit atomically at its end instead of guessing a partial cut.
 */
import { buildGraphemeIndex } from './revealStream'

export interface RevealUnit {
  element: HTMLElement
  text: string
  start: number
  end: number
  /** Grapheme starts of `text`, cached when the unit is registered. */
  cuts: number[]
  /** Source offsets map one code unit to one rendered code unit. */
  direct: boolean
}

/** Caller-supplied unit data; the registry derives cuts and directness. */
export type RevealUnitInput = Pick<RevealUnit, 'text' | 'start' | 'end'>

/** Largest cached rendered cut at or below a source-relative offset. */
const floorCut = (cuts: number[], raw: number): number => {
  let lo = 0
  let hi = cuts.length - 1
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (cuts[mid] <= raw) lo = mid
    else hi = mid - 1
  }
  return cuts[lo] ?? 0
}

/**
 * Rendered prefix that may be shown for a source boundary, or `null` when the
 * unit must stay hidden. Before the unit starts it is always hidden; a partial
 * source/rendered length mismatch is also hidden (atomic reveal at `end`) so
 * decoded entities and escapes can never be cut early or mid-grapheme.
 */
export const revealCut = (unit: RevealUnit, boundary: number): string | null => {
  if (boundary <= unit.start) return null
  if (boundary >= unit.end) return unit.text
  if (!unit.direct) return null
  return unit.text.slice(0, floorCut(unit.cuts, boundary - unit.start))
}

export class RevealRegistry {
  private readonly units = new Map<object, RevealUnit>()
  /** Terminal/exact state: later registrations must also start fully shown. */
  private fullyRevealed = false

  /**
   * `key` belongs to the React text wrapper, so a callback can unregister the
   * old unit even when React calls it with `null` after a prop change.
   */
  register(key: object, element: HTMLElement | null, unit: RevealUnitInput | null): void {
    if (!element || !unit) return
    const cuts = buildGraphemeIndex(unit.text).boundaries
    const direct = unit.end - unit.start === unit.text.length
    this.units.set(key, { element, ...unit, cuts, direct })
    element.style.display = this.fullyRevealed ? 'contents' : 'none'
    element.textContent = unit.text
  }

  unregister(key: object): void {
    this.units.delete(key)
  }

  /** Project every registered text unit against a source-offset boundary. */
  project(boundary: number): void {
    this.fullyRevealed = false
    for (const unit of this.units.values()) {
      if (!unit.element.isConnected) continue
      const prefix = revealCut(unit, boundary)
      if (prefix === null) {
        if (unit.element.style.display !== 'none') unit.element.style.display = 'none'
        continue
      }
      if (unit.element.style.display !== 'contents') unit.element.style.display = 'contents'
      if (unit.element.textContent !== prefix) unit.element.textContent = prefix
    }
  }

  /** Reveal everything; used for terminal/exact/hidden/reduced-motion states. */
  revealAll(): void {
    this.fullyRevealed = true
    for (const unit of this.units.values()) {
      if (!unit.element.isConnected) continue
      if (unit.element.style.display !== 'contents') unit.element.style.display = 'contents'
      if (unit.element.textContent !== unit.text) unit.element.textContent = unit.text
    }
  }

  clear(): void {
    this.units.clear()
    this.fullyRevealed = false
  }
}
