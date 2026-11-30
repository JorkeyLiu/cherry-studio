/**
 * Shared pure rule for the branch-tree projection (path + children grouping).
 *
 * The single home (`branchTreeRules`) feeds both the Redux selectors in
 * `topicBranch` and the route-scoped `useBranchTree` projection. This suite
 * locks the duplicated rule and only the duplicated rule:
 * - breadcrumb path: null → [], unknown → [], missing-parent suffix,
 *   cycle-safe, depth < 64, leaf-first reversed to root-first,
 * - children grouped by anchor with deterministic `(createdAt, id)` order,
 * - route children covering the addressed route's own level plus every
 *   ancestor level,
 * - parity between the Redux selectors and the pure helpers on the same
 *   catalog.
 *
 * Out of scope by design: selected/displayed/snapshot/clipboard semantics,
 * fork placement, and every other sort domain stay with their owners.
 */
import type { TopicBranchWire } from '@renderer/services/db/types'
import { describe, expect, it } from 'vitest'

import {
  groupBranchChildrenByAnchor,
  groupRouteChildrenByAnchor,
  resolveBranchPath,
  selectFlatBranchChildren
} from '../branchTreeRules'
import reducer, {
  branchesReceived,
  selectBranchChildren,
  selectBranchPath,
  selectChildrenByAnchor,
  selectRouteChildrenByAnchor,
  type TopicBranchState
} from '../topicBranch'

const wire = (
  id: string,
  anchorMessageId: string,
  parentBranchId: string | null,
  createdAt = '2026-01-01T00:00:00.000Z'
): TopicBranchWire =>
  ({
    id,
    topicId: 't-1',
    parentBranchId,
    anchorMessageId,
    name: id,
    createdAt,
    updatedAt: '2026-01-01T00:00:00.000Z'
  }) as TopicBranchWire

function stateWithBranches(branches: TopicBranchWire[]): { topicBranch: TopicBranchState } {
  const initial: TopicBranchState = {
    branchesByTopic: {},
    activeBranchIdByTopic: {},
    routeGenerationByTopic: {},
    catalogRevisionByTopic: {},
    catalogFetchSeqByTopic: {},
    deletionFallbackByTopic: {}
  }
  return { topicBranch: reducer(initial, branchesReceived({ topicId: 't-1', branches })) }
}

const anchorEntries = (map: Map<string, TopicBranchWire[]>): Array<[string, string[]]> =>
  [...map.entries()].map(([anchor, list]) => [anchor, list.map((b) => b.id)])

describe('branchTreeRules shared pure rule', () => {
  it('resolves the null route to [] and an unknown branch to []', () => {
    const branches = [wire('b-1', 'm1', null)]
    expect(resolveBranchPath(branches, null)).toEqual([])
    expect(resolveBranchPath(branches, 'ghost')).toEqual([])
  })

  it('walks parent links leaf-first and reverses to root-first', () => {
    const branches = [wire('b-1', 'm1', null), wire('b-3', 'm2', 'b-1'), wire('b-4', 'm3', 'b-3')]
    expect(resolveBranchPath(branches, 'b-4').map((b) => b.id)).toEqual(['b-1', 'b-3', 'b-4'])
    expect(resolveBranchPath(branches, 'b-1').map((b) => b.id)).toEqual(['b-1'])
  })

  it('returns the resolvable suffix when a parent is missing', () => {
    const branches = [wire('b-orphan', 'm9', 'ghost-parent')]
    expect(resolveBranchPath(branches, 'b-orphan').map((b) => b.id)).toEqual(['b-orphan'])
  })

  it('stops on a repeated node instead of looping', () => {
    const a = wire('b-a', 'm1', 'b-b')
    const b = wire('b-b', 'm2', 'b-a')
    const path = resolveBranchPath([a, b], 'b-a').map((x) => x.id)
    expect(path).toEqual(['b-b', 'b-a'])
  })

  it('guards depth below 64 nodes', () => {
    const branches: TopicBranchWire[] = []
    for (let i = 0; i < 70; i++) {
      branches.push(wire(`b-${i}`, `m-${i}`, i === 0 ? null : `b-${i - 1}`))
    }
    const path = resolveBranchPath(branches, 'b-69')
    expect(path.length).toBeLessThanOrEqual(64)
    expect(path[path.length - 1]?.id).toBe('b-69')
  })

  it('groups one parent level by anchor with (createdAt, id) order', () => {
    const branches = [
      wire('b-older', 'm-same', null, '2026-01-01T00:00:00.000Z'),
      wire('b-newer', 'm-same', null, '2026-01-02T00:00:00.000Z'),
      wire('b-other', 'm-diff', null, '2025-01-01T00:00:00.000Z'),
      wire('b-nested', 'm-same', 'b-older')
    ]
    const grouped = groupBranchChildrenByAnchor(branches, null)
    expect(anchorEntries(grouped).sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['m-diff', ['b-other']],
      ['m-same', ['b-older', 'b-newer']]
    ])
    // A nested level is not part of the null level.
    expect(grouped.get('m-same')).not.toContainEqual(expect.objectContaining({ id: 'b-nested' }))
    // Tie on createdAt falls back to id order.
    const tied = [wire('b-2', 'm-t', null), wire('b-1', 'm-t', null)]
    expect(
      groupBranchChildrenByAnchor(tied, null)
        .get('m-t')
        ?.map((b) => b.id)
    ).toEqual(['b-1', 'b-2'])
  })

  it('covers the addressed route level plus every ancestor level for route children', () => {
    const branches = [
      wire('b-1', 'm1', null),
      wire('b-sib', 'm9', null),
      wire('b-3', 'm2', 'b-1'),
      wire('b-3-sib', 'm8', 'b-1')
    ]
    const path = resolveBranchPath(branches, 'b-3')
    const routeChildren = groupRouteChildrenByAnchor(branches, path)
    // Null level (b-1, b-sib) plus the b-1 level (b-3, b-3-sib).
    expect(anchorEntries(routeChildren).sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['m1', ['b-1']],
      ['m2', ['b-3']],
      ['m8', ['b-3-sib']],
      ['m9', ['b-sib']]
    ])
    // The main route sees only the null level.
    expect(anchorEntries(groupRouteChildrenByAnchor(branches, [])).sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['m1', ['b-1']],
      ['m9', ['b-sib']]
    ])
  })

  it('flattens one level into deterministic (createdAt, id) order', () => {
    const branches = [
      wire('b-z', 'm-z', 'b-1', '2026-01-02T00:00:00.000Z'),
      wire('b-a', 'm-a', 'b-1', '2026-01-03T00:00:00.000Z')
    ]
    // Anchor grouping must not leak into the flat order: createdAt decides.
    expect(selectFlatBranchChildren(branches, 'b-1').map((b) => b.id)).toEqual(['b-z', 'b-a'])
  })

  it('matches the Redux selectors on the same catalog (parity, not a second semantics)', () => {
    const branches = [
      wire('b-1', 'm1', null, '2026-01-01T00:00:00.000Z'),
      wire('b-2', 'm9', null, '2026-01-02T00:00:00.000Z'),
      wire('b-3', 'm2', 'b-1', '2026-01-03T00:00:00.000Z'),
      wire('b-4', 'm3', 'b-3', '2026-01-04T00:00:00.000Z')
    ]
    const root = stateWithBranches(branches) as never
    expect(selectBranchPath(root, 't-1', 'b-4').map((b) => b.id)).toEqual(
      resolveBranchPath(branches, 'b-4').map((b) => b.id)
    )
    expect(selectBranchPath(root, 't-1', null)).toEqual(resolveBranchPath(branches, null))
    expect(anchorEntries(selectChildrenByAnchor(root, 't-1', 'b-1'))).toEqual(
      anchorEntries(groupBranchChildrenByAnchor(branches, 'b-1'))
    )
    expect(
      anchorEntries(selectRouteChildrenByAnchor(root, 't-1', 'b-4')).sort(([a], [b]) => a.localeCompare(b))
    ).toEqual(
      anchorEntries(groupRouteChildrenByAnchor(branches, resolveBranchPath(branches, 'b-4'))).sort(([a], [b]) =>
        a.localeCompare(b)
      )
    )
    expect(selectBranchChildren(root, 't-1', 'b-1').map((b) => b.id)).toEqual(
      selectFlatBranchChildren(branches, 'b-1').map((b) => b.id)
    )
  })
})
