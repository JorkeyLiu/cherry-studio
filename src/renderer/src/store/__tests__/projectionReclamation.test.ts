import { describe, expect, it } from 'vitest'

import {
  type BlockProjectionSnapshot,
  collectSurvivingLoadedMessageIds,
  deriveReclamationPlan,
  type MessageProjectionSnapshot,
  pruneBlockProjection,
  selectExclusiveMessageIds
} from '../projectionReclamation'

function msg(id: string, blocks: string[] = []): { id: string; blocks: string[] } {
  return { id, blocks }
}
function blk(messageId: string | undefined): { messageId?: string } {
  return messageId === undefined ? {} : { messageId }
}

function snapshot(
  idsByTopic: Record<string, string[]>,
  messages: Record<string, { blocks?: string[] }>,
  blocks: Record<string, { messageId?: string }>
): MessageProjectionSnapshot & BlockProjectionSnapshot {
  return { messageIdsByTopic: idsByTopic, messageEntities: messages, blockEntities: blocks }
}

describe('projectionReclamation — surviving loaded IDs', () => {
  it('collects every loaded topic except the excluded ones in one pass', () => {
    const ids = { t1: ['m1', 'm2'], t2: ['m2', 'm3'], t3: ['m4'] }
    expect([...collectSurvivingLoadedMessageIds(ids, ['t1'])]).toEqual(['m2', 'm3', 'm4'])
    expect([...collectSurvivingLoadedMessageIds(ids, ['t1', 't3'])]).toEqual(['m2', 'm3'])
    expect([...collectSurvivingLoadedMessageIds(ids)][0]).toBe('m1')
    expect(collectSurvivingLoadedMessageIds(undefined, ['t1']).size).toBe(0)
  })

  it('selects only IDs no surviving topic lists (shared stable ID kept)', () => {
    const surviving = new Set(['shared'])
    expect(selectExclusiveMessageIds(['shared', 'gone'], surviving)).toEqual(['gone'])
    expect(selectExclusiveMessageIds(undefined, surviving)).toEqual([])
  })
})

describe('projectionReclamation — block ownership closure (both directions)', () => {
  it('reclaims forward-referenced and reverse-owned blocks of a reclaimed message', () => {
    // prev: t1 (victim) holds m1 whose blocks list is partial (missing b-orphan);
    // t2 survives and lists nothing.
    const prev = snapshot(
      { t1: ['m1'], t2: [] },
      { m1: msg('m1', ['b-forward']) },
      { 'b-forward': blk('m1'), 'b-orphan': blk('m1') }
    )
    const next = snapshot({ t2: [] }, {}, { 'b-forward': blk('m1'), 'b-orphan': blk('m1') })
    const plan = deriveReclamationPlan({ prev, next, removedTopicIds: ['t1'] })
    expect(plan.exclusiveMessageIds).toEqual(['m1'])
    expect(plan.exclusiveBlockIds.sort()).toEqual(['b-forward', 'b-orphan'])
    expect(plan.exclusiveBlockIdsByTopic).toEqual({ t1: ['b-forward', 'b-orphan'] })
  })

  it('keeps a shared block when a surviving message references it forward', () => {
    const prev = snapshot(
      { t1: ['shared'], t2: ['keep'] },
      { shared: msg('shared', ['b-shared']), keep: msg('keep', []) },
      { 'b-shared': blk('shared') }
    )
    const next = snapshot({ t2: ['keep'] }, { keep: msg('keep', ['b-shared']) }, { 'b-shared': blk('shared') })
    const plan = deriveReclamationPlan({ prev, next, removedTopicIds: ['t1'] })
    // The row is exclusive (only t1 listed it), but the block stays: a surviving
    // message references it forward even though its `messageId` is reclaimed.
    expect(plan.exclusiveMessageIds).toEqual(['shared'])
    expect(plan.exclusiveBlockIds).toEqual([])
  })

  it('keeps an orphan block whose messageId is listed only by a surviving topic (partial message.blocks)', () => {
    // The surviving topic lists `shared` but its message row carries no blocks
    // array at all — only the reverse ownership fact protects the block.
    const prev = snapshot(
      { t1: ['shared'], t2: ['shared'] },
      { shared: msg('shared', []) },
      { 'b-shared': blk('shared') }
    )
    const next = snapshot({ t2: ['shared'] }, {}, { 'b-shared': blk('shared') })
    const plan = deriveReclamationPlan({
      prev,
      next,
      removedMessageIdsByTopic: { t1: ['shared'] }
    })
    // `shared` is still listed by t2 → not a reclaimed message, nothing to reclaim.
    expect(plan.exclusiveMessageIds).toEqual([])
    expect(plan.exclusiveBlockIds).toEqual([])
  })

  it('keeps a surviving forward reference to a block whose reverse owner is a reclaimed route row', () => {
    // Route-family shape: the topic stays loaded but one row leaves its listing
    // (`removedMessageIdsByTopic`), so `m1` is a REAL reclamation candidate.
    // `b-stolen` is reachable only reverse-wise (`block.messageId`), because
    // `m1` carries no block list at all (partial projection). The only fact
    // that can keep it is `keep`'s forward reference in the surviving window.
    const prev = snapshot(
      { t1: ['m1'], t2: ['keep'] },
      { m1: msg('m1', []), keep: msg('keep', ['b-stolen']) },
      { 'b-stolen': blk('m1') }
    )
    const next = snapshot({ t1: [], t2: ['keep'] }, { keep: msg('keep', ['b-stolen']) }, { 'b-stolen': blk('m1') })
    const plan = deriveReclamationPlan({ prev, next, removedMessageIdsByTopic: { t1: ['m1'] } })
    // The candidate message is genuinely reclaimed, and the block survives only
    // because the surviving window references it forward.
    expect(plan.exclusiveMessageIds).toEqual(['m1'])
    expect(plan.exclusiveBlockIds).toEqual([])

    // Control on the same candidate set: with that surviving reference absent the
    // block must be reclaimed, so the protection above can never pass vacuously.
    const unreferenced = deriveReclamationPlan({
      prev,
      next: snapshot({ t1: [], t2: ['keep'] }, { keep: msg('keep', []) }, { 'b-stolen': blk('m1') }),
      removedMessageIdsByTopic: { t1: ['m1'] }
    })
    expect(unreferenced.exclusiveMessageIds).toEqual(['m1'])
    expect(unreferenced.exclusiveBlockIds).toEqual(['b-stolen'])
  })
})

describe('projectionReclamation — cost model (verifiable scan counts)', () => {
  it('scans each block table exactly once regardless of victim count', () => {
    const idsByTopic: Record<string, string[]> = { survivor: ['keep'] }
    const messages: Record<string, { blocks?: string[] }> = { keep: msg('keep', []) }
    const blocks: Record<string, { messageId?: string }> = {}
    const victimTopics: string[] = []
    for (let i = 0; i < 40; i += 1) {
      const topicId = `victim-${i}`
      victimTopics.push(topicId)
      idsByTopic[topicId] = [`m-${i}`]
      messages[`m-${i}`] = msg(`m-${i}`, [`b-${i}`])
      blocks[`b-${i}`] = blk(`m-${i}`)
    }
    const prev = snapshot(idsByTopic, messages, blocks)
    const next = snapshot({ survivor: ['keep'] }, { keep: msg('keep', []) }, blocks)

    const one = deriveReclamationPlan({ prev, next, removedTopicIds: [victimTopics[0]] })
    const all = deriveReclamationPlan({ prev, next, removedTopicIds: victimTopics })

    expect(all.exclusiveBlockIds).toHaveLength(40)
    // One pass per block table for the whole batch: 40 victims cost the same
    // table iteration as 1 victim, independent of the 40 × 40 array-product
    // filtering the previous per-victim scans performed.
    expect(all.stats.prevBlockEntitiesScanned).toBe(one.stats.prevBlockEntitiesScanned)
    expect(all.stats.nextBlockEntitiesScanned).toBe(one.stats.nextBlockEntitiesScanned)
    expect(all.stats.prevBlockEntitiesScanned).toBe(Object.keys(blocks).length)
    expect(all.stats.nextBlockEntitiesScanned).toBe(Object.keys(blocks).length)
  })

  it('attributes each exclusive block to a single reclaimed topic', () => {
    const prev = snapshot(
      { a: ['ma'], b: ['mb'] },
      { ma: msg('ma', ['shared-block']), mb: msg('mb', ['shared-block']) },
      { 'shared-block': blk('ma') }
    )
    const next = snapshot({}, {}, { 'shared-block': blk('ma') })
    const plan = deriveReclamationPlan({ prev, next, removedTopicIds: ['a', 'b'] })
    expect(plan.exclusiveBlockIds).toEqual(['shared-block'])
    const attributed = Object.values(plan.exclusiveBlockIdsByTopic).flat()
    expect(attributed).toEqual(['shared-block'])
  })
})

describe('projectionReclamation — durable safety', () => {
  it('returns an empty plan for malformed or empty input and never throws', () => {
    const plan = deriveReclamationPlan({
      prev: { messageIdsByTopic: undefined, messageEntities: undefined, blockEntities: undefined },
      next: { messageIdsByTopic: {}, messageEntities: undefined, blockEntities: {} },
      removedTopicIds: ['', '', 'ghost'],
      removedMessageIdsByTopic: { t1: undefined }
    })
    expect(plan.exclusiveMessageIds).toEqual([])
    expect(plan.exclusiveBlockIds).toEqual([])
    expect(plan.stats.prevBlockEntitiesScanned).toBe(0)
  })

  it('prunes entities and adapter ids together and preserves identity when nothing is dropped', () => {
    const projection = {
      entities: { a: { id: 'a' }, b: { id: 'b' } } as Record<string, unknown>,
      ids: ['a', 'b']
    }
    expect(pruneBlockProjection(projection, ['missing'])).toBeNull()
    expect(pruneBlockProjection(projection, [])).toBeNull()
    const pruned = pruneBlockProjection(projection, ['a'])
    expect(pruned).not.toBeNull()
    expect(Object.keys(pruned?.entities ?? {})).toEqual(['b'])
    expect(pruned?.ids).toEqual(['b'])
  })
})
