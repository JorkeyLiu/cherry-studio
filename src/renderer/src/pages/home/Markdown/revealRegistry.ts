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
 *
 * Once a unit is fully shown it leaves the active set, so later frames do not
 * re-read/re-style it. Registration is retained for resets, non-prefix rewrites,
 * block switches, terminal reveals and late (math/plugin) registrations; a
 * backwards boundary rebuilds the active set from every registered unit.
 */
import { buildGraphemeIndex } from './revealStream'

export interface RevealUnit {
  element: HTMLElement
  text: string
  start: number
  end: number
  /**
   * Grapheme starts of `text`. Built only when a partial cut actually needs
   * them, then cached for this registered text; a replace with different text
   * drops the cache and a reset drops the unit.
   */
  cuts: number[] | null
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

/** Grapheme starts for a unit, segmented once on the first partial cut. */
const cutsOf = (unit: RevealUnit): number[] => {
  if (unit.cuts === null) unit.cuts = buildGraphemeIndex(unit.text).boundaries
  return unit.cuts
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
  return unit.text.slice(0, floorCut(cutsOf(unit), boundary - unit.start))
}

export class RevealRegistry {
  private readonly units = new Map<object, RevealUnit>()
  /** Keys whose visible state can still change at a future boundary. */
  private readonly active = new Set<object>()
  /** Terminal/exact state: later registrations must also start fully shown. */
  private fullyRevealed = false
  /** Most recent projected boundary; used to initialize re-registered units. */
  private lastBoundary = 0

  /**
   * `key` belongs to the React text wrapper, so a callback can unregister the
   * old unit even when React calls it with `null` after a prop change.
   */
  register(key: object, element: HTMLElement | null, unit: RevealUnitInput | null): void {
    if (!element || !unit) return
    // Re-registering the same text keeps its cached cuts; any replacement text
    // starts uncached so stale boundaries can never outlive their text.
    const previous = this.units.get(key)
    const cuts = previous?.text === unit.text ? previous.cuts : null
    const direct = unit.end - unit.start === unit.text.length
    const next: RevealUnit = { element, ...unit, cuts, direct }
    this.units.set(key, next)

    if (this.fullyRevealed) {
      this.active.delete(key)
      this.showFully(next)
      return
    }

    // The node always carries the full rendered text; visibility is a separate
    // display/prefix decision. A growing node keeps its DOM identity, so also
    // project the last boundary immediately to avoid hiding already-shown text
    // for a frame while the next animation frame catches up.
    element.textContent = unit.text
    const prefix = revealCut(next, this.lastBoundary)
    this.applyPrefix(next, prefix)
    if (prefix === null || prefix !== next.text) this.active.add(key)
    else this.active.delete(key)
  }

  unregister(key: object): void {
    this.units.delete(key)
    this.active.delete(key)
  }

  /** Project only still-changing units against a source-offset boundary. */
  project(boundary: number): void {
    // After revealAll the active set is stale; a backwards cursor can also
    // un-complete units. Both cases rebuild from every registered unit.
    const rebuild = this.fullyRevealed || boundary < this.lastBoundary
    this.fullyRevealed = false
    this.lastBoundary = boundary

    if (rebuild) {
      this.active.clear()
      for (const [key, unit] of this.units) {
        if (!unit.element.isConnected) continue
        if (this.projectUnit(unit, boundary)) this.active.add(key)
      }
      return
    }

    for (const key of this.active) {
      const unit = this.units.get(key)
      if (!unit || !unit.element.isConnected) continue
      if (!this.projectUnit(unit, boundary)) this.active.delete(key)
    }
  }

  /** Reveal everything; used for terminal/exact/hidden/reduced-motion states. */
  revealAll(): void {
    this.fullyRevealed = true
    for (const unit of this.units.values()) {
      if (!unit.element.isConnected) continue
      this.showFully(unit)
    }
  }

  clear(): void {
    this.units.clear()
    this.active.clear()
    this.fullyRevealed = false
    this.lastBoundary = 0
  }

  private applyPrefix(unit: RevealUnit, prefix: string | null): void {
    if (prefix === null) {
      if (unit.element.style.display !== 'none') unit.element.style.display = 'none'
      return
    }
    if (unit.element.style.display !== 'contents') unit.element.style.display = 'contents'
    if (unit.element.textContent !== prefix) unit.element.textContent = prefix
  }

  /** Returns true while the unit can still change at a later boundary. */
  private projectUnit(unit: RevealUnit, boundary: number): boolean {
    const prefix = revealCut(unit, boundary)
    this.applyPrefix(unit, prefix)
    return prefix === null || prefix !== unit.text
  }

  private showFully(unit: RevealUnit): void {
    if (unit.element.style.display !== 'contents') unit.element.style.display = 'contents'
    if (unit.element.textContent !== unit.text) unit.element.textContent = unit.text
  }
}
