import { describe, expect, it } from 'vitest'

import { findFirstIndexWhere, findLastIndexWhere } from '../navRowSearch'

/**
 * Bounded band search over a document-ordered row list: the outline keeps every
 * row mounted, so the rail's "which row is at the box edge" questions must not
 * cost one probe per row on a long route. These cases pin the two properties
 * the rail depends on — the resolved edge is exact for any band, and the number
 * of layout probes stays logarithmic in the row count.
 */

/** Probe counter over a monotone band: indexes from `start` up hold. */
const bandProbes = (start: number) => {
  let probes = 0
  const holds = (index: number) => {
    probes += 1
    return index >= start
  }
  return { holds, probesOf: () => probes }
}

/** Every band position is exact, and a probe budget holds for each of them. */
const probeBudgetOf = (rowCount: number) => Math.ceil(Math.log2(rowCount + 1)) + 1

describe('navRowSearch bounded band edges', () => {
  it('resolves the first and last row of the whole list, whatever its size', () => {
    for (const rowCount of [1, 2, 3, 7, 46, 123, 500]) {
      expect(findFirstIndexWhere(rowCount, () => true)).toBe(0)
      expect(findLastIndexWhere(rowCount, () => true)).toBe(rowCount - 1)
    }
  })

  it('reports -1 when no row holds, so an empty band writes nothing', () => {
    for (const rowCount of [0, 1, 5, 500]) {
      expect(findFirstIndexWhere(rowCount, () => false)).toBe(-1)
      expect(findLastIndexWhere(rowCount, () => false)).toBe(-1)
    }
    expect(findFirstIndexWhere(0, () => true)).toBe(-1)
    expect(findLastIndexWhere(0, () => true)).toBe(-1)
  })

  it('finds the exact edge of every band in a long list', () => {
    const rowCount = 500
    for (const start of [0, 1, 2, 137, 249, 250, 251, 499]) {
      const first = bandProbes(start)
      expect(findFirstIndexWhere(rowCount, first.holds)).toBe(start)

      let probes = 0
      const lastHolds = (index: number) => {
        probes += 1
        return index < start
      }
      expect(findLastIndexWhere(rowCount, lastHolds)).toBe(start - 1)
      expect(probes).toBeLessThanOrEqual(probeBudgetOf(rowCount))
    }
  })

  it('stays logarithmic: a long route costs no more probes than a short one', () => {
    for (const rowCount of [46, 123, 500, 5000]) {
      for (const start of [0, Math.floor(rowCount / 3), Math.floor(rowCount / 2), rowCount - 1]) {
        const first = bandProbes(start)
        expect(findFirstIndexWhere(rowCount, first.holds)).toBe(start)
        expect(first.probesOf()).toBeLessThanOrEqual(probeBudgetOf(rowCount))

        let probes = 0
        const lastHolds = (index: number) => {
          probes += 1
          return index <= start
        }
        expect(findLastIndexWhere(rowCount, lastHolds)).toBe(start)
        expect(probes).toBeLessThanOrEqual(probeBudgetOf(rowCount))
      }
    }
  })
})
