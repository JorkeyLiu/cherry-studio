import type { TopicBranchWire } from '@renderer/services/db/types'

/**
 * Shared pure rule for the branch-tree projection: breadcrumb path plus child
 * branches grouped by anchor message ID with deterministic
 * `(createdAt, id)` ordering.
 *
 * Single home for the rule duplicated by the Redux selectors and the
 * route-scoped `useBranchTree` projection. Semantics stay fixed:
 * - `branchId` null addresses the main route (path `[]`).
 * - Path walks parent links leaf-first (depth < 64), cycle-safe, stops at a
 *   missing parent; an unknown branch yields `[]`, a broken chain yields the
 *   resolvable suffix, then reverses to root-first.
 * - Children group by `anchorMessageId` under one parent level
 *   (`parentBranchId` null = level-1 of the main route); route children cover
 *   the addressed route's own level plus every ancestor level.
 * - Every grouped/flat list orders by `(createdAt ?? '', id)`.
 *
 * Not a semantics change: selected/displayed/snapshot/clipboard distinctions,
 * fork placement, and every other sort domain stay with their owners.
 */

/** Deterministic branch order shared by every grouped/flat child list. */
export function compareBranchOrder(a: TopicBranchWire, b: TopicBranchWire): number {
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id)
}

/**
 * Breadcrumb path for a route: root-first nodes from the level-1 ancestor
 * down to the addressed branch. `[]` for the main route or an unknown branch;
 * a broken chain returns the resolvable suffix. Cycle-safe (depth < 64).
 */
export function resolveBranchPath(branches: readonly TopicBranchWire[], branchId: string | null): TopicBranchWire[] {
  if (branchId === null) return []
  const byId = new Map(branches.map((b) => [b.id, b]))
  const leafFirst: TopicBranchWire[] = []
  const seen = new Set<string>()
  let current: string | null = branchId
  for (let depth = 0; depth < 64 && current !== null; depth++) {
    if (seen.has(current)) break
    seen.add(current)
    const node = byId.get(current)
    if (!node) break
    leafFirst.push(node)
    current = node.parentBranchId ?? null
  }
  return leafFirst.reverse()
}

/**
 * Direct child branches of one parent route, grouped by anchor message ID.
 * `parentBranchId` null addresses the level-1 branches of the main route.
 * Deterministic order per anchor: `(createdAt, id)`.
 */
export function groupBranchChildrenByAnchor(
  branches: readonly TopicBranchWire[],
  parentBranchId: string | null
): Map<string, TopicBranchWire[]> {
  const map = new Map<string, TopicBranchWire[]>()
  for (const b of branches) {
    if ((b.parentBranchId ?? null) !== parentBranchId) continue
    const list = map.get(b.anchorMessageId) ?? []
    list.push(b)
    map.set(b.anchorMessageId, list)
  }
  for (const list of map.values()) {
    list.sort(compareBranchOrder)
  }
  return map
}

/**
 * All direct child branches across the addressed route (the route's own level
 * plus every ancestor level), grouped by anchor message ID. `path` is the
 * root-first breadcrumb path of the addressed route.
 */
export function groupRouteChildrenByAnchor(
  branches: readonly TopicBranchWire[],
  path: readonly TopicBranchWire[]
): Map<string, TopicBranchWire[]> {
  const byParent = new Map<string | null, TopicBranchWire[]>()
  for (const b of branches) {
    const key = b.parentBranchId ?? null
    const list = byParent.get(key) ?? []
    list.push(b)
    byParent.set(key, list)
  }
  const map = new Map<string, TopicBranchWire[]>()
  const push = (b: TopicBranchWire): void => {
    const list = map.get(b.anchorMessageId) ?? []
    list.push(b)
    map.set(b.anchorMessageId, list)
  }
  const levels: (string | null)[] = [null, ...path.map((b) => b.id)]
  for (const level of levels) {
    for (const b of byParent.get(level) ?? []) push(b)
  }
  for (const list of map.values()) {
    list.sort(compareBranchOrder)
  }
  return map
}

/** Direct child branches of one parent route (flat, deterministic order). */
export function selectFlatBranchChildren(
  branches: readonly TopicBranchWire[],
  parentBranchId: string | null
): TopicBranchWire[] {
  const out: TopicBranchWire[] = []
  for (const [, list] of groupBranchChildrenByAnchor(branches, parentBranchId)) {
    out.push(...list)
  }
  out.sort(compareBranchOrder)
  return out
}
