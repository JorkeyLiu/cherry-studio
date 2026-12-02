/**
 * Document-order row search: bounded index lookups over a list of rows whose
 * layout key is monotone along the list.
 *
 * The outline keeps every row mounted, so answering "which row is at the box
 * edge" by scanning the row list costs one rect read per row on every scroll
 * and every geometry decision — the hot spot of a long route. Rows are laid out
 * in document order, so a row's top/bottom edge only grows as its index grows;
 * that monotonicity turns both questions into binary searches: O(log n) rect
 * reads, and the same cost for a short and a long route.
 *
 * Pure and DOM-free by design: the caller passes the row count and the monotone
 * predicate, so one helper serves every band question the rail asks (the
 * collapsed rail's first/last visible tick, the first row in view for the
 * reading anchor). No caching, no state, no observers, no timers.
 */

/**
 * First index whose predicate holds — the resolved edge of a band that starts
 * where `holds` starts returning true. `holds` must be monotone in index (false
 * ... false, true ... true); a caller reading a mutable layout must therefore
 * read the same snapshot for every probe, which rect reads within one task do.
 * Returns -1 when no index holds.
 */
export function findFirstIndexWhere(rowCount: number, holds: (index: number) => boolean): number {
  let low = 0
  let high = rowCount - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (holds(mid)) {
      found = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return found
}

/**
 * Last index whose predicate holds — the resolved edge of a band that ends
 * where `holds` stops returning true. Same monotonicity requirement and same
 * -1-when-empty result as `findFirstIndexWhere`.
 */
export function findLastIndexWhere(rowCount: number, holds: (index: number) => boolean): number {
  let low = 0
  let high = rowCount - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (holds(mid)) {
      found = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return found
}
